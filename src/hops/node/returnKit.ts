import { isAccountAddress } from '../../v2/node/contract'
import { fromBase64, fromHex32, isHex32, isRecord, MAX_U128 } from '../primitives/bytes'
import { H } from '../primitives/hash'
import { SLH_DSA_SHA2_128S } from '../primitives/slhdsa'
import { NodeAttestationJson } from '../protocol/attestation'
import { Deployment, withPrefix } from '../protocol/deployment'
import { SLOT_COUNT, SLOT_DEPTH } from '../protocol/trees'
import { validNativeDenom } from './chain'

/**
 * The return kit of Stage A, keyless inbound (`POST /return-kit`, docs/hops-node.md "Return kits"): what a node needs to return the
 * coins that land on a swap's pay-in account into the owner's own slots, under a standing order the owner set on that account. A kit
 * holds no secret: the account, the order's id, one denomination, 1 to 4 unused slots of the account (index, inner, path) and how the
 * balance is split over them. All of it is public once the return is on chain.
 *
 * The node trusts nothing in a kit. The contract checks the order, the slot paths and the amounts, so a kit can only make the node try
 * a return the contract may refuse; what the node adds is its own screened-return leaf, and it issues that by the checks of
 * `POST /attest/screened-return` (attest.ts), never by the kit's word.
 *
 * A standing-order return must leave less than the order's minimum of the denomination on the account (the contract's claw-back,
 * errata E-67), in one `return` of at most 4 slots: so a kit has at most 4 slots and a return takes the whole balance.
 *
 * `min_balance` (optional; a kit without it is as before, so the form stays version 1). A kit runs once: a return uses slots of it,
 * a slot is used once, and the rule would name the same slots again. Without this field anyone could send the order's minimum to the
 * pay-in account before the person's own coins land, the node would return that, and the kit would be used up. With it the kit is
 * due only when the balance of its denomination is at or above `min_balance` (the client sets the least the real deposit can be, the
 * limit of its inbound swap memo), and so is what is returned when part of the balance is held back (`returnableOf`). Anything less
 * is not the deposit: it is left alone, not returned, not screened. It is at or above the order's minimum (the intake checks that
 * against the chain's order).
 *
 * **The rule, in one place (the client mirrors it exactly, so that it knows the amounts of its notes).** All amounts are integers in
 * base units of the kit's denomination; `/` is integer division.
 *
 * 1. `least = max(the order's minimum of the denomination, the denomination's min_deposit in the proxy's configuration, 1)`. The
 *    contract refuses a slot below the order's minimum (`OrderInvalid`) and, for third-party money, below `min_deposit`
 *    (`BelowMinimum`); a slot of nothing is refused always.
 * 2. The kit is due when `balance ≥ least`, and `balance ≥ min_balance` when the kit has one.
 * 3. `amount = balance`. If the node's screening lets less through (`shieldable < balance`), `amount = shieldable`, and only if
 *    `shieldable ≥ least`, `shieldable ≥ min_balance` (when present) and `balance − shieldable <` the order's minimum (the contract's
 *    claw-back: what stays is less than the order's minimum; `min_deposit` plays no part there). Otherwise nothing is returned.
 * 4. For each slot `i` but the last, in the kit's order: `a_i = (amount × bps_i) / (10000 × quantum_i) × quantum_i`. The slot is kept
 *    when `a_i ≥ least`, else dropped (it gets nothing).
 * 5. `rest = amount − Σ a_i` of the kept slots. If `rest ≥ least` the last slot is kept with `rest`. Otherwise the last slot is dropped
 *    and `rest` is added to the kept slot with the highest index. (No slot kept and `rest < least` cannot be: then `rest = amount`.)
 * 6. The return carries the kept slots in the kit's order. They sum to `amount`.
 *
 * Only step 3's `shieldable` is not known to the client beforehand: it reads the amounts from the return on chain.
 */
export const RETURN_KIT_VERSION = 1
export const MAX_KIT_SLOTS = 4
/** The parts of a split are basis points of the balance; together at most all of it. */
export const SPLIT_BPS = 10_000

