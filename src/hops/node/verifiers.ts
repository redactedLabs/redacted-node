import { spawn } from 'node:child_process'

import { equalBytes, isRecord, toBase64 } from '../primitives/bytes'
import { sha256 } from '../primitives/hash'
import { parseEnvelope } from '../protocol/proofs'
import { HopsChain } from './chain'

/**
 * The two verifiers of spec §8.5 (R11). The **independent** verifier is a second implementation written from §5 and its
 * annex, not from Plonky3 (WP-B's deliverable); the node uses it on every proof it relays, on every proof that lands on
 * chain and on every second proof. The **contract** verifier is the deployed `hops-stark-verifier`, asked through its
 * `Verify` query. Both must accept a second proof; a relayed proof needs the independent one before the node pays gas.
 *
 * The independent verifier is `command`: WP-B's release binary `hops-verify2` (hops `crates/hops-verifier-2`, errata E-44),
 * pinned by its SHA-256 in packaging/independent-verifier.json, or any executable that speaks the JSON line protocol below
 * (the local end-to-end harness's stand-in). `mock` (the rule of WP-C's mock verifier) is allowed only on a chain id with
 * `local` in it.
 */
export interface ProofVerifier {
  readonly kind: string
  /** Whether `proof` (a §5.8 envelope) is valid for `vkId` and `publicInputs` (4-byte big-endian words). */
  verify(vkId: number, publicInputs: Uint8Array, proof: Uint8Array): Promise<boolean>
}

export class VerifierUnavailableError extends Error {
  constructor() {
    super('The proof verifier is unavailable')
    this.name = 'VerifierUnavailableError'
  }
}

/**
 * WP-C's mock verifier rule (spec §16 row C: "accepts proof = SHA-256(public_inputs)"), applied to the §5.8 envelope: its
 * version is 1, its `vk_id` is the argument, and its proof bytes are the SHA-256 of the public inputs. A bare 32-byte
 * proof without an envelope is refused, as the proxy refuses it (`WrongVerifierKey`). For local chains only.
 */
export const createMockVerifier = (chainId: string): ProofVerifier => {
  if (!/local/i.test(chainId)) throw new Error('The mock verifier runs only on a local chain (a chain id with "local")')
  return {
    kind: 'mock',
    async verify(vkId, publicInputs, proof) {
      const envelope = parseEnvelope(proof)
      return !!envelope && envelope.vkId === vkId && equalBytes(envelope.proofBytes, sha256(publicInputs))
    },
  }
}

/**
 * An external verifier binary (WP-B's independent verifier): one process per call, the request as one JSON line on
 * stdin `{"vk_id": n, "public_inputs": base64, "proof": base64}`, the answer as one JSON line on stdout `{"valid": bool}`
 * within `timeoutMs`. Anything else (exit code, garbage, timeout) is "unavailable", never "valid". `hops-verify2` answers
 * `{"valid":false}` for every refused proof under a key it holds and gives no answer (exit status 2: not a request, 3: a
 * `vk_id` it does not hold, 4: a failed stream), so a binary that predates a key switch stalls the watch duty instead of
 * voting Alarm on proofs it cannot check. A binary that exits before it read the request is "unavailable" too (its closed
 * pipe is not an error of the node).
 */
export const createCommandVerifier = (params: { path: string; args?: string[]; timeoutMs?: number; maxConcurrent?: number }): ProofVerifier => {
  const timeoutMs = params.timeoutMs ?? 60_000
  const maxConcurrent = params.maxConcurrent ?? 2
  let running = 0
  const waiting: Array<() => void> = []
  const slot = async () => {
    if (running < maxConcurrent) { running++; return }
    await new Promise<void>(resolve => waiting.push(resolve))
    running++
  }
  const release = () => {
    running--
    waiting.shift()?.()
  }
  return {
    kind: 'command',
    async verify(vkId, publicInputs, proof) {
      await slot()
      try {
        return await new Promise<boolean>((resolve, reject) => {
          const child = spawn(params.path, params.args ?? [], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH } })
          let out = ''
          const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new VerifierUnavailableError()) }, timeoutMs)
          child.stdout.on('data', chunk => {
            out += chunk
            if (out.length > 4_096) { child.kill('SIGKILL') }
          })
          child.on('error', () => { clearTimeout(timer); reject(new VerifierUnavailableError()) })
          // EPIPE when the binary exits without reading the request: its exit code decides (never an uncaught error).
          child.stdin.on('error', () => {})
          child.on('close', code => {
            clearTimeout(timer)
            let answer: unknown
            try { answer = JSON.parse(out.trim()) } catch (_error) { answer = undefined }
            if (code !== 0 || !isRecord(answer) || typeof answer.valid !== 'boolean') reject(new VerifierUnavailableError())
            else resolve(answer.valid)
          })
          child.stdin.end(`${JSON.stringify({ vk_id: vkId, public_inputs: toBase64(publicInputs), proof: toBase64(proof) })}\n`)
        })
      } finally {
        release()
      }
    },
  }
}

/** The deployed contract verifier, through the chain (`QueryMsg::Verify`). */
export const createContractVerifier = (chain: Pick<HopsChain, 'contractVerify'>): ProofVerifier => ({
  kind: 'contract',
  verify: (vkId, publicInputs, proof) => chain.contractVerify(vkId, publicInputs, proof),
})

export type Verdicts = { independent: boolean; contract?: boolean }

/** Both verifiers on one proof (the contract one only when given); a verifier that cannot answer throws. */
export const verifyBoth = async (independent: ProofVerifier, contract: ProofVerifier | undefined, vkId: number, publicInputs: Uint8Array,
  proof: Uint8Array): Promise<Verdicts> => {
  const [a, b] = await Promise.all([independent.verify(vkId, publicInputs, proof), contract ? contract.verify(vkId, publicInputs, proof) : Promise.resolve(undefined)])
  return { independent: a, ...(b !== undefined ? { contract: b } : {}) }
}
