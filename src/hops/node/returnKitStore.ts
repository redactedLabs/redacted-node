import { createHash } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { isRecord } from '../primitives/bytes'
import { parseReturnKit, ReturnKit, returnKitJson, returnKitKey } from './returnKit'

/**
 * The return kits a node keeps (returnKit.ts). With `dir`, each kit is one file under the node's state directory (the directory 0700,
 * a file 0600, written whole and renamed into place), named by the hash of its account: a restart reads them back, each through the
 * same strict parser as a request, and drops a file that is not a kit of this deployment. Without `dir` (tests) the kits live in memory.
 *
 * A file dates its swap: it holds the order's expiry and the height the kit was taken at (the watcher's cadence and the kit's lifetime
 * run from it). So the directory is the node's alone, like the rest of its state (the operator guide: encrypt the disk); nothing in a
 * file says who sent the kit.
 *
 * - **One kit per account.** The same kit again is the same kit (`same`); any other kit for an account the store holds one for, under
 *   the same order or another, is not taken (`different`: the first one stays).
 * - **A kit leaves** when it is used or dropped by the watcher, or at `until`: the node's own lifetime for a kit (days), never past the
 *   order's expiry (`sweep`).
 * - **At most `maxKits`.** When the store is full a new kit takes the place of the oldest kit whose account never held a balance that
 *   was due (a swap that was never paid; dust does not count, anyone can send it); only when every kit it holds was funded does it
 *   take no more (`full`).
 *
 * Next to the kit the file keeps what the watcher has to remember across a restart: until when the kit is kept, whether its account
 * was ever funded, how often the node's screening refused its coins in the current day of blocks (each refusal writes on the screening
 * record, so the count is bounded per kit and day) and the last outcome in one word (why a return was not made).
 */
export const DEFAULT_MAX_RETURN_KITS = 2_000
/** A directory is never read past this many files, whatever the setting was when they were written. */
const MAX_FILES = 100_000
/** A kit with four slots and an owner's signature (C2) is about 14 KB. */
const MAX_FILE_BYTES = 32_768
/** 2: one kit per account (the file's name), `until`, `funded` and the attempts' day. A file of version 1 is dropped at the read-back. */
const FILE_VERSION = 2
const FILE_NAME = /^[0-9a-f]{64}\.json$/
const OUTCOME = /^[A-Za-z0-9_.:-]{1,64}$/

export type StoredKit = {
  kit: ReturnKit
  addedHeight: number
  /** The last height the kit is kept at: the node's lifetime for it, at most the order's expiry. */
  until: number
  /** The account held a balance that was due at some look (the watcher's word). */
  funded: boolean
  /** Refused screenings in the day of blocks `attemptsDay` (the watcher refills them with each new day). */
  attempts: number
  attemptsDay?: number
  last?: string
}

export type ReturnKitStore = {
  get(key: string): StoredKit | undefined
  /**
   * Takes a kit at `height`, kept until `until`. Throws when the kit cannot be written: a kit that would not survive a restart is not
   * accepted. `evicted`: a never-funded kit made room.
   */
  add(kit: ReturnKit, height: number, until: number): 'added' | 'evicted' | 'same' | 'different' | 'full'
  /** C2: puts `kit` in the place of the account's kit (written over in one rename; the watcher's notes start afresh). Throws as `add`. */
  replace(kit: ReturnKit, height: number, until: number): void
  remove(key: string): void
  /** Remembers what the watcher learned of the kit (kept in memory when the file cannot be written). */
  note(key: string, update: { attempts?: number; attemptsDay?: number; last?: string; funded?: boolean }): void
  /** Drops every kit that is past its `until` at `height`; how many. */
  sweep(height: number): number
  list(): StoredKit[]
  size(): number
}

/** Two kits are the same when their wire forms are, field for field. */
export const sameKit = (left: ReturnKit, right: ReturnKit): boolean => JSON.stringify(returnKitJson(left)) === JSON.stringify(returnKitJson(right))

