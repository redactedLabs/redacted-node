import assert = require('node:assert/strict')
import test = require('node:test')

import { fromHex32 } from '../primitives/bytes'
import { ownFundsLeaf } from '../protocol/attestation'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, listScreener, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// REVIEW1-node (own leaf twice): an own-funds leaf is bound to the account's nonce and its slots only, and a return by standing order leaves
// the nonce alone (errata E-67). Two own leaves at one nonce, the first spent by the order's claw-back, let the second carry a stranger's
// coins in at once as own (judge 2's probe at R = D = 7,200). The node now issues no own-funds leaf while a standing order of the account
// can return one of the leaf's coins (403 NOT_OWN_FUNDS, kind standing_order: such an account's returns go by its order with a
// screened-return leaf, or none), and relays no own-funds leaf on a return by standing order (409 ORDER_RETURN_OWN_LEAF), whoever signed
// it. An order of other coins, an expired one and one with no use left take nothing from a leaf: the leaf is granted.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: WAIT, returnDelay: WAIT, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 63), d: Buffer.alloc(32, 64), home: address(385), rescue: address(386) })
const own = ownFundsTable(proxy)
const screened = screenedTable(proxy)
let node: TestNode

test.before(async () => {
  node = await startTestNode(proxy, { seed: 63, ownFunds: own.source, accounting: screened.accounting, screener: listScreener() })
})
test.after(async () => { await node?.close() })
test.beforeEach(async () => { await node.node.monitor.refresh() })

let accounts = 0
/** A new account with `balance` own RUNE and the owner's standing order `order` (nonce 0 -> 1). */
const orderedAccount = async (balance: bigint, order: { minAmounts: Array<{ denom: string; amount: bigint }>; maxReturns: number; orderExpiry: number }) => {
  const account = createTestAccount(proxy.deployment, owner, accounts++, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  const set = await post(node.base, '/relay', { msgs: [account.standingOrderMessage(0, { orderId: 1, ...order }, proxy.height + 100)] })
  assert.equal(set.body.status, 'submitted', JSON.stringify(set.body))
  assert.equal(proxy.state.accounts.get(account.address)!.nonce, 1)
  proxy.fund(account.address, 'rune', balance)
  own.set(account.address, 'rune', balance)
  return account
}
const runeOrder = (maxReturns = 2, orderExpiry = proxy.height + 10_000) => ({ minAmounts: [{ denom: 'rune', amount: 5n * RUNE }], maxReturns, orderExpiry })
const askOwn = (account: ReturnType<typeof createTestAccount>, k: number, amount: bigint) => post(node.base, '/attest/return', { account: account.address,
  account_nonce: proxy.state.accounts.get(account.address)!.nonce, slots: [{ k, inner: account.slot(k).inner, denom: 'rune', amount: amount.toString() }] })

test('REVIEW1-node: no own-funds leaf while a standing order can return its coin (judge 2: two leaves at one nonce, the second a stranger\'s coins as own)', async () => {
  const account = await orderedAccount(20n * RUNE, runeOrder())
  const first = await askOwn(account, 0, 20n * RUNE)
  assert.deepEqual([first.status, first.body.code, first.body.kind, first.body.screened_available], [403, 'NOT_OWN_FUNDS', 'standing_order', true], JSON.stringify(first.body))
  const second = await askOwn(account, 1, 20n * RUNE)
  assert.deepEqual([second.status, second.body.kind], [403, 'standing_order'])
  // Nothing on the screening record: it is no verdict on the money.
  assert.equal(node.decisions.some(decision => decision.address === account.address && decision.ownFunds?.kind === 'standing_order'), false)
  // The account's returns go by its order with a screened-return leaf (a return kit): the node screens the coins, they wait the return window.
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (20n * RUNE).toString() }
  const leaf = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 1, slots: [slot] })
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
  const sent = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  const event = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([event.leaf, event.own_funds, event.pending], ['screened', false, true])
})

test('REVIEW1-node: an order of other coins, an expired order and an order with no use left take nothing from an own-funds leaf: it is granted, class own', async () => {
  const other = await orderedAccount(20n * RUNE, { minAmounts: [{ denom: 'btc-btc', amount: 1_000n }], maxReturns: 2, orderExpiry: proxy.height + 10_000 })
  const granted = await askOwn(other, 0, 20n * RUNE)
  assert.equal(granted.status, 200, JSON.stringify(granted.body))
  const sent = await post(node.base, '/relay', { msgs: [other.returnMessage(1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, granted.body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  const event = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([event.leaf, event.own_funds, event.class, event.pending], ['own', true, 'own', false], 'own money: in at once, never waits')

  const expiring = await orderedAccount(20n * RUNE, runeOrder(2, proxy.height + 5))
  assert.equal((await askOwn(expiring, 0, 20n * RUNE)).body.kind, 'standing_order')
  proxy.advance(10)
  await node.node.monitor.refresh()
  const late = await askOwn(expiring, 0, 20n * RUNE)
  assert.equal(late.status, 200, JSON.stringify(late.body))

  const used = await orderedAccount(20n * RUNE, runeOrder(1))
  const leaf = await post(node.base, '/attest/screened-return', { account: used.address, account_nonce: 1,
    slots: [{ k: 0, inner: used.slot(0).inner, denom: 'rune', amount: (20n * RUNE).toString() }] })
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
  const run = await post(node.base, '/relay', { msgs: [used.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
  assert.equal(run.body.status, 'submitted', JSON.stringify(run.body))
  proxy.fund(used.address, 'rune', 10n * RUNE)
  own.set(used.address, 'rune', 10n * RUNE)
  const after = await askOwn(used, 1, 10n * RUNE)
  assert.equal(after.status, 200, JSON.stringify(after.body))
})

test('REVIEW1-node: the relay takes no own-funds leaf on a return by standing order, whoever signed it; the same leaf goes with the signed return', async () => {
  const account = await orderedAccount(20n * RUNE, runeOrder())
  // A release B own-funds leaf (no slots_used) at nonce 1 as a node without the order check signs it.
  const expiry = proxy.height + 300
  const leaf = await node.node.batcher.issue(ownFundsLeaf(proxy.deployment, { node: node.operator, account: account.address, accountNonce: 1, slotsUsed: null, expiryHeight: expiry,
    slots: [{ k: 0, inner: fromHex32(account.slot(0).inner), denom: 'rune', amount: 20n * RUNE }] }), expiry)
  const [returns, balance] = [proxy.state.events.filter(item => item.action === 'hops_return').length, proxy.balance(account.address, 'rune')]
  const byOrder = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf)] })
  assert.deepEqual([byOrder.status, byOrder.body.code], [409, 'ORDER_RETURN_OWN_LEAF'], JSON.stringify(byOrder.body))
  assert.deepEqual([proxy.state.events.filter(item => item.action === 'hops_return').length, proxy.balance(account.address, 'rune')], [returns, balance], 'nothing sent')
  // The owner's signed return moves the nonce: the leaf goes with it, own money in at once.
  const signed = await post(node.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf)] })
  assert.equal(signed.body.status, 'submitted', JSON.stringify(signed.body))
  const event = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([event.leaf, event.own_funds, event.pending], ['own', true, false])
  assert.equal(proxy.state.accounts.get(account.address)!.nonce, 2)
})

test('REVIEW1-node: the freeze 3 schema holds every message and query of this file', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
