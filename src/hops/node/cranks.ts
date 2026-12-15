import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { ADMISSION_PAUSED_TEXT, AdmissionCrank, createAdmissionCrank, NOTHING_TO_ADMIT_TEXT } from '../../v2/node/admission'
import { ChurnCrank, createChurnCrank } from '../../v2/node/churn'
import { AdmissionConfig, CHURN_NOT_DUE_TEXT, PendingDeposit } from '../../v2/node/contract'
import { createPendingEvidence, createRejectVoter, REJECT_VOTE_ANSWERS, RejectVoter } from '../../v2/node/rejectVotes'
import { DepositSourceCheck } from '../../v2/screening/depositSources'
import { ScreeningDecision } from '../../v2/screening/log'
import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { Screener } from '../../v2/screening/screener'
import { SignRefusedError } from '../signer/requests'
import { createClassCutNotice, HopsChain } from './chain'
import { EPOCH_BLOCKS, LaneInfo, QueueItem, releasable } from './chainTypes'
import { HopsMonitor, isRescueBuild } from './monitor'
import { NodeActions } from './nodeActions'
import { contractErrorOf } from './relay'
import { Submission, SubmissionFailedError } from './submitter'

/**
 * The node's cranks and its reject votes (anyone may send the cranks; the node package does, as today's node does):
 *
 * - **queue release** (`queue_release`, the lanes' crank, spec §6.4): queued payouts are paid only when someone calls it. The
 *   node calls it for a denomination whose queue holds an item the call would pay now, unless the queue was cranked in the
 *   last `minBlocks` (by anyone: the lane's `queue_last`) and every such item already got its instalment in this epoch.
 *   Errata E-24 (freeze 3 v2.3): each instalment is a sub-message; one the recipient's chain refuses parks its item (the
 *   proxy's `reply`) and the crank goes on with the next, so a parked item is never what makes a crank due, and a crank
 *   whose items all park still lands (only a shortfall of the proxy's own balance fails it).
 *   Errata E-58 (1), finding 65 of Rujira's review: one call walks at most 4 · limit entries from the head and a held item uses up the
 *   window, so the node reads the same window, a page at a time. From 120 held entries in a row no crank by anyone pays what lies
 *   behind them (`NothingToRelease`): the node sends none, counts it and shows the denomination in `GET /node` (`jobs.queue_crank.stalled`).
 *   Errata E-84, E-92: the denominations `denoms {}` lists by name are read at every check; the coins of the default class `*` (every one
 *   with a queued payout, which anyone can add to by queueing a payout in a coin of their own) are read in turn, at most
 *   CLASS_DENOMS_PER_CHECK a check from where the last check ended (the first from a random place, so that nodes read different ones), so
 *   no number of other coins keeps one from being read: each is read at least every ceil(coins / CLASS_DENOMS_PER_CHECK) checks.
 * - **admission** (`admit_deposits`, D10) and **churn** (`node { churn {} }`, D16): today's cranks (v2/node/admission.ts,
 *   churn.ts) over the Strict proxy's queries, which keep today's shapes (`admission_config`, `churn_status`).
 * - **reject votes** (D10, D10b): today's voter (v2/node/rejectVotes.ts) screens the admission window's entries again and
 *   votes `reject_pending_deposit` on a flag, here signed with the node's `NodeAuth` (row 6) through the signer process.
 *
 * Today's modules recognise their contract's answers by text; the Strict proxy names its errors by identifier (freeze 3),
 * which `todaysAnswer` translates. Every crank sends from the node's linked relayer account and only while the node is
 * active (the churn also on standby), with a random wait so that nodes rarely crank in the same block.
 */

/** The Strict proxy's identifiers of the answers today's cranks and voter treat as normal outcomes. */
const TODAYS_ANSWERS: Readonly<Record<string, string>> = {
  NothingToAdmit: NOTHING_TO_ADMIT_TEXT,
  AdmissionPaused: ADMISSION_PAUSED_TEXT,
  ChurnNotDue: CHURN_NOT_DUE_TEXT,
  AlreadyVotedOnPendingDeposit: REJECT_VOTE_ANSWERS.alreadyVoted,
  AlreadyVoted: REJECT_VOTE_ANSWERS.alreadyVoted,
  PendingDepositNotFound: REJECT_VOTE_ANSWERS.gone,
  TooManyRejectVotes: REJECT_VOTE_ANSWERS.votesFull,
  NotActiveNode: REJECT_VOTE_ANSWERS.senderRefused,
  Unauthorized: REJECT_VOTE_ANSWERS.senderRefused,
}

