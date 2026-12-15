import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import {
  assertV2FeeAuthorization, cacheV2FeePolicyReader, ceilV2Fee, parseV2CallFeeQuote, parseV2FeeAuthorization, parseV2FeeCoins,
  parseV2FeeDiscounts, parseV2ProtocolFeePolicy, sameV2ProtocolFeePolicy, v2WithdrawalFees, V2FeeDiscount, V2FeePolicyMismatchError,
  V2FeePolicyReadTimeoutError, V2ProtocolFeePolicy,
} from './feePolicy'
import fixtures = require('./fixtures/one-rule-fee-policy-dev.json')

// The one fee rule of the audit-fix build (contract-k-audit-fixes docs/FEE_POLICY_AND_UPGRADES.md).
const collector = toBech32('thor', new Uint8Array(20).fill(9))
// Ascending as strings (the contract compares the address text): thor1qgpq… before thor1qyqs….
const contractA = toBech32('thor', new Uint8Array(32).fill(2))
const contractB = toBech32('thor', new Uint8Array(32).fill(1))
const policy: V2ProtocolFeePolicy = { policy_version: 0, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: collector }
const current: V2ProtocolFeePolicy = { ...policy, policy_version: 1 }
const config = (overrides: Record<string, unknown> = {}) => ({
  fee_policy_version: 1, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: collector, ...overrides,
})
const bound = (fees: Array<{ denom: string; amount: string }>, extra: Record<string, unknown> = {}) => ({
  policy_version: 1, protocol_fee_bps: 15, protocol_fees: fees, ...extra,
})
const discounts: V2FeeDiscount[] = [
  { target: { contract: contractA }, bps: 5 }, { target: { contract: contractB }, bps: 0 },
  { target: { code_id: 7 }, bps: 10 }, { target: { code_id: 196 }, bps: 10 },
  { target: { denom: 'usdc' }, bps: 1 }, { target: { denom: 'x/bow-xyk-rune-tcy' }, bps: 0 },
]

test('the one-rule config: legacy is undefined; a policy needs both rates, the discount table and the collector; a registry is refused', () => {
  assert.equal(parseV2ProtocolFeePolicy({ protocol_fee_bps: 15, fee_collector: collector }), undefined)
  assert.equal(parseV2ProtocolFeePolicy({ protocol_fee_bps: 15, fee_collector: collector, fee_rules: null }), undefined)
  assert.deepEqual(parseV2ProtocolFeePolicy(config({ fee_policy_version: 0 })), policy)
  assert.deepEqual(parseV2ProtocolFeePolicy(config({ withdraw_fee_bps: 10, fee_discounts: discounts })),
    { ...current, withdraw_fee_bps: 10, fee_discounts: discounts })
  // The config's other fields (pending updates, caps, the registration fee) are not the fee epoch.
  assert.deepEqual(parseV2ProtocolFeePolicy(config({ pending_protocol_fee_update: { protocol_fee_bps: 20, activation_height: 9 },
    maximum_protocol_fee_bps: 1_000, registration_fee: { denom: 'rune', amount: '1000000' } })), current)
  for (const invalid of [null, [], config({ withdraw_fee_bps: undefined }), config({ withdraw_fee_bps: 1_001 }),
    config({ withdraw_fee_bps: '0' }), config({ fee_discounts: undefined }), config({ fee_discounts: null }),
    config({ protocol_fee_bps: 1_001 }), config({ fee_collector: 'invalid' }), config({ fee_policy_version: -1 }),
    // A per-product fee registry: a build this node does not support, never read as something else.
    config({ fee_rules: { products: [] } }), { protocol_fee_bps: 15, fee_collector: collector, fee_rules: { products: [] } }]) {
    assert.throws(() => parseV2ProtocolFeePolicy(invalid), /Invalid/, JSON.stringify(invalid))
  }
})

