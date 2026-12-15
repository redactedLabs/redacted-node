import assert = require('node:assert/strict')
import test = require('node:test')

import { fromHex32, toBase64, toHex } from '../primitives/bytes'
import { ownFundsLeaf, parseNodeAttestation } from '../protocol/attestation'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, listScreener, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-90 (release C, owner decision X1), the node's side, at the owner's numbers: the three active nodes vote both entry waits to
// 7,200 blocks (R = D = 7,200, about 12 h). A return of the account's own money sent without the own-funds leaf waits in the admission
// queue as third-party money; the node's replay finds the entry's coin was own, signs the own-return admission leaf over that one entry,
// and `admit_own_return` puts the note in at once, class own, the liability up by the amount, the entry gone, long before its 7,200 blocks.
// Third-party money stays queued; a deposit entry is never admitted so; a proxy without the message (release B, or a build without E-90)
// is never sent one.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 1_200, returnDelay: 0, minDeposit: 1_000n, depositsWait: true,
  admitOwnReturn: true, queuedDenomsQuery: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 81), d: Buffer.alloc(32, 82), home: address(570), rescue: address(571) })
const own = ownFundsTable(proxy)
const screened = screenedTable(proxy)
const depositor = address(580)
let nodes: TestNode[] = []
/** Sends `admit_own_return` itself (the admitter). */
let main: TestNode
/** Signs the leaf on request only (its admitter off): the client carries the message. */
let offering: TestNode

