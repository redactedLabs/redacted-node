import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, listScreener, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'
import { MockProxy } from '../testing/mockProxy'
import { RELEASE_C_PROXY } from '../testing/releaseC'

// G7 review 3 of the contract, errata E-116: release C's screened-return leaf binds the account's `slots_used` after the nonce, as the own-funds
// leaf does since E-108. A return by standing order leaves the nonce alone (E-67) and raises that count, so a screened leaf granted before it no
// longer verifies, and coins that reached the account after the node's screening never enter under the node's leaf. The node signs the leaf
// with the count it read with the nonce, refuses to sign when the count moved while it read, and checks the same form at relay, where its probe
// of the proxy (the E-108 probe: release C binds the count in both leaves) says so; against release B it signs and checks release B's leaf. A
// node that signed release B's leaf against release C would get `InvalidAttestation` for every screened return. The windows are 12 h
// (R = D = 7,200): third-party money visibly waits R with a screened leaf, and every entry here is counted, none is own.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const RELEASE_C = { codeId: 205, checksum: RELEASE_C_PROXY }
const RELEASE_B = { codeId: 203, checksum: '55e0f604ab44de34054cde013d89fe30744c0fae61c9ff667e68e96614be9e97' }
const windows = { instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: WAIT, returnDelay: WAIT, minDeposit: 1_000n, depositsWait: true }

type Account = ReturnType<typeof createTestAccount>
const setup = (proxy: MockProxy, seed: number) => {
  const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, seed), d: Buffer.alloc(32, seed + 1), home: address(400 + seed), rescue: address(500 + seed) })
  const own = ownFundsTable(proxy)
  const screened = screenedTable(proxy)
  let accounts = 0
  /** A new account with the owner's standing order of RUNE (nonce 0 -> 1), through `node`, holding `balance` RUNE of a stranger (none own). */
  const orderedAccount = async (node: TestNode, balance: bigint, maxReturns = 3) => {
    const account = createTestAccount(proxy.deployment, owner, accounts++, CHECKSUM)
    proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
    const set = await post(node.base, '/relay', { msgs: [account.standingOrderMessage(0, { orderId: 1, minAmounts: [{ denom: 'rune', amount: 5n * RUNE }], maxReturns,
      orderExpiry: proxy.height + 10_000 }, proxy.height + 100)] })
    assert.equal(set.body.status, 'submitted', JSON.stringify(set.body))
    proxy.fund(account.address, 'rune', balance)
    own.set(account.address, 'rune', 0n)
    return account
  }
  const askScreened = (node: TestNode, account: Account, k: number, amount: bigint) => post(node.base, '/attest/screened-return', { account: account.address,
    account_nonce: proxy.state.accounts.get(account.address)!.nonce, slots: [{ k, inner: account.slot(k).inner, denom: 'rune', amount: amount.toString() }] })
  const lastReturn = () => proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  /** The release height of the newest pending entry, as blocks from now. */
  const lastWait = async () => {
    const queued = ((await proxy.query(proxy.deployment.proxy, { pending_deposits: {} })) as { pending: Array<{ release_height: number }> }).pending
    return queued[queued.length - 1].release_height - proxy.height
  }
  return { own, screened, orderedAccount, askScreened, lastReturn, lastWait }
}

