import { AsyncLocalStorage } from 'node:async_hooks'
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

/**
 * Append-only screening record (node duty 4): one JSON line per decision, in
 * one file per UTC day (`screening-YYYY-MM-DD.jsonl`, mode 0600). A line holds
 * the time, the screened address and its chain, why it was screened, the
 * result, what the result rests on, Ozone's reference and the snapshot
 * version and age. A reject vote on a pending entry of the admission window
 * (D10) is a flag's line with `vote: {pending_id, kind, reason, outcome, tx?}`:
 * written before the vote is sent (`decided`; a vote that cannot be recorded
 * is not sent), then with its outcome (`cast`, `refused`, `failed`); the
 * entry id, the reason and the transaction are public on chain anyway. An
 * own-funds attestation (D12) decision is a line for the sub-wallet with
 * `basis: funding_history` and `own_funds: {outcome, kind?, height?,
 * expiry_height?}`: granted (with the expiry it signed, written before the
 * signature leaves: a grant that cannot be recorded is not given) or refused
 * with its kind, and the height the reading of its history reached. A
 * secured-asset exit to a listed address judged as a return of value to its
 * recorded sender (G6) is a line for that address with `purposes:
 * [return_to_sender]` and `return_to_sender: {outcome, kind?, height?}`.
 * It never holds a network address, a request identifier, a commitment,
 * nullifier, proof or amount, so it cannot link two requests beyond what the
 * chain already shows. Files are never rewritten; rotating them is copying
 * whole days away.
 *
 * Bounded (audit): a day file never grows past `maxDayBytes`, and all day files
 * together never past `maxTotalBytes`, so anonymous traffic cannot fill the
 * state directory it shares with the sponsor journal, the failed-relay journal
 * and the Ozone snapshot cache. When a bound is reached the record is full: a
 * decision that cannot be recorded is not used (the evidence duty), so new
 * screenings are refused as unavailable and the node publishes screening
 * `unavailable` (a v2 node also sends no heartbeat; a Strict node's heartbeat
 * does not depend on it), until the next UTC day (the day bound) or until whole
 * days are archived away (the total bound).
 *
 * Errata E-75 (14): the last quarter of each bound is a reserve for what must not
 * stop: exits (screener.ts rule 8) and reject votes. Whatever anyone can ask for
 * without an account stops at three quarters: lines written inside
 * `outsideRecordReserve` (the attest routes of the Strict node) are refused
 * there, the record is not full, and `full()` stays silent, so a flood of those
 * routes ends deposit attestations at most, for the rest of the UTC day or until
 * whole days are archived. A v2 node runs nothing inside it and has one bound.
 *
 * Errata E-80 (corrects (14)'s "one a block, paid"): a signed call is cheap too, and
 * nothing bound how many different ones an account signs at one nonce, each with up
 * to 64 new payees. Its lines stop at seven eighths (`SIGNED_CALL_RECORD_SHARE`). The
 * last eighth can only be spent by what cannot be repeated for free: a proof binds
 * its recipient, a veto, a redirect and a sweep pay a fixed address, and a reject
 * vote needs a pending entry to refuse.
 */
