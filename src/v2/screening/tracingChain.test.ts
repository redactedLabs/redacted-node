import assert = require('node:assert/strict')
import test = require('node:test')
import http = require('node:http')
import { once } from 'node:events'
import { toBech32 } from '@cosmjs/encoding'
import {
  QueryCodeRequest, QueryCodeResponse, QueryContractHistoryRequest, QueryContractHistoryResponse, QueryContractInfoResponse,
} from 'cosmjs-types/cosmwasm/wasm/v1/query'
import { ContractCodeHistoryOperationType } from 'cosmjs-types/cosmwasm/wasm/v1/types'

import { createFundingChain, FundingSourcesUnavailableError, MAX_CONTRACT_HISTORY } from './fundingSources'

// The real tracing chain (createFundingChain) over a stand-in CometBFT RPC on this host: the parts of it that the other tests replace with fakes
// and that REDACTED_NODE_INDEX=providers leans on, the network it serves, where its history starts, and the code of a contract.

const contract = toBech32('thor', new Uint8Array(32).fill(7))
const CODE_HASH = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const CREATOR = toBech32('thor', new Uint8Array(20).fill(5))
const ADMIN = toBech32('thor', new Uint8Array(20).fill(6))

const statusResult = (network: string, earliest: string, version = '0.38.17') => ({
  node_info: {
    protocol_version: { p2p: '8', block: '11', app: '0' }, id: 'ab'.repeat(20), listen_addr: 'tcp://0.0.0.0:27146', network, version,
    channels: '40202122233038606100', moniker: 'stand-in', other: { tx_index: 'on', rpc_address: 'tcp://0.0.0.0:27147' },
  },
  sync_info: {
    latest_block_hash: 'AB'.repeat(32), latest_app_hash: 'CD'.repeat(32), latest_block_height: '28040100', latest_block_time: '2026-10-02T15:00:00.000000000Z',
    earliest_block_hash: 'EF'.repeat(32), earliest_app_hash: '01'.repeat(32), earliest_block_height: earliest, earliest_block_time: '2026-09-01T00:00:00.000000000Z',
    catching_up: false,
  },
  validator_info: { address: '12'.repeat(20), pub_key: { type: 'tendermint/PubKeyEd25519', value: Buffer.alloc(32, 3).toString('base64') }, voting_power: '0' },
})

const abciResult = (value: Uint8Array, height = '28040100') => ({
  response: { code: 0, log: '', info: '', index: '0', key: null, value: Buffer.from(value).toString('base64'), proofOps: null, height, codespace: '' },
})

/**
 * A JSON-RPC endpoint on 127.0.0.1 that answers `status` and the wasm queries the chain asks, and counts what it was asked (with the height
 * of a query asked at one). `history` is the contract's code history (code id, height), served `pageSize` entries a page; `answerHeight`
 * answers a query of a height with another height's.
 */
const standIn = async (params: {
  network?: string; earliest?: string; hasContract?: boolean; admin?: string; codeId?: bigint; history?: Array<[bigint, bigint]>; pageSize?: number
  answerHeight?: (asked: string) => string
}) => {
  const asked: string[] = []
  const heights: string[] = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      const call = JSON.parse(body) as { id: unknown; method: string; params?: { path?: string; data?: string } }
      const query = call.params as { path?: string; data?: string; height?: string } | undefined
      asked.push(call.method === 'abci_query' ? `${call.method} ${call.params?.path}` : call.method)
      if (call.method === 'abci_query') heights.push(query?.height ?? '')
      const height = query?.height && query.height !== '0' ? (params.answerHeight ? params.answerHeight(query.height) : query.height) : '28040100'
      const request = Buffer.from(query?.data ?? '', 'hex')
      let result: unknown
      let error: unknown
      if (call.method === 'status') {
        result = statusResult(params.network ?? 'thorchain-1', params.earliest ?? '27900000')
      } else if (call.method === 'abci_query' && call.params?.path === '/cosmwasm.wasm.v1.Query/ContractInfo') {
        if (params.hasContract === false) {
          result = { response: { code: 22, log: 'contract: not found', info: '', index: '0', key: null, value: null, proofOps: null, height: '28040100', codespace: 'wasm' } }
        } else {
          result = abciResult(QueryContractInfoResponse.encode(QueryContractInfoResponse.fromPartial({
            address: contract, contractInfo: { codeId: params.codeId ?? 7n, creator: CREATOR, admin: params.admin ?? '', label: 'a book', ibcPortId: '' },
          })).finish(), height)
        }
      } else if (call.method === 'abci_query' && call.params?.path === '/cosmwasm.wasm.v1.Query/ContractHistory') {
        const { pagination } = QueryContractHistoryRequest.decode(request)
        const from = pagination?.key?.length ? Number(Buffer.from(pagination.key).toString()) : 0
        const history = params.history ?? [[7n, 10n]]
        const page = history.slice(from, from + Math.min(Number(pagination?.limit ?? 100n), params.pageSize ?? 100))
        const next = from + page.length < history.length ? Buffer.from(String(from + page.length)) : new Uint8Array()
        result = abciResult(QueryContractHistoryResponse.encode(QueryContractHistoryResponse.fromPartial({
          entries: page.map(([codeId, blockHeight], index) => ({
            operation: from + index === 0 ? ContractCodeHistoryOperationType.CONTRACT_CODE_HISTORY_OPERATION_TYPE_INIT
              : ContractCodeHistoryOperationType.CONTRACT_CODE_HISTORY_OPERATION_TYPE_MIGRATE,
            codeId, updated: { blockHeight, txIndex: BigInt(from + index) }, msg: new Uint8Array(),
          })),
          pagination: { nextKey: next, total: 0n },
        })).finish(), height)
      } else if (call.method === 'abci_query' && call.params?.path === '/cosmwasm.wasm.v1.Query/Code') {
        const { codeId } = QueryCodeRequest.decode(request)
        result = abciResult(QueryCodeResponse.encode(QueryCodeResponse.fromPartial({
          codeInfo: { codeId, creator: contract, dataHash: codeId === 7n ? CODE_HASH : new Uint8Array(32).fill(Number(codeId)), instantiatePermission: undefined },
          data: new Uint8Array(),
        })).finish())
      } else {
        error = { code: -32601, message: 'method not found' }
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, ...(error ? { error } : { result }) }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, asked, heights, close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) }
}

