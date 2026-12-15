import assert = require('node:assert/strict')
import test = require('node:test')
import { readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { address } from '../testing/harness'
import { b32, BENCH_ESCROW, BENCH_FACTORY, BENCH_PROXY, benchLine, benchNote, benchOrder, createDriveBench } from '../testing/driveBench'
import { MAX_DRIVE_BLOCKS } from './driveEnvelope'
import { DRIVE_KEY_FILE, DRIVE_PREVIOUS_KEY_FILE, generateDriveKeyPair, loadDriveKeys, sealToDriveKey } from './driveSeal'

// Stage B, the driven exit: the intake of `POST /drive`, against a fake chain and the stand-in prover binary. A package is opened with the
// drive key, parsed strictly, checked by the binary's own word, screened like a payout, kept encrypted, and answered again as before.

const HOME = address(41)
const envelopeOf = (line: string, extra: Record<string, unknown> = {}) => ({ v: 1, package: line, plan: [{ slot_k: 0, not_before_height: 1_100 }], expires_height: 9_000, ...extra })
const codeOf = (answer: { status: number; body: Record<string, unknown> }) => [answer.status, answer.body.code, answer.body.kind]

test('a package is taken: 202 with its fingerprint, kept encrypted on disk, and the same envelope again is answered as before at no cost', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(1, HOME)] })
    assert.match(bench.driver.publicKey(), /^[0-9a-f]{64}$/)
    assert.equal(bench.driver.escrow(), undefined)
    const answer = await bench.offer(envelopeOf(line))
    assert.deepEqual(answer, { status: 202, body: { accepted: true, id: '0000000000000001', role: 'driver', until: 9_000 } })
    // The binary was asked once, at the node's reading of the chain (which it is told: --min-height), with the package on its standard input.
    const calls = bench.calls()
    assert.deepEqual(calls.map(call => [call.command, call.line, call.package_stdin, call.argv_has_package, call.min_height, call.height, call.snapshot_height, call.single_source]),
      [['notes', line, true, false, 1_000, 1_000, 1_000, true]])
    // Outside the encrypted store the package is in no file: the runtime directory holds the deployment file and the chain snapshot, both public.
    for (const name of readdirSync(join(bench.dir, 'runtime'))) assert.ok(!readFileSync(join(bench.dir, 'runtime', name), 'utf8').includes('driver-package'), name)
    // On disk: one file, and nothing of the package, its home or its fingerprint in it or in its name.
    const files = readdirSync(join(bench.dir, 'packages'))
    assert.equal(files.length, 1)
    const stored = readFileSync(join(bench.dir, 'packages', files[0]))
    for (const secret of [line, b32(1), 'driver-package', HOME, '0000000000000001']) assert.ok(!stored.includes(Buffer.from(secret)) && !files[0].includes(secret), secret.slice(0, 12))
    // In the node's memory: the package sealed, and nothing of its line in the entry (no member holds it in clear, as text or as bytes).
    const kept = bench.store.get('0000000000000001')!
    assert.deepEqual([Object.keys(kept.envelope).sort(), Buffer.isBuffer(kept.sealed)], [['expiresHeight', 'plan'], true])
    for (const secret of [line, b32(1), 'driver-package']) assert.ok(!kept.sealed.includes(Buffer.from(secret)) && !JSON.stringify({ ...kept, sealed: undefined }).includes(secret), secret.slice(0, 12))
    // Again, and again under a fresh sealing: as before, with no call of the binary and nothing spent.
    let spent = 0
    for (let round = 0; round < 3; round++) assert.deepEqual(await bench.offer(envelopeOf(line), undefined, () => { spent++; return undefined }), answer)
    assert.deepEqual([bench.calls().length, spent, bench.store.size()], [1, 0, 1])
    // The same package with another plan or expiry is not taken: the first stays.
    for (const other of [envelopeOf(line, { plan: [] }), envelopeOf(line, { expires_height: 9_001 })]) {
      const conflict = await bench.offer(other)
      assert.deepEqual([conflict.status, conflict.body.code, conflict.body.id], [409, 'PACKAGE_EXISTS', '0000000000000001'])
    }
    assert.equal(bench.store.get('0000000000000001')?.envelope.expiresHeight, 9_000)
    assert.equal(bench.calls().length, 1)
    // Nothing of it was logged, and the counters name no package.
    assert.deepEqual(bench.lines, [])
    assert.deepEqual(bench.counters(), { 'hops.drive.accepted.driver': 1, 'hops.drive.conflict': 2 })
  } finally { bench.close() }
})

