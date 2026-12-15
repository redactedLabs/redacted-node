import { fromBase64, fromHex32, Hex32, isHex32, isRecord, isU64Number, MAX_U128, toBase64, toHex } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { H } from '../primitives/hash'
import { SLH_DSA_SHA2_128S, slhVerify } from '../primitives/slhdsa'
import { Deployment, withPrefix } from './deployment'
import { fullTreeLevels, pathFromLevels, rootFromPath } from './trees'

/**
 * Attestation roots and leaves (spec §7.3, decision D10). A node signs one Merkle root (under `C_an`) of the typed leaves
 * it issued, at most one root per block as the norm; an action carries its leaf's path (about 0.3 KB) instead of a
 * 7,856-byte signature.
 *
 *   deposit leaf          = H("hops/v1/leaf/deposit", P ‖ str(node) ‖ str(depositor) ‖ str(denom) ‖ u128(amount)
 *                                                    ‖ b32(inner) ‖ u64(expiry) ‖ u8(degraded))
 *   own-funds-return leaf = H("hops/v1/leaf/own-funds-return", P ‖ str(node) ‖ str(account) ‖ u64(account_nonce) ‖ u32(slots_used)
 *                                                    ‖ u32(n) ‖ (u32(k) ‖ b32(inner) ‖ str(denom) ‖ u128(amount))* ‖ u64(expiry))
 *                                                    (errata E-108, release C; release B's leaf has no u32(slots_used))
 *   screened-return leaf  = H("hops/v1/leaf/screened-return", P ‖ str(node) ‖ str(account) ‖ u64(account_nonce) ‖ u32(slots_used)
 *                                                    ‖ slots ‖ u64(expiry))
 *                                                    (errata E-52, pass 14; E-116, release C; release B's leaf has no u32(slots_used))
 *   own-return admission  = H("hops/v1/leaf/own-return-admit", P ‖ str(node) ‖ str(account) ‖ u64(pending_id) ‖ b32(inner)
 *                                                    ‖ str(denom) ‖ u128(amount) ‖ u64(expiry))                (errata E-90, release C)
 *   signed root           = H("hops/v1/sig/attest-root", P ‖ str(node) ‖ u64(issue_height) ‖ u32(count) ‖ b32(root))
 */

/** `MAX_ATTESTATION_VALIDITY`: leaves expire at most this far ahead, and an inline root's issue height is at most this old. */
export const MAX_ATTESTATION_VALIDITY = 600
/** Leaves under one root (§7.3). */
export const MAX_ROOT_LEAVES = 65_536
/** Roots one node registers per block (`TooManyRoots`). */
export const MAX_ROOTS_PER_BLOCK = 4

export type DepositLeafFields = {
  node: string; depositor: string; denom: string; amount: bigint; inner: Uint8Array; expiryHeight: number; degraded: boolean
}

export type SlotReturnFields = { k: number; inner: Uint8Array; denom: string; amount: bigint }

/** The fields every return leaf binds (the screened-return leaf's, E-52). */
export type ReturnLeafFields = {
  node: string; account: string; accountNonce: bigint | number; slots: readonly SlotReturnFields[]; expiryHeight: number
}

/**
 * The own-funds leaf's fields. `slotsUsed` (errata E-108, release C): the account's `slots_used` as the node read it together with the
 * nonce, bound right after the nonce; null is release B's leaf, which has no such field (`ownLeafForm`, chain.ts, says which one the
 * proxy checks). Never a default: every caller names the form, so that no leaf of one release is signed for the other by omission.
 */
export type OwnFundsLeafFields = ReturnLeafFields & { slotsUsed: number | null }
/**
 * The screened-return leaf's fields (errata E-116, release C): the same `slotsUsed` after the nonce, null for release B's leaf. The node
 * signs and checks the form its probe of the own-funds leaf names (ownLeafForm.ts): the proxy of release C binds the count in both leaves.
 */
export type ScreenedReturnLeafFields = OwnFundsLeafFields

export const depositLeaf = (deployment: Deployment, fields: DepositLeafFields): Uint8Array =>
  H('hops/v1/leaf/deposit', withPrefix(deployment).str(fields.node).str(fields.depositor).str(fields.denom).u128(fields.amount)
    .b32(fields.inner).u64(fields.expiryHeight).u8(fields.degraded ? 1 : 0))

