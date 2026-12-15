import { Request, Response, Router } from 'express'
import { createHash, createHmac, randomBytes } from 'node:crypto'

import {
  DEFAULT_SLOT_ESTIMATE_MS, V2NullifierState, V2RelayChainMismatchError, V2RelayExecutor, V2RelayGasPolicyError, V2RelayLookup,
  V2RelayNotAcceptedError, V2RelayOutcomeUnknownError,
  V2RelayPreflightError, V2RelayResult, V2RelayTransactionFailedError,
  V2RegistrationLimitError, V2RegistrationsPausedError, V2RegistrationSponsorUnavailableError,
} from './relayer'
import { noRelayMetrics, V2RelayMetrics } from './metrics'
import { validateV2RelayBundle, validateV2RelayMessage, V2RelayPolicy } from './relayPolicy'
import { V2FeePolicyMismatchError, V2FeePolicyReader, V2ProtocolFeePolicy } from './feePolicy'
import {
  V2NodeLightError, V2OwnFundsRefusedError, V2OwnFundsUnavailableError, V2ScreeningRefusedError, V2ScreeningUnavailableError, V2ShieldHeldBackError,
  V2ShieldsPausedError,
} from './screening/errors'
import { NODE_LIGHT_CODE, NODE_LIGHT_ERROR, NODE_LIGHT_OWN_FUNDS_ERROR } from './indexMode'
import { V2NodeModeRequiredError } from './proxyMode'
import { CLIENT_PRUNE_INTERVAL_MS, clientAddressBucket, clientAddressPrefix, createClientKeys, requestAddress } from './clientKeys'
import { createFailedIntents, FailedIntent, failedIntentOf } from './failedIntents'
import { NODE_STANDBY_CODE, NODE_STANDBY_ERROR } from './node/state'
export { clientAddressBucket } from './clientKeys'

type Clock = () => number

type RelayResponse = { status: number; body: Record<string, unknown>; headers?: Record<string, string> }
type CachedRelay = {
  /** Index of the signer (executor) whose address the proof is bound to. */
  signer: number
  nullifiers: string[]
  /** Each message's proof-free intent, retired when the transaction fails on-chain (not registration). */
  intents: FailedIntent[]
  registration?: boolean
  /** Lowest proof expiry height; after it the transaction can never succeed. */
  expiryHeight?: number
  /** Where a spend by the unknown transaction can first appear (from the executor). */
  nullifierScanFrom?: number
  state: 'pending' | 'unknown' | 'settled'
  completedAt?: number
  response?: RelayResponse
  lastReconciliationAt?: number
  /** When the background sweep last checked this unknown outcome. */
  sweptAt?: number
  reconciliation?: Promise<void>
}

/**
 * Old clients treat 503 as a clean "nothing was submitted" only with this code;
 * `kind` tells new clients why (busy | not_accepted | gas_policy |
 * chain_unavailable | node_mode_required, and in K mode node_state_unknown |
 * screening_unavailable | reading_in_progress).
 */
export const RELAY_NOT_SUBMITTED_CODE = 'RELAY_PREFLIGHT_UNAVAILABLE'
export const RELAY_BUSY_ERROR = 'Relayer is busy. No transaction was submitted.'
export const RELAY_EXPIRED_ERROR =
  'The transaction did not land before its proof expired and can no longer be included. No note was spent.'
export const REGISTRATION_LIMIT_ERROR = 'Too many account creations from this connection today. Try again tomorrow.'
export const RELAY_INTENT_FAILED_ERROR =
  'This action already failed on-chain and cannot be relayed again. Create a new proof to try again. No transaction was submitted.'
export const REGISTRATION_NETWORK_LIMIT_ERROR = 'Too many account creations from this network today. Try again tomorrow.'
/** Node mimir `pause_registrations` (D2): the contract refuses `register_control` until the nodes vote it off. */
export const REGISTRATIONS_PAUSED_ERROR = 'New private accounts are paused by the nodes right now. Try again later. No transaction was submitted.'
/** How long a client waits before asking again while registrations are paused (a node vote lifts it, not a block). */
export const REGISTRATIONS_PAUSED_RETRY_SECONDS = 300
const registrationsPausedResponse = (): RelayResponse => ({
  status: 503, headers: { 'Retry-After': String(REGISTRATIONS_PAUSED_RETRY_SECONDS) },
  body: { error: REGISTRATIONS_PAUSED_ERROR, code: 'REGISTRATIONS_PAUSED' },
})
/** Off mode against a K proxy (proxyMode.ts): this node relays nothing until it restarts in K mode. */
const nodeModeRequiredResponse = (): RelayResponse => {
  const refusal = new V2NodeModeRequiredError()
  return {
    status: 503, headers: { 'Retry-After': String(refusal.retryAfterSeconds) },
    body: { error: refusal.message, code: RELAY_NOT_SUBMITTED_CODE, kind: 'node_mode_required' },
  }
}

const DAY_MS = 86_400_000
/** Chain error text is cut to this length before any regex looks at it. */
const MAX_REASON_SOURCE_CHARS = 4_096
/**
 * A chain reason that means the whole network paused, not this request: while
 * THORChain halts contracts the chain answers "wasm halted: unauthorized". The
 * proxy has no pause of its own, so for a registration a halt or pause is
 * never the client's doing.
 */
const NETWORK_HALT_REASON = /\bhalted?\b|\bpaused?\b/i

const send = (res: Response, response: RelayResponse): void => {
  if (response.headers) res.set(response.headers)
  res.status(response.status).send(response.body)
}

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.min(maximum, Math.max(minimum, Number.isFinite(value) ? value : maximum))

/** A pooled job did not start within its maximum wait; it never ran. */
export class PoolWaitTimeoutError extends Error {
  constructor() {
    super('Pool wait timed out')
    this.name = 'PoolWaitTimeoutError'
  }
}

/**
 * Runs at most `concurrency` jobs at once. Waiting jobs are served round-robin
 * by client, so one address with queued work cannot delay another's turn. A
 * job that has not started within `maxWaitMs` is dropped unrun.
 */
export const createFairPool = (concurrency: number) => {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('Invalid pool concurrency')
  // Map order is the rotation: a served client with more work moves to the end.
  const waiting = new Map<string, Array<() => void>>()
  let active = 0
  let queued = 0
  const pump = () => {
    while (active < concurrency && waiting.size > 0) {
      const [client, jobs] = waiting.entries().next().value as [string, Array<() => void>]
      const start = jobs.shift()!
      waiting.delete(client)
      if (jobs.length > 0) waiting.set(client, jobs)
      queued--
      active++
      start()
    }
  }
  const run = <T>(client: string, job: () => Promise<T>, maxWaitMs?: number): Promise<T> => new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const start = () => {
      if (timer) clearTimeout(timer)
      let work: Promise<T>
      try { work = job() } catch (error) { work = Promise.reject(error) }
      work.then(resolve, reject).finally(() => {
        active--
        pump()
      })
    }
    const jobs = waiting.get(client)
    if (jobs) jobs.push(start)
    else waiting.set(client, [start])
    queued++
    if (maxWaitMs !== undefined) {
      timer = setTimeout(() => {
        const pending = waiting.get(client)
        const index = pending ? pending.indexOf(start) : -1
        if (!pending || index < 0) return
        pending.splice(index, 1)
        if (pending.length === 0) waiting.delete(client)
        queued--
        reject(new PoolWaitTimeoutError())
      }, maxWaitMs)
    }
    pump()
  })
  return { run, stats: () => ({ active, waiting: queued }) }
}

/** The lowest expiry height across the messages, or undefined when any has none. */
export const proofExpiryHeight = (messages: Record<string, unknown>[]): number | undefined => {
  let lowest: number | undefined
  for (const message of messages) {
    const body = Object.values(message)[0] as Record<string, unknown> | undefined
    const expiry = body?.expiry_height
    if (!Number.isSafeInteger(expiry) || Number(expiry) < 1) return undefined
    lowest = lowest === undefined ? Number(expiry) : Math.min(lowest, Number(expiry))
  }
  return lowest
}
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]))
  }
  return value
}
const validHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
const cachedResponse = (entry: CachedRelay): RelayResponse => entry.response ?? {
  status: 409,
  body: { error: 'Relay request is already in progress. Do not submit another transaction.', code: 'RELAY_IN_PROGRESS' },
}

