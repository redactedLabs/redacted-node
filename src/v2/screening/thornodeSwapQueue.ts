import { QueryClient } from '@cosmjs/stargate'
import { BinaryReader, BinaryWriter } from 'cosmjs-types/binary'

import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { connectCappedComet, FundingSourcesAnswerTooLargeError, FundingSourcesUnavailableError, isSecuredDenom } from './fundingSources'

/**
 * REVIEW2-node H1: the swaps THORNode itself still holds for an account, read from its state at the reading's height (a light node's swap
 * rule, shieldSenders.ts). THORNode takes a secured coin from the account only when a swap of it runs in EndBlock (swap_current.go
 * `SecuredAssetManager().Withdraw`), never at the deposit, and keeps some swaps far longer than the swap rule's window of calls
 * (SENDERS_SWAP_WINDOW_BLOCKS, 28,800 blocks):
 *
 * - a limit swap (`=<`) until it fills, is cancelled or expires: up to StreamingLimitSwapMaxAge, 43,200 blocks by default and a node mimir
 *   value (constants_v1.go, limit_swap_ttl.go);
 * - a streaming swap of one native asset into another (a secured coin into RUNE, a secured coin or a synth): its sub-swaps every `interval`
 *   blocks, `quantity` of them, up to StreamingSwapMaxLengthNative (5,256,000 blocks) in all (manager_adv_swap_queue_current.go
 *   getMaxSwapQuantity; the interval itself is not capped in the advanced queue).
 *
 * An own coin such a swap still holds is not free: when the swap takes it later, a stranger's coin of the same denomination in its place
 * would go back as own on a leaf granted meanwhile. So the rule asks THORNode, at the reading's height, over the same tracing RPC:
 *
 * - `/types.Query/LimitSwaps` with `sender` the account: every open limit swap of the account, whatever its age (THORNode filters by the
 *   swap's sender, `Tx.FromAddress`, which is whose coin the swap takes);
 * - `/types.Query/StreamingSwaps`: every streaming swap (both queues), of which those of a secured coin the account holds are the
 *   account's when THORNode's own record of the swap (`/types.Query/SwapDetails`, its `Tx.FromAddress`) names the account. A swap that entered
 *   the queue inside the window of calls just read, from no call of the account, is not its own (every swap that takes the account's coin
 *   comes from a deposit of its own call, in the block the swap entered the queue); a sender once read is kept in memory (it never changes).
 *
 * REVIEW3-node: that skip holds only where the window's calls were read in full. After a state sync (the Strict box's rolling resync,
 * every BOX_RESYNC_DAYS) the tracing RPC's transaction index starts at its first block, while the own-funds index continues the account's
 * history through its checkpoint: a call below that block is in no answer, and neither is the deposit it made. So the window's start is
 * the later of the two (shieldSenders.ts withQueue), and while the window reaches below the first block (`partial`) the reading also asks
 * `/types.Query/SwapQueue`: every swap THORNode holds at the height, in its regular queue (a market swap waiting, a halted queue's
 * included) and its advanced one, each with its sender. The account's of a coin it holds are held, whatever deposit made them; the senders
 * it names are the ones a lookup would read (querier.go reads both from the same queue items), so a streaming swap it lists costs no lookup.
 *
 * What a queued swap may still take is its deposit less what it has swapped (`State.Deposit - State.In`, in its input coin). Swaps are told
 * apart by inbound and coin: THORNode keys its regular queue by inbound and index, so one inbound may hold two items; one answer's items of
 * one inbound and coin add up, and the same swap from two answers counts once, at the larger rest. Anything this cannot say whole (an
 * answer beyond the bounds, more than SWAP_QUEUE_MAX_LOOKUPS senders to look up) is `unknown`: every secured coin may then still be
 * taken. A failure is unavailable. Never a pass.
 *
 * THORNode's inbound ids (common/tx.go NewTxID) are not all THORChain hashes: an inbound of another chain is listed by its own (`0X` and 64
 * hex characters for an EVM chain, 87 or 88 base58 characters for Solana, case kept). A swap that takes an account's coin comes from a call
 * of the account, a THORChain transaction, but the network-wide lists hold every chain's: such an id is read, never matched to a call.
 *
 * Field numbers: THORNode 3.21.0 proto/thorchain/v1/types (query_limit_swaps.proto, query_streaming_swap.proto,
 * query_swap_details.proto, query_swap_queue.proto, msg_swap.proto) and proto/thorchain/v1/common/common.proto (Tx, Coin, Asset). The decoders are tested on bytes
 * encoded from those files (thornodeSwapQueue.test.ts).
 */

