import assert = require('node:assert/strict')
import test = require('node:test')

import { toBase64, toHex } from '../primitives/bytes'
import { MIMIR_DELAY_FOLLOW_DAO } from '../protocol/messages'
import { admissionWindows } from '../node/monitor'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// Pass 14 (errata E-52, decisions D3, D5, D13) at the node level, against the mock proxy: the two admission windows read and shown,
// the screened-return leaf (third-party money the node screened; at a zero return window it lands at once, otherwise it waits the
// return window with the node named on its entry), its refusal for held-back sources, the light-node rules at a zero window, the
// 30-block validity of deposit and screened leaves, and the relay's prechecks of third-party returns (unscreened at 0 under strict
// screening, dust below min_deposit, the hourly cap) before any gas is paid.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 600, returnDelay: 0, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 31), d: Buffer.alloc(32, 32), home: address(170), rescue: address(171) })
const depositor = address(180)
const own = ownFundsTable(proxy)
const screened = screenedTable(proxy)
let full: TestNode
let light: TestNode
let fullWithSources: TestNode

test.before(async () => {
  proxy.fund(depositor, 'rune', 1_000n * RUNE)
  full = await startTestNode(proxy, { seed: 21, ownFunds: own.source, accounting: screened.accounting })
  light = await startTestNode(proxy, { seed: 22 })
  fullWithSources = await startTestNode(proxy, { seed: 23, ownFunds: own.source, accounting: screened.accounting, depositSources: async () => undefined })
})
test.after(async () => {
  await full?.close()
  await light?.close()
  await fullWithSources?.close()
})

/** A registered account holding `balance` of foreign money (a stranger's bank send: nothing the own-funds table counts). */
const foreignAccount = (n: number, balance: bigint) => {
  const account = createTestAccount(proxy.deployment, owner, n, CHECKSUM)
  proxy.execute(full.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', balance)
  return account
}
const refresh = async () => { for (const node of [full, light, fullWithSources]) await node.node.monitor.refresh() }

test('GET /node: the two windows, the waits in force, the funding rule and strict screening', async () => {
  const { body } = await get(full.base, '/node')
  assert.deepEqual(body.windows, { deposit: 600, return: 0, unattested: 600, incident: 1_200, effective_deposit: 600, effective_return: 0, effective_unattested: 600, incident_mode: false,
    node_deposit: null, node_return: null, node_delay_keys: true })
  assert.deepEqual([body.account_funding, body.strict_screening], ['signed', false])
})

test('screened-return leaf (D5): third-party money the node screened lands at once at a zero return window, waits the return window otherwise, with the node on its entry', async () => {
  const account = foreignAccount(0, 100n * RUNE)
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }
  // Not own money: the own-funds endpoint refuses and says a screened leaf is available here.
  const notOwn = await post(full.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([notOwn.status, notOwn.body.code, notOwn.body.screened_available], [403, 'NOT_OWN_FUNDS', true])
  const leaf = await post(full.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
  assert.ok(leaf.body.attestation.expiry_height - proxy.height <= 30, 'a screened leaf is valid 30 blocks')
  assert.ok(full.decisions.some(decision => decision.purposes.includes('screened_return') && decision.screenedReturn?.outcome === 'granted'), 'recorded before it was issued')
  // Relayed with it: at return_delay_blocks = 0 the slot's note is in the tree in the same transaction (the third-party gates ran).
  const notesBefore = proxy.state.notes.length
  const pendingBefore = proxy.state.pending.length
  const returned = await post(full.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, leaf.body.attestation)] })
  assert.deepEqual([returned.status, returned.body.status], [200, 'submitted'], JSON.stringify(returned.body))
  assert.equal(proxy.state.notes.length, notesBefore + 1)
  assert.equal(proxy.state.pending.length, pendingBefore)
  const event = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([event.own_funds, event.class, event.leaf, event.pending], [false, 'screened', 'screened', false])
  // The DAO tightens the return window: the next screened return waits it, and its entry names the node whose leaf came with it.
  proxy.setAdmission({ returnDelay: 20 })
  await refresh()
  assert.equal((await get(full.base, '/node')).body.windows.effective_return, 20)
  const second = { ...slot, k: 1, inner: account.slot(1).inner }
  const leaf2 = await post(full.base, '/attest/screened-return', { account: account.address, account_nonce: 1, slots: [second] })
  assert.equal(leaf2.status, 200)
  const waiting = await post(full.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 1, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, leaf2.body.attestation)] })
  assert.equal(waiting.body.status, 'submitted', JSON.stringify(waiting.body))
  assert.equal(proxy.state.pending.length, pendingBefore + 1)
  const entry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([entry.kind, entry.node, entry.class], ['return', full.operator, 'screened'])
  // The pending entry reads back with its node (the reject voter's shape keeps the return as today's shield).
  const pending = await proxy.chain.pendingDeposits(undefined, 10)
  assert.equal(pending!.find(item => item.id === entry.id)!.node, full.operator)
  // An unattested return waits max(return, deposit) = 600 (an entry with no node).
  const unattested = await post(full.base, '/relay', { msgs: [account.returnMessage(2, [{ k: 2, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100)] })
  assert.equal(unattested.body.status, 'submitted', JSON.stringify(unattested.body))
  const last = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([last.kind, last.node, last.class], ['return', null, 'unattested'])
  assert.equal((await proxy.chain.admissionConfig())!.next_return_release_height, entry.deposit_height + 20)
  proxy.setAdmission({ returnDelay: 0 })
  await refresh()
})

