import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBase64, toUtf8 } from '@cosmjs/encoding'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { createRelayMetrics } from '../../v2/metrics'
import { TxEvent } from '../../v2/screening/fundingSources'
import { createLedgerStore, ledgerStoreDir } from '../../v2/screening/ledgerStore'
import { decideOwnFunds } from '../../v2/screening/ownFunds'
import { STRICT_DIALECT, K_DIALECT, useProxyDialect } from '../../v2/screening/proxyDialect'
import { CallTxSearch, createSendersAccounting, createSendersSources } from '../../v2/screening/shieldSenders'
import { createFinMarkets, createThornodePrices, ThornodePools } from '../../v2/screening/thornodePrices'
import { emptySwapQueue } from '../../v2/screening/thornodeSwapQueue'
import { shippedOwnFundsContractPolicy } from '../../v2/screening/userPriced'
import { fakeTracingChain } from '../../v2/testing/fakeFundingChain'
import { cw2Record, fakeWasmQueries } from '../../v2/testing/fakeWasmQueries'
import { ACCOUNT, MainnetTx, POOLS_28605842, PROXY, RELAYER, USDC, VERIFIER } from '../../v2/testing/mainnetShapes'
import { OwnFundsSource, ownFundsFromAccounting, withArchiveBackfill } from '../node/ownFunds'
import { createOwnFundsIndexer } from '../node/ownFundsIndex'
import { createArchiveBackfill } from '../node/reindexAccount'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, post, listScreener, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// FINAL-GAP KI-N3 at R = D = 7,200: an account created before this node's chain starts (the node joined late, or was resynced), with no
// checkpoint in its index, and the account's own USDC spent on a FIN buy of RUJI (no THORChain pool) before that start. Before, the node
// answered 503 history_not_indexed until an operator ran hops-cli reindex-account by hand; with one node, the coins stayed in Spending.
// Now the node reads the account from the archive RPCs it was given (HOPS_OWN_FUNDS_ARCHIVE_RPCS) on its own, and prices the old FIN buy
// from them (THORNode pruned that height): the whole RUJI is returned at once on the own leaf, class own, never pending.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const RUJI = 'x/ruji'
const RUJIRA_DAO = 'thor1hmfsqvr4cyh02z6le3wej0v4y7l605zlxjw022'
const FIN_196 = '5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071'
const FIN_PAIR = 'thor10fa857n60fa857n60fa857n60fa857n60fa857n60fa857n60faqwlk4g7'
const PAID_USDC = 100_000_000_000n
const BOUGHT = (PAID_USDC * 1_000n) / 505n
const TIP = 28605404
/** This node's THORNode holds blocks and state from here on (a state sync after the account's creation and its FIN buy). */
const NODE_EARLIEST = 28605200
const CHAIN_ID = 'thorchain-1'

const event = (type: string, pairs: Array<[string, string]>): TxEvent =>
  ({ type, attributes: [...pairs, ['msg_index', '0'] as [string, string]].map(([key, value]) => ({ key, value })) })
const transfer = (from: string, to: string, amount: string): TxEvent => event('transfer', [['recipient', to], ['sender', from], ['amount', amount]])
const relayed = (): TxEvent[] => [
  { type: 'tx', attributes: [{ key: 'acc_seq', value: `${RELAYER}/400` }] },
  event('message', [['action', '/cosmwasm.wasm.v1.MsgExecuteContract'], ['sender', RELAYER], ['module', 'wasm']]),
  event('execute', [['_contract_address', PROXY]]),
]
const CREATED: MainnetTx = { height: 28605009, index: 9, hash: 'C0'.repeat(32), events: [...relayed(), event('instantiate', [['_contract_address', ACCOUNT], ['code_id', '202']])] }
const FUNDED: MainnetTx = { height: 28605100, index: 2, hash: 'F1'.repeat(32), events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'fund']]),
  event('wasm-hops_spend', [['_contract_address', PROXY], ['kind', 'fund'], ['stmt', '1'], ['denom', USDC], ['amount', PAID_USDC.toString()],
    ['recipient', ACCOUNT], ['lane', 'instant'], ['consent', 'owner']]), transfer(PROXY, ACCOUNT, `${PAID_USDC}${USDC}`)] }
