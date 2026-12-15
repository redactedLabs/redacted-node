/**
 * Partner revenue share: the shared wire formats (partner-spec.md §5; partner-revshare-build.md §2.2-2.8, where §5 wins).
 *
 * ONE module for every party:
 * - the node (build 2, N1-N5) imports it as it is for `receipt_tags`, the partner receipt and the receipt key certificate
 *   (`parseReceiptTags`, `receiptFieldsFor`, `signReceipt`, `receiptKeyDigest`);
 * - the client (C4) mirrors tag, receipt check, row, bucket and seal against `vectors/partner-vectors.json`;
 * - `redacted-partner-verify` uses all of it.
 *
 * Encoding: the node's own, `H(domain, CE) = SHA-256(str(domain) ‖ CE(fields))` and `P = b32(deployment_id) ‖ str(chain_id) ‖ str(proxy)`.
 * JSON forms: 32-byte values are lowercase hex (64 characters), signatures and sealed blobs standard padded base64, amounts decimal strings.
 * Every parser here is strict: an unknown key, another case, a wrong length or a non-canonical coin list is refused, never repaired.
 *
 * Signatures: Ed25519 (RFC 8032, verified strictly by OpenSSL: canonical S, canonical points) for partner receipts, statements, registry
 * entries and disputes; SLH-DSA-SHA2-128s under the operator's hot `attest_vk` for the receipt key certificate. A client using
 * `@noble/curves` verifies with `{ zip215: false }` so that it accepts exactly what the CLI accepts.
 */
import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes, sign as nodeSign, verify as nodeVerify,
} from 'node:crypto'

import {
  CE, compareUtf8, concatBytes, Deployment, equalBytes, fromBase64, fromHex, fromHex32, H, isCanonicalCoins, isHex32, isRecord, isU64Number,
  parseUint128, readBigEndian, sha256, SLH_DSA_SHA2_128S, slhVerify, toBase64, toHex, utf8, withPrefix,
} from './nodePrimitives'

// ------------------------------------------------------------------------------------------------------------------ constants

/** Every domain of this module. None equals a domain the node already uses (checked in the tests against `src/hops`). */
export const DOMAIN = {
  partnerId: 'hops/v1/partner-id',
  tag: 'hops/v1/partner-tag',
  action: 'hops/v1/partner-action',
  receipt: 'hops/v1/partner-receipt',
  receiptKey: 'hops/v1/sig/node-receipt-key',
  row: 'hops/v1/partner-row',
  node: 'hops/v1/partner-node',
  empty: 'hops/v1/partner-empty',
  sample: 'hops/v1/partner-sample',
  sealKek: 'hops/v1/partner-seal/kek',
  sealAad: 'hops/v1/partner-seal/aad',
  statement: 'hops/v1/partner-statement',
  verifierStatement: 'hops/v1/partner-statement/verifiers',
  entry: 'hops/v1/partner-entry',
  dispute: 'hops/v1/partner-dispute',
} as const

export const FORMAT_VERSION = 1

/** Receipt kinds (`u8`): 3 is reserved for `withdraw` (the day the DAO schedules a withdraw fee) and refused until then. */
export const RECEIPT_KINDS = { account_call: 1, agent_execute: 2 } as const
export const RESERVED_KIND_WITHDRAW = 3
export type ReceiptKind = keyof typeof RECEIPT_KINDS
export const isReceiptKind = (value: unknown): value is ReceiptKind => value === 'account_call' || value === 'agent_execute'

/** How the node took the message. A held duplicate is none of these: it gets no receipt (§5, `null`). */
export const DISPOSITIONS = { submitted: 1, held: 2, batched: 3 } as const
export type Disposition = keyof typeof DISPOSITIONS

/** A receipt is valid under a certificate of its key when `|accepted_height − signed_height| ≤ 1,200` (revshare §2.4). */
export const CERT_WINDOW_BLOCKS = 1_200
/** The node re-signs its receipt key at least every 600 blocks and rotates it every 14,400 blocks and at every restart. */
export const CERT_REFRESH_BLOCKS = 600
export const RECEIPT_KEY_ROTATION_BLOCKS = 14_400
/** `fee_authorization.protocol_fees` holds at most 16 coins (messages.ts `coins(16)`). */
export const MAX_FEE_COINS = 16
/** At most 4 messages per relay request (relay.ts `MAX_RELAY_MESSAGES`). */
export const MAX_RELAY_MESSAGES = 4

/** Timeline after a period's end `E` (the first height after it), in blocks (revshare §2.7, partner-spec §5). */
export const TIMELINE = { ingestCutoff: 7_200, statementDue: 28_800, seedOffset: 28_900, samplesDue: 43_200, reportDue: 57_600 } as const

/** The R10 grid (Renard series, 10 steps per decade) as mantissas in [100, 1000): at most about 21 % below the value. */
export const R10_GRID: readonly number[] = [100, 125, 160, 200, 250, 315, 400, 500, 630, 800]

export const RUNE = 'rune'

// ------------------------------------------------------------------------------------------------------------------ errors

export class FormatError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'FormatError'
  }
}

const fail = (code: string, message: string): never => {
  throw new FormatError(code, message)
}

const exactKeys = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void => {
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) fail('format', `unknown field "${key}"`)
  for (const key of required) if (!(key in value)) fail('format', `missing field "${key}"`)
}

// ------------------------------------------------------------------------------------------------------------------ JCS

/**
 * RFC 8785 (JCS) for the JSON this module writes: objects with keys sorted by UTF-16 code units, no whitespace, strings and numbers as
 * ECMAScript serialises them. Properties whose value is `undefined` are left out, as `JSON.stringify` does; anything else non-JSON throws.
 */
export const jcs = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('format', 'JCS takes finite numbers only')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${jcs(value[key])}`).join(',')}}`
  }
  return fail('format', `JCS cannot encode ${typeof value}`)
}

export const jcsBytes = (value: unknown): Uint8Array => utf8(jcs(value))

