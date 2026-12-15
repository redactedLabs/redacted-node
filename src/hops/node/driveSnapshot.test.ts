import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { address } from '../testing/harness'
import { sampleFeeds } from '../testing/driveFixtures'
import { createDriveSnapshots, DriveSnapshotError, snapshotFromFeeds } from './driveSnapshot'

// Stage B, the driven exit: the chain snapshot the driver's prover reads (vault-core's `ChainSnapshot`), built from the queries the bulk
// feeds serve. That the real binary reads it is driveProver.test.ts's (with a built `hops-vault`).

const ACCOUNT = address(21, 32)
const HOME = address(22)
const b32 = (seed: number) => seed.toString(16).padStart(2, '0').repeat(32)

/** A chain that answers the feeds' queries from lists a test grows, and records every query. */
const chainOver = (feeds: ReturnType<typeof sampleFeeds>) => {
  const queries: Array<{ kind: string; from: unknown; height: number }> = []
  const page = (kind: string, key: string, list: unknown[], cursor: (item: Record<string, unknown>) => unknown, message: { start_after?: unknown; limit: number }, height: number) => {
    queries.push({ kind, from: message.start_after ?? null, height })
    const after = message.start_after ?? null
    return { [key]: (list as Array<Record<string, unknown>>).filter(item => after === null || (cursor(item) as number | string) > (after as number | string)).slice(0, message.limit) }
  }
  return {
    queries,
    chain: {
      queryAt: async (message: Record<string, unknown>, height: number): Promise<unknown> => {
        const [kind] = Object.keys(message)
        const body = message[kind] as { start_after?: unknown; limit: number; denom?: string }
        switch (kind) {
          case 'notes': return page(kind, 'notes', feeds.notes, item => item.index, body, height)
          case 'nullifiers': return page(kind, 'nullifiers', feeds.nullifiers, item => (item.record as { sequence: number }).sequence, body, height)
          case 'headers': return page(kind, 'headers', feeds.headers, item => item.tau, body, height)
          case 'accounts': return page(kind, 'accounts', feeds.accounts, item => item.address, body, height)
          case 'slows': return page(kind, 'requests', feeds.slow, item => item.nf, body, height)
          case 'pending_deposits': return page(kind, 'pending', feeds.deposits, item => item.id, body, height)
          case 'queue': return page(`queue ${body.denom}`, 'items', feeds.queue.filter(item => item.denom === body.denom), item => item.seq, body, height)
          case 'denoms': queries.push({ kind, from: null, height }); return { denoms: [{ config: { denom: 'thor.ruji' }, pending: null }] }
          default: throw new Error(`unexpected query ${kind}`)
        }
      },
    },
  }
}

