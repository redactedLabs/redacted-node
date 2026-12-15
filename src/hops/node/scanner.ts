import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { fromBase64, isRecord } from '../primitives/bytes'
import { ParsedExecuteMsg, parseExecuteMsg, VERIFIER_SCHEMAS } from '../protocol/messages'
import { DEFAULT_SECOND_VK_IDS } from '../protocol/proofs'
import { tagged } from '../protocol/schema'
import { OpeningRecord, openingOf } from './openings'
import { ProofVerifier, VerifierUnavailableError } from './verifiers'

/**
 * Watch duty 1 and 3 (spec §8.5): every user proof that lands on chain is verified again with the **independent**
 * verifier. With verification receipts (errata E-20, E-20a) every user proof lands in the stark verifier's
 * `verify { vk_id, public_inputs, proof, consumer }`: the first proofs of ZK actions (and so of every queued item) and the
 * second proofs before `prove_second`. The proxy consumes a receipt only for the key it selects and the public inputs it
 * builds itself, so the scanner re-verifies exactly what the verifier accepted, whoever sent it and in whichever block the
 * action follows. A proof the contract verifier accepted and the independent one rejects is a disagreement: the operators
 * are alerted (a fixed log line with the public transaction hash) and the node votes Alarm (`onDisagreement`).
 *
 * It also watches proof-free exits (finding G-5): an honest note exits once, since its nullifier is then spent, so a
 * second accepted `exit_reveal` of the same note index means an opening whose `nk` the note does not bind. The proxy binds
 * `nk` to `a` since freeze 3 v1.2; this is the node's second line. It alerts and votes Alarm the same way, and its relay
 * refuses another exit of that note. It knows only the exits it scanned (from its start, and back to the oldest queued item).
 */
export type ChainMessage = { sender: string; contract: string; msg: unknown }
export type ChainTx = { hash: string; height: number; code: number; messages: ChainMessage[] }
/** Kept for readers of earlier code: a transaction as the scanner reads it. */
export type ProxyTx = ChainTx

export interface ChainTxSource {
  latestHeight(): Promise<number>
  /**
   * The first block the RPC holds (`earliest_block_height` of its status): a node started from a state sync has no transactions
   * before it and answers a search there with nothing, without an error. Optional; without it every height counts as readable.
   */
  earliestHeight?(): Promise<number>
  /**
   * The successful and failed transactions of one block that executed any of `contracts` (the proxy and its verifiers),
   * with their decoded messages to those contracts.
   */
  txs(height: number, contracts: readonly string[]): Promise<ChainTx[]>
}

export type Disagreement = { height: number; txHash: string; variant: string; kind: 'first_proof' | 'second_proof' | 'double_exit'; noteIndex?: number }

export type ChainScanner = {
  /** Scans up to `maxBlocksPerTick` new blocks. */
  tick(): Promise<{ scanned: number; verified: number }>
  /** Also scan back to this height (the oldest queued item's creation height, watch duty 3). */
  backfillFrom(height: number): void
  /** Whether this node saw an accepted `exit_reveal` of the note at this tree index. */
  exited(index: number): boolean
  status(): { nextHeight?: number; verified: number; disagreements: number; skipped: number; backfill?: number; historyFrom?: number; belowHistory?: number }
  start(): void
  stop(): void
}

const parseVerifierMsg = tagged(VERIFIER_SCHEMAS)

