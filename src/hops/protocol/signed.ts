import { fromBase64, fromHex32 } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { H } from '../primitives/hash'
import { Deployment, withPrefix } from './deployment'
import { encodeSlots, SlotReturnFields } from './attestation'

/**
 * The signed types of spec §7.2. Every digest is `H(type_tag, fields)` with the deployment prefix
 * `P = b32(deployment_id) ‖ str(chain_id) ‖ str(proxy)` first (row 22, the timelock's co-signatures, binds the live
 * chain id and the timelock instead). A key signs only its own types (§7.1); the node's hot `attest_vk` signs rows 1
 * and 4-7, its cold `operator_vk` rows 2 and 3. The others are built here so that the node can check, before it pays
 * gas, that a relayed account, agent or veto message carries a signature the contract will accept.
 */

export const KEY_FULL = 1
export const KEY_SAFE = 2
export type KeyKind = typeof KEY_FULL | typeof KEY_SAFE
export const keyKindOf = (value: unknown): KeyKind | undefined => value === 'full' ? KEY_FULL : value === 'safe' ? KEY_SAFE : undefined

export type FeeCoin = { denom: string; amount: bigint | string }

// ---------------------------------------------------------------------------------------------------------- node rows

/** Row 2: proof of possession, signed by both node keys. */
export const nodeRegisterDigest = (deployment: Deployment, operator: string, attestVk: Uint8Array, operatorVk: Uint8Array): Uint8Array =>
  H('hops/v1/sig/node-register', withPrefix(deployment).str(operator).b32(attestVk).bytes(operatorVk))

/** Row 3 `op_kind`s (§6.6.8; errata E-79 adds `set_payout`). */
export const OP_KIND = { update: 1, unbond: 2, claim: 3, rebond: 4, open_delegation: 5, close_delegation: 6, mimir_vote: 7, set_payout: 8 } as const
export type OpKind = keyof typeof OP_KIND

/** Row 3: `OperatorAuth` with the cold key; `opPayload` is the CE of the message's other fields in declaration order. */
export const nodeOpDigest = (deployment: Deployment, operator: string, opKind: OpKind, opPayload: Uint8Array, nonce: number | bigint,
  expiryHeight: number): Uint8Array =>
  H('hops/v1/sig/node-op', withPrefix(deployment).str(operator).u16(OP_KIND[opKind]).bytes(opPayload).u64(nonce).u64(expiryHeight))

/**
 * `op_payload` of `set_payout` (op_kind 8, errata E-79, the proxy's `payout_payload`): `str(payout)`. The digest names the operator
 * and the payout, so any sender may carry the signature: the cold key alone decides, the chain key is neither needed nor able to stop it.
 */
export const setPayoutPayload = (payout: string): Uint8Array => new CE().str(payout).finish()

/** Row 4. */
export const heartbeatDigest = (deployment: Deployment, node: string, signedHeight: number): Uint8Array =>
  H('hops/v1/sig/node-heartbeat', withPrefix(deployment).str(node).u64(signedHeight))

/** Row 5. */
export const alarmDigest = (deployment: Deployment, node: string, on: boolean, signedHeight: number): Uint8Array =>
  H('hops/v1/sig/node-alarm', withPrefix(deployment).str(node).u8(on ? 1 : 0).u64(signedHeight))

/** Row 6. */
export const rejectDigest = (deployment: Deployment, node: string, pendingId: number | bigint, reason: string, signedHeight: number): Uint8Array =>
  H('hops/v1/sig/node-reject', withPrefix(deployment).str(node).u64(pendingId).str(reason).u64(signedHeight))

/** Row 7. */
export const challengeDigest = (deployment: Deployment, node: string, itemId: number | bigint, signedHeight: number): Uint8Array =>
  H('hops/v1/sig/node-challenge', withPrefix(deployment).str(node).u64(itemId).u64(signedHeight))