test('the discount table: at most 32 entries, valid targets and rates, the contract\'s canonical order, no target twice', () => {
  assert.deepEqual(parseV2FeeDiscounts([]), [])
  assert.deepEqual(parseV2FeeDiscounts(discounts), discounts)
  const many = Array.from({ length: 32 }, (_, index) => ({ target: { code_id: index + 1 }, bps: 1_000 }))
  assert.equal(parseV2FeeDiscounts(many).length, 32)
  for (const invalid of [
    null, {}, [...many, { target: { code_id: 99 }, bps: 1 }],
    [{ target: { code_id: 0 }, bps: 1 }], [{ target: { code_id: 1.5 }, bps: 1 }], [{ target: { code_id: '1' }, bps: 1 }],
    [{ target: { contract: contractA.toUpperCase() }, bps: 1 }], [{ target: { contract: 'thor1invalid' }, bps: 1 }],
    [{ target: { denom: 'r' }, bps: 1 }], [{ target: { denom: '1rune' }, bps: 1 }], [{ target: { denom: 'rune ' }, bps: 1 }],
    [{ target: { denom: 'rune' }, bps: 1_001 }], [{ target: { denom: 'rune' }, bps: -1 }], [{ target: { denom: 'rune' } }],
    [{ target: { denom: 'rune' }, bps: 1, extra: 1 }], [{ target: { denom: 'rune', code_id: 1 }, bps: 1 }], [{ target: {}, bps: 1 }],
    // Canonical order: contracts, code ids, denominations, each ascending, and no target twice.
    [{ target: { code_id: 7 }, bps: 1 }, { target: { contract: contractA }, bps: 1 }],
    [{ target: { denom: 'usdc' }, bps: 1 }, { target: { code_id: 7 }, bps: 1 }],
    [{ target: { code_id: 196 }, bps: 1 }, { target: { code_id: 7 }, bps: 1 }],
    [{ target: { denom: 'usdc' }, bps: 1 }, { target: { denom: 'rune' }, bps: 1 }],
    [{ target: { denom: 'rune' }, bps: 1 }, { target: { denom: 'rune' }, bps: 2 }],
    [{ target: { contract: contractB }, bps: 1 }, { target: { contract: contractA }, bps: 1 }],
  ]) assert.throws(() => parseV2FeeDiscounts(invalid), /Invalid/, JSON.stringify(invalid))
})

test('fee authorization is an exact bounded schema; the debit list and the discount table are optional', () => {
  for (const rate of [0, 15, 1_000]) {
    const value = { policy_version: 0, protocol_fee_bps: rate }
    assert.deepEqual(parseV2FeeAuthorization(value), value)
  }
  const full = { policy_version: 3, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '2' }], fee_discounts: discounts }
  assert.deepEqual(parseV2FeeAuthorization(full), full)
  assert.deepEqual(parseV2FeeAuthorization({ policy_version: 3, protocol_fee_bps: 15, fee_discounts: [] }),
    { policy_version: 3, protocol_fee_bps: 15, fee_discounts: [] })
  for (const invalid of [null, undefined, [], {},
    { policy_version: 0, protocol_fee_bps: 15, fee_collector: collector },
    { policy_version: 0, protocol_fee_bps: 15, execution_settlement: true },
    { policy_version: 0, protocol_fee_bps: 15, fee_discounts: [{ target: { code_id: 0 }, bps: 1 }] },
    { policy_version: 0, protocol_fee_bps: 15, fee_discounts: null },
    { policy_version: 0, protocol_fee_bps: 15, protocol_fees: null },
    { policy_version: 0 }, { protocol_fee_bps: 15 },
    ...[-1, 0.1, '0', null, Number.MAX_SAFE_INTEGER + 1, Infinity].map(version => ({ policy_version: version, protocol_fee_bps: 15 })),
    ...[-1, 1_001, 0.1, '15', null, Infinity].map(rate => ({ policy_version: 0, protocol_fee_bps: rate })),
  ]) assert.throws(() => parseV2FeeAuthorization(invalid), /Invalid/, JSON.stringify(invalid))
})

