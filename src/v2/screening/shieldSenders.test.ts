import assert = require('node:assert/strict')
import test = require('node:test')
import { toUtf8 } from '@cosmjs/encoding'
import { MsgExec } from 'cosmjs-types/cosmos/authz/v1beta1/tx'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { createRelayMetrics } from '../metrics'
import { createPendingEvidence } from '../node/rejectVotes'
import { PendingDeposit } from '../node/contract'
import {
  attrs, createdEvent, executeEvent, EXECUTE, FakeTx, fakeTracingChain, messageEvent, signedByEvent, thor, transferEvent,
} from '../testing/fakeFundingChain'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { V2HistoryNotIndexedError, V2NodeLightError, V2ScreeningInProgressError, V2ScreeningRefusedError, V2ScreeningUnavailableError, V2ShieldHeldBackError } from './errors'
import { CheckpointStore, FundingChain, FundingSourcesAnswerTooLargeError, fundingSourceReader, moduleAccount, PriceReference, TxEvent } from './fundingSources'
import { createLedgerStore } from './ledgerStore'
import { DustPolicy, sourceKey } from './holdBack'
import { createRelayScreening, ShieldAccountingResult } from './relayScreening'
import { FlagEvidence, Screener, ScreeningTarget } from './screener'
import {
  CallTx, CallTxSearch, callsOfTx, createEndedSwapStore, createSendersAccounting, createSendersSources, EndedSwapStore, SENDERS_MAX_CALL_TXS,
  SENDERS_MAX_REFUND_READS, SENDERS_MAX_SWAP_CHECKS, SENDERS_SWAP_WINDOW_BLOCKS,
} from './shieldSenders'
import { sameKeyTwinsOf, twinKey } from './twins'
import { decideOwnFunds } from './ownFunds'
import { createOwnFundsShadow, OwnFundsShadow, SHADOW_MAX_IN_FLIGHT } from './ownFundsShadow'
import { createAgreeingCallTxSearch, createAgreeingChain } from './agreeingSources'
import { createThornodePrices, PoolDepth } from './thornodePrices'
import { createSwapQueue, emptySwapQueue, SwapQueue, ThornodeStreamingSwap, ThornodeSwap, ThornodeSwapQueries } from './thornodeSwapQueue'

// The shield screening of a light node with a tracing RPC (shieldSenders.ts): the full node's accounting on a reading without Midgard. What a
// listed or unscreenable sender paid is held back, with what it was converted into, and the rest returns; a history the RPC does not cover is
// unavailable for the shielded account and held back for one it follows; a swap still running holds back the coin it may take.

const proxy = thor(1, 32)
const subwallet = thor(9, 32)
const relayer = thor(2)
const alice = thor(3)
const carol = thor(4)
const validator = thor(40)
const asgard = moduleAccount('asgard')
const btcSender = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }

const txId = (seed: number) => seed.toString(16).toUpperCase().padStart(64, '0')
/** The fake index answers in the order it is given, as an index answers in chain order. */
const inOrder = (txs: FakeTx[]): FakeTx[] => [...txs].sort((a, b) => a.height - b.height)
const creation = (wallet: string, height: number): FakeTx => ({ height, events: [createdEvent(wallet), messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), signedByEvent(relayer)] })
const reserveFunding = (height: number, to: string, amount: string): FakeTx =>
  ({ height, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), transferEvent(to, proxy, amount, 0), signedByEvent(relayer)] })
const bankSend = (height: number, from: string, to: string, amount: string): FakeTx =>
  ({ height, events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', from, 0), transferEvent(to, from, amount, 0), signedByEvent(from)] })
const relayedSend = (height: number, from: string, to: string, amount: string): FakeTx =>
  ({ height, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), executeEvent(from, 0), transferEvent(to, from, amount, 0), signedByEvent(relayer)] })
/** An observed Layer-1 inbound that mints a secured asset to `to` (THORNode's `secured_asset_deposit` names the Layer-1 sender). */
const securedDeposit = (height: number, to: string, amount: string, asset: string, sender: string): FakeTx => ({ height, events: [
  messageEvent('/types.MsgObservedTxQuorum', validator, 0), transferEvent(to, asgard, `${amount}${asset.toLowerCase().replace('.', '-')}`, 0),
  { type: 'secured_asset_deposit', attributes: attrs([['amount', amount], ['asset', asset], ['rune_address', to], ['asset_address', sender], ['tx_id', txId(height)]], 0) },
  signedByEvent(validator)] })
/** A payout inside a protocol message that no record names (nobody can be named for it). */
const unattributed = (height: number, to: string, amount: string): FakeTx =>
  ({ height, events: [messageEvent('/types.MsgNetworkFee', validator, 0), transferEvent(to, thor(41), amount, 0), signedByEvent(validator)] })
/** THORChain's module that takes a secured coin for a swap in EndBlock, and a block's own transfer (EndBlock unless said otherwise). */
const thorchainModule = moduleAccount('thorchain')
const blockTransfer = (recipient: string, sender: string, amount: string, mode = 'EndBlock'): TxEvent =>
  ({ type: 'transfer', attributes: attrs([['recipient', recipient], ['sender', sender], ['amount', amount], ['mode', mode]]) })
/**
 * THORChain paying `to` in a block's own events, as THORNode records it: the inbound's own record (a `swap` naming its sender), the credit,
 * and the `outbound` naming the inbound transaction.
 */
const paidOut = (params: { to: string; amount: string; asset: string; inTxId: string; from: string; chain?: string; input?: string }): TxEvent[] => {
  const units = /^(\d+)/.exec(params.amount)![1]
  return [
    { type: 'swap', attributes: attrs([['pool', 'BTC.BTC'], ['id', params.inTxId], ['chain', params.chain ?? 'THOR'], ['from', params.from], ['to', params.to],
      ['coin', params.input ?? `1 ${params.asset}`], ['memo', '=:x'], ['mode', 'EndBlock']]) },
    { type: 'transfer', attributes: attrs([['recipient', params.to], ['sender', asgard], ['amount', params.amount], ['mode', 'EndBlock']]) },
    { type: 'outbound', attributes: attrs([['in_tx_id', params.inTxId], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', asgard], ['to', params.to],
      ['coin', `${units} ${params.asset}`], ['memo', `OUT:${params.inTxId}`], ['mode', 'EndBlock']]) },
  ]
}
/** The relayed shield: the sub-wallet's coins go to the proxy in a `shield_from_subwallet`. */
const shieldTx = (height: number, from: string, amount: string): FakeTx => ({ height, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0),
  { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'shield_from_subwallet']], 0) }, executeEvent(from, 0),
  transferEvent(proxy, from, amount, 0), signedByEvent(relayer)] })

/** A screener over a table of verdicts (clean unless listed) and of listed twins, recording what it was asked. */
const screenerWith = (listed: Record<string, 'flagged' | 'unscreenable'> = {}, listedTwins: ReadonlySet<string> = new Set()) => {
  const asked: string[] = []
  const verdictOf = (target: { address: string; chain: string }) => listed[sourceKey(target)] ?? 'clean'
  const screener: Screener = {
    async screen(targets) {
      if (targets.some(target => verdictOf(target) === 'flagged')) throw new V2ScreeningRefusedError('flagged')
      return { degraded: false }
    },
    async verdicts(targets) {
      for (const target of targets) asked.push(`${target.purpose} ${sourceKey(target)}`)
      return new Map(targets.map(target => [sourceKey(target), verdictOf(target)]))
    },
    async sameKeyFlags(twins) { return new Set(twins.map(twinKey).filter(key => listedTwins.has(key))) },
    async flags(targets: ScreeningTarget[]) {
      const flags: FlagEvidence[] = targets.filter(target => verdictOf(target) === 'flagged')
        .map(target => ({ address: target.address, chain: target.chain, purposes: [target.purpose], basis: 'ozone_snapshot' as const, reference: 'test' }))
      return { flags, unscreenable: false, unavailable: false }
    },
    mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
    describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
  }
  return { screener, asked }
}

/** A sub-wallet's own call, as its transaction's bytes carry it (what the swap rule reads), and the sub-wallets it ran. */
type Call = { height: number; hash: string; code?: number; runs: string[]; bytes: Uint8Array }
const executeAny = (contract: string, message: unknown) => ({
  typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
  value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ sender: relayer, contract, msg: toUtf8(JSON.stringify(message)), funds: [] })).finish(),
})
const bodyOf = (messages: Array<{ typeUrl: string; value: Uint8Array }>) =>
  TxRaw.encode(TxRaw.fromPartial({ bodyBytes: TxBody.encode(TxBody.fromPartial({ messages })).finish() })).finish()
const deposit = (denom: string, amount: string, memo: string, secured = true) => ({ thorchain_deposit: {
  denom, asset: secured ? { chain: denom.split('-')[0].toUpperCase(), symbol: denom.split('-')[1].toUpperCase(), ticker: denom.split('-')[1].toUpperCase(), secured: true }
    : { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount, memo } })
const callOf = (wallet: string, calls: unknown[]) => ({ call_subwallet: { subwallet: wallet, calls, root: '0'.repeat(63) + '1', nullifier: '0'.repeat(63) + '2' } })
const call = (height: number, seed: number, calls: unknown[], wallet = subwallet): Call =>
  ({ height, hash: txId(seed), runs: [wallet], bytes: bodyOf([executeAny(proxy, callOf(wallet, calls))]) })
const callSearch = (calls: Call[], log: string[] = []): CallTxSearch => async (query, page, perPage) => {
  log.push(query)
  const parsed = /^execute\._contract_address='([^']+)' AND tx\.height>(\d+) AND tx\.height<=(\d+)$/.exec(query)
  if (!parsed) throw new Error(query)
  const found = calls.filter(tx => tx.runs.includes(parsed[1]) && tx.height > Number(parsed[2]) && tx.height <= Number(parsed[3]))
    .sort((a, b) => a.height - b.height)
  return {
    totalCount: found.length,
    txs: found.slice((page - 1) * perPage, page * perPage).map((tx): CallTx => ({ height: tx.height, hash: tx.hash, code: tx.code ?? 0, bytes: tx.bytes })),
  }
}
/** The chain's records that end a swap, naming its inbound (THORNode `outbound.in_tx_id`), in a block's own events. */
const swapEnd = (id: string): TxEvent[] => [{ type: 'outbound', attributes: attrs([['in_tx_id', id], ['mode', 'EndBlock']]) }]

const accountingOf = (chain: FundingChain, options: {
  calls?: Call[]; listed?: Record<string, 'flagged' | 'unscreenable'>; listedTwins?: ReadonlySet<string>; dust?: DustPolicy
  maxSubwallets?: number; maxTransactions?: number; callLog?: string[]
  /** The deployment's verifier contracts (callsOfTx: their `verify` beside a call leaves the transaction readable). */
  inert?: ReadonlySet<string>
  /** The persistent own-funds index (ledgerStore.ts). */
  checkpoints?: CheckpointStore
  /** K-N2: the swaps known to have ended, across restarts. */
  endedSwaps?: EndedSwapStore
  /** REVIEW2-node H1: THORNode's own swap queue at the reading's height (none queued unless given). */
  swapQueue?: SwapQueue
  /**
   * Own funds (a light node on a tracing RPC it can trust for them): REDACTED_RPC's balances, THORNode's prices (`prices`, default: btc-btc at
   * 90 RUNE units per unit at every bucket end), the shadow, and a second tracing RPC that must agree (`second`, `own_funds_rpc: "agreeing"`).
   */
  ownFunds?: {
    balancesAt(address: string, height: number): Promise<ReadonlyMap<string, bigint>>; shadow?: OwnFundsShadow; prices?: PriceReference
    second?: { chain: FundingChain; calls?: Call[] }
  }
} = {}) => {
  const { screener, asked } = screenerWith(options.listed, options.listedTwins)
  const metrics = createRelayMetrics()
  const lines: string[] = []
  const common = {
    rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', metrics,
    ...(options.maxSubwallets !== undefined ? { maxSubwallets: options.maxSubwallets } : {}),
    ...(options.maxTransactions !== undefined ? { maxTransactions: options.maxTransactions } : {}),
  }
  const swapQueue = options.swapQueue ?? emptySwapQueue
  const sources = createSendersSources({ ...common, chain, callTxs: callSearch(options.calls ?? [], options.callLog), swapQueue,
    ...(options.checkpoints ? { checkpoints: options.checkpoints } : {}) })
  const second = options.ownFunds?.second
  const hooks = { metrics, log: (line: string) => lines.push(line), sources: 'own_funds_rpcs' as const }
  const ownSources = second ? createSendersSources({ ...common, chain: createAgreeingChain([chain, second.chain], hooks), swapQueue,
    callTxs: createAgreeingCallTxSearch([callSearch(options.calls ?? []), callSearch(second.calls ?? options.calls ?? [])], hooks) }) : undefined
  const accounting = createSendersAccounting({ screener, sources, proxyContract: proxy, dust: options.dust ?? NO_DUST, metrics,
    ...(options.inert ? { inertContracts: async () => options.inert! } : {}),
    ...(options.endedSwaps ? { endedSwaps: options.endedSwaps } : {}),
    ...(options.ownFunds ? { ownFunds: {
      balancesAt: options.ownFunds.balancesAt, prices: options.ownFunds.prices ?? thornodeAt(() => [btcPool(90n)]),
      ...(options.ownFunds.shadow ? { shadow: options.ownFunds.shadow } : {}), ...(ownSources ? { sources: ownSources } : {}),
    } } : {}) })
  return { accounting, screener, asked, metrics, sources, lines }
}
const coinsOf = (result: ShieldAccountingResult) => Object.fromEntries([...result.coins.values()].map(coin => [coin.denom,
  { shieldable: coin.shieldable, reasons: Object.fromEntries(coin.reasons) }]))
