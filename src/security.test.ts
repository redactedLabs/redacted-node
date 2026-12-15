import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import http = require('node:http')
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import express = require('express')

import {
  isLoopbackAddress, parseCorsOrigins, parseListenSettings, parseRequireHttps, parseRequireHttpsAllowLoopbackHttp, parseTrustProxyHops,
  requireHttpsGate, trustProxySetting,
} from './security'

test('CORS is fail-closed and accepts only explicit origins', () => {
  assert.equal(parseCorsOrigins(undefined), false)
  assert.equal(parseCorsOrigins(''), false)
  assert.deepEqual(
    parseCorsOrigins('https://rujira.network, https://preview.example'),
    ['https://rujira.network', 'https://preview.example'],
  )
  assert.throws(() => parseCorsOrigins('*'), /wildcard access is not allowed/)
  assert.throws(
    () => parseCorsOrigins('https://rujira.network,*'),
    /wildcard access is not allowed/,
  )
})

test('audit: the unpackaged service listens on loopback unless another address is set explicitly, with a warning', () => {
  // Before the fix src/api.ts listened on every interface (no host) with no setting to change it.
  assert.deepEqual(parseListenSettings({}), { port: 8080, host: '127.0.0.1', loopback: true })
  assert.deepEqual(parseListenSettings({ PORT: '18082', LISTEN_HOST: '::1' }), { port: 18082, host: '::1', loopback: true })
  for (const host of ['0.0.0.0', '::', '192.0.2.10']) {
    const settings = parseListenSettings({ LISTEN_HOST: host })
    assert.equal(settings.loopback, false, host)
    assert.match(settings.warning!, /serves the API on port 8080 to the network directly/)
  }
  for (const bad of [{ LISTEN_HOST: 'localhost' }, { LISTEN_HOST: 'example.com' }, { PORT: '0' }, { PORT: '65536' }, { PORT: 'x' }]) {
    assert.throws(() => parseListenSettings(bad), /LISTEN_HOST|PORT/, JSON.stringify(bad))
  }
  const api = readFileSync(join(__dirname, 'api.ts'), 'utf8')
  assert.match(api, /httpServer\.listen\(listen\.port, listen\.host, /)
  assert.match(api, /app\.set\('trust proxy', trustProxySetting\(trustProxyHops, !tcp\)\)/)
  assert.doesNotMatch(api, /app\.set\('trust proxy', trustProxyHops/, 'never a bare hop count')
})

test('audit: forwarded headers count only on connections from this host', () => {
  assert.equal(parseTrustProxyHops(undefined), 0)
  assert.throws(() => parseTrustProxyHops('9'), /TRUST_PROXY_HOPS/)
  assert.equal(trustProxySetting(0, false), false)
  const tcp = trustProxySetting(1, false) as (address: string | undefined, index: number) => boolean
  for (const local of ['127.0.0.1', '127.9.8.7', '::1', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1']) assert.equal(tcp(local, 0), true, local)
  // A direct peer, and a TCP peer that already disconnected (no address), are their own clients.
  for (const remote of ['10.0.0.5', '198.51.100.20', '::ffff:10.0.0.5', '2001:db8::1', undefined, '']) {
    assert.equal(tcp(remote, 0), false, String(remote))
  }
  assert.equal(tcp('198.51.100.20', 1), false, 'never more hops than configured')
  const unix = trustProxySetting(1, true) as (address: string | undefined, index: number) => boolean
  assert.equal(unix(undefined, 0), true, 'every peer of the Unix socket is on this host')
  const two = trustProxySetting(2, false) as (address: string | undefined, index: number) => boolean
  assert.deepEqual([two('127.0.0.1', 0), two('203.0.113.9', 1), two('198.51.100.1', 2)], [true, true, false])
  assert.equal(isLoopbackAddress('[::1]'), true)
  assert.equal(isLoopbackAddress('128.0.0.1'), false)
})

test('audit vn35: REQUIRE_HTTPS and its loopback escape hatch parse to a fixed boolean', () => {
  for (const value of [undefined, '', 'false']) assert.equal(parseRequireHttps(value), false, String(value))
  assert.equal(parseRequireHttps('true'), true)
  for (const bad of ['1', 'yes', 'TRUE']) assert.throws(() => parseRequireHttps(bad), /REQUIRE_HTTPS/, bad)
  for (const value of [undefined, '', 'false']) assert.equal(parseRequireHttpsAllowLoopbackHttp(value), false, String(value))
  assert.equal(parseRequireHttpsAllowLoopbackHttp('true'), true)
  assert.throws(() => parseRequireHttpsAllowLoopbackHttp('yes'), /REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP/)
})

test('audit vn35: the packaged node is wired to refuse plain http (packaging/bootstrap.cjs pins REQUIRE_HTTPS separately)', () => {
  const api = readFileSync(join(__dirname, 'api.ts'), 'utf8')
  assert.match(api, /app\.use\(requireHttpsGate\(requireHttps, requireHttpsAllowLoopbackHttp\)\)/)
  // Mounted before any route, so nothing behind it answers a refused request.
  assert(api.indexOf("app.use(requireHttpsGate(") < api.indexOf('app.get("/"'))
})

// A service gated by requireHttpsGate, trusting `hops` proxies the way src/api.ts does.
const serveGate = async (options: { hops: number; unixSocket: boolean; requireHttps: boolean; allowLoopbackHttp?: boolean }) => {
  const app = express()
  app.set('trust proxy', trustProxySetting(options.hops, options.unixSocket))
  app.use(requireHttpsGate(options.requireHttps, options.allowLoopbackHttp ?? false))
  app.get('/', (_req, res) => { res.json({ ok: true }) })
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}
const getStatus = (port: number, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> =>
  new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, headers }, response => {
      let body = ''
      response.on('data', chunk => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode!, body: body ? JSON.parse(body) : undefined }))
    }).on('error', reject)
  })

