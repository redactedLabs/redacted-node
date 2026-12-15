import assert = require('node:assert/strict')
import test = require('node:test')
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toHex } from '../primitives/bytes'
import { sha256 } from '../primitives/hash'
import { HttpAnswer } from './attest'
import { BlobCreateAllowance, createBlobStore, MAX_BLOB_BYTES, PAIRING_TTL_MS, PROBATION_GRACE_MS, STATE_PROBATION_TTL_MS, STATE_TTL_MS } from './blobStore'

// REVIEW4-node M2 (judge 1's probe of the blob store fill): any random token makes a new state blob, so 12,287 writes of 64 KB and four of
// the device-key size filled the default 1 GiB, and an account's new device-key blob then got 507 BLOB_STORE_FULL for 400 days (and after a
// restart). Now a new blob is on probation (30 days unless read or written again), a full store takes the room of the oldest blobs on
// probation (never one under ten minutes old, never one that was read), a growing re-write goes an eighth beyond the bound at most, and the
// router spends a daily allowance of new ids per client and per /48 (router.test.ts).

const DAY = 86_400_000
const stateBlob = (contentBytes: number, version = 1) => {
  const head = Buffer.alloc(18)
  Buffer.from('HOPSSTATE1').copy(head)
  head.writeBigUInt64BE(BigInt(version), 10)
  return Buffer.concat([head, randomBytes(12), randomBytes(contentBytes + 16)]).toString('base64')
}
const pairingBlob = () => Buffer.concat([Buffer.from('HOPSPAIR1'), randomBytes(12), randomBytes(64)])
const fresh = () => { const token = randomBytes(32); return { token: token.toString('hex'), id: toHex(sha256(token)) } }
type Answer = { status: number; body: Record<string, unknown> }
const codeOf = (answer: HttpAnswer) => [answer.status, (answer.body as Record<string, unknown>).code]

test('REVIEW4-node M2 (judge 1): the default store filled from random tokens takes an account\'s new device-key blob once the flood\'s blobs are ten minutes old; a blob that was read is never taken', () => {
  const time = { now: 1_800_000_000_000 }
  const store = createBlobStore({ clock: () => time.now })
  const big = stateBlob(MAX_BLOB_BYTES - 46)
  const flood: Array<{ token: string; id: string }> = []
  // Bounded: 1 GiB holds 12,287 of these, so a store that never fills fails here instead of running on.
  for (let count = 0; ; count++) {
    assert.ok(count < 20_000, 'the store fills')
    const writer = fresh()
    const answer = store.put(writer.id, { token: writer.token, version: 1, blob: big })
    if (answer.status !== 200) { assert.deepEqual(codeOf(answer), [507, 'BLOB_STORE_FULL']); break }
    flood.push(writer)
  }
  const devSized = stateBlob(8_192)
  for (let count = 0; ; count++) {
    assert.ok(count < 20_000, 'the store fills')
    const writer = fresh()
    if (store.put(writer.id, { token: writer.token, version: 1, blob: devSized }).status !== 200) break
    flood.push(writer)
  }
  assert.ok(flood.length >= 12_287, String(flood.length))
  assert.equal(store.stats().probation, flood.length)
  // Within ten minutes of the flood nothing of it is taken (an honest client's read-back comes first): 507, as before.
  const honest = fresh()
  const write = () => store.put(honest.id, { token: honest.token, version: 1, blob: stateBlob(8_192) })
  assert.deepEqual(codeOf(write()), [507, 'BLOB_STORE_FULL'])
  // Ten minutes on, the oldest blob on probation gives its room: the account's device-key blob is stored, and its read-back keeps it.
  time.now += PROBATION_GRACE_MS + 1
  assert.deepEqual(write().body, { stored: true, version: 1 })
  assert.equal(store.stats().evicted, 1)
  assert.equal(store.get(flood[0].id).status, 404, 'the oldest blob of the flood')
  assert.equal(store.get(honest.id).status, 200)
  assert.equal(store.stats().probation, flood.length - 1)
  // The flood goes on (another 5,000 blobs, an hour later): it takes only its own blobs' room, never the account's blob that was read.
  time.now += 3_600_000
  for (let count = 0; count < 5_000; count++) {
    const writer = fresh()
    assert.equal(store.put(writer.id, { token: writer.token, version: 1, blob: big }).status, 200, `write ${count}`)
  }
  assert.equal(store.get(honest.id).status, 200)
  // 30 days later, with no read: the flood is gone; the account's blob stays 400 days from its write.
  time.now += STATE_PROBATION_TTL_MS
  assert.equal(store.get(honest.id).status, 200)
  assert.deepEqual([store.size(), store.stats().probation], [1, 0])
  time.now += STATE_TTL_MS - STATE_PROBATION_TTL_MS - 3_600_000 - 1
  assert.equal(store.get(honest.id).status, 200)
  time.now += 1
  assert.equal(store.get(honest.id).status, 404)
})

