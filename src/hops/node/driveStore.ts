import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, futimesSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { isHex32, isRecord } from '../primitives/bytes'
import { isAccountAddress } from '../../v2/node/contract'
import { DrivePlan, drivePlanJson, EscrowOrder, escrowOrderJson, MAX_PACKAGE_BYTES, MAX_PLAN_ENTRIES, parseDrivePlanJson, parseEscrowOrder } from './driveEnvelope'
import { openAtRest, sealAtRest } from './driveSeal'

/**
 * The driver packages a node keeps (Stage B; docs/hops-node.md "Drive"), each until the driver loop removes it: at its expiry, once
 * nothing of its vault is left to pay home (drive.ts). The store itself drops nothing by height.
 *
 * **Encrypted at rest.** A package holds a vault's spend key, so no file of this store has it in clear: each package is one file,
 * `HOPSDRIVE1 ‖ nonce ‖ AES-256-GCM(store key, record) ‖ tag`, bound to its own name (a file copied over another does not open). The
 * store key is the node's own (driveSeal.ts), not the key packages are sealed to on their way in. A file is written whole and renamed
 * into place, mode 0600, its times set to 0 so that a copy of the directory does not date a swap, under a name that is the hash of the
 * deployment and the package's fingerprint. What this protects: a copy of the packages without the key file (a backup, a disk image of
 * the directory alone). Whoever reads the whole state directory of a running node reads the key too.
 *
 * **In memory as on disk.** The package line itself (the text with the spend key) is sealed once more on its own, under the same store key
 * and bound to its file's name, when the package is taken (`seal`), and that sealed form is all the store keeps of it: in the record on
 * disk, and in this process's memory for the package's whole life. It is opened only for the length of one call of the prover
 * (`withPackage`), into a buffer that is wiped when the call has ended. A record is written and read back without the package ever being
 * in clear. (The store key is in the same memory: this keeps the spend key out of a core file's or a swap area's plain text and out of a
 * heap that is read for anything else, not from whoever reads the whole process.)
 *
 * **Restart.** A start reads every file back, opens it and checks it through the same strict parser as a request. The store deletes no
 * file it did not write in this run (but a `.tmp` of a write that died). A file that does not open (another store key) is left where it
 * is and counted: the node cannot tell whose it is, and an operator who put the wrong key file in place gets the packages back with the
 * right one. A file that opens under the key and is not a record this build reads (another build's form, after a rollback or an upgrade;
 * another deployment's; one a bug wrote) is left and counted too: it may be a package with a note still to pay, and the build that
 * wrote it reads it again. Neither is driven. What this build writes it can read back: a record beyond the reader's bounds is not written.
 *
 * **What a record keeps** next to the sealed package and the envelope's plan and expiry: the fingerprint (vault-core's, the only name of a package in a log), whether the node
 * is its driver or its standby, the homes its notes pay, the vault it is of (its headers' `Hd`: one vault is kept once), and per note what was done, so that nothing is submitted twice across a
 * restart: the plan's time the note took, whether its `withdraw` was sent, and, while a proof of it may still be on its way, the height
 * that `withdraw` expires at. Nothing about who sent the package is kept.
 */
export const DEFAULT_MAX_DRIVE_PACKAGES = 200
const MAGIC = Buffer.from('HOPSDRIVE1')
const MAX_FILES = 10_000
const MAX_FILE_BYTES = 262_144
/** A package's note records, and its redirect records, at most: what the reader takes, so what the loop adds and the writer writes at most. */
export const MAX_NOTE_RECORDS = 256
/** 2: the package sealed on its own inside the record (1 held it in the record's clear text; no node ran that form). */
const FILE_VERSION = 2
const FILE_NAME = /^[0-9a-f]{64}\.pkg$/
const OUTCOME = /^[A-Za-z0-9_.:-]{1,64}$/
/** `<the vault's notes spent>/<what the payout queue has paid the escrow>`. */
const SWAP_MARK = /^\d{1,6}\/\d{1,39}$/

