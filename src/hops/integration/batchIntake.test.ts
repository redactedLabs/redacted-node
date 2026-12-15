import assert = require('node:assert/strict')
import test = require('node:test')

import { BATCH_EXPIRY_MARGIN_BLOCKS } from '../node/batch'
import { SIMULATION_REFUSED, SubmissionFailedError } from '../node/submitter'
import { buildEnvelope } from '../protocol/proofs'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode } from '../testing/harness'
import { mockOuterProofBytes } from '../testing/mockProxy'

// Errata E-75 (14), the recheck of release B, round 3: `batch: true` had no dry run, no one-note rule and no bound, and a batch the chain refused lost its honest members, who had been told
// `held`. The mock's submit_batch now does what hops-proxy's batch.rs does: an action `validate` refuses is skipped, its own expiry and an action it cannot build refuse the whole.

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, aggregation: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 141), d: Buffer.alloc(32, 142), home: address(880), rescue: address(881) })
const depositor = address(884)
test.before(() => { proxy.fund(depositor, 'rune', 10_000n * RUNE) })

const prover = (during?: () => void | Promise<void>) => {
  const made = { proofs: 0 }
  return { made, prove: async (request: { aggVkId: number; batchDigest: Uint8Array }) => {
    made.proofs++
    await during?.()
    return buildEnvelope(request.aggVkId, mockOuterProofBytes(1, request.batchDigest))
  } }
}
let counter = 0
type Node = Awaited<ReturnType<typeof startTestNode>>
const notes = (node: Node, count: number) => depositThrough(proxy, node.base, depositor, Array.from({ length: count }, () => owner.deposit(counter++, 'rune', 10n * RUNE)))
const sign = (node: Node, note: Parameters<typeof withdrawMessage>[2], recipient: string, expiry = proxy.height + 3_000) =>
  withMockProof(withdrawMessage(owner, proxy, note, { recipient, amount: 2n * RUNE, relayer: node.operator, expiry }).message, chainContextOf(proxy)).message as { withdraw: Record<string, unknown> }
const start = (seed: number, aggregator: ReturnType<typeof prover>, extra: Partial<Parameters<typeof startTestNode>[1]> = {}) =>
  startTestNode(proxy, { seed, roles: ['relay', 'attest', 'watch', 'aggregate'], batchWindowBlocks: 5, aggregator, cranks: false, ...extra })
const batched = (node: Node, message: unknown) => post(node.base, '/relay', { msgs: [message], batch: true })
const code = (answer: { status: number; body: any }) => [answer.status, answer.body.code, answer.body.kind]

test('one valid proof with other bytes in what it does not bind: refused by the dry run, no place taken, no line on the record, no proof made for it', async () => {
  const aggregator = prover()
  const node = await start(401, aggregator)
  try {
    const [note] = await notes(node, 1)
    await node.node.monitor.refresh()
    const signed = sign(node, note, address(890))
    for (let version = 1; version <= 10; version++) {
      const answer = await batched(node, { withdraw: { ...signed.withdraw, fee_authorization: { policy_version: version, protocol_fee_bps: 15, protocol_fees: [] } } })
      assert.deepEqual(code(answer), [409, 'CHAIN_REFUSED', 'FeeMismatch'], JSON.stringify(answer.body))
    }
    assert.equal(node.node.batch!.size(), 0)
    assert.equal((await batched(node, signed)).body.status, 'held')
    assert.equal(node.node.batch!.size(), 1)
    proxy.advance(5)
    assert.ok(await node.node.batch!.tick())
    assert.equal(aggregator.made.proofs, 1)
    assert.equal(proxy.balance(address(890), 'rune') > 0n, true)
  } finally { await node.close() }
})

test('a withdrawal paying the proxy is refused at the intake: it can no longer cost the batch beside it', async () => {
  const node = await start(403, prover())
  try {
    const [poison] = await notes(node, 1)
    await node.node.monitor.refresh()
    assert.deepEqual(code(await batched(node, sign(node, poison, proxy.proxy))), [409, 'CHAIN_REFUSED', 'InvalidRecipient'])
    assert.equal(node.node.batch!.size(), 0)
  } finally { await node.close() }
})

