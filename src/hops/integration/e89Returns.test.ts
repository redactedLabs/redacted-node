import assert = require('node:assert/strict')
import test = require('node:test')

import { toBase64 } from '../primitives/bytes'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, listScreener, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-89 at the owner's numbers (VERIFY-node, medium): the three active nodes vote both entry waits to 7,200 blocks (about 12 h).
// Own money after the owner's own action lands at once, class `own` (I5); a screened return of third-party money waits the nodes' return
// wait with the node on its entry, and a reject vote during that wait refunds it to the account; a return kit (the private swap's pay-in)
// is run under the same wait, its entry screened and waiting 7,200 blocks; an unattested return waits the longer of both.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 1_200, returnDelay: 0, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 71), d: Buffer.alloc(32, 72), home: address(470), rescue: address(471) })
const own = ownFundsTable(proxy)
const screened = screenedTable(proxy)
const flagged = new Set<string>()
const limits = { returnKitsPerClientPerMinute: 10_000, returnKitsPerClientPerDay: 1_000, returnKitsPerNetworkPerDay: 1_000 }
let nodes: TestNode[] = []
let main: TestNode

test.before(async () => {
  main = await startTestNode(proxy, { seed: 71, ownFunds: own.source, accounting: screened.accounting, screener: listScreener(flagged),
    returnKits: { settleBlocks: 2, staggerBlocks: 0 }, limits })
  nodes = [main, await startTestNode(proxy, { seed: 72, accounting: screened.accounting }), await startTestNode(proxy, { seed: 73, accounting: screened.accounting })]
  // The three vote both waits to 7,200 (two thirds of at least three active nodes).
  let nonce = 500
  for (const key of ['deposit_delay', 'return_delay']) {
    nonce++
    for (const node of nodes) {
      proxy.execute(node.operator, [{ node: { mimir_vote: { key, value: WAIT, op: { nonce, expiry_height: proxy.height + 600, signature: toBase64(new Uint8Array(16_224)) } } } }])
    }
  }
})
test.after(async () => { await Promise.all(nodes.map(node => node.close())) })
test.beforeEach(async () => { await Promise.all(nodes.map(node => node.node.monitor.refresh())) })

let accounts = 0
const newAccount = (foreign: bigint) => {
  const account = createTestAccount(proxy.deployment, owner, accounts++, CHECKSUM)
  proxy.execute(main.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  if (foreign > 0n) proxy.fund(account.address, 'rune', foreign)
  return account
}
const lastEvent = () => proxy.state.events.filter(item => item.action === 'hops_return').pop()!
const pendingEntry = async (id: number) => {
  for (let after: number | undefined; ;) {
    const page = (await proxy.chain.pendingDeposits(after, 30))!
    const found = page.find(item => item.id === id)
    if (found || page.length < 30) return found
    after = page[page.length - 1].id
  }
}

test('the nodes\' waits are in force: 7,200 for deposits, returns and unattested returns, the DAO\'s windows as set', async () => {
  const { body } = await get(main.base, '/node')
  assert.deepEqual([body.windows.deposit, body.windows.return, body.windows.node_deposit, body.windows.node_return], [1_200, 0, WAIT, WAIT])
  assert.deepEqual([body.windows.effective_deposit, body.windows.effective_return, body.windows.effective_unattested], [WAIT, WAIT, WAIT])
})

test('own money at R = D = 7,200: the own-funds return lands in the same transaction, class own, never pending', async () => {
  const account = newAccount(0n)
  proxy.fund(account.address, 'rune', 40n * RUNE)
  own.set(account.address, 'rune', 40n * RUNE)
  const leaf = await post(main.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [{ k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (40n * RUNE).toString() }] })
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
  const [notesBefore, pendingBefore] = [proxy.state.notes.length, proxy.state.pending.length]
  const sent = await post(main.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 40n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  assert.deepEqual([proxy.state.notes.length, proxy.state.pending.length], [notesBefore + 1, pendingBefore])
  const event = lastEvent()
  assert.deepEqual([event.own_funds, event.class, event.leaf, event.pending], [true, 'own', 'own', false])
})

test('K-N1: while a USDC swap of the account runs, a btc return is granted own and lands at once; a USDC return is 503 swap_in_progress (Retry-After 30), not on the record; after the swap it is granted', async () => {
  const account = newAccount(0n)
  proxy.fund(account.address, 'btc-btc', 3_001n)
  proxy.fund(account.address, 'eth-usdc', 50_000n)
  own.set(account.address, 'btc-btc', 3_001n)
  own.set(account.address, 'eth-usdc', 50_000n)
  own.swapping(account.address, ['eth-usdc'])
  try {
    const btc = await post(main.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [{ k: 0, inner: account.slot(0).inner, denom: 'btc-btc', amount: '3000' }] })
    assert.equal(btc.status, 200, JSON.stringify(btc.body))
    const notesBefore = proxy.state.notes.length
    const sent = await post(main.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'btc-btc', amount: 3_000n }], proxy.height + 100, btc.body.attestation)] })
    assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
    assert.equal(proxy.state.notes.length, notesBefore + 1)
    assert.deepEqual([lastEvent().own_funds, lastEvent().class, lastEvent().pending], [true, 'own', false])
    const recordedBefore = main.decisions.filter(decision => decision.address === account.address && decision.ownFunds).length
    const usdcSlot = { k: 1, inner: account.slot(1).inner, denom: 'eth-usdc', amount: '50000' }
    const usdc = await post(main.base, '/attest/return', { account: account.address, account_nonce: 1, slots: [usdcSlot] })
    assert.deepEqual([usdc.status, usdc.body.code, usdc.body.kind, usdc.headers.get('retry-after')], [503, 'OWN_FUNDS_UNAVAILABLE', 'swap_in_progress', '30'])
    assert.equal(main.decisions.filter(decision => decision.address === account.address && decision.ownFunds).length, recordedBefore, 'nothing recorded')
    // A request with both coins is held as a whole (one of them may yet be taken).
    const both = await post(main.base, '/attest/return', { account: account.address, account_nonce: 1, slots: [usdcSlot, { k: 2, inner: account.slot(2).inner, denom: 'btc-btc', amount: '1' }] })
    assert.deepEqual([both.status, both.body.kind], [503, 'swap_in_progress'])
    own.swapping(account.address, [])
    const after = await post(main.base, '/attest/return', { account: account.address, account_nonce: 1, slots: [usdcSlot] })
    assert.equal(after.status, 200, JSON.stringify(after.body))
  } finally { own.swapping(account.address, []) }
})

