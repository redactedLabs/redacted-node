import { spawn } from 'node:child_process'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { equalBytes, fromBase64, isHex32, isRecord, toBase64, toHex } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { H } from '../primitives/hash'
import { Deployment } from '../protocol/deployment'
import { aggVerifyMessage, ParsedExecuteMsg, ZkStatement } from '../protocol/messages'
import { parseEnvelope, STMT_OF_VK } from '../protocol/proofs'
import { AggVerifierInfo } from './chainTypes'
import { HoldSpendHeldError } from './holds'
import { HopsSubmitter, Submission, toContract } from './submitter'
import { ProofVerifier } from './verifiers'

/**
 * Aggregation (spec §10): the node's side. Relayed ZK actions that ask for it (`batch: true`) and stay below `V2` are
 * collected for up to a window, every inner proof verified with both verifiers first (§10.4), and submitted as one
 * `submit_batch` over one outer proof. The outer prover is WP-F's (`Aggregator`, its `agg prove-batch` command); until a
 * node has one, and while the proxy has no aggregation verifier, `batch: true` is relayed singly. The batch's inner proofs
 * are published at `GET /hops/v1/batch/{tx_hash}` for 14,400 blocks so that every other node can re-verify them (R11).
 *
 * WP-F's outer circuit is compiled per inner key: a batch holds one `vk_id` only (FAST1, FAST2 and SLOW1 actions of one
 * window become up to three batches), at most the outer profile's capacity (W-J127B: 128 FAST1 or SLOW1, 110 FAST2).
 *
 * Errata E-20 and E-20a: the transaction is the aggregation verifier's `verify { agg_vk_id, batch_digest, proof, consumer:
 * <proxy> }` and then `submit_batch { actions, expiry_height }` without the outer proof; the proxy recomputes `batch_digest`
 * and consumes the receipt. Errata E-19a: the aggregation key is the one the proxy binds and names in its config
 * (`agg_verifier.agg_vk_id`, 3 at launch); the node never chooses one.
 *
 * Errata E-26, E-27 (freeze 3 v2.4, integration pass 7): the aggregation verifier a batch uses is the one in force at the
 * batch's expiry (`aggVerifierFor`, the proxy's `agg_verifier_for`: the applied one while it was checked against the STARK
 * verifier in force then, else the one a pending switch carries, else none), so a batch holds actions of one inner key and
 * one aggregation verifier. Outer proofs of the old and the new aggregation verifier are mutually refused, so the node's
 * prover must be the one built for the verifier in force: the node reads that verifier's `vk_set {}` and batches only when it
 * reports the binding's `set_digest` (and, with `proverSetDigest`, the set the prover was built for), and before it pays gas
 * it asks that verifier's `verify` query whether the outer proof verifies there. A batch that cannot be made or whose proof
 * the verifier refuses goes out action by action (`fallback`), as relays without `batch` do. Nothing pins a set digest.
 *
 * Errata E-75 (14): the intake takes what a hold takes. The relay dry-runs an action before it offers it (a proof binds neither a `fee_authorization` nor the other entries of its
 * relay), a note is held once while it waits or is being proved (409 `NULLIFIER_HELD`), and the intake is bounded (`BatchFullError`, 429 `BUSY`): proofs stay in memory here. What
 * the chain refuses of a batch alone is an action's state: the proxy skips that action and lands the rest. It refuses the whole only for the batch's own expiry, modes and for an action
 * it cannot build, so an offer far enough from its expiry (`BATCH_EXPIRY_MARGIN_BLOCKS`) and a failed `submit`, which sends the members one by one, keep an honest member from being lost
 * with it. One proof at a time (F-aggregation §8): a tick while another runs does nothing.
 */
