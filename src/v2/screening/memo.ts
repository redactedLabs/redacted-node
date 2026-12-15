import { isChainAddress, normalizeAddress, THOR_CHAIN, thorAddress } from './addresses'
import { V2ScreeningRefusedError } from './errors'

/**
 * Screening targets of a THORChain memo, for every memo form the K contract
 * accepts (fee_native.rs, THORNode v3.20.3) and nothing else:
 *
 * - swap `=|SWAP|swap|s : ASSET : DEST[/REFUND] : LIMIT[/INTERVAL/QTY] : AFFILIATES : FEES`
 *   with full asset ids or THORNode's short codes (`=:e:0x…`, `=:b:bc1…`, `=:r:thor1…`);
 * - add liquidity `+|ADD|add : POOL : PAIREDADDR : AFFILIATE : FEE`;
 * - withdraw liquidity `-:POOL:BPS` (no address);
 * - secured-asset exit `secure-:ADDR` (the Layer-1 address of the asset's chain).
 *
 * Open-all N4 (THORNode v3.21.0, the Strict node): with `zeroAmountDeposits` (the account's code takes a zero-amount
 * `thorchain_deposit` for any memo, errata E-91, so a stake can be left again), also
 *
 * - TCY staking `tcy+` and unstaking `tcy-:BPS`, RUNEPool `pool+` and `pool-:BPS[:AFFILIATE:FEE]` (they pay the sender only);
 * - a limit swap `=<` (a swap's fields) and its change or cancel `m=<:SOURCE:TARGET:AMOUNT` with a zero amount (names no address);
 * - a node bond `bond:<node>` of RUNE (the node's thor1 address is screened) and its `unbond:<node>:<amount>` with a zero amount (THORNode
 *   pays the bond provider, the sender; nothing is screened, so a bond can always be left). Owner's decision of 2026-12-06: the own-funds
 *   replay keeps a bond as the position `bond:<node>` (fundingSources.ts, ownFunds.ts).
 *
 * The account's own money comes back own from each of them (REVIEW-node M3, after VERIFY2 H2/M1 held TCY and RUNEPool back): the
 * own-funds replay keeps what the account put into an LP pool, RUNEPool or TCY staking as that position's (THORNode's `add_liquidity`,
 * `rune_pool_deposit`, `tcy_stake`) and draws an LP withdraw's outbound, a RUNEPool withdrawal and a TCY unstake (`withdraw`,
 * `rune_pool_withdraw`, `tcy_unstake`) on it (fundingSources.ts, ownFunds.ts).
 *
 * and, with `aggregators` (the Strict node), a swap with a DEX aggregator `… : AFFILIATES : FEES : AGGREGATOR : TARGET_TOKEN : TARGET_LIMIT`: the aggregator and the
 * target token are screened as addresses of the swap's out chain (a suffix THORNode resolves against its own list is refused: it names
 * nothing this node can screen). Trade accounts (`trade+`, `trade-`) stay refused: the proxy's asset map sends no trade asset (`~`), so
 * a coin put in could never leave again; for the same reason a swap or limit swap to a trade asset (`=:BTC~BTC:…`) is refused (errata
 * E-101 (1)). THORNode v3.21.0 has no `x:` or `exec` memo.
 *
 * Prefixes are read case-insensitively, as THORNode reads them, so a memo the
 * contract would only accept before strict mode still has its destinations
 * screened. Any other memo type is unscreenable and refused.
 *
 * THORNames are refused (except the reviewed affiliates): a name can point
 * somewhere else by the time the swap executes, so screening it proves
 * nothing. Every destination must be an address of its chain in a form
 * THORNode reads as an address, never as a name (`isChainAddress`).
 *
 * Affiliates (partner-spec §6.3 N6, `affiliatePairs`, the Strict node): the reviewed list holds `name:bps` pairs (default
 * `rj:50,redacted:30`), so no fork can mark its users on chain: a memo passes with no affiliate or with exactly one listed pair; a raw
 * address, another bps and several names are refused. A bare name in the list keeps the older meaning (that name with any bps). Without
 * `affiliatePairs` (the K node) a reviewed name passes with any bps and a THORChain account is screened as the affiliate.
 */