/**
 * Not a row of §7.2 (the proxy takes no message with it): the node's own statement of its drive key (Stage B, the driven exit), signed with
 * the hot `attest_vk` and given out in `GET /node` as `drive_key_signature`. A client seals a swap vault's spend key to `drive_key`, so it
 * must be this node's and not that of whoever answers for the node's endpoint: the client verifies the signature under the `attest_vk` the
 * proxy's registry holds for the operator. `signedHeight`: the chain height the node read when it signed (the node signs anew at least
 * every 600 blocks; a client takes none that is much older, so a key the operator rotated out is not served back for long).
 *
 * The bytes: `SHA-256(str("hops/v1/sig/node-drive-key") ‖ b32(deployment_id) ‖ str(chain_id) ‖ str(proxy) ‖ str(node) ‖ b32(drive_key) ‖
 * u64(signed_height))`, `str(s) = u32_be(len) ‖ UTF-8(s)`, `u64` big-endian, `node` the operator's address, `drive_key` the 32 raw bytes
 * of the X25519 public key. The signature is SLH-DSA-SHA2-128s over these 32 bytes, as for every other signed type.
 */
export const driveKeyDigest = (deployment: Deployment, node: string, driveKey: Uint8Array, signedHeight: number): Uint8Array =>
  H('hops/v1/sig/node-drive-key', withPrefix(deployment).str(node).b32(driveKey).u64(signedHeight))

// ------------------------------------------------------------------------------------------------ canonical calls

/**
 * A `Call` as the proxy's JSON carries it. Errata E-98 (release C): a THORChain asset may be a synth (`synth`, absent is false and is
 * written absent, so a native or secured asset reads as before and a release B proxy takes it).
 */
export type ThorchainAssetJson = { chain: string; symbol: string; ticker: string; secured: boolean; synth?: boolean }
export type CallJson =
  | { bank_send: { to_address: string; amount: Array<{ denom: string; amount: string }> } }
  | { wasm_execute: { contract_addr: string; msg: string; funds: Array<{ denom: string; amount: string }> } }
  | { thorchain_deposit: { denom: string; asset: ThorchainAssetJson; amount: string; memo: string } }

/** The asset form in the canonical bytes (errata E-98, `ThorchainAsset::form`): 0 native, 1 secured, 2 synth. */
export const assetForm = (asset: ThorchainAssetJson): number => (asset.secured ? 1 : asset.synth === true ? 2 : 0)

const encodeCoinsUnchecked = (ce: CE, coins: ReadonlyArray<{ denom: string; amount: string | bigint }>): CE => {
  ce.u32(coins.length)
  for (const coin of coins) ce.str(coin.denom).u128(coin.amount)
  return ce
}

/** `canonical_calls`: `u32(n) ‖ call*` with kinds 1 bank_send, 2 wasm_execute, 3 thorchain_deposit (its asset's form, E-98). */
export const canonicalCalls = (calls: readonly CallJson[]): Uint8Array => {
  const ce = new CE().u32(calls.length)
  for (const call of calls) {
    if ('bank_send' in call) {
      encodeCoinsUnchecked(ce.u16(1).str(call.bank_send.to_address), call.bank_send.amount)
    } else if ('wasm_execute' in call) {
      ce.u16(2).str(call.wasm_execute.contract_addr).bytes(fromBase64(call.wasm_execute.msg))
      encodeCoinsUnchecked(ce, call.wasm_execute.funds)
    } else if ('thorchain_deposit' in call) {
      const body = call.thorchain_deposit
      ce.u16(3).str(body.denom).str(body.asset.chain).str(body.asset.symbol).str(body.asset.ticker).u16(assetForm(body.asset))
        .u128(body.amount).str(body.memo)
    } else {
      throw new Error('Unknown call kind')
    }
  }
  return ce.finish()
}

// ------------------------------------------------------------------------------------------------- account rows

