import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { ChainAnswerError, parseMode } from '../node/chainTypes'
import { coinSolvencyAlarm } from '../node/monitor'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-132 (release C, the cut of cb8f5e1): the solvency Alarm belongs to the coin that is short. `mode {}` and `deposit_status {}`
// list the running coin Alarms (`solvency_alarms`, at most 64 coin records read, `solvency_alarms_truncated`), while `alarm_active` and
// `open` stay contract-wide; a listed coin's deposits and third-party returns fail with `DepositsPaused`. The node reads both fields,
// shows them in `GET /node`, logs a coin Alarm, and signs no deposit or screened-return leaf and relays no third-party return of such a
// coin. Own money under the fast path is never gated (I5). Release B's answer has neither field (the mock's default, `e132: false`).

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 0, returnDelay: 0, e132: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 131), d: Buffer.alloc(32, 132), home: address(140), rescue: address(141) })
const depositor = address(142)
const own = ownFundsTable(proxy)
const screened = screenedTable(proxy)
let node: TestNode

test.before(async () => {
  proxy.fund(depositor, 'rune', 1_000n * RUNE)
  node = await startTestNode(proxy, { seed: 133, ownFunds: own.source, accounting: screened.accounting, depositSources: async () => undefined })
})
test.after(async () => { await node?.close() })

const refresh = () => node.node.monitor.refresh()
const status = { deposit_cap: 0, deposits_in_window: 0, emergency_exit_open: false, guardian_paused_until: null, mimir_paused: false, open: true, strict_screening: false, window_blocks: 600 }
const modeAnswer = (extra: Record<string, unknown>, depositExtra: Record<string, unknown> = extra) => ({
  alarm_active: false, emergency_exit_open: false, new_accounts_paused: false, node_alarm: { active_nodes: 1, round: 0, votes_on: 0 },
  mode: { aggregation_off: null, alarm: [], bunker_k: null, bunker_p: null }, deposit_status: { ...status, ...depositExtra }, ...extra,
})

test('E-132: parseMode reads solvency_alarms and solvency_alarms_truncated; release B\'s answer has neither; a malformed list is an answer error', () => {
  const alarms = [{ activations: 1, denom: 'btc-btc', until: 900 }, { activations: 2, denom: 'rune', until: 1_000 }]
  const parsed = parseMode(modeAnswer({ solvency_alarms: alarms, solvency_alarms_truncated: false }))
  assert.deepEqual(parsed.solvencyAlarms, [{ denom: 'btc-btc', until: 900, activations: 1 }, { denom: 'rune', until: 1_000, activations: 2 }])
  assert.equal(parsed.solvencyAlarmsTruncated, false)
  assert.equal(parsed.depositsOpen, true, '`open` stays contract-wide')
  // Read from the mode answer's deposit_status where only it carries them.
  assert.deepEqual(parseMode(modeAnswer({}, { solvency_alarms: alarms, solvency_alarms_truncated: true })).solvencyAlarmsTruncated, true)
  const releaseB = parseMode(modeAnswer({}))
  assert.equal(releaseB.solvencyAlarms, undefined)
  assert.equal(releaseB.solvencyAlarmsTruncated, undefined)
  for (const bad of [
    { solvency_alarms: [{ denom: 'rune', until: 1 }], solvency_alarms_truncated: false },
    { solvency_alarms: [{ activations: 256, denom: 'rune', until: 1 }], solvency_alarms_truncated: false },
    { solvency_alarms: 'rune', solvency_alarms_truncated: false },
    { solvency_alarms: Array.from({ length: 65 }, (_value, index) => ({ activations: 1, denom: `d${index}`, until: 1 })), solvency_alarms_truncated: true },
    { solvency_alarms: [], solvency_alarms_truncated: 'no' },
  ]) assert.throws(() => parseMode(modeAnswer(bad)), ChainAnswerError, JSON.stringify(bad).slice(0, 60))
})

