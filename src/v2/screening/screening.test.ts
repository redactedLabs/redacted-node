import assert = require('node:assert/strict')
import test = require('node:test')
import { once } from 'node:events'
import http = require('node:http')
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createOzoneClient, OzoneUnavailableError, OzoneUnscreenableError, parseOzoneUrl } from './ozone'
import { createScreeningLog, ScreeningLog, ScreeningRecordFullError } from './log'
import { createScreener, verdictMemoryKey } from './screener'
import { createRelayMetrics } from '../metrics'
import { createRelayScreening } from './relayScreening'
import { sameKeyTwins } from './twins'
import { isChainAddress } from './addresses'
import { keyTwins, parseForChain } from './ozone-client'
import { V2ScreeningRefusedError, V2ScreeningUnavailableError } from './errors'
import { normalizeAddress } from './addresses'
import { createOzoneProvider, ScreeningProvider, ScreeningProviderUnavailableError } from './provider'
import { noSnapshotSource, OzoneSnapshotSource, staticSnapshotSource } from './snapshot'
import {
  attachSignature, base58checkEncode, buildSnapshot, BuiltSnapshot, createOzoneSnapshotSource, DOMAIN_SCREEN_RESPONSE, generateSigningKey,
  loadPrivateKey,
} from './ozone-client'
import { pruneSnapshotCache } from './snapshotCache'

const tempDir = () => mkdtempSync(join(tmpdir(), 'redacted-screening-'))
const THOR_A = 'thor1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'
const addr = (seed: number) => {
  const { toBech32 } = require('@cosmjs/encoding') as typeof import('@cosmjs/encoding')
  return toBech32('thor', new Uint8Array(20).fill(seed))
}

// --- Ozone client ---------------------------------------------------------------