/** THORNode v3.20.3 short asset codes (`NewAssetWithShortCodesV3_1_0`), exact and case-sensitive. */
export const SHORT_CODE_CHAINS: Record<string, string> = {
  a: 'AVAX', ad: 'ADA', b: 'BTC', c: 'BCH', d: 'DOGE', do: 'DOT', e: 'ETH', f: 'BASE', g: 'GAIA',
  l: 'LTC', m: 'XMR', o: 'SOL', p: 'POL', r: 'THOR', s: 'BSC', ta: 'TAO', tr: 'TRON', u: 'SUI',
  x: 'XRP', z: 'ZEC',
}

const SWAP = new Set(['=', 'swap', 's'])
const ADD = new Set(['+', 'add', 'a'])
const WITHDRAW = new Set(['-', 'withdraw', 'wd'])
const SECURED_EXIT = 'secure-'
/** Open-all N4 (THORNode v3.21.0 `memo.go`): served only where the account takes a zero-amount deposit (`zeroAmountDeposits`). */
const TCY_STAKE = 'tcy+'
const TCY_UNSTAKE = 'tcy-'
const POOL_DEPOSIT = 'pool+'
const POOL_WITHDRAW = 'pool-'
const LIMIT_SWAP = '=<'
const MODIFY_LIMIT_SWAP = 'm=<'
/** Owner's decision of 2026-12-06 (node bonds): a bond provider's own BOND and UNBOND (THORNode v3.21.0 `memo_bond.go`, `memo_unbond.go`). */
const BOND = 'bond'
const UNBOND = 'unbond'
const SERVED_ZERO_AMOUNT_TYPES = new Set([TCY_STAKE, TCY_UNSTAKE, POOL_DEPOSIT, POOL_WITHDRAW, LIMIT_SWAP, MODIFY_LIMIT_SWAP, BOND, UNBOND])
/** Other THORNode memo types (v3.21.0 and older forms): none is an accepted private action, so none is served. */
const OTHER_TYPES = new Set([
  'loan+', '$+', 'loan-', '$-', 'trade+', 'trade-', 'secure+', 'leave',
  '~', 'name', 'n', 'noop', 'out', 'refund', 'migrate', 'ragnarok', 'reserve', 'consolidate',
  'tcy', '=>', 'limito', 'lo', 'modify', 'switch', 'runepool+', 'runepool-',
  'x', 'exec', 'r', 'p', 'pol+', 'pol-', 'm', 'maint', 'donate', 'd', 'v', 'reference', 'rebond', 'stable+', 'stable-',
  'operator', 'bondyield',
])

export type MemoTarget = {
  value: string
  chain: string
  purpose: 'memo_destination' | 'memo_refund' | 'memo_affiliate' | 'memo_paired_address' | 'secured_exit_l1' | 'memo_aggregator' | 'memo_aggregator_target'
    | 'memo_bond_node'
}

/** How a memo is read (memoScreeningTargets). */
export type MemoContext = {
  /** Chain of the asset the call deposits (THORChain `asset.chain`). */
  assetChain: string
  reviewedAffiliates: ReadonlySet<string>
  /** Partner-spec §6.3 N6: the reviewed affiliates are `name:bps` pairs, and a raw address, other bps or several names are refused. */
  affiliatePairs?: boolean
  /** Open-all N4: the account takes a zero-amount `thorchain_deposit` for any memo (errata E-91), so TCY, RUNEPool and limit swaps are served. */
  zeroAmountDeposits?: boolean
  /** The call's amount in base units, where the memo comes with one (`m=<` is served only with 0: it moves no coin). */
  amount?: string
  /** Open-all N4 (the Strict node): a swap may name a DEX aggregator and its target token, each screened as an address of the out chain. */
  aggregators?: boolean
  /**
   * NODE STEP 3 (review H3, errata E-106): a liquidity add with no paired address to a pool whose record a stranger can stage for the
   * account (stageableAddPool) is handed here with that record's pool, instead of refused; the caller reads the record before it relays
   * (relayScreen.ts). Given only for the account's own RUNE deposit on release C; absent: refused.
   */
  unpairedAdd?: (pool: string) => void
  /**
   * Review M1 (node bonds): a `bond:<node>` of the account's own RUNE is handed here with its node, and the caller reads THORNode's record
   * of that node before it relays (relayScreen.ts `bondNodes`: the node exists, lists the account as a bond provider, and is not operated
   * by it). Absent: refused, as is a bond inside a contract message.
   */
  bondNode?: (node: string) => void
}

/** A basis-points field of THORNode's: a decimal integer without a leading zero, at most 10,000. */
const isBps = (value: string | undefined, min = 0): value is string => value !== undefined && /^(0|[1-9]\d{0,4})$/.test(value) && Number(value) >= min && Number(value) <= 10_000

