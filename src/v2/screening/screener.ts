import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { normalizeAddress, THOR_CHAIN } from './addresses'
import { V2ScreeningRefusedError, V2ScreeningUnavailableError } from './errors'
import { ScreeningDecision, ScreeningLog, ScreeningLogEntry, ScreeningRecordFullError } from './log'
import { canonicalKey, CHAINS } from './ozone-client'
import { ProviderVerdict, ScreeningProvider, ScreeningProviderUnavailableError } from './provider'

/**
 * The node's screening policy over the Ozone provider (provider.ts):
 *
 * 1. Flagged, by the local snapshot or online: refuse. The provider cannot
 *    screen the address, or its chain is outside `chains`: refuse.
 * 2. Clean online, or clean in a snapshot no older than `snapshotMaxAgeMs`:
 *    allow.
 * 3. Degraded (the last verified snapshot is older than that, for example
 *    because updates fail, and Ozone's online API gives no answer): only a
 *    deposit attestation may use it (node duty 1: the caller asks with
 *    `allowDegraded`, and the attestation is marked); every other screening
 *    is unavailable. With the strict switch, refuse. Otherwise allow a clean
 *    snapshot verdict unless Ozone flagged the address online within
 *    `recentTtlMs` (about 24 h), and only while the snapshot is younger than
 *    `degradedMaxAgeMs` (at most seven days).
 * 4. No snapshot and no online answer: allow, for a deposit attestation only,
 *    an address Ozone found clean online within `recentTtlMs`, and never in
 *    strict mode. A recent online flag refuses whatever asked.
 * 5. Strict comes from configuration now and from the contract's node mimir
 *    once it has one (`strict()` is read on every decision).
 * 5a. Fallback: with Ozone's live API as the primary basis (second opinion),
 *    a clean verdict from the fresh snapshot because the live API gave no
 *    answer is the backup at work. A deposit approval on it is marked (like
 *    a degraded one); a relay or a funding source may use it while the
 *    snapshot is fresh; strict refuses it, and with the live API down a
 *    strict node can screen nothing new (`unavailable`, no heartbeat).
 * 6. Every decision is appended to the screening log before the request may
 *    continue; a decision that cannot be recorded is not used (fail closed).
 *    A full record (log.ts bounds) is therefore "unavailable": new screenings
 *    are refused and the node publishes it (a v2 node also sends no heartbeat).
 *    Errata E-75 (14), E-80: a line kept out of the record's reserve (log.ts, on a
 *    Strict node the attest routes at three quarters of a bound and signed calls at
 *    seven eighths) is refused there: its screening is unavailable, and `mode()` stays
 *    what it is, so proof-carrying exits and reject votes go on.
 * 7. The recent online verdicts that degraded decisions consult are restored
 *    from the log at start. A restore that could not read the whole window
 *    (an oversized, corrupt or unreadable day file) never stops the node:
 *    degraded decisions are then refused until one recent window has passed
 *    since the start (a flag they would need may be missing); a flag that is
 *    known still refuses.
 * 8. Exits are never blocked by the age of the screening basis (`exit` option;
 *    relayScreening.ts decides which relays are exits: a withdrawal, a call of
 *    a sub-wallet). An exit is screened on the last verified snapshot however
 *    old it is: a flag in it refuses (the node's policy stays), a clean verdict
 *    passes, also past the snapshot limits of rules 2 and 3 and under the strict
 *    switch (no vote or switch applies to withdrawals). With no verified
 *    snapshot and no answer online there is no list to screen against, and the
 *    exit goes on. A flag Ozone returned online in the recent window refuses
 *    in every case. Both are recorded (`exit_stale_snapshot`, `exit_no_snapshot`),
 *    counted, and warned about (at most hourly), and `describe()` says so.
 *    `exitsRequireFresh` (REDACTED_EXITS_REQUIRE_FRESH_SCREENING) switches the
 *    rule off: an exit then follows rules 1 to 7 like every other relay.
 */
export type ScreeningTarget = {
  address: string
  /** THORChain chain code of the address (THOR, BTC, ETH, ...). */
  chain: string
  purpose: string
  /**
   * Screened in addition to the request's own addresses (a same-key twin of
   * a depositor): a flag refuses like any other, but an address the provider
   * cannot screen (a chain its snapshot does not cover) is skipped instead of
   * refusing the request. No verdict at all is still unavailable.
   */
  optional?: boolean
}

export type ScreeningMode = 'ozone' | 'degraded' | 'unavailable'

/** What a passed screening rests on. */
export type ScreeningReport = {
  /**
   * At least one address passed on a degraded basis (a snapshot past its
   * age limit, or only a recent online verdict): no live Ozone answer. A
   * node-network contract then takes the attestation only marked degraded.
   */
  degraded: boolean
}

/** A flag and what it rests on: the evidence a reject vote cites (D10 duty 10). */
export type FlagEvidence = {
  address: string
  chain: string
  purposes: string[]
  basis: ScreeningDecision['basis']
  /** Ozone's reference: its list sources, or the snapshot version with the reason codes (an incident's among them). */
  reference?: string
  snapshotVersion?: string
}

/** Every target decided and recorded, without refusing: the flags with their evidence, and what had no verdict. */
export type FlagScreening = {
  flags: FlagEvidence[]
  /** A target this node cannot screen (never a reason to act on its own). */
  unscreenable: boolean
  /** A target without a verdict now (never a reason to act on its own). */
  unavailable: boolean
}