export type ScreeningDecision = {
  address: string
  chain: string
  purposes: string[]
  result: 'clean' | 'flagged' | 'unscreenable'
  /**
   * `ozone_online`: Ozone's online verdict. `ozone_snapshot`: the local
   * verified snapshot, within its age limit. `degraded_snapshot`: the snapshot
   * is older than the limit and the node is not strict. `recent_ozone`: an
   * online verdict from the recent window (degraded). `chain_policy`: the
   * address's chain is not one this node screens. `ozone_unsupported`: Ozone
   * cannot screen the address. `snapshot_fallback`: Ozone's live API (the
   * primary basis) gave no answer and the fresh snapshot, its backup, decided.
   * `funding_history`: an own-funds decision (D12), resting on the node's
   * reading of the sub-wallet's history, not on an Ozone verdict.
   * `exit_stale_snapshot` and `exit_no_snapshot`: an exit (a withdrawal, a call
   * of a sub-wallet) that no age limit blocks: the last verified snapshot,
   * older than its limit, said clean (its version and age are on the line), or
   * no verified snapshot was usable (none loaded, or one dated ahead of the
   * host's clock) and the live API gave no answer, so nothing could be checked
   * (screener.ts rule 8). `operator_list`: the Strict node's operator's own
   * refusal list (`HOPS_RELAY_SCREEN_EXTRA_LIST`), never asked of Ozone.
   */
  basis: 'ozone_online' | 'ozone_snapshot' | 'degraded_snapshot' | 'recent_ozone' | 'chain_policy' | 'ozone_unsupported' |
    'snapshot_fallback' | 'funding_history' | 'exit_stale_snapshot' | 'exit_no_snapshot' | 'operator_list'
  ozoneReference?: string
  snapshotVersion?: string
  snapshotAgeSeconds?: number
  /**
   * A reject vote this node decided on a pending entry of the admission
   * window (D10 duty 10), resting on this decision's flag: recorded before it
   * is sent (`decided`: a vote that cannot be recorded is not sent), then its
   * outcome. The entry id, the reason and the transaction are public on chain.
   */
  vote?: { pendingId: number; kind: 'deposit' | 'shield'; reason: string; outcome: 'decided' | 'cast' | 'refused' | 'failed'; transactionHash?: string }
  /**
   * An own-funds attestation this node decided (D12, node duty 11): granted,
   * with the expiry height it signed (public on chain once the return uses
   * it), or refused with its fixed kind; `height` is where the reading of the
   * sub-wallet's history reached. No coin, amount or commitment.
   */
  ownFunds?: { outcome: 'granted' | 'refused'; kind?: string; height?: number; expiryHeight?: number }
  /**
   * Pass 14 (errata E-52): a screened-return leaf this node issued (`granted`, with the reading's height and the leaf's expiry) or refused
   * (`kind`: `account_refused`, `sources_flagged`, `history_not_indexed`, ...). With a zero return window the record is the only trace of the decision.
   */
  screenedReturn?: { outcome: 'granted' | 'refused'; kind?: string; height?: number; expiryHeight?: number }
  /**
   * G6: a relay of a secured-asset exit to a Layer-1 address a list names, judged as a return of value to its recorded sender
   * (returnToSender.ts): `allowed` (relayed) or `refused` with its fixed kind; `height` is where the reading of the sub-wallet's
   * history reached. The line is for the destination (`purposes: [return_to_sender]`, `basis: funding_history`, the list evidence
   * as `ozone_reference`); no sub-wallet, coin or amount.
   */
  returnToSender?: { outcome: 'allowed' | 'refused'; kind?: string; height?: number }
}

export type ScreeningLogEntry = ScreeningDecision & { at: string }

/** Which bound a full record reached. */
export type ScreeningRecordFull = 'day' | 'total'

/** The record reached a bound: nothing was written. `reserve`: only a part kept from this line is left (log.ts, the shares); the record is not full. */
export class ScreeningRecordFullError extends Error {
  constructor(readonly bound: ScreeningRecordFull, readonly reserve = false) {
    super(`Screening record ${reserve ? 'at its reserve' : 'full'} (${bound} bound)`)
    this.name = 'ScreeningRecordFullError'
  }
}

/** The share of each bound that the attest routes may fill: anyone can ask for an attestation, without an account. */
export const ATTEST_RECORD_SHARE = 3 / 4
/** Errata E-80: the share that signed calls with payees may fill (`account_call`, `agent_execute`): an account is cheap and a call names many payees. */
export const SIGNED_CALL_RECORD_SHARE = 7 / 8
const outsideReserve = new AsyncLocalStorage<number>()
/**
 * Runs `work` with every line it writes on the record, on any path below it (the screener, the funding-source accounting, a grant's own line), kept to `share` of each bound.
 * By context and not by a parameter because the accounting and the source check are shared with the reject voter, which may use the reserve.
 */
export const outsideRecordReserve = <T>(work: () => T, share = ATTEST_RECORD_SHARE): T => outsideReserve.run(share, work)