function unscreenable(): never {
  throw new V2ScreeningRefusedError('unscreenable')
}

/**
 * Review H3: the pool whose liquidity record a stranger can stage for the account, as THORNode names that record, for a pool field of an
 * add memo. THORNode keys an add from THORChain by its sender's RUNE address (handler.go `getMsgAddLiquidityFromMemo`), and an add from a
 * Layer-1 chain `+:POOL:<account>` stages its asset side under the account named; the account's next add without a paired address then
 * commits that side into one position whose asset address is the stranger's (handler_add_liquidity.go `addLiquidity`).
 * - `CHAIN.SYMBOL` of a Layer-1 chain: that pool (in upper case, as THORNode writes it);
 * - the secured spelling `CHAIN-SYMBOL`: THORNode adds it to the Layer-1 pool `CHAIN.SYMBOL` (`asset.GetLayer1Asset()`), the same record;
 * - a short code of a Layer-1 chain (`b`, `e`, …): '' (stageable, but its pool is not named here: refused, the client spells the pool);
 * - undefined: no stranger can stage it: a THORChain pool `THOR.X` (THORNode keys both sides of a native add by its sender), a synth or
 *   trade form (THORNode holds no such pool), or a name it cannot read (refused by the caller).
 */
export const stageableAddPool = (asset: string): string | undefined => {
  if (Object.prototype.hasOwnProperty.call(SHORT_CODE_CHAINS, asset)) return SHORT_CODE_CHAINS[asset] === THOR_CHAIN ? undefined : ''
  const match = /^([A-Z0-9]{1,12})([.\-/~])([A-Z0-9._\-]{1,128})$/.exec(asset.toUpperCase())
  if (!match || match[1] === THOR_CHAIN || (match[2] !== '.' && match[2] !== '-')) return undefined
  return `${match[1]}.${match[3]}`
}

/** The chain a swap to (or liquidity in) this asset pays out on; undefined when unknown. */
export const memoAssetChain = (asset: string): string | undefined => {
  if (Object.prototype.hasOwnProperty.call(SHORT_CODE_CHAINS, asset)) return SHORT_CODE_CHAINS[asset]
  const upper = asset.toUpperCase()
  const match = /^([A-Z0-9]{1,12})([.\-/~])[A-Z0-9._\-]{1,128}$/.exec(upper)
  if (!match) return undefined
  // Secured (-), synthetic (/) and trade (~) assets live on THORChain.
  return match[1] === THOR_CHAIN || match[2] !== '.' ? THOR_CHAIN : match[1]
}

const addressTarget = (value: string, chain: string, purpose: MemoTarget['purpose']): MemoTarget => {
  if (value.length > 128 || !/^[\x21-\x7e]+$/.test(value) || /[:/]/.test(value)) unscreenable()
  // THORNode reads a THORChain account in any letter case, on any asset's
  // destination; it is screened as that account.
  const thor = thorAddress(value)
  if (thor) return { value: thor, chain: THOR_CHAIN, purpose }
  // Anything else must be an address of the destination's chain; a THORName
  // or an unreadable string is refused, never screened as text.
  if (!isChainAddress(value, chain)) unscreenable()
  return { value: normalizeAddress(value), chain, purpose }
}

const affiliateTargets = (names: string, bps: string | undefined, context: MemoContext): MemoTarget[] => {
  if (!names) return []
  const reviewed = context.reviewedAffiliates
  if (context.affiliatePairs) {
    // Partner-spec §6.3 N6: exactly one listed pair (or a bare listed name, which keeps any bps); a raw address, another bps, several
    // names: refused, so that no client can mark its users on chain through the affiliate field.
    if (names.includes('/') || thorAddress(names)) return unscreenable()
    if (reviewed.has(names)) return []
    if (isBps(bps) && reviewed.has(`${names}:${bps}`)) return []
    return unscreenable()
  }
  return names.split('/').flatMap((name): MemoTarget[] => {
    if (!name) return unscreenable()
    if (reviewed.has(name)) return []
    // An affiliate is paid on THORChain: a THORChain account is screened;
    // any other THORName is refused (its aliases can change after screening).
    const thor = thorAddress(name)
    if (thor) return [{ value: thor, chain: THOR_CHAIN, purpose: 'memo_affiliate' }]
    return unscreenable()
  })
}

