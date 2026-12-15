import assert = require('node:assert/strict')
import test = require('node:test')
import http = require('node:http')
import { once } from 'node:events'
import express = require('express')
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { EncodeObject } from '@cosmjs/proto-signing'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { createHash } from 'node:crypto'

import fixtures = require('./fixtures/one-rule-fee-policy-dev.json')
import { validateV2RelayBundle, validateV2RelayMessage, V2RelayPolicy } from './relayPolicy'
import { createCosmjsV2Relayer, V2RelayExecutor, V2RelayPreflightError } from './relayer'
import { createV2RelayRouter } from './relayApi'
import { mountNodeRoutes } from './routes'
import { V2FeePolicyMismatchError, V2FeePolicyReader, V2ProtocolFeePolicy } from './feePolicy'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'

// The one fee rule end to end (this file tested the per-product registry's strict mode before
// the audit-fix build removed it). Byte-for-byte copy of the contract's genuine development
// fixtures (contract-k-audit-fixes contracts/proxy-v2/tests/fixtures/fee-policy-dev.json: version
// 1 at 1,000 bps with the exact debit lists and, for one call, a discount table). These tests
// prove wire compatibility and preservation; Rust verifies the proofs. Signing, chain execution
// and every RPC call in this file are mocked.
const feePolicy: V2ProtocolFeePolicy = {
  policy_version: 1, protocol_fee_bps: 1000, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: fixtures[0].fee_collector,
}
/** The policy each genuine fixture was proven under (the withdrawal fee and the discount table differ). */
const policyFor = (name: string): V2ProtocolFeePolicy => name === 'withdraw' ? { ...feePolicy, withdraw_fee_bps: 1000 }
  : name === 'call_subwallet_discounted' ? { ...feePolicy, fee_discounts: [{ target: { denom: 'usdc' }, bps: 100 }] } : feePolicy
const relayPolicy: V2RelayPolicy = {
  addressPrefix: 'cosmwasm', minFees: new Map([['rune', 1n]]),
  callRelayerFeeCaps: new Map([['rune', 100n]]),
  sponsoredActions: new Set(['withdraw', 'transfer_to_subwallet', 'call_subwallet']),
  // The attested deployment has a fee policy.
  feeAuthorization: true,
  maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
}
const config = {
  rpc: 'https://rpc.example', proxyContract: fixtures[0].fee_collector,
  prefix: 'cosmwasm', gasPrice: '0rune', chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1',
}
const fixture = (name: string): Record<string, any> => structuredClone(fixtures.find(item => item.name === name)!.message)
const attachesNothing = (name: string) => name === 'call_subwallet_claim'
const callQuote = (name = 'call_subwallet') => ({
  policy_version: 1, protocol_fee_bps: 1000,
  taxable_amounts: attachesNothing(name) ? [] : [{ denom: 'usdc', amount: '10000' }],
  protocol_fees: attachesNothing(name) ? [] : [{ denom: 'usdc', amount: name === 'call_subwallet_discounted' ? '100' : '1000' }],
  relayer_fee_allowed: !attachesNothing(name),
})
/** A mock of the contract's independent quote for each exact, genuine call vector (never derived from the proof). */
const quoteFor = (subwallet: string, calls: unknown[], wanted?: string) => {
  const matched = fixtures.filter(item => {
    const body = (item.message as Record<string, any>).call_subwallet
    return body && subwallet === body.subwallet && JSON.stringify(calls) === JSON.stringify(body.calls)
  })
  assert.ok(matched.length, 'Only reviewed fixture calls have a mock authoritative quote')
  return callQuote(matched.find(item => item.name === wanted)?.name ?? matched[0].name)
}