test('REVIEW4-node M2: a full store of blobs that were read (or written again) is 507 for a new one, never taking them; a blob read once leaves probation', () => {
  const time = { now: 1_800_000_000_000 }
  const store = createBlobStore({ maxEntries: 4, clock: () => time.now })
  const kept = [fresh(), fresh(), fresh(), fresh()]
  for (const writer of kept) assert.equal(store.put(writer.id, { token: writer.token, version: 1, blob: stateBlob(100) }).status, 200)
  assert.equal(store.stats().probation, 4)
  // Two read back, one written again, one not.
  assert.equal(store.get(kept[0].id).status, 200)
  assert.equal(store.get(kept[1].id).status, 200)
  assert.equal(store.put(kept[2].id, { token: kept[2].token, version: 2, blob: stateBlob(100, 2) }).status, 200)
  assert.equal(store.stats().probation, 1)
  time.now += PROBATION_GRACE_MS + 1
  const next = fresh()
  assert.equal(store.put(next.id, { token: next.token, version: 1, blob: stateBlob(100) }).status, 200)
  assert.equal(store.get(kept[3].id).status, 404, 'the one never read gave its room')
  // Now every blob but the newest left probation (and the newest is under ten minutes old): 507.
  assert.equal(store.get(next.id).status, 200)
  time.now += DAY
  const late = fresh()
  assert.deepEqual(codeOf(store.put(late.id, { token: late.token, version: 1, blob: stateBlob(100) })), [507, 'BLOB_STORE_FULL'])
  for (const writer of [kept[0], kept[1], kept[2], next]) assert.equal(store.get(writer.id).status, 200)
  // A blob that was read is kept 400 days from its write, not 30.
  time.now += STATE_PROBATION_TTL_MS
  for (const writer of [kept[0], kept[1], kept[2], next]) assert.equal(store.get(writer.id).status, 200)
  assert.equal(store.size(), 4)
})

test('REVIEW4-node M2: a re-write that grows the store goes an eighth beyond its bound at most; one that does not grow always passes', () => {
  const time = { now: 1_800_000_000_000 }
  const one = stateBlob(10_000)
  const maxBytes = 8 * one.length
  const store = createBlobStore({ maxBytes, clock: () => time.now })
  const writers = Array.from({ length: 8 }, fresh)
  for (const writer of writers) {
    assert.equal(store.put(writer.id, { token: writer.token, version: 1, blob: one }).status, 200)
    assert.equal(store.get(writer.id).status, 200)
  }
  assert.equal(store.stats().bytes, maxBytes)
  // The same size again: passes in a full store.
  assert.equal(store.put(writers[0].id, { token: writers[0].token, version: 2, blob: stateBlob(10_000, 2) }).status, 200)
  // Growing to 64 KB: an eighth of 8 blobs is one blob's size, and 64 KB is more.
  const grown = (version: number) => stateBlob(MAX_BLOB_BYTES - 46, version)
  assert.deepEqual(codeOf(store.put(writers[1].id, { token: writers[1].token, version: 2, blob: grown(2) })), [507, 'BLOB_STORE_FULL'])
  assert.equal((store.get(writers[1].id).body as { version: number }).version, 1, 'the stored blob unchanged')
  // Within the eighth: passes.
  assert.equal(store.put(writers[1].id, { token: writers[1].token, version: 2, blob: stateBlob(19_000, 2) }).status, 200)
  assert.ok(store.stats().bytes > maxBytes && store.stats().bytes <= maxBytes + maxBytes / 8)
})

