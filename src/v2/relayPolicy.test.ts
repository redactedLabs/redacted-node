import { strict as assert } from 'node:assert'
import { test } from 'node:test'

import { toBech32 } from '@cosmjs/encoding'

import {
  parseSponsoredActions,
  parseV2CallRelayerFeeCaps,
  parseV2MinFees,
  validateV2RelayBundle,
  validateV2RelayMessage,
  V2RelayAction,
  V2RelayPolicy,
} from './relayPolicy'

const field = (value: number) => value.toString(16).padStart(64, '0')
const proof = '1'.repeat(512)
const address = toBech32('thor', new Uint8Array(20).fill(7))
const contractAddress = toBech32('thor', new Uint8Array(32).fill(8))
const encrypted = Buffer.from('authenticated ciphertext').toString('base64')
const policy = (sponsoredActions: ReadonlySet<V2RelayAction> = new Set()): V2RelayPolicy => ({
  addressPrefix: 'thor',
  minFees: new Map([['rune', 100n], ['x/ruji', 100n], ['tor', 100n]]),
  sponsoredActions,
  maxCiphertextBytes: 4096,
  maxMessageBytes: 65_536,
  maxCalls: 16,
})
const withdrawal = () => ({
  withdraw: {
    root: field(1), nullifier: field(2), output_commitment: field(3),
    encrypted_output: encrypted, denom: 'rune', spend_amount: '1000', relayer_fee: '100',
    recipient: address, expiry_height: 123, proof,
  },
})

test('accepts an exact proof-bound paid action', () => {
  const message = withdrawal()
  assert.deepEqual(validateV2RelayMessage(message, policy()), {
    action: 'withdraw',
    message,
    nullifiers: [field(2)],
  })
})

test('rejects mutation surfaces, unsupported actions, and underpayment', () => {
  assert.throws(
    () => validateV2RelayMessage({
      withdraw: { ...withdrawal().withdraw, recipient: address, injected_admin: true },
    }, policy()),
    /fields/,
  )
  assert.throws(
    () => validateV2RelayMessage({ deposit: { commitment: field(1), proof } }, policy()),
    /Unsupported/,
  )
  assert.throws(
    () => validateV2RelayMessage({ claim_legacy_reserve: {} }, policy()),
    /Unsupported/,
  )
  assert.throws(
    () => validateV2RelayMessage({
      withdraw: { ...withdrawal().withdraw, relayer_fee: '99' },
    }, policy()),
    /fee/,
  )
  assert.throws(
    () => validateV2RelayMessage({
      withdraw: { ...withdrawal().withdraw, proof: `${proof.slice(0, -1)}A` },
    }, policy()),
    /proof/,
  )
  assert.throws(
    () => validateV2RelayMessage({
      withdraw: { ...withdrawal().withdraw, spend_amount: '999', relayer_fee: '100' },
    }, policy()),
    /maximum/,
  )
})

test('fee-free actions require an explicit sponsorship allowlist', () => {
  const message = {
    create_subwallet: {
      root: field(1),
      nullifier: field(2),
      output_commitment: field(3),
      encrypted_output: encrypted,
      salt: Buffer.from('salt').toString('base64'),
      expiry_height: 123,
      proof,
    },
  }
  assert.throws(() => validateV2RelayMessage(message, policy()), /fee/)
  assert.equal(
    validateV2RelayMessage(message, policy(new Set(['create_subwallet']))).action,
    'create_subwallet',
  )
})

