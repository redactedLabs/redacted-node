import assert = require('node:assert/strict')
import test = require('node:test')

import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { fromUtf8, toBech32, toUtf8 } from '@cosmjs/encoding'
import { EncodeObject } from '@cosmjs/proto-signing'
import { BroadcastTxError, Coin, TimeoutError } from '@cosmjs/stargate'
import { createHash } from 'node:crypto'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { QuerySmartContractStateRequest, QuerySmartContractStateResponse } from 'cosmjs-types/cosmwasm/wasm/v1/query'

import {
  applyTransportTimeout, assertV2RelayerFeeBalance, CHAIN_MISMATCH_REFUSAL, classifyBroadcastFailure, createCosmjsV2Relayer,
  isTransientReadError, V2RelayChainMismatchError,
  parseReadFailoverRpcs, V2RelayGasPolicyError, V2RelayNotAcceptedError, V2RelayOutcomeUnknownError, V2RelayPreflightError,
  V2RelayStageTimeoutError, V2RelayTransactionFailedError,
} from './relayer'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'
import { V2NodeModeRequiredError } from './proxyMode'
import { V2NodeLightError, V2ScreeningUnavailableError } from './screening/errors'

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

/** The first signature's explicit signer data: the primary's account and REDACTED_CHAIN_ID, never the RPC's status. */
const FIRST_SIGN = { accountNumber: 44, sequence: 7, chainId: TEST_CHAIN_ID }

