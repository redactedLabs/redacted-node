import assert = require('node:assert/strict')
import test = require('node:test')

import { buildEnvelope } from '../protocol/proofs'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode, TestNode } from '../testing/harness'
import { mockOuterProofBytes } from '../testing/mockProxy'

// Node-level integration of errata E-26 / E-27 (freeze 3 v2.4, integration pass 7): the aggregation verifier a batch uses is
// the one in force at its expiry (the proxy's agg_verifier_for), outer proofs of the old and the new aggregation verifier are
// mutually refused, so a node batches only for the verifier its prover serves and otherwise relays action by action.

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, aggregation: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 81), d: Buffer.alloc(32, 82), home: address(83), rescue: address(84) })
const depositor = address(85)
/** An outer prover of one generation of the aggregation circuit (the mock rule of that generation's verifier). */
const prover = (generation: 1 | 2) => ({ prove: async (request: { aggVkId: number; batchDigest: Uint8Array }) => buildEnvelope(request.aggVkId, mockOuterProofBytes(generation, request.batchDigest)) })
let old: TestNode
let fresh: TestNode
let notes: ReturnType<typeof owner.deposit>[]
let activation: number

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  old = await startTestNode(proxy, { seed: 86, roles: ['relay', 'attest', 'watch', 'aggregate'], batchWindowBlocks: 5, aggregator: prover(1) })
  fresh = await startTestNode(proxy, { seed: 87, roles: ['relay', 'aggregate'], batchWindowBlocks: 5, aggregator: prover(2), aggregatorSetDigest: proxy.setDigests.agg2 })
  notes = await depositThrough(proxy, old.base, depositor, Array.from({ length: 6 }, (_value, counter) => owner.deposit(counter, 'rune', 10n * RUNE)))
  // A verifier switch (to the second STARK verifier) that carries the second aggregation verifier, 200 blocks from now.
  activation = proxy.height + 200
  proxy.scheduleVerifierSwitch(activation, true)
  await old.node.monitor.refresh()
  await fresh.node.monitor.refresh()
})
test.after(async () => { await old?.close(); await fresh?.close() })

const built = (node: TestNode, index: number, recipient: string, expiry: number) =>
  withMockProof(withdrawMessage(owner, proxy, notes[index], { recipient, amount: 2n * RUNE, relayer: node.operator, expiry }).message, chainContextOf(proxy))
const lastTx = () => proxy.state.txs[proxy.state.txs.length - 1]
const shape = (tx: ReturnType<typeof lastTx>) => tx.messages.map(message => [message.contract, Object.keys(message.msg as object)[0]])

test('E-27: before the activation the applied aggregation verifier; after it the switch\'s, whose outer circuit refuses an old prover\'s proof: those actions go one by one', async () => {
  const before = built(old, 0, address(88), activation - 100)
  const after = built(old, 1, address(89), activation + 100)
  for (const action of [before, after]) assert.equal((await post(old.base, '/relay', { msgs: [action.message], batch: true })).body.status, 'held')
  proxy.advance(5)
  assert.ok(await old.node.batch!.tick())
  assert.deepEqual(shape(lastTx()), [[proxy.aggVerifier, 'verify'], [proxy.proxy, 'submit_batch']])
  const sent = proxy.state.txs.length
  assert.equal(await old.node.batch!.tick(), undefined, 'the second group is not batched')
  // The aggregation verifier in force at its expiry (the switch's) refused the old outer proof in its verify query, before
  // any gas; the action went singly, its proof in the STARK verifier in force at its expiry (the new one).
  assert.equal(proxy.state.txs.length, sent + 1)
  assert.deepEqual(shape(lastTx()), [[proxy.verifier2, 'verify'], [proxy.proxy, 'withdraw']])
  assert.equal(lastTx().code, 0)
  assert.ok(old.log.some(line => line.includes('refused this node\'s outer proof')))
  assert.deepEqual([proxy.balance(address(88), 'rune'), proxy.balance(address(89), 'rune')], [2n * RUNE, 2n * RUNE])
  assert.equal(old.node.batch!.size(), 0)
})

test('E-27: a node whose prover serves the new aggregation verifier batches only for it; for the old one it relays at once, one by one', async () => {
  const before = built(fresh, 2, address(90), activation - 100)
  const singly = await post(fresh.base, '/relay', { msgs: [before.message], batch: true })
  assert.equal(singly.body.status, 'submitted', 'the aggregation verifier in force then is not the one its prover serves')
  assert.deepEqual(shape(lastTx()), [[proxy.verifier, 'verify'], [proxy.proxy, 'withdraw']])
  const after = built(fresh, 3, address(91), activation + 100)
  assert.equal((await post(fresh.base, '/relay', { msgs: [after.message], batch: true })).body.status, 'held')
  proxy.advance(5)
  assert.ok(await fresh.node.batch!.tick())
  assert.deepEqual(shape(lastTx()), [[proxy.aggVerifier2, 'verify'], [proxy.proxy, 'submit_batch']])
  assert.equal([...proxy.receipts.keys()].filter(key => key.startsWith(`${proxy.aggVerifier2}#`)).length, 0, 'the receipt is consumed')
  assert.deepEqual([proxy.balance(address(90), 'rune'), proxy.balance(address(91), 'rune')], [2n * RUNE, 2n * RUNE])
})

test('E-27: a switch that carries no aggregation verifier turns aggregation off from its activation: batch: true goes singly', async () => {
  proxy.scheduleVerifierSwitch(activation, false)
  await fresh.node.monitor.refresh()
  const after = built(fresh, 4, address(92), activation + 100)
  assert.equal((await post(fresh.base, '/relay', { msgs: [after.message], batch: true })).body.status, 'submitted')
  assert.deepEqual(shape(lastTx()), [[proxy.verifier2, 'verify'], [proxy.proxy, 'withdraw']])
})

test('§13.2: the contract verifier the node asks (second proofs, a batch\'s inner proofs) is the one in force now: the switch\'s from its activation', async () => {
  const asked: string[] = []
  proxy.observeQueries((contract, message) => { if ('verify' in message) asked.push(contract) })
  await proxy.chain.config()
  await proxy.chain.contractVerify(0x0101, new Uint8Array(4 * 62), buildEnvelope(0x0101, new Uint8Array(32)))
  proxy.advance(activation - proxy.height)
  await proxy.chain.contractVerify(0x0101, new Uint8Array(4 * 62), buildEnvelope(0x0101, new Uint8Array(32)))
  proxy.observeQueries(undefined)
  assert.deepEqual(asked, [proxy.verifier, proxy.verifier2])
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
