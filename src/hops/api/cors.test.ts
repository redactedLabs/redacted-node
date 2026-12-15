import assert = require('node:assert/strict')
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test = require('node:test')

import express = require('express')
import { Router } from 'express'

import { parseHopsConfig } from '../config'
import { DriveProver } from '../node/driveProver'
import { generateDriveKeyPair } from '../node/driveSeal'
import { screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'
import { mountHopsApi } from './serve'

// The blocker the SDK scout found (errata E-78): nodes took only an exact list of origins, so third-party frontends and IPFS gateways could not call
// `/hops/v1` from a browser, though the docs and the IPFS release assume they can. The routes are public and carry no cookies and no credentials: any
// origin may call them by default, an operator may restrict them, and no protection of a state-changing route depends on where a browser page came from.

const proxy = startMock({})
const base = {
  REDACTED_CHAIN_ID: 'hops-localnet-1', REDACTED_RPC: 'http://127.0.0.1:26657', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true',
  REDACTED_PROXY: 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3', HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k',
  HOPS_ATTEST_KEY_FILE: '/run/credentials/redacted-node.service/hops-attest.key', HOPS_INDEPENDENT_VERIFIER: 'mock',
}
const IPFS = 'https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.dweb.link'
const THIRD_PARTY = 'https://wallet.third-party.example'
const VALID_ID = 'ab'.repeat(32)

let node: TestNode
const servers: Server[] = []

/** The node's router behind the node's own mount (main.ts), with the settings a hops.env gives. */
const serve = async (router: Router, env: Record<string, string> = {}) => {
  const app = express()
  mountHopsApi(app, router, { ...parseHopsConfig({ ...base, ...env }), requireHttps: env.REQUIRE_HTTPS === 'true', allowLoopbackHttp: false })
  const server = createServer(app)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/hops/v1`
}
const preflight = (url: string, origin: string, method: string) => fetch(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': 'content-type' } })

// With return kits on (Stage A) and the drive role on (Stage B), so that POST /return-kit and POST /drive read their bodies like the other routes
// (off, they answer 503 whatever they are sent). The drive role's prover is never reached here: nothing sent is a sealed envelope.
const driveDir = mkdtempSync(join(tmpdir(), 'hops-cors-drive-'))
test.before(async () => {
  node = await startTestNode(proxy, { seed: 64, accounting: screenedTable(proxy).accounting, returnKits: {},
    drive: { keys: { current: generateDriveKeyPair(), storeKey: randomBytes(32) }, prover: {} as DriveProver, runtimeDir: driveDir } })
})
test.after(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  await node?.close()
  rmSync(driveDir, { recursive: true, force: true })
})

test('any origin by default: a preflight and an answer from an IPFS gateway, a third-party frontend and a sandboxed page, with no credentials ever allowed', async () => {
  const api = await serve(node.node.router)
  for (const origin of [IPFS, THIRD_PARTY, 'null', 'http://localhost:5173']) {
    for (const [path, method] of [['/relay', 'POST'], ['/attest/deposit', 'POST'], [`/blob/${VALID_ID}`, 'PUT'], ['/second-proof', 'POST']]) {
      const answer = await preflight(`${api}${path}`, origin, method)
      assert.equal(answer.status, 204, `${origin} ${path}`)
      assert.equal(answer.headers.get('access-control-allow-origin'), '*', `${origin} ${path}`)
      assert.match(answer.headers.get('access-control-allow-methods') ?? '', new RegExp(method))
      assert.match(answer.headers.get('access-control-allow-headers') ?? '', /content-type/i)
      assert.equal(answer.headers.get('access-control-allow-credentials'), null, 'never with credentials')
    }
    const read = await fetch(`${api}/node`, { headers: { origin } })
    assert.equal(read.status, 200)
    assert.equal(read.headers.get('access-control-allow-origin'), '*')
    assert.equal(read.headers.get('access-control-allow-credentials'), null)
    assert.match(read.headers.get('access-control-expose-headers') ?? '', /Retry-After/, 'a client reads when to come back')
    assert.equal(read.headers.get('set-cookie'), null, 'no cookie, so nothing a browser could send along')
  }
  // `*` written out, as the box writes it.
  const written = await serve(node.node.router, { CORS_ORIGIN: '*' })
  assert.equal((await fetch(`${written}/node`, { headers: { origin: IPFS } })).headers.get('access-control-allow-origin'), '*')
})

test('an operator may restrict: exact origins only, and empty closes browsers altogether', async () => {
  const api = await serve(node.node.router, { CORS_ORIGIN: `https://app.example.org,${IPFS}` })
  for (const listed of ['https://app.example.org', IPFS]) {
    const answer = await preflight(`${api}/relay`, listed, 'POST')
    assert.equal(answer.headers.get('access-control-allow-origin'), listed)
    assert.match(answer.headers.get('vary') ?? '', /Origin/, 'a shared cache keeps the answers apart')
  }
  for (const other of [THIRD_PARTY, 'null', 'https://app.example.org.attacker.example']) {
    assert.equal((await preflight(`${api}/relay`, other, 'POST')).headers.get('access-control-allow-origin'), null, other)
    assert.equal((await fetch(`${api}/node`, { headers: { origin: other } })).headers.get('access-control-allow-origin'), null, other)
  }
  const closed = await serve(node.node.router, { CORS_ORIGIN: '' })
  assert.equal((await fetch(`${closed}/node`, { headers: { origin: IPFS } })).headers.get('access-control-allow-origin'), null)
})

