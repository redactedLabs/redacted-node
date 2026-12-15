import assert = require('node:assert/strict')
import test = require('node:test')

import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { createScreeningLog, ScreeningRecordFullError } from '../../v2/screening/log'
import { createOzoneProvider } from '../../v2/screening/provider'
import { createScreener, Screener, THORCHAIN_CHAINS } from '../../v2/screening/screener'
import { staticSnapshotSource } from '../../v2/screening/snapshot'
import { HOLD_STATUS_KEY_FILE, HoldSpendHeldError } from '../node/holds'
import { SIMULATION_REFUSED, SubmissionFailedError } from '../node/submitter'
import { toBase64, toHex } from '../primitives/bytes'
import { parseRelayMessage } from '../protocol/messages'
import { CONSENT_KIND_FUND, fundConsentDigest, KEY_FULL } from '../protocol/signed'
import { SLH_DSA_SHA2_128S } from '../primitives/slhdsa'
import { createTestAccount, createTestOwner, testSign, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, get, listScreener, post, startMock, startTestNode, TestNode } from '../testing/harness'

// The node's fixes from the review of release B (errata E-75, the findings' names in each test), against the mock proxy.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 51), d: Buffer.alloc(32, 52), home: address(180), rescue: address(181) })
const depositor = address(184)
let node: TestNode
let notes: ReturnType<typeof owner.deposit>[]
let nextCounter = 0

const deposited = async (through: TestNode, count: number, amount = 20n * RUNE) =>
  depositThrough(proxy, through.base, depositor, Array.from({ length: count }, () => owner.deposit(nextCounter++, 'rune', amount)))

test.before(async () => {
  proxy.fund(depositor, 'rune', 100_000n * RUNE)
  node = await startTestNode(proxy, { seed: 141 })
  notes = await deposited(node, 2)
})
test.after(async () => {
  await node?.close()
})

const heldWithdraw = (through: TestNode, note: ReturnType<typeof owner.deposit>, recipient: string, expiry = proxy.height + 3_600) =>
  withMockProof(withdrawMessage(owner, proxy, note, { recipient, amount: 1n * RUNE, relayer: through.operator, expiry }).message, chainContextOf(proxy))

test('node-0: nothing in the public GET /node moves when a hold is added or sent (no held, no held_bytes, no day counts of the sponsorship); the operator reads them in the metrics log', async () => {
  const before = (await get(node.base, '/node')).body.jobs
  assert.equal(before.held, undefined)
  assert.equal(before.held_bytes, undefined)
  const answer = await post(node.base, '/relay', { msgs: [heldWithdraw(node, notes[0], address(185)).message], hold: { max_blocks: 3_000 } })
  assert.equal(answer.body.status, 'held', JSON.stringify(answer.body))
  // A held creation takes a grant at once; the public answer must not date it either.
  const account = createTestAccount(proxy.deployment, owner, 1, CHECKSUM)
  const creation = await post(node.base, '/relay', { msgs: [{ create_account: { params: account.params } }], hold: { max_blocks: 3_000 } })
  assert.equal(creation.body.status, 'held', JSON.stringify(creation.body))
  const after = (await get(node.base, '/node')).body.jobs
  assert.equal(after.held, undefined)
  assert.equal(after.held_bytes, undefined)
  assert.deepEqual(after.sponsorship, before.sponsorship, 'the sponsorship shows its policy only')
  for (const field of ['sponsored', 'spent', 'feeless']) assert.equal(after.sponsorship[field], undefined, field)
  const { gauges } = node.metrics.flush()
  assert.equal(gauges['hops.holds.held'], 2)
  assert.ok(gauges['hops.holds.held_bytes'] > 0)
  assert.equal(gauges['hops.sponsorship.sponsored_today'], 1)
  assert.equal(gauges['hops.sponsorship.spent_today'], 1_000_000)
})

const call = (to: string) => [{ bank_send: { to_address: to, amount: [{ denom: 'rune', amount: '1000' }] } }]

test('node-1: a forged call is refused at intake by a dry run, before it takes a slot or a grant; a validly signed one is held and lands; a dry run without an answer refuses with a typed 429', async () => {
  const account = createTestAccount(proxy.deployment, owner, 2, CHECKSUM)
  assert.equal((await post(node.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })).body.status, 'submitted')
  proxy.fund(account.address, 'rune', 10n * RUNE)
  const size = node.node.holds.size()
  const signed = account.callMessage(0, call(address(186)), proxy.height + 3_000)
  // All-zero signature, at the account's public nonce: the node's own checks pass, the contract's would not.
  const forged = { account_call: { ...signed.account_call, signature: toBase64(new Uint8Array(SLH_DSA_SHA2_128S.sigBytes)) } }
  const before = proxy.state.txs.length
  const refused = await post(node.base, '/relay', { msgs: [forged], hold: { max_blocks: 3_000 } })
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [409, 'CHAIN_REFUSED', 'InvalidSignature'], JSON.stringify(refused.body))
  assert.equal(node.node.holds.size(), size, 'a forged message takes no slot')
  // A creation of an account that exists: its grant is not touched.
  const sponsored = node.node.relayDeps.sponsorship!.status().sponsored
  const copy = await post(node.base, '/relay', { msgs: [{ create_account: { params: account.params } }], hold: { max_blocks: 3_000 } })
  assert.deepEqual([copy.status, copy.body.code, copy.body.kind], [409, 'CHAIN_REFUSED', 'AccountExists'], JSON.stringify(copy.body))
  assert.equal(node.node.relayDeps.sponsorship!.status().sponsored, sponsored)
  assert.equal(proxy.state.txs.length, before, 'a dry run sends nothing')
  // WH-H17: each refusal is counted by its kind too.
  const refusals = node.metrics.flush().counters
  assert.deepEqual([refusals['hops.relay.refused.chain_refused'], refusals['hops.relay.refused.chain_refused.invalid_signature'],
    refusals['hops.relay.refused.chain_refused.account_exists']], [2, 1, 1])
  // No answer from the chain: nothing is held, and the client asks again.
  const submitter = node.node.relayDeps.submitter
  const simulate = submitter.simulate
  submitter.simulate = async () => { throw new Error('no answer') }
  const unknown = await post(node.base, '/relay', { msgs: [signed], hold: { max_blocks: 3_000 } })
  assert.deepEqual([unknown.status, unknown.body.code, unknown.body.kind], [429, 'BUSY', 'chain_unavailable'], JSON.stringify(unknown.body))
  submitter.simulate = simulate
  assert.equal(node.node.holds.size(), size)
  // The owner's own call is held (the dry run left no mark) and lands.
  const held = await post(node.base, '/relay', { msgs: [signed], hold: { max_blocks: 3_000 } })
  assert.equal(held.body.status, 'held', JSON.stringify(held.body))
  assert.equal(node.node.holds.size(), size + 1)
  assert.equal((await proxy.chain.account(account.address))!.nonce, 0)
  const start = proxy.height
  while (proxy.height <= start + 3_000 && proxy.balance(address(186), 'rune') === 0n) {
    await node.node.holds.tick()
    proxy.advance(10)
  }
  assert.equal(proxy.balance(address(186), 'rune'), 1_000n)
})

