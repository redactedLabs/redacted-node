import assert = require('node:assert/strict')
import test = require('node:test')
import { hkdfSync, randomBytes } from 'node:crypto'

import { sha256 } from '../primitives/hash'
import { toHex } from '../primitives/bytes'
import { createBlobStore, DEFAULT_BLOB_READS_PER_ID_PER_HOUR, MAX_FREE_STATE_VERSION, MAX_STATE_VERSION_STEP } from '../node/blobStore'
import { get, put, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-94 (F1, owner decision of 2026-11-18): the device key, sealed under the account secret and the password, kept in the blob store
// of several nodes. The blob is a state blob in every respect (head, the 8,192-byte padded content, id = SHA-256(token)): written only with
// the account's token and a higher version, read from any node, reads limited per blob and per client.

const proxy = startMock()
let nodes: TestNode[] = []
let noBlob: TestNode
/** Only the per-client test reads from it. */
let perClient: TestNode

/** `"HOPSSTATE1" ‖ u64(version) ‖ nonce (12) ‖ AES-256-GCM-SIV(8,192 bytes of content) ‖ tag (16)`: the device-key blob's shape. */
const deviceKeyBlob = (version: number) => {
  const head = Buffer.alloc(18)
  Buffer.from('HOPSSTATE1').copy(head)
  head.writeBigUInt64BE(BigInt(version), 10)
  return Buffer.concat([head, randomBytes(12), randomBytes(8_192 + 16)]).toString('base64')
}

test.before(async () => {
  nodes = [
    await startTestNode(proxy, { seed: 91, roles: ['relay', 'attest', 'watch', 'blob'] }),
    await startTestNode(proxy, { seed: 92, roles: ['relay', 'attest', 'watch', 'blob'], blobReadsPerIdPerHour: 10 }),
    await startTestNode(proxy, { seed: 93, roles: ['relay', 'attest', 'watch', 'blob'] }),
  ]
  noBlob = await startTestNode(proxy, { seed: 94, roles: ['relay', 'attest', 'watch'] })
  perClient = await startTestNode(proxy, { seed: 95, roles: ['relay', 'attest', 'watch', 'blob'], limits: { blobReadsPerClientPerMinute: 5 } })
})
test.after(async () => { await Promise.all([...nodes, noBlob, perClient].map(node => node.close())) })

test('F1: the device-key blob is written to several nodes with the account\'s token and read from any; a write needs the token and a higher version', async () => {
  const token = randomBytes(32)
  const id = toHex(sha256(token))
  const first = deviceKeyBlob(1)
  assert.ok(Buffer.from(first, 'base64').length > 8_192 && Buffer.from(first, 'base64').length < 65_536)
  for (const node of nodes) {
    assert.deepEqual((await put(node.base, `/blob/${id}`, { token: token.toString('hex'), version: 1, blob: first })).body, { stored: true, version: 1 })
  }
  for (const node of nodes) assert.deepEqual((await get(node.base, `/blob/${id}`)).body, { blob: first, version: 1 })
  // No token, another token, the same version, a version that is not the blob's own: refused, the stored blob unchanged.
  assert.equal((await put(nodes[0].base, `/blob/${id}`, { version: 2, blob: deviceKeyBlob(2) })).body.code, 'INVALID_REQUEST')
  assert.equal((await put(nodes[0].base, `/blob/${id}`, { token: randomBytes(32).toString('hex'), version: 2, blob: deviceKeyBlob(2) })).body.code, 'BLOB_TOKEN_MISMATCH')
  assert.equal((await put(nodes[0].base, `/blob/${id}`, { token: token.toString('hex'), version: 1, blob: deviceKeyBlob(1) })).body.code, 'BLOB_VERSION_NOT_HIGHER')
  assert.equal((await put(nodes[0].base, `/blob/${id}`, { token: token.toString('hex'), version: 3, blob: deviceKeyBlob(2) })).body.code, 'INVALID_REQUEST')
  assert.deepEqual((await get(nodes[0].base, `/blob/${id}`)).body, { blob: first, version: 1 })
  // A new password (a new seal) is a higher version.
  const second = deviceKeyBlob(2)
  assert.equal((await put(nodes[0].base, `/blob/${id}`, { token: token.toString('hex'), version: 2, blob: second })).status, 200)
  assert.deepEqual((await get(nodes[0].base, `/blob/${id}`)).body, { blob: second, version: 2 })
  // A node without the blob role keeps none.
  assert.deepEqual([(await get(noBlob.base, `/blob/${id}`)).status, (await get(noBlob.base, `/blob/${id}`)).body.code], [404, 'ROLE_OFF'])
})

test('F1: reads of one blob are limited an hour (HOPS_BLOB_READS_PER_ID_PER_HOUR), whoever asks; another blob is not', async () => {
  const blobs = [randomBytes(32), randomBytes(32)].map(token => ({ token, id: toHex(sha256(token)) }))
  for (const { token, id } of blobs) assert.equal((await put(nodes[1].base, `/blob/${id}`, { token: token.toString('hex'), version: 1, blob: deviceKeyBlob(1) })).status, 200)
  for (let read = 0; read < 10; read++) assert.equal((await get(nodes[1].base, `/blob/${blobs[0].id}`)).status, 200)
  const over = await get(nodes[1].base, `/blob/${blobs[0].id}`)
  assert.deepEqual([over.status, over.body.code, over.body.kind], [429, 'BUSY', 'blob_reads'])
  assert.ok(Number(over.headers.get('retry-after')) > 3_000 && Number(over.headers.get('retry-after')) <= 3_600)
  assert.equal((await get(nodes[1].base, `/blob/${blobs[1].id}`)).status, 200)
  // Another node keeps its own count.
  assert.equal((await put(nodes[0].base, `/blob/${blobs[0].id}`, { token: blobs[0].token.toString('hex'), version: 1, blob: deviceKeyBlob(1) })).status, 200)
  assert.equal((await get(nodes[0].base, `/blob/${blobs[0].id}`)).status, 200)
})

test('F1: blob reads are limited per client a minute (HOPS_BLOB_READS_PER_CLIENT_PER_MINUTE), unknown ids counted too', async () => {
  for (let read = 0; read < 5; read++) assert.equal((await get(perClient.base, `/blob/${toHex(randomBytes(32))}`)).body.code, 'BLOB_NOT_FOUND')
  const over = await get(perClient.base, `/blob/${toHex(randomBytes(32))}`)
  assert.deepEqual([over.status, over.body.code, over.headers.get('retry-after')], [429, 'BUSY', '60'])
})

test('F1: the per-blob window moves with the clock; an id that is not stored is not counted; a forgotten blob\'s count goes with it', () => {
  let now = 1_000_000
  const store = createBlobStore({ readsPerIdPerHour: 10, clock: () => now })
  assert.equal(DEFAULT_BLOB_READS_PER_ID_PER_HOUR, 60)
  const token = randomBytes(32)
  const id = toHex(sha256(token))
  for (let read = 0; read < 20; read++) assert.equal(store.get(id).status, 404)
  assert.equal(store.put(id, { token: token.toString('hex'), version: 1, blob: deviceKeyBlob(1) }).status, 200)
  for (let read = 0; read < 10; read++) {
    assert.equal(store.get(id).status, 200)
    now += 60_000
  }
  const over = store.get(id)
  assert.deepEqual([over.status, over.retryAfter], [429, 3_600 - 600])
  now += 3_600_000 - 600_000 + 1
  assert.equal(store.get(id).status, 200)
})

// REVIEW-node M2: with one token for all nodes, every blob node the client wrote to learned a token that every other node took, and could
// write a version of 2^53 - 1 there: the client's repair at the highest version plus one is no safe integer (400), an honest version not
// higher (409), and the password copy was locked for 400 days. Now the client derives the token per node (vault-core `devkey::node_token`),
// and no write raises a version to the top.

/** vault-core `devkey::node_token`: HKDF-SHA-512(ikm = S, salt = dep, info = "hops/v1/kdf/devkey-node-token" ‖ u16(len(op)) ‖ op). */
const nodeToken = (secret: Buffer, deployment: Buffer, operator: string): Buffer => {
  const op = Buffer.from(operator)
  const length = Buffer.alloc(2)
  length.writeUInt16BE(op.length)
  return Buffer.from(hkdfSync('sha512', secret, deployment, Buffer.concat([Buffer.from('hops/v1/kdf/devkey-node-token'), length, op]), 32))
}

test('REVIEW-node M2: each blob node has its own token and id for the account; one node\'s token writes nothing another node serves for it', async () => {
  const [secret, deployment] = [randomBytes(32), randomBytes(32)]
  const tokens = nodes.map(node => nodeToken(secret, deployment, node.operator))
  const ids = tokens.map(token => toHex(sha256(token)))
  assert.equal(new Set(ids).size, nodes.length, 'an id per node')
  const copy = deviceKeyBlob(1)
  for (const [index, node] of nodes.entries()) {
    assert.equal((await put(node.base, `/blob/${ids[index]}`, { token: tokens[index].toString('hex'), version: 1, blob: copy })).status, 200)
  }
  // Node 0 knows its own token only: at node 1 it opens nothing of the account's (the id there is node 1's), at any version.
  for (const version of [2, 2 ** 53 - 1]) {
    const attempt = await put(nodes[1].base, `/blob/${ids[1]}`, { token: tokens[0].toString('hex'), version, blob: deviceKeyBlob(version) })
    assert.deepEqual([attempt.status, attempt.body.code], [403, 'BLOB_TOKEN_MISMATCH'])
  }
  for (const [index, node] of nodes.entries()) assert.deepEqual((await get(node.base, `/blob/${ids[index]}`)).body, { blob: copy, version: 1 })
  // A write under node 0's id at node 1 is a blob the client never reads there.
  assert.equal((await put(nodes[1].base, `/blob/${ids[0]}`, { token: tokens[0].toString('hex'), version: 9, blob: deviceKeyBlob(9) })).status, 200)
  assert.deepEqual((await get(nodes[1].base, `/blob/${ids[1]}`)).body, { blob: copy, version: 1 })
})

test('REVIEW-node M2: no token holder locks a state blob at the top version; the client\'s repair at the highest version plus one is always taken', async () => {
  // The store itself (the route's write limit, 10 a client a minute, is not what this is about).
  const store = createBlobStore({})
  const token = randomBytes(32)
  const id = toHex(sha256(token))
  const write = async (version: number) => store.put(id, { token: token.toString('hex'), version, blob: deviceKeyBlob(version) }) as { status: number; body: Record<string, unknown> }
  const free = MAX_FREE_STATE_VERSION + MAX_STATE_VERSION_STEP
  // The reviewer's write: 2^53 - 1 on a new id, and on a stored one.
  assert.deepEqual([(await write(2 ** 53 - 1)).status, (await write(2 ** 53 - 1)).body.code], [400, 'BLOB_VERSION_JUMP'])
  assert.equal((await write(free + 1)).body.code, 'BLOB_VERSION_JUMP')
  assert.equal((await write(3)).status, 200)
  assert.deepEqual([(await write(2 ** 53 - 1)).body.code, (await write(2 ** 53 - 1)).body.max_version], ['BLOB_VERSION_JUMP', free])
  // Honest versions: a counter, and the SDK's Unix seconds 400 days apart, as before.
  const seconds = Math.floor(Date.UTC(2026, 10, 20) / 1_000)
  for (const version of [4, seconds, seconds + 400 * 86_400]) assert.equal((await write(version)).status, 200, String(version))
  // A token holder raising it as far as it can: one step per write above 2^40, so the top is billions of writes away ...
  assert.equal((await write(free)).status, 200)
  assert.equal((await write(free + MAX_STATE_VERSION_STEP + 1)).body.code, 'BLOB_VERSION_JUMP')
  assert.equal((await write(free + MAX_STATE_VERSION_STEP)).status, 200)
  // ... and the client's repair at the highest version it reads plus one is taken.
  const top = (store.get(id).body as { version: number }).version
  assert.deepEqual((await write(top + 1)).body, { stored: true, version: top + 1 })
})
