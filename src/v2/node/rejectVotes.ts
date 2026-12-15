import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { DepositSourceCheck } from '../screening/depositSources'
import { V2DepositSourceRefusedError, V2ScreeningRefusedError, V2ScreeningUnavailableError } from '../screening/errors'
import { ScreeningDecision } from '../screening/log'
import { ShieldAccounting } from '../screening/relayScreening'
import { FlagEvidence, Screener } from '../screening/screener'
import { sameKeyTwins } from '../screening/twins'
import { MAX_PENDING_QUERY_LIMIT, MAX_REJECT_REASON_BYTES, PendingDeposit, rejectPendingDepositMsg } from './contract'

/**
 * Automatic reject votes on the deposit admission window (D10, node duty 10;
 * D10b lets a node's linked relayer accounts cast its votes).
 *
 * While new money waits in the contract's queue the node screens it again:
 * - a deposit's source (the depositor) exactly as a deposit attestation
 *   screens its depositor: the address and the same key's addresses on the
 *   other chains this node screens (twins.ts), Ozone online and the verified
 *   snapshot, never a degraded clean pass;
 * - a shield's sub-wallet, and its funding sources the way `GET /shieldable`
 *   accounts for them (holdBack.ts): the shield is flagged only when the replay
 *   under the current verdicts shows the shield itself took value held back for
 *   a flagged source. A flagged credit the shield did not take (dust someone
 *   sent to a victim) is no reason: griefing-safe like the relay screening.
 *
 * Pass 14 (D14): a pending deposit is also run through the deposit source check
 * again (node pass J, debit-aware): a deposit whose money came in part from a
 * flagged source gets the vote, with the depositor as the cited address.
 *
 * Only a flag is a reason: "cannot screen" and "no verdict now" never lead to
 * a vote. Strict screening and a full screening record apply through the
 * screener; the vote itself is recorded in the screening record before it is
 * sent (a vote that cannot be recorded is not sent) and its outcome after.
 * One vote per entry: an entry that already carries this node's vote (under
 * its operator, whichever account sent it) is skipped, as is one this process
 * voted on; a vote the contract calls final or an entry that is gone ends it.
 * Bounded per check (pages and screenings), one check at a time.
 */

export type RejectEvidence = FlagEvidence & {
  /** Which address carries the flag, for the reason. */
  role: 'source' | 'source_twin' | 'subwallet' | 'funding_source' | 'funding_source_twin' | 'deposit_sources'
}

const ROLE_TEXT: Record<RejectEvidence['role'], string> = {
  source: 'source',
  source_twin: 'source key twin',
  subwallet: 'shielding sub-wallet',
  funding_source: 'funding source',
  funding_source_twin: 'funding source key twin',
  deposit_sources: 'depositor (flagged funding of the deposit)',
}

/**
 * The reason a vote cites: the flagged address and its role, what the flag
 * rests on and Ozone's reference (its list sources, or the snapshot version
 * with the reason codes; an incident is one of them). At most 256 bytes of
 * printable ASCII: the reference is shortened first, then the address.
 * Everything in it is public (the chain shows the source and its funding).
 */
export const rejectReason = (evidence: RejectEvidence): string => {
  const clean = (value: string) => value.replace(/[^\x21-\x7e]/g, '?')
  const reference = clean(evidence.reference ?? 'none')
  let address = clean(`${evidence.chain}:${evidence.address}`)
  const build = (ref: string) => `Ozone flag: ${ROLE_TEXT[evidence.role]} ${address}; basis ${evidence.basis}; evidence ${ref}`
  let reason = build(reference)
  if (Buffer.byteLength(reason) > MAX_REJECT_REASON_BYTES) {
    const room = MAX_REJECT_REASON_BYTES - Buffer.byteLength(build(''))
    reason = build(room > 16 ? `${reference.slice(0, room - 3)}...` : '')
  }
  if (Buffer.byteLength(reason) > MAX_REJECT_REASON_BYTES) {
    address = `${address.slice(0, 40)}...`
    reason = build(reference).slice(0, MAX_REJECT_REASON_BYTES)
  }
  return reason
}

/**
 * The evidence for a vote on `entry`, or undefined when nothing it involves is
 * flagged now. Throws V2ScreeningUnavailableError (no verdict now) or
 * V2ScreeningRefusedError `unscreenable` (cannot be screened): neither is a
 * reason to vote.
 */
