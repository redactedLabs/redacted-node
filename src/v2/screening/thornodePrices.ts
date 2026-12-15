import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { fromHex, fromUtf8, toHex, toUtf8 } from '@cosmjs/encoding'
import { QueryClient } from '@cosmjs/stargate'
import { BinaryReader, BinaryWriter } from 'cosmjs-types/binary'
import {
  QueryCodesRequest, QueryCodesResponse, QueryContractInfoRequest, QueryContractInfoResponse, QueryContractsByCodeRequest, QueryContractsByCodeResponse,
  QueryContractsByCreatorRequest, QueryContractsByCreatorResponse, QueryRawContractStateRequest, QueryRawContractStateResponse, QuerySmartContractStateRequest,
  QuerySmartContractStateResponse,
} from 'cosmjs-types/cosmwasm/wasm/v1/query'

import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import {
  connectCappedComet, FundingSourcesUnavailableError, MIN_POOL_RUNE_DEPTH, poolOfDenom, PriceRange, PriceReference, Rational,
} from './fundingSources'
import { PRICE_BUCKET_BLOCKS } from './ownFunds'

/**
 * The reference price of own-funds returns on a light node (index mode `none` with a tracing RPC: no Midgard; `GET /node`
 * `index.own_funds: "thornode"`), read from THORNode itself. The owner's rule of 2026-10-07: own money always returns at once, and
 * only foreign money waits or is checked; a THORChain swap's output is own only up to the market value of its own input (ownFunds.ts,
 * `draw` with THORCHAIN_TOLERANCE_BPS), as on a full node, so that value a third party moves through a pool into the account's own swap
 * is not counted as the account's own.
 *
 * The same semantics as the full node's Midgard reference (fundingSources.ts createPoolPrices): RUNE per base unit of the asset, RUNE
 * itself 1, a range from two samples of the pool's depths, each of which must show the pool `Available` with at least
 * MIN_POOL_RUNE_DEPTH on its RUNE side (and an asset side at all), or the denomination is unpriced: what it would have priced is
 * foreign, and the return waits. The samples are taken by height, in buckets of PRICE_BUCKET_BLOCKS (600 blocks, about an hour):
 *
 * - the pool at the last height of the bucket before the payout's bucket, and
 * - the pool at the last height of the payout's bucket, or, while that bucket is not over, at the chain's latest height (a tip sample:
 *   it is never cached for the bucket nor recorded, since the bucket's end is still to come). The latest height whose state THORNode
 *   surely holds is the one below the tip its status names: CometBFT stores a block before the application has committed its state, so
 *   a query at the tip itself can come too early (seen on the local chain: `own_funds.prices.miss` at the tip).
 *
 * The accounting values what the account holds or put in at the lower end and what it receives at the higher one, so a single sample
 * someone pushed (a pool moved for one block at a bucket's end) only widens the range: it can make a return wait, never make one pass.
 *
 * Where the depths come from. THORNode's query service, over the same tracing RPC (no new URL): CometBFT's `abci_query` at the
 * sample's height with the gRPC path `/types.Query/Pools` (THORNode's `QueryPoolsRequest {string height = 1}`, answered by
 * `QueryPoolsResponse {repeated QueryPoolResponse pools = 1}`, of which this reads `asset = 1`, `status = 3`, `balance_asset = 7` and
 * `balance_rune = 8`: proto/thorchain/v1/types/query_pool.proto of THORNode 3.20.3, checked against its REST answer
 * `/thorchain/pools?height=` on the local chain). The answer's height must be the one asked.
 *
 * THORNode keeps the state of only its recent heights (about 10,000 with the usual pruning, some 17 hours), and a reading reaches back
 * to the sub-wallet's creation. So the node records, under REDACTED_SCREENING_STATE_DIR, each completed bucket end's depths of all
 * Available pools: one `Pools` query per bucket (`createPoolRecorder`), in a small append-only file of JSON lines, each with a checksum
 * of its own, written and synced line by line, kept for RECORD_RETENTION_BLOCKS (400 days) and rewritten whole (to a temporary file,
 * synced, then renamed over it) only to drop what expired or what a crash left torn. At start it backfills the bucket ends still inside
 * THORNode's window. A sample is read from the recordings first and from THORNode's history second (and then recorded); a sample
 * neither has is a miss, and the payout it would price waits.
 *
 * A light node with two tracing RPCs (`own_funds_rpc: "agreeing"`) has one such reference per RPC, each with its own recordings, and
 * takes the widest range both give (agreeingSources.ts combinePriceReferences): either one missing is unpriced.
 *
 * Counters (`own_funds.prices.*`): `hit` (a bucket end from the recordings), `history` (one read from THORNode's history), `tip` (a tip
 * sample read), `miss` (a sample neither has, or the chain's tip could not be read), `pruned` (THORNode no longer holds that height),
 * `recorded` (a bucket end written), `corrupt` (a recorded line that did not read back, dropped), `marks_dropped` (a recorded line
 * whose marks did not read back, kept as unmarked), `record_failed` (a line that could not be written; the sample is kept in memory).
 */

/** The gRPC path of THORNode's `Pools` query (package `types`, service `Query`). */
export const THORNODE_POOLS_PATH = '/types.Query/Pools'
/** How long the recordings are kept: 400 days of 14,400 blocks. */
export const RECORD_RETENTION_BLOCKS = 400 * 14_400
/** Recorded bucket ends kept at most (the retention, and some room). */
export const MAX_RECORDS = Math.ceil(RECORD_RETENTION_BLOCKS / PRICE_BUCKET_BLOCKS) + 48
/**
 * FU-N9 (FINAL-GAP R3): bucket ends older than the retention kept at most (some 100 days of bucket ends) in the old recordings
 * (`oldRecorder`): an archive answer older than 400 days was never recorded, so a backfilled account with more than MAX_PRICE_LOOKUPS
 * cross-coin payouts beyond it was read again from the archive at every reading, the same 64 first, and the rest stayed unpriced for good.
 * Recorded, each reading prices up to 64 more, and the account's old payouts are all priced after a few readings. Kept by count (the
 * lowest heights go first), never by age.
 */
export const MAX_OLD_RECORDS = 2_400
/** Bucket ends looked at, back from the latest one, at start and on each check (two days: THORNode's window is much less). */
export const MAX_BACKFILL_BUCKETS = 48
/** FINAL-GAP KI-N1: bucket ends recorded with a FIN read that did not answer, read again in one check at most. */
export const MAX_FIN_REREADS_PER_CHECK = 4
/** How often the recorder looks for a completed bucket end. */
export const RECORD_CHECK_MS = 60_000
/** Pools one answer may list (THORNode lists a few dozen). */
const MAX_POOLS = 1_000
/** The largest `Pools` answer accepted (a few dozen pools are some tens of kilobytes). */
const MAX_POOLS_ANSWER_BYTES = 2 * 1_048_576
/** A tip sample is read again after this long (a block is about 6 s). */
const TIP_TTL_MS = 2_000
/** Expired or excess lines dropped from memory before the file is rewritten without them. */
const REWRITE_AFTER_DROPPED = 24
const POOL_ASSET = /^[A-Z0-9]{1,12}\.[A-Z0-9._-]{1,150}$/
const DEPTH = /^\d{1,30}$/

/** One pool as THORNode answers it (`QueryPoolResponse`): what a price needs. */
export type PoolDepth = { asset: string; status: string; balanceAsset: bigint; balanceRune: bigint }

/** THORNode over one tracing RPC: its latest height, and every pool at a height. */
export type ThornodePools = {
  /** The chain's latest height, as the RPC's status says (on the network the node serves). */
  height(): Promise<number>
  /** Every pool THORNode lists at exactly `height` (`/types.Query/Pools`); throws when it cannot say (a height it no longer holds). */
  pools(height: number): Promise<PoolDepth[]>
}

/** `QueryPoolsRequest {string height = 1}`. */
export const encodePoolsRequest = (height: number): Uint8Array => new BinaryWriter().uint32(10).string(String(height)).finish()

const decodePool = (bytes: Uint8Array): PoolDepth => {
  const reader = new BinaryReader(bytes)
  let asset = ''
  let status = ''
  let balanceAsset = ''
  let balanceRune = ''
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (wire === 2 && field === 1) asset = reader.string()
    else if (wire === 2 && field === 3) status = reader.string()
    else if (wire === 2 && field === 7) balanceAsset = reader.string()
    else if (wire === 2 && field === 8) balanceRune = reader.string()
    else reader.skipType(wire)
  }
  const name = asset.toUpperCase()
  if (!POOL_ASSET.test(name) || status.length > 32 || !DEPTH.test(balanceAsset) || !DEPTH.test(balanceRune)) throw new FundingSourcesUnavailableError()
  return { asset: name, status, balanceAsset: BigInt(balanceAsset), balanceRune: BigInt(balanceRune) }
}

/** `QueryPoolsResponse {repeated QueryPoolResponse pools = 1}`: anything malformed is no answer. */
export const decodePools = (bytes: Uint8Array): PoolDepth[] => {
  try {
    const reader = new BinaryReader(bytes)
    const pools: PoolDepth[] = []
    while (reader.pos < reader.len) {
      const tag = reader.uint32()
      if (tag >>> 3 === 1 && (tag & 7) === 2) {
        if (pools.length >= MAX_POOLS) throw new FundingSourcesUnavailableError()
        pools.push(decodePool(reader.bytes()))
      } else {
        reader.skipType(tag & 7)
      }
    }
    return pools
  } catch (_error) {
    throw new FundingSourcesUnavailableError()
  }
}

/**
 * Whether a failed read says THORNode no longer holds that height (the SDK's `failed to load state at height ...`, code 38): counted as
 * `pruned`. For the counters only; any failure is a miss all the same.
 */
export const isPrunedHeight = (error: unknown): boolean =>
  error instanceof Error && /failed to load state at height|version does not exist|\(38\)/i.test(error.message)

/**
 * THORNode's pools over a tracing RPC (a CometBFT RPC of a THORNode): `abci_query` at a height, every answer size-capped as it streams in
 * and timed out (fundingSources.ts connectCappedComet), connected on first use and again after a failure. `chainId`: the network the RPC
 * must serve (its status naming another one is no answer).
 */
export const createThornodePools = (config: { rpc: string; chainId?: string; timeoutMs?: number }): ThornodePools => {
  const timeoutMs = config.timeoutMs ?? 8_000
  let pending: Promise<{ status(): Promise<{ network: string; height: number }>; queries: QueryClient }> | undefined
  const open = () => {
    pending ??= connectCappedComet(config.rpc, { maxBytes: MAX_POOLS_ANSWER_BYTES, timeoutMs: timeoutMs + 2_000 }).then(comet => ({
      status: async () => {
        const status = await comet.status()
        return { network: status.nodeInfo.network, height: status.syncInfo.latestBlockHeight }
      },
      queries: new QueryClient(comet),
    })).catch(error => { pending = undefined; throw error })
    return pending
  }
  return {
    async height() {
      const status = await (await open()).status()
      if (config.chainId !== undefined && status.network !== config.chainId) {
        throw new FundingSourcesUnavailableError('The tracing RPC serves another network', 'read')
      }
      if (!Number.isSafeInteger(status.height) || status.height < 1) throw new FundingSourcesUnavailableError()
      return status.height
    },
    async pools(height) {
      if (!Number.isSafeInteger(height) || height < 1) throw new FundingSourcesUnavailableError()
      const response = await (await open()).queries.queryAbci(THORNODE_POOLS_PATH, encodePoolsRequest(height), height)
      if (response.height !== height) throw new FundingSourcesUnavailableError()
      return decodePools(response.value)
    },
  }
}

