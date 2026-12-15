import { isAccountAddress } from '../../v2/node/contract'
import { isHex32, isRecord } from '../primitives/bytes'
import { HttpAnswer } from './attest'
import { DEFAULT_DENOM_CLASS, HopsChain, validNativeDenom } from './chain'
import { OPENINGS_MAX_LIMIT, OpeningsIndex } from './openings'

/**
 * Bulk feeds (spec §8.3 `GET /feed/{kind}?from=&limit=`, privacy rules N2 and 09 §6.2): pages of the proxy's public
 * records, the same for every client and cacheable, so that nobody ever asks a node about one note, account or address.
 * Clients read user-specific data only from these and match locally (§6.7, §9.3 C5).
 *
 * Every page is read at one pinned height and names it; a client that pages passes that `height` to every next page (one
 * consistent state, as today's recovery reads). `from` is the exclusive cursor of the previous page's `next`. A height
 * outside the window this node serves is 409; a pinned page is immutable and cached as such.
 */
export const FEED_PIN_WINDOW_BLOCKS = 600
const FEED_PIN_AHEAD_BLOCKS = 5

type Cursor = 'u64' | 'address' | 'hex32'
type FeedSpec = {
  /** The proxy query of one page. */
  query(from: string | undefined, limit: number, denom: string | undefined): Record<string, unknown>
  /** The records of an answer, and each record's cursor. */
  records(answer: unknown): unknown[]
  cursor(record: unknown): string | number | undefined
  cursorType: Cursor
  maxLimit: number
  needsDenom?: boolean
}

const listOf = (key: string) => (answer: unknown): unknown[] => {
  if (!isRecord(answer) || !Array.isArray(answer[key])) throw new Error('Invalid feed answer')
  return answer[key] as unknown[]
}
const field = (...path: string[]) => (record: unknown): string | number | undefined => {
  let current: unknown = record
  for (const key of path) current = isRecord(current) ? current[key] : undefined
  return typeof current === 'string' || typeof current === 'number' ? current : undefined
}
const u64From = (from: string | undefined) => (from === undefined ? null : Number(from))

export const FEEDS: Readonly<Record<string, FeedSpec>> = {
  notes: { query: (from, limit) => ({ notes: { start_after: u64From(from), limit } }), records: listOf('notes'), cursor: field('index'), cursorType: 'u64', maxLimit: 200 },
  nullifiers: { query: (from, limit) => ({ nullifiers: { start_after: u64From(from), limit } }), records: listOf('nullifiers'), cursor: field('record', 'sequence'), cursorType: 'u64', maxLimit: 500 },
  deposits: { query: (from, limit) => ({ pending_deposits: { start_after: u64From(from), limit } }), records: listOf('pending'), cursor: field('id'), cursorType: 'u64', maxLimit: 100 },
  accounts: { query: (from, limit) => ({ accounts: { start_after: from ?? null, limit } }), records: listOf('accounts'), cursor: field('address'), cursorType: 'address', maxLimit: 100 },
  headers: { query: (from, limit) => ({ headers: { start_after: from ?? null, limit } }), records: listOf('headers'), cursor: field('tau'), cursorType: 'hex32', maxLimit: 100 },
  slow: { query: (from, limit) => ({ slows: { start_after: from ?? null, limit } }), records: listOf('requests'), cursor: field('nf'), cursorType: 'hex32', maxLimit: 100 },
  queue: { query: (from, limit, denom) => ({ queue: { denom, start_after: u64From(from), limit } }), records: listOf('items'), cursor: (record: unknown) => field('seq')(record) ?? field('id')(record), cursorType: 'u64', maxLimit: 100, needsDenom: true },
  roots: { query: (from, limit) => ({ roots: { start_after: u64From(from), limit } }), records: listOf('roots'), cursor: field('sequence'), cursorType: 'u64', maxLimit: 100 },
}
/** `balances`: every registered Spending account's bank balances at the page's height (09 §6.2's "balances of all accounts"). */
const BALANCES_MAX_LIMIT = 50
/**
 * `queues`: the queue of every denomination the proxy lists (and RUNE) in one read, so a client never reads 40 `queue?denom=` pages
 * a sync (one per listed coin, the node's per-client limit) and never names a denomination (privacy rule N2: the request is the same
 * for every client). The records are the proxy's `queue` items, by denomination (sorted) and then queue order; `denoms` names the
 * denominations covered; `from` is the offset of the next record (the list at a pinned height never changes).
 */
export const QUEUES_MAX_LIMIT = 500
/** The proxy's `queue` page size the node reads with. */
const QUEUE_PAGE = 100
/** The most queue pages one denomination is read for (100,000 items). */
const QUEUE_MAX_PAGES = 1_000