const relayerFeeFields = (ce: CE, fee: FeeCoin | undefined, recipient: string, feePolicyVersion: number | bigint, protocolFeeBps: number,
  protocolFees: readonly FeeCoin[]): CE => {
  if (fee) ce.u8(1).str(fee.denom).u128(fee.amount)
  else ce.u8(0)
  ce.str(recipient).u64(feePolicyVersion).u16(protocolFeeBps)
  return encodeCoinsUnchecked(ce, protocolFees)
}

/** Row 8. */
export const accountCallDigest = (deployment: Deployment, f: {
  account: string; nonce: number | bigint; key: KeyKind; calls: Uint8Array; relayerFee?: FeeCoin; relayerFeeRecipient: string
  feePolicyVersion: number | bigint; protocolFeeBps: number; protocolFees: readonly FeeCoin[]; expiryHeight: number
}): Uint8Array =>
  H('hops/v1/sig/account-call', relayerFeeFields(withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key).bytes(f.calls),
    f.relayerFee, f.relayerFeeRecipient, f.feePolicyVersion, f.protocolFeeBps, f.protocolFees).u64(f.expiryHeight))

/** Row 9. */
export const accountReturnDigest = (deployment: Deployment, f: {
  account: string; nonce: number | bigint; key: KeyKind; slots: readonly SlotReturnFields[]; expiryHeight: number
}): Uint8Array =>
  H('hops/v1/sig/account-return', encodeSlots(withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key), f.slots).u64(f.expiryHeight))

/**
 * Row 25 (errata E-51, pass 14; E-71 (1)): the account owner's consent to a Reserve funding of its existing account, by its full or
 * safe key: `H("hops/v1/sig/fund-consent", P ‖ u8(kind) ‖ str(account) ‖ u64(funding_nonce) ‖ u8(key) ‖ str(denom) ‖ u128(amount) ‖
 * u64(expiry) ‖ u32(n) ‖ b32(nf_i)*)`, `kind` 1 for a `fund`, 2 for a `slow_request` (a consent signed for one cannot be attached to the
 * other); `expiry` the message's own; the nullifiers the action spends, in message order (E-71 (1): a consent cannot move to another note).
 */
export const CONSENT_KIND_FUND = 1
export const CONSENT_KIND_SLOW = 2
export type ConsentKind = typeof CONSENT_KIND_FUND | typeof CONSENT_KIND_SLOW
export const fundConsentDigest = (deployment: Deployment, f: {
  kind: ConsentKind; account: string; fundingNonce: number | bigint; key: KeyKind; denom: string; amount: bigint | string; expiryHeight: number
  nullifiers: readonly Uint8Array[]
}): Uint8Array => {
  const ce = withPrefix(deployment).u8(f.kind).str(f.account).u64(f.fundingNonce).u8(f.key).str(f.denom).u128(BigInt(f.amount)).u64(f.expiryHeight)
    .u32(f.nullifiers.length)
  for (const nf of f.nullifiers) ce.b32(nf)
  return H('hops/v1/sig/fund-consent', ce)
}

/** Row 10. */
export const agentReturnDigest = (deployment: Deployment, f: {
  account: string; delegationId: number; delegationNonce: number | bigint; accountNonce: number | bigint; slots: readonly SlotReturnFields[]; expiryHeight: number
}): Uint8Array =>
  H('hops/v1/sig/agent-return', encodeSlots(withPrefix(deployment).str(f.account).u32(f.delegationId).u64(f.delegationNonce).u64(f.accountNonce),
    f.slots).u64(f.expiryHeight))

/** Row 11. */
export const standingOrderDigest = (deployment: Deployment, f: {
  account: string; nonce: number | bigint; key: KeyKind; orderId: number; minAmounts: readonly FeeCoin[]; maxReturns: number
  orderExpiryHeight: number; expiryHeight: number
}): Uint8Array =>
  H('hops/v1/sig/standing-order', encodeCoinsUnchecked(withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key).u32(f.orderId), f.minAmounts)
    .u32(f.maxReturns).u64(f.orderExpiryHeight).u64(f.expiryHeight))