test('screened-return leaf: refused for an account whose slots would move value held back for a flagged source, with what could move; the request is checked like a return', async () => {
  const account = foreignAccount(1, 100n * RUNE)
  screened.holdBack(account.address, 'rune', 95n * RUNE, { address: address(199), chain: 'THOR' })
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }
  const refused = await post(full.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [403, 'SCREENED_RETURN_REFUSED', 'sources_flagged'])
  assert.deepEqual(refused.body.shieldable, [{ denom: 'rune', amount: (5n * RUNE).toString() }])
  assert.ok(full.decisions.some(decision => decision.address === account.address && decision.screenedReturn?.outcome === 'refused' && decision.screenedReturn.kind === 'sources_flagged'))
  // Within what could move: issued.
  const small = await post(full.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [{ ...slot, amount: (5n * RUNE).toString() }] })
  assert.equal(small.status, 200, JSON.stringify(small.body))
  // The nonce, the slots and the balance are checked as for an own-funds leaf.
  assert.equal((await post(full.base, '/attest/screened-return', { account: account.address, account_nonce: 3, slots: [slot] })).body.code, 'BAD_NONCE')
  assert.equal((await post(full.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [{ ...slot, amount: (500n * RUNE).toString() }] })).body.kind, 'insufficient_balance')
  assert.equal((await post(full.base, '/attest/screened-return', { account: address(198), account_nonce: 0, slots: [slot] })).body.kind, 'unknown_account')
  assert.equal((await post(full.base, '/attest/screened-return', { account: account.address, nonce: 0, slots: [slot] })).status, 400)
})

test('D3: a light node issues no screened leaf, and at a zero window says so finally; a deposit leaf at a zero deposit window needs the full source check; both leaves are valid 30 blocks', async () => {
  const account = foreignAccount(2, 100n * RUNE)
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }
  const noAccounting = await post(light.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([noAccounting.status, noAccounting.body.code], [503, 'NODE_LIGHT'])
  // Both windows at 0: the unattested wait is 0, so a screened leaf would be the whole screening.
  proxy.setAdmission({ admissionDelay: 0, returnDelay: 0 })
  await refresh()
  assert.equal((await get(light.base, '/node')).body.windows.effective_unattested, 0)
  const zero = await post(light.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([zero.status, zero.body.code, zero.body.kind, zero.headers.get('retry-after')], [503, 'ATTESTATION_UNAVAILABLE', 'window_zero_light_node', '600'])
  // A deposit leaf: a node without pass J (no source check) refuses at a zero deposit window; a node with it signs, for 30 blocks.
  const note = owner.deposit(40, 'rune', 5n * RUNE)
  const request = { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) }
  const lightDeposit = await post(full.base, '/attest/deposit', request)
  assert.deepEqual([lightDeposit.status, lightDeposit.body.kind], [503, 'window_zero_light_node'])
  const checked = await post(fullWithSources.base, '/attest/deposit', request)
  assert.equal(checked.status, 200, JSON.stringify(checked.body))
  assert.ok(checked.body.attestation.expiry_height - proxy.height <= 30, 'a deposit leaf is valid 30 blocks')
  // ... and with it the deposit lands at once (window 0).
  const notesBefore = proxy.state.notes.length
  proxy.execute(depositor, [{ deposit: { inner: toHex(note.inner), attestation: checked.body.attestation } }], [{ denom: 'rune', amount: note.amount.toString() }])
  assert.equal(proxy.state.notes.length, notesBefore + 1)
  // A full node's screened leaf at the zero wait: issued (the accounting is the screening).
  assert.equal((await post(full.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })).status, 200)
  // Back to a deposit window: the light node attests deposits again (an Ozone screening, degraded leaves aside).
  proxy.setAdmission({ admissionDelay: 600 })
  await refresh()
  const later = owner.deposit(41, 'rune', 5n * RUNE)
  assert.equal((await post(full.base, '/attest/deposit', { depositor, denom: 'rune', amount: later.amount.toString(), inner: toHex(later.inner) })).status, 200)
  proxy.setAdmission({ admissionDelay: 0 })
  await refresh()
})

