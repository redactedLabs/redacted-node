import assert = require('node:assert/strict')
import test = require('node:test')
import fs = require('node:fs')
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelayMetrics } from '../../v2/metrics'
import { chainIsCurrent, createHoldQueue, DEFAULT_HOLD_MAX_ENTRIES, HOLD_OUTCOME_TTL_MS, HOLD_STATUS_KEY_FILE, DEFAULT_HOLD_PER_CLIENT, DEFAULT_MAX_HOLD_BLOCKS, HOLD_CHAIN_CURRENT_MS, HOLD_LATE_SEND_BLOCKS, HoldFullError, HoldPersistence, HOLD_MAX_ATTEMPTS, HOLD_RETRY_BLOCKS, NothingSentError } from './holds'

// Errata E-75 (release B): holds of up to 3,600 blocks (about 6 h) that survive a restart of the node, within limits.

const scratch = () => mkdtempSync(join(tmpdir(), 'hops-holds-'))
const persistIn = (dir: string, scope = 'hops-localnet-1/thor1proxy'): HoldPersistence<string> =>
  ({ dir, scope, encode: payload => ({ text: payload }), decode: stored => (stored && typeof (stored as { text?: unknown }).text === 'string' ? (stored as { text: string }).text : undefined) })

test('E-75: the default hold is the proxy\'s MAX_EXPIRY_DELTA, 3,600 blocks; a hold of more than 600 blocks keeps its whole window', async () => {
  assert.equal(DEFAULT_MAX_HOLD_BLOCKS, 3_600)
  let height = 1_000
  const sent: string[] = []
  const queue = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, pick: (_low, high) => high })
  // A message expiring 3,600 blocks ahead: the window is [now, expiry - 10].
  assert.deepEqual(queue.add('a', 1_000, DEFAULT_MAX_HOLD_BLOCKS, 4_600), { submitAfter: 1_000, submitBefore: 4_590 })
  height = 1_601
  assert.equal(await queue.tick(), 0, 'not sent after 600 blocks: the drawn height is later')
  height = 4_590
  assert.equal(await queue.tick(), 1)
  assert.deepEqual(sent, ['a'])
})

