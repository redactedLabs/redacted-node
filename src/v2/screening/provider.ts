import { normalizeAddress } from './addresses'
import { OzoneClient, OzoneUnscreenableError } from './ozone'
import { OzoneSnapshotSource, SnapshotInfo } from './snapshot'

/**
 * The node's one screening interface. The official provider is Ozone: a
 * local, signature-verified snapshot first (no central server at request
 * time, no screened address leaves the node), and Ozone's online API only
 * when the snapshot is older than `freshSnapshotMs` or missing (or for every
 * clean verdict when `secondOpinion` is on). The screener (screener.ts)
 * applies the node's policy to these verdicts.
 *
 * The online API counts as healthy only after it has answered a real verdict
 * (E2E finding F3): a node that has never reached Ozone reports `failing`,
 * so without a verified snapshot it is `unavailable`, publishes that, and
 * sends no heartbeat (duty 5). `healthProbe` screens one fixed address (the
 * node operator's own) at start and then periodically, so health is known
 * before any user asks and stays current while nobody does.
 */
export type ScreeningQuery = { address: string; chain: string }

export type ProviderVerdict =
  | {
    status: 'clean' | 'flagged'
    source: 'online' | 'snapshot'
    /** The snapshot the verdict rests on or was checked against, with its age at decision time. */
    snapshot?: SnapshotInfo & { ageMs: number }
    /** Evidence for the screening record: Ozone's reference, signed verdict or matched sources. */
    reference?: string
    /**
     * The live API is the primary basis (`secondOpinion`) and gave no valid
     * answer for this address: the snapshot's verdict is the backup (a
     * fallback). The screener marks such deposit approvals and refuses them
     * all in strict mode (the published screening promise).
     */
    fallback?: true
  }
  | { status: 'unscreenable'; source: 'online' | 'snapshot' }

export type ProviderStatus = {
  snapshot?: SnapshotInfo & { ageMs: number }
  online: 'ok' | 'failing' | 'disabled'
  /** The live API is the primary basis and the snapshot the backup (`secondOpinion` with an online API). */
  livePrimary?: boolean
}

/**
 * No verdict can be given now (no snapshot and no online answer). For a batch,
 * `partial` holds the verdicts that did arrive, in query order (undefined for
 * those without one): a flag among them must still be honoured.
 */
export class ScreeningProviderUnavailableError extends Error {
  constructor(readonly partial?: ReadonlyArray<ProviderVerdict | undefined>) {
    super('Screening provider is unavailable')
    this.name = 'ScreeningProviderUnavailableError'
  }
}

export type ScreeningProvider = {
  /**
   * One verdict per query, in order. Throws ScreeningProviderUnavailableError
   * when a query has none, carrying the verdicts that did arrive (`partial`).
   */
  screen(queries: ScreeningQuery[]): Promise<ProviderVerdict[]>
  status(): ProviderStatus
  /**
   * The verified local snapshot's verdicts, only while it is fresh (no older
   * than `freshSnapshotMs`): no online call, nothing leaves the node.
   * Undefined without a fresh snapshot. For the same key's other encodings
   * (twins.ts), which are many and add a refusal at most. `anyAge`: also a
   * snapshot past that limit, however old (an exit is screened on the last
   * verified snapshot, screener.ts); undefined only when none is loaded.
   */
  local?(queries: ScreeningQuery[], options?: { anyAge?: boolean }): ProviderVerdict[] | undefined
  start(): void
  stop(): void
  /** Resolves once the first online health check after `start()` has its answer (at once without one). */
  started?(): Promise<void>
}

