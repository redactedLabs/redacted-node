import { signHedged, SlhKeyPair } from '../primitives/slhdsa'
import { Deployment } from '../protocol/deployment'
import { createSignPolicy, digestOf, NodeSigner, parseSignRequest, SignRefusedError, SignRequest, SignResult, signResult } from './requests'

/**
 * The signing core shared by the signer process and the in-process signer: parse, apply the policy, build the digest,
 * sign hedged and verify before release (spec §2.6, §8.1). Requests are signed one at a time, in order.
 */
export const createSigningCore = (params: { keypair: SlhKeyPair; deployment: Deployment; node: string; random?: (size: number) => Uint8Array }) => {
  const policy = createSignPolicy()
  return {
    publicKey: params.keypair.publicKey,
    sign(raw: unknown): SignResult {
      const request = parseSignRequest(raw)
      policy.admit(request)
      const digest = digestOf(params.deployment, params.node, request)
      try {
        return signResult(digest, signHedged(params.keypair, digest, params.random))
      } catch (_error) {
        policy.release(request)
        throw new SignRefusedError('signature_fault')
      }
    },
  }
}

/**
 * An in-process signer (tests, and tooling that runs on an offline host). A running node uses the separate signer
 * process instead (signerClient.ts), so that the API process never holds the secret.
 */
export const createLocalSigner = (params: { keypair: SlhKeyPair; deployment: Deployment; node: string }): NodeSigner => {
  const core = createSigningCore(params)
  let tail: Promise<unknown> = Promise.resolve()
  return {
    publicKey: core.publicKey,
    sign(request: SignRequest) {
      const result = tail.then(() => core.sign(request))
      tail = result.catch(() => undefined)
      return result
    },
    async close() { /* nothing to release */ },
  }
}
