import { fromUtf8, toHex } from '@cosmjs/encoding'
import { CometClient } from '@cosmjs/tendermint-rpc'
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { MsgExec } from 'cosmjs-types/cosmos/authz/v1beta1/tx'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { bech32Address, thorAddress } from './addresses'
import { createLazyFundingChain } from './agreeingSources'
import { V2NodeLightError, V2ScreeningUnavailableError } from './errors'
import {
  CheckpointStore, connectCappedComet, createFundingChain, FundingChain, FundingFlow, FundingReport, FundingSourceReader, fundingSourceReader, FundingSourcesAnswerTooLargeError,
  FundingSourcesNotSubwalletError, FundingSourcesUnavailableError, isSecuredDenom, MAX_TRACING_ANSWER_BYTES, PAYOUT_MARGIN_BLOCKS, PriceReference,
  SWAP_END_KEYS, TxEvent,
} from './fundingSources'
import { DustPolicy } from './holdBack'
import { OwnFundsShadow } from './ownFundsShadow'
import { createShieldAccounting, ShieldAccounting } from './relayScreening'
import { Screener } from './screener'
import { SelfOnlyContracts, UserPricedContracts } from './userPriced'
import { proxyDialect } from './proxyDialect'
import { createSwapQueue, createThornodeSwapQueries, SwapQueue } from './thornodeSwapQueue'

/**
 * The shield screening of a light node with a tracing RPC (index mode `none` with REDACTED_SCREENING_TX_SEARCH_RPC: no Midgard,
 * docs/node-operator.md "Index modes"). `GET /node` names it `shields: "senders"`: what a shield may move is decided by who paid the
 * Spending account. It is the full node's haircut accounting (relayScreening.ts createShieldAccounting, holdBack.ts), unchanged, on a
 * reading without Midgard. Such a node relays a shield (`shield_from_subwallet`, the automatic return included) only without an own-funds
 * attestation and only while the contract's admission window is in force (nodeService.ts), so that the return waits as a pending entry
 * and the other nodes can still vote to reject it; it attests no own funds (`503 NODE_LIGHT`).
 *
 * - The reading: the reader of fundingSources.ts over the tracing RPC, without Midgard, reading as a full node reads (credits and debits
 *   in transactions and in blocks' own events, THORChain's payouts attributed from the chain's own records, the balance reconciliation,
 *   paying sub-wallets followed up to REDACTED_SCREENING_FUNDING_MAX_SUBWALLETS, checkpoints, a long first reading resumed over requests).
 * - Coverage: before the reader reads a sub-wallet's history in full (the shielded one, or one it follows), the tracing RPC's first block
 *   (the `earliest_block_height` of its status) must be at or before that sub-wallet's creation (the chain's own record of the contract):
 *   a node started from a pruned snapshot answers a query over older blocks with what it has, and no error. Not covered: the shielded
 *   sub-wallet's screening is unavailable (`503`, `Retry-After`); a followed one is a sub-wallet the reader could not read, so what it paid
 *   is held back (`unfollowed_subwallet`), as a full node holds back what an unreadable payer paid. No third party blocks an account's
 *   returns by paying it from an old sub-wallet.
 * - The accounting: the full node's, per credit. What a listed sender paid is held back (`flagged_source`, also dust), what an unscreenable
 *   or unattributable one paid too (dust aside), and the share of what held-back value was converted into (`converted_held_back`); a
 *   sub-wallet that is itself listed holds back everything. The rest of the balance is shieldable. The reject votes are the full node's:
 *   on a pending shield that itself took value a listed sender paid.
 * - Swaps still running, where a full node asks Midgard. THORChain's swap queue takes a secured coin in EndBlock, possibly over many
 *   blocks (a streaming swap), without a new action of the account, so a coin a swap may still take is not shieldable (the accounting's
 *   `swap_in_progress`). Without Midgard: every deposit of a secured coin into THORChain whose memo is no add, withdrawal or secured exit,
 *   in the account's own calls of the last SENDERS_SWAP_WINDOW_BLOCKS (two days, the longest streaming swap; read from the transactions'
 *   bodies), may still run unless the chain shows its end: THORNode's record that ends a swap (a payout, a scheduled Layer-1 payout, a
 *   refund, a streaming swap's end) naming its inbound, which is the deposit's transaction hash (`<hash>-<n>` for the n-th deposit of one
 *   transaction). K-N2: what the account already paid THORChain's modules for a swap (its input debited in the deposit's own transaction,
 *   or taken by the swap queue in a later block's EndBlock) cannot be taken again, so only the rest of a deposit may still run, and a
 *   deposit taken in full needs no lookup at all (a call that also runs a contract included). An EndBlock take names no deposit: one that
 *   could belong to several open deposits of its coin and covers not all of them is taken from none. The ends are looked up newest first; a swap
 *   known to have ended (kept across restarts with `endedSwaps`) costs no lookup. LOCALNET-FIX (own money after a refunded swap): a
 *   deposit of a call that also runs a contract has no certain inbound id (the contract may have deposited before it and shifted the
 *   numbers), and a refund takes nothing from the account, so such a deposit is ended by THORNode's refund of it: a `refund` names the
 *   inbound (EventRefund: its id and its sender), and one that names the account as sender and an inbound of the deposit's own transaction
 *   is the end of one of the account's deposits in that transaction. Of several, only as many end as the refunds prove (those with the
 *   least rest; every one when each deposit of the transaction has its refund), and the refunds are read at most
 *   SENDERS_MAX_REFUND_READS transactions and blocks a reading. A call this node cannot read, more than
 *   SENDERS_MAX_CALL_TXS calls, more refunds than that, or more than SENDERS_MAX_SWAP_CHECKS lookups in one reading: may still run.
 *   REVIEW2-node H1: THORNode keeps some swaps far longer than that window (a limit swap `=<` up to StreamingLimitSwapMaxAge, 43,200
 *   blocks by default; a streaming swap of one native asset into another up to StreamingSwapMaxLengthNative), and takes their secured coin
 *   only when they run. So the rule also asks THORNode's own state at the reading's height, over the same RPC (thornodeSwapQueue.ts): the
 *   account's open limit swaps (`LimitSwaps` by sender) and the streaming swaps whose record names the account as sender, whatever their age.
 *   What such a swap has not swapped yet may still run, beside the window's deposits (a swap both name counts once, at the larger rest).
 *   THORNode's queue that cannot be read whole (too large, too many senders to look up): every secured coin may still be taken.
 *   REVIEW3-node: after a state sync (the Strict box's rolling resync) the tracing RPC holds no transaction below its first block, while
 *   the coverage passes through the own-funds checkpoint; the window's calls are then read in full only from that block. So the skip of
 *   a streaming swap from no call of the account starts there, and while the window reaches below it the swaps THORNode holds for the
 *   account are read from its whole queue (`SwapQueue`, with each swap's sender), which also holds a deposit's market swap the unread
 *   calls made and a halted queue keeps (`swap.index_short`).
 *
 * What differs from a full node: Midgard's cross-check that the index holds the account's transactions (the balance reconciliation stays);
 * the swap rule above in place of Midgard's running swaps; prices from THORNode in place of Midgard's (thornodePrices.ts); no return of
 * value to its sender (G6). Nothing incomplete is ever a pass.
 *
 * Own funds (`ownFunds`; `GET /node` `index.own_funds: "thornode"`, 2026-10-07). The same accounting also reads the sub-wallet's own value
 * (ownFunds.ts): the full node's replay, rules and caps on this reading, priced by THORNode's pool depths (a swap's output own only up to
 * the market value of its own input, 1 % of tolerance). A return of the own part then carries an own-funds attestation and skips the
 * admission window, which is what the senders screening rests on, so an own-funds reading is read only on a tracing RPC the node can trust
 * for it (indexMode.ts OwnFundsRpc): the operator's own, or two on different hosts that must agree (`ownFunds.sources`: the reading, the
 * swap rule's calls and the root's check at the reading's height all go through both, createAgreeingChain and createAgreeingCallTxSearch;
 * either one not answering, or answering otherwise, is unavailable, never a pass). And it is checked against a second source first: the
 * sub-wallet's bank balances at the reading's height, read pinned on REDACTED_RPC (`balancesAt`), must be exactly the reading's. A tracing
 * RPC that hides a credit (or makes one up) then fails the reading unless REDACTED_RPC says the same, and the reading is unavailable
 * (`503`), never a pass.
 */

