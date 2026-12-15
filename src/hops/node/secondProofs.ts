import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { fromBase64, fromHex32, isHex32, isRecord, toBase64, toHex } from '../primitives/bytes'
import { STMT_FAST1, STMT_FAST2, STMT_SLOW1 } from '../protocol/notes'
import { NUM_PUBLIC, parseEnvelope, piDigest, secondProofVkId } from '../protocol/proofs'
import { ProofVerifier, VerifierUnavailableError } from './verifiers'

/**
 * Watched second proofs (spec §11, §8.3, §8.5): the item's same statement with the same public inputs at P-128U-EF3 (or
 * the FAST2 contingency `0x04`), handed by the client to its relaying node (`POST /second-proof`), gossiped between nodes
 * (`POST /gossip/second-proof`) and served read-only (`GET /second-proof/{nullifier}`). Every proof is verified with both
 * verifiers before it is stored; it is kept by the nullifier its public inputs carry (`nf` of FAST1 and SLOW1, `nf_a` of
 * FAST2) and matched to a queue item by `pi_digest`. Nothing about who sent it is kept (privacy rule N5).
 */
export type SecondProof = { nullifier: string; stmtId: number; publicInputs: Uint8Array; proof: Uint8Array; piDigest: string }

/** The wire form (requests and `GET /second-proof/{nullifier}`). */
export type SecondProofWire = { nullifier: string; stmt_id: number; public_inputs: string; proof: string }

export type OfferResult = { accepted: true; isNew: boolean; proof: SecondProof } | { accepted: false; reason: 'invalid' | 'rejected' | 'unavailable' | 'full' }

/** Proofs one entry may hold per nullifier (a statement re-proved for another action of the same note). */
const PER_NULLIFIER = 2
const MAX_PROOF_BYTES = 960_000

export const parseSecondProofWire = (body: unknown): { nullifier: string; stmtId: number; publicInputs: Uint8Array; proof: Uint8Array } | undefined => {
  if (!isRecord(body) || Object.keys(body).sort().join(',') !== 'nullifier,proof,public_inputs,stmt_id') return undefined
  const { nullifier, stmt_id: stmtId, public_inputs: publicInputs, proof } = body
  if (!isHex32(nullifier) || (stmtId !== STMT_FAST1 && stmtId !== STMT_FAST2 && stmtId !== STMT_SLOW1) ||
      typeof publicInputs !== 'string' || typeof proof !== 'string') return undefined
  let inputs: Uint8Array
  let bytes: Uint8Array
  try {
    inputs = fromBase64(publicInputs)
    bytes = fromBase64(proof)
  } catch (_error) {
    return undefined
  }
  if (inputs.length !== 4 * NUM_PUBLIC[stmtId as 1 | 2 | 3] || bytes.length > MAX_PROOF_BYTES) return undefined
  // The nullifier the proof is kept under is the one its public inputs carry (words 8-15: nf, or nf_a of FAST2).
  if (toHex(inputs.subarray(32, 64)) !== nullifier) return undefined
  return { nullifier, stmtId: stmtId as number, publicInputs: inputs, proof: bytes }
}

export const toWire = (proof: SecondProof): SecondProofWire =>
  ({ nullifier: proof.nullifier, stmt_id: proof.stmtId, public_inputs: toBase64(proof.publicInputs), proof: toBase64(proof.proof) })

export interface SecondProofStore {
  /** Verify (both verifiers) and keep a second proof. */
  offer(wire: unknown): Promise<OfferResult>
  /** The proofs kept for a nullifier, the newest first; with `piDigest`, only the matching one. */
  get(nullifier: string, piDigestHex?: string): SecondProof | undefined
  /** Drops every entry `keep` refuses (the watch loop: proofs of items that left the queue, after a margin). */
  prune(keep: (proof: SecondProof) => boolean): number
  size(): number
}

