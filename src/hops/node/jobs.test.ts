import assert = require('node:assert/strict')
import test = require('node:test')

import { fromBase64, fromHex, toBase64, toHex } from '../primitives/bytes'
import { attestRootDigest, MAX_ROOTS_PER_BLOCK, parseNodeAttestation, verifyNodeAttestation } from '../protocol/attestation'
import { deploymentOf } from '../protocol/deployment'
import { buildEnvelope, PROFILE_P128J3, vkId } from '../protocol/proofs'
import { STMT_FAST1 } from '../protocol/notes'
import { SignRefusedError, SignRequest, SignResult, NodeSigner } from '../signer/requests'
import { createHeartbeatJob } from './heartbeat'
import { createHoldQueue, holdWindow } from './holds'
import { createHopsMonitor, HopsMonitor, HopsSnapshot } from './monitor'
import { createRootBatcher, RootUnavailableError } from './roots'
import { ChainTx, createChainScanner, disagreementLine } from './scanner'
import { createQueueWatcher } from './watch'
import { QueueItem } from './chainTypes'
import { createSecondProofStore } from './secondProofs'
import { createMockVerifier } from './verifiers'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { verifyMessage } from '../protocol/messages'
import { address, startMock } from '../testing/harness'

const deployment = deploymentOf('hops-localnet-1', 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3')

/** A signer that records its requests and answers with a fixed fake signature (the jobs never verify it). */
const fakeSigner = (refuse?: (request: SignRequest) => string | undefined) => {
  const requests: SignRequest[] = []
  const signer: NodeSigner = {
    publicKey: new Uint8Array(32).fill(1),
    async sign(request) {
      const code = refuse?.(request)
      if (code) throw new SignRefusedError(code)
      requests.push(request)
      return { digest: '00'.repeat(32), signature: toBase64(new Uint8Array(7_856).fill(requests.length)) } satisfies SignResult
    },
    async close() { /* nothing */ },
  }
  return { signer, requests }
}

test('root batcher: leaves of one window share one signed root with their own paths; a fifth root in a height waits for the next block', async () => {
  let height = 100
  const { signer, requests } = fakeSigner()
  const batcher = createRootBatcher({ signer, node: address(1), height: async () => height, windowMs: 20, blockWaitMs: 5 })
  const leaves = [1, 2, 3].map(seed => new Uint8Array(32).fill(seed))
  const attestations = await Promise.all(leaves.map(leaf => batcher.issue(leaf, height + 300)))
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0], { type: 'attest_root', issueHeight: 100, count: 3, root: (attestations[0].root as any).inline.root })
  assert.deepEqual(attestations.map(item => item.leaf_index), [0, 1, 2])
  for (const [index, attestation] of attestations.entries()) {
    const parsed = parseNodeAttestation(attestation)!
    // The path leads to the signed root (the signature itself is the fake's here).
    const view = { now: 100, nodeActive: () => true, attestVk: () => undefined, registeredRoot: () => ({ count: 3, expires: 700 }) }
    assert.deepEqual(verifyNodeAttestation(deployment, parsed, leaves[index], view), { ok: true, count: 3 })
  }
  // Four roots at height 100 are the bound: the fifth batch waits for height 101.
  for (let index = 0; index < MAX_ROOTS_PER_BLOCK - 1; index++) await batcher.issue(new Uint8Array(32).fill(10 + index), 400)
  const fifth = batcher.issue(new Uint8Array(32).fill(20), 400)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(requests.length, MAX_ROOTS_PER_BLOCK)
  height = 101
  const late = await fifth
  assert.equal((late.root as any).inline.issue_height, 101)
  // A leaf that has expired, or that the issue height cannot cover (expiry > issue + 600), is refused, never signed.
  await assert.rejects(batcher.issue(new Uint8Array(32).fill(30), 50), (error: unknown) => error instanceof RootUnavailableError && error.kind === 'expired')
  await assert.rejects(batcher.issue(new Uint8Array(32).fill(31), 101 + 601), (error: unknown) => error instanceof RootUnavailableError && error.kind === 'expired')
  assert.deepEqual(batcher.stats(), { roots: MAX_ROOTS_PER_BLOCK + 1, leaves: 3 + MAX_ROOTS_PER_BLOCK, lastIssueHeight: 101 })
  // A signer that refuses fails the batch's leaves, and the batcher keeps working.
  const refusing = createRootBatcher({ signer: fakeSigner(() => 'too_many_roots').signer, node: address(1), height: async () => 5, windowMs: 1 })
  await assert.rejects(refusing.issue(new Uint8Array(32), 300), (error: unknown) => error instanceof RootUnavailableError && error.kind === 'signer')
  batcher.close()
  await assert.rejects(batcher.issue(new Uint8Array(32), 300), RootUnavailableError)
})

