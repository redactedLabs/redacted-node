import { isHex32, isRecord, MAX_U128 } from '../primitives/bytes'
import { SLOT_COUNT } from '../protocol/trees'

/**
 * What a client hands a driver node (Stage B, the driven exit; `POST /drive`, docs/hops-node.md "Drive"): the request's form, and the
 * plaintext of its sealed envelope.
 *
 * The request is `{ v: 1, sealed: <base64> }`. The plaintext is JSON:
 * `{ v: 1, package: <the driver package, one line>, plan: [{ cm_hint?, slot_k, not_before_height | after_blocks }], expires_height,
 * standby_after_blocks? }`.
 *
 * - `package` is vault-core's driver-package file as it is (its own canonical JSON, with the vault's spend key). This module only
 *   bounds it (printable ASCII on one line, at most 65,536 bytes). Whether it is a package is vault-core's to say: the intake hands it to
 *   `hops-vault driver notes` and refuses what that refuses (drive.ts). The node has no second parser of it that could disagree.
 * - `plan` says when each note may leave, per slot of the swap's return. An entry carries exactly one of two times. `after_blocks`
 *   (the relative plan, `drive_relative_plan` in `GET /node`'s `features`): the note may leave that many blocks after its own admission,
 *   the height of its leaf in the notes feed, which every node reads the same from the chain; a swap may stay armed for days, and the
 *   times then still spread from the deposit's admission. `not_before_height` (the form before it, still taken): an absolute height
 *   drawn at the hand-over, which a deposit that comes late finds passed for every note at once. `cm_hint` names the note by its
 *   commitment where the client knows it. The plan decides only the time of a payment, never its destination: the proof binds that.
 * - `standby_after_blocks` (optional, a standby's envelope only): the standby pays a note that is still unspent that many blocks after
 *   the note's admission, and not before; more than every `after_blocks` of the plan. Without it a standby acts from the package's
 *   own `standby_after_height` on, an absolute height, as before.
 * - `expires_height`: after it the node drops the package. At most 28 days ahead (checked at the intake, against the chain).
 *
 * Strict: exactly these members, every size bounded, nothing coerced. Anything else is no envelope. There is no member for a swap's
 * escrow: the package names the escrow its home is (vault-core binds the vault to exactly that order), and the node takes the order
 * from the prover's reading of the package and from nowhere else, so nobody can hand it another order than the one the vault is bound
 * to. The order's form (`parseEscrowOrder`) is here because the prover's answer and the escrow contracts share it.
 *
 * **The package is never a string.** A string of this runtime cannot be wiped, and the package holds a vault's spend key. So the parser
 * cuts the package out of the plaintext as bytes before anything is decoded as text: it finds the one top-level member `package` of the
 * JSON object, reads its string token into a buffer (`DriveEnvelope.package`, which the caller wipes), and hands the JSON parser the
 * text with that token replaced by an empty string. What the JSON parser then says of the text is the check on the cut: exactly the
 * four members, and `package` the empty string. A text in which the member is spelled otherwise (an escape in its name, the member
 * twice) is no envelope.
 */
export const DRIVE_VERSION = 1
/** The sealed envelope of a request, in bytes (its base64 is a third longer): a package, a plan and an order, with room. */
export const MAX_SEALED_BYTES = 98_304
export const MAX_PACKAGE_BYTES = 65_536
/** A return has at most 4 slots today (returnKit.ts); a later kit version may carry several returns. */
export const MAX_PLAN_ENTRIES = 16
/** 28 days of blocks: the longest a package is kept (a standing order lives as long). */
export const MAX_DRIVE_BLOCKS = 403_200

/** Exactly one of `notBeforeHeight` (an absolute height) and `afterBlocks` (blocks after the note's admission). */
export type DrivePlanEntry = { cmHint?: string; slotK: number; notBeforeHeight?: number; afterBlocks?: number }
/** The most an `after_blocks` or a `standby_after_blocks` can be: the longest a package is kept. */
export const MAX_AFTER_BLOCKS = 403_200
/**
 * The escrow crate's `Order` (hops `crates/swap-escrow`), amounts as numbers here and decimal strings on the wire. `from` (errata E-107,
 * optional): the coin the escrow swaps from when it is not RUNE, in THORChain's notation (`THOR.TCY`, `BTC-BTC`, `BTC/BTC`); absent, RUNE,
 * and the order, its JSON and its hash are the ones before it.
 */
