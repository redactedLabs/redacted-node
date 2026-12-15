import assert = require('node:assert/strict')
import test = require('node:test')
import { createHash } from 'node:crypto'

import { toBase64, toHex } from '../primitives/bytes'
import { buildEnvelope, PROFILE_P128J3, vkId } from '../protocol/proofs'
import { STMT_FAST1 } from '../protocol/notes'
import { createTestOwner, mergeMessage, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, get, post, put, startMock, startTestNode, TestNode } from '../testing/harness'

// Node-level integration: the relay API's prechecks with independent verification (nothing is submitted for a proof the
// independent verifier rejects), held submission (N4), the bulk feeds (the same for every client), the blob store, and
// what the node writes while it serves (nothing about a request).

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 21), d: Buffer.alloc(32, 22), home: address(60), rescue: address(61) })
const depositor = address(62)
let node: TestNode
let other: TestNode
let notes: ReturnType<typeof owner.deposit>[]

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  node = await startTestNode(proxy, { seed: 11 })
  other = await startTestNode(proxy, { seed: 12 })
  notes = await depositThrough(proxy, node.base, depositor, [0, 1, 2, 3, 4, 5].map(counter => owner.deposit(counter, 'rune', 20n * RUNE)))
})
test.after(async () => {
  await node?.close()
  await other?.close()
})

const txCount = () => proxy.state.txs.length

test('relay: a valid proof is verified independently and submitted; a tampered one is refused before any gas is paid', async () => {
  const { message } = withdrawMessage(owner, proxy, notes[0], { recipient: address(63), amount: 5n * RUNE, relayer: node.operator, expiry: proxy.height + 100 })
  const valid = withMockProof(message, chainContextOf(proxy))
  // Tampered: another proof (the right key, the wrong bytes), and a proof for other public inputs (another amount).
  const tampered = { withdraw: { ...valid.message.withdraw, proof: toBase64(buildEnvelope(vkId(STMT_FAST1, PROFILE_P128J3), new Uint8Array(32).fill(1))) } }
  const otherAmount = { withdraw: { ...valid.message.withdraw, amount: (6n * RUNE).toString() } }
  const before = txCount()
  for (const bad of [tampered, otherAmount]) {
    const refused = await post(node.base, '/relay', { msgs: [bad] })
    assert.deepEqual([refused.status, refused.body.code], [422, 'INVALID_PROOF'])
  }
  const wrongKey = { withdraw: { ...valid.message.withdraw, proof: toBase64(buildEnvelope(vkId(STMT_FAST1, 0x02), new Uint8Array(32))) } }
  assert.equal((await post(node.base, '/relay', { msgs: [wrongKey] })).body.code, 'WRONG_VERIFIER_KEY')
  assert.equal(txCount(), before, 'nothing submitted')
  const relayed = await post(node.base, '/relay', { msgs: [valid.message] })
  assert.deepEqual([relayed.status, relayed.body.status], [200, 'submitted'])
  assert.equal(txCount(), before + 1)
  assert.equal(proxy.balance(address(63), 'rune'), 5n * RUNE)
  // Finding 14 of Rujira's review: the answer comes once the transaction is in a block, and says which, so a client need not ask a chain API about its own hash.
  assert.equal(relayed.body.height, proxy.height, 'the block it landed in')
  // GET /relay/{tx_hash}: what this node relayed. The same height, for a client that lost the answer (a reload).
  const status = await get(node.base, `/relay/${relayed.body.tx_hash}`)
  assert.deepEqual([status.status, status.body.status, status.body.height], [200, 'submitted', proxy.height])
  assert.equal(status.body.tx_hash, relayed.body.tx_hash.toUpperCase())
  assert.equal((await get(node.base, `/relay/${'00'.repeat(32)}`)).status, 404)
  // The same proof again: its nullifier is spent now.
  const spent = await post(node.base, '/relay', { msgs: [valid.message] })
  assert.deepEqual([spent.status, spent.body.code], [409, 'NULLIFIER_SPENT'])
})