test('a screened return waits the nodes\' 7,200 with the node on its entry; flagged during the wait, the reject vote refunds it to the account', async () => {
  const account = newAccount(30n * RUNE)
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }
  const leaf = await post(main.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
  const notesBefore = proxy.state.notes.length
  const sent = await post(main.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  assert.equal(proxy.state.notes.length, notesBefore, 'pending, not in the tree')
  const entry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([entry.kind, entry.class, entry.node], ['return', 'screened', main.operator])
  assert.deepEqual([lastEvent().class, lastEvent().pending], ['screened', true])
  const read = (await pendingEntry(entry.id))!
  assert.deepEqual([read.release_height, read.status, read.node], [entry.deposit_height + WAIT, 'waiting', main.operator])
  // Not due within the DAO's own window either: the nodes' wait is the one in force.
  proxy.advance(1_300)
  assert.equal(await main.node.admissionCrank!.tick(), 'waiting')
  assert.ok(proxy.state.pending.includes(entry))
  // The source is flagged while it waits: the node's reject voter screens the entry again and votes; the mock refunds on one vote.
  const balance = proxy.balance(account.address, 'rune')
  flagged.add(account.address)
  try {
    await main.node.rejectVoter!.tick()
  } finally { flagged.delete(account.address) }
  assert.ok(!proxy.state.pending.includes(entry), 'rejected')
  assert.equal(proxy.balance(account.address, 'rune'), balance + 10n * RUNE, 'refunded to the account')
  assert.ok(main.decisions.some(decision => decision.vote && decision.address === account.address && decision.result === 'flagged'))
})

test('a return kit under the nodes\' 7,200: the watcher returns the pay-in with its screened leaf, and the entry waits 7,200 blocks', async () => {
  const account = newAccount(0n)
  const expiry = proxy.height + 10_000
  proxy.state.standingOrders.set(`${account.address}#1`, { minAmounts: new Map([['rune', 5n * RUNE]]), maxReturns: 3, expiry, uses: 0 })
  const kit = { v: 1, account: account.address, order_id: 1, denom: 'rune', slots: [account.slot(0)], split: [], order_expiry_height: expiry }
  const taken = await post(main.base, '/return-kit', kit)
  assert.deepEqual([taken.status, taken.body], [202, { accepted: true, until: expiry }])
  proxy.fund(account.address, 'rune', 20n * RUNE)
  let returned = 0
  for (let step = 0; step < 6 && returned === 0; step++) {
    proxy.advance(1)
    await main.node.monitor.refresh()
    returned = (await main.node.returnKits!.tick()).returned
  }
  assert.equal(returned, 1)
  const event = lastEvent()
  assert.deepEqual([event.account, event.own_funds, event.leaf, event.class, event.pending], [account.address, false, 'screened', 'screened', true])
  const entry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([entry.kind, entry.class, entry.node], ['return', 'screened', main.operator])
  assert.equal((await pendingEntry(entry.id))!.release_height, entry.deposit_height + WAIT)
  assert.equal(proxy.balance(account.address, 'rune'), 0n)
  // Due after the wait: the crank admits it.
  proxy.advance(WAIT)
  await main.node.monitor.refresh()
  assert.equal(await main.node.admissionCrank!.tick(), 'admitted')
  assert.ok(!proxy.state.pending.includes(entry))
})

test('an unattested third-party return waits the longer of both (7,200)', async () => {
  const account = newAccount(30n * RUNE)
  const sent = await post(main.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  const entry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([entry.kind, entry.class, entry.node], ['return', 'unattested', null])
  assert.equal((await pendingEntry(entry.id))!.release_height, entry.deposit_height + WAIT)
})