/**
 * This screening is for an exit (rule 8 above): a withdrawal or another relay that moves value out. Ignored when the node was
 * started with `exitsRequireFresh`, so a caller never needs to know the setting.
 */
export type ExitOption = { exit?: boolean }

export type ScreenOptions = ExitOption & {
  /**
   * A degraded verdict may pass (node duty 1: deposit attestations only, which
   * are then marked degraded). Without it degraded screening is unavailable.
   */
  allowDegraded?: boolean
}

export type Screener = {
  /** Resolves when every target is clean; throws V2ScreeningRefusedError or V2ScreeningUnavailableError. */
  screen(targets: ScreeningTarget[], options?: ScreenOptions): Promise<ScreeningReport>
  /**
   * One verdict per address and chain (key `CHAIN:address`, see
   * holdBack.ts `sourceKey`) without refusing anything: for the funding
   * sources of a shield, where the accounting holds back what a flagged or
   * unscreenable source paid instead of refusing the shield. Every decision
   * is recorded like `screen`'s. Throws V2ScreeningUnavailableError when an
   * address has no verdict now (fail closed: nothing is decided on a guess).
   */
  verdicts(targets: ScreeningTarget[], options?: ExitOption): Promise<Map<string, 'clean' | 'flagged' | 'unscreenable'>>
  /**
   * The same key's other encodings (twins.ts) of relay destinations and shield
   * funding sources: the keys (`CHAIN:address`) that are flagged. There are
   * many (about a dozen per address), so they are looked up in the fresh
   * verified local snapshot, with the flags Ozone returned online within the
   * recent window, and add no online call and no record line unless flagged;
   * a flag is recorded like any decision (a refusal or a hold rests on it).
   * Without a fresh snapshot they are screened like any address (online,
   * recorded). A chain this node does not screen, or its snapshot does not
   * cover, is skipped. Throws V2ScreeningUnavailableError when one has no
   * verdict at all, or its flag cannot be recorded. For an exit the snapshot
   * counts at any age.
   */
  sameKeyFlags?(twins: ScreeningTarget[], options?: ExitOption): Promise<Set<string>>
  /**
   * A look into this node's own lists and nothing else, for an address that is not about to be paid yet (a driver package's home and its
   * swap's destination at the hand-over, hours or days before the payout: a record line or an online call then would date the swap to
   * whoever reads the record or Ozone's request log). The targets are looked up in the last verified local snapshot at any age, with the
   * flags Ozone returned online within the recent window. No online call is made and no line is written, unless an address is flagged:
   * that decision is recorded like any other (a refusal rests on it; a flag that cannot be recorded throws V2ScreeningUnavailableError).
   * `unscreenable`: a target (not an optional one) is on a chain this node does not screen, so its payment would be refused.
   * `undefined`: there is no local list to look in; nothing was asked and nothing written, and the caller goes on without a verdict (the
   * payment's own screening decides, when the payment is about to be public).
   */
  localFlags?(targets: ScreeningTarget[]): Promise<{ flagged: Set<string>; unscreenable: boolean } | undefined>
  /**
   * The pending entries of the admission window (D10): each target decided
   * and recorded exactly like `screen()` (never on a degraded clean basis;
   * strict screening and a full record apply), but a flag is returned with
   * its evidence instead of refusing. The caller acts on a flag only.
   */
  flags?(targets: ScreeningTarget[], options?: ExitOption): Promise<FlagScreening>
  mode(): ScreeningMode
  strict(): boolean
  /** Whether this node screens addresses of `chain` (REDACTED_SCREENING_CHAINS, THOR always). */
  screens?(chain: string): boolean
  /** Whether a clean address can currently be served (for heartbeats and discovery). */
  canServe(): boolean
  /** Rebuilds the recent online verdicts from the log (at startup); never throws. */
  restore(): number
  /**
   * Snapshot age and online state for the discovery endpoint (and a full record, when it is). `snapshot.stale`: older than the
   * freshness limit. `exits`: what a withdrawal or another exit is screened on now (rule 8), and whether the node insists on a
   * fresh basis for them (`require_fresh`: then it refuses them while the basis is stale or missing, like every relay).
   */
  describe(): {
    mode: ScreeningMode; strict: boolean; snapshot?: { version: string; age_seconds: number; stale?: boolean }; online: string
    exits?: { screened_on: ExitBasis; require_fresh: boolean }
    record_full?: string
  }
}

/** What an exit is screened on right now: Ozone's live API, a snapshot within the freshness limit, the last verified snapshot past it, or nothing (none was ever loaded and the live API gives no answer). */
export type ExitBasis = 'live_api' | 'fresh_snapshot' | 'stale_snapshot' | 'nothing'