test('the snapshot is vault-core\'s ChainSnapshot: each record without its query\'s wrapper, kinds by name, pending entries as deposits and returns', () => {
  const snapshot = snapshotFromFeeds(100, sampleFeeds(ACCOUNT, HOME))
  assert.deepEqual(snapshot, {
    height: 100,
    headers: [{ tau: b32(0x30), g: b32(0x31), v: b32(0x32), rules: `00000001${'00'.repeat(4)}00000003${'00'.repeat(20)}`, hd: b32(0x33), rd: b32(0x34), commit_height: 50, first_reveal_height: 60 }],
    deposits: [{ pending_id: 7, inner: b32(0x70), cm: b32(0x71), denom: 'rune', amount: '123', source: HOME, height: 99, status: 'pending', index: null }],
    notes: [
      { index: 0, cm: b32(0x10), height: 90, root_seq: 1, origin: { deposit: { denom: 'rune', amount: '700000000' } } },
      { index: 1, cm: b32(0x11), height: 95, root_seq: 2, origin: { return: { denom: 'rune', amount: '200000000', account: ACCOUNT } } },
      { index: 2, cm: b32(0x12), height: 97, root_seq: 3, origin: { change: { stmt: 1, nf_a: b32(0x20), nf_b: null, out_amount: '100000000' } } },
    ],
    nullifiers: [{ nf: b32(0x20), height: 97, kind: 'fast1', child: 2 }],
    accounts: [{ address: ACCOUNT, full_vk: b32(0x40), safe_vk: b32(0x41), slot_root: b32(0x42), slot_count: 1024, slot_generation: 0, slots_used: 1, dest_commit: b32(0x43), nonce: 2,
      funding_nonce: 1, loosen_delay: 14_400, created: 80 }],
    returns: [{ account: ACCOUNT, k: null, inner: b32(0x72), denom: 'rune', amount: '456', own_funds: false, height: 99, status: 'pending', index: null }],
    slows: [{ nf: b32(0x50), v: b32(0x32), hd: b32(0x33), recipient: HOME, denom: 'rune', amount: '5', cm_out: b32(0x51), created: 98, release: 432_098, slow_class: 3, pi_digest: b32(0x52) }],
    queue: [{ id: 4, denom: 'rune', recipient: HOME, amount: '900', paid: '300', created: 96, eligible: 7_296, source: { fast: { stmt: 1, nf_a: b32(0x20), nf_b: null, hc: b32(0x60) } },
      watched: true, audit_only: false }],
  })
  // Every spend kind by its name; a nullifier without a child; an account of a build before the funding nonce; an unwatched item.
  const feeds = sampleFeeds(ACCOUNT, HOME)
  const kinds = [1, 2, 3, 4, 5].map(kind => ({ nf: b32(kind), record: { height: 1, kind, sequence: kind } }))
  const { funding_nonce: _dropped, ...older } = feeds.accounts[0].account
  const other = snapshotFromFeeds(100, { ...feeds, nullifiers: kinds, accounts: [{ address: ACCOUNT, account: older }], queue: [{ ...feeds.queue[0], watch: null }] })
  assert.deepEqual((other.nullifiers as Array<{ kind: string; child: unknown }>).map(item => [item.kind, item.child]), [['fast1', null], ['fast2', null], ['slow1', null], ['exit', null], ['queue_audit', null]])
  assert.equal((other.accounts as Array<{ funding_nonce: number }>)[0].funding_nonce, 0)
  assert.equal((other.queue as Array<{ watched: boolean }>)[0].watched, false)
})

test('a record that is not of its shape stops the build: no snapshot from a chain read wrongly', () => {
  const feeds = () => sampleFeeds(ACCOUNT, HOME)
  const refused = (change: (value: ReturnType<typeof sampleFeeds>) => unknown, why: string) => assert.throws(() => snapshotFromFeeds(100, change(feeds()) as ReturnType<typeof sampleFeeds>), DriveSnapshotError, why)
  refused(value => ({ ...value, notes: [value.notes[0], value.notes[2]] }), 'a gap in the note tree')
  refused(value => ({ ...value, notes: [{ index: 0, cm: b32(1) }] }), 'a note without its wrapper')
  refused(value => ({ ...value, notes: ['x'] }), 'a note that is no record')
  refused(value => ({ ...value, nullifiers: [{ nf: b32(1), record: { height: 1, kind: 6, sequence: 0 } }] }), 'an unknown spend kind')
  refused(value => ({ ...value, nullifiers: [{ nf: b32(1), record: { height: 1, kind: 'fast1', sequence: 0 } }] }), 'a spend kind that is no number')
  refused(value => ({ ...value, headers: [{ tau: b32(1), header: { g: b32(2) } }] }), 'a header without its values')
  refused(value => ({ ...value, accounts: [{ address: ACCOUNT }] }), 'an account without its record')
  refused(value => ({ ...value, slow: [{ nf: b32(1), request: { ...value.slow[0].request, pi_digest: null } }] }), 'a SLOW request without its digest')
  refused(value => ({ ...value, queue: [{ ...value.queue[0], source: undefined }] }), 'a queue item without its source')
  refused(value => ({ ...value, deposits: [{ ...value.deposits[0], kind: 'refund' }] }), 'an unknown pending kind')
  refused(value => ({ ...value, deposits: [{ ...value.deposits[1], amount: '456' }] }), 'a pending entry without its coin')
})

