import assert = require('node:assert/strict')
import test = require('node:test')

import { createRelayMetrics } from '../../v2/metrics'
import { address } from '../testing/harness'
import { createMockProxy } from '../testing/mockProxy'
import { createClassCutNotice, createHopsChainReader, HopsChain, MAX_CLASS_QUEUE_DENOMS, QUEUED_DENOMS_MAX_PAGES, QUEUED_DENOMS_PAGE, queueDenomsOf } from './chain'
import { CLASS_DENOMS_PER_CHECK, createQueueCrank } from './cranks'
import { HopsMonitor, HopsSnapshot } from './monitor'
import { createSecondProofStore } from './secondProofs'
import { createMockVerifier } from './verifiers'
import { createQueueWatcher } from './watch'

// Errata E-84 (release C): a token covered only by the default class `*` has a lane and a queue of its own under its name, but `denoms {}`
// names no such token. The node takes the class denominations from what the proxy holds, so that its queue crank releases, its watch
// second-proves and challenges, and the feeds show the queued withdrawals of every token, not only the listed ones (VERIFY-node, high).

const entry = (denom: string) => ({ config: { denom }, pending: null })

test('queueDenomsOf: the listed denominations; with the class listed, every valid native denomination the proxy holds without an entry of its own, `*` never', () => {
  const held = new Map<string, bigint>([['rune', 5n], ['x/kuji', 10n], ['thor.lqdy', 3n], ['x/empty', 0n], ['*', 9n], ['1bad', 4n]])
  // Release B: no class, only the listed ones (whatever the proxy holds).
  assert.deepEqual(queueDenomsOf([entry('rune'), entry('btc-btc')], held), { denoms: ['btc-btc', 'rune'], named: ['btc-btc', 'rune'], classed: [], capped: false })
  // Release C with the class: the listed ones and the held class tokens (an empty balance has nothing to pay; `*` and an invalid name are none).
  assert.deepEqual(queueDenomsOf([entry('*'), entry('rune')], held), { denoms: ['rune', 'thor.lqdy', 'x/kuji'], named: ['rune'], classed: ['thor.lqdy', 'x/kuji'], capped: false })
  // Bounded where the names come from the balances: anyone can send a token to the proxy. The cut is said (`capped`).
  const many = new Map<string, bigint>(Array.from({ length: MAX_CLASS_QUEUE_DENOMS + 5 }, (_unused, index) => [`x/t${String(index).padStart(4, '0')}`, 1n]))
  const capped = queueDenomsOf([entry('*'), entry('rune')], many)
  assert.equal(capped.capped, true)
  assert.equal(capped.denoms.length, MAX_CLASS_QUEUE_DENOMS + 1)
  assert.equal(capped.classed.length, MAX_CLASS_QUEUE_DENOMS)
  assert.throws(() => queueDenomsOf([{ config: {} }], held))
})

test('FU-REVIEW6: queueDenomsOf never cuts the class coins queued_denoms names (each has a queued payout); a reading that did not end is said', () => {
  const queued = Array.from({ length: MAX_CLASS_QUEUE_DENOMS + 5 }, (_unused, index) => `x/a${String(index).padStart(4, '0')}`)
  const all = queueDenomsOf([entry('*'), entry('rune')], undefined, [...queued, 'x/ruji', 'rune'])
  assert.equal(all.capped, false)
  assert.equal(all.classed.length, MAX_CLASS_QUEUE_DENOMS + 6, 'every queued class coin, past the balances\' bound')
  assert.ok(all.classed.includes('x/ruji') && !all.classed.includes('rune'), 'a named coin is never a class coin')
  assert.deepEqual(all.named, ['rune'])
  assert.equal(all.denoms.length, MAX_CLASS_QUEUE_DENOMS + 7)
  assert.equal(queueDenomsOf([entry('*'), entry('rune')], undefined, ['x/ruji'], false).capped, true, 'a queued_denoms reading that stopped at its page bound')
  // Without the class (release B) nothing of the queue's list counts, and nothing is cut.
  assert.deepEqual(queueDenomsOf([entry('rune')], undefined, ['x/ruji'], false), { denoms: ['rune'], named: ['rune'], classed: [], capped: false })
})

