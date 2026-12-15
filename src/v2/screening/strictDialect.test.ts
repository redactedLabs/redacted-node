import assert = require('node:assert/strict')
import test = require('node:test')
import { toUtf8 } from '@cosmjs/encoding'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { createRelayMetrics } from '../metrics'
import { attrs, createdEvent, executeEvent, EXECUTE, FakeTx, fakeTracingChain, messageEvent, signedByEvent, thor, transferEvent } from '../testing/fakeFundingChain'
import { FundingChain, parseIndexedTx, returnLeafOf, returnSlotInnerOf } from './fundingSources'
import { decidePendingReturn } from '../../hops/node/ownFunds'
import { DustPolicy } from './holdBack'
import { decideOwnFunds } from './ownFunds'
import { K_DIALECT, proxyDialect, STRICT_DIALECT, useProxyDialect } from './proxyDialect'
import { V2ScreeningRefusedError } from './errors'
import { Screener } from './screener'
import { CallTxSearch, callsOfTx, createSendersAccounting, createSendersSources } from './shieldSenders'
import { createThornodePrices, PoolDepth } from './thornodePrices'
import { emptySwapQueue } from './thornodeSwapQueue'

// The light node's own-funds accounting reading the HOPS Strict proxy's names (proxyDialect.ts): the same rules, other event and message
// names. Pass 14 (errata E-51, D1/D11): a Spending account funded by the Reserve (`hops_spend` kind `fund`) holds own value only with the
// owner's consent on the event (`consent` owner or create); a funding nobody consented to (`none`, under `account_funding = open`) is the
// foreign class `unconsented_funding`; a SLOW release or a queued payout is own only with `consent = owner`; a veto home never is; anyone
// else's payment and a Reserve payout that is no funding (a refund of a rejected return) stay foreign; the account's own calls are
// `account_call`/`agent_execute`. The events are as WP-C's freeze 3 proxy emits them: its `wasm` event names the message's action, and its
// own events arrive as `wasm-<name>` (wasmd's prefix) with the contract's address.

const proxy = thor(1, 32)
const account = thor(9, 32)
const relayer = thor(2)
const alice = thor(3)
const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }

const creation = (height: number): FakeTx => ({ height, events: [createdEvent(account), messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), signedByEvent(relayer)] })
/** The proxy pays the account: its `wasm` event (`wasm` attributes) and, when given, its own event `wasm-<name>`. */
const proxyPayout = (height: number, amount: string, wasm: Array<[string, string]>, own?: [string, Array<[string, string]>]): FakeTx => ({ height, events: [
  messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), { type: 'wasm', attributes: attrs([['_contract_address', proxy], ...wasm], 0) },
  ...(own ? [{ type: `wasm-${own[0]}`, attributes: attrs([['_contract_address', proxy], ...own[1]], 0) }] : []),
  transferEvent(account, proxy, amount, 0), signedByEvent(relayer)] })
/** A `fund` as WP-C's proxy writes it: `action: hops_private_action`, and `wasm-hops_spend` with `kind: fund` and (E-51) its `consent`. */
const spendOf = (kind: string, amount: string, consent?: 'owner' | 'create' | 'none'): [string, Array<[string, string]>] =>
  ['hops_spend', [['kind', kind], ['stmt', '1'], ['nullifiers', 'aa'.repeat(32)], ['cm_out', 'bb'.repeat(32)], ['denom', 'rune'], ['amount', amount.replace(/rune$/, '')],
    ['recipient', account], ['lane', 'instant'], ...(consent ? [['consent', consent] as [string, string]] : [])]]
const fund = (height: number, amount: string, consent: 'owner' | 'create' | 'none' = 'owner') =>
  proxyPayout(height, amount, [['action', 'hops_private_action']], spendOf('fund', amount, consent))