test('accepts 32-byte CosmWasm addresses and typed custody-free THORChain deposits', () => {
  const message = {
    call_subwallet: {
      root: field(1),
      nullifier: field(2),
      output_commitment: field(3),
      encrypted_output: encrypted,
      subwallet: contractAddress,
      calls: [{
        thorchain_deposit: {
          denom: 'x/ruji',
          asset: { chain: 'THOR', symbol: 'RUJI', ticker: 'RUJI', secured: false },
          amount: '10000',
          memo: '=:THOR.RUNE:thor1destination',
        },
      }],
      relayer_fee: { denom: 'x/ruji', amount: '100' },
      expiry_height: 123,
      proof,
    },
  }
  assert.equal(validateV2RelayMessage(message, policy()).action, 'call_subwallet')
  const excessiveFee = structuredClone(message)
  excessiveFee.call_subwallet.relayer_fee.amount = '1001'
  assert.throws(() => validateV2RelayMessage(excessiveFee, policy()), /maximum/)

  const unfundedFee = structuredClone(message)
  unfundedFee.call_subwallet.relayer_fee.denom = 'btc/btc'
  unfundedFee.call_subwallet.relayer_fee.amount = '1'
  assert.throws(() => validateV2RelayMessage(unfundedFee, policy()), /maximum/)
  const mismatch = structuredClone(message)
  mismatch.call_subwallet.calls[0].thorchain_deposit.denom = 'rune'
  assert.throws(() => validateV2RelayMessage(mismatch, policy()), /denom/)

  const tor = structuredClone(message)
  tor.call_subwallet.calls[0].thorchain_deposit = {
    denom: 'tor',
    asset: { chain: 'THOR', symbol: 'TOR', ticker: 'TOR', secured: false },
    amount: '1000',
    memo: 'x'.repeat(250),
  }
  tor.call_subwallet.relayer_fee = { denom: 'tor', amount: '100' }
  assert.equal(validateV2RelayMessage(tor, policy()).action, 'call_subwallet')
  tor.call_subwallet.calls[0].thorchain_deposit.memo = 'x'.repeat(251)
  assert.throws(() => validateV2RelayMessage(tor, policy()), /memo/)

  const lpWithdrawal = structuredClone(message)
  lpWithdrawal.call_subwallet.calls[0].thorchain_deposit.amount = '0'
  lpWithdrawal.call_subwallet.calls[0].thorchain_deposit.memo = '-:BTC.BTC:10000'
  lpWithdrawal.call_subwallet.relayer_fee = null as unknown as { denom: string; amount: string }
  const sponsoredPolicy = policy(new Set(['call_subwallet']))
  assert.equal(validateV2RelayMessage(lpWithdrawal, sponsoredPolicy).action, 'call_subwallet')
  for (const memo of [
    '=:BTC.BTC:bc1destination',
    '-:BTC.BTC:0',
    '-:BTC.BTC:10001',
    '-:BTC.BTC:0100',
    '-:BTC.BTC:10000:extra',
    '-:btc.btc:10000',
  ]) {
    const invalid = structuredClone(lpWithdrawal)
    invalid.call_subwallet.calls[0].thorchain_deposit.memo = memo
    assert.throws(
      () => validateV2RelayMessage(invalid, sponsoredPolicy),
      /amount/,
      `unexpectedly accepted ${memo}`,
    )
  }
})

test('requires canonical coin ordering before relay', () => {
  const message = {
    call_subwallet: {
      root: field(1),
      nullifier: field(2),
      output_commitment: field(3),
      encrypted_output: encrypted,
      subwallet: contractAddress,
      calls: [{
        bank_send: {
          to_address: address,
          amount: [
            { denom: 'rune', amount: '1000' },
            { denom: 'btc/btc', amount: '1000' },
          ],
        },
      }],
      relayer_fee: { denom: 'rune', amount: '100' },
      expiry_height: 123,
      proof,
    },
  }
  assert.throws(() => validateV2RelayMessage(message, policy()), /amount/)
  message.call_subwallet.calls[0].bank_send.amount.reverse()
  assert.equal(validateV2RelayMessage(message, policy()).action, 'call_subwallet')
})

const subwalletCall = (funds: Array<{ denom: string; amount: string }> = []) => ({
  call_subwallet: {
    root: field(1), nullifier: field(2), output_commitment: field(3),
    encrypted_output: encrypted, subwallet: contractAddress,
    calls: [{
      wasm_execute: {
        contract_addr: contractAddress,
        msg: Buffer.from('{"claim":{}}').toString('base64'),
        funds,
      },
    }],
    relayer_fee: { denom: 'rune', amount: '100' } as { denom: string; amount: string } | null,
    expiry_height: 123, proof,
  },
})