/** Polls until `condition` holds; fails (never hangs) after `milliseconds`. */
const eventually = async (condition: () => boolean, milliseconds = 5_000) => {
  const deadline = Date.now() + milliseconds
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

test('read-only reconciliation validates the signed identity and inclusion without signing or broadcasting', async context => {
  const calls: string[] = []
  const found = () => ({ hash: signedHash, tx: signedBytes, height: 123, code: 0 })
  let receipt: unknown = found()
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getTx(hash: string) {
      calls.push(hash)
      if (receipt instanceof Error) throw receipt
      return receipt
    },
    async sign() { assert.fail('Reconciliation must not sign') },
    async broadcastTx() { assert.fail('Reconciliation must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  assert.equal(await executor.reconcile!('invalid'), undefined)
  assert.deepEqual(calls, [])
  assert.deepEqual(await executor.reconcile!(signedHash.toLowerCase()), {
    transactionHash: signedHash, height: 123, code: 0,
  })
  receipt = { ...found(), code: 7 }
  assert.deepEqual(await executor.reconcile!(signedHash), { transactionHash: signedHash, height: 123, code: 7 })
  for (const invalid of [
    undefined, null, new Error('RPC unavailable'),
    { ...found(), hash: 'a'.repeat(64) }, { ...found(), tx: new Uint8Array([9]) },
    { ...found(), height: 0 }, { ...found(), code: -1 }, { ...found(), code: 0x100000000 },
  ]) {
    receipt = invalid
    assert.equal(await executor.reconcile!(signedHash), undefined)
  }
  assert(calls.every(hash => hash === signedHash))
})

test('read-only reconciliation is bounded and cannot resume into a submission', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let finish: (value: unknown) => void = () => undefined
  const pending = new Promise(resolve => { finish = resolve })
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    getTx() { return pending },
    async sign() { assert.fail('Reconciliation must not sign') },
    async broadcastTx() { assert.fail('Reconciliation must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const result = executor.reconcile!(signedHash)
  context.mock.timers.tick(5_000)
  assert.equal(await result, undefined)
  finish({ hash: signedHash, tx: signedBytes, height: 123, code: 0 })
  await Promise.resolve()
})

test('transaction fee coverage requires a matching canonical SDK bank balance', () => {
  const required = { denom: 'rune', amount: '130' }
  for (const amount of ['130', '131', ((1n << 256n) - 1n).toString()]) {
    assert.doesNotThrow(() => assertV2RelayerFeeBalance(required, { denom: 'rune', amount }))
  }
  for (const amount of ['0', '129']) {
    assert.throws(
      () => assertV2RelayerFeeBalance(required, { denom: 'rune', amount }), /insufficient/,
    )
  }
  for (const balance of [
    null, undefined, [], {},
    { denom: 'tor', amount: '1000' },
    ...['', '0130', '-130', '+130', '1e3', '130.0', ' 130', '130\n', 130,
      (1n << 256n).toString(), '9'.repeat(100_000)]
      .map(amount => ({ denom: 'rune', amount })),
  ]) {
    assert.throws(() => assertV2RelayerFeeBalance(required, balance), /Invalid/)
  }
})

test('zero gas price still simulates proofs and enforces expiry and the 35m ceiling', async context => {
  const events: string[] = []
  let simulation: number | Error = 26_102_510
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (_rpc, _wallet, options) => {
    assert.equal(options?.gasPrice?.toString(), '0rune')
    return { ...signingChain(),
      async getHeight() { return 118 },
      async simulate() {
        events.push('simulate')
        if (simulation instanceof Error) throw simulation
        return simulation
      },
      async getBalance() {
        events.push('balance')
        return { denom: 'rune', amount: '0' }
      },
      async sign(_sender: string, _messages: unknown[], fee: unknown) {
        events.push('sign')
        assert.deepEqual(fee, { amount: [{ denom: 'rune', amount: '0' }], gas: '33933263' })
        return signedFixture
      },
      async broadcastTx(bytes: Uint8Array) {
        events.push('broadcast')
        assert.deepEqual(bytes, signedBytes)
        return successFixture()
      },
    } as unknown as SigningCosmWasmClient
  })
  const executor = await createCosmjsV2Relayer({
    rpc: 'https://rpc.example', proxyContract: toBech32('thor', new Uint8Array(32).fill(1)),
    prefix: 'thor', gasPrice: '0rune', maxSimulatedGas: '35000000', gasMultiplier: '1.30',
    // Public deterministic fixture; no real wallet or network is used.
    chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1',
  })
  const message = { call_subwallet: { expiry_height: 123 } }
  assert.deepEqual(await executor.relay(message), {
    transactionHash: signedHash, gasUsed: 26_102_510, gasLimit: 33_933_263,
  })
  assert.deepEqual(events, ['simulate', 'balance', 'sign', 'broadcast'])
  for (const invalid of [35_000_001, 0, -1, Infinity, NaN, 1.5]) {
    simulation = invalid
    events.length = 0
    await assert.rejects(executor.relay(message), V2RelayGasPolicyError)
    assert.deepEqual(events, ['simulate'])
  }
  simulation = new Error('invalid proof in mocked chain simulation')
  events.length = 0
  await assert.rejects(executor.relay(message), /invalid proof/)
  assert.deepEqual(events, ['simulate'])
  events.length = 0
  await assert.rejects(executor.relay({ call_subwallet: { expiry_height: 122 } }), /expires/)
  assert.deepEqual(events, [])
})

test('a configured gas ceiling accepts supported expensive calls but never broadcasts over the ceiling', async context => {
  let simulatedGas = 15_000_000
  let expectedFee = { amount: [{ denom: 'rune', amount: '390000' }], gas: '19500000' }
  const events: string[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate() { events.push('simulate'); return simulatedGas },
    async getBalance() {
      events.push('balance')
      return { denom: 'rune', amount: '910000' }
    },
    async sign(_sender: string, _messages: unknown[], fee: unknown) {
      events.push('sign')
      assert.deepEqual(fee, expectedFee)
      return signedFixture
    },
    async broadcastTx(bytes: Uint8Array) {
      events.push('broadcast')
      assert.deepEqual(bytes, signedBytes)
      return successFixture()
    },
  } as unknown as SigningCosmWasmClient))
  const config = {
    rpc: 'https://rpc.example', proxyContract: toBech32('thor', new Uint8Array(32).fill(1)),
    prefix: 'thor', gasPrice: '0.02rune',
    // Public deterministic fixture, never a funded account.
    chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1',
  }
  const message = { shield_from_subwallet: { expiry_height: 123 } }
  const defaultExecutor = await createCosmjsV2Relayer(config)
  await assert.rejects(defaultExecutor.relay(message), V2RelayGasPolicyError)
  assert.deepEqual(events, ['simulate'])

  events.length = 0
  const localExecutor = await createCosmjsV2Relayer({ ...config, maxSimulatedGas: '20000000' })
  assert.deepEqual(await localExecutor.relay(message), {
    transactionHash: signedHash, gasUsed: 15_000_000, gasLimit: 19_500_000,
  })
  assert.deepEqual(events, ['simulate', 'balance', 'sign', 'broadcast'])

  for (const invalidGas of [20_000_001, 0, -1, NaN, Infinity, 1.5]) {
    events.length = 0
    simulatedGas = invalidGas
    await assert.rejects(localExecutor.relay(message), V2RelayGasPolicyError)
    assert.deepEqual(events, ['simulate'])
  }

  simulatedGas = 26_102_510
  events.length = 0
  await assert.rejects(localExecutor.relay(message), V2RelayGasPolicyError)
  assert.deepEqual(events, ['simulate'])
  const marketExecutor = await createCosmjsV2Relayer({ ...config, maxSimulatedGas: '35000000' })
  expectedFee = { amount: [{ denom: 'rune', amount: '678666' }], gas: '33933263' }
  events.length = 0
  assert.deepEqual(await marketExecutor.relay(message), {
    transactionHash: signedHash, gasUsed: 26_102_510, gasLimit: 33_933_263,
  })
  assert.deepEqual(events, ['simulate', 'balance', 'sign', 'broadcast'])
  simulatedGas = 35_000_000
  expectedFee = { amount: [{ denom: 'rune', amount: '910000' }], gas: '45500000' }
  await marketExecutor.relay(message)
  simulatedGas = 35_000_001
  events.length = 0
  await assert.rejects(marketExecutor.relay(message), V2RelayGasPolicyError)
  assert.deepEqual(events, ['simulate'])
})

test('relayer verifies its own outer fee after complete simulation and fails closed before execution', async context => {
  const proxy = toBech32('thor', new Uint8Array(32).fill(1))
  const subwallet = toBech32('thor', new Uint8Array(32).fill(2))
  const destination = toBech32('thor', new Uint8Array(32).fill(3))
  const field = (value: number) => value.toString(16).padStart(64, '0')
  const message = {
    call_subwallet: {
      root: field(1), nullifier: field(2), output_commitment: field(3),
      encrypted_output: Buffer.from('authenticated ciphertext').toString('base64'),
      subwallet,
      calls: [{ wasm_execute: {
        contract_addr: destination,
        msg: Buffer.from('{"claim":{}}').toString('base64'), funds: [],
      } }],
      relayer_fee: { denom: 'rune', amount: '200' }, expiry_height: 123, proof: '1'.repeat(512),
    },
  }
  let relayerAddress: string
  let balance: unknown = { denom: 'rune', amount: '130' }
  let events: string[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate(sender: string, messages: unknown[], memo: string) {
      events.push('simulate')
      assert.equal(sender, relayerAddress)
      assert.equal(memo, '')
      assert.deepEqual(messages, [{
        typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
        value: {
          sender: relayerAddress, contract: proxy, msg: toUtf8(JSON.stringify(message)), funds: [],
        },
      }])
      return 100
    },
    async getBalance(queriedAddress: string, denom: string) {
      events.push('balance')
      assert.equal(queriedAddress, relayerAddress)
      assert.notEqual(queriedAddress, subwallet)
      assert.equal(denom, 'rune')
      if (balance instanceof Error) throw balance
      return balance as Coin
    },
    async sign(sender: string, messages: EncodeObject[], fee: unknown) {
      events.push('sign')
      assert.equal(sender, relayerAddress)
      assert.equal(messages[0].value.contract, proxy)
      assert.deepEqual(messages[0].value.msg, toUtf8(JSON.stringify(message)))
      assert.deepEqual(fee, { amount: [{ denom: 'rune', amount: '130' }], gas: '130' })
      return signedFixture
    },
    async broadcastTx(bytes: Uint8Array) {
      events.push('broadcast')
      assert.deepEqual(bytes, signedBytes)
      return successFixture()
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({
    rpc: 'https://rpc.example', proxyContract: proxy, prefix: 'thor', gasPrice: '1rune',
    // Public deterministic fixture, never a funded account.
    chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1',
  })
  relayerAddress = executor.address
  assert.deepEqual(await executor.relay(message), {
    transactionHash: signedHash, gasUsed: 100, gasLimit: 130,
  })
  assert.deepEqual(events, ['simulate', 'balance', 'sign', 'broadcast'])

  for (const unavailable of [
    { denom: 'rune', amount: '129' },
    { denom: 'tor', amount: '1000' },
    { denom: 'rune', amount: '0130' },
    null,
    new Error('RPC balance unavailable'),
  ]) {
    balance = unavailable
    events = []
    await assert.rejects(executor.relay(message), /insufficient|Invalid|unavailable/)
    assert.deepEqual(events, ['simulate', 'balance'])
  }

  balance = { denom: 'rune', amount: '131' }
  events = []
  assert.equal((await executor.relay(message)).transactionHash, signedHash)
  assert.deepEqual(events, ['simulate', 'balance', 'sign', 'broadcast'])
})

test('code-zero inclusion remains successful even when optional raw logs are malformed', async context => {
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async broadcastTx(bytes: Uint8Array) {
      broadcasts++
      assert.deepEqual(bytes, signedBytes)
      return { ...successFixture(), rawLog: 'non-JSON legacy node text' }
    },
    async execute() { throw new Error('Must not invoke post-confirmation log parser') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  assert.equal((await executor.relay({ call_subwallet: { expiry_height: 123 } })).transactionHash, signedHash)
  assert.equal(broadcasts, 1)
})

test('all post-broadcast uncertainty retains the precomputed hash without retrying', async context => {
  let result: unknown = new TimeoutError('Fixture receipt wait expired', signedHash)
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async broadcastTx() {
      broadcasts++
      if (result instanceof Error) throw result
      return result
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const msg = { call_subwallet: { expiry_height: 123 } }
  for (const uncertain of [
    result, new Error('RPC disconnected after accepting transaction'),
    { ...successFixture(), transactionHash: 'EF'.repeat(32) },
    { ...successFixture(), height: 0 }, { ...successFixture(), code: undefined },
    { ...successFixture(), code: 0x100000000 },
  ]) {
    result = uncertain
    const before = broadcasts
    await assert.rejects(executor.relay(msg), (error: unknown) => {
      assert(error instanceof V2RelayOutcomeUnknownError)
      assert.equal(error.transactionHash, signedHash)
      return true
    })
    assert.equal(broadcasts, before + 1)
  }
  result = { ...successFixture(), code: 5, rawLog: 'merkle root is not in the retained root history' }
  await assert.rejects(executor.relay(msg), (error: unknown) => {
    assert(error instanceof V2RelayTransactionFailedError)
    assert.equal(error.transactionHash, signedHash)
    assert.equal(error.chainCode, 5)
    assert(!(error instanceof V2RelayPreflightError))
    return true
  })
})

test('simulation and signing errors remain definite preflight failures with no broadcast', async context => {
  let failureAt: 'simulate' | 'sign' = 'simulate'
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate() {
      if (failureAt === 'simulate') throw new Error('merkle root is not in the retained root history')
      return 100
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { throw new Error('Fixture sequence lookup failed') },
    async broadcastTx() { broadcasts++; return successFixture() },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const msg = { call_subwallet: { expiry_height: 123 } }
  await assert.rejects(executor.relay(msg), (error: unknown) => {
    assert(error instanceof V2RelayPreflightError && error.staleRoot)
    return true
  })
  failureAt = 'sign'
  await assert.rejects(executor.relay(msg), (error: unknown) => {
    assert(error instanceof V2RelayPreflightError && !error.staleRoot)
    return true
  })
  assert.equal(broadcasts, 0)
})

test('stalled broadcast has a finite outcome wait and is never rebroadcast on late resolution', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let finish: (result: unknown) => void = () => undefined
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    broadcastTx() {
      broadcasts++
      return new Promise(resolve => { finish = resolve })
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const pending = executor.relay({ call_subwallet: { expiry_height: 123 } })
  const rejected = assert.rejects(pending, (error: unknown) => {
    assert(error instanceof V2RelayOutcomeUnknownError)
    assert.equal(error.transactionHash, signedHash)
    return true
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(broadcasts, 1)
  context.mock.timers.tick(90_000)
  await rejected
  finish(successFixture())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(broadcasts, 1)
})

test('a timed-out preflight never signs or broadcasts after its RPC finally resolves', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let finish: (gas: number) => void = () => undefined
  let signs = 0, broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    simulate() { return new Promise(resolve => { finish = resolve }) },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { signs++; return signedFixture },
    async broadcastTx() { broadcasts++; return successFixture() },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const pending = executor.relay({ call_subwallet: { expiry_height: 123 } })
  const rejected = assert.rejects(pending, V2RelayPreflightError)
  await new Promise(resolve => setImmediate(resolve))
  context.mock.timers.tick(30_000)
  await rejected
  finish(100)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(signs, 0)
  assert.equal(broadcasts, 0)
})

test('trusted pre-broadcast gate runs after signing, blocks submission safely, and cannot mutate signed bytes', async context => {
  const events: string[] = []
  let blocked = true
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { events.push('sign'); return signedFixture },
    async broadcastTx(bytes: Uint8Array) {
      events.push('broadcast')
      assert.deepEqual(bytes, signedBytes)
      return successFixture()
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig,
    async beforeBroadcast(bytes) {
      events.push('gate')
      assert.deepEqual(bytes, signedBytes)
      if (blocked) throw new Error('Fixture zero-gas policy unavailable')
      bytes.fill(0)
    },
  })
  const msg = { call_subwallet: { expiry_height: 123 } }
  await assert.rejects(executor.relay(msg), V2RelayPreflightError)
  assert.deepEqual(events, ['sign', 'gate'])
  blocked = false
  events.length = 0
  assert.equal((await executor.relay(msg)).transactionHash, signedHash)
  assert.deepEqual(events, ['sign', 'gate', 'broadcast'])
})

test('timed-out pre-broadcast gate cannot resume into broadcast after late completion', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let finish: () => void = () => undefined
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async broadcastTx() { broadcasts++; return successFixture() },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig,
    beforeBroadcast: () => new Promise<void>(resolve => { finish = resolve }),
  })
  const pending = executor.relay({ call_subwallet: { expiry_height: 123 } })
  const rejected = assert.rejects(pending, V2RelayPreflightError)
  await new Promise(resolve => setImmediate(resolve))
  context.mock.timers.tick(30_000)
  await rejected
  finish()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(broadcasts, 0)
})

test('a funding bundle is one signed transaction holding both messages in order', async context => {
  const signedMessages: EncodeObject[][] = []
  const simulated: EncodeObject[][] = []
  let heightChecks = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { heightChecks++; return 118 },
    async simulate(_sender: string, messages: EncodeObject[]) { simulated.push(messages); return 1_000 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, messages: EncodeObject[]) { signedMessages.push(messages); return signedFixture },
    async broadcastTx(bytes: Uint8Array) {
      assert.deepEqual(bytes, signedBytes)
      return successFixture()
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const fund = { transfer_to_subwallet: { expiry_height: 123 } }
  const call = { call_subwallet: { expiry_height: 124 } }
  assert.deepEqual(await executor.relayBundle!([fund, call]), {
    transactionHash: signedHash, gasUsed: 1_000, gasLimit: 1_300,
  })
  assert.equal(heightChecks, 1)
  assert.equal(simulated.length, 1)
  assert.equal(signedMessages.length, 1)
  const [messages] = signedMessages
  assert.deepEqual(messages.map(message => message.typeUrl), [
    '/cosmwasm.wasm.v1.MsgExecuteContract', '/cosmwasm.wasm.v1.MsgExecuteContract',
  ])
  assert.deepEqual(messages.map(message => JSON.parse(Buffer.from(message.value.msg).toString())), [fund, call])
  assert(messages.every(message => message.value.funds.length === 0))
  assert(messages.every(message => message.value.contract === fixtureConfig.proxyContract))
})

test('a bundle never carries a registration and every message must outlive the margin', async context => {
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async simulate() { assert.fail('Rejected bundles must not simulate') },
    async sign() { assert.fail('Rejected bundles must not sign') },
    async broadcastTx() { assert.fail('Rejected bundles must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  await assert.rejects(
    executor.relayBundle!([
      { register_control: { commitment: '1'.repeat(64), encrypted_note: 'AA==', proof: '1'.repeat(512) } },
      { call_subwallet: { expiry_height: 124 } },
    ]),
    V2RelayPreflightError,
  )
  await assert.rejects(
    executor.relayBundle!([
      { transfer_to_subwallet: { expiry_height: 124 } },
      { call_subwallet: { expiry_height: 119 } },
    ]),
    V2RelayPreflightError,
  )
})


test('broadcast failures are definitive only when the node refused the exact bytes', () => {
  const rpcError = (data: string) => new Error(JSON.stringify({ code: -32603, message: 'Internal error', data }))
  const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  assert.deepEqual(classifyBroadcastFailure(new BroadcastTxError(32, 'sdk', 'account sequence mismatch, expected 12, got 11: incorrect account sequence')),
    { kind: 'sequence', expected: 12, got: 11 })
  assert.deepEqual(classifyBroadcastFailure(new BroadcastTxError(32, 'sdk', 'unparseable')), { kind: 'rejected', reason: 'checktx' })
  assert.deepEqual(classifyBroadcastFailure(new BroadcastTxError(13, 'sdk', 'insufficient fees')), { kind: 'rejected', reason: 'checktx' })
  assert.deepEqual(classifyBroadcastFailure(new BroadcastTxError(19, 'sdk', 'tx already in mempool')), { kind: 'in_mempool' })
  assert.deepEqual(classifyBroadcastFailure(rpcError('mempool is full: number of txs 5000 (max: 5000)')), { kind: 'rejected', reason: 'mempool_full' })
  assert.deepEqual(classifyBroadcastFailure(rpcError('tx too large. Max size is 1048576, but got 2000000')), { kind: 'rejected', reason: 'tx_too_large' })
  assert.deepEqual(classifyBroadcastFailure(rpcError('tx already exists in cache')), { kind: 'in_mempool' })
  assert.deepEqual(classifyBroadcastFailure(fetchFailed), { kind: 'no_response' })
  assert.deepEqual(classifyBroadcastFailure(new Error('Bad status on response: 503')), { kind: 'no_response' })
  for (const ambiguous of [
    new TimeoutError('Fixture receipt wait expired', signedHash), new V2RelayStageTimeoutError(),
    new Error('RPC disconnected after accepting transaction'), 'string failure', undefined,
  ]) assert.deepEqual(classifyBroadcastFailure(ambiguous), { kind: 'ambiguous' })
})

test('a node refusal at broadcast is not accepted, while a pending copy stays unknown', async context => {
  let failure: unknown
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async broadcastTx() { broadcasts++; throw failure },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const msg = { call_subwallet: { expiry_height: 123 } }
  for (const [refusal, reason, retryAfter] of [
    [new BroadcastTxError(13, 'sdk', 'insufficient fees'), 'checktx', 6],
    [new Error('{"code":-32603,"message":"Internal error","data":"mempool is full: number of txs 5000"}'), 'mempool_full', 30],
    [new Error('{"code":-32603,"message":"Internal error","data":"tx too large. Max size is 1048576"}'), 'tx_too_large', 6],
  ] as const) {
    failure = refusal
    await assert.rejects(executor.relay(msg), (error: unknown) => {
      assert(error instanceof V2RelayNotAcceptedError)
      assert.equal(error.reason, reason)
      assert.equal(error.retryAfterSeconds, retryAfter)
      assert.equal(error.message, 'The network did not accept the transaction. No transaction was submitted.')
      return true
    })
  }
  for (const pending of [new BroadcastTxError(19, 'sdk', 'tx already in mempool'),
    new Error('{"code":-32603,"message":"Internal error","data":"tx already exists in cache"}')]) {
    failure = pending
    await assert.rejects(executor.relay(msg), (error: unknown) =>
      error instanceof V2RelayOutcomeUnknownError && error.transactionHash === signedHash)
  }
  assert.equal(broadcasts, 5, 'a refusal is never retried with the same bytes')
})

test('an account sequence mismatch is re-signed once with the expected sequence in the same slot', async context => {
  const resignedFixture = TxRaw.fromPartial({ bodyBytes: new Uint8Array([9, 9]), authInfoBytes: new Uint8Array([4]), signatures: [new Uint8Array([5])] })
  const resignedBytes = TxRaw.encode(resignedFixture).finish()
  const resignedHash = createHash('sha256').update(resignedBytes).digest('hex').toUpperCase()
  const signerData: unknown[] = []
  const gated: string[] = []
  const broadcast: string[] = []
  let refuseAgain = false
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async getSequence() { return { accountNumber: 44, sequence: 7 } },
    async getChainId() { return 'thorchain-1' },
    async sign(_sender: string, _messages: unknown[], _fee: unknown, _memo: string, explicit?: unknown) {
      signerData.push(explicit)
      return (explicit as { sequence?: number } | undefined)?.sequence === 7 ? signedFixture : resignedFixture
    },
    async broadcastTx(bytes: Uint8Array) {
      const hash = createHash('sha256').update(bytes).digest('hex').toUpperCase()
      broadcast.push(hash)
      if (hash === signedHash || refuseAgain) {
        throw new BroadcastTxError(32, 'sdk', 'account sequence mismatch, expected 8, got 7: incorrect account sequence')
      }
      return { transactionHash: hash, code: 0, height: 124 }
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig,
    async beforeBroadcast(bytes) { gated.push(createHash('sha256').update(bytes).digest('hex').toUpperCase()) },
  })
  const msg = { call_subwallet: { expiry_height: 123 } }
  assert.deepEqual(await executor.relay(msg), { transactionHash: resignedHash, gasUsed: 100, gasLimit: 130 })
  assert.deepEqual(signerData, [FIRST_SIGN, { accountNumber: 44, sequence: 8, chainId: 'thorchain-1' }])
  assert.deepEqual(gated, [signedHash, resignedHash], 'the re-signed bytes pass the gate before broadcast')
  assert.deepEqual(broadcast, [signedHash, resignedHash])

  refuseAgain = true
  signerData.length = 0
  broadcast.length = 0
  await assert.rejects(executor.relay(msg), (error: unknown) =>
    error instanceof V2RelayNotAcceptedError && error.reason === 'sequence')
  assert.equal(signerData.length, 2, 'only one re-sign per queue slot')
  assert.equal(broadcast.length, 2)
})

test('a re-signed transaction still needs the pre-broadcast gate', async context => {
  let gateCalls = 0, broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async getSequence() { return { accountNumber: 44, sequence: 7 } },
    async getChainId() { return 'thorchain-1' },
    async sign() { return signedFixture },
    async broadcastTx() {
      broadcasts++
      throw new BroadcastTxError(32, 'sdk', 'account sequence mismatch, expected 8, got 7: incorrect account sequence')
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig,
    async beforeBroadcast() { if (++gateCalls > 1) throw new Error('Zero-fee policy is not currently verified') },
  })
  await assert.rejects(executor.relay({ call_subwallet: { expiry_height: 123 } }), V2RelayNotAcceptedError)
  assert.equal(gateCalls, 2)
  assert.equal(broadcasts, 1, 'a gate refusal after re-signing never broadcasts')
})

test('lookup proves absence only with a height read first and never signs', async context => {
  const calls: string[] = []
  let receipt: unknown = null
  let lookupError: Error | undefined
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { calls.push('height'); return 500 },
    async getTx() { calls.push('tx'); if (lookupError) throw lookupError; return receipt },
    async sign() { assert.fail('Lookup must not sign') },
    async broadcastTx() { assert.fail('Lookup must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readRetryDelaysMs: [1, 1] })
  assert.deepEqual(await executor.lookup!('invalid'), { status: 'unavailable' })
  assert.deepEqual(calls, [])
  assert.deepEqual(await executor.lookup!(signedHash), { status: 'absent', height: 500 })
  assert.deepEqual(calls, ['height', 'tx'])
  receipt = { hash: signedHash, tx: signedBytes, height: 480, code: 0 }
  assert.deepEqual(await executor.lookup!(signedHash.toLowerCase()),
    { status: 'landed', receipt: { transactionHash: signedHash, height: 480, code: 0 } })
  receipt = { hash: signedHash, tx: new Uint8Array([1]), height: 480, code: 0 }
  assert.deepEqual(await executor.lookup!(signedHash), { status: 'unavailable' }, 'mismatching bytes are not a receipt')
  lookupError = new Error('Bad status on response: 503')
  assert.deepEqual(await executor.lookup!(signedHash), { status: 'unavailable' }, 'an error is never absence')
  assert.equal(await executor.height!(), 500)
})

test('queue load reports waiting requests and a smoothed slot time', async context => {
  let now = 0
  const releases: Array<() => void> = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async broadcastTx() {
      await new Promise<void>(resolve => releases.push(resolve))
      return successFixture()
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, clock: () => now })
  assert.deepEqual(executor.load!(), { queued: 0, slotMs: 7_000 }, 'a one-block prior before any measurement')
  const msg = { call_subwallet: { expiry_height: 123 } }
  const first = executor.relay(msg)
  const second = executor.relay(msg)
  await eventually(() => releases.length >= 1)
  assert.equal(executor.load!().queued, 2)
  now += 2_000
  releases.shift()!()
  await first
  await eventually(() => releases.length >= 1)
  assert.deepEqual(executor.load!(), { queued: 1, slotMs: 6_000 })
  now += 12_000
  releases.shift()!()
  await second
  assert.deepEqual(executor.load!(), { queued: 0, slotMs: 7_200 })
})

test('preflight checks expiry, the retained root and simulation without signing', async context => {
  const calls: string[] = []
  let known: unknown = { known: true }
  let simulation: number | Error = 100
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { calls.push('height'); return 118 },
    async queryContractSmart(contract: string, query: unknown) {
      calls.push('root')
      assert.equal(contract, fixtureConfig.proxyContract)
      assert.deepEqual(query, { is_known_root: { root: 'ab'.repeat(32) } })
      if (known instanceof Error) throw known
      return known
    },
    async simulate(_sender: string, messages: EncodeObject[]) {
      calls.push('simulate')
      assert(messages.every(message => message.value.funds.length === 0))
      if (simulation instanceof Error) throw simulation
      return simulation
    },
    async sign() { assert.fail('Preflight must not sign') },
    async broadcastTx() { assert.fail('Preflight must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, maxSimulatedGas: '1000' })
  const message = (expiry = 123) => ({ call_subwallet: { root: 'ab'.repeat(32), expiry_height: expiry } })
  await executor.preflight!([message()])
  assert.deepEqual(calls, ['height', 'root', 'simulate'])
  calls.length = 0
  await assert.rejects(executor.preflight!([message(122)]), /expires too soon/)
  assert.deepEqual(calls, ['height'], 'an expiring proof costs no simulation')
  calls.length = 0
  known = { known: false }
  await assert.rejects(executor.preflight!([message()]), (error: unknown) =>
    error instanceof V2RelayPreflightError && error.staleRoot)
  assert.deepEqual(calls, ['height', 'root'], 'a retired root costs no simulation')
  calls.length = 0
  for (const unavailable of [new Error('unknown variant `is_known_root`'), { unexpected: true }]) {
    known = unavailable
    await executor.preflight!([message()])
  }
  assert.deepEqual(calls, ['height', 'root', 'simulate', 'height', 'root', 'simulate'], 'the simulation decides without the query')
  known = { known: true }
  simulation = new Error('failed to execute message; message index: 0: invalid proof: execute wasm contract failed')
  await assert.rejects(executor.preflight!([message()]), V2RelayPreflightError)
  simulation = 1_001
  await assert.rejects(executor.preflight!([message()]), V2RelayGasPolicyError)
  calls.length = 0
  await executor.preflight!([{ register_control: { commitment: '1'.repeat(64), encrypted_note: 'AA==', proof: '1'.repeat(512) } }])
  assert.deepEqual(calls, [], 'registration keeps its sponsor flow inside the queue')
  await assert.rejects(executor.preflight!([]), V2RelayPreflightError)
})

test('a retired root is STALE_ROOT before screening can answer retry-later (G5)', async context => {
  const calls: string[] = []
  let known = false
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { calls.push('height'); return 118 },
    async queryContractSmart(_contract: string, query: unknown) {
      calls.push('root')
      assert.deepEqual(query, { is_known_root: { root: 'cd'.repeat(32) } })
      return { known }
    },
    async simulate() { calls.push('simulate'); return 100 },
    async sign() { assert.fail('Preflight must not sign') },
    async broadcastTx() { assert.fail('Preflight must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  // Screening cannot find a root that has left the window in its reading either, and says "retry in 10 s".
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, gasPrice: '0rune', maxSimulatedGas: '1000',
    screen: async () => { calls.push('screen'); throw new V2ScreeningUnavailableError(10) } })
  const shield = { shield_from_subwallet: { root: 'cd'.repeat(32), expiry_height: 123 } }
  await assert.rejects(executor.preflight!([shield]), (error: unknown) =>
    error instanceof V2RelayPreflightError && error.staleRoot)
  assert.deepEqual(calls, ['root'], 'the client is told to prove again, not to wait')
  calls.length = 0
  known = true
  await assert.rejects(executor.preflight!([shield]), V2ScreeningUnavailableError)
  assert.deepEqual(calls, ['root', 'screen'], 'a known root still waits for the reading')
})

test('a light node\'s answer is a typed rejection: preflight lets it through as it is, never wrapped as a rejected relay (REDACTED_NODE_INDEX=none)', async context => {
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async queryContractSmart() { return { known: true } },
    async simulate() { return 100 },
    async sign() { assert.fail('Preflight must not sign') },
    async broadcastTx() { assert.fail('Preflight must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, gasPrice: '0rune', maxSimulatedGas: '1000',
    screen: async () => { throw new V2NodeLightError() } })
  const shield = { shield_from_subwallet: { root: 'cd'.repeat(32), expiry_height: 123 } }
  await assert.rejects(executor.preflight!([shield]), (error: unknown) => error instanceof V2NodeLightError && !(error instanceof V2RelayPreflightError))
})

test('reads retry transient failures on read-only failovers; signing and broadcasting stay on the primary', async context => {
  const connected: string[] = []
  const events: string[] = []
  let primaryFailures = 1
  const primary = { ...signingChain(),
    async getChainId() { return 'thorchain-1' },
    async getHeight() {
      events.push('primary.height')
      if (primaryFailures-- > 0) throw new Error('Bad status on response: 503')
      return 118
    },
    async simulate() { events.push('primary.simulate'); return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { events.push('primary.sign'); return signedFixture },
    async broadcastTx() { events.push('primary.broadcast'); return successFixture() },
  }
  const failover = { ...signingChain(),
    async getChainId() { return 'thorchain-1' },
    async getHeight() { events.push('failover.height'); return 118 },
    async simulate() { assert.fail('The primary answered the simulation') },
    async sign() { assert.fail('Failover endpoints never sign') },
    async broadcastTx() { assert.fail('Failover endpoints never broadcast') },
    // An independent failover (https, another host) confirms the primary's inclusion.
    async getTx() { events.push('failover.confirm'); return { hash: signedHash, tx: signedBytes, height: 123, code: 0 } },
  }
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (rpc: string) => {
    connected.push(rpc)
    return (rpc === fixtureConfig.rpc ? primary : failover) as unknown as SigningCosmWasmClient
  })
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig, readRpcs: ['https://read.example'], readRetryDelaysMs: [1, 1],
  })
  assert.deepEqual(connected, [fixtureConfig.rpc], 'failover endpoints connect on first use')
  assert.equal((await executor.relay({ call_subwallet: { expiry_height: 123 } })).transactionHash, signedHash)
  assert.deepEqual(connected, [fixtureConfig.rpc, 'https://read.example'])
  assert.deepEqual(events, ['primary.height', 'failover.height', 'primary.simulate', 'primary.sign', 'primary.broadcast', 'failover.confirm'])
})

test('a hung read attempt times out and is retried, while a contract rejection is final', async context => {
  let heights = 0, simulations = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    getHeight() { return ++heights === 1 ? new Promise(() => undefined) : Promise.resolve(118) },
    async simulate() {
      simulations++
      throw new Error('Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 0: invalid proof: execute wasm contract failed')
    },
    async sign() { assert.fail('Must not sign') },
    async broadcastTx() { assert.fail('Must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readTimeoutMs: 20, readRetryDelaysMs: [1, 1] })
  await assert.rejects(executor.relay({ call_subwallet: { expiry_height: 123 } }), V2RelayPreflightError)
  assert.equal(heights, 2, 'the hung attempt was abandoned after its own timeout')
  assert.equal(simulations, 1, 'a deterministic rejection is not retried')
})

test('inclusion polling survives transient lookup errors instead of reporting an unknown outcome', async context => {
  let lookups = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async getTx() {
      lookups++
      if (lookups <= 2) throw new Error('Bad status on response: 429')
      return lookups === 3 ? null : { hash: signedHash, tx: signedBytes, height: 124, code: 0 }
    },
    // Mirrors CosmWasmClient.broadcastTx: it polls this.getTx until found.
    async broadcastTx(this: { getTx(hash: string): Promise<{ height: number; code: number } | null> }) {
      for (;;) {
        const found = await this.getTx(signedHash)
        if (found) return { transactionHash: signedHash, height: found.height, code: found.code }
      }
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readRetryDelaysMs: [1, 1] })
  assert.equal((await executor.relay({ call_subwallet: { expiry_height: 123 } })).transactionHash, signedHash)
  assert.equal(lookups, 4, 'two failed lookups were tolerated, then polling continued')
})

test('identical bytes are sent again only when no response came back', async context => {
  const noResponse = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
  const sent: string[] = []
  let failures: unknown[] = []
  let receipt: unknown = null
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async getTx() { return receipt },
    async broadcastTx(bytes: Uint8Array) {
      sent.push(createHash('sha256').update(bytes).digest('hex').toUpperCase())
      const failure = failures.shift()
      if (failure) throw failure
      return successFixture()
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, resendDelaysMs: [1, 1] })
  const msg = { call_subwallet: { expiry_height: 123 } }

  failures = [noResponse()]
  assert.equal((await executor.relay(msg)).transactionHash, signedHash)
  assert.deepEqual(sent, [signedHash, signedHash], 'the same signed bytes, never a new signature')

  sent.length = 0
  failures = [noResponse(), new Error('{"code":-32603,"message":"Internal error","data":"tx already exists in cache"}')]
  receipt = { hash: signedHash, tx: signedBytes, height: 125, code: 0 }
  assert.equal((await executor.relay(msg)).transactionHash, signedHash, 'the first send reached a mempool after all')
  assert.equal(sent.length, 2)

  sent.length = 0
  failures = [noResponse(), noResponse(), noResponse()]
  await assert.rejects(executor.relay(msg), (error: unknown) =>
    error instanceof V2RelayOutcomeUnknownError && error.transactionHash === signedHash)
  assert.equal(sent.length, 3, 'two identical re-sends at most')
})

test('transport timeouts apply only to the expected cosmjs HTTP client shape', () => {
  const transport = { timeout: undefined as number | undefined, execute() { return undefined } }
  assert.equal(applyTransportTimeout({ cometClient: { client: transport } }, 17_000), true)
  assert.equal(transport.timeout, 17_000)
  assert.equal(applyTransportTimeout({ cometClient: { client: transport } }, 5), false, 'an existing timeout is kept')
  assert.equal(transport.timeout, 17_000)
  for (const other of [undefined, {}, { cometClient: {} }, { cometClient: { client: { execute() { return undefined } } } }]) {
    assert.equal(applyTransportTimeout(other, 1_000), false)
  }
})

test('read failover endpoints are strict https URLs without credentials', () => {
  assert.deepEqual(parseReadFailoverRpcs(undefined), [])
  assert.deepEqual(parseReadFailoverRpcs(' https://a.example/rpc , http://127.0.0.1:26657 ', true),
    ['https://a.example/rpc', 'http://127.0.0.1:26657'])
  // Plain http to this host only with REDACTED_RELAYER_READ_FAILOVER_RPCS_ALLOW_LOOPBACK_HTTP=true (audit).
  assert.throws(() => parseReadFailoverRpcs('http://127.0.0.1:26657'), /READ_FAILOVER_RPCS_ALLOW_LOOPBACK_HTTP=true/)
  for (const invalid of ['http://a.example', 'https://user:pass@a.example', 'https://a.example/?key=1', 'ftp://a', 'not a url',
    Array.from({ length: 9 }, (_, index) => `https://${index}.example`).join(',')]) {
    assert.throws(() => parseReadFailoverRpcs(invalid), /REDACTED_RELAYER_READ_FAILOVER_RPCS/)
  }
  assert(isTransientReadError(new Error('Bad status on response: 429')))
  assert(isTransientReadError(new Error('{"code":-32603,"message":"Internal error","data":"timed out"}')))
  assert(!isTransientReadError(new Error('Query failed with (6): failed to execute message; invalid proof')))
})

// Review regressions: a refusal after an unanswered send never proves that
// nothing is pending. A lost response is modelled as a gateway 504 after the
// node already admitted the bytes.
const lostResponse = () => new Error('Bad status on response: 504')
const resignedFixture = TxRaw.fromPartial({ bodyBytes: new Uint8Array([9, 9]), authInfoBytes: new Uint8Array([4]), signatures: [new Uint8Array([5])] })
const resignedHash = createHash('sha256').update(TxRaw.encode(resignedFixture).finish()).digest('hex').toUpperCase()
const resendClient = (sent: string[], signs: unknown[], answer: (hash: string, sends: number) => unknown) => async () => ({ ...signingChain(),
  async getHeight() { return 118 }, async simulate() { return 100 },
  async getBalance() { return { denom: 'rune', amount: '0' } },
  async getSequence() { return { accountNumber: 44, sequence: 7 } },
  async getChainId() { return 'thorchain-1' },
  async sign(_sender: string, _messages: unknown[], _fee: unknown, _memo: string, explicit?: unknown) {
    signs.push(explicit)
    return (explicit as { sequence?: number } | undefined)?.sequence === 7 ? signedFixture : resignedFixture
  },
  async broadcastTx(bytes: Uint8Array) {
    const hash = createHash('sha256').update(bytes).digest('hex').toUpperCase()
    sent.push(hash)
    const result = answer(hash, sent.length)
    if (result instanceof Error) throw result
    return result
  },
} as unknown as SigningCosmWasmClient)

test('review A: "mempool is full" on a re-send after a lost response stays unknown with the first hash', async context => {
  const sent: string[] = [], signs: unknown[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', resendClient(sent, signs, (_hash, sends) => sends === 1
    ? lostResponse()
    : new Error('{"code":-32603,"message":"Internal error","data":"mempool is full: number of txs 5000 (max: 5000)"}')))
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, resendDelaysMs: [1, 1] })
  await assert.rejects(executor.relay({ call_subwallet: { expiry_height: 123 } }), (error: unknown) =>
    error instanceof V2RelayOutcomeUnknownError && error.transactionHash === signedHash)
  assert.deepEqual(sent, [signedHash, signedHash], 'only identical bytes left the process')
  assert.equal(signs.length, 1)
})

test('review B and C: a sequence refusal of a re-send never re-signs, whatever the expected sequence', async context => {
  for (const expected of [8, 6]) {
    const sent: string[] = [], signs: unknown[] = []
    context.mock.method(SigningCosmWasmClient, 'connectWithSigner', resendClient(sent, signs, (hash, sends) => {
      if (sends === 1) return lostResponse()
      if (hash === signedHash) return new BroadcastTxError(32, 'sdk', `account sequence mismatch, expected ${expected}, got 7: incorrect account sequence`)
      return { transactionHash: hash, code: 5, height: 124 }
    }))
    const executor = await createCosmjsV2Relayer({ ...fixtureConfig, resendDelaysMs: [1, 1] })
    await assert.rejects(executor.relay({ call_subwallet: { expiry_height: 123 } }), (error: unknown) =>
      error instanceof V2RelayOutcomeUnknownError && error.transactionHash === signedHash)
    assert.deepEqual(sent, [signedHash, signedHash], `no second transaction for the same notes (expected ${expected})`)
    assert.deepEqual(signs, [FIRST_SIGN], 'never re-signed')
  }
})

test('a first-send sequence refusal re-signs only when the node expects a later sequence', async context => {
  for (const [expected, resigns] of [[8, true], [7, false], [6, false]] as const) {
    const sent: string[] = [], signs: unknown[] = []
    context.mock.method(SigningCosmWasmClient, 'connectWithSigner', resendClient(sent, signs, hash => hash === signedHash
      ? new BroadcastTxError(32, 'sdk', `account sequence mismatch, expected ${expected}, got 7: incorrect account sequence`)
      : { transactionHash: hash, code: 0, height: 124 }))
    const executor = await createCosmjsV2Relayer(fixtureConfig)
    const relayed = executor.relay({ call_subwallet: { expiry_height: 123 } })
    if (resigns) {
      assert.equal((await relayed).transactionHash, resignedHash)
      assert.deepEqual(signs, [FIRST_SIGN, { accountNumber: 44, sequence: expected, chainId: 'thorchain-1' }])
    } else {
      // A lagging node: nothing was submitted and the client retries later.
      await assert.rejects(relayed, (error: unknown) => error instanceof V2RelayNotAcceptedError && error.reason === 'sequence')
      assert.deepEqual(signs, [FIRST_SIGN])
      assert.deepEqual(sent, [signedHash])
    }
  }
})

test('review E: transaction lookups are the primary\'s; a failover only confirms; a primary failure is unavailable, not absent', async context => {
  const calls: string[] = []
  let primaryFails = true
  let gatewayHas = false
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (rpc: string) => (rpc === fixtureConfig.rpc ? { ...signingChain(),
    async getChainId() { return 'thorchain-1' },
    async getHeight() { calls.push('primary.height'); if (primaryFails) throw new Error('Bad status on response: 503'); return 500 },
    async getTx() { calls.push('primary.tx'); if (primaryFails) throw new Error('Bad status on response: 503'); return { hash: signedHash, tx: signedBytes, height: 120, code: 0 } },
  } : { ...signingChain(),
    async getChainId() { return 'thorchain-1' },
    async getHeight() { calls.push('gateway.height'); return 500 },
    async getTx() { calls.push('gateway.tx'); return gatewayHas ? { hash: signedHash, tx: signedBytes, height: 120, code: 0 } : null },
  }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig, readRpcs: ['https://gateway.example/thorchain_rpc'], readRetryDelaysMs: [1, 1],
  })
  assert.deepEqual(await executor.lookup!(signedHash), { status: 'unavailable' })
  assert.equal(await executor.reconcile!(signedHash), undefined)
  assert(calls.every(call => call.startsWith('primary.')), `only the primary: ${calls.join(', ')}`)
  primaryFails = false
  // The primary shows it landed; the independent failover does not (yet): not settled.
  assert.deepEqual(await executor.lookup!(signedHash), { status: 'unavailable' })
  assert.equal(await executor.reconcile!(signedHash), undefined)
  gatewayHas = true
  assert.deepEqual(await executor.lookup!(signedHash),
    { status: 'landed', receipt: { transactionHash: signedHash, height: 120, code: 0 } })
  assert.deepEqual(await executor.reconcile!(signedHash), { transactionHash: signedHash, height: 120, code: 0 })
  assert(!calls.includes('gateway.height'), 'a failover never answers the lookup itself')
})