export type ReturnKitSlot = { k: number; inner: string; path: string[] }
export type ReturnKitSplit = { bps: number; quantum: bigint }
/**
 * C2 (optional): the owner's word on a kit, `auth: { key: "full", issued, signature }`. The account's full key signs
 * `returnKitDigest` at `issued`, a chain height the client read. A node holds one kit per account and keeps the first it took; a
 * signed kit replaces an unsigned one, and a signed kit with a later `issued` replaces a signed one. An unsigned kit never replaces
 * a signed one. So whoever saw a kit (another node, say) and posted a variant first cannot keep the owner's own split out.
 */
export type ReturnKitAuth = { key: 'full'; issued: number; signature: string }
export type ReturnKit = {
  account: string
  orderId: number
  denom: string
  slots: ReturnKitSlot[]
  /** One entry per slot but the last. */
  split: ReturnKitSplit[]
  orderExpiryHeight: number
  /** The least balance (and the least amount returned) that runs the kit; absent: the order's minimum alone decides. */
  minBalance?: bigint
  auth?: ReturnKitAuth
}

/** The same form as an attested slot's denomination (attest.ts): the proxy's `valid_native_denom`. */
const DENOM = { test: validNativeDenom }
const keysAre = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).sort().join(',') === keys.slice().sort().join(',')
const KIT_KEYS = ['v', 'account', 'order_id', 'denom', 'slots', 'split', 'order_expiry_height']
const OPTIONAL_KIT_KEYS = ['min_balance', 'auth']
/** Base64 of exactly one SLH-DSA-SHA2-128s signature. */
const isSignature = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 4 * Math.ceil(SLH_DSA_SHA2_128S.sigBytes / 3)) return false
  try {
    return fromBase64(value).length === SLH_DSA_SHA2_128S.sigBytes
  } catch (_error) {
    return false
  }
}
const parseAuth = (value: unknown): ReturnKitAuth | undefined =>
  (isRecord(value) && keysAre(value, ['key', 'issued', 'signature']) && value.key === 'full' && typeof value.issued === 'number' &&
    Number.isSafeInteger(value.issued) && value.issued >= 1 && isSignature(value.signature)
    ? { key: 'full', issued: value.issued, signature: value.signature } : undefined)
/** A decimal amount of at least 1 within u128, as the contract's `Uint128` is written. */
const amountOf = (value: unknown): bigint | undefined => {
  if (typeof value !== 'string' || !/^[1-9]\d{0,38}$/.test(value)) return undefined
  const parsed = BigInt(value)
  return parsed <= MAX_U128 ? parsed : undefined
}

/**
 * A kit from a request body or from the store's file: exactly the fields of the wire form, every one bounded (1 to 4 slots, a path of
 * 10 siblings, a quantum within u128), no slot or inner twice, the split's parts together at most the whole. Anything else is no kit.
 */
