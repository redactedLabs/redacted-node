import assert = require('node:assert/strict')
import test = require('node:test')

import { MAX_RELAYS_IN_SIGNER_QUEUE } from '../node/relay'
import { createSerialQueue } from '../node/submitter'
import { toBase64, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S } from '../primitives/slhdsa'
import { createTestAccount, createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode } from '../testing/harness'

// Errata E-75 (14), the recheck of release B, round 3: the limit of 8 counted only the dry runs of new holds and signed messages; an unheld forged relay, a held forged exit and a forged
// proof-free message each took a place in the signer's queue with nothing to bound them but the router. The mock's submitter has no queue, so here its simulate and submit go through the
// production createSerialQueue, as createCosmjsSubmitter does.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 131), d: Buffer.alloc(32, 132), home: address(780), rescue: address(781) })
const depositor = address(784)
let nextCounter = 0
const deposited = (through: { base: string }, count: number) =>
  depositThrough(proxy, through.base, depositor, Array.from({ length: count }, () => owner.deposit(nextCounter++, 'rune', 20n * RUNE)))
test.before(() => { proxy.fund(depositor, 'rune', 100_000n * RUNE) })

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** A node whose submitter is queued as in production; `stick` holds the head of the queue until the function it returns is called. */
const queuedNode = async (seed: number) => {
  const node = await startTestNode(proxy, { seed, cranks: false })
  const submitter = node.node.relayDeps.submitter as never as { simulate: (...args: unknown[]) => Promise<void>; submit: (...args: unknown[]) => Promise<unknown> }
  const realSimulate = submitter.simulate.bind(submitter)
  const realSubmit = submitter.submit.bind(submitter)
  const queue = createSerialQueue()
  const order: string[] = []
  const kindOf = (messages: any[]) => Object.keys((messages[messages.length - 1] as any).msg ?? messages[messages.length - 1])[0]
  submitter.simulate = (messages: any, ...rest: unknown[]) => queue.run(async () => { order.push(`simulate:${kindOf(messages)}`); return realSimulate(messages, ...rest) })
  submitter.submit = (messages: any, ...rest: unknown[]) => queue.run(async () => { order.push(`submit:${kindOf(messages)}`); return realSubmit(messages, ...rest) })
  const opens: Array<() => void> = []
  const stick = () => {
    let open: () => void = () => undefined
    const stuck = new Promise<void>(resolve => { open = resolve })
    opens.push(() => open())
    void queue.run(() => stuck)
    return () => open()
  }
  /** Behind the stuck head, once what was posted has got as far as it gets. */
  const waiting = async (expected: number) => {
    for (let look = 0; look < 200 && queue.depth() - 1 < expected; look++) await sleep(25)
    await sleep(100)
    return queue.depth() - 1
  }
  return { node, queue, order, stick, waiting, submitter, close: () => { opens.forEach(open => open()); return node.close() } }
}
const forgedFund = (node: { operator: string }, note: ReturnType<typeof owner.deposit>, account: ReturnType<typeof createTestAccount>, fill: number) => {
  const amount = 2n * RUNE
  const change = owner.change(note.nf, undefined, note.denom, note.amount - amount)
  return withMockProof({ fund: {
    nullifiers: [toHex(note.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(note.nf)),
    account: account.address, denom: note.denom, amount: amount.toString(), create: null, relayer: node.operator, expiry_height: proxy.height + 3_600,
    consent: { nonce: 0, key: 'full', signature: toBase64(new Uint8Array(SLH_DSA_SHA2_128S.sigBytes).fill(fill)) },
  } }, chainContextOf(proxy)).message
}
const noteIndex = (note: ReturnType<typeof owner.deposit>) => proxy.state.notes.findIndex((entry: { cm: string }) => entry.cm === toHex(note.cm))
const forgedExit = (note: ReturnType<typeof owner.deposit>, fill: number) => ({ exit_reveal: { to: 'home', address: address(1_000 + fill), opening: owner.opening(),
  notes: [{ index: noteIndex(note), rho: toHex(note.rho), denom: 'rune', amount: note.amount.toString() }], ancestry: [] } })
const code = (answer: { status: number; body: any }) => [answer.status, answer.body.code, answer.body.kind]
const tally = (answers: Array<{ status: number; body: any }>) => {
  const counts: Record<string, number> = {}
  for (const answer of answers) { const key = String(code(answer)); counts[key] = (counts[key] ?? 0) + 1 }
  return counts
}

test('12 unheld forged relays against a stuck queue: 8 wait and 4 get 429 BUSY, also while they wait in submit; a heartbeat has at most 8 ahead of it; afterwards the count is back at nothing', async () => {
  assert.equal(MAX_RELAYS_IN_SIGNER_QUEUE, 8)
  const q = await queuedNode(301)
  try {
    const [note, honest] = await deposited(q.node, 2)
    const account = createTestAccount(proxy.deployment, owner, 70, CHECKSUM)
    assert.equal((await post(q.node.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })).body.status, 'submitted')
    const open = q.stick()
    const posts = Array.from({ length: 12 }, (_, index) => post(q.node.base, '/relay', { msgs: [forgedFund(q.node, note, account, index + 1)] }))
    assert.equal(await q.waiting(8), 8)
    const before = q.order.length
    let beat = false
    const heartbeat = q.node.node.actions.heartbeat().then(() => { beat = true }, () => { beat = true })
    await sleep(100)
    assert.equal(beat, false)
    assert.equal(q.queue.depth() - 1, 9, 'the heartbeat behind the eight')
    open()
    const answers = await Promise.all(posts)
    await heartbeat
    assert.deepEqual(tally(answers), { '429,BUSY,signer_busy': 4, '409,CHAIN_REFUSED,InvalidSignature': 8 }, JSON.stringify(tally(answers)))
    // WH-H17: the chain's refusals are counted by their kind as well.
    const counted = q.node.metrics.flush().counters
    assert.deepEqual([counted['hops.relay.chain_refused'], counted['hops.relay.chain_refused.invalid_signature']], [8, 8])
    assert.equal(q.order.slice(before).length, 9)
    assert.match(q.order[q.order.length - 1], /:node$/)
    // Nothing stays counted.
    const payee = address(790)
    const { message } = withMockProof(withdrawMessage(owner, proxy, honest, { recipient: payee, amount: 1n * RUNE, relayer: q.node.operator, expiry: proxy.height + 600 }).message, chainContextOf(proxy))
    assert.equal((await post(q.node.base, '/relay', { msgs: [message] })).body.status, 'submitted')
    assert.equal(proxy.balance(payee, 'rune'), 1n * RUNE)
  } finally { await q.close() }
})