export const createOzoneProvider = (config: {
  snapshot: OzoneSnapshotSource
  /** Ozone's online API; optional when a snapshot is used. */
  online?: OzoneClient
  /** A snapshot at most this old answers alone (default: any age, the online API is always asked). */
  freshSnapshotMs?: number
  /** Ask the online API about every address the snapshot finds clean, even when it is fresh. */
  secondOpinion?: boolean
  /** Parallel online requests (the current API takes one address per request). */
  concurrency?: number
  /** Consecutive online failures after which it is skipped for `cooldownMs`. */
  failureThreshold?: number
  cooldownMs?: number
  clock?: () => number
  onOnlineResult?: (outcome: 'ok' | 'unscreenable' | 'unavailable') => void
  /**
   * Online health check: this address (public, the node operator's own) is
   * screened online at `start()` and then every `intervalMs` while the API
   * is not healthy (default 30 s) or `healthyIntervalMs` while it is (default
   * 5 min). Its verdict is used for nothing else.
   */
  healthProbe?: { address: string; chain: string; intervalMs?: number; healthyIntervalMs?: number }
}): ScreeningProvider => {
  const clock = config.clock ?? Date.now
  const concurrency = config.concurrency ?? 4
  const failureThreshold = config.failureThreshold ?? 3
  const cooldownMs = config.cooldownMs ?? 30_000
  const probeIntervalMs = config.healthProbe?.intervalMs ?? 30_000
  const probeHealthyIntervalMs = config.healthProbe?.healthyIntervalMs ?? 5 * 60_000
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16 ||
      !Number.isSafeInteger(failureThreshold) || failureThreshold < 1 ||
      !Number.isSafeInteger(cooldownMs) || cooldownMs < 1_000 ||
      (config.healthProbe !== undefined && (!config.healthProbe.address || !config.healthProbe.chain ||
        !Number.isSafeInteger(probeIntervalMs) || probeIntervalMs < 1_000 ||
        !Number.isSafeInteger(probeHealthyIntervalMs) || probeHealthyIntervalMs < probeIntervalMs))) {
    throw new Error('Invalid screening provider settings')
  }
  /** Ozone's live API first, the snapshot as the backup. */
  const livePrimary = config.secondOpinion === true && config.online !== undefined
  let consecutiveFailures = 0
  let skipOnlineUntil = 0
  /** Never healthy before a real online verdict (F3). */
  let onlineHealthy = false
  /** Last real online verdict (flagged or clean); "cannot screen" answers do not count as health. */
  let lastVerdictAt: number | undefined
  let lastAskedAt: number | undefined
  /** A snapshot built in the future is a clock or signing fault: never "fresh" forever (review). */
  const FUTURE_SKEW_MS = 5 * 60_000
  const snapshotNow = (): (SnapshotInfo & { ageMs: number }) | undefined => {
    const info = config.snapshot.info()
    if (!info || info.createdAt > clock() + FUTURE_SKEW_MS) return undefined
    return { ...info, ageMs: Math.max(0, clock() - info.createdAt) }
  }
  type OnlineAnswer = { status: 'clean' | 'flagged'; reference?: string; snapshot?: SnapshotInfo & { ageMs: number } }
    | 'unscreenable' | 'unavailable'
  const askOnline = async (query: ScreeningQuery): Promise<OnlineAnswer> => {
    if (!config.online || clock() < skipOnlineUntil) return 'unavailable'
    lastAskedAt = clock()
    try {
      const verdict = await config.online.screen(query.address, query.chain)
      consecutiveFailures = 0
      onlineHealthy = true
      lastVerdictAt = clock()
      config.onOnlineResult?.('ok')
      // ozone-next answers from its own snapshot: that snapshot's age is the verdict's age.
      const answered = verdict.snapshot
      if (answered && answered.builtAt > clock() + FUTURE_SKEW_MS) return 'unavailable'
      return {
        status: verdict.flagged ? 'flagged' : 'clean', reference: verdict.reference,
        ...(answered ? { snapshot: { version: answered.version, createdAt: answered.builtAt, ageMs: Math.max(0, clock() - answered.builtAt) } } : {}),
      }
    } catch (error) {
      if (error instanceof OzoneUnscreenableError) {
        // An answer about this address only: it neither proves nor breaks health.
        config.onOnlineResult?.('unscreenable')
        return 'unscreenable'
      }
      onlineHealthy = false
      config.onOnlineResult?.('unavailable')
      if (++consecutiveFailures >= failureThreshold) {
        skipOnlineUntil = clock() + cooldownMs
        consecutiveFailures = 0
      }
      return 'unavailable'
    }
  }
  /**
   * An online answer resting on a snapshot older than the fresh limit is judged
   * as that snapshot: a flag stands, a clean verdict is degraded (review M4).
   */
  const fromOnline = (answer: Exclude<OnlineAnswer, 'unscreenable' | 'unavailable'>, local?: SnapshotInfo & { ageMs: number }): ProviderVerdict => {
    const stale = answer.snapshot !== undefined && config.freshSnapshotMs !== undefined && answer.snapshot.ageMs > config.freshSnapshotMs
    if (stale) return { status: answer.status, source: 'snapshot', snapshot: answer.snapshot, reference: answer.reference }
    const snapshot = answer.snapshot ?? local
    return { status: answer.status, source: 'online', ...(snapshot ? { snapshot } : {}), ...(answer.reference === undefined ? {} : { reference: answer.reference }) }
  }
  const one = async (query: ScreeningQuery): Promise<ProviderVerdict> => {
    const normalized = { address: normalizeAddress(query.address), chain: query.chain.toUpperCase() }
    const snapshot = snapshotNow()
    if (snapshot) {
      const local = config.snapshot.lookup(normalized)
      if (local.status === 'unsupported_chain') return { status: 'unscreenable', source: 'snapshot' }
      // A snapshot flag is final; a clean snapshot verdict may be refreshed online.
      if (local.status === 'flagged') return { status: 'flagged', source: 'snapshot', snapshot, reference: local.reference }
      const fresh = config.freshSnapshotMs !== undefined && snapshot.ageMs <= config.freshSnapshotMs
      if (fresh && !config.secondOpinion) return { status: 'clean', source: 'snapshot', snapshot, reference: local.reference }
      const online = await askOnline(normalized)
      // The snapshot covers this chain: an online outage or an online "cannot
      // screen" leaves the snapshot's own verdict (with its age) standing, as a
      // fallback when the live API is the primary basis.
      if (online === 'unavailable' || online === 'unscreenable') {
        return { status: 'clean', source: 'snapshot', snapshot, reference: local.reference, ...(livePrimary ? { fallback: true as const } : {}) }
      }
      return fromOnline(online, snapshot)
    }
    const online = await askOnline(normalized)
    if (online === 'unavailable') throw new ScreeningProviderUnavailableError()
    if (online === 'unscreenable') return { status: 'unscreenable', source: 'online' }
    return fromOnline(online)
  }
  const status = (): ProviderStatus => ({
    snapshot: snapshotNow(),
    livePrimary,
    // Healthy: a real verdict has come (F3), no failure streak is being waited
    // out, and a real verdict came within ten minutes of the last question
    // (answers that only say "cannot screen this one" for ten minutes are no
    // health either).
    online: !config.online ? 'disabled'
      : onlineHealthy && lastVerdictAt !== undefined && clock() >= skipOnlineUntil &&
        (lastAskedAt === undefined || lastAskedAt - lastVerdictAt <= 10 * 60_000) ? 'ok' : 'failing',
  })
  let probeTimer: ReturnType<typeof setTimeout> | undefined
  let probing = false
  let running = false
  let firstCheck: Promise<void> = Promise.resolve()
  const probe = async (): Promise<void> => {
    if (probing || !config.online || !config.healthProbe) return
    probing = true
    try {
      await askOnline({ address: normalizeAddress(config.healthProbe.address), chain: config.healthProbe.chain.toUpperCase() })
    } catch (_error) {
      // askOnline answers failures itself; nothing else to do here.
    } finally {
      probing = false
    }
  }
  const scheduleProbe = () => {
    if (!running) return
    probeTimer = setTimeout(() => {
      probe().finally(scheduleProbe)
    }, status().online === 'ok' ? probeHealthyIntervalMs : probeIntervalMs)
    probeTimer.unref?.()
  }
  return {
    async screen(queries) {
      const verdicts: Array<ProviderVerdict | undefined> = new Array(queries.length)
      let missing = false
      let next = 0
      const worker = async () => {
        for (let index = next++; index < queries.length; index = next++) {
          try {
            verdicts[index] = await one(queries[index])
          } catch (error) {
            if (!(error instanceof ScreeningProviderUnavailableError)) throw error
            // Only this query has no verdict: the others' answers (a flag above all) still count.
            missing = true
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, queries.length) }, worker))
      if (missing) throw new ScreeningProviderUnavailableError(verdicts)
      return verdicts as ProviderVerdict[]
    },
    status,
    local(queries, options) {
      const snapshot = snapshotNow()
      if (!snapshot) return undefined
      if (options?.anyAge !== true && (config.freshSnapshotMs === undefined || snapshot.ageMs > config.freshSnapshotMs)) return undefined
      return queries.map((query): ProviderVerdict => {
        const found = config.snapshot.lookup({ address: normalizeAddress(query.address), chain: query.chain.toUpperCase() })
        if (found.status === 'unsupported_chain') return { status: 'unscreenable', source: 'snapshot' }
        return { status: found.status, source: 'snapshot', snapshot, ...(found.reference === undefined ? {} : { reference: found.reference }) }
      })
    },
    start: () => {
      config.snapshot.start()
      if (running || !config.online || !config.healthProbe) return
      running = true
      firstCheck = probe()
      firstCheck.finally(scheduleProbe)
    },
    started: () => firstCheck,
    stop: () => {
      config.snapshot.stop()
      running = false
      if (probeTimer) clearTimeout(probeTimer)
      probeTimer = undefined
    },
  }
}