/** Parses JSON and refuses a text that is not exactly its JCS form (an optional final newline aside). */
export const parseCanonicalJson = (text: string): unknown => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return fail('format', 'not JSON')
  }
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  if (jcs(value) !== body) fail('not_canonical', 'not in JCS form (RFC 8785)')
  return value
}

// ------------------------------------------------------------------------------------------------------------------ bech32

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

const polymod = (values: number[]): number => {
  let chk = 1
  for (const value of values) {
    const top = chk >>> 25
    chk = ((chk & 0x1ffffff) << 5) ^ value
    for (let index = 0; index < 5; index++) if ((top >>> index) & 1) chk ^= BECH32_GEN[index]
  }
  return chk >>> 0
}

const hrpExpand = (hrp: string): number[] => [...[...hrp].map(c => c.charCodeAt(0) >>> 5), 0, ...[...hrp].map(c => c.charCodeAt(0) & 31)]

const convertBits = (data: readonly number[], from: number, to: number, pad: boolean): number[] | undefined => {
  let acc = 0
  let bits = 0
  const out: number[] = []
  const maxv = (1 << to) - 1
  for (const value of data) {
    if (value < 0 || value >> from) return undefined
    acc = (acc << from) | value
    bits += from
    while (bits >= to) {
      bits -= to
      out.push((acc >> bits) & maxv)
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv)
  } else if (bits >= from || ((acc << (to - bits)) & maxv)) {
    return undefined
  }
  return out
}

/** A lowercase BIP-173 bech32 address: its prefix and data bytes, or undefined. */
export const bech32Decode = (address: unknown): { hrp: string; data: Uint8Array } | undefined => {
  if (typeof address !== 'string' || address.length > 90 || address !== address.toLowerCase()) return undefined
  const split = address.lastIndexOf('1')
  if (split < 1 || split + 7 > address.length) return undefined
  const hrp = address.slice(0, split)
  if (!/^[a-z]{1,16}$/.test(hrp)) return undefined
  const words: number[] = []
  for (const char of address.slice(split + 1)) {
    const word = BECH32_CHARSET.indexOf(char)
    if (word < 0) return undefined
    words.push(word)
  }
  if (polymod([...hrpExpand(hrp), ...words]) !== 1) return undefined
  const bytes = convertBits(words.slice(0, -6), 5, 8, false)
  if (!bytes) return undefined
  return { hrp, data: Uint8Array.from(bytes) }
}

export const bech32Encode = (hrp: string, data: Uint8Array): string => {
  const words = convertBits([...data], 8, 5, true)!
  const checksum = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1
  const all = [...words, ...[0, 1, 2, 3, 4, 5].map(index => (checksum >>> (5 * (5 - index))) & 31)]
  return `${hrp}1${all.map(word => BECH32_CHARSET[word]).join('')}`
}

/** An account (20 bytes) or contract (32 bytes) address; `hrp` pins the chain's prefix when given. */
export const isChainAddress = (value: unknown, hrp?: string): value is string => {
  const decoded = bech32Decode(value)
  return !!decoded && (decoded.data.length === 20 || decoded.data.length === 32) && (hrp === undefined || decoded.hrp === hrp)
}

// ------------------------------------------------------------------------------------------------------------------ keys

const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex')
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex')
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex')

const need32 = (value: Uint8Array, what: string): void => {
  if (!(value instanceof Uint8Array) || value.length !== 32) fail('key', `${what} must be 32 bytes`)
}

const edPrivate = (seed: Uint8Array) => {
  need32(seed, 'An Ed25519 seed')
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, seed]), format: 'der', type: 'pkcs8' })
}

const xPrivate = (secret: Uint8Array) => {
  need32(secret, 'An X25519 secret key')
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8, secret]), format: 'der', type: 'pkcs8' })
}

const rawPublic = (key: ReturnType<typeof createPrivateKey>): Uint8Array =>
  new Uint8Array((createPublicKey(key).export({ format: 'der', type: 'spki' }) as Buffer).subarray(12))

/** The 32-byte Ed25519 public key of a 32-byte seed. */
export const ed25519PublicKey = (seed: Uint8Array): Uint8Array => rawPublic(edPrivate(seed))

/** RFC 8032 Ed25519 (deterministic) over `message`. */
export const ed25519Sign = (seed: Uint8Array, message: Uint8Array): Uint8Array => new Uint8Array(nodeSign(null, message, edPrivate(seed)))

export const ed25519Verify = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean => {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== 32 || !(signature instanceof Uint8Array) || signature.length !== 64) return false
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, publicKey]), format: 'der', type: 'spki' })
    return nodeVerify(null, message, key, signature)
  } catch {
    return false
  }
}

/** The 32-byte X25519 public key of a 32-byte secret key. */
export const x25519PublicKey = (secret: Uint8Array): Uint8Array => rawPublic(xPrivate(secret))

/** X25519 (RFC 7748); refuses a low-order peer key (an all-zero shared secret). */
export const x25519 = (secret: Uint8Array, peer: Uint8Array): Uint8Array => {
  need32(peer, 'An X25519 public key')
  let shared: Uint8Array
  try {
    shared = new Uint8Array(diffieHellman({ privateKey: xPrivate(secret), publicKey: createPublicKey({ key: Buffer.concat([X25519_SPKI, peer]), format: 'der', type: 'spki' }) }))
  } catch {
    return fail('key', 'X25519 refused the public key')
  }
  if (shared.every(byte => byte === 0)) fail('key', 'X25519 gave an all-zero secret (low-order key)')
  return shared
}

export const isValidX25519PublicKey = (value: Uint8Array): boolean => {
  try {
    x25519(new Uint8Array(32).fill(0x42), value)
    return true
  } catch {
    return false
  }
}

// ------------------------------------------------------------------------------------------------------------------ identifiers

/** `partner_id = H("hops/v1/partner-id", b32(statement_pk))`: self-certifying, listed in the registry. */
export const partnerIdOf = (statementPk: Uint8Array): Uint8Array => H(DOMAIN.partnerId, new CE().b32(statementPk))