/** The depths of every Available pool at one height: pool asset (`ETH.ETH`) to its asset and RUNE depths. */
export type PoolSample = ReadonlyMap<string, readonly [bigint, bigint]>

/** The Available pools of an answer (any other status prices nothing). */
export const availablePools = (pools: readonly PoolDepth[]): PoolSample =>
  new Map(pools.filter(pool => pool.status === 'Available').map(pool => [pool.asset, [pool.balanceAsset, pool.balanceRune] as const]))

/** Whether `height` is the last height of a price bucket (where the recorder samples the pools). */
export const isBucketEnd = (height: number): boolean => Number.isSafeInteger(height) && height >= 1 && height % PRICE_BUCKET_BLOCKS === PRICE_BUCKET_BLOCKS - 1

/**
 * FINAL-GAP KI-N1: a sample whose FIN reads did not all answer is marked `i: 1`; a line without it is as before.
 * FU-REVIEW1-FIX node: a sample read with FIN's markets is marked `f: 1`, whether or not every read answered. A line without it was
 * written by a recorder without FIN (an older node's, 2e05191 on node1 among them): it holds the pools only, so a reference with FIN
 * reads it again for FIN's keys (`finRead`).
 *
 * FU-REVIEW2-FIX node: a line's checksum `s` covers its height and pools only, exactly as every recorder before the marks computes it
 * (2e05191, adcc57d). An older node therefore reads every line this one writes (it ignores `i`, `f` and `t`) and keeps it: a rollback
 * drops no recorded bucket end, where before it dropped every marked line as corrupt and rewrote the file without them, for good once
 * THORNode had pruned those heights. The marks have a checksum of their own, `t` (`marksChecksum`, over the height, the pools and both
 * marks). A line whose marks do not read back (no `t`, a `t` that does not match, a mark other than 1) is read as unmarked, never
 * dropped: its pools hold by `s`, and a reference with FIN reads it again for FIN (`finStale`), as it does a line an older node wrote
 * again without its marks. Counted: `own_funds.prices.marks_dropped`.
 */
const checksum = (height: number, pools: unknown): string => createHash('sha256').update(JSON.stringify([height, pools])).digest('hex').slice(0, 16)
const marksChecksum = (height: number, pools: unknown, incomplete: boolean, fin: boolean): string =>
  createHash('sha256').update(JSON.stringify(['marks', height, pools, incomplete ? 1 : 0, fin ? 1 : 0])).digest('hex').slice(0, 16)

const lineOf = (height: number, sample: PoolSample, incomplete = false, fin = false): string => {
  const pools = [...sample].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([asset, [depth, rune]]) => [asset, depth.toString(), rune.toString()])
  const marks = incomplete || fin ? { ...(incomplete ? { i: 1 } : {}), ...(fin ? { f: 1 } : {}), t: marksChecksum(height, pools, incomplete, fin) } : {}
  return `${JSON.stringify({ h: height, p: pools, s: checksum(height, pools), ...marks })}\n`
}

/**
 * FU-REVIEW1-FIX node: FIN's keys of a sample (finLowKey / finHighKey; FINAL-REVIEW3-FIX node: finCutKey, FIN_MARKS_KEY, FIN_LIST_CUT_KEY);
 * every other key is a THORChain pool.
 */
const isFinKey = (key: string): boolean =>
  key.startsWith('FINLOW.') || key.startsWith('FINHIGH.') || key.startsWith('FINCUT.') || key.startsWith('FINREAD.')
/** A recorded sample read again for FIN's keys: the recorded pools kept, FIN's keys the new reading's. */
const mergeFin = (recorded: PoolSample, read: PoolSample): PoolSample =>
  new Map([...[...recorded].filter(([key]) => !isFinKey(key)), ...[...read].filter(([key]) => isFinKey(key))])

/** A recorded line read back; `marksDropped` (FU-REVIEW2-FIX node): it carried marks that did not read back, so it reads as unmarked. */
const parseLine = (line: string): { height: number; sample: PoolSample; incomplete: boolean; fin: boolean; marksDropped: boolean } | undefined => {
  try {
    const value = JSON.parse(line) as { h?: unknown; p?: unknown; s?: unknown; i?: unknown; f?: unknown; t?: unknown } | null
    if (!value || typeof value !== 'object' || typeof value.h !== 'number' || !isBucketEnd(value.h) || !Array.isArray(value.p) ||
        value.p.length > MAX_LINE_KEYS || typeof value.s !== 'string' || value.s !== checksum(value.h, value.p)) return undefined
    const sample = new Map<string, readonly [bigint, bigint]>()
    for (const item of value.p as unknown[]) {
      if (!Array.isArray(item) || item.length !== 3 || typeof item[0] !== 'string' || !POOL_ASSET.test(item[0]) ||
          typeof item[1] !== 'string' || !DEPTH.test(item[1]) || typeof item[2] !== 'string' || !DEPTH.test(item[2]) || sample.has(item[0])) return undefined
      sample.set(item[0], [BigInt(item[1]), BigInt(item[2])])
    }
    const marked = value.i !== undefined || value.f !== undefined
    const marksRead = marked && (value.i === undefined || value.i === 1) && (value.f === undefined || value.f === 1) &&
      typeof value.t === 'string' && value.t === marksChecksum(value.h, value.p, value.i === 1, value.f === 1)
    return { height: value.h, sample, incomplete: marksRead && value.i === 1, fin: marksRead && value.f === 1, marksDropped: marked && !marksRead }
  } catch (_error) {
    return undefined
  }
}

// ---- K-N5 (owner's decision 2): FIN's market for a token with no THORChain pool ----------------------------------------------------
/**
 * A token with no THORChain pool (an `x/` token, a `thor.*` token THORChain lists no pool for: RUJI, KUJI, a Rujira app's token) is
 * priced by Rujira's FIN, the order book every such token trades on, through a pool-priced coin on the other side of a pair (USDC,
 * RUNE, BTC): the book's depth-walked bid and ask, capped. Only FIN pairs of the stored codes the node is given (code checksums,
 * HOPS_FIN_CODE_CHECKSUMS: Rujira's published FIN code, never a contract that merely answers like one) are markets. Per pair and
 * height the walk takes the price of the worst level within FIN_MIN_DEPTH_RUNE of RUNE value on each side (the bid at which that
 * much could be sold, the ask at which that much could be bought), so a single small order at an odd price moves nothing; a side with
 * less depth than that prices nothing. The token's range is the bid (its `low`, what it holds is worth) and the ask (its `high`, what
 * it receives costs), each through the other coin's pool price at the same height; several pairs are one book (FINAL-GAP KI-N1,
 * finEntries: every level in RUNE, Rujira's own pairs first). It is recorded with the pools at every bucket end (`FINLOW.<TOKEN>`, `FINHIGH.<TOKEN>` in
 * the sample, as RUNE per FIN_PRICE_SCALE base units, the low rounded down and the high up) and used, as the pools are, from two
 * samples: the lower of the lows and the higher of the highs. A THORChain pool always comes first. What FIN cannot price stays unpriced.
 *
 * FIN's queries (rujira-rs `fin::QueryMsg`): `config {}` names the pair's denominations (`denoms`: base, then quote); `book { limit }`
 * answers `{ base: [{ price, total }], quote: [{ price, total }] }`, the price as quote per base: `base` are the orders that offer the
 * base (asks, `total` in base units, cheapest first), `quote` those that offer the quote (bids, `total` in quote units, highest first).
 *
 * REVIEW4-node L1: a side of MAX_FIN_BOOK_LEVELS small orders ahead of the depth (dust anyone can place) left the token unpriced. A full
 * side that has not reached the depth is now read on (`book { limit, offset }`, the next MAX_FIN_BOOK_LEVELS levels), up to
 * MAX_FIN_BOOK_PAGES pages a pair and MAX_FIN_EXTRA_PAGES pages more in one sample. Each page must go on where the last one ended (its
 * first level strictly worse than the last one's): a contract that answers the same page again, or fails the offset, prices nothing, as
 * before. A level the pages skipped only adds depth the walk did not count, so a price from pages is never better than the book's.
 *
 * REVIEW5-node M1: FIN's codes are built in. A node set up from the box's template had no HOPS_FIN_CODE_CHECKSUMS, so FIN priced
 * nothing, and own money spent on FIN for a token with no THORChain pool came back counted foreign and waited. Mainnet's FIN codes
 * (DEFAULT_FIN_CODE_CHECKSUMS) are now always known; HOPS_FIN_CODE_CHECKSUMS only adds to them. Rujira moves every pair to a new FIN
 * code often (21 times in the 180 days before the launch kit's snapshot), so a fixed list would go stale. A stored code is therefore
 * FIN too when the address that stored a known FIN code stored it and its first contract names itself FIN_CONTRACT_NAME in its cw2
 * record (`contract_info`). Only the storer can store code under its own address, and the name keeps that storer's other products
 * (BOW, the vaults, staking, credit accounts) out. The decision is kept per code for the life of the process. A listing that finds no
 * pair is logged and counted (`own_funds.prices.fin_no_pairs`, the gauge `own_funds.prices.fin_pairs`).
 */
/**
 * Rujira FIN's stored codes on THORChain mainnet (`thorchain-1`), from the K launch kit's chain snapshot (26 September 2026, heights
 * 27,987,493 to 27,987,520, contract-k-launch/launch/REGISTRY.md): code 196 (57 pairs) and code 194 (one pair), both rujira-fin 2.2.2,
 * both stored by Rujira's DAO. On another chain they match nothing.
 */
export const DEFAULT_FIN_CODE_CHECKSUMS: readonly string[] = [
  '5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071',
  '2cd5dc97b5da032dcb35a0ac08e02a255ba5efe8188d3298cdc8f69bd509b606',
]
/** The contract name FIN's code writes in its cw2 record (rujira-rs `fin`). */
export const FIN_CONTRACT_NAME = 'rujira-fin'
export const FIN_MIN_DEPTH_RUNE = 100_000_000_000n
/** The fixed point of a FIN price in a sample: RUNE per this many base units of the token. */
export const FIN_PRICE_SCALE = 1_000_000_000_000_000n
/** FIN pairs one node prices at most, and the book levels it reads of each side. */
export const MAX_FIN_PAIRS = 200
/**
 * POST-REVIEW2-FIX node (review 2, thornodePrices.ts:581): the entries a recorded line holds at most. A sample is the pools (MAX_POOLS at
 * most), FIN's ranges (two keys for each token a read pair prices: 2 × MAX_FIN_PAIRS), FIN's read marks (FIN_MARKS_KEY, FIN_LIST_CUT_KEY)
 * and the token cut marks (finCutKey) only while pools, ranges, marks and cut marks stay within MAX_POOLS (readSample; a sample read again
 * keeps its recorded pools, so their count may differ by up to MAX_POOLS). Before, a line was read back with MAX_POOLS entries at most
 * while the token cut marks had no bound: 600 pairs listed beyond MAX_FIN_PAIRS made a line of 1,602 entries, written, and after a restart
 * dropped as corrupt (the file rewritten without it, for good once THORNode had pruned the height). A line within MAX_POOLS entries (every
 * one this node writes while THORNode lists 598 pools or fewer) also reads back through an older node's reader.
 */
