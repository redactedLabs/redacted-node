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
import { ACCOUNT, CREDIT_ACCOUNT, CREDIT_REGISTRY, MainnetTx, POOLS_28605842, PROXY, RELAYER, VERIFIER } from '../../v2/testing/mainnetShapes'
import { OwnFundsSource, ownFundsFromAccounting } from '../node/ownFunds'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, listScreener, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// LOCALNET-FIX (own money after a refunded swap; fub2-4, g49 K-N2) at R = D = 7,200: the account's own BTC, funded by the Reserve, pays a
// Layer-1 swap (`=:BTC.BTC:<address>`) in the same call that opens its credit account (a contract runs beside the deposit). THORNode cannot
// pay the outbound and refunds the swap in a later block's EndBlock (`refund` code 108, naming the call's hash and the account as sender);
// a refund of a secured coin takes nothing from the account. The node's own-funds replay (the real accounting over these THORNode shapes)
// is this node's own-funds source: the BTC is the account's own and no swap may take it any more, so the whole balance is returned at once
// on the own leaf, class own, never pending. Before the fix the deposit of a call that also runs a contract was never ended by a record
// (its inbound id is not certain): the coin stayed `swap_in_progress` for the swap rule's 28,800 blocks and the return waited.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const ASGARD = moduleAccount('asgard')
const BTC = 'btc-btc'
const FUNDED_BTC = 1_000_000n
const SWAPPED_BTC = 453_481n
const L1 = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'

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
  event('wasm-hops_spend', [['_contract_address', PROXY], ['kind', 'fund'], ['stmt', '1'], ['denom', BTC], ['amount', FUNDED_BTC.toString()],
    ['recipient', ACCOUNT], ['lane', 'instant'], ['consent', 'owner']]), transfer(PROXY, ACCOUNT, `${FUNDED_BTC}${BTC}`)] }
/** The account's call: its credit account opened (Rujira's registry, a contract) and a Layer-1 swap of its own BTC, in one account_call. */
const SWAP_HASH = '6696706C'.repeat(8)
const CALL: MainnetTx = {
  height: 28605020, index: 3, hash: SWAP_HASH,
  messages: [{ contract: PROXY, msg: { account_call: { account: ACCOUNT, nonce: 0, key: 'full', relayer_fee: null, fee_authorization: null, expiry_height: 28605320,
    signature: 'x', calls: [
      { wasm_execute: { contract_addr: CREDIT_REGISTRY, msg: 'eyJjcmVhdGUiOnsi', funds: [] } },
      { thorchain_deposit: { denom: BTC, asset: { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: true }, amount: SWAPPED_BTC.toString(), memo: `=:BTC.BTC:${L1}` } },
    ] } } }],
  events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'account_call']]),
    event('wasm-hops_account_call', [['_contract_address', PROXY], ['address', ACCOUNT], ['nonce', '1'], ['key', 'full']]),
    event('execute', [['_contract_address', ACCOUNT]]), event('wasm', [['_contract_address', ACCOUNT], ['action', 'execute_plan']]),
    event('execute', [['_contract_address', CREDIT_REGISTRY]]),
    event('wasm-rujira-ghost-credit/account.create', [['_contract_address', CREDIT_REGISTRY], ['address', CREDIT_ACCOUNT], ['owner', ACCOUNT]]),
    event('instantiate', [['_contract_address', CREDIT_ACCOUNT], ['code_id', '69']])],
}
const HISTORY: MainnetTx[] = [CREATED, FUNDED, CALL]
/** THORNode's refund of the swap in the next block's EndBlock: no outbound could be made (localnet fub2-4, code 108). */
const REFUNDED: Record<number, TxEvent[]> = { 28605021: [{ type: 'refund', attributes: [['code', '108'],
  ['reason', 'fail to add outbound tx: insufficient funds for outbound request'], ['id', SWAP_HASH], ['chain', 'THOR'], ['from', ACCOUNT], ['to', ASGARD],
  ['coin', `${SWAPPED_BTC} BTC-BTC`], ['memo', `=:BTC.BTC:${L1}`], ['mode', 'EndBlock']].map(([key, value]) => ({ key, value })) }] }

