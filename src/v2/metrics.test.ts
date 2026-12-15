import assert = require('node:assert/strict')
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import http = require('node:http')
import test = require('node:test')

import express = require('express')
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { toBech32 } from '@cosmjs/encoding'
import { BroadcastTxError } from '@cosmjs/stargate'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'

import { createRelayMetrics, startRelayMetricsLog } from './metrics'
import { createV2RelayRouter } from './relayApi'
import { mountNodeRoutes } from './routes'
import { createCosmjsV2Relayer } from './relayer'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'

test('metrics keep fixed names and numbers only, and restart each interval', () => {
  const metrics = createRelayMetrics()
  metrics.count('relay.outcome.ok')
  metrics.count('relay.outcome.ok', 2)
  metrics.count('Relay Outcome thor1abc')
  metrics.count('relay.outcome.198.51.100.7')
  metrics.count('relay.outcome.bad', Number.NaN)
  for (const milliseconds of [40, 400, 4_000, 400_000]) metrics.observe('latency.slot_ms', milliseconds)
  metrics.observe('latency.slot_ms', -1)
  metrics.gauge('relay.in_flight', () => 3.14159)
  metrics.gauge('relay.broken', () => { throw new Error('private detail') })
  metrics.gauge('relay.infinite', () => Infinity)
  assert.deepEqual(metrics.flush(), {
    counters: { 'relay.outcome.ok': 3 },
    gauges: { 'relay.in_flight': 3.14 },
    histograms: { 'latency.slot_ms': { count: 4, p50: 500, p90: 400_000, p99: 400_000, max: 400_000 } },
  })
  assert.deepEqual(metrics.flush(), { counters: {}, gauges: { 'relay.in_flight': 3.14 }, histograms: {} })
})

test('the metrics log writes one JSON line per interval and never opens a port', context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  const lines: string[] = []
  let now = 1_000_000
  const metrics = createRelayMetrics()
  const stop = startRelayMetricsLog(metrics, { intervalMs: 60_000, write: line => lines.push(line), clock: () => now })
  metrics.count('relay.outcome.busy_queue', 4)
  now += 60_000
  context.mock.timers.tick(60_000)
  now += 60_000
  context.mock.timers.tick(60_000)
  stop()
  context.mock.timers.tick(60_000)
  assert.equal(lines.length, 2)
  const first = JSON.parse(lines[0])
  assert.equal(first.event, 'relay_metrics')
  assert.equal(first.v, 1)
  assert.equal(first.interval_s, 60)
  assert.deepEqual(first.counters, { 'relay.outcome.busy_queue': 4 })
  for (const gauge of ['process.rss_mb', 'process.heap_used_mb', 'process.event_loop_delay_p99_ms']) {
    assert.equal(typeof first.gauges[gauge], 'number')
  }
  assert.deepEqual(JSON.parse(lines[1]).counters, {})
})

test('a metrics line carries no address, amount, hash, client address or request field', async context => {
  const proxy = toBech32('thor', new Uint8Array(32).fill(1))
  const recipient = toBech32('thor', new Uint8Array(20).fill(9))
  const signed = TxRaw.fromPartial({ bodyBytes: new Uint8Array([7, 7]), authInfoBytes: new Uint8Array([1]), signatures: [new Uint8Array([2])] })
  let broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 118 },
    async queryContractSmart() { return { known: true } },
    async simulate() { return 26_102_510 },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async getSequence() { return { accountNumber: 5, sequence: 9 } },
    async getChainId() { return 'thorchain-1' },
    async sign() { return signed },
    async broadcastTx(bytes: Uint8Array) {
      broadcasts++
      if (broadcasts === 1) throw new BroadcastTxError(32, 'sdk', 'account sequence mismatch, expected 10, got 9')
      if (broadcasts === 3) throw new Error('{"code":-32603,"message":"Internal error","data":"mempool is full"}')
      return { transactionHash: createHash('sha256').update(bytes).digest('hex').toUpperCase(), height: 119, code: 0 }
    },
    async getTx() { return null },
  } as unknown as SigningCosmWasmClient))
  const metrics = createRelayMetrics()
  const executor = await createCosmjsV2Relayer({
    rpc: 'https://rpc.example', proxyContract: proxy, prefix: 'thor', gasPrice: '0rune', chainId: 'thorchain-1',
    maxSimulatedGas: '35000000', privateKey: '0'.repeat(63) + '1', metrics,
  })
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, createV2RelayRouter({
    executor, chainId: 'thorchain-1', proxyContract: proxy, requestsPerMinute: 30, globalRequestsPerMinute: 300, metrics,
    policy: {
      addressPrefix: 'thor', minFees: new Map(), sponsoredActions: new Set(['withdraw']),
      maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
    },
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address()
  assert(bound && typeof bound === 'object')
  const field = (value: number) => value.toString(16).padStart(64, '0')
  const secrets = { amount: '987654321', ip: '198.51.100.77', nullifier: field(0xabcdef), root: field(0x1234567) }
  const relay = (nullifier: string, ip = secrets.ip) => fetch(`http://127.0.0.1:${bound.port}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ relayer_address: executor.address, msg: { withdraw: {
      root: secrets.root, nullifier, output_commitment: field(3),
      encrypted_output: Buffer.from('ciphertext').toString('base64'), denom: 'rune', spend_amount: secrets.amount,
      relayer_fee: '0', recipient, expiry_height: 400, proof: '1'.repeat(512),
    } } }),
  })
  try {
    const first = await relay(secrets.nullifier)
    assert.equal(first.status, 200, 're-signed after a sequence refusal')
    const refused = await relay(field(0xfeed))
    assert.equal(refused.status, 503)
    assert.equal((await relay(secrets.nullifier)).status, 200, 'replay')
    assert.equal((await relay('not-a-field')).status, 400)
  } finally {
    server.close()
    await once(server, 'close')
  }
  const line = JSON.stringify(metrics.flush())
  const hash = JSON.parse(line) as { counters: Record<string, number>; histograms: Record<string, unknown> }
  assert.equal(hash.counters['relay.outcome.ok'], 1)
  assert.equal(hash.counters['relay.outcome.not_accepted'], 1)
  assert.equal(hash.counters['relay.outcome.replay_settled'], 1)
  assert.equal(hash.counters['relay.outcome.invalid'], 1)
  assert.equal(hash.counters['broadcast.resigned'], 1)
  assert.equal(hash.counters['broadcast.refused.mempool_full'], 1)
  assert.equal(hash.counters['rpc.simulate.ok'], 4, 'preflight and in-queue simulations')
  assert(hash.histograms['latency.slot_ms'])
  for (const forbidden of [
    secrets.amount, secrets.ip, secrets.nullifier, secrets.root, recipient, proxy, executor.address, 'thor1', 'rune',
  ]) assert(!line.includes(forbidden), `metrics must not contain ${forbidden}`)
  assert(!/[0-9A-Fa-f]{40,}/.test(line), 'no hashes or keys')
  const walk = (value: unknown): void => {
    if (typeof value === 'number') return
    assert(value && typeof value === 'object' && !Array.isArray(value), 'only nested objects of numbers')
    for (const [key, item] of Object.entries(value)) {
      assert(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/.test(key) || ['count', 'p50', 'p90', 'p99', 'max'].includes(key), key)
      walk(item)
    }
  }
  walk(JSON.parse(line))
})