export const createReturnKitStore = (params: {
  dir?: string
  /** `<chain id>/<proxy>`: a file of another deployment is not this node's kit. */
  scope: string
  prefix: string
  maxKits?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): ReturnKitStore => {
  const metrics = params.metrics ?? noRelayMetrics
  const maxKits = params.maxKits ?? DEFAULT_MAX_RETURN_KITS
  if (!Number.isSafeInteger(maxKits) || maxKits < 1 || maxKits > MAX_FILES) throw new Error('Invalid return kit store bounds')
  const kits = new Map<string, StoredKit>()
  const nameOf = (key: string) => `${createHash('sha256').update(`${params.scope}\n${key}`).digest('hex')}.json`
  const fileOf = (key: string) => join(params.dir!, nameOf(key))
  const removeFile = (file: string) => {
    try {
      rmSync(file, { force: true })
    } catch (_error) {
      // The file stays until the next restart, which reads it back: a kit past its time or whose slots are used leaves there.
      metrics.count('hops.return_kits.remove_failed')
    }
  }
  const write = (key: string, entry: StoredKit) => {
    if (!params.dir) return
    const file = fileOf(key)
    const temporary = `${file}.tmp`
    try {
      const descriptor = openSync(temporary, 'w', 0o600)
      try {
        writeFileSync(descriptor, JSON.stringify({ v: FILE_VERSION, scope: params.scope, kit: returnKitJson(entry.kit), added_height: entry.addedHeight, until: entry.until,
          funded: entry.funded, attempts: entry.attempts, ...(entry.attemptsDay !== undefined ? { attempts_day: entry.attemptsDay } : {}), ...(entry.last !== undefined ? { last: entry.last } : {}) }))
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
      renameSync(temporary, file)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
  }
  const height = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  const read = (name: string): StoredKit | undefined => {
    try {
      const text = readFileSync(join(params.dir!, name), 'utf8')
      if (Buffer.byteLength(text) > MAX_FILE_BYTES) return undefined
      const stored = JSON.parse(text) as unknown
      if (!isRecord(stored) || stored.v !== FILE_VERSION || stored.scope !== params.scope) return undefined
      const kit = parseReturnKit(stored.kit, params.prefix)
      const { added_height: addedHeight, until, funded, attempts, attempts_day: attemptsDay, last } = stored
      if (!kit || nameOf(returnKitKey(kit)) !== name || !height(addedHeight) || !height(until) || until > kit.orderExpiryHeight || typeof funded !== 'boolean' ||
          !height(attempts) || attempts > 1_000_000 || (attemptsDay !== undefined && !height(attemptsDay)) ||
          (last !== undefined && (typeof last !== 'string' || !OUTCOME.test(last)))) return undefined
      return { kit, addedHeight, until, funded, attempts, ...(attemptsDay !== undefined ? { attemptsDay: attemptsDay as number } : {}), ...(last !== undefined ? { last: last as string } : {}) }
    } catch (_error) {
      return undefined
    }
  }
  if (params.dir) {
    mkdirSync(params.dir, { recursive: true, mode: 0o700 })
    // A directory that was there already keeps the mode it had: the node's alone, whoever made it.
    chmodSync(params.dir, 0o700)
    let dropped = 0
    let files = 0
    for (const name of readdirSync(params.dir)) {
      if (name.endsWith('.tmp')) { removeFile(join(params.dir, name)); continue }
      if (!FILE_NAME.test(name) || ++files > MAX_FILES) continue
      const entry = read(name)
      if (!entry) {
        removeFile(join(params.dir, name))
        dropped++
        continue
      }
      kits.set(returnKitKey(entry.kit), entry)
    }
    if (dropped) metrics.count('hops.return_kits.unreadable', dropped)
    if (kits.size || dropped) params.log?.(`HOPS node: ${kits.size} return kit(s) read back after the restart${dropped ? `, ${dropped} file(s) dropped (not a kit of this deployment, or not readable)` : ''}`)
  }
  metrics.gauge('hops.return_kits.kept', () => kits.size)
  let warnedWrite = -Infinity
  const forget = (key: string) => {
    if (!kits.delete(key)) return
    if (params.dir) removeFile(fileOf(key))
  }
  return {
    get: key => kits.get(key),
    add(kit, at, until) {
      const key = returnKitKey(kit)
      const existing = kits.get(key)
      if (existing) return sameKit(existing.kit, kit) ? 'same' : 'different'
      // Full: the oldest kit of a swap that was never paid makes room; a store of funded kits takes no more.
      let oldest: StoredKit | undefined
      if (kits.size >= maxKits) {
        for (const entry of kits.values()) if (!entry.funded && (!oldest || entry.addedHeight < oldest.addedHeight)) oldest = entry
        if (!oldest) return 'full'
      }
      const entry: StoredKit = { kit, addedHeight: at, until: Math.min(until, kit.orderExpiryHeight), funded: false, attempts: 0 }
      write(key, entry)
      if (oldest) {
        forget(returnKitKey(oldest.kit))
        metrics.count('hops.return_kits.evicted')
      }
      kits.set(key, entry)
      return oldest ? 'evicted' : 'added'
    },
    replace(kit, at, until) {
      const key = returnKitKey(kit)
      const entry: StoredKit = { kit, addedHeight: at, until: Math.min(until, kit.orderExpiryHeight), funded: kits.get(key)?.funded ?? false, attempts: 0 }
      write(key, entry)
      kits.set(key, entry)
    },
    remove: forget,
    note(key, update) {
      const entry = kits.get(key)
      if (!entry) return
      if (update.attempts !== undefined) entry.attempts = update.attempts
      if (update.attemptsDay !== undefined) entry.attemptsDay = update.attemptsDay
      if (update.funded !== undefined) entry.funded = update.funded
      if (update.last !== undefined && OUTCOME.test(update.last)) entry.last = update.last
      try {
        write(key, entry)
      } catch (_error) {
        metrics.count('hops.return_kits.write_failed')
        if (Date.now() - warnedWrite >= 3_600_000) {
          warnedWrite = Date.now()
          params.log?.('HOPS node: a return kit\'s file could not be written; its state is kept in memory meanwhile')
        }
      }
    },
    sweep(at) {
      let expired = 0
      for (const [key, entry] of [...kits]) {
        if (entry.until >= at) continue
        forget(key)
        expired++
      }
      if (expired) metrics.count('hops.return_kits.expired', expired)
      return expired
    },
    list: () => [...kits.values()],
    size: () => kits.size,
  }
}
