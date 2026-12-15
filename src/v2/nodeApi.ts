import { Request, RequestHandler, Response, Router } from 'express'
import { toBase64 } from '@cosmjs/encoding'

import { CLIENT_PRUNE_INTERVAL_MS, ClientKeys, createClientKeys, requestAddress } from './clientKeys'
import { indexInfo, IndexMode, NODE_LIGHT_CODE, NODE_LIGHT_ERROR, NODE_LIGHT_OWN_FUNDS_ERROR, OwnFundsRpc } from './indexMode'
import { noRelayMetrics, V2RelayMetrics } from './metrics'
import {
  AttestationCoin, attestationDigest, CONTRACT_MAX_ATTESTATION_VALIDITY_BLOCKS, isCanonicalCoinList, isCanonicalCommitment,
  NODE_MAX_ATTESTATION_VALIDITY_BLOCKS, signAttestationDigest, signOwnFundsAttestation,
} from './node/attestation'
import { AdmissionCrank } from './node/admission'
import { ChurnCrank } from './node/churn'
import { AdmissionConfig, isAccountAddress } from './node/contract'
import { RootCheck } from './node/knownRoot'
import { RejectVoter } from './node/rejectVotes'
import { NODE_STANDBY_CODE, NODE_STANDBY_ERROR, NodeMonitor, NodeSnapshot } from './node/state'
import { DepositSourceCheck } from './screening/depositSources'
import {
  shieldHoldBody, SWAP_IN_PROGRESS_RETRY_SECONDS, V2DepositSourceRefusedError, V2ScreeningRefusedError, V2ScreeningUnavailableError,
} from './screening/errors'
import { moduleAccount, THORNODE_MODULE_NAMES } from './screening/fundingSources'
import { ScreeningDecision } from './screening/log'
import { decideOwnFunds, heldBySwap, OwnAmount, OwnFundsReading, ownAmountsOf } from './screening/ownFunds'
import { ShieldAccounting, ShieldAccountingResult } from './screening/relayScreening'
import { Screener } from './screening/screener'
import { sameKeyTwins } from './screening/twins'

/** The official node package: name and version published on GET /node. */
export const NODE_SOFTWARE = { name: 'redacted-node', version: '1.0.0' }

type Clock = () => number
const MAX_RATE_LIMIT_CLIENTS = 10_000
const MAX_U128 = (1n << 128n) - 1n
const NATIVE_DENOM = /^[A-Za-z][A-Za-z0-9/:._-]{2,127}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * Per-client and global requests per minute. A client is known only by a
 * keyed hash of its address bucket (IPv4 address or IPv6 /64, clientKeys.ts),
 * and its entry is dropped once its last request left the one-minute window
 * (checked on every request and every CLIENT_PRUNE_INTERVAL_MS without one).
 */
const createLimiter = (perClient: number, global: number, clock: Clock, keys: ClientKeys): RequestHandler => {
  // Map order is the order of last admission (a client moves to the end).
  const byClient = new Map<string, number[]>()
  const all: number[] = []
  const prune = (cutoff: number) => {
    while (all.length && all[0] <= cutoff) all.shift()
    for (const [key, times] of byClient) {
      if (times[times.length - 1] <= cutoff) byClient.delete(key)
      else break
    }
  }
  const timer = setInterval(() => prune(clock() - 60_000), CLIENT_PRUNE_INTERVAL_MS)
  timer.unref?.()
  return (req, res, next) => {
    const now = clock()
    const cutoff = now - 60_000
    prune(cutoff)
    const client = keys.of(requestAddress(req))
    const recent = (byClient.get(client) ?? []).filter(time => time > cutoff)
    if (recent.length >= perClient || all.length >= global ||
        (!byClient.has(client) && byClient.size >= MAX_RATE_LIMIT_CLIENTS)) {
      res.setHeader('Retry-After', '60')
      res.status(429).send({ error: 'This node is busy. Please try again shortly.' })
      return
    }
    recent.push(now)
    all.push(now)
    byClient.delete(client)
    byClient.set(client, recent)
    next()
  }
}

/** THORChain's block time, about: the pace of the monitor bound below. */
export const ATTESTATION_BLOCK_MS = 6_000
/** Height sources farther apart than this many blocks disagree: nothing is signed. */
export const ATTESTATION_HEIGHT_TOLERANCE_BLOCKS = 5

/** The base height, or why none is signed. */
export type AttestationBaseHeight = { height: number; refused?: undefined } | { height?: undefined; refused: 'height_disagreement' | 'height_unconfirmed' }

/**
 * The base height of a deposit attestation's expiry (audit: one REDACTED_RPC answer
 * chose it, and with it when a screening-bound attestation can be used). At
 * most the monitor's last verified height plus the blocks elapsed since (6 s
 * a block, with 10 % and 2 blocks of margin), and at most every source's own
 * height: REDACTED_RPC's and each independent read failover's that answered.
 * Sources more than a few blocks apart, or one more than that ahead of the
 * monitor bound or behind the verified height, sign nothing; so does a node
 * with independent failovers of which none answered.
 */
export const attestationBaseHeight = (params: {
  verified: { height: number; at: number }
  now: number
  rpc: number
  failovers: readonly number[]
  failoversConfigured: number
}): AttestationBaseHeight => {
  if (params.failoversConfigured > 0 && params.failovers.length === 0) return { refused: 'height_unconfirmed' }
  const elapsedBlocks = Math.max(0, params.now - params.verified.at) / ATTESTATION_BLOCK_MS
  const bound = params.verified.height + Math.ceil(elapsedBlocks * 1.1) + 2
  const sources = [params.rpc, ...params.failovers]
  if (sources.some(height => !Number.isSafeInteger(height) || height < 1)) return { refused: 'height_disagreement' }
  const low = Math.min(...sources)
  const high = Math.max(...sources)
  if (high - low > ATTESTATION_HEIGHT_TOLERANCE_BLOCKS || high > bound + ATTESTATION_HEIGHT_TOLERANCE_BLOCKS ||
      low < params.verified.height - ATTESTATION_HEIGHT_TOLERANCE_BLOCKS) {
    return { refused: 'height_disagreement' }
  }
  return { height: Math.min(low, bound) }
}

const unavailable = (reason: string) => ({
  status: 503,
  body: { error: 'This node cannot attest deposits right now. Try another node.', code: 'ATTESTATION_UNAVAILABLE', kind: reason },
})

/**
 * D16: a node on standby relays, attests, quotes and votes for no one (the contract refuses its attestations as a non-active node's):
 * every such route answers `503 NODE_STANDBY` with a calm message and nothing done, and no `Retry-After` (a client asks another node;
 * this one serves again only once a churn gives it a slot).
 */
const standbyAnswer = (res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.status(503).send({ error: NODE_STANDBY_ERROR, code: NODE_STANDBY_CODE })
}

/**
 * A deposit is refunded (a rejection or the depositor's cancel, admission.rs) to its depositor and nowhere else.
 * A THORNode module account has no key, and THORNode blocks bank sends to most of them (app.go
 * BlockedAddresses): a deposit from one could never be refunded. Final: every node answers the same.
 */
const DEPOSITOR_CANNOT_TAKE_REFUND_ERROR = 'A deposit from this address could never be refunded: it is a THORChain module account, ' +
  'which no key controls, and a refund goes only to the depositor. Deposit from your own wallet.'

/**
 * `403 DEPOSITOR_REFUSED`, `kind: flagged_source` (node pass J): the most recent credits that fund the deposit's amount include one from a
 * source this node's Ozone flags. Final, like a flagged depositor; it names neither the source nor the list.
 */
const DEPOSIT_SOURCE_REFUSED_ERROR = 'This node does not accept this deposit: part of the funds it would move came from a source this node ' +
  'cannot let into the Reserve. Nothing was signed.'

