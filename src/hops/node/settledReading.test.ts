import assert = require('node:assert/strict')
import test = require('node:test')

import { createRelayMetrics } from '../../v2/metrics'
import { V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { decideOwnFunds, OwnFundsReading } from '../../v2/screening/ownFunds'
import { createSettledReading, SETTLE_RETRY_SECONDS, settledAccounting, settledOwnFunds, SettledChain } from './settledReading'

// A return's attestation rests on a reading that holds the account's last action (settledReading.ts). The world of these tests is a chain
// whose account state is known per height, and an accounting that reads two blocks behind the tip, as the node's does
// (fundingSources.ts INDEX_SETTLE_BLOCKS). The heights, amounts and denominations of the first tests are mainnet's of 9.11.2026.

const ACCOUNT = 'thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm'
const USDC = 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const LAG = 2

type State = { nonce?: number; slotsUsed?: number; balances: Record<string, bigint>; own: Record<string, bigint> }

/** `history`: the account's state from each height on (ascending). The tip moves one block with every pause of the settled read. */
const world = (tip: number, history: Array<[number, State]>, options: { stalled?: boolean; maxWaitMs?: number } = {}) => {
  const stateAt = (height: number): State => {
    let found: State = { balances: {}, own: {} }
    for (const [from, state] of history) if (from <= height) found = state
    return found
  }
  const at = { tip, now: 0, reads: [] as number[], sleeps: 0, failing: false }
  const chain: SettledChain = {
    height: async () => {
      if (at.failing) throw new Error('no answer')
      return at.tip
    },
    balancesAt: async (_address, height) => new Map(Object.entries(stateAt(height).balances)),
    queryAt: async (message, height) => {
      assert.deepEqual(message, { account: { address: ACCOUNT } })
      const { nonce, slotsUsed } = stateAt(height)
      // WP-C's AccountResponse (chainTypes.ts parseAccount); null before the account exists.
      return nonce === undefined ? null : { address: ACCOUNT, account: { full_vk: '01'.repeat(32), safe_vk: '02'.repeat(32), slot_root: '03'.repeat(32), slot_count: 1024,
        dest_commit: '04'.repeat(32), nonce, created: 1, ...(slotsUsed !== undefined ? { slots_used: slotsUsed } : {}) } }
    },
  }
  const metrics = createRelayMetrics()
  const settle = createSettledReading({
    chain, metrics, clock: () => at.now, ...(options.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : {}),
    sleep: async ms => {
      at.sleeps++
      at.now += ms
      if (!options.stalled) at.tip++
    },
  })
  /** The accounting's reading: the account's own value two blocks behind the tip. */
  const read = async (): Promise<OwnFundsReading> => {
    const height = at.tip - LAG
    at.reads.push(height)
    return { subwallet: ACCOUNT, height, foreign: new Map(), swapRunning: false, own: new Map(Object.entries(stateAt(height).own)) }
  }
  return { at, settle, read, counters: () => metrics.flush().counters }
}

test('settled reading: an account nothing happened to is read once, two blocks behind the tip, without a wait', async () => {
  const { at, settle, read, counters } = world(500, [[100, { nonce: 3, balances: { rune: 700n }, own: { rune: 700n } }]])
  const reading = await settle(ACCOUNT, read)
  assert.equal(reading.height, 498)
  assert.deepEqual([at.reads, at.sleeps], [[498], 0])
  assert.deepEqual(counters(), {})
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 700n }]), { granted: true })
})

test('settled reading (mainnet 9.11., block 28605011): the coins of a borrow asked back one block after the call are attested from a reading that holds the call, not refused from one that ends before it', async () => {
  // 28605009 the Reserve funds 740 btc-btc; 28605011 the account's call (nonce 0 -> 1) puts 738 into its credit account, pays 2 as fee and
  // receives 17315492 USDC; the return is asked for at tip 28605012.
  const history: Array<[number, State]> = [
    [28605009, { nonce: 0, balances: { 'btc-btc': 740n }, own: { 'btc-btc': 740n } }],
    [28605011, { nonce: 1, balances: { [USDC]: 17_315_492n }, own: { [USDC]: 17_315_492n } }],
  ]
  // What the node answered on 9.11.: the reading at 28605010 knows no USDC.
  const before = world(28605012, history)
  assert.deepEqual(decideOwnFunds(await before.read(), [{ denom: USDC, amount: 17_315_492n }]),
    { granted: false, kind: 'not_own_funds', own: [{ denom: USDC, amount: 0n }] })

  const { at, settle, read, counters } = world(28605012, history)
  const reading = await settle(ACCOUNT, read)
  assert.deepEqual(at.reads, [28605010, 28605011])
  assert.equal(at.sleeps, 1)
  assert.deepEqual(decideOwnFunds(reading, [{ denom: USDC, amount: 17_315_492n }]), { granted: true })
  assert.deepEqual(counters(), { 'hops.attest.reading.waited': 1, 'hops.attest.reading.caught_up': 1 })
})

