import assert = require('node:assert/strict')
import test = require('node:test')

import { OwnFundsSource } from '../node/ownFunds'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, listScreener, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'
import { MockProxy } from '../testing/mockProxy'
import { RELEASE_C_PROXY } from '../testing/releaseC'

// FU-REVIEW1-FIX node, errata E-108 (FU-N1): release C's own-funds leaf binds the account's `slots_used` after the nonce. A return by standing
// order leaves the nonce alone (E-67) but raises that count, so a leaf granted before it no longer verifies. The node therefore grants an
// own-funds leaf beside a live order and relays one on an order's return, where the proxy checks the E-108 leaf: own money comes back at once
// and is never counted, whatever the windows. On release B (the leaf binds the nonce only) REVIEW1-node's refusals stay
// (integration/ownLeafOrders.test.ts). The node switches by the proxy's own answer, without a restart. The windows are 12 h (R = D = 7,200),
// so a return that is not own money visibly waits.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
/** Release C's proxy code (the cut's release build, testing/releaseC.ts; without the store record's setting the node does not know it and
 * serves as under the release build, E-10). */
const RELEASE_C = { codeId: 205, checksum: RELEASE_C_PROXY }
const windows = { instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: WAIT, returnDelay: WAIT, minDeposit: 1_000n, depositsWait: true }

type Account = ReturnType<typeof createTestAccount>
const setup = (proxy: MockProxy, seed: number) => {
  const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, seed), d: Buffer.alloc(32, seed + 1), home: address(400 + seed), rescue: address(500 + seed) })
  const own = ownFundsTable(proxy)
  const screened = screenedTable(proxy)
  let accounts = 0
  /** A new account with `balance` own RUNE and the owner's standing order of RUNE (nonce 0 -> 1), through `node`. */
  const orderedAccount = async (node: TestNode, balance: bigint, maxReturns = 2) => {
    const account = createTestAccount(proxy.deployment, owner, accounts++, CHECKSUM)
    proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
    const set = await post(node.base, '/relay', { msgs: [account.standingOrderMessage(0, { orderId: 1, minAmounts: [{ denom: 'rune', amount: 5n * RUNE }], maxReturns,
      orderExpiry: proxy.height + 10_000 }, proxy.height + 100)] })
    assert.equal(set.body.status, 'submitted', JSON.stringify(set.body))
    assert.equal(proxy.state.accounts.get(account.address)!.nonce, 1)
    proxy.fund(account.address, 'rune', balance)
    own.set(account.address, 'rune', balance)
    return account
  }
  const askOwn = (node: TestNode, account: Account, k: number, amount: bigint) => post(node.base, '/attest/return', { account: account.address,
    account_nonce: proxy.state.accounts.get(account.address)!.nonce, slots: [{ k, inner: account.slot(k).inner, denom: 'rune', amount: amount.toString() }] })
  const lastReturn = () => proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  return { own, screened, orderedAccount, askOwn, lastReturn }
}