test('E-132: a coin is in its own Alarm while listed with a later until; a cut list sends a coin not listed to its lane; release B never', async () => {
  const snapshot = (mode: Record<string, unknown>) => ({ height: 100, mode: parseMode(modeAnswer(mode)) })
  const lane = (active: boolean) => async () => ({ alarmActive: active })
  assert.equal(await coinSolvencyAlarm(snapshot({ solvency_alarms: [{ activations: 1, denom: 'rune', until: 101 }], solvency_alarms_truncated: false }), 'rune', lane(false)), true)
  assert.equal(await coinSolvencyAlarm(snapshot({ solvency_alarms: [{ activations: 1, denom: 'rune', until: 100 }], solvency_alarms_truncated: false }), 'rune', lane(true)), false)
  assert.equal(await coinSolvencyAlarm(snapshot({ solvency_alarms: [{ activations: 1, denom: 'rune', until: 101 }], solvency_alarms_truncated: false }), 'btc-btc', lane(true)), false, 'a whole list: a coin not listed is not in Alarm')
  assert.equal(await coinSolvencyAlarm(snapshot({ solvency_alarms: [], solvency_alarms_truncated: true }), 'rune', lane(true)), true, 'a cut list: the lane answers')
  assert.equal(await coinSolvencyAlarm(snapshot({ solvency_alarms: [], solvency_alarms_truncated: true }), 'rune', lane(false)), false)
  assert.equal(await coinSolvencyAlarm(snapshot({}), 'rune', lane(true)), false, 'release B')
})

test('E-132: GET /node shows a coin\'s own Alarm, the node logs it, and no deposit leaf is signed for that coin while `open` is true; the coin\'s end lets it through', async () => {
  // A leaf signed before the coin's Alarm: the chain refuses its deposit once the Alarm runs.
  const early = owner.deposit(0, 'rune', 5n * RUNE)
  const before = await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: early.amount.toString(), inner: toHex(early.inner) })
  assert.equal(before.status, 200, JSON.stringify(before.body))
  proxy.setSolvencyAlarm('rune', proxy.height + 14_400, 1)
  await refresh()
  const { body } = await get(node.base, '/node')
  assert.deepEqual(body.mode.solvency_alarms, [{ denom: 'rune', until: proxy.height + 14_400, activations: 1 }])
  assert.equal(body.mode.solvency_alarms_truncated, false)
  assert.equal(body.mode.alarm, false, 'the contract\'s Alarm is not on')
  assert.ok(node.log.some(line => line.startsWith('HOPS node ALERT') && line.includes('rune') && line.includes('E-132')))
  assert.equal(node.node.monitor.snapshot()!.mode.depositsOpen, true)
  const note = owner.deposit(1, 'rune', 5n * RUNE)
  const refused = await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind, refused.body.denom], [503, 'DEPOSITS_PAUSED', 'coin_solvency_alarm', 'rune'])
  // The chain refuses the deposit too (a leaf would buy nothing).
  assert.throws(() => proxy.execute(depositor, [{ deposit: { inner: toHex(early.inner), attestation: before.body.attestation } }], [{ denom: 'rune', amount: early.amount.toString() }]),
    (error: unknown) => (error as { code?: string }).code === 'DepositsPaused')
  // Another coin's Alarm leaves RUNE alone.
  proxy.setSolvencyAlarm('rune', null)
  proxy.setSolvencyAlarm('btc-btc', proxy.height + 100, 2)
  await refresh()
  const attested = await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
  assert.equal(attested.status, 200, JSON.stringify(attested.body))
  assert.ok(node.log.some(line => line.includes('rune\'s own solvency Alarm is no longer listed: it ended before height') && line.includes('DAO')))
  // BTC's Alarm runs out: listed no more, its episode still open (no event yet); a covered check then ends the episode (the event).
  proxy.advance(101)
  await refresh()
  assert.deepEqual((await get(node.base, '/node')).body.mode.solvency_alarms, [])
  assert.ok(node.log.some(line => line.includes('btc-btc\'s own solvency Alarm is no longer listed: it ran out at height') && line.includes('hops_solvency_episode_end')))
  assert.ok(!proxy.state.events.some(event => event.action === 'hops_solvency_episode_end'))
  proxy.setSolvencyAlarm('btc-btc', null)
  assert.deepEqual(proxy.state.events.filter(event => event.action === 'hops_solvency_episode_end').map(event => [event.denom, event.activations]), [['btc-btc', 2]])
  await refresh()
})

