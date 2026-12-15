import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import { validateV2RelayMessage, V2RelayPolicy } from './relayPolicy'
import { assertV2FeeAuthorization, V2ProtocolFeePolicy } from './feePolicy'
import { relayScreeningNeeds } from './screening/targets'

// Exits under the one fee rule (contract-k-audit-fixes docs/FEE_POLICY_AND_UPGRADES.md): a call
// that attaches nothing (a withdraw-all, a claim, a cancellation) is free and carries no relayer
// fee, and a node relays it sponsored (duty 3); an exit that hands in coins (a receipt token, a
// secured asset) pays the rule on them like any call. (Before the audit-fix build these were the
// k-fees product-classified free exits.) Every leg in the fee's denomination counts toward the 10%
// relayer-fee bound, as in the contract.
const thor = (seed: number, length = 32) => toBech32('thor', new Uint8Array(length).fill(seed))
const subwallet = thor(9)
const policy: V2RelayPolicy = {
  addressPrefix: 'thor', minFees: new Map(), sponsoredActions: new Set(['call_subwallet']), feeAuthorization: true,
  maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
}
const current: V2ProtocolFeePolicy = { policy_version: 1, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: thor(8, 20) }
const field = (value: number) => value.toString(16).padStart(64, '0')
const call = (calls: unknown[], relayerFee: unknown = null, protocolFees: unknown[] = []) => ({ call_subwallet: {
  root: field(1), nullifier: field(2), output_commitment: field(3), encrypted_output: Buffer.from('cipher').toString('base64'),
  subwallet, calls, relayer_fee: relayerFee,
  fee_authorization: { policy_version: 1, protocol_fee_bps: 15, protocol_fees: protocolFees },
  expiry_height: 100, proof: '1'.repeat(512),
} })
const freeQuote = { policy_version: 1, protocol_fee_bps: 15, taxable_amounts: [], protocol_fees: [], relayer_fee_allowed: false }
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
const btc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'

const exits = {
  secured: [{ thorchain_deposit: { denom: 'btc-btc', asset: { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: true }, amount: '5000', memo: `secure-:${btc}` } }],
  stakingWithdrawAll: [{ wasm_execute: { contract_addr: thor(4), msg: b64({ account: { withdraw: { amount: null } } }), funds: [] } }],
  genericExit: [{ wasm_execute: { contract_addr: thor(5), msg: b64({ withdraw: {} }), funds: [{ denom: 'x/earn-rune', amount: '7' }] } }],
}

test('an exit that attaches nothing is free: sponsored, no debits, no relayer fee; one that hands in coins pays the rule', async () => {
  const free = call(exits.stakingWithdrawAll)
  assert.doesNotThrow(() => validateV2RelayMessage(free, policy))
  assert.deepEqual(await assertV2FeeAuthorization(free, current, async () => freeQuote), freeQuote)
  // Not sponsored: refused (a node must sponsor free actions, duty 3).
  assert.throws(() => validateV2RelayMessage(free, { ...policy, sponsoredActions: new Set() }), /fee does not meet policy/)
  // The contract refuses a relayer fee on it, and so does the relayer, before anything is simulated.
  const paying = call(exits.stakingWithdrawAll, { denom: 'rune', amount: '1' })
  await assert.rejects(assertV2FeeAuthorization(paying, current, async () => freeQuote), /carry no relayer fee/)
  // Handing in coins is charged: 15 bps of 5,000 secured BTC is 8 (rounded up), of 7 receipt tokens 1.
  for (const [calls, denom, amount] of [[exits.secured, 'btc-btc', '5000'], [exits.genericExit, 'x/earn-rune', '7']] as const) {
    const fee = (BigInt(amount) * 15n + 9_999n) / 10_000n
    const quote = { policy_version: 1, protocol_fee_bps: 15, taxable_amounts: [{ denom, amount }],
      protocol_fees: [{ denom, amount: fee.toString() }], relayer_fee_allowed: true }
    const charged = call(calls, null, quote.protocol_fees)
    assert.doesNotThrow(() => validateV2RelayMessage(charged, policy), denom)
    assert.deepEqual(await assertV2FeeAuthorization(charged, current, async () => quote), quote)
    // A proof made as if it were still free is stale: the client re-quotes and proves again.
    await assert.rejects(assertV2FeeAuthorization(call(calls), current, async () => quote), /privacy fee changed/)
  }
})

test('every exit is screened: the Layer-1 address of secure-:, and the product contracts', () => {
  const reviewed = new Set(['rj'])
  assert.deepEqual(relayScreeningNeeds([call(exits.secured)], { reviewedAffiliates: reviewed }).targets,
    [{ address: btc, chain: 'BTC', purpose: 'secured_exit_l1' }])
  assert.deepEqual(relayScreeningNeeds([call(exits.stakingWithdrawAll)], { reviewedAffiliates: reviewed }).targets,
    [{ address: thor(4), chain: 'THOR', purpose: 'call_contract' }])
  // A product's contract is its only target when its message carries no addresses.
  assert.deepEqual(relayScreeningNeeds([call(exits.genericExit)], { reviewedAffiliates: reviewed }).targets,
    [{ address: thor(5), chain: 'THOR', purpose: 'call_contract' }])
})

test('every leg in the fee\'s denomination counts toward the 10% relayer-fee bound, as the contract counts them', () => {
  const paidSwap = { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '1000', memo: `=:b:${btc}` } }
  const send = { bank_send: { to_address: thor(6, 20), amount: [{ denom: 'rune', amount: '9000' }] } }
  // 10% of the swap alone is 100; with the send in the same denomination it is 1,000.
  assert.throws(() => validateV2RelayMessage(call([paidSwap], { denom: 'rune', amount: '101' }), { ...policy, minFees: new Map([['rune', 1n]]) }), /exceeds maximum/)
  assert.doesNotThrow(() => validateV2RelayMessage(call([paidSwap, send], { denom: 'rune', amount: '1000' }), { ...policy, minFees: new Map([['rune', 1n]]) }))
  assert.throws(() => validateV2RelayMessage(call([paidSwap, send], { denom: 'rune', amount: '1001' }), { ...policy, minFees: new Map([['rune', 1n]]) }), /exceeds maximum/)
})