test.before(async () => {
  proxy.fund(depositor, 'rune', 1_000n * RUNE)
  main = await startTestNode(proxy, { seed: 81, ownFunds: own.source, screener: listScreener(), accounting: screened.accounting })
  offering = await startTestNode(proxy, { seed: 82, ownFunds: own.source, screener: listScreener(), ownReturnAdmit: false })
  nodes = [main, offering, await startTestNode(proxy, { seed: 83 })]
  let nonce = 800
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
const newAccount = (balance: bigint) => {
  const account = createTestAccount(proxy.deployment, owner, accounts++, CHECKSUM)
  proxy.execute(main.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', balance)
  return account
}
/** An unattested return of `amount` through the relay: one pending entry, waiting 7,200 blocks. */
const queuedReturn = async (account: ReturnType<typeof newAccount>, nonce: number, k: number, amount: bigint) => {
  const sent = await post(main.base, '/relay', { msgs: [account.returnMessage(nonce, [{ k, denom: 'rune', amount }], proxy.height + 100)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  const entry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([entry.kind, entry.class, entry.source, entry.coin.amount], ['return', 'unattested', account.address, amount.toString()])
  const listed = (await proxy.chain.pendingEntries(entry.id - 1, 1))[0]
  assert.equal(listed.release, entry.deposit_height + WAIT, 'it waits 7,200 blocks')
  return entry
}
const admitEvents = () => proxy.state.events.filter(item => item.action === 'admit_own_return')

test('the waits are 7,200 for deposits, returns and unattested returns; the node lists own_return_admit once it read that the proxy takes it', async () => {
  for (const node of nodes) await node.node.tickAll()
  const { body } = await get(main.base, '/node')
  assert.deepEqual([body.windows.effective_deposit, body.windows.effective_return, body.windows.effective_unattested], [WAIT, WAIT, WAIT])
  assert.ok(body.features.includes('own_return_admit'), JSON.stringify(body.features))
  assert.equal((await get(nodes[2].base, '/node')).body.features.includes('own_return_admit'), false, 'a node without an own-funds source')
})

test('X1 at R = D = 7,200: own money queued unattested is admitted by the node at once, class own, the liability up by the amount, the entry gone', async () => {
  const account = newAccount(40n * RUNE)
  own.set(account.address, 'rune', 40n * RUNE)
  const entry = await queuedReturn(account, 0, 0, 25n * RUNE)
  const [notes, pending, liability, height] = [proxy.state.notes.length, proxy.state.pending.length, proxy.state.liability, proxy.height]
  await main.node.tickAll()
  const [event] = admitEvents().filter(item => item.pending_id === entry.id)
  assert.ok(event, 'admit_own_return was sent')
  assert.deepEqual([event.class, event.own_funds, event.account, event.node], ['own', true, account.address, main.operator])
  assert.deepEqual([proxy.state.notes.length, proxy.state.pending.length, proxy.state.liability], [notes + 1, pending - 1, liability + 25n * RUNE])
  assert.equal(proxy.state.notes[proxy.state.notes.length - 1].cm, entry.cm, 'the entry\'s own note')
  assert.ok(proxy.height - height < 10, 'long before its 7,200 blocks')
  assert.equal(proxy.state.events.some(item => item.action === 'hops_admit' && item.height >= height), false, 'not by the admission crank')
  // Evidence first: the grant is on the record, under its own purpose.
  assert.ok(main.decisions.some(decision => decision.address === account.address && decision.purposes.includes('own_return_admit') && decision.ownFunds?.outcome === 'granted'))
  assert.equal(((await get(main.base, '/node')).body.jobs.own_return_admit as { admitted: number }).admitted >= 1, true)
  // The entry is no longer pending: a second admit is refused by the node and by the chain.
  const again = await post(offering.base, '/attest/own-return-admit', { id: entry.id })
  assert.deepEqual([again.status, again.body.code], [404, 'PENDING_NOT_FOUND'])
})

test('X1: third-party money stays queued (403 NOT_OWN_FUNDS, on the record), and so does a return whose replay misses the balance (transient 503, asked again soon)', async () => {
  const account = newAccount(30n * RUNE)
  own.set(account.address, 'rune', 10n * RUNE)
  const entry = await queuedReturn(account, 0, 0, 20n * RUNE)
  // 10 RUNE of it was own, 10 a stranger's: not own money as a whole.
  own.returnedOwn(account.address, entry.deposit_height, 'rune', 10n * RUNE)
  await main.node.tickAll()
  assert.ok(proxy.state.pending.some(item => item.id === entry.id), 'still queued')
  assert.equal(admitEvents().some(item => item.pending_id === entry.id), false)
  const refused = await post(offering.base, '/attest/own-return-admit', { id: entry.id })
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [403, 'NOT_OWN_FUNDS', 'not_own_funds'])
  assert.ok(offering.decisions.some(decision => decision.address === account.address && decision.purposes.includes('own_return_admit') && decision.ownFunds?.outcome === 'refused'))
  // A replay that does not reach the chain's balance trusts nothing, but it is a fault of the reading, not a verdict on the money
  // (VERIFY2 L2): 503, nothing on the record, so the admitter asks again after 100 blocks, not after 3,600.
  const other = newAccount(30n * RUNE)
  const second = await queuedReturn(other, 0, 0, 5n * RUNE)
  own.inconsistent(other.address)
  const decisions = offering.decisions.length
  const faulty = await post(offering.base, '/attest/own-return-admit', { id: second.id })
  assert.deepEqual([faulty.status, faulty.body.code, faulty.body.kind], [503, 'OWN_FUNDS_UNAVAILABLE', 'reading_inconsistent'], JSON.stringify(faulty.body))
  assert.equal(offering.decisions.length, decisions, 'nothing on the record')
  assert.ok(proxy.state.pending.some(item => item.id === second.id))
})

test('X1 (VERIFY2 L2): a return queued with a screened leaf (class screened, waiting the return window) whose coin was own is admitted at once too, class own', async () => {
  const account = newAccount(40n * RUNE)
  own.set(account.address, 'rune', 40n * RUNE)
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (15n * RUNE).toString() }
  const leaf = await post(main.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
  const sent = await post(main.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 15n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  const entry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([entry.kind, entry.class, entry.source, entry.node], ['return', 'screened', account.address, main.operator])
  const height = proxy.height
  await main.node.tickAll()
  const [event] = admitEvents().filter(item => item.pending_id === entry.id)
  assert.ok(event, 'admit_own_return was sent')
  assert.deepEqual([event.class, event.own_funds, event.account], ['own', true, account.address])
  assert.equal(proxy.state.pending.some(item => item.id === entry.id), false)
  assert.ok(proxy.height - height < 10, 'long before its 7,200 blocks')
})

test('X1 (VERIFY2 L2): the admitter asks again after 100 blocks for a reading that did not end where the chain is, and after 3,600 for money not own', async () => {
  const faulty = newAccount(30n * RUNE)
  own.set(faulty.address, 'rune', 30n * RUNE)
  own.inconsistent(faulty.address)
  const first = await queuedReturn(faulty, 0, 0, 6n * RUNE)
  const stranger = newAccount(30n * RUNE)
  const second = await queuedReturn(stranger, 0, 0, 6n * RUNE)
  own.returnedOwn(stranger.address, second.deposit_height, 'rune', 0n)
  await main.node.tickAll()
  assert.equal(admitEvents().some(item => item.pending_id === first.id || item.pending_id === second.id), false)
  // The reading is consistent again: within 100 blocks the entry is asked again and admitted; the stranger's money is not asked again.
  own.consistent(faulty.address)
  proxy.advance(101)
  for (const node of nodes) await node.node.monitor.refresh()
  await main.node.tickAll()
  assert.ok(admitEvents().some(item => item.pending_id === first.id), 'admitted at the recheck')
  assert.equal(admitEvents().some(item => item.pending_id === second.id), false)
  assert.ok(proxy.state.pending.some(item => item.id === second.id), 'still queued')
})

test('X1: POST /attest/own-return-admit gives the leaf and the message; anyone carries it; a deposit, a bad request and another entry\'s leaf are refused', async () => {
  const account = newAccount(40n * RUNE)
  const entry = await queuedReturn(account, 0, 0, 12n * RUNE)
  const other = await queuedReturn(account, 1, 1, 3n * RUNE)
  const answer = await post(offering.base, '/attest/own-return-admit', { id: entry.id })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  assert.deepEqual(answer.body.message, { admit_own_return: { id: entry.id, attestation: answer.body.attestation } })
  // The node's leaf, valid as long as an own-funds leaf; the chain recomputes it from the entry (its account, id, inner and coin).
  const attestation = parseNodeAttestation(answer.body.attestation)!
  assert.equal(attestation.node, offering.operator)
  assert.ok(attestation.expiryHeight - proxy.height <= 300)
  // The same leaf over the other entry is refused by the chain (another entry's id and amount).
  assert.throws(() => proxy.execute(address(590), [{ admit_own_return: { id: other.id, attestation: answer.body.attestation } }]), /InvalidAttestation/)
  // Sent funds: nonpayable.
  proxy.fund(address(590), 'rune', 10n)
  assert.throws(() => proxy.execute(address(590), [answer.body.message], [{ denom: 'rune', amount: '1' }]), /NonPayable/)
  const [notes, liability] = [proxy.state.notes.length, proxy.state.liability]
  proxy.execute(address(590), [answer.body.message])
  assert.deepEqual([proxy.state.notes.length, proxy.state.liability], [notes + 1, liability + 12n * RUNE])
  assert.deepEqual([admitEvents().pop()!.node, proxy.state.pending.some(item => item.id === entry.id)], [offering.operator, false])
  // A deposit entry: never admitted as own money.
  const note = owner.deposit(90, 'rune', 5n * RUNE)
  const leafOfDeposit = await post(main.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
  assert.equal(leafOfDeposit.status, 200, JSON.stringify(leafOfDeposit.body))
  proxy.execute(depositor, [{ deposit: { inner: toHex(note.inner), attestation: leafOfDeposit.body.attestation } }], [{ denom: 'rune', amount: note.amount.toString() }])
  const deposit = proxy.state.pending[proxy.state.pending.length - 1]
  assert.equal(deposit.kind, 'deposit')
  assert.deepEqual([(await post(offering.base, '/attest/own-return-admit', { id: deposit.id })).body.code], ['NOT_PENDING_RETURN'])
  for (const bad of [{}, { id: -1 }, { id: '1' }, { id: 1, account: account.address }]) {
    assert.deepEqual([(await post(offering.base, '/attest/own-return-admit', bad)).status], [400], JSON.stringify(bad))
  }
  assert.deepEqual([(await post(offering.base, '/attest/own-return-admit', { id: 999_999 })).body.code], ['PENDING_NOT_FOUND'])
})

// REVIEW-node M1: before the fix each tick of the admitter read the queue from its oldest entry and stopped after 300 entries, so an own
// return behind 300 older entries (here deposits waiting their 7,200 blocks) was never read and waited the full wait. Now each tick reads
// what was queued since the last tick first, then the older entries where the last sweep stopped.
const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10))
  return check()
}

test('REVIEW-node M1 at R = D = 7,200: an own return behind 300 and then 1,300 older queued entries is admitted at the next tick, class own', async () => {
  for (const [older, catchUp] of [[300, 2], [1_000, 4]] as const) {
    proxy.queueDeposits(depositor, 'rune', 1_000n, older)
    // The node reads the new entries (at most 300 a tick) ...
    for (let tick = 0; tick < catchUp; tick++) await main.node.tickAll()
    const account = newAccount(40n * RUNE)
    own.set(account.address, 'rune', 40n * RUNE)
    const entry = await queuedReturn(account, 0, 0, 7n * RUNE)
    const behind = proxy.state.pending.filter(item => item.id < entry.id).length
    assert.ok(behind >= older, `${behind} entries older than the own return`)
    // ... and the own return queued after its last tick is read, asked and admitted at the next tick.
    const height = proxy.height
    await main.node.tickAll()
    const [event] = admitEvents().filter(item => item.pending_id === entry.id)
    assert.ok(event, `admitted behind ${behind} older entries`)
    assert.deepEqual([event.class, event.own_funds, event.account, event.node], ['own', true, account.address, main.operator])
    assert.equal(proxy.state.pending.some(item => item.id === entry.id), false)
    assert.ok(proxy.height - height < 10, 'long before its 7,200 blocks')
  }
})

test('REVIEW-node M1: a leaf a node with the admitter grants on request is sent by that node at once, with no tick; a node without the admitter does not list own_return_admit and still gives the leaf', async () => {
  proxy.queueDeposits(depositor, 'rune', 1_000n, 500)
  const account = newAccount(40n * RUNE)
  own.set(account.address, 'rune', 40n * RUNE)
  const entry = await queuedReturn(account, 0, 0, 9n * RUNE)
  const answer = await post(main.base, '/attest/own-return-admit', { id: entry.id })
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  // The client does not carry the message: the node sends it itself, behind 500 entries it has not read yet.
  assert.ok(await until(() => admitEvents().some(item => item.pending_id === entry.id)), 'sent by the node')
  const [event] = admitEvents().filter(item => item.pending_id === entry.id)
  assert.deepEqual([event.class, event.own_funds, event.account, event.node], ['own', true, account.address, main.operator])
  assert.equal(proxy.state.pending.some(item => item.id === entry.id), false)
  // The client's copy of the message, sent after, is refused by the chain (the entry is gone).
  assert.throws(() => proxy.execute(address(590), [answer.body.message]))
  // A node whose admitter is off: no feature, the leaf on request all the same.
  assert.equal((await get(offering.base, '/node')).body.features.includes('own_return_admit'), false)
  const second = await queuedReturn(account, 1, 1, 4n * RUNE)
  const leaf = await post(offering.base, '/attest/own-return-admit', { id: second.id })
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
  assert.ok(proxy.state.pending.some(item => item.id === second.id), 'not sent by a node without the admitter')
})

// REVIEW1-node (X1 after a standing order): a return by standing order leaves the nonce alone (E-67), so an own-funds leaf granted at that
// nonce before it (by a node without the order check, attest.ts) stays valid after it. 40 RUNE own; the order's return of the 40 waits
// unattested (7,200 blocks); a stranger's 30 arrive; the old leaf takes them in at once as own on a signed return. The replay gives the
// queued 40 the own value (debits take own value first) and the later 30 none of it: admitting the 40 too would let 70 in at once
// against 40 own. The later return went in on an own-funds leaf, or (a reading that cannot tell the leaf) is not in the queue: refused.
// One that waits in the queue itself (unattested) took nothing as own: the queued own return is admitted at once, class own.
const orderedAccount = async () => {
  const account = newAccount(40n * RUNE)
  own.set(account.address, 'rune', 40n * RUNE)
  const order = account.standingOrderMessage(0, { orderId: 1, minAmounts: [{ denom: 'rune', amount: 5n * RUNE }], maxReturns: 2, orderExpiry: proxy.height + 10_000 },
    proxy.height + 100)
  const set = await post(main.base, '/relay', { msgs: [order] })
  assert.equal(set.body.status, 'submitted', JSON.stringify(set.body))
  assert.equal(proxy.state.accounts.get(account.address)!.nonce, 1)
  return account
}
/** A release B own-funds leaf (no slots_used) at the account's nonce 1, signed by `node` as a node without the order check would sign it. */
const oldOwnLeaf = (node: TestNode, account: ReturnType<typeof newAccount>, k: number, amount: bigint) => {
  const expiry = proxy.height + 300
  return node.node.batcher.issue(ownFundsLeaf(proxy.deployment, { node: node.operator, account: account.address, accountNonce: 1, slotsUsed: null, expiryHeight: expiry,
    slots: [{ k, inner: fromHex32(account.slot(k).inner), denom: 'rune', amount }] }), expiry)
}
/** The order's return of the account's 40 RUNE, unattested: one pending entry, 7,200 blocks. */
const queuedOrderReturn = async (account: ReturnType<typeof newAccount>) => {
  const sent = await post(main.base, '/relay', { msgs: [account.orderReturnMessage(1, 1, [{ k: 0, denom: 'rune', amount: 40n * RUNE }], proxy.height + 100)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  const entry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([entry.kind, entry.class, entry.source, entry.coin.amount], ['return', 'unattested', account.address, (40n * RUNE).toString()])
  assert.equal(proxy.state.accounts.get(account.address)!.nonce, 1, 'the nonce stays')
  return entry
}

test('REVIEW1-node X1: a queued order return is not admitted as own after an old own leaf of the same nonce took a stranger\'s coins in at once', async () => {
  for (const leafless of [false, true]) {
    const account = await orderedAccount()
    const leaf = await oldOwnLeaf(offering, account, 1, 30n * RUNE)
    const entry = await queuedOrderReturn(account)
    proxy.fund(account.address, 'rune', 30n * RUNE)
    const later = await post(main.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 1, denom: 'rune', amount: 30n * RUNE }], proxy.height + 100, leaf)] })
    assert.equal(later.body.status, 'submitted', JSON.stringify(later.body))
    const event = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
    assert.deepEqual([event.leaf, event.own_funds, event.pending], ['own', true, false], 'the stranger\'s 30 went in at once as own')
    // The replay: the queued 40 took the own value, the 30 none of it.
    own.returnedOwn(account.address, event.height, 'rune', 0n)
    if (leafless) own.leafless(account.address)
    await main.node.tickAll()
    assert.ok(proxy.state.pending.some(item => item.id === entry.id), `still queued (leafless ${leafless})`)
    assert.equal(admitEvents().some(item => item.pending_id === entry.id), false)
    const refused = await post(offering.base, '/attest/own-return-admit', { id: entry.id })
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [403, 'NOT_OWN_FUNDS', 'later_return_not_own'], JSON.stringify(refused.body))
    assert.ok(offering.decisions.some(decision => decision.address === account.address && decision.purposes.includes('own_return_admit')
      && decision.ownFunds?.outcome === 'refused' && decision.ownFunds?.kind === 'later_return_not_own'))
  }
})

test('REVIEW1-node X1: a later return that waits in the queue itself took nothing as own: the queued order return is admitted at once, class own', async () => {
  for (const leafless of [false, true]) {
    const account = await orderedAccount()
    const entry = await queuedOrderReturn(account)
    proxy.fund(account.address, 'rune', 30n * RUNE)
    const later = await queuedReturn(account, 1, 1, 30n * RUNE)
    own.returnedOwn(account.address, later.deposit_height, 'rune', 0n)
    // A reading that cannot tell the later return's leaf finds it in the queue (attest.ts laterReturnsQueued); one that can needs no look.
    if (leafless) own.leafless(account.address)
    const height = proxy.height
    await main.node.tickAll()
    const [admitted] = admitEvents().filter(item => item.pending_id === entry.id)
    assert.ok(admitted, `admit_own_return was sent (leafless ${leafless})`)
    assert.deepEqual([admitted.class, admitted.own_funds], ['own', true])
    assert.ok(proxy.height - height < 10, 'long before its 7,200 blocks')
    assert.ok(proxy.state.pending.some(item => item.id === later.id), 'the stranger\'s 30 wait')
    assert.equal(admitEvents().some(item => item.pending_id === later.id), false)
  }
})

test('X1: the freeze 3 schema with the E-90 delta holds every message and query of this file', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})