test('D13 relay prechecks before gas: an unattested return at a zero wait (whatever strict screening says), a slot below min_deposit, the hourly cap; own money under the fast path is exempt', async () => {
  const account = foreignAccount(3, 100n * RUNE)
  proxy.setAdmission({ admissionDelay: 0, returnDelay: 0 })
  proxy.setMimir('strict_screening', 1)
  await refresh()
  const txsBefore = proxy.state.txs.length
  const plain = account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100)
  const unscreened = await post(full.base, '/relay', { msgs: [plain] })
  assert.deepEqual([unscreened.status, unscreened.body.code], [409, 'UNSCREENED_RETURN'])
  assert.equal(proxy.state.txs.length, txsBefore, 'nothing was sent')
  // The chain refuses it too (the node's precheck mirrors UnscreenedReturn).
  assert.throws(() => proxy.execute(full.relayer, [plain]), (error: unknown) => (error as { code?: string }).code === 'UnscreenedReturn')
  // Strict screening off: still refused (E-52, pass 14 review: nothing enters the Reserve unscreened whatever strict_screening says);
  // with a deposit window the same return waits it.
  proxy.setMimir('strict_screening', 0)
  await refresh()
  const off = await post(full.base, '/relay', { msgs: [plain] })
  assert.deepEqual([off.status, off.body.code], [409, 'UNSCREENED_RETURN'])
  assert.throws(() => proxy.execute(full.relayer, [plain]), (error: unknown) => (error as { code?: string }).code === 'UnscreenedReturn')
  proxy.setAdmission({ admissionDelay: 10, returnDelay: 0 })
  await refresh()
  const notesBefore = proxy.state.notes.length
  assert.equal((await post(full.base, '/relay', { msgs: [plain] })).body.status, 'submitted')
  assert.equal(proxy.state.notes.length, notesBefore, 'pending: the unattested wait is the deposit window')
  proxy.setAdmission({ admissionDelay: 0, returnDelay: 0 })
  await refresh()
  // Dust: a third-party slot below the denomination's min_deposit (1,000 base units here) is refused; the chain agrees.
  const dust = account.returnMessage(1, [{ k: 1, denom: 'rune', amount: 999n }], proxy.height + 100)
  const below = await post(full.base, '/relay', { msgs: [dust] })
  assert.deepEqual([below.status, below.body.code, below.body.min_deposit], [400, 'BELOW_MINIMUM', '1000'])
  assert.throws(() => proxy.execute(full.relayer, [dust]), (error: unknown) => (error as { code?: string }).code === 'BelowMinimum')
  // Own money under the fast path: no minimum, no cap (I5).
  own.set(account.address, 'rune', 50n * RUNE)
  const ownLeaf = await post(full.base, '/attest/return', { account: account.address, account_nonce: 1, slots: [{ k: 1, inner: account.slot(1).inner, denom: 'rune', amount: '999' }] })
  assert.equal(ownLeaf.status, 200, JSON.stringify(ownLeaf.body))
  assert.equal((await post(full.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 1, denom: 'rune', amount: 999n }], proxy.height + 100, ownLeaf.body.attestation)] })).body.status, 'submitted')
  // The hourly cap: one count per deposit or return (this file's earlier returns and deposits are in the window too); with room for
  // exactly one more, the deposit takes it and a third-party return is refused before gas.
  await refresh()
  const counted = full.node.monitor.snapshot()!.mode.depositsInWindow!
  proxy.setMimir('deposit_cap', counted + 1)
  const note = owner.deposit(42, 'rune', 5n * RUNE)
  const attested = await post(fullWithSources.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
  proxy.execute(depositor, [{ deposit: { inner: toHex(note.inner), attestation: attested.body.attestation } }], [{ denom: 'rune', amount: note.amount.toString() }])
  await refresh()
  assert.equal(full.node.monitor.snapshot()!.mode.depositsInWindow, counted + 1)
  const capped = await post(full.base, '/relay', { msgs: [account.returnMessage(2, [{ k: 2, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100)] })
  assert.deepEqual([capped.status, capped.body.code], [409, 'DEPOSIT_CAP'])
  proxy.setMimir('deposit_cap', 0)
  proxy.setAdmission({ admissionDelay: 600, returnDelay: 0 })
  await refresh()
})

test('errata E-89: the nodes\' entry waits replace the DAO\'s windows in either direction, pending entries move with them, incident mode stays on top, dao gives them back; own money never waits; GET /node shows each', async () => {
  // The three active nodes of this file vote (two thirds of at least 3). Simplified like the mock: the operator's cold-key OperatorAuth is not
  // checked here; protocol/freeze3.test.ts and signer/cli.test.ts hold hops-cli's signed vote to the schema and the digest.
  let nonce = 100
  const voteMessage = (key: string, value: number | null) => ({ node: { mimir_vote: { key, value, op: { nonce, expiry_height: proxy.height + 600, signature: toBase64(new Uint8Array(16_224)) } } } })
  const vote = (key: string, value: number | null) => {
    nonce++
    for (const node of [full, light, fullWithSources]) proxy.execute(node.operator, [voteMessage(key, value)])
  }
  const windows = async () => { await refresh(); return (await get(full.base, '/node')).body.windows }
  const pendingEntry = async (id: number) => {
    for (let after: number | undefined; ;) {
      const page = (await proxy.chain.pendingDeposits(after, 30))!
      const found = page.find(item => item.id === id)
      if (found || page.length < 30) return found
      after = page[page.length - 1].id
    }
  }
  const deposit = async (n: number) => {
    const note = owner.deposit(n, 'rune', 5n * RUNE)
    const leaf = await post(fullWithSources.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
    assert.equal(leaf.status, 200, JSON.stringify(leaf.body))
    proxy.execute(depositor, [{ deposit: { inner: toHex(note.inner), attestation: leaf.body.attestation } }], [{ denom: 'rune', amount: note.amount.toString() }])
    const entry = proxy.state.pending[proxy.state.pending.length - 1]
    assert.deepEqual([entry.kind, entry.inner], ['deposit', toHex(note.inner)])
    return entry
  }
  const dao = { deposit: 600, return: 0, unattested: 600, incident: 1_200, effective_deposit: 600, effective_return: 0, effective_unattested: 600, incident_mode: false,
    node_deposit: null, node_return: null, node_delay_keys: true }
  proxy.setAdmission({ admissionDelay: 600, returnDelay: 0 })
  // No value voted: the DAO's windows, exactly as before (a release C proxy starts with the deployment's own values).
  assert.deepEqual(await windows(), dao)
  const first = await deposit(60)
  assert.equal((await pendingEntry(first.id))!.release_height, first.deposit_height + 600)

  // The nodes set deposits to about 12 h: the wait in force is theirs (the DAO's window stays as set), and the deposit already pending waits it too.
  vote('deposit_delay', 7_200)
  let shown = await windows()
  assert.deepEqual([shown.deposit, shown.node_deposit, shown.effective_deposit, shown.effective_unattested, shown.node_return], [600, 7_200, 7_200, 7_200, null])
  assert.deepEqual([(await pendingEntry(first.id))!.release_height, (await pendingEntry(first.id))!.status], [first.deposit_height + 7_200, 'waiting'])

  // ... and to at once, below the DAO's window: the same entry is due now (read lazily at admission, no loop over the queue).
  vote('deposit_delay', 0)
  shown = await windows()
  assert.deepEqual([shown.deposit, shown.node_deposit, shown.effective_deposit], [600, 0, 0])
  const due = await pendingEntry(first.id)
  // (a crank of this file's nodes may already have admitted it)
  assert.ok(due ? due.release_height === first.deposit_height && due.status === 'ready' : !proxy.state.pending.some(item => item.id === first.id), JSON.stringify(due))

  // Both waits in force 0 (the nodes' deposit wait, the DAO's return window): an unattested third-party return is refused before gas, and by the chain.
  assert.equal(shown.effective_unattested, 0)
  const account = foreignAccount(6, 100n * RUNE)
  const plain = account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100)
  const refused = await post(full.base, '/relay', { msgs: [plain] })
  assert.deepEqual([refused.status, refused.body.code], [409, 'UNSCREENED_RETURN'])
  assert.throws(() => proxy.execute(full.relayer, [plain]), (error: unknown) => (error as { code?: string }).code === 'UnscreenedReturn')

  // The nodes set money onto subs to about 12 h: a screened return waits it, an unattested one the longer of both (7,200), so it is taken again.
  vote('return_delay', 7_200)
  shown = await windows()
  assert.deepEqual([shown.return, shown.node_return, shown.effective_return, shown.effective_unattested], [0, 7_200, 7_200, 7_200])
  const waiting = await post(full.base, '/relay', { msgs: [plain] })
  assert.equal(waiting.body.status, 'submitted', JSON.stringify(waiting.body))
  const unattested = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([unattested.kind, unattested.class], ['return', 'unattested'])
  assert.equal((await pendingEntry(unattested.id))!.release_height, unattested.deposit_height + 7_200)

  // Own money never waits, whatever the nodes set (I5): an own-funds return under the fast path lands in the same transaction.
  own.set(account.address, 'rune', 50n * RUNE)
  const ownLeaf = await post(full.base, '/attest/return', { account: account.address, account_nonce: 1, slots: [{ k: 1, inner: account.slot(1).inner, denom: 'rune', amount: (5n * RUNE).toString() }] })
  assert.equal(ownLeaf.status, 200, JSON.stringify(ownLeaf.body))
  const notesBefore = proxy.state.notes.length
  const ownReturn = await post(full.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 1, denom: 'rune', amount: 5n * RUNE }], proxy.height + 100, ownLeaf.body.attestation)] })
  assert.equal(ownReturn.body.status, 'submitted', JSON.stringify(ownReturn.body))
  assert.equal(proxy.state.notes.length, notesBefore + 1)
  const ownEvent = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([ownEvent.own_funds, ownEvent.pending], [true, false])

  // Incident mode stays on top: a node value of 0 never shortens it.
  proxy.setMimir('incident_mode', 1)
  shown = await windows()
  assert.deepEqual([shown.incident_mode, shown.node_deposit, shown.effective_deposit, shown.effective_return, shown.effective_unattested], [true, 0, 1_200, 7_200, 7_200])
  proxy.setMimir('incident_mode', 0)

  // The DAO's windows both 0 and the nodes' deposit wait 1,200, returns back with the DAO: an unattested return waits 1,200 (the longer of the two in force).
  vote('return_delay', MIMIR_DELAY_FOLLOW_DAO)
  vote('deposit_delay', 1_200)
  proxy.setAdmission({ admissionDelay: 0, returnDelay: 0 })
  shown = await windows()
  assert.deepEqual([shown.deposit, shown.return, shown.unattested, shown.node_deposit, shown.node_return, shown.effective_deposit, shown.effective_return, shown.effective_unattested],
    [0, 0, 0, 1_200, null, 1_200, 0, 1_200])
  const second = await post(full.base, '/relay', { msgs: [account.returnMessage(2, [{ k: 2, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100)] })
  assert.equal(second.body.status, 'submitted', JSON.stringify(second.body))
  const secondEntry = proxy.state.pending[proxy.state.pending.length - 1]
  assert.deepEqual([secondEntry.class, (await pendingEntry(secondEntry.id))!.release_height], ['unattested', secondEntry.deposit_height + 1_200])
  proxy.setAdmission({ admissionDelay: 600, returnDelay: 0 })
  const later = await deposit(61)
  assert.equal((await pendingEntry(later.id))!.release_height, later.deposit_height + 1_200)

  // `dao`: the nodes follow the DAO again, and what is pending waits the DAO's window once more (shorter here).
  vote('deposit_delay', MIMIR_DELAY_FOLLOW_DAO)
  assert.deepEqual(await windows(), dao)
  assert.equal((await pendingEntry(later.id))!.release_height, later.deposit_height + 600)
  const mimir = full.node.monitor.snapshot()!.mimir
  assert.deepEqual([mimir.values.deposit_delay, mimir.values.return_delay, mimir.pauseDeposits], [MIMIR_DELAY_FOLLOW_DAO, MIMIR_DELAY_FOLLOW_DAO, false])

  // Outside 0 to 14,400 (and not the reserved value): refused by the chain, as hops-cli refuses to sign it.
  for (const value of [14_401, MIMIR_DELAY_FOLLOW_DAO - 1]) {
    assert.throws(() => proxy.execute(full.operator, [voteMessage('deposit_delay', value)]), (error: unknown) => (error as { code?: string }).code === 'InvalidMimirValue')
  }
})