export type DriveNoteRecord = {
  /**
   * The earliest height the plan gives this note (0: at once), and the plan entry it took, if one. For an entry with `after_blocks` this is the
   * note's admission height plus the offset: computed once, when the node first sees the note admitted, and kept.
   */
  notBefore: number
  entry?: number
  /**
   * The note's admission height: the height of its leaf in the notes feed (the same on every node that reads the chain). What a relative
   * plan's offsets, and a standby's `standby_after_blocks`, count from.
   */
  admitted?: number
  /**
   * The note's number among the vault's notes that take their time from the plan's entries without a hint, in leaf order from 0 (a note a
   * hint names, and the rest of a note paid in part, have none): which entry it takes, and which one a note beyond the plan's entries takes again.
   */
  seq?: number
  /** `waiting`: not paid by this node yet; `sent`: its `withdraw` is in a block; `done`: the chain shows the note spent. */
  state: 'waiting' | 'sent' | 'done'
  /**
   * A `withdraw` of this note was started and expires at this height. Until the chain is past it, or shows the note spent, no other is
   * made: a transaction that may have gone out can still land.
   */
  openUntil?: number
  txHash?: string
  sentHeight?: number
  /**
   * This note was paid in part (it is above what one payment may carry): the commitment of the note its rest stays in. That note is found by
   * the next looks and is due at once: it is the rest of a note whose time has come, and takes no entry of the plan.
   */
  change?: string
}

export type DriveRedirectRecord = {
  /** `waiting`: not redirected by this node yet; `sent`: its `queue_redirect_home` is in a block. */
  state: 'waiting' | 'sent'
  /** A redirect was started; until the chain is past this height no other is made. */
  openUntil?: number
  txHash?: string
  sentHeight?: number
}

export type DrivePackage = {
  fingerprint: string
  /** SHA-256 of the package line (hex): the same package again is known by it before the prover is asked. */
  lineHash: string
  /**
   * The package line, sealed under the store key and bound to this package's file: the only form in which the store holds it, here as on
   * disk (`DriveStore.seal` makes it, `DriveStore.withPackage` opens it for one call).
   */
  sealed: Buffer
  /** The envelope's plan and expiry. */
  envelope: DrivePlan
  role: 'driver' | 'standby'
  standbyAfterHeight: number
  /** The homes the package's generations pay (one, the escrow's address, for an escrow package). */
  homes: string[]
  /**
   * The vault the package is of: the `Hd` of each of its generations' headers (the prover's word). One vault is kept once: a second package
   * with one of these (the same vault with another standby height, or a file a holder made up under its header) is not taken.
   */
  vault: string[]
  addedHeight: number
  /** By the note's commitment. */
  notes: Record<string, DriveNoteRecord>
  /**
   * For a home that is a swap escrow: its factory and order (the package's own, as the prover read them), whether the escrow is known
   * to exist, and the transactions this node sent for it. Of the last `swap {}` it sent: its height (`swapHeight`), what had been paid
   * into the escrow by then (`swapMark`: the vault's notes spent and what the payout queue has paid the escrow), and how many swaps in a
   * row were sent with nothing new paid in between (`swapReturns`: the RUNE came back, THORChain refunded the swap), which sets the
   * wait before the next.
   */
  escrow?: { factory: string; order: EscrowOrder; created: boolean; creates: number; swaps: number; swapHeight?: number; swapMark?: string; swapReturns: number }
  /** By the queue item's id: the redirects home this node sent for payouts of the vault that were not on their way there. */
  redirects: Record<string, DriveRedirectRecord>
  /** The last outcome in one word (why nothing was done). */
  last?: string
}

export type DriveStore = {
  get(fingerprint: string): DrivePackage | undefined
  byLine(lineHash: string): DrivePackage | undefined
  /** The package kept of the vault that one of these `Hd` is of, if any. */
  byVault(vault: readonly string[]): DrivePackage | undefined
  /** Takes a package. Throws when it cannot be written: a package that would not survive a restart is not accepted. */
  add(entry: DrivePackage): 'added' | 'exists' | 'full'
  /** Writes a package's record again after a change to it. Throws when it cannot be written. */
  save(fingerprint: string): void
  remove(fingerprint: string): void
  list(): DrivePackage[]
  size(): number
  full(): boolean
  /** A package line sealed for the package of this fingerprint (`DrivePackage.sealed`). The caller wipes its `line`. */
  seal(fingerprint: string, line: Uint8Array): Buffer
  /**
   * Opens a package's line for one use (a call of the prover): into a buffer that is wiped when `use` has ended, however it ends. Throws when
   * the sealed form does not open (it was made for another package, or under another key).
   */
  withPackage<T>(entry: Pick<DrivePackage, 'fingerprint' | 'sealed'>, use: (line: Buffer) => Promise<T>): Promise<T>
}

