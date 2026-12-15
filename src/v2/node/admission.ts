import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { V2RelayTransactionFailedError } from '../relayer'
import { AdmissionConfig, admitDepositsMsg, MAX_ADMISSIONS_PER_CALL } from './contract'

/**
 * The deposit admission window's crank (D10, admission.rs): new money waits
 * `effective_delay_blocks` in a queue, and anyone admits the due entries with
 * `admit_deposits {limit: 20}` (oldest first, at most 20 per call, one new
 * root). The official node package sends it from one of the node's linked
 * relayer accounts when `admission_config` shows the oldest entry's
 * `next_release_height` reached and admission not paused. The gas is the
 * simulation's (the signer queue simulates every message, zero gas price).
 *
 * Bounded: one crank in flight; a failure backs off (doubling up to
 * `maxBackoffMs`); the contract's "nothing to admit" (another node's crank
 * came first) and "admission paused" answers are normal outcomes, not
 * failures, also when the crank lost a same-block race to another node's and
 * failed on chain (the queue is read again: nothing due at its inclusion
 * height any more; local-chain E2E G3). Each node waits a small random time
 * before it sends (then reads the queue again) and starts its checks at a
 * random offset, so nodes race less often. Only fixed-text, rate-limited log
 * lines; every outcome is a counter (`node.admission.crank.<outcome>`).
 */

/** admission.rs `NothingToAdmit` and `AdmissionPaused`: normal answers to a crank. */
export const NOTHING_TO_ADMIT_TEXT = 'no pending deposit has reached its release height yet'
export const ADMISSION_PAUSED_TEXT = 'admission waits while new deposits are paused'

export type CrankSender = {
  address: string
  /** One `admit_deposits` through this signer's own queue (simulated, signed, broadcast). */
  send(message: Record<string, unknown>): Promise<{ transactionHash: string }>
}

export type CrankOutcome =
  /** `admit_deposits` landed. */
  | 'admitted'
  /** The queue is empty. */
  | 'idle'
  /** The oldest entry waits for its release height. */
  | 'waiting'
  /** Deposits are paused (the guardian, or node mimir outside the emergency exit): admission waits. */
  | 'paused'
  /** The contract answered that nothing is due (another node's crank came first). */
  | 'nothing_due'
  /** No linked relayer account of an active node may send now. */
  | 'not_serving'
  /** The contract has no admission window (a build before D10). */
  | 'unsupported'
  /** Waiting out the backoff after a failure. */
  | 'backoff'
  /** A crank is already in flight. */
  | 'busy'
  | 'failed'

export type LastCrank = { at: number; height: number; transactionHash: string }

export type AdmissionCrank = {
  tick(): Promise<CrankOutcome>
  start(): void
  stop(): void
  /** For GET /node and the metrics: the last landed crank, the last outcome and the backoff. */
  status(): { lastCrank?: LastCrank; lastOutcome?: CrankOutcome; failures: number; backoffUntil?: number; inFlight: boolean }
}

const errorText = (error: unknown): string => (error instanceof Error ? `${error.name} ${error.message}` : String(error))

