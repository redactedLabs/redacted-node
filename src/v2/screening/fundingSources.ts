import { setupWasmExtension } from '@cosmjs/cosmwasm-stargate'
import { sha256 } from '@cosmjs/crypto'
import { fromBech32, fromUtf8, toBech32, toHex, toUtf8 } from '@cosmjs/encoding'
import { QueryClient } from '@cosmjs/stargate'
import { Comet38Client, CometClient, RpcClient, Tendermint34Client, Tendermint37Client } from '@cosmjs/tendermint-rpc'
import { QueryAllBalancesRequest, QueryAllBalancesResponse } from 'cosmjs-types/cosmos/bank/v1beta1/query'
import { BinaryReader, BinaryWriter } from 'cosmjs-types/binary'
import {
  QueryContractHistoryRequest, QueryContractHistoryResponse, QueryContractInfoRequest, QueryContractInfoResponse, QuerySmartContractStateRequest,
  QuerySmartContractStateResponse,
} from 'cosmjs-types/cosmwasm/wasm/v1/query'

import { parseProducerUrl } from '../endpoints'
import { bech32Address, isChainAddress, normalizeAddress, THOR_CHAIN, thorAddress } from './addresses'
import { claimKey, ContractRecord, SelfOnlyContracts, shippedSelfOnlyContracts, shippedUserPricedContracts, UserPricedContracts } from './userPriced'
import { hasAction, payoutKey, paysInMessage, proxyDialect, refundOf, reserveCreditOf, wasmEventAction } from './proxyDialect'

/**
 * Where a sub-wallet's funds came from (node duty 2, launch kit R4). Anyone
 * can send coins to a sub-wallet, and shielding (also the automatic return)
 * moves them into the Reserve, so the history behind every coin is traced
 * before a shield. This module reads that history; `holdBack.ts` screens its
 * sources and decides how much may be shielded (haircut accounting).
 *
 * Every credit in the history must be attributed, or the reading fails:
 *
 * - Credits inside transactions come from `tx_search` on
 *   `transfer.recipient`. Their sender and every account that put value into
 *   the same message (the funds of a call, a bank send) are the sources; a
 *   signer that put nothing in (a relayer, a keeper) is not. A sender that is
 *   another sub-wallet is followed (its own history, bounded); the proxy
 *   (Reserve payouts) and the sub-wallet itself are not sources.
 * - Credits and debits THORChain makes in a block's own events (EndBlock:
 *   swap outputs, and the swap queue taking secured assets) come from
 *   `block_search` and `block_results`.
 * - Credits paid by THORChain (module accounts such as Asgard, messages other
 *   than user messages, end-block payouts) are attributed from the chain's
 *   own records, never from Midgard (audit): in the same events as the credit,
 *   THORNode's `outbound` names the inbound transaction (`in_tx_id`) and that
 *   inbound's own record (`swap`, `refund`, `withdraw`, ...) names its sender
 *   and chain; a `secured_asset_deposit` names the Layer-1 sender. A credit
 *   without such a record names nobody (held back). Midgard is an index only:
 *   of the sub-wallet's swaps that may still be running, and of its
 *   transactions, which the index must hold.
 * - Completeness: the tracing RPC's transaction and block-event indexes must
 *   reach the sub-wallet's creation and the reading height, and at that height
 *   the sub-wallet's bank balance must equal indexed credits minus indexed
 *   debits. What arrived outside every indexed event is a credit that names
 *   nobody, placed at the end of the reading (held back); less than the index
 *   shows means the index misses debits (unavailable). These answers come from
 *   one RPC and carry no proofs: K mode requires the operator's own
 *   (docs/node-operator.md; proofs are a follow-up).
 *
 * The result is a flow: every transfer that credited or debited the shielded
 * sub-wallet or a sub-wallet it follows, and every THORChain payout to them,
 * in chain order, each credit with its attribution and each debit with what
 * it paid into (another sub-wallet, the Reserve, THORChain, a contract, or an
 * account outside). The accounting replays it.
 *
 * Each sub-wallet's history is kept as a checkpoint (in memory, bounded):
 * history up to a committed height never changes, so the next reading of the
 * same sub-wallet, shielded or followed, reads what came after it and again
 * the checkpoint's last `INDEX_TRAIL_BLOCKS`, which must match it (an index
 * that lagged or had a gap there is caught; any difference reads the history
 * in full). After a restart the first reading is a full one; the accounting
 * depends on the chain and the current verdicts only, so it comes out the
 * same. Concurrent readings of one history share one.
 *
 * No third party can block a sub-wallet's shields by paying it (the owner's
 * decision: resume, don't fail; hold back, don't block). A reading that
 * reaches its budget, or its bound on transactions or blocks, keeps what it
 * read as the checkpoint (complete up to a position in chain order) and
 * answers "reading in progress" (FundingSourcesInProgressError, 503); the next
 * reading continues from there. A transaction (or block) beyond the caps is
 * never parsed: what it paid the sub-wallet is summed and withheld, held back
 * as unattributed at the end of the reading. A history larger than a
 * sub-wallet's retained bound keeps its largest credits and the proxy's own
 * payouts (the owner's Reserve funding) and withholds the rest; Midgard's
 * bound holds back what it could not check instead of refusing the reading.
 */
export class FundingSourcesUnavailableError extends Error {
  constructor(
    message = 'Funding sources could not be read',
    /**
     * For metrics: a failed read, an index that cannot prove the history, Midgard behind or out of
     * sync, or the node's readings together at their bound (busy: retry, never the history's fault).
     * `providers_*` (REDACTED_NODE_INDEX=providers, agreeingSources.ts): an index source did not answer, answered
     * otherwise than another, or is behind the others; the node acts only on what the sources answer alike.
     * `history_not_indexed` (shieldSenders.ts, the Strict box): the tracing RPC's blocks start after the sub-wallet's creation and the
     * own-funds index holds no checkpoint of it the history could continue from: final for this node (another node, or the admission
     * window, serves the return).
     */
    readonly reason: 'read' | 'index_incomplete' | 'midgard_behind' | 'busy' | 'providers_unavailable' | 'providers_disagree' | 'providers_behind' | 'history_not_indexed' = 'read',
  ) {
    super(message)
    this.name = 'FundingSourcesUnavailableError'
  }
}

/**
 * A state of everyone's, not of one history: Midgard out of sync, the node's readings at their bound, or (REDACTED_NODE_INDEX=providers)
 * an index source that did not answer or is behind the others. Such a failure is never remembered against a sub-wallet (a failed full
 * reading is not repeated for a minute, a payer that could not be read is not held back for ten minutes): the next reading, with the
 * sources back, reads the history afresh, and what is held back never depends on a provider's load.
 *
 * Providers that answer one history otherwise (`providers_disagree`) are not such a state: the history itself is in doubt, and it stays so
 * until a provider changes. It is treated as any history that cannot be read: the failed reading of the shielded sub-wallet is answered
 * again for a minute without reading it again, and a paying sub-wallet whose history the providers dispute is not traced, what it paid
 * is held back (conservative, and the shield still goes on), as for any payer whose history cannot be read, but only for a minute, not
 * for ten: the providers can come to agree.
 */
export const isEveryonesState = (error: unknown): boolean => error instanceof FundingSourcesUnavailableError &&
  ['midgard_behind', 'busy', 'providers_unavailable', 'providers_behind'].includes(error.reason)

/** A checkpoint's trailing blocks read differently now (internal: the history is read in full). */
class CheckpointMismatch extends Error {}

/** The history is longer than this node reads (transactions, Midgard actions or denominations). */
export class FundingSourcesTooManyError extends Error {
  constructor() {
    super('Too many transactions to trace')
    this.name = 'FundingSourcesTooManyError'
  }
}

/** Funds whose origin neither the transaction index nor Midgard explains. */
export class FundingSourcesUnexplainedError extends Error {
  constructor() {
    super('Funds of unknown origin')
    this.name = 'FundingSourcesUnexplainedError'
  }
}

/** The address is not a sub-wallet of the proxy (`is_subwallet`): there is nothing to shield. */
export class FundingSourcesNotSubwalletError extends Error {
  constructor() {
    super('Not a sub-wallet of this deployment')
    this.name = 'FundingSourcesNotSubwalletError'
  }
}

/**
 * The reading reached its budget, or its bound on a sub-wallet's transactions
 * or blocks, before the end of the history. Not a failure: what it read is the
 * sub-wallet's checkpoint and the next reading continues from there (503
 * `reading_in_progress`, never remembered as a failed history). `reading` names
 * whose budget it was: a history another reading was reading is read on under
 * the next one's own.
 */
export class FundingSourcesInProgressError extends Error {
  constructor(readonly reading?: object) {
    super('Funding-source reading in progress')
    this.name = 'FundingSourcesInProgressError'
  }
}

export type FundingSource = { address: string; chain: string }
export type FlowCoin = { denom: string; amount: bigint }

/** What a debit of a traced sub-wallet paid into. */
export type DebitKind =
  /** Another traced sub-wallet: the credit there carries what this debit took. */
  | 'move'
  /** A sub-wallet this reading does not trace (its own shield traces this one). */
  | 'subwallet'
  /** The proxy, except a call's node fee: a shield into the Reserve. */
  | 'reserve'
  /** A THORChain module (MsgDeposit: swaps, liquidity, secured-asset exits). */
  | 'thorchain'
  /** A contract that ran in the same message (the funds of a call: a product such as FIN or CALC). */
  | 'contract'
  /**
   * An account outside the private system (a bank send, a relayer fee), a
   * contract paid without running (the fee collector), or the proxy's node
   * share of a call's protocol fee.
   */
  | 'public'

/**
 * REVIEW1-node: the node leaf a Strict return went in on, as the proxy's `hops_return` event names it (`leaf`): an own-funds leaf (`own`), a
 * screened-return leaf (`screened`) or none (`none`, it waits in the admission queue).
 */
export type ReturnLeaf = 'own' | 'screened' | 'none'

/** How a credit of a traced sub-wallet is attributed, before any screening. */
export type CreditSource =
  /**
   * A Reserve payout (the proxy): private value, screened when it entered.
   * `funding`: paid in the proxy's `transfer_to_subwallet` (its
   * `reserve_transfer` with `action_kind` 2), the Reserve's funding of this
   * sub-wallet. `withdrawal`: a withdrawal to its address (`action_kind` 1, anyone's
   * note: a payment between Redacted users). Both are checked value, which an
   * own-funds return may skip the admission window with (ownFunds.ts); a refund
   * of a rejected return, and any other Reserve payout, is neither. `unconsented` (errata E-51, the Strict dialect):
   * a funding of this account nobody consented to (`consent = none`), foreign like a stranger's payment.
   */
  | { kind: 'reserve'; funding?: true; withdrawal?: true; unconsented?: true }
  /** From another traced sub-wallet: it carries what that debit took. */
  | { kind: 'move' }
  /** From a sub-wallet this reading does not trace (bound reached, or its history cannot be read). */
  | { kind: 'unfollowed'; subwallet: string }
  /**
   * The sender and every account that signed the message and put value into
   * it are `sources`; sub-wallets that put value into that message are `via`;
   * a paying contract, or a module paying inside a user's message (a token a
   * contract mints through `denom`), is `product`, for the receiving
   * sub-wallet's own conversions. `paidIn`: the receiving sub-wallet itself
   * put value into the same message (its own call), so a product's payment
   * there is the proceeds of its own action (own-funds returns, ownFunds.ts).
   * `ownCall`: the message is the receiving sub-wallet's own `call_subwallet`
   * (the proxy ran it and the sub-wallet), whether or not it put value into it:
   * a contract's payment there (a withdrawal, a claim, a closing, a cancel) is
   * the payout of an action of its own, counted in the own proportion of what it
   * put into that contract (ownFunds.ts).
   * `claim`: the paying contract is a user-priced one (userPriced.ts: the list that ships with the
   * release, or the operator's own), and the payout is one the list guards: any payout of a
   * contract the list names, or, for an entry with a claim event, the payout in which the contract
   * emitted that event naming the receiving sub-wallet as the order's owner. `selfOnly` (pass 14,
   * D12): the paying contract is on the DAO's self-only list (and the payout is no claim), so
   * ownFunds.ts keeps the proportional rule for it; every other contract payout is capped.
   * `minted` (FINAL-REVIEW2-FIX node): the credit is a receipt the `product` minted in this message for the receiving sub-wallet's
   * own deposit into it (the `denom` module paid it, the `mint` event names that contract, `receiptMinter`): never a coin a contract
   * held and paid out.
   */
  | { kind: 'external'; sources: FundingSource[]; via: string[]; product?: string; paidIn?: true; ownCall?: true; claim?: true; selfOnly?: true; minted?: true }

/** A coin as THORNode writes it (`100 BTC-BTC`): the bank denominations its asset can be, and the amount. */
export type ThorCoin = { denoms: string[]; amount: bigint }

/** A sender of a THORChain payout to a traced sub-wallet (THORNode's own records). */
export type PayoutSender =
  /**
   * The receiving sub-wallet itself: its own swap, refund or withdrawal, as THORNode's record of the inbound names it
   * (`from`). `inTx`: the inbound the payout answers (THORNode's `in_tx_id`, upper-case); the debits of the sub-wallet in
   * that transaction are the action's input. `input`: the coins of the inbound's own record (`coin`), which name the
   * input of an action whose coins the swap queue took in EndBlock, with no debit in the inbound's transaction. `position` (REVIEW-node
   * M3): the THORChain position it comes out of (an LP withdraw's pool, RUNEPool, TCY staking), whose own value put in it draws on.
   * `reward` (BL-N02): THORNode's distribution to every TCY staker by its stake (`tcy_distribution`), no part of what was staked.
   */
  | { kind: 'own'; inTx?: string; input?: ThorCoin[]; position?: string; reward?: true }
  | { kind: 'subwallet'; address: string }
  /** `product`: a contract on THORChain (a product's own THORChain action, such as a swap it made). */
  | { kind: 'external'; address: string; chains: string[]; product?: true }
  /** A module account, the Reserve, or a sender no address format explains: names nobody. */
  | { kind: 'unattributed' }

/** Chain order: block height, transaction index in the block, event order; end-block payouts come after every transaction. */
export type FlowPosition = { height: number; index: number; event: number }
export const END_BLOCK = Number.MAX_SAFE_INTEGER

export type FlowTransfer = {
  kind: 'transfer'
  at: FlowPosition
  tx: string
  /** The message (`msg_index`) the transfer happened in; '' for the transaction as a whole. */
  scope: string
  from: string
  to: string
  coins: FlowCoin[]
  /**
   * Set when `from` is traced. `position` (REVIEW-node M3): a debit into THORChain that THORNode's own events of the transaction show
   * went into that position of the account (isThorchainPosition). `leaf` (REVIEW1-node): a Strict return into the Reserve, the node leaf it
   * went in on as the proxy's `hops_return` event names it (`returnLeafOf`). `inner` (FU-N8): the return slot this transfer paid
   * (`returnSlotInnerOf`), which the pending entry queued for it names. `newNode` (review H1): a bond that made the account the operator of a
   * node THORNode created in that transaction (`new_node`): the node; no position, and the node's bond is never the account's own again.
   * `*` (re-review R1): a withheld transaction's debit that paid the bond module: every node, from its block. Re-review F1: `*` as well on
   * a debit into the bond module that names neither a position nor a node (the flow's own reading of it; the checkpoint keeps it as it is).
   */
  debit?: { kind: DebitKind; product?: string; position?: string; leaf?: ReturnLeaf; inner?: string; newNode?: string }
  /** Set when `to` is traced. */
  credit?: CreditSource
}

export type FlowPayout = {
  kind: 'payout'
  at: FlowPosition
  /** Stable identity of the payout (action and payout). */
  id: string
  to: string
  coins: FlowCoin[]
  senders: PayoutSender[]
}

export type FlowEvent = FlowTransfer | FlowPayout

export type FundingFlow = {
  subwallet: string
  height: number
  /** Traced sub-wallets, the shielded one first. */
  traced: string[]
  /** Sub-wallets that paid a traced one but were not traced (bound reached, or history unreadable). */
  unfollowed: string[]
  events: FlowEvent[]
  /** Bank balances of every traced sub-wallet at `height`. */
  balances: Map<string, Map<string, bigint>>
  /** Per traced sub-wallet and denomination: payouts beyond what THORChain paid (dropped by the replay; none now that payouts come from the chain). */
  slack: Map<string, Map<string, bigint>>
  /**
   * Per traced sub-wallet and denomination: secured assets that its swaps
   * still running may yet take in EndBlock (not shieldable while they run).
   */
  pending?: Map<string, Map<string, bigint>>
  /**
   * REVIEW2-node L1: the TCY that THORNode staked for the shielded sub-wallet from claims (`tcy_claim` naming it as `rune_address`), up to
   * `height`, oldest first. A claim moves TCY from the tcy_claim module into the tcy_stake module and adds it to the staker's record
   * (handler_tcy_claim.go `UpdateTCYStaker`), with no debit of the account, and anyone with a claim can name any THORChain address: stake
   * every TCY reward is shared by and none of it the account's own (ownFunds.ts). Read only when the flow holds a TCY reward (`reward`);
   * 'unknown' when the claims could not be read whole (more than the history cap `maxTransactions`, 5,000 by default, or the reading's
   * budget spent): then no reward is own.
   */
  tcyClaims?: TcyClaim[] | 'unknown'
  /**
   * REVIEW2-node L1: THORNode's own record of the sub-wallet's TCY stake at `height` (FundingChain.tcyStake), read with the claims. Stake the
   * flow and the claims do not explain (a claim older than the index's first block, which a pruned node's search cannot find) shares every
   * reward as well; absent (the chain cannot say): no reward is own.
   */
  tcyStake?: bigint
  /**
   * Owner's decision of 2026-12-06: the rebonds and operator rotations that named the shielded sub-wallet (its checkpoint's BondMarks):
   * absent (the reader's index does not hold them, `bondIndexFrom`): no payout out of a bond is own.
   */
  bondMarks?: BondMarks
}

/** REVIEW2-node L1: one TCY claim THORNode staked for a sub-wallet (`tcy_claim`): its height and the TCY staked, in base units. */
export type TcyClaim = { height: number; amount: bigint }

/** The id of the credit that stands for what arrived outside every indexed event. */
export const unexplainedPayoutId = (address: string) => `unexplained:${address}`

export type FundingReport = {
  subwallet: string
  /** The height everything was read at. */
  height: number
  /** The shielded sub-wallet's bank balances at `height`. */
  balances: ReadonlyMap<string, bigint>
  flow: FundingFlow
  /**
   * The proxy's `is_known_root` at `height` on the source that made this reading, where it is not the accounting's own `knownRoot` (a light
   * node's own funds read on two tracing RPCs that must agree, screening/shieldSenders.ts). Absent: the accounting's `knownRoot`.
   */
  knownRoot?(root: string): Promise<boolean>
}

/** A price as a fraction: `num / den` RUNE base units per one base unit of a denomination. */
export type Rational = { num: bigint; den: bigint }

/**
 * A price known within a range: the lower and the higher of two adjacent hourly samples. The accounting values what the
 * sub-wallet holds or puts in at `low` and converts value into units of what it receives at `high`: whichever way the
 * price moved, the worse for its own value.
 */
export type PriceRange = { low: Rational; high: Rational }

/**
 * The reference price of own-funds accounting (ownFunds.ts): what a contract's or THORChain's payout in another
 * denomination is held against. THORChain pool prices in RUNE, around a block's height; undefined where there is none (no
 * pool for the denomination, a pool too shallow to trust, or the price source cannot say), which the accounting reads as
 * "not proven": foreign. A single price stands for a range whose ends are equal.
 */
export type PriceReference = {
  runePrice(denom: string, height: number): Promise<PriceRange | Rational | undefined>
  /**
   * K-N3: whether the reference answers this price from what it already holds (its recordings), with no question to THORNode. Such a
   * price is no lookup against a reading's bound (ownFunds.ts MAX_PRICE_LOOKUPS). Absent: every price is a lookup.
   */
  recorded?(denom: string, height: number): boolean
  /**
   * FINAL-REVIEW2-FIX node: whether no market prices `denom` around `height`, as the reference knows it, never a guess: `true` only when
   * every sample its price would use (the bucket end before the block's and the block's own, or the tip) was read in full, FIN's list of
   * pairs and every book included, and none of them prices the denomination; `false` when one does (or a THORChain pool names it); undefined
   * when it cannot tell (a miss, a pruned height, a FIN read that did not answer, an RPC behind the block, a source that fails or has no
   * answer). ownFunds.ts takes only `true` for "no market" (the same-action rule); anything else keeps the cap. Absent: it cannot tell.
   */
  noMarket?(denom: string, height: number): Promise<boolean | undefined>
  /**
   * FINAL-REVIEW2-FIX node: whether `contract` is one of FIN's pairs of Rujira's own (thornodePrices.ts `FinPair.trusted`: made by an address
   * that stored a FIN code) made at or before `height`: an order book, where every trader sets the price. Absent, or a source that cannot
   * say: false.
   */
  finPair?(contract: string, height: number): Promise<boolean>
}

export type FundingSourceReader = {
  sources(subwallet: string): Promise<FundingReport>
  /**
   * Whether `root` was a known root of the proxy at `height`: a shield's
   * control note is in its root, so the action that created it (the
   * sub-wallet's previous one) landed by then and the reading has it.
   */
  knownRoot(root: string, height: number): Promise<boolean>
  /**
   * Whether `address` is a sub-wallet of the proxy (its `is_subwallet`; a positive answer is kept), asked before anything
   * about the address is screened or read, so that no answer about the screening lists depends on an address that is none.
   */
  isSubwallet?(address: string): Promise<boolean>
  /** What a sub-wallet's checkpoint retains (transfers, scope entries, withheld transactions); undefined without one. */
  retained?(subwallet: string): number | undefined
  /**
   * The height up to which a sub-wallet's history is verified in a checkpoint this reader holds (in memory or in its persistent
   * store): a reading continues from there and needs the chain's blocks only above it. Undefined without one.
   */
  checkpoint?(subwallet: string): { height: number } | undefined
  /** The reference price of own-funds returns (a contract's payout in another denomination, ownFunds.ts); without one it is not priced. */
  prices?: PriceReference
  /**
   * The most recent credits of any account (a direct Reserve deposit's depositor, depositSources.ts): its credits in `denoms`, newest
   * first, each with what named who paid it, within RECENT_CREDIT_BOUNDS. `visit` gets each credit as it is read and says whether to go
   * on (true) or to stop (false): a reading that is given enough reads no more. `begin` is told, before the first credit, the height
   * everything is read at and the account's balance of `denoms` there (0, not read, with `before`), and may throw to end the reading.
   * `before`: only credits below this height (what funded an action that paid out later). Over a bound it throws
   * FundingSourcesTooManyError after the credits it did visit; it never guesses. `exhausted`: every credit inside the lookback was visited
   * and the visitor never stopped.
   */
  recentCredits?(address: string, denoms: readonly string[], options: {
    before?: number
    begin?: (info: { height: number; balance: bigint }) => void
    visit: (credit: RecentCredit) => Promise<boolean>
    /**
     * Pass 14 (D14): the address's debits of `denoms` in the same window, handed over in the same newest-first order between the credits
     * (a debit at height h comes before every credit of a lower height and after every credit of a higher one), so that a credit already
     * spent no longer covers a deposit. Read only when given (a second search, `transfer.sender`).
     */
    debit?: (debit: RecentDebit) => void
  }): Promise<{ height: number; balance: bigint; exhausted: boolean }>
  /**
   * What `address` paid into the account `to` (a contract): its transactions with a transfer from it to `to`, newest first, the coins of
   * each summed, at heights below `before`, at most `limit` of them, however long ago (a targeted query; at most
   * RECENT_CREDIT_BOUNDS.maxTransactions are read, then FundingSourcesTooManyError). What funded a payout the contract made to it in an
   * action of its own, when that action paid nothing in.
   */
  recentPayments?(address: string, to: string, options: { before: number; limit: number }): Promise<Array<{ height: number; coins: FlowCoin[] }>>
  /**
   * G6: what the sub-wallet has sent out as secured-asset exits (`SECURE-:ADDR`) up to `height`, every one however long ago: THORNode's own
   * record of each exit (`secured_asset_withdraw`: the coin burned and the Layer-1 address it was sent to). What a return to a coin's
   * recorded sender subtracts (returnToSender.ts). Over RECENT_CREDIT_BOUNDS.maxTransactions it throws FundingSourcesTooManyError; an
   * exit this node cannot read is FundingSourcesUnavailableError, never a guess.
   */
  securedExits?(subwallet: string, options: { height: number }): Promise<SecuredExit[]>
}

/** One secured-asset exit of a sub-wallet (THORNode's `secured_asset_withdraw`): the Layer-1 address in the comparison form of `normalizeAddress`. */
export type SecuredExit = { height: number; denom: string; amount: bigint; address: string; chain: string }

/**
 * A persistent store of verified checkpoints (ledgerStore.ts): the own-funds index of a node whose THORNode keeps only a window of
 * blocks. The reader asks it for a sub-wallet's checkpoint it does not hold in memory, hands it every verified checkpoint it makes
 * (never a reading in progress), and tells it to forget one whose trail no longer reads the same. Every method is synchronous and
 * never throws out of the reader's path: a store that cannot read answers undefined, one that cannot write says so itself (the
 * checkpoint stays in memory, as without a store).
 */
export type CheckpointStore = {
  load(address: string): Ledger | undefined
  save(ledger: Ledger): void
  forget(address: string): void
}

/**
 * The bounds of a recent-credits reading (a direct deposit's source check). Every one is a bound on what this node reads, never on what a
 * depositor may hold: beyond one the reading is incomplete and nothing is signed on it (a transient answer, another node may try).
 */
export type RecentCreditBounds = {
  /** Blocks back from the reading height: older credits are not looked at (30 days at 6 s per block). */
  lookbackBlocks: number
  /** Credits in the asked denominations one reading examines. */
  maxCredits: number
  /** Transactions one reading parses, whatever they credit. */
  maxTransactions: number
  /** Blocks whose own events one reading reads (swap outputs and secured-asset mints paid in EndBlock). */
  maxBlocks: number
}

export const RECENT_CREDIT_BOUNDS: RecentCreditBounds = { lookbackBlocks: 432_000, maxCredits: 64, maxTransactions: 200, maxBlocks: 32 }

/** What named who paid one credit of a recent-credits reading (the machinery of a sub-wallet's flow, for one credit). */
export type CreditAttribution =
  /**
   * Whose value paid it (each is screened): the sender and every account that signed the message (who started it: one that put value
   * in, or a keeper or bot that put none), or THORNode's record of the inbound (its Layer-1 sender).
   */
  | { kind: 'sources'; sources: FundingSource[] }
  /** The proxy's own payout (a Reserve withdrawal, a refund): value that was checked when it entered the Reserve. */
  | { kind: 'reserve' }
  /** THORChain paid the account for an action of its own (its swap, refund or withdrawal); `input`: THORNode's record of what it put in. */
  | { kind: 'own_action'; input?: ThorCoin[] }
  /**
   * A contract (or a module inside a user's message) paid the account in a message it signed or paid into: an action of its own (a swap, a
   * liquidity or lending withdrawal, a claim). `paid`: what it paid in that message (the input of a swap or a deposit; nothing for a
   * later call). `fallback`: the contract and the message's signers, screened when nothing it paid into the contract can be found.
   */
  | { kind: 'own_contract'; contract: string; paid: FlowCoin[]; fallback: FundingSource[] }
  /** Nothing names who paid it (a module's payout without a record, a record that names nobody). */
  | { kind: 'unattributed' }

export type RecentCredit = { height: number; denom: string; amount: bigint; attribution: CreditAttribution }
/** A debit of the account in a recent-credits reading (D14): what left it, by height and coin. */
export type RecentDebit = { height: number; denom: string; amount: bigint }

type Attribute = { key: string | Uint8Array; value: string | Uint8Array }
export type TxEvent = { type: string; attributes: readonly Attribute[] }
export type IndexedTx = {
  height: number
  code: number
  events: readonly TxEvent[]
  /** Transaction hash (hex); derived from the content when a source omits it. */
  hash?: string
  /** Position in its block. */
  index?: number
}
export type TxSearchPage = { totalCount: number; txs: readonly IndexedTx[] }

/** What the reader needs from the chain (a CometBFT RPC with a full transaction and block index). */
export type FundingChain = {
  height(): Promise<number>
  /** How many transactions the block at `height` holds (its header's data): the index must hold as many. */
  blockTxCount(height: number): Promise<number>
  /** All bank balances of `address` at `height`. */
  balances(address: string, height: number): Promise<Map<string, bigint>>
  search(query: string, page: number, perPage: number): Promise<TxSearchPage>
  /**
   * Heights of the blocks whose own events (FinalizeBlock: BeginBlock and
   * EndBlock, where THORChain's swap queue takes secured assets) match
   * `query` (CometBFT `block_search`, ascending).
   */
  blockSearch(query: string, page: number, perPage: number): Promise<{ totalCount: number; heights: number[] }>
  /** A block's own events (`block_results`: `finalize_block_events`). */
  blockEvents(height: number): Promise<readonly TxEvent[]>
  /** Whether `address` is a sub-wallet of the proxy (the proxy's `is_subwallet`). */
  isSubwallet(address: string): Promise<boolean>
  /** Who instantiated the contract at `address`; undefined when there is none (yet). */
  contractCreator(address: string): Promise<string | undefined>
  /**
   * The SHA-256 (lower-case hex) of the code the contract at `address` runs, as the chain records it, read at the chain's tip (a
   * migration of the contract changes the answer for its earlier payouts too). Asked only where a list of user-priced contracts names
   * code checksums (userPriced.ts): one contract-info read per distinct payer, and one code read per code id. A read that fails throws,
   * and so does an address with no contract: never read as "no such contract", which would leave a contract unguarded (nothing pays from
   * an address that is no contract, so a reading that stops there is a reading nobody misses). `undefined`: the chain has no code record.
   */
  contractCode?(address: string): Promise<string | undefined>
  /**
   * FU-REVIEW4 H1: the contract at `address` as the chain records it at `height` (its creator, its admin, its code history: userPriced.ts
   * `ContractRecord`), what a self-only entry that binds a deployment is judged by. Asked where the self-only list binds one, of each
   * contract that pays a traced sub-wallet, at the reading's height; a history longer than MAX_CONTRACT_HISTORY entries comes back
   * `complete: false`. A read that fails throws, and so does an address with no contract (as `contractCode`). Optional.
   */
  contractRecord?(address: string, height: number): Promise<ContractRecord | undefined>
  /** FU-REVIEW4 H1: the SHA-256 (lower-case hex) of the stored code `codeId` (a code id never changes what it holds); a failed read throws. */
  codeChecksum?(codeId: string): Promise<string | undefined>
  /**
   * The block the contract at `address` was instantiated in (the chain's own record of it, read at the tip). What was paid into a contract
   * was paid from its creation on, so an index that holds every block from there on holds all that was ever paid into it; the one exception
   * is an address that can be worked out in advance and was paid before the contract existed (the guide, section 11). Asked only where the
   * reader checks that the index reaches back (`requireHistoryReach`), and only of an address a contract has (32 bytes: a module account
   * has no creation); a failed read throws, and so does an address that is no contract. Optional.
   */
  contractCreationHeight?(address: string): Promise<number | undefined>
  /** The time (unix seconds) of the block at `height`, for the reference price of own-funds returns (optional). */
  blockTime?(height: number): Promise<number>
  /**
   * The first block this tracing RPC holds (the `earliest_block_height` of its status): a node started from a pruned snapshot has nothing
   * before it, and answers a query over older blocks with what it has, without an error. Asked only where the reader checks that the index
   * reaches back over a window (`requireHistoryReach`, REDACTED_NODE_INDEX=providers); optional.
   */
  earliestHeight?(): Promise<number>
  /**
   * REVIEW2-node L1: THORNode's own record of the TCY `address` has staked at `height` (`/types.Query/TCYStaker`), 0 for none. Read with a
   * TCY reward's claims (FundingFlow.tcyStake); without it no reward is own.
   */
  tcyStake?(address: string, height: number): Promise<bigint>
  /** The proxy's `is_known_root` at `height`. */
  knownRoot(root: string, height: number): Promise<boolean>
}