/** Every chain THORChain can pay out on (THORNode v3.20.3), plus THORChain itself. */
export const THORCHAIN_CHAINS = [
  'THOR', 'BTC', 'ETH', 'BSC', 'AVAX', 'BASE', 'LTC', 'BCH', 'DOGE', 'GAIA', 'TRON', 'XRP', 'SOL', 'ZEC',
  'ADA', 'DOT', 'XMR', 'POL', 'SUI', 'TAO',
]
export const DEFAULT_FRESH_TTL_MS = 10 * 60_000
export const DEFAULT_RECENT_TTL_MS = 24 * 60 * 60_000
export const DEFAULT_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000
export const DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS = 7 * 24 * 60 * 60_000
/** The hard maximum: a snapshot is never used past seven days, strict or not, whatever the configuration. */
export const MAX_SNAPSHOT_DEGRADED_AGE_MS = 7 * 24 * 60 * 60_000
const MAX_TARGETS = 64
/** Funding sources of one shield (holdBack.ts bounds them per denomination and in total). */
const MAX_VERDICT_TARGETS = 4_096
const MAX_CACHE_ENTRIES = 200_000
/** Same-key twins in one call: about a dozen per funding source or relay target. */
const MAX_TWIN_TARGETS = 16 * MAX_VERDICT_TARGETS

type Remembered = { flagged: boolean; at: number; reference?: string }

/**
 * The key under which verdicts are remembered (fresh and recent, and when
 * restored from the log): Ozone's canonical key, so a verdict about one key
 * holder covers every chain code that reads it the same way (one `evm:0x…`
 * for ETH, BSC, BASE, AVAX and POL; one cashaddr for BCH's forms). A chain
 * Ozone's client does not know, or an address invalid for its chain, keeps
 * its per-chain key. Decisions and `verdicts()` stay per chain code.
 */
export const verdictMemoryKey = (address: string, chain: string): string => {
  const upper = chain.toUpperCase()
  const normalized = normalizeAddress(address)
  return (Object.prototype.hasOwnProperty.call(CHAINS, upper) ? canonicalKey(normalized, upper) : null) ?? `${upper}:${normalized}`
}