test('a read failover serving another chain is never used and is logged once without its address', async context => {
  const warnings: unknown[][] = []
  context.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  const used: string[] = []
  let primaryFailures = 4
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (rpc: string) => ({ ...signingChain(),
    async getChainId() { return rpc === 'https://other-chain.example' ? 'thorchain-stagenet-2' : 'thorchain-1' },
    async getHeight() {
      used.push(rpc)
      if (rpc === fixtureConfig.rpc && primaryFailures-- > 0) throw new Error('Bad status on response: 503')
      return 118
    },
  }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig, chainId: 'thorchain-1', readRpcs: ['https://other-chain.example', 'https://same-chain.example'],
    readRetryDelaysMs: [1, 1],
  })
  assert.equal(await executor.height!(), 118)
  assert.equal(await executor.height!(), 118)
  assert(!used.includes('https://other-chain.example'), 'the other chain answered nothing')
  assert(used.includes('https://same-chain.example'))
  assert.equal(warnings.length, 1)
  assert(!JSON.stringify(warnings).includes('example'), 'no endpoint address in the log')
})

// Mock of the pinned ABCI smart query path used for nullifier state.
const pinnedQueryClient = (state: { height: number; spent: string[]; answerHeight?: number; pageLimit?: number }, pinnedHeights: number[]) => ({
  async queryAbci(path: string, request: Uint8Array, height?: number) {
    assert.equal(path, '/cosmwasm.wasm.v1.Query/SmartContractState')
    pinnedHeights.push(height!)
    const query = JSON.parse(fromUtf8(QuerySmartContractStateRequest.decode(request).queryData))
    let answer: unknown
    if (query.tree) {
      answer = { next_index: 10, next_nullifier_index: state.spent.length, root: 'ab'.repeat(32), root_sequence: 10, depth: 32 }
    } else if (query.nullifiers) {
      const from = query.nullifiers.start_after === undefined ? 0 : query.nullifiers.start_after + 1
      answer = { nullifiers: state.spent.slice(from, from + Math.min(query.nullifiers.limit, state.pageLimit ?? 500))
        .map((nullifier, offset) => ({ index: from + offset, nullifier })) }
    } else {
      throw new Error('unexpected query')
    }
    return {
      value: QuerySmartContractStateResponse.encode({ data: toUtf8(JSON.stringify(answer)) }).finish(),
      height: state.answerHeight ?? height!,
    }
  },
})