/**
 * `tag = H("hops/v1/partner-tag", b32(partner_id) ‖ b32(r))`, `r` 32 fresh bytes from the CSPRNG per signed message (reused on that
 * message's retries). An organic client runs the same code with a fresh random `partner_id`.
 */
export const partnerTag = (partnerId: Uint8Array, r: Uint8Array): Uint8Array => H(DOMAIN.tag, new CE().b32(partnerId).b32(r))

/** A fresh tag: `r` from the platform CSPRNG and, for organic traffic (no partner), a fresh random `partner_id` too. */
export const freshTag = (partnerId?: Uint8Array): { partnerId: Uint8Array; r: Uint8Array; tag: Uint8Array } => {
  const id = partnerId ?? new Uint8Array(randomBytes(32))
  const r = new Uint8Array(randomBytes(32))
  return { partnerId: id, r, tag: partnerTag(id, r) }
}

/**
 * `action_ref = H("hops/v1/partner-action", P ‖ str(variant) ‖ b32(SHA-256(signature bytes)))`: the message's own signature appears verbatim in
 * the landed transaction, so the ledger needs no re-encoding. It names no account but points at the public transaction.
 */
export const actionRef = (deployment: Deployment, variant: string, signature: Uint8Array): Uint8Array =>
  H(DOMAIN.action, withPrefix(deployment).str(variant).b32(sha256(signature)))

// ------------------------------------------------------------------------------------------------------------------ coins

export type Coin = { denom: string; amount: string }

const DENOM = /^[a-zA-Z][a-zA-Z0-9/:._-]{1,127}$/

const parseCoins = (value: unknown, min: number, max: number): Coin[] => {
  if (!Array.isArray(value) || value.length < min || value.length > max) return fail('format', 'bad coin list length')
  const coins = value.map(coin => {
    if (!isRecord(coin)) return fail('format', 'a coin is an object')
    exactKeys(coin, ['denom', 'amount'])
    if (typeof coin.denom !== 'string' || !DENOM.test(coin.denom)) fail('format', 'bad denom')
    if (parseUint128(coin.amount) === undefined) fail('format', 'bad amount')
    return { denom: coin.denom as string, amount: coin.amount as string }
  })
  if (!isCanonicalCoins(coins)) fail('format', 'coins must be sorted by denomination, unique and non-zero')
  return coins
}

/** Sorted by denomination bytes (the canonical order); does not merge or drop. */
export const sortCoins = (coins: readonly Coin[]): Coin[] => [...coins].sort((a, b) => compareUtf8(a.denom, b.denom))

export const equalCoins = (a: readonly Coin[], b: readonly Coin[]): boolean => {
  const left = sortCoins(a)
  const right = sortCoins(b)
  return left.length === right.length && left.every((coin, index) => coin.denom === right[index].denom && BigInt(coin.amount) === BigInt(right[index].amount))
}

export const amountOf = (coins: readonly Coin[], denom: string): bigint =>
  coins.filter(coin => coin.denom === denom).reduce((sum, coin) => sum + BigInt(coin.amount), 0n)

// ------------------------------------------------------------------------------------------------------------------ receipt

export type ReceiptFee = { policy_version: number; bps: number; coins: Coin[] }

export type ReceiptFields = {
  v: 1
  operator: string
  receipt_key: string
  tag: string
  action_ref: string
  kind: ReceiptKind
  fee: ReceiptFee
  accepted_height: number
  expiry_height: number
  disposition: Disposition
}

/** The partner receipt (v1). It never names an account, nonce, transaction, client IP, Origin, wall-clock time or partner. */
export type PartnerReceipt = ReceiptFields & { signature: string }

/**
 * `receipt_digest = H("hops/v1/partner-receipt", P ‖ str(operator) ‖ b32(receipt_key) ‖ b32(tag) ‖ b32(action_ref) ‖ u8(kind) ‖
 * u64(policy_version) ‖ u16(bps) ‖ u32(n) ‖ (str(denom) ‖ u128(amount))* ‖ u64(accepted_height) ‖ u64(expiry_height) ‖ u8(disposition))`.
 */
export const receiptDigest = (deployment: Deployment, fields: ReceiptFields): Uint8Array =>
  H(DOMAIN.receipt, withPrefix(deployment).str(fields.operator).b32(fromHex32(fields.receipt_key)).b32(fromHex32(fields.tag))
    .b32(fromHex32(fields.action_ref)).u8(RECEIPT_KINDS[fields.kind]).u64(fields.fee.policy_version).u16(fields.fee.bps)
    .coins(fields.fee.coins).u64(fields.accepted_height).u64(fields.expiry_height).u8(DISPOSITIONS[fields.disposition]))

const RECEIPT_KEYS = ['v', 'operator', 'receipt_key', 'tag', 'action_ref', 'kind', 'fee', 'accepted_height', 'expiry_height', 'disposition', 'signature'] as const

/** Strict parse of a receipt (the JSON of revshare §2.4); a `null` entry of `partner_receipts` is not a receipt and is refused here. */
export const parseReceipt = (value: unknown): PartnerReceipt => {
  if (!isRecord(value)) return fail('format', 'a receipt is an object')
  exactKeys(value, RECEIPT_KEYS)
  if (value.v !== FORMAT_VERSION) fail('format', 'unknown receipt version')
  if (!isChainAddress(value.operator)) fail('format', 'bad operator address')
  for (const key of ['receipt_key', 'tag', 'action_ref'] as const) if (!isHex32(value[key])) fail('format', `bad ${key}`)
  if (value.kind === 'withdraw') fail('reserved_kind', 'kind withdraw is reserved')
  if (!isReceiptKind(value.kind)) fail('format', 'bad kind')
  if (!isRecord(value.fee)) return fail('format', 'bad fee')
  exactKeys(value.fee, ['policy_version', 'bps', 'coins'])
  if (!isU64Number(value.fee.policy_version)) fail('format', 'bad policy_version')
  if (!Number.isInteger(value.fee.bps) || (value.fee.bps as number) < 0 || (value.fee.bps as number) > 1_000) fail('format', 'bad bps')
  const coins = parseCoins(value.fee.coins, 1, MAX_FEE_COINS)
  if (!isU64Number(value.accepted_height) || !isU64Number(value.expiry_height)) fail('format', 'bad height')
  if (!(typeof value.disposition === 'string' && value.disposition in DISPOSITIONS)) fail('format', 'bad disposition')
  if (typeof value.signature !== 'string') fail('format', 'bad signature')
  let signature: Uint8Array
  try {
    signature = fromBase64(value.signature as string)
  } catch {
    return fail('format', 'bad signature encoding')
  }
  if (signature.length !== 64) fail('format', 'a receipt signature is 64 bytes')
  return {
    v: 1, operator: value.operator as string, receipt_key: value.receipt_key as string, tag: value.tag as string, action_ref: value.action_ref as string,
    kind: value.kind as ReceiptKind, fee: { policy_version: value.fee.policy_version as number, bps: value.fee.bps as number, coins },
    accepted_height: value.accepted_height as number, expiry_height: value.expiry_height as number, disposition: value.disposition as Disposition,
    signature: value.signature as string,
  }
}

