import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http = require('node:http')
import { test } from 'node:test'

import express = require('express')
import { fromUtf8, toBech32 } from '@cosmjs/encoding'
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'

import {
  clientAddressBucket, createDailyClientAllowance, createFairPool, createV2RelayRouter, preflightReason, proofExpiryHeight,
  REGISTRATION_LIMIT_ERROR, REGISTRATION_NETWORK_LIMIT_ERROR, RELAY_INTENT_FAILED_ERROR,
} from './relayApi'
import { mountNodeRoutes } from './routes'
import { clientAddressPrefix } from './clientKeys'
import { createRelayMetrics } from './metrics'
import {
  assertV2RelayExpiry, createCosmjsV2Relayer, V2NullifierState, V2RelayExecutor, V2RelayGasPolicyError, V2RelayLookup, V2RelayNotAcceptedError,
  V2RelayChainMismatchError, V2RelayOutcomeUnknownError,
  V2RelayPreflightError, V2RelayTransactionFailedError, V2RegistrationSponsorUnavailableError,
} from './relayer'
import { V2RelayPolicy } from './relayPolicy'
import { V2FeePolicyMismatchError, V2FeePolicyReader, V2ProtocolFeePolicy } from './feePolicy'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'
import { V2NodeModeRequiredError } from './proxyMode'
import { V2ScreeningInProgressError } from './screening/errors'

const field = (value: number) => value.toString(16).padStart(64, '0')
const address = toBech32('thor', new Uint8Array(20).fill(7))
const policy = (): V2RelayPolicy => ({
  addressPrefix: 'thor',
  minFees: new Map([['rune', 100n]]),
  sponsoredActions: new Set(),
  maxCiphertextBytes: 4096,
  maxMessageBytes: 65_536,
  maxCalls: 16,
})
const withdrawal = (nullifier = 2) => ({
  withdraw: {
    root: field(1), nullifier: field(nullifier), output_commitment: field(3),
    encrypted_output: Buffer.from('authenticated ciphertext').toString('base64'),
    denom: 'rune', spend_amount: '1000', relayer_fee: '100', recipient: address,
    expiry_height: 123, proof: '1'.repeat(512),
  },
})

test('requires enough future blocks before spending relayer simulation gas', () => {
  assert.doesNotThrow(() => assertV2RelayExpiry(withdrawal(), 118, 5))
  assert.throws(() => assertV2RelayExpiry(withdrawal(), 119, 5), /expires too soon/)
  assert.throws(() => assertV2RelayExpiry(withdrawal(), 123, 1), /expires too soon/)
})

/** Polls until `condition` holds; fails (never hangs) after `milliseconds`. */
const eventually = async (condition: () => boolean, milliseconds = 5_000) => {
  const deadline = Date.now() + milliseconds
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Condition not met in time')
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}

const serve = async (
  executor: V2RelayExecutor,
  requestsPerMinute = 30,
  globalRequestsPerMinute = 300,
  relayPolicy = policy(),
  options: Partial<Parameters<typeof createV2RelayRouter>[0]> = {},
) => {
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, createV2RelayRouter({
    executor,
    policy: relayPolicy,
    chainId: 'thorchain-1',
    proxyContract: address,
    requestsPerMinute,
    globalRequestsPerMinute,
    ...options,
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address()
  assert(bound && typeof bound === 'object')
  return { server, base: `http://127.0.0.1:${bound.port}` }
}

test('registration sponsorship publishes exact terms, allows top-up retry and deduplicates rerandomized proofs', async () => {
  const relayPolicy: V2RelayPolicy = {
    ...policy(), minFees: new Map(), sponsoredActions: new Set(['register_control']),
    registrationMaxFee: { denom: 'rune', amount: '1' },
  }
  let available = false, calls = 0, finish: () => void = () => undefined
  const pending = new Promise<void>(resolve => { finish = resolve })
  const executor: V2RelayExecutor = { address, async relay() {
    calls++
    if (!available) throw new V2RegistrationSponsorUnavailableError()
    await pending
    return { transactionHash: field(100), gasUsed: 100, gasLimit: 130 }
  } }
  const { server, base } = await serve(executor, 30, 300, relayPolicy, { readRegistrationFee: async () => ({ denom: 'rune', amount: '1' }) })
  const message = { register_control: {
    commitment: field(5), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof: '1'.repeat(512),
  } }
  const submit = (msg: unknown = message) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    const metadata = await fetch(`${base}/relayer`).then(response => response.json())
    assert.equal(metadata.registration_sponsor_address, address)
    assert.deepEqual(metadata.registration_fee, { denom: 'rune', amount: '1' })
    assert.deepEqual(metadata.sponsored_actions, ['register_control'])
    const empty = await submit()
    assert.equal(empty.status, 503)
    assert.deepEqual(await empty.json(), {
      error: 'Account creation is temporarily unavailable. Please try again.', code: 'REGISTRATION_SPONSOR_UNAVAILABLE',
    })
    const altered = await submit({ register_control: { ...message.register_control, funds: [{ denom: 'rune', amount: '99' }] } })
    assert.equal(altered.status, 400)
    assert.equal(calls, 1)
    available = true
    const first = submit()
    await eventually(() => calls >= 2)
    const rerandomized = { register_control: { ...message.register_control, proof: '2'.repeat(512) } }
    const duplicate = await submit(rerandomized)
    assert.equal(duplicate.status, 409)
    assert.equal((await duplicate.json()).code, 'RELAY_IN_PROGRESS')
    const conflict = await submit({ register_control: { ...message.register_control, encrypted_note: Buffer.from('other cipher').toString('base64') } })
    assert.equal(conflict.status, 409)
    assert.equal((await conflict.json()).code, 'RELAY_CONFLICT')
    finish()
    assert.equal((await first).status, 200)
    assert.equal((await submit(rerandomized)).status, 200)
    assert.equal(calls, 2)
  } finally { finish(); server.close(); await once(server, 'close') }
})

test('GET /relayer offers registration at the chain\'s current fee within the cap; above it, or unreadable, it is not offered as sponsored', async () => {
  const relayPolicy: V2RelayPolicy = {
    ...policy(), minFees: new Map(), sponsoredActions: new Set(['register_control', 'withdraw']),
    registrationMaxFee: { denom: 'rune', amount: '1000000' },
  }
  let fee: { denom: string; amount: string } | Error = { denom: 'rune', amount: '1000000' }
  let reads = 0
  const { server, base } = await serve({ address, async relay() { assert.fail('metadata never relays') } }, 30, 300, relayPolicy, {
    readRegistrationFee: async () => { reads++; if (fee instanceof Error) throw fee; return fee },
  })
  const metadata = async () => {
    const response = await fetch(`${base}/relayer`)
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() }
  }
  try {
    let answer = await metadata()
    assert.equal(answer.cache, 'no-store')
    assert.deepEqual(answer.body.registration_fee, { denom: 'rune', amount: '1000000' })
    assert.deepEqual(answer.body.sponsored_actions, ['register_control', 'withdraw'])
    // Lowered by the DAO: the next answer names the new fee (a client compares it with the chain's).
    fee = { denom: 'rune', amount: '500000' }
    assert.deepEqual((await metadata()).body.registration_fee, fee)
    // Raised above the operator's cap: registration is not offered; everything else is.
    fee = { denom: 'rune', amount: '2000000' }
    answer = await metadata()
    assert.equal(answer.status, 200)
    assert.deepEqual(answer.body.sponsored_actions, ['withdraw'])
    assert.equal(answer.body.registration_fee, undefined)
    assert.equal(answer.body.registration_sponsor_address, undefined)
    fee = new Error('RPC unavailable')
    answer = await metadata()
    assert.equal(answer.status, 503)
    assert.deepEqual(answer.body, { error: 'Unable to check the current account creation fee. Please try again.' })
    assert.equal(reads, 4, 'every answer reads the fee again')
  } finally { server.close(); await once(server, 'close') }
})

test('registrations refused by the chain\'s brakes are retryable answers that spend nothing', async () => {
  const relayPolicy: V2RelayPolicy = {
    ...policy(), minFees: new Map(), sponsoredActions: new Set(['register_control']), registrationMaxFee: { denom: 'rune', amount: '1' },
  }
  const { V2RegistrationLimitError, V2RegistrationsPausedError } = await import('./relayer')
  let next: Error | undefined = new V2RegistrationsPausedError()
  let executions = 0
  const metrics = createRelayMetrics()
  const { server, base } = await serve({ address, async relay() {
    executions++
    if (next) { const error = next; next = undefined; throw error }
    return { transactionHash: field(500 + executions), gasUsed: 1, gasLimit: 2 }
  } }, 30, 300, relayPolicy, { metrics, registrationsPerClientPerDay: 1 })
  const submit = () => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: { register_control: {
      commitment: field(5), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof: '1'.repeat(512),
    } } }),
  })
  try {
    const paused = await submit()
    assert.deepEqual([paused.status, paused.headers.get('retry-after')], [503, '300'])
    assert.equal((await paused.json()).code, 'REGISTRATIONS_PAUSED')
    next = new V2RegistrationLimitError()
    const full = await submit()
    assert.deepEqual([full.status, full.headers.get('retry-after')], [503, '6'])
    assert.deepEqual(await full.json(), {
      error: 'Account creation is busy right now. Try again in a few seconds. No transaction was submitted.',
      code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'registration_limit',
    })
    // Neither spent the client's one registration of the day.
    assert.equal((await submit()).status, 200)
    assert.equal(executions, 3)
    const { counters } = metrics.flush()
    assert.deepEqual([counters['relay.outcome.registrations_paused'], counters['relay.outcome.registration_block_full']], [1, 1])
  } finally { server.close(); await once(server, 'close') }
})

test('K mode: while node mimir pauses registrations they are answered REGISTRATIONS_PAUSED, spending nothing; other relays pass', async () => {
  const relayPolicy: V2RelayPolicy = {
    ...policy(), minFees: new Map(), sponsoredActions: new Set(['register_control', 'withdraw']),
    registrationMaxFee: { denom: 'rune', amount: '1' },
  }
  let paused = true
  const relayed: string[] = []
  const executor: V2RelayExecutor = { address, async relay(message) {
    relayed.push(Object.keys(message)[0])
    return { transactionHash: field(100 + relayed.length), gasUsed: 100, gasLimit: 130 }
  } }
  const metrics = createRelayMetrics()
  const { server, base } = await serve(executor, 30, 300, relayPolicy, {
    metrics, registrationsPerClientPerDay: 1,
    node: { operator: address, signerOpen: () => true, signerStatus: () => ({ linked: true, active: true }), registrationOpen: () => !paused },
  })
  const registration = (commitment: number) => ({ register_control: {
    commitment: field(commitment), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof: '1'.repeat(512),
  } })
  const submit = (msg: unknown) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    for (const commitment of [5, 6, 7]) {
      const refused = await submit(registration(commitment))
      assert.equal(refused.status, 503)
      assert.equal(refused.headers.get('retry-after'), '300')
      assert.deepEqual(await refused.json(), {
        error: 'New private accounts are paused by the nodes right now. Try again later. No transaction was submitted.',
        code: 'REGISTRATIONS_PAUSED',
      })
    }
    // The pause refuses nothing else.
    const { withdraw } = withdrawal()
    assert.equal((await submit({ withdraw: { ...withdraw, relayer_fee: '0' } })).status, 200)
    assert.deepEqual(relayed, ['withdraw'])
    assert.equal(metrics.flush().counters['relay.outcome.registrations_paused'], 3)
    // Nothing was spent while paused: the one daily registration of this client is still there.
    paused = false
    assert.equal((await submit(registration(5))).status, 200)
    assert.deepEqual(relayed, ['withdraw', 'register_control'])
    assert.equal((await submit(registration(6))).status, 429)
  } finally { server.close(); await once(server, 'close') }
})

test('registration unknown outcome replays and reconciles instead of submitting another proof', async () => {
  let calls = 0, confirmed = false
  const executor: V2RelayExecutor = { address,
    async relay() { calls++; throw new V2RelayOutcomeUnknownError(field(100)) },
    async reconcile(hash) { return confirmed ? { transactionHash: hash, height: 123, code: 0 } : undefined },
  }
  let now = 1_000
  const { server, base } = await serve(executor, 30, 300, {
    ...policy(), sponsoredActions: new Set(['register_control']), registrationMaxFee: { denom: 'rune', amount: '1' },
  }, { clock: () => now })
  const submit = (proof: string) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: { register_control: {
      commitment: field(5), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof,
    } } }),
  })
  try {
    assert.equal((await submit('1'.repeat(512))).status, 202)
    const rerandomized = await submit('2'.repeat(512))
    assert.equal(rerandomized.status, 202)
    assert.equal((await rerandomized.json()).transaction_hash, field(100))
    assert.equal(calls, 1)
    now += 10_001
    confirmed = true
    assert.equal((await submit('3'.repeat(512))).status, 200)
    assert.equal(calls, 1)
  } finally { server.close(); await once(server, 'close') }
})

