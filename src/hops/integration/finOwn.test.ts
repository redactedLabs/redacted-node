import assert = require('node:assert/strict')
import test = require('node:test')
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toBase64, toUtf8 } from '@cosmjs/encoding'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { createRelayMetrics } from '../../v2/metrics'
import { TxEvent } from '../../v2/screening/fundingSources'
import { STRICT_DIALECT, K_DIALECT, useProxyDialect } from '../../v2/screening/proxyDialect'
import { CallTxSearch, createSendersAccounting, createSendersSources } from '../../v2/screening/shieldSenders'
import { createFinMarkets, createThornodePrices } from '../../v2/screening/thornodePrices'
import { emptySwapQueue } from '../../v2/screening/thornodeSwapQueue'
import { fakeTracingChain } from '../../v2/testing/fakeFundingChain'
import { cw2Record, fakeWasmQueries } from '../../v2/testing/fakeWasmQueries'
import { ACCOUNT, MainnetTx, POOLS_28605842, PROXY, RELAYER, USDC, VERIFIER } from '../../v2/testing/mainnetShapes'
import { parseHopsConfig } from '../config'
import { OwnFundsSource, ownFundsFromAccounting } from '../node/ownFunds'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, listScreener, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// REVIEW5-node M1 (judge 1) at R = D = 7,200: a node set up from the box's template (packaging/strict-box/hops.env.template, which sets no
// HOPS_FIN_CODE_CHECKSUMS) and the account's own USDC spent on a FIN market buy of RUJI, which has no THORChain pool. The node's markets are
// the ones main.ts builds from its configuration (createFinMarkets over the chain's codes, here with the pair moved to a later FIN code of
// the same storer). The RUJI is own, so the whole balance is returned at once on the own leaf, class own, never pending. Before the fix
// main.ts built no FIN markets on such a node: the RUJI had no price, was counted foreign, the leaf was refused and the return waited the
// nodes' 7,200 blocks.

const RUNE = 100_000_000n
const WAIT = 7_200
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const RUJI = 'x/ruji'
const RUJIRA_DAO = 'thor1hmfsqvr4cyh02z6le3wej0v4y7l605zlxjw022'
/** Rujira FIN's code 196 on mainnet (the K launch kit's chain snapshot). */
const FIN_196 = '5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071'
const FIN_PAIR = 'thor10fa857n60fa857n60fa857n60fa857n60fa857n60fa857n60faqwlk4g7'
const PAID_USDC = 100_000_000_000n
/** A market buy at the ask (0.505 USDC a RUJI). */
const BOUGHT = (PAID_USDC * 1_000n) / 505n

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

/** The box's template, its placeholders filled as install.sh fills them: the node's settings as the service reads them. */
const templateNode = () => {
  const text = readFileSync(join(__dirname, '..', '..', '..', 'packaging', 'strict-box', 'hops.env.template'), 'utf8')
  const fills: Record<string, string> = {
    '<CHAIN_ID>': 'thorchain-1', '<STRICT_PROXY_ADDRESS>': PROXY, '<THORNODE_RPC>': 'http://127.0.0.1:27147', '<OPERATOR_ADDRESS>': RELAYER,
    '<ROLES>': 'relay,attest,watch,blob', '<DOMAIN>': 'node.example.org', '<INDEPENDENT_VERIFIER>': 'command:/opt/redacted-hops/bin/hops-verify',
    '<APP_ORIGINS>': '*', '<OZONE_URL>': 'https://ozone.example.org', '<OZONE_SNAPSHOT_URL>': 'https://ozone.example.org/snapshot', '<OZONE_SNAPSHOT_KEY>': 'ab'.repeat(32),
  }
  const env: Record<string, string> = { CREDENTIALS_DIRECTORY: '/run/credentials/redacted-hops.service' }
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line)
    if (!match) continue
    let value = match[2]
    for (const [placeholder, fill] of Object.entries(fills)) value = value.split(placeholder).join(fill)
    env[match[1]] = value
  }
  assert.equal(env.HOPS_FIN_CODE_CHECKSUMS, undefined)
  return parseHopsConfig(env)
}

