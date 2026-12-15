import assert = require('node:assert/strict')
import test = require('node:test')
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { address } from '../testing/harness'
import { DROP_AFTER_EXPIRY_BLOCKS } from './drive'
import { DriveNoteRecord } from './driveStore'
import { b32, Bench, BENCH_ESCROW, BENCH_FACTORY, BENCH_OPERATOR, benchNote, benchOrder, createDriveBench, RUNE } from '../testing/driveBench'

// Stage B, the driven exit: the driver loop against a fake chain and the stand-in prover binary. Each note of a swap vault is paid to
// its home when it is due, once; an escrow home is created and its swap started; what fails is tried again later, and nothing twice.

const HOME = address(41)
const envelopeOf = (line: string, extra: Record<string, unknown> = {}) => ({ v: 1, package: line, plan: [], expires_height: 9_000, ...extra })
const FP = (seed: number) => seed.toString(16).padStart(16, '0')
const pays = (bench: Bench) => bench.calls().filter(call => call.command === 'pay').map(call => call.note)
const looks = (bench: Bench) => bench.calls().filter(call => call.command === 'notes').length
const paid = (bench: Bench) => bench.sent.map(withdraw => (withdraw.nullifiers as string[])[0])
/** A note's record without what the chain's reading adds to every one (its admission height, its number among the plan's notes): what the tests of other things compare. */
const bare = (record: DriveNoteRecord | undefined) => { if (!record) return record; const { admitted: _admitted, seq: _seq, ...rest } = record; return rest }
const take = async (bench: Bench, line: string, extra: Record<string, unknown> = {}) => assert.equal((await bench.offer(envelopeOf(line, extra))).status, 202)

test('a note leaves when the plan says: by its cm_hint, else by the plan\'s order over the notes in leaf order; a note the plan does not name leaves at once', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(7, HOME), benchNote(5, HOME), benchNote(6, HOME)] })
    // Leaf order is 5, 6, 7. The hint names note 6; the entry without a hint goes to the first note without one (5); note 7 is not named.
    await take(bench, line, { plan: [{ cm_hint: b32(6), slot_k: 1, not_before_height: 1_030 }, { slot_k: 0, not_before_height: 1_010 }] })
    const intakeLooks = looks(bench)
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    assert.deepEqual(paid(bench), [b32(107)], 'the unnamed note, at once')
    assert.deepEqual(bench.store.get(FP(1))?.notes, {
      // (`admitted`: each note's admission height, from the chain's notes feed; `seq`: its number among the notes that take an entry without a hint.)
      [b32(5)]: { notBefore: 1_010, entry: 1, admitted: 900, seq: 0, state: 'waiting' }, [b32(6)]: { notBefore: 1_030, entry: 0, admitted: 900, state: 'waiting' },
      [b32(7)]: { notBefore: 0, admitted: 900, seq: 1, state: 'sent', txHash: 'AB'.repeat(32), sentHeight: 1_000 },
    })
    // The payment as it went to the relay: the binary's withdraw of the whole note to its home, bound to this node, home-only.
    assert.deepEqual([bench.sent[0].recipient, bench.sent[0].home_only, bench.sent[0].relayer, bench.sent[0].amount, bench.sent[0].expiry_height], [HOME, true, BENCH_OPERATOR, (5n * RUNE).toString(), 1_120])
    const call = bench.calls().find(item => item.command === 'pay')!
    assert.deepEqual([call.relayer, call.expiry_blocks, call.mode, call.prover, call.v2, call.fee_policy_version, call.withdraw_fee_bps, call.height, call.snapshot_height],
      [BENCH_OPERATOR, '120', 'normal', 'native', (100n * RUNE).toString(), '3', '25', 1_000, 1_000])
    // The next block: the chain shows it spent. Then nothing is due before 1,010, and the node does not even ask the binary.
    assert.deepEqual(await bench.tick(1_001), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.equal(bench.store.get(FP(1))?.notes[b32(7)].state, 'done')
    const before = looks(bench)
    for (let height = 1_002; height < 1_010; height++) assert.equal((await bench.tick(height)).outcome, 'idle')
    assert.equal(looks(bench), before)
    assert.equal((await bench.tick(1_010)).paid, 1)
    assert.deepEqual(paid(bench), [b32(107), b32(105)])
    for (let height = 1_011; height < 1_030; height++) await bench.tick(height)
    assert.deepEqual(paid(bench), [b32(107), b32(105)], 'not a block early')
    assert.equal((await bench.tick(1_030)).paid, 1)
    assert.deepEqual(paid(bench), [b32(107), b32(105), b32(106)])
    // All spent: the package stays until its expiry (another return into the same vault would still be driven), looked at every 100 blocks.
    assert.deepEqual(await bench.tick(1_031), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.ok(looks(bench) - intakeLooks < 12, 'the binary is asked when something is due, not every block')
    const spentLooks = looks(bench)
    for (let height = 1_032; height <= 1_330; height++) await bench.tick(height)
    assert.deepEqual([looks(bench) - spentLooks, bench.store.size()], [2, 1], 'at 1,131 and 1,231')
    // Past its expiry it leaves, file and all.
    assert.equal((await bench.tick(9_000)).done, 0)
    assert.deepEqual(await bench.tick(9_001), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 1 })
    assert.deepEqual([bench.store.size(), readdirSync(join(bench.dir, 'packages')).length, bench.counters()['hops.drive.dropped.done']], [0, 0, 1])
    assert.equal((await bench.tick(9_002)).outcome, 'idle')
    assert.deepEqual(pays(bench), [b32(7), b32(5), b32(6)], 'one proof a note')
    // Every call of the binary got the package's line, opened from the store's sealed form for that call.
    assert.ok(bench.calls().length > 6 && bench.calls().every(call => call.line === line && call.package_stdin === true))
    assert.deepEqual(bench.lines, [], 'nothing is logged when all goes well')
  } finally { bench.close() }
})

test('a note that waits for admission is not paid; once admitted it takes its place in the plan; a package with no note yet waits', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_020 }] })
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.equal(bench.store.size(), 1, 'a vault without notes is not done: the deposit has not come')
    // The return is in the admission window: the note is there, without a leaf.
    bench.world.vaults[line].notes = [benchNote(5, HOME, { index: null, status: { state: 'pending' }, payable: false })]
    bench.writeWorld()
    for (let height = 1_001; height <= 1_012; height++) await bench.tick(height)
    assert.deepEqual([paid(bench), bench.store.get(FP(1))?.notes], [[], {}])
    bench.world.vaults[line].notes = [benchNote(5, HOME)]
    bench.writeWorld()
    for (let height = 1_013; height < 1_020; height++) await bench.tick(height)
    assert.deepEqual(bench.store.get(FP(1))?.notes, { [b32(5)]: { notBefore: 1_020, entry: 0, admitted: 900, seq: 0, state: 'waiting' } })
    assert.deepEqual(paid(bench), [])
    assert.equal((await bench.tick(1_020)).paid, 1)
  } finally { bench.close() }
})

test('a standby leaves its package alone until the chain is past its height, then pays what is left', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { standby_after_height: 1_100, notes: [benchNote(5, HOME), benchNote(6, HOME, { slow_request: { nf: b32(106) } })] })
    await take(bench, line)
    assert.equal(bench.store.get(FP(1))?.role, 'standby')
    const intake = looks(bench)
    for (const height of [1_000, 1_001, 1_050, 1_099, 1_100]) assert.equal((await bench.tick(height)).outcome, 'idle', `at ${height}`)
    assert.deepEqual([looks(bench) - intake, paid(bench)], [0, []], 'not even a SLOW request moves a standby before its height: the driver is the one to act until then')
    // The driver paid one of them meanwhile.
    bench.world.vaults[line].notes[0] = benchNote(5, HOME, { status: { state: 'spent', kind: 'fast1', height: 1_060, child: null }, payable: false })
    bench.writeWorld()
    assert.equal((await bench.tick(1_101)).paid, 1)
    assert.deepEqual(paid(bench), [b32(106)], 'what is left')
    // A standby keeps its package to the expiry as a driver does.
    assert.equal((await bench.tick(1_102)).done, 0)
    assert.equal((await bench.tick(9_001)).done, 1)
  } finally { bench.close() }
})

test('a SLOW request pending on a note makes it due at once, whatever the plan says', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME), benchNote(6, HOME)] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 5_000 }, { slot_k: 1, not_before_height: 6_000 }] })
    await bench.tick(1_000)
    assert.deepEqual(paid(bench), [])
    // Somebody who holds the key files a SLOW request on the second note. The node looks at a waiting package at least every 100 blocks.
    bench.world.vaults[line].notes[1].slow_request = { nf: b32(106), recipient: address(99), release: 433_000 }
    bench.writeWorld()
    let seen: number | undefined
    for (let height = 1_001; height <= 1_100 && seen === undefined; height++) if ((await bench.tick(height)).paid) seen = height
    assert.equal(seen, 1_100)
    assert.deepEqual(paid(bench), [b32(106)], 'paid home, which ends the request; the other note keeps its time')
    assert.equal(bench.counters()['hops.drive.slow_request_ended'], 1)
    for (let height = 1_101; height < 1_110; height++) await bench.tick(height)
    assert.deepEqual(paid(bench), [b32(106)])
  } finally { bench.close() }
})

test('an escrow home: the escrow is created before the first payment, its swap started when it holds min_part, soft refusals tried again, and the package leaves at its expiry', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder()
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW), benchNote(6, BENCH_ESCROW, { amount: RUNE.toString() })] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_000 }, { slot_k: 1, not_before_height: 1_040 }] })
    // The first payment: no contract at the home yet, so the node creates the escrow at the factory, reads its order back, and pays.
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    assert.deepEqual(bench.own, [{ contract: BENCH_FACTORY, msg: { create: { order } } }])
    assert.deepEqual([bench.sent[0].recipient, bench.sent[0].home_only], [BENCH_ESCROW, true])
    assert.deepEqual([bench.store.get(FP(1))?.escrow?.created, bench.store.get(FP(1))?.escrow?.creates], [true, 1])
    // The payment landed: 5 RUNE stand at the escrow, above min_part (2). THORChain's rate is below the order's minimum, twice: no error, the node waits and tries again.
    bench.state.swapRefusals.push('RateBelowMinimum', 'RateBelowMinimum')
    assert.deepEqual(await bench.tick(1_001), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.equal(bench.store.get(FP(1))?.last, 'swap:RateBelowMinimum')
    const swaps = () => bench.own.filter(message => 'swap' in message.msg).length
    let swappedAt: number | undefined
    for (let height = 1_002; height < 1_040 && swappedAt === undefined; height++) if ((await bench.tick(height)).swapped) swappedAt = height
    assert.equal(swappedAt, 1_031, 'again after 10 blocks, then after 20')
    assert.deepEqual([swaps(), bench.state.balances.get(BENCH_ESCROW)], [1, 0n])
    assert.deepEqual(bench.own[1], { contract: BENCH_ESCROW, msg: { swap: {} } })
    // The second note is 1 RUNE, below min_part: paid at its time, and then the escrow waits (BelowMinimumPart is the contract's word for it; the node does not even send).
    for (let height = 1_032; height <= 1_041; height++) await bench.tick(height)
    assert.deepEqual([paid(bench), swaps(), bench.state.balances.get(BENCH_ESCROW)], [[b32(105), b32(106)], 1, RUNE])
    // More arrives (a queued instalment): now it is enough. One more soft refusal by its other name, then the swap.
    bench.state.balances.set(BENCH_ESCROW, 3n * RUNE)
    bench.state.swapRefusals.push('BelowMinimumPart')
    for (let height = 1_042; height < 1_300 && swaps() < 2; height++) await bench.tick(height)
    assert.deepEqual([swaps(), bench.store.size(), bench.own.filter(message => 'create' in message.msg).length], [2, 1, 1])
    // The package leaves at its expiry.
    assert.equal((await bench.tick(9_001)).done, 1)
    assert.equal(bench.store.size(), 0)
    const counters = bench.counters()
    assert.deepEqual([counters['hops.drive.escrow_created'], counters['hops.drive.escrow_swapped'], counters['hops.drive.escrow_swap_waiting']], [1, 2, 3])
    assert.deepEqual(bench.lines, [], 'a rate below the minimum is no trouble to report')
    assert.ok(!JSON.stringify(bench.lines).includes('bc1q'))
  } finally { bench.close() }
})