const bankSend = (height: number, from: string, amount: string): FakeTx =>
  ({ height, events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', from, 0), transferEvent(account, from, amount, 0), signedByEvent(from)] })

const screener: Screener = {
  async screen() { return { degraded: false } },
  async verdicts(targets) { return new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])) },
  async sameKeyFlags() { return new Set<string>() },
  async flags() { return { flags: [], unscreenable: false, unavailable: false } },
  mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
}
const noCalls: CallTxSearch = async () => ({ totalCount: 0, txs: [] })
/** A million RUNE (8 decimals): the depth of the tests' pools (ten times the floor a pool needed until 2026-11-10). */
const TEST_POOL_RUNE = 100_000_000_000_000n
const btcPool: PoolDepth = { asset: 'BTC.BTC', status: 'Available', balanceRune: TEST_POOL_RUNE, balanceAsset: TEST_POOL_RUNE / 90n }
const prices = createThornodePrices({ pools: { height: async () => 1_000, pools: async () => [btcPool] } })

const accountingOf = (chain: FundingChain, balances: Record<string, bigint>) => {
  const metrics = createRelayMetrics()
  const sources = createSendersSources({ rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', metrics, chain, callTxs: noCalls, swapQueue: emptySwapQueue })
  return createSendersAccounting({ screener, sources, proxyContract: proxy, dust: NO_DUST, metrics,
    ownFunds: { prices, balancesAt: async () => new Map(Object.entries(balances)) } })
}

const withStrict = async (run: () => Promise<void>) => {
  useProxyDialect(STRICT_DIALECT)
  try { await run() } finally { useProxyDialect(K_DIALECT) }
}

test('Strict dialect: a Spending account funded by the Reserve with its owner\'s consent (hops_spend kind fund, consent owner or create) holds own value; a payment from someone else stays foreign', async () => withStrict(async () => {
  assert.equal(proxyDialect().name, 'strict')
  const txs = [creation(10), fund(20, '1000rune', 'create'), fund(22, '500rune', 'owner'), bankSend(30, alice, '50rune')]
  const { chain } = fakeTracingChain({ txs, balances: { [account]: { rune: 1_550n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const result = await accountingOf(chain, { rune: 1_550n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(result.ownFunds!.own), { rune: 1_500n })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 1_500n }]), { granted: true })
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 1_550n }]),
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 1_500n }] })
}))

