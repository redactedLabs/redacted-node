import { HopsConfig, verifierFor } from './chainTypes'
import { SIMULATION_REFUSED, SubmissionFailedError, TxMessage } from './submitter'
import { ProofVerifier } from './verifiers'

/**
 * Errata E-134 (release C, the cut of cb8f5e1): `prove_second` consumes the receipt at the STARK verifier that checked the item's
 * first proof (the proxy's `WATCH_VERIFIERS`: `verifier_for` at the action's expiry, under the config of the action's block, handed on
 * from a SLOW request to the item its release queues), and at the verifier in force for an item with no record (every item of release B,
 * whose rule this is). No query names an item's verifier, and the action's expiry is inside its statement's `ctx` digest, so the node
 * cannot read it. It can be any verifier the config names: the one in force, the applied one, a scheduled switch's, and the one a
 * settled switch replaced (`previous_verifier`). Outside a switch these are one address and nothing changes.
 *
 * The verifier in force at `height` comes first: it is the one for every item queued since the switch's activation.
 */
export const secondProofVerifiers = (config: Pick<HopsConfig, 'verifier' | 'verifierSwitch' | 'previousVerifier'>, height: number): string[] =>
  [...new Set([verifierFor(config, height), config.verifier, config.verifierSwitch?.verifier, config.previousVerifier?.verifier]
    .filter((verifier): verifier is string => typeof verifier === 'string' && verifier !== ''))]

/**
 * The verifier a second proof's transaction goes to (E-134). With one candidate, or no dry run, the first: the verifier in force, as
 * before. With several, the transaction is dry-run at each in turn and goes to the first the chain takes; a dry run that cannot answer
 * (not a contract refusal) ends the search at the first candidate, and so does none passing: the chain's refusal of the send is the answer.
 */
export const pickSecondProofVerifier = async (candidates: string[], transaction: (verifier: string) => TxMessage[],
  simulate?: (messages: TxMessage[]) => Promise<void>): Promise<string | undefined> => {
  if (candidates.length <= 1 || !simulate) return candidates[0]
  for (const verifier of candidates) {
    try {
      await simulate(transaction(verifier))
      return verifier
    } catch (error) {
      if (!(error instanceof SubmissionFailedError && error.code === SIMULATION_REFUSED)) return candidates[0]
    }
  }
  return candidates[0]
}

/**
 * The contract's own check of a second proof the store is offered (E-134): the proof must verify at one of the verifiers the config names,
 * the verifier in force first, since the item it answers may have been checked at another one and a switch may change a second-proof key.
 * With one candidate (or no config read yet) it is the contract verifier as before.
 */
export const createSecondProofContractVerifier = (verifyAt: (verifier: string | undefined, vkId: number, publicInputs: Uint8Array, proof: Uint8Array) => Promise<boolean>,
  candidates: () => Promise<string[]>): ProofVerifier => ({
  kind: 'contract',
  verify: async (vkId, publicInputs, proof) => {
    const verifiers = await candidates()
    if (verifiers.length <= 1) return verifyAt(verifiers[0], vkId, publicInputs, proof)
    for (const verifier of verifiers) if (await verifyAt(verifier, vkId, publicInputs, proof)) return true
    return false
  },
})