test('node-1: a message already held is not held twice, whichever proof bytes it came with: the client gets the hold it has; an unheld copy still goes out at once', async () => {
  const [note] = await deposited(node, 1)
  const first = heldWithdraw(node, note, address(187))
  const size = node.node.holds.size()
  const answer = await post(node.base, '/relay', { msgs: [first.message], hold: { max_blocks: 3_000 } })
  assert.equal(answer.body.status, 'held', JSON.stringify(answer.body))
  assert.equal(node.node.holds.size(), size + 1)
  proxy.advance(5)
  const again = await post(node.base, '/relay', { msgs: [first.message], hold: { max_blocks: 1_000 } })
  assert.deepEqual([again.status, again.body.status, again.body.submit_before], [200, 'held', answer.body.submit_before])
  assert.equal(again.body.submit_after, proxy.height, 'never the height it first arrived at')
  assert.equal(node.node.holds.size(), size + 1, 'one slot')
  // Other proof bytes for the same message are the same message (only one can land).
  const parsed = parseRelayMessage(first.message, 'msg')
  const otherProof = { vkId: 1, publicInputs: new Uint8Array(4), proof: new Uint8Array(8), kind: 'action' as const }
  assert.equal(node.node.holds.add({ entries: [{ message: parsed.message, proof: otherProof }] }, proxy.height, 1_000, undefined)?.duplicate, true)
  assert.equal(node.node.holds.size(), size + 1)
  // "Send now": the same message unheld goes out at once.
  assert.equal((await post(node.base, '/relay', { msgs: [first.message] })).body.status, 'submitted')
  assert.equal(proxy.balance(address(187), 'rune'), 1n * RUNE)
})

test('node-1: a client has a quota of live holds; a slot comes back when its hold leaves; another node is asked meanwhile', async () => {
  const small = await startTestNode(proxy, { seed: 142, holdPerClient: 2 })
  try {
    const parts = await deposited(small, 3)
    const ask = (index: number) => post(small.base, '/relay', { msgs: [heldWithdraw(small, parts[index], address(188 + index)).message], hold: { max_blocks: 20 } })
    assert.equal((await ask(0)).body.status, 'held')
    assert.equal((await ask(1)).body.status, 'held')
    const refused = await ask(2)
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [429, 'BUSY', 'hold_quota'], JSON.stringify(refused.body))
    assert.equal(refused.headers.get('retry-after'), '600')
    assert.equal(small.node.holds.size(), 2)
    proxy.advance(30)
    while (small.node.holds.size() > 0) await small.node.holds.tick()
    assert.equal((await ask(2)).body.status, 'held')
  } finally {
    await small.close()
  }
})

/** A node that sends each hold as soon as it may, so a test decides when (`holdPick`). */
const prompt = (seed: number, extra: Parameters<typeof startTestNode>[1] extends infer O ? Partial<O> : never = {}) => startTestNode(proxy, { seed, holdPick: low => low, ...extra })

test('node-2: a held creation whose balance or fee cannot be read is tried again, not dropped; only a reading drops it, and a drop does not count as submitted', async () => {
  const eager = await prompt(143)
  const balances = proxy.chain.balances
  try {
    const ask = async (index: number) => {
      const account = createTestAccount(proxy.deployment, owner, index, CHECKSUM)
      const answer = await post(eager.base, '/relay', { msgs: [{ create_account: { params: account.params } }], hold: { max_blocks: 1_000 } })
      assert.equal(answer.body.status, 'held', JSON.stringify(answer.body))
      return account
    }
    // One failed balance read: it stays, and lands on the next try.
    const first = await ask(10)
    proxy.chain.balances = async () => { throw new Error('no answer') }
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 1, 'kept')
    assert.equal(await proxy.chain.account(first.address), undefined)
    proxy.chain.balances = balances
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.ok(await proxy.chain.account(first.address), 'created on the next try')
    // No reading of the fee yet (a restart with the first monitor reading failed): the same.
    const second = await ask(11)
    const snapshot = eager.node.monitor.snapshot
    eager.node.monitor.snapshot = () => undefined
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 1)
    eager.node.monitor.snapshot = snapshot
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.ok(await proxy.chain.account(second.address))
    // A reading of the balance at the floor drops it: not sent, not counted as sent.
    eager.metrics.flush()
    const third = await ask(12)
    proxy.chain.balances = async () => new Map([['rune', 0n]])
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 0)
    assert.equal(await proxy.chain.account(third.address), undefined)
    const { counters } = eager.metrics.flush()
    assert.equal(counters['hops.holds.dropped_sponsorship'], 1)
    assert.equal(counters['hops.holds.submitted'], undefined)
  } finally {
    proxy.chain.balances = balances
    await eager.close()
  }
})

