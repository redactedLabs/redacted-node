import { instantiate2Address } from '@cosmjs/cosmwasm-stargate'

import { moduleAccount } from '../../v2/screening/fundingSources'
import { concatBytes, equalBytes, fromBase64, fromHex, fromHex32, isRecord, toHex } from '../primitives/bytes'
import { addr32, C, denom32, deploymentId, sha256 } from '../primitives/hash'
import { SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhVerify } from '../primitives/slhdsa'
import { attestRootDigest, depositLeaf, MAX_ROOTS_PER_BLOCK, ownFundsLeaf, ownReturnAdmitLeaf, parseNodeAttestation, screenedReturnLeaf, verifyNodeAttestation } from '../protocol/attestation'
import { Deployment } from '../protocol/deployment'
import { accountSaltOf, isMimirDelayKey, MAX_MIMIR_DELAY_BLOCKS, MIMIR_DELAY_FOLLOW_DAO, MIMIR_DELAY_KEYS, mimirValueValid, parseExecuteMsg, ParsedExecuteMsg, zkStatementOf } from '../protocol/messages'
import {
  commitmentOf, commitmentOfCoin, homeClaim, homeDigest, nullifierKeyOf, nullifierOf, ownerPk, rescueDigest, SLOW_CLASS_BLOCKS, STMT_FAST1, STMT_FAST2, STMT_SLOW1, valueField,
} from '../protocol/notes'
import { parseEnvelope, piDigest as piDigestOf, PROFILE_P128J3, secondProofVkId, statementOfLength, vkId } from '../protocol/proofs'
import {
  accountCallDigest, accountCreateDigest, accountCreateFundDigest, accountReturnDigest, alarmDigest, canonicalCalls, CallJson, challengeDigest, fundConsentDigest, heartbeatDigest, KEY_FULL, KEY_SAFE, nodeOpDigest,
  nodeRegisterDigest, OpKind, PolicyOp, policyDigest, policyOps, policyVetoDigest, rejectDigest, setPayoutPayload, standingOrderDigest, standingOrderRevokeDigest, VETO_CANCEL, VETO_HOME,
  vetoDigest,
} from '../protocol/signed'
import { IncrementalTree, rootFromPath } from '../protocol/trees'
import { createHopsChainReader, HopsChain } from '../node/chain'
import { ChainTx, ChainTxSource } from '../node/scanner'
import { HopsSubmitter, resolveTx, SIMULATION_REFUSED, SubmissionFailedError, TxMessage } from '../node/submitter'
import { AGG_VK_W_J127B, batchDigest } from '../node/batch'
import { aggReceiptId, RECEIPT_TTL_BLOCKS, receiptId } from '../protocol/receipts'
import { SchemaCheck } from './freeze3'
import { RELEASE_B_PROXY_CHECKSUM, RESCUE_B_PROXY_CHECKSUM, rescueAllows } from '../node/proxyBuild'
import { updatePayload } from '../cli'
import { REFUSED_MODULE_NAMES } from '../payout'

/**
 * An in-memory model of the HOPS Strict proxy for the node's integration tests (spec §6; WP-C's freeze 3 answer shapes).
 * It is a test double, not a second contract: it reuses the node's own protocol code for digests and public inputs, and
 * it models only what the node's duties touch. Each submitted transaction executes in its own block (the height rises by
 * one); `advance` moves time. Errors carry the contract's error names (§6.9).
 *
 * Modelled: deposits with node attestations (SLH-DSA roots, inline or registered), E-2 (`pause_registrations`: new accounts
 * and never-seen depositors only), the note tree and root window, nullifiers, the seen-inner set, ZK actions under WP-C's
 * mock verifier rule (`proof_bytes = SHA-256(public_inputs)` in a §5.8 envelope) with an instant lane and a queue whose
 * items above `watchThreshold` are watched (§11: challenge, prove_second, expire), SLOW requests and vetoes, exit locks and
 * a simplified proof-free exit (no lineage; the G-5 binding of nk to a), Spending accounts (creation, signed calls with nonces, returns into slots
 * with own-funds attestations or the admission window), node heartbeats, Alarm votes, reject votes, attestation roots
 * and node mimir. Simplified: no fees, no lineage audit, balances move without a bank module.
 *
 * Freeze 3 v2.5 as the node meets it: E-22 nullifiers over the opened note, E-24 (module accounts refused as recipients,
 * refused instalments park their item, `queue_redirect_home` takes a parked item), E-25 (the veto binds the request, cancel
 * tombstones), E-27 (the aggregation verifier in force for a batch's expiry; a scheduled verifier
 * switch that carries or clears one; a second STARK and aggregation verifier whose outer proofs the first refuses), E-30
 * (verifiers refuse unknown fields; attestation roots die with the hot key's generation, `node.update` rotates it). Freeze 3 v2.8
 * (errata E-67): the pins of E-29 / E-31a are gone; an exit pays an address in Normal and Alarm only if that address locked each note
 * itself or sends the reveal (`ExitNotAuthorized`), a rescue pin (`exit_lock` with `hsalt` from the rescue wallet) refuses home from
 * the next block (`DestinationPinned`), the Bunker modes keep the destination rule without an authorization, and a return by standing
 * order leaves the account nonce alone.
 */
/** KI-9: THORNode's answer to a contract call while HALTWASMGLOBAL halts them (v3.21, x/thorchain/manager_wasm_current.go). */
export const MOCK_HALT_LOG = 'failed to execute message; message index: 0: wasm halted: unauthorized [x/thorchain/manager_wasm_current.go:310]'
export class MockHaltedError extends Error {
  constructor() {
    super(MOCK_HALT_LOG)
    this.name = 'MockHaltedError'
  }
}

export class MockContractError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'MockContractError'
  }
}
const fail = (code: string): never => { throw new MockContractError(code) }

export type MockNode = {
  operator: string
  relayers: string[]
  endpoint: string
  attestVk: Uint8Array
  operatorVk: string
  active: boolean
  standby: boolean
  lastHeartbeat: number
  /** KI-9: the block of its last heartbeat (release B's `last_active_height`, what idle eviction counts from); `lastHeartbeat` until one lands. */
  lastActiveHeight?: number
  /** Errata E-79: starts at the height of the registration (`register_keys`), so no signature of an earlier registration of this address is valid in this one. */
  opNonce: number
  registeredHeight: number
  /** The height it joined the active set (1 by default). */
  activeSince?: number
  /** The own bond in rune (100 by default). */
  bond?: bigint
  /** Set by `unbond`: when `claim` pays the bond. */
  claimableHeight?: number
}

type QueueEntry = {
  id: number; seq: number; denom: string; recipient: string; amount: bigint; paid: bigint; relayer?: string; created: number; eligible: number
  source: { fast: { stmt: number; nf_a: string; nf_b: string | null; hc: string } } | { slow: { nf: string; hd: string } }
  watch?: { stmt_id: number; pi_digest: string; challenge: { by: string; node: boolean; bond: null; at: number } | null; proven: boolean }
  audit_only: boolean
  /** E-24: a refused instalment parked it. */
  parked?: boolean
  redirected_home?: boolean
}
/** When a nullifier was first locked (the forced lane's clock). Errata E-67 (freeze 3 v2.8): no pin any more. */
type ExitLockEntry = { height: number }

export { REFUSED_MODULE_NAMES }

type Consent = 'none' | 'owner' | 'create'
type SlowEntry = {
  v: string; hd: string; recipient: string; denom: string; amount: bigint; cm_out: string; created: number; release: number; slow_class: number; pi_digest: string
  relayer: string | null; consent: Consent
  /** Errata E-134: the STARK verifier that checked the request's proof (`SLOW_VERIFIERS`), handed to the item its release queues. */
  verifier: string
}
type AccountEntry = {
  full_vk: string; safe_vk: string; slot_root: string; slot_count: number; slot_generation: number; slots_used: number; dest_commit: string; nonce: number
  loosen_delay: number; created: number
  /** Errata E-51: the consent nonce of the account's fundings (0 at creation). */
  funding_nonce: number
}
/** Errata E-52: a pending entry's class decides its wait: a deposit's window, the screened-return window, or the unattested wait (the larger). */
type PendingClass = 'deposit' | 'screened' | 'unattested'
type PendingEntry = {
  id: number; kind: 'deposit' | 'return'; inner: string; cm: string; coin: { denom: string; amount: string }; source: string; node: string | null; deposit_height: number
  class: PendingClass
}
export type AccountFunding = 'signed' | 'open' | 'create_only'

export type MockOptions = {
  chainId?: string
  proxy?: string
  height?: number
  /** KI-9: release B's idle eviction (`IDLE_EVICTION_BLOCKS`, 201,600), counted over every block, a halt's included. */
  idleEvictionBlocks?: number
  /** Payouts at most this large are instant; larger ones queue (§6.4, simplified to one threshold). */
  instantMax?: bigint
  /** Queued payouts above this are watched (eff(V2)). */
  watchThreshold?: bigint
  queueDelay?: number
  /** `DELTA_C`: time for a second proof after a challenge. */
  deltaC?: number
  nForced?: number
  admissionDelay?: number
  /** Errata E-52: the window of screened third-party returns (the deposit window by default). */
  returnDelay?: number
  /** Errata E-51: `account_funding` (`signed` by default, the launch value). */
  accountFunding?: AccountFunding
  /** The denominations' `min_deposit` (D13: third-party return slots below it are refused). */
  minDeposit?: bigint
  /**
   * Deposits wait the admission window like the proxy's (pass 14's tests); off by default: today's simplification lands a deposit at once
   * whatever the window (the tests that deposit notes to spend them rely on it), while third-party returns always wait as the proxy's do.
   */
  depositsWait?: boolean
  /** Answer the `depositor_seen` query (E-2; in freeze 3 since v1.2): on by default. */
  depositorSeenQuery?: boolean
  /** An aggregation verifier on the proxy (`config.agg_verifier`, §10): off by default. */
  aggregation?: boolean
  /** Checks every executed message, query and answer (freeze 3: testing/freeze3.ts); problems collect in `schemaViolations`. */
  schemaCheck?: SchemaCheck
  /** A broken contract verifier that accepts any proof (to test the scanner's disagreement path). */
  acceptAnyProof?: boolean
  accountCodeChecksum?: string
  slowClassBlocks?: Record<number, number>
  /** `config.max_expiry_delta` (errata E-75: 100 to 3,600; launch 3,600, the default here). */
  maxExpiryDelta?: number
  /** `node_registry.params.unbonding_blocks` (the launch value by default). */
  unbondingBlocks?: number
  /**
   * Errata E-89 (release C): node mimir `deposit_delay` and `return_delay`, the nodes' entry waits (on by default). false is release B's
   * shape: a vote on either key is refused, `admission_config` has no `node_*` field and `node_mimir` neither the keys nor their bound.
   */
  e89?: boolean
  /**
   * Errata E-84 (release C): the default class `*` in `denoms {}` (none by default, as release B): every valid native denomination
   * without an entry of its own takes these values.
   */
  defaultClass?: { enabled?: boolean; minDeposit?: bigint }
  /**
   * Errata E-92 (release C, open-all N1): the `queued_denoms` query, every denomination with a queued outflow (off by default: release B has
   * no such query; freeze 3 v2.14, the schema the mock's checks hold, has it).
   */
  queuedDenomsQuery?: boolean
  /**
   * Errata E-90 (release C, owner decision X1): `admit_own_return { id, attestation }` (off by default: release B has no such message; the
   * mock then refuses it as an unknown variant).
   */
  admitOwnReturn?: boolean
  /**
   * Errata E-86 (release C, D-18): the re-key `policy_update { ops: [{ set_full_key }] }` (off by default: release B has no such operation;
   * the mock then refuses it as an unknown variant). No other `policy_update` is mocked.
   */
  rekey?: boolean
  /**
   * Errata E-108 (release C): the own-funds leaf binds the account's `slots_used` after the nonce, and `own_funds_leaf_digest` takes it
   * (off by default: release B's leaf and query, which refuses `slots_used` as an unknown field). `setE108` migrates. Errata E-116: the
   * release C cut binds the same count in the screened-return leaf, so this switch moves both leaves (release B's have none).
   */
  e108?: boolean
  /**
   * Errata E-132 (release C's cut of cb8f5e1, freeze 3 v2.14.1): the solvency Alarm belongs to the coin that is short. `mode {}` and
   * `deposit_status {}` list the running ones (`solvency_alarms`, at most 64 coin records read, in denomination order, and
   * `solvency_alarms_truncated`); a listed coin's deposits and third-party returns are refused (`DepositsPaused`), its lane answers
   * `alarm_active` and its queue items freeze (`setSolvencyAlarm` raises one). Off by default: release B's shape, neither field and no
   * coin Alarm (its solvency Alarm is the contract's).
   */
  e132?: boolean
  /**
   * Errata E-134 (release C): a watched item records the STARK verifier that checked its first proof (the FAST action's, or the SLOW
   * request's), and `prove_second` consumes the receipt there. Off by default: release B's rule, the verifier in force now.
   */
  e134?: boolean
  /**
   * Errata E-129 (release C, with E-132 in the cut of cb8f5e1): `policy_veto` from any sender, at a nonce not ahead of the account's (a
   * nonce that later messages moved past no longer voids it), checked against the stored keys, and taken by the rescue build (by default
   * it follows `e132`, the field that shows the cut). Off: the rule before, a node's or emergency message at the current nonce,
   * refused by the rescue build. Only the re-key (`rekey`) waits as a pending change in this mock.
   */
  e129?: boolean
  /**
   * Errata E-10: the code the proxy runs (release B's proxy by default); null: the reader has no answer. With the rescue build's checksum, or
   * a code registered in the mock timelock's rescue lane (`registerRescueCode`), the mock refuses what that build refuses (`Unauthorized`,
   * contract.rs `rescue_allows`).
   */
  proxyCode?: { codeId: number; checksum: string } | null
  /**
   * Errata E-10, T02: the proxy's wasm admin as the reader names it with the code (the mock timelock by default, which answers
   * `rescue_codes {}`); null: none (the reader names no admin).
   */
  proxyAdmin?: string | null
}

/** The mock's `incident_delay_blocks`: incident mode lifts every wait of new money to at least this. */
const MOCK_INCIDENT_DELAY = 1_200

/** The proxy's `ROOT_HISTORY` (errata E-75 (1), release B: 32,768 roots; it was 2,048). */
const ROOT_HISTORY = 32_768
/** The proxy's compiled `MAX_EXPIRY_DELTA` (errata E-75, release B: 3,600 blocks, about 6 h; it was 600). */
export const MOCK_MAX_EXPIRY_DELTA = 3_600

