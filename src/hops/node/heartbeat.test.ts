import assert = require('node:assert/strict')
import test = require('node:test')

import { sha256 } from '@cosmjs/crypto'
import { toHex } from '@cosmjs/encoding'
import { BroadcastTxError } from '@cosmjs/stargate'

import { createRelayMetrics } from '../../v2/metrics'
import { address } from '../testing/harness'
import { createHeartbeatJob, heartbeatFirst, MAX_AFTER_HALT_TRIES } from './heartbeat'
import { NothingSentError } from './holds'
import { createHopsMonitor, HopsMonitor, HopsSnapshot } from './monitor'
import { broadcastToAll, HopsSubmitter, isHaltRefusal, SIMULATION_REFUSED, SubmissionFailedError, TxMessage } from './submitter'

// KI-9 (release B, live until release C is stored): release B counts every block of a halt of contract calls toward its idle eviction,
// so after a long halt any account may evict the node in the first block that runs calls again. The node's heartbeat then goes out in
// the first look that finds the chain open (a sixth of a block, not the usual minute), signed anew each block until one lands, to more
// than one RPC, and nothing else of the node's goes out before it.

const HALT_LOG = 'failed to execute message; message index: 0: wasm halted: unauthorized [x/thorchain/manager_wasm_current.go:310]'
const halted = () => new SubmissionFailedError(SIMULATION_REFUSED, undefined, HALT_LOG)
const OPERATOR = address(3)

const snapshot = (overrides: Partial<HopsSnapshot> = {}): HopsSnapshot => ({
  height: 1_000, at: Date.now(), keyRegistered: true,
  config: { deploymentId: new Uint8Array(32), feePolicyVersion: 0, withdrawFeeBps: 0, protocolFeeBps: 15, l1Profile: 1, ownFundsFastPath: true, maxExpiryDelta: 600, verifier: 'x', secondVkIds: [258, 516, 770], refusedRecipients: [], nForced: 40, deltaC: 60, alarmQueueCap: 120 },
  mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true },
  mimir: { pauseNewAccounts: false, strictScreening: false, pauseDeposits: false, depositCap: 0, incidentMode: false, values: {} },
  node: { operator: OPERATOR, active: true, standby: false, relayers: [{ address: address(4), linked: true }], endpoint: 'https://x', lastActiveHeight: 0 },
  ...overrides,
})
const fixedMonitor = (current: () => HopsSnapshot | undefined): HopsMonitor => {
  const monitor = createHopsMonitor({ chain: {} as any, operator: OPERATOR, publicKey: () => new Uint8Array(32) })
  return { ...monitor, snapshot: current, refresh: async () => current()! }
}

/** A chain whose contract calls are halted while `chain.halted`; heartbeats signed at the height now, landing in the next block. */
const haltedChain = () => {
  const chain = {
    height: 1_000, lastHeartbeat: 300, halted: false, active: true,
    signed: [] as number[], probes: 0, landed: [] as number[],
    refuseInBlock: 0,
  }
  const actions = {
    heartbeat: async () => {
      const signedHeight = chain.height
      chain.signed.push(signedHeight)
      if (chain.halted) throw halted()
      if (chain.refuseInBlock > 0) {
        chain.refuseInBlock--
        throw new SubmissionFailedError(5, 'AB', 'failed to execute message; StaleNodeAuth')
      }
      chain.height++
      chain.lastHeartbeat = signedHeight
      chain.landed.push(chain.height)
      return { txHash: 'H', height: chain.height, code: 0 }
    },
    heartbeatOpen: async () => {
      chain.probes++
      return chain.halted ? 'halted' as const : 'open' as const
    },
  }
  const reader = {
    height: async () => chain.height,
    nodeKeys: async () => ({ attestVk: new Uint8Array(32), operatorVk: new Uint8Array(48), opNonce: 0, lastHeartbeat: chain.lastHeartbeat }),
    node: async () => ({ operator: OPERATOR, active: chain.active, standby: false, relayers: [], endpoint: 'https://x', lastActiveHeight: chain.landed.at(-1) ?? 0 }),
  }
  return { chain, actions, reader }
}