test('E-75: held messages survive a restart: one file each (0600) before `held` is answered; read back with a new height inside the window; a closed window, a foreign deployment and a broken file are dropped', async () => {
  const dir = scratch()
  try {
    let height = 100
    const sent: string[] = []
    const first = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist: persistIn(dir), pick: (_low, high) => high })
    first.add('long', 100, 3_000, 3_700)
    first.add('short', 100, 50, 3_700)
    const files = readdirSync(dir).filter(name => name.endsWith('.json'))
    assert.equal(files.length, 2)
    for (const name of files) {
      assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
      const stored = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      assert.deepEqual(Object.keys(stored).sort(), ['payload', 'scope', 'submit_before', 'v'], 'no drawn height, nothing about the client')
    }
    assert.equal(first.size(), 2)
    assert.ok(first.bytes() > 0)
    first.stop()
    // Not persisted: another deployment's hold, a broken file, a leftover temporary file.
    writeFileSync(join(dir, `${'a'.repeat(32)}.json`), JSON.stringify({ v: 1, scope: 'other-chain/thor1other', submit_before: 3_000, payload: { text: 'foreign' } }))
    writeFileSync(join(dir, `${'b'.repeat(32)}.json`), '{"v":1,')
    writeFileSync(join(dir, `${'c'.repeat(32)}.json.tmp`), 'partial')
    // The node was down from 100 to 2,000: "short" (window to 150) closed meanwhile; "long" (window to 3,100) is still open.
    height = 2_000
    const picks: Array<[number, number]> = []
    const second = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist: persistIn(dir),
      pick: (low, high) => { picks.push([low, high]); return low + 500 } })
    assert.equal(await second.restore(), 1)
    assert.deepEqual(picks, [[2_000, 3_100]], 'a new height, uniform in [now, submit_before]')
    assert.equal(second.size(), 1)
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.json')).length, 1, 'the closed, foreign and broken holds are removed')
    assert.ok(!existsSync(join(dir, `${'c'.repeat(32)}.json.tmp`)))
    assert.equal(await second.tick(), 0)
    height = 2_500
    assert.equal(await second.tick(), 1)
    assert.deepEqual(sent, ['long'])
    assert.equal(readdirSync(dir).length, 0, 'the file goes once the message was sent')
    assert.equal(second.bytes(), 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('E-75: limits: entries, bytes and the disk guard refuse a new hold (HoldFullError); nothing is written then', async () => {
  const dir = scratch()
  try {
    let diskLow = false
    const queue = createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, persist: persistIn(dir), maxEntries: 2, maxBytes: 1_000_000, diskLow: () => diskLow })
    queue.add('one', 0, 100, 1_000)
    queue.add('two', 0, 100, 1_000)
    assert.throws(() => queue.add('three', 0, 100, 1_000), (error: unknown) => error instanceof HoldFullError && error.reason === 'entries')
    const small = createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, persist: persistIn(join(dir, 'small')), maxBytes: 150, diskLow: () => diskLow })
    small.add('x', 0, 100, 1_000)
    assert.throws(() => small.add('y'.repeat(100), 0, 100, 1_000), (error: unknown) => error instanceof HoldFullError && error.reason === 'bytes')
    diskLow = true
    assert.throws(() => small.add('z', 0, 100, 1_000), (error: unknown) => error instanceof HoldFullError && error.reason === 'disk')
    assert.equal(readdirSync(join(dir, 'small')).length, 1)
    // Memory only: the payload's size counts against maxBytes the same way.
    const memory = createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, maxBytes: 10, sizeOf: payload => payload.length })
    memory.add('12345', 0, 100, 1_000)
    assert.throws(() => memory.add('123456', 0, 100, 1_000), (error: unknown) => error instanceof HoldFullError && error.reason === 'bytes')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('E-75: a send without an answer from the chain is tried again inside the window (a few times); a refusal by the chain is final', async () => {
  const dir = scratch()
  try {
    let height = 0
    let failures = 2
    const attempts: string[] = []
    class Refused extends Error {}
    const queue = createHoldQueue<string>({
      height: async () => height, persist: persistIn(dir), pick: low => low, retryable: error => !(error instanceof Refused),
      submit: async payload => {
        attempts.push(payload)
        if (payload === 'refused') throw new Refused('chain refused')
        if (failures-- > 0) throw new Error('no answer')
      },
    })
    queue.add('flaky', 0, 1_000, 2_000)
    queue.add('refused', 0, 1_000, 2_000)
    assert.equal(await queue.tick(), 0)
    assert.equal(queue.size(), 1, 'the refused one is gone, the flaky one waits')
    height = HOLD_RETRY_BLOCKS - 1
    assert.equal(await queue.tick(), 0)
    height = HOLD_RETRY_BLOCKS
    assert.equal(await queue.tick(), 0)
    height = 2 * HOLD_RETRY_BLOCKS
    assert.equal(await queue.tick(), 1)
    assert.deepEqual(attempts, ['flaky', 'refused', 'flaky', 'flaky'])
    assert.equal(readdirSync(dir).length, 0)
    // Never more than HOLD_MAX_ATTEMPTS.
    let tries = 0
    const stubborn = createHoldQueue<string>({ height: async () => height, pick: low => low, retryable: () => true, submit: async () => { tries++; throw new Error('no answer') } })
    stubborn.add('s', height, 1_000, height + 2_000)
    for (let step = 0; step < 20; step++, height += HOLD_RETRY_BLOCKS) await stubborn.tick()
    assert.equal(tries, HOLD_MAX_ATTEMPTS)
    assert.equal(stubborn.size(), 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-1: a message held already is the same file and the same slot; the answer tells so and never names the height it arrived at', async () => {
  const dir = scratch()
  try {
    let height = 100
    const queue = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir), maxEntries: 2 })
    const first = queue.add('same', 100, 1_000, 3_700)!
    assert.deepEqual(first, { submitAfter: 100, submitBefore: 1_100 })
    height = 150
    assert.deepEqual(queue.add('same', 150, 3_000, 3_700), { submitAfter: 150, submitBefore: 1_100, duplicate: true }, 'the window it has, from now')
    assert.equal(queue.size(), 1)
    assert.equal(readdirSync(dir).length, 1)
    queue.add('other', 150, 1_000, 3_700)
    // At the limit a copy of what is held still answers; something new does not.
    assert.deepEqual(queue.add('same', 150, 1_000, 3_700), { submitAfter: 150, submitBefore: 1_100, duplicate: true })
    assert.throws(() => queue.add('third', 150, 1_000, 3_700), (error: unknown) => error instanceof HoldFullError && error.reason === 'entries')
    // Across a restart too: the file's name is the message's digest.
    const second = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir) })
    await second.restore()
    assert.deepEqual(second.add('same', 150, 1_000, 3_700)?.duplicate, true)
    assert.equal(second.size(), 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-1: a client has a quota of live holds (64 by default, four times that for an IPv6 /48), kept in memory only; a slot comes back when the hold leaves', async () => {
  assert.equal(DEFAULT_HOLD_PER_CLIENT, 64)
  const dir = scratch()
  try {
    let height = 0
    const queue = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir), perClient: 2, pick: low => low + 5 })
    const add = (text: string, client: string) => queue.add(text, height, 1_000, 2_000, { client })
    add('a1', '10.0.0.1')
    add('a2', '10.0.0.1')
    assert.throws(() => add('a3', '10.0.0.1'), (error: unknown) => error instanceof HoldFullError && error.reason === 'client')
    add('b1', '10.0.0.2')
    // The /64s of one /48: two each, eight together.
    for (let net = 0; net < 8; net += 2) {
      add(`c${net}`, `2001:db8:1:${net + 1}::1`)
      add(`d${net}`, `2001:db8:1:${net + 1}::2`)
    }
    assert.throws(() => add('e', '2001:db8:1:ff::1'), (error: unknown) => error instanceof HoldFullError && error.reason === 'client')
    add('other-48', '2001:db8:2:1::1')
    for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, name), 'utf8'), /10\.0\.0|2001:db8/, 'no client in a file')
    // A refused or held copy costs nothing more; the slot comes back when the hold leaves.
    assert.equal(add('a1', '10.0.0.1')?.duplicate, true)
    height = 5
    await queue.tick()
    assert.equal(queue.size(), 0)
    add('a3', '10.0.0.1')
    add('a4', '10.0.0.1')
    assert.throws(() => add('a5', '10.0.0.1'), (error: unknown) => error instanceof HoldFullError && error.reason === 'client')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-1: messages without a verified proof take at most half of the store (entries and bytes), so a flood of signed calls leaves room for proved holds', () => {
  const entries = createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, maxEntries: 4 })
  entries.add('p1', 0, 100, 1_000, { proven: false })
  entries.add('p2', 0, 100, 1_000, { proven: false })
  assert.throws(() => entries.add('p3', 0, 100, 1_000, { proven: false }), (error: unknown) => error instanceof HoldFullError && error.reason === 'unproven')
  entries.add('z1', 0, 100, 1_000, { proven: true })
  entries.add('z2', 0, 100, 1_000, { proven: true })
  assert.throws(() => entries.add('z3', 0, 100, 1_000, { proven: true }), (error: unknown) => error instanceof HoldFullError && error.reason === 'entries')
  const bytes = createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, maxBytes: 100, sizeOf: payload => payload.length })
  bytes.add('x'.repeat(50), 0, 100, 1_000, { proven: false })
  assert.throws(() => bytes.add('y', 0, 100, 1_000, { proven: false }), (error: unknown) => error instanceof HoldFullError && error.reason === 'unproven')
  bytes.add('y'.repeat(50), 0, 100, 1_000, { proven: true })
})