test('attested call caps allow paid zero-funded claims and USDC calls with a RUNE fee', () => {
  const cappedPolicy = { ...policy(), callRelayerFeeCaps: new Map([['rune', 200n]]) }
  for (const funds of [[], [{ denom: 'eth-usdc-0x1234', amount: '1000000' }]]) {
    const message = subwalletCall(funds)
    const validated = validateV2RelayMessage(message, cappedPolicy)
    assert.equal(validated.action, 'call_subwallet')
    assert.equal(validated.message, message)
    message.call_subwallet.relayer_fee!.amount = '200'
    assert.doesNotThrow(() => validateV2RelayMessage(message, cappedPolicy))
    message.call_subwallet.relayer_fee!.amount = '201'
    assert.throws(() => validateV2RelayMessage(message, cappedPolicy), /maximum/)
    message.call_subwallet.relayer_fee!.amount = '100'
    assert.throws(() => validateV2RelayMessage(message, policy()), /maximum/)
  }
})

test('configured call caps replace the percentage bound only for the listed denomination', () => {
  const cappedPolicy = { ...policy(), callRelayerFeeCaps: new Map([['rune', 200n]]) }
  const largeFundedCall = subwalletCall([{ denom: 'rune', amount: '1000000' }])
  largeFundedCall.call_subwallet.relayer_fee!.amount = '201'
  assert.doesNotThrow(() => validateV2RelayMessage(largeFundedCall, policy()))
  assert.throws(() => validateV2RelayMessage(largeFundedCall, cappedPolicy), /maximum/)

  const unconfigured = subwalletCall([{ denom: 'x/ruji', amount: '1000' }])
  unconfigured.call_subwallet.relayer_fee = { denom: 'x/ruji', amount: '100' }
  assert.doesNotThrow(() => validateV2RelayMessage(unconfigured, cappedPolicy))
  unconfigured.call_subwallet.relayer_fee.amount = '101'
  assert.throws(() => validateV2RelayMessage(unconfigured, cappedPolicy), /maximum/)
  unconfigured.call_subwallet.calls[0].wasm_execute.funds = []
  unconfigured.call_subwallet.relayer_fee.amount = '100'
  assert.throws(() => validateV2RelayMessage(unconfigured, cappedPolicy), /maximum/)

  const reserveWithdrawal = withdrawal()
  reserveWithdrawal.withdraw.spend_amount = '999'
  assert.throws(() => validateV2RelayMessage(reserveWithdrawal, cappedPolicy), /maximum/)
})

test('call caps preserve minimum fees, explicit sponsorship, and message limits', () => {
  const cappedPolicy = { ...policy(), callRelayerFeeCaps: new Map([['rune', 200n]]) }
  const message = subwalletCall()
  message.call_subwallet.relayer_fee!.amount = '99'
  assert.throws(() => validateV2RelayMessage(message, cappedPolicy), /policy/)
  message.call_subwallet.relayer_fee = null
  assert.throws(() => validateV2RelayMessage(message, cappedPolicy), /policy/)
  assert.doesNotThrow(() => validateV2RelayMessage(message, {
    ...cappedPolicy, sponsoredActions: new Set(['call_subwallet']),
  }))
  message.call_subwallet.relayer_fee = { denom: 'rune', amount: '100' }
  assert.throws(() => validateV2RelayMessage(message, { ...cappedPolicy, maxCalls: 0 }), /calls/)
  assert.throws(() => validateV2RelayMessage(message, { ...cappedPolicy, maxMessageBytes: 1 }), /message/)
})

test('call cap configuration requires canonical positive u128 coins and native denominations', () => {
  assert.deepEqual([...parseV2CallRelayerFeeCaps(undefined)], [])
  assert.deepEqual([...parseV2CallRelayerFeeCaps([])], [])
  assert.deepEqual([...parseV2CallRelayerFeeCaps([
    { denom: 'ibc/ABC', amount: '1' },
    { denom: 'rune', amount: ((1n << 128n) - 1n).toString() },
  ])], [['ibc/ABC', 1n], ['rune', (1n << 128n) - 1n]])
  for (const invalid of [
    null, {}, 'rune=100',
    [{ denom: 'rune', amount: '0' }],
    [{ denom: 'rune', amount: '-1' }],
    [{ denom: 'rune', amount: '01' }],
    [{ denom: 'rune', amount: '1.0' }],
    [{ denom: 'rune', amount: '1e2' }],
    [{ denom: 'rune', amount: '100\n' }],
    [{ denom: 'rune', amount: 100 }],
    [{ denom: 'rune', amount: (1n << 128n).toString() }],
    [{ denom: 'rune', amount: '9'.repeat(100_000) }],
    [{ denom: 'rune' }],
    [{ denom: 'rune', amount: '100', unexpected: true }],
    [{ denom: 'rune', amount: '100' }, { denom: 'rune', amount: '200' }],
    [{ denom: 'x/ruji', amount: '100' }, { denom: 'rune', amount: '100' }],
    ...['', 'ru', '1coin', '/rune', 'rúne', 'rune coin', 'rune\n', 'r'.repeat(129)]
      .map(denom => [{ denom, amount: '100' }]),
    Array.from({ length: 17 }, (_, index) => ({
      denom: `coin${index.toString().padStart(2, '0')}`, amount: '1',
    })),
  ]) {
    assert.throws(() => parseV2CallRelayerFeeCaps(invalid), /Invalid/)
  }
  assert.equal(parseV2CallRelayerFeeCaps(Array.from({ length: 16 }, (_, index) => ({
    denom: `coin${index.toString().padStart(2, '0')}`, amount: '1',
  }))).size, 16)
})

