import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { equalBytes, fromBase64, fromHex, isHex32, isRecord, toBase64, toHex } from '../primitives/bytes'
import { sha256 } from '../primitives/hash'
import { HttpAnswer } from './attest'

/**
 * The opaque blob store (spec §8.3 `PUT/GET /blob/{id}`, §3.4, §3.14), an opt-in role. It keeps only blobs that are
 * already sealed by the client (AES-256-GCM-SIV) and never sees a key:
 *
 * - **pairing blobs** (`HOPSPAIR1 ‖ nonce ‖ ciphertext`): `id = SHA-256(blob)`, immutable, kept 600 seconds and read once: the first
 *   `GET` that serves one deletes it (FU-N13, the link code of F8: the new device reads it once and seals its own device blob; a code
 *   shown again, or copied, finds nothing here after that);
 * - **state blobs** (`HOPSSTATE1 ‖ u64(version) ‖ nonce ‖ ciphertext`): `id = SHA-256(token)`, written only with the
 *   `token` and a `version` higher than the stored one (and equal to the blob's own), kept 400 days from the last write (a new one 30
 *   days until it is read or written again, REVIEW4-node M2 below).
 *
 * At most 64 KB each. Nothing about who wrote or read a blob is kept (no logs, rule N1); the store is bounded in count and
 * bytes.
 *
 * Errata E-94 (F1, release C): the account-access blobs are state blobs. The device key `d`, sealed under the account secret and the
 * password, is a `HOPSSTATE1` blob padded to the state blob's smallest size (8,192 bytes of content), under `id = SHA-256(token)` with the
 * account's own token, so a node cannot tell it from a state blob. The client writes it to several nodes and reads it from any. Reads are
 * limited per blob (`readsPerIdPerHour`, `HOPS_BLOB_READS_PER_ID_PER_HOUR`, 60 by default: an account's devices on a sign-in) and per client
 * in the router (`HOPS_BLOB_READS_PER_CLIENT_PER_MINUTE`), so a copied id buys no bulk download; a write needs the account's token
 * and a higher version. A read over the limit is `429 BUSY` (`kind: blob_reads`), with Retry-After; nothing names the client. The per-blob
 * limit counts every reader, so whoever knows an id can use up its reads here for up to an hour (VERIFY2 reviewer 2 L5, documented, kept):
 * the id is the hash of the account's own token, never on chain, and the client reads the copy it wrote to another node meanwhile.
 *
 * REVIEW-node M2: the client derives the device-key blob's token per blob node (vault-core `devkey::node_token`: HKDF-SHA-512 over the
 * account secret, the deployment and the node's operator address), so the token one node sees is no write token anywhere else, and the ids
 * of one account at two nodes are unlinkable. And a write may raise a state blob's version only so far: any version up to
 * MAX_FREE_STATE_VERSION (2^40) + MAX_STATE_VERSION_STEP as before, far above every honest one (a client's counter, the highest it saw plus one; the SDK's resume copy,
 * Unix seconds), and above it at most MAX_STATE_VERSION_STEP (2^20) over the stored one. So whoever holds a token can never lock a blob at
 * the top version (2^53 - 1 is some 8.6 billion writes away), and the client's repair at the highest version plus one is always taken.
 *
 * REVIEW4-node M2 (the store filled with blobs of random tokens): anyone can make a state blob with a token of its own, so before this a
 * few minutes of writes filled the 1 GiB / 100,000 entries, and an account's new device-key blob got 507 for 400 days. Now:
 *
 * - a new state blob is on probation: kept STATE_PROBATION_TTL_MS (30 days) unless it is read (`GET`) or written again, then 400 days
 *   from its last write. The client reads every blob back right after it writes it (and reads its device-key blob at each sign-in), so an
 *   honest blob leaves probation within seconds;
 * - when the store is full, a new blob (or a re-write that grows) takes the room of the blobs still on probation, oldest first, never one
 *   younger than PROBATION_GRACE_MS (10 minutes: room for the client's read-back); a blob that was read or written again is never taken.
 *   Only when no such blob is left is it 507;
 * - a re-write that grows the store may use an eighth of `maxBytes` beyond it (no more: a holder of many tokens cannot grow every tiny
 *   blob it has to 64 KB without bound);
 * - the router counts every new id against a daily allowance per client and per IPv6 /48 (`create`, `HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY`,
 *   `HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY`), so whoever reads its own blobs back to keep them needs many networks and days to fill a
 *   store; the bounds themselves are the operator's (`HOPS_BLOB_MAX_MB`, `HOPS_BLOB_MAX_ENTRIES`).
 *
 * The store counts a blob by its stored (base64) form, as the disk holds it.
 */
