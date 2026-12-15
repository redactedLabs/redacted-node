import assert = require('node:assert/strict')
import test = require('node:test')
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BinaryWriter } from 'cosmjs-types/binary'

import { createRelayMetrics } from '../metrics'
import { cw2Record, FakeWasmCode, fakeWasmQueries } from '../testing/fakeWasmQueries'
import { combinePriceReferences } from './agreeingSources'
import { FlowEvent, FundingFlow, FundingSourcesUnavailableError, MIN_POOL_RUNE_DEPTH, PriceRange, PriceReference } from './fundingSources'
import { decideOwnFunds, MAX_PRICE_LOOKUPS, PRICE_BUCKET_BLOCKS, readOwnFunds } from './ownFunds'
import { accountFundingSync } from './holdBack'
import {
  agreeingBooks, agreeingPools, availablePools, createFinMarkets, createPoolRecorder, createThornodePrices, decodePools, DEFAULT_FIN_CODE_CHECKSUMS, encodePoolsRequest, FIN_CONTRACT_NAME,
  FIN_LIST_CUT_KEY, FIN_MARKS_KEY, FIN_MIN_DEPTH_RUNE, FIN_PAIRS_RELISTS, FIN_PAIRS_RETRY_MS, FIN_PAIRS_TTL_MS, FinBook, finCutKey, finEntries, finHighKey, finReading,
  finLowKey, FinMarkets, FinPair, isBucketEnd, isPrunedHeight, MAX_BACKFILL_BUCKETS, MAX_FIN_BOOK_LEVELS, MAX_FIN_BOOK_PAGES, MAX_FIN_EXTRA_PAGES, parseFinBook,
  FIN_LISTED_WARN_PERCENT, MAX_FIN_LISTED, MAX_FIN_PAIRS, MAX_FIN_REREADS_PER_CHECK, MAX_OLD_RECORDS, parseFinCodeChecksums, withFinFallback, PoolDepth, poolOldRecordFile, poolRecordFile, RECORD_RETENTION_BLOCKS, ThornodePools,
} from './thornodePrices'

// A light node's reference price (thornodePrices.ts): THORNode's pool depths at the bucket ends around a payout, from its own recordings or
// THORNode's history, the tip while the payout's bucket is not over; the floor and the status as Midgard's reference has them.

const PRUNED = 'Query failed with (38): failed to load state at height 1199; version does not exist (latest height: 30000): key not found'
const pool = (asset: string, balanceRune: bigint, balanceAsset: bigint, status = 'Available'): PoolDepth => ({ asset, status, balanceAsset, balanceRune })
/** A million RUNE (8 decimals): the depth of the tests' pools. */
const DEEP = 100_000_000_000_000n
/** BTC.BTC at `price` RUNE units per btc-btc unit, with ten times the floor on its RUNE side. */
const btcAt = (price: bigint, status = 'Available') => pool('BTC.BTC', DEEP, DEEP / price, status)
/** THORNode as a fake: the pools at each height it still holds (the rest is pruned), and its tip. */
const fakeThornode = (states: Record<number, PoolDepth[]> | ((height: number) => PoolDepth[] | undefined), tip: { height: number }) => {
  const asked: number[] = []
  const pools: ThornodePools = {
    height: async () => tip.height,
    pools: async height => {
      asked.push(height)
      const answer = typeof states === 'function' ? states(height) : states[height]
      if (!answer) throw new Error(PRUNED)
      return answer
    },
  }
  return { pools, asked }
}
/** The two ends of a range, rounded to whole RUNE units per unit (the fakes' depths are whole prices but for the division's remainder). */
const priceOf = (range: PriceRange | unknown) => {
  const value = range as PriceRange | undefined
  return value && [Math.round(Number(value.low.num) / Number(value.low.den)), Math.round(Number(value.high.num) / Number(value.high.den))]
}
const tempDir = () => mkdtempSync(join(tmpdir(), 'thornode-prices-'))

test('THORNode\'s Pools over abci_query: the request and the answer as THORNode 3.20.3 writes them (the local chain\'s own bytes), anything malformed is no answer', () => {
  // QueryPoolsRequest {string height = 1}
  assert.equal(Buffer.from(encodePoolsRequest(1199)).toString('hex'), '0a0431313939')
  // QueryPoolsResponse at height 1199 of the local THORNode 3.20.3 chain (abci_query /types.Query/Pools); its REST answer
  // /thorchain/pools?height=1199 is [["ETH.ETH","Available","100000000000","10044554098363"]].
  const local = Buffer.from('0a96010a074554482e4554481201651a09417661696c61626c6520122a01303201303a0c313030303030303030303030420e31303034343535343039383336334a0130' +
    '520e31303030303030303030303030305a0e31303030303030303030303030306201306a01307201307a0130820101308a0101309a010b3334303030303030303030ba010130ca010130' +
    'd2010130da010130e2010130', 'hex')
  assert.deepEqual(decodePools(local), [{ asset: 'ETH.ETH', status: 'Available', balanceAsset: 100_000_000_000n, balanceRune: 10_044_554_098_363n }])
  // Field by field: asset 1, status 3, balance_asset 7, balance_rune 8; every other field (and an unknown one) is skipped; the asset is read upper-case.
  const one = (fields: Array<[number, string | bigint]>) => {
    const writer = new BinaryWriter()
    for (const [field, value] of fields) {
      if (typeof value === 'bigint') writer.uint32((field << 3) | 0).int64(value)
      else writer.uint32((field << 3) | 2).string(value)
    }
    return writer.finish()
  }
  const answer = (...pools: Uint8Array[]) => {
    const writer = new BinaryWriter()
    for (const item of pools) writer.uint32(10).bytes(item)
    writer.uint32((9 << 3) | 2).string('a later field of the answer')
    return writer.finish()
  }
  const btc = one([[1, 'btc.btc'], [2, 'b'], [3, 'Staged'], [4, 8n], [7, '5'], [8, '700'], [99, 'unknown']])
  assert.deepEqual(decodePools(answer(btc)), [{ asset: 'BTC.BTC', status: 'Staged', balanceAsset: 5n, balanceRune: 700n }])
  for (const [label, bytes] of [
    ['no asset', answer(one([[3, 'Available'], [7, '5'], [8, '700']]))],
    ['a balance that is no number', answer(one([[1, 'BTC.BTC'], [3, 'Available'], [7, '5e3'], [8, '700']]))],
    ['no RUNE side', answer(one([[1, 'BTC.BTC'], [3, 'Available'], [7, '5']]))],
    ['an asset that is no pool', answer(one([[1, 'x/ruji'], [3, 'Available'], [7, '5'], [8, '700']]))],
    ['cut off', local.subarray(0, 40)],
    ['not protobuf', Buffer.from('{"pools":[]}')],
  ] as const) assert.throws(() => decodePools(bytes), FundingSourcesUnavailableError, label)
  assert.deepEqual(decodePools(new Uint8Array()), [])
  // Only an Available pool prices anything.
  assert.deepEqual([...availablePools([btcAt(100n), btcAt(100n, 'Staged'), pool('ETH.ETH', 1n, 1n, 'Suspended')]).keys()], ['BTC.BTC'])
  // A height THORNode no longer holds is told apart for the counters only.
  assert.equal(isPrunedHeight(new Error(PRUNED)), true)
  assert.equal(isPrunedHeight(new Error('Query failed with (26): cannot query with height in the future; please provide a valid height: invalid height')), false)
})

test('a payout is priced by the pool at the end of the bucket before its own and at the end of its own bucket: the range of the two', async () => {
  assert.equal(PRICE_BUCKET_BLOCKS, 600)
  assert.deepEqual([599, 1199, 600, 1200, 0].map(isBucketEnd), [true, true, false, false, false])
  const metrics = createRelayMetrics()
  const { pools, asked } = fakeThornode({ 1199: [btcAt(100n)], 1799: [btcAt(125n)] }, { height: 5_000 })
  const prices = createThornodePrices({ pools, metrics })
  // K-N3: nothing recorded yet, so the price is a question to THORNode (a lookup against a reading's bound).
  assert.equal(prices.recorded!('btc-btc', 1_234), false)
  // A payout at 1234 (bucket 2): the depths at 1199 and at 1799, the lower and the higher price.
  assert.deepEqual(priceOf(await prices.runePrice('btc-btc', 1_234)), [100, 125])
  // Both bucket ends recorded now: the reference answers from memory (no lookup); RUNE always; a denomination with no pool never.
  assert.deepEqual([prices.recorded!('btc-btc', 1_234), prices.recorded!('rune', 1_234), prices.recorded!('x/kuji', 1_234), prices.recorded!('btc-btc', 1_900)],
    [true, true, false, false])
  assert.deepEqual(asked.sort(), [1199, 1799])
  // Asked again: both are recorded (they are completed bucket ends), THORNode is not asked again.
  assert.deepEqual(priceOf(await prices.runePrice('btc-btc', 1_799)), [100, 125])
  assert.deepEqual(asked.length, 2)
  // RUNE is 1; a denomination with no pool, or none THORNode lists, is unpriced; so is a payout in the first bucket (no bucket before it).
  // K-N5: x/ruji names THOR.RUJI, which these recordings do not list: answered from them (two hits), unpriced.
  assert.deepEqual(priceOf(await prices.runePrice('rune', 1_234)), [1, 1])
  assert.equal(await prices.runePrice('x/ruji', 1_234), undefined)
  assert.equal(await prices.runePrice('x/kuji', 1_234), undefined)
  assert.equal(await prices.runePrice('eth-eth', 1_234), undefined)
  assert.equal(await prices.runePrice('btc-btc', 599), undefined)
  const counters = metrics.flush().counters
  assert.deepEqual([counters['own_funds.prices.history'], counters['own_funds.prices.hit'], counters['own_funds.prices.recorded']], [2, 6, 2])
})

test('K-N5: RUJI and the other THORChain-native tokens are priced by their THOR pools, as THORNode names them', async () => {
  const native = (asset: string, price: bigint) => pool(asset, DEEP, DEEP / price)
  const { pools } = fakeThornode({ 1199: [native('THOR.RUJI', 40n), native('THOR.KUJI', 20n)], 1799: [native('THOR.RUJI', 50n), native('THOR.KUJI', 25n)] }, { height: 5_000 })
  const prices = createThornodePrices({ pools })
  assert.deepEqual(priceOf(await prices.runePrice('x/ruji', 1_234)), [40, 50])
  assert.deepEqual(priceOf(await prices.runePrice('thor.kuji', 1_234)), [20, 25])
  // A pool THORNode does not list (thor.lqdy here) and a token anyone can create (x/kuji) are unpriced.
  assert.equal(await prices.runePrice('thor.lqdy', 1_234), undefined)
  assert.equal(await prices.runePrice('x/kuji', 1_234), undefined)
})

test('while the payout\'s bucket is not over the second sample is the chain\'s tip, never recorded or kept for the bucket; once it is over, its end', async () => {
  // The tip's own state may not be committed yet: the sample is the height below the tip the status names.
  const tip = { height: 1_951 }
  let tipPrice = 110n
  const metrics = createRelayMetrics()
  const { pools, asked } = fakeThornode(height => (height === 1_799 ? [btcAt(100n)] : height === tip.height - 1 ? [btcAt(tipPrice)]
    : height === 2_399 ? [btcAt(140n)] : undefined), tip)
  let now = 0
  const recorder = createPoolRecorder({ metrics })
  const prices = createThornodePrices({ pools, metrics, recorder, clock: () => now })
  assert.deepEqual(priceOf(await prices.runePrice('btc-btc', 1_900)), [100, 110])
  assert.deepEqual([asked.sort(), recorder.heights()], [[1_799, 1_950], [1_799]])
  // The tip moves on within the bucket (the pool too): read again, never the earlier tip's sample for the bucket.
  now += 5_000
  tip.height = 2_101
  tipPrice = 90n
  assert.deepEqual(priceOf(await prices.runePrice('btc-btc', 1_900)), [90, 100])
  assert.deepEqual(asked.slice(-1), [2_100])
  // A tip at the bucket's last height: the state there may not be committed yet, so the sample is still the one below it.
  now += 5_000
  tip.height = 2_399
  assert.deepEqual([priceOf(await prices.runePrice('btc-btc', 1_900)), asked.slice(-1)], [[90, 100], [2_398]])
  // The bucket is over (its end's state is held): its end, recorded.
  now += 5_000
  tip.height = 2_500
  assert.deepEqual(priceOf(await prices.runePrice('btc-btc', 1_900)), [100, 140])
  assert.deepEqual(recorder.heights(), [1_799, 2_399])
  // A tracing RPC behind the payout says nothing after it: unpriced.
  now += 5_000
  tip.height = 2_000
  assert.equal(await prices.runePrice('btc-btc', 2_450), undefined)
  assert.equal(metrics.flush().counters['own_funds.prices.tip'], 3)
})

test('each sample must show the pool Available with RUNE on its RUNE side (MIN_POOL_RUNE_DEPTH: one unit, no depth floor) and an asset side; else the payout is unpriced (foreign)', async () => {
  const shallow = pool('BTC.BTC', MIN_POOL_RUNE_DEPTH - 1n, 1_000n)
  const atFloor = pool('BTC.BTC', MIN_POOL_RUNE_DEPTH, 1_000n)
  for (const [label, second, priced] of [
    ['deep', btcAt(100n), true],
    ['one unit of RUNE', atFloor, true],
    ['no RUNE side', shallow, false],
    ['staged', btcAt(100n, 'Staged'), false],
    ['suspended', btcAt(100n, 'Suspended'), false],
    ['no asset side', pool('BTC.BTC', DEEP, 0n), false],
  ] as const) {
    const { pools } = fakeThornode({ 1199: [btcAt(100n)], 1799: [second] }, { height: 5_000 })
    assert.equal((await createThornodePrices({ pools }).runePrice('btc-btc', 1_300)) !== undefined, priced, label)
    // ... in either sample.
    const { pools: first } = fakeThornode({ 1199: [second], 1799: [btcAt(100n)] }, { height: 5_000 })
    assert.equal((await createThornodePrices({ pools: first }).runePrice('btc-btc', 1_300)) !== undefined, priced, `${label}, first`)
  }
  // The pool missing in a sample (it did not exist then): unpriced.
  const { pools } = fakeThornode({ 1199: [], 1799: [btcAt(100n)] }, { height: 5_000 })
  assert.equal(await createThornodePrices({ pools }).runePrice('btc-btc', 1_300), undefined)
})

test('a sample neither the recordings nor THORNode has is a miss, and the payout waits; a pruned height is counted as such; nothing throws', async () => {
  const metrics = createRelayMetrics()
  const { pools } = fakeThornode({ 1799: [btcAt(100n)] }, { height: 30_000 })
  const prices = createThornodePrices({ pools, metrics })
  assert.equal(await prices.runePrice('btc-btc', 1_300), undefined)
  const counters = metrics.flush().counters
  assert.deepEqual([counters['own_funds.prices.miss'], counters['own_funds.prices.pruned']], [1, 1])
  // The chain's tip unreadable, or THORNode down: unpriced, never a throw.
  const down: ThornodePools = { height: async () => { throw new Error('down') }, pools: async () => { throw new Error('down') } }
  assert.equal(await createThornodePrices({ pools: down, metrics }).runePrice('btc-btc', 1_300), undefined)
  assert.equal(metrics.flush().counters['own_funds.prices.miss'], 1)
})

