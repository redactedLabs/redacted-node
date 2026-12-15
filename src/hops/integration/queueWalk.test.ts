import assert = require('node:assert/strict')
import test = require('node:test')

import { address, get, startMock, startTestNode, TestNode } from '../testing/harness'

// Node-level integration of finding 65 of Rujira's review (errata E-58 (1), E-64): the queue crank reads the order as far as the proxy's walk goes (4 · limit
// entries), so a payable item behind a run of held entries is paid; 120 or more held entries in a row stall `queue_release` for everyone, which the node
// does not send, counts, and shows in `GET /node`. The mock's `queue_release` walks as `lanes::execute_release` does.

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 10n * RUNE, watchThreshold: 40n * RUNE, queueDelay: 60, deltaC: 60_000, admissionDelay: 30 })
const payee = address(90)
let node: TestNode
let seq = 1_000

const queued = (overrides: { recipient?: string; challenged?: boolean; created?: number } = {}) => {
  seq += 1
  const item = {
    id: seq, seq, denom: 'rune', recipient: overrides.recipient ?? address(91), amount: 50n * RUNE, paid: 0n, created: overrides.created ?? proxy.height - 100, eligible: proxy.height - 40,
    source: { fast: { stmt: 1, nf_a: seq.toString(16).padStart(64, '0'), nf_b: null, hc: 'bb'.repeat(32) } },
    ...(overrides.challenged !== false ? { watch: { stmt_id: 1, pi_digest: 'cc'.repeat(32), challenge: { by: address(92), node: true, bond: null, at: proxy.height - 10 }, proven: false } } : {}),
    audit_only: false,
  }
  proxy.state.queue.push(item as never)
  return item
}
const clearQueue = () => { proxy.state.queue.splice(0, proxy.state.queue.length) }
const releases = () => proxy.state.events.filter(event => event.action === 'hops_queue_release').length

test.before(async () => {
  proxy.fund(proxy.deployment.proxy, 'rune', 100_000n * RUNE)
  node = await startTestNode(proxy, { seed: 63 })
  await node.node.monitor.refresh()
  node.metrics.flush()
})
test.after(async () => { await node?.close() })

test('finding 65: 31 to 119 challenged items at the head no longer stop the node: the crank pays what lies behind them', async () => {
  for (const held of [31, 119]) {
    for (let index = 0; index < held; index++) queued()
    const recipient = address(100 + held)
    queued({ recipient, challenged: false })
    const before = releases()
    assert.equal(await node.node.queueCrank!.tick(), 'released', `behind ${held}`)
    assert.equal(releases(), before + 1)
    assert.equal(proxy.balance(recipient, 'rune'), 50n * RUNE, `behind ${held}: paid`)
    assert.equal(proxy.state.queue.length, held, 'the held items stay')
    clearQueue()
  }
})

test('finding 65: 120 held entries in a row with something payable behind them: no crank the proxy refuses, the metric counts it, GET /node shows it; a proof that ends one hold lets the crank through', async () => {
  clearQueue()
  const run = Array.from({ length: 120 }, () => queued())
  const recipient = address(95)
  queued({ recipient, challenged: false })
  node.metrics.flush()
  const before = releases()
  assert.equal(await node.node.queueCrank!.tick(), 'stalled')
  assert.equal(releases(), before)
  assert.equal(proxy.balance(recipient, 'rune'), 0n)
  const counters = node.metrics.flush().counters
  assert.equal(counters['hops.crank.queue.nothing_to_release'], 1)
  assert.equal(counters['hops.crank.queue.stalled'], 1)
  const stalled = await get(node.base, '/node')
  assert.deepEqual(stalled.body.jobs.queue_crank.stalled, ['rune'])
  // What the proxy says to anyone who sends it by hand: the same refusal (the mock walks as the proxy does).
  assert.throws(() => proxy.execute(address(96), [{ queue_release: { denom: 'rune', limit: 30 } }]), /NothingToRelease/)
  // The owner's way out does not depend on the crank. Here: one item leaves the run, as queue_audit_release takes it out of the order.
  proxy.state.queue.splice(proxy.state.queue.indexOf(run[0] as never), 1)
  assert.equal(await node.node.queueCrank!.tick(), 'released')
  assert.equal(proxy.balance(recipient, 'rune'), 50n * RUNE)
  assert.deepEqual((await get(node.base, '/node')).body.jobs.queue_crank.stalled, [])
})

test('E-35: a hold at the entry into Bunker-K: no crank while only held items are due, and the item queued after the entry is paid', async () => {
  clearQueue()
  try {
    proxy.setMode({ bunkerK: true })
    await node.node.monitor.refresh()
    // Queued before the entry: created below the entry height; eligible and held for ALARM_QUEUE_CAP (120 on the mock).
    const early = address(97)
    queued({ recipient: early, challenged: false })
    const before = releases()
    assert.equal(await node.node.queueCrank!.tick(), 'idle')
    assert.equal(releases(), before)
    assert.equal(proxy.balance(early, 'rune'), 0n)
    const late = address(98)
    queued({ recipient: late, challenged: false, created: proxy.height + 1 })
    assert.equal(await node.node.queueCrank!.tick(), 'released')
    assert.equal(proxy.balance(late, 'rune'), 50n * RUNE)
    assert.equal(proxy.balance(early, 'rune'), 0n, 'the proxy skips it too')
    proxy.advance(120)
    assert.equal(await node.node.queueCrank!.tick(), 'released')
    assert.equal(proxy.balance(early, 'rune'), 50n * RUNE, 'after the hold')
  } finally {
    proxy.setMode({ bunkerK: false })
    await node.node.monitor.refresh()
  }
})