test('node-3: a payee listed during the hold is not paid: the screen runs again at the send, a listed payee ends the hold, a screen without an answer is tried again; also across a restart, with the operator\'s list on the record', async () => {
  const listed = new Set<string>()
  const answers = { unavailable: false }
  const screener: Screener = { ...listScreener(listed), screen: async (targets, options) => {
    if (answers.unavailable) throw new V2ScreeningUnavailableError()
    return listScreener(listed).screen(targets, options)
  } }
  const dir = mkdtempSync(join(tmpdir(), 'hops-review-holds-'))
  let eager = await prompt(144, { screener, holdDir: dir })
  try {
    const parts = await deposited(eager, 4)
    const hold = async (index: number, payee: string) => {
      const answer = await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, parts[index], payee).message], hold: { max_blocks: 3_000 } })
      assert.equal(answer.body.status, 'held', JSON.stringify(answer.body))
    }
    // Listed after intake: the send is refused, the hold is gone, nothing paid.
    await hold(0, address(190))
    listed.add(address(190))
    eager.metrics.flush()
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 0)
    assert.equal(proxy.balance(address(190), 'rune'), 0n)
    const { counters } = eager.metrics.flush()
    assert.equal(counters['hops.holds.refused_screen'], 1)
    assert.equal(counters['hops.holds.submitted'], undefined)
    // A screen that gets no answer is no refusal: the hold waits and lands.
    await hold(1, address(191))
    answers.unavailable = true
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 1)
    answers.unavailable = false
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.equal(proxy.balance(address(191), 'rune'), 1n * RUNE)
    // Across a restart: the operator lists a payee while the node is down; the restored hold is screened at its send, and the record says why.
    await hold(2, address(192))
    await eager.close()
    eager = await prompt(144, { screener, holdDir: dir, register: false, relayScreenExtraList: new Set([`THOR:${address(192)}`]) })
    assert.equal(await eager.node.holds.restore(), 1)
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 0)
    assert.equal(proxy.balance(address(192), 'rune'), 0n)
    assert.ok(eager.decisions.some(decision => decision.address === address(192) && decision.result === 'flagged' && decision.basis === 'operator_list'), 'on the screening record')
  } finally {
    await eager.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('node-4: a held creation that leaves unsent gives its grant back, with the hold store on (the service always runs it): refused at the send, or never stored; a held fund of an existing account is refused at intake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-review-grants-'))
  const eager = await prompt(145, { holdDir: dir })
  const sponsored = () => eager.node.relayDeps.sponsorship!.status().sponsored
  try {
    // Held, then "Send now": the copy creates the account, the held one is refused at its send and gives its grant back.
    const account = createTestAccount(proxy.deployment, owner, 20, CHECKSUM)
    const creation = { msgs: [{ create_account: { params: account.params } }] }
    assert.equal((await post(eager.base, '/relay', { ...creation, hold: { max_blocks: 1_000 } })).body.status, 'held')
    assert.equal(sponsored(), 1)
    assert.equal((await post(eager.base, '/relay', creation)).body.status, 'submitted')
    assert.equal(sponsored(), 2)
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 0)
    assert.equal(sponsored(), 1, 'the refused copy gave its grant back')
    assert.equal(eager.node.relayDeps.sponsorship!.status().spent, '1000000')
    // A store that cannot write answers a typed 429 (nothing was sent, the inputs are free) and keeps nothing of the grant.
    const other = createTestAccount(proxy.deployment, owner, 21, CHECKSUM)
    chmodSync(dir, 0o500)
    const refused = await post(eager.base, '/relay', { msgs: [{ create_account: { params: other.params } }], hold: { max_blocks: 1_000 } })
    chmodSync(dir, 0o700)
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [429, 'BUSY', 'hold_store'], JSON.stringify(refused.body))
    assert.equal(sponsored(), 1)
    // A held `fund` with `create` for an account that exists: its dry run refuses it before it takes a grant.
    const [note] = await deposited(eager, 1)
    const change = owner.change(note.nf, undefined, note.denom, note.amount - 1n * RUNE)
    const fund = withMockProof({ fund: {
      nullifiers: [toHex(note.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(note.nf)),
      account: account.address, denom: note.denom, amount: (1n * RUNE).toString(), create: account.fundParams([note.nf]), relayer: eager.operator, expiry_height: proxy.height + 3_000,
    } }, chainContextOf(proxy))
    const existing = await post(eager.base, '/relay', { msgs: [fund.message], hold: { max_blocks: 1_000 } })
    assert.deepEqual([existing.status, existing.body.code, existing.body.kind], [409, 'CHAIN_REFUSED', 'AccountExists'], JSON.stringify(existing.body))
    assert.equal(sponsored(), 1)
  } finally {
    await eager.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('node-5: a node whose THORNode is catching up sends no hold until it is current', async () => {
  const eager = await prompt(146)
  try {
    const [note] = await deposited(eager, 1)
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, note, address(193)).message], hold: { max_blocks: 1_000 } })).body.status, 'held')
    proxy.chain.syncInfo = async () => ({ catchingUp: true, latestBlockTimeMs: Date.now() })
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(proxy.balance(address(193), 'rune'), 0n)
    proxy.chain.syncInfo = async () => ({ catchingUp: false, latestBlockTimeMs: Date.now() })
    assert.equal(await eager.node.holds.tick(), 1)
    assert.equal(proxy.balance(address(193), 'rune'), 1n * RUNE)
  } finally {
    delete proxy.chain.syncInfo
    await eager.close()
  }
})