export const createScreener = (config: {
  provider: ScreeningProvider
  log: ScreeningLog
  /** Chain codes this node screens; THOR is always included. */
  chains: Iterable<string>
  /**
   * Open-all N6: more chain codes, asked at each screening (the Strict node: the chains THORNode's `inbound_addresses` lists beyond the
   * built-in ones, each with an address family; hops/node/inboundChains.ts). Ozone must still cover the chain: a chain neither its live
   * API nor its snapshot knows is unscreenable all the same.
   */
  moreChains?: () => ReadonlySet<string>
  strict: () => boolean
  freshTtlMs?: number
  recentTtlMs?: number
  snapshotMaxAgeMs?: number
  snapshotDegradedMaxAgeMs?: number
  /**
   * REDACTED_EXITS_REQUIRE_FRESH_SCREENING (default off): an exit is judged like every other relay (rule 8 does not apply):
   * it waits for a fresh basis and is refused while the snapshot is stale or missing, or strict screening says so.
   */
  exitsRequireFresh?: boolean
  /** Bound on one whole screening (all targets). */
  deadlineMs?: number
  clock?: () => number
  metrics?: V2RelayMetrics
  /** Fixed-text operator lines (a full record, an incomplete restore, an exit on a stale basis); never request data. */
  warn?: (line: string) => void
}): Screener => {
  const clock = config.clock ?? Date.now
  const metrics = config.metrics ?? noRelayMetrics
  const freshTtlMs = config.freshTtlMs ?? DEFAULT_FRESH_TTL_MS
  const recentTtlMs = config.recentTtlMs ?? DEFAULT_RECENT_TTL_MS
  const snapshotMaxAgeMs = config.snapshotMaxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE_MS
  const snapshotDegradedMaxAgeMs = config.snapshotDegradedMaxAgeMs ?? DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS
  const exitsRequireFresh = config.exitsRequireFresh === true
  const deadlineMs = config.deadlineMs ?? 10_000
  const warn = config.warn ?? (() => undefined)
  /** Until then the recent online verdicts may lack flags (an incomplete restore): no degraded pass. */
  let recentIncompleteUntil = 0
  const recentIncomplete = () => clock() < recentIncompleteUntil
  let lastFullWarning = -Infinity
  let lastReserveWarning = -Infinity
  /** An exit decided on a stale snapshot or on no list: said at most once an hour per kind (fixed text, never request data). */
  const lastExitWarning = { stale: -Infinity, nothing: -Infinity }
  const warnExit = (kind: 'stale' | 'nothing') => {
    if (clock() - lastExitWarning[kind] < 3_600_000) return
    lastExitWarning[kind] = clock()
    const snapshot = config.provider.status().snapshot
    warn(kind === 'stale'
      ? `Exits are screened on a stale Ozone snapshot${snapshot ? ` (version ${snapshot.version}, ${Math.floor(snapshot.ageMs / 3_600_000)} h old; the freshness limit is ${Math.round(snapshotMaxAgeMs / 3_600_000)} h)` : ''}: ` +
        'withdrawals and other exits are relayed on the last verified snapshot, while deposits, shields and everything else wait for a fresh basis'
      : 'Exits are screened on no Ozone list: no verified snapshot is usable (none is loaded, or its date is ahead of this host\'s clock) and the live API gives no answer; ' +
        `withdrawals and other exits are relayed without a check of the addresses they name (a flag Ozone returned in the last ${Math.round(recentTtlMs / 3_600_000)} h still refuses)`)
  }
  /** Whether a screening is decided under rule 8: asked for as an exit, and the node does not insist on a fresh basis. */
  const exitMode = (options?: ExitOption): boolean => options?.exit === true && !exitsRequireFresh
  if (!Number.isSafeInteger(freshTtlMs) || freshTtlMs < 0 || freshTtlMs > 3_600_000 ||
      !Number.isSafeInteger(recentTtlMs) || recentTtlMs < freshTtlMs || recentTtlMs > 7 * 24 * 3_600_000 ||
      !Number.isSafeInteger(snapshotMaxAgeMs) || snapshotMaxAgeMs < 60_000 ||
      !Number.isSafeInteger(snapshotDegradedMaxAgeMs) || snapshotDegradedMaxAgeMs < snapshotMaxAgeMs ||
      snapshotDegradedMaxAgeMs > MAX_SNAPSHOT_DEGRADED_AGE_MS ||
      !Number.isSafeInteger(deadlineMs) || deadlineMs < 1_000 || deadlineMs > 60_000) {
    throw new Error('Invalid screening settings')
  }
  const baseChains = new Set([THOR_CHAIN, ...[...config.chains].map(chain => chain.toUpperCase())])
  const chains = { has: (chain: string): boolean => baseChains.has(chain) || config.moreChains?.().has(chain) === true }
  /** Verdicts reused while fresh (online or fresh-snapshot answers). */
  const fresh = new Map<string, Remembered>()
  /** Online verdicts kept for degraded decisions (restored from the log). */
  const recent = new Map<string, Remembered>()
  const remember = (map: Map<string, Remembered>, key: string, value: Remembered) => {
    map.delete(key)
    map.set(key, value)
    while (map.size > MAX_CACHE_ENTRIES) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  const mode = (): ScreeningMode => {
    // A record that cannot take a new decision cannot screen anything new (duty 4, duty 5).
    if (config.log.full?.()) return 'unavailable'
    const status = config.provider.status()
    // Strict refuses every fallback: with the live API primary and not answering, nothing new passes.
    if (status.livePrimary && status.online !== 'ok' && config.strict()) return 'unavailable'
    const age = status.snapshot?.ageMs
    if (status.online === 'ok' || (age !== undefined && age <= snapshotMaxAgeMs)) return 'ozone'
    if (age !== undefined && !config.strict() && age <= snapshotDegradedMaxAgeMs) return 'degraded'
    return 'unavailable'
  }
  /** What an exit is screened on now (rule 8): the live API, a snapshot within its limit, the last verified snapshot past it, or nothing. */
  const exitBasis = (): ExitBasis => {
    const status = config.provider.status()
    const fresh = status.snapshot !== undefined && status.snapshot.ageMs <= snapshotMaxAgeMs
    // With the live API as the primary basis the snapshot is its backup; otherwise a fresh snapshot answers alone.
    if (fresh && !status.livePrimary) return 'fresh_snapshot'
    if (status.online === 'ok') return 'live_api'
    if (status.snapshot === undefined) return 'nothing'
    return fresh ? 'fresh_snapshot' : 'stale_snapshot'
  }
  metrics.gauge('screening.mode_ozone', () => (mode() === 'ozone' ? 1 : 0))
  metrics.gauge('screening.mode_degraded', () => (mode() === 'degraded' ? 1 : 0))
  metrics.gauge('screening.snapshot_age_h', () => {
    const age = config.provider.status().snapshot?.ageMs
    return age === undefined ? -1 : age / 3_600_000
  })
  // 1 while an exit would be screened on a stale snapshot or on nothing (rule 8): the value for an alert.
  metrics.gauge('screening.exits_on_stale_basis', () => (['stale_snapshot', 'nothing'].includes(exitBasis()) ? 1 : 0))

  /** `key`: per chain code (decisions, verdicts()); `memory`: the verdict memory key (verdictMemoryKey). */
  type Target = { key: string; memory: string; address: string; chain: string; purposes: string[]; optional: boolean }
  type Outcome = {
    decision?: ScreeningDecision; flagged?: boolean; unscreenable?: boolean; unavailable?: boolean; degraded?: boolean
    /** A verdict reused from the fresh memory (an online one): what it rests on, for a flag's evidence. */
    remembered?: { basis: ScreeningDecision['basis']; reference?: string }
  }

  const snapshotFields = (verdict: ProviderVerdict) =>
    'snapshot' in verdict && verdict.snapshot
      ? { snapshotVersion: verdict.snapshot.version, snapshotAgeSeconds: Math.round(verdict.snapshot.ageMs / 1_000) }
      : {}

  // Errata E-75, the recheck of release B: a clean verdict is remembered only once its line is on the record (`later`, after the write): remembered before it, a retry
  // within the 10 fresh minutes passed on a decision with no line, against "a decision that cannot be recorded is not used". A flag is remembered at once: a refusal
  // stands whether or not its line can be written.
  const judge = (target: Target, verdict: ProviderVerdict, allowDegraded: boolean, exit: boolean, later: Array<() => void>): Outcome => {
    const base = { address: target.address, chain: target.chain, purposes: target.purposes }
    if (verdict.status === 'unscreenable') {
      metrics.count('screening.provider.unscreenable')
      return { unscreenable: true, decision: { ...base, result: 'unscreenable', basis: 'ozone_unsupported' } }
    }
    const reference = verdict.reference === undefined ? {} : { ozoneReference: verdict.reference }
    if (verdict.source === 'online') {
      const keep = () => {
        remember(fresh, target.memory, { flagged: verdict.status === 'flagged', at: clock(), reference: verdict.reference })
        remember(recent, target.memory, { flagged: verdict.status === 'flagged', at: clock(), reference: verdict.reference })
      }
      if (verdict.status === 'flagged') keep()
      else later.push(keep)
      metrics.count(`screening.online.${verdict.status}`)
      return { flagged: verdict.status === 'flagged', decision: {
        ...base, result: verdict.status, basis: 'ozone_online', ...reference, ...snapshotFields(verdict),
      } }
    }
    const age = verdict.snapshot?.ageMs ?? Infinity
    if (verdict.status === 'flagged') {
      metrics.count('screening.snapshot.flagged')
      return { flagged: true, decision: { ...base, result: 'flagged', basis: 'ozone_snapshot', ...reference, ...snapshotFields(verdict) } }
    }
    if (age <= snapshotMaxAgeMs && verdict.fallback) {
      // The live API gave no answer: the fresh snapshot is its backup (never cached as fresh, so the
      // live API is asked again). Strict refuses every fallback, an exit excepted (rule 8: no switch
      // applies to withdrawals); a deposit approval on it is marked.
      if (config.strict() && !exit) {
        metrics.count('screening.fallback.strict_refused')
        return { unavailable: true }
      }
      metrics.count('screening.fallback.allowed')
      return { degraded: allowDegraded, decision: {
        ...base, result: 'clean', basis: 'snapshot_fallback', ...reference, ...snapshotFields(verdict),
      } }
    }
    if (age <= snapshotMaxAgeMs) {
      later.push(() => remember(fresh, target.memory, { flagged: false, at: clock(), reference: verdict.reference }))
      metrics.count('screening.snapshot.clean')
      return { decision: { ...base, result: 'clean', basis: 'ozone_snapshot', ...reference, ...snapshotFields(verdict) } }
    }
    // Degraded: the snapshot is older than the configured limit. (An exit is no such case: rule 8.)
    if (!exit && (config.strict() || age > snapshotDegradedMaxAgeMs)) {
      metrics.count(config.strict() ? 'screening.degraded.strict_refused' : 'screening.degraded.too_old')
      return { unavailable: true }
    }
    const earlier = recent.get(target.memory)
    if (earlier?.flagged && clock() - earlier.at <= recentTtlMs) {
      metrics.count('screening.degraded.recent_flag')
      return { flagged: true, decision: {
        ...base, result: 'flagged', basis: 'recent_ozone', ...snapshotFields(verdict),
        ...(earlier.reference === undefined ? {} : { ozoneReference: earlier.reference }),
      } }
    }
    if (exit) {
      // Rule 8: the last verified snapshot says clean, however old it is. Never remembered as fresh: a later request that is
      // no exit must not pass on it.
      metrics.count('screening.exit.stale_snapshot')
      warnExit('stale')
      return { decision: { ...base, result: 'clean', basis: 'exit_stale_snapshot', ...reference, ...snapshotFields(verdict) } }
    }
    // Node duty 1: degraded screening for a deposit attestation only (marked); nothing else is signed on it.
    if (!allowDegraded || recentIncomplete()) {
      metrics.count('screening.degraded.refused')
      return { unavailable: true }
    }
    metrics.count('screening.degraded.allowed')
    return { degraded: true, decision: { ...base, result: 'clean', basis: 'degraded_snapshot', ...reference, ...snapshotFields(verdict) } }
  }

  /**
   * No verdict from the provider at all: a recent online flag refuses; a
   * recent clean verdict serves a deposit attestation only, never in strict mode.
   * An exit (rule 8) goes on: with no verified snapshot and no live answer there is
   * no list to screen against, and only a recent online flag still refuses it.
   */
  const withoutProvider = (target: Target, allowDegraded: boolean, exit: boolean): Outcome => {
    const earlier = recent.get(target.memory)
    if (exit) {
      const base = { address: target.address, chain: target.chain, purposes: target.purposes }
      const known = earlier !== undefined && clock() - earlier.at <= recentTtlMs
      const reference = earlier?.reference === undefined ? {} : { ozoneReference: earlier.reference }
      if (known && earlier.flagged) {
        metrics.count('screening.degraded.recent_flag')
        return { flagged: true, decision: { ...base, result: 'flagged', basis: 'recent_ozone', ...reference } }
      }
      metrics.count('screening.exit.no_snapshot')
      warnExit('nothing')
      // A same-key twin of an address of the request: nothing to ask, nothing worth a line of the record.
      if (target.optional) return {}
      return { decision: { ...base, result: 'clean', basis: known ? 'recent_ozone' : 'exit_no_snapshot', ...(known ? reference : {}) } }
    }
    if (config.strict() || !earlier || clock() - earlier.at > recentTtlMs || (!earlier.flagged && (!allowDegraded || recentIncomplete()))) {
      metrics.count(earlier && !earlier.flagged && !allowDegraded && !config.strict() && clock() - earlier.at <= recentTtlMs
        ? 'screening.degraded.refused' : 'screening.unavailable.no_verdict')
      return { unavailable: true }
    }
    const base = { address: target.address, chain: target.chain, purposes: target.purposes }
    metrics.count(earlier.flagged ? 'screening.degraded.recent_flag' : 'screening.degraded.recent_clean')
    return { flagged: earlier.flagged, degraded: !earlier.flagged, decision: {
      ...base, result: earlier.flagged ? 'flagged' : 'clean', basis: 'recent_ozone',
      ...(earlier.reference === undefined ? {} : { ozoneReference: earlier.reference }),
    } }
  }

  /** One decision per address and chain (purposes recorded together), each recorded before it is used. */
  const decide = async (targets: ScreeningTarget[], maxTargets: number, allowDegraded: boolean, exit = false):
    Promise<Array<{ key: string; outcome: Outcome; optional: boolean }>> => {
    const unique = new Map<string, Target>()
    for (const target of targets) {
      if (typeof target.address !== 'string' || typeof target.chain !== 'string' || !target.address) {
        throw new V2ScreeningRefusedError('unscreenable')
      }
      const address = normalizeAddress(target.address)
      const chain = target.chain.toUpperCase()
      const key = `${chain}:${address}`
      const entry = unique.get(key)
      if (entry) {
        if (!entry.purposes.includes(target.purpose)) entry.purposes.push(target.purpose)
        entry.optional = entry.optional && target.optional === true
      } else {
        unique.set(key, { key, memory: verdictMemoryKey(address, chain), address, chain, purposes: [target.purpose], optional: target.optional === true })
      }
    }
    if (unique.size > maxTargets) throw new V2ScreeningRefusedError('unscreenable')
    const outcomes: Array<{ key: string; outcome: Outcome; optional?: boolean }> = []
    const ask: Target[] = []
    const later: Array<() => void> = []
    for (const target of unique.values()) {
      if (!chains.has(target.chain)) {
        metrics.count('screening.refused.chain')
        outcomes.push({ key: target.key, outcome: { unscreenable: true, decision: {
          address: target.address, chain: target.chain, purposes: target.purposes, result: 'unscreenable', basis: 'chain_policy',
        } } })
        continue
      }
      const cached = fresh.get(target.memory)
      if (cached && clock() - cached.at <= freshTtlMs) {
        metrics.count('screening.cache_hit')
        // A remembered flag is always an online verdict (snapshot flags are looked up again).
        outcomes.push({ key: target.key, outcome: { flagged: cached.flagged, remembered: {
          basis: cached.flagged ? 'ozone_online' : 'ozone_snapshot', ...(cached.reference === undefined ? {} : { reference: cached.reference }),
        } } })
        continue
      }
      ask.push(target)
    }
    if (ask.length) {
      let verdicts: ReadonlyArray<ProviderVerdict | undefined> | undefined
      // The provider failed in a way it does not name (a fault, never "there is no list"): not even an exit goes on.
      let faulted = false
      try {
        verdicts = await config.provider.screen(ask.map(target => ({ address: target.address, chain: target.chain })))
      } catch (error) {
        // Judged per target: a verdict that arrived (a flag above all) is used, recorded and
        // remembered even when a sibling's did not; only targets without one fall back (audit).
        if (error instanceof ScreeningProviderUnavailableError) verdicts = error.partial
        else {
          metrics.count('screening.provider.error')
          faulted = true
        }
      }
      const answered = verdicts && verdicts.length === ask.length ? verdicts : undefined
      ask.forEach((target, index) => {
        const verdict = answered?.[index]
        outcomes.push({ key: target.key, outcome: verdict ? judge(target, verdict, allowDegraded, exit, later) : withoutProvider(target, allowDegraded, exit && !faulted) })
      })
    }
    const decisions = outcomes.flatMap(({ outcome }) => (outcome.decision ? [outcome.decision] : []))
    try {
      config.log.append(decisions)
      for (const keep of later) keep()
    } catch (error) {
      if (error instanceof ScreeningRecordFullError && error.reserve) {
        metrics.count(`screening.record_reserve.${error.bound}`)
        if (clock() - lastReserveWarning >= 3_600_000) {
          lastReserveWarning = clock()
          warn(`Screening record at its reserve (${error.bound === 'day' ? 'of the day file bound, until 00:00 UTC' : 'of the total bound, until whole days are archived'}): ` +
            'attestations stop at three quarters of it and signed calls at seven eighths; withdrawals and reject votes use the rest')
        }
      } else if (error instanceof ScreeningRecordFullError) {
        metrics.count(`screening.record_full.${error.bound}`)
        if (clock() - lastFullWarning >= 3_600_000) {
          lastFullWarning = clock()
          warn(`Screening record full (${error.bound === 'day' ? 'the day file bound, until 00:00 UTC' : 'the total bound, until whole days are archived'}): ` +
            'new screenings are refused (a decision that cannot be recorded is not used)')
        }
      } else {
        metrics.count('screening.log_failed')
      }
      throw new V2ScreeningUnavailableError()
    }
    return outcomes.map(item => ({ ...item, optional: unique.get(item.key)?.optional === true }))
  }

  const screenAll = async (targets: ScreeningTarget[], options: ScreenOptions = {}): Promise<ScreeningReport> => {
    const decided = await decide(targets, MAX_TARGETS, options.allowDegraded === true, exitMode(options))
    // An optional address the provider cannot screen is skipped (nothing else about it is).
    const outcomes = decided.filter(item => !(item.optional && item.outcome.unscreenable)).map(item => item.outcome)
    if (outcomes.some(outcome => outcome.flagged)) {
      metrics.count('screening.refused.flagged')
      throw new V2ScreeningRefusedError('flagged')
    }
    if (outcomes.some(outcome => outcome.unscreenable)) {
      metrics.count('screening.refused.unscreenable')
      throw new V2ScreeningRefusedError('unscreenable')
    }
    if (outcomes.some(outcome => outcome.unavailable)) {
      metrics.count('screening.unavailable')
      throw new V2ScreeningUnavailableError()
    }
    metrics.count('screening.passed')
    return { degraded: outcomes.some(outcome => outcome.degraded) }
  }

  const flagsOf = async (targets: ScreeningTarget[], options?: ExitOption): Promise<FlagScreening> => {
    const decided = await decide(targets, MAX_TARGETS, false, exitMode(options))
    const flags: FlagEvidence[] = []
    let unscreenable = false
    let unavailable = false
    for (const { key, outcome, optional } of decided) {
      if (outcome.flagged) {
        const [chain, ...rest] = key.split(':')
        const decision = outcome.decision
        flags.push({
          address: decision?.address ?? rest.join(':'), chain: decision?.chain ?? chain,
          purposes: decision?.purposes ?? targets.filter(target => `${target.chain.toUpperCase()}:${normalizeAddress(target.address)}` === key)
            .map(target => target.purpose),
          basis: decision?.basis ?? outcome.remembered?.basis ?? 'ozone_online',
          ...((decision?.ozoneReference ?? outcome.remembered?.reference) === undefined ? {}
            : { reference: decision?.ozoneReference ?? outcome.remembered?.reference }),
          ...(decision?.snapshotVersion === undefined ? {} : { snapshotVersion: decision.snapshotVersion }),
        })
      } else if (outcome.unscreenable) {
        if (!optional) unscreenable = true
      } else if (outcome.unavailable) {
        unavailable = true
      }
    }
    metrics.count(flags.length ? 'screening.flags.flagged' : 'screening.flags.clean')
    return { flags, unscreenable, unavailable }
  }

  const sameKeyFlags = async (twins: ScreeningTarget[], options?: ExitOption): Promise<Set<string>> => {
    const exit = exitMode(options)
    const unique = new Map<string, Target>()
    for (const twin of twins) {
      if (typeof twin.address !== 'string' || typeof twin.chain !== 'string' || !twin.address) continue
      const address = normalizeAddress(twin.address)
      const chain = twin.chain.toUpperCase()
      // Not a chain this node screens: nothing to look up (a twin never refuses for that).
      if (!chains.has(chain)) continue
      const key = `${chain}:${address}`
      const entry = unique.get(key)
      if (entry) {
        if (!entry.purposes.includes(twin.purpose)) entry.purposes.push(twin.purpose)
      } else {
        unique.set(key, { key, memory: verdictMemoryKey(address, chain), address, chain, purposes: [twin.purpose], optional: true })
      }
    }
    if (unique.size > MAX_TWIN_TARGETS) throw new V2ScreeningRefusedError('unscreenable')
    const targets = [...unique.values()]
    const flagged = new Set<string>()
    if (!targets.length) return flagged
    // For an exit the snapshot counts at any age (rule 8): the same lookup, nothing asked online.
    const local = config.provider.local?.(targets.map(target => ({ address: target.address, chain: target.chain })), exit ? { anyAge: true } : undefined)
    if (!local || local.length !== targets.length) {
      // No fresh snapshot (for an exit: none at all): every twin is screened like any address (online, recorded).
      let unavailable = false
      for (const { key, outcome } of await decide(targets.map(target => ({ address: target.address, chain: target.chain,
        purpose: target.purposes[0], optional: true })), MAX_TWIN_TARGETS, false, exit)) {
        if (outcome.flagged) flagged.add(key)
        else if (outcome.unavailable) unavailable = true
      }
      if (unavailable) {
        metrics.count('screening.unavailable')
        throw new V2ScreeningUnavailableError()
      }
      return flagged
    }
    const decisions: ScreeningDecision[] = []
    targets.forEach((target, index) => {
      const verdict = local[index]
      const base = { address: target.address, chain: target.chain, purposes: target.purposes }
      const earlier = recent.get(target.memory)
      if (verdict.status === 'flagged') {
        flagged.add(target.key)
        decisions.push({ ...base, result: 'flagged', basis: 'ozone_snapshot',
          ...(verdict.reference === undefined ? {} : { ozoneReference: verdict.reference }), ...snapshotFields(verdict) })
      } else if (earlier?.flagged && clock() - earlier.at <= recentTtlMs) {
        flagged.add(target.key)
        decisions.push({ ...base, result: 'flagged', basis: 'recent_ozone',
          ...(earlier.reference === undefined ? {} : { ozoneReference: earlier.reference }) })
      }
    })
    if (decisions.length) {
      metrics.count('screening.same_key.flagged')
      try {
        config.log.append(decisions)
      } catch (_error) {
        metrics.count('screening.log_failed')
        throw new V2ScreeningUnavailableError()
      }
    }
    return flagged
  }

  const localFlags = async (given: ScreeningTarget[]): Promise<{ flagged: Set<string>; unscreenable: boolean } | undefined> => {
    const unique = new Map<string, Target>()
    let unscreenable = false
    for (const target of given) {
      if (typeof target.address !== 'string' || typeof target.chain !== 'string' || !target.address) throw new V2ScreeningRefusedError('unscreenable')
      const address = normalizeAddress(target.address)
      const chain = target.chain.toUpperCase()
      if (!chains.has(chain)) {
        // Rule 1 for the address itself; a same-key twin on such a chain is nothing to look up.
        if (!target.optional) unscreenable = true
        continue
      }
      const key = `${chain}:${address}`
      const entry = unique.get(key)
      if (entry) {
        if (!entry.purposes.includes(target.purpose)) entry.purposes.push(target.purpose)
      } else {
        unique.set(key, { key, memory: verdictMemoryKey(address, chain), address, chain, purposes: [target.purpose], optional: target.optional === true })
      }
    }
    if (unique.size > MAX_TWIN_TARGETS) throw new V2ScreeningRefusedError('unscreenable')
    const targets = [...unique.values()]
    const flagged = new Set<string>()
    if (!targets.length) return { flagged, unscreenable }
    const local = config.provider.local?.(targets.map(target => ({ address: target.address, chain: target.chain })), { anyAge: true })
    if (!local || local.length !== targets.length) return undefined
    const decisions: ScreeningDecision[] = []
    targets.forEach((target, index) => {
      const verdict = local[index]
      const base = { address: target.address, chain: target.chain, purposes: target.purposes }
      const earlier = recent.get(target.memory)
      if (verdict.status === 'flagged') {
        flagged.add(target.key)
        decisions.push({ ...base, result: 'flagged', basis: 'ozone_snapshot',
          ...(verdict.reference === undefined ? {} : { ozoneReference: verdict.reference }), ...snapshotFields(verdict) })
      } else if (earlier?.flagged && clock() - earlier.at <= recentTtlMs) {
        flagged.add(target.key)
        decisions.push({ ...base, result: 'flagged', basis: 'recent_ozone',
          ...(earlier.reference === undefined ? {} : { ozoneReference: earlier.reference }) })
      }
    })
    if (decisions.length) {
      metrics.count('screening.local.flagged')
      try {
        config.log.append(decisions)
      } catch (_error) {
        metrics.count('screening.log_failed')
        throw new V2ScreeningUnavailableError()
      }
    }
    return { flagged, unscreenable }
  }

  const withDeadline = async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new V2ScreeningUnavailableError()), deadlineMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return {
    screen: (targets, options) => withDeadline(screenAll(targets, options)),
    verdicts: (targets, options) => withDeadline((async () => {
      const verdicts = new Map<string, 'clean' | 'flagged' | 'unscreenable'>()
      let unavailable = false
      // Funding sources of a shield: never on a degraded basis (node duty 1). An exit's own addresses are no such source.
      for (const { key, outcome } of await decide(targets, MAX_VERDICT_TARGETS, false, exitMode(options))) {
        if (outcome.flagged) verdicts.set(key, 'flagged')
        else if (outcome.unscreenable) verdicts.set(key, 'unscreenable')
        else if (outcome.unavailable) unavailable = true
        else verdicts.set(key, 'clean')
      }
      if (unavailable) {
        metrics.count('screening.unavailable')
        throw new V2ScreeningUnavailableError()
      }
      return verdicts
    })()),
    sameKeyFlags: (twins, options) => withDeadline(sameKeyFlags(twins, options)),
    localFlags: targets => withDeadline(localFlags(targets)),
    flags: (targets, options) => withDeadline(flagsOf(targets, options)),
    mode,
    strict: () => config.strict(),
    screens: chain => chains.has(chain.toUpperCase()),
    canServe: () => mode() !== 'unavailable',
    restore() {
      let restored = 0
      const since = clock() - recentTtlMs
      const visit = (entry: ScreeningLogEntry) => {
        if (entry.basis !== 'ozone_online' || entry.result === 'unscreenable') return
        const at = Date.parse(entry.at)
        const key = verdictMemoryKey(entry.address, entry.chain)
        const existing = recent.get(key)
        if (existing && existing.at >= at) return
        remember(recent, key, { flagged: entry.result === 'flagged', at, reference: entry.ozoneReference })
        restored++
      }
      let complete: boolean
      try {
        // Streamed and bounded (log.ts); only online verdicts are kept (bounded like every memory here).
        complete = config.log.scan
          ? config.log.scan(since, visit, { basis: 'ozone_online' }).complete
          : (config.log.readSince(since).forEach(visit), true)
      } catch (_error) {
        complete = false
      }
      if (!complete) {
        recentIncompleteUntil = clock() + recentTtlMs
        metrics.count('screening.restore_incomplete')
        warn('Screening record could not be read in full at start (a day file is oversized, corrupt or unreadable): ' +
          'degraded screening stays refused for one recent window')
      }
      return restored
    },
    describe() {
      const status = config.provider.status()
      const full = config.log.full?.()
      return {
        mode: mode(),
        strict: config.strict(),
        ...(status.snapshot ? { snapshot: {
          version: status.snapshot.version, age_seconds: Math.round(status.snapshot.ageMs / 1_000), stale: status.snapshot.ageMs > snapshotMaxAgeMs,
        } } : {}),
        online: status.online,
        // Rule 8: what a withdrawal is screened on now, and whether this node insists on a fresh basis for it.
        exits: { screened_on: exitBasis(), require_fresh: exitsRequireFresh },
        ...(full ? { record_full: full } : {}),
      }
    },
  }
}