/** Test-only aggregation keys (E-19a): never in a deployed key set. */
export const AGG_VK_W_UD128 = 0x0001
export const AGG_VK_W_J128 = 0x0002
/** The launch aggregation key (E-19a, W-J127B), as freeze 3 v2.1's proxy binds it. */
export const AGG_VK_W_J127B = 0x0003
export const MAX_BATCH = 256
export const BATCH_PUBLISH_BLOCKS = 14_400
/** WP-F's capacity of one W-J127B outer proof per inner statement (F-aggregation §5). */
export const DEFAULT_BATCH_CAPACITY: Readonly<Record<number, number>> = { 1: 128, 2: 110, 3: 128 }
/** Errata E-75 (14): what the intake keeps at once, waiting or being proved: more than the three inner keys' batches of a window, and the proofs (about 0.6 MB each) are in memory. */
export const DEFAULT_BATCH_MAX_PENDING = 512
export const DEFAULT_BATCH_MAX_PENDING_BYTES = 256 * 1024 * 1024
/**
 * Errata E-75 (14): an action is batched at the latest this many blocks before its expiry, and one with less left is not taken into a batch (it goes out at once). A batch's expiry is its
 * lowest member's, and past it the proxy refuses the batch whole: two proofs back to back at 74 s on a shared box (F-aggregation, N = 1) are about 26 blocks. It was 20.
 */
export const BATCH_EXPIRY_MARGIN_BLOCKS = 40

/** The intake is at its limits: nothing was taken. */
export class BatchFullError extends Error {
  constructor() {
    super('The batch intake is full')
    this.name = 'BatchFullError'
  }
}

export type InnerProof = { vkId: number; publicInputs: Uint8Array; proof: Uint8Array; piDigest: Uint8Array }

/** What the outer prover needs: the header `batch_digest` binds (§10.1), the inner proofs, and the digest the node computed. */
export type AggregationRequest = { aggVkId: number; deployment: Deployment; expiryHeight: number; inner: readonly InnerProof[]; batchDigest: Uint8Array }

/** WP-F's outer prover: one outer proof (a §5.8 envelope under `agg_vk_id`) over the inner proofs, bound to `batch_digest`. */
export interface Aggregator {
  prove(request: AggregationRequest): Promise<Uint8Array>
}

/**
 * `batch_digest = H("hops/v1/batch", b32(deployment_id) ‖ str(chain_id) ‖ str(proxy) ‖ u16(agg_vk_id) ‖ u64(expiry_height)
 * ‖ u32(n) ‖ (u16(vk_id_i) ‖ b32(pi_digest_i))*)` (§10.1).
 */
export const batchDigest = (deployment: Deployment, aggVkId: number, expiryHeight: number, inner: ReadonlyArray<{ vkId: number; piDigest: Uint8Array }>): Uint8Array => {
  if (inner.length < 1 || inner.length > MAX_BATCH) throw new Error('A batch holds 1 to 256 actions')
  const ce = new CE().b32(deployment.deploymentId).str(deployment.chainId).str(deployment.proxy).u16(aggVkId).u64(expiryHeight).u32(inner.length)
  for (const entry of inner) ce.u16(entry.vkId).b32(entry.piDigest)
  return H('hops/v1/batch', ce)
}

/** A `BatchAction` (§6.6.11): the single message's fields (no proof since E-20a). */
export const batchActionOf = (message: ParsedExecuteMsg): Record<string, unknown> => ({ [message.variant]: message.body })

export type PublishedBatch = { height: number; actions: Array<{ vk_id: number; public_inputs: string; proof: string }> }

type Pending = { message: ParsedExecuteMsg; statement: ZkStatement; proof: Uint8Array; vkId: number; expiry: number; offeredAt: number }

export type BatchIntake = {
  /** Whether a batch expiring at `expiry` can be made now (an aggregator, an aggregation verifier in force then, aggregation not off). */
  available(expiry: number): boolean
  /** What `offer` would refuse, with nothing taken (the relay asks before it pays for a dry run): `HoldSpendHeldError`, `BatchFullError`. */
  check(entries: ReadonlyArray<{ message: ParsedExecuteMsg; proof: Uint8Array }>): void
  /** Takes actions (already verified by the relay) with their proofs for the next batch; answers the window they go in. Throws as `check` does. */
  offer(entries: Array<{ message: ParsedExecuteMsg; statement: ZkStatement; proof: Uint8Array }>, now: number): { submitAfter: number; submitBefore: number }
  tick(): Promise<Submission | undefined>
  published(txHash: string): PublishedBatch | undefined
  size(): number
}

