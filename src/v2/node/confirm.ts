import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'

import { applyTransportTimeout } from '../relayer'
import { NodeChainReader, nodeChainReaderFromClient, NodeReadTimeoutError } from './chain'

/**
 * The node's reads that REDACTED_RPC alone must not decide (audit), repeated on the
 * independent read failovers: `REDACTED_RELAYER_READ_FAILOVER_RPCS` entries that are
 * https on another host than REDACTED_RPC (endpoints.ts `independentFailovers`).
 * Each connects on first use and must serve REDACTED_CHAIN_ID (checked once, like
 * the relayer's failovers); a failed connection is tried again on a later read.
 * Without any, `configured` is 0 and the node says so (GET /node).
 */
export type ChainConfirmer = {
  readonly configured: number
  /**
   * Strict screening as the first failover that answers reports it (node mimir
   * `strict_screening` or `deposit_status.strict_screening`); undefined when
   * none answers. With `requireNodeQueries` (the pinned K-network build), a
   * failover that lacks those queries has not answered.
   */
  strictScreening(requireNodeQueries: boolean): Promise<boolean | undefined>
  /**
   * The latest heights of the failovers that answer in time (none answering:
   * empty), read at most every HEIGHTS_TTL_MS (attestations may ask many times
   * a second; a height that old is well within the attestation's tolerance).
   */
  heights(): Promise<number[]>
  /**
   * D12c: whether `root` was a known root of the proxy at exactly `height`, as
   * the first failover that answers reports it (a pinned read: a failover that
   * has not reached `height`, or answers from another one, has not answered);
   * undefined when none answers. An own-funds attestation is signed only when
   * one of them agrees with REDACTED_RPC (node/knownRoot.ts).
   */
  knownRoot(root: string, height: number): Promise<boolean | undefined>
}

/** How long one reading of the failovers' heights is shared. */
export const HEIGHTS_TTL_MS = 2_000

type Target = { url: string; reader?: NodeChainReader; pending?: Promise<NodeChainReader | undefined>; disabled?: boolean }

const withTimeout = async <T>(pending: Promise<T>, milliseconds: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new NodeReadTimeoutError()), milliseconds) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export const createChainConfirmer = (config: {
  urls: string[]
  chainId: string
  proxyContract: string
  prefix?: string
  /** Per read (8 s). */
  timeoutMs?: number
  /** Test seam: a connected client per URL (production: CosmWasmClient with a transport timeout). */
  connect?: (url: string) => Promise<Pick<CosmWasmClient, 'queryContractSmart' | 'getHeight' | 'getChainId'>>
  log?: (line: string) => void
  clock?: () => number
}): ChainConfirmer => {
  const clock = config.clock ?? Date.now
  let lastHeights: { at: number; value: Promise<number[]> } | undefined
  const timeoutMs = config.timeoutMs ?? 8_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) throw new Error('Invalid node read timeout')
  const log = config.log ?? (line => console.warn(line))
  const connect = config.connect ?? (async (url: string) => {
    const client = await CosmWasmClient.connect(url)
    applyTransportTimeout(client, timeoutMs + 5_000)
    return client
  })
  const targets: Target[] = [...new Set(config.urls)].map(url => ({ url }))
  let mismatchLogged = false
  const readerOf = (target: Target): Promise<NodeChainReader | undefined> => {
    if (target.reader) return Promise.resolve(target.reader)
    if (target.disabled) return Promise.resolve(undefined)
    target.pending ??= (async () => {
      const client = await withTimeout(connect(target.url), timeoutMs)
      // The same chain as the node, checked once before first use.
      if (await withTimeout(client.getChainId(), timeoutMs) !== config.chainId) {
        target.disabled = true
        if (!mismatchLogged) {
          mismatchLogged = true
          log('Relayer node: a read failover serves a different chain and confirms nothing')
        }
        return undefined
      }
      target.reader = nodeChainReaderFromClient(client, { proxyContract: config.proxyContract, prefix: config.prefix, timeoutMs })
      return target.reader
    })().catch(() => undefined).finally(() => { target.pending = undefined })
    return target.pending
  }
  return {
    configured: targets.length,
    async strictScreening(requireNodeQueries) {
      for (const target of targets) {
        const reader = await readerOf(target)
        if (!reader) continue
        try {
          const [mimir, depositStatus] = await withTimeout(Promise.all([reader.mimir(), reader.depositStatus()]), timeoutMs * 2)
          if (requireNodeQueries && (mimir === undefined || depositStatus === undefined)) continue
          return depositStatus?.strict_screening === true || mimir?.strict_screening === 1
        } catch (_error) {
          continue
        }
      }
      return undefined
    },
    async knownRoot(root, height) {
      for (const target of targets) {
        const reader = await readerOf(target)
        if (!reader?.knownRootAt) continue
        try {
          // The reader retries a transient failure once, within its own bound per attempt.
          return await withTimeout(reader.knownRootAt(root, height), timeoutMs * 2 + 1_000)
        } catch (_error) {
          continue
        }
      }
      return undefined
    },
    heights() {
      const now = clock()
      if (lastHeights && now - lastHeights.at < HEIGHTS_TTL_MS) return lastHeights.value
      const value = Promise.all(targets.map(async target => {
        const reader = await readerOf(target)
        if (!reader) return undefined
        return withTimeout(reader.height(), timeoutMs).catch(() => undefined)
      })).then(answers => answers.filter((height): height is number => Number.isSafeInteger(height) && Number(height) >= 1))
      lastHeights = { at: now, value }
      return value
    },
  }
}
