import assert = require('node:assert/strict')
import test = require('node:test')

import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'

import { createHopsMonitor, HopsMonitor } from './monitor'
import { QueueItem } from './chainTypes'
import { createGossip, MAX_PEER_ANSWER_BYTES } from './gossip'
import { SecondProof, SecondProofStore, SecondProofWire } from './secondProofs'
import { createQueueWatcher } from './watch'

// G7 review 1: a peer's answer to `GET /second-proof/{nullifier}` was read with no time limit and no size cap (the abort timer was cleared
// once the headers came; the .onion way had both bounds), and pull asked the peers one after another with no overall bound. One registered
// node, or one HOPS_PEERS entry, that answers 200 and then trickles its body or never ends it kept the watcher's run from ending, so it
// challenged, proved and expired nothing more; a huge body was read whole. Now every peer is asked at once, each answer is read within its
// request's time limit and up to MAX_PEER_ANSWER_BYTES, and the first answer the caller takes wins (one that does not verify does not end
// the pull: a peer answering junk first no longer hides an honest peer's proof).

const NULLIFIER = 'ab'.repeat(32)
const PI = 'ef'.repeat(32)
const answerOf = (proof = 'AA==') => JSON.stringify({ stmt_id: 1, public_inputs: 'AA==', proof })
const okAnswer = (proof = 'AA==') => new Response(answerOf(proof), { status: 200, headers: { 'content-type': 'application/json' } })

/** A 200 whose body sends `first` and then nothing (never ends); `cancelled` says whether the reader gave it up. */
const neverEnding = (first = '{"stmt_id":1,') => {
  const state = { cancelled: false }
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(first)) },
    cancel() { state.cancelled = true },
  })
  return { state, response: new Response(body, { status: 200 }) }
}
/** A fetch that answers per base URL; an unknown peer never answers (until the request's signal aborts it). */
const fakeFetch = (answers: Record<string, () => Response | Promise<Response>>, asked: string[] = []) => (async (input: string, init?: RequestInit) => {
  asked.push(input)
  const entry = Object.entries(answers).find(([base]) => input.startsWith(base))
  if (entry) return entry[1]()
  return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
}) as typeof fetch
const settledWithin = async (pending: Promise<unknown>, ms: number): Promise<boolean> => {
  let settled = false
  pending.then(() => { settled = true }, () => { settled = true })
  const end = Date.now() + ms
  while (!settled && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5))
  return settled
}

test('G7 review 1: a peer\'s 200 whose body never ends ends at the request\'s time limit (the body\'s reader is given up); a pull of that peer alone ends with none', async () => {
  const slow = neverEnding()
  const gossip = createGossip({ peers: async () => ['https://slow.example'], timeoutMs: 200, fetch: fakeFetch({ 'https://slow.example': () => slow.response }) })
  const pulled = gossip.pull(NULLIFIER, PI)
  assert.equal(await settledWithin(pulled, 2_000), true, 'the pull ends')
  assert.equal(await pulled, undefined)
  assert.equal(slow.state.cancelled, true)
})

test('G7 review 1: an answer longer than MAX_PEER_ANSWER_BYTES is refused, by its Content-Length and while it streams in', async () => {
  const big = answerOf('A'.repeat(3_000_000))
  const announced = createGossip({ peers: async () => ['https://big.example'], fetch: fakeFetch({ 'https://big.example': () => new Response(big, { status: 200 }) }) })
  assert.equal(await announced.pull(NULLIFIER, PI), undefined)
  // No Content-Length: the stream is cut once it passes the cap.
  const streamed = createGossip({ peers: async () => ['https://big.example'], fetch: fakeFetch({ 'https://big.example': () => {
    const bytes = new TextEncoder().encode(big)
    let at = 0
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) { if (at >= bytes.length) return controller.close(); controller.enqueue(bytes.slice(at, at += 65_536)) } }), { status: 200 })
  } }) })
  assert.equal(await streamed.pull(NULLIFIER, PI), undefined)
  // Within the cap it is taken as before.
  const small = createGossip({ peers: async () => ['https://ok.example'], fetch: fakeFetch({ 'https://ok.example': () => okAnswer() }) })
  assert.deepEqual(await small.pull(NULLIFIER, PI), { nullifier: NULLIFIER, stmt_id: 1, public_inputs: 'AA==', proof: 'AA==' })
  // The cap is the .onion way's (torSocks.ts): twice the largest body the API takes, a second proof with room.
  assert.equal(MAX_PEER_ANSWER_BYTES, 2_200_000)
})

test('G7 review 1: the peers are asked at once: one that never answers does not delay another\'s answer, and the pull ends within one request\'s time limit', async () => {
  const asked: string[] = []
  const peers = async () => ['https://silent.example', 'https://silent2.example', 'https://honest.example']
  const gossip = createGossip({ peers, timeoutMs: 1_000, fetch: fakeFetch({ 'https://honest.example': () => okAnswer() }, asked) })
  const started = Date.now()
  assert.deepEqual(await gossip.pull(NULLIFIER, PI), { nullifier: NULLIFIER, stmt_id: 1, public_inputs: 'AA==', proof: 'AA==' })
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`)
  assert.equal(asked.length, 3)
  // Nobody answers: the pull ends at the time limit, not after one limit per peer.
  const none = createGossip({ peers: async () => Array.from({ length: 8 }, (_, index) => `https://silent${index}.example`), timeoutMs: 200, fetch: fakeFetch({}) })
  const before = Date.now()
  assert.equal(await none.pull(NULLIFIER, PI), undefined)
  assert.ok(Date.now() - before < 1_000, `took ${Date.now() - before} ms`)
})

