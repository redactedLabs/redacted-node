import { noRelayMetrics, V2RelayMetrics } from '../../v2/metrics'
import {
  FundingSourcesInProgressError, FundingSourcesNotSubwalletError, FundingSourcesTooManyError, FundingSourcesUnavailableError, FundingSourcesUnexplainedError,
} from '../../v2/screening/fundingSources'

/**
 * The follower of the own-funds index (owner's decision of 2026-10-20; ledgerStore.ts is the store, fundingSources.ts the reader). A
 * Strict box keeps THORNode's blocks for a window only (BOX_HISTORY=window), so an own-funds reading can read the chain only above an
 * account's checkpoint: this job keeps every registered Spending account's checkpoint inside the window, as the chain grows, by reading
 * each account through the reader at least every `followEveryBlocks` (a day), stalest first, a few per tick. A reading through the
 * reader is exactly the attestation's reading (the same code, the same checkpoint), so a checkpoint the follower made is what the
 * attestation continues from, and the attestation itself keeps the index current for the accounts it serves.
 *
 * Discovery: the proxy's `accounts` query is paged whole every `discoverEveryBlocks` (a day): a new account is read the first time within
 * a day of its creation, inside the window by a wide margin. An account the attestation reads before discovery is indexed by that reading.
 *
 * What it cannot index, it says: an account whose creation the chain no longer holds and whose checkpoint is missing or already behind
 * the window (`history_not_indexed`: the node joined, was resynced, or was down for longer than the window) is `unindexable` here;
 * the attestation answers `history_not_indexed` for it, and another node or the admission window serves it. A checkpoint the window left
 * behind is forgotten from the store (nothing could continue it). A history too long, unexplained, or an RPC that does not answer is
 * tried again later. Nothing here names an account outside its own status counts.
 *
 * FINAL-GAP KI-N3 (owner: own money never waits): with archive RPCs named (HOPS_OWN_FUNDS_ARCHIVE_RPCS, `backfill`), an unindexable
 * account is no longer final. The job reads it from the archives into the node's own index on its own (reindexAccount.ts
 * createArchiveBackfill, the CLI's reading and trust rule), one account at a time beside the ticks, the accounts an attestation asked for
 * first (`noteUnindexed`). Done, the account is `pending` and the node's own reader confirms the checkpoint at the next tick (it continues
 * it on the node's chain); failed, it is tried again after 10 minutes, doubling up to 6 hours.
 */
export type OwnFundsIndexerParams = {
  /** The reader's `sources(account)` (createSendersSources' fundingSources): its checkpoint goes to the store as a side effect. */
  read(account: string): Promise<unknown>
  /** The height the account's checkpoint is verified to (the reader's `checkpoint()`), if any. */
  checkpoint(account: string): number | undefined
  /** The accounts the store holds at start, with their heights. */
  indexed(): Array<{ address: string; height: number }>
  /** Forget an account's checkpoint the window left behind. */
  forget(account: string): void
  /** One page of the proxy's registered accounts after `startAfter` (the `accounts` query), in the proxy's order; shorter than `limit` at the end. */
  accounts(startAfter: string | undefined, limit: number): Promise<string[]>
  height(): Promise<number>
  /** The first block the tracing RPC holds (`earliest_block_height` of its status). */
  earliest(): Promise<number>
  /** FINAL-GAP KI-N3: reads one account's whole history from the operator's archive RPCs into the store (createArchiveBackfill); absent: none. */
  backfill?(account: string): Promise<unknown>
  /** An account is read again once its checkpoint is this many blocks behind the tip (default 14,400, a day). */
  followEveryBlocks?: number
  /** The registry is paged whole again this many blocks after the last time (default 14,400). */
  discoverEveryBlocks?: number
  /** Accounts read in one tick (default 4) and registry pages fetched in one tick (default 2). */
  maxReadsPerTick?: number
  pagesPerTick?: number
  pageSize?: number
  intervalMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  clock?: () => number
}

export type OwnFundsIndexStatus = {
  accounts: number
  indexed: number
  pending: number
  failing: number
  unindexable: number
  oldest_height?: number
  newest_height?: number
  history_from?: number
  discovered_at?: number
  last_tick_at?: number
  /** FINAL-GAP KI-N3, with archive RPCs only: a backfill running, the accounts it read, and the unindexable ones waiting for it. */
  backfill?: { running: boolean; done: number; waiting: number }
}

export type OwnFundsIndexer = {
  tick(): Promise<{ read: number; discovered: number }>
  /**
   * FINAL-GAP KI-N3: an attestation found the account unindexed (503 `history_not_indexed`): with a backfill, it is read from the archives
   * before every other unindexable account. Whether a backfill will read it (the attestation then says so, with a shorter Retry-After).
   */
  noteUnindexed(account: string): boolean
  /** The running backfill, if any (tests). */
  backfilling(): Promise<void> | undefined
  status(): OwnFundsIndexStatus
  start(): void
  stop(): void
}

