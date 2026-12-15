import assert = require('node:assert/strict')
import test = require('node:test')

import { AttestationDeps, HttpAnswer } from './attest'
import { PendingEntry } from './chainTypes'
import { decidePendingReturn, OwnReturnsReading } from './ownFunds'
import { createOwnReturnAdmitter, MAX_ADMIT_SCAN, MAX_ADMIT_READINGS_PER_TICK, NOT_OWN_RECHECK_BLOCKS } from './ownReturnAdmit'

// Errata E-90 (X1): the decision over one pending return entry, from the account's replay of its debits to the Reserve.

const proxy = 'thor1proxy'
const debit = (height: number, amount: bigint, fromOwn: bigint, denom = 'rune', to = proxy) => ({ height, tx: `T${height}`, to, denom, amount, fromOwn })
const reading = (debits: OwnReturnsReading['debits'], height = 1_000, consistent = true): OwnReturnsReading => ({ height, consistent, debits })
const entry = { height: 500, denom: 'rune', amount: 40n }

test('X1: an entry is own when the account\'s debit of its coin to the proxy in its block came out of own value whole', () => {
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n)]), entry, proxy), { own: true })
  // Two slots in the block (the entry's and another): each is decided on its own debit (REVIEW-node L1: an own slot beside a stranger's
  // remainder is own, it no longer waits with it).
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n), debit(500, 10n, 10n)]), entry, proxy), { own: true })
  // (The stranger's slot went with the entry's return, on no leaf: it waits too. REVIEW1-node: one whose leaf the reading cannot tell is
  // named, for the admitter to find in the queue.)
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n), { ...debit(500, 10n, 9n), leaf: 'none' }]), entry, proxy), { own: true })
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n), debit(500, 10n, 9n)]), entry, proxy),
    { own: false, kind: 'later_not_own', later: [debit(500, 10n, 9n)] })
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n), debit(500, 10n, 0n)]), { ...entry, amount: 10n }, proxy), { own: false, kind: 'not_own_funds' })
  // Two slots of the same amount, one partly a stranger's: the reading cannot tell which is the entry's, so neither is own.
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n), debit(500, 40n, 1n)]), entry, proxy), { own: false, kind: 'not_own_funds' })
  // Part of it was a stranger's.
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 39n)]), entry, proxy), { own: false, kind: 'not_own_funds' })
  // Another block's, another denomination's, another recipient's debit is not this entry's.
  assert.deepEqual(decidePendingReturn(reading([debit(501, 40n, 40n), debit(500, 40n, 40n, 'btc-btc'), debit(500, 40n, 40n, 'rune', 'thor1other')]), entry, proxy),
    { own: false, kind: 'not_seen' })
  // A reading that stops before the block, or holds no debit of the entry's coin, does not decide.
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n)], 499), entry, proxy), { own: false, kind: 'not_seen' })
  assert.deepEqual(decidePendingReturn(reading([debit(500, 39n, 39n)]), entry, proxy), { own: false, kind: 'not_seen' })
  // No debit of the entry's amount: the block's debits of its denomination decide together, as before (all own, or not).
  assert.deepEqual(decidePendingReturn(reading([debit(500, 20n, 20n), debit(500, 20n, 20n)]), entry, proxy), { own: true })
  assert.deepEqual(decidePendingReturn(reading([debit(500, 20n, 20n), debit(500, 20n, 19n)]), entry, proxy), { own: false, kind: 'not_own_funds' })
  // A replay that misses the chain's balance trusts nothing.
  assert.deepEqual(decidePendingReturn(reading([debit(500, 40n, 40n)], 1_000, false), entry, proxy), { own: false, kind: 'inconsistent' })
})