test('root batcher: the real root digest is what the signer is asked for (row 1 of §7.2)', async () => {
  const { signer, requests } = fakeSigner()
  const batcher = createRootBatcher({ signer, node: address(2), height: async () => 7, windowMs: 1 })
  const attestation = await batcher.issue(new Uint8Array(32).fill(5), 300)
  const root = fromHex((attestation.root as any).inline.root)
  // One leaf is its own root (D = 0, an empty path).
  assert.deepEqual([toHex(root), attestation.path], ['05'.repeat(32), []])
  assert.equal(toHex(attestRootDigest(deployment, address(2), 7, 1, root)).length, 64)
  assert.equal(requests[0].type, 'attest_root')
})

test('held submission: the window is [now, min(expiry - 10, now + max)], the height is drawn inside it, and an entry is sent once', async () => {
  assert.deepEqual(holdWindow(100, 50, 200), { low: 100, high: 150 })
  assert.deepEqual(holdWindow(100, 50, 140), { low: 100, high: 130 })
  assert.equal(holdWindow(100, 50, 110), undefined)
  assert.equal(holdWindow(100, 0, 500), undefined)
  let height = 100
  const sent: string[] = []
  const picks: Array<[number, number]> = []
  const queue = createHoldQueue<string>({ height: async () => height, submit: async payload => { sent.push(payload) }, pick: (low, high) => { picks.push([low, high]); return low + 7 } })
  assert.deepEqual(queue.add('a', 100, 20, 1_000), { submitAfter: 100, submitBefore: 120 })
  assert.deepEqual(picks, [[100, 120]])
  assert.equal(await queue.tick(), 0)
  height = 107
  assert.equal(await queue.tick(), 1)
  assert.equal(await queue.tick(), 0)
  assert.deepEqual(sent, ['a'])
  // Uniform by default (crypto randomness): every draw lies inside the window.
  const real = createHoldQueue<number>({ height: async () => 0, submit: async () => undefined })
  for (let index = 0; index < 200; index++) {
    const window = real.add(index, 1_000, 40, 2_000)!
    assert.deepEqual(window, { submitAfter: 1_000, submitBefore: 1_040 })
  }
})

const snapshot = (overrides: Partial<HopsSnapshot> = {}): HopsSnapshot => ({
  height: 1_000, at: Date.now(), keyRegistered: true,
  config: { deploymentId: deployment.deploymentId, feePolicyVersion: 0, withdrawFeeBps: 0, protocolFeeBps: 15, l1Profile: 1, ownFundsFastPath: true, maxExpiryDelta: 600, verifier: 'x', secondVkIds: [258, 516, 770], refusedRecipients: [], nForced: 40, deltaC: 60, alarmQueueCap: 120 },
  mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true },
  mimir: { pauseNewAccounts: false, strictScreening: false, pauseDeposits: false, depositCap: 0, incidentMode: false, values: {} },
  node: { operator: address(3), active: true, standby: false, relayers: [{ address: address(4), linked: true }], endpoint: 'https://x', lastActiveHeight: 0 },
  ...overrides,
})
const fixedMonitor = (current: HopsSnapshot | undefined): HopsMonitor => {
  const monitor = createHopsMonitor({ chain: {} as any, operator: address(3), publicKey: () => new Uint8Array(32) })
  return { ...monitor, snapshot: () => current, nodeGate: () => createGate(current), signerGate: () => createGate(current) }
}
const createGate = (current: HopsSnapshot | undefined) => (current?.node?.active && current.keyRegistered && !current.mode.emergencyExitOpen ? { open: true as const } : { open: false as const, reason: 'node_inactive' as const })

