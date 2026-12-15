import assert = require('node:assert/strict')
import test = require('node:test')

import { createRelayMetrics } from '../../v2/metrics'
import {
  FundingSourcesInProgressError, FundingSourcesNotSubwalletError, FundingSourcesTooManyError, FundingSourcesUnavailableError,
} from '../../v2/screening/fundingSources'
import { BACKFILL_RETRY_MS, createOwnFundsIndexer, OwnFundsIndexerParams } from './ownFundsIndex'

// The follower of the own-funds index (ownFundsIndex.ts) against a fake reader and registry: discovery, the cadence, stalest first,
// bounded per tick, what each failure does, and the status it reports.

const account = (n: number) => `thor1${String(n).padStart(58, 'q')}`

const fixture = (options: { stored?: Array<{ address: string; height: number }>; registry?: string[]; tip?: number; earliest?: number; backfill?: OwnFundsIndexerParams['backfill'] } = {}) => {
  const checkpoints = new Map<string, number>((options.stored ?? []).map(item => [item.address, item.height]))
  const registry = [...(options.registry ?? [])]
  const state = { tip: options.tip ?? 100_000, earliest: options.earliest ?? 1, now: 1_000_000_000_000 }
  const reads: string[] = []
  const forgotten: string[] = []
  const pages: Array<string | undefined> = []
  const failures = new Map<string, () => Error>()
  const metrics = createRelayMetrics()
  const indexer = createOwnFundsIndexer({
    read: async address => {
      reads.push(address)
      const fail = failures.get(address)
      if (fail) throw fail()
      checkpoints.set(address, state.tip - 2)
    },
    checkpoint: address => checkpoints.get(address),
    indexed: () => [...checkpoints].map(([address, height]) => ({ address, height })),
    forget: address => { forgotten.push(address); checkpoints.delete(address) },
    accounts: async (startAfter, limit) => {
      pages.push(startAfter)
      const sorted = [...registry].sort()
      const from = startAfter === undefined ? 0 : sorted.indexOf(startAfter) + 1
      return sorted.slice(from, from + limit)
    },
    height: async () => state.tip,
    earliest: async () => state.earliest,
    followEveryBlocks: 1_000, discoverEveryBlocks: 1_000, maxReadsPerTick: 2, pagesPerTick: 1, pageSize: 3, metrics, clock: () => state.now,
    ...(options.backfill ? { backfill: options.backfill } : {}),
  })
  return { indexer, state, reads, forgotten, pages, failures, registry, checkpoints, metrics }
}

test('discovery pages the registry a page per tick, new accounts are read stalest first and a few per tick, and each is read again once a day', async () => {
  const f = fixture({ registry: [account(1), account(2), account(3), account(4), account(5)], stored: [{ address: account(9), height: 50_000 }] })
  assert.deepEqual(f.indexer.status(), { accounts: 1, indexed: 1, pending: 0, failing: 0, unindexable: 0, oldest_height: 50_000, newest_height: 50_000 })
  // Tick 1: the first page (3 accounts) found; the stalest two are read: the stored one at 50,000 is older than any new one? No: a new
  // account (no checkpoint) comes first, then the oldest checkpoint.
  assert.deepEqual(await f.indexer.tick(), { read: 2, discovered: 3 })
  assert.deepEqual(f.reads, [account(1), account(2)])
  assert.deepEqual(f.pages, [undefined])
  // Tick 2: the second page (the last two), two more reads: the remaining new ones first.
  assert.deepEqual(await f.indexer.tick(), { read: 2, discovered: 2 })
  assert.deepEqual(f.pages, [undefined, account(3)])
  assert.deepEqual(f.reads.slice(2), [account(3), account(4)])
  // Tick 3: the page after the last (shorter than the page size) ends the discovery; account 5 and the stored one are read.
  assert.deepEqual(await f.indexer.tick(), { read: 2, discovered: 0 })
  assert.deepEqual(f.reads.slice(4), [account(5), account(9)])
  assert.equal(f.indexer.status().indexed, 6)
  assert.equal(f.indexer.status().discovered_at, 100_000)
  // Nothing is due until the chain moved a day (1,000 blocks here) past the checkpoints; the registry is not paged again either.
  f.state.tip = 100_500
  assert.deepEqual(await f.indexer.tick(), { read: 0, discovered: 0 })
  assert.equal(f.pages.length, 2)
  f.state.tip = 101_001
  assert.deepEqual(await f.indexer.tick(), { read: 2, discovered: 0 })
  assert.deepEqual(f.reads.slice(6), [account(9), account(1)], 'stalest first (all at one height: in the order they were known)')
  // The registry is paged again from a day after the last pass (the tick above began it). A new account that sorts before the cursor is
  // found by the pass after (addresses are random: at most two passes, two days, still far inside the window); one that sorts after it, by this one.
  f.registry.push(account(0))
  f.state.tip = 101_100
  await f.indexer.tick()
  assert.equal(f.pages.length, 4)
  assert(!f.reads.includes(account(0)))
  f.state.tip = 102_200
  await f.indexer.tick()
  assert.equal(f.reads[f.reads.length - 2], account(0), 'found by the next pass and read first')
  const counters = f.metrics.flush().counters
  assert.equal(counters['own_funds_index.discovered'], 3)
  assert(counters['own_funds_index.followed'] >= 10)
})