test('what is not a sealed envelope of this node is refused before the chain or the binary is asked', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(1, HOME)] })
    const sealed = sealToDriveKey(bench.keys.current.publicKey, Buffer.from(JSON.stringify(envelopeOf(line))))
    for (const body of [undefined, {}, { v: 1 }, { v: 2, sealed: sealed.toString('base64') }, { v: 1, sealed: `${sealed.toString('base64')}!` }, { v: 1, sealed: sealed.toString('base64'), node: 'x' }]) {
      assert.deepEqual(codeOf(await bench.driver.offer(body)), [400, 'INVALID_REQUEST', undefined])
    }
    // Sealed to another node's key, or changed on its way.
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(line), generateDriveKeyPair().publicKey)), [400, 'INVALID_REQUEST', 'unsealable'])
    const tampered = Buffer.from(sealed)
    tampered[60] ^= 1
    assert.deepEqual(codeOf(await bench.driver.offer({ v: 1, sealed: tampered.toString('base64') })), [400, 'INVALID_REQUEST', 'unsealable'])
    // Sealed rightly, but not the envelope's form.
    for (const plaintext of ['not json', '[]', JSON.stringify({ ...envelopeOf(line), memo: 'x' }), JSON.stringify(envelopeOf(line, { plan: [{ slot_k: 0, not_before_height: 9_500 }] })),
      JSON.stringify(envelopeOf(`${line}\nsecond line`))]) {
      assert.deepEqual(codeOf(await bench.offer(plaintext)), [400, 'INVALID_REQUEST', 'envelope'])
    }
    assert.deepEqual([bench.calls().length, bench.store.size()], [0, 0])
  } finally { bench.close() }
})

test('the expiry: in the future and at most 28 days ahead; a standby that would act only after it is refused', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [] })
    for (const [expiry, kind] of [[999, 'expired'], [1_000, 'expired'], [1_000 + MAX_DRIVE_BLOCKS + 1, 'expires_height']] as const) {
      assert.deepEqual(codeOf(await bench.offer(envelopeOf(line, { expires_height: expiry, plan: [] }))), [400, 'INVALID_REQUEST', kind])
    }
    assert.equal(bench.calls().length, 0, 'refused before the binary is asked')
    assert.equal((await bench.offer(envelopeOf(line, { expires_height: 1_000 + MAX_DRIVE_BLOCKS, plan: [] }))).status, 202, 'exactly 28 days')
    // A standby: its height is the package's own; this node is told so.
    const standby = bench.vault(2, { standby_after_height: 3_000, notes: [] })
    assert.deepEqual((await bench.offer(envelopeOf(standby))).body, { accepted: true, id: '0000000000000002', role: 'standby', until: 9_000 })
    const late = bench.vault(3, { standby_after_height: 9_000, notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(late))), [400, 'INVALID_REQUEST', 'standby_height'])
  } finally { bench.close() }
})

