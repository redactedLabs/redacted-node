import assert = require('node:assert/strict')
import { createHash } from 'node:crypto'
import test = require('node:test')

import { createRelayMetrics } from '../../v2/metrics'
import { createGrantWatch, Grant, GRANT_WATCH_MAX_TRIES, GRANT_WATCH_SETTLE_BLOCKS, grantSeen } from './grantWatch'
import { OwnReturnsReading } from './ownFunds'

// WH-H17 H14: a return leaf this node granted that the chain never saw is counted and logged once it expired; one a return used is not.

const ACCOUNT = 'thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm'
const OTHER = 'thor1kzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skzcqttu42q'
const PROXY = 'thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r'
const grant = (account: string, kind: Grant['kind'] = 'own', expiry = 1_030): Grant =>
  ({ account, kind, slots: [{ denom: 'rune', amount: 600n }, { denom: 'rune', amount: 400n }, { denom: 'btc-btc', amount: 7n }], height: 1_000, expiry })
const debit = (height: number, denom: string, amount: bigint) => ({ height, tx: 'AB'.repeat(32), to: PROXY, denom, amount, fromOwn: amount })

test('WH-H17 H14: a leaf is seen when the account paid the Reserve its coins between the grant\'s reading and its expiry, and only then', () => {
  const reading = (debits: ReturnType<typeof debit>[]): OwnReturnsReading => ({ height: 1_040, consistent: true, debits })
  assert.equal(grantSeen(grant(ACCOUNT), reading([debit(1_010, 'rune', 1_000n), debit(1_010, 'btc-btc', 7n)])), true)
  // The rune in two returns of the window: seen.
  assert.equal(grantSeen(grant(ACCOUNT), reading([debit(1_005, 'rune', 500n), debit(1_020, 'rune', 500n), debit(1_020, 'btc-btc', 7n)])), true)
  // Less than the leaf's rune, a coin missing, a return before the reading or after the expiry: unseen.
  assert.equal(grantSeen(grant(ACCOUNT), reading([debit(1_010, 'rune', 999n), debit(1_010, 'btc-btc', 7n)])), false)
  assert.equal(grantSeen(grant(ACCOUNT), reading([debit(1_010, 'rune', 1_000n)])), false)
  assert.equal(grantSeen(grant(ACCOUNT), reading([debit(1_000, 'rune', 1_000n), debit(1_000, 'btc-btc', 7n)])), false)
  assert.equal(grantSeen(grant(ACCOUNT), reading([debit(1_031, 'rune', 1_000n), debit(1_031, 'btc-btc', 7n)])), false)
  // Two leaves of one account, one return after both: it used the later one; the earlier was never used.
  const earlier = grant(ACCOUNT)
  const later: Grant = { ...grant(ACCOUNT), height: 1_005, expiry: 1_035 }
  const one = reading([debit(1_010, 'rune', 1_000n), debit(1_010, 'btc-btc', 7n)])
  assert.deepEqual([grantSeen(earlier, one, [earlier, later]), grantSeen(later, one, [earlier, later])], [false, true])
})