test('E-108 at R = D = 7,200: an own-funds leaf beside a live order is granted; a signed return and the order\'s own return take it, class own, in at once', async () => {
  const proxy = startMock({ ...windows, e108: true, proxyCode: RELEASE_C })
  const world = setup(proxy, 71)
  const node = await startTestNode(proxy, { seed: 71, ownFunds: world.own.source, accounting: world.screened.accounting, screener: listScreener() })
  try {
    await node.node.monitor.refresh()
    // A signed return of own money beside the live order: granted (release B: 403 standing_order), own, nothing waits.
    const signed = await world.orderedAccount(node, 20n * RUNE)
    const leaf = await world.askOwn(node, signed, 0, 20n * RUNE)
    assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
    const pending = proxy.state.pending.length
    const sent = await post(node.base, '/relay', { msgs: [signed.returnMessage(1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
    assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().class, world.lastReturn().pending], ['own', true, 'own', false])
    assert.equal(proxy.state.pending.length, pending, 'own money never waits the 7,200 blocks')
    // The order's own return with an own-funds leaf (release B: 409 ORDER_RETURN_OWN_LEAF): taken, own, the nonce stays, slots_used rises.
    const ordered = await world.orderedAccount(node, 20n * RUNE)
    const orderLeaf = await world.askOwn(node, ordered, 0, 20n * RUNE)
    assert.equal(orderLeaf.status, 200, JSON.stringify(orderLeaf.body))
    const run = await post(node.base, '/relay', { msgs: [ordered.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, orderLeaf.body.attestation)] })
    assert.equal(run.body.status, 'submitted', JSON.stringify(run.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().class, world.lastReturn().pending], ['own', true, 'own', false])
    assert.deepEqual([proxy.state.accounts.get(ordered.address)!.nonce, proxy.state.accounts.get(ordered.address)!.slots_used], [1, 1])
    assert.equal(proxy.state.pending.length, pending)
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await node.close()
  }
})

test('E-108 (judge 2\'s case on release C): a leaf granted before an order\'s return dies with it, at the relay and on chain; a stranger\'s coins are never own', async () => {
  const proxy = startMock({ ...windows, e108: true, proxyCode: RELEASE_C })
  const world = setup(proxy, 73)
  const node = await startTestNode(proxy, { seed: 73, ownFunds: world.own.source, accounting: world.screened.accounting, screener: listScreener() })
  try {
    await node.node.monitor.refresh()
    const account = await world.orderedAccount(node, 20n * RUNE)
    // Two own leaves at one nonce and one slots_used for the same own value.
    const a = await world.askOwn(node, account, 0, 20n * RUNE)
    const b = await world.askOwn(node, account, 1, 20n * RUNE)
    assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]))
    // A goes with the order's claw-back: own, at once; the nonce stays, slots_used goes from 0 to 1.
    const first = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, a.body.attestation)] })
    assert.equal(first.body.status, 'submitted', JSON.stringify(first.body))
    assert.deepEqual([proxy.state.accounts.get(account.address)!.nonce, proxy.state.accounts.get(account.address)!.slots_used], [1, 1])
    // A stranger's 20 RUNE arrive: none of it is the account's own.
    proxy.fund(account.address, 'rune', 20n * RUNE)
    world.own.set(account.address, 'rune', 0n)
    assert.equal((await world.askOwn(node, account, 2, 20n * RUNE)).status, 403)
    const [returns, pending, balance] = [proxy.state.events.filter(item => item.action === 'hops_return').length, proxy.state.pending.length, proxy.balance(account.address, 'rune')]
    // B, at nonce 1 but slots_used 0: the relay refuses it by the order and with a signed return (before: submitted, class own).
    for (const message of [account.orderReturnMessage(1, 1, [{ k: 1, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, b.body.attestation),
      account.returnMessage(1, [{ k: 1, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, b.body.attestation)]) {
      const refused = await post(node.base, '/relay', { msgs: [message] })
      assert.deepEqual([refused.status, refused.body.code], [409, 'INVALID_ATTESTATION'], JSON.stringify(refused.body))
      // The proxy itself refuses it (verify_any over the own leaf at slots_used 1 and the screened leaf).
      assert.throws(() => proxy.execute(node.relayer, [message]), /InvalidAttestation/)
    }
    assert.deepEqual([proxy.state.events.filter(item => item.action === 'hops_return').length, proxy.state.pending.length, proxy.balance(account.address, 'rune')],
      [returns, pending, balance], 'nothing went in')
    // The stranger's coins go by the order with a screened leaf: they wait the return window, counted.
    const screenedLeaf = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 1,
      slots: [{ k: 1, inner: account.slot(1).inner, denom: 'rune', amount: (20n * RUNE).toString() }] })
    assert.equal(screenedLeaf.status, 200, JSON.stringify(screenedLeaf.body))
    const second = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 1, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, screenedLeaf.body.attestation)] })
    assert.equal(second.body.status, 'submitted', JSON.stringify(second.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().pending], ['screened', false, true])
    const queued = ((await proxy.query(proxy.deployment.proxy, { pending_deposits: {} })) as { pending: Array<{ release_height: number }> }).pending
    assert.equal(queued[queued.length - 1].release_height - proxy.height, WAIT)
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await node.close()
  }
})

test('E-108: the grant binds slots_used as read with the nonce; a return that lands while the node reads makes it refuse (409 BAD_NONCE, slots_used_moved), never a dead leaf', async () => {
  const proxy = startMock({ ...windows, e108: true, proxyCode: RELEASE_C })
  const world = setup(proxy, 75)
  let during: (() => void) | undefined
  const source: OwnFundsSource = { ...world.own.source, read: async account => { during?.(); during = undefined; return world.own.source.read(account) } }
  const node = await startTestNode(proxy, { seed: 75, ownFunds: source, accounting: world.screened.accounting, screener: listScreener() })
  try {
    await node.node.monitor.refresh()
    const account = await world.orderedAccount(node, 40n * RUNE, 3)
    // The order's return of other coins lands while the node reads (no leaf: it waits the window; the nonce stays, slots_used rises).
    proxy.fund(account.address, 'btc-btc', 5_000n)
    during = () => proxy.execute(node.relayer, [account.orderReturnMessage(1, 1, [{ k: 5, denom: 'rune', amount: 40n * RUNE }], proxy.height + 100)])
    const moved = await world.askOwn(node, account, 0, 40n * RUNE)
    assert.deepEqual([moved.status, moved.body.code, moved.body.kind, moved.body.nonce], [409, 'BAD_NONCE', 'slots_used_moved', 1], JSON.stringify(moved.body))
    assert.equal(proxy.state.accounts.get(account.address)!.slots_used, 1)
    // Asked again, at the new count: granted, and taken.
    proxy.fund(account.address, 'rune', 10n * RUNE)
    world.own.set(account.address, 'rune', 10n * RUNE)
    const again = await world.askOwn(node, account, 0, 10n * RUNE)
    assert.equal(again.status, 200, JSON.stringify(again.body))
    const sent = await post(node.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, again.body.attestation)] })
    assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().pending], ['own', true, false])
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await node.close()
  }
})

