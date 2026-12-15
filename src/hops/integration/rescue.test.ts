import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toHex } from '../primitives/bytes'
import { RELEASE_B_PROXY_CHECKSUM, RESCUE_B_PROXY_CHECKSUM } from '../node/proxyBuild'
import { SubmissionFailedError } from '../node/submitter'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, depositThrough, get, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'
import { RELEASE_C_PROXY, RELEASE_C_RESCUE } from '../testing/releaseC'

// Errata E-10 at the node level: the node reads which build of the proxy answers (by its code's checksum) and, under the rescue build, offers
// nothing that build refuses: no attestation, no relay of a message other than an exit, a sweep home, a Safe-key account call or a header,
// no return kit and no driver package, no heartbeat, churn, admission or queue crank, no challenge. GET /node and /health say so.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 600, returnDelay: 0, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 41), d: Buffer.alloc(32, 42), home: address(270), rescue: address(271) })
const depositor = address(280)
const own = ownFundsTable(proxy)
const screened = screenedTable(proxy)
const dir = mkdtempSync(join(tmpdir(), 'hops-rescue-node-'))
let node: TestNode

test.before(async () => {
  proxy.fund(depositor, 'rune', 1_000n * RUNE)
  node = await startTestNode(proxy, { seed: 61, ownFunds: own.source, accounting: screened.accounting, depositSources: async () => undefined, returnKits: { dir, settleBlocks: 2, staggerBlocks: 0 } })
})
test.after(async () => {
  await node?.close()
  rmSync(dir, { recursive: true, force: true })
})

test('errata E-10: under the release build GET /node names it and its code; under the rescue build the node offers only what that build takes, and says so', async () => {
  const release = (await get(node.base, '/node')).body
  assert.deepEqual([release.proxy_build, release.proxy_code, release.features], ['release', { code_id: 203, checksum: RELEASE_B_PROXY_CHECKSUM }, ['return_kits']])
  // An account made under the release build (the rescue build creates none).
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', 20n * RUNE)

  // The DAO migrates the proxy to its rescue build.
  proxy.setProxyCode({ codeId: 204, checksum: RESCUE_B_PROXY_CHECKSUM })
  await node.node.monitor.refresh()
  const rescue = (await get(node.base, '/node')).body
  assert.deepEqual([rescue.proxy_build, rescue.proxy_code, rescue.features, rescue.ready], ['rescue', { code_id: 204, checksum: RESCUE_B_PROXY_CHECKSUM }, [], true])
  assert.ok(node.log.some(line => /ALERT: the proxy runs its rescue build \(code 204\)/.test(line)))
  const health = await get(node.base, '/health')
  assert.deepEqual([health.status, health.body.status, health.body.checks.proxy], [200, 'degraded', 'rescue'])

  // No attestation: a deposit, an own-funds return, a screened return.
  const note = owner.deposit(0, 'rune', 5n * RUNE)
  const deposit = await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
  assert.deepEqual([deposit.status, deposit.body.code], [409, 'RESCUE_BUILD'])
  own.set(account.address, 'rune', 10n * RUNE)
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (5n * RUNE).toString() }
  const ownReturn = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([ownReturn.status, ownReturn.body.code], [409, 'RESCUE_BUILD'])
  const screenedReturn = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([screenedReturn.status, screenedReturn.body.code], [409, 'RESCUE_BUILD'])
  // Errata E-90: the rescue build routes no admit_own_return (it takes no admission), so no own-return admission leaf is signed.
  const admitLeaf = await post(node.base, '/attest/own-return-admit', { id: 1 })
  assert.deepEqual([admitLeaf.status, admitLeaf.body.code], [409, 'RESCUE_BUILD'])

  // The relay: a return or a full-key account call is refused before gas, with the variant; the chain refuses it too.
  const txsBefore = proxy.state.txs.length
  const plain = account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 5n * RUNE }], proxy.height + 100)
  const relayed = await post(node.base, '/relay', { msgs: [plain] })
  assert.deepEqual([relayed.status, relayed.body.code, relayed.body.variant], [409, 'RESCUE_BUILD', 'return'])
  const fullCall = account.callMessage(0, [{ bank_send: { to_address: address(272), amount: [{ denom: 'rune', amount: '1000' }] } }], proxy.height + 100)
  assert.deepEqual([(await post(node.base, '/relay', { msgs: [fullCall] })).body.code], ['RESCUE_BUILD'])
  assert.equal(proxy.state.txs.length, txsBefore, 'nothing was sent')
  assert.throws(() => proxy.execute(node.relayer, [plain]), (error: unknown) => (error as { code?: string }).code === 'Unauthorized')
  // A Safe-key account call is a message the rescue build takes: the relay's rescue rule lets it on (whatever its other checks say of it).
  const safeCall = { account_call: { ...(fullCall as { account_call: Record<string, unknown> }).account_call, key: 'safe' } }
  assert.notEqual((await post(node.base, '/relay', { msgs: [safeCall] })).body.code, 'RESCUE_BUILD')
  const afterSafeCall = proxy.state.txs.length

  // No return kit, no node message the build refuses (the guarded submitter, whichever job would send it), while a reject vote still goes.
  const kit = { v: 1, account: account.address, order_id: 1, denom: 'rune', slots: [account.slot(0)], split: [], order_expiry_height: proxy.height + 1_000 }
  const kitAnswer = await post(node.base, '/return-kit', kit)
  assert.deepEqual([kitAnswer.status, kitAnswer.body.code], [409, 'RESCUE_BUILD'])
  await assert.rejects(node.node.actions.heartbeat(), (error: unknown) => error instanceof SubmissionFailedError && /rescue build.*node\.heartbeat/.test(error.log))
  await assert.rejects(node.node.actions.admitDeposits(20), (error: unknown) => error instanceof SubmissionFailedError && /admit_deposits/.test(error.log))
  await assert.rejects(node.node.actions.churn(), SubmissionFailedError)
  assert.equal(await node.node.heartbeat.tick(), false, 'the heartbeat job does not even try')
  assert.equal(proxy.state.txs.length, afterSafeCall, 'nothing was sent')

  // A checksum this node was not given: `unknown`, and it serves as under the release build.
  proxy.setProxyCode({ codeId: 205, checksum: 'ab'.repeat(32) })
  await node.node.monitor.refresh()
  const unknown = (await get(node.base, '/node')).body
  assert.deepEqual([unknown.proxy_build, unknown.features], ['unknown', ['return_kits']])
  assert.ok(node.log.some(line => /code 205 with a checksum this node does not know/.test(line)))
  // Back on the release build: everything as before.
  proxy.setProxyCode({ codeId: 203, checksum: RELEASE_B_PROXY_CHECKSUM })
  await node.node.monitor.refresh()
  assert.equal((await get(node.base, '/node')).body.proxy_build, 'release')
  assert.equal((await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })).status, 200)
  assert.equal((await get(node.base, '/health')).body.checks.proxy, undefined)
  // A reader that cannot say keeps the last code it read (an RPC that is away is no migration).
  proxy.setProxyCode(null)
  await node.node.monitor.refresh()
  assert.deepEqual([(await get(node.base, '/node')).body.proxy_build, (await get(node.base, '/node')).body.proxy_code.code_id], ['release', 203])
  proxy.setProxyCode({ codeId: 203, checksum: RELEASE_B_PROXY_CHECKSUM })
})

