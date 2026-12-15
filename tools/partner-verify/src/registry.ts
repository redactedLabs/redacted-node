/**
 * The public `partners` registry (`registry.json`, RFC 8785 JCS; partner-spec §5 "Registry", T2): partner entries (self-signed, listing is
 * permissionless), the verifiers' X25519 keys, the period, share, cap and sample values the owner sets, and the pinned statement hashes.
 * Nothing in here names a user or an action.
 */
import {
  bech32Decode, Coin, ed25519PublicKey, entryDigest, FormatError, isChainAddress, isValidX25519PublicKey, jcs, parseCanonicalJson, partnerIdOf,
  PeriodParams, R10_GRID, SampleParams, toHex, verifyBodySignature, ed25519Sign, toBase64,
} from './format'
import { compareUtf8, deploymentId, Deployment, fromHex32, isHex32, isRecord, isU64Number, parseUint128, sha256, utf8 } from './nodePrimitives'

export type ListedCoin = { denom: string; pool?: string }

export type PartnerEntry = {
  partner_id: string
  slug: string
  statement_key: string
  from_period: number
  until_period: number | null
  /** Address payouts only: the `reserve` kind is dropped (§4.8). */
  payout: { kind: 'address'; address: string }
  /** Key rotation: the new entry is also signed by the old key (whose entry ends at `until_period`). */
  rotated_from?: { partner_id: string; signature: string }
  self_signature: string
}

export type Registry = {
  v: 1
  deployment: { chain_id: string; proxy: string; deployment_id: string }
  periods: PeriodParams
  listed_coins: ListedCoin[]
  bucket_grid: number[]
  /** Marginal: each step's `share_bps` applies to the part of V from its `from_rune` up to the next step. */
  share_schedule: Array<{ from_rune: string; share_bps: number }>
  share_cap_bps: number
  min_payout_rune: string
  carry_periods: number
  node_cap: { factor_bps: number; floor_rune: string; floor_budget_rune: string; median_min_operators: number; floor_min_operators: number }
  sample: SampleParams
  dispute_periods: number
  verifiers: Array<{ name: string; seal_key: string }>
  partners: PartnerEntry[]
  pins: Array<{ partner_id: string; period: number; statement_sha256: string }>
}

export type RegistryIssue = { code: string; message: string; partner_id?: string }

export class RegistryError extends Error {
  constructor(readonly issues: RegistryIssue[]) {
    super(issues.map(issue => `${issue.code}: ${issue.message}`).join('; '))
    this.name = 'RegistryError'
  }
}

export const REGISTRY_KEYS = ['v', 'deployment', 'periods', 'listed_coins', 'bucket_grid', 'share_schedule', 'share_cap_bps', 'min_payout_rune',
  'carry_periods', 'node_cap', 'sample', 'dispute_periods', 'verifiers', 'partners', 'pins'] as const

/** The DAO always keeps at least 10 % of each fee: the share never passes `10,000 − fee_share_bps − 1,000`. */
export const DAO_KEEP_BPS = 1_000

export const deploymentOfRegistry = (registry: Registry): Deployment => ({
  deploymentId: fromHex32(registry.deployment.deployment_id), chainId: registry.deployment.chain_id, proxy: registry.deployment.proxy,
})

export const registrySha256 = (registry: Registry): string => toHex(sha256(utf8(jcs(registry))))

const hrpOf = (address: string): string => bech32Decode(address)?.hrp ?? ''

const keysExactly = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean =>
  Object.keys(value).every(key => required.includes(key) || optional.includes(key)) && required.every(key => key in value)

const isAmount = (value: unknown): value is string => parseUint128(value) !== undefined

