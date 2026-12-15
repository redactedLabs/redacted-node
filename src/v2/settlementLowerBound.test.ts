import assert = require('node:assert/strict')
import { once } from 'node:events'
import http = require('node:http')
import test = require('node:test')
import express = require('express')

import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { fromUtf8, toBech32, toUtf8 } from '@cosmjs/encoding'
import { createHash } from 'node:crypto'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { QuerySmartContractStateRequest, QuerySmartContractStateResponse } from 'cosmjs-types/cosmwasm/wasm/v1/query'

import { createV2RelayRouter } from './relayApi'
import { mountNodeRoutes } from './routes'
import { createCosmjsV2Relayer, V2RelayOutcomeUnknownError } from './relayer'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'

const field = (value: number) => value.toString(16).padStart(64, '0')
const address = toBech32('thor', new Uint8Array(20).fill(7))
const OUR = field(0xabc) // the request's nullifier
const lostResponse = () => new Error('Bad status on response: 504')

// Chain model: 5 spends before T1, T1 spends OUR at index 5 in block 119.
const spentAfterT1 = [1, 2, 3, 4, 5].map(field).concat([OUR])
const pinnedQueryClient = (spent: string[]) => ({
  async queryAbci(_path: string, request: Uint8Array, height?: number) {
    const query = JSON.parse(fromUtf8(QuerySmartContractStateRequest.decode(request).queryData))
    let answer: unknown
    if (query.tree) answer = { next_index: 10, next_nullifier_index: spent.length, root: 'ab'.repeat(32), root_sequence: 10, depth: 32 }
    else {
      const from = query.nullifiers.start_after === undefined ? 0 : query.nullifiers.start_after + 1
      answer = { nullifiers: spent.slice(from, from + query.nullifiers.limit).map((nullifier, offset) => ({ index: from + offset, nullifier })) }
    }
    return { value: QuerySmartContractStateResponse.encode({ data: toUtf8(JSON.stringify(answer)) }).finish(), height: height! }
  },
})

/**
 * The pre-broadcast `tree` read is issued before simulate/sign but is not
 * awaited before the broadcast. On a slow primary it is answered after T1
 * was included, so its next_nullifier_index already counts T1's own spend;
 * such a late answer must never serve as the scan's lower bound.
 */
const racingClient = (log: string[], opts: { chainHeight: () => number; getTx: () => unknown }) => {
  let broadcastStarted!: () => void
  const started = new Promise<void>(resolve => { broadcastStarted = resolve })
  return { ...signingChain(),
    async getChainId() { return 'thorchain-1' },
    async getHeight() { return opts.chainHeight() },
    async simulate() {
      if (opts.chainHeight() >= 200) throw new Error('Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 0: the note nullifier was already spent: execute wasm contract failed')
      return 100
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async queryContractSmart(_c: string, query: Record<string, unknown>) {
      if ('is_known_root' in query) return { known: true }
      assert.deepEqual(query, { tree: {} })
      log.push('tree.sent')
      await started // node processes the query only after T1's block (index 5 = OUR) was committed
      log.push('tree.answered(6)')
      return { next_index: 10, next_nullifier_index: 6, root: 'ab'.repeat(32), root_sequence: 10, depth: 32 }
    },
    async sign(_s: string, messages: Array<{ value: { msg: Uint8Array } }>) {
      return TxRaw.fromPartial({ bodyBytes: messages[0].value.msg, authInfoBytes: new Uint8Array([4]), signatures: [new Uint8Array([5])] })
    },
    async broadcastTx(bytes: Uint8Array) {
      const body = JSON.parse(fromUtf8(TxRaw.decode(bytes).bodyBytes))
      if (Object.values(body)[0] && (Object.values(body)[0] as { expiry_height: number }).expiry_height === 300) {
        const hash = createHash('sha256').update(bytes).digest('hex').toUpperCase()
        log.push('broadcast.fresh_proof')
        return { transactionHash: hash, code: 0, height: 210 }
      }
      log.push('broadcast.T1')
      broadcastStarted()
      await new Promise(resolve => setTimeout(resolve, 5))
      throw lostResponse() // T1 was admitted and lands in block 119; every reply is lost
    },
    async getTx() { return opts.getTx() },
    forceGetQueryClient: () => pinnedQueryClient(spentAfterT1),
  }
}

test('a tree read answered after the broadcast is not used as a scan lower bound, so a landed spend reads "spent"', async context => {
  const log: string[] = []
  let height = 118
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () =>
    racingClient(log, { chainHeight: () => height, getTx: () => null }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({
    rpc: 'https://rpc.example', proxyContract: address, prefix: 'thor', gasPrice: '0rune',
    chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1', resendDelaysMs: [1, 1],
  })
  let scanFrom: number | undefined
  await assert.rejects(executor.relay({ withdraw: { nullifier: OUR, expiry_height: 123 } }), (error: unknown) => {
    assert(error instanceof V2RelayOutcomeUnknownError)
    scanFrom = error.nullifierScanFrom
    return true
  })
  assert.deepEqual(log.slice(0, 3), ['tree.sent', 'broadcast.T1', 'tree.answered(6)'])
  assert.equal(scanFrom, undefined, 'a reading answered after the broadcast is no lower bound')
  // Pinned primary state past expiry + margin: OUR is spent at index 5.
  height = 200
  assert.equal(await executor.nullifiersUnspent!([OUR], 133, scanFrom), 'spent')
})

test('a landed transfer whose receipt is missing stays unknown and keeps its note reserved', async context => {
  const log: string[] = []
  let chainHeight = 118
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () =>
    racingClient(log, { chainHeight: () => chainHeight, getTx: () => null /* primary index miss */ }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({
    rpc: 'https://rpc.example', proxyContract: address, prefix: 'thor', gasPrice: '0rune',
    chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1', resendDelaysMs: [1, 1], readRetryDelaysMs: [1, 1],
  })
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, createV2RelayRouter({
    executor, chainId: 'thorchain-1', proxyContract: address, requestsPerMinute: 30, globalRequestsPerMinute: 300,
    unknownSweepMs: 5,
    policy: { addressPrefix: 'thor', minFees: new Map([['rune', 100n]]), sponsoredActions: new Set(),
      maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16 },
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const withdrawal = (root: number, expiry: number) => ({ withdraw: {
    root: field(root), nullifier: OUR, output_commitment: field(3),
    encrypted_output: Buffer.from('authenticated ciphertext').toString('base64'),
    denom: 'rune', spend_amount: '1000', relayer_fee: '100', recipient: address,
    expiry_height: expiry, proof: '1'.repeat(512),
  } })
  const post = (msg: unknown) => fetch(`http://127.0.0.1:${port}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: executor.address, msg }),
  })
  try {
    const first = await post(withdrawal(1, 123))
    assert.equal(first.status, 202)
    const { transaction_hash: hash } = await first.json()
    chainHeight = 200 // chain moves past expiry 123 + margin 10; T1 landed at 119 and spent OUR
    for (let i = 0; i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5))
    const replay = await post(withdrawal(1, 123))
    assert.equal(replay.status, 202, 'never "expired ... No note was spent" for a spend that landed')
    assert.equal((await replay.json()).transaction_hash, hash)
    const fresh = await post(withdrawal(9, 300))
    assert.equal(fresh.status, 409, 'the spent note stays reserved')
    assert.equal((await fresh.json()).code, 'RELAY_CONFLICT')
  } finally { server.close(); await once(server, 'close') }
})
