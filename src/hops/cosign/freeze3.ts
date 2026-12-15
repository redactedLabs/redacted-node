import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The freezes `hops-cli cosign` checks a message against: every message it signs must validate against the schemas of the release the
 * proposal is for first. Each directory is read at run time and pinned twice: its SHA256SUMS file must hash to its pin below, and every
 * schema file read must match its line there. Another freeze is refused until a pin is moved or added on purpose.
 *
 * Release B (`--release b`, the default while release B is in service): freeze 3 v2.13.1 (spec/freeze/C-freeze3-schemas-v2.13.1,
 * source 515fb85 of release/b-expiry: the schemas of release B as stored on mainnet, proxy 55e0f604). C1 (2026-11-19): moved there
 * from v2.10 (2646216), which knew neither `node.set_payout` (E-79, v2.13) nor the other additions of E-77 and E-79.
 *
 * Release C (`--release c`): freeze 3 v2.14.1 (hops reports/final-audit-2026-11-18/freeze3-v2.14.1, source c9842fb of release/post-audit,
 * the cut of cb8f5e1 with errata E-128 to E-140). FU-N11 (KI-O2): with only v2.13.1 the tool refused release C's governance messages (the
 * E-89 node mimir keys `deposit_delay` and `return_delay`, E-90's `admit_own_return`, E-98/E-99's assets and policy forms). Of the three
 * schemas the tool reads only the proxy's execute message differs between the two; the timelock's execute and the proxy's migrate messages
 * are byte-equal, and no digest the tool computes changed. A message one freeze refuses and the other takes is refused with that said, so a
 * co-signer never signs against the wrong one. v2.14.1 changed no message against v2.14 (82a025d): of the three files only one description
 * of the proxy's execute message (E-128's plain name `sub-wallet`).
 */
export type FreezeRelease = 'b' | 'c'
export type Freeze3Pin = { release: FreezeRelease; version: string; sumsSha256: string; source: string; dir: string }
export const FREEZE3_PINS: Readonly<Record<FreezeRelease, Freeze3Pin>> = {
  b: { release: 'b', version: 'v2.13.1', sumsSha256: 'a9e9c112b0c6c8acfbf203af9a909c136926d36dccd38993e4fda66ec364a564', source: '515fb8551aa1b81dbccbae736193728cda4b6154', dir: 'freeze3-v2.13.1' },
  c: { release: 'c', version: 'v2.14.1', sumsSha256: '9fc81607543ac2616e0858397a2d9bc731e814b55de106315abd2ddff756da57', source: 'c9842fbfeb65a22b847f7f188a57a3ac10464378', dir: 'freeze3-v2.14.1' },
}
/** The release in service (release B, live until release C is stored): what `--release` is without the flag. */
export const DEFAULT_FREEZE_RELEASE: FreezeRelease = 'b'
/** Release B's pin (the default's), as before FU-N11. */
export const FREEZE3_VERSION = FREEZE3_PINS.b.version
export const FREEZE3_SUMS_SHA256 = FREEZE3_PINS.b.sumsSha256
export const FREEZE3_SOURCE = FREEZE3_PINS.b.source

/** `--release b|c` (absent: the release in service). */
export const parseFreezeRelease = (value: string | undefined): FreezeRelease => {
  if (value === undefined) return DEFAULT_FREEZE_RELEASE
  const release = value.trim().toLowerCase()
  if (release !== 'b' && release !== 'c') throw new Error('--release must be b or c (the release the proposal is for)')
  return release
}
const otherRelease = (release: FreezeRelease): FreezeRelease => (release === 'b' ? 'c' : 'b')

/**
 * The copies shipped with this tool (src/hops/cosign/freeze3-v2.13.1 and freeze3-v2.14.1): each the unchanged SHA256SUMS and SOURCE.txt
 * of its freeze and the three schemas the tool reads (the timelock's and the proxy's execute messages, the proxy's migrate message),
 * each checked against its SHA256SUMS line when read. `--freeze` names another copy of the same freeze (spec/freeze/C-freeze3-schemas, say).
 */
export const FREEZE3_FILES = ['SHA256SUMS', 'SOURCE.txt', 'hops-timelock/raw/execute.json', 'hops-proxy/raw/execute.json', 'hops-proxy/raw/migrate.json']
export const defaultFreezeDir = (release: FreezeRelease = DEFAULT_FREEZE_RELEASE): string => join(__dirname, FREEZE3_PINS[release].dir)

const sha256hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