export const createBatchIntake = (params: {
  deployment: Deployment
  aggregator?: Aggregator
  submitter: HopsSubmitter
  height: () => Promise<number>
  /** The proxy has an aggregation verifier and aggregation is not off (config and mode). */
  enabled: () => boolean
  /**
   * The aggregation verifier in force for a batch expiring at `expiry` and the key the proxy binds (E-19a, E-27: the config's
   * `aggVerifierFor`).
   */
  aggVerifier: (expiry: number) => AggVerifierInfo | undefined
  /** E-27: a verifier's `vk_set {}` set digest (read once per address); without it the binding's own digest is trusted. */
  vkSetDigest?: (verifier: string) => Promise<string>
  /** E-26, E-27: the aggregation verifiers' set digest the prover was built for (`HOPS_AGGREGATOR_SET_DIGEST`); any when absent. */
  proverSetDigest?: string
  /** The aggregation verifier's `verify` query, asked before the node pays gas for an outer proof. */
  preflight?: (aggVerifier: string, aggVkId: number, batchDigest: Uint8Array, proof: Uint8Array) => Promise<boolean>
  /** Sends actions that cannot go in a batch one by one (each with its own `verify`); without it they are dropped. */
  fallback?: (entries: Array<{ message: ParsedExecuteMsg; statement: ZkStatement; proof: Uint8Array; vkId: number }>) => Promise<void>
  log?: (line: string) => void
  /** A batch is submitted at the latest this many blocks after its first action, or earlier when an action's expiry is near. */
  windowBlocks?: number
  /** Actions per batch and inner statement (WP-F's capacity), at most 256. */
  capacity?: Readonly<Record<number, number>>
  /** The notes an action spends: at most one action that spends a given note is here. */
  spends?: (message: ParsedExecuteMsg) => string[]
  /** What the intake keeps at once, waiting or being proved. */
  maxPending?: number
  maxPendingBytes?: number
  contract?: ProofVerifier
  metrics?: V2RelayMetrics
}): BatchIntake => {
  const windowBlocks = params.windowBlocks ?? 60
  const capacity = params.capacity ?? DEFAULT_BATCH_CAPACITY
  const metrics = params.metrics ?? noRelayMetrics
  const maxPending = params.maxPending ?? DEFAULT_BATCH_MAX_PENDING
  const maxPendingBytes = params.maxPendingBytes ?? DEFAULT_BATCH_MAX_PENDING_BYTES
  let pending: Pending[] = []
  /** What is here, waiting or being proved: its count, its proofs' bytes and the notes it spends. */
  let taken = 0
  let takenBytes = 0
  const notes = new Set<string>()
  let running = false
  const notesOf = (message: ParsedExecuteMsg) => params.spends?.(message) ?? []
  const admit = (entries: ReadonlyArray<{ message: ParsedExecuteMsg; proof: Uint8Array }>) => {
    const seen = new Set<string>()
    for (const entry of entries) {
      for (const note of notesOf(entry.message)) {
        if (notes.has(note) || seen.has(note)) throw new HoldSpendHeldError()
        seen.add(note)
      }
    }
    if (taken + entries.length > maxPending || takenBytes + entries.reduce((total, entry) => total + entry.proof.length, 0) > maxPendingBytes) throw new BatchFullError()
  }
  /** Those no longer here: sent, given to the fallback, or past their expiry. */
  const leave = (entries: readonly Pending[]) => {
    for (const entry of entries) {
      taken--
      takenBytes -= entry.proof.length
      for (const note of notesOf(entry.message)) notes.delete(note)
    }
  }
  const published = new Map<string, PublishedBatch>()
  const capacityOf = (vkId: number) => Math.min(capacity[STMT_OF_VK(vkId)] ?? MAX_BATCH, MAX_BATCH)
  /** When an action must be in a batch at the latest: its window, or `BATCH_EXPIRY_MARGIN_BLOCKS` before its expiry. */
  const deadline = (entry: Pending) => Math.min(entry.offeredAt + windowBlocks, entry.expiry - BATCH_EXPIRY_MARGIN_BLOCKS)
  /** E-27: a batch is one inner key and one aggregation verifier (the one in force at the action's expiry). */
  const groupOf = (entry: Pending): string => `${entry.vkId}#${params.aggVerifier(entry.expiry)?.address ?? ''}`
  /** The group whose batch is due now (an action at its deadline, or a full batch), if any. */
  const dueGroup = (now: number): string | undefined => {
    const late = pending.filter(entry => deadline(entry) <= now).sort((a, b) => deadline(a) - deadline(b))[0]
    if (late) return groupOf(late)
    return pending.map(groupOf).find(group => pending.filter(other => groupOf(other) === group).length >= capacityOf(Number(group.split('#')[0])))
  }
  /** The set digests read from `vk_set {}`, per verifier (a deployed verifier's set never changes, E-19c). */
  const setDigests = new Map<string, string>()
  let lastRefusalLog = -Infinity
  const refusedLine = (line: string) => {
    if (Date.now() - lastRefusalLog < 3_600_000) return
    lastRefusalLog = Date.now()
    params.log?.(line)
  }
  const singly = async (entries: Pending[], reason: string) => {
    metrics.count(`hops.batch.singly.${reason}`, entries.length)
    if (!params.fallback || !entries.length) return
    await params.fallback(entries.map(entry => ({ message: entry.message, statement: entry.statement, proof: entry.proof, vkId: entry.vkId }))).catch(() => metrics.count('hops.batch.singly_failed'))
  }
  /** Whether this node's prover serves the aggregation binding: the verifier reports the binding's set (and the prover's). */
  const serves = async (agg: AggVerifierInfo): Promise<boolean> => {
    if (params.proverSetDigest !== undefined && agg.setDigest !== params.proverSetDigest) return false
    if (!params.vkSetDigest) return true
    let digest = setDigests.get(agg.address)
    if (digest === undefined) {
      digest = await params.vkSetDigest(agg.address)
      setDigests.set(agg.address, digest)
    }
    return agg.setDigest !== undefined && digest === agg.setDigest
  }

  /** One batch, out of `pending` and still counted: submitted, or its members one by one. */
  const send = async (batch: Pending[], now: number): Promise<Submission | undefined> => {
    const expiry = Math.min(...batch.map(entry => entry.expiry))
    // E-27: the aggregation verifier in force at the batch's expiry, served by this node's prover; else one by one.
    const agg = params.aggVerifier(expiry)
    if (!agg || agg.aggVkId === undefined) {
      await singly(batch, 'aggregation_off')
      return undefined
    }
    let served: boolean
    try {
      served = await serves(agg)
    } catch (_error) {
      served = false
    }
    if (!served) {
      refusedLine('HOPS node: the aggregation verifier in force is not the one this node\'s prover serves; batched actions go one by one')
      await singly(batch, 'prover_mismatch')
      return undefined
    }
    const { address: verifier, aggVkId } = agg as { address: string; aggVkId: number }
    const inner: InnerProof[] = batch.map(entry => ({ vkId: entry.vkId, publicInputs: entry.statement.publicInputs, proof: entry.proof, piDigest: entry.statement.piDigest }))
    // §10.4: both verifiers before an inner proof enters a batch (the relay ran the independent one). Errata E-75 (14): one the contract's verifier refuses, or that got no
    // answer, must not take the others with it: one by one the chain judges each, and refuses a bad one without gas.
    if (params.contract) {
      const verdicts = await Promise.all(inner.map(item => params.contract!.verify(item.vkId, item.publicInputs, item.proof).catch(() => false)))
      if (verdicts.some(valid => !valid)) {
        metrics.count('hops.batch.inner_rejected')
        await singly(batch, 'inner_rejected')
        return undefined
      }
    }
    const digest = batchDigest(params.deployment, aggVkId, expiry, inner)
    let outer: Uint8Array
    try {
      outer = await params.aggregator!.prove({ aggVkId, deployment: params.deployment, expiryHeight: expiry, inner, batchDigest: digest })
      if (parseEnvelope(outer)?.vkId !== aggVkId) throw new Error('The aggregator answered an outer proof under another agg_vk_id')
    } catch (_error) {
      metrics.count('hops.batch.prover_failed')
      await singly(batch, 'prover_failed')
      return undefined
    }
    // E-26, E-27: the aggregation verifier itself answers whether this outer proof verifies there, before any gas.
    if (params.preflight) {
      const valid = await params.preflight(verifier, aggVkId, digest, outer).catch(() => false)
      if (!valid) {
        metrics.count('hops.batch.outer_refused')
        refusedLine('HOPS node: the aggregation verifier refused this node\'s outer proof (another outer circuit?); batched actions go one by one')
        await singly(batch, 'outer_refused')
        return undefined
      }
    }
    let submission: Submission
    try {
      submission = await params.submitter.submit([
        toContract(verifier, aggVerifyMessage(aggVkId, digest, outer, params.deployment.proxy)),
        { submit_batch: { actions: batch.map(entry => batchActionOf(entry.message)), expiry_height: expiry } },
      ])
    } catch (_error) {
      // Errata E-75 (14): the proxy refused the whole (past the lowest member's expiry, an action it cannot build) or the chain gave no answer. Each member was told `held`; a copy of
      // a batch that did land is refused in simulation, without gas.
      metrics.count('hops.batch.submit_failed')
      refusedLine('HOPS node: a batch was refused or got no answer; its actions go one by one')
      await singly(batch, 'submit_failed')
      return undefined
    }
    published.set(submission.txHash.toUpperCase(), {
      height: submission.height ?? now,
      actions: inner.map(item => ({ vk_id: item.vkId, public_inputs: toBase64(item.publicInputs), proof: toBase64(item.proof) })),
    })
    for (const [hash, entry] of published) if (entry.height + BATCH_PUBLISH_BLOCKS < now) published.delete(hash)
    metrics.count('hops.batch.submitted')
    return submission
  }

  return {
    available: expiry => {
      if (!params.aggregator || !params.enabled()) return false
      const agg = params.aggVerifier(expiry)
      return agg?.aggVkId !== undefined && (params.proverSetDigest === undefined || agg.setDigest === params.proverSetDigest)
    },
    check: admit,
    offer(entries, now) {
      if (!params.aggregator) throw new Error('No aggregator')
      admit(entries)
      const added = entries.map(entry => {
        const envelope = parseEnvelope(entry.proof)
        if (!envelope) throw new Error('A batched action needs its proof envelope')
        return { ...entry, vkId: envelope.vkId, expiry: entry.message.body.expiry_height as number, offeredAt: now }
      })
      pending.push(...added)
      for (const entry of added) {
        taken++
        takenBytes += entry.proof.length
        for (const note of notesOf(entry.message)) notes.add(note)
      }
      return { submitAfter: now, submitBefore: Math.min(...added.map(deadline)) }
    },
    async tick() {
      // One proof at a time (F-aggregation §8: N = 2 needs about 36 GB), whatever the interval.
      if (running) return undefined
      running = true
      try {
        const now = await params.height()
        leave(pending.filter(entry => entry.expiry <= now))
        pending = pending.filter(entry => entry.expiry > now)
        const group = dueGroup(now)
        if (group === undefined || !params.aggregator) return undefined
        const key = Number(group.split('#')[0])
        // One inner key and one aggregation verifier a batch (WP-F's circuit is per key), the actions nearest their deadline first.
        const batch = pending.filter(entry => groupOf(entry) === group).sort((a, b) => deadline(a) - deadline(b)).slice(0, capacityOf(key))
        pending = pending.filter(entry => !batch.includes(entry))
        // Counted, and its notes held, until it is done: a proof takes minutes.
        try {
          return await send(batch, now)
        } finally {
          leave(batch)
        }
      } finally {
        running = false
      }
    },
    published: txHash => published.get(txHash.toUpperCase()),
    size: () => pending.length,
  }
}