test('the recorder: at start it backfills the bucket ends THORNode still holds (back to the first it no longer has), then each new one; a restart reads them back', async () => {
  const dir = tempDir()
  try {
    const file = poolRecordFile(dir, 'https://rpc.example:443/path')
    assert.match(file, /pool-depths\/[0-9a-f]{16}\.jsonl$/)
    assert.equal(poolRecordFile(dir, 'https://rpc.example/other'), file, 'one file per origin')
    assert.notEqual(poolRecordFile(dir, 'https://rpc2.example'), file)
    const tip = { height: 10_000 }
    // THORNode holds the state of its last 3,000 heights here.
    const { pools, asked } = fakeThornode(height => (height >= tip.height - 3_000 ? [btcAt(BigInt(height))] : undefined), tip)
    const metrics = createRelayMetrics()
    const prices = createThornodePrices({ pools, metrics, recorder: createPoolRecorder({ file, metrics }) })
    await prices.check()
    // 9,599 down to 7,199: five bucket ends inside the window; 6,599 was pruned and ended the walk.
    assert.deepEqual(asked, [9_599, 8_999, 8_399, 7_799, 7_199, 6_599])
    let counters = metrics.flush().counters
    assert.deepEqual([counters['own_funds.prices.recorded'], counters['own_funds.prices.pruned']], [5, 1])
    // The next check records the new bucket end only.
    tip.height = 10_250
    await prices.check()
    assert.deepEqual(asked.slice(6), [10_199, 6_599])
    // A restart: the recordings read back, and a payout THORNode can no longer price is priced from them without asking it.
    tip.height = 50_000
    const again = fakeThornode(() => undefined, tip)
    const restarted = createThornodePrices({ pools: again.pools, metrics, recorder: createPoolRecorder({ file, metrics }) })
    assert.deepEqual(priceOf(await restarted.runePrice('btc-btc', 7_800)), [7_799, 8_399])
    assert.deepEqual(again.asked, [])
    counters = metrics.flush().counters
    assert.deepEqual([counters['own_funds.prices.hit'], counters['own_funds.prices.corrupt']], [2, undefined])
    // At most MAX_BACKFILL_BUCKETS bucket ends are looked at in one check.
    const deep = fakeThornode(height => [btcAt(BigInt(height))], { height: 600 * 200 })
    await createThornodePrices({ pools: deep.pools }).check()
    assert.equal(deep.asked.length, MAX_BACKFILL_BUCKETS)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the recording is crash-safe: a torn last line or a changed one is dropped and counted, the file rewritten without it before anything is appended', async () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'pool-depths', 'a.jsonl')
    const recorder = createPoolRecorder({ file })
    recorder.record(1_199, availablePools([btcAt(100n)]))
    recorder.record(1_799, availablePools([btcAt(110n)]))
    recorder.record(1_800, availablePools([btcAt(110n)]))
    recorder.record(2_399, availablePools([btcAt(120n), btcAt(120n, 'Staged')]))
    assert.deepEqual(recorder.heights(), [1_199, 1_799, 2_399], 'only bucket ends')
    const lines = readFileSync(file, 'utf8').split('\n')
    assert.equal(lines.length, 4)
    // One line changed (its checksum no longer matches), and a crash in the middle of an append.
    writeFileSync(file, [lines[0], lines[1].replace(`"${DEEP}"`, `"${DEEP + 1n}"`), lines[2], ''].join('\n'))
    appendFileSync(file, '{"h":2999,"p":[["BTC.BTC","1')
    const metrics = createRelayMetrics()
    const lines2: string[] = []
    const reread = createPoolRecorder({ file, metrics, log: line => lines2.push(line) })
    assert.deepEqual(reread.heights(), [1_199, 2_399])
    assert.equal(metrics.flush().counters['own_funds.prices.corrupt'], 2)
    assert.deepEqual(lines2, ['Relayer node: the pool-depth recording had lines that did not read back; they were dropped and the file was rewritten'])
    // Rewritten: what is left reads back whole, and an append after it is a line of its own.
    reread.record(2_999, availablePools([btcAt(130n)]))
    const third = createPoolRecorder({ file, metrics })
    assert.deepEqual(third.heights(), [1_199, 2_399, 2_999])
    assert.equal(metrics.flush().counters['own_funds.prices.corrupt'], undefined)
    assert.deepEqual(third.get(2_399), new Map([['BTC.BTC', [DEEP / 120n, DEEP] as const]]))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the recording keeps 400 days: what expired is dropped from memory, and the file is rewritten once enough has expired', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'pool-depths', 'b.jsonl')
    const recorder = createPoolRecorder({ file })
    const ends = Array.from({ length: 30 }, (_, index) => 599 + index * PRICE_BUCKET_BLOCKS)
    for (const height of ends) recorder.record(height, availablePools([btcAt(100n)]))
    // 10 expire: dropped from memory, the file is not rewritten yet (fewer than 24).
    recorder.prune(ends[10] + RECORD_RETENTION_BLOCKS)
    assert.equal(recorder.heights().length, 20)
    assert.equal(readFileSync(file, 'utf8').split('\n').length - 1, 30)
    // 25 in all: rewritten without them.
    recorder.prune(ends[25] + RECORD_RETENTION_BLOCKS)
    assert.deepEqual(recorder.heights(), ends.slice(25))
    assert.equal(readFileSync(file, 'utf8').split('\n').length - 1, 5)
    assert.deepEqual(createPoolRecorder({ file }).heights(), ends.slice(25))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('two tracing RPCs: one reference each, the widest range of the two; one that has no sample, or lies, can only make the payout wait', async () => {
  const honest = fakeThornode({ 1199: [btcAt(100n)], 1799: [btcAt(100n)] }, { height: 5_000 })
  const pushed = fakeThornode({ 1199: [btcAt(100n)], 1799: [btcAt(400n)] }, { height: 5_000 })
  const missing = fakeThornode({ 1199: [btcAt(100n)] }, { height: 5_000 })
  const both = combinePriceReferences([createThornodePrices({ pools: honest.pools }), createThornodePrices({ pools: pushed.pools })])!
  assert.deepEqual(priceOf(await both.runePrice('btc-btc', 1_300)), [100, 400])
  const one = combinePriceReferences([createThornodePrices({ pools: honest.pools }), createThornodePrices({ pools: missing.pools })])!
  assert.equal(await one.runePrice('btc-btc', 1_300), undefined)
})

// ---- K-N5 (owner's decision 2): FIN's market for tokens with no THORChain pool ------------------------------------------------------
const USDC_DENOM = 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const USDC_POOL = 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'
const FIN_PAIR = 'thor1kzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skzcqttu42q'
/** USDC at 2 RUNE units per unit (its pool's depths). */
const usdcAt2 = () => pool(USDC_POOL, DEEP, DEEP / 2n)
const level = (price: string, total: bigint) => ({ price, total: total.toString() })
/** A FIN book answer as FIN writes it (`base`: asks, `quote`: bids). */
const bookAnswer = (bids: Array<[string, bigint]>, asks: Array<[string, bigint]>) => ({ base: asks.map(([p, t]) => level(p, t)), quote: bids.map(([p, t]) => level(p, t)) })
const fakeFin = (pairs: Array<{ contract: string; base: string; quote: string }>, books: (contract: string, height: number) => unknown): FinMarkets & { asked: number[] } => {
  const asked: number[] = []
  return { asked, pairs: async () => pairs, book: async (contract, height) => { asked.push(height); return parseFinBook(books(contract, height)) } }
}
// Enough depth on each side: FIN_MIN_DEPTH_RUNE is 1,000 RUNE, 500 USDC at 2 RUNE units each.
const DEPTH_USDC = FIN_MIN_DEPTH_RUNE / 2n

test('K-N5: a FIN book answer is read as FIN writes it, anything malformed is no answer; the checksums are 64 hex digits', () => {
  const book: FinBook = parseFinBook(bookAnswer([['0.5', 10n]], [['0.51', 20n]]))
  assert.deepEqual(book, { bids: [{ price: { num: 5n, den: 10n }, total: 10n }], asks: [{ price: { num: 51n, den: 100n }, total: 20n }] })
  for (const bad of [null, { base: [] }, { base: [{ price: '-1', total: '1' }], quote: [] }, { base: [{ price: '1', total: 1 }], quote: [] }, { base: [{ price: '0', total: '1' }], quote: [] }]) {
    assert.throws(() => parseFinBook(bad), FundingSourcesUnavailableError)
  }
  assert.deepEqual(parseFinCodeChecksums(` ${'AB'.repeat(32)},${'ab'.repeat(32)} `), ['ab'.repeat(32)])
  assert.deepEqual(parseFinCodeChecksums(undefined), [])
  assert.throws(() => parseFinCodeChecksums('abc'))
})

test('K-N5: a token with no THORChain pool is priced by FIN through the pool of the other coin: the bid and the ask within FIN_MIN_DEPTH_RUNE, one small odd order moves nothing', async () => {
  const pools = availablePools([usdcAt2()])
  // RUJI against USDC: a 1-unit bid at 5 USDC (ignored: far below the depth), the depth bid at 0.5, the depth ask at 0.52.
  const fin = fakeFin([{ contract: FIN_PAIR, base: 'x/ruji', quote: USDC_DENOM }],
    () => bookAnswer([['5', 1n], ['0.5', DEPTH_USDC]], [['0.51', 1n], ['0.52', 2n * DEPTH_USDC]]))
  const entries = await finEntries(fin, 1_199, pools)
  // RUNE per 10^15 RUJI units: 0.5 x 2 and 0.52 x 2.
  assert.deepEqual([...entries], [[finLowKey('x/ruji'), [10n ** 15n, 10n ** 15n]], [finHighKey('x/ruji'), [10n ** 15n, (104n * 10n ** 15n) / 100n]]])
  // Less depth than the walk needs on a side: nothing.
  const thin = fakeFin([{ contract: FIN_PAIR, base: 'x/ruji', quote: USDC_DENOM }], () => bookAnswer([['0.5', DEPTH_USDC - 1n]], [['0.52', 2n * DEPTH_USDC]]))
  assert.equal((await finEntries(thin, 1_199, pools)).size, 0)
  // The token on the quote side (USDC per... no: RUJI per USDC, 2 RUJI a USDC): 1 RUJI sells for 1 / ask USDC, costs 1 / bid.
  const flipped = fakeFin([{ contract: FIN_PAIR, base: USDC_DENOM, quote: 'x/kuji' }], () => bookAnswer([['2', 4n * DEPTH_USDC]], [['2.5', DEPTH_USDC]]))
  const kuji = await finEntries(flipped, 1_199, pools)
  assert.deepEqual(kuji.get(finLowKey('x/kuji')), [10n ** 15n, (2n * 10n ** 15n * 10n) / 25n])
  assert.deepEqual(kuji.get(finHighKey('x/kuji')), [10n ** 15n, 10n ** 15n])
  // A token THORChain has a pool for is the pool's, and a pair whose other side has no pool prices nothing.
  const both = fakeFin([{ contract: FIN_PAIR, base: 'btc-btc', quote: USDC_DENOM }, { contract: FIN_PAIR, base: 'x/ruji', quote: 'x/kuji' }], () => bookAnswer([['1', 10n ** 20n]], [['1', 10n ** 20n]]))
  assert.equal((await finEntries(both, 1_199, availablePools([usdcAt2(), btcAt(1000n)]))).size, 0)
  // A book that cannot be read, or a list of pairs that cannot: nothing, never a throw.
  assert.equal((await finEntries({ pairs: async () => { throw new Error('down') }, book: async () => { throw new Error('down') } }, 1_199, pools)).size, 0)
})

test('K-N5: the reference takes FIN\'s range of the two samples for a token with no pool (the lower low, the higher high), records it with the pools, and a THORChain pool always comes first', async () => {
  const at: Record<number, [string, string]> = { 1199: ['0.5', '0.52'], 1799: ['0.45', '0.55'] }
  const fin = fakeFin([{ contract: FIN_PAIR, base: 'x/ruji', quote: USDC_DENOM }],
    (_contract, height) => bookAnswer([[at[height][0], DEPTH_USDC]], [[at[height][1], 2n * DEPTH_USDC]]))
  const { pools } = fakeThornode({ 1199: [usdcAt2()], 1799: [usdcAt2()] }, { height: 5_000 })
  const metrics = createRelayMetrics()
  const recorder = createPoolRecorder({})
  const prices = createThornodePrices({ pools, fin, recorder, metrics })
  const range = await prices.runePrice('x/ruji', 1_234) as PriceRange | undefined
  // RUNE per RUJI unit: 0.45 x 2 = 0.9 and 0.55 x 2 = 1.1.
  assert.deepEqual(range && [Number(range.low.num) / Number(range.low.den), Number(range.high.num) / Number(range.high.den)], [0.9, 1.1])
  assert.ok(recorder.get(1199)?.has(finLowKey('x/ruji')) && recorder.get(1799)?.has(finHighKey('x/ruji')))
  assert.equal(prices.recorded?.('x/ruji', 1_234), true)
  assert.equal(metrics.flush().counters['own_funds.prices.fin_priced'], 1)
  // Without FIN's markets the same token is unpriced, as before.
  assert.equal(await createThornodePrices({ pools }).runePrice('x/ruji', 1_234), undefined)
  // THOR.RUJI listed: its pool's price, whatever FIN's book says.
  const listed = fakeThornode({ 1199: [usdcAt2(), pool('THOR.RUJI', DEEP, DEEP / 40n)], 1799: [usdcAt2(), pool('THOR.RUJI', DEEP, DEEP / 50n)] }, { height: 5_000 })
  assert.deepEqual(priceOf(await createThornodePrices({ pools: listed.pools, fin }).runePrice('x/ruji', 1_234)), [40, 50])
})

// ---- REVIEW4-node L1 (judge 1's probe): 30 one-unit bid levels ahead of a deep bid filled the one page the node read (MAX_FIN_BOOK_LEVELS),
// so the walk never reached the depth and the token was unpriced (its payouts foreign; a stuffed bucket end alone made runePrice undefined).
// A full side short of the depth is now read on with `offset`, page after page, as long as each page goes on where the last ended.
/** A FIN contract as `book { limit, offset }` answers: MAX_FIN_BOOK_LEVELS levels of each side from `offset` on. */
const pagedFin = (bids: Array<[string, bigint]>, asks: Array<[string, bigint]>, options: { ignoresOffset?: boolean; refusesOffset?: boolean } = {}) => {
  const offsets: Array<number | undefined> = []
  const fin: FinMarkets = {
    pairs: async () => [{ contract: FIN_PAIR, base: 'x/ruji', quote: USDC_DENOM }],
    book: async (_contract, _height, offset) => {
      offsets.push(offset)
      if (offset && options.refusesOffset) throw new Error('unknown field `offset`')
      const from = options.ignoresOffset ? 0 : offset ?? 0
      return parseFinBook(bookAnswer(bids.slice(from, from + MAX_FIN_BOOK_LEVELS), asks.slice(from, from + MAX_FIN_BOOK_LEVELS)))
    },
  }
  return { fin, offsets }
}
const dust = (count: number, from = 0.6): Array<[string, bigint]> => Array.from({ length: count }, (_value, index) => [(from - 0.0001 * index).toFixed(4), 1n])

test('REVIEW4-node L1 (judge 1): 30 dust bids ahead of a deep one still price the token (the next page, offset 30); a clean book is read in one query, as before', async () => {
  const pools = availablePools([usdcAt2()])
  const asks: Array<[string, bigint]> = [['0.61', 10n * DEPTH_USDC]]
  const clean = pagedFin([['0.5', 10n * DEPTH_USDC]], asks)
  const priced = await finEntries(clean.fin, 1_199, pools)
  assert.equal(priced.size, 2)
  assert.deepEqual(clean.offsets, [undefined], 'one query, no offset')
  for (const count of [30, 31, 59, 100]) {
    const stuffed = pagedFin([...dust(count), ['0.5', 10n * DEPTH_USDC]], asks)
    const entries = await finEntries(stuffed.fin, 1_199, pools)
    assert.deepEqual(entries.get(finLowKey('x/ruji')), priced.get(finLowKey('x/ruji')), `${count} dust levels`)
    assert.deepEqual(entries.get(finHighKey('x/ruji')), priced.get(finHighKey('x/ruji')))
    assert.deepEqual(stuffed.offsets, [undefined, ...Array.from({ length: Math.floor((count + 1) / MAX_FIN_BOOK_LEVELS) }, (_value, page) => (page + 1) * MAX_FIN_BOOK_LEVELS)].slice(0, Math.ceil((count + 1) / MAX_FIN_BOOK_LEVELS)))
  }
  // The ask side too, and through runePrice (judge 1's stuffed bucket end).
  const askDust: Array<[string, bigint]> = Array.from({ length: 45 }, (_value, index) => [(0.6 + 0.0001 * index).toFixed(4), 1n])
  assert.equal((await finEntries(pagedFin([['0.5', 10n * DEPTH_USDC]], [...askDust, ['0.61', 10n * DEPTH_USDC]]).fin, 1_199, pools)).size, 2)
  const stuffedAt1199 = pagedFin([...dust(30), ['0.5', 10n * DEPTH_USDC]], asks).fin
  const reference = createThornodePrices({ pools: { height: async () => 5_000, pools: async () => [usdcAt2()] }, fin: stuffedAt1199 })
  assert.ok(await reference.runePrice('x/ruji', 1_234))
})

test('REVIEW4-node L1: a contract that answers the first page again, or refuses the offset, prices nothing (as before); the pages a pair and a sample are bounded', async () => {
  const pools = availablePools([usdcAt2()])
  const asks: Array<[string, bigint]> = [['0.61', 10n * DEPTH_USDC]]
  const bids: Array<[string, bigint]> = [...dust(30), ['0.5', 10n * DEPTH_USDC]]
  const ignoring = pagedFin(bids, asks, { ignoresOffset: true })
  assert.equal((await finEntries(ignoring.fin, 1_199, pools)).size, 0)
  assert.deepEqual(ignoring.offsets, [undefined, 30])
  assert.equal((await finEntries(pagedFin(bids, asks, { refusesOffset: true }).fin, 1_199, pools)).size, 0)
  // A page that does not go on below the last level (a level at the last one's price): nothing.
  const overlapping: FinMarkets = { pairs: ignoring.fin.pairs, book: async (_contract, _height, offset) =>
    parseFinBook(bookAnswer(offset ? [['0.5971', 1n], ['0.5', 10n * DEPTH_USDC]] : dust(30), asks)) }
  assert.equal((await finEntries(overlapping, 1_199, pools)).size, 0)
  // The depth beyond MAX_FIN_BOOK_PAGES pages: nothing, after exactly that many queries.
  const deep = pagedFin([...dust(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS, 0.9), ['0.5', 10n * DEPTH_USDC]], asks)
  assert.equal((await finEntries(deep.fin, 1_199, pools)).size, 0)
  assert.equal(deep.offsets.length, MAX_FIN_BOOK_PAGES)
  // One sample reads at most MAX_FIN_EXTRA_PAGES pages beyond each pair's first, however many pairs are stuffed.
  let queries = 0
  const many: FinMarkets = {
    pairs: async () => Array.from({ length: 200 }, (_value, index) => ({ contract: `${FIN_PAIR}${index}`, base: `x/token${index}`, quote: USDC_DENOM })),
    book: async (_contract, _height, offset) => {
      queries++
      const from = offset ?? 0
      const all: Array<[string, bigint]> = [...dust(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS, 0.9), ['0.5', 10n * DEPTH_USDC]]
      return parseFinBook(bookAnswer(all.slice(from, from + MAX_FIN_BOOK_LEVELS), asks))
    },
  }
  assert.equal((await finEntries(many, 1_199, pools)).size, 0)
  assert.equal(queries, 200 + MAX_FIN_EXTRA_PAGES)
})

// ---- REVIEW5-node M1 (judge 1's probe): a node set up from the box's template had no HOPS_FIN_CODE_CHECKSUMS, so main.ts built no FIN
// markets, and own RUNE spent on FIN for a token with no THORChain pool came back foreign (it waited up to R = D). FIN's mainnet codes are
// built in now, and since Rujira moves every pair to a new FIN code often, a code the same address stored whose contracts name
// themselves rujira-fin (cw2) is FIN too. The chain below is a fake of wasmd's query service as THORNode serves it over abci_query.
const DAO = 'thor1hmfsqvr4cyh02z6le3wej0v4y7l605zlxjw022'
const STRANGER = 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k'
const FIN_196 = '5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071'
const cw2 = (name: string) => cw2Record(name)
/** A pair's book: the depth bid at 0.5 USDC and the depth ask at 0.52. */
const DEEP_BOOK = bookAnswer([['0.5', 10n * DEPTH_USDC]], [['0.52', 10n * DEPTH_USDC]])
/** The fake chain, each pair answering DEEP_BOOK unless it names its own book (the same objects: a contract added later is seen). */
const fakeWasmChain = (codes: FakeWasmCode[]) => {
  for (const code of codes) for (const item of code.contracts) if (item.denoms) item.book ??= DEEP_BOOK
  return fakeWasmQueries(codes)
}
const pairAddress = (index: number) => `thor1${String(index).padStart(3, '0')}${'q'.repeat(55)}`

test('REVIEW5-node M1 (judge 1): FIN\'s mainnet codes are built in (code 196 and 194 of the launch kit\'s snapshot), and HOPS_FIN_CODE_CHECKSUMS only adds', () => {
  assert.deepEqual(DEFAULT_FIN_CODE_CHECKSUMS, [FIN_196, '2cd5dc97b5da032dcb35a0ac08e02a255ba5efe8188d3298cdc8f69bd509b606'])
  assert.equal(FIN_CONTRACT_NAME, 'rujira-fin')
})

test('REVIEW5-node M1: after Rujira moves every pair to a new FIN code, the pairs are still FIN\'s: a code the known code\'s storer stored whose first contract names itself rujira-fin; that storer\'s other products, and a look-alike stored by anyone else, are not', async () => {
  const codes: FakeWasmCode[] = [
    // code 196: every pair migrated away
    { codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [] },
    // the BOW code of the same storer: its pools answer config with denoms, but name themselves rujira-bow
    { codeId: 145n, creator: DAO, dataHash: 'bc'.repeat(32), contracts: [{ address: pairAddress(1), cw2: cw2('rujira-bow'), denoms: ['x/ruji', USDC_DENOM] }] },
    // Rujira's new FIN code: two pairs
    { codeId: 210n, creator: DAO, dataHash: 'ab'.repeat(32), contracts: [
      { address: pairAddress(2), cw2: cw2('rujira-fin'), denoms: ['x/ruji', USDC_DENOM] }, { address: pairAddress(3), cw2: cw2('rujira-fin'), denoms: ['thor.lqdy', USDC_DENOM] }] },
    // a code of the same storer with no contract yet, and one whose contract has no cw2 record
    { codeId: 211n, creator: DAO, dataHash: 'cd'.repeat(32), contracts: [] },
    { codeId: 212n, creator: DAO, dataHash: 'ce'.repeat(32), contracts: [{ address: pairAddress(4), denoms: ['x/kuji', USDC_DENOM] }] },
    // a stranger's code that names itself rujira-fin and answers like FIN
    { codeId: 300n, creator: STRANGER, dataHash: 'ef'.repeat(32), contracts: [{ address: pairAddress(5), cw2: cw2('rujira-fin'), denoms: ['x/ruji', USDC_DENOM] }] },
  ]
  const chain = fakeWasmChain(codes)
  let now = 0
  const metrics = createRelayMetrics()
  const lines: string[] = []
  const fin = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: chain.queries, clock: () => now, metrics, log: line => lines.push(line) })
  // FINAL-GAP KI-N1: both made by the storer (ContractsByCreator, then ContractInfo): Rujira's own, listed first and trusted.
  assert.deepEqual(await fin.pairs(), [{ contract: pairAddress(2), base: 'x/ruji', quote: USDC_DENOM, trusted: true }, { contract: pairAddress(3), base: 'thor.lqdy', quote: USDC_DENOM, trusted: true }])
  assert.equal(metrics.flush().gauges['own_funds.prices.fin_pairs'], 2)
  assert.deepEqual(lines, [])
  // The stranger's code is never asked; the storer's codes are asked once each by their first contract (limit 1).
  const firstAsks = chain.asked.filter(item => item.path.endsWith('ContractsByCode') && item.limit === 1n).map(item => item.codeId)
  assert.deepEqual(firstAsks, [145n, 210n, 211n, 212n])
  // RUJI and LQDY are priced by those pairs (judge 1's case: own RUNE spent on FIN for a token without a THORChain pool).
  const entries = await finEntries(fin, 1_199, availablePools([usdcAt2()]))
  assert.deepEqual([...entries.keys()].sort(), [finHighKey('thor.lqdy'), finHighKey('x/ruji'), finLowKey('thor.lqdy'), finLowKey('x/ruji')].sort())
  // The next listing asks again only for the code that had no contract; once it has one that names itself rujira-fin, it is FIN too.
  chain.asked.length = 0
  now += FIN_PAIRS_TTL_MS
  assert.equal((await fin.pairs()).length, 2)
  assert.deepEqual(chain.asked.filter(item => item.path.endsWith('ContractsByCode') && item.limit === 1n).map(item => item.codeId), [211n])
  codes.find(code => code.codeId === 211n)!.contracts.push({ address: pairAddress(6), cw2: cw2('rujira-fin'), denoms: ['x/kuji', USDC_DENOM], book: DEEP_BOOK })
  now += FIN_PAIRS_TTL_MS
  assert.deepEqual((await fin.pairs()).map(pair => pair.contract), [pairAddress(2), pairAddress(3), pairAddress(6)])
})

test('REVIEW5-node M1: a chain where no stored code is a known FIN code lists no pair, and says so (log, counter, gauge 0); a known code\'s pairs need no cw2 read', async () => {
  const none = fakeWasmChain([{ codeId: 7n, creator: STRANGER, dataHash: 'ef'.repeat(32), contracts: [{ address: pairAddress(1), cw2: cw2('rujira-fin'), denoms: ['x/ruji', USDC_DENOM] }] }])
  const metrics = createRelayMetrics()
  const lines: string[] = []
  assert.deepEqual(await createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: none.queries, metrics, log: line => lines.push(line) }).pairs(), [])
  const snapshot = metrics.flush()
  assert.equal(snapshot.counters['own_funds.prices.fin_no_pairs'], 1)
  assert.equal(snapshot.gauges['own_funds.prices.fin_pairs'], 0)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /FIN lists no pair/)
  assert.match(lines[0], /HOPS_FIN_CODE_CHECKSUMS/)
  // Code 196 itself, with its pair: listed by its checksum alone, as before.
  const known = fakeWasmChain([{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [{ address: pairAddress(2), denoms: ['x/ruji', USDC_DENOM] }] }])
  assert.deepEqual(await createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: known.queries }).pairs(),
    [{ contract: pairAddress(2), base: 'x/ruji', quote: USDC_DENOM, trusted: true }])
  assert.equal(known.asked.filter(item => item.path.endsWith('RawContractState')).length, 0)
})