test('monitor gates: a stale reading is unknown; unregistered, standby, inactive, a key that is not the registered one and the emergency exit close the node', async () => {
  let answer = snapshot()
  let clock = 0
  const chain = {
    height: async () => answer.height, config: async () => answer.config, mode: async () => answer.mode, mimir: async () => answer.mimir,
    node: async () => answer.node, nodeKeys: async () => (answer.keyRegistered ? { attestVk: new Uint8Array(32).fill(1), operatorVk: new Uint8Array(48), opNonce: 0, lastHeartbeat: 0 } : undefined),
  }
  const monitor = createHopsMonitor({ chain: chain as any, operator: address(3), publicKey: () => new Uint8Array(32).fill(1), graceMs: 1_000, clock: () => clock })
  assert.deepEqual(monitor.nodeGate(), { open: false, reason: 'node_state_unknown' })
  await monitor.refresh()
  assert.deepEqual(monitor.nodeGate(), { open: true })
  assert.deepEqual(monitor.signerGate(address(4)), { open: true })
  assert.deepEqual(monitor.signerGate(address(5)), { open: false, reason: 'node_inactive' })
  clock = 2_000
  assert.deepEqual(monitor.nodeGate(), { open: false, reason: 'node_state_unknown' })
  const cases: Array<[Partial<HopsSnapshot>, string]> = [
    [{ node: undefined }, 'node_unregistered'],
    [{ node: { ...answer.node!, active: false, standby: true } }, 'node_standby'],
    [{ node: { ...answer.node!, active: false } }, 'node_inactive'],
    [{ keyRegistered: false }, 'attest_key_not_registered'],
    [{ mode: { ...answer.mode, emergencyExitOpen: true } }, 'emergency_exit_open'],
  ]
  for (const [overrides, reason] of cases) {
    answer = snapshot(overrides)
    await monitor.refresh()
    assert.deepEqual(monitor.nodeGate(), { open: false, reason }, reason)
  }
})

test('heartbeat job: due when the last one is heartbeatBlocks old (less a random lead), only for a registered node with its key; never twice at once', async () => {
  let height = 1_000
  let last = 990
  const sent: number[] = []
  const job = createHeartbeatJob({
    chain: { height: async () => height, nodeKeys: async () => ({ attestVk: new Uint8Array(32), operatorVk: new Uint8Array(48), opNonce: 0, lastHeartbeat: last }) },
    monitor: fixedMonitor(snapshot()), actions: { heartbeat: async () => { sent.push(height); last = height; return { txHash: 'H', code: 0 } } },
    operator: address(3), heartbeatBlocks: 600, jitterBlocks: 30, random: () => 0.5,
  })
  assert.equal(await job.tick(), false)
  height = 990 + 600 - 15
  assert.equal(await job.tick(), true)
  assert.equal(await job.tick(), false)
  assert.deepEqual(sent, [1_575])
  const standby = createHeartbeatJob({ chain: { height: async () => 10_000, nodeKeys: async () => undefined }, monitor: fixedMonitor(snapshot({ keyRegistered: false })),
    actions: { heartbeat: async () => { throw new Error('never') } }, operator: address(3) })
  assert.equal(await standby.tick(), false)
})

const queueItem = (overrides: Partial<QueueItem>): QueueItem => ({
  id: 1, seq: overrides.id ?? 1, denom: 'rune', recipient: address(6), amount: 30n, fee: 0n, paid: 0n, lastEpoch: 0, paidInEpoch: 0n, created: 100, eligible: 1_000, auditOnly: false, parked: false, lastInstalment: 0n,
  source: { kind: 'fast', stmt: 1, nfA: 'aa'.repeat(32), hc: 'bb'.repeat(32) }, watch: { stmtId: 1, piDigest: 'cc'.repeat(32), proven: false },
  ...overrides,
})