export const THORNODE_LIMIT_SWAPS_PATH = '/types.Query/LimitSwaps'
export const THORNODE_STREAMING_SWAPS_PATH = '/types.Query/StreamingSwaps'
export const THORNODE_SWAP_DETAILS_PATH = '/types.Query/SwapDetails'
/** REVIEW3-node: every swap THORNode holds at a height, both queues (querier.go querySwapQueue, iterSwapQueue). */
export const THORNODE_SWAP_QUEUE_PATH = '/types.Query/SwapQueue'
/** Limit swaps asked per page (THORNode caps a page at its API's MaxPageSize). */
export const SWAP_QUEUE_PAGE = 100
/** An account's open limit swaps read at most (more: `unknown`). */
export const SWAP_QUEUE_MAX_LIMIT_SWAPS = 1_000
/** Streaming swaps one answer may list (more: `unknown`). */
export const SWAP_QUEUE_MAX_STREAMING = 50_000
/** Swaps THORNode's whole queue may list in one answer (more: `unknown`). */
export const SWAP_QUEUE_MAX_QUEUED = 50_000
/** Senders of streaming swaps looked up in one reading, at most (more: `unknown`; a sender read once is no lookup again). */
export const SWAP_QUEUE_MAX_LOOKUPS = 32
/** The largest answer of the queue's queries (the streaming swaps, or the whole queue, of the whole network). */
export const MAX_SWAP_QUEUE_ANSWER_BYTES = 16 * 1_048_576
const MAX_SENDERS = 100_000
/** A tip's list of streaming swaps (and its whole queue) is shared by the readings at that height for this long. */
const STREAMING_TTL_MS = 5_000

/** One swap as THORNode holds it (`MsgSwap`): whose coin it takes, which coin, and how much of it is still to be swapped. */
export type ThornodeSwap = {
  /**
   * THORNode's inbound id (`Tx.ID`): the deposit's transaction hash, `<hash>-<n>` for the n-th deposit of one transaction, in upper case;
   * another chain's inbound as THORNode spells it (inboundIdOf).
   */
  id: string
  /** `Tx.FromAddress`, lower case. */
  from: string
  /** The bank denomination of its one input coin (`btc-btc`); undefined for none, several or one that is no bank coin of the account. */
  denom?: string
  deposit: bigint
  swapped: bigint
  limit: boolean
}

/** One streaming swap as THORNode lists it (`QueryStreamingSwapResponse`). */
export type ThornodeStreamingSwap = { id: string; denom?: string; deposit: bigint; swapped: bigint; initialHeight: number }

/** THORNode's queue at a height, over one tracing RPC (a test seam: production asks THORNode, createThornodeSwapQueries). */
export type ThornodeSwapQueries = {
  limitSwaps(sender: string, height: number, offset: number, limit: number): Promise<{ swaps: ThornodeSwap[]; total: number; hasNext: boolean }>
  streamingSwaps(height: number): Promise<ThornodeStreamingSwap[]>
  /** THORNode's record of the swap of inbound `id` at `height`; undefined when it holds none (`not found in any queue`). */
  swapDetails(id: string, height: number): Promise<ThornodeSwap | undefined>
  /** REVIEW3-node: every swap THORNode holds at `height`, its regular queue and its advanced one (`QuerySwapQueueResponse`). */
  swapQueue(height: number): Promise<ThornodeSwap[]>
}

/** A swap of the account that THORNode still holds, and what of its input coin it may still take. */
export type QueuedSwap = { id: string; denom: string; rest: bigint }

export type SwapQueue = {
  /**
   * The account's swaps THORNode holds at `height` that may still take one of `denoms` (secured coins the account holds), or `unknown`.
   * `window`: the swap rule's window of calls just read in full (from `from` to `height`), and the hashes of every call transaction in it;
   * `partial` (REVIEW3-node): the swap rule's window starts below `from`, where the calls could not be read (the tracing RPC's first block):
   * every swap of the account THORNode holds is then read from its whole queue.
   */
  queued(account: string, height: number, denoms: ReadonlySet<string>, window: SwapWindow): Promise<QueuedSwap[] | 'unknown'>
}