test('genuine one-rule proofs pass the relay wire schema without mutation', () => {
  for (const item of fixtures) {
    const before = JSON.stringify(item.message)
    assert.equal(validateV2RelayMessage(item.message, relayPolicy).message, item.message)
    assert.equal(JSON.stringify(item.message), before)
  }
  const transfer = fixture('transfer_to_subwallet')
  assert.throws(() => validateV2RelayMessage(transfer, {
    ...relayPolicy, minFees: new Map([['rune', 0n]]), sponsoredActions: new Set(),
  }), /fee does not meet policy/)
  for (const protocol_fees of [null, [{ denom: 'rune', amount: '0' }],
    [{ denom: 'usdc', amount: '2' }, { denom: 'rune', amount: '1' }]]) {
    transfer.transfer_to_subwallet.fee_authorization.protocol_fees = protocol_fees
    assert.throws(() => validateV2RelayMessage(transfer, relayPolicy), /Invalid/)
  }
  const discounted = fixture('call_subwallet_discounted')
  for (const fee_discounts of [null, [{ target: { denom: 'usdc' }, bps: 1_001 }], [{ target: { denom: 'usdc' } }],
    [{ target: { denom: 'usdc' }, bps: 1 }, { target: { denom: 'usdc' }, bps: 2 }]]) {
    discounted.call_subwallet.fee_authorization.fee_discounts = fee_discounts
    assert.throws(() => validateV2RelayMessage(discounted, relayPolicy), /Invalid/)
  }
})

test('queued preflight preserves genuine payloads and refuses stale epochs, other debits, tables or relayer fees before simulation', async context => {
  let quoteOverride: unknown
  let current = feePolicy
  const events: string[] = [], received: unknown[] = []
  const signed = TxRaw.fromPartial({ bodyBytes: new Uint8Array([1]), signatures: [new Uint8Array([2])] })
  const hash = createHash('sha256').update(TxRaw.encode(signed).finish()).digest('hex').toUpperCase()
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 26700 },
    async simulate(_sender: string, messages: EncodeObject[]) {
      events.push('simulate')
      received.push(JSON.parse(Buffer.from(messages[0].value.msg).toString('utf8')))
      return 100
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, messages: EncodeObject[]) {
      events.push('sign')
      received.push(JSON.parse(Buffer.from(messages[0].value.msg).toString('utf8')))
      return signed
    },
    async broadcastTx() { events.push('broadcast'); return { transactionHash: hash, code: 0, height: 26701 } },
  } as unknown as SigningCosmWasmClient))
  let quoteName: string | undefined
  const executor = await createCosmjsV2Relayer({
    ...config, readProtocolFeePolicy: async () => current,
    readCallFeeQuote: async (subwallet, calls) => {
      if (quoteOverride instanceof Error) throw quoteOverride
      return quoteOverride ?? quoteFor(subwallet, calls, quoteName)
    },
  })
  for (const name of ['withdraw_zero_fee', 'transfer_to_subwallet', 'call_subwallet']) {
    const action = Object.keys(fixture(name))[0]
    const message = fixture(name)
    message[action].fee_authorization.policy_version = 0
    await assert.rejects(executor.relay(message), V2FeePolicyMismatchError)
    const discountedEpoch = fixture(name)
    discountedEpoch[action].fee_authorization.fee_discounts = [{ target: { denom: 'rune' }, bps: 1 }]
    await assert.rejects(executor.relay(discountedEpoch), V2FeePolicyMismatchError)
  }
  // Withdrawals and calls bind their debits; funding may omit them but never lists one.
  for (const name of ['withdraw_zero_fee', 'call_subwallet']) {
    const action = Object.keys(fixture(name))[0]
    const message = fixture(name)
    delete message[action].fee_authorization.protocol_fees
    await assert.rejects(executor.relay(message), V2FeePolicyMismatchError)
  }
  const listedFunding = fixture('transfer_to_subwallet')
  listedFunding.transfer_to_subwallet.fee_authorization.protocol_fees = [{ denom: 'rune', amount: '3' }]
  await assert.rejects(executor.relay(listedFunding), V2FeePolicyMismatchError)
  // A withdrawal fee the DAO did not set, or one it did set that the proof lacks.
  await assert.rejects(executor.relay(fixture('withdraw')), V2FeePolicyMismatchError)
  current = policyFor('withdraw')
  await assert.rejects(executor.relay(fixture('withdraw_zero_fee')), V2FeePolicyMismatchError)
  current = feePolicy
  for (const name of ['withdraw_zero_fee', 'transfer_to_subwallet']) {
    const charged = fixture(name)
    charged[Object.keys(charged)[0]].relayer_fee = '1'
    await assert.rejects(executor.relay(charged), /carry no relayer fee/)
  }
  for (const badQuote of [new Error('unknown sub-wallet'), {},
    { ...callQuote(), policy_version: 2 },
    { ...callQuote(), taxable_amounts: [{ denom: 'usdc', amount: '20000' }], protocol_fees: [{ denom: 'usdc', amount: '2000' }] },
    { ...callQuote(), relayer_fee_allowed: false }, { ...callQuote(), execution_settlement: true },
  ]) {
    quoteOverride = badQuote
    await assert.rejects(executor.relay(fixture('call_subwallet')))
  }
  quoteOverride = undefined
  // A call that attaches nothing is free: no relayer fee, no debits.
  const chargedClaim = fixture('call_subwallet_claim')
  chargedClaim.call_subwallet.relayer_fee = { denom: 'rune', amount: '1' }
  await assert.rejects(executor.relay(chargedClaim), /carry no relayer fee/)
  const debitedClaim = fixture('call_subwallet_claim')
  debitedClaim.call_subwallet.fee_authorization.protocol_fees = [{ denom: 'usdc', amount: '1' }]
  await assert.rejects(executor.relay(debitedClaim), V2FeePolicyMismatchError)
  assert.deepEqual(events, [])
  // Every genuine proof relays unchanged under the policy it was proven for.
  for (const item of fixtures) {
    current = policyFor(item.name)
    quoteName = item.name
    assert.equal((await executor.relay(item.message)).transactionHash, hash, item.name)
  }
  assert.deepEqual(events, fixtures.flatMap(() => ['simulate', 'sign', 'broadcast']))
  assert.deepEqual(received, fixtures.flatMap(item => [item.message, item.message]))
  const quoteless = await createCosmjsV2Relayer({ ...config, readProtocolFeePolicy: async () => feePolicy })
  const before = events.length
  await assert.rejects(quoteless.relay(fixture('call_subwallet')), /quotes are unavailable/)
  assert.equal(events.length, before)
})

