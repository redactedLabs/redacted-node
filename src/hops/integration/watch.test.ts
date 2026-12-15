import assert = require('node:assert/strict')
import test = require('node:test')

import { toBase64, toHex } from '../primitives/bytes'
import { buildEnvelope, PROFILE_P128U, vkId } from '../protocol/proofs'
import { STMT_FAST1 } from '../protocol/notes'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, get, post, startMock, startTestNode, TestNode } from '../testing/harness'
import { verifyMessage } from '../protocol/messages'
import { toContract } from '../node/submitter'

// Node-level integration: watch duty (spec §8.5, §11). A large withdrawal queues and is watched; its second proof reaches
// every node by gossip; a watched item without one is challenged automatically 600 blocks before its eligibility, and a node
// that then holds a valid second proof answers the challenge; a proof the contract accepted and the independent verifier
// rejects makes the node alert and vote Alarm; heartbeats go out about every 600 blocks.

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 10n * RUNE, watchThreshold: 20n * RUNE, queueDelay: 60, deltaC: 60 })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 41), d: Buffer.alloc(32, 42), home: address(50), rescue: address(51) })
const depositor = address(52)
const peersOfA: string[] = []
const peersOfB: string[] = []
let a: TestNode
let b: TestNode
let notes: ReturnType<typeof owner.deposit>[]

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  a = await startTestNode(proxy, { seed: 31, peers: () => peersOfA })
  b = await startTestNode(proxy, { seed: 32, peers: () => peersOfB })
  peersOfA.push(b.base)
  peersOfB.push(a.base)
  notes = await depositThrough(proxy, a.base, depositor, [0, 1, 2, 3].map(counter => owner.deposit(counter, 'rune', 30n * RUNE)))
  // The scanners start at the current height.
  await a.node.scanner!.tick()
  await b.node.scanner!.tick()
})
test.after(async () => {
  await a?.close()
  await b?.close()
})

