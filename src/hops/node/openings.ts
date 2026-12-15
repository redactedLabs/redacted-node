import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { isHex32, isRecord } from '../primitives/bytes'
import { ParsedExecuteMsg } from '../protocol/messages'

/**
 * Errata E-66 (12): the bulk feed of published owner openings (`GET /feed/openings`). An exit, a lineage audit, an audit release
 * and a Bunker-K destination proof (a redirect home or a veto home) publish the account's owner opening (`a`, `nk`, the header
 * values, `hsalt`); from then on a holder of the account's view key can exit its notes to the owner's own home or rescue, so the
 * vault refuses to export a view key. A device learns of another device's opening only from the chain: the node indexes `opening.nk`
 * of every accepted message that carries one (the proxy binds it to `opening.a`, G-5) and serves the list as a bulk feed, the same
 * pages for every client; each vault looks for its own `nk` locally (N2: no request names an account). No contract change.
 *
 * The feed is served only when the index is complete from the proxy's instantiation height (`HOPS_OPENINGS_FROM_HEIGHT`) through the
 * pinned height: the scanner reads every block from there (a backfill, then its own tail). Until then, and on a node without the
 * index, the answer is 404 `FEED_INCOMPLETE`, which clients read as "not served" (they take the union of a C5 pair's feeds).
 *
 * Persistent (`<HOPS_STATE_DIR>/openings.jsonl`): a box keeps a window of blocks, so the history read once may be gone after a restart.
 * The file is an append log of JSON lines: a header (`{"openings":1,"proxy","from_height"}`), records (`{"r":[nk,height,kind,id]}`)
 * and the block ranges read (`{"c":[from,to]}`). Each flush appends the new records first and then the new ranges, and syncs, so a
 * range on disk never claims a block whose records are not on disk before it; a torn last line (a crash in the write) is ignored, and
 * a line that does not read ends the file there (what follows is read from the chain again). A file of another proxy or start height
 * is moved aside (`<file>.retired-<when>`) and the index starts over. The log is compacted (written whole to a temporary file, synced,
 * renamed) when it carries too many range lines. At a restart the scanner reads only the heights the file does not cover (`gaps`);
 * a height below the RPC's own history is never counted as read (scanner.ts), so an index that cannot be completed stays 404.
 */
export type OpeningKind = 'exit_reveal' | 'lineage_audit' | 'queue_audit_release' | 'queue_redirect_home' | 'veto_home'
export type OpeningRecord = { nk: string; height: number; kind: OpeningKind }

/** At most this many records per page. */
export const OPENINGS_MAX_LIMIT = 500

const nkOf = (opening: unknown): string | undefined =>
  isRecord(opening) && typeof opening.nk === 'string' && isHex32(opening.nk) ? opening.nk.toLowerCase() : undefined

/** The owner opening an accepted proxy message publishes, if any: its `nk` and kind. */
export const openingOf = (message: ParsedExecuteMsg): { nk: string; kind: OpeningKind } | undefined => {
  const body = message.body
  let nk: string | undefined
  let kind: OpeningKind
  switch (message.variant) {
    case 'exit_reveal':
    case 'lineage_audit':
    case 'queue_audit_release':
      nk = nkOf(body.opening)
      kind = message.variant
      break
    case 'queue_redirect_home':
      // only with a Bunker-K destination proof (errata E-29, E-34); a plain redirect opens `lsalt` or `hsalt` only
      nk = isRecord(body.proof) ? nkOf(body.proof.opening) : undefined
      kind = 'queue_redirect_home'
      break
    case 'veto': {
      const home = isRecord(body.action) ? body.action.home : undefined
      nk = isRecord(home) && isRecord(home.proof) ? nkOf(home.proof.opening) : undefined
      kind = 'veto_home'
      break
    }
    default:
      return undefined
  }
  return nk ? { nk, kind } : undefined
}

export type OpeningsIndex = {
  /** An accepted transaction's message at `height` published this opening (`id` keeps a rescan from counting it twice). */
  add(record: OpeningRecord, id: string): void
  /** The scanner read every block of `[from, to]`. */
  scanned(from: number, to: number): void
  /** Whether every block from the start height through `height` was read. */
  completeAt(height: number): boolean
  /** The heights of `[fromHeight, to]` not read yet (inclusive ranges, oldest first): what a scanner reads back at its start. */
  gaps(to: number): Array<[number, number]>
  /** One page of the records at heights up to `height`, in chain order; `from` is the previous page's `next`. */
  page(from: number | undefined, limit: number, height: number): { records: OpeningRecord[]; next: string | null }
  /** Writes what changed since the last flush to the file (records, then ranges, synced); nothing without a file. Never throws. */
  flush(): void
  status(): OpeningsStatus
}