/** REVIEW2-node L1: THORNode's query of one TCY staker (proto/thorchain/v1/types/query_tcy_stakers.proto), served over `abci_query`. */
export const THORNODE_TCY_STAKER_PATH = '/types.Query/TCYStaker'
/** QueryTCYStakerRequest { address = 1; height = 2 } (both strings). */
export const encodeTcyStakerRequest = (address: string, height: number): Uint8Array =>
  new BinaryWriter().uint32(10).string(address).uint32(18).string(String(height)).finish()
/**
 * QueryTCYStakerResponse { address = 1; amount = 2 } (both strings): the amount, for `address` only. Anything else is unavailable, never a
 * guess (another address, an amount that is no number).
 */
export const decodeTcyStakerResponse = (bytes: Uint8Array, address: string): bigint => {
  let staker = ''
  let amount = ''
  try {
    const reader = new BinaryReader(bytes)
    while (reader.pos < reader.len) {
      const tag = reader.uint32()
      if (tag === 10) staker = reader.string()
      else if (tag === 18) amount = reader.string()
      else reader.skipType(tag & 7)
    }
  } catch (_error) {
    throw new FundingSourcesUnavailableError()
  }
  if (staker.toLowerCase() !== address.toLowerCase() || !/^\d{1,78}$/.test(amount)) throw new FundingSourcesUnavailableError()
  return BigInt(amount)
}
/** THORNode answers the query for an address that has never staked (or staked all out) with this error (keeper GetTCYStaker): none staked. */
export const isNoTcyStaker = (error: unknown): boolean => /TCYStaker doesn't exist/.test(error instanceof Error ? error.message : String(error))

export type MidgardTransfer = { address: string; coins: { asset: string; amount: string }[]; height?: string | null; txID?: string }
export type MidgardAction = {
  height: string
  type: string
  status: string
  in: MidgardTransfer[]
  out: MidgardTransfer[]
  metadata?: Record<string, unknown>
}
export type FundingMidgard = {
  /** Midgard's aggregated height while it is in sync, undefined while it is not. */
  height(): Promise<number | undefined>
  /** One page of actions involving `address`, newest first. */
  actions(address: string, nextPageToken?: string): Promise<{ actions: MidgardAction[]; nextPageToken?: string }>
  /**
   * A pool's depths (RUNE and asset, in THORChain's 8-decimal units) in the last two hours ending at or before `at` (unix
   * seconds), the older first; undefined when Midgard has none (optional: the reference price of own-funds returns).
   */
  depths?(pool: string, at: number): Promise<Array<{ assetDepth: bigint; runeDepth: bigint }> | undefined>
}

/** THORChain module accounts that pay protocol flows (THORNode 3.20.3). */
export const THORCHAIN_MODULE_NAMES = [
  'asgard', 'bond', 'reserve', 'lending', 'affiliate_collector', 'thorchain', 'tcy_claim', 'tcy_stake', 'treasury',
  'rune_pool',
] as const

export const moduleAccount = (name: string, prefix = 'thor'): string => toBech32(prefix, sha256(toUtf8(name)).slice(0, 20))

/**
 * Every module account of THORNode 3.20.3 (`app/app.go` maccPerms). Value a
 * sub-wallet sends to any of them goes into THORChain (a deposit, a swap, a
 * reserve), never to an outside account; one that pays a sub-wallet (a payout)
 * names nobody. Credits from the other modules inside a user's message (a
 * token a contract mints through `denom`) are a product's payment, screened
 * like any credit.
 */
export const THORNODE_MODULE_NAMES = [
  ...THORCHAIN_MODULE_NAMES, 'fee_collector', 'mint', 'bonded_tokens_pool', 'not_bonded_tokens_pool', 'wasm', 'denom',
  'scheduler', 'pol_reserve', 'stable_reserve',
] as const

/**
 * Messages a user signs; anything else (observations, network messages) is a
 * THORChain protocol message whose payouts are attributed from THORNode's own records.
 */
const USER_MESSAGES = new Set([
  '/cosmos.bank.v1beta1.MsgSend', '/cosmos.bank.v1beta1.MsgMultiSend', '/types.MsgSend', '/types.MsgDeposit',
  '/cosmwasm.wasm.v1.MsgExecuteContract', '/cosmwasm.wasm.v1.MsgInstantiateContract',
  '/cosmwasm.wasm.v1.MsgInstantiateContract2',
  // THORNode accepts authz (ante.go): a user's MsgExec runs user messages. Otherwise a keeper could
  // wrap a sub-wallet's payout in one and make it a protocol payout nobody explains (held back).
  '/cosmos.authz.v1beta1.MsgExec',
])

/** Midgard action types that record user transactions: the index must hold each (a cross-check). */
const MIDGARD_TRANSACTION_TYPES = new Set(['send', 'contract'])
/**
 * THORNode records that end a swap, keyed by its inbound transaction: a
 * native payout (`outbound`), a scheduled Layer-1 payout, a refund, or the
 * end of a streaming swap. A secured-asset swap without one is still running.
 */
export const SWAP_END_KEYS = ['outbound.in_tx_id', 'scheduled_outbound.in_hash', 'refund.id', 'streaming_swap.tx_id'] as const
/** Every reading re-reads this much of a checkpoint's history and requires it unchanged. */
export const INDEX_TRAIL_BLOCKS = 100
/** The proxy's `reserve_transfer` `action_kind` of `transfer_to_subwallet` (protocol-v2 `ActionKind::ReserveToSubwallet`). */
export const RESERVE_TO_SUBWALLET = '2'
/** ... and of a withdrawal (`ActionKind::Withdraw`): the note's value paid to an address, here a sub-wallet's (a payment between Redacted users). */
export const RESERVE_WITHDRAWAL = '1'

/**
 * A streaming swap runs up to a day after it starts (THORNode's
 * `StreamingSwapMaxLength`, 14,400 blocks), so twice that: an incremental
 * reading looks at Midgard's swaps that started this far before its
 * checkpoint, and a swap older than this at the reading has ended.
 */
export const PAYOUT_MARGIN_BLOCKS = 28_800
const MAX_CHECKPOINTS = 10_000
/** Transfers and the scope entries kept with them in checkpoints altogether (about 100 MB); the least recently used go first. */
const MAX_CHECKPOINT_EVENTS = 500_000
/**
 * What one sub-wallet's checkpoint retains (transfers, scope entries, one per withheld transaction). Beyond it the
 * credits of anyone but the proxy are compacted into withheld value, the smallest first, down to half of it; a
 * history that still does not fit (its own debits and Reserve payouts alone) is too long.
 */
export const MAX_LEDGER_SIZE = 100_000
/** Credits per denomination compaction keeps first: every one the largest screening budget (1,024) could screen. */
const COMPACTION_KEEP = 1_024
/** Page sizes for a transaction query whose page is larger than the answer cap; each divides the one before. */
const PAGE_SIZES = [100, 50, 25, 5, 1]
/** Denominations one balance, or one withheld transaction, may hold. */
const MAX_DENOMINATIONS = 1_000

/** Transaction indexing trails block commits: read a couple of blocks behind the tip. */
const INDEX_SETTLE_BLOCKS = 2

/** A followed sub-wallet whose history could not be read is not tried again for this long. */
const UNREADABLE_RETRY_MS = 10 * 60_000

/** How long the code checksum of a contract is remembered, and how many contracts are (user-priced lists that name code checksums). */
const CODE_CHECKSUM_TTL_MS = 10 * 60_000
const MAX_CODE_CHECKSUMS = 10_000
/**
 * FU-REVIEW4 H1: the code history entries of one contract the node reads (100 a page); a longer history is never self-only. Rujira's Ghost
 * vaults had 1 to 15 on 26.9.2026 (the K launch kit's chain snapshot).
 */
export const MAX_CONTRACT_HISTORY = 300
/** The contract records a reader keeps (each answers payouts up to the height it was read at), and the code ids' checksums. */
const MAX_CONTRACT_RECORDS = 10_000
const MAX_CODE_IDS = 4_096

/** A contract record as a chain must give it for `height` (userPriced.ts `ContractRecord`): anything else is unavailable. */
const isContractRecord = (record: unknown, height: number): record is ContractRecord => {
  if (!record || typeof record !== 'object') return false
  const { creator, admin, codes, complete, height: readAt } = record as Record<string, unknown>
  if (typeof creator !== 'string' || creator.length < 1 || creator.length > 128 || (admin !== undefined && (typeof admin !== 'string' || admin.length < 1 || admin.length > 128)) ||
      typeof complete !== 'boolean' || readAt !== height || !Array.isArray(codes) || codes.length < 1 || codes.length > MAX_CONTRACT_HISTORY) return false
  let last = 0
  for (const entry of codes as unknown[]) {
    if (!entry || typeof entry !== 'object') return false
    const { codeId, height: at } = entry as Record<string, unknown>
    if (typeof codeId !== 'string' || !/^[1-9]\d{0,19}$/.test(codeId) || typeof at !== 'number' || !Number.isSafeInteger(at) || at < last || at > height) return false
    last = at
  }
  return true
}

/** Blocks per `block_search` page; each is then read in full (`block_results`). */
const BLOCKS_PER_PAGE = 20
/** Where a block's own events sit: BeginBlock before its transactions, EndBlock after them (before payouts). */
const BEGIN_BLOCK_INDEX = -1
const END_BLOCK_INDEX = END_BLOCK - 1

/**
 * A secured asset's bank denomination (`btc-btc`). A swap from it does not
 * move it in the deposit transaction: THORChain's swap queue takes it in
 * EndBlock, possibly over many blocks (streaming, limit swaps).
 */
export const isSecuredDenom = (denom: string): boolean => /^[a-z0-9]{1,12}-[a-z0-9._-]{1,128}$/.test(denom)

/**
 * Errata E-98: a synth's bank denomination (`btc/btc`, `eth/usdc-0x…`): `chain/symbol` in lower case, of a chain other than THORChain
 * (`thor/…` is none) and other than a token factory's prefix (`x/…`). Its chain and symbol in THORNode's upper case, or undefined.
 */
export const isSynthDenom = (denom: string): { chain: string; symbol: string } | undefined => {
  const match = /^([a-z0-9]{1,12})\/([a-z0-9][a-z0-9._-]{0,127})$/.exec(denom)
  if (!match || match[1] === 'x' || match[1] === 'thor') return undefined
  return { chain: match[1].toUpperCase(), symbol: match[2].toUpperCase() }
}

const text = (value: string | Uint8Array): string =>
  typeof value === 'string' ? value : new TextDecoder().decode(value)

type Coin = FlowCoin

/** A bank `amount` attribute (`100rune,5x/ruji`); empty for no coins. */
export const parseEventCoins = (value: string): Coin[] => {
  if (value === '') return []
  return value.split(',').map(item => {
    const match = /^(\d{1,78})([a-zA-Z][a-zA-Z0-9/:._-]{0,127})$/.exec(item)
    if (!match) throw new FundingSourcesUnavailableError()
    return { denom: match[2], amount: BigInt(match[1]) }
  })
}

export type Transfer = { recipient: string; sender: string; coins: Coin[]; scope: string }
/**
 * A payout's sender as THORNode records it (the inbound's `from` on its `chain`); null: no record names one.
 * `inTx`: the inbound transaction the payout answers (`outbound.in_tx_id`); `input`: that inbound's `coin`.
 * `position` (REVIEW-node M3): the THORChain position the payout comes out of, as THORNode's own record of it names it (isThorchainPosition).
 */
export type ChainSender = { address: string; chain: string; inTx?: string; input?: ThorCoin[]; position?: string; reward?: true } | null
/**
 * REVIEW-node M3: a THORChain position of an account, as the own-funds replay keeps what it put in: a liquidity pool (`lp:` and THORNode's
 * pool, `lp:ETH.ETH`), RUNEPool (`runepool`) and TCY staking (`tcy`). THORNode names the position in its own events of the account's
 * transaction (`add_liquidity` or `pending_liquidity`, `rune_pool_deposit`, `tcy_stake`) and of the payout (`withdraw`, `rune_pool_withdraw`,
 * `tcy_unstake`).
 *
 * Owner's decision of 2026-12-06: a node bond (`bond:` and the node's address, `bond:thor1…`), the RUNE the account bonded to that node as
 * a provider of its own (`bond` of type `bond_paid`) and THORNode returned to it (`bond` of type `bond_returned`).
 */
export const isThorchainPosition = (value: string): boolean =>
  /^(lp:[A-Z0-9]{1,12}\.[A-Z0-9._-]{1,128}|runepool|tcy|bond:(?:thor|sthor|tthor)1[02-9ac-hj-np-z]{38})$/.test(value)
/** Owner's decision of 2026-12-06: the bond position of a node address (a 20-byte THORChain account); undefined for anything else. */
export const bondPosition = (node: string | undefined): string | undefined => {
  const address = node ? thorAddress(node) : undefined
  const position = address ? `bond:${address}` : undefined
  return position && isThorchainPosition(position) ? position : undefined
}
/** The node of a bond position (`bond:<node>`), or undefined for a position that is no bond. */
export const bondNodeOf = (position: string | undefined): string | undefined =>
  position?.startsWith('bond:') && isThorchainPosition(position) ? position.slice('bond:'.length) : undefined
/**
 * Owner's decision of 2026-12-06: the rebonds and operator rotations that named a sub-wallet (THORNode's `rebond` with it as
 * `old_bond_address` or `new_bond_address`, `operator_rotate` with it as `signer` or `operator_address`), read from the transaction index
 * from `from` on with no gap: per node address, the first height one touched the account's bond there (`*`: every node, for a history
 * of them too long to read). Every payout out of the bond at such a node from that height on is foreign, for good (ownFunds.ts).
 */
export type BondMarks = { from: number; nodes: Map<string, number> }
/** Distinct nodes BondMarks keeps; beyond them every node is marked from the first height of any (`*`). */
export const MAX_BOND_MARK_NODES = 64
/** A key of BondMarks.nodes: a node address of a bond position, or `*`. */
export const isBondMarkNode = (value: string): boolean => value === '*' || bondPosition(value) === `bond:${value}`
/**
 * `wasm`: contract responses as `contract#action` (the proxy's `call_subwallet`, `shield_from_subwallet`);
 * `providers`: every sender of a transfer in the message (who put value into it, contracts included).
 */
export type Scope = {
  signers: Set<string>; executed: Set<string>; actions: Set<string>; wasm: Set<string>; providers: Set<string>
  /**
   * The claim events of the list of user-priced contracts (userPriced.ts), as `claimKey`s: the contract that emitted the event
   * naming an order's owner in this message (a limit order's filled proceeds paid out to the owner).
   */
  claims: Set<string>
  /**
   * K-N6: the tokens minted in this message through THORNode's `denom` module, as `minter#denom#amount`: its `mint` event names the
   * contract that minted (`mint_to_address`; on mainnet the minting contract, e.g. a Ghost vault's receipts or fee shares, while the
   * coins go to the recipient in the module's transfer). Optional: a ledger written before it has none, and then no receipt is bound.
   */
  mints?: Set<string>
}
type ParsedTx = { transfers: Transfer[]; scopes: Map<string, Scope>; initiators: Set<string> }

const newScope = (): Scope => ({ signers: new Set(), executed: new Set(), actions: new Set(), wasm: new Set(), providers: new Set(), claims: new Set(), mints: new Set() })

/** K-N6: a mint's key in `Scope.mints`. */
export const mintKey = (minter: string, denom: string, amount: bigint): string => `${minter}#${denom}#${amount}`

/** A `transfer` event's (recipient, sender, amount) triples, paired in order; a dangling attribute is an error. */
const transferTriples = (event: TxEvent): Array<{ recipient: string; sender: string; amount: string }> => {
  const found: Array<{ recipient: string; sender: string; amount: string }> = []
  let current: Partial<Record<'recipient' | 'sender' | 'amount', string>> = {}
  for (const attribute of event.attributes) {
    const key = text(attribute.key)
    if (key !== 'recipient' && key !== 'sender' && key !== 'amount') continue
    if (current[key] !== undefined) throw new FundingSourcesUnavailableError()
    current[key] = text(attribute.value)
    if (current.recipient !== undefined && current.sender !== undefined && current.amount !== undefined) {
      found.push({ recipient: current.recipient, sender: current.sender, amount: current.amount })
      current = {}
    }
  }
  if (Object.keys(current).length) throw new FundingSourcesUnavailableError()
  return found
}

/**
 * What one transaction may hold (reading limits below): more messages
 * (distinct `msg_index`) or transfers than this is a history too long to read.
 */
export type TxLimits = { messages: number; transfers: number }

/**
 * Errata E-51: the consent a Reserve payout to an account carries (`hops_spend` with `kind` fund or slow_release, `hops_queue_paid`), recorded
 * as `contract#action[#kind]@consent` so that the dialect's own-value keys can name `@owner` and `@create` (proxyDialect.ts). Only a value
 * of the three the proxy writes is recorded; anything else reads as no consent.
 */
/** The number of payouts to `recipient` recorded before this one in the message (the per-credit key's `n`). */
const payoutsTo = (wasm: ReadonlySet<string>, contract: string, recipient: string): number => {
  const marker = `>${recipient}#`
  let n = 0
  for (const recorded of wasm) if (recorded.startsWith(`${contract}#`) && recorded.lastIndexOf(marker) >= 0) n += 1
  return n
}

const addConsentKey = (wasm: Set<string>, contract: string, action: string, kind: string | undefined, attributes: ReadonlyArray<readonly [string, string]>) => {
  const attribute = (name: string) => attributes.find(([key]) => key === name)?.[1]
  // Errata E-67: a refund of a pending entry pays its source in this message too (an eviction beside the action's payouts), never as own value.
  const refund = refundOf(action, attribute)
  if (refund) wasm.add(payoutKey(contract, refund.key, refund.recipient, payoutsTo(wasm, contract, refund.recipient)))
  const consentKey = proxyDialect().events.consentAttribute[action]
  if (consentKey === undefined) return
  const value = attribute(consentKey)
  const consent = value === 'owner' || value === 'create' || value === 'none' ? value : undefined
  const key = `${action}${kind !== undefined ? `#${kind}` : ''}${consent !== undefined ? `@${consent}` : ''}`
  if (consent !== undefined) wasm.add(`${contract}#${key}`)
  // Per credit (pass 14 review): a payout that moved coins in this message, keyed by its recipient and its place among that
  // recipient's payouts here (proxyDialect.ts `reserveCreditOf`).
  if (paysInMessage(action, attribute)) {
    const recipient = attribute('recipient')!
    wasm.add(payoutKey(contract, key, recipient, payoutsTo(wasm, contract, recipient)))
  }
}

/**
 * Transfers, and per message (`msg_index`, cosmos-sdk 0.50) who acted and
 * which contracts ran. Events without a message index (the ante handler)
 * belong to the transaction as a whole. With `limits`, a transaction beyond
 * them is refused (FundingSourcesTooManyError) while it is parsed.
 * `claimEvents`: the claim event types of the list of user-priced contracts
 * (userPriced.ts) with the attribute that names an order's owner; the list
 * that ships with the release unless given.
 */
export const parseIndexedTx = (events: readonly TxEvent[], limits?: TxLimits,
  claimEvents: ReadonlyMap<string, string> = shippedUserPricedContracts().claimEvents): ParsedTx => {
  const transfers: Transfer[] = []
  const scopes = new Map<string, Scope>()
  const initiators = new Set<string>()
  let messages = 0
  const scope = (index: string): Scope => {
    let found = scopes.get(index)
    if (!found) {
      if (index !== '' && limits && ++messages > limits.messages) throw new FundingSourcesTooManyError()
      scopes.set(index, found = newScope())
    }
    return found
  }
  for (const event of events) {
    if (event.type === 'transfer') {
      let index = ''
      for (const attribute of event.attributes) if (text(attribute.key) === 'msg_index') { index = text(attribute.value); break }
      for (const triple of transferTriples(event)) {
        transfers.push({ recipient: triple.recipient, sender: triple.sender, coins: parseEventCoins(triple.amount), scope: index })
        if (limits && transfers.length > limits.transfers) throw new FundingSourcesTooManyError()
        scope(index).providers.add(triple.sender)
      }
      continue
    }
    const attributes = event.attributes.map(attribute => [text(attribute.key), text(attribute.value)] as const)
    const index = attributes.find(([key]) => key === 'msg_index')?.[1] ?? ''
    if (event.type === 'message') {
      for (const [key, value] of attributes) {
        if (key === 'sender') scope(index).signers.add(value)
        else if (key === 'action') scope(index).actions.add(value)
      }
    } else if (event.type === 'execute' || event.type === 'instantiate' || event.type === 'sudo' || event.type === 'reply') {
      for (const [key, value] of attributes) if (key === '_contract_address') scope(index).executed.add(value)
    } else if (event.type === 'wasm') {
      const contract = attributes.find(([key]) => key === '_contract_address')?.[1]
      const action = attributes.find(([key]) => key === 'action')?.[1]
      if (contract && action) {
        scope(index).wasm.add(`${contract}#${action}`)
        // The proxy's Reserve transfers name their kind: 1 a withdrawal, 2 the funding of a sub-wallet (own-funds returns); the
        // HOPS Strict proxy's `hops_spend` names it by `kind` (proxyDialect.ts).
        const kindKey = proxyDialect().events.kindAttribute[action]
        const kind = kindKey !== undefined ? attributes.find(([key]) => key === kindKey)?.[1] : undefined
        if (kind !== undefined) scope(index).wasm.add(`${contract}#${action}#${kind}`)
        addConsentKey(scope(index).wasm, contract, action, kind, attributes)
      }
    } else if (claimEvents.has(event.type)) {
      // A claim event of the list of user-priced contracts: the contract pays an order's filled proceeds out to its owner.
      const contract = attributes.find(([key]) => key === '_contract_address')?.[1]
      const ownerAttribute = claimEvents.get(event.type)
      const owner = attributes.find(([key]) => key === ownerAttribute)?.[1]
      if (contract && owner) scope(index).claims.add(claimKey(event.type, contract, owner))
    } else if (event.type.startsWith('wasm-')) {
      // The HOPS Strict proxy's own events (`wasm-hops_spend` with its `kind`, ...), read as its actions (proxyDialect.ts).
      const contract = attributes.find(([key]) => key === '_contract_address')?.[1]
      const action = wasmEventAction(event.type, key => attributes.find(([name]) => name === key)?.[1])
      if (contract && action) {
        scope(index).wasm.add(`${contract}#${action}`)
        const kindKey = proxyDialect().events.kindAttribute[action]
        const kind = kindKey !== undefined ? attributes.find(([key]) => key === kindKey)?.[1] : undefined
        if (kind !== undefined) scope(index).wasm.add(`${contract}#${action}#${kind}`)
        addConsentKey(scope(index).wasm, contract, action, kind, attributes)
        if (proxyDialect().events.returnToReserve.includes(action)) addReturnSlotKeys(scope(index).wasm, contract, action, attributes)
      }
    } else if (event.type === 'mint') {
      // K-N6: THORNode's `denom` module minted a token for a contract (its receipts): who minted it, which coins.
      const minter = attributes.find(([key]) => key === 'mint_to_address')?.[1]
      const amount = attributes.find(([key]) => key === 'amount')?.[1]
      if (minter && amount) {
        let coins: Coin[] = []
        try { coins = parseEventCoins(amount) } catch { coins = [] }
        const mints = scope(index).mints ??= new Set()
        for (const coin of coins) mints.add(mintKey(minter, coin.denom, coin.amount))
      }
    } else if (event.type === 'tx') {
      for (const [key, value] of attributes) {
        if (key === 'fee_payer') initiators.add(value)
        else if (key === 'acc_seq') initiators.add(value.split('/')[0])
      }
    }
  }
  return { transfers, scopes, initiators }
}

/** THORNode's coin list (`common.Coins`): `100 THOR.RUNE, 7 BTC-BTC`. */
const parseThorCoins = (value: string): Array<{ denoms: string[]; amount: bigint }> => value.split(',').flatMap(item => {
  const match = /^\s*(\d{1,78}) ([A-Za-z0-9._\-/~]{1,160})\s*$/.exec(item)
  return match ? [{ denoms: midgardAssetDenoms(match[2]), amount: BigInt(match[1]) }] : []
})

/** A THORNode amount attribute (`cosmos.Uint`): decimal digits. */
const uintOf = (value: string | undefined): bigint | undefined => (value !== undefined && /^\d{1,78}$/.test(value) ? BigInt(value) : undefined)
/** REVIEW-node M3: THORNode's pool (`ETH.ETH`) as a position (`lp:ETH.ETH`); undefined for no pool of an asset. */
const poolPosition = (pool: string | undefined): string | undefined => {
  const position = pool ? `lp:${pool.toUpperCase()}` : undefined
  return position && isThorchainPosition(position) ? position : undefined
}

/**
 * REVIEW-node M3: what THORNode's own events of one transaction say an account put into a position of its own there: an LP add
 * (`pending_liquidity` of type `add`, or `add_liquidity`: the RUNE side `rune_amount` for `rune_address`, the asset side `asset_amount`
 * for `asset_address`), a RUNEPool deposit (`rune_pool_deposit`) and a TCY stake (`tcy_stake`). Per coin put in: its denominations, the
 * amount and the position. The debit of the account into THORChain of that coin and amount in the same transaction is what it put in
 * (fundingSources `attributePositions`).
 *
 * Owner's decision of 2026-12-06: the account's own bond (`bond` of type `bond_paid`, THORNode's handler_bond.go), where the account is both
 * the provider THORNode credited (`bond_address`) and the sender of the request (`from`), and the request is one of the transaction `txHash`
 * itself (`id`): its RUNE (`amount`, what THORNode added to the bond) into `bond:<node_address>`, paid to the `bond` module only (`module`).
 * THORNode's own records only: a bond that also paid the 1 RUNE of a new node address (`bond_cost`) records less than the account sent and
 * matches no debit (no position: what it bonded is foreign when it comes back, the careful side). Each bond is paired with its own debit
 * (`debit`: the place of the account's payment to the bond module `bondModule` among those of the transaction, in event order; THORNode
 * emits a BOND's `bond_paid` after its payment), so several bonds of one transaction never trade nodes or amounts (review L5). Only with
 * `bondModule`.
 *
 * Review H1: a BOND to an address THORNode holds no node account for makes the sender that node's operator (handler_bond.go, the
 * NodeUnknown branch, which emits `new_node`), and a bond provider record THORNode kept from an earlier node of that address (a node
 * removed with no bond keeps it, keeper_node_account.go `RemoveLowBondValidatorAccounts`) is used as it is: the sender is credited only if
 * that record lists it (an empty record takes the operator), while `bond_paid` names it either way, and otherwise its RUNE goes to the
 * record's providers. THORNode may not credit the account then; the node marks such a bond either way. Such a bond (`new_node` of its node in the same
 * transaction) is marked `newNode` with the amount of its payment, whatever `bond_paid` records (a new node address usually has no account
 * yet, so THORNode takes its 1 RUNE `bond_cost` from exactly these bonds): no position, and every later payout of that node is foreign
 * (ownFunds.ts).
 */
export const chainPositionDeposits = (events: readonly TxEvent[], isAccount: (value: string) => boolean, txHash?: string, bondModule?: string):
  Array<{ denoms: string[]; amount: bigint; position: string; module?: 'bond'; debit?: number; newNode?: true }> => {
  const found: Array<{ denoms: string[]; amount: bigint; position: string; module?: 'bond'; debit?: number; newNode?: true }> = []
  // Review H1: the nodes THORNode made in this transaction (`new_node`, attribute `address`).
  const created = new Set<string>()
  for (const event of events) {
    if (event.type !== 'new_node') continue
    for (const attribute of event.attributes) {
      const node = text(attribute.key) === 'address' ? bondNodeOf(bondPosition(text(attribute.value))) : undefined
      if (node) created.add(node)
    }
  }
  // Review L5: the account's payments to the bond module not yet answered by a `bond_paid` of its own, in event order.
  let paid = 0
  const open: Array<{ debit: number; amount: bigint | undefined }> = []
  for (const event of events) {
    if (event.type === 'transfer') {
      if (bondModule === undefined) continue
      for (const triple of transferTriples(event)) {
        if (triple.recipient !== bondModule || !isAccount(triple.sender)) continue
        const coins = parseEventCoins(triple.amount)
        open.push({ debit: paid++, amount: coins.length === 1 && coins[0].denom === 'rune' ? coins[0].amount : undefined })
      }
      continue
    }
    if (!['add_liquidity', 'pending_liquidity', 'rune_pool_deposit', 'tcy_stake', 'bond'].includes(event.type)) continue
    const attributes = new Map<string, string>()
    for (const attribute of event.attributes) {
      const key = text(attribute.key)
      if (!attributes.has(key)) attributes.set(key, text(attribute.value))
    }
    if (event.type === 'bond') {
      const address = attributes.get('bond_address')
      const from = attributes.get('from')
      if (attributes.get('bond_type') !== 'bond_paid' || !from || !isAccount(from)) continue
      // The account's own BOND: its payment to the bond module came last before this record.
      const debit = open.pop()
      const id = attributes.get('id')?.toUpperCase()
      const amount = uintOf(attributes.get('amount'))
      const position = bondPosition(attributes.get('node_address'))
      if (!address || !isAccount(address) || txHash === undefined || id === undefined || !ownRequestId(id, txHash) || !position || bondModule === undefined ||
          debit === undefined || debit.amount === undefined) continue
      if (created.has(bondNodeOf(position)!)) {
        // Review H1: whatever THORNode recorded (a new node address's 1 RUNE `bond_cost` lowers it), the payment is marked, not put in.
        found.push({ denoms: ['rune'], amount: debit.amount, position, module: 'bond', debit: debit.debit, newNode: true })
      } else if (amount && amount > 0n && debit.amount === amount) {
        found.push({ denoms: ['rune'], amount, position, module: 'bond', debit: debit.debit })
      }
      continue
    }
    if (event.type === 'rune_pool_deposit' || event.type === 'tcy_stake') {
      const address = attributes.get(event.type === 'tcy_stake' ? 'address' : 'rune_address')
      const amount = uintOf(attributes.get(event.type === 'tcy_stake' ? 'amount' : 'rune_amount'))
      if (address && isAccount(address) && amount && amount > 0n) {
        found.push(event.type === 'tcy_stake' ? { denoms: ['tcy'], amount, position: 'tcy' } : { denoms: ['rune'], amount, position: 'runepool' })
      }
      continue
    }
    if (event.type === 'pending_liquidity' && attributes.get('type')?.toLowerCase() !== 'add') continue
    const position = poolPosition(attributes.get('pool'))
    if (!position) continue
    const rune = uintOf(attributes.get('rune_amount'))
    const runeAddress = attributes.get('rune_address')
    if (runeAddress && isAccount(runeAddress) && rune && rune > 0n) found.push({ denoms: ['rune'], amount: rune, position })
    const asset = uintOf(attributes.get('asset_amount'))
    const assetAddress = attributes.get('asset_address')
    const denoms = midgardAssetDenoms(attributes.get('pool')!.replace('.', '-'))
    if (assetAddress && isAccount(assetAddress) && asset && asset > 0n && denoms.length) found.push({ denoms, amount: asset, position })
  }
  return found
}

