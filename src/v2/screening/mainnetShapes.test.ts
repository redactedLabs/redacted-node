import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBase64, toBech32, toUtf8 } from '@cosmjs/encoding'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { parseHopsConfig } from '../../hops/config'
import { decidePendingReturn, ownFundsFromAccounting } from '../../hops/node/ownFunds'
import { createRelayMetrics } from '../metrics'
import { FakeContract, FakeTx, fakeTracingChain } from '../testing/fakeFundingChain'
import { cw2Record, fakeWasmQueries } from '../testing/fakeWasmQueries'
import {
  AAVE, ACCOUNT, BLOCK_28605842, BORROW_28605011, CREDIT_ACCOUNT, CREDIT_REGISTRY, FUND_28605009, GHOST_VAULT_USDC, MainnetTx, POOLS_28605842, PROXY, RELAYER,
  SWAP_28605842, USDC, VERIFIER,
} from '../testing/mainnetShapes'
import { CheckpointStore, FlowTransfer, Ledger, LEDGER_REVISION, moduleAccount, TxEvent } from './fundingSources'
import { V2ScreeningUnavailableError } from './errors'
import { DustPolicy } from './holdBack'
import { createLedgerStore } from './ledgerStore'
import { BLOCKS_PER_YEAR, decideOwnFunds, YIELD_ALLOWANCE_BPS_PER_YEAR } from './ownFunds'
import { K_DIALECT, STRICT_DIALECT, useProxyDialect } from './proxyDialect'
import { Screener } from './screener'
import { CallTxSearch, createSendersAccounting, createSendersSources } from './shieldSenders'
import { createFinMarkets, createThornodePrices, FinMarkets, parseFinBook, PoolDepth } from './thornodePrices'
import { emptySwapQueue } from './thornodeSwapQueue'

// What the node's own-funds reading makes of real transactions of 9.11.2026 on mainnet (testing/mainnetShapes.ts), with the policy that
// ships (own-funds-contract-policy.json: every contract capped but the Ghost vaults, whose code no contract of these shapes runs unless a test gives it) and THORNode's pool depths of that evening:
//
// - A loan from Rujira's credit accounts against the account's own collateral is the account's own money by the capped rule: the same
//   contract (the account's own credit account) took the collateral and paid the loan, and the loan is worth less than the collateral.
//   So is the collateral that comes back after a repay. What the credit account pays beyond what the account put in (someone else's
//   coins sent to that contract) is not.
// - A THORChain swap's output is own up to the market value of its own input. ETH.AAVE held 20,477 RUNE that evening, under the
//   100,000 RUNE a pool then needed to be a reference price: the AAVE of a swap paid with the account's own RUNE was unpriced, so
//   not own, and returned with the node's screened leaf. Since 2026-11-10 there is no depth floor (MIN_POOL_RUNE_DEPTH is one
//   unit, owner's decision): the same reading prices it at the pool's own depths, and it is own.
// - A reading that ends before the call (the node reads two blocks behind the tip) knows nothing the call brought: asked then, the
//   coin has no own value and no shieldable amount (the refusals `not_own_funds` and `sources_flagged` of 21:50 and 21:54 UTC).

const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }
const screener: Screener = {
  async screen() { return { degraded: false } },
  async verdicts(targets) { return new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])) },
  async sameKeyFlags() { return new Set<string>() },
  async flags() { return { flags: [], unscreenable: false, unavailable: false } },
  mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
}

const event = (type: string, pairs: Array<[string, string]>, index = 0): TxEvent =>
  ({ type, attributes: [...pairs, ['msg_index', String(index)] as [string, string]].map(([key, value]) => ({ key, value })) })
const transfer = (from: string, to: string, amount: string): TxEvent => event('transfer', [['recipient', to], ['sender', from], ['amount', amount]])
const relayed = (): TxEvent[] => [
  { type: 'tx', attributes: [{ key: 'acc_seq', value: `${RELAYER}/400` }] },
  event('message', [['action', '/cosmwasm.wasm.v1.MsgExecuteContract'], ['sender', RELAYER], ['module', 'wasm']]),
  event('execute', [['_contract_address', PROXY]]),
]
/** The proxy's events of an account's call (as in BORROW_28605011), then what the call did. */
const callOf = (height: number, hash: string, nonce: number, did: TxEvent[], calls: unknown[]): MainnetTx => ({
  height, index: 3, hash,
  messages: [{ contract: PROXY, msg: { account_call: { account: ACCOUNT, nonce, key: 'full', calls, relayer_fee: null, fee_authorization: null, expiry_height: height + 300, signature: 'x' } } }],
  events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'account_call']]),
    event('wasm-hops_account_call', [['_contract_address', PROXY], ['address', ACCOUNT], ['nonce', String(nonce + 1)], ['key', 'full']]),
    event('execute', [['_contract_address', ACCOUNT]]), event('wasm', [['_contract_address', ACCOUNT], ['action', 'execute_plan']]), ...did],
})
/** The Reserve's funding of the account (as in FUND_28605009: `wasm-hops_spend` of kind fund with the owner's consent). */
const fundOf = (height: number, hash: string, denom: string, amount: string): MainnetTx => ({
  height, index: 2, hash, events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'fund']]),
    event('wasm-hops_spend', [['_contract_address', PROXY], ['kind', 'fund'], ['stmt', '1'], ['denom', denom], ['amount', amount], ['recipient', ACCOUNT], ['lane', 'instant'], ['consent', 'owner']]),
    transfer(PROXY, ACCOUNT, `${amount}${denom}`)],
})
/**
 * The account's return of a coin to the Reserve; with `leaf`, the proxy's `wasm-hops_return` event naming the node leaf it went in on (as
 * release B and C write it: `own_funds`, `leaf`, `pending`).
 */
const returnOf = (height: number, hash: string, amount: string, leaf?: 'own' | 'screened' | 'none'): MainnetTx => ({
  height, index: 5, hash, events: [...relayed(), event('wasm', [['_contract_address', PROXY], ['action', 'return']]),
    ...(leaf ? [event('wasm-hops_return', [['_contract_address', PROXY], ['account', ACCOUNT], ['own_funds', String(leaf === 'own')], ['leaf', leaf],
      ['pending', String(leaf === 'none')]])] : []),
    transfer(ACCOUNT, PROXY, amount)],
})
/** The account's creation alone, for a history that starts with another funding than FUND_28605009. */
const CREATED: MainnetTx = { height: 28605009, index: 9, hash: 'C0'.repeat(32), events: [...relayed(), event('instantiate', [['_contract_address', ACCOUNT], ['code_id', '202']])] }

const bytesOf = (tx: MainnetTx): Uint8Array => TxRaw.encode(TxRaw.fromPartial({ bodyBytes: TxBody.encode(TxBody.fromPartial({
  messages: (tx.messages ?? []).map(message => ({
    typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
    value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ sender: RELAYER, contract: message.contract, msg: toUtf8(JSON.stringify(message.msg)), funds: [] })).finish(),
  })),
})).finish() })).finish()

/** FIN with no pair on the chain (its list read in full, empty). */
const NO_FIN_PAIRS: FinMarkets = { pairs: async () => [], book: async () => ({ bids: [], asks: [] }) }
const reading = (params: {
  txs: MainnetTx[]; tip: number; balances: Record<string, bigint>; blocks?: Record<number, TxEvent[]>; pools?: PoolDepth[]; knowsVerifier?: boolean
  /** THORNode's pool depths per height (a price that moves between two actions); `pools` at every height otherwise. */
  poolsAt?: (height: number) => PoolDepth[]
  /** The stored code's checksum per contract address (a contract only here was created by no one Rujira knows, and has no admin). */
  codes?: Record<string, string>
  /** FU-REVIEW4 H1: what the chain records of each contract (creator, admin, code history): the self-only list binds Rujira's deployment. */
  contracts?: Record<string, FakeContract>
  /**
   * K-N5: FIN's markets, for tokens with no THORChain pool. FINAL-REVIEW2-FIX node: every node reads FIN's (createFinMarkets); none given,
   * FIN lists no pair here, read in full, so a token no pool names has no market (the same-action rule's receipts, P2).
   */
  fin?: FinMarkets
  /** REVIEW2-node L1: THORNode's record of the account's TCY stake at the reading (TCYStaker). */
  tcyStake?: bigint
  /** Owner's decision of 2026-12-06: where the index holds the rebonds and operator rotations (fundingSources.ts `bondIndexFrom`). */
  bondIndexFrom?: number
  /** Re-review F1: the own-funds index (ledgerStore.ts), and the chain's first block (a pruned node keeps an older checkpoint as it is). */
  checkpoints?: CheckpointStore
  earliest?: number
}) => {
  const fake: FakeTx[] = params.txs.map(tx => ({ height: tx.height, index: tx.index, hash: tx.hash, events: tx.events }))
  const { chain } = fakeTracingChain({
    txs: fake, balances: { [ACCOUNT]: params.balances }, proxy: PROXY, subwallet: ACCOUNT, height: params.tip, ...(params.blocks ? { blocks: params.blocks } : {}),
    createdAt: { [ACCOUNT]: 28605009, [CREDIT_ACCOUNT]: 28605011 }, ...(params.codes ? { codes: params.codes } : {}),
    ...(params.contracts ? { contracts: params.contracts } : {}),
    ...(params.tcyStake !== undefined ? { tcyStakes: { [ACCOUNT]: params.tcyStake } } : {}),
    ...(params.earliest !== undefined ? { earliest: params.earliest } : {}),
  })
  // The account's own calls with their bytes, as the tracing RPC's tx_search serves them (the swap rule reads the calls' bodies).
  const callTxs: CallTxSearch = async (query, page, perPage) => {
    const parsed = /^execute\._contract_address='([^']+)' AND tx\.height>(\d+) AND tx\.height<=(\d+)$/.exec(query)
    assert.ok(parsed, query)
    const found = params.txs.filter(tx => tx.height > Number(parsed[2]) && tx.height <= Number(parsed[3]) &&
      tx.events.some(item => item.type === 'execute' && item.attributes.some(attribute => attribute.key === '_contract_address' && attribute.value === parsed[1])))
    return { totalCount: found.length, txs: found.slice((page - 1) * perPage, page * perPage).map(tx => ({ height: tx.height, hash: tx.hash, code: 0, bytes: bytesOf(tx) })) }
  }
  const metrics = createRelayMetrics()
  const pools = params.pools ?? POOLS_28605842
  const prices = createThornodePrices({ pools: { height: async () => params.tip, pools: async (height: number) => (params.poolsAt ? params.poolsAt(height) : pools) },
    fin: params.fin ?? NO_FIN_PAIRS })
  const sources = createSendersSources({ rpc: 'https://rpc.example', proxyContract: PROXY, chainId: 'thorchain-1', metrics, chain, callTxs, swapQueue: emptySwapQueue,
    ...(params.bondIndexFrom !== undefined ? { bondIndexFrom: params.bondIndexFrom } : {}), ...(params.checkpoints ? { checkpoints: params.checkpoints } : {}) })
  const accounting = createSendersAccounting({
    screener, sources, proxyContract: PROXY, dust: NO_DUST, metrics,
    ...(params.knowsVerifier === false ? {} : { inertContracts: async () => new Set([VERIFIER]) }),
    ownFunds: { prices, balancesAt: async () => new Map(Object.entries(params.balances)) },
  })
  return { accounting, sources, counters: () => metrics.flush().counters }
}

const withStrict = async (run: () => Promise<void>) => {
  useProxyDialect(STRICT_DIALECT)
  try { await run() } finally { useProxyDialect(K_DIALECT) }
}
const ownOf = (result: Awaited<ReturnType<ReturnType<typeof reading>['accounting']['account']>>) => Object.fromEntries(result.ownFunds!.own)
const shieldableOf = (result: Awaited<ReturnType<ReturnType<typeof reading>['accounting']['account']>>) =>
  Object.fromEntries([...result.coins].map(([denom, coin]) => [denom, coin.shieldable]))
/** `amount` of one coin worth in base units of another at the pools' depths (rounded down). */
const worth = (amount: bigint, from: PoolDepth, to: PoolDepth): bigint => (amount * from.balanceRune * to.balanceAsset) / (from.balanceAsset * to.balanceRune)
const [BTC_POOL, USDC_POOL, AAVE_POOL] = POOLS_28605842

/** Every amount of the loan in BORROW_28605011 (17315492 USDC) replaced: the same call paying another amount. */
const borrowPaying = (amount: string): MainnetTx => ({
  ...BORROW_28605011,
  events: BORROW_28605011.events.map(item => ({ type: item.type, attributes: item.attributes.map(({ key, value }) => ({ key, value: String(value).split('17315492').join(amount) })) })),
})

test('mainnet 28605011: a loan from Rujira\'s credit accounts against the account\'s own collateral is its own money (the credit account took the collateral and paid the loan)', async () => withStrict(async () => {
  const { accounting, sources } = reading({ txs: [FUND_28605009, BORROW_28605011], tip: 28605013, balances: { [USDC]: 17_315_492n } })
  // How the reading sees the call: the collateral is paid into a contract that ran in the message, and that contract pays in the account's own call.
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const transfers = flow.events.filter((item): item is FlowTransfer => item.kind === 'transfer')
  assert.deepEqual(transfers.map(item => [item.at.height, item.coins.map(coin => `${coin.amount}${coin.denom}`).join(), item.debit ?? null, item.credit ?? null]), [
    [28605009, '740btc-btc', null, { kind: 'reserve', funding: true }],
    [28605011, '738btc-btc', { kind: 'contract', product: CREDIT_ACCOUNT }, null],
    [28605011, `17315492${USDC}`, null, { kind: 'external', sources: [{ address: CREDIT_ACCOUNT, chain: 'THOR' }], via: [], product: CREDIT_ACCOUNT, paidIn: true, ownCall: true }],
    [28605011, '2btc-btc', { kind: 'public' }, null],
  ])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(result.height, 28605011)
  assert.deepEqual(ownOf(result), { [USDC]: 17_315_492n })
  assert.deepEqual(shieldableOf(result), { [USDC]: 17_315_492n })
  assert.deepEqual([...result.ownFunds!.foreign], [])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: USDC, amount: 17_315_492n }]), { granted: true })
  // The loan is worth less than the collateral: 738 sats were about 0.557 USDC that evening.
  assert.ok(worth(738n, BTC_POOL, USDC_POOL) > 17_315_492n)
}))

test('mainnet 28605011, as asked on 9.11. one block after the call: the reading ends two blocks behind the tip and knows no USDC (not_own_funds, then sources_flagged)', async () => withStrict(async () => {
  const { accounting } = reading({ txs: [FUND_28605009, BORROW_28605011], tip: 28605012, balances: { 'btc-btc': 740n } })
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(result.height, 28605010)
  assert.deepEqual(ownOf(result), { 'btc-btc': 740n })
  // /attest/return: no own value in the coin. /attest/screened-return: no shieldable amount of it (the endpoint names that sources_flagged).
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: USDC, amount: 17_315_492n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: USDC, amount: 0n }] })
  assert.equal(result.coins.get(USDC), undefined)
}))

test('mainnet 28605011 with a larger payout: what a credit account pays beyond the value of the account\'s own collateral is not own (someone else\'s coins sent to that contract)', async () => withStrict(async () => {
  // The same call paying 10 USDC against 738 sats of collateral.
  const { accounting } = reading({ txs: [FUND_28605009, borrowPaying('1000000000')], tip: 28605013, balances: { [USDC]: 1_000_000_000n } })
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const collateral = worth(738n, BTC_POOL, USDC_POOL)
  const own = result.ownFunds!.own.get(USDC) ?? 0n
  // The collateral's market value, and at most the 5 % tolerance on top.
  assert.ok(own >= collateral && own <= (collateral * 105n) / 100n, `${own} of ${collateral}`)
  assert.equal(result.ownFunds!.foreign.get('third_party'), 1)
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: USDC, amount: 1_000_000_000n }]), { granted: false, kind: 'own_funds_insufficient', own: [{ denom: USDC, amount: own }] })
  // Screened as a product's payout, all of it may return with the screened leaf.
  assert.deepEqual(shieldableOf(result), { [USDC]: 1_000_000_000n })
}))

/**
 * The loan repaid and the collateral taken back, in the shape of Rujira's own repay transactions (9BEECF7A… at 28606099: the credit
 * account pays the registry, the registry the vault, the vault returns what was too much, then the credit account sends the collateral
 * to its owner): the loan returned to the Reserve, 17.5M USDC funded again, 17.4M sent to the credit account and repaid, `collateral`
 * btc-btc paid back to the account, and 43000 USDC of fee.
 */