// FU-N2 (errata E-107): an escrow whose order names `from` holds that coin: the node reads the escrow's balance in it (it read RUNE only, saw
// nothing and never started the swap), creates the escrow with the order's six members, and takes a secured coin's `SwapInFlight` as a soft wait.
test('FU-N2: an escrow order from another coin: created with its `from`, its balance read in that coin, swapped; a secured coin\'s shares are left to the escrow\'s dry run', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder({ from: 'BTC-BTC' })
    bench.state.escrowOrder = order
    bench.state.balanceDenom = 'btc-btc'
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW, { denom: 'btc-btc' })] })
    await take(bench, line)
    assert.equal(bench.store.get(FP(1))?.escrow?.order.from, 'BTC-BTC')
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    assert.deepEqual(bench.own, [{ contract: BENCH_FACTORY, msg: { create: { order } } }], 'the order as the factory reads it, `from` and all')
    // 5e8 shares of btc-btc at the escrow: the swap goes.
    assert.equal((await bench.tick(1_001)).swapped, 1)
    assert.deepEqual(bench.own[1], { contract: BENCH_ESCROW, msg: { swap: {} } })
    // Shares below min_part in number: the escrow counts their value, so the node asks it (no fee: a dry run); in flight and below the part are waits.
    bench.state.balances.set(BENCH_ESCROW, 1n)
    bench.state.swapRefusals.push('SwapInFlight', 'BelowMinimumPart')
    const swaps = () => bench.own.filter(message => 'swap' in message.msg).length
    for (let height = 1_002; height < 1_200 && swaps() < 2; height++) await bench.tick(height)
    assert.equal(swaps(), 2)
    const counters = bench.counters()
    assert.deepEqual([counters['hops.drive.escrow_swap_waiting'], counters['hops.drive.escrow_swap_unavailable'] ?? 0], [2, 0], 'SwapInFlight is a soft wait, not an outage')
    // A native coin (THOR.TCY): read in `tcy`; below min_part nothing is sent at all.
    const tcy = benchOrder({ from: 'THOR.TCY', destination: benchOrder().destination })
    const second = await createDriveBench({ escrowFactory: true })
    try {
      second.state.escrowOrder = tcy
      second.state.balanceDenom = 'tcy'
      const vault = second.vault(1, { escrows: [[0, { order: tcy, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW, { denom: 'tcy', amount: RUNE.toString() })] })
      await take(second, vault)
      assert.equal((await second.tick(1_000)).paid, 1)
      for (let height = 1_001; height < 1_020; height++) assert.equal((await second.tick(height)).swapped, 0)
      assert.equal(second.own.filter(message => 'swap' in message.msg).length, 0, '1 TCY is below the order\'s 2: no dry run either')
      second.state.balances.set(BENCH_ESCROW, 3n * RUNE)
      let swapped = 0
      for (let height = 1_020; height < 1_400 && swapped === 0; height++) swapped += (await second.tick(height)).swapped
      assert.equal(swapped, 1, 'enough tcy now: swapped at the next look')
    } finally { second.close() }
  } finally { bench.close() }
})

test('an escrow home: one that stands already is not created again; a contract there with another order stops the payments; what the queue pays the escrow later is swapped', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder()
    const escrows = [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]] as [[number, { order: Record<string, unknown>; factory: string; code_checksum: string }]]
    // Created by someone else (anyone may): nothing to create.
    bench.state.contracts.add(BENCH_ESCROW)
    const line = bench.vault(1, { escrows, notes: [benchNote(5, BENCH_ESCROW)] })
    await take(bench, line)
    assert.equal((await bench.tick(1_000)).paid, 1)
    assert.deepEqual(bench.own, [])
    assert.equal((await bench.tick(1_001)).swapped, 1)
    // The note was queued by the lanes: the escrow is empty now, and the queue still owes it. The package stays for the instalments.
    bench.state.queue = [{ id: 1, seq: 1, denom: 'rune', recipient: BENCH_ESCROW, amount: '900', paid: '300', created: 1, eligible: 2, source: { slow: { nf: b32(1), hd: b32(2) } }, audit_only: false, watch: null }]
    for (let height = 1_002; height < 1_030; height++) assert.equal((await bench.tick(height)).done, 0)
    assert.equal(bench.store.size(), 1)
    bench.state.balances.set(BENCH_ESCROW, 6n * RUNE)
    bench.state.queue = []
    let swapped = 0
    for (let height = 1_030; height < 1_060; height++) swapped += (await bench.tick(height)).swapped
    assert.deepEqual([swapped, bench.store.size()], [1, 1], 'the instalment is swapped within blocks; the package stays to its expiry')

    // Another package: at its home stands a contract that is not the escrow of its order. Nothing is paid there.
    bench.state.escrowOrder = benchOrder({ min_part: '1' })
    const other = bench.vault(2, { escrows, notes: [benchNote(7, BENCH_ESCROW)] })
    await take(bench, other)
    const before = bench.sent.length
    for (let height = 1_060; height < 1_070; height++) await bench.tick(height)
    assert.deepEqual([bench.sent.length - before, bench.store.get(FP(2))?.last, bench.store.get(FP(2))?.escrow?.created], [0, 'escrow:mismatch', false])
    assert.equal(bench.lines.length, 1)
    assert.match(bench.lines[0], /driver package 0000000000000002: the contract at its home is not the escrow of its order; nothing is paid there/)
  } finally { bench.close() }
})

test('an escrow home: the node does not start a swap to a destination its screening refuses by then, and the chain away is tried again', async () => {
  const flagged = new Set<string>()
  const bench = await createDriveBench({ escrowFactory: true, flagged })
  try {
    const order = benchOrder()
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW)] })
    await take(bench, line)
    // The chain is away when the escrow is to be created: no payment, and again a little later.
    bench.state.chainDown = true
    assert.equal((await bench.tick(1_000)).outcome, 'chain_unavailable')
    bench.state.chainDown = false
    bench.state.now += 3_000
    assert.equal((await bench.tick(1_001)).paid, 1)
    // The destination was listed after the intake: this node starts no swap to it (anyone else may; the owner can take the coins out).
    flagged.add(String(order.destination))
    for (let height = 1_002; height < 1_012; height++) assert.equal((await bench.tick(height)).swapped, 0)
    assert.deepEqual([bench.own.filter(message => 'swap' in message.msg).length, bench.store.get(FP(1))?.last], [0, 'swap:refused'])
    assert.equal(bench.lines.length, 1)
    assert.match(bench.lines[0], /^HOPS node: driver package 0000000000000001: this node does not start its escrow's swap/)
    assert.ok(!bench.lines[0].includes(String(order.destination)) && !bench.lines[0].includes(BENCH_ESCROW))
  } finally { bench.close() }
})

test('a proof that overruns its time limit is killed and the payment tried again; a binary that refuses or prints something else sends nothing', async () => {
  const bench = await createDriveBench({ proofTimeoutMs: 700 })
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME)] })
    await take(bench, line)
    bench.world.pay = { sleep_ms: 30_000 }
    bench.writeWorld()
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.deepEqual([bench.sent.length, bare(bench.store.get(FP(1))?.notes[b32(5)]), bench.store.get(FP(1))?.last], [0, { notBefore: 0, state: 'waiting' }, 'proof:timeout'])
    assert.deepEqual(bench.lines, ['HOPS node: the driver\'s prover did not answer within its time limit; the payment is tried again later'])
    // Backoff: not the next block; two blocks on (the binary still too slow), then four.
    assert.equal(pays(bench).length, 1)
    await bench.tick(1_001)
    assert.equal(pays(bench).length, 1)
    await bench.tick(1_002)
    assert.equal(pays(bench).length, 2)
    for (const height of [1_003, 1_004, 1_005]) await bench.tick(height)
    assert.equal(pays(bench).length, 2)
    // The binary refuses (its own error), then prints a payment that is not the one asked for: nothing is sent either time.
    bench.world.pay = { error: 'STATE' }
    bench.writeWorld()
    await bench.tick(1_006)
    assert.deepEqual([pays(bench).length, bench.sent.length, bench.store.get(FP(1))?.last], [3, 0, 'proof:refused'])
    for (const tamper of ['recipient', 'amount', 'not_json']) {
      bench.world.pay = { tamper }
      bench.writeWorld()
      const count = pays(bench).length
      for (let height = bench.state.height + 1; pays(bench).length === count; height++) await bench.tick(height)
      assert.equal(bench.sent.length, 0, tamper)
      assert.equal(bench.store.get(FP(1))?.notes[b32(5)].openUntil, undefined, 'nothing was sent: the attempt is closed')
    }
    assert.equal(bench.counters()['hops.drive.payment_mismatch'], 2)
    // The binary says the payment needs a second proof (which a driver does not make): not sent, and the note says why.
    bench.world.pay = { tamper: 'second_proof' }
    bench.writeWorld()
    const proofs = pays(bench).length
    for (let height = bench.state.height + 1; pays(bench).length === proofs; height++) await bench.tick(height)
    assert.deepEqual([bench.sent.length, bench.store.get(FP(1))?.last, bare(bench.store.get(FP(1))?.notes[b32(5)])], [0, 'proof:second_proof_needed', { notBefore: 0, state: 'waiting' }])
    // And once the binary answers rightly the note is paid, once.
    bench.world.pay = {}
    bench.writeWorld()
    for (let height = bench.state.height + 1; bench.sent.length === 0 && height < 4_000; height++) await bench.tick(height)
    assert.deepEqual(paid(bench), [b32(105)])
  } finally { bench.close() }
})