test('settled reading: own coins a call sent away two blocks ago are not attested again (the reading before the call still shows them; another payer\'s coins of the same amount keep the balance equal)', async () => {
  // 900: 100 own, 100 a stranger paid. 1000: the account's call sends 100 away (own value first) and nothing else changes the balance
  // but that; a second stranger's 100 arrives in the same block, so the balance reads 200 before and after.
  const history: Array<[number, State]> = [
    [900, { nonce: 4, balances: { [USDC]: 200n }, own: { [USDC]: 100n } }],
    [1000, { nonce: 5, balances: { [USDC]: 200n }, own: {} }],
  ]
  const stale = world(1001, history)
  // Without the rule: the reading at 999 grants 100 as own, though none of the balance is.
  assert.deepEqual(decideOwnFunds(await stale.read(), [{ denom: USDC, amount: 100n }]), { granted: true })

  const { at, settle, read } = world(1001, history)
  const reading = await settle(ACCOUNT, read)
  assert.ok(reading.height >= 1000, `the reading holds the call (${reading.height})`)
  assert.deepEqual(at.reads, [999, 1000])
  assert.deepEqual(decideOwnFunds(reading, [{ denom: USDC, amount: 100n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: USDC, amount: 0n }] })
})

test('settled reading: a return by standing order leaves the nonce where it is; its used slots say the account moved (another payer\'s coins of the same amount keep the balance equal)', async () => {
  // 900: 100 own. 1000: a standing order returns the 100 (the nonce stays 4, one more slot is used) and a stranger's 100 arrives in the
  // same block: the nonce and the balance read the same before and after.
  const history: Array<[number, State]> = [
    [900, { nonce: 4, slotsUsed: 2, balances: { [USDC]: 100n }, own: { [USDC]: 100n } }],
    [1000, { nonce: 4, slotsUsed: 3, balances: { [USDC]: 100n }, own: {} }],
  ]
  const stale = world(1001, history)
  // Without the rule: the reading at 999 grants the stranger's 100 as own.
  assert.deepEqual(decideOwnFunds(await stale.read(), [{ denom: USDC, amount: 100n }]), { granted: true })

  const { at, settle, read, counters } = world(1001, history)
  const reading = await settle(ACCOUNT, read)
  assert.ok(reading.height >= 1000, `the reading holds the standing order's return (${reading.height})`)
  assert.deepEqual(at.reads, [999, 1000])
  assert.equal(counters()['hops.attest.reading.waited'], 1)
  assert.deepEqual(decideOwnFunds(reading, [{ denom: USDC, amount: 100n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: USDC, amount: 0n }] })
})

test('settled reading: a payout that arrives without an action of the account (a swap\'s output in a later block) is waited for too', async () => {
  const history: Array<[number, State]> = [
    [700, { nonce: 2, balances: { rune: 50n }, own: { rune: 50n } }],
    [801, { nonce: 2, balances: { rune: 50n, 'ltc-ltc': 1_129_725n }, own: { rune: 50n, 'ltc-ltc': 1_129_725n } }],
  ]
  const { at, settle, read } = world(801, history)
  const reading = await settle(ACCOUNT, read)
  assert.deepEqual(at.reads, [799, 800, 801])
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'ltc-ltc', amount: 1_129_725n }]), { granted: true })
})

