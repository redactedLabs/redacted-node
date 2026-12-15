import assert = require('node:assert/strict')
import test = require('node:test')

import { createServer, Server } from 'node:http'
import { AddressInfo, createServer as createTcpServer, Socket } from 'node:net'

import { sha256 } from '@cosmjs/crypto'
import { toHex } from '@cosmjs/encoding'
import { BroadcastTxError } from '@cosmjs/stargate'
import { BaseAccount } from 'cosmjs-types/cosmos/auth/v1beta1/auth'
import { QueryAccountResponse } from 'cosmjs-types/cosmos/auth/v1beta1/query'
import { SimulateResponse } from 'cosmjs-types/cosmos/tx/v1beta1/service'
import { Any } from 'cosmjs-types/google/protobuf/any'

import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode } from '../testing/harness'
import { createCosmjsHopsChain } from './chain'
import { chainIsCurrent, createHoldQueue, HOLD_MAX_ATTEMPTS, HOLD_REDRAW_GAP_MS, NothingSentError } from './holds'
import { contractErrorOf } from './relay'
import { broadcastToAll, BroadcastTarget, createCosmjsSubmitter, SubmissionFailedError } from './submitter'

// Errata E-75 (14), the recheck of release B, round 3: a simulation that gets no answer inside `submit` has sent nothing, and it used up the five tries of a real send. The real
// cosmjs submitter and chain reader against a stub Comet RPC: `status` answers (the reader stays current, so the queue goes on looking) and what `mode` names does not.

type Mode = 'ok' | 'jsonrpc_error' | 'hang' | 'abci_code' | 'simulate_error' | 'simulate_hang' | 'account_error' | 'second_account_error' | 'refused' | 'broadcast_error'
const PROXY = 'thor1proxy'
const HEX32 = 'AB'.repeat(32)

const startStubRpc = async (signer: () => string) => {
  const state = { height: 1_000, mode: 'ok' as Mode, broadcasts: 0, accountReads: 0 }
  const server: Server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const { id, method, params } = JSON.parse(body)
      const answer = (result: unknown) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, result })) }
      const error = (message: string) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message, data: message } })) }
      if (method === 'status') {
        const now = new Date().toISOString()
        return answer({
          node_info: { protocol_version: { p2p: '8', block: '11', app: '0' }, id: 'aa'.repeat(20), listen_addr: 'tcp://0.0.0.0:26656', network: 'stub-1', version: '0.38.12', channels: '40', moniker: 'stub', other: { tx_index: 'on', rpc_address: 'tcp://0.0.0.0:26657' } },
          sync_info: { latest_block_hash: HEX32, latest_app_hash: HEX32, latest_block_height: String(state.height), latest_block_time: now, earliest_block_hash: HEX32, earliest_app_hash: HEX32, earliest_block_height: '1', earliest_block_time: now, catching_up: false },
          validator_info: { address: 'AA'.repeat(20), pub_key: { type: 'tendermint/PubKeyEd25519', value: Buffer.alloc(32, 1).toString('base64') }, voting_power: '0' },
        })
      }
      if (method === 'abci_query') {
        const path: string = params.path
        const isSimulate = path.endsWith('/Simulate')
        const isAccount = path.endsWith('/Account')
        if (isAccount) state.accountReads++
        // The simulation reads the sequence first and passes; the signature's own reading is the second one.
        if (state.mode === 'second_account_error' && isAccount && state.accountReads === 2) return error('Internal error')
        if (state.mode === 'hang' || (state.mode === 'simulate_hang' && isSimulate)) return // no answer: the transport's timeout
        if (state.mode === 'jsonrpc_error' || (state.mode === 'simulate_error' && isSimulate) || (state.mode === 'account_error' && isAccount)) return error('Internal error')
        if (state.mode === 'abci_code') return answer({ response: { code: 1, log: 'the app answered no', height: String(state.height) } })
        if (state.mode === 'refused' && isSimulate) return answer({ response: { code: 5, log: 'failed to execute message; message index: 0: NullifierSpent: abc: execute wasm contract failed', height: String(state.height) } })
        const value = isAccount
          ? QueryAccountResponse.encode({ account: Any.fromPartial({ typeUrl: '/cosmos.auth.v1beta1.BaseAccount', value: BaseAccount.encode(BaseAccount.fromPartial({ address: signer(), accountNumber: 7n, sequence: 3n })).finish() }) }).finish()
          : SimulateResponse.encode(SimulateResponse.fromPartial({ gasInfo: { gasWanted: 1_000n, gasUsed: 1_000n } })).finish()
        return answer({ response: { code: 0, log: '', value: Buffer.from(value).toString('base64'), height: String(state.height) } })
      }
      if (method === 'broadcast_tx_sync') {
        state.broadcasts++
        if (state.mode === 'broadcast_error') return error('Internal error')
        return answer({ code: 0, data: '', log: '', codespace: '', hash: HEX32 })
      }
      if (method === 'tx_search') {
        return answer({ txs: [{ hash: HEX32, height: String(state.height), index: 0, tx_result: { code: 0, data: null, log: '', info: '', gas_wanted: '1000', gas_used: '1000', events: [], codespace: '' }, tx: 'AA==' }], total_count: '1' })
      }
      return error(`no method ${method}`)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

