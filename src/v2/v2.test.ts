import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import http = require('node:http')
import { test } from 'node:test'

import express = require('express')
import { toBech32 } from '@cosmjs/encoding'

import { createV2RecoveryRouter } from './api'
import { createV2RelayRouter } from './relayApi'
import { LEGACY_ROUTE_PREFIX, mountNodeRoutes } from './routes'
import { syncV2Index, V2IndexState, V2IndexStore } from './indexer'
import {
  parseV2Note,
  parseV2Nullifier,
  parseV2Tree,
  V2ChainSource,
  V2NoteRecord,
} from './types'

const field = (value: number) => value.toString(16).padStart(64, '0')

const records: V2NoteRecord[] = [0, 1, 2].map(index => ({
  index,
  commitment: field(index + 1),
  kind: index === 1 ? 'control' : 'reserve',
  encrypted_note: Buffer.from(`ciphertext-${index}`).toString('base64'),
  block_height: 100 + index,
}))

const tree = {
  next_index: records.length,
  next_nullifier_index: 1,
  root: field(99),
  root_sequence: records.length,
  depth: 32,
}

/** The chain's latest height in these fixtures. */
const HEIGHT = 5_000

const source = (history = records, calls: string[] = []): V2ChainSource => ({
  async height() {
    calls.push('height')
    return HEIGHT
  },
  async notes(height, startAfter, limit) {
    calls.push(`notes@${height}`)
    return history.slice((startAfter ?? -1) + 1, (startAfter ?? -1) + 1 + limit)
  },
  async tree(height) {
    calls.push(`tree@${height}`)
    return { ...tree, next_index: history.length }
  },
  async nullifiers(height, startAfter, limit) {
    calls.push(`nullifiers@${height}`)
    const records = [{ index: 0, nullifier: field(7) }]
    return records.slice((startAfter ?? -1) + 1, (startAfter ?? -1) + 1 + limit)
  },
})