test('only a proven registration chain failure permits a later explicit retry of the identical intent', async () => {
  let calls = 0, receiptCode: number | undefined, now = 1_000
  const executor: V2RelayExecutor = { address,
    async relay() {
      calls++
      if (calls === 1) throw new V2RelayOutcomeUnknownError(field(100))
      if (calls === 2) throw new V2RelayTransactionFailedError(field(101), 5)
      return { transactionHash: field(102), gasUsed: 100, gasLimit: 130 }
    },
    async reconcile(hash) {
      return receiptCode === undefined ? undefined : { transactionHash: hash, height: 123, code: receiptCode }
    },
  }
  const { server, base } = await serve(executor, 30, 300, {
    ...policy(), sponsoredActions: new Set(['register_control']), registrationMaxFee: { denom: 'rune', amount: '1' },
  }, { clock: () => now })
  const submit = () => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: { register_control: {
      commitment: field(5), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof: '1'.repeat(512),
    } } }),
  })
  try {
    assert.equal((await submit()).status, 202)
    assert.equal((await submit()).status, 202)
    assert.equal(calls, 1)
    receiptCode = 5
    now += 10_001
    const failed = await submit()
    assert.equal(failed.status, 422)
    assert.equal((await failed.json()).chain_code, 5)
    assert.equal(calls, 1, 'reconciliation itself must not retry')
    const retry = await submit()
    assert.equal(retry.status, 422)
    assert.equal((await retry.json()).transaction_hash, field(101))
    assert.equal(calls, 2, 'explicit retry admitted after verified failure')
    const next = await submit()
    assert.equal(next.status, 200)
    assert.equal((await next.json()).transaction_hash, field(102))
    assert.equal(calls, 3, 'direct proven failure does not block exact registration for the cache TTL')
    assert.equal((await submit()).status, 200)
    assert.equal(calls, 3, 'successful registration remains deduplicated')
  } finally { server.close(); await once(server, 'close') }
})

