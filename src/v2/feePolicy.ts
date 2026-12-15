import { fromBech32, toBech32 } from '@cosmjs/encoding'

/**
 * The contract's one fee rule (audit-fix build, decision D0;
 * contract-k-audit-fixes docs/FEE_POLICY_AND_UPGRADES.md):
 *
 * - A Spending call (`call_subwallet`) pays `protocol_fee_bps` of every coin it
 *   attaches, lowered per coin by the DAO's fee-discount table (at most 32
 *   entries; the lowest matching rate wins), rounded up once per denomination.
 *   The contract's `quote_call_fees` is exactly that charge.
 * - A withdrawal pays `withdraw_fee_bps` of its spend amount, rounded up (0 at
 *   launch): the debit list is `[that coin]`, or empty when it rounds to zero.
 * - Funding a Spending account (`transfer_to_subwallet`) is always free.
 *
 * A proof binds the fee policy it was made under (`fee_authorization`): the
 * fee-policy version, `protocol_fee_bps`, the exact debit list and the
 * discount table as `config` shows it (omitted while empty). From version 1
 * on, `withdraw` and `call_subwallet` must carry the current one; at version 0
 * an action may omit it. The node checks this before anything is simulated or
 * signed and never rewrites a message: a stale proof is answered
 * STALE_FEE_POLICY and the client proves again.
 *
 * The per-product fee registry of earlier builds (fee rules, adapters, FIN
 * execution settlement) is gone from the contract, and from here: a config
 * that still carries one is a build this node does not support.
 */
export type V2FeeCoin = { denom: string; amount: string }
/** fee_discounts.rs `DiscountTarget`. */
export type V2FeeDiscountTarget = { contract: string } | { code_id: number } | { denom: string }
export type V2FeeDiscount = { target: V2FeeDiscountTarget; bps: number }
export type V2FeeAuthorization = {
  policy_version: number
  protocol_fee_bps: number
  protocol_fees?: V2FeeCoin[]
  /** The current discount table exactly as `config` shows it; absent (or empty) while it is empty. */
  fee_discounts?: V2FeeDiscount[]
}
export type V2ProtocolFeePolicy = {
  policy_version: number
  protocol_fee_bps: number
  /** A withdrawal's rate on its spend amount (0 at launch). */
  withdraw_fee_bps: number
  /** The DAO's fee-discount table in the contract's canonical order (empty at launch). */
  fee_discounts: V2FeeDiscount[]
  fee_collector: string
}
/** `fresh` bypasses a short-lived cache; readers without a cache ignore it. */
export type V2FeePolicyReadOptions = { fresh?: boolean }
export type V2FeePolicyReader = (options?: V2FeePolicyReadOptions) => Promise<V2ProtocolFeePolicy | undefined>
/** The attested proxy's `quote_call_fees`: the only authority for a call's fee. */
export type V2CallFeeQuoteReader = (subwallet: string, calls: unknown[]) => Promise<unknown>
export type V2CallFeeQuote = {
  policy_version: number
  protocol_fee_bps: number
  taxable_amounts: V2FeeCoin[]
  protocol_fees: V2FeeCoin[]
  relayer_fee_allowed: boolean
}

/** contract.rs `MAX_PROTOCOL_FEE_BPS`: the bound of both rates and of every discount. */
export const MAX_PROTOCOL_FEE_BPS = 1_000
/** fee_discounts.rs `MAX_FEE_DISCOUNTS`. */
export const MAX_FEE_DISCOUNTS = 32

const MAX_U128 = (1n << 128n) - 1n
/** contract.rs `valid_native_denom`: 3 to 128 ASCII bytes, a letter first. */
const NATIVE_DENOM = /^[A-Za-z][A-Za-z0-9/:._-]{2,127}(?![\s\S])/
const FEE_DENOMINATOR = 10_000n

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const integer = (value: unknown, maximum: number, name: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > maximum) {
    throw new Error(`Invalid ${name}`)
  }
  return Number(value)
}

const feeAmount = (value: unknown): bigint => {
  if (typeof value !== 'string' || value.length > 39 || !/^[1-9]\d*(?![\s\S])/.test(value)) {
    throw new Error('Invalid protocol fee amount')
  }
  const amount = BigInt(value)
  if (amount > MAX_U128) throw new Error('Invalid protocol fee amount')
  return amount
}