/** The swap rule's window of calls as read (SwapQueue.queued). */
export type SwapWindow = { from: number; txs: ReadonlySet<string>; partial?: boolean }

// --- encoding ---------------------------------------------------------------------------------------------------------------------------

/** `QueryLimitSwapsRequest {string height = 1; uint64 offset = 2; uint64 limit = 3; string sender = 6}`. */
export const encodeLimitSwapsRequest = (sender: string, height: number, offset: number, limit: number): Uint8Array => {
  const writer = new BinaryWriter().uint32(10).string(String(height))
  if (offset > 0) writer.uint32(16).uint64(BigInt(offset))
  return writer.uint32(24).uint64(BigInt(limit)).uint32(50).string(sender).finish()
}
/** `QueryStreamingSwapsRequest {string height = 1}`. */
export const encodeStreamingSwapsRequest = (height: number): Uint8Array => new BinaryWriter().uint32(10).string(String(height)).finish()
/** `QuerySwapQueueRequest {string height = 1}` (REVIEW3-node). */
export const encodeSwapQueueRequest = (height: number): Uint8Array => new BinaryWriter().uint32(10).string(String(height)).finish()
/** `QuerySwapDetailsRequest {string tx_id = 1; string height = 2}`. */
export const encodeSwapDetailsRequest = (id: string, height: number): Uint8Array =>
  new BinaryWriter().uint32(10).string(id).uint32(18).string(String(height)).finish()

const UINT = /^\d{1,78}$/
/** A THORChain inbound: a transaction's hash, `<hash>-<n>` for its n-th deposit (the only form a call of the account makes). */
const ID = /^[0-9A-F]{64}(-[1-9]\d{0,3})?$/
/** Any other inbound THORNode lists (common/tx.go NewTxID): `0X` and 64 hex characters, Solana's base58 (87 or 88), with an index or not. */
const OTHER_ID = /^[0-9A-Za-z]{1,128}(-\d{1,4})?$/
/**
 * REVIEW3-node: an inbound id as THORNode lists it, in the form the swap rule compares: a THORChain one in upper case (THORNode upper-cases
 * every id but Solana's), any other as given. None, or one of no form THORNode has, is no answer.
 */
export const inboundIdOf = (raw: string): string => {
  const upper = raw.toUpperCase()
  if (ID.test(upper)) return upper
  if (!OTHER_ID.test(raw)) throw new FundingSourcesUnavailableError()
  return raw
}
const fields = (bytes: Uint8Array, visit: (field: number, wire: number, reader: BinaryReader) => boolean): void => {
  const reader = new BinaryReader(bytes)
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    if (!visit(tag >>> 3, tag & 7, reader)) reader.skipType(tag & 7)
  }
}
const amountOf = (value: string): bigint => {
  if (value === '') return 0n
  if (!UINT.test(value)) throw new FundingSourcesUnavailableError()
  return BigInt(value)
}

/** `common.Asset {chain = 1; symbol = 2; ticker = 3; synth = 4; trade = 5; secured = 6}`: the bank denomination of a secured asset only. */
const decodeAsset = (bytes: Uint8Array): string | undefined => {
  let chain = ''
  let symbol = ''
  let synth = false
  let trade = false
  let secured = false
  fields(bytes, (field, wire, reader) => {
    if (wire === 2 && field === 1) chain = reader.string()
    else if (wire === 2 && field === 2) symbol = reader.string()
    else if (wire === 0 && field === 4) synth = reader.bool()
    else if (wire === 0 && field === 5) trade = reader.bool()
    else if (wire === 0 && field === 6) secured = reader.bool()
    else return false
    return true
  })
  if (!secured || synth || trade) return undefined
  const denom = `${chain}-${symbol}`.toLowerCase()
  return isSecuredDenom(denom) ? denom : undefined
}

/** `common.Coin {Asset asset = 1; string amount = 2}`. */
const decodeCoin = (bytes: Uint8Array): { denom?: string; amount: bigint } => {
  let denom: string | undefined
  let amount = ''
  fields(bytes, (field, wire, reader) => {
    if (wire === 2 && field === 1) denom = decodeAsset(reader.bytes())
    else if (wire === 2 && field === 2) amount = reader.string()
    else return false
    return true
  })
  return { ...(denom ? { denom } : {}), amount: amountOf(amount) }
}

