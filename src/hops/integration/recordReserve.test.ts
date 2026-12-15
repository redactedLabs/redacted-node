import assert = require('node:assert/strict')
import test = require('node:test')

import { randomBytes } from 'node:crypto'
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'
import express = require('express')

import { createScreeningLog, DEFAULT_RECORD_MAX_DAY_BYTES, DEFAULT_RECORD_MAX_TOTAL_BYTES } from '../../v2/screening/log'
import { createOzoneProvider, ScreeningQuery } from '../../v2/screening/provider'
import { createScreener, DEFAULT_FRESH_TTL_MS, DEFAULT_RECENT_TTL_MS, DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS, DEFAULT_SNAPSHOT_MAX_AGE_MS, THORCHAIN_CHAINS } from '../../v2/screening/screener'
import { staticSnapshotSource } from '../../v2/screening/snapshot'
import { DEFAULT_ATTEST_PER_CLIENT_PER_DAY, DEFAULT_ATTEST_PER_NETWORK_PER_DAY } from '../api/router'
import { toHex } from '../primitives/bytes'
import { createTestAccount, createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, ownFundsTable, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-75 (14), the recheck of release B, round 3: an anonymous flood of the attest routes filled the screening record's day bound, and then exits, held sends and the reject
// voter stopped until the next UTC day. The record keeps its last quarter for them. Run as the verifier ran it: the production screener and bounds, sparse files for the flood's
// earlier requests, every further line through the route.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 30 })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 111), d: Buffer.alloc(32, 112), home: address(580), rescue: address(581) })
const depositor = address(584)
let nextCounter = 0
const deposited = async (through: { base: string }, count: number, amount = 20n * RUNE) =>
  depositThrough(proxy, through.base, depositor, Array.from({ length: count }, () => owner.deposit(nextCounter++, 'rune', amount)))
test.before(() => { proxy.fund(depositor, 'rune', 100_000n * RUNE) })

const DAY_SOFT = DEFAULT_RECORD_MAX_DAY_BYTES / 4 * 3
const TOTAL_SOFT = DEFAULT_RECORD_MAX_TOTAL_BYTES / 4 * 3
const thor20 = () => toBech32('thor', randomBytes(20))
const thor32 = () => toBech32('thor', randomBytes(32))
const dayName = (time: number) => `screening-${new Date(time).toISOString().slice(0, 10)}.jsonl`
const sparse = (path: string, size: number) => {
  const descriptor = openSync(path, 'a', 0o600)
  ftruncateSync(descriptor, size)
  closeSync(descriptor)
}

/** As src/hops/main.ts builds it: snapshot first, no second opinion, its bounds and chains. */
const production = (dir: string, time: { now: number }, flagged: ScreeningQuery[] = []) => {
  const clock = () => time.now
  const source = staticSnapshotSource({ info: { version: '1', createdAt: time.now } as never, chains: [...THORCHAIN_CHAINS], flagged })
  const snapshot = { ...source, info: () => ({ version: '1', createdAt: time.now - 60_000 }) as never }
  const provider = createOzoneProvider({ snapshot, freshSnapshotMs: DEFAULT_SNAPSHOT_MAX_AGE_MS, secondOpinion: false, clock })
  const log = createScreeningLog({ dir, clock, maxDayBytes: DEFAULT_RECORD_MAX_DAY_BYTES, maxTotalBytes: DEFAULT_RECORD_MAX_TOTAL_BYTES })
  const screener = createScreener({
    provider, log, chains: THORCHAIN_CHAINS, strict: () => false, freshTtlMs: DEFAULT_FRESH_TTL_MS, recentTtlMs: DEFAULT_RECENT_TTL_MS,
    snapshotMaxAgeMs: DEFAULT_SNAPSHOT_MAX_AGE_MS, snapshotDegradedMaxAgeMs: DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS, exitsRequireFresh: false, clock,
  })
  return { screener, log }
}
const flood = async (node: TestNode, depositor = thor20()) => {
  // A node signs four roots a block, and this mock's blocks move only when told.
  proxy.advance(1)
  await node.node.monitor.refresh()
  return post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: '1', inner: toHex(randomBytes(32)) })
}
const withdraw = (node: TestNode, note: ReturnType<typeof owner.deposit>, recipient: string, expiry = proxy.height + 600) =>
  withMockProof(withdrawMessage(owner, proxy, note, { recipient, amount: 1n * RUNE, relayer: node.operator, expiry }).message, chainContextOf(proxy)).message
/** The lines that name `what`; of a flooded file its head and its tail, which is all that was really written (the rest is the sparse stretch). */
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