test('G7 review 1: an answer the caller does not take (it does not verify) does not end the pull: an honest peer\'s proof is still found', async () => {
  const junkFirst = createGossip({
    peers: async () => ['https://junk.example', 'https://honest.example'],
    fetch: fakeFetch({ 'https://junk.example': () => okAnswer('Sk9OSw=='), 'https://honest.example': () => new Promise(resolve => setTimeout(() => resolve(okAnswer()), 50)) }),
  })
  const offered: string[] = []
  const taken = await junkFirst.pull(NULLIFIER, PI, async answer => { offered.push(answer.proof); return answer.proof === 'AA==' })
  assert.deepEqual([taken?.proof, offered], ['AA==', ['Sk9OSw==', 'AA==']])
  // Nobody has one the caller takes: none.
  assert.equal(await junkFirst.pull(NULLIFIER, PI, async () => false), undefined)
})

test('G7 review 1: with the real fetch, a peer that sends its headers and then trickles its body (or sends none) ends at the time limit', async () => {
  const sockets = new Set<import('node:net').Socket>()
  let mode: 'trickle' | 'silent' = 'trickle'
  const server: Server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    if (mode === 'silent') return void response.flushHeaders()
    response.write('{"stmt_id":1,')
    const timer = setInterval(() => { response.write(' ') }, 50)
    response.on('close', () => clearInterval(timer))
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const gossip = createGossip({ peers: async () => [base], allowLoopbackHttp: true, timeoutMs: 300 })
    const trickled = gossip.pull(NULLIFIER, PI)
    assert.equal(await settledWithin(trickled, 2_000), true)
    assert.equal(await trickled, undefined)
    mode = 'silent'
    const silent = gossip.pull(NULLIFIER, PI)
    assert.equal(await settledWithin(silent, 2_000), true)
    assert.equal(await silent, undefined)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('G7 review 1: the watcher\'s run ends although a peer\'s body never ends, and the item without a proof is challenged; a proof that verifies is taken from the honest peer past a junk one', async () => {
  const item: QueueItem = {
    id: 7, seq: 1, denom: 'rune', recipient: 'thor1x', amount: 1n, fee: 0n, paid: 0n, lastEpoch: 0, paidInEpoch: 0n, created: 100, eligible: 1_000,
    source: { kind: 'slow', nf: NULLIFIER, hd: '00' }, watch: { stmtId: 1, piDigest: PI, proven: false }, auditOnly: false, parked: false, lastInstalment: 0n,
  }
  const monitor: HopsMonitor = { ...createHopsMonitor({ chain: {} as any, operator: 'thor1op', publicKey: () => new Uint8Array(32) }),
    nodeGate: () => ({ open: true }), snapshot: () => undefined }
  const kept: SecondProof[] = []
  const store = (accept: (wire: SecondProofWire) => boolean): SecondProofStore => ({
    async offer(body) {
      const wire = body as SecondProofWire
      if (!accept(wire)) return { accepted: false, reason: 'rejected' }
      const proof: SecondProof = { nullifier: wire.nullifier, stmtId: wire.stmt_id, publicInputs: new Uint8Array(1), proof: new Uint8Array(1), piDigest: PI }
      kept.push(proof)
      return { accepted: true, isNew: true, proof }
    },
    get: () => kept[0],
    prune: () => 0,
    size: () => kept.length,
  } as unknown as SecondProofStore)
  const actions = { challenged: [] as number[], proven: [] as number[],
    challenge: async (id: number) => { actions.challenged.push(id); return { txHash: 'C', code: 0 } },
    proveSecond: async (id: number) => { actions.proven.push(id); return { txHash: 'P', code: 0 } },
    expireChallenge: async () => ({ txHash: 'E', code: 0 }) }
  const chain = { height: async () => 500, denoms: async () => ['rune'], queue: async () => [item] }
  const slow = neverEnding()
  const watcher = createQueueWatcher({ chain: chain as any, monitor, store: store(() => false), actions: actions as any,
    gossip: createGossip({ peers: async () => ['https://slow.example'], timeoutMs: 200, fetch: fakeFetch({ 'https://slow.example': () => slow.response }) }) })
  const run = watcher.tick()
  assert.equal(await settledWithin(run, 2_000), true, 'the watcher\'s run ends')
  assert.deepEqual([(await run).watched, actions.challenged], [1, [7]])
  // A challenged item: the honest peer's proof (behind a junk one) is taken and answers the challenge.
  item.watch = { ...item.watch!, challenge: { by: 'thor1other', node: true, at: 450 } }
  const answering = createQueueWatcher({ chain: chain as any, monitor, store: store(wire => wire.proof === 'AA=='), actions: actions as any,
    gossip: createGossip({ peers: async () => ['https://junk.example', 'https://honest.example'],
      fetch: fakeFetch({ 'https://junk.example': () => okAnswer('Sk9OSw=='), 'https://honest.example': () => new Promise(resolve => setTimeout(() => resolve(okAnswer()), 50)) }) }) })
  await answering.tick()
  assert.deepEqual(actions.proven, [7])
})

test('G7 review 1: a pull checks one answer at a time: the first the caller takes ends it, and the answers behind it are not checked', async () => {
  const peers = async () => ['https://a.example', 'https://b.example', 'https://c.example']
  const gossip = createGossip({ peers, fetch: fakeFetch({ 'https://a.example': () => okAnswer(), 'https://b.example': () => okAnswer(), 'https://c.example': () => okAnswer() }) })
  let running = 0
  let most = 0
  let calls = 0
  const taken = await gossip.pull(NULLIFIER, PI, async () => {
    calls++
    running++
    most = Math.max(most, running)
    await new Promise(resolve => setTimeout(resolve, 30))
    running--
    return true
  })
  assert.deepEqual([taken?.proof, most, calls], ['AA==', 1, 1])
})