test('the tracing chain says where its history starts (the status\' earliest block), and the height it has reached', async () => {
  const rpc = await standIn({ earliest: '27900000' })
  try {
    const chain = await createFundingChain({ rpc: rpc.url, proxyContract: contract, chainId: 'thorchain-1' })
    assert.equal(await chain.earliestHeight!(), 27_900_000)
    assert.equal(await chain.height(), 28_040_100)
  } finally { await rpc.close() }
  // An archive node starts at the first block of its chain.
  const archive = await standIn({ earliest: '1' })
  try {
    assert.equal(await (await createFundingChain({ rpc: archive.url, proxyContract: contract })).earliestHeight!(), 1)
  } finally { await archive.close() }
})

test('a tracing chain of another network is no answer, for its height and for where its history starts alike', async () => {
  const rpc = await standIn({ network: 'thorchain-stagenet-2' })
  try {
    const chain = await createFundingChain({ rpc: rpc.url, proxyContract: contract, chainId: 'thorchain-1' })
    await assert.rejects(chain.height(), FundingSourcesUnavailableError)
    await assert.rejects(chain.earliestHeight!(), FundingSourcesUnavailableError)
    // The operator's own RPC is not asked which network it serves (no chain id is given).
    const own = await createFundingChain({ rpc: rpc.url, proxyContract: contract })
    assert.equal(await own.earliestHeight!(), 27_900_000)
  } finally { await rpc.close() }
})

test('the code of a contract is the checksum the chain records for its code id, asked once per code id; a contract that is not there is a failed read, never "no contract"', async () => {
  const rpc = await standIn({})
  try {
    const chain = await createFundingChain({ rpc: rpc.url, proxyContract: contract })
    const expected = Buffer.from(CODE_HASH).toString('hex')
    assert.equal(await chain.contractCode!(contract), expected)
    assert.equal(await chain.contractCode!(contract), expected)
    assert.equal(rpc.asked.filter(item => item === 'abci_query /cosmwasm.wasm.v1.Query/Code').length, 1, 'the code id\'s checksum is kept')
    assert.equal(rpc.asked.filter(item => item === 'abci_query /cosmwasm.wasm.v1.Query/ContractInfo').length, 2, 'the contract is asked each time (the reader keeps it for ten minutes)')
  } finally { await rpc.close() }
  const missing = await standIn({ hasContract: false })
  try {
    const chain = await createFundingChain({ rpc: missing.url, proxyContract: contract })
    await assert.rejects(chain.contractCode!(contract))
  } finally { await missing.close() }
})

