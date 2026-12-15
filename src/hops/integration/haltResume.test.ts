import assert = require('node:assert/strict')
import test = require('node:test')

import { isHaltRefusal, SubmissionFailedError } from '../node/submitter'
import { address, startMock, startTestNode, TestNode } from '../testing/harness'
import { MockContractError, MockHaltedError } from '../testing/mockProxy'

// KI-9 at the node level (release B, live until release C is stored; R8 G9): release B counts every block of a halt of THORChain's
// contract calls (HALTWASMGLOBAL, set since 10.11.) toward its idle eviction of 201,600 blocks, so after a halt that long any account may
// evict the node (`node { evict }`) in the first block that runs contract calls again. The node learns the halt from its due heartbeat
// (refused, nothing in a block), signs nothing while it lasts, and from the lift sends its heartbeat before anything else it sends: the
// eviction that follows is refused (`NodeNotIdle`), and the node stays active.

const IDLE = 201_600
const proxy = startMock({ idleEvictionBlocks: IDLE })
const attacker = address(240)
const idleOperator = address(241)
let node: TestNode

test.before(async () => {
  proxy.fund(attacker, 'rune', 10_000_000_000n)
  node = await startTestNode(proxy, { seed: 77, cranks: false })
  // A second active node that runs no software (no heartbeat ever): release B's rule evicts it after the halt.
  proxy.addNode({ operator: idleOperator, relayers: [address(242)], endpoint: 'https://idle.example', attestVk: new Uint8Array(32), operatorVk: '00'.repeat(48), active: true, standby: false })
})
test.after(async () => {
  await node?.close()
})

const evict = (operator: string) => proxy.execute(attacker, [{ node: { evict: { operator } } }])
const record = async (operator: string) => (await proxy.chain.node(operator))!
const relayerTxs = (from: number) => proxy.state.txs.slice(from).filter(tx => tx.messages.some(message => message.sender === node.relayer))

test('KI-9 (G9): after a halt longer than the idle eviction the node\'s heartbeat is its first send in the first block that runs calls; the eviction that follows is refused and the node stays active', async () => {
  // Before the halt: the usual heartbeat.
  proxy.advance(700)
  await node.node.monitor.refresh()
  assert.equal(await node.node.heartbeat.tick(), true)
  const before = await record(node.operator)
  assert.equal(before.active, true)

  // THORChain halts contract calls for longer than the idle eviction (every block of it counts on release B).
  proxy.setHalted(true)
  proxy.advance(IDLE + 50)
  assert.throws(() => evict(node.operator), MockHaltedError, 'nobody evicts while calls are halted')
  const txsAtHalt = proxy.state.txs.length
  // The due heartbeat is refused by THORNode's dry run (nothing in a block): the node owes it, and signs nothing more while the halt lasts.
  await node.node.monitor.refresh()
  assert.equal(await node.node.heartbeat.tick(), false)
  assert.deepEqual([node.node.heartbeat.gate.owed(), node.node.heartbeat.status().afterHalt?.tries], [true, 0])
  assert.ok(node.log.some(line => /THORChain halts contract calls; the heartbeat goes out in the first block that takes them again/.test(line)), node.log.join('\n'))
  for (let index = 0; index < 5; index++) {
    proxy.advance(3)
    assert.equal(await node.node.heartbeat.afterHalt(), false)
  }
  // The node's other sends fail as before (their dry run is refused as halted); none reaches a block.
  await assert.rejects(node.node.actions.admitDeposits(1), (error: unknown) => isHaltRefusal(error))
  assert.equal(proxy.state.txs.length, txsAtHalt)

  // The halt is lifted. The node's first send (a crank here; any job's would do) finds the chain open: the heartbeat goes first.
  proxy.setHalted(false)
  const txsAtLift = proxy.state.txs.length
  await assert.rejects(node.node.actions.admitDeposits(1), (error: unknown) => error instanceof SubmissionFailedError && /NothingToAdmit/.test(error.log ?? ''))
  const sent = relayerTxs(txsAtLift)
  assert.deepEqual(sent.map(tx => [Object.keys(tx.messages[0].msg)[0], tx.code]).slice(0, 1), [['node', 0]], 'the heartbeat is the first transaction after the lift')
  assert.ok('heartbeat' in (sent[0].messages[0].msg as any).node)
  assert.equal(node.node.heartbeat.gate.owed(), false)
  const after = await record(node.operator)
  assert.equal(after.lastActiveHeight, sent[0].height)
  assert.ok(node.log.some(line => line === `HOPS node: the heartbeat after the halt landed in block ${sent[0].height}; the node is active, last active at block ${sent[0].height}; the emergency exit is closed`), node.log.join('\n'))

  // The eviction in the next block is refused; the idle node without the software is evicted (release B's rule as it stands).
  assert.throws(() => evict(node.operator), (error: unknown) => error instanceof MockContractError && error.code === 'NodeNotIdle')
  assert.equal((await record(node.operator)).active, true)
  evict(idleOperator)
  assert.equal((await record(idleOperator)).active, false)

  const { counters } = node.metrics.flush()
  assert.deepEqual([counters['hops.heartbeat.halted'], counters['hops.heartbeat.after_halt.sent'], counters['hops.heartbeat.after_halt.landed'], counters['hops.heartbeat.after_halt.failed']],
    [1, 1, 1, undefined])
  assert.deepEqual(proxy.schemaViolations, [])
})
