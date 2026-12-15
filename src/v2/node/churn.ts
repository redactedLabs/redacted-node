import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { V2RelayTransactionFailedError } from '../relayer'
import { CHURN_NOT_DUE_TEXT, ChurnStatus } from './contract'

/**
 * The churn's crank (D16, churn.rs): the active set rotates once per
 * `churn_interval_blocks` (14,400 at launch, about a day), and anyone moves it
 * on with `{"node":{"churn":{}}}` once `churn_status` shows it due. The official
 * node package sends it from one of the node's own signer accounts, a node that
 * is active or on standby alike (a standby node is the one that takes a slot,
 * and the rotation must never wait for third parties). The message is exactly
 * this one, alone, with no funds, at the zero gas price (the release's
 * submission gate lets exactly it through, like the heartbeat); the gas is the
 * simulation's.
 *
 * Bounded: one crank in flight; a failure backs off (doubling up to
 * `maxBackoffMs`); the contract's "the churn runs once per interval" (it is not
 * due yet, or another node's crank ran this interval) is a normal outcome, not
 * a failure, also when the crank lost a same-block race to another node's and
 * failed on chain (the status is read again: no longer due). Each node waits a
 * small random time before it sends (then reads the status again) and starts
 * its checks at a random offset, so nodes rarely crank in the same block. Only
 * fixed-text, rate-limited log lines; every outcome is a counter
 * (`node.churn.crank.<outcome>`).
 */

export type ChurnSender = {
  address: string
  /** `{"node":{"churn":{}}}` through this signer's own queue (simulated, signed, broadcast). */
  send(): Promise<{ transactionHash: string }>
}

export type ChurnOutcome =
  /** The crank landed. */
  | 'churned'
  /** The next churn is not due yet. */
  | 'not_due'
  /** The contract answered that the churn already ran in this interval (another node's crank came first). */
  | 'nothing_due'
  /** No signer of a registered node, active or on standby, may send now. */
  | 'not_serving'
  /** The contract has no churn (a build before D16). */
  | 'unsupported'
  /** Waiting out the backoff after a failure. */
  | 'backoff'
  /** A crank is already in flight. */
  | 'busy'
  | 'failed'

export type LastChurnCrank = { at: number; dueHeight: number; transactionHash: string }

export type ChurnCrank = {
  tick(): Promise<ChurnOutcome>
  start(): void
  stop(): void
  /** For GET /node and the metrics: the last landed crank, the last outcome and the backoff. */
  status(): { lastCrank?: LastChurnCrank; lastOutcome?: ChurnOutcome; failures: number; backoffUntil?: number; inFlight: boolean }
}

const errorText = (error: unknown): string => (error instanceof Error ? `${error.name} ${error.message}` : String(error))

/** A contract without churn is asked again this often, not at every check. */
const UNSUPPORTED_RECHECK_MS = 600_000