/**
 * REVIEW4-node M1: whether `id` is a request of the transaction `txHash` itself: THORNode names a MsgDeposit by the transaction's hash,
 * and a second MsgDeposit of the same transaction by `<hash>-<n>` (handler_deposit.go, the auto-incremented id).
 */
const ownRequestId = (id: string, txHash: string): boolean => {
  const hash = txHash.toUpperCase()
  return /^[0-9A-F]{64}$/.test(hash) && (id === hash || new RegExp(`^${hash}-[1-9][0-9]{0,4}$`).test(id))
}
/**
 * FU-N6: THORNode's id of an inbound: a chain's transaction id, or for the second and later MsgDeposit of one THORChain transaction its
 * hash and `-<n>` (handler_deposit.go). The generic inbound read took the first form only, so a swap or withdraw of a second MsgDeposit
 * named no sender.
 */
const REQUEST_ID = /^[0-9A-Za-z]{1,128}(-[1-9][0-9]{0,4})?$/

/**
 * THORNode's own records of what it paid an account, in one list of events (a
 * transaction's, or a block part's): each `outbound` to it names the inbound
 * transaction (`in_tx_id`) and the coin, and the inbound's own record in the
 * same events (`swap`, `refund`, `withdraw` and the like carry the inbound's
 * `id`, `chain` and `from`) names its sender; a `secured_asset_deposit` to it
 * names the Layer-1 sender (`asset_address`; empty when it is an outbound's,
 * which names the inbound instead). Per payout: the coin and the sender, or null.
 *
 * REVIEW-node M3: an outbound that answers an LP withdraw (the inbound's record is a `withdraw` of `pool`, from the same sender) comes out of
 * that pool's position (`lp:POOL`). So does one that answers the account's own withdraw of an add THORNode still keeps pending (REVIEW4-node
 * M1: no `withdraw` then, but a `pending_liquidity` of type withdraw for the LP's `rune_address`, keyed by the account's own request in
 * `txHash`). THORNode pays a RUNEPool withdrawal and a TCY unstake straight from its `rune_pool` and `tcy_stake`
 * modules, with no outbound: their own events name the account and the amount (`rune_pool_withdraw`: `rune_amount` less `affiliate_amount`,
 * for the inbound `tx_id`; `tcy_unstake`: `amount`, in the transaction `txHash` itself), so each is a record of the account's own action
 * out of that position (`runepool`, `tcy`).
 *
 * BL-N02: THORNode pays every TCY staker its share of the `tcy_stake` module's RUNE in EndBlock, by the TCY it has staked
 * (`distributeTCYStake`), and names the staker and the amount (`tcy_distribution`: `rune_address`, `rune_amount`): a reward of the
 * account's TCY position (`tcy`, `reward`), which no third party can aim at one staker. The stake it is shared by holds every claim
 * staked for the account too (REVIEW2-node L1, FundingFlow.tcyClaims), which anyone with a claim can name it for.
 *
 * OMK row 11a: a streaming swap's sub-swaps each record only their own part (`swap`: its `coin` is the sub-swap's, THORNode
 * `swap_current.go`), and the swap queue takes a secured asset's input one sub-swap at a time in EndBlock. When the swap is done THORNode
 * names its whole input (`streaming_swap`: `tx_id`, `in`, what all sub-swaps took; a partly filled swap's remainder, `deposit` less `in`,
 * is refunded as an outbound of the inbound or, for a secured asset, never left the account), so an outbound of that inbound has `in` as
 * its input, never only the last sub-swap's coin.
 *
 * Owner's decision of 2026-12-06: THORNode pays a bond back straight from its `bond` module, with no outbound, and names the provider and
 * the amount (`bond` of type `bond_returned`: `bond_address`, `amount`, `node_address`): RUNE out of the account's bond at that node
 * (`bond:<node_address>`), whoever's request it answers, where THORNode's events leave no doubt that it is a return. In a transaction it is
 * one of `refundBond` (helpers.go: an UNBOND of the account's own or of the node's operator, a LEAVE), for a request of that transaction
 * itself (`id`). In a block's own events (no request) it is either the cleanup of a node bonded with 1 RUNE or less
 * (keeper_node_account.go `RemoveLowBondValidatorAccounts`: each provider's share, at most 1 RUNE) or the operator's fee
 * (manager_validator_current.go, any amount, after a `bond_reward` of the same node in the same events), which is no return of the
 * account's bond: only an amount of 1 RUNE or less with no `bond_reward` of its node in the events counts. Each such record is paid by the
 * `bond` module only (`module`); a credit of the bond module no record explains names nobody.
 */
export const chainPayoutRecords = (events: readonly TxEvent[], isRecipient: (value: string) => boolean, txHash?: string):
  Array<{ denoms: string[]; amount: bigint; sender: ChainSender; module?: 'bond' }> => {
  const inbound = new Map<string, { address: string; chain: string; input?: ThorCoin[] }>()
  const outbounds: Array<{ inTxId: string; denoms: string[]; amount: bigint }> = []
  const records: Array<{ denoms: string[]; amount: bigint; sender: ChainSender; module?: 'bond' }> = []
  /** REVIEW-node M3: the LP withdraws among the inbounds, by id: the pool and who sent it. */
  const withdraws = new Map<string, { position: string; from: string }>()
  /** OMK row 11a: a done streaming swap's whole input, by its inbound id. */
  const streamed = new Map<string, ThorCoin[]>()
  /** Owner's decision of 2026-12-06: the bond returns to the account, and the bond positions of the nodes THORNode paid a reward. */
  const returned: Array<{ address: string; amount: bigint; position: string }> = []
  const rewarded = new Set<string>()
  for (const event of events) {
    const attributes = new Map<string, string>()
    for (const attribute of event.attributes) {
      const key = text(attribute.key)
      if (!attributes.has(key)) attributes.set(key, text(attribute.value))
    }
    if (event.type === 'bond') {
      // No `continue`: a bond's request still names its sender as an inbound below, as before the rule.
      const type = attributes.get('bond_type')
      const position = bondPosition(attributes.get('node_address'))
      if (type === 'bond_reward' && position) rewarded.add(position)
      if (type === 'bond_returned') {
        const address = attributes.get('bond_address')
        const amount = uintOf(attributes.get('amount'))
        const id = (attributes.get('id') ?? '').toUpperCase()
        const certain = txHash !== undefined ? id !== '' && ownRequestId(id, txHash) : id === '' && amount !== undefined && amount <= LOW_BOND_RUNE
        if (address && isRecipient(address) && amount && amount > 0n && position && certain) returned.push({ address, amount, position })
      }
    }
    if (event.type === 'streaming_swap') {
      const id = attributes.get('tx_id')?.toUpperCase()
      const input = parseThorCoins(attributes.get('in') ?? '').filter(coin => coin.amount > 0n)
      if (id && REQUEST_ID.test(id) && input.length && !streamed.has(id)) streamed.set(id, input)
      continue
    }
    if (event.type === 'tcy_distribution') {
      const address = attributes.get('rune_address')
      const amount = uintOf(attributes.get('rune_amount'))
      if (address && isRecipient(address) && amount && amount > 0n) {
        records.push({ denoms: ['rune'], amount, sender: { address, chain: THOR_CHAIN, position: 'tcy', reward: true } })
      }
      continue
    }
    if (event.type === 'rune_pool_withdraw' || event.type === 'tcy_unstake') {
      const runePool = event.type === 'rune_pool_withdraw'
      const address = attributes.get(runePool ? 'rune_address' : 'address')
      const gross = uintOf(attributes.get(runePool ? 'rune_amount' : 'amount'))
      const fee = runePool ? uintOf(attributes.get('affiliate_amount') ?? '0') : 0n
      const inTx = runePool ? attributes.get('tx_id')?.toUpperCase() : txHash
      if (!address || !isRecipient(address) || gross === undefined || fee === undefined || gross <= fee || !inTx || !REQUEST_ID.test(inTx)) continue
      records.push({ denoms: [runePool ? 'rune' : 'tcy'], amount: gross - fee,
        sender: { address, chain: THOR_CHAIN, inTx, position: runePool ? 'runepool' : 'tcy' } })
      continue
    }
    if (event.type === 'pending_liquidity') {
      // REVIEW4-node M1: an LP add THORNode still keeps pending (no units yet), withdrawn by the account itself. THORNode then writes no
      // `withdraw` (handler_withdraw.go, units == 0) but this record of type withdraw, naming the LP's RUNE address and the account's own
      // request (`THOR_txid`, the MsgDeposit's id), and pays the RUNE back as a native outbound of that request: the account's own
      // action out of its own pool position.
      // FU-N6: two more forms of the same withdraw. (a) The paired address withdrew on its own chain (THORNode names that inbound under
      // the pool chain's key, `BTC_txid` for BTC.BTC): the RUNE back to the account is its own position's, out of lp:POOL as well; the
      // paired address is the one the account named in its own add, and only the position's own book is drawn from. (b) The asset side of
      // a secured coin's pending add (the account is the `asset_address`; THORNode names the request under the pool chain's key, or as
      // THOR_txid): the account's own request pays the secured coin back out of the same position.
      const position = poolPosition(attributes.get('pool'))
      if (attributes.get('type')?.toLowerCase() !== 'withdraw' || !position) continue
      const runeAddress = attributes.get('rune_address')
      const assetAddress = attributes.get('asset_address')
      const address = runeAddress && isRecipient(runeAddress) ? runeAddress : assetAddress && isRecipient(assetAddress) ? assetAddress : undefined
      if (!address) continue
      const assetKey = `${position.slice(3).split('.')[0]}_txid`
      for (const key of ['THOR_txid', assetKey]) {
        const id = attributes.get(key)?.toUpperCase()
        if (!id || !REQUEST_ID.test(id)) continue
        const own = txHash !== undefined && ownRequestId(id, txHash)
        // (a): a request of the pool's own chain, never THORChain's: only for the RUNE side's address.
        const paired = !own && key === assetKey && assetKey !== 'THOR_txid' && address === runeAddress
        if (!own && !paired) continue
        if (!inbound.has(id)) inbound.set(id, { address, chain: THOR_CHAIN })
        if (!withdraws.has(id)) withdraws.set(id, { position, from: address })
      }
      continue
    }
    if (event.type === 'outbound') {
      const to = attributes.get('to')
      const inTxId = attributes.get('in_tx_id')
      const coin = attributes.get('coin')
      if (!to || !inTxId || !coin || !isRecipient(to)) continue
      for (const item of parseThorCoins(coin)) outbounds.push({ inTxId: inTxId.toUpperCase(), ...item })
      continue
    }
    if (event.type === 'secured_asset_deposit') {
      const to = attributes.get('rune_address')
      const asset = attributes.get('asset')
      const amount = attributes.get('amount')
      const sender = attributes.get('asset_address')
      const chain = midgardAssetChain(asset ?? '')
      if (to && asset && amount && /^\d{1,78}$/.test(amount) && isRecipient(to) && sender && chain) {
        records.push({ denoms: midgardAssetDenoms(asset.replace('.', '-')), amount: BigInt(amount), sender: { address: sender, chain } })
      }
      continue
    }
    const id = attributes.get('id')
    const from = attributes.get('from')
    const chain = attributes.get('chain')
    if (id && from && chain && REQUEST_ID.test(id) && !inbound.has(id.toUpperCase())) {
      const input = parseThorCoins(attributes.get('coin') ?? '')
      inbound.set(id.toUpperCase(), { address: from, chain: chain.toUpperCase(), ...(input.length ? { input } : {}) })
    }
    const pool = event.type === 'withdraw' ? poolPosition(attributes.get('pool')) : undefined
    if (pool && id && from && !withdraws.has(id.toUpperCase())) withdraws.set(id.toUpperCase(), { position: pool, from })
  }
  for (const item of outbounds) {
    const sender = inbound.get(item.inTxId)
    const withdraw = withdraws.get(item.inTxId)
    const input = streamed.get(item.inTxId)
    records.push({ denoms: item.denoms, amount: item.amount, sender: sender
      ? { ...sender, inTx: item.inTxId, ...(input ? { input } : {}), ...(withdraw && withdraw.from === sender.address ? { position: withdraw.position } : {}) }
      : null })
  }
  for (const item of returned) {
    // A block's own return of a node THORNode paid a reward in the same events may be the operator's fee: none.
    if (txHash === undefined && rewarded.has(item.position)) continue
    records.push({ denoms: ['rune'], amount: item.amount, sender: { address: item.address, chain: THOR_CHAIN, position: item.position }, module: 'bond' })
  }
  return records
}
/**
 * Owner's decision of 2026-12-06: THORNode's cleanup of a node bonded with this much RUNE or less (keeper_node_account.go
 * `RemoveLowBondValidatorAccounts`, `common.One`): the most a provider gets back from it.
 */
export const LOW_BOND_RUNE = 100_000_000n

/**
 * Per message (`msg_index`): THORNode's secured-asset mints in it
 * (`secured_asset_deposit`: the Layer-1 sender `asset_address` on the asset's
 * chain, and `rune_address`, the account that received it) and every transfer
 * in it (`from>to`). An `x:` exec memo's call runs its contract as the
 * sender's mapped account inside the validators' observation message: the
 * minted asset goes to that account, which funds the contract that then pays.
 */
export const securedDeposits = (events: readonly TxEvent[]): Map<string, {
  deposits: Array<{ address: string; chain: string; account: string }>
  paid: Set<string>
}> => {
  const found = new Map<string, { deposits: Array<{ address: string; chain: string; account: string }>; paid: Set<string> }>()
  const inScope = (index: string) => {
    let scope = found.get(index)
    if (!scope) found.set(index, scope = { deposits: [], paid: new Set() })
    return scope
  }
  for (const event of events) {
    if (event.type !== 'secured_asset_deposit' && event.type !== 'transfer') continue
    let index = ''
    for (const attribute of event.attributes) if (text(attribute.key) === 'msg_index') { index = text(attribute.value); break }
    if (event.type === 'transfer') {
      for (const triple of transferTriples(event)) inScope(index).paid.add(`${triple.sender}>${triple.recipient}`)
      continue
    }
    const attribute = (key: string) => {
      for (const item of event.attributes) if (text(item.key) === key) return text(item.value)
      return undefined
    }
    const sender = attribute('asset_address')
    const account = attribute('rune_address')
    const chain = midgardAssetChain(attribute('asset') ?? '')
    if (sender && account && chain) inScope(index).deposits.push({ address: sender, chain, account })
  }
  return found
}

/** The chain of a Midgard asset (`BTC.BTC`, `BTC-BTC`, `BTC~BTC`, `BTC/BTC`, `THOR.RUNE`). */
export const midgardAssetChain = (asset: string): string | undefined => /^([A-Z0-9]{1,12})[.~/-]/.exec(asset.toUpperCase())?.[1]

/**
 * Bank denominations a Midgard asset paid to a THORChain account can be:
 * RUNE, secured (`BTC-BTC` → `btc-btc`), synthetic (`BTC/BTC` → `btc/btc`)
 * and other native assets (`THOR.TCY` → `tcy`, `x/tcy`, or `thor.tcy`: THORNode's
 * `Asset.Native()` writes a THORChain token that is none of its named ones as
 * `thor.<symbol>`, the denomination the proxy and the bank use; open-all N12).
 * Trade and Layer-1 assets are no bank coins. A checkpoint stored before N12
 * holds the first two forms only: an outbound of a `thor.*` token read then stays
 * unmatched, which counts it foreign, as it did (never own by mistake).
 */
export const midgardAssetDenoms = (asset: string): string[] => {
  const upper = asset.toUpperCase()
  if (upper === 'THOR.RUNE') return ['rune']
  if (upper.includes('~')) return []
  const native = /^THOR\.([A-Z0-9._-]{1,64})$/.exec(upper)
  if (native) return [native[1].toLowerCase(), `x/${native[1].toLowerCase()}`, `thor.${native[1].toLowerCase()}`]
  if (/^[A-Z0-9]{1,12}[-/][A-Z0-9._-]{1,128}$/.test(upper)) return [upper.toLowerCase()]
  return []
}

const addTo = (map: Map<string, bigint>, denom: string, amount: bigint) => map.set(denom, (map.get(denom) ?? 0n) + amount)

/**
 * The format of a checkpoint as a persistent store keeps it (ledgerStore.ts): the shape of `Ledger`, `LedgerTx`, `Scope` and
 * `ChainSender` below, and the parsing that fills them (`parseIndexedTx`, the scopes kept, `attributePayouts`, the claim events).
 * A stored checkpoint stands in for the chain's history that a pruned node no longer holds, so a change to any of these that would
 * make a full reading of the same history come out otherwise must raise this number: the store then starts over (and a node whose
 * history is pruned attests only the accounts it can read again from the chain). An optional field that a checkpoint written before it
 * lacks, where its absence only ever counts less as own (K-N6's `mints`, REVIEW-node M3's `position`), keeps the number: such a checkpoint
 * stays valid and conservative, and a pruned node keeps its history.
 */
export const LEDGER_FORMAT = 1

/**
 * BL-N04: what a checkpoint's replay records beyond LEDGER_FORMAT's fields, as optional fields whose absence only ever counts less as own.
 * 1 (no `revision` stored): before them. 2: REVIEW-node M3's THORChain `position`s, K-N6's `mints` and receipts, BL-N02's TCY `reward`s and
 * OMK row 11a's whole input of a streaming swap. 3: REVIEW4-node M1's sender and position of the RUNE back from the account's own
 * withdraw of an LP add THORNode still kept pending (a checkpoint of revision 2 holds that payout with no sender: foreign). 4: FU-N6's
 * three more own forms (that withdraw requested by the paired address on its own chain, the asset side of a secured coin's pending
 * withdraw, an inbound of a second MsgDeposit `<hash>-<n>`) and FU-N8's return slots (`#slot#`). 5 (owner's decision of 2026-12-06): the
 * account's own node bonds (`bond:<node>` on its bond into the `bond` module, and on THORNode's `bond_returned` to it); the rebonds and
 * operator rotations that named it (`bondMarks`) are no part of it (read again from the index wherever a checkpoint has none). 6 (re-review
 * R3, R1): a BOND that created a node (`new_node` on its debit) and a withheld transaction's debit that paid the bond module (`new_node`
 * `*`); a checkpoint of revision 5 holds the first as an own BOND and the second with no mark, so it is read again. A reading from
 * the account's creation writes this revision; a reading continued from an older checkpoint keeps that checkpoint's (what it read before
 * is not read again). A stored checkpoint of an older revision is read again from the creation once, where the chain still holds that
 * history (`refreshRevision`); elsewhere it stays as it is.
 */
export const LEDGER_REVISION = 6
/** BL-N04: a replay of an older checkpoint that has not finished in this time gives up, and the older checkpoint serves again. */
export const REVISION_REPLAY_MAX_MS = 60 * 60_000
/** BL-N04: a reading from nothing records LEDGER_REVISION; one continued from a checkpoint keeps the checkpoint's (1 is never stored). */
const revisionOf = (base: { revision?: number } | undefined): { revision?: number } => {
  const revision = base ? base.revision ?? 1 : LEDGER_REVISION
  return revision > 1 ? { revision } : {}
}

/**
 * A transaction (or block part) of a sub-wallet's history, parsed once: its
 * transfers from or to that sub-wallet (each with its position among the
 * transaction's transfers, the same in every sub-wallet's copy) and, of who
 * acted and what ran, only the scopes those transfers need.
 */
export type LedgerTx = {
  hash: string
  height: number
  index: number
  /**
   * `payout`: for a credit THORChain paid the sub-wallet (a module, or a message no user signs),
   * the sender of each coin from the chain's own records in the same events. `position` (REVIEW-node M3): for a debit of the
   * sub-wallet into THORChain, the position the chain's own events in the same transaction say it went into.
   */
  /**
   * `newNode` (review H1): a debit into the bond module for a BOND that made the account the operator of a node THORNode had no node account
   * for (`new_node`): that node's address; no position then (chainPositionDeposits). `*` (re-review R1): a withheld transaction's one debit,
   * where the account paid the bond module (withholdEvents, re-review F2: a `new_node` alone is not the account's): every node.
   */
  transfers: Array<Transfer & { event: number; payout?: ChainSender[]; position?: string; newNode?: string }>
  /** The scopes of its transfers' own messages (by `msg_index`); no other message's is kept. */
  scopes: Map<string, Scope>
  /** Its events carry message indexes (cosmos-sdk 0.50): a transfer with one uses its message's scope. */
  indexed: boolean
  /** Every scope merged, kept only when a transfer needs it (no message index). */
  merged?: Scope
  /** Its transfers plus the entries of the scopes it keeps (the checkpoint bound counts both; at least 1 when withheld). */
  size: number
  /**
   * Some or all of what it paid the sub-wallet is withheld value (a transaction or block beyond the caps, never
   * parsed; or credits compacted): its identity stays for the trail and Midgard checks, which then look no
   * further at it (a withheld credit is held back whoever sent it).
   */
  withheld?: true
}

/** Where a stopped reading got to: every item below `height` is read, and at `height` those in `done`. */
type Cursor = {
  height: number
  /** Transaction hashes and `BLOCK-<height>` (a block's own events, both parts). */
  done: Set<string>
}

/** What a reading that stopped read beyond its checkpoint's verified height; the next reading continues it. */
type LedgerProgress = {
  cursor: Cursor
  /** Its entries (chain order): all above the verified height. */
  txs: LedgerTx[]
  /** Their credits minus debits per denomination (the balance reconciliation at the end of the reading). */
  net: Map<string, bigint>
  /** Value withheld among them. */
  withheld: Map<string, bigint>
  size: number
}

/**
 * One sub-wallet's history (a checkpoint): verified up to `height`, and with
 * `progress`, read further by a reading that stopped (not a basis for an
 * accounting until a reading completes it).
 */
export type Ledger = {
  address: string
  /** Complete and reconciled up to this height (0: nothing verified yet). */
  height: number
  balances: Map<string, bigint>
  /** Every successful transaction (and block part) that credited or debited it up to `height`, in chain order. */
  txs: LedgerTx[]
  /**
   * What arrived outside every indexed event, per denomination, over the whole
   * history: value nothing explains (a credit naming nobody at the end of the
   * reading).
   */
  unexplained: Map<string, bigint>
  /** Value withheld up to `height` (beyond the caps, compacted, or not checkable against Midgard): held back like `unexplained`. */
  withheld: Map<string, bigint>
  /** Midgard's whole history of the sub-wallet's swaps was examined at or before this checkpoint. */
  midgardFull: boolean
  /**
   * Secured assets that swaps of the sub-wallet still running at `height`
   * (Midgard `pending`) may yet take in EndBlock, per denomination.
   */
  pending: Map<string, bigint>
  /** The oldest action still pending at `height`: the next reading looks back to it (its payouts may follow). */
  pendingFrom?: number
  /** Transfers and the scope entries kept up to `height`, for the checkpoint bound (`progress` counts its own). */
  size: number
  progress?: LedgerProgress
  /** BL-N04: what the replay recorded (LEDGER_REVISION); absent: 1, a checkpoint written before the field. */
  revision?: number
  /**
   * Owner's decision of 2026-12-06: the rebonds and operator rotations that named the account, read up to `height` (only by a reader whose
   * index holds them, `bondIndexFrom`); absent: none were read, and no bond payout is own.
   */
  bondMarks?: BondMarks
}

const comparePositions = (a: FlowPosition, b: FlowPosition): number =>
  a.height - b.height || a.index - b.index || a.event - b.event

/**
 * What one reading may process (audit: every bound was a count, so an
 * attacker-shaped history could hold a reading's memory and the event loop
 * without limit). At the budget a reading stops before more is kept and the
 * next one continues (FundingSourcesInProgressError); a transaction or block
 * beyond a per-transaction cap is withheld, never parsed.
 */
export type FundingReadingLimits = {
  /**
   * Events parsed by one reading, all its sub-wallets together: every event of
   * a transaction it reads, and of a block's own events those kept for the
   * sub-wallet (a block is scanned whole, within `blockEvents`).
   */
  readingEvents: number
  /** The characters of those events (types, attribute keys and values). */
  readingBytes: number
  /** Messages (distinct `msg_index`) in one transaction. */
  messages: number
  /** Transfers in one transaction or block part. */
  transfers: number
  /** A block's own events (BeginBlock and EndBlock together). */
  blockEvents: number
  /**
   * Events and bytes all readings in flight may hold together (the process's
   * share, whatever REDACTED_SCREENING_FUNDING_MAX_READINGS allows): beyond it a
   * reading is `busy` (503, retry), never a history too long.
   */
  processEvents: number
  processBytes: number
}

export const DEFAULT_FUNDING_LIMITS: FundingReadingLimits = {
  readingEvents: 1_000_000, readingBytes: 128 * 1_048_576, messages: 1_000, transfers: 5_000, blockEvents: 100_000,
  processEvents: 2_000_000, processBytes: 256 * 1_048_576,
}

/**
 * The reading's own budget ran out (internal: the reading stops where it got
 * to and answers FundingSourcesInProgressError; never `history_too_long`).
 * `reading` names whose budget it was.
 */
export class FundingSourcesBudgetError extends FundingSourcesTooManyError {
  constructor(readonly reading?: object) {
    super()
    this.name = 'FundingSourcesBudgetError'
  }
}

/** Items (transactions, transfers, events) between two yields to the event loop. */
const YIELD_EVERY = 256
/** Block reads (`block_results`) in flight for one sub-wallet's history. */
const BLOCK_READS_IN_FLIGHT = 4
/** A failed full reading of a shielded sub-wallet is answered again, without reading, this long. */
const FAILED_READING_RETRY_MS = 60_000
/** ... and this long when its history is too long or unexplained (it only grows). */
const FAILED_TOO_LONG_RETRY_MS = 10 * 60_000

const yieldNow = () => new Promise<void>(resolve => setImmediate(resolve))

/** At most `size` of the works run at once (a FIFO of the others). */
const createSlots = (size: number) => {
  let active = 0
  const waiting: Array<() => void> = []
  return async <T>(work: () => Promise<T>): Promise<T> => {
    while (active >= size) await new Promise<void>(resolve => waiting.push(resolve))
    active++
    try {
      return await work()
    } finally {
      active--
      waiting.shift()?.()
    }
  }
}

const scopeSize = (scope: Scope): number =>
  1 + scope.signers.size + scope.executed.size + scope.actions.size + scope.wasm.size + scope.providers.size + scope.claims.size + (scope.mints?.size ?? 0)

const mergeScopes = (scopes: Iterable<Scope>): Scope => {
  const all = newScope()
  for (const item of scopes) {
    item.signers.forEach(value => all.signers.add(value))
    item.executed.forEach(value => all.executed.add(value))
    item.actions.forEach(value => all.actions.add(value))
    item.wasm.forEach(value => all.wasm.add(value))
    item.providers.forEach(value => all.providers.add(value))
    item.claims.forEach(value => all.claims.add(value))
    item.mints?.forEach(value => all.mints!.add(value))
  }
  return all
}

/** Never changed: the scope of a message a transaction does not have. */
const EMPTY_SCOPE: Scope = newScope()

/**
 * A ledger entry keeping only what its transfers need: the scope of each one's
 * own message, or every scope merged for one without a message index (the key
 * list and the merge are made once here, so `scopeOf` is a lookup).
 */
const ledgerEntry = (identity: { hash: string; index: number }, height: number, scopes: Map<string, Scope>,
  transfers: LedgerTx['transfers']): LedgerTx => {
  let indexed = false
  for (const key of scopes.keys()) {
    if (key !== '') { indexed = true; break }
  }
  const kept = new Map<string, Scope>()
  let merged: Scope | undefined
  for (const transfer of transfers) {
    if (indexed && transfer.scope !== '') {
      const found = scopes.get(transfer.scope)
      if (found) kept.set(transfer.scope, found)
    } else {
      merged ??= mergeScopes(scopes.values())
    }
  }
  let size = transfers.length
  for (const scope of kept.values()) size += scopeSize(scope)
  if (merged) size += scopeSize(merged)
  return { ...identity, height, transfers, scopes: kept, indexed, ...(merged ? { merged } : {}), size }
}

/** The scope a transfer of `tx` happened in: its message's, or the whole transaction's without a message index. */
/**
 * FU-N8 (REVIEW-node L1): a Strict return's slots as its `hops_return` event names them, one `slot` attribute `k:inner:denom:amount` each in
 * slot order, recorded as `proxy#hops_return#slot#<n>#<inner>`. The proxy pulls the slots from the account in that order, one
 * `ReturnToProxy` transfer each, so the n-th transfer of the message from the account to the proxy is the n-th slot's, and the pending
 * entry the proxy queues for it names that inner. At most MAX_RETURN_SLOT_KEYS a message (a return has at most 4 slots today).
 */
const MAX_RETURN_SLOT_KEYS = 16
const addReturnSlotKeys = (wasm: Set<string>, contract: string, action: string, attributes: ReadonlyArray<readonly [string, string]>) => {
  let n = 0
  for (const [key, value] of attributes) {
    if (key !== 'slot') continue
    if (n >= MAX_RETURN_SLOT_KEYS) return
    const inner = /^\d{1,10}:([0-9a-f]{64}):/.exec(value)?.[1]
    if (inner) wasm.add(`${contract}#${action}#slot#${n}#${inner}`)
    n++
  }
}

/**
 * FU-N8: the inner of the slot the `n`-th of `count` transfers from an account to `proxy` in this message paid, when the message's return
 * names exactly `count` slots (every transfer pairs with one); undefined otherwise (another form, a ledger read before the keys were recorded).
 */