const stack = async (settings: { maxGas?: number } = {}) => {
  let signer = ''
  const rpc = await startStubRpc(() => signer)
  const chain = await createCosmjsHopsChain({ rpc: rpc.url, proxy: PROXY, timeoutMs: 300 })
  const submitter = await createCosmjsSubmitter({ rpc: rpc.url, proxy: PROXY, privateKeyHex: '11'.repeat(32), prefix: 'thor', gasPrice: '0rune', chainId: 'stub-1', timeoutMs: 300, ...settings })
  signer = submitter.address
  const counters: Record<string, number> = {}
  const queue = createHoldQueue<string>({
    height: () => chain.height(),
    current: async () => chainIsCurrent(await chain.syncInfo!(), Date.now()),
    redrawGapMs: HOLD_REDRAW_GAP_MS,
    pick: low => low,
    // The service's rule (service.ts).
    retryable: error => !(error instanceof SubmissionFailedError) || contractErrorOf(error.log) === 'TooManyAccounts',
    submit: async () => { await submitter.submit([{ withdraw: {} }]) },
    metrics: { count: (name: string) => { counters[name] = (counters[name] ?? 0) + 1 }, gauge: () => undefined } as never,
  })
  return { rpc, submitter, queue, counters }
}

for (const mode of ['jsonrpc_error', 'hang', 'abci_code', 'simulate_error', 'simulate_hang', 'account_error'] as Mode[]) {
  test(`${mode}: no answer before the broadcast: submit says nothing was sent, and nothing was`, async () => {
    const parts = await stack()
    try {
      parts.rpc.state.mode = mode
      await assert.rejects(parts.submitter.submit([{ withdraw: {} }]), (error: unknown) => error instanceof NothingSentError && error.reason !== undefined)
      assert.equal(parts.rpc.state.broadcasts, 0)
    } finally { await parts.rpc.close() }
  })
}

test('the signature\'s own reading of the sequence without an answer, past a simulation that passed: nothing was sent, and it uses up no try', async () => {
  const parts = await stack()
  try {
    parts.rpc.state.mode = 'second_account_error'
    parts.rpc.state.accountReads = 0
    await assert.rejects(parts.submitter.submit([{ withdraw: {} }]), (error: unknown) => error instanceof NothingSentError && error.reason !== undefined)
    assert.equal(parts.rpc.state.broadcasts, 0)
    parts.rpc.state.accountReads = 0
    parts.queue.add('message', parts.rpc.state.height, 3_000, parts.rpc.state.height + 3_600)
    assert.equal(await parts.queue.tick(), 0)
    assert.equal(parts.queue.size(), 1)
    assert.equal(parts.counters['hops.holds.failed'], undefined)
    assert.equal(parts.counters['hops.holds.not_sent'], 1)
  } finally { await parts.rpc.close() }
})