const MAX_LINE_KEYS = 2 * MAX_POOLS + 2 * MAX_FIN_PAIRS + 2
/**
 * POST-REVIEW1-FIX node: FIN pairs one listing holds at most (their configs are read once and kept). A pair listed beyond MAX_FIN_PAIRS is
 * not priced: the tokens it names are marked (`finCutKey`), never every token. A listing that reaches this, or that a page cap leaves
 * short, is not read in full (`FinPairList.cut`, FIN_LIST_CUT_KEY); it alerts from FIN_LISTED_WARN_PERCENT of it on. POST-REVIEW2-FIX
 * node: one that a config read that did not answer leaves short is `FinPairList.failed` (read again, its samples incomplete), not cut.
 */
export const MAX_FIN_LISTED = 2_000
export const FIN_LISTED_WARN_PERCENT = 80
/** FINAL-GAP KI-N1: the addresses whose own FIN pairs are listed first (by ContractsByCreator), at most. */
export const MAX_FIN_STORERS = 20
export const MAX_FIN_BOOK_LEVELS = 30
/** REVIEW4-node L1: the pages of one book read at most (the last at offset 210, within FIN's u8), and the extra pages one sample reads. */
export const MAX_FIN_BOOK_PAGES = 8
export const MAX_FIN_EXTRA_PAGES = 200
export type FinLevel = { price: Rational; total: bigint }
/** A pair's book, best first on each side: bids (orders offering the quote) and asks (orders offering the base). */
export type FinBook = { bids: FinLevel[]; asks: FinLevel[] }
/**
 * `trusted` (FINAL-GAP KI-N1): the pair was made by an address that stored code on this chain (Rujira's: only the addresses THORChain's
 * wasm permissions let store code can), not by anyone else through a factory or a permissionless window. Absent: not known. `created`:
 * the block the contract was made in (ContractInfo, Rujira's pairs only): below it the pair is no market and no failed read.
 */
export type FinPair = { contract: string; base: string; quote: string; trusted?: boolean; created?: number }
/**
 * POST-REVIEW1-FIX node: a list of FIN's pairs; `cut`: it was not read in full (a pair may be missing from it). POST-REVIEW2-FIX node
 * (review 2, thornodePrices.ts:792): `failed`: a pair's config read did not answer (a timeout, the RPC down), so a pair may be missing
 * from it, Rujira's own among them; a sample read with it is incomplete (finReading), and the list is read again after
 * FIN_PAIRS_RETRY_MS. Before, such a list was `cut`: its samples were recorded complete with FIN_LIST_CUT_KEY, never read again, and gave
 * no "no market" answer for the 400 days' retention.
 */