test('KI-9: a due heartbeat refused as halted makes it owed; while halted the job only asks with an unsigned dry run (nothing signed); the first open look sends it at once and it lands', async () => {
  const { chain, actions, reader } = haltedChain()
  const log: string[] = []
  const metrics = createRelayMetrics()
  const job = createHeartbeatJob({ chain: reader, monitor: fixedMonitor(() => snapshot()), actions, operator: OPERATOR, random: () => 0, metrics, log: line => log.push(line) })
  chain.halted = true
  assert.equal(await job.tick(), false)
  assert.deepEqual([chain.signed, job.gate.owed(), job.status().afterHalt], [[1_000], true, { since: 1_000, tries: 0 }])
  assert.ok(log.some(line => /halts contract calls; the heartbeat goes out in the first block/.test(line)))
  // Days of halt: every look (and the usual check) asks the chain without a signature.
  for (let index = 0; index < 20; index++) {
    chain.height += 3
    assert.equal(await job.afterHalt(), false)
    assert.equal(await job.tick(), false)
  }
  assert.deepEqual([chain.signed.length, chain.probes], [1, 40])
  // The halt ends: the first look signs it at the height now and sends it.
  chain.halted = false
  assert.equal(await job.afterHalt(), true)
  assert.deepEqual([chain.signed.slice(1), chain.landed, job.gate.owed(), job.status().afterHalt], [[1_060], [1_061], false, undefined])
  assert.ok(log.some(line => line === 'HOPS node: the heartbeat after the halt landed in block 1061; the node is active, last active at block 1061; the emergency exit is closed'), log.join('\n'))
  const { counters } = metrics.flush()
  assert.deepEqual([counters['hops.heartbeat.halted'], counters['hops.heartbeat.after_halt.sent'], counters['hops.heartbeat.after_halt.landed']], [1, 1, 1])
  // Back to the usual cadence: nothing is due for the next 600 blocks.
  assert.equal(await job.tick(), false)
  assert.equal(chain.signed.length, 2)
})

test('KI-9: never a second signature in the block of the refused try; a try refused in its block is signed again in the next block, never twice in one; a heartbeat that landed late ends the owing; a node no longer active owes none', async () => {
  const { chain, actions, reader } = haltedChain()
  const job = createHeartbeatJob({ chain: reader, monitor: fixedMonitor(() => snapshot()), actions, operator: OPERATOR, random: () => 0 })
  chain.halted = true
  await job.tick()
  chain.halted = false
  // In the block of the refused try nothing is signed again (the signer would refuse the height), even with the chain open.
  assert.equal(await job.afterHalt(), false)
  assert.deepEqual([chain.signed, chain.probes, job.status().afterHalt], [[1_000], 0, { since: 1_000, tries: 0 }])
  chain.refuseInBlock = 1
  chain.height = 2_000
  assert.equal(await job.afterHalt(), false)
  assert.equal(await job.afterHalt(), false)
  assert.deepEqual([chain.signed, job.status().afterHalt], [[1_000, 2_000], { since: 1_000, tries: 1 }])
  chain.height = 2_001
  assert.equal(await job.afterHalt(), true)
  assert.deepEqual([chain.signed, job.gate.owed()], [[1_000, 2_000, 2_001], false])

  // A try answered late (it landed after the send's wait): the next look finds it on chain and signs nothing more.
  const late = haltedChain()
  const lateJob = createHeartbeatJob({ chain: late.reader, monitor: fixedMonitor(() => snapshot()), actions: late.actions, operator: OPERATOR, random: () => 0 })
  late.chain.halted = true
  await lateJob.tick()
  late.chain.halted = false
  late.chain.lastHeartbeat = 1_020
  late.chain.height = 1_030
  assert.equal(await lateJob.afterHalt(), false)
  assert.deepEqual([late.chain.signed, lateJob.gate.owed()], [[1_000], false])

  // Evicted (or unbonding) before the heartbeat could land: nothing is owed, nothing is held.
  const gone = haltedChain()
  let current = snapshot()
  const goneJob = createHeartbeatJob({ chain: gone.reader, monitor: fixedMonitor(() => current), actions: gone.actions, operator: OPERATOR, random: () => 0 })
  gone.chain.halted = true
  await goneJob.tick()
  current = snapshot({ node: { ...snapshot().node!, active: false } })
  assert.equal(await goneJob.afterHalt(), false)
  assert.deepEqual([goneJob.gate.owed(), gone.chain.signed], [false, [1_000]])
})