const repaid = (collateral: string): MainnetTx[] => [
  FUND_28605009, BORROW_28605011,
  returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`),
  fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'),
  callOf(28605402, 'A1'.repeat(32), 1, [
    transfer(ACCOUNT, CREDIT_ACCOUNT, `17400000${USDC}`),
    event('execute', [['_contract_address', CREDIT_REGISTRY]]),
    event('wasm-rujira-ghost-credit/account.msg', [['_contract_address', CREDIT_REGISTRY], ['owner', ACCOUNT], ['address', CREDIT_ACCOUNT]]),
    event('wasm-rujira-ghost-credit/account.msg/repay', [['_contract_address', CREDIT_REGISTRY], ['amount', `17400000${USDC}`]]),
    event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
    transfer(CREDIT_ACCOUNT, CREDIT_REGISTRY, `17400000${USDC}`), transfer(CREDIT_REGISTRY, GHOST_VAULT_USDC, `17400000${USDC}`),
    event('execute', [['_contract_address', GHOST_VAULT_USDC]]),
    event('wasm-rujira-ghost-vault/repay', [['_contract_address', GHOST_VAULT_USDC], ['amount', '17316000'], ['borrower', CREDIT_REGISTRY], ['delegate', CREDIT_ACCOUNT]]),
    transfer(GHOST_VAULT_USDC, CREDIT_ACCOUNT, `84000${USDC}`),
    event('wasm-rujira-ghost-credit/account.msg/send', [['_contract_address', CREDIT_REGISTRY], ['funds', `btc-btc${collateral}`], ['to_address', ACCOUNT]]),
    event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
    transfer(CREDIT_ACCOUNT, ACCOUNT, `${collateral}btc-btc`),
    transfer(ACCOUNT, 'thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt', `43000${USDC}`),
  ], [{ bank_send: { to_address: CREDIT_ACCOUNT, amount: [{ denom: USDC, amount: '17400000' }] } }, { wasm_execute: { contract_addr: CREDIT_REGISTRY, msg: 'e30=', funds: [] } }]),
]

test('the collateral that comes back after a repay is the account\'s own: what it put into its credit account and has not had back, one for one and at the market price', async () => withStrict(async () => {
  const { accounting } = reading({ txs: repaid('738'), tip: 28605404, balances: { 'btc-btc': 738n, [USDC]: 57_000n } })
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': 738n, [USDC]: 57_000n })
  assert.deepEqual([...result.ownFunds!.foreign], [])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'btc-btc', amount: 738n }, { denom: USDC, amount: 57_000n }]), { granted: true })
}))

test('a credit account that pays back more collateral than the account put in (a third party sent coins to that contract) pays only the account\'s own part as own', async () => withStrict(async () => {
  // 5,000 sats more than the 738 the account ever put in come out of its credit account.
  const { accounting } = reading({ txs: repaid('5738'), tip: 28605404, balances: { 'btc-btc': 5_738n, [USDC]: 57_000n } })
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const own = result.ownFunds!.own.get('btc-btc') ?? 0n
  // Its own 738, and at most the 5 % tolerance of the value returned on top: never the stranger's 5,000.
  assert.ok(own >= 738n && own <= 738n + 37n, String(own))
  assert.equal(result.ownFunds!.foreign.get('third_party'), 1)
  assert.equal(decideOwnFunds(result.ownFunds!, [{ denom: 'btc-btc', amount: 5_738n }]).granted, false)
}))

const SWAPPED = { [AAVE]: 450_789n, rune: 99_850_000n }
const swapReading = (pools?: PoolDepth[], knowsVerifier = true) =>
  reading({ txs: [CREATED, SWAP_28605842], blocks: { 28605842: BLOCK_28605842 }, tip: 28605844, balances: SWAPPED, ...(pools ? { pools } : {}), knowsVerifier })

test('mainnet 28605842: the AAVE of a swap paid with the account\'s own RUNE is own at ETH.AAVE\'s own price, a pool of 20,477 RUNE (no depth floor since 2026-11-10; on 9.11. the pool was under the floor of 100,000 RUNE and the AAVE returned with the screened leaf)', async () => withStrict(async () => {
  const { accounting, sources } = swapReading()
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  // THORNode's own record names the account's deposit as the inbound the payout answers.
  const payout = flow.events.find(item => item.kind === 'payout')
  assert.deepEqual(payout && [payout.coins, payout.senders],
    [[{ denom: AAVE, amount: 452_145n }], [{ kind: 'own', inTx: SWAP_28605842.hash, input: [{ denoms: ['rune'], amount: 100_000_000n }] }]])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(result.ownFunds!.swapRunning, false)
  assert.deepEqual(ownOf(result), SWAPPED)
  assert.equal(result.ownFunds!.foreign.get('third_party'), undefined)
  // The return of 9.11. 23:18 UTC (both coins in one return) would be granted as own.
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: AAVE, amount: 450_789n }, { denom: 'rune', amount: 99_850_000n }]), { granted: true })
  assert.deepEqual(shieldableOf(result), SWAPPED)
}))

test('mainnet 28605842 at the same price in a pool ten times as deep: the swap\'s output is own; at twice the reference price only what the input was worth is', async () => withStrict(async () => {
  // The same price, ten times the depth (204,770 RUNE): the depth changes nothing.
  const deep: PoolDepth = { ...AAVE_POOL, balanceAsset: AAVE_POOL.balanceAsset * 10n, balanceRune: AAVE_POOL.balanceRune * 10n }
  const priced = await swapReading([BTC_POOL, USDC_POOL, deep]).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(priced), SWAPPED)
  assert.deepEqual(decideOwnFunds(priced.ownFunds!, [{ denom: AAVE, amount: 450_789n }, { denom: 'rune', amount: 99_850_000n }]), { granted: true })
  // A reference at which the account's RUNE bought half as much AAVE: the other half came from someone else through the pool.
  const dear: PoolDepth = { ...deep, balanceRune: deep.balanceRune * 2n }
  const capped = await swapReading([BTC_POOL, USDC_POOL, dear]).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const own = capped.ownFunds!.own.get(AAVE) ?? 0n
  assert.ok(own > 0n && own < 240_000n, String(own))
  assert.equal(decideOwnFunds(capped.ownFunds!, [{ denom: AAVE, amount: 450_789n }]).granted, false)
}))

test('mainnet 28605842 on a node that does not read the verifier\'s verify beside the call (2b85c09): every secured coin may still be taken by a swap, none is attested; the RUNE is (K-N1)', async () => withStrict(async () => {
  const { accounting, counters } = swapReading(undefined, false)
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([result.ownFunds!.swapRunning, result.ownFunds!.swapDenoms], [true, [AAVE]])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: AAVE, amount: 450_789n }]), { granted: false, kind: 'held_back', own: [{ denom: AAVE, amount: 0n }] })
  // RUNE is no secured coin: no swap queue takes it later, so it is decided on its own value.
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 99_850_000n }]), { granted: true })
  assert.deepEqual(result.coins.get(AAVE)?.reasons, new Map([['swap_in_progress', 450_789n]]))
  assert.equal(counters()['screening.senders.swap.unreadable'], 1)
}))

// ---- The credit-account cases of credit-root-cause.md (S0 to S4), with Rujira's repay shape. Each asserts the leaf class: own. ----------

/** The repay itself (Rujira's shape: the credit account pays the registry, the registry the vault), with nothing sent back yet. */
const repayEvents = (repay: string): TxEvent[] => [
  transfer(ACCOUNT, CREDIT_ACCOUNT, `${repay}${USDC}`),
  event('execute', [['_contract_address', CREDIT_REGISTRY]]),
  event('wasm-rujira-ghost-credit/account.msg', [['_contract_address', CREDIT_REGISTRY], ['owner', ACCOUNT], ['address', CREDIT_ACCOUNT]]),
  event('wasm-rujira-ghost-credit/account.msg/repay', [['_contract_address', CREDIT_REGISTRY], ['amount', `${repay}${USDC}`]]),
  event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
  transfer(CREDIT_ACCOUNT, CREDIT_REGISTRY, `${repay}${USDC}`), transfer(CREDIT_REGISTRY, GHOST_VAULT_USDC, `${repay}${USDC}`),
  event('execute', [['_contract_address', GHOST_VAULT_USDC]]),
]
const repayCalls = (repay: string) => [{ bank_send: { to_address: CREDIT_ACCOUNT, amount: [{ denom: USDC, amount: repay }] } }, { wasm_execute: { contract_addr: CREDIT_REGISTRY, msg: 'e30=', funds: [] } }]
/**
 * Rujira's repay (as in `repaid`) at any height and nonce: `repay` USDC (17.4M: the loan of 17,315,492 and interest), the vault's excess
 * back to the credit account, the collateral (`collateral` units of `denom`) sent back, and `fee` USDC to the fee address.
 */
const repayCall = (height: number, nonce: number, collateral: string, fee = '43000', options: { repay?: string; denom?: string; hash?: string } = {}): MainnetTx => {
  const repay = options.repay ?? '17400000'
  const denom = options.denom ?? 'btc-btc'
  return callOf(height, options.hash ?? 'A1'.repeat(32), nonce, [
    ...repayEvents(repay),
    transfer(GHOST_VAULT_USDC, CREDIT_ACCOUNT, `84000${USDC}`),
    event('wasm-rujira-ghost-credit/account.msg/send', [['_contract_address', CREDIT_REGISTRY], ['funds', `${denom}${collateral}`], ['to_address', ACCOUNT]]),
    event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
    transfer(CREDIT_ACCOUNT, ACCOUNT, `${collateral}${denom}`),
    transfer(ACCOUNT, 'thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt', `${fee}${USDC}`),
  ], repayCalls(repay))
}
/** A part of the loan repaid, nothing sent back. */
const partialRepay = (height: number, hash: string, nonce: number, repay: string): MainnetTx => callOf(height, hash, nonce, repayEvents(repay), repayCalls(repay))
/** The borrow of BORROW_28605011 with the app's payout to another chain in the same call (Borrow.tsx: a `thorchain_deposit` beside the registry's calls). */
const L1_MEMO = '=:BTC.BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const THORCHAIN_MODULE = moduleAccount('thorchain')
const borrowToL1 = (inTx: boolean): MainnetTx => ({
  ...BORROW_28605011,
  messages: [{ contract: PROXY, msg: { account_call: { ...(BORROW_28605011.messages![0].msg as { account_call: Record<string, unknown> }).account_call,
    calls: [...((BORROW_28605011.messages![0].msg as { account_call: { calls: unknown[] } }).account_call.calls), { thorchain_deposit: { denom: USDC, amount: '17315492', memo: L1_MEMO } }] } } }],
  events: inTx ? [...BORROW_28605011.events, transfer(ACCOUNT, THORCHAIN_MODULE, `17315492${USDC}`)] : BORROW_28605011.events,
})
/** The swap queue taking the borrow's USDC in EndBlock of the borrow's block (S4b). */
const TAKEN_IN_END_BLOCK: Record<number, TxEvent[]> = { 28605011: [
  { type: 'coin_spent', attributes: [['spender', ACCOUNT], ['amount', `17315492${USDC}`], ['mode', 'EndBlock']].map(([key, value]) => ({ key, value })) },
  { type: 'transfer', attributes: [['recipient', THORCHAIN_MODULE], ['sender', ACCOUNT], ['amount', `17315492${USDC}`], ['mode', 'EndBlock']].map(([key, value]) => ({ key, value })) },
] }
const ownLeaf = (result: Awaited<ReturnType<ReturnType<typeof reading>['accounting']['account']>>, coins: Array<[string, bigint]>) =>
  decideOwnFunds(result.ownFunds!, coins.map(([denom, amount]) => ({ denom, amount })))

test('S0: borrow, the loan returned, USDC funded, repaid, the collateral back in the same price bucket: btc and the USDC left are own', async () => withStrict(async () => {
  const txs = [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`), fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'), repayCall(28605402, 1, '738')]
  const result = await reading({ txs, tip: 28605404, balances: { 'btc-btc': 738n, [USDC]: 57_000n } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': 738n, [USDC]: 57_000n })
  assert.deepEqual(ownLeaf(result, [['btc-btc', 738n], [USDC, 57_000n]]), { granted: true })
}))

/** THORNode's pools with BTC.BTC at `permille` of its price of 9.11. from block 28,606,000 on (between the borrow and the repay). */
const btcMovedAt = (permille: bigint) => (height: number): PoolDepth[] => height >= 28606000
  ? POOLS_28605842.map(pool => pool.asset === 'BTC.BTC' ? { ...pool, balanceRune: (pool.balanceRune * permille) / 1_000n } : pool)
  : POOLS_28605842

