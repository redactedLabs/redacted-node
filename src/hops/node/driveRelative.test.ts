import assert = require('node:assert/strict')
import test = require('node:test')

import { address } from '../testing/harness'
import { b32, Bench, benchNote, createDriveBench, RUNE } from '../testing/driveBench'
import { MAX_AFTER_BLOCKS } from './driveEnvelope'

/**
 * Stage B, the driven exit: the plan relative to admission (`after_blocks`, `standby_after_blocks`; the feature `drive_relative_plan`). A swap
 * may stay armed for days: a note's time counts from its own admission, which every node reads the same from the chain's notes feed, so the
 * times spread from the deposit whenever it comes, and a driver and its standby agree on them without a word to each other.
 */
const HOME = address(41)
const FP = (seed: number) => seed.toString(16).padStart(16, '0')
const envelopeOf = (line: string, extra: Record<string, unknown> = {}) => ({ v: 1, package: line, plan: [], expires_height: 9_000, ...extra })
const codeOf = (answer: { status: number; body: Record<string, unknown> }) => [answer.status, answer.body.code, answer.body.kind]
const take = async (bench: Bench, line: string, extra: Record<string, unknown> = {}) => assert.deepEqual(codeOf(await bench.offer(envelopeOf(line, extra))), [202, undefined, undefined])
/** Ticks every block from `from` to `to`; the height each note's payment went out at, by its nullifier. */
const paidAt = async (bench: Bench, from: number, to: number, into: Record<string, number> = {}) => {
  for (let height = from; height <= to; height++) {
    const before = bench.sent.length
    await bench.tick(height)
    for (const withdraw of bench.sent.slice(before)) into[(withdraw.nullifiers as string[])[0]] = height
  }
  return into
}
const RELATIVE = [{ slot_k: 0, after_blocks: 30 }, { slot_k: 1, after_blocks: 200 }, { slot_k: 2, after_blocks: 75 }]

test('a deposit admitted long after the hand-over is paid by the offsets from its admission, not in one burst; the same plan in absolute heights is one burst', async () => {
  const bench = await createDriveBench()
  try {
    // Handed over at 1,000 with the page closed; the deposit comes 3,000 blocks later (five hours), its return is admitted at 4,000.
    const line = bench.vault(1, { notes: [] })
    await take(bench, line, { plan: RELATIVE })
    const old = bench.vault(2, { notes: [] })
    await take(bench, old, { plan: [{ slot_k: 0, not_before_height: 1_030 }, { slot_k: 1, not_before_height: 1_200 }, { slot_k: 2, not_before_height: 1_075 }] })
    for (let height = 1_000; height < 4_000; height += 20) await bench.tick(height)
    assert.equal(bench.sent.length, 0)
    bench.world.vaults[line].notes = [5, 6, 7].map(seed => benchNote(seed, HOME, { admitted: 4_000 }))
    bench.world.vaults[old].notes = [15, 16, 17].map(seed => benchNote(seed, address(42), { admitted: 4_000 }))
    bench.writeWorld()
    const paid = await paidAt(bench, 4_000, 4_210)
    // The relative plan: each note at its admission plus its entry's offset (the entries in the plan's order over the notes in leaf order).
    assert.deepEqual([paid[b32(105)], paid[b32(107)], paid[b32(106)]], [4_030, 4_075, 4_200])
    const record = bench.store.get(FP(1))!.notes[b32(6)]
    assert.deepEqual([record.admitted, record.notBefore, record.entry, record.seq, record.sentHeight], [4_000, 4_200, 1, 1, 4_200])
    // The absolute plan, drawn at the hand-over: every height had passed when the notes came, so they leave one after the other at once.
    const burst = [paid[b32(115)], paid[b32(116)], paid[b32(117)]]
    assert.ok(burst.every(height => height !== undefined) && Math.max(...burst) - Math.min(...burst) <= 2 && Math.max(...burst) <= 4_022, `a burst right after admission: ${burst}`)
    assert.deepEqual(bench.lines, [])
  } finally { bench.close() }
})