test('review node-4: what a hold was granted comes back once when it leaves unsent, for any reason, and never when it was sent', async () => {
  const dir = scratch()
  try {
    let height = 0
    const drops: string[] = []
    class Refused extends Error {}
    const queue = createHoldQueue<string>({
      height: async () => height, persist: persistIn(dir), pick: (_low, high) => high, retryable: error => !(error instanceof Refused),
      submit: async payload => {
        if (payload === 'refused') throw new Refused('chain refused')
        if (payload === 'stubborn') throw new Error('no answer')
        if (payload === 'dropped') return 'dropped'
      },
    })
    const add = (payload: string, maxBlocks: number) => queue.add(payload, height, maxBlocks, undefined, { onDrop: () => drops.push(payload) })
    add('sent', 10)
    add('refused', 10)
    add('dropped', 10)
    add('stubborn', 10)
    add('unreadable', 20)
    add('expired', 30)
    height = 10
    await queue.tick()
    assert.deepEqual(drops.sort(), ['dropped', 'refused'].sort(), 'not the sent one; stubborn: its next try goes at the late limit')
    height = 15
    await queue.tick()
    assert.deepEqual(drops.sort(), ['dropped', 'refused', 'stubborn'].sort(), 'a failure at the late limit is the last')
    // A file that no longer reads: it leaves, with its grant.
    const name = readdirSync(dir).find(file => JSON.parse(readFileSync(join(dir, file), 'utf8')).payload.text === 'unreadable')!
    writeFileSync(join(dir, name), '{"v":1,')
    height = 20
    await queue.tick()
    assert.ok(drops.includes('unreadable'))
    // A window that passed unseen (no tick ran).
    height = 36
    await queue.tick()
    assert.ok(drops.includes('expired'))
    assert.equal(drops.length, 5)
    assert.equal(queue.size(), 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-5: while the chain reader is behind nothing is restored or sent: a restart redraws from the true height, and a window that closed meanwhile is dropped, never sent', async () => {
  const dir = scratch()
  try {
    let height = 100_000
    const sent: string[] = []
    const first = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist: persistIn(dir), pick: (_low, high) => high })
    first.add('long', height, 3_000, undefined)
    first.add('short', height, 500, undefined)
    first.stop()
    // Back up after 1,200 blocks of downtime; the local THORNode still answers the old height, catching up.
    let current = false
    const picks: Array<[number, number]> = []
    const second = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist: persistIn(dir), current: async () => current,
      pick: (low, high) => { picks.push([low, high]); return high } })
    await assert.rejects(second.restore(), /behind/)
    assert.equal(await second.tick(), 0)
    assert.deepEqual([second.size(), picks.length], [0, 0], 'nothing read back, nothing drawn')
    assert.equal(readdirSync(dir).length, 2, 'both still on disk')
    height = 101_200
    current = true
    assert.equal(await second.tick(), 0)
    assert.deepEqual(picks, [[101_200, 103_000]], 'drawn from the true height; the closed one is gone')
    assert.deepEqual(sent, [])
    assert.equal(readdirSync(dir).length, 1)
    // Behind again while it runs: nothing due goes out until the reader is current.
    height = 103_000
    current = false
    assert.equal(await second.tick(), 0)
    current = true
    assert.equal(await second.tick(), 1)
    assert.deepEqual(sent, ['long'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-5: the chain reader is current when it is not catching up and its latest block is recent', () => {
  const now = 1_000_000_000
  assert.equal(chainIsCurrent({ catchingUp: false, latestBlockTimeMs: now - 6_000 }, now), true)
  assert.equal(chainIsCurrent({ catchingUp: true, latestBlockTimeMs: now - 6_000 }, now), false)
  assert.equal(chainIsCurrent({ catchingUp: false, latestBlockTimeMs: now - HOLD_CHAIN_CURRENT_MS }, now), true)
  assert.equal(chainIsCurrent({ catchingUp: false, latestBlockTimeMs: now - HOLD_CHAIN_CURRENT_MS - 1 }, now), false)
})

test('review node-5: heights that passed while the chain could not be read are drawn again, not sent in one burst (the rule of a restart)', async () => {
  let height = 1_000
  let time = 0
  let answering = true
  const sent: string[] = []
  let draw = 0
  const queue = createHoldQueue<string>({ height: async () => { if (!answering) throw new Error('no answer'); return height }, submit: async payload => { sent.push(payload) }, redrawGapMs: 120_000, clock: () => time,
    pick: (low, high) => (draw++ < 3 ? low + 50 : high) })
  queue.add('a', height, 2_000, undefined)
  queue.add('b', height, 2_000, undefined)
  queue.add('c', height, 2_000, undefined)
  assert.equal(await queue.tick(), 0)
  // A long outage of THORNode alone: the node runs, no look at the chain succeeds, the three heights pass unseen.
  answering = false
  height = 1_300
  time = 150_000
  await assert.rejects(queue.tick(), /no answer/)
  answering = true
  assert.equal(await queue.tick(), 0, 'redrawn in [now, submit_before]')
  assert.equal(queue.size(), 3)
  height = 2_990
  time += 3_000
  assert.equal(await queue.tick(), 0)
  height = 3_000
  time += 3_000
  assert.equal(await queue.tick(), 3)
  // Looks a few seconds apart draw nothing again, however fast the blocks go (a local chain).
  draw = 2
  queue.add('d', height, 2_000, undefined)
  height = 3_049
  time += 3_000
  assert.equal(await queue.tick(), 0)
  height = 3_050
  time += 3_000
  assert.equal(await queue.tick(), 1, 'its first height')
})

test('review node-6: the height is read before each send (one send a block): a message that waited behind others may go up to 5 blocks past its window, still 5 before its expiry, and later it is dropped', async () => {
  assert.equal(HOLD_LATE_SEND_BLOCKS, 5)
  let height = 1_000
  const sent: Array<[string, number]> = []
  const metrics = createRelayMetrics()
  const queue = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push([payload, height]); height++ }, pick: low => low, metrics })
  for (let index = 0; index < 10; index++) queue.add(`m${index}`, 1_000, 3, 1_013)
  assert.equal(await queue.tick(), 9)
  assert.deepEqual(sent.map(([, at]) => at), [1_000, 1_001, 1_002, 1_003, 1_004, 1_005, 1_006, 1_007, 1_008])
  assert.equal(queue.size(), 0)
  assert.equal(metrics.flush().counters['hops.holds.expired'], 1, 'm9 would go at 1,009: gone')
})