for (const permille of [1_100n, 1_200n, 1_300n, 800n]) {
  test(`CR-2 S2: the collateral at ${Number(permille) / 10} % of its price at the borrow when the loan is repaid (LTV about 31 %): all 738 btc are own`, async () => withStrict(async () => {
    const txs = [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`), fundOf(28607000, 'F1'.repeat(32), USDC, '17500000'), repayCall(28607002, 1, '738')]
    const result = await reading({ txs, tip: 28607404, balances: { 'btc-btc': 738n, [USDC]: 57_000n }, poolsAt: btcMovedAt(permille) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(ownOf(result), { 'btc-btc': 738n, [USDC]: 57_000n })
    assert.deepEqual(ownLeaf(result, [['btc-btc', 738n], [USDC, 57_000n]]), { granted: true })
  }))
}

for (const permille of [1_030n, 1_050n, 1_070n]) {
  test(`CR-2 S3: a loan of about 88 % of the collateral's value, the collateral at ${Number(permille) / 10} % at the repay: all 738 btc are own`, async () => withStrict(async () => {
    const loan = '49000000'
    const txs = [FUND_28605009, borrowPaying(loan), returnOf(28605013, 'D3'.repeat(32), `${loan}${USDC}`), fundOf(28607000, 'F1'.repeat(32), USDC, '49200000'),
      repayCall(28607002, 1, '738', '43000', { repay: '49100000' })]
    const result = await reading({ txs, tip: 28607404, balances: { 'btc-btc': 738n, [USDC]: 57_000n }, poolsAt: btcMovedAt(permille) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(ownOf(result), { 'btc-btc': 738n, [USDC]: 57_000n })
    assert.deepEqual(ownLeaf(result, [['btc-btc', 738n]]), { granted: true })
  }))
}

test('CR-2: two partial repays at a price 20 % up give the collateral back in proportion; all of it is own after the second', async () => withStrict(async () => {
  const txs = [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`), fundOf(28607000, 'F1'.repeat(32), USDC, '17500000'),
    partialRepay(28607002, 'B1'.repeat(32), 1, '8700000'), repayCall(28607010, 2, '738', '43000', { repay: '8700000' })]
  const result = await reading({ txs, tip: 28607404, balances: { 'btc-btc': 738n, [USDC]: 57_000n }, poolsAt: btcMovedAt(1_200n) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': 738n, [USDC]: 57_000n })
  assert.deepEqual(ownLeaf(result, [['btc-btc', 738n]]), { granted: true })
}))

test('CR-2: a swap inside the loan (PositionSwap: the credit account pays back another coin) at stable prices is own up to the collateral\'s value; above it is not', async () => withStrict(async () => {
  const swapped = (worth(738n, BTC_POOL, AAVE_POOL) * 99n) / 100n
  const txs = (amount: bigint) => [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`), fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'),
    repayCall(28605402, 1, amount.toString(), '43000', { denom: AAVE })]
  const result = await reading({ txs: txs(swapped), tip: 28605404, balances: { [AAVE]: swapped, [USDC]: 57_000n } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { [AAVE]: swapped, [USDC]: 57_000n })
  assert.deepEqual(ownLeaf(result, [[AAVE, swapped]]), { granted: true })
  // Twice the collateral's value paid back: only what the collateral was worth (and the 5 % tolerance) is own; the cap holds.
  const more = swapped * 2n
  const capped = await reading({ txs: txs(more), tip: 28605404, balances: { [AAVE]: more, [USDC]: 57_000n } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const own = capped.ownFunds!.own.get(AAVE) ?? 0n
  assert.ok(own < (swapped * 110n) / 100n, `${own} of ${more}`)
  assert.equal(ownLeaf(capped, [[AAVE, more]]).granted, false)
}))

test('CR-2: a stranger\'s bank send to the credit account is no repay: what the credit account pays beyond the account\'s own collateral stays foreign at a moved price too', async () => withStrict(async () => {
  const stranger = 'thor1qqqsyqcyq5rqwzqfpg9scrgwpugpzysn7hzdtn'
  const txs = [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`),
    { height: 28605100, index: 1, hash: 'E1'.repeat(32), events: [event('message', [['action', '/cosmos.bank.v1beta1.MsgSend'], ['sender', stranger], ['module', 'bank']]),
      transfer(stranger, CREDIT_ACCOUNT, `17400000${USDC}`)] },
    fundOf(28607000, 'F1'.repeat(32), USDC, '17500000'), repayCall(28607002, 1, '5738')]
  const result = await reading({ txs, tip: 28607404, balances: { 'btc-btc': 5_738n, [USDC]: 57_000n }, poolsAt: btcMovedAt(1_200n) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const own = result.ownFunds!.own.get('btc-btc') ?? 0n
  assert.ok(own >= 738n && own <= 738n + 37n, String(own))
  assert.equal(ownLeaf(result, [['btc-btc', 5_738n]]).granted, false)
}))

const FEE_ADDRESS = 'thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt'
/** The app's "add collateral" with no new debt (PositionIncrease): one bank send to the credit account in the account's own call. */
const addCollateral = (height: number, hash: string, nonce: number, to: string, amount: string): MainnetTx =>
  callOf(height, hash, nonce, [transfer(ACCOUNT, to, `${amount}btc-btc`)], [{ bank_send: { to_address: to, amount: [{ denom: 'btc-btc', amount }] } }])

test('CR-1 S1: collateral added to the credit account by a bank send alone, then repaid and taken back: all 1,238 btc are own; a bank send to a contract the account never ran is a public payment', async () => withStrict(async () => {
  const txs = [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`), fundOf(28605100, 'F2'.repeat(32), 'btc-btc', '500'),
    addCollateral(28605102, 'A2'.repeat(32), 1, CREDIT_ACCOUNT, '500'), fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'), repayCall(28605402, 2, '1238')]
  const { accounting, sources } = reading({ txs, tip: 28605404, balances: { 'btc-btc': 1_238n, [USDC]: 57_000n } })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const debits = flow.events.filter((item): item is FlowTransfer => item.kind === 'transfer' && item.from === ACCOUNT && item.at.height === 28605102)
  // The credit account did not run in that call; it ran in the account's own borrow before: the funds of that product.
  assert.deepEqual(debits.map(item => item.debit), [{ kind: 'contract', product: CREDIT_ACCOUNT }])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': 1_238n, [USDC]: 57_000n })
  assert.deepEqual(ownLeaf(result, [['btc-btc', 1_238n]]), { granted: true })
  // The repay's fee goes to an address that never ran in the account's calls: a public payment, as before.
  const fee = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.from === ACCOUNT && item.to === FEE_ADDRESS)
  assert.deepEqual(fee?.debit, { kind: 'public' })
  // So is a bank send to it on its own: nothing of it comes back as own.
  const sent = [FUND_28605009, fundOf(28605100, 'F2'.repeat(32), 'btc-btc', '500'), addCollateral(28605102, 'A2'.repeat(32), 0, FEE_ADDRESS, '500')]
  const elsewhere = await reading({ txs: sent, tip: 28605104, balances: { 'btc-btc': 740n } }).sources.fundingSources.sources(ACCOUNT)
  assert.deepEqual(elsewhere.flow.events.filter((item): item is FlowTransfer => item.kind === 'transfer' && item.from === ACCOUNT).map(item => item.debit), [{ kind: 'public' }])
}))

test('K-N2 S4a: a borrow paid out to another chain in the same call (its USDC debited to THORChain in the call), repaid within two days with USDC dust left: no swap runs, btc and USDC are own', async () => withStrict(async () => {
  const txs = [FUND_28605009, borrowToL1(true), fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'), repayCall(28605402, 1, '738')]
  const { accounting, counters } = reading({ txs, tip: 28605404, balances: { 'btc-btc': 738n, [USDC]: 57_000n } })
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([result.ownFunds!.swapRunning, ownOf(result)], [false, { 'btc-btc': 738n, [USDC]: 57_000n }])
  assert.deepEqual(shieldableOf(result), { 'btc-btc': 738n, [USDC]: 57_000n })
  assert.deepEqual(ownLeaf(result, [['btc-btc', 738n]]), { granted: true })
  assert.deepEqual(ownLeaf(result, [[USDC, 57_000n]]), { granted: true })
  assert.equal(counters()['screening.senders.swap.input_taken'], 1)
}))

test('K-N2 S4a0: the same, the repay leaves no USDC: btc is own', async () => withStrict(async () => {
  const txs = [FUND_28605009, borrowToL1(true), fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'), repayCall(28605402, 1, '738', '100000')]
  const result = await reading({ txs, tip: 28605404, balances: { 'btc-btc': 738n } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([result.ownFunds!.swapRunning, ownOf(result)], [false, { 'btc-btc': 738n }])
  assert.deepEqual(ownLeaf(result, [['btc-btc', 738n]]), { granted: true })
}))

test('K-N2 S4b: the borrow\'s USDC taken by THORChain\'s swap queue in EndBlock: no swap runs after the take, btc and USDC are own', async () => withStrict(async () => {
  const txs = [FUND_28605009, borrowToL1(false), fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'), repayCall(28605402, 1, '738')]
  const result = await reading({ txs, blocks: TAKEN_IN_END_BLOCK, tip: 28605404, balances: { 'btc-btc': 738n, [USDC]: 57_000n } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([result.ownFunds!.swapRunning, ownOf(result)], [false, { 'btc-btc': 738n, [USDC]: 57_000n }])
  assert.deepEqual(ownLeaf(result, [['btc-btc', 738n], [USDC, 57_000n]]), { granted: true })
}))

// ---- K-N8: a loan closed in full (`repay_all` + `close`), and the rest of the collateral taken back after a liquidation. ----------------
// The shapes follow Rujira's credit registry (rujira-ghost-credit `execute_account`): every payment out of a credit account is the
// account's own `send` (a sudo of the credit account), the registry only takes a repay or a liquidation's proceeds and pays the vault.

/**
 * The app's full close (PositionRepay.tsx): `debt` × 1000/999 USDC sent to the credit account (the dust covers the interest of the
 * blocks in between), then the registry's `account { msgs: [repay_all, close] }`: the credit account pays the debt to the registry,
 * the registry the vault, and `close` sends all the credit account holds (the collateral and the dust left) back to the account, from
 * the credit account itself; with `viaRegistry`, through the registry instead (a shape Rujira's registry does not use, kept as a guard).
 */
const closeCall = (height: number, nonce: number, debt: bigint, collateral: string, options: { viaRegistry?: boolean; fee?: string } = {}): MainnetTx => {
  const sent = (debt * 1_000n) / 999n
  const back = `${collateral}btc-btc,${sent - debt}${USDC}`
  const payout = options.viaRegistry ? [transfer(CREDIT_ACCOUNT, CREDIT_REGISTRY, back), transfer(CREDIT_REGISTRY, ACCOUNT, back)] : [transfer(CREDIT_ACCOUNT, ACCOUNT, back)]
  return callOf(height, 'C5'.repeat(32), nonce, [
    transfer(ACCOUNT, CREDIT_ACCOUNT, `${sent}${USDC}`),
    event('execute', [['_contract_address', CREDIT_REGISTRY]]),
    event('wasm-rujira-ghost-credit/account.msg', [['_contract_address', CREDIT_REGISTRY], ['owner', ACCOUNT], ['address', CREDIT_ACCOUNT]]),
    event('wasm-rujira-ghost-credit/account.msg/repay', [['_contract_address', CREDIT_REGISTRY], ['amount', `${debt}${USDC}`]]),
    event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
    transfer(CREDIT_ACCOUNT, CREDIT_REGISTRY, `${debt}${USDC}`), transfer(CREDIT_REGISTRY, GHOST_VAULT_USDC, `${debt}${USDC}`),
    event('execute', [['_contract_address', GHOST_VAULT_USDC]]),
    event('wasm-rujira-ghost-credit/account.msg/close', [['_contract_address', CREDIT_REGISTRY], ['address', CREDIT_ACCOUNT]]),
    event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
    ...payout,
    transfer(ACCOUNT, FEE_ADDRESS, `${options.fee ?? '43000'}${USDC}`),
  ], [{ bank_send: { to_address: CREDIT_ACCOUNT, amount: [{ denom: USDC, amount: String(sent) }] } },
    { wasm_execute: { contract_addr: CREDIT_REGISTRY, msg: toBase64(toUtf8(JSON.stringify({ account: { addr: CREDIT_ACCOUNT, msgs: [{ repay_all: {} }, { close: {} }] } }))), funds: [] } }])
}
/** A history with the borrow, its USDC returned, USDC funded, and the loan closed in full (debt 17,380,000: the loan and its interest). */
const closedTxs = (viaRegistry: boolean) => [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`),
  fundOf(28605400, 'F1'.repeat(32), USDC, '17500000'), closeCall(28605402, 1, 17_380_000n, '738', { viaRegistry })]

test('K-N8: a loan closed in full (repay_all + close, the 1000/999 dust back from the credit account): all 738 btc and the USDC left are own', async () => withStrict(async () => {
  // The app sends 17,397,397; the credit account keeps 17,397 of dust that close sends back with the collateral; 43,000 of fee.
  const { accounting, sources } = reading({ txs: closedTxs(false), tip: 28605404, balances: { 'btc-btc': 738n, [USDC]: 77_000n } })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const back = flow.events.filter((item): item is FlowTransfer => item.kind === 'transfer' && item.to === ACCOUNT && item.at.height === 28605402)
  assert.deepEqual(back.map(item => item.credit?.kind === 'external' && [item.credit.product, item.credit.ownCall, item.credit.paidIn]), [[CREDIT_ACCOUNT, true, true]])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': 738n, [USDC]: 77_000n })
  assert.deepEqual(ownLeaf(result, [['btc-btc', 738n], [USDC, 77_000n]]), { granted: true })
  // The same at a price 30 % up between the borrow and the close (CR-2: the repay gives the collateral back unit for unit).
  const moved = await reading({ txs: [...closedTxs(false).slice(0, 3), fundOf(28607000, 'F1'.repeat(32), USDC, '17500000'), closeCall(28607002, 1, 17_380_000n, '738')],
    tip: 28607404, balances: { 'btc-btc': 738n, [USDC]: 77_000n }, poolsAt: btcMovedAt(1_300n) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(moved), { 'btc-btc': 738n, [USDC]: 77_000n })
  assert.deepEqual(ownLeaf(moved, [['btc-btc', 738n], [USDC, 77_000n]]), { granted: true })
}))

test('K-N8 guard: a close paid through the registry (a contract the account put nothing into) would not be own: the collateral is foreign', async () => withStrict(async () => {
  const result = await reading({ txs: closedTxs(true), tip: 28605404, balances: { 'btc-btc': 738n, [USDC]: 77_000n } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(result.ownFunds!.own.get('btc-btc') ?? 0n, 0n)
  assert.equal(ownLeaf(result, [['btc-btc', 738n]]).granted, false)
}))

const LIQUIDATOR = 'thor1t3w9chzut3w9chzut3w9chzut3w9chzueshsqd'
const FIN_BTC_USDC = 'thor10fa857n60fa857n60fa857n60fa857n60fa857n60fa857n60faqwlk4g7'
/**
 * A third party's liquidation (no call of the account's; Rujira's `liquidate`): the credit account sells `sold` btc on FIN, sends the
 * proceeds to the registry, the registry repays the vault and pays the protocol's and the liquidator's fees; the rest of the collateral
 * stays in the credit account. The events name the account as the owner.
 */
const liquidation = (height: number, sold: string, debt: bigint): MainnetTx => ({
  height, index: 1, hash: 'E7'.repeat(32), events: [
    event('message', [['action', '/cosmwasm.wasm.v1.MsgExecuteContract'], ['sender', LIQUIDATOR], ['module', 'wasm']]),
    event('execute', [['_contract_address', CREDIT_REGISTRY]]),
    event('wasm-rujira-ghost-credit/liquidate', [['_contract_address', CREDIT_REGISTRY], ['owner', ACCOUNT], ['address', CREDIT_ACCOUNT]]),
    event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
    transfer(CREDIT_ACCOUNT, FIN_BTC_USDC, `${sold}btc-btc`), event('execute', [['_contract_address', FIN_BTC_USDC]]),
    transfer(FIN_BTC_USDC, CREDIT_ACCOUNT, `${debt + 200_000n}${USDC}`),
    event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
    transfer(CREDIT_ACCOUNT, CREDIT_REGISTRY, `${debt + 200_000n}${USDC}`), transfer(CREDIT_REGISTRY, GHOST_VAULT_USDC, `${debt}${USDC}`),
    transfer(CREDIT_REGISTRY, FEE_ADDRESS, `100000${USDC}`), transfer(CREDIT_REGISTRY, LIQUIDATOR, `100000${USDC}`),
  ],
})
/** The account's call that takes coins back from the credit account (`account { msgs: [send] }`): the credit account's own send. */
const withdrawCollateral = (height: number, nonce: number, amount: string): MainnetTx => callOf(height, 'C6'.repeat(32), nonce, [
  event('execute', [['_contract_address', CREDIT_REGISTRY]]),
  event('wasm-rujira-ghost-credit/account.msg', [['_contract_address', CREDIT_REGISTRY], ['owner', ACCOUNT], ['address', CREDIT_ACCOUNT]]),
  event('wasm-rujira-ghost-credit/account.msg/send', [['_contract_address', CREDIT_REGISTRY], ['funds', `${amount}btc-btc`], ['to_address', ACCOUNT]]),
  event('sudo', [['_contract_address', CREDIT_ACCOUNT]]),
  transfer(CREDIT_ACCOUNT, ACCOUNT, `${amount}btc-btc`),
], [{ wasm_execute: { contract_addr: CREDIT_REGISTRY, msg: toBase64(toUtf8(JSON.stringify({ account: { addr: CREDIT_ACCOUNT, msgs: [{ send: { to_address: ACCOUNT, funds: [{ denom: 'btc-btc', amount }] } }] } }))), funds: [] } }])

test('K-N8: after a third party liquidated the loan (the price at 40 %), the rest of the collateral taken back is own; more than the account put in is not', async () => withStrict(async () => {
  const txs = (amount: string) => [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`),
    liquidation(28607000, '600', 17_380_000n), withdrawCollateral(28607100, 1, amount)]
  const { accounting, sources } = reading({ txs: txs('138'), tip: 28607104, balances: { 'btc-btc': 138n }, poolsAt: btcMovedAt(400n) })
  // The liquidation moved nothing of the account's: no transfer of it is in the account's flow.
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  assert.equal(flow.events.filter(item => item.at.height === 28607000).length, 0)
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': 138n })
  assert.deepEqual(ownLeaf(result, [['btc-btc', 138n]]), { granted: true })
  // The credit account paying more btc than the account's collateral (a stranger's coins in it): no more than 738 is own.
  const more = await reading({ txs: txs('1738'), tip: 28607104, balances: { 'btc-btc': 1_738n }, poolsAt: btcMovedAt(400n) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.ok((more.ownFunds!.own.get('btc-btc') ?? 0n) <= 738n, String(more.ownFunds!.own.get('btc-btc')))
  assert.equal(ownLeaf(more, [['btc-btc', 1_738n]]).granted, false)
}))

// ---- K-N6: Ghost lend (decision 3 of 18.11.: Rujira's Ghost vaults self-only by code checksum). ---------------------------------------
// The shapes follow rujira-ghost-vault: a deposit mints receipts to the depositor through THORNode's `denom` module (its `mint` event names
// the vault, as the vault's fee shares in BORROW_28605011 do), a withdraw burns them and the vault sends the underlying with the interest.

const GHOST_VAULT_CODE = '677122e94bcb68ecdfae19b54ffaab7fef5611191f7d748b524afeba365aeb51'
const RECEIPT = `x/ghost-vault/${USDC}`
const DENOM_MODULE = moduleAccount('denom')
const STRANGER = 'thor1t3w9chzut3w9chzut3w9chzut3w9chzueshsqd'
const execute = (contract: string, msg: unknown, funds: Array<{ denom: string; amount: string }>) =>
  ({ wasm_execute: { contract_addr: contract, msg: toBase64(toUtf8(JSON.stringify(msg))), funds } })
/** The account's lend deposit of `amount` USDC; the vault mints `shares` receipts (`minter`: who the mint event names). */
const lendDeposit = (height: number, hash: string, nonce: number, amount: string, shares: string, extra: TxEvent[] = [], minter = GHOST_VAULT_USDC): MainnetTx =>
  callOf(height, hash, nonce, [
    transfer(ACCOUNT, GHOST_VAULT_USDC, `${amount}${USDC}`),
    event('execute', [['_contract_address', GHOST_VAULT_USDC]]),
    event('wasm-rujira-ghost-vault/deposit', [['_contract_address', GHOST_VAULT_USDC], ['owner', ACCOUNT], ['amount', amount], ['shares', shares]]),
    transfer(DENOM_MODULE, ACCOUNT, `${shares}${RECEIPT}`),
    event('mint', [['amount', `${shares}${RECEIPT}`], ['mint_to_address', minter]]),
    ...extra,
  ], [execute(GHOST_VAULT_USDC, { deposit: {} }, [{ denom: USDC, amount }])])
/** The account's withdraw of `shares` receipts: the vault burns them and pays `paid` USDC (the principal and the interest). */
const lendWithdraw = (height: number, hash: string, nonce: number, shares: string, paid: string): MainnetTx =>
  callOf(height, hash, nonce, [
    transfer(ACCOUNT, GHOST_VAULT_USDC, `${shares}${RECEIPT}`),
    event('execute', [['_contract_address', GHOST_VAULT_USDC]]),
    transfer(GHOST_VAULT_USDC, DENOM_MODULE, `${shares}${RECEIPT}`),
    event('burn', [['amount', `${shares}${RECEIPT}`], ['burn_from_address', GHOST_VAULT_USDC]]),
    event('wasm-rujira-ghost-vault/withdraw', [['_contract_address', GHOST_VAULT_USDC], ['owner', ACCOUNT], ['amount', paid], ['shares', shares]]),
    transfer(GHOST_VAULT_USDC, ACCOUNT, `${paid}${USDC}`),
  ], [execute(GHOST_VAULT_USDC, { withdraw: {} }, [{ denom: RECEIPT, amount: shares }])])
const lent = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, '10000000'), lendDeposit(28605102, 'B1'.repeat(32), 0, '10000000', '9800000')]
/** FU-REVIEW4 H1: Rujira's DAO and deployer (the K launch kit's chain snapshot of 26.9.2026: the deployer created 22 of the 27 vaults, the DAO 5; the DAO administers all). */
const GHOST_DAO = 'thor1hmfsqvr4cyh02z6le3wej0v4y7l605zlxjw022'
const GHOST_DEPLOYER = 'thor1e0lmk5juawc46jwjwd0xfz587njej7ay5fh6cd'
/** The USDC vault as the chain records it: the deployer's, administered by the DAO, on the Ghost code since 26,050,280 (code 167 before it). */
const GHOST_VAULT_RECORD: FakeContract = { creator: GHOST_DEPLOYER, admin: GHOST_DAO,
  codes: [{ checksum: 'a7'.repeat(32), height: 22_610_479 }, { checksum: 'a8'.repeat(32), height: 26_048_699 }, { checksum: GHOST_VAULT_CODE, height: 26_050_280 }] }
const GHOST_CONTRACTS = { [GHOST_VAULT_USDC]: GHOST_VAULT_RECORD }

test('K-N6: Ghost lend: a deposit, interest of 8 % (beyond the 5 % tolerance), the withdraw: the receipts and then all the USDC are own', async () => withStrict(async () => {
  const { accounting, sources } = reading({ txs: lent, tip: 28605104, balances: { [RECEIPT]: 9_800_000n }, contracts: GHOST_CONTRACTS })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const receipt = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.to === ACCOUNT && item.coins[0].denom === RECEIPT)
  // FINAL-REVIEW2-FIX node: and bound to the vault's mint (`minted`), not a coin the vault held and paid out.
  assert.deepEqual(receipt?.credit?.kind === 'external' && [receipt.credit.product, receipt.credit.selfOnly, receipt.credit.ownCall, receipt.credit.minted],
    [GHOST_VAULT_USDC, true, true, true])
  const holding = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(holding), { [RECEIPT]: 9_800_000n })
  assert.deepEqual(ownLeaf(holding, [[RECEIPT, 9_800_000n]]), { granted: true })
  const txs = [...lent, lendWithdraw(28700000, 'B2'.repeat(32), 1, '9800000', '10800000')]
  const result = await reading({ txs, tip: 28700004, balances: { [USDC]: 10_800_000n }, contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { [USDC]: 10_800_000n })
  assert.deepEqual(ownLeaf(result, [[USDC, 10_800_000n]]), { granted: true })
}))

/** BL-N02: the yield allowance `units` held own for `blocks` accrue (YIELD_ALLOWANCE_BPS_PER_YEAR, rounded down). */
const allowanceOf = (units: bigint, blocks: number): bigint => (units * YIELD_ALLOWANCE_BPS_PER_YEAR * BigInt(blocks)) / (BLOCKS_PER_YEAR * 10_000n)

test('K-N6: the same vault with a code the list does not name (capped): the receipts minted in the deposit call are own (a coin no market prices, FINISH-FIX P2), and the withdraw that sends them back brings only the principal, the tolerance of the USDC and the yield allowance of the days it was lent back own (FINAL-REVIEW1-FIX node)', async () => withStrict(async () => {
  // P2 on the mainnet shape: the receipts of the account's own deposit call are its own. OWNFUNDS-MADE-UNITS round 2 (R1, docs/ownfunds-made-
  // units.md 1.9): a vault the self-only list does not name made them, so the Reserve does not take them as own: they take R (the listed
  // vault's receipts above do not wait).
  const deposited = await reading({ txs: lent, tip: 28605104, balances: { [RECEIPT]: 9_800_000n }, codes: { [GHOST_VAULT_USDC]: 'ab'.repeat(32) } })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(deposited), { [RECEIPT]: 9_800_000n })
  assert.deepEqual(ownLeaf(deposited, [[RECEIPT, 9_800_000n]]), { granted: false, kind: 'not_own_funds', own: [{ denom: RECEIPT, amount: 0n }] })
  // The receipts came from the rule: redeemed into USDC, the cap decides (what the vault holds of the account's own and the allowance).
  const txs = [...lent, lendWithdraw(28700000, 'B2'.repeat(32), 1, '9800000', '10800000')]
  const result = await reading({ txs, tip: 28700004, balances: { [USDC]: 10_800_000n }, codes: { [GHOST_VAULT_USDC]: 'ab'.repeat(32) } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const own = result.ownFunds!.own.get(USDC) ?? 0n
  // BL-N02: 10 USDC lent for 94,898 blocks (about 6.6 days) accrue 0.045 USDC at 25 % a year, beyond the 5 % tolerance.
  const allowance = allowanceOf(10_000_000n, 28700000 - 28605102)
  assert.ok(own >= 10_000_000n + allowance && own <= 10_500_000n + allowance, String(own))
  assert.equal(ownLeaf(result, [[USDC, 10_800_000n]]).granted, false)
}))

test('K-N6: receipts a stranger sent are foreign: the own receipts are spent first and stay own, the stranger\'s are not; a withdraw with both is own in proportion', async () => withStrict(async () => {
  const sent: MainnetTx = { height: 28605200, index: 1, hash: 'E2'.repeat(32), events: [
    event('message', [['action', '/cosmos.bank.v1beta1.MsgSend'], ['sender', STRANGER], ['module', 'bank']]), transfer(STRANGER, ACCOUNT, `9800000${RECEIPT}`)] }
  // Holding both: only the own 9.8M receipts are own.
  const holding = await reading({ txs: [...lent, sent], tip: 28605204, balances: { [RECEIPT]: 19_600_000n }, contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(holding), { [RECEIPT]: 9_800_000n })
  assert.equal(ownLeaf(holding, [[RECEIPT, 19_600_000n]]).granted, false)
  // A withdraw of 9.8M takes the own receipts (own value first): its USDC is own, the stranger's receipts left are not.
  const once = await reading({ txs: [...lent, sent, lendWithdraw(28700000, 'B2'.repeat(32), 1, '9800000', '10800000')], tip: 28700004,
    balances: { [USDC]: 10_800_000n, [RECEIPT]: 9_800_000n }, contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(once), { [USDC]: 10_800_000n })
  assert.equal(ownLeaf(once, [[RECEIPT, 9_800_000n]]).granted, false)
  // A withdraw of all 19.6M (half of them own): half of the 21.6M paid is own, no more.
  const both = await reading({ txs: [...lent, sent, lendWithdraw(28700000, 'B2'.repeat(32), 1, '19600000', '21600000')], tip: 28700004,
    balances: { [USDC]: 21_600_000n }, contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(both), { [USDC]: 10_800_000n })
  assert.equal(ownLeaf(both, [[USDC, 21_600_000n]]).granted, false)
}))

test('K-N6: a token minted in the same message by another contract, or a mint the vault\'s event does not match, is not bound to the vault: foreign', async () => withStrict(async () => {
  const OTHER = 'thor10fa857n60fa857n60fa857n60fa857n60fa857n60fa857n60faqwlk4g7'
  const EVIL = 'x/evil'
  // Another contract runs in the account's call (paid nothing) and mints a token to it; its mint event names that contract.
  const other = [event('execute', [['_contract_address', OTHER]]), transfer(DENOM_MODULE, ACCOUNT, `5000000${EVIL}`), event('mint', [['amount', `5000000${EVIL}`], ['mint_to_address', OTHER]])]
  const minted = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, '10000000'), lendDeposit(28605102, 'B1'.repeat(32), 0, '10000000', '9800000', other)]
  const both = reading({ txs: minted, tip: 28605104, balances: { [RECEIPT]: 9_800_000n, [EVIL]: 5_000_000n }, contracts: { ...GHOST_CONTRACTS, [OTHER]: GHOST_VAULT_RECORD } })
  const result = await both.accounting.account(ACCOUNT, undefined, { ownFunds: true })
  // The other contract was paid nothing (and even with the vault's code it is no contract the account paid): its token is foreign.
  assert.deepEqual(ownOf(result), { [RECEIPT]: 9_800_000n })
  // FINAL-REVIEW2-FIX node: only the vault's receipt is a mint for the deposit (`minted`); the other contract's token is not.
  const credits = (await both.sources.fundingSources.sources(ACCOUNT)).flow.events
    .flatMap(item => (item.kind === 'transfer' && item.to === ACCOUNT && item.credit?.kind === 'external' ? [[item.coins[0].denom, item.credit.minted === true] as const] : []))
  assert.deepEqual(Object.fromEntries(credits), { [RECEIPT]: true, [EVIL]: false })
  // A receipt whose mint event names another contract than the one the account paid: foreign.
  const wrong = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, '10000000'), lendDeposit(28605102, 'B1'.repeat(32), 0, '10000000', '9800000', [], OTHER)]
  const unbound = await reading({ txs: wrong, tip: 28605104, balances: { [RECEIPT]: 9_800_000n }, contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(unbound.ownFunds!.own.get(RECEIPT) ?? 0n, 0n)
}))

test('K-N6 fix round (VERIFY2-node-2 H1): a withdraw with receipts the reading cannot bind to the vault (no mint event, or one naming another contract) still brings the principal back as own, as the capped rule did before K-N6', async () => withStrict(async () => {
  const OTHER = 'thor10fa857n60fa857n60fa857n60fa857n60fa857n60fa857n60faqwlk4g7'
  // The vault's deposit without its mint event: a transaction an older ledger holds without the mint events (LEDGER_FORMAT 1, no
  // `mints` in its scopes) reads the same way. And a mint event naming another contract.
  const noMint = (height: number, hash: string, nonce: number, amount: string, shares: string): MainnetTx => {
    const tx = lendDeposit(height, hash, nonce, amount, shares)
    return { ...tx, events: tx.events.filter(item => item.type !== 'mint') }
  }
  for (const [label, deposit] of [
    ['no mint event', noMint(28605102, 'B1'.repeat(32), 0, '10000000', '9800000')],
    ['a mint naming another contract', lendDeposit(28605102, 'B1'.repeat(32), 0, '10000000', '9800000', [], OTHER)],
  ] as Array<[string, MainnetTx]>) {
    const txs = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, '10000000'), deposit, lendWithdraw(28700000, 'B2'.repeat(32), 1, '9800000', '10800000')]
    const result = await reading({ txs, tip: 28700004, balances: { [USDC]: 10_800_000n }, contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    const own = result.ownFunds!.own.get(USDC) ?? 0n
    // The principal is own (it was 0 own before this fix); the interest beyond the 5 % tolerance waits, as under the capped rule.
    assert.ok(own >= 10_000_000n && own <= 10_500_000n, `${label}: ${own}`)
    assert.deepEqual(ownLeaf(result, [[USDC, 10_000_000n]]), { granted: true }, label)
  }
  // Bound receipts still pay the whole withdraw as own (the proportional rule wins where it gives more).
  const bound = await reading({ txs: [...lent, lendWithdraw(28700000, 'B2'.repeat(32), 1, '9800000', '10800000')], tip: 28700004, balances: { [USDC]: 10_800_000n },
    contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(bound), { [USDC]: 10_800_000n })
}))

// ---- FU-REVIEW4 H1: the Ghost code anywhere else than Rujira's deployment is capped. -------------------------------------------------
// THORNode lets any contract instantiate a stored code (checkInstantiateAuthorization), and the admin of an instance chooses its borrowers
// (SudoMsg SetBorrower) and may migrate it: a vault of the Ghost code under an attacker's admin pays the account any "interest" the attacker's
// borrower pays it from outside. The account lends 1 USDC of its own and withdraws 10,000 USDC.

const NOT_RUJIRA_VAULT = 'thor1g9q5zs2pg9q5zs2pg9q5zs2pg9q5zs2pg9q5zs2pg9q5zs2pg9qs58j300'
const ghostDeposit = (vault: string, height: number, hash: string, nonce: number, amount: string, shares: string): MainnetTx =>
  callOf(height, hash, nonce, [
    transfer(ACCOUNT, vault, `${amount}${USDC}`),
    event('execute', [['_contract_address', vault]]),
    event('wasm-rujira-ghost-vault/deposit', [['_contract_address', vault], ['owner', ACCOUNT], ['amount', amount], ['shares', shares]]),
    transfer(DENOM_MODULE, ACCOUNT, `${shares}x/ghost-vault/x${USDC}`),
    event('mint', [['amount', `${shares}x/ghost-vault/x${USDC}`], ['mint_to_address', vault]]),
  ], [execute(vault, { deposit: {} }, [{ denom: USDC, amount }])])
const ghostWithdraw = (vault: string, height: number, hash: string, nonce: number, shares: string, paid: string): MainnetTx =>
  callOf(height, hash, nonce, [
    transfer(ACCOUNT, vault, `${shares}x/ghost-vault/x${USDC}`),
    event('execute', [['_contract_address', vault]]),
    transfer(vault, DENOM_MODULE, `${shares}x/ghost-vault/x${USDC}`),
    event('burn', [['amount', `${shares}x/ghost-vault/x${USDC}`], ['burn_from_address', vault]]),
    event('wasm-rujira-ghost-vault/withdraw', [['_contract_address', vault], ['owner', ACCOUNT], ['amount', paid], ['shares', shares]]),
    transfer(vault, ACCOUNT, `${paid}${USDC}`),
  ], [execute(vault, { withdraw: {} }, [{ denom: `x/ghost-vault/x${USDC}`, amount: shares }])])
const pumped = (vault: string) => [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, '1000000'), ghostDeposit(vault, 28605102, 'B1'.repeat(32), 0, '1000000', '1000000'),
  ghostWithdraw(vault, 28606000, 'B2'.repeat(32), 1, '1000000', '10000000000')]
/** The capped rule's most for the 1 USDC lent from 28,605,102 to 28,606,000: the principal, the 5 % tolerance and the yield allowance. */
const PUMPED_CAP = 1_000_000n + 50_000n + allowanceOf(1_000_000n, 28606000 - 28605102)

test('FU-REVIEW4 H1: a vault of the Ghost code at an address Rujira did not make (another creator, another admin, no admin) paying 10,000 USDC for 1 USDC lent: capped and refused; Rujira\'s deployment pays the same as own', async () => withStrict(async () => {
  const STRANGER_CONTRACT = 'thor1gfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpqe34k68'
  // What the capped rule gives the same payout of a contract of any other code (judge 1's probe: 1,050,041, refused): the principal, the 5 %
  // tolerance and the yield allowance of the blocks it was lent.
  const otherCode = await reading({ txs: pumped(NOT_RUJIRA_VAULT), tip: 28606004, balances: { [USDC]: 10_000_000_000n }, codes: { [NOT_RUJIRA_VAULT]: 'ab'.repeat(32) } })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const capped = otherCode.ownFunds!.own.get(USDC) ?? 0n
  assert.ok(capped >= 1_050_000n && capped <= PUMPED_CAP, String(capped))
  for (const [what, record] of [
    ['created and administered by a stranger', { creator: STRANGER, admin: STRANGER, codes: [{ checksum: GHOST_VAULT_CODE, height: 28_600_000 }] }],
    ['created by a stranger\'s contract (a DAO DAO core), administered by it', { creator: STRANGER_CONTRACT, admin: STRANGER_CONTRACT, codes: [{ checksum: GHOST_VAULT_CODE, height: 28_600_000 }] }],
    ['created by Rujira\'s deployer under a stranger\'s admin', { creator: GHOST_DEPLOYER, admin: STRANGER, codes: [{ checksum: GHOST_VAULT_CODE, height: 28_600_000 }] }],
    ['created by Rujira\'s deployer with no admin', { creator: GHOST_DEPLOYER, codes: [{ checksum: GHOST_VAULT_CODE, height: 28_600_000 }] }],
    ['the DAO\'s, migrated to the Ghost code after the deposit', { creator: GHOST_DAO, admin: GHOST_DAO,
      codes: [{ checksum: 'ab'.repeat(32), height: 28_600_000 }, { checksum: GHOST_VAULT_CODE, height: 28_605_500 }] }],
    ['the DAO\'s, on another code when it paid and on the Ghost code at the reading', { creator: GHOST_DAO, admin: GHOST_DAO,
      codes: [{ checksum: 'ab'.repeat(32), height: 28_600_000 }, { checksum: GHOST_VAULT_CODE, height: 28_606_002 }] }],
  ] as Array<[string, FakeContract]>) {
    const result = await reading({ txs: pumped(NOT_RUJIRA_VAULT), tip: 28606004, balances: { [USDC]: 10_000_000_000n }, contracts: { [NOT_RUJIRA_VAULT]: record } })
      .accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.equal(result.ownFunds!.own.get(USDC), capped, what)
    const leaf = ownLeaf(result, [[USDC, 10_000_000_000n]])
    assert.deepEqual(leaf.granted === false ? [leaf.granted, leaf.kind] : [leaf.granted], [false, 'own_funds_insufficient'], what)
  }
  // Rujira's own vault (the deployer's, the DAO its admin, the Ghost code since before the deposit) keeps the proportional rule: what it pays
  // is the account's, interest included (its borrowers are the ones the DAO admits).
  const rujira = await reading({ txs: pumped(NOT_RUJIRA_VAULT), tip: 28606004, balances: { [USDC]: 10_000_000_000n }, contracts: { [NOT_RUJIRA_VAULT]: GHOST_VAULT_RECORD } })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(rujira.ownFunds!.own.get(USDC), 10_000_000_000n)
  assert.deepEqual(ownLeaf(rujira, [[USDC, 10_000_000_000n]]), { granted: true })
}))

// ---- CR-2 fix round (VERIFY2-node-1 H1, VERIFY2-node-2 H2): a round trip through a capped contract (a FIN pair, a pool's swap) at a moved
// price is own, as it was before CR-2; a repaid loan keeps its collateral whatever the price did between the repay and the withdraw. ------

const FIN_PAIR = 'thor10fa857n60fa857n60fa857n60fa857n60fa857n60fa857n60faqwlk4g7'
/** The account's market swap on a FIN pair: `pay` of one coin in, `got` of the other back in the same call. */
const finSwap = (height: number, hash: string, nonce: number, payDenom: string, pay: bigint, getDenom: string, got: bigint): MainnetTx =>
  callOf(height, hash, nonce, [
    transfer(ACCOUNT, FIN_PAIR, `${pay}${payDenom}`),
    event('execute', [['_contract_address', FIN_PAIR]]),
    event('wasm-rujira-fin/trade', [['_contract_address', FIN_PAIR]]),
    transfer(FIN_PAIR, ACCOUNT, `${got}${getDenom}`),
  ], [execute(FIN_PAIR, { swap: {} }, [{ denom: payDenom, amount: pay.toString() }])])
const movedBtc = (permille: bigint): PoolDepth => ({ ...BTC_POOL, balanceRune: (BTC_POOL.balanceRune * permille) / 1_000n })
const foreignClasses = (result: Awaited<ReturnType<ReturnType<typeof reading>['accounting']['account']>>) => Object.fromEntries(result.ownFunds!.foreign)

for (const permille of [1_000n, 1_040n, 1_100n, 1_300n, 700n]) {
  test(`CR-2 fix round: USDC to btc and back on a FIN pair with BTC at ${Number(permille) / 10} % at the second leg: all of the USDC is own (class own, no third_party)`, async () => withStrict(async () => {
    const usdc = 100_000_000_000n
    const btc = worth(usdc, USDC_POOL, BTC_POOL)
    const back = worth(btc, movedBtc(permille), USDC_POOL)
    const txs = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, usdc.toString()),
      finSwap(28605102, 'A1'.repeat(32), 0, USDC, usdc, 'btc-btc', btc), finSwap(28607000, 'A2'.repeat(32), 1, 'btc-btc', btc, USDC, back)]
    const result = await reading({ txs, tip: 28607404, balances: { [USDC]: back }, poolsAt: btcMovedAt(permille) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(ownOf(result), { [USDC]: back })
    assert.deepEqual(foreignClasses(result), {})
    assert.deepEqual(ownLeaf(result, [[USDC, back]]), { granted: true })
  }))

  test(`CR-2 fix round: btc to USDC and back on a FIN pair with BTC at ${Number(permille) / 10} % at the second leg: all of the btc is own (class own, no third_party)`, async () => withStrict(async () => {
    const btc = 10_000_000n
    const usdc = worth(btc, BTC_POOL, USDC_POOL)
    const back = worth(usdc, USDC_POOL, movedBtc(permille))
    const txs = [CREATED, fundOf(28605100, 'F1'.repeat(32), 'btc-btc', btc.toString()),
      finSwap(28605102, 'A1'.repeat(32), 0, 'btc-btc', btc, USDC, usdc), finSwap(28607000, 'A2'.repeat(32), 1, USDC, usdc, 'btc-btc', back)]
    const result = await reading({ txs, tip: 28607404, balances: { 'btc-btc': back }, poolsAt: btcMovedAt(permille) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(ownOf(result), { 'btc-btc': back })
    assert.deepEqual(foreignClasses(result), {})
    assert.deepEqual(ownLeaf(result, [['btc-btc', back]]), { granted: true })
  }))
}

test('CR-2 fix round: the round trip\'s cap holds: a second leg that pays more than the coin put in was worth (a stranger\'s value in the pair) is own only up to that worth and the tolerance', async () => withStrict(async () => {
  const usdc = 100_000_000_000n
  const btc = worth(usdc, USDC_POOL, BTC_POOL)
  const fair = worth(btc, movedBtc(1_300n), USDC_POOL)
  const paid = fair * 2n
  const txs = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, usdc.toString()),
    finSwap(28605102, 'A1'.repeat(32), 0, USDC, usdc, 'btc-btc', btc), finSwap(28607000, 'A2'.repeat(32), 1, 'btc-btc', btc, USDC, paid)]
  const result = await reading({ txs, tip: 28607404, balances: { [USDC]: paid }, poolsAt: btcMovedAt(1_300n) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const own = result.ownFunds!.own.get(USDC) ?? 0n
  assert.ok(own >= fair && own <= (fair * 105n) / 100n + 1n, `${own} of ${paid}, fair ${fair}`)
  assert.equal(foreignClasses(result).third_party, 1)
  assert.equal(ownLeaf(result, [[USDC, paid]]).granted, false)
}))

/** BTC.BTC at `first` permille from 28,606,000 on and at `second` from 28,608,000 on (between a repay and a later withdraw). */
const btcPathAt = (first: bigint, second: bigint) => (height: number): PoolDepth[] =>
  height >= 28608000 ? POOLS_28605842.map(pool => (pool.asset === 'BTC.BTC' ? movedBtc(second) : pool))
    : height >= 28606000 ? POOLS_28605842.map(pool => (pool.asset === 'BTC.BTC' ? movedBtc(first) : pool)) : POOLS_28605842
for (const [first, second] of [[800n, 1_200n], [1_200n, 800n], [700n, 1_300n]] as Array<[bigint, bigint]>) {
  test(`CR-2 fix round: a loan repaid with BTC at ${Number(first) / 10} %, the collateral taken back later with BTC at ${Number(second) / 10} %: all 738 btc are own`, async () => withStrict(async () => {
    const txs = [FUND_28605009, BORROW_28605011, returnOf(28605013, 'D3'.repeat(32), `17315492${USDC}`), fundOf(28607000, 'F1'.repeat(32), USDC, '17500000'),
      partialRepay(28607002, 'B1'.repeat(32), 1, '17400000'), withdrawCollateral(28609000, 2, '738')]
    const result = await reading({ txs, tip: 28609404, balances: { 'btc-btc': 738n, [USDC]: 100_000n }, poolsAt: btcPathAt(first, second) })
      .accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.equal(result.ownFunds!.own.get('btc-btc'), 738n)
    assert.deepEqual(ownLeaf(result, [['btc-btc', 738n]]), { granted: true })
  }))
}

test('X1 (VERIFY2 L2) on the mainnet shapes: the node\'s own path (ownFundsFromAccounting.returns, the real replay) finds a return of own money own and one with a stranger\'s coins in it not', async () => withStrict(async () => {
  const stranger = { height: 28605030, index: 1, hash: 'E3'.repeat(32), events: [event('message', [['action', '/cosmos.bank.v1beta1.MsgSend'], ['sender', STRANGER], ['module', 'bank']]),
    transfer(STRANGER, ACCOUNT, '100btc-btc')] }
  // 740 btc own; 200 returned (own); 100 from a stranger; 600 returned (540 own left, so 60 of it the stranger's); 40 left. Both returns
  // went in on no leaf (they wait in the queue).
  const txs = [FUND_28605009, returnOf(28605020, 'D4'.repeat(32), '200btc-btc', 'none'), stranger, returnOf(28605040, 'D5'.repeat(32), '600btc-btc', 'none')]
  const { accounting } = reading({ txs, tip: 28605100, balances: { 'btc-btc': 40n } })
  const returns = await ownFundsFromAccounting(accounting).returns!(ACCOUNT)
  assert.equal(returns.consistent, true)
  assert.deepEqual(returns.debits.map(debit => [debit.height, debit.denom, debit.amount, debit.fromOwn, debit.leaf]),
    [[28605020, 'btc-btc', 200n, 200n, 'none'], [28605040, 'btc-btc', 600n, 540n, 'none']])
  assert.deepEqual(decidePendingReturn(returns, { height: 28605020, denom: 'btc-btc', amount: 200n }, PROXY), { own: true })
  assert.deepEqual(decidePendingReturn(returns, { height: 28605040, denom: 'btc-btc', amount: 600n }, PROXY), { own: false, kind: 'not_own_funds' })
  // An entry the reading does not hold (another block) decides nothing.
  assert.deepEqual(decidePendingReturn(returns, { height: 28605050, denom: 'btc-btc', amount: 40n }, PROXY), { own: false, kind: 'not_seen' })
  // REVIEW1-node: had the 600 gone in at once on an own-funds leaf (one granted before the 200 left, at a nonce a standing order kept), it
  // took 60 of the 200's own value as own: the 200 is not decided own on its own reading. So too where the reading cannot tell the leaf
  // (the admitter then looks for the 600 in the queue).
  for (const leaf of ['own', undefined] as const) {
    const again = [FUND_28605009, returnOf(28605020, 'D4'.repeat(32), '200btc-btc', 'none'), stranger, returnOf(28605040, 'D5'.repeat(32), '600btc-btc', leaf)]
    const read = await ownFundsFromAccounting(reading({ txs: again, tip: 28605100, balances: { 'btc-btc': 40n } }).accounting).returns!(ACCOUNT)
    const verdict = decidePendingReturn(read, { height: 28605020, denom: 'btc-btc', amount: 200n }, PROXY)
    assert.deepEqual(verdict.own === false && verdict.kind === 'later_not_own' ? verdict.later.map(debit => [debit.height, debit.amount, debit.fromOwn, debit.leaf]) : verdict,
      [[28605040, 600n, 540n, leaf]])
  }
}))

// REVIEW-node M3 (localnet C3 g53): the account's own money put into a THORChain position comes back own, in THORNode v3.20.3's own
// events of each transaction: an LP add (`add_liquidity`) and its withdraws (`withdraw` and the native `outbound` that answers it), a
// RUNEPool deposit and withdrawal (`rune_pool_deposit`, `rune_pool_withdraw`: the rune_pool module pays, no outbound), a TCY stake and
// unstake (`tcy_stake`, `tcy_unstake`: the tcy_stake module pays, no outbound and no id). Before the fix every such payout drew only on
// the input of its own request (a zero-amount deposit), so the principal was foreign beyond that dust and waited max(R, D).
const ASGARD = moduleAccount('asgard')
const RUNE_POOL = moduleAccount('rune_pool')
const TCY_STAKE = moduleAccount('tcy_stake')
const RUNE = 100_000_000n
const assetOf = (denom: string) => ({ chain: 'THOR', symbol: denom.toUpperCase(), ticker: denom.toUpperCase(), secured: false })
/** The account's `thorchain_deposit` of `amount` (0: a zero-amount deposit, errata E-91) with `memo`, and what THORNode did in the call. */
const depositCall = (height: number, hash: string, nonce: number, denom: string, amount: bigint, memo: string, did: TxEvent[]): MainnetTx =>
  callOf(height, hash, nonce, [...(amount > 0n ? [transfer(ACCOUNT, memo.startsWith('tcy') ? TCY_STAKE : ASGARD, `${amount}${denom}`)] : []), ...did],
    [{ thorchain_deposit: { denom, asset: assetOf(denom), amount: amount.toString(), memo } }])
/** The inbound's own attributes on THORNode's record of a native deposit (`common.Tx.ToAttributes`). */
const inTxOf = (hash: string, memo: string): Array<[string, string]> =>
  [['id', hash], ['chain', 'THOR'], ['from', ACCOUNT], ['to', ASGARD], ['coin', ''], ['memo', memo]]
const addOf = (pool: string, rune: bigint): TxEvent => event('add_liquidity', [['pool', pool], ['liquidity_provider_units', '5000000000'],
  ['rune_address', ACCOUNT], ['rune_amount', rune.toString()], ['asset_amount', '0'], ['asset_address', '']])
/** An LP withdraw of `pool` paying `rune` to the account (THORNode's native outbound, in the same transaction). */
const withdrawOf = (hash: string, pool: string, bps: number, memo: string, rune: bigint): TxEvent[] => [
  event('withdraw', [['pool', pool], ['liquidity_provider_units', '2500000000'], ['basis_points', String(bps)], ['asymmetry', '0'], ['emit_asset', '0'],
    ['emit_rune', (rune + 2_000_000n).toString()], ...inTxOf(hash, memo)]),
  transfer(ASGARD, ACCOUNT, `${rune}rune`),
  event('outbound', [['in_tx_id', hash], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', ASGARD], ['to', ACCOUNT], ['coin', `${rune} THOR.RUNE`], ['memo', `OUT:${hash}`]]),
]
const funded = (denom: string, amount: bigint) => fundOf(28605010, 'F1'.repeat(32), denom, amount.toString())

test('REVIEW-node M3 (g53, LP): 100 RUNE of the account\'s own in ETH.ETH, back by wd:ETH.ETH:5000 and -:ETH.ETH:10000:THOR.RUNE with 1 % yield: every RUNE is own (leaf granted)', async () => withStrict(async () => {
  const [add, half, rest] = ['A1'.repeat(32), 'A2'.repeat(32), 'A3'.repeat(32)]
  const txs = [CREATED, funded('rune', 200n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, '+:ETH.ETH', [addOf('ETH.ETH', 100n * RUNE)]),
    depositCall(28605030, half, 1, 'rune', 0n, 'wd:ETH.ETH:5000', withdrawOf(half, 'ETH.ETH', 5_000, 'wd:ETH.ETH:5000', 4_983_000_000n)),
    depositCall(28605040, rest, 2, 'rune', 0n, '-:ETH.ETH:10000:THOR.RUNE', withdrawOf(rest, 'ETH.ETH', 10_000, '-:ETH.ETH:10000:THOR.RUNE', 5_117_000_000n))]
  const balance = 200n * RUNE - 100n * RUNE + 4_983_000_000n + 5_117_000_000n
  const { accounting, sources } = reading({ txs, tip: 28605100, balances: { rune: balance } })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  // The reading: the add is the position's, each payout comes out of it.
  const debit = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === add && item.to === ASGARD)
  assert.deepEqual(debit?.debit, { kind: 'thorchain', position: 'lp:ETH.ETH' })
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders),
    [[{ kind: 'own', inTx: half, position: 'lp:ETH.ETH' }], [{ kind: 'own', inTx: rest, position: 'lp:ETH.ETH' }]])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: balance })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: balance }]), { granted: true })
  // The payout g53 was refused (99.99 RUNE back in one withdraw): own as well.
  const once = [CREATED, funded('rune', 200n * RUNE), txs[2],
    depositCall(28605030, rest, 1, 'rune', 0n, '-:ETH.ETH:10000:THOR.RUNE', withdrawOf(rest, 'ETH.ETH', 10_000, '-:ETH.ETH:10000:THOR.RUNE', 9_999_056_104n))]
  const back = 100n * RUNE + 9_999_056_104n
  const g53 = await reading({ txs: once, tip: 28605100, balances: { rune: back } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(decideOwnFunds(g53.ownFunds!, [{ denom: 'rune', amount: 9_999_056_104n }]), { granted: true })
  // A history whose add carries no position (a checkpoint written before the rule, or an add THORNode did not record so): as before,
  // the withdraw counts only its own request's input, nothing here: never own by mistake.
  const unmarked = [CREATED, funded('rune', 200n * RUNE), depositCall(28605020, add, 0, 'rune', 100n * RUNE, '+:ETH.ETH', []), once[3]]
  const before = await reading({ txs: unmarked, tip: 28605100, balances: { rune: back } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(before), { rune: 100n * RUNE })
}))

test('REVIEW-node M3: what a third party put into the account\'s LP position, and a withdraw of another pool, stay foreign: only the own principal and the 5 % tolerance count', async () => withStrict(async () => {
  const [add, out, other] = ['B1'.repeat(32), 'B2'.repeat(32), 'B3'.repeat(32)]
  // 100 RUNE put in; the withdraw pays 200 (a third party's asset side staged for the account's address doubled the position).
  const doubled = [CREATED, funded('rune', 200n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, '+:ETH.ETH', [addOf('ETH.ETH', 100n * RUNE)]),
    depositCall(28605030, out, 1, 'rune', 0n, '-:ETH.ETH:10000', withdrawOf(out, 'ETH.ETH', 10_000, '-:ETH.ETH:10000', 200n * RUNE))]
  const result = await reading({ txs: doubled, tip: 28605100, balances: { rune: 300n * RUNE } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  // BL-N02: and the yield allowance of the 10 blocks the 100 RUNE were in the pool (0.00004756 RUNE), no more.
  assert.deepEqual(ownOf(result), { rune: 100n * RUNE + 105n * RUNE + allowanceOf(100n * RUNE, 10) })
  assert.equal(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 300n * RUNE }]).granted, false)
  // A withdraw of BTC.BTC, where the account put nothing: nothing of the ETH.ETH position.
  const elsewhere = [...doubled.slice(0, 3),
    depositCall(28605030, other, 1, 'rune', 0n, '-:BTC.BTC:10000', withdrawOf(other, 'BTC.BTC', 10_000, '-:BTC.BTC:10000', 100n * RUNE))]
  const foreign = await reading({ txs: elsewhere, tip: 28605100, balances: { rune: 200n * RUNE } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(foreign), { rune: 100n * RUNE })
}))

test('REVIEW-node M3 (g53, RUNEPool and TCY): pool+ and pool-:10000 (an affiliate\'s share of the yield taken), tcy+ and tcy-:10000: the stake comes back own (leaf granted)', async () => withStrict(async () => {
  const [deposit, withdraw] = ['C1'.repeat(32), 'C2'.repeat(32)]
  const runePool = [CREATED, funded('rune', 200n * RUNE),
    depositCall(28605020, deposit, 0, 'rune', 100n * RUNE, 'pool+',
      [event('rune_pool_deposit', [['rune_address', ACCOUNT], ['rune_amount', (100n * RUNE).toString()], ['units', '100'], ['tx_id', deposit]])]),
    depositCall(28605030, withdraw, 1, 'rune', 0n, 'pool-:10000:redacted:30', [
      event('rune_pool_withdraw', [['rune_address', ACCOUNT], ['basis_points', '10000'], ['rune_amount', '10100000000'], ['units', '100'], ['tx_id', withdraw],
        ['affiliate_address', 'thor1hk9ksjxwey8s9jqhxpyd030ffq2laju29sdzfh'], ['affiliate_basis_points', '30'], ['affiliate_amount', '3000000']]),
      transfer(RUNE_POOL, ACCOUNT, '10097000000rune')])]
  const poolBalance = 100n * RUNE + 10_097_000_000n
  const { accounting, sources } = reading({ txs: runePool, tip: 28605100, balances: { rune: poolBalance } })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders), [[{ kind: 'own', inTx: withdraw, position: 'runepool' }]])
  const pooled = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(pooled), { rune: poolBalance })
  assert.deepEqual(decideOwnFunds(pooled.ownFunds!, [{ denom: 'rune', amount: poolBalance }]), { granted: true })

  const [stake, unstake] = ['D1'.repeat(32), 'D2'.repeat(32)]
  const tcy = [CREATED, funded('tcy', 5_000n * RUNE),
    depositCall(28605020, stake, 0, 'tcy', 5_000n * RUNE, 'tcy+', [event('tcy_stake', [['address', ACCOUNT], ['amount', (5_000n * RUNE).toString()]])]),
    depositCall(28605030, unstake, 1, 'tcy', 0n, 'tcy-:10000',
      [event('tcy_unstake', [['address', ACCOUNT], ['amount', (5_000n * RUNE).toString()]]), transfer(TCY_STAKE, ACCOUNT, `${5_000n * RUNE}tcy`)])]
  const staked = reading({ txs: tcy, tip: 28605100, balances: { tcy: 5_000n * RUNE } })
  const tcyFlow = (await staked.sources.fundingSources.sources(ACCOUNT)).flow
  assert.deepEqual(tcyFlow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders), [[{ kind: 'own', inTx: unstake, position: 'tcy' }]])
  const unstaked = await staked.accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(decideOwnFunds(unstaked.ownFunds!, [{ denom: 'tcy', amount: 5_000n * RUNE }]), { granted: true })
  // Someone else's TCY staked for the account (a claim) and unstaked: the account put none in, so none of it is own.
  const claimed = [CREATED, funded('rune', 1n * RUNE), tcy[3]]
  const notOwn = await reading({ txs: claimed, tip: 28605100, balances: { rune: 1n * RUNE, tcy: 5_000n * RUNE } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(notOwn), { rune: 1n * RUNE })
}))

// ---- Owner's decision of 2026-12-06: a Spending account bonds RUNE to a node as a provider (`BOND:<node>`, its coins to the `bond`
// module) and unbonds it (`UNBOND:<node>:<amount>`, no coins), in THORNode v3.20.3's own events: `bond` of type `bond_paid` (handler_bond.go)
// and of type `bond_returned` with the RUNE from the bond module (helpers.go refundBond; keeper_node_account.go for the cleanup of a node bonded
// with 1 RUNE or less, in the block's own events). Every rebond and operator rotation naming the account (`rebond`, `operator_rotate`: no
// coins, found only by the index's keys) is read where the index holds them (`bondIndexFrom`), and after one at the node nothing that comes
// back from that bond is own. ------
const BOND = moduleAccount('bond')
const NODE = toBech32('thor', new Uint8Array(20).fill(0x31))
const NODE_2 = toBech32('thor', new Uint8Array(20).fill(0x32))
const OPERATOR = toBech32('thor', new Uint8Array(20).fill(0x33))
const BONDER = toBech32('thor', new Uint8Array(20).fill(0x34))
/** THORNode's `bond` event (EventBond.Events: amount, bond_type, node_address, bond_address, then the request's own attributes). */
const bondEvent = (type: 'bond_paid' | 'bond_returned' | 'bond_reward' | 'bond_cost', amount: bigint, node: string, bondAddress: string, request?: { id: string; from: string; memo: string }): TxEvent =>
  event('bond', [['amount', amount.toString()], ['bond_type', type], ['node_address', node], ['bond_address', bondAddress],
    ['id', request?.id ?? ''], ['chain', request ? 'THOR' : ''], ['from', request?.from ?? ''], ['to', request ? BOND : ''],
    ['coin', request && type === 'bond_paid' ? `${amount} THOR.RUNE` : ''], ['memo', request?.memo ?? '']])
/** The account's own BOND of `amount` RUNE to `node` (`paid`: what THORNode recorded; none: a bond THORNode refused). */
const bondCall = (height: number, hash: string, nonce: number, node: string, amount: bigint, paid: bigint | null = amount): MainnetTx =>
  callOf(height, hash, nonce, [transfer(ACCOUNT, BOND, `${amount}rune`),
    ...(paid !== null ? [bondEvent('bond_paid', paid, node, ACCOUNT, { id: hash, from: ACCOUNT, memo: `BOND:${node}` })] : [])],
  [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: amount.toString(), memo: `BOND:${node}` } }])
/** The account's own UNBOND (no coins), THORNode returning `amount` from the bond module; or its LEAVE as the node's operator. */
const unbondCall = (height: number, hash: string, nonce: number, node: string, amount: bigint, memo = `UNBOND:${node}:${amount}`): MainnetTx =>
  callOf(height, hash, nonce, [transfer(BOND, ACCOUNT, `${amount}rune`), bondEvent('bond_returned', amount, node, ACCOUNT, { id: hash, from: ACCOUNT, memo })],
    [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: '0', memo } }])