test('a driver and a standby give each note the same time from two readings of the chain: the driver as the notes come, the standby from one look much later', async () => {
  const driver = await createDriveBench()
  const standby = await createDriveBench()
  try {
    const plan = [{ slot_k: 0, after_blocks: 400 }, { cm_hint: b32(7), slot_k: 3, after_blocks: 900 }, { slot_k: 1, after_blocks: 650 }]
    const first = driver.vault(1, { notes: [] })
    await take(driver, first, { plan })
    const second = standby.vault(1, { fingerprint: FP(9), standby_after_height: 1_200, notes: [] })
    await take(standby, second, { plan, standby_after_blocks: 5_000 })
    // The chain: two returns into the vault, admitted at 2,000 (leaves 5 and 6) and at 2,500 (leaves 7 and 8), and a change note at 2,400 the
    // driver's own payment of a part made (leaf 9 comes with it in the driver's world; the standby reads it from the chain as a change note).
    const notes = [benchNote(5, HOME, { admitted: 2_000, amount: (150n * RUNE).toString() }), benchNote(6, HOME, { admitted: 2_000 }), benchNote(7, HOME, { admitted: 2_500 }), benchNote(8, HOME, { admitted: 2_500 })]
    // The driver sees them as they are admitted, over many looks.
    for (let height = 1_000; height <= 3_000; height++) {
      if (height === 2_000) { driver.world.vaults[first].notes.push(notes[0], notes[1]); driver.writeWorld() }
      if (height === 2_500) { driver.world.vaults[first].notes.push(notes[2], notes[3]); driver.writeWorld() }
      await driver.tick(height)
    }
    // The standby reads the vault once, at 3,000, when all of it is on the chain: the same leaves, some of them spent by the driver by then.
    standby.world.vaults[second].notes = JSON.parse(JSON.stringify(driver.world.vaults[first].notes))
    standby.writeWorld()
    await standby.tick(3_000)
    const times = (bench: Bench, fingerprint: string) => Object.fromEntries(Object.entries(bench.store.get(fingerprint)!.notes).map(([cm, record]) => [cm, [record.admitted, record.notBefore, record.entry, record.seq]]))
    assert.deepEqual(times(standby, FP(9)), times(driver, FP(1)))
    // What they agree on: leaf 5 the first entry (2,000 + 400), leaf 6 the next without a hint (2,000 + 650), leaf 7 the entry that names it
    // (2,500 + 900), leaf 8 beyond the plan's entries the first again (2,500 + 400), and the rest of the note paid in part at once.
    const rest = driver.world.vaults[first].notes.find(note => note.change)!
    assert.deepEqual(times(driver, FP(1)), { [b32(5)]: [2_000, 2_400, 0, 0], [b32(6)]: [2_000, 2_650, 2, 1], [b32(7)]: [2_500, 3_400, 1, undefined], [b32(8)]: [2_500, 2_900, 0, 2],
      [rest.cm]: [2_400, 0, undefined, undefined] })
    assert.equal(rest.admitted, 2_400)
    // The driver has paid what was due by 3,000; the standby has sent nothing: its time for each note is the note's admission plus 5,000.
    assert.deepEqual([driver.sent.length, standby.sent.length], [4, 0])
  } finally { driver.close(); standby.close() }
})

