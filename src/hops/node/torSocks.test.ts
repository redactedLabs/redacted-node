import assert = require('node:assert/strict')
import test = require('node:test')
import { createServer as createHttpServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { AddressInfo, connect, createServer, Server as NetServer, Socket } from 'node:net'

import { clientAddressBucket, clientAddressPrefix } from '../../v2/clientKeys'
import { onionV3HostOf } from '../protocol/endpoints'
import { createGossip, peerBase } from './gossip'
import { createOnionFetch, parseTorSocks, socksConnect } from './torSocks'

const ONION = onionV3HostOf(new Uint8Array(32).fill(7))
const OTHER_ONION = onionV3HostOf(new Uint8Array(32).fill(9))

const listen = <T extends Server | NetServer>(server: T): Promise<number> =>
  new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
const close = (server: Server | NetServer): Promise<void> => new Promise(resolve => server.close(() => resolve()))

type SocksRequest = { atyp: number; host: string; port: number }

/**
 * A SOCKS5 port as Tor's answers it (no authentication, CONNECT by name): every connection goes to `target` on this host, whatever name it
 * asks for; `reply` other than 0 refuses; `silent` never answers the greeting.
 */
const socksServer = (target: () => number, options: { reply?: number; silent?: boolean } = {}) => {
  const requests: SocksRequest[] = []
  let connections = 0
  const sockets = new Set<Socket>()
  const server = createServer(client => {
    connections++
    sockets.add(client)
    client.on('error', () => undefined)
    client.on('close', () => sockets.delete(client))
    let buffer = Buffer.alloc(0)
    let stage = 0
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (options.silent) return
      if (stage === 0) {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
        const methods = [...buffer.subarray(2, 2 + buffer[1])]
        buffer = buffer.subarray(2 + buffer[1])
        client.write(Buffer.from([5, methods.includes(0) ? 0 : 0xff]))
        stage = 1
      }
      if (stage === 1) {
        if (buffer.length < 5) return
        const atyp = buffer[3]
        const length = atyp === 3 ? 7 + buffer[4] : atyp === 1 ? 10 : 22
        if (buffer.length < length) return
        const host = atyp === 3 ? buffer.subarray(5, 5 + buffer[4]).toString('ascii') : buffer.subarray(4, length - 2).toString('hex')
        requests.push({ atyp, host, port: buffer.readUInt16BE(length - 2) })
        const rest = buffer.subarray(length)
        stage = 2
        client.removeListener('data', onData)
        if (options.reply) {
          client.end(Buffer.from([5, options.reply, 0, 1, 0, 0, 0, 0, 0, 0]))
          return
        }
        const upstream = connect(target(), '127.0.0.1', () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
          if (rest.length) upstream.write(rest)
          client.pipe(upstream)
          upstream.pipe(client)
        })
        upstream.on('error', () => client.destroy())
        sockets.add(upstream)
        upstream.on('close', () => sockets.delete(upstream))
      }
    }
    client.on('data', onData)
  })
  return {
    server, requests, connections: () => connections,
    stop: async () => { for (const socket of sockets) socket.destroy(); await close(server) },
  }
}

type Seen = { method: string; url: string; host: string; type?: string; body: string }

const peerServer = (answer: (req: IncomingMessage, res: ServerResponse, body: string) => void) => {
  const seen: Seen[] = []
  const firstBytes: Buffer[] = []
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method ?? '', url: req.url ?? '', host: req.headers.host ?? '', type: req.headers['content-type'], body })
      answer(req, res, body)
    })
  })
  server.on('connection', socket => socket.once('data', chunk => firstBytes.push(Buffer.from(chunk))))
  return { server, seen, firstBytes }
}