const withoutSignature = (receipt: PartnerReceipt): ReceiptFields => {
  const { signature: _signature, ...fields } = receipt
  return fields
}

/** `signature = Ed25519(receipt_sk, receipt_digest)`; `receiptSeed` is the node's memory-only key. */
export const signReceipt = (deployment: Deployment, fields: ReceiptFields, receiptSeed: Uint8Array): PartnerReceipt => {
  if (!equalBytes(ed25519PublicKey(receiptSeed), fromHex32(fields.receipt_key))) fail('key', 'receipt_key is not the signing key')
  const receipt = { ...fields, signature: toBase64(ed25519Sign(receiptSeed, receiptDigest(deployment, fields))) }
  return parseReceipt(receipt)
}

export const verifyReceiptSignature = (deployment: Deployment, receipt: PartnerReceipt): boolean => {
  try {
    return ed25519Verify(fromHex32(receipt.receipt_key), receiptDigest(deployment, withoutSignature(receipt)), fromBase64(receipt.signature))
  } catch {
    return false
  }
}

// ------------------------------------------------------------------------------------------------------------------ node side

/**
 * The relay request's optional `receipt_tags` (N1): exactly one lowercase 32-byte hex tag per message, or absent / `null`.
 * Returns the tags, `null` when none were sent, or `'invalid'` (the node answers `400 INVALID_REQUEST`, no partial acceptance).
 */
export const parseReceiptTags = (value: unknown, messageCount: number): string[] | null | 'invalid' => {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length !== messageCount || messageCount < 1 || messageCount > MAX_RELAY_MESSAGES) return 'invalid'
  return value.every(isHex32) ? (value as string[]) : 'invalid'
}

/** The fee a message pays, as its signature binds it: `fee_authorization.protocol_fees` when non-empty, else null. */
export const feeOfMessage = (body: unknown): ReceiptFee | null => {
  if (!isRecord(body) || !isRecord(body.fee_authorization)) return null
  const auth = body.fee_authorization
  if (!Array.isArray(auth.protocol_fees) || auth.protocol_fees.length === 0) return null
  if (!isU64Number(auth.policy_version) || !Number.isInteger(auth.protocol_fee_bps)) return null
  try {
    return { policy_version: auth.policy_version, bps: auth.protocol_fee_bps as number, coins: parseCoins(auth.protocol_fees, 1, MAX_FEE_COINS) }
  } catch {
    return null
  }
}

/**
 * The receipt fields for one relayed message, or `null` when it gets none (N1-N4):
 * - a held duplicate (a copy of a message the node already holds, `duplicate: true`) gets `null`, so one held call relayed again under other
 *   tags never earns receipts for several partner ids;
 * - a message that is no `account_call` / `agent_execute`, or pays no protocol fee, gets `null`;
 * - a refusal or `CHAIN_REFUSED` carries no receipts at all (the caller never asks).
 */
export const receiptFieldsFor = (deployment: Deployment, input: {
  operator: string
  receiptKey: Uint8Array
  tag: string
  variant: string
  body: unknown
  acceptedHeight: number
  disposition: Disposition
  duplicate: boolean
}): ReceiptFields | null => {
  if (input.duplicate) return null
  if (!isReceiptKind(input.variant) || !isRecord(input.body)) return null
  const fee = feeOfMessage(input.body)
  if (!fee || typeof input.body.signature !== 'string' || !isU64Number(input.body.expiry_height) || !isHex32(input.tag)) return null
  let signature: Uint8Array
  try {
    signature = fromBase64(input.body.signature)
  } catch {
    return null
  }
  return {
    v: 1, operator: input.operator, receipt_key: toHex(input.receiptKey), tag: input.tag, action_ref: toHex(actionRef(deployment, input.variant, signature)),
    kind: input.variant, fee, accepted_height: input.acceptedHeight, expiry_height: input.body.expiry_height, disposition: input.disposition,
  }
}

// ------------------------------------------------------------------------------------------------------------------ certificate

/**
 * The node's statement of its receipt key, signed with the hot `attest_vk` (SLH-DSA-SHA2-128s) through the typed signer request `receipt_key`:
 * `receipt_key_digest = H("hops/v1/sig/node-receipt-key", P ‖ str(node) ‖ b32(receipt_key) ‖ u64(signed_height))`. `GET /node` serves it as
 * `receipt_key` and `receipt_key_signature { signed_height, signature }`; the uploader forwards it once per `(operator, receipt_key, signed_height)`.
 */
export type ReceiptKeyCertificate = { v: 1; operator: string; receipt_key: string; signed_height: number; signature: string }

export const receiptKeyDigest = (deployment: Deployment, node: string, receiptKey: Uint8Array, signedHeight: number): Uint8Array =>
  H(DOMAIN.receiptKey, withPrefix(deployment).str(node).b32(receiptKey).u64(signedHeight))

