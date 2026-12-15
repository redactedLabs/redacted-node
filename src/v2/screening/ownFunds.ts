import {
  bondNodeOf, FlowCoin, FlowEvent, FlowTransfer, FundingFlow, PayoutSender, poolOfDenom, PriceRange, PriceReference, Rational, ReturnLeaf, unexplainedPayoutId,
} from './fundingSources'
import { HoldBackResult } from './holdBack'

/**
 * Own-funds returns (the K contract's decision D12: `own_funds.rs`, and
 * `docs/relayer-nodes.md`, "Own-funds returns" and node duty 11). A return of
 * a Spending account's own money into the Reserve skips the admission window
 * when an active node attests it; only money someone else sent waits like a
 * deposit. A node attests a coin when its complete, settled reading of the
 * sub-wallet's history (fundingSources.ts: from its creation to the reading
 * height, every credit attributed) shows that the coin is at most the
 * sub-wallet's own value in that denomination.
 *
 * Own value, per denomination (owner's decision of 2026-09-29: no taint). The
 * reading is replayed in chain order and every unit of the balance is either
 * own or foreign:
 *
 * - A credit adds to own or to foreign by whose it is (`creditOwner`, below).
 *   One outside credit, however small, is foreign value in that denomination
 *   and nothing else: it no longer refuses the account.
 * - Value held back (holdBack.ts: a flagged or unscreenable source, a
 *   conversion of held-back value) is foreign by definition, also when the
 *   credit itself would be the sub-wallet's own.
 * - A debit consumes own value first, capped at the own balance, and the rest
 *   from foreign. That is conservative for the balance that remains (the own
 *   part is the smallest it can be) and gives no laundering path: a payout of
 *   a product or of THORChain only ever becomes own through what the account
 *   itself put in as own.
 * - What may be attested of a coin is its own value at the reading height, at
 *   most what is shieldable (a return that is not shieldable cannot be relayed
 *   at all). While a swap of the sub-wallet is still running, the coins it may
 *   yet take are not attested (K-N1: only those; every other coin is): its
 *   secured assets are taken from the balance later, at the swap queue's pace.
 *   The endpoints answer that transiently (`503 swap_in_progress`, nodeApi.ts,
 *   hops attest.ts), and so does a relay carrying an attestation when a swap
 *   started since it was signed (relayScreening.ts): never a refusal of the funds.
 *
 * The sub-wallet's own credits, from the flow:
 *
 * - The Reserve's own payouts, which are checked value (they were screened when they
 *   entered the Reserve): its funding of it, a Reserve payout in the proxy's
 *   `transfer_to_subwallet` (its `reserve_transfer` with `action_kind` 2; fundingSources.ts
 *   marks it `funding`), and a withdrawal to the sub-wallet's address (`action_kind` 1, anyone's
 *   Reserve note, whoever holds it: a payment between Redacted users, owner's decision of
 *   2026-09-30; marked `withdrawal`). The refund of a rejected return, and any other Reserve
 *   payout, is not. While the contract is in incident mode or its deposits are paused,
 *   everything waits as before (the contract decides that, not the node).
 * - A THORChain payout of its own action (its swap, refund or withdrawal): only
 *   when THORNode's own record of the inbound it answers shows that the inbound
 *   was the sub-wallet's action (the record's `from` is the sub-wallet), and
 *   then only up to that inbound's own input: what the sub-wallet paid in the
 *   inbound's transaction (the bank debit of its hash) or, for secured assets,
 *   which the swap queue takes in EndBlock (a debit of no transaction of the
 *   inbound's), the coins the record names, taken from the queue's debits of
 *   that denomination (a record that names less than was debited links only what
 *   it names: the rest of the payout waits; a done streaming swap's record names
 *   all its sub-swaps took, OMK row 11a, fundingSources.ts `chainPayoutRecords`). The
 *   same denomination one for one; another at the
 *   market price (below), the input at its lower price and what is received at
 *   its higher, and in the proportion of the input that was own; and up to 1 %
 *   of the value returned as tolerance for the error of hourly prices, the
 *   action's own (K-N4: it renews with every action). A payout that answers no inbound of the
 *   sub-wallet's that was paid for is foreign: a record that names none, an input
 *   no debit backs, a withdrawal of a position someone else funded beyond
 *   the dust that started it. The payouts of one inbound draw on the same
 *   input, so it is never counted twice.
 * - REVIEW-node M3: a THORChain payout of its own action out of a THORChain position of its own: an LP withdraw (`lp:POOL`), a RUNEPool
 *   withdrawal (`runepool`) and a TCY unstake (`tcy`), as THORNode's own events name the position (fundingSources.ts
 *   `isThorchainPosition`). What the sub-wallet put into the position (its debit into THORChain that the transaction's `add_liquidity` or
 *   `pending_liquidity`, `rune_pool_deposit` or `tcy_stake` names; no inbound's input then, so never counted twice) is kept per position,
 *   own value first, as a contribution; such a payout draws first on its own request's input (the dust that started it) and then on that
 *   contribution, by the capped rule of contract payouts below: the same denomination one for one, another at the market price, plus the
 *   5 % tolerance from the one budget. So the account's own principal comes back own; what a third party put into the same position (an
 *   asset side staged for it, a claim staked for it) stays foreign beyond the yield allowance (next).
 * - Owner's decision of 2026-12-06: bond positions. A node bond of the account's own is a position as well, `bond:<node>` (the node's
 *   thor1 address; fundingSources.ts `bondPosition`): put in only by the account's own BOND (THORNode's `bond` event of type `bond_paid`
 *   in its own transaction, naming the account as the bond's provider and as the transaction's sender; the amount THORNode bonded, its
 *   debit into the bond module as own or foreign; a bond THORNode took a cost from, a refused one, and anyone else's BOND for it add
 *   nothing), and paid out by THORNode's `bond_returned` to the account together with the bond module's credit in the same place: in
 *   the transaction that asked for it (the event's id is its own: the account's UNBOND, its LEAVE as the node's operator, the operator's
 *   UNBOND of the account's bond), or in a block's end (THORNode's clean-up of a bond of 1 RUNE or less) only where nothing else can be
 *   meant (an empty id, and no `bond_reward` of the same node there, which marks the operator's fee). It draws on the contribution by
 *   the capped rule of RUNEPool (the 5 % tolerance from the one budget, then the yield allowance, so the bond's rewards come back own at
 *   that rate). A credit of the bond module that no such event names is foreign. A bond's own claim
 *   holds only while nothing else could have touched it: the reading must hold every rebond and operator rotation that named the account
 *   (FundingFlow.bondMarks, from the node's transaction index, `bondIndexFrom`) from before its first own BOND at that node on, and a
 *   rebond into or out of the account at that node, or a rotation of that node's operator it signed or was named in, at or before the
 *   payout makes every payout of that bond from then on foreign, for good (a full exit and a new BOND does not clear it: the safe choice,
 *   so a stake moved in by someone else, or moved out and in again, can never be drawn on as the account's own principal). A mark whose
 *   node cannot be read, or more than the reading can read, marks every node. Review H1: an own BOND that made THORNode create the node
 *   (`new_node` in its transaction: the account its operator; THORNode credits that RUNE to the provider record an earlier node of that
 *   address may have left behind, and may not credit the account; the node marks it either way) puts nothing in (FlowTransfer debit `newNode`, no position) and marks that node
 *   for good from its block (`operated`), however complete the index is. THORNode takes a BOND from a non-provider only from the node's
 *   operator or for a node it creates, and the only other way to become the operator, a rotation, is a mark. A slash lowers what comes back, never the contribution, so
 *   nobody can refill a slashed bond and draw on what the account once put in: only the account's own BOND refills it, and a rebond into
 *   it ends its own claim.
 * - BL-N02, OMK rows 5, 6, 9, 14 (owner's rule: own money coming back after the person's own action never waits): the yield of an own
 *   position. Each position (a THORChain LP or RUNEPool position, a capped contract) accrues a yield allowance on the own value held in
 *   it, YIELD_ALLOWANCE_BPS_PER_YEAR (25 % a year) for the blocks it is held, in the position's own units. A payout beyond the principal,
 *   a price move's market value (the capped rule) and the 5 % tolerance draws on it, the same denomination one for one and another at
 *   the market price, and is own until it is used up: LP fees and pool yield, BOW fees, liquid staking gains, an index's gain, interest,
 *   rewards. It is bounded by own principal and time, so value a third party pushes into a position the account dominates (a donation
 *   to a small pool, a rigged trade against a BOW pool) is own at that rate at most, never in full. THORNode's TCY rewards
 *   (`tcy_distribution`: every staker's share of the tcy_stake module's RUNE by its stake, which no third party can aim at one staker) are
 *   own in the proportion of the account's TCY stake that is its own. REVIEW2-node L1: the stake is everything put in, own or not, and
 *   every claim THORNode staked for the account (`tcy_claim`, which anyone with a claim can name it for, no debit of its own;
 *   fundingSources.ts FundingFlow.tcyClaims); a reading that could not read the claims whole counts no reward own.
 * - OMK rows 5, 6, 9: a receipt. What a contract pays for an own deposit and does not count as own (a BOW share, a liquid staking token,
 *   an index token, whose price nothing proves; fundingSources.ts binds the `denom` module's mint to the contract that minted it) stays
 *   foreign in the balance, but sent back to that contract it is the account's own claim: the message's own proportion counts it, so a
 *   redemption at a moved price draws on what the account put in at the market price (the capped rule). It adds nothing of its own.
 *   Since FINISH-FIX P2 a receipt minted in the account's own call that paid the minting contract is own by the same-action rule (below),
 *   so this covers only what that rule leaves.
 * - The owner's same-action rule (FINISH-FIX P1/P2 of 2026-11-30: own money coming back after the person's own action never waits, and new
 *   money is never counted own, whatever it is converted into), in the made-units model of docs/ownfunds-made-units.md. The credits of one
 *   contract to the account in one message of its own (a message it paid into, or its own `call_subwallet` ran it, nobody else's value in
 *   it) are settled together after the message's debits into that contract before them (C1, `settle`), so the order of the bank sends
 *   inside the message makes no difference; a plan of several calls is one message, and a contract it paid nothing is read as when called
 *   alone (an own call, no receipt, no message share; round 3 B, round 5 M). Each step takes only what the steps before it left. (1) Made
 *   units parked at the contract come back one for one; in an action, made units of other contracts carried in come back next, as their
 *   maker's (round 2, F4). (2) (a) A refund of the message's own lot of a coin it paid (of a coin no market prices only where the message
 *   paid nothing else), and (b) a coin the rule does not make there, one for one from the ordinary lots. (3) The rule: a coin no market
 *   prices (`noMarketDenom`, and the price reference says so from full reads, `PriceReference.noMarket`; a miss, a cut read and the lookup
 *   bound are no such answer) that the contract the account called and paid own value in the message minted for it (`minted`,
 *   fundingSources.ts `receiptMinter`; any app) or that one of FIN's pairs of Rujira's own paid (`finPair`), or a claim of a fill on such a
 *   pair, is own made units in the share σ (the lowest own share of what the message paid that contract; a claim, the lowest own share of
 *   what the account offered there in the other coins since each last came back in full, `offers`, round 2 F1 and F5). They join the pool
 *   of that contract and coin (C2, `pools`), whose basis takes every ordinary lot of the coins the action paid (a claim: of every coin)
 *   and, of the coin itself, at most the units made (C3), never made units of another contract carried in (N1c). No draw sees a basis while
 *   its made units are the account's. A claim at a pair keeps back the open offer of the coin there net of what came back, up to its
 *   ordinary lots, for step 2 (b) (round 4 K). A claim there that pays one coin draws the other coins' lots before the paid coin's own one
 *   for one (the filled order before the open one, round 5 C). (4) E-53 on the ordinary lots of other coins by value (a claim's lots at one
 *   of Rujira's FIN pairs by their own blocks too, the lots that give most first, the lift beyond the claim block from one budget of 200 %
 *   of the principal, `LIFT_BUDGET_BPS`, round 4 F and R, round 5 C and P; carried made units never, they count at their maker's basis,
 *   N1b, such a claim's at the block they were carried in too, round 3 C); then the yield allowance (on what a draw may take, `accrualOf`,
 *   N2); then the 5 % tolerance from the one budget; (5) the basis share of parked units, which gives them up in proportion (an ask
 *   filled), then the tolerance topped up; (6) either or: a pool's basis as far as its units are still the account's, which turns that
 *   share of them foreign (such a claim's basis lots by their own blocks too), then the tolerance topped up to 5 % of every step's base
 *   (round 4 T). The coins a message pays draw one basis together, whatever they are (a share of two coins redeemed in both), and what is
 *   made of carried units refers to them, so their basis is found again through every contract they go on to (round 5 B, `Ref`, `Stake`).
 *   On one of FIN's pairs an own call that is neither an action nor a claim makes what is left of a coin no market prices by the rule as a
 *   claim does, except as many units as the account still offers of that coin there less what of that offer came back by the steps before
 *   (F3, round 3 O); (7) the rest is foreign. E-53's message share is that of what the message paid the contract that pays (F2), once over
 *   all steps (round 5 M). Made units sent back to the contract that made them are parked in its pool, never free units (C5). Made units
 *   that leave the account freeze their basis share (D3, `syncPools`): no draw sees it again. Sent into another contract, the claim moves
 *   with them, and it comes back only when that contract pays them back one for one (`carried`); their maker's allowance accrues on that
 *   basis again only from then on (round 3 N2b). A pool with no units left gives its basis back as ordinary lots. Of such a coin only free
 *   units repay a lien (CR-2): made units and units with no known maker never free its collateral (round 3 CR2). The units the rule made
 *   are kept by maker (`madeBy`) and count in a self-only contract's position only where that contract made them; what a debit spends
 *   follows D4 (`spend`, F6). R1 (docs/ownfunds-made-units.md 1.9): of a coin no market prices the Reserve takes as own only free units and
 *   a self-only contract's made units (`unattested`, `ownAmountsOf`); the rest is own where it is and takes R into the Reserve. Units of
 *   such a coin a price counted are free units. Free units (`freeOwn`, `freeHeld`: from the Reserve, or given back by a contract as they
 *   went in) sold on one of FIN's pairs bring back the book's payout in their proportion only while `FREE_UNITS_FIN_SALE` is on (P1, off by
 *   default since round 2; docs/ownfunds-made-units.md 4.1 gives its bound); so where no market prices the coin they leave for such a
 *   contract after the made units, which bring back their basis (round 5 D). Where a price values the conversion, E-53's cap below decides,
 *   in the account's own call too. A user-priced claim other than a claim of a fill in a coin no market prices, a later call, another
 *   contract and a contract paid only with a third party's value keep the rules below.
 * - A contract's payout in the sub-wallet's own action, outside the rule above. Pass 14 (errata E-53, decision D12, hunt #1; it
 *   reverses the owner's 2026-09-30 "gains without a cap"): every such payout is **capped** at the market
 *   value of the own value the sub-wallet put into that contract and has not had back, plus the 5 %
 *   tolerance below (the user-priced claim's rule, now the default: a third party can grow another
 *   address's position inside a contract without touching its account, and the node never follows value
 *   inside a product); an unpriceable payout counts nothing. Only a contract on the DAO's published
 *   self-only list (userPriced.ts, `own-funds-contract-policy.json`, pinned in the release) keeps the
 *   proportional rule 2 below, and a user-priced claim is capped whatever list names the contract. The
 *   two rules of the proportional case:
 *   1. Own action only: the message is one the sub-wallet itself started, its
 *      own `call_subwallet` (the proxy ran it and the sub-wallet), in the same
 *      message it paid into or in a later call (a withdrawal, a claim, a
 *      closing, a cancel), with nobody else's value in it (no other paying
 *      signer, no other sub-wallet). A contract paying it inside someone else's
 *      transaction is foreign, whoever the recipient names.
 *   2. The own share of what it has in the contract: per contract and denomination the
 *      reading keeps what the sub-wallet put in (the coins of every debit into it) and has not
 *      had back, and of that what was its own (own value first). A payout counts as own in the
 *      proportion of the own part to all of it, the lowest proportion over its denominations (a
 *      proportion compares across denominations without prices), and never above the own part of
 *      what the same message paid in. The proportion applies to the whole payout: a position
 *      funded with own value alone pays back every gain as own, however large and in whatever
 *      denomination. No cap on the contribution and no tolerance are involved. What came back
 *      leaves the position in the same proportion (round 5 S, `leavePosition`): before, own value
 *      lent and withdrawn k times weighed k times against someone else's value put in later. A
 *      contract the sub-wallet put nothing into counts nothing (foreign), and so do a payout
 *      before its input and one in a call that is not its own (guard 1).
 *
 *   The cap (the former orderbook guard, now the default; `REDACTED_OWN_FUNDS_ORDERBOOK_GUARD` is gone):
 *   a capped payout counts as own up to the market value of the own value the sub-wallet put into
 *   that contract and has not had back (per contract and denomination: the own part of every debit
 *   into it, less what came back as own): the same denomination one for one; another at the market
 *   price of the payout's block (below), in a message it paid into at most in the proportion of that
 *   input that was own; a payout that cannot be priced counts nothing; plus a tolerance for yield and
 *   price of 5 % of the value returned, drawn from the one budget below. The rest is foreign and waits
 *   in the admission window. CR-2: a payout drawn from another denomination (a loan against collateral)
 *   is booked as a lien in the payout's units. A later own debit into the same contract in that
 *   denomination may be the loan's repay (the collateral is own again whatever its price did) or the second leg of a round trip through a
 *   FIN pair or a pool (the received coin put in again); nothing tells them apart. The contribution holds that debit's own units, and a
 *   link names the collateral they may stand for instead (round 5 L, `Link`, `exercise`): a later payout of that contract books whichever
 *   of the two is worth more to it at its block, never both, and what the collateral is worth beyond the units there is drawn from the
 *   lift budget below, as a claim's better block is; beyond the budget the units count as themselves. So nothing comes out as own beyond
 *   what went in, its price moves within that one budget, and an input the same-action rule made units of counts once: as those units or
 *   as itself, never both (FINAL-REVIEW3-FIX node).
 *   CR-1: a bank send to a contract that ran
 *   in one of the sub-wallet's own calls before (collateral added alone) is a debit into that contract. Which contracts are self-only and which are user-priced is data, not
 *   code (userPriced.ts): the DAO's policy file, by contract address or code checksum (the user-priced
 *   section also by a claim event, FIN's `order.withdraw`). fundingSources.ts marks a credit `claim`
 *   or `selfOnly` from it. The policy that ships lists Rujira's Ghost vaults as self-only (by code checksum, K-N6); a receipt such a
 *   contract mints for an own deposit is its payout (fundingSources.ts `receiptMinter`). A self-only payout counts at least what the
 *   capped rule gives (K-N6 fix round): receipts the reading cannot bind to the vault still bring the principal back as own.
 *
 * The market price of a denomination in RUNE (fundingSources.ts createPoolPrices;
 * on a light node THORNode's pool depths by height, thornodePrices.ts, and for a token with no THORChain pool FIN's depth-walked bid and
 * ask through the other coin's pool, K-N5) is a range,
 * `low` to `high`: the pool's price in the two adjacent hourly samples
 * of Midgard's depth history around the block's time, the worse of them for the
 * sub-wallet's own value each way (what it holds or paid in is valued at `low`, the
 * units it receives for it at `high`). A pool with fewer than two samples, or with
 * no RUNE on the RUNE side in either (MIN_POOL_RUNE_DEPTH; no depth floor since 2026-11-10), is
 * unpriced, and so is a denomination
 * with no pool, or a source that fails (never a refusal of the reading): what needs the
 * price is foreign.
 *
 * Everything else is foreign: a payment from any other account (a clean one,
 * the owner's own public wallet, an exchange), a payment or move from another
 * sub-wallet (the same owner's included) or through one, a contract paying in a
 * transaction the sub-wallet did not start or beyond the guards above, a THORChain
 * payout of anyone else's action or one that names nobody (an inbound from
 * another chain that names the sub-wallet as its destination), and value
 * nothing explains or that this node withheld (beyond its caps, compacted, or
 * not checkable against Midgard).
 *
 * What is bounded, and what is not (owner's decisions of 2026-09-29 and 2026-09-30). THORChain's
 * payouts of its own actions are bounded by their own input (above): each action's own value
 * counted, valued at the lower price of the reference, never exceeds the own value put into it
 * plus 1 % of it (K-N4: per action, renewing); the claims' tolerance is one budget, 5 % of the
 * principal: the most the Reserve's funding had inside the sub-wallet at one time (round 5 P).
 * OMK row 3: a limit order's claim (FIN's `order.withdraw`) is valued at the market price of the
 * claim's block or of any block of the order's life, from its placement to the claim (round 6 W:
 * each hour's price between, recorded or asked within BETWEEN_PRICE_LOOKUPS), whichever gives more
 * of the claimed coin, lot by lot, the lots that give most first: an order may fill at any market
 * price of its life, so a claim after the market moved is own without the tolerance. What that
 * block gives beyond the claim's is the lift, and it is drawn, with the price moves of repaid loans,
 * round trips and either-or readings at a pair (CR-2, round 6 E), from one budget of 200 % of the
 * same principal, which does not renew; what the budgets gave is kept in the principal's own coins,
 * per peak, and what they gave of coins that left counts as given of what took their place (round 7 P).
 * A contract's payout is not bounded by what was put in: it counts in the own proportion of the
 * position, so that a position funded with own value alone makes every gain its own, however
 * large. The price of that rule is known: whoever really paid a payout in the account's own
 * call is not asked. Outside value paid into the account's claim (an order "filled" by an
 * outside wallet at a rigged price, then claimed in the account's own call) counts as own in
 * the position's proportion. Payouts initiated by a third party stay foreign, and so does
 * every direct send; the defence for the rest is Ozone's tracing of Rujira trades, which
 * flags the recipient of a flagged account's fill, and a flagged sub-wallet, whose whole
 * balance is held back (holdBack.ts, relayScreening.ts).
 *
 * A return of the outside part of a mixed balance sent before the own part
 * takes own value with it (a debit consumes own value first): the own part goes
 * back first.
 *
 * A light node (index mode `none` with a tracing RPC, no Midgard; `GET /node` `index.own_funds: "thornode"`, 2026-10-07) reads own funds
 * with the same replay, the same rules and the same caps, priced by THORNode itself (thornodePrices.ts): the pool's depths at the end
 * of the price bucket before the payout's and at the end of the payout's own bucket (or the chain's tip while it is not over), from the
 * node's own recordings of each bucket end or THORNode's recent history. A THORChain swap's output is drawn on its own input at that
 * range (`draw`, THORCHAIN_TOLERANCE_BPS), as on a full node: value a third party moves through a pool into the account's own swap is
 * foreign beyond the cap, and waits. A sample neither the recordings nor THORNode has prices nothing, and what it would have priced
 * waits too. No path counts a swap's output without a price: there is no uncapped rule.
 */

/** Why a credit is not the sub-wallet's own (counted; never an address). */
export type ForeignCredit =
  /** A Reserve payout that is neither the funding of this sub-wallet nor a withdrawal to it: a refund of a rejected entry, or one nothing marks. */
  | 'reserve_withdrawal'
  /** Errata E-51 (the Strict dialect): the Reserve's funding of this account that nobody consented to (`consent = none`). */
  | 'unconsented_funding'
  /** Paid by, moved from or paid through another sub-wallet, the same owner's included. */
  | 'other_subwallet'
  /** Paid by an account, or by a contract beyond the sub-wallet's own action and what it put in. */
  | 'third_party'
  /** A THORChain payout of someone else's action, or one that names nobody. */
  | 'other_payout'
  /** Value nothing explains, or that this node withheld within its bounds. */
  | 'unexplained'

/** An amount of one denomination (base units). */
export type OwnAmount = { denom: string; amount: bigint }

export type OwnFundsReading = {
  subwallet: string
  /** The height the reading reached (its history is complete up to here). */
  height: number
  /** Credits that are someone else's, per class, counted once per credit (informational: they no longer refuse anything). */
  foreign: Map<ForeignCredit, number>
  /** A swap from the sub-wallet is still running (its secured assets may yet be taken): the coins it may take are not attested until it ends. */
  swapRunning: boolean
  /**
   * K-N1: the denominations a running swap may yet take (holdBack.ts `swap_in_progress`). Only these are held while `swapRunning`; every
   * other coin is attested as at any other time. Absent (a reader that does not say): every coin is held while a swap runs.
   */
  swapDenoms?: string[]
  /**
   * Per denomination at `height`: the sub-wallet's own value (only positive amounts), at most what is shieldable. What may be attested into
   * the Reserve is this less `unattested` (`ownAmountsOf`, `decideOwnFunds`).
   */
  own: Map<string, bigint>
  /**
   * docs/ownfunds-made-units.md 1.9 (R1): of `own`, the units of a coin no market prices whose count no record verifies (made units of a
   * contract, and units such a contract gave back that it had not been paid as free units). They are the account's own for their use at
   * the contract that made them (sold or redeemed there they draw their basis), and the Reserve never takes them as own: a third party can
   * hand over any number of such units for any price. Absent or empty: none.
   */
  unattested?: Map<string, bigint>
  /**
   * Errata E-90 (X1), only when asked for (`returnDebits`): every coin the sub-wallet paid the Reserve (a debit of the kind `reserve`, a
   * shield or a Strict `return`), in chain order, with how much of it the replay took from its own value (debits take own value first).
   */
  reserveDebits?: ReserveDebit[]
  /** With `reserveDebits`: whether the replay ended where the chain is (nothing of a record is trusted otherwise). */
  consistent?: boolean
}

/**
 * One coin of a debit to the Reserve, as the replay took it (errata E-90). `leaf` (REVIEW1-node): the node leaf its return went in on, as
 * the proxy's event names it (absent when the reading cannot tell).
 */
/** `inner` (FU-N8): the Strict return slot the debit paid (its `hops_return` event's slot of the same place), when the reading names it. */
/** `fromOwn` (R1, docs/ownfunds-made-units.md 1.9): of the own part, what the Reserve takes as own (made units of a coin no market prices that
 * a contract other than a self-only one made are never among it). */