export const MAX_BLOB_BYTES = 65_536
export const DEFAULT_BLOB_MAX_ENTRIES = 100_000
export const DEFAULT_BLOB_MAX_BYTES = 1_073_741_824
/** REVIEW4-node M2: how long a state blob that was never read nor written again is kept. */
export const STATE_PROBATION_TTL_MS = 30 * 86_400_000
/** REVIEW4-node M2: a blob on probation this young is never taken for room (the client reads it back first). */
export const PROBATION_GRACE_MS = 600_000
/** Errata E-94: reads of one stored blob an hour (any client). */
export const DEFAULT_BLOB_READS_PER_ID_PER_HOUR = 60
const READ_WINDOW_MS = 3_600_000
/** REVIEW-node M2: a state blob may carry any version up to this one (2^40) ... */
export const MAX_FREE_STATE_VERSION = 2 ** 40
/** ... and above it, at most this much (2^20) over the stored one. */
export const MAX_STATE_VERSION_STEP = 2 ** 20
export const PAIRING_TTL_MS = 600_000
export const STATE_TTL_MS = 400 * 86_400_000
const PAIRING_MAGIC = Buffer.from('HOPSPAIR1')
const STATE_MAGIC = Buffer.from('HOPSSTATE1')
/** Magic, the nonce and at least the 16-byte tag. */
const PAIRING_MIN = PAIRING_MAGIC.length + 12 + 16
const STATE_MIN = STATE_MAGIC.length + 8 + 12 + 16

/**
 * `written`: the time of the last write (absent in a file written before REVIEW4-node M2); `probation`: a state blob that was neither read
 * nor written again since it was made (absent: kept to `expires`).
 */
type Stored = { kind: 'pairing' | 'state'; version: number; blob: string; expires: number; written?: number; probation?: true }

/** REVIEW4-node M2: the router's daily allowance of new ids for the writing client, asked before a new id is stored and spent after. */
export type BlobCreateAllowance = { refusal(): HttpAnswer | undefined; take(): void }

export type BlobStore = {
  /** `create`: spent only when the write makes a new id (a re-write never). */
  put(id: string, body: unknown, create?: BlobCreateAllowance): HttpAnswer
  get(id: string): HttpAnswer
  size(): number
  /** REVIEW4-node M2: the bytes counted, the blobs on probation, and how many were forgotten for room since the start. */
  stats(): { entries: number; bytes: number; probation: number; evicted: number }
}

const startsWith = (bytes: Uint8Array, magic: Buffer) => bytes.length >= magic.length && Buffer.from(bytes.subarray(0, magic.length)).equals(magic)