export const parseCertificate = (value: unknown): ReceiptKeyCertificate => {
  if (!isRecord(value)) return fail('format', 'a certificate is an object')
  exactKeys(value, ['v', 'operator', 'receipt_key', 'signed_height', 'signature'])
  if (value.v !== FORMAT_VERSION) fail('format', 'unknown certificate version')
  if (!isChainAddress(value.operator)) fail('format', 'bad operator address')
  if (!isHex32(value.receipt_key)) fail('format', 'bad receipt_key')
  if (!isU64Number(value.signed_height)) fail('format', 'bad signed_height')
  let signature: Uint8Array
  try {
    signature = fromBase64(value.signature as string)
  } catch {
    return fail('format', 'bad certificate signature encoding')
  }
  if (signature.length !== SLH_DSA_SHA2_128S.sigBytes) fail('format', 'a certificate signature is 7,856 bytes')
  return { v: 1, operator: value.operator as string, receipt_key: value.receipt_key as string, signed_height: value.signed_height as number, signature: value.signature as string }
}

/** The certificate as `GET /node` serves it, with the operator from the registry. */
export const certificateFromNode = (operator: string, node: { receipt_key: unknown; receipt_key_signature: unknown }): ReceiptKeyCertificate => {
  if (!isRecord(node.receipt_key_signature)) return fail('format', 'bad receipt_key_signature')
  return parseCertificate({ v: 1, operator, receipt_key: node.receipt_key, signed_height: node.receipt_key_signature.signed_height, signature: node.receipt_key_signature.signature })
}

export const verifyCertificate = (deployment: Deployment, cert: ReceiptKeyCertificate, attestVk: Uint8Array): boolean => {
  try {
    return slhVerify(SLH_DSA_SHA2_128S, receiptKeyDigest(deployment, cert.operator, fromHex32(cert.receipt_key), cert.signed_height),
      fromBase64(cert.signature), attestVk)
  } catch {
    return false
  }
}

export const certificateCovers = (cert: ReceiptKeyCertificate, receipt: PartnerReceipt): boolean =>
  cert.operator === receipt.operator && cert.receipt_key === receipt.receipt_key && Math.abs(receipt.accepted_height - cert.signed_height) <= CERT_WINDOW_BLOCKS

// ------------------------------------------------------------------------------------------------------------------ rounding

/**
 * Rounds down to the grid (default R10): the largest `floor(m · 10^e / 100)` with `m` in the grid and `e ≥ 0` that is at most `x`, or 0.
 * For `x ≥ 100` that is `m · 10^(digits − 3)`; below 100 the integer points 1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 25, 31, 40, 50, 63, 80.
 */
export const gridFloor = (x: bigint, grid: readonly number[] = R10_GRID): bigint => {
  if (x <= 0n) return 0n
  let best = 0n
  const digits = x.toString().length
  for (const e of [digits - 3, digits - 2, digits - 1].filter(value => value >= -2)) {
    for (const mantissa of grid) {
      const value = e >= 0 ? BigInt(mantissa) * 10n ** BigInt(e) : BigInt(mantissa) / 10n ** BigInt(-e)
      if (value <= x && value > best) best = value
    }
  }
  return best
}

export const r10Floor = (x: bigint): bigint => gridFloor(x, R10_GRID)

/** The ladder `{1, 2, 5} × 10^k` (`ladder.ts`), rounded down; 0 stays 0. */
export const ladderFloor = (x: bigint): bigint => {
  if (x <= 0n) return 0n
  let best = 0n
  for (let power = 1n; power <= x; power *= 10n) for (const step of [1n, 2n, 5n]) if (step * power <= x) best = step * power
  return best
}

/** `bucket`: the receipt's fee in listed coins, rounded down to the grid. Format v1 counts the `rune` coin; any other coin counts 0. */
export const bucketOf = (fee: ReceiptFee, grid: readonly number[] = R10_GRID): bigint => gridFloor(amountOf(fee.coins, RUNE), grid)

// ------------------------------------------------------------------------------------------------------------------ periods

export type PeriodParams = { genesis_height: number; blocks: number }

export const periodOf = (height: number, params: PeriodParams): number =>
  height < params.genesis_height ? -1 : Math.floor((height - params.genesis_height) / params.blocks)

/** The landing heights of period `p`: `[from, end)`, `end` = E. */
export const periodRange = (period: number, params: PeriodParams): { from: number; end: number } => ({
  from: params.genesis_height + period * params.blocks, end: params.genesis_height + (period + 1) * params.blocks,
})

/** `S = E + 28,900`: the block whose hash seeds the period's sample. */
export const seedHeight = (period: number, params: PeriodParams): number => periodRange(period, params).end + TIMELINE.seedOffset

// ------------------------------------------------------------------------------------------------------------------ rows

/** `leaf = H("hops/v1/partner-row", b32(action_ref) ‖ b32(r) ‖ b32(receipt_digest))`: it hides its row because `r` is secret. */
export const rowLeaf = (actionRefBytes: Uint8Array, r: Uint8Array, digest: Uint8Array): Uint8Array =>
  H(DOMAIN.row, new CE().b32(actionRefBytes).b32(r).b32(digest))

/** What the client uploads to the partner, one row per landed action: the partner never sees `action_ref`, `r`, the receipt or the exact fee. */
export type PartnerRow = { v: 1; period: number; operator: string; kind: ReceiptKind; bucket: string; leaf: string; sealed: string }

/** What `sealed` opens to, for the verifiers only. */
export type RowOpening = { v: 1; action_ref: string; r: string; receipt: PartnerReceipt }

export const parseRow = (value: unknown): PartnerRow => {
  if (!isRecord(value)) return fail('format', 'a row is an object')
  exactKeys(value, ['v', 'period', 'operator', 'kind', 'bucket', 'leaf', 'sealed'])
  if (value.v !== FORMAT_VERSION) fail('format', 'unknown row version')
  if (!isU64Number(value.period)) fail('format', 'bad period')
  if (!isChainAddress(value.operator)) fail('format', 'bad operator')
  if (!isReceiptKind(value.kind)) fail('format', 'bad kind')
  if (parseUint128(value.bucket) === undefined) fail('format', 'bad bucket')
  if (!isHex32(value.leaf)) fail('format', 'bad leaf')
  try {
    fromBase64(value.sealed as string)
  } catch {
    return fail('format', 'bad sealed encoding')
  }
  return value as PartnerRow
}