test('a note is held once, as long as it waits or is being proved; then the chain has it', async () => {
  let release: () => void = () => undefined
  const stuck = new Promise<void>(resolve => { release = resolve })
  const aggregator = prover(() => stuck)
  const node = await start(405, aggregator)
  try {
    const [note] = await notes(node, 1)
    await node.node.monitor.refresh()
    const signed = sign(node, note, address(891))
    const submitter = node.node.relayDeps.submitter
    const simulate = submitter.simulate!
    let dryRuns = 0
    submitter.simulate = async (messages, options) => { dryRuns++; return simulate(messages, options) }
    assert.equal((await batched(node, signed)).body.status, 'held')
    assert.equal(dryRuns, 1)
    // The contract takes the true authorization too, which no proof binds: another message, the same note.
    const also = { withdraw: { ...signed.withdraw, fee_authorization: { policy_version: 0, protocol_fee_bps: 15, protocol_fees: [] } } }
    assert.deepEqual(code(await batched(node, also)), [409, 'NULLIFIER_HELD', undefined])
    assert.deepEqual(code(await batched(node, signed)), [409, 'NULLIFIER_HELD', undefined], 'a copy too')
    assert.equal(node.node.batch!.size(), 1)
    assert.equal(dryRuns, 1, 'neither paid for a dry run')
    // While its proof is made it still holds the note.
    proxy.advance(5)
    const ticking = node.node.batch!.tick()
    while (!aggregator.made.proofs) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(node.node.batch!.size(), 0)
    assert.deepEqual(code(await batched(node, also)), [409, 'NULLIFIER_HELD', undefined])
    release()
    assert.ok(await ticking)
    assert.deepEqual(code(await batched(node, also)), [409, 'NULLIFIER_SPENT', undefined])
  } finally {
    release()
    await node.close()
  }
})

test('the intake is bounded: a full one answers 429 BUSY before a dry run is paid for; what leaves makes room', async () => {
  const node = await start(407, prover(), { batchMaxPending: 2 })
  try {
    const [first, second, third] = await notes(node, 3)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, first, address(892)))).body.status, 'held')
    assert.equal((await batched(node, sign(node, second, address(893)))).body.status, 'held')
    const submitter = node.node.relayDeps.submitter
    const simulate = submitter.simulate!
    let dryRuns = 0
    submitter.simulate = async (messages, options) => { dryRuns++; return simulate(messages, options) }
    const full = await batched(node, sign(node, third, address(894)))
    assert.deepEqual(code(full), [429, 'BUSY', 'batch_full'], JSON.stringify(full.body))
    assert.equal(full.headers.get('retry-after'), '60')
    assert.equal(dryRuns, 0)
    proxy.advance(5)
    assert.ok(await node.node.batch!.tick())
    assert.equal((await batched(node, sign(node, third, address(894)))).body.status, 'held')
  } finally { await node.close() }
})

test('the intake is bounded in bytes too: past its proofs\' bytes 429 BUSY, whatever the count; what leaves makes room', async () => {
  // Room for one mock proof, of the size every mock proof has.
  const node = await start(409, prover(), { batchMaxPendingBytes: buildEnvelope(0, new Uint8Array(32)).length })
  try {
    const [first, second] = await notes(node, 2)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, first, address(1_895)))).body.status, 'held')
    const full = await batched(node, sign(node, second, address(1_896)))
    assert.deepEqual(code(full), [429, 'BUSY', 'batch_full'], JSON.stringify(full.body))
    proxy.advance(5)
    assert.ok(await node.node.batch!.tick())
    assert.equal((await batched(node, sign(node, second, address(1_896)))).body.status, 'held')
  } finally { await node.close() }
})