/** At most this many coins in an own-funds request (a shield returns one; the contract's list form keeps room). */
export const MAX_OWN_FUNDS_COINS = 16
export { SWAP_IN_PROGRESS_RETRY_SECONDS }
const OWN_FUNDS_REFUSED_ERROR = 'This node does not attest this return as the account\'s own funds. Send it without an own-funds ' +
  'attestation: it then waits in the admission window.'
const OWN_FUNDS_UNAVAILABLE_ERROR = 'This node cannot attest this return right now. Try again shortly or ask another node, or send it ' +
  'without an own-funds attestation: it then waits in the admission window.'
/** D12c: the root the request names is no known root of the contract at the height this node signs (`kind: root_not_known`). */
const OWN_FUNDS_ROOT_REFUSED_ERROR = 'This node cannot attest this return under the Merkle root it names: that root is not a known root of ' +
  'the contract. Prove the return again under a current root and ask again, or send it without an own-funds attestation: it then waits ' +
  'in the admission window.'

/**
 * D12c: the root of an own-funds request is not in the sub-wallet's reading (the tracing RPC did not know it at the
 * reading's height; relayScreening.ts does the same for a shield). Thrown out of the reading: a 503 by itself
 * (`reading_in_progress`, `Retry-After` 10, like a shield whose action is newer than the reading: the reading
 * follows the chain by a couple of blocks, and asking again reads anew), which stands when the root is one that is
 * merely newer than the reading; the route answers 403 `root_not_known` instead when it is no known root at all.
 */
class RootNotInReading extends V2ScreeningUnavailableError {
  constructor() {
    super(10, 'reading_in_progress')
    this.name = 'RootNotInReading'
  }
}

/**
 * K mode routes of a relayer node:
 *
 * - `POST /deposit-attestation` `{depositor, amount: {denom, amount}, commitment}`
 *   (R3): screens the depositor, then signs the contract's attestation digest
 *   for this node with an expiry at most 300 blocks ahead, answering exactly
 *   the `attestation` object of a deposit: `{node, expiry_height, signature}`,
 *   plus `degraded: true` (signed under the degraded domain) on a node-network
 *   contract when the verdict came from a snapshot older than the limit (or a
 *   recent online verdict without a snapshot). K-launch has no such mark, so
 *   there a degraded screening signs nothing (503: another node may have a
 *   fresh snapshot, and the K UI refuses degraded attestations there anyway).
 *   A flagged depositor
 *   is `403 {code: DEPOSITOR_REFUSED}`, which the UI treats as final, and so
 *   is a depositor that could never take a refund (a THORNode module account:
 *   `kind: depositor_cannot_take_refund`, refused before any screening); every
 *   other failure is `503 ATTESTATION_UNAVAILABLE` and the UI asks another
 *   node. Rate-limited per client. Nothing about the request is logged; the
 *   node keeps only its screening record (the depositor, no network address).
 *   Node pass J: before signing, a deposit whose depositor passed a full (not degraded) screening
 *   is checked for where its money came from (screening/depositSources.ts): the depositor's
 *   credits in the deposited denomination, newest first (30 days back, 64 credits, 200
 *   transactions, 32 blocks), each attributed to whoever made it pay (THORChain's own inbound
 *   records including a secured asset's Layer-1 sender, a bank send's sender, the signers of a
 *   contract's payout someone else started; the depositor's own swaps, liquidity and lending
 *   withdrawals and claims followed to what funded them) and screened with this node's Ozone.
 *   Flagged credits never count toward covering the amount, so no third party blocks a depositor by
 *   paying it: the deposit is `403 DEPOSITOR_REFUSED` with `kind: flagged_source` only when
 *   `balance - flagged < amount`; a reading that is incomplete or over a bound is the transient
 *   `503 ATTESTATION_UNAVAILABLE` `kind: unscreenable` (another node may try); funds newer than
 *   the reading are `503 screening_unavailable`, `Retry-After: 10`. A degraded screening keeps
 *   today's rules (no source check, the attestation marked degraded).
 * - `GET /node`: discovery information for the UI (R7, item 4): software and
 *   version, the on-chain endpoint, node and signer status, screening mode and
 *   whether attestations are available; on a build with the admission window
 *   (D10) also `admission`: the queue length, next release height, delay,
 *   incident mode and pause from the last reading, this node's last crank and
 *   the reject votes it cast (both since this process started); on a build with
 *   the churn of the active set (D16) also `churn`, for a node that is active or
 *   on standby: its `state`, `ready`, `active_since`, the next churn's due height,
 *   its last move and this node's last crank of the churn. `status` is `standby`
 *   for a registered node with the minimum stake outside the active set.
 *   A node on standby (D16) relays, attests, quotes and votes for no one: the
 *   routes above answer it with `503 NODE_STANDBY`.
 * - `GET /shieldable?subwallet=<address>`: the haircut accounting of a
 *   sub-wallet (holdBack.ts), per denomination it holds: balance, what a
 *   shield may move now (`shieldable`), and what is held back and why
 *   (`reasons`: amounts per reason code, never an address or a list name).
 *   The UI shields `shieldable` (a relay above it is `403 held_back`) and
 *   shows the rest as "can't be moved back". Whether the address is a sub-wallet
 *   of the proxy is asked before anything about it is screened (an address that
 *   is none is `not_subwallet` whatever the lists say of it: no oracle for them). A sub-wallet that is itself flagged
 *   (traced as the recipient of flagged value, say) holds back everything in it: every coin `shieldable: 0`, the whole balance held
 *   back under `flagged_source`, its funding sources not looked at (owner's decision of 2026-09-30).
 *   On a light node with a tracing RPC the same answer comes from the same accounting on a reading without Midgard
 *   (screening/shieldSenders.ts): what a listed, unscreenable or unattributable sender paid is held back, as on a full node, and a swap
 *   that may still take a secured coin is found on the chain (`swap_in_progress`); `GET /node` says `index.shields: "senders"`.
 *   One rate limit, per client and global, for this route, the attestation and the quote
 *   together: each of them starts a reading of a history. Nothing about the request is logged.
 * - `POST /own-funds-attestation` `{subwallet, coins: [{denom, amount}],
 *   reserve_commitment, control_nullifier, root}` (D12, v3 since D12c, K mode
 *   on a contract that takes them): the shield's own `nullifier` and `root`
 *   name the control note it spends and the Merkle root its proof uses. Screens
 *   the sub-wallet as for a shield, reads its history and signs the
 *   contract's own-funds digest only when each coin is at most the
 *   sub-wallet's own value in its denomination (ownFunds.ts: what came from
 *   the Reserve's funding, its own actions and what contracts paid back of what it put in, per
 *   denomination; someone else's credits are foreign value, never a refusal),
 *   and only while the
 *   root is a known root (node duty 11): in the reading, so that it holds the
 *   action that created the control note, and at the height it signs, read
 *   at that pinned height on REDACTED_RPC and confirmed on an independent read
 *   failover where one is configured (node/knownRoot.ts). It answers the
 *   `own_funds` object of a shield: `{node, expiry_height, signature}`, with
 *   the expiry of a deposit attestation. A refusal is `403 OWN_FUNDS_REFUSED`
 *   with a fixed `kind` and `own`, what could be attested of each requested
 *   denomination (the client sends the return without it: it waits in
 *   the window; `root_not_known`: the root is no known root at the signing
 *   height); anything transient `503 OWN_FUNDS_UNAVAILABLE` with a `kind`
 *   (`reading_in_progress`: ask again, also when the root is newer than the
 *   reading, which follows the chain by a couple of blocks; `swap_in_progress`:
 *   a swap of the sub-wallet is still running, ask again later). Its readings, its
 *   rate limit and its membership check (a non-sub-wallet is `not_subwallet` before
 *   it is screened) are GET /shieldable's.
 *   Nothing about the request is logged; the decision goes to the screening record.
 * - `POST /own-funds-quote` `{subwallet}` (with the attestations): what this node
 *   would attest of the sub-wallet's own value now, `{height, own: [{denom,
 *   amount}]}` for the denominations with a positive attestable amount, sorted by
 *   denomination and at most MAX_OWN_FUNDS_COINS of them (the first ones: a request
 *   carries no more coins, and the rest is quoted once these have been returned), so
 *   the client can size the own part of a return before it proves. The
 *   attestation's gates, limit, membership check, readings and transient answers (a swap of the
 *   sub-wallet still running that may take a coin with own value is `503 swap_in_progress`); no root, nothing signed
 *   or recorded.
 */
