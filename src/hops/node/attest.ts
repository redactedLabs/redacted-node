import { attestationBaseHeight } from '../../v2/nodeApi'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { SWAP_IN_PROGRESS_RETRY_SECONDS, V2DepositSourceRefusedError, V2ScreeningRefusedError, V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { moduleAccount, THORNODE_MODULE_NAMES } from '../../v2/screening/fundingSources'
import { DepositSourceCheck } from '../../v2/screening/depositSources'
import { ScreeningDecision } from '../../v2/screening/log'
import { Screener } from '../../v2/screening/screener'
import { sameKeyTwins } from '../../v2/screening/twins'
import { isAccountAddress } from '../../v2/node/contract'
import { fromHex32, isHex32, isRecord, isU64Number, MAX_U128 } from '../primitives/bytes'
import { depositLeaf, MAX_ATTESTATION_VALIDITY, ownFundsLeaf, ownReturnAdmitLeaf, screenedReturnLeaf } from '../protocol/attestation'
import { Deployment } from '../protocol/deployment'
import { SLOT_COUNT } from '../protocol/trees'
import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { DepositAttestationLedger } from './attestLedger'
import { HopsChain, validNativeDenom } from './chain'
import { PendingEntry } from './chainTypes'
import { GrantWatch } from './grantWatch'
import { admissionWindows, coinInSolvencyAlarm, coinSolvencyAlarm, HopsMonitor, HopsSnapshot, isRescueBuild, newAccountsPaused, strictScreeningOf } from './monitor'
import { decidePendingReturn, decideSlotReturn, orderCanReturn, OwnFundsSource, slotTotals } from './ownFunds'
import { OwnLeafEncodingError, ownLeafFormOf, slotsUsedOf } from './ownLeafForm'
import { ReserveDebit } from '../../v2/screening/ownFunds'
import { RootBatcher, RootUnavailableError } from './roots'

/**
 * The attestation service (spec §8.2): `POST /attest/deposit` and `POST /attest/return`. Each request carries exactly the
 * fields its action publishes on chain (privacy rule N2) and gets one leaf under this block's signed root (§7.3).
 *
 * Deposits: the depositor is screened (Ozone, and the same key's other addresses); a live answer gives `degraded = 0`, a
 * degraded basis `degraded = 1`, which the node refuses to sign while strict screening applies; a flag refuses. The
 * depositor's sources are checked as today (node pass J) on a full screening. E-2: while the node switch "pause new
 * private accounts" is on, a depositor that never deposited before is paused; every other deposit is not.
 *
 * Returns: a Spending account's own money (§6.6.6, §8.2). The node attests the return's slots only for the account's
 * current nonce (so the attestation dies with the account's next signed message: the D12b race is closed; errata E-67: a return
 * by standing order leaves the nonce alone, its slots' inners keep a leaf from being used twice), only for
 * slots that are unused, only for coins the account holds, and only within its own value per denomination
 * (ownFunds.ts). Third-party money is never attested as own: it returns through the admission window. Errata E-108 (release C): the
 * leaf also binds the account's `slots_used` as read with the nonce, which every return raises, a standing order's included, so a leaf
 * granted before an order's return dies with it (ownLeafForm.ts); the node grants it beside a live order. On release B (the leaf binds
 * the nonce only) REVIEW1-node holds: never while a standing order of the account can return one of the coins (`orderCanReturn`), since
 * the order's return would leave the leaf valid after it took the same own value; the relay takes no such leaf on a return by standing
 * order either (relay.ts `checkReturn`).
 *
 * Pass 14 (errata E-52, decisions D3 and D5): `POST /attest/screened-return` issues the screened-return leaf for third-party money
 * the node has screened (the account itself, and its funding sources through the reject voter's accounting: a return that would move
 * value held back for a flagged or unscreenable source is refused), valid 30 blocks, with no own-value check; the return then waits
 * `return_delay_blocks` (0 = at once) instead of the unattested wait. Errata E-116 (release C): the leaf binds `slots_used` as read with the
 * nonce, as the own-funds leaf does, so a standing order's return between the grant and the leaf's use kills it; on release B it binds the
 * nonce only (known issue KI-10 of the contract tree). `/attest/return` says whether this node can issue one
 * (`screened_available`). The zero-window rule: while the deposit window in force is 0 a deposit leaf is signed only after the full
 * source check (a node without pass J, a light node, answers `window_zero_light_node`, and a degraded screening is refused); while
 * the unattested wait is 0 a screened leaf needs the accounting likewise. Deposit leaves are valid 30 blocks (D14), returns keep 300.
 */

export type HttpAnswer = { status: number; body: Record<string, unknown>; retryAfter?: number }
/** Errata E-75 (14): called where a route reaches its screen, the first thing of it that writes on the record: spends one of the client's attestations of today, or answers why not. */
export type SpendAttestation = () => HttpAnswer | undefined

/** A native denomination as the proxy's `valid_native_denom` takes it (upper case included: a default-class token, errata E-84). */
const DENOM = { test: validNativeDenom }
const amountOf = (value: unknown): bigint | undefined => {
  if (typeof value !== 'string' || !/^[1-9]\d{0,38}$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed <= MAX_U128 ? parsed : undefined
}
const keysAre = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).sort().join(',') === keys.slice().sort().join(',')

/** The default validity of an own-funds attestation (blocks after its base height), within the contract's 600. */
export const DEFAULT_ATTESTATION_VALIDITY = 300
/** D14: a deposit leaf binds no balance, so it is short-lived (the source check is a point-in-time check); likewise the screened-return leaf (D5). */
export const DEFAULT_DEPOSIT_ATTESTATION_VALIDITY = 30
export const DEFAULT_SCREENED_ATTESTATION_VALIDITY = 30

export type AttestationDeps = {
  deployment: Deployment
  operator: string
  prefix: string
  chain: HopsChain
  monitor: HopsMonitor
  batcher: RootBatcher
  screener: Screener
  /** Node pass J: where a deposit's money came from (a full node only). */
  depositSources?: DepositSourceCheck
  /** D14: the deposit leaves this node signed that are neither included nor expired (subtracted from the depositor's balance). */
  attestLedger?: DepositAttestationLedger
  /** Own-funds readings; absent: this node attests no returns (a light node without a trusted tracing RPC). */
  ownFunds?: OwnFundsSource
  /** The reject voter's accounting of an account and its funding sources (E-52): absent, this node issues no screened-return leaf. */
  accounting?: Pick<ShieldAccounting, 'account'>
  /** The screening record (duty 4): an own-funds grant that cannot be recorded is not given. */
  record?: (decision: ScreeningDecision) => void
  /** WH-H17 H14: the return leaves granted, watched until they expire (grantWatch.ts: counted and logged when the chain never saw them). */
  grantWatch?: GrantWatch
  /** The own-funds leaf's validity (blocks); deposit and screened-return leaves have their own, 30 by default. */
  validityBlocks?: number
  depositValidityBlocks?: number
  screenedValidityBlocks?: number
  /** The independent read failovers' heights (an attestation's base height is at most their minimum). */
  failoverHeights?: () => Promise<number[]>
  failoversConfigured?: number
  metrics?: V2RelayMetrics
  clock?: () => number
}

const unavailable = (code: string, kind: string, retryAfter = 30): HttpAnswer =>
  ({ status: 503, body: { error: 'This node cannot attest this right now. Try again shortly or ask another node.', code, kind }, retryAfter })

/**
 * Errata E-10: the rescue build takes no deposit and no return (contract.rs `rescue_allows`), so a leaf for one would never be used: the node
 * signs none and says why, finally (the client's money stays where it is; exits and sweeps home go through the relay).
 */
const rescueAnswer = (): HttpAnswer => ({ status: 409, body: { error: 'The Reserve runs its rescue build: it takes no deposit and no return, so this node signs no attestation. Exits and sweeps home still go through.', code: 'RESCUE_BUILD' } })

/** The gate's answer: D16's calm standby answer, otherwise transient. */
const gateAnswer = (reason: string, code: string): HttpAnswer => reason === 'node_standby'
  ? { status: 503, body: { error: 'This node is on standby and serves no requests until a churn gives it a slot. Ask another node.', code: 'NODE_STANDBY' } }
  : unavailable(code, reason)

/** The expiry of an attestation: its base height (bounded as today, nodeApi.ts attestationBaseHeight) plus the validity. */
const attestationExpiry = async (deps: AttestationDeps, validityBlocks: number): Promise<{ base: number; expiry: number } | undefined> => {
  const snapshot = deps.monitor.snapshot()
  if (!snapshot) return undefined
  const validity = Math.min(validityBlocks, MAX_ATTESTATION_VALIDITY - 10)
  let heights: [number, number[]]
  try {
    heights = await Promise.all([deps.chain.height(), deps.failoverHeights && (deps.failoversConfigured ?? 0) > 0 ? deps.failoverHeights() : Promise.resolve([])])
  } catch (_error) {
    return undefined
  }
  const baseOf = (verified: { height: number; at: number }) => attestationBaseHeight({
    verified, now: (deps.clock ?? Date.now)(), rpc: heights[0], failovers: heights[1],
    failoversConfigured: deps.failoverHeights ? deps.failoversConfigured ?? 0 : 0,
  })
  let base = baseOf({ height: snapshot.height, at: snapshot.at })
  // The chain moved faster than the last reading allows (a burst of blocks): read the node's state again once, then decide.
  if (base.refused === 'height_disagreement') {
    const fresh = await deps.monitor.refresh().catch(() => undefined)
    if (fresh) base = baseOf({ height: fresh.height, at: fresh.at })
  }
  if (base.refused !== undefined) return undefined
  return { base: base.height, expiry: base.height + validity }
}

export const parseDepositRequest = (body: unknown, prefix: string) => {
  if (!isRecord(body) || !keysAre(body, ['depositor', 'denom', 'amount', 'inner'])) return undefined
  const amount = amountOf(body.amount)
  if (!isAccountAddress(body.depositor, prefix) || typeof body.denom !== 'string' || !DENOM.test(body.denom) || amount === undefined || !isHex32(body.inner)) return undefined
  return { depositor: body.depositor as string, denom: body.denom, amount, inner: fromHex32(body.inner) }
}

export const attestDeposit = async (deps: AttestationDeps, body: unknown, spend?: SpendAttestation): Promise<HttpAnswer> => {
  const metrics = deps.metrics ?? noRelayMetrics
  const outcome = (name: string) => metrics.count(`hops.attest.deposit.${name}`)
  const request = parseDepositRequest(body, deps.prefix)
  if (!request) {
    outcome('invalid')
    return { status: 400, body: { error: 'Invalid deposit attestation request', code: 'INVALID_REQUEST' } }
  }
  // A refund goes only to the depositor: a THORNode module account (no key) could never take one. Final.
  if (THORNODE_MODULE_NAMES.some(name => moduleAccount(name, deps.prefix) === request.depositor)) {
    outcome('depositor_cannot_take_refund')
    return { status: 403, body: { error: 'A deposit from this address could never be refunded. Deposit from your own wallet.', code: 'DEPOSITOR_REFUSED', kind: 'depositor_cannot_take_refund' } }
  }
  const gate = deps.monitor.nodeGate()
  if (gate.open === false) {
    outcome(gate.reason)
    return gateAnswer(gate.reason, 'ATTESTATION_UNAVAILABLE')
  }
  if (isRescueBuild(deps.monitor.snapshot())) {
    outcome('rescue_build')
    return rescueAnswer()
  }
  const snapshot = deps.monitor.snapshot()!
  // The contract refuses new deposits in Alarm, Bunker-P, a pause and the emergency exit: nothing is signed for one.
  if (!snapshot.mode.depositsOpen || snapshot.mimir.pauseDeposits) {
    outcome('deposits_paused')
    return { status: 503, body: { error: 'Deposits are paused on the network right now. Nothing was signed.', code: 'DEPOSITS_PAUSED' }, retryAfter: 600 }
  }
  // Errata E-132 (release C): a coin whose own solvency Alarm runs takes no deposit, whatever `open` says.
  let coinAlarm: boolean
  try {
    coinAlarm = await coinSolvencyAlarm(snapshot, request.denom, denom => deps.chain.lane(denom))
  } catch (_error) {
    outcome('chain_unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  if (coinAlarm) {
    outcome('coin_solvency_alarm')
    return { status: 503, body: { error: 'Deposits of this coin are paused on the network right now (its solvency Alarm). Nothing was signed.', code: 'DEPOSITS_PAUSED', kind: 'coin_solvency_alarm', denom: request.denom }, retryAfter: 600 }
  }
  // E-2: "pause new private accounts" pauses a depositor never seen before, and nothing else. A contract that cannot say whether the
  // depositor was seen decides alone (the attestation is then signed; the contract refuses the deposit if it must).
  if (newAccountsPaused(snapshot)) {
    let seen: boolean | undefined
    try {
      seen = await deps.chain.depositorSeen(request.depositor)
    } catch (_error) {
      outcome('chain_unavailable')
      return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
    }
    if (seen === false) {
      outcome('new_accounts_paused')
      return { status: 503, body: { error: 'New private accounts are paused on the network right now; existing ones are not affected. Nothing was signed.', code: 'NEW_ACCOUNTS_PAUSED' }, retryAfter: 600 }
    }
  }
  // Faerie gold (§4.6): an inner the contract has seen reverts the deposit; the client moves to its next counter.
  try {
    if (await deps.chain.innerSeen(request.inner)) {
      outcome('inner_seen')
      return { status: 409, body: { error: 'This inner was used before. Use the next deposit counter.', code: 'INNER_SEEN' } }
    }
  } catch (_error) {
    outcome('chain_unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const spent = spend?.()
  if (spent) {
    outcome('allowance_spent')
    return spent
  }
  let degraded = false
  try {
    const twins = sameKeyTwins(request.depositor).filter(twin => deps.screener.screens?.(twin.chain) ?? true)
    const report = await deps.screener.screen([
      { address: request.depositor, chain: 'THOR', purpose: 'deposit_depositor' },
      ...twins.map(twin => ({ ...twin, purpose: 'deposit_depositor_twin', optional: true })),
    ], { allowDegraded: true })
    degraded = report.degraded === true
  } catch (error) {
    if (error instanceof V2ScreeningRefusedError && error.kind === 'flagged') {
      outcome('screening_flagged')
      return { status: 403, body: { error: 'This address cannot deposit into Private Mode.', code: 'DEPOSITOR_REFUSED' } }
    }
    outcome('screening_unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', error instanceof V2ScreeningRefusedError ? 'unscreenable' : 'screening_unavailable',
      error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30)
  }
  // `degraded = 1` is refused by the contract while `strict_screening` is on: sign none then (another node may have a live answer).
  if (degraded && (deps.screener.strict() || strictScreeningOf(snapshot))) {
    outcome('screening_degraded_strict')
    return unavailable('ATTESTATION_UNAVAILABLE', 'screening_unavailable')
  }
  // D3: with the deposit window at 0 one node's leaf is the whole screening, so the full source check (pass J) is required: a node
  // without it (a light node) signs nothing, and a degraded screening is refused whatever `strict_screening` says.
  if (depositWindowZero(snapshot)) {
    if (!deps.depositSources) {
      outcome('window_zero_light_node')
      return { status: 503, body: { error: 'The deposit window is 0 and this node runs no full source check: it attests no deposit while it is. Ask a full node.', code: 'ATTESTATION_UNAVAILABLE', kind: 'window_zero_light_node' }, retryAfter: 600 }
    }
    if (degraded) {
      outcome('window_zero_degraded')
      return unavailable('ATTESTATION_UNAVAILABLE', 'screening_unavailable')
    }
  }
  // D14: what this node already attested for the depositor in this denomination and has not seen land is drawn on the same balance.
  let outstanding = 0n
  if (deps.attestLedger) {
    try {
      outstanding = await deps.attestLedger.outstanding(request.depositor, request.denom, snapshot.height, inner => deps.chain.innerSeen(inner))
      if (outstanding > 0n) {
        const balance = (await deps.chain.balances(request.depositor)).get(request.denom) ?? 0n
        if (balance - outstanding < request.amount) {
          outcome('outstanding_attestation')
          return { status: 503, body: { error: 'This node already attested deposits of this depositor that are not on chain yet; the balance does not cover this one as well. Let them land, or wait for them to expire.', code: 'ATTESTATION_UNAVAILABLE', kind: 'outstanding_attestation' }, retryAfter: 10 }
        }
      }
    } catch (_error) {
      outcome('chain_unavailable')
      return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
    }
  }
  if (!degraded && deps.depositSources) {
    try {
      await deps.depositSources(request.depositor, { denom: request.denom, amount: request.amount }, { outstanding })
    } catch (error) {
      if (error instanceof V2DepositSourceRefusedError) {
        outcome('source_flagged')
        return { status: 403, body: { error: 'Part of the funds this deposit would move came from a source this node cannot let into the Reserve.', code: 'DEPOSITOR_REFUSED', kind: error.kind } }
      }
      outcome('source_unavailable')
      return unavailable('ATTESTATION_UNAVAILABLE', error instanceof V2ScreeningRefusedError ? 'unscreenable' : 'screening_unavailable',
        error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30)
    }
  }
  const expiry = await attestationExpiry(deps, deps.depositValidityBlocks ?? DEFAULT_DEPOSIT_ATTESTATION_VALIDITY)
  if (!expiry) {
    outcome('chain_unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const leaf = depositLeaf(deps.deployment, {
    node: deps.operator, depositor: request.depositor, denom: request.denom, amount: request.amount, inner: request.inner,
    expiryHeight: expiry.expiry, degraded,
  })
  try {
    const attestation = await deps.batcher.issue(leaf, expiry.expiry)
    deps.attestLedger?.record({ depositor: request.depositor, denom: request.denom, amount: request.amount, inner: request.inner, expiryHeight: expiry.expiry })
    outcome(degraded ? 'signed_degraded' : 'signed')
    return { status: 200, body: { attestation, ...(degraded ? { degraded: true } : {}) } }
  } catch (error) {
    outcome('root_unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', error instanceof RootUnavailableError ? `root_${error.kind}` : 'error', 10)
  }
}

export type ReturnSlotRequest = { k: number; inner: Uint8Array; innerHex: string; denom: string; amount: bigint }

export const parseReturnRequest = (body: unknown, prefix: string) => {
  if (!isRecord(body) || !keysAre(body, ['account', 'account_nonce', 'slots'])) return undefined
  const { account, account_nonce: nonce, slots } = body
  if (!isAccountAddress(account, prefix) || typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0 ||
      !Array.isArray(slots) || slots.length < 1 || slots.length > 4) return undefined
  const parsed: ReturnSlotRequest[] = []
  for (const slot of slots) {
    if (!isRecord(slot) || !keysAre(slot, ['k', 'inner', 'denom', 'amount'])) return undefined
    const amount = amountOf(slot.amount)
    if (typeof slot.k !== 'number' || !Number.isInteger(slot.k) || slot.k < 0 || slot.k >= SLOT_COUNT || !isHex32(slot.inner) ||
        typeof slot.denom !== 'string' || !DENOM.test(slot.denom) || amount === undefined) return undefined
    parsed.push({ k: slot.k, inner: fromHex32(slot.inner), innerHex: slot.inner, denom: slot.denom, amount })
  }
  if (new Set(parsed.map(slot => slot.innerHex)).size !== parsed.length || new Set(parsed.map(slot => slot.k)).size !== parsed.length) return undefined
  return { account: account as string, nonce, slots: parsed }
}

const OWN_FUNDS_REFUSED = 'This node does not attest this return as the account\'s own funds. Ask for a screened-return leaf (POST /attest/screened-return), or send it without an attestation: it then waits in the admission window.'

/** D3: the deposit window in force is 0 (no incident, no DAO tightening); unknown on a proxy without `admission_config` reads as not zero. */
const depositWindowZero = (snapshot: HopsSnapshot): boolean => admissionWindows(snapshot)?.effective_deposit === 0
/** D3, D5: the unattested wait in force is 0: a screened leaf is then the whole screening of a third-party return. */
const unattestedWaitZero = (snapshot: HopsSnapshot): boolean => admissionWindows(snapshot)?.effective_unattested === 0

export const attestReturn = async (deps: AttestationDeps, body: unknown, spend?: SpendAttestation): Promise<HttpAnswer> => {
  const metrics = deps.metrics ?? noRelayMetrics
  const outcome = (name: string) => metrics.count(`hops.attest.return.${name}`)
  const request = parseReturnRequest(body, deps.prefix)
  if (!request) {
    outcome('invalid')
    return { status: 400, body: { error: 'Invalid return attestation request', code: 'INVALID_REQUEST' } }
  }
  if (!deps.ownFunds) {
    outcome('no_own_funds')
    return { status: 503, body: { error: 'This node attests no returns. Ask another node, or send the return without an attestation.', code: 'NODE_LIGHT' } }
  }
  const gate = deps.monitor.nodeGate()
  if (gate.open === false) {
    outcome(gate.reason)
    return gateAnswer(gate.reason, 'OWN_FUNDS_UNAVAILABLE')
  }
  if (isRescueBuild(deps.monitor.snapshot())) {
    outcome('rescue_build')
    return rescueAnswer()
  }
  const snapshot = deps.monitor.snapshot()!
  if (!snapshot.config.ownFundsFastPath) {
    outcome('fast_path_off')
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'own_funds_fast_path_off', 600)
  }
  if (snapshot.mode.bunkerP) {
    outcome('bunker_p')
    return { status: 503, body: { error: 'Returns are off in Bunker-P; Spending funds go home by sweep_home.', code: 'OWN_FUNDS_UNAVAILABLE', kind: 'returns_off' } }
  }
  const refused = (kind: string, extra: Record<string, unknown> = {}, record = true): HttpAnswer => {
    outcome(`refused_${kind}`)
    if (record) {
      try { deps.record?.({ address: request.account, chain: 'THOR', purposes: ['own_funds_return'], result: 'clean', basis: 'funding_history', ownFunds: { outcome: 'refused', kind } }) } catch (_error) { metrics.count('hops.attest.return.record_failed') }
    }
    // E-52: whether this node can issue a screened-return leaf instead (the client's next step).
    return { status: 403, body: { error: OWN_FUNDS_REFUSED, code: 'NOT_OWN_FUNDS', kind, screened_available: !!deps.accounting, ...extra } }
  }
  let account
  try {
    account = await deps.chain.account(request.account)
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  }
  if (!account) return refused('unknown_account', {}, false)
  // D12b: an attestation is for the current nonce only; it dies with the account's next signed message.
  if (account.nonce !== request.nonce) {
    outcome('nonce_moved')
    return { status: 409, body: { error: 'The account\'s nonce has moved. Ask again with its current nonce.', code: 'BAD_NONCE', nonce: account.nonce } }
  }
  // Errata E-108: the leaf the proxy checks (with the account's `slots_used`, or release B's), read before anything else of the request.
  let slotsUsed: number | null
  try {
    slotsUsed = slotsUsedOf(await ownLeafFormOf(deps), account)
  } catch (error) {
    if (error instanceof OwnLeafEncodingError) {
      outcome('leaf_encoding_differs')
      return unavailable('OWN_FUNDS_UNAVAILABLE', 'leaf_encoding_differs', 600)
    }
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  }
  if (request.slots.some(slot => slot.k >= account!.slotCount)) return refused('bad_slot', {}, false)
  try {
    for (const slot of request.slots) if (await deps.chain.innerSeen(slot.inner)) return refused('inner_seen', {}, false)
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const totals = slotTotals(request.slots)
  try {
    const balances = await deps.chain.balances(request.account)
    if (totals.some(total => (balances.get(total.denom) ?? 0n) < total.amount)) return refused('insufficient_balance', {}, false)
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  }
  // REVIEW1-node (own leaf twice, X1 after a standing order), release B only: no own-funds leaf while a standing order of the account can
  // return one of these coins (ownFunds.ts `orderCanReturn`). Such an account's returns go by its order with a screened-return leaf (a
  // return kit) or none; the final nonce check below closes the time between this read and the grant (setting an order moves the nonce).
  // Errata E-108: the leaf binds `slots_used`, which the order's return raises, so the leaf is granted beside the order.
  if (slotsUsed === null) {
    try {
      if (orderCanReturn(await deps.chain.standingOrders(request.account), totals.map(total => total.denom), snapshot.height)) {
        return refused('standing_order', {}, false)
      }
    } catch (_error) {
      return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
    }
  }
  let reading
  try {
    if (deps.ownFunds.isAccount && !await deps.ownFunds.isAccount(request.account)) return refused('not_account', {}, false)
    const spent = spend?.()
    if (spent) {
      outcome('allowance_spent')
      return spent
    }
    // The account itself, as for a shield (never on a degraded basis).
    await deps.screener.screen([{ address: request.account, chain: 'THOR', purpose: 'own_funds_subwallet' }])
    reading = await deps.ownFunds.read(request.account)
  } catch (error) {
    if (error instanceof V2ScreeningRefusedError) {
      return refused(error.detail === 'history_too_long' ? 'history_too_long' : error.detail === 'not_subwallet' ? 'not_account'
        : error.detail === 'history_unexplained' ? 'not_own_funds' : 'account_refused')
    }
    const retryAfter = error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30
    // The box's own-funds index (ledgerStore.ts): this node's blocks start after the account's creation and its index has no record of
    // the account. Final for this node, said so (not "try again shortly"): the client asks another node, or returns without an attestation.
    if (error instanceof V2ScreeningUnavailableError && error.kind === 'history_not_indexed') {
      outcome('history_not_indexed')
      return { status: 503, body: { error: error.message, code: 'OWN_FUNDS_UNAVAILABLE', kind: 'history_not_indexed' }, retryAfter }
    }
    const inProgress = error instanceof V2ScreeningUnavailableError && error.kind === 'reading_in_progress'
    outcome(inProgress ? 'reading_in_progress' : 'unavailable')
    return unavailable('OWN_FUNDS_UNAVAILABLE', inProgress ? 'reading_in_progress' : 'screening_unavailable', retryAfter)
  }
  const decision = decideSlotReturn(reading, request.slots)
  // K-N1: a running swap of the account that may yet take a requested coin is no verdict on the funds: transient, the same kind as on the
  // screened path, nothing on the record; the client asks again when the swap ended. The other coins were decided on their own.
  if (decision.granted === false && decision.kind === 'held_back') {
    outcome('swap_in_progress')
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'swap_in_progress', SWAP_IN_PROGRESS_RETRY_SECONDS)
  }
  if (decision.granted === false) {
    return refused(decision.kind, { height: reading.height, own: decision.own.map(item => ({ denom: item.denom, amount: item.amount.toString() })) })
  }
  // The reading took a while: the node must still attest, and the nonce must still be this one. Errata E-108: so must `slots_used` (a
  // return by standing order raises it and leaves the nonce alone): a leaf at the count read first would be dead already.
  const gateNow = deps.monitor.nodeGate()
  if (gateNow.open === false) return gateAnswer(gateNow.reason, 'OWN_FUNDS_UNAVAILABLE')
  try {
    const now = await deps.chain.account(request.account)
    if (!now || now.nonce !== request.nonce) {
      outcome('nonce_moved')
      return { status: 409, body: { error: 'The account\'s nonce has moved. Ask again with its current nonce.', code: 'BAD_NONCE', ...(now ? { nonce: now.nonce } : {}) } }
    }
    if (slotsUsed !== null && now.slotsUsed !== slotsUsed) {
      outcome('slots_used_moved')
      return { status: 409, body: { error: 'A return of the account landed while this was checked. Ask again.', code: 'BAD_NONCE', kind: 'slots_used_moved', nonce: now.nonce } }
    }
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const expiry = await attestationExpiry(deps, deps.validityBlocks ?? DEFAULT_ATTESTATION_VALIDITY)
  if (!expiry) return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  const leaf = ownFundsLeaf(deps.deployment, {
    node: deps.operator, account: request.account, accountNonce: request.nonce, slotsUsed, expiryHeight: expiry.expiry,
    slots: request.slots.map(slot => ({ k: slot.k, inner: slot.inner, denom: slot.denom, amount: slot.amount })),
  })
  // Evidence first (duty 4): a grant that cannot be recorded is not given.
  try {
    deps.record?.({ address: request.account, chain: 'THOR', purposes: ['own_funds_return'], result: 'clean', basis: 'funding_history',
      ownFunds: { outcome: 'granted', height: reading.height, expiryHeight: expiry.expiry } })
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'record_unavailable', 60)
  }
  try {
    const attestation = await deps.batcher.issue(leaf, expiry.expiry)
    outcome('granted')
    deps.grantWatch?.granted({ account: request.account, kind: 'own', slots: request.slots, height: reading.height, expiry: expiry.expiry })
    return { status: 200, body: { attestation } }
  } catch (error) {
    outcome('root_unavailable')
    return unavailable('OWN_FUNDS_UNAVAILABLE', error instanceof RootUnavailableError ? `root_${error.kind}` : 'error', 10)
  }
}

const SCREENED_REFUSED = 'This node does not issue a screened-return leaf for this return. Send it without an attestation: it then waits the unattested wait (refused at 0 while strict screening is on).'

/**
 * Where this node issues no screened-return leaf at all, whatever the return: the node is not serving (the gate), it traces no funding
 * source, returns are off (Bunker-P), or new third-party money is paused (Alarm, a pause, the emergency exit). The answer the attest
 * route gives then, or undefined while leaves are issued. The return-kit watcher asks the same question before it runs a kit
 * (returnKitWatcher.ts), so that both treat every mode alike. `outcome` counts the reason (the route's metrics); the watcher counts none.
 */
export const screenedReturnClosed = (deps: AttestationDeps, outcome: (name: string) => void = () => undefined): HttpAnswer | undefined => {
  const gate = deps.monitor.nodeGate()
  if (gate.open === false) {
    outcome(gate.reason)
    return gateAnswer(gate.reason, 'ATTESTATION_UNAVAILABLE')
  }
  if (isRescueBuild(deps.monitor.snapshot())) {
    outcome('rescue_build')
    return rescueAnswer()
  }
  const snapshot = deps.monitor.snapshot()!
  if (!deps.accounting) {
    // D3: at a zero unattested wait the leaf would be the whole screening; a node without the accounting says which it is.
    outcome(unattestedWaitZero(snapshot) ? 'window_zero_light_node' : 'no_accounting')
    return unattestedWaitZero(snapshot)
      ? { status: 503, body: { error: 'The return window is 0 and this node traces no funding source: it issues no screened-return leaf while it is. Ask a full node.', code: 'ATTESTATION_UNAVAILABLE', kind: 'window_zero_light_node' }, retryAfter: 600 }
      : { status: 503, body: { error: 'This node traces no funding source and issues no screened-return leaf. Ask another node, or send the return without an attestation.', code: 'NODE_LIGHT' } }
  }
  if (snapshot.mode.bunkerP) {
    outcome('bunker_p')
    return { status: 503, body: { error: 'Returns are off in Bunker-P; Spending funds go home by sweep_home.', code: 'ATTESTATION_UNAVAILABLE', kind: 'returns_off' } }
  }
  if (!snapshot.mode.depositsOpen || snapshot.mimir.pauseDeposits) {
    outcome('deposits_paused')
    return { status: 503, body: { error: 'Third-party returns are paused on the network right now (Alarm, a pause, or the emergency exit). Nothing was signed.', code: 'DEPOSITS_PAUSED' }, retryAfter: 600 }
  }
  return undefined
}

/**
 * `POST /attest/screened-return { account, account_nonce, slots }` (errata E-52, D5): the same input checks as `/attest/return` (the
 * nonce, unused slots, the balance, Bunker-P), then the reject voter's screening of the account and its funding sources (the accounting:
 * the slots of a denomination may move at most what did not come from a flagged or unscreenable source), no own-value check, and a
 * leaf valid 30 blocks. Evidence first (duty 4): a leaf that cannot be recorded is not issued.
 */
export const attestScreenedReturn = async (deps: AttestationDeps, body: unknown, spend?: SpendAttestation): Promise<HttpAnswer> => {
  const request = parseReturnRequest(body, deps.prefix)
  if (!request) {
    (deps.metrics ?? noRelayMetrics).count('hops.attest.screened_return.invalid')
    return { status: 400, body: { error: 'Invalid screened-return attestation request', code: 'INVALID_REQUEST' } }
  }
  return issueScreenedReturn(deps, request, spend)
}

/**
 * The screened-return leaf for a return already read (`request`: the account, its nonce and the slots with their coins): every check of
 * `POST /attest/screened-return` after its parser, and the leaf. The route calls it with the client's request, the return-kit watcher
 * (returnKitWatcher.ts) with the return it would send itself: a node's own return is screened by exactly what a client's is.
 */
export const issueScreenedReturn = async (deps: AttestationDeps, request: { account: string; nonce: number; slots: ReturnSlotRequest[] }, spend?: SpendAttestation): Promise<HttpAnswer> => {
  const metrics = deps.metrics ?? noRelayMetrics
  const outcome = (name: string) => metrics.count(`hops.attest.screened_return.${name}`)
  const closed = screenedReturnClosed(deps, outcome)
  if (closed) return closed
  // Errata E-132 (release C): a third-party return of a coin whose own solvency Alarm runs is refused, whatever `open` says.
  let alarmed: string | undefined
  try {
    alarmed = await coinInSolvencyAlarm(deps.monitor.snapshot()!, request.slots.map(slot => slot.denom), denom => deps.chain.lane(denom))
  } catch (_error) {
    outcome('chain_unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  if (alarmed !== undefined) {
    outcome('coin_solvency_alarm')
    return { status: 503, body: { error: 'Third-party returns of this coin are paused on the network right now (its solvency Alarm). Nothing was signed.', code: 'DEPOSITS_PAUSED', kind: 'coin_solvency_alarm', denom: alarmed }, retryAfter: 600 }
  }
  // `listed`: the record says `flagged` only where a listed source is behind the refusal (the account itself, a `flagged_source`, or
  // what one was converted into); value held back for a source that cannot be screened or named is `unscreenable`, under the same kind.
  const refused = (kind: string, extra: Record<string, unknown> = {}, record = true, listed = kind === 'account_refused' || kind === 'sources_flagged'): HttpAnswer => {
    outcome(`refused_${kind}`)
    if (record) {
      try { deps.record?.({ address: request.account, chain: 'THOR', purposes: ['screened_return'], result: listed ? 'flagged' : 'unscreenable', basis: 'funding_history', screenedReturn: { outcome: 'refused', kind } }) } catch (_error) { metrics.count('hops.attest.screened_return.record_failed') }
    }
    return { status: 403, body: { error: SCREENED_REFUSED, code: 'SCREENED_RETURN_REFUSED', kind, ...extra } }
  }
  let account
  try {
    account = await deps.chain.account(request.account)
  } catch (_error) {
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  if (!account) return refused('unknown_account', {}, false)
  if (account.nonce !== request.nonce) {
    outcome('nonce_moved')
    return { status: 409, body: { error: 'The account\'s nonce has moved. Ask again with its current nonce.', code: 'BAD_NONCE', nonce: account.nonce } }
  }
  // Errata E-116: the screened leaf the proxy checks, with the account's `slots_used` as read with the nonce where the proxy binds it in the
  // own-funds leaf (E-108, the same probe: release C binds it in both), else release B's; read before anything else of the request.
  let slotsUsed: number | null
  try {
    slotsUsed = slotsUsedOf(await ownLeafFormOf(deps), account)
  } catch (error) {
    if (error instanceof OwnLeafEncodingError) {
      outcome('leaf_encoding_differs')
      return unavailable('ATTESTATION_UNAVAILABLE', 'leaf_encoding_differs', 600)
    }
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  if (request.slots.some(slot => slot.k >= account!.slotCount)) return refused('bad_slot', {}, false)
  try {
    for (const slot of request.slots) if (await deps.chain.innerSeen(slot.inner)) return refused('inner_seen', {}, false)
  } catch (_error) {
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const totals = slotTotals(request.slots)
  try {
    const balances = await deps.chain.balances(request.account)
    if (totals.some(total => (balances.get(total.denom) ?? 0n) < total.amount)) return refused('insufficient_balance', {}, false)
  } catch (_error) {
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const spent = spend?.()
  if (spent) {
    outcome('allowance_spent')
    return spent
  }
  let result
  try {
    // The account itself (never on a degraded basis), then its funding sources through the accounting (the reject voter's reading).
    await deps.screener.screen([{ address: request.account, chain: 'THOR', purpose: 'screened_return_account' }])
    result = await deps.accounting!.account(request.account)
  } catch (error) {
    if (error instanceof V2ScreeningRefusedError) return refused(error.kind === 'flagged' ? 'account_refused' : error.detail === 'not_subwallet' ? 'not_account' : 'unscreenable')
    const retryAfter = error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30
    if (error instanceof V2ScreeningUnavailableError && error.kind === 'history_not_indexed') {
      outcome('history_not_indexed')
      return { status: 503, body: { error: error.message, code: 'ATTESTATION_UNAVAILABLE', kind: 'history_not_indexed' }, retryAfter }
    }
    outcome('unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', error instanceof V2ScreeningUnavailableError && error.kind === 'reading_in_progress' ? 'reading_in_progress' : 'screening_unavailable', retryAfter)
  }
  // The slots may move at most what did not come from a flagged or unscreenable source (holdBack.ts): the rest is refused, with what could.
  const short = totals.filter(total => (result.coins.get(total.denom)?.shieldable ?? 0n) < total.amount)
  if (short.length) {
    const heldFor = (denom: string, reason: 'swap_in_progress' | 'flagged_source' | 'converted_held_back') => result.coins.get(denom)?.reasons.get(reason) ?? 0n
    // Short only for a swap of the account that is still running (holdBack.ts `swap_in_progress`: not a source, the coin the swap may yet
    // take): without that hold every slot is covered. Nothing is refused and nothing recorded; the client asks again when the swap ended.
    if (short.every(total => heldFor(total.denom, 'swap_in_progress') > 0n && (result.coins.get(total.denom)?.shieldable ?? 0n) + heldFor(total.denom, 'swap_in_progress') >= total.amount)) {
      outcome('swap_in_progress')
      return unavailable('ATTESTATION_UNAVAILABLE', 'swap_in_progress', SWAP_IN_PROGRESS_RETRY_SECONDS)
    }
    return refused('sources_flagged', { height: result.height, shieldable: short.map(total => ({ denom: total.denom, amount: (result.coins.get(total.denom)?.shieldable ?? 0n).toString() })) },
      true, short.some(total => heldFor(total.denom, 'flagged_source') > 0n || heldFor(total.denom, 'converted_held_back') > 0n))
  }
  const gateNow = deps.monitor.nodeGate()
  if (gateNow.open === false) return gateAnswer(gateNow.reason, 'ATTESTATION_UNAVAILABLE')
  // Errata E-116: so must `slots_used` (a return by standing order raises it and leaves the nonce alone): a leaf at the count read first would
  // be dead already, and the coins the node read are not the ones behind the new count.
  try {
    const now = await deps.chain.account(request.account)
    if (!now || now.nonce !== request.nonce) {
      outcome('nonce_moved')
      return { status: 409, body: { error: 'The account\'s nonce has moved. Ask again with its current nonce.', code: 'BAD_NONCE', ...(now ? { nonce: now.nonce } : {}) } }
    }
    if (slotsUsed !== null && now.slotsUsed !== slotsUsed) {
      outcome('slots_used_moved')
      return { status: 409, body: { error: 'A return of the account landed while this was checked. Ask again.', code: 'BAD_NONCE', kind: 'slots_used_moved', nonce: now.nonce } }
    }
  } catch (_error) {
    return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const expiry = await attestationExpiry(deps, deps.screenedValidityBlocks ?? DEFAULT_SCREENED_ATTESTATION_VALIDITY)
  if (!expiry) return unavailable('ATTESTATION_UNAVAILABLE', 'chain_unavailable', 10)
  const leaf = screenedReturnLeaf(deps.deployment, {
    node: deps.operator, account: request.account, accountNonce: request.nonce, slotsUsed, expiryHeight: expiry.expiry,
    slots: request.slots.map(slot => ({ k: slot.k, inner: slot.inner, denom: slot.denom, amount: slot.amount })),
  })
  try {
    deps.record?.({ address: request.account, chain: 'THOR', purposes: ['screened_return'], result: 'clean', basis: 'funding_history',
      screenedReturn: { outcome: 'granted', height: result.height, expiryHeight: expiry.expiry } })
  } catch (_error) {
    return unavailable('ATTESTATION_UNAVAILABLE', 'record_unavailable', 60)
  }
  try {
    const attestation = await deps.batcher.issue(leaf, expiry.expiry)
    outcome('granted')
    deps.grantWatch?.granted({ account: request.account, kind: 'screened', slots: request.slots, height: result.height, expiry: expiry.expiry })
    return { status: 200, body: { attestation, expiry_height: expiry.expiry } }
  } catch (error) {
    outcome('root_unavailable')
    return unavailable('ATTESTATION_UNAVAILABLE', error instanceof RootUnavailableError ? `root_${error.kind}` : 'error', 10)
  }
}

/**
 * Errata E-90 (release C, owner decision X1): own money that the proxy queued as new money. A return of the account's own coins that went
 * in without the own-funds leaf (unattested, or with a screened leaf) waits in the admission queue as third-party money. When this node
 * finds later that the entry's coin left the account as its own value (the account's replay, debits taking own value first, ownFunds.ts
 * `decidePendingReturn`), it signs the own-return admission leaf over that one entry, and `admit_own_return { id, attestation }` puts the
 * note in at once (anyone may send it; the node's admitter does, ownReturnAdmit.ts). `POST /attest/own-return-admit { id }` gives the
 * leaf and the message to a client. The same conditions as an own-funds return: the node attests (the gate), the proxy is not the rescue
 * build, the own-funds fast path is on, not Bunker-P, and the proxy takes the message (release C). Evidence first: a grant that cannot be
 * recorded is not given. The leaf is valid as long as an own-funds leaf.
 */
export const parseOwnReturnAdmitRequest = (body: unknown): { id: number } | undefined => {
  if (!isRecord(body) || Object.keys(body).some(key => key !== 'id') || !isU64Number(body.id)) return undefined
  return { id: body.id as number }
}

const OWN_RETURN_REFUSED = 'This node does not find this pending return to be the account\'s own money. It is admitted when its wait ends.'

/** The pending entry `id` (one page read from it), or undefined when it is no longer pending. */
const pendingEntryOf = async (chain: HopsChain, id: number): Promise<PendingEntry | undefined> =>
  (await chain.pendingEntries(id > 0 ? id - 1 : undefined, 1)).find(entry => entry.id === id)

/** Queue entries `laterReturnsQueued` reads after the entry at most (beyond them a later debit counts as one that went in at once). */
export const MAX_LATER_SCAN = 300

/**
 * REVIEW1-node (X1 after a standing order): whether each of `later`, the account's debits to the proxy after the entry that did not come
 * out of own value whole (ownFunds.ts `decidePendingReturn`), still waits in the admission queue as a return entry of the account (its
 * block, coin and amount, after the entry's id). Such a debit took the entry's own value but went in as third-party money, so the entry
 * is still the only own use of it. One that is not found within MAX_LATER_SCAN entries went in at once (an own-funds leaf), or left the
 * queue since: the entry is not admitted as own and waits its window.
 */
const laterReturnsQueued = async (chain: HopsChain, entry: PendingEntry, later: readonly ReserveDebit[]): Promise<boolean> => {
  const key = (height: number, denom: string, amount: bigint) => `${height}|${denom}|${amount}`
  const wanted = new Map<string, number>()
  for (const debit of later) wanted.set(key(debit.height, debit.denom, debit.amount), (wanted.get(key(debit.height, debit.denom, debit.amount)) ?? 0) + 1)
  let left = later.length
  let after = entry.id
  let read = 0
  while (left > 0 && read < MAX_LATER_SCAN) {
    const limit = Math.min(30, MAX_LATER_SCAN - read)
    const page = await chain.pendingEntries(after, limit)
    for (const item of page) {
      read++
      after = item.id
      if (item.kind !== 'return' || item.source !== entry.source) continue
      const found = wanted.get(key(item.height, item.denom, item.amount)) ?? 0
      if (found > 0) {
        wanted.set(key(item.height, item.denom, item.amount), found - 1)
        left--
      }
    }
    if (page.length < limit) break
  }
  return left === 0
}

export const issueOwnReturnAdmit = async (deps: AttestationDeps, id: number, spend?: SpendAttestation): Promise<HttpAnswer> => {
  const metrics = deps.metrics ?? noRelayMetrics
  const outcome = (name: string) => metrics.count(`hops.attest.own_return_admit.${name}`)
  if (!deps.ownFunds?.returns) {
    outcome('no_own_funds')
    return { status: 503, body: { error: 'This node signs no own-return admission. Ask another node; the entry is admitted when its wait ends.', code: 'NODE_LIGHT' } }
  }
  const gate = deps.monitor.nodeGate()
  if (gate.open === false) {
    outcome(gate.reason)
    return gateAnswer(gate.reason, 'OWN_FUNDS_UNAVAILABLE')
  }
  if (isRescueBuild(deps.monitor.snapshot())) {
    outcome('rescue_build')
    return rescueAnswer()
  }
  const snapshot = deps.monitor.snapshot()!
  if (!snapshot.config.ownFundsFastPath) {
    outcome('fast_path_off')
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'own_funds_fast_path_off', 600)
  }
  if (snapshot.mode.bunkerP) {
    outcome('bunker_p')
    return { status: 503, body: { error: 'Returns are off in Bunker-P; Spending funds go home by sweep_home.', code: 'OWN_FUNDS_UNAVAILABLE', kind: 'returns_off' } }
  }
  let entry: PendingEntry | undefined
  try {
    if (!deps.chain.admitsOwnReturns || !await deps.chain.admitsOwnReturns()) {
      outcome('not_supported')
      return { status: 409, body: { error: 'The Reserve\'s build takes no admit_own_return. The entry is admitted when its wait ends.', code: 'NOT_SUPPORTED', kind: 'admit_own_return' } }
    }
    entry = await pendingEntryOf(deps.chain, id)
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  }
  if (!entry) {
    outcome('not_pending')
    return { status: 404, body: { error: 'No pending entry has this id (admitted, refunded, or never there).', code: 'PENDING_NOT_FOUND' } }
  }
  if (entry.kind !== 'return') {
    outcome('not_return')
    return { status: 409, body: { error: 'This pending entry is a deposit: a deposit is never admitted as own money.', code: 'NOT_PENDING_RETURN' } }
  }
  const pending = entry
  const refused = (kind: string, record = true): HttpAnswer => {
    outcome(`refused_${kind}`)
    if (record) {
      try { deps.record?.({ address: pending.source, chain: 'THOR', purposes: ['own_return_admit'], result: 'clean', basis: 'funding_history', ownFunds: { outcome: 'refused', kind } }) } catch (_error) { metrics.count('hops.attest.own_return_admit.record_failed') }
    }
    return { status: 403, body: { error: OWN_RETURN_REFUSED, code: 'NOT_OWN_FUNDS', kind } }
  }
  let reading
  try {
    if (deps.ownFunds.isAccount && !await deps.ownFunds.isAccount(pending.source)) return refused('not_account', false)
    const spent = spend?.()
    if (spent) {
      outcome('allowance_spent')
      return spent
    }
    await deps.screener.screen([{ address: pending.source, chain: 'THOR', purpose: 'own_funds_subwallet' }])
    reading = await deps.ownFunds.returns(pending.source)
  } catch (error) {
    if (error instanceof V2ScreeningRefusedError) {
      return refused(error.detail === 'history_too_long' ? 'history_too_long' : error.detail === 'not_subwallet' ? 'not_account'
        : error.detail === 'history_unexplained' ? 'not_own_funds' : 'account_refused')
    }
    const retryAfter = error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30
    if (error instanceof V2ScreeningUnavailableError && error.kind === 'history_not_indexed') {
      outcome('history_not_indexed')
      return { status: 503, body: { error: error.message, code: 'OWN_FUNDS_UNAVAILABLE', kind: 'history_not_indexed' }, retryAfter }
    }
    outcome('unavailable')
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'screening_unavailable', retryAfter)
  }
  let verdict = decidePendingReturn(reading, { height: pending.height, denom: pending.denom, amount: pending.amount, inner: pending.inner }, deps.deployment.proxy)
  if (verdict.own === false && verdict.kind === 'later_not_own') {
    // REVIEW1-node: a later return took this entry's own value; the entry is own only when that one waits as third-party money.
    let queued
    try {
      queued = await laterReturnsQueued(deps.chain, pending, verdict.later)
    } catch (_error) {
      return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
    }
    if (!queued) return refused('later_return_not_own')
    verdict = { own: true }
  }
  if (verdict.own === false && verdict.kind === 'not_seen') {
    // The reading does not hold the entry's coins: this node's index starts after it, or it lags. Nothing on the record.
    outcome('not_seen')
    return { status: 503, body: { error: 'This node\'s reading of the account does not reach this return. Ask another node.', code: 'OWN_FUNDS_UNAVAILABLE', kind: 'history_not_indexed' }, retryAfter: 60 }
  }
  if (verdict.own === false && verdict.kind === 'inconsistent') {
    // VERIFY2 L2: the replay does not end where the chain is (a reading fault, not a verdict on the money): transient, nothing on the
    // record, and the admitter asks again after RECHECK_BLOCKS, not after the 3,600 blocks of a refusal.
    outcome('inconsistent')
    return { status: 503, body: { error: 'This node\'s reading of the account does not end where the chain is right now. Ask again later or another node.', code: 'OWN_FUNDS_UNAVAILABLE', kind: 'reading_inconsistent' }, retryAfter: 60 }
  }
  if (verdict.own === false) return refused(verdict.kind)
  // The reading took a while: the node must still attest and the entry must still be pending.
  const gateNow = deps.monitor.nodeGate()
  if (gateNow.open === false) return gateAnswer(gateNow.reason, 'OWN_FUNDS_UNAVAILABLE')
  try {
    if (!await pendingEntryOf(deps.chain, id)) {
      outcome('not_pending')
      return { status: 404, body: { error: 'No pending entry has this id (admitted, refunded, or never there).', code: 'PENDING_NOT_FOUND' } }
    }
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  }
  const expiry = await attestationExpiry(deps, deps.validityBlocks ?? DEFAULT_ATTESTATION_VALIDITY)
  if (!expiry) return unavailable('OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', 10)
  const leaf = ownReturnAdmitLeaf(deps.deployment, {
    node: deps.operator, account: pending.source, pendingId: pending.id, inner: fromHex32(pending.inner), denom: pending.denom, amount: pending.amount,
    expiryHeight: expiry.expiry,
  })
  try {
    deps.record?.({ address: pending.source, chain: 'THOR', purposes: ['own_return_admit'], result: 'clean', basis: 'funding_history',
      ownFunds: { outcome: 'granted', height: reading.height, expiryHeight: expiry.expiry } })
  } catch (_error) {
    return unavailable('OWN_FUNDS_UNAVAILABLE', 'record_unavailable', 60)
  }
  try {
    const attestation = await deps.batcher.issue(leaf, expiry.expiry)
    outcome('granted')
    return { status: 200, body: { attestation, message: { admit_own_return: { id: pending.id, attestation } } } }
  } catch (error) {
    outcome('root_unavailable')
    return unavailable('OWN_FUNDS_UNAVAILABLE', error instanceof RootUnavailableError ? `root_${error.kind}` : 'error', 10)
  }
}

/** `POST /attest/own-return-admit { id }` (errata E-90): the leaf and the `admit_own_return` message for one pending return entry. */
export const attestOwnReturnAdmit = async (deps: AttestationDeps, body: unknown, spend?: SpendAttestation): Promise<HttpAnswer> => {
  const request = parseOwnReturnAdmitRequest(body)
  if (!request) {
    (deps.metrics ?? noRelayMetrics).count('hops.attest.own_return_admit.invalid')
    return { status: 400, body: { error: 'Invalid own-return admission request', code: 'INVALID_REQUEST' } }
  }
  return issueOwnReturnAdmit(deps, request.id, spend)
}
