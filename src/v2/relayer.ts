import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { fromHex, toUtf8 } from '@cosmjs/encoding'
import { DirectSecp256k1Wallet, EncodeObject } from '@cosmjs/proto-signing'
import { BroadcastTxError, calculateFee, Coin, GasPrice, StdFee, TimeoutError } from '@cosmjs/stargate'
import { createHash } from 'node:crypto'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { noRelayMetrics, V2RelayMetrics } from './metrics'
import {
  assertV2FeeAuthorization, isV2FeeBearingRelay, sameV2ProtocolFeePolicy,
  V2CallFeeQuote, V2CallFeeQuoteReader, V2FeePolicyMismatchError, V2FeePolicyReader, V2ProtocolFeePolicy,
} from './feePolicy'
import { validateV2RegistrationMessage } from './relayPolicy'
import { parseV2Nullifier, parseV2Tree } from './types'
import {
  V2NodeLightError, V2OwnFundsRefusedError, V2OwnFundsUnavailableError, V2ScreeningRefusedError, V2ScreeningUnavailableError, V2ShieldsPausedError,
} from './screening/errors'
import { churnMsg, heartbeatMsg, isUnknownQuery, NodeServiceMessage, nodeServiceMessageOf } from './node/contract'
import { independentFailovers, parseProducerUrl } from './endpoints'
import { V2NodeModeRequiredError } from './proxyMode'
import { pinnedSmartQuery, queryClientOf } from './pinnedQuery'
import {
  createRegistrationSponsorJournal, parseV2RegistrationStatus, REGISTRATION_BLOCK_FULL_TEXT, REGISTRATIONS_PAUSED_TEXT,
  V2RegistrationLimitError, V2RegistrationsPausedError, V2RegistrationSponsorship, V2RegistrationSponsorUnavailableError,
  V2RegistrationStatus,
} from './registrationSponsorship'
import { parseV2RegistrationFee } from './relayPolicy'
export { V2RegistrationLimitError, V2RegistrationsPausedError, V2RegistrationSponsorUnavailableError } from './registrationSponsorship'

export type V2RelayResult = {
  transactionHash: string
  gasUsed: number
  gasLimit: number
}

export type V2RelayExecutor = {
  address: string
  relay(message: Record<string, unknown>): Promise<V2RelayResult>
  /**
   * Several already validated proxy messages in one atomic transaction (one
   * block). Registration is never bundled. If any message fails, none applies.
   */
  relayBundle?(messages: Record<string, unknown>[]): Promise<V2RelayResult>
  /** Read-only lookup of a previously signed hash; never resubmits a transaction. */
  reconcile?(transactionHash: string): Promise<V2RelayReceipt | undefined>
  /**
   * Read-only transaction lookup on the primary node only. `absent` is
   * informational: absence from a transaction index never settles an outcome.
   */
  lookup?(transactionHash: string): Promise<V2RelayLookup>
  /**
   * Contract state on the primary only, read at one pinned height above
   * `aboveHeight`: `unspent` when none of the nullifiers is in the proxy's
   * spent sequence (scanned from `scanFrom`, a lower bound taken before the
   * broadcast). Any doubt is `unavailable`.
   */
  nullifiersUnspent?(nullifiers: string[], aboveHeight: number, scanFrom?: number): Promise<V2NullifierState>
  /** Latest chain height (read-only). */
  height?(): Promise<number>
  /**
   * Who decides an outcome: `independent_failover` when an https read failover
   * on another host must agree before a relay is settled as landed, failed or
   * expired; `primary_only` when none is configured (REDACTED_RPC alone decides).
   */
  outcomeConfirmation?: V2OutcomeConfirmation
  /** Signer queue load for admission control. */
  load?(): V2RelayLoad
  /**
   * Read-only checks before the signer queue (height/expiry, known root,
   * simulation). Never signs; the queue repeats the final simulation.
   * Registration keeps its sponsor-journal flow inside the queue.
   */
  preflight?(messages: Record<string, unknown>[]): Promise<void>
  /**
   * K mode only: `{"node":{"heartbeat":{}}}` from this signer through its own
   * queue (never racing a relay for the account sequence).
   */
  heartbeat?(): Promise<V2RelayResult>
  /**
   * K mode only (D16): `{"node":{"churn":{}}}`, the churn's crank, from this signer through its own queue like the heartbeat:
   * exactly this message, alone, no expiry, fees or screening, at the zero gas price; the gas is the simulation's.
   */
  churn?(): Promise<V2RelayResult>
  /**
   * K mode only: one node-service message this signer may send besides
   * relays (`admit_deposits`, `reject_pending_deposit`), through its own
   * queue like the heartbeat: exact shape, alone, no expiry, fees or
   * screening; the gas is the simulation's.
   */
  nodeMessage?(message: Record<string, unknown>): Promise<V2RelayResult>
}

export type V2RelayLoad = {
  /** Requests waiting for or holding this signer's queue slot. */
  queued: number
  /** Smoothed time one request holds the slot (preflight, signing, inclusion). */
  slotMs: number
}

/** Prior for the slot time before any request completed: one ~6 s block plus preflight. */
export const DEFAULT_SLOT_ESTIMATE_MS = 7_000

export type V2RelayReceipt = {
  transactionHash: string
  height: number
  code: number
}

export type V2NullifierState = 'unspent' | 'spent' | 'too_early' | 'unavailable'

export type V2OutcomeConfirmation = 'independent_failover' | 'primary_only'

export type V2RelayLookup =
  | { status: 'landed'; receipt: V2RelayReceipt }
  | { status: 'absent'; height: number }
  | { status: 'unavailable' }

/** Safe preflight failure: no execute/broadcast has been attempted. */
export class V2RelayGasPolicyError extends Error {
  constructor() {
    super('This transaction needs more gas than the relayer currently allows. No transaction was submitted.')
    this.name = 'RelayGasPolicyError'
  }
}

/** The proxy's StaleFeeAuthorization error text. */
const STALE_FEE_AUTHORIZATION = 'protocol fee authorization is missing or out of date; refresh the fee quote'

/** No broadcast was attempted. Only this stage may authorize a fresh proof. */
export class V2RelayPreflightError extends Error {
  readonly staleRoot: boolean
  /**
   * The chain refused the proof's fee authorization as out of date (a fee
   * update applied after the relayer's own check). Never set by a relayer
   * for a legacy deployment without fee policy (`feeAware` false).
   */
  readonly staleFeePolicy: boolean
  constructor(cause: unknown, feeAware = true) {
    super(cause instanceof Error ? cause.message : 'Relay preflight failed')
    this.name = 'RelayPreflightError'
    this.staleRoot = this.message.toLowerCase().includes('merkle root is not in the retained root history')
    this.staleFeePolicy = feeAware && this.message.includes(STALE_FEE_AUTHORIZATION)
  }
}

/** A mined transaction definitively failed; its hash (and the height it was included at) remain available. */
export class V2RelayTransactionFailedError extends Error {
  constructor(readonly transactionHash: string, readonly chainCode: number, readonly height?: number) {
    super('The private transaction was included but failed on-chain')
    this.name = 'RelayTransactionFailedError'
  }
}

/** Submission may have succeeded. Never turn this into permission to resubmit. */
export class V2RelayOutcomeUnknownError extends Error {
  /**
   * `nullifierScanFrom`: the proxy's next nullifier index observed before the
   * broadcast; a spend by this transaction can only appear at or after it.
   */
  constructor(readonly transactionHash: string, readonly nullifierScanFrom?: number) {
    super('The transaction outcome is not yet known. Check its status before trying again.')
    this.name = 'RelayOutcomeUnknownError'
  }
}

export type V2RelayRejectionReason = 'sequence' | 'mempool_full' | 'tx_too_large' | 'checktx'

/**
 * The node refused the signed bytes (CheckTx or mempool admission), so they
 * never entered a mempool and can never be included. Nothing was submitted.
 */
export class V2RelayNotAcceptedError extends Error {
  constructor(readonly reason: V2RelayRejectionReason) {
    super('The network did not accept the transaction. No transaction was submitted.')
    this.name = 'RelayNotAcceptedError'
  }

  /** Seconds a client should wait before sending the identical request again. */
  get retryAfterSeconds(): number {
    return this.reason === 'mempool_full' ? 30 : 6
  }
}

export class V2RelayStageTimeoutError extends Error {
  constructor() {
    super('Relay stage timed out')
    this.name = 'RelayStageTimeoutError'
  }
}