/** Positive u128 coins, sorted by denomination without repeats (the contract's debit and taxable lists). */
export const parseV2FeeCoins = (value: unknown): V2FeeCoin[] => {
  if (!Array.isArray(value) || value.length > 256) throw new Error('Invalid protocol fee coins')
  let previous = ''
  return value.map(item => {
    if (!record(item) || Object.keys(item).sort().join(',') !== 'amount,denom' ||
        typeof item.denom !== 'string' || !NATIVE_DENOM.test(item.denom) || item.denom <= previous) {
      throw new Error('Invalid protocol fee coin')
    }
    feeAmount(item.amount)
    previous = item.denom
    return { denom: item.denom, amount: item.amount as string }
  })
}

/** A canonical lowercase bech32 account of 20 or 32 bytes (a normalized contract address). */
const isNormalizedAddress = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 128) return false
  try {
    const decoded = fromBech32(value)
    return [20, 32].includes(decoded.data.length) && toBech32(decoded.prefix, decoded.data) === value
  } catch (_error) {
    return false
  }
}

/** fee_discounts.rs `compare`: contracts, then code ids, then denominations, each ascending. */
const targetRank = (target: V2FeeDiscountTarget): number => ('contract' in target ? 0 : 'code_id' in target ? 1 : 2)
const compareTargets = (left: V2FeeDiscountTarget, right: V2FeeDiscountTarget): number => {
  const rank = targetRank(left) - targetRank(right)
  if (rank !== 0) return rank
  if ('code_id' in left && 'code_id' in right) return left.code_id - right.code_id
  const a = 'contract' in left ? left.contract : (left as { denom: string }).denom
  const b = 'contract' in right ? right.contract : (right as { denom: string }).denom
  // ASCII only (bech32 and native denominations): code unit order is byte order, as Rust compares.
  return a < b ? -1 : a > b ? 1 : 0
}

const parseDiscountTarget = (value: unknown): V2FeeDiscountTarget => {
  if (!record(value) || Object.keys(value).length !== 1) throw new Error('Invalid fee discount target')
  if ('contract' in value) {
    if (!isNormalizedAddress(value.contract)) throw new Error('Invalid fee discount target')
    return { contract: value.contract }
  }
  if ('code_id' in value) {
    if (!Number.isSafeInteger(value.code_id) || Number(value.code_id) < 1) throw new Error('Invalid fee discount target')
    return { code_id: Number(value.code_id) }
  }
  if ('denom' in value) {
    if (typeof value.denom !== 'string' || !NATIVE_DENOM.test(value.denom)) throw new Error('Invalid fee discount target')
    return { denom: value.denom }
  }
  throw new Error('Invalid fee discount target')
}

/**
 * The DAO's fee-discount table as the contract stores it (fee_discounts.rs
 * `normalize`): at most 32 entries, each exactly a target and a rate of at
 * most 1,000 bps, a normalized contract address, a non-zero code id or a
 * native denomination, in canonical order with no target twice. A config or an
 * authorization in any other order is not the contract's table.
 */
export const parseV2FeeDiscounts = (value: unknown): V2FeeDiscount[] => {
  if (!Array.isArray(value) || value.length > MAX_FEE_DISCOUNTS) throw new Error('Invalid fee discounts')
  const table = value.map(entry => {
    if (!record(entry) || Object.keys(entry).sort().join(',') !== 'bps,target') throw new Error('Invalid fee discount')
    return { target: parseDiscountTarget(entry.target), bps: integer(entry.bps, MAX_PROTOCOL_FEE_BPS, 'fee discount rate') }
  })
  for (let index = 1; index < table.length; index++) {
    if (compareTargets(table[index - 1].target, table[index].target) >= 0) throw new Error('Invalid fee discounts order')
  }
  return table
}

/** The same table, entry by entry (both canonical). */
const sameDiscounts = (left: readonly V2FeeDiscount[], right: readonly V2FeeDiscount[]): boolean =>
  left.length === right.length && left.every((entry, index) =>
    entry.bps === right[index].bps && compareTargets(entry.target, right[index].target) === 0)

/**
 * The exact `fee_authorization` schema: `policy_version` and
 * `protocol_fee_bps`, and optionally the debit list and the discount table.
 */