test('exact protocol debit bindings accept empty or sorted unique positive u128 coins only', () => {
  const auth = { policy_version: 1, protocol_fee_bps: 15 }
  for (const protocol_fees of [[], [{ denom: 'rune', amount: '1' }],
    [{ denom: 'rune', amount: '3' }, { denom: 'usdc', amount: ((1n << 128n) - 1n).toString() }]]) {
    assert.deepEqual(parseV2FeeAuthorization({ ...auth, protocol_fees }), { ...auth, protocol_fees })
  }
  for (const protocol_fees of [null, {}, [{ denom: 'rune', amount: '0' }],
    ...['01', '-1', '1.1', '1\n', (1n << 128n).toString()].map(amount => [{ denom: 'rune', amount }]),
    [{ denom: 'rune', amount: '1', recipient: collector }], [{ denom: 'ru', amount: '1' }],
    [{ denom: 'rune\n', amount: '1' }],
    [{ denom: 'rune', amount: '1' }, { denom: 'rune', amount: '2' }],
    [{ denom: 'usdc', amount: '1' }, { denom: 'rune', amount: '2' }],
  ]) assert.throws(() => parseV2FeeAuthorization({ ...auth, protocol_fees }), /Invalid/)
  assert.throws(() => parseV2FeeCoins(Array.from({ length: 257 }, (_, index) => ({ denom: `d${String(index).padStart(3, '0')}`, amount: '1' }))), /Invalid/)
})

test('genuine one-rule proofs: each carries the epoch and the exact debits the contract charged it', async () => {
  // contract-k-audit-fixes contracts/proxy-v2/tests/fixtures/fee-policy-dev.json: version 1 at 1,000 bps.
  const devPolicy = (overrides: Partial<V2ProtocolFeePolicy> = {}): V2ProtocolFeePolicy => ({
    policy_version: 1, protocol_fee_bps: 1_000, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: fixtures[0].fee_collector, ...overrides,
  })
  const message = (name: string) => structuredClone(fixtures.find(item => item.name === name)!.message) as Record<string, any>
  const usdcQuote = (fee: string) => async () => ({ policy_version: 1, protocol_fee_bps: 1_000,
    taxable_amounts: [{ denom: 'usdc', amount: '10000' }], protocol_fees: [{ denom: 'usdc', amount: fee }], relayer_fee_allowed: true })
  // A withdrawal of 30 at 1,000 bps pays 3; at 0 bps nothing.
  await assertV2FeeAuthorization(message('withdraw'), devPolicy({ withdraw_fee_bps: 1_000 }))
  await assert.rejects(assertV2FeeAuthorization(message('withdraw'), devPolicy()), V2FeePolicyMismatchError)
  await assertV2FeeAuthorization(message('withdraw_zero_fee'), devPolicy())
  await assert.rejects(assertV2FeeAuthorization(message('withdraw_zero_fee'), devPolicy({ withdraw_fee_bps: 1_000 })), V2FeePolicyMismatchError)
  // Funding is free, bound or unbound.
  await assertV2FeeAuthorization(message('transfer_to_subwallet'), devPolicy())
  await assertV2FeeAuthorization(message('transfer_to_subwallet_unbound'), devPolicy())
  // Spending calls: the contract's quote decides; a discount table is carried exactly.
  for (const name of ['call_subwallet', 'call_subwallet_bank_send', 'call_subwallet_claim_swap']) {
    assert.equal((await assertV2FeeAuthorization(message(name), devPolicy(), usdcQuote('1000')))!.protocol_fees[0].amount, '1000')
  }
  await assertV2FeeAuthorization(message('call_subwallet_claim'), devPolicy(), async () => ({
    policy_version: 1, protocol_fee_bps: 1_000, taxable_amounts: [], protocol_fees: [], relayer_fee_allowed: false }))
  const usdcDiscount = devPolicy({ fee_discounts: [{ target: { denom: 'usdc' }, bps: 100 }] })
  await assertV2FeeAuthorization(message('call_subwallet_discounted'), usdcDiscount, usdcQuote('100'))
  await assert.rejects(assertV2FeeAuthorization(message('call_subwallet_discounted'), devPolicy(), usdcQuote('100')), V2FeePolicyMismatchError)
  await assert.rejects(assertV2FeeAuthorization(message('call_subwallet'), usdcDiscount, usdcQuote('100')), V2FeePolicyMismatchError)
})