test('HOPS_TOR_SOCKS: host:port of a SOCKS port (a name, IPv4 or a bracketed IPv6 address), never a .onion name itself', () => {
  assert.deepEqual(parseTorSocks('127.0.0.1:9050'), { host: '127.0.0.1', port: 9050 })
  assert.deepEqual(parseTorSocks(' localhost:9150 '), { host: 'localhost', port: 9150 })
  assert.deepEqual(parseTorSocks('[::1]:9050'), { host: '::1', port: 9050 })
  assert.deepEqual(parseTorSocks('tor:9050'), { host: 'tor', port: 9050 })
  for (const bad of ['127.0.0.1', '9050', '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:09050', '[::1:9050', '[nope]:9050', '::1:9050', 'socks5://127.0.0.1:9050',
    `${ONION}:9050`, 'a b:9050', '-tor:9050', '']) assert.equal(parseTorSocks(bad), undefined, bad)
})

test('the .onion fetch: through the SOCKS port by name (address type 3, so this host never looks it up), http and https, the answer as fetch gives it', async () => {
  const peer = peerServer((req, res, body) => {
    if (req.url === '/hops/v1/moved') { res.writeHead(302, { location: 'https://elsewhere.example/' }); res.end(); return }
    if (req.url === '/hops/v1/long') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ pad: 'x'.repeat(5_000) })); return }
    res.writeHead(req.method === 'POST' ? 202 : 200, { 'content-type': 'application/json', 'x-peer': 'yes' })
    res.end(JSON.stringify({ method: req.method, url: req.url, body }))
  })
  const peerPort = await listen(peer.server)
  const socks = socksServer(() => peerPort)
  const socksPort = await listen(socks.server)
  try {
    const onionFetch = createOnionFetch({ socks: { host: '127.0.0.1', port: socksPort }, maxAnswerBytes: 4_096 })
    const got = await onionFetch(`http://${ONION}/hops/v1/second-proof/ab?pi_digest=cd`)
    assert.equal(got.status, 200)
    assert.equal(got.ok, true)
    assert.equal(got.headers.get('x-peer'), 'yes')
    assert.deepEqual(await got.json(), { method: 'GET', url: '/hops/v1/second-proof/ab?pi_digest=cd', body: '' })
    assert.deepEqual(socks.requests[0], { atyp: 3, host: ONION, port: 80 })
    assert.equal(peer.seen[0].host, ONION)
    const posted = await onionFetch(`http://${OTHER_ONION}:8080/hops/v1/gossip/second-proof`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' })
    assert.equal(posted.status, 202)
    assert.deepEqual(await posted.json(), { method: 'POST', url: '/hops/v1/gossip/second-proof', body: '{"a":1}' })
    assert.deepEqual(socks.requests[1], { atyp: 3, host: OTHER_ONION, port: 8080 })
    assert.deepEqual([peer.seen[1].host, peer.seen[1].type], [`${OTHER_ONION}:8080`, 'application/json'])
    // A redirect is never followed: `redirect: 'error'` refuses it, otherwise the 3xx comes back.
    await assert.rejects(onionFetch(`http://${ONION}/hops/v1/moved`, { redirect: 'error' }), /redirect/)
    assert.equal((await onionFetch(`http://${ONION}/hops/v1/moved`)).status, 302)
    // An answer longer than the bound is refused.
    await assert.rejects(onionFetch(`http://${ONION}/hops/v1/long`), /too long/)
    // https: TLS through the tunnel with the .onion name as SNI (the peer here speaks plain http, so the handshake fails; nothing in clear).
    const before = peer.firstBytes.length
    await assert.rejects(onionFetch(`https://${ONION}/hops/v1/node`))
    const hello = peer.firstBytes[before]
    assert.equal(hello[0], 0x16, 'a TLS handshake record')
    assert.ok(hello.includes(Buffer.from(ONION, 'ascii')), 'the server name is the .onion host')
    assert.deepEqual(socks.requests[socks.requests.length - 1], { atyp: 3, host: ONION, port: 443 })
    // Only .onion hosts, only http(s): nothing reaches the SOCKS port otherwise.
    const connections = socks.connections()
    await assert.rejects(onionFetch('https://node.example/hops/v1/node'), /Only \.onion hosts/)
    await assert.rejects(onionFetch(`ftp://${ONION}/x`), /Only http and https/)
    await assert.rejects(onionFetch(`http://user:pw@${ONION}/x`), /credentials/)
    assert.equal(socks.connections(), connections)
  } finally {
    await socks.stop()
    await close(peer.server)
  }
})

