import assert = require('node:assert/strict')
import test = require('node:test')

import { ADMISSION_PAUSED_TEXT, NOTHING_TO_ADMIT_TEXT } from '../../v2/node/admission'
import { CHURN_NOT_DUE_TEXT } from '../../v2/node/contract'
import { createRelayMetrics } from '../../v2/metrics'
import { REJECT_VOTE_ANSWERS } from '../../v2/node/rejectVotes'
import { SignRefusedError } from '../signer/requests'
import { address } from '../testing/harness'
import { LaneInfo, QueueItem, releasable } from './chainTypes'
import { createQueueCrank, todaysAnswer } from './cranks'
import { HopsSnapshot } from './monitor'
import { SubmissionFailedError } from './submitter'

const item = (overrides: Partial<QueueItem> = {}): QueueItem => ({
  id: 1, seq: 1, denom: 'rune', recipient: address(6), amount: 1_000n, fee: 0n, paid: 0n, lastEpoch: 0, paidInEpoch: 0n, created: 100, eligible: 1_000,
  source: { kind: 'fast', stmt: 1, nfA: 'aa'.repeat(32), hc: 'bb'.repeat(32) }, auditOnly: false, parked: false, lastInstalment: 0n, ...overrides,
})

test('releasable: eligible, something left, not audit-only, not parked (E-24), not under an unanswered challenge, not frozen by Alarm', () => {
  assert.equal(releasable(item(), 999, false, 120), false, 'not yet eligible')
  assert.equal(releasable(item(), 1_000, false, 120), true)
  assert.equal(releasable(item({ paid: 1_000n }), 1_000, false, 120), false, 'paid')
  assert.equal(releasable(item({ fee: 10n, paid: 990n }), 1_000, false, 120), false, 'paid up to its fee')
  assert.equal(releasable(item({ auditOnly: true }), 1_000, false, 120), false)
  // Errata E-24: a parked item (its recipient refused an instalment) leaves the crank's walk.
  assert.equal(releasable(item({ parked: true, paid: 400n }), 1_000, false, 120), false, 'parked')
  assert.equal(releasable(item({ paid: 400n }), 1_000, false, 120), true, 'partly paid, not parked')
  const challenge = { by: address(3), node: true, at: 950 }
  assert.equal(releasable(item({ watch: { stmtId: 1, piDigest: 'cc'.repeat(32), proven: false, challenge } }), 1_000, false, 120), false)
  assert.equal(releasable(item({ watch: { stmtId: 1, piDigest: 'cc'.repeat(32), proven: true, challenge } }), 1_000, false, 120), true, 'answered')
  assert.equal(releasable(item(), 1_100, true, 120), false, 'frozen by Alarm until eligible + ALARM_QUEUE_CAP')
  assert.equal(releasable(item(), 1_120, true, 120), true)
})