test('node-10: a second proof handed in at hold time stays with its node until its action is on chain, then the node passes it on by itself; a held action that never lands exposes nothing', async () => {
  const peersOfA: string[] = []
  const peersOfB: string[] = []
  const a = await prompt(147, { peers: () => peersOfA })
  const b = await prompt(148, { peers: () => peersOfB })
  peersOfA.push(b.base)
  peersOfB.push(a.base)
  const settle = () => new Promise(resolve => setTimeout(resolve, 100))
  try {
    const [note, other] = await deposited(a, 2, 100n * RUNE)
    const built = withMockProof(withdrawMessage(owner, proxy, note, { recipient: address(194), amount: 85n * RUNE, relayer: a.operator, expiry: proxy.height + 3_600 }).message, chainContextOf(proxy))
    assert.equal((await post(a.base, '/relay', { msgs: [built.message], hold: { max_blocks: 3_000 } })).body.status, 'held')
    assert.deepEqual([(await post(a.base, '/second-proof', built.secondProof)).body.accepted], [true])
    const path = `/second-proof/${built.secondProof.nullifier}`
    await settle()
    assert.ok(a.node.store.get(built.secondProof.nullifier), 'kept at once')
    assert.equal((await get(b.base, path)).status, 404, 'at no other node before it lands')
    await a.node.watcher!.tick()
    await settle()
    assert.equal((await get(b.base, path)).status, 404, 'the watcher finds no item yet')
    // A peer's copy before it lands (a client that asks another node, a node that does not wait) stops there too.
    const early = withMockProof(withdrawMessage(owner, proxy, other, { recipient: address(195), amount: 85n * RUNE, relayer: b.operator, expiry: proxy.height + 3_600 }).message, chainContextOf(proxy))
    assert.equal((await post(b.base, '/gossip/second-proof', early.secondProof)).body.accepted, true)
    await settle()
    assert.equal((await get(a.base, `/second-proof/${early.secondProof.nullifier}`)).status, 404)
    // It lands: the node's watcher passes it on, with no browser open.
    assert.equal(await a.node.holds.tick(), 1)
    assert.ok(proxy.state.queue.some(item => item.watch?.pi_digest === toHex(built.statement.piDigest)), 'queued and watched')
    assert.equal((await get(b.base, path)).status, 404)
    await a.node.watcher!.tick()
    await settle()
    const served = await get(b.base, path)
    assert.deepEqual([served.status, served.body.proof], [200, built.secondProof.proof])
    // Once: the next look sends nothing more, and B, which has it, does not challenge.
    const pushes = a.metrics.flush().counters['hops.gossip.push_ok']
    assert.equal(pushes, 1)
    await a.node.watcher!.tick()
    await settle()
    assert.equal(a.metrics.flush().counters['hops.gossip.push_ok'], undefined)
    await b.node.watcher!.tick()
    assert.equal(proxy.state.queue.find(item => item.watch?.pi_digest === toHex(built.statement.piDigest))!.watch!.challenge, null)
  } finally {
    await a.close()
    await b.close()
  }
})

test('proxy-3: a node the coming churn can take out holds only until before it, and says so in GET /node (the client asks for less, or at 0 picks another node); other nodes hold as long as asked', async () => {
  const mock = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
  const holder = createTestOwner(mock.deployment, { S: Buffer.alloc(32, 53), d: Buffer.alloc(32, 54), home: address(196), rescue: address(197) })
  mock.fund(depositor, 'rune', 1_000n * RUNE)
  const oldest = await startTestNode(mock, { seed: 149, activeSince: 1 })
  const younger = await startTestNode(mock, { seed: 150, activeSince: 50 })
  try {
    const fill = (index: number, active: boolean) => mock.addNode({ operator: address(200 + index), relayers: [], endpoint: 'https://x', attestVk: new Uint8Array(32), operatorVk: '00'.repeat(48), active, standby: !active, activeSince: 100, lastHeartbeat: mock.height + 200 })
    // Ready at the coming churns, as a node that keeps its heartbeats is.
    for (const through of [oldest, younger]) mock.node(through.operator)!.lastHeartbeat = mock.height + 200
    for (let index = 0; index < 8; index++) fill(index, true)
    fill(8, false)
    await oldest.node.actions.churn()
    const parts = await depositThrough(mock, younger.base, depositor, [0, 1, 2].map(counter => holder.deposit(counter, 'rune', 20n * RUNE)))
    await oldest.node.holds.tick()
    await oldest.node.monitor.refresh()
    const status = await mock.chain.churnStatus()
    const next = status!.next_churn_height
    const ask = (through: TestNode, index: number) => post(through.base, '/relay', {
      msgs: [withMockProof(withdrawMessage(holder, mock, parts[index], { recipient: address(198 + index), amount: 1n * RUNE, relayer: through.operator, expiry: mock.height + 3_600 }).message, chainContextOf(mock)).message],
      hold: { max_blocks: 3_500 } })
    // The oldest member: until 10 blocks before the churn.
    const shown = (await get(oldest.base, '/node')).body
    assert.equal(shown.max_hold_blocks, next - 10 - shown.height)
    const capped = await ask(oldest, 0)
    assert.deepEqual([capped.body.status, capped.body.submit_before], ['held', next - 10], JSON.stringify(capped.body))
    // A younger member: as long as asked.
    const free = await ask(younger, 1)
    assert.deepEqual([free.body.status, free.body.submit_before], ['held', mock.height + 3_500], JSON.stringify(free.body))
    assert.equal((await get(younger.base, '/node')).body.max_hold_blocks, 3_600)
    // Inside the margin: no new hold (a typed answer, 0 in GET /node), and what it holds has gone out by then.
    while (mock.height < next - 10) {
      await oldest.node.holds.tick()
      mock.advance(5)
    }
    await oldest.node.holds.tick()
    assert.equal(oldest.node.holds.size(), 0, 'sent before the churn')
    await oldest.node.monitor.refresh()
    assert.equal((await get(oldest.base, '/node')).body.max_hold_blocks, 0)
    const refused = await ask(oldest, 2)
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [429, 'BUSY', 'hold_churn'], JSON.stringify(refused.body))
    // An answer without a hold still goes out at once.
    assert.equal((await post(oldest.base, '/relay', { msgs: [withMockProof(withdrawMessage(holder, mock, parts[2], { recipient: address(198), amount: 1n * RUNE, relayer: oldest.operator, expiry: mock.height + 100 }).message, chainContextOf(mock)).message] })).body.status, 'submitted')
  } finally {
    await oldest.close()
    await younger.close()
  }
})