export const parseOpening = (value: unknown): RowOpening => {
  if (!isRecord(value)) return fail('opening', 'an opening is an object')
  exactKeys(value, ['v', 'action_ref', 'r', 'receipt'])
  if (value.v !== FORMAT_VERSION) fail('opening', 'unknown opening version')
  if (!isHex32(value.action_ref) || !isHex32(value.r)) fail('opening', 'bad action_ref or r')
  return { v: 1, action_ref: value.action_ref as string, r: value.r as string, receipt: parseReceipt(value.receipt) }
}

/** The seal's associated data: binds the opening to its row, its partner and its deployment. */
export const sealAad = (deployment: Deployment, partnerId: Uint8Array, row: Pick<PartnerRow, 'period' | 'operator' | 'kind' | 'bucket' | 'leaf'>): Uint8Array =>
  H(DOMAIN.sealAad, withPrefix(deployment).b32(partnerId).u64(row.period).str(row.operator).u8(RECEIPT_KINDS[row.kind]).u128(BigInt(row.bucket))
    .b32(fromHex32(row.leaf)))

const ZERO_NONCE = new Uint8Array(12)

const aeadSeal = (key: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array => {
  const cipher = createCipheriv('chacha20-poly1305', key, ZERO_NONCE, { authTagLength: 16 })
  cipher.setAAD(aad, { plaintextLength: plaintext.length })
  return concatBytes(cipher.update(plaintext), cipher.final(), cipher.getAuthTag())
}

const aeadOpen = (key: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array => {
  if (sealed.length < 16) fail('seal', 'sealed data too short')
  const decipher = createDecipheriv('chacha20-poly1305', key, ZERO_NONCE, { authTagLength: 16 })
  decipher.setAuthTag(sealed.subarray(sealed.length - 16))
  decipher.setAAD(aad, { plaintextLength: sealed.length - 16 })
  try {
    return concatBytes(decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final())
  } catch {
    return fail('seal', 'authentication failed')
  }
}

const sealKek = (shared: Uint8Array, epk: Uint8Array, vpk: Uint8Array): Uint8Array =>
  new Uint8Array(hkdfSync('sha256', shared, concatBytes(epk, vpk), utf8(DOMAIN.sealKek), 32))

const SEAL_RECIPIENT_BYTES = 32 + 32 + 48
export const MAX_SEAL_RECIPIENTS = 16

/**
 * Multi-recipient seal to the verifiers' X25519 keys (X25519 + HKDF-SHA-256 + ChaCha20-Poly1305):
 *
 *   sealed = u8(1) ‖ u8(n) ‖ n × (vpk_i ‖ epk_i ‖ wrap_i) ‖ ct
 *   kek_i  = HKDF-SHA-256(ikm = X25519(esk_i, vpk_i), salt = epk_i ‖ vpk_i, info = "hops/v1/partner-seal/kek", 32)
 *   wrap_i = ChaCha20-Poly1305(kek_i, nonce 0^12, aad, cek)            (48 bytes)
 *   ct     = ChaCha20-Poly1305(cek, nonce 0^12, aad, plaintext)
 *
 * The recipients are sorted by `vpk` bytes and unique; `cek` and every `esk_i` are fresh per seal, so the zero nonce is used once per key.
 * `randomness` exists for the golden vectors only.
 */
export const seal = (plaintext: Uint8Array, recipients: readonly Uint8Array[], aad: Uint8Array,
  randomness?: { cek: Uint8Array; ephemeral: readonly Uint8Array[] }): Uint8Array => {
  if (recipients.length < 1 || recipients.length > MAX_SEAL_RECIPIENTS) fail('seal', 'between 1 and 16 recipients')
  const sorted = [...recipients].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  for (let index = 1; index < sorted.length; index++) if (equalBytes(sorted[index - 1], sorted[index])) fail('seal', 'duplicate recipient')
  const cek = randomness?.cek ?? new Uint8Array(randomBytes(32))
  need32(cek, 'The content key')
  const parts: Uint8Array[] = [Uint8Array.of(FORMAT_VERSION, sorted.length)]
  sorted.forEach((vpk, index) => {
    const esk = randomness?.ephemeral[index] ?? new Uint8Array(randomBytes(32))
    const epk = x25519PublicKey(esk)
    parts.push(vpk, epk, aeadSeal(sealKek(x25519(esk, vpk), epk, vpk), aad, cek))
  })
  parts.push(aeadSeal(cek, aad, plaintext))
  return concatBytes(...parts)
}

/** Opens a seal with one verifier's X25519 secret key; throws `FormatError('seal')` on any failure. */
export const openSeal = (sealed: Uint8Array, aad: Uint8Array, verifierSecret: Uint8Array): Uint8Array => {
  if (sealed.length < 2 || sealed[0] !== FORMAT_VERSION) fail('seal', 'unknown seal version')
  const count = sealed[1]
  const header = 2 + count * SEAL_RECIPIENT_BYTES
  if (count < 1 || count > MAX_SEAL_RECIPIENTS || sealed.length < header + 16) fail('seal', 'bad seal header')
  const own = x25519PublicKey(verifierSecret)
  for (let index = 0; index < count; index++) {
    const offset = 2 + index * SEAL_RECIPIENT_BYTES
    const vpk = sealed.subarray(offset, offset + 32)
    if (index > 0 && Buffer.compare(Buffer.from(sealed.subarray(offset - SEAL_RECIPIENT_BYTES, offset - SEAL_RECIPIENT_BYTES + 32)), Buffer.from(vpk)) >= 0) {
      fail('seal', 'recipients not sorted')
    }
    if (!equalBytes(vpk, own)) continue
    const epk = sealed.subarray(offset + 32, offset + 64)
    const cek = aeadOpen(sealKek(x25519(verifierSecret, epk), epk, vpk), aad, sealed.subarray(offset + 64, offset + SEAL_RECIPIENT_BYTES))
    return aeadOpen(cek, aad, sealed.subarray(header))
  }
  return fail('seal', 'not sealed to this verifier')
}

/**
 * The client's row for one landed action (C4): leaf, bucket and the opening `(action_ref, r, receipt)` sealed to the registry's verifier keys.
 * The client calls it only after it saw its own transaction land with code 0 at a relayer of the receipt's operator.
 */
export const buildRow = (deployment: Deployment, input: {
  partnerId: Uint8Array
  period: number
  receipt: PartnerReceipt
  r: Uint8Array
  verifierKeys: readonly Uint8Array[]
  grid?: readonly number[]
  randomness?: { cek: Uint8Array; ephemeral: readonly Uint8Array[] }
}): PartnerRow => {
  const receipt = parseReceipt(input.receipt)
  if (!equalBytes(partnerTag(input.partnerId, input.r), fromHex32(receipt.tag))) fail('tag', 'the receipt carries another tag')
  const leaf = toHex(rowLeaf(fromHex32(receipt.action_ref), input.r, receiptDigest(deployment, withoutSignature(receipt))))
  const meta = { period: input.period, operator: receipt.operator, kind: receipt.kind, bucket: bucketOf(receipt.fee, input.grid).toString(), leaf }
  const opening: RowOpening = { v: 1, action_ref: receipt.action_ref, r: toHex(input.r), receipt }
  const sealed = seal(jcsBytes(opening), input.verifierKeys, sealAad(deployment, input.partnerId, meta), input.randomness)
  return { v: 1, ...meta, sealed: toBase64(sealed) }
}

/** The verifier side of `buildRow`: opens the seal and checks the opening's own form (JCS). */
export const openRow = (deployment: Deployment, partnerId: Uint8Array, row: PartnerRow, verifierSecret: Uint8Array): RowOpening => {
  const plaintext = openSeal(fromBase64(row.sealed), sealAad(deployment, partnerId, row), verifierSecret)
  const text = Buffer.from(plaintext).toString('utf8')
  const value = (() => {
    try {
      return parseCanonicalJson(text)
    } catch {
      return fail('opening', 'the opening is not canonical JSON')
    }
  })()
  return parseOpening(value)
}

export const receiptDigestOf = (deployment: Deployment, receipt: PartnerReceipt): Uint8Array => receiptDigest(deployment, withoutSignature(receipt))

// ------------------------------------------------------------------------------------------------------------------ Merkle

export const merkleNode = (left: Uint8Array, right: Uint8Array): Uint8Array => H(DOMAIN.node, new CE().b32(left).b32(right))

/** The root of an empty tree (a statement without rows). */
export const EMPTY_ROOT: Uint8Array = H(DOMAIN.empty)

const compareBytes = (a: Uint8Array, b: Uint8Array): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** Leaves sorted strictly increasing by value, duplicates dropped (the same row uploaded twice is one row). */
export const sortLeaves = (leaves: readonly Uint8Array[]): Uint8Array[] => {
  const sorted = [...leaves].sort(compareBytes)
  return sorted.filter((leaf, index) => index === 0 || compareBytes(sorted[index - 1], leaf) !== 0)
}

const assertStrict = (leaves: readonly Uint8Array[]): void => {
  for (let index = 1; index < leaves.length; index++) if (compareBytes(leaves[index - 1], leaves[index]) >= 0) fail('order', 'leaves must be strictly increasing')
}

const levelsOf = (leaves: readonly Uint8Array[]): Uint8Array[][] => {
  const levels: Uint8Array[][] = [[...leaves]]
  while (levels[levels.length - 1].length > 1) {
    const below = levels[levels.length - 1]
    const above: Uint8Array[] = []
    for (let index = 0; index < below.length; index += 2) above.push(index + 1 < below.length ? merkleNode(below[index], below[index + 1]) : below[index])
    levels.push(above)
  }
  return levels
}

/** Inner nodes `H("hops/v1/partner-node", b32(left) ‖ b32(right))`; an odd last node is promoted. The leaves must be strictly increasing. */
export const merkleRoot = (leaves: readonly Uint8Array[]): Uint8Array => {
  assertStrict(leaves)
  if (leaves.length === 0) return EMPTY_ROOT
  const levels = levelsOf(leaves)
  return levels[levels.length - 1][0]
}

/** The siblings of leaf `index`, bottom up; a promoted level has none. */
export const merklePath = (leaves: readonly Uint8Array[], index: number): Uint8Array[] => {
  assertStrict(leaves)
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) fail('index', 'index outside the tree')
  const path: Uint8Array[] = []
  let position = index
  for (const level of levelsOf(leaves).slice(0, -1)) {
    const sibling = position ^ 1
    if (sibling < level.length) path.push(level[sibling])
    position >>= 1
  }
  return path
}

export const verifyMerklePath = (leaf: Uint8Array, index: number, count: number, path: readonly Uint8Array[], root: Uint8Array): boolean => {
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 0 || index >= count) return false
  let node = leaf
  let position = index
  let width = count
  let used = 0
  while (width > 1) {
    const sibling = position ^ 1
    if (sibling < width) {
      if (used >= path.length || path[used].length !== 32) return false
      node = position & 1 ? merkleNode(path[used], node) : merkleNode(node, path[used])
      used++
    }
    position >>= 1
    width = Math.ceil(width / 2)
  }
  return used === path.length && equalBytes(node, root)
}