/** The node's own-funds accounting over that history, priced as main.ts prices it: THORNode's pools and FIN's markets from the config. */
const replay = () => {
  const config = templateNode()
  const { chain } = fakeTracingChain({ txs: HISTORY.map(tx => ({ height: tx.height, index: tx.index, hash: tx.hash, events: tx.events })),
    balances: { [ACCOUNT]: { [RUJI]: BOUGHT } }, proxy: PROXY, subwallet: ACCOUNT, height: 28605404, createdAt: { [ACCOUNT]: 28605009 } })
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
  // FIN as the chain lists it: code 196 (built in) with every pair moved to a later FIN code its storer stored.
  const { queries } = fakeWasmQueries([
    { codeId: 196n, creator: RUJIRA_DAO, dataHash: FIN_196, contracts: [] },
    { codeId: 240n, creator: RUJIRA_DAO, dataHash: 'ab'.repeat(32), contracts: [{ address: FIN_PAIR, cw2: cw2Record('rujira-fin', '2.3.0'), denoms: [RUJI, USDC],
      book: { base: [{ price: '0.505', total: '300000000000' }], quote: [{ price: '0.5', total: '100000000000' }] } }] },
  ])
  const fin = createFinMarkets({ rpc: config.ownFundsRpc!, codeChecksums: config.finCodeChecksums, metrics, queries })
  const prices = createThornodePrices({ pools: { height: async () => 28605404, pools: async () => POOLS_28605842 }, fin, metrics })
  const sources = createSendersSources({ rpc: 'https://rpc.example', proxyContract: PROXY, chainId: 'thorchain-1', metrics, chain, callTxs, swapQueue: emptySwapQueue })
  return createSendersAccounting({ screener: listScreener(), sources, proxyContract: PROXY, dust: { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }, metrics,
    inertContracts: async () => new Set([VERIFIER]), ownFunds: { prices, balancesAt: async () => new Map([[RUJI, BOUGHT]]) } })
}

const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: WAIT, returnDelay: WAIT, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 93), d: Buffer.alloc(32, 94), home: address(493), rescue: address(494) })
const screened = screenedTable(proxy)
/** The mock's account is the replayed one: the node asks for it, the replay answers for the mainnet-shaped history above. */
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
  node = await startTestNode(proxy, { seed: 93, ownFunds: source, accounting: screened.accounting, screener: listScreener() })
})
test.after(async () => { await node?.close() })
test.beforeEach(async () => { await node.node.monitor.refresh() })

test('REVIEW5-node M1: the waits in force: 7,200 blocks for new money and for an unattested return; the template node knows FIN\'s codes', async () => {
  const { body } = await get(node.base, '/node')
  assert.deepEqual([body.windows.effective_deposit, body.windows.effective_return, body.windows.effective_unattested], [WAIT, WAIT, WAIT])
  assert.ok(templateNode().finCodeChecksums.length >= 2)
})

test('REVIEW5-node M1 (judge 1) at R = D = 7,200: the RUJI the account bought on FIN with its own USDC is returned at once on the own leaf, class own, never pending', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  replayed.set(account.address, ACCOUNT)
  proxy.fund(account.address, RUJI, BOUGHT)
  const { body } = await post(node.base, '/attest/return', { account: account.address, account_nonce: 0,
    slots: [{ k: 0, inner: account.slot(0).inner, denom: RUJI, amount: BOUGHT.toString() }] })
  assert.ok(body.attestation, JSON.stringify(body))
  const [notesBefore, pendingBefore] = [proxy.state.notes.length, proxy.state.pending.length]
  const sent = await post(node.base, '/relay', { msgs: [account.returnMessage(0, [{ k: 0, denom: RUJI, amount: BOUGHT }], proxy.height + 100, body.attestation)] })
  assert.equal(sent.body.status, 'submitted', JSON.stringify(sent.body))
  assert.deepEqual([proxy.state.notes.length, proxy.state.pending.length], [notesBefore + 1, pendingBefore])
  const returned = proxy.state.events.filter(item => item.action === 'hops_return').pop()!
  assert.deepEqual([returned.own_funds, returned.class, returned.leaf, returned.pending], [true, 'own', 'own', false])
})
