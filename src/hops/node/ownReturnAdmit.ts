import { noRelayMetrics, V2RelayMetrics } from '../../v2/metrics'
import { parseNodeAttestation } from '../protocol/attestation'
import { AttestationDeps, HttpAnswer, issueOwnReturnAdmit } from './attest'
import { PendingEntry } from './chainTypes'
import { isRescueBuild } from './monitor'
import { NodeActions } from './nodeActions'
import { SubmissionFailedError } from './submitter'

/**
 * Errata E-90 (release C, owner decision X1): the node's own-return admitter. A return of an account's own money that reached the proxy
 * without this node's own-funds leaf (sent unattested, or with a screened leaf) waits in the admission queue as third-party money. The
 * admitter asks the account's replay whether each queued return entry's coin left the account as its own value (attest.ts
 * `issueOwnReturnAdmit`, the same checks as `POST /attest/own-return-admit`), and for an own one sends `admit_own_return { id, attestation }`
 * from the node's account: the note goes in at once, as the own-funds return it should have been.
 *
 * Two ways in, so that an own return never waits behind other entries (REVIEW-node M1):
 *
 * - **A leaf this node granted on request** (`POST /attest/own-return-admit`, the account's client asking for its own entry): `offer` takes
 *   it and the node sends it at once (`kick`), with no second reading. The client never sends the message itself (it would tie its wallet
 *   to the Spending account), so a node lists `own_return_admit` only where this admitter runs.
 * - **The queue, read in the background.** Each tick reads at most MAX_ADMIT_SCAN entries: first the ones queued since the last tick (the
 *   tail, from the highest id read so far; the whole queue from its start on the first ticks), then, with what is left, the older ones from
 *   where the last tick stopped (a sweep that wraps at the end of the queue). So a return queued while the node runs is read at the next
 *   tick however many entries are older, a node that starts reads a queue of N entries in N / MAX_ADMIT_SCAN ticks, and every entry is read
 *   again once per sweep. The return entries it read and has not admitted stay in view (at most MAX_TRACKED_RETURNS), and at most
 *   `maxPerTick` of them are asked a tick (an account's replay is the costly part): of those due, half the newest and the rest the oldest,
 *   so neither a burst of older entries nor a stream of newer ones keeps a return from being asked. One found not own is asked again after
 *   NOT_OWN_RECHECK_BLOCKS, one the reading does not reach (or a transient answer) after RECHECK_BLOCKS; an entry no sweep finds any more
 *   (admitted, refunded) leaves the view, and so does one already due (the admission crank takes it).
 *
 * Feature check: only where the proxy takes the message (chain.ts `admitsOwnReturns`: release C); a proxy that refuses it as an unknown
 * variant turns the admitter off for UNSUPPORTED_OFF_MS. Another node's admit of the same entry first makes this node's send fail in its
 * simulation (`PendingDepositNotFound`), which costs no gas.
 */

export const OWN_RETURN_ADMIT_INTERVAL_MS = 60_000
export const MAX_ADMIT_READINGS_PER_TICK = 4
/** Queue entries one tick reads at most (the tail first, then the sweep). */
export const MAX_ADMIT_SCAN = 300
/** Return entries kept in view between ticks; beyond it a later sweep picks the rest up once others leave. */
export const MAX_TRACKED_RETURNS = 10_000
/** Leaves granted on request and not sent yet (each is sent at once; the bound only caps a burst). */
export const MAX_GRANTED = 1_000
export const NOT_OWN_RECHECK_BLOCKS = 3_600
export const RECHECK_BLOCKS = 100
export const UNSUPPORTED_OFF_MS = 10 * 60_000
const PAGE = 30

/** Counts only (GET /node `jobs` is public): nothing of an entry, an account or an error text. */
export type OwnReturnAdmitterStatus = { admitted: number; refused: number; off: boolean }

export type OwnReturnAdmitter = {
  tick(): Promise<void>
  start(): void
  stop(): void
  status(): OwnReturnAdmitterStatus
  /**
   * A leaf this node granted on request over pending entry `id` (`POST /attest/own-return-admit`): the node sends `admit_own_return` with
   * it at once. False when the admitter is off or holds MAX_GRANTED unsent leaves already.
   */
  offer(id: number, attestation: unknown): boolean
}