// ---- FINAL-GAP KI-N1 (a look-alike FIN pair): the deepest pair of a token alone priced it. A pair anyone made beside Rujira's, with more
// depth than it, decided the range: a deep bid far below the market lowered the low (own money counted less and waited), and a deep high
// bid nobody fills raised it (another's value counted own). Now a token's pairs are one book in RUNE per side, Rujira's own pairs first.
const FACTORY = 'thor1dzqcf8ydqq0lhrvlqv6tqfl8tzwvrxt6wkzlrqyxdqcm3ksjqwlsfejmth'
const RUJI = 'x/ruji'
const lookAlike = (index: number) => `thor1${String(index).padStart(4, '0')}${'z'.repeat(54)}`
/** RUJI's range in RUNE per RUJI unit, from finEntries. */
const rujiRange = (entries: Map<string, readonly [bigint, bigint]>) => {
  const low = entries.get(finLowKey(RUJI))
  const high = entries.get(finHighKey(RUJI))
  return low && high ? [Number(low[1]) / Number(low[0]), Number(high[1]) / Number(high[0])] : undefined
}
const genuinePair = { contract: FIN_PAIR, base: RUJI, quote: USDC_DENOM }
const otherPair = { contract: `${FIN_PAIR}x`, base: RUJI, quote: USDC_DENOM }
const books = (byContract: Record<string, unknown>): FinMarkets['book'] => async contract => parseFinBook(byContract[contract])
/** Rujira's pair: the depth bid at 0.5 USDC (1 RUNE), the depth ask at 0.52 (1.04 RUNE). */
const GENUINE = bookAnswer([['0.5', 10n * DEPTH_USDC]], [['0.52', 10n * DEPTH_USDC]])

test('FINAL-GAP KI-N1: a look-alike pair deeper than Rujira\'s with a bid far below the market no longer lowers the low, nor a far ask raises the high', async () => {
  const pools = availablePools([usdcAt2()])
  // A deep bid at a tenth of the market and a deep ask at ten times it: orders nobody fills, so they cost nothing to keep.
  const deepFar = bookAnswer([['0.05', 1_000n * DEPTH_USDC]], [['5', 1_000n * DEPTH_USDC]])
  for (const trusted of [undefined, false, true]) {
    const fin: FinMarkets = {
      pairs: async () => [{ ...genuinePair, ...(trusted !== undefined ? { trusted } : {}) }, { ...otherPair, ...(trusted !== undefined ? { trusted: false } : {}) }],
      book: books({ [FIN_PAIR]: GENUINE, [`${FIN_PAIR}x`]: deepFar }),
    }
    // Before: the look-alike was the deepest pair and priced RUJI at 0.1 and 10 RUNE.
    assert.deepEqual(rujiRange(await finEntries(fin, 1_199, pools)), [1, 1.04], `trusted: ${trusted}`)
  }
})

test('FINAL-GAP KI-N1: a look-alike pair nobody watches, with a deep high bid and a token\'s worth of asks, no longer raises the low of a token Rujira\'s pair prices', async () => {
  const pools = availablePools([usdcAt2()])
  // 20 times Rujira's bid depth at 50 USDC a RUJI, and just enough asks above it to reach the depth (50 USDC each).
  const inflating = bookAnswer([['50', 20n * 10n * DEPTH_USDC]], [['50.5', DEPTH_USDC / 50n + 1n]])
  const fin: FinMarkets = { pairs: async () => [{ ...genuinePair, trusted: true }, { ...otherPair, trusted: false }], book: books({ [FIN_PAIR]: GENUINE, [`${FIN_PAIR}x`]: inflating }) }
  // Before: the look-alike's bid at 50 USDC (100 RUNE) became RUJI's low: the account's RUJI counted a hundred times its worth.
  assert.deepEqual(rujiRange(await finEntries(fin, 1_199, pools)), [1, 1.04])
  // Where Rujira's pair is too thin to price RUJI, every pair counts; where the sides cross (two books apart) the range is in order.
  const thin = bookAnswer([['0.5', DEPTH_USDC / 10n]], [['0.52', DEPTH_USDC / 10n]])
  const crossed: FinMarkets = { pairs: fin.pairs, book: books({ [FIN_PAIR]: thin, [`${FIN_PAIR}x`]: bookAnswer([['0.6', 10n * DEPTH_USDC]], [['0.55', 10n * DEPTH_USDC]]) }) }
  assert.deepEqual(rujiRange(await finEntries(crossed, 1_199, pools)), [1.1, 1.2])
})

test('FINAL-GAP KI-N1: the levels of several pairs add up: a side whose pages run out keeps what was read, and with another pair\'s levels reaches the depth', async () => {
  const pools = availablePools([usdcAt2()])
  // Pair A: MAX_FIN_BOOK_PAGES pages of bids worth 0.002 of the depth each, then its deep bid beyond the pages. Pair B: 0.6 of the depth at 0.55.
  const levels = MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS
  const aBids: Array<[string, bigint]> = [...Array.from({ length: levels }, (_value, index) => [(0.6 - 0.0001 * index).toFixed(4), DEPTH_USDC / 500n] as [string, bigint]), ['0.5', 10n * DEPTH_USDC]]
  const asks: Array<[string, bigint]> = [['0.61', 10n * DEPTH_USDC]]
  const fin: FinMarkets = {
    pairs: async () => [genuinePair, otherPair],
    book: async (contract, _height, offset) => {
      const from = offset ?? 0
      return contract === FIN_PAIR ? parseFinBook(bookAnswer(aBids.slice(from, from + MAX_FIN_BOOK_LEVELS), asks)) : parseFinBook(bookAnswer([['0.55', (6n * DEPTH_USDC) / 10n]], asks))
    },
  }
  // Before: pair A priced nothing (its pages ran out) and pair B alone holds less than the depth: RUJI was unpriced.
  assert.deepEqual(rujiRange(await finEntries(fin, 1_199, pools)), [1.1, 1.22])
})

test('FINAL-GAP KI-N1: Rujira\'s own pairs are listed first, by their creator: 250 look-alikes a factory made on FIN\'s code no longer push the pair on Rujira\'s later code out', async () => {
  const codes: FakeWasmCode[] = [
    { codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: Array.from({ length: 250 }, (_value, index) => ({ address: lookAlike(index), creator: FACTORY, cw2: cw2('rujira-fin'),
      denoms: [RUJI, USDC_DENOM] as [string, string], book: bookAnswer([['0.05', 1_000n * DEPTH_USDC]], [['5', 1_000n * DEPTH_USDC]]) })) },
    { codeId: 240n, creator: DAO, dataHash: 'ab'.repeat(32), contracts: [{ address: pairAddress(7), cw2: cw2('rujira-fin'), denoms: [RUJI, USDC_DENOM], book: GENUINE }] },
  ]
  const fin = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: fakeWasmChain(codes).queries })
  const pairs = await fin.pairs()
  // POST-REVIEW1-FIX node: every pair is listed (before: the first MAX_FIN_PAIRS); the sample prices the first MAX_FIN_PAIRS of them.
  assert.deepEqual([pairs.length, pairs.cut], [251, undefined])
  assert.deepEqual(pairs[0], { contract: pairAddress(7), base: RUJI, quote: USDC_DENOM, trusted: true })
  assert.ok(pairs.slice(1).every(pair => pair.trusted === false))
  // Before: the first 200 look-alikes filled the listing and priced RUJI at 0.1 and 10 RUNE.
  assert.deepEqual(rujiRange(await finEntries(fin, 1_199, availablePools([usdcAt2()]))), [1, 1.04])
  // A chain that does not answer ContractsByCreator: listed by code, as before (none trusted).
  const old = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: fakeWasmQueries(codes, { noCreatorQuery: true }).queries })
  assert.ok((await old.pairs()).every(pair => pair.trusted === false))
  // A stranger's contract on FIN's own code is no more Rujira's than the factory's: its creator stored no code.
  const stranger = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: fakeWasmChain([
    { codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [{ address: pairAddress(8), creator: STRANGER, denoms: [RUJI, USDC_DENOM] }] }]).queries })
  assert.deepEqual(await stranger.pairs(), [{ contract: pairAddress(8), base: RUJI, quote: USDC_DENOM, trusted: false }])
})