export const returnSlotInnerOf = (wasm: ReadonlySet<string>, proxy: string, n: number, count: number): string | undefined => {
  for (const action of proxyDialect().events.returnToReserve) {
    const prefix = `${proxy}#${action}#slot#`
    const slots = [...wasm].filter(key => key.startsWith(prefix))
    if (slots.length === 0) continue
    if (slots.length !== count) return undefined
    const found = slots.find(key => key.startsWith(`${prefix}${n}#`))
    return found ? found.slice(found.lastIndexOf('#') + 1) : undefined
  }
  return undefined
}

/**
 * REVIEW1-node: the node leaf of the return into `proxy` in this message (its `hops_return` event's `leaf`, recorded as
 * `proxy#hops_return#<leaf>` by the dialect's kind attribute); undefined unless the message names exactly one (the K dialect names none, a
 * ledger read before the attribute was recorded has none).
 */
export const returnLeafOf = (wasm: ReadonlySet<string>, proxy: string): ReturnLeaf | undefined => {
  const found = new Set<ReturnLeaf>()
  for (const action of proxyDialect().events.returnToReserve) {
    for (const leaf of ['own', 'screened', 'none'] as const) if (wasm.has(`${proxy}#${action}#${leaf}`)) found.add(leaf)
  }
  return found.size === 1 ? [...found][0] : undefined
}

const scopeOf = (tx: LedgerTx, key: string): Scope => (tx.indexed && key !== '' ? tx.scopes.get(key) : tx.merged) ?? EMPTY_SCOPE