/** The chain's answer to a message the contract cannot parse (its raw log, or the error's text where there is none). */
const unknownVariant = (error: unknown): boolean =>
  /unknown variant/i.test(error instanceof SubmissionFailedError ? error.log : error instanceof Error ? error.message : String(error))

export const createOwnReturnAdmitter = (params: {
  attest: AttestationDeps
  actions: Pick<NodeActions, 'admitOwnReturn'>
  intervalMs?: number
  maxPerTick?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  clock?: () => number
  /** The leaf over one entry (tests); `issueOwnReturnAdmit` otherwise. */
  ask?: (id: number) => Promise<HttpAnswer>
}): OwnReturnAdmitter => {
  const metrics = params.metrics ?? noRelayMetrics
  const clock = params.clock ?? Date.now
  const maxPerTick = params.maxPerTick ?? MAX_ADMIT_READINGS_PER_TICK
  const ask = params.ask ?? ((id: number) => issueOwnReturnAdmit(params.attest, id))
  /** Return entries read and not admitted: the entry as last read, and the height from which it is asked (again). */
  const tracked = new Map<number, { entry: PendingEntry; next: number }>()
  /** Tracked ids read since the sweep last wrapped (an id no whole sweep reads has left the queue). */
  let seen = new Set<number>()
  /** The sweep's place: the last id it read (undefined: the start of the queue). */
  let cursor: number | undefined
  /** The highest id read so far: the tail starts after it. */
  let highWater: number | undefined
  /** Leaves granted on request, by entry id, with their expiry. */
  const granted = new Map<number, { attestation: unknown; expiry: number }>()
  let offUntil = 0
  let busy = false
  let kicked = false
  let timer: NodeJS.Timeout | undefined
  let admitted = 0
  let refused = 0

  const open = (): number | undefined => {
    const deps = params.attest
    if (!deps.ownFunds?.returns || clock() < offUntil) return undefined
    if (deps.monitor.nodeGate().open === false) return undefined
    const snapshot = deps.monitor.snapshot()
    if (!snapshot || isRescueBuild(snapshot) || !snapshot.config.ownFundsFastPath || snapshot.mode.bunkerP) return undefined
    return snapshot.height
  }

  const observe = (entry: PendingEntry, height: number) => {
    if (entry.kind !== 'return') return
    // An entry already due is admitted by the admission crank anyway; a deposit is never admitted as own money.
    if (entry.release !== undefined && entry.release <= height) {
      tracked.delete(entry.id)
      return
    }
    const known = tracked.get(entry.id)
    if (known) known.entry = entry
    else if (tracked.size < MAX_TRACKED_RETURNS) tracked.set(entry.id, { entry, next: 0 })
    else return
    seen.add(entry.id)
  }

  /**
   * Up to `budget` entries after `after` (each fetched entry counts), stopping at the first id above `stop`; `end`: it reached the end of
   * the queue or `stop`.
   */
  const read = async (after: number | undefined, budget: number, height: number, stop?: number) => {
    const chain = params.attest.chain
    let count = 0
    let last = after
    while (count < budget) {
      const limit = Math.min(PAGE, budget - count)
      const page = await chain.pendingEntries(last, limit)
      count += page.length
      for (const entry of page) {
        if (stop !== undefined && entry.id > stop) return { count, last, end: true }
        if (highWater === undefined || entry.id > highWater) highWater = entry.id
        observe(entry, height)
        last = entry.id
      }
      if (page.length < limit) return { count, last, end: true }
    }
    return { count, last, end: false }
  }

  /** The sweep reached the end: tracked entries it did not read again have left the queue; it starts over at the next tick. */
  const wrap = () => {
    for (const id of [...tracked.keys()]) if (!seen.has(id)) tracked.delete(id)
    seen = new Set()
    cursor = undefined
  }

  const scan = async (height: number) => {
    // The tail first: what was queued since the last tick (from the start of the queue on the first tick).
    const before = highWater
    const tail = await read(before, MAX_ADMIT_SCAN, height)
    const left = MAX_ADMIT_SCAN - tail.count
    if (!tail.end || left <= 0) return
    // The tail read the whole queue from its start: that was a whole sweep.
    if (before === undefined) return wrap()
    // The older entries, from where the last sweep stopped, up to the ones the tail read; at the end the sweep starts over.
    const sweep = await read(cursor, left, height, before)
    if (sweep.end) wrap()
    else cursor = sweep.last
  }

  /**
   * The entries to ask this tick: of those due to be asked, half the newest (a return queued now is asked at once, however many older ones
   * wait) and the rest the oldest (none waits for ever behind newer ones).
   */
  const pick = (height: number) => {
    const due = [...tracked.values()].filter(item => item.next <= height && !granted.has(item.entry.id)).sort((a, b) => a.entry.id - b.entry.id)
    const picks: typeof due = []
    for (let index = due.length - 1; index >= 0 && picks.length < Math.ceil(maxPerTick / 2); index--) picks.push(due[index])
    for (let index = 0; index < due.length && picks.length < maxPerTick; index++) if (!picks.includes(due[index])) picks.push(due[index])
    return picks
  }

  /** Stops the admitter for UNSUPPORTED_OFF_MS when the proxy refuses the message as unknown; true then. */
  const send = async (id: number, attestation: unknown, height: number): Promise<boolean> => {
    try {
      await params.actions.admitOwnReturn(id, attestation)
      admitted++
      tracked.delete(id)
      metrics.count('hops.own_return_admit.admitted')
    } catch (error) {
      if (unknownVariant(error)) {
        offUntil = clock() + UNSUPPORTED_OFF_MS
        granted.clear()
        metrics.count('hops.own_return_admit.unsupported')
        params.log?.('HOPS node: the proxy takes no admit_own_return (a build without errata E-90); the own-return admitter is off for 10 minutes')
        return true
      }
      metrics.count('hops.own_return_admit.send_failed')
      const known = tracked.get(id)
      if (known) known.next = height + RECHECK_BLOCKS
    }
    return false
  }

  /** The leaves granted on request, sent in the order they came; an expired one is dropped (the client asks again). */
  const sendGranted = async (height: number): Promise<boolean> => {
    for (const [id, grant] of [...granted]) {
      granted.delete(id)
      if (grant.expiry < height) {
        metrics.count('hops.own_return_admit.granted_expired')
        continue
      }
      if (await send(id, grant.attestation, height)) return true
    }
    return false
  }

  const tick = async (): Promise<void> => {
    if (busy) return
    busy = true
    try {
      const height = open()
      if (height === undefined) return
      const chain = params.attest.chain
      if (!chain.admitsOwnReturns || !await chain.admitsOwnReturns()) return
      if (await sendGranted(height)) return
      await scan(height)
      for (const item of pick(height)) {
        const answer = await ask(item.entry.id)
        if (answer.status !== 200) {
          if (answer.status === 404) tracked.delete(item.entry.id)
          else if (answer.status === 403) {
            refused++
            item.next = height + NOT_OWN_RECHECK_BLOCKS
          } else {
            item.next = height + RECHECK_BLOCKS
          }
          continue
        }
        if (await send(item.entry.id, answer.body.attestation, height)) return
      }
      if (kicked) {
        kicked = false
        await sendGranted(height)
      }
    } catch (error) {
      metrics.count('hops.own_return_admit.failed')
    } finally {
      busy = false
    }
  }

  /** Sends the granted leaves now, or at the end of the tick that runs. */
  const kick = async (): Promise<void> => {
    if (busy) {
      kicked = true
      return
    }
    busy = true
    try {
      const height = open()
      if (height !== undefined) await sendGranted(height)
    } catch (error) {
      metrics.count('hops.own_return_admit.failed')
    } finally {
      busy = false
    }
  }

  return {
    tick,
    start() {
      if (timer) return
      timer = setInterval(() => { void tick() }, params.intervalMs ?? OWN_RETURN_ADMIT_INTERVAL_MS)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
    status: () => ({ admitted, refused, off: clock() < offUntil }),
    offer(id, attestation) {
      const parsed = parseNodeAttestation(attestation)
      if (!parsed || !Number.isSafeInteger(id) || id < 0 || clock() < offUntil) return false
      if (!granted.has(id) && granted.size >= MAX_GRANTED) return false
      granted.set(id, { attestation, expiry: parsed.expiryHeight })
      metrics.count('hops.own_return_admit.offered')
      void kick()
      return true
    },
  }
}