test('FU-REVIEW6: the reader follows queued_denoms to its end, and stops only at QUEUED_DENOMS_MAX_PAGES (an answer that never ends), saying so', async () => {
  let pages = 0
  let endless = false
  const reader = createHopsChainReader({
    proxy: 'thor1proxy', height: async () => 10, balancesAt: async () => new Map(),
    query: async () => { throw new Error('not asked here') },
    queryAt: async (_contract, message) => {
      if ('denoms' in message) return { denoms: [{ config: { denom: '*' }, pending: null }, { config: { denom: 'rune' }, pending: null }] }
      const { start_after: startAfter } = (message as { queued_denoms: { start_after: string | null } }).queued_denoms
      pages++
      const from = startAfter === null ? 0 : Number(startAfter.slice(4)) + 1
      const length = endless ? QUEUED_DENOMS_PAGE : Math.max(0, Math.min(QUEUED_DENOMS_PAGE, 2_345 - from))
      return { denoms: Array.from({ length }, (_unused, index) => ({ denom: `x/q${String(from + index).padStart(7, '0')}`, class: true, queued: '1', head_seq: 0, next_seq: 1 })) }
    },
  })
  const kinds = await reader.queueDenomKinds!()
  assert.deepEqual([kinds.classed.length, kinds.capped, pages], [2_345, false, 24], 'every page, the last a short one')
  assert.deepEqual(kinds.named, ['rune'])
  assert.deepEqual(await reader.denoms(), kinds.denoms)
  assert.equal((await reader.queueDenomsAt!(10)).length, 2_346)
  endless = true
  pages = 0
  const cut = await reader.queueDenomKinds!()
  assert.deepEqual([cut.classed.length, cut.capped, pages], [QUEUED_DENOMS_MAX_PAGES * QUEUED_DENOMS_PAGE, true, QUEUED_DENOMS_MAX_PAGES])
})

const servingSnapshot = { mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true },
  config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot

/** A chain of named coins and class coins, each with a payout due, its lane failing where `failing` says. */
const turnChain = (named: string[], classed: string[], failing = new Set<string>()): Pick<HopsChain, 'height' | 'denoms' | 'queueDenomKinds' | 'queue' | 'lane'> => ({
  height: async () => 1_000,
  denoms: async () => [...named, ...classed].sort(),
  queueDenomKinds: async () => ({ denoms: [...named, ...classed].sort(), named, classed, capped: false }),
  queue: async denom => [{ id: 1, seq: 1, denom, recipient: address(6), amount: 30n, fee: 0n, paid: 0n, lastEpoch: 0, paidInEpoch: 0n, created: 100, eligible: 900,
    auditOnly: false, parked: false, lastInstalment: 0n, source: { kind: 'fast', stmt: 1, nfA: 'aa'.repeat(32), hc: 'bb'.repeat(32) } }],
  lane: async denom => {
    if (failing.has(denom)) throw new Error('no answer')
    return { denom, watch: 0n, alarmActive: false, queueLast: 0, queueLevel: 0n, queuedOutflow: 0n }
  },
})

test('FU-REVIEW6: the queue crank reads the named coins at every check and the class coins in turn from a random place, wrapping, each within ceil(coins / per check) checks', async () => {
  assert.equal(CLASS_DENOMS_PER_CHECK, 128)
  const classed = ['x/c0', 'x/c1', 'x/c2', 'x/c3', 'x/c4', 'x/c5', 'x/c6']
  const metrics = createRelayMetrics()
  const log: string[] = []
  let sent: string[] = []
  const randoms = [0.8]
  const crank = createQueueCrank({
    chain: turnChain(['btc-btc', 'rune'], classed),
    monitor: { snapshot: () => servingSnapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async denom => { sent.push(denom); return { txHash: 'Q', height: 1_000, code: 0 } } },
    jitterMs: 0, minBlocks: 60, classPerCheck: 3, random: () => randoms.shift() ?? 0, metrics, log: line => log.push(line),
  })
  const turns: string[][] = []
  for (let tick = 0; tick < 4; tick++) {
    sent = []
    assert.equal(await crank.tick(), 'released')
    turns.push(sent)
  }
  // The first check starts at floor(0.8 * 7) = 5; then each goes on after the last one read, wrapping at the end.
  assert.deepEqual(turns, [
    ['btc-btc', 'rune', 'x/c5', 'x/c6', 'x/c0'],
    ['btc-btc', 'rune', 'x/c1', 'x/c2', 'x/c3'],
    ['btc-btc', 'rune', 'x/c4', 'x/c5', 'x/c6'],
    ['btc-btc', 'rune', 'x/c0', 'x/c1', 'x/c2'],
  ])
  assert.deepEqual(new Set(turns.slice(0, Math.ceil(classed.length / 3)).flat()), new Set(['btc-btc', 'rune', ...classed]), 'all of them within ceil(7 / 3) = 3 checks')
  const gauges = metrics.flush().gauges
  assert.deepEqual([gauges['hops.crank.queue.class_denoms'], gauges['hops.crank.queue.class_deferred']], [7, 4])
  assert.equal(log.filter(line => line.includes('in turn')).length, 1, 'one line an hour')
  assert.ok(log[0].includes('7 coins') && log[0].includes('every 3 checks'))
  // A list that fits a check is read whole, in name order, and nothing is deferred.
  sent = []
  const small = createQueueCrank({
    chain: turnChain(['rune'], ['x/c0', 'x/c1']),
    monitor: { snapshot: () => servingSnapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async denom => { sent.push(denom); return { txHash: 'Q', height: 1_000, code: 0 } } },
    jitterMs: 0, minBlocks: 60, classPerCheck: 3, metrics,
  })
  await small.tick()
  assert.deepEqual(sent, ['rune', 'x/c0', 'x/c1'])
  assert.equal(metrics.flush().gauges['hops.crank.queue.class_deferred'], 0)
  assert.throws(() => createQueueCrank({ chain: turnChain([], []), monitor: { snapshot: () => servingSnapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async () => ({ txHash: 'Q', height: 1, code: 0 }) }, classPerCheck: 0 }), /Invalid queue crank class bound/)
})