test('strictly parses public fee and sponsorship configuration', () => {
  assert.deepEqual([...parseV2MinFees('rune=100,btc/btc=2')], [
    ['rune', 100n],
    ['btc/btc', 2n],
  ])
  assert.deepEqual([...parseSponsoredActions('create_subwallet,merge_reserve_notes')], [
    'create_subwallet',
    'merge_reserve_notes',
  ])
  assert.throws(() => parseV2MinFees('rune=0'), /minimum/)
  assert.throws(() => parseSponsoredActions('deposit'), /sponsored/)
})

test('explicit full sponsorship admits non-RUNE reserve and product calls without bypassing validation', () => {
  const sponsored = {
    ...policy(), minFees: parseV2MinFees(''),
    sponsoredActions: parseSponsoredActions('withdraw,transfer_to_subwallet,merge_reserve_notes,create_subwallet,call_subwallet,shield_from_subwallet'),
    callRelayerFeeCaps: new Map([['rune', 200n]]),
  }
  assert.equal(sponsored.sponsoredActions.size, 6)
  const base = {
    root: field(1), nullifier: field(2), output_commitment: field(3),
    encrypted_output: encrypted, expiry_height: 123, proof,
  }
  const { nullifier: _nullifier, ...mergedBase } = base
  const { proof: _proof, ...shieldBase } = base
  const examples = [
    { withdraw: { ...base, denom: 'tron-trx', spend_amount: '50000000', relayer_fee: '0', recipient: address } },
    { transfer_to_subwallet: { ...base, denom: 'tron-trx', spend_amount: '50000000', relayer_fee: '0', subwallet: contractAddress } },
    { merge_reserve_notes: { ...mergedBase, nullifier_a: field(2), nullifier_b: field(4) } },
    { create_subwallet: { ...base, salt: Buffer.from('fixture salt').toString('base64') } },
    { call_subwallet: { ...subwalletCall([{ denom: 'tron-trx', amount: '50000000' }]).call_subwallet, relayer_fee: null } },
    { shield_from_subwallet: {
      ...shieldBase, subwallet: contractAddress, amount: { denom: 'tron-trx', amount: '50000000' },
      reserve_commitment: field(4), encrypted_reserve_note: encrypted,
      reserve_deposit_proof: proof, control_proof: proof,
    } },
  ]
  for (const message of examples) {
    assert.equal(validateV2RelayMessage(message, sponsored).message, message)
    assert.throws(() => validateV2RelayMessage(message, { ...sponsored, sponsoredActions: new Set() }), /fee/)
  }
  const malformed = { withdraw: { ...examples[0].withdraw!, proof: 'invalid' } }
  assert.throws(() => validateV2RelayMessage(malformed, sponsored), /proof/)
  const cappedCall = subwalletCall()
  cappedCall.call_subwallet.relayer_fee = { denom: 'rune', amount: '201' }
  assert.throws(() => validateV2RelayMessage(cappedCall, sponsored), /maximum/)
  const freeCall = examples[4]
  assert.throws(() => validateV2RelayMessage(freeCall, { ...sponsored, maxCalls: 0 }), /calls/)
  assert.throws(() => validateV2RelayMessage(freeCall, { ...sponsored, maxMessageBytes: 1 }), /message/)
})