/** Row 12. */
export const standingOrderRevokeDigest = (deployment: Deployment, f: { account: string; nonce: number | bigint; key: KeyKind; orderId: number; expiryHeight: number }): Uint8Array =>
  H('hops/v1/sig/standing-order-revoke', withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key).u32(f.orderId).u64(f.expiryHeight))

/** Row 13 (full key only). */
export const refreshSlotsDigest = (deployment: Deployment, f: { account: string; nonce: number | bigint; slotRoot: Uint8Array; slotCount: number; expiryHeight: number }): Uint8Array =>
  H('hops/v1/sig/refresh-slots', withPrefix(deployment).str(f.account).u64(f.nonce).b32(f.slotRoot).u32(f.slotCount).u64(f.expiryHeight))

/** Row 14: `opsBytes` is `u32(n) ‖ op*` (policyOps below). */
export const policyDigest = (deployment: Deployment, f: { account: string; nonce: number | bigint; key: KeyKind; opsBytes: Uint8Array; expiryHeight: number }): Uint8Array =>
  H('hops/v1/sig/policy', withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key).bytes(f.opsBytes).u64(f.expiryHeight))

/** Row 15. */
export const policyVetoDigest = (deployment: Deployment, f: { account: string; nonce: number | bigint; key: KeyKind; pendingId: number; expiryHeight: number }): Uint8Array =>
  H('hops/v1/sig/policy-veto', withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key).u32(f.pendingId).u64(f.expiryHeight))

/** Row 16. */
export const sweepRequestDigest = (deployment: Deployment, f: { account: string; nonce: number | bigint; key: KeyKind; expiryHeight: number }): Uint8Array =>
  H('hops/v1/sig/sweep-request', withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key).u64(f.expiryHeight))

export const DESTINATION_HOME = 1
export const DESTINATION_RESCUE = 2

/** Row 17. */
export const sweepHomeDigest = (deployment: Deployment, f: { account: string; nonce: number | bigint; key: KeyKind; to: 1 | 2; address: string; expiryHeight: number }): Uint8Array =>
  H('hops/v1/sig/sweep-home', withPrefix(deployment).str(f.account).u64(f.nonce).u8(f.key).u8(f.to).str(f.address).u64(f.expiryHeight))

/** Row 18. */
export const agentExecDigest = (deployment: Deployment, f: {
  account: string; delegationId: number; nonce: number | bigint; calls: Uint8Array; relayerFee?: FeeCoin; relayerFeeRecipient: string
  feePolicyVersion: number | bigint; protocolFeeBps: number; protocolFees: readonly FeeCoin[]; expiryHeight: number
}): Uint8Array =>
  H('hops/v1/sig/agent-exec', relayerFeeFields(withPrefix(deployment).str(f.account).u32(f.delegationId).u64(f.nonce).bytes(f.calls),
    f.relayerFee, f.relayerFeeRecipient, f.feePolicyVersion, f.protocolFeeBps, f.protocolFees).u64(f.expiryHeight))

/** Row 19. */
export const agentRevokeDigest = (deployment: Deployment, f: { account: string; delegationId: number; nonce: number | bigint; expiryHeight: number }): Uint8Array =>
  H('hops/v1/sig/agent-revoke', withPrefix(deployment).str(f.account).u32(f.delegationId).u64(f.nonce).u64(f.expiryHeight))

export const VETO_CANCEL = 1
export const VETO_HOME = 2

/**
 * Row 20 (errata E-25, freeze 3 v2.3): the veto key `V` over the SLOW request it vetoes, `request` being that request's
 * `pi_digest` (the `slow` query's `request.pi_digest`), so a published cancel cannot cancel the owner's next request of the
 * same note; `home` is "" for Cancel. The earlier digest (`hops/v1/sig/veto`, without `request`) is no longer accepted.
 */