export const createBlobStore = (params: { dir?: string; maxEntries?: number; maxBytes?: number; readsPerIdPerHour?: number; clock?: () => number }): BlobStore => {
  const clock = params.clock ?? Date.now
  const maxEntries = params.maxEntries ?? DEFAULT_BLOB_MAX_ENTRIES
  const maxBytes = params.maxBytes ?? DEFAULT_BLOB_MAX_BYTES
  /** REVIEW4-node M2: how far a growing re-write may take the store beyond `maxBytes`. */
  const rewriteLimit = maxBytes + Math.floor(maxBytes / 8)
  const readsPerId = params.readsPerIdPerHour ?? DEFAULT_BLOB_READS_PER_ID_PER_HOUR
  const blobs = new Map<string, Stored>()
  /** Errata E-94: the read times of each stored blob within the last hour (memory only; only ids that are stored). */
  const reads = new Map<string, number[]>()
  /** REVIEW4-node M2: the state blobs on probation, by the time they were written, oldest first. */
  const probation = new Map<string, number>()
  let bytes = 0
  let evicted = 0
  const fileOf = (id: string) => join(params.dir!, `${id}.json`)
  const forget = (id: string) => {
    const entry = blobs.get(id)
    if (!entry) return
    blobs.delete(id)
    reads.delete(id)
    probation.delete(id)
    bytes -= entry.blob.length
    if (params.dir) rmSync(fileOf(id), { force: true })
  }
  const persist = (id: string, entry: Stored) => {
    if (!params.dir) return
    writeFileSync(`${fileOf(id)}.tmp`, JSON.stringify(entry), { mode: 0o600 })
    renameSync(`${fileOf(id)}.tmp`, fileOf(id))
  }
  const save = (id: string, entry: Stored) => {
    forget(id)
    blobs.set(id, entry)
    bytes += entry.blob.length
    if (entry.probation) probation.set(id, entry.written ?? 0)
    persist(id, entry)
  }
  /**
   * REVIEW4-node M2: whether `grow` more bytes (and one more entry, `entry`) fit within `limit`, after forgetting blobs on probation for room,
   * oldest first: none younger than PROBATION_GRACE_MS, and never `keep` (the blob being written again).
   */
  const room = (grow: number, entry: boolean, limit: number, keep?: string): boolean => {
    const fits = () => blobs.size + (entry ? 1 : 0) <= maxEntries && bytes + grow <= limit
    if (fits()) return true
    const cutoff = clock() - PROBATION_GRACE_MS
    for (const [id, written] of probation) {
      if (written > cutoff) break
      if (id === keep) continue
      forget(id)
      evicted++
      if (fits()) return true
    }
    return false
  }
  /** REVIEW4-node M2: a blob on probation that was read is kept 400 days from its last write (in memory even if the file cannot be written). */
  const confirm = (id: string, entry: Stored) => {
    if (!entry.probation) return
    delete entry.probation
    probation.delete(id)
    entry.expires = (entry.written ?? clock()) + STATE_TTL_MS
    try { persist(id, entry) } catch (_error) { /* kept in memory; the file still says probation */ }
  }
  const sweep = () => {
    const now = clock()
    for (const [id, entry] of blobs) if (entry.expires <= now) forget(id)
  }
  if (params.dir) {
    mkdirSync(params.dir, { recursive: true, mode: 0o700 })
    const onProbation: Array<[string, number]> = []
    for (const name of readdirSync(params.dir)) {
      const match = /^([0-9a-f]{64})\.json$/.exec(name)
      if (!match) continue
      try {
        const entry = JSON.parse(readFileSync(join(params.dir, name), 'utf8')) as Stored
        if ((entry.kind === 'pairing' || entry.kind === 'state') && typeof entry.blob === 'string' && Number.isSafeInteger(entry.expires)) {
          // REVIEW4-node M2: a file of an older build names no probation: kept to its expiry, as it was.
          if (entry.probation !== true || entry.kind !== 'state' || !Number.isSafeInteger(entry.written)) delete entry.probation
          else onProbation.push([match[1], entry.written!])
          blobs.set(match[1], entry)
          bytes += entry.blob.length
        }
      } catch (_error) { /* skipped */ }
    }
    for (const [id, written] of onProbation.sort((left, right) => left[1] - right[1])) probation.set(id, written)
    sweep()
  }
  const invalid = (): HttpAnswer => ({ status: 400, body: { error: 'Invalid blob request', code: 'INVALID_REQUEST' } })
  const full = (): HttpAnswer => ({ status: 507, body: { error: 'This node\'s blob store is full.', code: 'BLOB_STORE_FULL' } })

  return {
    put(id, body, create) {
      sweep()
      if (!isHex32(id) || !isRecord(body) || Object.keys(body).some(key => !['token', 'version', 'blob'].includes(key)) || typeof body.blob !== 'string') return invalid()
      let blob: Uint8Array
      try { blob = fromBase64(body.blob) } catch (_error) { return invalid() }
      if (blob.length > MAX_BLOB_BYTES) return { status: 413, body: { error: 'A blob is at most 64 KB.', code: 'TOO_LARGE' } }
      const now = clock()
      if (startsWith(blob, PAIRING_MAGIC)) {
        if (blob.length < PAIRING_MIN || (body.token !== undefined && body.token !== null) || (body.version !== undefined && body.version !== null)) return invalid()
        if (toHex(sha256(blob)) !== id) return { status: 403, body: { error: 'A pairing blob is stored under its own SHA-256.', code: 'BLOB_ID_MISMATCH' } }
        const existing = blobs.get(id)
        if (existing && existing.expires > now) return { status: 200, body: { stored: true } }
        const refused = create?.refusal()
        if (refused) return refused
        if (!room(body.blob.length, true, maxBytes)) return full()
        save(id, { kind: 'pairing', version: 0, blob: body.blob, expires: now + PAIRING_TTL_MS, written: now })
        create?.take()
        return { status: 200, body: { stored: true } }
      }
      if (startsWith(blob, STATE_MAGIC)) {
        if (blob.length < STATE_MIN || !isHex32(body.token) || typeof body.version !== 'number' || !Number.isSafeInteger(body.version) || body.version < 1) return invalid()
        if (!equalBytes(sha256(fromHex(body.token)), fromHex(id))) return { status: 403, body: { error: 'This token does not open this id.', code: 'BLOB_TOKEN_MISMATCH' } }
        const embedded = Number(Buffer.from(blob.subarray(STATE_MAGIC.length, STATE_MAGIC.length + 8)).readBigUInt64BE())
        if (embedded !== body.version) return invalid()
        const existing = blobs.get(id)
        if (existing && existing.expires > now && existing.version >= body.version) {
          return { status: 409, body: { error: 'A newer or equal version is stored.', code: 'BLOB_VERSION_NOT_HIGHER', version: existing.version } }
        }
        const ceiling = Math.max(existing && existing.expires > now ? existing.version : 0, MAX_FREE_STATE_VERSION) + MAX_STATE_VERSION_STEP
        if (body.version > ceiling) {
          return { status: 400, body: { error: 'A write raises a blob\'s version only so far.', code: 'BLOB_VERSION_JUMP', max_version: ceiling } }
        }
        if (!existing) {
          // REVIEW4-node M2: a new id: the client's daily allowance, room (blobs on probation give theirs), then on probation itself.
          const refused = create?.refusal()
          if (refused) return refused
          if (!room(body.blob.length, true, maxBytes)) return full()
          save(id, { kind: 'state', version: body.version, blob: body.blob, expires: now + STATE_PROBATION_TTL_MS, written: now, probation: true })
          create?.take()
          return { status: 200, body: { stored: true, version: body.version } }
        }
        // Written again: off probation, 400 days from now; a re-write that grows the store may go an eighth beyond its bound.
        const grow = body.blob.length - existing.blob.length
        if (grow > 0 && !room(grow, false, rewriteLimit, id)) return full()
        save(id, { kind: 'state', version: body.version, blob: body.blob, expires: now + STATE_TTL_MS, written: now })
        return { status: 200, body: { stored: true, version: body.version } }
      }
      return { status: 400, body: { error: 'Only sealed pairing and state blobs are stored.', code: 'BLOB_NOT_SEALED' } }
    },
    get(id) {
      sweep()
      if (!isHex32(id)) return invalid()
      const entry = blobs.get(id)
      if (!entry) return { status: 404, body: { error: 'No such blob.', code: 'BLOB_NOT_FOUND' } }
      const now = clock()
      const recent = (reads.get(id) ?? []).filter(at => at > now - READ_WINDOW_MS)
      if (recent.length >= readsPerId) {
        reads.set(id, recent)
        return { status: 429, body: { error: 'This blob was read as often as this node allows in an hour. Ask another node, or try again later.', code: 'BUSY', kind: 'blob_reads' },
          retryAfter: Math.max(1, Math.ceil((recent[0] + READ_WINDOW_MS - now) / 1_000)) }
      }
      if (entry.kind === 'pairing') {
        // FU-N13: a pairing blob is served once, then deleted (its file too); a later read is 404 BLOB_NOT_FOUND.
        forget(id)
        return { status: 200, body: { blob: entry.blob } }
      }
      recent.push(now)
      reads.set(id, recent)
      confirm(id, entry)
      return { status: 200, body: { blob: entry.blob, version: entry.version } }
    },
    size: () => blobs.size,
    stats: () => ({ entries: blobs.size, bytes, probation: probation.size, evicted }),
  }
}

export const blobIdOfToken = (token: Uint8Array): string => toHex(sha256(token))
export const encodeBlob = toBase64
