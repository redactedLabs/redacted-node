import { isAccountAddress } from '../../v2/node/contract'
import { fromBase64, isHex32, isHex48, isRecord, MAX_U128 } from '../primitives/bytes'
import { compareUtf8 } from '../primitives/ce'

/**
 * Strict JSON schemas for the proxy's messages (spec §2.2, §6.6), written as parser combinators. A parser checks a value
 * and returns its canonical form: objects with exactly the declared fields in declaration order, absent `Option`s as
 * `null`, and every scalar in its one JSON spelling. Unknown fields are refused (the contracts' `cw_serde` refuses them
 * too). The node re-serializes every relayed message from these canonical forms before it broadcasts (privacy rule N3),
 * so a client's field order, whitespace or way of writing an absent option leaves no mark.
 *
 * The shapes are WP-C's freeze 3 schemas (spec §6.6's Rust types under `cw_serde`: snake_case names, externally tagged
 * enums, unit variants as strings). Every parser records its shape (`shapeOf`), so that protocol/freeze3.test.ts can
 * compare the node's schemas with WP-C's JSON schemas field by field.
 */

export class SchemaError extends Error {
  constructor(readonly path: string, message: string) {
    super(`${path}: ${message}`)
    this.name = 'SchemaError'
  }
}

export type Parser<T = unknown> = (value: unknown, path: string) => T

/** What a parser accepts, structurally (the JSON type of a leaf, the fields of a struct, the variants of an enum). */
export type Shape =
  | { kind: 'leaf'; json: 'string' | 'integer' | 'boolean' }
  | { kind: 'option'; inner: Parser }
  | { kind: 'list'; item: Parser }
  | { kind: 'struct'; fields: ReadonlyArray<FieldSpec> }
  | { kind: 'tagged'; variants: Readonly<Record<string, Parser>> }
  | { kind: 'unit'; values: readonly string[] }

const SHAPES = new WeakMap<Parser, Shape>()
const shaped = <P extends Parser>(parser: P, shape: Shape): P => {
  SHAPES.set(parser, shape)
  return parser
}
export const shapeOf = (parser: Parser): Shape | undefined => SHAPES.get(parser)
/** A parser with an extra check on its result that keeps the base parser's shape (sorted lists and the like). */
export const refine = <T>(base: Parser<T>, check: (parsed: T, path: string) => void): Parser<T> =>
  shaped((value: unknown, path: string) => {
    const parsed = base(value, path)
    check(parsed, path)
    return parsed
  }, SHAPES.get(base) as Shape)
const STRING: Shape = { kind: 'leaf', json: 'string' }
const INTEGER: Shape = { kind: 'leaf', json: 'integer' }

/** The address prefix of the deployment (`thor`, `sthor` on stagenet); set once at start. */
let addressPrefix = 'thor'
export const setAddressPrefix = (prefix: string): void => {
  if (!/^[a-z]{1,16}$/.test(prefix)) throw new Error('Invalid address prefix')
  addressPrefix = prefix
}
export const currentAddressPrefix = (): string => addressPrefix

export const hex32: Parser<string> = shaped((value, path) => {
  if (!isHex32(value)) throw new SchemaError(path, 'expected 64 lowercase hex characters')
  return value
}, STRING)

export const hex48: Parser<string> = shaped((value, path) => {
  if (!isHex48(value)) throw new SchemaError(path, 'expected 96 lowercase hex characters')
  return value
}, STRING)

export const address: Parser<string> = shaped((value, path) => {
  if (!isAccountAddress(value, addressPrefix)) throw new SchemaError(path, 'expected a canonical address')
  return value as string
}, STRING)

export const string = (maxLength: number, pattern?: RegExp): Parser<string> => shaped((value, path) => {
  if (typeof value !== 'string' || value.length > maxLength || (pattern && !pattern.test(value))) throw new SchemaError(path, 'invalid string')
  return value
}, STRING)

/**
 * A native denomination as the proxy's `util::valid_native_denom` takes it (`rune`, `btc-btc`, `x/ruji`, `thor.tcy`, and upper case such as
 * `ibc/27394F…` or a default-class token, errata E-84; open-all N7): 3 to 128 ASCII bytes, a letter first, then letters, digits and `/ : . _ -`.
 */
export const denom: Parser<string> = string(128, /^[A-Za-z][A-Za-z0-9/:._-]{2,127}$/)

export const uint128: Parser<string> = shaped((value, path) => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(value) || BigInt(value) > MAX_U128) throw new SchemaError(path, 'expected a Uint128 decimal string')
  return value
}, STRING)

export const positiveUint128: Parser<string> = refine(uint128, (parsed, path) => {
  if (parsed === '0') throw new SchemaError(path, 'expected a positive amount')
})

export const integer = (max: number, min = 0): Parser<number> => shaped((value, path) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new SchemaError(path, 'integer out of range')
  return value
}, INTEGER)

export const u8 = integer(0xff)
export const u16 = integer(0xffff)
export const u32 = integer(0xffffffff)
/** Heights, nonces and ids: JSON numbers (spec §2.2); every real one is far below 2^53. */
export const u64 = integer(Number.MAX_SAFE_INTEGER)

export const bool: Parser<boolean> = shaped((value, path) => {
  if (typeof value !== 'boolean') throw new SchemaError(path, 'expected a boolean')
  return value
}, { kind: 'leaf', json: 'boolean' })