test('settled reading: someone paying the account in every block delays an attestation by the two blocks to the request\'s tip, and never blocks it', async () => {
  // A payment of 1 in each block from 600 on: the account never reads the same at two heights.
  const history: Array<[number, State]> = [[100, { nonce: 7, balances: { rune: 1_000n }, own: { rune: 1_000n } }]]
  for (let height = 600; height < 700; height++) history.push([height, { nonce: 7, balances: { rune: 1_000n + BigInt(height - 599) }, own: { rune: 1_000n } }])
  const { at, settle, read, counters } = world(650, history)
  const reading = await settle(ACCOUNT, read)
  // The request arrived at 650: the reading that reaches 650 is used, whatever arrived since.
  assert.equal(reading.height, 650)
  assert.equal(at.sleeps, 2)
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 1_000n }]), { granted: true })
  assert.equal(counters()['hops.attest.reading.behind'], undefined)
})

test('settled reading: an account created a block ago (no record of it at the reading\'s height) is waited for', async () => {
  const history: Array<[number, State]> = [[300, { nonce: 0, balances: { rune: 5n }, own: { rune: 5n } }]]
  const { at, settle, read } = world(300, history)
  const reading = await settle(ACCOUNT, read)
  assert.deepEqual(at.reads, [298, 299, 300])
  assert.equal(reading.own.get('rune'), 5n)
})

test('settled reading: a reading still behind after the wait is 503 reading_in_progress with a short Retry-After, never a refusal; a chain that does not answer is unavailable', async () => {
  const history: Array<[number, State]> = [
    [900, { nonce: 4, balances: { rune: 10n }, own: { rune: 10n } }],
    [1000, { nonce: 5, balances: { rune: 4n }, own: { rune: 4n } }],
  ]
  // The chain makes no block: the reading cannot reach the call.
  const stalled = world(1001, history, { stalled: true, maxWaitMs: 5_000 })
  await assert.rejects(() => stalled.settle(ACCOUNT, stalled.read), (error: unknown) =>
    error instanceof V2ScreeningUnavailableError && error.kind === 'reading_in_progress' && error.retryAfterSeconds === SETTLE_RETRY_SECONDS)
  assert.equal(stalled.at.sleeps, 5)
  assert.deepEqual(stalled.counters(), { 'hops.attest.reading.waited': 1, 'hops.attest.reading.behind': 1 })

  const down = world(1001, history)
  down.at.failing = true
  await assert.rejects(() => down.settle(ACCOUNT, down.read), (error: unknown) =>
    error instanceof V2ScreeningUnavailableError && error.kind === 'screening_unavailable' && error.retryAfterSeconds === 10)
  assert.deepEqual(down.at.reads, [], 'nothing is read while the chain cannot say where it is')
  assert.deepEqual(down.counters(), { 'hops.attest.reading.unavailable': 1 })

  // What the reading itself throws (a refusal, its own unavailability) passes through as it is.
  const refusal = new Error('refused')
  await assert.rejects(() => world(500, history).settle(ACCOUNT, async () => { throw refusal }), (error: unknown) => error === refusal)
  assert.throws(() => createSettledReading({ chain: down.at as unknown as SettledChain, maxWaitMs: -1 }), /Invalid settled reading bounds/)
})

test('settled reading: the two attest endpoints\' sources read through it (own funds and the screened return\'s accounting), with their arguments as given', async () => {
  const history: Array<[number, State]> = [
    [900, { nonce: 1, balances: { rune: 9n }, own: { rune: 9n } }],
    [1000, { nonce: 2, balances: { rune: 9n, 'btc-btc': 3n }, own: { rune: 9n, 'btc-btc': 3n } }],
  ]
  const { at, settle, read } = world(1001, history)
  const source = settledOwnFunds({ read: account => { assert.equal(account, ACCOUNT); return read() }, isAccount: async () => true }, settle)
  assert.equal((await source.read(ACCOUNT)).own.get('btc-btc'), 3n)
  assert.equal(await source.isAccount!(ACCOUNT), true)

  const second = world(1001, history)
  const seen: unknown[] = []
  const accounting = settledAccounting({
    account: async (subwallet, beforeScreening, options) => {
      seen.push([subwallet, beforeScreening, options])
      const height = second.at.tip - LAG
      return { subwallet, height, coins: new Map(), deficits: 0, shields: [], flaggedSources: [] }
    },
  }, second.settle)
  const result = await accounting.account(ACCOUNT, undefined, { ownFunds: true })
  assert.equal(result.height, 1000)
  assert.deepEqual(seen, [[ACCOUNT, undefined, { ownFunds: true }], [ACCOUNT, undefined, { ownFunds: true }]])
  assert.equal(at.sleeps, 1)
})
