import { instantiate2Address } from '@cosmjs/cosmwasm-stargate'

import { concatBytes, toBase64, toHex } from '../primitives/bytes'
import { C, denom32, kdf, sha256 } from '../primitives/hash'
import { SLH_DSA_SHA2_128S, slhKeygenFromSeeds, SlhKeyPair, slhSignWithRandomness } from '../primitives/slhdsa'
import { Deployment } from '../protocol/deployment'
import { ChainContext, buildEnvelope, PROFILE_P128J3, secondProofVkId, vkId } from '../protocol/proofs'
import { accountSaltOf, parseExecuteMsg, relayFormOf, verifyMessage, zkStatementOf } from '../protocol/messages'
import { toContract, TxMessage } from '../node/submitter'
import {
  changeKeyOf, commitmentOf, homeClaim, homeDigest, innerOf, nullifierKeyOf, nullifierOf, ownerPk, rescueDigest, rhoChange, rhoDeposit, rhoSlot, rulesWord,
  valueField, ZERO32,
} from '../protocol/notes'
import { fullTreeLevels, pathFromLevels, SLOT_DEPTH } from '../protocol/trees'
import {
  accountCallDigest, accountCreateDigest, accountCreateFundDigest, accountReturnDigest, canonicalCalls, CallJson, KEY_FULL, KEY_SAFE, PolicyOp, policyDigest, policyOps,
  standingOrderDigest, VETO_CANCEL, vetoDigest,
} from '../protocol/signed'
import { MockProxy } from './mockProxy'

/**
 * A test owner and its notes for the mock deployment (the vault's derivations, spec §3, §4), and messages with mock
 * proofs (WP-C's rule: the envelope's proof bytes are the SHA-256 of the public inputs). Test only.
 */
export const createTestOwner = (deployment: Deployment, secrets: { S: Uint8Array; d: Uint8Array; home: string; rescue?: string; slowClass?: number }) => {
  const dep = deployment.deploymentId
  const sk = kdf(secrets.S, 'hops/v1/kdf/spend', 32, dep)
  const rk = kdf(secrets.S, 'hops/v1/kdf/rho', 32, dep)
  const hsalt = kdf(secrets.S, 'hops/v1/kdf/dest-salt', 32, dep)
  const a = C('a', sk, ZERO32)
  const nk = nullifierKeyOf(a)
  const ck = changeKeyOf(sk)
  const lsalt = C('ls', sk, ZERO32)
  const g = C('g', secrets.d, ZERO32)
  const veto = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, kdf(secrets.d, 'hops/v1/kdf/veto', 48, dep))
  const rules = rulesWord(secrets.slowClass ?? 1)
  const hd = homeDigest(secrets.home, hsalt)
  const rd = rescueDigest(secrets.rescue, hsalt)
  const pk = ownerPk({ a, g, v: veto.publicKey, rules, hd, rd })
  const note = (rho: Uint8Array, denom: string, amount: bigint) => {
    const inner = innerOf(pk, rho)
    const cm = commitmentOf(inner, valueField(denom32(denom), amount))
    return { rho, inner, cm, nf: nullifierOf(nk, rho, cm), denom, amount }
  }
  return {
    ...secrets, sk, rk, hsalt, a, nk, ck, lsalt, g, veto, rules, hd, rd, pk, note,
    deposit: (counter: number, denom: string, amount: bigint) => note(rhoDeposit(rk, 0, 0, counter), denom, amount),
    /** A change note (errata E-23: its `rho` from the change key and the spent nullifiers). */
    change: (nfA: Uint8Array, nfB: Uint8Array | undefined, denom: string, amount: bigint) => note(rhoChange(ck, nfA, nfB), denom, amount),
    hc: (nf: Uint8Array) => homeClaim(secrets.home, lsalt, nf),
    opening: () => ({ a: toHex(a), g: toHex(g), v: toHex(veto.publicKey), rules: toHex(rules), hd: toHex(hd), rd: toHex(rd), nk: toHex(nk), hsalt: toHex(hsalt) }),
  }
}
export type TestOwner = ReturnType<typeof createTestOwner>

/** A deterministic signature with test randomness (fast enough and reproducible in tests). */
export const testSign = (keys: SlhKeyPair, digest: Uint8Array): Uint8Array => slhSignWithRandomness(SLH_DSA_SHA2_128S, digest, keys.secretKey, keys.publicKey.subarray(0, 16))

