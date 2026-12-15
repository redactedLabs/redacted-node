import { isFieldRefusal, isUnknownVariantNamed } from '../../v2/node/contract'
import { isRecord, toHex } from '../primitives/bytes'
import { deploymentId } from '../primitives/hash'
import { depositLeaf, OWN_LEAF_SAMPLE_SLOTS_USED, ownLeafSample, ownLeafSampleQuery } from '../protocol/attestation'
import { Deployment } from '../protocol/deployment'
import { HopsChain, OwnLeafForm } from './chain'

/**
 * Checks before the node serves anything (main.ts), each against the deployed proxy:
 *
 * 1. The deployment: the proxy's `deployment_id` must be `H(chain id at instantiation, proxy)` (§2.6), so every digest the node
 *    signs is bound to this proxy on this chain.
 * 2. The attestation leaves (§7.3): the node's own encodings of a deposit leaf and an own-funds-return leaf must equal the
 *    contract's (`deposit_leaf_digest`, `own_funds_leaf_digest`, freeze 3), or the node would sign attestations the contract
 *    never accepts. Errata E-108: the own-funds leaf is asked with `slots_used` first (release C); a proxy that refuses that form's
 *    fields (release B: `slots_used` an unknown field) is asked release B's form, and its digest of that must be this node's. A proxy
 *    without a leaf digest query (the query's own variant unknown) is reported, not refused (they are a check, not a dependency). Any
 *    other refusal of the node's fields (a missing field, another unknown one, a type, in every form asked) is an encoding that
 *    differs: the node refuses to start.
 */
export class SelfCheckError extends Error {
  constructor(message: string) {
    super(`HOPS node: ${message}`)
    this.name = 'SelfCheckError'
  }
}

export const checkDeployment = async (chain: Pick<HopsChain, 'config' | 'height' | 'queryAt'>, chainId: string, proxy: string): Promise<Deployment> => {
  const config = await chain.config()
  const answer = await chain.queryAt({ config: {} }, await chain.height())
  const atInstantiation = isRecord(answer) && typeof answer.chain_id_at_instantiation === 'string' ? answer.chain_id_at_instantiation : chainId
  const expected = deploymentId(atInstantiation, proxy)
  if (toHex(config.deploymentId) !== toHex(expected)) throw new SelfCheckError('the proxy\'s deployment_id is not this chain\'s and proxy\'s; refusing to start')
  return { deploymentId: expected, chainId, proxy }
}

/** A fixed sample of the deposit leaf (the degraded flag set, an amount above 2^64); the own-funds sample is `ownLeafSampleQuery`'s. */
const SAMPLE_INNER = '5a'.repeat(32)
const SAMPLE_AMOUNT = '18446744073709551621'

/**
 * What the start-up check found: `ok` when both leaves were compared, `unsupported` when the proxy has a query of the two not at all;
 * `ownLeaf` is the own-funds leaf the proxy checks (E-108's with `slots_used`, or release B's), undefined when it has no such query.
 */
export type LeafEncodings = { status: 'ok' | 'unsupported'; ownLeaf?: OwnLeafForm }

export const checkLeafEncodings = async (chain: Pick<HopsChain, 'height' | 'queryAt'>, deployment: Deployment, node: string): Promise<LeafEncodings> => {
  const height = await chain.height()
  const expiry = height + 100
  const deposit = { node, depositor: node, denom: 'rune', amount: SAMPLE_AMOUNT, inner: SAMPLE_INNER, expiry_height: expiry, degraded: true }
  const differs = (leaf: string, query: string, error: unknown) => new SelfCheckError(`this node's ${leaf} leaf encoding differs from the proxy's (${query} refuses this node's fields: ${error instanceof Error ? error.message : String(error)}); refusing to start`)
  /** A digest, or undefined when the proxy has no such query at all (its variant unknown); every other refusal throws. */
  const ask = async (message: Record<string, unknown>): Promise<string> => {
    const answer = await chain.queryAt(message, height)
    if (!isRecord(answer) || typeof answer.digest !== 'string') throw new SelfCheckError('the proxy answered a leaf digest query without a digest')
    return answer.digest
  }

  let depositDigest: string | undefined
  try {
    depositDigest = await ask({ deposit_leaf_digest: deposit })
  } catch (error) {
    if (isUnknownVariantNamed(error, 'deposit_leaf_digest')) depositDigest = undefined
    else if (isFieldRefusal(error)) throw differs('deposit', 'deposit_leaf_digest', error)
    else throw error
  }
  let ownLeaf: OwnLeafForm | undefined
  let ownDigest: string | undefined
  try {
    ownDigest = await ask(ownLeafSampleQuery(node, expiry, OWN_LEAF_SAMPLE_SLOTS_USED))
    ownLeaf = 'slots_used'
  } catch (error) {
    if (isUnknownVariantNamed(error, 'own_funds_leaf_digest')) ownDigest = undefined
    else if (isFieldRefusal(error)) {
      // Release B: its form, whose digest must then be this node's (compared below).
      try {
        ownDigest = await ask(ownLeafSampleQuery(node, expiry, null))
        ownLeaf = 'nonce'
      } catch (again) {
        if (isFieldRefusal(again)) throw differs('own-funds', 'own_funds_leaf_digest', again)
        throw again
      }
    } else throw error
  }
  if (depositDigest !== undefined) {
    const mine = toHex(depositLeaf(deployment, { node, depositor: node, denom: 'rune', amount: BigInt(SAMPLE_AMOUNT), inner: Buffer.from(SAMPLE_INNER, 'hex'), expiryHeight: expiry, degraded: true }))
    if (depositDigest !== mine) throw new SelfCheckError('this node\'s deposit leaf encoding differs from the proxy\'s (deposit_leaf_digest); refusing to start')
  }
  if (ownDigest !== undefined) {
    const mine = toHex(ownLeafSample(deployment, node, expiry, ownLeaf === 'slots_used' ? OWN_LEAF_SAMPLE_SLOTS_USED : null))
    if (ownDigest !== mine) throw new SelfCheckError('this node\'s own-funds leaf encoding differs from the proxy\'s (own_funds_leaf_digest); refusing to start')
  }
  return { status: depositDigest !== undefined && ownDigest !== undefined ? 'ok' : 'unsupported', ...(ownLeaf ? { ownLeaf } : {}) }
}