/** A transaction of someone else's (no call of the account's): `signer`'s MsgDeposit and what THORNode did. */
const theirs = (height: number, hash: string, signer: string, did: TxEvent[]): MainnetTx => ({
  height, index: 4, hash, events: [{ type: 'tx', attributes: [{ key: 'acc_seq', value: `${signer}/7` }] },
    event('message', [['action', '/types.MsgDeposit'], ['sender', signer], ['module', 'thorchain']]), ...did],
})
/** The operator's UNBOND of the account's bond (`UNBOND:<node>:<amount>:<provider>`): the RUNE back to the account, in the operator's transaction. */
const operatorUnbond = (height: number, hash: string, node: string, amount: bigint): MainnetTx => theirs(height, hash, OPERATOR, [
  transfer(BOND, ACCOUNT, `${amount}rune`), bondEvent('bond_returned', amount, node, ACCOUNT, { id: hash, from: OPERATOR, memo: `UNBOND:${node}:${amount}:${ACCOUNT}` })])
/** THORNode's `rebond` (EventReBond.Events) of `amount` at `node` from `from` to `to`, in `from`'s transaction (no coins move). */
const rebondOf = (height: number, hash: string, node: string, from: string, to: string, amount: bigint): MainnetTx => theirs(height, hash, from, [
  event('rebond', [['amount', amount.toString()], ['node_address', node], ['old_bond_address', from], ['new_bond_address', to], ['id', hash], ['chain', 'THOR'],
    ['from', from], ['to', BOND], ['coin', ''], ['memo', `REBOND:${node}:${to}:${amount}`]])])
