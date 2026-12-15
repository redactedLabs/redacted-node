import assert = require('node:assert/strict')
import test = require('node:test')
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelayMetrics } from '../../v2/metrics'
import { address } from '../testing/harness'
import { DrivePlan } from './driveEnvelope'
import { sealAtRest } from './driveSeal'
import { createDriveStore, DrivePackage, lineHashOf } from './driveStore'

// Stage B, the driven exit: the store of driver packages. Encrypted at rest under the node's own key, one file a package, read back
// after a restart, capped, a package gone when the loop removes it (the store drops nothing by height: drive.ts decides at a package's expiry).

const hex = (seed: number) => seed.toString(16).padStart(2, '0').repeat(32)
const SCOPE = 'hops-localnet-1/thor1proxy'
const KEY = Buffer.alloc(32, 0x5c)
const HOME = address(41)
const OWNER_KEY = Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 0x11)]).toString('base64')
/** A package line with a secret a file must never show, and a home an operator's disk must not name. */
const lineOf = (seed: number) => `{"version":"hops/v1/driver-package","sk":"${hex(seed)}","generations":[{"generation":0,"home":"${HOME}"}]}`
const planOf = (seed: number, expiresHeight = 9_000): DrivePlan =>
  ({ plan: [{ slotK: 0, notBeforeHeight: 1_100 }, { cmHint: hex(200 + seed), slotK: 1, notBeforeHeight: 1_200 }], expiresHeight })
/**
 * A package's record as the intake makes it: its line sealed for its own file, under this test's key. `line`: the line of another seed (the same
 * package under another fingerprint); `scope`: for another deployment's store.
 */
