import assert = require('node:assert/strict')
import test = require('node:test')
import fs = require('node:fs')
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HopsConfigError, parseHopsConfig } from '../config'
import { parseExecuteMsg } from '../protocol/messages'
import { address } from '../testing/harness'
import { createFeedReader } from './feeds'
import { createOpeningsIndex, openingOf, OPENINGS_MAX_LIMIT } from './openings'
import { ChainTx, createChainScanner } from './scanner'
import { createMockVerifier } from './verifiers'

const proxy = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3'
const opening = (nk: string) => ({ a: '01'.repeat(32), g: '02'.repeat(32), v: '03'.repeat(32), rules: '04'.repeat(32), hd: '05'.repeat(32), rd: '06'.repeat(32), nk, hsalt: '08'.repeat(32) })
const note = (index: number) => ({ index, rho: '09'.repeat(32), denom: 'rune', amount: '100' })
const exitReveal = (nk: string, index = 3) => ({ exit_reveal: { to: 'home', address: address(7), opening: opening(nk), notes: [note(index)], ancestry: [] } })
const lineageAudit = (nk: string) => ({ lineage_audit: { opening: opening(nk), notes: [note(4)], ancestry: [] } })
const parsed = (variant: string, body: Record<string, unknown>) => ({ variant, body, canonical: { [variant]: body } })

test('openings (errata E-66 (12)): the nk of every message that publishes an owner opening, and of no other', () => {
  const nk = 'ab'.repeat(32)
  // the five kinds (the proxy binds opening.nk to opening.a: G-5)
  assert.deepEqual(openingOf(parseExecuteMsg(exitReveal(nk))), { nk: nk.toLowerCase(), kind: 'exit_reveal' })
  assert.deepEqual(openingOf(parseExecuteMsg(lineageAudit(nk))), { nk: nk.toLowerCase(), kind: 'lineage_audit' })
  assert.deepEqual(openingOf(parsed('queue_audit_release', { id: 1, opening: opening(nk), spent: [], change: note(1), ancestry: [] })), { nk: nk.toLowerCase(), kind: 'queue_audit_release' })
  const proof = { opening: opening(nk), notes: [note(5)], rescue: null }
  assert.deepEqual(openingOf(parsed('queue_redirect_home', { id: 1, home: address(1), salt: '0a'.repeat(32), proof })), { nk: nk.toLowerCase(), kind: 'queue_redirect_home' })
  assert.deepEqual(openingOf(parsed('veto', { nullifier: '0b'.repeat(32), action: { home: { home: address(1), hsalt: '08'.repeat(32), proof } }, expiry_height: 9, signature: '' })),
    { nk: nk.toLowerCase(), kind: 'veto_home' })
  // a redirect or veto home without a destination proof opens no owner opening; nor does anything else
  assert.equal(openingOf(parsed('queue_redirect_home', { id: 1, home: address(1), salt: '0a'.repeat(32) })), undefined)
  assert.equal(openingOf(parsed('veto', { nullifier: '0b'.repeat(32), action: { home: { home: address(1), hsalt: '08'.repeat(32) } }, expiry_height: 9, signature: '' })), undefined)
  assert.equal(openingOf(parsed('veto', { nullifier: '0b'.repeat(32), action: { cancel: {} }, expiry_height: 9, signature: '' })), undefined)
  assert.equal(openingOf(parsed('exit_lock', { nullifiers: ['0c'.repeat(32)], to: null })), undefined)
  assert.equal(openingOf(parsed('exit_reveal', { opening: { ...opening(nk), nk: 'zz' } })), undefined)
})

test('openings: the index keeps chain order, counts a message once, and is complete only from its start height through a height', () => {
  const index = createOpeningsIndex({ fromHeight: 10 })
  index.add({ nk: '11'.repeat(32), height: 30, kind: 'exit_reveal' }, 'T3:0')
  index.add({ nk: '22'.repeat(32), height: 12, kind: 'lineage_audit' }, 'T1:0')
  index.add({ nk: '22'.repeat(32), height: 12, kind: 'lineage_audit' }, 'T1:0')
  index.add({ nk: '33'.repeat(32), height: 12, kind: 'exit_reveal' }, 'T2:1')
  assert.deepEqual(index.page(undefined, 10, 100).records.map(r => [r.height, r.nk.slice(0, 2)]), [[12, '22'], [12, '33'], [30, '11']])
  assert.equal(index.completeAt(20), false, 'nothing read yet')
  index.scanned(20, 40)
  assert.equal(index.completeAt(30), false, 'a gap below: 10..19 not read')
  for (let h = 10; h < 20; h++) index.scanned(h, h)
  assert.deepEqual([index.completeAt(9), index.completeAt(10), index.completeAt(40), index.completeAt(41)], [false, true, true, false])
  assert.deepEqual(index.status(), { fromHeight: 10, records: 3, coveredTo: 40, store: 'memory' })
  // pages: positional cursors, records up to the pinned height only
  const first = index.page(undefined, 2, 100)
  assert.deepEqual([first.records.length, first.next], [2, '1'])
  const second = index.page(Number(first.next), 2, 100)
  assert.deepEqual([second.records.map(r => r.height), second.next], [[30], null])
  assert.deepEqual(index.page(undefined, 10, 29).records.map(r => r.height), [12, 12], 'the pinned height bounds the page')
  assert.equal(index.page(undefined, 2, 12).next, null, 'no next page past the pinned height')
})