test('a relay that refuses: a listed home is not paid, a busy relay is tried again soon, a note spent by the person\'s own page is done', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME), benchNote(6, HOME), benchNote(7, HOME)] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_000 }, { slot_k: 1, not_before_height: 1_300 }, { slot_k: 2, not_before_height: 1_400 }] })
    // The relay's screen refuses the home (listed since the intake): nothing paid, the note left for a day, one line with the fingerprint only.
    bench.answers.push({ status: 403, body: { error: 'x', code: 'RECIPIENT_REFUSED', kind: 'flagged' } })
    await bench.tick(1_000)
    assert.deepEqual([bench.sent.length, bench.store.get(FP(1))?.last, bare(bench.store.get(FP(1))?.notes[b32(5)])], [1, 'relay:recipient_refused', { notBefore: 1_000, entry: 0, state: 'waiting' }])
    for (let height = 1_001; height < 1_300; height += 7) await bench.tick(height)
    assert.equal(bench.sent.length, 1, 'not asked again within the day')
    assert.equal(bench.lines.length, 1)
    assert.match(bench.lines[0], /driver package 0000000000000001: a payment was not made: its home is refused by the screening now/)
    assert.ok(!bench.lines[0].includes(HOME))
    // A busy relay (its signer queue, the chain without an answer): nothing was sent, and the note is tried again within blocks.
    bench.answers.push({ status: 429, body: { error: 'x', code: 'BUSY', kind: 'signer_busy' }, retryAfter: 30 }, { status: 503, body: { error: 'x', code: 'RELAY_UNAVAILABLE', kind: 'verifier_unavailable' }, retryAfter: 30 })
    let paidAt: number | undefined
    for (let height = 1_300; height < 1_320 && paidAt === undefined; height++) if ((await bench.tick(height)).paid) paidAt = height
    assert.deepEqual([paidAt, paid(bench).slice(1)], [1_306, [b32(106), b32(106), b32(106)]], 'refused at 1,300, again at 1,302, paid at 1,306')
    // The third note was spent by the person's own page a moment before this node's payment reached the chain: done, no error.
    bench.answers.push({ status: 409, body: { error: 'x', code: 'NULLIFIER_SPENT' } })
    await bench.tick(1_400)
    assert.deepEqual([bare(bench.store.get(FP(1))?.notes[b32(7)]), bench.counters()['hops.drive.note_spent_elsewhere']], [{ notBefore: 1_400, entry: 2, state: 'done' }, 1])
  } finally { bench.close() }
})

test('never twice: after an answer that does not say whether the payment went out, no other is made until its expiry has passed, across a restart too', async () => {
  const first = await createDriveBench({ expiryBlocks: 60 })
  const dir = first.dir
  try {
    const line = first.vault(1, { notes: [benchNote(5, HOME), benchNote(6, HOME)] })
    await take(first, line)
    // The relay's broadcast failed in a way that may have reached the chain (its answer names no refusal of its own).
    first.answers.push({ status: 503, body: { error: 'x', code: 'RELAY_UNAVAILABLE' }, retryAfter: 30 })
    await first.tick(1_000)
    assert.deepEqual(bare(first.store.get(FP(1))?.notes[b32(5)]), { notBefore: 0, state: 'waiting', openUntil: 1_060 })
    // The other note is paid meanwhile (each note is its own payment); the open one is not touched.
    await first.tick(1_001)
    assert.deepEqual(pays(first), [b32(5), b32(6)])
    for (let height = 1_002; height < 1_020; height++) await first.tick(height)
    assert.deepEqual(pays(first), [b32(5), b32(6)])
    first.driver.stop()

    // The node restarts. The record on disk says a withdraw of the note may be on its way until 1,060.
    const second = await createDriveBench({ dir, expiryBlocks: 60 })
    assert.deepEqual(bare(second.store.get(FP(1))?.notes[b32(5)]), { notBefore: 0, state: 'waiting', openUntil: 1_060 })
    for (let height = 1_020; height <= 1_060; height += 4) await second.tick(height)
    assert.deepEqual(pays(second), [b32(5), b32(6)], 'no second proof of the open note before its expiry has passed')
    // Past the expiry the note is still unspent (the first never went out): now it is paid, once.
    assert.equal((await second.tick(1_061)).paid, 1)
    assert.deepEqual([pays(second), paid(second)], [[b32(5), b32(6), b32(5)], [b32(105)]])
    assert.equal((await second.tick(1_062)).done, 0)
    assert.equal((await second.tick(9_001)).done, 1)
    second.driver.stop()
  } finally { first.close() }
})

test('never twice: a payment that went out and landed is seen spent after a restart and never made again; a sent note is not paid again even while a reading still shows it unspent', async () => {
  const first = await createDriveBench({ expiryBlocks: 60 })
  const dir = first.dir
  try {
    const line = first.vault(1, { notes: [benchNote(5, HOME)] })
    await take(first, line)
    // No answer at all from the relay, and then the process dies. The payment did land.
    first.answers.push('throw')
    await first.tick(1_000)
    assert.equal(first.store.get(FP(1))?.notes[b32(5)].openUntil, 1_060)
    first.driver.stop()
    first.world.vaults[line].notes[0] = benchNote(5, HOME, { status: { state: 'spent', kind: 'fast1', height: 1_001, child: null }, payable: false })
    first.writeWorld()
    const second = await createDriveBench({ dir, expiryBlocks: 60 })
    assert.deepEqual(await second.tick(1_002), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.deepEqual([pays(second), second.sent.length, bare(second.store.get(FP(1))?.notes[b32(5)])], [[b32(5)], 0, { notBefore: 0, state: 'done' }])
    for (let height = 1_003; height < 1_400; height += 3) await second.tick(height)
    assert.deepEqual([pays(second), second.sent.length], [[b32(5)], 0])
    second.driver.stop()

    // A payment the relay reports in a block, while the node's next readings of the chain still show the note unspent: no second one.
    const third = await createDriveBench()
    try {
      const lagging = third.vault(2, { notes: [benchNote(8, HOME)] })
      await take(third, lagging)
      third.answers.push({ status: 200, body: { status: 'submitted', tx_hash: 'EF'.repeat(32), height: 1_000 } })
      await third.tick(1_000)
      for (let height = 1_001; height < 1_400; height += 3) await third.tick(height)
      assert.deepEqual([pays(third), third.sent.length, bare(third.store.get(FP(2))?.notes[b32(8)])], [[b32(8)], 1, { notBefore: 0, state: 'sent', txHash: 'EF'.repeat(32), sentHeight: 1_000 }])
    } finally { third.close() }
  } finally { first.close() }
})

test('a note above 80 % of its denomination\'s watch threshold leaves in parts of 80 % each (driver pay --amount): the rest of a part is paid at once and takes no time of the plan', async () => {
  const bench = await createDriveBench()
  try {
    // eff(V2) is 100 RUNE: 80 is the most one payment may carry without a second proof. A note of 200.00000001 RUNE, and one of exactly 80.
    const line = bench.vault(1, { notes: [benchNote(5, HOME, { amount: (200n * RUNE + 1n).toString() }), benchNote(6, HOME, { amount: (80n * RUNE).toString() })] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_000 }, { slot_k: 1, not_before_height: 1_050 }] })
    const amounts = () => bench.calls().filter(call => call.command === 'pay').map(call => call.amount)
    // Its time comes: the first part, 80 RUNE. The note is spent by it; the rest is a new note of the vault.
    assert.equal((await bench.tick(1_000)).paid, 1)
    assert.deepEqual([amounts(), bench.sent[0].amount, bench.sent[0].nullifiers, bench.state.balances.get(HOME)], [[(80n * RUNE).toString()], (80n * RUNE).toString(), [b32(105)], 80n * RUNE])
    const first = bench.store.get(FP(1))!.notes[b32(5)]
    assert.deepEqual([first.state, first.change, first.entry], ['sent', bench.sent[0].cm_out, 0])
    // The rest is paid at once, part by part: 80 again, then the last 40.00000001 whole (no --amount). It takes no entry of the plan.
    assert.equal((await bench.tick(1_001)).paid, 1)
    assert.equal((await bench.tick(1_002)).paid, 1)
    assert.deepEqual(amounts(), [(80n * RUNE).toString(), (80n * RUNE).toString(), null])
    assert.deepEqual(bench.sent.map(withdraw => withdraw.amount), [(80n * RUNE).toString(), (80n * RUNE).toString(), (40n * RUNE + 1n).toString()])
    assert.equal(bench.state.balances.get(HOME), 200n * RUNE + 1n, 'the whole note is at its home')
    const rest = bench.store.get(FP(1))!.notes[String(bench.sent[0].cm_out)]
    assert.deepEqual([rest.notBefore, rest.entry, rest.state, rest.change], [0, undefined, 'done', bench.sent[1].cm_out])
    // The other note is exactly at the bound: one payment, whole, and at its own time (the parts took none of the plan's entries).
    for (let height = 1_003; height < 1_050; height++) await bench.tick(height)
    assert.equal(bench.sent.length, 3)
    assert.equal((await bench.tick(1_050)).paid, 1)
    assert.deepEqual([amounts()[3], bench.sent[3].amount, bench.store.get(FP(1))?.notes[b32(6)].entry], [null, (80n * RUNE).toString(), 1])
    const counters = bench.counters()
    assert.deepEqual([counters['hops.drive.paid'], counters['hops.drive.paid_part'], counters['hops.drive.note_too_large'], bench.lines], [4, 2, undefined, []])
  } finally { bench.close() }
})

test('a large note with a SLOW request on it is not left for anyone: its first part ends the request at once; the threshold is asked anew for every part', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME, { amount: (150n * RUNE).toString(), slow_request: { nf: b32(105), recipient: address(99), release: 433_000 } })] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 5_000 }] })
    assert.equal((await bench.tick(1_000)).paid, 1)
    assert.deepEqual([bench.sent[0].amount, bench.counters()['hops.drive.slow_request_ended']], [(80n * RUNE).toString(), 1])
    // The threshold falls before the rest is paid (the DAO's): the next part is 80 % of the new one.
    bench.state.v2 = 50n * RUNE
    assert.equal((await bench.tick(1_001)).paid, 1)
    assert.equal((await bench.tick(1_002)).paid, 1)
    assert.deepEqual(bench.sent.map(withdraw => withdraw.amount), [(80n * RUNE).toString(), (40n * RUNE).toString(), (30n * RUNE).toString()])
    assert.equal(bench.state.balances.get(HOME), 150n * RUNE)
    // The binary's own word that a payment needs a second proof (its threshold is a block newer than the node's): not sent, tried again later.
    const more = bench.vault(2, { notes: [benchNote(8, HOME)] })
    await take(bench, more)
    bench.world.pay = { tamper: 'second_proof' }
    bench.writeWorld()
    await bench.tick(1_003)
    assert.deepEqual([bench.sent.length, bench.store.get(FP(2))?.last, bench.counters()['hops.drive.note_too_large']], [3, 'proof:second_proof_needed', 1])
    // A message whose change note is not the one its plan names is not sent either.
    bench.world.pay = { tamper: 'change' }
    bench.writeWorld()
    for (let height = 1_004; height < 1_700 && bench.store.get(FP(2))?.last !== 'proof:mismatch'; height += 50) await bench.tick(height)
    assert.deepEqual([bench.sent.length, bench.store.get(FP(2))?.last], [3, 'proof:mismatch'])
  } finally { bench.close() }
})