/**
 * Short, printable reason for a preflight the chain rejected: the failing
 * message's own error without the SDK wrapping. Only chain rejections are
 * described; internal relayer errors never leave the process.
 */
export const preflightReason = (message: string): string | undefined => {
  // The trimming below is quadratic on some inputs (a long run of "[" takes
  // seconds at 60k characters); the reason itself is always near the start.
  const text = message.slice(0, MAX_REASON_SOURCE_CHARS).replace(/\s+/g, ' ')
  if (/expires too soon/i.test(text)) return 'The proof expires too soon'
  if (!/failed to execute message|execute wasm contract failed|rpc error/i.test(text)) return undefined
  const indexed = text.match(/message index: \d+: (.*)$/i)
  const reason = (indexed ? indexed[1] : text)
    .replace(/: execute wasm contract failed.*$/i, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/with gas used.*$/i, '')
    .replace(/^.*desc = /i, '')
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, 200)
  return reason || undefined
}

/**
 * A per-client daily allowance, in memory only. A client is known solely by
 * HMAC-SHA256(salt, address bucket); the salt is 32 random bytes that are
 * replaced, and the table dropped, at every UTC day change, so neither an
 * address nor a linkable hash outlives its day. Nothing here is logged or
 * persisted, and the table holds at most `maxClients` clients.
 *
 * The /64s of one IPv6 /48 (clientKeys.ts `clientAddressPrefix`) also share
 * `perNetworkPerDay` (default four clients' worth): a holder of a routed
 * prefix is one network, not up to 65,536 clients (audit). One IPv4 address
 * is one client.
 */
export const createDailyClientAllowance = (options: {
  perDay: number
  /** All IPv6 /64s of one /48 together; at least `perDay`. */
  perNetworkPerDay?: number
  maxClients?: number
  clock?: Clock
  /** Salt source (tests); crypto.randomBytes by default. */
  random?: (size: number) => Buffer
}) => {
  const { perDay } = options
  const perNetworkPerDay = options.perNetworkPerDay ?? Math.min(10_000, perDay * 4)
  const maxClients = options.maxClients ?? 50_000
  if (!Number.isSafeInteger(perDay) || perDay < 1 || perDay > 10_000 ||
      !Number.isSafeInteger(perNetworkPerDay) || perNetworkPerDay < perDay || perNetworkPerDay > 10_000 ||
      !Number.isSafeInteger(maxClients) || maxClients < 1 || maxClients > 1_000_000) {
    throw new Error('Invalid daily client allowance')
  }
  const clock = options.clock ?? Date.now
  const random = options.random ?? randomBytes
  let day: number | undefined
  let salt: Buffer = Buffer.alloc(0)
  let used = new Map<string, number>()
  let networks = new Map<string, number>()
  /** A new UTC day starts with a new salt and empty tables. */
  const rollover = () => {
    const today = Math.floor(clock() / DAY_MS)
    if (today === day) return
    // Best effort: the old salt is overwritten before it is dropped.
    salt.fill(0)
    salt = random(32)
    if (!Buffer.isBuffer(salt) || salt.length !== 32) throw new Error('Invalid daily client allowance salt')
    used = new Map()
    networks = new Map()
    day = today
  }
  const keyOf = (client: string) => createHmac('sha256', salt).update(clientAddressBucket(client)).digest('base64')
  /** The client's IPv6 /48 (domain-separated from client keys); undefined for IPv4. */
  const networkKeyOf = (client: string) => {
    const prefix = clientAddressPrefix(client)
    return prefix === undefined ? undefined : createHmac('sha256', salt).update(`network:${prefix}`).digest('base64')
  }
  const giveBack = (table: Map<string, number>, key: string) => {
    const count = table.get(key) ?? 0
    if (count > 1) table.set(key, count - 1)
    else table.delete(key)
  }
  const secondsUntilTomorrow = () => {
    const now = clock()
    return Math.max(1, Math.ceil(((Math.floor(now / DAY_MS) + 1) * DAY_MS - now) / 1_000))
  }
  return {
    /**
     * Undefined when `client` may start another one today; otherwise why not
     * ('spent'; 'network' when its IPv6 /48 has spent the network allowance;
     * 'full' when a table cannot take another client) and the seconds until
     * the next UTC day.
     */
    refusal(client: string): { reason: 'spent' | 'network' | 'full'; retryAfterSeconds: number } | undefined {
      rollover()
      const count = used.get(keyOf(client))
      const networkKey = networkKeyOf(client)
      const networkCount = networkKey === undefined ? undefined : networks.get(networkKey)
      if ((count === undefined && used.size >= maxClients) ||
          (networkKey !== undefined && networkCount === undefined && networks.size >= maxClients)) {
        return { reason: 'full', retryAfterSeconds: secondsUntilTomorrow() }
      }
      if ((count ?? 0) >= perDay) return { reason: 'spent', retryAfterSeconds: secondsUntilTomorrow() }
      if ((networkCount ?? 0) >= perNetworkPerDay) return { reason: 'network', retryAfterSeconds: secondsUntilTomorrow() }
      return undefined
    },
    /** Counts one for `client` (and its network) today. The returned function gives it back once, on the same day only. */
    take(client: string): () => void {
      rollover()
      const table = used
      const networkTable = networks
      const key = keyOf(client)
      const networkKey = networkKeyOf(client)
      table.set(key, (table.get(key) ?? 0) + 1)
      if (networkKey !== undefined) networkTable.set(networkKey, (networkTable.get(networkKey) ?? 0) + 1)
      let returned = false
      return () => {
        if (returned || table !== used) return
        returned = true
        giveBack(table, key)
        if (networkKey !== undefined) giveBack(networkTable, networkKey)
      }
    },
    /** Drops the previous day's salt and table even when no request arrives. */
    rollover,
    size: () => used.size,
    /** The table's keys: salted hashes only (tests check that nothing else is kept). */
    clientHashes: () => [...used.keys()],
    networkHashes: () => [...networks.keys()],
  }
}

export type V2RelayNodeGate = {
  operator: string
  /** Open while this signer is the operator or a linked relayer of the active node. */
  signerOpen(address: string): boolean
  /**
   * Why a closed signer is closed: `inactive` (the chain says so: the UI moves
   * the action to another node at once), `standby` (D16: the node is registered
   * and waits for a churn: `503 NODE_STANDBY`, nothing submitted, another node
   * takes the action) or `unknown` (node state unreadable: retry later).
   */
  signerClosedReason?(address: string): 'inactive' | 'standby' | 'unknown'
  signerStatus(address: string): { linked: boolean; active: boolean } | undefined
  /**
   * A light node (`REDACTED_NODE_INDEX=none`, indexMode.ts): it traces no funding source and screens no shield, so a relay that carries a
   * `shield_from_subwallet` is answered `503 NODE_LIGHT`, nothing submitted, before any limit is spent. Every other relay is served as always.
   */
  light?: boolean
  /**
   * `senders`: a light node with a tracing RPC, which screens a shield by its senders (screening/shieldSenders.ts) and relays it without an
   * own-funds attestation. A relay that carries a shield is then served, unless the shield carries `own_funds`: that one is `503 NODE_LIGHT`,
   * unless `ownFunds` is `thornode`.
   */
  shields?: 'senders'
  /**
   * `thornode`: such a node also checks own funds (priced by THORNode's pool depths, on a tracing RPC it can trust for them:
   * screening/thornodePrices.ts) and so takes a shield that carries `own_funds`.
   */
  ownFunds?: 'thornode'
  /**
   * False while node mimir `pause_registrations` is 1 (the last node-state
   * reading): a registration is answered REGISTRATIONS_PAUSED before any
   * allowance, rate or queue slot is spent. Absent: never closed here.
   */
  registrationOpen?(): boolean
}

export const RELAY_NODE_INACTIVE_ERROR = 'This relayer node is not active right now. No transaction was submitted.'