test('nullifier state is read from the primary at one pinned height past the expiry margin', async context => {
  const nullifier = (value: number) => value.toString(16).padStart(64, '0')
  const state = { height: 200, spent: [1, 2, 3, 4, 5, 6, 7].map(nullifier), pageLimit: 3 } as
    { height: number; spent: string[]; answerHeight?: number; pageLimit?: number }
  const pinned: number[] = []
  const failoverCalls: string[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (rpc: string) => (rpc === fixtureConfig.rpc ? { ...signingChain(),
    async getChainId() { return 'thorchain-1' },
    async getHeight() { return state.height },
    forceGetQueryClient: () => pinnedQueryClient(state, pinned),
  } : { ...signingChain(),
    async getChainId() { return 'thorchain-1' },
    async getHeight() { failoverCalls.push('height'); return 999 },
    forceGetQueryClient: () => { failoverCalls.push('query'); return pinnedQueryClient(state, []) },
  }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig, readRpcs: ['https://read.example'], readRetryDelaysMs: [1, 1],
  })
  assert.equal(await executor.nullifiersUnspent!([nullifier(9)], 200), 'too_early', 'the primary must be past the margin')
  assert.equal(await executor.nullifiersUnspent!([nullifier(9)], 150), 'unspent', 'full scan across pages')
  assert(pinned.every(height => height === 200), 'every query pinned to the same primary height')
  pinned.length = 0
  assert.equal(await executor.nullifiersUnspent!([nullifier(9), nullifier(6)], 150, 4), 'spent', 'found after the lower bound')
  assert.equal(await executor.nullifiersUnspent!([nullifier(2)], 150, 4), 'unspent', 'the scan starts at the lower bound')
  assert.equal(await executor.nullifiersUnspent!([nullifier(2)], 150, 8), 'unavailable', 'a bound past the end is inconsistent')
  state.answerHeight = 199
  assert.equal(await executor.nullifiersUnspent!([nullifier(9)], 150), 'unavailable', 'an answer from another height is refused')
  delete state.answerHeight
  assert.equal(await executor.nullifiersUnspent!(['not-a-field'], 150), 'unavailable')
  // The independent failover is asked only to confirm the primary's "unspent", at its own pinned height.
  assert.deepEqual([...new Set(failoverCalls)].sort(), ['height', 'query'])
})