test('node-11: TooManyAccounts is per block, so a held creation it refuses is tried again inside the window; every other refusal by the chain stays final', async () => {
  const eager = await prompt(151)
  const submitter = eager.node.relayDeps.submitter
  const submit = submitter.submit
  try {
    const account = createTestAccount(proxy.deployment, owner, 30, CHECKSUM)
    assert.equal((await post(eager.base, '/relay', { msgs: [{ create_account: { params: account.params } }], hold: { max_blocks: 1_000 } })).body.status, 'held')
    let refusals = 0
    submitter.submit = async (messages, options) => {
      refusals++
      if (refusals === 1) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, 'failed to execute message; TooManyAccounts: more than 16 accounts in this block')
      return submit(messages, options)
    }
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 1, 'kept for the next try')
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.ok(await proxy.chain.account(account.address))
    // Any other refusal: gone.
    const other = createTestAccount(proxy.deployment, owner, 31, CHECKSUM)
    assert.equal((await post(eager.base, '/relay', { msgs: [{ create_account: { params: other.params } }], hold: { max_blocks: 1_000 } })).body.status, 'held')
    submitter.submit = async () => { throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, 'failed to execute message; NotActiveNode: not an active node') }
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(eager.node.holds.size(), 0, 'final')
  } finally {
    submitter.submit = submit
    await eager.close()
  }
})

test('recheck, a look without an answer: a 1,000-block screening outage: the hold stays and lands, no try used; a real send that gets no answer still has its five', async () => {
  const answers = { unavailable: false }
  const screener: Screener = { ...listScreener(new Set()), screen: async (targets, options) => {
    if (answers.unavailable) throw new V2ScreeningUnavailableError()
    return listScreener(new Set()).screen(targets, options)
  } }
  const eager = await prompt(152, { screener })
  try {
    const [note, other] = await deposited(eager, 2)
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, note, address(201)).message], hold: { max_blocks: 3_000 } })).body.status, 'held')
    answers.unavailable = true
    eager.metrics.flush()
    for (let step = 0; step < 100; step++) {
      await eager.node.holds.tick()
      proxy.advance(10)
    }
    assert.equal(eager.node.holds.size(), 1, 'kept through 1,000 blocks')
    assert.equal(proxy.balance(address(201), 'rune'), 0n)
    const { counters } = eager.metrics.flush()
    assert.equal(counters['hops.holds.failed'], undefined)
    assert.ok(counters['hops.holds.not_sent'] >= 90, String(counters['hops.holds.not_sent']))
    answers.unavailable = false
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.equal(proxy.balance(address(201), 'rune'), 1n * RUNE)
    assert.equal(eager.node.holds.size(), 0)
    // A send that gets no answer: five tries, then it ends.
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, other, address(202)).message], hold: { max_blocks: 3_000 } })).body.status, 'held')
    const submitter = eager.node.relayDeps.submitter
    const submit = submitter.submit
    let tries = 0
    submitter.submit = async () => { tries++; throw new Error('no answer') }
    try {
      for (let step = 0; step < 10 && eager.node.holds.size() > 0; step++) {
        await eager.node.holds.tick()
        proxy.advance(10)
      }
    } finally { submitter.submit = submit }
    assert.deepEqual([tries, eager.node.holds.size()], [5, 0])
    assert.equal(eager.metrics.flush().counters['hops.holds.failed'], 1)
  } finally {
    await eager.close()
  }
})

test('recheck, a look without an answer: a 1,000-block balance outage: a held creation stays and lands; so does a hold while the proxy\'s configuration is unknown', async () => {
  const eager = await prompt(153)
  const balances = proxy.chain.balances
  try {
    const account = createTestAccount(proxy.deployment, owner, 32, CHECKSUM)
    assert.equal((await post(eager.base, '/relay', { msgs: [{ create_account: { params: account.params } }], hold: { max_blocks: 3_000 } })).body.status, 'held')
    proxy.chain.balances = async () => { throw new Error('no answer') }
    eager.metrics.flush()
    for (let step = 0; step < 100; step++) {
      await eager.node.holds.tick()
      proxy.advance(10)
    }
    assert.equal(eager.node.holds.size(), 1, 'kept through 1,000 blocks')
    assert.equal(await proxy.chain.account(account.address), undefined)
    assert.equal(eager.metrics.flush().counters['hops.holds.failed'], undefined)
    proxy.chain.balances = balances
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.ok(await proxy.chain.account(account.address), 'created')
    const [note] = await deposited(eager, 1)
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, note, address(203)).message], hold: { max_blocks: 3_000 } })).body.status, 'held')
    const snapshot = eager.node.monitor.snapshot
    eager.node.monitor.snapshot = () => undefined
    for (let step = 0; step < 10; step++) {
      await eager.node.holds.tick()
      proxy.advance(10)
    }
    eager.node.monitor.snapshot = snapshot
    assert.equal(eager.node.holds.size(), 1)
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.equal(proxy.balance(address(203), 'rune'), 1n * RUNE)
  } finally {
    proxy.chain.balances = balances
    await eager.close()
  }
})