test('E-108: one node switches from release B to release C when the proxy migrates, with no restart; a node of either release takes the other node\'s correct leaf', async () => {
  const proxy = startMock(windows)
  const world = setup(proxy, 77)
  const node = await startTestNode(proxy, { seed: 77, ownFunds: world.own.source, accounting: world.screened.accounting, screener: listScreener() })
  const relay = await startTestNode(proxy, { seed: 78, screener: listScreener() })
  try {
    await Promise.all([node.node.monitor.refresh(), relay.node.monitor.refresh()])
    // Release B: the refusals of REVIEW1-node hold.
    const account = await world.orderedAccount(node, 20n * RUNE)
    const before = await world.askOwn(node, account, 0, 20n * RUNE)
    assert.deepEqual([before.status, before.body.kind], [403, 'standing_order'], JSON.stringify(before.body))
    // The proxy migrates to release C (another code: the node reads the leaf the proxy checks again at its next reading).
    proxy.setE108(true)
    proxy.setProxyCode(RELEASE_C)
    await Promise.all([node.node.monitor.refresh(), relay.node.monitor.refresh()])
    const after = await world.askOwn(node, account, 0, 20n * RUNE)
    assert.equal(after.status, 200, JSON.stringify(after.body))
    // Another node relays it on the order's return (judge 1 (b): before, 409 INVALID_ATTESTATION from every node of this build).
    const run = await post(relay.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, after.body.attestation)] })
    assert.equal(run.body.status, 'submitted', JSON.stringify(run.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().class, world.lastReturn().pending], ['own', true, 'own', false])
    // And back (a rollback to release B's code): release B's leaf and its refusals again.
    proxy.setE108(false)
    proxy.setProxyCode({ codeId: 203, checksum: '55e0f604ab44de34054cde013d89fe30744c0fae61c9ff667e68e96614be9e97' })
    await Promise.all([node.node.monitor.refresh(), relay.node.monitor.refresh()])
    proxy.fund(account.address, 'rune', 20n * RUNE)
    world.own.set(account.address, 'rune', 20n * RUNE)
    assert.equal((await world.askOwn(node, account, 1, 20n * RUNE)).body.kind, 'standing_order')
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await Promise.all([node.close(), relay.close()])
  }
})

test('E-108: a proxy whose own-funds leaf digest differs from the node\'s gets no own-funds leaf and no relay of one (503, leaf_encoding_differs)', async () => {
  const proxy = startMock({ ...windows, e108: true, proxyCode: RELEASE_C })
  const world = setup(proxy, 79)
  const node = await startTestNode(proxy, { seed: 79, ownFunds: world.own.source, accounting: world.screened.accounting, screener: listScreener() })
  try {
    await node.node.monitor.refresh()
    const account = await world.orderedAccount(node, 20n * RUNE)
    const leaf = await world.askOwn(node, account, 0, 20n * RUNE)
    assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
    // Another build at the address whose digest of the node's sample differs.
    proxy.setTamperOwnLeafDigests(true)
    proxy.setProxyCode({ codeId: 206, checksum: 'ab'.repeat(32) })
    await node.node.monitor.refresh()
    const refused = await world.askOwn(node, account, 1, 20n * RUNE)
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [503, 'OWN_FUNDS_UNAVAILABLE', 'leaf_encoding_differs'], JSON.stringify(refused.body))
    const relayed = await post(node.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
    assert.deepEqual([relayed.status, relayed.body.code, relayed.body.kind], [503, 'RELAY_UNAVAILABLE', 'leaf_encoding_differs'], JSON.stringify(relayed.body))
    assert.equal(proxy.state.events.filter(item => item.action === 'hops_return').length, 0, 'nothing sent')
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await node.close()
  }
})