export const fundingSourceReader = (config: {
  chain: FundingChain
  /** Midgard, as an index of running swaps and of the sub-wallet's transactions; without it no secured asset is shieldable. */
  midgard?: FundingMidgard
  proxyContract: string
  addressPrefix?: string
  /** Matching transactions per query (credits, debits) of one sub-wallet. */
  maxTransactions?: number
  /** Sub-wallets traced for one shield (the shielded one included). */
  maxSubwallets?: number
  /** Midgard actions of one sub-wallet. */
  maxActions?: number
  /** Midgard further behind the chain than this counts as unavailable. */
  midgardMaxLagBlocks?: number
  /** Per external call. */
  timeoutMs?: number
  /** What one reading may process (DEFAULT_FUNDING_LIMITS). */
  limits?: Partial<FundingReadingLimits>
  /** Transfers and scope entries kept in checkpoints altogether (MAX_CHECKPOINT_EVENTS; tests lower it). */
  maxCheckpointEvents?: number
  /** What one sub-wallet's checkpoint retains before it is compacted (MAX_LEDGER_SIZE; tests lower it). */
  maxLedgerSize?: number
  /**
   * The persistent own-funds index (CheckpointStore, ledgerStore.ts): every verified checkpoint goes there, and a sub-wallet not in
   * memory is read from there before the chain. Without it checkpoints live in memory only (a restart reads every history in full).
   */
  checkpoints?: CheckpointStore
  /** Time source (tests). */
  clock?: () => number
  /**
   * The index must hold the whole window a recent-credits reading covers: the chain's first block is at or before the window's start, else the
   * reading is unavailable (`index_incomplete`), and so is one over a chain that cannot say. What an account paid into a contract is read
   * however long ago, so there the first block must be at or before the contract's creation (an account that is no contract, a module account
   * that paid, has none, and is not asked). Off for the operator's own index, which the operator keeps (as it always was); on for two third
   * parties (REDACTED_NODE_INDEX=providers), whose history the node cannot see.
   */
  requireHistoryReach?: boolean
  /** The bounds of a recent-credits reading (RECENT_CREDIT_BOUNDS; tests lower them). */
  recentCredits?: Partial<RecentCreditBounds>
  /**
   * The contracts where users choose the price (userPriced.ts), whose payouts keep the market-value cap of own-funds returns: the list
   * that ships with the release unless the node passes the operator's own.
   */
  userPriced?: UserPricedContracts
  /** The DAO's self-only contracts (userPriced.ts), whose payouts keep the proportional rule: the release's unless the node passes its tightened list. */
  selfOnly?: SelfOnlyContracts
  /**
   * BL-N04: what became of a stored checkpoint of an older revision: `replayed` (read again from the creation), `kept` (the chain does
   * not reach back to the creation: it stays as it is), `restored` (the replay failed or took too long: the older checkpoint serves again).
   */
  onRevision?: (outcome: 'replayed' | 'kept' | 'restored') => void
  /**
   * Owner's decision of 2026-12-06: the first block from which the chain's transaction index holds THORNode's rebonds and operator
   * rotations by address (`rebond.old_bond_address`, `rebond.new_bond_address`, `operator_rotate.signer`, `operator_rotate.operator_address`).
   * Set, every reading of an account also reads those that name it (Ledger.bondMarks), and a payout out of the account's own bond can be
   * own; unset, none is read and every bond payout is foreign. An index that lacks the keys answers those searches with nothing, silently:
   * set it only for an index that holds them.
   */
  bondIndexFrom?: number
}): FundingSourceReader => {
  const recentBounds: RecentCreditBounds = { ...RECENT_CREDIT_BOUNDS, ...config.recentCredits }
  if (Object.values(recentBounds).some(value => !Number.isSafeInteger(value) || value < 1)) throw new Error('Invalid recent credit bounds')
  const maxTransactions = config.maxTransactions ?? 5_000
  const maxSubwallets = config.maxSubwallets ?? 16
  const maxActions = config.maxActions ?? 2_000
  const maxLag = config.midgardMaxLagBlocks ?? 30
  const timeoutMs = config.timeoutMs ?? 8_000
  const limits: FundingReadingLimits = { ...DEFAULT_FUNDING_LIMITS, ...config.limits }
  const maxCheckpointEvents = config.maxCheckpointEvents ?? MAX_CHECKPOINT_EVENTS
  const maxLedgerSize = config.maxLedgerSize ?? MAX_LEDGER_SIZE
  const clock = config.clock ?? Date.now
  if (!Number.isSafeInteger(maxTransactions) || maxTransactions < PAGE_SIZES[0] || maxTransactions > 50_000 ||
      !Number.isSafeInteger(maxSubwallets) || maxSubwallets < 1 || maxSubwallets > 64 ||
      !Number.isSafeInteger(maxActions) || maxActions < 50 || maxActions > 5_000 ||
      !Number.isSafeInteger(maxLag) || maxLag < 1 || maxLag > 1_000 ||
      Object.values(limits).some(value => !Number.isSafeInteger(value) || value < 1) ||
      !Number.isSafeInteger(maxCheckpointEvents) || maxCheckpointEvents < 1 ||
      !Number.isSafeInteger(maxLedgerSize) || maxLedgerSize < 10 ||
      (config.bondIndexFrom !== undefined && (!Number.isSafeInteger(config.bondIndexFrom) || config.bondIndexFrom < 1))) {
    throw new Error('Invalid funding source bounds')
  }
  const prefix = config.addressPrefix ?? 'thor'
  const userPriced = config.userPriced ?? shippedUserPricedContracts(prefix)
  const selfOnly = config.selfOnly ?? shippedSelfOnlyContracts(prefix)
  if (userPriced.needsCodeChecksums && !config.chain.contractCode) {
    throw new Error('Invalid funding source bounds: a list of user-priced contracts that names code checksums needs a chain that reads contract codes')
  }
  if (selfOnly.needsContractRecords && (!config.chain.contractRecord || !config.chain.codeChecksum)) {
    throw new Error('Invalid funding source bounds: a self-only list that binds a deployment needs a chain that reads contract records and codes')
  }
  const modules = new Set(THORCHAIN_MODULE_NAMES.map(name => moduleAccount(name, prefix)))
  const anyModule = new Set(THORNODE_MODULE_NAMES.map(name => moduleAccount(name, prefix)))
  /** K-N6: THORNode's `denom` module, which pays the tokens a contract mints (a vault's receipts). */
  const denomModule = moduleAccount('denom', prefix)
  /** Owner's decision of 2026-12-06: THORNode's `bond` module, which holds every node bond and pays it back. */
  const bondModule = moduleAccount('bond', prefix)
  /** Registration is permanent: a positive answer is kept (bounded). */
  const knownSubwallets = new Set<string>()
  /** Followed sub-wallets whose reading failed, until they may be tried again. */
  const unreadableUntil = new Map<string, number>()
  /**
   * Shielded sub-wallets whose full reading failed: the failure's class (never the reading it
   * belonged to, which it would keep in memory) and until when it is answered again.
   */
  const failedReadings = new Map<string, { height: number; until: number; error: () => Error }>()
  const pending = new Map<string, Promise<Ledger>>()
  /** Checkpoints by sub-wallet, least recently used first (the memory of the persistent store, when there is one). */
  const checkpoints = new Map<string, Ledger>()
  let checkpointEvents = 0
  const store = config.checkpoints
  /** BL-N04: the sub-wallets whose older stored checkpoint is set aside while it is read again from the creation (since when). */
  const replaying = new Map<string, number>()
  /** BL-N04: the sub-wallets whose older checkpoint stays as it is in this process (the chain does not reach back, or the replay failed). */
  const keptRevision = new Set<string>()
  /**
   * A sub-wallet's checkpoint: the one in memory, else the store's (brought into memory as recently used, without writing it
   * back). A stored checkpoint of a sub-wallet whose history this reader never read is what lets a node whose blocks are pruned
   * continue the history from where the index left off.
   */
  const checkpointOf = (address: string): Ledger | undefined => {
    const known = checkpoints.get(address)
    if (known || !store) return known
    // BL-N04: an older checkpoint set aside for a replay from the creation stays in the store (the replay overwrites it when done).
    if (replaying.has(address)) return undefined
    const loaded = store.load(address)
    if (!loaded || loaded.address !== address || loaded.progress) return undefined
    place(loaded)
    return loaded
  }

  const account = (value: string): string | undefined => {
    const thor = thorAddress(value)
    if (thor) return thor
    const classified = bech32Address(value)
    return classified && classified.address.startsWith(`${prefix}1`) ? classified.address : undefined
  }
  const bounded = async <T>(call: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([call(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new FundingSourcesUnavailableError()), timeoutMs)
      })])
    } catch (error) {
      if (error instanceof FundingSourcesTooManyError || error instanceof FundingSourcesUnexplainedError ||
          error instanceof FundingSourcesNotSubwalletError) throw error
      throw error instanceof FundingSourcesUnavailableError ? error : new FundingSourcesUnavailableError()
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  const isContract = (address: string): boolean => {
    try { return fromBech32(address).data.length === 32 } catch (_error) { return false }
  }
  /**
   * The code checksum of the contract at `address`, kept for ten minutes (a migration can change a contract's code): asked only where the
   * list of user-priced contracts names code checksums, and only of an address that is a contract's. A read that fails is unavailable,
   * never "no such contract": a contract whose code could not be read is not left unguarded.
   */
  const codeChecksums = new Map<string, { checksum: string | undefined; at: number }>()
  const codeChecksumOf = async (address: string): Promise<string | undefined> => {
    if (!isContract(address) || !config.chain.contractCode) return undefined
    const known = codeChecksums.get(address)
    if (known && clock() - known.at < CODE_CHECKSUM_TTL_MS) return known.checksum
    const checksum = await bounded(() => config.chain.contractCode!(address))
    if (codeChecksums.size >= MAX_CODE_CHECKSUMS) codeChecksums.clear()
    codeChecksums.set(address, { checksum, at: clock() })
    return checksum
  }
  /**
   * FU-REVIEW4 H1: the record of the contract at `address` (creator, admin, code history) for a payout at `at`, read at `readAt` (the
   * reading's height, at or above every payout it reads): the self-only list judges a deployment by it, never by the code the contract runs
   * at the tip. A record answers every payout up to the height it was read at (history below a height never changes), so the one kept is
   * read again only for a payout above it. Asked only of an address that is a contract's; a read that fails, or a record that is none, is
   * unavailable (never "not self-only" for a reason that would pass).
   */
  const contractRecords = new Map<string, ContractRecord>()
  const contractRecordOf = async (address: string, at: number, readAt: number): Promise<ContractRecord | undefined> => {
    if (!isContract(address) || !config.chain.contractRecord) return undefined
    const known = contractRecords.get(address)
    if (known && known.height >= at) return known
    const record = await bounded(() => config.chain.contractRecord!(address, readAt))
    if (record === undefined) return undefined
    if (!isContractRecord(record, readAt) || record.height < at) throw new FundingSourcesUnavailableError()
    if (contractRecords.size >= MAX_CONTRACT_RECORDS) contractRecords.clear()
    contractRecords.set(address, record)
    return record
  }
  /** The checksum of a stored code by its id, kept (a code id never changes what it holds). */
  const codeIdChecksums = new Map<string, string>()
  const checksumOfCode = async (codeId: string): Promise<string | undefined> => {
    const known = codeIdChecksums.get(codeId)
    if (known !== undefined || !config.chain.codeChecksum) return known
    const checksum = await bounded(() => config.chain.codeChecksum!(codeId))
    if (checksum === undefined) return undefined
    if (typeof checksum !== 'string' || !/^[0-9a-f]{64}$/.test(checksum)) throw new FundingSourcesUnavailableError()
    if (codeIdChecksums.size >= MAX_CODE_IDS) codeIdChecksums.clear()
    codeIdChecksums.set(codeId, checksum)
    return checksum
  }
  /**
   * One reading (one `sources()` call): contracts known not to be sub-wallets, and 32-byte
   * addresses that are no sub-wallet (yet) but may be one (no contract there, or one the proxy
   * created); every address string decoded once; and what it parsed so far against its budget.
   */
  type Reading = {
    notSubwallets: Set<string>
    notYetSubwallets: Set<string>
    accounts: Map<string, string | undefined>
    events: number
    bytes: number
    sinceYield: number
    /** The reading ended (its share of the process pool was given back): nothing more is charged to it. */
    closed: boolean
    /** A transaction alone beyond a whole budget was withheld: nothing more fits this reading. */
    spent: boolean
  }
  const newReading = (): Reading => ({
    notSubwallets: new Set(), notYetSubwallets: new Set(), accounts: new Map(), events: 0, bytes: 0, sinceYield: 0, closed: false,
    spent: false,
  })
  /** What every reading in flight has charged (the process pool). */
  const inFlight = { events: 0, bytes: 0 }
  /** Gives a reading's share of the pool back, once: when it ends, or at once when the pool refuses it. */
  const release = (reading: Reading) => {
    if (reading.closed) return
    reading.closed = true
    inFlight.events -= reading.events
    inFlight.bytes -= reading.bytes
  }
  /** account(), each string decoded once per reading. */
  const accountIn = (reading: Reading, value: string): string | undefined => {
    const known = reading.accounts.get(value)
    if (known !== undefined || reading.accounts.has(value)) return known
    const found = account(value)
    reading.accounts.set(value, found)
    return found
  }
  /** Gives the event loop a turn every YIELD_EVERY items: a long reading never stalls relays and node duties. */
  const pace = async (reading: Reading, items = 1): Promise<void> => {
    reading.sinceYield += items
    if (reading.sinceYield < YIELD_EVERY) return
    reading.sinceYield = 0
    await yieldNow()
  }
  type Cost = { events: number; bytes: number }
  /** The events and characters (types, attribute keys and values) of a list of events. */
  const costOf = (events: readonly TxEvent[]): Cost => {
    let bytes = 0
    for (const event of events) {
      bytes += event.type.length
      for (const attribute of event.attributes) bytes += attribute.key.length + attribute.value.length
    }
    return { events: events.length, bytes }
  }
  /**
   * Counts events against the reading's budget, and the process pool, before they are parsed:
   * beyond either, nothing more is kept (the reading's own: it stops and the next continues; the pool: busy).
   */
  const charge = (reading: Reading, cost: Cost) => {
    if (reading.closed) throw new FundingSourcesUnavailableError()
    if (reading.spent) throw new FundingSourcesBudgetError(reading)
    reading.events += cost.events
    reading.bytes += cost.bytes
    inFlight.events += cost.events
    inFlight.bytes += cost.bytes
    if (reading.events > limits.readingEvents || reading.bytes > limits.readingBytes) throw new FundingSourcesBudgetError(reading)
    if (inFlight.events > limits.processEvents || inFlight.bytes > limits.processBytes) {
      // Refused readings give their share back at once, so the others in flight can finish.
      release(reading)
      throw new FundingSourcesUnavailableError('Funding-source readings are at their bound', 'busy')
    }
  }
  /** One item of a sub-wallet's history in height order: a transaction, a block's own events, or where a source stopped. */
  type HistoryItem =
    | { kind: 'tx'; height: number; key: string; tx: IndexedTx; identity: { hash: string; index: number } }
    | { kind: 'block'; height: number; key: string }
    /** The source reached this reading's bound: nothing of it at or above `height` is known. */
    | { kind: 'barrier'; height: number }
  type HistorySource = {
    /** The next item (undefined at the end of the source). */
    head(): Promise<HistoryItem | undefined>
    /** Moves past the head. */
    next(): void
    /** The head was read for this reading: it counts against the source's bound. */
    counted(): void
  }
  /**
   * Transactions matching `query` (a range of heights `from` to `to`), in ascending height, a page at a time.
   * One height bounds the query, so the total stays the same on every page; every page but the last is full,
   * none longer than asked, and heights never go down. A page larger than the answer cap is asked again in
   * smaller pages; one transaction alone beyond it is never received and is skipped (what it moved shows in the
   * balance reconciliation as value nothing explains: held back) once the total is known. After `bound`
   * transactions read the source stops (a barrier): the next reading continues.
   */
  const txSource = (query: string, from: number, to: number, bound: number): HistorySource => {
    let size = 0
    let seen = 0
    let total: number | undefined
    let buffer: IndexedTx[] = []
    let head: HistoryItem | undefined
    let counted = 0
    let last = 0
    let highest = 0
    const fill = async (): Promise<void> => {
      for (;;) {
        const perPage = PAGE_SIZES[size]
        let result: TxSearchPage
        try {
          result = await bounded(() => config.chain.search(query, seen / perPage + 1, perPage))
        } catch (error) {
          if (!(error instanceof FundingSourcesAnswerTooLargeError)) throw error
          if (size < PAGE_SIZES.length - 1) {
            size++
            continue
          }
          if (total === undefined) throw error
          seen++
          if (seen >= total) return
          continue
        }
        if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0) throw new FundingSourcesUnavailableError()
        if (total !== undefined && result.totalCount !== total) throw new FundingSourcesUnavailableError()
        total = result.totalCount
        const remaining = total - seen
        if (!Array.isArray(result.txs) || result.txs.length > perPage || result.txs.length > remaining ||
            (result.txs.length < perPage && result.txs.length < remaining)) {
          throw new FundingSourcesUnavailableError()
        }
        for (const tx of result.txs) {
          if (!Number.isSafeInteger(tx.height) || tx.height < from || tx.height > to || tx.height < highest) throw new FundingSourcesUnavailableError()
          highest = tx.height
        }
        buffer = [...result.txs]
        seen += result.txs.length
        return
      }
    }
    return {
      async head() {
        while (!head) {
          if (buffer.length) {
            const tx = buffer[0]
            const identity = txIdentity(tx)
            head = { kind: 'tx', height: tx.height, key: identity.hash, tx, identity }
          } else if (total !== undefined && seen >= total) {
            return undefined
          } else if (counted >= bound) {
            return { kind: 'barrier', height: last }
          } else {
            await fill()
          }
        }
        return head
      },
      next() {
        const tx = buffer.shift()
        if (tx) last = tx.height
        head = undefined
      },
      counted() { counted++ },
    }
  }
  /**
   * The blocks whose own events match `query` (block_search, ascending, each once), a page of heights at a
   * time, checked like transaction pages; after `bound` blocks read the source stops (a barrier). `prefetch`
   * starts reading the blocks just ahead.
   */
  const blockSource = (query: string, from: number, to: number, bound: number, prefetch: (height: number) => void): HistorySource => {
    let seen = 0
    let total: number | undefined
    let buffer: number[] = []
    let counted = 0
    let last = 0
    let highest = 0
    const fill = async (): Promise<void> => {
      const result = await bounded(() => config.chain.blockSearch(query, seen / BLOCKS_PER_PAGE + 1, BLOCKS_PER_PAGE))
      if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0) throw new FundingSourcesUnavailableError()
      if (total !== undefined && result.totalCount !== total) throw new FundingSourcesUnavailableError()
      total = result.totalCount
      const remaining = total - seen
      if (!Array.isArray(result.heights) || result.heights.length > BLOCKS_PER_PAGE || result.heights.length > remaining ||
          (result.heights.length < BLOCKS_PER_PAGE && result.heights.length < remaining)) {
        throw new FundingSourcesUnavailableError()
      }
      for (const height of result.heights) {
        // Ascending and each once, as block_search answers in order.
        if (!Number.isSafeInteger(height) || height < from || height > to || height <= highest) throw new FundingSourcesUnavailableError()
        highest = height
      }
      buffer = [...result.heights]
      seen += result.heights.length
    }
    return {
      async head() {
        for (;;) {
          if (buffer.length) {
            for (const height of buffer.slice(0, BLOCK_READS_IN_FLIGHT)) prefetch(height)
            return { kind: 'block', height: buffer[0], key: `BLOCK-${buffer[0]}` }
          }
          if (total !== undefined && seen >= total) return undefined
          if (counted >= bound) return { kind: 'barrier', height: last }
          await fill()
        }
      },
      next() {
        const height = buffer.shift()
        if (height !== undefined) last = height
      },
      counted() { counted++ },
    }
  }
  /**
   * A block's own events for one sub-wallet, in two passes and without keeping
   * the rest: split into BeginBlock and EndBlock by their `mode`; every
   * transfer numbered within its part (the same numbers in every sub-wallet's
   * copy) and kept only where it moves the sub-wallet's coins; THORNode's
   * payout records for it (outbounds to it, their inbounds' own records,
   * secured-asset deposits to it); and the contracts that ran for its
   * counterparts. What is kept is charged to the reading. A block part's
   * credits are THORChain's (no user signs a block), so no signer or message
   * of it is needed.
   */
  const blockParts = async (reading: Reading, events: readonly TxEvent[], own: (value: string) => boolean) => {
    if (events.length > limits.blockEvents) throw new FundingSourcesTooManyError()
    type Part = {
      name: 'begin' | 'end'; numbered: number; transfers: LedgerTx['transfers']; records: TxEvent[]
      /** In-transaction ids its outbounds name; inbound ids already kept. */
      wanted: Set<string>; recorded: Set<string>
      /** OMK row 11a: the inbound ids whose done streaming swap is already kept. */
      streamed: Set<string>
      /** Owner's decision of 2026-12-06: the nodes of the bond returns to the account kept (their rewards in the part are kept too). */
      bonded: Set<string>
      counterparts: Set<string>; scope: Scope
    }
    const part = (name: Part['name']): Part => ({
      name, numbered: 0, transfers: [], records: [], wanted: new Set(), recorded: new Set(), streamed: new Set(), bonded: new Set(), counterparts: new Set(),
      scope: newScope(),
    })
    /** Owner's decision of 2026-12-06: a `bond` of type `bond_returned` to the account (chainPayoutRecords). */
    const returnsBond = (event: TxEvent): boolean => {
      if (event.type !== 'bond' || first(event, 'bond_type') !== 'bond_returned') return false
      const to = first(event, 'bond_address')
      return to !== undefined && own(to)
    }
    const begin = part('begin')
    const end = part('end')
    const inBegin = new Uint8Array(events.length)
    const first = (event: TxEvent, key: string): string | undefined => {
      for (const attribute of event.attributes) if (text(attribute.key) === key) return text(attribute.value)
      return undefined
    }
    for (let position = 0; position < events.length; position++) {
      if ((position + 1) % YIELD_EVERY === 0) await yieldNow()
      const event = events[position]
      const isBegin = event.attributes.some(attribute => text(attribute.key) === 'mode' && text(attribute.value) === 'BeginBlock')
      inBegin[position] = isBegin ? 1 : 0
      const target = isBegin ? begin : end
      if (event.type === 'transfer') {
        let kept = false
        for (const triple of transferTriples(event)) {
          const number = target.numbered++
          const credit = own(triple.recipient)
          if (!credit && !own(triple.sender)) continue
          target.transfers.push({ recipient: triple.recipient, sender: triple.sender, coins: parseEventCoins(triple.amount), scope: '', event: number })
          if (target.transfers.length > limits.transfers) throw new FundingSourcesTooManyError()
          target.scope.providers.add(triple.sender)
          target.counterparts.add(credit ? triple.sender : triple.recipient)
          kept = true
        }
        if (kept) charge(reading, costOf([event]))
      } else if (event.type === 'outbound') {
        const to = first(event, 'to')
        if (!to || !own(to)) continue
        target.records.push(event)
        const inTxId = first(event, 'in_tx_id')
        if (inTxId) target.wanted.add(inTxId.toUpperCase())
        charge(reading, costOf([event]))
      } else if (event.type === 'secured_asset_deposit' || event.type === 'tcy_distribution') {
        // BL-N02: THORNode's TCY reward names its staker as `rune_address` too (chainPayoutRecords).
        const to = first(event, 'rune_address')
        if (!to || !own(to)) continue
        target.records.push(event)
        charge(reading, costOf([event]))
      } else if (returnsBond(event)) {
        // Owner's decision of 2026-12-06: a bond THORNode returned to the account in the block's own events (chainPayoutRecords).
        target.records.push(event)
        target.bonded.add(first(event, 'node_address') ?? '')
        charge(reading, costOf([event]))
      }
    }
    for (let position = 0; position < events.length; position++) {
      if ((position + 1) % YIELD_EVERY === 0) await yieldNow()
      const target = inBegin[position] ? begin : end
      if (!target.transfers.length) continue
      const event = events[position]
      if (event.type === 'transfer' || event.type === 'outbound' || event.type === 'secured_asset_deposit' || event.type === 'tcy_distribution' ||
          returnsBond(event)) continue
      if (event.type === 'bond' && target.bonded.size && first(event, 'bond_type') === 'bond_reward' && target.bonded.has(first(event, 'node_address') ?? '')) {
        // Owner's decision of 2026-12-06: a reward of a node whose bond came back in the same part (the operator's fee is no return).
        target.records.push(event)
        charge(reading, costOf([event]))
        continue
      }
      if (event.type === 'execute' || event.type === 'instantiate' || event.type === 'sudo' || event.type === 'reply') {
        const contract = first(event, '_contract_address')
        if (contract && target.counterparts.has(contract) && !target.scope.executed.has(contract)) {
          target.scope.executed.add(contract)
          charge(reading, costOf([event]))
        }
        continue
      }
      if (event.type === 'wasm') {
        const contract = first(event, '_contract_address')
        const action = first(event, 'action')
        if (contract && action && target.counterparts.has(contract)) {
          target.scope.wasm.add(`${contract}#${action}`)
          charge(reading, costOf([event]))
        }
        continue
      }
      // An inbound's own record (`swap`, `refund`, …), the first per id (chainPayoutRecords).
      if (!target.wanted.size) continue
      if (event.type === 'streaming_swap') {
        // OMK row 11a: the done streaming swap of an inbound an outbound answers names its whole input (chainPayoutRecords).
        const streamId = first(event, 'tx_id')?.toUpperCase()
        if (!streamId || !target.wanted.has(streamId) || target.streamed.has(streamId)) continue
        target.streamed.add(streamId)
        target.records.push(event)
        charge(reading, costOf([event]))
        continue
      }
      const id = first(event, 'id')?.toUpperCase()
      if (!id || !target.wanted.has(id) || target.recorded.has(id) || !/^[0-9A-Z]{1,128}$/.test(id) ||
          !first(event, 'from') || !first(event, 'chain')) continue
      target.recorded.add(id)
      target.records.push(event)
      charge(reading, costOf([event]))
    }
    return [begin, end].filter(item => item.transfers.length > 0)
  }
  /**
   * Per reading: whether `address` is a sub-wallet of the proxy. A positive
   * answer is kept (registration is permanent); a negative one only for this
   * reading, and a 32-byte address without a contract (yet), or one the proxy
   * created, may still become one.
   */
  const isSubwallet = async (reading: Reading, address: string): Promise<boolean> => {
    if (address === config.proxyContract || !isContract(address)) return false
    if (knownSubwallets.has(address)) return true
    if (reading.notSubwallets.has(address)) return false
    const registered = await bounded(() => config.chain.isSubwallet(address))
    if (registered) {
      if (knownSubwallets.size >= 100_000) knownSubwallets.clear()
      knownSubwallets.add(address)
    } else {
      // Remembered for this reading only: one unproven answer never makes an address "no
      // sub-wallet" for good (audit). An address without a contract yet may still become a
      // sub-wallet (its address is predictable); a failed read counts as "no contract yet" (the
      // careful side, below).
      reading.notSubwallets.add(address)
      const creator = await bounded(() => config.chain.contractCreator(address)).catch(() => undefined)
      if (creator === undefined || creator === config.proxyContract) reading.notYetSubwallets.add(address)
    }
    return registered
  }
  const txIdentity = (tx: IndexedTx): { hash: string; index: number } => ({
    hash: tx.hash ? tx.hash.toUpperCase() : toHex(sha256(toUtf8(`${tx.height}:${JSON.stringify(tx.events.map(event => ({
      type: event.type, attributes: event.attributes.map(attribute => [text(attribute.key), text(attribute.value)]),
    })))}`))).toUpperCase(),
    index: Number.isSafeInteger(tx.index) && tx.index! >= 0 ? tx.index! : 0,
  })
  /** Whether a credit to `address` is paid by THORChain (attributed from the records in the same events). */
  const isProtocolCredit = (tx: LedgerTx, transfer: Transfer, sender: string): boolean => {
    const scope = scopeOf(tx, transfer.scope)
    let userMessage = scope.actions.size > 0
    for (const action of scope.actions) {
      if (!USER_MESSAGES.has(action)) { userMessage = false; break }
    }
    return modules.has(sender) || !userMessage
  }
  /**
   * What each credit THORChain paid came from, per coin, from the records in the same events: the
   * payout record naming it, or else, in a message that minted a secured asset for a Layer-1
   * sender whose account funded the payer there (an exec memo's call), that sender on its own
   * chain, screened there rather than left to Midgard (exec-memo hardening). Several such
   * senders, or none, name nobody (held back).
   */
  const attributePayouts = (reading: Reading, address: string, entry: LedgerTx, events: readonly TxEvent[],
    own: (value: string) => boolean) => {
    let records: ReturnType<typeof chainPayoutRecords> | undefined
    let deposits: ReturnType<typeof securedDeposits> | undefined
    let positions: ReturnType<typeof chainPositionDeposits> | undefined
    const txHash = entry.hash.startsWith('BLOCK-') ? undefined : entry.hash
    /** Review L5: the account's payments to the bond module so far, in event order (chainPositionDeposits `debit`). */
    let bondPaid = 0
    for (const transfer of entry.transfers) {
      const bondDebit = own(transfer.sender) && transfer.recipient === bondModule ? bondPaid++ : undefined
      // REVIEW-node M3: a debit of the sub-wallet into THORChain that the transaction's own events show went into a position of its own (an
      // LP add, a RUNEPool deposit, a TCY stake), one coin of that amount for each such record: the replay keeps it as that position's.
      const recipient = accountIn(reading, transfer.recipient)
      if (txHash && own(transfer.sender) && !own(transfer.recipient) && recipient !== undefined && anyModule.has(recipient) && transfer.coins.length === 1) {
        positions ??= chainPositionDeposits(events, own, txHash, bondModule)
        const [coin] = transfer.coins
        // Owner's decision of 2026-12-06: a bond is paid to the bond module, and nothing else paid there is a position's; each bond to its own
        // payment (review L5).
        const bond = recipient === bondModule
        const index = positions.findIndex(item => item.amount === coin.amount && item.denoms.includes(coin.denom) && (item.module === 'bond') === bond &&
          (!bond || (bondDebit !== undefined && item.debit === bondDebit)))
        if (index >= 0) {
          const [item] = positions.splice(index, 1)
          // Review H1: a bond that made the account the node's operator is no position; the debit names the node instead.
          if (item.newNode) transfer.newNode = bondNodeOf(item.position)
          else transfer.position = item.position
        }
        continue
      }
      const sender = accountIn(reading, transfer.sender)
      if (!own(transfer.recipient) || !sender || sender === address || sender === config.proxyContract ||
          !isProtocolCredit(entry, transfer, sender)) continue
      records ??= chainPayoutRecords(events, own, txHash)
      const found = records
      // Owner's decision of 2026-12-06: the bond module pays only THORNode's bond returns, and they come from it only.
      const bond = sender === bondModule
      transfer.payout = transfer.coins.map(coin => {
        const index = found.findIndex(record => record.amount === coin.amount && record.denoms.includes(coin.denom) && (record.module === 'bond') === bond)
        if (index >= 0) {
          const [record] = found.splice(index, 1)
          return record.sender
        }
        if (bond) return null
        // Only a mint whose account paid this credit's payer in the same message (or is the payer):
        // an unrelated payout batched into the same observation stays unattributed.
        deposits ??= securedDeposits(events)
        const scope = deposits.get(transfer.scope)
        const senders = new Map<string, { address: string; chain: string }>()
        for (const deposit of scope?.deposits ?? []) {
          if (deposit.account !== transfer.sender && !scope!.paid.has(`${deposit.account}>${transfer.sender}`)) continue
          senders.set(`${deposit.chain}:${deposit.address}`, { address: deposit.address, chain: deposit.chain })
        }
        return senders.size === 1 ? [...senders.values()][0] : null
      })
    }
  }

  /**
   * Whether a swap (by its inbound transaction) ended by `height`, from the chain's own records
   * (SWAP_END_KEYS, in transactions or blocks' own events). An ended swap stays ended: remembered.
   */
  const endedSwaps = new Set<string>()
  const swapEnded = async (inTxId: string, height: number): Promise<boolean> => {
    const id = inTxId.toUpperCase()
    if (endedSwaps.has(id)) return true
    if (!/^[0-9A-Z]{1,128}$/.test(id)) return false
    for (const key of SWAP_END_KEYS) {
      const [inTxs, inBlocks] = await Promise.all([
        bounded(() => config.chain.search(`${key}='${id}' AND tx.height<=${height}`, 1, 1)),
        bounded(() => config.chain.blockSearch(`${key}='${id}' AND block.height<=${height}`, 1, 1)),
      ])
      if (inTxs.totalCount > 0 || inBlocks.totalCount > 0) {
        if (endedSwaps.size >= 100_000) endedSwaps.clear()
        endedSwaps.add(id)
        return true
      }
    }
    return false
  }

  /** A ledger entry's identity in the trail check: a transaction by its hash, a block (both parts) by its height. */
  const trailIdentity = (tx: LedgerTx): string => (tx.hash.startsWith('BLOCK-') ? `BLOCK-${tx.height}` : tx.hash)
  const compareTxs = (a: LedgerTx, b: LedgerTx): number => a.height - b.height || a.index - b.index || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)
  const sizeOf = (txs: readonly LedgerTx[]): number => {
    let size = 0
    for (const tx of txs) size += tx.size
    return size
  }

  /**
   * `tx` keeping only `transfers` (the rest of what it paid the sub-wallet is withheld): the scopes they still
   * need and its size; without transfers, a stub (its identity only). Always a new entry: one in a checkpoint is
   * never changed, another reading may be reading it.
   */
  const withheldEntry = (tx: LedgerTx, transfers: LedgerTx['transfers']): LedgerTx => {
    const scopes = new Map<string, Scope>()
    let merged: Scope | undefined
    for (const transfer of transfers) {
      if (tx.indexed && transfer.scope !== '') {
        const found = tx.scopes.get(transfer.scope)
        if (found) scopes.set(transfer.scope, found)
      } else if (tx.merged) {
        merged = tx.merged
      }
    }
    let size = transfers.length
    for (const scope of scopes.values()) size += scopeSize(scope)
    if (merged) size += scopeSize(merged)
    return {
      hash: tx.hash, height: tx.height, index: tx.index, transfers, scopes, indexed: tx.indexed, ...(merged ? { merged } : {}),
      size: Math.max(1, size), withheld: true,
    }
  }

  /**
   * Withholds credits of anyone but the proxy (never the proxy's own payouts, the owner's Reserve funding, and
   * never a debit): with `keep`, per denomination all but the `keep` largest (then the earliest); with `range`,
   * every such credit at those heights (`[after, to]`: above `after`, at most `to`). An entry left without
   * transfers stays as a stub above `stubsAbove` (the trail and Midgard checks need its identity) and goes at
   * or below it.
   */
  const withholdCredits = (reading: Reading, address: string, txs: readonly LedgerTx[],
    choose: { keep: number } | { range: [number, number] }, stubsAbove: number) => {
    const upper = address.toUpperCase()
    const own = (value: string) => value === address || value === upper
    type Candidate = { at: number; key: string; amount: bigint; height: number; index: number; event: number }
    const byDenom = new Map<string, Candidate[]>()
    txs.forEach((tx, at) => {
      if ('range' in choose && (tx.height <= choose.range[0] || tx.height > choose.range[1])) return
      tx.transfers.forEach((transfer, position) => {
        if (!own(transfer.recipient) || own(transfer.sender) || accountIn(reading, transfer.sender) === config.proxyContract) return
        transfer.coins.forEach((coin, index) => {
          let list = byDenom.get(coin.denom)
          if (!list) byDenom.set(coin.denom, list = [])
          list.push({ at, key: `${position}:${index}`, amount: coin.amount, height: tx.height, index: tx.index, event: transfer.event })
        })
      })
    })
    const keep = 'keep' in choose ? choose.keep : 0
    const removed = new Map<number, Set<string>>()
    for (const list of byDenom.values()) {
      if (list.length <= keep) continue
      list.sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0) || a.height - b.height || a.index - b.index || a.event - b.event)
      for (let rank = keep; rank < list.length; rank++) {
        let keys = removed.get(list[rank].at)
        if (!keys) removed.set(list[rank].at, keys = new Set())
        keys.add(list[rank].key)
      }
    }
    const out: LedgerTx[] = []
    const withheld: Array<{ height: number; denom: string; amount: bigint }> = []
    let size = 0
    txs.forEach((tx, at) => {
      const keys = removed.get(at)
      if (!keys) {
        out.push(tx)
        size += tx.size
        return
      }
      const transfers: LedgerTx['transfers'] = []
      tx.transfers.forEach((transfer, position) => {
        const coins: Coin[] = []
        const payout: ChainSender[] = []
        transfer.coins.forEach((coin, index) => {
          if (keys.has(`${position}:${index}`)) {
            withheld.push({ height: tx.height, denom: coin.denom, amount: coin.amount })
          } else {
            coins.push(coin)
            if (transfer.payout) payout.push(transfer.payout[index] ?? null)
          }
        })
        if (coins.length === transfer.coins.length) transfers.push(transfer)
        else if (coins.length) transfers.push({ ...transfer, coins, ...(transfer.payout ? { payout } : {}) })
      })
      if (!transfers.length && tx.height <= stubsAbove) return
      const entry = withheldEntry(tx, transfers)
      out.push(entry)
      size += entry.size
    })
    return { txs: out, size, withheld }
  }
  /** withholdCredits with the largest `keep` (from COMPACTION_KEEP, halving) whose result fits `target`. */
  const compact = (reading: Reading, address: string, txs: readonly LedgerTx[], target: number, stubsAbove: number) => {
    for (let keep = COMPACTION_KEEP; ; keep = Math.floor(keep / 2)) {
      const result = withholdCredits(reading, address, txs, { keep }, stubsAbove)
      if (result.size <= target || keep === 0) return result
    }
  }

  /** The index reaches back to the sub-wallet's creation, in transactions and in blocks' own events (a full reading). */
  const assertCreationIndexed = async (address: string, height: number) => {
    // A pruned or partial index cannot prove where the funds came from.
    const created = await bounded(() => config.chain.search(`instantiate._contract_address='${address}' AND tx.height<=${height}`, 1, 1))
    if (!Number.isSafeInteger(created.totalCount) || created.totalCount < 1) {
      throw new FundingSourcesUnavailableError('The transaction index does not reach the sub-wallet creation', 'index_incomplete')
    }
    // So must the index of blocks' own events (a node without it would miss those debits).
    const creation = created.txs[0]?.height
    const block = creation !== undefined && Number.isSafeInteger(creation) && creation >= 1
      ? await bounded(() => config.chain.blockSearch(`block.height=${creation}`, 1, 1)) : undefined
    if (!block || block.totalCount !== 1 || block.heights[0] !== creation) {
      throw new FundingSourcesUnavailableError('The block event index does not reach the sub-wallet creation', 'index_incomplete')
    }
  }

  /**
   * A transaction or block beyond the caps (or alone beyond a whole reading's budget): never parsed into scopes.
   * What it paid the sub-wallet is summed per denomination as it is read and withheld (held back as unattributed
   * at the end of the reading); what the sub-wallet paid in it (only its own actions can) is one debit into
   * THORChain, which counts as a conversion (the careful side). Its identity stays for the trail and Midgard checks.
   * Re-review R1: where the sub-wallet paid the bond module in it, that debit marks every bond position from its block (`newNode: '*'`): a
   * BOND that made the account a node's operator cannot be told apart in it (review H1), so no bond payout from then on is own. Re-review
   * F2: a `new_node` alone marks nothing. The account's own BOND always pays the bond module (handler_deposit.go: BOND, UNBOND, LEAVE and
   * operator rotation go to `BondName`), so a node created in the transaction by anyone else's BOND (a relayer padding the account's call
   * with one of its own) is none of the account's and cannot mark its bonds.
   */
  const withholdEvents = async (address: string, identity: { hash: string; index: number }, height: number,
    events: readonly TxEvent[], own: (value: string) => boolean) => {
    const credits = new Map<string, bigint>()
    const debits = new Map<string, bigint>()
    let bonded = false
    for (let position = 0; position < events.length; position++) {
      if ((position + 1) % YIELD_EVERY === 0) await yieldNow()
      const event = events[position]
      if (event.type !== 'transfer') continue
      for (const triple of transferTriples(event)) {
        const credit = own(triple.recipient)
        if (credit === own(triple.sender)) continue
        if (!credit && account(triple.recipient) === bondModule) bonded = true
        for (const coin of parseEventCoins(triple.amount)) addTo(credit ? credits : debits, coin.denom, coin.amount)
      }
    }
    if (credits.size > MAX_DENOMINATIONS || debits.size > MAX_DENOMINATIONS) throw new FundingSourcesTooManyError()
    const coins = (sums: Map<string, bigint>): Coin[] =>
      [...sums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([denom, amount]) => ({ denom, amount }))
    const entry: LedgerTx = {
      ...identity, height, scopes: new Map(), indexed: false, withheld: true,
      transfers: debits.size ? [{ recipient: moduleAccount('thorchain', prefix), sender: address, coins: coins(debits), scope: '', event: 0,
        ...(bonded ? { newNode: '*' } : {}) }] : [],
      size: debits.size ? 2 : 1,
    }
    return { entry, credits }
  }

  /**
   * One sub-wallet's history up to `height`, from `base` (its checkpoint) on: the transactions
   * and blocks' own events that credited or debited it, what THORChain paid it attributed from
   * the chain's own records, the balance reconciliation that proves nothing is missing, and
   * (Midgard as an index) the swaps that may still take its secured assets. From a verified
   * checkpoint its last INDEX_TRAIL_BLOCKS are read again and must be unchanged (CheckpointMismatch
   * otherwise); from a stopped reading it continues at the cursor. Every source is read in height
   * order and one item at a time (resumable at any item), each handled as it arrives and charged to
   * the reading: only the sub-wallet's own transfers and the scopes they need are kept (audit:
   * whole pages and blocks were buffered). At the reading's budget or a source's bound it stops
   * (`stop`) and returns what it read as progress; the next reading continues from there.
   */
  const readLedger = async (reading: Reading, address: string, height: number, midgardHeight: number | undefined,
    base?: Ledger): Promise<{ ledger: Ledger; stop?: 'bound' | 'busy' }> => {
    const progress = base?.progress
    // Below where the last reading stopped (Midgard behind it now): the next reading continues.
    if (progress && progress.cursor.height > height) return { ledger: base!, stop: 'bound' }
    const verified = base?.height ?? 0
    // From a verified checkpoint: its last INDEX_TRAIL_BLOCKS again (identities only, never parsed), then on. From
    // a stopped reading: where it stopped (the trail was checked when that reading started).
    const rereadTo = base && !progress ? base.height : 0
    const lower = progress ? progress.cursor.height - 1 : base ? Math.max(0, base.height - INDEX_TRAIL_BLOCKS) : undefined
    const range = lower === undefined ? `tx.height<=${height}` : `tx.height>${lower} AND tx.height<=${height}`
    const blockRange = lower === undefined ? `block.height<=${height}` : `block.height>${lower} AND block.height<=${height}`
    const from = (lower ?? 0) + 1
    // `address` is a canonical account (lower-case bech32): account(value) === address exactly
    // when the value is it in lower or upper case, so no event value needs decoding to compare.
    const upper = address.toUpperCase()
    const own = (value: string) => value === address || value === upper
    if (!base) await assertCreationIndexed(address, height)

    // The verified part (the checkpoint's), and what this reading and the one it continues read beyond it.
    let completeTxs = base?.txs ?? []
    let completeSize = base?.size ?? 0
    const completeWithheld = new Map(base?.withheld ?? [])
    let tail: LedgerTx[] = [...(progress?.txs ?? [])]
    let tailSize = progress?.size ?? 0
    const net = new Map(progress?.net ?? [])
    const withheld = new Map(progress?.withheld ?? [])
    const record = (entry: LedgerTx, credited?: ReadonlyMap<string, bigint>) => {
      for (const transfer of entry.transfers) {
        const credit = own(transfer.recipient)
        if (credit === own(transfer.sender)) continue
        for (const coin of transfer.coins) addTo(net, coin.denom, credit ? coin.amount : -coin.amount)
      }
      for (const [denom, amount] of credited ?? []) {
        addTo(net, denom, amount)
        addTo(withheld, denom, amount)
      }
      tail.push(entry)
      tailSize += entry.size
    }
    /** Bounded retained state: beyond the sub-wallet's bound, credits become withheld value (down to half of it). */
    const compactNow = () => {
      const result = compact(reading, address, [...completeTxs, ...tail], Math.floor(maxLedgerSize / 2), verified - INDEX_TRAIL_BLOCKS)
      completeTxs = result.txs.filter(tx => tx.height <= verified)
      tail = result.txs.filter(tx => tx.height > verified)
      completeSize = sizeOf(completeTxs)
      tailSize = sizeOf(tail)
      for (const item of result.withheld) addTo(item.height <= verified ? completeWithheld : withheld, item.denom, item.amount)
    }

    const readTx = async (tx: IndexedTx, identity: { hash: string; index: number }): Promise<void> => {
      await pace(reading)
      if (tx.code !== 0) return
      const cost = costOf(tx.events)
      if (cost.events > limits.readingEvents || cost.bytes > limits.readingBytes) {
        // Alone beyond a whole reading's budget: never parsed, summed and withheld; nothing more fits this reading.
        if (reading.spent || reading.closed) throw new FundingSourcesBudgetError(reading)
        const { entry, credits } = await withholdEvents(address, identity, tx.height, tx.events, own)
        record(entry, credits)
        reading.spent = true
        return
      }
      charge(reading, cost)
      let parsed: ParsedTx
      try {
        parsed = parseIndexedTx(tx.events, limits, userPriced.claimEvents)
      } catch (error) {
        if (!(error instanceof FundingSourcesTooManyError)) throw error
        // Beyond the per-transaction caps (messages, transfers): never parsed into scopes, summed and withheld.
        const { entry, credits } = await withholdEvents(address, identity, tx.height, tx.events, own)
        record(entry, credits)
        return
      }
      const mine: LedgerTx['transfers'] = []
      parsed.transfers.forEach((transfer, event) => {
        if (own(transfer.recipient) || own(transfer.sender)) mine.push({ ...transfer, event })
      })
      // A credit must name an account that paid it.
      for (const transfer of mine) {
        if (own(transfer.recipient) && !accountIn(reading, transfer.sender)) throw new FundingSourcesUnavailableError()
      }
      const entry = ledgerEntry(identity, tx.height, parsed.scopes, mine)
      attributePayouts(reading, address, entry, tx.events, own)
      record(entry)
    }
    // A block's own events: BeginBlock ones before its transactions, EndBlock ones after them.
    const readBlockEntries = async (blockHeight: number, events: readonly TxEvent[] | undefined): Promise<void> => {
      if (events === undefined) {
        // Its answer is beyond the cap: never received (what it moved shows in the reconciliation); its place is kept.
        record({ hash: `BLOCK-${blockHeight}-unread`, height: blockHeight, index: END_BLOCK_INDEX, transfers: [], scopes: new Map(),
          indexed: false, size: 1, withheld: true })
        return
      }
      let parts: Awaited<ReturnType<typeof blockParts>>
      try {
        parts = await blockParts(reading, events, own)
      } catch (error) {
        if (!(error instanceof FundingSourcesTooManyError) || error instanceof FundingSourcesBudgetError) throw error
        // Beyond the caps (own events, transfers of one part): never parsed, summed and withheld.
        const { entry, credits } = await withholdEvents(address, { hash: `BLOCK-${blockHeight}-withheld`, index: END_BLOCK_INDEX },
          blockHeight, events, own)
        record(entry, credits)
        return
      }
      for (const part of parts) {
        const entry: LedgerTx = {
          hash: `BLOCK-${blockHeight}-${part.name}`, height: blockHeight, index: part.name === 'begin' ? BEGIN_BLOCK_INDEX : END_BLOCK_INDEX,
          transfers: part.transfers, scopes: new Map(), indexed: false, merged: part.scope,
          size: part.transfers.length + scopeSize(part.scope),
        }
        attributePayouts(reading, address, entry, part.records, own)
        record(entry)
      }
    }

    // The checkpoint's trail as read now must be exactly what it holds: an index that lagged or had a gap when
    // the checkpoint was read would otherwise stay missing for good (audit).
    const reread = new Set<string>()
    let trailChecked = rereadTo === 0
    const checkTrail = () => {
      if (trailChecked) return
      trailChecked = true
      const trailFrom = Math.max(0, base!.height - INDEX_TRAIL_BLOCKS)
      const held = new Set(base!.txs.filter(tx => tx.height > trailFrom).map(trailIdentity))
      if (held.size !== reread.size || [...held].some(key => !reread.has(key))) throw new CheckpointMismatch()
    }
    const slots = createSlots(BLOCK_READS_IN_FLIGHT)
    const blockReads = new Map<number, Promise<readonly TxEvent[] | undefined>>()
    const readBlock = (blockHeight: number): Promise<readonly TxEvent[] | undefined> => {
      let read = blockReads.get(blockHeight)
      if (!read) {
        read = slots(() => bounded(() => config.chain.blockEvents(blockHeight))).catch(error => {
          if (error instanceof FundingSourcesAnswerTooLargeError) return undefined
          throw error
        })
        // Read ahead: its failure counts when (and if) the block is reached.
        read.catch(() => undefined)
        blockReads.set(blockHeight, read)
      }
      return read
    }
    const prefetch = (blockHeight: number) => {
      if (blockHeight > rereadTo && !blockReads.has(blockHeight)) void readBlock(blockHeight)
    }
    const sources: HistorySource[] = [
      txSource(`transfer.recipient='${address}' AND ${range}`, from, height, maxTransactions),
      txSource(`transfer.sender='${address}' AND ${range}`, from, height, maxTransactions),
      // THORChain takes secured assets for a swap in EndBlock (the swap queue), and pays swap
      // outputs there: no transaction shows either.
      blockSource(`transfer.sender='${address}' AND ${blockRange}`, from, height, maxActions, prefetch),
      blockSource(`transfer.recipient='${address}' AND ${blockRange}`, from, height, maxActions, prefetch),
    ]
    let frontier = progress?.cursor.height ?? 0
    let done = new Set(progress?.cursor.done ?? [])
    let stop: 'bound' | 'busy' | undefined
    for (;;) {
      const heads = await Promise.all(sources.map(source => source.head()))
      // The lowest height next; at one height a source's barrier last.
      let pick = -1
      for (let index = 0; index < heads.length; index++) {
        const item = heads[index]
        const best = pick < 0 ? undefined : heads[pick]
        if (item && (!best || item.height < best.height || (item.height === best.height && best.kind === 'barrier' && item.kind !== 'barrier'))) {
          pick = index
        }
      }
      if (pick < 0) break
      const item = heads[pick]!
      if (item.kind === 'barrier') {
        stop = 'bound'
        break
      }
      if (item.height > frontier) {
        frontier = item.height
        done = new Set()
        if (frontier > rereadTo) checkTrail()
      }
      sources[pick].next()
      // Both searches of a kind find a transaction or block that credits and debits the sub-wallet: once.
      if (done.has(item.key)) continue
      if (item.height <= rereadTo) {
        if (item.kind === 'block' || item.tx.code === 0) reread.add(item.kind === 'block' ? item.key : item.identity.hash)
        done.add(item.key)
        continue
      }
      try {
        if (item.kind === 'tx') await readTx(item.tx, item.identity)
        else await readBlockEntries(item.height, await readBlock(item.height))
      } catch (error) {
        // This reading's budget, or the node's readings together at their bound: it stops where it got to.
        if (error instanceof FundingSourcesBudgetError && error.reading === reading) {
          stop = 'bound'
          break
        }
        if (error instanceof FundingSourcesUnavailableError && error.reason === 'busy') {
          stop = 'busy'
          break
        }
        throw error
      }
      if (item.kind === 'block') blockReads.delete(item.height)
      done.add(item.key)
      sources[pick].counted()
      if (completeSize + tailSize > maxLedgerSize) {
        compactNow()
        // What stays (debits, Reserve payouts, withheld transactions' identities) is beyond the bound: too long.
        if (completeSize + tailSize > maxLedgerSize) throw new FundingSourcesTooManyError()
      }
    }
    checkTrail()
    if (stop) {
      return {
        stop,
        ledger: {
          address, height: verified, balances: base?.balances ?? new Map(), txs: completeTxs, unexplained: base?.unexplained ?? new Map(),
          withheld: completeWithheld, midgardFull: base?.midgardFull === true, pending: base?.pending ?? new Map(),
          ...(base?.pendingFrom !== undefined ? { pendingFrom: base.pendingFrom } : {}), size: completeSize,
          progress: { cursor: { height: frontier, done }, txs: tail.sort(compareTxs), net, withheld, size: tailSize },
          ...revisionOf(base), ...(base?.bondMarks && config.bondIndexFrom !== undefined ? { bondMarks: base.bondMarks } : {}),
        },
      }
    }

    const balances = await bounded(() => config.chain.balances(address, height))
    if (balances.size > MAX_DENOMINATIONS) throw new FundingSourcesTooManyError()
    // What the balance holds beyond indexed credits minus debits arrived outside every indexed
    // event: nothing explains it (held back, at the end of the reading).
    const unexplained = new Map(base?.unexplained ?? [])
    const before = base?.balances ?? new Map<string, bigint>()
    for (const denom of new Set([...balances.keys(), ...net.keys(), ...before.keys()])) {
      const outside = (balances.get(denom) ?? 0n) - (before.get(denom) ?? 0n) - (net.get(denom) ?? 0n)
      if (outside < 0n) throw new FundingSourcesUnavailableError('The transaction index misses debits of the sub-wallet', 'index_incomplete')
      if (outside > 0n) addTo(unexplained, denom, outside)
    }
    // Midgard, as an index only: of the sub-wallet's transactions, which the index must hold, and
    // of its swaps that may still take a secured asset in EndBlock (not shieldable while they run).
    const secured = [...balances.entries()].filter(([denom, amount]) => amount > 0n && isSecuredDenom(denom)).map(([denom]) => denom)
    const pendingSwaps = new Map<string, bigint>()
    let pendingFrom = base?.pendingFrom
    let midgardFull = base?.midgardFull === true
    const after = verified
    if (config.midgard) {
      if (midgardHeight === undefined) throw new FundingSourcesUnavailableError('Midgard is not in sync', 'midgard_behind')
      // The index's transactions above the verified height by height, for Midgard's cross-check (built once, not per action).
      const byHeight = new Map<number, LedgerTx[]>()
      for (const tx of tail) {
        if (tx.hash.startsWith('BLOCK-')) continue
        const list = byHeight.get(tx.height)
        if (list) list.push(tx)
        else byHeight.set(tx.height, [tx])
      }
      // Swaps that may still run: back to a streaming swap's length before the checkpoint and to the
      // oldest one still running then (review), or the whole history the first time (review M1).
      const swapsFrom = !secured.length ? after
        : base && midgardFull ? Math.min(base.height - PAYOUT_MARGIN_BLOCKS, (base.pendingFrom ?? Number.MAX_SAFE_INTEGER) - 1) : 0
      const stopAt = Math.min(after, swapsFrom)
      if (secured.length) pendingFrom = undefined
      const seen = new Set<string>()
      let token: string | undefined
      /** Midgard's bound reached here: its actions at or below this height were not all examined. */
      let truncated: number | undefined
      let lowest = height
      pages: for (let page = 0; ; page++) {
        const result = await bounded(() => config.midgard!.actions(address, token))
        let older = false
        for (const action of result.actions) {
          await pace(reading)
          const actionHeight = Number(action.height)
          if (!Number.isSafeInteger(actionHeight) || actionHeight < 1) throw new FundingSourcesUnavailableError()
          if (actionHeight <= stopAt) {
            older = true
            continue
          }
          // Midgard reads ahead of the reading height.
          if (actionHeight > height) continue
          const key = JSON.stringify(action)
          if (seen.has(key)) continue
          if (seen.size >= maxActions) {
            truncated = actionHeight
            break pages
          }
          seen.add(key)
          lowest = Math.min(lowest, actionHeight)
          const moved = (transfers: MidgardTransfer[]) => transfers.some(item => accountIn(reading, item.address) === address &&
            item.coins.some(coin => /^\d{1,78}$/.test(coin.amount) && coin.amount !== '0'))
          // Midgard's record of a transaction of the sub-wallet (a bank send, a contract call that
          // moved coins) must be in the index, with its hash and, for a send, its sender (audit). A
          // withheld entry's sender is not checked: what it paid is held back whoever sent it.
          if (actionHeight > after && MIDGARD_TRANSACTION_TYPES.has(action.type) && action.status !== 'failed' &&
              (moved(action.in) || moved(action.out))) {
            const hashes = [...new Set(action.in.flatMap(item => (item.txID ? [item.txID.toUpperCase()] : [])))]
            const indexed = (byHeight.get(actionHeight) ?? []).filter(tx => !hashes.length || hashes.includes(tx.hash))
            const sender = action.type === 'send' ? accountIn(reading, action.in[0]?.address ?? '') : undefined
            if (!indexed.length || (sender !== undefined && !indexed.some(tx => tx.withheld || tx.transfers.some(transfer =>
              own(transfer.recipient) && accountIn(reading, transfer.sender) === sender)))) {
              throw new FundingSourcesUnavailableError('Midgard lists a transaction of the sub-wallet the index does not hold', 'index_incomplete')
            }
          }
          // A swap of the sub-wallet's secured asset runs until the chain shows it ended, whatever
          // Midgard says of it (audit); one older than a streaming swap's length has ended.
          if (!secured.length || actionHeight <= swapsFrom) continue
          const inputs = action.in.filter(item => accountIn(reading, item.address) === address)
          const securedIn = inputs.flatMap(item => item.coins.flatMap(coin => (/^\d{1,78}$/.test(coin.amount)
            ? midgardAssetDenoms(coin.asset).filter(isSecuredDenom).map(denom => ({ denom, amount: BigInt(coin.amount) })) : [])))
          if (!securedIn.length) continue
          let running = action.status === 'pending' || action.out.some(payout => Number(payout.height) > height)
          if (!running && height - actionHeight <= PAYOUT_MARGIN_BLOCKS) {
            const ids = [...new Set(inputs.flatMap(item => (item.txID ? [item.txID] : [])))]
            running = !ids.length || !(await Promise.all(ids.map(id => swapEnded(id, height)))).some(Boolean)
          }
          if (!running) continue
          pendingFrom = Math.min(pendingFrom ?? actionHeight, actionHeight)
          for (const coin of securedIn) addTo(pendingSwaps, coin.denom, coin.amount)
        }
        token = result.nextPageToken
        // Newest first: once a page reaches before the margin, the rest is older still.
        if (!token || result.actions.length === 0 || older) break
        if (page >= Math.ceil(maxActions / 50) * 4) {
          truncated = lowest
          break
        }
      }
      if (truncated !== undefined) {
        // Beyond Midgard's bound (hold back, don't block: anyone can add Midgard actions): what the index shows
        // at or below `truncated` was not checked against Midgard, and a swap started there may still run.
        // Every credit of anyone but the proxy in (after, truncated] is withheld, every secured asset held back
        // as a swap that may still run; the proxy's own payouts and every debit stay as read.
        if (truncated > after) {
          const result = withholdCredits(reading, address, tail, { range: [after, truncated] }, verified - INDEX_TRAIL_BLOCKS)
          tail = result.txs
          tailSize = result.size
          for (const item of result.withheld) addTo(withheld, item.denom, item.amount)
        }
        for (const denom of secured) pendingSwaps.set(denom, balances.get(denom)!)
      } else if (secured.length && swapsFrom === 0) {
        midgardFull = true
      }
    } else if (secured.length) {
      // Without Midgard a running swap cannot be ruled out: none of a secured asset is shieldable.
      for (const denom of secured) pendingSwaps.set(denom, balances.get(denom)!)
    }
    // Withheld stubs are needed for the next reading's trail only now (Midgard's range was checked).
    let txs = completeTxs.concat(tail.sort(compareTxs))
      .filter(tx => !(tx.withheld && tx.transfers.length === 0 && tx.height <= height - INDEX_TRAIL_BLOCKS))
    let size = sizeOf(txs)
    const allWithheld = new Map(completeWithheld)
    for (const [denom, amount] of withheld) addTo(allWithheld, denom, amount)
    if (size > maxLedgerSize) {
      const result = compact(reading, address, txs, Math.floor(maxLedgerSize / 2), height - INDEX_TRAIL_BLOCKS)
      txs = result.txs
      size = result.size
      for (const item of result.withheld) addTo(allWithheld, item.denom, item.amount)
      if (size > maxLedgerSize) throw new FundingSourcesTooManyError()
    }
    const bondMarks = config.bondIndexFrom !== undefined ? await bondMarksOf(address, height, base) : undefined
    return {
      ledger: {
        address, height, balances, txs, unexplained, withheld: allWithheld, midgardFull, pending: pendingSwaps,
        ...(pendingFrom !== undefined ? { pendingFrom } : {}), size, ...revisionOf(base), ...(bondMarks ? { bondMarks } : {}),
      },
    }
  }

  /** What a checkpoint retains (the bound on all checkpoints counts it). */
  const retainedOf = (ledger: Ledger): number => ledger.size + (ledger.progress?.size ?? 0)
  /** How far a checkpoint's history reaches (a stopped reading: to its cursor). */
  const frontierOf = (ledger: Ledger): number => ledger.progress?.cursor.height ?? ledger.height
  const forget = (ledger: Ledger) => {
    // The trail no longer reads the same: the stored copy is as wrong as the one in memory.
    store?.forget(ledger.address)
    if (checkpoints.get(ledger.address) !== ledger) return
    checkpoints.delete(ledger.address)
    checkpointEvents -= retainedOf(ledger)
  }
  /** Into memory, as the most recently used, within the memory bounds (a stored checkpoint is only evicted from memory). */
  /**
   * BL-N04: a stored checkpoint of an older revision (LEDGER_REVISION) is read again from the sub-wallet's creation, once, where the
   * chain still holds that history (its first block at or before the creation): the checkpoint is set aside (it stays in the store until
   * the replay's own checkpoint replaces it), and the reading starts from nothing, as for a new account. Where the chain does not reach
   * back (a pruned node), the older checkpoint stays as it is: what it did not record counts less as own, never more (the operator's
   * `hops-cli reindex-account` reads such an account from an archive). A question the chain does not answer is asked again next time.
   */
  const refreshRevision = async (address: string): Promise<void> => {
    const since = replaying.get(address)
    if (since !== undefined) {
      if (clock() - since > REVISION_REPLAY_MAX_MS) endReplay(address)
      return
    }
    if (!store || keptRevision.has(address)) return
    const stored = checkpointOf(address)
    if (!stored || stored.progress || (stored.revision ?? 1) >= LEDGER_REVISION) return
    let covered = false
    try {
      if (config.chain.earliestHeight && config.chain.contractCreationHeight) {
        const [earliest, created] = await Promise.all([
          bounded(() => config.chain.earliestHeight!()), bounded(() => config.chain.contractCreationHeight!(address)),
        ])
        covered = created !== undefined && Number.isSafeInteger(created) && created >= 1 && Number.isSafeInteger(earliest) && earliest >= 0 && earliest <= created
      }
    } catch (_error) {
      return
    }
    if (keptRevision.size >= MAX_CHECKPOINTS) keptRevision.clear()
    if (!covered) {
      keptRevision.add(address)
      config.onRevision?.('kept')
      return
    }
    drop(address)
    replaying.set(address, clock())
    config.onRevision?.('replayed')
  }
  /** BL-N04: the replay failed or took too long: whatever it read is dropped and the older checkpoint (still in the store) serves again. */
  const endReplay = (address: string) => {
    replaying.delete(address)
    drop(address)
    keptRevision.add(address)
    config.onRevision?.('restored')
  }
  /** A checkpoint out of memory (the store keeps its own). */
  const drop = (address: string) => {
    const previous = checkpoints.get(address)
    if (!previous) return
    checkpoints.delete(address)
    checkpointEvents -= retainedOf(previous)
  }
  const place = (ledger: Ledger) => {
    const previous = checkpoints.get(ledger.address)
    if (previous) {
      checkpoints.delete(ledger.address)
      checkpointEvents -= retainedOf(previous)
    }
    checkpoints.set(ledger.address, ledger)
    checkpointEvents += retainedOf(ledger)
    while (checkpoints.size > MAX_CHECKPOINTS || (checkpointEvents > maxCheckpointEvents && checkpoints.size > 1)) {
      const [oldest, entry] = checkpoints.entries().next().value as [string, Ledger]
      checkpoints.delete(oldest)
      checkpointEvents -= retainedOf(entry)
    }
  }
  const remember = (ledger: Ledger) => {
    const previous = checkpoints.get(ledger.address)
    if (previous && previous !== ledger && (frontierOf(previous) > frontierOf(ledger) ||
        (frontierOf(previous) === frontierOf(ledger) && !previous.progress && ledger.progress !== undefined))) {
      // A concurrent reading got further: its checkpoint stays (recently used again).
      checkpoints.delete(previous.address)
      checkpoints.set(previous.address, previous)
      return
    }
    place(ledger)
    // Only a verified checkpoint is kept for good (a reading in progress is not a basis for anything). A store that cannot write
    // says so itself and keeps nothing: the checkpoint still serves from memory, as without a store.
    if (store && !ledger.progress && previous !== ledger) store.save(ledger)
    if (!ledger.progress && (ledger.revision ?? 1) >= LEDGER_REVISION) replaying.delete(ledger.address)
  }

  /**
   * A sub-wallet's history at `height`, read for `reading`: its checkpoint when it is not newer, read on from
   * there. A reading that stops keeps what it read as the checkpoint and throws FundingSourcesInProgressError
   * (or busy, when the node's readings together are at their bound).
   */
  const readFor = (reading: Reading, address: string, height: number, midgardHeight: number | undefined): Promise<Ledger> => {
    const previous = checkpointOf(address)
    const base = previous && previous.height <= height ? previous : undefined
    return (async () => {
      if (base && !base.progress && base.height === height) {
        remember(base) // recently used again
        return base
      }
      let result: Awaited<ReturnType<typeof readLedger>>
      try {
        result = await readLedger(reading, address, height, midgardHeight, base)
      } catch (error) {
        if (!(error instanceof CheckpointMismatch)) throw error
        // The checkpoint's last blocks read differently now: it no longer holds, and the history is read again in full.
        forget(base!)
        result = await readLedger(reading, address, height, midgardHeight)
      }
      remember(result.ledger)
      if (result.stop === 'busy') throw new FundingSourcesUnavailableError('Funding-source readings are at their bound', 'busy')
      if (result.stop) throw new FundingSourcesInProgressError(reading)
      return result.ledger
    })()
  }
  /**
   * A sub-wallet's history at `height`, shared by concurrent readings. A read another reading
   * started that stopped at that reading's budget is read on under this one's own.
   */
  const ledgerAt = (reading: Reading, address: string, height: number, midgardHeight: number | undefined): Promise<Ledger> => {
    const key = `${address}@${height}`
    const running = pending.get(key)
    if (running) {
      return running.catch(error => {
        if ((error instanceof FundingSourcesInProgressError || error instanceof FundingSourcesBudgetError) && error.reading !== reading) {
          return readFor(reading, address, height, midgardHeight)
        }
        throw error
      })
    }
    const work = readFor(reading, address, height, midgardHeight).finally(() => { pending.delete(key) })
    pending.set(key, work)
    return work
  }

  /** Sub-wallets that paid `ledger`'s sub-wallet, with the largest amount each paid (to rank them). */
  const payersOf = async (reading: Reading, ledger: Ledger): Promise<Map<string, { amount: bigint; height: number }>> => {
    const payers = new Map<string, { amount: bigint; height: number }>()
    const note = (payer: string, coins: Coin[], height: number) => {
      if (payer === ledger.address) return
      const amount = coins.reduce((max, coin) => (coin.amount > max ? coin.amount : max), 0n)
      const known = payers.get(payer)
      if (!known || amount > known.amount || (amount === known.amount && height < known.height)) payers.set(payer, { amount, height })
    }
    for (const tx of ledger.txs) {
      for (const transfer of tx.transfers) {
        await pace(reading)
        if (accountIn(reading, transfer.recipient) !== ledger.address) continue
        const sender = accountIn(reading, transfer.sender)
        if (!sender || sender === ledger.address || sender === config.proxyContract) continue
        if (isProtocolCredit(tx, transfer, sender)) {
          // THORChain paying out another sub-wallet's own swap or withdrawal: that sub-wallet paid.
          for (const [index, coin] of transfer.coins.entries()) {
            const payer = accountIn(reading, transfer.payout?.[index]?.address ?? '')
            if (payer && payer !== ledger.address && await isSubwallet(reading, payer)) note(payer, [coin], tx.height)
          }
          continue
        }
        if (await isSubwallet(reading, sender)) {
          note(sender, transfer.coins, tx.height)
          continue
        }
        // Sub-wallets that paid into the message made the paying account or contract pay (via).
        const scope = scopeOf(tx, transfer.scope)
        for (const actor of scope.providers) {
          const candidate = accountIn(reading, actor)
          if (candidate && await isSubwallet(reading, candidate)) note(candidate, transfer.coins, tx.height)
        }
      }
    }
    return payers
  }

  /** Who a payout's sender is, as THORNode recorded it (placed on its own chain). */
  const payoutSender = async (reading: Reading, to: string, sender: ChainSender): Promise<PayoutSender> => {
    if (!sender) return { kind: 'unattributed' }
    const thor = accountIn(reading, sender.address)
    if (thor) {
      if (thor === to) {
        return { kind: 'own', ...(sender.inTx ? { inTx: sender.inTx } : {}), ...(sender.input ? { input: sender.input } : {}),
          ...(sender.position ? { position: sender.position } : {}), ...(sender.reward ? { reward: true as const } : {}) }
      }
      // A module account (the affiliate collector, Asgard) or the Reserve names nobody (review H1).
      if (thor === config.proxyContract || anyModule.has(thor)) return { kind: 'unattributed' }
      if (await isSubwallet(reading, thor)) return { kind: 'subwallet', address: thor }
      // A contract's THORChain action (a product's swap) pays its proceeds, like a contract paying directly.
      return { kind: 'external', address: thor, chains: [THOR_CHAIN], ...(isContract(thor) ? { product: true as const } : {}) }
    }
    const chain = sender.chain.toUpperCase()
    return isChainAddress(sender.address, chain)
      ? { kind: 'external', address: normalizeAddress(sender.address), chains: [chain] }
      : { kind: 'unattributed' }
  }

  /** The flow of the traced sub-wallets, in chain order. */
  const buildFlow = async (reading: Reading, subwallet: string, height: number, ledgers: Map<string, Ledger>,
    unfollowed: string[]): Promise<FundingFlow> => {
    const traced = new Set(ledgers.keys())
    const events: FlowEvent[] = []
    /** A transfer between two traced sub-wallets is in both their histories: once. */
    const done = new Set<string>()
    /**
     * The credits each traced history still holds. A credit compacted into withheld value is gone from its
     * receiver's history (the withheld total carries it): the payer's debit then pays a sub-wallet whose credit
     * is not replayed, never a second credit next to the withheld one.
     */
    const credited = new Map<string, Set<string>>()
    /**
     * FU-REVIEW4 H1: per traced sub-wallet, the first block it paid each contract in (where its position there starts): a self-only
     * entry's codes must hold from there to the payout.
     */
    const firstPaid = new Map<string, Map<string, number>>()
    for (const ledger of ledgers.values()) {
      const keys = new Set<string>()
      const paid = new Map<string, number>()
      for (const tx of ledger.txs) {
        for (const transfer of tx.transfers) {
          await pace(reading)
          const recipient = accountIn(reading, transfer.recipient)
          if (recipient === ledger.address) keys.add(`${tx.hash}#${transfer.event}`)
          else if (recipient !== undefined && accountIn(reading, transfer.sender) === ledger.address && !paid.has(recipient)) paid.set(recipient, tx.height)
        }
      }
      credited.set(ledger.address, keys)
      firstPaid.set(ledger.address, paid)
    }
    /**
     * CR-1: per traced sub-wallet, the contracts that ran (executed, instantiated, sudo or reply) in one of its own calls, at the first
     * position they did. A later bank send of the sub-wallet to such a contract (collateral added to a credit account alone) is the funds
     * of that product, as if the contract had run beside it: the same address, so the product's payouts stay capped by what went in.
     */
    const ranInOwnCalls = new Map<string, Map<string, FlowPosition>>()
    const ownCallAction = proxyDialect().events.ownCall
    for (const ledger of ledgers.values()) {
      const ran = new Map<string, FlowPosition>()
      for (const tx of ledger.txs) {
        const scopes = tx.indexed ? [...tx.scopes.values()] : tx.merged ? [tx.merged] : []
        for (const scope of scopes) {
          if (!scope.executed.has(ledger.address) || !hasAction(scope.wasm, config.proxyContract, ownCallAction)) continue
          for (const contract of scope.executed) {
            if (contract === ledger.address || contract === config.proxyContract || traced.has(contract) || ran.has(contract)) continue
            ran.set(contract, { height: tx.height, index: tx.index, event: 0 })
          }
        }
      }
      ranInOwnCalls.set(ledger.address, ran)
    }
    /**
     * K-N6: the self-only contract that minted all coins of `transfer` (a credit from the `denom` module to `to`) in this message, where
     * `to` paid that contract in the same message; undefined otherwise (the receipt stays the module's payment: foreign, as before).
     * Only a self-only contract binds: a capped contract's receipt would need a price, and an unlisted one could mint anything.
     */
    const receiptMinter = async (tx: LedgerTx, transfer: LedgerTx['transfers'][number], to: string, scope: Scope): Promise<string | undefined> => {
      if (!scope.mints?.size || transfer.coins.length === 0) return undefined
      const paid = new Set(tx.transfers.filter(other => other.scope === transfer.scope && accountIn(reading, other.sender) === to)
        .map(other => accountIn(reading, other.recipient)).filter((address): address is string => address !== undefined && isContract(address)))
      const minters = [...paid].filter(contract => scope.executed.has(contract) && transfer.coins.every(coin => scope.mints!.has(mintKey(contract, coin.denom, coin.amount))))
      // OMK rows 5, 6, 9: every contract's receipt is its payout (a BOW share, a liquid staking token, an index token), not only a self-only
      // one's: a capped payout of it counts what its price proves, and its units stay that contract's receipt (ownFunds.ts `receipts`).
      return minters.length === 1 ? minters[0] : undefined
    }
    const ranBefore = (from: string, to: string, tx: LedgerTx): boolean => {
      const first = ranInOwnCalls.get(from)?.get(to)
      return first !== undefined && (first.height < tx.height || (first.height === tx.height && first.index <= tx.index))
    }
    for (const ledger of ledgers.values()) {
      for (const tx of ledger.txs) {
        for (const transfer of tx.transfers) {
          await pace(reading)
          const event = transfer.event
          const from = accountIn(reading, transfer.sender)
          const to = accountIn(reading, transfer.recipient)
          const fromTraced = from !== undefined && traced.has(from)
          const toTraced = to !== undefined && traced.has(to) && credited.get(to)!.has(`${tx.hash}#${event}`)
          if (!fromTraced && !toTraced) continue
          // Only a transfer between two traced sub-wallets is in two histories (a withheld transaction's summed
          // debit, into THORChain, is in one only, whichever sub-wallets paid in it).
          if (fromTraced && toTraced) {
            if (done.has(`${tx.hash}#${event}`)) continue
            done.add(`${tx.hash}#${event}`)
          }
          if (!from || !to) throw new FundingSourcesUnavailableError()
          if (from === to) continue
          const item: FlowTransfer = {
            kind: 'transfer', at: { height: tx.height, index: tx.index, event }, tx: tx.hash, scope: transfer.scope,
            from, to, coins: transfer.coins,
          }
          // A credit THORChain paid (a module, or a message no user signs) is credited by its
          // payout, exactly as the ledger reconciled it.
          const protocolCredit = toTraced && from !== config.proxyContract && isProtocolCredit(tx, transfer, from)
          const scope = scopeOf(tx, transfer.scope)
          if (fromTraced) {
            if (toTraced) item.debit = protocolCredit ? { kind: 'subwallet' } : { kind: 'move' }
            else if (to === config.proxyContract) {
              // In a call (never a shield), what the sub-wallet pays the proxy is the node's share of
              // the protocol fee: node rewards, paid out publicly. Anything else is a shield.
              const call = hasAction(scope.wasm, to, proxyDialect().events.ownCall) && !hasAction(scope.wasm, to, proxyDialect().events.returnToReserve)
              const leaf = call ? undefined : returnLeafOf(scope.wasm, to)
              // FU-N8: the slot this transfer paid (its inner), by its place among the message's transfers from the account to the proxy.
              const paidIn = call ? [] : tx.transfers.filter(other => other.scope === transfer.scope && other.sender === transfer.sender && other.recipient === transfer.recipient)
              const inner = call || transfer.coins.length !== 1 || paidIn.some(other => other.coins.length !== 1) ? undefined
                : returnSlotInnerOf(scope.wasm, to, paidIn.indexOf(transfer), paidIn.length)
              item.debit = { kind: call ? 'public' : 'reserve', ...(leaf ? { leaf } : {}), ...(inner ? { inner } : {}) }
            } else if (anyModule.has(to)) {
              // Re-review F1: a debit into the bond module that names neither a position nor a node marks every node from its block (`*`). A
              // checkpoint kept at an older revision (refreshRevision) holds every bond of its history so, a BOND that created a node among
              // them (review H1); a reading of this revision only a payment no `bond_paid` answers (a bond THORNode took its `bond_cost` from
              // at a node it did not create, an UNBOND or LEAVE with coins). So does a withheld transaction's debit in a checkpoint of a
              // revision before 6, which withholdEvents wrote with no marker (its summed debit into THORChain may hold such a BOND): whatever
              // it paid, the careful side. The ledger keeps the transfer as it is.
              const unmarked = !transfer.position && (to === bondModule || (tx.withheld === true && (ledger.revision ?? 1) < 6))
              const newNode = transfer.newNode ?? (unmarked ? '*' : undefined)
              item.debit = { kind: 'thorchain', ...(transfer.position ? { position: transfer.position } : {}), ...(newNode ? { newNode } : {}) }
            } else if (isContract(to)) {
              // The funds of a contract call (the contract ran in this message) are a conversion; a
              // contract paid without running (the fee collector) is paid like an account.
              if (await isSubwallet(reading, to)) item.debit = { kind: 'subwallet' }
              else if (scope.executed.has(to) || ranBefore(from, to, tx)) item.debit = { kind: 'contract', product: to }
              // No contract there yet: a sub-wallet's address is the proxy's Instantiate2 address for
              // a salt its owner picks, so the payee can still become a sub-wallet, and a later
              // reading of it would count this very transfer as a move (clean value first). Paid
              // like an untraced sub-wallet (clean value first) from the start, never as a public
              // payment: otherwise both readings count the same clean value as theirs (audit).
              else if (reading.notYetSubwallets.has(to)) item.debit = { kind: 'subwallet' }
              else item.debit = { kind: 'public' }
            } else item.debit = { kind: 'public' }
          }
          if (toTraced && !protocolCredit) {
            if (from === config.proxyContract) {
              // The Reserve's funding of this sub-wallet (`transfer_to_subwallet`), or another Reserve payout.
              // E-51 (Strict): a funding nobody consented to is foreign (`unconsented_funding`), as is every other Reserve payout.
              // Per credit (pass 14 review): the payout event this transfer pairs with, never another payout of the same message.
              const same = tx.transfers.filter(other => other.scope === transfer.scope && other.sender === transfer.sender && other.recipient === transfer.recipient)
              item.credit = { kind: 'reserve', ...reserveCreditOf(scope.wasm, from, to, same.indexOf(transfer), same.length, tx.indexed && transfer.scope !== '') }
            } else if (fromTraced) item.credit = { kind: 'move' }
            else if (await isSubwallet(reading, from)) item.credit = { kind: 'unfollowed', subwallet: from }
            else {
              const sources = new Map<string, FundingSource>([[`THOR:${from}`, { address: from, chain: THOR_CHAIN }]])
              const via = new Set<string>()
              const signers = new Set<string>()
              // The receiving sub-wallet put value into this message itself (its own call).
              let paidIn = false
              for (const signer of scope.signers) {
                const signed = accountIn(reading, signer)
                if (signed) signers.add(signed)
              }
              // Who made it pay: an account that signed this message and put value into it (the funds
              // of its call) is a source; a sub-wallet that put value into it acts through it (via).
              // Neither a signer that put nothing in (the relayer of the sub-wallet's own call, a keeper
              // running its strategy) nor an account whose value an authz MsgExec bundled into the same
              // message is: anyone can run such a payout, and would otherwise taint it (review).
              for (const provider of scope.providers) {
                const candidate = accountIn(reading, provider)
                if (!candidate) throw new FundingSourcesUnavailableError()
                if (candidate === to) paidIn = true
                if (candidate === to || candidate === from || candidate === config.proxyContract || anyModule.has(candidate)) continue
                if (await isSubwallet(reading, candidate)) via.add(candidate)
                else if (!isContract(candidate) && signers.has(candidate)) {
                  sources.set(`THOR:${candidate}`, { address: candidate, chain: THOR_CHAIN })
                }
              }
              // A contract is a product; so is a module paying inside a user's message (a token a
              // contract mints through `denom`, a reserve paying out): its payment is a product's.
              // The receiving sub-wallet's own call ran in this message: the proxy's `call_subwallet` executed it
              // (and not a shield), whether or not it put value into the message.
              const ownCall = scope.executed.has(to) && hasAction(scope.wasm, config.proxyContract, proxyDialect().events.ownCall) &&
                !hasAction(scope.wasm, config.proxyContract, proxyDialect().events.returnToReserve)
              // K-N6: a receipt that a contract minted for the sub-wallet's own deposit in this message (the `denom` module pays it, its `mint`
              // event names the contract, and the sub-wallet paid that contract in this message) is that contract's payout (any contract since
              // OMK rows 5, 6, 9; a self-only one's keeps the proportional rule).
              const payer = paidIn && ownCall && from === denomModule ? await receiptMinter(tx, transfer, to, scope) ?? from : from
              const product = isContract(payer) || anyModule.has(payer) ? payer : undefined
              // FINAL-REVIEW2-FIX node: the receipt is the contract's mint for this deposit (ownFunds.ts: the same-action rule's receipts).
              const minted = payer !== from && product === payer
              // A payout of a contract where users choose the price (the list of userPriced.ts: by its address or code checksum, or the claim
              // event it emitted naming the receiving sub-wallet as an order's owner): the market-value guard applies to it (ownFunds.ts).
              const claim = await userPriced.guards({
                contract: payer, receiver: to, claimed: scope.claims, ...(userPriced.needsCodeChecksums ? { checksumOf: codeChecksumOf } : {}),
              })
              // D12: a payout of a contract on the DAO's self-only list (and no claim) keeps the proportional rule; every other is capped.
              // FU-REVIEW4 H1: the deployment, and every code it ran from the sub-wallet's first payment into it to this payout (its record read at
              // the reading's height, never its code at the tip alone).
              const self = !claim && product !== undefined && await selfOnly.covers({
                contract: payer, at: tx.height, since: Math.min(firstPaid.get(to)?.get(payer) ?? tx.height, tx.height),
                ...(selfOnly.needsContractRecords ? { recordOf: (contract: string, at: number) => contractRecordOf(contract, at, height), checksumOfCode } : {}),
              })
              item.credit = {
                kind: 'external', sources: [...sources.values()], via: [...via].sort(),
                ...(product ? { product } : {}), ...(paidIn ? { paidIn: true as const } : {}),
                ...(ownCall ? { ownCall: true as const } : {}), ...(claim ? { claim: true as const } : {}), ...(self ? { selfOnly: true as const } : {}),
                ...(minted ? { minted: true as const } : {}),
              }
            }
          }
          if (item.debit || item.credit) events.push(item)
          // What THORChain paid a traced sub-wallet, where it paid it: a payout per coin, attributed
          // from the chain's own records in the same events, never from Midgard (audit).
          if (protocolCredit) {
            for (const [index, coin] of transfer.coins.entries()) {
              events.push({
                kind: 'payout', at: { height: tx.height, index: tx.index, event }, id: `${tx.hash}#${event}#${index}`, to,
                coins: [coin], senders: [await payoutSender(reading, to, transfer.payout?.[index] ?? null)],
              })
            }
          }
        }
      }
      // What THORChain paid and Midgard does not explain: a credit that names nobody, at the end of
      // the reading (the latest it can have arrived); a debit that spent it before is covered by
      // the replay (value spent before it is credited counts as held back).
      // Withheld value (beyond the caps, compacted, or not checkable against Midgard) is held back the same way.
      const aggregate = new Map(ledger.unexplained)
      for (const [denom, amount] of ledger.withheld) addTo(aggregate, denom, amount)
      const unexplained = [...aggregate].filter(([, value]) => value > 0n).map(([denom, amount]) => ({ denom, amount }))
      if (unexplained.length) {
        events.push({
          kind: 'payout', at: { height, index: END_BLOCK, event: END_BLOCK }, id: unexplainedPayoutId(ledger.address),
          to: ledger.address, coins: unexplained.sort((a, b) => (a.denom < b.denom ? -1 : 1)), senders: [{ kind: 'unattributed' }],
        })
      }
    }
    events.sort((a, b) => comparePositions(a.at, b.at) ||
      (a.kind === b.kind ? 0 : a.kind === 'transfer' ? -1 : 1) ||
      (a.kind === 'payout' && b.kind === 'payout' ? (a.to < b.to ? -1 : a.to > b.to ? 1 : 0) : 0))
    return {
      subwallet, height, traced: [...ledgers.keys()], unfollowed, events,
      balances: new Map([...ledgers.values()].map(ledger => [ledger.address, new Map(ledger.balances)])),
      // Payouts come from the chain itself: never more than THORChain paid (no slack to cut).
      slack: new Map([...ledgers.values()].map(ledger => [ledger.address, new Map<string, bigint>()])),
      pending: new Map([...ledgers.values()].map(ledger => [ledger.address, new Map(ledger.pending)])),
    }
  }

  /**
   * The tracing RPC's indexes reach the reading height (audit): the block-event index holds that
   * block, and the transaction index every transaction of it (the block itself says how many).
   * An index that trails, or answers from another backend, is unavailable, never a reading.
   */
  const assertIndexReach = async (height: number) => {
    const [block, indexed, count] = await Promise.all([
      bounded(() => config.chain.blockSearch(`block.height=${height}`, 1, 1)),
      bounded(() => config.chain.search(`tx.height=${height}`, 1, 1)),
      bounded(() => config.chain.blockTxCount(height)),
    ])
    if (block.totalCount !== 1 || block.heights[0] !== height || !Number.isSafeInteger(count) || count < 0 || indexed.totalCount !== count) {
      throw new FundingSourcesUnavailableError('The tracing RPC\'s index does not reach the reading height', 'index_incomplete')
    }
  }

  /** The index holds every block from `first` on (its first block is not later): a window it only partly holds is read in part, silently. */
  const assertHistoryFrom = async (first: number) => {
    if (!config.chain.earliestHeight) throw new FundingSourcesUnavailableError('The tracing RPC cannot say where its history starts', 'index_incomplete')
    const earliest = await bounded(() => config.chain.earliestHeight!())
    if (!Number.isSafeInteger(earliest) || earliest < 0 || earliest > first) {
      throw new FundingSourcesUnavailableError('The tracing RPC\'s history starts after the window', 'index_incomplete')
    }
  }

  /** What was ever paid into the contract is in the index: it holds every block from the contract's creation on. */
  const assertContractHistory = async (contract: string) => {
    if (!config.chain.contractCreationHeight) throw new FundingSourcesUnavailableError('The tracing RPC cannot say when a contract was created', 'index_incomplete')
    const created = await bounded(() => config.chain.contractCreationHeight!(contract))
    if (created === undefined || !Number.isSafeInteger(created) || created < 1) {
      throw new FundingSourcesUnavailableError('The tracing RPC has no record of when the contract was created', 'index_incomplete')
    }
    await assertHistoryFrom(created)
  }

  const collect = async (subwallet: string): Promise<FundingReport> => {
    const chainHeight = await bounded(() => config.chain.height())
    if (!Number.isSafeInteger(chainHeight) || chainHeight < 1) throw new FundingSourcesUnavailableError()
    let midgardHeight: number | undefined
    if (config.midgard) {
      try {
        const height = await bounded(() => config.midgard!.height())
        if (height !== undefined && Number.isSafeInteger(height) && height > 0 && chainHeight - height <= maxLag) midgardHeight = height
      } catch (_error) {
        midgardHeight = undefined
      }
    }
    // One height for everything: Midgard's when it trails the chain by a block or two, and a
    // couple of blocks behind either, so the transaction index has caught up with the balance.
    const height = Math.max(1, (midgardHeight !== undefined ? Math.min(chainHeight, midgardHeight) : chainHeight) - INDEX_SETTLE_BLOCKS)
    const reading = newReading()
    try {
      return await collectFor(reading, subwallet, height, midgardHeight)
    } finally {
      // Its share of the process pool is given back; what it kept lives on in checkpoints (their own bound).
      release(reading)
    }
  }
  const collectFor = async (reading: Reading, subwallet: string, height: number, midgardHeight: number | undefined): Promise<FundingReport> => {
    if (!await isSubwallet(reading, subwallet)) throw new FundingSourcesNotSubwalletError()
    // A full reading of this sub-wallet failed a moment ago: the same answer, without reading it
    // again (audit: every request repeated a failing full reading).
    // CR-6: unless a verified checkpoint came since (the operator's one-account re-index, reindexAccount.ts, or another reading that
    // traced it): the next reading continues from it, no full reading is repeated.
    await refreshRevision(subwallet)
    const known = checkpointOf(subwallet)
    const full = !known || known.progress !== undefined
    const failed = failedReadings.get(subwallet)
    if (failed && failed.until > clock() && full) throw failed.error()
    if (failed) failedReadings.delete(subwallet)
    await assertIndexReach(height)
    const ledgers = new Map<string, Ledger>()
    const unreadable = new Set<string>()
    // The shielded sub-wallet first; a history it cannot read refuses (or defers) the whole reading.
    try {
      ledgers.set(subwallet, await ledgerAt(reading, subwallet, height, midgardHeight))
    } catch (error) {
      // A reading in progress (the next continues it) is no failure; Midgard out of sync, the node busy or an index provider that does
      // not answer is everyone's state, not this history's: none is remembered. Real errors are.
      if (full && !(error instanceof FundingSourcesInProgressError) && !isEveryonesState(error)) {
        // BL-N04: a replay of an older checkpoint that fails gives the older checkpoint back (it served before).
        if (replaying.has(subwallet)) endReplay(subwallet)
        const long = error instanceof FundingSourcesTooManyError || error instanceof FundingSourcesUnexplainedError
        const again = error instanceof FundingSourcesTooManyError ? () => new FundingSourcesTooManyError()
          : error instanceof FundingSourcesUnexplainedError ? () => new FundingSourcesUnexplainedError()
          : error instanceof FundingSourcesUnavailableError ? () => new FundingSourcesUnavailableError(error.message, error.reason)
          : () => new FundingSourcesUnavailableError()
        if (failedReadings.size >= 10_000) failedReadings.clear()
        failedReadings.set(subwallet, { height, until: clock() + (long ? FAILED_TOO_LONG_RETRY_MS : FAILED_READING_RETRY_MS), error: again })
      }
      throw error
    }
    // Then the sub-wallets that paid a traced one, largest payment first, up to the bound. One
    // whose history cannot be read is not traced: what it paid is held back. That covers every
    // failure of its own (too long, not reconciling, reads that fail or time out): anyone can make
    // a sub-wallet of theirs unreadable and pay a victim from it (review). Midgard out of sync is
    // everyone's state, not the sub-wallet's: the reading waits for it.
    const candidates = new Map<string, { amount: bigint; height: number }>()
    const merge = (found: Map<string, { amount: bigint; height: number }>) => {
      for (const [address, rank] of found) {
        if (ledgers.has(address) || unreadable.has(address)) continue
        const known = candidates.get(address)
        if (!known || rank.amount > known.amount || (rank.amount === known.amount && rank.height < known.height)) candidates.set(address, rank)
      }
    }
    merge(await payersOf(reading, ledgers.get(subwallet)!))
    // Attempts are bounded too, and a sub-wallet that could not be read is not tried again for a
    // while: failing (or slow) sub-wallets cannot make every reading of their victims time out.
    for (let attempts = 0; candidates.size && ledgers.size < maxSubwallets && attempts < 2 * maxSubwallets;) {
      const [next] = [...candidates.entries()].sort(([a, x], [b, y]) =>
        (x.amount > y.amount ? -1 : x.amount < y.amount ? 1 : 0) || x.height - y.height || (a < b ? -1 : 1))[0]
      candidates.delete(next)
      if ((unreadableUntil.get(next) ?? 0) > clock()) {
        unreadable.add(next)
        continue
      }
      attempts++
      try {
        const ledger = await ledgerAt(reading, next, height, midgardHeight)
        const found = await payersOf(reading, ledger)
        ledgers.set(next, ledger)
        merge(found)
      } catch (error) {
        // Everyone's state (Midgard behind, the node busy, an index provider that does not answer): the whole reading waits, never a
        // hold-back that depends on load.
        if (isEveryonesState(error)) throw error
        unreadable.add(next)
        // This reading's own budget or bounds: the rest stays untraced (held back now), the sub-wallet is not
        // marked unreadable (its history was not the cause), and a later reading continues where it stopped.
        if ((error instanceof FundingSourcesInProgressError || error instanceof FundingSourcesBudgetError) && error.reading === reading) break
        if (unreadableUntil.size >= 10_000) unreadableUntil.clear()
        // A history the providers dispute can come to be agreed on (a source that was behind, an index that caught up): it is tried again after
        // a minute, as the shielded sub-wallet's own failed reading is. Any other unreadable history waits ten minutes.
        const disputed = error instanceof FundingSourcesUnavailableError && error.reason === 'providers_disagree'
        unreadableUntil.set(next, clock() + (disputed ? FAILED_READING_RETRY_MS : UNREADABLE_RETRY_MS))
      }
    }
    const unfollowed = [...new Set([...candidates.keys(), ...unreadable])].sort()
    const flow = await buildFlow(reading, subwallet, height, ledgers, unfollowed)
    // REVIEW2-node L1: a TCY reward is shared by the whole stake, claims staked for the account included (FundingFlow.tcyClaims). Only a
    // flow with a reward reads them (one search, every claim however long ago).
    const rewarded = flow.events.some(event => event.kind === 'payout' && event.senders.some(sender => sender.kind === 'own' && sender.reward === true))
    const tcyClaims = rewarded ? await claimsOf(subwallet, height) : undefined
    const tcyStake = rewarded && config.chain.tcyStake ? await bounded(() => config.chain.tcyStake!(subwallet, height)) : undefined
    if (tcyStake !== undefined && (typeof tcyStake !== 'bigint' || tcyStake < 0n)) throw new FundingSourcesUnavailableError()
    // Owner's decision of 2026-12-06: the rebonds and operator rotations that named the shielded sub-wallet, as its checkpoint read them.
    const bondMarks = ledgers.get(subwallet)!.bondMarks
    const marked = bondMarks ? { ...flow, bondMarks: { from: bondMarks.from, nodes: new Map(bondMarks.nodes) } } : flow
    return { subwallet, height, balances: new Map(ledgers.get(subwallet)!.balances),
      flow: tcyClaims ? { ...marked, tcyClaims, ...(tcyStake !== undefined ? { tcyStake } : {}) } : marked }
  }

  // --- an account's most recent credits (a direct Reserve deposit's depositor, depositSources.ts) -----------------------------------
  /** Page sizes of the newest-first reads, each dividing the one before: small, as a reading stops once the credits cover the amount. */
  const RECENT_PAGES = [10, 5, 1]
  /**
   * The items of an ascending search, newest first: its total is asked once (a page of one), then pages from the end, each holding the
   * item next in line. The query's upper height bounds it, so the total is the same on every page (another one is an index in
   * motion: unavailable) and every page but the first is full. A page larger than the answer cap is asked again in smaller pages; one
   * item alone beyond it is never received (FundingSourcesAnswerTooLargeError: nothing is read on it).
   */
  const newestFirst = <T>(ask: (page: number, perPage: number) => Promise<{ total: number; items: readonly T[] }>): (() => Promise<T | undefined>) => {
    let total: number | undefined
    let next = -1
    let buffer: T[] = []
    let size = 0
    return async () => {
      for (;;) {
        const last = buffer.pop()
        if (last !== undefined) return last
        if (total === undefined) {
          total = (await ask(1, 1)).total
          next = total - 1
        }
        if (next < 0) return undefined
        const perPage = RECENT_PAGES[size]
        const page = Math.floor(next / perPage) + 1
        const start = (page - 1) * perPage
        let answer: { total: number; items: readonly T[] }
        try {
          answer = await ask(page, perPage)
        } catch (error) {
          if (!(error instanceof FundingSourcesAnswerTooLargeError) || size >= RECENT_PAGES.length - 1) throw error
          size++
          continue
        }
        if (answer.total !== total || answer.items.length !== Math.min(perPage, total - start)) throw new FundingSourcesUnavailableError()
        buffer = answer.items.slice(0, next - start + 1)
        next = start - 1
      }
    }
  }

  /**
   * One transaction of a recent-credits or recent-payments reading, parsed into the entry of the transfers that touch `own`: read within
   * the reading's budget and the per-transaction caps, never partly (a transaction that cannot be read is a bound).
   */
  const readRecentTx = async (reading: Reading, tx: IndexedTx, own: (value: string) => boolean, address: string): Promise<LedgerTx | undefined> => {
    await pace(reading)
    if (tx.code !== 0) return undefined
    const cost = costOf(tx.events)
    // Alone beyond a whole reading's budget: it cannot be read.
    if (cost.events > limits.readingEvents || cost.bytes > limits.readingBytes) throw new FundingSourcesTooManyError()
    charge(reading, cost)
    const parsed = parseIndexedTx(tx.events, limits, userPriced.claimEvents)
    const mine: LedgerTx['transfers'] = []
    parsed.transfers.forEach((transfer, event) => {
      if (own(transfer.recipient) || own(transfer.sender)) mine.push({ ...transfer, event })
    })
    if (!mine.length) return undefined
    const entry = ledgerEntry(txIdentity(tx), tx.height, parsed.scopes, mine)
    attributePayouts(reading, address, entry, tx.events, own)
    return entry
  }

  /**
   * `address`'s credits in `denoms` at the reading's height, newest first, each handed to `options.visit` until it says stop (the
   * `recentCredits` of FundingSourceReader). Transactions and blocks' own events are read with the machinery of a sub-wallet's flow. A
   * credit THORChain paid (a module, or a message no user signs) is attributed from THORNode's own records in the same events (an
   * `outbound`'s inbound and its sender, a `secured_asset_deposit`'s Layer-1 sender), never from Midgard. A credit a user's message paid
   * names its sender and the message's signers, who started it; a contract's payout in a message the account signed or paid into is an
   * action of its own (`own_contract`, with what it paid in that message). Over any of the bounds (RecentCreditBounds, the reading's budget,
   * a transaction or block beyond the caps) it throws FundingSourcesTooManyError.
   */
  const recentCreditsFor = async (reading: Reading, address: string, denoms: readonly string[], settled: number, options: {
    before?: number
    begin?: (info: { height: number; balance: bigint }) => void
    visit: (credit: RecentCredit) => Promise<boolean>
    debit?: (debit: RecentDebit) => void
  }): Promise<{ height: number; balance: bigint; exhausted: boolean }> => {
    const upperCase = address.toUpperCase()
    const own = (value: string) => value === address || value === upperCase
    const wanted = new Set(denoms)
    // The reading's height: the settled one, or the block before the credit whose action's input is being followed.
    const height = options.before === undefined ? settled : Math.min(settled, options.before - 1)
    const lower = Math.max(0, height - recentBounds.lookbackBlocks)
    if (config.requireHistoryReach) await assertHistoryFrom(lower + 1)
    let balance = 0n
    if (options.before === undefined) {
      const balances = await bounded(() => config.chain.balances(address, height))
      for (const denom of wanted) balance += balances.get(denom) ?? 0n
    }
    options.begin?.({ height, balance })

    const inRange = (value: number) => Number.isSafeInteger(value) && value > lower && value <= height
    const txsBy = (attribute: string) => newestFirst<IndexedTx>(async (page, perPage) => {
      const result = await bounded(() => config.chain.search(`transfer.${attribute}='${address}' AND tx.height>${lower} AND tx.height<=${height}`, page, perPage))
      if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 || !Array.isArray(result.txs) || result.txs.length > perPage ||
          !result.txs.every(tx => inRange(tx.height))) throw new FundingSourcesUnavailableError()
      return { total: result.totalCount, items: result.txs }
    })
    const blocksBy = (attribute: string) => newestFirst<number>(async (page, perPage) => {
      const result = await bounded(() => config.chain.blockSearch(`transfer.${attribute}='${address}' AND block.height>${lower} AND block.height<=${height}`, page, perPage))
      if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 || !Array.isArray(result.heights) || result.heights.length > perPage ||
          !result.heights.every(inRange)) throw new FundingSourcesUnavailableError()
      return { total: result.totalCount, items: result.heights }
    })
    const nextTx = txsBy('recipient')
    const nextBlock = blocksBy('recipient')
    // D14: the debits too (what the address sent, in transactions and in blocks' own events), when the caller reads them.
    const nextSentTx = options.debit ? txsBy('sender') : async () => undefined
    const nextSentBlock = options.debit ? blocksBy('sender') : async () => undefined

    /** Who paid one credit, as the flow of a sub-wallet attributes it (buildFlow), without following any sub-wallet. */
    const attribute = async (entry: LedgerTx, transfer: LedgerTx['transfers'][number], coinIndex: number, from: string): Promise<CreditAttribution> => {
      if (from === config.proxyContract) return { kind: 'reserve' }
      if (isProtocolCredit(entry, transfer, from)) {
        const sender = await payoutSender(reading, address, transfer.payout?.[coinIndex] ?? null)
        switch (sender.kind) {
          case 'own': return { kind: 'own_action', ...(sender.input ? { input: sender.input } : {}) }
          case 'subwallet': return { kind: 'sources', sources: [{ address: sender.address, chain: THOR_CHAIN }] }
          case 'external': return { kind: 'sources', sources: sender.chains.map(chain => ({ address: sender.address, chain })) }
          default: return { kind: 'unattributed' }
        }
      }
      // A user's message: its sender, and every account that signed it (the signers started it, whether or not they put value in).
      const scope = scopeOf(entry, transfer.scope)
      const signers = new Set<string>()
      for (const signer of scope.signers) {
        const signed = accountIn(reading, signer)
        if (signed) signers.add(signed)
      }
      let ownCall = signers.has(address)
      for (const provider of scope.providers) {
        const candidate = accountIn(reading, provider)
        if (!candidate) throw new FundingSourcesUnavailableError()
        if (candidate === address) ownCall = true
      }
      const sources = new Map<string, FundingSource>([[`${THOR_CHAIN}:${from}`, { address: from, chain: THOR_CHAIN }]])
      for (const signer of signers) {
        if (signer !== address && signer !== from && signer !== config.proxyContract && !anyModule.has(signer) && !isContract(signer)) {
          sources.set(`${THOR_CHAIN}:${signer}`, { address: signer, chain: THOR_CHAIN })
        }
      }
      if (ownCall && (isContract(from) || anyModule.has(from))) {
        // An action of its own: what the account paid in that message is what funded the payout (a swap's or a deposit's input).
        const paid = new Map<string, bigint>()
        for (const other of entry.transfers) {
          if (other.scope !== transfer.scope || !own(other.sender) || own(other.recipient)) continue
          for (const coin of other.coins) paid.set(coin.denom, (paid.get(coin.denom) ?? 0n) + coin.amount)
        }
        return {
          kind: 'own_contract', contract: from, fallback: [...sources.values()],
          paid: [...paid].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([denom, amount]) => ({ denom, amount })),
        }
      }
      return { kind: 'sources', sources: [...sources.values()] }
    }

    let credits = 0
    let transactions = 0
    let blocks = 0
    let txHead = await nextTx()
    let blockHead = await nextBlock()
    let sentTxHead = await nextSentTx()
    let sentBlockHead = await nextSentBlock()
    let previous = height
    for (;;) {
      if (txHead === undefined && blockHead === undefined && sentTxHead === undefined && sentBlockHead === undefined) return { height, balance, exhausted: true }
      // One height at a time, newest first: the end of its block, its transactions (the last first), the beginning of its block.
      const at = Math.max(txHead?.height ?? 0, blockHead ?? 0, sentTxHead?.height ?? 0, sentBlockHead ?? 0)
      if (at > previous) throw new FundingSourcesUnavailableError()
      previous = at
      const txs: IndexedTx[] = []
      const seen = new Set<string>()
      const take = (tx: IndexedTx) => {
        // A transaction that both paid and was paid by the address is in both searches: read once.
        const identity = tx.hash !== undefined ? `h:${tx.hash}` : `i:${tx.index ?? JSON.stringify(tx.events)}`
        if (seen.has(identity)) return
        seen.add(identity)
        txs.push(tx)
      }
      while (txHead !== undefined && txHead.height === at) {
        take(txHead)
        txHead = await nextTx()
      }
      while (sentTxHead !== undefined && sentTxHead.height === at) {
        take(sentTxHead)
        sentTxHead = await nextSentTx()
      }
      // The block's order (the last transaction first in the walk below): by index where the source gives one.
      txs.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      const chainOrder: LedgerTx[] = []
      let end: LedgerTx | undefined
      if (blockHead === at || sentBlockHead === at) {
        if (blockHead === at) blockHead = await nextBlock()
        if (sentBlockHead === at) sentBlockHead = await nextSentBlock()
        if (++blocks > recentBounds.maxBlocks) throw new FundingSourcesTooManyError()
        const events = await bounded(() => config.chain.blockEvents(at))
        for (const part of await blockParts(reading, events, own)) {
          const entry: LedgerTx = {
            hash: `BLOCK-${at}-${part.name}`, height: at, index: part.name === 'begin' ? BEGIN_BLOCK_INDEX : END_BLOCK_INDEX,
            transfers: part.transfers, scopes: new Map(), indexed: false, merged: part.scope, size: part.transfers.length + scopeSize(part.scope),
          }
          attributePayouts(reading, address, entry, part.records, own)
          if (part.name === 'begin') chainOrder.push(entry)
          else end = entry
        }
      }
      for (const tx of txs) {
        if (++transactions > recentBounds.maxTransactions) throw new FundingSourcesTooManyError()
        const entry = await readRecentTx(reading, tx, own, address)
        if (entry) chainOrder.push(entry)
      }
      if (end) chainOrder.push(end)
      for (let position = chainOrder.length - 1; position >= 0; position--) {
        const entry = chainOrder[position]
        for (let index = entry.transfers.length - 1; index >= 0; index--) {
          const transfer = entry.transfers[index]
          if (options.debit && own(transfer.sender) && !own(transfer.recipient)) {
            // D14: a debit of a wanted coin, in the same order as the credits (so a caller knows which credits it could have spent).
            for (let coinIndex = transfer.coins.length - 1; coinIndex >= 0; coinIndex--) {
              const coin = transfer.coins[coinIndex]
              if (!wanted.has(coin.denom) || coin.amount <= 0n) continue
              if (++credits > recentBounds.maxCredits) throw new FundingSourcesTooManyError()
              options.debit({ height: at, denom: coin.denom, amount: coin.amount })
            }
            continue
          }
          if (!own(transfer.recipient)) continue
          const from = accountIn(reading, transfer.sender)
          if (!from) throw new FundingSourcesUnavailableError()
          // A move between its own two encodings is no credit.
          if (from === address) continue
          for (let coinIndex = transfer.coins.length - 1; coinIndex >= 0; coinIndex--) {
            const coin = transfer.coins[coinIndex]
            if (!wanted.has(coin.denom) || coin.amount <= 0n) continue
            if (++credits > recentBounds.maxCredits) throw new FundingSourcesTooManyError()
            const credit = { height: at, denom: coin.denom, amount: coin.amount, attribution: await attribute(entry, transfer, coinIndex, from) }
            if (!await options.visit(credit)) return { height, balance, exhausted: false }
          }
        }
      }
    }
  }

  /** What `address` paid into the account `to` before `before`, newest first (the `recentPayments` of FundingSourceReader). */
  const recentPaymentsFor = async (reading: Reading, address: string, to: string, settled: number,
    options: { before: number; limit: number }): Promise<Array<{ height: number; coins: FlowCoin[] }>> => {
    const upperCase = address.toUpperCase()
    const own = (value: string) => value === address || value === upperCase
    const height = Math.min(settled, options.before - 1)
    // However long ago: with no window to hold, the index must hold the contract's whole life (a payment before its first block is invisible,
    // and the payout would read as the contract's own). Only a contract has a creation to hold it to: a module account that paid (`denom`, for
    // a token a contract minted) has none, the chain answers the question with an error, and an error here would refuse that depositor's
    // deposits for as long as the credit is in the window. What it was paid is read as the operator's own index reads it (the guide, section 11).
    if (config.requireHistoryReach && isContract(to)) await assertContractHistory(to)
    const nextTx = newestFirst<IndexedTx>(async (page, perPage) => {
      const result = await bounded(() => config.chain.search(`transfer.sender='${address}' AND transfer.recipient='${to}' AND tx.height<=${height}`, page, perPage))
      if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 || !Array.isArray(result.txs) || result.txs.length > perPage ||
          !result.txs.every(tx => Number.isSafeInteger(tx.height) && tx.height >= 1 && tx.height <= height)) throw new FundingSourcesUnavailableError()
      return { total: result.totalCount, items: result.txs }
    })
    const found: Array<{ height: number; coins: FlowCoin[] }> = []
    let transactions = 0
    for (let tx = await nextTx(); tx !== undefined && found.length < options.limit; tx = await nextTx()) {
      if (++transactions > recentBounds.maxTransactions) throw new FundingSourcesTooManyError()
      const entry = await readRecentTx(reading, tx, own, address)
      const sums = new Map<string, bigint>()
      for (const transfer of entry?.transfers ?? []) {
        // The query matches a transaction with some transfer from it and some transfer to the contract: only a transfer from the one to the other counts.
        if (!own(transfer.sender) || accountIn(reading, transfer.recipient) !== to) continue
        for (const coin of transfer.coins) if (coin.amount > 0n) sums.set(coin.denom, (sums.get(coin.denom) ?? 0n) + coin.amount)
      }
      if (sums.size) {
        found.push({ height: tx.height, coins: [...sums].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([denom, amount]) => ({ denom, amount })) })
      }
    }
    return found
  }

  /**
   * What `address` sent out as secured-asset exits in the transactions up to `height` (the `securedExits` of FundingSourceReader): the
   * `secured_asset_withdraw` events naming it, read through the transaction index like every other history here (the same budget and caps).
   */
  const securedExitsFor = async (reading: Reading, address: string, height: number): Promise<SecuredExit[]> => {
    const nextTx = newestFirst<IndexedTx>(async (page, perPage) => {
      const result = await bounded(() => config.chain.search(`secured_asset_withdraw.rune_address='${address}' AND tx.height<=${height}`, page, perPage))
      if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 || !Array.isArray(result.txs) || result.txs.length > perPage ||
          !result.txs.every(tx => Number.isSafeInteger(tx.height) && tx.height >= 1 && tx.height <= height)) throw new FundingSourcesUnavailableError()
      return { total: result.totalCount, items: result.txs }
    })
    const found: SecuredExit[] = []
    let transactions = 0
    for (let tx = await nextTx(); tx !== undefined; tx = await nextTx()) {
      if (++transactions > recentBounds.maxTransactions) throw new FundingSourcesTooManyError()
      await pace(reading)
      if (tx.code !== 0) continue
      const cost = costOf(tx.events)
      if (cost.events > limits.readingEvents || cost.bytes > limits.readingBytes) throw new FundingSourcesTooManyError()
      charge(reading, cost)
      for (const event of tx.events) {
        if (event.type !== 'secured_asset_withdraw') continue
        const attributes = new Map<string, string>()
        for (const attribute of event.attributes) if (!attributes.has(text(attribute.key))) attributes.set(text(attribute.key), text(attribute.value))
        // The query matches a transaction with some exit of the account: only an exit of its own counts.
        if (accountIn(reading, attributes.get('rune_address') ?? '') !== address) continue
        const asset = attributes.get('asset') ?? ''
        const amount = attributes.get('amount') ?? ''
        const to = attributes.get('asset_address') ?? ''
        const chain = midgardAssetChain(asset)
        const denom = midgardAssetDenoms(asset.replace('.', '-'))[0]
        // An exit of this account that cannot be read is no exit that did not happen: never guessed.
        if (!chain || !denom || !to || !/^\d{1,78}$/.test(amount)) throw new FundingSourcesUnavailableError()
        found.push({ height: tx.height, denom, amount: BigInt(amount), address: normalizeAddress(to), chain })
      }
    }
    return found
  }

  /**
   * REVIEW2-node L1: the TCY claims THORNode staked for `address` in the transactions up to `height` (FundingFlow.tcyClaims), oldest first:
   * the `tcy_claim` events naming it as `rune_address`, read through the transaction index like every other history here (the same budget
   * and caps). FU-N7: the claims are a whole history (up to `height`, no lookback window), so they are read page by page up to the history
   * cap `maxTransactions` that bounds every other whole-history query here, not the recent-credit cap of 200 (beyond 200 claims the reward
   * waited although every claim could be read). Over the history cap: 'unknown' (no reward is own then), never a guess; a claim of the
   * account that cannot be read is FundingSourcesUnavailableError.
   */
  const tcyClaimsFor = async (reading: Reading, address: string, height: number): Promise<TcyClaim[] | 'unknown'> => {
    let tooMany = false
    const nextTx = newestFirst<IndexedTx>(async (page, perPage) => {
      const result = await bounded(() => config.chain.search(`tcy_claim.rune_address='${address}' AND tx.height<=${height}`, page, perPage))
      if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 || !Array.isArray(result.txs) || result.txs.length > perPage ||
          !result.txs.every(tx => Number.isSafeInteger(tx.height) && tx.height >= 1 && tx.height <= height)) throw new FundingSourcesUnavailableError()
      // More claims than the history cap: known from the index's count before any is read.
      if (result.totalCount > maxTransactions) {
        tooMany = true
        return { total: 0, items: [] }
      }
      return { total: result.totalCount, items: result.txs }
    })
    const found: TcyClaim[] = []
    let transactions = 0
    for (let tx = await nextTx(); tx !== undefined; tx = await nextTx()) {
      if (++transactions > maxTransactions) return 'unknown'
      await pace(reading)
      if (tx.code !== 0) continue
      const cost = costOf(tx.events)
      if (cost.events > limits.readingEvents || cost.bytes > limits.readingBytes) return 'unknown'
      charge(reading, cost)
      for (const event of tx.events) {
        if (event.type !== 'tcy_claim') continue
        const attributes = new Map<string, string>()
        for (const attribute of event.attributes) if (!attributes.has(text(attribute.key))) attributes.set(text(attribute.key), text(attribute.value))
        // The query matches a transaction with some claim naming the account: only a claim staked for it counts.
        if (accountIn(reading, attributes.get('rune_address') ?? '') !== address) continue
        const amount = attributes.get('tcy_amount') ?? ''
        // A claim staked for this account that cannot be read is no claim that did not happen: never guessed.
        if (!/^\d{1,78}$/.test(amount)) throw new FundingSourcesUnavailableError()
        if (BigInt(amount) > 0n) found.push({ height: tx.height, amount: BigInt(amount) })
      }
    }
    return tooMany ? 'unknown' : found.reverse()
  }
  /**
   * Owner's decision of 2026-12-06: the rebonds and operator rotations that named `address` up to `height` (Ledger.bondMarks), added to the
   * ones of its checkpoint `base`. A checkpoint with marks is continued from its trail (INDEX_TRAIL_BLOCKS) on, where the index holds every
   * block of that trail (`bondIndexFrom`, and the chain's first block, `earliestHeight`, at or below its first block; re-review R4: the
   * checkpoint's height alone let a first block inside the trail through, and the trail below it went unread): the marks are then complete
   * from the checkpoint's `from` on, or from `bondIndexFrom` once that was raised past it (review L2). Otherwise (an account with none read
   * yet, or a gap) everything the index holds is read, and they are complete from `bondIndexFrom` or the chain's first block, whichever is
   * later. A chain that cannot say where its history starts is not read at all (review L4: unavailable, as assertHistoryFrom). A mark is
   * never forgotten. Four keys by address, each searched in transactions (tx_search) and in blocks' own events (block_search: a rebond or
   * rotation THORNode runs in EndBlock, review L3), on a reading of their own (its budget, and the history cap `maxTransactions` that bounds
   * every whole-history query here, transactions and blocks together): beyond either, every node is marked from the first block they read
   * (`*`), never a guess; so is a rebond or rotation whose node cannot be read, and a block the index names below the chain's first block (its
   * events are gone) from that block on. More nodes than a checkpoint keeps (MAX_BOND_MARK_NODES): the earliest marks stay as they are and
   * the rest fold into `*` from the earliest of them (review L1: a return before that stays as it was).
   */
  const bondMarksOf = async (address: string, height: number, base: Ledger | undefined): Promise<BondMarks> => {
    if (!config.chain.earliestHeight) throw new FundingSourcesUnavailableError('The tracing RPC cannot say where its history starts', 'index_incomplete')
    const earliest = await bounded(() => config.chain.earliestHeight!())
    if (!Number.isSafeInteger(earliest) || earliest < 0) throw new FundingSourcesUnavailableError()
    const start = Math.max(config.bondIndexFrom!, earliest)
    const prior = base?.bondMarks
    // Re-review R4: continued only where the index holds the whole trail the continuation reads again (every block after `trail`).
    const trail = base ? Math.max(0, base.height - INDEX_TRAIL_BLOCKS) : 0
    const continued = prior !== undefined && start <= trail + 1
    const lower = continued ? trail : 0
    const nodes = new Map(prior?.nodes ?? [])
    const mark = (node: string, at: number) => {
      const known = nodes.get(node)
      if (known === undefined || at < known) nodes.set(node, at)
    }
    const txRange = lower > 0 ? `tx.height>${lower} AND tx.height<=${height}` : `tx.height<=${height}`
    const blockRange = lower > 0 ? `block.height>${lower} AND block.height<=${height}` : `block.height<=${height}`
    const queriesIn = (range: string) => [
      `rebond.old_bond_address='${address}' AND ${range}`, `rebond.new_bond_address='${address}' AND ${range}`,
      `operator_rotate.signer='${address}' AND ${range}`, `operator_rotate.operator_address='${address}' AND ${range}`,
    ]
    const blockQueries = queriesIn(blockRange)
    const reading = newReading()
    /** The rebonds and rotations among `events` (a transaction's or a block's own) that name the account mark their node at `at`. */
    const marksIn = (events: readonly TxEvent[], at: number) => {
      for (const event of events) {
        if (event.type !== 'rebond' && event.type !== 'operator_rotate') continue
        const attributes = new Map<string, string>()
        for (const attribute of event.attributes) if (!attributes.has(text(attribute.key))) attributes.set(text(attribute.key), text(attribute.value))
        const parties = event.type === 'rebond' ? ['old_bond_address', 'new_bond_address'] : ['signer', 'operator_address']
        // The query matches a transaction or block with some event naming the account there: only an event that names it marks.
        if (!parties.some(key => accountIn(reading, attributes.get(key) ?? '') === address)) continue
        mark(bondNodeOf(bondPosition(attributes.get('node_address'))) ?? '*', at)
      }
    }
    try {
      let transactions = 0
      reads: for (const [index, query] of queriesIn(txRange).entries()) {
        let tooMany = false
        const nextTx = newestFirst<IndexedTx>(async (page, perPage) => {
          const result = await bounded(() => config.chain.search(query, page, perPage))
          if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 || !Array.isArray(result.txs) || result.txs.length > perPage ||
              !result.txs.every(tx => Number.isSafeInteger(tx.height) && tx.height > lower && tx.height <= height)) throw new FundingSourcesUnavailableError()
          if (result.totalCount > maxTransactions) {
            tooMany = true
            return { total: 0, items: [] }
          }
          return { total: result.totalCount, items: result.txs }
        })
        for (let tx = await nextTx(); tx !== undefined; tx = await nextTx()) {
          await pace(reading)
          if (++transactions > maxTransactions) {
            tooMany = true
            break
          }
          if (tx.code !== 0) continue
          const cost = costOf(tx.events)
          if (cost.events > limits.readingEvents || cost.bytes > limits.readingBytes) {
            tooMany = true
            break
          }
          charge(reading, cost)
          marksIn(tx.events, tx.height)
        }
        // Review L3: the same key in blocks' own events (THORNode's EndBlock), each block read whole.
        const blockQuery = blockQueries[index]!
        const nextBlock = tooMany ? async () => undefined : newestFirst<number>(async (page, perPage) => {
          const result = await bounded(() => config.chain.blockSearch(blockQuery, page, perPage))
          if (!Number.isSafeInteger(result.totalCount) || result.totalCount < 0 || !Array.isArray(result.heights) || result.heights.length > perPage ||
              !result.heights.every(at => Number.isSafeInteger(at) && at > lower && at <= height)) throw new FundingSourcesUnavailableError()
          if (result.totalCount > maxTransactions) {
            tooMany = true
            return { total: 0, items: [] }
          }
          return { total: result.totalCount, items: result.heights }
        })
        for (let at = await nextBlock(); at !== undefined; at = await nextBlock()) {
          await pace(reading)
          if (++transactions > maxTransactions) {
            tooMany = true
            break
          }
          // Below the chain's first block the block's events are gone (the index still names it): every node from there on, never a guess.
          if (at < earliest) {
            mark('*', at)
            continue
          }
          const events = await bounded(() => config.chain.blockEvents(at))
          if (!Array.isArray(events)) throw new FundingSourcesUnavailableError()
          const cost = costOf(events)
          if (events.length > limits.blockEvents || cost.events > limits.readingEvents || cost.bytes > limits.readingBytes) {
            tooMany = true
            break
          }
          charge(reading, cost)
          marksIn(events, at)
        }
        if (tooMany) {
          mark('*', lower + 1)
          break reads
        }
      }
    } catch (error) {
      if (!(error instanceof FundingSourcesBudgetError && error.reading === reading)) throw error
      mark('*', lower + 1)
    } finally {
      release(reading)
    }
    if (nodes.size > MAX_BOND_MARK_NODES) {
      // Review L1: the earliest node marks stay; the rest fold into `*` from the earliest of them (or the `*` there was, if earlier).
      const named = [...nodes].filter(([node]) => node !== '*').sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      const kept = named.slice(0, MAX_BOND_MARK_NODES - 1)
      const folded = Math.min(nodes.get('*') ?? Number.MAX_SAFE_INTEGER, ...named.slice(MAX_BOND_MARK_NODES - 1).map(([, at]) => at))
      nodes.clear()
      for (const [node, at] of kept) nodes.set(node, at)
      nodes.set('*', folded)
    }
    return { from: continued ? Math.max(prior!.from, config.bondIndexFrom!) : start, nodes }
  }

  /** tcyClaimsFor on a reading of its own (its own budget, the process pool's share given back however it ends); its budget spent: 'unknown'. */
  const claimsOf = async (address: string, height: number): Promise<TcyClaim[] | 'unknown'> => {
    const reading = newReading()
    try {
      return await tcyClaimsFor(reading, address, height)
    } catch (error) {
      if (error instanceof FundingSourcesBudgetError && error.reading === reading) return 'unknown'
      throw error
    } finally {
      release(reading)
    }
  }

  /**
   * One height for everything, a couple of blocks behind the tip so that the transaction index has caught up with it; the index must reach it.
   * The one a check just read is reused for a few seconds (its follow-ups read at that height or below, and an index that reached a height keeps it).
   */
  let settled: { height: number; at: number } | undefined
  const settledHeight = async (): Promise<number> => {
    if (settled && clock() - settled.at < 3_000) return settled.height
    const chainHeight = await bounded(() => config.chain.height())
    if (!Number.isSafeInteger(chainHeight) || chainHeight < 1) throw new FundingSourcesUnavailableError()
    const height = Math.max(1, chainHeight - INDEX_SETTLE_BLOCKS)
    await assertIndexReach(height)
    settled = { height, at: clock() }
    return height
  }

  const shared = new Map<string, Promise<FundingReport>>()
  return {
    async recentCredits(address, denoms, options) {
      const found = account(address)
      if (!found || !denoms.length || typeof options?.visit !== 'function' ||
          (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 1))) throw new FundingSourcesUnavailableError()
      const settled = await settledHeight()
      const reading = newReading()
      try {
        return await recentCreditsFor(reading, found, denoms, settled, options)
      } finally {
        // Its share of the process pool is given back, however it ended.
        release(reading)
      }
    },
    async recentPayments(address, to, options) {
      const found = account(address)
      const payee = account(to)
      if (!found || !payee || !Number.isSafeInteger(options?.before) || options.before < 1 || !Number.isSafeInteger(options.limit) || options.limit < 1) {
        throw new FundingSourcesUnavailableError()
      }
      const settled = await settledHeight()
      const reading = newReading()
      try {
        return await recentPaymentsFor(reading, found, payee, settled, options)
      } finally {
        release(reading)
      }
    },
    async securedExits(subwallet, options) {
      const found = account(subwallet)
      if (!found || !Number.isSafeInteger(options?.height) || options.height < 1) throw new FundingSourcesUnavailableError()
      // Never above what the index is proven to hold (a reading's own height is at or below it).
      const height = Math.min(options.height, await settledHeight())
      const reading = newReading()
      try {
        return await securedExitsFor(reading, found, height)
      } finally {
        release(reading)
      }
    },
    sources(subwallet) {
      const address = account(subwallet)
      if (!address) return Promise.reject(new FundingSourcesUnavailableError())
      const running = shared.get(address)
      if (running) return running
      const reading = collect(address).finally(() => { shared.delete(address) })
      shared.set(address, reading)
      return reading
    },
    knownRoot: (root, height) => bounded(() => config.chain.knownRoot(root, height)),
    async isSubwallet(address) {
      const thor = account(address)
      return thor !== undefined && isSubwallet(newReading(), thor)
    },
    retained(subwallet) {
      const address = account(subwallet)
      const ledger = address === undefined ? undefined : checkpointOf(address)
      return ledger === undefined ? undefined : retainedOf(ledger)
    },
    checkpoint(subwallet) {
      const address = account(subwallet)
      const ledger = address === undefined ? undefined : checkpointOf(address)
      return ledger === undefined ? undefined : { height: ledger.height }
    },
  }
}

