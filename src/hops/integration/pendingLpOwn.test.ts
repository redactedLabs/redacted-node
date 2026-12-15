import assert = require('node:assert/strict')
import test = require('node:test')
import { toUtf8 } from '@cosmjs/encoding'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { createRelayMetrics } from '../../v2/metrics'
import { moduleAccount, TxEvent } from '../../v2/screening/fundingSources'
import { STRICT_DIALECT, K_DIALECT, useProxyDialect } from '../../v2/screening/proxyDialect'
import { CallTxSearch, createSendersAccounting, createSendersSources } from '../../v2/screening/shieldSenders'
import { createThornodePrices } from '../../v2/screening/thornodePrices'
import { emptySwapQueue } from '../../v2/screening/thornodeSwapQueue'
import { fakeTracingChain } from '../../v2/testing/fakeFundingChain'
import { ACCOUNT, MainnetTx, POOLS_28605842, PROXY, RELAYER, VERIFIER } from '../../v2/testing/mainnetShapes'
import { OwnFundsSource, ownFundsFromAccounting } from '../node/ownFunds'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, listScreener, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// REVIEW4-node M1 at R = D = 7,200: the account's own 100 RUNE go into an LP add THORNode keeps pending (a paired BTC address, the asset
// side never came), and the account withdraws it before it commits. THORNode v3.21.0 (handler_withdraw.go, units == 0) answers with a
// `pending_liquidity` of type withdraw and a native outbound of the account's own request, no `withdraw`. The node's own-funds replay
// (the real accounting over these THORNode shapes) is this node's own-funds source: the RUNE back is own, so the whole balance is returned
// at once on the own leaf, class own, never pending. Before the fix the replay took the 99.98 RUNE back as foreign: the leaf was refused
// (NOT_OWN_FUNDS) and the return waited the nodes' 7,200 blocks.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const ASGARD = moduleAccount('asgard')
const PAIRED = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const PAID = 100n * RUNE - 2_000_000n

// THORNode's events of each transaction, as on mainnet (the shapes of v2/screening/mainnetShapes.test.ts).
const event = (type: string, pairs: Array<[string, string]>): TxEvent =>
  ({ type, attributes: [...pairs, ['msg_index', '0'] as [string, string]].map(([key, value]) => ({ key, value })) })
const transfer = (from: string, to: string, amount: string): TxEvent => event('transfer', [['recipient', to], ['sender', from], ['amount', amount]])
const relayed = (): TxEvent[] => [
  { type: 'tx', attributes: [{ key: 'acc_seq', value: `${RELAYER}/400` }] },
  event('message', [['action', '/cosmwasm.wasm.v1.MsgExecuteContract'], ['sender', RELAYER], ['module', 'wasm']]),
  event('execute', [['_contract_address', PROXY]]),
]
const CREATED: MainnetTx = { height: 28605009, index: 9, hash: 'C0'.repeat(32), events: [...relayed(), event('instantiate', [['_contract_address', ACCOUNT], ['code_id', '202']])] }
const FUNDED: MainnetTx = { height: 28605010, index: 2, hash: 'F1'.repeat(32), events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'fund']]),
  event('wasm-hops_spend', [['_contract_address', PROXY], ['kind', 'fund'], ['stmt', '1'], ['denom', 'rune'], ['amount', (100n * RUNE).toString()],
    ['recipient', ACCOUNT], ['lane', 'instant'], ['consent', 'owner']]), transfer(PROXY, ACCOUNT, `${100n * RUNE}rune`)] }
const depositCall = (height: number, hash: string, nonce: number, amount: bigint, memo: string, did: TxEvent[]): MainnetTx => ({
  height, index: 3, hash,
  messages: [{ contract: PROXY, msg: { account_call: { account: ACCOUNT, nonce, key: 'full', relayer_fee: null, fee_authorization: null, expiry_height: height + 300,
    signature: 'x', calls: [{ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: amount.toString(), memo } }] } } }],
  events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'account_call']]),
    event('wasm-hops_account_call', [['_contract_address', PROXY], ['address', ACCOUNT], ['nonce', String(nonce + 1)], ['key', 'full']]),
    event('execute', [['_contract_address', ACCOUNT]]), event('wasm', [['_contract_address', ACCOUNT], ['action', 'execute_plan']]),
    ...(amount > 0n ? [transfer(ACCOUNT, ASGARD, `${amount}rune`)] : []), ...did],
})
const pending = (hash: string, type: 'add' | 'withdraw'): TxEvent => event('pending_liquidity', [['pool', 'BTC.BTC'], ['type', type], ['rune_address', ACCOUNT],
  ['rune_amount', (100n * RUNE).toString()], ['asset_amount', '0'], ['asset_address', PAIRED], ['THOR_txid', hash]])
