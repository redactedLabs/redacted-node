import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { isRecord } from '../primitives/bytes'
import { DEFAULT_DENOM_CLASS, HopsChain } from './chain'
import { FEEDS } from './feeds'

/**
 * The chain as the driver's prover reads it (Stage B; docs/hops-node.md "Drive"): vault-core's `ChainSnapshot`, built from the same
 * queries the bulk feeds serve (feeds.ts `FEEDS`), all at one pinned height, and written to a file for `hops-vault driver`.
 *
 * The mapping is vault-core's own `snapshot_from_feeds` (hops `crates/vault-core/src/wpc.rs`), field for field: a note, a nullifier, a
 * header, an account and a SLOW request each lose the wrapper the proxy's query puts around them; a nullifier's kind becomes its name;
 * a queue item's `watch` becomes `watched`; a pending entry becomes a pending deposit or a pending return by its `kind`. A record
 * that is not of the expected shape stops the build: no snapshot, so no proof is made from a chain the node read wrongly. The prover
 * parses the file again by its own strict types.
 *
 * Notes and nullifiers only ever grow (by leaf index, by sequence), so they are read once and then from where the last read ended; the
 * other feeds are read whole each time. Everything in a snapshot is public. One source, the node's own THORNode: the prover is told so
 * (`--single-source`).
 */
export class DriveSnapshotError extends Error {
  constructor(what: string) {
    super(`The chain snapshot could not be built (${what})`)
    this.name = 'DriveSnapshotError'
  }
}

/** The records of the feeds, as the proxy's queries list them. */
export type FeedRecords = { notes: unknown[]; nullifiers: unknown[]; headers: unknown[]; accounts: unknown[]; slow: unknown[]; queue: unknown[]; deposits: unknown[] }

const SPEND_KINDS = ['', 'fast1', 'fast2', 'slow1', 'exit', 'queue_audit']
const record = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new DriveSnapshotError(what)
  return value
}
const inner = (value: Record<string, unknown>, key: string, what: string): Record<string, unknown> => record(value[key], what)
const pick = (from: Record<string, unknown>, keys: string[], what: string): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (from[key] === undefined || from[key] === null) throw new DriveSnapshotError(what)
    out[key] = from[key]
  }
  return out
}

export const noteOf = (value: unknown): Record<string, unknown> => {
  const item = record(value, 'note')
  if (typeof item.index !== 'number') throw new DriveSnapshotError('note')
  return { index: item.index, ...pick(inner(item, 'note', 'note'), ['cm', 'height', 'root_seq', 'origin'], 'note') }
}
export const nullifierOf = (value: unknown): Record<string, unknown> => {
  const item = record(value, 'nullifier')
  const spent = inner(item, 'record', 'nullifier')
  const kind = typeof spent.kind === 'number' ? SPEND_KINDS[spent.kind] : undefined
  if (!kind) throw new DriveSnapshotError('nullifier kind')
  return { ...pick(item, ['nf'], 'nullifier'), ...pick(spent, ['height'], 'nullifier'), kind, child: spent.child ?? null }
}
const headerOf = (value: unknown): Record<string, unknown> => {
  const item = record(value, 'header')
  return { ...pick(item, ['tau'], 'header'), ...pick(inner(item, 'header', 'header'), ['g', 'v', 'rules', 'hd', 'rd', 'commit_height', 'first_reveal_height'], 'header') }
}
const accountOf = (value: unknown): Record<string, unknown> => {
  const item = record(value, 'account')
  const account = inner(item, 'account', 'account')
  return { ...pick(item, ['address'], 'account'),
    ...pick(account, ['full_vk', 'safe_vk', 'slot_root', 'slot_count', 'slot_generation', 'slots_used', 'dest_commit', 'nonce'], 'account'),
    funding_nonce: account.funding_nonce ?? 0, ...pick(account, ['loosen_delay', 'created'], 'account') }
}
const slowOf = (value: unknown): Record<string, unknown> => {
  const item = record(value, 'slow request')
  return { ...pick(item, ['nf'], 'slow request'),
    ...pick(inner(item, 'request', 'slow request'), ['v', 'hd', 'recipient', 'denom', 'amount', 'cm_out', 'created', 'release', 'slow_class', 'pi_digest'], 'slow request') }
}
const queueOf = (value: unknown): Record<string, unknown> => {
  const item = record(value, 'queue item')
  return { ...pick(item, ['id', 'denom', 'recipient', 'amount', 'paid', 'created', 'eligible', 'source'], 'queue item'),
    watched: item.watch !== undefined && item.watch !== null, ...pick(item, ['audit_only'], 'queue item') }
}