test('FINAL-GAP KI-N1: a failed read of Rujira\'s pair leaves the token unpriced in that sample (read again), never priced by the others\' pairs alone; a pair made after the height is no market there', async () => {
  const pools = availablePools([usdcAt2()])
  const inflating = bookAnswer([['50', 20n * 10n * DEPTH_USDC]], [['50.5', DEPTH_USDC / 50n + 1n]])
  const failing: FinMarkets = {
    pairs: async () => [{ ...genuinePair, trusted: true }, { ...otherPair, trusted: false }],
    book: async contract => {
      if (contract === FIN_PAIR) throw new FundingSourcesUnavailableError('The tracing RPC did not answer in time')
      return parseFinBook(inflating)
    },
  }
  const reading = await finReading(failing, 1_199, pools)
  // Before: with Rujira's book unread, the look-alike's bid at 50 USDC (100 RUNE) alone became RUJI's low for that bucket end.
  assert.equal(rujiRange(reading.entries), undefined)
  assert.equal(reading.complete, false)
  // Rujira's pair made at block 1,500 (ContractInfo): at 1,199 it is no market (its book is not asked, the reading is complete) and the
  // others' pairs price RUJI there, as before Rujira's existed; from 1,500 on only Rujira's counts.
  const other = bookAnswer([['0.4', 10n * DEPTH_USDC]], [['0.6', 10n * DEPTH_USDC]])
  const asked: string[] = []
  const later: FinMarkets = {
    pairs: async () => [{ ...genuinePair, trusted: true, created: 1_500 }, { ...otherPair, trusted: false }],
    book: async contract => { asked.push(contract); return parseFinBook(contract === FIN_PAIR ? GENUINE : other) },
  }
  const before = await finReading(later, 1_199, pools)
  assert.deepEqual(rujiRange(before.entries), [0.8, 1.2])
  assert.equal(before.complete, true)
  assert.deepEqual(asked, [otherPair.contract])
  assert.deepEqual(rujiRange((await finReading(later, 1_799, pools)).entries), [1, 1.04])
  // createFinMarkets carries the block Rujira's pair was made in.
  const fin = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: fakeWasmChain([
    { codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [{ address: pairAddress(9), denoms: [RUJI, USDC_DENOM], created: 1_500 }] }]).queries })
  assert.deepEqual(await fin.pairs(), [{ contract: pairAddress(9), base: RUJI, quote: USDC_DENOM, trusted: true, created: 1_500 }])
})

test('FINAL-GAP KI-N1: a bucket end recorded while a FIN read failed is read again by the next check and replaced; the mark survives a restart; an old line reads as before', async () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'pools.jsonl')
    let down = true
    const fin: FinMarkets = {
      pairs: async () => [{ ...genuinePair, trusted: true }],
      book: async () => { if (down) throw new Error('timeout'); return parseFinBook(GENUINE) },
    }
    const { pools } = fakeThornode(() => [usdcAt2()], { height: 1_900 })
    const metrics = createRelayMetrics()
    const recorder = createPoolRecorder({ file, metrics })
    const prices = createThornodePrices({ pools, fin, recorder, metrics })
    await prices.check()
    assert.deepEqual(recorder.heights(), [599, 1199, 1799])
    assert.ok([599, 1199, 1799].every(height => recorder.incomplete(height) && !recorder.get(height)!.has(finLowKey(RUJI))))
    // Before: that sample stayed as it was, so the RUJI bought in the bucket was unpriced (foreign) for good.
    assert.equal(await prices.runePrice(RUJI, 1_234), undefined)
    // The restarted recorder knows which samples are incomplete.
    assert.ok(createPoolRecorder({ file }).incomplete(1199))
    down = false
    await prices.check()
    assert.ok([599, 1199, 1799].every(height => !recorder.incomplete(height) && recorder.get(height)!.has(finLowKey(RUJI))))
    assert.ok(await prices.runePrice(RUJI, 1_234))
    const restarted = createPoolRecorder({ file })
    assert.deepEqual([restarted.heights(), restarted.incomplete(1199), restarted.get(1199)!.has(finHighKey(RUJI))], [[599, 1199, 1799], false, true])
    assert.equal(metrics.flush().counters['own_funds.prices.fin_completed'], 3)
    // A line written before the mark existed reads back as a complete sample.
    const before = readFileSync(file, 'utf8')
    assert.ok(!before.includes('"i":'))
    // At most MAX_FIN_REREADS_PER_CHECK incomplete samples are read again in one check.
    down = true
    const many = createPoolRecorder({})
    const tip = { height: 600 * 20 }
    const again = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], tip).pools, fin, recorder: many })
    await again.check()
    down = false
    let reads = 0
    const counting: FinMarkets = { pairs: fin.pairs, book: async (contract, height, offset) => { reads++; return fin.book(contract, height, offset) } }
    const counted = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], tip).pools, fin: counting, recorder: many })
    await counted.check()
    assert.equal(reads, MAX_FIN_REREADS_PER_CHECK)
    assert.equal(many.heights().filter(height => many.incomplete(height)).length, many.heights().length - MAX_FIN_REREADS_PER_CHECK)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- FU-REVIEW1-FIX node (judge 1, FIN-less recordings): node1's 2e05191 recorded the pools with no FIN reference, so its lines hold no FIN
// keys and no `i` mark. node-final read them back as complete samples: a token with no THORChain pool (RUJI) stayed unpriced at those bucket
// ends for good, its own money counted foreign. A line read with FIN is now marked (`f: 1`, checksummed by `t`); a reference with FIN reads an
// unmarked one again (its check, while THORNode holds it; a payout's lookup, from THORNode's history or the archives), FIN's keys merged in
// and the recorded pools kept.
/** RUJI's range in RUNE per RUJI unit. */
const rangeOf = (range: PriceRange | undefined) => range && [Number(range.low.num) / Number(range.low.den), Number(range.high.num) / Number(range.high.den)]
/** The recordings an older node's reference (no FIN) writes at `file`: the pools only, no mark. */
const finLessLines = async (file: string, pools: ThornodePools) => {
  await createThornodePrices({ pools, recorder: createPoolRecorder({ file }) }).check()
  const text = readFileSync(file, 'utf8')
  assert.ok(!text.includes('"i":') && !text.includes('"f":') && !text.includes('FINLOW'), 'the older node\'s lines: pools only, no mark')
  return text
}

test('FU-REVIEW1-FIX node (judge 1): lines a recorder without FIN wrote are read again by check() while THORNode holds them, FIN\'s keys merged in and the recorded pools kept; a FIN-only token is priced', async () => {
  const dir = tempDir()
  try {
    const file = poolRecordFile(dir, 'http://127.0.0.1:27147')
    let usdc = usdcAt2()
    const thornode = fakeThornode(() => [usdc], { height: 1_900 })
    const old = await finLessLines(file, thornode.pools)
    assert.equal(old.split('\n').filter(Boolean).length, 3)
    // THORNode's USDC answer at those heights differs now (the fake's): what was recorded is what stays; FIN's keys go through the reading's.
    usdc = pool(USDC_POOL, DEEP, DEEP / 4n)
    const fin = fakeFin([{ contract: FIN_PAIR, base: RUJI, quote: USDC_DENOM }], () => GENUINE)
    const metrics = createRelayMetrics()
    const recorder = createPoolRecorder({ file, metrics })
    const prices = createThornodePrices({ pools: thornode.pools, fin, recorder, metrics })
    // K-N3: RUJI's price from those ends is a lookup now (before: "recorded", and unpriced); a coin with a THORChain pool is not.
    assert.deepEqual([prices.recorded!(RUJI, 1_234), prices.recorded!(USDC_DENOM, 1_234)], [false, true])
    await prices.check()
    assert.ok([599, 1199, 1799].every(height => recorder.get(height)!.has(finLowKey(RUJI)) && recorder.get(height)!.has(finHighKey(RUJI)) && !recorder.incomplete(height)))
    assert.deepEqual([599, 1199, 1799].map(height => recorder.get(height)!.get(USDC_POOL)), [0, 1, 2].map(() => [DEEP / 2n, DEEP]), 'the recorded pools kept')
    // RUJI: the bid 0.5 USDC and the ask 0.52 at the reading's 4 RUNE units per USDC unit.
    assert.deepEqual(rangeOf(await prices.runePrice(RUJI, 1_234) as PriceRange), [2, 2.08])
    assert.deepEqual(priceOf(await prices.runePrice(USDC_DENOM, 1_234)), [2, 2], 'USDC from the recorded pools')
    assert.equal(prices.recorded!(RUJI, 1_234), true)
    // Marked in the file (checksummed); a restart reads them back as read with FIN: no lookup, priced.
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    assert.equal(lines.filter(line => line.includes('"f":1')).length, 3)
    const restarted = createThornodePrices({ pools: thornode.pools, fin, recorder: createPoolRecorder({ file }) })
    assert.equal(restarted.recorded!(RUJI, 1_234), true)
    assert.deepEqual(rangeOf(await restarted.runePrice(RUJI, 1_234) as PriceRange), [2, 2.08])
    // FU-REVIEW2-FIX node: the marks have a checksum of their own (`t`), `s` covers the height and the pools only. A line whose mark was
    // taken off, or whose `t` no longer matches, still reads back, as unmarked: its pools kept, read with FIN again (a lookup), never dropped.
    writeFileSync(file, `${lines.map((line, index) => index === 0 ? line.replace(',"f":1', '') : line.replace(/"t":"[0-9a-f]{16}"/, '"t":"0000000000000000"')).join('\n')}\n`)
    const stripped = createRelayMetrics()
    const unmarked = createPoolRecorder({ file, metrics: stripped })
    assert.deepEqual(unmarked.heights(), [599, 1199, 1799])
    assert.ok(unmarked.heights().every(height => !unmarked.finRead(height) && unmarked.get(height)!.get(USDC_POOL)![1] === DEEP))
    const strippedCounters = stripped.flush().counters
    assert.deepEqual([strippedCounters['own_funds.prices.corrupt'], strippedCounters['own_funds.prices.marks_dropped']], [undefined, 2])
    assert.equal(createThornodePrices({ pools: thornode.pools, fin, recorder: unmarked }).recorded!(RUJI, 1_234), false)
    const counters = metrics.flush().counters
    assert.deepEqual([counters['own_funds.prices.fin_unread'], counters['own_funds.prices.fin_merged'], counters['own_funds.prices.fin_completed']], [3, 3, 3])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FU-REVIEW1-FIX node: a payout\'s lookup reads a FIN-less end again (THORNode\'s history, else the archives), with no check first; with neither, the recording as it is (a pool still priced, the token unpriced)', async () => {
  const dir = tempDir()
  try {
    const file = poolRecordFile(dir, 'http://127.0.0.1:27147')
    const holding = fakeThornode(() => [usdcAt2()], { height: 1_900 })
    const old = await finLessLines(file, holding.pools)
    const fin = fakeFin([{ contract: FIN_PAIR, base: RUJI, quote: USDC_DENOM }], () => GENUINE)
    // THORNode's history: read again on the lookup.
    const recorder = createPoolRecorder({ file })
    const asked = holding.asked.length
    const prices = createThornodePrices({ pools: holding.pools, fin, recorder })
    assert.deepEqual(rangeOf(await prices.runePrice(RUJI, 1_234) as PriceRange), [1, 1.04])
    assert.deepEqual(holding.asked.slice(asked).sort(), [1199, 1799])
    assert.ok(recorder.get(1199)!.has(finLowKey(RUJI)) && recorder.get(1799)!.has(finLowKey(RUJI)))
    assert.equal(prices.recorded!(RUJI, 1_234), true)
    // A pool-priced coin asks nothing for it.
    writeFileSync(file, old)
    const poolOnly = fakeThornode(() => [usdcAt2()], { height: 1_900 })
    assert.deepEqual(priceOf(await createThornodePrices({ pools: poolOnly.pools, fin, recorder: createPoolRecorder({ file }) }).runePrice(USDC_DENOM, 1_234)), [2, 2])
    assert.deepEqual(poolOnly.asked, [])
    // THORNode pruned those heights: from the archives (their pools and FIN's books).
    writeFileSync(file, old)
    const pruned = fakeThornode(() => undefined, { height: 1_900 }).pools
    const archive = { pools: { height: async () => 1_900, pools: async () => [usdcAt2()] }, books: async () => parseFinBook(GENUINE) }
    const fromArchive = createThornodePrices({ pools: pruned, fin, recorder: createPoolRecorder({ file }), archive })
    assert.deepEqual(rangeOf(await fromArchive.runePrice(RUJI, 1_234) as PriceRange), [1, 1.04])
    // Neither: the recorded sample as it is. USDC still priced from it, RUJI unpriced (a miss, asked again later), nothing thrown.
    writeFileSync(file, old)
    const metrics = createRelayMetrics()
    const neither = createThornodePrices({ pools: pruned, fin, recorder: createPoolRecorder({ file }), metrics })
    assert.equal(await neither.runePrice(RUJI, 1_234), undefined)
    assert.deepEqual(priceOf(await neither.runePrice(USDC_DENOM, 1_234)), [2, 2])
    assert.equal(neither.recorded!(RUJI, 1_234), false)
    assert.ok(metrics.flush().counters['own_funds.prices.miss'] >= 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FU-REVIEW1-FIX node: check() reads FIN-less lines again below its backfill walk too, newest first, MAX_FIN_REREADS_PER_CHECK a check; a FIN read that fails keeps the line marked and read again', async () => {
  const ends = Array.from({ length: 60 }, (_, index) => 599 + index * PRICE_BUCKET_BLOCKS)
  const tip = { height: ends[ends.length - 1] + 102 }
  const { pools } = fakeThornode(() => [usdcAt2()], tip)
  // An older node's 60 lines (its lookups recorded what its check did not reach).
  const recorder = createPoolRecorder({})
  for (const height of ends) recorder.record(height, availablePools([usdcAt2()]))
  let down = false
  const fin: FinMarkets = { pairs: async () => [{ ...genuinePair, trusted: true }], book: async () => { if (down) throw new Error('timeout'); return parseFinBook(GENUINE) } }
  const prices = createThornodePrices({ pools, fin, recorder })
  const withFin = () => ends.filter(height => recorder.get(height)!.has(finLowKey(RUJI)))
  await prices.check()
  assert.deepEqual(withFin(), ends.slice(-MAX_FIN_REREADS_PER_CHECK), 'the newest first, a few a check')
  for (let index = 1; index < ends.length / MAX_FIN_REREADS_PER_CHECK; index++) await prices.check()
  assert.deepEqual(withFin(), ends, `every line within ${ends.length / MAX_FIN_REREADS_PER_CHECK} checks (${MAX_BACKFILL_BUCKETS} in the walk, the rest below it)`)
  // A FIN-less line whose FIN read fails: kept marked incomplete (read with FIN, not in full), read again by the next check.
  const failing = createPoolRecorder({})
  failing.record(1_199, availablePools([usdcAt2()]))
  const later = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], { height: 1_900 }).pools, fin, recorder: failing })
  down = true
  await later.check()
  assert.deepEqual([failing.incomplete(1_199), failing.get(1_199)!.has(finLowKey(RUJI))], [true, false])
  down = false
  await later.check()
  assert.deepEqual([failing.incomplete(1_199), failing.get(1_199)!.has(finLowKey(RUJI))], [false, true])
})