test('withdrawals: exactly the rounded-up withdraw_fee_bps share or nothing, from version 1 on', async () => {
  assert.deepEqual(v2WithdrawalFees(1_001n, 'rune', 15), [{ denom: 'rune', amount: '2' }])
  assert.deepEqual(v2WithdrawalFees(1n, 'rune', 15), [{ denom: 'rune', amount: '1' }], 'dust pays one unit at a positive rate')
  assert.deepEqual(v2WithdrawalFees(1_000_000n, 'rune', 0), [])
  assert.equal(ceilV2Fee((1n << 128n) - 1n, 1_000), ((1n << 128n) - 1n) / 10n + 1n)
  const withdrawal = (fees: Array<{ denom: string; amount: string }> | undefined, extra: Record<string, unknown> = {}) => ({ withdraw: {
    denom: 'rune', spend_amount: '1001', relayer_fee: '0', ...(fees ? { fee_authorization: bound(fees) } : {}), ...extra,
  } })
  const charging = { ...current, withdraw_fee_bps: 15 }
  const message = withdrawal([{ denom: 'rune', amount: '2' }])
  const original = JSON.stringify(message)
  assert.equal(await assertV2FeeAuthorization(message, charging), undefined)
  assert.equal(JSON.stringify(message), original, 'never rewritten')
  await assertV2FeeAuthorization(withdrawal([]), current)
  for (const [fees, rate] of [[[], 15], [[{ denom: 'rune', amount: '1' }], 15], [[{ denom: 'rune', amount: '3' }], 15],
    [[{ denom: 'usdc', amount: '2' }], 15], [[{ denom: 'rune', amount: '2' }], 0]] as Array<[Array<{ denom: string; amount: string }>, number]>) {
    await assert.rejects(assertV2FeeAuthorization(withdrawal(fees), { ...current, withdraw_fee_bps: rate }), V2FeePolicyMismatchError)
  }
  // An authorization without a debit list, or none at all from version 1 on, is stale.
  await assert.rejects(assertV2FeeAuthorization({ withdraw: { denom: 'rune', spend_amount: '1001', relayer_fee: '0',
    fee_authorization: { policy_version: 1, protocol_fee_bps: 15 } } }, current), V2FeePolicyMismatchError)
  // A withdrawal never carries a relayer fee (FeeFreeActionRequiresZeroRelay), bound or not.
  for (const relayer_fee of ['1', undefined]) {
    await assert.rejects(assertV2FeeAuthorization(withdrawal([], { relayer_fee }), current), /carry no relayer fee/)
    await assert.rejects(assertV2FeeAuthorization(withdrawal(undefined, { relayer_fee }), policy), /carry no relayer fee/)
  }
  await assert.rejects(assertV2FeeAuthorization(withdrawal(undefined), current), V2FeePolicyMismatchError)
  // Version 0: the instantiation rates, the authorization may be omitted.
  await assertV2FeeAuthorization(withdrawal(undefined), policy)
  for (const spend_amount of ['0', '-1', '01', (1n << 128n).toString()]) {
    await assert.rejects(assertV2FeeAuthorization(withdrawal([], { spend_amount }), current), /Invalid protocol fee amount/)
  }
  await assert.rejects(assertV2FeeAuthorization(withdrawal([], { denom: '../' }), current), /Invalid withdrawal denom/)
})

test('funding a Spending account is always free: an authorization is optional, current and without debits', async () => {
  const transfer = (fee_authorization?: unknown) => ({ transfer_to_subwallet: {
    relayer_fee: '0', ...(fee_authorization === undefined ? {} : { fee_authorization }),
  } })
  for (const value of [undefined, bound([]), { policy_version: 1, protocol_fee_bps: 15 }]) {
    await assertV2FeeAuthorization(transfer(value), current)
  }
  await assertV2FeeAuthorization(transfer(bound([], { fee_discounts: discounts })), { ...current, fee_discounts: discounts })
  for (const value of [bound([{ denom: 'rune', amount: '1' }]), { ...bound([]), policy_version: 0 }, { ...bound([]), protocol_fee_bps: 20 },
    bound([], { fee_discounts: discounts })]) {
    await assert.rejects(assertV2FeeAuthorization(transfer(value), current), V2FeePolicyMismatchError, JSON.stringify(value))
  }
  await assertV2FeeAuthorization(transfer(), undefined)
  await assert.rejects(assertV2FeeAuthorization(transfer(bound([])), undefined), V2FeePolicyMismatchError)
  // Funding carries no relayer fee either; a legacy deployment is not checked here (the relay policy decides).
  await assert.rejects(assertV2FeeAuthorization({ transfer_to_subwallet: { relayer_fee: '1', fee_authorization: bound([]) } }, current),
    /carry no relayer fee/)
  await assertV2FeeAuthorization({ transfer_to_subwallet: { relayer_fee: '1' } }, undefined)
})