export const createChainScanner = (params: {
  txs: ChainTxSource
  /** The proxy (its `exit_reveal`s) and the stark verifiers whose `verify` for it is re-verified (`config`: the current one and a scheduled switch's). */
  contracts(): { proxy: string; verifiers: readonly string[] }
  /** The proxy's second-proof keys: a `verify` under one of them is a second proof. */
  secondVkIds?: () => readonly number[]
  independent: ProofVerifier
  onDisagreement(disagreement: Disagreement): Promise<void> | void
  /**
   * Errata E-66 (12): every owner opening an accepted proxy message publishes (`openings.ts`), with an id unique per transaction and
   * message, and every block read (`onScanned(height)` once all its transactions were handled): the openings feed's index.
   */
  onOpening?(record: OpeningRecord, id: string): void
  /** A block was read whole (never one below the RPC's history, `earliestHeight`: its answer proves nothing). */
  onScanned?(height: number): void
  /** After each tick (the openings index writes what it learned). */
  afterTick?(): void
  /** The first height to scan (default: the latest at the first tick). */
  startHeight?: number
  /**
   * Errata E-66 (12): what to read back once, at the first tick, below the first height this run scans (inclusive ranges): the openings
   * index's gaps from the proxy's instantiation height (all of it on a new index, only the time the node was down on a kept one).
   */
  backfillRanges?(start: number): Array<[number, number]>
  maxBlocksPerTick?: number
  intervalMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): ChainScanner => {
  const metrics = params.metrics ?? noRelayMetrics
  const maxBlocks = params.maxBlocksPerTick ?? 50
  let next = params.startHeight
  // Backfills, oldest request first: each reads [next, to) once. `planned` holds what this run read or queued below its first forward
  // height (`start`), so a later request reads only what nothing covers yet: each height once. Requests before the first tick wait for it.
  const backfills: Array<{ next: number; to: number }> = []
  let planned: Array<[number, number]> = []
  let start: number | undefined
  const requested: number[] = []
  let rangesRequested = false
  // The RPC's history (read when a backfill needs it) and the blocks below it this run did not count as read.
  let historyFrom: number | undefined
  let belowHistory = 0
  let warnedHistory = false
  let verified = 0
  let disagreements = 0
  let skipped = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<{ scanned: number; verified: number }> | undefined
  /** Note index → the transaction that exited it (bounded; exits are rare). */
  const exits = new Map<number, string>()
  const MAX_EXITS = 1_000_000

  const disagree = async (event: Disagreement) => {
    disagreements++
    metrics.count(`hops.scanner.${event.kind}`)
    await params.onDisagreement(event)
  }

  const scanBlock = async (height: number): Promise<number> => {
    const { proxy, verifiers } = params.contracts()
    let count = 0
    for (const tx of await params.txs.txs(height, [proxy, ...verifiers])) {
      if (tx.code !== 0) continue
      for (const raw of tx.messages) {
        if (verifiers.includes(raw.contract)) {
          // A proof the stark verifier accepted for this proxy: the independent verifier must accept it too.
          let body: Record<string, unknown>
          try {
            body = parseVerifierMsg(raw.msg, 'verifier').verify as Record<string, unknown>
          } catch (_error) {
            skipped++
            continue
          }
          if (!isRecord(body) || body.consumer !== proxy) continue
          const vkId = body.vk_id as number
          let valid: boolean
          try {
            valid = await params.independent.verify(vkId, fromBase64(body.public_inputs as string), fromBase64(body.proof as string))
          } catch (error) {
            if (error instanceof VerifierUnavailableError) throw error
            skipped++
            continue
          }
          count++
          verified++
          if (!valid) {
            const second = (params.secondVkIds?.() ?? DEFAULT_SECOND_VK_IDS).includes(vkId)
            await disagree({ height, txHash: tx.hash, variant: 'verify', kind: second ? 'second_proof' : 'first_proof' })
          }
          continue
        }
        if (raw.contract !== proxy) continue
        let message: ParsedExecuteMsg
        try {
          message = parseExecuteMsg(raw.msg)
        } catch (_error) {
          // Not a message this software reads (a DAO message, or a schema it does not know yet): nothing to check here.
          skipped++
          metrics.count('hops.scanner.unreadable')
          continue
        }
        const opening = openingOf(message)
        if (opening) params.onOpening?.({ ...opening, height }, `${tx.hash}:${tx.messages.indexOf(raw)}`)
        if (message.variant !== 'exit_reveal') continue
        for (const note of message.body.notes as Array<{ index: number }>) {
          const first = exits.get(note.index)
          if (first === undefined) {
            if (exits.size < MAX_EXITS) exits.set(note.index, tx.hash)
          } else if (first !== tx.hash) {
            await disagree({ height, txHash: tx.hash, variant: message.variant, kind: 'double_exit', noteIndex: note.index })
          }
        }
      }
    }
    if (historyFrom === undefined || height >= historyFrom) params.onScanned?.(height)
    else {
      belowHistory++
      metrics.count('hops.scanner.below_history')
      if (!warnedHistory) {
        warnedHistory = true
        params.log?.(`HOPS node: the chain scanner reads back below block ${historyFrom}, where the RPC's history starts; those blocks are not counted as read, so the openings feed stays incomplete until an index that covers them is restored`)
      }
    }
    return count
  }

  /** Queues the parts of `[from, to]` (inclusive) that nothing this run covers yet. */
  const plan = (from: number, to: number) => {
    let cursor = Math.max(1, from)
    const last = Math.min(to, start! - 1)
    for (const [low, high] of planned) {
      if (cursor > last) break
      if (high < cursor) continue
      if (low > cursor) backfills.push({ next: cursor, to: Math.min(low - 1, last) + 1 })
      cursor = Math.max(cursor, high + 1)
    }
    if (cursor <= last) backfills.push({ next: cursor, to: last + 1 })
    if (Math.max(1, from) <= last) {
      const merged: Array<[number, number]> = []
      for (const [low, high] of [...planned, [Math.max(1, from), last] as [number, number]].sort((x, y) => x[0] - y[0])) {
        const top = merged[merged.length - 1]
        if (top && low <= top[1] + 1) top[1] = Math.max(top[1], high)
        else merged.push([low, high])
      }
      planned = merged
    }
  }

  const backfillFrom = (height: number) => {
    if (start === undefined) requested.push(height)
    else plan(height, start - 1)
  }

  const run = async () => {
    const latest = await params.txs.latestHeight()
    if (next === undefined) next = latest
    if (start === undefined) {
      start = next
      for (const height of requested.splice(0)) plan(height, start - 1)
    }
    if (!rangesRequested) {
      rangesRequested = true
      for (const [from, to] of params.backfillRanges?.(start) ?? []) plan(from, to)
    }
    let scanned = 0
    let checked = 0
    // New blocks first, then the backfill (the oldest queued items' heights), each bounded per tick.
    while (next <= latest && scanned < maxBlocks) {
      checked += await scanBlock(next)
      next++
      scanned++
    }
    if (backfills.length > 0 && scanned < maxBlocks && params.txs.earliestHeight) historyFrom = await params.txs.earliestHeight()
    while (backfills.length > 0 && scanned < maxBlocks) {
      const fill = backfills[0]
      while (fill.next < fill.to && scanned < maxBlocks) {
        checked += await scanBlock(fill.next)
        fill.next++
        scanned++
      }
      if (fill.next >= fill.to) backfills.shift()
    }
    params.afterTick?.()
    return { scanned, verified: checked }
  }

  const tick = () => {
    running ??= run().finally(() => { running = undefined })
    return running
  }

  return {
    tick,
    // Only heights below the first scanned one, and below every earlier backfill, need a backfill: each height is read once.
    backfillFrom,
    exited: index => exits.has(index),
    status: () => ({
      ...(next !== undefined ? { nextHeight: next } : {}), verified, disagreements, skipped,
      ...(backfills.length ? { backfill: backfills.reduce((total, fill) => total + fill.to - fill.next, 0) } : {}),
      ...(historyFrom !== undefined ? { historyFrom } : {}), ...(belowHistory ? { belowHistory } : {}),
    }),
    start() {
      if (timer) return
      timer = setInterval(() => { tick().catch(() => metrics.count('hops.scanner.failed')) }, params.intervalMs ?? 6_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}

/** The alert of a disagreement: fixed text, the public transaction hash, nothing else. */
export const disagreementLine = (event: Disagreement): string => event.kind === 'double_exit'
  ? `HOPS node ALERT: the contract accepted a second exit of note ${event.noteIndex} (tx ${event.txHash}, height ${event.height}): an opening whose nk the note does not bind (G-5); voting Alarm`
  : `HOPS node ALERT: the contract accepted a ${event.kind === 'first_proof' ? 'user proof' : 'second proof'} (${event.variant}, tx ${event.txHash}, height ${event.height}) that the independent verifier rejects; voting Alarm`