test('nothing is paid where the node sends nothing (not active, Bunker-P, the chain away) or where a proof pays no home (Bunker-K); the packages are read all the same; in Alarm a payment home is still made', async () => {
  const bench = await createDriveBench({ maxPaysPerTick: 1 })
  try {
    const lines = [1, 2].map(seed => bench.vault(seed, { notes: [benchNote(10 + seed, HOME)] }))
    await take(bench, lines[0])
    await take(bench, lines[1])
    const before = looks(bench)
    // Not active: the packages are read (their notes are due, which would be a look every block: every 20 instead), nothing is proved or sent.
    bench.state.gateOpen = false
    assert.deepEqual(await bench.tick(1_000), { outcome: 'not_serving', looked: 2, paid: 0, swapped: 0, done: 0 })
    for (let height = 1_001; height < 1_020; height++) assert.deepEqual(await bench.tick(height), { outcome: 'not_serving', looked: 0, paid: 0, swapped: 0, done: 0 })
    assert.equal((await bench.tick(1_020)).looked, 2)
    bench.state.gateOpen = true
    // Bunker-P takes no proof; Bunker-K takes one that pays no home: the plan's payments wait in both.
    bench.state.mode.bunkerP = true
    assert.deepEqual(await bench.tick(1_040), { outcome: 'paused', looked: 2, paid: 0, swapped: 0, done: 0 })
    assert.deepEqual(await bench.tick(1_041), { outcome: 'paused', looked: 0, paid: 0, swapped: 0, done: 0 })
    bench.state.mode.bunkerP = false
    bench.state.mode.bunkerK = true
    assert.deepEqual(await bench.tick(1_060), { outcome: 'ran', looked: 2, paid: 0, swapped: 0, done: 0 })
    assert.equal((await bench.tick(1_061)).outcome, 'idle')
    bench.state.mode.bunkerK = false
    assert.deepEqual([looks(bench) - before, pays(bench).length, bench.sent.length, bench.exits.length], [8, 0, 0, 0])
    bench.state.chainDown = true
    assert.equal((await bench.tick()).outcome, 'chain_unavailable')
    bench.state.chainDown = false
    assert.equal((await bench.tick()).outcome, 'chain_unavailable', 'a pause after a chain that gave no answer')
    assert.deepEqual([looks(bench) - before, bench.sent.length], [8, 0])
    bench.state.now += 5_000
    // In Alarm a payment home is still made, and the binary is told the mode. The node pays again at once: the wait of the quiet states does not hold it.
    bench.state.mode.alarmActive = true
    // One proof a tick here: the second package's payment waits for the next tick.
    assert.deepEqual(await bench.tick(1_070), { outcome: 'ran', looked: 2, paid: 1, swapped: 0, done: 0 })
    assert.equal(bench.calls().find(call => call.command === 'pay')?.mode, 'alarm')
    bench.state.mode.alarmActive = false
    assert.equal((await bench.tick(1_071)).paid, 1)
    assert.deepEqual(paid(bench), [b32(111), b32(112)])
  } finally { bench.close() }
})

test('the reading and the drop rule hold in every state of the node: while it is not active a package\'s record follows the chain, one with nothing left leaves at its expiry, and one with something left a day later', async () => {
  const bench = await createDriveBench()
  try {
    const paidElsewhere = bench.vault(1, { notes: [benchNote(5, HOME)] })
    const unpaid = bench.vault(2, { notes: [benchNote(6, HOME)] })
    await take(bench, paidElsewhere, { expires_height: 1_100, plan: [{ slot_k: 0, not_before_height: 1_050 }] })
    await take(bench, unpaid, { expires_height: 1_100, plan: [{ slot_k: 0, not_before_height: 1_050 }] })
    // The node leaves the active set (a churn) before either note is due.
    bench.state.gateOpen = false
    await bench.tick(1_000)
    // The standby pays the first vault's note meanwhile.
    bench.world.vaults[paidElsewhere].notes[0] = benchNote(5, HOME, { status: { state: 'spent', kind: 'fast1', height: 1_060, child: null }, payable: false })
    bench.writeWorld()
    for (let height = 1_001; height <= 1_100; height++) assert.equal((await bench.tick(height)).outcome, 'not_serving')
    assert.equal(bench.store.get(FP(1))?.notes[b32(5)].state, 'done', 'seen spent while the node could send nothing')
    // Past the expiry: the one with nothing left leaves, though the node is still not active; the one with an unspent note stays.
    let left: number | undefined
    for (let height = 1_101; height <= 1_125 && left === undefined; height++) if ((await bench.tick(height)).done) left = height
    assert.ok(left !== undefined && left <= 1_121)
    assert.deepEqual([bench.store.get(FP(1)), bench.store.get(FP(2)) !== undefined, bench.sent.length, pays(bench).length], [undefined, true, 0, 0])
    // And that one a day after its expiry, whatever is unpaid: no key is kept at rest by a node that is away for good.
    assert.equal((await bench.tick(1_100 + DROP_AFTER_EXPIRY_BLOCKS)).done, 0)
    assert.deepEqual(await bench.tick(1_101 + DROP_AFTER_EXPIRY_BLOCKS), { outcome: 'not_serving', looked: 0, paid: 0, swapped: 0, done: 1 })
    assert.deepEqual([bench.store.size(), readdirSync(join(bench.dir, 'packages')).length], [0, 0])
  } finally { bench.close() }
})

test('Bunker-K: a note with a pending SLOW request leaves by the exit to home (the audits first, then the lock and the reveal in one relay); the other notes wait for the mode to end', async () => {
  const bench = await createDriveBench({ maxPaysPerTick: 4 })
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME), benchNote(6, HOME, { slow_request: { nf: b32(106), recipient: address(99), release: 433_000 } })] })
    await take(bench, line)
    bench.state.mode.bunkerK = true
    bench.world.exit = { audits: 2 }
    bench.writeWorld()
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    // What went to the relay: each audit on its own, then the lock and the reveal together; the reveal pays the note's home, whole.
    assert.deepEqual(bench.exits, [['lineage_audit'], ['lineage_audit'], ['exit_lock', 'exit_reveal']])
    assert.deepEqual([bench.reveals.length, bench.reveals[0].to, bench.reveals[0].address, bench.state.balances.get(HOME)], [1, 'home', HOME, 5n * RUNE])
    const call = bench.calls().find(item => item.command === 'exit-home')!
    assert.deepEqual([call.note, call.mode, call.package_stdin, call.min_height, call.snapshot_height], [b32(6), 'bunker-k', true, 1_000, 1_000])
    assert.deepEqual(bare(bench.store.get(FP(1))?.notes[b32(6)]), { notBefore: 0, state: 'sent', txHash: 'AB'.repeat(32), sentHeight: 1_000 })
    const counters = bench.counters()
    assert.deepEqual([counters['hops.drive.exited'], counters['hops.drive.slow_request_ended'], counters['hops.drive.paid']], [1, 1, undefined])
    // The note without a request is due by the plan, and no proof is made of it in Bunker-K (it would pay no home): it waits.
    for (let height = 1_001; height <= 1_100; height++) await bench.tick(height)
    assert.deepEqual([pays(bench).length, bench.sent.length, bench.exits.length, bare(bench.store.get(FP(1))?.notes[b32(5)])], [0, 0, 3, { notBefore: 0, state: 'waiting' }])
    // The mode ends: paid by proof at the next tick.
    bench.state.mode.bunkerK = false
    assert.equal((await bench.tick(1_101)).paid, 1)
    assert.deepEqual(paid(bench), [b32(105)])
    assert.deepEqual(bench.lines, [])
  } finally { bench.close() }
})

test('Bunker-K: an exit the binary prints wrongly is not sent; one the relay refuses or leaves unanswered is tried again, never twice at once; a note exited by someone else is done', async () => {
  const bench = await createDriveBench({ maxPaysPerTick: 4 })
  try {
    const request = { slow_request: { nf: b32(1), recipient: address(99), release: 433_000 } }
    const line = bench.vault(1, { notes: [benchNote(5, HOME, request)] })
    await take(bench, line)
    bench.state.mode.bunkerK = true
    const exitCalls = () => bench.calls().filter(call => call.command === 'exit-home').length
    // Not this note's home, not this note, or a lock with the rescue pin's salt: nothing is sent.
    let height = 1_000
    for (const tamper of ['address', 'note', 'lock']) {
      bench.world.exit = { tamper }
      bench.writeWorld()
      const before = exitCalls()
      for (; exitCalls() === before; height += 20) await bench.tick(height)
      assert.deepEqual([bench.exits.length, bench.store.get(FP(1))?.notes[b32(5)].openUntil, bench.store.get(FP(1))?.last], [0, undefined, 'exit:mismatch'], tamper)
    }
    assert.equal(bench.lines.filter(text => text.includes('the prover\'s message is not the exit asked for')).length, 1)
    // The binary refuses (its own error): again later.
    bench.world.exit = { error: 'STATE' }
    bench.writeWorld()
    for (const end = height + 1_300; height < end && bench.store.get(FP(1))?.last !== 'exit:refused'; height += 20) await bench.tick(height)
    assert.deepEqual([bench.store.get(FP(1))?.last, bench.exits.length], ['exit:refused', 0])
    bench.world.exit = {}
    bench.writeWorld()
    // An answer of the relay that does not say whether the exit went out: no other exit of the note until its window has passed.
    bench.answers.push({ status: 503, body: { error: 'x', code: 'RELAY_UNAVAILABLE' }, retryAfter: 30 })
    for (const end = height + 1_300; height < end && bench.exits.length < 1; height += 20) await bench.tick(height)
    const until = bench.store.get(FP(1))?.notes[b32(5)].openUntil
    assert.deepEqual([bench.exits.length, until, bench.reveals.length, bench.store.get(FP(1))?.last], [1, bench.state.height + 20, 0, 'relay:uncertain'])
    for (let at = bench.state.height + 1; at <= until!; at++) await bench.tick(at)
    assert.equal(bench.exits.length, 1, 'no second exit before the window has passed')
    // Past it the note is still unspent: exited now, once.
    for (let at = until! + 1; at < until! + 200 && bench.reveals.length === 0; at++) await bench.tick(at)
    assert.deepEqual([bench.exits.length, bench.reveals.length, bench.reveals[0]?.address, bench.store.get(FP(1))?.notes[b32(5)].state], [2, 1, HOME, 'sent'])
    // Another vault's note was exited by its owner a moment before: the relay says so, and the note is done.
    const other = bench.vault(2, { notes: [benchNote(8, HOME, request)] })
    await take(bench, other)
    bench.answers.push({ status: 409, body: { error: 'x', code: 'NOTE_EXITED' } })
    await bench.tick()
    assert.deepEqual([bare(bench.store.get(FP(2))?.notes[b32(8)]), bench.reveals.length, bench.counters()['hops.drive.note_spent_elsewhere']], [{ notBefore: 0, state: 'done' }, 1, 1])
  } finally { bench.close() }
})

test('Bunker-K: a released SLOW request in the queue is redirected home with the mode\'s destination proof', async () => {
  const bench = await createDriveBench()
  try {
    const spent = { status: { state: 'spent' as const, kind: 'slow1', height: 990, child: null }, payable: false }
    const line = bench.vault(1, { notes: [benchNote(5, HOME, spent)], queue: [{ item: { id: 7, denom: 'rune', recipient: address(99), amount: '500000000', paid: '0' }, generation: 0, home: HOME, pays_home: false }] })
    await take(bench, line)
    bench.state.mode.bunkerK = true
    await bench.tick(1_000)
    const call = bench.calls().find(item => item.command === 'redirect-home')!
    assert.deepEqual([call.id, call.mode], ['7', 'bunker-k'])
    assert.deepEqual([bench.redirects.length, bench.redirects[0].id, bench.redirects[0].home, 'proof' in bench.redirects[0]], [1, 7, HOME, true])
    assert.equal(bench.store.get(FP(1))?.redirects['7'].state, 'sent')
    // In Bunker-P nothing is sent (the proxy cancels pending requests there and releases none).
    const other = bench.vault(2, { notes: [benchNote(8, HOME, spent)], queue: [{ item: { id: 9, denom: 'rune', recipient: address(99), amount: '500000000', paid: '0' }, generation: 0, home: HOME, pays_home: false }] })
    await take(bench, other)
    bench.state.mode.bunkerK = false
    bench.state.mode.bunkerP = true
    for (let height = 1_001; height < 1_100; height += 9) assert.equal((await bench.tick(height)).outcome, 'paused')
    assert.deepEqual([bench.redirects.length, bench.calls().filter(item => item.command === 'redirect-home').length], [1, 1])
  } finally { bench.close() }
})