export type EscrowOrder = { asset: string; destination: string; minOutPer1e8: bigint; minPart: bigint; ownerKey: string; from?: string }
/** The coin an escrow swaps from (`order.rs` `Source`): its bank denomination and its parts as THORChain's `Asset` names them. */
export type EscrowSource = { notation: string; denom: string; chain: string; symbol: string; ticker: string; secured: boolean; synth: boolean }
export type DriveEscrow = { factory: string; order: EscrowOrder }
/** When each note may leave, and when the node lets the package go: what an envelope carries next to the package, and what a record keeps of it. */
export type DrivePlan = { plan: DrivePlanEntry[]; expiresHeight: number; standbyAfterBlocks?: number }
/** An opened envelope. `package`: the package line as bytes, for the caller to wipe when it is done with it (`package.fill(0)`). */
export type DriveEnvelope = DrivePlan & { package: Buffer }

const keysAre = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).sort().join(',') === keys.slice().sort().join(',')
const heightOf = (value: unknown, least: number): number | undefined =>
  (typeof value === 'number' && Number.isSafeInteger(value) && value >= least ? value : undefined)
const amountOf = (value: unknown): bigint | undefined => {
  if (typeof value !== 'string' || !/^[1-9]\d{0,38}$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed <= MAX_U128 ? parsed : undefined
}
/**
 * The escrow's own rule for the coin paid out (order.rs and vault-core swap_escrow.rs `asset_ok`): THORChain's full notation `CHAIN.SYMBOL`,
 * the chain of upper-case letters and digits, the symbol of those and `-`, `_`, at most 128 characters in all (MAX_ESCROW_ASSET), never RUNE
 * itself. NODE STEP 3: no narrower than the escrow's (it was a chain of 16 and a symbol of 110): an order the escrow and vault-core take is
 * one the node drives; the screening of the swap's destination decides as for any swap.
 */
const ASSET = /^[A-Z0-9]+\.[A-Z0-9_-]+$/
export const MAX_ESCROW_ASSET = 128
/** Longer than any THORName and nothing a memo reads as another field. */
const DESTINATION = /^[A-Za-z0-9]{31,100}$/
/** 33 bytes in base64 (no padding at that length). */
const OWNER_KEY = /^[A-Za-z0-9+/]{44}$/
/** A compressed secp256k1 point: 33 bytes, the first 2 or 3, in the canonical base64 of those bytes. */
const isOwnerKey = (value: unknown): value is string => {
  if (typeof value !== 'string' || !OWNER_KEY.test(value)) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 33 && (bytes[0] === 2 || bytes[0] === 3) && bytes.toString('base64') === value
}

/** The index after the JSON string token that starts at `at` (a quote), or -1. An escape is skipped with the byte it escapes: neither a quote nor a backslash follows `\u`. */
const afterString = (text: Uint8Array, at: number): number => {
  if (text[at] !== 0x22) return -1
  for (let index = at + 1; index < text.length; index++) {
    if (text[index] === 0x5c) index++
    else if (text[index] === 0x22) return index + 1
  }
  return -1
}
const isSpace = (byte: number) => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
const afterSpace = (text: Uint8Array, at: number): number => {
  let index = at
  while (index < text.length && isSpace(text[index])) index++
  return index
}
/** The index after the JSON value that starts at `at` (a string, an object or array with whatever is in it, a number or a literal), or -1. */
const afterValue = (text: Uint8Array, at: number): number => {
  if (text[at] === 0x22) return afterString(text, at)
  if (text[at] === 0x7b || text[at] === 0x5b) {
    let depth = 0
    for (let index = at; index < text.length; index++) {
      const byte = text[index]
      if (byte === 0x22) {
        index = afterString(text, index) - 1
        if (index < 0) return -1
      } else if (byte === 0x7b || byte === 0x5b) depth++
      else if ((byte === 0x7d || byte === 0x5d) && --depth === 0) return index + 1
    }
    return -1
  }
  let index = at
  while (index < text.length && text[index] !== 0x2c && text[index] !== 0x7d && text[index] !== 0x5d && !isSpace(text[index])) index++
  return index > at ? index : -1
}
const PACKAGE_KEY = Buffer.from('"package"')
/**
 * Where the value of the one top-level member `package` stands in a JSON object's text: its string token, quotes included. Undefined when
 * the text is no object of members, has no such member or more than one, or its value is no string. This only finds the token: whether the
 * text is the envelope is the JSON parser's word on the text without it (`parseDriveEnvelope`).
 */
const packageToken = (text: Uint8Array): { start: number; end: number } | undefined => {
  let index = afterSpace(text, 0)
  if (text[index] !== 0x7b) return undefined
  index = afterSpace(text, index + 1)
  let found: { start: number; end: number } | undefined
  if (text[index] === 0x7d) return undefined
  for (;;) {
    const keyEnd = afterString(text, index)
    if (keyEnd < 0) return undefined
    const isPackage = keyEnd - index === PACKAGE_KEY.length && PACKAGE_KEY.equals(text.subarray(index, keyEnd))
    index = afterSpace(text, keyEnd)
    if (text[index] !== 0x3a) return undefined
    const start = afterSpace(text, index + 1)
    const end = afterValue(text, start)
    if (end < 0) return undefined
    if (isPackage) {
      if (found || text[start] !== 0x22) return undefined
      found = { start, end }
    }
    index = afterSpace(text, end)
    if (text[index] === 0x7d) return afterSpace(text, index + 1) === text.length ? found : undefined
    if (text[index] !== 0x2c) return undefined
    index = afterSpace(text, index + 1)
  }
}
const hexDigit = (byte: number): number => (byte >= 0x30 && byte <= 0x39 ? byte - 0x30 : byte >= 0x41 && byte <= 0x46 ? byte - 0x37 : byte >= 0x61 && byte <= 0x66 ? byte - 0x57 : -1)
/**
 * The bytes a JSON string token stands for, when they are a package's: printable ASCII on one line, 2 to 65,536 bytes. Undefined otherwise
 * (an escape for a control character or for anything beyond ASCII among them). In a buffer of its own, which the caller wipes.
 */
const packageBytes = (token: Uint8Array): Buffer | undefined => {
  const out = Buffer.alloc(Math.min(token.length, MAX_PACKAGE_BYTES + 1))
  let length = 0
  const fail = () => { out.fill(0); return undefined }
  for (let index = 1; index < token.length - 1; index++) {
    let byte = token[index]
    if (byte === 0x5c) {
      const escaped = token[++index]
      if (escaped === 0x22 || escaped === 0x5c || escaped === 0x2f) byte = escaped
      else if (escaped === 0x75 && index + 4 < token.length - 1) {
        const digits = [1, 2, 3, 4].map(offset => hexDigit(token[index + offset]))
        if (digits.some(digit => digit < 0)) return fail()
        byte = digits.reduce((value, digit) => value * 16 + digit, 0)
        index += 4
      } else return fail()
    } else if (byte === 0x22) return fail()
    if (byte < 0x20 || byte > 0x7e || length >= MAX_PACKAGE_BYTES) return fail()
    out[length++] = byte
  }
  return length < 2 ? fail() : out.subarray(0, length)
}

/** `{ v: 1, sealed }`: the sealed bytes, or undefined. */
export const parseDriveRequest = (body: unknown): Buffer | undefined => {
  if (!isRecord(body) || !keysAre(body, ['v', 'sealed']) || body.v !== DRIVE_VERSION) return undefined
  const sealed = body.sealed
  if (typeof sealed !== 'string' || sealed.length < 4 || sealed.length > Math.ceil(MAX_SEALED_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sealed) || sealed.length % 4 !== 0) return undefined
  const bytes = Buffer.from(sealed, 'base64')
  // Only the canonical base64 of the bytes: two texts of one envelope would be two requests.
  return bytes.toString('base64') === sealed && bytes.length <= MAX_SEALED_BYTES ? bytes : undefined
}

const ORDER_KEYS = ['asset', 'destination', 'min_out_per_1e8', 'min_part', 'owner_key']
const word = (text: string, extra: string) => text.length > 0 && [...text].every(char => /[A-Z0-9]/.test(char) || extra.includes(char))
const RUNE_SOURCE: EscrowSource = { notation: 'THOR.RUNE', denom: 'rune', chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false, synth: false }

/**
 * Errata E-107: `from` read as the escrow reads it (`order.rs` `source`, as THORNode's `common.NewAsset`): the first of `.`, `-`, `/` and `~`
 * separates the chain from the symbol and names the form. A native coin is `THOR.X` (not RUNE, the order's default, so one coin never has two
 * orders), a secured coin (`-`) or a synth (`/`) of another chain; a trade asset (`~`) and an L1 coin are none. The bank denomination is the
 * proxy's rule for a `thorchain_deposit`. Undefined: no coin an escrow swaps from. No `from`: RUNE.
 */
export const escrowSource = (from?: string): EscrowSource | undefined => {
  if (from === undefined) return RUNE_SOURCE
  const at = from.search(/[./~-]/)
  if (at < 0 || from.length > 128) return undefined
  const chain = from.slice(0, at)
  const symbol = from.slice(at + 1)
  if (!word(chain, '') || !word(symbol, '-_')) return undefined
  const lower = (sep: string) => `${chain.toLowerCase()}${sep}${symbol.toLowerCase()}`
  const separator = from[at]
  let denom: string
  let secured = false
  let synth = false
  if (separator === '.' && chain === 'THOR') {
    if (symbol === 'RUNE') return undefined
    denom = symbol === 'RUJI' ? 'x/ruji' : symbol === 'TCY' ? 'tcy' : symbol === 'TOR' ? 'tor' : `thor.${symbol.toLowerCase()}`
  } else if (separator === '-' && chain !== 'THOR') {
    denom = lower('-')
    secured = true
  } else if (separator === '/' && chain !== 'THOR') {
    denom = lower('/')
    synth = true
  } else return undefined
  return { notation: from, denom, chain, symbol, ticker: symbol.split('-')[0], secured, synth }
}

export const parseEscrowOrder = (value: unknown): EscrowOrder | undefined => {
  // FU-N2: exactly the five members, or the five and `from` (errata E-107), as the escrow's `order {}` and vault-core write it.
  if (!isRecord(value) || !(keysAre(value, ORDER_KEYS) || keysAre(value, [...ORDER_KEYS, 'from']))) return undefined
  const { asset, destination, owner_key: ownerKey, from } = value
  const minOutPer1e8 = amountOf(value.min_out_per_1e8)
  const minPart = amountOf(value.min_part)
  if (typeof asset !== 'string' || asset.length > MAX_ESCROW_ASSET || !ASSET.test(asset) || asset === 'THOR.RUNE' || typeof destination !== 'string' || !DESTINATION.test(destination) ||
      minOutPer1e8 === undefined || minPart === undefined || !isOwnerKey(ownerKey)) return undefined
  // The escrow's own check (`Order::validate`): a coin it can hold, and not the payout itself (THORNode refuses a swap into the coin it is from).
  if (from !== undefined && (typeof from !== 'string' || !escrowSource(from) || from === asset)) return undefined
  return { asset, destination, minOutPer1e8, minPart, ownerKey, ...(from !== undefined ? { from: from as string } : {}) }
}

/** The order as the escrow contracts read it (`create { order }`, `address { order }`): `from` last and only when the order names it. */
export const escrowOrderJson = (order: EscrowOrder): Record<string, unknown> => ({
  asset: order.asset, destination: order.destination, min_out_per_1e8: order.minOutPer1e8.toString(), min_part: order.minPart.toString(), owner_key: order.ownerKey,
  ...(order.from !== undefined ? { from: order.from } : {}),
})

/** The memo the escrow sends (`swap {}`), with a limit of 1: what the destination's screening reads. */
export const escrowSwapMemo = (order: Pick<EscrowOrder, 'asset' | 'destination'>): string => `=:${order.asset}:${order.destination}:1`

/** A plan and an expiry as the wire and a stored record carry them: `{ plan, expires_height }` of the parsed JSON. */
export const parseDrivePlanJson = (value: unknown): DrivePlan | undefined => {
  if (!isRecord(value)) return undefined
  const { plan } = value
  const expiresHeight = heightOf(value.expires_height, 1)
  if (expiresHeight === undefined || !Array.isArray(plan) || plan.length > MAX_PLAN_ENTRIES) return undefined
  const entries: DrivePlanEntry[] = []
  for (const item of plan as unknown[]) {
    if (!isRecord(item)) return undefined
    // Exactly one of the two times: an entry with both, or with neither, is none.
    const relative = 'after_blocks' in item
    const time = relative ? 'after_blocks' : 'not_before_height'
    if (!(keysAre(item, ['slot_k', time]) || keysAre(item, ['cm_hint', 'slot_k', time]))) return undefined
    const when = heightOf(item[time], 0)
    if (typeof item.slot_k !== 'number' || !Number.isInteger(item.slot_k) || item.slot_k < 0 || item.slot_k >= SLOT_COUNT || when === undefined ||
        ('cm_hint' in item && !isHex32(item.cm_hint))) return undefined
    // No note may leave after the package itself has left the node; an offset is bounded by the longest a package is kept (what is left of this
    // package's life when it is handed over is the intake's to compare, with the chain's height).
    if (relative ? when > MAX_AFTER_BLOCKS : when > expiresHeight) return undefined
    entries.push({ ...('cm_hint' in item ? { cmHint: item.cm_hint as string } : {}), slotK: item.slot_k, ...(relative ? { afterBlocks: when } : { notBeforeHeight: when }) })
  }
  const hints = entries.flatMap(entry => (entry.cmHint ? [entry.cmHint] : []))
  if (new Set(entries.map(entry => entry.slotK)).size !== entries.length || new Set(hints).size !== hints.length) return undefined
  let standbyAfterBlocks: number | undefined
  if (value.standby_after_blocks !== undefined) {
    standbyAfterBlocks = heightOf(value.standby_after_blocks, 1)
    // A standby that acted no later than the driver would prove the same notes at the same time.
    if (standbyAfterBlocks === undefined || standbyAfterBlocks > MAX_AFTER_BLOCKS || entries.some(entry => entry.afterBlocks !== undefined && entry.afterBlocks >= standbyAfterBlocks!)) return undefined
  }
  return { plan: entries, expiresHeight, ...(standbyAfterBlocks !== undefined ? { standbyAfterBlocks } : {}) }
}

/**
 * The plaintext of an opened envelope: UTF-8 JSON of the form above. The package comes back as bytes cut out of the plaintext (see the
 * head of this file); no string of this process ever holds it. The caller wipes `package`, and the plaintext it passed.
 */
export const parseDriveEnvelope = (plaintext: Uint8Array): DriveEnvelope | undefined => {
  const token = packageToken(plaintext)
  if (!token) return undefined
  let value: unknown
  try {
    // The text without the package: its token replaced by an empty string.
    const rest = Buffer.concat([plaintext.subarray(0, token.start), Buffer.from('""'), plaintext.subarray(token.end)])
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rest))
  } catch (_error) {
    return undefined
  }
  // The JSON parser's own reading of the rest is the check on the cut: exactly the four members, and the member that was cut out is the one named `package`.
  if (!isRecord(value) || !(keysAre(value, ['v', 'package', 'plan', 'expires_height']) || keysAre(value, ['v', 'package', 'plan', 'expires_height', 'standby_after_blocks'])) ||
      value.v !== DRIVE_VERSION || value.package !== '') return undefined
  const plan = parseDrivePlanJson(value)
  if (!plan) return undefined
  const line = packageBytes(plaintext.subarray(token.start, token.end))
  return line ? { package: line, ...plan } : undefined
}

/** The wire form of a plan and an expiry (what the store keeps, and what makes two envelopes of one package the same). */
export const drivePlanJson = (envelope: DrivePlan): Record<string, unknown> => ({
  plan: envelope.plan.map(entry => ({ ...(entry.cmHint ? { cm_hint: entry.cmHint } : {}), slot_k: entry.slotK,
    ...(entry.afterBlocks !== undefined ? { after_blocks: entry.afterBlocks } : { not_before_height: entry.notBeforeHeight }) })),
  expires_height: envelope.expiresHeight, ...(envelope.standbyAfterBlocks !== undefined ? { standby_after_blocks: envelope.standbyAfterBlocks } : {}),
})

/** Whether two envelopes of one package say the same (their plan and expiry; that the package is the same is the caller's to know, by its line's hash). */
export const samePlan = (left: DrivePlan, right: DrivePlan): boolean => JSON.stringify(drivePlanJson(left)) === JSON.stringify(drivePlanJson(right))