test('a late authoritative fee quote cannot resume a timed-out relay into signing', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let finish: (value: unknown) => void = () => undefined, announce: () => void = () => undefined
  const started = new Promise<void>(resolve => { announce = resolve })
  const pendingQuote = new Promise<unknown>(resolve => { finish = resolve })
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { assert.fail('Timed out fee quote must not continue') },
    async simulate() { assert.fail('Timed out fee quote must not simulate') },
    async sign() { assert.fail('Timed out fee quote must not sign') },
    async broadcastTx() { assert.fail('Timed out fee quote must not broadcast') },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...config, readProtocolFeePolicy: async () => feePolicy,
    readCallFeeQuote: async () => { announce(); return pendingQuote },
  })
  const failed = assert.rejects(executor.relay(fixture('call_subwallet')), V2RelayPreflightError)
  await started
  context.mock.timers.tick(5_000)
  await failed
  finish(callQuote())
  await Promise.resolve()
})

// ---- Funding bundles, the preflight pool and the unchanged legacy path, through the HTTP
// router with real executors. ----

type Chain = { events: string[]; signed: unknown[][]; simulate?: (messages: unknown[]) => number | Error }

/** Mocked cosmjs for executors built by the tests below. */
const mockChain = (context: { mock: { method: (...args: any[]) => unknown } }, chain: Chain) => {
  const signedTx = TxRaw.fromPartial({ bodyBytes: new Uint8Array([7]), signatures: [new Uint8Array([8])] })
  const hash = createHash('sha256').update(TxRaw.encode(signedTx).finish()).digest('hex').toUpperCase()
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 26700 },
    async simulate(_sender: string, messages: EncodeObject[]) {
      chain.events.push('simulate')
      const values = messages.map(message => JSON.parse(Buffer.from(message.value.msg).toString('utf8')))
      const result = chain.simulate?.(values) ?? 100
      if (result instanceof Error) throw result
      return result
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, messages: EncodeObject[]) {
      chain.events.push('sign')
      chain.signed.push(messages.map(message => JSON.parse(Buffer.from(message.value.msg).toString('utf8'))))
      return signedTx
    },
    async broadcastTx() { chain.events.push('broadcast'); return { transactionHash: hash, code: 0, height: 26701 } },
  } as unknown as SigningCosmWasmClient))
  return hash
}

