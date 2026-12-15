import assert = require('node:assert/strict')
import test = require('node:test')

import express = require('express')
import { randomBytes } from 'node:crypto'
import { AddressInfo } from 'node:net'

import { createBlobStore } from '../node/blobStore'
import { toHex } from '../primitives/bytes'
import { sha256 } from '../primitives/hash'
import { createHopsRouter, HopsApiDeps } from './router'

// The router's per-client limits mean per minute (errata E-75, the recheck of release B): before, a client that never paused for 60 s got `perClient` requests in total.

const start = async (clock: () => number, limits?: HopsApiDeps['limits']) => {
  const router = createHopsRouter({
    info: { operator: 'thor1op', attestVk: new Uint8Array(32), deploymentId: new Uint8Array(32), chainId: 'c', proxy: 'thor1proxy', version: 'v', roles: ['relay', 'attest'], maxHoldBlocks: 0, maxBatchWindow: 0, relayer: 'thor1relayer' },
    monitor: { snapshot: () => undefined, nodeGate: () => ({ open: false, reason: 'node_state_unknown' }) } as unknown as HopsApiDeps['monitor'],
    clock, ...(limits ? { limits } : {}),
  })
  const app = express()
  app.use('/hops/v1', router)
  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hops/v1`
  return { base, close: () => new Promise(resolve => server.close(resolve)) }
}
const ask = async (url: string, post = false) => (await fetch(url, post ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' } : {})).status

test('a steady client under the limit is never refused, however long it goes on: relay, attest and the general limit', async () => {
  let now = 1_800_000_000_000
  const node = await start(() => now)
  try {
    for (const [path, post, perMinute, minutes] of [['/relay', true, 29, 4], ['/attest/deposit', true, 19, 4], ['/node', false, 119, 3]] as const) {
      const every = Math.ceil(60_000 / perMinute)
      for (let count = 0; count < perMinute * minutes; count++) {
        const status = await ask(`${node.base}${path}`, post)
        assert.notEqual(status, 429, `${path} at ${perMinute} a minute, request ${count}`)
        now += every
      }
    }
  } finally { await node.close() }
})

test('a flood gets the limit in any minute, and no more: 30 relays, then 429 with Retry-After until the first of them is a minute old', async () => {
  let now = 1_800_000_000_000
  const node = await start(() => now)
  try {
    const flood = async (count: number) => {
      const answers = []
      for (let index = 0; index < count; index++) answers.push(await ask(`${node.base}/relay`, true))
      return answers.filter(status => status !== 429).length
    }
    assert.equal(await flood(40), 30)
    const refused = await fetch(`${node.base}/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.deepEqual([refused.status, refused.headers.get('retry-after')], [429, '60'])
    now += 59_999
    assert.equal(await flood(5), 0, 'one millisecond short of the minute')
    now += 1
    assert.equal(await flood(40), 30)
    // Half now, half 30 s later: the older half leaves first, and only that much room comes back.
    now += 60_000
    assert.equal(await flood(15), 15)
    now += 30_000
    assert.equal(await flood(40), 15)
    now += 30_000
    assert.equal(await flood(40), 15)
  } finally { await node.close() }
})

test('the limits are each its own: another route and the configured numbers', async () => {
  let now = 1_800_000_000_000
  const node = await start(() => now, { relayPerClientPerMinute: 3, perClientPerMinute: 5 })
  try {
    for (let index = 0; index < 3; index++) assert.notEqual(await ask(`${node.base}/relay`, true), 429)
    assert.equal(await ask(`${node.base}/relay`, true), 429)
    for (let index = 0; index < 5; index++) assert.notEqual(await ask(`${node.base}/node`), 429, 'the general limit is its own')
    assert.equal(await ask(`${node.base}/node`), 429)
    now += 60_000
    assert.notEqual(await ask(`${node.base}/relay`, true), 429)
  } finally { await node.close() }
})