test('queue crank: sends queue_release for a denomination with a payable item, not again in the same epoch once paid, never in Bunker-P or closed', async () => {
  let height = 1_000
  let items: QueueItem[] = [item()]
  let lane: LaneInfo = { denom: 'rune', watch: 0n, alarmActive: false, queueLast: 0, queueLevel: 0n, queuedOutflow: 1_000n }
  let snapshot: Partial<HopsSnapshot> = { mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true },
    config: { alarmQueueCap: 120 } as HopsSnapshot['config'] }
  let open = true
  const sent: Array<[string, number]> = []
  const crank = createQueueCrank({
    chain: { height: async () => height, denoms: async () => ['rune'], queue: async () => items, lane: async () => lane },
    monitor: { snapshot: () => snapshot as HopsSnapshot, nodeGate: () => (open ? { open: true } : { open: false, reason: 'node_inactive' }) as never },
    actions: { queueRelease: async (denom, limit) => { sent.push([denom, limit]); return { txHash: 'Q', height, code: 0 } } },
    jitterMs: 0, minBlocks: 60,
  })
  assert.equal(await crank.tick(), 'released')
  assert.deepEqual(sent, [['rune', 30]])
  // Paid an instalment in this epoch (600 blocks) and cranked 10 blocks ago: not again yet.
  items = [item({ paid: 100n, lastEpoch: 1, paidInEpoch: 100n })]
  lane = { ...lane, queueLast: 1_000 }
  height = 1_010
  assert.equal(await crank.tick(), 'idle')
  height = 1_060
  assert.equal(await crank.tick(), 'released', 'minBlocks since the last crank by anyone')
  height = 1_200
  items = [item({ paid: 100n, lastEpoch: 1, paidInEpoch: 100n, auditOnly: true })]
  assert.equal(await crank.tick(), 'idle', 'nothing payable')
  // Errata E-24: an item that is only parked makes no crank due. The real proxy's `queue` lists none (`reply` took it out of the order); the walk skips one anyway,
  // and the crank does not count parked items: a reading of `queue` cannot see them, so a counter would read 0 for ever.
  items = [item({ id: 2, paid: 100n, parked: true })]
  assert.equal(await crank.tick(), 'idle', 'parked items wait for queue_redirect_home')
  assert.equal('parked' in crank.status(), false)
  items = [item()]
  snapshot = { ...snapshot, mode: { ...snapshot.mode!, bunkerP: true } }
  assert.equal(await crank.tick(), 'bunker')
  snapshot = { ...snapshot, mode: { ...snapshot.mode!, bunkerP: false } }
  open = false
  assert.equal(await crank.tick(), 'not_serving')
  assert.equal(sent.length, 2)
  assert.equal(crank.status().cranks, 2)
  // Freeze 3 v1.2: NothingToRelease (another node came first, or the rate) is a normal answer, not a failure.
  open = true
  const raced = createQueueCrank({
    chain: { height: async () => height, denoms: async () => ['rune'], queue: async () => [item()], lane: async () => ({ ...lane, queueLast: 0 }) },
    monitor: { snapshot: () => snapshot as HopsSnapshot, nodeGate: () => ({ open: true }) as never },
    actions: { queueRelease: async () => { throw new SubmissionFailedError(5, 'A', 'failed to execute message; message index: 0: NothingToRelease: nothing is payable now') } },
    jitterMs: 0,
  })
  assert.equal(await raced.tick(), 'idle')
})

// Errata E-58 (1), finding 65 of Rujira's review: a `queue_release` walks the order from its head, at most 4 · limit entries (120 at limit 30), up to the
// first item not eligible yet; a held item is skipped and uses up the window. The crank reads the same way, a page at a time.
const CHALLENGE = { by: address(3), node: true, at: 950 }
const heldItem = (seq: number): QueueItem => item({ id: seq, seq, watch: { stmtId: 1, piDigest: 'cc'.repeat(32), proven: false, challenge: CHALLENGE } })
const payableItem = (seq: number, overrides: Partial<QueueItem> = {}): QueueItem => item({ id: seq, seq, ...overrides })
const heldRun = (count: number, from = 1): QueueItem[] => Array.from({ length: count }, (_, index) => heldItem(from + index))
const MODE = { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: true, emergencyExitOpen: false, depositsOpen: true }

const walkCrank = (state: { height: number; items: QueueItem[]; bunkerKHeight?: number; alarm?: boolean; queueLast?: number }) => {
  const pages: Array<[number | undefined, number]> = []
  const sent: Array<[string, number]> = []
  const log: string[] = []
  const metrics = createRelayMetrics()
  const crank = createQueueCrank({
    chain: {
      height: async () => state.height, denoms: async () => ['rune'],
      queue: async (_denom, startAfter, limit) => {
        pages.push([startAfter, limit])
        return state.items.filter(entry => startAfter === undefined || entry.seq > startAfter).slice(0, limit)
      },
      lane: async () => ({ denom: 'rune', watch: 0n, alarmActive: state.alarm === true, queueLast: state.queueLast ?? 0, queueLevel: 0n, queuedOutflow: 0n }),
    },
    monitor: {
      snapshot: () => ({ mode: { ...MODE, bunkerK: state.bunkerKHeight !== undefined, ...(state.bunkerKHeight !== undefined ? { bunkerKHeight: state.bunkerKHeight } : {}) },
        config: { alarmQueueCap: 120 } as HopsSnapshot['config'] }) as HopsSnapshot,
      nodeGate: () => ({ open: true }) as never,
    },
    actions: { queueRelease: async (denom, limit) => { sent.push([denom, limit]); return { txHash: 'Q', height: state.height, code: 0 } } },
    jitterMs: 0, minBlocks: 60, metrics, log: line => log.push(line),
  })
  return { crank, pages, sent, log, metrics }
}