const watchedWithdrawal = async (note: ReturnType<typeof owner.deposit>, via: TestNode) => {
  const built = withMockProof(withdrawMessage(owner, proxy, note, { recipient: address(53), amount: 25n * RUNE, relayer: via.operator, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
  const relayed = await post(via.base, '/relay', { msgs: [built.message] })
  assert.equal(relayed.body.status, 'submitted', JSON.stringify(relayed.body))
  const item = proxy.state.queue[proxy.state.queue.length - 1]
  assert.ok(item.watch, 'queued and watched')
  assert.equal(item.watch!.pi_digest, toHex(built.statement.piDigest))
  return { built, item }
}

test('a watched withdrawal\'s second proof, handed to one node, reaches the other by gossip; nobody challenges it', async () => {
  const { built, item } = await watchedWithdrawal(notes[0], a)
  const accepted = await post(a.base, '/second-proof', built.secondProof)
  assert.deepEqual([accepted.status, accepted.body.accepted], [200, true])
  // Gossip is pushed in the background: wait for B to have it.
  for (let attempt = 0; attempt < 50 && !b.node.store.get(built.secondProof.nullifier); attempt++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(b.node.store.get(built.secondProof.nullifier, item.watch!.pi_digest), 'gossiped')
  const served = await get(b.base, `/second-proof/${built.secondProof.nullifier}`)
  assert.deepEqual(served.body, { stmt_id: built.secondProof.stmt_id, public_inputs: built.secondProof.public_inputs, proof: built.secondProof.proof })
  await a.node.watcher!.tick()
  await b.node.watcher!.tick()
  assert.equal(item.watch!.challenge, null, 'no challenge')
  // A second proof that does not verify (another key, or other bytes) is refused and not kept.
  const wrongKey = { ...built.secondProof, proof: toBase64(buildEnvelope(vkId(STMT_FAST1, 0x01), new Uint8Array(32))) }
  assert.deepEqual([(await post(a.base, '/second-proof', wrongKey)).status], [422])
  const wrongBytes = { ...built.secondProof, proof: toBase64(buildEnvelope(vkId(STMT_FAST1, PROFILE_P128U), new Uint8Array(32).fill(9))) }
  assert.deepEqual([(await post(a.base, '/gossip/second-proof', wrongBytes)).status], [422])
  // The nullifier the proof is kept under is the one its public inputs carry.
  assert.equal((await post(a.base, '/second-proof', { ...built.secondProof, nullifier: '00'.repeat(32) })).status, 400)
})

test('a watched item without a second proof is challenged automatically; the owner\'s second proof reaches a node, which answers the challenge on chain', async () => {
  const { built, item } = await watchedWithdrawal(notes[1], a)
  // 600 blocks before its eligibility (the queue here is 60 blocks): at once.
  await a.node.watcher!.tick()
  assert.equal(item.watch!.challenge?.by, a.operator)
  assert.ok(proxy.state.events.some(event => event.action === 'hops_challenge' && event.item === item.id))
  // Not twice.
  const challenges = proxy.state.events.filter(event => event.action === 'hops_challenge').length
  await a.node.watcher!.tick()
  assert.equal(proxy.state.events.filter(event => event.action === 'hops_challenge').length, challenges)
  // The owner hands the second proof to B; B answers the open challenge (A learns it by gossip too).
  assert.equal((await post(b.base, '/second-proof', built.secondProof)).body.accepted, true)
  await b.node.watcher!.tick()
  assert.equal(item.watch!.proven, true)
  assert.equal(item.watch!.challenge, null)
  assert.equal(proxy.state.strikes.get(a.operator), 1, 'an answered node challenge is a strike')
  // Released after its eligibility through the queue.
  proxy.advance(61)
  proxy.execute(depositor, [{ queue_release: { denom: 'rune', limit: 10 } }])
  assert.equal(proxy.balance(address(53), 'rune') >= 25n * RUNE, true)
})

test('a watched item whose second proof only another node holds: the watcher pulls it before it would challenge', async () => {
  const { built, item } = await watchedWithdrawal(notes[2], b)
  // B holds the proof (stored directly, no push), A pulls it from B when it looks at the item.
  const offered = await b.node.store.offer(built.secondProof)
  assert.equal(offered.accepted, true)
  assert.equal(a.node.store.get(built.secondProof.nullifier), undefined)
  await a.node.watcher!.tick()
  assert.ok(a.node.store.get(built.secondProof.nullifier, item.watch!.pi_digest), 'pulled from the peer')
  assert.equal(item.watch!.challenge, null, 'no challenge')
})

test('a proof the contract accepted and the independent verifier rejects: the scanner alerts and the node votes Alarm', async () => {
  proxy.setAcceptAnyProof(true)
  try {
    const { message } = withdrawMessage(owner, proxy, notes[3], { recipient: address(54), amount: 5n * RUNE, relayer: b.operator, expiry: proxy.height + 100 })
    const built = withMockProof(message, chainContextOf(proxy))
    const forged = buildEnvelope(vkId(STMT_FAST1, 0x01), new Uint8Array(32).fill(3))
    // A broken contract verifier accepts it and keeps a receipt the proxy consumes (sent past every node's relay checks).
    proxy.execute(b.relayer, [toContract(proxy.verifier, verifyMessage(vkId(STMT_FAST1, 0x01), built.statement.publicInputs, forged, proxy.proxy)), built.onChain])
  } finally {
    proxy.setAcceptAnyProof(false)
  }
  // The scanner reads at most 50 blocks a tick: until it has caught up.
  while ((a.node.scanner!.status().nextHeight ?? 0) <= proxy.height) await a.node.scanner!.tick()
  assert.equal(a.node.scanner!.status().disagreements, 1)
  assert.ok(a.log.some(line => line.startsWith('HOPS node ALERT') && line.includes('(verify, tx')))
  assert.equal(proxy.state.alarmVotes.get(a.operator)?.on, true, 'Alarm vote signed by attest_vk and accepted')
  // Every honest proof that landed verified (the earlier withdrawals and deposits are not counted as disagreements).
  assert.ok(a.node.scanner!.status().verified >= 1)
})

test('heartbeats: one about every 600 blocks, signed by attest_vk with a rising height; none before it is due', async () => {
  const sent = await a.node.heartbeat.tick()
  // Never sent before: due at once.
  assert.equal(sent, true)
  const first = proxy.node(a.operator)!.lastHeartbeat
  assert.ok(first > 0)
  assert.equal(await a.node.heartbeat.tick(), false)
  proxy.advance(600)
  assert.equal(await a.node.heartbeat.tick(), true)
  assert.ok(proxy.node(a.operator)!.lastHeartbeat >= first + 570)
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