export const todaysAnswer = (error: unknown): unknown => {
  if (error instanceof SubmissionFailedError) {
    const name = contractErrorOf(error.log)
    if (name && TODAYS_ANSWERS[name]) return new Error(TODAYS_ANSWERS[name])
  }
  // The signer allows one vote per node and entry: a second is the contract's "already voted".
  if (error instanceof SignRefusedError && error.code === 'already_voted') return new Error(REJECT_VOTE_ANSWERS.alreadyVoted)
  return error
}

const sent = async (send: () => Promise<Submission>): Promise<{ transactionHash: string }> => {
  try {
    return { transactionHash: (await send()).txHash }
  } catch (error) {
    throw todaysAnswer(error)
  }
}

export type QueueCrankOutcome = 'released' | 'idle' | 'recent' | 'stalled' | 'not_serving' | 'bunker' | 'busy' | 'failed'

export type QueueCrank = {
  tick(): Promise<QueueCrankOutcome>
  start(): void
  stop(): void
  status(): { cranks: number; lastOutcome?: QueueCrankOutcome; lastCrank?: { denom: string; height: number; txHash: string }; stalled: string[] }
}

/** Errata E-58 (1): one `queue_release` reads at most this many entries per item it may pay. */
const WALK_ENTRIES_PER_LIMIT = 4

/** Errata E-84, E-92: the coins of the default class one queue crank check reads at most (in turn: createQueueCrank); the named ones are read at every check. */
export const CLASS_DENOMS_PER_CHECK = 128

