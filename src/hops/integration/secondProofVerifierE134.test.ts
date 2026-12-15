import assert = require('node:assert/strict')
import test = require('node:test')

import { createSecondProofContractVerifier, pickSecondProofVerifier, secondProofVerifiers } from '../node/secondVerifier'
import { SIMULATION_REFUSED, SubmissionFailedError, TxMessage } from '../node/submitter'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-134 (release C, the cut of cb8f5e1): `prove_second` consumes the receipt at the STARK verifier that checked the item's first
// proof, not at the one in force when the second proof arrives. No query names that verifier, so while the config names more than one
// (a switch scheduled or settled) the node dry-runs the second proof's transaction at each, the one in force first, and sends it where the
// chain takes it. Release B's rule (the verifier in force) is the mock's default, `e134: false`.

const RUNE = 100_000_000n
const A = address(1, 32)
const B = address(2, 32)
const C = address(3, 32)

test('E-134: the verifiers a second proof may go to: the one in force first, then every other the config names, once each', () => {
  assert.deepEqual(secondProofVerifiers({ verifier: A }, 10), [A])
  assert.deepEqual(secondProofVerifiers({ verifier: A, verifierSwitch: { verifier: B, activationHeight: 100 } }, 99), [A, B])
  assert.deepEqual(secondProofVerifiers({ verifier: A, verifierSwitch: { verifier: B, activationHeight: 100 } }, 100), [B, A])
  // Settled: the replaced verifier stays a candidate (items queued before the switch prove there).
  assert.deepEqual(secondProofVerifiers({ verifier: B, previousVerifier: { verifier: A, untilHeight: 100 } }, 5_000), [B, A])
  assert.deepEqual(secondProofVerifiers({ verifier: B, verifierSwitch: { verifier: C, activationHeight: 9_000 }, previousVerifier: { verifier: A, untilHeight: 100 } }, 5_000), [B, C, A])
  assert.deepEqual(secondProofVerifiers({ verifier: A, previousVerifier: { verifier: A, untilHeight: 1 } }, 5), [A])
})

test('E-134: the pick dry-runs each candidate in order and takes the first the chain takes; one candidate, no dry run, an unanswered dry run or none passing keep the first', async () => {
  const tx = (verifier: string): TxMessage[] => [{ contract: verifier, msg: { verify: {} } }]
  const refused = new SubmissionFailedError(SIMULATION_REFUSED, undefined, 'failed to execute message; ReceiptNotFound')
  const tried: string[] = []
  const takes = (good: string) => async (messages: TxMessage[]) => {
    const at = (messages[0] as { contract: string }).contract
    tried.push(at)
    if (at !== good) throw refused
  }
  assert.equal(await pickSecondProofVerifier([B, A], tx, takes(A)), A)
  assert.deepEqual(tried, [B, A])
  tried.length = 0
  assert.equal(await pickSecondProofVerifier([B, A], tx, takes(B)), B)
  assert.deepEqual(tried, [B], 'the first that passes ends the search')
  tried.length = 0
  assert.equal(await pickSecondProofVerifier([A], tx, takes(C)), A)
  assert.deepEqual(tried, [], 'one candidate: no dry run')
  assert.equal(await pickSecondProofVerifier([B, A], tx), B, 'no dry run: the verifier in force')
  assert.equal(await pickSecondProofVerifier([B, A], tx, takes(C)), B, 'none passes: the verifier in force, whose send the chain answers')
  assert.equal(await pickSecondProofVerifier([B, A], tx, async () => { throw new Error('socket hang up') }), B, 'a dry run that cannot answer')
  assert.equal(await pickSecondProofVerifier([], tx, takes(A)), undefined)
})

test('E-134: the store\'s contract check takes a second proof one of the candidate verifiers accepts (a switch may change a second-proof key); with one candidate, that one alone', async () => {
  const asked: Array<string | undefined> = []
  const onlyAt = (good: string) => async (verifier: string | undefined) => { asked.push(verifier); return verifier === good }
  const proof = new Uint8Array(4)
  assert.equal(await createSecondProofContractVerifier(onlyAt(A), async () => [B, A]).verify(0x0102, proof, proof), true)
  assert.deepEqual(asked, [B, A])
  asked.length = 0
  assert.equal(await createSecondProofContractVerifier(onlyAt(A), async () => [B]).verify(0x0102, proof, proof), false)
  assert.equal(await createSecondProofContractVerifier(onlyAt(A), async () => [B, C]).verify(0x0102, proof, proof), false)
  assert.deepEqual(asked, [B, B, C])
  asked.length = 0
  // No config read yet: the chain's own rule (the verifier in force).
  assert.equal(await createSecondProofContractVerifier(async verifier => { asked.push(verifier); return true }, async () => []).verify(0x0102, proof, proof), true)
  assert.deepEqual(asked, [undefined])
})