export const createAdmissionCrank = (params: {
  /** A fresh `admission_config` right before each decision; undefined on a build without it. */
  readAdmission: () => Promise<AdmissionConfig | undefined>
  height: () => Promise<number>
  /** The node's linked relayer accounts that may send now (their relay gate is open), tried in turn. */
  senders: () => CrankSender[]
  intervalMs?: number
  backoffMs?: number
  maxBackoffMs?: number
  /** Longest random wait before a crank is sent (then the queue is read again): about a block (6 s). */
  sendJitterMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  /** Lines of no concern to an operator (a lost race), rate-limited. */
  debug?: (line: string) => void
  clock?: () => number
  random?: () => number
  /** The random wait before a send (tests replace it). */
  sleep?: (milliseconds: number) => Promise<void>
}): AdmissionCrank => {
  const intervalMs = params.intervalMs ?? 30_000
  const backoffMs = params.backoffMs ?? 30_000
  const maxBackoffMs = params.maxBackoffMs ?? 15 * 60_000
  const sendJitterMs = params.sendJitterMs ?? 6_000
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 600_000 ||
      !Number.isSafeInteger(backoffMs) || backoffMs < 1_000 || !Number.isSafeInteger(maxBackoffMs) || maxBackoffMs < backoffMs ||
      maxBackoffMs > 3_600_000 || !Number.isSafeInteger(sendJitterMs) || sendJitterMs < 0 || sendJitterMs > 60_000) {
    throw new Error('Invalid admission crank timing')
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
  let lastCrank: LastCrank | undefined
  let lastOutcome: CrankOutcome | undefined
  let lastFailureLog = -Infinity
  let lastRaceLog = -Infinity
  let rotation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  metrics.gauge('node.admission.last_crank_height', () => lastCrank?.height ?? 0)
  metrics.gauge('node.admission.crank_backoff_s', () => Math.max(0, Math.ceil((backoffUntil - clock()) / 1_000)))
  metrics.gauge('node.admission.crank_in_flight', () => (inFlight ? 1 : 0))

  const done = (outcome: CrankOutcome): CrankOutcome => {
    lastOutcome = outcome
    metrics.count(`node.admission.crank.${outcome}`)
    return outcome
  }
  const failed = (reason: string): CrankOutcome => {
    failures++
    // Doubling, with a little jitter so several nodes do not retry in step.
    const wait = Math.min(maxBackoffMs, backoffMs * 2 ** Math.min(failures - 1, 16))
    backoffUntil = clock() + Math.round(wait * (0.9 + random() * 0.2))
    if (clock() - lastFailureLog >= 3_600_000) {
      lastFailureLog = clock()
      log(`Relayer node: admit_deposits failed (${reason}); retried after a backoff`)
    }
    return done('failed')
  }

  /** The queue now: an outcome that sends nothing, or the height at which the oldest entry is due. */
  const due = async (): Promise<CrankOutcome | { height: number }> => {
    let config: AdmissionConfig | undefined
    let height: number
    try {
      [config, height] = await Promise.all([params.readAdmission(), params.height()])
    } catch (_error) {
      return failed('the admission state could not be read')
    }
    if (!config) return done('unsupported')
    if (config.pending_count === 0 || config.next_release_height === null) return done('idle')
    if (config.admission_paused) return done('paused')
    if (height < config.next_release_height) return done('waiting')
    return { height }
  }
  /**
   * G3: a crank simulated just before another node's lands in the same block, is included and fails on chain with
   * the contract's NothingToAdmit; the signer names no chain log. The queue read again says whether anything was
   * still due at its inclusion height: nothing (another node admitted it) is a normal answer, no failure and no
   * backoff (a debug line, once an hour); anything still due there is a real failure.
   */
  const lostRace = async (inclusionHeight: number | undefined): Promise<CrankOutcome | undefined> => {
    if (inclusionHeight === undefined || !Number.isSafeInteger(inclusionHeight)) return undefined
    let config: AdmissionConfig | undefined
    try {
      config = await params.readAdmission()
    } catch (_error) {
      return undefined
    }
    if (!config) return undefined
    if (config.admission_paused) return done('paused')
    if (config.pending_count > 0 && config.next_release_height !== null && config.next_release_height <= inclusionHeight) return undefined
    metrics.count('node.admission.crank.lost_race')
    if (clock() - lastRaceLog >= 3_600_000) {
      lastRaceLog = clock()
      debug(`Relayer node: admit_deposits lost a same-block race to another node's crank (nothing was due any more); not a failure`)
    }
    return done('nothing_due')
  }

  const tick: AdmissionCrank['tick'] = async () => {
    if (inFlight) return done('busy')
    if (clock() < backoffUntil) return done('backoff')
    inFlight = true
    try {
      if (params.senders().length === 0) return done('not_serving')
      let ready = await due()
      if (typeof ready === 'string') return ready
      // A small random wait, then the queue again: nodes whose checks fall close together rarely crank in the same
      // block, and a crank another node sent meanwhile shows here (G3).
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
        const result = await sender.send(admitDepositsMsg(MAX_ADMISSIONS_PER_CALL))
        lastCrank = { at: clock(), height: ready.height, transactionHash: result.transactionHash }
        failures = 0
        backoffUntil = 0
        return done('admitted')
      } catch (error) {
        const text = errorText(error)
        if (text.includes(NOTHING_TO_ADMIT_TEXT)) return done('nothing_due')
        if (text.includes(ADMISSION_PAUSED_TEXT)) return done('paused')
        if (error instanceof V2RelayTransactionFailedError) {
          const benign = await lostRace(error.height)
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
      // A first look soon after start (entries due while the node was down are admitted promptly), at a random
      // offset: nodes restarted together do not check in step.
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