test('failures: a reading in progress continues next tick, an unreadable history waits six hours, an RPC that does not answer ten minutes, an account the chain no longer holds is unindexable for good, an address that is no account is dropped', async () => {
  const f = fixture({ registry: [account(1), account(2), account(3)] })
  f.failures.set(account(1), () => new FundingSourcesInProgressError())
  f.failures.set(account(2), () => new FundingSourcesTooManyError())
  await f.indexer.tick()
  await f.indexer.tick()
  assert.deepEqual(f.reads, [account(1), account(2), account(1), account(3)], 'the reading in progress is tried again at once; the too-long one is not')
  f.failures.set(account(1), () => new FundingSourcesUnavailableError('down'))
  await f.indexer.tick()
  assert.deepEqual(f.reads.slice(4), [account(1)])
  assert.deepEqual(f.indexer.status(), { accounts: 3, indexed: 1, pending: 1, failing: 1, unindexable: 0, oldest_height: 99_998, newest_height: 99_998, history_from: 1, discovered_at: 100_000, last_tick_at: 1_000_000_000 })
  // Ten minutes later the unavailable one is tried again; six hours later the too-long one.
  f.state.now += 10 * 60_000
  f.failures.set(account(1), () => new FundingSourcesUnavailableError('The chain no longer holds it', 'history_not_indexed'))
  await f.indexer.tick()
  assert.deepEqual(f.reads.slice(5), [account(1)])
  assert.equal(f.indexer.status().unindexable, 1)
  f.state.now += 6 * 3_600_000
  f.failures.delete(account(2))
  await f.indexer.tick()
  assert.deepEqual(f.reads.slice(6), [account(2)], 'the unindexable one is never tried again')
  assert.equal(f.indexer.status().failing, 0)
  // An address the proxy no longer counts as an account (it never does: registration is permanent; a wrong registry page) is dropped.
  f.failures.set(account(3), () => new FundingSourcesNotSubwalletError())
  f.state.tip += 1_000
  await f.indexer.tick()
  assert.equal(f.indexer.status().accounts, 2)
  const counters = f.metrics.flush().counters
  assert.deepEqual([counters['own_funds_index.in_progress'], counters['own_funds_index.history_failed'], counters['own_funds_index.unavailable'],
    counters['own_funds_index.unindexable'], counters['own_funds_index.not_account']], [2, 1, 1, 1, 1])
})

test('a checkpoint the window left behind is forgotten and the account read again (or unindexable); the status says where the history starts', async () => {
  const f = fixture({ stored: [{ address: account(1), height: 90_000 }, { address: account(2), height: 99_500 }], earliest: 95_000 })
  // Account 1's checkpoint is below the first block the chain holds: nothing continues it. Account 2's is inside the window.
  await f.indexer.tick()
  assert.deepEqual(f.forgotten, [account(1)])
  assert.deepEqual(f.reads, [account(1)], 'read again in full (the chain may still hold its creation)')
  assert.equal(f.indexer.status().history_from, 95_000)
  assert.equal(f.indexer.status().indexed, 2)
  assert.equal(f.metrics.flush().counters['own_funds_index.lost'], 1)
  // At the edge: a checkpoint whose next block is the first the chain holds stays.
  f.state.earliest = 99_501
  f.checkpoints.set(account(2), 99_500)
  await f.indexer.tick()
  assert.deepEqual(f.forgotten, [account(1)])
})