export const createPendingEvidence = (params: {
  screener: Pick<Screener, 'flags' | 'screens'>
  accounting?: Pick<ShieldAccounting, 'account'>
  /** D14: the deposit source check (pass J) run again for a pending deposit; absent on a node without it. */
  depositSources?: DepositSourceCheck
}) => async (entry: PendingDeposit): Promise<RejectEvidence | undefined> => {
  const flags = params.screener.flags
  if (!flags) throw new V2ScreeningUnavailableError()
  const outcome = (result: Awaited<ReturnType<NonNullable<Screener['flags']>>>, own: string, role: RejectEvidence['role'],
    twinRole: RejectEvidence['role']): RejectEvidence | undefined => {
    // The address itself first, then a twin: the most direct evidence.
    const flag = result.flags.find(item => item.address === own) ?? result.flags[0]
    if (flag) return { ...flag, role: flag.address === own ? role : twinRole }
    if (result.unavailable) throw new V2ScreeningUnavailableError()
    if (result.unscreenable) throw new V2ScreeningRefusedError('unscreenable')
    return undefined
  }
  if (entry.kind === 'deposit') {
    const twins = sameKeyTwins(entry.source).filter(twin => params.screener.screens?.(twin.chain) ?? true)
    const result = await flags([
      { address: entry.source, chain: 'THOR', purpose: 'pending_deposit_source' },
      ...twins.map(twin => ({ ...twin, purpose: 'pending_deposit_source_twin', optional: true })),
    ])
    const direct = outcome(result, entry.source, 'source', 'source_twin')
    if (direct || !params.depositSources) return direct
    // D14: the deposit's funding sources again (debit-aware); a flagged source is the reason, anything the check cannot decide is none.
    try {
      await params.depositSources(entry.source, { denom: entry.amount.denom, amount: BigInt(entry.amount.amount) })
    } catch (error) {
      if (error instanceof V2DepositSourceRefusedError) {
        return { address: entry.source, chain: 'THOR', purposes: ['pending_deposit_sources'], basis: 'funding_history', reference: `deposit sources: ${error.kind}`, role: 'deposit_sources' }
      }
      throw error
    }
    return undefined
  }
  // A shield: the sub-wallet itself, then what the shield took from its funding.
  const own = outcome(await flags([{ address: entry.source, chain: 'THOR', purpose: 'pending_shield_subwallet' }]),
    entry.source, 'subwallet', 'subwallet')
  if (own) return own
  if (!params.accounting) throw new V2ScreeningRefusedError('unscreenable')
  const accounted = await params.accounting.account(entry.source)
  // The shield's own debit (the same block, coin and amount as the entry).
  const shield = accounted.shields.find(item => item.height === entry.deposit_height && item.denom === entry.amount.denom &&
    item.amount === BigInt(entry.amount.amount))
  if (!shield || shield.flagged === 0n) return undefined
  for (const source of accounted.flaggedSources) {
    const result = await flags([
      { address: source.address, chain: source.chain, purpose: 'pending_shield_funding_source' },
      ...(source.twin ? [{ ...source.twin, purpose: 'pending_shield_funding_source_twin', optional: true }] : []),
    ])
    const flag = result.flags.find(item => item.address === source.address) ?? result.flags[0]
    if (flag) return { ...flag, role: flag.address === source.address ? 'funding_source' : 'funding_source_twin' }
  }
  // The replay found flagged value but no flag can be cited now (a verdict changed meanwhile): no evidence, no vote.
  return undefined
}

/** The contract's answers to a vote that end it (admission.rs, relayers.rs). */
const ALREADY_VOTED = 'this node already voted on this pending deposit'
const GONE = 'there is no pending deposit with this id'
const VOTES_FULL = 'this pending deposit holds the maximum number of recorded votes'
const SENDER_REFUSED = /only an active registered relayer node may submit this action|no node is registered for this operator/
/** The same answers as text, for a sender that speaks to another contract version (the HOPS Strict node translates its proxy's). */
export const REJECT_VOTE_ANSWERS = {
  alreadyVoted: ALREADY_VOTED, gone: GONE, votesFull: VOTES_FULL, senderRefused: 'only an active registered relayer node may submit this action',
} as const

export type VoteSender = { address: string; send(message: Record<string, unknown>): Promise<{ transactionHash: string }> }

export type VoteOutcome = 'checked' | 'busy' | 'not_active' | 'screening_unavailable' | 'unsupported' | 'failed'