/** HTTPS; plain HTTP to this host only with REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP=true (endpoints.ts). */
export const parseMidgardUrl = (value: string | undefined, allowLoopbackHttp = false): string =>
  parseProducerUrl(value, 'REDACTED_SCREENING_MIDGARD_URL', { allowLoopbackHttp }).url.toString().replace(/\/+$/, '')

const MAX_MIDGARD_BODY = 4_000_000
/** The largest answer the tracing RPC may send (a page of transactions, a block's results): larger is a history too long. */
export const MAX_TRACING_ANSWER_BYTES = 32 * 1_048_576

/** A producer's answer larger than its cap: a history too long to read (history_too_long). */
export class FundingSourcesAnswerTooLargeError extends FundingSourcesTooManyError {
  constructor() {
    super()
    this.name = 'FundingSourcesAnswerTooLargeError'
  }
}

/**
 * A response body read up to `maxBytes`, checked while it streams in (and
 * against its Content-Length first): an oversized answer is never buffered
 * whole before it is refused (audit: bodies were read in full, then measured).
 */
export const readBoundedBody = async (response: Response, maxBytes: number, tooLarge: () => Error): Promise<string> => {
  const announced = Number(response.headers.get('content-length'))
  if (Number.isFinite(announced) && announced > maxBytes) {
    await response.body?.cancel().catch(() => undefined)
    throw tooLarge()
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw tooLarge()
    }
    chunks.push(value)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
}

