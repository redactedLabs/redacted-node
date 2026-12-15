import { createHash } from 'node:crypto'

import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import {
  createFundingChain, createMidgardClient, createPoolPrices, FundingChain, FundingMidgard, FundingSourceReader, fundingSourceReader,
  FundingSourcesAnswerTooLargeError, FundingSourcesTooManyError, FundingSourcesUnavailableError, IndexedTx, MidgardAction, MidgardTransfer,
  PriceRange, PriceReference, Rational, TxEvent, withFinFallback,
} from './fundingSources'
import type { CallTxSearch } from './shieldSenders'
import type { ThornodeStreamingSwap, ThornodeSwap, ThornodeSwapQueries } from './thornodeSwapQueue'
import { SelfOnlyContracts, UserPricedContracts } from './userPriced'

/**
 * Index mode `providers` (docs/node-operator.md, "Index modes"): the history behind shields and deposits comes from two independent
 * third parties, each a tracing RPC and a Midgard, instead of the operator's own. Their answers carry no proofs, so the node asks both of
 * everything it reads and acts only on what they answer alike. One that does not answer, answers otherwise, or is far behind the other
 * makes the reading unavailable (a `503` that nothing was signed on, like any other missing basis); it never makes it a pass.
 *
 * The agreement is made on the primitives the reader reads through (`FundingChain`, `FundingMidgard`), pinned to heights both sources
 * have reached, so that everything the reader concludes rests on answers the two gave alike: a transaction one of them hides, an event
 * one of them changes, a balance one of them misstates is no longer a reading.
 *
 * What this does not give: two sources that are one in effect (the same company behind both, the same node software with the same bug)
 * still agree on a wrong answer. That is why the node signs every deposit attestation of this mode under the degraded domain (nodeApi.ts),
 * and why own-funds attestations are off unless the operator turns them on.
 */

/** Tips of the sources further apart than this many blocks (about a minute) are no basis: one of them is behind. */
export const MAX_TIP_SKEW_BLOCKS = 10
/** Rounds of pages one call of `actions` reads before it gives up (each source's pages can lie wholly above the height both have aggregated). */
export const MAX_MIDGARD_ROUNDS = 6

export type AgreementHooks = {
  metrics?: V2RelayMetrics
  /** One fixed-text line at most an hour per kind of trouble (never a URL, an address or an answer). */
  log?: (line: string) => void
  clock?: () => number
  /**
   * Whose answers are compared, for the counters and the lines: `providers` (REDACTED_NODE_INDEX=providers, the default; counted as
   * `screening.providers.*`) or `own_funds_rpcs` (a light node's two tracing RPCs, which every own-funds reading goes through,
   * REDACTED_SCREENING_TX_SEARCH_RPC_2; counted as `screening.own_funds_rpcs.*`).
   */
  sources?: 'providers' | 'own_funds_rpcs'
}

const text = (value: string | Uint8Array): string => (typeof value === 'string' ? value : new TextDecoder().decode(value))
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const eventsOf = (events: readonly TxEvent[]) => events.map(event => [event.type, event.attributes.map(attribute => [text(attribute.key), text(attribute.value)])])
const txOf = (tx: IndexedTx) => [tx.height, tx.index ?? null, tx.hash ?? null, tx.code, eventsOf(tx.events)]
const transferOf = (transfer: MidgardTransfer) =>
  [transfer.address, transfer.coins.map(coin => [coin.asset, coin.amount]), transfer.height ?? null, transfer.txID ?? null]
/** What the reader reads of a Midgard action (its `metadata` is nothing it uses, and differs between versions of Midgard). */
const actionKey = (action: MidgardAction): string =>
  JSON.stringify([action.height, action.type, action.status, action.in.map(transferOf), action.out.map(transferOf)])

/**
 * Asks every source and keeps the answers together: every one must answer, or the sources are unavailable. All of them saying the
 * history is beyond what a node reads is itself the answer (a bound, never a guess); a mix is unavailable.
 */
