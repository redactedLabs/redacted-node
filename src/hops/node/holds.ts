import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { closeSync, fsyncSync, futimesSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { createDailyClientAllowance } from '../../v2/relayApi'

/**
 * Held submission (privacy rule N4, 09 §5.3): with `hold`, the node submits at a uniformly random height in
 * `[now, min(expiry − 10, now + max_blocks)]`. The exact height stays with the node (the client learns only the window).
 *
 * Errata E-75 (release B, owner 2026-10-30): a hold may last up to `MAX_EXPIRY_DELTA` = 3,600 blocks (about 6 h), so a client can
 * prove Swap privately's parts up front and close the browser while the nodes hold them. A held message therefore survives a
 * restart of the node: with `persist`, each one is written to its own file under the node's state directory (mode 0600, written
 * to a temporary file, synced and renamed) before the client hears `held`, and the file is removed once the message was sent,
 * refused, or its window closed. What a file holds is the message as it will go on chain (the canonical proxy message and the
 * proof its verify carries), the deployment it belongs to and the last height of its window: never the drawn height, nothing
 * about the client (rule N1 holds for the client: no address, no request metadata; the body is kept only until it is public).
 * In memory the queue keeps only each entry's heights and size, so many 6-hour holds cost disk, not memory; limits on the number
 * of entries and on their bytes, and the disk guard, refuse a new hold (`HoldFullError`) instead of growing without bound.
 *
 * Errata E-75, review node-9: what a stolen disk reveals is the message (in clear, also a removed file's, until it is overwritten) and its arrival: the
 * file's creation and change times, and for an exit part with a constant hold `submit_before` less the hold. The modification time is set to 0, which
 * helps only against a file-level copy; against the disk, the operator guide advises full-disk encryption.
 *
 * Errata E-75, review node-1 (a forged message filled the store for free): a message is held once (its file's name is the digest of its
 * canonical form, so a copy finds the hold it has, also after a restart, and takes nothing); a client has a quota of live holds, by the
 * daily-salted hash of its address bucket as every per-client limit (only in memory, only while the hold is there, never in a file); and
 * messages without a verified proof take at most half of the store. The relay dry-runs every message before it holds it (relay.ts). Errata E-75, the recheck of release B
 * (one valid proof with other bytes in what it does not bind was a new message each time): what spends the same note is held once (`spends`), a restored hold's too.
 *
 * Errata E-75, review node-5 (a box's reboot restarts the node and its THORNode together, and an RPC that is catching up still answers a height):
 * while the chain reader is behind (`current`: `catching_up`, or no recent block), nothing is read back, drawn or sent, so a restart's new heights and
 * its closed windows are judged at the true height. Heights that pass while the chain cannot be read or is behind (a THORNode's outage while the
 * node runs) are drawn again as after a restart, so the messages do not go out in one burst.
 *
 * After a restart every stored hold whose window is still open gets a new height, uniform in `[now, submit_before]` (for an entry
 * not yet sent that is the law its first height had, given it had not come); one whose window closed while the node was down is
 * dropped. Errata E-75, the recheck of release B: only a verdict about the file ends a hold: it is gone, it is no JSON, it belongs to another deployment or its message no
 * longer decodes. A read that fails for any other reason (out of descriptors, a permission, the disk) leaves the file and the entry: at the send it is a look without an
 * answer (`NothingSentError`'s rule), at the read-back the file is read again on later ticks, until any window it can have has closed. A write never goes over a live hold.
 * A transient failure to send (no answer from the chain, as opposed to the chain refusing it) is tried again 10 blocks later,
 * at most five times, up to the late limit (`HOLD_LATE_SEND_BLOCKS` past the window). A crash between sending and removing the file sends the message once more after the restart; the chain
 * refuses a copy of what spends something (its nullifiers, its account, its nonce or its receipt are used) and takes a copy of an
 * `exit_lock` again, which changes nothing: gas and nothing else.
 */
export const HOLD_EXPIRY_MARGIN_BLOCKS = 10
/**
 * Errata E-75 (release B): a node holds a message up to the proxy's `MAX_EXPIRY_DELTA`, 3,600 blocks (about 6 h; it was 600). The
 * window still ends 10 blocks before the message's own expiry.
 */
export const DEFAULT_MAX_HOLD_BLOCKS = 3_600
/**
 * Defaults of the limits (config: HOPS_HOLD_MAX_ENTRIES, HOPS_HOLD_MAX_MB). A held relay is at most one transaction (1 MB). Errata E-75,
 * review node-6: one signer sends one transaction a block and a hold of the longest window waits about 1,800 blocks on average, so more live
 * holds than that are more than the node can send in time (beyond it `hold_full` asks another node, instead of `held` and a drop later).
 */
export const DEFAULT_HOLD_MAX_ENTRIES = 1_800
export const DEFAULT_HOLD_MAX_BYTES = 2 * 1024 * 1024 * 1024
/**
 * Errata E-75, review node-6: sends go one at a time, one a block. A message that came due inside its window and waited behind others may still go
 * this many blocks past `submit_before`: it is then 5 blocks before its expiry (the window ends 10 before it), the time a relay needs to land.
 */
export const HOLD_LATE_SEND_BLOCKS = 5
/** Errata E-75, review node-8: restoring gives the event loop a turn after this many files (at the byte limit it would stall the node for many seconds). */
const RESTORE_FILES_PER_TURN = 16
/** The chain reader's latest block may be this old for the reader to count as current (a slow round, a clock a little off). */
export const HOLD_CHAIN_CURRENT_MS = 120_000
/** This long without a look at the chain is an outage (the service's `redrawGapMs`): about 20 blocks, whatever a local chain's block time is. */
export const HOLD_REDRAW_GAP_MS = 120_000
/** A client's live holds (config: HOPS_HOLD_PER_CLIENT), and four times that for one IPv6 /48. */
export const DEFAULT_HOLD_PER_CLIENT = 64
/**
 * A transient failure to send is tried again this many blocks later, at most this many times, up to the late limit. Errata E-75, the recheck: the
 * retry may use the late limit too (one failure in the last 10 blocks of a window ended the hold), and near a churn's limit it goes sooner (`retryHeight`).
 */
export const HOLD_RETRY_BLOCKS = 10
export const HOLD_MAX_ATTEMPTS = 5
const FILE_VERSION = 1
const FILE_NAME = /^[0-9a-f]{32}\.json$/
/**
 * FU-N12 (REVIEW4-FIX-client open 1): a held relay answers `held` with no transaction hash, so the client found the transaction by
 * searching the part's account at a chain API once it landed. The `held` answer now carries a status token, and `POST /relay/held`
 * with it tells its holder how the hold ended: the transaction hash once it was sent. The token is the hold's id (the digest of the
 * message's stored form, the file's name) and an HMAC of it under the node's own status key: only whoever heard `held` (or relayed the
 * same message here, which gets the same token) can read it, nothing about the client is kept, and no token is stored. With
 * `persist` the key is a file of the hold directory (`status.key`, mode 0600), so a token outlives a restart; how a hold ended is kept in
 * memory for HOLD_OUTCOME_TTL_MS (at most HOLD_OUTCOMES), so a send before a restart is not known after it.
 */
export const HOLD_STATUS_KEY_FILE = 'status.key'
export const HOLD_OUTCOME_TTL_MS = 24 * 3_600_000
export const HOLD_OUTCOMES = 10_000
const STATUS_TOKEN = /^[0-9a-f]{64}$/
/** What a hold's status token says: held (until `submitBefore`), sent (`txHash` when the sender gave it), or ended unsent. */
export type HoldStatus = { state: 'held'; submitBefore: number } | { state: 'submitted'; txHash?: string; height?: number } | { state: 'dropped' }

/**
 * Whether the chain reader's height can be trusted: not catching up, and its latest block recent. Against this host's clock, by decision (errata E-75, the recheck of release B):
 * time since the height last moved would not depend on the clock, but a process just started has no such history and a reader that catches up moves its height all the time, and
 * this is the protection after a reboot. So a clock ahead by more than 2 minutes reads as behind; the node then refuses new holds, says so in /health, and the box keeps its clock on NTP.
 */
export const chainIsCurrent = (info: { catchingUp: boolean; latestBlockTimeMs: number }, nowMs: number): boolean =>
  !info.catchingUp && nowMs - info.latestBlockTimeMs <= HOLD_CHAIN_CURRENT_MS

/**
 * Errata E-75, the recheck of release B: what a queue's `submit` throws when something failed before anything was sent: a read (the fee, a balance, the proxy's
 * configuration), a screen without an answer (D16: also a record that cannot be written, which clears at the next UTC day), and since (14) a simulation or a signature that
 * got no answer from the chain (submitter.ts). Such a failure says nothing about the message, so it uses up no try and does not end the hold, whatever it lasts: the hold is
 * looked at again inside its window until the late limit, and only then counts as expired. `HOLD_MAX_ATTEMPTS` is for real sends: a broadcast that failed.
 */
export class NothingSentError extends Error {
  constructor(readonly reason: unknown) {
    // The reason's text is the operator's (a CLI prints it); the relay answers fixed text, and the queue logs its own line.
    super(`Nothing was sent${reason instanceof Error ? `: ${reason.message}` : typeof reason === 'string' ? `: ${reason}` : ''}`)
    this.name = 'NothingSentError'
  }
}

/**
 * Errata E-80: the same, for this message only: a signed call past its share of the screening record (log.ts). That says nothing about the other messages due now, and a flood's
 * held calls must not stand in front of a withdrawal: this one is looked at again inside its window, and the look goes on to the next (at most `HOLD_PASSED_OVER_PER_TICK` in one tick).
 */
export class NothingSentForThisOneError extends NothingSentError {
  constructor(reason: unknown) {
    super(reason)
    this.name = 'NothingSentForThisOneError'
  }
}
const HOLD_PASSED_OVER_PER_TICK = 8

/**
 * Errata E-75, the recheck: a note of this message is held already, in another message (other bytes in a field no proof binds, a copy under another owner's call). Only one
 * of them can land, so it takes no second place: one valid proof fills one slot, not the store.
 */
export class HoldSpendHeldError extends Error {
  constructor() {
    super('A note of this message is held already')
    this.name = 'HoldSpendHeldError'
  }
}

export class HoldFullError extends Error {
  constructor(readonly reason: 'entries' | 'bytes' | 'disk' | 'client' | 'unproven') {
    super(`The hold queue is full (${reason})`)
    this.name = 'HoldFullError'
  }
}

/** Where held messages are kept across restarts, and how a payload is stored (as JSON) and read back. */
export type HoldPersistence<T> = {
  dir: string
  /** The deployment the holds belong to (chain id and proxy): a stored hold of another one is not sent and is removed. */
  scope: string
  encode: (payload: T) => unknown
  /** undefined when the stored form no longer parses (the file is removed, when the message would be sent). */
  decode: (stored: unknown) => T | undefined
  /** What a stored payload spends (`spends`, of the stored form, so that a restart keeps the rule without decoding the message). */
  spendsOf?: (stored: unknown) => string[]
}

type HeldEntry<T> = {
  id: string; submitAt: number; submitBefore: number; bytes: number; attempts: number; payload?: T
  /** Not looked at again before this height: a churn's limit does not draw a retry back into the block it failed in. */
  notBefore: number
  /** What it spends: no other message that spends one of these takes a place while this one is held. */
  spends: string[]
  /** Counts against the share of messages without a verified proof. */
  unproven: boolean
  /** Gives the client's quota back (in memory only). */
  release?: () => void
  /** What the hold was granted, given back when it leaves unsent (in memory only). */
  onDrop?: () => void
}

/** What a hold knows of its request while it is held, in memory only. */
export type HoldOptions = {
  /** The request's address: the client's quota of live holds (no quota without it). */
  client?: string
  /** Whether the message carries a verified proof; one that does not (false) takes at most half of the store. */
  proven?: boolean
  /**
   * Errata E-75, review node-4: called once when the hold leaves without having been sent, for any reason (a refusal, its window, a drop).
   * The sponsorship grant lives here, in memory: after a restart a hold has none, and its day's budget stays spent if it is dropped.
   */
  onDrop?: () => void
}

export type HoldQueue<T> = {
  /**
   * Picks the height; undefined when the window is empty (submit now instead). Throws `HoldFullError` at a limit, `HoldSpendHeldError` when another message held spends a
   * note of this one. A message held already takes nothing (`duplicate`): the answer is the window it has, from `now` (never the height it first arrived at).
   */
  add(payload: T, now: number, maxBlocks: number, expiry: number | undefined, options?: HoldOptions): { submitAfter: number; submitBefore: number; duplicate?: true } | undefined
  /**
   * FU-N12: the status token of the hold of `payload` (the same for a copy of it), for the `held` answer; undefined for a queue that cannot
   * tell two payloads apart (no `identity` and no `persist`: every payload is a new hold).
   */
  statusToken(payload: T): string | undefined
  /** FU-N12: what a status token says of its hold; undefined for a token this node did not give or a hold it knows nothing of. */
  status(token: string): HoldStatus | undefined
  /** What `add` would do now, with nothing taken (the relay asks before it pays for a dry run): `copy`, `new`, undefined for no window; throws as `add` does. */
  peek(payload: T, now: number, maxBlocks: number, expiry: number | undefined, options?: HoldOptions): 'copy' | 'new' | undefined
  /**
   * What this store holds of `payload`, for a relay that sends it at once ("Send now"): `copy` when it holds the same message (also one
   * stored before a restart and not read back yet, or a stored file it cannot read: it may be one), else the spends of `payload` that
   * another held message spends; undefined for nothing. Takes nothing and never throws.
   */
  held(payload: T, now: number): { copy: true } | { spends: string[] } | undefined
  /** Submits every entry whose height has come. */
  tick(): Promise<number>
  /** Reads the stored holds back (once; `tick` does it first when it has not run). How many were kept. */
  restore(): Promise<number>
  size(): number
  /** Bytes held (the stored files with `persist`, the payloads' `sizeOf` without). */
  bytes(): number
  start(): void
  stop(): void
}

/** The window of a hold: `[now, min(expiry − 10, now + max_blocks)]`, or none. */
export const holdWindow = (now: number, maxBlocks: number, expiry: number | undefined): { low: number; high: number } | undefined => {
  const high = Math.min(expiry === undefined ? Number.MAX_SAFE_INTEGER : expiry - HOLD_EXPIRY_MARGIN_BLOCKS, now + maxBlocks)
  return high > now ? { low: now, high } : undefined
}

/**
 * Errata E-75, review node-7: on disk means all of it (`writeFileSync` goes on after a short write and throws when it cannot), under its name
 * (the directory synced after the rename: a power loss cannot undo `held`). A write that fails leaves nothing behind.
 */
const writeAtomically = (file: string, data: string, encoding: BufferEncoding = 'utf8') => {
  const temporary = `${file}.tmp`
  let renamed = false
  try {
    const descriptor = openSync(temporary, 'w', 0o600)
    try {
      writeFileSync(descriptor, data, encoding)
      // Review node-9: a file-level copy (a backup, tar, rsync) does not date the hold; a disk image still does (the operator guide: encrypt the disk).
      futimesSync(descriptor, 0, 0)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    renameSync(temporary, file)
    renamed = true
    const directory = openSync(dirname(file), 'r')
    try {
      fsyncSync(directory)
    } finally {
      closeSync(directory)
    }
  } catch (error) {
    rmSync(temporary, { force: true })
    // Only what this call put there (`add` never writes over a live hold, so nothing a client heard `held` for goes with it).
    if (renamed) rmSync(file, { force: true })
    throw error
  }
}

/** A stored hold as a read finds it: its content, or a verdict about the file (`gone`, `broken`), or `unknown`: the read failed, which says nothing about the file. */
type StoredRead = { stored: any } | 'gone' | 'broken' | 'unknown'
const readStored = (file: string): StoredRead => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown'
  }
  try {
    return { stored: JSON.parse(text) }
  } catch (_error) {
    return 'broken'
  }
}