test('one tick at a time, and the timer', async () => {
  const f = fixture({ registry: [account(1)] })
  const [first, second] = await Promise.all([f.indexer.tick(), f.indexer.tick()])
  assert.deepEqual(first, second)
  assert.deepEqual(f.reads, [account(1)])
  f.indexer.start()
  f.indexer.start()
  f.indexer.stop()
  f.indexer.stop()
})

// FINAL-GAP KI-N3: an account older than the node's chain (history_not_indexed) was final for this node until an operator re-indexed it by
// hand. With archive RPCs (`backfill`) the job reads it from them on its own: then the node's reader confirms it and it is indexed.
const unindexed = () => new FundingSourcesUnavailableError('history short', 'history_not_indexed')

test('FINAL-GAP KI-N3: an unindexable account is read from the archives on its own, then confirmed by the node\'s reader and indexed', async () => {
  const backfilled: string[] = []
  const f = fixture({ registry: [account(1)], backfill: async address => {
    backfilled.push(address)
    // The archives' reading leaves the checkpoint in the node's index: the node's reader then continues it.
    f.failures.delete(address)
  } })
  f.failures.set(account(1), unindexed)
  await f.indexer.tick()
  await f.indexer.backfilling()
  assert.deepEqual(backfilled, [account(1)])
  assert.deepEqual(f.indexer.status().backfill, { running: false, done: 1, waiting: 0 })
  assert.equal(f.indexer.status().pending, 1)
  await f.indexer.tick()
  assert.deepEqual([f.indexer.status().indexed, f.indexer.status().unindexable], [1, 0])
  assert.equal(f.metrics.flush().counters['own_funds_index.backfilled'], 1)
  assert.equal(f.reads.filter(item => item === account(1)).length, 2, 'read once (unindexable), once more after the backfill')
})

test('FINAL-GAP KI-N3: without archive RPCs an unindexable account stays so, nothing is read again, and noteUnindexed hands nothing on', async () => {
  const f = fixture({ registry: [account(1)] })
  f.failures.set(account(1), unindexed)
  await f.indexer.tick()
  await f.indexer.tick()
  assert.equal(f.indexer.status().unindexable, 1)
  assert.equal(f.indexer.status().backfill, undefined)
  assert.equal(f.indexer.backfilling(), undefined)
  assert.equal(f.indexer.noteUnindexed(account(1)), false)
  assert.equal(f.reads.length, 1)
})

test('FINAL-GAP KI-N3: a failed backfill is tried again after 10 minutes, then 20, one at a time; the account an attestation asked for goes first', async () => {
  const backfilled: string[] = []
  let fail = true
  const f = fixture({ registry: [account(1), account(2)], backfill: async address => {
    backfilled.push(address)
    if (fail) throw new Error('archive down')
    f.failures.delete(address)
  } })
  f.failures.set(account(1), unindexed)
  f.failures.set(account(2), unindexed)
  // The attestation asked for account 2: it goes before account 1, which discovery found first.
  assert.equal(f.indexer.noteUnindexed(account(2)), true)
  await f.indexer.backfilling()
  await f.indexer.tick()
  await f.indexer.backfilling()
  assert.deepEqual(backfilled, [account(2), account(1)])
  assert.equal(f.metrics.flush().counters['own_funds_index.backfill_failed'], 2)
  // Within the ten minutes nothing is tried again.
  f.state.now += BACKFILL_RETRY_MS - 1
  await f.indexer.tick()
  assert.equal(f.indexer.backfilling(), undefined)
  assert.equal(backfilled.length, 2)
  // After them, one at a time; the second failure of account 2 waits twenty minutes.
  f.state.now += 1
  await f.indexer.tick()
  await f.indexer.backfilling()
  assert.deepEqual(backfilled, [account(2), account(1), account(2)])
  f.state.now += BACKFILL_RETRY_MS
  fail = false
  await f.indexer.tick()
  await f.indexer.backfilling()
  assert.deepEqual(backfilled.slice(3), [account(1)], 'account 2 waits 20 minutes after its second failure')
  f.state.now += BACKFILL_RETRY_MS
  await f.indexer.tick()
  await f.indexer.backfilling()
  assert.deepEqual(backfilled.slice(4), [account(2)])
  await f.indexer.tick()
  assert.deepEqual([f.indexer.status().indexed, f.indexer.status().unindexable], [2, 0])
})
