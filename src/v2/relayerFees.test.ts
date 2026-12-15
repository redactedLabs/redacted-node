import assert = require('node:assert/strict')
import test = require('node:test')

import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { toBech32 } from '@cosmjs/encoding'
import { EncodeObject } from '@cosmjs/proto-signing'
import { createHash } from 'node:crypto'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'

import {
  createCosmjsV2Relayer, V2RelayOutcomeUnknownError, V2RelayPreflightError, V2RelayTransactionFailedError,
} from './relayer'
import { V2FeePolicyMismatchError, V2ProtocolFeePolicy } from './feePolicy'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'

// Executor-level fee checks. Signing, chain execution and every RPC call in
// this file are mocked; the contract's Rust tests verify genuine proofs.
const signedFixture = TxRaw.fromPartial({ bodyBytes: new Uint8Array([1, 2, 3]), authInfoBytes: new Uint8Array([4]), signatures: [new Uint8Array([5])] })
const signedBytes = TxRaw.encode(signedFixture).finish()
const signedHash = createHash('sha256').update(signedBytes).digest('hex').toUpperCase()
const successFixture = () => ({ transactionHash: signedHash, code: 0, height: 123 })
const fixtureConfig = {
  rpc: 'https://rpc.example', proxyContract: toBech32('thor', new Uint8Array(32).fill(1)),
  prefix: 'thor', gasPrice: '0rune',
  // Public deterministic fixture. All network/signing methods below are mocked.
  chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1',
}
const decoded = (message: EncodeObject) => JSON.parse(Buffer.from(message.value.msg).toString('utf8'))

const sub = toBech32('thor', new Uint8Array(32).fill(2))

// The one fee rule (feePolicy.ts). The FIN execution-settlement tests of the per-product
// registry are gone with it: the contract has no settlement proposal to decode any more.
const oneRule = (overrides: Partial<V2ProtocolFeePolicy> = {}): V2ProtocolFeePolicy => ({
  policy_version: 2, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: fixtureConfig.proxyContract, ...overrides,
})

test('queued proofs retain their exact authorization and stale fees fail before simulation or signing', async context => {
  let activeVersion = 0, finishBroadcast: () => void = () => undefined
  let announceBroadcast: () => void = () => undefined
  const broadcasting = new Promise<void>(resolve => { announceBroadcast = resolve })
  const finish = new Promise<void>(resolve => { finishBroadcast = resolve })
  const events: string[] = [], received: unknown[] = []
  const message = { call_subwallet: {
    expiry_height: 123, subwallet: sub, calls: [{}], relayer_fee: null,
    fee_authorization: { policy_version: 0, protocol_fee_bps: 15, protocol_fees: [] as Array<{ denom: string; amount: string }> },
  } }
  const original = structuredClone(message)
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate(_sender: string, messages: EncodeObject[]) {
      events.push('simulate')
      received.push(decoded(messages[0]))
      return 100
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, messages: EncodeObject[]) {
      events.push('sign')
      received.push(decoded(messages[0]))
      return signedFixture
    },
    async broadcastTx() {
      events.push('broadcast')
      announceBroadcast()
      await finish
      return successFixture()
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig,
    readProtocolFeePolicy: async () => oneRule({ policy_version: activeVersion, protocol_fee_bps: activeVersion ? 25 : 15 }),
    readCallFeeQuote: async () => ({ policy_version: activeVersion, protocol_fee_bps: activeVersion ? 25 : 15,
      taxable_amounts: [], protocol_fees: [], relayer_fee_allowed: false }),
  })
  const first = executor.relay(message)
  await broadcasting
  const second = executor.relay(message)
  const rejected = assert.rejects(second, V2FeePolicyMismatchError)
  activeVersion = 1
  // A caller changing its object must not reprice the proof already queued.
  message.call_subwallet.fee_authorization = { policy_version: 1, protocol_fee_bps: 25, protocol_fees: [] }
  finishBroadcast()
  assert.equal((await first).transactionHash, signedHash)
  await rejected
  assert.deepEqual(events, ['simulate', 'sign', 'broadcast'])
  assert.deepEqual(received, [original, original])
})