test('FU-REVIEW6: a coin whose queue cannot be read is passed: the crank goes on with the others in the same check, counts it, and the turn moves past it', async () => {
  const metrics = createRelayMetrics()
  const log: string[] = []
  let sent: string[] = []
  const crank = createQueueCrank({
    chain: turnChain(['rune'], ['x/a', 'x/bad', 'x/ruji', 'x/z'], new Set(['x/bad'])),
    monitor: { snapshot: () => servingSnapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async denom => { sent.push(denom); return { txHash: 'Q', height: 1_000, code: 0 } } },
    jitterMs: 0, minBlocks: 60, classPerCheck: 2, random: () => 0.3, metrics, log: line => log.push(line),
  })
  // floor(0.3 * 4) = 1: x/bad first; its reading fails, x/ruji is read and cranked in the same check.
  assert.equal(await crank.tick(), 'released')
  assert.deepEqual(sent, ['rune', 'x/ruji'])
  assert.equal(metrics.flush().counters['hops.crank.queue.read_failed'], 1)
  assert.equal(log.filter(line => line.includes('could not be read')).length, 1)
  sent = []
  await crank.tick()
  assert.deepEqual(sent, ['rune', 'x/z', 'x/a'], 'the next check goes on after x/ruji')
  // Every reading failing: the check failed.
  const down = createQueueCrank({
    chain: turnChain(['rune'], [], new Set(['rune'])),
    monitor: { snapshot: () => servingSnapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async () => ({ txHash: 'Q', height: 1, code: 0 }) }, jitterMs: 0,
  })
  assert.equal(await down.tick(), 'failed')
})

test('FU-REVIEW6: a cut class list is counted at every reading and written once an hour, by the crank and the watch; an uncut one is not', async () => {
  // A proxy without queued_denoms (a release C build before E-92): the class coins come from its balances, at most 512 by name.
  const proxy = createMockProxy({ defaultClass: {} })
  for (let index = 0; index <= MAX_CLASS_QUEUE_DENOMS; index++) proxy.fund(proxy.deployment.proxy, `x/d${String(index).padStart(4, '0')}`, 1n)
  const kinds = await proxy.chain.queueDenomKinds!()
  assert.deepEqual([kinds.capped, kinds.classed.length], [true, MAX_CLASS_QUEUE_DENOMS])
  const metrics = createRelayMetrics()
  const log: string[] = []
  const crank = createQueueCrank({
    chain: proxy.chain, monitor: { snapshot: () => servingSnapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async () => ({ txHash: 'Q', height: proxy.height, code: 0 }) }, jitterMs: 0, metrics, log: line => log.push(line),
  })
  await crank.tick()
  await crank.tick()
  const watcher = createQueueWatcher({
    chain: proxy.chain, monitor: { snapshot: () => servingSnapshot, nodeGate: () => ({ open: true }) } as unknown as HopsMonitor,
    store: createSecondProofStore({ independent: createMockVerifier('hops-localnet-1'), secondVkIds: () => [258, 516, 770] }),
    actions: { challenge: async () => ({ txHash: 'C', code: 0 }), proveSecond: async () => ({ txHash: 'P', code: 0 }), expireChallenge: async () => ({ txHash: 'E', code: 0 }) },
    metrics, log: line => log.push(line),
  })
  await watcher.tick()
  assert.equal(metrics.flush().counters['hops.chain.class_denoms_capped'], 3, 'two checks of the crank, one of the watch')
  const lines = log.filter(line => line.includes('was cut at 512'))
  assert.equal(lines.length, 2, 'once an hour each (the crank\'s and the watch\'s own)')
  // With queued_denoms (the same balances) nothing is cut and nothing is said.
  const queued = createMockProxy({ defaultClass: {}, queuedDenomsQuery: true })
  for (let index = 0; index <= MAX_CLASS_QUEUE_DENOMS; index++) queued.fund(queued.deployment.proxy, `x/d${String(index).padStart(4, '0')}`, 1n)
  const quiet = createRelayMetrics()
  const notice = createClassCutNotice(quiet, line => log.push(line))
  notice(await queued.chain.queueDenomKinds!())
  assert.equal(quiet.flush().counters['hops.chain.class_denoms_capped'], undefined)
  // The hour: a second line only after it.
  let now = 0
  const hourly: string[] = []
  const timed = createClassCutNotice(quiet, line => hourly.push(line), () => now)
  timed(kinds)
  now = 3_599_999
  timed(kinds)
  now = 3_600_000
  timed(kinds)
  assert.equal(hourly.length, 2)
  assert.equal(quiet.flush().counters['hops.chain.class_denoms_capped'], 3)
})