type Schema = Record<string, unknown>

/** The keywords cosmwasm-schema emits (draft-07); anything else in a schema is refused rather than ignored (fail closed). */
const ANNOTATIONS = new Set(['$schema', 'title', 'description', 'definitions', 'default', 'examples', 'readOnly', 'writeOnly'])
const KEYWORDS = new Set(['$ref', 'oneOf', 'anyOf', 'allOf', 'type', 'enum', 'const', 'format', 'minimum', 'maximum', 'properties', 'required',
  'additionalProperties', 'items', 'maxItems', 'minItems', 'maxLength', 'minLength', 'pattern'])

const jsonType = (value: unknown): string => {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

const FORMATS: Record<string, (value: number) => boolean> = {
  uint8: value => value >= 0 && value <= 0xff,
  uint16: value => value >= 0 && value <= 0xffff,
  uint32: value => value >= 0 && value <= 0xffffffff,
  uint64: value => Number.isSafeInteger(value) && value >= 0,
  int64: value => Number.isSafeInteger(value),
  uint128: value => Number.isSafeInteger(value) && value >= 0,
  int32: value => value >= -0x80000000 && value <= 0x7fffffff,
}

const canonicalJson = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)

/** The errors of `value` against `schema` (inside the document `root`, whose `definitions` the `$ref`s name). */
export const schemaErrors = (root: Schema, schema: Schema | boolean, value: unknown, path = '$'): string[] => {
  if (schema === true) return []
  if (schema === false) return [`${path}: not allowed`]
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) throw new Error(`freeze 3: unsupported schema keyword ${key} at ${path}`)
  }
  if (typeof schema.$ref === 'string') {
    const match = /^#\/definitions\/(.+)$/.exec(schema.$ref)
    const target = match ? (root.definitions as Record<string, Schema> | undefined)?.[match[1]] : undefined
    if (!target) throw new Error(`freeze 3: unknown $ref ${schema.$ref}`)
    return schemaErrors(root, target, value, path)
  }
  const errors: string[] = []
  if (Array.isArray(schema.allOf)) for (const item of schema.allOf) errors.push(...schemaErrors(root, item as Schema, value, path))
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(item => schemaErrors(root, item as Schema, value, path).length === 0).length
    if (matches !== 1) errors.push(`${path}: matches ${matches} of the ${schema.oneOf.length} variants (exactly one is required)`)
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some(item => schemaErrors(root, item as Schema, value, path).length === 0)) {
    errors.push(`${path}: matches none of the allowed forms`)
  }
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type as string[] : [schema.type as string]
    const actual = jsonType(value)
    if (!allowed.some(type => type === actual || (type === 'number' && actual === 'integer'))) return [...errors, `${path}: expected ${allowed.join(' or ')}, got ${actual}`]
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(item => canonicalJson(item) === canonicalJson(value))) errors.push(`${path}: not one of ${JSON.stringify(schema.enum)}`)
  if ('const' in schema && canonicalJson(schema.const) !== canonicalJson(value)) errors.push(`${path}: must be ${JSON.stringify(schema.const)}`)
  if (typeof value === 'number') {
    if (typeof schema.format === 'string') {
      const check = FORMATS[schema.format]
      if (!check) throw new Error(`freeze 3: unsupported number format ${schema.format} at ${path}`)
      if (!check(value)) errors.push(`${path}: out of range for ${schema.format}`)
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: below ${schema.minimum}`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: above ${schema.maximum}`)
  }
  if (typeof value === 'string') {
    if (typeof schema.maxLength === 'number' && [...value].length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength}`)
    if (typeof schema.minLength === 'number' && [...value].length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`)
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${path}: does not match ${schema.pattern}`)
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, Schema>
    for (const key of (schema.required ?? []) as string[]) if (!Object.prototype.hasOwnProperty.call(record, key)) errors.push(`${path}: missing field ${key}`)
    for (const [key, item] of Object.entries(record)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) errors.push(...schemaErrors(root, properties[key], item, `${path}.${key}`))
      else if (schema.additionalProperties === false) errors.push(`${path}: unknown field ${key}`)
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') errors.push(...schemaErrors(root, schema.additionalProperties as Schema, item, `${path}.${key}`))
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path}: more than ${schema.maxItems} items`)
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${path}: fewer than ${schema.minItems} items`)
    if (Array.isArray(schema.items)) {
      const tuple = schema.items as Schema[]
      value.forEach((item, index) => { if (index < tuple.length) errors.push(...schemaErrors(root, tuple[index], item, `${path}[${index}]`)) })
    } else if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, index) => errors.push(...schemaErrors(root, schema.items as Schema, item, `${path}[${index}]`)))
    }
  }
  return errors
}

/** A pinned freeze 3 directory (the release's pin): schemas loaded on first use, each checked against SHA256SUMS. */
export class Freeze3 {
  private readonly sums = new Map<string, string>()
  private readonly loaded = new Map<string, Schema>()
  /** The freeze's version (`v2.13.1`, `v2.14.1`). */
  readonly version: string

  constructor(readonly dir: string = defaultFreezeDir(), readonly release: FreezeRelease = DEFAULT_FREEZE_RELEASE) {
    const pin = FREEZE3_PINS[release]
    this.version = pin.version
    const sumsPath = join(dir, 'SHA256SUMS')
    if (!existsSync(sumsPath)) throw new Error(`freeze 3: no SHA256SUMS in ${dir} (give the freeze 3 ${pin.version} directory with --freeze)`)
    const text = readFileSync(sumsPath)
    const got = sha256hex(text)
    if (got !== pin.sumsSha256) {
      const other = FREEZE3_PINS[otherRelease(release)]
      if (got === other.sumsSha256) {
        throw new Error(`freeze 3: ${dir} is freeze 3 ${other.version} (release ${other.release.toUpperCase()}), not ${pin.version} (release ${release.toUpperCase()}): pass --release ${other.release} for a proposal for release ${other.release.toUpperCase()}`)
      }
      throw new Error(`freeze 3: ${dir} is not freeze 3 ${pin.version} (SHA256SUMS ${got.slice(0, 16)}…, want ${pin.sumsSha256.slice(0, 16)}…)`)
    }
    for (const line of text.toString('utf8').split('\n').filter(Boolean)) {
      const [sum, file] = line.trim().split(/\s+/)
      this.sums.set(file.replace(/^\.\//, ''), sum)
    }
  }

  /** `freeze 3 v2.14.1 (release C)`. */
  get label(): string {
    return `freeze 3 ${this.version} (release ${this.release.toUpperCase()})`
  }

  schema(relative: string): Schema {
    let schema = this.loaded.get(relative)
    if (!schema) {
      const want = this.sums.get(relative)
      if (!want) throw new Error(`freeze 3: ${relative} is not listed in SHA256SUMS`)
      const path = join(this.dir, relative)
      if (!lstatSync(path).isFile()) throw new Error(`freeze 3: ${relative} is not a regular file`)
      const bytes = readFileSync(path)
      if (sha256hex(bytes) !== want) throw new Error(`freeze 3: ${relative} differs from SHA256SUMS`)
      schema = JSON.parse(bytes.toString('utf8')) as Schema
      this.loaded.set(relative, schema)
    }
    return schema
  }

  /** The errors of `value` against a whole schema file (`hops-timelock/raw/execute.json`, `hops-proxy/raw/execute.json`, ...). */
  errors(relative: string, value: unknown): string[] {
    const schema = this.schema(relative)
    return schemaErrors(schema, schema, value)
  }

  /** The errors of `value` against one definition of a schema file (`Action` of the timelock's execute schema, say). */
  definitionErrors(relative: string, definition: string, value: unknown): string[] {
    const schema = this.schema(relative)
    const target = (schema.definitions as Record<string, Schema> | undefined)?.[definition]
    if (!target) throw new Error(`freeze 3: ${relative} has no definition ${definition}`)
    return schemaErrors(schema, target, value)
  }

  /**
   * FU-N11: what to add to a refusal when the other release's shipped freeze takes the value (the proposal is for the other release);
   * '' otherwise, and when that copy cannot be read.
   */
  otherReleaseHint(check: (other: Freeze3) => string[]): string {
    const release = otherRelease(this.release)
    try {
      const other = new Freeze3(defaultFreezeDir(release), release)
      return check(other).length === 0 ? ` (it validates against ${other.label}: pass --release ${release} if the proposal is for release ${release.toUpperCase()})` : ''
    } catch (_error) {
      return ''
    }
  }

  /** Refuses `value` unless it validates. */
  require(relative: string, value: unknown, what: string): void {
    const errors = this.errors(relative, value)
    if (errors.length) {
      throw new Error(`${what} does not validate against freeze 3 ${this.version} ${relative}: ${errors.slice(0, 4).join('; ')}${this.otherReleaseHint(other => other.errors(relative, value))}`)
    }
  }
}