test('publishes proof parameters and relays the exact validated message', async () => {
  const relayed: Record<string, unknown>[] = []
  const executor: V2RelayExecutor = {
    address,
    async relay(message) {
      relayed.push(message)
      return { transactionHash: field(100), gasUsed: 100, gasLimit: 130 }
    },
  }
  const { server, base } = await serve(executor)
  try {
    const metadata = await fetch(`${base}/relayer`).then(response => response.json())
    assert.equal(metadata.relayer_address, address)
    assert.deepEqual(metadata.minimum_fees, { rune: '100' })
    assert.deepEqual(metadata.call_relayer_fee_caps, [])

    const message = withdrawal()
    const response = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: address, msg: message }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true, transaction_hash: field(100) })
    assert.deepEqual(relayed, [message])
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('publishes configured caps and enforces them without accepting client overrides', async () => {
  const relayed: Record<string, unknown>[] = []
  const executor: V2RelayExecutor = {
    address,
    async relay(message) {
      relayed.push(message)
      return { transactionHash: field(101), gasUsed: 100, gasLimit: 130 }
    },
  }
  const { server, base } = await serve(executor, 1, 10, {
    ...policy(), callRelayerFeeCaps: new Map([['rune', 200n]]),
  })
  const message = {
    call_subwallet: {
      root: field(1), nullifier: field(2), output_commitment: field(3),
      encrypted_output: Buffer.from('authenticated ciphertext').toString('base64'),
      subwallet: address,
      calls: [{ wasm_execute: {
        contract_addr: address,
        msg: Buffer.from('{"claim":{}}').toString('base64'), funds: [],
      } }],
      relayer_fee: { denom: 'rune', amount: '200' }, expiry_height: 123, proof: '1'.repeat(512),
    },
  }
  const submit = (body: unknown) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    const metadata = await fetch(`${base}/relayer`).then(response => response.json())
    assert.deepEqual(metadata.call_relayer_fee_caps, [{ denom: 'rune', amount: '200' }])
    assert.deepEqual(metadata.sponsored_actions, [])
    assert.equal((await submit({
      relayer_address: address, msg: message,
      call_relayer_fee_caps: [{ denom: 'rune', amount: '999' }],
    })).status, 400)

    const overCap = structuredClone(message)
    overCap.call_subwallet.relayer_fee.amount = '201'
    assert.equal((await submit({ relayer_address: address, msg: overCap })).status, 400)
    assert.deepEqual(relayed, [])
    assert.equal((await submit({ relayer_address: address, msg: message })).status, 200)
    assert.deepEqual(relayed, [message])
    assert.equal((await submit({ relayer_address: address, msg: message })).status, 200)
    const fresh = structuredClone(message)
    fresh.call_subwallet.nullifier = field(8)
    assert.equal((await submit({ relayer_address: address, msg: fresh })).status, 429)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('rejects address mismatch but never calls an unclassified executor error a definitive rejection', async () => {
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      throw new Error('sensitive node response')
    },
  }
  const { server, base } = await serve(executor)
  try {
    const wrong = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: `${address}x`, msg: withdrawal() }),
    })
    assert.equal(wrong.status, 400)

    const rejected = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: address, msg: withdrawal() }),
    })
    assert.equal(rejected.status, 202)
    assert.deepEqual(await rejected.json(), {
      ok: false,
      code: 'RELAY_OUTCOME_UNKNOWN',
      error: 'The transaction outcome is not yet known. Check its status before trying again.',
    })
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('reports a gas-policy preflight rejection without exposing chain details', async () => {
  const { server, base } = await serve({
    address,
    async relay() { throw new V2RelayGasPolicyError() },
  })
  try {
    const rejected = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: address, msg: withdrawal() }),
    })
    assert.equal(rejected.status, 422)
    assert.deepEqual(await rejected.json(), {
      error: 'This transaction needs more gas than the relayer currently allows. No transaction was submitted.',
      code: 'GAS_POLICY_LIMIT',
    })
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('exposes only a stable retry code when the retained root expires', async () => {
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      throw new V2RelayPreflightError(new Error('the supplied Merkle root is not in the retained root history'))
    },
  }
  const { server, base } = await serve(executor)
  try {
    const rejected = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: address, msg: withdrawal() }),
    })
    assert.equal(rejected.status, 409)
    assert.deepEqual(await rejected.json(), {
      error: 'The proof root expired before relay',
      code: 'STALE_ROOT',
    })
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('malformed requests do not consume the bounded relay allowance', async () => {
  let relayed = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      relayed += 1
      return { transactionHash: field(102), gasUsed: 100, gasLimit: 130 }
    },
  }
  const { server, base } = await serve(executor, 1)
  try {
    for (let index = 0; index < 3; index += 1) {
      const malformed = await fetch(`${base}/relay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ relayer_address: address, msg: { invalid: true } }),
      })
      assert.equal(malformed.status, 400)
    }

    const valid = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: address, msg: withdrawal(9) }),
    })
    assert.equal(valid.status, 200)
    assert.equal(relayed, 1)

    const limited = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: address, msg: withdrawal() }),
    })
    assert.equal(limited.status, 429)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('one client cannot consume another client relay allowance', async () => {
  let relayed = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      relayed += 1
      return { transactionHash: field(102 + relayed), gasUsed: 100, gasLimit: 130 }
    },
  }
  const { server, base } = await serve(executor, 1, 10)
  const submit = (ip: string, nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    assert.equal((await submit('198.51.100.1', 2)).status, 200)
    assert.equal((await submit('198.51.100.1', 3)).status, 429)
    assert.equal((await submit('198.51.100.2', 4)).status, 200)
    assert.equal(relayed, 2)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('pending and completed exact requests never execute twice; conflicting proof bodies are blocked', async () => {
  let now = 1000
  let started: () => void = () => undefined
  const began = new Promise<void>(resolve => { started = resolve })
  let finish: () => void = () => undefined
  const release = new Promise<void>(resolve => { finish = resolve })
  let calls = 0
  const { server, base } = await serve({
    address,
    async relay() {
      calls++
      started()
      await release
      return { transactionHash: field(200), gasUsed: 100, gasLimit: 130 }
    },
  }, 30, 300, policy(), { clock: () => now, maxCachedRequests: 1, completedCacheTtlMs: 10 })
  const submit = (msg: unknown) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    const original = submit(withdrawal())
    await began
    now += 60_000
    assert.equal((await submit(withdrawal(9))).status, 429)
    const pending = await submit(withdrawal())
    assert.equal(pending.status, 409)
    assert.equal((await pending.json()).code, 'RELAY_IN_PROGRESS')
    const conflict = withdrawal()
    conflict.withdraw.spend_amount = '1001'
    const conflicting = await submit(conflict)
    assert.equal(conflicting.status, 409)
    assert.equal((await conflicting.json()).code, 'RELAY_CONFLICT')
    finish()
    assert.equal((await original).status, 200)
    const reordered = { withdraw: Object.fromEntries(Object.entries(withdrawal().withdraw).reverse()) }
    const completed = await submit(reordered)
    assert.equal(completed.status, 200)
    assert.deepEqual(await completed.json(), { ok: true, transaction_hash: field(200).toUpperCase() })
    assert.equal((await submit(conflict)).status, 409)
    assert.equal(calls, 1)
  } finally {
    finish()
    server.close()
    await once(server, 'close')
  }
})

test('unknown submission retains its hash and is never evicted to admit a duplicate or new execution', async () => {
  let now = 1000
  let calls = 0
  const { server, base } = await serve({
    address,
    async relay() { calls++; throw new V2RelayOutcomeUnknownError(field(201)) },
  }, 30, 300, policy(), { clock: () => now, maxCachedRequests: 1, completedCacheTtlMs: 10 })
  const submit = (msg = withdrawal()) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    const first = await submit()
    assert.equal(first.status, 202)
    const expected = await first.json()
    assert.equal(expected.code, 'RELAY_OUTCOME_UNKNOWN')
    assert.equal(expected.transaction_hash, field(201).toUpperCase())
    now += 24 * 60 * 60_000
    const repeated = await submit()
    assert.equal(repeated.status, 202)
    assert.deepEqual(await repeated.json(), expected)
    const differentProof = withdrawal()
    differentProof.withdraw.root = field(9)
    assert.equal((await submit(differentProof)).status, 409)
    const full = await submit(withdrawal(8))
    assert.equal(full.status, 429)
    assert.match((await full.json()).error, /cache is full/)
    assert.equal(calls, 1)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('only typed preflight stale-root rejection permits a fresh proof; mined failure keeps hash and chain code', async () => {
  let outcome: Error | undefined = new V2RelayPreflightError(new Error('merkle root is not in the retained root history'))
  let calls = 0
  const { server, base } = await serve({
    address,
    async relay() {
      calls++
      if (outcome) throw outcome
      return { transactionHash: field(203), gasUsed: 100, gasLimit: 130 }
    },
  })
  const submit = (msg = withdrawal()) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    const stale = await submit()
    assert.equal((await stale.json()).code, 'STALE_ROOT')
    const fresh = withdrawal()
    fresh.withdraw.root = field(5)
    outcome = new V2RelayTransactionFailedError(field(202), 5)
    const failed = await submit(fresh)
    assert.equal(failed.status, 422)
    assert.deepEqual(await failed.json(), {
      error: 'The private transaction was included but failed on-chain',
      code: 'RELAY_REJECTED', transaction_hash: field(202).toUpperCase(), chain_code: 5,
    })
    outcome = undefined
    assert.equal((await submit(fresh)).status, 422)
    assert.equal(calls, 2)
    const corrected = withdrawal()
    corrected.withdraw.root = field(6)
    assert.equal((await submit(corrected)).status, 200)
    assert.equal(calls, 3)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('unknown outcomes reconcile to confirmed success without executing again', async () => {
  let executions = 0, lookups = 0
  const hash = field(205).toUpperCase()
  const { server, base } = await serve({
    address,
    async relay() { executions++; throw new V2RelayOutcomeUnknownError(hash) },
    async reconcile(requested) {
      lookups++
      assert.equal(requested, hash)
      return { transactionHash: hash, height: 1000, code: 0 }
    },
  })
  const submit = (msg = withdrawal()) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    assert.equal((await submit()).status, 202)
    const confirmed = await submit()
    assert.equal(confirmed.status, 200)
    assert.deepEqual(await confirmed.json(), { ok: true, transaction_hash: hash })
    assert.equal((await submit()).status, 200)
    const fresh = withdrawal()
    fresh.withdraw.root = field(9)
    assert.equal((await submit(fresh)).status, 409)
    assert.equal(executions, 1)
    assert.equal(lookups, 1)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a fresh proof reconciles a previous unknown atomic failure and releases only its unconsumed nullifier', async () => {
  let executions = 0, lookups = 0
  const hash = field(206).toUpperCase()
  const { server, base } = await serve({
    address,
    async relay() {
      executions++
      if (executions === 1) throw new V2RelayOutcomeUnknownError(hash)
      return { transactionHash: field(207), gasUsed: 100, gasLimit: 130 }
    },
    async reconcile(requested) {
      lookups++
      assert.equal(requested, hash)
      return { transactionHash: hash, height: 1000, code: 8 }
    },
  })
  const submit = (msg = withdrawal()) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    assert.equal((await submit()).status, 202)
    const fresh = withdrawal()
    fresh.withdraw.root = field(9)
    assert.equal((await submit(fresh)).status, 200)
    const previous = await submit()
    assert.equal(previous.status, 422)
    const receipt = await previous.json()
    assert.equal(receipt.code, 'RELAY_REJECTED')
    assert.equal(receipt.transaction_hash, hash)
    assert.equal(receipt.chain_code, 8)
    assert.equal((await submit(fresh)).status, 200)
    const conflicting = withdrawal()
    conflicting.withdraw.root = field(10)
    assert.equal((await submit(conflicting)).status, 409)
    assert.equal(executions, 2)
    assert.equal(lookups, 1)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('concurrent corrected proofs after a failed receipt admit the exact fresh request only once', async () => {
  let executions = 0, lookups = 0
  let releaseLookup: () => void = () => undefined
  let releaseExecution: () => void = () => undefined
  let lookupStarted: () => void = () => undefined
  let executionStarted: () => void = () => undefined
  const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve })
  const executionGate = new Promise<void>(resolve => { releaseExecution = resolve })
  const lookupBegan = new Promise<void>(resolve => { lookupStarted = resolve })
  const executionBegan = new Promise<void>(resolve => { executionStarted = resolve })
  const hash = field(210).toUpperCase()
  const { server, base } = await serve({
    address,
    async relay() {
      executions++
      if (executions === 1) throw new V2RelayOutcomeUnknownError(hash)
      executionStarted()
      await executionGate
      return { transactionHash: field(211), gasUsed: 100, gasLimit: 130 }
    },
    async reconcile() {
      lookups++
      lookupStarted()
      await lookupGate
      return { transactionHash: hash, height: 1000, code: 8 }
    },
  })
  const submit = (msg = withdrawal()) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    assert.equal((await submit()).status, 202)
    const fresh = withdrawal()
    fresh.withdraw.root = field(9)
    const first = submit(fresh)
    await lookupBegan
    const second = submit(fresh)
    releaseLookup()
    await executionBegan
    const pending = await Promise.race([first, second])
    assert.equal(pending.status, 409)
    assert.equal((await pending.clone().json()).code, 'RELAY_IN_PROGRESS')
    assert.equal(executions, 2)
    assert.equal(lookups, 1)
    releaseExecution()
    assert.deepEqual((await Promise.all([first, second])).map(response => response.status).sort(), [200, 409])
    assert.equal((await submit(fresh)).status, 200)
    assert.equal(executions, 2)
  } finally {
    releaseLookup()
    releaseExecution()
    server.close()
    await once(server, 'close')
  }
})

test('unconfirmed or mismatching read-only receipts retain protection and a per-request cooldown', async () => {
  let now = 1000, executions = 0, lookups = 0
  let outcome: unknown
  const hash = field(208).toUpperCase()
  const { server, base } = await serve({
    address,
    async relay() { executions++; throw new V2RelayOutcomeUnknownError(hash) },
    async reconcile() { lookups++; if (outcome instanceof Error) throw outcome; return outcome as undefined },
  }, 30, 300, policy(), { clock: () => now })
  const submit = (msg = withdrawal()) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    assert.equal((await submit()).status, 202)
    for (const invalid of [
      undefined, new Error('private RPC detail'),
      { transactionHash: field(209), height: 1000, code: 0 },
      { transactionHash: hash, height: 0, code: 8 },
      { transactionHash: hash, height: 1000, code: -1 },
      { transactionHash: hash, height: 1000, code: 0x100000000 },
    ]) {
      outcome = invalid
      now += 10_000
      const before = lookups
      assert.equal((await submit()).status, 202)
      assert.equal(lookups, before + 1)
      assert.equal((await submit()).status, 202)
      const fresh = withdrawal()
      fresh.withdraw.root = field(9)
      assert.equal((await submit(fresh)).status, 409)
      assert.equal(lookups, before + 1)
    }
    assert.equal(executions, 1)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('concurrent exact status replays share one read-only lookup, with a two-lookup global concurrency cap', async () => {
  let lookups = 0, executions = 0
  const finishes: Array<() => void> = []
  const started: Array<() => void> = []
  const began = [new Promise<void>(resolve => started.push(resolve)), new Promise<void>(resolve => started.push(resolve))]
  const { server, base } = await serve({
    address,
    async relay(message) {
      executions++
      const nullifier = (message.withdraw as { nullifier: string }).nullifier
      throw new V2RelayOutcomeUnknownError(nullifier)
    },
    async reconcile(hash) {
      const index = lookups++
      started[index]?.()
      await new Promise<void>(resolve => finishes.push(resolve))
      return { transactionHash: hash, height: 1000, code: 0 }
    },
  })
  const submit = (nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    for (const number of [2, 3, 4]) assert.equal((await submit(number)).status, 202)
    const first = submit(2)
    await began[0]
    const duplicate = submit(2)
    const second = submit(3)
    await began[1]
    assert.equal((await submit(4)).status, 202)
    assert.equal(lookups, 2)
    finishes.forEach(finish => finish())
    for (const response of await Promise.all([first, duplicate, second])) assert.equal(response.status, 200)
    assert.equal(executions, 3)
    assert.equal(lookups, 2)
  } finally {
    finishes.forEach(finish => finish())
    server.close()
    await once(server, 'close')
  }
})

test('read-only reconciliation has a global minute budget independent of new relay limits', async () => {
  let now = 1000, lookups = 0, executions = 0
  const { server, base } = await serve({
    address,
    async relay(message) {
      executions++
      throw new V2RelayOutcomeUnknownError((message.withdraw as { nullifier: string }).nullifier)
    },
    async reconcile() { lookups++; return undefined },
  }, 100, 100, policy(), { clock: () => now })
  const submit = (nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    for (let number = 2; number < 33; number++) {
      assert.equal((await submit(number)).status, 202)
      assert.equal((await submit(number)).status, 202)
    }
    assert.equal(lookups, 30)
    assert.equal(executions, 31)
    now += 60_000
    assert.equal((await submit(32)).status, 202)
    assert.equal(lookups, 31)
    assert.equal(executions, 31)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('bounded settled outcomes expire to admit a different request', async () => {
  let now = 1000
  let calls = 0
  const { server, base } = await serve({
    address,
    async relay() { calls++; return { transactionHash: field(204), gasUsed: 100, gasLimit: 130 } },
  }, 30, 300, policy(), { clock: () => now, maxCachedRequests: 1, completedCacheTtlMs: 10 })
  const submit = (nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    assert.equal((await submit(2)).status, 200)
    assert.equal((await submit(3)).status, 429)
    now += 10
    assert.equal((await submit(3)).status, 200)
    assert.equal(calls, 2)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

const bundleSub = toBech32('thor', new Uint8Array(32).fill(8))
const bundlePolicy = (): V2RelayPolicy => ({
  ...policy(), minFees: new Map(),
  sponsoredActions: new Set(['transfer_to_subwallet', 'call_subwallet']),
})
const ciphertext = Buffer.from('authenticated ciphertext').toString('base64')
const fundingMessage = (nullifier = 11) => ({
  transfer_to_subwallet: {
    root: field(1), nullifier: field(nullifier), output_commitment: field(12),
    encrypted_output: ciphertext, denom: 'rune', spend_amount: '1000', relayer_fee: '0',
    subwallet: bundleSub, expiry_height: 123, proof: '1'.repeat(512),
  },
})
const subCallMessage = (nullifier = 21) => ({
  call_subwallet: {
    root: field(1), nullifier: field(nullifier), output_commitment: field(22),
    encrypted_output: ciphertext, subwallet: bundleSub,
    calls: [{ bank_send: { to_address: address, amount: [{ denom: 'rune', amount: '900' }] } }],
    relayer_fee: null, expiry_height: 123, proof: '1'.repeat(512),
  },
})
const post = (url: string, body: unknown) => fetch(url, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})

test('advertises and relays a funding bundle once, atomically, guarding its notes', async () => {
  const bundles: unknown[] = []
  const executor: V2RelayExecutor = {
    address,
    async relay() { throw new Error('a bundle never uses the single relay') },
    async relayBundle(messages) {
      bundles.push(messages)
      return { transactionHash: field(200), gasUsed: 10, gasLimit: 13 }
    },
  }
  const { server, base } = await serve(executor, 30, 300, bundlePolicy())
  try {
    const metadata = await (await fetch(`${base}/relayer`)).json()
    assert.deepEqual(metadata.bundles, [['transfer_to_subwallet', 'call_subwallet']])
    const request = { msgs: [fundingMessage(), subCallMessage()], relayer_address: address }
    const first = await post(`${base}/relay-bundle`, request)
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { ok: true, transaction_hash: field(200).toUpperCase() })
    // An exact replay returns the stored outcome and never relays again.
    const replay = await post(`${base}/relay-bundle`, request)
    assert.equal(replay.status, 200)
    assert.deepEqual(bundles, [[fundingMessage(), subCallMessage()]])
    // A single relay reusing a bundled note conflicts instead of spending it twice.
    const reuse = await post(`${base}/relay`, { msg: fundingMessage(), relayer_address: address })
    assert.equal(reuse.status, 409)
    assert.equal((await reuse.json()).code, 'RELAY_CONFLICT')
  } finally {
    server.close()
  }
})

test('rejects bundles the relayer does not support or that change shape', async () => {
  const single: V2RelayExecutor = {
    address,
    async relay() { return { transactionHash: field(201), gasUsed: 1, gasLimit: 2 } },
  }
  const plain = await serve(single, 30, 300, bundlePolicy())
  try {
    assert.equal((await (await fetch(`${plain.base}/relayer`)).json()).bundles, undefined)
    const refused = await post(`${plain.base}/relay-bundle`, {
      msgs: [fundingMessage(), subCallMessage()], relayer_address: address,
    })
    assert.equal(refused.status, 400)
  } finally {
    plain.server.close()
  }
  let relayed = 0
  const bundling: V2RelayExecutor = {
    address,
    async relay() { throw new Error('unused') },
    async relayBundle() { relayed++; return { transactionHash: field(202), gasUsed: 1, gasLimit: 2 } },
  }
  const { server, base } = await serve(bundling, 30, 300, bundlePolicy())
  try {
    for (const body of [
      { msgs: [subCallMessage(), fundingMessage()], relayer_address: address },
      { msgs: [fundingMessage(), subCallMessage()], relayer_address: toBech32('thor', new Uint8Array(20).fill(1)) },
      { msgs: [fundingMessage(), subCallMessage()], relayer_address: address, extra: true },
      { msg: fundingMessage(), relayer_address: address },
    ]) {
      assert.equal((await post(`${base}/relay-bundle`, body)).status, 400)
    }
    assert.equal(relayed, 0)
  } finally {
    server.close()
  }
})

test('a failed bundle preflight releases its notes for an identical retry', async () => {
  let attempts = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() { throw new Error('unused') },
    async relayBundle() {
      attempts++
      if (attempts === 1) throw new V2RelayPreflightError(new Error('node one block behind'))
      return { transactionHash: field(203), gasUsed: 1, gasLimit: 2 }
    },
  }
  const { server, base } = await serve(executor, 30, 300, bundlePolicy())
  try {
    const request = { msgs: [fundingMessage(31), subCallMessage(32)], relayer_address: address }
    const rejected = await post(`${base}/relay-bundle`, request)
    assert.equal(rejected.status, 422)
    assert.match((await rejected.json()).error, /preflight/)
    const retried = await post(`${base}/relay-bundle`, request)
    assert.equal(retried.status, 200)
    assert.equal(attempts, 2)
  } finally {
    server.close()
  }
})

test('describes chain rejections briefly and never leaks internal errors', async () => {
  assert.equal(
    preflightReason('Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 1: Max LTV exceeded: execute wasm contract failed [CosmWasm/wasmd@v0.54.0/x/wasm/keeper/keeper.go:449] with gas used: \'123\''),
    'Max LTV exceeded',
  )
  assert.equal(preflightReason('Relay proof expires too soon'), 'The proof expires too soon')
  assert.equal(preflightReason("EROFS: read-only file system, open '/var/lib/redacted-node/x.tmp'"), undefined)
  assert.equal(preflightReason('Relay stage timed out'), undefined)
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      throw new V2RelayPreflightError(new Error('failed to execute message; message index: 0: insufficient funds: execute wasm contract failed'))
    },
  }
  const { server, base } = await serve(executor, 30, 300, bundlePolicy())
  try {
    const response = await post(`${base}/relay`, { msg: fundingMessage(41), relayer_address: address })
    assert.equal(response.status, 422)
    assert.deepEqual(await response.json(), {
      error: 'The relay preflight failed. No transaction was submitted.',
      code: 'RELAY_REJECTED',
      reason: 'insufficient funds',
    })
  } finally {
    server.close()
  }
})


test('a refused broadcast is a retryable "nothing submitted" 503 that frees the notes', async () => {
  let calls = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      calls++
      if (calls === 1) throw new V2RelayNotAcceptedError('mempool_full')
      if (calls === 2) throw new V2RelayNotAcceptedError('sequence')
      return { transactionHash: field(300), gasUsed: 100, gasLimit: 130 }
    },
  }
  const { server, base } = await serve(executor)
  const submit = () => post(`${base}/relay`, { relayer_address: address, msg: withdrawal() })
  try {
    const full = await submit()
    assert.equal(full.status, 503)
    assert.equal(full.headers.get('retry-after'), '30')
    assert.deepEqual(await full.json(), {
      error: 'The network did not accept the transaction. No transaction was submitted.',
      code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'not_accepted',
    })
    const sequence = await submit()
    assert.equal(sequence.status, 503)
    assert.equal(sequence.headers.get('retry-after'), '6')
    assert.equal((await submit()).status, 200, 'the identical request is admitted again')
    assert.equal(calls, 3)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('expiry settlement uses contract state only: every nullifier unspent past expiry + margin', async () => {
  let now = 1_000, executions = 0
  let state: V2NullifierState = 'too_early'
  const checks: Array<{ nullifiers: string[]; aboveHeight: number; scanFrom?: number }> = []
  const hash = field(301).toUpperCase()
  const { server, base } = await serve({
    address,
    async relay() {
      executions++
      if (executions === 1) throw new V2RelayOutcomeUnknownError(hash, 77)
      return { transactionHash: field(302), gasUsed: 100, gasLimit: 130 }
    },
    // A missing receipt is only informational: it never settles anything.
    async lookup() { return { status: 'absent', height: 1_000_000 } },
    async nullifiersUnspent(nullifiers, aboveHeight, scanFrom) {
      checks.push({ nullifiers, aboveHeight, scanFrom })
      return state
    },
  }, 30, 300, policy(), { clock: () => now })
  const submit = (msg = withdrawal()) => post(`${base}/relay`, { relayer_address: address, msg })
  const fresh = withdrawal()
  fresh.withdraw.root = field(9)
  try {
    assert.equal((await submit()).status, 202)
    for (const undecided of ['too_early', 'spent', 'unavailable'] as const) {
      state = undecided
      now += 10_001
      assert.equal((await submit()).status, 202, `${undecided} keeps the outcome unknown`)
      now += 10_001
      assert.equal((await submit(fresh)).status, 409, `${undecided} keeps the note reserved`)
    }
    // Proof expiry 123 plus the default ten-block margin; the scan starts at
    // the lower bound the executor observed before broadcasting.
    assert.deepEqual(checks[0], { nullifiers: [field(2)], aboveHeight: 133, scanFrom: 77 })
    state = 'unspent'
    now += 10_001
    const expired = await submit()
    assert.equal(expired.status, 422)
    assert.deepEqual(await expired.json(), {
      error: 'The transaction did not land before its proof expired and can no longer be included. No note was spent.',
      code: 'RELAY_REJECTED', kind: 'expired', transaction_hash: hash,
    })
    assert.equal((await submit()).status, 422, 'the settled answer is stable for replays')
    assert.equal((await submit(fresh)).status, 200, 'a fresh proof for the freed note is admitted')
    assert.equal(executions, 2)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('unavailable lookups, landed receipts and registrations are never settled as expired', async () => {
  let now = 1_000
  let outcome: V2RelayLookup = { status: 'unavailable' }
  const hash = field(303).toUpperCase()
  const { server, base } = await serve({
    address,
    async relay() { throw new V2RelayOutcomeUnknownError(hash) },
    async lookup() { return outcome },
    async nullifiersUnspent() { return 'unavailable' },
  }, 30, 300, { ...policy(), sponsoredActions: new Set(['register_control']), registrationMaxFee: { denom: 'rune', amount: '1' } },
  { clock: () => now })
  const submit = (msg: unknown = withdrawal()) => post(`${base}/relay`, { relayer_address: address, msg })
  const registration = { register_control: {
    commitment: field(5), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof: '1'.repeat(512),
  } }
  try {
    assert.equal((await submit()).status, 202)
    now += 10_001
    assert.equal((await submit()).status, 202, 'an unavailable lookup keeps the guard')
    outcome = { status: 'landed', receipt: { transactionHash: hash, height: 120, code: 0 } }
    now += 10_001
    assert.deepEqual(await (await submit()).json(), { ok: true, transaction_hash: hash }, 'a landed receipt wins over expiry')
    assert.equal((await submit(registration)).status, 202)
    outcome = { status: 'absent', height: 1_000_000 }
    now += 10_001
    assert.equal((await submit(registration)).status, 202, 'registration has no proof expiry and stays unknown')
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a background sweep settles expired unknown outcomes from contract state without a client replay', async () => {
  let chainHeight = 120, checks = 0, executions = 0
  const hash = field(304).toUpperCase()
  const { server, base } = await serve({
    address,
    async relay() {
      executions++
      if (executions === 1) throw new V2RelayOutcomeUnknownError(hash)
      return { transactionHash: field(305), gasUsed: 100, gasLimit: 130 }
    },
    async lookup() { return { status: 'absent', height: chainHeight } },
    async nullifiersUnspent(_nullifiers, aboveHeight) { checks++; return chainHeight > aboveHeight ? 'unspent' : 'too_early' },
    async height() { return chainHeight },
  }, 30, 300, policy(), { unknownSweepMs: 5 })
  const fresh = withdrawal()
  fresh.withdraw.root = field(9)
  try {
    assert.equal((await post(`${base}/relay`, { relayer_address: address, msg: withdrawal() })).status, 202)
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(checks, 0, 'nothing is checked before the chain passes expiry + margin')
    assert.equal((await post(`${base}/relay`, { relayer_address: address, msg: fresh })).status, 409)
    chainHeight = 134
    await eventually(() => checks > 0)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal((await post(`${base}/relay`, { relayer_address: address, msg: fresh })).status, 200)
    assert.equal(executions, 2)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('proof expiry is the lowest message expiry; registrations have none', () => {
  assert.equal(proofExpiryHeight([withdrawal()]), 123)
  assert.equal(proofExpiryHeight([fundingMessage(), { call_subwallet: { ...subCallMessage().call_subwallet, expiry_height: 119 } }]), 119)
  assert.equal(proofExpiryHeight([{ register_control: { commitment: field(1) } }]), undefined)
  assert.equal(proofExpiryHeight([{ withdraw: { expiry_height: '123' } }]), undefined)
})

test('busy caps answer a retryable 503 before rate counting or note reservation', async () => {
  const releases: Array<() => void> = []
  let executions = 0, unfinished = 0
  let slotMs = 7_000
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      executions++
      unfinished++
      await new Promise<void>(resolve => releases.push(resolve))
      unfinished--
      return { transactionHash: field(400 + executions), gasUsed: 100, gasLimit: 130 }
    },
    load: () => ({ queued: unfinished, slotMs }),
  }
  const { server, base } = await serve(executor, 2, 300, policy(), { maxQueueDepth: 2, maxPendingPerClient: 1 })
  const submit = (ip: string, nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  const waitForExecutions = async (count: number) => {
    await eventually(() => executions >= count)
  }
  const busyBody = { error: 'Relayer is busy. No transaction was submitted.', code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'busy' }
  try {
    const first = submit('198.51.100.1', 2)
    await waitForExecutions(1)
    const perClient = await submit('198.51.100.1', 3)
    assert.equal(perClient.status, 503)
    assert.equal(perClient.headers.get('retry-after'), '7')
    assert.deepEqual(await perClient.json(), busyBody)
    const second = submit('198.51.100.2', 4)
    await waitForExecutions(2)
    const full = await submit('198.51.100.3', 5)
    assert.equal(full.status, 503)
    const retryAfter = Number(full.headers.get('retry-after'))
    assert(Number.isInteger(retryAfter) && retryAfter >= 7 && retryAfter <= 14, `spread retry ${retryAfter}`)
    assert.deepEqual(await full.json(), busyBody)
    releases.splice(0).forEach(release => release())
    assert.equal((await first).status, 200)
    assert.equal((await second).status, 200)
    // Neither busy answer counted toward the two-per-minute client limit or
    // reserved its note: the same client and the same note are admitted now.
    const again = submit('198.51.100.1', 3)
    await waitForExecutions(3)
    const sameNote = submit('198.51.100.4', 5)
    await waitForExecutions(4)
    releases.splice(0).forEach(release => release())
    assert.equal((await again).status, 200)
    assert.equal((await sameNote).status, 200)
    const limited = await submit('198.51.100.1', 6)
    assert.equal(limited.status, 429)
    assert.deepEqual(await limited.json(), { error: 'Relayer is busy' })
    const limitedRetry = Number(limited.headers.get('retry-after'))
    assert(limitedRetry >= 1 && limitedRetry <= 60)

    // The estimated wait cap: two queued 40 s slots exceed the 60 s default.
    slotMs = 40_000
    const slow = submit('198.51.100.5', 7)
    await waitForExecutions(5)
    const slowSecond = submit('198.51.100.6', 8)
    await waitForExecutions(6)
    const waitCapped = await submit('198.51.100.7', 9)
    assert.equal(waitCapped.status, 503)
    assert.equal((await waitCapped.json()).kind, 'busy')
    releases.splice(0).forEach(release => release())
    assert.equal((await slow).status, 200)
    assert.equal((await slowSecond).status, 200)
    assert.equal(executions, 6)
  } finally {
    releases.forEach(release => release())
    server.close()
    await once(server, 'close')
  }
})

test('every 429 carries Retry-After', async () => {
  let now = 1_000
  const { server, base } = await serve({
    address, async relay() { return { transactionHash: field(410), gasUsed: 100, gasLimit: 130 } },
  }, 1, 300, policy(), { clock: () => now, maxCachedRequests: 2, completedCacheTtlMs: 120_000 })
  const submit = (ip: string, nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    assert.equal((await submit('198.51.100.1', 2)).status, 200)
    now += 20_000
    const perMinute = await submit('198.51.100.1', 3)
    assert.equal(perMinute.status, 429)
    assert.equal(perMinute.headers.get('retry-after'), '40', 'until the oldest counted request leaves the window')
    assert.equal((await submit('198.51.100.2', 4)).status, 200)
    const cacheFull = await submit('198.51.100.3', 5)
    assert.equal(cacheFull.status, 429)
    assert.equal(cacheFull.headers.get('retry-after'), '100', 'until the first settled outcome expires')
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('the preflight pool bounds concurrency and serves waiting clients round-robin', async () => {
  const pool = createFairPool(1)
  const order: string[] = []
  let active = 0, peak = 0
  const gates = new Map<string, () => void>()
  const job = (name: string) => () => new Promise<string>(resolve => {
    order.push(name)
    active++
    peak = Math.max(peak, active)
    gates.set(name, () => { active--; resolve(name) })
  })
  const results = [pool.run('a', job('a1')), pool.run('a', job('a2')), pool.run('a', job('a3')), pool.run('b', job('b1'))]
  assert.deepEqual(pool.stats(), { active: 1, waiting: 3 })
  for (const name of ['a1', 'a2', 'b1', 'a3']) {
    await eventually(() => gates.has(name))
    gates.get(name)!()
  }
  assert.deepEqual(await Promise.all(results), ['a1', 'a2', 'a3', 'b1'])
  assert.deepEqual(order, ['a1', 'a2', 'b1', 'a3'], 'client b is served before a third job of client a')
  assert.equal(peak, 1)
  await assert.rejects(pool.run('c', async () => { throw new Error('preflight failed') }), /preflight failed/)
  assert.deepEqual(pool.stats(), { active: 0, waiting: 0 })
})

test('invalid proofs are rejected in preflight and never reach the signer queue', async () => {
  let relays = 0, preflights = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() { relays++; return { transactionHash: field(420), gasUsed: 100, gasLimit: 130 } },
    async preflight(messages) {
      preflights++
      const body = Object.values(messages[0])[0] as { nullifier: string }
      if (body.nullifier === field(2)) throw new V2RelayPreflightError(new Error('failed to execute message; message index: 0: invalid proof: execute wasm contract failed'))
      if (body.nullifier === field(3)) throw new V2RelayPreflightError(new Error('merkle root is not in the retained root history'))
    },
  }
  const { server, base } = await serve(executor)
  const submit = (nullifier: number) => post(`${base}/relay`, { relayer_address: address, msg: withdrawal(nullifier) })
  try {
    const invalid = await submit(2)
    assert.equal(invalid.status, 422)
    assert.deepEqual(await invalid.json(), {
      error: 'The relay preflight failed. No transaction was submitted.', code: 'RELAY_REJECTED', reason: 'invalid proof',
    })
    const stale = await submit(3)
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).code, 'STALE_ROOT')
    assert.equal(relays, 0, 'nothing reached the signer queue')
    assert.equal((await submit(4)).status, 200)
    assert.equal((await submit(2)).status, 422, 'a rejected note is released, not reserved')
    assert.deepEqual([preflights, relays], [4, 1])
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('preflight backlog counts by pass rate; a full signer queue after preflight is busy and refunds the rate', async () => {
  const releases: Array<() => void> = []
  let unfinished = 0, relays = 0, honestInPreflight = 0
  let preflightGate: Promise<void> = Promise.resolve()
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      relays++
      unfinished++
      await new Promise<void>(resolve => releases.push(resolve))
      unfinished--
      return { transactionHash: field(430 + relays), gasUsed: 100, gasLimit: 130 }
    },
    async preflight(messages) {
      const body = Object.values(messages[0])[0] as { nullifier: string }
      if (Number.parseInt(body.nullifier, 16) >= 900) throw new V2RelayPreflightError(new Error('invalid proof'))
      honestInPreflight++
      await preflightGate
    },
    load: () => ({ queued: unfinished, slotMs: 1_000 }),
  }
  const { server, base } = await serve(executor, 1, 300, policy(), { maxQueueDepth: 2 })
  const submit = (ip: string, nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  const settle = async (ip: string, nullifier: number) => {
    const response = await submit(ip, nullifier)
    return { ip, status: response.status, body: await response.json() }
  }
  try {
    // Twenty invalid proofs pull the smoothed pass rate far below one.
    for (let index = 0; index < 20; index++) assert.equal((await submit(`203.0.113.${index}`, 900 + index)).status, 422)
    let openGate: () => void = () => undefined
    preflightGate = new Promise<void>(resolve => { openGate = resolve })
    const settled: Array<{ ip: string; status: number; body: Record<string, unknown> }> = []
    const honest = [['198.51.100.1', 2], ['198.51.100.2', 3], ['198.51.100.3', 4]] as const
    const pending = honest.map(([ip, nullifier]) => settle(ip, nullifier).then(result => { settled.push(result); return result }))
    // All three were admitted into preflight: invalid proofs barely count.
    await eventually(() => honestInPreflight >= 3)
    openGate()
    await eventually(() => settled.length >= 1)
    // Two fit the two-request signer queue; the guard refuses the third.
    const [refused] = settled
    assert.equal(refused.status, 503)
    assert.deepEqual(refused.body, {
      error: 'Relayer is busy. No transaction was submitted.', code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'busy',
    })
    assert.equal(relays, 2)
    releases.splice(0).forEach(release => release())
    const results = await Promise.all(pending)
    assert.deepEqual(results.map(result => result.status).sort(), [200, 200, 503])
    // One request per minute per client, yet the refused client is admitted:
    // the busy answer returned its rate allowance and released its note.
    const retried = submit(refused.ip, honest.find(([ip]) => ip === refused.ip)![1])
    await eventually(() => releases.length >= 1)
    releases.splice(0).forEach(release => release())
    assert.equal((await retried).status, 200)
    assert.equal(relays, 3)
  } finally {
    releases.splice(0).forEach(release => release())
    server.close()
    await once(server, 'close')
  }
})

test('several signers: routing by relayer_address, separate queues, shared note guards', async () => {
  const second = toBech32('thor', new Uint8Array(20).fill(8))
  const ran: string[] = []
  const releases: Array<() => void> = []
  const unfinished = new Map<string, number>()
  const signer = (name: string, signerAddress: string, lookups: string[]): V2RelayExecutor => ({
    address: signerAddress,
    async relay(message) {
      ran.push(name)
      unfinished.set(name, (unfinished.get(name) ?? 0) + 1)
      const body = Object.values(message)[0] as { nullifier?: string }
      if (body.nullifier === field(66)) {
        unfinished.set(name, unfinished.get(name)! - 1)
        throw new V2RelayOutcomeUnknownError(field(660))
      }
      await new Promise<void>(resolve => releases.push(resolve))
      unfinished.set(name, unfinished.get(name)! - 1)
      return { transactionHash: field(600 + ran.length), gasUsed: 100, gasLimit: 130 }
    },
    async lookup() { return { status: 'absent', height: 1_000 } },
    async nullifiersUnspent() { lookups.push(name); return 'unavailable' },
    async height() { return 1_000 },
    load: () => ({ queued: unfinished.get(name) ?? 0, slotMs: 7_000 }),
  })
  const lookups: string[] = []
  const primary = signer('primary', address, lookups)
  const extra = signer('extra', second, lookups)
  const { server, base } = await serve(primary, 30, 300,
    { ...policy(), sponsoredActions: new Set(['register_control']), registrationMaxFee: { denom: 'rune', amount: '1' } },
    { additionalExecutors: [extra], maxQueueDepth: 1, unknownSweepMs: 5, readRegistrationFee: async () => ({ denom: 'rune', amount: '1' }) })
  const submit = (relayer: string, msg: unknown, ip: string) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: relayer, msg }),
  })
  const until = (condition: () => boolean) => eventually(condition)
  try {
    const metadata = await fetch(`${base}/relayer`).then(response => response.json())
    assert.equal(metadata.relayer_address, address, 'old clients keep the primary')
    assert.equal(metadata.registration_sponsor_address, address)
    assert.deepEqual(metadata.relayers, [
      { address, available: true, estimated_wait_seconds: 0 },
      { address: second, available: true, estimated_wait_seconds: 0 },
    ])
    const onExtra = submit(second, withdrawal(2), '198.51.100.1')
    await until(() => ran.length === 1)
    assert.deepEqual(ran, ['extra'])
    const loaded = await fetch(`${base}/relayer`).then(response => response.json())
    assert.deepEqual(loaded.relayers[1], { address: second, available: false, estimated_wait_seconds: 7 })
    const extraBusy = await submit(second, withdrawal(3), '198.51.100.2')
    assert.equal(extraBusy.status, 503, 'the extra signer queue is full')
    const onPrimary = submit(address, withdrawal(4), '198.51.100.3')
    await until(() => ran.length === 2)
    assert.deepEqual(ran, ['extra', 'primary'], 'the primary queue is independent')
    const sameNote = await submit(address, withdrawal(2), '198.51.100.4')
    assert.equal(sameNote.status, 409, 'a note reserved on one signer is guarded on every signer')
    assert.equal((await sameNote.json()).code, 'RELAY_CONFLICT')
    assert.equal((await submit(toBech32('thor', new Uint8Array(20).fill(9)), withdrawal(5), '198.51.100.5')).status, 400)
    const registration = { register_control: {
      commitment: field(5), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof: '1'.repeat(512),
    } }
    assert.equal((await submit(second, registration, '198.51.100.6')).status, 400, 'only the primary sponsors registration')
    releases.splice(0).forEach(release => release())
    assert.equal((await onExtra).status, 200)
    assert.equal((await onPrimary).status, 200)
    // An unknown outcome on the extra signer is settled through that signer.
    assert.equal((await submit(second, withdrawal(66), '198.51.100.7')).status, 202)
    await until(() => lookups.length > 0)
    assert.deepEqual([...new Set(lookups)], ['extra'])
  } finally {
    releases.splice(0).forEach(release => release())
    server.close()
    await once(server, 'close')
  }
})

test('a single signer publishes exactly the previous metadata fields', async () => {
  const { server, base } = await serve({ address, async relay() { return { transactionHash: field(700), gasUsed: 1, gasLimit: 2 } } })
  try {
    const metadata = await fetch(`${base}/relayer`).then(response => response.json())
    assert.deepEqual(Object.keys(metadata).sort(), [
      'call_relayer_fee_caps', 'chain_id', 'max_calls', 'max_message_bytes', 'minimum_fees', 'proxy_contract',
      'relayer_address', 'sponsored_actions', 'version',
    ])
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('review D: a refused re-send after a lost response is unknown with the first hash; the note stays reserved', async context => {
  const broadcasts: Array<{ hash: string; nullifier: string }> = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 }, async simulate() { return 100 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, messages: Array<{ value: { msg: Uint8Array } }>) {
      return TxRaw.fromPartial({ bodyBytes: messages[0].value.msg, authInfoBytes: new Uint8Array([4]), signatures: [new Uint8Array([5])] })
    },
    async broadcastTx(bytes: Uint8Array) {
      const hash = createHash('sha256').update(bytes).digest('hex').toUpperCase()
      broadcasts.push({ hash, nullifier: JSON.parse(fromUtf8(TxRaw.decode(bytes).bodyBytes)).withdraw.nullifier })
      if (broadcasts.length === 1) throw new Error('Bad status on response: 504')
      if (broadcasts.length === 2) throw new Error('{"code":-32603,"message":"Internal error","data":"mempool is full: number of txs 5000 (max: 5000)"}')
      return { transactionHash: hash, code: 0, height: 124 }
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({
    rpc: 'https://rpc.example', proxyContract: address, prefix: 'thor', gasPrice: '0rune',
    chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1', resendDelaysMs: [1, 1],
  })
  const { server, base } = await serve(executor)
  const submit = (msg: unknown) => post(`${base}/relay`, { relayer_address: executor.address, msg })
  try {
    const first = await submit(withdrawal())
    assert.equal(first.status, 202)
    const body = await first.json()
    assert.equal(body.code, 'RELAY_OUTCOME_UNKNOWN')
    assert.equal(body.transaction_hash, broadcasts[0].hash, 'the first, possibly pending, transaction')
    const otherProof = withdrawal()
    otherProof.withdraw.root = field(9)
    const second = await submit(otherProof)
    assert.equal(second.status, 409)
    assert.equal((await second.json()).code, 'RELAY_CONFLICT')
    assert.deepEqual(broadcasts.map(entry => entry.hash), [broadcasts[0].hash, broadcasts[0].hash],
      'only the identical first transaction was ever sent')
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a request that cannot start preflight in time is busy, with its note and rate allowance released', async () => {
  let release: () => void = () => undefined
  let preflights = 0, relays = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() { relays++; return { transactionHash: field(800 + relays), gasUsed: 100, gasLimit: 130 } },
    async preflight() {
      preflights++
      if (preflights === 1) await new Promise<void>(resolve => { release = resolve })
    },
  }
  const { server, base } = await serve(executor, 1, 300, policy(), { preflightConcurrency: 1, preflightMaxWaitMs: 100 })
  const submit = (ip: string, nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    const blocking = submit('198.51.100.1', 2)
    await eventually(() => preflights === 1)
    const waited = await submit('198.51.100.2', 3)
    assert.equal(waited.status, 503)
    const retryAfter = Number(waited.headers.get('retry-after'))
    assert(Number.isInteger(retryAfter) && retryAfter >= 2 && retryAfter <= 60)
    assert.deepEqual(await waited.json(), {
      error: 'Relayer is busy. No transaction was submitted.', code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'busy',
    })
    assert.equal(preflights, 1, 'the timed-out request never ran its preflight')
    release()
    assert.equal((await blocking).status, 200)
    // One request per minute per client: the busy answer refunded it, and the
    // same note is free again.
    assert.equal((await submit('198.51.100.2', 3)).status, 200)
    assert.equal(relays, 2)
  } finally {
    release()
    server.close()
    await once(server, 'close')
  }
})

// ---- Fee policy (ported from the K relayer work, Codex backend relayApi.test.ts) ----

/** A deployment whose attested config has a fee policy accepts the field. */
const feePolicy = (sponsoredActions: V2RelayPolicy['sponsoredActions'] = new Set(['withdraw'])): V2RelayPolicy => ({
  ...policy(), sponsoredActions, feeAuthorization: true,
})
/** Under the one fee rule a withdrawal is sponsored and carries no relayer fee. */
const freeWithdrawal = () => ({ withdraw: { ...withdrawal().withdraw, relayer_fee: '0' } })
/** A one-rule fee policy as the attested config reads (feePolicy.ts). */
const oneRule = (version: number, bps: number): V2ProtocolFeePolicy => ({
  policy_version: version, protocol_fee_bps: bps, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: address,
})

test('fee metadata reads current policy and never falls back to startup data on failure', async () => {
  let version = 0, unavailable = false
  const { server, base } = await serve({ address, async relay() { assert.fail('Metadata must not relay') } },
    30, 300, policy(), { readProtocolFeePolicy: async () => {
      if (unavailable) throw new Error('RPC unavailable')
      return oneRule(version, version ? 25 : 15)
    } })
  try {
    const initial = await fetch(`${base}/relayer`)
    assert.equal(initial.headers.get('cache-control'), 'no-store')
    assert.deepEqual((await initial.json()).protocol_fee_policy, oneRule(0, 15))
    version = 1
    assert.deepEqual((await fetch(`${base}/relayer`).then(result => result.json())).protocol_fee_policy, oneRule(1, 25))
    unavailable = true
    assert.equal((await fetch(`${base}/relayer`)).status, 503)
  } finally { server.close(); await once(server, 'close') }
})

test('stale fee preflight releases the note but preserves successful outcome replay after updates', async () => {
  const received: unknown[] = []
  let expectedVersion = 1
  const executor: V2RelayExecutor = { address, async relay(message) {
    received.push(structuredClone(message))
    const auth = (message.withdraw as Record<string, unknown>).fee_authorization as { policy_version: number }
    if (auth.policy_version !== expectedVersion) throw new V2FeePolicyMismatchError()
    return { transactionHash: field(101), gasUsed: 100, gasLimit: 130 }
  } }
  const { server, base } = await serve(executor, 30, 300, feePolicy())
  const stale = { withdraw: { ...freeWithdrawal().withdraw, fee_authorization: { policy_version: 0, protocol_fee_bps: 15 } } }
  const current = { withdraw: { ...freeWithdrawal().withdraw, fee_authorization: { policy_version: 1, protocol_fee_bps: 25 } } }
  const submit = (msg: unknown) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    const rejected = await submit(stale)
    assert.equal(rejected.status, 409)
    const rejection = await rejected.json()
    assert.equal(rejection.code, 'STALE_FEE_POLICY')
    assert.equal(rejection.transaction_hash, undefined)
    assert.deepEqual(received, [stale])
    assert.equal((await submit(current)).status, 200)
    expectedVersion = 2
    assert.equal((await submit(current)).status, 200)
    assert.deepEqual(received, [stale, current])
  } finally { server.close(); await once(server, 'close') }
})

test('a fee update cannot convert an unknown submission into permission to resubmit', async () => {
  let calls = 0
  const executor: V2RelayExecutor = { address, async relay() {
    calls++
    if (calls > 1) throw new V2FeePolicyMismatchError()
    throw new V2RelayOutcomeUnknownError(field(102))
  } }
  const { server, base } = await serve(executor, 30, 300, feePolicy())
  const original = { withdraw: { ...freeWithdrawal().withdraw, fee_authorization: { policy_version: 0, protocol_fee_bps: 15 } } }
  const repriced = { withdraw: { ...freeWithdrawal().withdraw, fee_authorization: { policy_version: 1, protocol_fee_bps: 25 } } }
  const submit = (msg: unknown) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    assert.equal((await submit(original)).status, 202)
    const replay = await submit(original)
    assert.equal(replay.status, 202)
    assert.equal((await replay.json()).transaction_hash, field(102))
    const conflict = await submit(repriced)
    assert.equal(conflict.status, 409)
    assert.equal((await conflict.json()).code, 'RELAY_CONFLICT')
    assert.equal(calls, 1)
  } finally { server.close(); await once(server, 'close') }
})

test('fee activation racing with simulation reports a safe fee-review rejection', async () => {
  const { server, base } = await serve({ address, async relay() {
    throw new V2RelayPreflightError(new Error(
      'chain simulation: protocol fee authorization is missing or out of date; refresh the fee quote',
    ))
  } })
  try {
    const response = await fetch(`${base}/relay`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayer_address: address, msg: withdrawal() }),
    })
    assert.equal(response.status, 409)
    const result = await response.json()
    assert.equal(result.code, 'STALE_FEE_POLICY')
    assert.equal(result.transaction_hash, undefined)
    assert.equal(result.error, new V2FeePolicyMismatchError().message)
  } finally { server.close(); await once(server, 'close') }
})

// ---- Fee policy: relayer-bundle additions (preflight pool, bundles, legacy) ----

test('a stale fee policy found in the preflight pool never reaches the signer queue and frees the note', async () => {
  let relays = 0, preflights = 0, stale = true
  const metrics = createRelayMetrics()
  const executor: V2RelayExecutor = {
    address,
    async relay() { relays++; return { transactionHash: field(430), gasUsed: 100, gasLimit: 130 } },
    async preflight() {
      preflights++
      if (stale) throw new V2FeePolicyMismatchError()
    },
  }
  const { server, base } = await serve(executor, 30, 300, feePolicy(), { metrics })
  const message = { withdraw: { ...freeWithdrawal().withdraw, fee_authorization: { policy_version: 1, protocol_fee_bps: 15 } } }
  try {
    const rejected = await post(`${base}/relay`, { relayer_address: address, msg: message })
    assert.equal(rejected.status, 409)
    assert.deepEqual(await rejected.json(), { error: new V2FeePolicyMismatchError().message, code: 'STALE_FEE_POLICY' })
    assert.equal(relays, 0)
    stale = false
    // The identical request is not replayed from a cache: it is checked again.
    assert.equal((await post(`${base}/relay`, { relayer_address: address, msg: message })).status, 200)
    assert.deepEqual([preflights, relays], [2, 1])
    assert.equal(metrics.flush().counters['relay.outcome.stale_fee_policy'], 1)
  } finally { server.close(); await once(server, 'close') }
})

test('a legacy relayer rejects fee authorization with the previous 400 and never reads a fee policy', async () => {
  let executions = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() { executions++; return { transactionHash: field(433), gasUsed: 1, gasLimit: 2 } },
    async relayBundle() { executions++; return { transactionHash: field(434), gasUsed: 1, gasLimit: 2 } },
  }
  const { server, base } = await serve(executor, 30, 300, bundlePolicy())
  const authorization = { policy_version: 0, protocol_fee_bps: 15 }
  try {
    for (const [path, body] of [
      ['/relay', { relayer_address: address, msg: { withdraw: { ...withdrawal().withdraw, fee_authorization: authorization } } }],
      ['/relay', { relayer_address: address, msg: { call_subwallet: { ...subCallMessage().call_subwallet, fee_authorization: authorization } } }],
      ['/relay-bundle', { relayer_address: address, msgs: [
        { transfer_to_subwallet: { ...fundingMessage().transfer_to_subwallet, fee_authorization: authorization } }, subCallMessage(),
      ] }],
    ] as const) {
      const response = await post(`${base}${path}`, body)
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), { error: 'Invalid relay request' })
    }
    assert.equal(executions, 0)
    // A legacy executor's chain rejection is never a fee change.
    const legacy: V2RelayExecutor = { address, async relay() {
      throw new V2RelayPreflightError(new Error('failed to execute message; message index: 0: protocol fee authorization is missing or out of date; refresh the fee quote: execute wasm contract failed'), false)
    } }
    const other = await serve(legacy)
    try {
      const response = await post(`${other.base}/relay`, { relayer_address: address, msg: withdrawal() })
      assert.equal(response.status, 422)
      assert.equal((await response.json()).code, 'RELAY_REJECTED')
    } finally { other.server.close(); await once(other.server, 'close') }
  } finally { server.close(); await once(server, 'close') }
})

test('fee-aware metadata errors after the policy read are answered by Express, never an unhandled rejection', async () => {
  const broken: V2RelayExecutor = { address: toBech32('thor', new Uint8Array(20).fill(2)), async relay() { throw new Error('unused') },
    load() { throw new Error('load failed') } }
  const reader: V2FeePolicyReader = async () => oneRule(0, 15)
  const { server, base } = await serve({ address, async relay() { throw new Error('unused') } }, 30, 300, policy(), {
    additionalExecutors: [broken], readProtocolFeePolicy: reader,
  })
  try {
    assert.equal((await fetch(`${base}/relayer`)).status, 500)
  } finally { server.close(); await once(server, 'close') }
})

test('reason trimming stays fast on huge chain error text and still finds the reason', () => {
  const huge = 1_000_000
  for (const text of [
    `failed to execute message ${'['.repeat(huge)}`,
    `rpc error ${'desc = '.repeat(huge / 7)}`,
    `failed to execute message; ${'message index: 1: '.repeat(huge / 18)}`,
  ]) {
    const started = process.hrtime.bigint()
    const reason = preflightReason(text)
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
    // Uncapped, the first input alone takes minutes (about 1.9 s at 60,000 characters).
    assert(elapsedMs < 250, `took ${elapsedMs} ms`)
    assert(reason === undefined || reason.length <= 200)
  }
  assert.equal(preflightReason('Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 0: ' +
    `Invalid proof: execute wasm contract failed [CosmWasm/wasmd@v0.54.0/x/wasm/keeper/keeper.go:449] ${' ['.repeat(huge)}`), 'Invalid proof')
})

test('a client is an IPv4 address (mapped forms included) or an IPv6 /64', () => {
  assert.equal(clientAddressBucket('203.0.113.7'), '203.0.113.7')
  assert.equal(clientAddressBucket('::ffff:203.0.113.7'), '203.0.113.7')
  assert.equal(clientAddressBucket('::FFFF:cb00:7107'), '203.0.113.7')
  assert.equal(clientAddressBucket('2001:db8:1:2::5'), '2001:db8:1:2::/64')
  assert.equal(clientAddressBucket('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64')
  assert.equal(clientAddressBucket('2001:db8:1:2:3:4:192.0.2.1'), '2001:db8:1:2::/64')
  assert.notEqual(clientAddressBucket('2001:db8:1:3::5'), clientAddressBucket('2001:db8:1:2::5'))
  assert.equal(clientAddressBucket('fe80::1%eth0'), 'fe80:0:0:0::/64')
  assert.equal(clientAddressBucket('::'), '0:0:0:0::/64')
  assert.equal(clientAddressBucket('unknown'), 'unknown')
})

test('the daily registration allowance keeps only salted hashes and starts a new salt and table each UTC day', () => {
  let now = Date.UTC(2026, 8, 26, 23, 59, 0)
  const salts: Buffer[] = []
  const allowance = createDailyClientAllowance({
    perDay: 3, maxClients: 2, clock: () => now,
    random: size => { const salt = randomBytes(size); salts.push(salt); return salt },
  })
  const ip = '203.0.113.7'
  assert.equal(allowance.refusal(ip), undefined)
  allowance.take(ip)
  assert.equal(salts.length, 1)
  assert.equal(salts[0].length, 32)
  const firstKey = createHmac('sha256', salts[0]).update(ip).digest('base64')
  assert.deepEqual(allowance.clientHashes(), [firstKey], 'HMAC-SHA256(daily salt, address) is the only key')
  for (const key of allowance.clientHashes()) {
    assert(!key.includes(ip) && !key.includes('203.0.113'))
    assert.notEqual(key, createHash('sha256').update(ip).digest('base64'), 'never an unsalted hash')
  }
  allowance.take(ip)
  allowance.take('::ffff:203.0.113.7')
  assert.deepEqual(allowance.clientHashes(), [firstKey], 'the IPv4-mapped form is the same client')
  assert.deepEqual(allowance.refusal(ip), { reason: 'spent', retryAfterSeconds: 60 })

  // A give-back returns one count, once.
  const giveBack = allowance.take('198.51.100.9')
  assert.equal(allowance.size(), 2)
  assert.deepEqual(allowance.refusal('198.51.100.10'), { reason: 'full', retryAfterSeconds: 60 }, 'a full table takes no new client')
  assert.equal(allowance.refusal(ip)?.reason, 'spent')
  giveBack()
  giveBack()
  assert.equal(allowance.size(), 1)
  assert.equal(allowance.refusal('198.51.100.10'), undefined)
  const lateGiveBack = allowance.take('198.51.100.10')

  // The next UTC day: a new salt, the old one overwritten, an empty table.
  now = Date.UTC(2026, 8, 27, 0, 0, 1)
  assert.equal(allowance.refusal(ip), undefined)
  assert.equal(salts.length, 2)
  assert(salts[0].every(byte => byte === 0), 'the previous salt is overwritten')
  assert.equal(allowance.size(), 0)
  allowance.take(ip)
  lateGiveBack()
  assert.equal(allowance.size(), 1, "yesterday's give-back leaves today's table alone")
  assert.equal(allowance.clientHashes()[0], createHmac('sha256', salts[1]).update(ip).digest('base64'))
  assert.notEqual(allowance.clientHashes()[0], firstKey, 'the same client is unlinkable across days')

  // Without traffic the periodic rollover still drops the day's table.
  now = Date.UTC(2026, 8, 28, 0, 0, 1)
  allowance.rollover()
  assert.equal(allowance.size(), 0)
  assert.equal(salts.length, 3)
  assert(salts[1].every(byte => byte === 0))

  for (const perDay of [0, 10_001, 1.5]) assert.throws(() => createDailyClientAllowance({ perDay }), /Invalid daily client allowance/)
  assert.throws(() => createDailyClientAllowance({ perDay: 3, maxClients: 0 }), /Invalid daily client allowance/)
})

const sponsoredPolicy = (): V2RelayPolicy => ({
  ...policy(), sponsoredActions: new Set(['register_control']), registrationMaxFee: { denom: 'rune', amount: '1' },
})
const registrationOf = (commitment: number) => ({ register_control: {
  commitment: field(commitment), encrypted_note: Buffer.from('encrypted note').toString('base64'), proof: '1'.repeat(512),
} })

test('a client starts three sponsored registrations per UTC day; the fourth is refused until tomorrow', async () => {
  let now = Date.UTC(2026, 8, 26, 22, 0, 0)
  let calls = 0
  const executor: V2RelayExecutor = {
    address, async relay() { calls++; return { transactionHash: field(800 + calls), gasUsed: 100, gasLimit: 130 } },
  }
  const metrics = createRelayMetrics()
  const { server, base } = await serve(executor, 4, 300, sponsoredPolicy(), { clock: () => now, metrics })
  const submit = (msg: unknown, ip: string) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg }),
  })
  const client = '198.51.100.20'
  try {
    for (const commitment of [1, 2, 3]) assert.equal((await submit(registrationOf(commitment), client)).status, 200)
    const limited = await submit(registrationOf(4), client)
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '7200', 'seconds until the next UTC day')
    assert.deepEqual(await limited.json(), { error: REGISTRATION_LIMIT_ERROR, code: 'REGISTRATION_LIMIT' })
    assert.equal(REGISTRATION_LIMIT_ERROR, 'Too many account creations from this connection today. Try again tomorrow.')
    assert.equal(calls, 3, 'nothing was submitted')
    assert.equal((await submit(registrationOf(4), '::ffff:198.51.100.20')).status, 429, 'the IPv4-mapped form is the same client')
    // An exact replay of an admitted registration is still answered.
    assert.deepEqual(await (await submit(registrationOf(1), client)).json(), { ok: true, transaction_hash: field(801).toUpperCase() })
    // Other relays are unaffected; the refusals did not use the four-per-minute allowance either.
    assert.equal((await submit(withdrawal(2), client)).status, 200)
    assert.equal((await submit(withdrawal(3), client)).status, 429, 'the per-minute limit is unchanged')
    // The refused registration reserved nothing: another client may send it.
    assert.equal((await submit(registrationOf(4), '198.51.100.21')).status, 200)

    // One IPv6 /64 is one client; the next /64 is another.
    for (const suffix of [1, 2, 3]) {
      assert.equal((await submit(registrationOf(10 + suffix), `2001:db8:5:6::${suffix}`)).status, 200)
    }
    assert.equal((await submit(registrationOf(20), '2001:db8:5:6:ffff::9')).status, 429)
    assert.equal((await submit(registrationOf(20), '2001:db8:5:7::1')).status, 200)
    assert.equal(metrics.flush().gauges['relay.registration_clients_today'], 4)
    for (const nullifier of [30, 31, 32]) assert.equal((await submit(withdrawal(nullifier), '198.51.100.22')).status, 200)
    assert.equal(metrics.flush().gauges['relay.registration_clients_today'], 4, 'other relays never enter the table')

    // The next UTC day starts afresh.
    now = Date.UTC(2026, 8, 27, 0, 0, 1)
    assert.equal((await submit(registrationOf(5), client)).status, 200)
    assert.equal(metrics.flush().gauges['relay.registration_clients_today'], 1)
    assert.equal(calls, 13)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a registration counts at admission; it is given back when the relayer or the whole network could not act', async () => {
  const outcomes: Array<() => Error> = []
  let calls = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      calls++
      const failure = outcomes.shift()
      if (failure) throw failure()
      return { transactionHash: field(900 + calls), gasUsed: 100, gasLimit: 130 }
    },
    async reconcile() { return undefined },
  }
  const { server, base } = await serve(executor, 30, 300, sponsoredPolicy())
  const submit = (commitment: number, ip: string) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: registrationOf(commitment) }),
  })
  try {
    // Nothing judged or journaled: an empty sponsor, the gas policy,
    // preflight failures without a chain reason (timeouts, outages, gate),
    // and a network-wide halt (the live chain's answer while THORChain
    // pauses contracts).
    outcomes.push(
      () => new V2RegistrationSponsorUnavailableError(),
      () => new V2RelayGasPolicyError(),
      () => new V2RelayPreflightError(new Error('Relay read timed out')),
      () => new V2RelayPreflightError(new Error('fetch failed')),
      () => new V2RelayPreflightError(new Error('Query failed with (6): rpc error: code = Unknown desc = failed to execute ' +
        'message; message index: 0: wasm halted: unauthorized')),
    )
    const given = '198.51.100.30'
    assert.equal((await submit(1, given)).status, 503)
    assert.equal((await submit(2, given)).status, 422)
    const timedOut = await submit(3, given)
    assert.equal(timedOut.status, 422)
    assert.equal((await timedOut.json()).reason, undefined)
    assert.equal((await submit(4, given)).status, 422)
    const halted = await submit(9, given)
    assert.equal(halted.status, 422)
    assert.equal((await halted.json()).reason, 'wasm halted: unauthorized', 'the client still learns why')
    for (const commitment of [5, 6, 7]) assert.equal((await submit(commitment, given)).status, 200)
    assert.equal((await submit(8, given)).status, 429)

    // Chain judgments and journaled attempts count: an invalid proof, a node
    // refusal, an on-chain failure and an unknown outcome.
    outcomes.push(
      () => new V2RelayPreflightError(new Error('Query failed with (6): rpc error: code = Unknown desc = failed to execute ' +
        'message; message index: 0: Invalid proof: execute wasm contract failed')),
      () => new V2RelayNotAcceptedError('mempool_full'),
      () => new V2RelayTransactionFailedError(field(99), 5),
    )
    const counted = '198.51.100.31'
    const rejected = await submit(11, counted)
    assert.equal(rejected.status, 422)
    assert.equal((await rejected.json()).reason, 'Invalid proof')
    assert.equal((await submit(12, counted)).status, 503)
    assert.equal((await submit(13, counted)).status, 422)
    assert.equal((await submit(14, counted)).status, 429)
    outcomes.push(() => new V2RelayOutcomeUnknownError(field(98)))
    const unknown = '198.51.100.32'
    assert.equal((await submit(21, unknown)).status, 202)
    assert.equal((await submit(21, unknown)).status, 202, 'a status replay is not a new registration')
    assert.equal((await submit(22, unknown)).status, 200)
    assert.equal((await submit(23, unknown)).status, 200)
    assert.equal((await submit(24, unknown)).status, 429)
    assert.equal(calls, 5 + 3 + 3 + 3)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('the per-client registration limit is configurable and validated', async () => {
  let calls = 0
  const executor: V2RelayExecutor = {
    address, async relay() { calls++; return { transactionHash: field(950 + calls), gasUsed: 100, gasLimit: 130 } },
  }
  const { server, base } = await serve(executor, 30, 300, sponsoredPolicy(), { registrationsPerClientPerDay: 1 })
  const submit = (commitment: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.40' },
    body: JSON.stringify({ relayer_address: address, msg: registrationOf(commitment) }),
  })
  try {
    assert.equal((await submit(1)).status, 200)
    assert.equal((await submit(2)).status, 429)
    assert.equal(calls, 1)
  } finally {
    server.close()
    await once(server, 'close')
  }
  for (const registrationsPerClientPerDay of [0, 10_001]) {
    assert.throws(() => createV2RelayRouter({
      executor, policy: sponsoredPolicy(), chainId: 'thorchain-1', proxyContract: address,
      requestsPerMinute: 30, globalRequestsPerMinute: 300, registrationsPerClientPerDay,
    }), /Invalid daily client allowance/)
  }
})

test('a full registration table refuses new clients as a sponsor outage, never known ones', async () => {
  let calls = 0
  const executor: V2RelayExecutor = {
    address, async relay() { calls++; return { transactionHash: field(970 + calls), gasUsed: 100, gasLimit: 130 } },
  }
  const { server, base } = await serve(executor, 30, 300, sponsoredPolicy(), { maxRegistrationClients: 1 })
  const submit = (commitment: number, ip: string) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: registrationOf(commitment) }),
  })
  try {
    assert.equal((await submit(1, '198.51.100.50')).status, 200)
    const full = await submit(2, '198.51.100.51')
    assert.equal(full.status, 503)
    assert.deepEqual(await full.json(), {
      error: 'Account creation is temporarily unavailable. Please try again.', code: 'REGISTRATION_SPONSOR_UNAVAILABLE',
    })
    assert(Number(full.headers.get('retry-after')) >= 1)
    assert.equal((await submit(3, '198.51.100.50')).status, 200)
    assert.equal(calls, 2)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

// --- client identity (audit: rate-limit-client-key-raw-ip-no-subnet-bucket, client-ip-retention) ----

/** Every key any Map is given while `work` runs: no client address may be one of them. */
const mapKeysDuring = async <T>(work: () => Promise<T>): Promise<{ result: T; keys: unknown[] }> => {
  const keys: unknown[] = []
  const original = Map.prototype.set
  Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    keys.push(key)
    return original.call(this, key, value)
  }
  try { return { result: await work(), keys } } finally { Map.prototype.set = original }
}

test('one IPv6 /64 is one client for the relay rate limit, backpressure and the preflight pool', async () => {
  let relayed = 0
  let release: () => void = () => undefined
  let gate: Promise<void> | undefined
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      relayed++
      if (gate) await gate
      return { transactionHash: field(1_200 + relayed), gasUsed: 100, gasLimit: 130 }
    },
  }
  const { server, base } = await serve(executor, 3, 300, policy(), { maxPendingPerClient: 2 })
  const submit = (ip: string, nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    // Four addresses of one /64: the per-client allowance (3 a minute) binds.
    const statuses: number[] = []
    for (let suffix = 1; suffix <= 4; suffix++) statuses.push((await submit(`2001:db8:1:2::${suffix}`, 100 + suffix)).status)
    assert.deepEqual(statuses, [200, 200, 200, 429])
    assert.equal((await submit('2001:db8:1:3::1', 110)).status, 200, 'the next /64 is another client')
    // Two unfinished requests per client, whichever of its addresses sends the third.
    gate = new Promise<void>(resolve => { release = resolve })
    const first = submit('2001:db8:7:7::1', 120)
    const second = submit('2001:db8:7:7::2', 121)
    await eventually(() => relayed >= 6)
    const third = await submit('2001:db8:7:7:ffff::3', 122)
    assert.equal(third.status, 503)
    assert.equal((await third.json()).kind, 'busy')
    release()
    assert.deepEqual([(await first).status, (await second).status], [200, 200])
  } finally {
    release()
    server.close()
    await once(server, 'close')
  }
})

test('the relay limits keep no client address and forget a client soon after its minute, without traffic', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  let now = 1_000_000
  const metrics = createRelayMetrics()
  const executor: V2RelayExecutor = {
    address, async relay() { return { transactionHash: field(1_300), gasUsed: 100, gasLimit: 130 } },
  }
  const { server, base } = await serve(executor, 30, 300, policy(), { clock: () => now, metrics })
  try {
    const { keys } = await mapKeysDuring(async () => {
      for (const ip of ['203.0.113.77', '2001:db8:4:5::77']) {
        assert.equal((await fetch(`${base}/relay`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
          body: JSON.stringify({ relayer_address: address, msg: withdrawal(ip.length) }),
        })).status, 200)
      }
    })
    assert(!keys.some(key => typeof key === 'string' && /203\.0\.113|2001:db8/.test(key)), 'only keyed hashes')
    assert.equal(metrics.flush().gauges['relay.rate_limited_clients_tracked'], 2)
    now += 61_000
    context.mock.timers.tick(10_000)
    assert.equal(metrics.flush().gauges['relay.rate_limited_clients_tracked'], 0)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

// --- registration allowance per network (audit: clientAddressBucket:registration-allowance-bucket-scope) ---

test('the /64s of one IPv6 /48 share a network allowance; IPv4 addresses and other networks do not', () => {
  assert.equal(clientAddressPrefix('2001:db8:1:2::5'), '2001:db8:1::/48')
  assert.equal(clientAddressPrefix('2001:0DB8:0001:ffff:1:2:3:4'), '2001:db8:1::/48')
  assert.equal(clientAddressPrefix('203.0.113.7'), undefined)
  assert.equal(clientAddressPrefix('::ffff:203.0.113.7'), undefined, 'an IPv4-mapped address is IPv4')
  assert.equal(clientAddressPrefix('unknown'), undefined)
  let now = Date.UTC(2026, 8, 28, 12)
  const allowance = createDailyClientAllowance({ perDay: 2, perNetworkPerDay: 5, clock: () => now })
  const takes: Array<() => void> = []
  for (let n = 0; n < 3; n++) {
    for (let index = 0; index < 2; index++) {
      const client = `2001:db8:9:${n}::${index + 1}`
      if (n === 2 && index === 1) {
        assert.deepEqual(allowance.refusal(client)?.reason, 'network', 'five from the /48 in total')
        continue
      }
      assert.equal(allowance.refusal(client), undefined, client)
      takes.push(allowance.take(client))
    }
  }
  assert.equal(allowance.refusal('2001:db8:9:7::1')?.reason, 'network', 'every /64 of the /48')
  assert.equal(allowance.refusal('2001:db8:a:0::1'), undefined, 'another /48')
  for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
    allowance.take(ip)
    allowance.take(ip)
  }
  assert.equal(allowance.refusal('198.51.100.4'), undefined, 'IPv4 addresses are clients, no network')
  // A give-back returns the network's count too; hashes only, never a prefix.
  takes[0]()
  assert.equal(allowance.refusal('2001:db8:9:7::1'), undefined)
  assert(allowance.networkHashes().every(key => !key.includes('2001') && !key.includes('/48')))
  // A new UTC day empties both tables.
  now += 86_400_000
  assert.equal(allowance.refusal('2001:db8:9:2::9'), undefined)
  assert.equal(allowance.networkHashes().length, 0)
  for (const perNetworkPerDay of [1, 10_001]) {
    assert.throws(() => createDailyClientAllowance({ perDay: 2, perNetworkPerDay }), /Invalid daily client allowance/)
  }
})

test('one routed IPv6 prefix can take at most its network allowance of the sponsor budget, and cannot fill the table', async () => {
  let calls = 0
  let invalidProofs = false
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      calls++
      if (invalidProofs) {
        throw new V2RelayPreflightError(new Error('Query failed with (6): rpc error: code = Unknown desc = failed to execute ' +
          'message; message index: 0: Invalid proof: execute wasm contract failed'))
      }
      return { transactionHash: field(1_400 + calls), gasUsed: 100, gasLimit: 130 }
    },
  }
  const { server, base } = await serve(executor, 30, 300, sponsoredPolicy(), {
    registrationsPerClientPerDay: 5, registrationsPerNetworkPerDay: 20, maxRegistrationClients: 30,
  })
  const submit = (commitment: number, ip: string) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: address, msg: registrationOf(commitment) }),
  })
  try {
    // Five a day from each of eight /64s of one /48: only the network's twenty are sponsored.
    const statuses: number[] = []
    for (let n = 0; n < 8; n++) {
      for (let index = 0; index < 5; index++) statuses.push((await submit(2_000 + n * 5 + index, `2001:db8:0:${n}::1`)).status)
    }
    assert.deepEqual(statuses.filter(status => status === 200).length, 20)
    assert.equal(calls, 20)
    const refused = await submit(2_100, '2001:db8:0:ff::1')
    assert.equal(refused.status, 429)
    assert.deepEqual(await refused.json(), { error: REGISTRATION_NETWORK_LIMIT_ERROR, code: 'REGISTRATION_LIMIT' })
    assert(Number(refused.headers.get('retry-after')) >= 1)
    assert.equal(calls, 20, 'nothing was simulated for the refused ones')
    assert.equal((await submit(2_101, '2001:db8:1:0::1')).status, 200, 'another network is unaffected')
    assert.equal((await submit(2_102, '198.51.100.60')).status, 200)
    // Invalid proofs are charged at admission: a network adds at most its allowance of clients
    // to the table (six are in it now, 30 fit), so another network's 25 /64s cannot fill it.
    invalidProofs = true
    const filling: number[] = []
    for (let n = 0; n < 25; n++) filling.push((await submit(2_200 + n, `2001:db8:2:${n}::1`)).status)
    assert.deepEqual([filling.filter(status => status === 422).length, filling.filter(status => status === 429).length], [20, 5])
    assert.equal(calls, 22 + 20)
    invalidProofs = false
    assert.equal((await submit(2_300, '198.51.100.61')).status, 200, 'the table still takes other clients')
  } finally {
    server.close()
    await once(server, 'close')
  }
})

// --- failed relays (audit: src/v2/relayApi.ts:failed-intent-retired-by-exact-request-only) -----------

const retired = async (response: Response) => {
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: RELAY_INTENT_FAILED_ERROR, code: 'RELAY_INTENT_FAILED' })
}
/** The same statement's proof in another encoding (the node never verifies proofs; (-A, -B, C) in practice). */
const reencoded = <T extends Record<string, Record<string, unknown>>>(message: T): T => {
  const [action, body] = Object.entries(message)[0]
  return { [action]: { ...body, proof: '2'.repeat(512) } } as unknown as T
}

test('a bundle that failed on-chain: neither component is relayed again, alone or re-encoded', async () => {
  let singles = 0
  let bundles = 0
  const executor: V2RelayExecutor = {
    address,
    async relay() { singles++; return { transactionHash: field(1_501), gasUsed: 1, gasLimit: 2 } },
    async relayBundle() { bundles++; throw new V2RelayTransactionFailedError(field(1_500), 5) },
  }
  const { server, base } = await serve(executor, 30, 300, bundlePolicy())
  try {
    const failed = await post(`${base}/relay-bundle`, { msgs: [fundingMessage(41), subCallMessage(42)], relayer_address: address })
    assert.equal(failed.status, 422)
    assert.equal((await failed.json()).code, 'RELAY_REJECTED')
    // Route (b): the funding transfer (or the call) split out of the failed bundle.
    await retired(await post(`${base}/relay`, { msg: fundingMessage(41), relayer_address: address }))
    await retired(await post(`${base}/relay`, { msg: subCallMessage(42), relayer_address: address }))
    // Route (a) for bundles: the same bundle with the call's proof re-encoded.
    await retired(await post(`${base}/relay-bundle`, { msgs: [fundingMessage(41), reencoded(subCallMessage(42))], relayer_address: address }))
    assert.deepEqual([singles, bundles], [0, 1])
    // A new proof (another output, as any fresh proof has) for the same notes is relayed.
    const fresh = fundingMessage(41)
    fresh.transfer_to_subwallet.output_commitment = field(99)
    assert.equal((await post(`${base}/relay`, { msg: fresh, relayer_address: address })).status, 200)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a relay that failed on-chain stays retired: re-encoded, after the outcome cache, and across a restart, until it expires', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-failed-intents-'))
  const journal = join(dir, 'failed-intents.json')
  let now = 1_000_000
  let calls = 0
  let height = 100
  const executor: V2RelayExecutor = {
    address,
    async relay() {
      calls++
      if (calls === 1) throw new V2RelayTransactionFailedError(field(1_600), 5)
      return { transactionHash: field(1_600 + calls), gasUsed: 1, gasLimit: 2 }
    },
    async height() { return height },
  }
  const options = { clock: () => now, failedIntentJournal: journal, unknownSweepMs: 20 }
  const first = await serve(executor, 30, 300, policy(), options)
  const submit = (base: string, msg: unknown) => post(`${base}/relay`, { msg, relayer_address: address })
  try {
    assert.equal((await submit(first.base, withdrawal())).status, 422)
    // Route (a): the same statement with its proof re-encoded.
    await retired(await submit(first.base, reencoded(withdrawal())))
    // Route (c): the byte-identical request once the 30-minute outcome entry is gone.
    now += 30 * 60_000
    await retired(await submit(first.base, withdrawal()))
    assert.equal(calls, 1)
    // The journal is a private file with hashes only.
    assert.equal(statSync(journal).mode & 0o077, 0)
    const text = readFileSync(journal, 'utf8')
    assert(!text.includes(field(2)) && !text.includes('1'.repeat(64)), 'no message content')
  } finally {
    first.server.close()
    await once(first.server, 'close')
  }
  // A restarted node reads the journal: still retired.
  const metrics = createRelayMetrics()
  const second = await serve(executor, 30, 300, policy(), { ...options, metrics })
  try {
    await retired(await submit(second.base, reencoded(withdrawal())))
    assert.equal(calls, 1)
    assert.equal(metrics.flush().gauges['relay.failed_intents'], 1)
    // Once the chain is past the proof's expiry (123) plus the margin, nothing can execute it: forgotten.
    height = 134
    await eventually(() => metrics.flush().gauges['relay.failed_intents'] === 0, 2_000)
    assert.deepEqual(JSON.parse(readFileSync(journal, 'utf8')).entries, [])
    assert.equal((await submit(second.base, reencoded(withdrawal()))).status, 200)
    assert.equal(calls, 2)
  } finally {
    second.server.close()
    await once(second.server, 'close')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unknown outcome later seen failed on-chain retires its intent too', async () => {
  let calls = 0
  let receipt: V2RelayLookup = { status: 'unavailable' }
  const executor: V2RelayExecutor = {
    address,
    async relay() { calls++; throw new V2RelayOutcomeUnknownError(field(1_700)) },
    async lookup() { return receipt },
  }
  let now = 1_000_000
  const { server, base } = await serve(executor, 30, 300, policy(), { clock: () => now })
  try {
    assert.equal((await post(`${base}/relay`, { msg: withdrawal(), relayer_address: address })).status, 202)
    receipt = { status: 'landed', receipt: { transactionHash: field(1_700).toUpperCase(), height: 101, code: 5 } }
    now += 11_000
    const settled = await post(`${base}/relay`, { msg: withdrawal(), relayer_address: address })
    assert.equal(settled.status, 422)
    await retired(await post(`${base}/relay`, { msg: reencoded(withdrawal()), relayer_address: address }))
    assert.equal(calls, 1)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a relay refused because REDACTED_RPC reports another network is 503 with nothing submitted, and frees its note', async () => {
  let mismatch = true
  let calls = 0
  const executor: V2RelayExecutor = { address, async relay() {
    calls++
    if (mismatch) throw new V2RelayChainMismatchError()
    return { transactionHash: field(700), gasUsed: 100, gasLimit: 130 }
  } }
  const { server, base } = await serve(executor)
  const submit = () => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(71) }),
  })
  try {
    const refused = await submit()
    assert.equal(refused.status, 503)
    assert.equal(refused.headers.get('retry-after'), '30')
    const body = await refused.json()
    assert.equal(body.code, 'RELAY_PREFLIGHT_UNAVAILABLE')
    assert.equal(body.kind, 'chain_unavailable')
    // Nothing was signed or sent: the identical request is admitted again once the chain is right.
    mismatch = false
    const relayed = await submit()
    assert.equal(relayed.status, 200)
    assert.equal(calls, 2)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('audit vn37: an off-mode node whose proxy answered as a K proxy relays nothing (503 node_mode_required); open, as before', async () => {
  let open = true
  let calls = 0
  let executorOpen = true
  const executor: V2RelayExecutor = { address, async relay() {
    calls++
    // The executor's own check (relayer.ts relayOpen): a relay that waited while the gate closed.
    if (!executorOpen) throw new V2NodeModeRequiredError()
    return { transactionHash: field(800), gasUsed: 100, gasLimit: 130 }
  } }
  const { server, base } = await serve(executor, 30, 300, policy(), { modeGate: { open: () => open } })
  const submit = (nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(nullifier) }),
  })
  try {
    // The legacy proxy: exactly the previous router.
    assert.equal((await submit(81)).status, 200)
    assert.equal(calls, 1)
    open = false
    const refused = await submit(82)
    assert.equal(refused.status, 503)
    assert.equal(refused.headers.get('retry-after'), '300')
    assert.deepEqual(await refused.json(), {
      error: 'This relayer runs without node screening and cannot relay for this contract. No transaction was submitted.',
      code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'node_mode_required',
    })
    assert.equal(calls, 1, 'refused before the executor, before any limit')
    // A relay admitted before the gate closed is refused by the executor, with the same answer, and frees its note.
    open = true
    executorOpen = false
    const waited = await submit(83)
    assert.equal(waited.status, 503)
    assert.equal((await waited.json()).kind, 'node_mode_required')
    executorOpen = true
    assert.equal((await submit(83)).status, 200, 'the note was not kept')
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('a shield whose sub-wallet history is still being read is 503 reading_in_progress; asking again continues it', async () => {
  let inProgress = true
  let calls = 0
  const executor: V2RelayExecutor = { address, async relay() {
    calls++
    if (inProgress) throw new V2ScreeningInProgressError()
    return { transactionHash: field(900), gasUsed: 100, gasLimit: 130 }
  } }
  const { server, base } = await serve(executor)
  const submit = () => fetch(`${base}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: address, msg: withdrawal(91) }),
  })
  try {
    const waiting = await submit()
    assert.equal(waiting.status, 503)
    assert.equal(waiting.headers.get('retry-after'), '5')
    const body = await waiting.json()
    assert.equal(body.code, 'RELAY_PREFLIGHT_UNAVAILABLE')
    assert.equal(body.kind, 'reading_in_progress')
    // Nothing was signed: the identical request is admitted again (its note was not kept).
    inProgress = false
    assert.equal((await submit()).status, 200)
    assert.equal(calls, 2)
  } finally {
    server.close()
    await once(server, 'close')
  }
})