const createAsker = (count: number, hooks: AgreementHooks) => {
  const metrics = hooks.metrics ?? noRelayMetrics
  const clock = hooks.clock ?? Date.now
  const lastLine = new Map<string, number>()
  const note = (kind: string, line: string) => {
    const now = clock()
    if (!hooks.log || now - (lastLine.get(kind) ?? -Infinity) < 3_600_000) return
    lastLine.set(kind, now)
    hooks.log(line)
  }
  const rpcs = hooks.sources === 'own_funds_rpcs'
  const prefix = rpcs ? 'screening.own_funds_rpcs' : 'screening.providers'
  const unavailable = (label: string): never => {
    metrics.count(`${prefix}.unavailable`)
    note('unavailable', rpcs
      ? `Relayer node: a tracing RPC of own funds did not answer (${label}); no own funds are read until both do`
      : `Relayer node: an index source did not answer (${label}); nothing is read on the index providers until both do`)
    throw new FundingSourcesUnavailableError('An index source did not answer', 'providers_unavailable')
  }
  const disagree = (label: string): never => {
    metrics.count(`${prefix}.disagree.${label}`)
    note('disagree', rpcs
      ? `Relayer node: the two tracing RPCs of own funds answer ${label} differently; no own funds are read until they agree`
      : `Relayer node: the index providers answer ${label} differently; nothing is read on them until they agree`)
    throw new FundingSourcesUnavailableError('The index sources disagree', 'providers_disagree')
  }
  const behind = (label: string): never => {
    metrics.count(`${prefix}.behind`)
    note('behind', rpcs
      ? 'Relayer node: one tracing RPC of own funds is far behind the other; no own funds are read until it has caught up'
      : 'Relayer node: an index provider is far behind the other; nothing is read on them until it has caught up')
    throw new FundingSourcesUnavailableError('An index source is behind the others', 'providers_behind')
  }
  /** Every source's answer to `call`, in order. */
  const answers = async <T>(label: string, call: (index: number) => Promise<T>): Promise<T[]> => {
    const settled = await Promise.allSettled(Array.from({ length: count }, (_, index) => call(index)))
    const failed = settled.flatMap(item => (item.status === 'rejected' ? [item.reason] : []))
    if (failed.length === 0) return settled.map(item => (item as PromiseFulfilledResult<T>).value)
    if (failed.length === count) {
      if (failed.every(error => error instanceof FundingSourcesAnswerTooLargeError)) throw failed[0]
      if (failed.every(error => error instanceof FundingSourcesTooManyError)) throw new FundingSourcesTooManyError()
    }
    return unavailable(label)
  }
  /** The answer every source gave alike (equal `key`); the first source's value. */
  const same = async <T>(label: string, call: (index: number) => Promise<T>, key: (value: T) => string): Promise<T> => {
    const values = await answers(label, call)
    const first = key(values[0])
    if (values.some(value => key(value) !== first)) return disagree(label)
    return values[0]
  }
  return { answers, same, disagree, unavailable, behind }
}