type RpcRequest = Parameters<RpcClient['execute']>[0]
type RpcSuccess = Awaited<ReturnType<RpcClient['execute']>>

/**
 * The tracing RPC's JSON-RPC transport with a size cap on every answer and a
 * timeout (cosmjs reads every answer whole with res.json(), bounded by time
 * only: audit). Errors keep cosmjs' wording (`Bad status on response: …`).
 */
export const cappedRpcClient = (url: string, options: { maxBytes: number; timeoutMs: number; fetchImpl?: typeof fetch }): RpcClient => {
  const fetchImpl = options.fetchImpl ?? fetch
  return {
    disconnect: () => undefined,
    execute: async (request: RpcRequest): Promise<RpcSuccess> => {
      const response = await fetchImpl(url, {
        method: 'POST', body: JSON.stringify(request), headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(options.timeoutMs),
      })
      if (response.status >= 400) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`Bad status on response: ${response.status}`)
      }
      const answer = JSON.parse(await readBoundedBody(response, options.maxBytes, () => new FundingSourcesAnswerTooLargeError())) as
        { jsonrpc?: unknown; id?: unknown; result?: unknown; error?: unknown } | null
      if (!answer || typeof answer !== 'object' || answer.jsonrpc !== '2.0') throw new Error('Invalid JSON-RPC answer')
      if (answer.error !== undefined) throw new Error(JSON.stringify(answer.error))
      if (answer.id !== request.id || !('result' in answer)) throw new Error('Invalid JSON-RPC answer')
      return answer as RpcSuccess
    },
  }
}