test('what the binary refuses is refused (400), and a binary or a chain that gives no answer is 503: nothing is kept either way', async () => {
  const bench = await createDriveBench()
  try {
    // A text the binary does not take for a package.
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(benchLine(99)))), [400, 'INVALID_REQUEST', 'package'])
    const line = bench.vault(1, { notes: [benchNote(1, HOME)] })
    bench.world.notes_error = 'DRIVER_REFUSED'
    bench.writeWorld()
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(line))), [400, 'INVALID_REQUEST', 'package'])
    // Any other error of the binary is the node's own trouble (its snapshot, its files): not the client's package.
    for (const code of ['REPLAY', 'STATE', 'INVALID_ENCODING']) {
      bench.world.notes_error = code
      bench.writeWorld()
      const answer = await bench.offer(envelopeOf(line))
      assert.deepEqual([...codeOf(answer), answer.retryAfter], [503, 'DRIVE_UNAVAILABLE', 'prover_unavailable', 30], code)
    }
    delete bench.world.notes_error
    bench.writeWorld()
    // The chain away: at the height, and at the snapshot.
    bench.state.chainDown = true
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(line))), [503, 'DRIVE_UNAVAILABLE', 'chain_unavailable'])
    bench.state.chainDown = false
    // A node that is not active could not send a payment: the client asks another, and its envelope is not even opened.
    bench.state.gateOpen = false
    assert.deepEqual(codeOf(await bench.offer('never opened', generateDriveKeyPair().publicKey)), [503, 'DRIVE_UNAVAILABLE', 'node_inactive'])
    bench.state.gateOpen = true
    // A home that is no address of this chain, or the proxy itself.
    const elsewhere = bench.vault(4, { generations: [[0, address(41).replace('thor', 'maya')]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(elsewhere))), [400, 'INVALID_REQUEST', 'home'])
    const proxy = bench.vault(5, { generations: [[0, BENCH_PROXY]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(proxy))), [400, 'INVALID_REQUEST', 'home'])
    // A home the proxy pays nothing to (a module account THORNode refuses): every proof for it would be for nothing.
    const moduleAccount = address(77)
    bench.state.refusedRecipients = [moduleAccount]
    const refused = bench.vault(6, { generations: [[0, moduleAccount]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(refused))), [400, 'INVALID_REQUEST', 'home_refused'])
    assert.equal(bench.counters()['hops.drive.invalid.home_refused'], 1)
    assert.deepEqual([bench.store.size(), readdirSync(join(bench.dir, 'packages')).length], [0, 0])
    assert.equal((await bench.offer(envelopeOf(line))).status, 202, 'and the package is taken once all of it answers')
  } finally { bench.close() }
})

test('a package is taken only of a vault that exists and is made for one swap: every generation\'s header on chain, and of SLOW class 3', async () => {
  const bench = await createDriveBench()
  try {
    const header = (extra: Record<string, unknown> = {}) => ({ generation: 0, written: true, slow_class: 3, hd: b32(0x70), ...extra })
    // Keys no header stands for (anyone can make such a file): it would drive nothing and only fill the store.
    const junk = bench.vault(1, { headers: [header({ written: false })], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(junk))), [400, 'INVALID_REQUEST', 'header'])
    // Two generations, one of them not written.
    const half = bench.vault(2, { generations: [[0, HOME], [1, HOME]], headers: [header(), header({ generation: 1, written: false })], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(half))), [400, 'INVALID_REQUEST', 'header'])
    // A shorter SLOW class: a request filed by a holder would pay before a standby four weeks out acts.
    for (const slowClass of [0, 1, 2]) {
      const short = bench.vault(3 + slowClass, { headers: [header({ slow_class: slowClass })], notes: [] })
      assert.deepEqual(codeOf(await bench.offer(envelopeOf(short))), [400, 'INVALID_REQUEST', 'slow_class'], `class ${slowClass}`)
    }
    assert.deepEqual([bench.store.size(), bench.counters()['hops.drive.invalid.header'], bench.lines], [0, 2, []])
    // A binary that does not say (one built before it did): the node cannot check, takes nothing, and tells its operator once.
    const unsaid = bench.vault(7, { headers: null, notes: [] })
    for (let round = 0; round < 2; round++) {
      const answer = await bench.offer(envelopeOf(unsaid))
      assert.deepEqual([...codeOf(answer), answer.retryAfter], [503, 'DRIVE_UNAVAILABLE', 'prover_unavailable', 600])
    }
    assert.deepEqual([bench.store.size(), bench.lines.length], [0, 1])
    assert.match(bench.lines[0], /does not say whether a package's header is on chain/)
    const good = bench.vault(8, { headers: [header()], notes: [] })
    assert.equal((await bench.offer(envelopeOf(good))).status, 202)
  } finally { bench.close() }
})