const u53 = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const noteJson = (note: DriveNoteRecord): Record<string, unknown> => ({
  not_before: note.notBefore, ...(note.entry !== undefined ? { entry: note.entry } : {}), ...(note.admitted !== undefined ? { admitted: note.admitted } : {}),
  ...(note.seq !== undefined ? { seq: note.seq } : {}), state: note.state,
  ...(note.openUntil !== undefined ? { open_until: note.openUntil } : {}), ...(note.txHash !== undefined ? { tx_hash: note.txHash } : {}),
  ...(note.sentHeight !== undefined ? { sent_height: note.sentHeight } : {}), ...(note.change !== undefined ? { change: note.change } : {}),
})
const redirectJson = (record: DriveRedirectRecord): Record<string, unknown> => ({
  state: record.state, ...(record.openUntil !== undefined ? { open_until: record.openUntil } : {}), ...(record.txHash !== undefined ? { tx_hash: record.txHash } : {}),
  ...(record.sentHeight !== undefined ? { sent_height: record.sentHeight } : {}),
})
const parseRedirect = (value: unknown): DriveRedirectRecord | undefined => {
  if (!isRecord(value) || Object.keys(value).some(key => !['state', 'open_until', 'tx_hash', 'sent_height'].includes(key))) return undefined
  const { state, open_until: openUntil, tx_hash: txHash, sent_height: sentHeight } = value
  if ((state !== 'waiting' && state !== 'sent') || (openUntil !== undefined && !u53(openUntil)) || (txHash !== undefined && (typeof txHash !== 'string' || !/^[0-9A-F]{64}$/.test(txHash))) ||
      (sentHeight !== undefined && !u53(sentHeight))) return undefined
  return { state, ...(openUntil !== undefined ? { openUntil: openUntil as number } : {}), ...(txHash !== undefined ? { txHash: txHash as string } : {}),
    ...(sentHeight !== undefined ? { sentHeight: sentHeight as number } : {}) }
}
const parseNote = (value: unknown): DriveNoteRecord | undefined => {
  if (!isRecord(value) || Object.keys(value).some(key => !['not_before', 'entry', 'admitted', 'seq', 'state', 'open_until', 'tx_hash', 'sent_height', 'change'].includes(key))) return undefined
  const { not_before: notBefore, entry, admitted, seq, state, open_until: openUntil, tx_hash: txHash, sent_height: sentHeight, change } = value
  if (!u53(notBefore) || (entry !== undefined && (!u53(entry) || entry >= MAX_PLAN_ENTRIES)) || (state !== 'waiting' && state !== 'sent' && state !== 'done') ||
      (openUntil !== undefined && !u53(openUntil)) || (txHash !== undefined && (typeof txHash !== 'string' || !/^[0-9A-F]{64}$/.test(txHash))) ||
      (sentHeight !== undefined && !u53(sentHeight)) || (change !== undefined && !isHex32(change)) || (admitted !== undefined && !u53(admitted)) ||
      (seq !== undefined && (!u53(seq) || seq >= MAX_NOTE_RECORDS))) return undefined
  return { notBefore, ...(entry !== undefined ? { entry: entry as number } : {}), ...(admitted !== undefined ? { admitted: admitted as number } : {}),
    ...(seq !== undefined ? { seq: seq as number } : {}), state, ...(openUntil !== undefined ? { openUntil: openUntil as number } : {}),
    ...(txHash !== undefined ? { txHash: txHash as string } : {}), ...(sentHeight !== undefined ? { sentHeight: sentHeight as number } : {}),
    ...(change !== undefined ? { change: change as string } : {}) }
}