test('audit vn35: REQUIRE_HTTPS refuses plain http, accepts a trusted forwarded https, and ignores the header when proxies are not trusted', async () => {
  // A trusted proxy hop, as the packaged node trusts nginx: refused until it forwards https.
  const trusted = await serveGate({ hops: 1, unixSocket: false, requireHttps: true })
  try {
    const port = (trusted.address() as { port: number }).port
    const plain = await getStatus(port)
    assert.equal(plain.status, 421)
    assert.deepEqual(plain.body, { error: 'This node requires https.', code: 'HTTPS_REQUIRED', kind: 'https_required' })
    assert.equal((await getStatus(port, { 'x-forwarded-proto': 'https' })).status, 200)
    // Neither http nor a garbled value is https.
    assert.equal((await getStatus(port, { 'x-forwarded-proto': 'http' })).status, 421)
  } finally { trusted.close() }
  // TRUST_PROXY_HOPS=0: the header is never consulted, whatever it claims (never a bare hop count either way).
  const untrusted = await serveGate({ hops: 0, unixSocket: false, requireHttps: true })
  try {
    const port = (untrusted.address() as { port: number }).port
    assert.equal((await getStatus(port, { 'x-forwarded-proto': 'https' })).status, 421, 'zero trusted hops trusts nobody')
  } finally { untrusted.close() }
  // Off (the default outside the packaged runtime): every request passes, forwarded or not.
  const off = await serveGate({ hops: 0, unixSocket: false, requireHttps: false })
  try {
    const port = (off.address() as { port: number }).port
    assert.equal((await getStatus(port)).status, 200)
    assert.equal((await getStatus(port, { 'x-forwarded-proto': 'https' })).status, 200)
  } finally { off.close() }
})

test('audit vn35: REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP is a loopback-only development exception, refused unless set', async () => {
  const loopback = await serveGate({ hops: 0, unixSocket: false, requireHttps: true, allowLoopbackHttp: true })
  try {
    // This test's own direct peer is 127.0.0.1.
    assert.equal((await getStatus((loopback.address() as { port: number }).port)).status, 200)
  } finally { loopback.close() }
  const without = await serveGate({ hops: 0, unixSocket: false, requireHttps: true })
  try {
    assert.equal((await getStatus((without.address() as { port: number }).port)).status, 421, 'the same loopback peer, without the escape hatch')
  } finally { without.close() }
  const external = Object.values(networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal)
  if (!external) return
  const app = express()
  app.set('trust proxy', trustProxySetting(0, false))
  app.use(requireHttpsGate(true, true))
  app.get('/', (_req, res) => { res.json({ ok: true }) })
  const server = http.createServer(app)
  server.listen(0, external.address)
  await once(server, 'listening')
  try {
    const response = await new Promise<{ status: number }>((resolve, reject) => {
      http.get({ host: external.address, port: (server.address() as { port: number }).port, localAddress: external.address }, res =>
        resolve({ status: res.statusCode! })).on('error', reject)
    })
    assert.equal(response.status, 421, 'the escape hatch is loopback-only: a direct peer on another interface is still refused')
  } finally { server.close() }
})

// A service that answers each request's req.ip, trusting one proxy hop the way src/api.ts does.
const serveIp = async (listenArgs: unknown[], unixSocket: boolean) => {
  const app = express()
  app.set('trust proxy', trustProxySetting(1, unixSocket))
  app.get('/ip', (req, res) => { res.json({ ip: req.ip ?? null }) })
  const server = http.createServer(app)
  server.listen(...(listenArgs as [number, string]))
  await once(server, 'listening')
  return server
}
const ipOf = (options: http.RequestOptions): Promise<string | null> => new Promise((resolve, reject) => {
  http.get({ ...options, path: '/ip', headers: { 'x-forwarded-for': '198.51.100.21' } }, response => {
    let body = ''
    response.on('data', chunk => { body += chunk })
    response.on('end', () => resolve(JSON.parse(body).ip))
  }).on('error', reject)
})

test('audit: through a local proxy the forwarded client counts; a peer on another interface cannot choose its identity', async () => {
  const loopback = await serveIp([0, '127.0.0.1'], false)
  try {
    assert.equal(await ipOf({ host: '127.0.0.1', port: (loopback.address() as { port: number }).port }), '198.51.100.21')
  } finally { loopback.close() }
  const dir = mkdtempSync(join(tmpdir(), 'redacted-ip-'))
  const socketPath = join(dir, 'api.sock')
  const unix = await serveIp([socketPath], true)
  try {
    assert.equal(await ipOf({ socketPath }), '198.51.100.21', 'nginx on the Unix socket forwards the client')
  } finally { unix.close(); rmSync(dir, { recursive: true, force: true }) }
  // A non-loopback address of this host: its peer is not local, so its header is ignored.
  const external = Object.values(networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal)
  if (!external) return
  const lan = await serveIp([0, external.address], false)
  try {
    const seen = await ipOf({ host: external.address, port: (lan.address() as { port: number }).port, localAddress: external.address })
    assert.equal(seen?.replace(/^::ffff:/, ''), external.address, 'a direct peer is its own client, whatever it forwards')
  } finally { lan.close() }
})
