import assert = require('node:assert/strict')
import test = require('node:test')

import { randomBytes } from 'node:crypto'
import { closeSync, ftruncateSync, mkdtempSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'

import { createRelayMetrics } from '../../v2/metrics'
import { ATTEST_RECORD_SHARE, createScreeningLog, DEFAULT_RECORD_MAX_DAY_BYTES, DEFAULT_RECORD_MAX_TOTAL_BYTES, outsideRecordReserve, ScreeningRecordFullError } from '../../v2/screening/log'
import { createOzoneProvider, ScreeningQuery } from '../../v2/screening/provider'
import { createScreener, DEFAULT_FRESH_TTL_MS, DEFAULT_RECENT_TTL_MS, DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS, DEFAULT_SNAPSHOT_MAX_AGE_MS, THORCHAIN_CHAINS } from '../../v2/screening/screener'
import { staticSnapshotSource } from '../../v2/screening/snapshot'
import { DEFAULT_CALL_TARGETS_PER_CLIENT_PER_DAY, DEFAULT_CALL_TARGETS_PER_NETWORK_PER_DAY, screenRelayed } from '../node/relay'
import { toHex } from '../primitives/bytes'
import { ParsedExecuteMsg } from '../protocol/messages'
import { createTestAccount, createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-80, the recheck of release B, round 3: E-75 (14)'s "one a block, paid, about 8 hours" was wrong. Nothing bound how many different messages an account signs at one nonce, so
// valid signed calls with new payees spent the record's reserve in minutes and reached its hard bound, where exits and reject votes stop. Run as the finder ran it: the production
// screener and bounds, sparse files for the flood's earlier lines, every further line through the route.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 30 })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 121), d: Buffer.alloc(32, 122), home: address(680), rescue: address(681) })
const depositor = address(684)
let nextCounter = 0
let nextAccount = 0
const deposited = async (through: { base: string }, count: number) =>
  depositThrough(proxy, through.base, depositor, Array.from({ length: count }, () => owner.deposit(nextCounter++, 'rune', 20n * RUNE)))
test.before(() => { proxy.fund(depositor, 'rune', 100_000n * RUNE) })

const DAY_SIGNED = DEFAULT_RECORD_MAX_DAY_BYTES / 8 * 7
const NO_ALLOWANCE = { relayPerClientPerMinute: 1_000, callTargetsPerClientPerDay: 10_000, callTargetsPerNetworkPerDay: 10_000 }
const thor20 = () => toBech32('thor', randomBytes(20))
const dayName = (time: number) => `screening-${new Date(time).toISOString().slice(0, 10)}.jsonl`
const sparse = (path: string, size: number) => {
  const descriptor = openSync(path, 'a', 0o600)
  ftruncateSync(descriptor, size)
  closeSync(descriptor)
}
const production = (dir: string, time: { now: number }, flagged: ScreeningQuery[] = []) => {
  const clock = () => time.now
  const metrics = createRelayMetrics()
  const source = staticSnapshotSource({ info: { version: '1', createdAt: time.now } as never, chains: [...THORCHAIN_CHAINS], flagged })
  const snapshot = { ...source, info: () => ({ version: '1', createdAt: time.now - 60_000 }) as never }
  const provider = createOzoneProvider({ snapshot, freshSnapshotMs: DEFAULT_SNAPSHOT_MAX_AGE_MS, secondOpinion: false, clock })
  const log = createScreeningLog({ dir, clock, maxDayBytes: DEFAULT_RECORD_MAX_DAY_BYTES, maxTotalBytes: DEFAULT_RECORD_MAX_TOTAL_BYTES })
  const warnings: string[] = []
  const screener = createScreener({
    provider, log, chains: THORCHAIN_CHAINS, strict: () => false, freshTtlMs: DEFAULT_FRESH_TTL_MS, recentTtlMs: DEFAULT_RECENT_TTL_MS,
    snapshotMaxAgeMs: DEFAULT_SNAPSHOT_MAX_AGE_MS, snapshotDegradedMaxAgeMs: DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS, exitsRequireFresh: false, clock, metrics, warn: line => warnings.push(line),
  })
  return { screener, log, metrics, warnings }
}
const lines = (dir: string, what: string) => readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name => {
  const file = join(dir, name)
  const size = statSync(file).size
  const descriptor = openSync(file, 'r')
  try {
    const read = (position: number, length: number) => {
      const chunk = Buffer.alloc(length)
      return chunk.subarray(0, readSync(descriptor, chunk, 0, length, position)).toString('utf8').split('\n')
    }
    return size <= 2 * 1024 * 1024 ? read(0, size) : [...read(0, 1024 * 1024), ...read(size - 1024 * 1024, 1024 * 1024)]
  } finally { closeSync(descriptor) }
}).filter(line => line.includes(what))
const withdraw = (node: TestNode, note: ReturnType<typeof owner.deposit>, recipient: string, expiry = proxy.height + 600) =>
  withMockProof(withdrawMessage(owner, proxy, note, { recipient, amount: 1n * RUNE, relayer: node.operator, expiry }).message, chainContextOf(proxy)).message
const pays = (...recipients: string[]) => recipients.map(to_address => ({ bank_send: { to_address, amount: [{ denom: 'rune', amount: '1' }] } }))
const dusted = async (node: TestNode) => {
  const account = createTestAccount(proxy.deployment, owner, 100 + nextAccount++, CHECKSUM)
  assert.equal((await post(node.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })).body.status, 'submitted')
  proxy.fund(account.address, 'rune', 100n * RUNE)
  await node.node.monitor.refresh()
  return account
}
const nonceOf = async (account: { address: string }) => (await proxy.chain.account(account.address))!.nonce