test('a gas above the configured maximum is a verdict and not a look without an answer: final, and nothing is broadcast', async () => {
  const parts = await stack({ maxGas: 1 })
  try {
    await assert.rejects(parts.submitter.submit([{ withdraw: {} }]), (error: unknown) => error instanceof SubmissionFailedError && /gas above/.test((error as SubmissionFailedError).log))
    parts.queue.add('message', parts.rpc.state.height, 3_000, parts.rpc.state.height + 3_600)
    assert.equal(await parts.queue.tick(), 0)
    assert.equal(parts.queue.size(), 0)
    assert.equal(parts.counters['hops.holds.failed'], 1)
    assert.equal(parts.counters['hops.holds.not_sent'], undefined)
    assert.equal(parts.rpc.state.broadcasts, 0)
  } finally { await parts.rpc.close() }
})

test('a simulation without an answer for 1,000 blocks: no try is used up, the hold stays, and it lands when the chain answers', async () => {
  const parts = await stack()
  try {
    const start = parts.rpc.state.height
    parts.queue.add('message', start, 3_000, start + 3_600)
    parts.rpc.state.mode = 'simulate_error'
    for (let block = 0; block < 1_000; block += 5) {
      assert.equal(await parts.queue.tick(), 0)
      parts.rpc.state.height += 5
    }
    assert.equal(parts.queue.size(), 1)
    assert.equal(parts.counters['hops.holds.failed'], undefined)
    assert.ok(parts.counters['hops.holds.not_sent'] >= 90, String(parts.counters['hops.holds.not_sent']))
    assert.equal(parts.rpc.state.broadcasts, 0)
    parts.rpc.state.mode = 'ok'
    let sent = 0
    for (let block = 0; block < 2_100 && !sent; block += 5) {
      sent = await parts.queue.tick()
      parts.rpc.state.height += 5
    }
    assert.equal(sent, 1)
    assert.equal(parts.rpc.state.broadcasts, 1)
    assert.equal(parts.counters['hops.holds.submitted'], 1)
  } finally { await parts.rpc.close() }
})

test('a broadcast that fails stays a real try: it may have gone out, and five of them end the hold', async () => {
  const parts = await stack()
  try {
    const start = parts.rpc.state.height
    parts.queue.add('message', start, 3_000, start + 3_600)
    parts.rpc.state.mode = 'broadcast_error'
    for (let block = 0; block < 200 && parts.queue.size(); block++) {
      await parts.queue.tick()
      parts.rpc.state.height += 1
    }
    assert.equal(parts.queue.size(), 0)
    assert.equal(parts.rpc.state.broadcasts, HOLD_MAX_ATTEMPTS)
    assert.equal(parts.counters['hops.holds.failed'], 1)
    assert.equal(parts.counters['hops.holds.not_sent'], undefined)
  } finally { await parts.rpc.close() }
})

test('the contract refusing in simulation is one try and final, as before', async () => {
  const parts = await stack()
  try {
    parts.queue.add('message', parts.rpc.state.height, 3_000, parts.rpc.state.height + 3_600)
    parts.rpc.state.mode = 'refused'
    await parts.queue.tick()
    assert.equal(parts.queue.size(), 0)
    assert.equal(parts.counters['hops.holds.failed'], 1)
    assert.equal(parts.rpc.state.broadcasts, 0)
    await assert.rejects(parts.submitter.submit([{ withdraw: {} }]), SubmissionFailedError)
  } finally { await parts.rpc.close() }
})

test('an unheld relay when the chain does not answer before the broadcast: 429 BUSY, so the client\'s inputs are free at once, and the same message lands afterwards', async () => {
  const RUNE = 100_000_000n
  const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
  const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 121), d: Buffer.alloc(32, 122), home: address(680), rescue: address(681) })
  const depositor = address(684)
  proxy.fund(depositor, 'rune', 1_000n * RUNE)
  const node = await startTestNode(proxy, { seed: 281, cranks: false })
  const submitter = node.node.relayDeps.submitter
  const submit = submitter.submit
  try {
    const [note] = await depositThrough(proxy, node.base, depositor, [owner.deposit(0, 'rune', 20n * RUNE)])
    const payee = address(685)
    const { message } = withMockProof(withdrawMessage(owner, proxy, note, { recipient: payee, amount: 1n * RUNE, relayer: node.operator, expiry: proxy.height + 600 }).message, chainContextOf(proxy))
    submitter.submit = async () => { throw new NothingSentError(new Error('the rpc said detail-7')) }
    const refused = await post(node.base, '/relay', { msgs: [message] })
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind, refused.headers.get('retry-after')], [429, 'BUSY', 'chain_unavailable', '30'], JSON.stringify(refused.body))
    assert.equal(JSON.stringify(refused.body).includes('detail-7'), false, 'fixed text')
    assert.equal(proxy.balance(payee, 'rune'), 0n)
    submitter.submit = submit
    assert.equal((await post(node.base, '/relay', { msgs: [message] })).body.status, 'submitted')
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
  } finally {
    submitter.submit = submit
    await node.close()
  }
})