export type FinPairList = FinPair[] & { cut?: true; failed?: true }
/** FIN's pairs and books (`createFinMarkets` over a tracing RPC). */
export type FinMarkets = {
  /**
   * FINISH-FIX2 node: `height`: every pair made at or before it is in the answer (a list read at that height or later; one that cannot be
   * read that far rejects). Absent: the last list.
   */
  pairs(height?: number): Promise<FinPairList>
  /** `offset` (REVIEW4-node L1): the levels of each side to skip, for the next page; absent on the first. */
  book(contract: string, height: number, offset?: number): Promise<FinBook>
}
/** A denomination as a sample key's name (`x/kuji`: `X.KUJI`, `thor.lqdy`: `THOR.LQDY`), or undefined for one no key can name. */
const finName = (denom: string): string | undefined => {
  const name = denom.toUpperCase().replace(/\//g, '.')
  return /^[A-Z0-9][A-Z0-9._-]{0,140}$/.test(name) ? name : undefined
}
/** The sample keys of a token's FIN range. */
export const finLowKey = (denom: string): string => `FINLOW.${finName(denom)}`
export const finHighKey = (denom: string): string => `FINHIGH.${finName(denom)}`
/**
 * FINAL-REVIEW3-FIX node: the sample keys of FIN's cut marks. `FINCUT.<TOKEN>`: the token has no range and its read was cut short (a
 * page cap, the sample's page budget, a page that did not go on, a side out of order, a pair whose other coin's pool did not price it),
 * so FIN may price it; POST-REVIEW1-FIX node: also a token a pair listed beyond MAX_FIN_PAIRS names (that pair is not read). FIN_LIST_CUT_KEY:
 * the list of pairs was not read in full (`FinPairList.cut`: a pair missing from it may price any token; before POST-REVIEW1-FIX node, a
 * list that reached MAX_FIN_PAIRS, which switched the answer off for every token). FIN_MARKS_KEY:
 * the sample was read with the marks (a line an older node wrote has none: whether its read was cut is not known). Each `[1, 1]`.
 * FINISH-FIX2 node: FIN_MARKS_KEY also says that the list of pairs the sample was read with held its height (`FinMarkets.pairs(height)`).
 * The nodes that wrote the earlier `FINREAD.MARKS` read with a list up to FIN_PAIRS_TTL_MS old, which may lack a pair made since, so such a
 * line counts as one without the marks (read again; where it cannot be, no "no market" answer).
 */
export const finCutKey = (denom: string): string => `FINCUT.${finName(denom)}`
export const FIN_MARKS_KEY = 'FINREAD.MARKS2'
export const FIN_LIST_CUT_KEY = 'FINREAD.LISTCUT'

const DECIMAL = /^(\d{1,30})(?:\.(\d{1,18}))?$/
const decimalOf = (value: unknown): Rational | undefined => {
  const match = typeof value === 'string' ? DECIMAL.exec(value) : null
  if (!match) return undefined
  const fraction = match[2] ?? ''
  const num = BigInt(match[1] + fraction)
  return num > 0n ? { num, den: 10n ** BigInt(fraction.length) } : undefined
}
const levelsOf = (value: unknown): FinLevel[] => {
  if (!Array.isArray(value)) throw new FundingSourcesUnavailableError()
  return value.slice(0, MAX_FIN_BOOK_LEVELS).map(item => {
    const price = decimalOf((item as { price?: unknown })?.price)
    const total = (item as { total?: unknown })?.total
    if (!price || typeof total !== 'string' || !/^\d{1,39}$/.test(total)) throw new FundingSourcesUnavailableError()
    return { price, total: BigInt(total) }
  })
}
/** FIN's `book` answer: `base` the asks, `quote` the bids. */
export const parseFinBook = (value: unknown): FinBook => {
  const answer = value as { base?: unknown; quote?: unknown } | null
  if (!answer || typeof answer !== 'object') throw new FundingSourcesUnavailableError()
  return { asks: levelsOf(answer.base), bids: levelsOf(answer.quote) }
}
const below = (a: Rational, b: Rational): boolean => a.num * b.den < b.num * a.den
/**
 * The worst price within `depth` (in the units `size` gives a level) of one side of a book, or undefined when the side holds less.
 * `bids` are walked down from the highest, asks up from the cheapest; a side out of order is no answer.
 */
const walk = (levels: readonly FinLevel[], depth: bigint, size: (level: FinLevel) => bigint, descending: boolean): Rational | undefined => {
  let held = 0n
  for (const [index, level] of levels.entries()) {
    const previous = levels[index - 1]
    if (previous && (descending ? below(previous.price, level.price) : below(level.price, previous.price))) return undefined
    held += size(level)
    if (held >= depth) return level.price
  }
  return undefined
}
const scaled = (num: bigint, den: bigint, up: boolean): bigint => (up ? (num * FIN_PRICE_SCALE + den - 1n) / den : (num * FIN_PRICE_SCALE) / den)

/**
 * The FIN entries of a sample: for every token with no pool of its own in `pools` that a FIN pair trades against a pool-priced coin, its
 * low and high in RUNE (as depths: FIN_PRICE_SCALE units of the token, the RUNE they are worth). Never throws: a pair whose book cannot
 * be read is left out.
 *
 * FINAL-GAP KI-N1 (a look-alike FIN pair): the deepest pair of a token alone priced it, so a pair anyone made with more depth than the
 * genuine one decided the range: a far lower bid lowered the low (own money counted less and waited), and a deep high bid with a token's
 * worth of asks raised it (another's value counted own). Now every level of every pair of the token, each through its other coin's pool,
 * is one book in RUNE per side, walked once to FIN_MIN_DEPTH_RUNE: more orders can only raise the bid and lower the ask, never the
 * reverse, so no pair added beside the genuine ones moves the range against the account. Of a token that Rujira's own pairs price
 * (`trusted`, createFinMarkets), only those count: another's pair, whose orders nobody watches, cannot raise its bid either; and when
 * one of them existed at the height but its book could not be read, the token is left unpriced in that sample (read again), never
 * handed to the others' pairs. A pair made after the height (`created`) is no market there. Where the
 * two sides cross (two pairs apart), the range is the two prices in order, so a round trip through such books gains nothing. A side whose pages run out keeps the levels read (less depth only: never a better
 * price); a page that does not go on where the last ended still leaves the pair out.
 */
export const finEntries = async (fin: FinMarkets, height: number, pools: PoolSample): Promise<Map<string, readonly [bigint, bigint]>> =>
  (await finReading(fin, height, pools)).entries

/** RUNE per token unit at a level and the RUNE a level holds (rounded down), merged over a token's pairs. */
type RuneLevel = { price: Rational; size: bigint }
const walkRune = (levels: RuneLevel[], descending: boolean): Rational | undefined => {
  const sorted = [...levels].sort((a, b) => (below(a.price, b.price) ? (descending ? 1 : -1) : below(b.price, a.price) ? (descending ? -1 : 1) : 0))
  let held = 0n
  for (const level of sorted) {
    held += level.size
    if (held >= FIN_MIN_DEPTH_RUNE) return level.price
  }
  return undefined
}
const inOrder = (levels: readonly FinLevel[], descending: boolean): boolean =>
  levels.every((level, index) => index === 0 || !(descending ? below(levels[index - 1].price, level.price) : below(level.price, levels[index - 1].price)))

/**
 * finEntries, and whether every read it needed answered (`complete`: false when the list of pairs or a pair's book could not be read,
 * so that the recorder reads that bucket end again, FINAL-GAP KI-N1; FINISH-FIX2 node: also a list that could not be read up to the
 * height; POST-REVIEW2-FIX node: also a list with a config read that did not answer, `FinPairList.failed`: there only Rujira's own pairs
 * price a token, since one of Rujira's may be the one missing, as for a book that could not be read). FINAL-REVIEW3-FIX node: the tokens
 * with no range whose read was cut short (`cuts`; POST-REVIEW1-FIX node: and the tokens the pairs listed beyond MAX_FIN_PAIRS name), and
 * whether the list of pairs was not read in full (`listCut`, `FinPairList.cut`): reads that answered, yet do not say FIN prices a token
 * nowhere (finCutKey).
 */
export const finReading = async (fin: FinMarkets, height: number, pools: PoolSample):
  Promise<{ entries: Map<string, readonly [bigint, bigint]>; complete: boolean; cuts: Set<string>; listCut: boolean }> => {
  let complete = true
  let pairs: FinPair[]
  let unread: FinPair[]
  let listCut = false
  let listFailed = false
  try {
    // FINISH-FIX2 node: a list that holds every pair made at or before this height (one read below it may lack a pair made since).
    const listed = await fin.pairs(height)
    // POST-REVIEW1-FIX node (review 1, thornodePrices.ts:442): only a list createFinMarkets could not read in full may leave out a pair that
    // prices any token. Before, a list of MAX_FIN_PAIRS or more was such a list, so 200 pairs anyone makes on FIN's code switched "no market"
    // off for every token (the same-action rule never applied). The pairs beyond MAX_FIN_PAIRS are not read: the tokens they name are marked.
    listCut = listed.cut === true
    // POST-REVIEW2-FIX node (review 2, thornodePrices.ts:792): a config read that did not answer is a read that failed, not a list cut short.
    listFailed = listed.failed === true
    if (listFailed) complete = false
    pairs = listed.slice(0, MAX_FIN_PAIRS)
    unread = listed.slice(MAX_FIN_PAIRS)
  } catch (_error) {
    return { entries: new Map(), complete: false, cuts: new Set(), listCut: false }
  }
  const priced = (denom: string): readonly [bigint, bigint] | undefined => {
    if (denom === 'rune') return [1n, 1n]
    const pool = poolOfDenom(denom)
    const depths = pool ? pools.get(pool) : undefined
    return depths && depths[0] > 0n && depths[1] >= MIN_POOL_RUNE_DEPTH ? depths : undefined
  }
  /** REVIEW4-node L1: pages read beyond each pair's first in this sample. */
  let extraPages = 0
  /**
   * The book, read on (`offset`) while a side is full and `reached` says it holds less than the depth; undefined when a page does not go on
   * where the last ended. When the pages run out, the levels read so far. FINAL-REVIEW3-FIX node: `cut` when a side was left short (the
   * pages or the sample's budget ran out) or a page did not go on: the book may hold the depth beyond what was read.
   */
  const deepBook = async (contract: string, reached: Record<'bids' | 'asks', (levels: FinLevel[]) => boolean>): Promise<{ book: FinBook | undefined; cut: boolean }> => {
    const first = await fin.book(contract, height)
    const book: FinBook = { bids: [...first.bids], asks: [...first.asks] }
    const full = { bids: first.bids.length >= MAX_FIN_BOOK_LEVELS, asks: first.asks.length >= MAX_FIN_BOOK_LEVELS }
    for (let page = 1; ; page++) {
      const short = (['bids', 'asks'] as const).filter(side => full[side] && !reached[side](book[side]))
      if (!short.length) return { book, cut: false }
      if (page >= MAX_FIN_BOOK_PAGES || extraPages >= MAX_FIN_EXTRA_PAGES) return { book, cut: true }
      extraPages++
      const next = await fin.book(contract, height, page * MAX_FIN_BOOK_LEVELS)
      for (const side of short) {
        const levels = next[side]
        const last = book[side][book[side].length - 1]
        if (levels.length && !(side === 'bids' ? below(levels[0].price, last.price) : below(last.price, levels[0].price))) return { book: undefined, cut: true }
        book[side].push(...levels)
        full[side] = levels.length >= MAX_FIN_BOOK_LEVELS
      }
    }
  }
  /** Per token, its pairs against a pool-priced coin. */
  const markets = new Map<string, Array<{ pair: FinPair; tokenIsBase: boolean; depths: readonly [bigint, bigint] }>>()
  /**
   * FINAL-REVIEW3-FIX node: tokens no pool names on a pair whose other coin has a pool that does not price it at this height (not Available,
   * too shallow): such a pair is left out, yet FIN may price the token there.
   */
  const unpricedOther = new Set<string>()
  for (const pair of pairs) {
    // A pair made after this height is no market at it (and its book no failed read).
    if (pair.created !== undefined && pair.created > height) continue
    const [token, other, tokenIsBase] = priced(pair.base) ? [pair.quote, pair.base, false] : [pair.base, pair.quote, true]
    const depths = priced(other)
    if (!depths) {
      for (const [coin, side] of [[pair.base, pair.quote], [pair.quote, pair.base]]) {
        if (coin !== 'rune' && finName(coin) && poolOfDenom(coin) === undefined && poolOfDenom(side) !== undefined) unpricedOther.add(coin)
      }
    }
    if (!finName(token) || token === 'rune' || !depths || priced(token)) continue
    const list = markets.get(token) ?? []
    list.push({ pair, tokenIsBase, depths })
    markets.set(token, list)
  }
  /** The books read in this sample (a pair read once, whichever of a token's sets it is in), and the pairs whose read failed. */
  const books = new Map<string, FinBook | undefined>()
  const failed = new Set<string>()
  /** FINAL-REVIEW3-FIX node: the pairs whose read answered but was cut short (deepBook's `cut`, or a side out of order). */
  const cutPairs = new Set<string>()
  /** The merged range of one set of a token's pairs, or undefined when a side holds less than FIN_MIN_DEPTH_RUNE. */
  const rangeOf = async (set: Array<{ pair: FinPair; tokenIsBase: boolean; depths: readonly [bigint, bigint] }>): Promise<{ low: bigint; high: bigint } | undefined> => {
    const buyers: RuneLevel[] = []
    const sellers: RuneLevel[] = []
    for (const { pair, tokenIsBase, depths: [otherDepth, otherRune] } of set) {
      // FIN_MIN_DEPTH_RUNE in the other coin's units: how far one pair's book is read.
      const depth = (FIN_MIN_DEPTH_RUNE * otherDepth + otherRune - 1n) / otherRune
      // A level's size in the other coin. Token as base: the price is other (quote) per token; bids offer the quote, asks the token (their
      // value in the quote: total × price). Token as quote: the price is token per other (base); asks offer the other, bids the token.
      const bidSize = tokenIsBase ? (level: FinLevel) => level.total : (level: FinLevel) => (level.total * level.price.den) / level.price.num
      const askSize = tokenIsBase ? (level: FinLevel) => (level.total * level.price.num) / level.price.den : (level: FinLevel) => level.total
      let book: FinBook | undefined
      if (books.has(pair.contract)) book = books.get(pair.contract)
      else {
        try {
          const read = await deepBook(pair.contract, { bids: levels => walk(levels, depth, bidSize, true) !== undefined, asks: levels => walk(levels, depth, askSize, false) !== undefined })
          book = read.book
          if (read.cut) cutPairs.add(pair.contract)
        } catch (_error) {
          complete = false
          failed.add(pair.contract)
        }
        books.set(pair.contract, book)
      }
      // A side out of order is no answer: the pair is left out (FINAL-REVIEW3-FIX node: and its read is cut short).
      if (book && (!inOrder(book.bids, true) || !inOrder(book.asks, false))) cutPairs.add(pair.contract)
      if (!book || !inOrder(book.bids, true) || !inOrder(book.asks, false)) continue
      // RUNE per token unit: through the other coin's pool (token as quote: 1 / price of it).
      const rune = (price: Rational): Rational => (tokenIsBase ? { num: price.num * otherRune, den: price.den * otherDepth } : { num: price.den * otherRune, den: price.num * otherDepth })
      const value = (units: bigint) => (units * otherRune) / otherDepth
      // Who buys the token (its holder sells there: the low) and who sells it (what it costs: the high).
      for (const level of book.bids) (tokenIsBase ? buyers : sellers).push({ price: rune(level.price), size: value(bidSize(level)) })
      for (const level of book.asks) (tokenIsBase ? sellers : buyers).push({ price: rune(level.price), size: value(askSize(level)) })
    }
    const bid = walkRune(buyers, true)
    const ask = walkRune(sellers, false)
    if (!bid || !ask) return undefined
    const [lowPrice, highPrice] = below(ask, bid) ? [ask, bid] : [bid, ask]
    const low = scaled(lowPrice.num, lowPrice.den, false)
    return low > 0n ? { low, high: scaled(highPrice.num, highPrice.den, true) } : undefined
  }
  const entries = new Map<string, readonly [bigint, bigint]>()
  const cuts = new Set<string>()
  for (const [token, all] of markets) {
    // Rujira's own pairs, where they price the token; else every pair of it. One of Rujira's that could not be read leaves the token
    // unpriced in this sample (the recorder reads it again): a failed read never hands it to the others' pairs.
    const trusted = all.filter(item => item.pair.trusted === true)
    let range = trusted.length ? await rangeOf(trusted) : undefined
    if (!range && trusted.some(item => failed.has(item.pair.contract))) continue
    // POST-REVIEW2-FIX node: from a list with a failed config read (a pair of Rujira's may be missing from it), never the others' pairs alone.
    range ??= trusted.length < all.length && !listFailed ? await rangeOf(all) : undefined
    if (!range) {
      // FINAL-REVIEW3-FIX node: unpriced, but one of its pairs was read only in part: not "no market".
      if (all.some(item => cutPairs.has(item.pair.contract))) cuts.add(token)
      continue
    }
    entries.set(finLowKey(token), [FIN_PRICE_SCALE, range.low])
    entries.set(finHighKey(token), [FIN_PRICE_SCALE, range.high])
  }
  for (const token of unpricedOther) if (!entries.has(finLowKey(token))) cuts.add(token)
  // POST-REVIEW1-FIX node: a pair listed beyond MAX_FIN_PAIRS (made at or before this height) may price the tokens it names (no pool names them).
  for (const pair of unread) {
    if (pair.created !== undefined && pair.created > height) continue
    for (const coin of [pair.base, pair.quote]) {
      if (coin !== 'rune' && finName(coin) && poolOfDenom(coin) === undefined && !entries.has(finLowKey(coin))) cuts.add(coin)
    }
  }
  return { entries, complete, cuts, listCut }
}

/**
 * FIN over a tracing RPC: the pairs are the contracts of the stored codes whose checksum is one of `codeChecksums`, and of the codes
 * their storer stored whose first contract names itself FIN_CONTRACT_NAME (REVIEW5-node M1: Rujira's later FIN codes) (`Codes`, then
 * `ContractsByCode`), each with its `config` (read once); a book is `book { limit }` at the sample's height (`SmartContractState`), a
 * further page of it `book { limit, offset }` (REVIEW4-node L1). The list of pairs is read again after FIN_PAIRS_TTL_MS. `queries`:
 * the chain's query client in place of one over `rpc` (tests).
 *
 * FINISH-FIX2 node: a list holds the chain height its reads were answered at (the lowest of them): every pair made at or before it is in
 * it. `pairs(height)` above that height reads the list again (a reading another caller started meanwhile is shared), at most
 * FIN_PAIRS_RELISTS times a call, and rejects when the chain still answers below the height. Before, the list was read again only after
 * FIN_PAIRS_TTL_MS, so for up to an hour a pair made after the last listing was neither one of Rujira's own pairs (`finPair`: FIN's RUNE
 * above a C12 payout through it waited R as new money, the local chain's g69 case 3) nor a market in a sample (a token it priced deep
 * could read "no market"). A listing's height is the chain's tip when it was read, and the price reference asks only for heights its RPC
 * has reached, so a new listing comes only with a reading of a later block: at most one a block while the RPC answers at its tip.
 */
export const FIN_PAIRS_TTL_MS = 3_600_000
/**
 * POST-REVIEW2-FIX node (review 2, thornodePrices.ts:792): a listing with a config read that did not answer (`FinPairList.failed`) is kept
 * this long only (one recorder check, RECORD_CHECK_MS), then read again; before, it was kept FIN_PAIRS_TTL_MS like any other.
 */
export const FIN_PAIRS_RETRY_MS = RECORD_CHECK_MS
export const FIN_PAIRS_RELISTS = 2
const CONTRACT_INFO_TTL_MS = 24 * 3_600_000
type FinQueries = Pick<QueryClient, 'queryAbci'>
export const createFinMarkets = (config: {
  rpc: string
  codeChecksums: readonly string[]
  timeoutMs?: number
  clock?: () => number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  queries?: FinQueries
}): FinMarkets => {
  const timeoutMs = config.timeoutMs ?? 8_000
  const clock = config.clock ?? Date.now
  const metrics = config.metrics ?? noRelayMetrics
  const wanted = new Set(config.codeChecksums.map(value => value.toLowerCase()))
  let pending: Promise<FinQueries> | undefined
  const open = (): Promise<FinQueries> => {
    if (config.queries) return Promise.resolve(config.queries)
    pending ??= connectCappedComet(config.rpc, { maxBytes: MAX_POOLS_ANSWER_BYTES, timeoutMs: timeoutMs + 2_000 }).then(comet => new QueryClient(comet))
      .catch(error => { pending = undefined; throw error })
    return pending
  }
  /** REVIEW5-node M1: the pairs the last listing found (the gauge), and per code of a known storer whether it is FIN (by its first contract). */
  let pairsListed = 0
  metrics.gauge('own_funds.prices.fin_pairs', () => pairsListed)
  /** POST-REVIEW1-FIX node: of them, the pairs beyond MAX_FIN_PAIRS (listed, not priced), and the alerts the last listing gave. */
  metrics.gauge('own_funds.prices.fin_pairs_unread', () => Math.max(0, pairsListed - MAX_FIN_PAIRS))
  const alerted = { unread: false, near: false, cut: false, failed: false }
  const successors = new Map<bigint, boolean>()
  /** Whether the first contract of a code names itself FIN in its cw2 record; undefined while the code has no contract. */
  const namesFin = async (queries: FinQueries, codeId: bigint): Promise<boolean | undefined> => {
    const request = QueryContractsByCodeRequest.encode(QueryContractsByCodeRequest.fromPartial({ codeId, pagination: { limit: 1n } })).finish()
    const first = QueryContractsByCodeResponse.decode((await queries.queryAbci('/cosmwasm.wasm.v1.Query/ContractsByCode', request)).value).contracts[0]
    if (first === undefined) return undefined
    const raw = QueryRawContractStateRequest.encode(QueryRawContractStateRequest.fromPartial({ address: first, queryData: toUtf8('contract_info') })).finish()
    const data = QueryRawContractStateResponse.decode((await queries.queryAbci('/cosmwasm.wasm.v1.Query/RawContractState', raw)).value).data
    try {
      const record = JSON.parse(fromUtf8(data)) as { contract?: unknown } | null
      return record?.contract === FIN_CONTRACT_NAME
    } catch (_error) {
      return false
    }
  }
  const smart = async (contract: string, msg: unknown, height?: number): Promise<unknown> => {
    const request = QuerySmartContractStateRequest.encode(QuerySmartContractStateRequest.fromPartial({ address: contract, queryData: toUtf8(JSON.stringify(msg)) })).finish()
    const response = await (await open()).queryAbci('/cosmwasm.wasm.v1.Query/SmartContractState', request, height)
    if (height !== undefined && response.height !== height) throw new FundingSourcesUnavailableError()
    return JSON.parse(fromUtf8(QuerySmartContractStateResponse.decode(response.value).data)) as unknown
  }
  const configs = new Map<string, Omit<FinPair, 'trusted'>>()
  /** FINISH-FIX2 node: a listing, and the height every pair made at or before is in it (0: a read did not say its height, so none). */
  type Listing = { pairs: FinPairList; height: number }
  /** POST-REVIEW2-FIX node: `ttl`: FIN_PAIRS_TTL_MS, or FIN_PAIRS_RETRY_MS once the listing came back `failed`. */
  let listed: { at: number; ttl: number; listing: Promise<Listing> } | undefined
  /**
   * A contract's `config` as a pair (kept: a pair's denominations never change), or undefined for one that answers none. POST-REVIEW1-FIX
   * node: 'failed' when the read did not answer (a timeout, the RPC down; the chain's own error answers: no pair). POST-REVIEW2-FIX node:
   * the listing then is `failed` (read again soon), no longer `cut`.
   */
  const pairOf = async (contract: string): Promise<Omit<FinPair, 'trusted'> | undefined | 'failed'> => {
    const known = configs.get(contract)
    if (known) return known
    let failed = false
    const value = await smart(contract, { config: {} }).catch((error: unknown) => {
      failed = !/Query failed with \(\d+\)/.test(error instanceof Error ? error.message : String(error))
      return undefined
    }) as { denoms?: unknown } | undefined
    if (failed) return 'failed'
    const denoms = Array.isArray(value?.denoms) ? value!.denoms : [(value?.denoms as { base?: unknown })?.base, (value?.denoms as { quote?: unknown })?.quote]
    if (typeof denoms[0] !== 'string' || typeof denoms[1] !== 'string') return undefined
    const pair = { contract, base: denoms[0], quote: denoms[1] }
    configs.set(contract, pair)
    return pair
  }
  /** A contract's code and creator (ContractInfo), kept for a day (the creator never changes, the code only by a migration); undefined when unreadable. */
  const infos = new Map<string, { codeId: bigint; creator: string; created?: number; at: number }>()
  const contractInfo = async (queries: FinQueries, contract: string): Promise<{ codeId: bigint; creator: string; created?: number } | undefined> => {
    const known = infos.get(contract)
    if (known && clock() - known.at < CONTRACT_INFO_TTL_MS) return known
    try {
      const request = QueryContractInfoRequest.encode(QueryContractInfoRequest.fromPartial({ address: contract })).finish()
      const info = QueryContractInfoResponse.decode((await queries.queryAbci('/cosmwasm.wasm.v1.Query/ContractInfo', request)).value).contractInfo
      if (!info) return undefined
      const created = info.created && info.created.blockHeight > 0n && info.created.blockHeight <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(info.created.blockHeight) : undefined
      const item = { codeId: info.codeId, creator: info.creator, ...(created !== undefined ? { created } : {}), at: clock() }
      infos.set(contract, item)
      return item
    } catch (_error) {
      return undefined
    }
  }
  const list = async (): Promise<Listing> => {
    const client = await open()
    // FINISH-FIX2 node: the lowest height the listing's reads (all at the latest height) were answered at; a read that names none holds none.
    let height = Number.POSITIVE_INFINITY
    const queries: FinQueries = {
      async queryAbci(path, request, desiredHeight) {
        const response = await client.queryAbci(path, request, desiredHeight)
        if (desiredHeight === undefined) height = Math.min(height, Number.isSafeInteger(response.height) && response.height > 0 ? response.height : 0)
        return response
      },
    }
    const codes: bigint[] = []
    const others: { codeId: bigint; creator: string }[] = []
    const storers = new Set<string>()
    /** FINAL-GAP KI-N1: every address that stored code on this chain (on mainnet only the ones THORChain's wasm permissions let store: Rujira's). */
    const anyStorer = new Set<string>()
    /** POST-REVIEW1-FIX node: the listing was not read in full (a page cap with more to read, MAX_FIN_LISTED). */
    let cut = false
    /**
     * POST-REVIEW2-FIX node (review 2, thornodePrices.ts:792): a config read that did not answer (`FinPairList.failed`; before, `cut`). A pair
     * of Rujira's whose read did not answer by its creator is read once more after that pass (`unanswered`), so that it stays one of
     * Rujira's own and listed first (before: skipped there, then listed by code as anyone's pair, or, failing again, the list cut).
     */
    let failed = false
    const unanswered = new Map<string, number | undefined>()
    let key: Uint8Array | undefined
    for (let page = 0; ; page++) {
      if (page >= 50) {
        cut = true
        break
      }
      const request = QueryCodesRequest.encode(QueryCodesRequest.fromPartial({ pagination: { key: key ?? new Uint8Array(), limit: 100n } })).finish()
      const answer = QueryCodesResponse.decode((await queries.queryAbci('/cosmwasm.wasm.v1.Query/Codes', request)).value)
      for (const info of answer.codeInfos) {
        anyStorer.add(info.creator)
        if (wanted.has(toHex(info.dataHash))) {
          codes.push(info.codeId)
          storers.add(info.creator)
        } else {
          others.push({ codeId: info.codeId, creator: info.creator })
        }
      }
      key = answer.pagination?.nextKey
      if (!key?.length) break
    }
    // REVIEW5-node M1: Rujira's later FIN codes, stored by the address that stored a known one.
    for (const { codeId, creator } of others) {
      if (!storers.has(creator)) continue
      let fin = successors.get(codeId)
      if (fin === undefined) {
        fin = await namesFin(queries, codeId)
        if (fin !== undefined) successors.set(codeId, fin)
      }
      if (fin) codes.push(codeId)
    }
    // FINAL-GAP KI-N1: Rujira's own pairs first, by their creator (ContractsByCreator of each address that stored code, the contract's
    // code a FIN code by ContractInfo), so that no number of pairs others make on a FIN code pushes them out of MAX_FIN_PAIRS. A chain
    // that does not answer the query lists them by code only, as before. POST-REVIEW1-FIX node: listed up to MAX_FIN_LISTED (the pairs
    // beyond MAX_FIN_PAIRS name the tokens a sample marks); this pass only finds which are Rujira's: the pass by code lists every pair.
    const finCodes = new Set(codes)
    const pairs: FinPair[] = []
    const trusted = new Set<string>()
    for (const creator of [...anyStorer].slice(0, MAX_FIN_STORERS)) {
      let next: Uint8Array | undefined
      for (let page = 0; page < 10 && pairs.length < MAX_FIN_LISTED; page++) {
        let answer: QueryContractsByCreatorResponse
        try {
          const request = QueryContractsByCreatorRequest.encode(QueryContractsByCreatorRequest.fromPartial({ creatorAddress: creator, pagination: { key: next ?? new Uint8Array(), limit: 100n } })).finish()
          answer = QueryContractsByCreatorResponse.decode((await queries.queryAbci('/cosmwasm.wasm.v1.Query/ContractsByCreator', request)).value)
        } catch (_error) {
          break
        }
        for (const contract of answer.contractAddresses) {
          if (trusted.has(contract) || pairs.length >= MAX_FIN_LISTED) continue
          const info = await contractInfo(queries, contract)
          if (!info || info.creator !== creator || !finCodes.has(info.codeId)) continue
          const pair = await pairOf(contract)
          if (pair === 'failed') unanswered.set(contract, info.created)
          if (!pair || pair === 'failed') continue
          trusted.add(contract)
          pairs.push({ ...pair, trusted: true, ...(info.created !== undefined ? { created: info.created } : {}) })
        }
        next = answer.pagination?.nextKey
        if (!next?.length) break
      }
    }
    for (const [contract, created] of unanswered) {
      if (pairs.length >= MAX_FIN_LISTED) {
        cut = true
        break
      }
      const pair = await pairOf(contract)
      if (pair === 'failed') failed = true
      if (!pair || pair === 'failed') continue
      unanswered.delete(contract)
      trusted.add(contract)
      pairs.push({ ...pair, trusted: true, ...(created !== undefined ? { created } : {}) })
    }
    for (const codeId of codes) {
      let next: Uint8Array | undefined
      for (let page = 0; ; page++) {
        // POST-REVIEW1-FIX node: a code with more contracts than these pages hold is not read in full.
        if (page >= MAX_FIN_LISTED / 100) {
          cut = true
          break
        }
        const request = QueryContractsByCodeRequest.encode(QueryContractsByCodeRequest.fromPartial({ codeId, pagination: { key: next ?? new Uint8Array(), limit: 100n } })).finish()
        const answer = QueryContractsByCodeResponse.decode((await queries.queryAbci('/cosmwasm.wasm.v1.Query/ContractsByCode', request)).value)
        let full = false
        for (const contract of answer.contracts) {
          // POST-REVIEW2-FIX node: one of Rujira's read twice without an answer is not read a third time (the listing is failed).
          if (trusted.has(contract) || unanswered.has(contract)) continue
          if (pairs.length >= MAX_FIN_LISTED) {
            full = true
            break
          }
          const pair = await pairOf(contract)
          if (pair === 'failed') failed = true
          else if (pair) pairs.push({ ...pair, trusted: false })
        }
        if (full) {
          cut = true
          break
        }
        next = answer.pagination?.nextKey
        if (!next?.length) break
      }
    }
    pairsListed = pairs.length
    // POST-REVIEW1-FIX node: alert when pairs go unread, before the listing's cap is reached, and when a listing is not read in full.
    const near = pairs.length * 100 >= MAX_FIN_LISTED * FIN_LISTED_WARN_PERCENT
    const unread = pairs.length > MAX_FIN_PAIRS
    if (unread) metrics.count('own_funds.prices.fin_pairs_unread_listing')
    if (near) metrics.count('own_funds.prices.fin_pairs_near_cap')
    if (cut) metrics.count('own_funds.prices.fin_list_cut')
    if (failed) metrics.count('own_funds.prices.fin_list_failed')
    if (unread && !alerted.unread) config.log?.(`own_funds.prices: FIN lists ${pairs.length} pairs, ${MAX_FIN_PAIRS} are priced: the tokens the others name get no "no market" answer (their payouts are capped).`)
    if (near && !alerted.near) config.log?.(`own_funds.prices: FIN lists ${pairs.length} pairs, the listing reads ${MAX_FIN_LISTED} at most: beyond that no token gets a "no market" answer.`)
    if (cut && !alerted.cut) config.log?.('own_funds.prices: FIN\'s list of pairs was not read in full (a page cap or the listing\'s cap): no token gets a "no market" answer from it.')
    if (failed && !alerted.failed) config.log?.('own_funds.prices: a FIN pair\'s config read did not answer: the list of pairs is read again within a minute, and the bucket ends read meanwhile are read again.')
    Object.assign(alerted, { unread, near, cut, failed })
    if (!pairs.length) {
      metrics.count('own_funds.prices.fin_no_pairs')
      config.log?.('own_funds.prices: FIN lists no pair on this chain (no stored code is a known FIN code): tokens with no THORChain pool stay unpriced. Add FIN\'s code checksum in HOPS_FIN_CODE_CHECKSUMS.')
    }
    const marked: FinPairList = Object.assign(pairs, cut ? { cut: true as const } : {}, failed ? { failed: true as const } : {})
    return { pairs: marked, height: Number.isFinite(height) ? height : 0 }
  }
  /**
   * A new listing, shared until the next (a failed one is dropped, so that the next call reads again; POST-REVIEW2-FIX node: one with a
   * config read that did not answer is kept FIN_PAIRS_RETRY_MS only).
   */
  const relist = () => {
    const entry = { at: clock(), ttl: FIN_PAIRS_TTL_MS, listing: list() }
    listed = entry
    entry.listing.then(listing => { if (listing.pairs.failed === true) entry.ttl = FIN_PAIRS_RETRY_MS }, () => { if (listed === entry) listed = undefined })
    return entry
  }
  const fresh = (entry: { at: number; ttl: number }): boolean => clock() - entry.at < entry.ttl
  return {
    async pairs(height) {
      if (wanted.size === 0) return []
      let entry = listed && fresh(listed) ? listed : relist()
      for (let relists = 0; ; relists++) {
        const listing = await entry.listing
        if (height === undefined || listing.height >= height) return listing.pairs
        // FINISH-FIX2 node: read below the height, it may lack a pair made since: a listing started meanwhile, else a new one.
        if (relists >= FIN_PAIRS_RELISTS) {
          metrics.count('own_funds.prices.fin_pairs_behind')
          throw new FundingSourcesUnavailableError('FIN\'s list of pairs could not be read up to the height')
        }
        if (listed && listed !== entry && fresh(listed)) entry = listed
        else {
          metrics.count('own_funds.prices.fin_pairs_relisted')
          entry = relist()
        }
      }
    },
    async book(contract, height, offset) {
      return parseFinBook(await smart(contract, { book: offset ? { limit: MAX_FIN_BOOK_LEVELS, offset } : { limit: MAX_FIN_BOOK_LEVELS } }, height))
    },
  }
}
/** HOPS_FIN_CODE_CHECKSUMS: comma-separated SHA-256 code checksums (64 hex digits each), known beside DEFAULT_FIN_CODE_CHECKSUMS (REVIEW5-node M1). */
export const parseFinCodeChecksums = (value: string | undefined): string[] => {
  const items = (value ?? '').split(',').map(item => item.trim().toLowerCase()).filter(item => item.length > 0)
  for (const item of items) if (!/^[0-9a-f]{64}$/.test(item) || fromHex(item).length !== 32) throw new Error('HOPS_FIN_CODE_CHECKSUMS must list 64-hex-digit code checksums')
  return [...new Set(items)]
}

/** The recorded bucket ends of one tracing RPC (the header): in memory, and in `file` when given. */
export type PoolRecorder = {
  get(height: number): PoolSample | undefined
  /**
   * Keeps a completed bucket end's sample (in memory, then appended to the file; a line that cannot be written is counted, not thrown).
   * `incomplete` (FINAL-GAP KI-N1): a FIN read did not answer; the recorder's check reads it again while THORNode holds it.
   * `fin` (FU-REVIEW1-FIX node): the sample was read with FIN's markets (marked `f: 1`).
   */
  record(height: number, sample: PoolSample, incomplete?: boolean, fin?: boolean): void
  /** FINAL-GAP KI-N1: whether the recorded sample at `height` is marked incomplete. */
  incomplete(height: number): boolean
  /** FU-REVIEW1-FIX node: whether the recorded sample at `height` was read with FIN's markets (a line without the mark holds the pools only). */
  finRead(height: number): boolean
  /**
   * FINAL-GAP KI-N1, FU-REVIEW1-FIX node: a sample read again for FIN (an incomplete one, or one read without FIN) takes FIN's keys of
   * `sample`, keeps its recorded pools, and is marked read with FIN, `incomplete` when a FIN read still did not answer (the file
   * rewritten whole); a sample already read with FIN in full is left as it is.
   */
  replace(height: number, sample: PoolSample, incomplete?: boolean): void
  /** Drops what is older than RECORD_RETENTION_BLOCKS below `tip` (and beyond MAX_RECORDS), rewriting the file once enough was dropped. */
  prune(tip: number): void
  /** The recorded bucket ends, ascending (tests, the status). */
  heights(): number[]
}

/**
 * The recordings in `file` (created with its directory, mode 0600): read back at creation, a line that does not read back (torn by a
 * crash, or changed) dropped and counted, the file then rewritten without it before anything is appended. Without `file`, memory only.
 */
export const createPoolRecorder = (config: {
  file?: string; metrics?: V2RelayMetrics; log?: (line: string) => void; clock?: () => number
  /**
   * FU-N9: `count` for the old recordings (bucket ends older than RECORD_RETENTION_BLOCKS): kept up to `maxRecords` (MAX_OLD_RECORDS),
   * never dropped for their age. `window` (the default): the retention below the tip, and MAX_RECORDS.
   */
  keep?: 'window' | 'count'
  maxRecords?: number
}): PoolRecorder => {
  const metrics = config.metrics ?? noRelayMetrics
  const clock = config.clock ?? Date.now
  const byCount = config.keep === 'count'
  const maxRecords = config.maxRecords ?? (byCount ? MAX_OLD_RECORDS : MAX_RECORDS)
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) throw new Error('Invalid pool recorder bound')
  const samples = new Map<number, PoolSample>()
  const incompletes = new Set<number>()
  /** FU-REVIEW1-FIX node: the samples read with FIN's markets (`f: 1`). */
  const finReads = new Set<number>()
  /** A recorded height gone (pruned, or over the bound), with its marks. */
  const forget = (height: number) => {
    samples.delete(height)
    incompletes.delete(height)
    finReads.delete(height)
  }
  let dropped = 0
  let lastWarning = -Infinity
  const warn = (line: string) => {
    if (!config.log || clock() - lastWarning < 3_600_000) return
    lastWarning = clock()
    config.log(line)
  }
  /** The whole recording, written to a temporary file, synced, and renamed over the file (a crash leaves the old one or the new one). */
  const rewrite = () => {
    if (!config.file) return
    const temporary = `${config.file}.tmp`
    const descriptor = openSync(temporary, 'w', 0o600)
    try {
      const lines = [...samples].sort(([a], [b]) => a - b).map(([height, sample]) => lineOf(height, sample, incompletes.has(height), finReads.has(height))).join('')
      if (lines) writeSync(descriptor, lines)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    renameSync(temporary, config.file)
    dropped = 0
  }
  if (config.file) {
    mkdirSync(dirname(config.file), { recursive: true, mode: 0o700 })
    rmSync(`${config.file}.tmp`, { force: true })
    if (existsSync(config.file)) {
      const descriptor = openSync(config.file, 'r')
      let text: string
      try {
        if (!fstatSync(descriptor).isFile()) throw new Error('The pool-depth recording is not a regular file')
        text = readFileSync(descriptor, 'utf8')
      } finally {
        closeSync(descriptor)
      }
      let bad = 0
      let marksDropped = 0
      const lines = text.split('\n')
      // A last line without its newline was cut off while it was written.
      const torn = lines.pop() !== ''
      if (torn) bad++
      for (const line of lines) {
        const parsed = parseLine(line)
        if (!parsed || samples.has(parsed.height)) {
          bad++
          continue
        }
        samples.set(parsed.height, parsed.sample)
        if (parsed.incomplete) incompletes.add(parsed.height)
        if (parsed.fin) finReads.add(parsed.height)
        if (parsed.marksDropped) marksDropped++
      }
      // FU-REVIEW2-FIX node: kept as unmarked (read again for FIN); the line is written unmarked at the next rewrite.
      if (marksDropped > 0) metrics.count('own_funds.prices.marks_dropped', marksDropped)
      while (samples.size > maxRecords) {
        forget(Math.min(...samples.keys()))
        bad++
      }
      if (bad > 0) {
        metrics.count('own_funds.prices.corrupt', bad)
        warn('Relayer node: the pool-depth recording had lines that did not read back; they were dropped and the file was rewritten')
        rewrite()
      }
    }
  }
  return {
    get: height => samples.get(height),
    record(height, sample, incomplete = false, fin = false) {
      if (!isBucketEnd(height) || samples.has(height)) return
      samples.set(height, sample)
      // FU-N9: the old recordings keep their bound at every write (no prune by the tip drops them).
      if (byCount && samples.size > maxRecords) {
        while (samples.size > maxRecords) {
          forget(Math.min(...samples.keys()))
          dropped++
        }
        if (!samples.has(height)) return
      }
      if (fin) finReads.add(height)
      if (incomplete) {
        incompletes.add(height)
        metrics.count('own_funds.prices.fin_incomplete')
      }
      metrics.count('own_funds.prices.recorded')
      if (!config.file) return
      try {
        const descriptor = openSync(config.file, 'a', 0o600)
        try {
          writeSync(descriptor, lineOf(height, sample, incomplete, fin))
          fsyncSync(descriptor)
        } finally {
          closeSync(descriptor)
        }
      } catch (_error) {
        metrics.count('own_funds.prices.record_failed')
        warn('Relayer node: a pool-depth recording could not be written; the sample is kept in memory and written again with the next rewrite')
        dropped = Math.max(dropped, REWRITE_AFTER_DROPPED)
      }
    },
    incomplete: height => incompletes.has(height),
    finRead: height => finReads.has(height),
    replace(height, sample, incomplete = false) {
      const recorded = samples.get(height)
      // FINAL-REVIEW3-FIX node: a line read with FIN in full before the cut marks is read again for them too.
      if (!recorded || (!incompletes.has(height) && finReads.has(height) && recorded.has(FIN_MARKS_KEY))) return
      samples.set(height, mergeFin(recorded, sample))
      if (!finReads.has(height)) metrics.count('own_funds.prices.fin_merged')
      finReads.add(height)
      if (incomplete) incompletes.add(height)
      else {
        incompletes.delete(height)
        metrics.count('own_funds.prices.fin_completed')
      }
      try {
        rewrite()
      } catch (_error) {
        metrics.count('own_funds.prices.record_failed')
        warn('Relayer node: the pool-depth recording could not be rewritten; it is tried again at the next check')
        dropped = Math.max(dropped, REWRITE_AFTER_DROPPED)
      }
    },
    prune(tip) {
      const oldest = tip - RECORD_RETENTION_BLOCKS
      for (const height of [...samples.keys()]) {
        if (!byCount && height < oldest) {
          forget(height)
          dropped++
        }
      }
      while (samples.size > maxRecords) {
        forget(Math.min(...samples.keys()))
        dropped++
      }
      if (dropped >= REWRITE_AFTER_DROPPED) {
        try {
          rewrite()
        } catch (_error) {
          metrics.count('own_funds.prices.record_failed')
          warn('Relayer node: the pool-depth recording could not be rewritten; it is tried again at the next check')
        }
      }
    },
    heights: () => [...samples.keys()].sort((a, b) => a - b),
  }
}

export { withFinFallback } from './fundingSources'

const sameAnswer = (answers: readonly unknown[]): boolean => {
  const key = (value: unknown) => JSON.stringify(value, (_name, item: unknown) => (typeof item === 'bigint' ? item.toString() : item))
  return answers.every(answer => key(answer) === key(answers[0]))
}
/**
 * FINAL-GAP KI-N3: THORNode's pools over two or more archive RPCs (the CLI's trust rule, reindexAccount.ts archiveSetProblem): every
 * archive answers, and every answer is the same (the pools sorted by asset), or there is none (`providers_disagree`). One archive (the
 * operator's own) is itself.
 */
export const agreeingPools = (sources: readonly ThornodePools[]): ThornodePools => {
  if (sources.length === 1) return sources[0]
  if (sources.length === 0) throw new Error('No archive RPC')
  return {
    height: async () => Math.min(...await Promise.all(sources.map(source => source.height()))),
    async pools(height) {
      const answers = (await Promise.all(sources.map(source => source.pools(height)))).map(pools => [...pools].sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0)))
      if (!sameAnswer(answers)) throw new FundingSourcesUnavailableError('The archive RPCs disagree on the pools', 'providers_disagree')
      return answers[0]
    },
  }
}
/** FINAL-GAP KI-N3: FIN's books over the archive RPCs, as agreeingPools: every archive the same book, or none. */
export const agreeingBooks = (books: ReadonlyArray<FinMarkets['book']>): FinMarkets['book'] => {
  if (books.length === 0) throw new Error('No archive RPC')
  return async (contract, height, offset) => {
    const answers = await Promise.all(books.map(book => book(contract, height, offset)))
    if (!sameAnswer(answers)) throw new FundingSourcesUnavailableError('The archive RPCs disagree on a FIN book', 'providers_disagree')
    return answers[0]
  }
}