/**
 * A ZK message with a valid mock proof (L1) for the chain context, and the matching second proof (the proxy's second key).
 * Errata E-20a: `message` is the relay request's form (the proxy's message with its `proof`, what a client posts to
 * `/relay`), `onChain` the proxy's message without it, and `tx(proxy)` the two messages a sender submits itself: the
 * verifier's `verify` (consumer: the proxy) and then the proxy's message.
 */
export const withMockProof = (message: Record<string, Record<string, unknown>>, context: ChainContext) => {
  const [variant] = Object.keys(message)
  const onChain = { [variant]: { ...message[variant] } }
  const statement = zkStatementOf(parseExecuteMsg(onChain), context)!
  const vk = vkId(statement.stmtId, PROFILE_P128J3)
  const proof = buildEnvelope(vk, sha256(statement.publicInputs))
  const second = buildEnvelope(secondProofVkId(statement.stmtId), sha256(statement.publicInputs))
  return {
    message: relayFormOf(onChain, proof) as Record<string, Record<string, unknown>>,
    onChain,
    proof,
    statement,
    tx: (proxy: { verifier: string; proxy: string }): TxMessage[] =>
      [toContract(proxy.verifier, verifyMessage(vk, statement.publicInputs, proof, proxy.proxy)), onChain],
    secondProof: { nullifier: toHex(statement.publicInputs.subarray(32, 64)), stmt_id: statement.stmtId, public_inputs: toBase64(statement.publicInputs), proof: toBase64(second) },
  }
}

/** A FAST1 withdrawal of `amount` from `input` (a note in the mock's tree), change under the same key. */
export const withdrawMessage = (owner: TestOwner, proxy: MockProxy, input: ReturnType<TestOwner['note']>, params: {
  recipient: string; amount: bigint; relayer: string | null; expiry: number; homeOnly?: boolean
}) => {
  const change = owner.change(input.nf, undefined, input.denom, input.amount - params.amount)
  return {
    change,
    message: { withdraw: {
      nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
      recipient: params.recipient, denom: input.denom, amount: params.amount.toString(), home_only: params.homeOnly ?? false, relayer: params.relayer,
      fee_authorization: null, expiry_height: params.expiry,
    } },
  }
}

