import { toBase64 } from '../primitives/bytes'
import { verifyMessage } from '../protocol/messages'
import { parseEnvelope } from '../protocol/proofs'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { NodeSigner } from '../signer/requests'
import { HopsChain } from './chain'
import { SecondProof } from './secondProofs'
import { pickSecondProofVerifier } from './secondVerifier'
import { HALTED, HopsSubmitter, SIMULATION_REFUSED, Submission, SubmissionFailedError, SubmitOptions, toContract, TxMessage } from './submitter'

/**
 * The node's own messages (spec §6.6.8, §6.6.1, §11): each is signed by the hot key through the signer process (a typed
 * request, rows 4-7) at the current height and submitted at once through one of the node's linked accounts, so that it
 * lands inside the `NodeAuth` window (`now − 100 ≤ signed_height ≤ now`).
 */
export type NodeActions = {
  /** Signed at the height now and sent at once (KI-9: to every RPC named for heartbeats; nothing of the node's goes out before it after a halt). */
  heartbeat(): Promise<Submission>
  /**
   * KI-9: whether the chain takes contract calls again, from a dry run of an unsigned heartbeat (nothing is signed, sent or paid):
   * `halted` while THORNode refuses it as halted (HALTWASMGLOBAL, the proxy's or its code's halt mimir, THORChain's own halt), `open` once
   * the contract itself answers (it refuses the empty signature), `unknown` when the chain did not answer.
   */
  heartbeatOpen(): Promise<'open' | 'halted' | 'unknown'>
  alarmVote(on: boolean): Promise<Submission>
  rejectVote(pendingId: number, reason: string): Promise<Submission>
  /** A free node challenge of a watched item (§11): the signer allows five per 14,400 blocks. */
  challenge(itemId: number): Promise<Submission>
  /**
   * Answers a challenge with a valid second proof (anyone may; the node does it for the owner). E-20: the current verifier's
   * `verify` (consumer: the proxy) and then `prove_second { id, public_inputs }`, in one transaction.
   */
  proveSecond(itemId: number, proof: SecondProof): Promise<Submission>
  /** Registers an attestation root (§7.3; optional, a root is used inline otherwise). */
  attestRoot(root: { root: string; issueHeight: number; count: number; signature: string }): Promise<Submission>
  /** Ends a challenge left unanswered `DELTA_C` blocks: the item becomes audit-only (anyone may). */
  expireChallenge(itemId: number): Promise<Submission>
  /** The cranks (anyone may; the node does): the queue's release, the admission window, the churn. */
  queueRelease(denom: string, limit: number): Promise<Submission>
  admitDeposits(limit: number): Promise<Submission>
  churn(): Promise<Submission>
  /** Errata E-90 (release C): a pending return entry that was the account's own money, admitted at once with this node's leaf (anyone may). */
  admitOwnReturn(pendingId: number, attestation: unknown): Promise<Submission>
}

export const createNodeActions = (params: {
  signer: NodeSigner
  chain: Pick<HopsChain, 'height'>
  /** The node's linked account that sends these (the operator or a linked relayer account). */
  submitter: HopsSubmitter
  /** The proxy (the consumer of a second proof's receipt) and the verifier in force at a height (`verifier_for`). */
  proxy?: string
  verifierAt?: (height: number) => string | undefined
  /**
   * Errata E-134: the verifiers a second proof's item may have been checked at, the one in force first (secondVerifier.ts
   * `secondProofVerifiers`); absent, the verifier in force. With several the transaction is dry-run at each (`pickSecondProofVerifier`).
   */
  secondProofVerifiersAt?: (height: number) => string[]
  metrics?: V2RelayMetrics
}): NodeActions => {
  const metrics = params.metrics ?? noRelayMetrics
  const send = async (name: string, message: TxMessage | TxMessage[], options?: SubmitOptions): Promise<Submission> => {
    try {
      const result = await params.submitter.submit(Array.isArray(message) ? message : [message], options)
      metrics.count(`hops.node.${name}.sent`)
      return result
    } catch (error) {
      metrics.count(`hops.node.${name}.failed`)
      throw error
    }
  }
  const auth = async (request: (height: number) => Parameters<NodeSigner['sign']>[0]) => {
    const height = await params.chain.height()
    const signed = await params.signer.sign(request(height))
    return { signed_height: height, signature: signed.signature }
  }
  return {
    heartbeat: async () => send('heartbeat', { node: { heartbeat: { auth: await auth(height => ({ type: 'heartbeat', signedHeight: height })) } } }, { heartbeat: true }),
    heartbeatOpen: async () => {
      if (!params.submitter.simulate) return 'unknown'
      try {
        await params.submitter.simulate([{ node: { heartbeat: { auth: { signed_height: 0, signature: '' } } } }])
        return 'open'
      } catch (error) {
        if (error instanceof SubmissionFailedError && error.code === SIMULATION_REFUSED) return HALTED.test(error.log) ? 'halted' : 'open'
        return error instanceof Error && HALTED.test(error.message) ? 'halted' : 'unknown'
      }
    },
    alarmVote: async on => send('alarm_vote', { node: { alarm_vote: { on, auth: await auth(height => ({ type: 'alarm', on, signedHeight: height })) } } }),
    rejectVote: async (pendingId, reason) => send('reject_vote', {
      reject_pending_deposit: { id: pendingId, reason, auth: await auth(height => ({ type: 'reject', pendingId, reason, signedHeight: height })) },
    }),
    challenge: async itemId => send('challenge', {
      challenge: { id: itemId, node_auth: await auth(height => ({ type: 'challenge', itemId, signedHeight: height })) },
    }),
    proveSecond: async (itemId, proof) => {
      const height = await params.chain.height()
      const candidates = params.secondProofVerifiersAt?.(height) ?? [params.verifierAt?.(height)].filter((verifier): verifier is string => !!verifier)
      const envelope = parseEnvelope(proof.proof)
      if (!candidates.length || !params.proxy || !envelope) throw new Error('The verifier for a second proof is not known now')
      const transaction = (verifier: string): TxMessage[] => [
        toContract(verifier, verifyMessage(envelope.vkId, proof.publicInputs, proof.proof, params.proxy!)),
        { prove_second: { id: itemId, public_inputs: toBase64(proof.publicInputs) } },
      ]
      const simulate = params.submitter.simulate?.bind(params.submitter)
      const verifier = await pickSecondProofVerifier(candidates, transaction, simulate ? messages => simulate(messages) : undefined)
      return send('prove_second', transaction(verifier!))
    },
    attestRoot: root => send('attest_root', { node: { attest_root: { root: root.root, issue_height: root.issueHeight, count: root.count, signature: root.signature } } }),
    expireChallenge: itemId => send('expire_challenge', { expire_challenge: { id: itemId } }),
    queueRelease: (denom, limit) => send('queue_release', { queue_release: { denom, limit } }),
    admitDeposits: limit => send('admit_deposits', { admit_deposits: { limit } }),
    churn: () => send('churn', { node: { churn: {} } }),
    admitOwnReturn: (pendingId, attestation) => send('admit_own_return', { admit_own_return: { id: pendingId, attestation } }),
  }
}