const [ADD, OUT] = ['A7'.repeat(32), 'A8'.repeat(32)]
const HISTORY: MainnetTx[] = [CREATED, FUNDED,
  depositCall(28605020, ADD, 0, 100n * RUNE, `+:BTC.BTC:${PAIRED}`, [pending(ADD, 'add')]),
  depositCall(28605030, OUT, 1, 0n, '-:BTC.BTC:10000', [pending(OUT, 'withdraw'), transfer(ASGARD, ACCOUNT, `${PAID}rune`),
    event('outbound', [['in_tx_id', OUT], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', ASGARD], ['to', ACCOUNT], ['coin', `${PAID} THOR.RUNE`], ['memo', `OUT:${OUT}`]]),
    event('fee', [['tx_id', OUT], ['coins', '2000000 THOR.RUNE'], ['pool_deduct', '0']])])]

/** The node's own-funds accounting over that history (the replay that ships), read two blocks behind a tip of 28605100. */
const replay = () => {
  const { chain } = fakeTracingChain({ txs: HISTORY.map(tx => ({ height: tx.height, index: tx.index, hash: tx.hash, events: tx.events })),
    balances: { [ACCOUNT]: { rune: PAID } }, proxy: PROXY, subwallet: ACCOUNT, height: 28605100, createdAt: { [ACCOUNT]: 28605009 } })
  const bytesOf = (tx: MainnetTx) => TxRaw.encode(TxRaw.fromPartial({ bodyBytes: TxBody.encode(TxBody.fromPartial({
    messages: (tx.messages ?? []).map(message => ({ typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ sender: RELAYER, contract: message.contract, msg: toUtf8(JSON.stringify(message.msg)), funds: [] })).finish() })),
  })).finish() })).finish()
  const callTxs: CallTxSearch = async (query, page, perPage) => {
    const parsed = /^execute\._contract_address='([^']+)' AND tx\.height>(\d+) AND tx\.height<=(\d+)$/.exec(query)
    assert.ok(parsed, query)
    const found = HISTORY.filter(tx => tx.height > Number(parsed[2]) && tx.height <= Number(parsed[3]) &&
      tx.events.some(item => item.type === 'execute' && item.attributes.some(attribute => attribute.key === '_contract_address' && attribute.value === parsed[1])))
    return { totalCount: found.length, txs: found.slice((page - 1) * perPage, page * perPage).map(tx => ({ height: tx.height, hash: tx.hash, code: 0, bytes: bytesOf(tx) })) }
  }
  const metrics = createRelayMetrics()
  const prices = createThornodePrices({ pools: { height: async () => 28605100, pools: async () => POOLS_28605842 } })
  const sources = createSendersSources({ rpc: 'https://rpc.example', proxyContract: PROXY, chainId: 'thorchain-1', metrics, chain, callTxs, swapQueue: emptySwapQueue })
  return createSendersAccounting({ screener: listScreener(), sources, proxyContract: PROXY, dust: { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }, metrics,
    inertContracts: async () => new Set([VERIFIER]), ownFunds: { prices, balancesAt: async () => new Map([['rune', PAID]]) } })
}

const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: WAIT, returnDelay: WAIT, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 91), d: Buffer.alloc(32, 92), home: address(491), rescue: address(492) })
const screened = screenedTable(proxy)
/** The mock's account is the replayed one: the node asks for it, the replay answers for the mainnet history above. */
const replayed = new Map<string, string>()
const real = ownFundsFromAccounting(replay())
const source: OwnFundsSource = {
  async read(account) {
    const subwallet = replayed.get(account)
    assert.ok(subwallet, 'only the replayed account is asked')
    useProxyDialect(STRICT_DIALECT)
    try {
      return { ...await real.read(subwallet), subwallet: account, height: proxy.height }
    } finally { useProxyDialect(K_DIALECT) }
  },
  async isAccount(candidate) { return proxy.state.accounts.has(candidate) },
}
let node: TestNode

test.before(async () => {
  node = await startTestNode(proxy, { seed: 91, ownFunds: source, accounting: screened.accounting, screener: listScreener() })
})
test.after(async () => { await node?.close() })
test.beforeEach(async () => { await node.node.monitor.refresh() })

test('the waits in force: 7,200 blocks for new money and for an unattested return', async () => {
  const { body } = await get(node.base, '/node')
  assert.deepEqual([body.windows.effective_deposit, body.windows.effective_return, body.windows.effective_unattested], [WAIT, WAIT, WAIT])
})

test('REVIEW4-node M1 at R = D = 7,200: the RUNE back from the account\'s own withdraw of a pending LP add is returned at once on the own leaf, class own, never pending', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  replayed.set(account.address, ACCOUNT)
  proxy.fund(account.address, 'rune', PAID)
  const { body } = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0,
    slots: [{ k: 0, inner: account.slot(0).inner, denom: 'rune', amount: PAID.toString() }] })
  assert.ok(body.attestation, JSON.stringify(body))
  const [notesBefore, pendingBefore] = [proxy.state.notes.length, proxy.state.pending.length]
  const sent = await post(node.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: 'rune', amount: PAID }], proxy.height + 100, body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  assert.deepEqual([proxy.state.notes.length, proxy.state.pending.length], [notesBefore + 1, pendingBefore])
  const returned = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([returned.own_funds, returned.class, returned.leaf, returned.pending], [true, 'own', 'own', false])
})