// REVIEW4-node M2 (judge 1's probe): one IPv6 /48, a new /64 every ten writes, took the node's whole 1,000 blob writes a minute (an honest
// IPv4 client's write then got 429), and nothing counted new blobs by the day. Now a /48 gets four clients' worth of the blob writes and
// reads a minute, and each client and /48 a daily allowance of new ids (a re-write is never counted).
const startBlobs = async (clock: () => number, limits?: HopsApiDeps['limits']) => {
  const router = createHopsRouter({
    info: { operator: 'thor1op', attestVk: new Uint8Array(32), deploymentId: new Uint8Array(32), chainId: 'c', proxy: 'thor1proxy', version: 'v', roles: ['blob'], maxHoldBlocks: 0, maxBatchWindow: 0, relayer: 'thor1relayer' },
    monitor: { snapshot: () => undefined, nodeGate: () => ({ open: false, reason: 'node_state_unknown' }) } as unknown as HopsApiDeps['monitor'],
    blobs: createBlobStore({ clock }), clock, ...(limits ? { limits } : {}),
  })
  const app = express()
  app.set('trust proxy', true)
  app.use('/hops/v1', router)
  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hops/v1`
  return { base, close: () => new Promise(resolve => server.close(resolve)) }
}
const stateBlob = (version = 1) => {
  const head = Buffer.alloc(18)
  Buffer.from('HOPSSTATE1').copy(head)
  head.writeBigUInt64BE(BigInt(version), 10)
  return Buffer.concat([head, randomBytes(28)]).toString('base64')
}
const blobWriter = () => { const token = randomBytes(32); return { token: token.toString('hex'), id: toHex(sha256(token)) } }
const putBlob = async (base: string, client: string, writer = blobWriter(), version = 1) => {
  const response = await fetch(`${base}/blob/${writer.id}`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-forwarded-for': client },
    body: JSON.stringify({ token: writer.token, version, blob: stateBlob(version) }) })
  return { status: response.status, body: await response.json() as Record<string, unknown>, retryAfter: response.headers.get('retry-after') }
}
const v6 = (index: number) => `2001:db8:7:${Math.floor(index / 10).toString(16)}::1`

test('REVIEW4-node M2 (judge 1): one /48 gets 40 blob writes a minute however many /64s it uses; an honest IPv4 client\'s write still passes', async () => {
  let now = 1_800_000_000_000
  const node = await startBlobs(() => now)
  try {
    for (let minute = 0; minute < 2; minute++) {
      let taken = 0
      for (let index = 0; index < 1_000; index++) if ((await putBlob(node.base, v6(minute * 1_000 + index))).status === 200) taken++
      assert.equal(taken, 40, `minute ${minute}`)
      assert.equal((await putBlob(node.base, '198.51.100.20')).status, 200, 'an honest client in the same minute')
      // Another /48 is its own network.
      assert.equal((await putBlob(node.base, '2001:db8:8::1')).status, 200)
      now += 60_001
    }
    // Reads: a /48 gets 120 a minute (four clients' 30), whoever it asks for.
    let read = 0
    for (let index = 0; index < 200; index++) {
      const response = await fetch(`${node.base}/blob/${'ab'.repeat(32)}`, { headers: { 'x-forwarded-for': `2001:db8:9:${Math.floor(index / 25).toString(16)}::1` } })
      if (response.status !== 429) read++
    }
    assert.equal(read, 120)
  } finally { await node.close() }
})

test('REVIEW4-node M2: a client makes 100 new blobs a UTC day and a /48 400; the next is 429 BUSY blob_creates (Retry-After at most an hour), a re-write always passes, a new day starts again', async () => {
  let now = Date.UTC(2027, 0, 5, 1)
  const node = await startBlobs(() => now)
  try {
    const kept: Array<ReturnType<typeof blobWriter>> = []
    for (let index = 0; index < 100; index++) {
      if (index % 10 === 0) now += 60_001
      const writer = blobWriter()
      assert.equal((await putBlob(node.base, '203.0.113.9', writer)).status, 200, `new blob ${index}`)
      kept.push(writer)
    }
    now += 60_001
    const refused = await putBlob(node.base, '203.0.113.9')
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind, refused.retryAfter], [429, 'BUSY', 'blob_creates', '3600'])
    // A re-write of a blob it made, and another client's new blob: pass.
    assert.equal((await putBlob(node.base, '203.0.113.9', kept[0], 2)).status, 200)
    assert.equal((await putBlob(node.base, '203.0.113.10')).status, 200)
    // One /48, 100 a /64 (ten a minute each): 400 in all, then refused for every /64 of it.
    let taken = 0
    for (let index = 0; index < 500; index++) {
      if (index % 40 === 0) now += 60_001
      if ((await putBlob(node.base, `2001:db8:5:${Math.floor(index / 10).toString(16)}::1`)).status === 200) taken++
    }
    assert.equal(taken, 400)
    const network = await putBlob(node.base, '2001:db8:5:ffff::1')
    assert.deepEqual([network.status, network.body.kind], [429, 'blob_creates'])
    // The next UTC day: again.
    now = Date.UTC(2027, 0, 6, 0, 0, 1)
    assert.equal((await putBlob(node.base, '203.0.113.9')).status, 200)
    assert.equal((await putBlob(node.base, '2001:db8:5:ffff::1')).status, 200)
  } finally { await node.close() }
})

test('REVIEW4-node M2: the daily allowance of new blobs follows the configured numbers', async () => {
  let now = Date.UTC(2027, 0, 5, 1)
  const node = await startBlobs(() => now, { blobCreatesPerClientPerDay: 3, blobCreatesPerNetworkPerDay: 5 })
  try {
    for (let index = 0; index < 3; index++) assert.equal((await putBlob(node.base, '203.0.113.9')).status, 200)
    assert.equal((await putBlob(node.base, '203.0.113.9')).status, 429)
    let taken = 0
    for (let index = 0; index < 8; index++) if ((await putBlob(node.base, `2001:db8:5:${index.toString(16)}::1`)).status === 200) taken++
    assert.equal(taken, 5)
  } finally { await node.close() }
})