const SWAPPED: MainnetTx = {
  height: 28605102, index: 3, hash: 'A1'.repeat(32),
  messages: [{ contract: PROXY, msg: { account_call: { account: ACCOUNT, nonce: 0, key: 'full', relayer_fee: null, fee_authorization: null, expiry_height: 28605402,
    signature: 'x', calls: [{ wasm_execute: { contract_addr: FIN_PAIR, msg: toBase64(toUtf8(JSON.stringify({ swap: {} }))), funds: [{ denom: USDC, amount: PAID_USDC.toString() }] } }] } } }],
  events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'account_call']]),
    event('wasm-hops_account_call', [['_contract_address', PROXY], ['address', ACCOUNT], ['nonce', '1'], ['key', 'full']]),
    event('execute', [['_contract_address', ACCOUNT]]), event('wasm', [['_contract_address', ACCOUNT], ['action', 'execute_plan']]),
    transfer(ACCOUNT, FIN_PAIR, `${PAID_USDC}${USDC}`), event('execute', [['_contract_address', FIN_PAIR]]),
    event('wasm-rujira-fin/trade', [['_contract_address', FIN_PAIR]]), transfer(FIN_PAIR, ACCOUNT, `${BOUGHT}${RUJI}`)],
}
const HISTORY: MainnetTx[] = [CREATED, FUNDED, SWAPPED]

const bytesOf = (tx: MainnetTx) => TxRaw.encode(TxRaw.fromPartial({ bodyBytes: TxBody.encode(TxBody.fromPartial({
  messages: (tx.messages ?? []).map(message => ({ typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
    value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ sender: RELAYER, contract: message.contract, msg: toUtf8(JSON.stringify(message.msg)), funds: [] })).finish() })),
})).finish() })).finish()
/** The calls' search of a chain whose transaction index starts at `from` (a state-synced THORNode's holds nothing below its start). */
const callTxsFrom = (from: number): CallTxSearch => async (query, page, perPage) => {
  const parsed = /^execute\._contract_address='([^']+)' AND tx\.height>(\d+) AND tx\.height<=(\d+)$/.exec(query)
  assert.ok(parsed, query)
  const found = HISTORY.filter(tx => tx.height >= from && tx.height > Number(parsed[2]) && tx.height <= Number(parsed[3]) &&
    tx.events.some(item => item.type === 'execute' && item.attributes.some(attribute => attribute.key === '_contract_address' && attribute.value === parsed[1])))
  return { totalCount: found.length, txs: found.slice((page - 1) * perPage, page * perPage).map(tx => ({ height: tx.height, hash: tx.hash, code: 0, bytes: bytesOf(tx) })) }
}
const chainFrom = (earliest: number) => fakeTracingChain({ txs: HISTORY.map(tx => ({ height: tx.height, index: tx.index, hash: tx.hash, events: tx.events })),
  balances: { [ACCOUNT]: { [RUJI]: BOUGHT } }, proxy: PROXY, subwallet: ACCOUNT, height: TIP, earliest, createdAt: { [ACCOUNT]: 28605009 } }).chain
const pruned = (height: number) => new Error(`failed to load state at height ${height}; version does not exist (latest height: ${TIP})`)
/** THORNode's pools as this node's THORNode answers them (nothing below its start) and as an archive does (every height). */
const nodePools: ThornodePools = { height: async () => TIP, pools: async height => { if (height < NODE_EARLIEST) throw pruned(height); return POOLS_28605842 } }
const archivePools: ThornodePools = { height: async () => TIP, pools: async () => POOLS_28605842 }
const finCodes = () => fakeWasmQueries([
  { codeId: 196n, creator: RUJIRA_DAO, dataHash: FIN_196, contracts: [] },
  { codeId: 240n, creator: RUJIRA_DAO, dataHash: 'ab'.repeat(32), contracts: [{ address: FIN_PAIR, cw2: cw2Record('rujira-fin', '2.3.0'), denoms: [RUJI, USDC],
    book: { base: [{ price: '0.505', total: '300000000000' }], quote: [{ price: '0.5', total: '100000000000' }] } }] },
]).queries
/** This node's FIN: its books below its start are pruned too. */
const nodeFinQueries = () => {
  const queries = finCodes()
  return { async queryAbci(path: string, request: Uint8Array, height?: number) {
    if (height !== undefined && height < NODE_EARLIEST) throw pruned(height)
    return queries.queryAbci(path, request, height)
  } }
}
const policy = shippedOwnFundsContractPolicy()
const metrics = createRelayMetrics()

