/**
 * `collect --follow`: streams blocks and writes the period ledger (ledger.ts) live, one file per period, plus `seeds.jsonl` with the block
 * hash of every period's seed height `S = E + 28,900`. Deterministic: two collectors with the same chain produce byte-identical files.
 * Resumable: `progress.json` names the next height and the period file's length; a crash between the two writes is cut back on restart.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, truncateSync, appendFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { actionRef, Coin, feeOfMessage, isChainAddress, jcs, periodOf, periodRange, PeriodParams, seedHeight, sortCoins, TIMELINE } from './format'
import {
  CallRecord, HeadRecord, LedgerRecord, operatorFor, PRICE_EVERY_BLOCKS, PriceRecord, recordLine, SNAPSHOT_EVERY_BLOCKS, SnapshotNode, SnapshotRecord,
} from './ledger'
import { Deployment, fromBase64, isRecord, sha256, toHex } from './nodePrimitives'
import { decodeExecuteContract, MSG_EXECUTE_CONTRACT, txMessages } from './protobuf'
import type { ListedCoin, Registry } from './registry'
import { deploymentOfRegistry } from './registry'

export type ChainBlock = { height: number; hash: string; txs: Uint8Array[]; codes: number[] }
export type Pool = { asset: string; balance_rune: string; balance_asset: string }

/** What the collector reads from the chain. `HttpChainSource` reads CometBFT RPC and the THORNode LCD; tests use a fixed chain. */
export interface ChainSource {
  latestHeight(): Promise<number>
  block(height: number): Promise<ChainBlock>
  /** The proxy's node registry at `height`: operator, hot `attest_vk`, linked relayers. */
  nodes(height: number): Promise<SnapshotNode[]>
  /** The proxy's reward params `fee_share_bps` at `height`. */
  feeShareBps(height: number): Promise<number>
  pools(height: number): Promise<Pool[]>
}

const VARIANTS = new Set(['account_call', 'agent_execute'])

/** The ledger's call records of one block: every proxy `account_call` / `agent_execute`, in transaction and message order. */
export const blockCalls = (deployment: Deployment, block: ChainBlock, resolve: (signer: string) => string | null): CallRecord[] => {
  // Fail closed: a transaction without its result is never "landed" (code 0) by default.
  if (block.codes.length !== block.txs.length || !block.codes.every(code => Number.isSafeInteger(code) && code >= 0)) {
    throw new Error(`block ${block.height}: ${block.txs.length} transactions but ${block.codes.length} results`)
  }
  const calls: CallRecord[] = []
  block.txs.forEach((raw, tx) => {
    let messages: Array<{ typeUrl: string; value: Uint8Array }>
    try {
      messages = txMessages(raw)
    } catch {
      return
    }
    const txHash = toHex(sha256(raw)).toUpperCase()
    messages.forEach((message, msg) => {
      if (message.typeUrl !== MSG_EXECUTE_CONTRACT) return
      let execute: ReturnType<typeof decodeExecuteContract>
      let parsed: unknown
      try {
        execute = decodeExecuteContract(message.value)
        if (execute.contract !== deployment.proxy) return
        parsed = JSON.parse(Buffer.from(execute.msg).toString('utf8'))
      } catch {
        return
      }
      if (!isRecord(parsed) || Object.keys(parsed).length !== 1) return
      const variant = Object.keys(parsed)[0]
      const body = parsed[variant]
      if (!VARIANTS.has(variant) || !isRecord(body) || typeof body.signature !== 'string' || !Number.isSafeInteger(body.expiry_height)) return
      if (!isChainAddress(execute.sender)) return
      let signature: Uint8Array
      try {
        signature = fromBase64(body.signature)
      } catch {
        return
      }
      const fee = feeOfMessage(body)
      calls.push({
        t: 'call', height: block.height, tx, msg, tx_hash: txHash, code: block.codes[tx], signer: execute.sender, operator: resolve(execute.sender),
        variant: variant as CallRecord['variant'], action_ref: toHex(actionRef(deployment, variant, signature)), expiry_height: body.expiry_height as number,
        fee: fee ? { policy_version: fee.policy_version, bps: fee.bps, coins: sortCoins(fee.coins) } : null,
      })
    })
  })
  return calls
}

const snapshotOf = async (source: ChainSource, height: number): Promise<SnapshotRecord> => {
  const nodes = (await source.nodes(height)).map(node => ({ ...node, relayers: [...node.relayers].sort() })).sort((a, b) => (a.operator < b.operator ? -1 : 1))
  return { t: 'snapshot', height, fee_share_bps: await source.feeShareBps(height), nodes }
}

const priceOf = async (source: ChainSource, height: number, listed: readonly ListedCoin[]): Promise<PriceRecord | undefined> => {
  const wanted = listed.filter(coin => coin.pool)
  if (wanted.length === 0) return undefined
  const pools = await source.pools(height)
  const prices = wanted.flatMap(coin => {
    const pool = pools.find(candidate => candidate.asset === coin.pool)
    return pool ? [{ denom: coin.denom, rune: BigInt(pool.balance_rune).toString(), asset: BigInt(pool.balance_asset).toString() }] : []
  })
  return { t: 'price', height, prices }
}