/** A recovery router on a loopback port; returns its base URL and a close function. */
const serveRecovery = async (options: Partial<Parameters<typeof createV2RecoveryRouter>[0]> = {}) => {
  const app = express()
  mountNodeRoutes(app, createV2RecoveryRouter({
    source: source(), chainId: 'thorchain-1', proxyContract: 'thor1proxy', requestsPerMinute: 120, cacheTtlMs: 2_000,
    ...options,
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.close()
      await once(server, 'close')
    },
  }
}

const memoryStore = (initial: V2NoteRecord[] = []) => {
  const notes = new Map(initial.map(note => [note.index, note]))
  let state: V2IndexState | undefined
  let clears = 0
  const store: V2IndexStore = {
    async contiguousNextIndex() {
      const keys = [...notes.keys()].sort((left, right) => left - right)
      return keys.every((key, index) => key === index) ? keys.length : null
    },
    async clear() {
      notes.clear()
      state = undefined
      clears += 1
    },
    async upsertNote(_deployment, note) {
      notes.set(note.index, note)
    },
    async saveState(_deployment, nextState) {
      state = nextState
    },
  }
  return { store, notes, getState: () => state, clears: () => clears }
}

test('strictly validates public contract query data', () => {
  assert.deepEqual(parseV2Tree(tree), tree)
  assert.deepEqual(parseV2Note(records[0]), records[0])
  assert.deepEqual(parseV2Nullifier({ index: 0, nullifier: field(7) }), {
    index: 0,
    nullifier: field(7),
  })
  assert.throws(() => parseV2Tree({ ...tree, depth: 31 }), /Unsupported/)
  assert.throws(() => parseV2Note({ ...records[0], commitment: '0x01' }), /commitment/)
  assert.throws(() => parseV2Note({ ...records[0], encrypted_note: '%' }), /encrypted note/)
})

test('disposable index rebuilds from zero and repairs a local gap', async () => {
  const fresh = memoryStore()
  await syncV2Index({ deployment: 'proxy', source: source(), store: fresh.store, pageSize: 2 })
  assert.deepEqual([...fresh.notes.keys()], [0, 1, 2])
  assert.deepEqual(fresh.getState(), tree)

  const corrupt = memoryStore([records[1]])
  await syncV2Index({ deployment: 'proxy', source: source(), store: corrupt.store, pageSize: 2 })
  assert.equal(corrupt.clears(), 1)
  assert.deepEqual([...corrupt.notes.keys()], [0, 1, 2])
})

test('indexer fails closed when the authoritative chain history contains a gap', async () => {
  const store = memoryStore()
  await assert.rejects(
    syncV2Index({
      deployment: 'proxy',
      source: {
        ...source(),
        async notes() {
          return [records[1]]
        },
      },
      store: store.store,
    }),
    /contains a gap/,
  )
})

test('public recovery API exposes no mutation or plaintext endpoint', async () => {
  const app = express()
  mountNodeRoutes(app, createV2RecoveryRouter({
    source: source(),
    chainId: 'thorchain-1',
    proxyContract: 'thor1proxy',
    requestsPerMinute: 120,
    cacheTtlMs: 2_000,
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address && typeof address === 'object')
    const base = `http://127.0.0.1:${address.port}`
    const deployment = await fetch(`${base}/deployment`).then(response => response.json())
    assert.deepEqual(deployment, {
      version: 2,
      chain_id: 'thorchain-1',
      proxy_contract: 'thor1proxy',
    })
    const notes = await fetch(`${base}/notes?limit=2`).then(response => response.json())
    assert.deepEqual(notes, { notes: records.slice(0, 2), height: HEIGHT })
    assert.equal((await fetch(`${base}/notes?limit=201`)).status, 400)
    assert.deepEqual(
      await fetch(`${base}/nullifiers?limit=1`).then(response => response.json()),
      { nullifiers: [{ index: 0, nullifier: field(7) }], height: HEIGHT },
    )
    assert.equal((await fetch(`${base}/nullifiers/${field(7)}`)).status, 404)
    assert.equal((await fetch(`${base}/withdraw`, { method: 'POST' })).status, 404)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('public recovery API bounds callers and deduplicates short-lived RPC queries', async () => {
  let now = 1_000
  let treeQueries = 0
  const countedSource: V2ChainSource = {
    ...source(),
    async tree() {
      treeQueries += 1
      return tree
    },
  }
  const app = express()
  mountNodeRoutes(app, createV2RecoveryRouter({
    source: countedSource,
    chainId: 'thorchain-1',
    proxyContract: 'thor1proxy',
    requestsPerMinute: 3,
    cacheTtlMs: 1_000,
    clock: () => now,
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address && typeof address === 'object')
    const base = `http://127.0.0.1:${address.port}`
    assert.equal((await fetch(`${base}/tree`)).status, 200)
    assert.equal((await fetch(`${base}/tree`)).status, 200)
    assert.equal(treeQueries, 1)

    now += 1_001
    assert.equal((await fetch(`${base}/tree`)).status, 200)
    assert.equal(treeQueries, 2)
    const limited = await fetch(`${base}/tree`)
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '60')

    now += 60_001
    assert.equal((await fetch(`${base}/tree`)).status, 200)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('the recovery limiter spends only recovery traffic, never relay or metadata calls', async () => {
  const relayer = toBech32('thor', new Uint8Array(20).fill(7))
  let relayed = 0
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  // Same mount order as src/api.ts: the recovery router is first.
  mountNodeRoutes(app, createV2RecoveryRouter({
    source: source(), chainId: 'thorchain-1', proxyContract: 'thor1proxy', requestsPerMinute: 2, cacheTtlMs: 2_000,
  }))
  mountNodeRoutes(app, createV2RelayRouter({
    executor: { address: relayer, async relay() { relayed++; return { transactionHash: field(500 + relayed), gasUsed: 1, gasLimit: 2 } } },
    chainId: 'thorchain-1', proxyContract: 'thor1proxy', requestsPerMinute: 30, globalRequestsPerMinute: 300,
    policy: {
      addressPrefix: 'thor', minFees: new Map(), sponsoredActions: new Set(['withdraw']),
      maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
    },
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const client = { 'x-forwarded-for': '203.0.113.7' }
  const relay = (nullifier: number) => fetch(`${base}/relay`, {
    method: 'POST', headers: { ...client, 'content-type': 'application/json' },
    body: JSON.stringify({ relayer_address: relayer, msg: { withdraw: {
      root: field(1), nullifier: field(nullifier), output_commitment: field(3),
      encrypted_output: Buffer.from('ciphertext').toString('base64'), denom: 'rune', spend_amount: '1000',
      relayer_fee: '0', recipient: relayer, expiry_height: 123, proof: '1'.repeat(512),
    } } }),
  })
  try {
    for (let index = 0; index < 3; index++) {
      assert.equal((await fetch(`${base}/relayer`, { headers: client })).status, 200)
      assert.equal((await relay(10 + index)).status, 200)
    }
    assert.equal((await fetch(`${base}/tree`, { headers: client })).status, 200)
    assert.equal((await fetch(`${base}/deployment`, { headers: client })).status, 200)
    const limited = await fetch(`${base}/tree`, { headers: client })
    assert.equal(limited.status, 429, 'recovery keeps its own budget')
    assert.equal(limited.headers.get('retry-after'), '60')
    assert.equal((await fetch(`${base}/relayer`, { headers: client })).status, 200)
    assert.equal((await relay(20)).status, 200, 'an exhausted recovery budget never blocks a relay')
    assert.equal(relayed, 4)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

// The routes are at the root of the API; the earlier spelling, the same names under LEGACY_ROUTE_PREFIX, still answers
// (undocumented, for the legacy client and the live relayer until launch) from the very same routers.
test('the earlier prefixed spelling answers every route from the same routers: one set of limits and one outcome per request for both', async () => {
  const relayer = toBech32('thor', new Uint8Array(20).fill(7))
  let relayed = 0
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, createV2RecoveryRouter({
    source: source(), chainId: 'thorchain-1', proxyContract: 'thor1proxy', requestsPerMinute: 3, cacheTtlMs: 2_000,
  }))
  mountNodeRoutes(app, createV2RelayRouter({
    executor: { address: relayer, async relay() { relayed++; return { transactionHash: field(700 + relayed), gasUsed: 1, gasLimit: 2 } } },
    chainId: 'thorchain-1', proxyContract: 'thor1proxy', requestsPerMinute: 30, globalRequestsPerMinute: 300,
    policy: {
      addressPrefix: 'thor', minFees: new Map(), sponsoredActions: new Set(['withdraw']),
      maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
    },
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const earlier = `${base}${LEGACY_ROUTE_PREFIX}`
  const client = { 'x-forwarded-for': '203.0.113.9' }
  const withdrawal = { relayer_address: relayer, msg: { withdraw: {
    root: field(1), nullifier: field(31), output_commitment: field(3),
    encrypted_output: Buffer.from('ciphertext').toString('base64'), denom: 'rune', spend_amount: '1000',
    relayer_fee: '0', recipient: relayer, expiry_height: 123, proof: '1'.repeat(512),
  } } }
  const post = (url: string, body: unknown) => fetch(url, {
    method: 'POST', headers: { ...client, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    // The same answer under both spellings, for a relay route, a refusal and a read.
    const current = await fetch(`${base}/relayer`, { headers: client })
    const old = await fetch(`${earlier}/relayer`, { headers: client })
    assert.equal(current.status, 200)
    assert.equal(old.status, 200)
    assert.deepEqual(await old.json(), await current.json())
    for (const route of ['/relay', '/relay-bundle']) {
      const refused = await post(`${base}${route}`, { not: 'a relay' })
      const refusedEarlier = await post(`${earlier}${route}`, { not: 'a relay' })
      assert.equal(refused.status, 400, route)
      assert.equal(refusedEarlier.status, 400, route)
      assert.deepEqual(await refusedEarlier.json(), await refused.json(), route)
    }
    // One router, one outcome: the same relay sent under both spellings is one relay, answered again the second time.
    const first = await post(`${base}/relay`, withdrawal)
    const second = await post(`${earlier}/relay`, withdrawal)
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.deepEqual(await second.json(), await first.json())
    assert.equal(relayed, 1, 'the earlier spelling never relays a request twice')
    // One limit: three recovery reads a minute for the client, whichever spelling asks.
    assert.equal((await fetch(`${base}/deployment`, { headers: client })).status, 200)
    assert.equal((await fetch(`${earlier}/deployment`, { headers: client })).status, 200)
    assert.equal((await fetch(`${base}/tree`, { headers: client })).status, 200)
    for (const url of [`${earlier}/tree`, `${base}/notes`, `${earlier}/nullifiers`]) {
      const limited = await fetch(url, { headers: client })
      assert.equal(limited.status, 429, url)
      assert.equal(limited.headers.get('retry-after'), '60')
    }
    // Not a route: neither the prefix alone nor a prefix twice.
    for (const url of [earlier, `${earlier}/`, `${earlier}${LEGACY_ROUTE_PREFIX}/relayer`, `${base}/relayer/x`, `${earlier}/relay/x`]) {
      assert.equal((await fetch(url, { headers: client })).status, 404, url)
    }
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('recovery: one /64 is one client, a global cap bounds every client together, and no address is kept', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  let now = 1_000_000
  const app = express()
  app.set('trust proxy', 1)
  const tables: Map<unknown, unknown>[] = []
  const keys: unknown[] = []
  const original = Map.prototype.set
  Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    keys.push(key)
    if (Array.isArray(value) && value.every(item => typeof item === 'number') && !tables.includes(this)) tables.push(this)
    return original.call(this, key, value)
  }
  mountNodeRoutes(app, createV2RecoveryRouter({
    source: source(), chainId: 'thorchain-1', proxyContract: 'thor1proxy', requestsPerMinute: 2,
    globalRequestsPerMinute: 5, cacheTtlMs: 2_000, clock: () => now,
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bound = server.address()
  assert(bound && typeof bound === 'object')
  const get = (ip: string) => fetch(`http://127.0.0.1:${bound.port}/deployment`, { headers: { 'x-forwarded-for': ip } })
  try {
    const statuses: number[] = []
    for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2::2', '2001:db8:1:2:ffff::3']) statuses.push((await get(ip)).status)
    assert.deepEqual(statuses, [200, 200, 429], 'rotating addresses inside one /64 is one client')
    for (const ip of ['198.51.100.1', '198.51.100.1', '198.51.100.2']) assert.equal((await get(ip)).status, 200)
    const busy = await get('198.51.100.3')
    assert.equal(busy.status, 429, 'five recovery requests a minute in total')
    assert.equal(busy.headers.get('retry-after'), '60')
    Map.prototype.set = original
    assert(!keys.some(key => typeof key === 'string' && /198\.51\.100|2001:db8/.test(key)), 'only keyed hashes')
    assert(tables.some(table => table.size === 3))
    // Without any further request, the clients are gone a minute later.
    now += 61_000
    context.mock.timers.tick(10_000)
    assert(tables.every(table => table.size === 0))
    assert.equal((await get('198.51.100.3')).status, 200)
    assert.throws(() => createV2RecoveryRouter({ source: source(), chainId: 'thorchain-1', proxyContract: 'thor1proxy',
      requestsPerMinute: 10, globalRequestsPerMinute: 9, cacheTtlMs: 2_000 }), /recovery request limit/)
  } finally {
    Map.prototype.set = original
    server.close()
    await once(server, 'close')
  }
})

test('recovery reads are pinned to one height: the tree and every page name it and are read there', async () => {
  const calls: string[] = []
  const served = await serveRecovery({ source: source(records, calls) })
  try {
    const answer = await fetch(`${served.base}/tree`).then(response => response.json())
    assert.deepEqual(answer, { ...tree, height: HEIGHT })
    // A client paging from that tree passes its height: every page and its check read that state.
    const pinned = HEIGHT - 3
    const page = await fetch(`${served.base}/notes?limit=2&height=${pinned}`).then(response => response.json())
    assert.deepEqual(page, { notes: records.slice(0, 2), height: pinned })
    const rest = await fetch(`${served.base}/notes?start_after=1&limit=2&height=${pinned}`).then(response => response.json())
    assert.deepEqual(rest, { notes: records.slice(2), height: pinned })
    const nullifiers = await fetch(`${served.base}/nullifiers?height=${pinned}`).then(response => response.json())
    assert.deepEqual(nullifiers, { nullifiers: [{ index: 0, nullifier: field(7) }], height: pinned })
    assert.deepEqual(calls.filter(call => call !== 'height').sort(), [
      `notes@${pinned}`, `notes@${pinned}`, `nullifiers@${pinned}`, `tree@${pinned}`, `tree@${HEIGHT}`,
    ].sort())
    // The end of the list is an empty page; asking past it is not an error.
    const end = await fetch(`${served.base}/notes?start_after=2&height=${pinned}`).then(response => response.json())
    assert.deepEqual(end, { notes: [], height: pinned })
  } finally {
    await served.close()
  }
})

test('recovery refuses pages that skip, repeat, reorder, run past the tree or end early, and never caches them', async () => {
  let page: V2NoteRecord[] = records
  const history: V2ChainSource = {
    ...source(),
    async notes(_height, _startAfter, limit) {
      return page.slice(0, limit)
    },
  }
  const served = await serveRecovery({ source: history })
  try {
    for (const bad of [
      [records[0], records[2]], // a gap
      [records[1], records[0]], // out of order
      [records[0], records[0]], // a repeat
      [records[1], records[2]], // does not start after start_after
      [...records, { ...records[2], index: 3 }], // past the tree's count at this height
      [], // ended while notes remain
    ]) {
      page = bad
      const response = await fetch(`${served.base}/notes?limit=5`)
      assert.equal(response.status, 502, JSON.stringify(bad.map(note => note.index)))
    }
    page = records
    assert.deepEqual(await fetch(`${served.base}/notes?limit=5`).then(response => response.json()),
      { notes: records, height: HEIGHT }, 'a refused page was not cached')
    // A page shorter than asked is fine while it stays contiguous (a contract may cap its pages).
    page = records.slice(0, 1)
    assert.deepEqual(await fetch(`${served.base}/notes?limit=4`).then(response => response.json()),
      { notes: records.slice(0, 1), height: HEIGHT })
  } finally {
    await served.close()
  }
})

test('recovery refuses a nullifier list with a gap or entries past the tree at its height', async () => {
  let list = [{ index: 0, nullifier: field(7) }]
  const nullifiers: V2ChainSource = { ...source(), async nullifiers() { return list } }
  const served = await serveRecovery({ source: nullifiers })
  try {
    list = [{ index: 1, nullifier: field(7) }]
    assert.equal((await fetch(`${served.base}/nullifiers`)).status, 502)
    list = [{ index: 0, nullifier: field(7) }, { index: 1, nullifier: field(8) }]
    assert.equal((await fetch(`${served.base}/nullifiers`)).status, 502, 'the tree counts one nullifier at this height')
    list = [{ index: 0, nullifier: field(7) }]
    assert.equal((await fetch(`${served.base}/nullifiers`)).status, 200)
  } finally {
    await served.close()
  }
})

test('recovery: a pinned height outside the served window is 409, a malformed one 400, an upstream failure 502', async () => {
  let failing = false
  const flaky: V2ChainSource = {
    ...source(),
    async tree(height) {
      if (failing) throw new Error('Invalid tree root returned by Redacted contract')
      return source().tree(height)
    },
  }
  const served = await serveRecovery({ source: flaky })
  try {
    const stale = await fetch(`${served.base}/notes?height=${HEIGHT - 601}`)
    assert.equal(stale.status, 409)
    assert.equal((await stale.json()).code, 'RECOVERY_HEIGHT_UNAVAILABLE')
    assert.equal((await fetch(`${served.base}/tree?height=${HEIGHT + 6}`)).status, 409)
    assert.equal((await fetch(`${served.base}/tree?height=${HEIGHT - 600}`)).status, 200)
    for (const bad of ['0', '-1', '1.5', 'abc', '01']) {
      assert.equal((await fetch(`${served.base}/notes?height=${bad}`)).status, 400, bad)
    }
    // An upstream answer that does not parse is the chain's side, never the client's (400).
    failing = true
    assert.equal((await fetch(`${served.base}/tree?height=${HEIGHT - 10}`)).status, 502)
  } finally {
    await served.close()
  }
})

test('K mode: without a chain source the node serves /deployment only, never tree, notes or nullifiers', async () => {
  const served = await serveRecovery({ source: undefined })
  try {
    assert.equal((await fetch(`${served.base}/deployment`)).status, 200)
    for (const route of ['tree', 'notes', 'nullifiers']) {
      assert.equal((await fetch(`${served.base}/${route}`)).status, 404, route)
    }
  } finally {
    await served.close()
  }
})

test('the indexer reads the tree and every page at one height', async () => {
  const calls: string[] = []
  const fresh = memoryStore()
  await syncV2Index({ deployment: 'proxy', source: source(records, calls), store: fresh.store, pageSize: 2 })
  assert.deepEqual(calls, ['height', `tree@${HEIGHT}`, `notes@${HEIGHT}`, `notes@${HEIGHT}`])
  await assert.rejects(syncV2Index({
    deployment: 'proxy', store: memoryStore().store, pageSize: 2,
    source: { ...source(), async notes() { return [records[0], records[1], records[2]] } },
  }), /longer than asked/)
})