test('errata E-84: the reader lists the class tokens the proxy holds (now and at a pinned height), and the queue crank releases a queued withdrawal of one', async () => {
  const proxy = createMockProxy({ defaultClass: {} })
  proxy.fund(proxy.deployment.proxy, 'x/kuji', 50_000n)
  assert.deepEqual(await proxy.chain.denoms(), ['rune', 'x/kuji'])
  assert.deepEqual(await proxy.chain.queueDenomsAt!(proxy.height), ['rune', 'x/kuji'])
  proxy.state.queue.push({
    id: 900, seq: 900, denom: 'x/kuji', recipient: address(6), amount: 20_000n, paid: 0n, created: proxy.height - 10, eligible: proxy.height - 1,
    source: { fast: { stmt: 1, nf_a: 'aa'.repeat(32), nf_b: null, hc: 'bb'.repeat(32) } }, audit_only: false,
  })
  const queued = await proxy.chain.queue('x/kuji', undefined, 10)
  assert.deepEqual(queued.map(item => [item.id, item.denom]), [[900, 'x/kuji']])
  const sent: string[] = []
  const snapshot = { mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true },
    config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot
  const crank = createQueueCrank({
    chain: proxy.chain,
    monitor: { snapshot: () => snapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async denom => { sent.push(denom); return { txHash: 'Q', height: proxy.height, code: 0 } } },
    jitterMs: 0, minBlocks: 60,
  })
  assert.equal(await crank.tick(), 'released')
  assert.deepEqual(sent, ['x/kuji'])
  // Without the class (release B) the token has no lane: the proxy's balance of it names no queue.
  proxy.setDefaultClass(undefined)
  assert.deepEqual(await proxy.chain.denoms(), ['rune'])
})

test('errata E-92 (open-all N1): with the proxy\'s queued_denoms, the node lists the class coins the queue owes a payout in, also one the proxy holds no balance of', async () => {
  const proxy = createMockProxy({ defaultClass: {}, queuedDenomsQuery: true })
  // A balance without a queue names nothing: the queue's own list decides.
  proxy.fund(proxy.deployment.proxy, 'x/kuji', 50_000n)
  assert.deepEqual(await proxy.chain.denoms(), ['rune'])
  const item = (id: number, denom: string) => ({
    id, seq: id, denom, recipient: address(6), amount: 20_000n, paid: 0n, created: proxy.height - 10, eligible: proxy.height - 1,
    source: { fast: { stmt: 1, nf_a: 'aa'.repeat(32), nf_b: null, hc: 'bb'.repeat(32) } }, audit_only: false,
  })
  // A queued class coin is listed whatever the proxy's balance shows (here none: a dust balance can no longer push it out of the list).
  proxy.state.queue.push(item(900, 'thor.lqdy'), item(901, 'IBC/ABCDEF'))
  assert.deepEqual(await proxy.chain.denoms(), ['IBC/ABCDEF', 'rune', 'thor.lqdy'])
  assert.deepEqual(await proxy.chain.queueDenomsAt!(proxy.height), ['IBC/ABCDEF', 'rune', 'thor.lqdy'])
  const sent: string[] = []
  const snapshot = { mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true },
    config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot
  const crank = createQueueCrank({
    chain: proxy.chain,
    monitor: { snapshot: () => snapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async denom => { sent.push(denom); return { txHash: 'Q', height: proxy.height, code: 0 } } },
    jitterMs: 0, minBlocks: 60,
  })
  assert.equal(await crank.tick(), 'released')
  assert.ok(sent.includes('thor.lqdy') || sent.includes('IBC/ABCDEF'), 'a queued class coin is released by the crank')
  // Paged: more than one page of queued coins is read in full.
  proxy.state.queue.push(...Array.from({ length: 150 }, (_unused, index) => item(1_000 + index, `x/q${String(index).padStart(3, '0')}`)))
  const listed = await proxy.chain.denoms()
  assert.equal(listed.length, 153)
  assert.ok(listed.includes('x/q149') && listed.includes('x/q000'))
  // A proxy without the query (release B, or release C before E-92): the balances, as before.
  proxy.setQueuedDenomsQuery(false)
  assert.deepEqual(await proxy.chain.denoms(), ['rune', 'x/kuji'])
})
