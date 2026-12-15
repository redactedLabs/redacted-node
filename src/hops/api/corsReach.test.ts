import assert = require('node:assert/strict')
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import test = require('node:test')
import { randomBytes } from 'node:crypto'

import express = require('express')
import { instantiate2Address } from '@cosmjs/cosmwasm-stargate'

import { createHopsRouter } from './router'
import { mountHopsApi } from './serve'
import { createSponsorship, DEFAULT_SPONSORSHIP } from '../node/sponsorship'
import { accountSaltOf } from '../protocol/messages'
import { address } from '../testing/harness'
import { SLH_DSA_SHA2_128S, slhKeygenFromSeeds } from '../primitives/slhdsa'
import { deploymentOf } from '../protocol/deployment'
import { accountCreateDigest } from '../protocol/signed'
import { testSign } from '../testing/client'

// Errata E-78, recheck of the CORS decision: what `*` adds, pinned. A page's JSON POST now passes preflight from each visitor's address, so it can draw on the node-wide daily
// limits (not only the per-client ones), as a script holding those addresses always could. The relay route's 300 a minute is no new reach: a text/plain POST needs no preflight
// and is counted before its body is read. One signed creation is replayed against a fake chain here; on a real chain each needs a fresh pop_safe, which binds only salt and address.

const RUNE = 100_000_000n
const fee = { denom: 'rune', amount: '1000000' } // launch-strict/dao-proposals/step-2-proxy.json
const DEPLOYMENT = deploymentOf('hops-localnet-1', address(1, 32))
const ACCOUNT_CODE = Buffer.alloc(32, 0x5f)
const SAFE = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, Buffer.alloc(48, 7))
const UNSIGNED = { full_vk: randomBytes(32).toString('hex'), safe_vk: Buffer.from(SAFE.publicKey).toString('hex'), slot_root: '33'.repeat(32), slot_count: 1024,
  dest_commit: '44'.repeat(32), policy: null, loosen_delay: 14_400 }
const SALT = accountSaltOf(DEPLOYMENT.deploymentId, UNSIGNED)
const PARAMS = { ...UNSIGNED, pop_safe: Buffer.from(testSign(SAFE, accountCreateDigest(DEPLOYMENT, instantiate2Address(ACCOUNT_CODE, DEPLOYMENT.proxy, SALT, 'thor'), SALT))).toString('base64') }
const creation = JSON.stringify({ msgs: [{ create_account: { params: PARAMS } }] })
const header = () => JSON.stringify({ msgs: [{ header_commit: { commitment: randomBytes(32).toString('hex') } }] })

const FOREIGN = 'https://hostile.example'
const servers: Server[] = []
test.after(async () => { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))) })