export const vetoDigest = (deployment: Deployment, nf: Uint8Array, request: Uint8Array, action: 1 | 2, home: string, expiryHeight: number): Uint8Array =>
  H('hops/v1/sig/veto-request', withPrefix(deployment).b32(nf).b32(request).u8(action).str(home).u64(expiryHeight))

/** Row 21: guardian actions 1 Alarm, 2 PauseDeposits, 3 Incident, 4 EndPause, 5 EndIncident. */
export const guardianDigest = (deployment: Deployment, action: number, blocks: number | bigint, guardianNonce: number | bigint, expiryHeight: number): Uint8Array =>
  H('hops/v1/sig/guardian', withPrefix(deployment).u8(action).u64(blocks).u64(guardianNonce).u64(expiryHeight))

/** Row 22: the timelock's co-signatures bind the live chain id and the timelock, not a deployment. */
export const govCosignDigest = (chainId: string, timelock: string, kind: number, nonceOrId: number | bigint, payloadDigest: Uint8Array, expiryHeight: number): Uint8Array =>
  H('hops/v1/sig/gov-cosign', new CE().str(chainId).str(timelock).u8(kind).u64(nonceOrId).b32(payloadDigest).u64(expiryHeight))

/** Row 23 (off chain). */
export const releaseManifestDigest = (f: { version: string; manifestSha256: Uint8Array; loaderSha256: Uint8Array; vaultSha256: Uint8Array; ipfsCid: string }): Uint8Array =>
  H('hops/v1/sig/release-manifest', new CE().str(f.version).b32(f.manifestSha256).b32(f.loaderSha256).b32(f.vaultSha256).str(f.ipfsCid))

/** Row 24 (off chain, checked by nodes): an Ozone snapshot. */
export const ozoneSnapshotDigest = (source: string, snapshotHeight: number, listDigest: Uint8Array): Uint8Array =>
  H('hops/v1/sig/ozone-snapshot', new CE().str(source).u64(snapshotHeight).b32(listDigest))

// --------------------------------------------------------------------------------------------- policies (§6.6.6)

export type Bucket = { denom: string; capacity: bigint | string; refill_per_block: bigint | string }
export type WasmAllow = { contract: string; variants: string[]; max_funds: Array<{ denom: string; amount: string }>; class: 'send' | 'trade' }
/** `ThorAllow`: CE 0 deny, 1 a swap to the account itself (D16), 2 (errata E-99, release C) every THORChain action whose value ends at the account. */
export type ThorAllow = 'deny' | 'swap_to_self' | 'to_self'
const THOR_ALLOW_CODES: Readonly<Record<ThorAllow, number>> = { deny: 0, swap_to_self: 1, to_self: 2 }
export const thorAllowCode = (value: ThorAllow): number => {
  const code = THOR_ALLOW_CODES[value]
  if (code === undefined) throw new Error('Unknown ThorAllow')
  return code
}
export type Policy = {
  send: Bucket[]
  trade: Bucket[]
  allow: { bank: string[]; wasm: WasmAllow[]; thor: ThorAllow }
  max_relayer_fee: { denom: string; amount: string } | null
}

const encodeBucket = (ce: CE, bucket: Bucket): CE => ce.str(bucket.denom).u128(bucket.capacity).u128(bucket.refill_per_block)
const encodeWasmAllow = (ce: CE, entry: WasmAllow): CE => {
  ce.str(entry.contract).u32(entry.variants.length)
  for (const variant of entry.variants) ce.str(variant)
  encodeCoinsUnchecked(ce, entry.max_funds)
  return ce.u8(entry.class === 'send' ? 1 : 2)
}

