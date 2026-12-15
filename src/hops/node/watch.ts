import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { createClassCutNotice, HopsChain } from './chain'
import { itemNullifier, QueueItem } from './chainTypes'
import { Gossip, SecondProofOutbox } from './gossip'
import { HopsMonitor, isRescueBuild } from './monitor'
import { NodeActions } from './nodeActions'
import { SecondProof, SecondProofStore } from './secondProofs'

/**
 * Watch duty for queued items (spec §8.5 duties 2 and 3, §11). Every `intervalMs` the node walks every denomination's
 * queue and, for each watched item that is not proven, not paying and not audit-only:
 *
 * - it looks for the item's second proof: its own store (the client handed it over, or a peer gossiped it), else the other
 *   nodes (`GET /second-proof/{nullifier}`); a proof is kept only after both verifiers accepted it and only when its
 *   `pi_digest` is the item's; a proof of its own store that waited for its action to land now goes on to the other nodes;
 * - with a valid second proof and an open challenge, it answers the challenge (`prove_second`), so an honest owner's item
 *   is released without the owner doing anything;
 * - without one, once the item is `challengeLeadBlocks` (600) from its eligibility, it challenges it with one of its free
 *   node challenges (five per 14,400 blocks, a strike if the challenge is answered);
 * - a challenge nobody answered within `DELTA_C` blocks it expires (`expire_challenge`, anyone may): the item becomes
 *   audit-only, never paid unless its owner audits its lineage (`queue_audit_release`), which an honest owner who lost the
 *   second proof can do and a forger cannot.
 *
 * Re-verifying the first proof of every queued item is the chain scanner's (scanner.ts): it verifies every proof that lands
 * on chain, and backfills from the oldest queued item's height that the watcher reports.
 */
export const CHALLENGE_LEAD_BLOCKS = 600

export type WatchStatus = { lastRun?: number; watched: number; challenged: number; proven: number; oldestCreated?: number; lastError?: string }

export type QueueWatcher = {
  tick(): Promise<WatchStatus>
  status(): WatchStatus
  start(): void
  stop(): void
}