const DUST: DustPolicy = { maxCredit: 1_000n, maxPerWindow: 10_000n, windowBlocks: 14_400 }

const history: FakeTx[] = [
  creation(subwallet, 10),
  reserveFunding(20, subwallet, '1000rune'),
  bankSend(30, alice, subwallet, '50rune'),
  securedDeposit(40, subwallet, '70', 'BTC.BTC', btcSender),
]
const balances = { [subwallet]: { rune: 1_050n, 'btc-btc': 70n } }
const shieldMessage = (amount: { denom: string; amount: string }, extra: Record<string, unknown> = {}) =>
  [{ shield_from_subwallet: { subwallet, amount, ...extra } }]

test('a clean history: who paid the Spending account is screened, the Reserve and its own actions are not; all of it returns', async () => {
  const { chain } = fakeTracingChain({ txs: history, balances, proxy, subwallet, createdAt: { [subwallet]: 10 } })
  const { accounting, asked } = accountingOf(chain)
  assert.equal(accounting.basis, 'senders')
  const result = await accounting.account(subwallet)
  assert.deepEqual(coinsOf(result), { 'btc-btc': { shieldable: 70n, reasons: {} }, rune: { shieldable: 1_050n, reasons: {} } })
  assert.deepEqual([result.height, result.flaggedSources, result.deficits], [998, [], 0])
  // The sub-wallet itself, then the bank send's sender and the secured deposit's Layer-1 sender (the full node's purposes); never the proxy.
  assert.deepEqual([...asked].sort(), [`subwallet THOR:${subwallet}`, `subwallet_funding_source BTC:${btcSender}`, `subwallet_funding_source THOR:${alice}`])
  // A relay of a shield without an own-funds attestation passes (and is relayed as it is: it waits in the admission window).
  const { screener } = screenerWith()
  const relay = createRelayScreening({ screener, accounting, light: true, reviewedAffiliates: [] })
  await relay(shieldMessage({ denom: 'rune', amount: '1050' }))
  await relay(shieldMessage({ denom: 'btc-btc', amount: '70' }))
  // One with an own-funds attestation is a light node's: it checks no own funds (NODE_LIGHT, nothing screened or submitted).
  await assert.rejects(relay(shieldMessage({ denom: 'rune', amount: '5' }, { own_funds: { node: alice, expiry_height: 1, signature: 'x' } })),
    (error: unknown) => error instanceof V2NodeLightError && error.kind === 'own_funds' && /attests no own funds/.test(error.message))
  await assert.rejects(accounting.account(subwallet, undefined, { ownFunds: true }), V2NodeLightError)
  // More than the balance traced: funds newer than the reading are not screened yet (asked again shortly).
  await assert.rejects(relay(shieldMessage({ denom: 'rune', amount: '1051' })), (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 10)
  // Without the senders basis a light node takes no shield, as before.
  await assert.rejects(createRelayScreening({ screener, light: true, reviewedAffiliates: [] })(shieldMessage({ denom: 'rune', amount: '5' })),
    (error: unknown) => error instanceof V2NodeLightError && error.kind === 'shield')
})

test('a payment from a listed address holds back that payment, dust or larger, and the rest of the account returns', async () => {
  const read = async (txs: FakeTx[], rune: bigint, listed: Record<string, 'flagged'>, extra: { listedTwins?: ReadonlySet<string>; dust?: DustPolicy } = {}) => {
    const { accounting, screener } = accountingOf(fakeTracingChain({ txs, balances: { [subwallet]: { rune, 'btc-btc': 70n } }, proxy, subwallet,
      createdAt: { [subwallet]: 10 } }).chain, { listed, ...extra })
    return { result: await accounting.account(subwallet), accounting, screener }
  }
  // A listed THOR sender: its 50 RUNE are held back, the Reserve's 1,000 and the secured deposit return.
  const thorSender = await read(history, 1_050n, { [`THOR:${alice}`]: 'flagged' })
  assert.deepEqual(coinsOf(thorSender.result), { 'btc-btc': { shieldable: 70n, reasons: {} }, rune: { shieldable: 1_000n, reasons: { flagged_source: 50n } } })
  assert.deepEqual(thorSender.result.flaggedSources, [{ address: alice, chain: 'THOR' }])
  // A shield of what returns is relayed; one above it is refused with the shieldable amount and why the rest is held (nothing submitted).
  const relay = createRelayScreening({ screener: thorSender.screener, accounting: thorSender.accounting, light: true, reviewedAffiliates: [] })
  await relay(shieldMessage({ denom: 'rune', amount: '1000' }))
  await assert.rejects(relay(shieldMessage({ denom: 'rune', amount: '1001' })), (error: unknown) => error instanceof V2ShieldHeldBackError &&
    error.kind === 'held_back' && error.hold.shieldable === 1_000n && error.hold.heldBack === 50n && error.hold.reasons.get('flagged_source') === 50n)
  // Dust from a listed address is held back exactly, never set aside as dust (the full node's rule), whatever the dust settings.
  const crumbs = await read([...history, bankSend(50, carol, subwallet, '5rune')], 1_055n, { [`THOR:${carol}`]: 'flagged' }, { dust: DUST })
  assert.deepEqual(coinsOf(crumbs.result).rune, { shieldable: 1_050n, reasons: { flagged_source: 5n } })
  // A listed Layer-1 sender of a secured deposit: those 70 are held back, the RUNE returns.
  const l1 = await read(history, 1_050n, { [`BTC:${btcSender}`]: 'flagged' })
  assert.deepEqual(coinsOf(l1.result), { 'btc-btc': { shieldable: 0n, reasons: { flagged_source: 70n } }, rune: { shieldable: 1_050n, reasons: {} } })
  // The same key listed under another encoding is a listed sender.
  const aliceTwin = sameKeyTwinsOf(alice, 'THOR').find(twin => twin.chain === 'BTC')!
  const twin = await read(history, 1_050n, {}, { listedTwins: new Set([twinKey(aliceTwin)]) })
  assert.deepEqual(coinsOf(twin.result).rune, { shieldable: 1_000n, reasons: { flagged_source: 50n } })
  assert.deepEqual(twin.result.flaggedSources, [{ address: alice, chain: 'THOR', twin: { address: aliceTwin.address, chain: 'BTC' } }])
})

test('a payment from a chain this node cannot screen, or one that names nobody, holds back that payment; dust of it is set aside', async () => {
  const read = (txs: FakeTx[], rune: bigint, dust: DustPolicy, listed: Record<string, 'unscreenable'> = {}) =>
    accountingOf(fakeTracingChain({ txs, balances: { [subwallet]: { rune, 'btc-btc': 70n } }, proxy, subwallet, createdAt: { [subwallet]: 10 } }).chain, { dust, listed })
      .accounting.account(subwallet)
  assert.deepEqual(coinsOf(await read(history, 1_050n, NO_DUST, { [`BTC:${btcSender}`]: 'unscreenable' })),
    { 'btc-btc': { shieldable: 0n, reasons: { unscreenable_source: 70n } }, rune: { shieldable: 1_050n, reasons: {} } })
  // Seventy base units are dust under the default settings: set aside, as a full node sets them aside.
  assert.deepEqual(coinsOf(await read(history, 1_050n, DUST, { [`BTC:${btcSender}`]: 'unscreenable' }))['btc-btc'], { shieldable: 70n, reasons: {} })
  // A payout nobody can be named for: only it is held back (above the dust bound), the rest returns.
  assert.deepEqual(coinsOf(await read([...history, unattributed(50, subwallet, '5000rune')], 6_050n, DUST)).rune,
    { shieldable: 1_050n, reasons: { unattributed_source: 5_000n } })
  assert.deepEqual(coinsOf(await read([...history, unattributed(50, subwallet, '5rune')], 1_055n, DUST)).rune, { shieldable: 1_055n, reasons: {} })
})

test('what a listed payment was converted into is held back in its share (a swap of it in EndBlock), the rest returns', async () => {
  // Flagged BTC arrives as a secured coin; the account swaps it to RUNE (its own call; THORChain takes the coin in EndBlock and pays the RUNE).
  const swap = call(30, 30, [deposit('btc-btc', '70', '=:THOR.RUNE')])
  const txs = inOrder([creation(subwallet, 10), reserveFunding(20, subwallet, '1000rune'), securedDeposit(25, subwallet, '70', 'BTC.BTC', btcSender)])
  const blocks = { 30: [blockTransfer(thorchainModule, subwallet, '70btc-btc'),
    ...paidOut({ to: subwallet, amount: '9000rune', asset: 'THOR.RUNE', inTxId: txId(30), from: subwallet, input: '70 BTC-BTC' })] }
  const read = (listed: Record<string, 'flagged'>) => accountingOf(fakeTracingChain({ txs, balances: { [subwallet]: { rune: 10_000n } }, proxy, subwallet,
    createdAt: { [subwallet]: 10 }, blocks }).chain, { listed, calls: [swap] }).accounting.account(subwallet)
  // The swap's output is the converted value: held back; the Reserve's RUNE returns. (The swap's end is on the chain: it is not running.)
  assert.deepEqual(coinsOf(await read({ [`BTC:${btcSender}`]: 'flagged' })), { rune: { shieldable: 1_000n, reasons: { converted_held_back: 9_000n } } })
  assert.deepEqual(coinsOf(await read({})), { rune: { shieldable: 10_000n, reasons: {} } })
})

test('Stage A (open point A1): RUNE that THORChain pays an account for a swap from another chain (`=:r:<account>`) is traced to the inbound\'s Layer-1 sender and screened there', async () => {
  // The keyless inbound: a person pays BTC with the memo `=:r:<pay-in account>:<limit>`; THORChain swaps it in EndBlock and pays RUNE to the
  // account. THORNode's own records in that block name the payer: the `outbound` names the inbound transaction, and the inbound's `swap`
  // record names its chain and sender. No transaction of the account, and no secured-asset mint, is involved.
  const inbound = 'A1'.repeat(32)
  const txs = inOrder([creation(subwallet, 10)])
  const swapIn = (events: TxEvent[]) => accountingOf(fakeTracingChain({ txs, balances: { [subwallet]: { rune: 9_000n } }, proxy, subwallet, createdAt: { [subwallet]: 10 },
    blocks: { 40: events } }).chain, { dust: DUST })
  const paid = paidOut({ to: subwallet, amount: '9000rune', asset: 'THOR.RUNE', inTxId: inbound, from: btcSender, chain: 'BTC', input: '70 BTC.BTC' })
  const read = async (listed: Record<string, 'flagged' | 'unscreenable'>, events = paid) => {
    const { screener, asked } = screenerWith(listed)
    const { sources } = swapIn(events)
    const accounting = createSendersAccounting({ screener, sources, proxyContract: proxy, dust: DUST })
    return { result: await accounting.account(subwallet), asked }
  }
  // A clean sender: all of it may return, and the address that was screened is the Bitcoin sender on its own chain.
  const clean = await read({})
  assert.deepEqual(coinsOf(clean.result), { rune: { shieldable: 9_000n, reasons: {} } })
  assert.deepEqual([...clean.asked].sort(), [`subwallet THOR:${subwallet}`, `subwallet_funding_source BTC:${btcSender}`])
  // A listed sender: none of it returns, and the reject voter has the source to cite.
  const flagged = await read({ [`BTC:${btcSender}`]: 'flagged' })
  assert.deepEqual(coinsOf(flagged.result), { rune: { shieldable: 0n, reasons: { flagged_source: 9_000n } } })
  assert.deepEqual(flagged.result.flaggedSources, [{ address: btcSender, chain: 'BTC' }])
  // A sender this node cannot screen: held back as well.
  assert.deepEqual(coinsOf((await read({ [`BTC:${btcSender}`]: 'unscreenable' })).result), { rune: { shieldable: 0n, reasons: { unscreenable_source: 9_000n } } })
  // Fail closed. A payout whose inbound no record in the block names (only the credit and its `outbound`): nobody can be named, it is held back.
  const unnamed = await read({}, paid.filter(event => event.type !== 'swap'))
  assert.deepEqual(coinsOf(unnamed.result), { rune: { shieldable: 0n, reasons: { unattributed_source: 9_000n } } })
  // A record for another inbound does not name this one's sender.
  const other = await read({}, paid.map(event => (event.type === 'swap' ? { ...event, attributes: attrs([['id', 'B2'.repeat(32)], ['chain', 'BTC'], ['from', btcSender], ['mode', 'EndBlock']]) } : event)))
  assert.deepEqual(coinsOf(other.result).rune.reasons, { unattributed_source: 9_000n })
  // A sender in no address format of its chain names nobody either.
  const malformed = await read({}, paidOut({ to: subwallet, amount: '9000rune', asset: 'THOR.RUNE', inTxId: inbound, from: 'not-an-address', chain: 'BTC', input: '70 BTC.BTC' }))
  assert.deepEqual(coinsOf(malformed.result).rune.reasons, { unattributed_source: 9_000n })
  // A swap from an account on THORChain itself (a trade or secured balance swapped to RUNE for this account): that account is the source.
  const native = await read({ [`THOR:${alice}`]: 'flagged' }, paidOut({ to: subwallet, amount: '9000rune', asset: 'THOR.RUNE', inTxId: inbound, from: alice, chain: 'THOR', input: '70 BTC-BTC' }))
  assert.deepEqual(coinsOf(native.result), { rune: { shieldable: 0n, reasons: { flagged_source: 9_000n } } })
})

test('the whole account is held back only where nothing can be attributed: the account itself listed; its own history unread is unavailable', async () => {
  // The sub-wallet itself listed: everything in it, as on a full node.
  const { chain } = fakeTracingChain({ txs: history, balances, proxy, subwallet, createdAt: { [subwallet]: 10 } })
  const listed = accountingOf(chain, { listed: { [`THOR:${subwallet}`]: 'flagged' } })
  assert.deepEqual(coinsOf(await listed.accounting.account(subwallet)),
    { 'btc-btc': { shieldable: 0n, reasons: { flagged_source: 70n } }, rune: { shieldable: 0n, reasons: { flagged_source: 1_050n } } })
  assert.deepEqual(listed.asked, [`subwallet THOR:${subwallet}`], 'its senders are not looked at')
  // A tracing RPC whose history starts after the account's creation (a node started from a pruned snapshot): unavailable, nothing read.
  // Without an own-funds index of the account it is final for this node (`history_not_indexed`): another node, or the admission window.
  const pruned = fakeTracingChain({ txs: history, balances, proxy, subwallet, createdAt: { [subwallet]: 10 }, earliest: 11 })
  const short = accountingOf(pruned.chain)
  await assert.rejects(short.accounting.account(subwallet), (error: unknown) => error instanceof V2HistoryNotIndexedError && error.kind === 'history_not_indexed' && error.retryAfterSeconds === 3_600)
  assert.equal(short.metrics.flush().counters['screening.senders.history_short'], 1)
  assert.deepEqual([pruned.calls.search, short.asked], [0, []])
  // At the creation block exactly is enough.
  assert.equal((await accountingOf(fakeTracingChain({ txs: history, balances, proxy, subwallet, createdAt: { [subwallet]: 10 }, earliest: 10 }).chain)
    .accounting.account(subwallet)).coins.get('rune')!.shieldable, 1_050n)
  // An index that misses a debit (the balance is below what the index explains) proves nothing: unavailable.
  await assert.rejects(accountingOf(fakeTracingChain({ txs: history, balances: { [subwallet]: { rune: 900n, 'btc-btc': 70n } }, proxy, subwallet,
    createdAt: { [subwallet]: 10 } }).chain).accounting.account(subwallet), V2ScreeningUnavailableError)
  // A tracing RPC that does not answer, or cannot say where its history starts or when the sub-wallet was created.
  const failing = (change: Partial<FundingChain>) => {
    const { chain: fresh } = fakeTracingChain({ txs: history, balances, proxy, subwallet, createdAt: { [subwallet]: 10 } })
    return accountingOf({ ...fresh, ...change }).accounting.account(subwallet)
  }
  for (const [label, change] of [
    ['search', { search: async () => { throw new Error('down') } }],
    ['balances', { balances: async () => { throw new Error('down') } }],
    ['earliest height', { earliestHeight: async () => { throw new Error('down') } }],
    ['no earliest height', { earliestHeight: undefined }],
    ['creation', { contractCreationHeight: async () => undefined }],
    ['height', { height: async () => { throw new Error('down') } }],
  ] as const) {
    await assert.rejects(failing(change as Partial<FundingChain>), (error: unknown) => error instanceof V2ScreeningUnavailableError, label)
  }
  // An address that is no sub-wallet is refused before anything about it is screened or read.
  const { accounting: plain, asked: none } = accountingOf(fakeTracingChain({ txs: history, balances, proxy, subwallet }).chain)
  await assert.rejects(plain.account(alice), (error: unknown) => error instanceof V2ScreeningRefusedError && error.detail === 'not_subwallet')
  await assert.rejects(plain.account(thor(77, 32)), (error: unknown) => error instanceof V2ScreeningRefusedError && error.detail === 'not_subwallet')
  assert.deepEqual(none, [])
})

test('the own-funds index (the Strict box, BOX_HISTORY=window): a tracing RPC whose blocks start after the account\'s creation reads on from the index\'s checkpoint, exactly like one with the whole history; a checkpoint the window left behind is history_not_indexed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senders-index-'))
  try {
    const second = thor(21, 32)
    const txs = inOrder([...history, creation(second, 12), reserveFunding(22, second, '500rune'), relayedSend(35, second, subwallet, '200rune')])
    const balancesNow = { [subwallet]: { rune: 1_250n, 'btc-btc': 70n }, [second]: { rune: 300n } }
    const whole = () => fakeTracingChain({ txs, balances: balancesNow, proxy, subwallet, subwallets: [subwallet, second], createdAt: { [subwallet]: 10, [second]: 12 } })
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    // The follower of ownFundsIndex.ts: the reader with the whole history indexes both accounts (the chain at 1,000: checkpoints at 998).
    const follower = fundingSourceReader({ chain: whole().chain, proxyContract: proxy, checkpoints: store })
    for (const account of [subwallet, second]) await follower.sources(account)
    assert.deepEqual(store.list().map(item => item.height), [998, 998])
    const full = await accountingOf(whole().chain, { listed: { [`THOR:${alice}`]: 'flagged' } }).accounting.account(subwallet)
    // The same accounts on a THORNode that kept blocks from 999 on (the block after the checkpoints): read on from the index, the same answer.
    const windowed = fakeTracingChain({ txs, balances: balancesNow, proxy, subwallet, subwallets: [subwallet, second], createdAt: { [subwallet]: 10, [second]: 12 }, earliest: 999 })
    const indexed = accountingOf(windowed.chain, { listed: { [`THOR:${alice}`]: 'flagged' }, checkpoints: store })
    const answer = await indexed.accounting.account(subwallet)
    assert.deepEqual(coinsOf(answer), coinsOf(full))
    assert.deepEqual(coinsOf(answer), { 'btc-btc': { shieldable: 70n, reasons: {} }, rune: { shieldable: 1_200n, reasons: { flagged_source: 50n } } })
    // The coverage is asked for the shielded account; a followed one continues from its checkpoint without the question (a checkpoint the
    // window left behind would fail its block reads: unfollowed, what it paid held back, as for any payer that cannot be read).
    assert.equal(indexed.metrics.flush().counters['screening.senders.history_indexed'], 1)
    assert(windowed.calls.search > 0, 'the history above the checkpoint was read from the chain')
    // The window moved past a checkpoint (the node was down for longer than the window): the index cannot continue it. Final for this node.
    const behind = fakeTracingChain({ txs, balances: balancesNow, proxy, subwallet, subwallets: [subwallet, second], createdAt: { [subwallet]: 10, [second]: 12 }, earliest: 1_000 })
    const stale = accountingOf(behind.chain, { checkpoints: store })
    await assert.rejects(stale.accounting.account(subwallet), V2HistoryNotIndexedError)
    assert.equal(stale.metrics.flush().counters['screening.senders.history_short'], 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a paying sub-wallet is followed: what a listed sender paid through it is held back; one that cannot be followed holds back what it paid', async () => {
  // Carol pays a second Spending account, which pays the shielded one: routing value through it is no way around the check.
  const second = thor(20, 32)
  const txs = inOrder([creation(second, 11), ...history, bankSend(25, carol, second, '5000rune'), relayedSend(35, second, subwallet, '5000rune')])
  const chainOf = (createdAt: Record<string, number> = { [subwallet]: 10, [second]: 11 }, earliest = 1) => fakeTracingChain({ txs,
    balances: { [subwallet]: { rune: 6_050n, 'btc-btc': 70n }, [second]: {} }, proxy, subwallet, subwallets: [subwallet, second], createdAt, earliest }).chain
  const clean = accountingOf(chainOf())
  assert.deepEqual(coinsOf(await clean.accounting.account(subwallet)).rune, { shieldable: 6_050n, reasons: {} })
  assert(clean.asked.includes(`subwallet_funding_source THOR:${carol}`))
  const listed = accountingOf(chainOf(), { listed: { [`THOR:${carol}`]: 'flagged' } })
  assert.deepEqual(coinsOf(await listed.accounting.account(subwallet)).rune, { shieldable: 1_050n, reasons: { flagged_source: 5_000n } })
  // A followed sub-wallet whose history the RPC does not hold whole (created before its first block): it cannot be read, so what it paid is
  // held back and the rest returns. Nobody blocks an account's returns by paying it from an old sub-wallet.
  const old = accountingOf(chainOf({ [subwallet]: 12, [second]: 11 }, 12))
  assert.deepEqual(coinsOf(await old.accounting.account(subwallet)).rune, { shieldable: 1_050n, reasons: { unfollowed_subwallet: 5_000n } })
  assert.equal(old.metrics.flush().counters['screening.senders.history_short'], 1)

  // A chain of sub-wallets: each pays the next, the last pays the shielded one. Within REDACTED_SCREENING_FUNDING_MAX_SUBWALLETS it is followed
  // to its end; past it, what the untraced one paid is held back (the full node's rule), and the rest returns.
  const chained = (length: number) => {
    const wallets = Array.from({ length }, (_, index) => thor(50 + index, 32))
    const list: FakeTx[] = [...history, ...wallets.map((wallet, index) => creation(wallet, 11 + index)), bankSend(100, carol, wallets[0], '5000rune')]
    wallets.forEach((wallet, index) => list.push(relayedSend(101 + index, wallet, wallets[index + 1] ?? subwallet, '5000rune')))
    return fakeTracingChain({ txs: inOrder(list), balances: { [subwallet]: { rune: 6_050n, 'btc-btc': 70n }, ...Object.fromEntries(wallets.map(wallet => [wallet, {}])) },
      proxy, subwallet, subwallets: [subwallet, ...wallets], createdAt: Object.fromEntries([[subwallet, 10], ...wallets.map((wallet, index) => [wallet, 11 + index])]) }).chain
  }
  const reached = accountingOf(chained(4), { listed: { [`THOR:${carol}`]: 'flagged' } })
  assert.deepEqual(coinsOf(await reached.accounting.account(subwallet)).rune, { shieldable: 1_050n, reasons: { flagged_source: 5_000n } }, 'the far end is reached')
  const bounded = accountingOf(chained(4), { maxSubwallets: 3 })
  assert.deepEqual(coinsOf(await bounded.accounting.account(subwallet)).rune, { shieldable: 1_050n, reasons: { unfollowed_subwallet: 5_000n } })
})