const serveRouter = async (executor: V2RelayExecutor, policy: V2RelayPolicy, readProtocolFeePolicy?: V2FeePolicyReader) => {
  const app = express()
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, createV2RelayRouter({
    executor, policy, chainId: 'testing', proxyContract: config.proxyContract,
    requestsPerMinute: 100, globalRequestsPerMinute: 1_000,
    ...(readProtocolFeePolicy ? { readProtocolFeePolicy } : {}),
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address()
  assert(bound && typeof bound === 'object')
  const base = `http://127.0.0.1:${bound.port}`
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { server, base, post, close: async () => { server.close(); await once(server, 'close') } }
}

test('a genuine funding bundle is checked per message in preflight and queue, and signed unchanged', async context => {
  const chain: Chain = { events: [], signed: [] }
  const hash = mockChain(context, chain)
  let policyReads = 0, quoteReads = 0
  const executor = await createCosmjsV2Relayer({ ...config,
    readProtocolFeePolicy: async () => { policyReads++; return feePolicy },
    readCallFeeQuote: async (subwallet, calls) => { quoteReads++; return quoteFor(subwallet, calls, 'call_subwallet') },
  })
  // The genuine Reserve funding fixture funds the genuine paid call's sub-wallet.
  const bundle = [fixture('transfer_to_subwallet'), fixture('call_subwallet')]
  assert.deepEqual(bundle[0].transfer_to_subwallet.fee_authorization.protocol_fees, [])
  const before = JSON.stringify(bundle)
  assert.deepEqual(validateV2RelayBundle(bundle, relayPolicy).messages, bundle)
  const { post, close } = await serveRouter(executor, relayPolicy, async () => feePolicy)
  try {
    // The funding transfer may not reuse the call's approved debits: refused in preflight, never simulated.
    const reused = [fixture('transfer_to_subwallet'), fixture('call_subwallet')]
    reused[0].transfer_to_subwallet.fee_authorization.protocol_fees = [{ denom: 'usdc', amount: '1000' }]
    const refused = await post('/relay-bundle', { relayer_address: executor.address, msgs: reused })
    assert.equal(refused.status, 409)
    assert.deepEqual(await refused.json(), { error: new V2FeePolicyMismatchError().message, code: 'STALE_FEE_POLICY' })
    // A call whose debits differ from the contract quote is refused too.
    const misquoted = [fixture('transfer_to_subwallet'), fixture('call_subwallet')]
    misquoted[1].call_subwallet.fee_authorization.protocol_fees = [{ denom: 'usdc', amount: '999' }]
    assert.equal((await post('/relay-bundle', { relayer_address: executor.address, msgs: misquoted })).status, 409)
    assert.deepEqual(chain.events, [])
    // Refusals released both notes: the genuine bundle relays.
    policyReads = 0
    quoteReads = 0
    const response = await post('/relay-bundle', { relayer_address: executor.address, msgs: bundle })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, transaction_hash: hash })
    assert.deepEqual(chain.events, ['simulate', 'simulate', 'sign', 'broadcast'], 'preflight and queue each simulate once')
    assert.deepEqual([policyReads, quoteReads], [2, 2], 'each stage checks the current policy and quote')
    assert.deepEqual(chain.signed, [bundle])
    assert.equal(JSON.stringify(bundle), before)
    // An exact replay returns the stored outcome without relaying again.
    assert.equal((await post('/relay-bundle', { relayer_address: executor.address, msgs: bundle })).status, 200)
    assert.equal(chain.signed.length, 1)
  } finally { await close() }
})