export type ScreeningLog = {
  /** Durable (fsync) before it returns; throws when the record cannot be written (ScreeningRecordFullError when full). */
  append(decisions: ScreeningDecision[]): void
  /** Entries at or after `sinceMs`, oldest first (reads today's and earlier day files; tests and tools). */
  readSince(sinceMs: number): ScreeningLogEntry[]
  /**
   * Streams the entries at or after `sinceMs` to `visit`, oldest first, in
   * bounded memory; never throws. `complete` is false when a file in the
   * window could not be read in full (larger than the day bound, not a
   * regular file, unreadable), so entries may be missing.
   */
  scan?(sinceMs: number, visit: (entry: ScreeningLogEntry) => void, options?: { basis?: ScreeningDecision['basis'] }): { complete: boolean }
  /** Which hard bound the record has reached, if any (re-checked cheaply: a new UTC day, archived days); a line refused at the reserve is no such thing. */
  full?(): ScreeningRecordFull | undefined
}

const FILE = /^screening-(\d{4}-\d{2}-\d{2})\.jsonl$/
const dayOf = (time: number) => new Date(time).toISOString().slice(0, 10)
export const DEFAULT_RECORD_MAX_DAY_BYTES = 256 * 1024 * 1024
export const DEFAULT_RECORD_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
/** A longer line is corrupt: skipped, never parsed. */
const MAX_LINE_BYTES = 64 * 1024
const CHUNK_BYTES = 1024 * 1024
/** How often a full record looks again whether days were archived away. */
const RESCAN_MS = 60_000

/** An own-funds decision's fields as written (`own_funds`), when the line has one. */
const ownFundsOf = (value: unknown): Pick<ScreeningDecision, 'ownFunds'> => {
  if (!value || typeof value !== 'object') return {}
  const item = value as Record<string, unknown>
  if (item.outcome !== 'granted' && item.outcome !== 'refused') return {}
  return { ownFunds: {
    outcome: item.outcome,
    ...(typeof item.kind === 'string' ? { kind: item.kind } : {}),
    ...(Number.isSafeInteger(item.height) ? { height: item.height as number } : {}),
    ...(Number.isSafeInteger(item.expiry_height) ? { expiryHeight: item.expiry_height as number } : {}),
  } }
}

/** A screened-return decision's fields as written (`screened_return`), when the line has one (the own-funds form). */
const screenedReturnOf = (value: unknown): Pick<ScreeningDecision, 'screenedReturn'> => {
  const parsed = ownFundsOf(value)
  return parsed.ownFunds ? { screenedReturn: parsed.ownFunds } : {}
}

/** A return-to-sender decision's fields as written (`return_to_sender`), when the line has one. */
const returnToSenderOf = (value: unknown): Pick<ScreeningDecision, 'returnToSender'> => {
  if (!value || typeof value !== 'object') return {}
  const item = value as Record<string, unknown>
  if (item.outcome !== 'allowed' && item.outcome !== 'refused') return {}
  return { returnToSender: {
    outcome: item.outcome,
    ...(typeof item.kind === 'string' ? { kind: item.kind } : {}),
    ...(Number.isSafeInteger(item.height) ? { height: item.height as number } : {}),
  } }
}

const parseEntry = (line: string, sinceMs: number): ScreeningLogEntry | undefined => {
  try {
    const value = JSON.parse(line) as Record<string, unknown>
    const time = typeof value.at === 'string' ? Date.parse(value.at) : NaN
    if (value.v !== 1 || !Number.isFinite(time) || time < sinceMs || typeof value.address !== 'string' ||
        typeof value.chain !== 'string' || !['clean', 'flagged', 'unscreenable'].includes(value.result as string) ||
        typeof value.basis !== 'string') return undefined
    return {
      at: value.at as string, address: value.address, chain: value.chain,
      purposes: Array.isArray(value.purposes) ? value.purposes.filter(item => typeof item === 'string') : [],
      result: value.result as ScreeningDecision['result'], basis: value.basis as ScreeningDecision['basis'],
      ...(typeof value.ozone_reference === 'string' ? { ozoneReference: value.ozone_reference } : {}),
      ...(typeof value.snapshot_version === 'string' ? { snapshotVersion: value.snapshot_version } : {}),
      ...(Number.isSafeInteger(value.snapshot_age_s) ? { snapshotAgeSeconds: value.snapshot_age_s as number } : {}),
      ...ownFundsOf(value.own_funds),
      ...screenedReturnOf(value.screened_return),
      ...returnToSenderOf(value.return_to_sender),
    }
  } catch (_error) {
    // A torn last line (power loss mid-write) is skipped, never repaired in place.
    return undefined
  }
}