/**
 * REDACTED_RPC reports another network than REDACTED_CHAIN_ID right before a signature:
 * nothing is signed or handed to it (audit: the signing chain id came from
 * REDACTED_RPC's first status answer and was kept for the life of the process).
 */
export class V2RelayChainMismatchError extends Error {
  constructor() {
    super('The chain RPC of this relayer serves another network right now. No transaction was submitted.')
    this.name = 'RelayChainMismatchError'
  }

  /** Seconds a client should wait before trying again (another node may serve it at once). */
  get retryAfterSeconds(): number {
    return 30
  }
}

/** The "REDACTED_RPC alone decides relay outcomes" warning is logged once per process, not per signer. */
let primaryOnlyWarned = false

/** Startup refusal (fixed text, no values): REDACTED_RPC serves another network than REDACTED_CHAIN_ID. */
export const CHAIN_MISMATCH_REFUSAL = 'Chain: REDACTED_RPC serves another network than REDACTED_CHAIN_ID; refusing to start'

/**
 * The network an RPC's status reports right now, read fresh: cosmjs'
 * getChainId keeps the first answer for the life of the client (audit), so it
 * never decides a signing domain (the relayer, and the operator tool).
 */
export const statusNetwork = async (client: unknown): Promise<string> => {
  const comet = (client as {
    getCometClient?: () => { status(): Promise<{ nodeInfo?: { network?: unknown } }> } | undefined
  } | undefined)?.getCometClient?.()
  if (!comet) throw new Error('The RPC status cannot be read')
  const network = (await comet.status()).nodeInfo?.network
  if (typeof network !== 'string' || !network) throw new Error('The RPC reports no network')
  return network
}

/** Longest wait for the attested fee policy, and for one message's fee check. */
const FEE_CHECK_TIMEOUT_MS = 5_000
/** Longest wait for all fee checks of one request (a bundle, a fresh re-check). */
const FEE_CHECK_TOTAL_TIMEOUT_MS = 10_000

const boundedWait = async <T>(pending: Promise<T>, milliseconds: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new V2RelayStageTimeoutError()), milliseconds)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export type V2BroadcastFailure =
  | { kind: 'sequence'; expected: number; got: number }
  | { kind: 'rejected'; reason: Exclude<V2RelayRejectionReason, 'sequence'> }
  | { kind: 'in_mempool' }
  | { kind: 'no_response' }
  | { kind: 'ambiguous' }

const SEQUENCE_MISMATCH = /account sequence mismatch,? expected (\d+),? got (\d+)/i
// No response was received: connection failures, transport timeouts, gateway
// and rate-limit statuses. Sending identical bytes again is always safe.
const NO_RESPONSE = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|socket hang up|other side closed|aborted due to timeout|\bTimeoutError\b|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET|CLOSED)|Bad status on response: (?:429|5\d\d)/i

const errorText = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause
  return [error.name, error.message, cause?.code, cause?.message].filter(part => typeof part === 'string').join(' ')
}

const isBroadcastTxError = (error: unknown): error is BroadcastTxError =>
  error instanceof BroadcastTxError || (error instanceof Error &&
    typeof (error as BroadcastTxError).code === 'number' &&
    typeof (error as BroadcastTxError).codespace === 'string' && 'log' in error)

/**
 * What a failed broadcast proves. Only a definite node refusal (CheckTx code,
 * full mempool, oversized transaction) means the bytes are in no mempool.
 * Timeouts, lost responses and unclassified errors stay ambiguous.
 */
export const classifyBroadcastFailure = (error: unknown): V2BroadcastFailure => {
  if (isBroadcastTxError(error)) {
    // ErrTxInMempoolCache: the identical bytes are already pending.
    if (error.code === 19) return { kind: 'in_mempool' }
    const sequence = SEQUENCE_MISMATCH.exec(error.log ?? '')
    if (error.code === 32 && sequence) {
      const expected = Number(sequence[1])
      const got = Number(sequence[2])
      if (Number.isSafeInteger(expected) && expected >= 0 && Number.isSafeInteger(got) && got >= 0) {
        return { kind: 'sequence', expected, got }
      }
    }
    return { kind: 'rejected', reason: 'checktx' }
  }
  if (error instanceof V2RelayStageTimeoutError || error instanceof TimeoutError) return { kind: 'ambiguous' }
  const text = errorText(error)
  if (/tx already exists in cache/i.test(text)) return { kind: 'in_mempool' }
  if (/mempool is full/i.test(text)) return { kind: 'rejected', reason: 'mempool_full' }
  if (/tx too large/i.test(text)) return { kind: 'rejected', reason: 'tx_too_large' }
  if (NO_RESPONSE.test(text)) return { kind: 'no_response' }
  return { kind: 'ambiguous' }
}

/** A fixed, value-free class for an upstream failure (metrics only). */
export const upstreamFailureClass = (error: unknown): string => {
  if (error instanceof V2RelayStageTimeoutError || error instanceof TimeoutError) return 'timeout'
  if (isBroadcastTxError(error)) return 'checktx'
  const text = errorText(error)
  if (/aborted due to timeout|TimeoutError|UND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT/i.test(text)) return 'timeout'
  if (/Bad status on response: 429/.test(text)) return 'http_429'
  if (/Bad status on response: 5\d\d/.test(text)) return 'http_5xx'
  if (/Bad status on response: 4\d\d/.test(text)) return 'http_4xx'
  if (NO_RESPONSE.test(text)) return 'network'
  if (/Query failed with|failed to execute message|execute wasm contract failed/i.test(text)) return 'rejected'
  return 'error'
}

/** One read attempt took longer than its own timeout. */
export class V2ReadTimeoutError extends Error {
  constructor() {
    super('Relay read timed out')
    this.name = 'ReadTimeoutError'
  }
}

const withTimeout = async <T>(pending: Promise<T>, milliseconds: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new V2ReadTimeoutError()), milliseconds)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Worth another read attempt: timeouts, lost connections, rate limits, 5xx
 * and node-side internal errors. Contract/ABCI rejections are deterministic.
 */
export const isTransientReadError = (error: unknown): boolean =>
  error instanceof V2ReadTimeoutError ||
  ['timeout', 'http_429', 'http_5xx', 'network'].includes(upstreamFailureClass(error)) ||
  /"code":\s*-32603/.test(errorText(error))

/**
 * Gives a cosmjs client's HTTP transport a real abort timeout (it has none by
 * default), so an abandoned call cannot hold a socket for minutes. Changes
 * nothing when the client does not have the expected shape.
 */
export const applyTransportTimeout = (target: unknown, milliseconds: number): boolean => {
  const transport = (target as { cometClient?: { client?: { timeout?: unknown; execute?: unknown } } } | undefined)
    ?.cometClient?.client
  if (!transport || typeof transport.execute !== 'function' || !('timeout' in transport) ||
      transport.timeout !== undefined) return false
  transport.timeout = milliseconds
  return true
}

const delay = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))

/**
 * Optional read-only failover endpoints (comma-separated). HTTPS only, except
 * plain HTTP to this host. Never carries credentials.
 */
export const K_MODE_GAS_PRICE_REFUSAL = 'K mode: REDACTED_RELAYER_GAS_PRICE must be 0rune (sponsored relays and heartbeats pay no gas)'

/** Exactly zero, in RUNE: the only gas price a node (K mode) may sign with. */
export const isZeroRunePrice = (price: GasPrice): boolean => price.denom === 'rune' && /^0+$/.test(price.amount.atomics)

