import { bigEndian, concatBytes, MAX_U128 } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { addr32, denom32, H } from '../primitives/hash'
import { Deployment } from './deployment'
import { STMT_FAST1, STMT_FAST2, STMT_SLOW1, StatementId, ZERO32 } from './notes'

/**
 * Proof statements as the node sees them (spec §5): the context digest `ctx` (§5.5), the public-input vectors of FAST1,
 * FAST2 and SLOW1 (§5.2-§5.4), their digest `pi_digest` (§5.7), the verifying-key ids and the proof envelope (§5.8).
 *
 * The node computes the public inputs of every ZK action it relays exactly as the contract will (from the message, the
 * proxy's configuration and mode), and verifies the proof against them with its independent verifier before it pays
 * gas (§8.3, §8.5); it matches watched second proofs to queue items by `pi_digest` (§11).
 */

export const CTX_VERSION = 1
export const ACTION_WITHDRAW = 1
export const ACTION_FUND = 2
export const ACTION_MERGE = 3
export const ACTION_SLOW = 4
export const ACTION_CANARY_SOUNDNESS = 5
export const ACTION_CANARY_NOTE = 6

export const ctxDigest = (deployment: Deployment, actionKind: number, stmtId: number, payload: Uint8Array, relayer: string,
  expiryHeight: number | bigint): Uint8Array =>
  H('hops/v1/ctx', new CE().u16(CTX_VERSION).b32(deployment.deploymentId).str(deployment.chainId).str(deployment.proxy)
    .u16(actionKind).u16(stmtId).bytes(payload).str(relayer).u64(expiryHeight))

export type FeeContext = {
  /** The proxy's `fee_policy_version`. */
  feePolicyVersion: number | bigint
  /** The proxy's `withdraw_fee_bps`. */
  withdrawFeeBps: number
}

/** `fee = ⌈amount · withdraw_fee_bps / 10,000⌉` (§6.6.3); the exact fee coins `ctx` binds (none when the fee is 0). */
export const withdrawFee = (amount: bigint, withdrawFeeBps: number): bigint => (amount * BigInt(withdrawFeeBps) + 9_999n) / 10_000n
export const feeCoins = (denom: string, amount: bigint, withdrawFeeBps: number): Array<{ denom: string; amount: bigint }> => {
  const fee = withdrawFee(amount, withdrawFeeBps)
  return fee > 0n ? [{ denom, amount: fee }] : []
}

export const withdrawPayload = (recipient: string, denom: string, amount: bigint, homeOnly: boolean, fees: FeeContext): Uint8Array =>
  new CE().str(recipient).str(denom).u128(amount).u8(homeOnly ? 1 : 0).u64(fees.feePolicyVersion).u16(fees.withdrawFeeBps)
    .coins(feeCoins(denom, amount, fees.withdrawFeeBps)).finish()

/**
 * Errata E-71 (1): a FUND or SLOW payload ends with `u8(kind) ‖ u64(consent.nonce)` exactly when the message carries a funding
 * consent (`kind` 1 fund, 2 SLOW, as in row 25), so a consent added to or stripped from a proved action changes `ctx`.
 */
export const CONSENT_SUFFIX_KIND_FUND = 1
export const CONSENT_SUFFIX_KIND_SLOW = 2
const withConsent = (ce: CE, kind: number, consentNonce: number | bigint | undefined): CE =>
  consentNonce === undefined ? ce : ce.u8(kind).u64(consentNonce)

/** FUND: `str(account) ‖ str(denom) ‖ u128(amount) ‖ u8(0) ‖ u8(create) ‖ b32(account_salt or 0^32)` [‖ `u8(1) ‖ u64(nonce)`]. */
export const fundPayload = (account: string, denom: string, amount: bigint, accountSalt: Uint8Array | undefined, consentNonce?: number | bigint): Uint8Array =>
  withConsent(new CE().str(account).str(denom).u128(amount).u8(0).u8(accountSalt ? 1 : 0).b32(accountSalt ?? ZERO32), CONSENT_SUFFIX_KIND_FUND, consentNonce).finish()

export const mergePayload = (): Uint8Array => new Uint8Array(0)