test('one vault once: another package of a vault the node keeps (the same vault with another standby height) is not taken, and the first stays', async () => {
  const bench = await createDriveBench()
  try {
    const header = [{ generation: 0, written: true, slow_class: 3, hd: b32(0x71) }]
    const driver = bench.vault(1, { headers: header, notes: [benchNote(1, HOME)] })
    assert.deepEqual((await bench.offer(envelopeOf(driver))).body, { accepted: true, id: '0000000000000001', role: 'driver', until: 9_000 })
    // The same vault as a standby would hold it: another file, another fingerprint, the same header.
    const standby = bench.vault(2, { headers: header, standby_after_height: 3_000, notes: [benchNote(1, HOME)] })
    const second = await bench.offer(envelopeOf(standby))
    assert.deepEqual([second.status, second.body.code, second.body.kind, second.body.id], [409, 'PACKAGE_EXISTS', 'vault', '0000000000000001'])
    // A vault of several generations is the same vault by any one of them.
    const more = bench.vault(3, { generations: [[0, HOME], [1, HOME]], headers: [{ generation: 0, written: true, slow_class: 3, hd: b32(0x72) }, { generation: 1, written: true, slow_class: 3, hd: b32(0x71) }], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(more))), [409, 'PACKAGE_EXISTS', 'vault'])
    assert.deepEqual([bench.store.size(), bench.store.get('0000000000000001')?.role, readdirSync(join(bench.dir, 'packages')).length, bench.counters()['hops.drive.conflict_vault']], [1, 'driver', 1, 2])
    // The same after a restart.
    const again = await createDriveBench({ dir: bench.dir })
    assert.deepEqual(codeOf(await again.offer(envelopeOf(standby))), [409, 'PACKAGE_EXISTS', 'vault'])
    // The note is proved once a tick, not once per package.
    await again.tick(1_100)
    assert.equal(again.calls().filter(call => call.command === 'pay').length, 1)
    again.driver.stop()
  } finally { bench.close() }
})

test('a destination the screening refuses refuses the package: a listed home, and nothing of it is kept or logged', async () => {
  const listed = address(66)
  const bench = await createDriveBench({ flagged: new Set([listed]) })
  try {
    const line = bench.vault(1, { notes: [benchNote(1, listed)] })
    const answer = await bench.offer(envelopeOf(line))
    assert.deepEqual(codeOf(answer), [400, 'RECIPIENT_REFUSED', 'flagged'])
    // Two generations, one of them to a listed home: the whole package is refused.
    const two = bench.vault(2, { generations: [[0, HOME], [1, listed]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(two))), [400, 'RECIPIENT_REFUSED', 'flagged'])
    assert.equal(bench.store.size(), 0)
    assert.ok(!bench.lines.join('\n').includes(listed))
    assert.equal(bench.counters()['hops.drive.refused_destination'], 2)
  } finally { bench.close() }
})