test('X1 feature check: release B (no queued_denoms, no admit_own_return) is never sent one; a build without E-90 refuses it as an unknown variant and the admitter stops for 10 minutes', async () => {
  for (const [options, buildWithoutE90] of [[{}, false], [{ queuedDenomsQuery: true }, true]] as const) {
    const chain = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 1_200, returnDelay: 1_200, ...options })
    const table = ownFundsTable(chain)
    let reads = 0
    const source = { ...table.source, returns: async (account: string) => { reads++; return table.source.returns!(account) } }
    const node = await startTestNode(chain, { seed: 84, ownFunds: source, screener: listScreener() })
    try {
      const keeper = createTestOwner(chain.deployment, { S: Buffer.alloc(32, 85), d: Buffer.alloc(32, 86), home: address(575), rescue: address(576) })
      const account = createTestAccount(chain.deployment, keeper, 0, CHECKSUM)
      chain.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
      chain.fund(account.address, 'rune', 20n * RUNE)
      const sent = await post(node.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], chain.height + 100)] })
      assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
      await node.node.tickAll()
      assert.equal(chain.state.pending.length, 1, 'still queued')
      const counters = node.metrics.flush().counters
      assert.equal((await get(node.base, '/node')).body.features.includes('own_return_admit'), false)
      if (!buildWithoutE90) {
        assert.equal(reads, 0, 'release B: no reading at all')
        const refusal = await post(node.base, '/attest/own-return-admit', { id: chain.state.pending[0].id })
        assert.deepEqual([refusal.status, refusal.body.code], [409, 'NOT_SUPPORTED'])
        assert.equal(counters['hops.own_return_admit.unsupported'], undefined)
      } else {
        assert.equal(reads, 1)
        assert.equal(counters['hops.own_return_admit.unsupported'], 1, JSON.stringify(counters))
        assert.equal(((await get(node.base, '/node')).body.jobs.own_return_admit as { off: boolean }).off, true)
        // Off: the next tick reads nothing.
        await node.node.tickAll()
        assert.equal(reads, 1)
      }
      assert.deepEqual(chain.schemaViolations, [])
    } finally {
      await node.close()
    }
  }
})