export const mergeMessage = (owner: TestOwner, proxy: MockProxy, a: ReturnType<TestOwner['note']>, b: ReturnType<TestOwner['note']>, relayer: string, expiry: number) => {
  const merged = owner.change(a.nf, b.nf, a.denom, a.amount + b.amount)
  return {
    merged,
    message: { merge: { nullifiers: [toHex(a.nf), toHex(b.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(merged.cm), hc: toHex(owner.hc(a.nf)), relayer, expiry_height: expiry } },
  }
}

/** A Spending account of `owner` (index `n`): keys, slots under the owner's `pk`, creation parameters and its address. */
export const createTestAccount = (deployment: Deployment, owner: TestOwner, n: number, accountCodeChecksum: string) => {
  const dep = deployment.deploymentId
  const full = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, kdf(concatBytes(owner.S, owner.d), 'hops/v1/kdf/account-full', 48, dep, n))
  const safe = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, kdf(owner.S, 'hops/v1/kdf/account-safe', 48, dep, n))
  const destSalt = kdf(owner.S, 'hops/v1/kdf/account-dest-salt', 32, dep, n)
  const dst = C('dst', owner.hd, owner.rd)
  const inners = Array.from({ length: 1 << SLOT_DEPTH }, (_value, k) => innerOf(owner.pk, rhoSlot(owner.rk, n, 0, k)))
  const levels = fullTreeLevels('sn', inners, SLOT_DEPTH)
  const unsigned = {
    full_vk: toHex(full.publicKey), safe_vk: toHex(safe.publicKey), slot_root: toHex(levels[SLOT_DEPTH][0]), slot_count: 1024,
    dest_commit: toHex(C('ad', dst, destSalt)), policy: null, loosen_delay: 14_400,
  }
  const salt = accountSaltOf(dep, unsigned)
  const address = instantiate2Address(Buffer.from(accountCodeChecksum, 'hex'), deployment.proxy, salt, 'thor')
  // Errata E-75 (finding 01, row 26): the safe key's proof of possession over the address and the salt (not part of either).
  const params = { ...unsigned, pop_safe: toBase64(testSign(safe, accountCreateDigest(deployment, address, salt))) }
  return {
    full, safe, params, address,
    /** Errata E-77 (2), row 26f: the creation parameters of a `fund` with `create`, whose proof names the fund's nullifiers. */
    fundParams: (nullifiers: readonly Uint8Array[]) => ({ ...unsigned, pop_safe: toBase64(testSign(safe, accountCreateFundDigest(deployment, address, salt, nullifiers))) }),
    slot: (k: number) => ({ k, inner: toHex(inners[k]), path: pathFromLevels(levels, k).map(toHex) }),
    slotNote: (k: number, denom: string, amount: bigint) => owner.note(rhoSlot(owner.rk, n, 0, k), denom, amount),
    /** A signed `return` of `slots` (each `{ k, denom, amount }`) at `nonce`, with the safe key. */
    returnMessage(nonce: number, slots: Array<{ k: number; denom: string; amount: bigint }>, expiry: number, attestation: unknown = null) {
      const fields = slots.map(slot => ({ k: slot.k, inner: inners[slot.k], denom: slot.denom, amount: slot.amount }))
      const digest = accountReturnDigest(deployment, { account: address, nonce, key: 2, slots: fields, expiryHeight: expiry })
      return { return: {
        account: address, nonce, slots: slots.map(slot => ({ ...this.slot(slot.k), coin: { denom: slot.denom, amount: slot.amount.toString() } })),
        attestation, auth: { signed: { key: 'safe', signature: toBase64(testSign(safe, digest)) } }, expiry_height: expiry,
      } }
    },
    /** The owner's `set_standing_order` at `nonce` with the full key (§6.6.6): `minAmounts` per denomination, `maxReturns` uses. */
    standingOrderMessage(nonce: number, order: { orderId: number; minAmounts: Array<{ denom: string; amount: bigint }>; maxReturns: number; orderExpiry: number }, expiry: number) {
      const minAmounts = order.minAmounts.map(coin => ({ denom: coin.denom, amount: coin.amount.toString() }))
      const digest = standingOrderDigest(deployment, { account: address, nonce, key: KEY_FULL, orderId: order.orderId, minAmounts, maxReturns: order.maxReturns,
        orderExpiryHeight: order.orderExpiry, expiryHeight: expiry })
      return { set_standing_order: { account: address, nonce, key: 'full', order_id: order.orderId, min_amounts: minAmounts, max_returns: order.maxReturns,
        order_expiry_height: order.orderExpiry, expiry_height: expiry, signature: toBase64(testSign(full, digest)) } }
    },
    /** A `return` of `slots` by the standing order `orderId` (no signature; errata E-67: it names the account's current nonce and leaves it). */
    orderReturnMessage(nonce: number, orderId: number, slots: Array<{ k: number; denom: string; amount: bigint }>, expiry: number, attestation: unknown = null) {
      return { return: {
        account: address, nonce, slots: slots.map(slot => ({ ...this.slot(slot.k), coin: { denom: slot.denom, amount: slot.amount.toString() } })),
        attestation, auth: { standing_order: { order_id: orderId } }, expiry_height: expiry,
      } }
    },
    /** A signed `account_call` (a bank send) at `nonce` with the full key, no relayer fee, no protocol fees. */
    callMessage(nonce: number, calls: CallJson[], expiry: number) {
      const digest = accountCallDigest(deployment, { account: address, nonce, key: KEY_FULL, calls: canonicalCalls(calls), relayerFeeRecipient: '',
        feePolicyVersion: 0, protocolFeeBps: 15, protocolFees: [], expiryHeight: expiry })
      return { account_call: { account: address, nonce, key: 'full', calls, relayer_fee: null, fee_authorization: null, expiry_height: expiry, signature: toBase64(testSign(full, digest)) } }
    },
    /** Errata E-86 (release C, D-18): the re-key `policy_update { ops: [{ set_full_key }] }` at `nonce`, by the full key or the safe key. */
    rekeyMessage(nonce: number, fullVk: string, key: 'full' | 'safe', expiry: number) {
      const ops: PolicyOp[] = [{ set_full_key: { full_vk: fullVk } }]
      const digest = policyDigest(deployment, { account: address, nonce, key: key === 'full' ? KEY_FULL : KEY_SAFE, opsBytes: policyOps(ops), expiryHeight: expiry })
      return { policy_update: { account: address, nonce, key, ops, expiry_height: expiry, signature: toBase64(testSign(key === 'full' ? full : safe, digest)) } }
    },
  }
}

/** A veto `cancel` of the pending request `request` (its `pi_digest`, errata E-25) signed by the owner's veto key. */
export const vetoCancel = (deployment: Deployment, owner: TestOwner, nf: Uint8Array, request: Uint8Array, expiry: number) =>
  ({ veto: { nullifier: toHex(nf), action: { cancel: {} }, expiry_height: expiry,
    signature: toBase64(testSign(owner.veto, vetoDigest(deployment, nf, request, VETO_CANCEL, '', expiry))) } })