test(`KI-9: after ${MAX_AFTER_HALT_TRIES} tries refused in their blocks the job goes back to its usual cadence (and holds nothing any more)`, async () => {
  const { chain, actions, reader } = haltedChain()
  const log: string[] = []
  const job = createHeartbeatJob({ chain: reader, monitor: fixedMonitor(() => snapshot()), actions, operator: OPERATOR, random: () => 0, log: line => log.push(line) })
  chain.halted = true
  await job.tick()
  chain.halted = false
  chain.refuseInBlock = 1_000
  for (let index = 0; index < MAX_AFTER_HALT_TRIES; index++) {
    chain.height++
    await job.afterHalt()
  }
  assert.deepEqual([job.gate.owed(), chain.signed.length], [false, 1 + MAX_AFTER_HALT_TRIES])
  assert.ok(log.some(line => /did not land in 100 blocks; the node goes back to its usual cadence/.test(line)))
})

test('KI-9: started, the job checks at once and looks every haltPollMs while the heartbeat is owed: it lands within a fraction of a block of the halt\'s end, not at the next minute', async () => {
  const { chain, actions, reader } = haltedChain()
  chain.halted = true
  const job = createHeartbeatJob({ chain: reader, monitor: fixedMonitor(() => snapshot()), actions, operator: OPERATOR, random: () => 0, intervalMs: 60_000, haltPollMs: 10 })
  job.start()
  try {
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual([chain.signed, job.gate.owed()], [[1_000], true])
    chain.halted = false
    chain.height = 1_100
    const until = Date.now() + 2_000
    while (chain.landed.length === 0 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual([chain.landed, job.gate.owed()], [[1_101], false])
  } finally {
    job.stop()
  }
})

/** A submitter that records what it sent, in order; its dry run answers as the chain does. */
const recordingSubmitter = (chain: { halted: boolean; refuse?: string }) => {
  const sent: string[] = []
  const submitter: HopsSubmitter = {
    address: address(4),
    async submit(messages, options = {}) {
      if (chain.halted) throw halted()
      sent.push(`${options.heartbeat ? 'heartbeat ' : ''}${Object.keys(messages[0])[0]}`)
      return { txHash: 'T', code: 0 }
    },
    async simulate(messages) {
      if (chain.halted) throw halted()
      if (chain.refuse) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, `failed to execute message; ${chain.refuse}`)
      void messages
    },
  }
  return { sent, submitter }
}