export const DEFAULT_FOLLOW_EVERY_BLOCKS = 14_400
export const DEFAULT_DISCOVER_EVERY_BLOCKS = 14_400
/** A history the reader cannot read (too long, unexplained) is tried again after six hours; an RPC that does not answer after ten minutes. */
const RETRY_LONG_MS = 6 * 3_600_000
const RETRY_UNAVAILABLE_MS = 10 * 60_000
const MAX_ACCOUNTS = 1_000_000
/** FINAL-GAP KI-N3: a failed backfill is tried again after ten minutes, doubling per failure up to six hours. */
export const BACKFILL_RETRY_MS = 10 * 60_000
export const BACKFILL_RETRY_MAX_MS = 6 * 3_600_000
/** The accounts an attestation asked for that wait for the backfill, at most. */
const MAX_NOTED = 10_000

type Entry = { height?: number; nextTry: number; state: 'indexed' | 'pending' | 'failing' | 'unindexable' }

export const createOwnFundsIndexer = (params: OwnFundsIndexerParams): OwnFundsIndexer => {
  const metrics = params.metrics ?? noRelayMetrics
  const clock = params.clock ?? Date.now
  const followEvery = params.followEveryBlocks ?? DEFAULT_FOLLOW_EVERY_BLOCKS
  const discoverEvery = params.discoverEveryBlocks ?? DEFAULT_DISCOVER_EVERY_BLOCKS
  const maxReads = params.maxReadsPerTick ?? 4
  const pagesPerTick = params.pagesPerTick ?? 2
  const pageSize = params.pageSize ?? 100
  if ([followEvery, discoverEvery, maxReads, pagesPerTick, pageSize].some(value => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid own-funds index bounds')
  const known = new Map<string, Entry>()
  for (const item of params.indexed()) known.set(item.address, { height: item.height, nextTry: 0, state: 'indexed' })
  let discoveredAt: number | undefined
  let cursor: string | undefined
  let discovering = true
  let lastTick: number | undefined
  let historyFrom: number | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<{ read: number; discovered: number }> | undefined
  const count = (name: string) => metrics.count(`own_funds_index.${name}`)
  /** FINAL-GAP KI-N3: per unindexable account, the backfill's failures and when it may be tried again; the accounts asked for first. */
  const backfills = new Map<string, { attempts: number; nextTry: number }>()
  const noted = new Set<string>()
  let backfillRunning: Promise<void> | undefined
  let backfilled = 0

  const startBackfill = (now: number) => {
    if (!params.backfill || backfillRunning) return
    const ready = (address: string) => known.get(address)?.state === 'unindexable' && (backfills.get(address)?.nextTry ?? 0) <= now
    let address = [...noted].find(ready)
    if (address === undefined) {
      for (const [candidate, entry] of known) {
        if (entry.state === 'unindexable' && ready(candidate)) { address = candidate; break }
      }
    }
    if (address === undefined) return
    const chosen = address
    noted.delete(chosen)
    backfillRunning = (async () => {
      try {
        await params.backfill!(chosen)
        backfills.delete(chosen)
        backfilled++
        // The node's own reader confirms the checkpoint (it continues it on the node's chain) at the next tick.
        known.set(chosen, { nextTry: 0, state: 'pending' })
        count('backfilled')
      } catch (_error) {
        const attempts = (backfills.get(chosen)?.attempts ?? 0) + 1
        backfills.set(chosen, { attempts, nextTry: clock() + Math.min(BACKFILL_RETRY_MS * 2 ** (attempts - 1), BACKFILL_RETRY_MAX_MS) })
        count('backfill_failed')
        params.log?.('Relayer node: an own-funds backfill from the archive RPCs failed; it is tried again later')
      }
    })().finally(() => { backfillRunning = undefined })
  }

  const discover = async (tip: number): Promise<number> => {
    if (!discovering) {
      if (discoveredAt !== undefined && tip - discoveredAt < discoverEvery) return 0
      discovering = true
      cursor = undefined
    }
    let found = 0
    for (let page = 0; page < pagesPerTick; page++) {
      const addresses = await params.accounts(cursor, pageSize)
      for (const address of addresses) {
        if (known.has(address) || known.size >= MAX_ACCOUNTS) continue
        known.set(address, { nextTry: 0, state: 'pending' })
        found++
      }
      if (addresses.length < pageSize) {
        discovering = false
        discoveredAt = tip
        cursor = undefined
        break
      }
      cursor = addresses[addresses.length - 1]
    }
    if (found) count('discovered')
    return found
  }

  const readOne = async (address: string, entry: Entry, now: number) => {
    try {
      await params.read(address)
      const height = params.checkpoint(address)
      if (height === undefined) throw new FundingSourcesUnavailableError('The reading left no checkpoint')
      known.set(address, { height, nextTry: 0, state: 'indexed' })
      count('followed')
    } catch (error) {
      if (error instanceof FundingSourcesInProgressError) {
        // A long history read over several readings: the next tick continues it.
        entry.state = 'pending'
        entry.nextTry = now
        count('in_progress')
      } else if (error instanceof FundingSourcesNotSubwalletError) {
        known.delete(address)
        count('not_account')
      } else if (error instanceof FundingSourcesUnavailableError && error.reason === 'history_not_indexed') {
        // The chain no longer holds the account's creation and nothing continues it: final for this node, unless the archives serve it
        // (the backfill, FINAL-GAP KI-N3).
        entry.state = 'unindexable'
        entry.nextTry = Number.MAX_SAFE_INTEGER
        count('unindexable')
      } else if (error instanceof FundingSourcesTooManyError || error instanceof FundingSourcesUnexplainedError) {
        entry.state = 'failing'
        entry.nextTry = now + RETRY_LONG_MS
        count('history_failed')
      } else {
        entry.state = entry.height === undefined ? 'pending' : entry.state
        entry.nextTry = now + RETRY_UNAVAILABLE_MS
        count('unavailable')
      }
    }
  }

  const run = async () => {
    const now = clock()
    const [tip, earliest] = await Promise.all([params.height(), params.earliest()])
    historyFrom = earliest
    const discovered = await discover(tip)
    // A checkpoint the window left behind cannot be continued (the block after it is gone): forgotten, and the account is unindexable
    // here unless the chain still holds its creation (then a full reading is possible and the account is read again).
    for (const [address, entry] of known) {
      if (entry.height !== undefined && entry.height + 1 < earliest) {
        params.forget(address)
        known.set(address, { nextTry: now, state: 'pending' })
        count('lost')
      }
    }
    const due = [...known.entries()]
      .filter(([, entry]) => entry.nextTry <= now && entry.state !== 'unindexable' && (entry.height === undefined || tip - entry.height >= followEvery))
      .sort(([, a], [, b]) => (a.height ?? -1) - (b.height ?? -1))
      .slice(0, maxReads)
    for (const [address, entry] of due) await readOne(address, entry, now)
    startBackfill(now)
    lastTick = now
    return { read: due.length, discovered }
  }
  const tick = () => {
    running ??= run().finally(() => { running = undefined })
    return running
  }

  return {
    tick,
    noteUnindexed(account) {
      if (!params.backfill) return false
      // The attestation's reading is the reader's own: no checkpoint here continues the account (a stored one the window left behind is
      // overwritten by the backfill).
      if (!known.has(account) && known.size >= MAX_ACCOUNTS) return false
      known.set(account, { nextTry: Number.MAX_SAFE_INTEGER, state: 'unindexable' })
      for (const address of noted) if (known.get(address)?.state !== 'unindexable') noted.delete(address)
      if (noted.size < MAX_NOTED) noted.add(account)
      const now = clock()
      startBackfill(now)
      // A backfill reads it now or within the next retry; one that failed often is hours away (the 503 then says an hour, as without one).
      return (backfills.get(account)?.nextTry ?? 0) <= now + BACKFILL_RETRY_MS
    },
    backfilling: () => backfillRunning,
    status() {
      const counts = { indexed: 0, pending: 0, failing: 0, unindexable: 0 }
      let oldest: number | undefined
      let newest: number | undefined
      for (const entry of known.values()) {
        counts[entry.state]++
        if (entry.height !== undefined) {
          oldest = oldest === undefined || entry.height < oldest ? entry.height : oldest
          newest = newest === undefined || entry.height > newest ? entry.height : newest
        }
      }
      return {
        accounts: known.size, ...counts, ...(oldest !== undefined ? { oldest_height: oldest } : {}), ...(newest !== undefined ? { newest_height: newest } : {}),
        ...(historyFrom !== undefined ? { history_from: historyFrom } : {}), ...(discoveredAt !== undefined ? { discovered_at: discoveredAt } : {}),
        ...(lastTick !== undefined ? { last_tick_at: Math.floor(lastTick / 1000) } : {}),
        ...(params.backfill ? { backfill: { running: backfillRunning !== undefined, done: backfilled, waiting: counts.unindexable } } : {}),
      }
    },
    start() {
      if (timer) return
      timer = setInterval(() => { tick().catch(() => count('tick_failed')) }, params.intervalMs ?? 60_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