/** The slot list as every return digest binds it: `u32(n) ‖ (u32(k) ‖ b32(inner) ‖ str(denom) ‖ u128(amount))*`. */
export const encodeSlots = (ce: CE, slots: readonly SlotReturnFields[]): CE => {
  ce.u32(slots.length)
  for (const slot of slots) ce.u32(slot.k).b32(slot.inner).str(slot.denom).u128(slot.amount)
  return ce
}

/**
 * Errata E-108 (release C): a return by standing order leaves the nonce alone (E-67) but raises the account's `slots_used`, so an own-funds
 * leaf granted before it no longer verifies: no coin leaves the account between the node's reading and the leaf's use without killing the
 * leaf (every other outflow raises the nonce). Release B's leaf (`slotsUsed` null) binds the nonce only.
 */
export const ownFundsLeaf = (deployment: Deployment, fields: OwnFundsLeafFields): Uint8Array =>
  H('hops/v1/leaf/own-funds-return', encodeSlots(returnLeafHead(deployment, fields), fields.slots).u64(fields.expiryHeight))

/** `P ‖ str(node) ‖ str(account) ‖ u64(account_nonce)`, then `u32(slots_used)` unless the form is release B's (null). */
const returnLeafHead = (deployment: Deployment, fields: OwnFundsLeafFields): CE => {
  const ce = withPrefix(deployment).str(fields.node).str(fields.account).u64(fields.accountNonce)
  if (fields.slotsUsed !== null) {
    if (!Number.isSafeInteger(fields.slotsUsed) || fields.slotsUsed < 0 || fields.slotsUsed > 0xffffffff) throw new Error('Invalid slots_used')
    ce.u32(fields.slotsUsed)
  }
  return ce
}

/** The `slots_used` of the fixed own-funds sample (`ownLeafSampleQuery`): not 0, so that a proxy that ignored the field would differ. */
export const OWN_LEAF_SAMPLE_SLOTS_USED = 3
const OWN_LEAF_SAMPLE_SLOTS = [
  { k: 0, inner: '5a'.repeat(32), denom: 'rune', amount: '18446744073709551621' },
  { k: 1023, inner: 'a5'.repeat(32), denom: 'x/ruji', amount: '1' },
]
/**
 * The fixed own-funds sample the node asks the proxy's `own_funds_leaf_digest` of (selfCheck.ts at start, the E-108 probe at run time,
 * chain.ts `ownLeafProbe`): both ends of the slot range, an amount above 2^64, a token denomination. `slotsUsed` null asks release B's
 * form (no `slots_used` field, which release B refuses as an unknown field and release C as a missing one).
 */
export const ownLeafSampleQuery = (node: string, expiryHeight: number, slotsUsed: number | null): Record<string, unknown> => ({ own_funds_leaf_digest: {
  node, account: node, account_nonce: 7, ...(slotsUsed === null ? {} : { slots_used: slotsUsed }), slots: OWN_LEAF_SAMPLE_SLOTS.map(slot => ({ ...slot })),
  expiry_height: expiryHeight,
} })
/** This node's own leaf over the sample of `ownLeafSampleQuery`. */
export const ownLeafSample = (deployment: Deployment, node: string, expiryHeight: number, slotsUsed: number | null): Uint8Array =>
  ownFundsLeaf(deployment, { node, account: node, accountNonce: 7, slotsUsed, expiryHeight,
    slots: OWN_LEAF_SAMPLE_SLOTS.map(slot => ({ k: slot.k, inner: fromHex32(slot.inner), denom: slot.denom, amount: BigInt(slot.amount) })) })

/**
 * Errata E-52 (pass 14): the screened-return leaf, the same fields as the own-funds leaf under `hops/v1/leaf/screened-return`: the node
 * screened the account and its flagged funding sources (the reject voter's accounting) and checked no own value; the return is
 * third-party money that waits `return_delay_blocks` (0 = inserted at once) instead of the unattested wait. Errata E-116 (release C): it
 * binds the account's `slots_used` after the nonce as the own-funds leaf does, so a standing order's return (the nonce stays, E-67) kills a
 * screened leaf granted before it and coins that arrived after the node's screening never enter under it. Release B's leaf (`slotsUsed`
 * null) has no count (known issue KI-10 of release C's contract tree).
 */
