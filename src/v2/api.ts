import { RequestHandler, Response, Router } from 'express'

import { CLIENT_PRUNE_INTERVAL_MS, createClientKeys, requestAddress } from './clientKeys'
import { assertContiguousPage, V2ChainSource, V2NoteRecord, V2NullifierRecord, V2Tree } from './types'

type Clock = () => number
type CacheEntry = { expiresAt: number; value: Promise<unknown> }
const MAX_CACHE_ENTRIES = 1_024
const MAX_RATE_LIMIT_CLIENTS = 10_000
/**
 * How far behind the latest height a client may pin its reads (about an hour
 * of blocks): a recovery pages at the height of the `/tree` answer it started
 * from. REDACTED_RPC must keep state that long (a pruned height is a 502: start
 * again from `/tree`).
 */
export const RECOVERY_PIN_WINDOW_BLOCKS = 600
/** Heights a little ahead of this node's latest reading (another backend of the RPC may be ahead). */
const RECOVERY_PIN_AHEAD_BLOCKS = 5

/** A request this router refuses as such (400); anything else is the chain's side (502). */
class RecoveryRequestError extends Error {}
/** A pinned height outside the window this node serves. */
class RecoveryHeightError extends Error {}

const parseIndex = (value: unknown): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new RecoveryRequestError('Invalid start_after')
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) throw new RecoveryRequestError('Invalid start_after')
  return parsed
}

const parseLimit = (value: unknown): number => {
  if (value === undefined) return 200
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new RecoveryRequestError('Invalid limit')
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) throw new RecoveryRequestError('Invalid limit')
  return parsed
}

const parseHeight = (value: unknown): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) throw new RecoveryRequestError('Invalid height')
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) throw new RecoveryRequestError('Invalid height')
  return parsed
}

/**
 * Recovery reads of the proxy's public history (legacy mode only):
 *
 * - `GET /deployment`: the configured chain id and proxy.
 * - `GET /tree[?height=H]`: the tree at one pinned height, with that `height`.
 * - `GET /notes?start_after&limit[&height=H]`, `GET /nullifiers?…`: a page read
 *   at the pinned height (the latest one without `height`), with that `height`,
 *   checked against the tree at the same height: it starts right after
 *   `start_after`, has no gap, stays below the tree's count and is empty only
 *   at the end (502 otherwise). A client that pages from one `/tree` answer
 *   passes its `height` to every page: one consistent state. A height outside
 *   the window this node serves is 409 `RECOVERY_HEIGHT_UNAVAILABLE`.
 *
 * Every answer is REDACTED_RPC's, unproven: `/tree` is not an independently
 * verified root, and no root commits to the nullifier list. Without `source`
 * (K mode) only `/deployment` is served: the K client never calls the others
 * and reads the contract through two independent LCDs itself.
 */