/** `common.Tx {string id = 1; string from_address = 3; repeated Coin coins = 5}`. */
const decodeTx = (bytes: Uint8Array): { id: string; from: string; coins: Array<{ denom?: string; amount: bigint }> } => {
  let id = ''
  let from = ''
  const coins: Array<{ denom?: string; amount: bigint }> = []
  fields(bytes, (field, wire, reader) => {
    if (wire === 2 && field === 1) id = reader.string()
    else if (wire === 2 && field === 3) from = reader.string()
    else if (wire === 2 && field === 5) {
      if (coins.length >= 16) throw new FundingSourcesUnavailableError()
      coins.push(decodeCoin(reader.bytes()))
    } else return false
    return true
  })
  return { id, from, coins }
}

/** `SwapState {string deposit = 6; string in = 8}`. */
const decodeState = (bytes: Uint8Array): { deposit: bigint; swapped: bigint } => {
  let deposit = ''
  let swapped = ''
  fields(bytes, (field, wire, reader) => {
    if (wire === 2 && field === 6) deposit = reader.string()
    else if (wire === 2 && field === 8) swapped = reader.string()
    else return false
    return true
  })
  return { deposit: amountOf(deposit), swapped: amountOf(swapped) }
}

/** `MsgSwap {common.Tx tx = 1; SwapType swap_type = 11 (limit = 1); SwapState state = 15}`. */
export const decodeMsgSwap = (bytes: Uint8Array): ThornodeSwap => {
  let tx: ReturnType<typeof decodeTx> | undefined
  let state: { deposit: bigint; swapped: bigint } | undefined
  let swapType = 0
  fields(bytes, (field, wire, reader) => {
    if (wire === 2 && field === 1) tx = decodeTx(reader.bytes())
    else if (wire === 0 && field === 11) swapType = reader.int32()
    else if (wire === 2 && field === 15) state = decodeState(reader.bytes())
    else return false
    return true
  })
  if (!tx) throw new FundingSourcesUnavailableError()
  const id = inboundIdOf(tx.id)
  const one = tx.coins.length === 1 ? tx.coins[0] : undefined
  // Before the advanced queue fills its state, the deposit is the input coin itself (manager_adv_swap_queue_current.go AddSwapQueueItem).
  const deposit = state && state.deposit > 0n ? state.deposit : one?.amount ?? 0n
  return { id, from: tx.from.toLowerCase(), ...(one?.denom ? { denom: one.denom } : {}), deposit, swapped: state?.swapped ?? 0n, limit: swapType === 1 }
}

/** Anything malformed is no answer (unavailable); an answer beyond its bound stays that (REVIEW3-node: `unknown`, as the header says). */
const decoding = <T>(decode: () => T): T => {
  try {
    return decode()
  } catch (error) {
    if (error instanceof FundingSourcesAnswerTooLargeError) throw error
    throw new FundingSourcesUnavailableError()
  }
}

/** `QueryLimitSwapsResponse {repeated LimitSwapWithDetails limit_swaps = 1 {MsgSwap swap = 1}; PaginationMeta pagination = 2 {total = 3; has_next = 4}}`. */
export const decodeLimitSwaps = (bytes: Uint8Array): { swaps: ThornodeSwap[]; total: number; hasNext: boolean } => decoding(() => {
  const swaps: ThornodeSwap[] = []
  let total = 0n
  let hasNext = false
  fields(bytes, (field, wire, reader) => {
    if (wire === 2 && field === 1) {
      if (swaps.length >= SWAP_QUEUE_PAGE * 10) throw new FundingSourcesUnavailableError()
      let swap: ThornodeSwap | undefined
      fields(reader.bytes(), (inner, innerWire, innerReader) => {
        if (innerWire !== 2 || inner !== 1) return false
        swap = decodeMsgSwap(innerReader.bytes())
        return true
      })
      if (!swap) throw new FundingSourcesUnavailableError()
      swaps.push(swap)
    } else if (wire === 2 && field === 2) {
      fields(reader.bytes(), (inner, innerWire, innerReader) => {
        if (innerWire === 0 && inner === 3) total = BigInt(innerReader.uint64().toString())
        else if (innerWire === 0 && inner === 4) hasNext = innerReader.bool()
        else return false
        return true
      })
    } else return false
    return true
  })
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new FundingSourcesUnavailableError()
  return { swaps, total: Number(total), hasNext }
})