test('a long first reading goes on over several requests (503 reading in progress), never a guess', async () => {
  const many = [...history, ...Array.from({ length: 150 }, (_, index) => bankSend(100 + index, alice, subwallet, '10rune'))]
  const { accounting } = accountingOf(fakeTracingChain({ txs: many, balances: { [subwallet]: { rune: 2_550n, 'btc-btc': 70n } }, proxy, subwallet,
    createdAt: { [subwallet]: 10 } }).chain, { maxTransactions: 100 })
  await assert.rejects(accounting.account(subwallet), V2ScreeningInProgressError)
  assert.deepEqual(coinsOf(await accounting.account(subwallet)).rune, { shieldable: 2_550n, reasons: {} })
})

test('a swap of a secured coin in the last two days holds that coin back until the chain shows it ended', async () => {
  const funded = [creation(subwallet, 10), reserveFunding(20, subwallet, '1000btc-btc'), reserveFunding(21, subwallet, '500rune')]
  const swapCall = call(900, 900, [deposit('btc-btc', '600', '=:THOR.RUNE')])
  const read = async (calls: Call[], blocks: Record<number, TxEvent[]> = {}, height = 1_000, txs = funded, rune = 500n, inert?: ReadonlySet<string>) => {
    const log: string[] = []
    const { accounting, metrics } = accountingOf(fakeTracingChain({ txs, balances: { [subwallet]: { 'btc-btc': 1_000n, rune } }, proxy, subwallet,
      createdAt: { [subwallet]: 10 }, blocks, height }).chain, { calls, callLog: log, ...(inert ? { inert } : {}) })
    return { coins: coinsOf(await accounting.account(subwallet)), log, counters: metrics.flush().counters }
  }
  const running = { 'btc-btc': { shieldable: 400n, reasons: { swap_in_progress: 600n } }, rune: { shieldable: 500n, reasons: {} } }
  const free = { 'btc-btc': { shieldable: 1_000n, reasons: {} }, rune: { shieldable: 500n, reasons: {} } }
  const first = await read([swapCall])
  assert.deepEqual(first.coins, running)
  // The account's own calls are read from its creation or two days back, whichever is later, up to the reading height.
  assert.deepEqual(first.log, [`execute._contract_address='${subwallet}' AND tx.height>9 AND tx.height<=998`])
  // The chain's record of its end (a payout naming the deposit's transaction): shieldable again. One after the reading height does not count.
  assert.deepEqual((await read([swapCall], { 950: swapEnd(txId(900)) })).coins, free)
  assert.deepEqual((await read([swapCall], { 999: swapEnd(txId(900)) })).coins, running)
  // Older than the longest streaming swap: ended.
  const later = await read([swapCall], {}, 900 + SENDERS_SWAP_WINDOW_BLOCKS + 2)
  assert.deepEqual(later.coins, free)
  assert.deepEqual(later.log, [`execute._contract_address='${subwallet}' AND tx.height>900 AND tx.height<=${900 + SENDERS_SWAP_WINDOW_BLOCKS}`])
  // Two deposits in one transaction: THORNode numbers the second `<hash>-1`; only the one whose end is recorded is free.
  const twice = call(900, 900, [deposit('btc-btc', '600', '=:THOR.RUNE'), deposit('btc-btc', '300', 's:THOR.RUNE')])
  assert.deepEqual((await read([twice], { 950: swapEnd(`${txId(900)}-1`) })).coins['btc-btc'], { shieldable: 400n, reasons: { swap_in_progress: 600n } })
  assert.deepEqual((await read([twice], { 950: swapEnd(txId(900)) })).coins['btc-btc'], { shieldable: 700n, reasons: { swap_in_progress: 300n } })
  // No swap: a secured exit, liquidity, a RUNE deposit, a failed transaction. None of them waits in THORChain's queue.
  const quiet = [call(900, 901, [deposit('btc-btc', '100', `secure-:${btcSender}`), deposit('btc-btc', '100', '+:BTC.BTC:bc1x'),
    deposit('btc-btc', '100', '-:BTC.BTC:10000'), deposit('rune', '100', '=:BTC.BTC', false)]), { ...swapCall, hash: txId(902), code: 5 }]
  assert.deepEqual((await read(quiet)).coins, free)
  // A call that also runs a contract (it can deposit too, and shift the numbers): may still run, whatever is recorded.
  const mixed = call(900, 903, [{ wasm_execute: { contract_addr: thor(30, 32), msg: 'e30=', funds: [] } }, deposit('btc-btc', '600', '=:THOR.RUNE')])
  assert.deepEqual((await read([mixed], { 950: swapEnd(`${txId(903)}-1`), 951: swapEnd(txId(903)) })).coins, running)
  // K-N2: THORChain took the deposit's input from the account (a debit to its module in the deposit's own transaction, or the swap queue's
  // take in a later block's EndBlock): the swap cannot take it again, so nothing is held, without any lookup, a call that also runs a
  // contract included (the borrow paid out to another chain: S4a, S4b in mainnetShapes.test.ts). A part taken holds only the rest.
  const takenIn = (seed: number, amount: string): FakeTx => ({ height: 900, hash: txId(seed), events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0),
    executeEvent(subwallet, 0), transferEvent(thorchainModule, subwallet, amount, 0), signedByEvent(relayer)] })
  const fundedMore = (btc: string) => [creation(subwallet, 10), reserveFunding(20, subwallet, btc), reserveFunding(21, subwallet, '500rune')]
  for (const swap of [swapCall, mixed]) {
    const seed = swap === swapCall ? 900 : 903
    const inTx = await read([swap], {}, 1_000, [...fundedMore('1600btc-btc'), takenIn(seed, '600btc-btc')])
    assert.deepEqual([inTx.coins, inTx.counters['screening.senders.swap.input_taken'], inTx.log.length], [free, 1, 1])
    const inBlock = await read([swap], { 905: [blockTransfer(thorchainModule, subwallet, '600btc-btc')] }, 1_000, fundedMore('1600btc-btc'))
    assert.deepEqual(inBlock.coins, free)
  }
  const part = await read([mixed], {}, 1_000, [...fundedMore('1200btc-btc'), takenIn(903, '200btc-btc')])
  assert.deepEqual(part.coins['btc-btc'], { shieldable: 600n, reasons: { swap_in_progress: 400n } })
  // A take before the deposit's block is another action's, never this swap's.
  const before = await read([mixed], { 899: [blockTransfer(thorchainModule, subwallet, '600btc-btc')] }, 1_000, fundedMore('1600btc-btc'))
  assert.deepEqual(before.coins, running)
  // VERIFY2 L2: a take names no deposit. Of two open deposits of the coin, one take of 400 could be either's: taken from none, so the
  // older one, whose end the chain does not show, still holds its 400 (the newer one's end is recorded); oldest first, it was free.
  const older = call(900, 910, [deposit('btc-btc', '400', '=:THOR.RUNE')])
  const newer = call(901, 911, [deposit('btc-btc', '400', '=:THOR.RUNE')])
  const either = await read([older, newer], { 905: [blockTransfer(thorchainModule, subwallet, '400btc-btc')], 950: swapEnd(txId(911)) }, 1_000, fundedMore('1400btc-btc'))
  assert.deepEqual([either.coins['btc-btc'], either.counters['screening.senders.swap.take_ambiguous']], [{ shieldable: 600n, reasons: { swap_in_progress: 400n } }, 1])
  // A take that covers both is both deposits' (no lookup); one that only the newer deposit's block allows is the newer's alone.
  const both800 = await read([older, newer], { 905: [blockTransfer(thorchainModule, subwallet, '800btc-btc')] }, 1_000, fundedMore('1800btc-btc'))
  assert.deepEqual([both800.coins, both800.counters['screening.senders.swap.input_taken'], both800.counters['screening.senders.swap.take_ambiguous']], [free, 2, undefined])
  const afterOlder = await read([older, newer], { 900: [blockTransfer(thorchainModule, subwallet, '400btc-btc')], 905: [blockTransfer(thorchainModule, subwallet, '400btc-btc')] },
    1_000, fundedMore('1800btc-btc'))
  assert.deepEqual(afterOlder.coins, free, 'the take in the older deposit\'s block is its own; the later one then has one deposit left')
  // A call whose body this node cannot read, or that ran the sub-wallet through something it does not read: every secured coin may still be
  // taken (the swaps cannot be attributed), the RUNE returns.
  const everything = { 'btc-btc': { shieldable: 0n, reasons: { swap_in_progress: 1_000n } }, rune: { shieldable: 500n, reasons: {} } }
  const unknown = await read([{ height: 900, hash: txId(904), runs: [subwallet], bytes: Uint8Array.of(1, 2, 3) }])
  assert.deepEqual([unknown.coins, unknown.counters['screening.senders.swap.unknown']], [everything, 1])
  const elsewhere = { height: 900, hash: txId(905), runs: [subwallet], bytes: bodyOf([executeAny(thor(30, 32), callOf(subwallet, [deposit('btc-btc', '1', '=:THOR.RUNE')]))]) }
  assert.deepEqual((await read([elsewhere])).coins, everything)
  // Owner 2026-11-09 (live): a funding's `verify` (the verifier contract's receipt) in the same transaction as the account's call. A node
  // that knows the deployment's verifier reads the call beside it: the swap is found, and once the chain shows it ended the coin is free. A
  // node that does not know it reads nothing of that transaction, as before.
  const verifier = thor(31, 32)
  const withVerify = { height: 900, hash: txId(906), runs: [subwallet], bytes: bodyOf([
    executeAny(verifier, { verify: { vk_id: 1, public_inputs: 'aa', proof: 'bb', consumer: proxy } }),
    executeAny(proxy, callOf(subwallet, [deposit('btc-btc', '600', '=:THOR.RUNE')])),
  ]) }
  assert.deepEqual((await read([withVerify], {}, 1_000, funded, 500n, new Set([verifier]))).coins, running)
  assert.deepEqual((await read([withVerify], { 950: swapEnd(txId(906)) }, 1_000, funded, 500n, new Set([verifier]))).coins, free)
  const unread = await read([withVerify], { 950: swapEnd(txId(906)) })
  assert.deepEqual([unread.coins, unread.counters['screening.senders.swap.unreadable']], [everything, 1])
  // Through authz the calls are read as the relayer's own.
  const wrapped = { height: 900, hash: txId(906), runs: [subwallet], bytes: bodyOf([{ typeUrl: '/cosmos.authz.v1beta1.MsgExec',
    value: MsgExec.encode(MsgExec.fromPartial({ grantee: relayer, msgs: [executeAny(proxy, callOf(subwallet, [deposit('btc-btc', '600', '=:THOR.RUNE')]))] })).finish() }]) }
  assert.deepEqual((await read([wrapped])).coins, running)
  // More calls than one reading reads (K-N2: 2,000, in pages; 200 before): every secured coin may still be taken. 250 are read in full.
  const busy = Array.from({ length: SENDERS_MAX_CALL_TXS + 1 }, (_, index) => call(700 + Math.floor(index / 8), 2_000 + index, [{ bank_send: { to_address: alice, amount: [] } }]))
  assert.deepEqual((await read(busy)).coins, everything)
  assert.deepEqual((await read(busy.slice(0, 250))).coins, free)
  assert.deepEqual((await read([...busy.slice(0, 250), swapCall])).coins, running)
  // A listed sender's payment and a running swap together: each holds back its own part, as on a full node.
  const both = await read([swapCall], {}, 1_000, [...funded, bankSend(30, alice, subwallet, '5rune')], 505n)
  assert.deepEqual(both.coins, { 'btc-btc': running['btc-btc'], rune: { shieldable: 505n, reasons: {} } })
  const listedBoth = accountingOf(fakeTracingChain({ txs: [...funded, bankSend(30, alice, subwallet, '5rune')], balances: { [subwallet]: { 'btc-btc': 1_000n, rune: 505n } },
    proxy, subwallet, createdAt: { [subwallet]: 10 } }).chain, { calls: [swapCall], listed: { [`THOR:${alice}`]: 'flagged' } })
  assert.deepEqual(coinsOf(await listedBoth.accounting.account(subwallet)),
    { 'btc-btc': { shieldable: 400n, reasons: { swap_in_progress: 600n } }, rune: { shieldable: 500n, reasons: { flagged_source: 5n } } })
  // An account that holds no secured coin has nothing a swap could still take: its calls are not read.
  const log: string[] = []
  const runeOnly = accountingOf(fakeTracingChain({ txs: [creation(subwallet, 10), reserveFunding(21, subwallet, '500rune')], balances: { [subwallet]: { rune: 500n } },
    proxy, subwallet, createdAt: { [subwallet]: 10 } }).chain, { calls: [swapCall], callLog: log })
  assert.deepEqual(coinsOf(await runeOnly.accounting.account(subwallet)), { rune: { shieldable: 500n, reasons: {} } })
  assert.deepEqual(log, [])
})