export const screenedReturnLeaf = (deployment: Deployment, fields: ScreenedReturnLeafFields): Uint8Array =>
  H('hops/v1/leaf/screened-return', encodeSlots(returnLeafHead(deployment, fields), fields.slots).u64(fields.expiryHeight))

export type OwnReturnAdmitFields = {
  node: string; account: string; pendingId: number; inner: Uint8Array; denom: string; amount: bigint; expiryHeight: number
}

/**
 * Errata E-90 (release C, owner decision X1): the own-return admission leaf over one pending third-party return entry (its id, which no
 * other entry takes, the account that returned it, the note's inner, the denomination and the amount): the node checked that the entry's
 * coin left the account as the account's own value. `admit_own_return { id, attestation }` then puts the note in at once as the own-funds
 * return it should have been. Its own label: neither an own-funds-return leaf nor a screened-return leaf is ever read as one.
 */
export const ownReturnAdmitLeaf = (deployment: Deployment, fields: OwnReturnAdmitFields): Uint8Array =>
  H('hops/v1/leaf/own-return-admit', withPrefix(deployment).str(fields.node).str(fields.account).u64(fields.pendingId).b32(fields.inner)
    .str(fields.denom).u128(fields.amount).u64(fields.expiryHeight))

export const attestRootDigest = (deployment: Deployment, node: string, issueHeight: number, count: number, root: Uint8Array): Uint8Array =>
  H('hops/v1/sig/attest-root', withPrefix(deployment).str(node).u64(issueHeight).u32(count).b32(root))

/** `D = ⌈log2(count)⌉`: siblings per path (0 for a single leaf, which is its own root). */
export const attestTreeDepth = (count: number): number => {
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_ROOT_LEAVES) throw new Error('Invalid attestation leaf count')
  let depth = 0
  while (2 ** depth < count) depth++
  return depth
}

export type AttestTree = { root: Uint8Array; count: number; depth: number; paths: Uint8Array[][] }

/** The tree over `count` leaves: padded with `0^32` to `2^D`, nodes `C_an`; every leaf's path. */
export const attestTree = (leaves: readonly Uint8Array[]): AttestTree => {
  const depth = attestTreeDepth(leaves.length)
  const levels = fullTreeLevels('an', leaves, depth)
  return { root: levels[depth][0], count: leaves.length, depth, paths: leaves.map((_leaf, index) => pathFromLevels(levels, index)) }
}

/** The JSON `NodeAttestation` (§6.6). */
export type NodeAttestationJson = {
  node: string
  expiry_height: number
  root: { registered: { root: Hex32 } } | { inline: { root: Hex32; issue_height: number; count: number; signature: string } }
  leaf_index: number
  path: Hex32[]
}

export const inlineAttestation = (params: {
  node: string; expiryHeight: number; root: Uint8Array; issueHeight: number; count: number; signature: Uint8Array; leafIndex: number; path: readonly Uint8Array[]
}): NodeAttestationJson => ({
  node: params.node,
  expiry_height: params.expiryHeight,
  root: { inline: { root: toHex(params.root), issue_height: params.issueHeight, count: params.count, signature: toBase64(params.signature) } },
  leaf_index: params.leafIndex,
  path: params.path.map(toHex),
})

export type ParsedNodeAttestation = {
  node: string
  expiryHeight: number
  root: Uint8Array
  inline?: { issueHeight: number; count: number; signature: Uint8Array }
  leafIndex: number
  path: Uint8Array[]
}

const keysAre = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).sort().join(',') === keys.slice().sort().join(',')