test('an unknown outcome carries the pre-broadcast nullifier index; a malformed tree reading is harmless', async context => {
  let tree: unknown = { next_index: 3, next_nullifier_index: 41, root: 'ab'.repeat(32), root_sequence: 3, depth: 32 }
  let outcome: unknown = new TimeoutError('not yet found', signedHash)
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async queryContractSmart(_contract: string, query: Record<string, unknown>) {
      assert.deepEqual(query, { tree: {} })
      return tree
    },
    async sign() { return signedFixture },
    async broadcastTx() { if (outcome instanceof Error) throw outcome; return outcome },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer(fixtureConfig)
  const msg = { call_subwallet: { expiry_height: 123 } }
  await assert.rejects(executor.relay(msg), (error: unknown) =>
    error instanceof V2RelayOutcomeUnknownError && error.nullifierScanFrom === 41)
  tree = { depth: 'broken' }
  await assert.rejects(executor.relay(msg), (error: unknown) =>
    error instanceof V2RelayOutcomeUnknownError && error.nullifierScanFrom === undefined)
  outcome = successFixture()
  assert.equal((await executor.relay(msg)).transactionHash, signedHash, 'an unread malformed hint never surfaces')
})

test('audit: a primary that reports another network refuses the start; the signing chain id is never the RPC\'s', async context => {
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain('thorchain-stagenet-2') }) as unknown as SigningCosmWasmClient)
  await assert.rejects(createCosmjsV2Relayer(fixtureConfig), (error: unknown) =>
    error instanceof Error && error.message === CHAIN_MISMATCH_REFUSAL)
  await assert.rejects(createCosmjsV2Relayer({ ...fixtureConfig, chainId: undefined }), /Incomplete relayer configuration/)
})