test('errata E-10: under the rescue build an exit is relayed end to end through the node: its lock and its reveal land, and the note pays its home', async () => {
  const home = address(270)
  // A note in the tree under the release build (deposited, its window waited, admitted).
  const note = owner.deposit(5, 'rune', 7n * RUNE)
  await depositThrough(proxy, node.base, depositor, [note])
  proxy.advance(601)
  proxy.execute(depositor, [{ admit_deposits: { limit: 20 } }])
  const index = proxy.state.notes.findIndex(entry => entry.cm === toHex(note.cm))
  assert.ok(index >= 0, 'admitted')
  proxy.setProxyCode({ codeId: 204, checksum: RESCUE_B_PROXY_CHECKSUM })
  await node.node.monitor.refresh()
  try {
    assert.equal((await get(node.base, '/node')).body.proxy_build, 'rescue')
    // The lock through the node's relay: on chain, it starts the clock; the payee's own lock authorizes the exit to home.
    const lock = await post(node.base, '/relay', { msgs: [{ exit_lock: { nullifiers: [toHex(note.nf)] } }] })
    assert.equal(lock.body.status, 'submitted', JSON.stringify(lock.body))
    assert.ok(proxy.state.exitLocks.has(toHex(note.nf)))
    proxy.execute(home, [{ exit_lock: { nullifiers: [toHex(note.nf)] } }])
    proxy.advance(40)
    const before = proxy.balance(home, 'rune')
    const reveal = { exit_reveal: { to: 'home', address: home, opening: owner.opening(), notes: [{ index, rho: toHex(note.rho), denom: 'rune', amount: note.amount.toString() }], ancestry: [] } }
    const paid = await post(node.base, '/relay', { msgs: [reveal] })
    assert.equal(paid.body.status, 'submitted', JSON.stringify(paid.body))
    assert.equal(proxy.balance(home, 'rune'), before + note.amount, 'the note paid its home')
    assert.ok(proxy.state.nullifiers.has(toHex(note.nf)), 'spent')
  } finally {
    proxy.setProxyCode({ codeId: 203, checksum: RELEASE_B_PROXY_CHECKSUM })
    await node.node.monitor.refresh()
  }
})