export type RejectVoter = {
  tick(): Promise<VoteOutcome>
  start(): void
  stop(): void
  status(): { votesCast: number; lastVote?: { at: number; pendingId: number; transactionHash: string }; flagged: number; tracked: number }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export const createRejectVoter = (params: {
  /** The node's operator: its votes are recorded under it (D10b), whoever sent them. */
  operator: string
  pendingDeposits: (startAfter?: number, limit?: number) => Promise<PendingDeposit[] | undefined>
  evidenceOf: (entry: PendingDeposit) => Promise<RejectEvidence | undefined>
  /** Who sends a vote now (REDACTED_NODE_REJECT_VOTE_SENDER): linked relayer accounts, the operator, or none (`off`). */
  senders: () => VoteSender[]
  /** `off`: flags are screened and recorded, and never voted on. */
  voting: boolean
  /** Appends to the screening record (throws when it cannot: the vote is then not sent). */
  record: (decision: ScreeningDecision) => void
  /** The node is active (an inactive node's vote is refused). */
  active: () => boolean
  /** Screening can serve now (no point screening the queue otherwise). */
  canScreen: () => boolean
  intervalMs?: number
  /** An entry is screened again at most this often while it waits. */
  rescreenMs?: number
  /** Entries screened in one check at most (shields read their funding history). */
  maxScreeningsPerCheck?: number
  maxPagesPerCheck?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  clock?: () => number
}): RejectVoter => {
  const intervalMs = params.intervalMs ?? 60_000
  const rescreenMs = params.rescreenMs ?? 600_000
  const maxScreenings = params.maxScreeningsPerCheck ?? 60
  const maxPages = params.maxPagesPerCheck ?? 10
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 3_600_000 ||
      !Number.isSafeInteger(rescreenMs) || rescreenMs < 1_000 || rescreenMs > 86_400_000 ||
      !Number.isSafeInteger(maxScreenings) || maxScreenings < 1 || maxScreenings > 1_000 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) {
    throw new Error('Invalid reject vote settings')
  }
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (line => console.warn(line))
  const clock = params.clock ?? Date.now
  /** Entries this node voted on (or the contract called final); forgotten once they leave the queue. */
  const voted = new Set<number>()
  /** When each waiting entry was last screened. */
  const screenedAt = new Map<number, number>()
  let cursor: number | undefined
  /** Entries seen during the current pass over the queue: what is not seen by its end has left it. */
  let seenThisPass = new Set<number>()
  let running = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let started = false
  let votesCast = 0
  let flagged = 0
  let lastVote: { at: number; pendingId: number; transactionHash: string } | undefined
  const alerted = new Map<string, number>()
  const alert = (kind: string, line: string) => {
    if (clock() - (alerted.get(kind) ?? -Infinity) < 3_600_000) return
    alerted.set(kind, clock())
    log(line)
  }
  metrics.gauge('node.reject.tracked', () => screenedAt.size)
  metrics.gauge('node.reject.votes_cast_total', () => votesCast)
  const count = (name: string) => metrics.count(`node.reject.${name}`)

  const voteRecord = (entry: PendingDeposit, evidence: RejectEvidence, reason: string,
    outcome: 'decided' | 'cast' | 'refused' | 'failed', transactionHash?: string): ScreeningDecision => ({
    address: evidence.address, chain: evidence.chain, purposes: [`pending_${entry.kind}_reject_vote`], result: 'flagged',
    basis: evidence.basis, ...(evidence.reference === undefined ? {} : { ozoneReference: evidence.reference }),
    ...(evidence.snapshotVersion === undefined ? {} : { snapshotVersion: evidence.snapshotVersion }),
    vote: { pendingId: entry.id, kind: entry.kind, reason, outcome, ...(transactionHash ? { transactionHash } : {}) },
  })
  /** Best effort after the fact: the decision itself was recorded before the vote. */
  const recordAfter = (decision: ScreeningDecision) => {
    try { params.record(decision) } catch (_error) { count('record_after_failed') }
  }

  /**
   * One entry. `next`: go on; `stop_after`: this entry is done for this pass,
   * the rest of the queue waits for the next check; `stop`: stop before it
   * (the next check starts with it).
   */
  type Step = 'next' | 'stop_after' | 'stop'
  const visit = async (entry: PendingDeposit): Promise<Step> => {
    if (entry.votes.some(vote => vote.operator === params.operator)) {
      voted.add(entry.id)
      return 'next'
    }
    if (voted.has(entry.id)) return 'next'
    const last = screenedAt.get(entry.id)
    if (last !== undefined && clock() - last < rescreenMs) return 'next'
    let evidence: RejectEvidence | undefined
    try {
      evidence = await params.evidenceOf(entry)
    } catch (error) {
      if (error instanceof V2ScreeningRefusedError) {
        // Cannot be screened: never a reason on its own; looked at again after the rescreen interval.
        screenedAt.set(entry.id, clock())
        count('unscreenable')
        return 'next'
      }
      // No verdict now (Ozone, strict screening, a full record, or this entry's funding history): never a
      // reason. Not marked screened, so it is screened again in the next pass; the rest of the queue waits
      // for the next check, which goes on after this entry (one entry cannot hold up the others).
      count(error instanceof V2ScreeningUnavailableError ? 'unavailable' : 'screening_error')
      return 'stop_after'
    }
    screenedAt.set(entry.id, clock())
    if (!evidence) {
      count('clean')
      return 'next'
    }
    flagged++
    count(`flagged_${entry.kind}`)
    if (!params.voting) {
      count('flagged_not_voted')
      alert('off', 'Relayer node: a pending entry is flagged; automatic reject votes are off (REDACTED_NODE_REJECT_VOTE_SENDER=off): vote with redacted-node reject-pending')
      return 'next'
    }
    const sender = params.senders()[0]
    if (!sender) {
      count('no_sender')
      alert('no_sender', 'Relayer node: a pending entry is flagged but no account may vote now (no linked relayer account of the active node)')
      return 'next'
    }
    const reason = rejectReason(evidence)
    try {
      // A vote that cannot be recorded is not sent (the evidence duty; a full record included).
      params.record(voteRecord(entry, evidence, reason, 'decided'))
    } catch (_error) {
      // Screened again (and voted) at the next check, first.
      screenedAt.delete(entry.id)
      count('record_full')
      return 'stop'
    }
    try {
      const result = await sender.send(rejectPendingDepositMsg(entry.id, reason))
      voted.add(entry.id)
      votesCast++
      lastVote = { at: clock(), pendingId: entry.id, transactionHash: result.transactionHash }
      count(`cast_${entry.kind}`)
      log(`Relayer node: reject vote cast on pending ${entry.kind} ${entry.id}`)
      recordAfter(voteRecord(entry, evidence, reason, 'cast', result.transactionHash))
    } catch (error) {
      const text = errorText(error)
      if (text.includes(ALREADY_VOTED)) {
        voted.add(entry.id)
        count('already_voted')
        recordAfter(voteRecord(entry, evidence, reason, 'refused'))
      } else if (text.includes(GONE)) {
        voted.add(entry.id)
        count('gone')
        recordAfter(voteRecord(entry, evidence, reason, 'refused'))
      } else if (text.includes(VOTES_FULL)) {
        voted.add(entry.id)
        count('votes_full')
        recordAfter(voteRecord(entry, evidence, reason, 'refused'))
      } else if (SENDER_REFUSED.test(text)) {
        count('sender_refused')
        alert('sender', 'Relayer node: the contract refused a reject vote from this node\'s account (not the operator or a linked relayer of an active node)')
        recordAfter(voteRecord(entry, evidence, reason, 'refused'))
        return 'stop'
      } else {
        // Not voted: screened again (and voted) at a later check.
        screenedAt.delete(entry.id)
        count('vote_failed')
        alert('failed', 'Relayer node: a reject vote failed; it is retried at a later check')
        recordAfter(voteRecord(entry, evidence, reason, 'failed'))
      }
    }
    return 'next'
  }

  const tick: RejectVoter['tick'] = async () => {
    if (running) return 'busy'
    running = true
    try {
      if (!params.active()) return 'not_active'
      if (!params.canScreen()) return 'screening_unavailable'
      let screenings = 0
      for (let page = 0; page < maxPages; page++) {
        let entries: PendingDeposit[] | undefined
        try {
          entries = await params.pendingDeposits(cursor, MAX_PENDING_QUERY_LIMIT)
        } catch (_error) {
          count('read_failed')
          return 'failed'
        }
        if (entries === undefined) return 'unsupported'
        for (const entry of entries) {
          seenThisPass.add(entry.id)
          const due = !voted.has(entry.id) && !entry.votes.some(vote => vote.operator === params.operator) &&
            clock() - (screenedAt.get(entry.id) ?? -Infinity) >= rescreenMs
          if (due && screenings >= maxScreenings) return 'checked'
          if (due) screenings++
          const step = await visit(entry)
          if (step === 'stop') return 'checked'
          cursor = entry.id
          if (step === 'stop_after') return 'checked'
        }
        if (entries.length < MAX_PENDING_QUERY_LIMIT) {
          // The end of the queue: what this pass did not see has left it (admitted or refunded).
          for (const id of [...screenedAt.keys()]) if (!seenThisPass.has(id)) screenedAt.delete(id)
          for (const id of [...voted]) if (!seenThisPass.has(id)) voted.delete(id)
          seenThisPass = new Set()
          cursor = undefined
          return 'checked'
        }
      }
      return 'checked'
    } finally {
      running = false
    }
  }

  const schedule = (delayMs: number) => {
    if (!started) return
    timer = setTimeout(() => { void tick().finally(() => schedule(intervalMs)) }, delayMs)
    timer.unref?.()
  }
  return {
    tick,
    start() {
      if (started) return
      started = true
      schedule(Math.min(20_000, intervalMs))
    },
    stop() {
      started = false
      if (timer) clearTimeout(timer)
      timer = undefined
    },
    status: () => ({ votesCast, ...(lastVote ? { lastVote } : {}), flagged, tracked: screenedAt.size }),
  }
}