test('calls: the contract\'s quote of the config\'s epoch decides the exact debits; the discount table is bound', async () => {
  const message = { call_subwallet: { subwallet: collector, calls: [{ opaque: 'never priced off chain' }],
    relayer_fee: { denom: 'rune', amount: '1' }, fee_authorization: bound([{ denom: 'usdc', amount: '2' }]) } }
  const quote = { policy_version: 1, protocol_fee_bps: 15, taxable_amounts: [{ denom: 'usdc', amount: '1001' }],
    protocol_fees: [{ denom: 'usdc', amount: '2' }], relayer_fee_allowed: true }
  let asked = 0
  assert.deepEqual(await assertV2FeeAuthorization(message, current, async (subwallet, calls) => {
    assert.equal(subwallet, collector)
    assert.deepEqual(calls, message.call_subwallet.calls)
    asked++
    return quote
  }), quote)
  assert.equal(asked, 1)
  await assert.rejects(assertV2FeeAuthorization(message, current, undefined), /unavailable/)
  await assert.rejects(assertV2FeeAuthorization(message, current, async () => { throw new Error('unknown sub-wallet') }), /unknown sub-wallet/)
  // A quote from another epoch, or other debits: stale (the relayer confirms with one fresh read).
  for (const other of [{ ...quote, policy_version: 2 }, { ...quote, protocol_fee_bps: 20 },
    { ...quote, taxable_amounts: [{ denom: 'usdc', amount: '2000' }], protocol_fees: [{ denom: 'usdc', amount: '3' }] }]) {
    await assert.rejects(assertV2FeeAuthorization(message, current, async () => other), V2FeePolicyMismatchError)
  }
  // With a discount table the contract may charge less than the rate, never more, and the proof carries the table.
  const table: V2FeeDiscount[] = [{ target: { contract: contractA }, bps: 5 }]
  const discounted = { call_subwallet: { ...message.call_subwallet, fee_authorization: bound([{ denom: 'usdc', amount: '1' }], { fee_discounts: table }) } }
  const cheaper = { ...quote, protocol_fees: [{ denom: 'usdc', amount: '1' }] }
  await assertV2FeeAuthorization(discounted, { ...current, fee_discounts: table }, async () => cheaper)
  await assert.rejects(assertV2FeeAuthorization(discounted, current, async () => cheaper), V2FeePolicyMismatchError)
  await assert.rejects(assertV2FeeAuthorization({ call_subwallet: { ...discounted.call_subwallet,
    fee_authorization: bound([{ denom: 'usdc', amount: '1' }]) } }, { ...current, fee_discounts: table }, async () => cheaper), V2FeePolicyMismatchError)
  // A call that attaches nothing is free and carries no relayer fee; a paid one may.
  const nothingAttached = { ...quote, taxable_amounts: [], protocol_fees: [], relayer_fee_allowed: false }
  const freeCall = (relayer_fee: unknown) => ({ call_subwallet: { ...message.call_subwallet, relayer_fee, fee_authorization: bound([]) } })
  await assertV2FeeAuthorization(freeCall(null), current, async () => nothingAttached)
  await assert.rejects(assertV2FeeAuthorization(freeCall({ denom: 'rune', amount: '1' }), current, async () => nothingAttached),
    /carry no relayer fee/)
  // Without an authorization: version 0 only.
  const unbound = { call_subwallet: { ...message.call_subwallet, fee_authorization: undefined } }
  delete (unbound.call_subwallet as Record<string, unknown>).fee_authorization
  assert.equal(await assertV2FeeAuthorization(unbound, policy, async () => { throw new Error('not read') }), undefined)
  await assert.rejects(assertV2FeeAuthorization(unbound, current, async () => quote), V2FeePolicyMismatchError)
})