export const createV2NodeRouter = (params: {
  chainId: string
  proxyContract: string
  operator: string
  addressPrefix: string
  attestationKey: Uint8Array
  attestationPublicKey: Uint8Array
  monitor: NodeMonitor
  screener: Screener
  /** Latest chain height from REDACTED_RPC (read-only, bounded). */
  height: () => Promise<number>
  /**
   * The independent read failovers' latest heights (node/confirm.ts): an
   * attestation's base height is at most their minimum, and they must agree
   * with REDACTED_RPC within a few blocks (attestationBaseHeight).
   */
  failoverHeights?: () => Promise<number[]>
  signers: string[]
  /**
   * The deployed contract takes attestations marked `degraded` (k-network).
   * Then a degraded screening is signed under the degraded domain and marked;
   * on K-launch, which has no mark, a degraded screening signs nothing.
   */
  degradedAttestations?: boolean
  validityBlocks?: number
  requestsPerMinute?: number
  globalRequestsPerMinute?: number
  /** The release this process runs (release.json sourceCommit), when packaged. */
  release?: string
  metrics?: V2RelayMetrics
  clock?: Clock
  /**
   * Node pass J: the source check of a direct deposit (screening/depositSources.ts), run after a full screening of the depositor and
   * before anything is signed. Without it (a node without a funding-source reader) deposit attestations keep the rules they had.
   */
  depositSources?: DepositSourceCheck
  /** Haircut accounting for GET /shieldable; without it the route is absent. */
  accounting?: ShieldAccounting
  shieldableRequestsPerMinute?: number
  shieldableGlobalRequestsPerMinute?: number
  /**
   * GET /shieldable readings one client may have in flight (default 2): a
   * reading keeps its place until it ends, also after its 503 deadline. The
   * accounting bounds all readings together (REDACTED_SCREENING_FUNDING_MAX_READINGS).
   */
  shieldableMaxPendingPerClient?: number
  /** A GET /shieldable answer takes at most this long (503 after; a long first reading goes on and is checkpointed). */
  shieldableDeadlineMs?: number
  /**
   * Independent read failovers (https, another host than REDACTED_RPC) that confirm
   * relay outcomes, strict screening and the attestation height; 0: REDACTED_RPC
   * alone decides them, and GET /node says so.
   */
  independentFailovers?: number
  /**
   * D12: own-funds attestations (POST /own-funds-attestation), offered with `accounting` when the contract
   * takes them and reads them as this software does (nodeService.ts assertLiveOwnFundsDigest). `record` keeps
   * each decision in the screening record (duty 4): a grant that cannot be recorded is not given.
   * `knownRoot` (D12c, node/knownRoot.ts): whether the shield's root is a known root at a pinned height, read
   * on REDACTED_RPC and confirmed on the independent read failovers; nothing is signed unless it says `known`.
   */
  ownFunds?: { record(decision: ScreeningDecision): void; knownRoot: RootCheck }
  /**
   * REDACTED_NODE_INDEX (indexMode.ts). `own` (and absent): the node as it always was. `providers`: every deposit attestation is signed under the
   * degraded domain, so that the network's `strict_screening` vote can refuse it (and none is signed on a contract that does not mark them);
   * own-funds attestations exist only where `ownFunds` (the operator's say) and the route is mounted. `none` (a light node): the same for deposit
   * attestations, which check the depositor against the lists only; `POST /own-funds-attestation` and `POST /own-funds-quote` answer
   * `503 NODE_LIGHT`, and so does `GET /shieldable` unless `accounting` is the senders screening of a light node with a tracing RPC
   * (screening/shieldSenders.ts, basis `senders`): then it answers what a shield may move by its senders, and `index` says `shields: 'senders'`.
   * Such a node with a tracing RPC it can trust for own funds (`ownFundsRpc`: its own, or two that agree; indexMode.ts) and an accounting that
   * reads them (`ownFunds: 'thornode'`) serves the own-funds routes too, and `index` says `own_funds: 'thornode'` and `own_funds_rpc`.
   * `GET /node` publishes `index` when this is given.
   */
  index?: { mode: IndexMode; ownFunds: boolean; ownFundsRpc?: OwnFundsRpc }
  /** D16: this node's churn crank, for GET /node `churn.crank` (absent: a reader that cannot read the churn's status). */
  churn?: { crank?: Pick<ChurnCrank, 'status'> }
  /** D10: this node's admission crank and reject votes, for GET /node `admission` (absent: a build without the window). */
  admission?: {
    crank?: Pick<AdmissionCrank, 'status'>
    voter?: Pick<RejectVoter, 'status'>
    rejectVoteSender: 'relayer' | 'operator' | 'off'
  }
}): Router => {
  const clock = params.clock ?? Date.now
  const metrics = params.metrics ?? noRelayMetrics
  const validityBlocks = params.validityBlocks ?? NODE_MAX_ATTESTATION_VALIDITY_BLOCKS
  const perClient = params.requestsPerMinute ?? 10
  const global = params.globalRequestsPerMinute ?? 300
  const shieldablePerClient = params.shieldableRequestsPerMinute ?? 20
  const shieldableGlobal = params.shieldableGlobalRequestsPerMinute ?? 600
  const shieldableDeadlineMs = params.shieldableDeadlineMs ?? 15_000
  const shieldablePendingPerClient = params.shieldableMaxPendingPerClient ?? 2
  if (!Number.isSafeInteger(validityBlocks) || validityBlocks < 10 || validityBlocks > NODE_MAX_ATTESTATION_VALIDITY_BLOCKS ||
      !Number.isSafeInteger(perClient) || perClient < 1 || !Number.isSafeInteger(global) || global < perClient ||
      !Number.isSafeInteger(shieldablePerClient) || shieldablePerClient < 1 ||
      !Number.isSafeInteger(shieldableGlobal) || shieldableGlobal < shieldablePerClient ||
      !Number.isSafeInteger(shieldableDeadlineMs) || shieldableDeadlineMs < 1_000 || shieldableDeadlineMs > 60_000 ||
      !Number.isSafeInteger(shieldablePendingPerClient) || shieldablePendingPerClient < 1 || shieldablePendingPerClient > 100 ||
      !isAccountAddress(params.operator, params.addressPrefix) || params.attestationKey.length !== 32 ||
      (params.release !== undefined && !/^[0-9a-f]{7,64}$/.test(params.release)) ||
      // D12c: own-funds attestations are never offered without the known-root check (fail closed).
      (params.ownFunds !== undefined && typeof params.ownFunds.knownRoot !== 'function')) {
    throw new Error('Invalid node route settings')
  }
  const router = Router()
  // `providers` and `none`: the node's tracing data is a third party's, or there is none, so each of its attestations says so (degraded).
  const indexMode: IndexMode = params.index?.mode ?? 'own'
  const alwaysDegraded = indexMode !== 'own'
  const light = indexMode === 'none'
  /** A light node with a tracing RPC: it screens a shield by its senders (screening/shieldSenders.ts) and answers GET /shieldable by them. */
  const sendersShields = light && params.accounting?.basis === 'senders'
  /**
   * ... and one that also attests own funds, priced by THORNode's pool depths on a tracing RPC it can trust for them (screening/thornodePrices.ts,
   * `index.own_funds: "thornode"`): it serves the own-funds routes as a full node does, on that accounting.
   */
  const thornodeOwnFunds = sendersShields && params.accounting?.ownFunds === 'thornode' && params.ownFunds !== undefined
  // A light node traces no funding source: whatever a caller passes for it is not used, so no route that needs one can be mounted on it. The
  // senders screening of one with a tracing RPC is the one accounting it serves (GET /shieldable), and never an own-funds route.
  const accountingOf = light && !sendersShields ? undefined : params.accounting
  const depositSources = light ? undefined : params.depositSources
  const clientKeys = createClientKeys({ clock })
  const attestLimit = createLimiter(perClient, global, clock, clientKeys)
  const infoLimit = createLimiter(120, 6_000, clock, clientKeys)
  /**
   * One limit for everything that starts a reading of a sub-wallet's history: GET /shieldable, own-funds attestations and
   * own-funds quotes count against the same per-client and global budgets (the shieldable numbers), not one budget each,
   * so that alternating between them gives no more readings than one of them would.
   */
  const readingLimit = createLimiter(shieldablePerClient, shieldableGlobal, clock, clientKeys)
  const publicKey = toBase64(params.attestationPublicKey)
  const outcome = (name: string) => metrics.count(`attestation.outcome.${name}`)
  /**
   * THORNode 3.20.3's module accounts (app.go maccPerms, fundingSources.ts THORNODE_MODULE_NAMES): the one
   * class of depositor that provably cannot take a refund. A Layer-1 sender's mapped account of a hashed
   * chain has no key either, but nothing in its address says so (docs/node-operator.md, section 8).
   */
  const moduleAccounts = new Set(THORNODE_MODULE_NAMES.map(name => moduleAccount(name, params.addressPrefix)))

  const parseRequest = (body: unknown) => {
    if (!isRecord(body) || Object.keys(body).sort().join(',') !== 'amount,commitment,depositor') return undefined
    const { depositor, amount, commitment } = body
    if (!isAccountAddress(depositor, params.addressPrefix) || !isCanonicalCommitment(commitment) ||
        !isRecord(amount) || Object.keys(amount).sort().join(',') !== 'amount,denom' ||
        typeof amount.denom !== 'string' || !NATIVE_DENOM.test(amount.denom) ||
        typeof amount.amount !== 'string' || !/^[1-9]\d{0,38}$/.test(amount.amount) || BigInt(amount.amount) > MAX_U128) {
      return undefined
    }
    return { depositor, commitment, amount: { denom: amount.denom, amount: amount.amount } }
  }

  /**
   * An attestation's expiry, for deposits and own-funds returns alike: the base height bounded by the verified
   * node state and the time since, and by REDACTED_RPC and the independent read failovers (attestationBaseHeight),
   * plus this node's validity within the contract's own bounds (registry `max_attestation_validity_blocks`,
   * and never beyond the contract's 600). Or why nothing is signed now. `base` is the height it is signed at:
   * every source has reached it, so the known-root check of an own-funds attestation (D12c) is read there.
   */
  const attestationExpiry = async (): Promise<
    { height: number; base: number; refused?: undefined } | { height?: undefined; base?: undefined; refused: string }
  > => {
    const verified = params.monitor.snapshot()
    const failoversConfigured = params.failoverHeights ? params.independentFailovers ?? 0 : 0
    let heights: [number, number[]]
    try {
      if (!verified) throw new Error('No verified node state')
      heights = await Promise.all([params.height(), failoversConfigured > 0 ? params.failoverHeights!() : Promise.resolve([] as number[])])
    } catch (_error) {
      return { refused: 'height_unavailable' }
    }
    const base = attestationBaseHeight({ verified: verified!, now: clock(), rpc: heights[0], failovers: heights[1], failoversConfigured })
    // The contract's own bound on the expiry (registry max_attestation_validity_blocks) caps this node's too.
    const validity = Math.min(validityBlocks, verified!.registry.maxAttestationValidityBlocks, CONTRACT_MAX_ATTESTATION_VALIDITY_BLOCKS)
    if (base.refused !== undefined) return { refused: base.refused }
    if (!Number.isSafeInteger(validity) || validity < 1) return { refused: 'validity_unavailable' }
    return { height: base.height + validity, base: base.height }
  }

  router.post('/deposit-attestation', attestLimit, (req: Request, res) => {
    // Express 4 does not catch a rejected handler: every failure is answered here.
    attest(req, res).catch(() => {
      outcome('error')
      if (!res.headersSent) res.status(503).send(unavailable('error').body)
    })
  })

  const attest = async (req: Request, res: Response) => {
    metrics.count('attestation.requests')
    const request = parseRequest(req.body)
    if (!request) {
      outcome('invalid')
      res.status(400).send({ error: 'Invalid deposit attestation request' })
      return
    }
    // Refunds go only to the depositor (the Rujira rule): one that can never take a refund is refused, final.
    if (moduleAccounts.has(request.depositor)) {
      outcome('depositor_cannot_take_refund')
      res.status(403).send({ error: DEPOSITOR_CANNOT_TAKE_REFUND_ERROR, code: 'DEPOSITOR_REFUSED', kind: 'depositor_cannot_take_refund' })
      return
    }
    const gate = params.monitor.attestationGate()
    if (gate.open === false) {
      outcome(gate.reason)
      if (gate.reason === 'node_standby') {
        standbyAnswer(res)
        return
      }
      const answer = unavailable(gate.reason)
      res.setHeader('Retry-After', '30')
      res.status(answer.status).send(answer.body)
      return
    }
    // `providers` and `none` sign every attestation under the degraded domain, and strict screening (the chain's, or the operator's own) refuses a
    // degraded basis: while it applies this node signs none, so that the client asks a node whose attestation the chain accepts (503, as for
    // any screening that is degraded under strict). Nothing else about the node changes; exits are never touched.
    if (alwaysDegraded && params.screener.strict()) {
      outcome('screening_degraded_strict')
      res.setHeader('Retry-After', '30')
      res.status(503).send(unavailable('screening_unavailable').body)
      return
    }
    let degraded = false
    /** What the depositor's own screening rested on: a degraded basis keeps today's rules (no source check). */
    let screenedDegraded = false
    try {
      // The depositor, and the same key's addresses on the chains this node screens (a listed
      // BTC, Cosmos or EVM key controls the same THORChain account): a flag on any refuses; a
      // chain the snapshot does not cover is skipped for a twin. The one screening that may rest
      // on a degraded basis (node duty 1), marked below.
      const twins = sameKeyTwins(request.depositor).filter(twin => params.screener.screens?.(twin.chain) ?? true)
      const report = await params.screener.screen([
        { address: request.depositor, chain: 'THOR', purpose: 'deposit_depositor' },
        ...twins.map(twin => ({ ...twin, purpose: 'deposit_depositor_twin', optional: true })),
      ], { allowDegraded: true })
      if ((report.degraded || alwaysDegraded) && params.degradedAttestations !== true) {
        // Unmarkable on this contract: an unmarked signature would claim a full screening.
        outcome('screening_degraded_unmarkable')
        res.setHeader('Retry-After', '30')
        res.status(503).send(unavailable('screening_unavailable').body)
        return
      }
      screenedDegraded = report.degraded
      degraded = report.degraded || alwaysDegraded
    } catch (error) {
      if (error instanceof V2ScreeningRefusedError && error.kind === 'flagged') {
        // Final for the UI: it tells the user and asks no other node.
        outcome('screening_flagged')
        res.status(403).send({ error: 'This address cannot deposit into Private Mode.', code: 'DEPOSITOR_REFUSED' })
        return
      }
      // Unscreenable here, or screening unavailable (strict included): another node may answer.
      const kind = error instanceof V2ScreeningRefusedError ? 'unscreenable' : 'screening_unavailable'
      outcome(kind === 'unscreenable' ? 'screening_unscreenable' : 'screening_unavailable')
      res.setHeader('Retry-After', String(error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30))
      res.status(503).send(unavailable(kind).body)
      return
    }
    // Where the depositor's money came from (node pass J). A source is never screened on a degraded basis (node duty 1): a deposit
    // whose depositor passed only on one keeps today's rules, marked degraded below.
    if (screenedDegraded) {
      metrics.count('attestation.source_check.skipped_degraded')
    } else if (depositSources) {
      const client = clientKeys.of(requestAddress(req))
      if (!takeReading(client)) {
        outcome('source_check_busy')
        res.setHeader('Retry-After', '10')
        res.status(503).send(unavailable('screening_unavailable').body)
        return
      }
      const reading = depositSources(request.depositor, { denom: request.amount.denom, amount: BigInt(request.amount.amount) })
      // The client's place is given back when the reading ends, not at the deadline below.
      reading.catch(() => undefined).finally(() => giveBackReading(client))
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          reading,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new V2ScreeningUnavailableError()), shieldableDeadlineMs)
          }),
        ])
      } catch (error) {
        if (error instanceof V2DepositSourceRefusedError) {
          // Final for the UI, like a flagged depositor: it tells the user and asks no other node.
          outcome('source_flagged')
          res.status(403).send({ error: DEPOSIT_SOURCE_REFUSED_ERROR, code: 'DEPOSITOR_REFUSED', kind: error.kind })
          return
        }
        // Incomplete (unscreenable here), or not readable now: another node may answer.
        const kind = error instanceof V2ScreeningRefusedError ? 'unscreenable' : 'screening_unavailable'
        outcome(kind === 'unscreenable' ? 'source_unscreenable' : 'source_unavailable')
        res.setHeader('Retry-After', String(error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30))
        res.status(503).send(unavailable(kind).body)
        return
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    // The expiry's base: REDACTED_RPC's height, bounded by the monitor's last verified reading and the time
    // since, and by the independent failovers' heights; sources that disagree sign nothing (audit).
    const expiry = await attestationExpiry()
    if (expiry.refused !== undefined) {
      outcome(expiry.refused)
      res.setHeader('Retry-After', '10')
      res.status(503).send(unavailable('chain_unavailable').body)
      return
    }
    const expiryHeight = expiry.height
    const signature = await signAttestationDigest(attestationDigest({
      chainId: params.chainId, proxyContract: params.proxyContract, node: params.operator,
      depositor: request.depositor, amount: request.amount, commitment: request.commitment, expiryHeight, degraded,
    }), params.attestationKey)
    outcome(degraded ? 'signed_degraded' : 'signed')
    res.setHeader('Cache-Control', 'no-store')
    res.send({
      node: params.operator, expiry_height: expiryHeight, signature: toBase64(signature),
      ...(degraded ? { degraded: true } : {}),
    })
  }

  /**
   * Readings in flight per client key, GET /shieldable and own-funds attestations together, until each has
   * ended (not until its answer): a reading keeps its place after its 503 deadline.
   */
  const readingsByClient = new Map<string, number>()
  const takeReading = (client: string): boolean => {
    const pending = readingsByClient.get(client) ?? 0
    if (pending >= shieldablePendingPerClient) return false
    readingsByClient.set(client, pending + 1)
    return true
  }
  const giveBackReading = (client: string): void => {
    const left = (readingsByClient.get(client) ?? 1) - 1
    if (left > 0) readingsByClient.set(client, left)
    else readingsByClient.delete(client)
  }

  if (accountingOf) {
    const accounting = accountingOf
    const answer = (name: string) => metrics.count(`shieldable.outcome.${name}`)
    const quote = async (req: Request, res: Response) => {
      metrics.count('shieldable.requests')
      const subwallet = req.query.subwallet
      if (Object.keys(req.query).some(key => key !== 'subwallet') || !isAccountAddress(subwallet, params.addressPrefix)) {
        answer('invalid')
        res.status(400).send({ error: 'Invalid shieldable request: give ?subwallet=<sub-wallet address>' })
        return
      }
      // D16: a node on standby serves no quote (the shield would not be relayed through it): nothing is read.
      if (params.monitor.standby()) {
        answer('node_standby')
        standbyAnswer(res)
        return
      }
      const client = clientKeys.of(requestAddress(req))
      if (!takeReading(client)) {
        answer('busy_client')
        res.setHeader('Retry-After', '10')
        res.status(503).send({ error: 'This node cannot account for this sub-wallet right now. Try again shortly.', code: 'SHIELDABLE_UNAVAILABLE' })
        return
      }
      const reading = (async () => {
        // Whether it is a sub-wallet at all comes first: an address that is none is refused before the lists are asked about it.
        if (accounting.isSubwallet && !await accounting.isSubwallet(subwallet)) throw new V2ScreeningRefusedError('unscreenable', 'not_subwallet')
        // The accounting screens the sub-wallet itself (never on a degraded basis): a flagged one holds back everything in it (every coin
        // `shieldable: 0` with the reason `flagged_source`, so that the UI can show it), an unscreenable one is refused.
        // G6: per held-back secured coin, what a return to each recorded sender would be, so that the client shows the button only when it would pass.
        return accounting.account(subwallet, undefined, { returnToSender: true })
      })()
      // The client's place is given back when the reading ends, not at the deadline below.
      reading.catch(() => undefined).finally(() => giveBackReading(client))
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const result = await Promise.race([
          reading,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new V2ScreeningUnavailableError()), shieldableDeadlineMs)
          }),
        ])
        answer('ok')
        res.setHeader('Cache-Control', 'no-store')
        res.send({
          subwallet,
          height: result.height,
          coins: [...result.coins.values()].map(coin => shieldHoldBody({ ...coin, height: result.height, returnToSender: result.returns?.get(coin.denom) })),
          dust: {
            max_credit: accounting.dust.maxCredit.toString(), max_per_window: accounting.dust.maxPerWindow.toString(),
            window_blocks: accounting.dust.windowBlocks,
          },
        })
      } catch (error) {
        if (error instanceof V2ScreeningRefusedError) {
          answer(`refused_${error.kind}`)
          res.status(403).send({ error: error.message, code: 'SCREENING_REFUSED', kind: error.kind,
            ...(error.detail ? { reason: error.detail } : {}) })
          return
        }
        // A sub-wallet history read over several readings: asking again continues it (`kind: reading_in_progress`).
        const inProgress = error instanceof V2ScreeningUnavailableError && error.kind === 'reading_in_progress'
        answer(inProgress ? 'reading_in_progress' : 'unavailable')
        res.setHeader('Retry-After', String(error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30))
        res.status(503).send({ error: 'This node cannot account for this sub-wallet right now. Try again shortly.', code: 'SHIELDABLE_UNAVAILABLE',
          ...(inProgress ? { kind: 'reading_in_progress' } : {}) })
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    router.get('/shieldable', readingLimit, (req: Request, res) => {
      // Express 4 does not catch a rejected handler: every failure is answered here.
      quote(req, res).catch(() => {
        answer('error')
        if (!res.headersSent) res.status(503).send({ error: 'This node cannot account for this sub-wallet right now. Try again shortly.', code: 'SHIELDABLE_UNAVAILABLE' })
      })
    })
  }

  if (accountingOf && params.ownFunds && (!light || thornodeOwnFunds)) {
    const accounting = accountingOf
    const record = params.ownFunds.record
    const rootKnown = params.ownFunds.knownRoot
    /** How an answer is counted: `own_funds.refused.<kind>` for attestations, `own_funds.quote.refused.<kind>` for quotes. */
    type Count = (kind: string) => void
    const refusedCount: Count = kind => metrics.count(`own_funds.refused.${kind}`)
    const quoteRefusedCount: Count = kind => metrics.count(`own_funds.quote.refused.${kind}`)
    /** The wire form of what could be attested (amounts as base-unit strings). */
    const ownBody = (own: readonly OwnAmount[]) => own.map(({ denom, amount }) => ({ denom, amount: amount.toString() }))
    /** Transient (503): ask again, or another node; the kind says which. A node on standby (D16) answers `NODE_STANDBY` instead. */
    const ownFundsUnavailable = (res: Response, kind: string, retryAfterSeconds: number, count: Count = refusedCount) => {
      count(kind)
      if (kind === 'node_standby') {
        standbyAnswer(res)
        return
      }
      res.setHeader('Retry-After', String(retryAfterSeconds))
      res.status(503).send({ error: OWN_FUNDS_UNAVAILABLE_ERROR, code: 'OWN_FUNDS_UNAVAILABLE', kind })
    }
    /**
     * Final (403): the return goes without an attestation and waits in the window; `height` is where the reading reached.
     * `own` names, for each requested denomination, what could be attested (0 where none, and where nothing was read).
     */
    const ownFundsRefused = (res: Response, kind: string, own: readonly OwnAmount[], height?: number, error = OWN_FUNDS_REFUSED_ERROR,
      count: Count = refusedCount) => {
      count(kind)
      res.status(403).send({ error, code: 'OWN_FUNDS_REFUSED', kind, ...(height !== undefined ? { height } : {}), own: ownBody(own) })
    }
    const decisionLine = (subwallet: string, ownFunds: NonNullable<ScreeningDecision['ownFunds']>): ScreeningDecision => ({
      address: subwallet, chain: 'THOR', purposes: ['own_funds_return'], result: 'clean', basis: 'funding_history', ownFunds,
    })
    /**
     * Exactly the keys of the shield's own values the digest binds (D12c): `control_nullifier` is the shield's
     * `nullifier` and `root` its `root`, both canonical field elements (64 lowercase hex), like the commitment.
     */
    const parseOwnFundsRequest = (body: unknown): {
      subwallet: string; coins: AttestationCoin[]; reserveCommitment: string; controlNullifier: string; root: string
    } | undefined => {
      if (!isRecord(body) || Object.keys(body).sort().join(',') !== 'coins,control_nullifier,reserve_commitment,root,subwallet') return undefined
      const { subwallet, coins, reserve_commitment: reserveCommitment, control_nullifier: controlNullifier, root } = body
      if (!isAccountAddress(subwallet, params.addressPrefix) || !isCanonicalCommitment(reserveCommitment) ||
          !isCanonicalCommitment(controlNullifier) || !isCanonicalCommitment(root) ||
          !Array.isArray(coins) || coins.length < 1 || coins.length > MAX_OWN_FUNDS_COINS) return undefined
      const parsed: AttestationCoin[] = []
      for (const coin of coins) {
        if (!isRecord(coin) || Object.keys(coin).sort().join(',') !== 'amount,denom' || typeof coin.denom !== 'string' ||
            !NATIVE_DENOM.test(coin.denom) || typeof coin.amount !== 'string' || !/^[1-9]\d{0,38}$/.test(coin.amount) ||
            BigInt(coin.amount) > MAX_U128) return undefined
        parsed.push({ denom: coin.denom, amount: coin.amount })
      }
      // The contract's canonical list: sorted by denomination bytes, unique.
      if (!isCanonicalCoinList(parsed)) return undefined
      return { subwallet, coins: parsed, reserveCommitment, controlNullifier, root }
    }
    /** `POST /own-funds-quote`: exactly `{subwallet}`. */
    const parseQuoteRequest = (body: unknown): string | undefined =>
      isRecord(body) && Object.keys(body).join(',') === 'subwallet' && isAccountAddress(body.subwallet, params.addressPrefix) ? body.subwallet : undefined
    /**
     * The gate, a place among the client's readings, the sub-wallet's screening and its reading, for an attestation and
     * a quote alike (the same gates, readings and answers). With a `root` (an attestation): the shield's control note is
     * under it, so the sub-wallet's previous action (which created it) must be in the reading, exactly as for a relayed
     * shield (relayScreening.ts); without one (a quote) nothing is signed and nothing binds a root. Answers (and returns
     * undefined) when there is no reading to decide on; `requested` are the denominations a refusal names (0 amounts).
     */
    const readOwnFunds = async (req: Request, res: Response, subwallet: string, root: string | undefined,
      requested: readonly { denom: string }[], count: Count): Promise<{ result: ShieldAccountingResult; own: OwnFundsReading } | undefined> => {
      const none = requested.map(coin => ({ denom: coin.denom, amount: 0n }))
      // As for deposits: an active node with its registered key, the emergency exit closed, deposits open.
      const gate = params.monitor.attestationGate()
      if (gate.open === false) {
        ownFundsUnavailable(res, gate.reason, 30, count)
        return undefined
      }
      const client = clientKeys.of(requestAddress(req))
      if (!takeReading(client)) {
        ownFundsUnavailable(res, 'busy', 10, count)
        return undefined
      }
      let screened = false
      const reading = (async () => {
        // Whether it is a sub-wallet at all comes first: an address that is none is refused before the lists are asked about it
        // (an attestation or a quote is never a way to ask whether an arbitrary address is flagged).
        if (accounting.isSubwallet && !await accounting.isSubwallet(subwallet)) throw new V2ScreeningRefusedError('unscreenable', 'not_subwallet')
        // The sub-wallet itself, as for a shield (never on a degraded basis): a flagged or unscreenable one is refused.
        await params.screener.screen([{ address: subwallet, chain: 'THOR', purpose: 'own_funds_subwallet' }])
        screened = true
        return accounting.account(subwallet, root === undefined ? undefined : async report => {
          // D12c: the shield's control note is under its root, so the sub-wallet's previous action (which created it)
          // must be in the reading. Otherwise the account could act after the reading and before this signature, and the
          // reading would not show it: the root must be a known root at the reading's height (the tracing RPC that made
          // the reading).
          let inReading: boolean
          try {
            inReading = report.knownRoot ? await report.knownRoot(root) : await accounting.knownRoot(root, report.height)
          } catch (_error) {
            metrics.count('screening.funding_sources.read')
            throw new V2ScreeningUnavailableError()
          }
          if (!inReading) throw new RootNotInReading()
        }, { ownFunds: true })
      })()
      // The client's place is given back when the reading ends; a long one goes on and is checkpointed.
      reading.catch(() => undefined).finally(() => giveBackReading(client))
      let timer: ReturnType<typeof setTimeout> | undefined
      let result: ShieldAccountingResult
      try {
        result = await Promise.race([
          reading,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new V2ScreeningUnavailableError()), shieldableDeadlineMs)
          }),
        ])
      } catch (error) {
        if (error instanceof V2ScreeningRefusedError) {
          // Every node reading the same chain answers the same: no attestation (the return waits in the window).
          ownFundsRefused(res, error.detail === 'history_too_long' ? 'history_too_long' : error.detail === 'not_subwallet' ? 'not_subwallet'
            : error.detail === 'history_unexplained' ? 'not_own_funds' : 'subwallet_refused', none, undefined, undefined, count)
          return undefined
        }
        if (error instanceof RootNotInReading && root !== undefined) {
          // Newer than the reading (ask again shortly: the reading follows the chain by a couple of blocks), or no
          // known root at all (final): the current signing height tells them apart.
          metrics.count('own_funds.root_not_in_reading')
          const now = await attestationExpiry()
          const verdict = now.refused !== undefined ? 'unavailable' : await rootKnown(root, now.base)
          if (verdict === 'unknown') ownFundsRefused(res, 'root_not_known', none, undefined, OWN_FUNDS_ROOT_REFUSED_ERROR, count)
          else if (verdict === 'unavailable') ownFundsUnavailable(res, 'chain_unavailable', 10, count)
          else ownFundsUnavailable(res, 'reading_in_progress', error.retryAfterSeconds, count)
          return undefined
        }
        const retryAfter = error instanceof V2ScreeningUnavailableError ? error.retryAfterSeconds : 30
        const inProgress = error instanceof V2ScreeningUnavailableError && error.kind === 'reading_in_progress'
        ownFundsUnavailable(res, inProgress ? 'reading_in_progress' : screened ? 'reading_incomplete' : 'screening_unavailable', retryAfter, count)
        return undefined
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (!result.ownFunds) {
        ownFundsUnavailable(res, 'reading_incomplete', 30, count)
        return undefined
      }
      // A swap of the sub-wallet still running takes its secured assets from the balance later. K-N1 (as on the hops path, attest.ts):
      // an attestation is held only when a requested coin is one the swap may yet take; every other coin is decided as at any other time.
      // A quote sizes every coin at once, so it waits for the swap while any coin with own value is one it may take. Transient (503),
      // never a refusal: asking again after it ended attests the own value.
      const held = requested.length > 0
        ? requested.some(coin => heldBySwap(result.ownFunds!, coin.denom))
        : [...result.ownFunds.own.keys()].some(denom => heldBySwap(result.ownFunds!, denom))
      if (held) {
        ownFundsUnavailable(res, 'swap_in_progress', SWAP_IN_PROGRESS_RETRY_SECONDS, count)
        return undefined
      }
      return { result, own: result.ownFunds }
    }
    const attestOwnFunds = async (req: Request, res: Response) => {
      metrics.count('own_funds.requests')
      const request = parseOwnFundsRequest(req.body)
      if (!request) {
        refusedCount('invalid')
        res.status(400).send({ error: 'Invalid own-funds attestation request', code: 'OWN_FUNDS_INVALID' })
        return
      }
      const requested = request.coins.map(coin => ({ denom: coin.denom, amount: BigInt(coin.amount) }))
      const read = await readOwnFunds(req, res, request.subwallet, request.root, requested, refusedCount)
      if (!read) return
      const own = read.own
      const decision = decideOwnFunds(own, requested)
      if (decision.granted === false) {
        // On record like a grant; refusing is always safe, so a refusal that cannot be recorded still stands.
        try { record(decisionLine(request.subwallet, { outcome: 'refused', kind: decision.kind, height: own.height })) } catch (_error) {
          metrics.count('own_funds.record_failed')
        }
        ownFundsRefused(res, decision.kind, decision.own, own.height)
        return
      }
      // The reading took a while: the node must still be able to attest, and the expiry is taken now.
      const gateNow = params.monitor.attestationGate()
      if (gateNow.open === false) {
        ownFundsUnavailable(res, gateNow.reason, 30)
        return
      }
      const expiry = await attestationExpiry()
      if (expiry.refused !== undefined) {
        ownFundsUnavailable(res, 'chain_unavailable', 10)
        return
      }
      // D12c, node duty 11: sign only while the root is a known root at the height this signs at (the expiry's base
      // height, which every source has reached): read at that pinned height on REDACTED_RPC and confirmed on an independent
      // read failover where one is configured (node/knownRoot.ts). A note created after that root is not under it,
      // so the control note the attestation names is the account's as it stood, never the one its next action creates.
      const rootVerdict = await rootKnown(request.root, expiry.base)
      if (rootVerdict === 'unavailable') {
        ownFundsUnavailable(res, 'chain_unavailable', 10)
        return
      }
      if (rootVerdict === 'unknown' && own.height > expiry.base) {
        // The reading (the operator's own tracing RPC) showed the root, and REDACTED_RPC or a failover, at the height this signs
        // at, is behind the reading: the root is newer than they are, not unknown. Nothing is signed; ask again.
        metrics.count('own_funds.root_ahead_of_sources')
        ownFundsUnavailable(res, 'chain_unavailable', 10)
        return
      }
      if (rootVerdict === 'unknown') {
        try { record(decisionLine(request.subwallet, { outcome: 'refused', kind: 'root_not_known', height: own.height })) } catch (_error) {
          metrics.count('own_funds.record_failed')
        }
        // What the reading did show as attestable stays named: prove again under a current root and ask again for it.
        ownFundsRefused(res, 'root_not_known', ownAmountsOf(own, requested), undefined, OWN_FUNDS_ROOT_REFUSED_ERROR)
        return
      }
      const attestation = await signOwnFundsAttestation({
        chainId: params.chainId, proxyContract: params.proxyContract, node: params.operator, subwallet: request.subwallet,
        coins: request.coins, reserveCommitment: request.reserveCommitment, controlNullifier: request.controlNullifier,
        root: request.root, expiryHeight: expiry.height,
      }, params.attestationKey)
      // Evidence first (duty 4): a grant that cannot be recorded is not given.
      try {
        record(decisionLine(request.subwallet, { outcome: 'granted', height: own.height, expiryHeight: expiry.height }))
      } catch (_error) {
        ownFundsUnavailable(res, 'screening_unavailable', 60)
        return
      }
      metrics.count('own_funds.granted')
      res.setHeader('Cache-Control', 'no-store')
      res.send(attestation)
    }
    router.post('/own-funds-attestation', readingLimit, (req: Request, res) => {
      // Express 4 does not catch a rejected handler: every failure is answered here.
      attestOwnFunds(req, res).catch(() => {
        if (!res.headersSent) ownFundsUnavailable(res, 'error', 30)
        else refusedCount('error')
      })
    })
    /**
     * `POST /own-funds-quote` `{subwallet}`: what this node would attest of the sub-wallet's own value now, for the
     * client to size the own part of a return before it proves (a Spending account's own value per denomination,
     * ownFunds.ts). The same gates, readings and transient answers as the attestation; it signs and records nothing.
     */
    const quoteOwnFunds = async (req: Request, res: Response) => {
      metrics.count('own_funds.quote.requests')
      const subwallet = parseQuoteRequest(req.body)
      if (!subwallet) {
        quoteRefusedCount('invalid')
        res.status(400).send({ error: 'Invalid own-funds quote request', code: 'OWN_FUNDS_INVALID' })
        return
      }
      const read = await readOwnFunds(req, res, subwallet, undefined, [], quoteRefusedCount)
      if (!read) return
      // The denominations with a positive attestable amount, sorted, the first MAX_OWN_FUNDS_COINS of them (an attestation
      // carries no more coins than that; the rest is quoted once these have been returned). The reading has no swap running.
      // R1: a coin whose own units the Reserve does not take as own (made units of a coin no market prices) has none and takes no place.
      const amounts = ownAmountsOf(read.own, [...read.own.own.keys()].sort().map(denom => ({ denom })))
        .filter(item => item.amount > 0n).slice(0, MAX_OWN_FUNDS_COINS)
      metrics.count('own_funds.quote.ok')
      res.setHeader('Cache-Control', 'no-store')
      res.send({ height: read.own.height, own: ownBody(amounts) })
    }
    router.post('/own-funds-quote', readingLimit, (req: Request, res) => {
      quoteOwnFunds(req, res).catch(() => {
        if (!res.headersSent) ownFundsUnavailable(res, 'error', 30, quoteRefusedCount)
        else quoteRefusedCount('error')
      })
    })
  }

  // A light node (index mode `none`) traces no funding source: it attests no own funds, and without a tracing RPC it accounts for no sub-wallet
  // either. These routes say so, calmly, so that the client uses a full node (or, for a return, sends it without an own-funds attestation to a
  // node that screens it by its senders). A node on standby says NODE_STANDBY first: it serves no request at all.
  if (light) {
    const lightAnswer = (count: string, error: string): RequestHandler => (_req, res) => {
      if (params.monitor.standby()) {
        metrics.count(`${count}.node_standby`)
        standbyAnswer(res)
        return
      }
      metrics.count(`${count}.node_light`)
      res.setHeader('Cache-Control', 'no-store')
      res.status(503).send({ error, code: NODE_LIGHT_CODE })
    }
    if (!sendersShields) router.get('/shieldable', infoLimit, lightAnswer('shieldable.outcome', NODE_LIGHT_ERROR))
    // A light node that attests own funds (priced by THORNode) serves the own-funds routes above.
    if (!thornodeOwnFunds) {
      const ownFundsError = sendersShields ? NODE_LIGHT_OWN_FUNDS_ERROR : NODE_LIGHT_ERROR
      router.post('/own-funds-attestation', infoLimit, lightAnswer('own_funds.refused', ownFundsError))
      router.post('/own-funds-quote', infoLimit, lightAnswer('own_funds.quote.refused', ownFundsError))
    }
  }

  /**
   * D10: the admission window as the chain showed it at the last reading, and this node's part in it
   * since this process started. Only what the chain shows anyway: the queue, the crank's transactions
   * and the votes with their reasons (a node's screenings of the queue stay in its record and metrics).
   */
  const iso = (ms: number) => new Date(ms).toISOString()
  const admissionInfo = (chain: AdmissionConfig | undefined) => {
    const crank = params.admission?.crank?.status()
    const voter = params.admission?.voter?.status()
    return {
      ...(chain ? {
        pending_count: chain.pending_count, next_release_height: chain.next_release_height,
        effective_delay_blocks: chain.effective_delay_blocks, incident_mode: chain.incident_mode,
        admission_paused: chain.admission_paused, reject_threshold: chain.reject_threshold,
        // D12: whether attested own-funds returns skip the window now (the DAO flag, and the fast path open).
        ...(chain.own_funds_fast_path !== undefined ? { own_funds_fast_path: chain.own_funds_fast_path } : {}),
        ...(chain.own_funds_fast_path_open !== undefined ? { own_funds_fast_path_open: chain.own_funds_fast_path_open } : {}),
      } : {}),
      crank: crank ? {
        enabled: true,
        last_crank: crank.lastCrank
          ? { height: crank.lastCrank.height, at: iso(crank.lastCrank.at), tx: crank.lastCrank.transactionHash } : null,
      } : { enabled: false },
      reject_votes: {
        sender: params.admission?.rejectVoteSender ?? 'off',
        votes_cast: voter?.votesCast ?? 0,
        last_vote: voter?.lastVote
          ? { pending_id: voter.lastVote.pendingId, at: iso(voter.lastVote.at), tx: voter.lastVote.transactionHash } : null,
      },
    }
  }

  /**
   * D16: where this node stands in the rotation of the active set, from the last reading (and the latest churn's event): `state`
   * (`active` or `standby`), `ready` (a relay or heartbeat within the ready window), `active_since` (the height it last joined the
   * set), the next churn's due height and whether it is due, the ready window, `last_move` (its last move into or out of the set
   * that was read from a `churn` event, with the reason for a move out) and this node's last crank. Only for a node that is active
   * or on standby, and only on a build with churn; nothing the chain does not show.
   */
  const churnInfo = (snapshot: NodeSnapshot | undefined) => {
    if (!snapshot || !(snapshot.active || snapshot.standby) || !(snapshot.churn || snapshot.standby)) return undefined
    // The last move read from an event, only while it still describes where the node is: a node that is active last moved in (at the
    // height it joined), one on standby last moved out. A move the monitor remembers from before a churn it could not read is not shown.
    const remembered = params.monitor.lastMove()
    const move = remembered && (snapshot.active ? remembered.to === 'active' && remembered.height === snapshot.activeSince : remembered.to === 'standby')
      ? remembered : undefined
    const crank = params.churn?.crank?.status()
    return {
      state: snapshot.active ? 'active' : 'standby',
      ready: snapshot.ready ?? null,
      active_since: snapshot.activeSince ?? null,
      next_churn_height: snapshot.churn?.next_churn_height ?? null,
      due: snapshot.churn?.due ?? null,
      ready_window_blocks: snapshot.churn?.params.ready_window_blocks ?? null,
      ...(move ? { last_move: { height: move.height, to: move.to, ...(move.reason ? { reason: move.reason } : {}) } } : {}),
      ...(params.churn?.crank ? { crank: {
        last_crank: crank?.lastCrank
          ? { due_height: crank.lastCrank.dueHeight, at: iso(crank.lastCrank.at), tx: crank.lastCrank.transactionHash } : null,
      } } : {}),
    }
  }

  router.get('/node', infoLimit, (req: Request, res) => {
    const snapshot = params.monitor.snapshot()
    const signers = params.signers.map(address => {
      const state = params.monitor.signerState(address)
      return { address, linked: state?.linked ?? false, active: state?.active ?? false }
    })
    const attestation = params.monitor.attestationGate()
    res.setHeader('Cache-Control', 'no-store')
    res.send({
      version: 2,
      software: { ...NODE_SOFTWARE, ...(params.release ? { release: params.release } : {}) },
      chain_id: params.chainId,
      proxy_contract: params.proxyContract,
      node_operator: params.operator,
      // Whether this request arrived over https (req.secure honors TRUST_PROXY_HOPS): the packaged
      // node's own defense in depth (REQUIRE_HTTPS) refuses one that did not before it reaches here,
      // but a build without that refusal, or an operator checking their own nginx, can still see it (audit vn35).
      https: req.secure,
      // D16: `standby` is a registered node with the minimum stake that waits for a churn; `inactive` is any other registered node that is not active.
      status: !snapshot ? 'unknown' : snapshot.active ? 'active' : snapshot.standby ? 'standby' : snapshot.registered ? 'inactive' : 'unregistered',
      ...(snapshot ? {
        node_status: snapshot.status,
        endpoint: snapshot.endpoint,
        last_active_height: snapshot.lastActiveHeight ?? null,
        emergency_exit_open: snapshot.registry.emergencyExitOpen,
        height: snapshot.height,
        // The applied node mimir switches (a build with node mimir): `pause_registrations` refuses
        // registrations only; `incident_mode` lengthens the admission window and gates nothing here.
        ...(snapshot.mimir ? { node_mimir: { ...snapshot.mimir } } : {}),
      } : {}),
      ...(snapshot?.admission || params.admission ? { admission: admissionInfo(snapshot?.admission) } : {}),
      ...(churnInfo(snapshot) ? { churn: churnInfo(snapshot) } : {}),
      relaying: signers.some(signer => params.monitor.signerGate(signer.address).open),
      // REDACTED_NODE_INDEX: where this node's screening history comes from, and what it leaves out in this mode (indexMode.ts); a light node
      // that screens shields by their senders says `shields: 'senders'`, and one that also attests own funds `own_funds: 'thornode'` and the
      // basis it trusts its tracing RPC on (`own_funds_rpc`).
      ...(params.index ? { index: indexInfo({ ...params.index, ownFunds: params.index.ownFunds && (!light || thornodeOwnFunds),
        ...(sendersShields ? { shields: 'senders' as const } : {}) }) } : {}),
      attestation: {
        // A node whose attestations are all degraded attests nothing on a contract that cannot mark them.
        available: attestation.open && params.screener.canServe() && (!alwaysDegraded || (params.degradedAttestations === true && !params.screener.strict())),
        public_key: publicKey,
        // This node's validity, within the contract's own bound.
        max_validity_blocks: Math.min(validityBlocks, snapshot?.registry.maxAttestationValidityBlocks ?? validityBlocks),
      },
      screening: params.screener.describe(),
      // What REDACTED_RPC alone would decide (relay outcomes, strict screening, the attestation height) is
      // confirmed on independent read failovers, or, without one, REDACTED_RPC alone decides it.
      chain_confirmation: {
        mode: (params.independentFailovers ?? 0) > 0 ? 'independent_failover' : 'primary_only',
        failovers: params.independentFailovers ?? 0,
      },
      // D12: own-funds attestations (POST /own-funds-attestation), available while this node can attest and screen.
      // Version 2 (D12c): the request names the shield's `nullifier` and `root` (`control_nullifier`, `root`); version 1
      // took neither, and the contract refuses the v1 and v2 attestations.
      ...(accountingOf && params.ownFunds && (!light || thornodeOwnFunds) ? { own_funds: {
        version: 2, available: attestation.open && params.screener.canServe(),
      } } : {}),
      // Haircut accounting of shields (GET /shieldable): the UI shields what this says, never more.
      ...(accountingOf ? { shield_accounting: {
        version: 1,
        dust: {
          max_credit: accountingOf.dust.maxCredit.toString(), max_per_window: accountingOf.dust.maxPerWindow.toString(),
          window_blocks: accountingOf.dust.windowBlocks,
        },
      } } : {}),
      signers,
    })
  })

  return router
}