/** The file of one tracing RPC's recordings: named by a hash of the RPC's origin (no URL in a file name), under the state directory. */
export const poolRecordFile = (stateDir: string, rpc: string): string =>
  join(stateDir, 'pool-depths', `${createHash('sha256').update(new URL(rpc).origin).digest('hex').slice(0, 16)}.jsonl`)
/** FU-N9: the old recordings of one tracing RPC (bucket ends older than the retention, `keep: 'count'`), beside its recordings. */
export const poolOldRecordFile = (stateDir: string, rpc: string): string => poolRecordFile(stateDir, rpc).replace(/\.jsonl$/, '.old.jsonl')

export type ThornodePriceReference = PriceReference & {
  /** One check of the recorder: the latest completed bucket ends THORNode still holds, recorded where they are not yet (and the prune). */
  check(): Promise<void>
  /** The recorder's checks every RECORD_CHECK_MS (the first at once: the backfill at start). */
  start(): void
  stop(): void
}

/**
 * The reference price of the header over one tracing RPC's THORNode (`pools`) and its recordings (`recorder`). Never throws: whatever
 * cannot be read is a miss, and the denomination is unpriced.
 */
export const createThornodePrices = (config: {
  pools: ThornodePools
  /** K-N5: FIN's markets, for tokens with no THORChain pool (recorded with the pools). */
  fin?: FinMarkets
  /**
   * FINAL-GAP KI-N3: the operator's archive RPCs (HOPS_OWN_FUNDS_ARCHIVE_RPCS, agreeingPools / agreeingBooks): a bucket end THORNode no
   * longer holds (the old payouts of an account the archive backfill read) is read from them, the pools and FIN's books at that height.
   */
  archive?: { pools: ThornodePools; books?: FinMarkets['book'] }
  /** FINAL-GAP KI-N1: FIN's range only, never a pool's (a Midgard node's fallback, withFinFallback: its pools are Midgard's). */
  finOnly?: boolean
  recorder?: PoolRecorder
  /**
   * FU-N9: where bucket ends older than RECORD_RETENTION_BLOCKS go once read in full (from the archive, or THORNode's own history),
   * `createPoolRecorder({ keep: 'count' })`: a later reading prices them with no question (`recorded`). Without it they are read again each time.
   */
  oldRecorder?: PoolRecorder
  metrics?: V2RelayMetrics
  clock?: () => number
  intervalMs?: number
}): ThornodePriceReference => {
  const metrics = config.metrics ?? noRelayMetrics
  const clock = config.clock ?? Date.now
  const recorder = config.recorder ?? createPoolRecorder({ metrics, clock })
  const intervalMs = config.intervalMs ?? RECORD_CHECK_MS
  const count = (name: string) => metrics.count(`own_funds.prices.${name}`)
  /**
   * A sample as read, and (FINAL-REVIEW2-FIX node) whether FIN's part of it was read in full: FIN's list of pairs and every book it needed
   * answered (`finReading`'s `complete`), by this reference with FIN. Only such a sample can say that FIN prices a token nowhere.
   */
  type EndRead = { sample: PoolSample | undefined; full: boolean }
  /** Bucket ends being read from THORNode, so that two readings ask once. */
  const reading = new Map<number, Promise<EndRead>>()
  let tip: { height: number; at: number } | undefined
  let tipSample: { height: number; at: number; sample: Promise<EndRead> } | undefined
  /** The Available pools at a height, and (K-N5) FIN's ranges of the tokens with none. */
  /** `complete` (FINAL-GAP KI-N1): false when a FIN read did not answer (finReading). */
  const readSample = async (height: number, archive?: NonNullable<typeof config.archive>): Promise<{ sample: PoolSample; complete: boolean }> => {
    const pools = availablePools(await (archive ?? config).pools.pools(height))
    if (!config.fin) return { sample: pools, complete: true }
    const markets = config.fin
    const books = archive?.books
    const fin = await finReading(books ? { pairs: at => markets.pairs(at), book: (contract, at, offset) => books(contract, at, offset) } : markets, height, pools)
    if (fin.entries.size) count('fin')
    // FINAL-REVIEW3-FIX node: the cut marks (finCutKey), and that this sample carries them.
    const marks: Array<[string, readonly [bigint, bigint]]> = [[FIN_MARKS_KEY, [1n, 1n]]]
    // POST-REVIEW2-FIX node (review 2, thornodePrices.ts:581): the token marks only while the sample stays within MAX_POOLS entries (pools,
    // ranges, the two read marks); past that one mark for every token (FIN_LIST_CUT_KEY: no token gets a "no market" answer from the
    // sample), so that its line reads back (MAX_LINE_KEYS). Before, the pairs listed beyond MAX_FIN_PAIRS added a mark for each token they
    // name with no bound, and a line past MAX_POOLS entries was dropped as corrupt at the next start.
    const tokens = [...fin.cuts].filter(token => finName(token) !== undefined)
    const folded = tokens.length > 0 && pools.size + fin.entries.size + 2 + tokens.length > MAX_POOLS
    if (fin.listCut || folded) marks.push([FIN_LIST_CUT_KEY, [1n, 1n]])
    if (!folded) for (const token of tokens) marks.push([finCutKey(token), [1n, 1n]])
    else count('fin_cut_folded')
    if (fin.listCut || fin.cuts.size) count('fin_cut')
    return { sample: new Map([...pools, ...fin.entries, ...marks]), complete: fin.complete }
  }

  /**
   * The latest height whose state THORNode holds for certain: the one below its status's tip (the tip's own state may not be committed
   * yet). Read again after TIP_TTL_MS, or sooner when it is below the payout's height.
   */
  const latest = async (atLeast: number): Promise<number> => {
    if (tip && clock() - tip.at < TIP_TTL_MS && tip.height >= atLeast) return tip.height
    const height = (await config.pools.height()) - 1
    tip = { height, at: clock() }
    return height
  }
  /** A completed bucket end's sample: recorded, else THORNode's history (then recorded, within the retention); undefined when neither has it. */
  const recordedAt = (height: number): PoolSample | undefined => recorder.get(height) ?? config.oldRecorder?.get(height)
  /** The recordings that hold `height` (the 400 days', else the old ones). */
  const holderOf = (height: number): PoolRecorder | undefined =>
    (recorder.get(height) !== undefined ? recorder : config.oldRecorder?.get(height) !== undefined ? config.oldRecorder : undefined)
  /**
   * FINAL-GAP KI-N1, FU-REVIEW1-FIX node: a recorded sample without FIN's full reading, which a reference with FIN reads again for them:
   * one whose FIN read did not answer (`i`), or one a recorder without FIN wrote (no `f`: an older node's line holds the pools only, so
   * a token with no THORChain pool stayed unpriced at that bucket end). Without FIN nothing is.
   */
  const finStale = (height: number): boolean => {
    if (!config.fin) return false
    const holder = holderOf(height)
    // FINAL-REVIEW3-FIX node: also one read with FIN before the cut marks (an older node's line): whether its read was cut is not known.
    return holder !== undefined && (holder.incomplete(height) || !holder.finRead(height) || holder.get(height)?.has(FIN_MARKS_KEY) !== true)
  }
  if (config.fin) {
    const unread = [recorder, config.oldRecorder].reduce((sum, item) => sum + (item ? item.heights().filter(height => !item.finRead(height)).length : 0), 0)
    if (unread > 0) metrics.count('own_funds.prices.fin_unread', unread)
  }
  /**
   * A completed bucket end's sample (`recordedAt`, else THORNode's history, else the archives). `wantFin` (FU-REVIEW1-FIX node): a
   * recorded sample without FIN's full reading (`finStale`) is read again, FIN's keys merged into the recording (its pools kept); when
   * no source answers, the recorded sample as it is.
   */
  const bucketEnd = (height: number, chainTip: number, wantFin = false): Promise<PoolSample | undefined> =>
    endRead(height, chainTip, wantFin).then(read => read.sample)
  /** `bucketEnd` with whether FIN's part was read in full (a recorded end: marked neither incomplete nor without FIN). */
  const endRead = (height: number, chainTip: number, wantFin = false): Promise<EndRead> => {
    const known = recordedAt(height)
    const knownFull = (): boolean => config.fin !== undefined && known !== undefined && !finStale(height)
    if (known && !(wantFin && finStale(height))) {
      count('hit')
      return Promise.resolve({ sample: known, full: knownFull() })
    }
    const running = reading.get(height)
    if (running) return running
    const read = (async () => {
      try {
        let read: { sample: PoolSample; complete: boolean }
        try {
          read = await readSample(height)
        } catch (error) {
          // FINAL-GAP KI-N3: a height THORNode pruned, from the archives.
          if (!config.archive || !isPrunedHeight(error)) throw error
          count('pruned')
          read = await readSample(height, config.archive)
          count('archive')
        }
        count('history')
        if (known) {
          // FU-REVIEW1-FIX node: read again for FIN; the 400 days' recordings keep a partial FIN read too (marked, read again later),
          // the old ones only a full one (FU-N9).
          count('fin_reread')
          const holder = holderOf(height)
          const full = config.fin !== undefined && read.complete
          if (holder && (read.complete || (holder === recorder && !holder.finRead(height)))) {
            holder.replace(height, read.sample, !read.complete)
            return { sample: holder.get(height) ?? mergeFin(known, read.sample), full }
          }
          // Not kept: this answer still takes the FIN keys the reading has, over the recorded ones.
          return { sample: new Map([...known, ...[...read.sample].filter(([key]) => isFinKey(key))]), full }
        }
        if (chainTip - height <= RECORD_RETENTION_BLOCKS) recorder.record(height, read.sample, !read.complete, config.fin !== undefined)
        // FU-N9: older than the retention, kept in the old recordings once read in full (a FIN read that did not answer is asked again).
        else if (read.complete && config.oldRecorder) {
          config.oldRecorder.record(height, read.sample, false, config.fin !== undefined)
          count('recorded_old')
        }
        return { sample: read.sample, full: config.fin !== undefined && read.complete }
      } catch (error) {
        if (isPrunedHeight(error)) count('pruned')
        count('miss')
        return { sample: known, full: knownFull() }
      } finally {
        reading.delete(height)
      }
    })()
    reading.set(height, read)
    return read
  }
  /** The pools at the tip, while the payout's bucket is not over: never recorded, and read again once it is TIP_TTL_MS old. */
  const atTip = (height: number): Promise<PoolSample | undefined> => tipRead(height).then(read => read.sample)
  const tipRead = (height: number): Promise<EndRead> => {
    if (tipSample && tipSample.height === height && clock() - tipSample.at < TIP_TTL_MS) return tipSample.sample
    const sample = readSample(height).then(read => {
      count('tip')
      return { sample: read.sample as PoolSample | undefined, full: config.fin !== undefined && read.complete }
    }, () => {
      count('miss')
      return { sample: undefined, full: false }
    })
    tipSample = { height, at: clock(), sample }
    return sample
  }
  const priceIn = (sample: PoolSample | undefined, pool: string): Rational | undefined => {
    const depths = sample?.get(pool)
    if (!depths || depths[0] <= 0n || depths[1] < MIN_POOL_RUNE_DEPTH) return undefined
    return { num: depths[1], den: depths[0] }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let checking: Promise<void> | undefined
  const check = async (): Promise<void> => {
    if (checking) return checking
    checking = (async () => {
      let chainTip: number
      try {
        // The latest height whose state THORNode holds for certain (`latest`).
        chainTip = (await config.pools.height()) - 1
      } catch (_error) {
        return
      }
      recorder.prune(chainTip)
      config.oldRecorder?.prune(chainTip)
      // The latest completed bucket end, then back over the bucket ends THORNode may still hold; the first it no longer has ends the walk.
      const last = Math.floor((chainTip + 1) / PRICE_BUCKET_BLOCKS) * PRICE_BUCKET_BLOCKS - 1
      // FINAL-GAP KI-N1: a bucket end recorded while a FIN read did not answer is read again (a few a check) and, read in full, replaces it.
      // FU-REVIEW1-FIX node: likewise one a recorder without FIN wrote (`finStale`): FIN's keys merged in, its pools kept.
      let rereads = 0
      const reread = async (height: number) => {
        const read = await readSample(height)
        rereads++
        count('fin_reread')
        if (read.complete || !recorder.finRead(height)) recorder.replace(height, read.sample, !read.complete)
      }
      let lowest = last + PRICE_BUCKET_BLOCKS
      let pruned = false
      for (let height = last, buckets = 0; height >= 1 && buckets < MAX_BACKFILL_BUCKETS && chainTip - height <= RECORD_RETENTION_BLOCKS;
        height -= PRICE_BUCKET_BLOCKS, buckets++) {
        lowest = height
        const known = recorder.get(height) !== undefined
        if (known && (!finStale(height) || rereads >= MAX_FIN_REREADS_PER_CHECK)) continue
        try {
          if (known) await reread(height)
          else {
            const read = await readSample(height)
            recorder.record(height, read.sample, !read.complete, config.fin !== undefined)
          }
        } catch (error) {
          if (isPrunedHeight(error)) count('pruned')
          pruned = true
          break
        }
      }
      // FU-REVIEW1-FIX node: the recordings below the backfill's walk, newest first, while THORNode holds them (the first it no longer
      // has ends it), within the same few a check.
      if (!pruned && config.fin) {
        for (const height of recorder.heights().reverse()) {
          if (rereads >= MAX_FIN_REREADS_PER_CHECK) break
          if (height >= lowest || !finStale(height)) continue
          try {
            await reread(height)
          } catch (error) {
            if (isPrunedHeight(error)) count('pruned')
            break
          }
        }
      }
    })().finally(() => { checking = undefined })
    return checking
  }
  const schedule = (delayMs: number) => {
    if (!running) return
    timer = setTimeout(() => { void check().finally(() => schedule(intervalMs)) }, delayMs)
    timer.unref?.()
  }

  return {
    // K-N3: both bucket ends of the payout's price recorded: answered from memory, no question to THORNode (a tip sample never is).
    // FU-REVIEW1-FIX node: a price FIN's range gives (no THORChain pool in either end) from ends read with FIN in full only; a recorded end
    // without that is read again (runePrice), a lookup.
    recorded(denom, height) {
      if (denom === 'rune') return true
      const pool = poolOfDenom(denom)
      if ((!pool && !(config.fin && finName(denom))) || !Number.isSafeInteger(height) || height < 1) return false
      const before = Math.floor(height / PRICE_BUCKET_BLOCKS) * PRICE_BUCKET_BLOCKS - 1
      const first = before >= 1 ? recordedAt(before) : undefined
      const second = before >= 1 ? recordedAt(before + PRICE_BUCKET_BLOCKS) : undefined
      if (!first || !second) return false
      if (pool && (first.has(pool) || second.has(pool))) return true
      return !finStale(before) && !finStale(before + PRICE_BUCKET_BLOCKS)
    },
    async runePrice(denom, height) {
      if (denom === 'rune') return { low: { num: 1n, den: 1n }, high: { num: 1n, den: 1n } }
      const pool = poolOfDenom(denom)
      if ((!pool && !(config.fin && finName(denom))) || !Number.isSafeInteger(height) || height < 1) return undefined
      try {
        const before = Math.floor(height / PRICE_BUCKET_BLOCKS) * PRICE_BUCKET_BLOCKS - 1
        if (before < 1) {
          count('miss')
          return undefined
        }
        const end = before + PRICE_BUCKET_BLOCKS
        const chainTip = await latest(height)
        // The RPC is behind the payout: nothing it says is a sample after it.
        if (chainTip < height) {
          count('miss')
          return undefined
        }
        let [first, second] = await Promise.all([bucketEnd(before, chainTip), end <= chainTip ? bucketEnd(end, chainTip) : atTip(chainTip)])
        const a = pool ? priceIn(first, pool) : undefined
        const b = pool ? priceIn(second, pool) : undefined
        if (!a || !b) {
          // K-N5: no THORChain pool in either sample: FIN's range, the lower low and the higher high of the two samples.
          if (!config.fin || !finName(denom) || (pool && (first?.has(pool) || second?.has(pool)))) return undefined
          // FU-REVIEW1-FIX node: a recorded end without FIN's full reading is read again for FIN's keys (THORNode's history, the archives).
          ;[first, second] = await Promise.all([finStale(before) ? bucketEnd(before, chainTip, true) : first,
            end <= chainTip && finStale(end) ? bucketEnd(end, chainTip, true) : second])
          const lows = [priceIn(first, finLowKey(denom)), priceIn(second, finLowKey(denom))]
          const highs = [priceIn(first, finHighKey(denom)), priceIn(second, finHighKey(denom))]
          if (lows.some(item => !item) || highs.some(item => !item)) return undefined
          const [l1, l2] = lows as Rational[]
          const [h1, h2] = highs as Rational[]
          count('fin_priced')
          return { low: below(l1, l2) ? l1 : l2, high: below(h1, h2) ? h2 : h1 }
        }
        if (config.finOnly) return undefined
        const aLower = a.num * b.den <= b.num * a.den
        const range: PriceRange = { low: aLower ? a : b, high: aLower ? b : a }
        return range
      } catch (_error) {
        count('miss')
        return undefined
      }
    },
    // FINAL-REVIEW2-FIX node: "no market" as this reference knows it, from the samples its price would use (the bucket end before the block's
    // and the block's own end, or the tip while that bucket runs), each with FIN read in full: true only when neither prices the token;
    // false when one does (also one end only, which prices nothing yet is a market); undefined for every miss: a pruned end nothing
    // recorded, a FIN read that did not answer, the RPC behind the block, a failed status read. Never a guess (review 2: a miss read as none).
    async noMarket(denom, height) {
      if (denom === 'rune' || poolOfDenom(denom) !== undefined) return false
      if (!config.fin || !finName(denom) || !Number.isSafeInteger(height) || height < 1) return undefined
      try {
        const before = Math.floor(height / PRICE_BUCKET_BLOCKS) * PRICE_BUCKET_BLOCKS - 1
        if (before < 1) return undefined
        const end = before + PRICE_BUCKET_BLOCKS
        const chainTip = await latest(height)
        if (chainTip < height) {
          count('miss')
          return undefined
        }
        const ends = await Promise.all([endRead(before, chainTip, true), end <= chainTip ? endRead(end, chainTip, true) : tipRead(chainTip)])
        if (ends.some(read => read.sample?.has(finLowKey(denom)) || read.sample?.has(finHighKey(denom)))) return false
        if (!ends.every(read => read.full && read.sample !== undefined)) return undefined
        // FINAL-REVIEW3-FIX node: a read cut short for this token (or for every token: the list of pairs), or one without the marks, cannot tell.
        if (!ends.every(read => read.sample!.has(FIN_MARKS_KEY) && !read.sample!.has(FIN_LIST_CUT_KEY) && !read.sample!.has(finCutKey(denom)))) {
          count('fin_cut_unknown')
          return undefined
        }
        count('no_market')
        return true
      } catch (_error) {
        count('miss')
        return undefined
      }
    },
    // FINAL-REVIEW2-FIX node: one of FIN's pairs of Rujira's own (`trusted`), made at or before the block; anything else, or a list that
    // cannot be read, is no market venue. FINISH-FIX2 node: from a list that holds the block (before: up to FIN_PAIRS_TTL_MS old, so a
    // pair made after the last listing was none for up to an hour); an RPC behind the block says nothing of it (as noMarket), and asks
    // for no listing.
    async finPair(contract, height) {
      if (!config.fin || !Number.isSafeInteger(height) || height < 1) return false
      try {
        if (await latest(height) < height) return false
        const pair = (await config.fin.pairs(height)).find(item => item.contract === contract)
        return pair?.trusted === true && (pair.created === undefined || pair.created <= height)
      } catch (_error) {
        return false
      }
    },
    check,
    start() {
      if (running) return
      running = true
      schedule(0)
    },
    stop() {
      running = false
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}