export type CollectOptions = {
  registry: Registry
  source: ChainSource
  outDir: string
  /** First height (default: the start of the period of the first height asked for, else of the chain's latest height). */
  from?: number
  /** Last height to collect (inclusive); without it and without `follow`, the chain's latest height. */
  to?: number
  follow?: boolean
  pollMs?: number
  /** Stop flag for `--follow` (tests and signals). */
  shouldStop?: () => boolean
  log?: (line: string) => void
  sleep?: (ms: number) => Promise<void>
}

type Progress = { next_height: number; period: number; file_bytes: number }

export const periodFile = (outDir: string, period: number): string => join(outDir, `period-${String(period).padStart(6, '0')}.jsonl`)

/** Runs the collector until `to`, the chain's head (without `follow`) or `shouldStop()`; returns the next height to collect. */
export const collect = async (options: CollectOptions): Promise<number> => {
  const { registry, source, outDir } = options
  const periods: PeriodParams = registry.periods
  const deployment = deploymentOfRegistry(registry)
  const log = options.log ?? (() => undefined)
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  mkdirSync(outDir, { recursive: true })
  const progressPath = join(outDir, 'progress.json')
  const seedsPath = join(outDir, 'seeds.jsonl')
  let height: number
  if (existsSync(progressPath)) {
    const progress = JSON.parse(readFileSync(progressPath, 'utf8')) as Progress
    const file = periodFile(outDir, progress.period)
    if (existsSync(file) && statSync(file).size > progress.file_bytes) truncateSync(file, progress.file_bytes)
    height = progress.next_height
  } else {
    const start = options.from ?? (await source.latestHeight())
    height = options.from ?? periodRange(Math.max(0, periodOf(start, periods)), periods).from
  }
  let snapshots: SnapshotRecord[] = []
  const loadSnapshots = (period: number) => {
    const file = periodFile(outDir, period)
    snapshots = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as LedgerRecord)
      .filter((record): record is SnapshotRecord => record.t === 'snapshot') : []
  }
  if (height >= periods.genesis_height) loadSnapshots(periodOf(height, periods))
  for (;;) {
    if (options.shouldStop?.()) return height
    if (options.to !== undefined && height > options.to) return height
    const latest = await source.latestHeight()
    if (height > latest) {
      if (!options.follow) return height
      await sleep(options.pollMs ?? 3_000)
      continue
    }
    const block = await source.block(height)
    if (block.height !== height) throw new Error(`the chain answered block ${block.height} for ${height}`)
    if (block.codes.length !== block.txs.length) throw new Error(`block ${height}: ${block.txs.length} transactions but ${block.codes.length} results`)
    if (height < periods.genesis_height) {
      height++
      continue
    }
    const period = periodOf(height, periods)
    const range = periodRange(period, periods)
    const file = periodFile(outDir, period)
    const lines: LedgerRecord[] = []
    if (!existsSync(file) || statSync(file).size === 0) {
      snapshots = []
      const head: HeadRecord = {
        t: 'head', v: 1, deployment: registry.deployment, periods, period, from_height: range.from, end_height: range.end, listed_coins: registry.listed_coins,
      }
      lines.push(head)
      if (height > range.from) lines.push({ t: 'gap', from_height: range.from, to_height: height - 1 })
    }
    const since = height - range.from
    if (since % SNAPSHOT_EVERY_BLOCKS === 0 || snapshots.length === 0) {
      const snapshot = await snapshotOf(source, height)
      snapshots.push(snapshot)
      lines.push(snapshot)
    }
    if (since % PRICE_EVERY_BLOCKS === 0) {
      const price = await priceOf(source, height, registry.listed_coins)
      if (price) lines.push(price)
    }
    let calls = blockCalls(deployment, block, signer => operatorFor(snapshots, signer, height))
    if (calls.some(call => call.operator === null) && snapshots[snapshots.length - 1].height !== height) {
      // A signer no snapshot lists (a node that joined since): take one now, so the record names its operator.
      const snapshot = await snapshotOf(source, height)
      snapshots.push(snapshot)
      lines.push(snapshot)
      calls = blockCalls(deployment, block, signer => operatorFor(snapshots, signer, height))
    }
    lines.push(...calls)
    if (height === range.end - 1) {
      if (snapshots[snapshots.length - 1].height !== height) {
        const snapshot = await snapshotOf(source, height)
        snapshots.push(snapshot)
        lines.push(snapshot)
      }
      const existing = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(line => line.includes('"t":"call"')).length : 0
      lines.push({ t: 'tail', end_height: range.end, calls: existing + calls.length })
    }
    appendFileSync(file, lines.map(recordLine).join(''))
    const seeded = seedPeriodAt(height, periods)
    if (seeded !== undefined && !(existsSync(seedsPath) && seedFromFile(readFileSync(seedsPath, 'utf8'), seeded) !== undefined)) {
      appendFileSync(seedsPath, `${jcs({ period: seeded, height, hash: block.hash.toLowerCase() })}\n`)
    }
    const next = height + 1
    const nextPeriod = periodOf(next, periods)
    const nextFile = periodFile(outDir, nextPeriod)
    const progress: Progress = { next_height: next, period: nextPeriod, file_bytes: existsSync(nextFile) ? statSync(nextFile).size : 0 }
    writeFileSync(`${progressPath}.tmp`, JSON.stringify(progress))
    renameSync(`${progressPath}.tmp`, progressPath)
    if (nextPeriod !== period) {
      log(`period ${period} complete: ${file}`)
      loadSnapshots(nextPeriod)
    }
    height = next
  }
}