test('openings: the scanner indexes accepted messages only and reads the history back to the start height; the feed is served only when complete', async () => {
  const at = (msg: Record<string, unknown>) => ({ sender: address(9), contract: proxy, msg })
  const blocks: Record<number, ChainTx[]> = {
    3: [{ hash: 'OLD', height: 3, code: 0, messages: [at(lineageAudit('aa'.repeat(32)))] }],
    11: [{ hash: 'X', height: 11, code: 0, messages: [at({ dao_alarm: { on: true } }), at(exitReveal('bb'.repeat(32)))] }],
    12: [{ hash: 'FAILED', height: 12, code: 5, messages: [at(exitReveal('cc'.repeat(32), 4))] }],
  }
  const index = createOpeningsIndex({ fromHeight: 2 })
  let latest = 12
  const scanner = createChainScanner({
    txs: { latestHeight: async () => latest, txs: async height => blocks[height] ?? [] }, contracts: () => ({ proxy, verifiers: [] }),
    independent: createMockVerifier('hops-localnet-1'), onDisagreement: () => undefined, startHeight: 10, maxBlocksPerTick: 4,
    onOpening: index.add, onScanned: height => index.scanned(height, height), backfillRanges: start => index.gaps(start - 1),
  })
  let now = 12
  const feeds = createFeedReader({ chain: { height: async () => now, queryAt: async () => ({}), balancesAt: async () => new Map() }, openings: index, cacheTtlMs: 0 })
  await scanner.tick()
  // 10..12 read, the backfill (2..9) only begun: the feed is not served yet
  assert.equal((await feeds.read('openings', {})).status, 404)
  assert.equal((await feeds.read('openings', {})).body.code, 'FEED_INCOMPLETE')
  await scanner.tick()
  await scanner.tick()
  assert.equal(index.completeAt(12), true)
  const page = await feeds.read('openings', { limit: '10' })
  assert.equal(page.status, 200)
  assert.deepEqual(page.body.records, [{ nk: 'aa'.repeat(32), height: 3, kind: 'lineage_audit' }, { nk: 'bb'.repeat(32), height: 11, kind: 'exit_reveal' }])
  // the queue watcher's backfill (a height already covered) reads nothing again
  scanner.backfillFrom(5)
  latest = 13
  now = 13
  assert.equal((await feeds.read('openings', {})).status, 404, 'height 13 not read yet')
  await scanner.tick()
  assert.equal((await feeds.read('openings', {})).status, 200)
  assert.deepEqual(index.status().records, 2)
  assert.deepEqual(scanner.status().backfill, undefined, 'nothing left to read back')
  // the feed's own rules: a bad cursor or an oversized page is 400; a node without the index answers 404
  assert.equal((await feeds.read('openings', { from: 'x' })).status, 400)
  assert.equal((await feeds.read('openings', { limit: String(OPENINGS_MAX_LIMIT + 1) })).status, 400)
  const plain = createFeedReader({ chain: { height: async () => now, queryAt: async () => ({}), balancesAt: async () => new Map() } })
  assert.equal((await plain.read('openings', {})).status, 404)
})

const scratch = (run: (dir: string) => Promise<void> | void) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-openings-'))
  try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const NK = (byte: number) => byte.toString(16).padStart(2, '0').repeat(32)