test('a vault whose notes the person\'s own page spent: nothing is sent, and the package is kept to its expiry for a note that may still come', async () => {
  const bench = await createDriveBench()
  try {
    const spent = { status: { state: 'spent' as const, kind: 'fast1', height: 990, child: 3 }, payable: false }
    // The change note of a whole-note spend is empty: it is no note to pay and does not keep the package.
    const line = bench.vault(1, { notes: [benchNote(5, HOME, spent), benchNote(6, HOME, spent), benchNote(7, HOME, { amount: '0', payable: false })] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 2_000 }] })
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.deepEqual([bench.sent.length, pays(bench).length, bench.store.size(), bench.lines], [0, 0, 1, []])
    // A second send to the same pay-in is returned into the same vault (the standing order allows it): a new note, which no plan entry is left
    // for (the one entry is for the first return's slot, whose time is not yet). It is found at the next look, within 100 blocks, and paid at once.
    bench.world.vaults[line].notes.push(benchNote(9, HOME))
    bench.writeWorld()
    let paidAt: number | undefined
    for (let height = 1_001; height <= 1_100 && paidAt === undefined; height++) if ((await bench.tick(height)).paid) paidAt = height
    assert.deepEqual([paidAt, paid(bench)], [1_100, [b32(109)]])
    assert.equal((await bench.tick(9_001)).done, 1)
  } finally { bench.close() }
})

test('expiry, a driver: a package is never dropped while its vault has a note to pay; past its expiry it stops waiting for the plan, pays everything home at once, and only then leaves', async () => {
  const bench = await createDriveBench()
  try {
    // Three notes with times inside the package's life; the node could not act before the expiry (it was not active).
    const line = bench.vault(1, { notes: [benchNote(5, HOME), benchNote(6, HOME), benchNote(7, HOME, { index: null, status: { state: 'pending' }, payable: false })] })
    await take(bench, line, { expires_height: 1_050, plan: [{ slot_k: 0, not_before_height: 1_040 }, { slot_k: 1, not_before_height: 1_050 }, { slot_k: 2, not_before_height: 1_050 }] })
    await bench.tick(1_000)
    bench.state.gateOpen = false
    for (let height = 1_001; height <= 1_060; height += 3) assert.equal((await bench.tick(height)).outcome, 'not_serving')
    bench.state.gateOpen = true
    // Past the expiry: not dropped. The first tick pays one note (one proof a package a tick), the next the other.
    assert.deepEqual(await bench.tick(1_061), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    assert.deepEqual(await bench.tick(1_062), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    assert.deepEqual(paid(bench), [b32(105), b32(106)])
    // Both are spent, and a third note is still in the admission window: the package stays for it, however long ago it expired.
    for (let height = 1_063; height < 1_300; height += 9) assert.equal((await bench.tick(height)).done, 0)
    assert.equal(bench.store.size(), 1)
    assert.equal(bench.metrics.flush().gauges['hops.drive.overdue'], 1, 'the operator sees a package kept past its expiry')
    // Admitted, with a plan time that no longer counts: paid at the next look. Then, with a reading that shows nothing left, the package leaves.
    bench.world.vaults[line].notes[2] = benchNote(7, HOME)
    bench.writeWorld()
    let paidAt: number | undefined
    for (let height = 1_300; height < 1_420 && paidAt === undefined; height++) if ((await bench.tick(height)).paid) paidAt = height
    assert.ok(paidAt !== undefined)
    assert.deepEqual(paid(bench), [b32(105), b32(106), b32(107)])
    assert.deepEqual(await bench.tick(paidAt! + 1), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 1 })
    assert.deepEqual([bench.store.size(), readdirSync(join(bench.dir, 'packages')).length], [0, 0])
  } finally { bench.close() }
})

test('expiry: a payment the relay refuses keeps the package past its expiry and is tried again; a vault with nothing to pay leaves at its expiry, and not on a reading that failed', async () => {
  const bench = await createDriveBench()
  try {
    const owing = bench.vault(1, { notes: [benchNote(5, HOME)] })
    const empty = bench.vault(2, { notes: [] })
    const spent = bench.vault(3, { notes: [benchNote(8, HOME, { status: { state: 'spent', kind: 'fast1', height: 990, child: null }, payable: false, slow_request: null })] })
    await take(bench, owing, { expires_height: 1_020 })
    await take(bench, empty, { expires_height: 1_020 })
    await take(bench, spent, { expires_height: 1_020, plan: [{ slot_k: 0, not_before_height: 1_020 }] })
    // The relay refuses the first package's payment for reasons of its own (the chain would not take it), again and again.
    for (let height = 1_000; height <= 1_020; height++) { if (bench.answers.length === 0) bench.answers.push({ status: 409, body: { error: 'x', code: 'CHAIN_REFUSED', kind: 'DenomDisabled' } }); await bench.tick(height) }
    assert.deepEqual([bench.store.get(FP(1))?.last, bench.store.get(FP(2)) !== undefined, bench.store.get(FP(3)) !== undefined], ['relay:chain_refused', true, true], 'the spent vault and the empty one both stay until the expiry')
    // At the expiry the prover gives no answer: nothing is dropped on a reading that failed.
    bench.world.notes_error = 'REPLAY'
    bench.writeWorld()
    await bench.tick(1_021)
    await bench.tick(1_022)
    assert.equal(bench.store.size(), 3)
    delete bench.world.notes_error
    bench.writeWorld()
    // With a reading again: the empty vault and the spent one leave (nothing of them is left to pay), the one with an unspent note stays.
    for (let height = 1_023; height < 1_060 && bench.store.size() > 1; height++) { bench.answers.length = 0; bench.answers.push({ status: 409, body: { error: 'x', code: 'CHAIN_REFUSED', kind: 'DenomDisabled' } }); await bench.tick(height) }
    const dropped = bench.counters()
    assert.deepEqual([bench.store.get(FP(2)), bench.store.get(FP(3)), bench.store.get(FP(1)) !== undefined, dropped['hops.drive.dropped.expired'], dropped['hops.drive.dropped.done']], [undefined, undefined, true, 1, 1])
    // Hours later the relay takes the payment: paid, and then the package leaves.
    bench.answers.length = 0
    let paidAt: number | undefined
    for (let height = 1_060; height < 3_000 && paidAt === undefined; height += 5) if ((await bench.tick(height)).paid) paidAt = height
    assert.ok(paidAt !== undefined)
    assert.equal((await bench.tick(paidAt! + 1)).done, 1)
    assert.equal(bench.store.size(), 0)
  } finally { bench.close() }
})

test('expiry, a standby: it never drops a package whose vault has an unspent note or a pending SLOW request; past the expiry it pays everything home, then leaves', async () => {
  const bench = await createDriveBench()
  try {
    // The standby's height is 1,040 and the package expires at 1,050. The node is not active over both (a churn took it out).
    const line = bench.vault(1, { standby_after_height: 1_040, notes: [benchNote(5, HOME), benchNote(6, HOME, { slow_request: { nf: b32(106), recipient: address(99), release: 433_000 } })] })
    await take(bench, line, { expires_height: 1_050, plan: [{ slot_k: 0, not_before_height: 1_045 }, { slot_k: 1, not_before_height: 1_050 }] })
    assert.equal(bench.store.get(FP(1))?.role, 'standby')
    bench.state.gateOpen = false
    for (let height = 1_000; height <= 1_070; height += 2) assert.equal((await bench.tick(height)).outcome, 'not_serving')
    assert.equal(bench.store.size(), 1, 'not dropped at its expiry: its vault has notes to pay')
    bench.state.gateOpen = true
    // The note with the SLOW request first, then the other; the package leaves only when both are spent.
    assert.equal((await bench.tick(1_071)).paid, 1)
    assert.deepEqual(paid(bench), [b32(106)])
    assert.equal(bench.store.size(), 1)
    assert.equal((await bench.tick(1_072)).paid, 1)
    assert.deepEqual(paid(bench), [b32(106), b32(105)])
    assert.deepEqual(await bench.tick(1_073), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 1 })
    assert.equal(bench.store.size(), 0)

    // The same in Bunker-K: past its height the standby ends the SLOW request by the exit to home, and pays the other note when the mode has ended.
    const bunker = bench.vault(3, { standby_after_height: 1_140, notes: [benchNote(15, HOME), benchNote(16, HOME, { slow_request: { nf: b32(116), recipient: address(99), release: 433_000 } })] })
    bench.state.height = 1_100
    await take(bench, bunker, { expires_height: 1_150 })
    bench.state.mode.bunkerK = true
    for (let height = 1_101; height <= 1_140; height += 3) assert.equal((await bench.tick(height)).outcome, 'idle', 'a standby is not even read before its height')
    assert.deepEqual(await bench.tick(1_141), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    assert.deepEqual([bench.exits, bench.reveals[0].address, paid(bench).length], [[['exit_lock', 'exit_reveal']], HOME, 2])
    for (let height = 1_142; height <= 1_200; height++) await bench.tick(height)
    assert.deepEqual([bench.store.get(FP(3))?.notes[b32(15)].state, paid(bench).length], ['waiting', 2], 'the other note waits past the expiry while the mode lasts')
    bench.state.mode.bunkerK = false
    assert.equal((await bench.tick(1_201)).paid, 1)
    assert.deepEqual(paid(bench).slice(2), [b32(115)])
    assert.equal((await bench.tick(1_202)).done, 1)

    // A standby whose driver did everything: at its height it finds all spent, and leaves at the expiry; nothing is sent.
    const done = bench.vault(2, { standby_after_height: 2_040, notes: [benchNote(8, HOME, { status: { state: 'spent', kind: 'fast1', height: 2_010, child: null }, payable: false })] })
    bench.state.height = 2_000
    await take(bench, done, { expires_height: 2_050 })
    const before = bench.sent.length
    for (let height = 2_001; height <= 2_040; height += 13) assert.equal((await bench.tick(height)).outcome, 'idle')
    assert.deepEqual(await bench.tick(2_041), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.equal((await bench.tick(2_051)).done, 1)
    assert.equal(bench.sent.length, before)
  } finally { bench.close() }
})

test('a released SLOW request in the queue that is not on its way home is redirected home through the relay, once; the package stays until it is', async () => {
  const bench = await createDriveBench({ expiryBlocks: 60 })
  try {
    // Every note is spent, and the queue holds a payout of one of them to another address: a SLOW request somebody holding the key filed, released.
    const spent = { status: { state: 'spent' as const, kind: 'slow1', height: 990, child: null }, payable: false }
    const astrayItem = (id: number) => ({ item: { id, denom: 'rune', recipient: address(99), amount: '500000000', paid: '0' }, generation: 0, home: HOME, pays_home: false })
    const home = { item: { id: 8, denom: 'rune', recipient: HOME, amount: '500000000', paid: '100' }, generation: 0, home: HOME, pays_home: true }
    const line = bench.vault(1, { notes: [benchNote(5, HOME, spent), benchNote(6, HOME, spent)], queue: [astrayItem(7), home] })
    await take(bench, line, { expires_height: 1_030 })
    // The relay is busy the first time: nothing was sent, the redirect is tried again; the package is not done meanwhile.
    bench.answers.push({ status: 429, body: { error: 'x', code: 'BUSY', kind: 'signer_busy' }, retryAfter: 30 })
    assert.deepEqual(await bench.tick(1_000), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.deepEqual([bench.redirects.length, bench.store.get(FP(1))?.redirects], [1, { 7: { state: 'waiting' } }])
    await bench.tick(1_001)
    assert.equal(bench.redirects.length, 1, 'not the next block')
    await bench.tick(1_002)
    assert.deepEqual(bench.redirects, [{ id: 7, home: HOME, salt: 'ab'.repeat(32) }, { id: 7, home: HOME, salt: 'ab'.repeat(32) }], 'the binary\'s queue_redirect_home of that item, to the vault\'s home; the item on its way home is left alone')
    assert.equal(bench.store.get(FP(1))?.redirects['7'].state, 'sent')
    const call = bench.calls().find(item => item.command === 'redirect-home')!
    assert.deepEqual([call.id, call.mode, call.package_stdin, call.min_height], ['7', 'normal', true, 1_000])
    assert.equal(bench.lines.length, 1)
    assert.match(bench.lines[0], /driver package 0000000000000001: a released SLOW request of its vault was not on its way home and was redirected home/)
    assert.ok(!bench.lines[0].includes(HOME) && !bench.lines[0].includes(address(99)))
    assert.equal(bench.counters()['hops.drive.redirected'], 1)
    // The chain shows the item on its way home: nothing is left to bring home, and the package leaves at its expiry (1,030).
    assert.equal((await bench.tick(1_003)).done, 0)
    assert.equal(bench.redirects.length, 2)

    // An answer that does not say whether the redirect went out: no other for 20 blocks, and the package is kept past its expiry meanwhile.
    const other = bench.vault(2, { notes: [benchNote(9, HOME, spent)], queue: [astrayItem(11)] })
    await take(bench, other, { expires_height: 1_010 })
    bench.answers.push({ status: 503, body: { error: 'x', code: 'RELAY_UNAVAILABLE' }, retryAfter: 30 })
    await bench.tick(1_004)
    assert.deepEqual(bench.store.get(FP(2))?.redirects, { 11: { state: 'waiting', openUntil: 1_024 } })
    for (let height = 1_005; height <= 1_024; height++) await bench.tick(height)
    assert.deepEqual([bench.redirects.length, bench.store.get(FP(2)) !== undefined], [3, true], 'kept past 1,010: a payout of its vault is still astray')
    // A message of the binary that is not the redirect asked for is not sent.
    bench.world.redirect = { tamper: 'home' }
    bench.writeWorld()
    await bench.tick(1_025)
    assert.deepEqual([bench.redirects.length, bench.store.get(FP(2))?.last], [3, 'redirect:mismatch'])
    delete bench.world.redirect
    bench.writeWorld()
    for (let height = 1_026; height < 2_000 && bench.store.size() > 0; height += 3) await bench.tick(height)
    assert.deepEqual([bench.store.size(), bench.redirects.length, bench.counters()['hops.drive.dropped.done']], [0, 4, 2])
  } finally { bench.close() }
})

test('an escrow creation counts only when a transaction went out: a signer without an answer and the factory\'s refusal of the dry run use up none of the package\'s three', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder()
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW)] })
    await take(bench, line)
    const escrow = () => bench.store.get(FP(1))!.escrow!
    // The signer's RPC gives no answer before the broadcast, for a long while at the first payment: nothing left the node.
    bench.state.submitDown = true
    let height = 1_000
    for (; height < 1_400; height++) await bench.tick(height)
    assert.deepEqual([escrow().creates, escrow().created, bench.own.length, bench.sent.length, bench.store.get(FP(1))?.last], [0, false, 0, 0, 'escrow:unavailable'])
    // The signer answers again, and the factory refuses the dry run once: nothing was broadcast, nothing is counted.
    bench.state.submitDown = false
    bench.state.createRefusals.push('InvalidOrder')
    for (; bench.store.get(FP(1))?.last !== 'escrow:InvalidOrder'; height++) await bench.tick(height)
    assert.deepEqual([escrow().creates, bench.own.length], [0, 0])
    // An hour later the node tries again: the escrow is created with the package's first creation, and the note is paid.
    for (const end = height + 700; height < end && !bench.sent.length; height++) await bench.tick(height)
    assert.deepEqual([escrow().creates, escrow().created, bench.own.map(message => Object.keys(message.msg)[0]), paid(bench)], [1, true, ['create'], [b32(105)]])
    // What was counted is on the record.
    const again = await createDriveBench({ dir: bench.dir, escrowFactory: true })
    assert.equal(again.store.get(FP(1))?.escrow?.creates, 1)
    again.driver.stop()
  } finally { bench.close() }
})