/** A swap's (or limit swap's) fields: destination, refund, limit, affiliates, and a DEX aggregator with its target token. */
const swapTargets = (parts: string[], context: MemoContext): MemoTarget[] => {
  if (parts.length < 3 || parts.length > 9) return unscreenable()
  // REVIEW1-node (errata E-101 (1)): no trade asset (`BTC~BTC`) as the target. THORNode credits such a swap to the destination's trade
  // account, which a Spending account never leaves (its `MsgDeposit` carries no trade coin), as with `trade+`: the coins would be out of
  // its reach for good. Every form THORNode pays as a bank coin (`CHAIN.SYMBOL`, secured `CHAIN-SYMBOL`, synth `CHAIN/SYMBOL`, a short
  // code) stays.
  if (parts[1].includes('~')) return unscreenable()
  const chain = memoAssetChain(parts[1])
  if (!chain) return unscreenable()
  const [destination, refund, ...extra] = parts[2].split('/')
  if (extra.length) return unscreenable()
  const targets: MemoTarget[] = []
  // An empty destination pays the sender: the sub-wallet itself.
  if (destination) targets.push(addressTarget(destination, chain, 'memo_destination'))
  if (refund !== undefined) {
    if (!refund || !destination) return unscreenable()
    // All private deposits start on THORChain: a refund goes to a THORChain account.
    const thor = thorAddress(refund)
    if (!thor) return unscreenable()
    targets.push({ value: thor, chain: THOR_CHAIN, purpose: 'memo_refund' })
  }
  targets.push(...affiliateTargets(parts[4] ?? '', parts[5], context))
  if (parts.length > 6) {
    if (!context.aggregators) return unscreenable()
    // Open-all N4: a DEX aggregator (THORNode `DexAggregator`, `DexTargetAddress`, `DexTargetLimit`): THORChain pays the out coin to the
    // aggregator contract, which swaps it into the target token for the destination. Both are screened as addresses of the out chain; the
    // destination must be named (it is who the aggregator pays); a suffix THORNode resolves against its own list is no address and refused.
    if (!destination || !parts[6]) return unscreenable()
    targets.push(addressTarget(parts[6], chain, 'memo_aggregator'))
    if (parts[7]) targets.push(addressTarget(parts[7], chain, 'memo_aggregator_target'))
    if (parts[8] !== undefined && parts[8] !== '' && !/^(\d{1,78}|[1-9]\d{0,29}e\d{1,2})$/.test(parts[8])) return unscreenable()
  }
  return targets
}