const serveOzone = async (handler: http.RequestListener) => {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}/api/screen`, close: async () => { server.closeAllConnections(); server.close(); await once(server, 'close') } }
}

test('Ozone verdicts: flagged, clean, reference, API key header and query', async () => {
  const seen: { url?: string; auth?: string; custom?: string }[] = []
  const ozone = await serveOzone((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, custom: req.headers['x-api-key'] as string | undefined })
    const address = new URL(req.url!, 'http://x').searchParams.get('address')
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ flagged: address === 'bad', reference: 'oz-123', risk: 'irrelevant' }))
  })
  try {
    const client = createOzoneClient({ url: ozone.url, apiKey: 'secret-key-123', allowLoopbackHttp: true })
    assert.deepEqual(await client.screen('bad'), { flagged: true, reference: 'oz-123' })
    assert.deepEqual(await client.screen('good'), { flagged: false, reference: 'oz-123' })
    assert.equal(seen[0].url, '/api/screen?address=bad')
    assert.equal(seen[0].auth, 'Bearer secret-key-123')
    const custom = createOzoneClient({ url: ozone.url, apiKey: 'secret-key-123', apiKeyHeader: 'X-Api-Key', allowLoopbackHttp: true })
    await custom.screen('good')
    assert.equal(seen[2].custom, 'secret-key-123')
    assert.equal(seen[2].auth, undefined)
    const anonymous = createOzoneClient({ url: ozone.url, allowLoopbackHttp: true })
    await anonymous.screen('good')
    assert.equal(seen[3].auth, undefined)
  } finally { await ozone.close() }
})

test('Ozone never fails open: a hung request times out, and errors are typed', async () => {
  const hung = await serveOzone(() => { /* never answers */ })
  try {
    const client = createOzoneClient({ url: hung.url, timeoutMs: 300, allowLoopbackHttp: true })
    const started = Date.now()
    await assert.rejects(client.screen('x'), (error: unknown) => error instanceof OzoneUnavailableError && error.reason === 'timeout')
    assert(Date.now() - started < 2_000)
  } finally { await hung.close() }
  const cases: Array<[number, string, (error: unknown) => boolean]> = [
    [500, '{}', error => error instanceof OzoneUnavailableError && error.reason === 'http_5xx'],
    [503, '', error => error instanceof OzoneUnavailableError && error.reason === 'http_5xx'],
    [429, '', error => error instanceof OzoneUnavailableError && error.reason === 'http_429'],
    [401, '', error => error instanceof OzoneUnavailableError],
    [403, '', error => error instanceof OzoneUnavailableError],
    // Only 422 speaks about the address; other client errors are a service problem.
    [422, '{"error":"unsupported address"}', error => error instanceof OzoneUnscreenableError],
    [400, '{"error":"Missing address parameter"}', error => error instanceof OzoneUnavailableError],
    // ozone-next: a 400 that names this address, or says it is invalid, is about the address.
    [400, '{"error":"Not a valid address for a supported chain","address":"x"}', error => error instanceof OzoneUnscreenableError],
    [400, '{"error":"Invalid address"}', error => error instanceof OzoneUnscreenableError],
    [400, '{"error":"Not a valid address for a supported chain","address":"other"}', error => error instanceof OzoneUnavailableError],
    [404, '', error => error instanceof OzoneUnavailableError],
    [405, '', error => error instanceof OzoneUnavailableError],
    [410, '', error => error instanceof OzoneUnavailableError],
    [200, 'not json', error => error instanceof OzoneUnavailableError && error.reason === 'invalid_response'],
    [200, '{"flagged":"false"}', error => error instanceof OzoneUnavailableError],
    [200, '{}', error => error instanceof OzoneUnavailableError],
    [200, '[true]', error => error instanceof OzoneUnavailableError],
    [302, '', error => error instanceof OzoneUnavailableError],
  ]
  for (const [status, body, check] of cases) {
    const client = createOzoneClient({ url: 'https://ozone.example/api/screen', fetchImpl: async () => new Response(body || null, { status, headers: status === 302 ? { location: 'https://elsewhere' } : {} }) })
    await assert.rejects(client.screen('x'), check, `${status} ${body}`)
  }
  const refused = createOzoneClient({ url: 'https://ozone.example/api/screen', fetchImpl: async () => { throw new TypeError('fetch failed') } })
  await assert.rejects(refused.screen('x'), (error: unknown) => error instanceof OzoneUnavailableError && error.reason === 'network')
  await assert.rejects(refused.screen('has space'), OzoneUnscreenableError)
})

test('with pinned response keys, only Ozone-signed answers for this address and verdict count', async () => {
  const responseKey = loadPrivateKey(generateSigningKey().seedHex)
  const otherKey = loadPrivateKey(generateSigningKey().seedHex)
  const now = Date.parse('2026-09-27T12:00:00Z')
  const signedAnswer = (address: string, status: 'clean' | 'flagged', options: { key?: typeof responseKey; issuedAt?: number; flagged?: boolean } = {}) => {
    const reference = status === 'flagged' ? 'oz:v1790000000:flagged:OFAC_SDN' : 'oz:v1790000000:clean'
    const attestation = attachSignature(DOMAIN_SCREEN_RESPONSE, {
      type: 'ozone.screen.v1' as const, id: 'a1', issuedAt: new Date(options.issuedAt ?? now).toISOString(), policy: { flagAt: 'high' },
      snapshot: { version: 1790000000, builtAt: '2026-09-27T11:00:00.000Z', sha256: 'ab'.repeat(32) },
      results: [{ input: address, chain: 'THOR', keys: [], valid: true, status, risk: status === 'flagged' ? 'severe' : 'none', reasons: [], reference }],
    }, options.key ?? responseKey)
    return JSON.stringify({ address, flagged: options.flagged ?? status === 'flagged', reference, matches: [], attestation })
  }
  let body = ''
  const client = createOzoneClient({
    url: 'https://ozone.example/api/screen', responseSigners: [responseKey.publicKey.spec], clock: () => now,
    fetchImpl: async () => new Response(body, { status: 200 }),
  })
  const signedSnapshot = { version: '1790000000', builtAt: Date.parse('2026-09-27T11:00:00.000Z') }
  body = signedAnswer('good', 'clean')
  assert.deepEqual(await client.screen('good', 'THOR'), { flagged: false, reference: 'oz:v1790000000:clean', snapshot: signedSnapshot })
  body = signedAnswer('bad', 'flagged')
  assert.deepEqual(await client.screen('bad', 'THOR'), { flagged: true, reference: 'oz:v1790000000:flagged:OFAC_SDN', snapshot: signedSnapshot })
  for (const [label, answer] of [
    ['unsigned', JSON.stringify({ flagged: false })],
    ['foreign key', signedAnswer('good', 'clean', { key: otherKey })],
    ['another address', signedAnswer('other', 'clean')],
    ['verdict differs from the signed one', signedAnswer('good', 'flagged', { flagged: false })],
    ['stale', signedAnswer('good', 'clean', { issuedAt: now - 10 * 60_000 })],
  ]) {
    body = answer
    await assert.rejects(client.screen('good', 'THOR'), (error: unknown) => error instanceof OzoneUnavailableError && error.reason === 'invalid_response', label)
  }
  assert.throws(() => createOzoneClient({ responseSigners: ['ed25519:nonsense'] }))
})

test('a signed answer counts only for the node\'s own question: its chain, a valid verdict, Ozone\'s default policy (audit)', async () => {
  const key = loadPrivateKey(generateSigningKey().seedHex)
  const now = Date.parse('2026-09-27T12:00:00Z')
  const signed = (result: Record<string, unknown>, policy: Record<string, unknown> = { flagAt: 'high' }) => attachSignature(DOMAIN_SCREEN_RESPONSE, {
    type: 'ozone.screen.v1' as const, id: 'a1', issuedAt: new Date(now).toISOString(), policy,
    snapshot: { version: 1790000000, builtAt: '2026-09-27T11:00:00.000Z', sha256: 'ab'.repeat(32) }, results: [result],
  } as never, key)
  let status = 200
  let body = ''
  const client = createOzoneClient({
    url: 'https://ozone.example/api/screen', responseSigners: [key.publicKey.spec], clock: () => now,
    fetchImpl: async () => new Response(body, { status }),
  })
  const T = addr(5)
  const X = base58checkEncode(Uint8Array.of(0, ...new Uint8Array(20).fill(7)))
  const answer = (address: string, result: Record<string, unknown>, policy?: Record<string, unknown>) =>
    JSON.stringify({ address, flagged: result.status === 'flagged', attestation: signed({ input: address, keys: [], reasons: [], risk: 'none', ...result }, policy) })
  const refused = (error: unknown) => error instanceof OzoneUnavailableError && error.reason === 'invalid_response'
  // The binding itself: the same answer for the node's chain and policy counts.
  body = answer(X, { chain: 'BTC', valid: true, status: 'clean' })
  assert.equal((await client.screen(X, 'BTC')).flagged, false)
  for (const [label, response, chain] of [
    // A: a genuine signed "invalid" (an unknown chain hint) is no clean verdict.
    ['signed invalid', answer(T, { chain: 'ZZ', valid: false, status: 'invalid' }), 'THOR'],
    ['invalid for the right chain', answer(T, { chain: 'THOR', valid: false, status: 'invalid' }), 'THOR'],
    ['not valid yet "clean"', answer(T, { chain: 'THOR', valid: false, status: 'clean' }), 'THOR'],
    ['"invalid" marked valid', answer(T, { chain: 'THOR', valid: true, status: 'invalid' }), 'THOR'],
    // B: another chain's reading of the same string (BSV for a BTC address).
    ['another chain', answer(X, { chain: 'BSV', valid: true, status: 'clean' }), 'BTC'],
    ['no chain named', answer(X, { valid: true, status: 'clean' }), 'BTC'],
    // C: a caller-chosen policy.
    ['flagAt severe', answer(X, { chain: 'BTC', valid: true, status: 'clean' }, { flagAt: 'severe' }), 'BTC'],
    ['a trace-hop limit', answer(X, { chain: 'BTC', valid: true, status: 'clean' }, { flagAt: 'high', maxTraceHop: 1 }), 'BTC'],
    ['ignored categories', answer(X, { chain: 'BTC', valid: true, status: 'clean' }, { flagAt: 'high', ignoreCategories: ['hack'] }), 'BTC'],
  ] as const) {
    body = response
    await assert.rejects(client.screen(response.includes(T) ? T : X, chain), refused, label)
  }
  // D (control): Ozone's own answer about an address it cannot screen stays "cannot screen".
  status = 400
  body = JSON.stringify({ error: 'Not a valid address for a supported chain', address: T })
  await assert.rejects(client.screen(T, 'THOR'), OzoneUnscreenableError)
  // End to end: a substituted signed "invalid" never passes screening as clean, and nothing is recorded as clean.
  status = 200
  body = answer(X, { chain: 'ZZ', valid: false, status: 'invalid' })
  const dir = tempDir()
  try {
    const screener = createScreener({
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: client, clock: () => now }),
      log: createScreeningLog({ dir, clock: () => now }), chains: ['BTC'], strict: () => true, clock: () => now,
    })
    await assert.rejects(screener.screen([{ address: X, chain: 'BTC', purpose: 'memo_destination' }]), V2ScreeningUnavailableError)
    assert(!logLines(dir).some(line => line.result === 'clean'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Ozone configuration is strict', () => {
  assert.equal(parseOzoneUrl(undefined), 'https://ozone.redacted.gg/api/screen')
  for (const url of ['http://ozone.example/api', 'https://user:pw@ozone.example/api', 'https://ozone.example/api?x=1', 'ftp://x', 'nonsense']) {
    assert.throws(() => parseOzoneUrl(url), /OZONE_URL/)
  }
  // Plain http to this host (a local proxy) only when allowed explicitly: whoever holds the port gets the API key (audit).
  for (const url of ['http://127.0.0.1:8090/api/screen', 'http://localhost:8090/api/screen', 'http://[::1]:8090/api/screen']) {
    assert.throws(() => parseOzoneUrl(url), /REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP=true/)
    assert.throws(() => createOzoneClient({ url }), /REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP=true/)
    assert.equal(parseOzoneUrl(url, true), url)
  }
  assert.throws(() => parseOzoneUrl('http://ozone.example/api', true), /OZONE_URL/, 'never plain http to another host')
  assert.throws(() => createOzoneClient({ timeoutMs: 100 }), /TIMEOUT/)
  assert.throws(() => createOzoneClient({ timeoutMs: 20_000 }), /TIMEOUT/)
  assert.throws(() => createOzoneClient({ apiKey: 'short' }), /API key/)
  assert.throws(() => createOzoneClient({ apiKey: 'has spaces in it' }), /API key/)
})

test('audit vn36: the Ozone API key header can never be a hop-by-hop, Host, Cookie or Authorization-overriding header', () => {
  // Never a safe home for the key, whatever REDACTED_SCREENING_OZONE_AUTH_HEADER names: consumed or
  // rewritten by an intermediary (hop-by-hop), the request's own routing header (Host), a different
  // credential-transport convention (Cookie/Set-Cookie), or authorization aimed at a proxy hop, not Ozone.
  for (const header of [
    'connection', 'Keep-Alive', 'proxy-authenticate', 'Proxy-Authorization', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade',
    'host', 'Host', 'cookie', 'Cookie', 'set-cookie', 'Set-Cookie',
  ]) {
    assert.throws(() => createOzoneClient({ apiKeyHeader: header }), /REDACTED_SCREENING_OZONE_AUTH_HEADER/, header)
  }
  // The format check still applies (unchanged behavior): empty, too long, or characters outside [a-z0-9-].
  for (const header of ['', 'x'.repeat(65), 'x_api_key', 'x api key', 'authorization\n']) {
    assert.throws(() => createOzoneClient({ apiKeyHeader: header }), /REDACTED_SCREENING_OZONE_AUTH_HEADER/, JSON.stringify(header))
  }
  // The sanctioned default, and an ordinary custom name, still work.
  assert.doesNotThrow(() => createOzoneClient({ apiKeyHeader: 'authorization' }))
  assert.doesNotThrow(() => createOzoneClient({ apiKeyHeader: 'AUTHORIZATION' }), 'lowercased before the check')
  assert.doesNotThrow(() => createOzoneClient({ apiKeyHeader: 'X-Api-Key' }))
  assert.doesNotThrow(() => createOzoneClient({ apiKeyHeader: 'x-ozone-key' }))
})

test('the current Ozone API names its matched sources as evidence', async () => {
  const client = createOzoneClient({
    url: 'https://ozone.example/api/screen',
    fetchImpl: async () => new Response(JSON.stringify({
      address: 'x', flagged: true,
      matches: [{ source: 'ofac', chain: 'ETH' }, { source: 'tether', chain: 'TRON' }, { source: 'ofac', chain: 'BTC' }],
    }), { status: 200 }),
  })
  assert.deepEqual(await client.screen('x'), { flagged: true, reference: 'matches:ofac,tether' })
})

// --- provider: local snapshot first, optional online API ------------------------------

const HOUR = 3_600_000
const DAY = 24 * HOUR
const snapshotAt = (createdAt: number, flagged: Array<{ address: string; chain: string }> = [], chains = ['THOR', 'BTC', 'ETH']) =>
  staticSnapshotSource({ info: { version: 'v42', createdAt, sha256: 'b'.repeat(64) }, chains, flagged, normalize: normalizeAddress })

test('the Ozone provider asks the local snapshot first; a snapshot flag is final', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  let onlineCalls = 0
  let onlineUp = true
  const provider = createOzoneProvider({
    snapshot: snapshotAt(now - HOUR, [{ address: addr(5), chain: 'THOR' }]),
    online: { screen: async address => {
      onlineCalls++
      if (!onlineUp) throw new OzoneUnavailableError('timeout')
      if (address === addr(8)) throw new OzoneUnscreenableError(400)
      return { flagged: address === addr(6), reference: 'online-ref' }
    } },
    clock: () => now,
  })
  const [flagged, clean, onlineFlag, unsupported] = await provider.screen([
    { address: addr(5), chain: 'THOR' }, { address: addr(1), chain: 'THOR' },
    { address: addr(6), chain: 'THOR' }, { address: 'addr1qxyz', chain: 'ADA' },
  ])
  assert.deepEqual(flagged, { status: 'flagged', source: 'snapshot', snapshot: { version: 'v42', createdAt: now - HOUR, sha256: 'b'.repeat(64), ageMs: HOUR }, reference: 'snapshot:v42' })
  assert.equal(clean.status, 'clean')
  assert.equal(clean.source, 'online')
  assert.equal(onlineFlag.status, 'flagged')
  assert.equal(onlineFlag.source, 'online')
  assert.deepEqual(unsupported, { status: 'unscreenable', source: 'snapshot' })
  assert.equal(onlineCalls, 2, 'no online call for a snapshot flag or an uncovered chain')
  // Online down or unable: the snapshot verdict stands, with its age.
  onlineUp = false
  const [fallback] = await provider.screen([{ address: addr(2), chain: 'THOR' }])
  assert.equal(fallback.source, 'snapshot')
  assert.equal(fallback.status, 'clean')
  onlineUp = true
  const [unable] = await provider.screen([{ address: addr(8), chain: 'THOR' }])
  assert.equal(unable.source, 'snapshot')
  now += 10 * HOUR
  assert.equal(provider.status().snapshot?.ageMs, 11 * HOUR)
})

test('"cannot screen" answers do not prove the online API\'s health; an API never reached is not healthy (F3)', async () => {
  let mode: 'unscreenable' | 'ok' = 'unscreenable'
  let now = Date.parse('2026-09-27T10:00:00Z')
  const provider = createOzoneProvider({
    snapshot: noSnapshotSource, clock: () => now,
    online: { screen: async () => { if (mode === 'unscreenable') throw new OzoneUnscreenableError(422); return { flagged: false } } },
  })
  assert.equal(provider.status().online, 'failing', 'never asked: not known to work')
  await provider.screen([{ address: addr(1), chain: 'THOR' }])
  assert.equal(provider.status().online, 'failing', 'an address it cannot screen says nothing about the service')
  mode = 'ok'
  await provider.screen([{ address: addr(1), chain: 'THOR' }])
  assert.equal(provider.status().online, 'ok')
  // Ten minutes of nothing but "cannot screen" since the last real verdict: not healthy.
  mode = 'unscreenable'
  await provider.screen([{ address: addr(1), chain: 'THOR' }])
  assert.equal(provider.status().online, 'ok', 'one address it cannot screen')
  now += 11 * 60_000
  await provider.screen([{ address: addr(1), chain: 'THOR' }])
  assert.equal(provider.status().online, 'failing')
})

test('without a snapshot a node that has not reached Ozone is unavailable, says so, and its health probe opens it (F3)', async () => {
  const now = Date.parse('2026-09-27T10:00:00Z')
  let up = false
  const asked: string[] = []
  const provider = createOzoneProvider({
    snapshot: noSnapshotSource, clock: () => now,
    online: { screen: async address => { asked.push(address); if (!up) throw new OzoneUnavailableError('network'); return { flagged: false } } },
    healthProbe: { address: addr(42), chain: 'thor', intervalMs: 1_000, healthyIntervalMs: 60_000 },
  })
  const { screener, dir } = makeScreener({ provider, clock: () => now })
  try {
    // Before anything was asked: no snapshot, online unproven, so nothing can be served.
    assert.deepEqual(screener.describe(), { mode: 'unavailable', strict: false, online: 'failing', exits: { screened_on: 'nothing', require_fresh: false } })
    assert.equal(screener.canServe(), false)
    provider.start()
    await provider.started!()
    assert.deepEqual(asked, [addr(42)], 'the probe asks about the operator address at start')
    assert.equal(screener.mode(), 'unavailable', 'Ozone unreachable: still unavailable')
    up = true
    await new Promise(resolve => setTimeout(resolve, 1_100))
    assert.equal(provider.status().online, 'ok')
    assert.deepEqual(screener.describe(), { mode: 'ozone', strict: false, online: 'ok', exits: { screened_on: 'live_api', require_fresh: false } })
    assert.equal(screener.canServe(), true)
    provider.stop()
    const count = asked.length
    await new Promise(resolve => setTimeout(resolve, 1_100))
    assert.equal(asked.length, count, 'stopped')
    // The probe's verdict is a health check only: nothing is recorded.
    assert.deepEqual(logLines(dir), [])
    assert.throws(() => createOzoneProvider({ snapshot: noSnapshotSource, healthProbe: { address: '', chain: 'THOR' } }), /provider settings/)
  } finally { provider.stop(); rmSync(dir, { recursive: true, force: true }) }
})

test('an online answer from a stale Ozone snapshot is judged as that snapshot (review M4)', async () => {
  const now = Date.parse('2026-09-27T12:00:00Z')
  const builtAt = now - 2 * DAY
  const answer = { flagged: false, reference: 'oz:v1:clean', snapshot: { version: '1', builtAt } }
  const provider = createOzoneProvider({ snapshot: noSnapshotSource, freshSnapshotMs: DAY, clock: () => now, online: { screen: async () => answer } })
  assert.deepEqual(await provider.screen([{ address: addr(1), chain: 'THOR' }]), [{
    status: 'clean', source: 'snapshot', snapshot: { version: '1', createdAt: builtAt, ageMs: 2 * DAY }, reference: 'oz:v1:clean',
  }])
  const strict = makeScreener({ provider, clock: () => now, strict: true, chains: ['THOR'] }).screener
  await assert.rejects(strict.screen([{ address: addr(1), chain: 'THOR', purpose: 'depositor' }]), V2ScreeningUnavailableError)
  const lenient = makeScreener({ provider, clock: () => now, chains: ['THOR'] }).screener
  assert.deepEqual(await lenient.screen([{ address: addr(1), chain: 'THOR', purpose: 'depositor' }], { allowDegraded: true }), { degraded: true })
  // Node duty 1: a degraded basis serves a deposit attestation only; anything else is unavailable.
  await assert.rejects(lenient.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
  // Fresh: an online verdict with the answer's snapshot on record; built in the future: no verdict.
  const fresh = createOzoneProvider({ snapshot: noSnapshotSource, freshSnapshotMs: DAY, clock: () => now,
    online: { screen: async () => ({ ...answer, snapshot: { version: '2', builtAt: now - HOUR } }) } })
  assert.deepEqual((await fresh.screen([{ address: addr(1), chain: 'THOR' }]))[0].source, 'online')
  const future = createOzoneProvider({ snapshot: noSnapshotSource, freshSnapshotMs: DAY, clock: () => now,
    online: { screen: async () => ({ ...answer, snapshot: { version: '3', builtAt: now + DAY } }) } })
  await assert.rejects(future.screen([{ address: addr(1), chain: 'THOR' }]), ScreeningProviderUnavailableError)
})

test('without a snapshot every verdict must come from the online API', async () => {
  const provider = createOzoneProvider({
    snapshot: noSnapshotSource,
    online: { screen: async () => { throw new OzoneUnavailableError('http_5xx') } },
  })
  await assert.rejects(provider.screen([{ address: addr(1), chain: 'THOR' }]), ScreeningProviderUnavailableError)
  assert.equal(provider.status().online, 'failing')
  const none = createOzoneProvider({ snapshot: noSnapshotSource })
  await assert.rejects(none.screen([{ address: addr(1), chain: 'THOR' }]), ScreeningProviderUnavailableError)
  assert.equal(none.status().online, 'disabled')
})

// --- screener policy ------------------------------------------------------------------

const makeScreener = (options: {
  snapshot?: OzoneSnapshotSource
  provider?: ScreeningProvider
  online?: (address: string) => Promise<{ flagged: boolean; reference?: string }>
  strict?: boolean
  log?: ScreeningLog
  chains?: string[]
  clock?: () => number
  dir?: string
}) => {
  const dir = options.dir ?? tempDir()
  const log = options.log ?? createScreeningLog({ dir, clock: options.clock })
  let calls = 0
  const provider = options.provider ?? createOzoneProvider({
    snapshot: options.snapshot ?? noSnapshotSource,
    online: options.online ? { screen: async address => { calls++; return options.online!(address) } } : undefined,
    clock: options.clock, cooldownMs: 1_000,
  })
  const screener = createScreener({
    provider, log, chains: options.chains ?? ['BTC', 'ETH'], strict: () => options.strict ?? false,
    clock: options.clock,
  })
  return { screener, dir, calls: () => calls }
}

const logLines = (dir: string) => readdirSync(dir).filter(name => name.startsWith('screening-'))
  .flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))

test('online verdicts decide, are logged once and reused while fresh', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  const { screener, dir, calls } = makeScreener({
    online: async address => ({ flagged: address === addr(2), reference: `ref-${address.slice(-4)}` }), clock: () => now,
  })
  try {
    await screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }])
    await assert.rejects(screener.screen([{ address: addr(2), chain: 'THOR', purpose: 'deposit_depositor' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    await screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }])
    assert.equal(calls(), 2)
    now += 11 * 60_000
    await screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'call_contract' }])
    assert.equal(calls(), 3)
    const lines = logLines(dir)
    assert.equal(lines.length, 3)
    assert.deepEqual(Object.keys(lines[0]).sort(), ['address', 'at', 'basis', 'chain', 'ozone_reference', 'purposes', 'result', 'v'])
    assert.deepEqual([lines[0].result, lines[1].result, lines[1].basis], ['clean', 'flagged', 'ozone_online'])
    assert.deepEqual(lines[1].purposes, ['deposit_depositor'])
    // Nothing that identifies a client or links a request.
    const text = readdirSync(dir).map(name => readFileSync(join(dir, name), 'utf8')).join('')
    assert(!/127\.0\.0\.1|"ip"|"client"|commitment|nullifier|proof/.test(text))
    assert.equal(screener.mode(), 'ozone')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a fresh snapshot screens locally; a stale one is degraded, and strict refuses it', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  const created = now - 20 * HOUR
  const listedBtc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
  let onlineUp = true
  const dir = tempDir()
  const setup = (strict: boolean, online = true) => makeScreener({
    dir, strict, clock: () => now,
    snapshot: snapshotAt(created, [{ address: listedBtc, chain: 'BTC' }]),
    online: online ? async address => {
      if (!onlineUp) throw new OzoneUnavailableError('timeout')
      return { flagged: address === addr(9) }
    } : undefined,
  })
  try {
    const local = setup(false, false).screener
    await local.screen([{ address: addr(3), chain: 'THOR', purpose: 'withdraw_recipient' }])
    await assert.rejects(local.screen([{ address: listedBtc.toUpperCase(), chain: 'BTC', purpose: 'memo_destination' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    assert.equal(local.mode(), 'ozone')
    const lines = logLines(dir)
    assert.deepEqual(lines.map(line => [line.result, line.basis, line.snapshot_version, line.snapshot_age_s]),
      [['clean', 'ozone_snapshot', 'v42', 72_000], ['flagged', 'ozone_snapshot', 'v42', 72_000]])

    const { screener } = setup(false)
    // Ozone flags addr(9) online while it is up.
    await assert.rejects(screener.screen([{ address: addr(9), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningRefusedError)
    onlineUp = false
    now = created + 30 * HOUR // snapshot now 30 h old: past the 24 h limit; the online flag is 10 h old
    // Node duty 1: a relay never rests on a degraded snapshot (503, nothing recorded as a pass) ...
    await assert.rejects(screener.screen([{ address: addr(4), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
    // ... a deposit attestation may (it is marked degraded) ...
    assert.deepEqual(await screener.screen([{ address: addr(4), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }),
      { degraded: true })
    // ... and a recent online flag refuses either.
    await assert.rejects(screener.screen([{ address: addr(9), chain: 'THOR', purpose: 'withdraw_recipient' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    assert.equal(screener.mode(), 'degraded')
    assert.equal(screener.canServe(), true)
    assert.deepEqual(logLines(dir).slice(2).map(line => `${line.result}:${line.basis}`),
      ['flagged:ozone_online', 'clean:degraded_snapshot', 'flagged:recent_ozone'])
    // Strict: a snapshot past the limit refuses, attestations included.
    const strict = setup(true).screener
    await assert.rejects(strict.screen([{ address: addr(5), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }),
      V2ScreeningUnavailableError)
    assert.equal(strict.mode(), 'unavailable')
    assert.equal(strict.canServe(), false)
    // Even without strict, never past the degraded maximum (7 days).
    now = created + 8 * 24 * HOUR
    await assert.rejects(screener.screen([{ address: addr(6), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }),
      V2ScreeningUnavailableError)
    assert.equal(screener.mode(), 'unavailable')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// --- exits (screener.ts rule 8) ---------------------------------------------------------

/** A screener over a snapshot and an online API that is down, for the exit rule: warnings and metrics are collected. */
const exitScreener = (options: {
  now: () => number
  dir: string
  snapshot?: OzoneSnapshotSource
  /** The live API answers this far (default: it does not answer). */
  online?: (address: string) => Promise<{ flagged: boolean; reference?: string }>
  secondOpinion?: boolean
  strict?: boolean
  exitsRequireFresh?: boolean
}) => {
  const warnings: string[] = []
  const metrics = createRelayMetrics()
  const provider = createOzoneProvider({
    snapshot: options.snapshot ?? noSnapshotSource, freshSnapshotMs: DAY, clock: options.now, cooldownMs: 1_000,
    secondOpinion: options.secondOpinion,
    online: { screen: options.online ?? (async () => { throw new OzoneUnavailableError('timeout') }) },
  })
  const screener = createScreener({
    provider, log: createScreeningLog({ dir: options.dir, clock: options.now }), chains: ['THOR', 'BTC'], strict: () => options.strict ?? false,
    clock: options.now, exitsRequireFresh: options.exitsRequireFresh, metrics, warn: line => warnings.push(line),
  })
  return { screener, provider, warnings, metrics }
}
const unavailable = (error: unknown) => error instanceof V2ScreeningUnavailableError
const flaggedRefusal = (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged'

test('an exit is never blocked by the age of the snapshot: the last verified one decides, and a flag in it still refuses (rule 8)', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  const created = now - 3 * DAY
  const listedBtc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
  const dir = tempDir()
  try {
    // The snapshot is three days old, past the 24 h limit, and Ozone's live API does not answer.
    const { screener, warnings, metrics } = exitScreener({ now: () => now, dir, snapshot: snapshotAt(created, [{ address: listedBtc, chain: 'BTC' }]) })
    const withdraw = (address: string) => [{ address, chain: 'THOR', purpose: 'withdraw_recipient' }]
    assert.equal(screener.mode(), 'degraded')
    // Before: 503. Now an exit to a clean recipient goes on, on the last verified snapshot, and says so in the record.
    assert.deepEqual(await screener.screen(withdraw(addr(1)), { exit: true }), { degraded: false })
    // Every other screening keeps its rules: this one is no exit, and the exit above was never remembered as a fresh verdict.
    await assert.rejects(screener.screen(withdraw(addr(1))), unavailable)
    assert.deepEqual(await screener.screen(withdraw(addr(1)), { allowDegraded: true }), { degraded: true },
      'a deposit attestation still passes on a degraded basis, marked: unchanged')
    // The node's policy stays: an address on the last verified list is refused, whatever the age of that list.
    await assert.rejects(screener.screen([{ address: listedBtc, chain: 'BTC', purpose: 'secured_exit_l1' }], { exit: true }), flaggedRefusal)
    assert.deepEqual(logLines(dir).map(line => [line.address === listedBtc ? 'listed' : 'clean', line.result, line.basis, line.snapshot_version, line.snapshot_age_s]),
      [['clean', 'clean', 'exit_stale_snapshot', 'v42', 3 * 86_400], ['clean', 'clean', 'degraded_snapshot', 'v42', 3 * 86_400],
        ['listed', 'flagged', 'ozone_snapshot', 'v42', 3 * 86_400]])
    // Said once an hour, in fixed text without a request; counted; and the gauge is up.
    assert.deepEqual(warnings, ['Exits are screened on a stale Ozone snapshot (version v42, 72 h old; the freshness limit is 24 h): ' +
      'withdrawals and other exits are relayed on the last verified snapshot, while deposits, shields and everything else wait for a fresh basis'])
    now += 30 * 60_000
    await screener.screen(withdraw(addr(2)), { exit: true })
    assert.equal(warnings.length, 1, 'not again within the hour')
    now += HOUR
    await screener.screen(withdraw(addr(3)), { exit: true })
    assert.equal(warnings.length, 2, 'again after it')
    assert(!warnings.join('').includes(addr(1)), 'never an address')
    const flushed = metrics.flush()
    assert.equal(flushed.counters['screening.exit.stale_snapshot'], 3)
    assert.equal(flushed.gauges['screening.exits_on_stale_basis'], 1)
    // Past the hard maximum of seven days nothing else may use the snapshot, and an exit still does.
    now = created + 8 * DAY
    await assert.rejects(screener.screen(withdraw(addr(4)), { allowDegraded: true }), unavailable)
    assert.deepEqual(await screener.screen(withdraw(addr(4)), { exit: true }), { degraded: false })
    await assert.rejects(screener.screen([{ address: listedBtc, chain: 'BTC', purpose: 'secured_exit_l1' }], { exit: true }), flaggedRefusal)
    assert.equal(screener.mode(), 'unavailable')
    assert.deepEqual(screener.describe().exits, { screened_on: 'stale_snapshot', require_fresh: false })
    assert.deepEqual(screener.describe().snapshot, { version: 'v42', age_seconds: 8 * 86_400, stale: true })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('no switch applies to an exit: strict screening, the strict mimir and a live API that does not answer do not refuse it (rule 8)', async () => {
  const now = Date.parse('2026-09-26T10:00:00Z')
  const dir = tempDir()
  try {
    // Ozone's live API is the primary basis and does not answer; the snapshot is fresh and strict screening is on.
    const strictNode = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now - HOUR), secondOpinion: true, strict: true })
    const target = (purpose: string) => [{ address: addr(1), chain: 'THOR', purpose }]
    assert.equal(strictNode.screener.mode(), 'unavailable')
    await assert.rejects(strictNode.screener.screen(target('withdraw_recipient')), unavailable)
    assert.deepEqual(await strictNode.screener.screen(target('withdraw_recipient'), { exit: true }), { degraded: false })
    // The same on a stale snapshot, and on no snapshot at all.
    const stale = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now - 3 * DAY), strict: true })
    await assert.rejects(stale.screener.screen(target('withdraw_recipient')), unavailable)
    assert.deepEqual(await stale.screener.screen(target('withdraw_recipient'), { exit: true }), { degraded: false })
    const none = exitScreener({ now: () => now, dir, strict: true })
    await assert.rejects(none.screener.screen(target('withdraw_recipient')), unavailable)
    assert.deepEqual(await none.screener.screen(target('withdraw_recipient'), { exit: true }), { degraded: false })
    assert.deepEqual(logLines(dir).map(line => line.basis), ['snapshot_fallback', 'exit_stale_snapshot', 'exit_no_snapshot'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('with no verified snapshot and no answer online an exit goes on, only a recent online flag refuses it, and a fault is no such case (rule 8)', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  let up = true
  const dir = tempDir()
  try {
    const { screener, warnings, metrics } = exitScreener({
      now: () => now, dir, online: async address => { if (!up) throw new OzoneUnavailableError('network'); return { flagged: address === addr(9), reference: 'matches:ofac' } },
    })
    // Ozone answers: an exit is screened online like anything else, and says so.
    await assert.rejects(screener.screen([{ address: addr(9), chain: 'THOR', purpose: 'deposit_depositor' }]), flaggedRefusal)
    assert.equal(screener.describe().exits?.screened_on, 'live_api')
    up = false
    now += HOUR
    const exit = (address: string) => screener.screen([{ address, chain: 'THOR', purpose: 'withdraw_recipient' }], { exit: true })
    // No verified snapshot is loaded and the live API gives no answer: there is no list. Anything but an exit is unavailable.
    await assert.rejects(screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]), unavailable)
    assert.deepEqual(await exit(addr(1)), { degraded: false })
    // A flag Ozone returned online within the recent window still refuses it.
    await assert.rejects(exit(addr(9)), flaggedRefusal)
    now += 25 * HOUR
    assert.deepEqual(await exit(addr(9)), { degraded: false }, 'the flag is older than the window: no list, no flag')
    assert.deepEqual(logLines(dir).slice(1).map(line => [line.result, line.basis]),
      [['clean', 'exit_no_snapshot'], ['flagged', 'recent_ozone'], ['clean', 'exit_no_snapshot']])
    const said = 'Exits are screened on no Ozone list: no verified snapshot is usable (none is loaded, or its date is ahead of this host\'s clock) and the live API gives no answer; ' +
      'withdrawals and other exits are relayed without a check of the addresses they name (a flag Ozone returned in the last 24 h still refuses)'
    assert.deepEqual(warnings, [said, said], 'once an hour')
    assert.equal(metrics.flush().counters['screening.exit.no_snapshot'], 2, 'the two exits that went on; the refused one is a flag')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  // A provider that fails in a way it does not name (a bug, not "no list") is never taken for one: an exit is refused as unavailable.
  const faulty = createScreener({
    provider: { screen: async () => { throw new Error('boom') }, status: () => ({ online: 'failing' as const }), start() { /* none */ }, stop() { /* none */ } },
    log: { append() { /* none */ }, readSince: () => [] }, chains: ['THOR'], strict: () => false,
  })
  await assert.rejects(faulty.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }], { exit: true }), unavailable)
})

test('REDACTED_EXITS_REQUIRE_FRESH_SCREENING restores the old rules: an exit is refused like every relay while the basis is stale or missing', async () => {
  const now = Date.parse('2026-09-26T10:00:00Z')
  const dir = tempDir()
  try {
    const target = [{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]
    const stale = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now - 3 * DAY), exitsRequireFresh: true })
    await assert.rejects(stale.screener.screen(target, { exit: true }), unavailable)
    assert.deepEqual(stale.screener.describe().exits, { screened_on: 'stale_snapshot', require_fresh: true })
    const none = exitScreener({ now: () => now, dir, exitsRequireFresh: true })
    await assert.rejects(none.screener.screen(target, { exit: true }), unavailable)
    assert.deepEqual(none.screener.describe().exits, { screened_on: 'nothing', require_fresh: true })
    const strict = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now - HOUR), secondOpinion: true, strict: true, exitsRequireFresh: true })
    await assert.rejects(strict.screener.screen(target, { exit: true }), unavailable)
    // A fresh basis serves it, as it serves any relay.
    const fresh = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now - HOUR), exitsRequireFresh: true })
    assert.deepEqual(await fresh.screener.screen(target, { exit: true }), { degraded: false })
    assert.deepEqual(fresh.screener.describe().exits, { screened_on: 'fresh_snapshot', require_fresh: true })
    // Nothing was passed on a stale basis, so nothing was recorded as such, and nothing was said.
    assert.deepEqual(logLines(dir).map(line => line.basis), ['ozone_snapshot'])
    assert.deepEqual([stale.warnings, none.warnings, strict.warnings], [[], [], []])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a snapshot dated ahead of the host\'s clock is no basis for anything, as before: for an exit that is no list (rule 8), and it is said so', async () => {
  const now = Date.parse('2026-09-26T10:00:00Z')
  const dir = tempDir()
  try {
    // Built ten minutes in the future: a clock or signing fault, never "fresh forever" (provider.ts).
    const ahead = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now + 10 * 60_000) })
    const target = [{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]
    assert.equal(ahead.screener.describe().snapshot, undefined)
    assert.deepEqual(ahead.screener.describe().exits, { screened_on: 'nothing', require_fresh: false })
    await assert.rejects(ahead.screener.screen(target), unavailable)
    assert.deepEqual(await ahead.screener.screen(target, { exit: true }), { degraded: false })
    assert.deepEqual(logLines(dir).map(line => [line.result, line.basis, line.snapshot_version]), [['clean', 'exit_no_snapshot', undefined]])
    assert.equal(ahead.warnings.length, 1)
    assert.match(ahead.warnings[0], /^Exits are screened on no Ozone list: no verified snapshot is usable \(none is loaded, or its date is ahead of this host's clock\)/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the same key\'s other encodings of an exit are looked up in the last verified snapshot, however old; none is no list (rule 8)', async () => {
  const now = Date.parse('2026-09-26T10:00:00Z')
  const dir = tempDir()
  try {
    const { toBech32 } = require('@cosmjs/encoding') as typeof import('@cosmjs/encoding')
    const account = toBech32('thor', new Uint8Array(20).fill(0x21))
    const [twin] = sameKeyTwins(account).filter(item => item.chain === 'BTC')
    const stale = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now - 3 * DAY, [{ address: twin.address, chain: 'BTC' }]) })
    const clean = exitScreener({ now: () => now, dir, snapshot: snapshotAt(now - 3 * DAY) })
    const twins = sameKeyTwins(account).map(item => ({ ...item, purpose: 'withdraw_recipient_twin' }))
    // Listed under another encoding: the exit is refused, exactly as with a fresh snapshot.
    assert.deepEqual([...await stale.screener.sameKeyFlags!(twins, { exit: true })], [`BTC:${normalizeAddress(twin.address)}`])
    assert.deepEqual([...await clean.screener.sameKeyFlags!(twins, { exit: true })], [])
    // No snapshot at all: no list, and nothing worth a line of the record.
    const none = exitScreener({ now: () => now, dir })
    assert.deepEqual([...await none.screener.sameKeyFlags!(twins, { exit: true })], [])
    assert.deepEqual(logLines(dir).map(line => [line.result, line.basis, line.snapshot_age_s]), [['flagged', 'ozone_snapshot', 3 * 86_400]])
    // No exit: the stale snapshot is no basis for twins; they are asked like any address and, with no answer, unavailable.
    await assert.rejects(stale.screener.sameKeyFlags!(twins), unavailable)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('with no verified snapshot and no answer online an exit goes on, but a deposit attestation, a funding source and a funding transfer do not', async () => {
  const now = Date.parse('2026-09-26T10:00:00Z')
  const dir = tempDir()
  try {
    const { screener } = exitScreener({ now: () => now, dir })
    await assert.rejects(screener.verdicts([{ address: addr(1), chain: 'THOR', purpose: 'subwallet_funding_source' }]), unavailable)
    await assert.rejects(screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }), unavailable)
    assert.deepEqual(await screener.flags!([{ address: addr(1), chain: 'THOR', purpose: 'return_to_sender' }], { exit: true }),
      { flags: [], unscreenable: false, unavailable: false })
    assert.equal((await screener.flags!([{ address: addr(1), chain: 'THOR', purpose: 'return_to_sender' }])).unavailable, true)
    assert.equal((await screener.verdicts([{ address: addr(1), chain: 'THOR', purpose: 'return_to_sender' }], { exit: true })).get(`THOR:${addr(1)}`), 'clean')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('with no snapshot and Ozone offline only a recent online verdict counts, and never in strict mode', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  let up = true
  const dir = tempDir()
  try {
    const { screener } = makeScreener({ dir, clock: () => now, online: async () => { if (!up) throw new OzoneUnavailableError('network'); return { flagged: false } } })
    const depositor = (address: string) => screener.screen([{ address, chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true })
    await screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }])
    up = false
    now += HOUR
    // A deposit attestation may rest on the recent verdict (marked degraded); a relay may not (node duty 1).
    assert.deepEqual(await depositor(addr(1)), { degraded: true })
    await assert.rejects(screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
    await assert.rejects(depositor(addr(2)), V2ScreeningUnavailableError)
    now += 24 * HOUR
    await assert.rejects(depositor(addr(1)), V2ScreeningUnavailableError)
    const strict = makeScreener({ dir, strict: true, clock: () => now, online: async () => { throw new OzoneUnavailableError('network') } })
    strict.screener.restore()
    await assert.rejects(strict.screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }),
      V2ScreeningUnavailableError)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('unscreenable chains and addresses Ozone cannot screen are refused and recorded', async () => {
  const { screener, dir } = makeScreener({
    online: async address => { if (address.startsWith('weird')) throw new OzoneUnscreenableError(400); return { flagged: false } },
    chains: ['BTC'],
  })
  try {
    await assert.rejects(screener.screen([{ address: '0x0000000000000000000000000000000000000001', chain: 'ETH', purpose: 'memo_destination' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
    await assert.rejects(screener.screen([{ address: 'weirdaddress123456789', chain: 'BTC', purpose: 'secured_exit_l1' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
    assert.deepEqual(logLines(dir).map(line => line.basis), ['chain_policy', 'ozone_unsupported'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('verdicts for funding sources: one per address and chain, recorded, never a refusal; no verdict is unavailable', async () => {
  let now = Date.parse('2026-09-27T10:00:00Z')
  let up = true
  const { screener, dir, calls } = makeScreener({
    clock: () => now, chains: ['BTC'],
    online: async address => { if (!up) throw new OzoneUnavailableError('network'); return { flagged: address === addr(2) } },
  })
  try {
    const verdicts = await screener.verdicts([
      { address: addr(1), chain: 'THOR', purpose: 'subwallet_funding_source' },
      { address: addr(2), chain: 'thor', purpose: 'subwallet_funding_source' },
      { address: addr(2).toUpperCase(), chain: 'THOR', purpose: 'subwallet_funding_source' },
      { address: '0x0000000000000000000000000000000000000001', chain: 'ETH', purpose: 'subwallet_funding_source' },
    ])
    assert.deepEqual([...verdicts].sort(), [
      [`ETH:0x0000000000000000000000000000000000000001`, 'unscreenable'], [`THOR:${addr(1)}`, 'clean'], [`THOR:${addr(2)}`, 'flagged'],
    ].sort())
    assert.equal(calls(), 2, 'one question per address; an unscreened chain is not asked')
    assert.deepEqual(logLines(dir).map(line => [line.address, line.result, line.basis, line.purposes]).sort(), [
      ['0x0000000000000000000000000000000000000001', 'unscreenable', 'chain_policy', ['subwallet_funding_source']],
      [addr(1), 'clean', 'ozone_online', ['subwallet_funding_source']],
      [addr(2), 'flagged', 'ozone_online', ['subwallet_funding_source']],
    ].sort())
    // Fresh verdicts are reused; without an answer for a new address, nothing is decided.
    up = false
    now += 60_000
    assert.equal((await screener.verdicts([{ address: addr(1), chain: 'THOR', purpose: 'subwallet_funding_source' }])).get(`THOR:${addr(1)}`), 'clean')
    await assert.rejects(screener.verdicts([{ address: addr(3), chain: 'THOR', purpose: 'subwallet_funding_source' }]), V2ScreeningUnavailableError)
    // More than a whole shield may screen is refused (the caller bounds it per denomination).
    await assert.rejects(screener.verdicts(Array.from({ length: 4_097 }, (_, index) => ({
      address: `bc1q${index.toString().padStart(38, '0')}`, chain: 'BTC', purpose: 'subwallet_funding_source' }))), V2ScreeningRefusedError)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a decision that cannot be recorded is not used, and a slow screening is unavailable', async () => {
  const failingLog: ScreeningLog = { append() { throw new Error('disk full') }, readSince: () => [] }
  const { screener, dir } = makeScreener({ online: async () => ({ flagged: false }), log: failingLog })
  try {
    await assert.rejects(screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
  } finally { rmSync(dir, { recursive: true, force: true }) }
  const slowDir = tempDir()
  try {
    const slow = createScreener({
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: () => new Promise(() => undefined) } }),
      log: createScreeningLog({ dir: slowDir }), chains: [], strict: () => false, deadlineMs: 1_000,
    })
    await assert.rejects(slow.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
  } finally { rmSync(slowDir, { recursive: true, force: true }) }
})

test('repeated online failures skip the API for a cooldown; recent verdicts are restored from the log', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  let fail = false
  const dir = tempDir()
  const { screener, calls } = makeScreener({
    dir, clock: () => now, snapshot: snapshotAt(now - HOUR),
    online: async address => { if (fail) throw new OzoneUnavailableError('http_5xx'); return { flagged: address === addr(7) } },
  })
  try {
    await assert.rejects(screener.screen([{ address: addr(7), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningRefusedError)
    fail = true
    for (let index = 0; index < 3; index++) await screener.screen([{ address: addr(10 + index), chain: 'THOR', purpose: 'withdraw_recipient' }])
    assert.equal(calls(), 4)
    await screener.screen([{ address: addr(20), chain: 'THOR', purpose: 'withdraw_recipient' }])
    assert.equal(calls(), 4, 'cooldown: the snapshot answers without an online call')
    // A restarted node keeps the online flag for degraded decisions.
    now += 20 * HOUR
    const restarted = makeScreener({ dir, clock: () => now, snapshot: snapshotAt(now - 30 * HOUR), online: async () => { throw new OzoneUnavailableError('timeout') } })
    assert.equal(restarted.screener.restore(), 1)
    await assert.rejects(restarted.screener.screen([{ address: addr(7), chain: 'THOR', purpose: 'withdraw_recipient' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a flag Ozone returned counts even when a sibling of the same batch got no answer (audit)', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  let listed = false
  let failY = false
  const X = addr(1)
  const Y = addr(2)
  const Z = addr(3)
  const dir = tempDir()
  try {
    const { screener } = makeScreener({ dir, clock: () => now, online: async address => {
      if ((address === Y || address === Z) && failY) throw new OzoneUnavailableError('http_5xx')
      return { flagged: listed && address === X }
    } })
    const both = [{ address: X, chain: 'THOR', purpose: 'call_bank_recipient' }, { address: Y, chain: 'THOR', purpose: 'call_bank_recipient' }]
    assert.deepEqual(await screener.screen(both), { degraded: false })
    // Eleven minutes later (past the fresh window) X is listed, and Y's answer fails.
    now += 11 * 60_000
    listed = true
    failY = true
    await assert.rejects(screener.screen(both), (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    // Recorded, and remembered: X alone is refused while Y still fails, and in degraded decisions later.
    assert(logLines(dir).some(line => line.address === X && line.result === 'flagged' && line.basis === 'ozone_online'))
    await assert.rejects(screener.screen([both[0]]), (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    // Funding sources: the flagged one is judged flagged; one never answered makes the reading unavailable.
    const funding = [{ address: X, chain: 'THOR', purpose: 'subwallet_funding_source' }, { address: Z, chain: 'THOR', purpose: 'subwallet_funding_source' }]
    await assert.rejects(screener.verdicts(funding), V2ScreeningUnavailableError)
    assert.equal((await screener.verdicts([funding[0]])).get(`THOR:${X}`), 'flagged')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  // The provider hands back what arrived with its "unavailable".
  const provider = createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async address => {
    if (address === Y) throw new OzoneUnavailableError('timeout')
    return { flagged: true }
  } } })
  await assert.rejects(provider.screen([{ address: X, chain: 'THOR' }, { address: Y, chain: 'THOR' }]), (error: unknown) =>
    error instanceof ScreeningProviderUnavailableError && error.partial?.length === 2 &&
    error.partial[0]?.status === 'flagged' && error.partial[1] === undefined)
})

test('an online flag of an EVM address covers every EVM chain code, also restored after a restart (audit)', async () => {
  let now = Date.parse('2026-09-26T10:00:00Z')
  const created = now - 30 * HOUR
  const X = '0x1111111111111111111111111111111111111111'
  let up = true
  const dir = tempDir()
  try {
    const provider = createOzoneProvider({
      snapshot: snapshotAt(created, [], ['THOR', 'ETH', 'BSC']), freshSnapshotMs: DAY, clock: () => now, cooldownMs: 1_000,
      online: { screen: async address => { if (!up) throw new OzoneUnavailableError('timeout'); return { flagged: address === X } } },
    })
    const { screener } = makeScreener({ dir, provider, clock: () => now, chains: ['ETH', 'BSC'] })
    const on = (chain: string, purpose = 'memo_destination') => [{ address: X, chain, purpose }]
    const flagged = (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged'
    // Ozone online flags X on ETH while the local snapshot (30 h old, from before the listing) is clean.
    await assert.rejects(screener.screen(on('ETH')), flagged)
    // Ozone goes down; an hour later the node is degraded on its old snapshot.
    up = false
    now += HOUR
    await assert.rejects(screener.screen(on('ETH')), flagged)
    assert.equal(screener.mode(), 'degraded')
    // The same key holder paid out on BSC (a swap memo's short code s) is refused too.
    await assert.rejects(screener.screen(on('BSC')), flagged)
    const relay = createRelayScreening({ screener, reviewedAffiliates: ['rj'] })
    const memo = (text: string) => [{ call_subwallet: { subwallet: addr(9), calls: [{ thorchain_deposit: {
      denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '1', memo: text } }] } }]
    await assert.rejects(relay(memo(`=:s:${X}`)), flagged)
    assert.equal((await screener.verdicts(on('BSC', 'subwallet_funding_source'))).get(`BSC:${X}`), 'flagged',
      'funding sources keep their per-chain output keys')
    // A restarted node restores the flag under the same key: every EVM chain is covered.
    const restarted = makeScreener({ dir, clock: () => now, chains: ['ETH', 'BSC'], provider: createOzoneProvider({
      snapshot: snapshotAt(created, [], ['THOR', 'ETH', 'BSC']), freshSnapshotMs: DAY, clock: () => now,
      online: { screen: async () => { throw new OzoneUnavailableError('timeout') } } }) })
    assert(restarted.screener.restore() >= 1)
    await assert.rejects(restarted.screener.screen(on('ETH')), flagged)
    await assert.rejects(restarted.screener.screen(on('BSC')), flagged)
  } finally { rmSync(dir, { recursive: true, force: true }) }
  assert.equal(verdictMemoryKey('0xAbC0000000000000000000000000000000000001', 'eth'), verdictMemoryKey('0xabc0000000000000000000000000000000000001', 'POL'))
  assert.equal(verdictMemoryKey(addr(1).toUpperCase(), 'THOR'), `thor:${addr(1)}`)
  assert.equal(verdictMemoryKey('addr1qx2', 'ADA'), 'ADA:addr1qx2', 'chains Ozone does not know keep their own key')
})

test('a THORChain account\'s same-key twins are the same 20 bytes on every chain, as Ozone reads them', () => {
  const bytes = new Uint8Array(20).fill(0x22)
  const twins = sameKeyTwins(addr(0x22))
  assert.deepEqual(twins.map(twin => twin.chain), ['GAIA', 'BTC', 'BTC', 'LTC', 'LTC', 'DOGE', 'BCH', 'XRP', 'ZEC', 'BNB', 'ETH', 'TRON'])
  for (const twin of twins) {
    const parsed = parseForChain(twin.address, twin.chain)
    assert(parsed && Buffer.from(parsed.hash!).equals(Buffer.from(bytes)), `${twin.chain} ${twin.address}`)
    assert.equal(normalizeAddress(twin.address), twin.address, 'already in the comparison form')
    if (twin.chain !== 'BNB') assert(isChainAddress(twin.address, twin.chain), `the node reads ${twin.address} as ${twin.chain}`)
  }
  // Ozone's own twins of the BTC P2WPKH address are among them (it has no THORChain branch).
  const btc = parseForChain(twins[1].address, 'BTC')!
  for (const twin of keyTwins(btc)) assert(twins.some(item => item.address === twin.address), twin.key)
  assert.deepEqual(sameKeyTwins(toBech32Thor32()), [], 'a contract account has no key')
  assert.deepEqual(sameKeyTwins('not an address'), [])
})

const toBech32Thor32 = () => (require('@cosmjs/encoding') as typeof import('@cosmjs/encoding')).toBech32('thor', new Uint8Array(32).fill(9))

test('the packaged default asks Ozone\'s live API about every address, with the snapshot as the backup', async () => {
  const key = loadPrivateKey(generateSigningKey().seedHex)
  let now = Date.parse('2026-09-28T12:00:00Z')
  let up = true
  let calls = 0
  const listedOnline = addr(3)
  const client = createOzoneClient({
    url: 'https://ozone.example/api/screen', responseSigners: [key.publicKey.spec], clock: () => now,
    fetchImpl: async input => {
      calls++
      if (!up) throw new TypeError('fetch failed')
      const address = new URL(String(input)).searchParams.get('address')!
      const status = address === listedOnline ? 'flagged' : 'clean'
      return new Response(JSON.stringify({ address, flagged: status === 'flagged', attestation: attachSignature(DOMAIN_SCREEN_RESPONSE, {
        type: 'ozone.screen.v1' as const, id: 'a1', issuedAt: new Date(now).toISOString(), policy: { flagAt: 'high' },
        snapshot: { version: 1790000000, builtAt: new Date(now - HOUR).toISOString(), sha256: 'ab'.repeat(32) },
        results: [{ input: address, chain: 'THOR', keys: [], valid: true, status, risk: 'none', reasons: [] }],
      } as never, key) }), { status: 200 })
    },
  })
  const dir = tempDir()
  try {
    // A fresh local snapshot (one hour old) that lists addr(5) and does not know addr(3) yet.
    const provider = createOzoneProvider({
      snapshot: snapshotAt(now - HOUR, [{ address: addr(5), chain: 'THOR' }]), online: client, secondOpinion: true,
      freshSnapshotMs: DAY, clock: () => now,
    })
    const { screener } = makeScreener({ dir, provider, clock: () => now, chains: ['THOR'] })
    const target = (address: string) => [{ address, chain: 'THOR', purpose: 'withdraw_recipient' }]
    // The live signed answer decides a clean snapshot verdict, and refuses what the snapshot missed.
    assert.deepEqual(await screener.screen(target(addr(1))), { degraded: false })
    await assert.rejects(screener.screen(target(listedOnline)), (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    assert.equal(calls, 2)
    // A snapshot flag stays final (no online call); an online outage leaves the fresh snapshot's verdict.
    await assert.rejects(screener.screen(target(addr(5))), V2ScreeningRefusedError)
    assert.equal(calls, 2)
    up = false
    now += 11 * 60_000
    assert.deepEqual(await screener.screen(target(addr(2))), { degraded: false })
    assert.deepEqual(logLines(dir).map(line => [line.address, line.result, line.basis]), [
      [addr(1), 'clean', 'ozone_online'], [listedOnline, 'flagged', 'ozone_online'], [addr(5), 'flagged', 'ozone_snapshot'],
      [addr(2), 'clean', 'snapshot_fallback'],
    ])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('docs promise: a verdict resting on the snapshot because the live API gave none is a fallback: marked for deposits, refused when strict', async () => {
  let now = Date.parse('2026-09-28T12:00:00Z')
  let strict = false
  const dir = tempDir()
  try {
    // Ozone's live API is down; the local snapshot is fresh (one hour old).
    const provider = createOzoneProvider({
      snapshot: snapshotAt(now - HOUR), online: { screen: async () => { throw new OzoneUnavailableError('http_5xx') } }, secondOpinion: true,
      freshSnapshotMs: DAY, clock: () => now, cooldownMs: 1_000,
    })
    const screener = createScreener({ provider, log: createScreeningLog({ dir, clock: () => now }), chains: ['THOR'], strict: () => strict, clock: () => now })
    const target = (seed: number, purpose: string) => [{ address: addr(seed), chain: 'THOR', purpose }]
    // Before the fix both passed as a full screening: the deposit approval was unmarked and strict accepted it.
    assert.deepEqual(await screener.screen(target(1, 'deposit_depositor'), { allowDegraded: true }), { degraded: true },
      'a deposit approval made on the backup is marked')
    assert.deepEqual(await screener.screen(target(2, 'withdraw_recipient')), { degraded: false }, 'a relay may use the fresh backup')
    assert.equal(screener.mode(), 'ozone')
    strict = true
    for (const options of [{ allowDegraded: true }, {}]) {
      await assert.rejects(screener.screen(target(3, 'deposit_depositor'), options), V2ScreeningUnavailableError, 'strict refuses every fallback')
    }
    assert.equal(screener.mode(), 'unavailable', 'a strict node that cannot reach the live API screens nothing new')
    assert.equal(screener.canServe(), false, 'and sends no heartbeat')
    assert.deepEqual(logLines(dir).map(line => [line.address, line.basis]), [[addr(1), 'snapshot_fallback'], [addr(2), 'snapshot_fallback']])
    // With the snapshot as the primary basis (second opinion off), a fresh snapshot verdict is no fallback.
    const snapshotFirst = createScreener({ provider: createOzoneProvider({ snapshot: snapshotAt(now - HOUR), freshSnapshotMs: DAY, clock: () => now }),
      log: createScreeningLog({ dir, clock: () => now }), chains: ['THOR'], strict: () => true, clock: () => now })
    assert.deepEqual(await snapshotFirst.screen(target(4, 'deposit_depositor'), { allowDegraded: true }), { degraded: false })
    assert.equal(snapshotFirst.mode(), 'ozone')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('screening log files are per UTC day, append-only and private', () => {
  const dir = tempDir()
  try {
    let now = Date.parse('2026-09-26T23:59:59Z')
    const log = createScreeningLog({ dir, clock: () => now })
    log.append([{ address: THOR_A, chain: 'THOR', purposes: ['withdraw_recipient'], result: 'clean', basis: 'ozone_online' }])
    now += 2_000
    log.append([{ address: THOR_A, chain: 'THOR', purposes: ['withdraw_recipient'], result: 'clean', basis: 'ozone_snapshot', snapshotVersion: 'v1', snapshotAgeSeconds: 5 }])
    assert.deepEqual(readdirSync(dir).sort(), ['screening-2026-09-26.jsonl', 'screening-2026-09-27.jsonl'])
    for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
    assert.equal(log.readSince(now - 10_000).length, 2)
    assert.deepEqual(log.readSince(now - 1_000).map(entry => [entry.snapshotVersion, entry.snapshotAgeSeconds]), [['v1', 5]])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('audit: the screening record is bounded per UTC day and in total; a full record refuses new screenings and says so', async () => {
  const dir = tempDir()
  try {
    let now = Date.parse('2026-09-26T10:00:00Z')
    const log = createScreeningLog({ dir, clock: () => now, maxDayBytes: 4_096, maxTotalBytes: 10_240 })
    const decision = (seed: number) => ({ address: addr(seed), chain: 'THOR', purposes: ['withdraw_recipient'], result: 'clean' as const, basis: 'ozone_online' as const })
    // Before the fix every decision was appended, without any bound.
    let seed = 0
    assert.throws(() => { for (;;) log.append([decision(++seed)]) }, (error: unknown) => error instanceof ScreeningRecordFullError && error.bound === 'day')
    const today = join(dir, 'screening-2026-09-26.jsonl')
    assert(statSync(today).size <= 4_096, 'the refused decision was not written')
    assert.equal(log.full!(), 'day')
    // A screener on the full record: a new decision cannot be recorded, so it is not used (evidence duty).
    const { screener } = makeScreener({ log, clock: () => now, online: async () => ({ flagged: false }) })
    await assert.rejects(screener.screen([{ address: addr(900), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
    assert.equal(screener.mode(), 'unavailable')
    assert.equal(screener.canServe(), false, 'no heartbeat while nothing new can be recorded')
    assert.equal(screener.describe().record_full, 'day')
    // Errata E-75, the recheck of release B: nor does a retry within the fresh 10 minutes pass on the verdict the failed write left: a clean verdict is remembered after its line.
    now += 60_000
    await assert.rejects(screener.screen([{ address: addr(900), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
    // The next UTC day has room again.
    now += 24 * HOUR
    assert.equal(log.full!(), undefined)
    assert.equal(screener.mode(), 'ozone')
    await screener.screen([{ address: addr(900), chain: 'THOR', purpose: 'withdraw_recipient' }])
    assert.ok(readFileSync(join(dir, 'screening-2026-09-27.jsonl'), 'utf8').includes(addr(900)), 'and this one is on the record')
    // The total bound: days fill up until archiving whole days makes room.
    assert.throws(() => { for (;;) log.append([decision(++seed)]) }, ScreeningRecordFullError)
    now += 24 * HOUR
    assert.throws(() => { for (;;) log.append([decision(++seed)]) }, (error: unknown) => error instanceof ScreeningRecordFullError && error.bound === 'total')
    assert.equal(log.full!(), 'total')
    mkdirSync(join(dir, 'archive'))
    renameSync(today, join(dir, 'archive', 'screening-2026-09-26.jsonl'))
    now += 61_000
    assert.equal(log.full!(), undefined, 'an archived day makes room')
    log.append([decision(++seed)])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('audit: restore streams the window and survives an oversized, corrupt or unreadable day file; degraded screening waits instead', async () => {
  const dir = tempDir()
  try {
    let now = Date.parse('2026-09-27T10:00:00Z')
    const flaggedLine = JSON.stringify({ v: 1, at: '2026-09-27T09:00:00.000Z', address: addr(7), chain: 'THOR', purposes: ['withdraw_recipient'],
      result: 'flagged', basis: 'ozone_online' })
    const cleanLine = JSON.stringify({ v: 1, at: '2026-09-27T09:30:00.000Z', address: addr(8), chain: 'THOR', purposes: ['withdraw_recipient'],
      result: 'clean', basis: 'ozone_online' })
    // Readable: garbage, an overlong line and a torn last line around two online verdicts.
    writeFileSync(join(dir, 'screening-2026-09-27.jsonl'), ['not json', 'x'.repeat(70_000), flaggedLine, cleanLine, '{"v":1,"at":"2026'].join('\n'), { mode: 0o600 })
    // Unreadable: yesterday's file past the day bound, and a directory named like a day file.
    writeFileSync(join(dir, 'screening-2026-09-26.jsonl'), cleanLine.padEnd(300_000, ' ') + '\n', { mode: 0o600 })
    mkdirSync(join(dir, 'screening-2026-09-25.jsonl'))
    const log = createScreeningLog({ dir, clock: () => now, maxDayBytes: 200_000, maxTotalBytes: 1_000_000 })
    const lines: string[] = []
    const scanned: string[] = []
    assert.deepEqual(log.scan!(now - 3 * 24 * HOUR, entry => { scanned.push(entry.address) }), { complete: false })
    assert.deepEqual(scanned, [addr(7), addr(8)], 'the readable file is read in full, line by line')
    // A stale snapshot: every clean decision is degraded (allowed for an attestation only).
    const screener = createScreener({
      provider: createOzoneProvider({ snapshot: snapshotAt(now - 30 * HOUR), clock: () => now }),
      log, chains: [], strict: () => false, clock: () => now, warn: line => { lines.push(line) },
    })
    // Before the fix restore() threw (a directory, or a file past the string limit) and the node never started.
    assert.equal(screener.restore(), 2)
    assert.match(lines.join('\n'), /could not be read in full at start/)
    // A known flag still refuses; a degraded pass waits one recent window (a flag may be missing).
    await assert.rejects(screener.screen([{ address: addr(7), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    await assert.rejects(screener.screen([{ address: addr(9), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }),
      V2ScreeningUnavailableError)
    now += 24 * HOUR + 1
    assert.deepEqual(await screener.screen([{ address: addr(9), chain: 'THOR', purpose: 'deposit_depositor' }], { allowDegraded: true }),
      { degraded: true })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// --- Ozone's signed snapshots (ozone-next's client, vendored in ./ozone-client) ------

const ozoneSigner = loadPrivateKey(generateSigningKey().seedHex)
const otherSigner = loadPrivateKey(generateSigningKey().seedHex)
const LAZARUS = '0x098b716b8aaf21512996dc57eb0615e2383e2f96'
const buildOzone = (version: number, flaggedKeys: string[], signer = ozoneSigner): BuiltSnapshot => buildSnapshot({
  version, builtAt: new Date(version * 1000).toISOString(),
  sources: [{ id: 'ofac_sdn', name: 'OFAC SDN', kind: 'sanctions', entries: flaggedKeys.length }],
  records: flaggedKeys.map(key => ({ key, reasons: [{ code: 'OFAC_SDN', source: 'ofac_sdn', category: 'sanctions', risk: 'severe', text: 'Listed' }] })),
  payloadUrl: `./${version}`,
}, signer)
/** Ozone's snapshot endpoint: the latest manifest, and payloads by version. */
const ozoneMirror = (state: { latest?: BuiltSnapshot; down?: boolean }, published: BuiltSnapshot[]) => {
  const calls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input))
    if (state.down) throw new TypeError('fetch failed')
    const url = new URL(String(input))
    if (url.pathname.endsWith('/snapshot')) return new Response(JSON.stringify(state.latest!.manifest), { status: 200 })
    const found = published.find(item => String(item.manifest.version) === url.pathname.split('/').pop())
    return found ? new Response(new Uint8Array(found.payload), { status: 200 }) : new Response('missing', { status: 404 })
  }) as typeof fetch
  return { fetchImpl, calls }
}

test('an Ozone snapshot signed by a pinned key screens locally: nothing leaves the node while it is fresh', async () => {
  const dir = tempDir()
  try {
    const v1 = buildOzone(1_790_000_000, [`evm:${LAZARUS}`, `thor:${addr(5)}`])
    const { fetchImpl } = ozoneMirror({ latest: v1 }, [v1])
    const source = createOzoneSnapshotSource({
      trustedKeys: [ozoneSigner.publicKey.spec], manifestUrls: ['https://ozone.example/api/v1/snapshot'],
      cacheDir: join(dir, 'ozone-snapshot'), fetch: fetchImpl,
    })
    assert.equal(source.info(), undefined)
    await source.refresh()
    assert.deepEqual(source.info(), { version: '1790000000', createdAt: 1_790_000_000_000, sha256: v1.manifest.payload.sha256 })
    let onlineCalls = 0
    const now = 1_790_000_000_000 + 2 * HOUR
    const provider = createOzoneProvider({
      snapshot: source, freshSnapshotMs: DAY, clock: () => now,
      online: { screen: async () => { onlineCalls++; return { flagged: false } } },
    })
    const { screener } = makeScreener({ dir, provider, clock: () => now, chains: ['THOR', 'ETH', 'BSC', 'DOT'] })
    await screener.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }])
    await assert.rejects(screener.screen([{ address: addr(5).toUpperCase(), chain: 'THOR', purpose: 'withdraw_recipient' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    // EVM addresses are one key on every EVM chain, in any letter case.
    await assert.rejects(screener.screen([{ address: '0x098B716B8Aaf21512996dC57EB0615e2383E2f96', chain: 'BSC', purpose: 'memo_destination' }]),
      V2ScreeningRefusedError)
    // Chains Ozone cannot validate are refused, not passed.
    await assert.rejects(screener.screen([{ address: '15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5', chain: 'DOT', purpose: 'memo_destination' }]),
      (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
    assert.equal(onlineCalls, 0, 'a fresh snapshot answers alone')
    assert.deepEqual(logLines(dir).map(line => [line.result, line.basis, line.snapshot_version, line.snapshot_age_s, line.ozone_reference]), [
      ['clean', 'ozone_snapshot', '1790000000', 7_200, 'oz:v1790000000:clean'],
      ['flagged', 'ozone_snapshot', '1790000000', 7_200, 'oz:v1790000000:flagged:OFAC_SDN'],
      ['flagged', 'ozone_snapshot', '1790000000', 7_200, 'oz:v1790000000:flagged:OFAC_SDN'],
      ['unscreenable', 'ozone_unsupported', undefined, undefined, undefined],
    ])
    // A second opinion asks Ozone online about every address the snapshot finds clean.
    const second = createOzoneProvider({
      snapshot: source, freshSnapshotMs: DAY, secondOpinion: true, clock: () => now,
      online: { screen: async () => { onlineCalls++; return { flagged: false } } },
    })
    await second.screen([{ address: addr(2), chain: 'THOR' }])
    assert.equal(onlineCalls, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Ozone snapshots: stale ones are degraded (strict refuses), forged or older ones are refused, the cache survives an outage', async () => {
  const dir = tempDir()
  try {
    const v1 = buildOzone(1_790_000_000, [`evm:${LAZARUS}`])
    const v2 = buildOzone(1_790_000_600, [`evm:${LAZARUS}`, `thor:${addr(6)}`])
    const forged = buildOzone(1_790_001_200, [], otherSigner)
    const state: { latest?: BuiltSnapshot; down?: boolean } = { latest: v1 }
    const { fetchImpl } = ozoneMirror(state, [v1, v2, forged])
    const options = {
      trustedKeys: [ozoneSigner.publicKey.spec], manifestUrls: ['https://ozone.example/api/v1/snapshot'],
      cacheDir: join(dir, 'ozone-snapshot'), fetch: fetchImpl,
    }
    const source = createOzoneSnapshotSource(options)
    await source.refresh()
    state.latest = v2
    await source.refresh()
    assert.equal(source.info()!.version, '1790000600')
    // A snapshot signed by a key that is not pinned, or an older version, never replaces it.
    state.latest = forged
    await assert.rejects(source.refresh(), /refresh failed/)
    state.latest = v1
    await assert.rejects(source.refresh(), /refresh failed/)
    assert.equal(source.info()!.version, '1790000600')
    // Ozone down, the node restarts: the verified cache screens, with its original age.
    state.down = true
    const restarted = createOzoneSnapshotSource(options)
    await assert.rejects(restarted.refresh(), /refresh failed/)
    assert.equal(restarted.info()!.version, '1790000600')
    // Two days old: past the 24 h limit, so degraded; the online API is down too.
    const now = 1_790_000_600_000 + 2 * DAY
    const provider = createOzoneProvider({ snapshot: restarted, freshSnapshotMs: DAY, clock: () => now,
      online: { screen: async () => { throw new OzoneUnavailableError('network') } } })
    const lenient = makeScreener({ dir: join(dir, 'lenient'), provider, clock: () => now, chains: ['THOR'] }).screener
    assert.deepEqual(await lenient.screen([{ address: addr(1), chain: 'THOR', purpose: 'depositor' }], { allowDegraded: true }), { degraded: true })
    await assert.rejects(lenient.screen([{ address: addr(1), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningUnavailableError)
    await assert.rejects(lenient.screen([{ address: addr(6), chain: 'THOR', purpose: 'depositor' }]), V2ScreeningRefusedError)
    const strict = makeScreener({ dir: join(dir, 'strict'), provider, clock: () => now, strict: true, chains: ['THOR'] }).screener
    await assert.rejects(strict.screen([{ address: addr(1), chain: 'THOR', purpose: 'depositor' }], { allowDegraded: true }), V2ScreeningUnavailableError)
    // A local file is a mirror too (an operator's copy, or another node's cache).
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(v2.manifest))
    writeFileSync(join(dir, '1790000600'), v2.payload)
    const local = createOzoneSnapshotSource({ trustedKeys: [ozoneSigner.publicKey.spec], manifestUrls: [pathToFileURL(join(dir, 'latest.json')).toString()] })
    await local.refresh()
    assert.equal(local.info()!.version, '1790000600')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('multi-part snapshots: a payload split into parts of at most 3.5 MB verifies, loads, survives a restart, and a bad part is refused', async () => {
  const dir = tempDir()
  try {
    // About 3.9 MB compressed: more than one 3.5 MB part (Ozone splits above 3.5 MB for hosts with a response cap).
    const filler = Array.from({ length: 160_000 }, () => `evm:0x${randomBytes(20).toString('hex')}`)
    const buildParts = (version: number, extra: string[]) => buildSnapshot({
      version, builtAt: new Date(version * 1000).toISOString(),
      sources: [{ id: 'ofac_sdn', name: 'OFAC SDN', kind: 'sanctions', entries: filler.length + extra.length }],
      records: [...filler, ...extra].map(key => ({ key, reasons: [{ code: 'OFAC_SDN', source: 'ofac_sdn', category: 'sanctions', risk: 'severe', text: 'Listed' }] })),
      payloadUrl: `./${version}`, partSize: 3_500_000,
    }, ozoneSigner)
    const v1 = buildParts(1_790_000_000, [`evm:${LAZARUS}`, `thor:${addr(5)}`])
    const parts = v1.manifest.payload.parts!
    assert(parts.length >= 2, 'the payload is split')
    assert(parts.every(part => part.size <= 3_500_000))
    assert.equal(parts.reduce((sum, part) => sum + part.size, 0), v1.manifest.payload.size)
    // A static mirror that serves the manifest and the parts only (never the whole payload).
    const served: Record<string, Uint8Array> = {}
    const publish = (built: BuiltSnapshot) => {
      let offset = 0
      for (const [index, part] of built.manifest.payload.parts!.entries()) {
        served[`/api/v1/${built.manifest.version}.${index}`] = built.payload.subarray(offset, offset + part.size)
        offset += part.size
      }
    }
    const state: { latest: BuiltSnapshot; down?: boolean } = { latest: v1 }
    const requested: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      requested.push(path)
      if (state.down) throw new TypeError('fetch failed')
      if (path === '/api/v1/snapshot') return new Response(JSON.stringify(state.latest.manifest), { status: 200 })
      return served[path] ? new Response(new Uint8Array(served[path]), { status: 200 }) : new Response('missing', { status: 404 })
    }) as typeof fetch
    publish(v1)
    const options = {
      trustedKeys: [ozoneSigner.publicKey.spec], manifestUrls: ['https://ozone.example/api/v1/snapshot'],
      cacheDir: join(dir, 'ozone-snapshot'), fetch: fetchImpl,
    }
    const source = createOzoneSnapshotSource(options)
    await source.refresh()
    assert.equal(source.info()!.version, '1790000000')
    assert.deepEqual(requested.filter(path => path !== '/api/v1/snapshot'), parts.map((_part, index) => `/api/v1/1790000000.${index}`))
    const now = 1_790_000_000_000 + HOUR
    const screenWith = (snapshot: OzoneSnapshotSource) => makeScreener({
      dir: join(dir, `log-${Math.random()}`), clock: () => now, chains: ['THOR', 'ETH'],
      provider: createOzoneProvider({ snapshot, freshSnapshotMs: DAY, clock: () => now }),
    }).screener
    const screener = screenWith(source)
    await assert.rejects(screener.screen([{ address: LAZARUS, chain: 'ETH', purpose: 'memo_destination' }]), V2ScreeningRefusedError)
    await assert.rejects(screener.screen([{ address: addr(5), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningRefusedError)
    await screener.screen([{ address: addr(6), chain: 'THOR', purpose: 'withdraw_recipient' }])
    // A restart during an outage loads the verified parts' payload from the cache.
    state.down = true
    const restarted = createOzoneSnapshotSource(options)
    await assert.rejects(restarted.refresh(), /refresh failed/)
    assert.equal(restarted.info()!.version, '1790000000')
    await assert.rejects(screenWith(restarted).screen([{ address: LAZARUS, chain: 'ETH', purpose: 'memo_destination' }]), V2ScreeningRefusedError)
    state.down = false
    // A newer version with a corrupted part, then with a missing part: refused, the verified one stays.
    const v2 = buildParts(1_790_000_600, [`evm:${LAZARUS}`, `thor:${addr(5)}`, `thor:${addr(6)}`])
    publish(v2)
    state.latest = v2
    const genuine = served['/api/v1/1790000600.1']
    served['/api/v1/1790000600.1'] = Uint8Array.from(genuine, (byte, index) => (index === 0 ? byte ^ 1 : byte))
    await assert.rejects(source.refresh(), /refresh failed/)
    delete served['/api/v1/1790000600.1']
    await assert.rejects(source.refresh(), /refresh failed/)
    // A part longer than the manifest says is cut off at its declared size, never read further.
    served['/api/v1/1790000600.1'] = new Uint8Array([...genuine, 0])
    await assert.rejects(source.refresh(), /refresh failed/)
    assert.equal(source.info()!.version, '1790000000')
    // The genuine parts load.
    served['/api/v1/1790000600.1'] = genuine
    await source.refresh()
    assert.equal(source.info()!.version, '1790000600')
    await assert.rejects(screenWith(source).screen([{ address: addr(6), chain: 'THOR', purpose: 'withdraw_recipient' }]), V2ScreeningRefusedError)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the Ozone snapshot cache keeps the current and the previous payload only (review M3)', () => {
  const dir = tempDir()
  try {
    for (const name of ['payload-1.json.gz', 'payload-2.json.gz', 'payload-3.json.gz', 'payload-4.json.gz', 'payload-5.json.gz.tmp', 'manifest.json']) {
      writeFileSync(join(dir, name), 'x')
    }
    assert.equal(pruneSnapshotCache(dir, 4), 2)
    assert.deepEqual(readdirSync(dir).sort(), ['manifest.json', 'payload-3.json.gz', 'payload-4.json.gz', 'payload-5.json.gz.tmp'])
    // A newer payload being written is never touched.
    writeFileSync(join(dir, 'payload-6.json.gz'), 'x')
    assert.equal(pruneSnapshotCache(dir, 4), 0)
    assert.equal(pruneSnapshotCache(join(dir, 'missing'), 4), 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('D10: flags() decides and records like screen(), and returns each flag with its evidence instead of refusing', async () => {
  let now = Date.parse('2026-09-28T10:00:00Z')
  let up = true
  const dir = tempDir()
  try {
    const provider = createOzoneProvider({
      snapshot: snapshotAt(now - HOUR, [{ address: addr(5), chain: 'THOR' }]),
      online: { screen: async address => {
        if (!up) throw new OzoneUnavailableError('network')
        return { flagged: address === addr(2), reference: address === addr(2) ? 'ofac_sdn' : undefined }
      } },
      secondOpinion: true, freshSnapshotMs: DAY, clock: () => now, cooldownMs: 1_000,
    })
    const screener = createScreener({ provider, log: createScreeningLog({ dir, clock: () => now }), chains: ['THOR'], strict: () => false, clock: () => now })
    const target = (seed: number, purpose = 'pending_deposit_source', optional = false) => ({ address: addr(seed), chain: 'THOR', purpose, optional })
    assert.deepEqual(await screener.flags!([target(1)]), { flags: [], unscreenable: false, unavailable: false })
    const online = { address: addr(2), chain: 'THOR', purposes: ['pending_deposit_source'], basis: 'ozone_online', reference: 'ofac_sdn',
      snapshotVersion: 'v42' }
    assert.deepEqual(await screener.flags!([target(2)]), { flags: [online], unscreenable: false, unavailable: false })
    // A remembered online flag keeps its evidence (no second online call, no new record line).
    up = false
    const again = await screener.flags!([target(2, 'pending_shield_subwallet')])
    assert.deepEqual(again.flags.map(flag => [flag.basis, flag.reference]), [['ozone_online', 'ofac_sdn']])
    // A snapshot flag cites the snapshot version; a twin's flag comes with the address's own.
    const snapshot = await screener.flags!([target(1), target(5, 'pending_deposit_source_twin', true)])
    assert.deepEqual(snapshot.flags, [{ address: addr(5), chain: 'THOR', purposes: ['pending_deposit_source_twin'], basis: 'ozone_snapshot',
      reference: 'snapshot:v42', snapshotVersion: 'v42' }])
    // Never a flag: an address that cannot be screened, or has no verdict now (a remembered clean one is used).
    const ada = { address: 'addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x', chain: 'ADA' }
    assert.deepEqual(await screener.flags!([{ ...ada, purpose: 'pending_deposit_source' }]), { flags: [], unscreenable: true, unavailable: false })
    assert.deepEqual(await screener.flags!([target(1), { ...ada, purpose: 'pending_deposit_source_twin', optional: true }]),
      { flags: [], unscreenable: false, unavailable: false }, 'an optional twin that cannot be screened is skipped')
    now += 2 * HOUR // past the fresh memory; the snapshot (three hours old) is the fallback of the live API
    const strictScreener = createScreener({ provider, log: createScreeningLog({ dir, clock: () => now }), chains: ['THOR'], strict: () => true, clock: () => now })
    assert.deepEqual(await strictScreener.flags!([target(3)]), { flags: [], unscreenable: false, unavailable: true }, 'strict: no fallback verdict')
    const lines = logLines(dir)
    assert.deepEqual(lines.map(line => [line.address, line.result, line.basis]), [
      [addr(1), 'clean', 'ozone_online'], [addr(2), 'flagged', 'ozone_online'], [addr(5), 'flagged', 'ozone_snapshot'],
      [ada.address, 'unscreenable', 'chain_policy'], [ada.address, 'unscreenable', 'chain_policy'],
    ])
    // A full record: nothing new is decided, so nothing is flagged either.
    const full = createScreeningLog({ dir: tempDir(), clock: () => now, maxDayBytes: 1_024, maxTotalBytes: 1_024 })
    let seed = 0
    assert.throws(() => { for (;;) full.append([{ address: addr(++seed % 200), chain: 'THOR', purposes: ['x'], result: 'clean', basis: 'ozone_online' }]) },
      ScreeningRecordFullError)
    up = true
    const onFull = createScreener({ provider, log: full, chains: ['THOR'], strict: () => false, clock: () => now })
    await assert.rejects(onFull.flags!([target(2)]), V2ScreeningUnavailableError)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('D10: a reject vote is recorded with the decision it rests on: the entry, the reason, the outcome and the transaction', () => {
  const dir = tempDir()
  try {
    const now = Date.parse('2026-09-28T10:00:00Z')
    const log = createScreeningLog({ dir, clock: () => now })
    const base = { address: addr(2), chain: 'THOR', purposes: ['pending_deposit_reject_vote'], result: 'flagged' as const, basis: 'ozone_online' as const,
      ozoneReference: 'ofac_sdn' }
    log.append([{ ...base, vote: { pendingId: 7, kind: 'deposit', reason: 'Ozone flag: source THOR:x', outcome: 'decided' } }])
    log.append([{ ...base, vote: { pendingId: 7, kind: 'deposit', reason: 'Ozone flag: source THOR:x', outcome: 'cast', transactionHash: 'AB'.repeat(32) } }])
    assert.deepEqual(logLines(dir).map(line => line.vote), [
      { pending_id: 7, kind: 'deposit', reason: 'Ozone flag: source THOR:x', outcome: 'decided' },
      { pending_id: 7, kind: 'deposit', reason: 'Ozone flag: source THOR:x', outcome: 'cast', tx: 'AB'.repeat(32) },
    ])
    assert.equal(logLines(dir)[0].ozone_reference, 'ofac_sdn')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