test('E-116 at R = D = 7,200 on release C: the node\'s screened leaf binds the count and is taken, class screened, waiting R; one granted before an order\'s return dies with it, at the relay and on chain', async () => {
  const proxy = startMock({ ...windows, e108: true, proxyCode: RELEASE_C })
  const world = setup(proxy, 81)
  const node = await startTestNode(proxy, { seed: 81, ownFunds: world.own.source, accounting: world.screened.accounting, screener: listScreener() })
  try {
    await node.node.monitor.refresh()
    // A stranger's 20 RUNE on an account with a live order: the screened leaf at nonce 1 and slots_used 0 goes with the order's return.
    const fresh = await world.orderedAccount(node, 20n * RUNE)
    const leaf = await world.askScreened(node, fresh, 0, 20n * RUNE)
    assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
    const taken = await post(node.base, '/relay', { msgs: [fresh.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
    assert.equal(taken.body.status, 'submitted', JSON.stringify(taken.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().pending], ['screened', false, true])
    assert.equal(await world.lastWait(), WAIT, 'third-party money waits R')
    // Judge 1's case: a screened leaf at slots_used 0, then the order's return of other coins (no leaf: it waits; the nonce stays, slots_used 0 -> 1).
    const account = await world.orderedAccount(node, 20n * RUNE)
    const early = await world.askScreened(node, account, 0, 20n * RUNE)
    assert.equal(early.status, 200, JSON.stringify(early.body))
    const order = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 5, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100)] })
    assert.equal(order.body.status, 'submitted', JSON.stringify(order.body))
    assert.deepEqual([proxy.state.accounts.get(account.address)!.nonce, proxy.state.accounts.get(account.address)!.slots_used], [1, 1])
    // Another stranger's 20 RUNE arrive after the node's screening. The early leaf would take them: the relay refuses it by the order and with a
    // signed return, and so does the proxy (verify_any over both leaves at slots_used 1).
    proxy.fund(account.address, 'rune', 20n * RUNE)
    const [returns, pending, balance] = [proxy.state.events.filter(item => item.action === 'hops_return').length, proxy.state.pending.length, proxy.balance(account.address, 'rune')]
    for (const message of [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, early.body.attestation),
      account.returnMessage(1, [{ k: 0, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, early.body.attestation)]) {
      const refused = await post(node.base, '/relay', { msgs: [message] })
      assert.deepEqual([refused.status, refused.body.code], [409, 'INVALID_ATTESTATION'], JSON.stringify(refused.body))
      assert.throws(() => proxy.execute(node.relayer, [message]), /InvalidAttestation/)
    }
    assert.deepEqual([proxy.state.events.filter(item => item.action === 'hops_return').length, proxy.state.pending.length, proxy.balance(account.address, 'rune')],
      [returns, pending, balance], 'nothing went in')
    // Screened again at the new count: granted, taken, and it waits R.
    const again = await world.askScreened(node, account, 1, 20n * RUNE)
    assert.equal(again.status, 200, JSON.stringify(again.body))
    const second = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 1, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, again.body.attestation)] })
    assert.equal(second.body.status, 'submitted', JSON.stringify(second.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().pending], ['screened', false, true])
    assert.equal(await world.lastWait(), WAIT)
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await node.close()
  }
})

test('E-116: the grant binds slots_used as read with the nonce; an order\'s return that lands while the node reads the sources makes it refuse (409 BAD_NONCE, slots_used_moved), never a dead leaf', async () => {
  const proxy = startMock({ ...windows, e108: true, proxyCode: RELEASE_C })
  const world = setup(proxy, 83)
  let during: (() => void) | undefined
  const accounting: Pick<ShieldAccounting, 'account'> = { account: async account => { during?.(); during = undefined; return world.screened.accounting.account(account) } }
  const node = await startTestNode(proxy, { seed: 83, ownFunds: world.own.source, accounting, screener: listScreener() })
  try {
    await node.node.monitor.refresh()
    const account = await world.orderedAccount(node, 40n * RUNE)
    // While the node reads the account's sources the order returns its 40 RUNE (no leaf, it waits) and a stranger sends 40 RUNE more: the
    // reading covers coins the node never saw at the count it read first.
    during = () => {
      proxy.execute(node.relayer, [account.orderReturnMessage(1, 1, [{ k: 5, denom: 'rune', amount: 40n * RUNE }], proxy.height + 100)])
      proxy.fund(account.address, 'rune', 40n * RUNE)
    }
    const moved = await world.askScreened(node, account, 0, 40n * RUNE)
    assert.deepEqual([moved.status, moved.body.code, moved.body.kind, moved.body.nonce], [409, 'BAD_NONCE', 'slots_used_moved', 1], JSON.stringify(moved.body))
    assert.equal(proxy.state.accounts.get(account.address)!.slots_used, 1)
    // Asked again, at the new count: granted, and taken.
    const again = await world.askScreened(node, account, 0, 40n * RUNE)
    assert.equal(again.status, 200, JSON.stringify(again.body))
    const sent = await post(node.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 40n * RUNE }], proxy.height + 100, again.body.attestation)] })
    assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
    assert.deepEqual([world.lastReturn().leaf, world.lastReturn().pending], ['screened', true])
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await node.close()
  }
})