/** SLOW: `str(recipient) ‖ str(denom) ‖ u128(amount) ‖ u8(slow_class) ‖ u64(fee_policy_version) ‖ u16(withdraw_fee_bps) ‖ coins(protocol_fees)` [‖ `u8(2) ‖ u64(nonce)`]. */
export const slowPayload = (recipient: string, denom: string, amount: bigint, slowClass: number, fees: FeeContext, consentNonce?: number | bigint): Uint8Array =>
  withConsent(new CE().str(recipient).str(denom).u128(amount).u8(slowClass).u64(fees.feePolicyVersion).u16(fees.withdrawFeeBps)
    .coins(feeCoins(denom, amount, fees.withdrawFeeBps)), CONSENT_SUFFIX_KIND_SLOW, consentNonce).finish()

export const canaryPayload = (claimant: string, index: number): Uint8Array => new CE().str(claimant).u32(index).finish()

// ----------------------------------------------------------------------------------------------- public inputs

const words32 = (bytes: Uint8Array): number[] => {
  if (bytes.length !== 32) throw new Error('Expected a 32-byte public input')
  const out: number[] = []
  for (let index = 0; index < 32; index += 4) out.push(((bytes[index] << 24) | (bytes[index + 1] << 16) | (bytes[index + 2] << 8) | bytes[index + 3]) >>> 0)
  return out
}
const amountWords = (amount: bigint): number[] => {
  if (amount < 0n || amount > MAX_U128) throw new Error('Public amount out of range')
  return words32(concatBytes(new Uint8Array(16), bigEndian(amount, 16))).slice(4)
}

export type Fast1Inputs = {
  root: Uint8Array; nf: Uint8Array; cmOut: Uint8Array; amount: bigint; denom32: Uint8Array; recipient32: Uint8Array
  destMask: number; homeOnly: boolean; hc: Uint8Array; ctx: Uint8Array
}
export const fast1Words = (pi: Fast1Inputs): number[] => [
  ...words32(pi.root), ...words32(pi.nf), ...words32(pi.cmOut), ...amountWords(pi.amount), ...words32(pi.denom32),
  ...words32(pi.recipient32), pi.destMask, pi.homeOnly ? 1 : 0, ...words32(pi.hc), ...words32(pi.ctx),
]

export type Fast2Inputs = {
  root: Uint8Array; nfA: Uint8Array; nfB: Uint8Array; cmOut: Uint8Array; amount: bigint; assetPublic: boolean; denom32: Uint8Array
  recipient32: Uint8Array; destMask: number; homeOnly: boolean; hc: Uint8Array; ctx: Uint8Array
}
export const fast2Words = (pi: Fast2Inputs): number[] => [
  ...words32(pi.root), ...words32(pi.nfA), ...words32(pi.nfB), ...words32(pi.cmOut), ...amountWords(pi.amount), pi.assetPublic ? 1 : 0,
  ...words32(pi.denom32), ...words32(pi.recipient32), pi.destMask, pi.homeOnly ? 1 : 0, ...words32(pi.hc), ...words32(pi.ctx),
]

export type Slow1Inputs = {
  root: Uint8Array; nf: Uint8Array; cmOut: Uint8Array; amount: bigint; denom32: Uint8Array; v: Uint8Array; slowClass: number
  hd: Uint8Array; ctx: Uint8Array
}
export const slow1Words = (pi: Slow1Inputs): number[] => [
  ...words32(pi.root), ...words32(pi.nf), ...words32(pi.cmOut), ...amountWords(pi.amount), ...words32(pi.denom32), ...words32(pi.v),
  pi.slowClass, ...words32(pi.hd), ...words32(pi.ctx),
]

/** Public inputs per statement (62, 71, 61 words). */
export const NUM_PUBLIC: Readonly<Record<StatementId, number>> = { [STMT_FAST1]: 62, [STMT_FAST2]: 71, [STMT_SLOW1]: 61 }

/** `pi_bytes`: every word as 4 big-endian bytes. */
export const piBytes = (words: readonly number[]): Uint8Array => {
  const out = new Uint8Array(4 * words.length)
  words.forEach((word, index) => {
    if (!Number.isInteger(word) || word < 0 || word > 0xffffffff) throw new Error('Public input word out of range')
    out[4 * index] = word >>> 24
    out[4 * index + 1] = (word >>> 16) & 0xff
    out[4 * index + 2] = (word >>> 8) & 0xff
    out[4 * index + 3] = word & 0xff
  })
  return out
}