/** The period whose seed height `S = E + 28,900` is `height`, if any. */
export const seedPeriodAt = (height: number, periods: PeriodParams): number | undefined => {
  const end = height - TIMELINE.seedOffset
  if (end < periods.genesis_height + periods.blocks || (end - periods.genesis_height) % periods.blocks !== 0) return undefined
  const period = (end - periods.genesis_height) / periods.blocks - 1
  return seedHeight(period, periods) === height ? period : undefined
}

/** The seed of a period from `seeds.jsonl` (the block hash at S), or undefined while S has not been collected. */
export const seedFromFile = (text: string, period: number): string | undefined => {
  for (const line of text.split('\n').filter(Boolean)) {
    const record = JSON.parse(line) as { period: number; height: number; hash: string }
    if (record.period === period) return record.hash
  }
  return undefined
}

// ------------------------------------------------------------------------------------------------------------- HTTP

const fetchJson = async (url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<unknown> => {
  const response = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`${response.status} from ${new URL(url).host}`)
  return response.json()
}

/** CometBFT RPC for blocks and results; the THORNode LCD for the proxy's smart queries (at a height) and the pools. */
export class HttpChainSource implements ChainSource {
  constructor(private readonly rpc: string, private readonly lcd: string, private readonly proxy: string, private readonly timeoutMs = 15_000) {}

  private rpcResult = async (path: string): Promise<Record<string, unknown>> => {
    const body = await fetchJson(`${this.rpc.replace(/\/$/, '')}${path}`, this.timeoutMs)
    if (!isRecord(body) || !isRecord(body.result)) throw new Error(`no result from ${path}`)
    return body.result
  }

  private smart = async (query: unknown, height: number): Promise<Record<string, unknown>> => {
    const encoded = Buffer.from(JSON.stringify(query)).toString('base64')
    const body = await fetchJson(`${this.lcd.replace(/\/$/, '')}/cosmwasm/wasm/v1/contract/${this.proxy}/smart/${encodeURIComponent(encoded)}`, this.timeoutMs,
      { 'x-cosmos-block-height': String(height) })
    if (!isRecord(body) || !isRecord(body.data)) throw new Error('no data from the proxy query')
    return body.data
  }

  async latestHeight(): Promise<number> {
    const result = await this.rpcResult('/status')
    const sync = result.sync_info as Record<string, unknown>
    return Number(sync.latest_block_height)
  }

  async block(height: number): Promise<ChainBlock> {
    const block = await this.rpcResult(`/block?height=${height}`)
    const results = await this.rpcResult(`/block_results?height=${height}`)
    const data = (block.block as Record<string, unknown>).data as Record<string, unknown>
    const txs = ((data.txs as string[] | null) ?? []).map(tx => fromBase64(tx))
    const txResults = ((results.txs_results as Array<Record<string, unknown>> | null) ?? [])
    return {
      height: Number(((block.block as Record<string, unknown>).header as Record<string, unknown>).height),
      hash: String((block.block_id as Record<string, unknown>).hash),
      txs,
      // `code` is omitted (0) on success in CometBFT's JSON; a missing or short `txs_results` is caught by the collector (fail closed).
      codes: txResults.map(result => Number(result.code ?? 0)),
    }
  }

  async nodes(height: number): Promise<SnapshotNode[]> {
    const out: SnapshotNode[] = []
    let startAfter: string | null = null
    for (;;) {
      const data = await this.smart({ nodes: { start_after: startAfter, limit: 30 } }, height)
      const nodes = (data.nodes as Array<Record<string, unknown>>) ?? []
      for (const node of nodes) {
        out.push({
          operator: String(node.operator), attest_vk: String(node.attest_vk),
          relayers: ((node.relayers as Array<{ address: string; linked: boolean }>) ?? []).filter(relayer => relayer.linked).map(relayer => relayer.address),
        })
      }
      if (nodes.length < 30) return out
      startAfter = String(nodes[nodes.length - 1].operator)
    }
  }

  async feeShareBps(height: number): Promise<number> {
    const data = await this.smart({ node_reward_pool: {} }, height)
    return Number((data.params as Record<string, unknown>).fee_share_bps)
  }

  async pools(height: number): Promise<Pool[]> {
    const body = await fetchJson(`${this.lcd.replace(/\/$/, '')}/thorchain/pools?height=${height}`, this.timeoutMs)
    return Array.isArray(body) ? (body as Pool[]) : []
  }
}

export type { Coin }