const packageOf = (seed: number, extra: Partial<DrivePackage> & { line?: number; scope?: string } = {}): DrivePackage => {
  const { line = seed, scope = SCOPE, ...rest } = extra
  const fingerprint = seed.toString(16).padStart(16, '0')
  const text = Buffer.from(lineOf(line))
  return { fingerprint, lineHash: lineHashOf(text), sealed: createDriveStore({ key: KEY, scope, prefix: 'thor' }).seal(fingerprint, text), envelope: planOf(seed), role: 'driver', standbyAfterHeight: 0,
    homes: [HOME], vault: [hex(0x80 + (seed % 100))], addedHeight: 1_000, notes: {}, redirects: {}, ...rest }
}
const withDir = (run: (dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-store-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
const open = (dir: string | undefined, extra: Partial<Parameters<typeof createDriveStore>[0]> = {}) => createDriveStore({ ...(dir ? { dir } : {}), key: KEY, scope: SCOPE, prefix: 'thor', ...extra })

test('encrypted at rest: no file holds a byte of the package, its home or its plan in clear; mode 0600, times 0, a name that says nothing', () => withDir(dir => {
  const store = open(dir)
  const entry = packageOf(1, { escrow: { factory: address(5, 32), order: { asset: 'BTC.BTC', destination: 'bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3', minOutPer1e8: 150n, minPart: 5n, ownerKey: OWNER_KEY }, created: false, creates: 0, swaps: 0, swapReturns: 0 } })
  assert.equal(store.add(entry), 'added')
  entry.notes[hex(9)] = { notBefore: 1_100, entry: 0, state: 'waiting', openUntil: 1_320 }
  store.save(entry.fingerprint)
  const files = readdirSync(dir)
  assert.equal(files.length, 1)
  assert.match(files[0], /^[0-9a-f]{64}\.pkg$/)
  assert.ok(!files[0].includes(entry.fingerprint), 'the name is a hash, not the fingerprint')
  const bytes = readFileSync(join(dir, files[0]))
  assert.ok(bytes.subarray(0, 10).equals(Buffer.from('HOPSDRIVE1')))
  for (const secret of [lineOf(1), hex(1), 'driver-package', HOME, entry.fingerprint, 'bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3', 'BTC.BTC', address(5, 32), hex(9), hex(201), 'not_before', SCOPE]) {
    assert.ok(!bytes.includes(Buffer.from(secret)), `the file shows ${secret.slice(0, 16)}`)
    assert.ok(!bytes.includes(Buffer.from(secret).toString('base64').slice(0, 16)), 'nor in base64')
    assert.ok(!bytes.includes(Buffer.from(secret).toString('hex').slice(0, 16)), 'nor in hex')
  }
  const stat = statSync(join(dir, files[0]))
  assert.equal(stat.mode & 0o777, 0o600)
  assert.equal(stat.mtimeMs, 0, 'a copy of the directory does not date a swap')
  assert.equal(statSync(dir).mode & 0o077, 0)
  // Every write is under a new nonce: the same record never gives the same file.
  store.save(entry.fingerprint)
  assert.notDeepEqual(readFileSync(join(dir, files[0])), bytes)
}))

test('a restart reads the packages back, each with what was done to its notes', () => withDir(dir => {
  const lines: string[] = []
  const store = open(dir, { log: line => lines.push(line) })
  const one = packageOf(1)
  // A relative plan (an entry of each form) and a standby's offset are kept as they came.
  const two = packageOf(2, { role: 'standby', standbyAfterHeight: 4_000, homes: [HOME, address(42)], last: 'relay:busy',
    envelope: { plan: [{ slotK: 0, afterBlocks: 30 }, { cmHint: hex(202), slotK: 1, notBeforeHeight: 1_200 }], expiresHeight: 9_000, standbyAfterBlocks: 600 },
    escrow: { factory: address(5, 32), order: { asset: 'ETH.ETH', destination: '0x000000000000000000000000000000000000dEaD', minOutPer1e8: 7n, minPart: 9n, ownerKey: OWNER_KEY }, created: true, creates: 1, swaps: 2, swapHeight: 1_230, swapMark: '2/300', swapReturns: 1 } })
  assert.deepEqual([store.add(one), store.add(two)], ['added', 'added'])
  one.notes[hex(9)] = { notBefore: 1_100, entry: 0, admitted: 1_070, seq: 0, state: 'sent', txHash: 'AB'.repeat(32), sentHeight: 1_101 }
  one.notes[hex(10)] = { notBefore: 0, state: 'waiting', openUntil: 1_400 }
  one.notes[hex(11)] = { notBefore: 1_200, entry: 1, state: 'done' }
  one.redirects['7'] = { state: 'sent', txHash: 'CD'.repeat(32), sentHeight: 1_150 }
  one.redirects['12'] = { state: 'waiting', openUntil: 1_180 }
  store.save(one.fingerprint)
  assert.deepEqual(lines, [], 'nothing is said at the first start')
  const again = open(dir, { log: line => lines.push(line) })
  assert.equal(again.size(), 2)
  assert.deepEqual(again.get(one.fingerprint), one)
  assert.deepEqual(again.get(two.fingerprint), two)
  assert.equal(again.byLine(lineHashOf(Buffer.from(lineOf(2))))?.fingerprint, two.fingerprint)
  assert.equal(again.byLine(lineHashOf(Buffer.from(lineOf(3)))), undefined)
  assert.deepEqual(lines, ['HOPS node: 2 driver package(s) read back after the restart'])
  assert.ok(!lines.join('\n').includes(one.fingerprint) && !lines.join('\n').includes(HOME), 'no package is named in the log')
  // A package removed is gone from the disk, and stays gone.
  again.remove(one.fingerprint)
  assert.deepEqual([again.size(), readdirSync(dir).length, open(dir).size()], [1, 1, 1])
  // Without a directory (tests) the packages live in memory.
  const memory = open(undefined)
  assert.equal(memory.add(packageOf(4)), 'added')
  assert.deepEqual(memory.get(packageOf(4).fingerprint)?.envelope, planOf(4))
}))

test('in memory as on disk the package is kept sealed only: it is opened for one call into a buffer that is wiped when the call has ended, and a record whose package does not open is no package', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-store-'))
  try {
    const store = open(dir)
    const entry = packageOf(1)
    store.add(entry)
    // What the store holds of the package in this process: nothing of the line in clear, in any member of the entry.
    const kept = store.get(entry.fingerprint)!
    const inMemory = Buffer.concat([kept.sealed, Buffer.from(JSON.stringify({ ...kept, sealed: kept.sealed.toString('base64') }))])
    for (const secret of [lineOf(1), hex(1), 'driver-package']) {
      for (const form of [Buffer.from(secret), Buffer.from(Buffer.from(secret).toString('base64').slice(0, 16)), Buffer.from(Buffer.from(secret).toString('hex').slice(0, 16))]) assert.ok(!inMemory.includes(form), secret.slice(0, 16))
    }
    // One call: the line, as bytes; when the call has ended the buffer holds nothing of it, also when the call failed.
    let seen: Buffer | undefined
    assert.equal(await store.withPackage(kept, async line => { seen = line; return line.toString() }), lineOf(1))
    assert.ok(seen!.every(byte => byte === 0), 'wiped after the call')
    await assert.rejects(store.withPackage(kept, async line => { seen = line; throw new Error('the prover gave no answer') }), /no answer/)
    assert.ok(seen!.every(byte => byte === 0), 'and after a call that failed')
    // The same after a restart, from the file alone.
    const again = open(dir)
    assert.equal(await again.withPackage(again.get(entry.fingerprint)!, async line => line.toString()), lineOf(1))
    // A sealed line is bound to its package: another package's does not open under this one's name, and a changed one neither.
    const other = packageOf(2)
    await assert.rejects(store.withPackage({ fingerprint: entry.fingerprint, sealed: other.sealed }, async line => line.toString()), /does not open/)
    const changed = Buffer.from(kept.sealed)
    changed[changed.length - 1] ^= 1
    await assert.rejects(store.withPackage({ fingerprint: entry.fingerprint, sealed: changed }, async line => line.toString()), /does not open/)
    // A record on disk whose package is another package's (or names another line) is not read back as a package; the file stays.
    const forged = open(dir)
    forged.add({ ...packageOf(3), sealed: other.sealed })
    forged.add({ ...packageOf(4), lineHash: hex(0x44) })
    const metrics = createRelayMetrics()
    const reread = open(dir, { metrics })
    assert.deepEqual([reread.size(), reread.get(packageOf(3).fingerprint), reread.get(packageOf(4).fingerprint), readdirSync(dir).length, metrics.flush().counters['hops.drive.store.unreadable']], [1, undefined, undefined, 3, 2])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('one package once, and a cap; nothing leaves by height', () => withDir(dir => {
  const store = open(dir, { maxPackages: 3 })
  assert.equal(store.add(packageOf(1)), 'added')
  // The same package again (by its fingerprint, or by its line under another fingerprint) is not a second one.
  assert.equal(store.add(packageOf(1)), 'exists')
  assert.equal(store.add(packageOf(77, { line: 1 })), 'exists')
  // Another package of the same vault (one of its headers' Hd is one a kept package names): one vault once, and the first stays.
  assert.equal(store.add(packageOf(78, { vault: [hex(0x99), packageOf(1).vault[0]] })), 'exists')
  assert.deepEqual([store.byVault([hex(0x98), packageOf(1).vault[0]])?.fingerprint, store.byVault([hex(0x98)]), store.get(packageOf(78).fingerprint)], [packageOf(1).fingerprint, undefined, undefined])
  assert.equal(store.add(packageOf(2, { envelope: planOf(2, 5_000) })), 'added')
  assert.equal(store.add(packageOf(3, { envelope: planOf(3, 5_001) })), 'added')
  assert.ok(store.full())
  assert.equal(store.add(packageOf(4)), 'full')
  assert.equal(readdirSync(dir).length, 3, 'a package that is not taken leaves no file')
  // A package past its expiry is still there after a restart: only the loop, with a reading of the chain, lets it go.
  assert.equal(open(dir, { maxPackages: 3 }).get(packageOf(2).fingerprint)?.envelope.expiresHeight, 5_000)
  assert.equal('sweep' in store, false)
  // The vault is known after a restart, and free again when its package has left.
  assert.equal(open(dir, { maxPackages: 3 }).byVault(packageOf(2).vault)?.fingerprint, packageOf(2).fingerprint)
  store.remove(packageOf(2).fingerprint)
  assert.deepEqual([store.size(), store.full(), readdirSync(dir).length, store.get(packageOf(2).fingerprint), store.byVault(packageOf(2).vault)], [2, false, 2, undefined, undefined])
  assert.equal(store.add(packageOf(4)), 'added')
  assert.throws(() => open(dir, { maxPackages: 0 }))
  assert.throws(() => open(dir, { key: Buffer.alloc(31) }))
}))

test('the store deletes no file it did not write: one this node\'s key does not open, and one that opens and is no record this build reads, are left alone and counted', () => withDir(dir => {
  const store = open(dir)
  store.add(packageOf(1))
  store.add(packageOf(2))
  const [first, second] = readdirSync(dir).sort()
  // Another store key (the operator put another key file in place): nothing opens, nothing is deleted, nothing is driven.
  const lines: string[] = []
  const metrics = createRelayMetrics()
  const other = open(dir, { key: Buffer.alloc(32, 0x77), metrics, log: line => lines.push(line) })
  assert.deepEqual([other.size(), readdirSync(dir).length], [0, 2])
  assert.equal(metrics.flush().counters['hops.drive.store.unopened'], 2)
  assert.match(lines[0], /2 file\(s\) left alone that this node's store key does not open/)
  // With the right key again they are back.
  assert.equal(open(dir).size(), 2)
  // A file under another file's name does not open (its name is bound into it), a cut or changed one neither: left alone.
  copyFileSync(join(dir, first), join(dir, 'ab'.repeat(32) + '.pkg'))
  const cut = readFileSync(join(dir, second))
  writeFileSync(join(dir, second), cut.subarray(0, cut.length - 1))
  assert.deepEqual([open(dir).size(), readdirSync(dir).length], [1, 3])
  // Another deployment's record under this key: it opens, it is not this node's to drive, and it stays (the node that wrote it reads it again).
  rmSync(dir, { recursive: true })
  const elsewhere = open(dir, { scope: 'thorchain-1/thor1other' })
  elsewhere.add(packageOf(5, { scope: 'thorchain-1/thor1other' }))
  assert.equal(readdirSync(dir).length, 1)
  const mine = createRelayMetrics()
  const said: string[] = []
  assert.equal(open(dir, { metrics: mine, log: line => said.push(line) }).size(), 0)
  assert.equal(mine.flush().counters['hops.drive.store.unreadable'], 1)
  assert.equal(readdirSync(dir).length, 1)
  assert.deepEqual(said, ['HOPS node: 0 driver package(s) read back after the restart, 1 file(s) left alone that open under this node\'s store key and are no record this build reads (another build\'s or another deployment\'s; they are not driven)'])
  assert.equal(open(dir, { scope: 'thorchain-1/thor1other' }).size(), 1, 'and its own store has it back')
  // A temporary file of a write that died is removed, and whatever else lies there is not touched.
  const kept = readdirSync(dir)
  writeFileSync(join(dir, `${'cd'.repeat(32)}.pkg.tmp`), 'half a record')
  writeFileSync(join(dir, 'notes.txt'), 'the operator\'s own')
  open(dir)
  assert.deepEqual(readdirSync(dir).sort(), [...kept, 'notes.txt'].sort())
}))

test('a record of another build\'s form is left alone and counted (a rollback, an upgrade); and no record is written that the reader would not take', () => withDir(dir => {
  const store = open(dir)
  const entry = packageOf(1)
  assert.equal(store.add(entry), 'added')
  // What the reader takes: 256 note records. One more is not written (the caller is told), and the file on disk stays the last good one.
  for (let index = 0; index < 256; index++) entry.notes[index.toString(16).padStart(64, '0')] = { notBefore: 0, state: 'waiting' }
  store.save(entry.fingerprint)
  assert.equal(Object.keys(open(dir).get(entry.fingerprint)!.notes).length, 256)
  entry.notes['f'.repeat(64)] = { notBefore: 0, state: 'waiting' }
  assert.throws(() => store.save(entry.fingerprint), /beyond the store's bounds/)
  assert.equal(Object.keys(open(dir).get(entry.fingerprint)!.notes).length, 256, 'the record on disk is still the one the reader takes')
  delete entry.notes['f'.repeat(64)]
  for (let id = 0; id < 257; id++) entry.redirects[String(id)] = { state: 'waiting' }
  assert.throws(() => store.save(entry.fingerprint), /beyond the store's bounds/)
  // A record under this key in a form this build does not read (here: a later version of the file): it stays, is counted, and is not driven.
  const [name] = readdirSync(dir)
  const record = Buffer.from(JSON.stringify({ v: 99, scope: SCOPE, fingerprint: entry.fingerprint, something: 'a later build\'s' }))
  writeFileSync(join(dir, name), Buffer.concat([Buffer.from('HOPSDRIVE1'), sealAtRest(KEY, record, Buffer.concat([Buffer.from('HOPSDRIVE1'), Buffer.from(name)]))]))
  const metrics = createRelayMetrics()
  const again = open(dir, { metrics })
  assert.deepEqual([again.size(), readdirSync(dir), metrics.flush().counters['hops.drive.store.unreadable']], [0, [name], 1])
  // The same package handed over again takes its place.
  assert.equal(again.add(packageOf(1)), 'added')
  assert.deepEqual([readdirSync(dir), open(dir).size()], [[name], 1])
}))