test('call quotes are checked: exact fields, a fee only on attached coins and never above the rate, a relayer fee only with coins', () => {
  const quote = { policy_version: 1, protocol_fee_bps: 15, taxable_amounts: [{ denom: 'rune', amount: '100' }, { denom: 'usdc', amount: '1001' }],
    protocol_fees: [{ denom: 'rune', amount: '1' }, { denom: 'usdc', amount: '2' }], relayer_fee_allowed: true }
  assert.deepEqual(parseV2CallFeeQuote(quote, current), quote)
  const free = { ...quote, taxable_amounts: [], protocol_fees: [], relayer_fee_allowed: false }
  assert.deepEqual(parseV2CallFeeQuote(free, current), free)
  // A rate of zero charges nothing on attached coins.
  assert.deepEqual(parseV2CallFeeQuote({ ...quote, protocol_fee_bps: 0, protocol_fees: [] }, { ...current, protocol_fee_bps: 0 }).protocol_fees, [])
  const withTable = { ...current, fee_discounts: [{ target: { denom: 'usdc' }, bps: 0 }] as V2FeeDiscount[] }
  assert.deepEqual(parseV2CallFeeQuote({ ...quote, protocol_fees: [{ denom: 'rune', amount: '1' }] }, withTable).protocol_fees,
    [{ denom: 'rune', amount: '1' }])
  for (const invalid of [null, {}, { ...quote, execution_settlement: true }, { ...quote, spoofed: true },
    { ...quote, relayer_fee_allowed: 'true' }, { ...quote, relayer_fee_allowed: false }, { ...free, relayer_fee_allowed: true },
    // No discount table: exactly the rate, rounded up.
    { ...quote, protocol_fees: [{ denom: 'rune', amount: '1' }, { denom: 'usdc', amount: '1' }] },
    { ...quote, protocol_fees: [{ denom: 'rune', amount: '1' }] },
  ]) assert.throws(() => parseV2CallFeeQuote(invalid, current), /Invalid|Inconsistent/, JSON.stringify(invalid))
  // Even with a table: never above the rate, never a coin that is not attached.
  for (const invalid of [{ ...quote, protocol_fees: [{ denom: 'rune', amount: '2' }, { denom: 'usdc', amount: '2' }] },
    { ...quote, protocol_fees: [{ denom: 'tcy', amount: '1' }] }]) {
    assert.throws(() => parseV2CallFeeQuote(invalid, withTable), /Inconsistent/)
  }
})

test('a legacy deployment refuses any authorization; other actions are never fee-checked', async () => {
  for (const action of ['withdraw', 'transfer_to_subwallet', 'call_subwallet']) {
    assert.equal(await assertV2FeeAuthorization({ [action]: {} }, undefined), undefined)
    await assert.rejects(assertV2FeeAuthorization({ [action]: { fee_authorization: { policy_version: 0, protocol_fee_bps: 15 } } }, undefined),
      V2FeePolicyMismatchError)
  }
  for (const action of ['merge_reserve_notes', 'create_subwallet', 'shield_from_subwallet', 'register_control']) {
    assert.equal(await assertV2FeeAuthorization({ [action]: {} }, { ...current, policy_version: 5 }), undefined)
  }
})

test('the same fee epoch means version, both rates, the discount table and the collector all match', () => {
  const base: V2ProtocolFeePolicy = { ...current, withdraw_fee_bps: 10, fee_discounts: discounts }
  assert.equal(sameV2ProtocolFeePolicy(base, structuredClone(base)), true)
  assert.equal(sameV2ProtocolFeePolicy(undefined, undefined), true)
  for (const other of [undefined, { ...base, policy_version: 2 }, { ...base, protocol_fee_bps: 16 }, { ...base, withdraw_fee_bps: 11 },
    { ...base, fee_collector: contractA }, { ...base, fee_discounts: discounts.slice(1) },
    { ...base, fee_discounts: discounts.map((entry, index) => (index === 0 ? { ...entry, bps: 6 } : entry)) }]) {
    assert.equal(sameV2ProtocolFeePolicy(base, other), false)
    assert.equal(sameV2ProtocolFeePolicy(other, base), false)
  }
})