test('E-132: a third-party return of a coin in its own Alarm: no screened leaf, no relay before gas, the chain agrees; own money under the fast path goes', async () => {
  const account = createTestAccount(proxy.deployment, owner, 7, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', 100n * RUNE)
  proxy.setSolvencyAlarm('rune', proxy.height + 14_400, 1)
  await refresh()
  const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }
  const leaf = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.deepEqual([leaf.status, leaf.body.code, leaf.body.kind, leaf.body.denom], [503, 'DEPOSITS_PAUSED', 'coin_solvency_alarm', 'rune'])
  const txsBefore = proxy.state.txs.length
  const plain = account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100)
  const relayed = await post(node.base, '/relay', { msgs: [plain] })
  assert.deepEqual([relayed.status, relayed.body.code, relayed.body.kind, relayed.body.denom], [503, 'DEPOSITS_PAUSED', 'coin_solvency_alarm', 'rune'])
  assert.equal(proxy.state.txs.length, txsBefore, 'nothing was sent')
  assert.throws(() => proxy.execute(node.relayer, [plain]), (error: unknown) => (error as { code?: string }).code === 'DepositsPaused')
  // Own money (the owner's own-funds leaf) is never gated (I5).
  own.set(account.address, 'rune', 50n * RUNE)
  const ownLeaf = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [slot] })
  assert.equal(ownLeaf.status, 200, JSON.stringify(ownLeaf.body))
  const ownReturn = await post(node.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 10n * RUNE }], proxy.height + 100, ownLeaf.body.attestation)] })
  assert.equal(ownReturn.body.status, 'submitted', JSON.stringify(ownReturn.body))
  proxy.setSolvencyAlarm('rune', null)
  await refresh()
})

test('E-132 (7): where the proxy cut its list, a coin not listed is asked of its lane, and its Alarm still refuses its deposits', async () => {
  // 64 records whose Alarms ended (their episodes still open) fill what the proxy reads; RUNE's running Alarm sorts after them.
  for (let index = 0; index < 64; index++) proxy.setSolvencyAlarm(`aaa${String(index).padStart(2, '0')}`, proxy.height - 1, 2)
  proxy.setSolvencyAlarm('rune', proxy.height + 500, 1)
  await refresh()
  const mode = node.node.monitor.snapshot()!.mode
  assert.deepEqual([mode.solvencyAlarms, mode.solvencyAlarmsTruncated], [[], true])
  assert.equal((await get(node.base, '/node')).body.mode.solvency_alarms_truncated, true)
  assert.ok(node.log.some(line => line.includes('list of coin solvency Alarms is cut')))
  const note = owner.deposit(2, 'rune', 5n * RUNE)
  const refused = await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [503, 'DEPOSITS_PAUSED', 'coin_solvency_alarm'])
  proxy.setSolvencyAlarm('rune', null)
  for (let index = 0; index < 64; index++) proxy.setSolvencyAlarm(`aaa${String(index).padStart(2, '0')}`, null)
  await refresh()
  assert.equal((await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })).status, 200)
})

test('E-132 against release B\'s answers: neither field, nothing listed in GET /node, deposits signed as before', async () => {
  const releaseB = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, e132: false })
  releaseB.fund(depositor, 'rune', 100n * RUNE)
  const nodeB = await startTestNode(releaseB, { seed: 134, depositSources: async () => undefined })
  try {
    releaseB.setSolvencyAlarm('rune', releaseB.height + 100, 1)
    await nodeB.node.monitor.refresh()
    const { body } = await get(nodeB.base, '/node')
    assert.equal('solvency_alarms' in body.mode, false)
    assert.equal('solvency_alarms_truncated' in body.mode, false)
    const note = owner.deposit(3, 'rune', 5n * RUNE)
    assert.equal((await post(nodeB.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })).status, 200)
    assert.deepEqual(releaseB.schemaViolations, [])
  } finally { await nodeB.close() }
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