const parseQuery = (kind: string, query: Record<string, unknown>) => {
  const allowed = ['from', 'limit', 'height', ...(kind === 'queue' ? ['denom'] : [])]
  if (Object.keys(query).some(key => !allowed.includes(key))) return undefined
  const spec = kind === 'balances' ? { cursorType: 'address' as Cursor, maxLimit: BALANCES_MAX_LIMIT }
    : kind === 'openings' ? { cursorType: 'u64' as Cursor, maxLimit: OPENINGS_MAX_LIMIT }
    : kind === 'queues' ? { cursorType: 'u64' as Cursor, maxLimit: QUEUES_MAX_LIMIT } : FEEDS[kind]
  if (!spec) return undefined
  const { from, limit, height, denom } = query
  if (from !== undefined && (typeof from !== 'string' || !(spec.cursorType === 'u64' ? /^(0|[1-9]\d{0,15})$/.test(from)
    : spec.cursorType === 'hex32' ? isHex32(from) : isAccountAddress(from, from.split('1')[0])))) return undefined
  if (limit !== undefined && (typeof limit !== 'string' || !/^[1-9]\d{0,3}$/.test(limit) || Number(limit) > spec.maxLimit)) return undefined
  if (height !== undefined && (typeof height !== 'string' || !/^[1-9]\d{0,15}$/.test(height))) return undefined
  if (kind === 'queue' && (typeof denom !== 'string' || !validNativeDenom(denom))) return undefined
  return {
    from: from as string | undefined, limit: limit === undefined ? spec.maxLimit : Number(limit),
    height: height === undefined ? undefined : Number(height), denom: denom as string | undefined,
  }
}

export type FeedReader = {
  read(kind: string, query: Record<string, unknown>): Promise<HttpAnswer>
  /**
   * FINISH-FIX P4/P5: a height the chain is known to have reached (the block a relay of this node was confirmed in). The feed's height
   * never goes below it, nor below any height read before: a client that saw its message confirmed at it never reads an older page next.
   */
  observe(height: number): void
}