export type ReserveDebit = { height: number; tx: string; to: string; denom: string; amount: bigint; fromOwn: bigint; leaf?: ReturnLeaf; inner?: string }

/** A decision's fixed refusal kind: no own value in a coin, less than the coin, or (relays) a swap still running. */
export type OwnFundsRefusal = 'not_own_funds' | 'held_back' | 'own_funds_insufficient'

/** A refusal names, for each requested coin's denomination, what could be attested (0 where none). */
export type OwnFundsDecision = { granted: true } | { granted: false; kind: OwnFundsRefusal; own: OwnAmount[] }

/**
 * Whose a flow event's credit of `subwallet` is: `own`, why it is someone
 * else's, or undefined for an event that credits nothing to it (a debit, a
 * credit of another traced sub-wallet, or a transfer whose value is carried
 * by the sub-wallet's withheld total instead, counted with that).
 */
export const creditOwner = (event: FlowEvent, subwallet: string): 'own' | ForeignCredit | undefined => {
  if (event.to !== subwallet) return undefined
  if (event.kind === 'payout') {
    if (event.id === unexplainedPayoutId(subwallet)) return 'unexplained'
    if (event.senders.length > 0 && event.senders.every(sender => sender.kind === 'own')) return 'own'
    return event.senders.some(sender => sender.kind === 'subwallet') ? 'other_subwallet' : 'other_payout'
  }
  const credit = event.credit
  if (!credit) return undefined
  switch (credit.kind) {
    case 'reserve':
      return credit.funding || credit.withdrawal ? 'own' : credit.unconsented ? 'unconsented_funding' : 'reserve_withdrawal'
    case 'move':
    case 'unfollowed':
      return 'other_subwallet'
    case 'external':
      if (credit.via.length > 0) return 'other_subwallet'
      // A product paying in the sub-wallet's own message, and nobody else's value in it.
      return credit.product !== undefined && credit.paidIn === true && credit.sources.every(source => source.address === event.from)
        ? 'own' : 'third_party'
    default:
      return 'third_party'
  }
}

/** Flow events classified between two turns of the event loop (as in the replay, holdBack.ts). */
export const OWN_FUNDS_YIELD_EVERY = 256

export type OwnFundsOptions = {
  /**
   * The reference price of payouts in another denomination (contracts' and THORChain's): Midgard's on a full node, THORNode's on a light one
   * (thornodePrices.ts). Without one no such payout is priced (foreign).
   */
  prices?: PriceReference
  /** Price lookups one reading may make (MAX_PRICE_LOOKUPS): beyond them a payout is not priced. K-N3: a recorded price is no lookup. */
  maxPriceLookups?: number
  /** Errata E-90 (X1): also give each debit to the Reserve with its own part (`reserveDebits`) and whether the replay is consistent. */
  returnDebits?: boolean
  /** C4 (docs/ownfunds-made-units.md 4.1): overrides `FREE_UNITS_FIN_SALE` for this reading. */
  freeUnitsFinSale?: boolean
}

/**
 * P1 (FINISH-FIX of 2026-11-30): free units of a coin no market prices sold on one of FIN's pairs in the account's own call bring back the
 * book's payout as own, in the proportion of the free units. Off (C4, docs/ownfunds-made-units.md 4.1): a bid of any size from anyone meets
 * such a unit, so the payout has no bound and new money of any size would skip its wait (I2). With it off the proceeds of such a sale wait
 * while the waits run (the stated cost, toward waiting). The reading option `freeUnitsFinSale` turns it on for a comparison only.
 */
export const FREE_UNITS_FIN_SALE = false

/**
 * The size of the tolerance budget of capped contract payouts: 5 % of the principal, the most the Reserve's funding had inside the
 * sub-wallet at one time (round 5 P; toleranceLeft), whatever the number of round trips. Every capped contract payout draws on it (a
 * self-only contract's payout counts in the own proportion of its position, with no tolerance and no cap); THORChain's payouts do not
 * (K-N4: their tolerance is the action's own, THORCHAIN_TOLERANCE_BPS).
 */
export const TOLERANCE_BUDGET_BPS = 500n
/**
 * What a capped contract payout may exceed the own value it put into the contract by: 5 % of the value it returns, drawn from the
 * one budget above. A payout at the market price needs none; it absorbs yield and the error of hourly prices, and
 * never lets a rigged fill or a third party's contribution through beyond what the own value was worth.
 */
export const CONTRACT_TOLERANCE_BPS = 500n
/**
 * Round 4 (docs/ownfunds-made-units.md 1.11 R): the budget of the better block (OMK row 3). A claim at one of Rujira's FIN pairs values
 * each lot at the better of its placement block and the claim's; what that gives beyond the claim block's value (the lift) is drawn from
 * one budget per sub-wallet of 200 % of the principal (the most that was inside at one time, round 5 P; liftLeft), which does not renew, as
 * the tolerance's. Round 5 L: what a repaid loan's collateral, or the first coin of a round trip, is worth beyond the units paid in for it
 * draws on it too: the same price move between two blocks of the account's own actions at a contract. The node never sees the block of a
 * fill, so a chain of claims over swings cannot be told from an honest trader's (the forced residual): within the budget it errs toward
 * own, beyond it toward waiting. 200 % (owner 04.12.2026; 100 % in round 4): a claim of the whole
 * principal keeps its full lift up to the claimed coin rising 3x against the offered one, so a trader who got a very good fill on a
 * volatile coin does not wait. Tier 1 (the fill's block from FIN's events, C6) ends it.
 */
export const LIFT_BUDGET_BPS = 20_000n
/**
 * What a THORChain payout of an own action may exceed the priced value of that action's own input by: 1 % of the value it
 * returns. A pool's output is never worth more than its input (fees and slippage only take), so this only absorbs the error of
 * pricing with hourly samples; it never lets a payout that is not the input's through (a withdrawal from a position someone else
 * funded). K-N4: it renews with every action and is bounded by it (the payouts of one inbound draw on one input, so one action
 * gains at most 1 % of its own input's value), and it draws nothing from the budget above: an account that swaps every hour at
 * the edge of the price range keeps its own value however long it trades. The claims' 5 % stays on the budget, which does not renew.
 */
export const THORCHAIN_TOLERANCE_BPS = 100n
/**
 * BL-N02, OMK rows 5, 6, 9, 14: the yield an own position may bring back own beyond its principal and the tolerance, a year. Per position
 * (a THORChain LP or RUNEPool position, a capped contract), what the sub-wallet's own value held in it has accrued at this rate for the
 * blocks it was held (in its own units, priced only when a payout is in another coin): LP fees and pool yield, BOW fees, liquid staking
 * gains, an index's gain, interest. A payout beyond the principal, the market value of a price move (the capped rule) and the 5 %
 * tolerance draws on it, own until it is used up; what goes beyond waits. It is bounded by own principal and time, so value a third party
 * pushes into a position the account dominates (a donation to a small pool, a rigged trade against a BOW pool) is own at most at this
 * rate, never in full.
 */
export const YIELD_ALLOWANCE_BPS_PER_YEAR = 2_500n
/** THORChain's blocks a year (about 6 s a block, 14,400 a day): the time base of the yield allowance. */
export const BLOCKS_PER_YEAR = 5_256_000n
/** Price lookups one reading makes at most (a pool and an hour is one; the reference caches them across readings). */
export const MAX_PRICE_LOOKUPS = 64
/**
 * Round 5 P (docs/ownfunds-made-units.md 1.12): of those, how many the count of the principal may ask beyond the prices the payouts ask
 * themselves (a funding's own block, the block value left in another coin than it was funded in). An outflow it cannot price clears the
 * count of what is inside (toward waiting; the most that was inside before stays).
 */
export const PRINCIPAL_PRICE_LOOKUPS = 16
/**
 * Round 5 B (docs/ownfunds-made-units.md 1.12): the work a history can ask for by making units out of made units again and again. A basis is
 * followed through at most MAX_BASIS_DEPTH contracts, and through at most this many references in one settlement and in one reading: the
 * references form a web whose paths may double with every conversion, and anyone can build one. What lies beyond is not found, or ends with
 * the units made of it (toward waiting; at most the basis beyond), never counted twice.
 */
export const MAX_BASIS_DEPTH = 32
export const MAX_BASIS_PARTS = 16_384
export const MAX_BASIS_PARTS_READING = 262_144
/** Blocks (about an hour) whose prices are one: the resolution of the reference (Midgard's depths by the hour, THORNode's at bucket ends). */
export const PRICE_BUCKET_BLOCKS = 600
/**
 * Round 6 W (docs/ownfunds-made-units.md 1.13): the buckets between an order's placement and its claim that one reading may ask of a reference
 * that has not recorded them, beyond MAX_PRICE_LOOKUPS (spread evenly over the buckets it lacks). A recorded or already asked bucket is free.
 */
export const BETWEEN_PRICE_LOOKUPS = 24
/** Round 6 W: buckets whose best rate one reading keeps as one, once each of them is known. */
const BETWEEN_CHUNK_BUCKETS = 32

/** A proportion `num / den` (0 <= num <= den, 0 < den). */
type Share = { num: bigint; den: bigint }
/** Coins of one message, or of one THORChain action, that the sub-wallet paid in: per denomination what it spent and of it own. */
type Input = { spent: Map<string, bigint>; own: Map<string, bigint> }

const ONE: Rational = { num: 1n, den: 1n }
/** `units` at a rate, rounded down, and the rates' order. */
const worthOf = (units: bigint, rate: Rational | undefined): bigint => (rate ? (units * rate.num) / rate.den : 0n)
const above = (a: Rational, b: Rational | undefined): boolean => !b || a.num * b.den > b.num * a.den
const RUNE_PRICE: PriceRange = { low: ONE, high: ONE }
/** The coins of a THORChain action's input that are the sub-wallet's own, and the proportion of the input that is. */
type ActionInput = { left: Map<string, bigint>; share: Share | undefined }
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const shareOf = (own: bigint, total: bigint): Share | undefined => (total > 0n ? { num: min(own, total), den: total } : undefined)
/** The smaller of two proportions (an unknown one does not count). */
const lower = (a: Share | undefined, b: Share | undefined): Share | undefined =>
  (!a ? b : !b ? a : a.num * b.den <= b.num * a.den ? a : b)
/** Rounded down: never more own than the proportion proves. */
const scale = (amount: bigint, share: Share): bigint => (amount * share.num) / share.den
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b
const bump = (map: Map<string, bigint>, denom: string, delta: bigint) => map.set(denom, (map.get(denom) ?? 0n) + delta)
const inputShare = (input: Input | undefined): Share | undefined => {
  let worst: Share | undefined
  for (const [denom, spent] of input?.spent ?? []) worst = lower(worst, shareOf(input!.own.get(denom) ?? 0n, spent))
  return worst
}
/**
 * FINAL-REVIEW1-FIX node: what one message paid one contract, per denomination: all of it (`spent`); of it own with receipts sent back
 * (`own`, the capped rule's proportion, as `Input`); own value alone (`plain`); of that the units the same-action rule did not make
 * (`free`: every own unit of a coin a pool names, and of a coin no market prices the ones from the Reserve or given back as they went in);
 * and what of it entered the contribution that is still ordinary (`left`: no refund of the message gave it back yet and no pool's basis
 * took it), the only units a refund gives back (docs/ownfunds-made-units.md 1.5 step 2 (a): a coin the message paid); and the units the
 * contract had made itself (`parked`, round 5 B).
 */
type ProductInput = Input & { plain: Map<string, bigint>; free: Map<string, bigint>; left: Map<string, bigint>; parked: Map<string, bigint> }
/**
 * CR-2 (fix round; round 5 L, 1.12): `repay.units` own units of a debit into a contract that repaid one of its liens, and the collateral
 * that lien took (`links` below): the contribution holds the units, the collateral is what they may be booked as instead. `strike`: what
 * the loan drew of each collateral coin, in RUNE, at the block it was drawn (for a coin no price names later). Round 6 E (1.13): `order`, the
 * other reading of a payout at one of FIN's pairs (an order taken out or filled): no loan, so its units paid back one for one end it, with
 * no lien taken again. `pool`: the contract's pool whose basis took the units (a supply made beside the repay): they stay the link's there,
 * after the contribution's plain units.
 */
type Link = { collateral: Map<string, bigint>; repay: { denom: string; units: bigint }; height: number; strike: Map<string, bigint>; order?: boolean; pool?: Pool; given?: Given }
/** CR-2: a cross-coin draw still open: `units` of the payout's coin, the contribution units it took, and their RUNE value then. */
type Lien = { denom: string; units: bigint; taken: Map<string, bigint>; strike: Map<string, bigint>; given?: Given }
/**
 * Round 6 G (docs/ownfunds-made-units.md 1.13): what a loan's draw on made units took (made units carried into the lender, or parked at
 * their maker, with the basis behind them wherever it rests): each step it may undo (`units` of it, `undo` puts back `n` of them), the made
 * units it gives back per coin (`made`), and the RUNE value then of the basis it puts back beyond the collateral (`worth`).
 */
type Given = { steps: Array<{ units: bigint; undo: (n: bigint) => void }>; made: Map<string, bigint>; worth: bigint }
/** OMK row 3: units of a contribution by the block they came in (an order's placement); an upper bound once some of the coin came back. */
type Lot = { height: number; units: bigint }
/** Round 5 P (1.12): a part of the principal: what the Reserve funded the sub-wallet with at `height`. */
type Funding = { denom: string; units: bigint; height: number }
/**
 * docs/ownfunds-made-units.md 1.1 and 1.3 (C2): the pool of one contract and one coin no market prices: the made units the contract made
 * for the account, wherever they are now, and the own lots at the contract they stand for (`basis`). No draw but steps 5 and 6 of a
 * settlement sees the basis; `parked`: of `units`, the ones sent back to the contract (an ask of them); `pending`: of `units`, the ones a
 * settlement planned and the replay has not credited yet. `frozen` (D3): the basis share of units that left the account, which no draw
 * sees, with how many units left (`frozenUnits`).
 */
type Pool = {
  basis: Map<string, bigint>; nested: Ref[]; frozen: Map<string, bigint>; units: bigint; parked: bigint; pending: bigint; frozenUnits: bigint
}
/**
 * The made units of `maker`'s pool that the account paid into another contract, kept per contract and coin with the basis share frozen
 * for them: paid back one for one from the account's own lots there, they are `maker`'s made units again and that basis is active again.
 * A claim is moved, never copied. `height`: the block they were paid in (an ask's placement there; round 3 C, a claim values their basis
 * at that block too, OMK row 3). `refs`: the references to it (round 5 B), `depth`: how many carried parts its own references lead through.
 */
type Carried = { maker: string; units: bigint; basis: Map<string, bigint>; nested: Ref[]; height: number; refs: Ref[]; depth: number }
/**
 * Round 5 B (docs/ownfunds-made-units.md 1.12): units made from made units of another contract. `units` of the carried units of `entry` (of
 * `coin`, resting at the contract `at`) are part of what a pool's units, or the units of that pool carried on to another contract, stand
 * for: those units are worth what `units` of the entry are, its own basis, wherever they are sold. A reference, never a copy: the basis stays
 * where it is, whichever way it is drawn takes it once, and the references to an entry never stand for more units than it has.
 */
type Ref = { at: string; coin: string; entry: Carried; units: bigint }
/**
 * Round 5 B: the own lots a step of a settlement may draw for `units` of a coin no market prices, with what its coins drew so far (`gone`);
 * one claim on the basis for all coins the message pays (a pool's share redeemed pays both of its coins). `take` takes lots out of where
 * they rest, `height` is the block a claim may value them at beside its own (the units were offered then).
 */
type Stake = {
  units: bigint; lots: Map<string, bigint>; gone: Map<string, bigint>; take: (lot: string, units: bigint) => void; height?: number
  /** Where the lots rest: no draw takes more of a lot than each of these still holds, whichever stakes share it. */
  rests: ReadonlyArray<Map<string, bigint>>
  /** What its references stand for, per reference; `back`: of those units, the ones that came back one for one (`redeem`). */
  nested: Array<{ ref: Ref; stake: Stake; back: bigint }>
}
/** Round 5 B: the parked units of one pool of the contract a settlement settles, and what they stand for. */
type ParkedStake = { coin: string; pool: Pool; stake: Stake }
/**
 * K-N6 (round 5 S, 1.12): what of one coin the sub-wallet put into a contract and did not have back in that coin (`total`, of it `own`), and
 * of it what no payout in another coin took out either (`open`, of it `openOwn`); `closed`: all of it came back.
 */
type Holding = { own: bigint; total: bigint; open: bigint; openOwn: bigint; closed: boolean }
/** Round 5 T (1.12): tolerance, in RUNE, that a payout took while the basis of units parked at `product` could have paid it. */
type Loan = { product: string; used: Basket }
/**
 * Round 6 (1.13 P): what a budget gave, kept in the principal's own coins: the share of the peak it was measured against, as units of each of
 * that peak's parts (`denom@height`; RUNE is one part), scaled by BASKET_SCALE. Valued at a payout's prices as the principal is, so a budget used
 * neither reopens nor shrinks when RUNE moves against the coins funded. Round 7 (1.14 P): `rune`, what it gave of each part in RUNE at its block.
 */
type Basket = Map<string, { denom: string; height: number; units: bigint; rune: bigint }>
const BASKET_SCALE = 10n ** 12n
/**
 * Round 7 (1.14 P): what a budget gave against one peak of the principal: the peak's parts (one per `denom@height`, RUNE one part), and what was
 * given of them (`used`, as a `Basket`). Kept per peak, so that what it gave stays given when that peak's coins leave and a later peak in other
 * coins is the principal.
 */
type Charged = { parts: Map<string, Funding>; used: Basket }
/** A budget of `bps` of the principal and what it gave, per peak it was measured against (`charged`, by the peak's parts). */
type Budget = { bps: bigint; charged: Map<string, Charged> }
/** The reading of the principal that granted a part of a budget: the peak's parts, their RUNE value then in all (`value`) and each (`values`). */
type Grant = { parts: readonly Funding[]; value: bigint; values: readonly bigint[] }
/**
 * C1: the credits of one contract to the account in one message (`message`), after the `debits` of the account into that contract the
 * message made before them and before the next, settled together when the replay reaches the first of them (`settle`); `labels`: per
 * credit and coin, what the settlement found own.
 */
type Segment = { product: string; message: string; debits: number; events: FlowTransfer[]; labels?: Map<FlowEvent, Label[]> }
/**
 * What of one coin of a credit is own (`own`), and of a coin no market prices how many of those units are free (`free`) and made, per
 * maker (`made`), of which the ones planned into the maker's pool (`pooled`).
 */
type Label = { own: bigint; free: bigint; made: Map<string, bigint>; pooled: Map<string, bigint> }
const emptyLabel = (own: bigint, free = 0n): Label => ({ own, free, made: new Map(), pooled: new Map() })
/**
 * What of the part of a payout that is not one for one may count as own: in the proportion of the input that was (a `Share`), or (a
 * settlement, whose steps draw one after the other) what the steps before left of that.
 */
type Limit = Share | ((rest: bigint) => bigint) | undefined
/** The larger of two proportions (an unknown one does not count). */
const higher = (a: Share | undefined, b: Share | undefined): Share | undefined =>
  (!a ? b : !b ? a : a.num * b.den >= b.num * a.den ? a : b)
/**
 * FINAL-REVIEW1-FIX node: a denomination no market may price: no THORChain pool can name it (fundingSources.ts `poolOfDenom`: an `x/…`
 * token other than RUJI, an app's receipt or token), so only FIN's book could (K-N5). RUNE, a secured asset, a synth and a THORChain-native
 * token have their pool: a moment one cannot be priced (a new pool, a pruned height, the lookup bound, a failing source) is never a reason
 * to count it without the cap. Whether FIN prices it at a block is the price reference's to say (FINAL-REVIEW2-FIX node, `noMarket`).
 */
export const noMarketDenom = (denom: string): boolean => denom !== 'rune' && poolOfDenom(denom) === undefined

/**
 * The own-funds view of a sub-wallet's reading: its own value per
 * denomination, from the replay of the flow described above, and what the
 * haircut accounting holds back. The event loop gets a turn every
 * OWN_FUNDS_YIELD_EVERY events.
 */