/** vault-core's `ChainSnapshot` (JSON) from the feeds' records at `height`. */
export const snapshotFromFeeds = (height: number, feeds: FeedRecords, converted?: { notes: unknown[]; nullifiers: unknown[] }): Record<string, unknown> => {
  const notes = converted?.notes ?? feeds.notes.map(noteOf)
  // The note tree's leaves, in order and without a gap from 0 (the prover builds the tree from them).
  notes.forEach((note, index) => { if ((note as { index: number }).index !== index) throw new DriveSnapshotError('note order') })
  const deposits: unknown[] = []
  const returns: unknown[] = []
  for (const value of feeds.deposits) {
    const item = record(value, 'pending entry')
    const coin = inner(item, 'amount', 'pending entry')
    const common = { ...pick(item, ['inner'], 'pending entry'), ...pick(coin, ['denom', 'amount'], 'pending entry') }
    const { source, deposit_height: depositHeight } = pick(item, ['source', 'deposit_height'], 'pending entry')
    if (item.kind === 'deposit') {
      const { id, cm } = pick(item, ['id', 'cm'], 'pending entry')
      deposits.push({ pending_id: id, inner: common.inner, cm, denom: common.denom, amount: common.amount, source, height: depositHeight, status: 'pending', index: null })
    } else if (item.kind === 'return') {
      returns.push({ account: source, k: null, inner: common.inner, denom: common.denom, amount: common.amount, own_funds: false, height: depositHeight, status: 'pending', index: null })
    } else {
      throw new DriveSnapshotError('pending entry kind')
    }
  }
  return {
    height, headers: feeds.headers.map(headerOf), deposits, notes, nullifiers: converted?.nullifiers ?? feeds.nullifiers.map(nullifierOf),
    accounts: feeds.accounts.map(accountOf), returns, slows: feeds.slow.map(slowOf), queue: feeds.queue.map(queueOf),
  }
}

export type DriveSnapshot = {
  height: number
  /** The file `hops-vault driver … --snapshot` reads. */
  file: string
  /** Whether the payout queue holds something for `recipient` that is not paid out in full yet (of `denom` only, when it is given). */
  queuedFor(recipient: string, denom?: string): boolean
  /** What the payout queue's items for `recipient` have paid out so far, in all (of `denom` only, when it is given). */
  paidTo(recipient: string, denom?: string): bigint
  /**
   * The leaf at `index` of the note tree, when it is the note `cm`: the height it was inserted at (the note's admission: the block its deposit
   * or return was admitted in, or its spend's for a change note), and whether it is a change note (the rest of a spend). Straight from the
   * notes feed, so every node that reads the chain gives the same. Undefined when this reading has no such leaf.
   */
  leafOf(index: number, cm: string): { height: number; change: boolean } | undefined
  /**
   * The caller no longer reads the file. From `at` to this call the file is not removed, however many later heights are asked for meanwhile
   * (a tick holds one snapshot for all its packages, while each `POST /drive` builds one at its own height). Calling it twice does nothing more.
   */
  release(): void
}

export type DriveSnapshots = {
  /**
   * The snapshot at `height`, built once. Heights only move forward: asked for one behind the last read, it gives the last one built. The
   * caller holds the file until it calls `release()` on what it got (a hold not given back is let go after an hour: longer than a tick lasts).
   */
  at(height: number): Promise<DriveSnapshot>
  /** Removes the files (at a stop). */
  clear(): void
}

export const DEFAULT_SNAPSHOT_MAX_RECORDS = 2_000_000
/** The pages one feed is read for in one build, whatever its size. */
const MAX_PAGES = 20_000
const FILE_NAME = /^snapshot-\d{1,16}\.json(\.tmp)?$/
const KEPT_FILES = 3
/** A hold that was never given back stops protecting its file after this long: far longer than a tick can last (its looks and proofs have time limits). */
const MAX_HOLD_MS = 3_600_000