/** Every rule of `registry check`; returns the issues (empty: the registry is sound). */
export const checkRegistry = (value: unknown, options: { previous?: Registry } = {}): RegistryIssue[] => {
  const issues: RegistryIssue[] = []
  const issue = (code: string, message: string, partnerId?: string) => issues.push({ code, message, ...(partnerId ? { partner_id: partnerId } : {}) })
  if (!isRecord(value)) return [{ code: 'format', message: 'the registry is an object' }]
  if (!keysExactly(value, REGISTRY_KEYS)) issue('format', `the registry has exactly the fields ${REGISTRY_KEYS.join(', ')}`)
  if (value.v !== 1) issue('format', 'v must be 1')

  const deployment = value.deployment
  let hrp = ''
  if (!isRecord(deployment) || !keysExactly(deployment, ['chain_id', 'proxy', 'deployment_id']) || typeof deployment.chain_id !== 'string'
    || !isChainAddress(deployment.proxy) || !isHex32(deployment.deployment_id)) {
    issue('deployment', 'deployment is { chain_id, proxy, deployment_id }')
  } else {
    hrp = hrpOf(deployment.proxy as string)
    if (toHex(deploymentId(deployment.chain_id as string, deployment.proxy as string)) !== deployment.deployment_id) {
      issue('deployment', 'deployment_id is not H("hops/v1/deployment", chain_id ‖ proxy); give the id the proxy reports and its chain id at instantiation')
    }
  }

  const periods = value.periods
  if (!isRecord(periods) || !keysExactly(periods, ['genesis_height', 'blocks']) || !isU64Number(periods.genesis_height) || !isU64Number(periods.blocks)
    || (periods.blocks as number) < 1) {
    issue('periods', 'periods is { genesis_height, blocks ≥ 1 }')
  }

  const listed = value.listed_coins
  if (!Array.isArray(listed) || listed.length < 1) {
    issue('listed_coins', 'listed_coins is a non-empty list')
  } else {
    listed.forEach((coin, index) => {
      if (!isRecord(coin) || !keysExactly(coin, ['denom'], ['pool']) || typeof coin.denom !== 'string'
        || (coin.denom === 'rune' ? coin.pool !== undefined : typeof coin.pool !== 'string' || !/^[A-Z0-9]+\.[A-Z0-9._-]+$/.test(coin.pool))) {
        issue('listed_coins', 'each listed coin is { denom } for rune or { denom, pool } with its THORChain pool')
      }
      if (index > 0 && isRecord(listed[index - 1]) && compareUtf8(String((listed[index - 1] as Coin).denom), String((coin as Coin).denom)) >= 0) {
        issue('listed_coins', 'listed_coins sorted by denom and unique')
      }
    })
    if (!listed.some(coin => isRecord(coin) && coin.denom === 'rune')) issue('listed_coins', 'rune must be listed (format v1 buckets count rune)')
  }

  const grid = value.bucket_grid
  if (!Array.isArray(grid) || grid[0] !== 100 || grid.some((m, i) => !Number.isInteger(m) || m < 100 || m > 999 || (i > 0 && m <= grid[i - 1]))) {
    issue('bucket_grid', 'bucket_grid is strictly increasing mantissas in [100, 999] starting at 100 (default R10)')
  }

  const schedule = value.share_schedule
  if (!Array.isArray(schedule) || schedule.length < 1) {
    issue('share_schedule', 'share_schedule is a non-empty list')
  } else {
    schedule.forEach((step, index) => {
      if (!isRecord(step) || !keysExactly(step, ['from_rune', 'share_bps']) || !isAmount(step.from_rune) || !Number.isInteger(step.share_bps)
        || (step.share_bps as number) < 0 || (step.share_bps as number) > 10_000) {
        issue('share_schedule', 'each step is { from_rune, share_bps 0..10,000 }')
        return
      }
      if (index === 0 && step.from_rune !== '0') issue('share_schedule', 'the first step starts at 0')
      const before = schedule[index - 1]
      if (index > 0 && isRecord(before) && isAmount(before.from_rune) && BigInt(step.from_rune as string) <= BigInt(before.from_rune)) {
        issue('share_schedule', 'steps strictly increasing in from_rune')
      }
    })
  }
  if (!Number.isInteger(value.share_cap_bps) || (value.share_cap_bps as number) < 0 || (value.share_cap_bps as number) > 10_000 - DAO_KEEP_BPS) {
    issue('share_cap_bps', 'share_cap_bps is 0..9,000 (the DAO keeps at least 10 % of each fee)')
  }
  if (!isAmount(value.min_payout_rune)) issue('min_payout_rune', 'min_payout_rune is an amount in RUNE base units')
  if (!Number.isInteger(value.carry_periods) || (value.carry_periods as number) < 0 || (value.carry_periods as number) > 120) issue('carry_periods', 'carry_periods is 0..120')
  if (!Number.isInteger(value.dispute_periods) || (value.dispute_periods as number) < 0 || (value.dispute_periods as number) > 12) issue('dispute_periods', 'dispute_periods is 0..12')

  const cap = value.node_cap
  if (!isRecord(cap) || !keysExactly(cap, ['factor_bps', 'floor_rune', 'floor_budget_rune', 'median_min_operators', 'floor_min_operators'])
    || !Number.isInteger(cap.factor_bps) || (cap.factor_bps as number) < 1 || !isAmount(cap.floor_rune) || !isAmount(cap.floor_budget_rune)
    || !Number.isInteger(cap.median_min_operators) || (cap.median_min_operators as number) < 3
    || !Number.isInteger(cap.floor_min_operators) || (cap.floor_min_operators as number) < 2) {
    issue('node_cap', 'node_cap is { factor_bps ≥ 1, floor_rune, floor_budget_rune, median_min_operators ≥ 3, floor_min_operators ≥ 2 }')
  }

  const sample = value.sample
  if (!isRecord(sample) || !keysExactly(sample, ['min', 'rate_bps', 'max']) || !Number.isInteger(sample.min) || !Number.isInteger(sample.max)
    || !Number.isInteger(sample.rate_bps) || (sample.min as number) < 1 || (sample.max as number) < (sample.min as number)
    || (sample.rate_bps as number) < 1 || (sample.rate_bps as number) > 10_000) {
    issue('sample', 'sample is { min ≥ 1, rate_bps 1..10,000, max ≥ min }')
  }

  const verifiers = value.verifiers
  if (!Array.isArray(verifiers) || verifiers.length < 2) {
    issue('verifiers', 'at least two independent verifiers')
  } else {
    const keys = new Set<string>()
    const names = new Set<string>()
    for (const verifier of verifiers) {
      if (!isRecord(verifier) || !keysExactly(verifier, ['name', 'seal_key']) || typeof verifier.name !== 'string' || !/^[a-z0-9-]{1,32}$/.test(verifier.name)
        || !isHex32(verifier.seal_key) || !isValidX25519PublicKey(fromHex32(verifier.seal_key))) {
        issue('verifiers', 'each verifier is { name, seal_key: X25519 public key }')
        continue
      }
      if (keys.has(verifier.seal_key as string) || names.has(verifier.name)) issue('verifiers', 'verifier names and keys are unique')
      keys.add(verifier.seal_key as string)
      names.add(verifier.name)
    }
  }

  const partners = value.partners
  const byId = new Map<string, Record<string, unknown>>()
  if (!Array.isArray(partners)) {
    issue('partners', 'partners is a list')
  } else {
    const slugs = new Set<string>()
    const statementKeys = new Set<string>()
    partners.forEach((entry, index) => {
      if (!isRecord(entry) || !keysExactly(entry, ['partner_id', 'slug', 'statement_key', 'from_period', 'until_period', 'payout', 'self_signature'], ['rotated_from'])) {
        issue('partner', `entry ${index}: fields partner_id, slug, statement_key, from_period, until_period, payout, self_signature (and rotated_from)`)
        return
      }
      const id = String(entry.partner_id)
      if (!isHex32(entry.partner_id) || !isHex32(entry.statement_key) || toHex(partnerIdOf(fromHex32(entry.statement_key))) !== entry.partner_id) {
        issue('partner_id', 'partner_id is H("hops/v1/partner-id", statement_key)', id)
        return
      }
      if (index > 0 && isRecord(partners[index - 1]) && String((partners[index - 1] as PartnerEntry).partner_id) >= id) issue('partners', 'partners sorted by partner_id and unique', id)
      if (byId.has(id)) issue('partners', 'duplicate partner_id', id)
      byId.set(id, entry)
      if (typeof entry.slug !== 'string' || !/^[a-z0-9-]{1,32}$/.test(entry.slug) || slugs.has(entry.slug)) issue('slug', 'slug is [a-z0-9-]{1,32} and unique', id)
      slugs.add(String(entry.slug))
      if (statementKeys.has(String(entry.statement_key))) issue('statement_key', 'statement keys are unique', id)
      statementKeys.add(String(entry.statement_key))
      if (!isU64Number(entry.from_period) || !(entry.until_period === null || (isU64Number(entry.until_period) && entry.until_period >= entry.from_period))) {
        issue('periods', 'from_period ≤ until_period (or until_period null)', id)
      }
      const payout = entry.payout
      if (isRecord(payout) && payout.kind === 'reserve') {
        issue('payout', 'the reserve payout kind is dropped: pay to a public address and deposit it privately', id)
      } else if (!isRecord(payout) || !keysExactly(payout, ['kind', 'address']) || payout.kind !== 'address' || !isChainAddress(payout.address, hrp || undefined)) {
        issue('payout', 'payout is { kind: "address", address } on this chain', id)
      }
      if (typeof entry.self_signature !== 'string' || !verifyBodySignature(entryDigest(entry), entry.self_signature, fromHex32(entry.statement_key as string))) {
        issue('self_signature', 'the entry is not signed by its statement key', id)
      }
    })
    const successors = new Set<string>()
    for (const entry of byId.values()) {
      const id = String(entry.partner_id)
      if (entry.rotated_from === undefined) continue
      const rotated = entry.rotated_from
      if (isRecord(rotated) && successors.has(String(rotated.partner_id))) {
        issue('rotation', 'an entry rotates to one successor only (carry and strikes follow one chain)', id)
        continue
      }
      if (isRecord(rotated)) successors.add(String(rotated.partner_id))
      const old = isRecord(rotated) ? byId.get(String(rotated.partner_id)) : undefined
      if (!isRecord(rotated) || !keysExactly(rotated, ['partner_id', 'signature']) || !old || typeof rotated.signature !== 'string') {
        issue('rotation', 'rotated_from names a listed entry and carries the old key\'s signature', id)
        continue
      }
      if (!verifyBodySignature(entryDigest(entry), rotated.signature, fromHex32(old.statement_key as string))) issue('rotation', 'the old key did not sign the new entry', id)
      if (old.until_period === null || !isU64Number(old.until_period) || !isU64Number(entry.from_period) || entry.from_period !== old.until_period + 1) {
        issue('rotation', 'the old entry ends the period before the new one starts', id)
      }
    }
  }

  const pins = value.pins
  if (!Array.isArray(pins)) {
    issue('pins', 'pins is a list')
  } else {
    const seen = new Set<string>()
    pins.forEach((pin, index) => {
      if (!isRecord(pin) || !keysExactly(pin, ['partner_id', 'period', 'statement_sha256']) || !isHex32(pin.partner_id) || !isU64Number(pin.period)
        || !isHex32(pin.statement_sha256)) {
        issue('pins', 'each pin is { partner_id, period, statement_sha256 }')
        return
      }
      const key = `${pin.partner_id}:${pin.period}`
      if (seen.has(key)) issue('pins', 'one pin per partner and period', String(pin.partner_id))
      seen.add(key)
      if (!byId.has(String(pin.partner_id))) issue('pins', 'a pin names a listed partner', String(pin.partner_id))
      const before = pins[index - 1]
      if (index > 0 && isRecord(before) && `${before.partner_id}:${String(before.period).padStart(20, '0')}` >= `${pin.partner_id}:${String(pin.period).padStart(20, '0')}`) {
        issue('pins', 'pins sorted by partner_id, then period')
      }
    })
  }

  if (options.previous && issues.length === 0) {
    const current = value as unknown as Registry
    for (const pin of options.previous.pins) {
      const now = current.pins.find(entry => entry.partner_id === pin.partner_id && entry.period === pin.period)
      if (!now) issue('pin_withdrawn', `the pin of period ${pin.period} was withdrawn`, pin.partner_id)
      else if (now.statement_sha256 !== pin.statement_sha256) issue('pin_changed', `the pin of period ${pin.period} changed`, pin.partner_id)
    }
    for (const entry of options.previous.partners) {
      const now = current.partners.find(candidate => candidate.partner_id === entry.partner_id)
      if (!now) {
        issue('partner_removed', 'an entry was deleted; end it with until_period instead', entry.partner_id)
        continue
      }
      // Entries are append-only: only `until_period` may move (its new self-signature covers it), and never to end before a period the
      // entry already pinned, which would turn a pinned (and perhaps void) period into an inactive one after the seed.
      const fixed = (value: PartnerEntry) => {
        const { until_period: _until, self_signature: _self, rotated_from: rotated, ...rest } = value
        return jcs({ ...rest, rotated_from: rotated ? { partner_id: rotated.partner_id } : null })
      }
      if (fixed(now) !== fixed(entry)) issue('entry_changed', 'an entry never changes in place (only until_period); rotate to a new key instead', entry.partner_id)
      const lastPin = options.previous.pins.filter(pin => pin.partner_id === entry.partner_id).reduce((max, pin) => Math.max(max, pin.period), -1)
      if (now.until_period !== null && now.until_period < lastPin) {
        issue('entry_changed', `until_period ${now.until_period} ends the entry before its pinned period ${lastPin}`, entry.partner_id)
      }
    }
    for (const key of ['deployment', 'periods'] as const) {
      if (jcs(options.previous[key]) !== jcs(current[key])) issue('immutable', `${key} never changes`)
    }
  }
  return issues
}