// ---- FU-REVIEW2-FIX node (judge 1, a rollback to 2e05191): since review 1 a line's checksum `s` covered the marks (`[h, p, (1), ('f')]`).
// 2e05191 and adcc57d check `s` over `[h, p]` only, so after a rollback they dropped every marked line as corrupt and rewrote the file
// without them: node-final marks nearly every line `f`, and what THORNode had pruned was gone for good (a cross-coin payout priced there
// then counted foreign and waited). `s` is again over `[h, p]`, the marks have their own checksum `t`.
/** 2e05191's reader of one line, verbatim (src/v2/screening/thornodePrices.ts of 2e05191, its `checksum` and `parseLine`; adcc57d's is the same). */
const olderNode = (() => {
  const MAX_POOLS = 1_000
  const POOL_ASSET = /^[A-Z0-9]{1,12}\.[A-Z0-9._-]{1,150}$/
  const DEPTH = /^\d{1,30}$/
  const checksum = (height: number, pools: unknown): string => createHash('sha256').update(JSON.stringify([height, pools])).digest('hex').slice(0, 16)
  const lineOf = (height: number, sample: Map<string, readonly [bigint, bigint]>): string => {
    const pools = [...sample].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([asset, [depth, rune]]) => [asset, depth.toString(), rune.toString()])
    return `${JSON.stringify({ h: height, p: pools, s: checksum(height, pools) })}\n`
  }
  const parseLine = (line: string): { height: number; sample: Map<string, readonly [bigint, bigint]> } | undefined => {
    try {
      const value = JSON.parse(line) as { h?: unknown; p?: unknown; s?: unknown } | null
      if (!value || typeof value !== 'object' || typeof value.h !== 'number' || !isBucketEnd(value.h) || !Array.isArray(value.p) ||
          value.p.length > MAX_POOLS || typeof value.s !== 'string' || value.s !== checksum(value.h, value.p)) return undefined
      const sample = new Map<string, readonly [bigint, bigint]>()
      for (const item of value.p as unknown[]) {
        if (!Array.isArray(item) || item.length !== 3 || typeof item[0] !== 'string' || !POOL_ASSET.test(item[0]) ||
            typeof item[1] !== 'string' || !DEPTH.test(item[1]) || typeof item[2] !== 'string' || !DEPTH.test(item[2]) || sample.has(item[0])) return undefined
        sample.set(item[0], [BigInt(item[1]), BigInt(item[2])])
      }
      return { height: value.h, sample }
    } catch (_error) {
      return undefined
    }
  }
  /** What 2e05191's recorder does with `file`: reads it back (a line that does not read back dropped) and writes it again whole, in its format. */
  const reopenAndRewrite = (file: string): { kept: number[]; dropped: number } => {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.pop()
    const samples = new Map<number, Map<string, readonly [bigint, bigint]>>()
    let dropped = 0
    for (const line of lines) {
      const parsed = parseLine(line)
      if (!parsed || samples.has(parsed.height)) dropped++
      else samples.set(parsed.height, parsed.sample)
    }
    writeFileSync(file, [...samples].sort(([a], [b]) => a - b).map(([height, sample]) => lineOf(height, sample)).join(''))
    return { kept: [...samples.keys()].sort((a, b) => a - b), dropped }
  }
  return { parseLine, reopenAndRewrite }
})()