/** THORNode's refund of an inbound (EventRefund: code, reason and the inbound's id, chain, sender, coin and memo), in a block's EndBlock or a transaction. */
const refundEvent = (id: string, from: string, coin: string, mode?: string): TxEvent => ({ type: 'refund', attributes: attrs([['code', '108'],
  ['reason', 'fail to add outbound tx: insufficient funds for outbound request'], ['id', id], ['chain', 'THOR'], ['from', from], ['to', asgard],
  ['coin', coin], ['memo', '=:BTC.BTC:bc1x'], ...(mode ? [['mode', mode] as [string, string]] : [])]) })

test('LOCALNET-FIX: a swap of a call that also runs a contract is free once THORNode refunds it (a refund takes nothing): the refund names the account and an inbound of the call', async () => {
  const funded = [creation(subwallet, 10), reserveFunding(20, subwallet, '1000btc-btc'), reserveFunding(21, subwallet, '500rune')]
  const read = async (calls: Call[], blocks: Record<number, TxEvent[]> = {}, txs: FakeTx[] = funded) => {
    const { accounting, metrics } = accountingOf(fakeTracingChain({ txs, balances: { [subwallet]: { 'btc-btc': 1_000n, rune: 500n } }, proxy, subwallet,
      createdAt: { [subwallet]: 10 }, blocks, height: 1_000 }).chain, { calls })
    return { coins: coinsOf(await accounting.account(subwallet)), counters: metrics.flush().counters }
  }
  const held = (amount: bigint) => ({ shieldable: 1_000n - amount, reasons: amount > 0n ? { swap_in_progress: amount } : {} })
  // The localnet's K-N2 call (fub2-4): the account opens its credit account (a contract) and pays a Layer-1 swap in the same call; THORNode
  // cannot pay the outbound and refunds the swap in a later block's EndBlock. Nothing was taken from the account.
  const credit = { wasm_execute: { contract_addr: thor(30, 32), msg: 'e30=', funds: [] } }
  const mixed = call(900, 903, [credit, deposit('btc-btc', '600', '=:BTC.BTC:bc1x')])
  const running = { 'btc-btc': held(600n), rune: { shieldable: 500n, reasons: {} } }
  const free = { 'btc-btc': held(0n), rune: { shieldable: 500n, reasons: {} } }
  assert.deepEqual((await read([mixed])).coins, running)
  const refunded = await read([mixed], { 905: [refundEvent(txId(903), subwallet, '600 BTC-BTC', 'EndBlock')] })
  assert.deepEqual([refunded.coins, refunded.counters['screening.senders.swap.refunded']], [free, 1])
  // The contract deposited first and shifted the number (`<hash>-1`), or the refund names a remainder or another coin (a streaming swap's
  // output it could not pay out): the refund is still the deposit's.
  assert.deepEqual((await read([mixed], { 905: [refundEvent(`${txId(903)}-1`, subwallet, '600 BTC-BTC', 'EndBlock')] })).coins, free)
  assert.deepEqual((await read([mixed], { 905: [refundEvent(txId(903), subwallet, '41 ETH.ETH', 'EndBlock')] })).coins, free)
  // Refunded in the call's own transaction (THORNode could not queue the swap).
  const own: FakeTx = { height: 900, hash: txId(903), events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), executeEvent(subwallet, 0),
    refundEvent(txId(903), subwallet, '600 BTC-BTC'), signedByEvent(relayer)] }
  assert.deepEqual((await read([mixed], {}, inOrder([...funded, own]))).coins, free)
  // A failed transaction refunded nothing.
  assert.deepEqual((await read([mixed], {}, inOrder([...funded, { ...own, code: 5 }]))).coins, running)
  // Not this deposit's end: a refund that names another sender (the contract's own deposit; also in a block the search finds by the
  // account's refund of another transaction), another transaction's inbound, another chain's inbound, or one after the reading's height;
  // the chain's outbound records name no sender and end nothing here (as before).
  for (const blocks of [
    { 905: [refundEvent(txId(903), thor(30, 32), '600 BTC-BTC', 'EndBlock')] },
    { 905: [refundEvent(txId(904), subwallet, '1 BTC-BTC', 'EndBlock'), refundEvent(txId(903), thor(30, 32), '600 BTC-BTC', 'EndBlock')] },
    { 905: [refundEvent(txId(904), subwallet, '600 BTC-BTC', 'EndBlock')] },
    { 905: [{ ...refundEvent(txId(903), subwallet, '600 BTC-BTC', 'EndBlock'), attributes: refundEvent(txId(903), subwallet, '600 BTC-BTC', 'EndBlock').attributes
      .map(item => (item.key === 'chain' ? { key: 'chain', value: 'BTC' } : item)) }] },
    { 999: [refundEvent(txId(903), subwallet, '600 BTC-BTC', 'EndBlock')] },
    { 950: swapEnd(`${txId(903)}-1`), 951: swapEnd(txId(903)) },
  ]) assert.deepEqual((await read([mixed], blocks)).coins, running, JSON.stringify(Object.keys(blocks)))
  // Two swaps in the call: which deposit one refund names is not known, so the one with the less rest is free and the other stays held;
  // a refund of each frees both.
  const two = call(900, 906, [credit, deposit('btc-btc', '600', '=:BTC.BTC:bc1x'), deposit('btc-btc', '300', '=:ETH.ETH:0xabc')])
  const one = await read([two], { 905: [refundEvent(`${txId(906)}-1`, subwallet, '600 BTC-BTC', 'EndBlock')] })
  assert.deepEqual([one.coins['btc-btc'], one.counters['screening.senders.swap.refund_ambiguous']], [held(600n), 1])
  const both = await read([two], { 905: [refundEvent(`${txId(906)}-1`, subwallet, '600 BTC-BTC', 'EndBlock')],
    906: [refundEvent(`${txId(906)}-2`, subwallet, '300 BTC-BTC', 'EndBlock')] })
  assert.deepEqual([both.coins['btc-btc'], both.counters['screening.senders.swap.refunded']], [held(0n), 2])
  // The same refund twice (an event in two blocks) is one refund.
  const twice = await read([two], { 905: [refundEvent(`${txId(906)}-1`, subwallet, '600 BTC-BTC', 'EndBlock')], 906: [refundEvent(`${txId(906)}-1`, subwallet, '1 BTC-BTC', 'EndBlock')] })
  assert.deepEqual(twice.coins['btc-btc'], held(600n))
  // A deposit of the call that is no swap (a secured exit) may hold a refund of its own: one refund then frees nothing, two free the swap.
  const exitToo = call(900, 907, [credit, deposit('btc-btc', '100', `secure-:${btcSender}`), deposit('btc-btc', '600', '=:BTC.BTC:bc1x')])
  assert.deepEqual((await read([exitToo], { 905: [refundEvent(txId(907), subwallet, '100 BTC-BTC', 'EndBlock')] })).coins['btc-btc'], held(600n))
  assert.deepEqual((await read([exitToo], { 905: [refundEvent(txId(907), subwallet, '100 BTC-BTC', 'EndBlock')],
    906: [refundEvent(`${txId(907)}-1`, subwallet, '600 BTC-BTC', 'EndBlock')] })).coins['btc-btc'], held(0n))
  // A part taken: only the rest was held, and the refund of it frees that rest.
  const takenPart: FakeTx = { height: 900, hash: txId(903), events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), executeEvent(subwallet, 0),
    transferEvent(thorchainModule, subwallet, '200btc-btc', 0), signedByEvent(relayer)] }
  const part = [creation(subwallet, 10), reserveFunding(20, subwallet, '1200btc-btc'), reserveFunding(21, subwallet, '500rune'), takenPart]
  assert.deepEqual((await read([mixed], {}, part)).coins['btc-btc'], held(400n))
  assert.deepEqual((await read([mixed], { 905: [refundEvent(txId(903), subwallet, '400 BTC-BTC', 'EndBlock')] }, part)).coins['btc-btc'], held(0n))
  // More refunds of the account than one reading reads: the deposit may still run.
  const many = Object.fromEntries(Array.from({ length: SENDERS_MAX_REFUND_READS + 1 }, (_, index) =>
    [901 + index, [refundEvent(index === 0 ? txId(903) : txId(3_000 + index), subwallet, '1 BTC-BTC', 'EndBlock')]]))
  const unread = await read([mixed], many)
  assert.deepEqual([unread.coins, unread.counters['screening.senders.swap.refunds_unread']], [running, 1])
  assert.deepEqual((await read([mixed], Object.fromEntries(Object.entries(many).slice(0, SENDERS_MAX_REFUND_READS)))).coins, free)
  // A call that runs no contract is looked up by its inbound id, as before: no refund search.
  const plain = call(900, 908, [deposit('btc-btc', '600', '=:BTC.BTC:bc1x')])
  assert.deepEqual((await read([plain], { 905: [refundEvent(txId(908), subwallet, '600 BTC-BTC', 'EndBlock')] })).coins, free)
  assert.deepEqual((await read([plain], { 905: [refundEvent(`${txId(908)}-1`, subwallet, '600 BTC-BTC', 'EndBlock')] })).coins, running)
})