export const createAgreeingChain = (sources: readonly FundingChain[], hooks: AgreementHooks = {}): FundingChain => {
  if (sources.length < 2) throw new Error('Index sources need two providers to agree')
  const ask = createAsker(sources.length, hooks)
  return {
    async height() {
      const heights = await ask.answers('height', index => sources[index].height())
      if (!heights.every(height => Number.isSafeInteger(height) && height >= 1)) return ask.disagree('height')
      // The height both have reached: the reading is pinned below it, where each has its index.
      if (Math.max(...heights) - Math.min(...heights) > MAX_TIP_SKEW_BLOCKS) return ask.behind('height')
      return Math.min(...heights)
    },
    // The first block both hold is the later of their first blocks: history before it is read in part by one of them.
    ...(sources.every(source => source.earliestHeight) ? {
      earliestHeight: async () => {
        const firsts = await ask.answers('earliest_height', index => sources[index].earliestHeight!())
        if (!firsts.every(first => Number.isSafeInteger(first) && first >= 0)) return ask.disagree('earliest_height')
        return Math.max(...firsts)
      },
    } : {}),
    blockTxCount: height => ask.same('block_tx_count', index => sources[index].blockTxCount(height), String),
    balances: (address, height) => ask.same('balances', index => sources[index].balances(address, height),
      balances => JSON.stringify([...balances].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([denom, amount]) => [denom, amount.toString()]))),
    search: (query, page, perPage) => ask.same('search', index => sources[index].search(query, page, perPage),
      result => digest([result.totalCount, result.txs.map(txOf)])),
    blockSearch: (query, page, perPage) => ask.same('block_search', index => sources[index].blockSearch(query, page, perPage),
      result => digest([result.totalCount, result.heights])),
    blockEvents: height => ask.same('block_events', index => sources[index].blockEvents(height), events => digest(eventsOf(events))),
    isSubwallet: address => ask.same('is_subwallet', index => sources[index].isSubwallet(address), String),
    contractCreator: address => ask.same('contract_creator', index => sources[index].contractCreator(address), creator => creator ?? ''),
    knownRoot: (root, height) => ask.same('known_root', index => sources[index].knownRoot(root, height), String),
    ...(sources.every(source => source.contractCode) ? {
      contractCode: (address: string) => ask.same('contract_code', index => sources[index].contractCode!(address), code => code ?? ''),
    } : {}),
    // FU-REVIEW4 H1: a contract's creator, admin and code history at a height, and a code id's checksum, alike on every source.
    ...(sources.every(source => source.contractRecord && source.codeChecksum) ? {
      contractRecord: (address: string, height: number) => ask.same('contract_record', index => sources[index].contractRecord!(address, height), record =>
        (record === undefined ? '' : JSON.stringify([record.creator, record.admin ?? null, record.complete, record.height, record.codes.map(code => [code.codeId, code.height])]))),
      codeChecksum: (codeId: string) => ask.same('code_checksum', index => sources[index].codeChecksum!(codeId), checksum => checksum ?? ''),
    } : {}),
    ...(sources.every(source => source.contractCreationHeight) ? {
      contractCreationHeight: (address: string) =>
        ask.same('contract_creation', index => sources[index].contractCreationHeight!(address), height => (height === undefined ? '' : String(height))),
    } : {}),
    ...(sources.every(source => source.blockTime) ? {
      blockTime: (height: number) => ask.same('block_time', index => sources[index].blockTime!(height), String),
    } : {}),
    // REVIEW2-node L1: THORNode's record of a TCY stake, alike on every source.
    ...(sources.every(source => source.tcyStake) ? {
      tcyStake: (address: string, height: number) => ask.same('tcy_stake', index => sources[index].tcyStake!(address, height), String),
    } : {}),
  }
}

/** Where each source stands in a stream of Midgard's actions (newest first), for the token that carries it between two calls. */
type MidgardPosition = {
  /** The token of the next page; null: the first page. */
  next: string | null
  /** No page beyond what is in `held`. */
  ended: boolean
  /** Actions of a page not yet given on (the sources' pages begin and end at different actions). */
  held: MidgardAction[]
}

const encodePositions = (positions: readonly MidgardPosition[]): string => Buffer.from(JSON.stringify(positions)).toString('base64url')
const decodePositions = (token: string, count: number): MidgardPosition[] | undefined => {
  try {
    const positions = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as MidgardPosition[]
    const valid = Array.isArray(positions) && positions.length === count && positions.every(position =>
      !!position && (position.next === null || typeof position.next === 'string') && typeof position.ended === 'boolean' && Array.isArray(position.held))
    return valid ? positions : undefined
  } catch (_error) {
    return undefined
  }
}

/**
 * Midgard through every source. Its height is the lowest of theirs, and `undefined` (not in sync) when any is not or they are far apart.
 * A page of actions is the longest run, newest first, that every source lists alike up to that height: actions above it are what a
 * source that is a block or two ahead has and another does not yet, never a difference. The sources' pages end at different actions, so the
 * rest of a longer page is carried to the next call inside the page token this returns (an opaque token to the reader).
 */