export const createV2RecoveryRouter = (params: {
  /** The pinned chain reads; absent in K mode (only `/deployment`). */
  source?: V2ChainSource
  chainId: string
  proxyContract: string
  /** Per client (IPv4 address or IPv6 /64). */
  requestsPerMinute: number
  /** All recovery requests together (default ten clients' worth, at most 10,000). */
  globalRequestsPerMinute?: number
  cacheTtlMs: number
  clock?: Clock
}): Router => {
  const globalRequestsPerMinute = params.globalRequestsPerMinute ?? Math.min(MAX_RATE_LIMIT_CLIENTS, params.requestsPerMinute * 10)
  if (!Number.isInteger(params.requestsPerMinute) || params.requestsPerMinute < 1 ||
      !Number.isInteger(globalRequestsPerMinute) || globalRequestsPerMinute < params.requestsPerMinute ||
      globalRequestsPerMinute > MAX_RATE_LIMIT_CLIENTS) {
    throw new Error('Invalid recovery request limit')
  }
  if (!Number.isInteger(params.cacheTtlMs) || params.cacheTtlMs < 1 || params.cacheTtlMs > 60_000) {
    throw new Error('Invalid recovery cache TTL')
  }
  const router = Router()
  const clock = params.clock ?? Date.now
  // A client is known only by a keyed hash of its address bucket (clientKeys.ts);
  // Map order is the order of last admission.
  const clientKeys = createClientKeys({ clock })
  const requestsByClient = new Map<string, number[]>()
  const all: number[] = []
  const cache = new Map<string, CacheEntry>()
  /** Drops what left the one-minute window: nothing about a client outlives it by more than the interval. */
  const prune = (cutoff: number) => {
    while (all.length && all[0] <= cutoff) all.shift()
    for (const [key, times] of requestsByClient) {
      if (times[times.length - 1] <= cutoff) requestsByClient.delete(key)
      else break
    }
  }
  const pruneTimer = setInterval(() => prune(clock() - 60_000), CLIENT_PRUNE_INTERVAL_MS)
  pruneTimer.unref?.()
  const cached = async <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const now = clock()
    const current = cache.get(key)
    if (current && current.expiresAt > now) return current.value as Promise<T>
    if (current) cache.delete(key)

    let value: Promise<T>
    value = load().catch(error => {
      if (cache.get(key)?.value === value) cache.delete(key)
      throw error
    })
    cache.set(key, { expiresAt: now + params.cacheTtlMs, value })
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
    return value
  }

  // Scoped to the recovery routes: the relay router shares the mount and
  // keeps its own limits, so relay and metadata calls never spend this budget.
  // Per client, and in total: every cache miss is a smart query against REDACTED_RPC,
  // which also carries the node's signing and broadcasts.
  const limit: RequestHandler = (req, res, next) => {
    const now = clock()
    const cutoff = now - 60_000
    prune(cutoff)
    const key = clientKeys.of(requestAddress(req))
    const recent = (requestsByClient.get(key) ?? []).filter(timestamp => timestamp > cutoff)
    // A full table refuses a new client instead of forgetting another one's count.
    if (recent.length >= params.requestsPerMinute || all.length >= globalRequestsPerMinute ||
        (!requestsByClient.has(key) && requestsByClient.size >= MAX_RATE_LIMIT_CLIENTS)) {
      res.setHeader('Retry-After', '60')
      res.status(429).send({ error: 'Recovery API is busy' })
      return
    }
    recent.push(now)
    all.push(now)
    requestsByClient.delete(key)
    requestsByClient.set(key, recent)
    next()
  }

  router.get('/deployment', limit, (_req, res) => {
    res.send({ version: 2, chain_id: params.chainId, proxy_contract: params.proxyContract })
  })

  const source = params.source
  if (!source) return router

  /** The latest committed height, shared for the cache window: the default pin. */
  const latestHeight = () => cached('height', async () => {
    const height = await source.height()
    if (!Number.isSafeInteger(height) || height < 1) throw new Error('Invalid chain height')
    return height
  })
  const pinnedHeight = async (requested: number | undefined): Promise<number> => {
    const latest = await latestHeight()
    if (requested === undefined) return latest
    if (requested < latest - RECOVERY_PIN_WINDOW_BLOCKS || requested > latest + RECOVERY_PIN_AHEAD_BLOCKS) {
      throw new RecoveryHeightError()
    }
    return requested
  }
  const treeAt = (height: number): Promise<V2Tree> => cached(`tree:${height}`, () => source.tree(height))
  const failed = (res: Response, error: unknown) => {
    if (error instanceof RecoveryRequestError) {
      res.status(400).send({ error: error.message })
    } else if (error instanceof RecoveryHeightError) {
      res.status(409).send({
        error: 'This height is outside the window this node serves. Start again from /tree.',
        code: 'RECOVERY_HEIGHT_UNAVAILABLE',
      })
    } else {
      res.status(502).send({ error: 'Unable to query Redacted contract' })
    }
  }

  router.get('/tree', limit, async (req, res) => {
    try {
      const requested = parseHeight(req.query.height)
      const height = await pinnedHeight(requested)
      res.send({ ...await treeAt(height), height })
    } catch (error) {
      failed(res, error)
    }
  })

  router.get('/notes', limit, async (req, res) => {
    try {
      const startAfter = parseIndex(req.query.start_after)
      const pageLimit = parseLimit(req.query.limit)
      const height = await pinnedHeight(parseHeight(req.query.height))
      // Checked before it is cached: a page that is not the contract's answer at its height is never served.
      const notes = await cached(`notes:${height}:${startAfter ?? ''}:${pageLimit}`, async (): Promise<V2NoteRecord[]> => {
        const [tree, page] = await Promise.all([treeAt(height), source.notes(height, startAfter, pageLimit)])
        assertContiguousPage(page.map(note => note.index), startAfter, pageLimit, tree.next_index)
        return page
      })
      res.send({ notes, height })
    } catch (error) {
      failed(res, error)
    }
  })

  router.get('/nullifiers', limit, async (req, res) => {
    try {
      const startAfter = parseIndex(req.query.start_after)
      const pageLimit = parseLimit(req.query.limit)
      const height = await pinnedHeight(parseHeight(req.query.height))
      const nullifiers = await cached(`nullifiers:${height}:${startAfter ?? ''}:${pageLimit}`,
        async (): Promise<V2NullifierRecord[]> => {
          const [tree, page] = await Promise.all([treeAt(height), source.nullifiers(height, startAfter, pageLimit)])
          assertContiguousPage(page.map(record => record.index), startAfter, pageLimit, tree.next_nullifier_index)
          return page
        })
      res.send({ nullifiers, height })
    } catch (error) {
      failed(res, error)
    }
  })

  return router
}
