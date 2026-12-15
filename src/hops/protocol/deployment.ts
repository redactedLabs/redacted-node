import { CE } from '../primitives/ce'
import { deploymentId } from '../primitives/hash'

/**
 * The deployment every signed type and every `ctx` binds first (spec §7.1): `P = b32(deployment_id) ‖ str(chain_id) ‖
 * str(proxy)`. `deployment_id` is computed once at instantiation from the chain id of that time and the proxy's address
 * and never changes (§2.4); `chainId` is the live `env.block.chain_id`, so a fork with a new chain id cannot replay a
 * signature or a proof.
 */
export type Deployment = {
  /** 32 bytes, as the proxy's `config {}` returns it (checked against the local computation at start). */
  deploymentId: Uint8Array
  /** The live chain id. */
  chainId: string
  /** The proxy's canonical address. */
  proxy: string
}

/** A deployment whose id is computed from the chain id at instantiation (equal to the live one unless THORChain renamed it). */
export const deploymentOf = (chainId: string, proxy: string, chainIdAtInstantiation = chainId): Deployment => ({
  deploymentId: deploymentId(chainIdAtInstantiation, proxy), chainId, proxy,
})

/** A CE builder that already holds `P`. */
export const withPrefix = (deployment: Deployment): CE =>
  new CE().b32(deployment.deploymentId).str(deployment.chainId).str(deployment.proxy)
