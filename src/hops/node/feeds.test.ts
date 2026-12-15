import assert = require('node:assert/strict')
import test = require('node:test')

import { toBech32 } from '@cosmjs/encoding'

import { createFeedReader } from './feeds'

// GET /feed/balances (finding 85 of Rujira's review, and finding 14's address reads): what a client can read instead of asking a chain API about each of its
// Spending accounts. Bank balances of every registered account, the same pages for every client, so a node learns nothing about which account a client cares about.
const account = (seed: number) => toBech32('thor', new Uint8Array(32).fill(seed))
const accounts = Array.from({ length: 120 }, (_, index) => account(index + 1)).sort()

const readerOver = (height = 5_000) => {
  const reads: Array<[string, number]> = []
  const reader = createFeedReader({
    chain: {
      height: async () => height,
      queryAt: async (message: Record<string, unknown>, at: number) => {
        const { start_after: startAfter, limit } = message.accounts as { start_after: string | null; limit: number }
        reads.push([`accounts ${startAfter ?? ''}`, at])
        return { accounts: accounts.filter(address => startAfter === null || address > startAfter).slice(0, limit).map(address => ({ address, account: {} })) }
      },
      balancesAt: async (address: string, at: number) => {
        reads.push([address, at])
        return new Map([['thor.ruji', 2n], ['rune', BigInt(accounts.indexOf(address) + 1)]])
      },
    },
  })
  return { reader, reads }
}

test('finding 85: the balances feed pages over every Spending account with their 32-byte addresses as the cursor, all at one height', async () => {
  const { reader, reads } = readerOver()
  const seen: string[] = []
  let from: string | undefined
  let pinned: number | undefined
  let pages = 0
  for (;;) {
    const answer = await reader.read('balances', { ...(from ? { from } : {}), ...(pinned ? { height: String(pinned) } : {}) })
    assert.equal(answer.status, 200)
    const body = answer.body as { kind: string; height: number; records: Array<{ address: string; balances: Array<{ denom: string; amount: string }> }>; next: string | null }
    assert.equal(body.kind, 'balances')
    pinned ??= body.height
    assert.equal(body.height, 5_000, 'the height the first page named')
    assert.ok(body.records.length <= 50, 'at most 50 a page')
    for (const record of body.records) {
      seen.push(record.address)
      assert.deepEqual(record.balances, [{ denom: 'rune', amount: String(accounts.indexOf(record.address) + 1) }, { denom: 'thor.ruji', amount: '2' }], 'sorted by denom, amounts as strings')
    }
    pages += 1
    if (body.next === null) break
    from = body.next
  }
  assert.deepEqual(seen, accounts)
  assert.equal(pages, 3)
  assert.ok(reads.every(([, at]) => at === 5_000), 'one height for all of it')
})

test('finding 85: the feed has no way to ask about one account, and a page is the same for every client', async () => {
  const { reader, reads } = readerOver()
  for (const query of [{ address: accounts[0] }, { account: accounts[0] }, { limit: '51' }, { from: 'thor1notanaddress' }, { denom: 'rune' }]) {
    assert.equal((await reader.read('balances', query)).status, 400, JSON.stringify(query))
  }
  const first = await reader.read('balances', { limit: '10' })
  const before = reads.length
  assert.deepEqual(await reader.read('balances', { limit: '10' }), first)
  assert.equal(reads.length, before, 'a second client of the same page costs the chain nothing')
})

// The 42-coin review (blocker 1): GET /feed/queues, every listed denomination's queue in one paged read. A client read
// `queue?denom=` once per listed coin each sync (about 50 requests per node with 42 coins against 120 a minute), and named
// each denomination; this read names none and is the same for every client.
const queuesReader = (height = 7_000, perDenom: Record<string, number> = { 'btc-btc': 3, rune: 250, 'eth-usdc-0xabc': 0 }) => {
  const reads: Array<[string, number]> = []
  const reader = createFeedReader({
    chain: {
      height: async () => height,
      queryAt: async (message: Record<string, unknown>, at: number) => {
        if ('denoms' in message) {
          reads.push(['denoms', at])
          // the proxy's own order, RUNE among them
          return { denoms: Object.keys(perDenom).reverse().map(denom => ({ config: { denom, enabled: true }, pending: null })) }
        }
        const { denom, start_after: startAfter, limit } = message.queue as { denom: string; start_after: number | null; limit: number }
        reads.push([`queue ${denom} ${startAfter ?? ''}`, at])
        const items = Array.from({ length: perDenom[denom] ?? 0 }, (_, seq) => ({ id: 1_000 + seq, denom, seq }))
        return { denom, head_seq: 0, next_seq: items.length, items: items.filter(item => startAfter === null || item.seq > startAfter).slice(0, limit) }
      },
      balancesAt: async () => new Map(),
    },
  })
  return { reader, reads }
}