export const createAgreeingMidgard = (sources: readonly FundingMidgard[], hooks: AgreementHooks = {}): FundingMidgard => {
  if (sources.length < 2) throw new Error('Index sources need two providers to agree')
  const ask = createAsker(sources.length, hooks)
  /** The height every source has aggregated, as of the last answer of `height`: actions above it are not compared. */
  let agreed: number | undefined
  const height = async (): Promise<number | undefined> => {
    const heights = await ask.answers('midgard_height', index => sources[index].height())
    if (heights.some(value => value === undefined)) return undefined
    const known = heights as number[]
    // A height that is no positive integer is no answer: it would leave `agreed` unusable (NaN) for good, and every action filtered away.
    if (!known.every(value => Number.isSafeInteger(value) && value >= 1)) return ask.disagree('midgard_height')
    if (Math.max(...known) - Math.min(...known) > MAX_TIP_SKEW_BLOCKS) return undefined
    const low = Math.min(...known)
    agreed = Math.max(agreed ?? 0, low)
    return low
  }
  return {
    height,
    async actions(address, nextPageToken) {
      const bound = agreed ?? await height()
      if (bound === undefined) throw new FundingSourcesUnavailableError('Midgard is not in sync', 'midgard_behind')
      const positions = nextPageToken === undefined
        ? sources.map((): MidgardPosition => ({ next: null, ended: false, held: [] }))
        : decodePositions(nextPageToken, sources.length)
      if (!positions) return ask.unavailable('midgard_actions')
      for (let round = 0; round < MAX_MIDGARD_ROUNDS; round++) {
        // A source with nothing left in hand is asked for its next page; an action above the common height is not compared.
        const pages = await ask.answers('midgard_actions', async index => {
          const position = positions[index]
          if (position.held.length > 0 || position.ended) return undefined
          return sources[index].actions(address, position.next ?? undefined)
        })
        pages.forEach((page, index) => {
          if (!page) return
          positions[index].held = page.actions.filter(action => Number(action.height) <= bound)
          positions[index].next = page.nextPageToken ?? null
          positions[index].ended = page.nextPageToken === undefined
        })
        const waiting = positions.some(position => position.held.length === 0 && !position.ended)
        if (waiting) continue
        const withActions = positions.filter(position => position.held.length > 0)
        if (withActions.length === 0) return { actions: [] }
        // One source has nothing more to list and another does: they do not hold the same history.
        if (withActions.length < positions.length) return ask.disagree('midgard_actions')
        const length = Math.min(...positions.map(position => position.held.length))
        const lead = positions[0].held.slice(0, length)
        for (const position of positions.slice(1)) {
          if (position.held.slice(0, length).some((action, index) => actionKey(action) !== actionKey(lead[index]))) return ask.disagree('midgard_actions')
        }
        for (const position of positions) position.held = position.held.slice(length)
        const finished = positions.every(position => position.held.length === 0 && position.ended)
        return { actions: lead, ...(finished ? {} : { nextPageToken: encodePositions(positions) }) }
      }
      return ask.unavailable('midgard_actions')
    },
  }
}

/**
 * A sub-wallet's own calls (shieldSenders.ts CallTxSearch, the swap rule of a light node) through every source: a page they answer alike,
 * each transaction's height, hash, result code and bytes, or none (unavailable or disagreeing, as every other primitive). All of them
 * saying that a page is beyond the answer cap is that answer (the swap rule then reads smaller pages).
 */
export const createAgreeingCallTxSearch = (sources: readonly CallTxSearch[], hooks: AgreementHooks = {}): CallTxSearch => {
  if (sources.length < 2) throw new Error('Index sources need two providers to agree')
  const ask = createAsker(sources.length, hooks)
  return (query, page, perPage) => ask.same('call_txs', index => sources[index](query, page, perPage),
    result => digest([result.totalCount, result.txs.map(tx => [tx.height, tx.hash, tx.code, Buffer.from(tx.bytes).toString('hex')])]))
}

/**
 * REVIEW2-node H1: THORNode's swap queue at a height (thornodeSwapQueue.ts) through every source: an answer they give alike, or none
 * (unavailable or disagreeing, as every other primitive).
 */
export const createAgreeingSwapQueries = (sources: readonly ThornodeSwapQueries[], hooks: AgreementHooks = {}): ThornodeSwapQueries => {
  if (sources.length < 2) throw new Error('Index sources need two providers to agree')
  const ask = createAsker(sources.length, hooks)
  const swapKey = (swap: ThornodeSwap) => [swap.id, swap.from, swap.denom ?? null, String(swap.deposit), String(swap.swapped), swap.limit]
  const streamingKey = (swap: ThornodeStreamingSwap) => [swap.id, swap.denom ?? null, String(swap.deposit), String(swap.swapped), swap.initialHeight]
  return {
    limitSwaps: (sender, height, offset, limit) => ask.same('limit_swaps', index => sources[index].limitSwaps(sender, height, offset, limit),
      page => digest([page.total, page.hasNext, page.swaps.map(swapKey)])),
    streamingSwaps: height => ask.same('streaming_swaps', index => sources[index].streamingSwaps(height), list => digest(list.map(streamingKey))),
    swapDetails: (id, height) => ask.same('swap_details', index => sources[index].swapDetails(id, height),
      swap => digest(swap ? swapKey(swap) : null)),
    // REVIEW3-node: the whole queue, read where the window's calls could not be read from its start.
    swapQueue: height => ask.same('swap_queue', index => sources[index].swapQueue(height), list => digest(list.map(swapKey))),
  }
}

