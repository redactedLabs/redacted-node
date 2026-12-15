import assert = require('node:assert/strict')
import test = require('node:test')

import { countingScreener } from '../testing/driveFixtures'
import { address } from '../testing/harness'
import { b32, BENCH_ESCROW, BENCH_FACTORY, benchNote, benchOrder, createDriveBench } from '../testing/driveBench'

/**
 * Stage B, the driven exit: what the screening knows of a package, and when (the review of 2026-11-10, finding 3). Against the node's real
 * screener (v2/screening/screener.ts) over a provider that counts what is asked online and a record that keeps what is written: the hand-over
 * asks nothing online and writes nothing; the line is written when a payment is about to be public.
 */
const HOME = address(41)
const envelopeOf = (line: string, extra: Record<string, unknown> = {}) => ({ v: 1, package: line, plan: [], expires_height: 9_000, ...extra })
const codeOf = (answer: { status: number; body: Record<string, unknown> }) => [answer.status, answer.body.code, answer.body.kind]

test('the hand-over of a package asks nothing online and writes nothing on the screening record, for a driver as for a standby: no line names a home or a destination before a payment', async () => {
  const { screener, asked, record } = countingScreener()
  const bench = await createDriveBench({ escrowFactory: true, screener })
  try {
    const order = benchOrder()
    const plain = bench.vault(1, { notes: [benchNote(1, HOME)] })
    const swap = bench.vault(2, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW)] })
    const standby = bench.vault(3, { standby_after_height: 5_000, notes: [benchNote(7, address(43))] })
    for (const line of [plain, swap, standby]) assert.equal((await bench.offer(envelopeOf(line, { plan: [{ slot_k: 0, not_before_height: 2_000 }] }))).status, 202)
    assert.deepEqual([asked, record, bench.counters()['hops.drive.offer_no_local_list']], [[], [], undefined], 'three packages taken: no online call, no line')
    // Hours pass with the page closed: the packages are looked at, nothing is due, and still nothing is asked or written.
    for (let height = 1_000; height < 2_000; height += 97) await bench.tick(height)
    assert.deepEqual([asked, record], [[], []])
    // The first payment into the escrow is about to be public: now the swap's destination is screened, online, with its line on the record.
    assert.equal((await bench.tick(2_000)).paid, 2)
    assert.deepEqual(asked.map(query => [query.chain, query.address]), [['BTC', order.destination]])
    assert.deepEqual(record.map(decision => [decision.chain, decision.address, decision.result]), [['BTC', order.destination, 'clean']])
    // (The plain home's own line is the relay's, written by its screen of the withdrawal it sends: integration/drive.test.ts.)
    assert.ok(!JSON.stringify(record).includes(address(43)), 'nothing of the standby\'s package, whose height has not come')
  } finally { bench.close() }
})

test('a home or a destination on one of the node\'s own lists refuses the package at the hand-over, with the refusal on the record and still no online call', async () => {
  const listedHome = address(66)
  const { screener, asked, record } = countingScreener({ inSnapshot: [listedHome, 'bc1qlisted00000000000000000000000000000000'] })
  const bench = await createDriveBench({ escrowFactory: true, screener })
  try {
    const refused = bench.vault(1, { notes: [benchNote(1, listedHome)] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(refused))), [400, 'RECIPIENT_REFUSED', 'flagged'])
    assert.deepEqual(record.map(decision => [decision.address, decision.result, decision.basis, decision.purposes]), [[listedHome, 'flagged', 'ozone_snapshot', ['withdraw_recipient']]])
    assert.deepEqual([asked, bench.store.size()], [[], 0])
    // A swap whose destination is on a chain this node does not screen could never be started by it: refused at once, with no line (nothing was decided about an address).
    const unscreened = benchOrder({ asset: 'DOGE.DOGE', destination: 'DH5yaieqoZN36fDVciNyRueRGvGLR3mr7L' })
    const elsewhere = bench.vault(2, { escrows: [[0, { order: unscreened, factory: BENCH_FACTORY, code_checksum: b32(9) }]], generations: [[0, address(6, 32)]], notes: [] })
    assert.deepEqual(codeOf(await bench.offer(envelopeOf(elsewhere))), [400, 'RECIPIENT_REFUSED', 'unscreenable'])
    assert.deepEqual([asked, record.length], [[], 1])
  } finally { bench.close() }
})

test('a destination only the live screening knows as listed is found when the first payment is about to be public: nothing is paid into the escrow, and the line is written then', async () => {
  const order = benchOrder()
  const { screener, asked, record } = countingScreener({ onlineOnly: [String(order.destination)] })
  const bench = await createDriveBench({ escrowFactory: true, screener })
  try {
    const line = bench.vault(1, { escrows: [[0, { order, factory: BENCH_FACTORY, code_checksum: b32(9) }]], notes: [benchNote(5, BENCH_ESCROW)] })
    assert.equal((await bench.offer(envelopeOf(line, { plan: [{ slot_k: 0, not_before_height: 1_500 }] }))).status, 202, 'the node\'s own lists do not know it')
    for (let height = 1_000; height < 1_500; height += 97) await bench.tick(height)
    assert.deepEqual([asked, record], [[], []])
    assert.deepEqual(await bench.tick(1_500), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
    assert.deepEqual(record.map(decision => [decision.address, decision.result]), [[order.destination, 'flagged']])
    assert.deepEqual([bench.sent.length, bench.calls().filter(call => call.command === 'pay').length, bench.own.length, bench.store.get('0000000000000001')?.last], [0, 0, 0, 'note:destination_refused'],
      'no proof, no escrow created, nothing paid')
    assert.equal(bench.lines.length, 1)
    assert.match(bench.lines[0], /driver package 0000000000000001: nothing is paid into its escrow: the swap's destination is refused by the screening now/)
    assert.ok(!bench.lines[0].includes(String(order.destination)))
  } finally { bench.close() }
})

test('a node without a local list (no verified snapshot yet) takes the package without a verdict and without asking online; the payment\'s screening decides', async () => {
  const { screener, asked, record } = countingScreener({ noSnapshot: true })
  const bench = await createDriveBench({ screener })
  try {
    const line = bench.vault(1, { notes: [benchNote(1, HOME)] })
    assert.equal((await bench.offer(envelopeOf(line))).status, 202)
    assert.deepEqual([asked, record, bench.counters()['hops.drive.offer_no_local_list']], [[], [], 1])
  } finally { bench.close() }
})
