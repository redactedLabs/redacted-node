import assert = require('node:assert/strict')
import test = require('node:test')
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'

import { memoAssetChain, memoScreeningTargets, SHORT_CODE_CHAINS, stageableAddPool } from './memo'
import { relayScreeningNeeds } from './targets'
import {
  V2OwnFundsRefusedError, V2OwnFundsUnavailableError, V2ScreeningInProgressError, V2ScreeningRefusedError, V2ScreeningUnavailableError, V2ShieldHeldBackError,
} from './errors'
import { createRelayScreening, createShieldAccounting } from './relayScreening'
import { Screener, ScreeningTarget } from './screener'
import { isChainAddress } from './addresses'
import {
  END_BLOCK, FlowEvent, FundingReport, FundingSourceReader, FundingSourcesNotSubwalletError, FundingSourcesTooManyError,
  FundingSourcesUnexplainedError, FundingSourcesBudgetError, FundingSourcesAnswerTooLargeError, FundingSourcesInProgressError,
} from './fundingSources'
import { sourceKey } from './holdBack'
import { decideOwnFunds } from './ownFunds'

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const reviewed = new Set(['rj'])
const unscreenable = (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable'
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const btc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const eth = '0x0000000000000000000000000000000000000001'
const shieldOf = (subwallet: string, amount = '10', denom = 'rune', root?: string) =>
  ({ shield_from_subwallet: { subwallet, amount: { denom, amount }, ...(root ? { root } : {}) } })
/**
 * A reading of `subwallet` in which each source paid one credit of `amount` (external accounts
 * on THORChain, Layer-1 senders through Midgard); the balance is their sum.
 */
const report = (subwallet: string, credits: Array<{ address: string; chain: string; amount: bigint }>, denom = 'rune'): FundingReport => {
  const events: FlowEvent[] = credits.map((credit, index) => credit.chain === 'THOR'
    ? { kind: 'transfer', at: { height: 50 + index, index: 0, event: 0 }, tx: `T${index}`, scope: '0', from: credit.address, to: subwallet,
      coins: [{ denom, amount: credit.amount }], credit: { kind: 'external', sources: [{ address: credit.address, chain: 'THOR' }], via: [] } }
    : { kind: 'payout', at: { height: 50 + index, index: END_BLOCK, event: 0 }, id: `P${index}`, to: subwallet,
      coins: [{ denom, amount: credit.amount }], senders: [{ kind: 'external', address: credit.address, chains: [credit.chain] }] })
  const balance = credits.reduce((sum, credit) => sum + credit.amount, 0n)
  const balances = new Map(balance ? [[denom, balance]] : [])
  return { subwallet, height: 100, balances: new Map(balances), flow: {
    subwallet, height: 100, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balances]]), slack: new Map(),
  } }
}
const readerOf = (read: FundingSourceReader['sources'], knownRoot: FundingSourceReader['knownRoot'] = async () => true): FundingSourceReader =>
  ({ sources: read, knownRoot })

test('every memo form K accepts yields its destinations, refunds, paired addresses and affiliates', () => {
  const destination = thor(4)
  const affiliate = thor(5)
  const cases: Array<[string, string, Array<{ value: string; chain: string; purpose: string }>]> = [
    // Verbatim THORNode /quote/swap memos (launch/chain-snapshot/thornode-quote-memos.txt).
    [`=:e:${eth}:505156/1/0:rj:50`, 'THOR', [{ value: eth, chain: 'ETH', purpose: 'memo_destination' }]],
    [`=:b:${btc}:15489/1/0:rj:50`, 'THOR', [{ value: btc, chain: 'BTC', purpose: 'memo_destination' }]],
    [`=:s:${eth}:1755428/1/0:rj:50`, 'THOR', [{ value: eth, chain: 'BSC', purpose: 'memo_destination' }]],
    [`=:e:${eth}:6190966/1/0`, 'BTC', [{ value: eth, chain: 'ETH', purpose: 'memo_destination' }]],
    [`=:r:${destination}:23636082415/1/0:rj:50`, 'BTC', [{ value: destination, chain: 'THOR', purpose: 'memo_destination' }]],
    [`=:BTC-BTC:${destination}:16388/1/0:rj:50`, 'THOR', [{ value: destination, chain: 'THOR', purpose: 'memo_destination' }]],
    [`=:ETH.USDC:${eth}:1357227729/1/0:rj:50`, 'THOR', [{ value: eth, chain: 'ETH', purpose: 'memo_destination' }]],
    // Refund address and affiliates other than the reviewed `rj`.
    [`=:b:${btc}/${destination}:0/1/0:rj/${affiliate}:10/10`, 'THOR', [
      { value: btc, chain: 'BTC', purpose: 'memo_destination' },
      { value: destination, chain: 'THOR', purpose: 'memo_refund' },
      { value: affiliate, chain: 'THOR', purpose: 'memo_affiliate' },
    ]],
    // Destinations on other chains, in the formats THORNode reads as addresses.
    ['=:BTC.BTC:1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'THOR', [{ value: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', chain: 'BTC', purpose: 'memo_destination' }]],
    ['=:tr:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 'THOR', [{ value: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', chain: 'TRON', purpose: 'memo_destination' }]],
    ['=:x:rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', 'THOR', [{ value: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', chain: 'XRP', purpose: 'memo_destination' }]],
    ['=:ETH.ETH:0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', 'THOR', [{ value: '0xd8da6bf26964af9d7eed9e03e53415d37aa96045', chain: 'ETH', purpose: 'memo_destination' }]],
    // All-caps THORChain accounts are the same account.
    [`=:BTC.BTC:${destination.toUpperCase()}`, 'THOR', [{ value: destination, chain: 'THOR', purpose: 'memo_destination' }]],
    // Empty destination: paid to the sender (the sub-wallet).
    ['=:e:', 'THOR', []],
    // LP add with a paired address, and exits without an address.
    [`+:BTC.BTC:${btc}:${affiliate}:100`, 'THOR', [
      { value: btc, chain: 'BTC', purpose: 'memo_paired_address' },
      { value: affiliate, chain: 'THOR', purpose: 'memo_affiliate' },
    ]],
    // A THORChain pool: THORNode keys a native add by its sender, both sides (handler.go `getMsgAddLiquidityFromMemo`): nothing to stage.
    ['+:THOR.TCY', 'THOR', []],
    ['+:THOR.RUJI:::', 'THOR', []],
    ['-:BTC.BTC:10000', 'THOR', []],
    // The secured-asset exit: the Layer-1 address of the asset's own chain.
    [`secure-:${btc}`, 'BTC', [{ value: btc, chain: 'BTC', purpose: 'secured_exit_l1' }]],
    [`SECURE-:${eth}`, 'ETH', [{ value: eth, chain: 'ETH', purpose: 'secured_exit_l1' }]],
  ]
  for (const [memo, assetChain, expected] of cases) {
    assert.deepEqual(memoScreeningTargets(memo, { assetChain, reviewedAffiliates: reviewed }), expected, memo)
  }
  // Every THORNode short code maps to its chain, and full ids are read case-insensitively.
  for (const [code, chain] of Object.entries(SHORT_CODE_CHAINS)) assert.equal(memoAssetChain(code), chain)
  assert.equal(memoAssetChain('btc.btc'), 'BTC')
  assert.equal(memoAssetChain('THOR.RUJI'), 'THOR')
  assert.equal(memoAssetChain('ETH/ETH'), 'THOR')
})