test('a member whose expiry passes while it waits leaves the intake: its note and its place are free again', async () => {
  const node = await start(413, prover(), { batchMaxPending: 1, batchWindowBlocks: 2_000 })
  try {
    const [note, other] = await notes(node, 2)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, note, address(1_897), proxy.height + 60))).body.status, 'held')
    assert.deepEqual(code(await batched(node, sign(node, other, address(1_898)))), [429, 'BUSY', 'batch_full'])
    proxy.advance(61)
    await node.node.monitor.refresh()
    assert.equal(await node.node.batch!.tick(), undefined, 'nothing to send')
    // The same note under a new proof, and the one place: free.
    assert.equal((await batched(node, sign(node, note, address(1_897)))).body.status, 'held')
  } finally { await node.close() }
})

test('a batch the chain refuses whole: its members go one by one and land, the tick does not throw; what cannot land alone is refused alone', async () => {
  const node = await start(409, prover())
  try {
    const [first, second, spentLater] = await notes(node, 3)
    await node.node.monitor.refresh()
    for (const [note, payee] of [[first, 895], [second, 896], [spentLater, 897]] as const) assert.equal((await batched(node, sign(node, note, address(payee)))).body.status, 'held')
    // Between the offer and the fallback one note goes another way.
    assert.equal((await post(node.base, '/relay', { msgs: [sign(node, spentLater, address(898))] })).body.status, 'submitted')
    const submitter = node.node.relayDeps.submitter
    const submit = submitter.submit.bind(submitter)
    let refused = 0
    submitter.submit = async (messages, options) => {
      if (messages.some(message => 'submit_batch' in (message as object))) {
        refused++
        throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, 'failed to execute message; BatchInvalid: an action of the batch cannot be built')
      }
      return submit(messages, options)
    }
    proxy.advance(5)
    assert.equal(await node.node.batch!.tick(), undefined)
    assert.equal(refused, 1)
    assert.deepEqual([proxy.balance(address(895), 'rune') > 0n, proxy.balance(address(896), 'rune') > 0n, proxy.balance(address(897), 'rune')], [true, true, 0n])
    assert.equal(node.node.batch!.size(), 0)
    const { counters } = node.metrics.flush()
    assert.deepEqual([counters['hops.batch.submit_failed'], counters['hops.batch.singly.submit_failed'], counters['hops.batch.single_failed']], [1, 3, 1])
    submitter.submit = submit
    // Its notes are free again (the one that landed is spent).
    const [next] = await notes(node, 1)
    assert.equal((await batched(node, sign(node, next, address(899)))).body.status, 'held')
  } finally { await node.close() }
})

test('a batch without an answer from the chain goes one by one the same way', async () => {
  const node = await start(411, prover())
  try {
    const [note] = await notes(node, 1)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, note, address(900)))).body.status, 'held')
    const submitter = node.node.relayDeps.submitter
    const submit = submitter.submit.bind(submitter)
    submitter.submit = async (messages, options) => {
      if (messages.some(message => 'submit_batch' in (message as object))) throw new Error('no answer')
      return submit(messages, options)
    }
    proxy.advance(5)
    assert.equal(await node.node.batch!.tick(), undefined)
    assert.ok(proxy.balance(address(900), 'rune') > 0n)
  } finally { await node.close() }
})

test('an action too near its expiry for a proof is not batched, it goes out at once: one short expiry cannot take the batch beside it', async () => {
  const aggregator = prover()
  const node = await start(413, aggregator)
  try {
    const [short, edge, honest] = await notes(node, 3)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, honest, address(901)))).body.status, 'held')
    const answer = await batched(node, sign(node, short, address(902), proxy.height + 6))
    assert.equal(answer.body.status, 'submitted', JSON.stringify(answer.body))
    assert.ok(proxy.balance(address(902), 'rune') > 0n)
    assert.equal(node.node.batch!.size(), 1)
    assert.equal(BATCH_EXPIRY_MARGIN_BLOCKS, 40)
    assert.equal((await batched(node, sign(node, edge, address(903), proxy.height + BATCH_EXPIRY_MARGIN_BLOCKS))).body.status, 'held', 'at the margin it is due at once')
    assert.equal(node.node.batch!.size(), 2)
    assert.ok(await node.node.batch!.tick())
    assert.equal(aggregator.made.proofs, 1)
    assert.ok(proxy.balance(address(901), 'rune') > 0n)
    assert.ok(proxy.balance(address(903), 'rune') > 0n)
  } finally { await node.close() }
})