const sponsoredAll = () => policy(new Set<V2RelayAction>([
  'transfer_to_subwallet', 'call_subwallet', 'merge_reserve_notes', 'register_control',
]))
const funding = (sub = contractAddress, nullifier = 11) => ({
  transfer_to_subwallet: {
    root: field(1), nullifier: field(nullifier), output_commitment: field(12),
    encrypted_output: encrypted, denom: 'rune', spend_amount: '1000', relayer_fee: '0',
    subwallet: sub, expiry_height: 123, proof,
  },
})
const subCall = (sub = contractAddress, nullifier = 21) => ({
  call_subwallet: {
    root: field(1), nullifier: field(nullifier), output_commitment: field(22),
    encrypted_output: encrypted, subwallet: sub,
    calls: [{ bank_send: { to_address: address, amount: [{ denom: 'rune', amount: '900' }] } }],
    relayer_fee: null, expiry_height: 123, proof,
  },
})

test('bundles exactly one funding transfer with the same sub-wallet call', () => {
  const bundle = [funding(), subCall()]
  assert.deepEqual(validateV2RelayBundle(bundle, sponsoredAll()), {
    actions: ['transfer_to_subwallet', 'call_subwallet'],
    messages: bundle,
    nullifiers: [field(11), field(21)],
  })
})

test('rejects any other bundle shape', () => {
  const other = toBech32('thor', new Uint8Array(32).fill(9))
  // Wrong order, a single message, three messages.
  assert.throws(() => validateV2RelayBundle([subCall(), funding()], sponsoredAll()), /Unsupported/)
  assert.throws(() => validateV2RelayBundle([funding()], sponsoredAll()), /Invalid relay bundle/)
  assert.throws(
    () => validateV2RelayBundle([funding(), subCall(), subCall()], sponsoredAll()),
    /Invalid relay bundle/,
  )
  // Funding one sub-wallet while another one calls.
  assert.throws(() => validateV2RelayBundle([funding(other), subCall()], sponsoredAll()), /must fund/)
  // The same note spent twice.
  assert.throws(() => validateV2RelayBundle([funding(contractAddress, 5), subCall(contractAddress, 5)], sponsoredAll()), /Duplicate/)
  // Registration or merges never bundle, and each message keeps its own checks.
  assert.throws(() => validateV2RelayBundle([
    { register_control: { commitment: field(1), encrypted_note: encrypted, proof } }, subCall(),
  ], sponsoredAll()), /Unsupported|Registration/)
  assert.throws(() => validateV2RelayBundle(
    [funding(), { call_subwallet: { ...subCall().call_subwallet, injected: true } }],
    sponsoredAll(),
  ), /fields/)
  assert.throws(() => validateV2RelayBundle({ msgs: [funding(), subCall()] }, sponsoredAll()), /Invalid relay bundle/)
})