/** Parses `registry.json` (it must be in JCS form) and throws a `RegistryError` with every issue found. */
export const parseRegistry = (text: string, options: { previous?: Registry } = {}): Registry => {
  let value: unknown
  try {
    value = parseCanonicalJson(text)
  } catch (error) {
    throw new RegistryError([{ code: error instanceof FormatError ? error.code : 'format', message: (error as Error).message }])
  }
  const issues = checkRegistry(value, options)
  if (issues.length > 0) throw new RegistryError(issues)
  return value as Registry
}

export const partnerOf = (registry: Registry, partnerId: string): PartnerEntry | undefined => registry.partners.find(entry => entry.partner_id === partnerId)

export const activeIn = (entry: PartnerEntry, period: number): boolean =>
  entry.from_period <= period && (entry.until_period === null || period <= entry.until_period)

export const pinOf = (registry: Registry, partnerId: string, period: number): string | undefined =>
  registry.pins.find(pin => pin.partner_id === partnerId && pin.period === period)?.statement_sha256

/** The partner ids of a rotation chain, oldest first, ending at `partnerId` (carry and strikes follow the chain). */
export const rotationChain = (registry: Registry, partnerId: string): string[] => {
  const chain: string[] = []
  let current = partnerOf(registry, partnerId)
  while (current && !chain.includes(current.partner_id)) {
    chain.unshift(current.partner_id)
    current = current.rotated_from ? partnerOf(registry, current.rotated_from.partner_id) : undefined
  }
  return chain
}