test('audit: every signature names REDACTED_CHAIN_ID; a poisoned status before a signature signs nothing, and nothing lasts', async context => {
  let network = TEST_CHAIN_ID
  const signed: unknown[] = []
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({
    ...signingChain(),
    getCometClient: () => ({ status: async () => ({ nodeInfo: { network } }) }),
    // cosmjs caches its first answer here: it must never decide what is signed.
    async getChainId() { return 'evil-1' },
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, _messages: unknown[], _fee: unknown, _memo: string, explicit?: unknown) {
      signed.push(explicit)
      return signedFixture
    },
    async broadcastTx() { broadcasts++; return successFixture() },
  }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, nodeHeartbeat: true })
  const msg = { call_subwallet: { expiry_height: 123 } }
  assert.equal((await executor.relay(msg)).transactionHash, signedHash)
  assert.deepEqual(signed, [FIRST_SIGN], 'explicit signer data with REDACTED_CHAIN_ID, not the cached status answer')
  // A peer answers status with another network: neither a relay nor a heartbeat is signed or sent.
  network = 'evil-1'
  signed.length = 0
  await assert.rejects(executor.relay(msg), V2RelayChainMismatchError)
  await assert.rejects(executor.heartbeat!(), V2RelayChainMismatchError)
  assert.deepEqual(signed, [])
  assert.equal(broadcasts, 1)
  // The peer is gone: the next signature is fine again (no lasting effect, no restart needed).
  network = TEST_CHAIN_ID
  assert.equal((await executor.heartbeat!()).transactionHash, signedHash)
  assert.deepEqual(signed, [FIRST_SIGN])
  assert.equal(broadcasts, 2)
})

