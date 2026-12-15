import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { THOR_CHAIN, thorAddress } from '../../v2/screening/addresses'
import { V2ScreeningRefusedError, V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { ScreeningDecision } from '../../v2/screening/log'
import { memoScreeningTargets } from '../../v2/screening/memo'
import { ExitOption, Screener, ScreeningTarget } from '../../v2/screening/screener'
import { accountAddressOf, createMessageWalker } from '../../v2/screening/targets'
import { sameKeyFlagsOf, sameKeyTwinsOf } from '../../v2/screening/twins'
import { ParsedExecuteMsg } from '../protocol/messages'
import type { HopsChain } from './chain'
import { ownerPolicyThorThrough } from './chainTypes'
import { RelayRefusal } from './relay'

/**
 * The relay screen of the Strict node (pass 14, errata E-55, decision D16, hunt #43): every address a relayed message would pay is
 * screened (Ozone, and the same key's other encodings) before the node pays gas, and a listed one refuses the relay with
 * `403 RECIPIENT_REFUSED`. It is a **node policy**, enforced by honest nodes at relay time and recorded in the screening record (the
 * screener records every decision); it is not an on-chain guarantee (the proxy checks only E-24's module accounts and `RecipientIsAccount`),
 * and the public documents say so.
 *
 * What is screened, by message: a `withdraw` and a `slow_request` recipient, a veto's and a redirect's home, an exit reveal's and a
 * sweep's destination, and inside an `account_call` or `agent_execute` every `bank_send` recipient, every `wasm_execute` contract with
 * every address a message to it names (the K walker: addresses in any format it reads, memos, nested JSON and base64; anything it cannot
 * read is unscreenable and refuses the relay), and every `thorchain_deposit` memo's destination, refund address and affiliates. Nothing
 * else names a payee (a return, a fund, a merge, headers, locks, audits, policies, standing orders). A payout to another chain (app
 * round 20: `SECURE-:<address>` for a secured coin to its own chain, `=:<ASSET>:<address>:<limit>` for a swap THORChain pays out
 * natively) is the account's own call with its own coins: relayed from any Spending account, its native address screened on its own
 * chain (Ozone's chain list covers every chain THORChain pays out on), and refused when it is no address of that chain.
 *
 * Every relay with a target is an exit of value from the private system, so it is screened on the last verified snapshot at any age
 * (screener.ts rule 8): an Ozone outage never closes withdrawals, the K rule. Default on; the operator can only add lists
 * (`HOPS_RELAY_SCREEN_EXTRA_LIST`: refused `CHAIN:address` keys), never switch it off.
 *
 * Errata E-75, review node-3: a held relay is screened at intake and again right before its send (service.ts), so an address listed during a hold
 * of up to 6 hours is not paid, also across a restart. The screener's verdict lags a new listing by its own cache (10 minutes). A batch's short
 * window (60 blocks by default) is not screened again.
 *
 * Errata E-80: a relay with a signed call screens through `screenRelayed` (relay.ts), which keeps its lines to seven eighths of the record's bounds and charges a client's daily
 * allowance by the targets here, before anything is asked or written.
 */
export type RelayScreen = ((messages: ParsedExecuteMsg[], charge?: (targets: number) => void) => Promise<void>) & {
  /**
   * The same addresses looked up in this node's own lists only (the operator's list, the last verified Ozone snapshot at any age, the flags
   * Ozone returned in the last day, and the same key's other encodings likewise), for a message that is not about to be sent: a driver
   * package's payments at its hand-over (drive.ts). No online call and no line on the screening record, unless a list flags an address: then
   * the refusal is recorded as any other and thrown as the screen throws it (`403 RECIPIENT_REFUSED`), as is a destination this node cannot
   * read or does not screen. `'clean'`: no list flags them; `'no_list'`: there is no local list to look in (nothing was asked or written).
   * The verdict of a payment is the screen's own, when the payment is about to be public.
   */
  local?: (messages: ParsedExecuteMsg[]) => Promise<'clean' | 'no_list'>
}

/**
 * NODE STEP 3 (errata E-106): a RUNE add with no paired address, relayed only once the account's record in `pool` pairs nobody. `via`: how the
 * proxy takes the call (G7 review 2): by an agent's delegation (`agent`), whose policy it evaluates every time, reading the record in the add's
 * own transaction; or by the account's full key (`full`), where it reads the record only under an owner policy that allows THORChain actions to
 * the account itself (`to_self`); without one the full key is bound by no rule there, and the add is relayed only under such a policy.
 * `expiry` (G7 review 3): the call's `expiry_height`, the last height it can land at.
 */
export type UnpairedLiquidityAdd = { pool: string; account: string; via: 'agent' | 'full'; expiry: number }
/** Review M1: a `bond:<node>` of the account's own RUNE (its own `thorchain_deposit` in an `account_call` or `agent_execute`). */
export type BondNodeCall = { node: string; account: string }
/**
 * `liquidityAdds`: present only when the screen reads records (`relayScreenTargets` option `liquidityAdds`) and the calls hold such an add;
 * `bondNodes` likewise (option `bondNodes`) for the calls' node bonds.
 */
export type RelayScreenTargets = { targets: ScreeningTarget[]; exit: boolean; liquidityAdds?: UnpairedLiquidityAdd[]; bondNodes?: BondNodeCall[] }

/**
 * Review M1 (node bonds): THORNode's record of a node as `/thorchain/node/<node>` answers it (bondNode.ts): its `status` (`Unknown` for an
 * address THORNode holds no node at), its operator (`node_operator_address`, the node account's BondAddress; empty for none) and the bond
 * addresses of its providers. undefined: THORNode refused to answer for that address. A failed read throws.
 */
export type BondNodeReading = { status: string; operator: string; providers: string[] }
export type BondNodeReader = (node: string) => Promise<BondNodeReading | undefined>
/** Distinct nodes one relay may ask for; more: unscreenable. */
export const MAX_BOND_NODE_READS = 4
/** Providers one record may list (as bondNode.ts MAX_PROVIDERS, which takes no answer with more); more: unscreenable. */
export const MAX_BOND_PROVIDERS = 1_000

/**
 * NODE STEP 3 (review H3, errata E-106): how THORNode holds an account's liquidity record in a pool, read as the release C proxy reads it
 * (`thor_lp::add_stays_with_account`, liquidityRecord.ts): `clean`: the pool answers under exactly that name with RUNE above 0, and the
 * account's record pairs no asset address and holds no pending asset; `paired`: the record names an asset address or holds a pending
 * asset (a side someone staged, or the account's own earlier paired add); `no_pool`: THORNode holds no pool with RUNE under that name (it
 * would match the add to another pool of the ticker). A failed read throws.
 */
export type LiquidityRecordReading = 'clean' | 'paired' | 'no_pool'
export type LiquidityRecordReader = (pool: string, account: string) => Promise<LiquidityRecordReading>
/** Distinct records one relay may ask for (two THORNode reads each); more: unscreenable. */
export const MAX_LIQUIDITY_RECORD_READS = 4

/**
 * Open-all N4, errata E-91: the sub-wallet code that takes a zero-amount `thorchain_deposit` for any valid memo: release C's
 * `redacted_sub_wallet.wasm` of the cut of cb8f5e1 (errata E-91, E-98, E-128 and E-135), 199,159 bytes, `8ac9174c…` (hops release/post-audit
 * README and RELEASE_C_NOTES.md). The cuts before it named `redacted_sub_wallet_v2.wasm` `494ef90f…` (199,087 bytes; E-128 renamed the package,
 * E-135 refuses an instantiator other than its proxy), which is no longer known, as the E-91 step's 198,887-byte `5aa9b41d…` is not
 * (REVIEW1-node). Release B's code 202 (`e920b9ac…`) takes a zero amount for `-:POOL:BPS` only, so `tcy-` and `pool-` cannot run from its
 * accounts. A node takes more with `HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS` (the release C store's checksum, if the stored code differs).
 */
export const RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM = '8ac9174c0594db6eb70b0f55adc19b6773b019ac4859a9b3c5b80fa913033a03'
export const DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS: readonly string[] = [RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM]

/** Whether the proxy's account code (`config.account_code_checksum`) is one that takes a zero-amount deposit; no reading yet: no. */
export const zeroAmountDepositsOf = (accountCodeChecksum: Uint8Array | undefined, checksums: ReadonlySet<string>): boolean =>
  accountCodeChecksum !== undefined && checksums.has(Buffer.from(accountCodeChecksum).toString('hex'))

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function unscreenable(): never {
  throw new V2ScreeningRefusedError('unscreenable')
}

/** The addresses the messages would pay, each with the purpose that names where it stands; throws `unscreenable` for a message it cannot read. */
export const relayScreenTargets = (messages: ParsedExecuteMsg[], options: {
  prefix: string
  reviewedAffiliates: ReadonlySet<string>
  /** Open-all N4: the proxy's accounts take a zero-amount `thorchain_deposit` for any memo (errata E-91); TCY, RUNEPool and limit swaps are then served. */
  zeroAmountDeposits?: boolean
  /**
   * NODE STEP 3: the account's own RUNE `thorchain_deposit` may add liquidity with no paired address to a pool whose record a stranger can
   * stage (memo.ts `stageableAddPool`); each such add is returned in `liquidityAdds` for the caller to read the record. Absent: refused
   * (review H3), as is such an add inside a contract message, an add of another coin, one with no RUNE and one signed with the safe key
   * (which the proxy takes no THORChain deposit from, `check_closes`).
   */
  liquidityAdds?: boolean
  /**
   * Review M1: the account's own RUNE `thorchain_deposit` may bond to a node (`bond:<node>`); each such bond is returned in `bondNodes` for
   * the caller to read the node first. Absent: refused, as is a bond inside a contract message or of another coin.
   */
  bondNodes?: boolean
}): RelayScreenTargets => {
  const targets: ScreeningTarget[] = []
  const liquidityAdds: UnpairedLiquidityAdd[] = []
  const bondNodes: BondNodeCall[] = []
  const add = (address: string, chain: string, purpose: string) => targets.push({ address, chain, purpose })
  const requireAccount = (value: unknown): string => accountAddressOf(value, options.prefix) ?? unscreenable()
  // Partner-spec §6.3 N6: the Strict node reads its reviewed affiliates as `name:bps` pairs (memo.ts), in a memo and inside a contract message alike.
  const walker = createMessageWalker({ reviewedAffiliates: options.reviewedAffiliates, addressPrefix: options.prefix, affiliatePairs: true, aggregators: true,
    ...(options.zeroAmountDeposits ? { zeroAmountDeposits: true } : {}) }, add)
  for (const message of messages) {
    const body = message.body
    switch (message.variant) {
      case 'withdraw':
        add(requireAccount(body.recipient), THOR_CHAIN, 'withdraw_recipient')
        break
      case 'slow_request':
        add(requireAccount(body.recipient), THOR_CHAIN, 'slow_recipient')
        break
      case 'veto': {
        const action = body.action
        if (isRecord(action) && isRecord(action.home)) add(requireAccount(action.home.home), THOR_CHAIN, 'veto_home')
        break
      }
      case 'queue_redirect_home':
        add(requireAccount(body.home), THOR_CHAIN, 'redirect_home')
        break
      case 'exit_reveal':
        add(requireAccount(body.address), THOR_CHAIN, 'exit_destination')
        break
      case 'sweep_home':
        add(requireAccount(body.address), THOR_CHAIN, 'sweep_destination')
        break
      case 'account_call':
      case 'agent_execute': {
        if (!Array.isArray(body.calls)) unscreenable()
        const account = accountAddressOf(body.account, options.prefix)
        for (const call of body.calls as unknown[]) {
          if (!isRecord(call) || Object.keys(call).length !== 1) unscreenable()
          const [kind] = Object.keys(call)
          const detail = call[kind]
          if (!isRecord(detail)) unscreenable()
          if (kind === 'bank_send') {
            add(requireAccount(detail.to_address), THOR_CHAIN, 'call_bank_recipient')
          } else if (kind === 'wasm_execute') {
            add(requireAccount(detail.contract_addr), THOR_CHAIN, 'call_contract')
            walker.walkEncoded(detail.msg)
          } else if (kind === 'thorchain_deposit') {
            const asset = detail.asset
            if (!isRecord(asset) || typeof asset.chain !== 'string' || typeof detail.memo !== 'string') unscreenable()
            // Errata E-98: a synth (`btc/btc`) lives on THORChain, as a secured asset's exit needs one: `secure-` names no address of it.
            const assetChain = (asset as Record<string, unknown>).synth === true ? THOR_CHAIN : (asset as Record<string, string>).chain
            // NODE STEP 3 (errata E-106): only a RUNE add above 0 of the account itself, as the release C proxy's own check takes it; by an agent, or by
            // the full key (G7 review 2: the caller asks then for the owner policy under which the proxy reads the record itself).
            const via = message.variant === 'agent_execute' ? 'agent' : body.key === 'full' ? 'full' : undefined
            const expiry = body.expiry_height
            const adder = options.liquidityAdds && account !== undefined && via !== undefined && detail.denom === 'rune' && typeof detail.amount === 'string' && /^[1-9]\d*$/.test(detail.amount)
              && typeof expiry === 'number' && Number.isSafeInteger(expiry) && expiry >= 0 ? account : undefined
            // Review M1: a node bond of the account's own RUNE, read before it is relayed.
            const bonder = options.bondNodes && account !== undefined && detail.denom === 'rune' ? account : undefined
            walker.addMemoTargets(memoScreeningTargets(detail.memo as string, { assetChain, reviewedAffiliates: options.reviewedAffiliates,
              affiliatePairs: true, aggregators: true, ...(options.zeroAmountDeposits ? { zeroAmountDeposits: true } : {}), ...(typeof detail.amount === 'string' ? { amount: detail.amount } : {}),
              ...(adder !== undefined && via !== undefined ? { unpairedAdd: (pool: string) => { liquidityAdds.push({ pool, account: adder, via, expiry: expiry as number }) } } : {}),
              ...(bonder !== undefined ? { bondNode: (node: string) => { bondNodes.push({ node, account: bonder }) } } : {}) }))
          } else {
            unscreenable()
          }
        }
        break
      }
      default:
        break
    }
  }
  return { targets, exit: targets.length > 0, ...(liquidityAdds.length ? { liquidityAdds } : {}), ...(bondNodes.length ? { bondNodes } : {}) }
}

/**
 * G7 review 3: the owner policy reader of `liquidityAdds.ownerPolicy` over the proxy: the stored record's `allow.thor`, unless a waiting change
 * that can touch it comes due by `throughHeight` (chainTypes.ts `ownerPolicyThorThrough`). The proxy's `account {}` answer is the stored
 * record, and a due change (a `disable_owner_policy` first of all) is applied only by the account's next message or `apply_pending`: in the
 * add's own transaction, before the policy is evaluated. Under no policy the proxy reads no liquidity record there, so the honest node's read
 * would again be the only guard. The waiting changes are read first and the record second, on the one RPC whose height only grows: a change
 * applied between the two reads was still waiting at the first, and one filed after it waits the loosen delay (14,400 blocks or more on
 * mainnet's build), past any expiry this node relays (at most `max_expiry_delta`, 3,600, ahead). A reader without the waiting changes: none.
 */
export const ownerPolicyReaderOf = (chain: Pick<HopsChain, 'account' | 'pendingOwnerPolicyChanges'>) => async (account: string, throughHeight: number): Promise<string | undefined> => {
  if (!chain.pendingOwnerPolicyChanges) return undefined
  const changes = await chain.pendingOwnerPolicyChanges(account)
  return ownerPolicyThorThrough((await chain.account(account))?.ownerPolicyThor, changes, throughHeight)
}

/** The extra list's form: `CHAIN:address` keys (the chain in upper case, the address as the chain writes it). */
export const parseExtraList = (text: string): Set<string> => {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (_error) { throw new Error('HOPS_RELAY_SCREEN_EXTRA_LIST is not JSON') }
  if (!Array.isArray(parsed) || parsed.length > 100_000 || parsed.some(item => typeof item !== 'string' || !/^[A-Z0-9]{1,12}:[\x21-\x7e]{1,128}$/.test(item))) {
    throw new Error('HOPS_RELAY_SCREEN_EXTRA_LIST must be a JSON list of CHAIN:address strings')
  }
  return new Set(parsed as string[])
}

export const createRelayScreen = (config: {
  screener: Screener
  prefix: string
  reviewedAffiliates?: Iterable<string>
  /**
   * Open-all N4: whether the proxy's accounts take a zero-amount `thorchain_deposit` for any memo (errata E-91), asked at each screen (the
   * proxy's account code is read with its config). Absent or false: TCY staking, RUNEPool and limit swaps are refused (a stake could not be
   * left again).
   */
  zeroAmountDeposits?: () => boolean
  /**
   * NODE STEP 3 (review H3, errata E-106): a RUNE add with no paired address to a Layer-1 pool (any spelling), relayed on release C once
   * the account's record there is read clean, right before each send (a held relay is screened again before it goes). `releaseC`: the
   * feature check on the proxy (chain.ts `admitsOwnReturns`); not release C: refused as unscreenable, as on release B. Absent: always refused.
   * `ownerPolicy` (G7 review 2): the `allow.thor` of the account's owner policy (`deny`, `swap_to_self`, `to_self`), undefined without one. A
   * full-key add is relayed only under `to_self`, the one policy under which the proxy reads the record in the add's own transaction: without
   * it the relaying node's read would be the only guard, and the node handed the signed call is the party that could stage a side between its
   * read and the block. An agent's add needs no such read (the proxy evaluates the delegation's policy every time). Absent: no full-key add.
   * G7 review 3: the rule the proxy holds in every block up to `throughHeight` (the relay's latest expiry of the account's adds), so a change of
   * the policy that comes due by then counts already (`ownerPolicyReaderOf`): the add's transaction applies it before it evaluates anything.
   */
  liquidityAdds?: { releaseC: () => Promise<boolean>; record: LiquidityRecordReader; ownerPolicy?: (account: string, throughHeight: number) => Promise<string | undefined> }
  /**
   * Review M1 (node bonds): a `bond:<node>` of the account's own RUNE is relayed only once THORNode's record of the node, read right before
   * each send, shows the node exists (status not `Unknown`), lists the account as a bond provider and is not operated by it. A bond to a node
   * THORNode holds none of would create it with the account as its operator, and THORNode would credit the RUNE to a provider record an
   * earlier node of that address left behind (review H1); a bond the operator did not whitelist is refused by THORNode. Absent: refused.
   * Re-review R2: the node's operator and its other providers, as the record lists them (at most MAX_BOND_PROVIDERS), are screened with the
   * bond (`memo_bond_operator`, `memo_bond_provider`): where THORNode removes the node before the bond's block, the bond creates it again and
   * THORNode credits the RUNE to that record's providers.
   */
  bondNodes?: BondNodeReader
  /**
   * Re-review R2: whether the chain reader the record is read from is current (service.ts `readerCurrent`: not catching up, a block in the
   * last 2 minutes), asked before the records are read: behind (or no answer), 503 `bond_node_unavailable`, as a failed read, so a lagging
   * RPC does not widen the window between the read and the bond's block. Absent: taken as current.
   */
  bondNodesCurrent?: () => Promise<boolean>
  /** The operator's extra refusals (`CHAIN:address`), on top of Ozone's lists: the operator can only add. */
  extraList?: ReadonlySet<string>
  deadlineMs?: number
  /** The screening record: the screener records its own decisions; this is for the operator's list, which never reaches it. */
  record?: (decision: ScreeningDecision) => void
  metrics?: V2RelayMetrics
}): RelayScreen => {
  const metrics = config.metrics ?? noRelayMetrics
  const reviewedAffiliates = new Set(config.reviewedAffiliates ?? [])
  const deadlineMs = config.deadlineMs ?? 10_000
  const extra = config.extraList ?? new Set<string>()
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1_000 || deadlineMs > 60_000) throw new Error('Invalid relay screen deadline')
  const refuse = (code: string, status: number, error: string, extraFields: Record<string, unknown> = {}, retryAfter?: number): never => {
    throw new RelayRefusal({ status, body: { error, code, ...extraFields }, ...(retryAfter !== undefined ? { retryAfter } : {}) })
  }
  const unscreenableRelay = (): never => {
    metrics.count('hops.relay.screen.unscreenable')
    return refuse('RECIPIENT_REFUSED', 403, 'A destination of this relay cannot be screened (an address or memo this node cannot read). Nothing was sent.', { kind: 'unscreenable' })
  }
  /** NODE STEP 3 (errata E-106): each unpaired RUNE add's record, read on THORNode as the release C proxy reads it. */
  const checkLiquidityAdds = async (adds: UnpairedLiquidityAdd[]) => {
    const reader = config.liquidityAdds
    const distinct = [...new Map(adds.map(add => [`${add.pool}|${add.account}`, add])).values()]
    if (!reader || distinct.length > MAX_LIQUIDITY_RECORD_READS) return unscreenableRelay()
    const unavailable = (): never => {
      metrics.count('hops.relay.screen.liquidity.unavailable')
      return refuse('RELAY_UNAVAILABLE', 503, 'This node cannot read the liquidity record for this add right now. Ask another node.', { kind: 'liquidity_record_unavailable' }, 30)
    }
    let releaseC: boolean
    try { releaseC = await reader.releaseC() } catch (_error) { return unavailable() }
    if (!releaseC) return unscreenableRelay()
    // G7 review 2: a full-key add only where the proxy itself reads the record, under the account's owner policy `to_self`. G7 review 3: in
    // force until the last height the account's adds of this relay can land at (a change due by then is applied in the add's transaction).
    const through = new Map<string, number>()
    for (const add of adds) if (add.via === 'full') through.set(add.account, Math.max(through.get(add.account) ?? 0, add.expiry))
    for (const [owner, throughHeight] of through) {
      let thor: string | undefined
      if (!reader.ownerPolicy) thor = undefined
      else try { thor = await reader.ownerPolicy(owner, throughHeight) } catch (_error) { return unavailable() }
      if (thor === 'to_self') continue
      metrics.count('hops.relay.screen.liquidity.unchecked')
      return unscreenableRelay()
    }
    for (const add of distinct) {
      let reading: LiquidityRecordReading
      try { reading = await reader.record(add.pool, add.account) } catch (_error) { return unavailable() }
      if (reading === 'clean') continue
      metrics.count(`hops.relay.screen.liquidity.${reading}`)
      refuse('RECIPIENT_REFUSED', 403, reading === 'no_pool'
        ? 'THORNode holds no pool with RUNE under the name this add gives. Nothing was sent.'
        : 'This account\'s record in this pool names an address or holds a deposit it did not make. Name the paired address. Nothing was sent.',
      { kind: reading === 'no_pool' ? 'liquidity_pool' : 'liquidity_paired' })
    }
    metrics.count('hops.relay.screen.liquidity.clean')
  }
  /**
   * Review M1: each node bond's node, read on THORNode before the relay. Re-review R2: only from a current reader; the node's operator and
   * its other providers come back as targets, to be screened with the relay's own.
   */
  const checkBondNodes = async (bonds: BondNodeCall[]): Promise<ScreeningTarget[]> => {
    const reader = config.bondNodes
    const distinct = [...new Map(bonds.map(bond => [`${bond.node}|${bond.account}`, bond])).values()]
    if (!reader || new Set(distinct.map(bond => bond.node)).size > MAX_BOND_NODE_READS) return unscreenableRelay()
    const unavailable = (): never => {
      metrics.count('hops.relay.screen.bond.unavailable')
      return refuse('RELAY_UNAVAILABLE', 503, 'This node cannot read THORNode\'s record of the bond\'s node right now. Ask another node.', { kind: 'bond_node_unavailable' }, 30)
    }
    if (config.bondNodesCurrent && !await config.bondNodesCurrent().catch(() => false)) return unavailable()
    const records = new Map<string, BondNodeReading | undefined>()
    const parties = new Map<string, ScreeningTarget>()
    for (const bond of distinct) {
      if (!records.has(bond.node)) {
        try { records.set(bond.node, await reader(bond.node)) } catch (_error) { return unavailable() }
      }
      const record = records.get(bond.node)
      const reason = !record || record.status === '' || record.status === 'Unknown' ? 'unknown'
        : record.operator === bond.account ? 'operator' : !record.providers.includes(bond.account) ? 'not_provider' : undefined
      if (reason !== undefined) {
        metrics.count(`hops.relay.screen.bond.${reason}`)
        refuse('RECIPIENT_REFUSED', 403, {
          unknown: 'THORNode holds no node at this address. Nothing was sent.',
          operator: 'This account operates the node; only a bond provider\'s bond is relayed. Nothing was sent.',
          not_provider: 'The node does not list this account as a bond provider. Nothing was sent.',
        }[reason], { kind: `bond_node_${reason}` })
      }
      // Re-review R2: whoever THORNode could credit the RUNE to through this record (review H1), the account itself aside. An address
      // that is no THORChain account (an operator may be empty: none) or more providers than a record holds: unscreenable.
      const { operator, providers } = record!
      if (providers.length > MAX_BOND_PROVIDERS) return unscreenableRelay()
      for (const [value, purpose] of [...(operator === '' ? [] : [[operator, 'memo_bond_operator']]), ...providers.map(provider => [provider, 'memo_bond_provider'])]) {
        const party = thorAddress(value)
        if (!party) return unscreenableRelay()
        if (party !== bond.account && !parties.has(party)) parties.set(party, { address: party, chain: THOR_CHAIN, purpose })
      }
    }
    metrics.count('hops.relay.screen.bond.checked')
    return [...parties.values()]
  }
  const run = async (messages: ParsedExecuteMsg[], charge?: (targets: number) => void) => {
    let needs: RelayScreenTargets
    try {
      needs = relayScreenTargets(messages, { prefix: config.prefix, reviewedAffiliates, zeroAmountDeposits: config.zeroAmountDeposits?.() ?? false,
        ...(config.liquidityAdds ? { liquidityAdds: true } : {}), ...(config.bondNodes ? { bondNodes: true } : {}) })
    } catch (error) {
      if (error instanceof V2ScreeningRefusedError) unscreenableRelay()
      throw error
    }
    if (needs.liquidityAdds) await checkLiquidityAdds(needs.liquidityAdds)
    if (needs.bondNodes) needs.targets.push(...await checkBondNodes(needs.bondNodes))
    if (!needs.targets.length) return
    // Errata E-80: a client's allowance for what a signed call would write (relay.ts); its refusal leaves as it came, with no line written.
    charge?.(needs.targets.length)
    const options: ExitOption = { exit: needs.exit }
    for (const target of needs.targets) {
      if (extra.has(`${target.chain.toUpperCase()}:${target.address}`)) {
        metrics.count('hops.relay.screen.refused.extra_list')
        // A refusal stands whether or not its line can be written (a full record).
        try {
          config.record?.({ address: target.address, chain: target.chain, purposes: [target.purpose], result: 'flagged', basis: 'operator_list' })
        } catch (_error) {
          metrics.count('hops.relay.screen.record_failed')
        }
        refuse('RECIPIENT_REFUSED', 403, 'A destination of this relay is on this node\'s refused list. Nothing was sent.', { kind: 'listed', purpose: target.purpose })
      }
    }
    try {
      await config.screener.screen(needs.targets, options)
      const flags = await sameKeyFlagsOf(config.screener, needs.targets.flatMap(target =>
        sameKeyTwinsOf(target.address, target.chain).map(twin => ({ ...twin, purpose: `${target.purpose}_twin` }))), options)
      if (flags.size) {
        metrics.count('hops.relay.screen.refused.same_key')
        throw new V2ScreeningRefusedError('flagged')
      }
    } catch (error) {
      if (error instanceof V2ScreeningRefusedError) {
        metrics.count(`hops.relay.screen.refused.${error.kind}`)
        refuse('RECIPIENT_REFUSED', 403, error.kind === 'flagged'
          ? 'A destination of this relay is on a sanctions or risk list this node screens against. Nothing was sent.'
          : 'A destination of this relay cannot be screened. Nothing was sent.', { kind: error.kind })
      }
      if (error instanceof V2ScreeningUnavailableError) {
        metrics.count('hops.relay.screen.unavailable')
        refuse('RELAY_UNAVAILABLE', 503, 'This node cannot screen the destinations of this relay right now. Ask another node.', { kind: 'screening_unavailable' }, error.retryAfterSeconds)
      }
      throw error
    }
    metrics.count('hops.relay.screen.passed')
  }
  const local = async (messages: ParsedExecuteMsg[]): Promise<'clean' | 'no_list'> => {
    let needs: RelayScreenTargets
    try {
      needs = relayScreenTargets(messages, { prefix: config.prefix, reviewedAffiliates, zeroAmountDeposits: config.zeroAmountDeposits?.() ?? false })
    } catch (error) {
      if (error instanceof V2ScreeningRefusedError) {
        metrics.count('hops.relay.screen.local.unscreenable')
        refuse('RECIPIENT_REFUSED', 403, 'A destination cannot be screened (an address or memo this node cannot read).', { kind: 'unscreenable' })
      }
      throw error
    }
    if (!needs.targets.length) return 'clean'
    for (const target of needs.targets) {
      if (!extra.has(`${target.chain.toUpperCase()}:${target.address}`)) continue
      metrics.count('hops.relay.screen.local.extra_list')
      try {
        config.record?.({ address: target.address, chain: target.chain, purposes: [target.purpose], result: 'flagged', basis: 'operator_list' })
      } catch (_error) {
        metrics.count('hops.relay.screen.record_failed')
      }
      refuse('RECIPIENT_REFUSED', 403, 'A destination is on this node\'s refused list.', { kind: 'listed', purpose: target.purpose })
    }
    if (!config.screener.localFlags) return 'no_list'
    let found: Awaited<ReturnType<NonNullable<Screener['localFlags']>>>
    try {
      found = await config.screener.localFlags([...needs.targets,
        ...needs.targets.flatMap(target => sameKeyTwinsOf(target.address, target.chain).map(twin => ({ ...twin, purpose: `${target.purpose}_twin`, optional: true })))])
    } catch (error) {
      if (error instanceof V2ScreeningRefusedError) {
        metrics.count('hops.relay.screen.local.unscreenable')
        refuse('RECIPIENT_REFUSED', 403, 'A destination cannot be screened.', { kind: error.kind })
      }
      if (error instanceof V2ScreeningUnavailableError) {
        refuse('RELAY_UNAVAILABLE', 503, 'This node cannot screen these destinations right now. Ask another node.', { kind: 'screening_unavailable' }, error.retryAfterSeconds)
      }
      throw error
    }
    if (!found) return 'no_list'
    if (found.flagged.size) {
      metrics.count('hops.relay.screen.local.flagged')
      refuse('RECIPIENT_REFUSED', 403, 'A destination is on a sanctions or risk list this node screens against.', { kind: 'flagged' })
    }
    if (found.unscreenable) {
      metrics.count('hops.relay.screen.local.unscreenable')
      refuse('RECIPIENT_REFUSED', 403, 'A destination cannot be screened.', { kind: 'unscreenable' })
    }
    return 'clean'
  }
  const screen = async (messages: ParsedExecuteMsg[], charge?: (targets: number) => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        run(messages, charge),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new V2ScreeningUnavailableError()), deadlineMs) }),
      ])
    } catch (error) {
      if (error instanceof V2ScreeningUnavailableError) {
        metrics.count('hops.relay.screen.timeout')
        refuse('RELAY_UNAVAILABLE', 503, 'This node cannot screen the destinations of this relay right now. Ask another node.', { kind: 'screening_unavailable' }, 30)
      }
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  return Object.assign(screen, { local })
}
