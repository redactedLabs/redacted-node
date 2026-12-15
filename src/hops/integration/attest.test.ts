import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { createTestAccount, createTestOwner, withMockProof } from '../testing/client'
import { address, get, listScreener, ownFundsTable, post, startMock, startTestNode, TestNode } from '../testing/harness'
import { V2HistoryNotIndexedError } from '../../v2/screening/errors'
import { moduleAccount } from '../../v2/screening/fundingSources'
import { MockContractError } from '../testing/mockProxy'

// Node-level integration (spec §16 row E): attested deposits and returns against the mock proxy. The node runs its real
// service (monitor, root batcher, attestation service, relay, signer process) behind its HTTP API; the mock proxy checks
// what the contract checks (the SLH-DSA root signature, the leaf path, the nonce, the slots) with WP-C's error names.

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 7), d: Buffer.alloc(32, 9), home: address(70), rescue: address(71) })
const depositor = address(80)
const newcomer = address(81)
const own = ownFundsTable(proxy)
let node: TestNode

test.before(async () => {
  proxy.fund(depositor, 'rune', 1_000n * RUNE)
  proxy.fund(newcomer, 'rune', 1_000n * RUNE)
  node = await startTestNode(proxy, { seed: 1, signerProcess: true, ownFunds: own.source })
})
test.after(async () => { await node?.close() })

const context = () => ({ deployment: proxy.deployment, fees: { feePolicyVersion: 0, withdrawFeeBps: 0 }, destMask: 3 })

test('GET /node: the fields of §8.3, the registered key, the roles and the node\'s state', async () => {
  const { status, body } = await get(node.base, '/node')
  assert.equal(status, 200)
  for (const key of ['operator', 'attest_vk', 'operator_vk', 'endpoint', 'deployment_id', 'chain_id', 'proxy', 'version', 'roles', 'max_hold_blocks', 'max_batch_window']) {
    assert.ok(key in body, key)
  }
  assert.equal(body.operator, node.operator)
  assert.equal(body.deployment_id, toHex(proxy.deployment.deploymentId))
  assert.deepEqual([body.status, body.ready, body.key_registered, body.new_accounts_paused], ['active', true, true, false])
  assert.equal(body.attest_vk, toHex(proxy.node(node.operator)!.attestVk))
  // E-27: the verifiers in force now with the set digests the proxy pinned (no aggregation verifier on this proxy).
  assert.deepEqual(body.verifiers, { stark: { address: proxy.verifier, set_digest: proxy.setDigests.stark }, aggregation: null, switch_height: null })
})

test('attested deposits: two requests in one window share one SLH-DSA root, and the proxy admits both deposits', async () => {
  const notes = [owner.deposit(0, 'rune', 100n * RUNE), owner.deposit(1, 'rune', 40n * RUNE)]
  const answers = await Promise.all(notes.map(note => post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })))
  for (const answer of answers) assert.equal(answer.status, 200, JSON.stringify(answer.body))
  const [first, second] = answers.map(answer => answer.body.attestation)
  assert.equal(first.root.inline.root, second.root.inline.root, 'one root for the block')
  assert.equal(first.root.inline.count, 2)
  assert.notEqual(first.leaf_index, second.leaf_index)
  assert.equal(first.root.inline.signature, second.root.inline.signature, 'one signature')
  const before = proxy.state.notes.length
  for (const [index, note] of notes.entries()) {
    proxy.execute(depositor, [{ deposit: { inner: toHex(note.inner), attestation: answers[index].body.attestation } }], [{ denom: 'rune', amount: note.amount.toString() }])
  }
  assert.equal(proxy.state.notes.length, before + 2)
  assert.equal(proxy.state.notes[before].cm, toHex(notes[0].cm))
  // The leaf binds the depositor, the coin and the inner: another sender or amount fails (InvalidAttestation), a reused inner InnerSeen.
  const third = owner.deposit(2, 'rune', 5n * RUNE)
  const attested = (await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: third.amount.toString(), inner: toHex(third.inner) })).body.attestation
  assert.throws(() => proxy.execute(newcomer, [{ deposit: { inner: toHex(third.inner), attestation: attested } }], [{ denom: 'rune', amount: third.amount.toString() }]),
    (error: unknown) => error instanceof MockContractError && error.code === 'InvalidAttestation')
  assert.throws(() => proxy.execute(depositor, [{ deposit: { inner: toHex(third.inner), attestation: attested } }], [{ denom: 'rune', amount: '1' }]),
    (error: unknown) => error instanceof MockContractError && error.code === 'InvalidAttestation')
  const seen = await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: '1', inner: toHex(notes[0].inner) })
  assert.deepEqual([seen.status, seen.body.code], [409, 'INNER_SEEN'])
  // The request carries exactly the deposit's fields (N2): anything else is refused.
  assert.equal((await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: '1', inner: toHex(third.inner), ip: 'x' })).status, 400)
})