/**
 * The next try of a send without an answer: 10 blocks later, at the late limit at the latest. Near a churn's limit (`lastSend`, the churn is due 10 blocks
 * after it; past the due height a send may find the node gone) it goes at the limit, and from there each next block.
 */
const retryHeight = (now: number, lateLimit: number, lastSend: number | undefined): number => {
  const next = lastSend !== undefined && now + HOLD_RETRY_BLOCKS > lastSend && now < lastSend + HOLD_RETRY_BLOCKS ? Math.max(now + 1, lastSend) : now + HOLD_RETRY_BLOCKS
  return Math.min(next, lateLimit)
}

export const createHoldQueue = <T>(params: {
  height: () => Promise<number>
  /**
   * Sends a payload; `dropped` when it decided not to send it (the hold leaves, and it does not count as submitted); `NothingSentError` when it could not get that far yet.
   * FU-N12: what it sent (`txHash`, `height`) is what the hold's status token reads.
   */
  submit: (payload: T) => Promise<void | 'dropped' | { txHash: string; height?: number }>
  /** A uniform integer in [low, high] (crypto randomness by default). */
  pick?: (low: number, high: number) => number
  maxEntries?: number
  maxBytes?: number
  /** Without `persist`: a payload's size for `maxBytes` (memory). */
  sizeOf?: (payload: T) => number
  /** Keep held messages on disk across restarts (the node's service always does). */
  persist?: HoldPersistence<T>
  /** The disk guard: no new hold while it says the disk is nearly full. */
  diskLow?: () => boolean
  /** A client's live holds (`DEFAULT_HOLD_PER_CLIENT`), and four times that for one IPv6 /48. */
  perClient?: number
  /** What makes two payloads the same message (hashed; by default the stored form); without it and without `persist`, every payload is new. */
  identity?: (payload: T) => unknown
  /** What a payload spends (its nullifiers): at most one message that spends a given note is held. */
  spends?: (payload: T) => string[]
  /**
   * Errata E-75, review proxy-3 (churnHold.ts): the last height this node should send a held message at, when the coming churn can take it out of the
   * active set: a height drawn past it is drawn again before it, also for a hold accepted before the risk arose. Past it nothing moves.
   */
  lastSendHeight?: () => Promise<number | undefined>
  /** Whether the chain reader is current (`chainIsCurrent`): behind, nothing is read back, drawn or sent. Always current without it. */
  current?: () => Promise<boolean>
  /** This long without a look at the chain draws the heights that passed again; without it, never. */
  redrawGapMs?: number
  clock?: () => number
  /** Whether a failed send may be tried again (no answer from the chain); a refusal by the chain is final. */
  retryable?: (error: unknown) => boolean
  intervalMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): HoldQueue<T> => {
  const pick = params.pick ?? ((low: number, high: number) => randomInt(low, high + 1))
  const maxEntries = params.maxEntries ?? DEFAULT_HOLD_MAX_ENTRIES
  const maxBytes = params.maxBytes ?? DEFAULT_HOLD_MAX_BYTES
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (() => undefined)
  const persist = params.persist
  const entries = new Map<string, HeldEntry<T>>()
  /** Who holds what it spends: a nullifier, the id of its hold. */
  const spending = new Map<string, string>()
  let held = 0
  let unprovenEntries = 0
  let unprovenBytes = 0
  const perClient = params.perClient ?? DEFAULT_HOLD_PER_CLIENT
  const quota = createDailyClientAllowance({ perDay: perClient, perNetworkPerDay: Math.min(10_000, perClient * 4) })
  const idOf = (payload: T): string => {
    const form = params.identity ? params.identity(payload) : persist?.encode(payload)
    return form === undefined ? randomBytes(16).toString('hex') : createHash('sha256').update(JSON.stringify(form)).digest('hex').slice(0, 32)
  }
  let timer: ReturnType<typeof setInterval> | undefined
  let running = false
  let restored: Promise<number> | undefined = persist ? undefined : Promise.resolve(0)
  const clock = params.clock ?? Date.now
  let lastLook: number | undefined
  let behind = false
  let blocked = false
  /** Files the read-back could not read (the file's name and the height of that first look): read again on later ticks, until any window they can have has closed. */
  const unread = new Map<string, number>()
  let lastUnreadLook: number | undefined
  /** Whether the chain reader is current; says so once when it falls behind. */
  const readerCurrent = async (): Promise<boolean> => {
    const current = params.current ? await params.current() : true
    if (!current && !behind) {
      metrics.count('hops.holds.chain_behind')
      log('HOPS node: the chain reader is behind (THORNode is catching up, or this host\'s clock is ahead of the chain by more than 2 minutes: check its time sync); the held messages wait until it is current and new holds are refused')
    }
    behind = !current
    return current
  }

  if (persist) mkdirSync(persist.dir, { recursive: true, mode: 0o700 })
  const fileOf = (id: string) => join(persist!.dir, `${id}.json`)
  /**
   * FU-N12: the key of the status tokens: the hold directory's (made at the first token, then read at each start), or this process's without
   * `persist`. A key file that cannot be read now is no key: no token is given or read until it can be (`status` says nothing then).
   */
  let statusKey: Buffer | undefined
  const keyOfStatus = (create: boolean): Buffer | undefined => {
    if (statusKey) return statusKey
    if (!persist) return (statusKey = randomBytes(32))
    const file = join(persist.dir, HOLD_STATUS_KEY_FILE)
    try {
      const stored = readFileSync(file)
      if (stored.length === 32) return (statusKey = stored)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }
    if (!create) return undefined
    const fresh = randomBytes(32)
    writeAtomically(file, fresh.toString('latin1'), 'latin1')
    return (statusKey = fresh)
  }
  const macOf = (key: Buffer, id: string) => createHmac('sha256', key).update(`hops-hold-status:${id}`).digest().subarray(0, 16)
  /** FU-N12: how holds ended, by id, in memory, oldest first. */
  const outcomes = new Map<string, { status: HoldStatus; at: number }>()
  const ended = (id: string, status: HoldStatus) => {
    outcomes.delete(id)
    outcomes.set(id, { status, at: clock() })
    while (outcomes.size > HOLD_OUTCOMES) outcomes.delete(outcomes.keys().next().value as string)
  }
  /** A file that cannot be removed stays until the next restart, whose read-back removes it or sends it once more (the chain refuses a copy): gas and nothing else. */
  const removeFile = (file: string) => {
    try {
      rmSync(file, { force: true })
    } catch (_error) {
      metrics.count('hops.holds.remove_failed')
    }
  }
  const forget = (entry: HeldEntry<T>) => {
    entries.delete(entry.id)
    for (const spend of entry.spends) if (spending.get(spend) === entry.id) spending.delete(spend)
    held -= entry.bytes
    if (entry.unproven) {
      unprovenEntries--
      unprovenBytes -= entry.bytes
    }
    entry.release?.()
    if (persist) removeFile(fileOf(entry.id))
  }
  const drop = (entry: HeldEntry<T>) => {
    forget(entry)
    ended(entry.id, { state: 'dropped' })
    entry.onDrop?.()
  }

  /** Takes one stored file into the queue. `unknown`: it could not be read now and stays as it is. */
  const adopt = (name: string, now: number): 'kept' | 'dropped' | 'gone' | 'unknown' => {
    const file = join(persist!.dir, name)
    const id = name.slice(0, 32)
    // A new hold took this name while the file could not be read (its window had closed): the entry is that hold's.
    if (entries.has(id)) return 'gone'
    const read = readStored(file)
    if (read === 'gone' || read === 'unknown') return read
    const stored = read === 'broken' ? undefined : read.stored
    const submitBefore = stored?.submit_before
    // The header only: the send decodes the message anyway (and drops one that does not), and most of a restore's time would go here.
    if (stored?.v !== FILE_VERSION || stored.scope !== persist!.scope || !Number.isSafeInteger(submitBefore)) {
      removeFile(file)
      metrics.count('hops.holds.unreadable')
      return 'dropped'
    }
    if (now > submitBefore) {
      removeFile(file)
      metrics.count('hops.holds.expired')
      return 'dropped'
    }
    let bytes: number
    try {
      bytes = statSync(file).size
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'unknown'
    }
    let spends: string[] = []
    try {
      spends = persist!.spendsOf?.(stored.payload) ?? []
    } catch (_error) { /* a message that does not read leaves at its send */ }
    // A restored hold has no client and counts as proved: both limits are for new holds.
    entries.set(id, { id, submitAt: pick(now, submitBefore), submitBefore, bytes, attempts: 0, notBefore: 0, spends, unproven: false })
    for (const spend of spends) spending.set(spend, id)
    held += bytes
    return 'kept'
  }

  const readBack = async (): Promise<number> => {
    if (!persist) return 0
    if (!await readerCurrent()) throw new Error('the chain reader is behind')
    const now = await params.height()
    let kept = 0
    let dropped = 0
    let files = 0
    for (const name of readdirSync(persist.dir)) {
      if (++files % RESTORE_FILES_PER_TURN === 0) await new Promise(resolve => setImmediate(resolve))
      if (name.endsWith('.tmp')) { removeFile(join(persist.dir, name)); continue }
      if (!FILE_NAME.test(name) || entries.has(name.slice(0, 32))) continue
      const outcome = adopt(name, now)
      if (outcome === 'kept') kept++
      else if (outcome === 'dropped') dropped++
      else if (outcome === 'unknown') {
        unread.set(name, now)
        metrics.count('hops.holds.read_failed')
      }
    }
    if (kept || dropped || unread.size) log(`HOPS node: ${kept} held message(s) restored after the restart${dropped ? `, ${dropped} dropped (window closed, or not readable)` : ''}${unread.size ? `, ${unread.size} could not be read now (kept, read again)` : ''}`)
    metrics.count('hops.holds.restored', kept)
    return kept
  }
  const restore = (): Promise<number> => {
    restored ??= readBack().catch(error => { restored = undefined; throw error })
    return restored
  }
  /** The files the read-back could not read, every 10 blocks; past any window one of them can have (it was stored before that look), it goes. */
  const readUnread = async () => {
    if (!unread.size) return
    const now = await params.height()
    if (lastUnreadLook !== undefined && now - lastUnreadLook < HOLD_RETRY_BLOCKS) return
    lastUnreadLook = now
    let files = 0
    for (const [name, since] of [...unread]) {
      if (++files % RESTORE_FILES_PER_TURN === 0) await new Promise(resolve => setImmediate(resolve))
      const outcome = adopt(name, now)
      if (outcome === 'unknown' && now <= since + DEFAULT_MAX_HOLD_BLOCKS + HOLD_LATE_SEND_BLOCKS) continue
      unread.delete(name)
      if (outcome === 'kept') metrics.count('hops.holds.restored')
      if (outcome === 'unknown') {
        removeFile(join(persist!.dir, name))
        metrics.count('hops.holds.expired')
      }
    }
  }

  /** What is stored for a hold: its payload, `none` on a verdict about the file (it leaves), `unknown` when the read failed (a look without an answer). */
  const payloadOf = (entry: HeldEntry<T>): { payload: T } | 'none' | 'unknown' => {
    if (!persist) return { payload: entry.payload as T }
    const read = readStored(fileOf(entry.id))
    if (read === 'unknown') return 'unknown'
    if (read === 'gone' || read === 'broken' || read.stored?.scope !== persist.scope) return 'none'
    try {
      const payload = persist.decode(read.stored.payload)
      return payload === undefined ? 'none' : { payload }
    } catch (_error) {
      return 'none'
    }
  }

  /**
   * A look that could not get as far as a send: the hold is drawn again inside what is left of its window (the rule of a restart, so that a recovery does not send
   * everything at once), at least 10 blocks on; from the end of the window it is looked at every 10 blocks up to the late limit, where the next tick ends it.
   */
  const lookAgain = (entry: HeldEntry<T>, now: number, lastSend: number | undefined) => {
    const lateLimit = entry.submitBefore + HOLD_LATE_SEND_BLOCKS
    const soonest = now < lateLimit ? retryHeight(now, lateLimit, lastSend) : now + 1
    const last = lastSend !== undefined && now <= lastSend ? Math.min(entry.submitBefore, lastSend) : entry.submitBefore
    entry.notBefore = soonest
    entry.submitAt = soonest < last ? pick(soonest, last) : soonest
  }

  /** What stops this look stops the others due now, most likely: they are drawn again too, and the next tick looks at the next one. */
  const lookedWithoutAnswer = (now: number, lastSend: number | undefined) => {
    metrics.count('hops.holds.not_sent')
    if (!blocked) log('HOPS node: a held message could not be sent yet (a read or a screen without an answer); it is looked at again inside its window')
    blocked = true
    for (const due of entries.values()) if (due.submitAt <= now) lookAgain(due, now, lastSend)
  }

  const tick = async (): Promise<number> => {
    if (running) return 0
    running = true
    try {
      if (!await readerCurrent()) return 0
      await restore()
      await readUnread()
      let sent = 0
      let passedOver = 0
      const lastSend = await params.lastSendHeight?.()
      // One send a block, so the height is read again before each, and what came due meanwhile is looked at too.
      for (;;) {
        const now = await params.height()
        // The rule of a restart: a height that passed unseen is drawn again, inside what is left of the window.
        if (params.redrawGapMs !== undefined && lastLook !== undefined && clock() - lastLook > params.redrawGapMs) {
          for (const entry of entries.values()) if (entry.submitAt <= now && now <= entry.submitBefore) entry.submitAt = pick(now, entry.submitBefore)
        }
        lastLook = clock()
        if (lastSend !== undefined && now <= lastSend) {
          for (const entry of entries.values()) {
            const low = Math.max(now, entry.notBefore)
            if (entry.submitAt > lastSend && low <= lastSend) entry.submitAt = pick(low, lastSend)
          }
        }
        // Of those due, the window that ends first.
        let entry: HeldEntry<T> | undefined
        for (const candidate of entries.values()) if (candidate.submitAt <= now && (!entry || candidate.submitBefore < entry.submitBefore)) entry = candidate
        if (!entry) return sent
        if (now > entry.submitBefore + HOLD_LATE_SEND_BLOCKS) {
          drop(entry)
          metrics.count('hops.holds.expired')
          continue
        }
        const stored = payloadOf(entry)
        if (stored === 'none') {
          drop(entry)
          metrics.count('hops.holds.unreadable')
          continue
        }
        if (stored === 'unknown') {
          metrics.count('hops.holds.read_failed')
          lookedWithoutAnswer(now, lastSend)
          return sent
        }
        try {
          const outcome = await params.submit(stored.payload)
          blocked = false
          if (outcome === 'dropped') {
            drop(entry)
            continue
          }
          forget(entry)
          ended(entry.id, { state: 'submitted', ...(outcome && typeof outcome.txHash === 'string' ? { txHash: outcome.txHash.toUpperCase() } : {}),
            ...(outcome && Number.isSafeInteger(outcome.height) ? { height: outcome.height } : {}) })
          sent++
          metrics.count('hops.holds.submitted')
        } catch (error) {
          if (error instanceof NothingSentForThisOneError) {
            metrics.count('hops.holds.not_sent')
            lookAgain(entry, now, lastSend)
            if (++passedOver >= HOLD_PASSED_OVER_PER_TICK) return sent
            continue
          }
          if (error instanceof NothingSentError) {
            lookedWithoutAnswer(now, lastSend)
            return sent
          }
          entry.attempts++
          const lateLimit = entry.submitBefore + HOLD_LATE_SEND_BLOCKS
          if (params.retryable?.(error) && entry.attempts < HOLD_MAX_ATTEMPTS && now < lateLimit) {
            entry.submitAt = entry.notBefore = retryHeight(now, lateLimit, lastSend)
            metrics.count('hops.holds.retried')
          } else {
            drop(entry)
            metrics.count('hops.holds.failed')
          }
        }
      }
    } finally {
      running = false
    }
  }

  /** Everything a new hold must pass, in one place: what `peek` answers and `add` then does. */
  const admit = (payload: T, now: number, maxBlocks: number, expiry: number | undefined, options: HoldOptions) => {
    const window = holdWindow(now, maxBlocks, expiry)
    if (!window) return undefined
    const id = idOf(payload)
    const existing = entries.get(id)
    if (existing) return { copyOf: existing.submitBefore, id }
    // Errata E-75, the recheck: stored before a restart and not read back yet (the reader is behind): the same message, and nothing writes over it. A read that fails says
    // nothing about the file, so it refuses as a write that fails would; a window that closed, or a file of no use, is written over.
    if (persist) {
      const read = readStored(fileOf(id))
      if (read === 'unknown') throw new Error('The hold store cannot be read')
      const stored = read === 'gone' || read === 'broken' ? undefined : read.stored
      if (stored?.v === FILE_VERSION && stored.scope === persist.scope && Number.isSafeInteger(stored.submit_before) && now <= stored.submit_before) return { copyOf: stored.submit_before as number, id }
    }
    const spends = params.spends?.(payload) ?? []
    if (spends.some(spend => spending.has(spend))) throw new HoldSpendHeldError()
    if (entries.size >= maxEntries) throw new HoldFullError('entries')
    if (params.diskLow?.()) throw new HoldFullError('disk')
    const unproven = options.proven === false
    if (unproven && unprovenEntries >= Math.floor(maxEntries / 2)) throw new HoldFullError('unproven')
    if (options.client !== undefined && quota.refusal(options.client)) throw new HoldFullError('client')
    let bytes: number
    let data: string | undefined
    if (persist) {
      data = JSON.stringify({ v: FILE_VERSION, scope: persist.scope, submit_before: window.high, payload: persist.encode(payload) })
      bytes = Buffer.byteLength(data)
    } else {
      bytes = params.sizeOf?.(payload) ?? 0
    }
    if (held + bytes > maxBytes) throw new HoldFullError('bytes')
    if (unproven && unprovenBytes + bytes > Math.floor(maxBytes / 2)) throw new HoldFullError('unproven')
    return { id, window, spends, unproven, bytes, data }
  }

  return {
    add(payload, now, maxBlocks, expiry, options = {}) {
      const admitted = admit(payload, now, maxBlocks, expiry, options)
      if (!admitted) return undefined
      if ('copyOf' in admitted) {
        metrics.count('hops.holds.duplicate')
        return { submitAfter: now, submitBefore: admitted.copyOf as number, duplicate: true }
      }
      const { id, window, spends, unproven, bytes, data } = admitted
      // On disk before the client hears `held`: a restart from here on keeps it.
      if (persist) writeAtomically(fileOf(id), data!)
      const release = options.client !== undefined ? quota.take(options.client) : undefined
      entries.set(id, { id, submitAt: pick(window.low, window.high), submitBefore: window.high, bytes, attempts: 0, notBefore: 0, spends, unproven, ...(release ? { release } : {}), ...(options.onDrop ? { onDrop: options.onDrop } : {}), ...(persist ? {} : { payload }) })
      for (const spend of spends) spending.set(spend, id)
      held += bytes
      if (unproven) {
        unprovenEntries++
        unprovenBytes += bytes
      }
      metrics.count('hops.holds.added')
      outcomes.delete(id)
      return { submitAfter: window.low, submitBefore: window.high }
    },
    statusToken(payload) {
      if (!params.identity && !persist) return undefined
      const id = idOf(payload)
      const key = keyOfStatus(true)
      return key ? `${id}${macOf(key, id).toString('hex')}` : undefined
    },
    status(token) {
      if (typeof token !== 'string' || !STATUS_TOKEN.test(token)) return undefined
      const key = keyOfStatus(false)
      if (!key) return undefined
      const id = token.slice(0, 32)
      if (!timingSafeEqual(Buffer.from(token.slice(32), 'hex'), macOf(key, id))) return undefined
      const entry = entries.get(id)
      if (entry) return { state: 'held', submitBefore: entry.submitBefore }
      const outcome = outcomes.get(id)
      if (outcome && clock() - outcome.at <= HOLD_OUTCOME_TTL_MS) return outcome.status
      if (persist) {
        // Stored before a restart and not read back yet (the reader is behind, or the file could not be read then): held, as `admit` reads it.
        const read = readStored(fileOf(id))
        const stored = read === 'gone' || read === 'broken' || read === 'unknown' ? undefined : read.stored
        if (stored?.v === FILE_VERSION && stored.scope === persist.scope && Number.isSafeInteger(stored.submit_before)) return { state: 'held', submitBefore: stored.submit_before }
      }
      return undefined
    },
    peek(payload, now, maxBlocks, expiry, options = {}) {
      const admitted = admit(payload, now, maxBlocks, expiry, options)
      return !admitted ? undefined : 'copyOf' in admitted ? 'copy' : 'new'
    },
    held(payload, now) {
      const id = idOf(payload)
      if (entries.has(id)) return { copy: true }
      if (persist) {
        // Stored before a restart and not read back yet: the same message, as `admit` reads it; a read that fails says nothing, so it may be one.
        const read = readStored(fileOf(id))
        if (read === 'unknown') return { copy: true }
        const stored = read === 'gone' || read === 'broken' ? undefined : read.stored
        if (stored?.v === FILE_VERSION && stored.scope === persist.scope && Number.isSafeInteger(stored.submit_before) && now <= stored.submit_before) return { copy: true }
      }
      const spends = (params.spends?.(payload) ?? []).filter(spend => spending.has(spend))
      return spends.length ? { spends } : undefined
    },
    tick,
    restore,
    size: () => entries.size,
    bytes: () => held,
    start() {
      if (timer) return
      restore().catch(error => log(`HOPS node: the held messages could not be read back yet (${error instanceof Error ? error.message : String(error)}); next tick`))
      timer = setInterval(() => { tick().catch(() => undefined) }, params.intervalMs ?? 3_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