export const createSecondProofStore = (params: {
  independent: ProofVerifier
  contract?: ProofVerifier
  /** Whether WP-A activated the FAST2 contingency profile (`0x0204`): the second proof's key is fixed per statement by it. */
  /** The proxy's second-proof keys (`config.constants.second_vk_ids`). */
  secondVkIds: () => readonly number[]
  /** A directory for the proofs (they wait out a 12-hour queue, also across restarts); memory only without one. */
  dir?: string
  maxEntries?: number
}): SecondProofStore => {
  const maxEntries = params.maxEntries ?? 512
  const byNullifier = new Map<string, SecondProof[]>()
  let count = 0
  const fileOf = (proof: { nullifier: string; piDigest: string }) => join(params.dir!, `${proof.nullifier}-${proof.piDigest}.json`)

  if (params.dir) {
    mkdirSync(params.dir, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(params.dir)) {
      if (!/^[0-9a-f]{64}-[0-9a-f]{64}\.json$/.test(name)) continue
      try {
        const wire = parseSecondProofWire(JSON.parse(readFileSync(join(params.dir, name), 'utf8')))
        if (!wire) continue
        const proof: SecondProof = { ...wire, piDigest: toHex(piDigest(wire.stmtId, wire.publicInputs)) }
        if (`${proof.nullifier}-${proof.piDigest}.json` !== name) continue
        const list = byNullifier.get(proof.nullifier) ?? []
        list.push(proof)
        byNullifier.set(proof.nullifier, list)
        count++
      } catch (_error) { /* an unreadable file is skipped */ }
    }
  }

  const keep = (proof: SecondProof) => {
    const list = byNullifier.get(proof.nullifier) ?? []
    list.unshift(proof)
    while (list.length > PER_NULLIFIER) {
      const dropped = list.pop()!
      count--
      if (params.dir) rmSync(fileOf(dropped), { force: true })
    }
    byNullifier.set(proof.nullifier, list)
    count++
    if (params.dir) {
      const file = fileOf(proof)
      writeFileSync(`${file}.tmp`, JSON.stringify(toWire(proof)), { mode: 0o600 })
      renameSync(`${file}.tmp`, file)
    }
  }

  return {
    async offer(body) {
      const wire = parseSecondProofWire(body)
      if (!wire) return { accepted: false, reason: 'invalid' }
      const digest = toHex(piDigest(wire.stmtId, wire.publicInputs))
      const known = byNullifier.get(wire.nullifier)?.find(proof => proof.piDigest === digest)
      if (known && Buffer.compare(Buffer.from(known.proof), Buffer.from(wire.proof)) === 0) return { accepted: true, isNew: false, proof: known }
      // The key is fixed per statement (§11), never chosen by the sender.
      const vk = secondProofVkId(wire.stmtId, params.secondVkIds())
      const envelope = parseEnvelope(wire.proof)
      if (!envelope || envelope.vkId !== vk) return { accepted: false, reason: 'rejected' }
      let independent: boolean
      let contract = true
      try {
        ;[independent, contract] = await Promise.all([
          params.independent.verify(vk, wire.publicInputs, wire.proof),
          params.contract ? params.contract.verify(vk, wire.publicInputs, wire.proof) : Promise.resolve(true),
        ])
      } catch (error) {
        return { accepted: false, reason: error instanceof VerifierUnavailableError ? 'unavailable' : 'unavailable' }
      }
      if (!independent || !contract) return { accepted: false, reason: 'rejected' }
      // G7 review 1: looked up again after the verification, as another offer of the same statement may have been kept meanwhile (the
      // watcher's pull and the gossip routes run at once): one proof per nullifier and pi_digest, which two of them would have filled.
      const kept = known ?? byNullifier.get(wire.nullifier)?.find(proof => proof.piDigest === digest)
      if (kept) return { accepted: true, isNew: false, proof: kept }
      if (count >= maxEntries) return { accepted: false, reason: 'full' }
      const proof: SecondProof = { ...wire, piDigest: digest }
      keep(proof)
      return { accepted: true, isNew: true, proof }
    },
    get(nullifier, piDigestHex) {
      const list = byNullifier.get(nullifier)
      if (!list?.length) return undefined
      return piDigestHex === undefined ? list[0] : list.find(proof => proof.piDigest === piDigestHex)
    },
    prune(keepFn) {
      let dropped = 0
      for (const [nullifier, list] of byNullifier) {
        const kept = list.filter(proof => {
          if (keepFn(proof)) return true
          dropped++
          count--
          if (params.dir) rmSync(fileOf(proof), { force: true })
          return false
        })
        if (kept.length) byNullifier.set(nullifier, kept)
        else byNullifier.delete(nullifier)
      }
      return dropped
    },
    size: () => count,
  }
}

/** The nullifier words of a statement's public inputs (8-15): `nf`, or `nf_a` of FAST2. */
export const nullifierOfInputs = (publicInputs: Uint8Array): string => toHex(publicInputs.subarray(32, 64))
export const fromHexNullifier = fromHex32