/**
 * One price from several: where every source has one, the widest range they show. The accounting values what an account holds or pays in at
 * the lower end and what it receives at the higher, so a range that is wider can only count less of the account's value as its own: a source
 * that misstates a price can make a return wait, never make one pass. A source with none, or one that fails, leaves the denomination unpriced.
 */
export const combinePriceReferences = (sources: ReadonlyArray<PriceReference | undefined>): PriceReference | undefined => {
  if (sources.length === 0 || sources.some(source => source === undefined)) return undefined
  const range = (value: PriceRange | Rational): PriceRange => ('low' in value ? value : { low: value, high: value })
  const lower = (a: Rational, b: Rational): Rational => (a.num * b.den <= b.num * a.den ? a : b)
  const higher = (a: Rational, b: Rational): Rational => (a.num * b.den >= b.num * a.den ? a : b)
  return {
    async runePrice(denom, height) {
      const answers = await Promise.all(sources.map(source => source!.runePrice(denom, height).catch(() => undefined)))
      if (answers.some(answer => answer === undefined)) return undefined
      const ranges = answers.map(answer => range(answer!))
      return { low: ranges.map(item => item.low).reduce(lower), high: ranges.map(item => item.high).reduce(higher) }
    },
    recorded: (denom, height) => sources.every(source => source!.recorded?.(denom, height) === true),
    // FINAL-REVIEW2-FIX node: "no market" only when every source says so; one that sees a market makes it a market, one that cannot tell
    // (or fails) leaves it unknown. Either way a source can only keep the cap, never lift it.
    async noMarket(denom, height) {
      const answers = await Promise.all(sources.map(source => (source!.noMarket ? source!.noMarket(denom, height).catch(() => undefined) : Promise.resolve(undefined))))
      if (answers.some(answer => answer === false)) return false
      return answers.every(answer => answer === true) ? true : undefined
    },
    async finPair(contract, height) {
      const answers = await Promise.all(sources.map(source => (source!.finPair ? source!.finPair(contract, height).catch(() => false) : Promise.resolve(false))))
      return answers.every(answer => answer === true)
    },
  }
}

/**
 * A tracing RPC that connects on first use, and again after a failure: a provider that is down at start does not stop the node from
 * starting (its answers are simply unavailable until it is up), as its own RPC would.
 */
export const createLazyFundingChain = (connect: () => Promise<FundingChain>): FundingChain => {
  let pending: Promise<FundingChain> | undefined
  const chain = (): Promise<FundingChain> => {
    pending ??= connect().catch(error => { pending = undefined; throw error })
    return pending
  }
  return {
    height: async () => (await chain()).height(),
    blockTxCount: async height => (await chain()).blockTxCount(height),
    balances: async (address, height) => (await chain()).balances(address, height),
    search: async (query, page, perPage) => (await chain()).search(query, page, perPage),
    blockSearch: async (query, page, perPage) => (await chain()).blockSearch(query, page, perPage),
    blockEvents: async height => (await chain()).blockEvents(height),
    isSubwallet: async address => (await chain()).isSubwallet(address),
    contractCreator: async address => (await chain()).contractCreator(address),
    contractCreationHeight: async address => {
      const open = await chain()
      if (!open.contractCreationHeight) throw new FundingSourcesUnavailableError()
      return open.contractCreationHeight(address)
    },
    contractCode: async address => {
      const open = await chain()
      if (!open.contractCode) throw new FundingSourcesUnavailableError()
      return open.contractCode(address)
    },
    contractRecord: async (address, height) => {
      const open = await chain()
      if (!open.contractRecord) throw new FundingSourcesUnavailableError()
      return open.contractRecord(address, height)
    },
    codeChecksum: async codeId => {
      const open = await chain()
      if (!open.codeChecksum) throw new FundingSourcesUnavailableError()
      return open.codeChecksum(codeId)
    },
    earliestHeight: async () => {
      const open = await chain()
      if (!open.earliestHeight) throw new FundingSourcesUnavailableError()
      return open.earliestHeight()
    },
    blockTime: async height => {
      const open = await chain()
      if (!open.blockTime) throw new FundingSourcesUnavailableError()
      return open.blockTime(height)
    },
    tcyStake: async (address, height) => {
      const open = await chain()
      if (!open.tcyStake) throw new FundingSourcesUnavailableError()
      return open.tcyStake(address, height)
    },
    knownRoot: async (root, height) => (await chain()).knownRoot(root, height),
  }
}