/** The memo's screening targets; throws V2ScreeningRefusedError('unscreenable') for any other form. */
export const memoScreeningTargets = (memo: string, context: MemoContext): MemoTarget[] => {
  if (typeof memo !== 'string' || memo.length < 1 || memo.length > 250 || !/^[\x21-\x7e]+$/.test(memo)) return unscreenable()
  const parts = memo.split(':')
  const type = parts[0].toLowerCase()
  if (SWAP.has(type)) return swapTargets(parts, context)
  if (ADD.has(type)) {
    if (parts.length < 2 || parts.length > 5) return unscreenable()
    const chain = memoAssetChain(parts[1])
    if (!chain) return unscreenable()
    const targets: MemoTarget[] = []
    // A pool whose record a stranger can stage (stageableAddPool: a Layer-1 pool in any spelling, the secured one included) needs the
    // paired address named: without it THORNode completes any position someone staged for this sub-wallet, whose asset side a later
    // `-:POOL` pays to an address nobody screened (review H3). Named, it is screened here and THORNode refuses a staged position with
    // another address. NODE STEP 3: on release C the caller may read the record instead (`unpairedAdd`, errata E-106's check).
    const unpaired = parts[2] ? undefined : stageableAddPool(parts[1])
    if (unpaired !== undefined && (!unpaired || !context.unpairedAdd)) return unscreenable()
    if (parts[2]) targets.push(addressTarget(parts[2], chain, 'memo_paired_address'))
    targets.push(...affiliateTargets(parts[3] ?? '', parts[4], context))
    if (unpaired) context.unpairedAdd?.(unpaired)
    return targets
  }
  if (WITHDRAW.has(type)) {
    // `-:POOL:BPS[:ASSET]` pays the liquidity owner; it names no address.
    if (parts.length < 3 || parts.length > 4 || !memoAssetChain(parts[1])) return unscreenable()
    return []
  }
  if (type === SECURED_EXIT) {
    if (parts.length !== 2 || !parts[1]) return unscreenable()
    // THORNode reads exactly one literal address (no THORName) on the asset's own chain.
    if (context.assetChain.toUpperCase() === THOR_CHAIN || thorAddress(parts[1])) return unscreenable()
    return [addressTarget(parts[1], context.assetChain.toUpperCase(), 'secured_exit_l1')]
  }
  if (SERVED_ZERO_AMOUNT_TYPES.has(type)) {
    // Open-all N4: only where the account can make a zero-amount deposit (errata E-91). Before it, `tcy-` and `pool-` cannot run from a
    // Spending account (THORNode needs zero coins for them), so a stake put in by `tcy+` or `pool+` could never leave again.
    if (!context.zeroAmountDeposits) return unscreenable()
    if (type === TCY_STAKE || type === POOL_DEPOSIT) {
      // THORNode reads no field: the sender stakes the coin it sends.
      if (parts.length !== 1) return unscreenable()
      return []
    }
    if (type === TCY_UNSTAKE) {
      // `tcy-:BPS` pays the staker (the sender).
      if (parts.length !== 2 || !isBps(parts[1], 1)) return unscreenable()
      return []
    }
    if (type === POOL_WITHDRAW) {
      // `pool-:BPS[:AFFILIATE:FEE]` pays the depositor (the sender); an affiliate is paid on THORChain, under the rule for affiliates.
      if (parts.length < 2 || parts.length > 4 || !isBps(parts[1], 1)) return unscreenable()
      return affiliateTargets(parts[2] ?? '', parts[3], context)
    }
    if (type === LIMIT_SWAP) return swapTargets(parts, context)
    if (type === BOND) {
      // `bond:<node>`: the provider's own bond of the RUNE it sends. Only the node is named (no provider or operator fee field: those are
      // the operator's whitelist and settings); it must be a literal thor1 address, never a THORName, and the coin RUNE on THORChain.
      // Review M1: only where the caller reads the node's record first (`bondNode`).
      const node = parts.length === 2 ? thorAddress(parts[1]) : undefined
      if (!node || context.assetChain.toUpperCase() !== THOR_CHAIN || !context.bondNode) return unscreenable()
      context.bondNode(node)
      return [{ value: node, chain: THOR_CHAIN, purpose: 'memo_bond_node' }]
    }
    if (type === UNBOND) {
      // `unbond:<node>:<amount>`: THORNode needs zero coins and pays the bond provider (the sender), so nothing is screened: a bond put in
      // can always be left, even if its node was listed since. No provider field (that is the operator unbonding someone else). An amount
      // of 0 (or above the bond) leaves the provider's whole bond (helpers.go refundBond).
      if (parts.length !== 3 || !thorAddress(parts[1]) || !/^(0|[1-9]\d{0,29})$/.test(parts[2]) || context.amount !== '0') return unscreenable()
      return []
    }
    // `m=<:SOURCE_COIN:TARGET_COIN:AMOUNT`: changes (0: cancels) the sender's own limit swap; it names no address and moves no coin, so it
    // is served only with a zero amount.
    if (parts.length !== 4 || context.amount !== '0' || !/^\d{1,78}$/.test(parts[3])) return unscreenable()
    // Each coin is THORNode's `<amount><asset>` (`1000000BTC.BTC`, `500rune`): an amount and an asset, no address.
    if (![parts[1], parts[2]].every(coin => /^\d{1,78}[A-Za-z][A-Za-z0-9._\-/~]{1,140}$/.test(coin))) return unscreenable()
    return []
  }
  return unscreenable()
}

/**
 * Whether a string inside a contract message reads as a THORChain memo. A
 * one-letter type (`s:`, `a:`, `x:`, …) counts when a second field follows or
 * its first field is an asset (`a:BTC.BTC`), so a value like `a:1` is not one;
 * `r:` (a reference to a stored memo) always counts.
 */
export const looksLikeMemo = (value: string): boolean => {
  const index = value.indexOf(':')
  if (index < 1 || index > 12) return false
  const type = value.slice(0, index).toLowerCase()
  if (!(SWAP.has(type) || ADD.has(type) || WITHDRAW.has(type) || type === SECURED_EXIT || SERVED_ZERO_AMOUNT_TYPES.has(type) || OTHER_TYPES.has(type))) return false
  if (!/^[a-z]$/.test(type) || type === 'r') return true
  const parts = value.split(':')
  return parts.length >= 3 || memoAssetChain(parts[1]) !== undefined
}