test('FU-REVIEW2-FIX node (judge 1): every line node-final writes, marked or not, reads back through 2e05191\'s reader with the same pools; its `s` is 2e05191\'s checksum', () => {
  const dir = tempDir()
  try {
    const file = poolRecordFile(dir, 'http://127.0.0.1:27147')
    const old = poolOldRecordFile(dir, 'http://127.0.0.1:27147')
    const withFin = new Map([...availablePools([usdcAt2(), btcAt(100n)]), [finLowKey(RUJI), [1_000n, 2_000n] as const], [finHighKey(RUJI), [1_000n, 2_100n] as const]])
    const recorder = createPoolRecorder({ file })
    recorder.record(599, availablePools([usdcAt2()]))
    recorder.record(1_199, withFin, false, true)
    recorder.record(1_799, availablePools([usdcAt2()]), true, true)
    recorder.record(2_399, availablePools([usdcAt2()]), true, false)
    // A rewrite (replace) writes the marks again: still readable by 2e05191.
    recorder.replace(1_799, withFin, false)
    const oldRecorder = createPoolRecorder({ file: old, keep: 'count' })
    oldRecorder.record(599, withFin, false, true)
    for (const [path, heights, source] of [[file, [599, 1_199, 1_799, 2_399], recorder], [old, [599], oldRecorder]] as const) {
      const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
      assert.equal(lines.length, heights.length)
      const read = lines.map(line => olderNode.parseLine(line))
      assert.deepEqual(read.map(item => item?.height), heights, `2e05191 reads every line of ${path}`)
      for (const item of read) assert.deepEqual(item!.sample, source.get(item!.height), 'with the same pools (FIN\'s keys among them)')
    }
    // The marks as they are: 1,199 read with FIN; 1,799 read with FIN in full by the replace; 2,399 incomplete.
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    assert.deepEqual(lines.map(line => [line.i, line.f, typeof line.t]), [[undefined, undefined, 'undefined'], [undefined, 1, 'string'], [undefined, 1, 'string'], [1, undefined, 'string']])
    const reopened = createPoolRecorder({ file })
    assert.deepEqual([599, 1_199, 1_799, 2_399].map(height => [reopened.finRead(height), reopened.incomplete(height)]), [[false, false], [true, false], [true, false], [false, true]])
    // 2e05191 reopening the file keeps every line.
    assert.deepEqual(olderNode.reopenAndRewrite(file), { kept: [599, 1_199, 1_799, 2_399], dropped: 0 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FU-REVIEW2-FIX node (judge 1): a rollback to 2e05191 and back loses no bucket end; its rewrite takes the marks off, node-final reads such lines as unmarked, prices from them where THORNode pruned the height, and reads them again for FIN where it holds it', async () => {
  const dir = tempDir()
  try {
    const file = poolRecordFile(dir, 'http://127.0.0.1:27147')
    // node-final records three bucket ends with FIN while THORNode holds them.
    const fin = fakeFin([{ contract: FIN_PAIR, base: RUJI, quote: USDC_DENOM }], () => GENUINE)
    const holding = fakeThornode(() => [usdcAt2()], { height: 1_900 })
    const recorder = createPoolRecorder({ file })
    await createThornodePrices({ pools: holding.pools, fin, recorder }).check()
    assert.deepEqual(recorder.heights(), [599, 1199, 1799])
    assert.ok(recorder.heights().every(height => recorder.finRead(height) && recorder.get(height)!.has(finLowKey(RUJI))))
    // Rollback: 2e05191 opens the file and (at its next prune or a torn line) writes it again in its format. Before: dropped 3, kept none.
    assert.deepEqual(olderNode.reopenAndRewrite(file), { kept: [599, 1199, 1799], dropped: 0 })
    const rewritten = readFileSync(file, 'utf8')
    assert.ok(!rewritten.includes('"f":') && !rewritten.includes('"t":') && rewritten.includes('FINLOW'), 'its lines: the pools and FIN\'s keys, no marks')
    // Back on node-final, THORNode pruned those heights meanwhile: every line reads back (unmarked), and RUJI is still priced from the recorded keys.
    const metrics = createRelayMetrics()
    const back = createPoolRecorder({ file, metrics })
    assert.deepEqual([back.heights(), back.heights().map(height => back.finRead(height))], [[599, 1199, 1799], [false, false, false]])
    const pruned = fakeThornode(() => undefined, { height: 1_900 })
    const prices = createThornodePrices({ pools: pruned.pools, fin, recorder: back, metrics })
    assert.deepEqual(rangeOf(await prices.runePrice(RUJI, 1_234) as PriceRange), [1, 1.04])
    assert.deepEqual(priceOf(await prices.runePrice(USDC_DENOM, 1_234)), [2, 2])
    const counters = metrics.flush().counters
    assert.deepEqual([counters['own_funds.prices.corrupt'], counters['own_funds.prices.marks_dropped']], [undefined, undefined])
    // Where THORNode still holds them: read again for FIN by the check, marked again.
    const again = createPoolRecorder({ file })
    await createThornodePrices({ pools: holding.pools, fin, recorder: again }).check()
    assert.ok(again.heights().every(height => again.finRead(height) && !again.incomplete(height)))
    assert.deepEqual(olderNode.reopenAndRewrite(file).dropped, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FU-REVIEW2-FIX node: marks that do not read back (no `t`, a wrong `t`, a mark other than 1, one of two marks taken off) leave the line unmarked, never dropped; a wrong `s` still drops it', () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'pool-depths', 'marks.jsonl')
    const recorder = createPoolRecorder({ file })
    for (const height of [599, 1_199, 1_799, 2_399, 2_999, 3_599, 4_199]) recorder.record(height, availablePools([usdcAt2()]), true, true)
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    const edited = [
      lines[0],
      lines[1].replace(/,"t":"[0-9a-f]{16}"/, ''),
      lines[2].replace(/"t":"[0-9a-f]{16}"/, '"t":"ffffffffffffffff"'),
      lines[3].replace('"i":1', '"i":2'),
      lines[4].replace('"f":1', '"f":true'),
      lines[5].replace(/"s":"[0-9a-f]{16}"/, '"s":"0000000000000000"'),
      // `t` covers both marks: with one taken off, the other is not believed either.
      lines[6].replace(',"f":1', ''),
    ]
    writeFileSync(file, `${edited.join('\n')}\n`)
    const metrics = createRelayMetrics()
    const reread = createPoolRecorder({ file, metrics })
    assert.deepEqual(reread.heights(), [599, 1_199, 1_799, 2_399, 2_999, 4_199])
    assert.deepEqual(reread.heights().map(height => [reread.finRead(height), reread.incomplete(height)]), [[true, true], [false, false], [false, false], [false, false], [false, false], [false, false]])
    const counters = metrics.flush().counters
    assert.deepEqual([counters['own_funds.prices.marks_dropped'], counters['own_funds.prices.corrupt']], [5, 1])
    // The rewrite at open (for the dropped line) writes the unmarked ones unmarked: a restart counts nothing.
    const restarted = createRelayMetrics()
    assert.deepEqual(createPoolRecorder({ file, metrics: restarted }).heights(), [599, 1_199, 1_799, 2_399, 2_999, 4_199])
    assert.deepEqual(Object.keys(restarted.flush().counters).filter(name => name.startsWith('own_funds.prices.')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FINAL-GAP KI-N3: a bucket end THORNode pruned is priced from the archive RPCs (every archive the same, or none), and recorded', async () => {
  const pools = fakeThornode(height => (height >= 1_700 ? [btcAt(1000n)] : undefined), { height: 5_000 }).pools
  const archive = (price: bigint): ThornodePools => ({ height: async () => 5_000, pools: async () => [btcAt(price)] })
  assert.equal(await createThornodePrices({ pools }).runePrice('btc-btc', 1_234), undefined, 'without archives: unpriced, as before')
  const metrics = createRelayMetrics()
  const recorder = createPoolRecorder({})
  const agreed = createThornodePrices({ pools, recorder, metrics, archive: { pools: agreeingPools([archive(1000n), archive(1000n)]) } })
  assert.deepEqual(priceOf(await agreed.runePrice('btc-btc', 1_234)), [1000, 1000])
  assert.ok(recorder.get(1199))
  assert.equal(metrics.flush().counters['own_funds.prices.archive'], 1)
  // Two archives that differ: nothing.
  assert.equal(await createThornodePrices({ pools, archive: { pools: agreeingPools([archive(1000n), archive(999n)]) } }).runePrice('btc-btc', 1_234), undefined)
  await assert.rejects(agreeingPools([archive(1000n), archive(999n)]).pools(1199), (error: unknown) => error instanceof FundingSourcesUnavailableError && error.reason === 'providers_disagree')
  const book = (price: string): FinMarkets['book'] => async () => parseFinBook(bookAnswer([[price, DEPTH_USDC]], [['0.6', DEPTH_USDC]]))
  assert.deepEqual(await agreeingBooks([book('0.5'), book('0.5')])(FIN_PAIR, 1199), parseFinBook(bookAnswer([['0.5', DEPTH_USDC]], [['0.6', DEPTH_USDC]])))
  await assert.rejects(agreeingBooks([book('0.5'), book('0.49')])(FIN_PAIR, 1199), /disagree/)
  // A height THORNode holds is never asked of the archives.
  let asked = 0
  const watched = createThornodePrices({ pools: fakeThornode(() => [btcAt(1000n)], { height: 5_000 }).pools,
    archive: { pools: { height: async () => 5_000, pools: async () => { asked++; return [btcAt(1n)] } } } })
  assert.deepEqual(priceOf(await watched.runePrice('btc-btc', 1_234)), [1000, 1000])
  assert.equal(asked, 0)
})

test('FINAL-GAP KI-N1 (K/v2 Midgard nodes): Midgard\'s pool price first; a token it does not price by FIN\'s range alone (finOnly: never a pool\'s)', async () => {
  const fin = fakeFin([{ contract: FIN_PAIR, base: RUJI, quote: USDC_DENOM }], () => GENUINE)
  const { pools } = fakeThornode(() => [usdcAt2(), btcAt(1000n)], { height: 5_000 })
  const finOnly = createThornodePrices({ pools, fin, finOnly: true })
  assert.deepEqual(priceOf(await finOnly.runePrice(RUJI, 1_234)), [1, 1])
  assert.equal(await finOnly.runePrice('btc-btc', 1_234), undefined, 'a token with a THORChain pool: never from here')
  const midgard = { async runePrice(denom: string) { return denom === 'btc-btc' ? { low: { num: 999n, den: 1n }, high: { num: 1_001n, den: 1n } } : undefined } }
  const combined = withFinFallback(midgard, finOnly)
  assert.deepEqual(priceOf(await combined.runePrice('btc-btc', 1_234)), [999, 1001])
  const ruji = await combined.runePrice(RUJI, 1_234) as PriceRange
  assert.deepEqual([Number(ruji.low.num) / Number(ruji.low.den), Number(ruji.high.num) / Number(ruji.high.den)], [1, 1.04])
  // Before: Midgard alone, and RUJI unpriced.
  assert.equal(await midgard.runePrice(RUJI), undefined)
})

// FU-N9 (FINAL-GAP R3): a bucket end older than the 400 days of the recordings was read from the archive but never recorded, so each
// reading asked for it again: an account with more than MAX_PRICE_LOOKUPS (64) old cross-coin payouts had the same 64 priced at every
// reading and the rest never. The old recordings keep such bucket ends (by count, not by age): each reading prices 64 more.
test('FU-N9: bucket ends older than 400 days, read in full from the archive, are kept in the old recordings (a restart reads them back); a reading of 64 lookups prices 100 old payouts in two readings', async () => {
  const dir = tempDir()
  try {
    const tip = { height: RECORD_RETENTION_BLOCKS + 200_000 }
    // THORNode holds only its recent heights; the archive has every one.
    const pools = fakeThornode(height => (height > tip.height - 10_000 ? [btcAt(1000n)] : undefined), tip).pools
    let archived = 0
    const archive: ThornodePools = { height: async () => tip.height, pools: async () => { archived++; return [btcAt(1000n)] } }
    const payouts = Array.from({ length: 100 }, (_, index) => 1_234 + index * 2 * PRICE_BUCKET_BLOCKS)
    /** One reading as ownFunds.ts makes it: a recorded price is free, at most MAX_PRICE_LOOKUPS others. */
    const reading = async (prices: ReturnType<typeof createThornodePrices>) => {
      let lookups = 0
      let priced = 0
      for (const height of payouts) {
        const free = prices.recorded!('btc-btc', height)
        if (!free && lookups >= MAX_PRICE_LOOKUPS) continue
        if (!free) lookups++
        if (priceOf(await prices.runePrice('btc-btc', height))?.[0] === 1000) priced++
      }
      return priced
    }
    // Before: no old recordings. Every reading prices the same 64 and asks the archive for them again.
    const before = createThornodePrices({ pools, recorder: createPoolRecorder({}), archive: { pools: archive } })
    assert.deepEqual([await reading(before), await reading(before)], [64, 64])
    assert.equal(before.recorded!('btc-btc', payouts[0]), false)
    // With them: 64, then all 100; the third reading asks the archive nothing.
    const oldFile = poolOldRecordFile(dir, 'http://127.0.0.1:26657')
    assert.equal(oldFile, poolRecordFile(dir, 'http://127.0.0.1:26657').replace(/\.jsonl$/, '.old.jsonl'))
    const metrics = createRelayMetrics()
    const recorder = createPoolRecorder({ file: poolRecordFile(dir, 'http://127.0.0.1:26657') })
    const old = createPoolRecorder({ file: oldFile, keep: 'count' })
    const after = createThornodePrices({ pools, recorder, oldRecorder: old, metrics, archive: { pools: archive } })
    assert.equal(await reading(after), 64)
    assert.equal(await reading(after), 100)
    archived = 0
    assert.equal(await reading(after), 100)
    assert.equal(archived, 0, 'every old bucket end from the old recordings')
    assert.deepEqual(recorder.heights(), [], 'none of them in the 400-day recordings')
    assert.ok(metrics.flush().counters['own_funds.prices.recorded_old'] >= 100)
    // Kept across a restart, and never dropped for their age.
    const restarted = createPoolRecorder({ file: oldFile, keep: 'count' })
    restarted.prune(tip.height + 10 * RECORD_RETENTION_BLOCKS)
    assert.equal(restarted.heights().length, old.heights().length)
    assert.equal(createThornodePrices({ pools, recorder: createPoolRecorder({}), oldRecorder: restarted }).recorded!('btc-btc', payouts[99]), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FU-N9: the old recordings are bounded by count (MAX_OLD_RECORDS by default): the lowest heights go first, the file rewritten without them; an incomplete FIN read is not kept there', async () => {
  assert.equal(MAX_OLD_RECORDS, 2_400)
  const dir = tempDir()
  try {
    const file = join(dir, 'pool-depths', 'o.old.jsonl')
    const old = createPoolRecorder({ file, keep: 'count', maxRecords: 3 })
    const ends = Array.from({ length: 30 }, (_, index) => 599 + index * PRICE_BUCKET_BLOCKS)
    for (const height of ends) old.record(height, availablePools([btcAt(100n)]))
    assert.deepEqual(old.heights(), ends.slice(27))
    // Rewritten once enough was dropped; a restart keeps the bound.
    old.prune(0)
    assert.deepEqual(createPoolRecorder({ file, keep: 'count', maxRecords: 3 }).heights(), ends.slice(27))
    assert.throws(() => createPoolRecorder({ keep: 'count', maxRecords: 0 }), /bound/)
    // A sample whose FIN read did not answer goes to no old recording (it is asked again, never frozen incomplete).
    const tip = { height: RECORD_RETENTION_BLOCKS + 200_000 }
    const pools = fakeThornode(() => undefined, tip).pools
    const memory = createPoolRecorder({ keep: 'count' })
    const fin: FinMarkets = { pairs: async () => { throw new Error('no answer') }, book: async () => { throw new Error('no answer') } } as unknown as FinMarkets
    const prices = createThornodePrices({ pools, oldRecorder: memory, fin, archive: { pools: { height: async () => tip.height, pools: async () => [btcAt(1000n)] } } })
    await prices.runePrice('btc-btc', 1_234)
    assert.deepEqual(memory.heights(), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- FINAL-REVIEW2-FIX node (findings 2, 4, 5): ownFunds.ts took a price it could not read for "no market" (createThornodePrices resolves
// undefined on every miss and never throws), so a timeout, a pruned end or a FIN read that did not answer licensed the same-action rule.
// The reference now says "no market" itself, only from the samples its price would use, each read in full with FIN; else it cannot tell.
const THIN = 'x/thin'
/** FIN with Rujira's pair of x/thin against USDC: a book too thin to price it (short of FIN_MIN_DEPTH_RUNE on the bid side), or deep. */
const thinFin = (faults: { pairs?: boolean; book?: boolean; deep?: boolean } = {}): FinMarkets => ({
  pairs: async () => {
    if (faults.pairs) throw new Error('timeout')
    return [{ contract: FIN_PAIR, base: THIN, quote: USDC_DENOM, trusted: true }]
  },
  book: async () => {
    if (faults.book) throw new Error('timeout')
    return parseFinBook(bookAnswer([['0.5', faults.deep ? 10n * DEPTH_USDC : DEPTH_USDC - 1n]], [['0.52', 10n * DEPTH_USDC]]))
  },
})
/** THORNode's reference at a tip (`statusFails`: its status read times out), the USDC pool at every height THORNode holds (`states`). */
const referenceAt = (options: { fin?: FinMarkets; states?: (height: number) => PoolDepth[] | undefined; tip?: number; statusFails?: boolean } = {}) => {
  const { pools } = fakeThornode(options.states ?? (() => [usdcAt2()]), { height: options.tip ?? 5_000 })
  const status = options.statusFails ? { ...pools, height: async (): Promise<number> => { throw new Error('ETIMEDOUT') } } : pools
  return createThornodePrices({ pools: status, ...(options.fin ? { fin: options.fin } : {}) })
}

test('FINAL-REVIEW2-FIX node (findings 2, 5): "no market" only where both bucket ends (or the tip) were read in full with FIN and none prices the token; every miss cannot tell; a FIN range or a pool is a market', async () => {
  const noMarket = (reference: PriceReference, denom = THIN) => reference.noMarket!(denom, 1_234)
  // Read in full, a book too thin to price x/thin at either end: no market. A FIN range, a THORChain pool, RUNE: a market.
  assert.equal(await noMarket(referenceAt({ fin: thinFin() })), true)
  assert.equal(await noMarket(referenceAt({ fin: thinFin({ deep: true }) })), false)
  assert.equal(await noMarket(referenceAt({ fin: thinFin() }), 'btc-btc'), false)
  assert.equal(await noMarket(referenceAt({ fin: thinFin() }), 'rune'), false)
  // While the block's bucket runs: the end before it and the tip, read in full.
  assert.equal(await noMarket(referenceAt({ fin: thinFin(), tip: 1_300 })), true)
  // Every read that failed cannot tell (before: an undefined price, taken for "no market"): THORNode's status timing out, both ends pruned
  // and not recorded, FIN's list of pairs or a book not answering, the RPC behind the block, no FIN at all.
  assert.equal(await noMarket(referenceAt({ fin: thinFin(), statusFails: true })), undefined)
  assert.equal(await noMarket(referenceAt({ fin: thinFin(), states: () => undefined })), undefined)
  assert.equal(await noMarket(referenceAt({ fin: thinFin({ pairs: true }) })), undefined)
  assert.equal(await noMarket(referenceAt({ fin: thinFin({ book: true }) })), undefined)
  assert.equal(await noMarket(referenceAt({ fin: thinFin(), tip: 1_200 })), undefined)
  assert.equal(await noMarket(referenceAt()), undefined)
  // One end pruned, the other read: cannot tell either.
  assert.equal(await noMarket(referenceAt({ fin: thinFin(), states: height => (height === 1_199 ? undefined : [usdcAt2()]) })), undefined)
  // A recorded end read in full answers again without THORNode.
  const recorded = referenceAt({ fin: thinFin() })
  assert.equal(await noMarket(recorded), true)
  assert.equal(await noMarket(recorded), true)
  // Two agreeing references (combinePriceReferences): no market only when both say so; one down cannot tell; one market is a market.
  const combined = (...references: PriceReference[]) => noMarket(combinePriceReferences(references)!)
  assert.equal(await combined(referenceAt({ fin: thinFin() }), referenceAt({ fin: thinFin() })), true)
  assert.equal(await combined(referenceAt({ fin: thinFin() }), referenceAt({ fin: thinFin(), statusFails: true })), undefined)
  assert.equal(await combined(referenceAt({ fin: thinFin() }), referenceAt({ fin: thinFin({ deep: true }) })), false)
  assert.equal(await combined(referenceAt({ fin: thinFin() }), { async runePrice() { return undefined } }), undefined)
})

test('FINAL-REVIEW2-FIX node (finding 3): a FIN pair is one of Rujira\'s own (trusted) made at or before the block; a look-alike, a later pair, a list that fails, no FIN: none', async () => {
  const listed = (pair: Partial<FinPair>) => referenceAt({ fin: { pairs: async () => [{ contract: FIN_PAIR, base: THIN, quote: USDC_DENOM, ...pair }],
    book: async () => parseFinBook(bookAnswer([], [])) } }).finPair!(FIN_PAIR, 1_234)
  assert.equal(await listed({ trusted: true }), true)
  assert.equal(await listed({ trusted: true, created: 1_234 }), true)
  assert.equal(await listed({ trusted: true, created: 1_235 }), false)
  assert.equal(await listed({}), false)
  assert.equal(await referenceAt({ fin: thinFin() }).finPair!('thor1other', 1_234), false)
  assert.equal(await referenceAt({ fin: thinFin({ pairs: true }) }).finPair!(FIN_PAIR, 1_234), false)
  assert.equal(await referenceAt().finPair!(FIN_PAIR, 1_234), false)
  // Agreeing references: every one must know the pair.
  assert.equal(await combinePriceReferences([referenceAt({ fin: thinFin() }), referenceAt({ fin: thinFin() })])!.finPair!(FIN_PAIR, 1_234), true)
  assert.equal(await combinePriceReferences([referenceAt({ fin: thinFin() }), referenceAt({ fin: thinFin({ pairs: true }) })])!.finPair!(FIN_PAIR, 1_234), false)
})

test('FINAL-REVIEW2-FIX node (finding 4): withFinFallback answers `recorded` and "no market" of a token no pool names from FIN\'s reference (a Midgard primary has no recordings), of one a pool names from the pools\'; FIN\'s pairs are FIN\'s', async () => {
  const midgard: PriceReference = { async runePrice() { return undefined } }
  const fin: PriceReference = { async runePrice() { return undefined }, recorded: denom => denom === THIN, async noMarket() { return true },
    async finPair(contract) { return contract === FIN_PAIR } }
  const combined = withFinFallback(midgard, fin)
  // Before: `recorded` was the primary's alone (absent on Midgard's), so each such check was a lookup against MAX_PRICE_LOOKUPS.
  assert.deepEqual([combined.recorded?.(THIN, 1_234), combined.recorded?.('x/other', 1_234), combined.recorded?.('btc-btc', 1_234)], [true, false, false])
  assert.deepEqual(await Promise.all([THIN, 'btc-btc', 'rune'].map(denom => combined.noMarket!(denom, 1_234))), [true, false, false])
  assert.deepEqual(await Promise.all([FIN_PAIR, 'thor1other'].map(contract => combined.finPair!(contract, 1_234))), [true, false])
  // The primary's recordings still answer for a token a pool names.
  assert.equal(withFinFallback({ ...midgard, recorded: denom => denom === 'btc-btc' }, fin).recorded?.('btc-btc', 1_234), true)
  // FIN failing, or a FIN reference that cannot say: cannot tell, and no pair; never a throw.
  const down = withFinFallback(midgard, { async runePrice() { return undefined }, async noMarket() { throw new Error('down') }, async finPair() { throw new Error('down') } })
  assert.deepEqual([await down.noMarket!(THIN, 1_234), await down.finPair!(FIN_PAIR, 1_234)], [undefined, false])
  const mute = withFinFallback(midgard, { async runePrice() { return undefined } })
  assert.deepEqual([mute.recorded?.(THIN, 1_234), await mute.noMarket!(THIN, 1_234), await mute.finPair!(FIN_PAIR, 1_234)], [false, undefined, false])
})

// ---- FINAL-REVIEW3-FIX node (findings thornodePrices.ts:436 high, :1254 medium): finReading kept `complete` when it read a token's market
// only in part (the page cap, the sample's page budget, a page that did not go on, a side out of order, a pair whose other coin had no
// Available pool, the list of pairs cut at MAX_FIN_PAIRS), so noMarket said "no market" of a token FIN prices deep. A read cut short for a
// token is marked in the sample (`FINCUT.<TOKEN>`, the list's cut for every token), and noMarket cannot tell there.
/** Rujira's pair of x/thin against USDC as `book { limit, offset }` answers: the real best bid 0.5 and ask 0.52, ten times the depth each. */
const thinBook = (bids: Array<[string, bigint]> = [], asks: Array<[string, bigint]> = []) => {
  const allBids: Array<[string, bigint]> = [...bids, ['0.5', 10n * DEPTH_USDC]]
  const allAsks: Array<[string, bigint]> = [...asks, ['0.52', 10n * DEPTH_USDC]]
  return async (offset?: number) => {
    const from = offset ?? 0
    return parseFinBook(bookAnswer(allBids.slice(from, from + MAX_FIN_BOOK_LEVELS), allAsks.slice(from, from + MAX_FIN_BOOK_LEVELS)))
  }
}
/** `count` one-unit bids between the real best bid and ask (FIN's tick allows them), from 0.519 down. */
const tick = (count: number): Array<[string, bigint]> => Array.from({ length: count }, (_value, index) => [(0.519 - 0.00001 * index).toFixed(5), 1n])
/** FIN with these of Rujira's pairs (contract, base, quote) and books. */
const finOf = (pairs: FinPair[], books: Record<string, (offset?: number) => Promise<FinBook>>): FinMarkets =>
  ({ pairs: async () => pairs, book: async (contract, _height, offset) => books[contract](offset) })
const thinPair: FinPair = { contract: FIN_PAIR, base: THIN, quote: USDC_DENOM, trusted: true }
/** `stuffed` of Rujira's pairs listed before x/thin, each with a whole MAX_FIN_BOOK_PAGES of one-unit bids ahead of a deep one. */
const afterStuffed = (stuffed: number, thinDust: number): FinMarkets => {
  const pairs: FinPair[] = []
  const books: Record<string, (offset?: number) => Promise<FinBook>> = {}
  for (let index = 0; index < stuffed; index++) {
    const contract = `${FIN_PAIR}${index}`
    pairs.push({ contract, base: `x/stuff${index}`, quote: USDC_DENOM, trusted: true })
    books[contract] = thinBook(tick(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS))
  }
  pairs.push(thinPair)
  books[FIN_PAIR] = thinBook(tick(thinDust))
  return finOf(pairs, books)
}

test('FINAL-REVIEW3 node (findings 2, 3): a FIN read cut short for a token is no answer to "no market" (the page cap, the sample\'s page budget, a page that does not go on, a side out of order, the other coin\'s pool not Available, the list of pairs cut); a book read in full still answers', async () => {
  const noMarket = (fin: FinMarkets, states?: (height: number) => PoolDepth[] | undefined) => referenceAt({ fin, ...(states ? { states } : {}) }).noMarket!(THIN, 1_234)
  const overlapping = finOf([thinPair], { [FIN_PAIR]: async offset => parseFinBook(bookAnswer(offset ? [['0.519', 1n], ['0.5', 10n * DEPTH_USDC]] : tick(30), [['0.52', 10n * DEPTH_USDC]])) })
  const disordered = finOf([thinPair], { [FIN_PAIR]: async () => parseFinBook(bookAnswer([['0.4', 10n * DEPTH_USDC], ['0.5', 10n * DEPTH_USDC]], [['0.52', 10n * DEPTH_USDC]])) })
  const others: FinPair[] = Array.from({ length: MAX_FIN_PAIRS }, (_value, index) => ({ contract: `${FIN_PAIR}o${index}`, base: `x/other${index}`, quote: USDC_DENOM, trusted: true }))
  const thinly = async () => parseFinBook(bookAnswer([['0.5', 1n]], [['0.52', 1n]]))
  const otherBooks = Object.fromEntries(others.map(pair => [pair.contract, thinly]))
  const answers = {
    // Read in full: deep, a market; 239 one-unit bids ahead of the deep bid are read through (8 pages); too thin, no market.
    deep: await noMarket(finOf([thinPair], { [FIN_PAIR]: thinBook() })),
    dust239: await noMarket(finOf([thinPair], { [FIN_PAIR]: thinBook(tick(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS - 1)) })),
    thin: await noMarket(thinFin()),
    // Judge 1's and judge 2's probe (thornodePrices.ts:436): 240 one-unit bids, past MAX_FIN_BOOK_PAGES. Before: no market (true).
    dust240: await noMarket(finOf([thinPair], { [FIN_PAIR]: thinBook(tick(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS)) })),
    // 30 one-unit bids after 29 stuffed pairs spent MAX_FIN_EXTRA_PAGES (28: read on, a market). Before: no market.
    budgetLeft: await noMarket(afterStuffed(28, 30)),
    budgetSpent: await noMarket(afterStuffed(29, 30)),
    // A page that does not go on where the last ended, and a side out of order. Before: no market.
    pageDoesNotGoOn: await noMarket(overlapping),
    outOfOrder: await noMarket(disordered),
    // Judge 1's P3 (thornodePrices.ts:1254): the same deep book while USDC's pool is Staged (no Available pool prices the other coin).
    quoteStaged: await noMarket(finOf([thinPair], { [FIN_PAIR]: thinBook() }), () => [pool(USDC_POOL, DEEP, DEEP / 2n, 'Staged')]),
    // x/thin's deep pair listed beyond MAX_FIN_PAIRS (not read): its token is marked. POST-REVIEW1-FIX node: a list of MAX_FIN_PAIRS read
    // in full answers (before: undefined, for every token), and so does one short of it; a list not read in full does not.
    listCut: await noMarket(finOf([...others, thinPair], { ...otherBooks, [FIN_PAIR]: thinBook() })),
    listFull: await noMarket(finOf(others, otherBooks)),
    listWhole: await noMarket(finOf(others.slice(1), otherBooks)),
    listNotReadInFull: await noMarket(finOf(Object.assign(others.slice(1), { cut: true as const }), otherBooks)),
  }
  assert.deepEqual(answers, { deep: false, dust239: false, thin: true, dust240: undefined, budgetLeft: false, budgetSpent: undefined, pageDoesNotGoOn: undefined,
    outOfOrder: undefined, quoteStaged: undefined, listCut: undefined, listFull: true, listWhole: true, listNotReadInFull: undefined })
  // finReading itself: the cut token has no range and is marked; `complete` is as before (every read answered).
  const cut = await finReading(finOf([thinPair], { [FIN_PAIR]: thinBook(tick(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS)) }), 1_199, availablePools([usdcAt2()]))
  assert.deepEqual([cut.entries.has(finLowKey(THIN)), cut.complete, cut.cuts?.has(THIN), cut.listCut], [false, true, true, false])
})

test('POST-REVIEW1-FIX node (4): the pairs listed beyond MAX_FIN_PAIRS mark only the tokens they name; only a list not read in full is no answer for every token', async () => {
  // Review 1 (thornodePrices.ts:442): 200 pairs anyone makes on FIN's code, and one more naming another token. Before: the list reached
  // MAX_FIN_PAIRS, so the sample carried FIN_LIST_CUT_KEY and noMarket answered undefined for every token (x/thin included): the same-action
  // rule never applied and own money waited.
  const noMarketOf = (fin: FinMarkets, denom = THIN) => referenceAt({ fin }).noMarket!(denom, 1_234)
  const others: FinPair[] = Array.from({ length: MAX_FIN_PAIRS }, (_value, index) => ({ contract: `${FIN_PAIR}o${index}`, base: `x/other${index}`, quote: USDC_DENOM, trusted: false }))
  const thinly = async () => parseFinBook(bookAnswer([['0.5', 1n]], [['0.52', 1n]]))
  const otherBooks = Object.fromEntries(others.map(pair => [pair.contract, thinly]))
  const extra: FinPair = { contract: `${FIN_PAIR}e`, base: 'x/extra', quote: USDC_DENOM, trusted: false }
  const later: FinPair = { ...thinPair, created: 5_000 }
  assert.deepEqual({
    thin: await noMarketOf(finOf([...others, extra], otherBooks)),
    extra: await noMarketOf(finOf([...others, extra], otherBooks), 'x/extra'),
    thinBeyond: await noMarketOf(finOf([...others, thinPair], otherBooks)),
    thinBeyondMadeLater: await noMarketOf(finOf([...others, later], otherBooks)),
    notReadInFull: await noMarketOf(finOf(Object.assign([...others, extra], { cut: true as const }), otherBooks)),
  }, { thin: true, extra: undefined, thinBeyond: undefined, thinBeyondMadeLater: true, notReadInFull: undefined })
  // finReading itself: the token the unread pair names is marked, the list is not cut.
  const read = await finReading(finOf([...others, extra], otherBooks), 1_199, availablePools([usdcAt2()]))
  assert.deepEqual([read.listCut, read.cuts.has('x/extra'), read.cuts.has(THIN), read.complete], [false, true, false, true])
})

test('POST-REVIEW1-FIX node (4): FIN\'s listing reads every pair up to MAX_FIN_LISTED, says when it was not read in full (the cap, a config read that did not answer), and alerts before the cap', async () => {
  const listing = async (codes: FakeWasmCode[], wrap?: (queries: ReturnType<typeof fakeWasmChain>['queries']) => ReturnType<typeof fakeWasmChain>['queries']) => {
    const chain = fakeWasmChain(codes)
    const metrics = createRelayMetrics()
    const lines: string[] = []
    let now = 0
    const fin = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: wrap ? wrap(chain.queries) : chain.queries, metrics,
      log: line => lines.push(line), clock: () => now })
    return { fin, metrics, lines, later: () => { now += FIN_PAIRS_TTL_MS }, after: (ms: number) => { now += ms } }
  }
  const contracts = (count: number, offset = 0) => Array.from({ length: count }, (_value, index) => ({ address: lookAlike(offset + index), creator: FACTORY, denoms: [`x/look${offset + index}`, USDC_DENOM] as [string, string] }))
  // 250 pairs: all listed, read in full; 50 not priced: logged once, gauged.
  const many = await listing([{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: contracts(250) }])
  const pairs = await many.fin.pairs()
  assert.deepEqual([pairs.length, pairs.cut], [250, undefined])
  let snapshot = many.metrics.flush()
  assert.deepEqual([snapshot.gauges['own_funds.prices.fin_pairs_unread'], snapshot.counters['own_funds.prices.fin_pairs_unread_listing'], snapshot.counters['own_funds.prices.fin_list_cut']],
    [50, 1, undefined])
  assert.equal(many.lines.length, 1)
  assert.match(many.lines[0], /FIN lists 250 pairs, 200 are priced/)
  many.later()
  await many.fin.pairs()
  assert.equal(many.lines.length, 1, 'logged once, not at every listing')
  // A FIN-code contract the chain says answers no config (its own error) is no pair. POST-REVIEW2-FIX node (review 2, thornodePrices.ts:792):
  // one whose read does not answer leaves the listing failed (`failed`: read again soon, its samples incomplete), no longer cut (before:
  // cut, kept for FIN_PAIRS_TTL_MS, its samples recorded complete with FIN_LIST_CUT_KEY and never read again).
  let fail = true
  const flaky = await listing([{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [...contracts(2), { address: lookAlike(9), creator: FACTORY }] }], queries => ({
    async queryAbci(path, request, height) {
      if (fail && path.endsWith('SmartContractState')) {
        fail = false
        throw new Error('ETIMEDOUT')
      }
      return queries.queryAbci(path, request, height)
    },
  }))
  const first = await flaky.fin.pairs()
  assert.deepEqual([first.length, first.cut, first.failed], [1, undefined, true])
  const failedSnapshot = flaky.metrics.flush().counters
  assert.deepEqual([failedSnapshot['own_funds.prices.fin_list_failed'], failedSnapshot['own_funds.prices.fin_list_cut']], [1, undefined])
  assert.match(flaky.lines.join('\n'), /did not answer/)
  // Kept for FIN_PAIRS_RETRY_MS only (not FIN_PAIRS_TTL_MS), then read again.
  flaky.after(FIN_PAIRS_RETRY_MS - 1)
  assert.equal((await flaky.fin.pairs()).failed, true)
  flaky.after(1)
  const second = await flaky.fin.pairs()
  assert.deepEqual([second.length, second.cut, second.failed], [2, undefined, undefined])
  // MAX_FIN_LISTED on one FIN code and one more on the other: the listing stops there, cut; it alerted from FIN_LISTED_WARN_PERCENT of the cap on.
  const full = await listing([{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: contracts(MAX_FIN_LISTED) },
    { codeId: 194n, creator: DAO, dataHash: DEFAULT_FIN_CODE_CHECKSUMS[1], contracts: contracts(1, MAX_FIN_LISTED) }])
  const capped = await full.fin.pairs()
  assert.deepEqual([capped.length, capped.cut], [MAX_FIN_LISTED, true])
  snapshot = full.metrics.flush()
  assert.deepEqual([snapshot.counters['own_funds.prices.fin_pairs_near_cap'], snapshot.counters['own_funds.prices.fin_list_cut']], [1, 1])
  assert.ok(full.lines.some(line => line.includes(`the listing reads ${MAX_FIN_LISTED} at most`)))
  assert.equal(FIN_LISTED_WARN_PERCENT, 80)
  const near = await listing([{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: contracts((MAX_FIN_LISTED * FIN_LISTED_WARN_PERCENT) / 100) }])
  const nearPairs = await near.fin.pairs()
  assert.deepEqual([nearPairs.length, nearPairs.cut, near.metrics.flush().counters['own_funds.prices.fin_pairs_near_cap']], [1_600, undefined, 1])
})

test('POST-REVIEW2-FIX node (4): a sample whose cut marks a recorded line cannot hold carries the list\'s cut mark instead, and its bucket end reads back after a restart', async () => {
  // Review 2 (thornodePrices.ts:581): every token a pair listed beyond MAX_FIN_PAIRS names was marked (FINCUT.<TOKEN>) with no bound, and
  // parseLine reads a line of MAX_POOLS (1,000) entries at most. 200 priced pairs and 600 pairs anyone makes, listed beyond them, each naming
  // two tokens no pool names: 1,602 keys. The line was written, and after a restart dropped as corrupt (the file rewritten without it).
  const dir = tempDir()
  try {
    const priced: FinPair[] = Array.from({ length: MAX_FIN_PAIRS }, (_value, index) => ({ contract: `${FIN_PAIR}p${index}`, base: `x/priced${index}`, quote: USDC_DENOM, trusted: true }))
    const junk = (count: number): FinPair[] => Array.from({ length: count }, (_value, index) => ({ contract: `${FIN_PAIR}j${index}`, base: `x/junka${index}`, quote: `x/junkb${index}`, trusted: false }))
    const deep = async () => parseFinBook(DEEP_BOOK)
    const finWith = (count: number) => finOf([...priced, ...junk(count)], Object.fromEntries(priced.map(pair => [pair.contract, deep])))
    const recordAndRestart = async (count: number, extraPools = 0) => {
      const file = join(dir, `pools-${count}-${extraPools}.jsonl`)
      const pools = [usdcAt2(), ...Array.from({ length: extraPools }, (_value, index) => pool(`ETH.T${index}`, DEEP, DEEP))]
      const recording = createThornodePrices({ pools: fakeThornode(() => pools, { height: 5_000 }).pools, fin: finWith(count), recorder: createPoolRecorder({ file }) })
      const before = await recording.noMarket!('x/junka0', 1_234)
      // The widest line written (a restart rewrites the file without the lines it could not read).
      const widest = Math.max(...readFileSync(file, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { p: unknown[] }).p.length))
      const metrics = createRelayMetrics()
      const recorder = createPoolRecorder({ file, metrics })
      const restarted = createThornodePrices({ pools: fakeThornode(() => undefined, { height: 5_000 }).pools, fin: finWith(count), recorder })
      const sample = recorder.get(1_199)
      return {
        before,
        readBack: sample !== undefined,
        corrupt: metrics.flush().counters['own_funds.prices.corrupt'] ?? 0,
        widest,
        listCut: sample?.has(FIN_LIST_CUT_KEY),
        junkMarked: sample?.has(finCutKey('x/junka0')),
        priced: sample?.has(finLowKey('x/priced0')),
        junkAfter: await restarted.noMarket!('x/junka0', 1_234),
        thinAfter: await restarted.noMarket!(THIN, 1_234),
        pricedAfter: priceOf(await restarted.runePrice('x/priced0', 1_234)) !== undefined,
      }
    }
    // 600 pairs beyond: the line holds the list's cut mark in place of 1,200 token marks; it reads back; nothing says "no market".
    // Before: readBack false, corrupt 2 (both bucket ends), every answer after the restart undefined and x/priced0 unpriced.
    assert.deepEqual(await recordAndRestart(600), { before: undefined, readBack: true, corrupt: 0, widest: 403, listCut: true, junkMarked: false, priced: true,
      junkAfter: undefined, thinAfter: undefined, pricedAfter: true })
    // 100 pairs beyond (200 tokens): the token marks fit, as before; a token no pair names still answers "no market".
    assert.deepEqual(await recordAndRestart(100), { before: undefined, readBack: true, corrupt: 0, widest: 602, listCut: false, junkMarked: true, priced: true,
      junkAfter: undefined, thinAfter: true, pricedAfter: true })
    // 700 pools (THORNode lists a few dozen): pools and ranges alone pass MAX_POOLS; the token marks fold, and the line of 1,102 entries
    // still reads back (MAX_LINE_KEYS). Before: dropped as corrupt.
    assert.deepEqual(await recordAndRestart(100, 699), { before: undefined, readBack: true, corrupt: 0, widest: 1_102, listCut: true, junkMarked: false, priced: true,
      junkAfter: undefined, thinAfter: undefined, pricedAfter: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('POST-REVIEW2-FIX node (5): a FIN config read that does not answer leaves the sample incomplete (read again), never "not read in full" for its retention; once the read answers, the bucket end says "no market"', async () => {
  // Review 2 (thornodePrices.ts:792): a config read that did not answer set the listing's cut, so a sample read with it was recorded complete
  // with FIN_LIST_CUT_KEY: never read again, and noMarket answered undefined there for the 400 days' retention. The listing was kept for
  // FIN_PAIRS_TTL_MS, so every bucket end the backfill read meanwhile was marked the same. Rujira's pair of x/thin (too thin to price it)
  // and a pair anyone made beside it; `failures` config reads do not answer (the first ones: Rujira's pair, read by its creator, then by code).
  const run = async (failures: number) => {
    const codes: FakeWasmCode[] = [{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [
      { address: pairAddress(1), denoms: [THIN, USDC_DENOM], book: bookAnswer([['0.5', DEPTH_USDC - 1n]], [['0.52', 10n * DEPTH_USDC]]) },
      { address: lookAlike(1), creator: FACTORY, denoms: ['x/look1', USDC_DENOM] },
    ] }]
    const chain = fakeWasmChain(codes)
    let left = failures
    let now = 0
    const fin = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, clock: () => now, queries: {
      async queryAbci(path, request, height) {
        if (left > 0 && height === undefined && path.endsWith('SmartContractState')) {
          left--
          throw new Error('ETIMEDOUT')
        }
        return chain.queries.queryAbci(path, request, height)
      },
    } })
    const dir = tempDir()
    try {
      const file = join(dir, 'pools.jsonl')
      const recorder = createPoolRecorder({ file })
      const reference = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], { height: 5_000 }).pools, fin, recorder, clock: () => now })
      const first = await reference.noMarket!(THIN, 1_234)
      const marks = { incomplete: recorder.incomplete(1_199), listCut: recorder.get(1_199)?.has(FIN_LIST_CUT_KEY) }
      const trusted = await reference.finPair!(pairAddress(1), 1_234)
      now += FIN_PAIRS_RETRY_MS
      const retried = await reference.noMarket!(THIN, 1_234)
      now += FIN_PAIRS_TTL_MS
      const later = await reference.noMarket!(THIN, 1_234)
      const restarted = await createThornodePrices({ pools: fakeThornode(() => undefined, { height: 5_000 }).pools, fin, recorder: createPoolRecorder({ file }), clock: () => now }).noMarket!(THIN, 1_234)
      return { first, ...marks, trusted, retried, later, restarted }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // Rujira's pair read twice without an answer in one listing (by its creator, then by code). Before: first undefined, incomplete false,
  // listCut true, and retried, later and restarted undefined (the end never read again).
  assert.deepEqual(await run(2), { first: undefined, incomplete: true, listCut: false, trusted: false, retried: true, later: true, restarted: true })
  // Once without an answer: read again by code in the same listing, still Rujira's own pair. Before: listed as anyone's (trusted false).
  assert.deepEqual(await run(1), { first: true, incomplete: false, listCut: false, trusted: true, retried: true, later: true, restarted: true })
  // Every read answers: as before.
  assert.deepEqual(await run(0), { first: true, incomplete: false, listCut: false, trusted: true, retried: true, later: true, restarted: true })
  // finReading itself: a list with a failed read is incomplete, and a token only others' pairs trade is not priced from it (one of Rujira's
  // pairs, missing from it, may be the token's); the same list read in full prices it.
  const anyones: FinPair = { contract: `${FIN_PAIR}a`, base: THIN, quote: USDC_DENOM, trusted: false }
  const deep = { [anyones.contract]: async () => parseFinBook(DEEP_BOOK) }
  const failedRead = await finReading(finOf(Object.assign([anyones], { failed: true as const }), deep), 1_199, availablePools([usdcAt2()]))
  const fullRead = await finReading(finOf([anyones], deep), 1_199, availablePools([usdcAt2()]))
  assert.deepEqual([failedRead.complete, failedRead.entries.has(finLowKey(THIN)), failedRead.listCut, fullRead.complete, fullRead.entries.has(finLowKey(THIN))],
    [false, false, false, true, true])
})

test('FINAL-REVIEW3 node (findings 2, 3): end to end, a giveaway fill of a token whose read was cut short is capped, never own by the rule; two agreeing references the same', async () => {
  // Judge 1's P2 and judge 2's ownFunds line: 10,000 own USDC into Rujira's pair, 1,000,000 x/thin out in the same own call.
  const subwallet = 'thor1subwalletfinalreview3xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
  const transfer = (height: number, index: number, from: string, to: string, denom: string, amount: bigint, extra: object): FlowEvent =>
    ({ kind: 'transfer', at: { height, index, event: index }, tx: height === 1_234 ? 'S1' : 'F1', scope: '0', from, to, coins: [{ denom, amount }], ...extra }) as FlowEvent
  const events = [transfer(1_100, 0, 'thor1proxy', subwallet, USDC_DENOM, 10_000n, { credit: { kind: 'reserve', funding: true } }),
    transfer(1_234, 0, subwallet, FIN_PAIR, USDC_DENOM, 10_000n, { debit: { kind: 'contract', product: FIN_PAIR } }),
    transfer(1_234, 1, FIN_PAIR, subwallet, THIN, 1_000_000n, { credit: { kind: 'external', sources: [{ address: FIN_PAIR, chain: 'THOR' }], via: [], product: FIN_PAIR, paidIn: true, ownCall: true } })]
  const flow: FundingFlow = { subwallet, height: 5_000, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, new Map([[THIN, 1_000_000n]])]]), slack: new Map() }
  const own = async (prices: PriceReference) => {
    const reading = await readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices })
    return { own: reading.own.get(THIN) ?? 0n, granted: decideOwnFunds(reading, [{ denom: THIN, amount: 1_000_000n }]).granted }
  }
  const clean = await own(referenceAt({ fin: finOf([thinPair], { [FIN_PAIR]: thinBook() }) }))
  assert.ok(clean.own > 0n && clean.own < 1_000_000n && !clean.granted, String(clean.own))
  const granted: Record<string, boolean> = {}
  for (const [name, fin] of [['dust240', finOf([thinPair], { [FIN_PAIR]: thinBook(tick(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS)) })], ['budgetSpent', afterStuffed(29, 30)]] as Array<[string, FinMarkets]>) {
    const cut = await own(referenceAt({ fin }))
    granted[name] = cut.granted || cut.own >= 1_000_000n
    const agreeing = await own(combinePriceReferences([referenceAt({ fin }), referenceAt({ fin })])!)
    granted[`${name} (agreeing)`] = agreeing.granted || agreeing.own >= 1_000_000n
  }
  // Before: all four 1,000,000 own and granted.
  assert.deepEqual(granted, { dust240: false, 'dust240 (agreeing)': false, budgetSpent: false, 'budgetSpent (agreeing)': false })
})

test('FINAL-REVIEW3 node (findings 2, 3): the cut marks are recorded and read back; a bucket end recorded without them (an older node) is read again, and cannot tell where THORNode pruned it', async () => {
  const dir = tempDir()
  try {
    const file = join(dir, 'pools.jsonl')
    const stuffed = finOf([thinPair], { [FIN_PAIR]: thinBook(tick(MAX_FIN_BOOK_PAGES * MAX_FIN_BOOK_LEVELS)) })
    const first = referenceAt({ fin: stuffed })
    // Through a recorder on disk: the marks survive a restart (the line reads back), and still cannot tell.
    const recorder = createPoolRecorder({ file })
    const recording = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], { height: 5_000 }).pools, fin: stuffed, recorder })
    assert.equal(await recording.noMarket!(THIN, 1_234), undefined)
    assert.equal(await first.noMarket!(THIN, 1_234), undefined)
    const restarted = createThornodePrices({ pools: fakeThornode(() => undefined, { height: 5_000 }).pools, fin: stuffed, recorder: createPoolRecorder({ file }) })
    assert.equal(await restarted.noMarket!(THIN, 1_234), undefined)
    // Lines an older node wrote with FIN read (`f: 1`) but without the marks: read again where THORNode holds the height (a thin book: no
    // market; the line then carries the marks), else they cannot tell (before: no market from the line alone).
    const older = join(dir, 'older.jsonl')
    const plain = createPoolRecorder({ file: older })
    for (const height of [1_199, 1_799]) plain.record(height, availablePools([usdcAt2()]), false, true)
    const pruned = createThornodePrices({ pools: fakeThornode(() => undefined, { height: 5_000 }).pools, fin: thinFin(), recorder: createPoolRecorder({ file: older }) })
    assert.equal(await pruned.noMarket!(THIN, 1_234), undefined)
    const held = createPoolRecorder({ file: older })
    const reread = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], { height: 5_000 }).pools, fin: thinFin(), recorder: held })
    assert.equal(await reread.noMarket!(THIN, 1_234), true)
    const after = createThornodePrices({ pools: fakeThornode(() => undefined, { height: 5_000 }).pools, fin: thinFin(), recorder: createPoolRecorder({ file: older }) })
    assert.equal(await after.noMarket!(THIN, 1_234), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- FINISH-FIX2 node (the local chain's confirm run, g69 case 3 in run lfx2): createFinMarkets read FIN's list of pairs again only after
// FIN_PAIRS_TTL_MS (an hour), and finPair and every sample took that list as it was. A pair Rujira made after the node's last listing was
// no FIN pair for up to an hour (FIN's RUNE above a C12 payout through it waited R as new money) and no market in the samples (a token it
// priced deep could read "no market", and what own money bought there was unpriced). A list now holds the chain height it was read at,
// and a reading above that height reads it again.
const RED = 'x/red'
/** FIN on a fake chain whose latest height is `chain.height` (the wasm queries and THORNode's status), code 196 with no pair yet. */
const finChain = (options: { wasmBehind?: number } = {}) => {
  const chain = { height: 1_000 }
  const codes: FakeWasmCode[] = [{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [] }]
  const wasm = fakeWasmQueries(codes, { tip: () => chain.height - (options.wasmBehind ?? 0) })
  const metrics = createRelayMetrics()
  const fin = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, queries: wasm.queries, clock: () => 0, metrics })
  const recorder = createPoolRecorder({})
  const reference = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], chain).pools, fin, recorder, metrics })
  /** Rujira makes a pair (by the storer of code 196) at block `created`. */
  const make = (address: string, denoms: [string, string], created: number, book: unknown) => codes[0].contracts.push({ address, denoms, created, book })
  const listings = () => wasm.asked.filter(item => item.path.endsWith('/Codes')).length
  return { chain, fin, reference, recorder, metrics, make, listings }
}
/** A sub-wallet's own call at block 1,250 (message S1), after the Reserve funded it at 1,100 (F1). */
const ownCall = (subwallet: string, funded: [string, bigint], paid: [string, bigint], product: string, received: [string, bigint], toThorchain = 0n): FundingFlow => {
  const transfer = (height: number, index: number, from: string, to: string, [denom, amount]: [string, bigint], extra: object): FlowEvent =>
    ({ kind: 'transfer', at: { height, index, event: index }, tx: height === 1_250 ? 'S1' : 'F1', scope: '0', from, to, coins: [{ denom, amount }], ...extra }) as FlowEvent
  const events = [transfer(1_100, 0, 'thor1proxy', subwallet, funded, { credit: { kind: 'reserve', funding: true } }),
    transfer(1_250, 0, subwallet, product, paid, { debit: { kind: 'contract', product } }),
    transfer(1_250, 1, product, subwallet, received, { credit: { kind: 'external', sources: [{ address: product, chain: 'THOR' }], via: [], product, paidIn: true, ownCall: true } }),
    ...(toThorchain > 0n ? [transfer(1_250, 2, subwallet, 'thor1asgard', ['rune', toThorchain], { debit: { kind: 'thorchain' } })] : [])]
  const balance = new Map<string, bigint>()
  for (const [denom, amount] of [funded, received]) balance.set(denom, (balance.get(denom) ?? 0n) + amount)
  balance.set(paid[0], (balance.get(paid[0]) ?? 0n) - paid[1])
  if (toThorchain > 0n) balance.set('rune', (balance.get('rune') ?? 0n) - toThorchain)
  for (const [denom, amount] of [...balance]) if (amount === 0n) balance.delete(denom)
  return { subwallet, height: 1_300, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balance]]), slack: new Map() }
}