export const parseReturnKit = (body: unknown, prefix: string): ReturnKit | undefined => {
  if (!isRecord(body) || body.v !== RETURN_KIT_VERSION || !KIT_KEYS.every(key => key in body) ||
      !Object.keys(body).every(key => KIT_KEYS.includes(key) || OPTIONAL_KIT_KEYS.includes(key))) return undefined
  // Optional, but never null or empty when it is there.
  const minBalance = 'min_balance' in body ? amountOf(body.min_balance) : undefined
  if ('min_balance' in body && minBalance === undefined) return undefined
  const auth = 'auth' in body ? parseAuth(body.auth) : undefined
  if ('auth' in body && auth === undefined) return undefined
  const { account, order_id: orderId, denom, slots, split, order_expiry_height: orderExpiryHeight } = body
  if (!isAccountAddress(account, prefix) || typeof orderId !== 'number' || !Number.isInteger(orderId) || orderId < 0 || orderId > 0xffffffff ||
      typeof denom !== 'string' || !DENOM.test(denom) ||
      typeof orderExpiryHeight !== 'number' || !Number.isSafeInteger(orderExpiryHeight) || orderExpiryHeight < 1 ||
      !Array.isArray(slots) || slots.length < 1 || slots.length > MAX_KIT_SLOTS || !Array.isArray(split) || split.length !== slots.length - 1) return undefined
  const parsedSlots: ReturnKitSlot[] = []
  for (const slot of slots as unknown[]) {
    if (!isRecord(slot) || !keysAre(slot, ['k', 'inner', 'path'])) return undefined
    if (typeof slot.k !== 'number' || !Number.isInteger(slot.k) || slot.k < 0 || slot.k >= SLOT_COUNT || !isHex32(slot.inner) ||
        !Array.isArray(slot.path) || slot.path.length !== SLOT_DEPTH || !slot.path.every(isHex32)) return undefined
    parsedSlots.push({ k: slot.k, inner: slot.inner, path: [...slot.path as string[]] })
  }
  if (new Set(parsedSlots.map(slot => slot.k)).size !== parsedSlots.length || new Set(parsedSlots.map(slot => slot.inner)).size !== parsedSlots.length) return undefined
  const parsedSplit: ReturnKitSplit[] = []
  let parts = 0
  for (const part of split as unknown[]) {
    if (!isRecord(part) || !keysAre(part, ['bps', 'quantum'])) return undefined
    const quantum = amountOf(part.quantum)
    if (typeof part.bps !== 'number' || !Number.isInteger(part.bps) || part.bps < 1 || part.bps > SPLIT_BPS || quantum === undefined) return undefined
    parts += part.bps
    parsedSplit.push({ bps: part.bps, quantum })
  }
  if (parts > SPLIT_BPS) return undefined
  return { account: account as string, orderId, denom, slots: parsedSlots, split: parsedSplit, orderExpiryHeight, ...(minBalance !== undefined ? { minBalance } : {}),
    ...(auth ? { auth } : {}) }
}

/** The wire form of a kit (what the store keeps, and what makes two kits the same one). */
export const returnKitJson = (kit: ReturnKit): Record<string, unknown> => ({
  v: RETURN_KIT_VERSION, account: kit.account, order_id: kit.orderId, denom: kit.denom,
  slots: kit.slots.map(slot => ({ k: slot.k, inner: slot.inner, path: slot.path })),
  split: kit.split.map(part => ({ bps: part.bps, quantum: part.quantum.toString() })),
  order_expiry_height: kit.orderExpiryHeight,
  ...(kit.minBalance !== undefined ? { min_balance: kit.minBalance.toString() } : {}),
  ...(kit.auth ? { auth: { key: kit.auth.key, issued: kit.auth.issued, signature: kit.auth.signature } } : {}),
})

/**
 * C2: what the account's full key signs for a kit (an off-chain word to the nodes, under its own domain, so it is no contract
 * message): the deployment, the account, `issued`, and every field of the kit but `auth` in the wire form's order (slots as
 * `u32 k ‖ b32 inner ‖ b32 path × 10`, the split as `u16 bps ‖ u128 quantum`, `min_balance` as `u8 0` or `u8 1 ‖ u128`).
 */
export const returnKitDigest = (deployment: Deployment, kit: ReturnKit, issued: number): Uint8Array => {
  const encoder = withPrefix(deployment).str(kit.account).u64(issued).u32(kit.orderId).str(kit.denom).u64(kit.orderExpiryHeight).u8(kit.slots.length)
  for (const slot of kit.slots) {
    encoder.u32(slot.k).b32(fromHex32(slot.inner))
    for (const sibling of slot.path) encoder.b32(fromHex32(sibling))
  }
  encoder.u8(kit.split.length)
  for (const part of kit.split) encoder.u16(part.bps).u128(part.quantum)
  if (kit.minBalance === undefined) encoder.u8(0)
  else encoder.u8(1).u128(kit.minBalance)
  return H('hops/v1/sig/return-kit', encoder)
}

/** C2: whether `kit` replaces `held` for the same account: signed over unsigned, and a later `issued` over an earlier one. */
export const kitOutranks = (kit: ReturnKit, held: ReturnKit): boolean =>
  kit.auth !== undefined && (held.auth === undefined || kit.auth.issued > held.auth.issued)

/**
 * A node keeps one kit per account: a pay-in account is one swap's, and a second kit for it (under another order) is how a stranger
 * who got hold of a kit would have the node use the account's slots twice over.
 */
export const returnKitKey = (kit: Pick<ReturnKit, 'account'>): string => kit.account