test('a flagged depositor is refused (final), so is a module account that could never take a refund; an unregistered node attests nothing', async () => {
  const flagged = address(90)
  const listed = await startTestNode(proxy, { seed: 2, screener: listScreener(new Set([flagged])) })
  const unregistered = await startTestNode(proxy, { seed: 3, register: false })
  try {
    const refused = await post(listed.base, '/attest/deposit', { depositor: flagged, denom: 'rune', amount: '1', inner: '11'.repeat(32) })
    assert.deepEqual([refused.status, refused.body.code], [403, 'DEPOSITOR_REFUSED'])
    const module = await post(listed.base, '/attest/deposit', { depositor: moduleAccount('asgard', 'thor'), denom: 'rune', amount: '1', inner: '11'.repeat(32) })
    assert.deepEqual([module.status, module.body.kind], [403, 'depositor_cannot_take_refund'])
    const closed = await post(unregistered.base, '/attest/deposit', { depositor, denom: 'rune', amount: '1', inner: '12'.repeat(32) })
    assert.deepEqual([closed.status, closed.body.code, closed.body.kind], [503, 'ATTESTATION_UNAVAILABLE', 'node_unregistered'])
  } finally {
    await listed.close()
    await unregistered.close()
  }
})

test('E-2: the switch pauses only never-seen depositors and new Spending accounts; a known depositor and withdrawals carry on', async () => {
  proxy.setMimir('pause_registrations', 1)
  await node.node.monitor.refresh()
  assert.equal((await get(node.base, '/node')).body.new_accounts_paused, true)
  const fresh = owner.deposit(10, 'rune', 5n * RUNE)
  // `depositor_seen` (freeze 3 v1.2): the node refuses a never-seen depositor before it signs; the depositor spends nothing.
  const paused = await post(node.base, '/attest/deposit', { depositor: newcomer, denom: 'rune', amount: fresh.amount.toString(), inner: toHex(fresh.inner) })
  assert.deepEqual([paused.status, paused.body.code], [503, 'NEW_ACCOUNTS_PAUSED'])
  const known = await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: fresh.amount.toString(), inner: toHex(fresh.inner) })
  assert.equal(known.status, 200)
  // A proxy without the query: the node cannot tell, signs, and the contract refuses the never-seen depositor.
  proxy.setDepositorSeenQuery(false)
  const unknown = await post(node.base, '/attest/deposit', { depositor: newcomer, denom: 'rune', amount: fresh.amount.toString(), inner: toHex(fresh.inner) })
  assert.equal(unknown.status, 200)
  assert.throws(() => proxy.execute(newcomer, [{ deposit: { inner: toHex(fresh.inner), attestation: unknown.body.attestation } }], [{ denom: 'rune', amount: fresh.amount.toString() }]),
    (error: unknown) => error instanceof MockContractError && error.code === 'NewAccountsPaused')
  proxy.setDepositorSeenQuery(true)
  // The known depositor deposits.
  proxy.execute(depositor, [{ deposit: { inner: toHex(fresh.inner), attestation: known.body.attestation } }], [{ denom: 'rune', amount: fresh.amount.toString() }])
  // A new account is refused by the relay, before anything is spent.
  const account = createTestAccount(proxy.deployment, owner, 5, '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c')
  const created = await post(node.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })
  assert.deepEqual([created.status, created.body.code], [503, 'NEW_ACCOUNTS_PAUSED'])
  // A withdrawal of an existing note is relayed as always.
  const input = owner.note(fresh.rho, 'rune', fresh.amount)
  const change = owner.change(input.nf, undefined, 'rune', 2n * RUNE)
  const withdraw = withMockProof({ withdraw: {
    nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
    recipient: address(72), denom: 'rune', amount: (3n * RUNE).toString(), home_only: false, relayer: node.operator, fee_authorization: null, expiry_height: proxy.height + 100,
  } }, context())
  const relayed = await post(node.base, '/relay', { msgs: [withdraw.message] })
  assert.deepEqual([relayed.status, relayed.body.status], [200, 'submitted'], JSON.stringify(relayed.body))
  assert.equal(proxy.balance(address(72), 'rune'), 3n * RUNE)
  proxy.setMimir('pause_registrations', 0)
  await node.node.monitor.refresh()
})

