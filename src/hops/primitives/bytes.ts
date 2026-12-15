/**
 * Byte helpers for the HOPS Strict v1 node (bunker/12-strict-spec.md §2.2).
 *
 * JSON forms: 32-byte values are lowercase hex of 64 characters without `0x` (`Hex32`), 48-byte keys are 96 characters
 * (`Hex48`), blobs are standard padded base64 (`Binary`), amounts are decimal strings (`Uint128`). Every parser here is
 * strict: another case, a prefix, whitespace or a wrong length is refused, never repaired.
 */

export type Hex32 = string
export type Hex48 = string

export const MAX_U64 = (1n << 64n) - 1n
export const MAX_U128 = (1n << 128n) - 1n

const HEX = /^(?:[0-9a-f]{2})*$/
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export const isHex32 = (value: unknown): value is Hex32 => typeof value === 'string' && value.length === 64 && HEX.test(value)
export const isHex48 = (value: unknown): value is Hex48 => typeof value === 'string' && value.length === 96 && HEX.test(value)

/** Lowercase hex of any even length (no prefix); throws on anything else. */
export const fromHex = (value: string): Uint8Array => {
  if (typeof value !== 'string' || !HEX.test(value)) throw new Error('Invalid hex')
  const out = new Uint8Array(value.length / 2)
  for (let index = 0; index < out.length; index++) out[index] = parseInt(value.slice(2 * index, 2 * index + 2), 16)
  return out
}

/** Exactly 32 bytes from a `Hex32`. */
export const fromHex32 = (value: string): Uint8Array => {
  if (!isHex32(value)) throw new Error('Invalid Hex32')
  return fromHex(value)
}

export const toHex = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')

/** Standard padded base64 (the JSON `Binary`); refuses url-safe, unpadded and whitespace forms. */
export const fromBase64 = (value: string): Uint8Array => {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64.test(value)) throw new Error('Invalid base64')
  const decoded = Buffer.from(value, 'base64')
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength)
}

export const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

export const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  let length = 0
  for (const part of parts) length += part.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export const equalBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index++) diff |= left[index] ^ right[index]
  return diff === 0
}

export const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value)

/** A big-endian unsigned integer of `length` bytes. */
export const bigEndian = (value: bigint, length: number): Uint8Array => {
  if (value < 0n || value >= 1n << BigInt(8 * length)) throw new Error('Integer out of range')
  const out = new Uint8Array(length)
  let rest = value
  for (let index = length - 1; index >= 0; index--) {
    out[index] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return out
}

export const readBigEndian = (bytes: Uint8Array): bigint => {
  let value = 0n
  for (const byte of bytes) value = (value << 8n) | BigInt(byte)
  return value
}

/** A JSON `Uint128`: a decimal string without sign, leading zeros or exponent, below 2^128. */
export const parseUint128 = (value: unknown): bigint | undefined => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed <= MAX_U128 ? parsed : undefined
}

/** A JSON `u64` height or nonce: a non-negative safe integer (heights stay far below 2^53). */
export const isU64Number = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