// Ported from the K relayer work: the field is accepted where the attested
// deployment has a fee policy (`feeAuthorization`), exactly as K defines it.
test('passes exact optional protocol fee authorization only on fee-bearing actions', () => {
  // Under the one fee rule a Reserve transfer is free for the relayer: it is sponsored, with a zero relayer fee.
  const feePolicy = (sponsoredActions: ReadonlySet<V2RelayAction> = new Set(['withdraw', 'transfer_to_subwallet'])): V2RelayPolicy => ({
    ...policy(sponsoredActions), feeAuthorization: true,
  })
  const authorization = { policy_version: 3, protocol_fee_bps: 25 }
  const free = { ...withdrawal().withdraw, relayer_fee: '0' }
  const transfer = { ...free, subwallet: address } as Record<string, unknown>
  delete transfer.recipient
  const messages = [
    { withdraw: free },
    { transfer_to_subwallet: transfer },
    { call_subwallet: {
      root: field(1), nullifier: field(2), output_commitment: field(3),
      encrypted_output: encrypted, subwallet: contractAddress,
      calls: [{ bank_send: { to_address: address, amount: [{ denom: 'rune', amount: '1000' }] } }],
      relayer_fee: { denom: 'rune', amount: '100' }, expiry_height: 123, proof,
    } },
  ] as Array<Record<string, Record<string, unknown>>>
  for (const message of messages) {
    const body = Object.values(message)[0]
    assert.doesNotThrow(() => validateV2RelayMessage(message, feePolicy()))
    body.fee_authorization = authorization
    assert.equal(validateV2RelayMessage(message, feePolicy()).message, message)
    assert.equal(body.fee_authorization, authorization)
    // The discount table, when not empty: canonical, at most 32 entries.
    body.fee_authorization = { ...authorization, fee_discounts: [{ target: { denom: 'rune' }, bps: 5 }] }
    assert.doesNotThrow(() => validateV2RelayMessage(message, feePolicy()))
    for (const invalid of [null, {}, { ...authorization, extra: true },
      { ...authorization, policy_version: '3' }, { ...authorization, protocol_fee_bps: 1001 },
      { ...authorization, fee_discounts: [{ target: { denom: 'rune' }, bps: 1001 }] },
      { ...authorization, fee_discounts: [{ target: { denom: 'usdc' }, bps: 1 }, { target: { denom: 'rune' }, bps: 1 }] }]) {
      body.fee_authorization = invalid
      assert.throws(() => validateV2RelayMessage(message, feePolicy()), /fee|fields/)
    }
    // The exact debit list, when bound: sorted unique positive u128 coins.
    body.fee_authorization = { ...authorization, protocol_fees: [{ denom: 'rune', amount: '1' }] }
    assert.doesNotThrow(() => validateV2RelayMessage(message, feePolicy()))
    body.fee_authorization = { ...authorization, protocol_fees: [] }
    assert.doesNotThrow(() => validateV2RelayMessage(message, feePolicy()))
    for (const protocol_fees of [null, [{ denom: 'rune', amount: '0' }],
      [{ denom: 'usdc', amount: '2' }, { denom: 'rune', amount: '1' }]]) {
      body.fee_authorization = { ...authorization, protocol_fees }
      assert.throws(() => validateV2RelayMessage(message, feePolicy()), /Invalid/)
    }
  }
  const creation = { create_subwallet: {
    root: field(1), nullifier: field(2), output_commitment: field(3), encrypted_output: encrypted,
    expiry_height: 123, proof, fee_authorization: authorization,
  } }
  assert.throws(() => validateV2RelayMessage(creation, feePolicy(new Set(['create_subwallet']))), /fields/)
  for (const action of [
    'schedule_protocol_fee_update', 'apply_protocol_fee_update', 'cancel_protocol_fee_update',
    'schedule_fee_rules_update', 'apply_fee_rules_update', 'cancel_fee_rules_update',
  ]) {
    assert.throws(() => validateV2RelayMessage({ [action]: {} }, feePolicy()), /Unsupported/)
  }
})

test('a legacy deployment (no fee policy) rejects fee authorization exactly as before', () => {
  const authorization = { policy_version: 0, protocol_fee_bps: 15 }
  const legacy = { ...sponsoredAll(), sponsoredActions: new Set<V2RelayAction>(['withdraw', 'transfer_to_subwallet', 'call_subwallet']) }
  for (const flag of [undefined, false]) {
    const current: V2RelayPolicy = { ...legacy, ...(flag === undefined ? {} : { feeAuthorization: flag }) }
    for (const message of [withdrawal(), funding(), subCall()] as Array<Record<string, Record<string, unknown>>>) {
      const before = validateV2RelayMessage(message, current)
      const action = Object.keys(message)[0]
      const bound = { [action]: { ...message[action], fee_authorization: authorization } }
      // The same error as a legacy relayer that has never heard of the field.
      assert.throws(() => validateV2RelayMessage(bound, current), new RegExp(`^Error: Invalid ${action} fields$`))
      assert.deepEqual(validateV2RelayMessage(message, current), before)
    }
    assert.throws(() => validateV2RelayBundle([
      { transfer_to_subwallet: { ...funding().transfer_to_subwallet, fee_authorization: authorization } }, subCall(),
    ], current), /fields/)
    assert.throws(() => validateV2RelayBundle([
      funding(), { call_subwallet: { ...subCall().call_subwallet, fee_authorization: authorization } },
    ], current), /fields/)
  }
})