test('errata E-89 on release B (no node fields): the DAO\'s windows only, node values none, a vote on the keys refused', async () => {
  const old = startMock({ admissionDelay: 1_200, returnDelay: 0, e89: false })
  const config = (await old.chain.admissionConfig())!
  assert.deepEqual(['node_deposit_delay_blocks' in config, 'node_return_delay_blocks' in config], [false, false])
  assert.deepEqual(admissionWindows({ config: await old.chain.config(), admission: config }), { deposit: 1_200, return: 0, unattested: 1_200, incident: 1_200,
    effective_deposit: 1_200, effective_return: 0, effective_unattested: 1_200, incident_mode: false, node_deposit: null, node_return: null, node_delay_keys: false })
  const mimir = await old.chain.mimir()
  assert.deepEqual([mimir.values.deposit_delay, mimir.values.return_delay], [undefined, undefined])
  const operator = address(190)
  old.addNode({ operator, relayers: [address(191)], endpoint: 'https://node.example', attestVk: new Uint8Array(32), operatorVk: '00'.repeat(48), active: true, standby: false })
  assert.throws(() => old.execute(operator, [{ node: { mimir_vote: { key: 'deposit_delay', value: 7_200, op: { nonce: 1, expiry_height: old.height + 600, signature: toBase64(new Uint8Array(16_224)) } } } }]),
    (error: unknown) => (error as { code?: string }).code === 'UnknownMimirKey')
  assert.deepEqual(old.schemaViolations, [])
})