test('the preflight pool answers a stale fee policy before the signer queue and releases the note', async context => {
  const chain: Chain = { events: [], signed: [] }
  mockChain(context, chain)
  let current: V2ProtocolFeePolicy = { ...feePolicy, policy_version: 2 }
  let relays = 0
  const inner = await createCosmjsV2Relayer({ ...config,
    readProtocolFeePolicy: async () => current,
    readCallFeeQuote: async (subwallet, calls) => ({ ...quoteFor(subwallet, calls, 'call_subwallet'), policy_version: current.policy_version }),
  })
  const executor: V2RelayExecutor = { ...inner, relay: message => { relays++; return inner.relay(message) } }
  const { post, close } = await serveRouter(executor, relayPolicy, async () => current)
  try {
    for (const name of ['withdraw_zero_fee', 'transfer_to_subwallet', 'call_subwallet']) {
      const response = await post('/relay', { relayer_address: executor.address, msg: fixture(name) })
      assert.equal(response.status, 409)
      // Exactly these fields: no transaction hash, nothing was submitted.
      assert.deepEqual(await response.json(), { error: new V2FeePolicyMismatchError().message, code: 'STALE_FEE_POLICY' })
    }
    assert.equal(relays, 0, 'nothing reached the signer queue')
    assert.deepEqual(chain.events, [])
    // The same notes are free: once the policy matches, the same proofs relay
    // (withdraw and transfer spend one note, so one of them is enough).
    current = feePolicy
    for (const name of ['withdraw_zero_fee', 'call_subwallet']) {
      assert.equal((await post('/relay', { relayer_address: executor.address, msg: fixture(name) })).status, 200)
    }
    assert.equal(relays, 2)
  } finally { await close() }
})

test('a new discount table is a new epoch: a proof without it is STALE_FEE_POLICY, the genuine discounted proof relays', async context => {
  const chain: Chain = { events: [], signed: [] }
  mockChain(context, chain)
  const discounted = policyFor('call_subwallet_discounted')
  let current = feePolicy
  const executor = await createCosmjsV2Relayer({ ...config,
    readProtocolFeePolicy: async () => current,
    readCallFeeQuote: async (subwallet, calls) => quoteFor(subwallet, calls, current === discounted ? 'call_subwallet_discounted' : 'call_subwallet'),
  })
  const { base, post, close } = await serveRouter(executor, relayPolicy, async () => current)
  try {
    // Proven with the table while the chain has none (or the other way round): refused before simulation.
    const early = await post('/relay', { relayer_address: executor.address, msg: fixture('call_subwallet_discounted') })
    assert.equal(early.status, 409)
    current = discounted
    const late = await post('/relay', { relayer_address: executor.address, msg: fixture('call_subwallet') })
    assert.equal(late.status, 409)
    assert.deepEqual(await late.json(), { error: new V2FeePolicyMismatchError().message, code: 'STALE_FEE_POLICY' })
    assert.deepEqual(chain.events, [])
    const relayed = await post('/relay', { relayer_address: executor.address, msg: fixture('call_subwallet_discounted') })
    assert.equal(relayed.status, 200)
    assert.deepEqual(chain.signed, [[fixture('call_subwallet_discounted')]])
    // GET /relayer publishes the table with the rest of the current policy.
    const metadata = await (await fetch(`${base}/relayer`)).json()
    assert.deepEqual(metadata.protocol_fee_policy, discounted)
  } finally { await close() }
})