/**
 * WP-F's outer prover as a command (`agg prove-batch`, F-aggregation §8): one JSON request on stdin, one JSON answer on
 * stdout. The node checks that the prover's `batch_digest` is its own (§10.1) before it uses the envelope.
 */
export const createCommandAggregator = (params: { path: string; args?: string[]; timeoutMs?: number; maxShaTables?: number }): Aggregator => ({
  prove: request => new Promise<Uint8Array>((resolve, reject) => {
    const child = spawn(params.path, params.args ?? ['prove-batch'], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH } })
    let out = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('The aggregator timed out')) }, params.timeoutMs ?? 30 * 60_000)
    child.stdout.on('data', chunk => {
      out += chunk
      if (out.length > 4_000_000) child.kill('SIGKILL')
    })
    child.on('error', () => { clearTimeout(timer); reject(new Error('The aggregator could not start')) })
    // EPIPE when the prover exits without reading the request: its exit code decides (never an uncaught error).
    child.stdin.on('error', () => {})
    child.on('close', code => {
      clearTimeout(timer)
      let answer: unknown
      try { answer = JSON.parse(out.trim()) } catch (_error) { answer = undefined }
      if (code !== 0 || !isRecord(answer) || answer.ok !== true || typeof answer.envelope !== 'string' || !isHex32(answer.batch_digest)) {
        reject(new Error(isRecord(answer) && typeof answer.error === 'string' ? `The aggregator refused: ${answer.error.slice(0, 200)}` : 'The aggregator failed'))
        return
      }
      if (!equalBytes(Buffer.from(answer.batch_digest as string, 'hex'), request.batchDigest)) {
        reject(new Error('The aggregator bound another batch_digest'))
        return
      }
      resolve(fromBase64(answer.envelope))
    })
    child.stdin.end(`${JSON.stringify({
      agg_vk_id: request.aggVkId,
      header: { deployment_id: toHex(request.deployment.deploymentId), chain_id: request.deployment.chainId, proxy: request.deployment.proxy, expiry_height: request.expiryHeight },
      items: request.inner.map(item => ({ envelope: toBase64(item.proof), public_inputs: toBase64(item.publicInputs) })),
      max_sha_tables: params.maxShaTables ?? 2,
    })}\n`)
  }),
})

/** Parses another node's published batch (`GET /hops/v1/batch/{tx_hash}`); undefined when it is not one. */
export const parsePublishedBatch = (value: unknown): Array<{ vkId: number; publicInputs: Uint8Array; proof: Uint8Array }> | undefined => {
  if (!isRecord(value) || !Array.isArray(value.actions)) return undefined
  try {
    return value.actions.map(action => {
      if (!isRecord(action) || typeof action.vk_id !== 'number' || typeof action.public_inputs !== 'string' || typeof action.proof !== 'string') throw new Error('x')
      return { vkId: action.vk_id, publicInputs: fromBase64(action.public_inputs), proof: fromBase64(action.proof) }
    })
  } catch (_error) {
    return undefined
  }
}

export const batchDigestHex = (deployment: Deployment, aggVkId: number, expiryHeight: number, inner: ReadonlyArray<{ vkId: number; piDigest: Uint8Array }>): string =>
  toHex(batchDigest(deployment, aggVkId, expiryHeight, inner))