/** `pi_digest = H("hops/v1/pi", u16(stmt_id) ‖ bytes(pi_bytes))`. */
export const piDigest = (stmtId: number, publicInputs: Uint8Array): Uint8Array => H('hops/v1/pi', new CE().u16(stmtId).bytes(publicInputs))

/** The statement whose public-input length this is, if any. */
export const statementOfLength = (length: number): StatementId | undefined =>
  length === 4 * 62 ? STMT_FAST1 : length === 4 * 71 ? STMT_FAST2 : length === 4 * 61 ? STMT_SLOW1 : undefined

// ----------------------------------------------------------------------------------------------- keys and envelope

/** Profiles (§5.6). */
export const PROFILE_P128J3 = 0x01
export const PROFILE_P128U = 0x02
export const PROFILE_P100U3 = 0x03
export const PROFILE_P128U24 = 0x04
export const PROFILE_CAN60 = 0x10
export const PROFILE_CAN80 = 0x11

export const vkId = (stmtId: number, profileId: number): number => ((stmtId & 0xff) << 8) | (profileId & 0xff)
/** The statement a `vk_id` is for (its high byte). */
export const STMT_OF_VK = (vk: number): number => vk >> 8

/** The `vk_id`s the v1 verifier holds (§5.7), 0x04 included as the FAST2 contingency. */
export const V1_VK_IDS: readonly number[] = [
  ...[PROFILE_P128J3, PROFILE_P128U, PROFILE_P100U3, PROFILE_CAN60, PROFILE_CAN80].map(profile => vkId(STMT_FAST1, profile)),
  ...[PROFILE_P128J3, PROFILE_P128U, PROFILE_P100U3, PROFILE_P128U24].map(profile => vkId(STMT_FAST2, profile)),
  ...[PROFILE_P128J3, PROFILE_P128U, PROFILE_P100U3].map(profile => vkId(STMT_SLOW1, profile)),
]

/**
 * The second proofs' keys (§11, errata E-15): P-128U for FAST1 and SLOW1, P-128U24 (0x0204) for FAST2, as the proxy names
 * them in `config.constants.second_vk_ids` (freeze 3 v1.3: 258, 516, 770). Used when a proxy does not say.
 */
export const DEFAULT_SECOND_VK_IDS: readonly number[] = [vkId(STMT_FAST1, PROFILE_P128U), vkId(STMT_FAST2, PROFILE_P128U24), vkId(STMT_SLOW1, PROFILE_P128U)]

/** The second proof's key of a statement: the proxy's (`second_vk_ids`), never chosen by a message. */
export const secondProofVkId = (stmtId: number, secondVkIds: readonly number[] = DEFAULT_SECOND_VK_IDS): number => {
  const found = secondVkIds.find(id => id >> 8 === stmtId)
  if (found === undefined) throw new Error('No second-proof key for this statement')
  return found
}

/** `envelope = u8(1) ‖ u16(vk_id) ‖ u32(len) ‖ proof_bytes` (§5.8). */
export const buildEnvelope = (vk: number, proofBytes: Uint8Array): Uint8Array =>
  concatBytes(new CE().u8(1).u16(vk).u32(proofBytes.length).finish(), proofBytes)

export type Envelope = { vkId: number; proofBytes: Uint8Array }

export const parseEnvelope = (envelope: Uint8Array): Envelope | undefined => {
  if (envelope.length < 7 || envelope[0] !== 1) return undefined
  const vk = (envelope[1] << 8) | envelope[2]
  const length = ((envelope[3] << 24) | (envelope[4] << 16) | (envelope[5] << 8) | envelope[6]) >>> 0
  if (envelope.length !== 7 + length) return undefined
  return { vkId: vk, proofBytes: envelope.subarray(7) }
}

/** Inputs to the FAST1, FAST2 and SLOW1 builders that come from the chain, not from the message. */
export type ChainContext = {
  deployment: Deployment
  fees: FeeContext
  /** `dest_mask` passed to FAST (§6.3): 3 in Normal and Alarm, 2 in Bunker-K. */
  destMask: number
}

export const recipientWord = (recipient: string): Uint8Array => addr32(recipient)
export const denomWord = (denom: string): Uint8Array => denom32(denom)