test('K-N2: 20 swaps in two days whose ends are recorded: looked up newest first, at most 16 lookups a reading, a known end costs none; the ends are kept across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ended-swaps-'))
  try {
    const file = join(dir, 'ended-swaps.txt')
    const funded = [creation(subwallet, 10), reserveFunding(20, subwallet, '1000btc-btc'), reserveFunding(21, subwallet, '500rune')]
    // Of unequal amounts (1 to 20), so that which ones are looked up shows (VERIFY2 L1 of reviewer 2: the order was untested).
    const swaps = Array.from({ length: 20 }, (_, index) => call(900 + index, 900 + index, [deposit('btc-btc', String(index + 1), '=:THOR.RUNE')]))
    const blocks = Object.fromEntries(swaps.map((_swap, index) => [930 + index, swapEnd(txId(900 + index))]))
    const chainOf = () => fakeTracingChain({ txs: funded, balances: { [subwallet]: { 'btc-btc': 1_000n, rune: 500n } }, proxy, subwallet, createdAt: { [subwallet]: 10 }, blocks, height: 1_000 })
    const first = chainOf()
    const accounting = accountingOf(first.chain, { calls: swaps, endedSwaps: createEndedSwapStore({ file }) })
    // The first reading looks up the 16 newest: the 4 oldest may still run (1 + 2 + 3 + 4 of the 1,000 held, transient), the newest are free.
    const searchesBefore = first.calls.search
    assert.equal(SENDERS_MAX_SWAP_CHECKS, 16)
    assert.deepEqual(coinsOf(await accounting.accounting.account(subwallet))['btc-btc'], { shieldable: 990n, reasons: { swap_in_progress: 10n } })
    const lookedUp = first.calls.search - searchesBefore
    // A second reading: the 16 known ends cost nothing, the other 4 are looked up, and nothing runs any more.
    assert.deepEqual(coinsOf(await accounting.accounting.account(subwallet))['btc-btc'], { shieldable: 1_000n, reasons: {} })
    // After a restart, with the store's file: no lookup at all.
    const restarted = chainOf()
    const again = accountingOf(restarted.chain, { calls: swaps, endedSwaps: createEndedSwapStore({ file }) })
    const before = restarted.calls.search
    assert.deepEqual(coinsOf(await again.accounting.account(subwallet))['btc-btc'], { shieldable: 1_000n, reasons: {} })
    assert.ok(restarted.calls.search - before < lookedUp, `${restarted.calls.search - before} < ${lookedUp}`)
    // The store keeps only well-formed ids, and is bounded.
    const small = createEndedSwapStore({ file: join(dir, 'small.txt'), max: 4 })
    small.add('not an id')
    for (let index = 0; index < 6; index++) small.add(txId(index))
    assert.deepEqual([small.has('not an id'), small.has(txId(5)), small.has(txId(0))], [false, true, false])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('what a transaction asked the proxy is read from its body; anything else is not read', () => {
  const account = (value: unknown) => (typeof value === 'string' && value.startsWith('thor1') ? value.toLowerCase() : undefined)
  const read = (messages: Array<{ typeUrl: string; value: Uint8Array }>) => callsOfTx(bodyOf(messages), proxy, account)
  const calls = read([executeAny(proxy, { transfer_to_subwallet: { subwallet } }), executeAny(proxy, callOf(subwallet, [
    { bank_send: { to_address: alice, amount: [{ denom: 'rune', amount: '1' }] } }, deposit('btc-btc', '7', '=:THOR.RUNE')]))])
  assert.deepEqual(calls && [calls.deposits, [...calls.subwallets], calls.contracts],
    [[{ subwallet, denom: 'btc-btc', amount: 7n, memo: '=:THOR.RUNE' }], [subwallet], false])
  assert.deepEqual([...read([executeAny(proxy, { shield_from_subwallet: { subwallet } })])!.subwallets], [subwallet])
  assert.equal(read([{ typeUrl: '/cosmos.bank.v1beta1.MsgSend', value: new Uint8Array() }])!.deposits.length, 0)
  const unread: Array<[string, Array<{ typeUrl: string; value: Uint8Array }>]> = [
    ['another contract', [executeAny(thor(30, 32), callOf(subwallet, []))]],
    ['a message it does not know', [{ typeUrl: '/types.MsgDeposit', value: new Uint8Array() }]],
    ['a call it does not know', [executeAny(proxy, callOf(subwallet, [{ ibc_transfer: {} }]))]],
    ['a deposit without its amount', [executeAny(proxy, callOf(subwallet, [{ thorchain_deposit: { denom: 'btc-btc', memo: '=:x' } }]))]],
    ['not JSON', [{ typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract', value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ contract: proxy, msg: toUtf8('{') })).finish() }]],
  ]
  for (const [label, messages] of unread) assert.equal(read(messages), undefined, label)
  assert.equal(callsOfTx(Uint8Array.of(9, 9, 9), proxy, account), undefined)
})

test('a pending shield is voted on by the full node\'s rule, when the shield took value a listed sender paid', async () => {
  // Carol (listed later) paid 5,000 RUNE; the account had 1,000 of its own (the Reserve). A shield of 5,500 took Carol's value; one of 500 did not.
  const txs = (amount: string): FakeTx[] => [creation(subwallet, 10), reserveFunding(20, subwallet, '1000rune'), bankSend(30, carol, subwallet, '5000rune'),
    shieldTx(40, subwallet, `${amount}rune`)]
  const entry = (amount: string): PendingDeposit => ({ id: 7, kind: 'shield', commitment: '0'.repeat(64), amount: { denom: 'rune', amount }, source: subwallet,
    node: null, deposit_height: 40, release_height: 1_440, status: 'waiting', votes: [] })
  const evidenceFor = async (amount: string) => {
    const left = 6_000n - BigInt(amount)
    const { accounting, screener } = accountingOf(fakeTracingChain({ txs: txs(amount), balances: { [subwallet]: { rune: left } }, proxy, subwallet,
      createdAt: { [subwallet]: 10 } }).chain, { listed: { [`THOR:${carol}`]: 'flagged' } })
    return createPendingEvidence({ screener, accounting })(entry(amount))
  }
  const evidence = await evidenceFor('5500')
  assert.deepEqual(evidence && [evidence.role, evidence.address, evidence.chain], ['funding_source', carol, 'THOR'])
  assert.equal(await evidenceFor('500'), undefined, 'a shield that took only the account\'s own value is no reason, whatever else it was paid')
})

// Own funds on a light node (a tracing RPC it can trust for them): the same reading and accounting, with the sub-wallet's own value read
// with the full node's rules and caps, priced by THORNode's pool depths (thornodePrices.ts), each reading checked against REDACTED_RPC's balances.
const balancesOf = (balances: Record<string, bigint>) => async () => new Map(Object.entries(balances))
const ownOf = (result: ShieldAccountingResult) => Object.fromEntries([...result.ownFunds!.own].map(([denom, amount]) => [denom, String(amount)]))
const attestation = { node: alice, expiry_height: 1, signature: 'x' }
/** btc-btc's pool at `price` RUNE units per unit, ten times the floor deep. */
/** A million RUNE (8 decimals): the depth of the tests' pools (ten times the floor a pool needed until 2026-11-10). */
const TEST_POOL_RUNE = 100_000_000_000_000n
const btcPool = (price: bigint): PoolDepth => ({ asset: 'BTC.BTC', status: 'Available', balanceRune: TEST_POOL_RUNE, balanceAsset: TEST_POOL_RUNE / price })
/** THORNode's reference over a fake: the pools at a height (undefined: pruned), its tip at the fake chain's. */
const thornodeAt = (states: (height: number) => PoolDepth[] | undefined) => createThornodePrices({ pools: {
  height: async () => 1_000,
  pools: async height => {
    const answer = states(height)
    if (!answer) throw new Error('Query failed with (38): failed to load state at height')
    return answer
  },
} })
/** The proxy's `transfer_to_subwallet`: its `reserve_transfer` answer with `action_kind` 2, the Reserve's funding of the sub-wallet. */
const transferToSubwallet = (height: number, to: string, amount: string): FakeTx => ({ height, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0),
  { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'reserve_transfer'], ['note_index', '4'], ['action_kind', '2']], 0) },
  transferEvent(to, proxy, amount, 0), signedByEvent(relayer)] })