test('missing fee policy stays legacy-compatible and policy lookup failure never broadcasts', async context => {
  let unavailable = false, broadcast = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate(_sender: string, messages: EncodeObject[]) {
      assert.deepEqual(decoded(messages[0]), { call_subwallet: { expiry_height: 123 } })
      return 100
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async broadcastTx() { broadcast++; return successFixture() },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readProtocolFeePolicy: async () => {
    if (unavailable) throw new Error('RPC unavailable')
    return undefined
  } })
  const message = { call_subwallet: { expiry_height: 123 } }
  assert.equal((await executor.relay(message)).transactionHash, signedHash)
  unavailable = true
  await assert.rejects(executor.relay(message), V2RelayPreflightError)
  assert.equal(broadcast, 1)
})

test('fee policy timeout cannot resume into simulation or broadcast after a late lookup', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let finish: (value: undefined) => void = () => undefined
  let started: () => void = () => undefined
  const loading = new Promise<void>(resolve => { started = resolve })
  const result = new Promise<undefined>(resolve => { finish = resolve })
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { assert.fail('Timed-out fee check must not continue') },
    async simulate() { assert.fail('Timed-out fee check must not simulate') },
    async sign() { assert.fail('Timed-out fee check must not sign') },
    async broadcastTx() { assert.fail('Timed-out fee check must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readProtocolFeePolicy: () => {
    started()
    return result
  } })
  const pending = executor.relay({ call_subwallet: { expiry_height: 123 } })
  const rejected = assert.rejects(pending, V2RelayPreflightError)
  await loading
  context.mock.timers.tick(5_000)
  await rejected
  finish(undefined)
  await Promise.resolve()
})

// ---- Relayer-bundle additions: preflight pool, bundles, cache, legacy ----

const strictPolicy = (): V2ProtocolFeePolicy => oneRule()
const bundleTransfer = (protocol_fees: Array<{ denom: string; amount: string }> = [], relayer_fee = '0') => ({
  transfer_to_subwallet: {
    root: 'ab'.repeat(32), denom: 'usdc', spend_amount: '1000000', relayer_fee, subwallet: sub, expiry_height: 123,
    fee_authorization: { policy_version: 2, protocol_fee_bps: 15, protocol_fees },
  },
})
const bundleCall = (protocol_fees = [{ denom: 'usdc', amount: '1500' }]) => ({
  call_subwallet: {
    root: 'ab'.repeat(32), subwallet: sub, expiry_height: 124, relayer_fee: null,
    calls: [{ wasm_execute: { contract_addr: sub, msg: 'e30=', funds: [{ denom: 'usdc', amount: '1000000' }] } }],
    fee_authorization: { policy_version: 2, protocol_fee_bps: 15, protocol_fees },
  },
})
const paidQuote = () => ({
  policy_version: 2, protocol_fee_bps: 15, taxable_amounts: [{ denom: 'usdc', amount: '1000000' }],
  protocol_fees: [{ denom: 'usdc', amount: '1500' }], relayer_fee_allowed: true,
})

const mockedChain = (context: { mock: { method: (...args: any[]) => unknown } }, options: {
  simulate?: (messages: unknown[]) => number | Error
} = {}) => {
  const events: string[] = []
  const simulated: unknown[][] = [], signed: unknown[][] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { events.push('height'); return 118 },
    async queryContractSmart(_contract: string, query: Record<string, unknown>) {
      if ('is_known_root' in query) { events.push('root'); return { known: true } }
      throw new Error('unused query')
    },
    async simulate(_sender: string, messages: EncodeObject[]) {
      events.push('simulate')
      const values = messages.map(decoded)
      simulated.push(values)
      const result = options.simulate?.(values) ?? 100
      if (result instanceof Error) throw result
      return result
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, messages: EncodeObject[]) {
      events.push('sign')
      signed.push(messages.map(decoded))
      return signedFixture
    },
    async broadcastTx() { events.push('broadcast'); return successFixture() },
  } as unknown as SigningCosmWasmClient))
  return { events, simulated, signed }
}