test('audit: the re-sign reuses the first signature\'s account number from the primary, never a failover\'s', async context => {
  const signerData: unknown[] = []
  const accountReads: string[] = []
  const primary = {
    ...signingChain(),
    async getSequence() { accountReads.push('primary'); return { accountNumber: 44, sequence: 7 } },
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, _messages: unknown[], _fee: unknown, _memo: string, explicit?: unknown) {
      signerData.push(explicit)
      return (explicit as { sequence?: number }).sequence === 7 ? signedFixture : resignedFixture
    },
    async broadcastTx(bytes: Uint8Array) {
      const hash = createHash('sha256').update(bytes).digest('hex').toUpperCase()
      if (hash === signedHash) throw new BroadcastTxError(32, 'sdk', 'account sequence mismatch, expected 8, got 7: incorrect account sequence')
      return { transactionHash: hash, code: 0, height: 124 }
    },
  }
  const failover = { ...signingChain(), async getSequence() { accountReads.push('failover'); return { accountNumber: 99, sequence: 8 } },
    async getTx() { return { hash: resignedHash, tx: TxRaw.encode(resignedFixture).finish(), height: 124, code: 0 } } }
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (rpc: string) =>
    (rpc === fixtureConfig.rpc ? primary : failover) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readRpcs: ['https://read.example'], readRetryDelaysMs: [1, 1] })
  assert.equal((await executor.relay({ call_subwallet: { expiry_height: 123 } })).transactionHash, resignedHash)
  assert.deepEqual(signerData, [FIRST_SIGN, { accountNumber: 44, sequence: 8, chainId: TEST_CHAIN_ID }])
  assert.deepEqual(accountReads, ['primary'], 'one account read, on the primary')
})