test('Spending account: created and funded through the relay (the node pays the creation fee), an own-funds return attested at the account\'s nonce, and the D12b nonce race closed', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c')
  const input = owner.deposit(0, 'rune', 100n * RUNE)
  const change = owner.change(input.nf, undefined, 'rune', 70n * RUNE)
  const fund = withMockProof({ fund: {
    nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
    account: account.address, denom: 'rune', amount: (30n * RUNE).toString(), create: account.fundParams([input.nf]), relayer: node.operator, expiry_height: proxy.height + 100,
  } }, context())
  const relayerBefore = proxy.balance(node.relayer, 'rune')
  const funded = await post(node.base, '/relay', { msgs: [fund.message] })
  assert.deepEqual([funded.status, funded.body.status], [200, 'submitted'], JSON.stringify(funded.body))
  assert.ok(proxy.state.accounts.has(account.address))
  assert.equal(proxy.balance(account.address, 'rune'), 30n * RUNE)
  assert.equal(relayerBefore - proxy.balance(node.relayer, 'rune'), 1_000_000n, 'the node sponsored the creation fee')
  // The account's own value is the Reserve's funding (the accounting's rules are tested with the light-node logic).
  own.set(account.address, 'rune', 30n * RUNE)
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }
  const attested = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.equal(attested.status, 200, JSON.stringify(attested.body))
  // More than the account's own value: no attestation (the return then waits in the admission window).
  const tooMuch = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [{ ...slot, k: 1, inner: account.slot(1).inner, amount: (31n * RUNE).toString() }] })
  assert.deepEqual([tooMuch.status, tooMuch.body.code], [403, 'NOT_OWN_FUNDS'])
  // D12b: the account signs a call (nonce 0 → 1) before the return lands; the attestation for nonce 0 is dead.
  const call = account.callMessage(0, [{ bank_send: { to_address: address(73), amount: [{ denom: 'rune', amount: (1n * RUNE).toString() }] } }], proxy.height + 100)
  assert.equal((await post(node.base, '/relay', { msgs: [call] })).body.status, 'submitted')
  const stale = account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, attested.body.attestation)
  const refused = await post(node.base, '/relay', { msgs: [stale] })
  assert.deepEqual([refused.status, refused.body.code, refused.body.nonce], [409, 'BAD_NONCE', 1])
  assert.throws(() => proxy.execute(node.relayer, [stale]), (error: unknown) => error instanceof MockContractError && error.code === 'BadNonce')
  // The node attests nothing for a nonce that moved.
  const old = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([old.status, old.body.code], [409, 'BAD_NONCE'])
  // At the current nonce: attested, relayed, and the slot's note is in the tree at once (own money, no window).
  const fresh = await post(node.base, '/attest/return', { account: account.address, account_nonce: 1, slots: [slot] })
  assert.equal(fresh.status, 200)
  const notesBefore = proxy.state.notes.length
  const returned = await post(node.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, fresh.body.attestation)] })
  assert.deepEqual([returned.status, returned.body.status], [200, 'submitted'], JSON.stringify(returned.body))
  assert.equal(proxy.state.notes.length, notesBefore + 1)
  assert.equal(proxy.state.notes[notesBefore].cm, toHex(account.slotNote(0, 'rune', 10n * RUNE).cm))
  assert.equal(proxy.state.events.filter(event => event.action === 'hops_return').pop()!.own_funds, true)
  // WH-H17 H14: once both leaves expired, the one the return used is seen; the one the nonce race killed was never used on chain (counted,
  // logged by an account digest).
  const watch = node.node.attestDeps.grantWatch!
  assert.equal(watch.size(), 2)
  proxy.advance(Math.max(attested.body.attestation.expiry_height ?? 0, proxy.height + 700) - proxy.height + 3)
  await watch.check(proxy.height)
  assert.equal(watch.size(), 0)
  const watched = node.metrics.flush().counters
  assert.deepEqual([watched['hops.attest.grant_watch.seen.own'], watched['hops.attest.grant_watch.unseen.own']], [1, 1])
  assert.ok(node.log.some(line => /an own return leaf granted at \d+ \(expiry \d+\) was never used on chain: account [0-9a-f]{12}, rune/.test(line) && !line.includes(account.address)))
  // A slot is used once (faerie gold): the node refuses to attest or relay it again.
  const again = await post(node.base, '/attest/return', { account: account.address, account_nonce: 2, slots: [slot] })
  assert.deepEqual([again.status, again.body.kind], [403, 'inner_seen'])
  // Without an attestation a return is third-party money: it waits in the admission window.
  const pendingBefore = proxy.state.pending.length
  await post(node.base, '/relay', { msgs: [account.returnMessage(2, [{ k: 1, denom: 'rune', amount: 1n * RUNE }], proxy.height + 100)] })
  assert.equal(proxy.state.pending.length, pendingBefore + 1)
  // The box's own-funds index (ledgerStore.ts): a node whose blocks start after the account's creation and whose index has no record of it
  // says so, finally, not "try again shortly": 503 `history_not_indexed` with an hour's Retry-After (the client asks another node, or returns
  // without an attestation into the admission window).
  const reading = own.source.read
  own.source.read = async () => { throw new V2HistoryNotIndexedError() }
  try {
    const notIndexed = await post(node.base, '/attest/return', { account: account.address, account_nonce: 3, slots: [{ ...slot, k: 2, inner: account.slot(2).inner }] })
    assert.deepEqual([notIndexed.status, notIndexed.body.code, notIndexed.body.kind, notIndexed.headers.get('retry-after')], [503, 'OWN_FUNDS_UNAVAILABLE', 'history_not_indexed', '3600'])
    assert.match(notIndexed.body.error, /Ask another node, or send the return without an attestation/)
  } finally {
    own.source.read = reading
  }
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