/** CE of a `Policy`: send, trade, bank, wasm, thor, max fee. */
export const encodePolicy = (ce: CE, policy: Policy): CE => {
  for (const buckets of [policy.send, policy.trade]) {
    ce.u32(buckets.length)
    for (const bucket of buckets) encodeBucket(ce, bucket)
  }
  ce.u32(policy.allow.bank.length)
  for (const address of policy.allow.bank) ce.str(address)
  ce.u32(policy.allow.wasm.length)
  for (const entry of policy.allow.wasm) encodeWasmAllow(ce, entry)
  ce.u8(thorAllowCode(policy.allow.thor))
  if (policy.max_relayer_fee) ce.u8(1).str(policy.max_relayer_fee.denom).u128(policy.max_relayer_fee.amount)
  else ce.u8(0)
  return ce
}

export const policyDigestOf = (policy: Policy): Uint8Array => H('hops/v1/policy', encodePolicy(new CE(), policy))

/** `PolicyOp` (§6.6.6) in its JSON form (WP-C's draft: `PolicyTarget::{Owner {}, Delegation { id }}`, `AllowEntry`). */
export type PolicyTarget = { owner: Record<string, never> } | { delegation: { id: number } }
export type PolicyEntry = { bank: { address: string } } | { wasm: WasmAllow } | { thor: { thor: ThorAllow } }
export type PolicyOp =
  | { enable_owner_policy: { policy: Policy } }
  | { disable_owner_policy: Record<string, never> }
  | { set_bucket: { target: PolicyTarget; class: 'send' | 'trade'; bucket: Bucket } }
  | { remove_bucket: { target: PolicyTarget; class: 'send' | 'trade'; denom: string } }
  | { add_allow: { target: PolicyTarget; entry: PolicyEntry } }
  | { remove_allow: { target: PolicyTarget; entry: PolicyEntry } }
  | { set_max_relayer_fee: { target: PolicyTarget; fee: { denom: string; amount: string } | null } }
  | { add_delegation: { agent_vk: Uint8Array; policy: Policy; expiry_height: number; can_return: boolean } }
  | { set_delegation_expiry: { delegation_id: number; expiry_height: number } }
  | { set_can_return: { delegation_id: number; can_return: boolean } }
  | { revoke_delegation: { delegation_id: number } }
  | { freeze_agents: Record<string, never> }
  | { set_loosen_delay: { blocks: number } }
  | { set_bunker_opt_out: { opt_out: boolean } }
  /** Errata E-86 (release C, D-18): the re-key; `full_vk` in its JSON form, 64 lower-case hex characters. */
  | { set_full_key: { full_vk: string } }

const encodeTarget = (ce: CE, target: PolicyTarget): CE => ('owner' in target ? ce.u8(0) : ce.u8(1).u32(target.delegation.id))
const classByte = (value: 'send' | 'trade') => value === 'send' ? 1 : 2
const encodeEntry = (ce: CE, entry: PolicyEntry): CE => {
  if ('bank' in entry) return ce.u8(1).str(entry.bank.address)
  if ('wasm' in entry) return encodeWasmAllow(ce.u8(2), entry.wasm)
  return ce.u8(3).u8(thorAllowCode(entry.thor.thor))
}