const start = async (corsOrigin: string[] | string | boolean) => {
  let now = Date.UTC(2026, 9, 31, 1, 0, 0)
  const ledger = { balance: 100_000n * RUNE, txs: 0 }
  const snapshot = {
    height: 1_000, at: 0,
    config: { accountCreationFee: fee, maxExpiryDelta: 100_000, refusedRecipients: [], verifier: 'thor1verifier', ownFundsFastPath: true, accountCodeChecksum: ACCOUNT_CODE },
    mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: false, emergencyExitOpen: false, depositsOpen: true, newAccountsPaused: false },
    mimir: { pauseNewAccounts: false, strictScreening: false, pauseDeposits: false, depositCap: 0, incidentMode: false, values: {} },
    keyRegistered: true,
  }
  // The defaults a node runs with, unchanged.
  const sponsorship = createSponsorship({ clock: () => now })
  const relay = {
    deployment: DEPLOYMENT, operator: address(2),
    chain: { height: async () => 1_000, balances: async () => new Map([['rune', ledger.balance]]) },
    monitor: { snapshot: () => snapshot, signerGate: () => ({ open: true }) },
    submitter: { address: address(3), async submit(_messages: unknown[], options?: { funds?: Array<{ denom: string; amount: string }> }) {
      ledger.balance -= BigInt(options?.funds?.[0]?.amount ?? '0') + 2_000_000n
      ledger.txs += 1
      return { txHash: ledger.txs.toString(16).padStart(64, '0').toUpperCase() }
    } },
    independent: { verify: async () => true },
    sponsorship,
  } as never
  const router = createHopsRouter({ info: { operator: address(2), attestVk: new Uint8Array(32), deploymentId: DEPLOYMENT.deploymentId, chainId: 'hops-localnet-1', proxy: DEPLOYMENT.proxy,
    version: 'x', roles: ['relay'], maxHoldBlocks: 0, maxBatchWindow: 0, relayer: address(3) }, monitor: (relay as { monitor: never }).monitor, relay, clock: () => now } as never)
  const app = express()
  // As the box's main.ts does behind its TLS proxy, so each visitor is its own client.
  app.set('trust proxy', 1)
  mountHopsApi(app, router, { corsOrigin: corsOrigin as never, requireHttps: false, allowLoopbackHttp: false })
  const server = createServer(app)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hops/v1/relay`
  const post = (visitor: string, body: string, contentType = 'application/json') => fetch(url, { method: 'POST', headers: { 'content-type': contentType, origin: FOREIGN, 'x-forwarded-for': visitor }, body })
  const preflight = (visitor: string) => fetch(url, { method: 'OPTIONS', headers: { origin: FOREIGN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type', 'x-forwarded-for': visitor } })
  return { post, preflight, ledger, sponsorship, tick: () => { now += 61_000 } }
}

const visitor = (index: number) => `198.51.${100 + Math.floor(index / 250)}.${1 + index % 250}`

test('A: with *, 50 visitors of a foreign page at 10 JSON creations each use up the node-wide 500; visitor 51 is refused for the day', async () => {
  const node = await start('*')
  assert.equal(DEFAULT_SPONSORSHIP.perDay, 500)
  assert.equal((await node.preflight(visitor(0))).headers.get('access-control-allow-origin'), '*')
  let accepted = 0
  for (let index = 0; index < 50; index++) {
    if (index % 25 === 0) node.tick() // 250 a minute stays under the relay route's 300
    for (let call = 0; call < 10; call++) if ((await node.post(visitor(index), creation)).status === 200) accepted++
  }
  node.tick()
  const refused = await node.post(visitor(50), creation)
  const body = await refused.json() as { code: string; kind: string }
  const status = node.sponsorship.status()
  assert.equal(accepted, 500)
  assert.deepEqual([refused.status, body.code, body.kind], [429, 'SPONSORSHIP_LIMIT', 'budget'])
  assert.equal(BigInt(status.spent), 500n * 1_000_000n, 'at the launch fee the count stops first: 5 RUNE of the 20 RUNE budget')
})

test('B: with *, 100 visitors at 50 fee-less relays each use up the node-wide 5,000; spent_today does not move', async () => {
  const node = await start('*')
  let accepted = 0
  for (let index = 0; index < 100; index++) {
    if (index % 5 === 0) node.tick() // 250 a minute
    for (let call = 0; call < 30; call++) if ((await node.post(visitor(index), header())).status === 200) accepted++
    node.tick() // the route's 30 a minute per client
    for (let call = 0; call < 20; call++) if ((await node.post(visitor(index), header())).status === 200) accepted++
  }
  node.tick()
  const refused = await node.post(visitor(100), header())
  const body = await refused.json() as { code: string; kind: string }
  const status = node.sponsorship.status()
  assert.equal(accepted, 5_000)
  assert.deepEqual([refused.status, body.code, body.kind], [429, 'RELAY_QUOTA', 'feeless_budget'])
  assert.equal(status.spent, '0')
})

test('C: with an exact list, JSON gets no preflight answer, but a text/plain POST (no preflight in a browser) still fills the relay route\'s 300 a minute for everyone', async () => {
  const node = await start(['https://app.example.org'])
  assert.equal((await node.preflight(visitor(0))).headers.get('access-control-allow-origin'), null, 'a browser stops the JSON POST here')
  let counted = 0
  for (let index = 0; index < 10; index++) {
    for (let call = 0; call < 30; call++) {
      const answer = await node.post(visitor(index), creation, 'text/plain')
      if (answer.status === 400) counted++
    }
  }
  const honest = await node.post(visitor(200), creation)
  const body = await honest.json() as { code: string }
  assert.equal(counted, 300)
  assert.deepEqual([honest.status, body.code], [429, 'BUSY'])
  assert.equal(node.sponsorship.status().sponsored, 0, 'the daily counters were not reachable this way')
})