export const createQueueCrank = (params: {
  chain: Pick<HopsChain, 'height' | 'denoms' | 'queueDenomKinds' | 'queue' | 'lane'>
  monitor: Pick<HopsMonitor, 'snapshot' | 'nodeGate'>
  actions: Pick<NodeActions, 'queueRelease'>
  /** No crank while the queue was cranked this recently, unless an item still waits for this epoch's instalment. */
  minBlocks?: number
  /** Items per call (the proxy's maximum is 30). */
  limit?: number
  intervalMs?: number
  /** Longest random wait before a crank (then the queue is read again). */
  jitterMs?: number
  /** Coins of the default class read at one check at most (CLASS_DENOMS_PER_CHECK). */
  classPerCheck?: number
  sleep?: (milliseconds: number) => Promise<void>
  random?: () => number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): QueueCrank => {
  const metrics = params.metrics ?? noRelayMetrics
  const minBlocks = params.minBlocks ?? 60
  const limit = params.limit ?? 30
  const jitterMs = params.jitterMs ?? 6_000
  const classPerCheck = params.classPerCheck ?? CLASS_DENOMS_PER_CHECK
  if (!Number.isSafeInteger(classPerCheck) || classPerCheck < 1) throw new Error('Invalid queue crank class bound')
  const random = params.random ?? Math.random
  const sleep = params.sleep ?? ((milliseconds: number) => new Promise<void>(resolve => { setTimeout(resolve, milliseconds).unref?.() }))
  let running: Promise<QueueCrankOutcome> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let cranks = 0
  let lastOutcome: QueueCrankOutcome | undefined
  let lastCrank: { denom: string; height: number; txHash: string } | undefined
  let lastFailureLog = -Infinity
  let lastReadFailureLog = -Infinity
  /** Denominations whose head holds a whole call's window of held entries with something payable behind them (from two windows, unread), and when each last wrote its line. */
  const stalled = new Set<string>()
  const stallLogged = new Map<string, number>()
  metrics.gauge('hops.crank.queue.stalled_denoms', () => stalled.size)
  /**
   * The coins of the default class are read in turn: `classCursor` is the last one a check read (the next check starts after it, and wraps at
   * the end of the list); none yet: the first check that cannot read them all starts at a random one.
   */
  let classCursor: string | undefined
  let classCount = 0
  let classDeferred = 0
  let deferLogged = -Infinity
  metrics.gauge('hops.crank.queue.class_denoms', () => classCount)
  metrics.gauge('hops.crank.queue.class_deferred', () => classDeferred)
  const classCut = createClassCutNotice(metrics, params.log)

  /** This check's coins of the default class (`classed` sorted): all of them, or the next classPerCheck after the cursor, wrapping. */
  const inTurn = (classed: readonly string[]): string[] => {
    classCount = classed.length
    classDeferred = Math.max(0, classed.length - classPerCheck)
    if (classed.length <= classPerCheck) return [...classed]
    if (Date.now() - deferLogged >= 3_600_000) {
      deferLogged = Date.now()
      params.log?.(`HOPS node: ${classed.length} coins of the default class have a queued payout, more than the ${classPerCheck} the queue crank reads at one check: it reads them in turn, each at least every ${Math.ceil(classed.length / classPerCheck)} checks`)
    }
    const after = classCursor === undefined ? -1 : classed.findIndex(denom => denom > classCursor!)
    const start = classCursor === undefined ? Math.floor(random() * classed.length) % classed.length : after < 0 ? 0 : after
    return Array.from({ length: classPerCheck }, (_unused, index) => classed[(start + index) % classed.length])
  }

  /**
   * Whether a crank of `denom` would pay something now and is due, read as the proxy walks (`lanes::execute_release`, E-58 (1)): from the head, at most
   * 4 · limit entries, up to the first item not eligible yet; a held item is skipped and uses up the window. `stalled`: the whole window is held, so every
   * call answers `NothingToRelease`, while something payable lies behind it (one more window is read; a longer run of held entries, 240 or more, counts as that, unread, so there may be nothing behind it).
   * Pages follow only as far as they can change the answer: an item waiting for this epoch's instalment ends the reading, so a queue that pays costs one page.
   */
  const read = async (denom: string, height: number): Promise<{ due: boolean; stalled: boolean }> => {
    const snapshot = params.monitor.snapshot()
    const alarmQueueCap = snapshot?.config.alarmQueueCap ?? 43_200
    const bunkerKHeight = snapshot?.mode.bunkerKHeight
    const window = WALK_ENTRIES_PER_LIMIT * limit
    const epoch = Math.floor(height / EPOCH_BLOCKS)
    const [lane, first] = await Promise.all([params.chain.lane(denom), params.chain.queue(denom, undefined, limit)])
    let page = first
    let walked = 0
    let behind = 0
    let payable = false
    const settled = () => ({ due: payable && height - lane.queueLast >= minBlocks, stalled: false })
    for (;;) {
      for (const item of page) {
        // A parked item left the proxy's order (E-24): `queue` does not list it, and it would be no part of the walk.
        if (item.parked) continue
        if (height < item.eligible) return settled()
        const pays = releasable(item, height, lane.alarmActive, alarmQueueCap, bunkerKHeight)
        if (walked < window) {
          walked += 1
          payable = payable || pays
          if (pays && (item.lastEpoch !== epoch || item.paidInEpoch === 0n)) return { due: true, stalled: false }
          continue
        }
        if (payable) return settled()
        if (pays) return { due: false, stalled: true }
        behind += 1
      }
      if (page.length < limit || (payable && walked === window)) return settled()
      if (behind >= window) return { due: false, stalled: true }
      page = await params.chain.queue(denom, page[page.length - 1].seq, limit)
    }
  }

  /** E-64's alert: the crank that would answer `NothingToRelease` is counted as one, once a tick. */
  const noteStall = (denom: string, stall: boolean) => {
    if (!stall) {
      stalled.delete(denom)
      stallLogged.delete(denom)
      return
    }
    stalled.add(denom)
    metrics.count('hops.crank.queue.nothing_to_release')
    metrics.count('hops.crank.queue.stalled')
    if (Date.now() - (stallLogged.get(denom) ?? -Infinity) >= 3_600_000) {
      stallLogged.set(denom, Date.now())
      params.log?.(`HOPS node: the queue head of ${denom} holds a run of held entries that queue_release cannot walk past: no crank pays what may lie behind them until the holds end; the owners' way out is queue_audit_release (the operator guide, section 10)`)
    }
  }

  const run = async (): Promise<QueueCrankOutcome> => {
    const snapshot = params.monitor.snapshot()
    // A node that is not serving reads no queue, so it says nothing about one: the list empties until the next reading. `stallLogged` stays (also in
    // Bunker-P): a gate that flaps writes the line once an hour, not once a flap.
    if (!snapshot || params.monitor.nodeGate().open === false) {
      stalled.clear()
      return 'not_serving'
    }
    // Bunker-P: queue items are payable only through queue_audit_release; the crank pays nothing. The same under the rescue build (errata
    // E-10: it refuses queue_release; queue_audit_release and queue_redirect_home are the owners' ways out there).
    if (snapshot.mode.bunkerP || isRescueBuild(snapshot)) {
      stalled.clear()
      return 'bunker'
    }
    let outcome: QueueCrankOutcome = 'idle'
    let readFailed = false
    const kinds = params.chain.queueDenomKinds ? await params.chain.queueDenomKinds() : { named: await params.chain.denoms(), classed: [], capped: false }
    classCut(kinds)
    // A denomination no longer listed has no queue left to stall.
    const listed = new Set([...kinds.named, ...kinds.classed])
    for (const denom of [...stalled]) if (!listed.has(denom)) noteStall(denom, false)
    const turn = inTurn(kinds.classed)
    const inTurnNow = new Set(turn)
    /**
     * One denomination's reading; undefined where its lane or queue cannot be read, which never keeps the others from theirs (it is read again at
     * its next turn). A chain that does not answer at all ends the check where its height is read, as before.
     */
    const readOrPass = async (denom: string, height: number): Promise<{ due: boolean; stalled: boolean } | undefined> => {
      try {
        return await read(denom, height)
      } catch (_error) {
        metrics.count('hops.crank.queue.read_failed')
        readFailed = true
        if (Date.now() - lastReadFailureLog >= 3_600_000) {
          lastReadFailureLog = Date.now()
          params.log?.(`HOPS node: the queue of ${denom} could not be read; the queue crank goes on with the other coins and reads it again at its next turn`)
        }
        return undefined
      }
    }
    for (const denom of [...kinds.named, ...turn]) {
      // Moved before the reading: a coin whose reading fails is passed, and the next check goes on after it.
      if (inTurnNow.has(denom)) classCursor = denom
      let height = await params.chain.height()
      let reading = await readOrPass(denom, height)
      if (!reading) continue
      noteStall(denom, reading.stalled)
      if (!reading.due) continue
      const wait = Math.floor(random() * jitterMs)
      if (wait > 0) {
        await sleep(wait)
        height = await params.chain.height()
        reading = await readOrPass(denom, height)
        if (!reading) continue
        noteStall(denom, reading.stalled)
        if (!reading.due) {
          outcome = outcome === 'released' ? outcome : 'recent'
          continue
        }
      }
      try {
        const result = await params.actions.queueRelease(denom, limit)
        cranks++
        lastCrank = { denom, height: result.height ?? height, txHash: result.txHash }
        metrics.count('hops.crank.queue.released')
        outcome = 'released'
      } catch (error) {
        // Freeze 3 v1.2: `NothingToRelease` when nothing is payable now (another node's crank came first, or the rate): normal.
        if (error instanceof SubmissionFailedError && contractErrorOf(error.log) === 'NothingToRelease') {
          metrics.count('hops.crank.queue.nothing_to_release')
          outcome = outcome === 'released' ? outcome : 'idle'
          continue
        }
        metrics.count('hops.crank.queue.failed')
        if (Date.now() - lastFailureLog >= 3_600_000) {
          lastFailureLog = Date.now()
          params.log?.('HOPS node: queue_release failed; retried at the next check')
        }
        outcome = 'failed'
      }
    }
    if (readFailed && outcome !== 'released') return 'failed'
    return outcome === 'idle' && stalled.size > 0 ? 'stalled' : outcome
  }

  const tick = (): Promise<QueueCrankOutcome> => {
    if (running) return Promise.resolve('busy')
    running = run().catch(() => 'failed' as const).then(outcome => {
      lastOutcome = outcome
      return outcome
    }).finally(() => { running = undefined })
    return running
  }

  return {
    tick,
    start() {
      if (timer) return
      timer = setInterval(() => { tick().catch(() => undefined) }, params.intervalMs ?? 30_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
    status: () => ({ cranks, ...(lastOutcome ? { lastOutcome } : {}), ...(lastCrank ? { lastCrank } : {}), stalled: [...stalled] }),
  }
}

/**
 * Errata E-52: the Strict proxy keeps two queues (deposits and third-party returns) with their own windows; `admit_deposits` without
 * a kind serves both. Today's crank decides by one `next_release_height`, so it is given the earlier of the two queues' heads.
 */
export const mergedAdmission = (config: AdmissionConfig | undefined): AdmissionConfig | undefined => {
  if (!config) return undefined
  const heads = [config.next_release_height, config.next_return_release_height].filter((value): value is number => typeof value === 'number')
  return { ...config, next_release_height: heads.length ? Math.min(...heads) : null }
}

/** Today's admission crank (D10) over the Strict proxy: `admission_config` (both queues, E-52), and `admit_deposits` from the node's account. */
export const createStrictAdmissionCrank = (params: {
  chain: Pick<HopsChain, 'height' | 'admissionConfig'>
  monitor: Pick<HopsMonitor, 'nodeGate'> & Partial<Pick<HopsMonitor, 'snapshot'>>
  actions: Pick<NodeActions, 'admitDeposits'>
  address: string
  intervalMs?: number
  /** Longest random wait before a crank (then the state is read again); today's default. */
  jitterMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): AdmissionCrank => createAdmissionCrank({
  readAdmission: async () => mergedAdmission(await params.chain.admissionConfig()),
  height: () => params.chain.height(),
  // Errata E-10: the rescue build admits nothing (a pending entry leaves by a cancel, a reject or the rescue's refund).
  senders: () => (params.monitor.nodeGate().open && !isRescueBuild(params.monitor.snapshot?.()) ? [{
    address: params.address,
    send: (message: Record<string, unknown>) => sent(() => params.actions.admitDeposits(
      ((message.admit_deposits as { limit?: number } | undefined)?.limit) ?? 20)),
  }] : []),
  ...(params.intervalMs ? { intervalMs: params.intervalMs } : {}), ...(params.jitterMs !== undefined ? { sendJitterMs: params.jitterMs } : {}),
  metrics: params.metrics, log: params.log, debug: () => undefined,
})

/** Today's churn crank (D16): `churn_status`, and `node { churn {} }` from a registered node, active or on standby. */
export const createStrictChurnCrank = (params: {
  chain: Pick<HopsChain, 'churnStatus'>
  monitor: Pick<HopsMonitor, 'snapshot'>
  actions: Pick<NodeActions, 'churn'>
  address: string
  intervalMs?: number
  jitterMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): ChurnCrank => createChurnCrank({
  readChurn: () => params.chain.churnStatus(),
  senders: () => {
    const snapshot = params.monitor.snapshot()
    const node = snapshot?.node
    // Errata E-10: the rescue build refuses a churn.
    if (!node || !(node.active || node.standby) || isRescueBuild(snapshot)) return []
    return [{
      address: params.address,
      send: async () => {
        const result = await sent(() => params.actions.churn())
        return result
      },
    }]
  },
  ...(params.intervalMs ? { intervalMs: params.intervalMs } : {}), ...(params.jitterMs !== undefined ? { sendJitterMs: params.jitterMs } : {}),
  metrics: params.metrics, log: params.log, debug: () => undefined,
})

/** Today's reject voter (D10, D10b) over the Strict proxy's admission window, voting with the node's NodeAuth. */
export const createStrictRejectVoter = (params: {
  operator: string
  chain: Pick<HopsChain, 'pendingDeposits'>
  monitor: Pick<HopsMonitor, 'snapshot' | 'nodeGate'>
  actions: Pick<NodeActions, 'rejectVote'>
  address: string
  screener: Screener
  /** The own-funds accounting (shieldSenders.ts, the Strict dialect): what a third-party return took from its funding. */
  accounting?: Pick<ShieldAccounting, 'account'>
  /** D14: the deposit source check, run again for a pending deposit. */
  depositSources?: DepositSourceCheck
  record: (decision: ScreeningDecision) => void
  intervalMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): RejectVoter => createRejectVoter({
  operator: params.operator,
  pendingDeposits: (startAfter, limit) => params.chain.pendingDeposits(startAfter, limit),
  evidenceOf: createPendingEvidence({ screener: params.screener, ...(params.accounting ? { accounting: params.accounting } : {}),
    ...(params.depositSources ? { depositSources: params.depositSources } : {}) }),
  senders: () => (params.monitor.nodeGate().open ? [{
    address: params.address,
    send: (message: Record<string, unknown>) => {
      const vote = message.reject_pending_deposit as { id: number; reason: string }
      return sent(() => params.actions.rejectVote(vote.id, vote.reason))
    },
  }] : []),
  voting: true,
  record: params.record,
  active: () => params.monitor.snapshot()?.node?.active === true,
  canScreen: () => params.screener.canServe(),
  ...(params.intervalMs ? { intervalMs: params.intervalMs } : {}), metrics: params.metrics, log: params.log,
})

export type { PendingDeposit }