export const createChurnCrank = (params: {
  /** A fresh `churn_status` right before each decision; undefined on a build without churn. */
  readChurn: () => Promise<ChurnStatus | undefined>
  /** The node's signer accounts that may send now (a registered node, active or on standby; each linked to it), tried in turn. */
  senders: () => ChurnSender[]
  intervalMs?: number
  backoffMs?: number
  maxBackoffMs?: number
  /** Longest random wait before a crank is sent (then the status is read again): half a minute, as the churn is a daily event. */
  sendJitterMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  /** Lines of no concern to an operator (a lost race), rate-limited. */
  debug?: (line: string) => void
  clock?: () => number
  random?: () => number
  /** The random wait before a send (tests replace it). */
  sleep?: (milliseconds: number) => Promise<void>
}): ChurnCrank => {
  const intervalMs = params.intervalMs ?? 30_000
  const backoffMs = params.backoffMs ?? 30_000
  const maxBackoffMs = params.maxBackoffMs ?? 15 * 60_000
  const sendJitterMs = params.sendJitterMs ?? 30_000
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 600_000 ||
      !Number.isSafeInteger(backoffMs) || backoffMs < 1_000 || !Number.isSafeInteger(maxBackoffMs) || maxBackoffMs < backoffMs ||
      maxBackoffMs > 3_600_000 || !Number.isSafeInteger(sendJitterMs) || sendJitterMs < 0 || sendJitterMs > 120_000) {
    throw new Error('Invalid churn crank timing')
  }
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (line => console.warn(line))
  const debug = params.debug ?? (line => console.debug(line))
  const clock = params.clock ?? Date.now
  const random = params.random ?? Math.random
  const sleep = params.sleep ?? ((milliseconds: number) => new Promise<void>(resolve => { setTimeout(resolve, milliseconds).unref?.() }))
  let inFlight = false
  let failures = 0
  let backoffUntil = 0
  let unsupportedUntil = 0
  let lastCrank: LastChurnCrank | undefined
  let lastOutcome: ChurnOutcome | undefined
  let lastFailureLog = -Infinity
  let lastRaceLog = -Infinity
  let rotation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  metrics.gauge('node.churn.last_crank_due_height', () => lastCrank?.dueHeight ?? 0)
  metrics.gauge('node.churn.crank_backoff_s', () => Math.max(0, Math.ceil((backoffUntil - clock()) / 1_000)))
  metrics.gauge('node.churn.crank_in_flight', () => (inFlight ? 1 : 0))

  const done = (outcome: ChurnOutcome): ChurnOutcome => {
    lastOutcome = outcome
    metrics.count(`node.churn.crank.${outcome}`)
    return outcome
  }
  const failed = (reason: string): ChurnOutcome => {
    failures++
    // Doubling, with a little jitter so several nodes do not retry in step.
    const wait = Math.min(maxBackoffMs, backoffMs * 2 ** Math.min(failures - 1, 16))
    backoffUntil = clock() + Math.round(wait * (0.9 + random() * 0.2))
    if (clock() - lastFailureLog >= 3_600_000) {
      lastFailureLog = clock()
      log(`Relayer node: the churn crank failed (${reason}); retried after a backoff`)
    }
    return done('failed')
  }

  /** The status now: an outcome that sends nothing, or the due height of the churn that is due. */
  const due = async (): Promise<ChurnOutcome | { dueHeight: number }> => {
    let status: ChurnStatus | undefined
    try {
      status = await params.readChurn()
    } catch (_error) {
      return failed('the churn status could not be read')
    }
    if (!status) {
      unsupportedUntil = clock() + UNSUPPORTED_RECHECK_MS
      return done('unsupported')
    }
    unsupportedUntil = 0
    if (!status.due) return done('not_due')
    return { dueHeight: status.next_churn_height }
  }
  /**
   * A crank simulated just before another node's lands in the same block is included and fails on chain with the contract's
   * ChurnNotDue; the signer names no chain log. The status read again says whether the churn is still due: it is not (another node's
   * crank ran) is a normal answer, no failure and no backoff (a debug line, once an hour); still due is a real failure.
   */
  const lostRace = async (): Promise<ChurnOutcome | undefined> => {
    let status: ChurnStatus | undefined
    try {
      status = await params.readChurn()
    } catch (_error) {
      return undefined
    }
    if (!status || status.due) return undefined
    metrics.count('node.churn.crank.lost_race')
    if (clock() - lastRaceLog >= 3_600_000) {
      lastRaceLog = clock()
      debug("Relayer node: the churn crank lost a same-block race to another node's crank (the churn already ran); not a failure")
    }
    return done('nothing_due')
  }

  const tick: ChurnCrank['tick'] = async () => {
    if (inFlight) return done('busy')
    if (clock() < backoffUntil) return done('backoff')
    if (clock() < unsupportedUntil) return done('unsupported')
    inFlight = true
    try {
      if (params.senders().length === 0) return done('not_serving')
      let ready = await due()
      if (typeof ready === 'string') return ready
      // A small random wait, then the status again: nodes whose checks fall close together rarely crank in the same block, and a
      // crank another node sent meanwhile shows here.
      const wait = Math.floor(random() * sendJitterMs)
      if (wait > 0) {
        await sleep(wait)
        ready = await due()
        if (typeof ready === 'string') return ready
      }
      const senders = params.senders()
      if (senders.length === 0) return done('not_serving')
      const sender = senders[rotation++ % senders.length]
      try {
        const result = await sender.send()
        lastCrank = { at: clock(), dueHeight: ready.dueHeight, transactionHash: result.transactionHash }
        failures = 0
        backoffUntil = 0
        return done('churned')
      } catch (error) {
        if (errorText(error).includes(CHURN_NOT_DUE_TEXT)) return done('nothing_due')
        if (error instanceof V2RelayTransactionFailedError) {
          const benign = await lostRace()
          if (benign) return benign
        }
        return failed(error instanceof Error ? error.name : 'error')
      }
    } finally {
      inFlight = false
    }
  }

  const schedule = (delayMs: number) => {
    if (!running) return
    timer = setTimeout(() => { void tick().finally(() => schedule(Math.round(intervalMs * (0.8 + random() * 0.4)))) }, delayMs)
    timer.unref?.()
  }
  return {
    tick,
    start() {
      if (running) return
      running = true
      // A first look soon after start (a churn that fell due while the node was down is moved on promptly), at a random offset:
      // nodes restarted together do not check in step.
      schedule(Math.round(Math.min(15_000, intervalMs) * (0.5 + random())))
    },
    stop() {
      running = false
      if (timer) clearTimeout(timer)
      timer = undefined
    },
    status: () => ({
      ...(lastCrank ? { lastCrank } : {}), ...(lastOutcome ? { lastOutcome } : {}), failures,
      ...(backoffUntil > clock() ? { backoffUntil } : {}), inFlight,
    }),
  }
}