/** Strict parse of a `NodeAttestation` (unknown fields refused, as the contract's `cw_serde` does). */
export const parseNodeAttestation = (value: unknown): ParsedNodeAttestation | undefined => {
  if (!isRecord(value) || !keysAre(value, ['node', 'expiry_height', 'root', 'leaf_index', 'path'])) return undefined
  const { node, expiry_height: expiryHeight, root, leaf_index: leafIndex, path } = value
  if (typeof node !== 'string' || !isU64Number(expiryHeight) || !isU64Number(leafIndex) || leafIndex > 0xffffffff ||
      !Array.isArray(path) || path.length > 16 || !path.every(isHex32) || !isRecord(root)) return undefined
  const keys = Object.keys(root)
  if (keys.length !== 1) return undefined
  if (keys[0] === 'registered') {
    const registered = root.registered
    if (!isRecord(registered) || !keysAre(registered, ['root']) || !isHex32(registered.root)) return undefined
    return { node, expiryHeight, root: fromHex32(registered.root), leafIndex, path: path.map(fromHex32) }
  }
  if (keys[0] === 'inline') {
    const inline = root.inline
    if (!isRecord(inline) || !keysAre(inline, ['root', 'issue_height', 'count', 'signature']) || !isHex32(inline.root) ||
        !isU64Number(inline.issue_height) || !isU64Number(inline.count) || inline.count < 1 || inline.count > MAX_ROOT_LEAVES ||
        typeof inline.signature !== 'string') return undefined
    let signature: Uint8Array
    try { signature = fromBase64(inline.signature) } catch (_error) { return undefined }
    if (signature.length !== SLH_DSA_SHA2_128S.sigBytes) return undefined
    return {
      node, expiryHeight, root: fromHex32(inline.root), leafIndex, path: path.map(fromHex32),
      inline: { issueHeight: inline.issue_height, count: inline.count, signature },
    }
  }
  return undefined
}

export type AttestationRefusal = 'AttestationNodeInactive' | 'AttestationExpired' | 'InvalidAttestation'

/** What verification needs of the chain (the contract reads its own state; the node reads the proxy's queries). */
export type AttestationChainView = {
  now: number
  /** The node is active and the emergency exit is closed. */
  nodeActive(node: string): boolean
  attestVk(node: string): Uint8Array | undefined
  /**
   * A registered root's stored count and expiry, if registered under the node's current attestation-key generation (errata
   * E-30: a root of an older generation reads as not registered; an inline reference to it needs a fresh signature by the
   * current key).
   */
  registeredRoot(node: string, root: Uint8Array): { count: number; expires: number } | undefined
}

/**
 * Verification of a `NodeAttestation` for a leaf the verifier computed from the action (§7.3 steps 1-4), exactly as the
 * contract does it: the node software runs it before relaying an action that carries another node's attestation, so
 * that it never pays gas for one the contract refuses.
 */
export const verifyNodeAttestation = (deployment: Deployment, attestation: ParsedNodeAttestation, leaf: Uint8Array,
  view: AttestationChainView): { ok: true; count: number } | { ok: false; error: AttestationRefusal } => {
  if (!view.nodeActive(attestation.node)) return { ok: false, error: 'AttestationNodeInactive' }
  if (attestation.expiryHeight < view.now || attestation.expiryHeight > view.now + MAX_ATTESTATION_VALIDITY) {
    return { ok: false, error: 'AttestationExpired' }
  }
  let count: number
  const registered = view.registeredRoot(attestation.node, attestation.root)
  if (registered && registered.expires >= view.now) {
    count = registered.count
  } else if (attestation.inline) {
    const { issueHeight, signature } = attestation.inline
    if (issueHeight > view.now || issueHeight + MAX_ATTESTATION_VALIDITY < view.now ||
        attestation.expiryHeight > issueHeight + MAX_ATTESTATION_VALIDITY) return { ok: false, error: 'AttestationExpired' }
    const vk = view.attestVk(attestation.node)
    if (!vk) return { ok: false, error: 'AttestationNodeInactive' }
    const digest = attestRootDigest(deployment, attestation.node, issueHeight, attestation.inline.count, attestation.root)
    if (!slhVerify(SLH_DSA_SHA2_128S, digest, signature, vk)) return { ok: false, error: 'InvalidAttestation' }
    count = attestation.inline.count
  } else {
    // A `registered` reference to a root that is not registered under the node's current attestation-key generation
    // (errata E-30, freeze 3 v2.5: roots die with the hot key) is the proxy's `InvalidAttestation`.
    return { ok: false, error: 'InvalidAttestation' }
  }
  if (attestation.leafIndex >= count || attestation.path.length !== attestTreeDepth(count)) return { ok: false, error: 'InvalidAttestation' }
  const computed = rootFromPath('an', leaf, attestation.leafIndex, attestation.path)
  if (Buffer.compare(Buffer.from(computed), Buffer.from(attestation.root)) !== 0) return { ok: false, error: 'InvalidAttestation' }
  return { ok: true, count }
}

export const isAmount = (value: bigint): boolean => value >= 1n && value <= MAX_U128
