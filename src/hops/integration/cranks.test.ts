import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { createTestAccount, createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, listScreener, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Node-level integration: the cranks and reject votes (anyone may send the cranks; the node does). A queued withdrawal is
// paid by the node's queue_release once eligible; a third-party return waits in the admission window and is admitted by the
// node's admit_deposits; a pending entry whose source is flagged gets this node's reject vote, recorded before it is sent;
// the churn is moved on when due; a challenge nobody answers is expired after DELTA_C (the item becomes audit-only).

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 10n * RUNE, watchThreshold: 40n * RUNE, queueDelay: 60, deltaC: 60, admissionDelay: 30 })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 71), d: Buffer.alloc(32, 72), home: address(80), rescue: address(81) })
const depositor = address(82)
const flagged = new Set<string>()
let node: TestNode
let notes: ReturnType<typeof owner.deposit>[]

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  node = await startTestNode(proxy, { seed: 61, screener: listScreener(flagged) })
  notes = await depositThrough(proxy, node.base, depositor, [0, 1, 2, 3].map(counter => owner.deposit(counter, 'rune', 100n * RUNE)))
})
test.after(async () => { await node?.close() })

const releases = () => proxy.state.events.filter(event => event.action === 'hops_queue_release').length

test('queue crank: a queued withdrawal is paid by the node\'s queue_release once eligible; nothing is sent before', async () => {
  const recipient = address(83)
  const built = withMockProof(withdrawMessage(owner, proxy, notes[0], { recipient, amount: 25n * RUNE, relayer: node.operator, expiry: proxy.height + 100 }).message,
    chainContextOf(proxy))
  assert.equal((await post(node.base, '/relay', { msgs: [built.message] })).body.status, 'submitted')
  const item = proxy.state.queue[proxy.state.queue.length - 1]
  assert.equal(item.recipient, recipient)
  const before = releases()
  await node.node.tickAll()
  assert.equal(releases(), before, 'not eligible yet: no crank')
  assert.equal(proxy.balance(recipient, 'rune'), 0n)
  proxy.advance(60)
  await node.node.tickAll()
  assert.equal(releases(), before + 1)
  assert.equal(proxy.balance(recipient, 'rune'), 25n * RUNE, 'paid by the crank')
  await node.node.tickAll()
  assert.equal(releases(), before + 1, 'nothing left to pay: no further crank')
})

test('admission crank and reject votes: a third-party return waits, is admitted after the delay; a flagged one gets this node\'s vote', async () => {
  const account = createTestAccount(proxy.deployment, owner, 3, CHECKSUM)
  // Funding within the instant lane (10 RUNE here), so the account holds it at once.
  const input = owner.note(notes[1].rho, 'rune', notes[1].amount)
  const change = owner.change(input.nf, undefined, 'rune', 91n * RUNE)
  const fund = withMockProof({ fund: {
    nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
    account: account.address, denom: 'rune', amount: (9n * RUNE).toString(), create: account.fundParams([input.nf]), relayer: node.operator, expiry_height: proxy.height + 100,
  } }, chainContextOf(proxy))
  const funded = await post(node.base, '/relay', { msgs: [fund.message] })
  assert.equal(funded.body.status, 'submitted', JSON.stringify(funded.body))
  // Two returns without an attestation (third-party money): both wait in the admission window.
  for (const [nonce, k] of [[0, 0], [1, 1]]) {
    const message = account.returnMessage(nonce, [{ k, denom: 'rune', amount: 2n * RUNE }], proxy.height + 100)
    const returned = await post(node.base, '/relay', { msgs: [message] })
    assert.equal(returned.body.status, 'submitted', JSON.stringify(returned.body))
  }
  const [first, second] = proxy.state.pending.slice(-2)
  assert.deepEqual([first.kind, second.kind], ['return', 'return'])
  // The account is flagged now: the voter screens the waiting entries again and votes on them, recording each vote first.
  flagged.add(account.address)
  await node.node.rejectVoter!.tick()
  assert.ok(!proxy.state.pending.includes(first) && !proxy.state.pending.includes(second), 'rejected (the mock refunds on one vote)')
  assert.equal(proxy.balance(account.address, 'rune'), 9n * RUNE, 'refunded to the account')
  const votes = node.decisions.filter(decision => decision.vote)
  assert.deepEqual(votes.map(decision => decision.vote!.outcome).sort(), ['cast', 'cast', 'decided', 'decided'])
  assert.ok(votes.every(decision => decision.address === account.address && decision.result === 'flagged'))
  flagged.delete(account.address)
  // A clean return waits its 30 blocks, then the node's crank admits it.
  const message = account.returnMessage(2, [{ k: 2, denom: 'rune', amount: 2n * RUNE }], proxy.height + 100)
  assert.equal((await post(node.base, '/relay', { msgs: [message] })).body.status, 'submitted')
  const waiting = proxy.state.pending[proxy.state.pending.length - 1]
  const notesBefore = proxy.state.notes.length
  await node.node.admissionCrank!.tick()
  assert.ok(proxy.state.pending.includes(waiting), 'not due yet')
  proxy.advance(30)
  assert.equal(await node.node.admissionCrank!.tick(), 'admitted')
  assert.ok(!proxy.state.pending.includes(waiting))
  assert.equal(proxy.state.notes.length, notesBefore + 1, 'its note is in the tree')
})

test('churn crank: moved on when due, and not again before the next interval', async () => {
  const churns = () => proxy.state.events.filter(event => event.action === 'hops_churn').length
  assert.equal(churns(), 1, 'the first tick of the node moved the churn on: it was due')
  assert.equal(await node.node.churnCrank!.tick(), 'not_due')
  proxy.advance(100)
  assert.equal(await node.node.churnCrank!.tick(), 'churned')
  assert.equal(churns(), 2)
  assert.equal(await node.node.churnCrank!.tick(), 'not_due')
})

test('watch: a challenge nobody answers within DELTA_C is expired by the node; the item is audit-only and never paid by the crank', async () => {
  const built = withMockProof(withdrawMessage(owner, proxy, notes[2], { recipient: address(84), amount: 50n * RUNE, relayer: node.operator, expiry: proxy.height + 100 }).message,
    chainContextOf(proxy))
  assert.equal((await post(node.base, '/relay', { msgs: [built.message] })).body.status, 'submitted')
  const item = proxy.state.queue[proxy.state.queue.length - 1]
  assert.ok(item.watch)
  await node.node.tickAll()
  assert.ok(item.watch!.challenge, 'challenged: no second proof anywhere')
  proxy.advance(59)
  await node.node.tickAll()
  assert.equal(item.audit_only, false)
  proxy.advance(1)
  await node.node.tickAll()
  assert.equal(item.audit_only, true, 'expired after DELTA_C')
  assert.ok(node.log.some(line => line.includes(`expired the challenge of queue item ${item.id}`)))
  proxy.advance(60)
  await node.node.tickAll()
  assert.equal(proxy.balance(address(84), 'rune'), 0n, 'an audit-only item is never paid by the crank')
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