/** A new self-signed entry (and, for a rotation, the old key's signature): the body of the partner's registry PR. */
export const makeEntry = (input: {
  statementSeed: Uint8Array
  slug: string
  fromPeriod: number
  untilPeriod?: number | null
  payoutAddress: string
  rotateFrom?: { partnerId: string; oldSeed: Uint8Array }
}): PartnerEntry => {
  const statementKey = ed25519PublicKey(input.statementSeed)
  const base: Record<string, unknown> = {
    partner_id: toHex(partnerIdOf(statementKey)), slug: input.slug, statement_key: toHex(statementKey), from_period: input.fromPeriod,
    until_period: input.untilPeriod ?? null, payout: { kind: 'address', address: input.payoutAddress },
  }
  if (input.rotateFrom) base.rotated_from = { partner_id: input.rotateFrom.partnerId }
  const digest = entryDigest(base)
  const entry: Record<string, unknown> = { ...base, self_signature: toBase64(ed25519Sign(input.statementSeed, digest)) }
  if (input.rotateFrom) entry.rotated_from = { partner_id: input.rotateFrom.partnerId, signature: toBase64(ed25519Sign(input.rotateFrom.oldSeed, digest)) }
  return entry as unknown as PartnerEntry
}

export const DEFAULT_GRID = R10_GRID