/**
 * The Reserve funds 1,000 btc-btc; the account swaps them to RUNE in its own call (the queue takes them in EndBlock, THORChain pays `rune`, 90,000
 * by default). After the first price bucket, so that THORNode has a bucket end before the swap.
 */
const swappedAccount = (extra: FakeTx[] = [], balance = 90_000n, paid = '90000rune') => {
  const swap = call(630, 30, [deposit('btc-btc', '1000', '=:THOR.RUNE')])
  const txs = inOrder([creation(subwallet, 610), transferToSubwallet(620, subwallet, '1000btc-btc'), ...extra])
  const blocks = { 630: [blockTransfer(thorchainModule, subwallet, '1000btc-btc'),
    ...paidOut({ to: subwallet, amount: paid, asset: 'THOR.RUNE', inTxId: txId(30), from: subwallet, input: '1000 BTC-BTC' })] }
  const chainOf = () => fakeTracingChain({ txs, balances: { [subwallet]: { rune: balance } }, proxy, subwallet, createdAt: { [subwallet]: 610 }, blocks }).chain
  return { chain: chainOf(), chainOf, calls: [swap] }
}

test('own funds on a light node: an account funded by the Reserve that swapped through THORChain at the pool\'s price is own throughout, and its return carries the attestation', async () => {
  const { chain, calls } = swappedAccount()
  const { accounting, metrics } = accountingOf(chain, { calls, ownFunds: { balancesAt: balancesOf({ rune: 90_000n }) } })
  assert.deepEqual([accounting.basis, accounting.ownFunds], ['senders', 'thornode'])
  const result = await accounting.account(subwallet, undefined, { ownFunds: true })
  // The whole balance: the swap's output is within the market value of its own input at THORNode's price (1,000 units at 90 RUNE units each).
  assert.deepEqual([ownOf(result), result.ownFunds!.swapRunning, Object.fromEntries(result.ownFunds!.foreign)], [{ rune: '90000' }, false, {}])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 90_000n }]), { granted: true })
  // A relay that carries the attestation is checked on the same reading, as on a full node: the own amount passes, more is refused.
  const relay = createRelayScreening({ screener: screenerWith().screener, accounting, light: true, reviewedAffiliates: [] })
  await relay(shieldMessage({ denom: 'rune', amount: '90000' }, { own_funds: attestation }))
  await relay(shieldMessage({ denom: 'rune', amount: '90000' }))
  assert.equal(metrics.flush().counters['screening.senders.own_funds.balances_differ'], undefined)
  // Not asked, nothing of own funds is read (GET /shieldable, a return without an attestation).
  assert.equal((await accounting.account(subwallet)).ownFunds, undefined)
})

test('own funds on a light node: a swap paid above THORNode\'s price is own up to the cap and the rest waits; a payout THORNode cannot price waits whole', async () => {
  // 150,000 RUNE for 1,000 btc-btc the pool prices at 90: 90,000 and 1 % own (the Reserve's 1,000 units are the budget: 5 % of 90,000), the
  // rest a third party's value moved through the pool, foreign.
  const { chain, calls } = swappedAccount([], 150_000n, '150000rune')
  const { accounting } = accountingOf(chain, { calls, ownFunds: { balancesAt: balancesOf({ rune: 150_000n }) } })
  const result = await accounting.account(subwallet, undefined, { ownFunds: true })
  assert.deepEqual([ownOf(result), coinsOf(result).rune.shieldable], [{ rune: '90900' }, 150_000n])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 150_000n }]),
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 90_900n }] })
  // THORNode has no sample (pruned, and nothing recorded): the swap's output is not provably own, and the whole return waits.
  const unpriced = accountingOf(swappedAccount().chain, { calls, ownFunds: { balancesAt: balancesOf({ rune: 90_000n }), prices: thornodeAt(() => undefined) } })
  const waiting = await unpriced.accounting.account(subwallet, undefined, { ownFunds: true })
  assert.deepEqual([ownOf(waiting), coinsOf(waiting).rune.shieldable], [{}, 90_000n])
})

test('own funds on a light node: a payment from someone else stays foreign and waits, a listed sender\'s is held back, and REDACTED_RPC must show the same balances', async () => {
  const { chain, calls } = swappedAccount([bankSend(640, alice, subwallet, '50rune')], 90_050n)
  const read = async (options: Parameters<typeof accountingOf>[1]) => {
    const made = accountingOf(chain, { calls, ...options })
    return { ...made, result: await made.accounting.account(subwallet, undefined, { ownFunds: true }) }
  }
  const same = { ownFunds: { balancesAt: balancesOf({ rune: 90_050n }) } }
  // Alice's 50 are hers: shieldable, but not own. The own part is attested; the whole is not (the rest goes without and waits).
  const { result } = await read(same)
  assert.deepEqual([ownOf(result), coinsOf(result).rune.shieldable], [{ rune: '90000' }, 90_050n])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 90_050n }]),
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 90_000n }] })
  // Listed: her 50 are held back as on a full node, and the own part is still own.
  const listed = (await read({ ...same, listed: { [`THOR:${alice}`]: 'flagged' } })).result
  assert.deepEqual([ownOf(listed), coinsOf(listed).rune], [{ rune: '90000' }, { shieldable: 90_000n, reasons: { flagged_source: 50n } }])
  // REDACTED_RPC shows other balances (the tracing RPC hid a credit, or made one up), or cannot answer: no reading, nothing attested.
  const differs = await read({ ownFunds: { balancesAt: balancesOf({ rune: 90_051n }) } }).catch(error => error)
  assert(differs instanceof V2ScreeningUnavailableError)
  const missing = await read({ ownFunds: { balancesAt: async () => { throw new Error('down') } } }).catch(error => error)
  assert(missing instanceof V2ScreeningUnavailableError)
  const extra = await read({ ownFunds: { balancesAt: balancesOf({ rune: 90_050n, 'btc-btc': 1n }) } }).catch(error => error)
  assert(extra instanceof V2ScreeningUnavailableError)
  // Without own funds (REDACTED_LIGHT_OWN_FUNDS=false, or no basis) such a node reads none, and a relay that carries an attestation is NODE_LIGHT.
  const off = accountingOf(chain, { calls })
  assert.equal(off.accounting.ownFunds, undefined)
  await assert.rejects(off.accounting.account(subwallet, undefined, { ownFunds: true }), V2NodeLightError)
  await assert.rejects(createRelayScreening({ screener: screenerWith().screener, accounting: off.accounting, light: true, reviewedAffiliates: [] })(
    shieldMessage({ denom: 'rune', amount: '5' }, { own_funds: attestation })), V2NodeLightError)
})