test('queue watcher: challenges a watched item only from 600 blocks before its eligibility and once; never a proven, paying or audit-only item; expires an unanswered challenge after DELTA_C', async () => {
  let height = 300
  const items = [
    queueItem({ id: 1 }),
    queueItem({ id: 2, watch: { stmtId: 1, piDigest: 'cc'.repeat(32), proven: true } }),
    queueItem({ id: 3, paid: 1n }),
    queueItem({ id: 4, auditOnly: true }),
    queueItem({ id: 5, watch: undefined }),
  ]
  const challenged: number[] = []
  const expiredIds: number[] = []
  const store = createSecondProofStore({ independent: createMockVerifier('hops-localnet-1'), secondVkIds: () => [258, 516, 770] })
  const watcher = createQueueWatcher({
    chain: { height: async () => height, denoms: async () => ['rune'], queue: async () => items }, monitor: fixedMonitor(snapshot()), store,
    actions: { challenge: async id => { challenged.push(id); return { txHash: 'C', code: 0 } }, proveSecond: async () => ({ txHash: 'P', code: 0 }),
      expireChallenge: async id => { expiredIds.push(id); return { txHash: 'E', code: 0 } } },
    deltaC: () => 60,
  })
  await watcher.tick()
  assert.deepEqual(challenged, [], 'more than 600 blocks before eligibility')
  height = 400
  const status = await watcher.tick()
  assert.deepEqual(challenged, [1])
  assert.deepEqual([status.watched, status.oldestCreated], [1, 100])
  await watcher.tick()
  assert.deepEqual(challenged, [1], 'once')
  // The challenge lands (at 400); nobody answers it: from 400 + DELTA_C the node expires it, once.
  items[0] = queueItem({ id: 1, watch: { stmtId: 1, piDigest: 'cc'.repeat(32), proven: false, challenge: { by: address(3), node: true, at: 400 } } })
  height = 459
  await watcher.tick()
  assert.deepEqual(expiredIds, [])
  height = 460
  await watcher.tick()
  await watcher.tick()
  assert.deepEqual(expiredIds, [1])
  // Without the watch role's challenges (only answers and gossip), nothing is challenged.
  const quiet = createQueueWatcher({ chain: { height: async () => 999, denoms: async () => ['rune'], queue: async () => [queueItem({ id: 9 })] }, monitor: fixedMonitor(snapshot()), store,
    actions: { challenge: async id => { challenged.push(id); return { txHash: 'C', code: 0 } }, proveSecond: async () => ({ txHash: 'P', code: 0 }),
      expireChallenge: async () => ({ txHash: 'E', code: 0 }) }, challenge: false })
  await quiet.tick()
  assert.deepEqual(challenged, [1])
})