test('with a fee policy, both messages of a funding bundle may carry their own exact authorization', () => {
  const current: V2RelayPolicy = { ...sponsoredAll(), feeAuthorization: true }
  const fund = funding(), call = subCall()
  const transferAuthorization = { policy_version: 2, protocol_fee_bps: 15, protocol_fees: [] }
  const callAuthorization = { policy_version: 2, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '2' }] }
  const bundle = [
    { transfer_to_subwallet: { ...fund.transfer_to_subwallet, fee_authorization: transferAuthorization } },
    { call_subwallet: { ...call.call_subwallet, fee_authorization: callAuthorization } },
  ]
  const before = JSON.stringify(bundle)
  assert.deepEqual(validateV2RelayBundle(bundle, current), {
    actions: ['transfer_to_subwallet', 'call_subwallet'], messages: bundle, nullifiers: [field(11), field(21)],
  })
  assert.equal(JSON.stringify(bundle), before, 'validation never edits an authorization')
  // Either message alone may carry one (version zero allows omission).
  assert.doesNotThrow(() => validateV2RelayBundle([bundle[0], call], current))
  assert.doesNotThrow(() => validateV2RelayBundle([fund, bundle[1]], current))
  for (const invalid of [{ ...transferAuthorization, protocol_fees: null }, { policy_version: 2 }, 'v2']) {
    assert.throws(() => validateV2RelayBundle([
      { transfer_to_subwallet: { ...fund.transfer_to_subwallet, fee_authorization: invalid } }, bundle[1],
    ], current), /Invalid/)
    assert.throws(() => validateV2RelayBundle([
      bundle[0], { call_subwallet: { ...call.call_subwallet, fee_authorization: invalid } },
    ], current), /Invalid/)
  }
})

test('the one-fee-rule build: create_subwallet carries no salt, and a body that still carries one is refused', () => {
  const unsalted = { create_subwallet: {
    root: field(1), nullifier: field(2), output_commitment: field(3), encrypted_output: encrypted, expiry_height: 123, proof,
  } }
  const salted = { create_subwallet: { ...unsalted.create_subwallet, salt: Buffer.from('salt').toString('base64') } }
  const current: V2RelayPolicy = { ...policy(new Set(['create_subwallet'])), feeAuthorization: true }
  assert.deepEqual(validateV2RelayMessage(unsalted, current), { action: 'create_subwallet', message: unsalted, nullifiers: [field(2)] })
  for (const salt of [Buffer.from('salt').toString('base64'), '', null, 'not base64!']) {
    assert.throws(() => validateV2RelayMessage({ create_subwallet: { ...unsalted.create_subwallet, salt } }, current), /salt/)
  }
  // Unsponsored: refused like every free action.
  assert.throws(() => validateV2RelayMessage(unsalted, { ...current, sponsoredActions: new Set() }), /fee does not meet policy/)
  // A legacy deployment (no fee policy) keeps the salt it always required.
  const legacy = policy(new Set(['create_subwallet']))
  assert.equal(validateV2RelayMessage(salted, legacy).action, 'create_subwallet')
  assert.throws(() => validateV2RelayMessage(unsalted, legacy), /fields/)
})

test('the one-fee-rule build: no relayer fee on withdrawals, funding transfers and calls that attach no coins', () => {
  const current: V2RelayPolicy = {
    ...policy(new Set(['withdraw', 'transfer_to_subwallet', 'call_subwallet'])), feeAuthorization: true,
    callRelayerFeeCaps: new Map([['rune', 200n]]),
  }
  const transfer = (fee: string) => ({ transfer_to_subwallet: { ...funding().transfer_to_subwallet, relayer_fee: fee } })
  const withdraw = (fee: string) => ({ withdraw: { ...withdrawal().withdraw, relayer_fee: fee } })
  for (const message of [withdraw('0'), transfer('0')]) assert.doesNotThrow(() => validateV2RelayMessage(message, current))
  for (const message of [withdraw('100'), withdraw('1'), transfer('1')]) {
    assert.throws(() => validateV2RelayMessage(message, current), /carry no relayer fee/)
  }
  // A call that attaches nothing: free, whatever the attested caps allow; zero-amount LP withdrawals attach nothing too.
  const claim = { wasm_execute: { contract_addr: contractAddress, msg: Buffer.from('{"claim":{}}').toString('base64'), funds: [] } }
  const lpWithdrawal = { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false },
    amount: '0', memo: '-:BTC.BTC:10000' } }
  for (const calls of [[claim], [lpWithdrawal], [claim, lpWithdrawal]]) {
    const call = (relayer_fee: unknown) => ({ call_subwallet: { ...subCall().call_subwallet, calls, relayer_fee } })
    assert.doesNotThrow(() => validateV2RelayMessage(call(null), current))
    assert.throws(() => validateV2RelayMessage(call({ denom: 'rune', amount: '1' }), current), /carry no relayer fee/)
    // A legacy deployment kept its attested caps for such calls.
    assert.doesNotThrow(() => validateV2RelayMessage(call({ denom: 'rune', amount: '1' }), { ...current, feeAuthorization: undefined }))
  }
  // A call that attaches coins may carry one, within the caps and the 10% bound.
  const paid = { call_subwallet: { ...subCall().call_subwallet, relayer_fee: { denom: 'rune', amount: '90' } } }
  assert.doesNotThrow(() => validateV2RelayMessage(paid, current))
  // One leg that attaches coins makes the whole call a paid one.
  assert.doesNotThrow(() => validateV2RelayMessage({ call_subwallet: { ...subCall().call_subwallet,
    calls: [claim, subCall().call_subwallet.calls[0]], relayer_fee: { denom: 'rune', amount: '200' } } }, current))
  // Legacy deployments keep paid withdrawals.
  assert.doesNotThrow(() => validateV2RelayMessage(withdraw('100'), { ...current, feeAuthorization: undefined }))
})