export const createScreeningLog = (config: {
  dir: string
  clock?: () => number
  /** REDACTED_SCREENING_RECORD_MAX_DAY_BYTES: one UTC day's file at most. */
  maxDayBytes?: number
  /** REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES: every day file together at most. */
  maxTotalBytes?: number
}): ScreeningLog => {
  if (!config.dir) throw new Error('A screening state directory is required')
  const clock = config.clock ?? Date.now
  const maxDayBytes = config.maxDayBytes ?? DEFAULT_RECORD_MAX_DAY_BYTES
  const maxTotalBytes = config.maxTotalBytes ?? DEFAULT_RECORD_MAX_TOTAL_BYTES
  if (!Number.isSafeInteger(maxDayBytes) || maxDayBytes < 1_024 || !Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < maxDayBytes) {
    throw new Error('Invalid screening record bounds')
  }
  if (!existsSync(config.dir)) mkdirSync(config.dir, { recursive: true, mode: 0o700 })

  /** Day files by name, oldest first (regular files only; anything else is not the record). */
  const dayFiles = (): Array<{ name: string; day: string; size?: number }> => readdirSync(config.dir)
    .map(name => ({ name, match: FILE.exec(name) }))
    .filter((item): item is { name: string; match: RegExpExecArray } => item.match !== null)
    .map(({ name, match }) => {
      let size: number | undefined
      try {
        const stat = lstatSync(join(config.dir, name))
        size = stat.isFile() ? stat.size : undefined
      } catch (_error) {
        size = undefined
      }
      return { name, day: match[1], size }
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
  const measure = () => dayFiles().reduce((sum, file) => sum + (file.size ?? 0), 0)
  let total = measure()
  let measuredAt = clock()
  let refused: { bound: ScreeningRecordFull; day: string } | undefined

  const full = (): ScreeningRecordFull | undefined => {
    if (!refused) return undefined
    if (refused.bound === 'day' && refused.day !== dayOf(clock())) refused = undefined
    else if (refused.bound === 'total' && clock() - measuredAt >= RESCAN_MS) {
      total = measure()
      measuredAt = clock()
      if (total < maxTotalBytes) refused = undefined
    }
    return refused?.bound
  }

  const scan = (sinceMs: number, visit: (entry: ScreeningLogEntry) => void, options: { basis?: ScreeningDecision['basis'] } = {}) => {
    let complete = true
    const needle = options.basis === undefined ? undefined : `"basis":"${options.basis}"`
    const firstDay = dayOf(sinceMs)
    let files: ReturnType<typeof dayFiles>
    try { files = dayFiles().filter(file => file.day >= firstDay) } catch (_error) { return { complete: false } }
    for (const file of files) {
      // Only a regular file within the day bound is read; anything else leaves the reading incomplete.
      if (file.size === undefined || file.size > maxDayBytes) {
        complete = false
        continue
      }
      let descriptor: number | undefined
      try {
        descriptor = openSync(join(config.dir, file.name), 'r')
        if (!fstatSync(descriptor).isFile()) throw new Error('not a file')
        const chunk = Buffer.alloc(CHUNK_BYTES)
        // Characters split across two chunks decode whole.
        const decoder = new StringDecoder('utf8')
        let carry = ''
        let skipping = false
        let read = 0
        for (;;) {
          const bytes = readSync(descriptor, chunk, 0, CHUNK_BYTES, null)
          if (bytes === 0) break
          read += bytes
          // The file grew past the bound while it was read: the rest is not read.
          if (read > maxDayBytes) {
            complete = false
            break
          }
          const lines = (carry + decoder.write(chunk.subarray(0, bytes))).split('\n')
          carry = lines.pop() ?? ''
          for (const line of lines) {
            if (skipping) { skipping = false; continue }
            if (!line || line.length > MAX_LINE_BYTES || (needle !== undefined && !line.includes(needle))) continue
            const entry = parseEntry(line, sinceMs)
            if (entry) visit(entry)
          }
          // A line longer than the bound is corrupt: dropped up to its end.
          if (carry.length > MAX_LINE_BYTES) {
            carry = ''
            skipping = true
          }
        }
        carry += decoder.end()
        if (!skipping && carry && carry.length <= MAX_LINE_BYTES && (needle === undefined || carry.includes(needle))) {
          const entry = parseEntry(carry, sinceMs)
          if (entry) visit(entry)
        }
      } catch (_error) {
        complete = false
      } finally {
        if (descriptor !== undefined) closeSync(descriptor)
      }
    }
    return { complete }
  }

  return {
    append(decisions) {
      if (decisions.length === 0) return
      const now = clock()
      const day = dayOf(now)
      const at = new Date(now).toISOString()
      const lines = decisions.map(decision => JSON.stringify({
        v: 1, at, address: decision.address, chain: decision.chain, purposes: decision.purposes,
        result: decision.result, basis: decision.basis,
        ...(decision.ozoneReference === undefined ? {} : { ozone_reference: decision.ozoneReference }),
        ...(decision.snapshotVersion === undefined ? {} : { snapshot_version: decision.snapshotVersion }),
        ...(decision.snapshotAgeSeconds === undefined ? {} : { snapshot_age_s: decision.snapshotAgeSeconds }),
        ...(decision.vote === undefined ? {} : { vote: {
          pending_id: decision.vote.pendingId, kind: decision.vote.kind, reason: decision.vote.reason, outcome: decision.vote.outcome,
          ...(decision.vote.transactionHash === undefined ? {} : { tx: decision.vote.transactionHash }),
        } }),
        ...(decision.ownFunds === undefined ? {} : { own_funds: {
          outcome: decision.ownFunds.outcome,
          ...(decision.ownFunds.kind === undefined ? {} : { kind: decision.ownFunds.kind }),
          ...(decision.ownFunds.height === undefined ? {} : { height: decision.ownFunds.height }),
          ...(decision.ownFunds.expiryHeight === undefined ? {} : { expiry_height: decision.ownFunds.expiryHeight }),
        } }),
        ...(decision.screenedReturn === undefined ? {} : { screened_return: {
          outcome: decision.screenedReturn.outcome,
          ...(decision.screenedReturn.kind === undefined ? {} : { kind: decision.screenedReturn.kind }),
          ...(decision.screenedReturn.height === undefined ? {} : { height: decision.screenedReturn.height }),
          ...(decision.screenedReturn.expiryHeight === undefined ? {} : { expiry_height: decision.screenedReturn.expiryHeight }),
        } }),
        ...(decision.returnToSender === undefined ? {} : { return_to_sender: {
          outcome: decision.returnToSender.outcome,
          ...(decision.returnToSender.kind === undefined ? {} : { kind: decision.returnToSender.kind }),
          ...(decision.returnToSender.height === undefined ? {} : { height: decision.returnToSender.height }),
        } }),
      })).join('\n') + '\n'
      const bytes = Buffer.byteLength(lines)
      // A new day or archived days may have made room: measure again then.
      if (refused?.bound === 'total' || clock() - measuredAt >= RESCAN_MS) {
        total = measure()
        measuredAt = clock()
      }
      // Only the hard bound makes the record full: `refused`, and with it `full()` and the screener's mode, is never set by a line kept out of the reserve.
      const share = outsideReserve.getStore()
      if (total + bytes > (share !== undefined ? Math.floor(maxTotalBytes * share) : maxTotalBytes)) {
        if (share !== undefined) throw new ScreeningRecordFullError('total', true)
        refused = { bound: 'total', day }
        throw new ScreeningRecordFullError('total')
      }
      const descriptor = openSync(join(config.dir, `screening-${day}.jsonl`), 'a', 0o600)
      try {
        const stat = fstatSync(descriptor)
        if (!stat.isFile()) throw new Error('The screening record is not a regular file')
        if (stat.size + bytes > (share !== undefined ? Math.floor(maxDayBytes * share) : maxDayBytes)) {
          if (share !== undefined) throw new ScreeningRecordFullError('day', true)
          refused = { bound: 'day', day }
          throw new ScreeningRecordFullError('day')
        }
        writeSync(descriptor, lines)
        fsyncSync(descriptor)
        total += bytes
        refused = undefined
      } finally {
        closeSync(descriptor)
      }
    },
    readSince(sinceMs) {
      const entries: ScreeningLogEntry[] = []
      scan(sinceMs, entry => { entries.push(entry) })
      return entries
    },
    scan,
    full,
  }
}
