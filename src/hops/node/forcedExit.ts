import { fromHex32, isRecord } from '../primitives/bytes'
import { ParsedExecuteMsg, parseExecuteMsg, parseRelayMessage, verifyMessage, zkStatementOf } from '../protocol/messages'
import { ChainContext, parseEnvelope } from '../protocol/proofs'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { HopsChain } from './chain'
import { HopsMonitor } from './monitor'
import { contractErrorOf } from './relay'
import { HopsSubmitter, SubmissionFailedError, toContract, TxMessage } from './submitter'

/**
 * Forced-exit support (spec §6.6.5, 10 §2.2, client rule C3): the forced lane for an owner whom the active nodes do not
 * serve. A job holds the owner's prepared follow-up, either the proof-free `exit_reveal` or the forced `withdraw` with
 * `home_only` and no bound relayer; the node first sends `exit_lock` for the notes (any sender, every mode; it only starts
 * the clock), then sends the follow-up once every nullifier has been locked `N_FORCED` blocks (anyone may then), or at
 * once when this node is itself an active node (a node may always relay them). Jobs come from the owner's own file on
 * their own node (watchtower role); a node never asks a client for an opening. The relay API relays `exit_lock`,
 * `exit_reveal` and the forced `withdraw` for anyone as well.
 *
 * Errata E-9: a note with a long change chain exits proof-free only after its lineage is audited in chunks. A job may carry
 * those `lineage_audit` messages (`audits`, oldest first, any sender, every mode); they go one per transaction, in order,
 * while the lock matures, and the exit waits until every one has landed.
 *
 * Errata E-67 (freeze 3 v2.8; the pins of E-29 and E-31a are gone): anyone who has seen a nullifier may lock it and so start the
 * clock, but in Normal and Alarm (the emergency exit included) a reveal pays its address only if that address locked every note
 * itself (or sends the reveal), and a reveal to home is refused for a note the owner's rescue wallet pinned (`exit_lock` with `hsalt`
 * from the rescue address). This node's own lock authorizes nothing, and a node cannot sign for the owner's wallet: the job's lock
 * starts the clock, and the reveal goes once the payee's own lock is on chain. Every submission is simulated first (nothing is paid
 * for a refused one): `ExitNotAuthorized` keeps the job at `awaiting_payee` (said once; the owner sends `exit_lock` for the notes from
 * the address the reveal pays, and the next tick reveals), `DestinationPinned` stops it (`pinned_elsewhere`: the owner's rescue
 * pinned the notes, prepare the reveal to rescue). In Bunker-K, Bunker-P and the rescue build the mode fixes the destination and no
 * authorization is needed. A job file's `pin` (E-29) is read and ignored.
 */
export const N_FORCED = 14_400

/** `then`: the proof-free exit, or the forced withdrawal with its proof (E-20: sent in the verifier's `verify` before it). */
export type ForcedExitJob = { label: string; nullifiers: string[]; lock: boolean; audits: ParsedExecuteMsg[]; then: ParsedExecuteMsg; proof?: Uint8Array }
/** Lineage chunks of one job at most (E-9: 32 notes a chunk; 64 chunks cover a 2,048-note chain). */
const MAX_AUDITS = 64

export const parseForcedExitJob = (value: unknown): ForcedExitJob => {
  if (!isRecord(value) || typeof value.label !== 'string' || value.label.length > 64 || !Array.isArray(value.nullifiers) || value.nullifiers.length < 1 ||
      value.nullifiers.length > 64 || typeof value.lock !== 'boolean') throw new Error('Invalid forced-exit job')
  const lock = parseExecuteMsg({ exit_lock: { nullifiers: value.nullifiers } })
  // The forced withdrawal comes with its proof, as in a relay request (`proof` in the message).
  const { message: then, proof } = parseRelayMessage(value.then, 'then')
  const forcedWithdraw = then.variant === 'withdraw' && then.body.home_only === true && then.body.relayer === null
  if (then.variant !== 'exit_reveal' && !forcedWithdraw) throw new Error('A forced-exit job ends in exit_reveal or a home-only withdraw without a relayer')
  if (value.audits !== undefined && (!Array.isArray(value.audits) || value.audits.length > MAX_AUDITS)) throw new Error('Invalid forced-exit audits')
  // E-29's `pin` (a file written for an earlier node): still a boolean, and ignored (E-67: a lock pins nothing).
  if (value.pin !== undefined && typeof value.pin !== 'boolean') throw new Error('Invalid forced-exit pin')
  const audits = ((value.audits as unknown[] | undefined) ?? []).map((audit, index) => parseExecuteMsg(audit, `audits[${index}]`))
  if (audits.some(audit => audit.variant !== 'lineage_audit')) throw new Error('A forced-exit job audits only with lineage_audit')
  return { label: value.label, nullifiers: lock.body.nullifiers as string[], lock: value.lock, audits, then, ...(proof ? { proof } : {}) }
}

export type ForcedExitStatus = {
  label: string
  /** E-67: `awaiting_payee` until the address the reveal pays has locked its notes itself; `pinned_elsewhere` once a rescue pin refuses it. */
  state: 'locking' | 'waiting' | 'awaiting_payee' | 'submitted' | 'spent' | 'pinned_elsewhere'
  lockSentAt?: number; lockedAt?: number; submittableAt?: number; txHash?: string
  /** E-9 lineage chunks that have landed (of `audits`). */
  audited: number
}
/** A lock that has not landed after this many blocks is sent again. */
const LOCK_RETRY_BLOCKS = 50