/**
 * `QueryStreamingSwapsResponse {repeated QueryStreamingSwapResponse streaming_swaps = 1}`, of which `tx_id = 1`, `source_asset = 7`
 * (`BTC-BTC` for a secured coin), `deposit = 10`, `in = 11`, `initial_height = 15`.
 */
export const decodeStreamingSwaps = (bytes: Uint8Array): ThornodeStreamingSwap[] => decoding(() => {
  const swaps: ThornodeStreamingSwap[] = []
  fields(bytes, (field, wire, reader) => {
    if (wire !== 2 || field !== 1) return false
    if (swaps.length >= SWAP_QUEUE_MAX_STREAMING) throw new FundingSourcesAnswerTooLargeError()
    let id = ''
    let source = ''
    let deposit = ''
    let swapped = ''
    let initialHeight = 0n
    fields(reader.bytes(), (inner, innerWire, innerReader) => {
      if (innerWire === 2 && inner === 1) id = innerReader.string()
      else if (innerWire === 2 && inner === 7) source = innerReader.string()
      else if (innerWire === 2 && inner === 10) deposit = innerReader.string()
      else if (innerWire === 2 && inner === 11) swapped = innerReader.string()
      else if (innerWire === 0 && inner === 15) initialHeight = BigInt(innerReader.int64().toString())
      else return false
      return true
    })
    // REVIEW3-node: every chain's streaming swaps, a Solana inbound's id included (it threw before, and so every reading did).
    const inbound = inboundIdOf(id)
    // A secured asset's string is `CHAIN-SYMBOL` (`BTC-BTC`); its bank denomination is the same in lower case.
    const denom = /^[A-Za-z0-9]{1,12}-/.test(source) ? source.toLowerCase() : undefined
    swaps.push({ id: inbound, ...(denom && isSecuredDenom(denom) ? { denom } : {}), deposit: amountOf(deposit), swapped: amountOf(swapped),
      initialHeight: initialHeight > 0n && initialHeight <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(initialHeight) : 0 })
    return true
  })
  return swaps
})

/** `QuerySwapDetailsResponse {MsgSwap swap = 1}`. */
export const decodeSwapDetails = (bytes: Uint8Array): ThornodeSwap | undefined => decoding(() => {
  let swap: ThornodeSwap | undefined
  fields(bytes, (field, wire, reader) => {
    if (wire !== 2 || field !== 1) return false
    swap = decodeMsgSwap(reader.bytes())
    return true
  })
  return swap
})

/** `QuerySwapQueueResponse {repeated MsgSwap swap_queue = 1}` (REVIEW3-node): every swap THORNode holds, both queues. */
export const decodeSwapQueue = (bytes: Uint8Array): ThornodeSwap[] => decoding(() => {
  const swaps: ThornodeSwap[] = []
  fields(bytes, (field, wire, reader) => {
    if (wire !== 2 || field !== 1) return false
    if (swaps.length >= SWAP_QUEUE_MAX_QUEUED) throw new FundingSourcesAnswerTooLargeError()
    swaps.push(decodeMsgSwap(reader.bytes()))
    return true
  })
  return swaps
})

/** THORNode's answer that it holds no swap of that inbound (querier.go querySwapDetails). */
export const isSwapNotFound = (error: unknown): boolean => error instanceof Error && /not found in any queue/i.test(error.message)

/**
 * THORNode's queue over a tracing RPC (a CometBFT RPC of a THORNode): `abci_query` at the reading's height, every answer size-capped as it
 * streams in and timed out (fundingSources.ts connectCappedComet), connected on first use and again after a failure. `chainId`: the network
 * the RPC must serve. The answer's height must be the one asked.
 */