test('recheck, a look without an answer: the record at its day bound during a hold, as main.ts wires the screener: the hold waits (no decision goes unrecorded) and lands the next UTC day, on the record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-review-record-'))
  const time = { now: Date.UTC(2026, 9, 31, 22, 0, 0) }
  const clock = () => time.now
  const source = staticSnapshotSource({ info: { version: '1', createdAt: time.now } as never, chains: [...THORCHAIN_CHAINS], flagged: [] })
  const fresh = { ...source, info: () => ({ version: '1', createdAt: time.now - 60_000 }) as never }
  const provider = createOzoneProvider({ snapshot: fresh, freshSnapshotMs: 24 * 3_600_000, secondOpinion: false, clock })
  const log = createScreeningLog({ dir, clock, maxDayBytes: 16 * 1024, maxTotalBytes: 1024 * 1024 })
  const screener = createScreener({ provider, log, chains: THORCHAIN_CHAINS, strict: () => false, exitsRequireFresh: false, clock })
  const eager = await prompt(154, { screener })
  const payee = address(204)
  const linesFor = (address: string) => readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name => readFileSync(join(dir, name), 'utf8').split('\n')).filter(line => line.includes(address)).length
  try {
    const [note] = await deposited(eager, 1)
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, note, payee).message], hold: { max_blocks: 3_000 } })).body.status, 'held')
    assert.equal(linesFor(payee), 1, 'the intake is on the record')
    assert.throws(() => { for (let seed = 1; ; seed++) log.append([{ address: address(1_000 + seed), chain: 'THOR', purposes: ['withdraw_recipient'], result: 'clean', basis: 'ozone_snapshot' }]) }, ScreeningRecordFullError)
    // Past the intake's 10 fresh minutes: each look screens anew, cannot record it, and goes nowhere.
    time.now += 11 * 60_000
    eager.metrics.flush()
    for (let step = 0; step < 6; step++) {
      assert.equal(await eager.node.holds.tick(), 0, `look ${step}`)
      proxy.advance(10)
      time.now += 60_000
    }
    assert.equal(eager.node.holds.size(), 1)
    assert.equal(proxy.balance(payee, 'rune'), 0n)
    assert.equal(linesFor(payee), 1, 'nothing sent on a decision without a line')
    const { counters } = eager.metrics.flush()
    assert.equal(counters['hops.holds.failed'], undefined)
    // The next UTC day: the record has room, and the send is on it.
    time.now = Date.UTC(2026, 10, 1, 0, 5, 0)
    proxy.advance(10)
    assert.equal(await eager.node.holds.tick(), 1)
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
    assert.equal(linesFor(payee), 2)
  } finally {
    await eager.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const part = (through: TestNode, note: ReturnType<typeof owner.deposit>, index: number, payee: string) => {
  const account = createTestAccount(proxy.deployment, owner, index, CHECKSUM)
  const expiry = proxy.height + 3_600
  const amount = 2n * RUNE
  const change = owner.change(note.nf, undefined, note.denom, note.amount - amount)
  const digest = fundConsentDigest(proxy.deployment, { kind: CONSENT_KIND_FUND, account: account.address, fundingNonce: 0, key: KEY_FULL, denom: note.denom, amount, expiryHeight: expiry, nullifiers: [note.nf] })
  const fund = (signature = toBase64(testSign(account.full, digest))) => withMockProof({ fund: {
    nullifiers: [toHex(note.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(note.nf)),
    account: account.address, denom: note.denom, amount: amount.toString(), create: null, relayer: through.operator, expiry_height: expiry,
    consent: { nonce: 0, key: 'full', signature },
  } }, chainContextOf(proxy)).message
  return { account, expiry, fund, call: (to = payee) => account.callMessage(0, call(to), expiry) }
}
const forgedBytes = (fill: number) => toBase64(new Uint8Array(SLH_DSA_SHA2_128S.sigBytes).fill(fill))
/** A node whose store is small enough to fill: the review's limits. */
const small = (seed: number) => startTestNode(proxy, { seed, holdMaxEntries: 8, holdPerClient: 1_000 })
/** Eight tries of an attack, then an honest hold beside it: it finds room. */
const honestHoldStillFits = async (through: TestNode, note: ReturnType<typeof owner.deposit>, payee: string) => {
  const answer = await post(through.base, '/relay', { msgs: [heldWithdraw(through, note, payee).message], hold: { max_blocks: 3_000 } })
  assert.equal(answer.body.status, 'held', JSON.stringify(answer.body))
}

test('recheck, the store against one proof: a valid proof beside a forged call, each with other bytes: the whole dry run refuses each, nothing is held, and an honest hold finds room (A1)', async () => {
  const node1 = await small(155)
  try {
    const [note, honest] = await deposited(node1, 2)
    const built = heldWithdraw(node1, note, address(205))
    const account = createTestAccount(proxy.deployment, owner, 33, CHECKSUM)
    assert.equal((await post(node1.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })).body.status, 'submitted')
    const signed = account.callMessage(0, call(address(206)), proxy.height + 3_000)
    for (let fill = 1; fill <= 8; fill++) {
      const answer = await post(node1.base, '/relay', { msgs: [built.message, { account_call: { ...signed.account_call, signature: forgedBytes(fill) } }], hold: { max_blocks: 3_000 } })
      assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [409, 'CHAIN_REFUSED', 'InvalidSignature'], JSON.stringify(answer.body))
    }
    assert.equal(node1.node.holds.size(), 0)
    await honestHoldStillFits(node1, honest, address(207))
    assert.equal(node1.node.holds.size(), 1)
  } finally { await node1.close() }
})

test('recheck, the store against one proof: one note takes one place: the same proof beside the sender\'s own valid calls, each a new message that passes a dry run, takes one slot and is refused after that (NULLIFIER_HELD); also after a restart; a copy still gets its hold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-review-spends-'))
  let node1 = await startTestNode(proxy, { seed: 156, holdMaxEntries: 8, holdPerClient: 1_000, holdDir: dir })
  try {
    const [note, other] = await deposited(node1, 2)
    const built = heldWithdraw(node1, note, address(208))
    const mine = createTestAccount(proxy.deployment, owner, 34, CHECKSUM)
    assert.equal((await post(node1.base, '/relay', { msgs: [{ create_account: { params: mine.params } }] })).body.status, 'submitted')
    proxy.fund(mine.address, 'rune', 1n * RUNE)
    const request = (offset: number) => ({ msgs: [built.message, mine.callMessage(0, call(address(209)), proxy.height + 3_000 - offset)], hold: { max_blocks: 2_000 } })
    const first = request(0)
    const held = await post(node1.base, '/relay', first)
    assert.equal(held.body.status, 'held', JSON.stringify(held.body))
    for (let offset = 1; offset <= 8; offset++) {
      const answer = await post(node1.base, '/relay', request(offset))
      assert.deepEqual([answer.status, answer.body.code], [409, 'NULLIFIER_HELD'], JSON.stringify(answer.body))
    }
    assert.equal(node1.node.holds.size(), 1)
    const copy = await post(node1.base, '/relay', first)
    assert.deepEqual([copy.body.status, copy.body.submit_before], ['held', held.body.submit_before], 'the same bytes are the hold it has')
    assert.equal(node1.node.holds.size(), 1)
    // Another note is another message.
    await honestHoldStillFits(node1, other, address(210))
    assert.equal(node1.node.holds.size(), 2)
    // A restart reads back what it spends, without decoding the message.
    await node1.close()
    node1 = await startTestNode(proxy, { seed: 156, holdMaxEntries: 8, holdPerClient: 1_000, holdDir: dir, register: false })
    assert.equal(await node1.node.holds.restore(), 2)
    const entries = request(9).msgs.map(raw => parseRelayMessage(raw, 'msg')).map(({ message }) => ({ message }))
    assert.throws(() => node1.node.holds.add({ entries }, proxy.height, 2_000, proxy.height + 3_000), HoldSpendHeldError)
  } finally {
    await node1.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recheck, the store against one proof: a second proof is never held: under another id it goes out at once and the chain refuses it, nothing stored (A2)', async () => {
  const node1 = await small(157)
  try {
    const [note, honest] = await deposited(node1, 2)
    const built = heldWithdraw(node1, note, address(211))
    for (let id = 100_000; id < 100_008; id++) {
      const answer = await post(node1.base, '/relay', { msgs: [{ prove_second: { id, public_inputs: built.secondProof.public_inputs, proof: built.secondProof.proof } }], hold: { max_blocks: 3_000 } })
      assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [409, 'CHAIN_REFUSED', 'ItemNotFound'], JSON.stringify(answer.body))
    }
    assert.equal(node1.node.holds.size(), 0)
    await honestHoldStillFits(node1, honest, address(212))
  } finally { await node1.close() }
})