test('preflight checks each fee authorization before height, root or simulation and never signs', async context => {
  const { events } = mockedChain(context)
  let policy = strictPolicy()
  const quotes: unknown[] = []
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig,
    readProtocolFeePolicy: async () => { events.push('policy'); return policy },
    readCallFeeQuote: async (subwallet, calls) => { events.push('quote'); quotes.push({ subwallet, calls }); return paidQuote() },
  })
  const bundle = [bundleTransfer(), bundleCall()]
  const before = JSON.stringify(bundle)
  await executor.preflight!(bundle)
  assert.deepEqual(events, ['policy', 'quote', 'height', 'root', 'simulate'])
  assert.deepEqual(quotes, [{ subwallet: sub, calls: bundleCall().call_subwallet.calls }])
  assert.equal(JSON.stringify(bundle), before, 'preflight never edits a message')
  // A moved policy is refused before any chain work; the stale check re-reads once.
  events.length = 0
  policy = { ...strictPolicy(), policy_version: 3 }
  await assert.rejects(executor.preflight!(bundle), V2FeePolicyMismatchError)
  assert.deepEqual(events, ['policy', 'policy'])
  // Either message alone can be stale.
  policy = strictPolicy()
  for (const stale of [
    [{ transfer_to_subwallet: { ...bundleTransfer().transfer_to_subwallet, fee_authorization: { policy_version: 1, protocol_fee_bps: 15, protocol_fees: [] } } }, bundleCall()],
    [bundleTransfer(), { call_subwallet: { ...bundleCall().call_subwallet, fee_authorization: { policy_version: 2, protocol_fee_bps: 16, protocol_fees: [{ denom: 'usdc', amount: '1500' }] } } }],
  ]) {
    events.length = 0
    await assert.rejects(executor.preflight!(stale), V2FeePolicyMismatchError)
    assert(!events.includes('simulate'))
  }
  // Registration keeps its own flow inside the queue: no fee reads.
  events.length = 0
  await executor.preflight!([{ register_control: { commitment: '1'.repeat(64), encrypted_note: 'AA==', proof: '1'.repeat(512) } }])
  assert.deepEqual(events, [])
})

test('a funding bundle: the transfer lists no debits (or omits them) and carries no relayer fee', async context => {
  const { events, signed } = mockedChain(context)
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig,
    readProtocolFeePolicy: async () => strictPolicy(),
    readCallFeeQuote: async () => { events.push('quote'); return paidQuote() },
  })
  const bundle = [bundleTransfer(), bundleCall()]
  assert.equal((await executor.relayBundle!(bundle)).transactionHash, signedHash)
  assert.deepEqual(events, ['quote', 'height', 'simulate', 'sign', 'broadcast'])
  assert.deepEqual(signed, [bundle], 'both messages signed exactly as proven, in order')
  // Funding is always free: its authorization may omit the debit list.
  events.length = 0
  const unlisted = { transfer_to_subwallet: { ...bundleTransfer().transfer_to_subwallet, fee_authorization: { policy_version: 2, protocol_fee_bps: 15 } } }
  await executor.preflight!([unlisted, bundleCall()])
  // A transfer reusing the call's debits is refused before simulation.
  events.length = 0
  await assert.rejects(executor.relayBundle!([bundleTransfer([{ denom: 'usdc', amount: '1500' }]), bundleCall()]), V2FeePolicyMismatchError)
  await assert.rejects(executor.preflight!([bundleTransfer([{ denom: 'usdc', amount: '1500' }]), bundleCall()]), V2FeePolicyMismatchError)
  // A relayer fee on a Reserve transfer is refused before simulation (FeeFreeActionRequiresZeroRelay).
  await assert.rejects(executor.relayBundle!([bundleTransfer([], '1'), bundleCall()]), /carry no relayer fee/)
  await assert.rejects(executor.preflight!([bundleTransfer([], '1'), bundleCall()]), /carry no relayer fee/)
  // The call's debits must equal the contract's own quote.
  await assert.rejects(executor.relayBundle!([bundleTransfer(), bundleCall([{ denom: 'usdc', amount: '1499' }])]),
    V2FeePolicyMismatchError)
  assert(!events.includes('simulate') && !events.includes('sign'))
})