test('one counter: dry runs of new holds and unheld sends draw on the same eight', async () => {
  const q = await queuedNode(303)
  try {
    const [note] = await deposited(q.node, 1)
    const account = createTestAccount(proxy.deployment, owner, 71, CHECKSUM)
    assert.equal((await post(q.node.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })).body.status, 'submitted')
    const open = q.stick()
    const held = Array.from({ length: 5 }, (_, index) => post(q.node.base, '/relay', { msgs: [forgedFund(q.node, note, account, index + 1)], hold: { max_blocks: 3_000 } }))
    assert.equal(await q.waiting(5), 5)
    const unheld = Array.from({ length: 5 }, (_, index) => post(q.node.base, '/relay', { msgs: [forgedFund(q.node, note, account, index + 100)] }))
    assert.equal(await q.waiting(8), 8)
    open()
    const answers = await Promise.all([...held, ...unheld])
    assert.equal(answers.filter(answer => answer.body.kind === 'signer_busy').length, 2, JSON.stringify(tally(answers)))
    assert.equal(q.node.node.holds.size(), 0)
  } finally { await q.close() }
})

test('forged exits with `hold` are bounded too, and an exit\'s dry run without an answer is 429 BUSY: nothing was sent', async () => {
  const q = await queuedNode(305)
  try {
    const [note] = await deposited(q.node, 1)
    const open = q.stick()
    const posts = Array.from({ length: 12 }, (_, index) => post(q.node.base, '/relay', { msgs: [forgedExit(note, index + 1)], hold: { max_blocks: 3_000 } }))
    assert.equal(await q.waiting(8), 8)
    open()
    const answers = await Promise.all(posts)
    assert.equal(answers.filter(answer => answer.body.kind === 'signer_busy').length, 4, JSON.stringify(tally(answers)))
    assert.equal(answers.filter(answer => answer.status === 409).length, 8, JSON.stringify(tally(answers)))
    const simulate = q.submitter.simulate
    q.submitter.simulate = async () => { throw new Error('no answer') }
    const exit = await post(q.node.base, '/relay', { msgs: [forgedExit(note, 50)], hold: { max_blocks: 3_000 } })
    q.submitter.simulate = simulate
    assert.deepEqual(code(exit), [429, 'BUSY', 'chain_unavailable'], JSON.stringify(exit.body))
    assert.equal(exit.headers.get('retry-after'), '30')
  } finally { await q.close() }
})

test('no proof at all: forged refresh_slots, unheld, take no more than the eight places', async () => {
  const q = await queuedNode(307)
  try {
    const account = createTestAccount(proxy.deployment, owner, 72, CHECKSUM)
    assert.equal((await post(q.node.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })).body.status, 'submitted')
    const forged = (fill: number) => ({ refresh_slots: { account: account.address, nonce: 0, slot_root: '77'.repeat(32), slot_count: 8, expiry_height: proxy.height + 500,
      signature: toBase64(new Uint8Array(SLH_DSA_SHA2_128S.sigBytes).fill(fill)) } })
    const open = q.stick()
    const posts = Array.from({ length: 12 }, (_, index) => post(q.node.base, '/relay', { msgs: [forged(index + 1)] }))
    assert.equal(await q.waiting(8), 8)
    open()
    const answers = await Promise.all(posts)
    assert.equal(answers.filter(answer => answer.body.kind === 'signer_busy').length, 4, JSON.stringify(tally(answers)))
  } finally { await q.close() }
})