test('an escrow home: the order is the package\'s own, only under the operator\'s factory, only when the factory\'s own address for the order is the home, and its destination is screened as a swap\'s is', async () => {
  const order = benchOrder()
  const escrows = [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]] as [[number, { order: Record<string, unknown>; factory: string; code_checksum: string }]]
  const bench = await createDriveBench({ escrowFactory: true, flagged: new Set(['bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq']) })
  const plain = await createDriveBench()
  try {
    assert.deepEqual(bench.driver.escrow(), { factory: BENCH_FACTORY, codeChecksum: b32(9) })
    // The package names its escrow (vault-core's word, printed by `driver notes`); the node keeps that order.
    const line = bench.vault(1, { escrows, notes: [benchNote(1, BENCH_ESCROW)] })
    assert.deepEqual((await bench.offer(envelopeOf(line))).body, { accepted: true, id: '0000000000000001', role: 'driver', until: 9_000 })
    assert.deepEqual(bench.store.get('0000000000000001')?.escrow, { factory: BENCH_FACTORY, created: false, creates: 0, swaps: 0, swapReturns: 0,
      order: { asset: 'BTC.BTC', destination: order.destination, minOutPer1e8: 150n, minPart: 200_000_000n, ownerKey: order.owner_key } })
    assert.deepEqual(bench.own, [], 'nothing is created at the intake')
    // An envelope cannot name an order: it is no member of the envelope, whatever it says.
    const calls = bench.calls().length
    for (const escrow of [{ factory: BENCH_FACTORY, order }, { factory: BENCH_FACTORY, order: benchOrder({ destination: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' }) }]) {
      assert.deepEqual(codeOf(await bench.offer(envelopeOf(bench.vault(2, { escrows, notes: [] , generations: [[0, BENCH_ESCROW]] }), { escrow }))), [400, 'INVALID_REQUEST', 'envelope'])
    }
    assert.equal(bench.calls().length, calls)
    // A home that is a contract without being the escrow the package names (a binary that names none, or names none for it): refused.
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(bench.vault(4, { escrows: [], generations: [[0, BENCH_ESCROW]], notes: [] })))), [400, 'INVALID_REQUEST', 'home_contract'])
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(bench.vault(5, { generations: [[0, BENCH_ESCROW]], notes: [] })))), [400, 'INVALID_REQUEST', 'home_contract'])
    // Another factory than the operator's (the node would send that contract a message), or another escrow code than the operator's: refused.
    const foreign = bench.vault(7, { escrows: [[0, { order, factory: address(7, 32), code_checksum: b32(9) }]], generations: [[0, BENCH_ESCROW]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(foreign))), [400, 'INVALID_REQUEST', 'escrow_factory'])
    const otherCode = bench.vault(16, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(8) }]], generations: [[0, BENCH_ESCROW]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(otherCode))), [400, 'INVALID_REQUEST', 'escrow_code'])
    // A home that is not the address the factory on chain creates this order's escrow at: a payment there would never be swapped.
    const wrongHome = bench.vault(8, { escrows, generations: [[0, address(8, 32)]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(wrongHome))), [400, 'INVALID_REQUEST', 'escrow_home'])
    const otherOrder = benchOrder({ destination: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' })
    const wrongOrder = bench.vault(9, { escrows: [[0, { order: otherOrder, factory: BENCH_FACTORY, code_checksum: b32(9) }]], generations: [[0, BENCH_ESCROW]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(wrongOrder))), [400, 'INVALID_REQUEST', 'escrow_home'])
    // An order the factory itself refuses.
    const badOrder = bench.vault(10, { escrows: [[0, { order: benchOrder({ asset: 'BAD.ASSET' }), factory: BENCH_FACTORY, code_checksum: b32(9) }]], generations: [[0, BENCH_ESCROW]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(badOrder))), [400, 'INVALID_REQUEST', 'escrow_order'])
    // NODE STEP 3: a factory whose escrow code predates errata E-107 cannot read an order's `from` (its parser refuses the unknown field): that
    // never clears, so the package is refused (400), not answered 503 as an outage the client would wait out. An order without `from` still goes.
    bench.state.factoryWithoutFrom = true
    const fromOrder = bench.vault(17, { escrows: [[0, { order: benchOrder({ from: 'THOR.TCY' }), factory: BENCH_FACTORY, code_checksum: b32(9) }]], generations: [[0, BENCH_ESCROW]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(fromOrder))), [400, 'INVALID_REQUEST', 'escrow_order'])
    assert.equal(bench.counters()['hops.drive.offer_chain_unavailable'] ?? 0, 0)
    bench.state.factoryWithoutFrom = false
    // An escrow next to another home, an escrow of another generation than the home's, two escrows: one swap has one escrow.
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(bench.vault(11, { escrows, generations: [[0, BENCH_ESCROW], [1, HOME]], notes: [] })))), [400, 'INVALID_REQUEST', 'escrow_generations'])
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(bench.vault(14, { escrows, generations: [[1, BENCH_ESCROW]], notes: [] })))), [400, 'INVALID_REQUEST', 'escrow_generations'])
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(bench.vault(15, { escrows: [escrows[0], [1, escrows[0][1]]], generations: [[0, BENCH_ESCROW]], notes: [] })))), [400, 'INVALID_REQUEST', 'escrow_generations'])
    // The order's destination on a list: refused like a listed home. (The bench's factory gives this order another address, so the home is that one.)
    const listedOrder = benchOrder({ destination: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' })
    const listed = bench.vault(12, { escrows: [[0, { order: listedOrder, factory: BENCH_FACTORY, code_checksum: b32(9) }]], generations: [[0, address(6, 32)]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(listed))), [400, 'RECIPIENT_REFUSED', 'flagged'])
    // A destination that is no address of its coin's chain cannot be screened: refused.
    const unreadable = benchOrder({ destination: 'notanaddressnotanaddressnotanaddress' })
    const unscreenable = bench.vault(13, { escrows: [[0, { order: unreadable, factory: BENCH_FACTORY, code_checksum: b32(9) }]], generations: [[0, address(6, 32)]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(unscreenable))), [400, 'RECIPIENT_REFUSED', 'unscreenable'])
    assert.equal(bench.store.size(), 1)
    assert.ok(!bench.lines.join('\n').includes('bc1q'), 'no destination in the log')
    // A node without a factory takes no package with an escrow home.
    const off = plain.vault(1, { escrows, notes: [benchNote(1, BENCH_ESCROW)] })
    assert.deepEqual(codeOf(await plain.offer(envelopeOf(off))), [400, 'INVALID_REQUEST', 'escrow_factory'])
  } finally { bench.close(); plain.close() }
})