/** Standard padded base64 of at most `maxBytes` (and at least `minBytes`) bytes, or exactly `exactBytes`. */
export const binary = (options: { maxBytes?: number; minBytes?: number; exactBytes?: number }): Parser<string> => shaped((value, path) => {
  if (typeof value !== 'string') throw new SchemaError(path, 'expected base64')
  let decoded: Uint8Array
  try { decoded = fromBase64(value) } catch (_error) { throw new SchemaError(path, 'expected padded base64') }
  if ((options.exactBytes !== undefined && decoded.length !== options.exactBytes) ||
      (options.maxBytes !== undefined && decoded.length > options.maxBytes) ||
      (options.minBytes !== undefined && decoded.length < options.minBytes)) throw new SchemaError(path, 'binary of the wrong length')
  return value
}, STRING)

export const option = <T>(parser: Parser<T>): Parser<T | null> =>
  shaped((value, path) => (value === undefined || value === null ? null : parser(value, path)), { kind: 'option', inner: parser })

export const list = <T>(item: Parser<T>, min: number, max: number): Parser<T[]> => shaped((value, path) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new SchemaError(path, `expected ${min} to ${max} items`)
  return value.map((entry, index) => item(entry, `${path}[${index}]`))
}, { kind: 'list', item })

/**
 * How a field is written in the canonical form, as serde writes it: always (an `Option` as `null` when absent), or
 * omitted when absent (`#[serde(default, skip_serializing_if = "Option::is_none")]`, `omit_none`), when empty
 * (`#[serde(default, skip_serializing_if = "Vec::is_empty")]`, `omit_empty`; absent reads as empty) or when false
 * (`#[serde(default, skip_serializing_if = "is_false")]`, `omit_false`; absent reads as false; errata E-98).
 */
export type FieldSpec = readonly [string, Parser] | readonly [string, Parser, 'omit_none' | 'omit_empty' | 'omit_false']

/** A struct: exactly these fields (absent `option`s allowed), in this order. */
export const struct = (fields: ReadonlyArray<FieldSpec>): Parser<Record<string, unknown>> => {
  const names = new Set(fields.map(([name]) => name))
  return shaped((value, path) => {
    if (!isRecord(value)) throw new SchemaError(path, 'expected an object')
    for (const key of Object.keys(value)) if (!names.has(key)) throw new SchemaError(`${path}.${key}`, 'unknown field')
    const out: Record<string, unknown> = {}
    for (const [name, parser, omit] of fields) {
      const raw = value[name]
      if (omit === 'omit_none' && (raw === undefined || raw === null)) continue
      if (omit === 'omit_empty') {
        const parsed = parser(raw === undefined || raw === null ? [] : raw, `${path}.${name}`)
        if (Array.isArray(parsed) && parsed.length === 0) continue
        out[name] = parsed
        continue
      }
      if (omit === 'omit_false') {
        // serde's `default` reads an absent field as false; a null is no bool.
        if (raw === undefined) continue
        const parsed = parser(raw, `${path}.${name}`)
        if (parsed !== false) out[name] = parsed
        continue
      }
      out[name] = parser(raw, `${path}.${name}`)
    }
    return out
  }, { kind: 'struct', fields })
}

/** An externally tagged enum of struct variants: `{ "variant": { ... } }`. */
export const tagged = (variants: Readonly<Record<string, Parser>>): Parser<Record<string, unknown>> => shaped((value, path) => {
  if (!isRecord(value) || Object.keys(value).length !== 1) throw new SchemaError(path, 'expected one variant')
  const [name] = Object.keys(value)
  const parser = variants[name]
  if (!parser) throw new SchemaError(`${path}.${name}`, 'unknown variant')
  return { [name]: parser(value[name], `${path}.${name}`) }
}, { kind: 'tagged', variants })

/** A unit enum: one of these strings. */
export const unit = <T extends string>(...values: T[]): Parser<T> => shaped((value, path) => {
  if (typeof value !== 'string' || !values.includes(value as T)) throw new SchemaError(path, `expected one of ${values.join(', ')}`)
  return value as T
}, { kind: 'unit', values })

const coinFields = struct([['denom', denom], ['amount', positiveUint128]])
export const coin: Parser<{ denom: string; amount: string }> = shaped((value, path) => {
  const parsed = coinFields(value, path)
  return { denom: parsed.denom as string, amount: parsed.amount as string }
}, SHAPES.get(coinFields) as Shape)

/** A coin list in the contract's canonical form: sorted by denomination bytes, unique, non-zero. */
export const coins = (max: number, min = 0): Parser<Array<{ denom: string; amount: string }>> => refine(list(coin, min, max), (parsed, path) => {
  for (let index = 1; index < parsed.length; index++) {
    if (compareUtf8(parsed[index - 1].denom, parsed[index].denom) >= 0) throw new SchemaError(path, 'coins must be sorted and unique')
  }
})

/** Strings sorted by their bytes and unique (policy lists). */
export const sortedStrings = (item: Parser<string>, max: number): Parser<string[]> => refine(list(item, 0, max), (parsed, path) => {
  for (let index = 1; index < parsed.length; index++) {
    if (compareUtf8(parsed[index - 1], parsed[index]) >= 0) throw new SchemaError(path, 'list must be sorted and unique')
  }
})

/** An empty struct `{}` (unit-like variants such as `Cancel {}`). */
export const empty: Parser<Record<string, never>> = shaped((value, path) => {
  if (!isRecord(value) || Object.keys(value).length !== 0) throw new SchemaError(path, 'expected {}')
  return {}
}, { kind: 'struct', fields: [] })