/** `u32(n) ‖ op*` with each op `u8(tag) ‖ fields` (tags 1-14 of §6.6.6, 15 errata E-86's `set_full_key`, release C). */
export const policyOps = (ops: readonly PolicyOp[]): Uint8Array => {
  const ce = new CE().u32(ops.length)
  for (const op of ops) {
    if ('enable_owner_policy' in op) encodePolicy(ce.u8(1), op.enable_owner_policy.policy)
    else if ('disable_owner_policy' in op) ce.u8(2)
    else if ('set_bucket' in op) encodeBucket(encodeTarget(ce.u8(3), op.set_bucket.target).u8(classByte(op.set_bucket.class)), op.set_bucket.bucket)
    else if ('remove_bucket' in op) encodeTarget(ce.u8(4), op.remove_bucket.target).u8(classByte(op.remove_bucket.class)).str(op.remove_bucket.denom)
    else if ('add_allow' in op) encodeEntry(encodeTarget(ce.u8(5), op.add_allow.target), op.add_allow.entry)
    else if ('remove_allow' in op) encodeEntry(encodeTarget(ce.u8(6), op.remove_allow.target), op.remove_allow.entry)
    else if ('set_max_relayer_fee' in op) {
      encodeTarget(ce.u8(7), op.set_max_relayer_fee.target)
      const fee = op.set_max_relayer_fee.fee
      if (fee) ce.u8(1).str(fee.denom).u128(fee.amount)
      else ce.u8(0)
    } else if ('add_delegation' in op) {
      encodePolicy(ce.u8(8).b32(op.add_delegation.agent_vk), op.add_delegation.policy).u64(op.add_delegation.expiry_height).u8(op.add_delegation.can_return ? 1 : 0)
    } else if ('set_delegation_expiry' in op) ce.u8(9).u32(op.set_delegation_expiry.delegation_id).u64(op.set_delegation_expiry.expiry_height)
    else if ('set_can_return' in op) ce.u8(10).u32(op.set_can_return.delegation_id).u8(op.set_can_return.can_return ? 1 : 0)
    else if ('revoke_delegation' in op) ce.u8(11).u32(op.revoke_delegation.delegation_id)
    else if ('freeze_agents' in op) ce.u8(12)
    else if ('set_loosen_delay' in op) ce.u8(13).u64(op.set_loosen_delay.blocks)
    else if ('set_bunker_opt_out' in op) ce.u8(14).u8(op.set_bunker_opt_out.opt_out ? 1 : 0)
    // hops-proxy policy.rs `push_op`, vault-core policy.rs `PolicyOp::ce`: `u8(15) ‖ b32(full_vk)`; a key that is no Hex32 has no encoding.
    else if ('set_full_key' in op) ce.u8(15).b32(fromHex32(op.set_full_key.full_vk))
    else throw new Error('Unknown policy operation')
  }
  return ce.finish()
}

// ---------------------------------------------------------------------------------------------------------- row 26

/**
 * Row 26 (errata E-75, finding 01 of Rujira's review; freeze 3 v2.10): the safe key's proof of possession at account creation,
 * `H("hops/v1/sig/account-create", P ‖ str(account) ‖ b32(salt))`, signed by `safe_vk`. `account` is the address the creation
 * parameters derive (`Instantiate2` of the account code under the proxy with `salt`), `salt` their §3.10 salt, which binds
 * `deployment_id`, both keys, the slot root and count, `dest_commit`, the policy and `loosen_delay`. Carried as
 * `CreateAccountParams.pop_safe` in `create_account.params`, and since errata E-77 (2) in that message only (a `fund.create` carries row 26f
 * below); the proxy refuses a creation whose `pop_safe` does not verify (`InvalidSignature`), so nobody can register another's safe key
 * under their own full key and destination.
 */
export const accountCreateDigest = (deployment: Deployment, account: string, salt: Uint8Array): Uint8Array =>
  H('hops/v1/sig/account-create', withPrefix(deployment).str(account).b32(salt))

/**
 * Row 26f (errata E-77 (2)): the proof of possession in a `fund` with `create`,
 * `H("hops/v1/sig/account-create-fund", P ‖ str(account) ‖ b32(salt) ‖ u32(n) ‖ b32(nf_i)*)`, the fund's nullifiers in message order as in row 25.
 * It names the notes that pay, so a copy of it funds nothing else (row 26 signed only the account and the salt, and a stranger's fund could land
 * with `consent = create`). The tags differ: a proof of row 26 is never one of row 26f, nor the other way round (`InvalidSignature`).
 */
export const accountCreateFundDigest = (deployment: Deployment, account: string, salt: Uint8Array, nullifiers: readonly Uint8Array[]): Uint8Array => {
  const ce = withPrefix(deployment).str(account).b32(salt).u32(nullifiers.length)
  for (const nf of nullifiers) ce.b32(nf)
  return H('hops/v1/sig/account-create-fund', ce)
}