test('finding 65: a payable item behind held entries is cranked as far as the proxy walks (a held run of up to 119), not only inside the first 30', async () => {
  for (const held of [1, 29, 30, 31, 60, 90, 119]) {
    const { crank, sent } = walkCrank({ height: 1_000, items: [...heldRun(held), payableItem(held + 1)] })
    assert.equal(await crank.tick(), 'released', `behind ${held} held entries`)
    assert.deepEqual(sent, [['rune', 30]], `behind ${held} held entries`)
    assert.deepEqual(crank.status().stalled, [])
  }
})

test('finding 65: behind 120 held entries nothing is sent (the proxy would answer NothingToRelease): it counts as nothing_to_release and shows until the holds end', async () => {
  const state = { height: 1_000, items: [...heldRun(120), payableItem(121)] }
  const { crank, sent, log, metrics } = walkCrank(state)
  assert.equal(await crank.tick(), 'stalled')
  assert.equal(await crank.tick(), 'stalled')
  assert.deepEqual(sent, [], 'no transaction the proxy refuses')
  const counters = metrics.flush().counters
  assert.equal(counters['hops.crank.queue.nothing_to_release'], 2, 'one a tick')
  assert.equal(counters['hops.crank.queue.stalled'], 2)
  assert.deepEqual(crank.status().stalled, ['rune'])
  assert.equal(crank.status().lastOutcome, 'stalled')
  assert.equal(log.filter(line => line.includes('queue_audit_release')).length, 1, 'one line, not one a tick')
  assert.ok(log[0].includes('rune') && !/thor1/.test(log[0]), 'names the denomination and no address')
  // One entry of the run leaves (proven, paid or audit-released): the walk reaches the payable item again.
  state.items = [...heldRun(119, 2), payableItem(121)]
  assert.equal(await crank.tick(), 'released')
  assert.deepEqual(crank.status().stalled, [])
  assert.equal(metrics.flush().counters['hops.crank.queue.stalled'], undefined)
})