test('quotas: the store\'s cap, the day\'s total, and a client\'s allowance (spent only where the binary is about to be asked)', async () => {
  const bench = await createDriveBench({ maxPackages: 3, perDay: 4 })
  try {
    const lines = [1, 2, 3, 4, 5, 6].map(seed => bench.vault(seed, { notes: [] }))
    let spent = 0
    const spend = () => { spent++; return undefined }
    for (const line of lines.slice(0, 3)) assert.equal((await bench.offer(envelopeOf(line), undefined, spend)).status, 202)
    assert.equal(spent, 3)
    // The store is full: 429, and the client's allowance is not touched.
    const full = await bench.offer(envelopeOf(lines[3]), undefined, spend)
    assert.deepEqual([...codeOf(full), full.retryAfter, spent], [429, 'BUSY', 'package_store_full', 600, 3])
    // Packages past their expiry with nothing of their vault left to pay home leave at the loop's next look: that makes room. Then the day's total is the bound.
    assert.deepEqual(await bench.tick(9_001), { outcome: 'ran', looked: 3, paid: 0, swapped: 0, done: 3 })
    assert.equal((await bench.offer(envelopeOf(lines[3], { expires_height: 20_000, plan: [] }), undefined, spend)).status, 202)
    assert.equal(bench.store.size(), 1)
    const day = await bench.offer(envelopeOf(lines[4], { expires_height: 20_000, plan: [] }), undefined, spend)
    assert.deepEqual([...codeOf(day), day.retryAfter, spent], [429, 'BUSY', 'package_quota_total', 3_600, 4])
    // The next UTC day it is taken again; a client past its allowance is answered what the router says, and the binary is not asked.
    bench.state.now += 86_400_000
    const calls = bench.calls().length
    const refusal = { status: 429, body: { error: 'x', code: 'BUSY', kind: 'drive_allowance' }, retryAfter: 600 }
    assert.deepEqual(await bench.offer(envelopeOf(lines[4], { expires_height: 20_000, plan: [] }), undefined, () => refusal), refusal)
    assert.equal(bench.calls().length, calls)
    assert.equal((await bench.offer(envelopeOf(lines[4], { expires_height: 20_000, plan: [] }), undefined, spend)).status, 202)
  } finally { bench.close() }
})

test('after a rotation of the drive key an envelope sealed to the old key still opens while its file is there; the packages kept stay', async () => {
  const first = await createDriveBench()
  const dir = first.dir
  try {
    const line = first.vault(1, { notes: [] })
    assert.equal((await first.offer(envelopeOf(line))).status, 202)
    const oldKey = first.keys.current.publicKey
    first.driver.stop()
    // The operator's rotation, with the node stopped.
    renameSync(join(dir, 'keys', DRIVE_KEY_FILE), join(dir, 'keys', DRIVE_PREVIOUS_KEY_FILE))
    const second = await createDriveBench({ dir })
    assert.notEqual(second.driver.publicKey(), Buffer.from(oldKey).toString('hex'), 'a new drive_key')
    assert.equal(second.store.size(), 1, 'the package kept lies under the store key, not the drive key')
    const other = second.vault(2, { notes: [] })
    assert.equal((await second.offer(envelopeOf(other), oldKey)).status, 202, 'sealed a moment before the rotation')
    assert.equal((await second.offer(envelopeOf(second.vault(3, { notes: [] })))).status, 202, 'sealed to the new key')
    second.driver.stop()
    rmSync(join(dir, 'keys', DRIVE_PREVIOUS_KEY_FILE))
    const third = await createDriveBench({ dir })
    assert.deepEqual(codeOf(await third.offer(envelopeOf(third.vault(4, { notes: [] })), oldKey)), [400, 'INVALID_REQUEST', 'unsealable'])
    assert.equal(third.store.size(), 3)
    assert.deepEqual(loadDriveKeys(join(dir, 'keys')).current.publicKey, third.keys.current.publicKey)
    third.driver.stop()
  } finally { first.close() }
})