const watched = async (e134: boolean, seed: number) => {
  const proxy = startMock({ instantMax: 10n * RUNE, watchThreshold: 20n * RUNE, queueDelay: 1_000, deltaC: 60, e134 })
  const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, seed), d: Buffer.alloc(32, seed + 1), home: address(60), rescue: address(61) })
  const depositor = address(62)
  proxy.fund(depositor, 'rune', 1_000n * RUNE)
  const node = await startTestNode(proxy, { seed })
  const [note] = await depositThrough(proxy, node.base, depositor, [owner.deposit(0, 'rune', 30n * RUNE)])
  const built = withMockProof(withdrawMessage(owner, proxy, note, { recipient: address(63), amount: 25n * RUNE, relayer: node.operator, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
  const relayed = await post(node.base, '/relay', { msgs: [built.message] })
  assert.equal(relayed.body.status, 'submitted', JSON.stringify(relayed.body))
  const item = proxy.state.queue[proxy.state.queue.length - 1]
  assert.ok(item.watch, 'queued and watched')
  // The switch comes after the withdrawal's expiry: its first proof was checked at the old verifier. Then past the activation, and
  // within 600 blocks of the item's eligibility, where a watcher challenges an item without a second proof.
  proxy.scheduleVerifierSwitch(proxy.height + 150, false)
  proxy.advance(500)
  await node.node.monitor.refresh()
  assert.equal(node.node.monitor.snapshot()?.config.verifierSwitch?.verifier, proxy.verifier2, 'the node reads the switch')
  return { proxy, node, built, item }
}

/** The item as the mock holds it now (a dry run restores the mock's lists from copies). */
const itemNow = (proxy: ReturnType<typeof startMock>, id: number) => proxy.state.queue.find(entry => entry.id === id)!

const lastVerify = (proxy: ReturnType<typeof startMock>) => {
  const tx = [...proxy.state.txs].reverse().find(entry => entry.messages.some(message => Object.keys(message.msg as object)[0] === 'prove_second'))
  return tx?.messages.find(message => Object.keys(message.msg as object)[0] === 'verify')?.contract
}

test('E-134: an item queued before a verifier switch: after the activation the node answers its challenge at the verifier of its first proof; the store keeps the owner\'s proof', async () => {
  const { proxy, node, built, item } = await watched(true, 71)
  try {
    await node.node.watcher!.tick()
    assert.equal(itemNow(proxy, item.id).watch!.challenge?.by, node.operator, 'challenged')
    // The store's contract check takes a proof one of the verifiers the config names accepts.
    assert.equal((await post(node.base, '/second-proof', built.secondProof)).body.accepted, true)
    await node.node.watcher!.tick()
    assert.equal(itemNow(proxy, item.id).watch!.proven, true, 'answered')
    assert.equal(lastVerify(proxy), proxy.verifier, 'the receipt at the first proof\'s verifier, not at the one in force now')
    assert.equal(proxy.receipts.size, 0, 'consumed; the dry run at the verifier in force left nothing')
    assert.deepEqual(proxy.schemaViolations, [])
  } finally { await node.close() }
})

test('E-134: a relayed second proof goes to the verifier of the item\'s first proof; an item queued after the switch to the new one', async () => {
  const { proxy, node, built, item } = await watched(true, 73)
  try {
    const relayed = await post(node.base, '/relay', { msgs: [{ prove_second: { id: item.id, public_inputs: built.secondProof.public_inputs, proof: built.secondProof.proof } }] })
    assert.equal(relayed.body.status, 'submitted', JSON.stringify(relayed.body))
    assert.equal(itemNow(proxy, item.id).watch!.proven, true)
    assert.equal(lastVerify(proxy), proxy.verifier)
    // A withdrawal after the activation is checked at the new verifier, and so is its second proof.
    const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 75), d: Buffer.alloc(32, 76), home: address(64), rescue: address(65) })
    const [note] = await depositThrough(proxy, node.base, address(62), [owner.deposit(0, 'rune', 30n * RUNE)])
    const later = withMockProof(withdrawMessage(owner, proxy, note, { recipient: address(66), amount: 25n * RUNE, relayer: node.operator, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
    assert.equal((await post(node.base, '/relay', { msgs: [later.message] })).body.status, 'submitted')
    const queued = proxy.state.queue[proxy.state.queue.length - 1]
    const second = await post(node.base, '/relay', { msgs: [{ prove_second: { id: queued.id, public_inputs: later.secondProof.public_inputs, proof: later.secondProof.proof } }] })
    assert.equal(second.body.status, 'submitted', JSON.stringify(second.body))
    assert.equal(itemNow(proxy, queued.id).watch!.proven, true)
    assert.equal(lastVerify(proxy), proxy.verifier2)
    assert.deepEqual(proxy.schemaViolations, [])
  } finally { await node.close() }
})

test('E-134 against release B\'s rule (the verifier in force): the same item answers at the new verifier, as before', async () => {
  const { proxy, node, built, item } = await watched(false, 77)
  try {
    const relayed = await post(node.base, '/relay', { msgs: [{ prove_second: { id: item.id, public_inputs: built.secondProof.public_inputs, proof: built.secondProof.proof } }] })
    assert.equal(relayed.body.status, 'submitted', JSON.stringify(relayed.body))
    assert.equal(itemNow(proxy, item.id).watch!.proven, true)
    assert.equal(lastVerify(proxy), proxy.verifier2)
  } finally { await node.close() }
})