/** THORNode's `operator_rotate` (EventOperatorRotate.Events: signer, node_address, operator_address; no request). */
const rotateOf = (height: number, hash: string, node: string, from: string, to: string): MainnetTx => theirs(height, hash, from, [
  event('operator_rotate', [['signer', from], ['node_address', node], ['operator_address', to]])])
/** Every rebond and rotation from the account's creation on (the box's index holds the keys). */
const MARKS_FROM = 28_605_000

test('owner\'s decision of 2026-12-06 (bond): 100 own RUNE bonded to a node and unbonded by the account, the operator, a LEAVE or THORNode\'s cleanup: own (leaf granted)', async () => withStrict(async () => {
  const [bond, unbond] = ['E1'.repeat(32), 'E2'.repeat(32)]
  const base = [CREATED, funded('rune', 200n * RUNE), bondCall(28605020, bond, 0, NODE, 100n * RUNE)]
  const own = [...base, unbondCall(28605030, unbond, 1, NODE, 100n * RUNE)]
  const { accounting, sources } = reading({ txs: own, tip: 28605100, balances: { rune: 200n * RUNE }, bondIndexFrom: MARKS_FROM })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const debit = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === bond && item.to === BOND)
  assert.deepEqual(debit?.debit, { kind: 'thorchain', position: `bond:${NODE}` })
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders), [[{ kind: 'own', position: `bond:${NODE}` }]])
  assert.deepEqual(flow.bondMarks, { from: MARKS_FROM, nodes: new Map() })
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: 200n * RUNE })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 200n * RUNE }]), { granted: true })
  // The node's operator unbonds the account (its transaction, not the account's), or the account leaves as the node's operator: own too.
  for (const back of [operatorUnbond(28605030, 'E3'.repeat(32), NODE, 100n * RUNE), unbondCall(28605030, 'E4'.repeat(32), 1, NODE, 100n * RUNE, `LEAVE:${NODE}`)]) {
    const other = await reading({ txs: [...base, back], tip: 28605100, balances: { rune: 200n * RUNE }, bondIndexFrom: MARKS_FROM }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(ownOf(other), { rune: 200n * RUNE }, back.hash)
  }
  // THORNode's cleanup of a node bonded with 1 RUNE or less, in the block's own events (no request): own. The same return beside a
  // `bond_reward` of the node (the operator's fee), or above 1 RUNE, or a credit of the bond module no `bond` event explains: foreign.
  const small = [CREATED, funded('rune', 200n * RUNE), bondCall(28605020, bond, 0, NODE, RUNE / 2n)]
  const cleanup = (extra: TxEvent[], amount = RUNE / 2n) =>
    ({ 28605030: [transfer(BOND, ACCOUNT, `${amount}rune`), bondEvent('bond_returned', amount, NODE, ACCOUNT), ...extra] })
  const ownAfter = async (blocks: Record<number, TxEvent[]>, amount = RUNE / 2n) => ownOf(await reading({ txs: small, tip: 28605100, blocks,
    balances: { rune: 200n * RUNE - RUNE / 2n + amount }, bondIndexFrom: MARKS_FROM }).accounting.account(ACCOUNT, undefined, { ownFunds: true }))
  assert.deepEqual(await ownAfter(cleanup([])), { rune: 200n * RUNE })
  assert.deepEqual(await ownAfter(cleanup([bondEvent('bond_reward', 7n * RUNE, NODE, '')])), { rune: 200n * RUNE - RUNE / 2n })
  assert.deepEqual(await ownAfter(cleanup([], 2n * RUNE), 2n * RUNE), { rune: 200n * RUNE - RUNE / 2n })
  assert.deepEqual(await ownAfter({ 28605030: [transfer(BOND, ACCOUNT, `${RUNE / 2n}rune`)] }), { rune: 200n * RUNE - RUNE / 2n })
}))

test('owner\'s decision of 2026-12-06 (bond): what stays foreign: no rebond index, a refused bond, a credit of the bond module with no event, another node, more than the bond and its 5 %', async () => withStrict(async () => {
  const [bond, unbond] = ['F1'.repeat(32), 'F2'.repeat(32)]
  const own = [CREATED, funded('rune', 200n * RUNE), bondCall(28605020, bond, 0, NODE, 100n * RUNE), unbondCall(28605030, unbond, 1, NODE, 100n * RUNE)]
  const ownAfter = async (txs: MainnetTx[], balance: bigint, bondIndexFrom: number | 'unset' = MARKS_FROM) =>
    ownOf(await reading({ txs, tip: 28605100, balances: { rune: balance }, ...(bondIndexFrom !== 'unset' ? { bondIndexFrom } : {}) }).accounting.account(ACCOUNT, undefined, { ownFunds: true }))
  // An index that does not hold the rebonds (the setting unset): no bond comes back own (they could have been refilled unseen).
  assert.deepEqual(await ownAfter(own, 200n * RUNE, 'unset'), { rune: 100n * RUNE })
  // ... or one that holds them only from after the bond.
  assert.deepEqual(await ownAfter(own, 200n * RUNE, 28605025), { rune: 100n * RUNE })
  // A bond THORNode refused (no `bond_paid`) or recorded with less (a new node address's 1 RUNE, `bond_cost`): nothing put in.
  const refused = [own[0], own[1], bondCall(28605020, bond, 0, NODE, 100n * RUNE, null), own[3]]
  assert.deepEqual(await ownAfter(refused, 200n * RUNE), { rune: 100n * RUNE })
  const costed = [own[0], own[1], bondCall(28605020, bond, 0, NODE, 100n * RUNE, 99n * RUNE), unbondCall(28605030, unbond, 1, NODE, 99n * RUNE)]
  assert.deepEqual(await ownAfter(costed, 199n * RUNE), { rune: 100n * RUNE })
  // The bond module paying with no `bond_returned` to explain it (in the account's own call), and a return of another node: foreign.
  const silent = [own[0], own[1], own[2], callOf(28605030, unbond, 1, [transfer(BOND, ACCOUNT, `${100n * RUNE}rune`)],
    [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: '0', memo: `UNBOND:${NODE}:${100n * RUNE}` } }])]
  assert.deepEqual(await ownAfter(silent, 200n * RUNE), { rune: 100n * RUNE })
  assert.deepEqual(await ownAfter([own[0], own[1], own[2], unbondCall(28605030, unbond, 1, NODE_2, 100n * RUNE)], 200n * RUNE), { rune: 100n * RUNE })
  // 200 back for 100 bonded: the principal, its 5 % and the allowance of the 10 blocks; the rest waits.
  const doubled = [own[0], own[1], own[2], unbondCall(28605030, unbond, 1, NODE, 200n * RUNE)]
  assert.deepEqual(await ownAfter(doubled, 300n * RUNE), { rune: 100n * RUNE + 105n * RUNE + allowanceOf(100n * RUNE, 10) })
  // Two nodes are two positions: 100 at each, 150 back from the first and 100 from the second.
  const two = [own[0], own[1], bondCall(28605020, bond, 0, NODE, 100n * RUNE), bondCall(28605021, 'F3'.repeat(32), 1, NODE_2, 100n * RUNE),
    unbondCall(28605030, unbond, 2, NODE, 150n * RUNE), unbondCall(28605031, 'F4'.repeat(32), 3, NODE_2, 100n * RUNE)]
  assert.deepEqual(await ownAfter(two, 250n * RUNE), { rune: 205n * RUNE + allowanceOf(100n * RUNE, 10) })
}))

test('owner\'s decision of 2026-12-06 (bond): a rebond or operator rotation that names the account at the node, in or out, before or after its bond, makes every later return from that bond foreign, for good; a slashed bond is never refilled own', async () => withStrict(async () => {
  const [bond, unbond] = ['D5'.repeat(32), 'D6'.repeat(32)]
  const bonded = [CREATED, funded('rune', 200n * RUNE), bondCall(28605020, bond, 0, NODE, 100n * RUNE)]
  const ownAfter = async (txs: MainnetTx[], balance: bigint) => {
    const { accounting, sources } = reading({ txs, tip: 28605100, balances: { rune: balance }, bondIndexFrom: MARKS_FROM })
    const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
    return { own: ownOf(await accounting.account(ACCOUNT, undefined, { ownFunds: true })), marks: Object.fromEntries(flow.bondMarks?.nodes ?? []) }
  }
  // A stranger rebonds 100 into the account's bond (in), and the account unbonds 200: all of it foreign.
  const refilled = [...bonded, rebondOf(28605025, 'D7'.repeat(32), NODE, BONDER, ACCOUNT, 100n * RUNE), unbondCall(28605030, unbond, 1, NODE, 200n * RUNE)]
  assert.deepEqual(await ownAfter(refilled, 300n * RUNE), { own: { rune: 100n * RUNE }, marks: { [NODE]: 28605025 } })
  // The same rebond before the account's first bond there (it was whitelisted): foreign as well.
  const before = [...bonded.slice(0, 2), rebondOf(28605015, 'D7'.repeat(32), NODE, BONDER, ACCOUNT, 100n * RUNE), ...bonded.slice(2), unbondCall(28605030, unbond, 1, NODE, 200n * RUNE)]
  assert.deepEqual((await ownAfter(before, 300n * RUNE)).own, { rune: 100n * RUNE })
  // The account's own rebond out (its call, no coins), then a stranger's rebond in, then a new bond and the unbond: foreign for good.
  const out = [...bonded, callOf(28605022, 'D8'.repeat(32), 1, [rebondOf(0, 'D8'.repeat(32), NODE, ACCOUNT, BONDER, 100n * RUNE).events.at(-1)!],
    [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: '0', memo: `REBOND:${NODE}:${BONDER}:${100n * RUNE}` } }]),
  rebondOf(28605024, 'D9'.repeat(32), NODE, BONDER, ACCOUNT, 100n * RUNE), bondCall(28605026, 'DA'.repeat(32), 2, NODE, 50n * RUNE),
  unbondCall(28605030, unbond, 3, NODE, 150n * RUNE)]
  assert.deepEqual(await ownAfter(out, 200n * RUNE), { own: { rune: 50n * RUNE }, marks: { [NODE]: 28605022 } })
  // The node's operator rotating its role (and its bond) to the account: foreign; a rotation at another node changes nothing here.
  const rotated = [...bonded, rotateOf(28605025, 'DB'.repeat(32), NODE, OPERATOR, ACCOUNT), unbondCall(28605030, unbond, 1, NODE, 100n * RUNE)]
  assert.deepEqual(await ownAfter(rotated, 200n * RUNE), { own: { rune: 100n * RUNE }, marks: { [NODE]: 28605025 } })
  const elsewhere = [...bonded, rotateOf(28605025, 'DB'.repeat(32), NODE_2, OPERATOR, ACCOUNT), unbondCall(28605030, unbond, 1, NODE, 100n * RUNE)]
  assert.deepEqual(await ownAfter(elsewhere, 200n * RUNE), { own: { rune: 200n * RUNE }, marks: { [NODE_2]: 28605025 } })
  // A rebond after the return: the return stays own.
  const after = [...bonded, unbondCall(28605030, unbond, 1, NODE, 100n * RUNE), rebondOf(28605040, 'DC'.repeat(32), NODE, BONDER, ACCOUNT, RUNE)]
  assert.deepEqual((await ownAfter(after, 200n * RUNE)).own, { rune: 200n * RUNE })
  // Slashed: 100 bonded, 50 back (own), a stranger rebonds 50 in, 50 back: only the first 50 are own; the slashed 50 of the contribution stay
  // undrawn. With no rebond the second 50 are the rest of the own bond.
  const slashed = [...bonded, unbondCall(28605030, unbond, 1, NODE, 50n * RUNE), rebondOf(28605035, 'DD'.repeat(32), NODE, BONDER, ACCOUNT, 50n * RUNE),
    unbondCall(28605040, 'DE'.repeat(32), 2, NODE, 50n * RUNE)]
  assert.deepEqual((await ownAfter(slashed, 200n * RUNE)).own, { rune: 150n * RUNE })
  assert.deepEqual((await ownAfter([...slashed.slice(0, 4), slashed[5]], 200n * RUNE)).own, { rune: 200n * RUNE })
}))

/**
 * The account's own BOND that made THORNode create the node (handler_bond.go: NodeUnknown → NewNodeAccount with the account as operator, its
 * `new_node` event, then `bond_paid`); THORNode credits the bond to a provider record an earlier node of that address left behind, if any.
 */
const operatorBond = (height: number, hash: string, nonce: number, node: string, amount: bigint, cost = false): MainnetTx =>
  callOf(height, hash, nonce, [transfer(ACCOUNT, BOND, `${amount}rune`), event('new_node', [['address', node]]),
    // A node address with no account yet: THORNode moves 1 RUNE of the bond to it (`bond_cost`, no bond address) and records the rest.
    ...(cost ? [bondEvent('bond_cost', RUNE, node, '', { id: hash, from: '', memo: '' })] : []),
    bondEvent('bond_paid', cost ? amount - RUNE : amount, node, ACCOUNT, { id: hash, from: ACCOUNT, memo: `BOND:${node}` })],
  [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: amount.toString(), memo: `BOND:${node}` } }])

test('Review H1 (bond): a stale provider record lets a stranger\'s RUNE come back to the account: a BOND that made the account the node\'s operator (`new_node`) records no position and marks that node for good', async () => withStrict(async () => {
  const [made, small, back, unbond] = ['B1'.repeat(32), 'B2'.repeat(32), 'B3'.repeat(32), 'B4'.repeat(32)]
  const reader = (txs: MainnetTx[], balance: bigint) => reading({ txs, tip: 28605100, balances: { rune: balance }, bondIndexFrom: MARKS_FROM })
  // Steps 1 to 6: the node was the stranger's and is gone, its provider record [stranger: 0] left behind; the account's BOND creates the node
  // again (the account its operator, not credited: the record holds the 100); the account bonds and unbonds a little as the operator; the
  // stranger bonds 100 into the record; the account's UNBOND of 0 pays it the stranger's 100. Before the fix all 200 came back own.
  const steps = [CREATED, funded('rune', 200n * RUNE), operatorBond(28605020, made, 0, NODE, 100n * RUNE),
    bondCall(28605024, small, 1, NODE, 10n * RUNE), unbondCall(28605025, back, 2, NODE, 10n * RUNE),
    unbondCall(28605030, unbond, 3, NODE, 100n * RUNE, `UNBOND:${NODE}:0`)]
  const { accounting, sources } = reader(steps, 200n * RUNE)
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const debit = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === made && item.to === BOND)
  assert.deepEqual(debit?.debit, { kind: 'thorchain', newNode: NODE })
  const later = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === small && item.to === BOND)
  assert.deepEqual(later?.debit, { kind: 'thorchain', position: `bond:${NODE}` })
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: 90n * RUNE })
  assert.equal(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 100n * RUNE }]).granted, false)
  // The same with THORNode's 1 RUNE to the new node address (`bond_cost`: the usual case for a node created by a BOND): `bond_paid` records
  // 99, and the BOND still marks the node (before this, a mismatch with the payment left it unmarked).
  const costed = [steps[0], steps[1], operatorBond(28605020, made, 0, NODE, 100n * RUNE, true), ...steps.slice(3)]
  const costedReading = reader(costed, 200n * RUNE)
  const costedDebit = (await costedReading.sources.fundingSources.sources(ACCOUNT)).flow.events
    .find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === made && item.to === BOND)
  assert.deepEqual(costedDebit?.debit, { kind: 'thorchain', newNode: NODE })
  assert.deepEqual(ownOf(await costedReading.accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 90n * RUNE })
  // Became operator again: an own bond there first (own, a provider), returned own, then the node gone and created again by the account's
  // next BOND: what came back before stays own, everything after is foreign.
  const again = [CREATED, funded('rune', 200n * RUNE), bondCall(28605020, made, 0, NODE, 100n * RUNE), unbondCall(28605022, back, 1, NODE, 100n * RUNE),
    operatorBond(28605026, small, 2, NODE, 50n * RUNE), unbondCall(28605030, unbond, 3, NODE, 50n * RUNE)]
  assert.deepEqual(ownOf(await reader(again, 200n * RUNE).accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 150n * RUNE })
  // Another node is not touched: the account creates NODE_2 and bonds as a provider at NODE; NODE's 100 come back own.
  const other = [CREATED, funded('rune', 200n * RUNE), operatorBond(28605020, made, 0, NODE_2, 50n * RUNE), bondCall(28605022, small, 1, NODE, 100n * RUNE),
    unbondCall(28605030, unbond, 2, NODE, 100n * RUNE)]
  assert.deepEqual(ownOf(await reader(other, 150n * RUNE).accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 150n * RUNE })
}))