test('single Reserve transfers and withdrawals with a relayer fee never reach simulation', async context => {
  const { events } = mockedChain(context)
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig,
    readProtocolFeePolicy: async () => strictPolicy(),
  })
  const withdrawal = (relayer_fee: string) => ({ withdraw: {
    ...bundleTransfer([], relayer_fee).transfer_to_subwallet, subwallet: undefined, recipient: sub,
  } })
  for (const message of [bundleTransfer([], '1'), withdrawal('1')]) {
    await assert.rejects(executor.relay(message), /carry no relayer fee/)
    await assert.rejects(executor.preflight!([message]), /carry no relayer fee/)
  }
  assert.deepEqual(events, [])
  assert.equal((await executor.relay(withdrawal('0'))).transactionHash, signedHash)
})

test('withdrawals and funding are checked without a quote; every bound Spending call reads the contract\'s quote', async context => {
  const { events, signed } = mockedChain(context)
  const policy = oneRule({ policy_version: 1, protocol_fee_bps: 25, withdraw_fee_bps: 10 })
  let quotes = 0
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig,
    readProtocolFeePolicy: async () => policy,
    readCallFeeQuote: async () => { quotes++; return { policy_version: 1, protocol_fee_bps: 25,
      taxable_amounts: [{ denom: 'usdc', amount: '1000000' }], protocol_fees: [{ denom: 'usdc', amount: '2500' }], relayer_fee_allowed: true } },
  })
  const bound = (message: Record<string, Record<string, unknown>>, version = 1, bps = 25, fees?: Array<{ denom: string; amount: string }>) => {
    const action = Object.keys(message)[0]
    const body = { ...message[action] }
    body.fee_authorization = { policy_version: version, protocol_fee_bps: bps, ...(fees ? { protocol_fees: fees } : {}) }
    return { [action]: body }
  }
  const call = () => bound(bundleCall(), 1, 25, [{ denom: 'usdc', amount: '2500' }])
  const bundle = [bound(bundleTransfer()), call()]
  await executor.preflight!(bundle)
  assert.equal((await executor.relayBundle!(bundle)).transactionHash, signedHash)
  assert.deepEqual(signed, [bundle])
  assert.equal(quotes, 2, 'the call quote is read in preflight and again in the queue')
  // A withdrawal of 1,000,000 at 10 bps binds 1,000; no quote is read for it.
  const withdrawal = (fees: Array<{ denom: string; amount: string }>) =>
    bound({ withdraw: { ...bundleTransfer().transfer_to_subwallet, subwallet: undefined, recipient: sub } }, 1, 25, fees)
  assert.equal((await executor.relay(withdrawal([{ denom: 'usdc', amount: '1000' }]))).transactionHash, signedHash)
  await assert.rejects(executor.relay(withdrawal([])), V2FeePolicyMismatchError)
  assert.equal(quotes, 2)
  for (const stale of [[bound(bundleTransfer(), 0, 15), call()], [bound(bundleTransfer()), bound(bundleCall(), 1, 15, [{ denom: 'usdc', amount: '2500' }])]]) {
    await assert.rejects(executor.relayBundle!(stale), V2FeePolicyMismatchError)
  }
  // Omission is valid only at version zero.
  const unbound = { call_subwallet: { ...bundleCall().call_subwallet } } as Record<string, Record<string, unknown>>
  delete unbound.call_subwallet.fee_authorization
  await assert.rejects(executor.relay(unbound), V2FeePolicyMismatchError)
  assert.equal(events.filter(event => event === 'simulate').length, 3)
})