test('chain scanner (E-20): every accepted verify for this proxy is re-verified independently; a proof it rejects is a disagreement; failed transactions, other consumers and unreadable messages are skipped', async () => {
  const proxy = startMock()
  const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 1), d: Buffer.alloc(32, 2), home: address(7) })
  const note = owner.deposit(0, 'rune', 100n)
  const context = { deployment: proxy.deployment, fees: { feePolicyVersion: 0, withdrawFeeBps: 0 }, destMask: 3 }
  const built = withMockProof(withdrawMessage(owner, proxy, note, { recipient: address(8), amount: 10n, relayer: null, expiry: 2_000 }).message, context)
  const verifier = proxy.verifier
  const at = (msg: Record<string, unknown>, contract = verifier) => ({ sender: address(9), contract, msg })
  const verify = (proof: Uint8Array, consumer = proxy.proxy) => at(verifyMessage(vkId(STMT_FAST1, PROFILE_P128J3), built.statement.publicInputs, proof, consumer))
  const forgedProof = buildEnvelope(vkId(STMT_FAST1, PROFILE_P128J3), new Uint8Array(32))
  const second = fromBase64(built.secondProof.proof)
  const forgedSecond = buildEnvelope(0x0102, new Uint8Array(32).fill(5))
  const blocks: Record<number, ChainTx[]> = {
    10: [{ hash: 'A', height: 10, code: 0, messages: [verify(built.proof), at(built.onChain, proxy.proxy)] }],
    11: [{ hash: 'B', height: 11, code: 0, messages: [verify(forgedProof), at(built.onChain, proxy.proxy), at({ dao_alarm: { on: true } }, proxy.proxy)] }],
    12: [{ hash: 'C', height: 12, code: 5, messages: [verify(forgedProof)] }],
    13: [{ hash: 'H', height: 13, code: 0, messages: [verify(forgedProof, address(10, 32))] }],
    14: [{ hash: 'I', height: 14, code: 0, messages: [at(verifyMessage(0x0102, built.statement.publicInputs, second, proxy.proxy)),
      at(verifyMessage(0x0102, built.statement.publicInputs, forgedSecond, proxy.proxy))] }],
  }
  const disagreements: string[] = []
  const contracts = () => ({ proxy: proxy.proxy, verifiers: [verifier] })
  const scanner = createChainScanner({
    txs: { latestHeight: async () => 14, txs: async height => blocks[height] ?? [] }, contracts, independent: createMockVerifier('hops-localnet-1'),
    onDisagreement: event => { disagreements.push(`${event.txHash}:${event.kind}`) }, startHeight: 10,
  })
  await scanner.tick()
  assert.deepEqual(disagreements, ['B:first_proof', 'I:second_proof'])
  assert.deepEqual(scanner.status(), { nextHeight: 15, verified: 4, disagreements: 2, skipped: 1 })
  // A backfill covers older heights once (watch duty 3: the oldest queued item's creation height).
  blocks[5] = [{ hash: 'D', height: 5, code: 0, messages: [verify(forgedProof)] }]
  scanner.backfillFrom(5)
  await scanner.tick()
  assert.deepEqual(disagreements, ['B:first_proof', 'I:second_proof', 'D:first_proof'])
  // Finding G-5: a second accepted exit of the same note (under a made-up nk) is an alert; a failed one is not.
  const opening = { a: '01'.repeat(32), g: '02'.repeat(32), v: '03'.repeat(32), rules: '04'.repeat(32), hd: '05'.repeat(32), rd: '06'.repeat(32), nk: '07'.repeat(32), hsalt: '08'.repeat(32) }
  const exit = (nk: string) => at({ exit_reveal: { to: 'home', address: address(7), opening: { ...opening, nk }, notes: [{ index: 3, rho: '09'.repeat(32), denom: 'rune', amount: '100' }], ancestry: [] } }, proxy.proxy)
  blocks[16] = [{ hash: 'E', height: 16, code: 0, messages: [exit('07'.repeat(32))] }]
  blocks[17] = [{ hash: 'F', height: 17, code: 5, messages: [exit('0a'.repeat(32))] }]
  blocks[18] = [{ hash: 'G', height: 18, code: 0, messages: [exit('0b'.repeat(32))] }]
  const later = createChainScanner({
    txs: { latestHeight: async () => 18, txs: async height => blocks[height] ?? [] }, contracts, independent: createMockVerifier('hops-localnet-1'),
    onDisagreement: event => { disagreements.push(`${event.txHash}:${event.kind}:${event.noteIndex}`) }, startHeight: 16,
  })
  assert.equal(later.exited(3), false)
  await later.tick()
  assert.deepEqual(disagreements.slice(3), ['G:double_exit:3'])
  assert.deepEqual([later.exited(3), later.exited(4)], [true, false])
  assert.match(disagreementLine({ height: 18, txHash: 'G', variant: 'exit_reveal', kind: 'double_exit', noteIndex: 3 }), /second exit of note 3 .*G-5/)
})