/** Re-review R1: `tx` with more messages than a reading parses (DEFAULT_FUNDING_LIMITS.messages, 1,000): withheld whole, never parsed. */
const padded = (tx: MainnetTx): MainnetTx => ({ ...tx,
  events: [...tx.events, ...Array.from({ length: 1_001 }, (_, index) => event('message', [['action', '/types.MsgDeposit'], ['sender', BONDER]], index + 1))] })

test('Re-review R1 (bond): a BOND that created the node inside a transaction too large to parse (withheld) marks every bond position from its block; a withheld transaction that paid no bond module marks nothing', async () => withStrict(async () => {
  const [early, earlyBack, made, small, unbond] = ['A1'.repeat(32), 'A2'.repeat(32), 'A3'.repeat(32), 'A4'.repeat(32), 'A5'.repeat(32)]
  const reader = (txs: MainnetTx[], balance: bigint) => reading({ txs, tip: 28605100, balances: { rune: balance }, bondIndexFrom: MARKS_FROM })
  // H1's steps with the creating BOND padded past the caps: the withheld debit marks every node (`*`), so the 10 bonded later (THORNode
  // credits the account nothing: it is the operator, not a provider) and the stranger's 100 that come back are foreign. A bond at another
  // node returned before that block stays own.
  const steps = [CREATED, funded('rune', 200n * RUNE), bondCall(28605012, early, 0, NODE_2, 20n * RUNE), unbondCall(28605016, earlyBack, 1, NODE_2, 20n * RUNE),
    padded(operatorBond(28605020, made, 2, NODE, 100n * RUNE, true)), bondCall(28605024, small, 3, NODE, 10n * RUNE),
    unbondCall(28605030, unbond, 4, NODE, 100n * RUNE, `UNBOND:${NODE}:0`)]
  const { accounting, sources } = reader(steps, 190n * RUNE)
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const debit = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === made)
  assert.deepEqual(debit?.debit, { kind: 'thorchain', newNode: '*' })
  assert.deepEqual(ownOf(await accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 90n * RUNE })
  // Every node: a bond at another node after that block comes back foreign too.
  const elsewhere = [CREATED, funded('rune', 200n * RUNE), padded(operatorBond(28605020, made, 0, NODE, 100n * RUNE)),
    bondCall(28605024, small, 1, NODE_2, 50n * RUNE), unbondCall(28605030, unbond, 2, NODE_2, 50n * RUNE)]
  assert.deepEqual(ownOf(await reader(elsewhere, 100n * RUNE).accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 50n * RUNE })
  // A withheld transaction of the account's that paid THORChain, not the bond module, and created no node: no mark, the bond comes back own.
  const swap = padded(callOf(28605015, made, 0, [transfer(ACCOUNT, THORCHAIN_MODULE, `${5n * RUNE}rune`)],
    [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: (5n * RUNE).toString(), memo: '=:BTC.BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' } }]))
  const plain = [CREATED, funded('rune', 200n * RUNE), swap, bondCall(28605020, early, 1, NODE, 100n * RUNE), unbondCall(28605030, unbond, 2, NODE, 100n * RUNE)]
  const plainReading = reader(plain, 195n * RUNE)
  const plainDebit = (await plainReading.sources.fundingSources.sources(ACCOUNT)).flow.events
    .find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === made)
  assert.deepEqual(plainDebit?.debit, { kind: 'thorchain' })
  assert.deepEqual(ownOf(await plainReading.accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 195n * RUNE })
}))

/**
 * Re-review F1: H1's chain with the checkpoint of its first part as a node before revision 5 (or 6) wrote it, kept as it is on a node whose
 * first block is after the account's creation (refreshRevision cannot read it again). `creating`: the account's BOND that creates NODE again
 * (it becomes the operator, the stale record does not list it), at 28605020 with hash `made`. After the deploy the operator's own
 * `bond:NODE` outside the relay records 10 with nothing behind it, and its UNBOND of 0 brings the stranger's 100.
 */
const keptAtRevision4 = async (made: string, creating: MainnetTx, stored: (saved: Ledger) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'f1-bond-'))
  try {
    const [small, unbond] = ['E9'.repeat(32), 'EA'.repeat(32)]
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy: PROXY })
    const before = [CREATED, funded('rune', 200n * RUNE), creating]
    await reading({ txs: before, tip: 28605200, balances: { rune: 100n * RUNE }, bondIndexFrom: MARKS_FROM, checkpoints: store }).sources.fundingSources.sources(ACCOUNT)
    const saved = store.load(ACCOUNT)!
    assert.equal(saved.revision, LEDGER_REVISION)
    stored(saved)
    // The same checkpoint as a node before revision 5 wrote it: no bond recorded, no marker on a withheld debit, no marks.
    const older: Ledger = { ...saved, revision: 4, txs: saved.txs.map(tx => ({ ...tx, transfers: tx.transfers.map(({ newNode: _node, ...item }) => item) })) }
    delete older.bondMarks
    store.save(older)
    const after = [...before, bondCall(28605210, small, 1, NODE, 10n * RUNE), unbondCall(28605220, unbond, 2, NODE, 100n * RUNE, `UNBOND:${NODE}:0`)]
    const kept = reading({ txs: after, tip: 28605300, balances: { rune: 190n * RUNE }, bondIndexFrom: MARKS_FROM, checkpoints: store, earliest: older.height + 1 })
    const flow = (await kept.sources.fundingSources.sources(ACCOUNT)).flow
    assert.equal(store.load(ACCOUNT)!.revision, 4, 'kept as it is')
    const debit = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === made && item.from === ACCOUNT)
    return { debit, own: ownOf(await kept.accounting.account(ACCOUNT, undefined, { ownFunds: true })) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Re-review F1 (bond): a checkpoint kept at an older revision holds the BOND that created a node as a plain debit into the bond module; it marks every node, so the stranger\'s RUNE that comes back later is foreign', async () => withStrict(async () => {
  const made = 'E8'.repeat(32)
  const { debit, own } = await keptAtRevision4(made, operatorBond(28605020, made, 0, NODE, 100n * RUNE), saved =>
    assert.ok(saved.txs.some(tx => tx.transfers.some(item => item.newNode === NODE)), 'this revision records the node it created'))
  assert.deepEqual([debit?.to, debit?.debit], [BOND, { kind: 'thorchain', newNode: '*' }])
  // Before the fix the 10 bonded later drew the stranger's RUNE as own (about 100.5: the 10, the 5 % tolerance, the yield); now only what
  // was never bonded is own.
  assert.deepEqual(own, { rune: 90n * RUNE })
}))

test('Re-review F1 (bond, withheld): a checkpoint kept at a revision before 6 holds a withheld transaction\'s debit with no marker (the creating BOND padded past the caps); it marks every node too', async () => withStrict(async () => {
  const made = 'EE'.repeat(32)
  const { debit, own } = await keptAtRevision4(made, padded(operatorBond(28605020, made, 0, NODE, 100n * RUNE, true)), saved => {
    const withheld = saved.txs.find(tx => tx.hash === made)
    assert.deepEqual([withheld?.withheld, withheld?.transfers.map(item => item.newNode)], [true, ['*']], 'this revision marks it as it reads it')
  })
  // As 12c06cc (revision 4) wrote it: one debit into THORChain, withheld, no marker. Before the fix nothing marked it (about 100.5 own).
  assert.deepEqual([debit?.to, debit?.debit], [THORCHAIN_MODULE, { kind: 'thorchain', newNode: '*' }])
  assert.deepEqual(own, { rune: 90n * RUNE })
}))

test('Re-review F2 (bond): someone else\'s BOND that creates a node inside the account\'s withheld transaction (a padding relayer\'s own) marks none of the account\'s bonds', async () => withStrict(async () => {
  const [made, early, unbond] = ['EB'.repeat(32), 'EC'.repeat(32), 'ED'.repeat(32)]
  // The account's swap, padded past the caps by its relayer, which also put its own BOND to a fresh node address into it.
  const swap = padded(callOf(28605015, made, 0, [transfer(ACCOUNT, THORCHAIN_MODULE, `${5n * RUNE}rune`), transfer(BONDER, BOND, `${10n * RUNE}rune`),
    event('new_node', [['address', NODE_2]]), bondEvent('bond_paid', 10n * RUNE, NODE_2, BONDER, { id: made, from: BONDER, memo: `BOND:${NODE_2}` })],
  [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: (5n * RUNE).toString(), memo: '=:BTC.BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' } }]))
  const txs = [CREATED, funded('rune', 200n * RUNE), swap, bondCall(28605020, early, 1, NODE, 100n * RUNE), unbondCall(28605030, unbond, 2, NODE, 100n * RUNE)]
  const { accounting, sources } = reading({ txs, tip: 28605100, balances: { rune: 195n * RUNE }, bondIndexFrom: MARKS_FROM })
  const debit = (await sources.fundingSources.sources(ACCOUNT)).flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === made)
  assert.deepEqual(debit?.debit, { kind: 'thorchain' })
  // Before the fix the `new_node` marked every node and the account's own 100 came back foreign (95).
  assert.deepEqual(ownOf(await accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 195n * RUNE })
}))

test('Review L5 (bond): two BONDs in one call pair each debit with its own `bond_paid` in order, not by amount: a bond THORNode charged its 1 RUNE (`bond_cost`) stays foreign, the next one goes to its own node (re-review F1: the first marks every node)', async () => withStrict(async () => {
  const [both, unbond] = ['B5'.repeat(32), 'B6'.repeat(32)]
  // First: 100 to NODE, THORNode recording 99 (the node address's 1 RUNE); second: 99 to NODE_2, recorded 99. By amount alone the first debit
  // (100) found nothing and the second's 99 could have gone to NODE's `bond_paid`; in order each goes with its own.
  const call = callOf(28605020, both, 0, [transfer(ACCOUNT, BOND, `${100n * RUNE}rune`),
    bondEvent('bond_paid', 99n * RUNE, NODE, ACCOUNT, { id: both, from: ACCOUNT, memo: `BOND:${NODE}` }),
    transfer(ACCOUNT, BOND, `${99n * RUNE}rune`), bondEvent('bond_paid', 99n * RUNE, NODE_2, ACCOUNT, { id: both, from: ACCOUNT, memo: `BOND:${NODE_2}` })],
  [{ thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: (100n * RUNE).toString(), memo: `BOND:${NODE}` } },
    { thorchain_deposit: { denom: 'rune', asset: assetOf('rune'), amount: (99n * RUNE).toString(), memo: `BOND:${NODE_2}` } }])
  const txs = [CREATED, funded('rune', 200n * RUNE), call, unbondCall(28605030, unbond, 1, NODE_2, 99n * RUNE)]
  const { accounting, sources } = reading({ txs, tip: 28605100, balances: { rune: 200n * RUNE - 100n * RUNE }, bondIndexFrom: MARKS_FROM })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const debits = flow.events.filter((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === both && item.to === BOND).map(item => item.debit)
  // Re-review F1: the first debit names no node (no `bond_paid` matches it), so it marks every node from its block: NODE_2's 99 that come
  // back are foreign too (before F1 they were own), and only the RUNE never bonded stays own.
  assert.deepEqual(debits, [{ kind: 'thorchain', newNode: '*' }, { kind: 'thorchain', position: `bond:${NODE_2}` }])
  assert.deepEqual(ownOf(await accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: RUNE })
}))

// ---- REVIEW4-node M1: an LP add THORNode keeps pending (a paired address, the asset side not there yet), withdrawn by the account before
// it commits. THORNode v3.21.0 (handler_withdraw.go, units == 0) writes no `withdraw` then but `pending_liquidity` of type withdraw (pool,
// type, rune_address, rune_amount, asset_amount, asset_address, THOR_txid = the account's own request), and pays the RUNE back as a native
// outbound of that request (in_tx_id). Before the fix the payout named no sender (foreign) and the add stayed booked in lp:BTC.BTC. ------
const PAIRED = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const pendingAddOf = (hash: string, pool: string, rune: bigint, runeAddress = ACCOUNT): TxEvent => event('pending_liquidity', [['pool', pool], ['type', 'add'],
  ['rune_address', runeAddress], ['rune_amount', rune.toString()], ['asset_amount', '0'], ['asset_address', PAIRED], ['THOR_txid', hash]])
/** The account's own withdraw of a pending add (`request`: THORNode's id of the request, the transaction's hash or `<hash>-<n>`). */
const pendingWithdrawOf = (request: string, pool: string, rune: bigint, paid: bigint, options: { runeAddress?: string; txid?: [string, string] } = {}): TxEvent[] => [
  event('pending_liquidity', [['pool', pool], ['type', 'withdraw'], ['rune_address', options.runeAddress ?? ACCOUNT], ['rune_amount', rune.toString()],
    ['asset_amount', '0'], ['asset_address', PAIRED], options.txid ?? ['THOR_txid', request]]),
  transfer(ASGARD, ACCOUNT, `${paid}rune`),
  event('outbound', [['in_tx_id', request], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', ASGARD], ['to', ACCOUNT], ['coin', `${paid} THOR.RUNE`], ['memo', `OUT:${request}`]]),
  event('fee', [['tx_id', request], ['coins', '2000000 THOR.RUNE'], ['pool_deduct', '0']]),
]
const PENDING_PAID = 100n * RUNE - 2_000_000n

test('REVIEW4-node M1: 100 own RUNE in an LP add THORNode keeps pending, withdrawn by the account before it commits: the RUNE back is own, out of lp:BTC.BTC (leaf granted)', async () => withStrict(async () => {
  const [add, out] = ['A7'.repeat(32), 'A8'.repeat(32)]
  const txs = [CREATED, funded('rune', 200n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, `+:BTC.BTC:${PAIRED}`, [pendingAddOf(add, 'BTC.BTC', 100n * RUNE)]),
    depositCall(28605030, out, 1, 'rune', 0n, '-:BTC.BTC:10000', pendingWithdrawOf(out, 'BTC.BTC', 100n * RUNE, PENDING_PAID))]
  const balance = 100n * RUNE + PENDING_PAID
  const { accounting, sources } = reading({ txs, tip: 28605100, balances: { rune: balance } })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const debit = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.tx === add && item.to === ASGARD)
  assert.deepEqual(debit?.debit, { kind: 'thorchain', position: 'lp:BTC.BTC' })
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders),
    [[{ kind: 'own', inTx: out, position: 'lp:BTC.BTC' }]])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: balance })
  assert.deepEqual(foreignClasses(result), {})
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: balance }]), { granted: true })
}))

test('REVIEW4-node M1 (all in): the account\'s whole 100 RUNE into a pending add and back: the 99.98 RUNE are own, and its return queued by mistake is admitted as own (X1)', async () => withStrict(async () => {
  const [add, out, back] = ['C7'.repeat(32), 'C8'.repeat(32), 'C9'.repeat(32)]
  const txs = [CREATED, funded('rune', 100n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, `+:BTC.BTC:${PAIRED}`, [pendingAddOf(add, 'BTC.BTC', 100n * RUNE)]),
    depositCall(28605030, out, 1, 'rune', 0n, '-:BTC.BTC:10000', pendingWithdrawOf(out, 'BTC.BTC', 100n * RUNE, PENDING_PAID))]
  const result = await reading({ txs, tip: 28605100, balances: { rune: PENDING_PAID } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: PENDING_PAID })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: PENDING_PAID }]), { granted: true })
  // The same RUNE sent back with the screened leaf (it waited before the fix): the own-return admitter finds the debit wholly own.
  const returned = await ownFundsFromAccounting(reading({ txs: [...txs, returnOf(28605040, back, `${PENDING_PAID}rune`, 'screened')], tip: 28605100,
    balances: { rune: 0n } }).accounting).returns!(ACCOUNT)
  assert.deepEqual(decidePendingReturn(returned, { height: 28605040, denom: 'rune', amount: PENDING_PAID }, PROXY), { own: true })
}))

test('REVIEW4-node M1: the pending withdraw is the account\'s own only in its own request: a second MsgDeposit of the call (`<hash>-1`) is; another request, another RUNE address or another pool is not', async () => withStrict(async () => {
  const [add, out] = ['D7'.repeat(32), 'D8'.repeat(32)]
  const funding = [CREATED, funded('rune', 100n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, `+:BTC.BTC:${PAIRED}`, [pendingAddOf(add, 'BTC.BTC', 100n * RUNE)])]
  const withdrawn = (did: TxEvent[]) => [...funding, depositCall(28605030, out, 1, 'rune', 0n, '-:BTC.BTC:10000', did)]
  const ownOfWithdraw = async (did: TxEvent[]) => {
    const { accounting, sources } = reading({ txs: withdrawn(did), tip: 28605100, balances: { rune: PENDING_PAID } })
    const senders = (await sources.fundingSources.sources(ACCOUNT)).flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders)
    return { senders, own: ownOf(await accounting.account(ACCOUNT, undefined, { ownFunds: true })) }
  }
  // THORNode's id of a second MsgDeposit in one transaction (handler_deposit.go): the transaction's hash and `-1`.
  const second = `${out}-1`
  assert.deepEqual(await ownOfWithdraw(pendingWithdrawOf(second, 'BTC.BTC', 100n * RUNE, PENDING_PAID)),
    { senders: [[{ kind: 'own', inTx: second, position: 'lp:BTC.BTC' }]], own: { rune: PENDING_PAID } })
  // The RUNE address of the record is not the account (another LP's pending add, paid out to the account in the same transaction): a
  // valid THOR account, so a record taken for it would name that account as the sender (external), not nobody.
  assert.deepEqual(await ownOfWithdraw(pendingWithdrawOf(out, 'BTC.BTC', 100n * RUNE, PENDING_PAID, { runeAddress: 'thor1errud3wyc0pvrs9lh67mewa6hxut0d4424xxqj' })),
    { senders: [[{ kind: 'unattributed' }]], own: {} })
  // FU-N6 (a): the paired address withdrew on its own chain (THORNode names the BTC inbound, `BTC_txid`): the RUNE back is the account's
  // own position's (it was foreign before FU-N6). Its own test below has it in the observer's transaction, where THORNode writes it.
  const btcInbound = 'E4'.repeat(32)
  assert.deepEqual(await ownOfWithdraw(pendingWithdrawOf(btcInbound, 'BTC.BTC', 100n * RUNE, PENDING_PAID, { txid: ['BTC_txid', btcInbound] })),
    { senders: [[{ kind: 'own', inTx: btcInbound, position: 'lp:BTC.BTC' }]], own: { rune: PENDING_PAID } })
  // Under another chain's key than the pool's (ETH_txid for BTC.BTC): not the paired address's request.
  assert.deepEqual(await ownOfWithdraw(pendingWithdrawOf(btcInbound, 'BTC.BTC', 100n * RUNE, PENDING_PAID, { txid: ['ETH_txid', btcInbound] })),
    { senders: [[{ kind: 'unattributed' }]], own: {} })
  // Nor with a THOR_txid of another transaction.
  const other = 'E5'.repeat(32)
  assert.deepEqual(await ownOfWithdraw(pendingWithdrawOf(other, 'BTC.BTC', 100n * RUNE, PENDING_PAID)), { senders: [[{ kind: 'unattributed' }]], own: {} })
  // A pending withdraw of ETH.ETH, where the account put nothing: its own action, but nothing of lp:BTC.BTC; the RUNE is not own.
  assert.deepEqual(await ownOfWithdraw(pendingWithdrawOf(out, 'ETH.ETH', 100n * RUNE, PENDING_PAID)),
    { senders: [[{ kind: 'own', inTx: out, position: 'lp:ETH.ETH' }]], own: {} })
  // A record of type add in the withdraw's transaction names no payout.
  assert.deepEqual(await ownOfWithdraw([pendingAddOf(out, 'BTC.BTC', 100n * RUNE), ...pendingWithdrawOf(out, 'BTC.BTC', 100n * RUNE, PENDING_PAID).slice(1)]),
    { senders: [[{ kind: 'unattributed' }]], own: {} })
}))

// ---- FU-N6: the three own forms REVIEW4-node left foreign (each counted less as own, never more). ------------------------------------
const VALIDATOR = 'thor1errud3wyc0pvrs9lh67mewa6hxut0d4424xxqj'
const PAIRED_RUNE = 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k'

test('FU-N6 (a): the paired address withdraws the account\'s pending LP add on its own chain (BTC_txid, in the observers\' transaction): the RUNE back is own, out of lp:BTC.BTC (leaf granted)', async () => withStrict(async () => {
  const [add, observed] = ['B7'.repeat(32), 'B8'.repeat(32)]
  const btcInbound = 'E6'.repeat(32)
  // THORNode handles the BTC inbound in the observers' MsgObservedTxIn: the pending record keyed by the BTC txid, the RUNE paid back at once.
  const observer: MainnetTx = { height: 28605030, index: 1, hash: observed, events: [
    event('message', [['action', '/types.MsgObservedTxIn'], ['sender', VALIDATOR], ['module', 'thorchain']]),
    ...pendingWithdrawOf(btcInbound, 'BTC.BTC', 100n * RUNE, PENDING_PAID, { txid: ['BTC_txid', btcInbound] })] }
  const txs = [CREATED, funded('rune', 200n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, `+:BTC.BTC:${PAIRED}`, [pendingAddOf(add, 'BTC.BTC', 100n * RUNE)]), observer]
  const balance = 100n * RUNE + PENDING_PAID
  const { accounting, sources } = reading({ txs, tip: 28605100, balances: { rune: balance } })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders), [[{ kind: 'own', inTx: btcInbound, position: 'lp:BTC.BTC' }]])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([ownOf(result), foreignClasses(result)], [{ rune: balance }, {}])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: balance }]), { granted: true })
  // Only the position's own book is drawn: the same payout where the account put nothing into BTC.BTC is not own.
  const none = await reading({ txs: [CREATED, funded('rune', 100n * RUNE), observer], tip: 28605100, balances: { rune: 100n * RUNE + PENDING_PAID } })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(none), { rune: 100n * RUNE })
}))