export const readOwnFunds = async (flow: FundingFlow, holdBack: HoldBackResult, options: OwnFundsOptions = {}): Promise<OwnFundsReading> => {
  const subwallet = flow.subwallet
  const own = new Map<string, bigint>()
  const foreign = new Map<string, bigint>()
  /** Value a debit spent before the replay credited it (a payout placed after it): foreign until repaid. */
  const debt = new Map<string, bigint>()
  const classes = new Map<ForeignCredit, number>()
  const get = (map: Map<string, bigint>, denom: string): bigint => map.get(denom) ?? 0n

  /** What the sub-wallet paid into the message being read (a contract's funds, THORChain). */
  let messageKey = ''
  /** FINAL-REVIEW1-FIX node: per contract, what the message being read paid it (the same-action rule's input, `ProductInput`). */
  let productInputs = new Map<string, ProductInput>()
  /**
   * FINAL-REVIEW1-FIX node: of a coin no market prices, the own units the same-action rule did not make (from the Reserve, or given back by
   * a contract as they went in), in the balance (`freeOwn`, at most `own`) and per contract in its contribution (`freeHeld`). The units the
   * rule made are spent first.
   */
  const freeOwn = new Map<string, bigint>()
  const freeHeld = new Map<string, Map<string, bigint>>()
  /**
   * FINAL-REVIEW2-FIX node: of a coin no market prices, the own units the same-action rule made, per contract that made them (its receipt,
   * or a FIN pair's payout), at most `own` less `freeOwn`. Only the units a contract made itself (and free units) count in that contract's
   * self-only position: another contract's never do.
   */
  const madeBy = new Map<string, Map<string, bigint>>()
  /** docs/ownfunds-made-units.md C2: per contract and coin no market prices, its pool (`Pool`). */
  const pools = new Map<string, Map<string, Pool>>()
  /** Per contract and coin no market prices, the made units of other contracts' pools the account paid into it (`Carried`), oldest first. */
  const carried = new Map<string, Map<string, Carried[]>>()
  /**
   * R1 (docs/ownfunds-made-units.md 1.9): the contracts on the DAO's self-only list (K-N6, `selfOnly` credits) that paid the account. Their
   * made units' count is the contract's own rule for the account's own position, so the Reserve takes them as own; no other maker's.
   */
  const selfOnlyMakers = new Set<string>()
  /** The contracts on that list the flow knows of, from its first event on (round 5 D, S; 1.12). */
  const selfOnlyContracts = new Set<string>()
  for (const event of flow.events) {
    if (event.kind === 'transfer' && event.credit?.kind === 'external' && event.credit.selfOnly === true && event.credit.product) selfOnlyContracts.add(event.credit.product)
  }
  /**
   * The share of a claim, and of an own call at a FIN pair that is no action (docs/ownfunds-made-units.md 1.5 step 3, C5): per contract and
   * coin, what the account has offered there since the coin's position last closed: all of it (`total`), of it own (`own`, whichever
   * contract made the units), and what of it has not come back yet (`out`). A coin whose `out` reaches 0 closes (its entry goes): every
   * unit offered came back, so a resting order fully retracted weighs on no later fill.
   */
  const offers = new Map<string, Map<string, { own: bigint; total: bigint; out: bigint }>>()
  /** The height of the event the replay reads (a freeze accrues the position's allowance up to it first, D3). */
  let now = 0
  /** C4 (docs/ownfunds-made-units.md 4.1): whether free units of a coin no market prices sold on one of FIN's pairs bring back the book's payout (P1). */
  const freeSale = options.freeUnitsFinSale ?? FREE_UNITS_FIN_SALE
  /**
   * What the sub-wallet paid THORChain, for its own actions' payouts to be counted against: per inbound transaction, what it paid
   * in that transaction (a MsgDeposit); per denomination, what the swap queue took in EndBlock (secured assets, debited with no
   * transaction of the inbound's) and no inbound's record has claimed yet; and per inbound, the own input a payout has
   * been linked to and what its payouts have left of it.
   */
  const nativeInputs = new Map<string, Input>()
  const queue = new Map<string, { spent: bigint; own: bigint }>()
  const linked = new Map<string, ActionInput>()
  /** REVIEW-node M3: per THORChain position (`lp:POOL`, `runepool`, `tcy`) and denomination, the own value put in and not had back. */
  const thorPositions = new Map<string, Map<string, bigint>>()
  /** BL-N02: per THORChain position and denomination, everything put in (own or not) and not had back: a TCY reward's stake share. */
  const thorTotals = new Map<string, Map<string, bigint>>()
  /** Owner's decision of 2026-12-06: per bond position (`bond:<node>`), the height of the account's first own bond there. */
  const bondedSince = new Map<string, number>()
  /**
   * Review H1: per bond position, the first height an own BOND made the account that node's operator (THORNode created the node in that
   * transaction, `new_node`; FlowTransfer debit `newNode`). THORNode credits such a bond to a provider record it kept from an earlier node of
   * that address, if there is one, and may not credit the account, so nothing the account bonded there can be told apart from what others
   * put in. Re-review R1: `bond:*`, from a withheld transaction's debit that paid the bond module (newNode `*`): every node. Re-review F1:
   * so is a debit into the bond module with neither a position nor a node (a checkpoint kept at an older revision, an unmatched payment).
   */
  const operated = new Map<string, number>()
  /**
   * Owner's decision of 2026-12-06: whether a payout at `height` out of the bond position `position` may draw on what the account bonded
   * there: the rebonds and operator rotations that named the account were read (FundingFlow.bondMarks) from its first bond there on, and
   * none touched its bond at that node (or anywhere, `*`) at or before `height`. A mark is for good: a full exit and a new bond after it
   * change nothing (the bond could have been refilled by someone else at any time since).
   */
  const bondUnmarked = (position: string, height: number): boolean => {
    const node = bondNodeOf(position)
    const since = bondedSince.get(position)
    const marks = flow.bondMarks
    if (node === undefined || since === undefined || !marks || marks.from > since) return false
    // Re-review R1, F1: `bond:*`, a withheld transaction that paid the bond module or a bond-module debit with no node (every node from its block).
    if (Math.min(operated.get(position) ?? Number.MAX_SAFE_INTEGER, operated.get('bond:*') ?? Number.MAX_SAFE_INTEGER) <= height) return false
    return [node, '*'].every(key => {
      const at = marks.nodes.get(key)
      return at === undefined || at > height
    })
  }
  /**
   * BL-N02, OMK rows 5, 6, 9, 14: per position (`thor:<position>`, `contract:<address>`), the yield allowance its own value held has
   * accrued (YIELD_ALLOWANCE_BPS_PER_YEAR), per denomination in its own units, and the height it accrued to.
   */
  const yields = new Map<string, { accrued: Map<string, bigint>; since: number }>()
  /** The allowance of `key` accrued to `height` on what `held` holds (call before `held` changes). */
  const accrue = (key: string, held: Map<string, bigint> | undefined, height: number): Map<string, bigint> => {
    let state = yields.get(key)
    if (!state) yields.set(key, state = { accrued: new Map(), since: height })
    if (held && height > state.since) {
      const blocks = BigInt(height - state.since)
      for (const [denom, units] of held) {
        if (units > 0n) bump(state.accrued, denom, (units * YIELD_ALLOWANCE_BPS_PER_YEAR * blocks) / (BLOCKS_PER_YEAR * 10_000n))
      }
    }
    if (height > state.since) state.since = height
    return state.accrued
  }
  /**
   * OMK rows 5, 6, 9: per contract and denomination, the units of what the contract paid the sub-wallet for its own deposit (a message it
   * paid into) that did not count as own: a receipt (a BOW share, a liquid staking token, an index token) whose price nothing proves. Sent
   * back to that contract, they are the sub-wallet's own claim on what it put in (not a third party's value in the message): the message's
   * own proportion counts them, so a redemption at a moved price draws on its contribution at the market price. They add no contribution
   * of their own (what they redeem is in it already).
   */
  const receipts = new Map<string, Map<string, bigint>>()
  /** Per contract and denomination: what the sub-wallet put in, and of it what was its own (own value first): rule 2's proportion (`Holding`). */
  const position = new Map<string, Map<string, Holding>>()
  /** Per contract and denomination: the own value the sub-wallet put in and has not had paid back (what a capped payout draws on). */
  const contributions = new Map<string, Map<string, bigint>>()
  /**
   * OMK row 3 (REVIEW1-node; round 5 C, docs/ownfunds-made-units.md 1.12): per contract and denomination, the contribution as lots by the
   * block each part came in (a limit order's placement). Every increase of a contribution adds a lot of its block. A claim names the lots it
   * draws and takes exactly those (`draw`); what any other payout takes names none (nothing says which order a retract ended), so every lot
   * stays a candidate, no larger than what the contract still held of the coin then (`capLots`): a small order kept open since an old block
   * dates only itself, never a later order.
   */
  const lots = new Map<string, Map<string, Lot[]>>()
  /** No lot of a coin is larger than what the contract holds of it now; a coin it holds none of has no lots. */
  const capLots = (product: string, denom: string, held: bigint): Lot[] => {
    let byDenom = lots.get(product)
    if (!byDenom) lots.set(product, byDenom = new Map())
    const list = (byDenom.get(denom) ?? []).filter(lot => {
      lot.units = min(lot.units, held)
      return lot.units > 0n
    })
    byDenom.set(denom, list)
    return list
  }
  /** `units` more of a coin that `product` held `before` of: a lot of block `height`. */
  const placeLot = (product: string, denom: string, before: bigint, units: bigint, height: number) => {
    if (units <= 0n) return
    const list = capLots(product, denom, before)
    const known = list.find(lot => lot.height === height)
    if (known) known.units += units
    else list.push({ height, units })
    list.sort((a, b) => a.height - b.height)
  }
  /** The lots a claim of `product` may draw on, per coin (its own lots, which the draw takes from): together never less than `held`. */
  const lotsFor = (product: string, held: Map<string, bigint>, height: number): Map<string, Lot[]> => {
    const all = new Map<string, Lot[]>()
    for (const [denom, units] of held) {
      const list = capLots(product, denom, units)
      const known = list.reduce((sum, lot) => sum + lot.units, 0n)
      // Every increase adds its lot, so this only covers a contribution no lot names: dated now (valued at the claim's block only).
      if (known < units) list.push({ height, units: units - known })
      if (list.length > 0) all.set(denom, list)
    }
    return all
  }
  /**
   * CR-2: per contract, the cross-coin draws of its capped payouts that are still open, oldest first: `units` of the payout's coin
   * (a loan), and per denomination the contribution units it took (the collateral).
   */
  const liens = new Map<string, Lien[]>()
  /**
   * CR-2 (fix round, VERIFY2 H1; round 5 L, docs/ownfunds-made-units.md 1.12): a later own debit into the same contract in a lien's coin may
   * be a loan's repay (its collateral is the account's again, whatever its price did) or the second leg of a round trip through a FIN pair
   * or a pool (the received coin put in again). Nothing tells them apart, so the contribution holds the debit's own units, what truly went
   * in, and the link says which collateral they may stand for instead. A payout books whichever form is worth more to it, never both
   * (`exercise`); what the collateral is worth beyond the units at that payout's block is a price move between two blocks of the contract's
   * payouts, as a claim's better block is, and draws on the same budget (`liftLeft`). Before round 5 a repay put the collateral back with
   * no price and no budget, so loops booked at one price and repaid at another made own value of any size.
   */
  const links = new Map<string, Link[]>()
  /** A part `num / den` of a map of units, rounded down; what it leaves is taken out of the map. */
  const split = (map: Map<string, bigint>, share: Share): Map<string, bigint> => {
    const part = new Map<string, bigint>()
    for (const [denom, units] of map) {
      const taken = scale(units, share)
      part.set(denom, taken)
      map.set(denom, units - taken)
    }
    return part
  }
  /**
   * CR-2 (round 5 L; since the review of 769a7c6): a part `num / den` of a lien's or a link's collateral (`charged` false) or of its strike
   * (`charged` true), taken out of it: at a repay, a booking of part of a link, a link taken again (not where booked collateral goes back
   * to its link in `settleLinks`: no cut). Either side may be booked while the other never is (a repay of fewer units than one unit of
   * collateral stands for took none of it, and the rest kept all of it for less), so each side holds on its own, as `splitGiven` does: each
   * gets at most its share of the collateral it gives back (rounded down) and at least its share of the strike it is charged at (rounded up).
   */
  const cut = (map: Map<string, bigint>, share: Share, charged: boolean): Map<string, bigint> => {
    const part = new Map<string, bigint>()
    for (const [denom, units] of map) {
      const down = scale(units, share)
      const up = min(units, ceilDiv(units * share.num, share.den))
      part.set(denom, charged ? up : down)
      map.set(denom, units - (charged ? down : up))
    }
    return part
  }
  /**
   * Round 6 G: a part of what a loan's draw took, taken out of it. Either side of a cut may be repaid while the other never is (returned one
   * for one, or still open), so each side holds on its own: the part and what stays each give back at most their share of every step and
   * made coin (rounded down) and are charged at least their share of the worth (rounded up). What a cut leaves between them (a unit of a step
   * or coin, of the worth) neither gives back, and both charge.
   */
  const splitGiven = (given: Given | undefined, share: Share): Given | undefined => {
    if (!given) return undefined
    const down = (amount: bigint) => scale(amount, share)
    const up = (amount: bigint) => min(amount, ceilDiv(amount * share.num, share.den))
    const worth = up(given.worth)
    given.worth -= down(given.worth)
    const made = new Map<string, bigint>()
    for (const [coin, units] of given.made) {
      made.set(coin, down(units))
      given.made.set(coin, units - up(units))
    }
    return {
      steps: given.steps.map(step => {
        const units = down(step.units)
        step.units -= up(step.units)
        return { units, undo: step.undo }
      }),
      made,
      worth,
    }
  }
  /** Round 6 G: while a loan's draw runs, the steps it takes of made units' structures (`stakeOf`, `settleRefs`, `carriedIn`, `dropParked`). */
  let recording: Given['steps'] | undefined
  const record = (units: bigint, undo: (n: bigint) => void) => {
    if (recording && units > 0n) recording.push({ units, undo })
  }
  /** CR-2: an own debit of `amount` in `denom` into `product` repays its open liens in that coin, oldest first: one link a lien. */
  const release = (product: string, denom: string, amount: bigint, height: number) => {
    const open = liens.get(product)
    if (!open) return
    let left = amount
    const linked = links.get(product) ?? []
    for (const lien of open) {
      if (left <= 0n) break
      if (lien.denom !== denom || lien.units <= 0n) continue
      const repaid = min(left, lien.units)
      const share = { num: repaid, den: lien.units }
      linked.push({ collateral: cut(lien.taken, share, false), strike: cut(lien.strike, share, true), repay: { denom, units: repaid }, height, given: splitGiven(lien.given, share) })
      lien.units -= repaid
      left -= repaid
    }
    liens.set(product, open.filter(lien => lien.units > 0n))
    links.set(product, linked)
  }
  /**
   * Round 5 P (docs/ownfunds-made-units.md 1.12), the principal both budgets are a part of: the most the Reserve's funding had inside the
   * sub-wallet at one time. `flows` is what the Reserve funded (`in`) and the own value that left for the public, a fee, the Reserve or
   * another sub-wallet (of a coin no market prices, the made units leave as the basis they carried; units nothing values as themselves).
   * A count reads them in chain order: a funding adds its part; what leaves takes its own coin first, the newest part first, and then, at
   * the block it left, its RUNE value out of the other parts, whatever coin the value left in. `peaks` are the most that was inside at one
   * time (none holds as much of every coin as another): value shielded with its gains is no new principal when it is funded again, and
   * takes none away.
   */
  const flows: Array<{ in: boolean } & Funding> = []
  type Count = { next: number; inside: Funding[]; peaks: Funding[][] }
  /** `exact` prices what left in another coin; `least` counts such an outflow as all there was (no lookup; never more than `exact`). */
  const least: Count = { next: 0, inside: [], peaks: [] }
  const exact: Count = { next: 0, inside: [], peaks: [] }
  const toleranceBudget: Budget = { bps: TOLERANCE_BUDGET_BPS, charged: new Map() }
  const liftBudget: Budget = { bps: LIFT_BUDGET_BPS, charged: new Map() }
  const loans: Loan[] = []

  /**
   * A debit: own value first (capped at what there is), then foreign; what neither holds is debt. Returns the own part, and of it the units
   * the same-action rule did not make (`free`; every own unit of a coin a market may price is).
   *
   * Of a coin no market prices, which own units leave first depends on where they go (docs/ownfunds-made-units.md 1.4, D4), so that the
   * units that keep their worth there leave and the others stay where they keep theirs: units with no known maker always first (no basis,
   * never attested); into a contract (`into`), the units that contract made itself (parked there, their basis kept), then free units
   * (valued there at a price), then other makers' units (carried, their basis frozen until they come back), but (round 5 D, `unpriced`) these
   * before free units where no market prices the coin: there a free unit brings nothing back (P1 off), and theirs bring their basis. A
   * self-only contract takes free units first all the same (its share counts them, not other makers'); to the Reserve (`reserve`),
   * the units the Reserve takes as own (free units, then a self-only contract's made units, R1) before the rest; anywhere else, made units
   * before free units. `here` is how many of the own part `into` made itself, `makers` how many each other contract made (D3: their pools'
   * cover leaves with them), and `attested` how many the Reserve takes as own (R1; every own unit of any other coin).
   */
  const spend = (denom: string, amount: bigint, into?: string, reserve = false, unpriced = false): {
    own: bigint; free: bigint; here: bigint; makers: Map<string, bigint>; attested: bigint
  } => {
    const fromOwn = min(get(own, denom), amount)
    let fromFree = fromOwn
    let here = 0n
    let attested = fromOwn
    const taken = new Map<string, bigint>()
    if (noMarketDenom(denom)) {
      const freeUnits = min(get(freeOwn, denom), get(own, denom))
      const made = get(own, denom) - freeUnits
      const makers = madeBy.get(denom) ?? new Map<string, bigint>()
      // The makers' units never exceed the made units (an own credit repaid a debt instead): the excess is dropped, never counted.
      let known = [...makers.values()].reduce((sum, units) => sum + units, 0n)
      for (const [maker, units] of makers) {
        if (known <= made) break
        const cut = min(units, known - made)
        makers.set(maker, units - cut)
        known -= cut
      }
      let left = fromOwn
      let unknown = made - known
      let free = 0n
      const takeUnknown = () => {
        const units = min(left, unknown)
        unknown -= units
        left -= units
      }
      const takeFree = () => {
        const units = min(left, freeUnits - free)
        free += units
        left -= units
      }
      const takeMaker = (maker: string): bigint => {
        const units = min(left, get(makers, maker))
        if (units <= 0n) return 0n
        makers.set(maker, get(makers, maker) - units)
        left -= units
        return units
      }
      const takeOthers = (skip: (maker: string) => boolean) => {
        for (const maker of [...makers.keys()]) {
          if (left <= 0n) break
          if (skip(maker)) continue
          const units = takeMaker(maker)
          if (units > 0n) bump(taken, maker, units)
        }
      }
      if (reserve) {
        takeFree()
        let trusted = 0n
        for (const maker of [...makers.keys()]) {
          if (left <= 0n) break
          if (!selfOnlyMakers.has(maker)) continue
          const units = takeMaker(maker)
          trusted += units
          if (units > 0n) bump(taken, maker, units)
        }
        attested = free + trusted
        takeUnknown()
        takeOthers(() => false)
      } else if (into !== undefined) {
        takeUnknown()
        here = takeMaker(into)
        if (!unpriced) takeFree()
        takeOthers(maker => maker === into)
        takeFree()
      } else {
        takeUnknown()
        takeOthers(() => false)
        takeFree()
      }
      fromFree = free
      freeOwn.set(denom, freeUnits - free)
      for (const [maker, units] of makers) if (units <= 0n) makers.delete(maker)
      if (makers.size > 0) madeBy.set(denom, makers)
      else madeBy.delete(denom)
    }
    own.set(denom, get(own, denom) - fromOwn)
    const rest = amount - fromOwn
    const fromForeign = min(get(foreign, denom), rest)
    foreign.set(denom, get(foreign, denom) - fromForeign)
    if (rest > fromForeign) debt.set(denom, get(debt, denom) + rest - fromForeign)
    return { own: fromOwn, free: fromFree, here, makers: taken, attested }
  }
  /** A credit of `amount`, `ownPart` of it own; value an earlier debit already spent is repaid from the own part first. */
  const receive = (denom: string, amount: bigint, ownPart: bigint) => {
    let ownValue = ownPart
    let foreignValue = amount - ownPart
    const owed = get(debt, denom)
    if (owed > 0n) {
      const repaid = min(owed, amount)
      const fromOwn = min(ownValue, repaid)
      ownValue -= fromOwn
      foreignValue -= repaid - fromOwn
      debt.set(denom, owed - repaid)
    }
    own.set(denom, get(own, denom) + ownValue)
    foreign.set(denom, get(foreign, denom) + foreignValue)
  }

  // --- the reference price of a payout in another denomination -------------------------------------------------------------
  const priceCache = new Map<string, PriceRange | undefined>()
  let lookups = 0
  /** The price buckets (`denom@bucket`) a lookup was counted for: a price and a "no market" of one bucket are one question. */
  const asked = new Set<string>()
  const bucketKey = (denom: string, height: number): string => `${denom}@${Math.floor(height / PRICE_BUCKET_BLOCKS)}`
  /**
   * Whether the reading may ask the reference about `denom` at `height`. K-N3: only a question the reference must put to THORNode counts
   * against the bound; an answer from its recordings is free, so a busy account's newest payouts are priced whatever its history holds.
   */
  const mayAsk = (denom: string, height: number): boolean => {
    const key = bucketKey(denom, height)
    if (asked.has(key) || options.prices?.recorded?.(denom, height) === true) return true
    if (lookups >= (options.maxPriceLookups ?? MAX_PRICE_LOOKUPS)) return false
    lookups++
    asked.add(key)
    return true
  }
  const positive = (price: Rational): boolean => price.num > 0n && price.den > 0n
  /** The price of a denomination around a block: its range (the ends are the worse and the better for the sub-wallet's own value). */
  const priceOf = async (denom: string, height: number): Promise<PriceRange | undefined> => {
    if (denom === 'rune') return RUNE_PRICE
    const key = bucketKey(denom, height)
    if (priceCache.has(key)) return priceCache.get(key)
    if (!options.prices) return undefined
    if (!mayAsk(denom, height)) return undefined
    const raw = await options.prices.runePrice(denom, height).catch(() => undefined)
    let range: PriceRange | undefined
    if (raw) {
      const ends = 'low' in raw ? raw : { low: raw, high: raw }
      if (positive(ends.low) && positive(ends.high)) {
        range = ends.low.num * ends.high.den <= ends.high.num * ends.low.den ? ends : { low: ends.high, high: ends.low }
      }
    }
    priceCache.set(key, range)
    return range
  }
  /**
   * FINAL-REVIEW1-FIX node, as FINAL-REVIEW2-FIX node made it explicit: whether no market prices `denom` at `height`: a denomination no pool
   * can name, and the reference says that no sample its price would use prices it, each read in full (`PriceReference.noMarket`). A miss
   * (a pruned height, a FIN read that did not answer, an RPC behind the block, a source with no answer), the lookup bound, a reference that
   * cannot say and no reference at all are no such answer: the cap decides (before, a price that could not be read counted as none).
   */
  const marketCache = new Map<string, boolean>()
  const noMarket = async (denom: string, height: number): Promise<boolean> => {
    if (!noMarketDenom(denom) || !options.prices?.noMarket) return false
    const key = bucketKey(denom, height)
    const known = marketCache.get(key)
    if (known !== undefined) return known
    const answer = mayAsk(denom, height) ? (await options.prices.noMarket(denom, height).catch(() => undefined)) === true : false
    marketCache.set(key, answer)
    return answer
  }
  /** FINAL-REVIEW2-FIX node: whether `contract` is one of FIN's pairs of Rujira's own at `height` (an order book; no reference: none). */
  const pairCache = new Map<string, boolean>()
  const finPair = async (contract: string, height: number): Promise<boolean> => {
    const key = `${contract}@${height}`
    const known = pairCache.get(key)
    if (known !== undefined) return known
    const answer = options.prices?.finPair ? await options.prices.finPair(contract, height).catch(() => false) : false
    pairCache.set(key, answer)
    return answer
  }
  /** One unit of `coin` in `denom` at block `at`: what is held at the lower end of its price, the coin paid at the higher. */
  const rateOf = async (coin: string, denom: string, at: number, price = priceOf): Promise<Rational | undefined> => {
    const target = await price(denom, at)
    const own = target ? await price(coin, at) : undefined
    return target && own ? { num: own.low.num * target.high.den, den: own.low.den * target.high.num } : undefined
  }
  /** Whether a price of `denom` at `height` costs no lookup: RUNE, already asked or cached, or recorded by the reference. */
  const freePrice = (denom: string, height: number): boolean => {
    const key = bucketKey(denom, height)
    return denom === 'rune' || priceCache.has(key) || asked.has(key) || options.prices?.recorded?.(denom, height) === true
  }
  let betweenLookups = 0
  /** A price between an order's two ends: free as `freePrice` says, else one of BETWEEN_PRICE_LOOKUPS (never one of MAX_PRICE_LOOKUPS). */
  const priceBetween = async (denom: string, height: number): Promise<PriceRange | undefined> => {
    if (!freePrice(denom, height)) {
      if (!options.prices || betweenLookups >= BETWEEN_PRICE_LOOKUPS) return undefined
      betweenLookups++
      asked.add(bucketKey(denom, height))
    }
    return priceOf(denom, height)
  }
  const chunkBest = new Map<string, { rate: Rational; at: number } | null>()
  /**
   * Round 6 W (docs/ownfunds-made-units.md 1.13): the best rate of `coin` in `denom` at any block of an order's life, from its placement
   * `from` to the bucket before its claim `to` (the claim's own block is the caller's): the placement's block as before, and every bucket
   * between, each the market's own price of that hour. An order may have filled at any of them. Buckets a light node recorded (or this reading
   * asked already) cost nothing; of the others at most BETWEEN_PRICE_LOOKUPS, spread evenly. Ties keep the newest block.
   */
  const bestRate = async (coin: string, denom: string, from: number, to: number): Promise<{ rate: Rational; at: number } | undefined> => {
    let best: { rate: Rational; at: number } | undefined
    const consider = (rate: Rational | undefined, at: number) => {
      if (rate && (!best || !above(best.rate, rate))) best = { rate, at }
    }
    consider(await rateOf(coin, denom, from), from)
    const first = Math.floor(from / PRICE_BUCKET_BLOCKS) + 1
    const last = Math.floor(to / PRICE_BUCKET_BLOCKS) - 1
    const lacking: number[] = []
    const free = (bucket: number) => freePrice(coin, bucket * PRICE_BUCKET_BLOCKS) && freePrice(denom, bucket * PRICE_BUCKET_BLOCKS)
    for (let bucket = first; bucket <= last;) {
      const chunk = Math.floor(bucket / BETWEEN_CHUNK_BUCKETS)
      const [start, end] = [chunk * BETWEEN_CHUNK_BUCKETS, chunk * BETWEEN_CHUNK_BUCKETS + BETWEEN_CHUNK_BUCKETS - 1]
      const key = `${coin}>${denom}@${chunk}`
      if (start >= first && end <= last && chunkBest.has(key)) {
        const known = chunkBest.get(key)
        if (known) consider(known.rate, known.at)
        bucket = end + 1
        continue
      }
      let whole = start >= first && end <= last
      let inChunk: { rate: Rational; at: number } | undefined
      for (; bucket <= Math.min(end, last); bucket++) {
        if (!free(bucket)) {
          lacking.push(bucket)
          whole = false
          continue
        }
        const at = bucket * PRICE_BUCKET_BLOCKS
        const rate = await rateOf(coin, denom, at, priceBetween)
        if (rate && (!inChunk || !above(inChunk.rate, rate))) inChunk = { rate, at }
      }
      if (inChunk) consider(inChunk.rate, inChunk.at)
      if (whole) chunkBest.set(key, inChunk ?? null)
    }
    const room = BETWEEN_PRICE_LOOKUPS - betweenLookups
    const picks = lacking.length <= room ? lacking : Array.from({ length: Math.max(room, 0) }, (_, i) => lacking[Math.floor(((2 * i + 1) * lacking.length) / (2 * room))])
    for (const bucket of picks) consider(await rateOf(coin, denom, bucket * PRICE_BUCKET_BLOCKS, priceBetween), bucket * PRICE_BUCKET_BLOCKS)
    return best
  }
  /** The principal's own price questions: beyond those the payouts ask anyway, at most PRINCIPAL_PRICE_LOOKUPS. */
  let principalLookups = 0
  const principalPrice = async (denom: string, height: number): Promise<PriceRange | undefined> => {
    if (denom !== 'rune' && !priceCache.has(bucketKey(denom, height)) && !asked.has(bucketKey(denom, height)) &&
      options.prices?.recorded?.(denom, height) !== true && principalLookups++ >= PRINCIPAL_PRICE_LOOKUPS) return undefined
    return priceOf(denom, height)
  }
  const sumOf = (parts: readonly Funding[]): Map<string, bigint> => {
    const sum = new Map<string, bigint>()
    for (const part of parts) bump(sum, part.denom, part.units)
    return sum
  }
  const covers = (a: readonly Funding[], b: readonly Funding[]): boolean => {
    const sum = sumOf(a)
    return [...sumOf(b)].every(([denom, units]) => get(sum, denom) >= units)
  }
  /** `count` brought up to the flows so far (`priced`: what left in another coin at the prices of its block; else it clears the count). */
  const countUp = async (count: Count, priced: boolean) => {
    for (; count.next < flows.length; count.next++) {
      const flow = flows[count.next]
      if (flow.in) {
        count.inside.push({ denom: flow.denom, units: flow.units, height: flow.height })
        if (count.peaks.some(peak => covers(peak, count.inside))) continue
        count.peaks = count.peaks.filter(peak => !covers(count.inside, peak))
        count.peaks.push(count.inside.map(part => ({ ...part })))
        continue
      }
      let rest = flow.units
      const take = (part: Funding, units: bigint) => { part.units -= units }
      for (let index = count.inside.length - 1; index >= 0 && rest > 0n; index--) {
        const part = count.inside[index]
        if (part.denom !== flow.denom) continue
        const units = min(part.units, rest)
        take(part, units)
        rest -= units
      }
      count.inside = count.inside.filter(part => part.units > 0n)
      if (rest <= 0n || count.inside.length === 0) continue
      // What left at the higher end of its price, the parts it takes at the lower: never less than it was worth.
      const price = priced ? await principalPrice(flow.denom, flow.height) : undefined
      if (!price) {
        count.inside = []
        continue
      }
      let value = ceilDiv(rest * price.high.num, price.high.den)
      for (let index = count.inside.length - 1; index >= 0 && value > 0n; index--) {
        const part = count.inside[index]
        const at = await principalPrice(part.denom, flow.height)
        const units = at ? min(part.units, ceilDiv(value * at.low.den, at.low.num)) : part.units
        take(part, units)
        if (at) value -= min(value, worthOf(units, at.low))
      }
      count.inside = count.inside.filter(part => part.units > 0n)
    }
  }
  /** The price a reading values a part of `denom` funded at `at` with: the payout's block, or (`funded`) the funding's if that is more. */
  const partPrice = async (denom: string, at: number, height: number, funded: boolean): Promise<Rational | undefined> => {
    const now = await principalPrice(denom, height)
    if (!funded || denom === 'rune') return now?.low
    const then = await principalPrice(denom, at)
    return then && (!now || above(then.low, now.low)) ? then.low : now?.low
  }
  /** The most any peak of `count` is worth, in RUNE: at the payout's block, or (`funded`) each part at its own funding's if that is more. */
  const principalOf = async (count: Count, height: number, funded: boolean): Promise<Grant> => {
    let most: Grant = { parts: [], value: 0n, values: [] }
    for (const peak of count.peaks) {
      let value = 0n
      const values = peak.map(() => 0n)
      for (const [denom, units] of sumOf(peak)) {
        if (!funded || denom === 'rune') {
          const price = await partPrice(denom, height, height, false)
          value += worthOf(units, price)
          for (const [index, part] of peak.entries()) if (part.denom === denom) values[index] = worthOf(part.units, price)
          continue
        }
        for (const [index, part] of peak.entries()) {
          if (part.denom !== denom) continue
          values[index] = worthOf(part.units, await partPrice(denom, part.height, height, true))
          value += values[index]
        }
      }
      if (value > most.value) most = { parts: peak, value, values }
    }
    return most
  }
  /** Round 6 (1.13 P): what a basket is worth in RUNE, valued as a reading values the principal. */
  const basketValue = async (basket: Basket, height: number, funded: boolean): Promise<bigint> => {
    let value = 0n
    for (const part of basket.values()) {
      if (part.units <= 0n) continue
      const price = await partPrice(part.denom, part.height, height, funded)
      if (price) value += ceilDiv(part.units * price.num, price.den * BASKET_SCALE)
    }
    return value
  }
  /** A part of the principal by its funding (`denom@height`); RUNE is one part. */
  const keyOf = (part: { denom: string; height: number }): string => (part.denom === 'rune' ? 'rune' : `${part.denom}@${part.height}`)
  /** Round 7 (1.14 P): a peak's parts by `keyOf`, and its name (what a budget keeps what it gave against it under). */
  const peakOf = (parts: readonly Funding[]): { name: string; parts: Map<string, Funding> } => {
    const byPart = new Map<string, Funding>()
    for (const part of parts) {
      const known = byPart.get(keyOf(part))
      if (known) known.units += part.units
      else byPart.set(keyOf(part), { ...part })
    }
    return { name: [...byPart].sort(byKey).map(([key, part]) => `${key}=${part.units}`).join(','), parts: byPart }
  }
  /** Round 7 (1.14 P): the record each basket `charge` returned was added to (`giveBack` takes it out of there). */
  const chargedBy = new WeakMap<Basket, Charged>()
  /**
   * `rune` of a budget given by `grant`: that share of the peak it was measured against, kept in its parts' units, and (round 7) in RUNE at
   * this block, under that peak. Returns what it added.
   */
  const charge = (budget: Budget, grant: Grant | undefined, rune: bigint): Basket => {
    const added: Basket = new Map()
    if (!grant || rune <= 0n || grant.value <= 0n) return added
    const peak = peakOf(grant.parts)
    let record = budget.charged.get(peak.name)
    if (!record) budget.charged.set(peak.name, record = { parts: peak.parts, used: new Map() })
    for (const [index, part] of grant.parts.entries()) {
      const key = keyOf(part)
      const units = ceilDiv(part.units * rune * BASKET_SCALE, grant.value)
      const given = ceilDiv((grant.values[index] ?? 0n) * rune, grant.value)
      for (const basket of [record.used, added]) {
        const known = basket.get(key)
        if (known) {
          known.units += units
          known.rune += given
        } else basket.set(key, { denom: part.denom, height: part.height, units, rune: given })
      }
    }
    chargedBy.set(added, record)
    return added
  }
  /** A share of what a budget gave goes back to it (a booked collateral not used, a tolerance a basis paid after all). */
  const giveBack = (basket: Basket, share: Share) => {
    const record = chargedBy.get(basket)
    for (const [key, part] of basket) {
      const units = scale(part.units, share)
      const rune = scale(part.rune, share)
      part.units -= units
      part.rune -= rune
      const known = record?.used.get(key)
      if (!known) continue
      known.units -= min(units, known.units)
      known.rune -= min(rune, known.rune)
    }
  }
  /**
   * Round 7 (1.14 P): what a budget gave, in RUNE, as a reading that found `grant` values it. What it gave against a peak the grant holds every
   * part of is in those parts' units at this reading's prices (round 6, 1.13 P: it neither reopens nor shrinks when RUNE moves). Of a peak whose
   * parts left (shielded, sent away) and whose place a later peak in other coins took, the parts still held count so, and what it gave of the
   * parts that left counts as given of the grant's other parts, up to what it gave of them: their value at the better of their funding's price
   * and this block's, and never less than in RUNE when it was given (where no price names them now). A cycle through another coin, and that
   * coin's fall after it left, reopen nothing; a part the reading cannot price counts what it was given at, never 0.
   */
  const usedOf = async (budget: Budget, grant: Grant, height: number, funded: boolean): Promise<bigint> => {
    const holds = peakOf(grant.parts).parts
    const kept: Basket = new Map()
    let used = 0n
    for (const record of budget.charged.values()) {
      const all = [...record.parts].every(([key, part]) => (record.used.get(key)?.units ?? 0n) <= 0n || (holds.get(key)?.units ?? 0n) >= part.units)
      if (all) {
        for (const [key, part] of record.used) {
          const known = kept.get(key)
          if (known) known.units += part.units
          else kept.set(key, { ...part })
        }
        continue
      }
      let inside = 0n
      let gone = 0n
      let given = 0n
      let fraction: Share | undefined
      for (const [key, part] of record.parts) {
        const entry = record.used.get(key)
        if (!entry || entry.units <= 0n || part.units <= 0n) continue
        fraction ??= { num: entry.units, den: part.units * BASKET_SCALE }
        const both = min(part.units, holds.get(key)?.units ?? 0n)
        const units = (entry.units * both) / part.units
        const now = units > 0n ? await partPrice(part.denom, part.height, height, funded) : undefined
        if (now) inside += ceilDiv(units * now.num, now.den * BASKET_SCALE)
        if (both >= part.units) continue
        const best = await partPrice(part.denom, part.height, height, true)
        if (best) gone += ceilDiv((entry.units - units) * best.num, best.den * BASKET_SCALE)
        given += ceilDiv(entry.rune * (part.units - both), part.units)
      }
      let beyond = 0n
      for (const [key, part] of holds) {
        const rest = part.units - min(part.units, record.parts.get(key)?.units ?? 0n)
        if (rest > 0n) beyond += worthOf(rest, await partPrice(part.denom, part.height, height, funded))
      }
      const replaced = fraction ? ceilDiv(beyond * fraction.num, fraction.den) : 0n
      const left = gone > given ? gone : given
      used += inside + (replaced < left ? replaced : left)
    }
    return used + (await basketValue(kept, height, funded))
  }
  /**
   * What is left of a budget of `bps` of the principal for a payout at `height` that asks `need` of it, in RUNE (at most `need`). Each
   * reading of the principal is at most the next one, and the next is only made when the one before does not cover the need (a price is a
   * question to THORNode): what left in another coin as all there was, at the payout's prices; at its own price then; each part at its own
   * funding's price where that is more (the coin funded fell since, or no price names it now). Round 5 P: no price of the reading's own
   * height, so a reading at any later block finds the same.
   */
  const budgetLeft = async (budget: Budget, need: bigint, height: number): Promise<{ room: bigint; grant?: Grant }> => {
    let best: { room: bigint; grant?: Grant } = { room: 0n }
    if (need <= 0n) return best
    for (const [count, priced, funded] of [[least, false, false], [exact, true, false], [exact, true, true]] as Array<[Count, boolean, boolean]>) {
      await countUp(count, priced)
      const grant = await principalOf(count, height, funded)
      // Round 6 (1.13 P): what the budget gave is valued as this reading values the principal, in the principal's own coins; round 7 (1.14 P):
      // what it gave against a peak whose coins left, as given of what took their place.
      const left = (grant.value * budget.bps) / 10_000n - (await usedOf(budget, grant, height, funded))
      if (left > best.room) best = { room: left, grant }
      if (best.room >= need) return { room: need, grant: best.grant }
    }
    return best
  }
  /**
   * The claims' tolerance, in RUNE: TOLERANCE_BUDGET_BPS of the principal (`flows`: the most the Reserve's funding had inside at one time)
   * less what capped contract payouts already used. It does not renew: however the value is passed round contracts, in whatever coin it
   * leaves and however often the Reserve funds the sub-wallet again with what came back from it, what the claims were given never exceeds
   * 5 % of the most principal that was inside at once. THORChain's 1 % is the action's own and draws nothing from it (K-N4).
   */
  const toleranceLeft = (need: bigint, height: number) => budgetLeft(toleranceBudget, need, height)
  /** Round 4 R (1.11), round 5 L (1.12): the same of the budget of a price move between two blocks: LIFT_BUDGET_BPS of the same principal. */
  const liftLeft = (need: bigint, height: number) => budgetLeft(liftBudget, need, height)

  /**
   * Own value paid back out of an own input (the own input of a THORChain action, or an orderbook claim's outstanding contribution):
   * `held`, per denomination. A payout of `amount` in `denom` at `height` counts as own
   *
   * - the same denomination one for one, up to what is held in it (no price): a withdrawal, an order returned unfilled,
   *   interest, a refund;
   * - the rest, in another denomination, up to the value of what else is held at the market price of the block (the range
   *   of two hourly samples: what is held at the lower end, the units received at the higher), and at most in the proportion
   *   `msg` of the input that was own (a mixed input pays back in that proportion). A denomination with no price is not
   *   proven: nothing of it counts;
   * - plus a tolerance for yield and price: at most `toleranceBps` of the value returned (THORChain's 1 %, a claim's 5 %; none at 0).
   *   A claim's is drawn from the sub-wallet's one budget (toleranceLeft), which does not renew; THORChain's (`renews`) is bounded by the
   *   action alone (K-N4).
   *
   * What is counted takes that much of what is held (the same denomination first, then the others by their value), so one
   * input is never counted twice. A payout that cannot be priced counts nothing and takes nothing.
   */
  const draw = async (held: Map<string, bigint>, msg: Limit, denom: string, amount: bigint, height: number, toleranceBps: bigint,
    onCross?: (units: bigint, taken: Map<string, bigint>, strike: Map<string, bigint>) => void, renews = false, placed?: Map<string, Lot[]>): Promise<bigint> => {
    const same = min(amount, get(held, denom))
    const rest = amount - same
    const limit = typeof msg === 'function' ? msg(rest) : msg ? scale(rest, msg) : rest
    let cross = 0n
    let lifted = 0n
    let liftGrant: Grant | undefined
    if (limit > 0n && [...held].some(([other, outstanding]) => other !== denom && outstanding > 0n)) {
      const price = await priceOf(denom, height)
      // Per other coin held: what a unit is worth now, and (a claim) its lots whose own block gives more, the best first. OMK row 3
      // (REVIEW1-node): an order may have filled at any market price between its placement and the claim, so a lot is worth what either
      // block gives; each lot by its own block. Round 4 R (1.11): what the lot's block gives beyond the claim's (the lift, `gain` a unit in
      // RUNE) is drawn from one budget.
      const coins: Array<{ other: string; outstanding: bigint; now: Rational | undefined; target: PriceRange; best: Array<{ lot: Lot; rate: Rational; gain: Rational }> }> = []
      for (const [other, outstanding] of held) {
        if (other === denom || outstanding <= 0n) continue
        const now = await rateOf(other, denom, height)
        let target = price
        const best: Array<{ lot: Lot; rate: Rational; gain: Rational }> = []
        for (const lot of placed?.get(other) ?? []) {
          const found = lot.height < height ? await bestRate(other, denom, lot.height, height) : undefined
          const then = found?.rate
          if (!found || !then || !above(then, now)) continue
          // The claimed coin in RUNE at the claim's block; where no price names it there, at the block that gave the rate.
          const worth = price ?? (await priceOf(denom, found.at))!
          target ??= worth
          const more = now ? { num: then.num * now.den - now.num * then.den, den: then.den * now.den } : then
          best.push({ lot, rate: then, gain: { num: more.num * worth.high.num, den: more.den * worth.high.den } })
        }
        if (!target || (!now && best.length === 0)) continue
        coins.push({ other, outstanding, now, target, best: best.sort((a, b) => (above(a.rate, b.rate) ? -1 : above(b.rate, a.rate) ? 1 : a.lot.height - b.lot.height)) })
      }
      type Slice = { units: bigint; value: bigint; lift: bigint; lot?: Lot }
      /** Each coin's units by what they give, the best first, with `room` RUNE of lifts in all: beyond it a unit is worth the claim's block. */
      const plan = (room: bigint | undefined) => {
        let left = room
        return coins.map(({ other, outstanding, now, target, best }) => {
          const slices: Slice[] = []
          let open = outstanding
          for (const { lot, rate, gain } of best) {
            let units = min(lot.units, open)
            if (left !== undefined) units = min(units, (left * gain.den) / gain.num)
            if (units <= 0n) continue
            const lift = ceilDiv(units * gain.num, gain.den)
            slices.push({ units, value: worthOf(units, rate), lift, lot })
            if (left !== undefined) left -= min(left, lift)
            open -= units
          }
          if (open > 0n && now) slices.push({ units: open, value: worthOf(open, now), lift: 0n })
          return { other, outstanding, target, slices, value: slices.reduce((sum, slice) => sum + slice.value, 0n) }
        })
      }
      /** What a payout takes of a plan: every coin gives its share of the value, the units that give most first (the fewest units go). */
      const take = (from: ReturnType<typeof plan>) => {
        const total = from.reduce((sum, coin) => sum + coin.value, 0n)
        const counted = min(limit, total)
        const taken = from.flatMap(({ other, outstanding, target, slices, value }) => {
          if (counted <= 0n || value <= 0n) return []
          const share = ceilDiv(value * counted, total)
          let due = share
          let units = 0n
          let lift = 0n
          const used: Array<{ lot: Lot; units: bigint }> = []
          for (const slice of slices) {
            if (due <= 0n) break
            const whole = slice.value <= due
            const part = whole ? slice.units : min(slice.units, slices.length === 1 ? ceilDiv(slice.units * counted, total) : ceilDiv(slice.units * due, slice.value))
            units += part
            lift += whole ? slice.lift : ceilDiv(slice.lift * due, slice.value)
            if (slice.lot) used.push({ lot: slice.lot, units: part })
            due -= min(due, slice.value)
          }
          return [{ other, units: min(outstanding, units), lift, used, strike: ceilDiv(share * target.high.num, target.high.den) }]
        })
        return { counted, taken, lift: taken.reduce((sum, coin) => sum + coin.lift, 0n) }
      }
      let drawn = take(plan(undefined))
      if (drawn.lift > 0n) {
        const { room, grant } = await liftLeft(drawn.lift, height)
        liftGrant = grant
        if (room < drawn.lift) drawn = take(plan(room))
      }
      cross = drawn.counted
      lifted = drawn.lift
      if (cross > 0n) {
        for (const { other, units, used } of drawn.taken) {
          held.set(other, get(held, other) - units)
          for (const { lot, units: gone } of used) lot.units -= gone
        }
        const taken = drawn.taken.filter(({ units }) => units > 0n)
        onCross?.(cross, new Map(taken.map(({ other, units }) => [other, units] as [string, bigint])),
          new Map(taken.map(({ other, strike }) => [other, strike] as [string, bigint])))
      }
    }
    const base = same + cross
    let tolerance = 0n
    const room = limit - cross
    if (toleranceBps > 0n && base > 0n && room > 0n) {
      const price = await priceOf(denom, height)
      if (price) {
        tolerance = min(room, (base * toleranceBps) / 10_000n)
        if (!renews) {
          const { room: budget, grant } = await toleranceLeft(ceilDiv(tolerance * price.high.num, price.high.den), height)
          tolerance = min(tolerance, (budget * price.high.den) / price.high.num)
          charge(toleranceBudget, grant, ceilDiv(tolerance * price.high.num, price.high.den))
        }
      }
    }
    if (same > 0n) held.set(denom, get(held, denom) - same)
    charge(liftBudget, liftGrant, lifted)
    return base + tolerance
  }

  /**
   * CR-2 (round 5 L, docs/ownfunds-made-units.md 1.12): before a payout of `product` in `denom` draws on its contribution `held`, each link
   * whose collateral is worth more to it than the debit's own units is booked as that collateral. What it is worth in the payout's coin is as
   * `draw` values it (a claim: the units at the better block); what the collateral is worth beyond the units, in RUNE at this block (the
   * collateral at the lower end, the units at the higher, as the lien was struck: nothing while the prices are the same), draws on the lift
   * budget, and beyond the budget only the part it covers is booked. Where a price is missing the collateral counts what the loan drew of it
   * and the units nothing: never booked for nothing. A payout in the units' own coin (the loan taken again), and one of FIN's pairs (an order
   * book lends nothing), need only what the units do not cover (`short`); any other payout takes the collateral first, or a deposit withdrawn
   * in parts would leave part of it behind. What it booked and did not use goes back (`settleLinks`). Returns what it booked.
   */
  type Booked = { link: Link; part: Link; used: Basket; basis: bigint }
  /**
   * Round 6 L (1.13): what of a coin the links of `product` may hold as their units: the contribution's plain units (`free`), and for a link
   * whose units a pool's basis took, that basis beyond what the links with no pool need of the plain ones.
   */
  const linkRoom = (product: string, link: Link, free: Map<string, bigint>): { plain: bigint; basis: bigint } => {
    const coin = link.repay.denom
    if (!link.pool) return { plain: get(free, coin), basis: 0n }
    const needed = (links.get(product) ?? []).reduce((sum, other) => (other !== link && !other.pool && other.repay.denom === coin ? sum + other.repay.units : sum), 0n)
    const plain = get(free, coin) > needed ? get(free, coin) - needed : 0n
    return { plain, basis: get(link.pool.basis, coin) }
  }
  const exercise = async (product: string, held: Map<string, bigint>, denom: string, want: bigint, height: number, better: boolean, book: boolean, onlyGiven = false, redeemed?: ReadonlyMap<Pool, bigint>): Promise<Booked[]> => {
    const open = links.get(product)
    const booked: Booked[] = []
    if (!open?.length || want <= 0n) return booked
    const worth = async (coin: string, units: bigint, at: number): Promise<bigint> => (coin === denom ? units : worthOf(units, await rateOf(coin, denom, at)))
    const view = ordinaryOf(product, held)
    // Round 6 (1.13 L): a link's own units are plain units of the contribution: never made units of another contract carried in (worth their basis).
    const free = plainOf(product, held)
    /**
     * What of `want` the contribution does not cover as it is (a claim: its lots at the better block, as `draw` would take them). Round 7 (1.14
     * G): with the share of the basis of the pools the message redeems (their units sent back for it): steps 1 and 5 pay the payout out of it.
     */
    const uncovered = async (): Promise<bigint> => {
      let covered = 0n
      for (const [pool, units] of redeemed ?? []) {
        if (pool.units <= 0n) continue
        for (const [coin, basis] of pool.basis) if (basis > 0n) covered += await worth(coin, scale(basis, { num: min(units, pool.units), den: pool.units }), height)
      }
      for (const [coin, units] of view) {
        if (units <= 0n) continue
        if (!better || coin === denom) {
          covered += await worth(coin, units, height)
          continue
        }
        let rest = units
        const values: Array<{ units: bigint; value: bigint }> = []
        for (const lot of lotsFor(product, held, height).get(coin) ?? []) {
          const now = await worth(coin, lot.units, height)
          // Round 6 W (1.13): any block of the order's life, as `draw` values it.
          const then = lot.height < height ? worthOf(lot.units, (await bestRate(coin, denom, lot.height, height))?.rate) : 0n
          values.push({ units: lot.units, value: then > now ? then : now })
        }
        for (const lot of values.sort((a, b) => (a.value * b.units > b.value * a.units ? -1 : 1))) {
          const part = min(rest, lot.units)
          covered += (lot.value * part) / lot.units
          rest -= part
        }
      }
      return want > covered ? want - covered : 0n
    }
    let short: bigint | undefined
    let gained = 0n
    for (const link of open) {
      if (onlyGiven && !link.given) continue
      const room = linkRoom(product, link, free)
      if (link.repay.units <= 0n || room.plain + room.basis < link.repay.units) continue
      bump(free, link.repay.denom, -min(link.repay.units, room.plain))
      let base = await worth(link.repay.denom, link.repay.units, height)
      if (better && link.height < height) {
        const then = await worth(link.repay.denom, link.repay.units, link.height)
        if (then > base) base = then
      }
      let value = 0n
      for (const [coin, units] of link.collateral) if (units > 0n) value += await worth(coin, units, height)
      // Round 6 G (1.13): made units a repaid loan gives back are worth themselves in their own coin.
      if (link.given) value += get(link.given.made, denom)
      const gain = value - base
      // Round 6 L (1.13): units a pool's basis holds for the link are booked even at no gain: they are the loan's, never the made units' basis.
      // Not where the message redeems that pool's made units: its payout is the basis coming back (step 1), the link's units in it with it;
      // booked from the basis as well, they would leave it twice and the made units left would stand for less than was paid for them.
      const inBasis = link.pool !== undefined && !redeemed?.has(link.pool) && room.plain < link.repay.units
      if (gain <= 0n && !inBasis) continue
      const weight = gain > 0n ? gain : value
      if (weight <= 0n) continue
      let part: Share = { num: 1n, den: 1n }
      // Round 7 (1.14 G): a link that gives made units back (a loan against them, or a sale of them read as one) is booked only for what of the
      // payout the contribution does not cover, as a payout in the units' own coin: the free units or the deposit beside it come back as
      // themselves, and the repay's units stay what they are.
      if (book || denom === link.repay.denom || link.given !== undefined) {
        short ??= await uncovered()
        if (short <= gained) continue
        part = { num: min(short - gained, weight), den: weight }
      }
      const paid = await priceOf(link.repay.denom, height)
      let cost = paid ? -((link.repay.units * paid.high.num) / paid.high.den) : 0n
      for (const [coin, units] of link.collateral) {
        const price = units > 0n ? await priceOf(coin, height) : undefined
        cost += price ? worthOf(units, price.low) : units > 0n ? get(link.strike, coin) : 0n
      }
      // Round 6 G: and the basis they stand for beyond the collateral, at what the loan drew of it.
      if (link.given) cost += link.given.worth
      let grant: Grant | undefined
      if (cost > 0n) {
        const need = ceilDiv(cost * part.num, part.den)
        const left = await liftLeft(need, height)
        grant = left.grant
        if (left.room < need) part = { num: left.room, den: cost }
      }
      if (part.num <= 0n) continue
      const repaid = min(link.repay.units, ceilDiv(link.repay.units * part.num, part.den))
      const taken: Link = { collateral: cut(link.collateral, part, false), strike: cut(link.strike, part, true), repay: { denom: link.repay.denom, units: repaid }, height: link.height }
      // Round 6 G: what the loan took of made units comes back as it was (the units, their basis, what they were made of).
      const given = splitGiven(link.given, part)
      for (const step of given?.steps ?? []) if (step.units > 0n) step.undo(step.units)
      link.repay.units -= repaid
      // Round 6 L (1.13): the units a pool's basis holds for the link leave the basis (its made units stand for the rest).
      const fromBasis = link.pool ? min(get(link.pool.basis, taken.repay.denom), repaid - min(repaid, room.plain)) : 0n
      if (fromBasis > 0n) link.pool!.basis.set(taken.repay.denom, get(link.pool!.basis, taken.repay.denom) - fromBasis)
      bump(held, taken.repay.denom, -repaid)
      for (const [coin, units] of taken.collateral) {
        placeLot(product, coin, get(held, coin), units, taken.height)
        bump(held, coin, units)
      }
      booked.push({ link, part: taken, used: charge(liftBudget, grant, cost > 0n ? ceilDiv(cost * part.num, part.den) : 0n), basis: fromBasis })
      gained += scale(weight, part)
    }
    return booked
  }
  /**
   * CR-2 (round 5 L): after a settlement, what was booked as collateral and is still an ordinary lot is the debit's own units again (other
   * lots of the coin went first), with its part of the budget; and a link's units the payouts took go with it: where they were paid back one
   * for one (`returned`, per coin) the loan is taken again, its lien open on the same collateral; else the collateral is nobody's claim.
   */
  const settleLinks = (product: string, held: Map<string, bigint>, booked: readonly Booked[], returned: Map<string, bigint>) => {
    // Round 6 (1.13 L): the units another open link of the contract holds as its own are no unused collateral of this one.
    const free = plainOf(product, held)
    for (const link of links.get(product) ?? []) bump(free, link.repay.denom, -link.repay.units)
    for (const { link, part, used, basis } of [...booked].reverse()) {
      let share: Share | undefined
      for (const [coin, units] of part.collateral) if (units > 0n) share = lower(share, shareOf(get(free, coin), units))
      if (!share || share.num <= 0n) continue
      for (const [coin, units] of split(part.collateral, share)) {
        bump(held, coin, -units)
        bump(free, coin, -units)
        bump(link.collateral, coin, units)
      }
      for (const [coin, value] of split(part.strike, share)) bump(link.strike, coin, value)
      const units = scale(part.repay.units, share)
      placeLot(product, link.repay.denom, get(held, link.repay.denom), units, link.height)
      bump(held, link.repay.denom, units)
      link.repay.units += units
      // What the booking took of a pool's basis goes back there.
      const toBasis = min(units, scale(basis, share))
      if (toBasis > 0n && link.pool) bump(link.pool.basis, link.repay.denom, toBasis)
      giveBack(used, share)
    }
    const open = links.get(product)
    if (!open?.length) return
    const left = plainOf(product, held)
    // Round 6 L (1.13): the links whose units a pool's basis took keep them there, after the plain units the others need.
    const basisLeft = new Map<Pool, Map<string, bigint>>()
    const keptOf = new Map<Link, bigint>()
    for (const link of [...open.filter(link => !link.pool), ...open.filter(link => link.pool)]) {
      let kept = min(link.repay.units, get(left, link.repay.denom))
      bump(left, link.repay.denom, -kept)
      if (kept < link.repay.units && link.pool) {
        if (!basisLeft.has(link.pool)) basisLeft.set(link.pool, new Map(link.pool.basis))
        const room = basisLeft.get(link.pool)!
        const more = min(link.repay.units - kept, get(room, link.repay.denom))
        bump(room, link.repay.denom, -more)
        kept += more
      }
      keptOf.set(link, kept)
    }
    const again: Lien[] = []
    for (const link of open) {
      const kept = keptOf.get(link)!
      const gone = link.repay.units - kept
      // A second lock: a link with no units left is never divided by (no test reaches it since the redemption rule of L).
      if (gone <= 0n || link.repay.units <= 0n) continue
      const share = { num: gone, den: link.repay.units }
      const part = { taken: cut(link.collateral, share, false), strike: cut(link.strike, share, true), given: splitGiven(link.given, share) }
      link.repay.units = kept
      const back = link.order ? 0n : min(gone, get(returned, link.repay.denom))
      if (back <= 0n) continue
      bump(returned, link.repay.denom, -back)
      again.push({ denom: link.repay.denom, units: back, taken: cut(part.taken, { num: back, den: gone }, false), strike: cut(part.strike, { num: back, den: gone }, true),
        given: splitGiven(part.given, { num: back, den: gone }) })
    }
    links.set(product, open.filter(link => link.repay.units > 0n))
    if (again.length > 0) liens.set(product, [...again, ...(liens.get(product) ?? [])])
  }

  /**
   * Round 5 C (docs/ownfunds-made-units.md 1.12): a claim at one of FIN's pairs that pays both coins closes an order filled in part, and with
   * an order open on either side the coins do not say which: each coin came one for one out of its own lots (`back`). What is left of the other
   * coin's lots may be the filled order's, and the coin paid the order still open: a link, as a repaid loan's, at the better block. Round 6 E
   * (1.13): the same after any claim, call or action there that took a coin one for one while the other coin's lots stay (a range or an order
   * of the other coin converted and taken out, the order of this coin still resting), at the end of the settlement; an order link.
   */
  const eitherOrder = async (product: string, held: Map<string, bigint>, back: ReadonlyMap<string, bigint>, height: number) => {
    const linked = links.get(product) ?? []
    const plain = plainOf(product, held)
    for (const [denom, units] of [...back].sort(byKey)) {
      const target = await priceOf(denom, height)
      if (!target || units <= 0n) continue
      let due = units
      for (const coin of [...plain.keys()].sort()) {
        if (coin === denom || due <= 0n) continue
        let open = linked.reduce((rest, link) => (link.repay.denom === coin ? rest - link.repay.units : rest), get(plain, coin))
        if (open <= 0n) continue
        const now = await rateOf(coin, denom, height)
        const dated: Array<{ height: number; units: bigint; rate: Rational }> = []
        for (const lot of lotsFor(product, held, height).get(coin) ?? []) {
          const found = lot.height < height ? await bestRate(coin, denom, lot.height, height) : undefined
          const rate = found && above(found.rate, now) ? found.rate : now
          if (rate) dated.push({ height: lot.height, units: lot.units, rate })
        }
        for (const lot of dated.sort((a, b) => (above(a.rate, b.rate) ? -1 : above(b.rate, a.rate) ? 1 : b.height - a.height))) {
          const value = min(due, worthOf(min(lot.units, open), lot.rate))
          if (value <= 0n) continue
          const part = min(min(lot.units, open), ceilDiv(value * lot.rate.den, lot.rate.num))
          linked.push({ collateral: new Map([[denom, value]]), strike: new Map([[denom, ceilDiv(value * target.high.num, target.high.den)]]), repay: { denom: coin, units: part }, height: lot.height, order: true })
          open -= part
          due -= value
        }
      }
    }
    links.set(product, linked)
  }

  // --- docs/ownfunds-made-units.md: one pool per contract and coin (C2), the credits of one message and contract settled together (C1) ---
  const byKey = <T>(a: [string, T], b: [string, T]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
  const positiveIn = (map: Map<string, bigint>): boolean => [...map.values()].some(units => units > 0n)
  const poolOf = (product: string, coin: string, create = false): Pool | undefined => {
    let byCoin = pools.get(product)
    let pool = byCoin?.get(coin)
    if (!pool && create) {
      if (!byCoin) pools.set(product, byCoin = new Map())
      byCoin.set(coin, pool = { basis: new Map(), nested: [], frozen: new Map(), units: 0n, parked: 0n, pending: 0n, frozenUnits: 0n })
    }
    return pool
  }
  /** Of a coin no market prices, the own units `product` made that the account holds now (made, not free). */
  const heldMade = (denom: string, product: string): bigint =>
    min(get(madeBy.get(denom) ?? new Map<string, bigint>(), product), get(own, denom) - min(get(freeOwn, denom), get(own, denom)))
  /** A pool's units the account holds as made units: neither parked nor still to be credited. */
  const heldOf = (pool: Pool): bigint => pool.units - pool.parked - pool.pending
  /** A pool with no units left gives its basis back as ordinary lots (1.5, `prune`); one with no frozen lots either ends. */
  const prune = (product: string, coin: string) => {
    const pool = poolOf(product, coin)
    if (!pool || pool.units > 0n) return
    pool.basis = new Map()
    for (const ref of pool.nested) ref.units = 0n
    pool.nested = []
    pool.parked = 0n
    pool.pending = 0n
    if (positiveIn(pool.frozen)) return
    const byCoin = pools.get(product)!
    byCoin.delete(coin)
    if (byCoin.size === 0) pools.delete(product)
  }
  /**
   * F1, F5: σ of a claim of `denom` at `product` (a FIN pair's proceeds are of the account's offers in the other coins): the lowest own
   * share of what it offered in each other coin since that coin last came back in full. Undefined (nothing counts) with no such offer.
   */
  const offerShare = (product: string, denom: string): Share | undefined => {
    let worst: Share | undefined
    for (const [coin, offer] of offers.get(product) ?? []) if (coin !== denom) worst = lower(worst, shareOf(offer.own, offer.total))
    return worst
  }
  /** The made units of other contracts' pools that the account paid into `product` and that are still there (`carried`), per coin. */
  const carriedUnitsOf = (product: string): Map<string, bigint> => {
    const units = new Map<string, bigint>()
    for (const [coin, list] of carried.get(product) ?? []) for (const entry of list) bump(units, coin, entry.units)
    return units
  }
  /**
   * N2 (docs/ownfunds-made-units.md 4.7): what of `product`'s contribution accrues the yield allowance: its own lots, less the frozen lots
   * of its pools (no claim, 1.7 L3) and the made units carried in (worth only their basis), plus the basis those carry (frozen at their
   * maker, so it accrues once, where the units are).
   */
  const accrualOf = (product: string): Map<string, bigint> | undefined => {
    const held = contributions.get(product)
    if (!held) return undefined
    const base = new Map(held)
    for (const pool of pools.get(product)?.values() ?? []) for (const [coin, units] of pool.frozen) bump(base, coin, -units)
    for (const [coin, list] of carried.get(product) ?? []) {
      for (const entry of list) {
        bump(base, coin, -entry.units)
        for (const [lot, amount] of entry.basis) bump(base, lot, amount)
      }
    }
    for (const [coin, units] of base) if (units < 0n) base.set(coin, 0n)
    return base
  }
  /** The yield allowance of a contract position accrued to `height` on what accrues (`accrualOf`); call before that changes. */
  const accrueContract = (product: string, height: number): Map<string, bigint> => {
    const known = yields.get(`contract:${product}`)
    return known && height <= known.since ? known.accrued : accrue(`contract:${product}`, accrualOf(product), height)
  }
  /** Round 5 B: `more` joins the references `list`, one per entry (a part staked and unstaked again and again has no more than it had). */
  const joinRefs = (list: Ref[], more: readonly Ref[] = []) => {
    const known = new Map<Carried, Ref>()
    for (const ref of [...list.splice(0), ...more]) {
      if (ref.units <= 0n) continue
      const same = known.get(ref.entry)
      if (same) {
        same.units += ref.units
        ref.units = 0n
        continue
      }
      known.set(ref.entry, ref)
      list.push(ref)
    }
  }
  /** Round 5 B: the references followed so far in this reading, and by the event being read (MAX_BASIS_PARTS). */
  let followed = 0
  let followedNow = 0
  /** Round 5 B: a share of references split off (rounded up, so what stays never stands for more): each a new reference to its entry. */
  const splitRefs = (refs: Ref[], share: Share): Ref[] => {
    const parts: Ref[] = []
    for (const ref of refs) {
      const units = min(ref.units, ceilDiv(ref.units * share.num, share.den))
      if (units <= 0n) continue
      if (followed >= MAX_BASIS_PARTS_READING) {
        // Beyond the bound the whole entry ends: each does once, so the work ends too.
        retire([{ ...ref, units: ref.entry.units }])
        ref.units = 0n
        continue
      }
      followed++
      ref.units -= units
      const part: Ref = { ...ref, units }
      ref.entry.refs.push(part)
      parts.push(part)
    }
    joinRefs(refs)
    return parts
  }
  /** F3, K (round 5 O, 1.12): of a coin offered to `product`, units its payouts gave up (an ask that filled) are no open offer of it any more. */
  const sold = (product: string, coin: string, units: bigint) => {
    const offer = offers.get(product)?.get(coin)
    if (offer) offer.out -= min(offer.out, units)
  }
  /** Round 6 G: units a loan's draw counted as sold are offered there again (the loan repaid). */
  const unsell = (product: string, coin: string, units: bigint) => {
    const offer = offers.get(product)?.get(coin)
    if (offer) offer.out = min(offer.total, offer.out + units)
  }
  /** Round 5 B: the units behind `refs` are gone with what was made of them (sent away): no contract pays them back as the account's. */
  const retire = (refs: readonly Ref[]) => {
    for (const ref of refs) {
      const units = min(ref.units, ref.entry.units)
      ref.units = 0n
      if (units <= 0n) continue
      accrueContract(ref.at, now)
      const share = { num: units, den: ref.entry.units }
      for (const [lot, amount] of ref.entry.basis) ref.entry.basis.set(lot, amount - ceilDiv(amount * units, ref.entry.units))
      retire(splitRefs(ref.entry.nested, share))
      ref.entry.units -= units
      const held = contributions.get(ref.at)
      if (held) held.set(ref.coin, get(held, ref.coin) - min(units, get(held, ref.coin)))
    }
  }
  /**
   * D3: `units` of a pool's units left the account: their share of the basis is frozen (rounded up). Returns what it froze: the lots, and the
   * references among the basis (round 5 B), which go on with units carried into another contract (`carry`) and end with any others.
   */
  const freeze = (product: string, coin: string, pool: Pool, units: bigint, carries = false): { basis: Map<string, bigint>; nested: Ref[] } => {
    const moved = new Map<string, bigint>()
    const n = min(units, pool.units)
    if (n <= 0n) return { basis: moved, nested: [] }
    // N2: the allowance accrues on the basis up to now, before part of it is frozen (a frozen basis accrues nothing).
    accrueContract(product, now)
    for (const [lot, amount] of pool.basis) {
      const part = min(amount, ceilDiv(amount * n, pool.units))
      if (part <= 0n) continue
      pool.basis.set(lot, amount - part)
      bump(pool.frozen, lot, part)
      moved.set(lot, part)
    }
    const nested = splitRefs(pool.nested, { num: n, den: pool.units })
    pool.units -= n
    pool.frozenUnits += n
    prune(product, coin)
    if (!carries) retire(nested)
    return { basis: moved, nested }
  }
  /**
   * D3: no pool of `coin` holds more units as made than the account holds of its maker (what a debit took left the account). Returns the
   * lots it froze: what the units that left stood for.
   */
  const syncPools = (coin: string): Map<string, bigint> => {
    const left = new Map<string, bigint>()
    for (const [product, byCoin] of [...pools]) {
      const pool = byCoin.get(coin)
      if (!pool) continue
      const gone = heldOf(pool) - heldMade(coin, product)
      if (gone > 0n) for (const [lot, units] of freeze(product, coin, pool, gone).basis) bump(left, lot, units)
    }
    return left
  }
  /**
   * D3 into another contract: made units of `maker`'s pool the account paid into `product` freeze their basis share, which is kept with
   * them (`carried`) until that contract pays them back one for one (`backOf`).
   */
  const carry = (product: string, coin: string, maker: string, units: bigint) => {
    const pool = poolOf(maker, coin)
    const n = pool ? min(units, heldOf(pool)) : 0n
    if (!pool || n <= 0n) return
    const { basis, nested } = freeze(maker, coin, pool, n, true)
    let byCoin = carried.get(product)
    if (!byCoin) carried.set(product, byCoin = new Map())
    const depth = nested.reduce((most, ref) => Math.max(most, ref.entry.depth), 0) + 1
    if (depth > MAX_BASIS_DEPTH) retire(nested.splice(0))
    byCoin.set(coin, [...(byCoin.get(coin) ?? []), { maker, units: n, basis, nested, height: now, refs: [], depth: nested.length > 0 ? depth : 1 }])
  }
  /** Round 5 B: the units of `entry` that nothing made stands for yet. */
  const unreferenced = (entry: Carried): bigint => {
    entry.refs = entry.refs.filter(ref => ref.units > 0n)
    const known = entry.refs.reduce((sum, ref) => sum + ref.units, 0n)
    return known < entry.units ? entry.units - known : 0n
  }
  /**
   * Round 5 B: units of `coin` the rule made something of at `product` are one entry per maker and depth (a route taken in many parts is one
   * claim, not one for each). An entry's references lead to lower depths only, so no entry ever leads to itself. An open ask stays its own
   * entry, with the block it was placed in.
   */
  const joinCarried = (product: string, coin: string) => {
    const list = carried.get(product)?.get(coin)
    if (!list || list.length < 2) return
    const known = new Map<string, Carried>()
    carried.get(product)!.set(coin, list.filter(entry => {
      if (unreferenced(entry) > 0n) return true
      const same = known.get(`${entry.maker}|${entry.depth}`)
      if (!same) {
        known.set(`${entry.maker}|${entry.depth}`, entry)
        return true
      }
      same.units += entry.units
      same.height = Math.max(same.height, entry.height)
      for (const [lot, amount] of entry.basis) bump(same.basis, lot, amount)
      for (const ref of entry.refs) {
        ref.entry = same
        same.refs.push(ref)
      }
      joinRefs(same.nested, entry.nested)
      return false
    }))
    for (const pool of pools.get(product)?.values() ?? []) joinRefs(pool.nested)
  }
  /** Round 5 B: units of `entry` came back one for one: the references never stand for more than it still has, the newest give way first. */
  const fitRefs = (entry: Carried) => {
    entry.refs = entry.refs.filter(ref => ref.units > 0n)
    let over = entry.refs.reduce((sum, ref) => sum + ref.units, 0n) - entry.units
    for (const ref of [...entry.refs].reverse()) {
      if (over <= 0n) return
      const cut = min(over, ref.units)
      ref.units -= cut
      over -= cut
    }
  }
  /** Round 5 B: the parked units' stakes of the settlement under way (built at the first use, `parkedStakes` there). */
  let parkedNow: () => ParkedStake[] = () => []
  /**
   * Round 5 B: `units` of what a stake's reference stands for came back one for one (a receipt redeemed for what it was made from). They are
   * their maker's units again with their basis (`backOf`), and the stake has drawn that part as any other: it is given up with it (step 5).
   */
  const redeem = (item: Stake['nested'][number], units: bigint) => {
    const { stake } = item
    if (units <= 0n || stake.units <= 0n) return
    for (const [lot, amount] of stake.lots) bump(stake.gone, lot, min(amount - get(stake.gone, lot), ceilDiv(amount * units, stake.units)))
    for (const inner of stake.nested) redeem(inner, min(inner.stake.units - inner.back, ceilDiv(inner.stake.units * units, stake.units)))
    item.back += units
  }
  /** What the pools of `product` hide of each coin (basis and frozen lots), never more than its contribution `held` holds. */
  const hiddenOf = (product: string, held: Map<string, bigint>): Map<string, bigint> => {
    const hidden = new Map<string, bigint>()
    for (const pool of pools.get(product)?.values() ?? []) {
      for (const [coin, units] of pool.basis) bump(hidden, coin, units)
      for (const [coin, units] of pool.frozen) bump(hidden, coin, units)
    }
    for (const [coin, units] of hidden) hidden.set(coin, min(units, get(held, coin)))
    return hidden
  }
  /** The ordinary lots of `product`: its contribution `held` less what its pools hide. */
  const ordinaryOf = (product: string, held: Map<string, bigint>): Map<string, bigint> => {
    const hidden = hiddenOf(product, held)
    return new Map([...held].map(([coin, units]) => [coin, units - get(hidden, coin)] as [string, bigint]))
  }
  /** Round 6 (1.13 L): the plain lots of `product`: its ordinary lots less the made units of other contracts carried in (worth only their basis). */
  const plainOf = (product: string, held: Map<string, bigint>): Map<string, bigint> => {
    const view = ordinaryOf(product, held)
    for (const [coin, units] of carriedUnitsOf(product)) if (view.has(coin)) view.set(coin, get(view, coin) - min(units, get(view, coin)))
    return view
  }
  /** The pools of `product` never hide more than its contribution holds (frozen lots give way first). */
  const fit = (product: string) => {
    const held = contributions.get(product) ?? new Map<string, bigint>()
    const total = new Map<string, bigint>()
    for (const pool of pools.get(product)?.values() ?? []) {
      for (const [coin, units] of pool.basis) bump(total, coin, units)
      for (const [coin, units] of pool.frozen) bump(total, coin, units)
    }
    for (const [coin, sum] of total) {
      let over = sum - get(held, coin)
      for (const field of ['frozen', 'basis'] as const) {
        for (const pool of pools.get(product)?.values() ?? []) {
          if (over <= 0n) break
          const cut = min(over, get(pool[field], coin))
          pool[field].set(coin, get(pool[field], coin) - cut)
          over -= cut
        }
      }
    }
  }
  /**
   * `units` of `coin` that `product` paid back one for one from the account's own lots there (`before`: what its contribution held of the
   * coin before). Of a coin no market prices, units another contract made that the account paid in (`carried`) come back first, as that
   * contract's made units, their basis active again; then the free units the contract held (`freeHeld`); the rest with no known maker.
   */
  const backOf = (product: string, coin: string, units: bigint, before: bigint, label: Label, mine: Map<Pool, bigint>) => {
    if (units <= 0n || !noMarketDenom(coin)) return
    let left = units
    const list = carried.get(product)?.get(coin)
    if (list?.length) {
      // What was carried in never exceeds what the contribution held (the newest give way first; their basis stays frozen).
      let total = list.reduce((sum, entry) => sum + entry.units, 0n)
      for (let index = list.length - 1; index >= 0 && total > before; index--) {
        const entry = list[index]
        const cut = min(entry.units, total - before)
        if (cut <= 0n) continue
        for (const [lot, amount] of entry.basis) entry.basis.set(lot, amount - (amount * cut) / entry.units)
        retire(splitRefs(entry.nested, { num: cut, den: entry.units }))
        entry.units -= cut
        fitRefs(entry)
        total -= cut
      }
      const giveBack = (entry: Carried, most: bigint) => {
        const back = min(min(left, most), entry.units)
        if (back <= 0n) return
        const pool = poolOf(entry.maker, coin, true)!
        // N2b (round 3): the maker's allowance accrues up to now on what it had (the carrier accrued on this basis while it was away),
        // before that basis is active again; otherwise the next accrual would count the time away at the maker too.
        accrueContract(entry.maker, now)
        for (const [lot, amount] of entry.basis) {
          const part = back === entry.units ? amount : (amount * back) / entry.units
          entry.basis.set(lot, amount - part)
          const active = min(part, get(pool.frozen, lot))
          pool.frozen.set(lot, get(pool.frozen, lot) - active)
          bump(pool.basis, lot, active)
        }
        joinRefs(pool.nested, splitRefs(entry.nested, { num: back, den: entry.units }))
        entry.units -= back
        fitRefs(entry)
        pool.frozenUnits -= min(back, pool.frozenUnits)
        pool.units += back
        pool.pending += back
        mine.set(pool, (mine.get(pool) ?? 0n) + back)
        bump(label.made, entry.maker, back)
        bump(label.pooled, entry.maker, back)
        left -= back
      }
      // Round 5 B: units sent back to `product` for them (a receipt, parked) bring back the entries they stand for; then the oldest first.
      const parts = parkedNow().flatMap(({ stake }) => stake.nested).filter(({ ref, stake, back }) => list.includes(ref.entry) && stake.units > back)
      let open = parts.reduce((sum, { stake, back }) => sum + stake.units - back, 0n)
      let due = min(left, open)
      for (const item of parts) {
        const { ref, stake } = item
        const most = stake.units - item.back
        const back = min(min(most, min(ref.units, ref.entry.units)), open > 0n ? ceilDiv(due * most, open) : 0n)
        open -= most
        if (back <= 0n) continue
        due -= back
        redeem(item, back)
        ref.units -= back
        giveBack(ref.entry, back)
      }
      for (const entry of list) giveBack(entry, entry.units)
      carried.get(product)!.set(coin, list.filter(entry => entry.units > 0n))
    }
    const byDenom = freeHeld.get(product)
    if (byDenom && left > 0n) {
      const free = min(left, get(byDenom, coin))
      byDenom.set(coin, get(byDenom, coin) - free)
      label.free += free
    }
  }
  /**
   * Step 4: runs a draw `use` of a payout of `product` in `denom` on its ordinary lots. N1b: made units of other contracts carried in
   * (`carried`) are worth only their basis, which stays with them: a payout in another coin never draws them by a price; only the same coin
   * comes back one for one.
   */
  const withOrdinary = async <T>(product: string, held: Map<string, bigint>, denom: string, use: (view: Map<string, bigint>) => Promise<T>): Promise<T> => {
    const view = ordinaryOf(product, held)
    for (const [coin, units] of carriedUnitsOf(product)) if (coin !== denom && view.has(coin)) view.set(coin, get(view, coin) - min(units, get(view, coin)))
    const before = new Map(view)
    const result = await use(view)
    for (const [coin, units] of view) if (units < get(before, coin)) bump(held, coin, units - get(before, coin))
    return result
  }

  // --- round 5 B (docs/ownfunds-made-units.md 1.12): the basis of made units, drawn by every coin a message pays, through every contract
  /** The stake of `units` of `refs`' share `part`: the same share of each entry they refer to. */
  const nestedOf = (refs: readonly Ref[], part: Share): Stake['nested'] => {
    const nested: Stake['nested'] = []
    for (const ref of refs) {
      if (followedNow >= MAX_BASIS_PARTS || followed >= MAX_BASIS_PARTS_READING) break
      const units = scale(ref.units, part)
      if (units <= 0n || ref.entry.units <= 0n) continue
      followed++
      followedNow++
      accrueContract(ref.at, now)
      nested.push({ ref, stake: stakeOf(ref.entry, ref.coin, units), back: 0n })
    }
    return nested
  }
  /** The own lots that stand for `units` of a carried `entry`: its frozen basis at their maker, and what its references stand for. */
  const stakeOf = (entry: Carried, coin: string, units: bigint): Stake => {
    const part = { num: min(units, entry.units), den: entry.units > 0n ? entry.units : 1n }
    const pool = poolOf(entry.maker, coin)
    const at = contributions.get(entry.maker)
    return {
      units: part.num, height: entry.height, gone: new Map(), nested: nestedOf(entry.nested, part),
      lots: new Map(pool && at ? [...entry.basis].map(([lot, amount]) => [lot, min(min(scale(amount, part), get(pool.frozen, lot)), get(at, lot))] as [string, bigint]) : []),
      rests: pool && at ? [entry.basis, pool.frozen, at] : [],
      take: (lot, amount) => {
        entry.basis.set(lot, get(entry.basis, lot) - amount)
        pool!.frozen.set(lot, get(pool!.frozen, lot) - amount)
        at!.set(lot, get(at!, lot) - amount)
        record(amount, n => {
          bump(entry.basis, lot, n)
          bump(pool!.frozen, lot, n)
          bump(at!, lot, n)
        })
      },
    }
  }
  /** The own lots that stand for `units` of a pool of `product` (`parked` or held), at most what its contribution `held` has of them. */
  const stakeOfPool = (pool: Pool, held: Map<string, bigint>, units: bigint): Stake => {
    const part = { num: units, den: pool.units }
    return {
      units, gone: new Map(), nested: nestedOf(pool.nested, part),
      lots: new Map([...pool.basis].map(([lot, amount]) => [lot, min(scale(amount, part), get(held, lot))] as [string, bigint])),
      rests: [pool.basis, held],
      take: (lot, amount) => {
        pool.basis.set(lot, get(pool.basis, lot) - amount)
        held.set(lot, get(held, lot) - amount)
        record(amount, n => {
          bump(pool.basis, lot, n)
          bump(held, lot, n)
        })
      },
    }
  }
  const partsOf = (stake: Stake): Stake[] => [stake, ...stake.nested.flatMap(({ stake: part }) => partsOf(part))]
  /**
   * A payout of `want` in `denom` drawn (`draw`) on what `stakes` still stand for, together. A claim (`own`: the lots of the contract's own
   * contribution, for a stake with no block of its own) values each part at its block too (OMK row 3). Returns what counts, and of it one for one.
   */
  const drawStakes = async (stakes: readonly Stake[], msg: Limit, denom: string, want: bigint, height: number,
    onCross?: (units: bigint, taken: Map<string, bigint>, strike: Map<string, bigint>) => void, claimed = false, own?: Map<string, Lot[]>): Promise<{ counted: bigint; same: bigint }> => {
    /** What each part shows of each of its lots, together never more than the places they rest in hold, whichever parts share one. */
    const shown: Array<{ part: Stake; lot: string; units: bigint }> = []
    const used = new Map<Map<string, bigint>, Map<string, bigint>>()
    const view = new Map<string, bigint>()
    const placed = new Map<string, Lot[]>()
    const dated: Array<{ show: (typeof shown)[number]; lot: Lot; units: bigint }> = []
    for (const part of stakes.flatMap(partsOf)) {
      for (const lot of part.lots.keys()) {
        let units = get(part.lots, lot) - get(part.gone, lot)
        for (const rest of part.rests) units = min(units, get(rest, lot) - get(used.get(rest) ?? new Map<string, bigint>(), lot))
        if (units <= 0n) continue
        for (const rest of part.rests) {
          if (!used.has(rest)) used.set(rest, new Map())
          bump(used.get(rest)!, lot, units)
        }
        const show = { part, lot, units }
        shown.push(show)
        bump(view, lot, units)
        if (!claimed) continue
        const list = part.height === undefined ? own?.get(lot) ?? [] : [{ height: part.height, units }]
        placed.set(lot, [...(placed.get(lot) ?? []), ...list])
        for (const item of list) dated.push({ show, lot: item, units: item.units })
      }
    }
    const before = new Map(view)
    const counted = await draw(view, msg, denom, want, height, 0n, onCross, false, claimed ? placed : undefined)
    const takeFrom = (show: (typeof shown)[number], units: bigint): bigint => {
      const taken = min(units, show.units)
      if (taken <= 0n) return 0n
      show.units -= taken
      show.part.take(show.lot, taken)
      bump(show.part.gone, show.lot, taken)
      return taken
    }
    for (const [lot, units] of before) {
      let taken = units - get(view, lot)
      // What a claim took of a dated lot is that part's; the rest every part gives in proportion.
      for (const item of dated) if (item.show.lot === lot) taken -= takeFrom(item.show, min(taken, item.units - item.lot.units))
      const rest = shown.filter(show => show.lot === lot)
      let total = rest.reduce((sum, show) => sum + show.units, 0n)
      for (const show of rest) {
        const share = show.units
        if (taken <= 0n || share <= 0n) continue
        taken -= takeFrom(show, ceilDiv(taken * share, total))
        total -= share
      }
    }
    return { counted, same: min(counted, get(before, denom) - get(view, denom)) }
  }
  /**
   * How much of a stake the message's coins drew, all together: the share of each lot where it is one (always with one lot), else their RUNE
   * value at this block (half of a two-coin basis paid out in one coin is half of the units); a lot with no price: the largest share.
   */
  const drawnOf = async (stake: Stake, height: number): Promise<Share | undefined> => {
    const lots = new Map<string, bigint>()
    const gone = new Map<string, bigint>()
    for (const part of partsOf(stake)) {
      for (const [lot, units] of part.lots) bump(lots, lot, units)
      for (const [lot, units] of part.gone) bump(gone, lot, units)
    }
    let most: Share | undefined
    let least: Share | undefined
    for (const [lot, units] of lots) {
      const share = shareOf(get(gone, lot), units)
      most = higher(most, share)
      least = lower(least, share)
    }
    if (!most || !least || most.num === 0n) return undefined
    if (most.num * least.den === least.num * most.den) return most
    let total = 0n
    let out = 0n
    for (const [lot, units] of lots) {
      if (units <= 0n) continue
      const price = await priceOf(lot, height)
      if (!price) return most
      total += worthOf(units, price.low)
      out += worthOf(get(gone, lot), price.low)
    }
    return total > 0n && out > 0n ? { num: min(out, total), den: total } : most
  }
  /** What the coins of a step drew of the stakes `nested`: those units of each entry are sold (out of the contract they rest in). */
  const settleRefs = async (nested: Stake['nested'], height: number) => {
    for (const { ref, stake, back } of nested) {
      const used = await drawnOf(stake, height)
      if (!used) continue
      const sum = ceilDiv(stake.units * used.num, used.den)
      const units = min(min(ref.units, ref.entry.units), sum > back ? sum - back : 0n)
      await settleRefs(stake.nested, height)
      ref.units -= units
      ref.entry.units -= units
      if (ref.entry.units <= 0n) retire(ref.entry.nested)
      const held = contributions.get(ref.at)
      const out = held ? min(units, get(held, ref.coin)) : 0n
      if (held) held.set(ref.coin, get(held, ref.coin) - out)
      sold(ref.at, ref.coin, units)
      record(units, n => {
        ref.units += n
        ref.entry.units += n
        if (held) bump(held, ref.coin, min(n, out))
        unsell(ref.at, ref.coin, n)
      })
    }
  }
  /** What the coins of a step drew (`used`) of the basis of `pool`'s parked units gives up that share of them (an ask filled). */
  const dropParked = async (product: string, coin: string, pool: Pool, stake: Stake, used: Share, height: number) => {
    const units = min(pool.parked, ceilDiv(stake.units * used.num, used.den))
    await settleRefs(stake.nested, height)
    pool.parked -= units
    pool.units -= units
    sold(product, coin, units)
    if (recording && units > 0n) {
      record(units, n => {
        pool.parked += n
        pool.units += n
        unsell(product, coin, n)
      })
      if (madeNow) bump(madeNow, coin, units)
    }
    prune(product, coin)
  }
  /** Round 6 G: while a loan's draw is recorded, the made units it took per coin. */
  let madeNow: Map<string, bigint> | undefined
  /**
   * Round 5 T (docs/ownfunds-made-units.md 1.12): tolerance comes before the basis of parked units (step 5), or a gain beside a resting ask
   * would give the ask up. When the budget then falls short of `need` RUNE, the tolerance given while such a basis could have paid is paid by
   * it after all, RUNE for RUNE at this block: the basis goes with its parked units, and the budget has that much again.
   */
  const repayLoans = async (need: bigint, height: number): Promise<boolean> => {
    let repaid = 0n
    for (const loan of loans) {
      const held = contributions.get(loan.product)
      for (const [coin, pool] of held ? [...(pools.get(loan.product) ?? [])].sort(byKey) : []) {
        // Round 6 (1.13 P): the loan is what it gave in the principal's coins, worth this block's RUNE.
        const worth = await basketValue(loan.used, height, false)
        const want = min(need - repaid, worth)
        if (want <= 0n) break
        if (pool.parked <= 0n || pool.units <= 0n) continue
        const stake = stakeOfPool(pool, held!, pool.parked)
        const { counted } = await drawStakes([stake], undefined, 'rune', want, height)
        const used = counted > 0n ? await drawnOf(stake, height) : undefined
        if (!used) continue
        await dropParked(loan.product, coin, pool, stake, used, height)
        giveBack(loan.used, { num: min(counted, worth), den: worth })
        repaid += counted
      }
    }
    return repaid > 0n
  }

  // --- K-N6: the account's position at a contract on the DAO's self-only list (round 5 S, docs/ownfunds-made-units.md 1.12) -----------------
  /** The own share of a payout of `product`: the lowest of its position's coins (`Holding`), and of what this message paid it (`input`). */
  const selfOnlyShare = (product: string, input: Input | undefined): Share | undefined => {
    let share = inputShare(input)
    for (const { own: part, total, open, openOwn } of position.get(product)?.values() ?? []) share = lower(lower(share, shareOf(part, total)), shareOf(openOwn, open))
    return share
  }
  /**
   * What a settlement's payouts (`paid`, per coin) take out of the position: value had back is there no more, so it never again weighs against
   * what someone else's value adds (before, the own value lent and withdrawn k times counted k times). The coin itself leaves both counts; a
   * coin a market prices paid for others' value takes its RUNE value out of what is `open` of them (a loan's collateral may still be there, so
   * the whole count stays, and the lower share of the two counts); a coin nobody prices is the contract's receipt and takes nothing; one this
   * message sent back for another coin is redeemed. A position paid back in full keeps its last share for what it still pays (late interest)
   * until the next deposit, which starts a new one.
   */
  const leavePosition = async (product: string, paid: Map<string, bigint>, input: Input | undefined, height: number) => {
    const coins = position.get(product)
    if (!coins) return
    const close = (entry: Holding, units: bigint) => {
      const gone = min(units, entry.open)
      if (gone <= 0n) return
      entry.openOwn -= ceilDiv(entry.openOwn * gone, entry.open)
      entry.open -= gone
    }
    for (const [denom, amount] of paid) {
      const entry = coins.get(denom)
      if (amount <= 0n) continue
      if (entry) {
        close(entry, amount)
        if (amount >= entry.total) entry.closed = true
        else {
          entry.own -= ceilDiv(entry.own * amount, entry.total)
          entry.total -= amount
        }
        continue
      }
      if (noMarketDenom(denom)) continue
      const price = await priceOf(denom, height)
      let value = price ? ceilDiv(amount * price.high.num, price.high.den) : undefined
      for (const [coin, other] of coins) {
        if (other.open <= 0n || noMarketDenom(coin)) continue
        const at = value === undefined ? undefined : await priceOf(coin, height)
        const units = at ? min(other.open, ceilDiv(value! * at.low.den, at.low.num)) : other.open
        close(other, units)
        if (value !== undefined && at) value -= min(value, worthOf(units, at.low))
      }
    }
    for (const [coin, units] of input?.spent ?? []) {
      const entry = noMarketDenom(coin) ? coins.get(coin) : undefined
      if (entry && [...paid].some(([denom, amount]) => denom !== coin && amount > 0n)) close(entry, units)
    }
  }

  /** The coins of `byCoin` in the order a payout gives their units up: the ones this message paid in first, then by name. */
  const inOrder = <T>(byCoin: Map<string, T> | undefined, paid: Input | undefined): Array<[string, T]> =>
    [...(byCoin ?? [])].sort((a, b) => Number(get(paid?.spent ?? new Map(), b[0]) > 0n) - Number(get(paid?.spent ?? new Map(), a[0]) > 0n) || byKey(a, b))

  /**
   * C1 to C5 (docs/ownfunds-made-units.md 1.5): the credits of `segment` (one contract, one message, between two debits of the account into
   * that contract) are settled together when the replay reaches the first of them, after the message's debits into that contract before
   * them, so the order of the bank sends inside the message makes no difference. A plan of several calls is one message: a contract it
   * paid nothing is read as when it was called alone (round 3 B, 1.10). Each step takes only what the steps before it left:
   *
   * 1. Parked made units come back, one for one (not a mint). In an action, made units of other contracts carried in (`carried`) come back
   *    one for one next (their maker's basis active again), before the rule could make them anew.
   * 2. (a) In the message that paid the contract, a coin it paid comes back one for one from that message's lot still ordinary (a refund;
   *    of a coin the rule makes here only where the message paid nothing else). (b) A coin the rule does not make here comes back one for
   *    one from the ordinary lots (capped payouts).
   *    P1, only when the reading turns it on (C4, `freeUnitsFinSale`): a priced coin paid for free units of a coin no market prices on one of
   *    FIN's pairs, in the proportion of the free units; it takes the action's lots of those units with it.
   * 3. Made by the rule: a coin no market prices that the contract the account called and paid own value in this message minted, or one of
   *    FIN's pairs paid (also a claim of a fill on such a pair, C5), is own made units in the share σ and joins the pool (contract, coin),
   *    whose basis takes every ordinary lot of the coins the action paid (a claim: of every coin) and, of the coin itself, at most the units
   *    made (C3: Tier 2 where the contract held nothing before, Tier 3 otherwise); never the made units of another contract carried in
   *    (N1c). σ of an action is its own share of what it paid; of a claim, the lowest own share of what the account has offered at the pair
   *    in the other coins since each last closed (`offers`).
   * 4. E-53 for the rest: the ordinary lots of other coins by value (a claim's by their own blocks too, round 5 C: a claim that pays one coin
   *    before 2 (b)), never carried made units, which count at their basis: first the ones no receipt stands for; then the yield allowance;
   *    then the 5 % tolerance over the base of steps 2 and 4.
   * 5. The basis share of parked units, which gives them up in proportion, then the carried units a receipt stands for (round 5 B: the
   *    receipts the message redeemed come first); the tolerance again, over what these added.
   * 6. Either or: the basis of units still the account's, which turns them foreign; the tolerance again. On one of FIN's pairs in an own
   *    call that is neither an action nor a claim (a range withdrawn, a withdrawal no event marks), what is left of a coin no market prices
   *    is made by the rule as for a claim (C6 is what would mark it), except what the account still offers of it there net of what came
   *    back of it.
   * 7. The rest is foreign.
   *
   * A self-only contract's payout that is no claim keeps its proportional rule (K-N6) after steps 1 to 3. What a payout the rule did not
   * decide leaves uncounted of an own deposit is the contract's receipt (OMK rows 5, 6, 9). Of a coin no market prices, units a price
   * counted (steps 4 to 6 across coins, the tolerance) are free units: their count is a value the reference gave (R1).
   */
  const settle = async (segment: Segment) => {
    const first = segment.events[0]
    const credit = first.credit as Extract<NonNullable<FlowTransfer['credit']>, { kind: 'external' }>
    const product = segment.product
    const height = first.at.height
    const key = `${first.tx}|${first.scope}`
    const claim = credit.claim === true
    const capped = claim || credit.selfOnly !== true
    if (credit.selfOnly === true) selfOnlyMakers.add(product)
    const input = key === messageKey ? productInputs.get(product) : undefined
    // Round 6 (1.13 M): what a segment paid is its call's, and no later segment's of the same message (a call settled is over).
    if (input) productInputs.delete(product)
    const action = credit.paidIn === true && credit.ownCall === true && !claim && input !== undefined && positiveIn(input.plain) ? input : undefined
    // An own call that is neither an action nor a claim (a range withdrawn, a withdrawal no event marks; F3). Round 3 B: `paidIn` is the
    // message's (the sub-wallet sent value anywhere in it), so in a plan of several calls a contract the message paid nothing is called
    // as alone: an own call of it.
    const call = credit.ownCall === true && !claim && (credit.paidIn !== true || input === undefined)
    const held = contributions.get(product)
    const allowance = accrueContract(product, height)
    /** Round 6 G: the liens a step makes, while it is watched (to give them what the step took of made units). */
    let fresh: Lien[] | undefined
    const lien = (denom: string) => (units: bigint, taken: Map<string, bigint>, strike: Map<string, bigint>) => {
      const open = liens.get(product) ?? []
      const made: Lien = { denom, units, taken, strike }
      open.push(made)
      liens.set(product, open)
      fresh?.push(made)
    }
    /**
     * Round 6 G (1.13): a capped payout at a contract that is no order book (a loan) that draws on made units (carried in, or parked at their
     * maker) gives them, with the basis they stand for, to its lien: repaid, they come back as they were. `run` is the step; `steps` whether
     * the step's own draws are recorded too (the basis of carried units rests at their maker: no collateral here), or only what follows them.
     */
    const asLoan = async (watch: boolean, run: (start: () => void) => Promise<void>, collateral: boolean) => {
      if (!watch) return run(() => {})
      const outer = { recording, madeNow, fresh }
      const steps: Given['steps'] = []
      const madeHere = new Map<string, bigint>()
      fresh = []
      madeNow = madeHere
      const made = fresh
      try {
        await run(() => {
          recording = steps
        })
      } finally {
        recording = outer.recording
        madeNow = outer.madeNow
        fresh = outer.fresh
      }
      // The step's draw is one loan, whatever number of liens it made (one per coin paid and per stake or coin drawn on). Where it keeps no
      // collateral (made units carried in: the record holds their basis), its liens in one coin are one lien, which keeps the whole record.
      // Liens in several coins (a payout of several), and the liens of parked units (each keeps the collateral coin it drew: one lien of
      // two collateral coins cut each by its own rounding gave a unit back that no part paid for), each keep the part of the record they
      // stand for, by what they drew in RUNE then (their units where nothing was priced), the last one what the cuts leave (`splitGiven`).
      // Kept whole on the first lien, a repay of that lien alone gave every made unit back with its whole basis while the others stayed
      // open, and the next payout there counted that basis again, past the funding (PROP-I2-value, seed 1598482907).
      if (steps.length === 0) return
      const drawn: Lien[] = []
      const merged = new Set<Lien>()
      for (const item of made) {
        if (item.units <= 0n) continue
        const into = collateral ? undefined : drawn.find(other => other.denom === item.denom)
        if (!into) {
          drawn.push(item)
          continue
        }
        into.units += item.units
        for (const [coin, units] of item.taken) bump(into.taken, coin, units)
        for (const [coin, value] of item.strike) bump(into.strike, coin, value)
        merged.add(item)
      }
      if (merged.size > 0) liens.set(product, (liens.get(product) ?? []).filter(item => !merged.has(item)))
      if (drawn.length === 0) return
      const strikeOf = (item: Lien) => [...item.strike.values()].reduce((sum, value) => sum + value, 0n)
      const byValue = drawn.reduce((sum, item) => sum + strikeOf(item), 0n) > 0n
      const weights = drawn.map(item => (byValue ? strikeOf(item) : item.units))
      let worth = 0n
      if (!collateral) {
        for (const item of drawn) {
          worth += strikeOf(item)
          item.taken = new Map()
        }
      }
      const given: Given = { steps, made: madeHere, worth }
      let rest = weights.reduce((sum, weight) => sum + weight, 0n)
      drawn.forEach((item, i) => {
        item.given = i === drawn.length - 1 ? given : splitGiven(given, { num: weights[i], den: rest > 0n ? rest : 1n })
        rest -= weights[i]
      })
    }
    // What the segment pays, per coin: bank sends and mints (a mint is never a parked unit handed back, nor a refund).
    const sent = new Map<string, bigint>()
    const minted = new Map<string, bigint>()
    for (const event of segment.events) {
      const mint = (event.credit as typeof credit).minted === true
      for (const coin of event.coins) bump(mint ? minted : sent, coin.denom, coin.amount)
    }
    const denoms = [...new Set([...sent.keys(), ...minted.keys()])].sort()
    const labels = new Map(denoms.map(denom => [denom, emptyLabel(0n)] as [string, Label]))
    const left = new Map(denoms.map(denom => [denom, get(sent, denom) + get(minted, denom)] as [string, bigint]))
    /** What the segment pays per coin (round 3 O: what of it came back by the steps before F3's late rule is `paidOut` less `left`). */
    const paidOut = new Map(left)
    const mine = new Map<Pool, bigint>()
    /** Per coin, what steps 2, 4, 5 and 6 counted (`base`, the tolerance's), and of it one for one (`same`). */
    const base = new Map<string, bigint>()
    const same = new Map<string, bigint>()
    /** Per coin, what counted that was not one for one (the steps' draws, the yield allowance, the tolerance): the message's share bounds it once. */
    const crossed = new Map<string, bigint>()
    const count = (denom: string, units: bigint, sameUnits = units) => {
      labels.get(denom)!.own += units
      left.set(denom, get(left, denom) - units)
      bump(base, denom, units)
      bump(same, denom, sameUnits)
      bump(crossed, denom, units - sameUnits)
    }
    const limitOf = (denom: string): Limit => msg && ((rest: bigint) => {
      const total = rest + get(crossed, denom)
      const foreign = foreignUnits.get(denom)
      let allowed = scale(total, msg!)
      if (foreign !== undefined && total - foreign > allowed) allowed = total - foreign
      const limit = allowed - get(crossed, denom)
      return limit > 0n ? limit : 0n
    })
    /** R1: units of a coin no market prices that a price counted (a value the reference gave, the account's own value) are free units. */
    const priced = (denom: string, units: bigint) => {
      if (units > 0n && noMarketDenom(denom)) labels.get(denom)!.free += units
    }
    /** Whether a step still has something to count (the bases are only looked up then). */
    const open = () => denoms.some(denom => get(left, denom) > 0n)
    const decided = new Set<string>()
    const shareBy = (paid: ProductInput, part: Map<string, bigint>): Share | undefined => {
      let worst: Share | undefined
      for (const [coin, spent] of paid.spent) worst = lower(worst, shareOf(get(part, coin), spent))
      return worst
    }

    // Round 6 L (1.13): the pools whose made units the message sends back (`input.parked`), with the units it redeems of each. Round 7 (1.14
    // G): their basis pays the payout (steps 1 and 5), so its share covers what a link would be booked for.
    const redeemed = new Map<Pool, bigint>()
    for (const [coin, units] of held ? input?.parked ?? [] : []) {
      const pool = units > 0n ? poolOf(product, coin) : undefined
      if (pool) redeemed.set(pool, units)
    }
    // Round 6 G (1.13): a repaid loan's made units are back before anything of them comes back (step 1 gives parked ones back in kind).
    const bookedFirst: Booked[] = []
    if (held && capped) {
      for (const denom of denoms) {
        // Round 6 G: only units sent back are the loan's made units handed back; units minted here are new (a mint at the maker after a
        // redemption there is no repay).
        const back = min(get(left, denom), get(sent, denom))
        if (noMarketDenom(denom) && back > 0n) bookedFirst.push(...await exercise(product, held, denom, back, height, false, false, true, redeemed))
      }
    }
    // 1. Parked made units come back.
    for (const denom of denoms) {
      const pool = poolOf(product, denom)
      const back = pool ? min(get(sent, denom), pool.parked) : 0n
      if (!pool || back <= 0n) continue
      pool.parked -= back
      pool.pending += back
      mine.set(pool, (mine.get(pool) ?? 0n) + back)
      const label = labels.get(denom)!
      label.own += back
      bump(label.made, product, back)
      bump(label.pooled, product, back)
      left.set(denom, get(left, denom) - back)
      sent.set(denom, get(sent, denom) - back)
    }
    // The bases of the parked units of `product`'s pools (step 5), as they were before anything of them came back in kind.
    let parkedBases: ParkedStake[] | undefined
    parkedNow = () => parkedBases ??= held ? inOrder(pools.get(product), input).filter(([, pool]) => pool.parked > 0n && pool.units > 0n)
      .map(([coin, pool]) => ({ coin, pool, stake: stakeOfPool(pool, held, pool.parked) })) : []
    // F4: in an action, made units of other contracts carried in come back one for one first, as their maker's (their basis active again):
    // the rule never makes them anew.
    if (action && held) {
      const carriedHere = carriedUnitsOf(product)
      for (const denom of denoms) {
        const back = min(min(get(sent, denom), get(carriedHere, denom)), get(ordinaryOf(product, held), denom))
        if (back <= 0n || !noMarketDenom(denom)) continue
        const before = get(held, denom)
        held.set(denom, before - back)
        sent.set(denom, get(sent, denom) - back)
        if (input) input.left.set(denom, get(input.left, denom) - min(back, get(input.left, denom)))
        count(denom, back)
        backOf(product, denom, back, before, labels.get(denom)!, mine)
      }
    }
    // Which coins the rule makes here (step 3), and in what share: the action's own share of what it paid; a claim of a fill (C5) or an
    // own call that is neither (F3), the lowest own share of what the account has offered at the pair in the other coins (`offerShare`).
    const pair = action !== undefined || claim || call || input !== undefined ? await finPair(product, height) : false
    // E-53's message share is that of what the message paid this contract (F2): what it paid others never raises or lowers it.
    // Round 5 (1.12 M): a contract the message paid nothing is called as alone, whatever the message paid others (as `call` above).
    // Round 6 (1.13 M): a claim at one of FIN's pairs pays the account's own orders, whatever the message paid beside it: no share. Where every
    // coin the call paid has a price, the share is that of their value (the foreign part at the higher end), and what the payout is worth beyond
    // the foreign part's value is never less than the account's: a stranger's dust beside an own payout weighs that dust, not the payout.
    let msg = input && !(claim && pair) ? inputShare(input) : undefined
    let foreignValue: bigint | undefined
    if (msg && input && msg.num < msg.den) {
      let mine = 0n
      let other: bigint | undefined = 0n
      for (const [coin, spent] of input.spent) {
        if (spent <= 0n) continue
        const price = noMarketDenom(coin) ? undefined : await priceOf(coin, height)
        if (!price) {
          other = undefined
          break
        }
        const ownPart = min(get(input.own, coin), spent)
        mine += worthOf(ownPart, price.low)
        other += ceilDiv((spent - ownPart) * price.high.num, price.high.den)
      }
      if (other !== undefined) {
        foreignValue = other
        if (mine + other > 0n) msg = { num: mine, den: mine + other }
      }
    }
    /** Of a coin the segment pays, the units the foreign part of what the call paid is worth at most (at the coin's lower price). */
    const foreignUnits = new Map<string, bigint>()
    if (foreignValue !== undefined) {
      for (const denom of denoms) {
        const price = await priceOf(denom, height)
        if (price) foreignUnits.set(denom, ceilDiv(foreignValue * price.low.den, price.low.num))
      }
    }
    const rule = new Map<string, bigint>()
    const sigmaOf = (denom: string): Share | undefined => action ? shareBy(action, action.plain) : offerShare(product, denom)
    // Round 4 K (1.11): a claim at a pair keeps back, as F3 does (round 3 O), the account's open offer of the coin there net of what of
    // it came back, up to its ordinary lots of that coin: a claim-flagged message can carry a retract's unspent offer (an ask of free
    // units). 2 (b) returns those one for one; the rule takes only the rest. Toward waiting, at most that offer (4.9).
    const claimKeep = (denom: string): bigint => {
      if (action || !claim || !pair || !held) return 0n
      const open = offers.get(product)?.get(denom)?.out ?? 0n
      const returned = get(paidOut, denom) - get(left, denom)
      return min(open > returned ? open - returned : 0n, get(ordinaryOf(product, held), denom))
    }
    for (const denom of denoms) {
      if (!noMarketDenom(denom) || get(left, denom) <= 0n) continue
      let units = action ? (pair ? get(left, denom) : min(get(left, denom), get(minted, denom))) : claim && pair ? get(left, denom) : 0n
      units -= min(units, claimKeep(denom))
      if (units > 0n && await noMarket(denom, height)) rule.set(denom, units)
    }
    /**
     * Round 6 E (1.13): the other reading of a payout at one of FIN's pairs that drew other coins (`drew`, their RUNE value `strike`) for `paid`
     * of `denom`: an order of `denom` resting there taken out or filled, the coins drawn still resting. The coin's own lots left may stand for
     * what was drawn: an order link (never both: the lots are the link's).
     */
    const drewOthers = (denom: string, paid: bigint, drew: Map<string, bigint>, strike: Map<string, bigint>) => {
      if (!pair || !held || paid <= 0n || !positiveIn(drew)) return
      const linked = links.get(product) ?? []
      const open = linked.reduce((rest, link) => (link.repay.denom === denom ? rest - link.repay.units : rest), get(plainOf(product, held), denom))
      const units = min(open, paid)
      if (units <= 0n) return
      const part = { num: units, den: paid }
      linked.push({ collateral: split(drew, part), strike: split(strike, part), repay: { denom, units }, height, order: true })
      links.set(product, linked)
    }
    /** A draw's `lien(denom)` that also keeps what it took, for `drewOthers`. */
    const keep = (denom: string, into: { drew?: Map<string, bigint>; strike?: Map<string, bigint> }) => (units: bigint, taken: Map<string, bigint>, strike: Map<string, bigint>) => {
      lien(denom)(units, taken, strike)
      into.drew = taken
      into.strike = strike
    }
    // Round 6 E (1.13): a claim at one of FIN's pairs that pays one coin is a fill (round 5 C below), never the refund of the coin the message
    // paid beside it (an order placed in the same message rests).
    const fillAtPair = claim && pair && denoms.length === 1
    // 2 (a). The message's refund of a coin it paid, from its own lot of that coin still ordinary.
    if (input && held && !fillAtPair) {
      for (const denom of denoms) {
        if (rule.has(denom) && [...input.spent].some(([coin, units]) => coin !== denom && units > 0n)) continue
        const back = min(min(get(sent, denom), get(input.left, denom)), get(ordinaryOf(product, held), denom))
        if (back <= 0n) continue
        const before = get(held, denom)
        held.set(denom, before - back)
        input.left.set(denom, get(input.left, denom) - back)
        sent.set(denom, get(sent, denom) - back)
        count(denom, back)
        backOf(product, denom, back, before, labels.get(denom)!, mine)
        if (rule.has(denom)) rule.set(denom, min(get(rule, denom), get(left, denom)))
      }
    }
    // Round 4 F (1.11): the better block (OMK row 3) only for a claim at one of Rujira's FIN pairs. The policy's user-priced FIN entry
    // names the claim event only, so any contract emitting it marks a claim; its payouts are valued at the claim block, as any other.
    const better = claim && pair
    // CR-2: each link is booked as the larger of its two forms before a payout draws. Not beside a coin the rule makes here, whose basis is
    // what the message paid.
    const booked: Booked[] = [...bookedFirst]
    // K-N6: a self-only contract's payout counts in this share; one that is all the account's own asks nothing of the links.
    const share = capped ? undefined : selfOnlyShare(product, input)
    if (held && rule.size === 0 && !(share && share.num === share.den)) {
      for (const denom of denoms) booked.push(...await exercise(product, held, denom, get(left, denom), height, better, pair, false, redeemed))
    }
    // Round 6 E (1.13): an action that pays one coin a market prices is a sale (or a loan) of what it paid in the other coins: its own units
    // of them pay it first, at the block's price, and only what they do not cover comes of the coin's own lots (an order or a deposit of it
    // resting there, 2 b). After the links: a repay's units booked as its collateral are no sale. At one of FIN's pairs the other reading
    // stays an order link (`drewOthers`).
    if (action && held && denoms.length === 1 && rule.size === 0 && get(left, denoms[0]) > 0n) {
      const denom = denoms[0]
      const ordinary = ordinaryOf(product, held)
      const carriedHere = carriedUnitsOf(product)
      const view = new Map<string, bigint>()
      for (const [coin, units] of action.left) {
        if (coin === denom || units <= 0n) continue
        const room = get(ordinary, coin) - min(get(carriedHere, coin), get(ordinary, coin))
        if (min(units, room) > 0n) view.set(coin, min(units, room))
      }
      if (view.size > 0) {
        const before = new Map(view)
        const kept: { drew?: Map<string, bigint>; strike?: Map<string, bigint> } = {}
        const drawn = await draw(view, limitOf(denom), denom, get(left, denom), height, 0n, keep(denom, kept))
        for (const [coin, units] of view) {
          const taken = get(before, coin) - units
          if (taken <= 0n) continue
          bump(held, coin, -taken)
          action.left.set(coin, get(action.left, coin) - min(taken, get(action.left, coin)))
        }
        count(denom, drawn, 0n)
        priced(denom, drawn)
        if (kept.drew) drewOthers(denom, drawn, kept.drew, kept.strike!)
      }
    }
    /** Step 4 on the ordinary lots. */
    const drawOrdinary = async (denom: string) => {
      const before = get(held!, denom)
      const drawn = await withOrdinary(product, held!, denom, view =>
        draw(view, limitOf(denom), denom, get(left, denom), height, 0n, lien(denom), false, better ? lotsFor(product, held!, height) : undefined))
      const oneForOne = min(before - get(held!, denom), drawn)
      count(denom, drawn, oneForOne)
      backOf(product, denom, oneForOne, before, labels.get(denom)!, mine)
      priced(denom, drawn - oneForOne)
    }
    // Round 5 C (1.12): a claim at one of FIN's pairs that pays one coin a market prices is the fill of an order in another coin: that coin's
    // lots pay it first, at the better block, and only what they do not cover is the coin's own lot (an order still open there). 2 (b) first
    // took the open order's lot one for one, and left the filled one's, at the claim's price, for the retract.
    if (better && held && denoms.length === 1 && rule.size === 0 && get(left, denoms[0]) > 0n) {
      const denom = denoms[0]
      const own = get(ordinaryOf(product, held), denom)
      const before = get(held, denom)
      const kept: { drew?: Map<string, bigint>; strike?: Map<string, bigint> } = {}
      const drawn = await withOrdinary(product, held, denom, view => {
        view.set(denom, 0n)
        return draw(view, limitOf(denom), denom, get(left, denom), height, 0n, keep(denom, kept), false, lotsFor(product, held, height))
      })
      // The view hid the coin's own lots: they are as they were.
      if (own > 0n) held.set(denom, before)
      count(denom, drawn, 0n)
      priced(denom, drawn)
      if (kept.drew) drewOthers(denom, drawn, kept.drew, kept.strike!)
    }
    // 2 (b). A coin the rule does not make here, one for one from the ordinary lots.
    const closed = new Map<string, bigint>()
    if (capped && held) {
      for (const denom of denoms) {
        const back = min(get(left, denom) - get(rule, denom), get(ordinaryOf(product, held), denom))
        if (back <= 0n) continue
        const before = get(held, denom)
        held.set(denom, before - back)
        count(denom, back)
        backOf(product, denom, back, before, labels.get(denom)!, mine)
        closed.set(denom, back)
      }
    }
    if (input && held) for (const [coin, units] of input.left) input.left.set(coin, min(units, get(ordinaryOf(product, held), coin)))
    // P1 (FINISH-FIX, the owner's decision of 30.11.2026), while on: free units of a coin no market prices sold on one of FIN's pairs.
    if (freeSale && action && pair) {
      for (const denom of denoms) {
        if (get(left, denom) <= 0n || await noMarket(denom, height)) continue
        const sold: string[] = []
        for (const [coin, units] of action.free) if (coin !== denom && units > 0n && await noMarket(coin, height)) sold.push(coin)
        if (sold.length === 0) continue
        const share = shareBy(action, action.free)
        if (!share || share.num === 0n) continue
        decided.add(denom)
        const counted = scale(get(left, denom), share)
        labels.get(denom)!.own += counted
        left.set(denom, get(left, denom) - counted)
        // The free units it converted leave the contribution with it (they came back as this payout).
        for (const coin of held ? sold : []) {
          const out = min(get(action.left, coin), get(ordinaryOf(product, held!), coin))
          if (out <= 0n) continue
          held!.set(coin, get(held!, coin) - out)
          action.left.set(coin, get(action.left, coin) - out)
          const byDenom = freeHeld.get(product)
          if (byDenom) byDenom.set(coin, get(byDenom, coin) - min(out, get(byDenom, coin)))
        }
      }
    }
    // 3. Made by the rule: own in the share σ, into the pool (contract, coin) with its basis (C3).
    const makeByRule = (units: Map<string, bigint>) => {
      let basisPool: Pool | undefined
      const made = new Map<string, bigint>()
      for (const [denom, rest] of [...units].sort(byKey)) {
        decided.add(denom)
        const sigma = sigmaOf(denom)
        const counted = sigma ? scale(min(rest, get(left, denom)), sigma) : 0n
        if (counted <= 0n) continue
        const pool = poolOf(product, denom, true)!
        pool.units += counted
        pool.pending += counted
        mine.set(pool, (mine.get(pool) ?? 0n) + counted)
        const label = labels.get(denom)!
        label.own += counted
        bump(label.made, product, counted)
        bump(label.pooled, product, counted)
        left.set(denom, get(left, denom) - counted)
        made.set(denom, counted)
        basisPool ??= pool
      }
      if (!basisPool || !held) return
      // Round 5 B: units this contract made itself, sent back in this message for what it makes now, are carried in as another contract's are
      // (unless part of them was redeemed already).
      for (const [coin, units] of action?.parked ?? []) {
        const pool = made.has(coin) ? undefined : poolOf(product, coin)
        const back = parkedBases?.some(({ pool: known, stake }) => known === pool && stake.nested.some(item => item.back > 0n))
        const n = pool && !back ? min(units, pool.parked) : 0n
        if (n <= 0n) continue
        pool!.parked -= n
        placeLot(product, coin, get(held, coin), n, height)
        bump(held, coin, n)
        carry(product, coin, product, n)
      }
      // N1c (A2): made units of other contracts carried in are worth only their own basis, which stays with them: never a new basis. Round 5
      // B (1.12): what is made of them refers to them, so it is worth that basis wherever it goes.
      const ordinary = ordinaryOf(product, held)
      for (const [coin, units] of carriedUnitsOf(product)) ordinary.set(coin, get(ordinary, coin) - min(units, get(ordinary, coin)))
      const offered = action ? [...action.spent].filter(([, units]) => units > 0n).map(([coin]) => coin) : [...ordinary.keys()]
      for (const coin of new Set([...offered, ...made.keys()])) {
        for (const entry of made.has(coin) ? [] : carried.get(product)?.get(coin) ?? []) {
          const units = unreferenced(entry)
          if (units <= 0n) continue
          const ref: Ref = { at: product, coin, entry, units }
          entry.refs.push(ref)
          basisPool.nested.push(ref)
        }
        const take = made.has(coin) ? min(get(made, coin), get(ordinary, coin)) : get(ordinary, coin)
        if (take <= 0n) continue
        bump(basisPool.basis, coin, take)
        // Round 6 L (1.13): a link whose units the basis took keeps them there (a repay beside the supply is still the loan's repay).
        let plainLeft = get(ordinary, coin) - take
        for (const link of links.get(product) ?? []) {
          if (link.pool || link.repay.denom !== coin || link.repay.units <= 0n) continue
          if (plainLeft >= link.repay.units) plainLeft -= link.repay.units
          else {
            plainLeft = 0n
            link.pool = basisPool
          }
        }
        if (input) input.left.set(coin, get(input.left, coin) - min(take, get(input.left, coin)))
      }
    }
    makeByRule(rule)
    /**
     * Step 6, either or: `units` of a pool this settlement's payout drew the basis of turn foreign: the units it planned first (they never
     * reach the balance as own), then the ones the account holds.
     */
    const turn = async (coin: string, pool: Pool, units: bigint, stake: Stake) => {
      const planned = mine.get(pool) ?? 0n
      const unplanned = min(units, planned)
      if (unplanned > 0n) {
        const plan = labels.get(coin)!
        plan.own -= unplanned
        plan.made.set(product, get(plan.made, product) - min(unplanned, get(plan.made, product)))
        plan.pooled.set(product, get(plan.pooled, product) - min(unplanned, get(plan.pooled, product)))
        pool.pending -= unplanned
        mine.set(pool, planned - unplanned)
      }
      const moved = min(units - unplanned, heldMade(coin, product))
      if (moved > 0n) {
        own.set(coin, get(own, coin) - moved)
        foreign.set(coin, get(foreign, coin) + moved)
        const makers = madeBy.get(coin)!
        makers.set(product, get(makers, product) - moved)
        if (get(makers, product) <= 0n) makers.delete(product)
        if (makers.size === 0) madeBy.delete(coin)
      }
      await settleRefs(stake.nested, height)
      pool.units -= units
      prune(product, coin)
    }
    /** The bases of the units the account holds of `product`'s pools, which the settlement may draw now (step 6). */
    const heldStakes = () => (held ? [...(pools.get(product) ?? [])].sort(byKey).flatMap(([coin, pool]) => {
      const units = pool.units - pool.parked - (pool.pending - (mine.get(pool) ?? 0n))
      return units > 0n ? [{ coin, pool, units, stake: stakeOfPool(pool, held, units) }] : []
    }) : [])
    /** What the coins drew of the parked units' basis gives up that share of them: the contract converted them. */
    const giveUp = async (from: readonly ParkedStake[]) => {
      for (const { coin, pool, stake } of from) {
        const used = await drawnOf(stake, height)
        if (used) await dropParked(product, coin, pool, stake, used, height)
      }
    }
    const turnHeld = async (from: ReturnType<typeof heldStakes>) => {
      for (const { coin, pool, units, stake } of from) {
        const used = await drawnOf(stake, height)
        if (used) await turn(coin, pool, min(units, ceilDiv(units * used.num, used.den)), stake)
      }
    }
    if (capped) {
      // Round 4 T (1.11): the order of doc 1.5. 4 on the ordinary lots, the carried basis (N1b) and the yield allowance, then τ; 5 on the
      // parked units' basis, then τ topped up; 6, either or, then τ topped up: τ's base is every step's, and it comes before 5 and 6
      // turn made units foreign (a gain within τ beside made units held or parked stays own with them).
      const given = new Map<string, bigint>()
      const tolerate = async (parkedStill = false) => {
        for (const denom of denoms) {
          const limit = limitOf(denom)
          const room = typeof limit === 'function' ? min(get(left, denom), limit(get(left, denom))) : get(left, denom)
          if (room <= 0n || get(base, denom) <= 0n) continue
          const price = await priceOf(denom, height)
          if (!price) continue
          const wanted = min(room, (get(base, denom) * CONTRACT_TOLERANCE_BPS) / 10_000n - get(given, denom))
          if (wanted <= 0n) continue
          const cost = ceilDiv(wanted * price.high.num, price.high.den)
          let budget = await toleranceLeft(cost, height)
          if (budget.room < cost && await repayLoans(cost - budget.room, height)) budget = await toleranceLeft(cost, height)
          const granted = min(wanted, (budget.room * price.high.den) / price.high.num)
          if (granted <= 0n) continue
          const spent = ceilDiv(granted * price.high.num, price.high.den)
          const used = charge(toleranceBudget, budget.grant, spent)
          if (parkedStill && [...(pools.get(product)?.values() ?? [])].some(pool => pool.parked > 0n)) loans.push({ product, used })
          labels.get(denom)!.own += granted
          left.set(denom, get(left, denom) - granted)
          priced(denom, granted)
          bump(given, denom, granted)
          bump(crossed, denom, granted)
        }
      }
      // 4, with N1b: made units of other contracts carried in count at their own basis only (frozen at their maker), never at a price: E-53 on
      // that basis. One basis for all coins the message pays; the share of it they drew takes that share of the carried units out of the
      // contribution (sold). Round 3 C: a claim values it at the block the units were carried in too (OMK row 3).
      for (const denom of denoms) if (held && get(left, denom) > 0n) await drawOrdinary(denom)
      // Round 5 B: the units a receipt stands for only after the receipts the message redeemed (step 5): `referred`.
      const carriedIn = async (referred: boolean) => {
        if (!open()) return
        const offeredIn = held ? inOrder(carried.get(product), input).map(([coin, list]) => ({ coin, entries: list.flatMap(entry => {
          const units = referred ? entry.units : unreferenced(entry)
          return units > 0n ? [{ entry, stake: stakeOf(entry, coin, units) }] : []
        }) })).filter(({ entries }) => entries.length > 0) : []
        const loan = capped && !pair && offeredIn.length > 0
        await asLoan(loan, async start => {
          start()
          for (const denom of denoms) {
            for (const { coin, entries } of offeredIn) {
              if (coin === denom || get(left, denom) <= 0n) continue
              const { counted } = await drawStakes(entries.map(({ stake }) => stake), limitOf(denom), denom, get(left, denom), height, undefined, better)
              count(denom, counted, 0n)
              priced(denom, counted)
              // The loan's lien: what it paid, worth that much RUNE then (a basis in the coin paid draws one for one, with no cross draw).
              const price = loan && counted > 0n ? await priceOf(denom, height) : undefined
              if (price) lien(denom)(counted, new Map(), new Map([[denom, ceilDiv(counted * price.high.num, price.high.den)]]))
            }
          }
          for (const { coin, entries } of offeredIn) {
            for (const { entry, stake } of entries) {
              const used = await drawnOf(stake, height)
              if (!used) continue
              const units = min(entry.units, ceilDiv(stake.units * used.num, used.den))
              await settleRefs(stake.nested, height)
              entry.units -= units
              fitRefs(entry)
              if (entry.units <= 0n) retire(entry.nested)
              const out = held ? min(units, get(held, coin)) : 0n
              if (held) held.set(coin, get(held, coin) - out)
              sold(product, coin, units)
              record(units, n => {
                entry.units += n
                if (held) bump(held, coin, min(n, out))
                unsell(product, coin, n)
                const byCoin = carried.get(product)
                const list = byCoin?.get(coin) ?? []
                if (byCoin && !list.includes(entry)) byCoin.set(coin, [...list, entry])
              })
              if (madeNow && units > 0n) bump(madeNow, coin, units)
            }
            carried.get(product)!.set(coin, (carried.get(product)!.get(coin) ?? []).filter(entry => entry.units > 0n))
          }
        }, false)
      }
      const yieldOf = async () => {
        for (const denom of held ? denoms : []) {
          if (get(left, denom) <= 0n) continue
          // The allowance in the coin itself is yield of own units of it (no price counted it); in another coin, a price did.
          const before = get(allowance, denom)
          const extra = await draw(allowance, limitOf(denom), denom, get(left, denom), height, 0n)
          const cross = extra - min(extra, before - get(allowance, denom))
          labels.get(denom)!.own += extra
          left.set(denom, get(left, denom) - extra)
          bump(crossed, denom, cross)
          priced(denom, cross)
        }
      }
      // Round 6 (1.13 Y): a payout of a message that paid the contract nothing (a reward, interest) is its yield before it is a sale of the made units
      // carried in: the allowance first. A message that paid it something is a conversion of what it paid first (round 4 T).
      if (input) await carriedIn(false)
      await yieldOf()
      if (!input) await carriedIn(false)
      await tolerate(true)
      // 5. The parked units' basis share: the contract converted them, as when an ask fills. One basis for all coins the message pays (a pool's
      // share redeemed pays both of its coins); what they drew of it gives up that share of the parked units.
      const parkedIn = parkedBases || open() ? parkedNow() : []
      // Round 6 G (1.13): at a contract that is no order book, the parked units a loan drew come back when it is repaid (their basis is the
      // lien's collateral, as before).
      const loanParked = capped && !pair && parkedIn.length > 0
      await asLoan(loanParked, async start => {
        for (const denom of denoms) {
          for (const { stake } of parkedIn) {
            if (get(left, denom) <= 0n || !held) break
            const before = get(held, denom)
            const { counted, same: oneForOne } = await drawStakes([stake], limitOf(denom), denom, get(left, denom), height, lien(denom), better, better ? lotsFor(product, held, height) : undefined)
            // A loan of the basis's own coin draws it one for one, with no cross draw: its lien takes those lots.
            const price = loanParked && oneForOne > 0n ? await priceOf(denom, height) : undefined
            if (price) lien(denom)(oneForOne, new Map([[denom, oneForOne]]), new Map([[denom, ceilDiv(oneForOne * price.high.num, price.high.den)]]))
            count(denom, counted, oneForOne)
            backOf(product, denom, min(oneForOne, before - get(held, denom)), before, labels.get(denom)!, mine)
            priced(denom, counted - oneForOne)
          }
        }
        start()
        await giveUp(parkedIn)
      }, true)
      await carriedIn(true)
      await tolerate()
      // 6, either or: what the steps before did not cover draws on the pools' bases only as far as their units are still the account's (held, or
      // planned by this settlement: `mine`), and turns that share of the units foreign: the units this settlement planned first (they never
      // reach the balance as own), then the ones the account holds. Round 3 C: a claim values the basis lots by their own blocks too.
      const heldIn = open() ? heldStakes() : []
      for (const denom of denoms) {
        for (const { stake } of heldIn) {
          if (get(left, denom) <= 0n || !held) break
          const before = get(held, denom)
          const { counted, same: oneForOne } = await drawStakes([stake], limitOf(denom), denom, get(left, denom), height, lien(denom), better, better ? lotsFor(product, held, height) : undefined)
          count(denom, counted, oneForOne)
          backOf(product, denom, min(oneForOne, before - get(held, denom)), before, labels.get(denom)!, mine)
          priced(denom, counted - oneForOne)
        }
      }
      await turnHeld(heldIn)
      // The 5 % tolerance over what steps 2, 4, 5 and 6 counted, once per coin in all (E-53, `draw`), from the one budget.
      await tolerate()
      // F3: on one of FIN's pairs, an own call that is neither an action nor a claim (a range withdrawn, a withdrawal no event marks): what
      // the steps before left of a coin no market prices is made by the rule, as for a claim (C6 would name it). Round 3 O: except as many
      // units as the account still offers of that coin there (`out`) less what of them came back by the steps before (its own units of
      // that offer, one for one): those may be that offer coming back, so they stay as they were (toward waiting, at most that offer).
      if (call && pair) {
        const late = new Map<string, bigint>()
        for (const denom of denoms) {
          if (decided.has(denom) || !noMarketDenom(denom) || get(left, denom) <= 0n) continue
          const open = offers.get(product)?.get(denom)?.out ?? 0n
          const returned = get(paidOut, denom) - get(left, denom)
          const keep = open > returned ? open - returned : 0n
          const rest = get(left, denom) - min(get(left, denom), keep)
          if (rest > 0n && await noMarket(denom, height)) late.set(denom, rest)
        }
        makeByRule(late)
      }
    } else {
      // K-N6: a self-only contract's payout that is no claim: own in the proportion of its position, never less than the capped rule.
      const parkedIn = parkedBases || open() ? parkedNow() : []
      for (const denom of denoms) {
        const want = get(left, denom)
        if (want <= 0n) continue
        const proportional = share ? scale(want, share) : 0n
        const label = labels.get(denom)!
        const known = label.free + [...label.made.values()].reduce((sum, units) => sum + units, 0n)
        let drawn = 0n
        if (held) {
          const before = get(held, denom)
          const full = proportional >= want
          const limit = full ? undefined : limitOf(denom)
          const onCross = full ? undefined : lien(denom)
          const tolerance = async () => {
            const price = !full && drawn > 0n && drawn < want ? await priceOf(denom, height) : undefined
            if (!price) return
            const cap = typeof limit === 'function' ? min(want - drawn, limit(want - drawn)) : want - drawn
            const extra = min(cap, (drawn * CONTRACT_TOLERANCE_BPS) / 10_000n - given)
            if (extra <= 0n) return
            const budget = await toleranceLeft(ceilDiv(extra * price.high.num, price.high.den), height)
            const got = min(extra, (budget.room * price.high.den) / price.high.num)
            charge(toleranceBudget, budget.grant, ceilDiv(got * price.high.num, price.high.den))
            given += got
            drawn += got
            bump(crossed, denom, got)
          }
          let given = 0n
          const counted = (units: bigint, oneForOne: bigint) => {
            drawn += units
            bump(crossed, denom, units - oneForOne)
          }
          const start = get(held, denom)
          counted(await withOrdinary(product, held, denom, view => draw(view, limit, denom, want, height, 0n, onCross)), start - get(held, denom))
          bump(same, denom, start - get(held, denom))
          for (const { stake } of parkedIn) {
            if (drawn >= want) break
            const got = await drawStakes([stake], limit, denom, want - drawn, height, onCross)
            counted(got.counted, got.same)
          }
          await tolerance()
          if (!full && drawn < want) {
            const heldIn = heldStakes()
            for (const { stake } of heldIn) {
              if (drawn >= want) break
              const got = await drawStakes([stake], limit, denom, want - drawn, height, onCross)
              counted(got.counted, got.same)
            }
            await turnHeld(heldIn)
            await tolerance()
          }
          backOf(product, denom, min(before - get(held, denom), full ? want : drawn), before, label, mine)
        }
        const own = proportional > drawn ? proportional : drawn
        label.own += own
        left.set(denom, want - own)
        // FINAL-REVIEW2-FIX node: the units of a coin no market prices a self-only contract's proportion counts are that contract's.
        const placed = label.free + [...label.made.values()].reduce((sum, units) => sum + units, 0n) - known
        if (noMarketDenom(denom) && own > placed) bump(label.made, product, own - placed)
      }
      await giveUp(parkedIn)
    }
    // Round 6 (1.13 O): a payout at one of FIN's pairs of a coin no market prices is of the account's offers in the other coins: a stranger's part of
    // them that it took out (a claim's, or the foreign part a call paid) weighs on no later claim. Toward own in count only: such units are worth the
    // basis the account's own lots give them, and the Reserve never takes them as own (R1).
    if (pair && (claim || call || input) && denoms.some(denom => get(paidOut, denom) > 0n && noMarketDenom(denom))) {
      for (const [coin, offer] of offers.get(product) ?? []) {
        if (get(paidOut, coin) > 0n) continue
        const spent = claim || !input ? offer.total - offer.own : get(input.spent, coin) - min(get(input.plain, coin), get(input.spent, coin))
        offer.total -= min(spent, offer.total - offer.own)
      }
    }
    if (action && decided.size > 0) for (const coin of action.spent.keys()) joinCarried(product, coin)
    if (held) settleLinks(product, held, booked, same)
    // Round 6 E (1.13): what came one for one at one of FIN's pairs while the other coin's lots stay may have been that coin's order: an order
    // link, once the settlement is done (only what is left of the other coin's lots then).
    if (held && pair && rule.size === 0 && closed.size > 0 && (claim || call || action)) await eitherOrder(product, held, closed, height)
    if (selfOnlyContracts.has(product)) await leavePosition(product, paidOut, input, height)
    // OMK rows 5, 6, 9: what a contract paid for an own deposit and did not count is its receipt (redeemable with it). Not under the rule.
    // Round 3 B: a deposit the message paid that contract (`input`), not any payment of the message (`paidIn` is the message's).
    if (input !== undefined && contributions.has(product)) {
      for (const denom of denoms) {
        const rest = get(left, denom)
        if (decided.has(denom) || rest <= 0n) continue
        let redeemable = receipts.get(product)
        if (!redeemable) receipts.set(product, redeemable = new Map())
        bump(redeemable, denom, rest)
      }
    }
    // Each credit's label, in the order of the bank sends (what is own of a coin is one amount; the first sends carry it).
    segment.labels = new Map()
    for (const event of segment.events) {
      segment.labels.set(event, event.coins.map(coin => {
        const plan = labels.get(coin.denom)!
        const part = min(coin.amount, plan.own)
        plan.own -= part
        const free = min(part, plan.free)
        plan.free -= free
        const label = emptyLabel(part, free)
        let rest = part - free
        for (const [maker, units] of plan.made) {
          const take = min(rest, units)
          if (take <= 0n) continue
          plan.made.set(maker, units - take)
          label.made.set(maker, take)
          rest -= take
          const pooled = min(take, get(plan.pooled, maker))
          if (pooled <= 0n) continue
          plan.pooled.set(maker, get(plan.pooled, maker) - pooled)
          label.pooled.set(maker, pooled)
        }
        return label
      }))
    }
    // Units a pool planned that no credit carries (rounding) never arrive: their basis share is frozen.
    for (const [denom, plan] of labels) {
      for (const [maker, units] of plan.pooled) {
        const pool = units > 0n ? poolOf(maker, denom) : undefined
        if (!pool) continue
        pool.pending -= min(units, pool.pending)
        freeze(maker, denom, pool, units)
      }
    }
    fit(product)
  }

  /**
   * The own input of the THORChain action a payout answers, linked through THORNode's record of the inbound (its `from`, the
   * sub-wallet itself, is what makes a payout an own action's at all): what the sub-wallet paid in that inbound's own
   * transaction, or, for an inbound whose coins the swap queue took in EndBlock, the coins the record names taken from
   * the queue's debits of that denomination (own proportion of what was taken; what no debit backs counts nothing). Payouts
   * of one inbound draw on the same input. A payout that answers no inbound of the sub-wallet's that was paid for is foreign.
   */
  const actionOf = (sender: Extract<PayoutSender, { kind: 'own' }>): ActionInput | undefined => {
    const id = sender.inTx
    if (!id) return undefined
    const known = linked.get(id)
    if (known) return known
    let action: ActionInput | undefined
    const native = nativeInputs.get(id)
    if (native) {
      action = { left: new Map(native.own), share: inputShare(native) }
    } else if (sender.input?.length) {
      const left = new Map<string, bigint>()
      let share: Share | undefined
      for (const coin of sender.input) {
        if (coin.amount <= 0n) continue
        const denom = coin.denoms.find(candidate => (queue.get(candidate)?.spent ?? 0n) > 0n) ?? coin.denoms[0]
        const queued = denom === undefined ? undefined : queue.get(denom)
        const taken = queued ? min(coin.amount, queued.spent) : 0n
        const takenOwn = queued && queued.spent > 0n ? (queued.own * taken) / queued.spent : 0n
        if (queued) {
          queued.spent -= taken
          queued.own -= takenOwn
        }
        if (denom !== undefined) bump(left, denom, takenOwn)
        share = lower(share, shareOf(takenOwn, coin.amount))
      }
      action = { left, share }
    }
    if (action) linked.set(id, action)
    return action
  }

  /**
   * What of one coin of a credit that no settlement covers is own, before what the accounting held back of it: a THORChain payout of an
   * own action, the Reserve's checked payouts (free units). A contract's credit in a message of the account's own is settled with its
   * message (`settle`); any other credit of a contract is foreign.
   */
  const ownPartOf = async (event: FlowEvent, coin: FlowCoin): Promise<Label> => {
    if (event.kind === 'payout') {
      // THORNode's record shows an inbound of the sub-wallet's own (a sender of its own), and the payout is drawn on that action's own
      // input: never more than it put in, and a payout that answers no such action of its own is foreign.
      if (creditOwner(event, subwallet) !== 'own' || event.senders.length !== 1) return emptyLabel(0n)
      const sender = event.senders[0]
      if (sender.kind !== 'own') return emptyLabel(0n)
      const action = actionOf(sender)
      let counted = action ? await draw(action.left, action.share, coin.denom, coin.amount, event.at.height, THORCHAIN_TOLERANCE_BPS, undefined, true) : 0n
      // REVIEW-node M3: out of a THORChain position of its own (an LP withdraw, RUNEPool, TCY): the rest draws on the own value it put in, capped.
      // Owner's decision of 2026-12-06: out of a bond, only while no rebond or operator rotation could have refilled it (bondUnmarked).
      const bond = bondNodeOf(sender.position) !== undefined
      const held = sender.position && (!bond || bondUnmarked(sender.position, event.at.height)) ? thorPositions.get(sender.position) : undefined
      if (sender.reward) {
        // BL-N02: THORNode's TCY reward, paid to every staker by its stake: own in the proportion of the account's stake that is its own.
        // REVIEW2-node L1: the stake holds the claims staked for the account (stakeClaims) and what THORNode's record shows beyond them; a
        // reading that does not know them has no share.
        if (unexplained === undefined) return emptyLabel(0n)
        const share = held ? shareOf(get(held, 'tcy'), get(thorTotals.get('tcy') ?? new Map(), 'tcy')) : undefined
        return emptyLabel(share ? scale(coin.amount, share) : 0n)
      }
      if (held && counted < coin.amount) {
        const allowance = accrue(`thor:${sender.position}`, held, event.at.height)
        counted += await draw(held, undefined, coin.denom, coin.amount - counted, event.at.height, CONTRACT_TOLERANCE_BPS)
        // BL-N02, OMK row 14: pool yield beyond the principal and the tolerance, from the position's yield allowance.
        if (counted < coin.amount) counted += await draw(allowance, undefined, coin.denom, coin.amount - counted, event.at.height, 0n)
      }
      // What came out of the position leaves its stake (a TCY unstake), whoever's it was.
      const totals = sender.position ? thorTotals.get(sender.position) : undefined
      if (totals) totals.set(coin.denom, get(totals, coin.denom) - min(get(totals, coin.denom), coin.amount))
      return emptyLabel(counted)
    }
    const credit = event.credit
    if (credit?.kind !== 'reserve') return emptyLabel(0n)
    // The Reserve's own payouts are checked value: its funding, and a withdrawal to the address (a payment between Redacted users).
    // FINAL-REVIEW1-FIX node: checked value is free (the same-action rule made none of it).
    const checked = credit.funding === true || credit.withdrawal === true
    if (!checked) return emptyLabel(0n)
    if (coin.amount > 0n) flows.push({ in: true, denom: coin.denom, units: coin.amount, height: event.at.height })
    return emptyLabel(coin.amount, coin.amount)
  }
  /**
   * Of a coin no market prices, the units of a credit that became own (`added`, after what the accounting held back and what repaid a
   * debt), by their label: free units first, then each maker's made units. The units a pool planned are credited now (no longer pending);
   * those that did not become own never reach the account, and their basis share is frozen (D3).
   */
  const labelUnits = (denom: string, added: bigint, label: Label) => {
    const free = min(label.free, added)
    bump(freeOwn, denom, free)
    let rest = added - free
    for (const [maker, units] of label.made) {
      const got = min(rest, units)
      rest -= got
      if (got > 0n) {
        let makers = madeBy.get(denom)
        if (!makers) madeBy.set(denom, makers = new Map())
        bump(makers, maker, got)
      }
      const planned = get(label.pooled, maker)
      const pool = planned > 0n ? poolOf(maker, denom) : undefined
      if (!pool) continue
      pool.pending -= min(planned, pool.pending)
      const lost = planned - min(planned, got)
      if (lost > 0n) freeze(maker, denom, pool, lost)
    }
  }
  /**
   * C1: the credits a settlement covers: a contract's, in a message of the account's own (it paid into it, or its own `call_subwallet`
   * ran it), with nobody else's value in it; one segment per contract, message and number of the account's debits into that contract
   * the message made before them.
   */
  const segmentOf = new Map<FlowEvent, Segment>()
  const segmentsOf = new Map<string, Segment[]>()
  {
    const debits = new Map<string, number>()
    const segments = new Map<string, Segment>()
    for (const event of flow.events) {
      if (event.kind !== 'transfer') continue
      const at = `${event.tx}|${event.scope}`
      if (event.debit?.kind === 'contract' && event.debit.product && event.from === subwallet) {
        debits.set(`${at}|${event.debit.product}`, (debits.get(`${at}|${event.debit.product}`) ?? 0) + 1)
      }
      const credit = event.credit
      if (creditOwner(event, subwallet) === undefined || credit?.kind !== 'external' || credit.via.length > 0 || !credit.product) continue
      if (!credit.sources.every(source => source.address === event.from) || (!credit.paidIn && !credit.ownCall)) continue
      const before = debits.get(`${at}|${credit.product}`) ?? 0
      const key = `${at}|${credit.product}|${before}`
      let segment = segments.get(key)
      if (!segment) {
        segments.set(key, segment = { product: credit.product, message: at, debits: before, events: [] })
        segmentsOf.set(at, [...(segmentsOf.get(at) ?? []), segment])
      }
      segment.events.push(event)
      segmentOf.set(event, segment)
    }
  }
  /** The account's debits into each contract the replay has passed, per message (`tx|scope|product`). */
  const debitsSeen = new Map<string, number>()

  /**
   * REVIEW2-node L1: the TCY THORNode staked for the account from claims (FundingFlow.tcyClaims, no debit of its own), into the position's
   * whole stake in chain order: a claim at or below an event's height before it (one in the same block as a reward counts, the share is
   * then the smaller). Never own value (`thorPositions`).
   */
  const claims = Array.isArray(flow.tcyClaims) ? [...flow.tcyClaims].sort((a, b) => a.height - b.height) : []
  /**
   * REVIEW2-node L1: the stake THORNode's own record (FundingFlow.tcyStake) holds beyond what the flow and the claims explain: a claim older
   * than the first block the node's index holds (its own history comes from checkpoints, a claim is no part of it). Counted as staked from
   * the start, so every reward shares it. Undefined, no reward own: the claims or the record are not known, or an unstake took more than
   * the flow shows staked (stake it does not explain was there before).
   */
  const unexplainedStake = (): bigint | undefined => {
    if (!Array.isArray(flow.tcyClaims) || flow.tcyStake === undefined) return undefined
    let staked = 0n
    let next = 0
    for (const event of flow.events) {
      for (; next < claims.length && claims[next].height <= event.at.height; next++) staked += claims[next].amount
      if (event.kind === 'transfer') {
        if (event.debit?.kind !== 'thorchain' || event.debit.position !== 'tcy' || event.from !== subwallet) continue
        for (const coin of event.coins) if (coin.denom === 'tcy') staked += coin.amount
        continue
      }
      const sender = event.senders.length === 1 ? event.senders[0] : undefined
      if (event.to !== subwallet || sender?.kind !== 'own' || sender.position !== 'tcy' || sender.reward) continue
      for (const coin of event.coins) {
        if (coin.denom !== 'tcy') continue
        if (coin.amount > staked) return undefined
        staked -= coin.amount
      }
    }
    for (; next < claims.length; next++) staked += claims[next].amount
    return flow.tcyStake > staked ? flow.tcyStake - staked : 0n
  }
  const unexplained = unexplainedStake()
  if (unexplained) claims.unshift({ height: 0, amount: unexplained })
  let claimed = 0
  const stakeClaims = (height: number) => {
    for (; claimed < claims.length && claims[claimed].height <= height; claimed++) {
      let totals = thorTotals.get('tcy')
      if (!totals) thorTotals.set('tcy', totals = new Map())
      bump(totals, 'tcy', claims[claimed].amount)
    }
  }
  const reserveDebits: ReserveDebit[] | undefined = options.returnDebits ? [] : undefined
  let items = 0
  for (const event of flow.events) {
    if (++items % OWN_FUNDS_YIELD_EVERY === 0) await new Promise<void>(resolve => setImmediate(resolve))
    stakeClaims(event.at.height)
    now = event.at.height
    followedNow = 0
    if (event.kind === 'transfer' && event.debit && event.from === subwallet) {
      const key = `${event.tx}|${event.scope}`
      const kind = event.debit.kind
      const product = kind === 'contract' ? event.debit.product : undefined
      if (product) debitsSeen.set(`${key}|${product}`, (debitsSeen.get(`${key}|${product}`) ?? 0) + 1)
      for (const coin of event.coins) {
        // N2: the allowance of the contract accrues on what it held up to here, before this debit adds to it or carries made units in.
        if (product) accrueContract(product, event.at.height)
        // Round 5 D: asked only where the order makes a difference.
        const unpriced = product !== undefined && noMarketDenom(coin.denom) && !selfOnlyContracts.has(product) &&
          min(get(freeOwn, coin.denom), get(own, coin.denom)) > 0n && [...(madeBy.get(coin.denom)?.keys() ?? [])].some(maker => maker !== product) &&
          await noMarket(coin.denom, event.at.height)
        const { own: fromOwn, free: fromFree, here: fromHere, makers, attested } = spend(coin.denom, coin.amount, product, kind === 'reserve', unpriced)
        if (reserveDebits && kind === 'reserve') {
          reserveDebits.push({ height: event.at.height, tx: event.tx, to: event.to, denom: coin.denom, amount: coin.amount, fromOwn: attested,
            ...(event.debit.leaf ? { leaf: event.debit.leaf } : {}), ...(event.debit.inner ? { inner: event.debit.inner } : {}) })
        }
        if (kind !== 'contract' && kind !== 'thorchain') {
          // D3: made units that left the account take their pool's cover with them, and leave the principal (round 5 P) as that cover.
          const cover = noMarketDenom(coin.denom) ? syncPools(coin.denom) : new Map<string, bigint>()
          const bare = fromOwn - (positiveIn(cover) ? [...makers.values()].reduce((sum, units) => sum + units, 0n) : 0n)
          for (const [denom, units] of [[coin.denom, bare] as [string, bigint], ...cover]) {
            if (units > 0n) flows.push({ in: false, denom, units, height: event.at.height })
          }
          continue
        }
        if (key !== messageKey) {
          messageKey = key
          productInputs = new Map()
        }
        // OMK rows 5, 6, 9: a receipt sent back to the contract that paid it for an own deposit is the sub-wallet's own claim (its share only).
        const redeemable = product ? receipts.get(product) : undefined
        const redeemed = redeemable ? min(coin.amount - fromOwn, get(redeemable, coin.denom)) : 0n
        if (redeemed > 0n) redeemable!.set(coin.denom, get(redeemable!, coin.denom) - redeemed)
        if (kind === 'thorchain' && event.debit.newNode !== undefined) {
          // Review H1: a BOND that made the account the operator of the node it created: no position, and that bond is never own again.
          // Re-review R1, F1: `*` from a withheld transaction that paid the bond module, or a bond-module debit with neither a position nor a
          // node (fundingSources.ts): every bond from its block on.
          const made = `bond:${event.debit.newNode}`
          if (!operated.has(made)) operated.set(made, event.at.height)
        }
        if (kind === 'thorchain' && event.debit.position) {
          // REVIEW-node M3: into a THORChain position of its own (THORNode's events of the transaction name it): that position's contribution,
          // never an inbound's input as well (a refund answers no successful add; a withdraw draws on the position).
          let held = thorPositions.get(event.debit.position)
          if (!held) thorPositions.set(event.debit.position, held = new Map())
          // Owner's decision of 2026-12-06: the first own bond at a node, from which on its rebonds must be known (FundingFlow.bondMarks).
          if (bondNodeOf(event.debit.position) !== undefined && !bondedSince.has(event.debit.position)) bondedSince.set(event.debit.position, event.at.height)
          accrue(`thor:${event.debit.position}`, held, event.at.height)
          if (fromOwn > 0n) bump(held, coin.denom, fromOwn)
          let totals = thorTotals.get(event.debit.position)
          if (!totals) thorTotals.set(event.debit.position, totals = new Map())
          bump(totals, coin.denom, coin.amount)
        } else if (kind === 'thorchain') {
          if (event.tx.startsWith('BLOCK-')) {
            // The swap queue taking secured assets in EndBlock: no inbound's transaction; a record's `coin` claims it later.
            const queued = queue.get(coin.denom) ?? { spent: 0n, own: 0n }
            queued.spent += coin.amount
            queued.own += fromOwn
            queue.set(coin.denom, queued)
          } else {
            let input = nativeInputs.get(event.tx)
            if (!input) nativeInputs.set(event.tx, input = { spent: new Map(), own: new Map() })
            bump(input.spent, coin.denom, coin.amount)
            bump(input.own, coin.denom, fromOwn)
          }
        } else if (product) {
          // What it paid a contract, and how much of it was its own: the own proportion of its position there (what a third party's
          // value paid in lowers for good).
          let held = position.get(product)
          if (!held) position.set(product, held = new Map())
          const known = held.get(coin.denom)
          const entry: Holding = known && !known.closed ? known : { own: 0n, total: 0n, open: 0n, openOwn: 0n, closed: false }
          // FINAL-REVIEW2-FIX node: of a coin no market prices, only free units and units this very contract made count as the account's own
          // share here; units another contract made (a FIN pair's fill of this contract's receipts) never grow a self-only claim.
          const mine = noMarketDenom(coin.denom) ? fromFree + fromHere : fromOwn
          entry.own += mine
          entry.openOwn += mine
          entry.total += coin.amount
          entry.open += coin.amount
          held.set(coin.denom, entry)
          // F1, F5: what the account offers the contract in this coin since it last came back in full, and of it its own (any maker's units).
          let offered = offers.get(product)
          if (!offered) offers.set(product, offered = new Map())
          const offer = offered.get(coin.denom) ?? { own: 0n, total: 0n, out: 0n }
          offer.own += fromOwn
          offer.total += coin.amount
          offer.out += coin.amount
          offered.set(coin.denom, offer)
          // FINISH-FIX P1/P2, FINAL-REVIEW1-FIX node: what this message paid this contract (the same action's input, per contract).
          let paid = productInputs.get(product)
          if (!paid) productInputs.set(product, paid = { spent: new Map(), own: new Map(), plain: new Map(), free: new Map(), left: new Map(), parked: new Map() })
          bump(paid.spent, coin.denom, coin.amount)
          bump(paid.own, coin.denom, fromOwn + redeemed)
          bump(paid.plain, coin.denom, fromOwn)
          bump(paid.free, coin.denom, fromFree)
          // C5, D1: made units of the coin this contract made, sent back to it, are parked in its pool (an ask of them): no lot of their own.
          // Only units the pool holds as made; free units never.
          const pool = fromHere > 0n ? poolOf(product, coin.denom) : undefined
          const parked = pool ? min(fromHere, heldOf(pool)) : 0n
          if (parked > 0n) {
            pool!.parked += parked
            bump(paid.parked, coin.denom, parked)
          }
          // D3: made units of another contract's pool paid in take that pool's basis share with them, frozen, until paid back one for one.
          for (const [maker, units] of makers) carry(product, coin.denom, maker, units)
          const kept = fromOwn - parked
          // The contribution a capped payout draws on: only the own part of what it paid a contract may be paid back to it as own.
          if (kept > 0n) {
            let outstanding = contributions.get(product)
            if (!outstanding) contributions.set(product, outstanding = new Map())
            // CR-2 (round 5 L): the contribution is what went in; an own repay in a loan's coin also links it to the collateral it stands for.
            // Round 3 CR2: of a coin no market prices only free units repay, unit for unit (their count is a value: R1). Made units (another
            // maker's, carried, worth their basis there; N1b) and units with no known maker never free collateral (toward waiting, 4.2).
            release(product, coin.denom, noMarketDenom(coin.denom) ? min(kept, fromFree) : kept, event.at.height)
            // OMK row 3 (REVIEW1-node): the contribution is a lot of this block (a limit order's placement).
            placeLot(product, coin.denom, get(outstanding, coin.denom), kept, event.at.height)
            bump(outstanding, coin.denom, kept)
            bump(paid.left, coin.denom, kept)
            // FINAL-REVIEW1-FIX node: of a coin no market prices, the free units the contract now holds for the account.
            if (noMarketDenom(coin.denom) && fromFree > 0n) {
              let byDenom = freeHeld.get(product)
              if (!byDenom) freeHeld.set(product, byDenom = new Map())
              bump(byDenom, coin.denom, min(kept, fromFree))
            }
          }
        }
        if (noMarketDenom(coin.denom)) syncPools(coin.denom)
      }
    }
    const owner = creditOwner(event, subwallet)
    if (owner === undefined) continue
    // C1: a contract's credit in a message of the account's own is settled with the others of its segment. Every segment of the message
    // whose debits the replay has passed is settled then, in address order (the one tolerance budget is used in a fixed order).
    const segment = segmentOf.get(event)
    if (segment && !segment.labels) {
      const ready = (segmentsOf.get(segment.message) ?? [])
        .filter(other => !other.labels && (debitsSeen.get(`${other.message}|${other.product}`) ?? 0) === other.debits)
        .sort((a, b) => (a.product < b.product ? -1 : a.product > b.product ? 1 : 0))
      for (const other of ready) await settle(other)
    }
    // Each coin's own part by the rules, then less what the accounting held back of it (foreign by definition).
    let partial = false
    for (const [index, coin] of event.coins.entries()) {
      const label = segment?.labels?.get(event)?.[index] ?? await ownPartOf(event, coin)
      const part = min(label.own, coin.amount)
      if (part < coin.amount) partial = true
      const held = min(holdBack.heldCredits?.get(event)?.[index] ?? 0n, coin.amount)
      const before = get(own, coin.denom)
      receive(coin.denom, coin.amount, min(part, coin.amount - held))
      // FINAL-REVIEW1-FIX node: of a coin no market prices, the free units of what became own and the made ones by their maker.
      if (noMarketDenom(coin.denom)) labelUnits(coin.denom, get(own, coin.denom) - before, label)
    }
    if (partial) {
      const why: ForeignCredit = owner === 'own' ? 'third_party' : owner
      classes.set(why, (classes.get(why) ?? 0) + 1)
    }
    // F5: a coin the contract pays back closes that much of what the account offered it in that coin (after its settlement read them).
    const paidBy = event.kind === 'transfer' && event.credit?.kind === 'external' ? event.credit.product : undefined
    const offered = paidBy ? offers.get(paidBy) : undefined
    for (const coin of offered ? event.coins : []) {
      const offer = offered!.get(coin.denom)
      if (!offer) continue
      offer.out -= coin.amount
      if (offer.out <= 0n) offered!.delete(coin.denom)
    }
  }

  // The replay must end where the chain is, or nothing is attested (the accounting checked the same balances).
  const balances = flow.balances.get(subwallet) ?? new Map<string, bigint>()
  const slack = [...flow.slack.values()].some(byDenom => [...byDenom.values()].some(extra => extra > 0n))
  const consistent = !slack && [...debt.values()].every(owed => owed === 0n) &&
    [...new Set([...balances.keys(), ...own.keys(), ...foreign.keys()])].every(denom =>
      get(own, denom) + get(foreign, denom) === get(balances, denom))

  const attestable = new Map<string, bigint>()
  const unattested = new Map<string, bigint>()
  const swapDenoms: string[] = []
  for (const coin of holdBack.coins.values()) {
    if ((coin.reasons.get('swap_in_progress') ?? 0n) > 0n) swapDenoms.push(coin.denom)
    const amount = consistent ? min(get(own, coin.denom), coin.shieldable) : 0n
    if (amount <= 0n) continue
    attestable.set(coin.denom, amount)
    // R1: of a coin no market prices, the Reserve takes as own only free units and a self-only contract's made units (a shield spends
    // those first, `spend`).
    if (!noMarketDenom(coin.denom)) continue
    const held = get(own, coin.denom)
    let trusted = min(get(freeOwn, coin.denom), held)
    for (const [maker, units] of madeBy.get(coin.denom) ?? []) if (selfOnlyMakers.has(maker)) trusted += units
    const taken = min(min(trusted, held), amount)
    if (taken < amount) unattested.set(coin.denom, amount - taken)
  }
  const sorted = (map: Map<string, bigint>) => new Map([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  return { subwallet, height: holdBack.height, foreign: classes, swapRunning: swapDenoms.length > 0, swapDenoms: swapDenoms.sort(),
    own: sorted(attestable), ...(unattested.size > 0 ? { unattested: sorted(unattested) } : {}), ...(reserveDebits ? { reserveDebits, consistent } : {}) }
}

/** Whether a running swap may yet take this coin (K-N1: only the swap's coins are held; a reading that names none holds every coin). */
export const heldBySwap = (reading: OwnFundsReading, denom: string): boolean =>
  reading.swapRunning && (reading.swapDenoms === undefined || reading.swapDenoms.includes(denom))

/**
 * For each requested coin, what this reading lets the node attest of its denomination into the Reserve: its own value less the units the
 * Reserve never takes as own (`unattested`, R1); 0 where none, and 0 for a coin a running swap may take.
 */
export const ownAmountsOf = (reading: OwnFundsReading, coins: readonly { denom: string }[]): OwnAmount[] =>
  coins.map(coin => {
    const own = reading.own.get(coin.denom) ?? 0n
    const unattested = reading.unattested?.get(coin.denom) ?? 0n
    return { denom: coin.denom, amount: heldBySwap(reading, coin.denom) || unattested >= own ? 0n : own - unattested }
  })

/**
 * Whether the node may attest these coins as the sub-wallet's own: no running
 * swap of it that may take one of them, then each coin against its own value.
 * Refusing is always safe: the return then waits in the window. A refusal
 * carries the attestable amounts, and its kind is `held_back` while a swap
 * that may take a requested coin runs (transient: the endpoints answer it as
 * `503 swap_in_progress`, never as a refusal), `not_own_funds` when a coin has
 * no own value at all, and `own_funds_insufficient` when each has some but a
 * coin is above it.
 */
export const decideOwnFunds = (reading: OwnFundsReading, coins: readonly { denom: string; amount: bigint }[]): OwnFundsDecision => {
  const own = ownAmountsOf(reading, coins)
  if (coins.some(coin => heldBySwap(reading, coin.denom))) return { granted: false, kind: 'held_back', own }
  if (coins.length === 0 || coins.some(coin => coin.amount <= 0n)) return { granted: false, kind: 'own_funds_insufficient', own }
  const short = coins.flatMap((coin, index) => (coin.amount > own[index].amount ? [own[index].amount] : []))
  if (short.length === 0) return { granted: true }
  return { granted: false, kind: short.includes(0n) ? 'not_own_funds' : 'own_funds_insufficient', own }
}