/** Step 1 of the rule: the least a slot may carry. */
export const leastOf = (minimum: bigint, minDeposit = 0n): bigint => {
  const least = minimum > minDeposit ? minimum : minDeposit
  return least > 1n ? least : 1n
}

export type SplitSlot = { slot: ReturnKitSlot; amount: bigint }

/**
 * Steps 4 to 6 of the rule: the amounts of a return of `amount` into the kit's slots. Deterministic, so that two nodes holding the
 * same kit build the same return. `minimum` is the order's minimum of the denomination and `minDeposit` the denomination's
 * `min_deposit`; a slot below the larger of them is dropped (step 1).
 *
 * The spec leaves one case open, and its literal rule would build a return the contract refuses there: the rest itself can be below
 * the least (or nothing) while other slots are kept. Step 5 is that case: the last slot is dropped as well and the rest goes to the
 * last slot that is kept. The whole amount is always returned.
 *
 * Undefined when the amount is below the least: nothing is returned.
 */
export const splitReturn = (amount: bigint, kit: Pick<ReturnKit, 'slots' | 'split'>, minimum: bigint, minDeposit = 0n): SplitSlot[] | undefined => {
  const least = leastOf(minimum, minDeposit)
  if (amount < least || kit.split.length !== kit.slots.length - 1) return undefined
  const kept: SplitSlot[] = []
  let rest = amount
  kit.split.forEach((part, index) => {
    const share = amount * BigInt(part.bps) / (BigInt(SPLIT_BPS) * part.quantum) * part.quantum
    if (share < least) return
    kept.push({ slot: kit.slots[index], amount: share })
    rest -= share
  })
  // The parts are at most the whole (the parser's bound): never negative. Checked all the same, an amount is money.
  if (rest < 0n) return undefined
  if (rest >= least) kept.push({ slot: kit.slots[kit.slots.length - 1], amount: rest })
  else if (kept.length) kept[kept.length - 1] = { slot: kept[kept.length - 1].slot, amount: kept[kept.length - 1].amount + rest }
  else return undefined
  return kept
}

/**
 * Step 3 of the rule: what a node returns when its screening lets less than the whole balance into the Reserve (`shieldable`: the
 * balance less what is held back for a listed, unscreenable or unnamed source, or not read yet). Anyone can pay an account, so without
 * this one base unit from a listed address would block the return of a whole swap. The node returns `shieldable`, and the split runs
 * over that amount instead of the balance, but only when all hold:
 *
 * - `shieldable` is at or above the least a slot may carry (`minimum` and `minDeposit`, step 1), and
 * - what stays on the account, `balance − shieldable`, is below the order's `minimum` (the contract's claw-back: a standing-order
 *   return must leave less than the order's minimum, or nothing), and
 * - `shieldable` is at or above the kit's `min_balance`, when it has one (`atLeast`): less than that is not the deposit the kit is for.
 *
 * Otherwise undefined: nothing is returned, as for any refused screening. What stays is the held-back value; the node never returns it
 * (the kit is used by this return), and the owner handles it with the swap code. The amount is only what the node asks its screening
 * for: the leaf is issued for it by the attest route's checks, at their own reading, or not at all.
 */
export const returnableOf = (balance: bigint, shieldable: bigint, minimum: bigint, options: { minDeposit?: bigint; atLeast?: bigint } = {}): bigint | undefined => {
  if (shieldable < leastOf(minimum, options.minDeposit) || shieldable >= balance || (options.atLeast !== undefined && shieldable < options.atLeast)) return undefined
  return balance - shieldable < minimum ? shieldable : undefined
}

/**
 * The `return` by standing order that runs the kit (errata E-67: no signature, the account's current nonce, which it leaves alone),
 * with the node's own leaf for exactly these slots and amounts.
 */
export const orderReturnMessage = (kit: ReturnKit, nonce: number, slots: readonly SplitSlot[], attestation: NodeAttestationJson | Record<string, unknown>, expiryHeight: number) => ({
  return: {
    account: kit.account, nonce,
    slots: slots.map(({ slot, amount }) => ({ k: slot.k, inner: slot.inner, path: slot.path, coin: { denom: kit.denom, amount: amount.toString() } })),
    attestation, auth: { standing_order: { order_id: kit.orderId } }, expiry_height: expiryHeight,
  },
})