test('KI-9: a heartbeat goes to the node\'s RPC and to every HOPS_HEARTBEAT_RPCS one, the same signed bytes; one down changes nothing; any other send goes to the node\'s RPC only', async () => {
  let signer = ''
  const own = await startStubRpc(() => signer)
  const other = await startStubRpc(() => signer)
  try {
    const submitter = await createCosmjsSubmitter({ rpc: own.url, proxy: PROXY, privateKeyHex: '11'.repeat(32), prefix: 'thor', gasPrice: '0rune', chainId: 'stub-1', timeoutMs: 300,
      broadcastPollMs: 5, heartbeatRpcs: [other.url, 'http://127.0.0.1:9'], heartbeatWaitMs: 2_000 })
    signer = submitter.address
    const beat = await submitter.submit([{ node: { heartbeat: { auth: { signed_height: 1_000, signature: '' } } } }], { heartbeat: true })
    // G7 review 1: the send answers once one RPC took it; the others finish on their own (outside the queue).
    await until(() => other.state.broadcasts === 1)
    assert.deepEqual([beat.code, beat.height, own.state.broadcasts, other.state.broadcasts], [0, 1_000, 1, 1])
    // The node's own RPC refuses to broadcast: the other one takes it.
    own.state.mode = 'broadcast_error'
    await submitter.submit([{ node: { heartbeat: { auth: { signed_height: 1_001, signature: '' } } } }], { heartbeat: true })
    assert.deepEqual([own.state.broadcasts, other.state.broadcasts], [2, 2])
    // Every other send: the node's RPC alone, as before.
    own.state.mode = 'ok'
    await submitter.submit([{ withdraw: {} }])
    assert.deepEqual([own.state.broadcasts, other.state.broadcasts], [3, 2])
  } finally {
    await own.close()
    await other.close()
  }
})