test('FINISH-FIX2 node (g69 case 3, run lfx2): a FIN pair Rujira made after the node\'s last listing is one of its own pairs at once, and FIN\'s RUNE above a C12 payout through it is own money, never waiting', async () => {
  const { chain, fin, reference, make } = finChain()
  // The node lists FIN's pairs at block 1,000: none of x/red yet.
  assert.deepEqual(await fin.pairs(), [])
  // Rujira makes x/red's pair against RUNE at block 1,100, too thin to price x/red; the chain goes on to 1,300, well inside FIN_PAIRS_TTL_MS.
  const pair = pairAddress(20)
  make(pair, [RED, 'rune'], 1_100, bookAnswer([['0.1', 1_000_000n]], [['0.12', 1_000_000n]]))
  chain.height = 1_300
  // C12: own x/red (from the Reserve) sold on the pair for 10 RUNE in the account's own call, 9.7 RUNE on into THORChain in the same
  // message; the 0.3 RUNE above the least return stay. Before: the RUNE counted nothing (no FIN pair), so the 0.3 RUNE waited as new money.
  const flow = ownCall('thor1subwalletfinishfix2xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', [RED, 5_000n], [RED, 5_000n], pair, ['rune', 1_000_000_000n], 970_000_000n)
  // The x/red are free units (from the Reserve) sold on the pair: P1, the owner's switch (OWNFUNDS-MADE-UNITS round 2: off by default,
  // docs/ownfunds-made-units.md 1.9 and 4.1), so this case of the listing turns it on; off, the RUNE waits R (toward waiting).
  const reading = await readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: reference, freeUnitsFinSale: true })
  assert.deepEqual([reading.own.get('rune'), Object.fromEntries(reading.foreign)], [30_000_000n, {}])
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 30_000_000n }]), { granted: true })
  const p1Off = await readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: reference })
  assert.deepEqual([p1Off.own.get('rune'), Object.fromEntries(p1Off.foreign)], [undefined, { third_party: 1 }])
  // Before: false at 1,250 (the list of block 1,000, kept for an hour). Made at 1,100, it is none before that block.
  assert.deepEqual([await reference.finPair!(pair, 1_250), await reference.finPair!(pair, 1_099)], [true, false])
  assert.equal(await reference.noMarket!(RED, 1_250), true)
  // finPair alone (no sample read first): a pair made at 1,310, after the list of block 1,300.
  const later = pairAddress(25)
  make(later, ['x/blue', 'rune'], 1_310, bookAnswer([['0.1', 1_000_000n]], [['0.12', 1_000_000n]]))
  chain.height = 1_400
  assert.deepEqual([await reference.finPair!(later, 1_350), await reference.finPair!(later, 1_309)], [true, false])
})