test('errata E-84: a third-party return of a default-class token passes the relay\'s denomination check at the class\'s values; own money of it lands at once; without the class it is refused as before', async () => {
  proxy.setAdmission({ admissionDelay: 600, returnDelay: 0 })
  await refresh()
  const account = foreignAccount(7, 10n * RUNE)
  proxy.fund(account.address, 'btc-btc', 100n * RUNE)
  const unattested = (nonce: number, k: number, amount: bigint) => account.returnMessage(nonce, [{ k, denom: 'btc-btc', amount }], proxy.height + 100)
  // No class: a denomination the proxy does not list is refused before gas, as today.
  const unlisted = await post(full.base, '/relay', { msgs: [unattested(0, 0, 10n * RUNE)] })
  assert.deepEqual([unlisted.status, unlisted.body.code, unlisted.body.denom], [400, 'DENOM_DISABLED', 'btc-btc'])
  await assert.rejects(proxy.chain.denomConfig('btc-btc'))
  proxy.setDefaultClass({ minDeposit: 2n * RUNE })
  try {
    // The class's min_deposit applies to the token; RUNE keeps its own entry (the entry of a denomination wins over the class).
    assert.deepEqual([(await proxy.chain.denomConfig('btc-btc')).minDeposit, (await proxy.chain.denomConfig('rune')).minDeposit], [2n * RUNE, 1_000n])
    const below = await post(full.base, '/relay', { msgs: [unattested(0, 0, 2n * RUNE - 1n)] })
    assert.deepEqual([below.status, below.body.code, below.body.min_deposit], [400, 'BELOW_MINIMUM', (2n * RUNE).toString()])
    const waiting = await post(full.base, '/relay', { msgs: [unattested(0, 0, 10n * RUNE)] })
    assert.equal(waiting.body.status, 'submitted', JSON.stringify(waiting.body))
    const entry = proxy.state.pending[proxy.state.pending.length - 1]
    assert.deepEqual([entry.kind, entry.class, entry.coin.denom], ['return', 'unattested', 'btc-btc'])
    // Own money of the token under the fast path: no denomination gate at all (I5), in the tree at once.
    own.set(account.address, 'btc-btc', 50n * RUNE)
    const ownLeaf = await post(full.base, '/attest/return', { account: account.address, account_nonce: 1, slots: [{ k: 1, inner: account.slot(1).inner, denom: 'btc-btc', amount: (5n * RUNE).toString() }] })
    assert.equal(ownLeaf.status, 200, JSON.stringify(ownLeaf.body))
    const notesBefore = proxy.state.notes.length
    const ownReturn = await post(full.base, '/relay', { msgs: [account.returnMessage(1, [{ k: 1, denom: 'btc-btc', amount: 5n * RUNE }], proxy.height + 100, ownLeaf.body.attestation)] })
    assert.equal(ownReturn.body.status, 'submitted', JSON.stringify(ownReturn.body))
    assert.equal(proxy.state.notes.length, notesBefore + 1)
    // A disabled class refuses third-party money of every token that uses it.
    proxy.setDefaultClass({ enabled: false, minDeposit: 2n * RUNE })
    const disabled = await post(full.base, '/relay', { msgs: [unattested(2, 2, 10n * RUNE)] })
    assert.deepEqual([disabled.status, disabled.body.code], [400, 'DENOM_DISABLED'])
    // `*` is never a denomination, and a string the proxy would not take as a native denomination never takes the class.
    for (const denom of ['*', 'ab', '9abc', 'x/r~uji']) await assert.rejects(proxy.chain.denomConfig(denom), denom)
  } finally {
    proxy.setDefaultClass(undefined)
  }
})