/**
 * How far back the account's calls are read for deposits that may still run (two days: twice THORChain's longest streaming swap of a coin of
 * another chain). Older swaps THORNode still holds (a limit swap, a long streaming swap of native assets) come from its state (REVIEW2-node H1).
 */
export const SENDERS_SWAP_WINDOW_BLOCKS = PAYOUT_MARGIN_BLOCKS
/** The account's own calls read for the swap rule, at most, in pages (more: every secured coin may still be taken). K-N2: 200 before. */
export const SENDERS_MAX_CALL_TXS = 2_000
/** Swaps whose end is looked up on the chain in one reading, at most, newest first (the rest may still run; a known end is no lookup). */
export const SENDERS_MAX_SWAP_CHECKS = 16
/**
 * LOCALNET-FIX: THORNode's refunds that name the account read in one reading for the deposits whose inbound id is not certain, at most, in
 * transactions and in blocks each (more: those deposits may still run).
 */
export const SENDERS_MAX_REFUND_READS = 16

/**
 * K-N2: the swaps whose end THORNode recorded, kept across restarts (an end on the chain never changes). `has` and `add` are synchronous;
 * a store that cannot write keeps what it holds in memory.
 */
export type EndedSwapStore = { has(id: string): boolean; add(id: string): void }

const SWAP_ID = /^[0-9A-F]{64}(-[1-9]\d{0,3})?$/

/** An ended-swap store in a file of one id a line, bounded to `max` ids (the oldest go when it is full). */
export const createEndedSwapStore = (config: { file: string; max?: number; log?: (line: string) => void }): EndedSwapStore => {
  const max = config.max ?? MAX_ENDED_SWAPS
  const ids = new Set<string>()
  try {
    for (const line of readFileSync(config.file, 'utf8').split('\n')) if (SWAP_ID.test(line)) ids.add(line)
  } catch (_error) {
    // No file yet (or unreadable): an empty store; the ends are looked up again.
  }
  let writable = true
  const rewrite = () => {
    const kept = [...ids].slice(-Math.floor(max / 2))
    ids.clear()
    for (const id of kept) ids.add(id)
    mkdirSync(dirname(config.file), { recursive: true })
    writeFileSync(`${config.file}.tmp`, kept.map(id => `${id}\n`).join(''))
    renameSync(`${config.file}.tmp`, config.file)
  }
  if (ids.size > max) {
    try { rewrite() } catch (_error) { writable = false }
  }
  return {
    has: id => ids.has(id),
    add(id) {
      if (!SWAP_ID.test(id) || ids.has(id)) return
      ids.add(id)
      if (!writable) return
      try {
        if (ids.size > max) rewrite()
        else {
          mkdirSync(dirname(config.file), { recursive: true })
          appendFileSync(config.file, `${id}\n`)
        }
      } catch (_error) {
        writable = false
        config.log?.('The ended-swap store cannot be written: swap ends are kept in memory only')
      }
    },
  }
}

/** In memory only (tests, and a node without a state directory). */
const memoryEndedSwaps = (): EndedSwapStore => {
  const ids = new Set<string>()
  return { has: id => ids.has(id), add(id) { if (ids.size >= MAX_ENDED_SWAPS) ids.clear(); ids.add(id) } }
}

/**
 * K-N2: what the account paid THORChain's modules per denomination, by the transaction it was paid in (the deposit's own debit) and,
 * for the swap queue's EndBlock, by block height in chain order. A deposit's input taken there is no longer on the account.
 */
const takesOf = (flow: FundingFlow, subwallet: string) => {
  const inTx = new Map<string, Map<string, bigint>>()
  const inBlocks: Array<{ height: number; denom: string; amount: bigint }> = []
  for (const item of flow.events) {
    if (item.kind !== 'transfer' || item.from !== subwallet || item.debit?.kind !== 'thorchain') continue
    for (const coin of item.coins) {
      if (coin.amount <= 0n) continue
      if (item.tx.startsWith('BLOCK-')) inBlocks.push({ height: item.at.height, denom: coin.denom, amount: coin.amount })
      else {
        const byDenom = inTx.get(item.tx.toUpperCase()) ?? new Map<string, bigint>()
        byDenom.set(coin.denom, (byDenom.get(coin.denom) ?? 0n) + coin.amount)
        inTx.set(item.tx.toUpperCase(), byDenom)
      }
    }
  }
  inBlocks.sort((a, b) => a.height - b.height)
  return { inTx, inBlocks }
}
/** The tracing RPC's first block is asked again after this long (it only grows, as a node prunes). */
const EARLIEST_TTL_MS = 5_000

/** One transaction of the account's own calls with its bytes: what it asked THORChain to do is in its body, not in its events. */
export type CallTx = { height: number; hash: string; code: number; bytes: Uint8Array }
/** `tx_search` answered with the transactions' bytes, ascending (the same paging as the reader's). */
export type CallTxSearch = (query: string, page: number, perPage: number) => Promise<{ totalCount: number; txs: readonly CallTx[] }>