test('every state-changing route refuses the same with or without a foreign Origin or a cookie: none of its protections reads them', async () => {
  const api = await serve(node.node.router)
  // The router's routes: a new state-changing route has to be added here, and looked at.
  const routes = (node.node.router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack.flatMap(layer => (layer.route
    ? Object.keys(layer.route.methods).filter(method => method !== 'get' && method !== 'head').map(method => `${method.toUpperCase()} ${layer.route!.path}`) : []))
  const requests: Record<string, { path: string; body: unknown }> = {
    'POST /relay': { path: '/relay', body: { msgs: [] } },
    // FU-N12: a read in a POST body (the status token stays out of URLs); it changes nothing, and its token is its only credential.
    'POST /relay/held': { path: '/relay/held', body: { hold_token: 'x' } },
    'POST /attest/deposit': { path: '/attest/deposit', body: { depositor: 'x' } },
    'POST /attest/return': { path: '/attest/return', body: { account: 'x' } },
    'POST /attest/screened-return': { path: '/attest/screened-return', body: { account: 'x' } },
    // Errata E-90: the leaf over one pending entry, named by its id only.
    'POST /attest/own-return-admit': { path: '/attest/own-return-admit', body: { id: 'x' } },
    'POST /second-proof': { path: '/second-proof', body: { nullifier: 'x' } },
    'POST /gossip/second-proof': { path: '/gossip/second-proof', body: { nullifier: 'x' } },
    // Stage A: a return kit holds no secret and no credential; its limits know a client by its address only.
    'POST /return-kit': { path: '/return-kit', body: { v: 1, account: 'x' } },
    // Stage B: a driver package is sealed to the node's key and authenticates itself; its limits know a client by its address only.
    'POST /drive': { path: '/drive', body: { v: 1, sealed: 'x' } },
    'PUT /blob/:id': { path: `/blob/${VALID_ID}`, body: { token: 'x' } },
  }
  assert.deepEqual(routes.sort(), Object.keys(requests).sort())
  for (const [route, { path, body }] of Object.entries(requests)) {
    const send = async (headers: Record<string, string>) => {
      const answer = await fetch(`${api}${path}`, { method: route.split(' ')[0], headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
      return { status: answer.status, body: await answer.json(), cookie: answer.headers.get('set-cookie') }
    }
    const plain = await send({})
    assert.ok(plain.status >= 400 && plain.status < 500, `${route}: the request is refused on its content (${plain.status})`)
    assert.deepEqual(await send({ origin: THIRD_PARTY }), plain, `${route}, foreign origin`)
    assert.deepEqual(await send({ origin: 'null', cookie: 'session=1', referer: `${IPFS}/` }), plain, `${route}, a cookie and a referer`)
    assert.equal(plain.cookie, null)
  }
  // A request a page could send without a preflight (a form's text/plain) is no JSON to any route: nothing is parsed from it.
  const simple = await fetch(`${api}/relay`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: THIRD_PARTY }, body: JSON.stringify({ msgs: [{ exit_lock: {} }] }) })
  assert.ok(simple.status >= 400 && simple.status < 500)
})

test('the per-client limits and the https gate hold for any origin: a page from another origin shares its client\'s limit and can read the refusal', async () => {
  const api = await serve(node.node.router)
  const origins = [THIRD_PARTY, IPFS, 'null']
  let busy: Response | undefined
  for (let index = 0; index < 60 && !busy; index++) {
    const answer = await fetch(`${api}/attest/deposit`, { method: 'POST', headers: { 'content-type': 'application/json', origin: origins[index % origins.length] }, body: '{}' })
    if (answer.status === 429) busy = answer
  }
  assert.ok(busy, 'the limit of a client (20 a minute) counts across origins')
  assert.equal(busy!.headers.get('access-control-allow-origin'), '*')
  assert.equal(busy!.headers.get('retry-after'), '60')
  const gated = await serve(node.node.router, { REQUIRE_HTTPS: 'true' })
  const refused = await fetch(`${gated}/node`, { headers: { origin: THIRD_PARTY } })
  assert.equal(refused.status, 421, 'REQUIRE_HTTPS is not an origin matter')
  assert.equal(refused.headers.get('access-control-allow-origin'), '*')
})