export const createDriveSnapshots = (params: {
  chain: Pick<HopsChain, 'queryAt' | 'queueDenomsAt'>
  /** Where the files are written (the drive role's runtime directory, mode 0700). */
  dir: string
  /** Notes and nullifiers kept in memory at most; beyond it no snapshot is built (the operator raises it knowingly). */
  maxRecords?: number
  clock?: () => number
}): DriveSnapshots => {
  const clock = params.clock ?? Date.now
  const maxRecords = params.maxRecords ?? DEFAULT_SNAPSHOT_MAX_RECORDS
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) throw new Error('Invalid drive snapshot bound')
  mkdirSync(params.dir, { recursive: true, mode: 0o700 })
  /** The append-only feeds, converted, and where the next read starts. */
  const grown = { notes: [] as unknown[], nullifiers: [] as unknown[], notesFrom: undefined as string | undefined, nullifiersFrom: undefined as string | undefined, height: 0 }
  type Built = Omit<DriveSnapshot, 'release'>
  const built = new Map<number, Promise<Built>>()
  /** By height: how many callers still read its file, and since when (the latest `at`). */
  const holders = new Map<number, { count: number; since: number }>()
  /** Removes every snapshot file but those of the newest heights and those a caller still holds. */
  const sweep = () => {
    const keep = new Set<string>()
    for (const [height, hold] of holders) if (clock() - hold.since >= MAX_HOLD_MS) holders.delete(height)
    for (const height of [...built.keys(), ...holders.keys()]) for (const name of [`snapshot-${height}.json`, `snapshot-${height}.json.tmp`]) keep.add(name)
    for (const name of readdirSync(params.dir)) if (FILE_NAME.test(name) && !keep.has(name)) rmSync(join(params.dir, name), { force: true })
  }
  sweep()
  /** One build at a time: each continues the kept lists where the one before ended. */
  let queue: Promise<unknown> = Promise.resolve()
  let newest: { height: number; snapshot: Promise<Built> } | undefined

  /** Every page of a feed from `from` on, at `height`; the records and the last cursor. */
  const pages = async (kind: string, height: number, from: string | undefined, denom?: string): Promise<{ records: unknown[]; last: string | undefined }> => {
    const spec = FEEDS[kind]
    const records: unknown[] = []
    let cursor = from
    for (let page = 0; ; page++) {
      if (page >= MAX_PAGES) throw new DriveSnapshotError(`${kind} too long`)
      const items = spec.records(await params.chain.queryAt(spec.query(cursor, spec.maxLimit, denom), height))
      records.push(...items)
      const last = items.length ? spec.cursor(items[items.length - 1]) : undefined
      if (last !== undefined) cursor = String(last)
      if (items.length < spec.maxLimit || last === undefined) break
    }
    return { records, last: cursor }
  }

  const build = async (height: number): Promise<Built> => {
    if (height < grown.height) throw new DriveSnapshotError('height behind the last read')
    const notes = await pages('notes', height, grown.notesFrom)
    const nullifiers = await pages('nullifiers', height, grown.nullifiersFrom)
    if (grown.notes.length + grown.nullifiers.length + notes.records.length + nullifiers.records.length > maxRecords) throw new DriveSnapshotError('more records than HOPS_DRIVE_SNAPSHOT_MAX_RECORDS')
    // Converted before they are kept: a record that does not fit leaves the kept lists as they were, and the next build reads it again.
    const newNotes = notes.records.map(noteOf)
    const newNullifiers = nullifiers.records.map(nullifierOf)
    grown.notes.push(...newNotes)
    grown.nullifiers.push(...newNullifiers)
    grown.notesFrom = notes.last
    grown.nullifiersFrom = nullifiers.last
    grown.height = height
    // Errata E-84: the default class `*` is listed but has no queue of its own; the class denominations the proxy holds have (queueDenomsOf).
    let named: string[]
    if (params.chain.queueDenomsAt) {
      try {
        named = await params.chain.queueDenomsAt(height)
      } catch (_error) {
        throw new DriveSnapshotError('denoms')
      }
    } else {
      const listed = (await params.chain.queryAt({ denoms: {} }, height)) as { denoms?: unknown }
      if (!Array.isArray(listed?.denoms)) throw new DriveSnapshotError('denoms')
      named = listed.denoms.flatMap(entry => (isRecord(entry) && isRecord(entry.config) && typeof entry.config.denom === 'string' &&
        entry.config.denom !== DEFAULT_DENOM_CLASS ? [entry.config.denom] : []))
    }
    const denoms = [...new Set([...named, 'rune'])].sort()
    const queue: unknown[] = []
    for (const denom of denoms) queue.push(...(await pages('queue', height, undefined, denom)).records)
    const snapshot = snapshotFromFeeds(height, {
      notes: [], nullifiers: [], headers: (await pages('headers', height, undefined)).records, accounts: (await pages('accounts', height, undefined)).records,
      slow: (await pages('slow', height, undefined)).records, queue, deposits: (await pages('deposits', height, undefined)).records,
    }, { notes: grown.notes.slice(), nullifiers: grown.nullifiers.slice() })
    const name = `snapshot-${height}.json`
    const file = join(params.dir, name)
    const temporary = `${file}.tmp`
    try {
      const descriptor = openSync(temporary, 'w', 0o600)
      try {
        writeFileSync(descriptor, JSON.stringify(snapshot))
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
      renameSync(temporary, file)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
    // By recipient, and by recipient and denomination (G7 review 2: an escrow counts what reaches it in the coin it swaps only).
    const owed = new Set<string>()
    const paid = new Map<string, bigint>()
    const add = (key: string, amount: bigint) => paid.set(key, (paid.get(key) ?? 0n) + amount)
    for (const item of snapshot.queue as Array<Record<string, unknown>>) {
      if (typeof item.recipient !== 'string') continue
      const byDenom = typeof item.denom === 'string' ? `${item.recipient}\u0000${item.denom}` : undefined
      if (String(item.paid) !== String(item.amount)) {
        owed.add(item.recipient)
        if (byDenom) owed.add(byDenom)
      }
      if (typeof item.paid === 'string' && /^\d{1,39}$/.test(item.paid)) {
        add(item.recipient, BigInt(item.paid))
        if (byDenom) add(byDenom, BigInt(item.paid))
      }
    }
    // The leaves as this build read them (the list only grows; a leaf this snapshot does not hold is beyond `leaves`).
    const leaves = grown.notes.length
    const leafOf = (index: number, cm: string) => {
      const leaf = Number.isSafeInteger(index) && index >= 0 && index < leaves ? grown.notes[index] as { cm?: unknown; height?: unknown; origin?: unknown } : undefined
      if (!leaf || leaf.cm !== cm || typeof leaf.height !== 'number' || !Number.isSafeInteger(leaf.height) || leaf.height < 0) return undefined
      return { height: leaf.height, change: isRecord(leaf.origin) && 'change' in leaf.origin }
    }
    const keyOf = (recipient: string, denom?: string) => (denom === undefined ? recipient : `${recipient}\u0000${denom}`)
    return { height, file, queuedFor: (recipient, denom) => owed.has(keyOf(recipient, denom)), paidTo: (recipient, denom) => paid.get(keyOf(recipient, denom)) ?? 0n, leafOf }
  }

  /** Counts the caller as a reader of the file at `height` from now (before the build has even ended) until it says it is done, or the build fails. */
  const held = (height: number, snapshot: Promise<Built>): Promise<DriveSnapshot> => {
    holders.set(height, { count: (holders.get(height)?.count ?? 0) + 1, since: clock() })
    let released = false
    const release = () => {
      if (released) return
      released = true
      const hold = holders.get(height)
      if (!hold) return
      if (hold.count > 1) hold.count--
      else {
        holders.delete(height)
        // Out of the newest heights meanwhile: nobody reads it any more.
        if (!built.has(height)) sweep()
      }
    }
    return snapshot.then(value => ({ ...value, release }), error => { release(); throw error })
  }
  return {
    at(height) {
      const known = built.get(height)
      if (known) return held(height, known)
      if (newest && height < Math.max(...built.keys())) return held(newest.height, newest.snapshot)
      const snapshot = queue.then(() => build(height))
      queue = snapshot.catch(() => undefined)
      snapshot.catch(() => { if (built.get(height) === snapshot) built.delete(height); if (newest?.snapshot === snapshot) newest = undefined })
      built.set(height, snapshot)
      newest = { height, snapshot }
      while (built.size > KEPT_FILES) built.delete(built.keys().next().value as number)
      const mine = held(height, snapshot)
      sweep()
      return mine
    },
    clear() {
      built.clear()
      holders.clear()
      newest = undefined
      sweep()
    },
  }
}