// ------------------------------------------------------------------------------------------------------------------ sample

export type SampleParams = { min: number; rate_bps: number; max: number }

/** `k = clamp(ceil(rate · leaf_count), min, max)`, and never more than the tree holds. */
export const sampleSize = (count: number, params: SampleParams): number => {
  if (count <= 0) return 0
  const wanted = Math.ceil((count * params.rate_bps) / 10_000)
  return Math.min(count, Math.max(params.min, Math.min(params.max, wanted)))
}

/** Index `j_t = H("hops/v1/partner-sample", b32(seed) ‖ b32(partner_id) ‖ b32(root) ‖ u32(t)) mod leaf_count`, taken until `k` distinct ones. */
export const sampleIndexes = (seed: Uint8Array, partnerId: Uint8Array, root: Uint8Array, count: number, k: number): number[] => {
  if (k > count) fail('sample', 'more samples than rows')
  const chosen = new Set<number>()
  for (let t = 0; chosen.size < k; t++) {
    if (t > 0xffffffff) fail('sample', 'sample index space exhausted')
    chosen.add(Number(readBigEndian(H(DOMAIN.sample, new CE().b32(seed).b32(partnerId).b32(root).u32(t))) % BigInt(count)))
  }
  return [...chosen].sort((a, b) => a - b)
}