test('D14: the node\'s outstanding deposit leaves draw on the depositor\'s balance until they land or expire; the source check is told what is outstanding', async () => {
  const small = address(181)
  proxy.fund(small, 'rune', 10n * RUNE)
  const seen: Array<bigint | undefined> = []
  const counted = await startTestNode(proxy, { seed: 24, depositSources: async (_depositor, _amount, options) => { seen.push(options?.outstanding) } })
  try {
    const first = owner.deposit(50, 'rune', 6n * RUNE)
    const second = owner.deposit(51, 'rune', 6n * RUNE)
    const request = (note: typeof first) => ({ depositor: small, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
    const one = await post(counted.base, '/attest/deposit', request(first))
    assert.equal(one.status, 200, JSON.stringify(one.body))
    // The second leaf would be drawn on the same 10 RUNE: not signed while the first is outstanding (transient; the first lands or expires).
    const two = await post(counted.base, '/attest/deposit', request(second))
    assert.deepEqual([two.status, two.body.code, two.body.kind, two.headers.get('retry-after')], [503, 'ATTESTATION_UNAVAILABLE', 'outstanding_attestation', '10'])
    // A smaller one fits beside it, and the source check is told what is outstanding.
    const third = owner.deposit(52, 'rune', 3n * RUNE)
    assert.equal((await post(counted.base, '/attest/deposit', request(third))).status, 200)
    assert.deepEqual(seen, [0n, 6n * RUNE])
    // The first lands (the balance is 4 RUNE now): its inner is seen, so it no longer counts; funded again, the second leaf is signed
    // beside the 3 RUNE still outstanding.
    proxy.execute(small, [{ deposit: { inner: toHex(first.inner), attestation: one.body.attestation } }], [{ denom: 'rune', amount: first.amount.toString() }])
    assert.deepEqual([(await post(counted.base, '/attest/deposit', request(second))).body.kind], ['outstanding_attestation'], '4 − 3 < 6')
    proxy.fund(small, 'rune', 10n * RUNE)
    const again = await post(counted.base, '/attest/deposit', request(second))
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.deepEqual(seen.slice(-1), [3n * RUNE])
  } finally {
    await counted.close()
  }
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