test('a standby with standby_after_blocks pays a note still unspent that long after the note\'s admission, and not before: not at its absolute height, not for a SLOW request, not a note the driver paid', async () => {
  const bench = await createDriveBench()
  try {
    // Its absolute standby height, 1,500, is long past when the deposit comes: with the height alone it would pay with the driver, note for note.
    const line = bench.vault(1, { standby_after_height: 1_500, notes: [] })
    await take(bench, line, { plan: RELATIVE, standby_after_blocks: 600 })
    assert.equal(bench.store.get(FP(1))?.role, 'standby')
    const looksBefore = bench.calls().filter(call => call.command === 'notes').length
    for (let height = 1_000; height < 4_000; height++) await bench.tick(height)
    // Read from the hand-over on, every 100 blocks (the leaf's height is on the chain whenever it looks).
    assert.equal(bench.calls().filter(call => call.command === 'notes').length - looksBefore, 30)
    bench.world.vaults[line].notes = [benchNote(5, HOME, { admitted: 4_000 }), benchNote(6, HOME, { admitted: 4_000, slow_request: { nf: b32(106), recipient: address(99), release: 440_000 } }), benchNote(7, HOME, { admitted: 4_050 })]
    bench.writeWorld()
    const paid = await paidAt(bench, 4_000, 4_599)
    assert.deepEqual([paid, bench.sent.length], [{}, 0], 'nothing before admission + 600: the driver\'s offsets (30, 200, 75) and the SLOW request are the driver\'s to act on')
    // The driver paid the first note at its time.
    bench.world.vaults[line].notes[0] = benchNote(5, HOME, { admitted: 4_000, status: { state: 'spent', kind: 'fast1', height: 4_030, child: null }, payable: false })
    bench.writeWorld()
    await paidAt(bench, 4_600, 4_700, paid)
    assert.deepEqual(paid, { [b32(106)]: 4_600, [b32(107)]: 4_650 }, 'what is left, each at its own admission + 600')
    assert.equal(bench.counters()['hops.drive.slow_request_ended'], 1)
    // Past the package's expiry everything payable leaves at once, as for every package: a note admitted five blocks before it does not wait its 40.
    const late = bench.vault(2, { standby_after_height: 4_740, notes: [] })
    await take(bench, late, { expires_height: 4_750, standby_after_blocks: 40 })
    await paidAt(bench, 4_701, 4_744)
    bench.world.vaults[late].notes = [benchNote(8, address(42), { admitted: 4_745 })]
    bench.writeWorld()
    assert.deepEqual(await paidAt(bench, 4_745, 4_760), { [b32(108)]: 4_751 })
  } finally { bench.close() }
})

test('a standby without standby_after_blocks acts from the package\'s absolute height, as before, and then by the plan: a relative entry from the note\'s admission', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { standby_after_height: 1_300, notes: [benchNote(5, HOME, { admitted: 1_100 }), benchNote(6, HOME, { admitted: 1_290 })] })
    await take(bench, line, { plan: [{ slot_k: 0, after_blocks: 50 }, { slot_k: 1, after_blocks: 80 }] })
    const paid = await paidAt(bench, 1_000, 1_400)
    assert.deepEqual(paid, { [b32(105)]: 1_301, [b32(106)]: 1_370 }, 'the first at once when its height has passed (1,100 + 50 is long ago), the second at 1,290 + 80')
  } finally { bench.close() }
})

test('a second return into the vault takes the same offsets from its own admission; under a plan of absolute heights it is paid at once', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME, { admitted: 2_000 }), benchNote(6, HOME, { admitted: 2_000 })] })
    await take(bench, line, { plan: [{ slot_k: 0, after_blocks: 30 }, { slot_k: 1, after_blocks: 90 }] })
    const absolute = bench.vault(2, { notes: [benchNote(15, address(42), { admitted: 2_000 })] })
    await take(bench, absolute, { plan: [{ slot_k: 0, not_before_height: 2_030 }] })
    const paid = await paidAt(bench, 2_000, 2_100)
    assert.deepEqual(paid, { [b32(105)]: 2_030, [b32(106)]: 2_090, [b32(115)]: 2_030 })
    // A second send to the same pay-in, days later: its return is admitted at 5,000, three notes this time.
    const again = await paidAt(bench, 4_950, 4_999)
    bench.world.vaults[line].notes.push(...[8, 9, 10].map(seed => benchNote(seed, HOME, { admitted: 5_000 })))
    bench.world.vaults[absolute].notes.push(benchNote(18, address(42), { admitted: 5_000 }))
    bench.writeWorld()
    await paidAt(bench, 5_000, 5_200, again)
    // The offsets again, in the plan's order, from the second return's own admission: 5,030 and 5,090, and the third note the first offset once more.
    assert.deepEqual(Object.values(bench.store.get(FP(1))!.notes).map(record => [record.entry, record.seq, record.admitted, record.notBefore]),
      [[0, 0, 2_000, 2_030], [1, 1, 2_000, 2_090], [0, 2, 5_000, 5_030], [1, 3, 5_000, 5_090], [0, 4, 5_000, 5_030]])
    // A package whose notes are all spent is looked at every 100 blocks (here at 4,950 and 5,050), so the second return is found within that:
    // a time that has passed by then is paid when it is found (one proof a package a tick), a later one at its height.
    assert.deepEqual([again[b32(108)], again[b32(110)], again[b32(109)]], [5_050, 5_051, 5_090])
    // Under the plan of absolute heights there is nothing to give it: at once when it is found.
    assert.equal(again[b32(118)], 5_050)
  } finally { bench.close() }
})