export const createMockProxy = (options: MockOptions = {}) => {
  const chainId = options.chainId ?? 'hops-localnet-1'
  const proxy = options.proxy ?? 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3'
  const deployment: Deployment = { deploymentId: deploymentId(chainId, proxy), chainId, proxy }
  const accountCodeChecksum = options.accountCodeChecksum ?? '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
  const verifier = 'thor1verifier0000000000000000000000000000000000000000000000000000'
  const aggVerifier = 'thor1aggverifier000000000000000000000000000000000000000000000000'
  /** E-27: a second STARK verifier and aggregation verifier, for a scheduled verifier switch. */
  const verifier2 = 'thor1verifier2000000000000000000000000000000000000000000000000000'
  const aggVerifier2 = 'thor1aggverifier200000000000000000000000000000000000000000000000'
  const STARK_VERIFIERS = [verifier, verifier2]
  const AGG_VERIFIERS = [aggVerifier, aggVerifier2]
  /** Errata E-10, T02: the upgrade timelock (the proxy's wasm admin); it answers `rescue_codes {}` from `rescueRegistry`. */
  const timelock = 'thor1timelock00000000000000000000000000000000000000000000000000'
  let proxyAdmin = options.proxyAdmin === undefined ? timelock : options.proxyAdmin
  /** The timelock's `RESCUE_CODES`: code id → its checksum and the height its registration executed (never removed, as the timelock's). */
  const rescueRegistry = new Map<number, { checksum: string; registeredHeight: number }>()
  const refusedRecipients = REFUSED_MODULE_NAMES.map(name => moduleAccount(name, 'thor'))
  /** E-24: recipients whose bank refuses a payment at payout time (a test hook): their instalments park the item. */
  const refusing = new Set<string>()
  /** E-27: a scheduled verifier switch (to `verifier2`), carrying `aggVerifier2` or no aggregation verifier. */
  let verifierSwitch: { activationHeight: number; carriesAgg: boolean } | undefined
  /** E-30: the nodes' attestation-key generations (raised by `node.update` with another `attest_vk`). */
  const attestKeyGen = new Map<string, number>()
  const aggregation = options.aggregation ?? false
  let height = options.height ?? 1_000
  const instantMax = options.instantMax ?? 1_000_000_000n
  const watchThreshold = options.watchThreshold ?? 2_000_000_000n
  const queueDelay = options.queueDelay ?? 60
  const deltaC = options.deltaC ?? 60
  const nForced = options.nForced ?? 40
  const slowBlocks = options.slowClassBlocks ?? { 0: 120, 1: 150, 2: 200, 3: 300 }
  let acceptAnyProof = options.acceptAnyProof ?? false
  let ownFundsFastPath = true
  let admissionDelay = options.admissionDelay ?? 600
  const maxExpiryDelta = options.maxExpiryDelta ?? MOCK_MAX_EXPIRY_DELTA
  let returnDelay = options.returnDelay ?? admissionDelay
  let accountFunding: AccountFunding = options.accountFunding ?? 'signed'
  const minDeposit = options.minDeposit ?? 1n
  const depositsWait = options.depositsWait ?? false
  /** The hourly deposit window (node mimir `deposit_cap`): the window's start and what was counted in it (deposits and third-party returns, once each). */
  let depositWindow = { start: 0, count: 0 }
  let depositorSeenQuery = options.depositorSeenQuery ?? true
  let tamperLeafDigests = false
  /** A proxy whose own-funds leaf digest differs from the node's (the start-up check and the E-108 probe must refuse it). */
  let tamperOwnLeafDigests = false
  const schemaViolations: string[] = []
  /** Verification receipts (E-20, E-20a): `<verifier>#<consumer>#<receipt_id>` → expiry height. */
  const receipts = new Map<string, number>()

  const tree = new IncrementalTree()
  const leaves: Uint8Array[] = []
  const notes: Array<{ cm: string; height: number; root_seq: number; origin: unknown }> = []
  const roots: string[] = [toHex(tree.root)]
  const inners = new Set<string>()
  const commitments = new Set<string>()
  const nullifiers = new Map<string, { height: number; kind: number; child: number | null; sequence: number }>()
  const exitLocks = new Map<string, ExitLockEntry>()
  /** Errata E-67: `<nf>#<address>` for every nullifier an address locked itself (its authorization of exits that pay it). */
  const exitAuth = new Set<string>()
  /** Errata E-67 (pass 16b, review F1): the rescue pins, `<nf>#<Rd>` → the first height (`Rd = C_rd(addr32(sender) ‖ hsalt)`). */
  const rescuePins = new Map<string, number>()
  /** Standing orders (§6.6.6): `<account>#<order_id>` → the order and how often it ran. */
  const standingOrders = new Map<string, { minAmounts: Map<string, bigint>; maxReturns: number; expiry: number; uses: number }>()
  /** A dry run (the node's `simulate`, errata E-67, E-75): the whole transaction at the current height, its effects rolled back (`checkpoint`); the note tree is left alone. */
  let dryRun = false
  const balances = new Map<string, Map<string, bigint>>()
  const nodes = new Map<string, MockNode>()
  /** Errata E-79: `NODE_PAYOUT`, apart from the keys and never removed, and the credit it receives (`REWARDS`; the test hook `creditRewards`, no presence epochs). */
  const payouts = new Map<string, string>()
  const rewards = new Map<string, Map<string, bigint>>()
  const unbondingBlocks = options.unbondingBlocks ?? 201_600
  const idleEvictionBlocks = options.idleEvictionBlocks ?? 201_600
  /** KI-9: THORChain halts contract calls (HALTWASMGLOBAL): every call fails before the contract runs, its fee paid. */
  let halted = false
  const mimir = new Map<string, number>()
  const mimirVotes = new Map<string, Map<string, number>>()
  const e89 = options.e89 ?? true
  let proxyCode = options.proxyCode === undefined ? { codeId: 203, checksum: RELEASE_B_PROXY_CHECKSUM } : options.proxyCode
  /** The proxy runs a rescue build: release B's, or a code registered in the timelock's rescue lane (the DAO registers only the rescue build there). */
  const runsRescueBuild = () => !!proxyCode && (proxyCode.checksum === RESCUE_B_PROXY_CHECKSUM || rescueRegistry.get(proxyCode.codeId)?.checksum === proxyCode.checksum)
  let defaultClass = options.defaultClass
  let queuedDenomsQuery = options.queuedDenomsQuery ?? false
  const admitOwnReturnOn = options.admitOwnReturn ?? false
  const rekeyOn = options.rekey ?? false
  let e108 = options.e108 ?? false
  /** E-86: the re-keys by the safe key, waiting REKEY_DELAY_BLOCKS (one at a time per account). */
  const pendingRekeys = new Map<string, { fullVk: string; effective: number; created: number; id: number }>()
  let nextChangeId = 1
  /** An adopted value: E-89's FOLLOW_DAO takes a delay key out of force (the DAO's window applies again); any other value is in force. */
  const setMimirValue = (key: string, value: number) => {
    if (isMimirDelayKey(key) && value === MIMIR_DELAY_FOLLOW_DAO) mimir.delete(key)
    else mimir.set(key, value)
  }
  const depositors = new Set<string>()
  const accounts = new Map<string, AccountEntry>()
  const queue: QueueEntry[] = []
  const slows = new Map<string, SlowEntry>()
  /** Errata E-25: cancelled SLOW statements `<nf>#<pi_digest>` → the height until which they stay cancelled. */
  const slowCancelled = new Map<string, number>()
  const pending: PendingEntry[] = []
  /** Notes whose lineage an audit recorded (E-9). */
  const lineageOk = new Set<number>()
  const attestRoots = new Map<string, { count: number; expires: number; keyGen: number }>()
  const rootsPerBlock = new Map<string, number>()
  const alarmVotes = new Map<string, { on: boolean; height: number }>()
  const challengesPerDay = new Map<string, number>()
  const strikes = new Map<string, number>()
  const txs: ChainTx[] = []
  let alarmUntil = 0
  /** Errata E-132: each coin's solvency Alarm record (until, activations); an ended one stays until its episode ends, as the proxy's. */
  const solvencyAlarms = new Map<string, { until: number; activations: number }>()
  let bunkerP = false
  let bunkerK = false
  /** The headers a test wrote (`writeHeader`), by their tag. */
  const headers = new Map<string, { g: string; v: string; rules: string; hd: string; rd: string; commit_height: number; first_reveal_height: number }>()
  /** The height Bunker-K started (the entry's record; errata E-35's hold reads it). */
  let bunkerKEntry = 0
  let emergencyExitOpen = false
  let nextQueueId = 1
  let nextPendingId = 1
  let nullifierSequence = 0
  let lastChurn = 0
  /** The height of the last `queue_release` per denomination (the lane's `queue_last`). */
  const queueLast = new Map<string, number>()
  const churnInterval = 100
  let liability = 0n
  const events: Array<{ height: number; action: string; [key: string]: unknown }> = []

  const balanceOf = (address: string) => {
    let map = balances.get(address)
    if (!map) balances.set(address, map = new Map())
    return map
  }
  const move = (from: string, to: string, denom: string, amount: bigint) => {
    const source = balanceOf(from)
    if ((source.get(denom) ?? 0n) < amount) fail('InsufficientFunds')
    source.set(denom, source.get(denom)! - amount)
    balanceOf(to).set(denom, (balanceOf(to).get(denom) ?? 0n) + amount)
  }
  /**
   * `Delays::load`, read at every use like the proxy's (errata E-52; E-89): a node mimir `deposit_delay` / `return_delay` in force replaces
   * the DAO's window of its kind, longer or shorter; without one the DAO's window applies; incident mode lifts every wait to at least the
   * incident delay. The unattested wait is the longer of the two (0 refuses such a return). Own money never comes here (I5).
   */
  const delays = () => {
    const floor = (mimir.get('incident_mode') ?? 0) === 1 ? MOCK_INCIDENT_DELAY : 0
    const deposit = Math.max(mimir.get('deposit_delay') ?? admissionDelay, floor)
    const returns = Math.max(mimir.get('return_delay') ?? returnDelay, floor)
    return { deposit, returns, unattested: Math.max(deposit, returns) }
  }
  /** Errata E-52: the wait of a pending entry by its class (`Delays::of`), under the waits in force when it is admitted (E-89: lazily, either way). */
  const releaseOf = (entry: PendingEntry): number => {
    const waits = delays()
    return entry.deposit_height + (entry.class === 'deposit' ? waits.deposit : entry.class === 'screened' ? waits.returns : waits.unattested)
  }
  const strictScreening = () => (mimir.get('strict_screening') ?? 0) === 1
  const depositsInWindow = () => {
    const start = Math.floor(height / 600) * 600
    if (depositWindow.start !== start) depositWindow = { start, count: 0 }
    return depositWindow.count
  }
  /** `check_new_money` and `record_deposit`: the cap counts once per deposit or `return` (D13). */
  const countNewMoney = () => {
    const cap = mimir.get('deposit_cap') ?? 0
    if (cap > 0 && depositsInWindow() >= cap) fail('DepositCapReached')
    depositWindow.count++
  }
  /**
   * Errata E-51: `check_consent` for a `fund` without `create` and a `slow_request` to a registered account: `signed` requires the owner's
   * consent (the nonce and the signature over row 25), `open` verifies one when present, `create_only` refuses; `consume_consent` raises the
   * funding nonce by exactly one.
   */
  const checkConsent = (kind: 1 | 2, account: string, consent: Record<string, any> | null | undefined, denom: string, amount: bigint, expiryHeight: number,
    nullifiers: readonly string[]): Consent => {
    const record = accounts.get(account) ?? fail('UnknownAccount')
    if (accountFunding === 'create_only') fail('FundingClosed')
    if (accountFunding === 'signed' && !consent) fail('ConsentRequired')
    if (!consent) return 'none'
    if (consent.nonce !== record!.funding_nonce) fail('BadFundingNonce')
    const key = consent.key === 'full' ? record!.full_vk : record!.safe_vk
    const digest = fundConsentDigest(deployment, { kind, account, fundingNonce: consent.nonce, key: consent.key === 'full' ? KEY_FULL : KEY_SAFE, denom, amount, expiryHeight,
      nullifiers: nullifiers.map(fromHex32) })
    if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(consent.signature), fromHex32(key))) fail('InvalidSignature')
    record!.funding_nonce++
    return 'owner'
  }
  const insert = (cm: Uint8Array, origin: unknown): number => {
    const key = toHex(cm)
    if (commitments.has(key) && !(origin as { change?: unknown }).change) fail('DuplicateCommitment')
    commitments.add(key)
    const { index, root } = dryRun ? { index: leaves.length, root: cm } : tree.append(cm)
    leaves.push(cm)
    roots.push(toHex(root))
    notes.push({ cm: key, height, root_seq: roots.length - 1, origin })
    return index
  }
  const knownRoot = (root: string) => roots.slice(-ROOT_HISTORY).includes(root)
  /**
   * What the registry's messages change, back as it was when a transaction fails or a dry run ends (set_payout and claim can share a transaction).
   * The node records keep their identity: tests hold them.
   */
  const registryCheckpoint = () => {
    const records = [...nodes.entries()].map(([key, node]) => [key, node, { ...node }] as const)
    const payoutCopy = new Map(payouts)
    const rewardCopy = new Map([...rewards].map(([owner, coins]) => [owner, new Map(coins)]))
    return () => {
      nodes.clear()
      for (const [key, node, copy] of records) {
        delete node.claimableHeight
        nodes.set(key, Object.assign(node, copy))
      }
      payouts.clear()
      for (const [key, value] of payoutCopy) payouts.set(key, value)
      rewards.clear()
      for (const [key, value] of rewardCopy) rewards.set(key, value)
    }
  }
  /** Paid to `to` without a bank module: the mock's books hold neither bonds nor the reward pool. */
  const creditBalance = (to: string, denom: string, amount: bigint) => { balanceOf(to).set(denom, (balanceOf(to).get(denom) ?? 0n) + amount) }
  /**
   * `node_auth::operator_op`, row 3 by the cold key: its keys, then the nonce, then the expiry (at most `MAX_AUTH_EXPIRY` = 600 ahead), then the signature; raises `op_nonce`.
   * `operator` is the sender for every operation but `set_payout`, which names it.
   */
  const operatorOp = (operator: string, kind: OpKind, payload: Uint8Array, op: { nonce: number; expiry_height: number; signature: string }) => {
    const keys = nodes.get(operator) ?? fail('NodeKeyMissing')
    if (op.nonce !== keys!.opNonce) fail('BadNonce')
    if (op.expiry_height < height || op.expiry_height > height + 600) fail('Expired')
    if (!slhVerify(SLH_DSA_SHA2_192S, nodeOpDigest(deployment, operator, kind, payload, op.nonce, op.expiry_height), fromBase64(op.signature), fromHex(keys!.operatorVk))) fail('InvalidSignature')
    keys!.opNonce++
    return keys!
  }
  const nodeOfSender = (sender: string): MockNode | undefined =>
    [...nodes.values()].find(node => node.operator === sender || node.relayers.includes(sender))
  const activeNodes = () => [...nodes.values()].filter(node => node.active)
  const newAccountsPaused = () => (mimir.get('pause_registrations') ?? 0) === 1
  const alarmActive = () => alarmUntil > height
  const e132 = options.e132 ?? false
  const e134 = options.e134 ?? false
  const e129 = options.e129 ?? e132
  /** Errata E-134: each watched item's first-proof verifier (`WATCH_VERIFIERS`). */
  const watchVerifiers = new Map<number, string>()
  /** Errata E-132: the coin's own solvency Alarm runs (release C only). */
  const coinAlarm = (denom: string) => e132 && (solvencyAlarms.get(denom)?.until ?? 0) > height
  /** Errata E-132 (6), (7): the running coin Alarms among the first `MAX_LISTED_SOLVENCY_ALARMS` (64) records in denomination order. */
  const solvencyAlarmList = () => {
    const records = [...solvencyAlarms].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return {
      solvency_alarms: records.slice(0, 64).filter(([, record]) => record.until > height).map(([denom, record]) => ({ activations: record.activations, denom, until: record.until })),
      solvency_alarms_truncated: records.length > 64,
    }
  }
  const destMask = () => (bunkerK ? 2 : 3)
  const chainContext = () => ({ deployment, fees: { feePolicyVersion: 0, withdrawFeeBps: 0 }, destMask: destMask() })
  /** The STARK verifier in force for proofs expiring at `h` and its set digest (§13.2, the proxy's `verifier_set_for`). */
  const verifierSetFor = (h: number) => (verifierSwitch && h >= verifierSwitch.activationHeight ? { verifier: verifier2, setDigest: SET_DIGEST2 } : { verifier, setDigest: SET_DIGEST })
  const appliedAgg = () => (aggregation ? { address: aggVerifier, agg_vk_id: AGG_VK_W_J127B, set_digest: AGG_SET_DIGEST, verifier, verifier_set_digest: SET_DIGEST } : null)
  const switchAgg = () => (verifierSwitch?.carriesAgg ? { address: aggVerifier2, agg_vk_id: AGG_VK_W_J127B, set_digest: AGG_SET_DIGEST2, verifier: verifier2, verifier_set_digest: SET_DIGEST2 } : null)
  /** E-27 (`agg_verifier_for`): the applied one if checked against the STARK verifier in force at `expiry`, else the switch's. */
  const aggFor = (expiry: number) => {
    const inForce = verifierSetFor(expiry)
    const applied = appliedAgg()
    if (applied && applied.verifier === inForce.verifier && applied.verifier_set_digest === inForce.setDigest) return applied
    return verifierSwitch && expiry >= verifierSwitch.activationHeight ? switchAgg() : null
  }
  const keyGenOf = (node: string) => attestKeyGen.get(node) ?? 0
  /** The proxy consumes the receipt its own key and public inputs name, at the verifier it must be at (E-20a); once. */
  const consumeReceipt = (at: string, receipt: Uint8Array) => {
    const key = `${at}#${proxy}#${toHex(receipt)}`
    const expiry = receipts.get(key)
    if (expiry === undefined) fail('ReceiptNotFound')
    if (height > expiry!) fail('ReceiptExpired')
    receipts.delete(key)
  }
  /** WP-C's mock verifiers (WP-B's identifiers and order): `verify` checks the proof and, with a consumer, keeps a receipt. */
  const executeVerifier = (contract: string, message: Record<string, any>, funds: Array<{ denom: string; amount: string }>) => {
    if (funds.length) fail('Payable')
    const [name] = Object.keys(message)
    const body = message[name] ?? {}
    // E-30: the verifiers refuse unknown fields in every message.
    const fields: Record<string, string[]> = AGG_VERIFIERS.includes(contract)
      ? { verify: ['agg_vk_id', 'batch_digest', 'proof', 'consumer'], consume_receipt: ['receipt_id'], prune_receipts: ['limit'] }
      : { verify: ['vk_id', 'public_inputs', 'proof', 'consumer'], consume_receipt: ['receipt_id'], prune_receipts: ['limit'] }
    if (Object.keys(message).length !== 1 || !isRecord(body) || !fields[name] || Object.keys(body).some(key => !fields[name].includes(key))) fail('UnknownField')
    if (name === 'prune_receipts') {
      if (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > 100) fail('InvalidLimit')
      let pruned = 0
      for (const [key, expiry] of receipts) if (key.startsWith(`${contract}#`) && expiry < height && pruned < body.limit) { receipts.delete(key); pruned++ }
      return
    }
    if (name !== 'verify') fail('UnknownMessage')
    let receipt: Uint8Array
    if (AGG_VERIFIERS.includes(contract)) {
      // WP-C's aggregation mock holds only the launch key (E-19a).
      if (body.agg_vk_id !== AGG_VK_W_J127B) fail('UnknownVerifierKey')
      const envelope = parseEnvelope(fromBase64(body.proof)) ?? fail('MalformedEnvelope')
      if (envelope!.vkId !== body.agg_vk_id) fail('WrongVerifierKey')
      if (!acceptAnyProof && !equalBytes(envelope!.proofBytes, mockOuterProofBytes(contract === aggVerifier2 ? 2 : 1, fromHex32(body.batch_digest)))) fail('InvalidProof')
      if (body.consumer === undefined || body.consumer === null) return
      receipt = aggReceiptId(body.agg_vk_id, fromHex32(body.batch_digest), body.consumer)
    } else {
      if (!MOCK_VK_IDS.includes(body.vk_id)) fail('UnknownVerifierKey')
      const publicInputs = fromBase64(body.public_inputs)
      if (publicInputs.length !== 4 * [62, 71, 61][(body.vk_id >> 8) - 1]) fail('PublicInputLength')
      const envelope = parseEnvelope(fromBase64(body.proof)) ?? fail('MalformedEnvelope')
      if (envelope!.vkId !== body.vk_id) fail('WrongVerifierKey')
      if (!verifyProof(body.vk_id, publicInputs, fromBase64(body.proof))) fail('InvalidProof')
      if (body.consumer === undefined || body.consumer === null) return
      receipt = receiptId(body.vk_id, publicInputs, body.consumer)
    }
    receipts.set(`${contract}#${body.consumer}#${toHex(receipt)}`, height + RECEIPT_TTL_BLOCKS)
    events.push({ height, action: 'verified', contract, consumer: body.consumer })
  }
  const verifyProof = (vk: number, publicInputs: Uint8Array, proof: Uint8Array) => {
    if (acceptAnyProof) return true
    const envelope = parseEnvelope(proof)
    return !!envelope && envelope.vkId === vk && equalBytes(envelope.proofBytes, sha256(publicInputs))
  }
  const nodeAuthOk = (node: MockNode, auth: { signed_height: number; signature: string }, digest: Uint8Array) =>
    auth.signed_height <= height && auth.signed_height >= height - 100 && slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(auth.signature), node.attestVk)
  const attestationView = () => ({
    now: height,
    nodeActive: (node: string) => !!nodes.get(node)?.active && !emergencyExitOpen,
    attestVk: (node: string) => nodes.get(node)?.attestVk,
    // E-30: only a root of the node's current attestation-key generation counts as registered.
    registeredRoot: (node: string, root: Uint8Array) => {
      const record = attestRoots.get(`${node}#${toHex(root)}`)
      return record && record.keyGen === keyGenOf(node) ? record : undefined
    },
  })
  /** `attest::verify_any` (E-52): the first of the candidate leaves the attestation holds for; the first leaf's error otherwise. */
  const checkAttestation = (raw: unknown, ...leaves: Array<(node: string, expiry: number) => Uint8Array>): { attestation: ReturnType<typeof parseNodeAttestation>; leaf: number } => {
    const attestation = parseNodeAttestation(raw)
    if (!attestation) fail('InvalidAttestation')
    let matched = -1
    let firstError: string | undefined
    for (const [index, leaf] of leaves.entries()) {
      const verdict = verifyNodeAttestation(deployment, attestation!, leaf(attestation!.node, attestation!.expiryHeight), attestationView())
      if (verdict.ok !== false) { matched = index; break }
      firstError ??= verdict.error
    }
    if (matched < 0) fail(firstError!)
    if (attestation!.inline) {
      const key = `${attestation!.node}#${toHex(attestation!.root)}`
      // E-30: a root of an older generation was checked again with the current key above; it is refreshed in place.
      if (attestRoots.get(key)?.keyGen !== keyGenOf(attestation!.node)) {
        const perBlock = `${attestation!.node}@${height}`
        if ((rootsPerBlock.get(perBlock) ?? 0) >= MAX_ROOTS_PER_BLOCK) fail('TooManyRoots')
        rootsPerBlock.set(perBlock, (rootsPerBlock.get(perBlock) ?? 0) + 1)
        attestRoots.set(key, { count: attestation!.inline.count, expires: attestation!.inline.issueHeight + 600, keyGen: keyGenOf(attestation!.node) })
      }
    }
    return { attestation: attestation!, leaf: matched }
  }
  const isNode = (sender: string) => !!nodeOfSender(sender)?.active
  const spend = (nf: string, kind: number) => {
    if (nullifiers.has(nf)) fail('NullifierSpent')
    nullifiers.set(nf, { height, kind, child: null, sequence: ++nullifierSequence })
    slows.delete(nf)
  }
  const payout = (recipient: string, denom: string, amount: bigint, relayer: string | undefined, source: QueueEntry['source'], stmt: number, piDigest: string, firstVerifier: string) => {
    liability -= amount
    if (amount <= instantMax && !alarmActive()) {
      move(proxy, recipient, denom, amount)
      return { lane: 'instant' as const }
    }
    const item: QueueEntry = {
      id: nextQueueId++, seq: nextQueueId, denom, recipient, amount, paid: 0n, ...(relayer ? { relayer } : {}), created: height,
      eligible: height + queueDelay, source, audit_only: false,
      ...(amount > watchThreshold ? { watch: { stmt_id: stmt, pi_digest: piDigest, challenge: null, proven: false } } : {}),
    }
    queue.push(item)
    if (e134 && item.watch) watchVerifiers.set(item.id, firstVerifier)
    return { lane: 'queued' as const, item: item.id }
  }

  /**
   * KI-9, release B (`relayers::evict`, `node { evict { operator } }`): anyone, for an active node whose last relay or heartbeat is
   * IDLE_EVICTION_BLOCKS old; every block counts, a halt's included (release C's E-112 counts no quiet stretch). The node starts
   * unbonding. The node itself never sends or parses this message (protocol/freeze3.test.ts NODE_NOT_PARSED), so the mock takes it as is.
   */
  const evictIdle = (sender: string, operator: unknown, funds: Array<{ denom: string; amount: string }>) => {
    if (funds.length > 0) fail('NonPayable')
    const target = (typeof operator === 'string' ? nodes.get(operator) : undefined) ?? fail('NodeNotFound')
    if (!target.active || target.claimableHeight !== undefined) fail('InvalidNodeState')
    if (height < (target.lastActiveHeight ?? target.lastHeartbeat) + idleEvictionBlocks) fail('NodeNotIdle')
    target.active = false
    target.standby = false
    target.claimableHeight = height + unbondingBlocks
    events.push({ height, action: 'evict_idle_node', operator: target.operator, by: sender })
  }
  const evictOf = (msg: Record<string, unknown>): { operator: unknown } | undefined => {
    const node = msg.node as Record<string, unknown> | undefined
    return Object.keys(msg).length === 1 && node && typeof node === 'object' && Object.keys(node).length === 1 && node.evict && typeof node.evict === 'object'
      ? node.evict as { operator: unknown } : undefined
  }
  const execute = (sender: string, message: ParsedExecuteMsg, funds: Array<{ denom: string; amount: string }>, batched = false): void => {
    const body = message.body as Record<string, any>
    if (runsRescueBuild() && !rescueAllows({ [message.variant]: message.body }, { policyVeto: e129 })) fail('Unauthorized')
    const expiry = typeof body.expiry_height === 'number' ? body.expiry_height : undefined
    if (expiry !== undefined && (expiry < height || expiry > height + maxExpiryDelta)) fail('Expired')
    switch (message.variant) {
      case 'deposit': {
        if (funds.length !== 1) fail('InvalidFunds')
        if (alarmActive() || bunkerP || emergencyExitOpen || (mimir.get('pause_deposits') ?? 0) === 1) fail('DepositsPaused')
        // Errata E-132: a coin whose own solvency Alarm runs takes no deposit, whatever `open` says.
        if (coinAlarm(funds[0].denom)) fail('DepositsPaused')
        if (newAccountsPaused() && !depositors.has(sender)) fail('NewAccountsPaused')
        const coin = funds[0]
        checkAttestation(body.attestation, (node, exp) => depositLeaf(deployment, {
          node, depositor: sender, denom: coin.denom, amount: BigInt(coin.amount), inner: fromHex32(body.inner), expiryHeight: exp,
          degraded: false,
        }))
        if (inners.has(body.inner)) fail('InnerSeen')
        if (BigInt(coin.amount) < minDeposit) fail('BelowMinimum')
        countNewMoney()
        inners.add(body.inner)
        move(sender, proxy, coin.denom, BigInt(coin.amount))
        depositors.add(sender)
        // The admission window (E-52): a deposit waits its window; 0 inserts it at once.
        const cm = commitmentOfCoin(fromHex32(body.inner), coin.denom, BigInt(coin.amount))
        if (!depositsWait || delays().deposit === 0) {
          insert(cm, { deposit: { denom: coin.denom, amount: coin.amount } })
          liability += BigInt(coin.amount)
        } else {
          pending.push({ id: nextPendingId++, kind: 'deposit', inner: body.inner, cm: toHex(cm), coin, source: sender, node: body.attestation.node, deposit_height: height, class: 'deposit' })
        }
        return
      }
      case 'withdraw': case 'fund': case 'merge': case 'slow_request': {
        if (bunkerP) fail('ZkOff')
        const relayer = body.relayer as string | null
        if (!isNode(sender)) {
          const forced = message.variant === 'withdraw' && body.home_only === true && relayer === null &&
            (body.nullifiers as string[]).every(nf => (exitLocks.get(nf)?.height ?? Infinity) <= height - nForced)
          if (!forced && !emergencyExitOpen) fail('NotActiveNode')
        } else if (relayer !== null && nodeOfSender(sender)!.operator !== relayer) fail('RelayerMismatch')
        const nfs: string[] = message.variant === 'slow_request' ? [body.nullifier] : body.nullifiers
        if (new Set(nfs).size !== nfs.length) fail('DuplicateNullifier')
        // `check_fee_authorization`, with no fee here (fee policy version 0): absent, or naming exactly these values. No proof binds this field.
        if ((message.variant === 'withdraw' || message.variant === 'slow_request') && body.fee_authorization) {
          const authorization = body.fee_authorization as { policy_version: number; protocol_fee_bps: number; fee_discounts?: unknown[]; protocol_fees?: unknown[] | null }
          if (authorization.policy_version !== 0 || authorization.protocol_fee_bps !== 15 || authorization.fee_discounts?.length || authorization.protocol_fees?.length !== 0) fail('FeeMismatch')
        }
        for (const nf of nfs) if (nullifiers.has(nf)) fail('NullifierSpent')
        if (!knownRoot(body.root)) fail('UnknownRoot')
        if (message.variant === 'withdraw' && accounts.has(body.recipient)) fail('RecipientIsAccount')
        // E-24: THORNode refuses MsgSend to its module accounts, so the proxy refuses them as recipients. Nor does a public outflow pay the proxy itself (`private::recipient`).
        if ((message.variant === 'withdraw' || message.variant === 'slow_request') && (refusedRecipients.includes(body.recipient) || body.recipient === proxy)) fail('InvalidRecipient')
        let consent: Consent = 'none'
        if (message.variant === 'fund') {
          if (body.create) {
            // E-51: a fund with `create` is consented by construction and carries no consent.
            if (body.consent) fail('ConsentNotAllowed')
            if (newAccountsPaused()) fail('NewAccountsPaused')
            createAccount(sender, body.create, funds, { account: body.account, nullifiers: nfs })
            consent = 'create'
          } else if (!accounts.has(body.account)) fail('UnknownAccount')
          else consent = checkConsent(1, body.account, body.consent, body.denom, BigInt(body.amount), expiry!, body.nullifiers)
        }
        // E-51 (D11): a SLOW request to a registered account needs the same consent as a fund (kind byte 2).
        if (message.variant === 'slow_request' && accounts.has(body.recipient)) consent = checkConsent(2, body.recipient, body.consent, body.denom, BigInt(body.amount), expiry!, [body.nullifier])
        const statement = zkStatementOf(message, chainContext())!
        const vk = vkId(statement.stmtId, PROFILE_P128J3)
        // E-20a: the receipt of this key and these public inputs, at the verifier for the action's expiry (a batch consumed one).
        if (!batched) consumeReceipt(verifierSetFor(expiry!).verifier, receiptId(vk, statement.publicInputs, proxy))
        const piDigest = toHex(statement.piDigest)
        if (message.variant === 'slow_request') {
          if (slows.has(body.nullifier)) fail('SlowPending')
          if ((slowCancelled.get(`${body.nullifier}#${piDigest}`) ?? -1) >= height) fail('SlowCancelled')
          slows.set(body.nullifier, {
            v: body.v, hd: body.hd, recipient: body.recipient, denom: body.denom, amount: BigInt(body.amount), cm_out: body.cm_out, created: height,
            release: height + (slowBlocks[body.slow_class] ?? SLOW_CLASS_BLOCKS[body.slow_class]), slow_class: body.slow_class, pi_digest: piDigest, relayer, consent,
            verifier: verifierSetFor(expiry!).verifier,
          })
          events.push({ height, action: 'hops_slow_request', nf: body.nullifier, v: body.v, consent })
          return
        }
        for (const nf of nfs) spend(nf, nfs.length === 1 ? 1 : 2)
        const child = insert(fromHex32(body.cm_out), { change: { stmt: statement.stmtId, nf_a: nfs[0], nf_b: nfs[1] ?? null, out_amount: body.amount ?? '0' } })
        for (const nf of nfs) nullifiers.get(nf)!.child = child
        if (message.variant === 'merge') return
        const recipient = message.variant === 'withdraw' ? body.recipient : body.account
        const result = payout(recipient, body.denom, BigInt(body.amount), relayer ?? undefined,
          { fast: { stmt: statement.stmtId, nf_a: nfs[0], nf_b: nfs[1] ?? null, hc: body.hc } }, statement.stmtId, piDigest, verifierSetFor(expiry!).verifier)
        events.push({ height, action: 'hops_spend', kind: message.variant, recipient, ...result, ...(message.variant === 'fund' ? { consent } : {}) })
        return
      }
      case 'slow_release': {
        const record = slows.get(body.nullifier) ?? fail('NoSlowRequest')
        if (height < record!.release) fail('SlowNotDue')
        slows.delete(body.nullifier)
        spend(body.nullifier, 3)
        insert(fromHex32(record!.cm_out), { change: { stmt: STMT_SLOW1, nf_a: body.nullifier, nf_b: null, out_amount: record!.amount.toString() } })
        payout(record!.recipient, record!.denom, record!.amount, record!.relayer ?? undefined, { slow: { nf: body.nullifier, hd: record!.hd } }, STMT_SLOW1, record!.pi_digest, record!.verifier)
        events.push({ height, action: 'hops_spend', kind: 'slow_release', recipient: record!.recipient, consent: record!.consent })
        return
      }
      case 'veto': {
        const record = slows.get(body.nullifier) ?? fail('NoSlowRequest')
        if (bunkerP) fail('ZkOff')
        const home = 'home' in body.action ? body.action.home : undefined
        // Errata E-25: the digest binds the vetoed request (its pi_digest).
        const digest = vetoDigest(deployment, fromHex32(body.nullifier), fromHex32(record!.pi_digest), home ? VETO_HOME : VETO_CANCEL, home ? home.home : '', expiry!)
        if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(body.signature), fromHex32(record!.v))) fail('InvalidSignature')
        if (!home) {
          slows.delete(body.nullifier)
          // E-25: a tombstone of the cancelled statement until created + MAX_EXPIRY_DELTA (3,600 since E-75); the same request again is SlowCancelled.
          slowCancelled.set(`${body.nullifier}#${record!.pi_digest}`, record!.created + MOCK_MAX_EXPIRY_DELTA)
          events.push({ height, action: 'hops_slow_cancel', nf: body.nullifier })
          return
        }
        if (refusedRecipients.includes(home.home)) fail('InvalidRecipient')
        // E-51 (D11): a home is an L1 address, never a Spending account.
        if (accounts.has(home.home)) fail('RecipientIsAccount')
        if (toHex(homeDigest(home.home, fromHex32(home.hsalt))) !== record!.hd) fail('HomeMismatch')
        slows.delete(body.nullifier)
        spend(body.nullifier, 3)
        insert(fromHex32(record!.cm_out), { change: { stmt: STMT_SLOW1, nf_a: body.nullifier, nf_b: null, out_amount: record!.amount.toString() } })
        payout(home.home, record!.denom, record!.amount, undefined, { slow: { nf: body.nullifier, hd: record!.hd } }, STMT_SLOW1, record!.pi_digest, record!.verifier)
        events.push({ height, action: 'hops_spend', kind: 'veto_home', recipient: home.home, consent: 'none' })
        return
      }
      case 'queue_release': {
        let released = 0
        // The proxy's walk (`lanes::execute_release`, errata E-58 (1)): from the head, at most 4 · limit entries of the order (a parked or audit-only item left it),
        // up to `limit` items paid or the first item not eligible yet; a held item is skipped and uses up the window; E-35: the hold at the entry into Bunker-K.
        const heldAtEntry = (item: QueueEntry) => bunkerK && item.created <= bunkerKEntry && height < Math.max(item.eligible, bunkerKEntry) + 120
        for (const item of bunkerP ? [] : queue.filter(entry => entry.denom === body.denom && !entry.parked && !entry.audit_only).slice(0, 4 * body.limit)) {
          if (released === body.limit || height < item.eligible) break
          if ((item.watch?.challenge && !item.watch.proven) || ((alarmActive() || coinAlarm(item.denom)) && height < item.eligible + 120) || heldAtEntry(item)) continue
          released++
          // E-24: the instalment is a sub-message; a refused one parks its item (the reply) and the crank goes on.
          if (refusing.has(item.recipient)) {
            item.parked = true
            events.push({ height, action: 'hops_queue_parked', id: item.id })
            continue
          }
          move(proxy, item.recipient, item.denom, item.amount - item.paid)
          item.paid = item.amount
        }
        // Freeze 3 v1.2: nothing payable is an error (no gas for an empty crank).
        if (released === 0) fail('NothingToRelease')
        queueLast.set(body.denom, height)
        events.push({ height, action: 'hops_queue_release', denom: body.denom })
        for (let index = queue.length - 1; index >= 0; index--) if (queue[index].paid === queue[index].amount) queue.splice(index, 1)
        return
      }
      case 'queue_redirect_home': {
        // Anyone, home wins (§6.4); E-24: a parked item too; it re-enters the walk at the end of its queue.
        const item = queue.find(entry => entry.id === body.id) ?? fail('ItemNotFound')
        if (refusedRecipients.includes(body.home)) fail('InvalidRecipient')
        if (accounts.has(body.home)) fail('RecipientIsAccount')
        const opens = 'fast' in item!.source
          ? toHex(homeClaim(body.home, fromHex32(body.salt), fromHex32(item!.source.fast.nf_a))) === item!.source.fast.hc
          : toHex(homeDigest(body.home, fromHex32(body.salt))) === item!.source.slow.hd
        if (!opens) fail('HomeMismatch')
        if (item!.paid > 0n && !item!.parked) fail('ItemPaying')
        item!.recipient = body.home
        item!.parked = false
        item!.redirected_home = true
        queue.splice(queue.indexOf(item!), 1)
        item!.seq = Math.max(0, ...queue.map(entry => entry.seq)) + 1
        queue.push(item!)
        events.push({ height, action: 'hops_queue_redirect', id: body.id })
        return
      }
      case 'challenge': {
        const item = queue.find(entry => entry.id === body.id) ?? fail('ItemNotFound')
        if (!item!.watch || item!.watch.proven || item!.paid > 0n || item!.audit_only) fail('NotAuditable')
        if (item!.watch!.challenge) fail('ChallengeOpen')
        const node = nodeOfSender(sender)
        if (!node?.active || !body.node_auth) fail('BondMismatch')
        if (!nodeAuthOk(node!, body.node_auth, challengeDigest(deployment, node!.operator, body.id, body.node_auth.signed_height))) fail('InvalidSignature')
        const day = `${node!.operator}#${Math.floor(height / 300)}`
        if ((challengesPerDay.get(day) ?? 0) >= 5) fail('ChallengeLimit')
        challengesPerDay.set(day, (challengesPerDay.get(day) ?? 0) + 1)
        item!.watch!.challenge = { by: node!.operator, node: true, bond: null, at: height }
        events.push({ height, action: 'hops_challenge', item: body.id })
        return
      }
      case 'prove_second': {
        const item = queue.find(entry => entry.id === body.id) ?? fail('ItemNotFound')
        if (!item!.watch) fail('NotAuditable')
        const publicInputs = fromBase64(body.public_inputs)
        const stmt = statementOfLength(publicInputs.length) ?? fail('PublicInputMismatch')
        if (toHex(piDigestOf(stmt as number, publicInputs)) !== item!.watch!.pi_digest) fail('PublicInputMismatch')
        // Errata E-134: at the verifier that checked the item's first proof; the verifier in force for an item with no record (release B).
        consumeReceipt((e134 ? watchVerifiers.get(body.id) : undefined) ?? verifierSetFor(height).verifier, receiptId(secondProofVkId(stmt as number, SECOND_VK_IDS), publicInputs, proxy))
        if (item!.watch!.challenge?.node) strikes.set(item!.watch!.challenge.by, (strikes.get(item!.watch!.challenge.by) ?? 0) + 1)
        item!.watch!.proven = true
        item!.watch!.challenge = null
        item!.eligible = Math.max(item!.eligible, height)
        events.push({ height, action: 'hops_second_proof', item: body.id })
        return
      }
      case 'expire_challenge': {
        const item = queue.find(entry => entry.id === body.id) ?? fail('ItemNotFound')
        if (!item!.watch?.challenge || height < item!.watch.challenge.at + deltaC) fail('ChallengeOpen')
        item!.audit_only = true
        item!.watch!.challenge = null
        return
      }
      case 'exit_lock': {
        // Errata E-67 (freeze 3 v2.8): any sender, every mode. The first lock starts the forced lane's clock; every lock is its sender's
        // authorization of exits that pay it; with `hsalt` it records the rescue pin under the `Rd` the sender opens. `to` records nothing.
        const hsalt = body.hsalt as string | null
        const pin = hsalt ? toHex(rescueDigest(sender, fromHex32(hsalt))) : undefined
        const locked: string[] = []
        for (const nf of body.nullifiers as string[]) {
          if (!exitLocks.has(nf)) {
            exitLocks.set(nf, { height })
            locked.push(nf)
          }
          exitAuth.add(`${nf}#${sender}`)
          if (pin && !rescuePins.has(`${nf}#${pin}`)) rescuePins.set(`${nf}#${pin}`, height)
        }
        events.push({ height, action: 'hops_exit_lock', nullifiers: locked, by: sender, to: (body.to as string | null) ?? null, ...(pin ? { rescue_pin: pin } : {}) })
        return
      }
      case 'exit_reveal': {
        const opening = Object.fromEntries(Object.entries(body.opening as Record<string, string>).map(([key, value]) => [key, fromHex32(value)]))
        const pk = ownerPk({ a: opening.a, g: opening.g, v: opening.v, rules: opening.rules, hd: opening.hd, rd: opening.rd })
        // Errata G-5: the opening's nk must be the one its a fixes, so an exit spends the note's one real nullifier.
        if (!equalBytes(opening.nk, nullifierKeyOf(opening.a))) fail('OpeningMismatch')
        const destination = body.to === 'home' ? homeDigest(body.address, opening.hsalt) : C('rd', addr32(body.address), opening.hsalt)
        if (!equalBytes(destination, body.to === 'home' ? opening.hd : opening.rd)) fail('DestinationMismatch')
        // E-29: in Bunker-K and Bunker-P rescue if set, else home, and no authorization is needed.
        const rescueIsSet = !equalBytes(opening.rd, rescueDigest(undefined, opening.hsalt))
        const modeRule = bunkerK || bunkerP
        if (modeRule && rescueIsSet !== (body.to === 'rescue')) fail('BunkerKDestination')
        // Errata E-22: each note's nullifier over the cm the opening reproduces.
        const opened = (body.notes as Array<{ index: number; rho: string; denom: string; amount: string }>).map(note => {
          const cm = commitmentOf(C('in', pk, fromHex32(note.rho)), valueField(denom32(note.denom), BigInt(note.amount)))
          if (notes[note.index]?.cm !== toHex(cm)) fail('OpeningMismatch')
          return { note, cm, nf: toHex(nullifierOf(opening.nk, fromHex32(note.rho), cm)) }
        })
        const nfs = opened.map(entry => entry.nf)
        for (const nf of nfs) {
          if (nullifiers.has(nf)) fail('NullifierSpent')
          if (modeRule) continue
          // Errata E-67 (pass 16b, review F1): the note's own rescue wallet pinned it in an earlier block: home is refused.
          if (body.to === 'home' && rescueIsSet && (rescuePins.get(`${nf}#${toHex(opening.rd)}`) ?? Infinity) < height) fail('DestinationPinned')
          // Errata E-67 (7d): the payee's authorization, its own lock of the note or its own reveal.
          if (sender !== body.address && !exitAuth.has(`${nf}#${body.address}`)) fail('ExitNotAuthorized')
        }
        if (!isNode(sender) && !bunkerP && !emergencyExitOpen && !nfs.every(nf => (exitLocks.get(nf)?.height ?? Infinity) <= height - nForced)) fail('ForcedLaneNotReady')
        for (const [index, { note }] of opened.entries()) {
          spend(nfs[index], 4)
          liability -= BigInt(note.amount)
          move(proxy, body.address, note.denom, BigInt(note.amount))
        }
        events.push({ height, action: 'hops_exit', to: body.to })
        return
      }
      case 'lineage_audit': {
        // E-9, simplified: each opened note must be the tree's note at its index (no ancestry rules); audited notes are recorded.
        const opening = Object.fromEntries(Object.entries(body.opening as Record<string, string>).map(([key, value]) => [key, fromHex32(value)]))
        const pk = ownerPk({ a: opening.a, g: opening.g, v: opening.v, rules: opening.rules, hd: opening.hd, rd: opening.rd })
        if (!equalBytes(opening.nk, nullifierKeyOf(opening.a))) fail('OpeningMismatch')
        for (const note of body.notes as Array<{ index: number; rho: string; denom: string; amount: string }>) {
          const cm = commitmentOf(C('in', pk, fromHex32(note.rho)), valueField(denom32(note.denom), BigInt(note.amount)))
          if (notes[note.index]?.cm !== toHex(cm)) fail('LineageFailed')
          lineageOk.add(note.index)
        }
        events.push({ height, action: 'hops_lineage', notes: (body.notes as unknown[]).length })
        return
      }
      case 'create_account': {
        if (!isNode(sender) && !emergencyExitOpen) fail('NotActiveNode')
        if (newAccountsPaused()) fail('NewAccountsPaused')
        createAccount(sender, body.params, funds)
        return
      }
      case 'account_call': {
        const account = accounts.get(body.account) ?? fail('UnknownAccount')
        if (body.nonce !== account!.nonce) fail('BadNonce')
        const key = body.key === 'full' ? account!.full_vk : account!.safe_vk
        const digest = accountCallDigest(deployment, {
          account: body.account, nonce: body.nonce, key: body.key === 'full' ? KEY_FULL : KEY_SAFE, calls: canonicalCalls(body.calls as CallJson[]),
          ...(body.relayer_fee ? { relayerFee: body.relayer_fee } : {}), relayerFeeRecipient: body.relayer_fee ? sender : '',
          feePolicyVersion: 0, protocolFeeBps: 15, protocolFees: [], expiryHeight: expiry!,
        })
        if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(body.signature), fromHex32(key))) fail('InvalidSignature')
        account!.nonce++
        for (const call of body.calls as CallJson[]) {
          if ('bank_send' in call) for (const coin of call.bank_send.amount) move(body.account, call.bank_send.to_address, coin.denom, BigInt(coin.amount))
        }
        events.push({ height, action: 'hops_account_call', account: body.account })
        return
      }
      case 'policy_update': {
        // Errata E-86 (hops-proxy accounts.rs `execute_policy_update`, `rekey`): only the re-key is mocked. Release B has no such operation.
        const ops = body.ops as PolicyOp[]
        if (!ops.some(op => 'set_full_key' in op)) fail('UnsupportedInMock')
        if (!rekeyOn) fail('Error parsing into type hops_proxy::msg::ExecuteMsg: unknown variant `set_full_key`')
        if (funds.length > 0) fail('NonPayable')
        if (!isNode(sender) && !emergencyExitOpen) fail('NotActiveNode')
        const account = accounts.get(body.account) ?? fail('UnknownAccount')
        if (body.nonce !== account!.nonce) fail('BadNonce')
        const keyKind = body.key === 'full' ? KEY_FULL : KEY_SAFE
        const digest = policyDigest(deployment, { account: body.account, nonce: body.nonce, key: keyKind, opsBytes: policyOps(ops), expiryHeight: expiry! })
        if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(body.signature), fromHex32(body.key === 'full' ? account!.full_vk : account!.safe_vk))) fail('InvalidSignature')
        // Alone in its update, never the current full key or the safe key.
        if (ops.length !== 1) fail('InvalidPolicy')
        const fullVk = (ops[0] as { set_full_key: { full_vk: string } }).set_full_key.full_vk
        if (fullVk === account!.full_vk || fullVk === account!.safe_vk) fail('InvalidPolicy')
        if (body.key === 'full') {
          // The full key: at once, and any waiting re-key is removed.
          account!.full_vk = fullVk
          pendingRekeys.delete(body.account)
          events.push({ height, action: 'hops_policy', account: body.account, rekey: 'applied' })
        } else {
          // The safe key: pending for REKEY_DELAY_BLOCKS (the SLOW class), one at a time.
          if (pendingRekeys.has(body.account)) fail('UpdatePending')
          pendingRekeys.set(body.account, { fullVk, effective: height + SLOW_CLASS_BLOCKS[1], created: height, id: nextChangeId++ })
          events.push({ height, action: 'hops_policy', account: body.account, rekey: 'pending' })
        }
        account!.nonce++
        return
      }
      case 'policy_veto': {
        // hops-proxy accounts.rs `execute_policy_veto`: removes the one pending change it names; the nonce rises by one (I10).
        if (funds.length > 0) fail('NonPayable')
        if (!e129 && !isNode(sender) && !emergencyExitOpen) fail('NotActiveNode')
        const account = accounts.get(body.account) ?? fail('UnknownAccount')
        if (e129 ? body.nonce > account!.nonce : body.nonce !== account!.nonce) fail('BadNonce')
        const keyKind = body.key === 'full' ? KEY_FULL : KEY_SAFE
        const digest = policyVetoDigest(deployment, { account: body.account, nonce: body.nonce, key: keyKind, pendingId: body.pending_id, expiryHeight: expiry! })
        if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(body.signature), fromHex32(body.key === 'full' ? account!.full_vk : account!.safe_vk))) fail('InvalidSignature')
        const pending = pendingRekeys.get(body.account)
        if (!pending || pending.id !== body.pending_id) fail('NoPendingUpdate')
        pendingRekeys.delete(body.account)
        account!.nonce++
        events.push({ height, action: 'hops_policy_veto', account: body.account, id: body.pending_id })
        return
      }
      case 'set_standing_order': case 'revoke_standing_order': {
        const account = accounts.get(body.account) ?? fail('UnknownAccount')
        if (body.nonce !== account!.nonce) fail('BadNonce')
        const keyKind = body.key === 'full' ? KEY_FULL : KEY_SAFE
        const digest = message.variant === 'set_standing_order'
          ? standingOrderDigest(deployment, { account: body.account, nonce: body.nonce, key: keyKind, orderId: body.order_id, minAmounts: body.min_amounts,
            maxReturns: body.max_returns, orderExpiryHeight: body.order_expiry_height, expiryHeight: expiry! })
          : standingOrderRevokeDigest(deployment, { account: body.account, nonce: body.nonce, key: keyKind, orderId: body.order_id, expiryHeight: expiry! })
        if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(body.signature), fromHex32(body.key === 'full' ? account!.full_vk : account!.safe_vk))) fail('InvalidSignature')
        account!.nonce++
        const key = `${body.account}#${body.order_id}`
        if (message.variant === 'revoke_standing_order') standingOrders.delete(key)
        else {
          standingOrders.set(key, { minAmounts: new Map((body.min_amounts as Array<{ denom: string; amount: string }>).map(coin => [coin.denom, BigInt(coin.amount)])),
            maxReturns: body.max_returns, expiry: body.order_expiry_height, uses: 0 })
        }
        events.push({ height, action: message.variant === 'set_standing_order' ? 'hops_standing_order' : 'hops_standing_order_revoked', account: body.account, order_id: body.order_id })
        return
      }
      case 'return': {
        if (bunkerP) fail('ReturnsOffInBunkerP')
        const account = accounts.get(body.account) ?? fail('UnknownAccount')
        if (body.nonce !== account!.nonce) fail('BadNonce')
        const slots = body.slots as Array<{ k: number; inner: string; path: string[]; coin: { denom: string; amount: string } }>
        for (const slot of slots) {
          if (slot.k >= account!.slot_count) fail('BadSlotPath')
          if (toHex(rootFromPath('sn', fromHex32(slot.inner), slot.k, slot.path.map(fromHex32))) !== account!.slot_root) fail('BadSlotPath')
          if (inners.has(slot.inner)) fail('InnerSeen')
        }
        const slotFields = slots.map(slot => ({ k: slot.k, inner: fromHex32(slot.inner), denom: slot.coin.denom, amount: BigInt(slot.coin.amount) }))
        if ('signed' in body.auth) {
          const key = body.auth.signed.key === 'full' ? account!.full_vk : account!.safe_vk
          const digest = accountReturnDigest(deployment, { account: body.account, nonce: body.nonce, key: body.auth.signed.key === 'full' ? KEY_FULL : KEY_SAFE, slots: slotFields, expiryHeight: expiry! })
          if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(body.auth.signed.signature), fromHex32(key))) fail('InvalidSignature')
        }
        // Errata E-67 (3): a return by standing order runs a live order of the owner (its count is its counter, not the account nonce)
        // and claws the free balance back: every returned denomination is listed with at least its minimum, and the return leaves less
        // than that minimum of it on the account.
        const order = 'standing_order' in body.auth ? standingOrders.get(`${body.account}#${body.auth.standing_order.order_id}`) : undefined
        if ('standing_order' in body.auth) {
          if (!order || order.expiry < height || order.uses >= order.maxReturns) fail('OrderInvalid')
          const returned = new Map<string, bigint>()
          for (const slot of slots) returned.set(slot.coin.denom, (returned.get(slot.coin.denom) ?? 0n) + BigInt(slot.coin.amount))
          for (const [denom, amount] of returned) {
            const min = order!.minAmounts.get(denom)
            if (min === undefined || amount < min || balanceOf(body.account).get(denom)! - amount >= min) fail('OrderInvalid')
          }
        }
        // E-52: an own-funds leaf (own money with the fast path on, a screened entry with it off), a screened-return leaf (a screened
        // entry), or no leaf (an unattested entry, refused at a zero wait while strict screening is on).
        let leafClass: 'own' | 'screened' | 'none' = 'none'
        let leafNode: string | null = null
        if (body.attestation) {
          const fields = (node: string, exp: number) => ({ node, account: body.account, accountNonce: body.nonce, slots: slotFields, expiryHeight: exp })
          // E-108: the own-funds leaf at the account record's `slots_used`; E-116: the screened leaf at the same count (release B's leaves have none).
          const slotsUsed = e108 ? account!.slots_used : null
          const checked = checkAttestation(body.attestation, (node, exp) => ownFundsLeaf(deployment, { ...fields(node, exp), slotsUsed }),
            (node, exp) => screenedReturnLeaf(deployment, { ...fields(node, exp), slotsUsed }))
          leafClass = checked.leaf === 0 ? 'own' : 'screened'
          leafNode = checked.attestation!.node
        }
        const own = leafClass === 'own' && ownFundsFastPath
        const entryClass: PendingClass = leafClass === 'none' ? 'unattested' : 'screened'
        const waits = delays()
        const wait = entryClass === 'screened' ? waits.returns : waits.unattested
        if (!own) {
          // third_party_gates (D13): not Alarm, no pause, the cap once per return, per slot the denomination and min_deposit;
          // then the wait of the class, as the proxy orders them: E-52 (pass 14 review) refuses an unattested return at a zero
          // wait whatever strict_screening says.
          if (alarmActive() || emergencyExitOpen || (mimir.get('pause_deposits') ?? 0) === 1) fail('DepositsPaused')
          // Errata E-132: so does a third-party return of a coin whose own solvency Alarm runs.
          if (slots.some(slot => coinAlarm(slot.coin.denom))) fail('DepositsPaused')
          countNewMoney()
          for (const slot of slots) if (BigInt(slot.coin.amount) < minDeposit) fail('BelowMinimum')
          if (entryClass === 'unattested' && wait === 0) fail('UnscreenedReturn')
        }
        // E-67 (3): a standing-order return leaves the account nonce alone and raises its order's use count. Every return raises the
        // account's `slots_used` by its slots (both releases; E-108 binds it in the own-funds leaf).
        if (order) order.uses++
        else account!.nonce++
        account!.slots_used += slots.length
        for (const slot of slots) {
          inners.add(slot.inner)
          move(body.account, proxy, slot.coin.denom, BigInt(slot.coin.amount))
          const cm = commitmentOfCoin(fromHex32(slot.inner), slot.coin.denom, BigInt(slot.coin.amount))
          if (own || wait === 0) {
            insert(cm, { return: { denom: slot.coin.denom, amount: slot.coin.amount, account: body.account } })
            liability += BigInt(slot.coin.amount)
          } else {
            pending.push({ id: nextPendingId++, kind: 'return', inner: slot.inner, cm: toHex(cm), coin: slot.coin, source: body.account,
              node: entryClass === 'screened' ? leafNode : null, deposit_height: height, class: entryClass })
          }
        }
        events.push({ height, action: 'hops_return', account: body.account, own_funds: own, class: own ? 'own' : entryClass, leaf: leafClass,
          pending: !own && wait !== 0 })
        return
      }
      case 'node': {
        const [kind] = Object.keys(body)
        const detail = body[kind]
        // Errata E-79 (`relayers::set_payout`): any sender, the cold key alone decides. Both addresses, then what the chain cannot pay, then the signature.
        if (kind === 'set_payout') {
          if (funds.length > 0) fail('NonPayable')
          if (detail.payout === proxy) fail('InvalidParams')
          if (refusedRecipients.includes(detail.payout)) fail('InvalidRecipient')
          operatorOp(detail.operator, 'set_payout', setPayoutPayload(detail.payout), detail.op)
          payouts.set(detail.operator, detail.payout)
          events.push({ height, action: 'set_node_payout', operator: detail.operator, payout: detail.payout })
          return
        }
        // Errata E-79 (`node_rewards::execute_claim`, `pay_out`): the sender's credit, or anyone's claim for an operator with a payout. It goes to the payout; an address
        // with node keys and none is refused; one without either is paid itself. `NoRewards` comes before that rule. At most 32 denominations a call.
        if (kind === 'claim_rewards') {
          if (funds.length > 0) fail('NonPayable')
          if (detail.operator !== null && !payouts.has(detail.operator)) fail('PayoutNotSet')
          const owner: string = detail.operator ?? sender
          const credit = rewards.get(owner)
          if (!credit || credit.size === 0) fail('NoRewards')
          const to = payouts.get(owner) ?? (nodes.has(owner) ? fail('PayoutNotSet') : owner)
          const entries = [...credit!.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
          const paid = entries.slice(0, 32)
          for (const [denom, amount] of paid) {
            credit!.delete(denom)
            creditBalance(to!, denom, amount)
          }
          events.push({ height, action: 'claim_node_rewards', owner, to, amount: paid.map(([denom, amount]) => `${amount}${denom}`).join(','), more: String(entries.length > 32) })
          return
        }
        // Errata E-79: `register` refuses an address that has set a payout, whatever it holds (`AddressRetired`), and `op_nonce` starts at this height. Simplified: no
        // invitations, no minimum beyond a bond in rune, no relayer's link, no churn: a registered node is active.
        if (kind === 'register') {
          if (funds.length !== 1 || funds[0].denom !== 'rune') fail('InsufficientBond')
          if (nodes.has(sender)) fail('AlreadyRegistered')
          if (payouts.has(sender)) fail('AddressRetired')
          const attestVk = fromHex32(detail.attest_vk)
          const digest = nodeRegisterDigest(deployment, sender, attestVk, fromHex(detail.operator_vk))
          if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(detail.pop_attest), attestVk)) fail('InvalidAttestationKey')
          if (!slhVerify(SLH_DSA_SHA2_192S, digest, fromBase64(detail.pop_operator), fromHex(detail.operator_vk))) fail('InvalidAttestationKey')
          nodes.set(sender, { operator: sender, relayers: detail.relayers, endpoint: detail.endpoint, attestVk, operatorVk: detail.operator_vk, active: true, standby: false,
            lastHeartbeat: 0, opNonce: height, registeredHeight: height, bond: BigInt(funds[0].amount) })
          return
        }
        // The cold-signed operations that keep the operator's address as sender. `claim` pays main bond to the payout if set, else to the chain address (it is cold-signed, so no
        // refusal), and the final claim of a voluntary exit removes the keys and the record, never the payout. Simplified: no released bond, no delegators, no removed status.
        if (kind === 'unbond') {
          if (funds.length > 0) fail('NonPayable')
          const record = operatorOp(sender, 'unbond', new Uint8Array(0), detail.op)
          if (record.claimableHeight !== undefined) fail('InvalidNodeState')
          record.claimableHeight = height + unbondingBlocks
          record.active = false
          record.standby = false
          events.push({ height, action: 'unbond_node', operator: sender, claimable_height: record.claimableHeight })
          return
        }
        if (kind === 'claim') {
          if (funds.length > 0) fail('NonPayable')
          const record = operatorOp(sender, 'claim', new Uint8Array(0), detail.op)
          if (record.claimableHeight === undefined) fail('InvalidNodeState')
          if (height < record.claimableHeight!) fail('StillUnbonding')
          const to = payouts.get(sender) ?? sender
          if (refusing.has(to)) fail('PaymentRefused')
          const amount = record.bond ?? 100n
          nodes.delete(sender)
          creditBalance(to, 'rune', amount)
          events.push({ height, action: 'claim_node_bond', operator: sender, amount: amount.toString(), to })
          return
        }
        const node = nodeOfSender(sender) ?? fail('NotActiveNode')
        if (kind === 'heartbeat') {
          if (detail.auth.signed_height <= node!.lastHeartbeat) fail('InvalidSignature')
          if (!nodeAuthOk(node!, detail.auth, heartbeatDigest(deployment, node!.operator, detail.auth.signed_height))) fail('InvalidSignature')
          node!.lastHeartbeat = detail.auth.signed_height
          node!.lastActiveHeight = height
          events.push({ height, action: 'hops_heartbeat', node: node!.operator })
          return
        }
        if (kind === 'alarm_vote') {
          if (!node!.active) fail('NotActiveNode')
          if (!nodeAuthOk(node!, detail.auth, alarmDigest(deployment, node!.operator, detail.on, detail.auth.signed_height))) fail('InvalidSignature')
          alarmVotes.set(node!.operator, { on: detail.on, height })
          const active = activeNodes()
          const on = active.filter(entry => alarmVotes.get(entry.operator)?.on && alarmVotes.get(entry.operator)!.height >= height - 60).length
          if (active.length >= 3 && on * 3 >= active.length * 2) alarmUntil = height + 60
          events.push({ height, action: 'hops_alarm_vote', node: node!.operator, on: detail.on })
          return
        }
        if (kind === 'attest_root') {
          const digest = attestRootDigest(deployment, node!.operator, detail.issue_height, detail.count, fromHex32(detail.root))
          if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(detail.signature), node!.attestVk)) fail('InvalidSignature')
          attestRoots.set(`${node!.operator}#${detail.root}`, { count: detail.count, expires: detail.issue_height + 600, keyGen: keyGenOf(node!.operator) })
          return
        }
        if (kind === 'update') {
          // The operator's OperatorAuth (row 3 over the update's op_payload) when the node has a real operator key; the new hot
          // key's proof of possession over the registration digest with the current operator key.
          if (sender !== node!.operator) fail('Unauthorized')
          if ((detail.attest_vk === null) !== (detail.pop_attest === null)) fail('InvalidAttestationKey')
          if (!/^0+$/.test(node!.operatorVk)) {
            const payload = updatePayload({ ...(detail.attest_vk !== null ? { attestVk: fromHex32(detail.attest_vk), popAttest: fromBase64(detail.pop_attest) } : {}),
              ...(detail.endpoint !== null ? { endpoint: detail.endpoint } : {}) })
            operatorOp(node!.operator, 'update', payload, detail.op)
          }
          // Errata E-79 (7): `update` refuses outside Active, so nothing rotates a key after an unbond.
          if (node!.claimableHeight !== undefined) fail('InvalidNodeState')
          if (detail.attest_vk !== null) {
            const next = fromHex32(detail.attest_vk)
            if (!slhVerify(SLH_DSA_SHA2_128S, nodeRegisterDigest(deployment, node!.operator, next, fromHex(node!.operatorVk)), fromBase64(detail.pop_attest), next)) fail('InvalidAttestationKey')
            // E-30: another attest_vk starts a new generation; every root of the old one is dead.
            if (!equalBytes(next, node!.attestVk)) {
              node!.attestVk = next
              attestKeyGen.set(node!.operator, keyGenOf(node!.operator) + 1)
              events.push({ height, action: 'update_node', attest_key_gen: keyGenOf(node!.operator) })
            }
          }
          if (detail.endpoint !== null) node!.endpoint = detail.endpoint
          return
        }
        if (kind === 'churn') {
          if (height < lastChurn + churnInterval) fail('ChurnNotDue')
          lastChurn = height
          events.push({ height, action: 'hops_churn' })
          return
        }
        if (kind === 'mimir_vote') {
          // Simplified: the operator's vote counts without its cold-key OperatorAuth (WP-C checks it).
          if (sender !== node!.operator || !node!.active) fail('NotActiveNode')
          // Errata E-89: release B has no delay keys (its `MimirKey` refuses them); every key takes only its own values (`MimirKey::valid`).
          if (isMimirDelayKey(detail.key) && !e89) fail('UnknownMimirKey')
          if (detail.value !== null && !mimirValueValid(detail.key, detail.value)) fail('InvalidMimirValue')
          const votes = mimirVotes.get(detail.key) ?? new Map<string, number>()
          if (detail.value === null) votes.delete(node!.operator)
          else votes.set(node!.operator, detail.value)
          mimirVotes.set(detail.key, votes)
          const active = activeNodes()
          for (const value of new Set(votes.values())) {
            const count = active.filter(entry => votes.get(entry.operator) === value).length
            // Errata E-43: two thirds of the active nodes and at least 3 supporters (so with exactly 3 active nodes, all 3).
            if (count >= 3 && count * 3 >= active.length * 2) setMimirValue(detail.key, value)
          }
          return
        }
        fail('UnknownNodeMessage')
        return
      }
      case 'admit_deposits': {
        if (!depositStatus().open) fail('AdmissionPaused')
        // E-52: one queue when `kind` names it, else both (the parity rule is the proxy's; here the oldest due entries).
        const due = pending.filter(entry => height >= releaseOf(entry) && (!body.kind || body.kind === entry.kind)).slice(0, Math.min(body.limit, 20))
        if (due.length === 0) fail('NothingToAdmit')
        for (const entry of due) {
          pending.splice(pending.indexOf(entry), 1)
          insert(fromHex32(entry.cm), entry.kind === 'deposit' ? { deposit: { denom: entry.coin.denom, amount: entry.coin.amount } }
            : { return: { denom: entry.coin.denom, amount: entry.coin.amount, account: entry.source } })
          liability += BigInt(entry.coin.amount)
        }
        events.push({ height, action: 'hops_admit', count: due.length })
        return
      }
      case 'admit_own_return': {
        // Errata E-90 (hops-proxy admission.rs `admit_own_return`): anyone, nonpayable; the entry's note goes in at once as an own-funds
        // return (no pause, cap, incident wait or Alarm), the liability up, the entry gone. Release B has no such message.
        if (!admitOwnReturnOn) fail('Error parsing into type hops_proxy::msg::ExecuteMsg: unknown variant `admit_own_return`')
        if (funds.length > 0) fail('NonPayable')
        if (bunkerP) fail('ReturnsOffInBunkerP')
        const index = pending.findIndex(entry => entry.id === body.id)
        if (index < 0) fail('PendingDepositNotFound')
        const entry = pending[index]
        if (entry.kind !== 'return') fail('NotPendingReturn')
        if (!ownFundsFastPath) fail('OwnFundsPathClosed')
        const checked = checkAttestation(body.attestation, (node, exp) => ownReturnAdmitLeaf(deployment, { node, account: entry.source, pendingId: entry.id,
          inner: fromHex32(entry.inner), denom: entry.coin.denom, amount: BigInt(entry.coin.amount), expiryHeight: exp }))
        pending.splice(index, 1)
        insert(fromHex32(entry.cm), { return: { denom: entry.coin.denom, amount: entry.coin.amount, account: entry.source } })
        liability += BigInt(entry.coin.amount)
        events.push({ height, action: 'admit_own_return', pending_id: entry.id, node: checked.attestation!.node, account: entry.source, own_funds: true, class: 'own' })
        return
      }
      case 'reject_pending_deposit': {
        const node = nodeOfSender(sender) ?? fail('NotActiveNode')
        if (!nodeAuthOk(node!, body.auth, rejectDigest(deployment, node!.operator, body.id, body.reason, body.auth.signed_height))) fail('InvalidSignature')
        const index = pending.findIndex(entry => entry.id === body.id)
        if (index < 0) fail('ItemNotFound')
        const [entry] = pending.splice(index, 1)
        move(proxy, entry.source, entry.coin.denom, BigInt(entry.coin.amount))
        events.push({ height, action: 'hops_reject', id: body.id })
        return
      }
      case 'submit_batch': {
        // §10 with E-20a: the aggregation verifier's receipt for this batch's digest, then every action as a single one. As hops-proxy's batch.rs (errata E-75 (14)): the batch's own
        // expiry and an action that cannot be built (a recipient `private::recipient` refuses) refuse the whole; what `validate` refuses of an action only skips it.
        if (!isNode(sender)) fail('NotActiveNode')
        if (body.expiry_height < height || body.expiry_height > height + maxExpiryDelta) fail('Expired')
        const actions = (body.actions as Array<Record<string, Record<string, unknown>>>).map(action => {
          const [variant] = Object.keys(action)
          return { variant, canonical: action, body: action[variant] } as ParsedExecuteMsg
        })
        if (actions.some(action => action.body.recipient === proxy)) fail('BatchInvalid')
        const inner = actions.map(action => {
          const statement = zkStatementOf(action, chainContext())!
          return { vkId: vkId(statement.stmtId, PROFILE_P128J3), piDigest: statement.piDigest }
        })
        // E-27: the aggregation verifier in force at the batch's expiry, or AggregationOff; E-19a: its bound key (3) enters the
        // digest and the receipt id.
        const agg = aggFor(body.expiry_height) ?? fail('AggregationOff')
        consumeReceipt(agg!.address, aggReceiptId(agg!.agg_vk_id, batchDigest(deployment, agg!.agg_vk_id, body.expiry_height, inner), proxy))
        const skipped: string[] = []
        actions.forEach((action, position) => {
          const undo = checkpoint()
          try {
            execute(sender, action, [], true)
          } catch (error) {
            if (!(error instanceof MockContractError)) throw error
            undo()
            skipped.push(`${position}:${error.code}`)
          }
        })
        events.push({ height, action: 'hops_batch', size: actions.length, skipped: skipped.join(',') })
        return
      }
      default:
        fail('UnsupportedInMock')
    }
  }

  const createAccount = (sender: string, params: Record<string, any>, funds: Array<{ denom: string; amount: string }>, fund?: { account: string; nullifiers: string[] }) => {
    // (the record below carries `funding_nonce: 0`, E-51)
    if (funds.length !== 1 || funds[0].denom !== 'rune' || funds[0].amount !== '1000000') fail('AccountCreationFee')
    const salt = accountSaltOf(deployment.deploymentId, params)
    const address = instantiate2Address(fromHex(accountCodeChecksum), proxy, salt, 'thor')
    if (fund && fund.account !== address) fail('AccountAddressMismatch')
    if (accounts.has(address)) fail('AccountExists')
    // Errata E-75 (finding 01, row 26): the safe key's proof of possession over the derived address and the salt; E-77 (2), row 26f: in a `fund` over its nullifiers too.
    const digest = fund ? accountCreateFundDigest(deployment, address, salt, fund.nullifiers.map(fromHex32)) : accountCreateDigest(deployment, address, salt)
    if (typeof params.pop_safe !== 'string' || !slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(params.pop_safe), fromHex32(params.safe_vk))) fail('InvalidSignature')
    move(sender, proxy, 'rune', 1_000_000n)
    accounts.set(address, {
      full_vk: params.full_vk, safe_vk: params.safe_vk, slot_root: params.slot_root, slot_count: params.slot_count, slot_generation: 0, slots_used: 0,
      dest_commit: params.dest_commit, nonce: 0, loosen_delay: params.loosen_delay, created: height, funding_nonce: 0,
    })
    events.push({ height, action: 'hops_account', address })
    return address
  }

  let txCounter = 0
  const targetOf = (contract: string) => (contract === proxy ? 'proxy' as const : STARK_VERIFIERS.includes(contract) ? 'verifier' as const
    : AGG_VERIFIERS.includes(contract) ? 'agg_verifier' as const : contract === timelock ? 'timelock' as const : undefined)
  const runTx = (sender: string, messages: TxMessage[], funds: Array<{ denom: string; amount: string }> = []) => {
    height++
    const hash = sha256(Buffer.from(`tx-${++txCounter}-${height}`)).reduce((out, byte) => out + byte.toString(16).padStart(2, '0'), '').toUpperCase()
    if (halted) {
      // KI-9: in the block, failed before any contract ran (THORNode's WasmMgr refuses the call).
      txs.push({ hash, height, code: 4, messages: resolveTx(messages, proxy).resolved.map(entry => ({ sender, contract: entry.contract, msg: entry.msg })) })
      throw new MockHaltedError()
    }
    const snapshot = { balances: new Map([...balances].map(([key, map]) => [key, new Map(map)])), receipts: new Map(receipts), registry: registryCheckpoint() }
    const { resolved, fundsAt } = resolveTx(messages, proxy)
    for (const entry of resolved) schemaViolations.push(...(options.schemaCheck?.execute(entry.msg, targetOf(entry.contract) ?? 'proxy') ?? []))
    const recorded = resolved.map(entry => ({ sender, contract: entry.contract, msg: entry.msg }))
    try {
      resolved.forEach((entry, index) => {
        const attached = index === fundsAt ? funds : []
        const evict = entry.contract === proxy ? evictOf(entry.msg) : undefined
        if (evict) evictIdle(sender, evict.operator, attached)
        else if (entry.contract === proxy) execute(sender, parseExecuteMsg(entry.msg), attached)
        else if (STARK_VERIFIERS.includes(entry.contract) || AGG_VERIFIERS.includes(entry.contract)) executeVerifier(entry.contract, entry.msg, attached)
        else fail('NoSuchContract')
      })
      txs.push({ hash, height, code: 0, messages: recorded })
      return { txHash: hash, height, code: 0 }
    } catch (error) {
      // A failed transaction changes nothing (its receipts included) but is in the block (the scanner skips it).
      balances.clear()
      for (const [key, map] of snapshot.balances) balances.set(key, map)
      receipts.clear()
      for (const [key, expiry] of snapshot.receipts) receipts.set(key, expiry)
      snapshot.registry()
      txs.push({ hash, height, code: 5, messages: recorded })
      throw error
    }
  }

  /** What a dry run may change, and how to put it back: as a simulation, it leaves nothing behind. */
  const checkpoint = () => {
    const collections: Array<Map<unknown, unknown> | Set<unknown>> = [receipts, inners, commitments, nullifiers, exitLocks, exitAuth, rescuePins, standingOrders, balances, depositors,
      accounts, slows, slowCancelled, lineageOk, attestRoots, rootsPerBlock, challengesPerDay, strikes, queueLast, pendingRekeys, watchVerifiers, solvencyAlarms]
    const copies = collections.map(collection => structuredClone(collection))
    const lists: unknown[][] = [queue, pending]
    const listCopies = lists.map(list => structuredClone(list))
    const logs: unknown[][] = [leaves, notes, roots, events]
    const lengths = logs.map(list => list.length)
    const values = { liability, nextQueueId, nextPendingId, nullifierSequence, depositWindow: { ...depositWindow } }
    const registry = registryCheckpoint()
    return () => {
      registry()
      collections.forEach((collection, index) => {
        collection.clear()
        if (collection instanceof Map) for (const [key, value] of copies[index] as Map<unknown, unknown>) collection.set(key, value)
        else for (const value of copies[index] as Set<unknown>) collection.add(value)
      })
      lists.forEach((list, index) => list.splice(0, list.length, ...listCopies[index]))
      logs.forEach((list, index) => { list.length = lengths[index] })
      ;({ liability, nextQueueId, nextPendingId, nullifierSequence, depositWindow } = values)
    }
  }
  const submitterFor = (address: string): HopsSubmitter & { sent: Array<TxMessage[]> } => {
    const sent: Array<TxMessage[]> = []
    return {
      address,
      sent,
      async submit(messages, opts = {}) {
        sent.push(messages)
        // KI-9: the node's submitter dry-runs first; while contract calls are halted the dry run refuses it and nothing is broadcast.
        if (halted) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, MOCK_HALT_LOG)
        try {
          return runTx(address, messages, opts.funds ?? [])
        } catch (error) {
          throw new SubmissionFailedError(5, undefined, error instanceof MockContractError ? `failed to execute message; ${error.code}` : 'failed')
        }
      },
      async simulate(messages, opts = {}) {
        // The node's dry run (errata E-67, E-75: the transaction whole, each proof's verify included): every message in order at the current height
        // (a simulation runs on the last committed state), so a later message sees what an earlier one did; then all of it rolled back, nothing recorded.
        const { resolved, fundsAt } = resolveTx(messages, proxy)
        for (const entry of resolved) schemaViolations.push(...(options.schemaCheck?.execute(entry.msg, targetOf(entry.contract) ?? 'proxy') ?? []))
        if (halted) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, MOCK_HALT_LOG)
        const undo = checkpoint()
        dryRun = true
        try {
          resolved.forEach((entry, index) => {
            const attached = index === fundsAt ? opts.funds ?? [] : []
            if (entry.contract === proxy) execute(address, parseExecuteMsg(entry.msg), attached)
            else if (STARK_VERIFIERS.includes(entry.contract) || AGG_VERIFIERS.includes(entry.contract)) executeVerifier(entry.contract, entry.msg, attached)
            else fail('NoSuchContract')
          })
        } catch (error) {
          throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, error instanceof MockContractError ? `failed to execute message; ${error.code}` : 'failed')
        } finally {
          dryRun = false
          undo()
        }
      },
    }
  }

  // ------------------------------------------------------------------------------------------------- queries (freeze 3 shapes)
  // Every answer is complete in WP-C's freeze 3 shapes (protocol/freeze3.test.ts checks each against the schemas), and goes
  // through JSON as on the wire. The node reads them with its production reader (createHopsChainReader).
  const coinOf = (denom: string, amount: bigint | string) => ({ denom, amount: amount.toString() })
  const LANES = { epoch_burst_bps: 1_000, instant_cap_bps: 500, instant_max_bps: 100, instant_rate_bps: 50, queue_cap_bps: 1_000, queue_delay_blocks: queueDelay,
    queue_rate_bps: 200, watch_bps: 100 }
  const LANE_FLOORS_BPS = { epoch_burst_bps: 1, instant_cap_bps: 1, instant_max_bps: 1, instant_rate_bps: 50, queue_cap_bps: 100, queue_delay_blocks: 20,
    queue_rate_bps: 100, watch_bps: 0 }
  const SET_DIGEST = '9c4f08dcd4a2bb3fa71bd5fd83f22a9e080f26feb84b13db755dcf3263763d45'
  /** E-27: the second STARK verifier's set, and the aggregation verifiers' inner-key sets (read from `vk_set`, never pinned by the node). */
  const SET_DIGEST2 = toHex(sha256(Buffer.from('mock-stark-set-2')))
  const AGG_SET_DIGEST = toHex(sha256(Buffer.from('mock-agg-set-1')))
  const AGG_SET_DIGEST2 = toHex(sha256(Buffer.from('mock-agg-set-2')))
  /** Errata E-15 (freeze 3 v1.3): FAST2 second proofs at 0x0204. */
  const SECOND_VK_IDS = [258, 516, 770]
  const configAnswer = () => ({
    account_code_checksum: accountCodeChecksum, account_code_id: 2, account_creation_fee: coinOf('rune', 1_000_000n), admission_delay_blocks: admissionDelay,
    agg_verifier: appliedAgg(), call_relayer_fee_caps: [coinOf('rune', 2_000_000n)], chain_id_at_instantiation: chainId, challenge: { bond: coinOf('rune', 10_000_000_000n) },
    constants: {
      alarm_blocks: 60, alarm_queue_cap: 120, delta_c: deltaC, holdback_window: 60, lane_floors_bps: LANE_FLOORS_BPS, max_agent_expiry: 432_000,
      max_attestation_validity: 600, max_batch: 64, max_delegation_expiry: 5_256_000, max_exit_ancestry: 32, max_exit_notes: 32, max_lock: 64,
      max_order_expiry: 5_256_000, max_rate_sum_bps_per_day: 1_200, max_return_slots: 4, n_forced: nForced, node_challenges_per_day: 5,
      param_lower_notice: 200, param_raise_notice: 30, queue_delay_bounds: [20, 21_600], second_vk_ids: SECOND_VK_IDS,
      slow_class_blocks: [0, 1, 2, 3].map(slowClass => slowBlocks[slowClass]), u_notice: 200,
    },
    deployment_id: toHex(deployment.deploymentId), fee_collector: 'thor1feecollector000000000000000000000000000', fee_discounts: [], fee_policy_version: 0,
    incident_delay_blocks: 1_200, l1_profile: PROFILE_P128J3, lanes: LANES, max_accounts_per_block: 10, max_expiry_delta: maxExpiryDelta, own_funds_fast_path: ownFundsFastPath,
    return_delay_blocks: returnDelay, account_funding: accountFunding,
    pending_account_creation_fee_update: null, pending_agg_verifier: null, pending_lane_update: null, pending_protocol_fee_update: null, previous_verifier: null,
    protocol: 'HOPS Strict v1', protocol_fee_bps: 15, refused_recipients: refusedRecipients, root_history_size: ROOT_HISTORY, tree_depth: 26,
    verifier: { set_digest: SET_DIGEST, verifier },
    verifier_switch: verifierSwitch ? { activation_height: verifierSwitch.activationHeight, agg_verifier: switchAgg(), set_digest: SET_DIGEST2, verifier: verifier2 } : null,
    withdraw_fee_bps: 0,
  })
  const depositStatus = () => ({
    deposit_cap: mimir.get('deposit_cap') ?? 0, deposits_in_window: depositsInWindow(), emergency_exit_open: emergencyExitOpen, guardian_paused_until: null,
    mimir_paused: (mimir.get('pause_deposits') ?? 0) === 1, open: !alarmActive() && !bunkerP && !emergencyExitOpen && (mimir.get('pause_deposits') ?? 0) === 0,
    strict_screening: (mimir.get('strict_screening') ?? 0) === 1, window_blocks: 600,
    ...(e132 ? solvencyAlarmList() : {}),
  })
  const modeAnswer = () => ({
    alarm_active: alarmActive(), deposit_status: depositStatus(), emergency_exit_open: emergencyExitOpen,
    mode: { aggregation_off: aggregation || verifierSwitch?.carriesAgg ? null : { cause: 'no aggregation verifier', height: 1 }, alarm: alarmUntil > height ? [{ source: 2, until: alarmUntil }] : [], bunker_k: bunkerK ? { cause: 'test', height: bunkerKEntry } : null,
      bunker_p: bunkerP ? { cause: 'test', height } : null, guardian_armed: false, node_alarm_activations: 0 },
    new_accounts_paused: newAccountsPaused(), node_alarm: { active_nodes: activeNodes().length, round: 0, votes_on: 0 },
    ...(e132 ? solvencyAlarmList() : {}),
  })
  const nodeAnswer = (node: MockNode) => ({
    active: node.active, active_since: node.active ? node.activeSince ?? 1 : null, attest_vk: toHex(node.attestVk), bond: coinOf('rune', node.bond ?? 100n), endpoint: node.endpoint,
    last_active_height: node.lastActiveHeight ?? node.lastHeartbeat, operator: node.operator, operator_vk: node.operatorVk, ready: true, registered_height: node.registeredHeight,
    relayers: node.relayers.map(address => ({ address, linked: true })), released_bond: null, standby: node.standby,
    status: node.claimableHeight !== undefined ? { unbonding: { claimable_height: node.claimableHeight } } : { active: {} },
  })
  const accountAnswer = (address: string, account: AccountEntry) => ({
    account: { bunker_opt_out: false, created: account.created, dest_commit: account.dest_commit, full_vk: account.full_vk, loosen_delay: account.loosen_delay,
      next_delegation_id: 0, next_pending_id: 0, nonce: account.nonce, owner_policy: null, safe_vk: account.safe_vk, slot_count: account.slot_count, funding_nonce: account.funding_nonce,
      slot_generation: account.slot_generation, slot_root: account.slot_root, slots_used: account.slots_used, sweep_request: null },
    address,
  })
  const nullifierAnswer = (nf: string, record: { height: number; kind: number; child: number | null; sequence: number }) => ({ nf, record: { ...record, nf2: null } })
  const queueAnswer = (item: QueueEntry) => ({
    amount: item.amount.toString(), audit_only: item.audit_only, created: item.created, denom: item.denom, eligible: item.eligible, fee: '0', id: item.id,
    last_epoch: 0, paid: item.paid.toString(), paid_in_epoch: '0', recipient: item.recipient, redirected_home: item.redirected_home ?? false, relayer: item.relayer ?? null, seq: item.seq,
    source: item.source, watch: item.watch ?? null,
    // E-24: omitted when false.
    ...(item.parked ? { parked: true } : {}),
  })
  // E-134: the verifier sits in its own map on chain (`SLOW_VERIFIERS`); no answer carries it.
  const slowAnswer = (nf: string, { verifier: _verifier, ...record }: SlowEntry) => ({ nf, request: { ...record, amount: record.amount.toString(), fee: '0' } })
  const pendingAnswer = (entry: PendingEntry) => ({
    amount: entry.coin, cm: entry.cm, deposit_height: entry.deposit_height, id: entry.id, inner: entry.inner, kind: entry.kind, node: entry.node,
    release_height: releaseOf(entry), source: entry.source, status: height >= releaseOf(entry) ? 'ready' : 'waiting', votes: [],
  })
  const laneAnswer = (denom: string) => ({
    denom, effective: { alarm_active: alarmActive() || coinAlarm(denom), epoch_burst: '0', instant_cap: '0', instant_max: instantMax.toString(), instant_rate: '0', queue_cap: '0',
      queue_rate: '0', watch: watchThreshold.toString() },
    liability: liability.toString(), queued_outflow: queue.filter(item => item.denom === denom).reduce((sum, item) => sum + item.amount - item.paid, 0n).toString(),
    state: { epoch: 0, epoch_used: '0', instant_last: height, instant_level: '0', legacy: null, queue_last: queueLast.get(denom) ?? 0, queue_level: '0' },
  })
  const denomConfig = (denom: string) => ({
    ceiling: '1000000000000000000', denom, enabled: true, min_deposit: minDeposit.toString(),
    floors: { epoch_burst: '1', instant_cap: '1', instant_max: '1', instant_rate: '1', queue_cap: '1', queue_rate: '1', watch: '0' },
  })
  const page = <T, K>(items: T[], keyOf: (item: T) => K, startAfter: K | null | undefined, limit: number | null | undefined, max: number): T[] =>
    items.filter(item => startAfter === null || startAfter === undefined || keyOf(item) > startAfter).slice(0, Math.min(limit ?? max, max))
  const unknownQuery = (name: string): never => {
    throw new Error(`Error parsing into type hops_proxy::msg::QueryMsg: unknown variant \`${name}\``)
  }
  const proxyAnswer = (message: Record<string, any>): unknown => {
    const [name] = Object.keys(message)
    const q = message[name] ?? {}
    switch (name) {
      case 'config': return configAnswer()
      case 'mode': return modeAnswer()
      case 'deposit_status': return depositStatus()
      case 'admission_config': {
        const incident = (mimir.get('incident_mode') ?? 0) === 1
        const waits = delays()
        const deposits = pending.filter(entry => entry.kind === 'deposit')
        const returns = pending.filter(entry => entry.kind === 'return')
        return { active_nodes: activeNodes().length, admission_delay_blocks: admissionDelay, admission_paused: !depositStatus().open,
          effective_delay_blocks: waits.deposit, incident_delay_blocks: MOCK_INCIDENT_DELAY, incident_guardian_until: null, incident_mimir: incident, incident_mode: incident,
          max_admission_delay_blocks: 14_400, max_admissions_per_call: 20, max_incident_delay_blocks: 43_200, max_reject_reason_bytes: 256,
          min_incident_delay_blocks: 600, next_release_height: deposits.length ? Math.min(...deposits.map(releaseOf)) : null,
          own_funds_fast_path: ownFundsFastPath, own_funds_fast_path_open: ownFundsFastPath && !emergencyExitOpen, pending_count: pending.length, pending_update: null,
          reject_threshold: Math.max(2, Math.ceil(activeNodes().length / 3)), update_notice_blocks: 200,
          // E-52: the second window and queue, E-51: the funding rule.
          return_delay_blocks: returnDelay, effective_return_delay_blocks: waits.returns,
          effective_unattested_delay_blocks: waits.unattested, account_funding: accountFunding,
          pending_deposits: deposits.length, pending_returns: returns.length, next_return_release_height: returns.length ? Math.min(...returns.map(releaseOf)) : null,
          strict_screening: strictScreening(), max_return_delay_blocks: 14_400,
          // Errata E-89: the nodes' values in force (null: they follow the DAO's window); release B has no such field.
          ...(e89 ? { node_deposit_delay_blocks: mimir.get('deposit_delay') ?? null, node_return_delay_blocks: mimir.get('return_delay') ?? null } : {}) }
      }
      case 'churn_status': return { active_nodes: activeNodes().length, due: height >= lastChurn + churnInterval, last_churn_height: lastChurn,
        max_active_nodes: 100, max_churn_interval_blocks: 100_800, max_ready_window_blocks: 14_400, max_rotation_exits: 3, max_standby_scan: 50,
        min_churn_interval_blocks: 60, min_ready_window_blocks: 60, min_target_active: 1, next_churn_height: lastChurn + churnInterval,
        params: { churn_interval_blocks: churnInterval, ready_window_blocks: 600, target_active: 10 }, pending_update: null,
        standby_nodes: [...nodes.values()].filter(node => !node.active).length, update_notice_blocks: 200 }
      case 'node_mimir': return { deposit_window_blocks: 600, max_deposit_cap: 10_000, min_nodes: 3,
        values: [...['pause_deposits', 'strict_screening', 'deposit_cap', 'pause_registrations', 'incident_mode'].map(key => ({ key, value: mimir.get(key) ?? 0 })),
          // Errata E-89: a delay key not in force reads as FOLLOW_DAO (0 is a wait of 0 blocks in force).
          ...(e89 ? MIMIR_DELAY_KEYS.map(key => ({ key, value: mimir.get(key) ?? MIMIR_DELAY_FOLLOW_DAO })) : [])],
        ...(e89 ? { max_delay_blocks: MAX_MIMIR_DELAY_BLOCKS, follow_dao: MIMIR_DELAY_FOLLOW_DAO } : {}) }
      case 'node': {
        const node = nodes.get(q.address) ?? nodeOfSender(q.address)
        return node ? nodeAnswer(node) : null
      }
      case 'node_delegation_pool': return null
      case 'active_nodes': return { nodes: page(activeNodes().sort((a, b) => (a.operator < b.operator ? -1 : 1)), node => node.operator, q.start_after, q.limit, 30).map(nodeAnswer) }
      case 'node_keys': {
        const node = nodes.get(q.operator)
        return node ? { challenges_today: 0, keys: { attest_vk: toHex(node.attestVk), last_heartbeat: node.lastHeartbeat, op_nonce: node.opNonce, operator_vk: node.operatorVk },
          operator: q.operator, strikes: strikes.get(q.operator) ?? 0 } : null
      }
      case 'node_payout': return payouts.get(q.operator) ?? null
      case 'account': {
        const account = accounts.get(q.address)
        return account ? accountAnswer(q.address, account) : null
      }
      case 'standing_orders': return { orders: [...standingOrders.entries()].filter(([key]) => key.startsWith(`${q.account}#`))
        .map(([key, order]) => ({ order_id: Number(key.slice(key.indexOf('#') + 1)), min_amounts: [...order.minAmounts].map(([denom, amount]) => ({ denom, amount: amount.toString() })),
          max_returns: order.maxReturns, used: order.uses, expiry_height: order.expiry })).sort((left, right) => left.order_id - right.order_id) }
      // FU-N5: the account's pending changes; this mock holds re-keys of the safe key only (release B: none).
      case 'pending_changes': {
        const rekey = pendingRekeys.get(q.account)
        return { pending: rekey ? [{ id: rekey.id, ops: [{ set_full_key: { full_vk: rekey.fullVk } }], created: rekey.created, effective_height: rekey.effective }] : [] }
      }
      case 'inner_seen': return { seen: inners.has(q.inner) }
      case 'depositor_seen':
        // Not in freeze 3 (requested of WP-C, bunker/freeze/E-node.md); answered only when a test turns it on.
        return depositorSeenQuery ? { seen: depositors.has(q.address) } : unknownQuery(name)
      case 'nullifier': {
        const record = nullifiers.get(q.nf)
        return record ? nullifierAnswer(q.nf, record) : null
      }
      case 'is_known_root': return { known: knownRoot(q.root) }
      case 'exit_lock': return { locked_at: exitLocks.get(q.nf)?.height ?? null }
      case 'attest_root': {
        // E-30: a root of an older attestation-key generation reads as not registered.
        const root = attestRoots.get(`${q.node}#${q.root}`)
        return root && root.keyGen === keyGenOf(q.node) ? { count: root.count, expires: root.expires, registered: true } : { count: null, expires: null, registered: false }
      }
      case 'lane': return laneAnswer(q.denom)
      case 'quote_call_fees': return { policy_version: 0, protocol_fee_bps: 15, protocol_fees: [], relayer_fee_allowed: true, taxable_amounts: [] }
      case 'denoms': return { denoms: [
        // Errata E-84: the class sorts first (`*` before any letter), as the proxy's map lists it.
        ...(defaultClass ? [{ config: { ...denomConfig('*'), enabled: defaultClass.enabled ?? true, min_deposit: (defaultClass.minDeposit ?? minDeposit).toString() }, pending: null }] : []),
        { config: denomConfig('rune'), pending: null }] }
      case 'queued_denoms': {
        if (!queuedDenomsQuery) return unknownQuery(name)
        // QUEUED_OUTFLOW: every denomination the queue still owes a payout in (parked and audit-only items included), in name order.
        const owed = new Map<string, bigint>()
        for (const item of queue) if (item.amount > item.paid) owed.set(item.denom, (owed.get(item.denom) ?? 0n) + item.amount - item.paid)
        const rows = [...owed.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([denom, queued]) => ({ class: denom !== 'rune', denom,
          head_seq: queue.find(item => item.denom === denom)?.seq ?? nextQueueId, next_seq: nextQueueId, queued: queued.toString() }))
        return { denoms: page(rows, row => row.denom, q.start_after, q.limit, 100) }
      }
      case 'queue': return { denom: q.denom, head_seq: queue.find(item => item.denom === q.denom)?.seq ?? nextQueueId, next_seq: nextQueueId,
        // The proxy's `queue` ranges over QUEUE_ORDER, which a parked and an audit-only item left (`lanes::reply`, `expire_challenge`); `queue_item` still shows them.
        items: page(queue.filter(item => item.denom === q.denom && !item.parked && !item.audit_only), item => item.seq, q.start_after, q.limit, 100).map(queueAnswer) }
      case 'queue_item': {
        const item = queue.find(entry => entry.id === q.id)
        return item ? queueAnswer(item) : null
      }
      case 'slows': return { requests: page([...slows.entries()].sort(([a], [b]) => (a < b ? -1 : 1)), ([nf]) => nf, q.start_after, q.limit, 100).map(([nf, record]) => slowAnswer(nf, record)) }
      case 'pending_deposits': return { pending: page(pending, entry => entry.id, q.start_after, q.limit, 100).map(pendingAnswer) }
      case 'notes': return { notes: page(notes.map((note, index) => ({ index, note: { ...note, cm2: null } })), entry => entry.index, q.start_after, q.limit, 200) }
      case 'nullifiers': return { nullifiers: page([...nullifiers.entries()].map(([nf, record]) => nullifierAnswer(nf, record)), entry => entry.record.sequence, q.start_after, q.limit, 500) }
      case 'accounts': return { accounts: page([...accounts.entries()].sort(([a], [b]) => (a < b ? -1 : 1)), ([address]) => address, q.start_after, q.limit, 100).map(([address, account]) => accountAnswer(address, account)) }
      case 'headers': return { headers: page([...headers.entries()].sort(([a], [b]) => (a < b ? -1 : 1)), ([tau]) => tau, q.start_after, q.limit, 100).map(([tau, header]) => ({ tau, is_final: true, header })) }
      case 'roots': return { roots: page(roots.map((root, sequence) => ({ root, sequence })), entry => entry.sequence, q.start_after, q.limit, 100) }
      case 'deposit_leaf_digest': return { digest: tamperLeafDigests ? '00'.repeat(32) : toHex(depositLeaf(deployment, { node: q.node, depositor: q.depositor, denom: q.denom,
        amount: BigInt(q.amount), inner: fromHex32(q.inner), expiryHeight: q.expiry_height, degraded: q.degraded })) }
      case 'own_funds_leaf_digest':
        // E-108: release C takes `slots_used` and needs it; release B refuses it (cw_serde: unknown fields refused).
        if (!e108 && 'slots_used' in q) throw new Error('Error parsing into type hops_proxy::msg::QueryMsg: unknown field `slots_used`, expected one of `node`, `account`, `account_nonce`, `slots`, `expiry_height`')
        if (e108 && !('slots_used' in q)) throw new Error('Error parsing into type hops_proxy::msg::QueryMsg: missing field `slots_used`')
        if (tamperOwnLeafDigests) return { digest: 'ff'.repeat(32) }
        return { digest: toHex(ownFundsLeaf(deployment, { node: q.node, account: q.account, accountNonce: q.account_nonce, slotsUsed: e108 ? q.slots_used : null,
        slots: (q.slots as Array<{ k: number; inner: string; denom: string; amount: string }>).map(slot => ({ k: slot.k, inner: fromHex32(slot.inner), denom: slot.denom, amount: BigInt(slot.amount) })),
        expiryHeight: q.expiry_height })) }
      default: return unknownQuery(name)
    }
  }
  /** WP-C's mock verifier (`hops-mock-verifier`): FAST1 × {1, 2, 3, 0x11}, FAST2 × {1, 2, 3, 4}, SLOW1 × {1, 2, 3}. */
  const MOCK_VK_IDS = [0x0101, 0x0102, 0x0103, 0x0111, 0x0201, 0x0202, 0x0203, 0x0204, 0x0301, 0x0302, 0x0303]
  const vkEntry = (id: number) => ({ log_blowup: 3, log_rows: 12, num_public: [62, 71, 61][(id >> 8) - 1], num_queries: 40, profile_id: id & 0xff,
    query_pow_bits: 16, stmt_id: id >> 8, vk_digest: toHex(sha256(Buffer.from(`mock-vk-${id}`))), vk_id: id, width: 1 })
  const verifierAnswer = (contract: string, message: Record<string, any>): unknown => {
    // E-30: the verifiers refuse unknown fields in every query.
    const agg = AGG_VERIFIERS.includes(contract)
    const fields: Record<string, string[]> = { verify: agg ? ['agg_vk_id', 'batch_digest', 'proof'] : ['vk_id', 'public_inputs', 'proof'], vk_set: [], receipt: ['consumer', 'receipt_id'] }
    const [name] = Object.keys(message)
    if (Object.keys(message).length !== 1 || !fields[name] || !isRecord(message[name]) || Object.keys(message[name]).some(key => !fields[name].includes(key))) {
      throw new Error('Error parsing into type hops_mock_verifier::QueryMsg: unknown field')
    }
    if (message.receipt) return { expiry_height: receipts.get(`${contract}#${message.receipt.consumer}#${message.receipt.receipt_id}`) ?? null }
    if (agg && message.verify) {
      const envelope = parseEnvelope(fromBase64(message.verify.proof))
      return { valid: acceptAnyProof || (!!envelope && envelope.vkId === message.verify.agg_vk_id &&
        equalBytes(envelope.proofBytes, mockOuterProofBytes(contract === aggVerifier2 ? 2 : 1, fromHex32(message.verify.batch_digest)))) }
    }
    if (message.verify) return { valid: verifyProof(message.verify.vk_id, fromBase64(message.verify.public_inputs), fromBase64(message.verify.proof)) }
    if (message.vk_set) {
      // An aggregation verifier reports its inner keys (FAST1, FAST2 and SLOW1 at P-128J3-EF3), E-19b, E-27.
      if (agg) return { entries: [0x0101, 0x0201, 0x0301].map(vkEntry), set_digest: contract === aggVerifier2 ? AGG_SET_DIGEST2 : AGG_SET_DIGEST }
      return { entries: MOCK_VK_IDS.map(vkEntry), set_digest: contract === verifier2 ? SET_DIGEST2 : SET_DIGEST }
    }
    throw new Error('Error parsing into type hops_mock_verifier::QueryMsg: unknown variant')
  }
  /** Errata E-10, T02: the timelock's queries the node makes: `rescue_codes {}` (hops-timelock contract.rs `query_rescue_codes`). */
  const timelockAnswer = (message: Record<string, any>): unknown => {
    const [name] = Object.keys(message)
    if (Object.keys(message).length !== 1 || name !== 'rescue_codes' || !isRecord(message.rescue_codes) || Object.keys(message.rescue_codes).length !== 0) {
      throw new Error(`Error parsing into type hops_timelock::msg::QueryMsg: unknown variant \`${name}\``)
    }
    return {
      codes: [...rescueRegistry].sort(([a], [b]) => a - b).map(([codeId, record]) => ({ code_id: codeId, checksum: record.checksum, registered_height: record.registeredHeight })),
      emergency_activations: [],
    }
  }
  /** One smart query of the proxy, a verifier or the timelock, through JSON as on the wire. */
  const smartQuery = async (contract: string, message: Record<string, unknown>): Promise<unknown> => {
    const target = targetOf(contract)
    if (!target) throw new Error(`address ${contract}: no such contract`)
    schemaViolations.push(...(options.schemaCheck?.query(target, message) ?? []))
    const answer = JSON.parse(JSON.stringify(target === 'proxy' ? proxyAnswer(message) : target === 'timelock' ? timelockAnswer(message) : verifierAnswer(contract, message)))
    schemaViolations.push(...(options.schemaCheck?.answer(target, message, answer) ?? []))
    return answer
  }
  let queryObserver: ((contract: string, message: Record<string, unknown>, answer: unknown) => void) | undefined
  const observedQuery = async (contract: string, message: Record<string, unknown>): Promise<unknown> => {
    let answer: unknown
    try {
      answer = await smartQuery(contract, message)
    } catch (error) {
      queryObserver?.(contract, message, error)
      throw error
    }
    queryObserver?.(contract, message, answer)
    return answer
  }

  const chain: HopsChain = createHopsChainReader({
    proxy,
    query: observedQuery,
    height: async () => height,
    balancesAt: async address => new Map(balanceOf(address)),
    queryAt: (contract, message) => observedQuery(contract, message),
    proxyCode: async () => {
      if (!proxyCode) throw new Error('This reader cannot read the proxy\'s code')
      return { ...proxyCode, ...(proxyAdmin ? { admin: proxyAdmin } : {}) }
    },
  })

  const txSource: ChainTxSource = {
    latestHeight: async () => height,
    txs: async (at, contracts) => txs.filter(tx => tx.height === at && tx.messages.some(message => contracts.includes(message.contract)))
      .map(tx => ({ ...tx, messages: tx.messages.filter(message => contracts.includes(message.contract)) })),
  }

  return {
    deployment,
    chain,
    txSource,
    submitterFor,
    /** Executes as `sender` (a user's own transaction: deposits, vetoes, anything); throws MockContractError. */
    execute: (sender: string, messages: TxMessage[], funds: Array<{ denom: string; amount: string }> = []) => runTx(sender, messages, funds),
    advance(blocks: number) { height += blocks },
    /** KI-9: THORChain halts contract calls (mimir HALTWASMGLOBAL) or lifts the halt. */
    setHalted(value: boolean) { halted = value },
    get height() { return height },
    fund(address: string, denom: string, amount: bigint) { balanceOf(address).set(denom, (balanceOf(address).get(denom) ?? 0n) + amount) },
    /**
     * Tests (REVIEW-node M1): `count` deposits of `source` queued as an attested deposit leaves them (the coins move to the proxy, each
     * waits its window), without a node's attestation each: a long admission queue at once. Returns their ids.
     */
    queueDeposits(source: string, denom: string, amount: bigint, count: number): number[] {
      const ids: number[] = []
      for (let index = 0; index < count; index++) {
        const inner = toHex(sha256(Buffer.from(`queued-deposit:${nextPendingId}:${source}`)))
        move(source, proxy, denom, amount)
        const coin = { denom, amount: amount.toString() }
        pending.push({ id: nextPendingId, kind: 'deposit', inner, cm: toHex(commitmentOfCoin(fromHex32(inner), denom, amount)), coin, source,
          node: null, deposit_height: height, class: 'deposit' })
        ids.push(nextPendingId++)
      }
      return ids
    },
    balance: (address: string, denom: string) => balanceOf(address).get(denom) ?? 0n,
    /** The denominations `address` holds a balance of (a test's accounting of every coin on an account). */
    denomsHeld: (address: string) => [...balanceOf(address)].filter(([, amount]) => amount > 0n).map(([denom]) => denom).sort(),
    /** Errata E-10: a migration of the proxy to other code (the rescue build's checksum makes the mock refuse what that build refuses); null: no answer. */
    setProxyCode(code: { codeId: number; checksum: string } | null) { proxyCode = code },
    /** Errata E-10, T02: the timelock's `RegisterRescueCode` executes (the DAO registers the proxy's rescue build for the rescue lane). */
    registerRescueCode(codeId: number, checksum: string) { rescueRegistry.set(codeId, { checksum: checksum.toLowerCase(), registeredHeight: height }) },
    /** Errata E-10, T02: the proxy's wasm admin (an admin change through the timelock); null: none. */
    setProxyAdmin(admin: string | null) { proxyAdmin = admin },
    /** Errata E-84: the default class `*` as the DAO sets it, or none. */
    setDefaultClass(update: { enabled?: boolean; minDeposit?: bigint } | undefined) { defaultClass = update },
    setQueuedDenomsQuery(value: boolean) { queuedDenomsQuery = value },
    /** Errata E-108: a migration to (or back from) a build whose own-funds leaf binds `slots_used`. */
    setE108(value: boolean) { e108 = value },
    addNode(node: Omit<MockNode, 'lastHeartbeat' | 'opNonce' | 'registeredHeight'> & { lastHeartbeat?: number }) {
      nodes.set(node.operator, { lastHeartbeat: 0, opNonce: height, registeredHeight: height, ...node })
    },
    /** Errata E-79: a reward credit (the fee share and stipend the mock does not earn), and what is still credited. */
    creditRewards(owner: string, denom: string, amount: bigint) {
      const coins = rewards.get(owner) ?? new Map<string, bigint>()
      coins.set(denom, (coins.get(denom) ?? 0n) + amount)
      rewards.set(owner, coins)
    },
    rewardCredit: (owner: string, denom: string) => rewards.get(owner)?.get(denom) ?? 0n,
    /** A value as if the nodes had voted it in; for `deposit_delay` / `return_delay` `MIMIR_DELAY_FOLLOW_DAO` takes the key out of force (E-89). */
    setMimir(key: string, value: number) { setMimirValue(key, value) },
    /** Pass 14: the admission levers as the DAO sets them (`schedule_admission_delay_update` applied, or `tighten_admission`). */
    setAdmission(update: { admissionDelay?: number; returnDelay?: number; accountFunding?: AccountFunding; ownFundsFastPath?: boolean }) {
      if (update.admissionDelay !== undefined) admissionDelay = update.admissionDelay
      if (update.returnDelay !== undefined) returnDelay = update.returnDelay
      if (update.accountFunding !== undefined) accountFunding = update.accountFunding
      if (update.ownFundsFastPath !== undefined) ownFundsFastPath = update.ownFundsFastPath
    },
    setMode(update: { bunkerP?: boolean; bunkerK?: boolean; emergencyExitOpen?: boolean; alarmUntil?: number }) {
      if (update.bunkerP !== undefined) bunkerP = update.bunkerP
      if (update.bunkerK !== undefined) {
        if (update.bunkerK && !bunkerK) bunkerKEntry = height
        bunkerK = update.bunkerK
      }
      if (update.emergencyExitOpen !== undefined) emergencyExitOpen = update.emergencyExitOpen
      if (update.alarmUntil !== undefined) alarmUntil = update.alarmUntil
    },
    /**
     * Errata E-132: a coin's own solvency Alarm as `check_solvency` of a short coin records it (until; event `hops_solvency_alarm` when it
     * runs). null removes the record: a covered check ended its episode (event `hops_solvency_episode_end`, E-132 (8), when its Alarm had
     * run out), or the DAO switched off (no such event). The mock has no `check_solvency` itself.
     */
    setSolvencyAlarm(denom: string, until: number | null, activations = 1) {
      const record = solvencyAlarms.get(denom)
      if (until === null) {
        solvencyAlarms.delete(denom)
        if (record && record.until <= height) events.push({ height, action: 'hops_solvency_episode_end', denom, activations: record.activations })
        return
      }
      solvencyAlarms.set(denom, { until, activations })
      if (until > height) events.push({ height, action: 'hops_solvency_alarm', denom, until, activation: activations })
    },
    setAcceptAnyProof(value: boolean) { acceptAnyProof = value },
    /** A header as written (the mock has no `header_commit` and `header_reveal`): its five values under `tau`, listed by the `headers` query from now on. */
    writeHeader(tau: string, values: { g: Uint8Array; v: Uint8Array; rules: Uint8Array; hd: Uint8Array; rd: Uint8Array }) {
      headers.set(tau, { g: toHex(values.g), v: toHex(values.v), rules: toHex(values.rules), hd: toHex(values.hd), rd: toHex(values.rd), commit_height: Math.max(1, height - 1), first_reveal_height: height })
    },
    /** E-24: payments to `address` fail at payout time (their instalments park the item). */
    refusePayments(address: string, refused = true) { if (refused) refusing.add(address); else refusing.delete(address) },
    /** E-27: schedules a switch to the second STARK verifier at `activationHeight`, carrying the second aggregation verifier or none. */
    scheduleVerifierSwitch(activationHeight: number, carriesAgg: boolean) { verifierSwitch = { activationHeight, carriesAgg } },
    /** E-30: the node's attestation-key generation. */
    attestKeyGen: (operator: string) => keyGenOf(operator),
    refusedRecipients,
    setDepositorSeenQuery(value: boolean) { depositorSeenQuery = value },
    /** Answer wrong leaf digests (the node's leaf-encoding self-check must then refuse to start). */
    setTamperLeafDigests(value: boolean) { tamperLeafDigests = value },
    setTamperOwnLeafDigests(value: boolean) { tamperOwnLeafDigests = value },
    /** One smart query of the proxy or a verifier, as on the wire (the freeze 3 checks apply). */
    query: (contract: string, message: Record<string, unknown>) => observedQuery(contract, message),
    /** Sees every smart query the node makes and its answer (or error), for the freeze 3 conformance test. */
    observeQueries(observer: ((contract: string, message: Record<string, unknown>, answer: unknown) => void) | undefined) { queryObserver = observer },
    verifier,
    aggVerifier,
    verifier2,
    aggVerifier2,
    timelock,
    setDigests: { stark: SET_DIGEST, stark2: SET_DIGEST2, agg: AGG_SET_DIGEST, agg2: AGG_SET_DIGEST2 },
    /** The verification receipts (E-20): `<verifier>#<consumer>#<receipt_id>` → expiry. */
    receipts,
    /** What `schemaCheck` found (an integration test file ends by asserting it is empty). */
    schemaViolations,
    state: { lineageOk, notes, leaves, roots, nullifiers, queue, slows, pending, accounts, exitLocks, exitAuth, rescuePins, standingOrders, events, txs, alarmVotes, strikes, depositors, get alarmUntil() { return alarmUntil }, get liability() { return liability } },
    tree,
    proxy,
    node: (operator: string) => nodes.get(operator),
  }
}

export type MockProxy = ReturnType<typeof createMockProxy>

/**
 * WP-C's mock aggregation rule: the outer proof's bytes are SHA-256 of `batch_digest` (the first aggregation verifier). The
 * second one (a new outer circuit, E-26 / E-27) takes SHA-256 of `"agg-v2" ‖ batch_digest`, so each refuses the other's proofs,
 * as the old and the new aggregation verifier do.
 */
export const mockOuterProofBytes = (generation: 1 | 2, digest: Uint8Array): Uint8Array =>
  generation === 1 ? sha256(digest) : sha256(concatBytes(Buffer.from('agg-v2'), digest))
export { STMT_FAST1, STMT_FAST2 }