export const createV2RelayRouter = (params: {
  /** The primary signer: advertised as relayer_address; sponsors registration. */
  executor: V2RelayExecutor
  /** Optional extra signers, each with its own queue (proofs name one by address). */
  additionalExecutors?: V2RelayExecutor[]
  policy: V2RelayPolicy
  chainId: string
  proxyContract: string
  requestsPerMinute: number
  globalRequestsPerMinute: number
  clock?: Clock
  maxCachedRequests?: number
  completedCacheTtlMs?: number
  /** Blocks after a proof's expiry before an absent transaction counts as expired. */
  expirySettleMarginBlocks?: number
  /** How often unknown outcomes past their proof expiry are checked. */
  unknownSweepMs?: number
  /**
   * Expected signer backlog (its queue plus preflights weighted by the pass
   * rate) at which new requests get "busy" (default 10).
   */
  maxQueueDepth?: number
  /** Expected wait (backlog x smoothed slot time) above which requests get "busy" (default 60 s). */
  maxQueueWaitMs?: number
  /** Unfinished requests per client address before "busy" (default 2). */
  maxPendingPerClient?: number
  /** Concurrent read-only preflights outside the signer queue (default 4). */
  preflightConcurrency?: number
  /** Longest wait for a preflight to start before the request is answered busy (default 20 s). */
  preflightMaxWaitMs?: number
  /** Sponsored registrations one client (IPv4 address or IPv6 /64) may start per UTC day (default 3). */
  registrationsPerClientPerDay?: number
  /** All IPv6 /64s of one /48 together per UTC day (default four clients' worth). */
  registrationsPerNetworkPerDay?: number
  /** Most clients the daily registration table holds (default 50,000); new clients beyond it are refused. */
  maxRegistrationClients?: number
  /** Privacy-safe aggregate metrics (fixed names, numbers only). */
  metrics?: V2RelayMetrics
  /**
   * Private file that keeps the intents of relays that failed on-chain until
   * their proofs expire, across restarts (REDACTED_RELAYER_FAILED_INTENT_JOURNAL).
   * Absent: kept in memory only.
   */
  failedIntentJournal?: string
  /**
   * Current attested fee policy, for a deployment that has one: published as
   * `protocol_fee_policy` on GET /relayer. Absent for legacy deployments.
   */
  readProtocolFeePolicy?: V2FeePolicyReader
  /**
   * K mode (relayer nodes): relays through a signer that is not linked to an
   * active node are refused before anything else, and GET /relayer names the
   * node operator and each signer's link. Absent: exactly the previous router.
   */
  node?: V2RelayNodeGate
  /**
   * Off mode (proxyMode.ts): closed once the proxy answered as a K proxy;
   * every new relay is then `503 {kind: node_mode_required}` before any limit
   * is spent. Absent (K mode): never closed here.
   */
  modeGate?: { open(): boolean }
  /**
   * The chain's current `registration_fee` (the attested config, read live):
   * GET /relayer publishes it while registration is sponsored and the fee is
   * within the operator's cap (`policy.registrationMaxFee`). Above the cap,
   * or without this reader, registration is not offered. Never a startup
   * value: the DAO can raise the fee at once (D2).
   */
  readRegistrationFee?: () => Promise<{ denom: string; amount: string } | undefined>
}): Router => {
  if (
    !Number.isInteger(params.requestsPerMinute) || params.requestsPerMinute < 1 ||
    !Number.isInteger(params.globalRequestsPerMinute) ||
    params.globalRequestsPerMinute < params.requestsPerMinute
  ) {
    throw new Error('Invalid relayer request limit')
  }
  if (
    !params.policy.addressPrefix ||
    !Number.isInteger(params.policy.maxCiphertextBytes) || params.policy.maxCiphertextBytes < 1 ||
    !Number.isInteger(params.policy.maxMessageBytes) || params.policy.maxMessageBytes < 1 ||
    !Number.isInteger(params.policy.maxCalls) || params.policy.maxCalls < 1
  ) {
    throw new Error('Invalid relayer policy')
  }
  const executors = [params.executor, ...(params.additionalExecutors ?? [])]
  const signerIndex = new Map(executors.map((executor, index) => [executor.address, index]))
  if (signerIndex.size !== executors.length || executors.some(executor => !executor.address)) {
    throw new Error('Invalid relayer signers')
  }
  const router = Router()
  const clock = params.clock ?? Date.now
  const metrics = params.metrics ?? noRelayMetrics
  const node = params.node
  const outcome = (name: string) => metrics.count(`relay.outcome.${name}`)
  const maxCachedRequests = params.maxCachedRequests ?? 10_000
  const completedCacheTtlMs = params.completedCacheTtlMs ?? 30 * 60_000
  if (!Number.isSafeInteger(maxCachedRequests) || maxCachedRequests < 1 || maxCachedRequests > 10_000 ||
      !Number.isSafeInteger(completedCacheTtlMs) || completedCacheTtlMs < 1 || completedCacheTtlMs > 24 * 60 * 60_000) {
    throw new Error('Invalid relay outcome cache bounds')
  }
  const expirySettleMarginBlocks = params.expirySettleMarginBlocks ?? 10
  const unknownSweepMs = params.unknownSweepMs ?? 30_000
  if (!Number.isSafeInteger(expirySettleMarginBlocks) || expirySettleMarginBlocks < 1 || expirySettleMarginBlocks > 1_000 ||
      !Number.isSafeInteger(unknownSweepMs) || unknownSweepMs < 1) {
    throw new Error('Invalid relay expiry settlement bounds')
  }
  const maxQueueDepth = params.maxQueueDepth ?? 10
  const maxQueueWaitMs = params.maxQueueWaitMs ?? 60_000
  const maxPendingPerClient = params.maxPendingPerClient ?? 2
  if (!Number.isSafeInteger(maxQueueDepth) || maxQueueDepth < 1 || maxQueueDepth > 1_000 ||
      !Number.isSafeInteger(maxQueueWaitMs) || maxQueueWaitMs < 1_000 || maxQueueWaitMs > 3_600_000 ||
      !Number.isSafeInteger(maxPendingPerClient) || maxPendingPerClient < 1 || maxPendingPerClient > 100) {
    throw new Error('Invalid relay backpressure bounds')
  }
  const preflightConcurrency = params.preflightConcurrency ?? 4
  if (!Number.isSafeInteger(preflightConcurrency) || preflightConcurrency < 1 || preflightConcurrency > 64) {
    throw new Error('Invalid relay preflight concurrency')
  }
  const preflightPool = createFairPool(preflightConcurrency)
  const preflightMaxWaitMs = params.preflightMaxWaitMs ?? 20_000
  if (!Number.isSafeInteger(preflightMaxWaitMs) || preflightMaxWaitMs < 100 || preflightMaxWaitMs > 600_000) {
    throw new Error('Invalid relay preflight wait')
  }
  // Each sponsored registration draws on the sponsor's global daily budget;
  // this bounds one client's share of it. Memory only, keyed by a salted hash.
  const registrationAllowance = createDailyClientAllowance({
    perDay: params.registrationsPerClientPerDay ?? 3,
    perNetworkPerDay: params.registrationsPerNetworkPerDay,
    maxClients: params.maxRegistrationClients,
    clock,
  })
  const registrationRollover = setInterval(() => registrationAllowance.rollover(), 60_000)
  registrationRollover.unref?.()
  // Per signer: admitted requests that have not finished (preflight, queue or
  // inclusion), and those still in the read-only preflight stage. The smoothed
  // share of preflights that pass weights the latter: invalid proofs rarely
  // pass, so a flood of them in preflight barely counts toward a backlog.
  const inFlight = executors.map(() => 0)
  const inPreflight = executors.map(() => 0)
  let preflightPassRate = 1
  // Rate limits, backpressure and the preflight pool know a client only by a
  // keyed hash of its address bucket (IPv4 address or IPv6 /64, clientKeys.ts).
  const clientKeys = createClientKeys({ clock })
  const pendingByClient = new Map<string, number>()
  const busyResponse = (retryAfterSeconds: number): RelayResponse => ({
    status: 503, headers: { 'Retry-After': String(retryAfterSeconds) },
    body: { error: RELAY_BUSY_ERROR, code: RELAY_NOT_SUBMITTED_CODE, kind: 'busy' },
  })
  const slotOf = (signer: number): number => {
    const slot = executors[signer].load?.().slotMs
    return slot !== undefined && Number.isFinite(slot) && slot > 0 ? slot : DEFAULT_SLOT_ESTIMATE_MS
  }
  /** A signer's expected backlog: its queue plus `extra` requests still ahead of it. */
  const signerLoad = (signer: number, extra: number) => {
    const load = executors[signer].load?.()
    const slotMs = slotOf(signer)
    // Past preflight: the executor's queue. Without an executor load report,
    // every admitted request is assumed to be headed for the queue.
    const backlog = (load ? load.queued : inFlight[signer]) + extra
    const full = backlog >= maxQueueDepth || (load !== undefined && backlog * slotMs > maxQueueWaitMs)
    return { backlog, slotMs, full }
  }
  const expectedPreflightBacklog = (signer: number) => inPreflight[signer] * preflightPassRate
  /** Retry-After seconds when the signer's expected backlog is at a cap, else undefined. */
  const queueBusy = (signer: number, extra: number): number | undefined => {
    const { backlog, slotMs, full } = signerLoad(signer, extra)
    if (!full) return undefined
    // Spread retries across the time the current backlog needs to drain.
    const drainMs = backlog * slotMs
    return clamp(Math.ceil((slotMs + Math.random() * Math.max(0, drainMs - slotMs)) / 1_000), 2, 120)
  }
  /** Raised when a request passed preflight but its signer queue filled meanwhile. */
  class QueueBusy extends Error {
    constructor(readonly retryAfterSeconds: number, readonly stage: 'queue' | 'preflight_wait' = 'queue') {
      super(RELAY_BUSY_ERROR)
    }
  }
  const recentGlobalRequests: number[] = []
  const recentRequestsByClient = new Map<string, number[]>()
  const maxClientBuckets = 10_000
  /** Drops the requests that left the one-minute window, and every client left without any. */
  const pruneRateWindow = (now: number) => {
    const cutoff = now - 60_000
    while (recentGlobalRequests.length > 0 && recentGlobalRequests[0] <= cutoff) {
      recentGlobalRequests.shift()
    }
    for (const [bucket, requests] of recentRequestsByClient) {
      while (requests.length > 0 && requests[0] <= cutoff) requests.shift()
      if (requests.length === 0) recentRequestsByClient.delete(bucket)
    }
  }
  // Also without traffic: nothing about a client outlives its window by more than this interval.
  const rateWindowPrune = setInterval(() => pruneRateWindow(clock()), CLIENT_PRUNE_INTERVAL_MS)
  rateWindowPrune.unref?.()
  // Memory only: no plaintext notes, signed bytes, keys or full request bodies.
  // Unknown/in-flight outcomes are never evicted to make room for a rebroadcast.
  const outcomes = new Map<string, CachedRelay>()
  const nullifierOwners = new Map<string, string>()
  // A failed transaction is public with every message and proof: its intents stay retired
  // (whatever proof encoding or bundle carries them) until their expiry heights have passed.
  const failedIntents = createFailedIntents({
    journalPath: params.failedIntentJournal, domain: `${params.chainId}:${params.proxyContract}`,
    onWriteFailed: () => metrics.count('relay.failed_intents.write_failed'),
  })
  /** A definitive on-chain failure: retire the intents first, then free the notes for a fresh proof. */
  const retireFailedIntents = (entry: CachedRelay) => {
    if (!entry.registration) failedIntents.add(entry.intents)
  }
  const releaseNullifiers = (requestKey: string, entry: CachedRelay) => {
    for (const nullifier of entry.nullifiers) {
      if (nullifierOwners.get(nullifier) === requestKey) nullifierOwners.delete(nullifier)
    }
  }
  const recentReconciliations: number[] = []
  let activeReconciliations = 0
  // Read-only: prefers a lookup that can prove absence; never signs or submits.
  const inspect = async (signer: number, transactionHash: string, milliseconds: number): Promise<V2RelayLookup> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const executor = executors[signer]
    const read = async (): Promise<V2RelayLookup> => {
      if (executor.lookup) return executor.lookup(transactionHash)
      const receipt = await executor.reconcile?.(transactionHash)
      return receipt ? { status: 'landed', receipt } : { status: 'unavailable' }
    }
    try {
      return await Promise.race([
        read(),
        new Promise<V2RelayLookup>(resolve => { timer = setTimeout(() => resolve({ status: 'unavailable' }), milliseconds) }),
      ])
    } catch (_error) {
      return { status: 'unavailable' }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  const nullifierState = async (signer: number, entry: CachedRelay, milliseconds: number): Promise<V2NullifierState> => {
    const check = executors[signer].nullifiersUnspent
    if (!check || entry.expiryHeight === undefined) return 'unavailable'
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        check(entry.nullifiers, entry.expiryHeight + expirySettleMarginBlocks, entry.nullifierScanFrom),
        new Promise<V2NullifierState>(resolve => { timer = setTimeout(() => resolve('unavailable'), milliseconds) }),
      ])
    } catch (_error) {
      return 'unavailable'
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  /**
   * Settles an unknown outcome from the chain, read-only. A primary receipt
   * settles it as landed or failed, once an independent read failover (https,
   * another host) shows the same inclusion where one is configured (the
   * executor's lookup). "Expired" needs contract state on the primary at a
   * pinned height past the proof expiry plus the margin, with every nullifier
   * still unspent, and the same on such a failover: the proof can then never
   * be accepted and nothing was spent. A missing receipt alone never settles
   * anything.
   */
  const settleFromChain = async (requestKey: string, entry: CachedRelay, transactionHash: string,
    milliseconds: number): Promise<void> => {
    const outcome = await inspect(entry.signer, transactionHash, milliseconds)
    if (entry.state !== 'unknown') return
    if (outcome.status === 'landed') {
      const receipt = outcome.receipt
      // Unavailable, malformed or unconfirmed receipts keep the guard intact.
      if (!receipt || typeof receipt.transactionHash !== 'string' ||
          receipt.transactionHash.toUpperCase() !== transactionHash.toUpperCase() ||
          !Number.isSafeInteger(receipt.height) || receipt.height < 1 ||
          !Number.isSafeInteger(receipt.code) || receipt.code < 0 || receipt.code > 0xffffffff) return
      entry.state = 'settled'
      entry.completedAt = clock()
      metrics.count(receipt.code === 0 ? 'relay.settled.landed' : 'relay.settled.chain_failed')
      if (receipt.code === 0) {
        entry.response = { status: 200, body: { ok: true, transaction_hash: transactionHash.toUpperCase() } }
      } else {
        entry.response = { status: 422, body: {
          error: 'The private transaction was included but failed on-chain', code: 'RELAY_REJECTED',
          transaction_hash: transactionHash.toUpperCase(), chain_code: receipt.code,
        } }
        // A definitive atomic failure releases the unconsumed note for a
        // fresh, separately reviewed proof, and retires this one's intents.
        // Registration is the exception below: its identical immutable
        // intent can be retried explicitly.
        retireFailedIntents(entry)
        releaseNullifiers(requestKey, entry)
        if (entry.registration && outcomes.get(requestKey) === entry) {
          // Registration's immutable intent can be retried explicitly after
          // a proven atomic failure. This response still reports that failure;
          // it never signs or broadcasts a replacement automatically.
          outcomes.delete(requestKey)
        }
      }
      return
    }
    if (entry.expiryHeight === undefined) return
    const state = await nullifierState(entry.signer, entry, milliseconds)
    if (entry.state !== 'unknown' || state !== 'unspent') return
    // Old clients read this as a plain rejection (never as a confirmation);
    // `kind` tells new clients that a fresh proof is needed.
    entry.state = 'settled'
    entry.completedAt = clock()
    metrics.count('relay.settled.expired')
    entry.response = { status: 422, body: {
      error: RELAY_EXPIRED_ERROR, code: 'RELAY_REJECTED', kind: 'expired',
      transaction_hash: transactionHash.toUpperCase(),
    } }
    releaseNullifiers(requestKey, entry)
  }
  const reconcileUnknown = async (requestKey: string, entry: CachedRelay): Promise<void> => {
    if (entry.reconciliation) return entry.reconciliation
    const transactionHash = entry.response?.body.transaction_hash
    if (entry.state !== 'unknown' || !validHash(transactionHash) ||
        (!executors[entry.signer].reconcile && !executors[entry.signer].lookup)) return
    const startedAt = clock()
    if (entry.lastReconciliationAt !== undefined && startedAt - entry.lastReconciliationAt < 10_000) return
    while (recentReconciliations.length && recentReconciliations[0] <= startedAt - 60_000) {
      recentReconciliations.shift()
    }
    // Status replay is cheap and never signs. Bound even adversarial repeated
    // requests independently of the allowance for new proof simulations.
    if (activeReconciliations >= 2 || recentReconciliations.length >= 30) return
    activeReconciliations++
    recentReconciliations.push(startedAt)
    entry.lastReconciliationAt = startedAt
    const work = async () => {
      try {
        await settleFromChain(requestKey, entry, transactionHash, 10_000)
      } finally {
        activeReconciliations--
      }
    }
    entry.reconciliation = work()
    try { await entry.reconciliation } finally { entry.reconciliation = undefined }
  }

  // Unknown outcomes must not pin notes forever: once the chain is past a
  // request's proof expiry (plus a margin), a bounded background check settles
  // it from the chain even if its client never asks again.
  let sweeping = false
  const sweepExpiredUnknowns = async (): Promise<void> => {
    if (sweeping) return
    const candidates = [...outcomes].filter(([, entry]) => entry.state === 'unknown' &&
      entry.expiryHeight !== undefined && !entry.reconciliation && validHash(entry.response?.body.transaction_hash) &&
      !!executors[entry.signer].nullifiersUnspent && !!executors[entry.signer].height)
    if (candidates.length === 0) return
    sweeping = true
    try {
      // Any signer's node can answer the height; lookups use the entry's own.
      const latest = await executors[candidates[0][1].signer].height!()
      // Least recently checked first, so outcomes that stay unknown can never
      // hold every slot and starve later ones.
      const due = candidates
        .filter(([, entry]) => latest > entry.expiryHeight! + expirySettleMarginBlocks)
        .sort(([, a], [, b]) => (a.sweptAt ?? 0) - (b.sweptAt ?? 0))
      for (const [requestKey, entry] of due.slice(0, 8)) {
        if (entry.state !== 'unknown' || entry.reconciliation) continue
        entry.sweptAt = Date.now()
        const transactionHash = entry.response!.body.transaction_hash as string
        entry.reconciliation = settleFromChain(requestKey, entry, transactionHash, 30_000)
        try { await entry.reconciliation } finally { entry.reconciliation = undefined }
      }
    } catch (_error) {
      // Height unavailable: the next sweep retries.
    } finally {
      sweeping = false
    }
  }
  const sweepTimer = setInterval(() => { void sweepExpiredUnknowns() }, unknownSweepMs)
  sweepTimer.unref?.()
  // Retired intents whose expiry has passed (plus the settlement margin) can never execute: dropped.
  let pruningIntents = false
  const pruneFailedIntents = async (): Promise<void> => {
    const height = executors[0].height
    if (pruningIntents || failedIntents.size() === 0 || !height) return
    pruningIntents = true
    try {
      failedIntents.prune((await height()) - expirySettleMarginBlocks)
    } catch (_error) {
      // Height unavailable: kept until the next check.
    } finally {
      pruningIntents = false
    }
  }
  const intentPruneTimer = setInterval(() => { void pruneFailedIntents() }, unknownSweepMs)
  intentPruneTimer.unref?.()

  const countOutcomes = (state: CachedRelay['state']) => {
    let total = 0
    for (const entry of outcomes.values()) if (entry.state === state) total++
    return total
  }
  const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0)
  metrics.gauge('relay.in_flight', () => total(inFlight))
  metrics.gauge('relay.in_preflight', () => total(inPreflight))
  metrics.gauge('relay.preflight_pass_pct', () => preflightPassRate * 100)
  metrics.gauge('relay.preflight_active', () => preflightPool.stats().active)
  metrics.gauge('relay.preflight_waiting', () => preflightPool.stats().waiting)
  metrics.gauge('relay.outcomes_cached', () => outcomes.size)
  metrics.gauge('relay.outcomes_pending', () => countOutcomes('pending'))
  metrics.gauge('relay.outcomes_unknown', () => countOutcomes('unknown'))
  metrics.gauge('relay.notes_reserved', () => nullifierOwners.size)
  metrics.gauge('relay.failed_intents', () => failedIntents.size())
  metrics.gauge('relay.clients_pending', () => pendingByClient.size)
  metrics.gauge('relay.rate_limited_clients_tracked', () => recentRequestsByClient.size)
  metrics.gauge('relay.registration_clients_today', () => registrationAllowance.size())
  // Signers by index only, never by address.
  executors.forEach((executor, signer) => {
    metrics.gauge(`signer.s${signer}.queued`, () => executor.load?.().queued ?? inFlight[signer])
    metrics.gauge(`signer.s${signer}.slot_ms`, () => executor.load?.().slotMs ?? 0)
  })

  /** Whether sponsored registration is offered, and at what fee: the chain's current one within the cap. */
  const registrationTerms = (fee: { denom: string; amount: string } | undefined) => {
    const cap = params.policy.registrationMaxFee
    return cap && fee && fee.denom === cap.denom && /^[1-9]\d{0,38}$/.test(fee.amount) &&
      BigInt(fee.amount) <= BigInt(cap.amount) ? { denom: fee.denom, amount: fee.amount } : undefined
  }
  const relayerMetadata = (protocolFeePolicy?: V2ProtocolFeePolicy, registrationFee?: { denom: string; amount: string }) => ({
    version: 2,
    chain_id: params.chainId,
    proxy_contract: params.proxyContract,
    relayer_address: params.executor.address,
    ...(protocolFeePolicy === undefined ? {} : { protocol_fee_policy: protocolFeePolicy }),
    minimum_fees: Object.fromEntries(
      [...params.policy.minFees].map(([denom, amount]) => [denom, amount.toString()]),
    ),
    call_relayer_fee_caps: [...(params.policy.callRelayerFeeCaps ?? [])]
      .map(([denom, amount]) => ({ denom, amount: amount.toString() })),
    // Registration is offered only at a fee this sponsor pays now (a client compares it with the chain's).
    sponsored_actions: [...params.policy.sponsoredActions]
      .filter(action => action !== 'register_control' || registrationFee !== undefined).sort(),
    ...(params.policy.sponsoredActions.has('register_control') && registrationFee ? {
      registration_fee: registrationFee,
      registration_sponsor_address: params.executor.address,
    } : {}),
    max_message_bytes: params.policy.maxMessageBytes,
    max_calls: params.policy.maxCalls,
    // Who decides a relay's outcome: an independent https read failover must agree, or REDACTED_RPC alone does.
    ...(params.executor.outcomeConfirmation ? { outcome_confirmation: params.executor.outcomeConfirmation } : {}),
    // Funding + call in one atomic transaction (POST /relay-bundle).
    ...(params.executor.relayBundle ? { bundles: [['transfer_to_subwallet', 'call_subwallet']] } : {}),
    // Several signers: a proof binds one address, so clients pick one before
    // proving. The load hint is the same estimate admission uses.
    ...(executors.length > 1 && !node ? {
      relayers: executors.map((executor, signer) => {
        const { backlog, slotMs, full } = signerLoad(signer, expectedPreflightBacklog(signer))
        return {
          address: executor.address,
          available: !full,
          estimated_wait_seconds: Math.ceil(backlog * slotMs / 1_000),
        }
      }),
    } : {}),
    // K mode (R7): the operator, and every signer with its link, even for one signer.
    ...(node ? {
      node_operator: node.operator,
      relayers: executors.map((executor, signer) => {
        const { backlog, slotMs, full } = signerLoad(signer, expectedPreflightBacklog(signer))
        const status = node.signerStatus(executor.address)
        return {
          address: executor.address,
          available: !full && node.signerOpen(executor.address),
          estimated_wait_seconds: Math.ceil(backlog * slotMs / 1_000),
          linked: status?.linked ?? false,
          active: status?.active ?? false,
        }
      }),
    } : {}),
  })

  /** One bounded live read (5 s); a failure is an error, never a startup value in its place. */
  const bounded = async <T>(pending: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Read timed out')), 5_000)
      })])
    } finally { if (timer) clearTimeout(timer) }
  }
  router.get('/relayer', (_req, res, next) => {
    const readPolicy = params.readProtocolFeePolicy
    const readFee = params.policy.sponsoredActions.has('register_control') && params.policy.registrationMaxFee
      ? params.readRegistrationFee : undefined
    // A legacy deployment without registration sponsorship: exactly the previous answer.
    if (!readPolicy && !readFee) {
      res.send(relayerMetadata())
      return
    }
    void (async () => {
      // The current policy and registration fee, or nothing: never a startup value as a current one.
      let protocolFeePolicy: V2ProtocolFeePolicy | undefined
      if (readPolicy) {
        try {
          protocolFeePolicy = await bounded(readPolicy())
        } catch (_error) {
          res.status(503).send({ error: 'Unable to check the current privacy fee. Please try again.' })
          return
        }
      }
      let registrationFee: { denom: string; amount: string } | undefined
      if (readFee) {
        try {
          registrationFee = registrationTerms(await bounded(readFee()))
        } catch (_error) {
          res.status(503).send({ error: 'Unable to check the current account creation fee. Please try again.' })
          return
        }
      }
      res.setHeader('Cache-Control', 'no-store')
      res.send(relayerMetadata(protocolFeePolicy, registrationFee))
    })().catch(next)
  })

  const admit = async (
    req: Request,
    res: Response,
    request: {
      requestKey: string
      signer: number
      nullifiers: string[]
      /** Proof-free intents of the messages (none for registration). */
      intents: FailedIntent[]
      registration: boolean
      expiryHeight?: number
      messages: Record<string, unknown>[]
      execute: () => Promise<V2RelayResult>
    },
  ): Promise<void> => {
    const { requestKey, signer } = request
    const executor = executors[signer]
    const now = clock()
    for (const [key, entry] of outcomes) {
      if (entry.state === 'settled' && entry.completedAt !== undefined &&
          now - entry.completedAt >= completedCacheTtlMs) {
        outcomes.delete(key)
        releaseNullifiers(key, entry)
      }
    }
    const existing = outcomes.get(requestKey)
    if (existing) {
      await reconcileUnknown(requestKey, existing)
      outcome(`replay_${existing.state}`)
      send(res, cachedResponse(existing))
      return
    }
    const ownerKeys = new Set<string>(request.nullifiers.flatMap((nullifier: string) => {
      const owner = nullifierOwners.get(nullifier)
      return owner ? [owner] : []
    }))
    if (ownerKeys.size) {
      await Promise.all([...ownerKeys].map(async key => {
        const owner = outcomes.get(key)
        if (owner) await reconcileUnknown(key, owner)
      }))
    }
    // Reconciliation yields: another caller may have admitted this exact fresh
    // proof while we waited. Recheck both ownership maps synchronously before
    // reserving anything; there is no await between these checks and insertion.
    const admittedWhileWaiting = outcomes.get(requestKey)
    if (admittedWhileWaiting) {
      outcome(`replay_${admittedWhileWaiting.state}`)
      send(res, cachedResponse(admittedWhileWaiting))
      return
    }
    // An intent that already failed on-chain, in any proof encoding or bundle, until its proof
    // expires (after an exact replay, which is answered with the failure itself above).
    if (request.intents.some(intent => failedIntents.has(intent.key))) {
      outcome('failed_intent')
      res.status(409).send({ error: RELAY_INTENT_FAILED_ERROR, code: 'RELAY_INTENT_FAILED' })
      return
    }
    if (request.nullifiers.some(nullifier => nullifierOwners.has(nullifier))) {
      outcome('conflict')
      res.status(409).send({
        error: 'A different relay request uses the same private note. Check the previous transaction first.',
        code: 'RELAY_CONFLICT',
      })
      return
    }
    // Off mode against a K proxy: nothing more is relayed (screening follows the contract); before any limit is spent.
    if (params.modeGate && !params.modeGate.open()) {
      outcome('node_mode_required')
      send(res, nodeModeRequiredResponse())
      return
    }
    // K mode: a signer that is not linked to an active node cannot relay (the
    // contract would refuse it); answered before any limit is spent.
    if (node && !node.signerOpen(executor.address)) {
      const closed = node.signerClosedReason?.(executor.address) ?? 'inactive'
      if (closed === 'standby') {
        // D16: this node waits on standby for a churn and relays nothing meanwhile; nothing was submitted, another node takes it.
        outcome('node_standby')
        send(res, { status: 503, body: { error: NODE_STANDBY_ERROR, code: NODE_STANDBY_CODE } })
      } else if (closed === 'inactive') {
        // Final for this node: nothing was submitted, another node can take it.
        outcome('node_inactive')
        send(res, { status: 403, body: { error: RELAY_NODE_INACTIVE_ERROR, code: 'NODE_INACTIVE' } })
      } else {
        outcome('node_state_unknown')
        send(res, { status: 503, headers: { 'Retry-After': '30' }, body: {
          error: RELAY_NODE_INACTIVE_ERROR, code: RELAY_NOT_SUBMITTED_CODE, kind: 'node_state_unknown',
        } })
      }
      return
    }
    // A light node screens no shield: nothing is submitted, and the client takes it to a full node (answered before any limit is spent). One that
    // screens shields by their senders takes a shield, but none that carries an own-funds attestation: it checks no own funds.
    // One that also checks own funds itself takes that too.
    const sendersShields = node?.light === true && node.shields === 'senders'
    const thornodeOwnFunds = sendersShields && node.ownFunds === 'thornode'
    if (node?.light === true && request.messages.some(message => Object.prototype.hasOwnProperty.call(message, 'shield_from_subwallet') &&
        (!sendersShields || (!thornodeOwnFunds && Object.prototype.hasOwnProperty.call(message.shield_from_subwallet ?? {}, 'own_funds'))))) {
      outcome('node_light')
      send(res, { status: 503, body: { error: sendersShields ? NODE_LIGHT_OWN_FUNDS_ERROR : NODE_LIGHT_ERROR, code: NODE_LIGHT_CODE } })
      return
    }
    // K mode: node mimir `pause_registrations` refuses registrations only (D2); nothing is spent on them.
    if (request.registration && node?.registrationOpen?.() === false) {
      outcome('registrations_paused')
      send(res, registrationsPausedResponse())
      return
    }
    if (outcomes.size >= maxCachedRequests) {
      let earliestExpiry = Infinity
      for (const entry of outcomes.values()) {
        if (entry.state === 'settled' && entry.completedAt !== undefined) {
          earliestExpiry = Math.min(earliestExpiry, entry.completedAt + completedCacheTtlMs - now)
        }
      }
      outcome('cache_full')
      res.set('Retry-After', String(Number.isFinite(earliestExpiry) ? clamp(Math.ceil(earliestExpiry / 1_000), 1, 3_600) : 60))
      res.status(429).send({ error: 'Relayer outcome cache is full. No new transaction was submitted.' })
      return
    }

    const address = requestAddress(req)
    const client = clientKeys.of(address)
    // A client's sponsored registrations per UTC day: answered before any busy
    // answer (waiting cannot help until tomorrow) and before rate counting.
    // Status replays of an admitted registration were answered above.
    if (request.registration) {
      const refused = registrationAllowance.refusal(address)
      if (refused) {
        res.set('Retry-After', String(refused.retryAfterSeconds))
        if (refused.reason === 'spent') {
          outcome('registration_limit')
          res.status(429).send({ error: REGISTRATION_LIMIT_ERROR, code: 'REGISTRATION_LIMIT' })
        } else if (refused.reason === 'network') {
          outcome('registration_network_limit')
          res.status(429).send({ error: REGISTRATION_NETWORK_LIMIT_ERROR, code: 'REGISTRATION_LIMIT' })
        } else {
          // Far more distinct clients than the global daily budget can serve.
          outcome('registration_clients_full')
          res.status(503).send({ error: new V2RegistrationSponsorUnavailableError().message, code: 'REGISTRATION_SPONSOR_UNAVAILABLE' })
        }
        return
      }
    }
    // Backpressure comes before rate counting and note reservation: a prompt,
    // retryable "nothing was submitted" instead of a wait past client timeouts.
    if ((pendingByClient.get(client) ?? 0) >= maxPendingPerClient) {
      outcome('busy_client')
      send(res, busyResponse(clamp(Math.ceil(slotOf(signer) / 1_000), 2, 60)))
      return
    }
    const queueFull = queueBusy(signer, expectedPreflightBacklog(signer))
    if (queueFull !== undefined) {
      outcome('busy_queue')
      send(res, busyResponse(queueFull))
      return
    }

    // Malformed traffic and exact status replays must not consume the bounded
    // simulation allowance. Every new attempt still receives the normal limits.
    pruneRateWindow(now)
    const clientRequests = recentRequestsByClient.get(client) ?? []
    const bucketsFull = !recentRequestsByClient.has(client) && recentRequestsByClient.size >= maxClientBuckets
    if (
      clientRequests.length >= params.requestsPerMinute ||
      recentGlobalRequests.length >= params.globalRequestsPerMinute ||
      bucketsFull
    ) {
      // Seconds until the oldest counted request leaves the one-minute window.
      const waits = [bucketsFull ? 60_000 : 1_000]
      if (clientRequests.length >= params.requestsPerMinute) {
        waits.push(clientRequests[clientRequests.length - params.requestsPerMinute] + 60_000 - now)
      }
      if (recentGlobalRequests.length >= params.globalRequestsPerMinute) {
        waits.push(recentGlobalRequests[recentGlobalRequests.length - params.globalRequestsPerMinute] + 60_000 - now)
      }
      outcome('rate_limited')
      res.set('Retry-After', String(clamp(Math.ceil(Math.max(...waits) / 1_000), 1, 60)))
      res.status(429).send({ error: 'Relayer is busy' })
      return
    }
    clientRequests.push(now)
    recentRequestsByClient.set(client, clientRequests)
    recentGlobalRequests.push(now)
    // A registration counts from admission on, whatever its outcome: success,
    // unknown, failed on-chain or refused by the node (the sponsor journal
    // keeps all of those in its daily budget too), and a chain rejection in
    // simulation such as an invalid proof (registrations simulate inside the
    // primary signer's queue, so failures occupy the only sponsoring signer).
    // It is given back only when the relayer itself could not act (below).
    const giveBackRegistration = request.registration ? registrationAllowance.take(address) : undefined
    // A request refused as busy after preflight gets its rate allowance back.
    const refundRateAllowance = () => {
      const own = recentRequestsByClient.get(client)
      const ownIndex = own ? own.lastIndexOf(now) : -1
      if (own && ownIndex >= 0) own.splice(ownIndex, 1)
      const globalIndex = recentGlobalRequests.lastIndexOf(now)
      if (globalIndex >= 0) recentGlobalRequests.splice(globalIndex, 1)
    }

    const entry: CachedRelay = {
      signer, nullifiers: [...request.nullifiers], intents: [...request.intents], state: 'pending',
      registration: request.registration, expiryHeight: request.expiryHeight,
    }
    outcomes.set(requestKey, entry)
    for (const nullifier of entry.nullifiers) nullifierOwners.set(nullifier, requestKey)
    inFlight[signer]++
    pendingByClient.set(client, (pendingByClient.get(client) ?? 0) + 1)
    let response: RelayResponse
    try {
      // Read-only checks run in a small fair pool outside the signer queue, so
      // invalid or stale proofs never occupy a signer slot. The queue repeats
      // the final simulation right before signing.
      const { preflight } = executor
      if (preflight && !request.registration) {
        inPreflight[signer]++
        let passed = false
        let started = true
        const preflightAt = clock()
        try {
          await preflightPool.run(client, () => preflight(request.messages), preflightMaxWaitMs)
          passed = true
        } catch (error) {
          if (!(error instanceof PoolWaitTimeoutError)) throw error
          // Never started: nothing was checked, so the pass rate is unchanged.
          started = false
          throw new QueueBusy(clamp(Math.ceil(preflightMaxWaitMs * (0.5 + Math.random() * 0.5) / 1_000), 2, 60), 'preflight_wait')
        } finally {
          inPreflight[signer]--
          if (started) {
            preflightPassRate = preflightPassRate * 0.9 + (passed ? 0.1 : 0)
            metrics.observe('latency.preflight_ms', clock() - preflightAt)
          }
        }
        // The admission estimate may have been optimistic: the signer queue
        // itself never exceeds its caps.
        const queueFullNow = queueBusy(signer, 0)
        if (queueFullNow !== undefined) throw new QueueBusy(queueFullNow)
      }
      const executeAt = clock()
      let result: V2RelayResult
      try {
        result = await request.execute()
      } finally {
        metrics.observe('latency.queue_and_inclusion_ms', clock() - executeAt)
      }
      if (!validHash(result.transactionHash)) throw new Error('Invalid relay result identity')
      response = { status: 200, body: { ok: true, transaction_hash: result.transactionHash.toUpperCase() } }
      entry.state = 'settled'
      outcome('ok')
    } catch (error) {
      if (error instanceof QueueBusy) {
        outcome(error.stage === 'preflight_wait' ? 'busy_preflight_wait' : 'busy_after_preflight')
        response = busyResponse(error.retryAfterSeconds)
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
        giveBackRegistration?.()
      } else if (error instanceof V2RegistrationSponsorUnavailableError) {
        outcome('sponsor_unavailable')
        // The sponsor's budget, balance or journal refused it: nothing was
        // broadcast (or, after a refused re-sign, the day's budget is spent).
        giveBackRegistration?.()
        response = { status: 503, body: { error: error.message, code: 'REGISTRATION_SPONSOR_UNAVAILABLE' } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
      } else if (error instanceof V2RegistrationsPausedError) {
        // Node mimir paused registrations after the last node-state reading: nothing was signed or spent.
        outcome('registrations_paused')
        giveBackRegistration?.()
        response = registrationsPausedResponse()
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2RegistrationLimitError) {
        // This block's registrations stayed full while the relay waited: retry in a few seconds.
        outcome('registration_block_full')
        giveBackRegistration?.()
        response = { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds) }, body: {
          error: error.message, code: RELAY_NOT_SUBMITTED_CODE, kind: 'registration_limit',
        } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2RelayGasPolicyError) {
        outcome('gas_policy_limit')
        giveBackRegistration?.()
        response = { status: 422, body: { error: error.message, code: 'GAS_POLICY_LIMIT' } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
      } else if (error instanceof V2OwnFundsUnavailableError) {
        // D12: a swap of the sub-wallet started after the attestation. Transient, never a refusal: the client asks again once it ended
        // (as for the attestation and the quote); nothing was signed or spent.
        outcome(`own_funds_${error.kind}`)
        response = { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds) }, body: {
          error: error.message, code: 'OWN_FUNDS_UNAVAILABLE', kind: error.kind,
        } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2OwnFundsRefusedError) {
        outcome(`own_funds_${error.kind}`)
        // D12: the shield's own-funds attestation no longer holds at this reading; sent without it, the return waits.
        response = { status: 403, body: { error: error.message, code: 'OWN_FUNDS_REFUSED', kind: error.kind, height: error.height } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
      } else if (error instanceof V2NodeLightError) {
        // The screening hook of a light node met a shield (the answer above is the early one): nothing was signed or spent.
        outcome('node_light')
        giveBackRegistration?.()
        response = { status: 503, body: { error: error.message, code: NODE_LIGHT_CODE } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2ScreeningRefusedError) {
        outcome(`screening_${error.kind}`)
        // Nothing was signed; this node will not serve these addresses. A shield above the
        // shieldable amount says how much may be shielded and why the rest is held back.
        response = { status: 403, body: {
          error: error.message, code: 'SCREENING_REFUSED', kind: error.kind,
          ...(error.detail ? { reason: error.detail } : {}),
          ...(error instanceof V2ShieldHeldBackError ? error.body() : {}),
        } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
      } else if (error instanceof V2ShieldsPausedError) {
        outcome(`shield_${error.kind}`)
        // K-network: the contract's deposit switches refuse shields now; the funds stay in the sub-wallet.
        response = { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds) }, body: {
          error: error.message, code: error.kind === 'deposits_paused' ? 'DEPOSITS_PAUSED' : 'DEPOSIT_CAP_REACHED',
        } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2ScreeningUnavailableError) {
        // `reading_in_progress`: a shield's sub-wallet history is read over several readings; asking again continues it.
        outcome(error.kind)
        response = { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds) }, body: {
          error: error.message, code: RELAY_NOT_SUBMITTED_CODE, kind: error.kind,
        } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2FeePolicyMismatchError) {
        outcome('stale_fee_policy')
        response = { status: 409, body: { error: error.message, code: 'STALE_FEE_POLICY' } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
      } else if (error instanceof V2RelayPreflightError) {
        outcome(error.staleFeePolicy ? 'stale_fee_policy' : error.staleRoot ? 'stale_root' : 'preflight_rejected')
        const reason = preflightReason(error.message)
        // No chain judgment (a read, timeout, gate or journal failure on the
        // relayer's side), or a network-wide halt: nothing the client could
        // have done differently.
        if (!error.staleRoot && (reason === undefined || NETWORK_HALT_REASON.test(reason))) giveBackRegistration?.()
        response = error.staleFeePolicy
          ? { status: 409, body: { error: new V2FeePolicyMismatchError().message, code: 'STALE_FEE_POLICY' } }
          : error.staleRoot
          ? { status: 409, body: { error: 'The proof root expired before relay', code: 'STALE_ROOT' } }
          : { status: 422, body: {
            error: 'The relay preflight failed. No transaction was submitted.', code: 'RELAY_REJECTED',
            ...(reason ? { reason } : {}),
          } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
      } else if (error instanceof V2NodeModeRequiredError) {
        // The proxy answered as a K proxy while this relay waited: nothing was signed.
        outcome('node_mode_required')
        giveBackRegistration?.()
        response = nodeModeRequiredResponse()
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2RelayChainMismatchError) {
        outcome('chain_mismatch')
        // REDACTED_RPC reported another network right before signing: nothing was signed or sent.
        response = { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds) }, body: {
          error: error.message, code: RELAY_NOT_SUBMITTED_CODE, kind: 'chain_unavailable',
        } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
        refundRateAllowance()
      } else if (error instanceof V2RelayNotAcceptedError) {
        outcome('not_accepted')
        // The node refused the signed bytes: nothing is pending, so the notes
        // are free and the identical request may be sent again shortly.
        response = { status: 503, headers: { 'Retry-After': String(error.retryAfterSeconds) }, body: {
          error: error.message, code: RELAY_NOT_SUBMITTED_CODE, kind: 'not_accepted',
        } }
        outcomes.delete(requestKey)
        releaseNullifiers(requestKey, entry)
      } else if (error instanceof V2RelayTransactionFailedError && validHash(error.transactionHash)) {
        outcome('chain_failed')
        response = { status: 422, body: {
          error: error.message, code: 'RELAY_REJECTED',
          transaction_hash: error.transactionHash.toUpperCase(), chain_code: error.chainCode,
        } }
        entry.state = 'settled'
        // No nullifier was consumed on a failed atomic execution. Ordinary
        // products require a fresh reviewed proof: this one's intents are
        // retired first. Registration alone can retry its identical immutable
        // intent in a subsequent explicit request.
        retireFailedIntents(entry)
        releaseNullifiers(requestKey, entry)
        if (entry.registration) outcomes.delete(requestKey)
      } else {
        outcome('unknown')
        response = { status: 202, body: {
          ok: false, code: 'RELAY_OUTCOME_UNKNOWN',
          error: 'The transaction outcome is not yet known. Check its status before trying again.',
          ...(error instanceof V2RelayOutcomeUnknownError && validHash(error.transactionHash)
            ? { transaction_hash: error.transactionHash.toUpperCase() } : {}),
        } }
        entry.state = 'unknown'
        if (error instanceof V2RelayOutcomeUnknownError) entry.nullifierScanFrom = error.nullifierScanFrom
      }
    } finally {
      metrics.observe('latency.admitted_total_ms', clock() - now)
      inFlight[signer]--
      const remaining = (pendingByClient.get(client) ?? 1) - 1
      if (remaining > 0) pendingByClient.set(client, remaining)
      else pendingByClient.delete(client)
    }
    entry.response = response
    entry.completedAt = clock()
    // Store the outcome before replying. A disconnected client or failed HTTP
    // response must never erase a successful or potentially successful execution.
    send(res, response)
  }

  router.post('/relay', async (req, res) => {
    metrics.count('relay.requests.single')
    if (
      !req.body ||
      typeof req.body !== 'object' ||
      Array.isArray(req.body) ||
      Object.keys(req.body).sort().join(',') !== 'msg,relayer_address' ||
      !signerIndex.has(req.body.relayer_address)
    ) {
      outcome('invalid')
      res.status(400).send({ error: 'Invalid relay request' })
      return
    }

    let validated
    try {
      validated = validateV2RelayMessage(req.body.msg, params.policy)
    } catch (_error) {
      outcome('invalid')
      res.status(400).send({ error: 'Invalid relay request' })
      return
    }

    const signer = signerIndex.get(req.body.relayer_address)!
    // Only the primary signer sponsors registration (it holds the journal).
    if (validated.action === 'register_control' && signer !== 0) {
      outcome('invalid')
      res.status(400).send({ error: 'Invalid relay request' })
      return
    }
    // A Groth16 proof can be rerandomized without changing its commitment.
    // Treat that as the same registration, not a new sponsored transaction.
    const identityMessage = validated.action === 'register_control'
      ? { register_control: Object.fromEntries(Object.entries(
        validated.message.register_control as Record<string, unknown>,
      ).filter(([key]) => key !== 'proof')) } : validated.message
    const requestKey = createHash('sha256').update(JSON.stringify(canonical({
      chain: params.chainId, proxy: params.proxyContract,
      relayer: executors[signer].address, msg: identityMessage,
    }))).digest('hex')
    const message = validated.message
    const intent = validated.action === 'register_control' ? undefined : failedIntentOf({
      chainId: params.chainId, proxyContract: params.proxyContract, signer: executors[signer].address, message,
    })
    await admit(req, res, {
      requestKey,
      signer,
      nullifiers: validated.nullifiers,
      intents: intent ? [intent] : [],
      registration: validated.action === 'register_control',
      expiryHeight: proofExpiryHeight([message]),
      messages: [message],
      execute: () => executors[signer].relay(message),
    })
  })

  // Funding + call in one atomic transaction: one block instead of two.
  router.post('/relay-bundle', async (req, res) => {
    metrics.count('relay.requests.bundle')
    const signer = req.body && typeof req.body === 'object' ? signerIndex.get(req.body.relayer_address) : undefined
    const relayBundle = signer === undefined ? undefined : executors[signer].relayBundle
    if (
      signer === undefined ||
      !relayBundle ||
      !req.body ||
      typeof req.body !== 'object' ||
      Array.isArray(req.body) ||
      Object.keys(req.body).sort().join(',') !== 'msgs,relayer_address'
    ) {
      outcome('invalid')
      res.status(400).send({ error: 'Invalid relay request' })
      return
    }
    let validated
    try {
      validated = validateV2RelayBundle(req.body.msgs, params.policy)
    } catch (_error) {
      outcome('invalid')
      res.status(400).send({ error: 'Invalid relay request' })
      return
    }
    const requestKey = createHash('sha256').update(JSON.stringify(canonical({
      chain: params.chainId, proxy: params.proxyContract,
      relayer: executors[signer].address, msgs: validated.messages,
    }))).digest('hex')
    const messages = validated.messages
    // Each component on its own: after a failed bundle neither may be relayed again, alone or bundled.
    const intents = messages.flatMap(message => {
      const intent = failedIntentOf({ chainId: params.chainId, proxyContract: params.proxyContract, signer: executors[signer].address, message })
      return intent ? [intent] : []
    })
    await admit(req, res, {
      requestKey,
      signer,
      nullifiers: validated.nullifiers,
      intents,
      registration: false,
      expiryHeight: proofExpiryHeight(messages),
      messages,
      execute: () => relayBundle(messages),
    })
  })

  return router
}