test('the fee policy cache shares reads, never caches failures and serves no value past its window', async () => {
  let now = 1_000
  let reads = 0
  let next: () => Promise<V2ProtocolFeePolicy | undefined> = async () => ({ ...policy, policy_version: reads, fee_discounts: [...discounts] })
  const read = cacheV2FeePolicyReader(async () => { reads++; return next() }, { ttlMs: 2_000, clock: () => now })
  const [first, second] = await Promise.all([read(), read()])
  assert.equal(reads, 1)
  assert.equal(first, second)
  assert.equal(first!.policy_version, 1)
  // Frozen through the discount table: no caller can change what the next one reads.
  assert(Object.isFrozen(first) && Object.isFrozen(first!.fee_discounts) && Object.isFrozen(first!.fee_discounts[0].target))
  assert.throws(() => { (first!.fee_discounts as V2FeeDiscount[]).push(discounts[0]) }, TypeError)
  now += 1_999
  assert.equal(await read(), first, 'within the window')
  now += 1
  assert.equal((await read())!.policy_version, 2, 'at the window edge a new read happens')
  assert.equal((await read({ fresh: true }))!.policy_version, 3, 'fresh always reads')
  assert.equal((await read())!.policy_version, 3)
  next = async () => { throw new Error('RPC unavailable') }
  now += 5_000
  await assert.rejects(read(), /RPC unavailable/)
  await assert.rejects(read(), /RPC unavailable/)
  assert.equal(reads, 5, 'a failure is never served from memory')
  next = async () => undefined
  assert.equal(await read(), undefined, 'a legacy answer is cached like any other')
  assert.equal(await read(), undefined)
  assert.equal(reads, 6)
  // No caching at all with a zero window, but concurrent callers still share.
  const uncachedReads: number[] = []
  const uncached = cacheV2FeePolicyReader(async () => { uncachedReads.push(1); return policy }, { ttlMs: 0 })
  await Promise.all([uncached(), uncached()])
  await uncached()
  assert.equal(uncachedReads.length, 2)
  for (const ttlMs of [-1, 60_001, 0.5, Number.NaN]) {
    assert.throws(() => cacheV2FeePolicyReader(async () => policy, { ttlMs }), /cache bounds/)
  }
  assert.throws(() => cacheV2FeePolicyReader(async () => policy, { ttlMs: 0, timeoutMs: 0 }), /cache bounds/)
})

test('an older read never replaces a newer cached policy', async () => {
  let now = 0
  const resolvers: Array<(value: V2ProtocolFeePolicy) => void> = []
  const read = cacheV2FeePolicyReader(() => new Promise<V2ProtocolFeePolicy>(resolve => { resolvers.push(resolve) }),
    { ttlMs: 10_000, clock: () => now })
  const older = read()
  now = 5
  const newer = read({ fresh: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(resolvers.length, 2)
  resolvers[1]({ ...policy, policy_version: 2 })
  assert.equal((await newer)!.policy_version, 2)
  resolvers[0]({ ...policy, policy_version: 1 })
  assert.equal((await older)!.policy_version, 1)
  assert.equal((await read())!.policy_version, 2)
})

test('a hung fee policy read is abandoned so later callers read again', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  let hang = true
  const read = cacheV2FeePolicyReader(() => {
    reads++
    return hang ? new Promise<V2ProtocolFeePolicy>(() => undefined) : Promise.resolve(policy)
  }, { ttlMs: 2_000, timeoutMs: 5_000 })
  const stuck = read()
  const joined = read()
  await Promise.resolve()
  assert.equal(reads, 1)
  context.mock.timers.tick(5_000)
  await assert.rejects(stuck, V2FeePolicyReadTimeoutError)
  await assert.rejects(joined, V2FeePolicyReadTimeoutError)
  hang = false
  assert.deepEqual(await read(), policy)
  assert.equal(reads, 2)
})