test('memo forms that cannot be screened are refused', () => {
  for (const [memo, assetChain] of [
    // THORNames: re-pointable after screening, so refused (except reviewed affiliates).
    [`=:b:${btc}::someaffiliate:20`, 'THOR'],
    [`=:b:${btc}::rj/somename:10/10`, 'THOR'],
    ['=:e:somename', 'THOR'],
    ['=:b:rj', 'THOR'],
    [`=:b:${btc}/somename`, 'THOR'],
    ['+:BTC.BTC:somename', 'THOR'],
    ['secure-:somename', 'BTC'],
    // A destination that is not an address of the asset's chain, or a refund off THORChain.
    [`=:b:${eth}`, 'THOR'],
    [`=:e:${btc}`, 'THOR'],
    ['=:d:1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'THOR'],
    ['=:b:16L5yRNPTuciSgXGHqYwn9N6NeoKqopAz', 'THOR'], // Base58Check checksum broken
    [`=:b:${btc}/${btc}`, 'THOR'],
    [`secure-:${eth}`, 'BTC'],
    // A Layer-1 pool add without its paired address could complete a position staged by anyone (review H3).
    ['+:BTC.BTC', 'THOR'], ['+:BTC.BTC::', 'THOR'], ['a:ETH.ETH', 'THOR'],
    // NODE STEP 3: so in the secured spelling, which THORNode adds to the same Layer-1 pool and record, and by a short code.
    ['+:BTC-BTC', 'THOR'], ['+:BTC-BTC:::', 'THOR'], ['ADD:eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'THOR'], ['+:b', 'THOR'], ['+:e::rj:50', 'THOR'],
    [`=:e:${eth}:0/1/0:rj:50:aggregator`, 'THOR'], // a DEX aggregator suffix
    [`=:unknown:${eth}`, 'THOR'],
    [`=:e:${eth}/`, 'THOR'],
    [`=:e:/${thor(1)}`, 'THOR'],
    [`=:e:${eth}/${thor(1)}/${thor(2)}`, 'THOR'],
    [`=:b:${btc}::rj/:10`, 'THOR'],
    [`secure-:${thor(1)}`, 'BTC'], // never to a THORChain account
    [`secure-:${btc}:x`, 'BTC'],
    ['secure-:', 'BTC'],
    [`secure-:${btc}`, 'THOR'],
    [`secure+:${thor(1)}`, 'BTC'],
    [`trade-:${btc}`, 'BTC'],
    [`loan+:BTC.BTC:${btc}`, 'THOR'],
    [`=<:BTC.BTC:${btc}:1`, 'THOR'],
    ['~:name:THOR:thor1abc', 'THOR'],
    ['', 'THOR'], ['with space:x', 'THOR'], ['x'.repeat(251), 'THOR'],
  ]) {
    assert.throws(() => memoScreeningTargets(memo, { assetChain, reviewedAffiliates: reviewed }), unscreenable, memo)
  }
})

// REVIEW1-node (errata E-101 (1)): a swap or limit swap to a trade asset credits the destination's trade account, which a Spending account
// never leaves (as `trade+`): refused, to the account itself or to anyone, under every swap alias; a target THORNode pays as a bank coin
// (native, secured, synth, a short code) is screened as before.
test('REVIEW1-node: a swap or limit swap to a trade asset (BTC~BTC) is refused; native, secured, synth and short-code targets are screened', () => {
  const account = thor(9, 32)
  for (const memo of [`=:BTC~BTC:${account}:1`, `=:BTC~BTC::1`, `SWAP:ETH~USDC-0XA0B8:${account}`, `s:btc~btc:${thor(1)}`, `=:THOR~RUNE:${thor(1)}`,
    `=:BTC~BTC:${thor(1)}/${thor(2)}:0/1/0`]) {
    assert.throws(() => memoScreeningTargets(memo, { assetChain: 'THOR', reviewedAffiliates: reviewed }), unscreenable, memo)
  }
  assert.throws(() => memoScreeningTargets(`=<:BTC~BTC:${account}:1`, { assetChain: 'THOR', reviewedAffiliates: reviewed, zeroAmountDeposits: true }), unscreenable)
  for (const [memo, chain] of [[`=:BTC.BTC:${btc}:1`, 'BTC'], [`=:BTC-BTC:${account}:1`, 'THOR'], [`=:BTC/BTC:${account}:1`, 'THOR'], [`=:b:${btc}`, 'BTC']]) {
    assert.deepEqual(memoScreeningTargets(memo, { assetChain: 'THOR', reviewedAffiliates: reviewed }).map(target => [target.purpose, target.chain]),
      [['memo_destination', chain]], memo)
  }
  assert.deepEqual(memoScreeningTargets(`=<:BTC-BTC:${account}:1`, { assetChain: 'THOR', reviewedAffiliates: reviewed, zeroAmountDeposits: true }).length, 1)
})

/** Genuine development proofs of the one fee rule (cosmwasm-prefixed test chain). */
const fixtures = JSON.parse(readFileSync(join(__dirname, '../fixtures/one-rule-fee-policy-dev.json'), 'utf8')) as
  Array<{ name: string; message: Record<string, Record<string, unknown>> }>
const fixture = (name: string) => structuredClone(fixtures.find(item => item.name === name)!.message)

test('relay targets: recipients, sub-wallets, call destinations and contracts from genuine messages', () => {
  const options = { reviewedAffiliates: reviewed, addressPrefix: 'cosmwasm' }
  const withdraw = fixture('withdraw')
  assert.deepEqual(relayScreeningNeeds([withdraw], options).targets, [
    { address: withdraw.withdraw.recipient, chain: 'THOR', purpose: 'withdraw_recipient' },
  ])
  const transfer = fixture('transfer_to_subwallet')
  assert.deepEqual(relayScreeningNeeds([transfer], options).targets, [
    { address: transfer.transfer_to_subwallet.subwallet, chain: 'THOR', purpose: 'subwallet' },
  ])
  const bank = fixture('call_subwallet_bank_send')
  const bankCall = (bank.call_subwallet.calls as Array<Record<string, Record<string, string>>>)[0]
  assert.deepEqual(relayScreeningNeeds([bank], options).targets, [
    { address: bankCall.bank_send.to_address, chain: 'THOR', purpose: 'call_bank_recipient' },
  ])
  const call = fixture('call_subwallet')
  const contract = (call.call_subwallet.calls as Array<Record<string, Record<string, string>>>)[0].wasm_execute.contract_addr
  const bundle = relayScreeningNeeds([fixture('transfer_to_subwallet'), call], options)
  assert.deepEqual(bundle.targets.map(target => target.purpose), ['subwallet', 'call_contract'])
  assert.equal(bundle.targets[1].address, contract)
  for (const name of ['call_subwallet_claim', 'call_subwallet_claim_swap', 'call_subwallet_discounted']) {
    assert(relayScreeningNeeds([fixture(name)], options).targets.every(target => target.purpose === 'call_contract'))
  }
})

test('an exit is a relay of withdrawals and calls of a sub-wallet only; value that goes in, a merge, an account and a bundle with a funding transfer are none', () => {
  const options = { reviewedAffiliates: reviewed, addressPrefix: 'cosmwasm' }
  // The two actions the contract's emergency exit opens to anyone: a withdrawal, and a call (positions are closed and moved through it).
  for (const name of ['withdraw', 'withdraw_zero_fee', 'call_subwallet', 'call_subwallet_bank_send', 'call_subwallet_claim', 'call_subwallet_claim_swap', 'call_subwallet_discounted']) {
    assert.equal(relayScreeningNeeds([fixture(name)], options).exit, true, name)
  }
  assert.equal(relayScreeningNeeds([fixture('withdraw'), fixture('call_subwallet')], options).exit, true, 'also two of them in one relay')
  // A funding transfer puts value into a Spending account, a shield moves it into the Reserve, a merge and an account creation name no address.
  for (const name of ['transfer_to_subwallet', 'transfer_to_subwallet_unbound']) assert.equal(relayScreeningNeeds([fixture(name)], options).exit, undefined, name)
  const subwallet = thor(9, 32)
  for (const message of [shieldOf(subwallet), { merge_reserve_notes: {} }, { create_subwallet: {} }, { register_control: {} }]) {
    assert.equal(relayScreeningNeeds([message], options).exit, undefined, Object.keys(message)[0])
  }
  // The funding bundle (a transfer, then a call of the same sub-wallet) is not made of exits only: it keeps the rules of a funding transfer.
  assert.equal(relayScreeningNeeds([fixture('transfer_to_subwallet'), fixture('call_subwallet')], options).exit, undefined)
  assert.equal(relayScreeningNeeds([fixture('withdraw'), shieldOf(subwallet)], options).exit, undefined, 'one message that is not an exit')
  assert.equal(relayScreeningNeeds([], options).exit, undefined)
})

test('addresses inside contract messages are found, including nested base64 messages, keys and memos', () => {
  const subwallet = thor(9, 32)
  const product = thor(3, 32)
  const nestedRecipient = thor(6)
  const message = (msg: unknown) => ({ call_subwallet: { subwallet, calls: [{ wasm_execute: { contract_addr: product, msg: b64(msg), funds: [] } }], relayer_fee: null } })
  const needs = relayScreeningNeeds([message({
    account: { execute: { msgs: [
      { wasm: { execute: { contract_addr: thor(7, 32), msg: b64({ transfer: { recipient: nestedRecipient.toUpperCase() } }), funds: [] } } },
      { bank: { send: { to_address: thor(8), amount: [{ denom: 'rune', amount: '1' }] } } },
      { deposit: { memo: `=:e:${eth}:1/1/0` } },
    ] } },
    weights: { [thor(10)]: '1' },
    evm: '0xABCDEF0000000000000000000000000000000001',
    taproot: 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297',
    denom: 'x/nami-index-nav-thor1abc-rcpt',
  })], { reviewedAffiliates: reviewed })
  assert.deepEqual(needs.targets.map(target => [target.address, target.chain, target.purpose]), [
    [product, 'THOR', 'call_contract'],
    [thor(7, 32), 'THOR', 'call_message_address'],
    [nestedRecipient, 'THOR', 'call_message_address'],
    [thor(8), 'THOR', 'call_message_address'],
    [eth, 'ETH', 'memo_destination'],
    [thor(10), 'THOR', 'call_message_address'],
    ['0xabcdef0000000000000000000000000000000001', 'ETH', 'call_message_address'],
    ['bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297', 'BTC', 'call_message_address'],
  ])
  // Unknown chains inside a message, non-JSON messages and nested secured exits are unscreenable.
  for (const bad of [
    { receiver: toBech32('osmo', new Uint8Array(20).fill(1)) },
  ]) {
    const needsBad = relayScreeningNeeds([message(bad)], { reviewedAffiliates: reviewed })
    assert(needsBad.targets.some(target => target.chain === 'BECH32:osmo'))
  }
  assert.throws(() => relayScreeningNeeds([{ call_subwallet: { subwallet, calls: [{ wasm_execute: { contract_addr: product, msg: Buffer.from('not json').toString('base64'), funds: [] } }] } }],
    { reviewedAffiliates: reviewed }), unscreenable)
  assert.throws(() => relayScreeningNeeds([message({ exit: { memo: `secure-:${btc}` } })], { reviewedAffiliates: reviewed }), unscreenable)
})

test('every address format inside a message is found; what cannot be read is refused (review finding)', () => {
  const subwallet = thor(9, 32)
  const product = thor(3, 32)
  const call = (msg: unknown) => ({ call_subwallet: { subwallet, calls: [{ wasm_execute: { contract_addr: product, msg: b64(msg), funds: [] } }], relayer_fee: null } })
  const found = (msg: unknown) => relayScreeningNeeds([call(msg)], { reviewedAffiliates: reviewed }).targets.slice(1)
    .map(target => [target.address, target.chain])
  const sui = `0x${'ab'.repeat(32)}`
  const sol = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
  assert.deepEqual(found({
    legacy: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', tron: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', xrp: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh',
    sol, sui, doge: 'D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1', zec: 't1Hxw6JqWMnhDK5jRCieg5bFHM2qt7UtQvu',
    bch: 'qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a', bare_evm: 'd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
  }), [
    ['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'BTC'], ['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'BCH'],
    ['TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 'TRON'], ['rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh', 'XRP'], [sol, 'SOL'], [sui, 'SUI'],
    ['D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1', 'DOGE'], ['t1Hxw6JqWMnhDK5jRCieg5bFHM2qt7UtQvu', 'ZEC'],
    ['qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a', 'BCH'], ['0xd8da6bf26964af9d7eed9e03e53415d37aa96045', 'ETH'],
    // Bare 20-byte hex is also screened as the THORChain account it encodes.
    [toBech32('thor', Buffer.from('d8dA6BF26964aF9D7eEd9e03E53415D37aA96045', 'hex')), 'THOR'],
  ])
  // JSON as plain text, lists, URLs, base64 text and keys are searched too.
  assert.deepEqual(found({
    json: JSON.stringify({ to: thor(6) }),
    list: `${thor(7)}, ${btc};${eth}`,
    url: `https://example.com/pay?to=${thor(8)}&amount=5`,
    text: Buffer.from(`send to ${sol} please`).toString('base64'),
    keyed: { [sol]: '1', min_return: '100', price: '0.00012' },
  }), [
    [thor(6), 'THOR'], [thor(7), 'THOR'], [btc, 'BTC'], [eth, 'ETH'], [thor(8), 'THOR'], [sol, 'SOL'], [sol, 'SOL'],
  ])
  // Names, numbers, hashes and denominations are not destinations (review: no false refusals).
  assert.deepEqual(found({
    denom: 'ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2', pool: 'BTC.BTC', amount: '340282366920938463463374607431768211455',
    hash: 'A'.repeat(64), secured: 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', side: 'base', words: 'provide_liquidity_with_slippage',
    tron: 'tron-usdt-tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t', tif: 'GoodTilCancelled', cid: 'QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG',
    pair: 'a:1', asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48',
  }), [['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'ETH']], 'only the asset string: the denomination names the coin')
  // An address of an unknown chain is kept (the screener refuses its chain).
  const unknownVersion = '8FBBovnZAiFPSFC5hqqHg33XRTHn6oJYVQ' // Base58Check, version 0x12
  assert.deepEqual(found({ other: unknownVersion }), [[unknownVersion, 'BASE58']])
  // Binary payloads, unreadable JSON, unknown address-like tokens and THORNode memos that pay or execute are refused.
  for (const bad of [
    { blob: Buffer.from(Array.from({ length: 48 }, (_, index) => (index * 37 + 11) % 256)).toString('base64') },
    { json: '{"to": ' },
    { opaque: 'Zx9Qw3Er5Ty7Ui9Op1As3Df5Gh7Jk9' },
    { memo: `x:${thor(6)}:payload` },
    { memo: `r:${thor(6)}` },
    { memo: 'a:BTC.BTC' },
    { memo: `=:BTC.BTC:${btc}:0/1/0:someaffiliate:10` },
  ]) {
    assert.throws(() => relayScreeningNeeds([call(bad)], { reviewedAffiliates: reviewed }), unscreenable, JSON.stringify(bad))
  }
})

test('a token\'s contract inside its denomination is no destination, for any token; the same contract anywhere else still is', () => {
  const usdt = '0xdac17f958d2ee523a2206206994597c13d831ec7'
  const other = '0x1111111111111111111111111111111111111111'
  const call = (msg: unknown) => ({ call_subwallet: { subwallet: thor(9, 32), calls: [{ wasm_execute: { contract_addr: thor(3, 32), msg: b64(msg), funds: [] } }], relayer_fee: null } })
  const found = (msg: unknown) => relayScreeningNeeds([call(msg)], { reviewedAffiliates: reviewed }).targets.slice(1).map(target => target.address)
  // Listed nowhere: a token of each EVM chain, one that is new too, and the products' tokens over it.
  for (const denom of [`eth-usdt-${usdt}`, `avax-usdc-${other}`, `bsc-btcb-${other}`, `base-new.coin-${other}`, `pol-usdc-${other}`]) {
    for (const name of [denom, `x/ghost-vault/${denom}`, `x/bow-xyk-${denom}-rune`, `x/bow-xyk-${denom}-eth-usdt-${usdt}`]) assert.deepEqual(found({ borrow: { denom: name } }), [], name)
  }
  assert.deepEqual(found({ pair: [`eth-usdt-${usdt}`, 'btc-btc'], [`eth-usdt-${usdt}`]: '1', nested: b64({ denom: `eth-usdt-${usdt}` }) }), [])
  // The contract without its denomination, in every form a payee is read in.
  for (const paid of [usdt, `0x${usdt.slice(2).toUpperCase()}`, `to:${usdt}`, `usdt-${usdt}`, `x/${usdt}`, `pay eth-usdt-${usdt}`, `eth-usdt-${usdt}?`, `eth-usdt-${usdt},`]) {
    assert.deepEqual(found({ recipient: paid }), [usdt], paid)
  }
  assert.deepEqual(found({ memo: `=:ETH.USDT:${usdt}:1/1/0` }), [usdt])
  // An address beside the coin's name in one string stays a destination.
  assert.deepEqual(found({ denom: `x/pay-eth-usdt-${usdt}-${other}` }), [other])
  assert.deepEqual(found({ denom: `x/${other}/eth-usdt-${usdt}` }), [other])
  assert.deepEqual(found({ denom: `eth-usdt-${usdt}/${thor(6)}` }), [thor(6)])
  // A chain without such addresses, a longer chain name and a name of more parts are no token's denomination.
  for (const name of [`btc-usdt-${usdt}`, `xeth-usdt-${usdt}`, `eth-pay-to-${usdt}`]) assert.deepEqual(found({ denom: name }), [usdt], name)
})

test('native deposits, shielding and actions without addresses', () => {
  const subwallet = thor(9, 32)
  const deposit = (memo: string, asset = { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }) =>
    ({ call_subwallet: { subwallet, calls: [{ thorchain_deposit: { denom: 'rune', asset, amount: '10', memo } }], relayer_fee: null } })
  assert.deepEqual(relayScreeningNeeds([deposit(`=:b:${btc}`)], { reviewedAffiliates: reviewed }).targets,
    [{ address: btc, chain: 'BTC', purpose: 'memo_destination' }])
  assert.deepEqual(relayScreeningNeeds([deposit(`secure-:${btc}`, { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: true })], { reviewedAffiliates: reviewed }).targets,
    [{ address: btc, chain: 'BTC', purpose: 'secured_exit_l1' }])
  assert.throws(() => relayScreeningNeeds([deposit(`=:b:${btc}::name-x:5`)], { reviewedAffiliates: reviewed }), unscreenable)
  const shield = relayScreeningNeeds([shieldOf(subwallet, '25', 'btc-btc')], { reviewedAffiliates: reviewed })
  assert.deepEqual(shield.targets, [{ address: subwallet, chain: 'THOR', purpose: 'subwallet' }])
  assert.deepEqual(shield.fundingSourcesOf, [{ subwallet, amount: { denom: 'btc-btc', amount: 25n } }])
  for (const amount of [undefined, { denom: 'rune' }, { denom: 'rune', amount: '-1' }, { denom: '', amount: '1' }, { denom: 'rune', amount: 1 }]) {
    assert.throws(() => relayScreeningNeeds([{ shield_from_subwallet: { subwallet, amount } }], { reviewedAffiliates: reviewed }), unscreenable)
  }
  for (const action of ['merge_reserve_notes', 'create_subwallet', 'register_control']) {
    assert.deepEqual(relayScreeningNeeds([{ [action]: {} }], { reviewedAffiliates: reviewed }), { targets: [], fundingSourcesOf: [] })
  }
  assert.throws(() => relayScreeningNeeds([{ withdraw: { recipient: 'not-an-address' } }], { reviewedAffiliates: reviewed }), unscreenable)
  assert.throws(() => relayScreeningNeeds([{ unknown_action: {} }], { reviewedAffiliates: reviewed }), unscreenable)
})

// --- composition ----------------------------------------------------------------------

const recordingScreener = (flagged: Record<string, 'flagged' | 'unscreenable'> = {}) => {
  const screened: ScreeningTarget[][] = []
  const asked: ScreeningTarget[][] = []
  const twinned: ScreeningTarget[][] = []
  const screener: Screener = {
    async screen(targets) {
      screened.push(targets)
      for (const target of targets) {
        const verdict = flagged[sourceKey(target)]
        if (verdict) throw new V2ScreeningRefusedError(verdict)
      }
      return { degraded: false }
    },
    async verdicts(targets) {
      asked.push(targets)
      return new Map(targets.map(target => [sourceKey(target), flagged[sourceKey(target)] ?? 'clean']))
    },
    async sameKeyFlags(twins) {
      twinned.push(twins)
      return new Set(twins.filter(twin => flagged[sourceKey(twin)] === 'flagged').map(twin => sourceKey(twin)))
    },
    mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
    describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
  }
  return { screener, screened, asked, twinned }
}
const screeningWith = (screener: Screener, fundingSources?: FundingSourceReader, deadlineMs?: number) => createRelayScreening({
  screener, reviewedAffiliates: ['rj'], ...(deadlineMs ? { deadlineMs } : {}),
  ...(fundingSources ? { accounting: createShieldAccounting({ screener, fundingSources }) } : {}),
})

test('every target is screened; a shield screens its sub-wallet, then the sources of its funds without refusing any', async () => {
  const subwallet = thor(9, 32)
  const { screener, screened, asked } = recordingScreener()
  const screening = screeningWith(screener, readerOf(async () => report(subwallet, [
    { address: thor(13), chain: 'THOR', amount: 6n }, { address: btc, chain: 'BTC', amount: 4n },
  ])))
  await screening([{ call_subwallet: { subwallet, calls: [{ thorchain_deposit: { denom: 'rune',
    asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '10',
    memo: `=:b:${btc}::rj/${thor(12)}:5/5` } }] } }])
  assert.deepEqual(screened[0].map(target => [target.address, target.chain, target.purpose]), [
    [btc, 'BTC', 'memo_destination'],
    [thor(12), 'THOR', 'memo_affiliate'],
  ])
  await screening([shieldOf(subwallet)])
  assert.deepEqual(screened[1].map(target => [target.address, target.chain, target.purpose]), [[subwallet, 'THOR', 'subwallet']])
  // The accounting asks for the sub-wallet's own verdict (a flagged one holds back everything in it), then for its funding sources.
  assert.deepEqual(asked[0].map(target => [target.address, target.chain, target.purpose]), [[subwallet, 'THOR', 'subwallet']])
  assert.deepEqual(asked[1].map(target => [target.address, target.chain, target.purpose]).sort(), [
    [thor(13), 'THOR', 'subwallet_funding_source'], [btc, 'BTC', 'subwallet_funding_source'],
  ].sort())
  // A shield larger than the traced balance moves funds that arrived later: retry, not a pass,
  // decided on the reading before anything is screened.
  await assert.rejects(screening([shieldOf(subwallet, '11')]), V2ScreeningUnavailableError)
  await assert.rejects(screening([shieldOf(subwallet, '1', 'btc-btc')]), V2ScreeningUnavailableError)
  assert.equal(asked.length, 2)
  // Nothing to screen: the screener is not called.
  await screening([{ merge_reserve_notes: {} }])
  assert.equal(screened.length, 4)
})

test('a shield above the shieldable amount is refused with what may be shielded and why the rest is held back', async () => {
  const subwallet = thor(9, 32)
  const credits = [{ address: thor(13), chain: 'THOR', amount: 600n }, { address: btc, chain: 'BTC', amount: 400n }]
  const { screener } = recordingScreener({ [`BTC:${btc}`]: 'flagged' })
  const screening = screeningWith(screener, readerOf(async () => report(subwallet, credits)))
  // At most the shieldable amount passes, exactly.
  await screening([shieldOf(subwallet, '600')])
  await assert.rejects(screening([shieldOf(subwallet, '601')]), (error: unknown) => {
    assert(error instanceof V2ShieldHeldBackError)
    assert.equal(error.kind, 'held_back')
    assert.deepEqual(error.body(), {
      shieldable: { denom: 'rune', amount: '600' },
      held_back: { denom: 'rune', balance: '1000', shieldable: '600', held_back: '400', reasons: [{ reason: 'flagged_source', amount: '400' }] },
      height: 100,
    })
    // No address, list name or Ozone detail in what the client learns.
    assert(!JSON.stringify(error.body()).includes(btc) && !error.message.includes(btc))
    return true
  })
  // The sub-wallet itself flagged: the shield is refused whole, as before (the relay screens it as a target first).
  const own = recordingScreener({ [`THOR:${subwallet}`]: 'flagged' })
  await assert.rejects(screeningWith(own.screener, readerOf(async () => report(subwallet, credits)))([shieldOf(subwallet, '1')]),
    (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
})

test('a flagged sub-wallet holds back everything in it: no coin shieldable, no own value, whatever its history shows', async () => {
  const subwallet = thor(9, 32)
  const credits = [{ address: thor(13), chain: 'THOR', amount: 600n }, { address: btc, chain: 'BTC', amount: 400n }]
  const flagged = recordingScreener({ [`THOR:${subwallet}`]: 'flagged' })
  const accounting = createShieldAccounting({ screener: flagged.screener, fundingSources: readerOf(async () => report(subwallet, credits)) })
  const result = await accounting.account(subwallet, undefined, { ownFunds: true })
  assert.deepEqual([...result.coins.values()].map(coin => [coin.denom, coin.balance, coin.shieldable, coin.heldBack, Object.fromEntries(coin.reasons)]),
    [['rune', 1_000n, 0n, 1_000n, { flagged_source: 1_000n }]])
  assert.deepEqual([result.deficits, result.shields, result.flaggedSources, result.height], [0, [], [], 100])
  assert.deepEqual([result.ownFunds?.own.size, result.ownFunds?.swapRunning], [0, false])
  assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'rune', amount: 1n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: 'rune', amount: 0n }] })
  // Only the sub-wallet itself was asked about: its funding sources are not screened, nothing of them matters (and nothing names a list).
  assert.deepEqual(flagged.asked.map(targets => targets.map(target => target.purpose)), [['subwallet']])
  // Not flagged (and screened clean): the haircut accounting as before; no verdict now: transient; one no list can screen: refused.
  const clean = await createShieldAccounting({ screener: recordingScreener().screener, fundingSources: readerOf(async () => report(subwallet, credits)) }).account(subwallet)
  assert.equal(clean.coins.get('rune')?.shieldable, 1_000n)
  const screener = { ...recordingScreener().screener, verdicts: async () => new Map<string, 'clean' | 'flagged' | 'unscreenable'>() } as Screener
  await assert.rejects(createShieldAccounting({ screener, fundingSources: readerOf(async () => report(subwallet, credits)) }).account(subwallet), V2ScreeningUnavailableError)
  const unsupported = { ...screener, verdicts: async () => new Map([[`THOR:${subwallet}`, 'unscreenable' as const]]) } as Screener
  await assert.rejects(createShieldAccounting({ screener: unsupported, fundingSources: readerOf(async () => report(subwallet, credits)) }).account(subwallet),
    (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
})

test('the reading must hold the shield\'s root: a newer action of the sub-wallet is waited for, never guessed', async () => {
  const subwallet = thor(9, 32)
  const root = 'ab'.repeat(32)
  const { screener } = recordingScreener()
  const heights: number[] = []
  let known = false
  const screening = screeningWith(screener, readerOf(async () => report(subwallet, [{ address: thor(13), chain: 'THOR', amount: 10n }]),
    async (asked, height) => { assert.equal(asked, root); heights.push(height); return known }))
  // The root came after the reading (the previous action is not in it yet): retry in a few seconds.
  await assert.rejects(screening([shieldOf(subwallet, '10', 'rune', root)]),
    (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 10)
  known = true
  await screening([shieldOf(subwallet, '10', 'rune', root)])
  assert.deepEqual(heights, [100, 100], 'checked at the reading height')
  assert.throws(() => relayScreeningNeeds([{ shield_from_subwallet: { subwallet, amount: { denom: 'rune', amount: '1' }, root: 'nope' } }],
    { reviewedAffiliates: reviewed }), unscreenable)
  // A failed root read is unavailable, never a pass.
  const broken = screeningWith(screener, readerOf(async () => report(subwallet, [{ address: thor(13), chain: 'THOR', amount: 10n }]),
    async () => { throw new Error('rpc down') }))
  await assert.rejects(broken([shieldOf(subwallet, '10', 'rune', root)]), V2ScreeningUnavailableError)
})

test('THORNames and missing source readers refuse; reader failures are unavailable, never a pass', async () => {
  const subwallet = thor(9, 32)
  const { screener } = recordingScreener()
  const nameCall = [{ call_subwallet: { subwallet, calls: [{ thorchain_deposit: { denom: 'rune',
    asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '10', memo: `=:b:${btc}::somename:5` } }] } }]
  await assert.rejects(screeningWith(screener)(nameCall), unscreenable)
  await assert.rejects(screeningWith(screener)([shieldOf(subwallet)]), unscreenable)
  await assert.rejects(screeningWith(screener, readerOf(async () => { throw new Error('rpc down') }))([shieldOf(subwallet)]),
    V2ScreeningUnavailableError)
  // A history this node cannot account for at all refuses, and says why (no address in it).
  for (const [error, detail] of [
    [new FundingSourcesTooManyError(), 'history_too_long'], [new FundingSourcesUnexplainedError(), 'history_unexplained'],
    [new FundingSourcesNotSubwalletError(), 'not_subwallet'],
    // A budget error (internal to the reader, which stops and continues instead) or an answer larger than the
    // tracing RPC's cap for a transaction it cannot skip: too long as well.
    [new FundingSourcesBudgetError({}), 'history_too_long'], [new FundingSourcesAnswerTooLargeError(), 'history_too_long'],
  ] as const) {
    await assert.rejects(screeningWith(screener, readerOf(async () => { throw error }))([shieldOf(subwallet)]),
      (thrown: unknown) => unscreenable(thrown) && (thrown as V2ScreeningRefusedError).detail === detail)
  }
  // A history read over several readings: "in progress" (503, retry in 5 s), never a refusal (owner's decision).
  await assert.rejects(screeningWith(screener, readerOf(async () => { throw new FundingSourcesInProgressError() }))([shieldOf(subwallet)]),
    (thrown: unknown) => thrown instanceof V2ScreeningInProgressError && thrown instanceof V2ScreeningUnavailableError &&
      thrown.kind === 'reading_in_progress' && thrown.retryAfterSeconds === 5)
  const hung = screeningWith(screener, readerOf(() => new Promise(() => undefined)), 1_000)
  await assert.rejects(hung([shieldOf(subwallet)]), V2ScreeningUnavailableError)
  // Verdicts that cannot be had now are unavailable too (fail closed).
  const unavailable: Screener = { ...screener, verdicts: async () => { throw new V2ScreeningUnavailableError() } }
  await assert.rejects(screeningWith(unavailable, readerOf(async () => report(subwallet, [{ address: thor(13), chain: 'THOR', amount: 10n }])))(
    [shieldOf(subwallet)]), V2ScreeningUnavailableError)
})

test('destinations must be addresses of their chain; names and look-alikes are not', () => {
  // Real addresses, and Base58Check vectors built with an independent encoder.
  const valid: Array<[string, string]> = [
    ['THOR', thor(1)], ['THOR', thor(1).toUpperCase()], ['GAIA', toBech32('cosmos', new Uint8Array(20).fill(2))],
    ['ETH', '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'], ['BSC', eth], ['AVAX', eth], ['BASE', eth], ['POL', eth],
    ['BTC', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'], ['BTC', '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy'],
    ['BTC', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'], ['BTC', 'BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4'],
    ['BTC', 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297'],
    ['LTC', 'LKKHMBjCU89fyFNgSRprDoD8Jb25N8uWvd'], ['LTC', 'M7zVKQKmtV5Rc7erVGVVC3khZbXxsS5HEX'],
    ['DOGE', 'D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1'], ['DOGE', '9rXbkMyi1S6thykRoXAZcY8fwUKYsy6cXE'],
    ['BCH', 'qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a'], ['BCH', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'],
    ['ZEC', 't1Hxw6JqWMnhDK5jRCieg5bFHM2qt7UtQvu'], ['ZEC', 't3Jex1rKwuh1bQFRrKpKGWDcDVZ8bbQuNrB'],
    ['TRON', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'], ['XRP', 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'],
    ['SOL', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'], ['SOL', '11111111111111111111111111111111'],
    ['SUI', `0x${'ab'.repeat(32)}`], ['TAO', '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY'],
    ['DOT', '15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5'],
    ['ADA', 'addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x'],
    ['XMR', '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A'],
  ]
  for (const [chain, address] of valid) assert.equal(isChainAddress(address, chain), true, `${chain} ${address}`)
  const invalid: Array<[string, string]> = [
    // THORName-shaped strings on every chain.
    ...['THOR', 'GAIA', 'ETH', 'BTC', 'LTC', 'DOGE', 'BCH', 'ZEC', 'TRON', 'XRP', 'SOL', 'SUI', 'ADA', 'DOT', 'TAO', 'XMR']
      .flatMap((chain): Array<[string, string]> => [[chain, 'rj'], [chain, 'somename'], [chain, 't1-affiliate_x+y'], [chain, 'x'.repeat(30)]]),
    // Right shape, wrong checksum or version; addresses of other chains.
    ['BTC', '16L5yRNPTuciSgXGHqYwn9N6NeoKqopAz'], ['BTC', 'mfcHP2WMCVLsVZA8yrovmhMgxNFW9r98xw'], ['BTC', 'D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1'],
    ['BTC', 'Bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'],
    ['LTC', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'], ['DOGE', 'LKKHMBjCU89fyFNgSRprDoD8Jb25N8uWvd'],
    ['ZEC', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'], ['TRON', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'],
    ['XRP', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'], ['ETH', btc], ['SUI', eth], ['SOL', 'abc'],
    ['GAIA', thor(1)], ['THOR', toBech32('cosmos', new Uint8Array(20).fill(2))], ['THOR', `${thor(1).slice(0, -1)}q`],
    ['UNKNOWN', eth], ['BCH', 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a'],
  ]
  for (const [chain, address] of invalid) assert.equal(isChainAddress(address, chain), false, `${chain} ${address}`)
})

test('audit: a payout to, or funds from, another encoding of a listed key are refused or held back (same-key twins)', async () => {
  const { mkdtempSync, rmSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const client = require('./ozone-client') as typeof import('./ozone-client')
  const { base58Xrp } = require('./ozone-client/encoding') as typeof import('./ozone-client/encoding')
  const { createScreener } = require('./screener') as typeof import('./screener')
  const { createScreeningLog } = require('./log') as typeof import('./log')
  const { createOzoneProvider } = require('./provider') as typeof import('./provider')
  const dir = mkdtempSync(join(tmpdir(), 'redacted-twins-'))
  try {
    const bytes = (fill: number) => new Uint8Array(20).fill(fill)
    const H = bytes(0x22) // a listed Bitcoin key (P2WPKH)
    const X = bytes(0x11) // a listed EVM key
    const Y = bytes(0x33) // a listed THORChain account
    const listed = { code: 'OFAC_SDN', source: 'ofac_sdn', category: 'sanctions' as const, risk: 'severe' as const, text: 'Listed' }
    const signing = client.loadPrivateKey(client.generateSigningKey().seedHex)
    const built = client.buildSnapshot({
      version: 1, builtAt: new Date(Date.now() - 60_000).toISOString(),
      sources: [{ id: 'ofac_sdn', name: 'test', kind: 'sanctions', entries: 3 }],
      records: [
        { key: 'btc:' + client.segwitEncode('bc', 0, H), reasons: [listed] },
        { key: 'evm:0x' + '11'.repeat(20), reasons: [listed] },
        { key: 'thor:' + toBech32('thor', Y), reasons: [listed] },
      ],
    }, signing)
    const ozone = new client.OzoneClient({ trustedKeys: [signing.publicKey.spec], manifestUrls: ['https://ozone.example/api/v1/snapshot'] })
    ozone.loadFromBytes(built.manifest, built.payload)
    const provider = createOzoneProvider({ snapshot: client.createOzoneSnapshotSource(ozone), freshSnapshotMs: 86_400_000 })
    const screener = createScreener({ provider, log: createScreeningLog({ dir }),
      chains: ['THOR', 'BTC', 'LTC', 'DOGE', 'BCH', 'GAIA', 'XRP', 'ZEC', 'ETH', 'TRON'], strict: () => false })
    const hook = createRelayScreening({ screener, reviewedAffiliates: ['rj'], addressPrefix: 'thor' })
    const flagged = (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged'
    const subwallet = thor(9, 32)
    const deposit = (memo: string) => [{ call_subwallet: { subwallet, calls: [{ thorchain_deposit: { denom: 'rune',
      asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '10', memo } }] } }]
    const xrpOf = (hash: Uint8Array) => client.base58checkEncode(Uint8Array.of(0x00, ...hash), base58Xrp)
    const zecOf = (hash: Uint8Array) => client.base58checkEncode(Uint8Array.of(0x1c, 0xb8, ...hash))
    // Before the fix each of these payouts screened clean: only the listed encoding itself was looked up.
    for (const [label, messages] of [
      ['withdraw to thor1 of the BTC key', [{ withdraw: { recipient: toBech32('thor', H) } }]],
      ['bank send to thor1 of the EVM key', [{ call_subwallet: { subwallet, calls: [{ bank_send: { to_address: toBech32('thor', X),
        amount: [{ denom: 'rune', amount: '1' }] } }] } }]],
      ['swap to the Cosmos Hub encoding', deposit(`=:g:${toBech32('cosmos', H)}`)],
      ['swap to the XRP Ledger encoding', deposit(`=:x:${xrpOf(H)}`)],
      ['swap to the Zcash t1 encoding', deposit(`=:z:${zecOf(H)}`)],
      ['swap to the Litecoin encoding', deposit(`=:l:${client.segwitEncode('ltc', 0, H)}`)],
      ['swap to the BTC encoding of the listed THORChain account', deposit(`=:b:${client.segwitEncode('bc', 0, Y)}`)],
    ] as Array<[string, Record<string, unknown>[]]>) {
      await assert.rejects(hook(messages), flagged, label)
    }
    // Controls: an unlisted key passes; the listed encodings themselves were refused before too.
    await hook([{ withdraw: { recipient: toBech32('thor', bytes(0x55)) } }])
    await assert.rejects(hook([{ withdraw: { recipient: toBech32('thor', Y) } }]), flagged)
    // A funding source in another encoding of a listed key is held back, never shielded.
    const accounting = createShieldAccounting({ screener, fundingSources: readerOf(async () => report(subwallet, [
      { address: toBech32('thor', H), chain: 'THOR', amount: 10n },
      { address: xrpOf(X.map(() => 0x22)), chain: 'XRP', amount: 7n },
      { address: toBech32('thor', bytes(0x55)), chain: 'THOR', amount: 5n },
    ])) })
    const accounted = await accounting.account(subwallet)
    const coin = accounted.coins.get('rune')!
    assert.deepEqual({ shieldable: coin.shieldable, reasons: Object.fromEntries(coin.reasons) }, { shieldable: 5n, reasons: { flagged_source: 17n } })
    // D10: the flagged sources a reject vote on a pending shield can cite, each with the listed encoding that flags it.
    const listedBtc = { chain: 'BTC', address: client.segwitEncode('bc', 0, H) }
    assert.deepEqual(accounted.flaggedSources.map(source => ({ address: source.address, chain: source.chain, twin: source.twin })), [
      { address: toBech32('thor', H), chain: 'THOR', twin: listedBtc },
      { address: xrpOf(X.map(() => 0x22)), chain: 'XRP', twin: listedBtc },
    ])
    // The flags are on record; clean twins leave no line (the source's own line and snapshot are the evidence).
    const lines = readdirSync(dir).flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    const twinLines = lines.filter(line => line.purposes.some((purpose: string) => purpose.endsWith('_twin')))
    assert(twinLines.length > 0 && twinLines.every(line => line.result === 'flagged' && line.basis === 'ozone_snapshot'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('D12: a shield carrying an own-funds attestation is relayed only while the reading still shows the sub-wallet\'s own value', async () => {
  const subwallet = thor(9, 32)
  const proxy = thor(3, 32)
  const own = { node: thor(1), expiry_height: 400, signature: Buffer.alloc(64, 1).toString('base64') }
  const attested = (amount: string, denom = 'rune') => ({ shield_from_subwallet: { ...shieldOf(subwallet, amount, denom).shield_from_subwallet, own_funds: own } })
  // The Reserve's funding (the sub-wallet's own), then, in the second history, a clean third party's 5 arrives after the attestation.
  const funding: FlowEvent = { kind: 'transfer', at: { height: 40, index: 0, event: 0 }, tx: 'F', scope: '0', from: proxy, to: subwallet,
    coins: [{ denom: 'rune', amount: 1_000n }], credit: { kind: 'reserve', funding: true } }
  const reading = (events: FlowEvent[], balance: bigint, pending?: bigint): FundingReport => {
    const balances = new Map([['rune', balance]])
    return { subwallet, height: 100, balances: new Map(balances), flow: { subwallet, height: 100, traced: [subwallet], unfollowed: [], events,
      balances: new Map([[subwallet, balances]]), slack: new Map(), ...(pending ? { pending: new Map([[subwallet, new Map([['rune', pending]])]]) } : {}) } }
  }
  let current = reading([funding], 1_000n)
  const { screener } = recordingScreener()
  const hook = screeningWith(screener, readerOf(async () => current))
  assert.deepEqual(relayScreeningNeeds([attested('1000')], { reviewedAffiliates: reviewed }).fundingSourcesOf,
    [{ subwallet, amount: { denom: 'rune', amount: 1_000n }, ownFunds: true }])
  await hook([attested('1000')])
  // Someone else's (clean) credit since: the plain shield passes as today; the attested one still holds for the own 1,000 (the
  // foreign 5 no longer refuse it) and is refused above them, with the reading's height.
  current = reading([funding, ...report(subwallet, [{ address: thor(13), chain: 'THOR', amount: 5n }]).flow.events], 1_005n)
  await hook([shieldOf(subwallet, '1005')])
  await hook([attested('1000')])
  await assert.rejects(hook([attested('1005')]), (error: unknown) =>
    error instanceof V2OwnFundsRefusedError && error.kind === 'own_funds_insufficient' && error.height === 100)
  // Nothing of the reading is the sub-wallet's own (a third party's only): not own funds.
  current = reading(report(subwallet, [{ address: thor(13), chain: 'THOR', amount: 5n }]).flow.events, 5n)
  await assert.rejects(hook([attested('5')]), (error: unknown) =>
    error instanceof V2OwnFundsRefusedError && error.kind === 'not_own_funds' && error.height === 100)
  // A swap of the sub-wallet running (it takes 600): above the shieldable part the shield is held back as today; within it, the attestation cannot be
  // checked while the swap runs: transient (a swap that started after the attestation was signed), never a refusal of the funds.
  current = reading([funding], 1_000n, 600n)
  await assert.rejects(hook([attested('1000')]), V2ShieldHeldBackError)
  await assert.rejects(hook([attested('400')]), (error: unknown) =>
    error instanceof V2OwnFundsUnavailableError && error.kind === 'swap_in_progress' && error.retryAfterSeconds === 30 && !(error instanceof V2OwnFundsRefusedError))
  await hook([shieldOf(subwallet, '400')])
  // Once the swap ended, the same attested shield passes again.
  current = reading([funding], 1_000n)
  await hook([attested('400')])
})

// NODE STEP 3 (review H3, errata E-106): the record a stranger can stage for the account, by the pool field of an add; with `unpairedAdd`
// (the Strict node on release C, the account's own RUNE deposit) such an add is handed over with that record's pool instead of refused.
test('NODE STEP 3: the stageable record of an unpaired add (a Layer-1 pool in any spelling) is handed to unpairedAdd, and refused without it', () => {
  assert.equal(stageableAddPool('BTC.BTC'), 'BTC.BTC')
  assert.equal(stageableAddPool('btc.btc'), 'BTC.BTC')
  assert.equal(stageableAddPool('BTC-BTC'), 'BTC.BTC')
  assert.equal(stageableAddPool('eth-usdc-0xa0b8'), 'ETH.USDC-0XA0B8')
  assert.equal(stageableAddPool('ETH.USDC-0XA0B8'), 'ETH.USDC-0XA0B8')
  assert.equal(stageableAddPool('b'), '')
  assert.equal(stageableAddPool('e'), '')
  for (const unstageable of ['THOR.TCY', 'THOR.RUJI', 'r', 'BTC/BTC', 'BTC~BTC', 'THOR-RUNE', 'nonsense']) assert.equal(stageableAddPool(unstageable), undefined, unstageable)
  const handed: string[] = []
  const context = { assetChain: 'THOR', reviewedAffiliates: new Set(['redacted:30']), affiliatePairs: true, unpairedAdd: (pool: string) => { handed.push(pool) } }
  assert.deepEqual(memoScreeningTargets('+:BTC.BTC', context), [])
  assert.deepEqual(memoScreeningTargets('ADD:BTC-BTC:', context), [])
  assert.deepEqual(memoScreeningTargets('+:ETH.ETH::redacted:30', context), [])
  assert.deepEqual(handed, ['BTC.BTC', 'BTC.BTC', 'ETH.ETH'])
  // A paired add names its address (screened) and hands nothing over; a short code is refused (its record is not named here); the
  // affiliate rule holds as for any add.
  handed.length = 0
  assert.deepEqual(memoScreeningTargets(`+:BTC.BTC:${btc}`, context), [{ value: btc, chain: 'BTC', purpose: 'memo_paired_address' }])
  assert.throws(() => memoScreeningTargets('+:b', context), unscreenable)
  assert.throws(() => memoScreeningTargets('+:BTC.BTC::redacted:31', context), unscreenable)
  assert.deepEqual(handed, [])
  // Without `unpairedAdd` (release B, a memo inside a contract message, the K node): refused, as review H3 has it.
  const { unpairedAdd: _unused, ...without } = context
  for (const memo of ['+:BTC.BTC', '+:BTC-BTC', 'add:eth.eth:']) assert.throws(() => memoScreeningTargets(memo, without), unscreenable, memo)
})