/** HTTPS; plain HTTP to this host only with REDACTED_RELAYER_READ_FAILOVER_RPCS_ALLOW_LOOPBACK_HTTP=true (endpoints.ts). */
export const parseReadFailoverRpcs = (value: string | undefined, allowLoopbackHttp = false): string[] => {
  const urls = (value ?? '').split(',').map(item => item.trim()).filter(Boolean)
  if (urls.length > 8) throw new Error('Invalid REDACTED_RELAYER_READ_FAILOVER_RPCS')
  return urls.map(item => {
    parseProducerUrl(item, 'REDACTED_RELAYER_READ_FAILOVER_RPCS', { allowLoopbackHttp })
    return item
  })
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex').toUpperCase()

/** A receipt whose transaction bytes hash to the requested identity. */
const verifiedReceipt = (result: unknown, transactionHash: string): V2RelayReceipt | undefined => {
  const value = result as { hash?: unknown; tx?: unknown; height?: unknown; code?: unknown } | null | undefined
  const expected = transactionHash.toUpperCase()
  if (!value || typeof value.hash !== 'string' || value.hash.toUpperCase() !== expected ||
      !(value.tx instanceof Uint8Array) || sha256Hex(value.tx) !== expected ||
      !Number.isSafeInteger(value.height) || Number(value.height) < 1 ||
      !Number.isSafeInteger(value.code) || Number(value.code) < 0 || Number(value.code) > 0xffffffff) return undefined
  return { transactionHash: expected, height: Number(value.height), code: Number(value.code) }
}

const bankAmount = (value: unknown): bigint => {
  // Cosmos SDK bank coins use 256-bit integers, unlike CosmWasm's u128 coins.
  if (typeof value !== 'string' || value.length > 78 || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new Error('Invalid relayer bank balance')
  }
  const amount = BigInt(value)
  if (amount.toString() !== value || amount > (1n << 256n) - 1n) {
    throw new Error('Invalid relayer bank balance')
  }
  return amount
}

export const assertV2RelayerFeeBalance = (required: Coin, balance: unknown): void => {
  if (!balance || typeof balance !== 'object' || Array.isArray(balance) ||
      (balance as Coin).denom !== required.denom) {
    throw new Error('Invalid relayer bank balance')
  }
  if (bankAmount((balance as Coin).amount) < bankAmount(required.amount)) {
    throw new Error('Relayer account has insufficient transaction fees')
  }
}

export const assertV2RelayExpiry = (
  message: Record<string, unknown>,
  currentHeight: number,
  minimumFutureBlocks: number,
): void => {
  if (Object.prototype.hasOwnProperty.call(message, 'register_control')) {
    validateV2RegistrationMessage(message)
    return
  }
  if (!Number.isSafeInteger(currentHeight) || currentHeight < 1) {
    throw new Error('Invalid current chain height')
  }
  if (!Number.isSafeInteger(minimumFutureBlocks) || minimumFutureBlocks < 1) {
    throw new Error('Invalid relayer expiry margin')
  }
  const actions = Object.values(message)
  if (actions.length !== 1 || !actions[0] || typeof actions[0] !== 'object' || Array.isArray(actions[0])) {
    throw new Error('Invalid relay message')
  }
  const expiry = (actions[0] as Record<string, unknown>).expiry_height
  if (!Number.isSafeInteger(expiry) || Number(expiry) < currentHeight + minimumFutureBlocks) {
    throw new Error('Relay proof expires too soon')
  }
}

const parsePositiveInteger = (value: string | undefined, fallback: number, name: string): number => {
  if (value === undefined || value === '') return fallback
  if (!/^\d+$/.test(value)) throw new Error(`Invalid ${name}`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Invalid ${name}`)
  return parsed
}

const parseMultiplier = (value: string | undefined): number => {
  if (value === undefined || value === '') return 1.3
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) throw new Error('Invalid REDACTED_RELAYER_GAS_MULTIPLIER')
  const parsed = Number(value)
  if (parsed < 1 || parsed > 2) throw new Error('Invalid REDACTED_RELAYER_GAS_MULTIPLIER')
  return parsed
}

export const createCosmjsV2Relayer = async (config: {
  rpc: string
  proxyContract: string
  privateKey: string
  prefix: string
  gasPrice: string
  maxSimulatedGas?: string
  gasMultiplier?: string
  minExpiryBlocks?: string
  chainId?: string
  registrationSponsorship?: V2RegistrationSponsorship
  /**
   * The current attested fee policy of a deployment that has one. Present:
   * every fee-bearing message's authorization is checked against it (the one
   * fee rule, feePolicy.ts) in preflight and again in the queue before
   * simulation. Absent (a legacy deployment): no fee reads and no fee
   * checks, exactly as before.
   */
  readProtocolFeePolicy?: V2FeePolicyReader
  /** The attested proxy's `quote_call_fees`: a call's exact protocol fees. */
  readCallFeeQuote?: V2CallFeeQuoteReader
  /** Trusted runtime-only gate; never accepted from an HTTP relay request. */
  beforeBroadcast?: (transaction: Uint8Array) => Promise<void>
  /**
   * K mode: screens every address a relay involves, in preflight and again
   * in the queue, next to the fee checks. Absent: nothing is screened (as before).
   */
  screen?: (messages: Record<string, unknown>[]) => Promise<void>
  /**
   * Off mode (proxyMode.ts): false once the proxy answered as a K proxy. No
   * relay is read, simulated or signed after that (V2NodeModeRequiredError),
   * in preflight or in the queue. Absent in K mode (the node screens).
   */
  relayOpen?: () => boolean
  /** K mode: this signer may send the node heartbeat (`heartbeat()`). */
  nodeHeartbeat?: boolean
  /** K mode (D16): this signer may send the churn's crank (`churn()`), as it may send the heartbeat. */
  nodeChurn?: boolean
  /** K mode: the other node-service messages this signer may send (`nodeMessage()`): the admission crank, reject votes. */
  nodeMessages?: ReadonlyArray<Exclude<NodeServiceMessage, 'heartbeat' | 'churn'>>
  /** False: a signer for node-service messages only (the operator's reject votes); it relays nothing. */
  relays?: boolean
  /** Time source for load measurement (tests and the load harness). */
  clock?: () => number
  /** Privacy-safe aggregate metrics (fixed names, numbers only). */
  metrics?: V2RelayMetrics
  /** Read-only failover endpoints tried after `rpc`; broadcasts use `rpc` only. */
  readRpcs?: string[]
  /** Per-attempt timeout for status, account, balance, root and transaction reads (8 s). */
  readTimeoutMs?: number
  /** Per-attempt timeout for simulations (12 s). */
  simulateTimeoutMs?: number
  /** Delays before the second and third read attempts (tests shorten them). */
  readRetryDelaysMs?: number[]
  /** Delays before re-sending identical bytes after no response (tests shorten them). */
  resendDelaysMs?: number[]
  /** How often the next block is looked for while a registration waits out a full block (tests shorten it). */
  blockPollMs?: number
  /**
   * How long an inclusion the primary reported waits for an independent read
   * failover to show it too (20 s; then the outcome stays unknown and the
   * relay's status is reconciled later), and how often it looks (1 s).
   */
  confirmWaitMs?: number
  confirmPollMs?: number
}): Promise<V2RelayExecutor> => {
  if (!/^[0-9a-f]{64}$/.test(config.privateKey)) throw new Error('Invalid REDACTED_RELAYER_KEY')
  // REDACTED_CHAIN_ID is the signing domain: every signature names it, never what REDACTED_RPC reports (audit).
  if (!config.rpc || !config.proxyContract || !config.prefix || !config.gasPrice || !config.chainId) {
    throw new Error('Incomplete relayer configuration')
  }
  const chainId = config.chainId
  const maxSimulatedGas = parsePositiveInteger(
    config.maxSimulatedGas,
    2_000_000,
    'REDACTED_RELAYER_MAX_SIMULATED_GAS',
  )
  const multiplier = parseMultiplier(config.gasMultiplier)
  const minExpiryBlocks = parsePositiveInteger(
    config.minExpiryBlocks,
    5,
    'REDACTED_RELAYER_MIN_EXPIRY_BLOCKS',
  )
  const gasPrice = GasPrice.fromString(config.gasPrice)
  // A node signer (K mode: it screens and sends heartbeats and the churn's crank) must relay every free action without a
  // relayer fee, so it signs only zero-fee transactions, however it was started (audit: only the
  // release bootstrap pinned 0rune; `npm run start-api` paid gas at any configured price).
  const nodeMessages = new Set<NodeServiceMessage>([
    ...(config.nodeHeartbeat ? ['heartbeat' as const] : []), ...(config.nodeChurn ? ['churn' as const] : []), ...(config.nodeMessages ?? []),
  ])
  if (config.nodeMessages?.some(kind => !['admit_deposits', 'reject_pending_deposit'].includes(kind))) {
    throw new Error('Invalid node-service messages')
  }
  const relays = config.relays !== false
  if ((nodeMessages.size > 0 || config.screen !== undefined) && !isZeroRunePrice(gasPrice)) {
    throw new Error(K_MODE_GAS_PRICE_REFUSAL)
  }
  const wallet = await DirectSecp256k1Wallet.fromKey(fromHex(config.privateKey), config.prefix)
  const account = (await wallet.getAccounts())[0]
  if (!account) throw new Error('Relayer key has no account')
  const readTimeoutMs = config.readTimeoutMs ?? 8_000
  const simulateTimeoutMs = config.simulateTimeoutMs ?? 12_000
  const readRetryDelaysMs = config.readRetryDelaysMs ?? [250, 750]
  const resendDelaysMs = config.resendDelaysMs ?? [1_000, 3_000]
  for (const value of [readTimeoutMs, simulateTimeoutMs, ...readRetryDelaysMs, ...resendDelaysMs]) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 60_000) throw new Error('Invalid relayer read timing')
  }
  const readUrls = [...new Set((config.readRpcs ?? []).filter(url => url && url !== config.rpc))]
  const confirmWaitMs = config.confirmWaitMs ?? 20_000
  const confirmPollMs = config.confirmPollMs ?? 1_000
  if (!Number.isSafeInteger(confirmWaitMs) || confirmWaitMs < 0 || confirmWaitMs > 120_000 ||
      !Number.isSafeInteger(confirmPollMs) || confirmPollMs < 1 || confirmPollMs > 10_000) {
    throw new Error('Invalid relayer read timing')
  }
  const client = await SigningCosmWasmClient.connectWithSigner(config.rpc, wallet, { gasPrice })
  const transportTimeoutMs = Math.max(readTimeoutMs, simulateTimeoutMs) + 5_000
  applyTransportTimeout(client, transportTimeoutMs)
  const sponsor = config.registrationSponsorship
    ? createRegistrationSponsorJournal(config.registrationSponsorship,
      `${chainId}:${config.proxyContract}:${account.address}`)
    : undefined
  if (sponsor && gasPrice.denom !== sponsor.maxFee.denom) {
    throw new Error('Registration sponsor network fee denomination must match its budget')
  }

  const metrics = config.metrics ?? noRelayMetrics
  // Counts each upstream call by kind and outcome class; never records values.
  const rpc = <T>(kind: string, pending: Promise<T>): Promise<T> => pending.then(value => {
    metrics.count(`rpc.${kind}.ok`)
    return value
  }, error => {
    metrics.count(`rpc.${kind}.${upstreamFailureClass(error)}`)
    throw error
  })

  // Read targets: the primary, then optional read-only failovers, connected
  // and checked on first use. Failovers may answer status/height, balance,
  // root and simulation reads only. Signing and broadcasting stay on the
  // primary, and so does every read that decides an outcome (transaction
  // lookups, nullifier state); the independent failovers (https, another host)
  // must then agree before a relay is settled (audit: REDACTED_RPC alone decided).
  type Failover = { url: string; client?: SigningCosmWasmClient; ready?: Promise<SigningCosmWasmClient | undefined>; disabled?: boolean }
  const failovers: Failover[] = readUrls.map(url => ({ url }))
  const confirmers = failovers.filter(failover => independentFailovers(config.rpc, [failover.url]).length === 1)
  const outcomeConfirmation: V2OutcomeConfirmation = confirmers.length ? 'independent_failover' : 'primary_only'
  metrics.gauge('rpc.confirmers', () => confirmers.filter(confirmer => !confirmer.disabled).length)
  let chainMismatchLogged = false
  const connectFailover = (target: Failover): Promise<SigningCosmWasmClient | undefined> => {
    if (target.client) return Promise.resolve(target.client)
    target.ready ??= (async () => {
      const connected = await SigningCosmWasmClient.connectWithSigner(target.url, wallet, { gasPrice })
      applyTransportTimeout(connected, transportTimeoutMs)
      // A failover must serve the same chain: checked once, before first use.
      const served = await connected.getChainId()
      if (served !== chainId) {
        target.disabled = true
        metrics.count('rpc.failover.chain_mismatch')
        if (!chainMismatchLogged) {
          chainMismatchLogged = true
          console.warn('Relayer: a read failover endpoint serves a different chain and is not used')
        }
        return undefined
      }
      target.client = connected
      return connected
    })().finally(() => {
      // A connection failure is retried on a later read; a wrong chain is not.
      if (!target.client && !target.disabled) target.ready = undefined
    })
    return target.ready
  }
  /**
   * Whether an independent read failover shows this receipt too: the same
   * transaction (its bytes hash to the hash), at the same height with the same
   * code. `confirmed` with no independent failover configured (REDACTED_RPC alone
   * decides then: GET /relayer says so); `contradicted` when one shows
   * another inclusion; `unconfirmed` when none shows it (yet).
   */
  const confirmReceipt = async (receipt: V2RelayReceipt): Promise<'confirmed' | 'unconfirmed' | 'contradicted'> => {
    if (!confirmers.length) return 'confirmed'
    for (const confirmer of confirmers) {
      if (confirmer.disabled) continue
      const connected = await withTimeout(connectFailover(confirmer), readTimeoutMs).catch(() => undefined)
      if (!connected) continue
      let found: V2RelayReceipt | undefined
      try {
        found = verifiedReceipt(await withTimeout(connected.getTx(receipt.transactionHash.toUpperCase()), readTimeoutMs),
          receipt.transactionHash)
      } catch (_error) {
        metrics.count('rpc.confirm.unavailable')
        continue
      }
      if (!found) continue
      if (found.height === receipt.height && found.code === receipt.code) return 'confirmed'
      metrics.count('rpc.confirm.contradicted')
      return 'contradicted'
    }
    return 'unconfirmed'
  }
  /** confirmReceipt, looking again every `confirmPollMs` for up to `waitMs` (a failover's index may trail a block). */
  const confirmInclusion = async (receipt: V2RelayReceipt, waitMs: number): Promise<'confirmed' | 'unconfirmed' | 'contradicted'> => {
    const until = Date.now() + waitMs
    for (;;) {
      const verdict = await confirmReceipt(receipt)
      if (verdict !== 'unconfirmed' || Date.now() + confirmPollMs > until) return verdict
      await delay(confirmPollMs)
    }
  }

  // cosmjs' own inclusion polling calls this.getTx on the primary; keep the
  // unwrapped method for explicit lookups before it is made tolerant below.
  const rawGetTx = typeof client.getTx === 'function' ? client.getTx.bind(client) : undefined
  const primaryGetTx = (hash: string) => (rawGetTx ?? client.getTx.bind(client))(hash)

  /**
   * One read with a per-attempt timeout; transient failures (timeouts, lost
   * connections, 429/5xx, node-side errors) are retried with backoff, on the
   * next usable failover unless `primaryOnly`. Deterministic errors, such as
   * a contract rejection during simulation, are returned at once.
   */
  const read = async <T>(kind: string, call: (target: SigningCosmWasmClient) => Promise<T>, options: {
    timeoutMs?: number; attempts?: number; primaryOnly?: boolean
  } = {}): Promise<T> => {
    const attempts = options.attempts ?? 3
    const timeoutMs = options.timeoutMs ?? readTimeoutMs
    let lastError: unknown
    // The primary first; each retry moves on to the next usable failover. A
    // failover that cannot connect or serves another chain is skipped without
    // spending an attempt; the primary always comes round again.
    let position = 0
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        metrics.count(`rpc.${kind}.retry`)
        await delay((readRetryDelaysMs[attempt - 1] ?? readRetryDelaysMs[readRetryDelaysMs.length - 1]) +
          Math.floor(Math.random() * 100))
      }
      let target: SigningCosmWasmClient | undefined
      while (!target) {
        const usable = options.primaryOnly ? [] : failovers.filter(failover => !failover.disabled)
        const slot = position++ % (usable.length + 1)
        if (slot === 0) {
          target = client
        } else {
          metrics.count(`rpc.${kind}.failover`)
          target = await withTimeout(connectFailover(usable[slot - 1]), timeoutMs).catch(() => undefined)
          if (!target) metrics.count('rpc.failover.unavailable')
        }
      }
      try {
        const value = await withTimeout(call(target), timeoutMs)
        metrics.count(`rpc.${kind}.ok`)
        return value
      } catch (error) {
        lastError = error
        metrics.count(`rpc.${kind}.${upstreamFailureClass(error)}`)
        if (!isTransientReadError(error)) throw error
      }
    }
    throw lastError
  }

  /** The network the primary reports right now (statusNetwork: read fresh, never cosmjs' first answer). */
  const primaryNetwork = (): Promise<string> => statusNetwork(client)
  /** Before every signature: the primary serves REDACTED_CHAIN_ID, or nothing is signed or handed to it. */
  const assertPrimaryNetwork = async (): Promise<void> => {
    const network = await boundedWait(read('chain_id', () => primaryNetwork(), { primaryOnly: true }), 30_000)
    if (network !== chainId) {
      metrics.count('rpc.primary.chain_mismatch')
      throw new V2RelayChainMismatchError()
    }
  }
  // Refuse to start on a primary that reports another network (fixed text: the values are configuration).
  if (await boundedWait(read('chain_id', () => primaryNetwork(), { primaryOnly: true }), 30_000) !== chainId) {
    throw new Error(CHAIN_MISMATCH_REFUSAL)
  }

  // Inclusion polling (inside cosmjs broadcastTx) must survive a transient
  // failed lookup: treat it as "not yet found" and poll the primary again.
  // A found result counts only when its bytes hash to the hash polled for, like every other
  // receipt (audit: the polled result was taken as it came); anything else is "not yet found".
  if (rawGetTx) {
    (client as unknown as { getTx: (hash: string) => Promise<unknown> }).getTx = async (hash: string) => {
      let result: unknown
      try {
        result = await read('tx_poll', () => rawGetTx(hash), { attempts: 2, timeoutMs: 5_000, primaryOnly: true })
      } catch (_error) {
        metrics.count('rpc.tx_poll.tolerated')
        return null
      }
      if (result === null || result === undefined) return null
      if (!verifiedReceipt(result, hash)) {
        metrics.count('rpc.tx_poll.unverified')
        return null
      }
      return result
    }
  }

  /** The primary's verified receipt, only once an independent failover (where configured) shows the same one. */
  const reconcile = async (transactionHash: string): Promise<V2RelayReceipt | undefined> => {
    if (!/^[0-9a-f]{64}$/i.test(transactionHash)) return undefined
    let receipt: V2RelayReceipt | undefined
    try {
      receipt = verifiedReceipt(await boundedWait(read('tx_lookup', () => primaryGetTx(transactionHash.toUpperCase()),
        { timeoutMs: 5_000, primaryOnly: true }), 5_000), transactionHash)
    } catch (_error) { return undefined }
    if (!receipt) return undefined
    return await boundedWait(confirmReceipt(receipt), 30_000).catch(() => 'unconfirmed') === 'confirmed' ? receipt : undefined
  }

  const height = async (): Promise<number> => {
    const latest = await boundedWait(read('status', target => target.getHeight()), 30_000)
    if (!Number.isSafeInteger(latest) || latest < 1) throw new Error('Invalid chain height')
    return latest
  }

  const lookup = async (transactionHash: string): Promise<V2RelayLookup> => {
    if (!/^[0-9a-f]{64}$/i.test(transactionHash)) return { status: 'unavailable' }
    try {
      const found = await boundedWait(read('tx_lookup', async () => {
        const observedHeight = await client.getHeight()
        if (!Number.isSafeInteger(observedHeight) || observedHeight < 1) throw new Error('Invalid chain height')
        const result = await primaryGetTx(transactionHash.toUpperCase())
        if (result === null || result === undefined) return { status: 'absent', height: observedHeight } as V2RelayLookup
        const receipt = verifiedReceipt(result, transactionHash)
        return (receipt ? { status: 'landed', receipt } : { status: 'unavailable' }) as V2RelayLookup
      }, { timeoutMs: 10_000, primaryOnly: true }), 30_000)
      // Landed (or failed) only once an independent failover shows the same inclusion.
      if (found.status !== 'landed') return found
      return await boundedWait(confirmReceipt(found.receipt), 30_000) === 'confirmed' ? found : { status: 'unavailable' }
    } catch (_error) { return { status: 'unavailable' } }
  }

  // A proxy smart query answered at exactly `atHeight` by `target` (pinnedQuery.ts). A node
  // (or load-balanced backend) that has not reached it refuses instead of
  // answering from older state.
  const pinnedProxyQuery = async (query: Record<string, unknown>, atHeight: number,
    target: SigningCosmWasmClient = client): Promise<unknown> => {
    const queryClient = queryClientOf(target)
    if (!queryClient) throw new Error('Pinned contract queries are unavailable')
    return pinnedSmartQuery(queryClient, config.proxyContract, query, atHeight)
  }

  /**
   * One target's view of the proxy's spent sequence at one pinned height above
   * `aboveHeight` (its own latest height): contiguous pages from `scanFrom`,
   * every entry below the tree's count at that height, or `unavailable`.
   */
  const scanNullifiers = async (target: SigningCosmWasmClient, wanted: ReadonlySet<string>, aboveHeight: number,
    scanFrom: number | undefined, primaryOnly: boolean): Promise<V2NullifierState> => {
    const atHeight = primaryOnly
      ? await read('status', reader => reader.getHeight(), { primaryOnly: true })
      : await withTimeout(target.getHeight(), readTimeoutMs)
    if (!Number.isSafeInteger(atHeight) || atHeight <= aboveHeight) return 'too_early'
    const pinned = (query: Record<string, unknown>) => primaryOnly
      ? read('nullifier_state', () => pinnedProxyQuery(query, atHeight), { primaryOnly: true })
      : withTimeout(pinnedProxyQuery(query, atHeight, target), readTimeoutMs)
    // Every spend up to this height has an index below `end`.
    const end = parseV2Tree(await pinned({ tree: {} })).next_nullifier_index
    let next = scanFrom ?? 0
    if (next > end) return 'unavailable'
    for (let page = 0; next < end; page++) {
      if (page >= 200) return 'unavailable'
      const response = await pinned({ nullifiers: { ...(next > 0 ? { start_after: next - 1 } : {}), limit: 500 } }) as
        { nullifiers?: unknown } | undefined
      if (!response || !Array.isArray(response.nullifiers) || response.nullifiers.length === 0) return 'unavailable'
      for (const record of response.nullifiers.map(parseV2Nullifier)) {
        // Contiguous, in order and below the tree's count: a gap would hide a spend (audit).
        if (record.index !== next || record.index >= end) return 'unavailable'
        if (wanted.has(record.nullifier)) return 'spent'
        next = record.index + 1
      }
    }
    return 'unspent'
  }

  /**
   * `unspent` (a relay can be settled as expired) only when the primary and,
   * where one is configured, an independent read failover each read every
   * nullifier as unspent at a pinned height past `aboveHeight`. A failover that
   * reads one as spent contradicts the primary: `unavailable`, never settled.
   */
  const nullifiersUnspent = async (nullifiers: string[], aboveHeight: number, scanFrom?: number): Promise<V2NullifierState> => {
    const wanted = new Set(nullifiers)
    if (wanted.size === 0 || [...wanted].some(nullifier => !/^[0-9a-f]{64}$/.test(nullifier)) ||
        !Number.isSafeInteger(aboveHeight) ||
        (scanFrom !== undefined && (!Number.isSafeInteger(scanFrom) || scanFrom < 0))) return 'unavailable'
    try {
      return await boundedWait((async (): Promise<V2NullifierState> => {
        const primary = await scanNullifiers(client, wanted, aboveHeight, scanFrom, true)
        if (primary !== 'unspent' || !confirmers.length) return primary
        for (const confirmer of confirmers) {
          if (confirmer.disabled) continue
          const connected = await withTimeout(connectFailover(confirmer), readTimeoutMs).catch(() => undefined)
          if (!connected) continue
          const confirmed = await scanNullifiers(connected, wanted, aboveHeight, scanFrom, false).catch(() => 'unavailable' as const)
          if (confirmed === 'unspent') return 'unspent'
          if (confirmed === 'spent') {
            metrics.count('rpc.confirm.contradicted')
            return 'unavailable'
          }
        }
        metrics.count('rpc.confirm.unconfirmed')
        return 'unavailable'
      })(), 60_000)
    } catch (_error) {
      return 'unavailable'
    }
  }

  const toExecuteMessages = (messages: Record<string, unknown>[], funds: Coin[]): EncodeObject[] =>
    messages.map(message => ({
      typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: {
        sender: account.address,
        contract: config.proxyContract,
        msg: toUtf8(JSON.stringify(message)),
        funds,
      },
    }))

  // Optimization only: a failed or unsupported query leaves it to simulation.
  const knownRoot = async (root: string): Promise<boolean | undefined> => {
    try {
      const response = await boundedWait(read('known_root',
        target => target.queryContractSmart(config.proxyContract, { is_known_root: { root } })), 30_000,
      ) as { known?: unknown } | undefined
      return typeof response?.known === 'boolean' ? response.known : undefined
    } catch (_error) {
      return undefined
    }
  }

  // Fee checks exist only for a deployment whose attested config has a fee
  // policy. Without a reader (legacy) nothing below reads or checks fees.
  const readProtocolFeePolicy = config.readProtocolFeePolicy
  const preflightError = (cause: unknown) => new V2RelayPreflightError(cause, readProtocolFeePolicy !== undefined)
  type FeeCheck = { policy: V2ProtocolFeePolicy | undefined; quotes: Array<V2CallFeeQuote | undefined> }
  /**
   * Each fee-bearing message's proof-bound authorization against the current
   * attested policy and, for a Spending call, the contract's own quote,
   * before any simulation. Messages are never edited, repriced or stripped;
   * the relayer never charges or adds a fee.
   */
  const checkFees = async (messages: Record<string, unknown>[]): Promise<FeeCheck | undefined> => {
    const readPolicy = readProtocolFeePolicy
    if (!readPolicy || !messages.some(isV2FeeBearingRelay)) return undefined
    const checkAll = async (policy: V2ProtocolFeePolicy | undefined): Promise<FeeCheck> => {
      const quotes: Array<V2CallFeeQuote | undefined> = []
      for (const message of messages) {
        quotes.push(await boundedWait(assertV2FeeAuthorization(message, policy, config.readCallFeeQuote), FEE_CHECK_TIMEOUT_MS))
      }
      return { policy, quotes }
    }
    const check = async (): Promise<FeeCheck> => {
      const policy = await boundedWait(readPolicy(), FEE_CHECK_TIMEOUT_MS)
      try {
        return await checkAll(policy)
      } catch (error) {
        if (!(error instanceof V2FeePolicyMismatchError)) throw error
        // A briefly cached policy can trail the chain: only a fresh read may
        // declare the proof's fee epoch stale.
        const current = await boundedWait(readPolicy({ fresh: true }), FEE_CHECK_TIMEOUT_MS)
        if (sameV2ProtocolFeePolicy(current, policy)) throw error
        return checkAll(current)
      }
    }
    // Every step is bounded, and so is the whole check: at most this long
    // inside a signer slot, whatever the RPC does.
    return boundedWait(check(), FEE_CHECK_TOTAL_TIMEOUT_MS)
  }
  /** The contract's own simulation (the gas it needs, and every rule it would refuse on). */
  const simulate = (executeMessages: EncodeObject[]): Promise<number> =>
    boundedWait(read('simulate', target => target.simulate(account.address, executeMessages, ''),
      { timeoutMs: simulateTimeoutMs, attempts: 2 }), 30_000)
  /** Typed answers that already say no transaction was submitted. */
  const isTypedRejection = (error: unknown): boolean =>
    error instanceof V2RelayGasPolicyError || error instanceof V2FeePolicyMismatchError || error instanceof V2RelayChainMismatchError ||
    error instanceof V2ScreeningRefusedError || error instanceof V2ScreeningUnavailableError || error instanceof V2OwnFundsRefusedError ||
    error instanceof V2OwnFundsUnavailableError || error instanceof V2ShieldsPausedError || error instanceof V2RegistrationsPausedError ||
    error instanceof V2RegistrationLimitError || error instanceof V2NodeModeRequiredError || error instanceof V2NodeLightError
  /** Off mode against a K proxy: nothing more is relayed (proxyMode.ts). */
  const assertRelayOpen = () => {
    if (config.relayOpen && !config.relayOpen()) throw new V2NodeModeRequiredError()
  }

  const blockPollMs = config.blockPollMs ?? 1_000
  if (!Number.isSafeInteger(blockPollMs) || blockPollMs < 1 || blockPollMs > 10_000) throw new Error('Invalid relayer read timing')
  /**
   * The chain's registration terms right before a registration is signed (D2),
   * on the primary (they decide what the sponsor pays): whether it is open in
   * this block, whether node mimir paused it, and the fee, which the DAO can
   * raise at once. A build without `registration_status` (before D2) has no
   * brakes to read: its fee comes from its config. A failed read is a sponsor
   * outage (retry), never a guess.
   */
  const registrationStatus = async (): Promise<V2RegistrationStatus> => {
    const query = (message: Record<string, unknown>) => boundedWait(read('registration_status',
      target => target.queryContractSmart(config.proxyContract, message), { primaryOnly: true }), 30_000)
    try {
      try {
        return parseV2RegistrationStatus(await query({ registration_status: {} }))
      } catch (error) {
        if (!isUnknownQuery(error)) throw error
        const current = await query({ config: {} }) as Record<string, unknown> | undefined
        return { open: true, paused: false, fee: parseV2RegistrationFee(current?.registration_fee) }
      }
    } catch (_error) {
      metrics.count('registration.status_unavailable')
      throw new V2RegistrationSponsorUnavailableError()
    }
  }
  /** Waits (bounded, about two blocks) until the chain is past `height`; a read failure just waits. */
  const nextBlock = async (height: number | undefined) => {
    const start = height ?? await boundedWait(read('status', target => target.getHeight(), { primaryOnly: true }), 30_000).catch(() => 0)
    for (let waited = 0; waited < 12 * blockPollMs; waited += blockPollMs) {
      await delay(blockPollMs)
      const latest = await boundedWait(read('status', target => target.getHeight(), { primaryOnly: true }), 30_000).catch(() => undefined)
      if (latest !== undefined && latest > start) return
    }
  }
  /** Attempts at one registration while this block's registrations are full (the contract's per-block limit). */
  const REGISTRATION_ATTEMPTS = 3
  /**
   * The sponsored registration's funds and simulation (D2): the exact fee the
   * chain names now, within the operator's cap and daily budget; a paused
   * state is answered as such; a full block is waited out (the next block
   * takes new ones) at most twice. Nothing is signed here.
   */
  const prepareRegistration = async (messages: Record<string, unknown>[],
    journal: ReturnType<typeof createRegistrationSponsorJournal>) => {
    for (let attempt = 1; ; attempt++) {
      const status = await registrationStatus()
      if (status.paused) {
        metrics.count('registration.paused')
        throw new V2RegistrationsPausedError()
      }
      if (!status.open) {
        metrics.count('registration.block_full')
        if (attempt >= REGISTRATION_ATTEMPTS) throw new V2RegistrationLimitError()
        await nextBlock(status.height)
        continue
      }
      let fee: Coin
      try {
        fee = journal.payable(status.fee)
      } catch (error) {
        metrics.count('registration.fee_above_cap')
        throw error
      }
      journal.assertAllowance(BigInt(fee.amount))
      try {
        assertV2RelayerFeeBalance(fee,
          await boundedWait(read('balance', target => target.getBalance(account.address, fee.denom)), 30_000))
      } catch (_error) { throw new V2RegistrationSponsorUnavailableError() }
      const funds = [{ ...fee }]
      const executeMessages = toExecuteMessages(messages, funds)
      try {
        return { funds, executeMessages, gasUsed: await simulate(executeMessages) }
      } catch (error) {
        // The brakes can change between the read and the simulation.
        const text = errorText(error)
        if (text.includes(REGISTRATIONS_PAUSED_TEXT)) {
          metrics.count('registration.paused')
          throw new V2RegistrationsPausedError()
        }
        if (!text.includes(REGISTRATION_BLOCK_FULL_TEXT)) throw error
        metrics.count('registration.block_full')
        if (attempt >= REGISTRATION_ATTEMPTS) throw new V2RegistrationLimitError()
        await nextBlock(status.height)
      }
    }
  }

  const assertKnownRoots = async (messages: Record<string, unknown>[]): Promise<void> => {
    const roots = new Set<string>()
    for (const message of messages) {
      const root = (Object.values(message)[0] as Record<string, unknown>).root
      if (typeof root === 'string' && /^[0-9a-f]{64}$/.test(root)) roots.add(root)
    }
    for (const root of roots) {
      // Same wording as the contract error, so the API answers STALE_ROOT.
      if (await knownRoot(root) === false) throw new Error('merkle root is not in the retained root history')
    }
  }

  const preflight = async (messages: Record<string, unknown>[]): Promise<void> => {
    if (messages.length < 1 || messages.length > 2) throw preflightError(new Error('Invalid relay bundle size'))
    if (!relays || messages.some(message => nodeServiceMessageOf(message) !== undefined)) throw preflightError(new Error('Invalid node message'))
    assertRelayOpen()
    if (messages.some(message => Object.prototype.hasOwnProperty.call(message, 'register_control'))) return
    try {
      // Check and simulate a snapshot the caller can no longer change.
      const snapshot = JSON.parse(JSON.stringify(messages)) as Record<string, unknown>[]
      await checkFees(snapshot)
      if (config.screen) {
        // A retired root first (G5): screening answers "not in my reading yet,
        // retry" (503) for a shield whose root it cannot find, which a root
        // that has left the window never outgrows.
        await assertKnownRoots(snapshot)
        await config.screen(snapshot)
      }
      const currentHeight = await boundedWait(read('status', target => target.getHeight()), 30_000)
      for (const message of snapshot) assertV2RelayExpiry(message, currentHeight, minExpiryBlocks)
      await assertKnownRoots(snapshot)
      const gasUsed = await simulate(toExecuteMessages(snapshot, []))
      if (!Number.isSafeInteger(gasUsed) || gasUsed < 1 || gasUsed > maxSimulatedGas) throw new V2RelayGasPolicyError()
    } catch (error) {
      if (isTypedRejection(error)) throw error
      throw preflightError(error)
    }
  }

  const clock = config.clock ?? Date.now
  let queue: Promise<void> = Promise.resolve()
  let queued = 0
  let slotMs = DEFAULT_SLOT_ESTIMATE_MS
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    queued++
    const timed = async (): Promise<T> => {
      const started = clock()
      try {
        return await operation()
      } finally {
        const elapsed = Math.max(0, clock() - started)
        slotMs = slotMs * 0.8 + elapsed * 0.2
        metrics.observe('latency.slot_ms', elapsed)
        queued--
      }
    }
    const result = queue.then(timed, timed)
    queue = result.then(() => undefined, () => undefined)
    return result
  }

  /** What the primary reported for the signed bytes, before any independent failover confirmed it. */
  type Included = V2RelayResult & {
    height: number; code: number; scanFrom: Promise<number | undefined>; registration?: string
    /** Already confirmed (a registration's earlier transaction, reconciled): nothing to wait for. */
    confirmed?: true
  }
  const submit = (queuedMessages: Record<string, unknown>[], kind: 'relay' | 'node' = 'relay'): Promise<V2RelayResult> => {
    // The exact messages at enqueue time: a caller changing its objects later
    // can never reprice or alter a proof already waiting in the queue.
    let snapshot: string | undefined
    try { snapshot = JSON.stringify(queuedMessages) } catch (_error) { snapshot = undefined }
    const included = serialized(async (): Promise<Included> => {
      const messages = (snapshot === undefined ? undefined : JSON.parse(snapshot)) as Record<string, unknown>[] | undefined
      if (!Array.isArray(messages) || messages.length < 1 || messages.length > 2) {
        throw preflightError(new Error('Invalid relay bundle size'))
      }
      // Node-service messages (the heartbeat, the admission crank, reject votes) carry no proof: no
      // expiry, fees or screening apply, each travels alone and only as this signer allows it.
      const nodeService = kind === 'node'
      const service = messages.length === 1 ? nodeServiceMessageOf(messages[0]) : undefined
      if (nodeService !== (service !== undefined) || (service !== undefined && !nodeMessages.has(service)) ||
          messages.some((message, index) => nodeServiceMessageOf(message) !== undefined && !(nodeService && index === 0)) ||
          (!nodeService && !relays)) {
        throw preflightError(new Error('Invalid node message'))
      }
      const registration = messages.length === 1 &&
        Object.prototype.hasOwnProperty.call(messages[0], 'register_control')
        ? validateV2RegistrationMessage(messages[0]) : undefined
      if (messages.length > 1 &&
          messages.some(message => Object.prototype.hasOwnProperty.call(message, 'register_control'))) {
        throw preflightError(new Error('Registration cannot be bundled'))
      }
      if (registration && !sponsor) throw new V2RegistrationSponsorUnavailableError()
      if (registration && sponsor) {
        const previous = sponsor.previous(registration.commitment)
        if (previous) {
          const receipt = await reconcile(previous.hash)
          if (!receipt) throw new V2RelayOutcomeUnknownError(previous.hash)
          if (receipt.code === 0) {
            return { transactionHash: previous.hash, gasUsed: 0, gasLimit: 0, height: receipt.height, code: 0,
              scanFrom: Promise.resolve(undefined), confirmed: true }
          }
          sponsor.failed(registration.commitment, previous.hash)
          // This is an explicit registration relay invocation, not a status
          // lookup. After independently verifying the old atomic failure,
          // the unchanged registration intent may undergo fresh preflight.
          // Both attempts retain their own daily sponsorship budget entries.
        }
      }
      // A registration's funds are the chain's fee, read right before it is signed (below).
      let funds: Coin[] = []
      let executeMessages = toExecuteMessages(messages, funds)
      // A lower bound for where a spend by this transaction can appear in the
      // proxy's nullifier sequence. Only a reading answered before the first
      // broadcast is one: a later answer may already count this spend, so it
      // is dropped and the scan starts from the beginning.
      let broadcastStarted = false
      const nullifierScanFrom: Promise<number | undefined> = registration || nodeService ? Promise.resolve(undefined)
        : read('tree', target => target.queryContractSmart(config.proxyContract, { tree: {} }),
          { primaryOnly: true, attempts: 1, timeoutMs: 3_000 })
          .then(tree => (broadcastStarted ? undefined : parseV2Tree(tree).next_nullifier_index))
          // Never an unhandled rejection: a success path does not await it.
          .catch(() => undefined)
      let gasUsed: number, gasLimit: number, txBytes: Uint8Array, transactionHash: string
      let fee: StdFee, sponsorCost = 0n
      let signerAccount: { accountNumber: number; sequence: number } | undefined
      try {
        // Off mode against a K proxy: a relay that waited here is not signed either.
        if (!nodeService) assertRelayOpen()
        // Again inside the queue, against the current attested policy: a fee
        // update may have applied while this request waited.
        if (!registration && !nodeService) await checkFees(messages)
        if (!registration && !nodeService && config.screen) await config.screen(messages)
        if (!nodeService) {
          const currentHeight = await boundedWait(read('status', target => target.getHeight()), 30_000)
          for (const message of messages) assertV2RelayExpiry(message, currentHeight, minExpiryBlocks)
        }
        if (registration && sponsor) {
          const prepared = await prepareRegistration(messages, sponsor)
          funds = prepared.funds
          executeMessages = prepared.executeMessages
          gasUsed = prepared.gasUsed
        } else {
          gasUsed = await simulate(executeMessages)
        }
        if (!Number.isSafeInteger(gasUsed) || gasUsed < 1 || gasUsed > maxSimulatedGas) {
          throw new V2RelayGasPolicyError()
        }
        gasLimit = Math.ceil(gasUsed * multiplier)
        if (gasLimit > Math.ceil(maxSimulatedGas * multiplier)) {
          throw new V2RelayGasPolicyError()
        }
        fee = calculateFee(gasLimit, gasPrice)
        const requiredAmounts = new Map<string, bigint>()
        for (const coin of [...fee.amount, ...funds]) {
          requiredAmounts.set(coin.denom, (requiredAmounts.get(coin.denom) ?? 0n) + BigInt(coin.amount))
        }
        sponsorCost = registration && sponsor ? requiredAmounts.get(sponsor.maxFee.denom)! : 0n
        if (registration && sponsor) sponsor.assertAllowance(sponsorCost)
        for (const [denom, amount] of requiredAmounts) {
          try {
            assertV2RelayerFeeBalance({ denom, amount: amount.toString() },
              await boundedWait(read('balance', target => target.getBalance(account.address, denom)), 30_000))
          } catch (error) {
            if (registration) throw new V2RegistrationSponsorUnavailableError()
            throw error
          }
        }
        // sign() does not broadcast. Preserve the exact transaction identity
        // before the first network write, without retaining or logging bytes.
        // The account number and sequence are the primary's; the chain id is
        // REDACTED_CHAIN_ID, and the primary must report that network right now.
        signerAccount = await boundedWait(read('account', target => target.getSequence(account.address),
          { primaryOnly: true }), 30_000)
        const accountNumber = signerAccount.accountNumber
        if (!Number.isSafeInteger(accountNumber) || accountNumber < 0 ||
            !Number.isSafeInteger(signerAccount.sequence) || signerAccount.sequence < 0) throw new Error('Invalid signer account')
        await assertPrimaryNetwork()
        const signed = await boundedWait(read('sign', () => client.sign(account.address, executeMessages, fee, '',
          { accountNumber, sequence: signerAccount!.sequence, chainId }), { primaryOnly: true }), 30_000)
        txBytes = TxRaw.encode(signed).finish()
        transactionHash = sha256Hex(txBytes)
        if (config.beforeBroadcast) {
          // A defensive copy prevents runtime inspection from changing the
          // already identified transaction. No later signing occurs.
          await boundedWait(config.beforeBroadcast(txBytes.slice()), 30_000)
        }
        if (registration && sponsor) sponsor.reserve(registration.commitment, transactionHash, sponsorCost)
      } catch (error) {
        if (isTypedRejection(error)) throw error
        if (error instanceof V2RegistrationSponsorUnavailableError) throw error
        throw preflightError(error)
      }

      // The node refused these exact bytes, so they are in no mempool: sign the
      // same messages again with the sequence it expects. This happens at most
      // once, inside this queue slot, and passes the pre-broadcast gate again.
      const resign = async (sequence: number): Promise<{ bytes: Uint8Array; hash: string }> => {
        // The first signature's account number (read from the primary), never a read failover's;
        // REDACTED_CHAIN_ID, and the primary must still report that network.
        const accountNumber = signerAccount!.accountNumber
        await assertPrimaryNetwork()
        const signed = await boundedWait(read('sign', () => client.sign(account.address, executeMessages, fee, '',
          { accountNumber, sequence, chainId }), { primaryOnly: true }), 30_000)
        const bytes = TxRaw.encode(signed).finish()
        const hash = sha256Hex(bytes)
        if (config.beforeBroadcast) await boundedWait(config.beforeBroadcast(bytes.slice()), 30_000)
        if (registration && sponsor) sponsor.reserve(registration.commitment, hash, sponsorCost)
        return { bytes, hash }
      }

      type Inclusion = { transactionHash?: string; height: number; code: number }
      type Refusal = Extract<V2BroadcastFailure, { kind: 'sequence' | 'rejected' }>
      // Follows identical bytes an earlier send already put in a mempool.
      const waitForInclusion = async (hash: string, milliseconds: number): Promise<Inclusion | undefined> => {
        const until = Date.now() + milliseconds
        while (Date.now() < until) {
          await delay(1_000)
          const receipt = verifiedReceipt(await client.getTx(hash), hash)
          if (receipt) return { transactionHash: receipt.transactionHash, height: receipt.height, code: receipt.code }
        }
        return undefined
      }
      /**
       * Broadcasts on the primary and waits for inclusion. Identical bytes are
       * sent again only when no response came back (one hash: included at most
       * once). A refusal is definitive only for a first send that got a real
       * answer; once any send went unanswered the bytes may sit in a mempool,
       * so every later refusal (a full mempool is checked before the
       * duplicate cache, a lagging or restarted backend reports a sequence
       * mismatch) is an unknown outcome and never leads to re-signing.
       */
      const include = async (bytes: Uint8Array, hash: string): Promise<
        { kind: 'included'; result: Inclusion } | { kind: 'refused'; failure: Refusal } | { kind: 'unknown'; reason: string }
      > => {
        let unanswered = false
        let resends = 0
        for (;;) {
          try {
            // Read the consensus result directly. execute() parses optional legacy
            // logs after success and can throw even after a code=0 inclusion.
            // Poll every second: a confirmation is reported right after its block.
            return { kind: 'included', result: await rpc('broadcast', boundedWait(client.broadcastTx(bytes, 60_000, 1_000), 90_000)) }
          } catch (error) {
            const failure = classifyBroadcastFailure(error)
            if (failure.kind === 'no_response') {
              unanswered = true
              if (resends >= resendDelaysMs.length) return { kind: 'unknown', reason: 'no_response' }
              await delay(resendDelaysMs[resends])
              resends++
              metrics.count('broadcast.resent_identical')
              continue
            }
            if (failure.kind === 'in_mempool') {
              if (!unanswered) return { kind: 'unknown', reason: 'in_mempool' }
              const found = await waitForInclusion(hash, 60_000)
              return found ? { kind: 'included', result: found } : { kind: 'unknown', reason: 'in_mempool' }
            }
            if ((failure.kind === 'sequence' || failure.kind === 'rejected') && !unanswered) return { kind: 'refused', failure }
            return { kind: 'unknown', reason: unanswered ? 'refused_after_no_response' : failure.kind }
          }
        }
      }

      let attempt = { bytes: txBytes, hash: transactionHash }
      let resigned = false
      for (;;) {
        const broadcastAt = clock()
        broadcastStarted = true
        const sent = await include(attempt.bytes, attempt.hash)
        if (sent.kind === 'unknown') {
          // The bytes may be pending: the hash stays reconcilable and nothing
          // is signed or submitted again.
          metrics.count(`broadcast.unknown.${sent.reason}`)
          throw new V2RelayOutcomeUnknownError(attempt.hash, await nullifierScanFrom)
        }
        if (sent.kind === 'refused') {
          const failure = sent.failure
          metrics.count(`broadcast.refused.${failure.kind === 'sequence' ? 'sequence' : failure.reason}`)
          // A definitive refusal of the only send: these bytes are in no
          // mempool, and the sponsor journal must not block a retry.
          if (registration && sponsor) sponsor.failed(registration.commitment, attempt.hash)
          // Re-sign only when the node expects a later sequence (a pending or
          // committed transaction of ours used this one). A node expecting an
          // earlier sequence lags: nothing is submitted; the client retries.
          if (failure.kind === 'sequence' && !resigned && failure.expected > failure.got) {
            resigned = true
            metrics.count('broadcast.resigned')
            try {
              attempt = await resign(failure.expected)
            } catch (resignError) {
              if (resignError instanceof V2RegistrationSponsorUnavailableError) throw resignError
              throw new V2RelayNotAcceptedError('sequence')
            }
            continue
          }
          throw new V2RelayNotAcceptedError(failure.kind === 'sequence' ? 'sequence' : failure.reason)
        }
        const result = sent.result
        metrics.observe('latency.inclusion_ms', clock() - broadcastAt)
        if (result.transactionHash?.toUpperCase() !== attempt.hash ||
            !Number.isSafeInteger(result.height) || result.height < 1 ||
            !Number.isSafeInteger(result.code) || result.code < 0 || result.code > 0xffffffff) {
          throw new V2RelayOutcomeUnknownError(attempt.hash, await nullifierScanFrom)
        }
        return {
          transactionHash: attempt.hash, gasUsed, gasLimit, height: result.height, code: result.code,
          scanFrom: nullifierScanFrom, ...(registration ? { registration: registration.commitment } : {}),
        }
      }
    })
    // Settled outside the signer slot (the next transaction need not wait): landed or failed only
    // when an independent read failover shows the same inclusion, where one is configured; until
    // then the outcome is unknown and reconciled later (audit: REDACTED_RPC alone decided).
    return included.then(async result => {
      const receipt = { transactionHash: result.transactionHash, height: result.height, code: result.code }
      const confirmation = result.confirmed ? 'confirmed' : await boundedWait(confirmInclusion(receipt, confirmWaitMs),
        confirmWaitMs + 30_000).catch(() => 'unconfirmed' as const)
      if (confirmation !== 'confirmed') {
        metrics.count(`broadcast.${confirmation}`)
        throw new V2RelayOutcomeUnknownError(result.transactionHash, await result.scanFrom)
      }
      if (result.code !== 0) {
        metrics.count('broadcast.chain_failed')
        if (result.registration !== undefined && sponsor) sponsor.failed(result.registration, result.transactionHash)
        throw new V2RelayTransactionFailedError(result.transactionHash, result.code, result.height)
      }
      if (!result.confirmed) metrics.count('broadcast.landed')
      return { transactionHash: result.transactionHash, gasUsed: result.gasUsed, gasLimit: result.gasLimit }
    })
  }

  if (outcomeConfirmation === 'primary_only' && relays && !primaryOnlyWarned) {
    // Fixed text, once per process: the primary alone decides every outcome (no https read failover on another host).
    primaryOnlyWarned = true
    console.warn('Relayer: no independent read failover (https, another host than REDACTED_RPC) is configured: REDACTED_RPC alone decides relay outcomes')
  }
  return {
    address: account.address,
    outcomeConfirmation,
    reconcile,
    lookup,
    height,
    nullifiersUnspent,
    load: () => ({ queued, slotMs: Math.round(slotMs) }),
    preflight,
    relay: message => submit([message]),
    relayBundle: messages => submit(messages),
    ...(config.nodeHeartbeat ? { heartbeat: () => submit([heartbeatMsg()], 'node') } : {}),
    ...(config.nodeChurn ? { churn: () => submit([churnMsg()], 'node') } : {}),
    ...(config.nodeMessages?.length ? { nodeMessage: (message: Record<string, unknown>) => submit([message], 'node') } : {}),
  }
}