test('a signed flood stops at seven eighths of the record: nothing of it past there, the record is not full, and a withdraw, the reject voter and a held withdraw go on with their lines; the next UTC day signed calls are back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-signed-'))
  const time = { now: Date.UTC(2026, 9, 31, 1, 0, 0) }
  const flaggedAccount = createTestAccount(proxy.deployment, owner, 7, CHECKSUM)
  const { screener, log, metrics, warnings } = production(dir, time, [{ address: flaggedAccount.address, chain: 'THOR' }])
  const node = await startTestNode(proxy, { seed: 261, screener, holdPick: low => low, record: decision => log.append([decision]), limits: NO_ALLOWANCE })
  try {
    const [heldNote, plain, fundNote] = await deposited(node, 3)
    const input = owner.note(fundNote.rho, 'rune', fundNote.amount)
    const change = owner.change(input.nf, undefined, 'rune', 11n * RUNE)
    const fund = withMockProof({ fund: {
      nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
      account: flaggedAccount.address, denom: 'rune', amount: (9n * RUNE).toString(), create: flaggedAccount.fundParams([input.nf]), relayer: node.operator, expiry_height: proxy.height + 100,
    } }, chainContextOf(proxy))
    assert.equal((await post(node.base, '/relay', { msgs: [fund.message] })).body.status, 'submitted')
    const [flooder, patient] = [await dusted(node), await dusted(node)]
    // Held before the record fills: a call whose window ends first, and a withdrawal behind it.
    const heldCallPayee = thor20()
    const heldPayee = address(690)
    assert.equal((await post(node.base, '/relay', { msgs: [patient.callMessage(await nonceOf(patient), pays(heldCallPayee), proxy.height + 3_000)], hold: { max_blocks: 2_000 } })).body.status, 'held')
    await node.node.monitor.refresh()
    assert.equal((await post(node.base, '/relay', { msgs: [withdraw(node, heldNote, heldPayee, proxy.height + 3_600)], hold: { max_blocks: 3_000 } })).body.status, 'held')

    // Between the two shares a signed call still writes its line, where an attestation no longer does.
    const file = join(dir, dayName(time.now))
    sparse(file, DEFAULT_RECORD_MAX_DAY_BYTES / 4 * 3 + 1_000)
    await node.node.monitor.refresh()
    const between = thor20()
    const nonceBefore = await nonceOf(flooder)
    assert.equal((await post(node.base, '/relay', { msgs: [flooder.callMessage(nonceBefore, pays(between), proxy.height + 3_000)] })).body.status, 'submitted')
    assert.equal(lines(dir, between).length, 1)
    // What a flood left: seven eighths of the day bound, less less than a line. From here on only the route writes.
    sparse(file, DAY_SIGNED - 100)
    await node.node.monitor.refresh()
    const nonce = await nonceOf(flooder)
    for (const extra of [{}, { hold: { max_blocks: 3_000 } }]) {
      for (let relay = 0; relay < 6; relay++) {
        const refused = await post(node.base, '/relay', { msgs: [flooder.callMessage(nonce, pays(...Array.from({ length: 16 }, thor20)), proxy.height + 3_000)], ...extra })
        assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [503, 'RELAY_UNAVAILABLE', 'screening_unavailable'], JSON.stringify(refused.body))
      }
    }
    assert.equal(statSync(file).size, DAY_SIGNED - 100, 'the flood wrote nothing past seven eighths')
    assert.equal(await nonceOf(flooder), nonce)
    // The record is not full, screening is not unavailable: that is only the hard bound, and an eighth of the day is left.
    assert.equal(screener.mode(), 'ozone')
    assert.equal(screener.canServe(), true)
    assert.equal(screener.describe().record_full, undefined)
    const { counters } = metrics.flush()
    assert.ok((counters['screening.record_reserve.day'] ?? 0) >= 12, JSON.stringify(counters))
    assert.equal(counters['screening.record_full.day'], undefined)
    assert.equal(warnings.filter(line => line.includes('signed calls at seven eighths')).length, 1, 'one line an hour')
    // An attestation stopped a good while before.
    proxy.advance(1)
    await node.node.monitor.refresh()
    const attest = await post(node.base, '/attest/deposit', { depositor: thor20(), denom: 'rune', amount: '1', inner: toHex(randomBytes(32)) })
    assert.deepEqual([attest.status, attest.body.kind], [503, 'screening_unavailable'], JSON.stringify(attest.body))

    // An honest withdraw to a new recipient: relayed, on the record, past where the flood stopped.
    const payee = address(691)
    await node.node.monitor.refresh()
    const answer = await post(node.base, '/relay', { msgs: [withdraw(node, plain, payee)] })
    assert.equal(answer.body.status, 'submitted', JSON.stringify(answer.body))
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
    assert.equal(lines(dir, payee).length, 1)
    assert.ok(statSync(file).size > DAY_SIGNED, 'it used the last eighth')

    // The reject voter: the flagged account's waiting return gets its vote, recorded first.
    await node.node.monitor.refresh()
    assert.equal((await post(node.base, '/relay', { msgs: [flaggedAccount.returnMessage(0, [{ k: 0, denom: 'rune', amount: 2n * RUNE }], proxy.height + 100)] })).body.status, 'submitted')
    const waiting = proxy.state.pending[proxy.state.pending.length - 1]
    await node.node.monitor.refresh()
    assert.equal(await node.node.rejectVoter!.tick(), 'checked')
    assert.equal(proxy.state.pending.includes(waiting), false, 'refused by its vote')
    assert.deepEqual(lines(dir, '"vote":').map(line => JSON.parse(line).vote.outcome), ['decided', 'cast'])

    // Past the fresh verdicts the held call cannot write its lines, and stops only itself: the withdrawal behind it screens anew, on the last eighth, and lands.
    time.now += 11 * 60_000
    proxy.advance(10)
    await node.node.monitor.refresh()
    assert.equal(await node.node.holds.tick(), 1)
    assert.equal(proxy.balance(heldPayee, 'rune'), 1n * RUNE, 'not held up by the call before it')
    assert.equal(lines(dir, heldPayee).length, 2, 'at intake and at the send')
    assert.equal(proxy.balance(heldCallPayee, 'rune'), 0n)
    assert.equal(lines(dir, heldCallPayee).length, 1, 'at intake only')
    assert.equal(node.node.holds.size(), 1, 'it stays, inside its window')

    // The next UTC day: the call goes out, and new signed calls are relayed.
    time.now = Date.UTC(2026, 10, 1, 0, 0, 5)
    assert.equal(screener.mode(), 'ozone')
    proxy.advance(20)
    await node.node.monitor.refresh()
    assert.equal(await node.node.holds.tick(), 1)
    assert.equal(proxy.balance(heldCallPayee, 'rune'), 1n)
    await node.node.monitor.refresh()
    const fresh = thor20()
    assert.equal((await post(node.base, '/relay', { msgs: [flooder.callMessage(nonce, pays(fresh), proxy.height + 100)] })).body.status, 'submitted')
    assert.equal(proxy.balance(fresh, 'rune'), 1n)
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('more held calls in front of a withdrawal than one look passes over: it is sent within a few ticks, and they stay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-signed-'))
  const time = { now: Date.UTC(2026, 9, 31, 2, 0, 0) }
  const { screener, log } = production(dir, time)
  const node = await startTestNode(proxy, { seed: 263, screener, holdPick: low => low, record: decision => log.append([decision]), limits: NO_ALLOWANCE, cranks: false } as never)
  try {
    const [note] = await deposited(node, 1)
    const calls = await Promise.all(Array.from({ length: 10 }, () => dusted(node)))
    for (const account of calls) {
      const answer = await post(node.base, '/relay', { msgs: [account.callMessage(await nonceOf(account), pays(thor20()), proxy.height + 3_000)], hold: { max_blocks: 1_000 } })
      assert.equal(answer.body.status, 'held', JSON.stringify(answer.body))
    }
    const payee = address(692)
    await node.node.monitor.refresh()
    assert.equal((await post(node.base, '/relay', { msgs: [withdraw(node, note, payee, proxy.height + 3_600)], hold: { max_blocks: 3_000 } })).body.status, 'held')
    sparse(join(dir, dayName(time.now)), DAY_SIGNED - 100)
    time.now += 11 * 60_000
    proxy.advance(1)
    await node.node.monitor.refresh()
    assert.equal(await node.node.holds.tick(), 0, 'eight looks, and the tick ends')
    assert.equal(proxy.balance(payee, 'rune'), 0n)
    assert.equal(await node.node.holds.tick(), 1, 'the next tick passes the other two and sends it')
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
    assert.equal(node.node.holds.size(), 10)
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('at its send a held call is simulated before its screen: one that can no longer land writes nothing and leaves; a simulation without an answer has sent nothing and it stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-signed-'))
  const time = { now: Date.UTC(2026, 9, 31, 3, 0, 0) }
  const { screener, log } = production(dir, time)
  const node = await startTestNode(proxy, { seed: 265, screener, holdPick: low => low, record: decision => log.append([decision]), limits: NO_ALLOWANCE })
  try {
    const account = await dusted(node)
    const nonce = await nonceOf(account)
    const [dead, other] = [thor20(), thor20()]
    assert.equal((await post(node.base, '/relay', { msgs: [account.callMessage(nonce, pays(dead), proxy.height + 3_000)], hold: { max_blocks: 2_000 } })).body.status, 'held')
    assert.equal(lines(dir, dead).length, 1)
    // Another of its calls lands at that nonce: the held one can no longer land.
    proxy.execute(node.relayer, [account.callMessage(nonce, pays(other), proxy.height + 100)])
    assert.equal(await nonceOf(account), nonce + 1)
    time.now += 11 * 60_000
    proxy.advance(1)
    await node.node.monitor.refresh()
    assert.equal(await node.node.holds.tick(), 0)
    assert.equal(node.node.holds.size(), 0, 'a chain\'s refusal ends the hold')
    assert.equal(lines(dir, dead).length, 1, 'nothing written at its send')

    // No answer from the chain: no try used up, nothing written, and it goes out once the chain answers.
    const paid = thor20()
    assert.equal((await post(node.base, '/relay', { msgs: [account.callMessage(nonce + 1, pays(paid), proxy.height + 3_000)], hold: { max_blocks: 2_000 } })).body.status, 'held')
    const submitter = node.node.relayDeps.submitter as { simulate: (...args: unknown[]) => Promise<void> }
    const real = submitter.simulate
    submitter.simulate = async () => { throw new Error('no answer') }
    time.now += 11 * 60_000
    proxy.advance(1)
    await node.node.monitor.refresh()
    assert.equal(await node.node.holds.tick(), 0)
    assert.equal(node.node.holds.size(), 1)
    assert.equal(lines(dir, paid).length, 1)
    submitter.simulate = real
    proxy.advance(20)
    await node.node.monitor.refresh()
    assert.equal(await node.node.holds.tick(), 1)
    assert.equal(proxy.balance(paid, 'rune'), 1n)
    assert.equal(lines(dir, paid).length, 2, 'at intake and at the send')
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a client\'s daily allowance of signed targets: past it 429 BUSY, kind call_allowance, with no line and nothing held; a forged call costs none of it; a withdraw is not counted', async () => {
  assert.deepEqual([DEFAULT_CALL_TARGETS_PER_CLIENT_PER_DAY, DEFAULT_CALL_TARGETS_PER_NETWORK_PER_DAY], [1_000, 4_000])
  const dir = mkdtempSync(join(tmpdir(), 'hops-signed-'))
  const time = { now: Date.now() }
  const { screener, log } = production(dir, time)
  const node = await startTestNode(proxy, { seed: 267, screener, holdPick: low => low, record: decision => log.append([decision]),
    limits: { callTargetsPerClientPerDay: 20, callTargetsPerNetworkPerDay: 20 } })
  try {
    const [note] = await deposited(node, 1)
    const account = await dusted(node)
    const call = async (count: number, extra: Record<string, unknown> = {}) => {
      await node.node.monitor.refresh()
      return post(node.base, '/relay', { msgs: [account.callMessage(await nonceOf(account), pays(...Array.from({ length: count }, thor20)), proxy.height + 100)], ...extra })
    }
    // A forged call ends at its dry run and costs nothing.
    const signed = account.callMessage(await nonceOf(account), pays(thor20()), proxy.height + 100)
    for (let forged = 0; forged < 10; forged++) {
      const answer = await post(node.base, '/relay', { msgs: [{ account_call: { ...signed.account_call, signature: Buffer.alloc(7_856, 9).toString('base64') } }] })
      assert.equal(answer.status, 409, JSON.stringify(answer.body))
    }
    assert.equal((await call(16)).body.status, 'submitted')
    assert.equal((await call(3)).body.status, 'submitted')
    assert.equal((await call(1)).body.status, 'submitted', 'the twentieth')
    const file = join(dir, dayName(time.now))
    const size = statSync(file).size
    for (const extra of [{}, { hold: { max_blocks: 50 } }]) {
      const refused = await call(16, extra)
      assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [429, 'BUSY', 'call_allowance'], JSON.stringify(refused.body))
      assert.equal(refused.headers.get('retry-after'), '600')
    }
    assert.equal(statSync(file).size, size, 'no line')
    assert.equal(node.node.holds.size(), 0, 'nothing held')
    assert.equal(node.metrics.flush().counters['hops.relay.call_allowance_spent'], 2)
    // What a proof carries is not counted: a new line costs a new proof.
    const payee = address(693)
    await node.node.monitor.refresh()
    assert.equal((await post(node.base, '/relay', { msgs: [withdraw(node, note, payee)] })).body.status, 'submitted')
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('both signed variants keep to seven eighths, the attest routes to three quarters, and everything else has the whole bound; none of them marks the record full', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-signed-'))
  try {
    const log = createScreeningLog({ dir, maxDayBytes: 80_000, maxTotalBytes: 160_000 })
    const line = (seed: number) => ({ address: address(2_000 + seed), chain: 'THOR', purposes: ['call_bank_recipient'], result: 'clean' as const, basis: 'ozone_online' as const })
    let seed = 0
    const screen = async () => { log.append([line(++seed)]) }
    const fillUntilRefused = async (write: () => Promise<void>) => {
      for (;;) {
        try { await write() } catch (error) { return error }
      }
    }
    const size = () => readdirSync(dir).reduce((total, name) => total + statSync(join(dir, name)).size, 0)
    const attest = await fillUntilRefused(async () => { outsideRecordReserve(() => log.append([line(++seed)]), ATTEST_RECORD_SHARE) })
    assert.ok(attest instanceof ScreeningRecordFullError && attest.reserve && attest.bound === 'day', String(attest))
    assert.ok(size() <= 60_000 && size() > 59_000, String(size()))
    for (const variant of ['account_call', 'agent_execute']) {
      const before = size()
      const signed = await fillUntilRefused(() => screenRelayed(screen, [{ variant, body: {} } as unknown as ParsedExecuteMsg]))
      assert.ok(signed instanceof ScreeningRecordFullError && signed.reserve && signed.bound === 'day', `${variant} ${signed}`)
      assert.ok(size() <= 70_000 && size() > 69_000, `${variant} ${size()}`)
      if (variant === 'account_call') assert.ok(size() > before)
    }
    assert.equal(log.full?.(), undefined)
    const other = await fillUntilRefused(() => screenRelayed(screen, [{ variant: 'withdraw', body: {} } as unknown as ParsedExecuteMsg]))
    assert.ok(other instanceof ScreeningRecordFullError && !other.reserve && other.bound === 'day', String(other))
    assert.ok(size() <= 80_000 && size() > 79_000, String(size()))
    assert.equal(log.full?.(), 'day')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