test('recheck, the store against one proof: other bytes in a funding\'s consent (only its nonce is bound) are refused by the dry run; the owner\'s own is held, with the first call, as the app hands it in (A3, the E-76 shape), survives a restart and lands whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-review-part-'))
  let node1 = await startTestNode(proxy, { seed: 158, holdMaxEntries: 8, holdPerClient: 1_000, holdDir: dir, holdPick: (_low, high) => high })
  try {
    const [note] = await deposited(node1, 1)
    const payee = address(213)
    const made = part(node1, note, 35, payee)
    assert.equal((await post(node1.base, '/relay', { msgs: [{ create_account: { params: made.account.params } }] })).body.status, 'submitted')
    for (let fill = 1; fill <= 8; fill++) {
      const answer = await post(node1.base, '/relay', { msgs: [made.fund(forgedBytes(fill))], hold: { max_blocks: 3_000 } })
      assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [409, 'CHAIN_REFUSED', 'InvalidSignature'], JSON.stringify(answer.body))
    }
    assert.equal(node1.node.holds.size(), 0)
    // A call that spends more than the funding brings is refused as it would be at its send: the dry run runs the two in order.
    const tooMuch = made.account.callMessage(0, [{ bank_send: { to_address: payee, amount: [{ denom: 'rune', amount: (3n * RUNE).toString() }] } }], made.expiry)
    const short = await post(node1.base, '/relay', { msgs: [made.fund(), tooMuch], hold: { max_blocks: 3_000 } })
    assert.deepEqual([short.status, short.body.code], [409, 'CHAIN_REFUSED'], JSON.stringify(short.body))
    // A dry run leaves nothing: the note is unspent, the nonces as they were, no root, no event, no receipt.
    assert.equal(await proxy.chain.nullifier(note.nf), undefined)
    assert.equal((await proxy.chain.account(made.account.address))!.nonce, 0)
    const whole = { msgs: [made.fund(), made.call()], hold: { max_blocks: 3_000 } }
    const held = await post(node1.base, '/relay', whole)
    assert.equal(held.body.status, 'held', JSON.stringify(held.body))
    assert.equal(node1.node.holds.size(), 1)
    await node1.close()
    node1 = await startTestNode(proxy, { seed: 158, holdDir: dir, register: false, holdPick: low => low })
    assert.equal(await node1.node.holds.restore(), 1)
    assert.equal(await node1.node.holds.tick(), 1)
    assert.equal(proxy.balance(payee, 'rune'), 1_000n)
    assert.ok(await proxy.chain.nullifier(note.nf))
    // Nothing of the hold is left; the node's status key (FU-N12) is no hold.
    assert.deepEqual(readdirSync(dir).filter(name => name !== HOLD_STATUS_KEY_FILE), [])
  } finally {
    await node1.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recheck, the store against one proof: a forged fee_authorization beside a valid proof is refused (no proof binds it); the absent one, or the true one, is the message; one note, one place', async () => {
  const node1 = await small(159)
  try {
    const [note] = await deposited(node1, 1)
    const built = heldWithdraw(node1, note, address(214))
    const base = built.message.withdraw as Record<string, unknown>
    for (let version = 1; version <= 8; version++) {
      const answer = await post(node1.base, '/relay', { msgs: [{ withdraw: { ...base, fee_authorization: { policy_version: version, protocol_fee_bps: 15, protocol_fees: [] } } }], hold: { max_blocks: 3_000 } })
      assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [409, 'CHAIN_REFUSED', 'FeeMismatch'], JSON.stringify(answer.body))
    }
    assert.equal(node1.node.holds.size(), 0)
    assert.equal((await post(node1.base, '/relay', { msgs: [built.message], hold: { max_blocks: 3_000 } })).body.status, 'held')
    // The contract takes the true authorization too, which no proof binds: another message, the same note.
    const also = await post(node1.base, '/relay', { msgs: [{ withdraw: { ...base, fee_authorization: { policy_version: 0, protocol_fee_bps: 15, protocol_fees: [] } } }], hold: { max_blocks: 3_000 } })
    assert.deepEqual([also.status, also.body.code], [409, 'NULLIFIER_HELD'], JSON.stringify(also.body))
    assert.equal(node1.node.holds.size(), 1)
  } finally { await node1.close() }
})