test('KI-9: while the heartbeat is owed nothing else of the node\'s goes out first: a send whose dry run finds the chain open sends the heartbeat first; one still halted fails as before; a send is held when the heartbeat did not land', async () => {
  const chainState = { halted: true, refuse: undefined as string | undefined }
  const { sent, submitter } = recordingSubmitter(chainState)
  let owed = true
  let landedOk = true
  const lifted: number[] = []
  const gate = {
    owed: () => owed,
    lifted: async () => {
      lifted.push(1)
      await gated.submit([{ node: { heartbeat: {} } }], { heartbeat: true }).then(() => { if (landedOk) owed = false }, () => undefined)
    },
  }
  const metrics = createRelayMetrics()
  const gated = heartbeatFirst(submitter, () => gate, metrics)
  const crank: TxMessage[] = [{ admit_deposits: { limit: 1 } }]
  // Still halted: the send's own dry run refuses it as halted, as it would have been refused; the heartbeat is not asked for.
  await assert.rejects(gated.submit(crank), (error: unknown) => isHaltRefusal(error))
  assert.deepEqual([sent, lifted.length], [[], 0])
  // Open, and the contract refuses the crank's dry run (nothing to admit): the chain takes calls, so the heartbeat still goes first.
  chainState.halted = false
  chainState.refuse = 'NothingToAdmit'
  landedOk = false
  await assert.rejects(gated.submit(crank), (error: unknown) => error instanceof NothingSentError)
  assert.deepEqual([sent, lifted.length], [['heartbeat node'], 1])
  assert.equal(metrics.flush().counters['hops.heartbeat.held_send'], 1)
  // The heartbeat lands: the send follows it.
  chainState.refuse = undefined
  landedOk = true
  await gated.submit(crank)
  assert.deepEqual([sent, owed], [['heartbeat node', 'heartbeat node', 'admit_deposits'], false])
  // Nothing owed: sends pass straight through.
  await gated.submit(crank)
  assert.deepEqual([sent.at(-1), lifted.length], ['admit_deposits', 2])
})

test('KI-9: broadcastToAll sends the same signed bytes to every RPC at once and waits for its block; a duplicate answer changes nothing; CheckTx refusals everywhere and a failure in its block are refusals; no block in time is a send that may have gone out', async () => {
  const tx = new TextEncoder().encode('signed heartbeat bytes')
  const hash = toHex(sha256(tx)).toUpperCase()
  const got: string[] = []
  const target = (name: string, answer: () => Promise<string>) => async () => ({ broadcastTxSync: async (bytes: Uint8Array) => { got.push(`${name}:${toHex(bytes)}`); return answer() } })
  let blocks = 0
  const lookup = async (id: string) => (id === hash && ++blocks >= 3 ? { code: 0, height: 42 } : null)
  const fast = { waitMs: 1_000, pollMs: 1 }
  const result = await broadcastToAll(tx, [target('own', async () => hash), target('a', async () => { throw new Error('tx already exists in cache') }), async () => { throw new Error('connect ECONNREFUSED') }, target('b', async () => hash)], lookup, fast)
  assert.deepEqual(result, { txHash: hash, height: 42, code: 0 })
  assert.deepEqual(got.sort(), ['a', 'b', 'own'].map(name => `${name}:${toHex(tx)}`))
  // The node's own RPC is down, another one takes it.
  blocks = 0
  assert.equal((await broadcastToAll(tx, [async () => { throw new Error('down') }, target('b', async () => hash)], lookup, fast)).height, 42)
  // Every CheckTx refused it (the account's sequence, say): a refusal with its code; nothing went out.
  await assert.rejects(broadcastToAll(tx, [target('own', async () => { throw new BroadcastTxError(32, 'sdk', 'account sequence mismatch') })], lookup, fast),
    (error: unknown) => error instanceof SubmissionFailedError && error.code === 32 && error.txHash === hash)
  // In a block, failed (the contract refused it there).
  await assert.rejects(broadcastToAll(tx, [target('own', async () => hash)], async () => ({ code: 5, height: 43, rawLog: 'NodeNotIdle' }), fast),
    (error: unknown) => error instanceof SubmissionFailedError && error.code === 5 && error.log === 'NodeNotIdle')
  // Sent, in no block before the wait ends: an error that is not a refusal (it may still land; the job reads the chain).
  await assert.rejects(broadcastToAll(tx, [target('own', async () => hash)], async () => null, { waitMs: 5, pollMs: 1 }),
    (error: unknown) => !(error instanceof SubmissionFailedError) && /is in no block yet/.test((error as Error).message))
})

test('KI-9: a halt refusal is THORNode\'s, in a refusal\'s log or in the text of an error that carries it; a contract error is none', () => {
  assert.equal(isHaltRefusal(halted()), true)
  assert.equal(isHaltRefusal(new NothingSentError(new Error(`Query failed with (6): ${HALT_LOG}`))), true)
  assert.equal(isHaltRefusal(new SubmissionFailedError(SIMULATION_REFUSED, undefined, 'failed to execute message; message index: 0: checksum halted: unauthorized')), true)
  assert.equal(isHaltRefusal(new SubmissionFailedError(SIMULATION_REFUSED, undefined, 'failed to execute message; NodeNotIdle: only a node without a relay')), false)
  assert.equal(isHaltRefusal(new Error('connect ECONNREFUSED')), false)
})