export const createThornodeSwapQueries = (config: { rpc: string; chainId?: string; timeoutMs?: number }): ThornodeSwapQueries => {
  const timeoutMs = config.timeoutMs ?? 8_000
  let pending: Promise<QueryClient> | undefined
  const open = (): Promise<QueryClient> => {
    pending ??= (async () => {
      const comet = await connectCappedComet(config.rpc, { maxBytes: MAX_SWAP_QUEUE_ANSWER_BYTES, timeoutMs: timeoutMs + 2_000 })
      if (config.chainId !== undefined && (await comet.status()).nodeInfo.network !== config.chainId) {
        throw new FundingSourcesUnavailableError('The tracing RPC serves another network', 'read')
      }
      return new QueryClient(comet)
    })().catch(error => { pending = undefined; throw error })
    return pending
  }
  const ask = async (path: string, request: Uint8Array, height: number): Promise<Uint8Array> => {
    if (!Number.isSafeInteger(height) || height < 1) throw new FundingSourcesUnavailableError()
    const response = await (await open()).queryAbci(path, request, height)
    if (response.height !== height) throw new FundingSourcesUnavailableError()
    return response.value
  }
  return {
    limitSwaps: async (sender, height, offset, limit) =>
      decodeLimitSwaps(await ask(THORNODE_LIMIT_SWAPS_PATH, encodeLimitSwapsRequest(sender, height, offset, limit), height)),
    streamingSwaps: async height => decodeStreamingSwaps(await ask(THORNODE_STREAMING_SWAPS_PATH, encodeStreamingSwapsRequest(height), height)),
    async swapDetails(id, height) {
      try {
        return decodeSwapDetails(await ask(THORNODE_SWAP_DETAILS_PATH, encodeSwapDetailsRequest(id, height), height))
      } catch (error) {
        if (isSwapNotFound(error)) return undefined
        throw error
      }
    },
    swapQueue: async height => decodeSwapQueue(await ask(THORNODE_SWAP_QUEUE_PATH, encodeSwapQueueRequest(height), height)),
  }
}

/** The bounded in-memory map of the senders read (an id's sender never changes). */
const senderCache = () => {
  const senders = new Map<string, string>()
  return {
    get: (id: string) => senders.get(id),
    set(id: string, from: string) {
      if (senders.size >= MAX_SENDERS) {
        for (const key of [...senders.keys()].slice(0, MAX_SENDERS / 2)) senders.delete(key)
      }
      senders.set(id, from)
    },
  }
}

/** One answer's list at a height, shared by the readings at that height for STREAMING_TTL_MS (a failure is not kept). */
const sharedAt = <T>(load: (height: number) => Promise<T>, clock: () => number) => {
  let current: { height: number; at: number; list: Promise<T> } | undefined
  return (height: number): Promise<T> => {
    if (!current || current.height !== height || clock() - current.at > STREAMING_TTL_MS) {
      const list = load(height)
      list.catch(() => { if (current?.list === list) current = undefined })
      current = { height, at: clock(), list }
    }
    return current.list
  }
}

/** REVIEW3-node: a swap of one answer, told apart by inbound and coin; one answer's items of one inbound and coin add up. */
const keyOf = (id: string, denom: string): string => `${id}#${denom}`
const add = (into: Map<string, QueuedSwap>, id: string, denom: string, rest: bigint): void => {
  const known = into.get(keyOf(id, denom))
  into.set(keyOf(id, denom), { id, denom, rest: (known?.rest ?? 0n) + rest })
}