/** Waits until `ready` holds (at most 2 s). */
const until = async (ready: () => boolean) => {
  const end = Date.now() + 2_000
  while (!ready() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5))
}
/** Whether `pending` settled within `ms`. */
const settledWithin = async (pending: Promise<unknown>, ms: number): Promise<boolean> => {
  let settled = false
  pending.then(() => { settled = true }, () => { settled = true })
  const end = Date.now() + ms
  while (!settled && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5))
  return settled
}
/** An RPC that takes the TCP connection and never answers (one that hangs). */
const startSilentRpc = async () => {
  const sockets: Socket[] = []
  const server = createTcpServer(socket => { sockets.push(socket); socket.on('error', () => undefined) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sockets,
    close: () => new Promise<void>(resolve => { sockets.forEach(socket => socket.destroy()); server.close(() => resolve()) }) }
}

// G7 review 1 (KI-9): a HOPS_HEARTBEAT_RPCS target was connected with no time limit (CosmJS's status request has none; the transport's
// timeout was set only after the connect), and the heartbeat's send waited for every target in the submitter's queue. One target that
// takes the connection and never answers held every send of the node (relays, holds, votes, cranks, the next heartbeat try) for up to
// undici's 300 s. Now the send answers once one RPC took the heartbeat, each target is connected and asked within its own time limit,
// and the others finish outside the queue.
test('G7 review 1, KI-9: broadcastToAll answers once one RPC took the transaction; a target that never answers does not hold it', async () => {
  const tx = new TextEncoder().encode('signed heartbeat bytes')
  const hash = toHex(sha256(tx)).toUpperCase()
  const never = async (): Promise<BroadcastTarget> => new Promise<BroadcastTarget>(() => undefined)
  const own = async (): Promise<BroadcastTarget> => ({ broadcastTxSync: async () => hash })
  const sent = broadcastToAll(tx, [own, never], async id => (id === hash ? { code: 0, height: 7 } : null), { waitMs: 1_000, pollMs: 1 })
  assert.equal(await settledWithin(sent, 500), true)
  assert.deepEqual(await sent, { txHash: hash, height: 7, code: 0 })
  // A target that answers later than the first does not change the result either (nor the refusal of every one that answered).
  const slowRefusal = async (): Promise<BroadcastTarget> => ({ broadcastTxSync: () => new Promise<string>((_resolve, reject) => setTimeout(() => reject(new Error('late')), 50)) })
  assert.equal((await broadcastToAll(tx, [slowRefusal, own], async () => ({ code: 0, height: 8 }), { waitMs: 1_000, pollMs: 1 })).height, 8)
  // None took it: still a refusal with the CheckTx code where one refused it, once every target answered.
  await assert.rejects(broadcastToAll(tx, [slowRefusal, async () => ({ broadcastTxSync: async () => { throw new BroadcastTxError(32, 'sdk', 'account sequence mismatch') } })], async () => null, { waitMs: 5, pollMs: 1 }),
    (error: unknown) => error instanceof SubmissionFailedError && error.code === 32)
})

test('G7 review 1, KI-9: a HOPS_HEARTBEAT_RPCS target that takes the connection and never answers holds neither the heartbeat nor a send queued behind it', async () => {
  let signer = ''
  const own = await startStubRpc(() => signer)
  const silent = await startSilentRpc()
  try {
    const submitter = await createCosmjsSubmitter({ rpc: own.url, proxy: PROXY, privateKeyHex: '11'.repeat(32), prefix: 'thor', gasPrice: '0rune', chainId: 'stub-1', timeoutMs: 300,
      broadcastPollMs: 5, heartbeatRpcs: [silent.url], heartbeatWaitMs: 2_000 })
    signer = submitter.address
    // The node's own RPC takes it: the heartbeat answers at once, and the send behind it follows.
    const beat = submitter.submit([{ node: { heartbeat: { auth: { signed_height: 1_000, signature: '' } } } }], { heartbeat: true })
    const relay = submitter.submit([{ withdraw: {} }])
    assert.deepEqual([await settledWithin(beat, 3_000), await settledWithin(relay, 1_000)], [true, true])
    assert.deepEqual([(await beat).code, (await relay).code, own.state.broadcasts], [0, 0, 2])
    // The node's own RPC refuses to broadcast and the other one never answers: the heartbeat fails within the target's time limit (it
    // was sent nowhere), and the send behind it goes out.
    own.state.mode = 'broadcast_error'
    const refused = submitter.submit([{ node: { heartbeat: { auth: { signed_height: 1_001, signature: '' } } } }], { heartbeat: true })
    refused.catch(() => undefined)
    const behind = submitter.submit([{ node: { unbond: {} } }])
    behind.catch(() => undefined)
    assert.equal(await settledWithin(refused, 3_000), true)
    await assert.rejects(refused)
    own.state.mode = 'ok'
    assert.equal(await settledWithin(behind, 1_000), true)
    assert.ok(silent.sockets.length >= 1, 'the silent target was asked')
  } finally {
    await silent.close()
    await own.close()
  }
})

test('G7 review 1: a send asks for its block at the submitter\'s poll interval (it was CosmJS\'s 3 s: the half-second setting reached only signAndBroadcast, which the submitter no longer calls)', async () => {
  let signer = ''
  const own = await startStubRpc(() => signer)
  try {
    const submitter = await createCosmjsSubmitter({ rpc: own.url, proxy: PROXY, privateKeyHex: '11'.repeat(32), prefix: 'thor', gasPrice: '0rune', chainId: 'stub-1', timeoutMs: 300, broadcastPollMs: 5 })
    signer = submitter.address
    const started = Date.now()
    const sent = submitter.submit([{ withdraw: {} }])
    assert.equal(await settledWithin(sent, 1_500), true, 'the block is asked for within the poll interval, not after 3 s')
    assert.deepEqual([(await sent).code, (await sent).height, own.state.broadcasts], [0, 1_000, 1])
    assert.ok(Date.now() - started < 1_500)
  } finally {
    await own.close()
  }
})