test('finding 65, recheck: a node that stops serving reads no queue, so it lists no stall (GET /node and the gauge), and a line stays hourly across a flapping gate', async () => {
  const state = { height: 1_000, items: [...heldRun(120), payableItem(121)] }
  const gate = { open: true, reason: 'node_standby' as string | undefined }
  let snapshot: HopsSnapshot | undefined = { mode: MODE, config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot
  const log: string[] = []
  const metrics = createRelayMetrics()
  let listed = ['rune']
  const crank = createQueueCrank({
    chain: {
      height: async () => state.height, denoms: async () => listed,
      queue: async (_denom, startAfter, limit) => state.items.filter(entry => startAfter === undefined || entry.seq > startAfter).slice(0, limit),
      lane: async () => ({ denom: 'rune', watch: 0n, alarmActive: false, queueLast: 0, queueLevel: 0n, queuedOutflow: 0n }),
    },
    monitor: { snapshot: () => snapshot, nodeGate: () => (gate.open ? { open: true } : { open: false, reason: gate.reason }) as never },
    actions: { queueRelease: async () => { throw new Error('nothing is sent here') } },
    jitterMs: 0, minBlocks: 60, metrics, log: line => log.push(line),
  })
  const gauge = () => metrics.flush().gauges['hops.crank.queue.stalled_denoms']
  assert.equal(await crank.tick(), 'stalled')
  assert.deepEqual(crank.status().stalled, ['rune'])
  assert.equal(gauge(), 1)

  // Standby, a closed node: not read, so not listed, also when the queue has moved on meanwhile.
  gate.open = false
  state.items = []
  assert.equal(await crank.tick(), 'not_serving')
  assert.deepEqual(crank.status().stalled, [], 'a closed node vouches for no queue')
  assert.equal(gauge(), 0)
  assert.equal(crank.status().lastOutcome, 'not_serving')

  // The gate opens on the same run: it is read again and listed again; the line is not written a second time within the hour.
  gate.open = true
  state.items = [...heldRun(120), payableItem(121)]
  assert.equal(await crank.tick(), 'stalled')
  assert.deepEqual(crank.status().stalled, ['rune'])
  assert.equal(log.filter(line => line.includes('queue_audit_release')).length, 1, 'one line an hour, however the gate flaps')

  // No snapshot (the gate's own reading is gone): the same.
  snapshot = undefined
  assert.equal(await crank.tick(), 'not_serving')
  assert.deepEqual(crank.status().stalled, [])
  snapshot = { mode: MODE, config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot
  assert.equal(await crank.tick(), 'stalled')

  // An emergency exit under Bunker-P closes the gate before the Bunker-P branch: still cleared.
  snapshot = { mode: { ...MODE, bunkerP: true, emergencyExitOpen: true }, config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot
  gate.open = false
  gate.reason = 'emergency_exit_open'
  assert.equal(await crank.tick(), 'not_serving')
  assert.deepEqual(crank.status().stalled, [])
  assert.equal(gauge(), 0)

  // FU-REVIEW6: a denomination that is no longer listed (its queue paid out, gone from queued_denoms) leaves the list, though it is not read.
  snapshot = { mode: MODE, config: { alarmQueueCap: 120 } } as unknown as HopsSnapshot
  gate.open = true
  assert.equal(await crank.tick(), 'stalled')
  assert.deepEqual(crank.status().stalled, ['rune'])
  listed = []
  assert.equal(await crank.tick(), 'idle')
  assert.deepEqual(crank.status().stalled, [])
  assert.equal(gauge(), 0)
})

test('finding 65: a run of held entries that hides nothing payable is no stall', async () => {
  // Exactly the window, nothing behind it.
  const alone = walkCrank({ height: 1_000, items: heldRun(120) })
  assert.equal(await alone.crank.tick(), 'idle')
  assert.deepEqual(alone.sent, [])
  assert.deepEqual(alone.crank.status().stalled, [])
  assert.deepEqual(alone.metrics.flush().counters, {})
  // Behind the window only what is not eligible yet (the walk would stop there anyway).
  const waiting = walkCrank({ height: 1_000, items: [...heldRun(120), payableItem(121, { eligible: 2_000 })] })
  assert.equal(await waiting.crank.tick(), 'idle')
  assert.deepEqual(waiting.crank.status().stalled, [])
  assert.deepEqual(waiting.metrics.flush().counters, {})
  // More held entries behind the window, then the end of the queue.
  const longer = walkCrank({ height: 1_000, items: heldRun(150) })
  assert.equal(await longer.crank.tick(), 'idle')
  assert.deepEqual(longer.crank.status().stalled, [])
  // A payable item further behind the window is a stall too.
  const further = walkCrank({ height: 1_000, items: [...heldRun(200), payableItem(201)] })
  assert.equal(await further.crank.tick(), 'stalled')
  // So is a run so long that the node stops reading (two windows): what lies behind it may not be read.
  const endless = walkCrank({ height: 1_000, items: heldRun(400) })
  assert.equal(await endless.crank.tick(), 'stalled')
  assert.ok(endless.pages.length <= 8, `at most two windows read a tick, read ${endless.pages.length} pages`)
})

test('finding 65: the crank reads no more than it needs, and stops where the proxy stops', async () => {
  const short = walkCrank({ height: 1_000, items: [payableItem(1)] })
  assert.equal(await short.crank.tick(), 'released')
  assert.deepEqual(short.pages, [[undefined, 30]], 'a short queue is one page')
  const long = walkCrank({ height: 1_000, items: Array.from({ length: 200 }, (_, index) => payableItem(index + 1)) })
  assert.equal(await long.crank.tick(), 'released')
  assert.deepEqual(long.pages, [[undefined, 30]], 'an item waiting for this epoch on the first page is enough')
  const behind = walkCrank({ height: 1_000, items: [...heldRun(40), payableItem(41)] })
  assert.equal(await behind.crank.tick(), 'released')
  assert.deepEqual(behind.pages, [[undefined, 30], [30, 30]], 'pages follow the order by seq')
  // The first item not eligible ends the proxy's walk: an eligible one behind it (after a lowering of the queue delay) is not reached.
  const stopped = walkCrank({ height: 1_000, items: [payableItem(1, { eligible: 1_500 }), payableItem(2)] })
  assert.equal(await stopped.crank.tick(), 'idle')
  assert.deepEqual(stopped.sent, [])
  // Items that had this epoch's instalment do not make it due; one further on that waits for it does, also on a later page.
  const epoch = Math.floor(1_000 / 600)
  const paid = (seq: number) => payableItem(seq, { paid: 100n, lastEpoch: epoch, paidInEpoch: 100n })
  const capped = walkCrank({ height: 1_000, queueLast: 990, items: [...Array.from({ length: 40 }, (_, index) => paid(index + 1)), payableItem(41)] })
  assert.equal(await capped.crank.tick(), 'released')
  const allPaid = walkCrank({ height: 1_000, queueLast: 990, items: Array.from({ length: 40 }, (_, index) => paid(index + 1)) })
  assert.equal(await allPaid.crank.tick(), 'idle')
  assert.deepEqual(allPaid.sent, [])
})

test('finding 65, E-35: the hold at the entry into Bunker-K: an item queued at or before the entry is skipped until the later of its eligibility and the entry plus ALARM_QUEUE_CAP', async () => {
  // The predicate, as the proxy's bunker_k_hold (entry at 1,000, cap 120).
  const pre = item({ created: 1_000, eligible: 1_050 })
  assert.equal(releasable(pre, 1_100, false, 120, 1_000), false, 'held')
  assert.equal(releasable(pre, 1_169, false, 120, 1_000), false, 'held up to eligible + cap')
  assert.equal(releasable(pre, 1_170, false, 120, 1_000), true)
  assert.equal(releasable(item({ created: 900, eligible: 950 }), 1_119, false, 120, 1_000), false, 'held up to entry + cap when the entry is later')
  assert.equal(releasable(item({ created: 900, eligible: 950 }), 1_120, false, 120, 1_000), true)
  assert.equal(releasable(item({ created: 1_001, eligible: 1_050 }), 1_050, false, 120, 1_000), true, 'queued after the entry: not held')
  assert.equal(releasable(pre, 1_100, false, 120), true, 'no Bunker-K')
  // Only held items: no crank the proxy would refuse every tick.
  const oldOnes = Array.from({ length: 5 }, (_, index) => payableItem(index + 1, { created: 900, eligible: 950 }))
  const held = walkCrank({ height: 1_050, bunkerKHeight: 1_000, items: oldOnes })
  assert.equal(await held.crank.tick(), 'idle')
  assert.deepEqual(held.sent, [])
  // An item queued after the entry behind them is paid.
  const after = walkCrank({ height: 1_050, bunkerKHeight: 1_000, items: [...oldOnes, payableItem(6, { created: 1_010, eligible: 1_040 })] })
  assert.equal(await after.crank.tick(), 'released')
  // The finding's own case: 120 or more of them ahead of it.
  const many = walkCrank({ height: 1_050, bunkerKHeight: 1_000, items: [...Array.from({ length: 121 }, (_, index) => payableItem(index + 1, { created: 900, eligible: 950 })),
    payableItem(122, { created: 1_010, eligible: 1_040 })] })
  assert.equal(await many.crank.tick(), 'stalled')
  assert.deepEqual(many.sent, [])
})

test('the Strict proxy\'s identifiers become the answers today\'s cranks and voter treat as normal outcomes', () => {
  const answer = (log: string) => (todaysAnswer(new SubmissionFailedError(5, 'A', log)) as Error).message
  assert.equal(answer('failed to execute message; message index: 0: NothingToAdmit: no pending entry has reached its release height'), NOTHING_TO_ADMIT_TEXT)
  assert.equal(answer('failed to execute message; message index: 0: AdmissionPaused: admission waits'), ADMISSION_PAUSED_TEXT)
  assert.equal(answer('failed to execute message; message index: 0: ChurnNotDue: the churn runs once per interval'), CHURN_NOT_DUE_TEXT)
  assert.equal(answer('failed to execute message; message index: 0: AlreadyVotedOnPendingDeposit: this node already voted on this entry'), REJECT_VOTE_ANSWERS.alreadyVoted)
  assert.equal(answer('failed to execute message; message index: 0: PendingDepositNotFound: no pending entry with this id'), REJECT_VOTE_ANSWERS.gone)
  assert.equal(answer('failed to execute message; message index: 0: TooManyRejectVotes: the entry holds the maximum'), REJECT_VOTE_ANSWERS.votesFull)
  assert.equal((todaysAnswer(new SignRefusedError('already_voted')) as Error).message, REJECT_VOTE_ANSWERS.alreadyVoted)
  const other = new SubmissionFailedError(5, 'A', 'failed to execute message; message index: 0: InvalidProof: no')
  assert.equal(todaysAnswer(other), other)
})