/** connectComet over the capped transport: the same version detection (CometBFT 0.38, 0.37, else 0.34). */
export const connectCappedComet = async (url: string, options: { maxBytes: number; timeoutMs: number }): Promise<CometClient> => {
  const rpc = cappedRpcClient(url, options)
  const probe = Tendermint37Client.create(rpc)
  const version = (await probe.status()).nodeInfo.version
  if (version.startsWith('0.37.')) return probe
  if (version.startsWith('0.38.') || version.startsWith('1.0.')) return Comet38Client.create(rpc)
  return Tendermint34Client.create(rpc)
}

const parseMidgardTransfer = (value: unknown): MidgardTransfer => {
  const item = value as Partial<MidgardTransfer> | null
  if (!item || typeof item.address !== 'string' || !Array.isArray(item.coins)) throw new FundingSourcesUnavailableError()
  const coins = item.coins.map(coin => {
    const entry = coin as { asset?: unknown; amount?: unknown } | null
    if (!entry || typeof entry.asset !== 'string' || typeof entry.amount !== 'string') throw new FundingSourcesUnavailableError()
    return { asset: entry.asset, amount: entry.amount }
  })
  const height = item.height === undefined || item.height === null ? null : String(item.height)
  return { address: item.address, coins, height, ...(typeof item.txID === 'string' && item.txID ? { txID: item.txID } : {}) }
}

/** Midgard's `/v2/health` and `/v2/actions` (read-only, no credentials). */
export const createMidgardClient = (config: {
  url: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP. */
  allowLoopbackHttp?: boolean
}): FundingMidgard => {
  const base = parseMidgardUrl(config.url, config.allowLoopbackHttp === true)
  const timeoutMs = config.timeoutMs ?? 8_000
  const fetchImpl = config.fetchImpl ?? fetch
  const getJson = async (path: string): Promise<Record<string, unknown>> => {
    const response = await fetchImpl(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new FundingSourcesUnavailableError()
    }
    // Checked while it streams in, never after the whole body was read (audit).
    const body = await readBoundedBody(response, MAX_MIDGARD_BODY, () => new FundingSourcesUnavailableError())
    const parsed = JSON.parse(body) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new FundingSourcesUnavailableError()
    return parsed as Record<string, unknown>
  }
  return {
    async height() {
      const health = await getJson('/v2/health')
      if (health.inSync !== true) return undefined
      const height = Number((health.lastAggregated as { height?: unknown } | undefined)?.height)
      if (!Number.isSafeInteger(height) || height < 1) throw new FundingSourcesUnavailableError()
      return height
    },
    async actions(address, nextPageToken) {
      const query = new URLSearchParams({ address, limit: '50' })
      if (nextPageToken) query.set('nextPageToken', nextPageToken)
      const body = await getJson(`/v2/actions?${query.toString()}`)
      if (!Array.isArray(body.actions)) throw new FundingSourcesUnavailableError()
      const actions = body.actions.map((value: unknown): MidgardAction => {
        const action = value as Record<string, unknown> | null
        if (!action || typeof action.type !== 'string' || typeof action.status !== 'string' ||
            !Array.isArray(action.in) || !Array.isArray(action.out) || !/^\d{1,20}$/.test(String(action.height))) {
          throw new FundingSourcesUnavailableError()
        }
        return {
          height: String(action.height), type: action.type, status: action.status,
          in: action.in.map(parseMidgardTransfer), out: action.out.map(parseMidgardTransfer),
          ...(action.metadata && typeof action.metadata === 'object' ? { metadata: action.metadata as Record<string, unknown> } : {}),
        }
      })
      const token = (body.meta as { nextPageToken?: unknown } | undefined)?.nextPageToken
      return { actions, ...(typeof token === 'string' && token ? { nextPageToken: token } : {}) }
    },
    async depths(pool, at) {
      if (!/^[A-Z0-9]{1,12}\.[A-Z0-9._-]{1,150}$/.test(pool) || !Number.isSafeInteger(at) || at < 1) return undefined
      // The last two hourly intervals (each with the depths at its end): the hour of the block and the one before it.
      const body = await getJson(`/v2/history/depths/${encodeURIComponent(pool)}?interval=hour&count=2&to=${at}`)
      if (!Array.isArray(body.intervals) || body.intervals.length === 0) return undefined
      const samples: Array<{ assetDepth: bigint; runeDepth: bigint }> = []
      for (const item of body.intervals.slice(-2) as Array<Record<string, unknown> | null>) {
        const asset = item?.assetDepth
        const rune = item?.runeDepth
        if (typeof asset !== 'string' || typeof rune !== 'string' || !/^\d{1,30}$/.test(asset) || !/^\d{1,30}$/.test(rune)) return undefined
        samples.push({ assetDepth: BigInt(asset), runeDepth: BigInt(rune) })
      }
      return samples
    },
  }
}

/**
 * The THORChain pool of a bank denomination, as THORNode names its native denominations (`common.Asset.Native`, 3.20.3): a secured
 * asset (`btc-btc` is `BTC.BTC`, `eth-usdc-0x…` is `ETH.USDC-0X…`), a plain native token (`tcy` is `THOR.TCY`), RUJI (`x/ruji` is
 * `THOR.RUJI`) and the other THORChain-native tokens (`thor.kuji` is `THOR.KUJI`, `thor.lqdy` is `THOR.LQDY`). K-N5: before, `x/ruji`
 * and `thor.*` named no pool, so every trade of own money with them was unpriced and waited. A denomination maps to its pool whether
 * or not the pool exists: one THORChain does not list is no price, and what it would have priced is foreign, as before. Undefined
 * for RUNE and for every other `x/…` denomination (a token anyone can create names no THORChain asset).
 */
export const poolOfDenom = (denom: string): string | undefined => {
  if (isSecuredDenom(denom)) {
    const dash = denom.indexOf('-')
    return `${denom.slice(0, dash).toUpperCase()}.${denom.slice(dash + 1).toUpperCase()}`
  }
  // Errata E-98: a synth's bank coin (`btc/btc`, THORNode's `Native()` of `BTC/BTC`) is priced by its pool (`BTC.BTC`). `x/…` is a
  // token factory's denomination and `thor/…` no synth (THORNode has none of its own chain).
  const synth = isSynthDenom(denom)
  if (synth) return `${synth.chain}.${synth.symbol}`
  if (denom === 'x/ruji') return 'THOR.RUJI'
  const native = /^thor\.([a-z0-9]{2,20})$/.exec(denom)
  if (native) return `THOR.${native[1].toUpperCase()}`
  return denom !== 'rune' && /^[a-z0-9]{2,20}$/.test(denom) ? `THOR.${denom.toUpperCase()}` : undefined
}

/** Hours of pool depths and block times a price reference remembers. */
const PRICE_CACHE_SIZE = 2_048

/**
 * The shallowest pool the reference price takes: any pool with RUNE on its RUNE side (one unit of THORChain's 8 decimals), in
 * each of the two samples. Owner's decision of 2026-11-10 ("no limit"): until then a pool needed 100,000 RUNE, and the output
 * of a swap in a smaller pool (ETH.AAVE and 12 more of the 36 on that day) never returned as own money. What this gives up: a
 * price is only as hard to move as its pool is deep, so in a small pool the two samples can be held off the market for an hour
 * at the cost of what arbitrage takes, and value a third party moved through that pool then counts as the account's own. A
 * pool with an empty side is no price, and what it would have priced is foreign.
 */
export const MIN_POOL_RUNE_DEPTH = 1n

/**
 * The reference price of own-funds returns (ownFunds.ts): THORChain pool prices from Midgard's depth history, RUNE per base
 * unit of the asset, RUNE itself 1. The block's time (the chain's block time) picks the hour; the price is the range of two
 * adjacent hourly samples (the depths at the end of the block's hour and of the hour before), the accounting takes the worse
 * end for the sub-wallet's own value. A denomination without a pool, a pool Midgard does not know, one with fewer than two
 * samples or with no RUNE (MIN_POOL_RUNE_DEPTH) in either, or any failure, is no price (never a refusal of a reading):
 * what it would have priced is then foreign.
 */
export const createPoolPrices = (config: {
  chain: Pick<FundingChain, 'blockTime'>
  midgard: Pick<FundingMidgard, 'depths'>
}): PriceReference | undefined => {
  const { blockTime, depths } = { blockTime: config.chain.blockTime?.bind(config.chain), depths: config.midgard.depths?.bind(config.midgard) }
  if (!blockTime || !depths) return undefined
  const times = new Map<number, number>()
  const prices = new Map<string, PriceRange>()
  const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
    if (map.size >= PRICE_CACHE_SIZE) map.clear()
    map.set(key, value)
  }
  return {
    async runePrice(denom, height) {
      if (denom === 'rune') return { low: { num: 1n, den: 1n }, high: { num: 1n, den: 1n } }
      const pool = poolOfDenom(denom)
      if (!pool || !Number.isSafeInteger(height) || height < 1) return undefined
      try {
        let time = times.get(height)
        if (time === undefined) {
          time = await blockTime(height)
          if (!Number.isSafeInteger(time) || time < 1) return undefined
          remember(times, height, time)
        }
        const key = `${pool}:${Math.floor(time / 3_600)}`
        const known = prices.get(key)
        if (known) return known
        const samples = await depths(pool, time)
        if (!samples || samples.length < 2) return undefined
        let low: Rational | undefined
        let high: Rational | undefined
        for (const sample of samples.slice(-2)) {
          if (sample.assetDepth <= 0n || sample.runeDepth < MIN_POOL_RUNE_DEPTH) return undefined
          const price = { num: sample.runeDepth, den: sample.assetDepth }
          if (!low || price.num * low.den < low.num * price.den) low = price
          if (!high || price.num * high.den > high.num * price.den) high = price
        }
        const range = { low: low!, high: high! }
        remember(prices, key, range)
        return range
      } catch (_error) {
        return undefined
      }
    },
    // FINAL-REVIEW2-FIX node: a denomination a pool names has a market; Midgard knows nothing of FIN's (withFinFallback asks FIN for the rest).
    async noMarket(denom) {
      return denom === 'rune' || poolOfDenom(denom) !== undefined ? false : undefined
    },
  }
}

/** The chain side over one CometBFT RPC (it must index `transfer.*`, `instantiate._contract_address` and `tx.height`). */
export const createFundingChain = async (config: {
  rpc: string
  proxyContract: string
  timeoutMs?: number
  /** Largest answer accepted (MAX_TRACING_ANSWER_BYTES; tests lower it). */
  maxAnswerBytes?: number
  /**
   * The network this RPC must serve (a third party's, REDACTED_NODE_INDEX=providers): its status naming another one is unavailable,
   * on every height it reports. The operator's own RPC is not asked.
   */
  chainId?: string
}): Promise<FundingChain> => {
  // Every answer is size-capped as it streams in, and timed out (the transport's own bound).
  const comet = await connectCappedComet(config.rpc, {
    maxBytes: config.maxAnswerBytes ?? MAX_TRACING_ANSWER_BYTES, timeoutMs: (config.timeoutMs ?? 8_000) + 2_000,
  })
  const queries = QueryClient.withExtensions(comet, setupWasmExtension)
  const codeChecksumsById = new Map<bigint, string>()
  /** The checksum the chain records for a code id, kept (a code id never changes what it holds); a failed read throws. */
  const checksumOfCodeId = async (codeId: bigint): Promise<string> => {
    let checksum = codeChecksumsById.get(codeId)
    if (checksum === undefined) {
      const code = await queries.wasm.getCode(Number(codeId))
      checksum = code.codeInfo?.dataHash?.length ? toHex(code.codeInfo.dataHash) : undefined
      if (checksum === undefined || !/^[0-9a-f]{64}$/.test(checksum)) throw new FundingSourcesUnavailableError()
      if (codeChecksumsById.size >= 4_096) codeChecksumsById.clear()
      codeChecksumsById.set(codeId, checksum)
    }
    return checksum
  }
  return {
    async height() {
      const status = await comet.status()
      if (config.chainId !== undefined && status.nodeInfo.network !== config.chainId) {
        throw new FundingSourcesUnavailableError('The tracing RPC serves another network', 'read')
      }
      return status.syncInfo.latestBlockHeight
    },
    async earliestHeight() {
      const status = await comet.status()
      if (config.chainId !== undefined && status.nodeInfo.network !== config.chainId) {
        throw new FundingSourcesUnavailableError('The tracing RPC serves another network', 'read')
      }
      return status.syncInfo.earliestBlockHeight
    },
    async tcyStake(address, height) {
      let response
      try {
        response = await queries.queryAbci(THORNODE_TCY_STAKER_PATH, encodeTcyStakerRequest(address, height), height)
      } catch (error) {
        if (isNoTcyStaker(error)) return 0n
        throw error
      }
      if (response.height !== undefined && response.height !== height) throw new FundingSourcesUnavailableError()
      return decodeTcyStakerResponse(response.value, address)
    },
    async blockTxCount(height) {
      const response = await comet.block(height)
      if (response.block.header.height !== height) throw new FundingSourcesUnavailableError()
      return response.block.txs.length
    },
    async balances(address, height) {
      const balances = new Map<string, bigint>()
      let key: Uint8Array = new Uint8Array()
      // Up to 1,000 denominations (five pages): a balance is never read in part.
      for (let page = 0; page < 5; page++) {
        const request = QueryAllBalancesRequest.encode(QueryAllBalancesRequest.fromPartial({
          address, pagination: { limit: 200n, countTotal: false, reverse: false, offset: 0n, key },
        })).finish()
        const response = await queries.queryAbci('/cosmos.bank.v1beta1.Query/AllBalances', request, height)
        if (response.height !== undefined && response.height !== height) throw new FundingSourcesUnavailableError()
        const decoded = QueryAllBalancesResponse.decode(response.value)
        for (const coin of decoded.balances) {
          if (!/^\d{1,78}$/.test(coin.amount)) throw new FundingSourcesUnavailableError()
          balances.set(coin.denom, BigInt(coin.amount))
        }
        if (!decoded.pagination?.nextKey?.length) return balances
        key = decoded.pagination.nextKey
      }
      throw new FundingSourcesTooManyError()
    },
    async search(query, page, perPage) {
      const response = await comet.txSearch({ query, page, per_page: perPage, order_by: 'asc' })
      return {
        totalCount: response.totalCount,
        txs: response.txs.map(tx => ({
          height: tx.height, index: tx.index, hash: toHex(tx.hash).toUpperCase(), code: tx.result.code,
          events: tx.result.events as readonly TxEvent[],
        })),
      }
    },
    async blockSearch(query, page, perPage) {
      const response = await comet.blockSearch({ query, page, per_page: perPage, order_by: 'asc' })
      return { totalCount: response.totalCount, heights: response.blocks.map(block => block.block.header.height) }
    },
    async blockEvents(height) {
      const results = await comet.blockResults(height) as unknown as {
        height: number
        finalizeBlockEvents?: readonly TxEvent[]
        beginBlockEvents?: readonly TxEvent[]
        endBlockEvents?: readonly TxEvent[]
      }
      if (results.height !== height) throw new FundingSourcesUnavailableError()
      if (results.finalizeBlockEvents) return results.finalizeBlockEvents
      // CometBFT 0.37 and older: BeginBlock then EndBlock (marked, as 0.38's events are).
      const mark = (events: readonly TxEvent[] | undefined, mode: string) => (events ?? []).map(event =>
        ({ type: event.type, attributes: [...event.attributes, { key: 'mode', value: mode }] }))
      return [...mark(results.beginBlockEvents, 'BeginBlock'), ...mark(results.endBlockEvents, 'EndBlock')]
    },
    async blockTime(height) {
      const response = await comet.block(height)
      if (response.block.header.height !== height) throw new FundingSourcesUnavailableError()
      return Math.floor(response.block.header.time.getTime() / 1_000)
    },
    async contractCreator(address) {
      try {
        const response = await queries.wasm.getContractInfo(address)
        return response.contractInfo?.creator || undefined
      } catch (_error) {
        return undefined
      }
    },
    async contractCreationHeight(address) {
      // A read that fails throws, as the code's does: a contract whose creation could not be read is never taken for one the index covers.
      const response = await queries.wasm.getContractInfo(address)
      const created = response.contractInfo?.created?.blockHeight
      return created === undefined ? undefined : Number(created)
    },
    async contractCode(address) {
      // A read that fails throws (unlike the creator's): a contract whose code could not be read is never taken for none.
      const response = await queries.wasm.getContractInfo(address)
      const codeId = response.contractInfo?.codeId
      if (codeId === undefined) return undefined
      return checksumOfCodeId(codeId)
    },
    async codeChecksum(codeId) {
      if (!/^[1-9]\d{0,19}$/.test(codeId)) throw new FundingSourcesUnavailableError()
      return checksumOfCodeId(BigInt(codeId))
    },
    async contractRecord(address, height) {
      // FU-REVIEW4 H1: the contract's creator, admin and code history at `height`, each answer for that height (a node that no longer
      // holds it fails the read: the reading is then unavailable, never judged by another height's record).
      const at = async (path: string, request: Uint8Array) => {
        const response = await queries.queryAbci(path, request, height)
        if (response.height !== undefined && response.height !== height) throw new FundingSourcesUnavailableError()
        return response.value
      }
      const info = QueryContractInfoResponse.decode(await at('/cosmwasm.wasm.v1.Query/ContractInfo',
        QueryContractInfoRequest.encode(QueryContractInfoRequest.fromPartial({ address })).finish())).contractInfo
      if (!info) return undefined
      if (!info.creator) throw new FundingSourcesUnavailableError()
      const recordOf = (codes: Array<{ codeId: string; height: number }>, complete: boolean): ContractRecord =>
        ({ creator: info.creator, ...(info.admin ? { admin: info.admin } : {}), codes, complete, height })
      const codes: Array<{ codeId: string; height: number }> = []
      let key: Uint8Array = new Uint8Array()
      for (;;) {
        const decoded = QueryContractHistoryResponse.decode(await at('/cosmwasm.wasm.v1.Query/ContractHistory',
          QueryContractHistoryRequest.encode(QueryContractHistoryRequest.fromPartial({
            address, pagination: { key, limit: 100n, offset: 0n, countTotal: false, reverse: false },
          })).finish()))
        for (const entry of decoded.entries) {
          const blockHeight = entry.updated?.blockHeight ?? 0n
          if (entry.codeId < 1n || blockHeight < 0n || blockHeight > BigInt(height)) throw new FundingSourcesUnavailableError()
          codes.push({ codeId: String(entry.codeId), height: Number(blockHeight) })
        }
        // A history longer than the node reads is never self-only (and costs no more reads).
        if (codes.length > MAX_CONTRACT_HISTORY) return recordOf(codes.slice(0, MAX_CONTRACT_HISTORY), false)
        const next = decoded.pagination?.nextKey
        if (!next?.length || decoded.entries.length === 0) break
        if (codes.length === MAX_CONTRACT_HISTORY) return recordOf(codes, false)
        key = next
      }
      // The history ends with the code the contract runs: anything else is no record of this contract.
      if (codes.length === 0 || codes[codes.length - 1].codeId !== String(info.codeId)) throw new FundingSourcesUnavailableError()
      return recordOf(codes, true)
    },
    async isSubwallet(address) {
      // `is_subwallet` of the K proxy, `account` of the HOPS Strict proxy (proxyDialect.ts).
      const registered = proxyDialect().accountRegistered(await queries.wasm.queryContractSmart(config.proxyContract, proxyDialect().accountQuery(address)))
      if (registered === undefined) throw new FundingSourcesUnavailableError()
      return registered
    },
    async knownRoot(root, height) {
      // At the reading height: the state the rest of the reading saw.
      const request = QuerySmartContractStateRequest.encode(QuerySmartContractStateRequest.fromPartial({
        address: config.proxyContract, queryData: toUtf8(JSON.stringify({ is_known_root: { root } })),
      })).finish()
      const response = await queries.queryAbci('/cosmwasm.wasm.v1.Query/SmartContractState', request, height)
      if (response.height !== undefined && response.height !== height) throw new FundingSourcesUnavailableError()
      const answer = JSON.parse(fromUtf8(QuerySmartContractStateResponse.decode(response.value).data)) as { known?: unknown }
      if (typeof answer?.known !== 'boolean') throw new FundingSourcesUnavailableError()
      return answer.known
    },
  }
}

export const createFundingSourceReader = async (config: {
  rpc: string
  proxyContract: string
  addressPrefix?: string
  midgardUrl?: string
  midgardAllowLoopbackHttp?: boolean
  maxTransactions?: number
  maxSubwallets?: number
  maxActions?: number
  midgardMaxLagBlocks?: number
  timeoutMs?: number
  /** The contracts where users choose the price (userPriced.ts); the list of the release unless given. */
  userPriced?: UserPricedContracts
  /** FINAL-GAP KI-N1: the prices of tokens Midgard has no pool for (FIN's books, thornodePrices.ts withFinFallback). */
  finFallback?: PriceReference
}): Promise<FundingSourceReader> => {
  const chain = await createFundingChain(config)
  const midgard = config.midgardUrl
    ? createMidgardClient({ url: config.midgardUrl, timeoutMs: config.timeoutMs, allowLoopbackHttp: config.midgardAllowLoopbackHttp }) : undefined
  const reader = fundingSourceReader({ ...config, chain, ...(midgard ? { midgard } : {}) })
  // Own-funds returns price a contract's payout in another denomination against THORChain's pools (Midgard's depth history at the block's time).
  const pools = midgard ? createPoolPrices({ chain, midgard }) : undefined
  const prices = pools && config.finFallback ? withFinFallback(pools, config.finFallback) : pools
  return prices ? { ...reader, prices } : reader
}

/**
 * FINAL-GAP KI-N1 (K/v2 nodes with Midgard): Midgard's pool prices first; a token they do not price (no THORChain pool) by FIN's books
 * over the tracing RPC (`fin`: thornodePrices.ts createThornodePrices with `finOnly`, which never answers for a token with a pool in its samples).
 */
export const withFinFallback = (primary: PriceReference, fin: PriceReference): PriceReference => ({
  // FINAL-REVIEW2-FIX node: a denomination no pool names is FIN's to answer, from FIN's own recordings (K-N3: no lookup then); before, a
  // Midgard primary without recordings made every such price a lookup.
  recorded: (denom: string, height: number) =>
    (denom === 'rune' || poolOfDenom(denom) !== undefined ? primary.recorded?.(denom, height) : fin.recorded?.(denom, height)) === true,
  async runePrice(denom, height) {
    return (await primary.runePrice(denom, height)) ?? fin.runePrice(denom, height)
  },
  // FINAL-REVIEW2-FIX node: a pool names it (a market), or FIN's answer as it knows it; the pools' side cannot see FIN's books.
  async noMarket(denom, height) {
    if (denom === 'rune' || poolOfDenom(denom) !== undefined) return false
    return fin.noMarket ? fin.noMarket(denom, height).catch(() => undefined) : undefined
  },
  async finPair(contract, height) {
    return fin.finPair ? fin.finPair(contract, height).catch(() => false) : false
  },
})