test('FU-N6 (b): the asset side of a secured coin\'s pending LP add (the account the asset address, the RUNE side another address), withdrawn by the account: the btc-btc back is own (leaf granted)', async () => withStrict(async () => {
  const [add, out] = ['B9'.repeat(32), 'BA'.repeat(32)]
  const sats = 500_000n
  const securedAdd = event('pending_liquidity', [['pool', 'BTC.BTC'], ['type', 'add'], ['rune_address', PAIRED_RUNE], ['rune_amount', '0'],
    ['asset_amount', sats.toString()], ['asset_address', ACCOUNT], ['BTC_txid', add]])
  const securedWithdraw = (request: string): TxEvent[] => [
    event('pending_liquidity', [['pool', 'BTC.BTC'], ['type', 'withdraw'], ['rune_address', PAIRED_RUNE], ['rune_amount', '0'],
      ['asset_amount', sats.toString()], ['asset_address', ACCOUNT], ['THOR_txid', request]]),
    transfer(ASGARD, ACCOUNT, `${sats}btc-btc`),
    event('outbound', [['in_tx_id', request], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', ASGARD], ['to', ACCOUNT], ['coin', `${sats} BTC-BTC`], ['memo', `OUT:${request}`]]),
  ]
  const txs = [CREATED, fundOf(28605010, 'F1'.repeat(32), 'btc-btc', sats.toString()), fundOf(28605011, 'F2'.repeat(32), 'rune', (RUNE).toString()),
    depositCall(28605020, add, 0, 'btc-btc', sats, `+:BTC.BTC:${PAIRED_RUNE}`, [securedAdd]),
    depositCall(28605030, out, 1, 'rune', 0n, '-:BTC.BTC:10000', securedWithdraw(out))]
  const balances = { 'btc-btc': sats, rune: RUNE }
  const { accounting, sources } = reading({ txs, tip: 28605100, balances })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders), [[{ kind: 'own', inTx: out, position: 'lp:BTC.BTC' }]])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': sats, rune: RUNE })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'btc-btc', amount: sats }]), { granted: true })
  // Another transaction's request (a stranger's): not the account's own action.
  const stranger = await reading({ txs: [...txs.slice(0, 4), depositCall(28605030, out, 1, 'rune', 0n, '-:BTC.BTC:10000', securedWithdraw('BB'.repeat(32)))], tip: 28605100, balances })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(stranger), { rune: RUNE })
}))

test('FU-N6 (c): a committed LP withdraw of the call\'s second MsgDeposit (THORNode\'s id `<hash>-1`) names the account as its sender: the RUNE back is own (leaf granted)', async () => withStrict(async () => {
  const [add, out] = ['BC'.repeat(32), 'BD'.repeat(32)]
  const second = `${out}-1`
  // Two thorchain_deposit calls in one transaction: the first a zero-amount note, the second the withdraw (its inbound id `<hash>-1`).
  const txs = [CREATED, funded('rune', 200n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, '+:ETH.ETH', [addOf('ETH.ETH', 100n * RUNE)]),
    depositCall(28605030, out, 1, 'rune', 0n, '-:ETH.ETH:10000', withdrawOf(second, 'ETH.ETH', 10_000, '-:ETH.ETH:10000', 100n * RUNE))]
  const balance = 200n * RUNE
  const { accounting, sources } = reading({ txs, tip: 28605100, balances: { rune: balance } })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders), [[{ kind: 'own', inTx: second, position: 'lp:ETH.ETH' }]])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([ownOf(result), foreignClasses(result)], [{ rune: balance }, {}])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: balance }]), { granted: true })
}))

// ---- BL-N02, OMK rows 5, 6, 9, 14: own yield of own positions, and receipts redeemed at a moved price. -------------------------------
// The owner's rule: own money coming back after the person's own action never waits. Pool yield of an own LP or RUNEPool position, a capped
// contract's gain (BOW fees, liquid staking, an index) beyond the 5 % tolerance count own up to the position's yield allowance (25 % a
// year of the own value held, for the blocks it was held); THORNode's TCY rewards count own in the proportion of the stake that is own.
const YEAR = Number(BLOCKS_PER_YEAR)

test('BL-N02 (OMK row 14): 100 RUNE of the account\'s own in ETH.ETH for a year, back with 20 % pool yield (above the 5 % tolerance): every RUNE is own (leaf granted); a third party doubling the position stays foreign beyond the allowance', async () => withStrict(async () => {
  const [add, out] = ['E1'.repeat(32), 'E2'.repeat(32)]
  const later = 28605020 + YEAR
  const txs = [CREATED, funded('rune', 200n * RUNE),
    depositCall(28605020, add, 0, 'rune', 100n * RUNE, '+:ETH.ETH', [addOf('ETH.ETH', 100n * RUNE)]),
    depositCall(later, out, 1, 'rune', 0n, '-:ETH.ETH:10000', withdrawOf(out, 'ETH.ETH', 10_000, '-:ETH.ETH:10000', 120n * RUNE))]
  const balance = 100n * RUNE + 120n * RUNE
  const result = await reading({ txs, tip: later + 80, balances: { rune: balance } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: balance })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: balance }]), { granted: true })
  // A withdraw of 200 RUNE a year later (a third party's asset side doubled the position): the principal, the 5 % tolerance and the
  // year's allowance (25 RUNE) are own, the other 70 RUNE wait.
  const doubled = [...txs.slice(0, 3), depositCall(later, out, 1, 'rune', 0n, '-:ETH.ETH:10000', withdrawOf(out, 'ETH.ETH', 10_000, '-:ETH.ETH:10000', 200n * RUNE))]
  const pushed = await reading({ txs: doubled, tip: later + 80, balances: { rune: 300n * RUNE } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(pushed), { rune: 100n * RUNE + 105n * RUNE + allowanceOf(100n * RUNE, YEAR) })
  assert.equal(allowanceOf(100n * RUNE, YEAR), 25n * RUNE)
  assert.equal(decideOwnFunds(pushed.ownFunds!, [{ denom: 'rune', amount: 300n * RUNE }]).granted, false)
}))

test('BL-N02 (OMK row 6): THORNode\'s TCY rewards (`tcy_distribution` in EndBlock, from the tcy_stake module) are own in the proportion of the stake that is own (leaf granted)', async () => withStrict(async () => {
  const stake = 'F7'.repeat(32)
  const reward = (height: number, amount: bigint): Record<number, TxEvent[]> => ({ [height]: [
    transfer(TCY_STAKE, ACCOUNT, `${amount}rune`), event('tcy_distribution', [['rune_address', ACCOUNT], ['rune_amount', amount.toString()]]),
  ] })
  const own = [CREATED, funded('tcy', 5_000n * RUNE),
    depositCall(28605020, stake, 0, 'tcy', 5_000n * RUNE, 'tcy+', [event('tcy_stake', [['address', ACCOUNT], ['amount', (5_000n * RUNE).toString()]])])]
  const staked = reading({ txs: own, tip: 28605100, balances: { rune: 3n * RUNE }, blocks: reward(28605050, 3n * RUNE), tcyStake: 5_000n * RUNE })
  const flow = (await staked.sources.fundingSources.sources(ACCOUNT)).flow
  assert.deepEqual(flow.events.filter(item => item.kind === 'payout').map(item => item.kind === 'payout' && item.senders), [[{ kind: 'own', position: 'tcy', reward: true }]])
  const result = await staked.accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: 3n * RUNE })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 3n * RUNE }]), { granted: true })
  // Half of the stake a stranger's TCY (sent to the account, then staked with its own): half of the reward is own.
  const sent: MainnetTx = { height: 28605015, index: 1, hash: 'F8'.repeat(32), events: [
    event('message', [['action', '/cosmos.bank.v1beta1.MsgSend'], ['sender', STRANGER], ['module', 'bank']]), transfer(STRANGER, ACCOUNT, `${5_000n * RUNE}tcy`)] }
  const mixed = [CREATED, funded('tcy', 5_000n * RUNE), sent,
    depositCall(28605020, stake, 0, 'tcy', 10_000n * RUNE, 'tcy+', [event('tcy_stake', [['address', ACCOUNT], ['amount', (10_000n * RUNE).toString()]])])]
  const half = await reading({ txs: mixed, tip: 28605100, balances: { rune: 4n * RUNE }, blocks: reward(28605050, 4n * RUNE), tcyStake: 10_000n * RUNE })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(half), { rune: 2n * RUNE })
  // A reward with no stake of the account's own (only someone else's TCY staked): nothing of it is own.
  const theirs = [CREATED, funded('rune', 1n * RUNE), sent,
    depositCall(28605020, stake, 0, 'tcy', 5_000n * RUNE, 'tcy+', [event('tcy_stake', [['address', ACCOUNT], ['amount', (5_000n * RUNE).toString()]])])]
  const none = await reading({ txs: theirs, tip: 28605100, balances: { rune: 4n * RUNE }, blocks: reward(28605050, 3n * RUNE), tcyStake: 5_000n * RUNE })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(none), { rune: 1n * RUNE })
}))

// REVIEW2-node L1 (review 2): a TCY claim stakes the claimed TCY for whatever THORChain address the claimer names (handler_tcy_claim.go:
// tcy_claim module to tcy_stake module, `UpdateTCYStaker(msg.RuneAddress)`, the `tcy_claim` event), with no debit of the account. Before the
// fix the reward share counted only the account's own debits into its stake (100 of 100: the whole reward own) while THORNode shared the
// reward by 100 own and 10,000 claimed: about 1/101 of it is own, the rest a third party's and waits.
const TCY_CLAIM = moduleAccount('tcy_claim')
const claimFor = (height: number, hash: string, amount: bigint, account = ACCOUNT): MainnetTx => ({ height, index: 4, hash, events: [
  { type: 'tx', attributes: [{ key: 'acc_seq', value: `${STRANGER}/7` }] },
  event('message', [['action', '/types.MsgDeposit'], ['sender', STRANGER], ['module', 'thorchain']]),
  transfer(TCY_CLAIM, TCY_STAKE, `${amount}tcy`),
  event('tcy_claim', [['rune_address', account], ['l1_address', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'], ['asset', 'BTC.BTC'], ['tcy_amount', amount.toString()]]),
] })

test('REVIEW2-node L1: a TCY reward is shared by every claim THORNode staked for the account (`tcy_claim`, no debit of its own): only the own stake\'s part of it is own', async () => withStrict(async () => {
  const stake = 'F7'.repeat(32)
  const reward = (height: number, amount: bigint): Record<number, TxEvent[]> => ({ [height]: [
    transfer(TCY_STAKE, ACCOUNT, `${amount}rune`), event('tcy_distribution', [['rune_address', ACCOUNT], ['rune_amount', amount.toString()]]),
  ] })
  const own = [CREATED, funded('tcy', 100n * RUNE),
    depositCall(28605020, stake, 0, 'tcy', 100n * RUNE, 'tcy+', [event('tcy_stake', [['address', ACCOUNT], ['amount', (100n * RUNE).toString()]])])]
  // A stranger's claim of 10,000 TCY staked for the account before the reward: 100 of 10,100 staked is own, 1 RUNE of the 101.
  const claimed = [...own, claimFor(28605030, 'F9'.repeat(32), 10_000n * RUNE)]
  const shared = reading({ txs: claimed, tip: 28605100, balances: { rune: 101n * RUNE }, blocks: reward(28605050, 101n * RUNE), tcyStake: 10_100n * RUNE })
  const flow = (await shared.sources.fundingSources.sources(ACCOUNT)).flow
  assert.deepEqual([flow.tcyClaims, flow.tcyStake], [[{ height: 28605030, amount: 10_000n * RUNE }], 10_100n * RUNE])
  const result = await shared.accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: 1n * RUNE })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 101n * RUNE }]).granted, false)
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 1n * RUNE }]), { granted: true })
  // A claim after the reward does not share it; a claim for another account is not this one's stake: the whole reward own.
  const later = [...own, claimFor(28605060, 'F9'.repeat(32), 10_000n * RUNE), claimFor(28605031, 'FA'.repeat(32), 10_000n * RUNE, STRANGER)]
  const after = await reading({ txs: later, tip: 28605100, balances: { rune: 101n * RUNE }, blocks: reward(28605050, 101n * RUNE), tcyStake: 10_100n * RUNE })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(after), { rune: 101n * RUNE })
  // A pruned node: the claim is older than the first block its index holds, so the search finds none, but THORNode's record holds the
  // 10,000 beyond the own 100: staked from the start, 1 RUNE own. Without THORNode's record, nothing of the reward is own.
  const pruned = await reading({ txs: own, tip: 28605100, balances: { rune: 101n * RUNE }, blocks: reward(28605050, 101n * RUNE), tcyStake: 10_100n * RUNE })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(pruned), { rune: 1n * RUNE })
  const unread = await reading({ txs: own, tip: 28605100, balances: { rune: 101n * RUNE }, blocks: reward(28605050, 101n * RUNE) })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(unread), {})
  // No reward in the flow: the claims are not read at all.
  const quiet = reading({ txs: claimed, tip: 28605100, balances: { rune: 0n } })
  assert.equal((await quiet.sources.fundingSources.sources(ACCOUNT)).flow.tcyClaims, undefined)
  // FU-N7: 250 claims (more than the recent-credit cap of 200, which the claim read used before) are read page by page, whole: 100 of
  // 10,100 staked is own, 1 RUNE of the 101 (before: 'unknown', and the whole reward waited).
  const claimHash = (index: number) => (index + 0x100).toString(16).toUpperCase().padStart(64, 'E')
  const paged = [...own, ...Array.from({ length: 250 }, (_, index) => claimFor(28605030 + (index % 10), claimHash(index), 40n * RUNE))]
  const whole = reading({ txs: paged, tip: 28605100, balances: { rune: 101n * RUNE }, blocks: reward(28605050, 101n * RUNE), tcyStake: 10_100n * RUNE })
  const pagedClaims = (await whole.sources.fundingSources.sources(ACCOUNT)).flow.tcyClaims
  assert.ok(Array.isArray(pagedClaims) && pagedClaims.length === 250 && pagedClaims.every(claim => claim.amount === 40n * RUNE), 'every claim read')
  assert.deepEqual(ownOf(await whole.accounting.account(ACCOUNT, undefined, { ownFunds: true })), { rune: 1n * RUNE })
  // More claims than the history cap (5,000) one reading reads: the stake is not known, nothing of the reward is own.
  const many = [...own, ...Array.from({ length: 5_001 }, (_, index) => claimFor(28605030 + (index % 10), claimHash(index), 1n))]
  const unknown = reading({ txs: many, tip: 28605100, balances: { rune: 101n * RUNE }, blocks: reward(28605050, 101n * RUNE), tcyStake: 100n * RUNE + 5_001n })
  assert.equal((await unknown.sources.fundingSources.sources(ACCOUNT)).flow.tcyClaims, 'unknown')
  assert.deepEqual(ownOf(await unknown.accounting.account(ACCOUNT, undefined, { ownFunds: true })), {})
  // A claim staked for the account that cannot be read is never guessed: the reading is unavailable.
  const broken: MainnetTx = { ...claimFor(28605030, 'F9'.repeat(32), 1n), events: claimFor(28605030, 'F9'.repeat(32), 1n).events.map(item => item.type !== 'tcy_claim' ? item
    : event('tcy_claim', [['rune_address', ACCOUNT], ['l1_address', 'bc1q'], ['asset', 'BTC.BTC'], ['tcy_amount', 'many']])) }
  await assert.rejects(reading({ txs: [...own, broken], tip: 28605100, balances: { rune: 101n * RUNE }, blocks: reward(28605050, 101n * RUNE), tcyStake: 100n * RUNE + 1n })
    .accounting.account(ACCOUNT, undefined, { ownFunds: true }), V2ScreeningUnavailableError)
}))

// A BOW pool (rujira-bow, XYK) of BTC and USDC, an index or a liquid staking contract: a capped contract that mints its receipt to the
// depositor through the `denom` module (its `mint` event names the contract) and pays the underlying when the receipt is sent back.
const BOW = 'thor1kzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skzcqttu42q'
const SHARE = 'x/bow-xyk-btc-btc-usdc'
/** A code the self-only list does not name: the contract is capped. */
const BOW_CODES = { [BOW]: 'cd'.repeat(32) }
const bowDeposit = (height: number, hash: string, nonce: number, btc: bigint, usdc: bigint, shares: bigint): MainnetTx => callOf(height, hash, nonce, [
  transfer(ACCOUNT, BOW, `${btc}btc-btc,${usdc}${USDC}`),
  event('execute', [['_contract_address', BOW]]),
  transfer(DENOM_MODULE, ACCOUNT, `${shares}${SHARE}`),
  event('mint', [['amount', `${shares}${SHARE}`], ['mint_to_address', BOW]]),
], [execute(BOW, { deposit: {} }, [{ denom: 'btc-btc', amount: btc.toString() }, { denom: USDC, amount: usdc.toString() }])])
const bowWithdraw = (height: number, hash: string, nonce: number, shares: bigint, btc: bigint, usdc: bigint): MainnetTx => callOf(height, hash, nonce, [
  transfer(ACCOUNT, BOW, `${shares}${SHARE}`),
  event('execute', [['_contract_address', BOW]]),
  transfer(BOW, DENOM_MODULE, `${shares}${SHARE}`),
  event('burn', [['amount', `${shares}${SHARE}`], ['burn_from_address', BOW]]),
  transfer(BOW, ACCOUNT, `${btc}btc-btc,${usdc}${USDC}`),
], [execute(BOW, { withdraw: {} }, [{ denom: SHARE, amount: shares.toString() }])])

test('OMK rows 5 and 9: a BOW deposit of BTC and USDC, the BTC price up 20 %, the withdraw (less BTC, more USDC): every coin is own (the share sent back is the account\'s own claim); a stranger\'s shares stay foreign', async () => withStrict(async () => {
  const btc = 1_000_000n
  const usdc = worth(btc, BTC_POOL, USDC_POOL)
  const moved = { ...BTC_POOL, balanceAsset: (BTC_POOL.balanceAsset * 5n) / 6n }
  const poolsAt = (height: number) => (height >= 28610000 ? [moved, USDC_POOL, AAVE_POOL] : POOLS_28605842)
  // XYK at a price up 20 %: sqrt(1.2) = 1.0954 more USDC, 1 / 1.0954 of the BTC.
  const [btcBack, usdcBack] = [(btc * 9_129n) / 10_000n, (usdc * 10_954n) / 10_000n]
  const txs = [CREATED, fundOf(28605010, 'F1'.repeat(32), 'btc-btc', btc.toString()), fundOf(28605011, 'F2'.repeat(32), USDC, usdc.toString()),
    bowDeposit(28605020, 'A7'.repeat(32), 0, btc, usdc, 1_000n), bowWithdraw(28620000, 'A8'.repeat(32), 1, 1_000n, btcBack, usdcBack)]
  const { accounting, sources } = reading({ txs, tip: 28620004, balances: { 'btc-btc': btcBack, [USDC]: usdcBack }, poolsAt, codes: BOW_CODES })
  const flow = (await sources.fundingSources.sources(ACCOUNT)).flow
  const share = flow.events.find((item): item is FlowTransfer => item.kind === 'transfer' && item.to === ACCOUNT && item.coins[0].denom === SHARE)
  assert.deepEqual(share?.credit?.kind === 'external' && [share.credit.product, share.credit.selfOnly], [BOW, undefined])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': btcBack, [USDC]: usdcBack })
  assert.deepEqual(ownLeaf(result, [['btc-btc', btcBack], [USDC, usdcBack]]), { granted: true })
  // A stranger's 1,000 shares sent to the account and redeemed: the account put nothing into BOW, so nothing of it is own.
  const sent: MainnetTx = { height: 28605015, index: 1, hash: 'A9'.repeat(32), events: [
    event('message', [['action', '/cosmos.bank.v1beta1.MsgSend'], ['sender', STRANGER], ['module', 'bank']]), transfer(STRANGER, ACCOUNT, `1000${SHARE}`)] }
  const theirs = [CREATED, fundOf(28605010, 'F1'.repeat(32), 'btc-btc', btc.toString()), sent, bowWithdraw(28620000, 'A8'.repeat(32), 1, 1_000n, btcBack, usdcBack)]
  const foreign = await reading({ txs: theirs, tip: 28620004, balances: { 'btc-btc': btc + btcBack, [USDC]: usdcBack }, poolsAt, codes: BOW_CODES }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(foreign), { 'btc-btc': btc })
}))