export const createForcedExits = (params: {
  chain: Pick<HopsChain, 'height' | 'exitLock' | 'nullifier'>
  monitor: Pick<HopsMonitor, 'nodeGate'>
  submitter: HopsSubmitter
  jobs: ForcedExitJob[]
  /** `N_FORCED` as the proxy compiles it (`config.constants.n_forced`; shorter on a localnet build). */
  nForced?: () => number
  /** For a forced withdrawal (E-20): the chain context of its public inputs, the verifier for its expiry, and the proxy. */
  context?: () => ChainContext | undefined
  verifierAt?: (height: number) => string | undefined
  intervalMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}) => {
  const metrics = params.metrics ?? noRelayMetrics
  const state = new Map<string, ForcedExitStatus>(params.jobs.map(job => [job.label, { label: job.label, state: 'locking', audited: 0 }]))
  let timer: ReturnType<typeof setInterval> | undefined

  const tick = async (): Promise<ForcedExitStatus[]> => {
    const height = await params.chain.height()
    for (const job of params.jobs) {
      const current = state.get(job.label)!
      if (current.state === 'submitted' || current.state === 'spent' || current.state === 'pinned_elsewhere') continue
      const spent = await Promise.all(job.nullifiers.map(nf => params.chain.nullifier(fromHex32(nf))))
      if (spent.every(Boolean)) {
        state.set(job.label, { ...current, state: 'spent' })
        continue
      }
      // E-9: the next lineage chunk, one a tick, whether or not the lock has landed (an audit needs none).
      if (current.audited < job.audits.length) {
        try {
          await params.submitter.submit([job.audits[current.audited].canonical])
          metrics.count('hops.forced.audited')
          current.audited++
        } catch (_error) {
          metrics.count('hops.forced.audit_failed')
        }
      }
      const locks = await Promise.all(job.nullifiers.map(nf => params.chain.exitLock(fromHex32(nf))))
      if (locks.some(lock => lock === undefined)) {
        if (!job.lock || (current.lockSentAt !== undefined && height < current.lockSentAt + LOCK_RETRY_BLOCKS)) continue
        try {
          // E-67: this lock starts the clock only (it authorizes this node, never the payee).
          await params.submitter.submit([{ exit_lock: { nullifiers: job.nullifiers } }])
          metrics.count('hops.forced.locked')
          state.set(job.label, { ...current, state: 'waiting', lockSentAt: height })
        } catch (_error) {
          metrics.count('hops.forced.lock_failed')
        }
        continue
      }
      const lockedAt = Math.max(...locks.map(lock => lock!.lockedAt))
      const submittableAt = lockedAt + (params.nForced?.() ?? N_FORCED)
      const asNode = params.monitor.nodeGate().open
      if ((!asNode && height < submittableAt) || current.audited < job.audits.length) {
        state.set(job.label, { ...current, state: current.state === 'awaiting_payee' ? 'awaiting_payee' : 'waiting', lockedAt, submittableAt })
        continue
      }
      try {
        const submission = await params.submitter.submit(transactionOfJob(job))
        metrics.count('hops.forced.submitted')
        params.log?.(`HOPS node: forced exit [${job.label}] submitted`)
        state.set(job.label, { label: job.label, state: 'submitted', lockedAt, submittableAt, txHash: submission.txHash, audited: current.audited })
      } catch (error) {
        const refusal = error instanceof SubmissionFailedError ? contractErrorOf(error.log) : undefined
        if (refusal === 'ExitNotAuthorized') {
          // E-67: the payee's own lock is missing; nothing was paid (the submission's simulation refused it). Said once.
          metrics.count('hops.forced.awaiting_payee')
          if (current.state !== 'awaiting_payee') {
            params.log?.(`HOPS node: forced exit [${job.label}] waits for the payee's own lock: send exit_lock for its notes from the address the reveal pays`)
          }
          state.set(job.label, { ...current, state: 'awaiting_payee', lockedAt, submittableAt })
        } else if (refusal === 'DestinationPinned') {
          metrics.count('hops.forced.pinned_elsewhere')
          params.log?.(`HOPS node: forced exit [${job.label}] stopped: the owner's rescue pinned its notes to rescue; prepare the reveal to rescue`)
          state.set(job.label, { ...current, state: 'pinned_elsewhere', lockedAt, submittableAt })
        } else {
          metrics.count('hops.forced.failed')
          state.set(job.label, { ...current, state: current.state === 'awaiting_payee' ? 'awaiting_payee' : 'waiting', lockedAt, submittableAt })
        }
      }
    }
    return [...state.values()]
  }

  /** The follow-up's transaction: an exit alone; a forced withdrawal after its proof's `verify` (consumer: the proxy, E-20). */
  const transactionOfJob = (job: ForcedExitJob): TxMessage[] => {
    if (!job.proof) return [job.then.canonical]
    const context = params.context?.()
    const statement = context ? zkStatementOf(job.then, context) : undefined
    const verifier = params.verifierAt?.(job.then.body.expiry_height as number)
    const envelope = parseEnvelope(job.proof)
    if (!context || !statement || !verifier || !envelope) throw new Error('The forced withdrawal\'s verifier or context is not known now')
    return [toContract(verifier, verifyMessage(envelope.vkId, statement.publicInputs, job.proof, context.deployment.proxy)), job.then.canonical]
  }

  return {
    tick,
    status: () => [...state.values()],
    start() {
      if (timer) return
      timer = setInterval(() => { tick().catch(() => metrics.count('hops.forced.failed')) }, params.intervalMs ?? 30_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