test('three escrow creations that went out and failed in their block are the package\'s three: no fourth is sent, and nothing is paid to a home without its escrow', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder()
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW)] })
    await take(bench, line)
    bench.state.createFailures = 5
    let height = 1_000
    for (; height < 1_400; height++) await bench.tick(height)
    assert.deepEqual([bench.store.get(FP(1))?.escrow?.creates, bench.own.length, bench.sent.length, bench.store.get(FP(1))?.last], [3, 3, 0, 'escrow:create_limit'])
    // Somebody else creates the escrow (anyone may): the node pays into it.
    bench.state.contracts.add(BENCH_ESCROW)
    for (const end = height + 15_000; height < end && !bench.sent.length; height += 50) await bench.tick(height)
    assert.deepEqual([bench.own.length, paid(bench)], [3, [b32(105)]])
  } finally { bench.close() }
})

test('a home the proxy came to refuse since the intake (config.refused_recipients) gets no proof: the note is held, said once, and the others are paid', async () => {
  const bench = await createDriveBench()
  try {
    const other = address(42)
    const line = bench.vault(1, { generations: [[0, HOME], [1, other]], notes: [benchNote(1, HOME), benchNote(2, other, { generation: 1 })] })
    await take(bench, line)
    bench.state.refusedRecipients = [HOME]
    for (let height = 1_000; height < 1_010; height++) await bench.tick(height)
    assert.deepEqual([pays(bench), paid(bench)], [[b32(2)], [b32(102)]], 'no proof was made for the refused home')
    assert.deepEqual([bench.store.get(FP(1))?.last, bench.counters()['hops.drive.home_refused_by_proxy']], ['note:home_refused_by_proxy', 1])
    assert.equal(bench.lines.filter(text => text.includes('the proxy pays nothing to its home')).length, 1)
    assert.ok(!bench.lines.join('\n').includes(HOME))
    // The proxy takes the home again: paid at the next try, a day later at the latest.
    bench.state.refusedRecipients = []
    for (let height = 1_010; height < 16_000 && bench.sent.length < 2; height += 100) await bench.tick(height)
    assert.deepEqual(paid(bench), [b32(102), b32(101)])
  } finally { bench.close() }
})

test('the owner\'s own withdrawal is left where the owner sent it: a FAST payout in the queue that does not pay home is not redirected, and does not keep the package', async () => {
  const bench = await createDriveBench()
  try {
    // The owner took over with the swap code and withdrew a note to another address (a FAST payout to another address than home needs the device
    // factor, which no package holds), an amount the lanes queued. Next to it a released SLOW request, which only a holder of the spend key files.
    const spent = { status: { state: 'spent' as const, kind: 'fast1', height: 990, child: null }, payable: false }
    const queued = (id: number, source: Record<string, unknown>) => ({ item: { id, denom: 'rune', recipient: address(99), amount: '500000000', paid: '0', source }, generation: 0, home: HOME, pays_home: false })
    const line = bench.vault(1, { notes: [benchNote(5, HOME, spent), benchNote(6, HOME, spent)],
      queue: [queued(7, { fast: { stmt: 1, nf_a: b32(105), nf_b: null, hc: b32(0x60) } }), queued(8, { slow: { nf: b32(106), hd: b32(0x61) } })] })
    await take(bench, line, { expires_height: 1_030 })
    await bench.tick(1_000)
    assert.deepEqual(bench.redirects.map(redirect => redirect.id), [8], 'the SLOW request\'s payout is redirected home; the owner\'s own is not')
    assert.deepEqual(bench.calls().filter(call => call.command === 'redirect-home').map(call => call.id), ['8'])
    // The SLOW item is on its way home now; the owner's payout is still in the queue, on its way to the owner's address: nothing is left for this node.
    for (let height = 1_001; height <= 1_031; height++) await bench.tick(height)
    assert.deepEqual([bench.redirects.length, bench.store.size(), Object.keys(bench.store.get(FP(1))?.redirects ?? {})], [1, 0, []], 'the package has left, with the owner\'s payout untouched')
  } finally { bench.close() }
})

test('an escrow counts as empty below min_part: dust anyone sent there, or a remainder, makes the node neither swap nor look sooner, and the package leaves at its expiry', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder()
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW)] })
    await take(bench, line, { expires_height: 2_000 })
    assert.equal((await bench.tick(1_000)).paid, 1)
    assert.equal((await bench.tick(1_001)).swapped, 1)
    // Somebody sends one unit of RUNE to the escrow (0.02 RUNE of fee): below min_part (2 RUNE), which the escrow would not swap.
    bench.state.balances.set(BENCH_ESCROW, 1n)
    const before = looks(bench)
    for (let height = 1_002; height <= 1_500; height++) await bench.tick(height)
    assert.deepEqual([looks(bench) - before, bench.own.filter(message => 'swap' in message.msg).length, bench.store.get(FP(1))?.last], [5, 1, undefined], 'looked at every 100 blocks, as a package with nothing to do; no swap sent or tried')
    // A real part arrives later (a queued instalment): swapped within blocks.
    bench.state.balances.set(BENCH_ESCROW, 2n * RUNE)
    let swappedAt: number | undefined
    for (let height = 1_501; height <= 1_700 && swappedAt === undefined; height++) if ((await bench.tick(height)).swapped) swappedAt = height
    assert.ok(swappedAt !== undefined && swappedAt <= 1_601)
    // Dust again, up to the expiry: the package leaves there, with the dust left for the owner.
    bench.state.balances.set(BENCH_ESCROW, RUNE)
    assert.equal((await bench.tick(2_001)).done, 1)
    assert.deepEqual([bench.store.size(), bench.state.balances.get(BENCH_ESCROW)], [0, RUNE])
  } finally { bench.close() }
})

test('a day after its expiry a package leaves whatever is unpaid: a note the relay refuses for good does not keep the spend key at rest without an end', async () => {
  const bench = await createDriveBench()
  try {
    const line = bench.vault(1, { notes: [benchNote(5, HOME)] })
    const fine = bench.vault(2, { notes: [benchNote(6, HOME)] })
    await take(bench, line, { expires_height: 1_020 })
    await take(bench, fine, { expires_height: 20_000, plan: [{ slot_k: 0, not_before_height: 19_000 }] })
    // The relay refuses the first package's payment every time (the chain would not take it).
    const refusal = { status: 409, body: { error: 'x', code: 'CHAIN_REFUSED', kind: 'DenomDisabled' } }
    const tick = async (height: number) => { if (bench.answers.length === 0) bench.answers.push(refusal); return bench.tick(height) }
    for (let height = 1_000; height <= 1_020 + DROP_AFTER_EXPIRY_BLOCKS; height += 150) await tick(height)
    await tick(1_020 + DROP_AFTER_EXPIRY_BLOCKS)
    const tries = bench.sent.length
    assert.ok(tries >= 10, 'tried again and again past the expiry')
    assert.deepEqual([bench.store.get(FP(1))?.last, bench.metrics.flush().gauges['hops.drive.overdue'], bench.lines], ['relay:chain_refused', 1, []], 'kept, and counted as overdue, up to the last block of the day')
    // The next block: gone, with one line that names the package by its fingerprint and nothing else. The other package is not touched.
    assert.deepEqual(await tick(1_021 + DROP_AFTER_EXPIRY_BLOCKS), { outcome: 'idle', looked: 0, paid: 0, swapped: 0, done: 1 })
    assert.deepEqual([bench.store.get(FP(1)), bench.store.get(FP(2)) !== undefined, readdirSync(join(bench.dir, 'packages')).length, bench.counters()['hops.drive.dropped.overdue']], [undefined, true, 1, 1])
    assert.deepEqual(bench.lines, ['HOPS node: driver package 0000000000000001: dropped 14400 blocks after its expiry with something of its vault still unpaid; its owner handles it with the swap code'])
    assert.equal(bench.sent.length, tries)
  } finally { bench.close() }
})