export const lineHashOf = (packageLine: Uint8Array): string => createHash('sha256').update('redacted/hops/drive/line/v1\n').update(packageLine).digest('hex')

export const createDriveStore = (params: {
  dir?: string
  /** The node's own key of this store (driveSeal.ts `storeKey`). */
  key: Uint8Array
  /** `<chain id>/<proxy>`: a file of another deployment is not this node's package. */
  scope: string
  prefix: string
  maxPackages?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): DriveStore => {
  const metrics = params.metrics ?? noRelayMetrics
  const maxPackages = params.maxPackages ?? DEFAULT_MAX_DRIVE_PACKAGES
  if (!Number.isSafeInteger(maxPackages) || maxPackages < 1 || maxPackages > MAX_FILES) throw new Error('Invalid drive store bounds')
  if (params.key.length !== 32) throw new Error('Invalid drive store key')
  const packages = new Map<string, DrivePackage>()
  const lines = new Map<string, string>()
  /** By a header's `Hd`: the package kept of that vault. */
  const vaults = new Map<string, string>()
  const index = (entry: DrivePackage) => {
    packages.set(entry.fingerprint, entry)
    lines.set(entry.lineHash, entry.fingerprint)
    // The first package of a vault keeps it (two files read back for one vault, which `add` never lets in).
    for (const hd of entry.vault) if (!vaults.has(hd)) vaults.set(hd, entry.fingerprint)
  }
  const nameOf = (fingerprint: string) => `${createHash('sha256').update(`${params.scope}\n${fingerprint}`).digest('hex')}.pkg`
  const fileOf = (fingerprint: string) => join(params.dir!, nameOf(fingerprint))
  const aadOf = (name: string) => Buffer.concat([MAGIC, Buffer.from(name)])
  /** The additional data of a package line's own seal: another purpose than the record's, the same file. */
  const lineAadOf = (name: string) => Buffer.concat([MAGIC, Buffer.from('/package/'), Buffer.from(name)])
  /** The line a sealed form holds, in a buffer of the caller's to wipe; undefined when it does not open for this fingerprint. */
  const openLine = (fingerprint: string, sealed: Uint8Array): Buffer | undefined => openAtRest(params.key, sealed, lineAadOf(nameOf(fingerprint)))
  const removeFile = (file: string) => {
    try {
      rmSync(file, { force: true })
    } catch (_error) {
      // The file stays until the next start, which reads it back and drops it at its expiry.
      metrics.count('hops.drive.store.remove_failed')
    }
  }
  const encode = (entry: DrivePackage): Buffer => Buffer.from(JSON.stringify({
    v: FILE_VERSION, scope: params.scope, fingerprint: entry.fingerprint, line_hash: entry.lineHash, package: entry.sealed.toString('base64'), ...drivePlanJson(entry.envelope), role: entry.role,
    standby_after_height: entry.standbyAfterHeight, homes: entry.homes, vault: entry.vault, added_height: entry.addedHeight,
    notes: Object.fromEntries(Object.entries(entry.notes).map(([cm, note]) => [cm, noteJson(note)])),
    redirects: Object.fromEntries(Object.entries(entry.redirects).map(([id, record]) => [id, redirectJson(record)])),
    ...(entry.escrow ? { escrow: { factory: entry.escrow.factory, order: escrowOrderJson(entry.escrow.order), created: entry.escrow.created, creates: entry.escrow.creates,
      swaps: entry.escrow.swaps, ...(entry.escrow.swapHeight !== undefined ? { swap_height: entry.escrow.swapHeight } : {}),
      ...(entry.escrow.swapMark !== undefined ? { swap_mark: entry.escrow.swapMark } : {}), swap_returns: entry.escrow.swapReturns } } : {}),
    ...(entry.last !== undefined ? { last: entry.last } : {}),
  }))
  const write = (entry: DrivePackage) => {
    if (!params.dir) return
    const name = nameOf(entry.fingerprint)
    const file = join(params.dir, name)
    const temporary = `${file}.tmp`
    // Never a record its own reader would not take (it would be a package lost at the next start).
    if (Object.keys(entry.notes).length > MAX_NOTE_RECORDS || Object.keys(entry.redirects).length > MAX_NOTE_RECORDS) throw new Error('A driver package\'s record is beyond the store\'s bounds')
    const record = encode(entry)
    try {
      if (MAGIC.length + record.length + 28 > MAX_FILE_BYTES) throw new Error('A driver package\'s record is beyond the store\'s bounds')
      const descriptor = openSync(temporary, 'w', 0o600)
      try {
        writeFileSync(descriptor, Buffer.concat([MAGIC, sealAtRest(params.key, record, aadOf(name))]))
        futimesSync(descriptor, 0, 0)
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
      renameSync(temporary, file)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    } finally {
      record.fill(0)
    }
  }
  /** A file's record: the package, `unopened` for a file this key does not open, undefined for one that opens and is no record this build reads. */
  const read = (name: string): DrivePackage | 'unopened' | undefined => {
    let plain: Buffer | undefined
    try {
      const file = join(params.dir!, name)
      if (statSync(file).size > MAX_FILE_BYTES) return 'unopened'
      const bytes = readFileSync(file)
      if (bytes.length < MAGIC.length || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) return 'unopened'
      plain = openAtRest(params.key, bytes.subarray(MAGIC.length), aadOf(name))
      if (!plain) return 'unopened'
      const stored = JSON.parse(plain.toString('utf8')) as unknown
      if (!isRecord(stored) || stored.v !== FILE_VERSION || stored.scope !== params.scope) return undefined
      const { fingerprint, line_hash: lineHash, package: sealedText, role, standby_after_height: standbyAfterHeight, homes, vault, added_height: addedHeight, notes, redirects, escrow, last } = stored
      const envelope = parseDrivePlanJson(stored)
      if (!envelope || typeof fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(fingerprint) || nameOf(fingerprint) !== name || !isHex32(lineHash) ||
          typeof sealedText !== 'string' || sealedText.length > 2 * MAX_PACKAGE_BYTES || !/^[A-Za-z0-9+/]+={0,2}$/.test(sealedText) || (role !== 'driver' && role !== 'standby') ||
          !u53(standbyAfterHeight) || !Array.isArray(homes) || homes.length < 1 || homes.length > 16 || !homes.every(home => typeof home === 'string' && home.length <= 128) ||
          !Array.isArray(vault) || vault.length < 1 || vault.length > 16 || !vault.every(isHex32) || !u53(addedHeight) || !isRecord(notes) || Object.keys(notes).length > MAX_NOTE_RECORDS || !isRecord(redirects) || Object.keys(redirects).length > MAX_NOTE_RECORDS || (last !== undefined && (typeof last !== 'string' || !OUTCOME.test(last)))) return undefined
      const parsedNotes: Record<string, DriveNoteRecord> = {}
      for (const [cm, value] of Object.entries(notes)) {
        const note = parseNote(value)
        if (!isHex32(cm) || !note) return undefined
        parsedNotes[cm] = note
      }
      const parsedRedirects: Record<string, DriveRedirectRecord> = {}
      for (const [id, value] of Object.entries(redirects)) {
        const record = parseRedirect(value)
        if (!/^(0|[1-9]\d{0,15})$/.test(id) || !record) return undefined
        parsedRedirects[id] = record
      }
      let parsedEscrow: DrivePackage['escrow']
      if (escrow !== undefined) {
        const order = isRecord(escrow) ? parseEscrowOrder(escrow.order) : undefined
        if (!isRecord(escrow) || !order || !isAccountAddress(escrow.factory, params.prefix) || typeof escrow.created !== 'boolean' || !u53(escrow.creates) || !u53(escrow.swaps) ||
            (escrow.swap_height !== undefined && !u53(escrow.swap_height)) || (escrow.swap_mark !== undefined && (typeof escrow.swap_mark !== 'string' || !SWAP_MARK.test(escrow.swap_mark))) ||
            (escrow.swap_returns !== undefined && (!u53(escrow.swap_returns) || escrow.swap_returns > 64))) return undefined
        parsedEscrow = { factory: escrow.factory, order, created: escrow.created, creates: escrow.creates, swaps: escrow.swaps,
          ...(escrow.swap_height !== undefined ? { swapHeight: escrow.swap_height as number } : {}), ...(escrow.swap_mark !== undefined ? { swapMark: escrow.swap_mark as string } : {}),
          swapReturns: (escrow.swap_returns as number | undefined) ?? 0 }
      }
      // The package's own seal must open for this file and hold the line the record names: a record whose package cannot be used is no package.
      const sealed = Buffer.from(sealedText, 'base64')
      const line = openLine(fingerprint, sealed)
      const intact = line !== undefined && lineHashOf(line) === lineHash
      line?.fill(0)
      if (!intact) return undefined
      return {
        fingerprint, lineHash, sealed, envelope, role, standbyAfterHeight, homes: homes as string[], vault: vault as string[], addedHeight, notes: parsedNotes, redirects: parsedRedirects,
        ...(parsedEscrow ? { escrow: parsedEscrow } : {}),
        ...(last !== undefined ? { last: last as string } : {}),
      }
    } catch (_error) {
      return 'unopened'
    } finally {
      plain?.fill(0)
    }
  }
  if (params.dir) {
    mkdirSync(params.dir, { recursive: true, mode: 0o700 })
    let unreadable = 0
    let unopened = 0
    let files = 0
    for (const name of readdirSync(params.dir)) {
      if (name.endsWith('.tmp')) { removeFile(join(params.dir, name)); continue }
      if (!FILE_NAME.test(name) || ++files > MAX_FILES) continue
      const entry = read(name)
      if (entry === 'unopened') { unopened++; continue }
      // It opens under this node's key and is no record this build reads: left where it is. It may be a package with a note still to pay.
      if (!entry) { unreadable++; continue }
      index(entry)
    }
    if (unreadable) metrics.count('hops.drive.store.unreadable', unreadable)
    if (unopened) metrics.count('hops.drive.store.unopened', unopened)
    if (packages.size || unreadable || unopened) {
      params.log?.(`HOPS node: ${packages.size} driver package(s) read back after the restart${unreadable
        ? `, ${unreadable} file(s) left alone that open under this node's store key and are no record this build reads (another build's or another deployment's; they are not driven)` : ''}${unopened
        ? `, ${unopened} file(s) left alone that this node's store key does not open (another key file is in place; they are not driven)` : ''}`)
    }
  }
  metrics.gauge('hops.drive.kept', () => packages.size)
  const forget = (fingerprint: string) => {
    const entry = packages.get(fingerprint)
    if (!entry) return
    packages.delete(fingerprint)
    lines.delete(entry.lineHash)
    for (const hd of entry.vault) if (vaults.get(hd) === fingerprint) vaults.delete(hd)
    if (params.dir) removeFile(fileOf(fingerprint))
  }
  return {
    get: fingerprint => packages.get(fingerprint),
    byLine: lineHash => { const fingerprint = lines.get(lineHash); return fingerprint === undefined ? undefined : packages.get(fingerprint) },
    byVault: vault => { for (const hd of vault) { const fingerprint = vaults.get(hd); if (fingerprint !== undefined) return packages.get(fingerprint) } return undefined },
    add(entry) {
      if (packages.has(entry.fingerprint) || lines.has(entry.lineHash) || entry.vault.some(hd => vaults.has(hd))) return 'exists'
      if (packages.size >= maxPackages) return 'full'
      write(entry)
      index(entry)
      return 'added'
    },
    save(fingerprint) {
      const entry = packages.get(fingerprint)
      if (entry) write(entry)
    },
    remove: forget,
    list: () => [...packages.values()],
    size: () => packages.size,
    full: () => packages.size >= maxPackages,
    seal: (fingerprint, line) => sealAtRest(params.key, line, lineAadOf(nameOf(fingerprint))),
    async withPackage(entry, use) {
      const line = openLine(entry.fingerprint, entry.sealed)
      if (!line) throw new Error('A driver package\'s sealed line does not open')
      try {
        return await use(line)
      } finally {
        line.fill(0)
      }
    },
  }
}