test('a prover slower than the lowest member\'s margin: the proxy refuses the batch, the member whose expiry passed is lost alone and the other lands', async () => {
  const aggregator = prover(() => { proxy.advance(50) })
  const node = await start(415, aggregator)
  try {
    const [near, far] = await notes(node, 2)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, far, address(904)))).body.status, 'held')
    assert.equal((await batched(node, sign(node, near, address(905), proxy.height + BATCH_EXPIRY_MARGIN_BLOCKS))).body.status, 'held')
    assert.equal(await node.node.batch!.tick(), undefined)
    assert.equal(aggregator.made.proofs, 1)
    assert.ok(proxy.balance(address(904), 'rune') > 0n)
    assert.equal(proxy.balance(address(905), 'rune'), 0n)
    assert.deepEqual([node.metrics.flush().counters['hops.batch.submit_failed']], [1])
  } finally { await node.close() }
})

test('an inner proof the contract\'s verifier does not confirm: the batch is not made and its members go one by one, where the chain judges each', async () => {
  const aggregator = prover()
  const node = await start(417, aggregator)
  const contractVerify = proxy.chain.contractVerify
  try {
    const [first, second] = await notes(node, 2)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, first, address(906)))).body.status, 'held')
    assert.equal((await batched(node, sign(node, second, address(907)))).body.status, 'held')
    proxy.chain.contractVerify = async () => false
    proxy.advance(5)
    assert.equal(await node.node.batch!.tick(), undefined)
    assert.equal(aggregator.made.proofs, 0)
    assert.ok(proxy.balance(address(906), 'rune') > 0n)
    assert.ok(proxy.balance(address(907), 'rune') > 0n)
    assert.equal(node.metrics.flush().counters['hops.batch.singly.inner_rejected'], 2)
  } finally {
    proxy.chain.contractVerify = contractVerify
    await node.close()
  }
})

test('one proof at a time: a tick while a proof runs does nothing', async () => {
  let release: () => void = () => undefined
  const stuck = new Promise<void>(resolve => { release = resolve })
  const aggregator = prover(() => stuck)
  const node = await start(419, aggregator)
  try {
    const [first, second] = await notes(node, 2)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, first, address(908)))).body.status, 'held')
    proxy.advance(5)
    const ticking = node.node.batch!.tick()
    while (!aggregator.made.proofs) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal((await batched(node, sign(node, second, address(909)))).body.status, 'held')
    proxy.advance(5)
    // Before, the second tick started a second prover, which waits here too.
    assert.equal(await Promise.race([node.node.batch!.tick(), new Promise(resolve => setTimeout(() => resolve('a second proof'), 2_000))]), undefined)
    assert.equal(aggregator.made.proofs, 1, 'no second prover beside the first')
    release()
    assert.ok(await ticking)
    assert.ok(await node.node.batch!.tick())
    assert.equal(aggregator.made.proofs, 2)
    assert.ok(proxy.balance(address(909), 'rune') > 0n)
  } finally {
    release()
    await node.close()
  }
})

test('the mock as the proxy: an action spent since its offer is skipped and the batch lands, naming it; the batch\'s own expiry refuses the whole', async () => {
  const node = await start(421, prover())
  try {
    const [spent, honest] = await notes(node, 2)
    await node.node.monitor.refresh()
    assert.equal((await batched(node, sign(node, spent, address(910)))).body.status, 'held')
    assert.equal((await batched(node, sign(node, honest, address(911)))).body.status, 'held')
    assert.equal((await post(node.base, '/relay', { msgs: [sign(node, spent, address(912))] })).body.status, 'submitted')
    proxy.advance(5)
    const submission = await node.node.batch!.tick()
    assert.equal(submission?.code, 0)
    assert.equal(proxy.balance(address(910), 'rune'), 0n)
    assert.ok(proxy.balance(address(911), 'rune') > 0n)
    const event = proxy.state.events.filter(item => item.action === 'hops_batch').pop()!
    assert.deepEqual([event.size, event.skipped], [2, '0:NullifierSpent'])
  } finally { await node.close() }
})