test('a swap THORChain refunds is not sent again every block: the next waits 10 blocks, then twice as long each time the RUNE comes back with nothing new paid in, across a restart; a new payment is swapped at once', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder()
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW), benchNote(6, BENCH_ESCROW)] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_000 }, { slot_k: 1, not_before_height: 1_400 }] })
    assert.equal((await bench.tick(1_000)).paid, 1)
    // THORChain refunds every swap: the RUNE is back at the escrow in the same block, less 0.04 RUNE (the swap's fee and the refund's).
    bench.state.refundFee = 4_000_000n
    const swapsAt: number[] = []
    let height = 1_001
    for (; height <= 1_200; height++) if ((await bench.tick(height)).swapped) swapsAt.push(height)
    assert.deepEqual(swapsAt, [1_001, 1_011, 1_031, 1_071, 1_151], 'the first at once; then 10, 20, 40 and 80 blocks after the one before')
    assert.equal(bench.state.balances.get(BENCH_ESCROW), 5n * RUNE - 5n * 4_000_000n, 'five fees in 200 blocks, where a swap a block would have cost 200')
    assert.deepEqual([bench.store.get(FP(1))?.escrow?.swapHeight, bench.store.get(FP(1))?.escrow?.swapMark, bench.store.get(FP(1))?.escrow?.swapReturns, bench.store.get(FP(1))?.last], [1_151, '1/0', 4, 'swap:refunded'])
    // The node restarts: the wait is on the record, so it does not start over (the next is due 160 blocks after 1,151).
    bench.driver.stop()
    const again = await createDriveBench({ dir: bench.dir, escrowFactory: true })
    again.state.balances.set(BENCH_ESCROW, bench.state.balances.get(BENCH_ESCROW)!)
    again.state.contracts.add(BENCH_ESCROW)
    again.state.refundFee = 4_000_000n
    for (; height <= 1_399; height++) if ((await again.tick(height)).swapped) swapsAt.push(height)
    assert.deepEqual(swapsAt.slice(5), [1_311])
    // The second note is paid at its time: a new part at the escrow. Swapped at once (the wait was to 1,631), and the count starts over.
    again.state.refundFee = undefined
    assert.deepEqual(await again.tick(1_400), { outcome: 'ran', looked: 1, paid: 1, swapped: 1, done: 0 })
    assert.deepEqual([again.store.get(FP(1))?.escrow?.swapHeight, again.store.get(FP(1))?.escrow?.swapMark, again.store.get(FP(1))?.escrow?.swapReturns], [1_400, '2/0', 0])
    // That one went through (the escrow is empty): nothing more is sent.
    const swaps = again.own.filter(message => 'swap' in message.msg).length
    for (height = 1_401; height <= 1_600; height += 7) await again.tick(height)
    assert.equal(again.own.filter(message => 'swap' in message.msg).length, swaps)
    const counters = again.counters()
    assert.deepEqual([counters['hops.drive.escrow_swapped'], counters['hops.drive.escrow_swap_refunded']], [2, 1], 'of the two swaps since the restart, one was a refunded one sent again')
    again.driver.stop()
  } finally { bench.close() }
})

test('what the payout queue pays the escrow is a new payment too: an instalment that arrives after a swap is swapped at once, not held back as a refund', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder()
    bench.state.contracts.add(BENCH_ESCROW)
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW)] })
    await take(bench, line)
    const item = (paid: string) => ({ id: 1, seq: 1, denom: 'rune', recipient: BENCH_ESCROW, amount: '900000000', paid, created: 1, eligible: 2, source: { fast: { stmt: 1, nf_a: b32(105), nf_b: null, hc: b32(2) } }, audit_only: false, watch: null })
    assert.equal((await bench.tick(1_000)).paid, 1)
    // The lanes queued the payout: a first instalment of 3 RUNE is at the escrow.
    bench.state.balances.set(BENCH_ESCROW, 3n * RUNE)
    bench.state.queue = [item('300000000')]
    assert.equal((await bench.tick(1_001)).swapped, 1)
    // The next instalment, two blocks later: the queue has paid more, so this is no refund.
    bench.state.balances.set(BENCH_ESCROW, 3n * RUNE)
    bench.state.queue = [item('600000000')]
    assert.equal((await bench.tick(1_003)).swapped, 1)
    assert.deepEqual([bench.store.get(FP(1))?.escrow?.swapMark, bench.store.get(FP(1))?.escrow?.swapReturns], ['1/600000000', 0])
    // The same balance again with nothing new paid by the queue or the vault: that is a refund, and it waits.
    bench.state.balances.set(BENCH_ESCROW, 3n * RUNE)
    for (let height = 1_004; height < 1_013; height++) assert.equal((await bench.tick(height)).swapped, 0, `at ${height}`)
    assert.equal((await bench.tick(1_013)).swapped, 1)
  } finally { bench.close() }
})

test('a package\'s record never holds more notes than the store reads back: a vault with more is driven up to the bound, said once, and its record survives a restart', async () => {
  const bench = await createDriveBench()
  try {
    // 300 notes under one package (no vault made for one swap has that many): each far in the future by the plan, so none is paid here.
    const cm = (index: number) => (index + 1).toString(16).padStart(64, '0')
    const many = Array.from({ length: 300 }, (_unused, index) => benchNote(1, HOME, { index: index + 1, cm: cm(index), nf: (index + 1).toString(16).padStart(64, 'f') }))
    const line = bench.vault(1, { notes: many })
    await take(bench, line, { plan: Array.from({ length: 16 }, (_unused, slot) => ({ slot_k: slot, not_before_height: 8_000 })), expires_height: 9_000 })
    bench.state.gateOpen = false
    await bench.tick(1_000)
    await bench.tick(1_020)
    assert.deepEqual([Object.keys(bench.store.get(FP(1))!.notes).length, bench.counters()['hops.drive.note_records_full'], bench.store.get(FP(1))?.last], [256, 2, undefined])
    assert.equal(bench.lines.filter(text => text.includes('more notes than a package\'s record holds')).length, 1)
    // The record on disk is one the store reads back: the package is still there after a restart.
    const again = await createDriveBench({ dir: bench.dir })
    assert.equal(Object.keys(again.store.get(FP(1))?.notes ?? {}).length, 256)
    again.driver.stop()
  } finally { bench.close() }
})

// NODE STEP 3 (FU-N2, errata E-107): a private swap from any coin, end to end on the driver's side. The escrow swaps only the coin its order
// names; a note of another coin is not paid into it by the plan (it would sit in the public escrow until the owner reclaims it): it stays in the
// vault while the package lives, and past the expiry it is paid there before the package leaves (G7 review 2: nothing is left to the package's
// key). A refunded swap waits in the order's coin as in RUNE (10, 20, 40, 80 blocks); a new payment is a new part.
test('NODE STEP 3: an escrow from THOR.TCY: a note of another coin is not paid into it by the plan; refunds back off; a new part swaps at once; past the expiry the other coin goes there, then the package leaves', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder({ from: 'THOR.TCY' })
    bench.state.escrowOrder = order
    bench.state.balanceDenom = 'tcy'
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [
      benchNote(5, BENCH_ESCROW, { denom: 'tcy' }), benchNote(6, BENCH_ESCROW, { denom: 'rune' }), benchNote(7, BENCH_ESCROW, { denom: 'tcy', amount: (3n * RUNE).toString() }),
    ] })
    await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_000 }, { slot_k: 1, not_before_height: 1_000 }, { slot_k: 2, not_before_height: 1_300 }] })
    assert.equal((await bench.tick(1_000)).paid, 1)
    assert.deepEqual(paid(bench), [b32(105)], 'the TCY note; the RUNE note is no part of a swap from TCY')
    assert.deepEqual(bench.own, [{ contract: BENCH_FACTORY, msg: { create: { order } } }])
    assert.equal(bench.state.thresholdsAsked[0], 'tcy', 'the part size is read in the note\'s own coin')
    // THORChain refunds every swap, in the coin that went: back at the escrow less 0.01 TCY each time.
    bench.state.refundFee = 1_000_000n
    const swapsAt: number[] = []
    for (let height = 1_001; height < 1_300; height++) if ((await bench.tick(height)).swapped) swapsAt.push(height)
    assert.deepEqual(swapsAt, [1_001, 1_011, 1_031, 1_071, 1_151], 'the first at once; then 10, 20, 40 and 80 blocks after the one before')
    assert.deepEqual(paid(bench), [b32(105)], 'the RUNE note was due at 1,000 and is still not paid')
    // The third note is paid at its time: a new part, swapped at once (the wait was to 1,311).
    bench.state.refundFee = undefined
    assert.deepEqual(await bench.tick(1_300), { outcome: 'ran', looked: 1, paid: 1, swapped: 1, done: 0 })
    assert.deepEqual(paid(bench), [b32(105), b32(107)])
    // Nothing more to pay or swap while the package lives: the RUNE note stays unspent in the vault (the owner's).
    for (let height = 1_301; height <= 9_000; height += 97) assert.equal((await bench.tick(height)).paid, 0)
    assert.equal(bench.world.vaults[line].notes.find(note => note.cm === b32(6))?.status.state, 'unspent')
    assert.deepEqual(paid(bench), [b32(105), b32(107)])
    // Past the expiry it is paid into the escrow, which does not swap it (the owner reclaims it); then the package leaves.
    assert.deepEqual(await bench.tick(9_001), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    assert.equal((await bench.tick(9_002)).done, 1)
    assert.equal(bench.store.size(), 0)
    assert.deepEqual(paid(bench), [b32(105), b32(107), b32(106)])
    assert.deepEqual([bench.state.otherCoins.get(`${BENCH_ESCROW} rune`), bench.state.balances.get(BENCH_ESCROW)], [5n * RUNE, 0n])
    const counters = bench.counters()
    assert.deepEqual([counters['hops.drive.escrow_other_coin'], counters['hops.drive.escrow_swapped'], counters['hops.drive.escrow_swap_refunded']], [1, 6, 4])
    // One line, once, without the note, the destination or the order.
    assert.equal(bench.lines.filter(item => item.includes('another coin')).length, 1)
    assert.ok(!bench.lines.join('\n').includes('bc1q') && !bench.lines.join('\n').includes(b32(6)))
  } finally { bench.close() }
})