test('relay: the relayer binding, the expiry, the root window, the schema and the relayable set are checked before anything is sent', async () => {
  const before = txCount()
  const bound = withMockProof(withdrawMessage(owner, proxy, notes[1], { recipient: address(64), amount: 1n * RUNE, relayer: other.operator, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
  assert.deepEqual([(await post(node.base, '/relay', { msgs: [bound.message] })).body.code], ['RELAYER_MISMATCH'])
  // ... the node it binds relays it.
  assert.equal((await post(other.base, '/relay', { msgs: [bound.message] })).body.status, 'submitted')
  const expired = withMockProof(withdrawMessage(owner, proxy, notes[2], { recipient: address(64), amount: 1n * RUNE, relayer: node.operator, expiry: proxy.height + 2 }).message, chainContextOf(proxy))
  assert.equal((await post(node.base, '/relay', { msgs: [expired.message] })).body.code, 'EXPIRED')
  const tooFar = withMockProof(withdrawMessage(owner, proxy, notes[2], { recipient: address(64), amount: 1n * RUNE, relayer: node.operator, expiry: proxy.height + 3_601 }).message, chainContextOf(proxy))
  assert.equal((await post(node.base, '/relay', { msgs: [tooFar.message] })).body.code, 'EXPIRED')
  const unknownRoot = withdrawMessage(owner, proxy, notes[2], { recipient: address(64), amount: 1n * RUNE, relayer: node.operator, expiry: proxy.height + 100 }).message
  unknownRoot.withdraw.root = 'ab'.repeat(32)
  assert.equal((await post(node.base, '/relay', { msgs: [withMockProof(unknownRoot, chainContextOf(proxy)).message] })).body.code, 'UNKNOWN_ROOT')
  const schema = await post(node.base, '/relay', { msgs: [{ withdraw: { ...bound.message.withdraw, extra: true } }] })
  assert.deepEqual([schema.status, schema.body.code, schema.body.path], [400, 'INVALID_MESSAGE', 'msgs[0].withdraw.extra'])
  const deposit = await post(node.base, '/relay', { msgs: [{ deposit: { inner: 'aa'.repeat(32), attestation: {} } }] })
  assert.ok([400].includes(deposit.status))
  assert.equal((await post(node.base, '/relay', { msgs: [] })).body.code, 'INVALID_REQUEST')
  assert.equal((await post(node.base, '/relay', { msgs: [bound.message, bound.message, bound.message, bound.message, bound.message] })).body.code, 'INVALID_REQUEST')
  assert.equal(txCount(), before + 1)
})

test('relay: a merge (FAST2) and an exit lock relay; the canonical form is what goes on chain (N3), the proof in the verifier\'s verify before it (E-20)', async () => {
  const { message } = mergeMessage(owner, proxy, notes[3], notes[4], node.operator, proxy.height + 100)
  const merge = withMockProof(message, chainContextOf(proxy))
  // The client's spelling (key order, absent options) leaves no mark: the node re-encodes.
  const shuffled = { merge: Object.fromEntries(Object.entries(merge.message.merge).reverse()) }
  const relayed = await post(node.base, '/relay', { msgs: [shuffled] })
  assert.equal(relayed.body.status, 'submitted', JSON.stringify(relayed.body))
  // E-20: the verifier's verify (consumer: the proxy) carries the proof; the proxy's merge carries neither it nor a hash (E-20a).
  const [verify, action] = proxy.state.txs[proxy.state.txs.length - 1].messages
  assert.deepEqual([verify.contract, Object.keys(verify.msg as object)], [proxy.verifier, ['verify']])
  const verifyBody = (verify.msg as any).verify
  assert.deepEqual([verifyBody.vk_id, verifyBody.consumer, verifyBody.public_inputs, verifyBody.proof],
    [vkId(2, PROFILE_P128J3), proxy.proxy, toBase64(merge.statement.publicInputs), toBase64(merge.proof)])
  const onChain = action.msg as Record<string, Record<string, unknown>>
  assert.equal(action.contract, proxy.proxy)
  assert.deepEqual(Object.keys(onChain.merge), ['nullifiers', 'root', 'cm_out', 'hc', 'relayer', 'expiry_height'])
  const lock = await post(node.base, '/relay', { msgs: [{ exit_lock: { nullifiers: [toHex(notes[5].nf)] } }] })
  assert.equal(lock.body.status, 'submitted')
  assert.ok(proxy.state.exitLocks.has(toHex(notes[5].nf)))
})

test('relay: held submission (N4): the node submits at a random height inside the window it names, never after it', async () => {
  const note = (await depositThrough(proxy, node.base, depositor, [owner.deposit(20, 'rune', 3n * RUNE)]))[0]
  const held = withMockProof(withdrawMessage(owner, proxy, note, { recipient: address(65), amount: 1n * RUNE, relayer: node.operator, expiry: proxy.height + 200 }).message, chainContextOf(proxy))
  const answer = await post(node.base, '/relay', { msgs: [held.message], hold: { max_blocks: 30 } })
  assert.equal(answer.body.status, 'held')
  assert.equal(answer.body.submit_before - answer.body.submit_after, 30)
  assert.equal(node.node.holds.size(), 1)
  // FU-N12: while it waits, its token says held (and a copy relayed again gets the same token).
  const token = String(answer.body.hold_token)
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.deepEqual((await post(node.base, '/relay/held', { hold_token: token })).body, { status: 'held', submit_before: answer.body.submit_before })
  assert.equal((await post(node.base, '/relay', { msgs: [held.message], hold: { max_blocks: 30 } })).body.hold_token, token)
  const start = proxy.height
  let submittedAt: number | undefined
  for (let step = 0; step <= 31 && submittedAt === undefined; step++) {
    if (await node.node.holds.tick()) submittedAt = proxy.height
    else proxy.advance(1)
  }
  assert.ok(submittedAt !== undefined)
  assert.ok(submittedAt! >= start && submittedAt! <= answer.body.submit_before + 1, `${start} ${submittedAt} ${answer.body.submit_before}`)
  assert.equal(proxy.balance(address(65), 'rune'), 1n * RUNE)
  // FU-N12: the hold's status token gives its holder the transaction hash from this node (no search of the part's account at a chain API),
  // in the body, and nothing for a token this node did not give.
  const sent = proxy.state.txs[proxy.state.txs.length - 1]
  const after = await post(node.base, '/relay/held', { hold_token: token })
  assert.deepEqual([after.status, after.body.status, after.body.height], [200, 'submitted', submittedAt])
  assert.equal(after.body.tx_hash, sent.hash)
  assert.deepEqual((await get(node.base, `/relay/${after.body.tx_hash}`)).body.status, 'submitted', 'the hash is the one this node relayed')
  const forged = `${token.slice(0, 32)}${token.slice(32).split('').reverse().join('')}`
  assert.deepEqual([(await post(node.base, '/relay/held', { hold_token: forged })).body.code, (await post(other.base, '/relay/held', { hold_token: token })).body.code], ['UNKNOWN_HOLD', 'UNKNOWN_HOLD'])
  for (const bad of [{}, { hold_token: token.toUpperCase() }, { hold_token: token, extra: 1 }]) assert.equal((await post(node.base, '/relay/held', bad)).body.code, 'INVALID_REQUEST')
  // A window that has closed is never used.
  assert.equal((await post(node.base, '/relay', { msgs: [held.message], hold: { max_blocks: 0 } })).body.code, 'NULLIFIER_SPENT')
})

test('bulk feeds: pages at one pinned height, identical for every client, cacheable; malformed or out-of-window requests refused', async () => {
  const first = await get(node.base, '/feed/notes?limit=3')
  const second = await get(other.base, `/feed/notes?limit=3&height=${first.body.height}`)
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, second.body, 'two nodes, one answer')
  assert.equal(first.body.records.length, 3)
  assert.equal(first.body.next, '2')
  assert.equal(second.headers.get('cache-control'), 'public, max-age=3600, immutable')
  const page2 = await get(node.base, `/feed/notes?limit=3&from=2&height=${first.body.height}`)
  assert.equal(page2.body.records[0].index, 3)
  for (const kind of ['nullifiers', 'accounts', 'headers', 'slow', 'roots', 'deposits', 'balances']) assert.equal((await get(node.base, `/feed/${kind}`)).status, 200, kind)
  assert.equal((await get(node.base, '/feed/queue?denom=rune')).status, 200)
  for (const bad of ['/feed/notes?limit=0', '/feed/notes?limit=9999', '/feed/notes?from=x', '/feed/notes?address=thor1x', '/feed/queue', '/feed/unknown']) {
    assert.equal((await get(node.base, bad)).status, 400, bad)
  }
  assert.equal((await get(node.base, `/feed/notes?height=${proxy.height + 50}`)).body.code, 'FEED_HEIGHT_UNAVAILABLE')
})

test('FINISH-FIX P4/P5: right after a relay the node confirmed, its feeds answer the block it landed in or later, never the height read before it', async () => {
  const note = (await depositThrough(proxy, node.base, depositor, [owner.deposit(30, 'rune', 3n * RUNE)]))[0]
  // A client's sync just before its message: the node reads the chain's height and keeps it for its cache time (2 s).
  const before = await get(node.base, '/feed/notes?limit=1')
  assert.equal(before.status, 200)
  const { message } = withdrawMessage(owner, proxy, note, { recipient: address(66), amount: 1n * RUNE, relayer: node.operator, expiry: proxy.height + 100 })
  const relayed = await post(node.base, '/relay', { msgs: [withMockProof(message, chainContextOf(proxy)).message] })
  assert.deepEqual([relayed.status, relayed.body.status], [200, 'submitted'])
  assert.ok(relayed.body.height > before.body.height, `the relay landed above the height read before (${relayed.body.height} > ${before.body.height})`)
  // The client reads its account next, inside the cache time: never a page older than the block its message is in.
  const after = await get(node.base, '/feed/notes?limit=1')
  assert.equal(after.status, 200)
  assert.ok(after.body.height >= relayed.body.height, `the feed answered ${after.body.height}, the relay landed at ${relayed.body.height}`)
})

test('blob store: sealed pairing blobs by their own hash for 600 s, state blobs by token with rising versions; nothing else', async () => {
  const pairing = Buffer.concat([Buffer.from('HOPSPAIR1'), Buffer.alloc(12, 1), Buffer.alloc(40, 2)])
  const pairingId = createHash('sha256').update(pairing).digest('hex')
  assert.equal((await put(node.base, `/blob/${pairingId}`, { blob: pairing.toString('base64') })).status, 200)
  assert.equal((await get(node.base, `/blob/${pairingId}`)).body.blob, pairing.toString('base64'))
  // FU-N13: served once, then deleted.
  assert.equal((await get(node.base, `/blob/${pairingId}`)).body.code, 'BLOB_NOT_FOUND')
  assert.equal((await put(node.base, `/blob/${'00'.repeat(32)}`, { blob: pairing.toString('base64') })).body.code, 'BLOB_ID_MISMATCH')
  const token = Buffer.alloc(32, 5)
  const id = createHash('sha256').update(token).digest('hex')
  const state = (version: number) => {
    const header = Buffer.alloc(8)
    header.writeBigUInt64BE(BigInt(version))
    return Buffer.concat([Buffer.from('HOPSSTATE1'), header, Buffer.alloc(12, 3), Buffer.alloc(32, 4)]).toString('base64')
  }
  assert.equal((await put(node.base, `/blob/${id}`, { token: token.toString('hex'), version: 1, blob: state(1) })).status, 200)
  assert.equal((await put(node.base, `/blob/${id}`, { token: token.toString('hex'), version: 1, blob: state(1) })).body.code, 'BLOB_VERSION_NOT_HIGHER')
  assert.equal((await put(node.base, `/blob/${id}`, { token: Buffer.alloc(32, 6).toString('hex'), version: 2, blob: state(2) })).body.code, 'BLOB_TOKEN_MISMATCH')
  assert.equal((await put(node.base, `/blob/${id}`, { token: token.toString('hex'), version: 2, blob: state(2) })).status, 200)
  assert.deepEqual((await get(node.base, `/blob/${id}`)).body, { blob: state(2), version: 2 })
  assert.equal((await put(node.base, `/blob/${id}`, { token: token.toString('hex'), version: 3, blob: Buffer.from('plain text, not sealed').toString('base64') })).body.code, 'BLOB_NOT_SEALED')
  assert.equal((await put(node.base, `/blob/${id}`, { token: token.toString('hex'), version: 3, blob: Buffer.alloc(70_000).toString('base64') })).status, 413)
})

test('no logs (N1): serving every route writes nothing about a request to the console or the node\'s log', async () => {
  const written: string[] = []
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
  for (const name of Object.keys(original) as Array<keyof typeof original>) console[name] = (...args: unknown[]) => { written.push(args.map(String).join(' ')) }
  const logBefore = node.log.length
  try {
    await get(node.base, '/node')
    await post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: '7', inner: '77'.repeat(32) })
    await post(node.base, '/relay', { msgs: [{ exit_lock: { nullifiers: ['78'.repeat(32)] } }] })
    await post(node.base, '/relay', { msgs: [{ withdraw: { bogus: true } }] })
    await get(node.base, '/feed/notes')
    await get(node.base, `/second-proof/${'79'.repeat(32)}`)
    await post(node.base, '/second-proof', { nullifier: '79'.repeat(32), stmt_id: 1, public_inputs: 'AAAA', proof: 'AAAA' })
    await fetch(`${node.base}/hops/v1/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' })
    await fetch(`${node.base}/hops/v1/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgs: ['x'.repeat(1_200_000)] }) })
  } finally {
    Object.assign(console, original)
  }
  assert.deepEqual(written, [])
  assert.deepEqual(node.log.slice(logBefore), [])
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