test('audit: a relay lands (or fails) only when an independent failover shows the same inclusion; until then it is unknown', async context => {
  let primaryResult: unknown = successFixture()
  let failoverReceipt: unknown = null
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (rpc: string) => (rpc === fixtureConfig.rpc ? {
    ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async broadcastTx() { return primaryResult },
  } : {
    ...signingChain(),
    async getTx() { return failoverReceipt },
  }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({
    ...fixtureConfig, readRpcs: ['https://independent.example'], confirmWaitMs: 30, confirmPollMs: 5,
  })
  assert.equal(executor.outcomeConfirmation, 'independent_failover')
  const msg = { call_subwallet: { expiry_height: 123 } }
  const unknown = (error: unknown) => error instanceof V2RelayOutcomeUnknownError && error.transactionHash === signedHash
  // The primary says it landed; the failover does not show it (yet), or shows another inclusion.
  await assert.rejects(executor.relay(msg), unknown)
  failoverReceipt = { hash: signedHash, tx: signedBytes, height: 124, code: 0 }
  await assert.rejects(executor.relay(msg), unknown, 'another height is a contradiction')
  failoverReceipt = { hash: signedHash, tx: new Uint8Array([1]), height: 123, code: 0 }
  await assert.rejects(executor.relay(msg), unknown, 'bytes that do not hash to the hash confirm nothing')
  failoverReceipt = { hash: signedHash, tx: signedBytes, height: 123, code: 0 }
  assert.equal((await executor.relay(msg)).transactionHash, signedHash)
  // A failure on-chain is settled the same way: only when the failover shows the same failure.
  primaryResult = { ...successFixture(), code: 5 }
  await assert.rejects(executor.relay(msg), unknown, 'the failover shows it succeeded')
  failoverReceipt = { hash: signedHash, tx: signedBytes, height: 123, code: 5 }
  await assert.rejects(executor.relay(msg), (error: unknown) => error instanceof V2RelayTransactionFailedError && error.chainCode === 5)
})

test('audit: without an independent failover (https, another host) REDACTED_RPC alone decides, and the executor says so', async context => {
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain() }) as unknown as SigningCosmWasmClient)
  context.mock.method(console, 'warn', () => undefined)
  for (const readRpcs of [[], ['http://127.0.0.1:26657'], ['https://rpc.example/other-path']]) {
    const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readRpcs })
    assert.equal(executor.outcomeConfirmation, 'primary_only', JSON.stringify(readRpcs))
  }
  const confirmed = await createCosmjsV2Relayer({ ...fixtureConfig, readRpcs: ['https://other.example'] })
  assert.equal(confirmed.outcomeConfirmation, 'independent_failover')
})

test('audit: the polled inclusion result counts only when its bytes hash to the hash polled for', async context => {
  let polls = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({
    ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign() { return signedFixture },
    async getTx() {
      polls++
      // A peer that answers "found" with other bytes first, then the real transaction.
      return polls <= 2 ? { hash: signedHash, tx: new Uint8Array([7]), height: 124, code: 0 } : { hash: signedHash, tx: signedBytes, height: 125, code: 0 }
    },
    // Mirrors CosmWasmClient.broadcastTx: it polls this.getTx until found.
    async broadcastTx(this: { getTx(hash: string): Promise<{ height: number; code: number } | null> }) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const found = await this.getTx(signedHash)
        if (found) return { transactionHash: signedHash, height: found.height, code: found.code }
      }
      throw new TimeoutError('not found', signedHash)
    },
  }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readRetryDelaysMs: [1, 1] })
  assert.equal((await executor.relay({ call_subwallet: { expiry_height: 123 } })).transactionHash, signedHash)
  assert.equal(polls, 3, 'the unverified results were "not yet found"')
})

test('audit: expired only when an independent failover reads every nullifier unspent too; a gap is never unspent', async context => {
  const nullifier = (value: number) => value.toString(16).padStart(64, '0')
  const primaryState = { height: 200, spent: [1, 2, 3].map(nullifier) } as { height: number; spent: string[]; answerHeight?: number; pageLimit?: number }
  let failoverState = { height: 210, spent: [1, 2, 3].map(nullifier) } as typeof primaryState
  let failoverDown = false
  let gap = false
  const withGap = (client: ReturnType<typeof pinnedQueryClient>) => ({
    async queryAbci(path: string, request: Uint8Array, height?: number) {
      const answer = await client.queryAbci(path, request, height)
      if (!gap) return answer
      const data = JSON.parse(fromUtf8(QuerySmartContractStateResponse.decode(answer.value).data))
      if (data.nullifiers) data.nullifiers = data.nullifiers.filter((record: { index: number }) => record.index !== 1)
      return { ...answer, value: QuerySmartContractStateResponse.encode({ data: toUtf8(JSON.stringify(data)) }).finish() }
    },
  })
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async (rpc: string) => (rpc === fixtureConfig.rpc ? {
    ...signingChain(),
    async getHeight() { return primaryState.height },
    forceGetQueryClient: () => withGap(pinnedQueryClient(primaryState, [])),
  } : {
    ...signingChain(),
    async getHeight() { if (failoverDown) throw new Error('Bad status on response: 503'); return failoverState.height },
    forceGetQueryClient: () => pinnedQueryClient(failoverState, []),
  }) as unknown as SigningCosmWasmClient)
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, readRpcs: ['https://independent.example'], readRetryDelaysMs: [1, 1] })
  assert.equal(await executor.nullifiersUnspent!([nullifier(9)], 150), 'unspent', 'both read it unspent')
  // The failover shows the note spent: the primary is contradicted, never settled as expired.
  failoverState = { height: 210, spent: [1, 2, 3, 9].map(nullifier) }
  assert.equal(await executor.nullifiersUnspent!([nullifier(9)], 150), 'unavailable')
  failoverState = { height: 210, spent: [1, 2, 3].map(nullifier) }
  failoverDown = true
  assert.equal(await executor.nullifiersUnspent!([nullifier(9)], 150), 'unavailable', 'no confirmation, no settlement')
  failoverDown = false
  // A primary page that skips an index could hide the spend: never "unspent".
  gap = true
  assert.equal(await executor.nullifiersUnspent!([nullifier(9)], 150), 'unavailable')
})

test('audit vn37: off mode against a K proxy: no relay is read, simulated or signed once the gate closes; open, unchanged', async context => {
  const events: string[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { events.push('height'); return 118 },
    async simulate() { events.push('simulate'); return 100_000 },
    async getBalance() { events.push('balance'); return { denom: 'rune', amount: '910000' } },
    async queryContractSmart() { events.push('query'); return { known: true } },
    async sign() { events.push('sign'); return signedFixture },
    async broadcastTx() { events.push('broadcast'); return successFixture() },
  } as unknown as SigningCosmWasmClient))
  let open = true
  const executor = await createCosmjsV2Relayer({ ...fixtureConfig, relayOpen: () => open })
  const message = { shield_from_subwallet: { expiry_height: 123 } }
  assert.deepEqual(await executor.relay(message), { transactionHash: signedHash, gasUsed: 100_000, gasLimit: 130_000 })
  assert(events.includes('sign') && events.includes('broadcast'))
  open = false
  events.length = 0
  await assert.rejects(executor.preflight!([message]), V2NodeModeRequiredError)
  await assert.rejects(executor.relay(message), V2NodeModeRequiredError)
  assert.deepEqual(events.filter(event => ['simulate', 'sign', 'broadcast'].includes(event)), [])
})