test('WH-H17 H14: after the expiry the watch counts each grant seen or unseen, logs only the unseen by an account digest, waits for a reading past the expiry, and gives up after a few tries', async () => {
  const metrics = createRelayMetrics()
  const lines: string[] = []
  const readings = new Map<string, OwnReturnsReading>([
    [ACCOUNT, { height: 1_040, consistent: true, debits: [debit(1_010, 'rune', 1_000n), debit(1_010, 'btc-btc', 7n)] }],
    [OTHER, { height: 1_040, consistent: true, debits: [] }],
  ])
  let asked = 0
  const watch = createGrantWatch({ returns: async account => { asked++; return readings.get(account)! }, metrics, log: line => lines.push(line) })
  watch.granted(grant(ACCOUNT))
  watch.granted(grant(OTHER, 'screened'))
  // Not yet past the expiry and the settling blocks: nothing is read.
  await watch.check(1_030 + GRANT_WATCH_SETTLE_BLOCKS - 1)
  assert.deepEqual([watch.size(), asked], [2, 0])
  await watch.check(1_030 + GRANT_WATCH_SETTLE_BLOCKS)
  assert.equal(watch.size(), 0)
  const counters = metrics.flush().counters
  assert.deepEqual([counters['hops.attest.grant_watch.seen.own'], counters['hops.attest.grant_watch.unseen.screened']], [1, 1])
  assert.equal(lines.length, 1)
  assert.match(lines[0], /a screened return leaf granted at 1000 \(expiry 1030\) was never used on chain: account [0-9a-f]{12}, btc-btc, rune/)
  assert.ok(!lines[0].includes(OTHER), 'never the address')
  // A reading behind the expiry (or not consistent) waits; after GRANT_WATCH_MAX_TRIES it is counted as undecided.
  readings.set(OTHER, { height: 1_020, consistent: true, debits: [] })
  watch.granted(grant(OTHER))
  for (let tries = 1; tries < GRANT_WATCH_MAX_TRIES; tries++) await watch.check(2_000)
  assert.equal(watch.size(), 1)
  await watch.check(2_000)
  assert.equal(watch.size(), 0)
  assert.equal(metrics.flush().counters['hops.attest.grant_watch.undecided.own'], 1)
  // A reading that fails is counted and tried again later.
  const failing = createGrantWatch({ returns: async () => { throw new Error('down') }, metrics })
  failing.granted(grant(ACCOUNT))
  await failing.check(2_000)
  assert.equal(failing.size(), 1)
  assert.equal(metrics.flush().counters['hops.attest.grant_watch.read_failed'], 1)
})

test('REVIEW2-node L2: the log\'s account tag is no plain hash of the address (which the public account list reverses): the same within one watch, another in the next process', async () => {
  const tagsOf = async (watch: ReturnType<typeof createGrantWatch>, lines: string[], accounts: string[]) => {
    for (const account of accounts) watch.granted(grant(account, 'screened'))
    await watch.check(1_030 + GRANT_WATCH_SETTLE_BLOCKS)
    return lines.map(line => /account ([0-9a-f]{12}),/.exec(line)![1])
  }
  const unused = async () => ({ height: 1_040, consistent: true, debits: [] })
  const firstLines: string[] = []
  const first = await tagsOf(createGrantWatch({ returns: unused, log: line => firstLines.push(line) }), firstLines, [ACCOUNT, OTHER, ACCOUNT])
  // Whoever holds the account list can hash every address in it: no tag is the address's SHA-256, or any digest of it without the key.
  for (const account of [ACCOUNT, OTHER]) {
    for (const plain of [createHash('sha256').update(account).digest('hex'), createHash('sha512').update(account).digest('hex')]) {
      assert.ok(!first.includes(plain.slice(0, 12)), 'a plain hash of the address')
    }
  }
  // One account, one tag while the process runs (the operator can tell repeats apart); two accounts, two tags.
  assert.equal(first[0], first[2])
  assert.notEqual(first[0], first[1])
  // The next process (a new watch) tags the same account anew.
  const nextLines: string[] = []
  const next = await tagsOf(createGrantWatch({ returns: unused, log: line => nextLines.push(line) }), nextLines, [ACCOUNT])
  assert.notEqual(next[0], first[0])
})

test('WH-H17 H14: the watch is bounded: beyond its size the oldest grant is dropped and counted', () => {
  const metrics = createRelayMetrics()
  const watch = createGrantWatch({ returns: async () => ({ height: 0, consistent: false, debits: [] }), metrics, max: 2 })
  for (let index = 0; index < 3; index++) watch.granted(grant(ACCOUNT))
  assert.equal(watch.size(), 2)
  assert.equal(metrics.flush().counters['hops.attest.grant_watch.dropped'], 1)
})