// G7 review 1 (KI-9): a heartbeat owed after a halt of the proxy's code (the per-code halt mimir on its checksum) cannot go out once the
// timelock's rescue lane migrated the proxy to its rescue build (a migration THORNode does not halt; the rescue build refuses a
// heartbeat), nor while this signer's key is not the registered one, nor once the node has no record. Before, the debt then never ended
// (no try was counted) and every send of the node, the exits the rescue build exists for among them, failed with NothingSentError until
// a restart. Now the debt ends with a line in the log, and the sends go out.
for (const [name, after, line] of [
  ['the proxy runs its rescue build', { proxyBuild: 'rescue' as const }, /the proxy runs its rescue build, which takes no heartbeat: none is owed after the halt/],
  ['this signer\'s key is not the registered one', { keyRegistered: false }, /the registered attest_vk is not this signer's key: no heartbeat can go out, none is owed after the halt/],
  ['the node has no record', { node: undefined }, /the node is not registered: no heartbeat is owed after the halt/],
] as Array<[string, Partial<HopsSnapshot>, RegExp]>) {
  test(`G7 review 1, KI-9: the heartbeat owed after a halt, then ${name}: the debt ends with a line in the log, and an exit relay goes out`, async () => {
    const { chain, actions, reader } = haltedChain()
    const log: string[] = []
    const metrics = createRelayMetrics()
    let current = snapshot()
    const job = createHeartbeatJob({ chain: reader, monitor: fixedMonitor(() => current), actions, operator: OPERATOR, random: () => 0, metrics, log: line => log.push(line) })
    chain.halted = true
    await job.tick()
    assert.deepEqual([job.gate.owed(), job.status().afterHalt], [true, { since: 1_000, tries: 0 }])
    // The halt of the release build's code stays; the proxy's calls run again under the rescue build (or the key or the record went).
    current = { ...snapshot(), ...after }
    for (let block = 0; block < 300; block++) {
      chain.height++
      await job.afterHalt()
      await job.tick()
    }
    assert.deepEqual([job.gate.owed(), job.status().afterHalt, chain.signed], [false, undefined, [1_000]])
    assert.ok(log.some(entry => line.test(entry)), log.join('\n'))
    assert.equal(metrics.flush().counters['hops.heartbeat.after_halt.cannot_send'], 1)
    // The node's sends, as service.ts wraps them: an exit relay and the node's own unbond go out.
    const { sent, submitter } = recordingSubmitter({ halted: false })
    const gated = heartbeatFirst(submitter, () => job.gate)
    await gated.submit([{ exit_reveal: { nullifiers: [] } }])
    await gated.submit([{ node: { unbond: {} } }])
    assert.deepEqual(sent, ['exit_reveal', 'node'])
  })
}

test('G7 review 1, KI-9: the debt is not ended while the release build stays halted and the node can still send its heartbeat (the control)', async () => {
  const { chain, actions, reader } = haltedChain()
  const job = createHeartbeatJob({ chain: reader, monitor: fixedMonitor(() => snapshot({ proxyBuild: 'release' })), actions, operator: OPERATOR, random: () => 0 })
  chain.halted = true
  await job.tick()
  for (let block = 0; block < 300; block++) {
    chain.height++
    await job.afterHalt()
  }
  assert.deepEqual([job.gate.owed(), chain.signed], [true, [1_000]])
  const { sent, submitter } = recordingSubmitter({ halted: true })
  await assert.rejects(heartbeatFirst(submitter, () => job.gate).submit([{ exit_reveal: { nullifiers: [] } }]), (error: unknown) => isHaltRefusal(error))
  assert.deepEqual(sent, [])
})