test('own funds on two tracing RPCs that must agree: every own-funds reading (history, calls, the root) goes through both; one that differs or is down signs nothing, shields still go on the first', async () => {
  const account = swappedAccount()
  const balancesAt = balancesOf({ rune: 90_000n })
  // Both answer alike: the same reading as on one own RPC, and the reading checks the root on both.
  const roots: string[] = []
  const counted = (chain: FundingChain, label: string): FundingChain => ({ ...chain, knownRoot: async (root, height) => { roots.push(`${label}@${height}`); return chain.knownRoot(root, height) } })
  const agreeing = accountingOf(counted(account.chainOf(), 'first'), { calls: account.calls, ownFunds: { balancesAt, second: { chain: counted(account.chainOf(), 'second') } } })
  const result = await agreeing.accounting.account(subwallet, async report => {
    assert.equal(typeof report.knownRoot, 'function', 'the own-funds reading names the source it was made on')
    assert.equal(await report.knownRoot!('ab'.repeat(32)), false)
  }, { ownFunds: true })
  assert.deepEqual(ownOf(result), { rune: '90000' })
  assert.deepEqual(roots.map(item => item.split('@')[0]).sort(), ['first', 'second'])
  // The second hides the swap's payout (a third party's RPC that changes an event): the readings differ, nothing is attested (503), and it is
  // counted and said once; a shield without an attestation is still screened on the first alone.
  const hidden = fakeTracingChain({ txs: inOrder([creation(subwallet, 610), transferToSubwallet(620, subwallet, '1000btc-btc')]), proxy, subwallet,
    balances: { [subwallet]: { rune: 90_000n } }, createdAt: { [subwallet]: 610 }, blocks: { 630: [blockTransfer(thorchainModule, subwallet, '1000btc-btc')] } }).chain
  const disputed = accountingOf(account.chainOf(), { calls: account.calls, ownFunds: { balancesAt, second: { chain: hidden } } })
  const refused = await disputed.accounting.account(subwallet, undefined, { ownFunds: true }).catch(error => error)
  assert(refused instanceof V2ScreeningUnavailableError, String(refused))
  const counters = disputed.metrics.flush().counters
  assert(Object.keys(counters).some(name => name.startsWith('screening.own_funds_rpcs.disagree.')), JSON.stringify(counters))
  assert.equal(disputed.lines.length, 1)
  assert.match(disputed.lines[0], /^Relayer node: the two tracing RPCs of own funds answer [a-z_]+ differently; no own funds are read until they agree$/)
  assert.deepEqual(coinsOf(await disputed.accounting.account(subwallet)).rune.shieldable, 90_000n)
  // The second down: unavailable, never a pass, and never a reading on the first alone.
  const down: FundingChain = { ...account.chainOf(), search: async () => { throw new Error('down') }, blockSearch: async () => { throw new Error('down') } }
  const unavailable = accountingOf(account.chainOf(), { calls: account.calls, ownFunds: { balancesAt, second: { chain: down } } })
  assert(await unavailable.accounting.account(subwallet, undefined, { ownFunds: true }).catch(error => error) instanceof V2ScreeningUnavailableError)
  assert.equal(unavailable.metrics.flush().counters['screening.own_funds_rpcs.unavailable'] >= 1, true)
})

test('own funds on two tracing RPCs: the account\'s own calls (the swap rule) are read on both, and a call one of them does not show signs nothing', async () => {
  // A secured coin in the balance, so that the swap rule reads the account's calls: an own swap of 10 btc-btc it made at 900, still running on
  // neither (its end recorded).
  const txs = inOrder([creation(subwallet, 610), transferToSubwallet(620, subwallet, '100btc-btc')])
  const blocks = { 905: swapEnd(txId(90)) }
  const chainOf = () => fakeTracingChain({ txs, balances: { [subwallet]: { 'btc-btc': 100n } }, proxy, subwallet, createdAt: { [subwallet]: 610 }, blocks }).chain
  const swapCall = call(900, 90, [deposit('btc-btc', '10', '=:THOR.RUNE')])
  const balancesAt = balancesOf({ 'btc-btc': 100n })
  const agreed = accountingOf(chainOf(), { calls: [swapCall], ownFunds: { balancesAt, second: { chain: chainOf(), calls: [swapCall] } } })
  assert.deepEqual(ownOf(await agreed.accounting.account(subwallet, undefined, { ownFunds: true })), { 'btc-btc': '100' })
  const hiding = accountingOf(chainOf(), { calls: [swapCall], ownFunds: { balancesAt, second: { chain: chainOf(), calls: [] } } })
  assert(await hiding.accounting.account(subwallet, undefined, { ownFunds: true }).catch(error => error) instanceof V2ScreeningUnavailableError)
  assert.equal(hiding.metrics.flush().counters['screening.own_funds_rpcs.disagree.call_txs'], 1)
})

test('shadow mode: each own-funds reading is compared with Midgard\'s priced one, the difference counted and logged, the answer unchanged', async () => {
  const { chain, calls } = swappedAccount()
  const lines: string[] = []
  const shadowMetrics = createRelayMetrics()
  // Midgard's price of 1 btc-btc: 80 RUNE (a full node counts the 1,000 swapped at 80,000 and 1 % on top); no swap pending there.
  const shadow = createOwnFundsShadow({ prices: { runePrice: async denom => (denom === 'btc-btc' ? { num: 80n, den: 1n } : undefined) },
    midgard: { actions: async () => ({ actions: [] }) }, metrics: shadowMetrics, log: line => lines.push(line) })
  const { accounting } = accountingOf(chain, { calls, ownFunds: { balancesAt: balancesOf({ rune: 90_000n }), shadow } })
  const result = await accounting.account(subwallet, undefined, { ownFunds: true })
  await shadow.settled()
  assert.deepEqual(ownOf(result), { rune: '90000' }, 'the answer is THORNode\'s')
  const counters = shadowMetrics.flush().counters
  assert.deepEqual([counters['own_funds.shadow.compared'], counters['own_funds.shadow.thornode_more'], counters['own_funds.shadow.same']], [1, 1, undefined])
  assert.deepEqual(lines, [`Own-funds shadow: ${subwallet} at 998: rune thornode 90000 midgard 80800`])
  // Midgard down: counted, nothing else; the same answer.
  const failing = createOwnFundsShadow({ prices: { runePrice: async () => undefined }, midgard: { actions: async () => { throw new Error('down') } },
    metrics: shadowMetrics, log: line => lines.push(line) })
  const again = await accountingOf(chain, { calls, ownFunds: { balancesAt: balancesOf({ rune: 90_000n }), shadow: failing } }).accounting
    .account(subwallet, undefined, { ownFunds: true })
  await failing.settled()
  assert.deepEqual([ownOf(again), shadowMetrics.flush().counters['own_funds.shadow.error'], lines.length], [{ rune: '90000' }, 1, 1])
  // A reading both agree on counts as the same; one where Midgard sees a swap still pending counts that difference.
  const agreeing = createOwnFundsShadow({ prices: { runePrice: async denom => (denom === 'btc-btc' ? { num: 90n, den: 1n } : undefined) },
    midgard: { actions: async () => ({ actions: [{ height: '630', type: 'swap', status: 'pending', in: [], out: [] }] }) },
    metrics: shadowMetrics, log: line => lines.push(line) })
  await accountingOf(chain, { calls, ownFunds: { balancesAt: balancesOf({ rune: 90_000n }), shadow: agreeing } }).accounting
    .account(subwallet, undefined, { ownFunds: true })
  await agreeing.settled()
  const last = shadowMetrics.flush().counters
  assert.deepEqual([last['own_funds.shadow.swap_running_differs'], last['own_funds.shadow.thornode_more']], [1, undefined])
  // At most SHADOW_MAX_IN_FLIGHT comparisons at once (each holds its reading): beyond them a reading is not compared, and the answer is the same.
  let release: () => void = () => undefined
  const held = new Promise<void>(resolve => { release = resolve })
  const slow = createOwnFundsShadow({ prices: { runePrice: async () => { await held; return undefined } }, metrics: shadowMetrics })
  const reading = again.ownFunds!
  const report = { subwallet, height: 998, balances: new Map(), flow: { subwallet, height: 998, traced: [subwallet], unfollowed: [], events: [],
    balances: new Map(), slack: new Map() } }
  for (let i = 0; i < SHADOW_MAX_IN_FLIGHT + 2; i++) void slow.compare(report, { subwallet, height: 998, coins: new Map(), deficits: 0, shields: [] } as never, reading)
  release()
  await slow.settled()
  const bounded = shadowMetrics.flush().counters
  assert.deepEqual([bounded['own_funds.shadow.compared'], bounded['own_funds.shadow.skipped']], [SHADOW_MAX_IN_FLIGHT, 2])
})


// REVIEW2-node H1 (review 2, limit swap window): THORNode keeps a secured-coin limit swap (`=<`) open up to StreamingLimitSwapMaxAge (43,200
// blocks by default, constants_v1.go) and a streaming swap of one native asset into another up to StreamingSwapMaxLengthNative, and takes the
// coin only when the swap runs in EndBlock (swap_current.go). The window of calls (28,800 blocks) alone freed such a coin as own while THORNode
// still held the order: the swap rule now also asks THORNode's own queue at the reading's height (thornodeSwapQueue.ts).
const LIMIT_SWAP_MAX_AGE = 43_200
/** THORNode's queue over a table (the account's limit swaps, the streaming swaps, each swap's record, the whole queue), and what it was asked. */
const queueOf = (table: { limit?: ThornodeSwap[]; streaming?: ThornodeStreamingSwap[]; details?: ThornodeSwap[]; queue?: ThornodeSwap[] }) => {
  const asked: Array<{ query: string; height: number; offset?: number }> = []
  const queries: ThornodeSwapQueries = {
    async limitSwaps(sender, height, offset) {
      asked.push({ query: 'limit_swaps', height, offset })
      const swaps = (table.limit ?? []).filter(swap => swap.from === sender)
      return { swaps, total: swaps.length, hasNext: false }
    },
    async streamingSwaps(height) {
      asked.push({ query: 'streaming_swaps', height })
      return table.streaming ?? []
    },
    async swapDetails(id, height) {
      asked.push({ query: `swap_details ${id}`, height })
      return (table.details ?? []).find(swap => swap.id === id)
    },
    async swapQueue(height) {
      asked.push({ query: 'swap_queue', height })
      return table.queue ?? []
    },
  }
  return { swapQueue: createSwapQueue({ queries }), asked }
}
type OrderOptions = { amount?: string; funded?: string; balance?: bigint; blocks?: Record<number, TxEvent[]> }
/** The Reserve funds `funded` (1,000) btc-btc at 620; at 630 the account's own call deposits `amount` of it with `memo` (THORNode's inbound `txId(30)`). */
const securedOrder = (height: number, memo: string, options: OrderOptions) => {
  const order = call(630, 30, [deposit('btc-btc', options.amount ?? '1000', memo)])
  const txs = inOrder([creation(subwallet, 610), transferToSubwallet(620, subwallet, options.funded ?? '1000btc-btc')])
  const chain = fakeTracingChain({ txs, balances: { [subwallet]: { 'btc-btc': options.balance ?? 1_000n } }, proxy, subwallet, createdAt: { [subwallet]: 610 },
    blocks: options.blocks ?? {}, height }).chain
  return { chain, calls: [order] }
}
const tipPrices = (tip: number) => createThornodePrices({ pools: { height: async () => tip, pools: async () => [btcPool(90n)] } })
const ownReading = async (height: number, memo: string, queue: SwapQueue, options: OrderOptions = {}) => {
  const balance = options.balance ?? 1_000n
  const { chain, calls } = securedOrder(height, memo, options)
  const { accounting, metrics } = accountingOf(chain, { calls, swapQueue: queue,
    ownFunds: { balancesAt: balancesOf({ 'btc-btc': balance }), prices: tipPrices(height) } })
  const result = await accounting.account(subwallet, undefined, { ownFunds: true })
  return { coins: coinsOf(result), own: ownOf(result), swapRunning: result.ownFunds!.swapRunning,
    decision: decideOwnFunds(result.ownFunds!, [{ denom: 'btc-btc', amount: balance }]), counters: metrics.flush().counters }
}
const LIMIT_MEMO = `=<:THOR.RUNE:${subwallet}:999999999999`
const openLimit = (deposit: bigint, swapped = 0n): ThornodeSwap => ({ id: txId(30), from: subwallet, denom: 'btc-btc', deposit, swapped, limit: true })