test('FU-REVIEW4 H1: a contract\'s record is its creator, admin and code history as the chain held them at the height asked, every page of it; an answer of another height, a history that does not end with the code it runs or reaches past the height, or a contract that is not there is a failed read; a history longer than the node reads is not whole', async () => {
  const HISTORY: Array<[bigint, bigint]> = [[3n, 100n], [5n, 200n], [9n, 300n]]
  const rpc = await standIn({ admin: ADMIN, codeId: 9n, history: HISTORY, pageSize: 2 })
  try {
    const chain = await createFundingChain({ rpc: rpc.url, proxyContract: contract })
    assert.deepEqual(await chain.contractRecord!(contract, 28_000_000), {
      creator: CREATOR, admin: ADMIN, codes: [{ codeId: '3', height: 100 }, { codeId: '5', height: 200 }, { codeId: '9', height: 300 }], complete: true, height: 28_000_000,
    })
    // The contract once and the history in two pages, each asked at the height.
    assert.deepEqual(rpc.asked.filter(item => item.startsWith('abci_query')), ['abci_query /cosmwasm.wasm.v1.Query/ContractInfo',
      'abci_query /cosmwasm.wasm.v1.Query/ContractHistory', 'abci_query /cosmwasm.wasm.v1.Query/ContractHistory'])
    assert.deepEqual(rpc.heights, ['28000000', '28000000', '28000000'])
    // A code id's checksum: the chain's, asked once (the same as the contract's code reads); a code id that is no number is never asked.
    assert.equal(await chain.codeChecksum!('9'), '09'.repeat(32))
    assert.equal(await chain.codeChecksum!('9'), '09'.repeat(32))
    assert.equal(await chain.codeChecksum!('7'), Buffer.from(CODE_HASH).toString('hex'))
    assert.equal(rpc.asked.filter(item => item === 'abci_query /cosmwasm.wasm.v1.Query/Code').length, 2)
    for (const codeId of ['0', '07', '-1', '1e3', '', '123456789012345678901']) await assert.rejects(chain.codeChecksum!(codeId), FundingSourcesUnavailableError, codeId)
    assert.equal(rpc.asked.filter(item => item === 'abci_query /cosmwasm.wasm.v1.Query/Code').length, 2)
  } finally { await rpc.close() }
  // No admin: the record names none.
  const ownerless = await standIn({ codeId: 7n })
  try {
    assert.deepEqual(await (await createFundingChain({ rpc: ownerless.url, proxyContract: contract })).contractRecord!(contract, 500),
      { creator: CREATOR, codes: [{ codeId: '7', height: 10 }], complete: true, height: 500 })
  } finally { await ownerless.close() }
  // Exactly as many entries as the node reads is the whole history; one more is not whole (the first ones, never self-only).
  const many = (count: number): Array<[bigint, bigint]> => Array.from({ length: count }, (_, index) => [BigInt(index % 2 === 0 ? 3 : 5), BigInt(index + 1)])
  // Pages of 100 (what the node asks for), or of 7 (a node that answers fewer: the page that crosses the bound).
  for (const [count, complete, pages, pageSize] of [[MAX_CONTRACT_HISTORY, true, 3, 100], [MAX_CONTRACT_HISTORY + 1, false, 3, 100],
    [MAX_CONTRACT_HISTORY + 250, false, 3, 100], [MAX_CONTRACT_HISTORY, true, 43, 7], [MAX_CONTRACT_HISTORY + 1, false, 43, 7]] as const) {
    const history = many(count)
    const long = await standIn({ admin: ADMIN, codeId: history[history.length - 1][0], history, pageSize })
    try {
      const record = await (await createFundingChain({ rpc: long.url, proxyContract: contract })).contractRecord!(contract, 28_000_000)
      assert.deepEqual([record?.complete, record?.codes.length], [complete, MAX_CONTRACT_HISTORY], `${count} in pages of ${pageSize}`)
      assert.equal(long.asked.filter(item => item === 'abci_query /cosmwasm.wasm.v1.Query/ContractHistory').length, pages, `${count} in pages of ${pageSize}`)
    } finally { await long.close() }
  }
  // Each a failed read, never a record or "no contract".
  const failing: Array<[string, Parameters<typeof standIn>[0]]> = [
    ['another height\'s answer', { admin: ADMIN, codeId: 9n, history: HISTORY, answerHeight: () => '28040100' }],
    ['another height\'s answer for a later page', { admin: ADMIN, codeId: 9n, history: HISTORY, pageSize: 2, answerHeight: (() => { let n = 0; return (height: string) => (++n === 3 ? '27999999' : height) })() }],
    ['a history that ends with another code', { admin: ADMIN, codeId: 5n, history: HISTORY }],
    ['a history that ends with another code on its last page', { admin: ADMIN, codeId: 5n, history: HISTORY, pageSize: 2 }],
    ['an entry after the height', { admin: ADMIN, codeId: 9n, history: [[3n, 100n], [9n, 28_000_001n]] }],
    ['no history', { admin: ADMIN, codeId: 9n, history: [] }],
    ['no contract', { hasContract: false }],
  ]
  for (const [label, params] of failing) {
    const rpcFailing = await standIn(params)
    try {
      await assert.rejects((await createFundingChain({ rpc: rpcFailing.url, proxyContract: contract })).contractRecord!(contract, 28_000_000), label)
    } finally { await rpcFailing.close() }
  }
})