test('the 42-coin review: the queues feed serves every listed denomination\'s queue in one paged read, by denomination then queue order, at one height', async () => {
  const { reader, reads } = queuesReader()
  const records: Array<{ denom: string; seq: number }> = []
  let from: string | undefined
  let pinned: number | undefined
  let pages = 0
  for (;;) {
    const answer = await reader.read('queues', { limit: '100', ...(from ? { from } : {}), ...(pinned ? { height: String(pinned) } : {}) })
    assert.equal(answer.status, 200)
    const body = answer.body as { kind: string; height: number; denoms: string[]; records: Array<{ denom: string; seq: number }>; next: string | null }
    assert.equal(body.kind, 'queues')
    assert.deepEqual(body.denoms, ['btc-btc', 'eth-usdc-0xabc', 'rune'], 'every listed denomination, sorted')
    pinned ??= body.height
    assert.equal(body.height, 7_000)
    records.push(...body.records)
    pages += 1
    if (body.next === null) break
    from = body.next
  }
  assert.equal(pages, 3)
  assert.equal(records.length, 253)
  assert.deepEqual(records.slice(0, 4).map(r => `${r.denom}:${r.seq}`), ['btc-btc:0', 'btc-btc:1', 'btc-btc:2', 'rune:0'])
  assert.deepEqual(records.slice(-1).map(r => `${r.denom}:${r.seq}`), ['rune:249'])
  assert.ok(reads.every(([, at]) => at === 7_000), 'one height for all of it')
  // the proxy's queue was read once per denomination and page, for all three pages together
  assert.equal(reads.filter(([what]) => what === 'denoms').length, 1)
  assert.equal(reads.filter(([what]) => what.startsWith('queue rune')).length, 3)
})

test('the 42-coin review: the queues feed takes no denomination and bounds its pages', async () => {
  const { reader } = queuesReader()
  assert.equal((await reader.read('queues', { denom: 'rune' })).status, 400)
  assert.equal((await reader.read('queues', { limit: '501' })).status, 400)
  assert.equal((await reader.read('queues', { from: 'x' })).status, 400)
  const all = await reader.read('queues', {})
  assert.equal(all.status, 200)
  assert.equal((all.body as { records: unknown[] }).records.length, 253, 'up to 500 a page by default')
  assert.equal((all.body as { next: string | null }).next, null)
})

// FINISH-FIX P4/P5 (the local chain's "nonce has moved" and "Deposit first" right after a confirmed message): the feed's height never goes
// back. A read of the chain that answers lower (a backend that lags behind the one read before, or a slow reply that comes back after a
// newer one) keeps the highest height seen, and the block a relay of this node was confirmed in raises it at once, within the cache's 2 s.
const observe = (reader: unknown, height: number) => (reader as { observe(height: number): void }).observe(height)
const heightsReader = (heights: number[], clock: () => number) => {
  const asked: number[] = []
  const reader = createFeedReader({
    chain: {
      height: async () => heights.length > 1 ? heights.shift()! : heights[0],
      queryAt: async (message: Record<string, unknown>, at: number) => {
        asked.push(at)
        return { accounts: [] as unknown[] }
      },
      balancesAt: async () => new Map(),
    },
    clock,
  })
  return { reader, asked }
}
const heightOf = (answer: { status: number; body: unknown }) => {
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  return (answer.body as { height: number }).height
}

test('FINISH-FIX P4/P5: a read of the chain that answers a lower height (a lagging backend) never moves the feed back', async () => {
  let now = 0
  const { reader, asked } = heightsReader([5_000, 4_990, 5_001], () => now)
  assert.equal(heightOf(await reader.read('balances', {})), 5_000)
  now += 2_500
  assert.equal(heightOf(await reader.read('balances', {})), 5_000, 'the backend said 4,990: the feed stays at 5,000')
  now += 2_500
  assert.equal(heightOf(await reader.read('balances', {})), 5_001)
  assert.ok(asked.every((at, index) => index === 0 || at >= asked[index - 1]), `never an older page: ${asked.join(', ')}`)
})

test('FINISH-FIX P4/P5: the block a relay was confirmed in raises the feed at once, inside the cache time; a lower one changes nothing', async () => {
  let now = 0
  const { reader } = heightsReader([5_000], () => now)
  assert.equal(heightOf(await reader.read('balances', {})), 5_000)
  now += 500
  observe(reader, 5_003)
  assert.equal(heightOf(await reader.read('balances', {})), 5_003, 'the confirmed block, not the 5,000 read 0.5 s before')
  observe(reader, 4_000)
  now += 500
  assert.equal(heightOf(await reader.read('balances', {})), 5_003)
  // The chain answers 5,000 again after the cache time (its backend is behind the block it confirmed in): still 5,003.
  now += 2_500
  assert.equal(heightOf(await reader.read('balances', {})), 5_003)
  // A pin at the confirmed block is served; one far above it is not.
  assert.equal(heightOf(await reader.read('balances', { height: '5003' })), 5_003)
  assert.equal((await reader.read('balances', { height: String(5_003 + 600) })).status, 409)
})

test('FINISH-FIX P4/P5: requests that come in while the chain is read share one read, and a reply that comes back late cannot lower the height', async () => {
  let calls = 0
  const pending: Array<(height: number) => void> = []
  const reader = createFeedReader({
    chain: {
      height: () => { calls += 1; return new Promise<number>(resolve => pending.push(resolve)) },
      queryAt: async () => ({ accounts: [] as unknown[] }),
      balancesAt: async () => new Map(),
    },
    clock: () => 0,
  })
  const first = reader.read('balances', {})
  const second = reader.read('balances', { limit: '10' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1, 'one read of the chain for both')
  pending.shift()!(7_000)
  assert.deepEqual([heightOf(await first), heightOf(await second)], [7_000, 7_000])
  // An observed block above the chain's next answer, then that answer: the higher stays.
  observe(reader, 7_010)
  assert.equal(heightOf(await reader.read('balances', {})), 7_010)
})