test('E-116: one node switches its screened leaf from release B to release C when the proxy migrates, with no restart; another node takes it at relay; and back', async () => {
  const proxy = startMock(windows)
  const world = setup(proxy, 85)
  const node = await startTestNode(proxy, { seed: 85, ownFunds: world.own.source, accounting: world.screened.accounting, screener: listScreener() })
  const relay = await startTestNode(proxy, { seed: 86, screener: listScreener() })
  try {
    await Promise.all([node.node.monitor.refresh(), relay.node.monitor.refresh()])
    const send = async (account: Account, k: number, through: TestNode) => {
      const leaf = await world.askScreened(node, account, k, 20n * RUNE)
      assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
      const run = await post(through.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k, denom: 'rune', amount: 20n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
      assert.equal(run.body.status, 'submitted', JSON.stringify(run.body))
      assert.deepEqual([world.lastReturn().leaf, world.lastReturn().pending], ['screened', true])
    }
    // Release B as stored: release B's leaf (no count), taken by release B's proxy.
    const account = await world.orderedAccount(node, 20n * RUNE)
    await send(account, 0, relay)
    // The proxy migrates to release C (another code: the node reads the leaf the proxy checks again at its next reading).
    proxy.setE108(true)
    proxy.setProxyCode(RELEASE_C)
    await Promise.all([node.node.monitor.refresh(), relay.node.monitor.refresh()])
    proxy.fund(account.address, 'rune', 20n * RUNE)
    await send(account, 1, relay)
    // And back (a rollback to release B's code): release B's leaf again.
    proxy.setE108(false)
    proxy.setProxyCode(RELEASE_B)
    await Promise.all([node.node.monitor.refresh(), relay.node.monitor.refresh()])
    proxy.fund(account.address, 'rune', 20n * RUNE)
    await send(account, 2, node)
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await Promise.all([node.close(), relay.close()])
  }
})

test('E-116 on release C: a return kit\'s screened leaf binds the count, so the node returns a kit\'s coins under the order, and again after the order\'s first return raised it', async () => {
  const proxy = startMock({ ...windows, e108: true, proxyCode: RELEASE_C })
  const world = setup(proxy, 87)
  const dir = mkdtempSync(join(tmpdir(), 'hops-e116-kits-'))
  const node = await startTestNode(proxy, { seed: 87, accounting: world.screened.accounting, screener: listScreener(),
    returnKits: { dir, settleBlocks: 2, staggerBlocks: 0, maxAttempts: 2 },
    limits: { returnKitsPerClientPerMinute: 10_000, returnKitsPerClientPerDay: 1_000, returnKitsPerNetworkPerDay: 1_000 } })
  try {
    await node.node.monitor.refresh()
    const account = await world.orderedAccount(node, 0n)
    const order = proxy.state.standingOrders.get(`${account.address}#1`)!
    const kit = (slots: number[]) => ({ v: 1, account: account.address, order_id: 1, denom: 'rune', slots: slots.map(k => account.slot(k)), split: [], order_expiry_height: order.expiry })
    const runKit = async (slots: number[], amount: bigint) => {
      const taken = await post(node.base, '/return-kit', kit(slots))
      assert.equal(taken.status, 202, JSON.stringify(taken.body))
      proxy.fund(account.address, 'rune', amount)
      let returned = 0
      for (let block = 0; block < 6 && returned === 0; block++) {
        proxy.advance(1)
        await node.node.monitor.refresh()
        returned = (await node.node.returnKits!.tick()).returned
      }
      assert.equal(returned, 1, 'the kit\'s coins went back')
      assert.deepEqual([world.lastReturn().leaf, world.lastReturn().own_funds, world.lastReturn().pending], ['screened', false, true])
      assert.equal(await world.lastWait(), WAIT)
    }
    await runKit([0], 12n * RUNE)
    assert.deepEqual([proxy.state.accounts.get(account.address)!.nonce, proxy.state.accounts.get(account.address)!.slots_used, order.uses], [1, 1, 1])
    // The second kit's leaf is signed at slots_used 1, the count the first return left.
    await runKit([1], 9n * RUNE)
    assert.deepEqual([proxy.state.accounts.get(account.address)!.slots_used, order.uses, proxy.balance(account.address, 'rune')], [2, 2, 0n])
    assert.deepEqual(proxy.schemaViolations, [])
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