test('recheck, the store against one proof: a full store and a spent quota refuse before a dry run; a refusal at the store is a typed 429 (hold_full), which frees the client\'s inputs at once; too many dry runs waiting are refused so that sends and heartbeats do not wait behind them', async () => {
  const node1 = await startTestNode(proxy, { seed: 160, holdMaxEntries: 1, holdPerClient: 1_000 })
  const submitter = node1.node.relayDeps.submitter
  const simulate = submitter.simulate
  try {
    const [first, second] = await deposited(node1, 2)
    assert.equal((await post(node1.base, '/relay', { msgs: [heldWithdraw(node1, first, address(215)).message], hold: { max_blocks: 3_000 } })).body.status, 'held')
    let dryRuns = 0
    submitter.simulate = async (messages, options) => { dryRuns++; return simulate!(messages, options) }
    const refused = await post(node1.base, '/relay', { msgs: [heldWithdraw(node1, second, address(216)).message], hold: { max_blocks: 3_000 } })
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [429, 'BUSY', 'hold_full'], JSON.stringify(refused.body))
    assert.equal(refused.headers.get('retry-after'), '600')
    assert.equal(dryRuns, 0, 'it did not pay for a dry run')
    // Dry runs that do not come back: the eighth still waits, the ninth is refused.
    const wide = await startTestNode(proxy, { seed: 165, holdPerClient: 1_000 })
    const wideSubmitter = wide.node.relayDeps.submitter
    const release: Array<() => void> = []
    wideSubmitter.simulate = () => new Promise<void>(resolve => { release.push(resolve) })
    try {
      const notes = await deposited(wide, 9)
      const posts = notes.slice(0, 8).map((note, index) => post(wide.base, '/relay', { msgs: [heldWithdraw(wide, note, address(217 + index)).message], hold: { max_blocks: 3_000 } }))
      while (release.length < 8) await new Promise(resolve => setTimeout(resolve, 10))
      const ninth = await post(wide.base, '/relay', { msgs: [heldWithdraw(wide, notes[8], address(225)).message], hold: { max_blocks: 3_000 } })
      assert.deepEqual([ninth.status, ninth.body.code, ninth.body.kind], [429, 'BUSY', 'signer_busy'], JSON.stringify(ninth.body))
      release.forEach(resolve => resolve())
      for (const answer of await Promise.all(posts)) assert.equal(answer.body.status, 'held', JSON.stringify(answer.body))
    } finally { await wide.close() }
  } finally {
    submitter.simulate = simulate
    await node1.close()
  }
})

test('recheck, the store against one proof: a forged message, held or not, is refused before its screen, so it cannot fill the screening record for free; a valid one is screened as ever', async () => {
  const node1 = await startTestNode(proxy, { seed: 166 })
  try {
    const account = createTestAccount(proxy.deployment, owner, 36, CHECKSUM)
    assert.equal((await post(node1.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })).body.status, 'submitted')
    const signed = account.callMessage(0, call(address(226)), proxy.height + 3_000)
    const forged = { account_call: { ...signed.account_call, signature: forgedBytes(9) } }
    const screened: unknown[] = []
    const screen = node1.node.relayDeps.screen
    node1.node.relayDeps.screen = async messages => { screened.push(messages); return screen!(messages) }
    for (const request of [{ msgs: [forged] }, { msgs: [forged], hold: { max_blocks: 3_000 } }]) {
      const answer = await post(node1.base, '/relay', request)
      assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [409, 'CHAIN_REFUSED', 'InvalidSignature'], JSON.stringify(answer.body))
    }
    assert.deepEqual(screened, [], 'refused before the screen')
    proxy.fund(account.address, 'rune', 1n * RUNE)
    const honest = await post(node1.base, '/relay', { msgs: [signed] })
    assert.equal(honest.body.status, 'submitted', JSON.stringify(honest.body))
    assert.equal(screened.length, 1, 'a valid one is screened as ever')
  } finally { await node1.close() }
})

test('recheck, a reader that is behind: a clock over 2 minutes ahead, or a THORNode catching up: a new hold is refused with a typed 429, /health is degraded, a hold taken before stays and lands once it clears, and an unheld copy still goes out', async () => {
  const eager = await prompt(167)
  try {
    const [before, refused, sentNow] = await deposited(eager, 3)
    const payee = address(227)
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, before, payee).message], hold: { max_blocks: 1_000 } })).body.status, 'held')
    assert.equal((await get(eager.base, '/health')).body.status, 'ok')
    for (const reading of [{ catchingUp: false, latestBlockTimeMs: Date.now() - 10 * 60_000 }, { catchingUp: true, latestBlockTimeMs: Date.now() }]) {
      proxy.chain.syncInfo = async () => reading
      const answer = await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, refused, address(228)).message], hold: { max_blocks: 1_000 } })
      assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [429, 'BUSY', 'chain_behind'], JSON.stringify(answer.body))
      assert.equal(answer.headers.get('retry-after'), '60')
      assert.equal(eager.node.holds.size(), 1, 'nothing more held')
      const health = await get(eager.base, '/health')
      assert.deepEqual([health.status, health.body.status, health.body.checks.reader], [200, 'degraded', 'behind'], JSON.stringify(health.body))
    }
    // No answer about the reader is no hold either.
    proxy.chain.syncInfo = async () => { throw new Error('no answer') }
    const unknown = await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, refused, address(228)).message], hold: { max_blocks: 1_000 } })
    assert.deepEqual([unknown.status, unknown.body.kind], [429, 'chain_behind'], JSON.stringify(unknown.body))
    // Sending needs no judgement of the clock: "Send now" goes out at once, and the hold before it waits.
    proxy.chain.syncInfo = async () => ({ catchingUp: false, latestBlockTimeMs: Date.now() - 10 * 60_000 })
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, sentNow, address(229)).message] })).body.status, 'submitted')
    assert.equal(await eager.node.holds.tick(), 0)
    assert.equal(proxy.balance(payee, 'rune'), 0n)
    // It clears: the hold lands, new holds are taken, and /health is ok.
    proxy.chain.syncInfo = async () => ({ catchingUp: false, latestBlockTimeMs: Date.now() })
    assert.equal(await eager.node.holds.tick(), 1)
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
    assert.equal((await get(eager.base, '/health')).body.status, 'ok')
    assert.equal((await post(eager.base, '/relay', { msgs: [heldWithdraw(eager, refused, address(228)).message], hold: { max_blocks: 1_000 } })).body.status, 'held')
  } finally {
    delete proxy.chain.syncInfo
    await eager.close()
  }
})