/** The account's swaps THORNode still holds (header), over `queries`. */
export const createSwapQueue = (config: {
  queries: ThornodeSwapQueries
  metrics?: V2RelayMetrics
  maxLookups?: number
  maxLimitSwaps?: number
  clock?: () => number
}): SwapQueue => {
  const metrics = config.metrics ?? noRelayMetrics
  const count = (name: string) => metrics.count(`screening.senders.swap_queue.${name}`)
  const maxLookups = config.maxLookups ?? SWAP_QUEUE_MAX_LOOKUPS
  const maxLimitSwaps = config.maxLimitSwaps ?? SWAP_QUEUE_MAX_LIMIT_SWAPS
  const clock = config.clock ?? Date.now
  const senders = senderCache()
  const streamingAt = sharedAt(height => config.queries.streamingSwaps(height), clock)
  const queueAt = sharedAt(height => config.queries.swapQueue(height), clock)
  const restOf = (deposit: bigint, swapped: bigint) => (deposit > swapped ? deposit - swapped : 0n)
  const read = async (owner: string, height: number, denoms: ReadonlySet<string>, window: SwapWindow): Promise<QueuedSwap[] | 'unknown'> => {
    if (!denoms.size) return []
    // The account's limit swaps, every age: THORNode filters them by sender.
    const limits = new Map<string, QueuedSwap>()
    const limitIds = new Set<string>()
    let offset = 0
    for (;;) {
      const page = await config.queries.limitSwaps(owner, height, offset, SWAP_QUEUE_PAGE)
      if (!Number.isSafeInteger(page.total) || page.total < 0 || page.swaps.length > SWAP_QUEUE_PAGE) throw new FundingSourcesUnavailableError()
      if (page.total > maxLimitSwaps) {
        count('too_many_limit_swaps')
        return 'unknown'
      }
      for (const swap of page.swaps) {
        if (swap.from !== owner || !swap.limit) throw new FundingSourcesUnavailableError()
        limitIds.add(swap.id)
        const rest = restOf(swap.deposit, swap.swapped)
        if (!swap.denom || !denoms.has(swap.denom) || rest === 0n) continue
        add(limits, swap.id, swap.denom, rest)
      }
      offset += page.swaps.length
      if (!page.hasNext) break
      if (!page.swaps.length || offset > maxLimitSwaps) throw new FundingSourcesUnavailableError()
    }
    // REVIEW3-node: where the window's calls could not be read from its start, every swap of the account THORNode holds, from its whole
    // queue (a market swap a halted queue keeps included), and the sender of every swap it lists (one inbound named with two: none).
    const queued = new Map<string, QueuedSwap>()
    const queueFrom = new Map<string, string | null>()
    if (window.partial) {
      count('whole_queue')
      for (const swap of await queueAt(height)) {
        const known = queueFrom.get(swap.id)
        queueFrom.set(swap.id, known === undefined || known === swap.from ? swap.from : null)
        const rest = restOf(swap.deposit, swap.swapped)
        if (swap.from !== owner || !swap.denom || !denoms.has(swap.denom) || rest === 0n) continue
        add(queued, swap.id, swap.denom, rest)
      }
    }
    // Streaming swaps of a coin it holds: the account's where THORNode's record names it.
    const streams = new Map<string, QueuedSwap>()
    let lookups = 0
    for (const swap of await streamingAt(height)) {
      const rest = restOf(swap.deposit, swap.swapped)
      if (!swap.denom || !denoms.has(swap.denom) || rest === 0n) continue
      // Entered the queue inside the window just read in full, from no call of the account: another account's.
      if (swap.initialHeight >= window.from && swap.initialHeight <= height && !window.txs.has(swap.id.split('-')[0])) continue
      // One of the account's limit swaps is the account's; one the whole queue lists is whose it names there.
      let from = limitIds.has(swap.id) ? owner : queueFrom.get(swap.id) ?? senders.get(swap.id)
      if (from === undefined) {
        if (++lookups > maxLookups) {
          count('too_many_lookups')
          return 'unknown'
        }
        const record = await config.queries.swapDetails(swap.id, height)
        // THORNode holds no swap of it any more (or holds it under another index, a module's own swap): nothing of the account's.
        if (!record || record.id !== swap.id) continue
        from = record.from
      }
      senders.set(swap.id, from)
      if (from === owner) add(streams, swap.id, swap.denom, rest)
    }
    // The same swap from two answers counts once, at the larger rest.
    const found = new Map<string, QueuedSwap>()
    for (const answer of [limits, streams, queued]) {
      for (const [key, swap] of answer) {
        const known = found.get(key)
        if (!known || swap.rest > known.rest) found.set(key, swap)
      }
    }
    if (found.size) count('held')
    return [...found.values()]
  }
  return {
    async queued(account, height, denoms, window) {
      try {
        return await read(account.toLowerCase(), height, denoms, window)
      } catch (error) {
        // An answer beyond its bound says nothing whole: every secured coin may still be taken.
        if (!(error instanceof FundingSourcesAnswerTooLargeError)) throw error
        count('answer_too_large')
        return 'unknown'
      }
    },
  }
}

/** A queue that holds nothing (tests, and the K node's paths that read no swap rule). */
export const emptySwapQueue: SwapQueue = { queued: async () => [] }