/** The node's own-funds stack as main.ts builds it, over its pruned chain and its index in `stateDir`; `archive`: the archive's prices. */
const nodeStack = (stateDir: string, archive: boolean) => {
  const store = createLedgerStore({ dir: ledgerStoreDir(stateDir), chainId: CHAIN_ID, proxy: PROXY })
  const sources = createSendersSources({ rpc: 'https://rpc.example', proxyContract: PROXY, chainId: CHAIN_ID, metrics, chain: chainFrom(NODE_EARLIEST), checkpoints: store,
    userPriced: policy.userPriced, selfOnly: policy.selfOnly, callTxs: callTxsFrom(NODE_EARLIEST), swapQueue: emptySwapQueue })
  const fin = createFinMarkets({ rpc: 'https://rpc.example', codeChecksums: [FIN_196], metrics, queries: nodeFinQueries() })
  const archiveFin = createFinMarkets({ rpc: 'https://archive.example', codeChecksums: [], metrics, queries: finCodes() })
  const prices = createThornodePrices({ pools: nodePools, fin, metrics,
    ...(archive ? { archive: { pools: archivePools, books: (contract: string, height: number, offset?: number) => archiveFin.book(contract, height, offset) } } : {}) })
  const accounting = createSendersAccounting({ screener: listScreener(), sources, proxyContract: PROXY, dust: { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }, metrics,
    inertContracts: async () => new Set([VERIFIER]), ownFunds: { prices, balancesAt: async () => new Map([[RUJI, BOUGHT]]) } })
  return { store, sources, accounting }
}
const strict = async <T>(run: () => Promise<T>): Promise<T> => {
  useProxyDialect(STRICT_DIALECT)
  try { return await run() } finally { useProxyDialect(K_DIALECT) }
}

const stateDir = mkdtempSync(join(tmpdir(), 'archive-backfill-'))
const stack = nodeStack(stateDir, true)
/** The backfill waits for the test (so that nothing else runs while it reads under the Strict dialect). */
let release: () => void = () => undefined
const gate = new Promise<void>(resolve => { release = resolve })
const backfillOf = createArchiveBackfill({ archives: ['https://archive.example'], ownArchive: true, store: stack.store, chainId: CHAIN_ID, proxy: PROXY, prefix: 'thor',
  userPriced: policy.userPriced, selfOnly: policy.selfOnly, chain: chainFrom(1), callTxs: callTxsFrom(1), swapQueue: emptySwapQueue })
const backfilled: string[] = []
const indexer = createOwnFundsIndexer({
  read: account => stack.sources.fundingSources.sources(account),
  checkpoint: account => stack.sources.fundingSources.checkpoint?.(account)?.height,
  indexed: () => stack.store.list(), forget: account => stack.store.forget(account),
  accounts: async () => [ACCOUNT], height: async () => TIP, earliest: async () => NODE_EARLIEST,
  backfill: async account => { await gate; backfilled.push(account); return strict(() => backfillOf(account)) },
})
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: WAIT, returnDelay: WAIT, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 95), d: Buffer.alloc(32, 96), home: address(495), rescue: address(496) })
const screened = screenedTable(proxy)
const replayed = new Map<string, string>()
const wrapped = withArchiveBackfill(ownFundsFromAccounting(stack.accounting), account => indexer.noteUnindexed(account))
const source: OwnFundsSource = {
  async read(account) {
    const subwallet = replayed.get(account)
    assert.ok(subwallet, 'only the replayed account is asked')
    return { ...await strict(() => wrapped.read(subwallet)), subwallet: account, height: proxy.height }
  },
  async isAccount(candidate) { return proxy.state.accounts.has(candidate) },
}
let node: TestNode

test.before(async () => {
  node = await startTestNode(proxy, { seed: 95, ownFunds: source, accounting: screened.accounting, screener: listScreener() })
})
test.after(async () => {
  await node?.close()
  rmSync(stateDir, { recursive: true, force: true })
})