test('the .onion fetch: a refusal of the SOCKS port, a port that never answers (the caller\'s signal ends it) and one that is not there all fail, none hangs', async () => {
  const refusing = socksServer(() => 1, { reply: 4 })
  const silent = socksServer(() => 1, { silent: true })
  const refusingPort = await listen(refusing.server)
  const silentPort = await listen(silent.server)
  const gone = createServer()
  const gonePort = await listen(gone)
  await close(gone)
  try {
    await assert.rejects(createOnionFetch({ socks: { host: '127.0.0.1', port: refusingPort } })(`http://${ONION}/hops/v1/node`), /refused \(reply 4\)/)
    const started = Date.now()
    await assert.rejects(createOnionFetch({ socks: { host: '127.0.0.1', port: silentPort } })(`http://${ONION}/hops/v1/node`, { signal: AbortSignal.timeout(200) }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError')
    assert.ok(Date.now() - started < 5_000)
    await assert.rejects(createOnionFetch({ socks: { host: '127.0.0.1', port: silentPort }, timeoutMs: 200 })(`http://${ONION}/hops/v1/node`),
      (error: unknown) => error instanceof Error && /abort|timeout/i.test(`${error.name} ${error.message}`), 'the default time limit')
    await assert.rejects(createOnionFetch({ socks: { host: '127.0.0.1', port: gonePort } })(`http://${ONION}/hops/v1/node`), /ECONNREFUSED/)
    await assert.rejects(socksConnect({ host: '127.0.0.1', port: refusingPort }, 'x'.repeat(256), 80), /1 to 255 bytes/)
  } finally {
    await refusing.stop()
    await silent.stop()
  }
})

test('gossip peers: a .onion endpoint only with HOPS_TOR_SOCKS (a v3 address whose checksum holds; http only for exactly <56>.onion, as release C registers it)', () => {
  // Without the SOCKS port: never a base, so never asked (the plain fetch would look the name up by DNS).
  for (const onion of [`http://${ONION}/hops/v1`, `https://${ONION}/hops/v1`, `https://www.${ONION}`]) assert.equal(peerBase(onion, true, false), undefined, onion)
  assert.equal(peerBase(`http://${ONION}/hops/v1`, false, true), `http://${ONION}/hops/v1`)
  assert.equal(peerBase(`http://${ONION}:8080`, false, true), `http://${ONION}:8080/hops/v1`)
  assert.equal(peerBase(`https://${ONION}/private-api/hops/v1`, false, true), `https://${ONION}/private-api/hops/v1`)
  assert.equal(peerBase(`https://www.${ONION}`, false, true), `https://www.${ONION}/hops/v1`)
  const typo = `${ONION.slice(0, 10)}${ONION[10] === 'a' ? 'b' : 'a'}${ONION.slice(11)}`
  for (const bad of [`http://www.${ONION}`, `http://${typo}`, `https://${typo}`, 'http://expyuzz4wqqyqhjn.onion', 'https://abc.onion', `ftp://${ONION}`, `http://${ONION}/?x=1`]) {
    assert.equal(peerBase(bad, true, true), undefined, bad)
  }
  // Nothing else changes: plain http still only to this host with permission.
  assert.equal(peerBase('http://node.example', true, true), undefined)
  assert.equal(peerBase('http://127.0.0.1:43001', true, true), 'http://127.0.0.1:43001/hops/v1')
  assert.equal(peerBase('https://node.example/private-api', false, true), 'https://node.example/private-api/hops/v1')
})

test('gossip: .onion peers go through the onion fetch and nowhere else; without it they are skipped and counted, the others asked as before', async () => {
  const proof = { nullifier: 'ab'.repeat(32), stmtId: 1 as const, publicInputs: new Uint8Array(8), proof: new Uint8Array(8), piDigest: 'cd'.repeat(32) }
  const peers = async () => [`http://${ONION}/hops/v1`, `https://${OTHER_ONION}`, 'https://node.example/private-api/hops/v1']
  const answer = () => new Response(JSON.stringify({ stmt_id: 1, public_inputs: 'AA==', proof: 'AA==' }), { status: 200 })
  const plain: string[] = []
  const counted: Array<[string, number]> = []
  const metrics = { count: (name: string, by = 1) => { counted.push([name, by]) } } as any
  const withoutTor = createGossip({ peers, fetch: (async (url: string) => { plain.push(url); return answer() }) as typeof fetch, metrics })
  assert.equal(await withoutTor.push(proof as any), 1)
  assert.deepEqual(plain, ['https://node.example/private-api/hops/v1/gossip/second-proof'])
  assert.ok(counted.some(([name, by]) => name === 'hops.gossip.onion_skipped' && by === 2))
  plain.length = 0
  const onion: string[] = []
  const withTor = createGossip({
    peers, fetch: (async (url: string) => { plain.push(url); return new Response('{}', { status: 404 }) }) as typeof fetch,
    onionFetch: async (url, init) => { onion.push(`${init?.method} ${url} ${init?.redirect} ${init?.signal ? 'signal' : 'none'}`); return answer() },
  })
  // The two onion peers took it; the clear one said 404.
  assert.equal(await withTor.push(proof as any), 2)
  assert.deepEqual(onion.sort(), [`POST http://${ONION}/hops/v1/gossip/second-proof error signal`, `POST https://${OTHER_ONION}/hops/v1/gossip/second-proof error signal`])
  assert.deepEqual(plain, ['https://node.example/private-api/hops/v1/gossip/second-proof'])
  // A pull asks the peers at once (G7 review 1): the clear one says 404, the onion peer answers through the onion fetch.
  plain.length = 0
  onion.length = 0
  const pulling = createGossip({
    peers: async () => ['https://node.example/private-api/hops/v1', `http://${ONION}/hops/v1`],
    fetch: (async (url: string) => { plain.push(url); return new Response('{}', { status: 404 }) }) as typeof fetch,
    onionFetch: async (url, init) => { onion.push(`${init?.method} ${url}`); return answer() },
  })
  assert.deepEqual(await pulling.pull('ab'.repeat(32), 'ef'.repeat(32)), { nullifier: 'ab'.repeat(32), stmt_id: 1, public_inputs: 'AA==', proof: 'AA==' })
  assert.deepEqual(plain, [`https://node.example/private-api/hops/v1/second-proof/${'ab'.repeat(32)}?pi_digest=${'ef'.repeat(32)}`])
  assert.deepEqual(onion, [`GET http://${ONION}/hops/v1/second-proof/${'ab'.repeat(32)}?pi_digest=${'ef'.repeat(32)}`])
  // Without the onion fetch the same pull never reaches the onion peer.
  plain.length = 0
  const clearOnly = createGossip({ peers: async () => [`http://${ONION}/hops/v1`], fetch: (async (url: string) => { plain.push(url); return answer() }) as typeof fetch })
  assert.equal(await clearOnly.pull('ab'.repeat(32)), undefined)
  assert.deepEqual(plain, [])
})

test('an onion service\'s circuit addresses (fc00:dead:beef:4dad::/96, HiddenServiceExportCircuitID): each circuit one client, all of them one network', () => {
  const a = clientAddressBucket('fc00:dead:beef:4dad::1:2')
  const b = clientAddressBucket('fc00:dead:beef:4dad::ffff:ffff')
  assert.notEqual(a, b)
  assert.equal(a, 'fc00:dead:beef:4dad:0:0:1:2/128')
  assert.equal(clientAddressBucket('FC00:DEAD:BEEF:4DAD:0:0:1:2'), a)
  assert.equal(clientAddressPrefix('fc00:dead:beef:4dad::1:2'), clientAddressPrefix('fc00:dead:beef:4dad::ffff:ffff'))
  // Outside the /96 nothing changes: one /64 a client.
  assert.equal(clientAddressBucket('fc00:dead:beef:4dad:1::5'), 'fc00:dead:beef:4dad::/64')
  assert.equal(clientAddressBucket('fc00:dead:beef:4dad:1::6'), 'fc00:dead:beef:4dad::/64')
  assert.equal(clientAddressBucket('2001:db8:1:2::5'), '2001:db8:1:2::/64')
  assert.equal(clientAddressBucket('203.0.113.7'), '203.0.113.7')
})