/** Memo types THORNode carries out in the deposit itself (memo.ts): add and withdraw liquidity, a secured-asset exit. Any other may queue. */
const IMMEDIATE_MEMO_TYPES = new Set(['+', 'add', 'a', '-', 'withdraw', 'wd', 'secure-'])
/** Page sizes of the calls' search, each dividing the one before (a page larger than the answer cap is asked again smaller). */
const CALL_PAGE_SIZES = [25, 5, 1]
const MAX_CREATIONS = 100_000
const MAX_ENDED_SWAPS = 100_000

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** A deposit into THORChain of one call (the proxy's `thorchain_deposit`), and whose. */
type CallDeposit = { subwallet: string; denom: string; amount: bigint; memo: string }
/**
 * What a transaction asked of the proxy, read from its body: its deposits into THORChain in the order THORNode numbers them, the
 * sub-wallets it ran (a call or a shield), and whether a call also ran a contract (which can deposit as well, and so shift the numbers).
 * Undefined: a message this node does not read (it cannot tell what the transaction deposited).
 */
type CallsOfTx = { deposits: CallDeposit[]; subwallets: Set<string>; contracts: boolean }

/**
 * Owner 2026-11-09 (a funding and its call in one transaction): the deployment's verifier contracts (`inert`, lower-case
 * addresses from the proxy's own configuration). A proof action goes out as the verifier's `verify { …, consumer: <proxy> }` and
 * then the proxy's message; a client may send the account's call in the same transaction. That `verify` runs no sub-wallet and
 * deposits nothing (the verifier only keeps a receipt), so the transaction stays readable. Any other message of another contract
 * is not read, as before: it may run anything.
 */
export const callsOfTx = (bytes: Uint8Array, proxyContract: string, account: (value: unknown) => string | undefined, inert?: ReadonlySet<string>): CallsOfTx | undefined => {
  let body: TxBody
  try {
    body = TxBody.decode(TxRaw.decode(bytes).bodyBytes)
  } catch (_error) {
    return undefined
  }
  const found: CallsOfTx = { deposits: [], subwallets: new Set(), contracts: false }
  const read = (typeUrl: string, value: Uint8Array, depth: number): boolean => {
    if (typeUrl === '/cosmwasm.wasm.v1.MsgExecuteContract') {
      let message: MsgExecuteContract
      let parsed: unknown
      try {
        message = MsgExecuteContract.decode(value)
        parsed = JSON.parse(fromUtf8(message.msg))
      } catch (_error) {
        return false
      }
      const target = account(message.contract)
      // A verifier's receipt for the proxy: nothing runs, nothing is deposited.
      if (target !== undefined && target !== proxyContract && inert?.has(target)) {
        return isRecord(parsed) && Object.keys(parsed).length === 1 && isRecord(parsed.verify) && account(parsed.verify.consumer) === proxyContract &&
          message.funds.length === 0
      }
      // Only the proxy runs a sub-wallet; what another contract runs is not read here.
      if (target !== proxyContract || !isRecord(parsed) || Object.keys(parsed).length !== 1) return false
      const [action] = Object.keys(parsed)
      const request = parsed[action]
      if (!isRecord(request)) return false
      // The proxy's names (proxyDialect.ts): `shield_from_subwallet` and `call_subwallet` of the K proxy, `return`, `account_call` and
      // `agent_execute` of the HOPS Strict proxy.
      const returned = proxyDialect().messages.returnToReserve.find(entry => entry.name === action)
      if (returned) {
        const subwallet = account(request[returned.account])
        if (!subwallet) return false
        found.subwallets.add(subwallet)
        return true
      }
      // Any other action of the proxy (a withdrawal, a funding, a merge, an account, a node message) runs no sub-wallet and deposits nothing.
      const called = proxyDialect().messages.call.find(entry => entry.name === action)
      if (!called) return true
      const subwallet = account(request[called.account])
      if (!subwallet || !Array.isArray(request.calls)) return false
      found.subwallets.add(subwallet)
      for (const call of request.calls as unknown[]) {
        if (!isRecord(call) || Object.keys(call).length !== 1) return false
        const [kind] = Object.keys(call)
        const detail = call[kind]
        if (!isRecord(detail)) return false
        if (kind === 'bank_send') continue
        if (kind === 'wasm_execute') {
          found.contracts = true
          continue
        }
        if (kind !== 'thorchain_deposit' || typeof detail.denom !== 'string' || typeof detail.memo !== 'string' ||
            typeof detail.amount !== 'string' || !/^\d{1,39}$/.test(detail.amount)) return false
        found.deposits.push({ subwallet, denom: detail.denom, amount: BigInt(detail.amount), memo: detail.memo })
      }
      return true
    }
    // A relayer that wraps its message in authz: the inner messages, once.
    if (typeUrl === '/cosmos.authz.v1beta1.MsgExec' && depth === 0) {
      let exec: MsgExec
      try {
        exec = MsgExec.decode(value)
      } catch (_error) {
        return false
      }
      return exec.msgs.every(inner => read(inner.typeUrl, inner.value, depth + 1))
    }
    // A bank send runs nothing and deposits nothing.
    return typeUrl === '/cosmos.bank.v1beta1.MsgSend' || typeUrl === '/types.MsgSend'
  }
  for (const message of body.messages) if (!read(message.typeUrl, message.value, 0)) return undefined
  return found
}

/**
 * The calls' search over the tracing RPC (production): its own capped client (fundingSources.ts connectCappedComet: every answer is
 * size-capped as it streams in, and timed out), connected on first use and again after a failure, refusing an RPC that serves another
 * network.
 */
export const createCallTxSearch = (config: { rpc: string; chainId: string; timeoutMs?: number; maxAnswerBytes?: number }): CallTxSearch => {
  let pending: Promise<CometClient> | undefined
  const client = (): Promise<CometClient> => {
    pending ??= (async () => {
      const comet = await connectCappedComet(config.rpc, {
        maxBytes: config.maxAnswerBytes ?? MAX_TRACING_ANSWER_BYTES, timeoutMs: (config.timeoutMs ?? 8_000) + 2_000,
      })
      if ((await comet.status()).nodeInfo.network !== config.chainId) {
        throw new FundingSourcesUnavailableError('The tracing RPC serves another network', 'read')
      }
      return comet
    })().catch(error => { pending = undefined; throw error })
    return pending
  }
  return async (query, page, perPage) => {
    const response = await (await client()).txSearch({ query, page, per_page: perPage, order_by: 'asc' })
    return {
      totalCount: response.totalCount,
      txs: response.txs.map(tx => ({ height: tx.height, hash: toHex(tx.hash).toUpperCase(), code: tx.result.code, bytes: tx.tx })),
    }
  }
}

/** A call of an external source bounded in time; a failure that is not one of the reader's own is unavailable (the reader bounds its own). */
const boundedBy = (timeoutMs: number) => async <T>(call: () => Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([call(), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new FundingSourcesUnavailableError()), timeoutMs)
    })])
  } catch (error) {
    if (error instanceof FundingSourcesAnswerTooLargeError || error instanceof FundingSourcesUnavailableError) throw error
    throw new FundingSourcesUnavailableError()
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Whether the tracing RPC holds a contract's whole life (its first block at or before the contract's creation), or, on a node whose
 * blocks are pruned to a window (the Strict box, BOX_HISTORY=window), whether the own-funds index holds a checkpoint of the contract the
 * history can continue from: the chain's blocks are then needed only above the checkpoint, so the first block must be at or before the
 * block after it (`continuesFrom`, the reader's `checkpoint()`).
 */
export type Coverage = {
  /**
   * The contract's creation height when the RPC's history reaches it, or a checkpoint continues it; otherwise FundingSourcesUnavailableError
   * (`history_not_indexed`: final for this node, which cannot read the history and has no index of it).
   */
  assertCovered(contract: string): Promise<number>
  /**
   * REVIEW3-node: the RPC's first block (`earliest_block_height`, shared with assertCovered for EARLIEST_TTL_MS). After a state sync its
   * transaction index holds no transaction below it: the swap rule reads the window's calls in full only from there.
   */
  earliest(): Promise<number>
}

const createCoverage = (chain: Pick<FundingChain, 'earliestHeight' | 'contractCreationHeight'>, options: {
  timeoutMs: number; metrics: V2RelayMetrics; clock: () => number
  /** The height a checkpoint of the contract is verified to (the own-funds index), if any. */
  continuesFrom?: (contract: string) => number | undefined
}): Coverage => {
  const bounded = boundedBy(options.timeoutMs)
  /** When a contract was created (the chain's record; it never changes, so it is kept). */
  const creations = new Map<string, number>()
  let earliest: { height: number; at: number } | undefined
  const earliestBlock = async (): Promise<number> => {
    if (earliest && options.clock() - earliest.at < EARLIEST_TTL_MS) return earliest.height
    if (!chain.earliestHeight) throw new FundingSourcesUnavailableError('The tracing RPC cannot say where its history starts', 'index_incomplete')
    const height = await bounded(() => chain.earliestHeight!())
    if (!Number.isSafeInteger(height) || height < 0) throw new FundingSourcesUnavailableError()
    earliest = { height, at: options.clock() }
    return height
  }
  const creationOf = async (contract: string): Promise<number> => {
    const known = creations.get(contract)
    if (known !== undefined) return known
    if (!chain.contractCreationHeight) throw new FundingSourcesUnavailableError('The tracing RPC cannot say when a contract was created', 'index_incomplete')
    const created = await bounded(() => chain.contractCreationHeight!(contract))
    if (created === undefined || !Number.isSafeInteger(created) || created < 1) {
      throw new FundingSourcesUnavailableError('The tracing RPC has no record of when the sub-wallet was created', 'index_incomplete')
    }
    if (creations.size >= MAX_CREATIONS) creations.clear()
    creations.set(contract, created)
    return created
  }
  return {
    async assertCovered(contract) {
      const created = await creationOf(contract)
      const earliest = await earliestBlock()
      if (earliest > created) {
        // The own-funds index: a checkpoint whose next block the chain still holds continues the history (its trail is re-read from the
        // transaction index, which CometBFT never prunes; everything above it from the blocks).
        const checkpoint = options.continuesFrom?.(contract)
        if (checkpoint !== undefined && checkpoint + 1 >= earliest) {
          options.metrics.count('screening.senders.history_indexed')
          return created
        }
        options.metrics.count('screening.senders.history_short')
        throw new FundingSourcesUnavailableError('The tracing RPC\'s history starts after the sub-wallet\'s creation, and the own-funds index has no checkpoint to continue from',
          'history_not_indexed')
      }
      return created
    },
    earliest: earliestBlock,
  }
}

/** What the screening reads through, all over one tracing RPC: the reader, the chain under it, the calls' search and the coverage check. */
export type SendersSources = {
  /** The reader of fundingSources.ts without Midgard; it reads a sub-wallet's history in full only once `coverage` passes for it. */
  fundingSources: FundingSourceReader
  /**
   * The chain under the reader, as the RPC answers it (before the coverage check): the records that end a swap, a block's time (the shadow
   * mode's prices, ownFundsShadow.ts), and the first of the two sources a light node's own funds agree on (nodeService.ts).
   */
  chain: FundingChain
  callTxs: CallTxSearch
  coverage: Coverage
  /** REVIEW2-node H1: the swaps THORNode itself still holds for an account at a height (thornodeSwapQueue.ts), over the same RPC. */
  swapQueue: SwapQueue
}

/**
 * The sources of a light node's screening over its tracing RPC (REDACTED_SCREENING_TX_SEARCH_RPC): the reader of fundingSources.ts without
 * Midgard, over a chain that connects on first use (an RPC that is down at start does not stop the node) and must serve `chainId`. The
 * reader asks for a sub-wallet's creation (`instantiate._contract_address`) before it reads that sub-wallet's history in full: here that
 * question first checks the coverage, so that a history the RPC does not hold whole is one the reader cannot read (the shielded sub-wallet:
 * unavailable; a followed one: what it paid is held back). `chain` and `callTxs` are test seams; production connects to `rpc`.
 */
export const createSendersSources = (config: {
  rpc: string
  proxyContract: string
  chainId: string
  addressPrefix?: string
  maxTransactions?: number
  maxSubwallets?: number
  maxActions?: number
  timeoutMs?: number
  metrics?: V2RelayMetrics
  clock?: () => number
  /** The contracts where users choose the price (userPriced.ts), whose payouts are capped; the release's list unless given. */
  userPriced?: UserPricedContracts
  /** D12: the DAO's self-only contracts, whose payouts keep the proportional rule; the release's list (tightened by the overlay) unless given. */
  selfOnly?: SelfOnlyContracts
  /** The persistent own-funds index (ledgerStore.ts): the reader's checkpoints, and what lets a pruned node continue a history. */
  checkpoints?: CheckpointStore
  chain?: FundingChain
  callTxs?: CallTxSearch
  /** REVIEW2-node H1: THORNode's swap queue at a height; production asks THORNode over `rpc` (thornodeSwapQueue.ts). */
  swapQueue?: SwapQueue
  /**
   * Owner's decision of 2026-12-06: the first block from which `rpc`'s transaction index holds THORNode's rebonds and operator rotations
   * by address (fundingSources.ts `bondIndexFrom`); unset, no payout out of a node bond is own.
   */
  bondIndexFrom?: number
}): SendersSources => {
  const raw = config.chain ?? createLazyFundingChain(() => createFundingChain({
    rpc: config.rpc, proxyContract: config.proxyContract, chainId: config.chainId, ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  }))
  let reader: FundingSourceReader | undefined
  const coverage = createCoverage(raw, {
    timeoutMs: config.timeoutMs ?? 8_000, metrics: config.metrics ?? noRelayMetrics, clock: config.clock ?? Date.now,
    continuesFrom: contract => reader?.checkpoint?.(contract)?.height,
  })
  const chain: FundingChain = {
    ...raw,
    async search(query, page, perPage) {
      const creation = /^instantiate\._contract_address='([^']+)' AND tx\.height<=\d+$/.exec(query)
      if (creation) await coverage.assertCovered(creation[1])
      return raw.search(query, page, perPage)
    },
  }
  const fundingSources = fundingSourceReader({
    chain, proxyContract: config.proxyContract,
    ...(config.addressPrefix ? { addressPrefix: config.addressPrefix } : {}),
    ...(config.maxTransactions !== undefined ? { maxTransactions: config.maxTransactions } : {}),
    ...(config.maxSubwallets !== undefined ? { maxSubwallets: config.maxSubwallets } : {}),
    ...(config.maxActions !== undefined ? { maxActions: config.maxActions } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.userPriced ? { userPriced: config.userPriced } : {}),
    ...(config.selfOnly ? { selfOnly: config.selfOnly } : {}),
    ...(config.checkpoints ? { checkpoints: config.checkpoints } : {}),
    ...(config.bondIndexFrom !== undefined ? { bondIndexFrom: config.bondIndexFrom } : {}),
    // BL-N04: `screening.ledger.revision_{replayed,kept,restored}`.
    onRevision: outcome => (config.metrics ?? noRelayMetrics).count(`screening.ledger.revision_${outcome}`),
  })
  reader = fundingSources
  const callTxs = config.callTxs ?? createCallTxSearch({
    rpc: config.rpc, chainId: config.chainId, ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  })
  const swapQueue = config.swapQueue ?? createSwapQueue({
    queries: createThornodeSwapQueries({ rpc: config.rpc, chainId: config.chainId, ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}) }),
    ...(config.metrics ? { metrics: config.metrics } : {}),
  })
  return { fundingSources, chain: raw, callTxs, coverage, swapQueue }
}