// ------------------------------------------------------------------------------------------------------------------ statements

/**
 * The public statement (§5): partner id, period, root, the leaf count rounded down to R10, the RUNE total rounded down to the ladder,
 * the payout address and the signature. No per-node and no per-coin numbers.
 */
export type PublicStatement = {
  v: 1
  partner_id: string
  period: number
  root: string
  leaf_count: number
  rune_total: string
  payout_address: string
  signature: string
}

/** To the verifiers only (§5): the exact count, Σ bucket, and per operator Σ bucket and count; bound to the public statement by its hash. */
export type VerifierStatement = {
  v: 1
  partner_id: string
  period: number
  root: string
  statement_sha256: string
  leaf_count: number
  bucket_total: string
  per_operator: Array<{ operator: string; count: number; bucket_total: string }>
  signature: string
}

const bodyDigest = (domain: string, body: Record<string, unknown>): Uint8Array => H(domain, new CE().bytes(jcsBytes(body)))

/** Signing message of a statement: `H("hops/v1/partner-statement", bytes(JCS(statement without signature)))`. */
export const statementDigest = (statement: Omit<PublicStatement, 'signature'> | PublicStatement): Uint8Array => {
  const { signature: _signature, ...body } = statement as PublicStatement
  return bodyDigest(DOMAIN.statement, body)
}

export const verifierStatementDigest = (statement: Omit<VerifierStatement, 'signature'> | VerifierStatement): Uint8Array => {
  const { signature: _signature, ...body } = statement as VerifierStatement
  return bodyDigest(DOMAIN.verifierStatement, body)
}

/** The hash pinned in the registry before the seed: SHA-256 of the signed public statement's JCS bytes. */
export const statementSha256 = (statement: PublicStatement): string => toHex(sha256(jcsBytes(statement)))

export const parsePublicStatement = (value: unknown): PublicStatement => {
  if (!isRecord(value)) return fail('format', 'a statement is an object')
  exactKeys(value, ['v', 'partner_id', 'period', 'root', 'leaf_count', 'rune_total', 'payout_address', 'signature'])
  if (value.v !== FORMAT_VERSION || !isHex32(value.partner_id) || !isU64Number(value.period) || !isHex32(value.root) || !isU64Number(value.leaf_count)
    || parseUint128(value.rune_total) === undefined || !isChainAddress(value.payout_address) || typeof value.signature !== 'string') {
    fail('format', 'bad public statement')
  }
  return value as PublicStatement
}

export const parseVerifierStatement = (value: unknown): VerifierStatement => {
  if (!isRecord(value)) return fail('format', 'a statement is an object')
  exactKeys(value, ['v', 'partner_id', 'period', 'root', 'statement_sha256', 'leaf_count', 'bucket_total', 'per_operator', 'signature'])
  if (value.v !== FORMAT_VERSION || !isHex32(value.partner_id) || !isU64Number(value.period) || !isHex32(value.root) || !isHex32(value.statement_sha256)
    || !isU64Number(value.leaf_count) || parseUint128(value.bucket_total) === undefined || !Array.isArray(value.per_operator) || typeof value.signature !== 'string') {
    fail('format', 'bad verifier statement')
  }
  const rows = value.per_operator as unknown[]
  rows.forEach((entry, index) => {
    if (!isRecord(entry)) return fail('format', 'bad per_operator entry')
    exactKeys(entry, ['operator', 'count', 'bucket_total'])
    if (!isChainAddress(entry.operator) || !isU64Number(entry.count) || parseUint128(entry.bucket_total) === undefined) fail('format', 'bad per_operator entry')
    if (index > 0 && compareUtf8((rows[index - 1] as { operator: string }).operator, entry.operator as string) >= 0) {
      fail('format', 'per_operator must be sorted by operator and unique')
    }
  })
  return value as VerifierStatement
}

export const signBody = <T extends Record<string, unknown>>(digest: (body: T) => Uint8Array, body: T, seed: Uint8Array): T & { signature: string } =>
  ({ ...body, signature: toBase64(ed25519Sign(seed, digest(body))) })

export const verifyBodySignature = (digest: Uint8Array, signature: string, publicKey: Uint8Array): boolean => {
  try {
    return ed25519Verify(publicKey, digest, fromBase64(signature))
  } catch {
    return false
  }
}

// ------------------------------------------------------------------------------------------------------------------ registry entry, dispute

/** The registry entry's signing message: `H("hops/v1/partner-entry", bytes(JCS(entry without self_signature and rotated_from.signature)))`. */
export const entryDigest = (entry: Record<string, unknown>): Uint8Array => {
  const { self_signature: _self, rotated_from: rotated, ...rest } = entry
  const body: Record<string, unknown> = { ...rest }
  if (isRecord(rotated)) body.rotated_from = { partner_id: rotated.partner_id }
  return bodyDigest(DOMAIN.entry, body)
}

/** A partner's dispute claim: `H("hops/v1/partner-dispute", bytes(JCS(claim without signature)))`. */
export const disputeDigest = (claim: Record<string, unknown>): Uint8Array => {
  const { signature: _signature, ...body } = claim
  return bodyDigest(DOMAIN.dispute, body)
}

export { fromHex, fromHex32, toHex, fromBase64, toBase64 }