export const parseV2FeeAuthorization = (value: unknown): V2FeeAuthorization => {
  if (!record(value)) throw new Error('Invalid fee authorization fields')
  const keys = Object.keys(value)
  if (!keys.includes('policy_version') || !keys.includes('protocol_fee_bps') ||
      keys.some(key => !['policy_version', 'protocol_fee_bps', 'protocol_fees', 'fee_discounts'].includes(key))) {
    throw new Error('Invalid fee authorization fields')
  }
  return {
    policy_version: integer(value.policy_version, Number.MAX_SAFE_INTEGER, 'fee policy version'),
    protocol_fee_bps: integer(value.protocol_fee_bps, MAX_PROTOCOL_FEE_BPS, 'protocol fee rate'),
    ...(keys.includes('protocol_fees') ? { protocol_fees: parseV2FeeCoins(value.protocol_fees) } : {}),
    ...(keys.includes('fee_discounts') ? { fee_discounts: parseV2FeeDiscounts(value.fee_discounts) } : {}),
  }
}

/**
 * The attested `config` answer's fee policy. Undefined for a legacy
 * deployment without `fee_policy_version` (no fee binding at all). A config
 * with a policy must have the one-rule fields (`withdraw_fee_bps`,
 * `fee_discounts`); one that still carries a per-product fee registry
 * (`fee_rules`) is a build this node does not support: refused, never read
 * as something else.
 */
export const parseV2ProtocolFeePolicy = (value: unknown): V2ProtocolFeePolicy | undefined => {
  if (!record(value)) throw new Error('Invalid on-chain fee policy')
  if (value.fee_rules !== undefined && value.fee_rules !== null) {
    throw new Error('Invalid on-chain fee policy: a per-product fee registry (a contract build this node does not support)')
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'fee_policy_version')) return undefined
  const authorization = parseV2FeeAuthorization({
    policy_version: value.fee_policy_version, protocol_fee_bps: value.protocol_fee_bps,
  })
  if (typeof value.fee_collector !== 'string' || value.fee_collector.length > 128) {
    throw new Error('Invalid fee collector')
  }
  try {
    if (![20, 32].includes(fromBech32(value.fee_collector).data.length)) throw new Error('length')
  } catch (_error) { throw new Error('Invalid fee collector') }
  return {
    ...authorization,
    withdraw_fee_bps: integer(value.withdraw_fee_bps, MAX_PROTOCOL_FEE_BPS, 'withdrawal fee rate'),
    fee_discounts: parseV2FeeDiscounts(value.fee_discounts),
    fee_collector: value.fee_collector,
  }
}

export const isV2FeeBearingRelay = (message: Record<string, unknown>): boolean =>
  Object.keys(message).length === 1 && ['withdraw', 'transfer_to_subwallet', 'call_subwallet']
    .includes(Object.keys(message)[0])

/** contract.rs FeeFreeActionRequiresZeroRelay, answered before anything is simulated. */
export const ZERO_RELAYER_FEE_ERROR =
  'Withdrawals, Reserve transfers and calls that attach no coins carry no relayer fee'

/** A local preflight rejection: no signature or broadcast has been attempted. */
export class V2FeePolicyMismatchError extends Error {
  constructor() {
    super('The privacy fee changed. Review the current fee and confirm again. No transaction was submitted.')
    this.name = 'FeePolicyMismatchError'
  }
}

/** `amount * bps / 10,000`, rounded up (contract.rs `ceil_fee`). */
export const ceilV2Fee = (amount: bigint, bps: number): bigint =>
  amount === 0n || bps === 0 ? 0n : (amount * BigInt(bps) + FEE_DENOMINATOR - 1n) / FEE_DENOMINATOR

/**
 * A withdrawal's exact debit list: the rounded-up `withdraw_fee_bps` share of
 * its spend amount in its denomination, or nothing when that is zero.
 */
export const v2WithdrawalFees = (spendAmount: bigint, denom: string, withdrawFeeBps: number): V2FeeCoin[] => {
  const fee = ceilV2Fee(spendAmount, withdrawFeeBps)
  return fee === 0n ? [] : [{ denom, amount: fee.toString() }]
}

const sameFees = (actual: V2FeeCoin[] | undefined, expected: V2FeeCoin[]): boolean =>
  actual !== undefined && actual.length === expected.length &&
  actual.every((coin, index) => coin.denom === expected[index].denom && coin.amount === expected[index].amount)

/**
 * The contract's call quote, checked against the current policy: the same
 * fee-policy version and rate as `config` (else the quote and the config are
 * from different fee epochs: a mismatch, which the caller re-reads fresh), a
 * fee only in a taxable denomination and never above the undiscounted rate
 * (a discount can only lower it), exactly that rate without a discount table,
 * and a relayer fee allowed exactly when the calls attach coins.
 */