export const createFeedReader = (params: {
  chain: Pick<HopsChain, 'height' | 'queryAt' | 'balancesAt' | 'queueDenomsAt'>
  /** Errata E-66 (12): the index of published owner openings (a watch node with `HOPS_OPENINGS_FROM_HEIGHT`); without it 404. */
  openings?: OpeningsIndex
  cacheTtlMs?: number
  maxCacheEntries?: number
  clock?: () => number
}): FeedReader => {
  const clock = params.clock ?? Date.now
  const ttl = params.cacheTtlMs ?? 2_000
  const maxEntries = params.maxCacheEntries ?? 1_024
  const cache = new Map<string, { expires: number; value: Promise<HttpAnswer> }>()
  /**
   * The chain's height as last read (`at`), raised by every higher height seen since (FINISH-FIX P4/P5: a read that answers lower, from a
   * backend that lags or a reply that comes back after a newer one, and a relay's confirmation at a higher block). It never goes back.
   */
  let latest: { height: number; at?: number } | undefined
  let refreshing: Promise<number> | undefined
  const raise = (height: number, at?: number) => {
    if (!Number.isSafeInteger(height) || height <= 0) return
    // A height seen before the first read of the chain has no `at`: the next request still reads the chain.
    const when = at ?? latest?.at
    latest = { height: Math.max(latest?.height ?? 0, height), ...(when !== undefined ? { at: when } : {}) }
  }
  /** The `queues` list of a few recent heights (every page of a pinned read is cut from the same list). */
  const queuesAt = new Map<number, Promise<{ denoms: string[]; records: unknown[] }>>()

  const readQueues = async (height: number): Promise<{ denoms: string[]; records: unknown[] }> => {
    // Errata E-84: with the default class listed, the class denominations the proxy holds have queues of their own (chain.ts queueDenomsOf).
    const listed = params.chain.queueDenomsAt ? await params.chain.queueDenomsAt(height) : listOf('denoms')(await params.chain.queryAt({ denoms: {} }, height))
      .map(entry => field('config', 'denom')(entry)).filter((denom): denom is string => typeof denom === 'string' && denom.length > 0 && denom !== DEFAULT_DENOM_CLASS)
    const denoms = [...new Set([...listed, 'rune'])].sort()
    const records: unknown[] = []
    for (const denom of denoms) {
      let from: string | undefined
      for (let page = 0; ; page++) {
        if (page >= QUEUE_MAX_PAGES) throw new Error('queue too long')
        const items = FEEDS.queue.records(await params.chain.queryAt(FEEDS.queue.query(from, QUEUE_PAGE, denom), height))
        records.push(...items)
        const last = items.length ? FEEDS.queue.cursor(items[items.length - 1]) : undefined
        if (items.length < QUEUE_PAGE || last === undefined) break
        from = String(last)
      }
    }
    return { denoms, records }
  }
  const queuesList = (height: number) => {
    let list = queuesAt.get(height)
    if (!list) {
      list = readQueues(height)
      list.catch(() => queuesAt.delete(height))
      queuesAt.set(height, list)
      while (queuesAt.size > 8) queuesAt.delete(queuesAt.keys().next().value as number)
    }
    return list
  }

  const latestHeight = async () => {
    if (latest?.at !== undefined && clock() - latest.at < ttl) return latest.height
    // One read of the chain at a time: every request waiting on it gets the same height.
    refreshing ??= params.chain.height().then(height => {
      raise(height, clock())
      return latest!.height
    }).finally(() => { refreshing = undefined })
    return refreshing
  }

  const load = async (kind: string, parsed: NonNullable<ReturnType<typeof parseQuery>>, height: number): Promise<HttpAnswer> => {
    if (kind === 'openings') {
      // never cached while incomplete (below); once complete through `height`, a page at it is immutable like the others
      const { records, next } = params.openings!.page(parsed.from === undefined ? undefined : Number(parsed.from), parsed.limit, height)
      return { status: 200, body: { kind, height, records, next } }
    }
    if (kind === 'queues') {
      const { denoms, records: all } = await queuesList(height)
      const start = parsed.from === undefined ? 0 : Number(parsed.from)
      const records = all.slice(start, start + parsed.limit)
      const end = start + records.length
      return { status: 200, body: { kind, height, denoms, records, next: end < all.length ? String(end) : null } }
    }
    if (kind === 'balances') {
      const page = listOf('accounts')(await params.chain.queryAt({ accounts: { start_after: parsed.from ?? null, limit: parsed.limit } }, height))
      const records = await Promise.all(page.map(async entry => {
        const address = field('address')(entry) as string
        const balances = await params.chain.balancesAt(address, height)
        return { address, balances: [...balances.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([denom, amount]) => ({ denom, amount: amount.toString() })) }
      }))
      return { status: 200, body: { kind, height, records, next: records.length === parsed.limit ? records[records.length - 1].address : null } }
    }
    const spec = FEEDS[kind]
    const records = spec.records(await params.chain.queryAt(spec.query(parsed.from, parsed.limit, parsed.denom), height))
    const last = records.length ? spec.cursor(records[records.length - 1]) : undefined
    return { status: 200, body: { kind, height, records, next: records.length === parsed.limit && last !== undefined ? String(last) : null } }
  }

  return {
    observe: height => raise(height),
    async read(kind, query) {
      const parsed = parseQuery(kind, query)
      if (!parsed) return { status: 400, body: { error: 'Invalid feed request', code: 'INVALID_REQUEST' } }
      let height: number
      try {
        const now = await latestHeight()
        height = parsed.height ?? now
        if (height < now - FEED_PIN_WINDOW_BLOCKS || height > now + FEED_PIN_AHEAD_BLOCKS) {
          return { status: 409, body: { error: 'This height is outside the window this node serves. Start again without a height.', code: 'FEED_HEIGHT_UNAVAILABLE' } }
        }
      } catch (_error) {
        return { status: 503, body: { error: 'This node cannot read the chain right now.', code: 'FEED_UNAVAILABLE' }, retryAfter: 10 }
      }
      if (kind === 'openings' && !params.openings?.completeAt(height)) {
        // errata E-66 (12): an incomplete index is never served (a client takes this as "no feed" and the union of its C5 pair)
        return { status: 404, body: { error: 'This node does not serve a complete openings feed at this height.', code: 'FEED_INCOMPLETE' } }
      }
      const key = `${kind}|${parsed.from ?? ''}|${parsed.limit}|${parsed.denom ?? ''}|${height}`
      const cached = cache.get(key)
      if (cached && cached.expires > clock()) return cached.value
      const value = load(kind, parsed, height).catch((): HttpAnswer => {
        cache.delete(key)
        return { status: 503, body: { error: 'This node cannot read the chain right now.', code: 'FEED_UNAVAILABLE' }, retryAfter: 10 }
      })
      // A page at a pinned height never changes: it stays as long as the cache keeps it.
      cache.set(key, { expires: clock() + (parsed.height !== undefined ? 60 * ttl : ttl), value })
      while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string)
      return value
    },
  }
}

export const FEED_KINDS = [...Object.keys(FEEDS), 'balances', 'openings', 'queues']