test('review node-6: of the messages due, the one whose window ends first goes first; one that comes due during a long tick goes in the same tick', async () => {
  let height = 1_000
  const sent: string[] = []
  const queue = createHoldQueue<string>({
    height: async () => height, pick: low => low,
    submit: async payload => {
      sent.push(payload)
      height++
      if (payload === 'urgent') queue.add('new', height, 1, undefined)
    },
  })
  queue.add('relaxed', 1_000, 3_000, undefined)
  queue.add('urgent', 1_000, 5, undefined)
  queue.add('middle', 1_000, 100, undefined)
  assert.equal(await queue.tick(), 4)
  assert.deepEqual(sent, ['urgent', 'new', 'middle', 'relaxed'])
})

test('review node-6: the default of held messages is what one signer sends: a hold is on disk about 1,800 blocks on average, and it sends one a block', () => {
  assert.equal(DEFAULT_HOLD_MAX_ENTRIES, 1_800)
})

/** A disk that takes only part of each write, as a nearly full one can: `write(2)` returns less than it was given. */
const shortWrites = (t: test.TestContext, atMost: number) => {
  const original = fs.writeSync
  t.mock.method(fs, 'writeSync', ((fd: number, data: string | Uint8Array, offset?: number, length?: number) => {
    if (typeof data === 'string') return (original as (fd: number, text: string) => number)(fd, data.slice(0, atMost))
    return (original as (fd: number, bytes: Uint8Array, offset: number, length: number) => number)(fd, data, offset ?? 0, Math.min(atMost, length ?? data.byteLength - (offset ?? 0)))
  }) as typeof fs.writeSync)
}