test('REVIEW2-node H1: a secured-coin limit swap THORNode still holds past the window of calls stays held, up to its expiry; once THORNode ends it, the coin is own at once', async () => {
  // Inside the window of calls: held, as before.
  const early = await ownReading(1_000, LIMIT_MEMO, queueOf({ limit: [openLimit(1_000n)] }).swapQueue)
  assert.deepEqual(early.coins['btc-btc'], { shieldable: 0n, reasons: { swap_in_progress: 1_000n } })
  assert.equal(early.decision.granted, false)
  // Between the window's end (630 + 28,800) and the order's expiry (630 + 43,200), THORNode still holds the order: held, never own.
  for (const height of [630 + SENDERS_SWAP_WINDOW_BLOCKS + 2, 630 + 36_000, 630 + LIMIT_SWAP_MAX_AGE - 1]) {
    const { swapQueue, asked } = queueOf({ limit: [openLimit(1_000n)] })
    const reading = await ownReading(height, LIMIT_MEMO, swapQueue)
    assert.deepEqual(reading.coins['btc-btc'], { shieldable: 0n, reasons: { swap_in_progress: 1_000n } }, `height ${height}`)
    assert.equal(reading.swapRunning, true)
    assert.equal(reading.decision.granted, false)
    assert.deepEqual(reading.own, {})
    assert.equal(reading.counters['screening.senders.swap.queued'], 1)
    // THORNode is asked at the reading's height (two blocks below the fake chain's tip), the account's limit swaps first.
    assert.deepEqual(asked[0], { query: 'limit_swaps', height: height - 2, offset: 0 })
  }
  // Partly filled: of 1,400 funded, THORNode swapped 400 of the order (taken from the account in a later block's EndBlock); only the order's
  // other 600 are held, the 400 never ordered are free.
  const partly = await ownReading(630 + 36_000, LIMIT_MEMO, queueOf({ limit: [openLimit(1_000n, 400n)] }).swapQueue,
    { funded: '1400btc-btc', blocks: { 20_000: [blockTransfer(thorchainModule, subwallet, '400btc-btc')] } })
  assert.deepEqual(partly.coins['btc-btc'], { shieldable: 400n, reasons: { swap_in_progress: 600n } })
  // Expired or cancelled (THORNode no longer lists it), the coin still on the account: own at once, no wait.
  const ended = await ownReading(630 + LIMIT_SWAP_MAX_AGE + 1, LIMIT_MEMO, queueOf({}).swapQueue)
  assert.deepEqual(ended.coins['btc-btc'], { shieldable: 1_000n, reasons: {} })
  assert.deepEqual(ended.own, { 'btc-btc': '1000' })
  assert.deepEqual(ended.decision, { granted: true })
})

test('REVIEW2-node H1: a streaming swap of a secured coin into RUNE with a long interval (native to native, up to StreamingSwapMaxLengthNative) stays held while THORNode lists it as the account\'s; a stranger\'s streaming swap of the same coin holds nothing', async () => {
  const memo = '=:THOR.RUNE::0/30000/2'
  const height = 630 + 30_000
  const mine: ThornodeStreamingSwap = { id: txId(30), denom: 'btc-btc', deposit: 1_000n, swapped: 0n, initialHeight: 630 }
  const theirs: ThornodeStreamingSwap = { id: txId(31), denom: 'btc-btc', deposit: 5_000n, swapped: 0n, initialHeight: 700 }
  const recent: ThornodeStreamingSwap = { id: txId(32), denom: 'btc-btc', deposit: 5_000n, swapped: 0n, initialHeight: height - 100 }
  const record = (id: string, from: string): ThornodeSwap => ({ id, from, denom: 'btc-btc', deposit: 1_000n, swapped: 0n, limit: false })
  const { swapQueue, asked } = queueOf({ streaming: [mine, theirs, recent], details: [record(txId(30), subwallet), record(txId(31), carol)] })
  const held = await ownReading(height, memo, swapQueue)
  assert.deepEqual(held.coins['btc-btc'], { shieldable: 0n, reasons: { swap_in_progress: 1_000n } })
  assert.equal(held.decision.granted, false)
  // The recent one entered the queue inside the window from no call of the account: not looked up.
  assert.deepEqual(asked.map(item => item.query), ['limit_swaps', 'streaming_swaps', `swap_details ${txId(30)}`, `swap_details ${txId(31)}`])
  // Only the stranger's: the account's coin is own.
  const other = queueOf({ streaming: [theirs], details: [record(txId(31), carol)] }).swapQueue
  const free = await ownReading(height, memo, other)
  assert.deepEqual(free.coins['btc-btc'], { shieldable: 1_000n, reasons: {} })
  assert.deepEqual(free.decision, { granted: true })
})

// REVIEW3-node (finding 1): after a rolling resync (the Strict box, every BOX_RESYNC_DAYS) the tracing RPC's transaction index starts at its
// first block, while the coverage passes through the own-funds index's checkpoint below it. The H1 skip of a streaming swap "that entered the
// queue inside the window from no call of the account" took the calls below that block, which no answer holds, for none: the account's own
// streaming swap that entered there was skipped, unasked, and its coin granted as own. And a market swap of such a call that a halted queue
// keeps was in no answer at all.
let resyncs = 0
const resyncedReading = async (dir: string, queue: SwapQueue, tip = 10_632) => {
  const txs = inOrder([creation(subwallet, 610), transferToSubwallet(620, subwallet, '1000btc-btc')])
  const balances = { [subwallet]: { 'btc-btc': 1_000n } }
  const store = createLedgerStore({ dir: join(dir, `index-${++resyncs}`), chainId: 'thorchain-1', proxy })
  // The own-funds index followed the account on the whole history (the chain at 1,000: its checkpoint at 998)...
  const whole = fakeTracingChain({ txs, balances, proxy, subwallet, createdAt: { [subwallet]: 610 } }).chain
  await fundingSourceReader({ chain: whole, proxyContract: proxy, checkpoints: store }).sources(subwallet)
  assert.deepEqual(store.list().map(item => item.height), [998])
  // ...then THORNode was synced afresh from a snapshot: its first block is 999, and its transaction index holds no call below it, so the
  // account's call at 630 (its deposit, THORNode's inbound txId(30)) is in no answer of the call search.
  const chain = fakeTracingChain({ txs, balances, proxy, subwallet, createdAt: { [subwallet]: 610 }, earliest: 999, height: tip }).chain
  const { accounting, metrics } = accountingOf(chain, { calls: [], swapQueue: queue, checkpoints: store,
    ownFunds: { balancesAt: balancesOf({ 'btc-btc': 1_000n }), prices: tipPrices(tip) } })
  const result = await accounting.account(subwallet, undefined, { ownFunds: true })
  return { coins: coinsOf(result), own: ownOf(result), decision: decideOwnFunds(result.ownFunds!, [{ denom: 'btc-btc', amount: 1_000n }]),
    counters: metrics.flush().counters }
}

test('REVIEW3-node: on a tracing RPC synced afresh (first block 999, the own-funds checkpoint at 998), the account\'s own streaming swap that entered below that block stays held; the skip of a swap from no call of the account starts at the first block', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senders-resync-'))
  try {
    // The account's call at 630 deposited 1,000 btc-btc for a streaming swap into RUNE (`=:THOR.RUNE::0/30000/2`).
    const mine: ThornodeStreamingSwap = { id: txId(30), denom: 'btc-btc', deposit: 1_000n, swapped: 0n, initialHeight: 630 }
    const record = (id: string, from: string): ThornodeSwap => ({ id, from, denom: 'btc-btc', deposit: 1_000n, swapped: 0n, limit: false })
    // THORNode's whole queue does not list it (its advanced queue is listed only while enabled): the skip's start alone keeps it held.
    const { swapQueue, asked } = queueOf({ streaming: [mine], details: [record(txId(30), subwallet)] })
    const held = await resyncedReading(dir, swapQueue)
    assert.deepEqual(held.coins['btc-btc'], { shieldable: 0n, reasons: { swap_in_progress: 1_000n } })
    assert.equal(held.decision.granted, false)
    assert.deepEqual(held.own, {})
    assert.deepEqual(asked.map(item => item.query), ['limit_swaps', 'swap_queue', 'streaming_swaps', `swap_details ${txId(30)}`])
    assert.equal(held.counters['screening.senders.swap.index_short'], 1)
    // A stranger's streaming swap of the same coin that entered at or after the first block, from no call of the account: skipped, unasked.
    const recent: ThornodeStreamingSwap = { id: txId(33), denom: 'btc-btc', deposit: 5_000n, swapped: 0n, initialHeight: 999 }
    const stranger = queueOf({ streaming: [recent] })
    const free = await resyncedReading(dir, stranger.swapQueue)
    assert.deepEqual(free.coins['btc-btc'], { shieldable: 1_000n, reasons: {} })
    assert.deepEqual(free.decision, { granted: true })
    assert.deepEqual(stranger.asked.map(item => item.query), ['limit_swaps', 'swap_queue', 'streaming_swaps'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('REVIEW3-node: below the first block the account\'s swaps come from THORNode\'s whole queue: a market swap a halted queue keeps stays held; a stranger\'s holds nothing; nothing queued is own at once; once the window starts at or after the first block the whole queue is not read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senders-resync-'))
  try {
    // The account's call at 630 deposited 1,000 btc-btc for a market swap into RUNE.
    const market = (from: string, deposit = 1_000n): ThornodeSwap => ({ id: txId(30), from, denom: 'btc-btc', deposit, swapped: 0n, limit: false })
    // Trading halted: the regular queue keeps the account's market swap of its call at 630; neither LimitSwaps nor StreamingSwaps lists it.
    const halted = queueOf({ queue: [market(subwallet)] })
    const held = await resyncedReading(dir, halted.swapQueue)
    assert.deepEqual(held.coins['btc-btc'], { shieldable: 0n, reasons: { swap_in_progress: 1_000n } })
    assert.equal(held.decision.granted, false)
    assert.equal(held.counters['screening.senders.swap.queued'], 1)
    // Two items of one inbound and coin (THORNode keys its regular queue by inbound and index) add up, and the hold is never above the coin.
    const twice = await resyncedReading(dir, queueOf({ queue: [market(subwallet, 300n), market(subwallet, 400n)] }).swapQueue)
    assert.deepEqual(twice.coins['btc-btc'], { shieldable: 300n, reasons: { swap_in_progress: 700n } })
    // A stranger's swap of the same coin in the queue: the account's coin is own.
    const theirs = await resyncedReading(dir, queueOf({ queue: [market(carol, 9_000n)] }).swapQueue)
    assert.deepEqual(theirs.coins['btc-btc'], { shieldable: 1_000n, reasons: {} })
    assert.deepEqual(theirs.decision, { granted: true })
    // Own money never waits for the resync: nothing of the account's queued, own at once.
    const none = await resyncedReading(dir, queueOf({}).swapQueue)
    assert.deepEqual(none.own, { 'btc-btc': '1000' })
    assert.deepEqual(none.decision, { granted: true })
    // The whole queue that cannot be read whole: every secured coin held; one that fails: unavailable.
    const large: SwapQueue = createSwapQueue({ queries: { limitSwaps: async () => ({ swaps: [], total: 0, hasNext: false }), streamingSwaps: async () => [],
      swapDetails: async () => undefined, swapQueue: async () => { throw new FundingSourcesAnswerTooLargeError() } } })
    const unknown = await resyncedReading(dir, large)
    assert.deepEqual(unknown.coins['btc-btc'], { shieldable: 0n, reasons: { swap_in_progress: 1_000n } })
    const failing: SwapQueue = createSwapQueue({ queries: { limitSwaps: async () => ({ swaps: [], total: 0, hasNext: false }), streamingSwaps: async () => [],
      swapDetails: async () => undefined, swapQueue: async () => { throw new Error('connection refused') } } })
    await assert.rejects(resyncedReading(dir, failing), V2ScreeningUnavailableError)
    // 28,800 blocks on, the window starts at or after the first block: the calls are read in full again, and the whole queue is not asked.
    const later = queueOf({ queue: [market(subwallet)] })
    const after = await resyncedReading(dir, later.swapQueue, 999 + SENDERS_SWAP_WINDOW_BLOCKS + 2)
    assert.deepEqual(later.asked.map(item => item.query), ['limit_swaps', 'streaming_swaps'])
    assert.equal(after.counters['screening.senders.swap.index_short'], undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('REVIEW2-node H1: THORNode\'s queue that cannot be read whole holds every secured coin; one that cannot be read is unavailable; a swap both the window and THORNode name counts once', async () => {
  const unknown: SwapQueue = { queued: async () => 'unknown' }
  const whole = await ownReading(630 + 36_000, LIMIT_MEMO, unknown)
  assert.deepEqual(whole.coins['btc-btc'], { shieldable: 0n, reasons: { swap_in_progress: 1_000n } })
  assert.equal(whole.counters['screening.senders.swap.queue_unknown'], 1)
  const down: SwapQueue = { queued: async () => { throw new Error('connection refused') } }
  await assert.rejects(ownReading(630 + 36_000, LIMIT_MEMO, down), V2ScreeningUnavailableError)
  // Inside the window the deposit (600 of 1,000) is open in both: 600, not 1,200; THORNode's larger rest wins (it has swapped none).
  const both = await ownReading(1_000, LIMIT_MEMO, queueOf({ limit: [openLimit(600n)] }).swapQueue, { amount: '600' })
  assert.deepEqual(both.coins['btc-btc'], { shieldable: 400n, reasons: { swap_in_progress: 600n } })
})