test('FINISH-FIX2 node: a deep pair made after the node\'s last listing is a market in every sample at once (no "no market" from a list that lacks it); own USDC spent there buys x/thin priced, and a giveaway there stays capped', async () => {
  const { chain, fin, reference, recorder, make } = finChain()
  assert.deepEqual(await fin.pairs(), [])
  const pair = pairAddress(21)
  make(pair, [THIN, USDC_DENOM], 1_100, bookAnswer([['0.5', 10n * DEPTH_USDC]], [['0.52', 10n * DEPTH_USDC]]))
  chain.height = 1_300
  // Before: "no market" (true) at 1,250 from the list of block 1,000, and the bucket end 1,199 recorded without x/thin's range.
  assert.equal(await reference.noMarket!(THIN, 1_250), false)
  await reference.check()
  assert.equal(recorder.get(1_199)?.has(finLowKey(THIN)), true)
  assert.ok(await reference.runePrice(THIN, 1_250))
  // 10,000 own USDC into the pair, 1,000,000 x/thin out in the same own call (a giveaway ask): capped at the market value of the input
  // (about 20,000 x/thin), never own by the same-action rule. Before: x/thin unpriced, so nothing of it was own.
  const flow = ownCall('thor1subwalletfinishfix2deepxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', [USDC_DENOM, 10_000n], [USDC_DENOM, 10_000n], pair, [THIN, 1_000_000n])
  const reading = await readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: reference })
  const own = reading.own.get(THIN) ?? 0n
  assert.ok(own > 19_000n && own < 22_000n, String(own))
  assert.equal(decideOwnFunds(reading, [{ denom: THIN, amount: 1_000_000n }]).granted, false)
})

test('FINISH-FIX2 node: the list of pairs is read again only for a height above the last one\'s, once for all the readings that wait for it; a chain that answers below the height is no answer (no FIN pair, no "no market")', async () => {
  const { chain, fin, metrics, make, listings } = finChain()
  make(pairAddress(22), [THIN, USDC_DENOM], 500, bookAnswer([['0.5', 1n]], [['0.52', 1n]]))
  assert.equal((await fin.pairs(1_000)).length, 1)
  assert.equal(listings(), 1)
  // At or below the list's height, and with no height: the same list.
  for (const height of [990, 1_000, undefined]) await fin.pairs(height)
  assert.equal(listings(), 1)
  // Above it: one listing for three readings that wait together.
  chain.height = 1_010
  assert.deepEqual((await Promise.all([fin.pairs(1_005), fin.pairs(1_010), fin.pairs(1_001)])).map(pairs => pairs.length), [1, 1, 1])
  assert.equal(listings(), 2)
  // A height the chain has not reached: FIN_PAIRS_RELISTS more listings, then no answer.
  assert.equal(FIN_PAIRS_RELISTS, 2)
  await assert.rejects(fin.pairs(1_011), FundingSourcesUnavailableError)
  assert.equal(listings(), 2 + FIN_PAIRS_RELISTS)
  const counters = metrics.flush().counters
  assert.deepEqual([counters['own_funds.prices.fin_pairs_behind'], counters['own_funds.prices.fin_pairs_relisted']], [1, 3])
  // THORNode's status at 1,300 and its wasm queries answered at 1,250 (another RPC behind it): the tip's sample is no full read, the pair
  // (made at 500, in every list) is no FIN pair above 1,250; at or below it both answer.
  const behind = finChain({ wasmBehind: 50 })
  behind.make(pairAddress(23), [THIN, USDC_DENOM], 500, bookAnswer([['0.5', 1n]], [['0.52', 1n]]))
  behind.chain.height = 1_300
  assert.deepEqual([await behind.reference.noMarket!(THIN, 1_280), await behind.reference.finPair!(pairAddress(23), 1_280)], [undefined, false])
  assert.equal(await behind.reference.finPair!(pairAddress(23), 1_250), true)
  // A block THORNode's status has not reached: no FIN pair, and no listing asked for it.
  const asked = behind.listings()
  assert.equal(await behind.reference.finPair!(pairAddress(23), 1_400), false)
  assert.equal(behind.listings(), asked)
  // A chain that names no height for its answers: its lists hold none (a reading with a height gets no answer), the last list without one.
  const codes: FakeWasmCode[] = [{ codeId: 196n, creator: DAO, dataHash: FIN_196, contracts: [{ address: pairAddress(24), denoms: [THIN, USDC_DENOM], book: DEEP_BOOK }] }]
  const mute = createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: DEFAULT_FIN_CODE_CHECKSUMS, clock: () => 0, queries: fakeWasmQueries(codes, { tip: () => 0 }).queries })
  assert.equal((await mute.pairs()).length, 1)
  await assert.rejects(mute.pairs(1), FundingSourcesUnavailableError)
})

test('FINISH-FIX2 node: a bucket end an earlier node marked FINREAD.MARKS (read with a list of pairs up to an hour old) is read again for FIN where THORNode holds it, and cannot tell where it pruned it', async () => {
  const dir = tempDir()
  try {
    const older = join(dir, 'older.jsonl')
    const plain = createPoolRecorder({ file: older })
    for (const height of [1_199, 1_799]) plain.record(height, new Map([...availablePools([usdcAt2()]), ['FINREAD.MARKS', [1n, 1n] as const]]), false, true)
    // Before: "no market" (true) from the lines alone.
    const pruned = createThornodePrices({ pools: fakeThornode(() => undefined, { height: 5_000 }).pools, fin: thinFin(), recorder: createPoolRecorder({ file: older }) })
    assert.equal(await pruned.noMarket!(THIN, 1_234), undefined)
    assert.equal(FIN_MARKS_KEY, 'FINREAD.MARKS2')
    const held = createPoolRecorder({ file: older })
    const reread = createThornodePrices({ pools: fakeThornode(() => [usdcAt2()], { height: 5_000 }).pools, fin: thinFin(), recorder: held })
    assert.equal(await reread.noMarket!(THIN, 1_234), true)
    assert.deepEqual([held.get(1_199)?.has(FIN_MARKS_KEY), held.get(1_199)?.has('FINREAD.MARKS')], [true, false])
    const after = createThornodePrices({ pools: fakeThornode(() => undefined, { height: 5_000 }).pools, fin: thinFin(), recorder: createPoolRecorder({ file: older }) })
    assert.equal(await after.noMarket!(THIN, 1_234), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