export const parseV2CallFeeQuote = (value: unknown, current: V2ProtocolFeePolicy): V2CallFeeQuote => {
  if (!record(value) || Object.keys(value).sort().join(',') !==
      'policy_version,protocol_fee_bps,protocol_fees,relayer_fee_allowed,taxable_amounts' ||
      typeof value.relayer_fee_allowed !== 'boolean') throw new Error('Invalid on-chain call fee quote')
  const authorization = parseV2FeeAuthorization({
    policy_version: value.policy_version, protocol_fee_bps: value.protocol_fee_bps, protocol_fees: value.protocol_fees,
  })
  if (authorization.policy_version !== current.policy_version ||
      authorization.protocol_fee_bps !== current.protocol_fee_bps) throw new V2FeePolicyMismatchError()
  const taxable = parseV2FeeCoins(value.taxable_amounts)
  const fees = authorization.protocol_fees!
  const worst = new Map(taxable.map(coin => [coin.denom, ceilV2Fee(BigInt(coin.amount), current.protocol_fee_bps)]))
  if (fees.some(coin => !worst.has(coin.denom) || BigInt(coin.amount) > worst.get(coin.denom)!)) {
    throw new Error('Inconsistent on-chain call fee quote')
  }
  if (current.fee_discounts.length === 0) {
    const expected = taxable.flatMap(coin => (worst.get(coin.denom)! === 0n ? [] : [{ denom: coin.denom, amount: worst.get(coin.denom)!.toString() }]))
    if (!sameFees(fees, expected)) throw new Error('Inconsistent on-chain call fee quote')
  }
  if (value.relayer_fee_allowed !== (taxable.length > 0)) throw new Error('Inconsistent on-chain call fee quote')
  return {
    policy_version: authorization.policy_version, protocol_fee_bps: authorization.protocol_fee_bps,
    taxable_amounts: taxable, protocol_fees: fees, relayer_fee_allowed: value.relayer_fee_allowed,
  }
}

/**
 * The fee-policy epoch of a supplied authorization: the current version, rate
 * and discount table (absent or empty for an empty table).
 */
const assertCurrentEpoch = (supplied: V2FeeAuthorization, current: V2ProtocolFeePolicy): void => {
  if (supplied.policy_version !== current.policy_version || supplied.protocol_fee_bps !== current.protocol_fee_bps ||
      !sameDiscounts(supplied.fee_discounts ?? [], current.fee_discounts)) {
    throw new V2FeePolicyMismatchError()
  }
}

/**
 * Preflight of one fee-bearing relay under the one fee rule, before any
 * simulation or signing (contract.rs `validate_fee_authorization`); the
 * message is never edited, repriced or stripped.
 *
 * - Legacy deployment (no fee policy): an authorization is refused, as before.
 * - `transfer_to_subwallet`: always free; an authorization is optional and,
 *   when present, names the current epoch with no debits or an empty list.
 * - `withdraw`: from version 1 on it must carry the current epoch and exactly
 *   the withdrawal fee (`[ceil(spend x withdraw_fee_bps)]` or `[]`).
 * - `call_subwallet`: from version 1 on it must carry the current epoch and
 *   exactly the protocol fees of the contract's own quote (read here), whose
 *   version must be the config's. Returns that quote.
 *
 * At version 0 an action may omit the authorization (the instantiation rates).
 * A mismatch is V2FeePolicyMismatchError (the caller confirms it with one
 * fresh policy read before refusing).
 */