export type ProviderUrls = { rpc: string; midgard: string }

/**
 * How long one call to a provider may take, given the reader's bound for any external call (default 8 s). A provider that hangs must be seen
 * by the agreement layer (counted as `screening.providers.unavailable`, logged as a provider's) before the reader's own bound counts it as a
 * failed read: the tracing RPC's transport bound is this plus 2 s (createFundingChain), a Midgard call's is this, so both end before it.
 */
export const providerCallTimeoutMs = (readerTimeoutMs: number): number => Math.max(1_000, readerTimeoutMs - 3_000)

/**
 * The funding-source reader of `REDACTED_NODE_INDEX=providers`: the same reader as the operator's own, over the two providers read
 * together (createAgreeingChain, createAgreeingMidgard), and the reference price of own-funds returns from both (combinePriceReferences).
 * Each tracing RPC must serve `chainId`.
 */
export const createProvidersFundingSourceReader = (config: {
  providers: readonly ProviderUrls[]
  proxyContract: string
  chainId: string
  addressPrefix?: string
  maxTransactions?: number
  maxSubwallets?: number
  maxActions?: number
  midgardMaxLagBlocks?: number
  timeoutMs?: number
  userPriced?: UserPricedContracts
  selfOnly?: SelfOnlyContracts
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  /** A test seam: the chain and the Midgard of a provider; production connects to its URLs (the first time they are needed). */
  open?: (provider: ProviderUrls) => { chain: FundingChain; midgard: FundingMidgard }
  /** FINAL-GAP KI-N1: the prices of tokens Midgard has no pool for (FIN's books over the providers' RPCs, fundingSources.ts withFinFallback). */
  finFallback?: PriceReference
}): FundingSourceReader => {
  const callTimeoutMs = providerCallTimeoutMs(config.timeoutMs ?? 8_000)
  const opened = config.providers.map(provider => config.open?.(provider) ?? {
    chain: createLazyFundingChain(() => createFundingChain({
      rpc: provider.rpc, proxyContract: config.proxyContract, chainId: config.chainId, timeoutMs: callTimeoutMs,
    })),
    midgard: createMidgardClient({ url: provider.midgard, timeoutMs: callTimeoutMs }),
  })
  const hooks: AgreementHooks = { ...(config.metrics ? { metrics: config.metrics } : {}), ...(config.log ? { log: config.log } : {}) }
  const reader = fundingSourceReader({
    chain: createAgreeingChain(opened.map(item => item.chain), hooks),
    midgard: createAgreeingMidgard(opened.map(item => item.midgard), hooks),
    proxyContract: config.proxyContract,
    ...(config.addressPrefix ? { addressPrefix: config.addressPrefix } : {}),
    ...(config.maxTransactions !== undefined ? { maxTransactions: config.maxTransactions } : {}),
    ...(config.maxSubwallets !== undefined ? { maxSubwallets: config.maxSubwallets } : {}),
    ...(config.maxActions !== undefined ? { maxActions: config.maxActions } : {}),
    ...(config.midgardMaxLagBlocks !== undefined ? { midgardMaxLagBlocks: config.midgardMaxLagBlocks } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.userPriced ? { userPriced: config.userPriced } : {}),
    ...(config.selfOnly ? { selfOnly: config.selfOnly } : {}),
    // Two third parties' history cannot be seen from here: a window their first block cuts into is not read in part.
    requireHistoryReach: true,
  })
  const pools = combinePriceReferences(opened.map(item => createPoolPrices({ chain: item.chain, midgard: item.midgard })))
  const prices = pools && config.finFallback ? withFinFallback(pools, config.finFallback) : pools
  return prices ? { ...reader, prices } : reader
}