test('openings: the index survives a restart (an append log: records, then the ranges they belong to); a torn last line is ignored, a bad line ends the file, another proxy\'s file is moved aside', scratch(dir => {
  const file = join(dir, 'openings.jsonl')
  const first = createOpeningsIndex({ fromHeight: 10, file, proxy })
  assert.equal(first.status().store, 'new')
  first.add({ nk: NK(0x11), height: 12, kind: 'exit_reveal' }, 'T1:0')
  first.scanned(10, 12)
  first.flush()
  first.add({ nk: NK(0x22), height: 15, kind: 'veto_home' }, 'T2:0')
  first.scanned(13, 20)
  first.flush()
  // On disk: the header, then each flush's records before its range.
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines, [{ openings: 1, proxy, from_height: 10 }, { r: [NK(0x11), 12, 'exit_reveal', 'T1:0'] }, { c: [10, 12] },
    { r: [NK(0x22), 15, 'veto_home', 'T2:0'] }, { c: [13, 20] }])
  const second = createOpeningsIndex({ fromHeight: 10, file, proxy })
  assert.deepEqual(second.status(), { fromHeight: 10, records: 2, coveredTo: 20, store: 'kept' })
  assert.deepEqual(second.page(undefined, 10, 20).records.map(record => record.nk), [NK(0x11), NK(0x22)])
  assert.equal(second.completeAt(20), true)
  assert.deepEqual(second.gaps(30), [[21, 30]], 'only what came after the last flush is read again')
  // A record seen again (a rescan of an overlapping range) counts once.
  second.add({ nk: NK(0x22), height: 15, kind: 'veto_home' }, 'T2:0')
  assert.equal(second.status().records, 2)
  // A crash in the middle of a write: the torn last line is ignored (its range is read again).
  appendFileSync(file, JSON.stringify({ r: [NK(0x33), 22, 'lineage_audit', 'T3:0'] }) + '\n{"c":[21,')
  const torn = createOpeningsIndex({ fromHeight: 10, file, proxy })
  assert.deepEqual([torn.status().records, torn.status().coveredTo, torn.gaps(25)], [3, 20, [[21, 25]]])
  torn.flush()
  assert.equal(readFileSync(file, 'utf8').includes('{"c":[21,'), false, 'the next flush writes the log whole')
  // A line that does not read in the middle ends the file there: nothing after it is trusted.
  const good = readFileSync(file, 'utf8').trim().split('\n')
  writeFileSync(file, [good[0], good[1], 'garbage', ...good.slice(2)].join('\n') + '\n')
  const cut = createOpeningsIndex({ fromHeight: 10, file, proxy })
  assert.deepEqual([cut.status().records, cut.status().coveredTo], [1, undefined])
  assert.equal(cut.completeAt(12), false)
  // The file of another proxy (or start height) is moved aside, and the index starts over.
  const other = createOpeningsIndex({ fromHeight: 10, file, proxy: address(3) })
  assert.deepEqual([other.status().store, other.status().records], ['retired', 0])
  assert.ok(readdirSync(dir).some(name => name.startsWith('openings.jsonl.retired-')))
  other.flush()
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8').split('\n')[0]), { openings: 1, proxy: address(3), from_height: 10 })
  // A log of many range lines is written whole again (compacted): one line per merged range.
  const compacting = createOpeningsIndex({ fromHeight: 10, file: join(dir, 'compact.jsonl'), proxy, compactAfterLines: 3 })
  for (let height = 10; height < 20; height++) {
    compacting.scanned(height, height)
    compacting.flush()
  }
  assert.ok(readFileSync(join(dir, 'compact.jsonl'), 'utf8').trim().split('\n').length <= 1 + 1 + 3, 'compacted')
  assert.deepEqual(createOpeningsIndex({ fromHeight: 10, file: join(dir, 'compact.jsonl'), proxy }).status().coveredTo, 19)
}))