test('fee-aware metadata adds the current protocol fee policy and keeps every previous field', async context => {
  mockChain(context, { events: [], signed: [] })
  let current: V2ProtocolFeePolicy | Error = feePolicy
  const executor = await createCosmjsV2Relayer({ ...config })
  const reader: V2FeePolicyReader = async () => { if (current instanceof Error) throw current; return current }
  const legacy = await serveRouter(executor, { ...relayPolicy, feeAuthorization: undefined })
  const aware = await serveRouter(executor, relayPolicy, reader)
  try {
    const before = await fetch(`${legacy.base}/relayer`)
    assert.equal(before.headers.get('cache-control'), null)
    const previous = await before.json()
    assert.equal(previous.protocol_fee_policy, undefined)
    const response = await fetch(`${aware.base}/relayer`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const metadata = await response.json()
    assert.deepEqual(metadata.protocol_fee_policy, feePolicy)
    const { protocol_fee_policy: _added, ...rest } = metadata
    assert.deepEqual(rest, previous)
    current = new Error('RPC unavailable')
    const unavailable = await fetch(`${aware.base}/relayer`)
    assert.equal(unavailable.status, 503)
    assert.deepEqual(await unavailable.json(), { error: 'Unable to check the current privacy fee. Please try again.' })
  } finally { await legacy.close(); await aware.close() }
})

test('a legacy deployment relays byte-for-byte as before and refuses fee authorization exactly as before', async context => {
  const chain: Chain = { events: [], signed: [] }
  const hash = mockChain(context, chain)
  const legacyPolicy: V2RelayPolicy = { ...relayPolicy, feeAuthorization: undefined }
  const executor = await createCosmjsV2Relayer({ ...config })
  const stripped = (name: string) => {
    const message = fixture(name)
    delete message[Object.keys(message)[0]].fee_authorization
    return message
  }
  // Each phase spends the fixtures' two notes, so each gets its own router.
  const refusals = await serveRouter(executor, legacyPolicy)
  try {
    for (const name of ['withdraw', 'transfer_to_subwallet', 'call_subwallet']) {
      const refused = await refusals.post('/relay', { relayer_address: executor.address, msg: fixture(name) })
      assert.equal(refused.status, 400)
      assert.deepEqual(await refused.json(), { error: 'Invalid relay request' })
    }
    for (const msgs of [
      [fixture('transfer_to_subwallet'), stripped('call_subwallet')],
      [stripped('transfer_to_subwallet'), fixture('call_subwallet')],
    ]) {
      const refused = await refusals.post('/relay-bundle', { relayer_address: executor.address, msgs })
      assert.equal(refused.status, 400)
      assert.deepEqual(await refused.json(), { error: 'Invalid relay request' })
    }
    assert.deepEqual(chain.events, [])
    const metadata = await fetch(`${refusals.base}/relayer`)
    assert.equal(metadata.headers.get('cache-control'), null)
    assert.equal((await metadata.json()).protocol_fee_policy, undefined)
  } finally { await refusals.close() }
  // Without the field, the exact messages are simulated and signed unchanged.
  const single = stripped('withdraw')
  const singles = await serveRouter(executor, legacyPolicy)
  try {
    const response = await singles.post('/relay', { relayer_address: executor.address, msg: single })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, transaction_hash: hash })
  } finally { await singles.close() }
  const bundle = [stripped('transfer_to_subwallet'), stripped('call_subwallet')]
  const bundles = await serveRouter(executor, legacyPolicy)
  try {
    assert.equal((await bundles.post('/relay-bundle', { relayer_address: executor.address, msgs: bundle })).status, 200)
  } finally { await bundles.close() }
  assert.deepEqual(chain.signed, [[single], bundle])
  // A chain error that reads like a fee change stays an ordinary rejection.
  chain.simulate = () => new Error('failed to execute message; message index: 0: protocol fee authorization is missing or out of date; refresh the fee quote: execute wasm contract failed')
  const rejections = await serveRouter(executor, legacyPolicy)
  try {
    const rejected = await rejections.post('/relay', { relayer_address: executor.address, msg: stripped('call_subwallet_bank_send') })
    assert.equal(rejected.status, 422)
    assert.deepEqual(await rejected.json(), {
      error: 'The relay preflight failed. No transaction was submitted.', code: 'RELAY_REJECTED',
      reason: 'protocol fee authorization is missing or out of date; refresh the fee quote',
    })
  } finally { await rejections.close() }
})