test('a zero relayer fee never counts as payment, even against a zero minimum', () => {
  const zeroMinimum: V2RelayPolicy = { ...policy(), minFees: new Map([['rune', 0n]]) }
  assert.throws(() => validateV2RelayMessage(funding(), zeroMinimum), /fee does not meet policy/)
  assert.doesNotThrow(() => validateV2RelayMessage(funding(), {
    ...zeroMinimum, sponsoredActions: new Set(['transfer_to_subwallet']),
  }))
})

test('D12: a shield may carry an own-funds attestation where the deployment takes them; its shape is exact, the contract verifies it', () => {
  const shield = (extra: Record<string, unknown> = {}) => ({ shield_from_subwallet: {
    root: field(1), nullifier: field(2), output_commitment: field(3), encrypted_output: encrypted, subwallet: contractAddress,
    amount: { denom: 'rune', amount: '500000000' }, reserve_commitment: field(4), encrypted_reserve_note: encrypted,
    reserve_deposit_proof: proof, expiry_height: 123, control_proof: proof, ...extra,
  } })
  const own = { node: address, expiry_height: 28_000_300, signature: Buffer.alloc(64, 7).toString('base64') }
  const shields = () => policy(new Set<V2RelayAction>(['shield_from_subwallet']))
  const d12 = { ...shields(), ownFunds: true }
  const carried = shield({ own_funds: own })
  assert.equal(validateV2RelayMessage(carried, d12).message, carried)
  assert.deepEqual(validateV2RelayMessage(carried, d12).nullifiers, [field(2)])
  assert.equal(validateV2RelayMessage(shield(), d12).message.shield_from_subwallet !== undefined, true, 'optional: a return without it waits')
  // A deployment that does not take them (an earlier build, off mode): refused as an unknown field, as before.
  for (const earlier of [shields(), { ...shields(), ownFunds: false }]) {
    assert.throws(() => validateV2RelayMessage(carried, earlier), /Invalid shield_from_subwallet fields/)
  }
  for (const bad of [
    null, 'x', [], { ...own, extra: 1 }, { node: own.node, expiry_height: own.expiry_height },
    { ...own, node: 'thor1nope' }, { ...own, node: toBech32('cosmos', new Uint8Array(20).fill(7)) },
    { ...own, expiry_height: 0 }, { ...own, expiry_height: -1 }, { ...own, expiry_height: 1.5 }, { ...own, expiry_height: '28000300' },
    { ...own, signature: Buffer.alloc(63, 7).toString('base64') }, { ...own, signature: Buffer.alloc(65, 7).toString('base64') },
    { ...own, signature: Buffer.alloc(64, 7).toString('base64').replace(/=+$/, '') }, { ...own, signature: '' },
  ]) {
    assert.throws(() => validateV2RelayMessage(shield({ own_funds: bad }), d12), /own-funds attestation|fields/, JSON.stringify(bad))
  }
  // Only shields carry one.
  assert.throws(() => validateV2RelayMessage({ withdraw: { ...withdrawal().withdraw, own_funds: own } }, d12), /fields/)
})