test('errata E-10, T02 (FU-REVIEW3, RUNBOOK §11): with the runbook\'s 02c8b00 checksums set, release C\'s rescue build is the rescue build once the proxy\'s timelock registered it, and the node offers only what it takes', async () => {
  // Release C as the storer stores it (testing/releaseC.ts: the cut's record), and stale settings that name none of its codes (the archived
  // cut 02c8b00's pair, which a runbook once set).
  const releaseC = RELEASE_C_PROXY
  const rescueC = RELEASE_C_RESCUE
  const runbook = { release: [RELEASE_B_PROXY_CHECKSUM, 'a3394343a4646340ba226a6ca9a5945983b20e513ce0fa728e6c866da0ee6c5d'],
    rescue: [RESCUE_B_PROXY_CHECKSUM, '96061077bc739f0f6ccded9eb368d696ae277ada3c5495311f5283fbb5b5312f'] }
  const kits = mkdtempSync(join(tmpdir(), 'hops-rescue-c-'))
  const second = await startTestNode(proxy, { seed: 63, proxyChecksums: runbook, ownFunds: own.source, accounting: screened.accounting, depositSources: async () => undefined,
    returnKits: { dir: kits, settleBlocks: 2, staggerBlocks: 0 } })
  try {
    const account = createTestAccount(proxy.deployment, owner, 7, CHECKSUM)
    proxy.execute(second.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
    proxy.fund(account.address, 'rune', 20n * RUNE)
    // Release C's release build: no setting names it, and the timelock did not register it: unknown, served as under the release build.
    proxy.registerRescueCode(206, rescueC)
    proxy.setProxyCode({ codeId: 205, checksum: releaseC })
    await second.node.monitor.refresh()
    assert.deepEqual([(await get(second.base, '/node')).body.proxy_build, (await get(second.base, '/node')).body.features], ['unknown', ['return_kits']])
    // The DAO migrates it to its rescue build, which the timelock registered for the rescue lane (T02).
    proxy.setProxyCode({ codeId: 206, checksum: rescueC })
    await second.node.monitor.refresh()
    const body = (await get(second.base, '/node')).body
    assert.deepEqual([body.proxy_build, body.proxy_code, body.features], ['rescue', { code_id: 206, checksum: rescueC }, []])
    assert.ok(second.log.some(line => /ALERT: the proxy runs its rescue build \(code 206, registered in the timelock's rescue lane\)/.test(line)))
    assert.equal((await get(second.base, '/health')).body.checks.proxy, 'rescue')
    // No attestation, no relay of a return (refused before gas, the chain refuses it too), no heartbeat; an exit still goes on.
    const note = owner.deposit(7, 'rune', 5n * RUNE)
    const deposit = await post(second.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
    assert.deepEqual([deposit.status, deposit.body.code], [409, 'RESCUE_BUILD'])
    const txsBefore = proxy.state.txs.length
    const plain = account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 5n * RUNE }], proxy.height + 100)
    const relayed = await post(second.base, '/relay', { msgs: [plain] })
    assert.deepEqual([relayed.status, relayed.body.code, relayed.body.variant], [409, 'RESCUE_BUILD', 'return'])
    await assert.rejects(second.node.actions.heartbeat(), (error: unknown) => error instanceof SubmissionFailedError && /rescue build.*node\.heartbeat/.test(error.log))
    assert.equal(proxy.state.txs.length, txsBefore, 'nothing was sent')
    assert.throws(() => proxy.execute(second.relayer, [plain]), (error: unknown) => (error as { code?: string }).code === 'Unauthorized')
    assert.notEqual((await post(second.base, '/relay', { msgs: [{ exit_lock: { nullifiers: ['ef'.repeat(32)] } }] })).body.code, 'RESCUE_BUILD')
  } finally {
    proxy.setProxyCode({ codeId: 203, checksum: RELEASE_B_PROXY_CHECKSUM })
    await second.node.monitor.refresh()
    await node.node.monitor.refresh()
    await second.close()
    rmSync(kits, { recursive: true, force: true })
  }
  assert.equal((await get(node.base, '/node')).body.proxy_build, 'release')
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
