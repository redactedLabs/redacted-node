import assert = require('node:assert/strict')
import test = require('node:test')

import { createTestAccount, createTestOwner } from '../testing/client'
import { address, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-67 (3) (V-3 = view-key audit L2) at the node level, against the mock proxy: a return by standing order leaves the account
// nonce alone (the order's use count is its counter) and claws the whole free balance back. The node relays a second order return at
// the same nonce, with a screened-return leaf that names that nonce, and the owner's message signed at that nonce still goes through;
// a return that leaves the order's minimum on the account is the chain's refusal (`OrderInvalid`), which costs the node nothing.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 600, returnDelay: 0, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 91), d: Buffer.alloc(32, 92), home: address(370), rescue: address(371) })
const screened = screenedTable(proxy)
let node: TestNode

test.before(async () => {
  node = await startTestNode(proxy, { seed: 41, accounting: screened.accounting })
})
test.after(async () => { await node?.close() })

test('E-67 (3): standing-order returns keep the account nonce, claw the free balance back, and count against the order; the owner\'s message at that nonce still lands', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', 30n * RUNE)
  const nonce = () => proxy.state.accounts.get(account.address)!.nonce
  // The owner's order (a signed account message: nonce 0 -> 1): rune, at least 5 RUNE a return, two returns.
  const order = account.standingOrderMessage(0, { orderId: 1, minAmounts: [{ denom: 'rune', amount: 5n * RUNE }], maxReturns: 2, orderExpiry: proxy.height + 10_000 },
    proxy.height + 100)
  const set = await post(node.base, '/relay', { msgs: [order] })
  assert.equal(set.body.status, 'submitted', JSON.stringify(set.body))
  assert.equal(nonce(), 1)
  // The owner signs a call at nonce 1 and keeps it (not sent yet).
  const kept = account.callMessage(1, [{ bank_send: { to_address: address(372), amount: [{ denom: 'rune', amount: (1n * RUNE).toString() }] } }], proxy.height + 500)
  const leafFor = async (k: number, amount: bigint) => {
    const leaf = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 1,
      slots: [{ k, inner: account.slot(k).inner, denom: 'rune', amount: amount.toString() }] })
    assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
    return leaf.body.attestation
  }
  // Anyone runs the order: 29 of 30 RUNE leaves 1 < 5 on the account.
  const first = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 29n * RUNE }], proxy.height + 100, await leafFor(0, 29n * RUNE))] })
  assert.equal(first.body.status, 'submitted', JSON.stringify(first.body))
  assert.deepEqual([nonce(), proxy.state.standingOrders.get(`${account.address}#1`)!.uses], [1, 1], 'the nonce stays, the order counts')
  // New coins arrive; a return that would leave the minimum or more is no claw-back: the chain refuses it, nothing is paid.
  proxy.fund(account.address, 'rune', 20n * RUNE)
  const partial = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 1, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, await leafFor(1, 10n * RUNE))] })
  assert.deepEqual([partial.status, partial.body.code, partial.body.kind], [409, 'CHAIN_REFUSED', 'OrderInvalid'])
  // The second order return at the same nonce relays (before E-67 the first had raised the nonce: BAD_NONCE here).
  const second = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 2, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, await leafFor(2, 20n * RUNE))] })
  assert.equal(second.body.status, 'submitted', JSON.stringify(second.body))
  assert.deepEqual([nonce(), proxy.state.standingOrders.get(`${account.address}#1`)!.uses], [1, 2])
  assert.equal(proxy.balance(account.address, 'rune'), 1n * RUNE)
  // The owner's call signed at nonce 1 before both returns still lands (and raises the nonce, as every signed account message does).
  proxy.fund(account.address, 'rune', 2n * RUNE)
  const call = await post(node.base, '/relay', { msgs: [kept] })
  assert.equal(call.body.status, 'submitted', JSON.stringify(call.body))
  assert.equal(nonce(), 2)
  // The order is used up after its two returns.
  proxy.fund(account.address, 'rune', 10n * RUNE)
  const leaf = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 2,
    slots: [{ k: 3, inner: account.slot(3).inner, denom: 'rune', amount: (11n * RUNE).toString() }] })
  const third = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(2, 1, [{ k: 3, denom: 'rune', amount: 11n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
  assert.deepEqual([third.status, third.body.code, third.body.kind], [409, 'CHAIN_REFUSED', 'OrderInvalid'])
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