test('FINAL-GAP KI-N3 at R = D = 7,200: an account older than the node\'s chain is read from the archive RPCs on its own; its RUJI bought on FIN with own USDC is then returned at once on the own leaf, class own', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  replayed.set(account.address, ACCOUNT)
  proxy.fund(account.address, RUJI, BOUGHT)
  const slots = [{ k: 0, inner: account.slot(0).inner, denom: RUJI, amount: BOUGHT.toString() }]
  // The node's chain does not reach the account's creation and its index has no checkpoint: the attestation hands it to the backfill.
  const first = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots })
  assert.equal(first.status, 503, JSON.stringify(first.body))
  assert.equal(first.body.kind, 'history_not_indexed')
  assert.equal(first.headers.get('retry-after'), '600', 'a backfill reads it now: asked again in ten minutes, not an hour')
  assert.match(first.body.error, /archive/)
  assert.equal(indexer.status().backfill?.waiting, 1)
  release()
  await indexer.backfilling()
  assert.deepEqual(backfilled, [ACCOUNT])
  // The node's own reader confirms the checkpoint on its own chain at the next tick.
  await strict(() => indexer.tick())
  const status = indexer.status()
  assert.deepEqual([status.indexed, status.unindexable, status.backfill], [1, 0, { running: false, done: 1, waiting: 0 }])
  const { body } = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0, slots })
  assert.ok(body.attestation, JSON.stringify(body))
  const [notesBefore, pendingBefore] = [proxy.state.notes.length, proxy.state.pending.length]
  const sent = await post(node.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: RUJI, amount: BOUGHT }], proxy.height + 100, body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  assert.deepEqual([proxy.state.notes.length, proxy.state.pending.length], [notesBefore + 1, pendingBefore])
  const returned = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([returned.own_funds, returned.class, returned.leaf, returned.pending], [true, 'own', 'own', false])
})

test('FINAL-GAP KI-N3: the backfilled account\'s old FIN buy is priced from the archive (THORNode pruned it); without the archive\'s prices the RUJI is not own', async () => {
  // The same index (the backfill above wrote it), read by a node with the archive's prices and by one without. FINAL-REVIEW1-FIX node:
  // the same-action rule (the owner's rule of P1/P2) opens only where no market values the payout (a coin no THORChain pool names and FIN
  // does not price); RUJI has a market, so a fill this node cannot price stays under the cap (E-53) and waits, as before the finish round.
  const priced = await strict(() => nodeStack(stateDir, true).accounting.account(ACCOUNT, undefined, { ownFunds: true }))
  assert.deepEqual(decideOwnFunds(priced.ownFunds!, [{ denom: RUJI, amount: BOUGHT }]), { granted: true })
  const unpriced = await strict(() => nodeStack(stateDir, false).accounting.account(ACCOUNT, undefined, { ownFunds: true }))
  assert.equal(decideOwnFunds(unpriced.ownFunds!, [{ denom: RUJI, amount: BOUGHT }]).granted, false)
})

test('FINAL-GAP KI-N3: without archive RPCs an account older than the node\'s chain stays as before (history_not_indexed, an hour), and nothing is read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-backfill-none-'))
  try {
    const bare = nodeStack(dir, false)
    const plain = createOwnFundsIndexer({
      read: account => bare.sources.fundingSources.sources(account), checkpoint: account => bare.sources.fundingSources.checkpoint?.(account)?.height,
      indexed: () => bare.store.list(), forget: account => bare.store.forget(account), accounts: async () => [ACCOUNT], height: async () => TIP, earliest: async () => NODE_EARLIEST,
    })
    await strict(() => plain.tick())
    assert.deepEqual([plain.status().unindexable, plain.status().backfill], [1, undefined])
    assert.equal(plain.noteUnindexed(ACCOUNT), false)
    const read = withArchiveBackfill(ownFundsFromAccounting(bare.accounting), account => plain.noteUnindexed(account))
    await assert.rejects(strict(() => read.read(ACCOUNT)), (error: unknown) => (error as { kind?: string }).kind === 'history_not_indexed' &&
      (error as { retryAfterSeconds?: number }).retryAfterSeconds === 3_600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