export const createQueueWatcher = (params: {
  chain: Pick<HopsChain, 'height' | 'denoms' | 'queueDenomKinds' | 'queue'>
  monitor: HopsMonitor
  store: SecondProofStore
  gossip?: Gossip
  /** Errata E-75, review node-10: a proof waiting for its action to land goes on to the other nodes when its item is first seen here. */
  outbox?: Pick<SecondProofOutbox, 'landed' | 'known'>
  actions: Pick<NodeActions, 'challenge' | 'proveSecond' | 'expireChallenge'>
  /** `DELTA_C` (the proxy's config); default 43,200. */
  deltaC?: () => number
  /** Challenge items without a valid second proof (the watch role); off: only answer challenges and gossip. */
  challenge?: boolean
  challengeLeadBlocks?: number
  /** Second proofs that match no queued item are dropped this many blocks after the node first saw them unmatched. */
  pruneAfterBlocks?: number
  intervalMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): QueueWatcher => {
  const metrics = params.metrics ?? noRelayMetrics
  const lead = params.challengeLeadBlocks ?? CHALLENGE_LEAD_BLOCKS
  const pruneAfter = params.pruneAfterBlocks ?? 28_800
  /** Items this node challenged, and the challenge each `prove_second` answered (by the challenge's height). */
  const challenged = new Set<number>()
  const answered = new Map<number, number>()
  /** Challenges this node expired (by the challenge's height). */
  const expired = new Map<number, number>()
  const unmatchedSince = new Map<string, number>()
  let status: WatchStatus = { watched: 0, challenged: 0, proven: 0 }
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<WatchStatus> | undefined

  const classCut = createClassCutNotice(metrics, params.log)
  /** Every denomination with a queue, the coins of the default class all of them (errata E-92: a watched item in any coin is watched). */
  const denoms = async (): Promise<string[]> => {
    if (!params.chain.queueDenomKinds) return params.chain.denoms()
    const kinds = await params.chain.queueDenomKinds()
    classCut(kinds)
    return kinds.denoms
  }

  const items = async (): Promise<QueueItem[]> => {
    const all: QueueItem[] = []
    for (const denom of await denoms()) {
      let startAfter: number | undefined
      for (let page = 0; page < 100; page++) {
        const batch = await params.chain.queue(denom, startAfter, 100)
        all.push(...batch)
        if (batch.length < 100) break
        // The queue pages in queue order (by `seq`, not by id).
        startAfter = batch[batch.length - 1].seq
      }
    }
    return all
  }

  const run = async (): Promise<WatchStatus> => {
    const height = await params.chain.height()
    const queue = await items()
    const watched = queue.filter(item => item.watch && !item.watch.proven && !item.auditOnly && item.paid === 0n)
    const gate = params.monitor.nodeGate()
    // Errata E-10: the rescue build refuses a challenge and a second proof (expire_challenge it takes): the watch still reads and expires.
    const rescue = isRescueBuild(params.monitor.snapshot())
    let newlyChallenged = 0
    let newlyProven = 0
    for (const item of watched) {
      const watch = item.watch!
      const nullifier = itemNullifier(item)
      let proof = params.store.get(nullifier, watch.piDigest)
      if (proof) params.outbox?.landed(proof)
      if (!proof && params.gossip) {
        // G7 review 1: the pull ends with the first peer's answer that both verifiers accept and that is the item's (an answer that is not
        // does not end it, so a peer answering junk first hides no honest peer's proof).
        let taken: SecondProof | undefined
        await params.gossip.pull(nullifier, watch.piDigest, async answer => {
          const offered = await params.store.offer(answer)
          if (!offered.accepted || offered.proof.piDigest !== watch.piDigest) return false
          taken ??= offered.proof
          return true
        }).catch(() => undefined)
        if (taken) {
          proof = taken
          params.outbox?.known(proof)
          metrics.count('hops.watch.proof_pulled')
        }
      }
      if (proof && watch.challenge && !rescue && answered.get(item.id) !== watch.challenge.at) {
        // Anyone may answer; the node does it for the owner (the bond, if any, goes to the item's recipient).
        answered.set(item.id, watch.challenge.at)
        try {
          await params.actions.proveSecond(item.id, proof)
          newlyProven++
          metrics.count('hops.watch.proven')
        } catch (_error) {
          answered.delete(item.id)
          metrics.count('hops.watch.prove_failed')
        }
        continue
      }
      const deltaC = params.deltaC?.() ?? 43_200
      if (!proof && watch.challenge && height >= watch.challenge.at + deltaC && expired.get(item.id) !== watch.challenge.at && gate.open) {
        expired.set(item.id, watch.challenge.at)
        try {
          await params.actions.expireChallenge(item.id)
          metrics.count('hops.watch.expired')
          params.log?.(`HOPS node: expired the challenge of queue item ${item.id}: no valid second proof within ${deltaC} blocks; the item is audit-only`)
        } catch (_error) {
          expired.delete(item.id)
          metrics.count('hops.watch.expire_failed')
        }
        continue
      }
      if (!proof && !watch.challenge && params.challenge !== false && gate.open && !rescue && !challenged.has(item.id) && height >= item.eligible - lead) {
        challenged.add(item.id)
        try {
          await params.actions.challenge(item.id)
          newlyChallenged++
          metrics.count('hops.watch.challenged')
          params.log?.(`HOPS node: challenged queue item ${item.id}: no valid second proof ${lead} blocks before its eligibility`)
        } catch (_error) {
          challenged.delete(item.id)
          metrics.count('hops.watch.challenge_failed')
        }
      }
    }
    // Proofs that match no queued item go after a while (a proof handed over before its action landed, or for an item paid since).
    const live = new Set(queue.filter(item => item.watch).map(item => `${itemNullifier(item)}#${item.watch!.piDigest}`))
    params.store.prune(proof => {
      const key = `${proof.nullifier}#${proof.piDigest}`
      if (live.has(key)) {
        unmatchedSince.delete(key)
        return true
      }
      const since = unmatchedSince.get(key) ?? height
      unmatchedSince.set(key, since)
      if (height - since < pruneAfter) return true
      unmatchedSince.delete(key)
      return false
    })
    const oldest = queue.reduce<number | undefined>((min, item) => (min === undefined || item.created < min ? item.created : min), undefined)
    status = {
      lastRun: height, watched: watched.length, challenged: status.challenged + newlyChallenged, proven: status.proven + newlyProven,
      ...(oldest !== undefined ? { oldestCreated: oldest } : {}),
    }
    return status
  }

  const tick = (): Promise<WatchStatus> => {
    running ??= run().catch(error => {
      status = { ...status, lastError: error instanceof Error ? error.name : 'error' }
      metrics.count('hops.watch.failed')
      return status
    }).finally(() => { running = undefined })
    return running
  }

  return {
    tick,
    status: () => status,
    start() {
      if (timer) return
      timer = setInterval(() => { tick().catch(() => undefined) }, params.intervalMs ?? 30_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