export const assertV2FeeAuthorization = async (
  message: Record<string, unknown>, current: V2ProtocolFeePolicy | undefined,
  readCallFeeQuote?: V2CallFeeQuoteReader,
): Promise<V2CallFeeQuote | undefined> => {
  if (!isV2FeeBearingRelay(message)) return undefined
  const action = Object.keys(message)[0]
  const body = message[action]
  if (!record(body)) throw new Error('Invalid relay action')
  const supplied = Object.prototype.hasOwnProperty.call(body, 'fee_authorization')
    ? parseV2FeeAuthorization(body.fee_authorization) : undefined
  if (current === undefined) {
    if (supplied !== undefined) throw new V2FeePolicyMismatchError()
    return undefined
  }
  // FeeFreeActionRequiresZeroRelay: Reserve transfers never carry a relayer fee (the relay policy refuses it first).
  if (action !== 'call_subwallet' && body.relayer_fee !== '0') throw new Error(ZERO_RELAYER_FEE_ERROR)
  if (action === 'transfer_to_subwallet') {
    if (supplied === undefined) return undefined
    assertCurrentEpoch(supplied, current)
    if (supplied.protocol_fees !== undefined && supplied.protocol_fees.length !== 0) throw new V2FeePolicyMismatchError()
    return undefined
  }
  if (supplied === undefined) {
    // Version 0 only: the proof binds the plain payload and the contract charges the instantiation rates.
    if (current.policy_version !== 0) throw new V2FeePolicyMismatchError()
    return undefined
  }
  assertCurrentEpoch(supplied, current)
  if (supplied.protocol_fees === undefined) throw new V2FeePolicyMismatchError()
  if (action === 'withdraw') {
    const spend = feeAmount(body.spend_amount)
    if (typeof body.denom !== 'string' || !NATIVE_DENOM.test(body.denom)) throw new Error('Invalid withdrawal denom')
    if (!sameFees(supplied.protocol_fees, v2WithdrawalFees(spend, body.denom, current.withdraw_fee_bps))) {
      throw new V2FeePolicyMismatchError()
    }
    return undefined
  }
  if (!readCallFeeQuote) throw new Error('Authoritative contract fee quotes are unavailable')
  if (typeof body.subwallet !== 'string' || !Array.isArray(body.calls)) throw new Error('Invalid call fee query')
  const quote = parseV2CallFeeQuote(await readCallFeeQuote(body.subwallet, body.calls), current)
  if (!sameFees(supplied.protocol_fees, quote.protocol_fees)) throw new V2FeePolicyMismatchError()
  // A call that attaches nothing is free and carries no relayer fee.
  if (!quote.relayer_fee_allowed && body.relayer_fee !== null) throw new Error(ZERO_RELAYER_FEE_ERROR)
  return quote
}

/** The same attested fee epoch: version, both rates, the discount table and the collector. */
export const sameV2ProtocolFeePolicy = (
  left: V2ProtocolFeePolicy | undefined, right: V2ProtocolFeePolicy | undefined,
): boolean => left === undefined || right === undefined ? left === right :
  left.policy_version === right.policy_version && left.protocol_fee_bps === right.protocol_fee_bps &&
  left.withdraw_fee_bps === right.withdraw_fee_bps && sameDiscounts(left.fee_discounts, right.fee_discounts) &&
  left.fee_collector === right.fee_collector

export class V2FeePolicyReadTimeoutError extends Error {
  constructor() {
    super('Fee policy read timed out')
    this.name = 'FeePolicyReadTimeoutError'
  }
}

/** A policy no caller can change (the discount table included). */
const frozen = (value: V2ProtocolFeePolicy): V2ProtocolFeePolicy => Object.freeze({
  ...value,
  fee_discounts: Object.freeze(value.fee_discounts.map(entry => Object.freeze({ target: Object.freeze({ ...entry.target }), bps: entry.bps }))),
}) as V2ProtocolFeePolicy

/**
 * One attested read shared by concurrent callers and served for `ttlMs` (0:
 * never served from memory). A failed or timed-out read is never cached, and a
 * hung read is abandoned after `timeoutMs`, so it cannot hold later callers.
 * `fresh` always starts a new read. Values are frozen; callers never see a
 * policy older than `ttlMs` plus one read.
 */
export const cacheV2FeePolicyReader = (read: V2FeePolicyReader, options: {
  ttlMs: number
  timeoutMs?: number
  clock?: () => number
}): V2FeePolicyReader => {
  const ttlMs = options.ttlMs
  const timeoutMs = options.timeoutMs ?? 5_000
  const clock = options.clock ?? Date.now
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0 || ttlMs > 60_000 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new Error('Invalid fee policy cache bounds')
  }
  let cached: { value: V2ProtocolFeePolicy | undefined; at: number } | undefined
  let pending: Promise<V2ProtocolFeePolicy | undefined> | undefined
  const load = (): Promise<V2ProtocolFeePolicy | undefined> => {
    const startedAt = clock()
    let timer: ReturnType<typeof setTimeout> | undefined
    const attempt = Promise.race([
      Promise.resolve().then(() => read()),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new V2FeePolicyReadTimeoutError()), timeoutMs)
      }),
    ]).then(value => {
      const result = value === undefined ? undefined : frozen(value)
      // A slower, older read never replaces a newer cached one.
      if (!cached || cached.at <= startedAt) cached = { value: result, at: startedAt }
      return result
    }).finally(() => {
      if (timer) clearTimeout(timer)
      if (pending === attempt) pending = undefined
    })
    pending = attempt
    return attempt
  }
  return async (readOptions = {}) => {
    if (!readOptions.fresh) {
      if (cached && clock() - cached.at < ttlMs) return cached.value
      if (pending) return pending
    }
    return load()
  }
}