// REVIEW1-node (X1 after a standing order): a queued return's own value must not have gone in at once a second time. 600 own, a queued
// return of 600 (by standing order, the nonce kept), then a return of 500 at once on an own-funds leaf granted at that nonce before it: the
// replay gives the queued entry the 600 (debits take own value first) and the later return none of it. Admitting the entry too would let
// 1,100 in at once against 600 own.
test('REVIEW1-node: a later debit that took the entry\'s own value and may have gone in on an own leaf is named; on a screened leaf or none it is not', () => {
  const queued = { height: 500, denom: 'rune', amount: 600n }
  const so = { ...debit(500, 600n, 600n), leaf: 'none' as const }
  const laterOwn = { ...debit(510, 500n, 0n), leaf: 'own' as const }
  assert.deepEqual(decidePendingReturn(reading([so, laterOwn]), queued, proxy), { own: false, kind: 'later_not_own', later: [laterOwn] })
  // The reading cannot tell its leaf (the K dialect, a ledger read before the leaf was recorded): named too.
  const laterUnknown = debit(510, 500n, 0n)
  assert.deepEqual(decidePendingReturn(reading([so, laterUnknown]), queued, proxy), { own: false, kind: 'later_not_own', later: [laterUnknown] })
  // Part of it own is still not whole.
  const laterPart = { ...debit(510, 500n, 499n), leaf: 'own' as const }
  assert.deepEqual(decidePendingReturn(reading([so, laterPart]), queued, proxy), { own: false, kind: 'later_not_own', later: [laterPart] })
  // On a screened-return leaf (the node screened its coins) or none (it waits its window), it took no own value as own: the entry is own.
  assert.deepEqual(decidePendingReturn(reading([so, { ...laterOwn, leaf: 'screened' }]), queued, proxy), { own: true })
  assert.deepEqual(decidePendingReturn(reading([so, { ...laterOwn, leaf: 'none' }]), queued, proxy), { own: true })
  // A later own return that came out of own value whole took none of the entry's; another denomination's or recipient's is not this one.
  assert.deepEqual(decidePendingReturn(reading([so, { ...debit(510, 500n, 500n), leaf: 'own' }]), queued, proxy), { own: true })
  assert.deepEqual(decidePendingReturn(reading([so, { ...debit(510, 500n, 0n, 'btc-btc'), leaf: 'own' }]), queued, proxy), { own: true })
  assert.deepEqual(decidePendingReturn(reading([so, { ...debit(510, 500n, 0n, 'rune', 'thor1other'), leaf: 'own' }]), queued, proxy), { own: true })
  // An earlier debit took its own value first: the entry is then not whole (as before), and a debit before it is never named.
  const earlier = { ...debit(490, 500n, 500n), leaf: 'own' as const }
  assert.deepEqual(decidePendingReturn(reading([earlier, { ...debit(500, 600n, 100n), leaf: 'none' }]), queued, proxy), { own: false, kind: 'not_own_funds' })
  assert.deepEqual(decidePendingReturn(reading([{ ...debit(490, 500n, 0n), leaf: 'own' }, so]), queued, proxy), { own: true })
})

// REVIEW-node M1: the admitter's scan of the admission queue. Before the fix each tick read the queue from its oldest entry and stopped
// after 300, so an own return behind 300 older entries (deposits, due entries, entries asked before) was never read and waited the full
// max(R, D). Now each tick reads the tail first (what was queued since the last tick), then the older entries from where the last sweep
// stopped, and wraps; the return entries it read stay in view until they are asked, half the newest and half the oldest a tick.

const WAIT = 7_200
/** A queue as the proxy answers `pending_deposits` (ascending ids, at most 30 a page), counting what each tick reads. */
const queueOf = () => {
  const entries: PendingEntry[] = []
  let nextId = 1
  let reads = 0
  let height = 10_000
  const add = (kind: 'deposit' | 'return', source = 'thor1someone'): PendingEntry => {
    const item: PendingEntry = { id: nextId++, kind, inner: '00'.repeat(32), denom: 'rune', amount: 1_000n, source, height, release: height + WAIT }
    entries.push(item)
    return item
  }
  const chain = {
    pendingEntries: async (after: number | undefined, limit: number) => {
      const page = entries.filter(item => after === undefined || item.id > after).slice(0, Math.min(limit, 30))
      reads += page.length
      return page
    },
    admitsOwnReturns: async () => true,
  }
  const deps = {
    chain,
    monitor: { nodeGate: () => ({ open: true }), snapshot: () => ({ height, proxyBuild: 'release', config: { ownFundsFastPath: true }, mode: { bunkerP: false } }) },
    ownFunds: { read: async () => { throw new Error('unused') }, returns: async () => { throw new Error('unused') } },
  } as unknown as AttestationDeps
  return {
    entries, add, deps,
    height: () => height,
    remove: (id: number) => { entries.splice(entries.findIndex(item => item.id === id), 1) },
    advance: (blocks: number) => { height += blocks },
    takeReads: () => { const value = reads; reads = 0; return value },
  }
}
/** A registered-root leaf as the batcher gives it (the admitter only reads its expiry). */
const leafExpiring = (expiry: number) => ({ node: 'thor1node', expiry_height: expiry, root: { registered: { root: 'ab'.repeat(32) } }, leaf_index: 0, path: [] })
/** An admitter over `queue` that finds the ids in `own` own (200) and every other return not own (403), recording what it asks and sends. */
const admitterOf = (queue: ReturnType<typeof queueOf>, own: Set<number>) => {
  const sent: number[] = []
  const asked: number[] = []
  const ask = async (id: number): Promise<HttpAnswer> => {
    asked.push(id)
    if (!queue.entries.some(item => item.id === id)) return { status: 404, body: { code: 'PENDING_NOT_FOUND' } }
    return own.has(id) ? { status: 200, body: { attestation: leafExpiring(queue.height() + 300) } } : { status: 403, body: { code: 'NOT_OWN_FUNDS' } }
  }
  const admitter = createOwnReturnAdmitter({
    attest: queue.deps, ask,
    actions: { admitOwnReturn: async id => { sent.push(id); queue.remove(id); return { txHash: `T${id}`, height: 0 } as never } },
  })
  return { admitter, sent, asked }
}