test('the flood reaches the reserve through the route, and stops there: deposit attestations end, an exit, a held send and the reject voter go on, each with its line on the record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-reserve-'))
  const time = { now: Date.UTC(2026, 9, 31, 1, 0, 0) }
  const account = createTestAccount(proxy.deployment, owner, 7, CHECKSUM)
  const { screener, log } = production(dir, time, [{ address: account.address, chain: 'THOR' }])
  const node = await startTestNode(proxy, { seed: 251, screener, holdPick: low => low, record: decision => log.append([decision]) })
  try {
    const [heldNote, plain, fundNote] = await deposited(node, 3)
    // A flagged Spending account with third-party money that will wait in the admission window: only this node's vote refuses it.
    const input = owner.note(fundNote.rho, 'rune', fundNote.amount)
    const change = owner.change(input.nf, undefined, 'rune', 11n * RUNE)
    const fund = withMockProof({ fund: {
      nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
      account: account.address, denom: 'rune', amount: (9n * RUNE).toString(), create: account.fundParams([input.nf]), relayer: node.operator, expiry_height: proxy.height + 100,
    } }, chainContextOf(proxy))
    assert.equal((await post(node.base, '/relay', { msgs: [fund.message] })).body.status, 'submitted')
    const heldPayee = address(590)
    await node.node.monitor.refresh()
    assert.equal((await post(node.base, '/relay', { msgs: [withdraw(node, heldNote, heldPayee, proxy.height + 3_600)], hold: { max_blocks: 3_000 } })).body.status, 'held')

    // What about 73,000 earlier requests left: three quarters of the day bound, less a little. From here on only the route writes.
    const file = join(dir, dayName(time.now))
    sparse(file, DAY_SOFT - 5_000)
    let last: Awaited<ReturnType<typeof flood>> | undefined
    let answered = 0
    for (let request = 0; request < 12; request++) {
      last = await flood(node)
      if (last.status !== 200) break
      answered++
    }
    assert.ok(answered >= 1, 'it took lines up to there')
    assert.deepEqual([last!.status, last!.body.code, last!.body.kind], [503, 'ATTESTATION_UNAVAILABLE', 'screening_unavailable'], JSON.stringify(last!.body))
    // A 32-byte address has no twins: one request, one short line, up to the last that fits.
    do last = await flood(node, thor32()); while (last.status === 200)
    assert.equal(last.status, 503)
    assert.ok(statSync(file).size <= DAY_SOFT, 'nothing of it past three quarters')
    assert.ok(DAY_SOFT - statSync(file).size < 400, `room for no further line: ${DAY_SOFT - statSync(file).size}`)
    // Screening is not unavailable: that is only the hard bound, and it is a quarter of the day away.
    assert.equal(screener.mode(), 'ozone')
    assert.equal(screener.canServe(), true)
    assert.equal(screener.describe().record_full, undefined)

    // An honest withdraw to a new recipient: relayed, and on the record.
    const payee = address(591)
    await node.node.monitor.refresh()
    const answer = await post(node.base, '/relay', { msgs: [withdraw(node, plain, payee)] })
    assert.equal(answer.body.status, 'submitted', JSON.stringify(answer.body))
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
    assert.equal(lines(dir, payee).length, 1)
    assert.ok(statSync(file).size > DAY_SOFT, 'it used the reserve')
    // The flood is still refused, and writes nothing.
    const size = statSync(file).size
    assert.equal((await flood(node)).status, 503)
    assert.equal(statSync(file).size, size)

    // The reject voter: the flagged account's waiting return gets its vote, recorded first.
    await node.node.monitor.refresh()
    assert.equal((await post(node.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: 2n * RUNE }], proxy.height + 100)] })).body.status, 'submitted')
    const waiting = proxy.state.pending[proxy.state.pending.length - 1]
    await node.node.monitor.refresh()
    assert.equal(await node.node.rejectVoter!.tick(), 'checked')
    assert.equal(proxy.state.pending.includes(waiting), false, 'refused by its vote')
    const votes = lines(dir, '"vote":').map(line => JSON.parse(line).vote.outcome)
    assert.deepEqual(votes, ['decided', 'cast'])

    // The held message, past the fresh verdict: it screens anew, on the reserve, and lands.
    time.now += 11 * 60_000
    proxy.advance(10)
    await node.node.monitor.refresh()
    assert.equal(await node.node.holds.tick(), 1)
    assert.equal(proxy.balance(heldPayee, 'rune'), 1n * RUNE)
    assert.equal(lines(dir, heldPayee).length, 2, 'at intake and at the send')

    // The next UTC day: deposit attestations are back.
    time.now = Date.UTC(2026, 10, 1, 0, 0, 5)
    assert.equal((await flood(node)).status, 200)
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the hard bound stays what it was: the reserve used up, nothing new can be recorded, an exit is refused and screening is unavailable until the next UTC day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-reserve-'))
  const time = { now: Date.UTC(2026, 9, 31, 1, 0, 0) }
  const { screener } = production(dir, time)
  const node = await startTestNode(proxy, { seed: 253, screener })
  try {
    const [note] = await deposited(node, 1)
    await node.node.monitor.refresh()
    sparse(join(dir, dayName(time.now)), DEFAULT_RECORD_MAX_DAY_BYTES - 10)
    const refused = await post(node.base, '/relay', { msgs: [withdraw(node, note, address(592))] })
    assert.deepEqual([refused.status, refused.body.kind], [503, 'screening_unavailable'], JSON.stringify(refused.body))
    assert.equal(screener.mode(), 'unavailable')
    assert.equal(screener.describe().record_full, 'day')
    time.now = Date.UTC(2026, 10, 1, 0, 0, 5)
    assert.equal(screener.mode(), 'ozone')
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the total bound: a flood over 16 days ends at three quarters of it, so exits go on past that; archiving whole days brings attestations back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-reserve-'))
  const start = Date.UTC(2026, 9, 31, 1, 0, 0)
  const time = { now: start }
  // Each day a flood ends at the day's soft bound: 16 of them reach the soft total bound.
  for (let day = 1; day <= 16; day++) sparse(join(dir, dayName(start - day * 86_400_000)), DAY_SOFT)
  assert.ok(16 * DAY_SOFT >= TOTAL_SOFT)
  const { screener } = production(dir, time)
  const node = await startTestNode(proxy, { seed: 255, screener })
  try {
    const answer = await flood(node)
    assert.deepEqual([answer.status, answer.body.kind], [503, 'screening_unavailable'], JSON.stringify(answer.body))
    assert.equal(screener.canServe(), true)
    assert.equal(screener.describe().record_full, undefined)

    const other = await startTestNode(proxy, { seed: 257 })
    try {
      const [spendable] = await deposited(other, 1)
      await node.node.monitor.refresh()
      const payee = address(593)
      const paid = await post(node.base, '/relay', { msgs: [withdraw(node, spendable, payee)] })
      assert.equal(paid.body.status, 'submitted', JSON.stringify(paid.body))
      assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
    } finally { await other.close() }

    // Whole days archived, a minute on.
    mkdirSync(join(dir, 'archive'))
    for (const name of readdirSync(dir).filter(item => item.endsWith('.jsonl') && item !== dayName(time.now))) renameSync(join(dir, name), join(dir, 'archive', name))
    time.now += 61_000
    assert.equal((await flood(node)).status, 200)
  } finally {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the daily allowance: a client gets so many attestations a day, counted at the screen, then 429 BUSY with no line; a bad request and a refusal before the screen cost nothing; the routes share it', async () => {
  assert.deepEqual([DEFAULT_ATTEST_PER_CLIENT_PER_DAY, DEFAULT_ATTEST_PER_NETWORK_PER_DAY], [100, 400])
  const dir = mkdtempSync(join(tmpdir(), 'hops-reserve-'))
  const time = { now: Date.now() }
  const { screener, log } = production(dir, time)
  const own = ownFundsTable(proxy)
  const node = await startTestNode(proxy, { seed: 259, screener, ownFunds: own.source, accounting: screenedTable(proxy).accounting, record: decision => log.append([decision]), limits: { attestPerClientPerDay: 3, attestPerNetworkPerDay: 3 } })
  const other = await startTestNode(proxy, { seed: 260 })
  try {
    const [seen, input] = await deposited(other, 2, 60n * RUNE)
    const account = createTestAccount(proxy.deployment, owner, 8, CHECKSUM)
    const change = owner.change(input.nf, undefined, 'rune', 30n * RUNE)
    const fund = withMockProof({ fund: {
      nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
      account: account.address, denom: 'rune', amount: (30n * RUNE).toString(), create: account.fundParams([input.nf]), relayer: other.operator, expiry_height: proxy.height + 100,
    } }, chainContextOf(proxy))
    assert.equal((await post(other.base, '/relay', { msgs: [fund.message] })).body.status, 'submitted')
    own.set(account.address, 'rune', 30n * RUNE)
    await node.node.monitor.refresh()
    const ask = () => {
      proxy.advance(1)
      return post(node.base, '/attest/deposit', { depositor: thor20(), denom: 'rune', amount: '1', inner: toHex(randomBytes(32)) })
    }
    const slot = { k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }
    // What ends before the screen costs nothing: a request that does not parse, an inner the chain has seen, an account of another nonce.
    assert.equal((await post(node.base, '/attest/deposit', { depositor: 'nope' })).status, 400)
    assert.equal((await post(node.base, '/attest/return', { account: 'nope' })).status, 400)
    assert.equal((await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: '1', inner: toHex(seen.inner) })).body.code, 'INNER_SEEN')
    assert.equal((await post(node.base, '/attest/return', { account: account.address, account_nonce: 9, slots: [slot] })).body.code, 'BAD_NONCE')
    // Three from one client, over the three routes.
    assert.equal((await ask()).status, 200)
    proxy.advance(1)
    assert.equal((await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots: [slot] })).status, 200)
    proxy.advance(1)
    const screened = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] })
    assert.equal(screened.status, 200, JSON.stringify(screened.body))
    const file = join(dir, dayName(time.now))
    const size = statSync(file).size
    for (const [path, body] of [
      ['/attest/deposit', { depositor: thor20(), denom: 'rune', amount: '1', inner: toHex(randomBytes(32)) }],
      ['/attest/return', { account: account.address, account_nonce: 0, slots: [slot] }],
      ['/attest/screened-return', { account: account.address, account_nonce: 0, slots: [slot] }],
    ] as const) {
      const refused = await post(node.base, path, body)
      assert.deepEqual([refused.status, refused.body.code, refused.body.kind, refused.headers.get('retry-after')], [429, 'BUSY', 'attest_allowance', '600'], JSON.stringify(refused.body))
    }
    assert.equal(statSync(file).size, size, 'no line')
    const { counters } = node.metrics.flush()
    assert.deepEqual([counters['hops.attest.deposit.allowance_spent'], counters['hops.attest.return.allowance_spent'], counters['hops.attest.screened_return.allowance_spent']], [1, 1, 1])
  } finally {
    await node.close()
    await other.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the third attest route stays out of the reserve too: a screened-return leaf stops at three quarters, with no line, and the record is not full', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-reserve-'))
  const time = { now: Date.now() }
  const { screener, log } = production(dir, time)
  const own = ownFundsTable(proxy)
  const node = await startTestNode(proxy, { seed: 263, screener, ownFunds: own.source, accounting: screenedTable(proxy).accounting, record: decision => log.append([decision]) })
  const other = await startTestNode(proxy, { seed: 264 })
  try {
    const [input] = await deposited(other, 1, 60n * RUNE)
    const account = createTestAccount(proxy.deployment, owner, 9, CHECKSUM)
    const change = owner.change(input.nf, undefined, 'rune', 30n * RUNE)
    const fund = withMockProof({ fund: {
      nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
      account: account.address, denom: 'rune', amount: (30n * RUNE).toString(), create: account.fundParams([input.nf]), relayer: other.operator, expiry_height: proxy.height + 100,
    } }, chainContextOf(proxy))
    assert.equal((await post(other.base, '/relay', { msgs: [fund.message] })).body.status, 'submitted')
    await node.node.monitor.refresh()
    const file = join(dir, dayName(time.now))
    sparse(file, DAY_SOFT - 100)
    const body = { account: account.address, account_nonce: 0, slots: [{ k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (10n * RUNE).toString() }] }
    const refused = await post(node.base, '/attest/screened-return', body)
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [503, 'ATTESTATION_UNAVAILABLE', 'screening_unavailable'], JSON.stringify(refused.body))
    assert.equal(statSync(file).size, DAY_SOFT - 100, 'no line')
    assert.equal(screener.describe().record_full, undefined)
  } finally {
    await node.close()
    await other.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the daily allowance: an IPv6 network pays together, each IPv4 address on its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-reserve-'))
  const time = { now: Date.now() }
  const { screener } = production(dir, time)
  const node = await startTestNode(proxy, { seed: 261, screener, limits: { attestPerClientPerMinute: 1_000, attestPerClientPerDay: 3, attestPerNetworkPerDay: 4 } })
  const app = express()
  app.set('trust proxy', true)
  app.use('/hops/v1', node.node.router)
  const server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hops/v1`
  try {
    await node.node.monitor.refresh()
    const from = async (client: string) => {
      proxy.advance(1)
      await node.node.monitor.refresh()
      const response = await fetch(`${base}/attest/deposit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': client },
        body: JSON.stringify({ depositor: thor20(), denom: 'rune', amount: '1', inner: toHex(randomBytes(32)) }) })
      return [response.status, ((await response.json()) as { kind?: string }).kind]
    }
    const v6 = (subnet: number) => `2001:db8:1:${subnet.toString(16)}::1`
    for (let subnet = 0; subnet < 4; subnet++) assert.deepEqual(await from(v6(subnet)), [200, undefined], `the /64 ${subnet}`)
    assert.deepEqual(await from(v6(4)), [429, 'attest_allowance'], 'a fifth of the same /48')
    assert.deepEqual(await from('2001:db8:2::1'), [200, undefined], 'another /48')
    for (let request = 0; request < 3; request++) assert.deepEqual(await from('198.51.100.7'), [200, undefined])
    assert.deepEqual(await from('198.51.100.7'), [429, 'attest_allowance'])
    assert.deepEqual(await from('198.51.100.8'), [200, undefined])
  } finally {
    await new Promise(resolve => server.close(resolve))
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