test('review node-7: a short write does not lose a hold after `held`: the whole message is on disk', async t => {
  const dir = scratch()
  try {
    shortWrites(t, 100)
    const sent: string[] = []
    const queue = createHoldQueue<string>({ height: async () => 0, submit: async payload => { sent.push(payload) }, persist: persistIn(dir), pick: low => low })
    const text = 'x'.repeat(5_000)
    assert.ok(queue.add(text, 0, 100, 1_000))
    const [name] = readdirSync(dir)
    assert.equal(JSON.parse(readFileSync(join(dir, name), 'utf8')).payload.text, text, 'the whole message')
    assert.equal(await queue.tick(), 1)
    assert.deepEqual(sent, [text])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-7: a write that fails leaves nothing behind and takes nothing: no file, no temporary file, no count, no quota', async t => {
  const dir = scratch()
  try {
    const original = fs.fsyncSync
    let failing = true
    t.mock.method(fs, 'fsyncSync', ((fd: number) => {
      if (failing) throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
      original(fd)
    }) as typeof fs.fsyncSync)
    const queue = createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, persist: persistIn(dir), perClient: 1 })
    assert.throws(() => queue.add('lost', 0, 100, 1_000, { client: '10.0.0.1' }), /no space/)
    assert.deepEqual(readdirSync(dir), [], 'not even the temporary file')
    assert.deepEqual([queue.size(), queue.bytes()], [0, 0])
    failing = false
    assert.ok(queue.add('kept', 0, 100, 1_000, { client: '10.0.0.1' }), 'the failed one took no place in the quota')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-7: the file is synced, renamed, and then its directory synced: `held` survives a power loss', t => {
  const dir = scratch()
  try {
    const steps: string[] = []
    const fsync = fs.fsyncSync
    const rename = fs.renameSync
    t.mock.method(fs, 'fsyncSync', ((fd: number) => {
      steps.push(fs.fstatSync(fd).isDirectory() ? 'sync directory' : 'sync file')
      fsync(fd)
    }) as typeof fs.fsyncSync)
    t.mock.method(fs, 'renameSync', ((from: string, to: string) => {
      steps.push('rename')
      rename(from, to)
    }) as typeof fs.renameSync)
    createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, persist: persistIn(dir) }).add('kept', 0, 100, 1_000)
    assert.deepEqual(steps, ['sync file', 'rename', 'sync directory'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-8: restoring yields to the event loop every few files and decodes nothing (a message is decoded when it is sent; one that does not decode leaves then)', async () => {
  const dir = scratch()
  try {
    for (let index = 0; index < 320; index++) {
      writeFileSync(join(dir, `${index.toString(16).padStart(32, '0')}.json`), JSON.stringify({ v: 1, scope: 'hops-localnet-1/thor1proxy', submit_before: 2_000, payload: index === 0 ? { nothing: true } : { text: `m${index}` } }))
    }
    let decoded = 0
    const persist = persistIn(dir)
    const metrics = createRelayMetrics()
    const sent: string[] = []
    const queue = createHoldQueue<string>({ height: async () => 100, submit: async payload => { sent.push(payload) }, pick: low => low, metrics,
      persist: { ...persist, decode: stored => { decoded++; return persist.decode(stored) } } })
    let turns = 0
    let waiting = true
    const turn = () => { turns++; if (waiting) setImmediate(turn) }
    setImmediate(turn)
    let restored: number
    try {
      restored = await queue.restore()
    } finally {
      waiting = false
    }
    assert.equal(restored, 320)
    assert.equal(decoded, 0, 'no decode while restoring')
    assert.ok(turns >= 15, `the event loop turned ${turns} times`)
    assert.equal(await queue.tick(), 319)
    assert.equal(sent.length, 319)
    assert.equal(metrics.flush().counters['hops.holds.unreadable'], 1)
    assert.equal(readdirSync(dir).length, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review node-9: a held file does not carry its arrival in its modification time (for file-level copies: a backup, tar, rsync; a disk image needs the disk encrypted)', () => {
  const dir = scratch()
  try {
    createHoldQueue<string>({ height: async () => 0, submit: async () => undefined, persist: persistIn(dir) }).add('kept', 0, 100, 1_000)
    const [name] = readdirSync(dir)
    assert.equal(statSync(join(dir, name)).mtimeMs, 0)
    assert.equal(statSync(join(dir, name)).atimeMs, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('review proxy-3: a height past the last safe one is drawn again before it, when the risk arises after the hold was accepted; past that height nothing moves', async () => {
  let height = 1_000
  let last: number | undefined
  const sent: Array<[string, number]> = []
  const picks: Array<[number, number]> = []
  const queue = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push([payload, height]) }, lastSendHeight: async () => last,
    pick: (low, high) => { picks.push([low, high]); return high } })
  queue.add('crosses', 1_000, 3_000, undefined)
  queue.add('before', 1_000, 400, undefined)
  assert.equal(await queue.tick(), 0)
  assert.equal(picks.length, 2)
  last = 1_500
  height = 1_010
  assert.equal(await queue.tick(), 0)
  assert.deepEqual(picks.slice(2), [[1_010, 1_500]], 'only the one that crosses')
  height = 1_400
  assert.equal(await queue.tick(), 1)
  height = 1_500
  assert.equal(await queue.tick(), 1)
  assert.deepEqual(sent, [['before', 1_400], ['crosses', 1_500]])
  // Past the last safe height nothing is sent early (it can be a limit that just passed): only its own height decides.
  queue.add('late', 1_500, 1_000, undefined)
  height = 1_501
  assert.equal(await queue.tick(), 0)
  assert.equal(queue.size(), 1)
})

test('recheck of release B: a send without an answer in the last 10 blocks of a window is tried again up to the late limit, not dropped at once; at the limit it ends', async () => {
  let height = 100
  let failing = true
  let tries = 0
  const sent: string[] = []
  const queue = createHoldQueue<string>({ height: async () => height, retryable: () => true, pick: (_low, high) => high - 5,
    submit: async payload => { tries++; if (failing) throw new Error('no answer'); sent.push(payload) } })
  assert.deepEqual(queue.add('message', 100, 1_000, 2_000), { submitAfter: 100, submitBefore: 1_100 })
  height = 1_095
  assert.equal(await queue.tick(), 0)
  assert.equal(queue.size(), 1, 'kept: the late limit is still 10 blocks off')
  height = 1_104
  assert.equal(await queue.tick(), 0)
  assert.equal(tries, 1, 'at the late limit, not before')
  failing = false
  height = 1_100 + HOLD_LATE_SEND_BLOCKS
  assert.equal(await queue.tick(), 1)
  assert.deepEqual(sent, ['message'])
  // A try at the limit itself is the last.
  failing = true
  tries = 0
  assert.deepEqual(queue.add('last', height, 1_000, undefined), { submitAfter: height, submitBefore: height + 1_000 })
  height += 1_000 - 5 + HOLD_LATE_SEND_BLOCKS + 5
  assert.equal(await queue.tick(), 0)
  assert.deepEqual([tries, queue.size()], [1, 0], 'nothing after the late limit')
})

test('recheck of release B: at a churn\'s limit one failure takes one try: it is not drawn back into the same block, and the next goes in the next block; below the limit it goes at the limit', async () => {
  let height = 1_000
  let calls = 0
  let failing = true
  const metrics = createRelayMetrics()
  const queue = createHoldQueue<string>({ height: async () => height, lastSendHeight: async () => 1_000, retryable: () => true, pick: low => low, metrics,
    submit: async () => { calls++; if (failing) throw new Error('no answer') } })
  assert.ok(queue.add('message', 900, 3_000, 5_000))
  assert.equal(await queue.tick(), 0)
  assert.deepEqual([calls, queue.size()], [1, 1], 'one send in one tick')
  assert.equal(await queue.tick(), 0)
  assert.equal(calls, 1, 'not again in the same block')
  height = 1_001
  failing = false
  assert.equal(await queue.tick(), 1, 'the next block, still before the churn')
  assert.equal(metrics.flush().counters['hops.holds.failed'], undefined)

  // Five blocks below the limit: the retry goes at the limit, not past it, and is not brought forward.
  height = 1_500
  calls = 0
  failing = true
  const below = createHoldQueue<string>({ height: async () => height, lastSendHeight: async () => 1_505, retryable: () => true, pick: low => low,
    submit: async () => { calls++; if (failing) throw new Error('no answer') } })
  assert.ok(below.add('message', 1_400, 3_000, 5_000))
  assert.equal(await below.tick(), 0)
  assert.deepEqual([calls, below.size()], [1, 1])
  height = 1_504
  assert.equal(await below.tick(), 0)
  assert.equal(calls, 1)
  height = 1_505
  failing = false
  assert.equal(await below.tick(), 1)

  // Far below the limit it keeps its 10 blocks, and a risk that arises after a failure still moves it, not before its next try.
  height = 2_000
  let last: number | undefined
  const picks: Array<[number, number]> = []
  failing = true
  const far = createHoldQueue<string>({ height: async () => height, lastSendHeight: async () => last, retryable: () => true, pick: (low, high) => { picks.push([low, high]); return low },
    submit: async () => { if (failing) throw new Error('no answer') } })
  assert.ok(far.add('message', 2_000, 3_000, 9_000))
  assert.equal(await far.tick(), 0)
  picks.length = 0
  last = 2_005
  height = 2_001
  assert.equal(await far.tick(), 0)
  assert.deepEqual(picks, [], 'its retry at 2,010 stands: the churn is due at 2,015')
  height = 2_010
  failing = false
  assert.equal(await far.tick(), 1)
})

test('recheck of release B: a failure before anything is sent uses up no try and does not end the hold, however long it lasts; it lands once the failure clears; a real send keeps its five tries', async () => {
  let height = 1_000
  let failing = true
  const looks: number[] = []
  const metrics = createRelayMetrics()
  const queue = createHoldQueue<string>({ height: async () => height, pick: low => low, retryable: () => true, metrics,
    submit: async () => { looks.push(height); if (failing) throw new NothingSentError('no answer') } })
  assert.deepEqual(queue.add('message', 1_000, 3_000, 9_000), { submitAfter: 1_000, submitBefore: 4_000 })
  for (; height < 2_000; height++) await queue.tick()
  assert.equal(queue.size(), 1, 'kept through 1,000 blocks')
  assert.ok(looks.length > HOLD_MAX_ATTEMPTS, `${looks.length} looks, more than the tries of a send`)
  assert.ok(looks.every((look, index) => index === 0 || look - looks[index - 1] >= HOLD_RETRY_BLOCKS), 'at least 10 blocks apart')
  assert.equal(metrics.flush().counters['hops.holds.failed'], undefined)
  failing = false
  height += HOLD_RETRY_BLOCKS
  assert.equal(await queue.tick(), 1)
  assert.equal(queue.size(), 0)
})

test('recheck of release B: a failure that lasts past the window ends the hold only at the late limit, as expired, with its grant back; it is looked at every 10 blocks at the end', async () => {
  let height = 1_000
  const looks: number[] = []
  const drops: string[] = []
  const metrics = createRelayMetrics()
  const queue = createHoldQueue<string>({ height: async () => height, pick: (_low, high) => high, retryable: () => true, metrics,
    submit: async () => { looks.push(height); throw new NothingSentError('no answer') } })
  queue.add('message', 1_000, 100, 9_000, { onDrop: () => drops.push('message') })
  for (; height <= 1_100 + HOLD_LATE_SEND_BLOCKS; height++) {
    await queue.tick()
    assert.equal(queue.size(), 1, `kept at ${height}`)
  }
  assert.deepEqual(looks, [1_100, 1_105], 'the end of its window, then the late limit')
  await queue.tick()
  assert.equal(queue.size(), 0)
  assert.deepEqual(drops, ['message'])
  const { counters } = metrics.flush()
  assert.equal(counters['hops.holds.expired'], 1)
  assert.equal(counters['hops.holds.failed'], undefined)
  assert.equal(counters['hops.holds.not_sent'], 2)
})

test('recheck of release B: what stops one due hold stops the others due: all are drawn again inside what is left of their windows and one look goes per tick, so nothing leaves in one burst at the recovery; a churn\'s limit bounds the draw', async () => {
  let height = 1_000
  let failing = true
  let last: number | undefined
  const looks: string[] = []
  const picks: Array<[number, number]> = []
  let first = true
  const queue = createHoldQueue<string>({ height: async () => height, lastSendHeight: async () => last, retryable: () => true,
    pick: (low, high) => { picks.push([low, high]); if (first) return low; return high },
    submit: async payload => { looks.push(payload); if (failing) throw new NothingSentError('no answer') } })
  for (const name of ['a', 'b', 'c']) queue.add(name, 1_000, 500, 9_000)
  queue.add('later', 1_000, 3_000, 9_000)
  first = false
  picks.length = 0
  assert.equal(await queue.tick(), 0)
  assert.equal(looks.length, 1, 'one look in the tick')
  assert.equal(queue.size(), 4)
  assert.deepEqual(picks, [[1_010, 1_500], [1_010, 1_500], [1_010, 1_500], [1_010, 4_000]], 'each drawn in what is left of its window, at least 10 blocks on')
  // The recovery: they go at their new heights, not at once.
  failing = false
  height = 1_020
  assert.equal(await queue.tick(), 0)
  height = 1_500
  assert.equal(await queue.tick(), 3)
  // With a churn's limit in force the draw stays below it.
  failing = true
  last = 3_000
  height = 2_000
  first = true
  queue.add('near', 2_000, 2_000, 9_000)
  first = false
  picks.length = 0
  await queue.tick()
  assert.deepEqual(picks.at(-1), [2_010, 3_000], 'not past the churn\'s limit')
})

const failingReads = (t: { mock: { method: typeof test.mock.method } }, dir: string, code: string) => {
  const read = fs.readFileSync
  return t.mock.method(fs, 'readFileSync', ((...args: Parameters<typeof read>) => {
    if (String(args[0]).startsWith(dir)) throw Object.assign(new Error(code), { code })
    return read(...args)
  }) as typeof read)
}

test('recheck of release B: after a restart, before the read-back, a copy of a stored hold writes nothing: it finds the hold, also when a write would fail, and the stored hold stays', async t => {
  const dir = scratch()
  try {
    const first = createHoldQueue<string>({ height: async () => 100, submit: async () => undefined, persist: persistIn(dir) })
    assert.deepEqual(first.add('message', 100, 3_000, 4_000), { submitAfter: 100, submitBefore: 3_100 })
    const before = readdirSync(dir)
    assert.equal(before.length, 1)
    // The restart: the reader is behind, so nothing is read back yet.
    const second = createHoldQueue<string>({ height: async () => 150, submit: async () => undefined, persist: persistIn(dir), current: async () => false })
    const sync = t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) })
    assert.deepEqual(second.add('message', 150, 1_000, 4_000), { submitAfter: 150, submitBefore: 3_100, duplicate: true }, 'the window it has, from now')
    assert.equal(sync.mock.callCount(), 0, 'nothing written')
    sync.mock.restore()
    assert.deepEqual(readdirSync(dir), before)
    const third = createHoldQueue<string>({ height: async () => 200, submit: async () => undefined, persist: persistIn(dir) })
    assert.equal(await third.restore(), 1)
    // A file whose window closed, or of no use, is written over; and a write that fails after the rename takes only what it wrote.
    const closed = createHoldQueue<string>({ height: async () => 5_000, submit: async () => undefined, persist: persistIn(dir), current: async () => false })
    assert.deepEqual(closed.add('message', 5_000, 100, 9_000), { submitAfter: 5_000, submitBefore: 5_100 })
    assert.equal(JSON.parse(readFileSync(join(dir, before[0]), 'utf8')).submit_before, 5_100)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('recheck of release B: a write that fails before its rename leaves a file of that name alone; a store it cannot read refuses and writes nothing', async t => {
  const dir = scratch()
  try {
    const queue = createHoldQueue<string>({ height: async () => 100, submit: async () => undefined, persist: persistIn(dir) })
    assert.ok(queue.add('message', 100, 3_000, 4_000))
    const [name] = readdirSync(dir)
    const stale = join(dir, name)
    const stored = readFileSync(stale, 'utf8')
    // A file of this name whose window closed; the write over it fails before the rename.
    writeFileSync(stale, stored.replace('"submit_before":3100', '"submit_before":50'))
    const restarted = createHoldQueue<string>({ height: async () => 100, submit: async () => undefined, persist: persistIn(dir), current: async () => false })
    const sync = t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }) })
    assert.throws(() => restarted.add('message', 100, 3_000, 4_000), /no space/)
    sync.mock.restore()
    assert.deepEqual(readdirSync(dir), [name], 'the name stays, the temporary file is gone')
    // A read that fails (out of descriptors): no answer about the file, so nothing is written over it.
    writeFileSync(stale, stored)
    const reads = failingReads(t, dir, 'EMFILE')
    assert.throws(() => restarted.add('message', 100, 3_000, 4_000), /cannot be read/)
    reads.mock.restore()
    assert.equal(readFileSync(stale, 'utf8'), stored)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('recheck of release B: a read of a held file that fails says nothing about the file: at the send the hold and its file stay, no try used, and it lands; it does not stop at the first look', async t => {
  const dir = scratch()
  try {
    let height = 100
    const sent: string[] = []
    const metrics = createRelayMetrics()
    const queue = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist: persistIn(dir), pick: low => low, metrics })
    assert.ok(queue.add('at-send', 100, 3_000, 4_000))
    await queue.restore()
    const reads = failingReads(t, dir, 'EMFILE')
    assert.equal(await queue.tick(), 0)
    height += HOLD_RETRY_BLOCKS
    assert.equal(await queue.tick(), 0)
    assert.deepEqual([sent, queue.size(), readdirSync(dir).length], [[], 1, 1], 'nothing lost')
    reads.mock.restore()
    height += HOLD_RETRY_BLOCKS
    assert.equal(await queue.tick(), 1)
    assert.deepEqual(sent, ['at-send'])
    assert.equal(readdirSync(dir).length, 0)
    const { counters } = metrics.flush()
    assert.equal(counters['hops.holds.read_failed'], 2)
    assert.equal(counters['hops.holds.unreadable'], undefined)
    // A real permission error of the file, as the service's user would meet it (root reads anything: this part is for a normal user).
    if (process.getuid?.() !== 0) {
      const other = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist: persistIn(dir), pick: low => low })
      assert.ok(other.add('permission', height, 3_000, height + 4_000))
      await other.restore()
      const [name] = readdirSync(dir)
      fs.chmodSync(join(dir, name), 0o000)
      assert.equal(await other.tick(), 0)
      assert.equal(other.size(), 1)
      fs.chmodSync(join(dir, name), 0o600)
      height += HOLD_RETRY_BLOCKS
      assert.equal(await other.tick(), 1)
      assert.equal(sent.at(-1), 'permission')
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('recheck of release B: a read that fails at the read-back leaves the file; a later tick reads it again and it comes back; past any window it can have it goes, and it never counted', async t => {
  const dir = scratch()
  try {
    let height = 100
    const sent: string[] = []
    const stored = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir) })
    assert.ok(stored.add('comes-back', 100, 3_000, 4_000))
    assert.equal(readdirSync(dir).length, 1)
    const metrics = createRelayMetrics()
    const queue = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist: persistIn(dir), pick: low => low, metrics })
    const reads = failingReads(t, dir, 'EMFILE')
    assert.equal(await queue.restore(), 0)
    assert.equal(readdirSync(dir).length, 1, 'the file stays')
    assert.equal(queue.size(), 0)
    assert.equal(await queue.tick(), 0)
    reads.mock.restore()
    height += HOLD_RETRY_BLOCKS
    assert.equal(await queue.tick(), 1, 'read again, and sent')
    assert.deepEqual(sent, ['comes-back'])
    assert.equal(readdirSync(dir).length, 0)
    assert.equal(metrics.flush().counters['hops.holds.unreadable'], undefined)
    // One that stays unreadable: it does not stay for ever.
    const again = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir) })
    assert.ok(again.add('never-reads', height, 1_000, height + 2_000))
    const later = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir), pick: low => low, metrics })
    const failing = failingReads(t, dir, 'EIO')
    await later.tick()
    height += DEFAULT_MAX_HOLD_BLOCKS
    await later.tick()
    assert.equal(readdirSync(dir).length, 1, 'any window it can have may still be open')
    height += HOLD_RETRY_BLOCKS
    await later.tick()
    failing.mock.restore()
    assert.deepEqual(readdirSync(dir), [])
    assert.equal(metrics.flush().counters['hops.holds.expired'], 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('recheck of release B: a verdict about the file still ends the hold: it is gone, no JSON, another deployment\'s, or its message no longer decodes; a file that cannot be removed counts once', async t => {
  const dir = scratch()
  try {
    let height = 100
    const metrics = createRelayMetrics()
    const sent: string[] = []
    const persist = persistIn(dir)
    const queue = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, persist, pick: low => low, metrics })
    const add = (text: string) => { assert.ok(queue.add(text, height, 1_000, undefined)); return readdirSync(dir).find(name => JSON.parse(readFileSync(join(dir, name), 'utf8')).payload.text === text)! }
    await queue.restore()
    const gone = add('gone')
    const broken = add('broken')
    const foreign = add('foreign')
    const undecodable = add('undecodable')
    rmSync(join(dir, gone))
    writeFileSync(join(dir, broken), '{"v":1,')
    writeFileSync(join(dir, foreign), JSON.stringify({ v: 1, scope: 'other/thor1other', submit_before: 5_000, payload: { text: 'foreign' } }))
    writeFileSync(join(dir, undecodable), JSON.stringify({ v: 1, scope: persist.scope, submit_before: 5_000, payload: { no: 'text' } }))
    assert.equal(await queue.tick(), 0)
    assert.equal(queue.size(), 0)
    assert.equal(metrics.flush().counters['hops.holds.unreadable'], 4)
    assert.deepEqual(readdirSync(dir), [])
    // Sent, and its file cannot be removed: one send, one count, no second try.
    const bytes = queue.bytes()
    assert.ok(queue.add('sticky', height, 1_000, undefined))
    const remove = t.mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('no permission'), { code: 'EACCES' }) })
    assert.equal(await queue.tick(), 1)
    remove.mock.restore()
    assert.deepEqual([queue.size(), queue.bytes(), sent.at(-1)], [0, bytes, 'sticky'])
    const { counters } = metrics.flush()
    assert.equal(counters['hops.holds.remove_failed'], 1)
    assert.equal(counters['hops.holds.failed'], undefined)
    assert.equal(counters['hops.holds.submitted'], 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('recheck of release B: a file the read-back could not read, written over by a new hold once its window closed, counts once', async t => {
  const dir = scratch()
  try {
    let height = 100
    const stored = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir) })
    assert.ok(stored.add('message', 100, 50, 4_000))
    const queue = createHoldQueue<string>({ height: async () => height, submit: async () => undefined, persist: persistIn(dir), pick: (_low, high) => high })
    const reads = failingReads(t, dir, 'EMFILE')
    await queue.tick()
    reads.mock.restore()
    height = 1_000
    assert.deepEqual(queue.add('message', 1_000, 100, 4_000), { submitAfter: 1_000, submitBefore: 1_100 })
    const bytes = queue.bytes()
    assert.ok(bytes > 0)
    height += HOLD_RETRY_BLOCKS
    await queue.tick()
    assert.deepEqual([queue.size(), queue.bytes()], [1, bytes])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('VERIFY2 M1: `held` tells a relay that sends at once what the store holds of its message: the copy (also stored before a restart and not read back, or a file it cannot read), the spends another held message spends, or nothing; it takes nothing', async t => {
  const dir = scratch()
  try {
    const spends = (payload: string) => payload.split('+')
    const first = createHoldQueue<string>({ height: async () => 100, submit: async () => undefined, persist: persistIn(dir), spends })
    assert.deepEqual(first.add('a', 100, 3_000, 4_000), { submitAfter: 100, submitBefore: 3_100 })
    assert.deepEqual(first.held('a', 120), { copy: true })
    assert.deepEqual(first.held('b+a', 120), { spends: ['a'] })
    assert.equal(first.held('b', 120), undefined)
    assert.equal(first.size(), 1)
    // The restart, before the read-back: the stored copy is still found; a window that closed is not; a read that fails may be one.
    const second = createHoldQueue<string>({ height: async () => 150, submit: async () => undefined, persist: persistIn(dir), spends, current: async () => false })
    assert.deepEqual(second.held('a', 150), { copy: true })
    assert.equal(second.held('a', 3_101), undefined)
    const read = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('io'), { code: 'EIO' }) })
    assert.deepEqual(second.held('a', 3_101), { copy: true })
    read.mock.restore()
    assert.equal(second.size(), 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// FU-N12 (REVIEW4-FIX-client open 1): a held relay's `held` answer names no transaction, so the client searched the part's account at a chain
// API once it landed (one LCD saw the parts of one swap). The hold's status token now reads the transaction hash from the node that sent it.
test('FU-N12: a hold\'s status token says held, then the hash it was sent in (or dropped); a copy gets the same token; the token outlives a restart (key file 0600); a forged or foreign one says nothing', async () => {
  const dir = scratch()
  try {
    let height = 100
    let time = 1_000_000
    let answer: 'dropped' | { txHash: string; height?: number } = { txHash: 'ab'.repeat(32), height: 150 }
    const make = () => createHoldQueue<string>({ height: async () => height, submit: async () => answer, persist: persistIn(dir), pick: low => low + 50, clock: () => time })
    const first = make()
    assert.deepEqual(first.status('0'.repeat(64)), undefined, 'no key yet: nothing is known')
    first.add('part', 100, 1_000, 2_000)
    const token = first.statusToken('part')!
    assert.match(token, /^[0-9a-f]{64}$/)
    assert.equal(statSync(join(dir, HOLD_STATUS_KEY_FILE)).mode & 0o777, 0o600)
    assert.deepEqual(first.status(token), { state: 'held', submitBefore: 1_100 })
    assert.equal(first.add('part', 100, 1_000, 2_000)?.duplicate, true)
    assert.equal(first.statusToken('part'), token, 'a copy: the same token')
    // Forged (another MAC for the id, another id under the MAC), malformed: nothing.
    const flipped = `${token.slice(0, 63)}${token[63] === '0' ? '1' : '0'}`
    const otherId = `${'f'.repeat(32)}${token.slice(32)}`
    for (const bad of [flipped, otherId, token.toUpperCase(), token.slice(1), '']) assert.equal(first.status(bad), undefined, bad)
    // A restart before the read-back: the stored hold, held; after the send: the hash, upper case, and the height.
    first.stop()
    const second = make()
    assert.deepEqual(second.status(token), { state: 'held', submitBefore: 1_100 })
    height = 150
    assert.equal(await second.tick(), 0)
    height = 1_100
    assert.equal(await second.tick(), 1)
    assert.deepEqual(second.status(token), { state: 'submitted', txHash: 'AB'.repeat(32), height: 150 })
    // Another queue's key (another node) does not open it.
    const elsewhere = scratch()
    try {
      const other = createHoldQueue<string>({ height: async () => height, submit: async () => answer, persist: persistIn(elsewhere) })
      other.statusToken('x')
      assert.equal(other.status(token), undefined)
    } finally { rmSync(elsewhere, { recursive: true, force: true }) }
    // A hold that ends unsent: dropped.
    answer = 'dropped'
    second.add('refused', 1_100, 100, 3_000)
    const refused = second.statusToken('refused')!
    height = 1_200
    await second.tick()
    assert.deepEqual(second.status(refused), { state: 'dropped' })
    // Outcomes are kept a day, in memory.
    time += HOLD_OUTCOME_TTL_MS + 1
    assert.deepEqual([second.status(token), second.status(refused)], [undefined, undefined])
    // Without persistence the key is the process's own (with `identity`; without it no payload has a lasting id, so there is no token).
    assert.equal(createHoldQueue<string>({ height: async () => height, submit: async () => undefined }).statusToken('m'), undefined)
    const memory = createHoldQueue<string>({ height: async () => height, submit: async () => ({ txHash: 'cd'.repeat(32) }), pick: low => low, identity: payload => payload })
    memory.add('m', 1_200, 10, 2_000)
    const inMemory = memory.statusToken('m')!
    assert.equal(await memory.tick(), 1)
    assert.deepEqual(memory.status(inMemory), { state: 'submitted', txHash: 'CD'.repeat(32) })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