// G7 review 2: a note of another coin than the escrow swaps is not the plan's to pay, but the package's key must leave it nothing to redirect.
// Every package holder (the driver, the standby) holds the spend key, which files a SLOW request to any address on any note of the vault. Such
// a request on a note of another coin is ended as on any note: the note is paid home at once, into the escrow, where only the owner key's
// `reclaim` moves a coin the order does not swap (errata E-107 (2)); the package stays while the note is unpaid. Past the package's expiry such a
// note is paid there too before the package leaves: a request a holder files after that would find no note left.
const otherCoinSetups = [
  { label: 'an escrow from THOR.TCY, a RUNE note', order: () => benchOrder({ from: 'THOR.TCY' }), swaps: 'tcy', other: 'rune' },
  { label: 'an escrow from RUNE (the client\'s driven swap), a TCY note', order: () => benchOrder(), swaps: 'rune', other: 'tcy' },
] as const
const otherCoinBench = async (setup: typeof otherCoinSetups[number], notes: (denom: string) => Parameters<Bench['vault']>[1]['notes']) => {
  const bench = await createDriveBench({ escrowFactory: true })
  const order = setup.order()
  bench.state.escrowOrder = order
  bench.state.balanceDenom = setup.swaps
  const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: notes(setup.other) })
  return { bench, line }
}
const holdersRequest = { nf: b32(106), recipient: address(99), release: 433_000 }

for (const setup of otherCoinSetups) {
  test(`G7 review 2, ${setup.label}: a package holder's SLOW request on the note is ended by paying it into the escrow at once; the escrow does not swap it`, async () => {
    const { bench, line } = await otherCoinBench(setup, denom => [benchNote(6, BENCH_ESCROW, { denom })])
    try {
      await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 5_000 }] })
      await bench.tick(1_000)
      assert.deepEqual(paid(bench), [], 'not the plan\'s to pay')
      // The other package holder files a SLOW request on the note to its own address (released after about 30 days).
      bench.world.vaults[line].notes[0].slow_request = holdersRequest
      bench.writeWorld()
      for (let height = 1_001; height <= 1_200; height++) await bench.tick(height)
      assert.deepEqual(paid(bench), [b32(106)], 'paid home, the request with it')
      assert.deepEqual([bench.sent[0].recipient, bench.sent[0].denom, bench.sent[0].home_only], [BENCH_ESCROW, setup.other, true])
      assert.equal(bench.world.vaults[line].notes[0].status.state, 'spent')
      const counters = bench.counters()
      assert.deepEqual([counters['hops.drive.slow_request_ended'], counters['hops.drive.escrow_other_coin']], [1, 1])
      // At the escrow, in its own coin: no swap of it (the escrow swaps its order's coin only), the owner's to reclaim.
      assert.deepEqual([bench.state.otherCoins.get(`${BENCH_ESCROW} ${setup.other}`), bench.state.balances.get(BENCH_ESCROW) ?? 0n], [5n * RUNE, 0n])
      assert.deepEqual(bench.own.filter(message => 'swap' in message.msg), [])
      // The package stays to its expiry and leaves with nothing of the vault left to bring home.
      assert.equal(bench.store.size(), 1)
      assert.equal((await bench.tick(9_001)).done, 1)
      assert.equal(bench.store.size(), 0)
    } finally { bench.close() }
  })

  test(`G7 review 2, ${setup.label}: while the request is pending and the note cannot be paid, the package stays past its expiry; paid once it can be, then it leaves`, async () => {
    const { bench, line } = await otherCoinBench(setup, denom => [benchNote(6, BENCH_ESCROW, { denom, slow_request: holdersRequest })])
    try {
      await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 5_000 }] })
      // The proxy pays nothing to the home for now (`config.refused_recipients`): no payment goes, the request stays pending; tried again a day later.
      bench.state.refusedRecipients = [BENCH_ESCROW]
      for (let height = 1_000; height <= 1_200; height++) await bench.tick(height)
      assert.deepEqual(paid(bench), [])
      assert.equal(bench.counters()['hops.drive.home_refused_by_proxy'], 1, 'tried, and held by the proxy\'s refusal')
      let doneAt: number | undefined
      for (let height = 9_001; height <= 15_301 && doneAt === undefined; height += 100) if ((await bench.tick(height)).done) doneAt = height
      assert.equal(doneAt, undefined, 'not dropped at its expiry with a pending SLOW request on a vault note')
      assert.equal(bench.store.size(), 1)
      // The home is payable again: at the next try (a day after the first) the note is paid, the request ends, and the package leaves.
      bench.state.refusedRecipients = []
      for (let height = 15_302; height <= 15_700 && doneAt === undefined; height++) if ((await bench.tick(height)).done) doneAt = height
      assert.deepEqual(paid(bench), [b32(106)])
      assert.equal(bench.counters()['hops.drive.slow_request_ended'], 1)
      assert.ok(doneAt !== undefined && doneAt > 15_400, `then it leaves: ${doneAt}`)
      assert.equal(bench.world.vaults[line].notes[0].status.state, 'spent')
    } finally { bench.close() }
  })

  test(`G7 review 2, ${setup.label}: past the package's expiry the note is paid into the escrow before the package leaves, so a request filed later finds no note`, async () => {
    const { bench, line } = await otherCoinBench(setup, denom => [benchNote(5, BENCH_ESCROW, { denom: setup.swaps }), benchNote(6, BENCH_ESCROW, { denom })])
    try {
      await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_000 }, { slot_k: 1, not_before_height: 1_000 }] })
      for (let height = 1_000; height <= 9_000; height += 50) await bench.tick(height)
      assert.deepEqual(paid(bench), [b32(105)], 'during the package\'s life only the order\'s coin is paid')
      assert.equal(bench.world.vaults[line].notes[1].status.state, 'unspent', 'the other coin stays in the vault, the owner\'s')
      let doneAt: number | undefined
      for (let height = 9_001; height <= 9_200 && doneAt === undefined; height++) if ((await bench.tick(height)).done) doneAt = height
      assert.deepEqual(paid(bench), [b32(105), b32(106)], 'past the expiry: paid into the escrow before the package leaves')
      assert.ok(doneAt !== undefined && doneAt > 9_001, `it leaves at a later look: ${doneAt}`)
      assert.deepEqual([bench.sent[1].recipient, bench.sent[1].denom], [BENCH_ESCROW, setup.other])
      assert.equal(bench.state.otherCoins.get(`${BENCH_ESCROW} ${setup.other}`), 5n * RUNE)
      // Another copy of the package files a SLOW request now: there is no unspent note of the vault left for it.
      assert.deepEqual(bench.world.vaults[line].notes.filter(note => note.status.state === 'unspent'), [])
    } finally { bench.close() }
  })

  test(`G7 review 2, ${setup.label}: in Bunker-K the note with a holder's request leaves by the exit to home, into the escrow`, async () => {
    const { bench, line } = await otherCoinBench(setup, denom => [benchNote(6, BENCH_ESCROW, { denom, slow_request: holdersRequest })])
    try {
      await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 5_000 }] })
      bench.state.mode.bunkerK = true
      bench.world.exit = { audits: 1 }
      bench.writeWorld()
      for (let height = 1_000; height <= 1_010; height++) await bench.tick(height)
      assert.deepEqual(bench.exits, [['lineage_audit'], ['exit_lock', 'exit_reveal']])
      assert.deepEqual([bench.reveals.length, bench.reveals[0]?.address], [1, BENCH_ESCROW])
      assert.equal(bench.state.otherCoins.get(`${BENCH_ESCROW} ${setup.other}`), 5n * RUNE)
      assert.equal(bench.counters()['hops.drive.slow_request_ended'], 1)
    } finally { bench.close() }
  })
}

// G7 review 2: the refund wait of an escrow's swap holds while nothing new of the order's coin was paid in. A note of another coin spent in the
// vault (the owner's page) and a queued payout of another coin to the escrow are no part of a swap: they do not start the wait over, so the
// next swap still waits its turn (it would be refunded again, a fee each time).
for (const [label, other] of [['a note of another coin spent in the vault', 'note'], ['a queued payout of another coin to the escrow', 'queue']] as const) {
  test(`G7 review 2: after refunded swaps, ${label} does not start the refund wait over`, async () => {
    const bench = await createDriveBench({ escrowFactory: true })
    try {
      const order = benchOrder()
      bench.state.escrowOrder = order
      const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW), benchNote(6, BENCH_ESCROW, { denom: 'tcy' })] })
      await take(bench, line, { plan: [{ slot_k: 0, not_before_height: 1_000 }, { slot_k: 1, not_before_height: 1_000 }] })
      assert.equal((await bench.tick(1_000)).paid, 1)
      bench.state.refundFee = 4_000_000n
      const swapsAt: number[] = []
      for (let height = 1_001; height <= 1_320; height++) if ((await bench.tick(height)).swapped) swapsAt.push(height)
      assert.deepEqual(swapsAt, [1_001, 1_011, 1_031, 1_071, 1_151, 1_311])
      if (other === 'note') {
        // The owner's page takes the TCY note out of the vault (an exit): nothing reaches the escrow in RUNE.
        const note = bench.world.vaults[line].notes[1]
        note.status = { state: 'spent', kind: 'exit', height: 1_320, child: null }
        note.payable = false
      } else {
        bench.state.queue = [{ id: 3, seq: 1, denom: 'tcy', recipient: BENCH_ESCROW, amount: '500000000', paid: '200000000', created: 1, eligible: 2, source: { fast: {} }, audit_only: false, watch: null }]
      }
      bench.writeWorld()
      for (let height = 1_321; height <= 1_700; height++) if ((await bench.tick(height)).swapped) swapsAt.push(height)
      assert.deepEqual(swapsAt, [1_001, 1_011, 1_031, 1_071, 1_151, 1_311, 1_631], 'the next swap after the wait (320 blocks), and no other')
      assert.equal(bench.store.get(FP(1))?.escrow?.swapMark, '1/0')
    } finally { bench.close() }
  })
}

// NODE STEP 3 (FU-N2): a secured coin (`BTC-BTC`): the shares stay at the escrow until THORChain runs the swap, so the next look sees them with
// nothing new paid in and waits as after a refund (no second swap a block later), and the escrow's own lock (`SwapInFlight`) is a soft wait
// that costs no fee. A note of a synth is no part of it either.
test('NODE STEP 3: an escrow from BTC-BTC: a swap in flight is not sent again the next block; SwapInFlight waits; a note in another form of the coin is not paid there', async () => {
  const bench = await createDriveBench({ escrowFactory: true })
  try {
    const order = benchOrder({ from: 'BTC-BTC' })
    bench.state.escrowOrder = order
    bench.state.balanceDenom = 'btc-btc'
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [
      benchNote(5, BENCH_ESCROW, { denom: 'btc-btc' }), benchNote(6, BENCH_ESCROW, { denom: 'btc/btc' }),
    ] })
    await take(bench, line)
    assert.equal((await bench.tick(1_000)).paid, 1)
    assert.deepEqual(paid(bench), [b32(105)])
    // The swap goes; the shares stay at the escrow until it runs (the bench's refund of 0 keeps them all there).
    bench.state.refundFee = 0n
    assert.equal((await bench.tick(1_001)).swapped, 1)
    bench.state.swapRefusals.push('SwapInFlight')
    const swapsAt: number[] = []
    for (let height = 1_002; height < 1_100; height++) if ((await bench.tick(height)).swapped) swapsAt.push(height)
    // 1,011: the escrow's lock answers SwapInFlight (soft, nothing sent); the next try after 10 blocks more goes (the bench's escrow takes it).
    assert.ok(swapsAt.length >= 1 && swapsAt[0] > 1_011, `not again before the refund wait and the escrow's lock: ${swapsAt.join(',')}`)
    assert.equal(bench.counters()['hops.drive.escrow_swap_waiting'], 1)
    assert.deepEqual(paid(bench), [b32(105)], 'the synth note is no part of a swap from the secured coin')
  } finally { bench.close() }
})