test('a restart keeps the base: the note\'s admission and its time are on the package\'s record, and are the same again from the chain', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME, { admitted: 2_000 }), benchNote(6, HOME, { admitted: 2_000 })] })
    await take(bench, line, { plan: [{ slot_k: 0, after_blocks: 300 }, { slot_k: 1, after_blocks: 500 }] })
    await bench.tick(2_001)
    const before = JSON.stringify(bench.store.get(FP(1))?.notes)
    assert.deepEqual(bench.store.get(FP(1))?.notes[b32(5)], { notBefore: 2_300, entry: 0, admitted: 2_000, seq: 0, state: 'waiting' })
    bench.driver.stop()
    const again = await createDriveBench({ dir: bench.dir })
    assert.equal(JSON.stringify(again.store.get(FP(1))?.notes), before)
    assert.deepEqual(again.store.get(FP(1))?.envelope.plan, [{ slotK: 0, afterBlocks: 300 }, { slotK: 1, afterBlocks: 500 }])
    const paid = await paidAt(again, 2_250, 2_510)
    assert.deepEqual(paid, { [b32(105)]: 2_300, [b32(106)]: 2_500 })
    again.driver.stop()
  } finally { bench.close() }
})

test('the intake: an entry carries exactly one of the two times; after_blocks and standby_after_blocks are bounded, shorter than what is left of the package\'s life, and the standby\'s is longer than the plan\'s', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [] })
    const refused = async (extra: Record<string, unknown>, kind: string, why: string, target = line) => assert.deepEqual(codeOf(await bench.offer(envelopeOf(target, extra))), [400, 'INVALID_REQUEST', kind], why)
    await refused({ plan: [{ slot_k: 0, after_blocks: 30, not_before_height: 1_100 }] }, 'envelope', 'both')
    await refused({ plan: [{ slot_k: 0 }] }, 'envelope', 'neither')
    await refused({ plan: [{ slot_k: 0, after_blocks: 30 }, { slot_k: 1, after_blocks: 30, not_before_height: 1_100 }] }, 'envelope', 'one entry right, one with both')
    for (const bad of [-1, 1.5, '30', null, MAX_AFTER_BLOCKS + 1, 2 ** 53]) await refused({ plan: [{ slot_k: 0, after_blocks: bad }] }, 'envelope', `after_blocks ${bad}`)
    for (const bad of [0, -1, 1.5, '600', null, MAX_AFTER_BLOCKS + 1]) await refused({ plan: [], standby_after_blocks: bad }, 'envelope', `standby_after_blocks ${bad}`)
    await refused({ plan: [{ slot_k: 0, after_blocks: 600 }], standby_after_blocks: 600 }, 'envelope', 'a standby that would act with the driver')
    await refused({ plan: [], standby_after_height: 5 }, 'envelope', 'a member of the package\'s own')
    assert.equal(bench.calls().length, 0, 'all of these before the binary is asked')
    // Against the chain's height (1,000) and the expiry (9,000): an offset as long as what is left of the package's life could never come.
    await refused({ plan: [{ slot_k: 0, after_blocks: 8_000 }] }, 'after_blocks', 'the whole life')
    await refused({ plan: [{ slot_k: 0, after_blocks: 30 }], standby_after_blocks: 600 }, 'standby_after_blocks', 'a driver\'s envelope with the standby\'s member')
    // Errata E-89: the pay-in waits the return window in force before it is a note; a package that expires before its notes are admitted and
    // their plan has run would pay them all home at once at its expiry. With the nodes' 12 h (7,200 blocks) a plan's offset of 1,000 no
    // longer fits the 8,000 blocks left; at a window of 0 (today) only the offset itself is bounded (the packages taken below).
    bench.state.admission = { admission_delay_blocks: 1_200, return_delay_blocks: 0, effective_delay_blocks: 7_200, effective_return_delay_blocks: 7_200,
      incident_delay_blocks: 1_200, incident_mode: false }
    await refused({ plan: [{ slot_k: 0, after_blocks: 1_000 }] }, 'expires_before_admission', 'the entry wait and the offset outlive the package')
    bench.state.admission = undefined
    const standby = bench.vault(2, { standby_after_height: 3_000, notes: [] })
    await refused({ plan: [{ slot_k: 0, after_blocks: 30 }], standby_after_blocks: 8_000 }, 'standby_after_blocks', 'the whole life', standby)
    assert.equal(bench.store.size(), 0)
    // What is taken: the longest offsets that fit, an entry of each form in one plan, an offset of zero (at admission), and the form before.
    await take(bench, line, { plan: [{ slot_k: 0, after_blocks: 7_999 }, { slot_k: 1, not_before_height: 1_500 }, { cm_hint: b32(7), slot_k: 2, after_blocks: 0 }] })
    await take(bench, standby, { plan: [{ slot_k: 0, after_blocks: 30 }], standby_after_blocks: 7_999 })
    await take(bench, bench.vault(3, { notes: [] }), { plan: [{ slot_k: 0, not_before_height: 1_100 }] })
    assert.deepEqual(bench.store.get(FP(2))?.envelope, { plan: [{ slotK: 0, afterBlocks: 30 }], expiresHeight: 9_000, standbyAfterBlocks: 7_999 })
    // The same package with the other form of the same plan is another plan: the first stays.
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(line, { plan: [{ slot_k: 0, not_before_height: 7_999 }, { slot_k: 1, not_before_height: 1_500 }, { cm_hint: b32(7), slot_k: 2, not_before_height: 0 }] }))), [409, 'PACKAGE_EXISTS', undefined])
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(standby, { plan: [{ slot_k: 0, after_blocks: 30 }], standby_after_blocks: 7_998 }))), [409, 'PACKAGE_EXISTS', undefined])
    assert.equal((await bench.offer(envelopeOf(standby, { plan: [{ slot_k: 0, after_blocks: 30 }], standby_after_blocks: 7_999 }))).status, 202, 'the same envelope again')
  } finally { bench.close() }
})

test('a note above what one payment may carry, under a relative plan: its first part at its time, the rest at once (a change note takes no entry), and the next note keeps its own', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME, { admitted: 2_000, amount: (150n * RUNE).toString() }), benchNote(6, HOME, { admitted: 2_000 })] })
    await take(bench, line, { plan: [{ slot_k: 0, after_blocks: 40 }, { slot_k: 1, after_blocks: 120 }] })
    const heights: number[] = []
    for (let height = 2_000; height <= 2_130; height++) { const before = bench.sent.length; await bench.tick(height); if (bench.sent.length > before) heights.push(height) }
    assert.deepEqual(heights, [2_040, 2_041, 2_120])
    assert.deepEqual(bench.sent.map(withdraw => withdraw.amount), [(80n * RUNE).toString(), (70n * RUNE).toString(), (5n * RUNE).toString()])
  } finally { bench.close() }
})