test('Strict dialect (E-51): a funding nobody consented to (consent none, under account_funding = open) is foreign, the class unconsented_funding, and never attested', async () => withStrict(async () => {
  const txs = [creation(10), fund(20, '1000rune', 'none')]
  const { chain } = fakeTracingChain({ txs, balances: { [account]: { rune: 1_000n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const result = await accountingOf(chain, { rune: 1_000n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(result.ownFunds!.own), {})
  assert.equal(result.ownFunds!.foreign.get('unconsented_funding'), 1)
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 1n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: 'rune', amount: 0n }] })
  // A fund event without any consent attribute (an older proxy, or a tampered feed) is no consent either.
  const bare = proxyPayout(40, '100rune', [['action', 'hops_private_action']], spendOf('fund', '100rune'))
  const unmarked = fakeTracingChain({ txs: [creation(10), bare], balances: { [account]: { rune: 100n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const read = await accountingOf(unmarked.chain, { rune: 100n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(read.ownFunds!.own), {})
  assert.equal(read.ownFunds!.foreign.get('unconsented_funding'), 1)
}))

test('Strict dialect (E-51): a Reserve payout that is no funding (a refund of a rejected return) is not own; slow_release and queue payouts are own only with consent owner; a veto home never', async () => withStrict(async () => {
  const refund = proxyPayout(20, '400rune', [['action', 'reject_pending_deposit']])
  const slow = proxyPayout(25, '300rune', [['action', 'slow_release']], spendOf('slow_release', '300rune', 'owner'))
  const queued = proxyPayout(28, '200rune', [['action', 'queue_release']],
    ['hops_queue_paid', [['item', '7'], ['recipient', account], ['denom', 'rune'], ['amount', '200'], ['paid', '200'], ['consent', 'owner']]])
  // A SLOW release of a request a stranger made to the account (`none`), a queued payout of a redirected item (`none`), a veto home (its
  // consent is always `none`; and even a tampered `owner` on it would not count): every one is third-party money.
  const strangersSlow = proxyPayout(30, '150rune', [['action', 'slow_release']], spendOf('slow_release', '150rune', 'none'))
  const redirected = proxyPayout(32, '120rune', [['action', 'queue_release']],
    ['hops_queue_paid', [['item', '8'], ['recipient', account], ['denom', 'rune'], ['amount', '120'], ['paid', '120'], ['consent', 'none']]])
  const vetoHome = proxyPayout(34, '110rune', [['action', 'veto']], spendOf('veto_home', '110rune', 'owner'))
  const txs = [creation(10), refund, slow, queued, strangersSlow, redirected, vetoHome]
  const { chain } = fakeTracingChain({ txs, balances: { [account]: { rune: 1_280n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const result = await accountingOf(chain, { rune: 1_280n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(result.ownFunds!.own), { rune: 500n })
  assert.equal(result.ownFunds!.foreign.get('reserve_withdrawal'), 4)
}))

/** One message of the proxy paying several credits: its `wasm` event, the payout events in order, then the bank sends in the same order. */
const proxyMessage = (height: number, action: string, payouts: Array<{ to: string; amount: string; event: [string, Array<[string, string]>] }>): FakeTx => ({ height, events: [
  messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', action]], 0) },
  ...payouts.map(({ event }) => ({ type: `wasm-${event[0]}`, attributes: attrs([['_contract_address', proxy], ...event[1]], 0) })),
  ...payouts.map(({ to, amount }) => transferEvent(to, proxy, amount, 0)), signedByEvent(relayer)] })
const paidOf = (item: string, to: string, amount: string, consent?: string): [string, Array<[string, string]>] =>
  ['hops_queue_paid', [['item', item], ['recipient', to], ['denom', 'rune'], ['amount', amount.replace(/rune$/, '')], ['paid', '1'], ...(consent ? [['consent', consent] as [string, string]] : [])]]
const spendTo = (to: string, kind: string, amount: string, consent: string): [string, Array<[string, string]>] =>
  ['hops_spend', spendOf(kind, amount, consent as 'owner')[1].map(([key, value]) => (key === 'recipient' ? [key, to] : [key, value]) as [string, string])]

test('Strict dialect (E-51, pass 14 review): the instalments of a queued fund { create } carry consent create and are own; an audit release (no consent) is not', async () => withStrict(async () => {
  const instalment = proxyMessage(30, 'queue_release', [{ to: account, amount: '600rune', event: paidOf('3', account, '600rune', 'create') }])
  const audit = proxyMessage(40, 'queue_audit_release', [{ to: account, amount: '70rune', event: ['hops_queue_paid', [['item', '4'], ['recipient', account], ['audit', 'true']]] }])
  const { chain } = fakeTracingChain({ txs: [creation(10), instalment, audit], balances: { [account]: { rune: 670n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const result = await accountingOf(chain, { rune: 670n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(result.ownFunds!.own), { rune: 600n })
  assert.equal(result.ownFunds!.foreign.get('reserve_withdrawal'), 1)
}))

test('Strict dialect (E-51, pass 14 review): consent is read per credit: a queue_release crank or a batch that pays a consented item next to an unconsented one counts only the consented credit as own', async () => withStrict(async () => {
  const other = thor(10, 32)
  // One crank: the account's own item (owner, 200), a stranger's item to the same account (none, 120), another account's own item (owner, 90).
  const crank = proxyMessage(30, 'queue_release', [
    { to: account, amount: '200rune', event: paidOf('1', account, '200rune', 'owner') },
    { to: other, amount: '90rune', event: paidOf('2', other, '90rune', 'owner') },
    { to: account, amount: '120rune', event: paidOf('3', account, '120rune', 'none') },
  ])
  // One batch: a stranger's unconsented fund (open, 150) before the owner's consented fund (300) of the same account.
  const batch = proxyMessage(40, 'submit_batch', [
    { to: account, amount: '150rune', event: spendTo(account, 'fund', '150rune', 'none') },
    { to: account, amount: '300rune', event: spendTo(account, 'fund', '300rune', 'owner') },
  ])
  // A crank that pays only a stranger's item to this account next to another account's consented item.
  const foreign = proxyMessage(50, 'queue_release', [
    { to: other, amount: '80rune', event: paidOf('5', other, '80rune', 'owner') },
    { to: account, amount: '60rune', event: paidOf('6', account, '60rune', 'none') },
  ])
  const { chain } = fakeTracingChain({ txs: [creation(10), crank, batch, foreign], balances: { [account]: { rune: 830n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const result = await accountingOf(chain, { rune: 830n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(result.ownFunds!.own), { rune: 500n })
  assert.equal(result.ownFunds!.foreign.get('reserve_withdrawal'), 2)
  assert.equal(result.ownFunds!.foreign.get('unconsented_funding'), 1)
  // A payout event whose coins did not move (a parked instalment) breaks the pairing: then a credit is own only if every payout to
  // the account in the message is.
  const parked = proxyMessage(30, 'queue_release', [{ to: account, amount: '200rune', event: paidOf('1', account, '200rune', 'owner') }])
  parked.events.splice(4, 0, { type: 'wasm-hops_queue_paid', attributes: attrs([['_contract_address', proxy], ...paidOf('9', account, '50rune', 'none')[1]], 0) })
  const unpaired = fakeTracingChain({ txs: [creation(10), parked], balances: { [account]: { rune: 200n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const read = await accountingOf(unpaired.chain, { rune: 200n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(read.ownFunds!.own), {})
}))

test('Strict dialect (E-67): a pending entry\'s refund (pending_deposit_refunded, cause evicted beside the action that evicted it) is never own value, and never makes a consented funding beside it read by order', async () => withStrict(async () => {
  const refundTo = (to: string, cause: string, amount: string): [string, Array<[string, string]>] =>
    ['pending_deposit_refunded', [['pending_id', '7'], ['kind', 'return'], ['cause', cause], ['source', to], ['amount', amount.replace(/rune$/, '')],
      ['inner', 'cc'.repeat(32)], ['cm', 'dd'.repeat(32)]]]
  // The owner's fund (consent owner, 300) takes the change commitment a pending return of this account held: that return (120) is
  // refunded to the account in the same message. Before E-67's reading the two transfers met one payout event, and every transfer
  // counted as the funding (420 own); now the message refunds the account, so neither is read by order: none is own.
  const evicting = proxyMessage(30, 'hops_private_action', [
    { to: account, amount: '120rune', event: refundTo(account, 'evicted', '120rune') },
    { to: account, amount: '300rune', event: spendTo(account, 'fund', '300rune', 'owner') },
  ])
  // A plain cancel's refund (alone in its message) stays foreign as before, and a consented funding elsewhere is own.
  const cancelled = proxyMessage(40, 'cancel_pending_deposit', [{ to: account, amount: '50rune', event: refundTo(account, 'cancelled', '50rune') }])
  const funded = fund(50, '200rune', 'owner')
  const { chain } = fakeTracingChain({ txs: [creation(10), evicting, cancelled, funded], balances: { [account]: { rune: 670n } }, proxy, subwallet: account,
    createdAt: { [account]: 10 } })
  const result = await accountingOf(chain, { rune: 670n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(result.ownFunds!.own), { rune: 200n })
  assert.equal(result.ownFunds!.foreign.get('reserve_withdrawal'), 3)
  // The refund's key names its cause; another account's refund in the message does not touch this account's pairing.
  const other = thor(10, 32)
  const beside = proxyMessage(60, 'hops_private_action', [
    { to: other, amount: '80rune', event: refundTo(other, 'evicted', '80rune') },
    { to: account, amount: '300rune', event: spendTo(account, 'fund', '300rune', 'owner') },
  ])
  const second = fakeTracingChain({ txs: [creation(10), beside], balances: { [account]: { rune: 300n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const read = await accountingOf(second.chain, { rune: 300n }).account(account, undefined, { ownFunds: true })
  assert.deepEqual(Object.fromEntries(read.ownFunds!.own), { rune: 300n })
}))

test('Strict dialect: K\'s names mean nothing to it, and Strict\'s nothing to K (each node reads its own proxy)', async () => {
  const kFunding = proxyPayout(20, '1000rune', [['action', 'reserve_transfer'], ['action_kind', '2']])
  const strictFunding = fund(20, '1000rune')
  const ownUnder = async (tx: FakeTx) => {
    const { chain } = fakeTracingChain({ txs: [creation(10), tx], balances: { [account]: { rune: 1_000n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
    return Object.fromEntries((await accountingOf(chain, { rune: 1_000n }).account(account, undefined, { ownFunds: true })).ownFunds!.own)
  }
  assert.deepEqual(await ownUnder(kFunding), { rune: 1_000n })
  assert.deepEqual(await ownUnder(strictFunding), {})
  await withStrict(async () => {
    assert.deepEqual(await ownUnder(strictFunding), { rune: 1_000n })
    assert.deepEqual(await ownUnder(kFunding), {})
  })
  // parseIndexedTx reads the proxy's own events (`wasm-hops_spend`) and their kind and consent (E-51) only under the Strict dialect.
  const event = { type: 'wasm-hops_spend', attributes: attrs([['_contract_address', proxy], ['kind', 'fund'], ['consent', 'owner']], 0) }
  assert.equal(parseIndexedTx([event]).scopes.get('0')?.wasm.has(`${proxy}#hops_spend#fund`) ?? false, false)
  await withStrict(async () => {
    const wasm = parseIndexedTx([event]).scopes.get('0')!.wasm
    assert.deepEqual([wasm.has(`${proxy}#hops_spend`), wasm.has(`${proxy}#hops_spend#fund`), wasm.has(`${proxy}#hops_spend#fund@owner`)], [true, true, true])
    const paid = { type: 'wasm-hops_queue_paid', attributes: attrs([['_contract_address', proxy], ['item', '1'], ['consent', 'none']], 0) }
    const paidWasm = parseIndexedTx([paid]).scopes.get('0')!.wasm
    assert.deepEqual([paidWasm.has(`${proxy}#hops_queue_paid`), paidWasm.has(`${proxy}#hops_queue_paid@none`), paidWasm.has(`${proxy}#hops_queue_paid@owner`)], [true, true, false])
    // A consent value the proxy never writes is recorded as no consent.
    const odd = { type: 'wasm-hops_spend', attributes: attrs([['_contract_address', proxy], ['kind', 'fund'], ['consent', 'OWNER']], 0) }
    assert.equal([...parseIndexedTx([odd]).scopes.get('0')!.wasm].some(key => key.includes('@')), false)
  })
})

test('Strict dialect: the account\'s own calls and returns are read from account_call, agent_execute and return', async () => withStrict(async () => {
  const bytesOf = (message: unknown) => TxRaw.encode(TxRaw.fromPartial({ bodyBytes: TxBody.encode(TxBody.fromPartial({ messages: [{
    typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
    value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ sender: relayer, contract: proxy, msg: toUtf8(JSON.stringify(message)), funds: [] })).finish(),
  }] })).finish() })).finish()
  const accountOf = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const swap = { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: `=:BTC.BTC:${account}` } }
  const call = callsOfTx(bytesOf({ account_call: { account, nonce: 1, key: 'full', calls: [swap], relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: 'x' } }), proxy, accountOf)!
  assert.deepEqual([[...call.subwallets], call.deposits.map(item => item.amount)], [[account], [100n]])
  const agent = callsOfTx(bytesOf({ agent_execute: { account, delegation_id: 0, nonce: 0, calls: [{ bank_send: { to_address: alice, amount: [] } }] } }), proxy, accountOf)!
  assert.deepEqual([...agent.subwallets], [account])
  const returned = callsOfTx(bytesOf({ return: { account, nonce: 2, slots: [] } }), proxy, accountOf)!
  assert.deepEqual([...returned.subwallets], [account])
  // K's message names are another proxy's: they run no account here.
  assert.deepEqual([...callsOfTx(bytesOf({ call_subwallet: { subwallet: account, calls: [] } }), proxy, accountOf)!.subwallets], [])
  await assert.rejects(Promise.reject(new V2ScreeningRefusedError('unscreenable')), V2ScreeningRefusedError)
}))

// REVIEW1-node (X1 after a standing order): each debit of the account to the Reserve carries the node leaf its return went in on, as the
// proxy's `hops_return` event names it (`leaf`: own, screened, none), for the own-return admitter to tell a later return that went in at
// once as own from one whose coins the node screened or that waits its window. The K dialect names none; nor does a message without it.
test('Strict dialect (REVIEW1-node): each return debit carries its hops_return leaf (own, screened, none); K and a bare return carry none', async () => withStrict(async () => {
  const returnOf = (height: number, amount: string, leaf?: 'own' | 'screened' | 'none'): FakeTx => ({ height, events: [
    messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'return']], 0) },
    { type: 'wasm-hops_return', attributes: attrs([['_contract_address', proxy], ['account', account], ['own_funds', String(leaf === 'own')],
      ...(leaf ? [['leaf', leaf] as [string, string]] : []), ['pending', String(leaf === 'none')]], 0) },
    executeEvent(account, 0), transferEvent(proxy, account, amount, 0), signedByEvent(relayer)] })
  const txs = [creation(10), fund(20, '1000rune', 'create'), returnOf(30, '100rune', 'own'), returnOf(31, '200rune', 'screened'), returnOf(32, '300rune', 'none'),
    returnOf(33, '50rune')]
  const { chain } = fakeTracingChain({ txs, balances: { [account]: { rune: 350n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
  const result = await accountingOf(chain, { rune: 350n }).account(account, undefined, { ownFunds: true, returnDebits: true })
  assert.equal(result.ownFunds!.consistent, true)
  assert.deepEqual(result.ownFunds!.reserveDebits!.map(debit => [debit.height, debit.amount, debit.fromOwn, debit.leaf]),
    [[30, 100n, 100n, 'own'], [31, 200n, 200n, 'screened'], [32, 300n, 300n, 'none'], [33, 50n, 50n, undefined]])
  // The parser's record of one message: exactly one leaf named, or none.
  const parsed = parseIndexedTx(returnOf(40, '1rune', 'own').events)
  assert.equal(returnLeafOf(parsed.scopes.get('0')!.wasm, proxy), 'own')
  assert.equal(returnLeafOf(new Set([`${proxy}#hops_return#own`, `${proxy}#hops_return#none`]), proxy), undefined)
  assert.equal(returnLeafOf(new Set([`${proxy}#hops_return#own`]), thor(5, 32)), undefined)
}))

// FU-N8 (FINAL-FIX L1 residual): a return of two slots of one amount in one block, the first wholly own and the second partly a stranger's
// money. The proxy's `hops_return` event names the slots in order (`slot` `k:inner:denom:amount`) and pulls them from the account in that
// order, one transfer each; the pending entry of each slot names its inner. The reading now pairs each debit with its slot, so the own slot is
// admitted on its own; before, neither was (the reading could not tell which debit was the entry's), and the own slot waited max(R, D).
test('FU-N8: each return debit names its slot (the hops_return event\'s slots in transfer order): the own one of two same-amount slots is own, the other not', async () => withStrict(async () => {
  const [innerA, innerB] = ['a1'.repeat(32), 'b2'.repeat(32)]
  const twoSlots = (height: number, slots: Array<[string, string]>, transfers = slots.length): FakeTx => ({ height, events: [
    messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'return']], 0) },
    { type: 'wasm-hops_return', attributes: attrs([['_contract_address', proxy], ['account', account], ['own_funds', 'false'], ['leaf', 'none'], ['pending', 'true'],
      ['release_height', String(height + 1_200)], ...slots.map(([inner, amount], k) => ['slot', `${k}:${inner}:rune:${amount}`] as [string, string])], 0) },
    executeEvent(account, 0), ...slots.slice(0, transfers).map(([, amount]) => transferEvent(proxy, account, `${amount}rune`, 0)), signedByEvent(relayer)] })
  const readingOf = async (tx: FakeTx) => {
    const txs = [creation(10), fund(20, '50rune', 'create'), bankSend(25, alice, '30rune'), tx]
    const { chain } = fakeTracingChain({ txs, balances: { [account]: { rune: 0n } }, proxy, subwallet: account, createdAt: { [account]: 10 } })
    const result = await accountingOf(chain, { rune: 0n }).account(account, undefined, { ownFunds: true, returnDebits: true })
    return { height: 1_000, consistent: result.ownFunds!.consistent!, debits: result.ownFunds!.reserveDebits! }
  }
  const reading = await readingOf(twoSlots(30, [[innerA, '40'], [innerB, '40']]))
  assert.equal(reading.consistent, true)
  assert.deepEqual(reading.debits.map(debit => [debit.amount, debit.fromOwn, debit.leaf, debit.inner]), [[40n, 40n, 'none', innerA], [40n, 10n, 'none', innerB]])
  const entry = { height: 30, denom: 'rune', amount: 40n }
  assert.deepEqual(decidePendingReturn(reading, { ...entry, inner: innerA }, proxy), { own: true })
  assert.deepEqual(decidePendingReturn(reading, { ...entry, inner: innerB }, proxy), { own: false, kind: 'not_own_funds' })
  // Without the slot's name (an entry read without it), as before: neither (the reading cannot tell which debit is the entry's).
  assert.deepEqual(decidePendingReturn(reading, entry, proxy), { own: false, kind: 'not_own_funds' })
  // The slots and the transfers must pair one to one: where they do not, no debit names a slot, and the rule is the amount's as before.
  const parsed = parseIndexedTx(twoSlots(31, [[innerA, '40'], [innerB, '40']], 1).events)
  assert.equal(returnSlotInnerOf(parsed.scopes.get('0')!.wasm, proxy, 0, 1), undefined)
  assert.equal(returnSlotInnerOf(parsed.scopes.get('0')!.wasm, proxy, 1, 2), innerB)
  // The K dialect writes no slots.
  useProxyDialect(K_DIALECT)
  try { assert.equal([...parseIndexedTx(twoSlots(32, [[innerA, '40']]).events).scopes.get('0')!.wasm].some(key => key.includes('#slot#')), false) }
  finally { useProxyDialect(STRICT_DIALECT) }
}))

// Owner 2026-11-09 (live): a funding and its call relayed as one transaction ([verify, fund, account_call]) made the account's own-funds
// reading answer "unknown" (screening.senders.swap.unreadable) for two days of blocks: the `verify` goes to the verifier contract, and a
// message of another contract was never read. The deployment's verifiers are read now; nothing else of another contract is.
test('Strict dialect: a verifier\'s verify beside the account\'s call leaves the transaction readable; any other message of another contract does not', async () => withStrict(async () => {
  const verifier = thor(7, 32)
  const other = thor(8, 32)
  const execute = (contract: string, message: unknown, funds: Array<{ denom: string; amount: string }> = []) => ({
    typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
    value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ sender: relayer, contract, msg: toUtf8(JSON.stringify(message)), funds })).finish(),
  })
  const tx = (...messages: ReturnType<typeof execute>[]) => TxRaw.encode(TxRaw.fromPartial({ bodyBytes: TxBody.encode(TxBody.fromPartial({ messages })).finish() })).finish()
  const accountOf = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const swap = { thorchain_deposit: { denom: 'avax-avax', asset: { chain: 'AVAX', symbol: 'AVAX', ticker: 'AVAX', secured: true }, amount: '6752248', memo: `=:LTC-LTC:${account}` } }
  const verify = { verify: { vk_id: 1, public_inputs: 'aa', proof: 'bb', consumer: proxy } }
  const fund = { fund: { account, denom: 'avax-avax', amount: '6752248', create: null } }
  const call = { account_call: { account, nonce: 1, key: 'full', calls: [swap], relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: 'x' } }
  const inert = new Set([verifier])
  // as relayed: the verifier's receipt, the funding, the call
  const read = callsOfTx(tx(execute(verifier, verify), execute(proxy, fund), execute(proxy, call)), proxy, accountOf, inert)!
  assert.deepEqual([[...read.subwallets], read.deposits.map(item => [item.denom, item.amount]), read.contracts], [[account], [['avax-avax', 6752248n]], false])
  // a node that does not know the verifier (its configuration could not be read), and the reading as it was: not read
  assert.equal(callsOfTx(tx(execute(verifier, verify), execute(proxy, fund), execute(proxy, call)), proxy, accountOf), undefined)
  assert.equal(callsOfTx(tx(execute(verifier, verify), execute(proxy, call)), proxy, accountOf, new Set([other])), undefined)
  // only a receipt for this proxy, without coins, and only `verify`
  assert.equal(callsOfTx(tx(execute(verifier, { verify: { ...verify.verify, consumer: other } }), execute(proxy, call)), proxy, accountOf, inert), undefined)
  assert.equal(callsOfTx(tx(execute(verifier, verify, [{ denom: 'rune', amount: '1' }]), execute(proxy, call)), proxy, accountOf, inert), undefined)
  assert.equal(callsOfTx(tx(execute(verifier, { anything: {} }), execute(proxy, call)), proxy, accountOf, inert), undefined)
  assert.equal(callsOfTx(tx(execute(verifier, { verify: verify.verify, more: {} }), execute(proxy, call)), proxy, accountOf, inert), undefined)
  // another contract's message is never read, whatever it is called
  assert.equal(callsOfTx(tx(execute(other, verify), execute(proxy, call)), proxy, accountOf, inert), undefined)
}))