test('built at one pinned height into a 0600 file; notes and nullifiers are read on from where the last build ended, the rest whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-snapshot-'))
  try {
    writeFileSync(join(dir, 'snapshot-5.json'), 'left by a process that died')
    writeFileSync(join(dir, 'deployment.json'), '{}')
    const feeds = sampleFeeds(ACCOUNT, HOME)
    const { chain, queries } = chainOver(feeds)
    const snapshots = createDriveSnapshots({ chain, dir })
    assert.deepEqual(readdirSync(dir), ['deployment.json'], 'an old snapshot is removed at the start, and nothing else')
    const first = await snapshots.at(100)
    assert.deepEqual([first.height, first.file], [100, join(dir, 'snapshot-100.json')])
    assert.equal(statSync(first.file).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(readFileSync(first.file, 'utf8')), snapshotFromFeeds(100, feeds))
    assert.ok(queries.every(query => query.height === 100), 'every read at the one height')
    assert.deepEqual(queries.map(query => query.kind).sort(), ['accounts', 'denoms', 'headers', 'notes', 'nullifiers', 'pending_deposits', 'queue rune', 'queue thor.ruji', 'slows'].sort())
    // What the queue still owes an address.
    assert.deepEqual([first.queuedFor(HOME), first.queuedFor(ACCOUNT)], [true, false])
    // G7 review 2: also by denomination (an escrow counts only what reaches it in the coin it swaps; the item is in RUNE).
    assert.deepEqual([first.paidTo(HOME), first.paidTo(HOME, 'rune'), first.paidTo(HOME, 'tcy'), first.queuedFor(HOME, 'rune'), first.queuedFor(HOME, 'tcy')], [300n, 300n, 0n, true, false])
    // A note's leaf, straight from the notes feed: the height it was inserted at (its admission) and whether it is a change note. Only for the
    // note that stands at that leaf, and only for a leaf this reading holds.
    assert.deepEqual([first.leafOf(0, b32(0x10)), first.leafOf(1, b32(0x11)), first.leafOf(2, b32(0x12))], [{ height: 90, change: false }, { height: 95, change: false }, { height: 97, change: true }])
    assert.deepEqual([first.leafOf(0, b32(0x11)), first.leafOf(3, b32(0x13)), first.leafOf(-1, b32(0x10)), first.leafOf(0.5, b32(0x10))], [undefined, undefined, undefined, undefined])
    // The same height again is the same snapshot: nothing is read twice.
    const reads = queries.length
    const again = await snapshots.at(100)
    assert.deepEqual([again.file, again.height], [first.file, 100])
    assert.equal(queries.length, reads)
    // The chain moves: a new note and a new spend. The next build reads them from the last cursor, and the snapshot has all of them.
    feeds.notes.push({ index: 3, note: { cm: b32(0x13), height: 104, root_seq: 4, origin: { deposit: { denom: 'rune', amount: '1' } } } })
    feeds.nullifiers.push({ nf: b32(0x21), record: { height: 105, kind: 4, child: null as unknown as number, sequence: 1, nf2: null } })
    feeds.queue[0].paid = '900'
    queries.length = 0
    const second = await snapshots.at(106)
    assert.deepEqual(queries.filter(query => query.kind === 'notes' || query.kind === 'nullifiers'), [{ kind: 'notes', from: 2, height: 106 }, { kind: 'nullifiers', from: 0, height: 106 }])
    const written = JSON.parse(readFileSync(second.file, 'utf8')) as { height: number; notes: unknown[]; nullifiers: Array<{ kind: string }> }
    assert.deepEqual([written.height, written.notes.length, written.nullifiers.map(item => item.kind)], [106, 4, ['fast1', 'exit']])
    assert.equal(second.queuedFor(HOME), false, 'paid in full')
    // The new leaf is in the new reading, with its own height; the reading before it does not have it, though the list it reads from has grown.
    assert.deepEqual([second.leafOf(3, b32(0x13)), second.leafOf(0, b32(0x10)), first.leafOf(3, b32(0x13))], [{ height: 104, change: false }, { height: 90, change: false }, undefined])
    // Asked for a height behind the last read (a request that read the tip a moment earlier): the newest one built.
    const behind = await snapshots.at(103)
    assert.deepEqual([behind.file, behind.height], [second.file, 106])
    // The files of the last heights are kept, older ones removed once nobody reads them; at a stop all of them.
    for (const reader of [first, again, second, behind]) reader.release()
    for (const height of [107, 108, 109]) (await snapshots.at(height)).release()
    assert.deepEqual(readdirSync(dir).sort(), ['deployment.json', 'snapshot-107.json', 'snapshot-108.json', 'snapshot-109.json'])
    snapshots.clear()
    assert.deepEqual(readdirSync(dir), ['deployment.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a chain that gives no answer, a record that does not fit and more records than the bound give no snapshot, and the next build starts where the last good one ended', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-snapshot-'))
  try {
    const feeds = sampleFeeds(ACCOUNT, HOME)
    const { chain, queries } = chainOver(feeds)
    let down = true
    const snapshots = createDriveSnapshots({ chain: { queryAt: async (message, height) => { if (down) throw new Error('no answer'); return chain.queryAt(message, height) } }, dir })
    await assert.rejects(snapshots.at(100), /no answer/)
    down = false
    assert.equal((await snapshots.at(100)).height, 100, 'a failed build is not remembered')
    // A note the node cannot read: nothing is kept of that page, and once the chain's answer is right the build has every note once.
    feeds.notes.push({ index: 3, note: { cm: b32(0x13) } } as unknown as typeof feeds.notes[number])
    await assert.rejects(snapshots.at(101), DriveSnapshotError)
    feeds.notes[3] = { index: 3, note: { cm: b32(0x13), height: 101, root_seq: 4, origin: { deposit: { denom: 'rune', amount: '1' } } } }
    queries.length = 0
    const good = await snapshots.at(102)
    assert.deepEqual(queries.find(query => query.kind === 'notes'), { kind: 'notes', from: 2, height: 102 })
    assert.deepEqual((JSON.parse(readFileSync(good.file, 'utf8')) as { notes: Array<{ index: number }> }).notes.map(note => note.index), [0, 1, 2, 3])
    // The bound on what is held in memory.
    const small = createDriveSnapshots({ chain, dir: join(dir, 'small'), maxRecords: 3 })
    await assert.rejects(small.at(103), /more records than HOPS_DRIVE_SNAPSHOT_MAX_RECORDS/)
    assert.throws(() => createDriveSnapshots({ chain, dir, maxRecords: 0 }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a snapshot file is never removed while a caller still reads it: a tick holds one for all its packages while three later heights are built for POST /drive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-snapshot-'))
  try {
    const { chain } = chainOver(sampleFeeds(ACCOUNT, HOME))
    let now = 1_000_000
    const snapshots = createDriveSnapshots({ chain, dir, clock: () => now })
    // The tick's snapshot, and a second reader of the same height (a request that came in the same block).
    const tick = await snapshots.at(100)
    const request = await snapshots.at(100)
    // Three later heights are asked for while the tick still runs (each `POST /drive` that opens builds one): four files now.
    for (const height of [101, 102, 103]) (await snapshots.at(height)).release()
    assert.deepEqual(readdirSync(dir).sort(), ['snapshot-100.json', 'snapshot-101.json', 'snapshot-102.json', 'snapshot-103.json'], 'the file in use is still there')
    assert.equal(JSON.parse(readFileSync(tick.file, 'utf8')).height, 100)
    // One of the two readers is done: the other still reads it.
    request.release()
    request.release()
    ;(await snapshots.at(104)).release()
    assert.ok(readdirSync(dir).includes('snapshot-100.json'))
    // The tick is done: the file goes, at once.
    tick.release()
    assert.deepEqual(readdirSync(dir).sort(), ['snapshot-102.json', 'snapshot-103.json', 'snapshot-104.json'])
    // A reader that never says it is done (a caller that died) holds its file for an hour, not for ever.
    const lost = await snapshots.at(105)
    for (const height of [106, 107, 108]) (await snapshots.at(height)).release()
    assert.ok(readdirSync(dir).includes('snapshot-105.json'))
    now += 3_600_000
    ;(await snapshots.at(109)).release()
    assert.deepEqual(readdirSync(dir).sort(), ['snapshot-107.json', 'snapshot-108.json', 'snapshot-109.json'])
    assert.equal(lost.height, 105)
    // A build that fails holds nothing.
    const failing = createDriveSnapshots({ chain: { queryAt: async () => { throw new Error('no answer') } }, dir: join(dir, 'failing') })
    await assert.rejects(failing.at(200))
    await assert.rejects(failing.at(201))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