/** The node's own-funds accounting over that history (the replay that ships), with THORNode's refund or without it. */
const replay = (blocks: Record<number, TxEvent[]>) => {
  const { chain } = fakeTracingChain({ txs: HISTORY.map(tx => ({ height: tx.height, index: tx.index, hash: tx.hash, events: tx.events })),
    balances: { [ACCOUNT]: { [BTC]: FUNDED_BTC } }, proxy: PROXY, subwallet: ACCOUNT, height: 28605100, createdAt: { [ACCOUNT]: 28605009 }, blocks })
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
    inertContracts: async () => new Set([VERIFIER]), ownFunds: { prices, balancesAt: async () => new Map([[BTC, FUNDED_BTC]]) } })
}

const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: WAIT, returnDelay: WAIT, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 95), d: Buffer.alloc(32, 96), home: address(495), rescue: address(496) })
const screened = screenedTable(proxy)
/** Each of the mock's accounts is one replay of the history above: the node asks for it, that replay answers. */
const replayed = new Map<string, ReturnType<typeof ownFundsFromAccounting>>()
const source: OwnFundsSource = {
  async read(account) {
    const real = replayed.get(account)
    assert.ok(real, 'only a replayed account is asked')
    useProxyDialect(STRICT_DIALECT)
    try {
      return { ...await real.read(ACCOUNT), subwallet: account, height: proxy.height }
    } finally { useProxyDialect(K_DIALECT) }
  },
  async isAccount(candidate) { return proxy.state.accounts.has(candidate) },
}
let node: TestNode

test.before(async () => {
  node = await startTestNode(proxy, { seed: 95, ownFunds: source, accounting: screened.accounting, screener: listScreener() })
})
test.after(async () => { await node?.close() })
test.beforeEach(async () => { await node.node.monitor.refresh() })

const accountWith = (index: number, blocks: Record<number, TxEvent[]>) => {
  const account = createTestAccount(proxy.deployment, owner, index, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  replayed.set(account.address, ownFundsFromAccounting(replay(blocks)))
  proxy.fund(account.address, BTC, FUNDED_BTC)
  return account
}
const attest = (account: ReturnType<typeof createTestAccount>) => post(node.base, '/attest/return', { account: account.address, account_nonce: 0,
  slots: [{ k: 0, inner: account.slot(0).inner, denom: BTC, amount: FUNDED_BTC.toString() }] })

test('LOCALNET-FIX: the waits in force: 7,200 blocks for new money and for an unattested return', async () => {
  const { body } = await get(node.base, '/node')
  assert.deepEqual([body.windows.effective_deposit, body.windows.effective_return, body.windows.effective_unattested], [WAIT, WAIT, WAIT])
})

test('LOCALNET-FIX at R = D = 7,200: while THORNode shows no end of the swap paid beside a contract, the BTC it may take waits as a running swap (asked again, nothing refused)', async () => {
  const { status, body } = await attest(accountWith(0, {}))
  assert.deepEqual([status, body.code, body.kind], [503, 'OWN_FUNDS_UNAVAILABLE', 'swap_in_progress'], JSON.stringify(body))
})

test('LOCALNET-FIX at R = D = 7,200: once THORNode refunded that swap, the account\'s own BTC is returned at once on the own leaf, class own, never pending', async () => {
  const account = accountWith(1, REFUNDED)
  const { body } = await attest(account)
  assert.ok(body.attestation, JSON.stringify(body))
  const [notesBefore, pendingBefore] = [proxy.state.notes.length, proxy.state.pending.length]
  const sent = await post(node.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: BTC, amount: FUNDED_BTC }], proxy.height + 100, body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  assert.deepEqual([proxy.state.notes.length, proxy.state.pending.length], [notesBefore + 1, pendingBefore])
  const returned = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([returned.own_funds, returned.class, returned.leaf, returned.pending], [true, 'own', 'own', false])
})