test('a stale verdict from a cached policy is confirmed by one fresh read before refusing', async context => {
  const { events } = mockedChain(context)
  let chainVersion = 3
  const reads: string[] = []
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig,
    // A cache that still serves version 2 until asked for a fresh read.
    readProtocolFeePolicy: async options => {
      reads.push(options?.fresh ? 'fresh' : 'cached')
      return { ...strictPolicy(), policy_version: options?.fresh ? chainVersion : 2 }
    },
    readCallFeeQuote: async () => ({ ...paidQuote(), policy_version: chainVersion }),
  })
  const at = (version: number) => [
    { transfer_to_subwallet: { ...bundleTransfer().transfer_to_subwallet, fee_authorization: { policy_version: version, protocol_fee_bps: 15, protocol_fees: [] } } },
    { call_subwallet: { ...bundleCall().call_subwallet, fee_authorization: { policy_version: version, protocol_fee_bps: 15, protocol_fees: [{ denom: 'usdc', amount: '1500' }] } } },
  ]
  // The proof already binds the new epoch: accepted after the fresh read.
  await executor.preflight!(at(3))
  assert.deepEqual(reads, ['cached', 'fresh'])
  assert.equal(events.filter(event => event === 'simulate').length, 1)
  // A proof older than the chain stays stale after the fresh read.
  reads.length = 0
  await assert.rejects(executor.preflight!(at(2)), V2FeePolicyMismatchError)
  assert.deepEqual(reads, ['cached', 'fresh'])
  // When the fresh read agrees with the cache, the first verdict stands.
  chainVersion = 2
  reads.length = 0
  await assert.rejects(executor.preflight!(at(1)), V2FeePolicyMismatchError)
  assert.deepEqual(reads, ['cached', 'fresh'])
})

test('a legacy relayer (no fee policy) reads no fees and never reinterprets a chain error as a fee change', async context => {
  const stale = new Error('failed to execute message; message index: 0: protocol fee authorization is missing or out of date; refresh the fee quote: execute wasm contract failed')
  const { events } = mockedChain(context, { simulate: () => stale })
  const legacy = await createCosmjsV2Relayer({ ...fixtureConfig })
  const message = { call_subwallet: { ...bundleCall().call_subwallet } } as Record<string, Record<string, unknown>>
  delete message.call_subwallet.fee_authorization
  for (const run of [() => legacy.preflight!([message]), () => legacy.relay(message)]) {
    await assert.rejects(run(), (error: unknown) => {
      assert(error instanceof V2RelayPreflightError)
      assert.equal(error.staleFeePolicy, false)
      return true
    })
  }
  assert.deepEqual(events, ['height', 'root', 'simulate', 'height', 'simulate'])
  // The same chain answer on a fee-aware relayer is a fee change (a race with an update).
  const aware = await createCosmjsV2Relayer({ ...fixtureConfig,
    readProtocolFeePolicy: async () => oneRule({ policy_version: 0 }),
  })
  await assert.rejects(aware.relay(message), (error: unknown) =>
    error instanceof V2RelayPreflightError && error.staleFeePolicy)
})

test('all fee checks of one request share one overall bound inside the signer slot', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const events: string[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { events.push('height'); return 118 },
    async simulate() { events.push('simulate'); return 100 },
    async sign() { assert.fail('A timed-out fee check must not sign') },
    async broadcastTx() { assert.fail('A timed-out fee check must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const later = <T>(value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), 4_000))
  // Each step answers within its own 5 s bound: a cached (older) policy, then
  // a fresh one after the stale verdict, then the call quote.
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig,
    readProtocolFeePolicy: options => later({ ...strictPolicy(), policy_version: options?.fresh ? 3 : 2 }),
    readCallFeeQuote: () => later({ ...paidQuote(), policy_version: 3 }),
  })
  const at3 = [
    { transfer_to_subwallet: { ...bundleTransfer().transfer_to_subwallet, fee_authorization: { policy_version: 3, protocol_fee_bps: 15, protocol_fees: [] } } },
    { call_subwallet: { ...bundleCall().call_subwallet, fee_authorization: { policy_version: 3, protocol_fee_bps: 15, protocol_fees: [{ denom: 'usdc', amount: '1500' }] } } },
  ]
  let settled = false
  const outcome = executor.relayBundle!(at3).then(() => 'relayed', (error: unknown) => error)
  void outcome.then(() => { settled = true })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  for (const step of [4_000, 4_000, 2_000]) {
    await settle()
    context.mock.timers.tick(step)
  }
  await settle()
  // At 10 s the whole check has timed out, although no single step did.
  assert.equal(settled, true)
  assert((await outcome) instanceof V2RelayPreflightError)
  context.mock.timers.tick(10_000)
  await settle()
  assert.deepEqual(events, [])
})