test('REVIEW-node M1: an own return behind 0, 250, 300, 1,000 or 5,000 older entries is admitted; a node that starts needs one tick per 300 entries', async () => {
  for (const older of [0, 250, 299, 300, 301, 1_000, 5_000]) {
    const queue = queueOf()
    for (let index = 0; index < older; index++) queue.add('deposit')
    const own = queue.add('return', 'thor1account')
    const { admitter, sent } = admitterOf(queue, new Set([own.id]))
    let ticks = 0
    while (!sent.includes(own.id) && ticks < 100) {
      await admitter.tick()
      ticks++
      assert.ok(queue.takeReads() <= MAX_ADMIT_SCAN, `a tick reads at most ${MAX_ADMIT_SCAN} entries (${older} older)`)
    }
    assert.deepEqual(sent, [own.id], `${older} older entries`)
    assert.equal(ticks, Math.ceil((older + 1) / MAX_ADMIT_SCAN), `${older} older entries: admitted at tick ${ticks}`)
  }
})

test('REVIEW-node M1: a running node reads a return queued after its last tick at the next tick, behind 3,000 older entries and 260 older returns still to ask', async () => {
  const queue = queueOf()
  const foreign: number[] = []
  for (let index = 0; index < 3_000; index++) {
    const item = queue.add(index % 10 === 0 ? 'return' : 'deposit')
    if (item.kind === 'return') foreign.push(item.id)
  }
  const ownIds = new Set<number>()
  const { admitter, sent, asked } = admitterOf(queue, ownIds)
  // A node that starts: ten ticks read the 3,000 entries; four of the returns read so far are asked each tick.
  for (let tick = 0; tick < 10; tick++) await admitter.tick()
  assert.equal(asked.length, 40)
  assert.ok(asked.includes(foreign[0]) && asked.includes(foreign[1]), 'the oldest returns are asked')
  // The account's own return, queued now behind 3,000 entries, 260 of them returns not asked yet: asked and admitted at the next tick.
  const own = queue.add('return', 'thor1account')
  ownIds.add(own.id)
  queue.takeReads()
  await admitter.tick()
  assert.ok(queue.takeReads() <= MAX_ADMIT_SCAN)
  assert.deepEqual(sent, [own.id])
  assert.equal(asked.length, 40 + MAX_ADMIT_READINGS_PER_TICK, 'at most four readings a tick')
  // The older returns go on being asked, the oldest first among them, each once until its recheck.
  for (let tick = 0; tick < 70; tick++) await admitter.tick()
  assert.deepEqual(new Set(asked.filter(id => id !== own.id)), new Set(foreign), 'every return asked')
  assert.equal(asked.filter(id => id === foreign[5]).length, 1, 'a return found not own is not asked again before its recheck')
  queue.advance(NOT_OWN_RECHECK_BLOCKS)
  await admitter.tick()
  assert.ok(asked.slice(-MAX_ADMIT_READINGS_PER_TICK).some(id => foreign.includes(id)), 'asked again after the recheck')
})

test('REVIEW-node M1: an entry already due is not asked (the admission crank admits it)', async () => {
  const queue = queueOf()
  const first = queue.add('return')
  queue.add('return')
  const { admitter, asked } = admitterOf(queue, new Set())
  queue.entries[1].release = queue.height()
  await admitter.tick()
  assert.deepEqual(asked, [first.id])
})

test('REVIEW-node M1: a leaf granted on request is sent at once with no reading of its own; an expired one is dropped', async () => {
  const queue = queueOf()
  for (let index = 0; index < 1_000; index++) queue.add('deposit')
  const own = queue.add('return', 'thor1account')
  const { admitter, sent, asked } = admitterOf(queue, new Set())
  assert.equal(admitter.offer(own.id, leafExpiring(queue.height() + 300)), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([sent, asked], [[own.id], []], 'sent by the node, no tick and no reading needed')
  assert.equal(admitter.status().admitted, 1)
  // An expired leaf is not sent (the client asks again); a leaf the admitter cannot read is refused.
  const late = queue.add('return', 'thor1account')
  assert.equal(admitter.offer(late.id, leafExpiring(queue.height() - 1)), true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent, [own.id])
  assert.equal(admitter.offer(late.id, { not: 'a leaf' }), false)
})