test('REVIEW4-node M2: probation survives a restart; a blob read before the restart is kept 400 days; a file of an older build is kept to its expiry and never taken for room', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review4-blob-'))
  try {
    const time = { now: 1_800_000_000_000 }
    const store = createBlobStore({ dir, maxEntries: 3, clock: () => time.now })
    const [read, unread] = [fresh(), fresh()]
    for (const writer of [read, unread]) assert.equal(store.put(writer.id, { token: writer.token, version: 1, blob: stateBlob(100) }).status, 200)
    assert.equal(store.get(read.id).status, 200)
    const onDisk = (id: string) => JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8')) as Record<string, unknown>
    assert.deepEqual([onDisk(read.id).probation, onDisk(read.id).expires], [undefined, time.now + STATE_TTL_MS])
    assert.deepEqual([onDisk(unread.id).probation, onDisk(unread.id).expires], [true, time.now + STATE_PROBATION_TTL_MS])
    // A file of an older build: no `written`, no `probation`.
    const old = fresh()
    writeFileSync(join(dir, `${old.id}.json`), JSON.stringify({ kind: 'state', version: 1, blob: stateBlob(100), expires: time.now + 200 * DAY }), { mode: 0o600 })
    time.now += DAY
    const again = createBlobStore({ dir, maxEntries: 3, clock: () => time.now })
    assert.deepEqual([again.size(), again.stats().probation], [3, 1])
    const next = fresh()
    assert.equal(again.put(next.id, { token: next.token, version: 1, blob: stateBlob(100) }).status, 200)
    assert.equal(again.get(unread.id).status, 404, 'the blob on probation gave its room')
    assert.deepEqual([again.get(read.id).status, again.get(old.id).status], [200, 200])
    assert.ok(!readdirSync(dir).includes(`${unread.id}.json`))
    // The older build's file expires as it says; the blob read before the restart 400 days from its write.
    time.now += 200 * DAY
    const third = createBlobStore({ dir, maxEntries: 3, clock: () => time.now })
    assert.deepEqual([third.get(old.id).status, third.get(read.id).status], [404, 200])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('REVIEW4-node M2: the router\'s daily allowance is asked for a new id only, and spent only when it is stored; a refusal is the answer', () => {
  const time = { now: 1_800_000_000_000 }
  const store = createBlobStore({ maxEntries: 2, clock: () => time.now })
  const calls: string[] = []
  let refuse = false
  const create: BlobCreateAllowance = {
    refusal: () => {
      calls.push('refusal')
      return refuse ? { status: 429, body: { error: 'x', code: 'BUSY', kind: 'blob_creates' }, retryAfter: 600 } : undefined
    },
    take: () => { calls.push('take') },
  }
  const first = fresh()
  assert.equal(store.put(first.id, { token: first.token, version: 1, blob: stateBlob(100) }, create).status, 200)
  assert.deepEqual(calls.splice(0), ['refusal', 'take'])
  // Written again, the same version, an invalid write: never asked, never spent.
  assert.equal(store.put(first.id, { token: first.token, version: 2, blob: stateBlob(100, 2) }, create).status, 200)
  assert.equal(store.put(first.id, { token: first.token, version: 2, blob: stateBlob(100, 2) }, create).status, 409)
  assert.equal(store.put(first.id, { token: fresh().token, version: 3, blob: stateBlob(100, 3) }, create).status, 403)
  assert.deepEqual(calls.splice(0), [])
  // Refused: the answer is the allowance's, nothing stored.
  refuse = true
  const second = fresh()
  const refused = store.put(second.id, { token: second.token, version: 1, blob: stateBlob(100) }, create) as Answer & { retryAfter?: number }
  assert.deepEqual([refused.status, refused.body.kind, refused.retryAfter], [429, 'blob_creates', 600])
  assert.equal(store.get(second.id).status, 404)
  // A pairing blob is a new id too.
  refuse = false
  calls.splice(0)
  const pairing = pairingBlob()
  assert.equal(store.put(toHex(sha256(pairing)), { blob: pairing.toString('base64') }, create).status, 200)
  assert.deepEqual(calls.splice(0), ['refusal', 'take'])
  // Full (two blobs, both young): 507, the allowance asked but not spent.
  const third = fresh()
  assert.deepEqual(codeOf(store.put(third.id, { token: third.token, version: 1, blob: stateBlob(100) }, create)), [507, 'BLOB_STORE_FULL'])
  assert.deepEqual(calls.splice(0), ['refusal'])
})

// FU-N13 (pairs with the client's F8 link code): a pairing blob carries the account secret and the device key under the code's one-time
// key. It is kept 600 seconds and served once: the first read deletes it, in memory and on disk, so a code shown again or copied finds
// nothing here after the new device took it.
test('FU-N13: a pairing blob is served once, then gone (memory and file); unread, it lasts 600 s; a state blob is read as often as before', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-blob-pairing-'))
  try {
    const time = { now: 1_800_000_000_000 }
    const store = createBlobStore({ dir, clock: () => time.now })
    const pairing = pairingBlob()
    const id = toHex(sha256(pairing))
    assert.equal(store.put(id, { blob: pairing.toString('base64') }).status, 200)
    assert.deepEqual(readdirSync(dir), [`${id}.json`])
    assert.deepEqual(store.get(id), { status: 200, body: { blob: pairing.toString('base64') } })
    assert.deepEqual(codeOf(store.get(id)), [404, 'BLOB_NOT_FOUND'])
    assert.deepEqual([store.size(), store.stats().bytes, readdirSync(dir)], [0, 0, []])
    // A restart finds nothing of it.
    assert.deepEqual(codeOf(createBlobStore({ dir, clock: () => time.now }).get(id)), [404, 'BLOB_NOT_FOUND'])
    // One that is never read lasts its 600 seconds, and no longer.
    const other = pairingBlob()
    const otherId = toHex(sha256(other))
    assert.equal(store.put(otherId, { blob: other.toString('base64') }).status, 200)
    time.now += PAIRING_TTL_MS
    assert.deepEqual(codeOf(store.get(otherId)), [404, 'BLOB_NOT_FOUND'])
    assert.deepEqual(readdirSync(dir), [])
    // A state blob is read again and again, as before.
    const state = fresh()
    const blob = stateBlob(100)
    assert.equal(store.put(state.id, { token: state.token, version: 1, blob }).status, 200)
    for (let read = 0; read < 3; read++) assert.deepEqual(store.get(state.id), { status: 200, body: { blob, version: 1 } })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