/** What a swap that may still run takes, per denomination; `unknown`: the account's calls could not be read, every secured coin may be taken. */
type RunningSwaps = Map<string, bigint> | 'unknown'
/**
 * The swap rule's window of calls, read in full: where it starts, the hash of every call transaction in it, and each deposit of a secured
 * coin whose swap may still run (by THORNode's inbound id, `certain` when no contract call beside it can have shifted the id's number).
 */
type WindowSwaps = { from: number; txs: Set<string>; open: Array<{ id: string; denom: string; rest: bigint; certain: boolean }> }

/**
 * The screening as an accounting (relayScreening.ts ShieldAccounting, basis `senders`): the full node's accounting over the reading of
 * `sources`, with the swaps that may still run found on the chain. What `GET /shieldable` answers and what a relayed shield may move.
 */
export const createSendersAccounting = (config: {
  screener: Screener
  sources: SendersSources
  proxyContract: string
  addressPrefix?: string
  dust?: DustPolicy
  /** Credits whose sources are screened, per denomination (REDACTED_SCREENING_FUNDING_MAX_SOURCES, as on a full node). */
  maxSourcesPerDenomination?: number
  maxConcurrentReadings?: number
  /** Per external call this module makes itself (the reader bounds its own). */
  timeoutMs?: number
  metrics?: V2RelayMetrics
  /** The deployment's verifier contracts, lower-case (callsOfTx: their `verify` beside a call leaves the transaction readable). */
  inertContracts?: () => Promise<ReadonlySet<string>>
  /** K-N2: swaps whose end THORNode recorded, kept across restarts (createEndedSwapStore); in memory unless given. */
  endedSwaps?: EndedSwapStore
  /**
   * Own funds (header): the accounting then reads them (`ownFunds: 'thornode'`). `prices`: THORNode's pool depths (thornodePrices.ts; with
   * two tracing RPCs both references, combined). `sources`: where an own-funds reading is read, when that is not `sources` (two tracing RPCs
   * that must agree, `own_funds_rpc: "agreeing"`; a shield without an attestation is still screened on `sources` alone). `balancesAt`: the
   * sub-wallet's bank balances at a height on a second source (REDACTED_RPC, pinned), which an own-funds reading must match exactly.
   * `shadow`: shadow mode (ownFundsShadow.ts). Absent: no own funds (`503 NODE_LIGHT`).
   */
  ownFunds?: {
    prices: PriceReference
    sources?: SendersSources
    balancesAt(address: string, height: number): Promise<ReadonlyMap<string, bigint>>
    shadow?: OwnFundsShadow
  }
}): ShieldAccounting => {
  const metrics = config.metrics ?? noRelayMetrics
  const timeoutMs = config.timeoutMs ?? 8_000
  const prefix = config.addressPrefix ?? 'thor'
  const proxyContract = config.proxyContract.toLowerCase()
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) throw new Error('Invalid senders screening bounds')
  const bounded = boundedBy(timeoutMs)
  const count = (name: string) => metrics.count(`screening.senders.${name}`)
  /** One store of ended swaps for every reading of this accounting (a reading on two agreeing sources shares the chain's facts). */
  const sharedEndedSwaps = memoryEndedSwaps()

  /** An account of this chain in its canonical form (lower-case bech32), or undefined. */
  const account = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined
    const thor = thorAddress(value)
    if (thor) return thor
    const classified = bech32Address(value)
    return classified && classified.address.startsWith(`${prefix}1`) ? classified.address : undefined
  }

  /**
   * The reading the full node's accounting runs on, over `sources`: the account's history without Midgard (once the RPC covers it), with the
   * swaps that may still run found on the chain in place of the reader's own answer without Midgard (every secured coin). `prices`: the
   * reference own funds are priced with. `ownSource`: the reading names the source it was made on (FundingReport.knownRoot), for a check of
   * the shield's root at its height there.
   */
  const readingOf = (sources: SendersSources, prices?: PriceReference, ownSource = false): FundingSourceReader => {
    const inner = sources.fundingSources
    const chain = sources.chain
    /** Swaps that ended stay ended (THORNode's own record of the end, at a height the index holds; K-N2: kept across restarts). */
    const endedSwaps = config.endedSwaps ?? sharedEndedSwaps
    /** Whether the chain shows the swap of inbound `id` ended by `height` (fundingSources.ts SWAP_END_KEYS, in transactions or blocks' events). */
    const swapEnded = async (id: string, height: number): Promise<boolean> => {
      if (endedSwaps.has(id)) return true
      // Every record that could end it, in transactions and in blocks' own events, asked at once (a shield waits on this within its deadline).
      const totals = await Promise.all(SWAP_END_KEYS.flatMap(key => [
        bounded(() => chain.search(`${key}='${id}' AND tx.height<=${height}`, 1, 1)).then(page => page.totalCount),
        bounded(() => chain.blockSearch(`${key}='${id}' AND block.height<=${height}`, 1, 1)).then(page => page.totalCount),
      ]))
      if (totals.some(total => !Number.isSafeInteger(total) || total < 0)) throw new FundingSourcesUnavailableError()
      if (!totals.some(total => total > 0)) return false
      endedSwaps.add(id)
      return true
    }

    /**
     * LOCALNET-FIX: THORNode's refunds of the account's own deposits from `from` to `height`, in transactions and in blocks' own events: by
     * the deposit's transaction, the distinct inbound ids refunded. A `refund` names the inbound (EventRefund, common/tx.go ToAttributes):
     * its id (`<hash>` or `<hash>-<n>` of the deposit's transaction), its chain and its sender, whichever coin it names (a remainder, or a
     * streaming swap's output its outbound could not pay). Undefined: more refunds than one reading reads (SENDERS_MAX_REFUND_READS each),
     * or an answer too large. A failure is unavailable, as a lookup of an end is.
     */
    const refundsOf = async (subwallet: string, from: number, height: number): Promise<Map<string, Set<string>> | undefined> => {
      const found = new Map<string, Set<string>>()
      const valueOf = (event: TxEvent, key: string): string | undefined => {
        const attribute = event.attributes.find(item => (typeof item.key === 'string' ? item.key : fromUtf8(item.key)) === key)
        return attribute === undefined ? undefined : typeof attribute.value === 'string' ? attribute.value : fromUtf8(attribute.value)
      }
      const take = (events: readonly TxEvent[]) => {
        for (const event of events) {
          if (event.type !== 'refund') continue
          const id = valueOf(event, 'id')?.toUpperCase()
          const inbound = id ? /^([0-9A-F]{64})(-[1-9]\d{0,3})?$/.exec(id) : null
          if (!inbound || account(valueOf(event, 'from')) !== subwallet || valueOf(event, 'chain')?.toUpperCase() !== 'THOR') continue
          found.set(inbound[1], new Set([...(found.get(inbound[1]) ?? []), id!]))
        }
      }
      let txs: Awaited<ReturnType<FundingChain['search']>>
      let blocks: Awaited<ReturnType<FundingChain['blockSearch']>>
      try {
        txs = await bounded(() => chain.search(`refund.from='${subwallet}' AND tx.height>${from - 1} AND tx.height<=${height}`, 1, SENDERS_MAX_REFUND_READS))
        blocks = await bounded(() => chain.blockSearch(`refund.from='${subwallet}' AND block.height>${from - 1} AND block.height<=${height}`, 1, SENDERS_MAX_REFUND_READS))
      } catch (error) {
        if (!(error instanceof FundingSourcesAnswerTooLargeError)) throw error
        count('swap.refunds_unread')
        return undefined
      }
      for (const answer of [{ total: txs.totalCount, items: txs.txs }, { total: blocks.totalCount, items: blocks.heights }]) {
        if (!Number.isSafeInteger(answer.total) || answer.total < 0 || !Array.isArray(answer.items)) throw new FundingSourcesUnavailableError()
        if (answer.total > SENDERS_MAX_REFUND_READS) {
          count('swap.refunds_unread')
          return undefined
        }
        if (answer.items.length !== answer.total) throw new FundingSourcesUnavailableError()
      }
      for (const tx of txs.txs) {
        if (!Number.isSafeInteger(tx.height) || tx.height < from || tx.height > height || !Array.isArray(tx.events)) throw new FundingSourcesUnavailableError()
        // A failed transaction refunded nothing.
        if (tx.code === 0) take(tx.events)
      }
      for (const block of blocks.heights) {
        if (!Number.isSafeInteger(block) || block < from || block > height) throw new FundingSourcesUnavailableError()
        let events: readonly TxEvent[]
        try {
          events = await bounded(() => chain.blockEvents(block))
        } catch (error) {
          if (!(error instanceof FundingSourcesAnswerTooLargeError)) throw error
          count('swap.refunds_unread')
          return undefined
        }
        if (!Array.isArray(events)) throw new FundingSourcesUnavailableError()
        take(events)
      }
      return found
    }

    /**
     * LOCALNET-FIX: which of `uncertain` (the open deposits of calls that also ran a contract, whose inbound ids are not certain) THORNode's
     * refunds end. Each id refunded of a transaction, naming the account as sender, is one of the account's own deposits there (`deposits`:
     * how many it made, of any coin and memo), but which one is not known. So of a transaction's open deposits of one coin, as many end as
     * the refunds outnumber its other deposits (the deposits of other coins and those not open: taken in full, or no swap), those with the
     * least rest: every one of them when each of its deposits has a refund.
     */
    const refundedOf = async <T extends { tx: string; height: number; denom: string; rest: bigint }>(subwallet: string, uncertain: readonly T[],
      deposits: ReadonlyMap<string, number>, height: number): Promise<Set<T>> => {
      const ended = new Set<T>()
      if (!uncertain.length) return ended
      const refunds = await refundsOf(subwallet, Math.min(...uncertain.map(swap => swap.height)), height)
      if (!refunds) return ended
      const groups = new Map<string, T[]>()
      for (const swap of uncertain) {
        const key = `${swap.tx}#${swap.denom}`
        groups.set(key, [...(groups.get(key) ?? []), swap])
      }
      for (const group of groups.values()) {
        const tx = group[0].tx
        const ids = refunds.get(tx)?.size ?? 0
        const others = (deposits.get(tx) ?? group.length) - group.length
        const drop = Math.min(group.length, Math.max(0, ids - others))
        if (ids > 0 && drop < group.length) count('swap.refund_ambiguous')
        for (const swap of [...group].sort((a, b) => (a.rest < b.rest ? -1 : a.rest > b.rest ? 1 : 0)).slice(0, drop)) {
          ended.add(swap)
          count('swap.refunded')
        }
      }
      return ended
    }

    /**
     * The secured coins a swap of `subwallet` may still take: its own calls (transactions that ran it) in the window up to `height`, read
     * from their bodies, ascending. Each deposit of a secured coin whose memo may queue (anything but add, withdraw and a secured exit)
     * counts what of its amount THORChain has not taken from the account yet (K-N2: `flow`'s debits to THORChain's modules, in the
     * deposit's transaction or a later block's EndBlock), unless the chain shows its swap ended.
     */
    const runningSwaps = async (subwallet: string, height: number, created: number, flow: FundingFlow): Promise<WindowSwaps | 'unknown'> => {
      const from = Math.max(created, height - SENDERS_SWAP_WINDOW_BLOCKS + 1)
      const window: WindowSwaps = { from, txs: new Set(), open: [] }
      if (from > height) return window
      const query = `execute._contract_address='${subwallet}' AND tx.height>${from - 1} AND tx.height<=${height}`
      // The verifiers whose `verify` may stand beside a call (callsOfTx); unknown now: none (such a transaction is then not read).
      const inert = config.inertContracts ? await bounded(() => config.inertContracts!()).catch(() => undefined) : undefined
      const swaps: Array<{ id: string; tx: string; height: number; denom: string; amount: bigint; certain: boolean }> = []
      /** LOCALNET-FIX: how many deposits the account made in each transaction, of any coin, memo or amount. */
      const deposits = new Map<string, number>()
      let size = 0
      let seen = 0
      let total: number | undefined
      let highest = 0
      while (total === undefined || seen < total) {
        const perPage = CALL_PAGE_SIZES[size]
        let answer: Awaited<ReturnType<CallTxSearch>>
        try {
          answer = await bounded(() => sources.callTxs(query, seen / perPage + 1, perPage))
        } catch (error) {
          if (!(error instanceof FundingSourcesAnswerTooLargeError)) throw error
          if (size < CALL_PAGE_SIZES.length - 1) {
            size++
            continue
          }
          // One call alone beyond the answer cap: what it deposited cannot be read.
          count('swap.unreadable')
          return 'unknown'
        }
        if (!Number.isSafeInteger(answer.totalCount) || answer.totalCount < 0 || (total !== undefined && answer.totalCount !== total)) {
          throw new FundingSourcesUnavailableError()
        }
        total = answer.totalCount
        if (total > SENDERS_MAX_CALL_TXS) {
          count('swap.too_many_calls')
          return 'unknown'
        }
        const remaining = total - seen
        if (!Array.isArray(answer.txs) || answer.txs.length > perPage || answer.txs.length > remaining ||
            (answer.txs.length < perPage && answer.txs.length < remaining)) throw new FundingSourcesUnavailableError()
        for (const tx of answer.txs) {
          if (!Number.isSafeInteger(tx.height) || tx.height < from || tx.height > height || tx.height < highest ||
              typeof tx.hash !== 'string' || !/^[0-9A-F]{64}$/.test(tx.hash) || !(tx.bytes instanceof Uint8Array)) {
            throw new FundingSourcesUnavailableError()
          }
          highest = tx.height
          window.txs.add(tx.hash)
          // A failed transaction ran nothing.
          if (tx.code !== 0) continue
          const calls = callsOfTx(tx.bytes, proxyContract, account, inert)
          // What ran the sub-wallet is not read here: it may have deposited anything.
          if (!calls || !calls.subwallets.has(subwallet)) {
            count('swap.unreadable')
            return 'unknown'
          }
          // THORNode numbers the deposits of one transaction: the first is the transaction's hash, the n-th `<hash>-<n>`.
          calls.deposits.forEach((deposit, index) => {
            if (deposit.subwallet === subwallet) deposits.set(tx.hash, (deposits.get(tx.hash) ?? 0) + 1)
            if (deposit.subwallet !== subwallet || deposit.amount === 0n || !isSecuredDenom(deposit.denom) ||
                IMMEDIATE_MEMO_TYPES.has(deposit.memo.split(':')[0].toLowerCase())) return
            swaps.push({ id: index === 0 ? tx.hash : `${tx.hash}-${index}`, tx: tx.hash, height: tx.height, denom: deposit.denom, amount: deposit.amount, certain: !calls.contracts })
          })
        }
        seen += answer.txs.length
      }
      // K-N2: what THORChain already took of each deposit: its own transaction's debit first, then the swap queue's takes in the blocks at or
      // after it (each take counted once), in chain order. A take names no deposit: it goes to the one deposit it can belong to (of its coin, at
      // or before its block, not yet taken in full), or to all of them when it covers them all; when it could belong to several and covers not
      // all, it is taken from none (VERIFY2 L2: the oldest first would mark a deposit taken whose swap may still run, while the newer one it
      // was ended), so each keeps its rest and only the chain's record of an end drops one. A deposit taken in full needs no lookup.
      const { inTx, inBlocks } = takesOf(flow, subwallet)
      const rests = swaps.map(swap => {
        let rest = swap.amount
        const own = inTx.get(swap.tx.toUpperCase())
        const paid = own?.get(swap.denom) ?? 0n
        if (paid > 0n) {
          const taken = paid < rest ? paid : rest
          own!.set(swap.denom, paid - taken)
          rest -= taken
        }
        return rest
      })
      for (const take of inBlocks) {
        const candidates = swaps.flatMap((swap, index) => swap.denom === take.denom && swap.height <= take.height && rests[index] > 0n ? [index] : [])
        if (!candidates.length) continue
        const owed = candidates.reduce((total, index) => total + rests[index], 0n)
        if (candidates.length === 1) {
          const index = candidates[0]
          rests[index] -= take.amount < rests[index] ? take.amount : rests[index]
        } else if (take.amount >= owed) {
          for (const index of candidates) rests[index] = 0n
        } else {
          count('swap.take_ambiguous')
        }
      }
      const open: Array<{ id: string; tx: string; height: number; denom: string; rest: bigint; certain: boolean }> = []
      swaps.forEach((swap, index) => {
        if (rests[index] > 0n) open.push({ id: swap.id, tx: swap.tx, height: swap.height, denom: swap.denom, rest: rests[index], certain: swap.certain })
        else count('swap.input_taken')
      })
      // LOCALNET-FIX: a call that also ran a contract may have deposited before this one, so its inbound id is not certain and no end is
      // looked up by it; THORNode's refunds that name the account and inbounds of the call's transaction end it, counted by transaction
      // (refundedOf; a refund takes nothing from the account, so no take ever does).
      const refunded = await refundedOf(subwallet, open.filter(swap => !swap.certain), deposits, height)
      // The ends of the rest, newest first (the oldest have most likely ended, and a known end costs no lookup).
      let lookups = 0
      for (const swap of open.reverse()) {
        let ended = false
        if (!swap.certain) ended = refunded.has(swap)
        else if (endedSwaps.has(swap.id)) ended = true
        else if (lookups < SENDERS_MAX_SWAP_CHECKS) {
          lookups++
          ended = await swapEnded(swap.id, height)
        }
        if (!ended) window.open.push({ id: swap.id, denom: swap.denom, rest: swap.rest, certain: swap.certain })
      }
      return window
    }

    /**
     * REVIEW2-node H1: what may still take a secured coin, the window's open deposits together with the swaps THORNode itself still holds
     * for the account at the reading's height (thornodeSwapQueue.ts): a limit swap up to StreamingLimitSwapMaxAge, a streaming swap of one
     * native asset into another up to StreamingSwapMaxLengthNative, both far older than the window. A swap both name counts once, at the larger
     * rest (a swap is its inbound and coin); THORNode's word never frees a deposit the window still holds. REVIEW3-node: the window's calls
     * are read in full only from the RPC's first block (after a state sync it holds no transaction below it); below it, THORNode's whole
     * queue says what the account's swaps still hold.
     */
    const withQueue = async (subwallet: string, height: number, denoms: ReadonlySet<string>, window: WindowSwaps): Promise<RunningSwaps> => {
      const earliest = await sources.coverage.earliest()
      const partial = earliest > window.from
      if (partial) count('swap.index_short')
      const read = { from: partial ? earliest : window.from, txs: window.txs, partial }
      const queued = await boundedBy(timeoutMs * 4)(() => sources.swapQueue.queued(subwallet, height, denoms, read))
      if (queued === 'unknown') {
        count('swap.queue_unknown')
        return 'unknown'
      }
      const swaps = new Map<string, { denom: string; rest: bigint }>()
      window.open.forEach((swap, index) => swaps.set(swap.certain ? `${swap.id}#${swap.denom}` : `window#${index}`, { denom: swap.denom, rest: swap.rest }))
      for (const swap of queued) {
        const key = `${swap.id}#${swap.denom}`
        const known = swaps.get(key)
        if (known) {
          if (swap.rest > known.rest) known.rest = swap.rest
          continue
        }
        if (!window.open.some(open => open.id === swap.id)) count('swap.queued')
        swaps.set(key, { denom: swap.denom, rest: swap.rest })
      }
      const running = new Map<string, bigint>()
      for (const swap of swaps.values()) running.set(swap.denom, (running.get(swap.denom) ?? 0n) + swap.rest)
      return running
    }

    return {
      async sources(subwallet) {
        const address = account(subwallet)
        // Whether it is a sub-wallet at all comes first (nothing about an address that is none is read).
        if (!address || (inner.isSubwallet && !await inner.isSubwallet(address))) throw new FundingSourcesNotSubwalletError()
        const created = await sources.coverage.assertCovered(address)
        const report = await inner.sources(address)
        // Only a secured coin waits in THORChain's swap queue: an account that holds none has nothing a swap could still take.
        const secured = [...report.balances].filter(([denom, balance]) => balance > 0n && isSecuredDenom(denom))
        let running: RunningSwaps = new Map()
        if (secured.length) {
          const window = await runningSwaps(report.subwallet, report.height, created, report.flow)
          running = window === 'unknown' ? window : await withQueue(report.subwallet, report.height, new Set(secured.map(([denom]) => denom)), window)
        }
        if (running === 'unknown') count('swap.unknown')
        else if (running.size) count('swap.running')
        const pending = running === 'unknown' ? new Map(secured) : running
        return {
          ...report, flow: { ...report.flow, pending: new Map([[report.subwallet, pending]]) },
          ...(ownSource ? { knownRoot: (root: string) => inner.knownRoot(root, report.height) } : {}),
        }
      },
      knownRoot: (root, height) => inner.knownRoot(root, height),
      ...(inner.isSubwallet ? { isSubwallet: (address: string) => inner.isSubwallet!(address) } : {}),
      ...(prices ? { prices } : {}),
    }
  }

  const ownFunds = config.ownFunds
  const common = {
    screener: config.screener, metrics,
    ...(config.dust ? { dust: config.dust } : {}),
    ...(config.maxSourcesPerDenomination !== undefined ? { maxSourcesPerDenomination: config.maxSourcesPerDenomination } : {}),
    ...(config.maxConcurrentReadings !== undefined ? { maxConcurrentReadings: config.maxConcurrentReadings } : {}),
  }
  const ownFundsOptions = ownFunds ? {
    ...(ownFunds.shadow ? { ownFundsShadow: ownFunds.shadow } : {}),
  } : {}
  // Own funds on the tracing RPC itself (the operator's own): one reading, priced by THORNode, serves shields and own funds alike. On two that
  // must agree: an own-funds reading of its own over both, and a shield without an attestation screened on the first alone, as before.
  const separate = ownFunds?.sources !== undefined && ownFunds.sources !== config.sources
  const accounting = createShieldAccounting({
    ...common, fundingSources: readingOf(config.sources, separate ? undefined : ownFunds?.prices), ...(separate ? {} : ownFundsOptions),
  })
  const ownAccounting = ownFunds && separate
    ? createShieldAccounting({ ...common, fundingSources: readingOf(ownFunds.sources!, ownFunds.prices, true), ...ownFundsOptions })
    : accounting
  /**
   * An own-funds reading skips the admission window, so the tracing RPC's word is checked on a second source first: the sub-wallet's bank
   * balances at the reading's height on REDACTED_RPC must be the reading's, every denomination. Unreadable or different: unavailable.
   */
  const confirmBalances = async (report: FundingReport): Promise<void> => {
    let confirmed: ReadonlyMap<string, bigint>
    try {
      confirmed = await bounded(() => ownFunds!.balancesAt(report.subwallet, report.height))
    } catch (_error) {
      count('own_funds.balances_unavailable')
      throw new V2ScreeningUnavailableError(10)
    }
    for (const denom of new Set([...report.balances.keys(), ...confirmed.keys()])) {
      if ((report.balances.get(denom) ?? 0n) !== (confirmed.get(denom) ?? 0n)) {
        count('own_funds.balances_differ')
        throw new V2ScreeningUnavailableError(30)
      }
    }
  }
  return {
    ...accounting,
    basis: 'senders',
    ...(ownFunds ? { ownFunds: 'thornode' as const } : {}),
    async account(subwallet, beforeScreening, options) {
      // Without own funds this node reads no own value: an own-funds return is not one it can check (relayScreening.ts refuses it before it asks).
      if (options?.ownFunds && !ownFunds) throw new V2NodeLightError('own_funds')
      if (!options?.ownFunds) return accounting.account(subwallet, beforeScreening, options)
      return ownAccounting.account(subwallet, async report => {
        if (beforeScreening) await beforeScreening(report)
        await confirmBalances(report)
      }, options)
    },
  }
}