test('openings: after a restart the scanner reads back only what the kept index lacks; a height below the RPC\'s history is never counted, so that feed stays 404', scratch(async dir => {
  const file = join(dir, 'openings.jsonl')
  const at = (msg: Record<string, unknown>) => ({ sender: address(9), contract: proxy, msg })
  const blocks: Record<number, ChainTx[]> = {
    4: [{ hash: 'A', height: 4, code: 0, messages: [at(lineageAudit(NK(0xaa)))] }],
    16: [{ hash: 'B', height: 16, code: 0, messages: [at(exitReveal(NK(0xbb)))] }],
  }
  const read: number[] = []
  const source = (latest: () => number, earliest?: number) => ({
    latestHeight: async () => latest(), txs: async (height: number) => { read.push(height); return blocks[height] ?? [] },
    ...(earliest !== undefined ? { earliestHeight: async () => earliest } : {}),
  })
  const run = (index: ReturnType<typeof createOpeningsIndex>, latest: () => number, earliest?: number) => createChainScanner({
    txs: source(latest, earliest), contracts: () => ({ proxy, verifiers: [] }), independent: createMockVerifier('hops-localnet-1'), onDisagreement: () => undefined,
    maxBlocksPerTick: 100, onOpening: index.add, onScanned: height => index.scanned(height, height), backfillRanges: start => index.gaps(start - 1),
    afterTick: () => index.flush(),
  })
  // First run: the whole history 2..10 (the first forward height is 10).
  const before = createOpeningsIndex({ fromHeight: 2, file, proxy })
  await run(before, () => 10).tick()
  assert.equal(before.completeAt(10), true)
  // The node is down from 11 to 19; at its restart it reads 20 forward and only 11..19 back, never 2..10 again.
  read.length = 0
  const after = createOpeningsIndex({ fromHeight: 2, file, proxy })
  assert.deepEqual(after.gaps(19), [[11, 19]])
  await run(after, () => 20).tick()
  assert.deepEqual(read.sort((x, y) => x - y), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
  assert.equal(after.completeAt(20), true)
  assert.deepEqual(after.page(undefined, 10, 20).records.map(record => [record.height, record.kind]), [[4, 'lineage_audit'], [16, 'exit_reveal']])
  // A node whose RPC history starts after the proxy's instantiation (a state sync): what it reads below that proves nothing.
  const lines: string[] = []
  const short = createOpeningsIndex({ fromHeight: 2, file: join(dir, 'short.jsonl'), proxy })
  const scanner = createChainScanner({
    txs: source(() => 20, 8), contracts: () => ({ proxy, verifiers: [] }), independent: createMockVerifier('hops-localnet-1'), onDisagreement: () => undefined,
    maxBlocksPerTick: 100, onOpening: short.add, onScanned: height => short.scanned(height, height), backfillRanges: start => short.gaps(start - 1),
    afterTick: () => short.flush(), log: line => lines.push(line),
  })
  await scanner.tick()
  assert.equal(short.completeAt(20), false)
  assert.deepEqual(short.gaps(20), [[2, 7]])
  assert.deepEqual([scanner.status().historyFrom, scanner.status().belowHistory], [8, 6])
  assert.equal(lines.filter(line => line.includes('where the RPC\'s history starts')).length, 1)
  const feeds = createFeedReader({ chain: { height: async () => 20, queryAt: async () => ({}), balancesAt: async () => new Map() }, openings: short, cacheTtlMs: 0 })
  assert.deepEqual([(await feeds.read('openings', {})).status, (await feeds.read('openings', {})).body.code], [404, 'FEED_INCOMPLETE'])
  assert.equal(existsSync(join(dir, 'short.jsonl')), true)
}))

test('openings: HOPS_OPENINGS_FROM_HEIGHT is a positive height and needs the watch role', () => {
  const base = {
    REDACTED_CHAIN_ID: 'hops-localnet-1', REDACTED_RPC: 'http://127.0.0.1:26657', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true', REDACTED_PROXY: proxy,
    HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k', HOPS_ATTEST_KEY_FILE: '/run/credentials/redacted-node.service/hops-attest.key', HOPS_INDEPENDENT_VERIFIER: 'mock',
  }
  assert.equal(parseHopsConfig(base).openingsFromHeight, undefined)
  assert.equal(parseHopsConfig({ ...base, HOPS_OPENINGS_FROM_HEIGHT: '1234' }).openingsFromHeight, 1234)
  const refused = (env: Record<string, string>, pattern: RegExp) => assert.throws(() => parseHopsConfig({ ...base, ...env }), (error: unknown) => error instanceof HopsConfigError && pattern.test(error.message))
  refused({ HOPS_OPENINGS_FROM_HEIGHT: '0' }, /HOPS_OPENINGS_FROM_HEIGHT/)
  refused({ HOPS_OPENINGS_FROM_HEIGHT: '-5' }, /HOPS_OPENINGS_FROM_HEIGHT/)
  refused({ HOPS_OPENINGS_FROM_HEIGHT: '100', HOPS_ROLES: 'relay,attest' }, /watch role/)
})

test('openings (review node-7): a short write loses no record: the index reads back whole', t => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-openings-'))
  try {
    const file = join(dir, 'openings.jsonl')
    const original = fs.writeSync
    t.mock.method(fs, 'writeSync', ((fd: number, data: string | Uint8Array, offset?: number, length?: number) => {
      if (typeof data === 'string') return (original as (fd: number, text: string) => number)(fd, data.slice(0, 20))
      return (original as (fd: number, bytes: Uint8Array, offset: number, length: number) => number)(fd, data, offset ?? 0, Math.min(20, length ?? data.byteLength - (offset ?? 0)))
    }) as typeof fs.writeSync)
    const index = createOpeningsIndex({ fromHeight: 1, file })
    for (const [height, id] of [[1, 'T1:0'], [2, 'T2:0'], [3, 'T3:0']] as Array<[number, string]>) index.add({ nk: '11'.repeat(32), height, kind: 'exit_reveal' }, id)
    index.scanned(1, 3)
    index.flush()
    t.mock.restoreAll()
    const again = createOpeningsIndex({ fromHeight: 1, file })
    assert.equal(again.page(undefined, 3, 100).records.length, 3)
    assert.equal(again.completeAt(3), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