test('OMK row 6: liquid staking (a receipt minted for the stake, redeemed a year later for 22 % more): every unit is own; beyond the tolerance and the year\'s allowance it waits', async () => withStrict(async () => {
  const STAKED = 'x/staking-btc-btc'
  const btc = 1_000_000n
  const later = 28605020 + YEAR
  const stakeOf = (paid: bigint, minted: bigint): MainnetTx => callOf(28605020, 'AB'.repeat(32), 0, [
    transfer(ACCOUNT, BOW, `${paid}btc-btc`), event('execute', [['_contract_address', BOW]]),
    transfer(DENOM_MODULE, ACCOUNT, `${minted}${STAKED}`), event('mint', [['amount', `${minted}${STAKED}`], ['mint_to_address', BOW]]),
  ], [execute(BOW, { liquid: { bond: {} } }, [{ denom: 'btc-btc', amount: paid.toString() }])])
  const redeemOf = (shares: bigint, paid: bigint): MainnetTx => callOf(later, 'AC'.repeat(32), 1, [
    transfer(ACCOUNT, BOW, `${shares}${STAKED}`), event('execute', [['_contract_address', BOW]]),
    transfer(BOW, DENOM_MODULE, `${shares}${STAKED}`), event('burn', [['amount', `${shares}${STAKED}`], ['burn_from_address', BOW]]),
    transfer(BOW, ACCOUNT, `${paid}btc-btc`),
  ], [execute(BOW, { liquid: { unbond: {} } }, [{ denom: STAKED, amount: shares.toString() }])])
  const base = [CREATED, fundOf(28605010, 'F1'.repeat(32), 'btc-btc', btc.toString()), stakeOf(btc, 900_000n)]
  const gained = (btc * 122n) / 100n
  const result = await reading({ txs: [...base, redeemOf(900_000n, gained)], tip: later + 4, balances: { 'btc-btc': gained }, codes: BOW_CODES }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { 'btc-btc': gained })
  assert.deepEqual(ownLeaf(result, [['btc-btc', gained]]), { granted: true })
  // 60 % more (a donation into the contract the account dominates): the principal, 5 % and the year's 25 % are own; the rest waits.
  const pushed = (btc * 160n) / 100n
  const capped = await reading({ txs: [...base, redeemOf(900_000n, pushed)], tip: later + 4, balances: { 'btc-btc': pushed }, codes: BOW_CODES }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  // (The tolerance is bounded by the budget, priced in RUNE and back: a unit may round away.)
  const own = capped.ownFunds!.own.get('btc-btc') ?? 0n
  assert.ok(own <= btc + (btc * 5n) / 100n + allowanceOf(btc, YEAR) && own >= btc + (btc * 5n) / 100n - 1n + allowanceOf(btc, YEAR), String(own))
  assert.equal(allowanceOf(btc, YEAR), 250_000n)
  assert.equal(ownLeaf(capped, [['btc-btc', pushed]]).granted, false)
}))

// ---- K-N5 (owner's decision 2): RUJI, which THORChain lists no pool for, priced by FIN's book through the USDC pool. ------------------
const RUJI = 'x/ruji'
const STAKING = 'thor1kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcswe90uz'
const CREDIT = 'thor1k2et9v4jk2et9v4jk2et9v4jk2et9v4jk2et9v4jk2et9v4jk2eqr0zgf2'
/** RUJI against USDC on FIN: the depth bid at 0.5 USDC and the depth ask at 0.505 (FIN writes `base` asks, `quote` bids). */
const rujiFin = (): FinMarkets => ({
  pairs: async () => [{ contract: FIN_PAIR, base: RUJI, quote: USDC }],
  book: async () => parseFinBook({ base: [{ price: '0.505', total: '300000000000' }], quote: [{ price: '0.5', total: '100000000000' }] }),
})
/** The account's call of `contract`, paying `paid` (or nothing) and paid `got` (or nothing) back in the same call. */
const contractCall = (height: number, hash: string, nonce: number, contract: string, paid: string | undefined, got: string | undefined, msg: unknown): MainnetTx =>
  callOf(height, hash, nonce, [
    ...(paid ? [transfer(ACCOUNT, contract, paid)] : []), event('execute', [['_contract_address', contract]]), ...(got ? [transfer(contract, ACCOUNT, got)] : []),
  ], [execute(contract, msg, paid ? [{ denom: paid.replace(/^\d+/, ''), amount: paid.match(/^\d+/)![0] }] : [])])

test('K-N5: USDC to RUJI and back on FIN (RUJI has no THORChain pool): the RUJI bought is own (a RUJI return granted), and so is the USDC back; without FIN\'s market the RUJI waits', async () => withStrict(async () => {
  const usdc = 100_000_000_000n
  // A market buy at the ask (0.505 USDC a RUJI), the sale at the bid (0.5).
  const ruji = (usdc * 1_000n) / 505n
  const back = ruji / 2n
  const bought = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, usdc.toString()), finSwap(28605102, 'A1'.repeat(32), 0, USDC, usdc, RUJI, ruji)]
  const holding = await reading({ txs: bought, tip: 28605404, balances: { [RUJI]: ruji }, fin: rujiFin() }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(holding), { [RUJI]: ruji })
  assert.deepEqual(ownLeaf(holding, [[RUJI, ruji]]), { granted: true })
  const unpriced = await reading({ txs: bought, tip: 28605404, balances: { [RUJI]: ruji } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(unpriced.ownFunds!.own.get(RUJI) ?? 0n, 0n)
  const txs = [...bought, finSwap(28607000, 'A2'.repeat(32), 1, RUJI, ruji, USDC, back)]
  const result = await reading({ txs, tip: 28607404, balances: { [USDC]: back }, fin: rujiFin() }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(result), { [USDC]: back })
  assert.deepEqual(foreignClasses(result), {})
  assert.deepEqual(ownLeaf(result, [[USDC, back]]), { granted: true })
}))

// REVIEW5-node M1 (judge 1): the same round trip with the markets main.ts now builds on a node set up from the box's template (no
// HOPS_FIN_CODE_CHECKSUMS): FIN's built-in codes over the chain's own listing, with the pair already moved to a later FIN code of the
// same storer (Rujira migrates every pair often). Before the fix main.ts built no markets on such a node: the RUJI was unpriced, and waited.
const RUJIRA_DAO = 'thor1hmfsqvr4cyh02z6le3wej0v4y7l605zlxjw022'
const templateNodeFin = () => createFinMarkets({ rpc: 'http://127.0.0.1:1', codeChecksums: parseHopsConfig({
  REDACTED_CHAIN_ID: 'thorchain-1', REDACTED_RPC: 'http://127.0.0.1:27147', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true', REDACTED_PROXY: PROXY,
  HOPS_NODE_OPERATOR: RELAYER, HOPS_ATTEST_KEY_FILE: '/run/credentials/redacted-hops.service/hops-attest.key',
  HOPS_INDEPENDENT_VERIFIER: 'command:/opt/redacted-hops/bin/hops-verify', HOPS_OWN_FUNDS_RPC: 'http://127.0.0.1:27147', HOPS_OWN_FUNDS_RPC_ALLOW_LOOPBACK_HTTP: 'true',
}).finCodeChecksums, queries: fakeWasmQueries([
  { codeId: 196n, creator: RUJIRA_DAO, dataHash: '5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071', contracts: [] },
  { codeId: 240n, creator: RUJIRA_DAO, dataHash: 'ab'.repeat(32), contracts: [{ address: FIN_PAIR, cw2: cw2Record('rujira-fin', '2.3.0'), denoms: [RUJI, USDC],
    book: { base: [{ price: '0.505', total: '300000000000' }], quote: [{ price: '0.5', total: '100000000000' }] } }] },
]).queries })

test('REVIEW5-node M1 (judge 1): USDC to RUJI and back on FIN with the markets of a node set up from the box\'s template: the RUJI bought is own (granted), the USDC back own, class own', async () => withStrict(async () => {
  const usdc = 100_000_000_000n
  const ruji = (usdc * 1_000n) / 505n
  const back = ruji / 2n
  const bought = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, usdc.toString()), finSwap(28605102, 'A1'.repeat(32), 0, USDC, usdc, RUJI, ruji)]
  const holding = await reading({ txs: bought, tip: 28605404, balances: { [RUJI]: ruji }, fin: templateNodeFin() }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([ownOf(holding), foreignClasses(holding)], [{ [RUJI]: ruji }, {}])
  assert.deepEqual(ownLeaf(holding, [[RUJI, ruji]]), { granted: true })
  const txs = [...bought, finSwap(28607000, 'A2'.repeat(32), 1, RUJI, ruji, USDC, back)]
  const result = await reading({ txs, tip: 28607404, balances: { [USDC]: back }, fin: templateNodeFin() }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual([ownOf(result), foreignClasses(result)], [{ [USDC]: back }, {}])
  assert.deepEqual(ownLeaf(result, [[USDC, back]]), { granted: true })
}))

test('K-N5: RUJI staked, a USDC reward claimed, the RUJI unstaked: the reward and the RUJI are own; without FIN\'s market the reward waits', async () => withStrict(async () => {
  const ruji = 200_000_000_000n
  const reward = 1_000_000_000n
  const txs = [CREATED, fundOf(28605100, 'F1'.repeat(32), RUJI, ruji.toString()),
    contractCall(28605102, 'B4'.repeat(32), 0, STAKING, `${ruji}${RUJI}`, undefined, { account: { bond: {} } }),
    contractCall(28700000, 'B5'.repeat(32), 1, STAKING, undefined, `${reward}${USDC}`, { account: { claim: {} } })]
  const claimed = await reading({ txs, tip: 28700004, balances: { [USDC]: reward }, fin: rujiFin(), codes: { [STAKING]: 'cd'.repeat(32) } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(claimed), { [USDC]: reward })
  assert.deepEqual(ownLeaf(claimed, [[USDC, reward]]), { granted: true })
  const unpriced = await reading({ txs, tip: 28700004, balances: { [USDC]: reward }, codes: { [STAKING]: 'cd'.repeat(32) } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(unpriced.ownFunds!.own.get(USDC) ?? 0n, 0n)
  const out = [...txs, contractCall(28700100, 'B6'.repeat(32), 2, STAKING, undefined, `${ruji}${RUJI}`, { account: { withdraw: {} } })]
  const unstaked = await reading({ txs: out, tip: 28700104, balances: { [USDC]: reward, [RUJI]: ruji }, fin: rujiFin(), codes: { [STAKING]: 'cd'.repeat(32) } }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(unstaked), { [USDC]: reward, [RUJI]: ruji })
  assert.deepEqual(ownLeaf(unstaked, [[USDC, reward], [RUJI, ruji]]), { granted: true })
}))

test('K-N5 (OMK row 8a): a USDC loan against RUJI collateral is own at FIN\'s bid, repaid, and the RUJI comes back own; a loan worth more than the collateral is not', async () => withStrict(async () => {
  const ruji = 200_000_000_000n
  // RUJI at 0.5 USDC: 1,000 USDC of collateral; a loan of 500 (50 %).
  const loan = 50_000_000_000n
  const codes = { [CREDIT]: 'cd'.repeat(32) }
  const txs = [CREATED, fundOf(28605100, 'F1'.repeat(32), RUJI, ruji.toString()),
    contractCall(28605102, 'B7'.repeat(32), 0, CREDIT, `${ruji}${RUJI}`, `${loan}${USDC}`, { borrow: {} })]
  const borrowed = await reading({ txs, tip: 28605404, balances: { [USDC]: loan }, fin: rujiFin(), codes }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(borrowed), { [USDC]: loan })
  assert.deepEqual(ownLeaf(borrowed, [[USDC, loan]]), { granted: true })
  assert.equal((await reading({ txs, tip: 28605404, balances: { [USDC]: loan }, codes }).accounting.account(ACCOUNT, undefined, { ownFunds: true })).ownFunds!.own.get(USDC) ?? 0n, 0n)
  const repaid = [...txs, contractCall(28606000, 'B8'.repeat(32), 1, CREDIT, `${loan}${USDC}`, `${ruji}${RUJI}`, { repay_and_withdraw: {} })]
  const back = await reading({ txs: repaid, tip: 28606404, balances: { [RUJI]: ruji }, fin: rujiFin(), codes }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(back), { [RUJI]: ruji })
  // A loan of 2,000 USDC against 1,000 USDC of RUJI (a third party's value through the contract): own only up to the collateral and 5 %.
  const big = [CREATED, fundOf(28605100, 'F1'.repeat(32), RUJI, ruji.toString()),
    contractCall(28605102, 'B7'.repeat(32), 0, CREDIT, `${ruji}${RUJI}`, `${4n * loan}${USDC}`, { borrow: {} })]
  const capped = await reading({ txs: big, tip: 28605404, balances: { [USDC]: 4n * loan }, fin: rujiFin(), codes }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  const own = capped.ownFunds!.own.get(USDC) ?? 0n
  assert.ok(own >= 2n * loan && own <= (2n * loan * 105n) / 100n + 1n, String(own))
}))

// ---- OMK row 11a: a streaming swap of secured BTC, partly filled (its last sub-swap failed), the rest never left the account. ----------

const STREAM_TX = 'A6'.repeat(32)
const endBlock = (type: string, pairs: Array<[string, string]>): TxEvent => ({ type, attributes: [...pairs, ['mode', 'EndBlock']].map(([key, value]) => ({ key, value })) })
/** One sub-swap of the streaming swap: the swap queue takes `amount` secured BTC from the account in EndBlock, and THORNode records the sub-swap (its own coin only). */
const subSwap = (amount: string): TxEvent[] => [
  endBlock('coin_spent', [['spender', ACCOUNT], ['amount', `${amount}btc-btc`]]),
  endBlock('transfer', [['recipient', THORCHAIN_MODULE], ['sender', ACCOUNT], ['amount', `${amount}btc-btc`]]),
  endBlock('swap', [['pool', 'BTC.BTC'], ['emit_asset', '0 THOR.RUNE'], ['streaming_swap_quantity', '3'], ['id', STREAM_TX], ['chain', 'THOR'], ['from', ACCOUNT],
    ['to', ASGARD], ['coin', `${amount} BTC-BTC`], ['memo', `=:THOR.RUNE:${ACCOUNT}:0/1/3`]]),
]
/**
 * The streaming swap's end (manager_swap_queue_current.go): the output paid in one outbound, the partial refund of `deposit` less `in`
 * (`refund`: a secured asset is not sent back, it never left the account) and the `streaming_swap` record of the whole swap.
 */
const streamEnd = (params: { out: string; deposit: string; in: string; lastSwap?: string }): TxEvent[] => [
  ...(params.lastSwap ? subSwap(params.lastSwap) : []),
  endBlock('transfer', [['recipient', ACCOUNT], ['sender', ASGARD], ['amount', `${params.out}rune`]]),
  endBlock('outbound', [['in_tx_id', STREAM_TX], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', ASGARD], ['to', ACCOUNT], ['coin', `${params.out} THOR.RUNE`],
    ['memo', `OUT:${STREAM_TX}`]]),
  ...(BigInt(params.deposit) > BigInt(params.in) ? [endBlock('refund', [['code', '108'], ['reason', 'streaming partial-refund'], ['id', STREAM_TX], ['chain', 'THOR'],
    ['from', ACCOUNT], ['to', ASGARD], ['coin', `${BigInt(params.deposit) - BigInt(params.in)} BTC-BTC`], ['memo', `=:THOR.RUNE:${ACCOUNT}:0/1/3`]])] : []),
  endBlock('streaming_swap', [['tx_id', STREAM_TX], ['interval', '1'], ['quantity', '3'], ['count', '3'], ['last_height', '28605104'],
    ['deposit', `${params.deposit} BTC-BTC`], ['in', `${params.in} BTC-BTC`], ['out', `${params.out} THOR.RUNE`], ['failed_swaps', params.lastSwap ? '' : '3'], ['failed_swap_reasons', '']]),
]
const streamCall = callOf(28605102, STREAM_TX, 1, [], [{ thorchain_deposit: { denom: 'btc-btc', amount: '600000', memo: `=:THOR.RUNE:${ACCOUNT}:0/1/3` } }])
const streamTxs = [CREATED, fundOf(28605100, 'F1'.repeat(32), 'btc-btc', '600000'), streamCall]

test('OMK row 11a: a streaming swap of the account\'s own secured BTC, partly filled (the last sub-swap failed): the output is own against all its sub-swaps took, and the BTC that never left is own (leaf granted)', async () => withStrict(async () => {
  // 600,000 sats in three sub-swaps: two take 200,000 each, the third fails, so 400,000 were sold for 500 RUNE (under their market value of
  // 505.8 RUNE at BTC.BTC's depths) and 200,000 stay in the account (THORNode refunds no secured asset: it was never withdrawn).
  const blocks = { 28605102: subSwap('200000'), 28605103: subSwap('200000'), 28605104: streamEnd({ out: '50000000000', deposit: '600000', in: '400000' }) }
  const balances = { rune: 50_000_000_000n, 'btc-btc': 200_000n }
  const { accounting, sources } = reading({ txs: streamTxs, tip: 28605106, balances, blocks })
  const payout = (await sources.fundingSources.sources(ACCOUNT)).flow.events.find(item => item.kind === 'payout')
  // THORNode's record of the inbound (the partial refund names the account) and its whole input (`streaming_swap`: `in`), not the refund's coin.
  assert.deepEqual(payout && payout.senders, [{ kind: 'own', inTx: STREAM_TX, input: [{ denoms: ['btc-btc'], amount: 400_000n }] }])
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(result.ownFunds!.swapRunning, false)
  assert.deepEqual(ownOf(result), { rune: 50_000_000_000n, 'btc-btc': 200_000n })
  assert.deepEqual(ownLeaf(result, [['rune', 50_000_000_000n], ['btc-btc', 200_000n]]), { granted: true })
  // Fully filled in three sub-swaps (the last record names only its own 200,000): the output of all 600,000 is own as well.
  const full = { 28605102: subSwap('200000'), 28605103: subSwap('200000'), 28605104: streamEnd({ out: '75000000000', deposit: '600000', in: '600000', lastSwap: '200000' }) }
  const filled = await reading({ txs: streamTxs, tip: 28605106, balances: { rune: 75_000_000_000n }, blocks: full }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.deepEqual(ownOf(filled), { rune: 75_000_000_000n })
  assert.deepEqual(ownLeaf(filled, [['rune', 75_000_000_000n]]), { granted: true })
}))

/** OWNFUNDS-MADE-UNITS ROUND 5 (docs/ownfunds-made-units.md 1.12): a contract of the account's choice, paid `pay` and paying `got` in an own call. */
const APPS = [0x71, 0x72, 0x73].map(seed => toBech32('thor', new Uint8Array(32).fill(seed)))
const hashOf = (n: number) => n.toString(16).toUpperCase().padStart(64, '0')
const appCall = (height: number, n: number, app: string, pay: [bigint, string], got: [bigint, string]): MainnetTx => callOf(height, hashOf(n), n, [
  transfer(ACCOUNT, app, `${pay[0]}${pay[1]}`), event('execute', [['_contract_address', app]]), event('wasm', [['_contract_address', app], ['action', 'go']]),
  transfer(app, ACCOUNT, `${got[0]}${got[1]}`),
], [execute(app, { go: {} }, [{ denom: pay[1], amount: pay[0].toString() }])])

test('OWNFUNDS-MADE-UNITS ROUND 5 L end to end (ownFunds.ts:661): USDC to btc and back k times at the market, BTC up 5 %, each old rate taken again at the attacker\'s contracts: own ends at the principal, 200 % of it and the tolerance', async () => withStrict(async () => {
  const usdc = 100_000_000_000n
  const figures: Record<number, bigint> = {}
  for (const k of [1, 10, 60]) {
    const txs: MainnetTx[] = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, usdc.toString())]
    let n = 1
    let height = 28605102
    let balance = usdc
    for (let i = 0; i < k; i++) {
      const btc = worth(balance, USDC_POOL, BTC_POOL)
      txs.push(appCall(height++, n++, APPS[0], [balance, USDC], [btc, 'btc-btc']))
      const back = worth(btc, BTC_POOL, USDC_POOL)
      txs.push(appCall(height++, n++, APPS[1], [btc, 'btc-btc'], [back, USDC]))
      balance = back
    }
    // BTC up 5 %: USDC paid to the second contract at the old rate, the btc sold at the market of the new hour at a third.
    height = 28607000
    const moved = movedBtc(1_050n)
    for (let left = balance * BigInt(k); left > 20_000n;) {
      const part = balance < left ? balance : left
      const btc = worth(part, USDC_POOL, BTC_POOL) - 1n
      txs.push(appCall(height++, n++, APPS[1], [part, USDC], [btc, 'btc-btc']))
      const out = worth(btc, moved, USDC_POOL)
      txs.push(appCall(height++, n++, APPS[2], [btc, 'btc-btc'], [out, USDC]))
      balance += out - part
      left -= part
    }
    const result = await reading({ txs, tip: height + 4, balances: { [USDC]: balance }, poolsAt: btcMovedAt(1_050n) }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    const own = result.ownFunds!.own.get(USDC) ?? 0n
    figures[k] = own
    assert.ok(own <= 3n * usdc + usdc / 20n + usdc / 1_000n, `k ${k}: ${own}`)
    // Within the budget the old rate is the account's, as a loan's collateral after a move is (CR-2 S2); past it the rest waits.
    assert.equal(ownLeaf(result, [[USDC, balance]]).granted, k <= 10, `k ${k}, return of ${balance}`)
  }
  // Before: 104,999,794,392 / 149,997,883,064 / 399,978,595,230, all granted. Round 6 (docs/ownfunds-made-units.md 1.13 L, P): k 60 one unit less,
  // a link's units being plain units and the budgets keeping what they gave in the principal's coins.
  assert.deepEqual(figures, { 1: 104_999_794_392n, 10: 149_997_883_064n, 60: 304_994_956_100n })
}))

test('OWNFUNDS-MADE-UNITS ROUND 5 S end to end (ownFunds.ts:1784): own USDC lent to the Ghost vault and withdrawn k times and shielded, then a stranger\'s USDC lent and withdrawn: nothing of it is own', async () => withStrict(async () => {
  const units = 10_000_000n
  for (const k of [0, 1, 9, 30]) {
    const txs: MainnetTx[] = [CREATED, fundOf(28605100, 'F1'.repeat(32), USDC, units.toString())]
    let height = 28605102
    let n = 0
    for (let i = 0; i < k; i++) {
      txs.push(lendDeposit(height++, hashOf(++n), n, `${units}`, `${units}`))
      txs.push(lendWithdraw(height++, hashOf(++n), n, `${units}`, `${units}`))
    }
    txs.push(returnOf(height++, 'D3'.repeat(32), `${units}${USDC}`), { height: height++, index: 1, hash: 'E2'.repeat(32), events: [
      event('message', [['action', '/cosmos.bank.v1beta1.MsgSend'], ['sender', STRANGER], ['module', 'bank']]), transfer(STRANGER, ACCOUNT, `${units}${USDC}`)] })
    const at = (balances: Record<string, bigint>) => reading({ txs: [...txs], tip: height + 4, balances, contracts: GHOST_CONTRACTS }).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(ownOf(await at({ [USDC]: units })), {}, `k ${k}: landed`)
    txs.push(lendDeposit(height++, hashOf(++n), n, `${units}`, `${units}`))
    // Before: the share k / (k + 1) of the receipts, then of the USDC: 5,000,000 / 9,000,000 / 9,677,419 for k 1 / 9 / 30, granted.
    assert.deepEqual(ownOf(await at({ [RECEIPT]: units })), {}, `k ${k}: receipts`)
    txs.push(lendWithdraw(height++, hashOf(++n), n, `${units}`, `${units}`))
    assert.deepEqual(ownOf(await at({ [USDC]: units })), {}, `k ${k}: withdrawn`)
  }
}))