export type OpeningsStatus = {
  fromHeight: number
  records: number
  coveredTo?: number
  /** Where the index lives: in memory only, or in its file (`kept`: read back at start; `new`; `retired`: another index was moved aside). */
  store: 'memory' | 'kept' | 'new' | 'retired'
  /** The last write to the file failed (the index serves from memory meanwhile and writes it whole at the next flush). */
  writeFailed?: true
}

const KINDS: readonly OpeningKind[] = ['exit_reveal', 'lineage_audit', 'queue_audit_release', 'queue_redirect_home', 'veto_home']
const ID = /^[0-9A-Za-z]{1,128}:\d{1,4}$/
/** A larger file is not this index (and is not read): about two million records. */
const MAX_FILE_BYTES = 256 * 1_048_576
/** Range lines appended since the last compaction before the log is written whole again (about three days of ticks). */
const COMPACT_AFTER_LINES = 10_000
const WARN_EVERY_MS = 3_600_000

type Range = [number, number]

const mergeRanges = (ranges: Range[]): Range[] => {
  const merged: Range[] = []
  for (const [start, end] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

const isHeight = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** The index, from `fromHeight` (the proxy's instantiation height); with `file`, kept across restarts. */
export const createOpeningsIndex = (params: {
  fromHeight: number
  /** The append log (absolute path); without it the index lives in memory only and a restart reads the history again. */
  file?: string
  /** The proxy the index is of: a file of another proxy is not reused. */
  proxy?: string
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  clock?: () => number
  /** Range lines appended before the log is written whole again (tests make it small). */
  compactAfterLines?: number
}): OpeningsIndex => {
  const compactAfter = params.compactAfterLines ?? COMPACT_AFTER_LINES
  const metrics = params.metrics ?? noRelayMetrics
  const clock = params.clock ?? Date.now
  const records: Array<OpeningRecord & { id: string }> = []
  const ids = new Set<string>()
  // Read block ranges, merged ([from, to] inclusive, sorted, disjoint).
  let ranges: Range[] = []
  // Not yet in the file: records in the order they came, ranges as read.
  let pendingRecords: Array<OpeningRecord & { id: string }> = []
  let pendingRanges: Range[] = []
  let appended = 0
  let rewrite = false
  let writeFailed = false
  let warnedAt = -Infinity
  let store: OpeningsStatus['store'] = params.file ? 'new' : 'memory'
  const header = { openings: 1, proxy: params.proxy ?? '', from_height: params.fromHeight }

  const insert = (record: OpeningRecord & { id: string }) => {
    if (ids.has(record.id)) return false
    ids.add(record.id)
    // Chain order: by height, then in the order the scanner read them within a height.
    let at = records.length
    while (at > 0 && records[at - 1].height > record.height) at--
    records.splice(at, 0, record)
    return true
  }
  const coveredTo = (): number | undefined => {
    const first = ranges.find(([from, to]) => from <= params.fromHeight && to >= params.fromHeight)
    return first?.[1]
  }
  const warn = (line: string) => {
    if (clock() - warnedAt < WARN_EVERY_MS) return
    warnedAt = clock()
    params.log?.(line)
  }
  const recordLine = (record: OpeningRecord & { id: string }) => JSON.stringify({ r: [record.nk, record.height, record.kind, record.id] })
  const rangeLine = (range: Range) => JSON.stringify({ c: range })
  const writeAll = (file: string, text: string) => {
    const temporary = `${file}.${process.pid}.tmp`
    const fd = openSync(temporary, 'w', 0o600)
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, file)
  }
  const compact = (file: string) => {
    writeAll(file, [JSON.stringify(header), ...records.map(recordLine), ...ranges.map(rangeLine)].join('\n') + '\n')
    pendingRecords = []
    pendingRanges = []
    appended = 0
    rewrite = false
  }

  // At start: read the log back (records, then the ranges they were written before).
  if (params.file && existsSync(params.file)) {
    const file = params.file
    let lines: string[] | undefined
    try {
      if (statSync(file).size > MAX_FILE_BYTES) throw new Error('too large')
      lines = readFileSync(file, 'utf8').split('\n')
      const first = JSON.parse(lines[0]) as Record<string, unknown>
      if (!isRecord(first) || first.openings !== 1 || first.proxy !== header.proxy || first.from_height !== header.from_height) throw new Error('another index')
    } catch (_error) {
      lines = undefined
    }
    if (!lines) {
      const aside = `${file}.retired-${new Date(clock()).toISOString().replace(/[:.]/g, '-')}`
      try { renameSync(file, aside) } catch (_error) { /* written over at the first flush */ }
      store = 'retired'
      rewrite = true
      metrics.count('hops.openings.retired')
      params.log?.('HOPS node: the openings index on disk is of another proxy or start height (or does not read); it was moved aside and the index starts over')
    } else {
      store = 'kept'
      const last = lines.length - 1 - [...lines].reverse().findIndex(line => line.trim() !== '')
      let read: Range[] = []
      for (let at = 1; at < lines.length; at++) {
        const line = lines[at]
        if (line.trim() === '') continue
        let item: unknown
        try { item = JSON.parse(line) } catch (_error) { item = undefined }
        const record = isRecord(item) && Array.isArray(item.r) && item.r.length === 4 ? item.r : undefined
        const range = isRecord(item) && Array.isArray(item.c) && item.c.length === 2 ? item.c : undefined
        if (record && typeof record[0] === 'string' && isHex32(record[0]) && record[0] === record[0].toLowerCase() && isHeight(record[1]) &&
            KINDS.includes(record[2] as OpeningKind) && typeof record[3] === 'string' && ID.test(record[3])) {
          insert({ nk: record[0], height: record[1], kind: record[2] as OpeningKind, id: record[3] })
        } else if (range && isHeight(range[0]) && isHeight(range[1]) && range[0] <= range[1]) {
          read.push([range[0], range[1]])
        } else {
          // A torn last line is a crash during a write; anything else ends the file here (what follows is read from the chain again).
          if (at !== last) {
            metrics.count('hops.openings.unreadable_line')
            params.log?.('HOPS node: the openings index on disk has an unreadable line; the rest is read from the chain again')
          }
          rewrite = true
          break
        }
      }
      ranges = mergeRanges(read)
      if (lines.length - 1 > records.length + ranges.length + compactAfter) rewrite = true
    }
  } else if (params.file) {
    rewrite = true
  }

  const index: OpeningsIndex = {
    add(record, id) {
      const entry = { ...record, id }
      if (insert(entry) && params.file) pendingRecords.push(entry)
    },
    scanned(from, to) {
      if (to < from) return
      ranges = mergeRanges([...ranges, [from, to]])
      if (params.file) pendingRanges.push([from, to])
    },
    completeAt(height) {
      const to = coveredTo()
      return to !== undefined && height >= params.fromHeight && to >= height
    },
    gaps(to) {
      const gaps: Range[] = []
      let cursor = params.fromHeight
      for (const [start, end] of ranges) {
        if (end < cursor) continue
        if (start > to) break
        if (start > cursor) gaps.push([cursor, Math.min(start - 1, to)])
        cursor = Math.max(cursor, end + 1)
      }
      if (cursor <= to) gaps.push([cursor, to])
      return gaps
    },
    page(from, limit, height) {
      const start = from === undefined ? 0 : from + 1
      const page: OpeningRecord[] = []
      let at = start
      for (; at < records.length && page.length < limit; at++) {
        const { nk, height: recordHeight, kind } = records[at]
        if (recordHeight > height) break
        page.push({ nk, height: recordHeight, kind })
      }
      const more = at < records.length && records[at].height <= height
      return { records: page, next: more && page.length === limit ? String(at - 1) : null }
    },
    flush() {
      const file = params.file
      if (!file || (!rewrite && !pendingRecords.length && !pendingRanges.length)) return
      try {
        if (rewrite || appended + pendingRanges.length > compactAfter) {
          compact(file)
        } else {
          // Records first, then the ranges they belong to: a range on disk never claims a block whose records are not before it.
          const merged = mergeRanges(pendingRanges)
          const text = [...pendingRecords.map(recordLine), ...merged.map(rangeLine)].join('\n') + '\n'
          const fd = openSync(file, 'a', 0o600)
          try {
            writeFileSync(fd, text)
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }
          appended += merged.length
          pendingRecords = []
          pendingRanges = []
        }
        writeFailed = false
      } catch (_error) {
        // What reached the file is unknown now: the next flush writes the whole index again.
        rewrite = true
        writeFailed = true
        metrics.count('hops.openings.write_failed')
        warn('HOPS node: the openings index could not be written to disk; it serves from memory and is written again at the next scan')
      }
    },
    status: () => ({
      fromHeight: params.fromHeight, records: records.length, ...(coveredTo() !== undefined ? { coveredTo: coveredTo() } : {}), store,
      ...(writeFailed ? { writeFailed: true as const } : {}),
    }),
  }
  return index
}
