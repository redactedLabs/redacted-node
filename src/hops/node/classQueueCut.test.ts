import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { address } from '../testing/harness'
import { createMockProxy } from '../testing/mockProxy'
import { createQueueCrank } from './cranks'
import { createDriveSnapshots } from './driveSnapshot'
import { createFeedReader } from './feeds'
import { HopsMonitor, HopsSnapshot } from './monitor'
import { createSecondProofStore } from './secondProofs'
import { createMockVerifier } from './verifiers'
import { createQueueWatcher } from './watch'

// FU-REVIEW6 (medium, chain.ts:92 and :283): under the default class `*` (errata E-84, release C) the node took at most 512 class coins of the
// proxy's `queued_denoms` by name and dropped the rest without a trace. Anyone can queue a payout in a coin of their own, so 513 such coins
// sorting before a real one (`x/a0000`... before `x/ruji` and `x/staking-x/ruji`) kept every node's queue crank, watch, `queues` feed and
// drive snapshot from the real coin's queue. `queued_denoms` names only coins the queue owes a payout in: the node reads it to its end, and
// the crank reads the class coins in turn, so each is reached within a bound of checks whatever comes before it.

const JUNK = 520
const VICTIMS = ['x/ruji', 'x/staking-x/ruji']
const VICTIM_RECIPIENT = address(9)

const item = (proxy: ReturnType<typeof createMockProxy>, id: number, denom: string, recipient = address(6)) => ({
  id, seq: id, denom, recipient, amount: 20_000n, paid: 0n, created: proxy.height - 10, eligible: proxy.height - 1,
  source: { fast: { stmt: 1, nf_a: id.toString(16).padStart(64, '0'), nf_b: null, hc: 'bb'.repeat(32) } }, audit_only: false,
})

/** A release C proxy with `*` and `queued_denoms`: 520 queued junk coins sorting before the two real ones, each with a payout due, and one in RUNE. */
const attacked = () => {
  const proxy = createMockProxy({ defaultClass: {}, queuedDenomsQuery: true })
  proxy.state.queue.push(...Array.from({ length: JUNK }, (_unused, index) => item(proxy, 1_000 + index, `x/a${String(index).padStart(4, '0')}`)))
  proxy.state.queue.push(item(proxy, 5_000, VICTIMS[0], VICTIM_RECIPIENT), item(proxy, 5_001, VICTIMS[1], VICTIM_RECIPIENT), item(proxy, 5_002, 'rune'))
  assert.ok(VICTIMS.every(victim => `x/a${String(JUNK - 1).padStart(4, '0')}` < victim), 'the junk sorts before the real coins')
  return proxy
}

const serving = { mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true },
  config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot

test('FU-REVIEW6: the reader lists every queued class coin, past 512 junk ones sorting before them (now and at a pinned height)', async () => {
  const proxy = attacked()
  const listed = await proxy.chain.denoms()
  const pinned = await proxy.chain.queueDenomsAt!(proxy.height)
  assert.equal(listed.length, JUNK + VICTIMS.length + 1, 'every queued coin and RUNE, none dropped')
  for (const victim of VICTIMS) assert.ok(listed.includes(victim) && pinned.includes(victim), `${victim} is listed`)
  assert.deepEqual(pinned, listed)
})

test('FU-REVIEW6: the queue crank reaches a real class coin past 512 queued junk coins within 5 checks, and RUNE at every check', async () => {
  const proxy = attacked()
  const perTick: string[][] = []
  let sent: string[] = []
  const crank = createQueueCrank({
    chain: proxy.chain,
    monitor: { snapshot: () => serving, nodeGate: () => ({ open: true }) as never },
    // Nothing is paid here, so every junk coin stays due at every check (the attacker's best case).
    actions: { queueRelease: async denom => { sent.push(denom); return { txHash: 'Q', height: proxy.height, code: 0 } } },
    jitterMs: 0, minBlocks: 60, random: () => 0.37,
  })
  // 522 class coins, 128 read a check (CLASS_DENOMS_PER_CHECK): ceil(522 / 128) = 5 checks cover all of them, wherever the turn starts.
  for (let tick = 0; tick < 5; tick++) {
    sent = []
    assert.equal(await crank.tick(), 'released')
    perTick.push(sent)
  }
  const all = new Set(perTick.flat())
  for (const victim of VICTIMS) assert.ok(all.has(victim), `${victim} is cranked within 5 checks`)
  assert.equal(all.size, JUNK + VICTIMS.length + 1, 'every queued coin was cranked within 5 checks')
  for (const [tick, names] of perTick.entries()) {
    assert.ok(names.includes('rune'), `RUNE (listed by name) is cranked at check ${tick + 1}`)
    assert.ok(names.length <= 128 + 1, `check ${tick + 1} sends at most 128 class cranks and RUNE's (${names.length})`)
  }
})

test('FU-REVIEW6: the watch challenges a watched payout in a real class coin past 512 queued junk coins', async () => {
  const proxy = attacked()
  const watched = { ...item(proxy, 6_000, VICTIMS[1], VICTIM_RECIPIENT), eligible: proxy.height + 100,
    watch: { stmt_id: 1, pi_digest: 'cc'.repeat(32), challenge: null, proven: false } }
  proxy.state.queue.push(watched)
  const challenged: number[] = []
  const monitor = { snapshot: () => serving, nodeGate: () => ({ open: true }) } as unknown as HopsMonitor
  const watcher = createQueueWatcher({
    chain: proxy.chain, monitor, store: createSecondProofStore({ independent: createMockVerifier('hops-localnet-1'), secondVkIds: () => [258, 516, 770] }),
    actions: { challenge: async id => { challenged.push(id); return { txHash: 'C', code: 0 } }, proveSecond: async () => ({ txHash: 'P', code: 0 }),
      expireChallenge: async () => ({ txHash: 'E', code: 0 }) },
  })
  const status = await watcher.tick()
  assert.equal(status.lastError, undefined)
  assert.equal(status.watched, 1)
  assert.deepEqual(challenged, [6_000])
})

test('FU-REVIEW6: the queues feed and the drive snapshot carry a real class coin\'s queue past 512 queued junk coins', async () => {
  const proxy = attacked()
  const reader = createFeedReader({ chain: proxy.chain })
  const records: Array<{ denom: string; id: number }> = []
  let denoms: string[] = []
  let from: string | undefined
  for (let page = 0; page < 10; page++) {
    const answer = await reader.read('queues', { limit: '500', height: String(proxy.height), ...(from ? { from } : {}) })
    assert.equal(answer.status, 200)
    const body = answer.body as { denoms: string[]; records: Array<{ denom: string; id: number }>; next: string | null }
    denoms = body.denoms
    records.push(...body.records)
    if (body.next === null) break
    from = body.next
  }
  for (const victim of VICTIMS) {
    assert.ok(denoms.includes(victim), `the feed names ${victim}`)
    assert.ok(records.some(record => record.denom === victim), `the feed carries ${victim}'s queue`)
  }
  assert.equal(records.length, JUNK + VICTIMS.length + 1)
  const dir = mkdtempSync(join(tmpdir(), 'hops-class-cut-'))
  try {
    const snapshots = createDriveSnapshots({ chain: { queryAt: (message, height) => proxy.chain.queryAt(message, height), queueDenomsAt: height => proxy.chain.queueDenomsAt!(height) }, dir })
    const snapshot = await snapshots.at(proxy.height)
    assert.equal(snapshot.queuedFor(VICTIM_RECIPIENT), true, 'what the queue owes in the real coins is in the snapshot')
    snapshot.release()
    snapshots.clear()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
