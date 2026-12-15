# Own funds: made units, one model

This is the design for the made-units part of the node's own-funds reader (`src/v2/screening/ownFunds.ts`). It was written against
`node-final` at `51d3ec7` and changes no code. It covers five things:

1. One accounting under which both invariants below hold.
2. Every branch of today's made-units code, mapped to that accounting.
3. The answer to every case from the four review rounds and to the owner's cases (a) and (b).
4. What the chain's records cannot decide, and which way the model errs there.
5. The smallest code change that gets the code to the model, and the tests for it.

Line numbers without a commit are `ownFunds.ts` at `51d3ec7`. A review item's own line refers to the commit that review read.

The invariants:

- **I1.** Money that comes back after the account's own action is own and never waits. This includes the own part of every resting
  order and of every partial fill.
- **I2.** New money is never counted own, whatever it is converted into, made into, or sent around through contracts. New money is a
  deposit, or a third party's money sent onto a sub-wallet.

Neither may be given up for the other in a common case. Where a constructed case forces an error, the rule must state which way it
errs and give a bound. The bound must not let new money of any size skip the wait. The attacker controls his own deposits, the
contracts he instantiates, and when and how much he orders.

## 0. Result in short

- **The model.** The node keeps a ledger of own lots per contract. The coins no market prices that a contract made for the account
  form one pool per (contract, coin). The pool holds the made units and their basis, which is the own lots they stand for. The
  credits of one message from one contract are settled together, in a fixed order of draws (1.5). How much the records say about
  which position a payout belongs to sets the tier (1.6). With FIN's events the attribution is exact (Tier 1). With FIN's order rule
  and the kinds of the account's positions it is exact for an account whose orders on a pair all offer the same coin (Tier 1k). With
  bank sends alone the made units stand for every own lot at the contract in the coins the account offered there, either or (Tier 3).
- **I2** holds in every tier, proved in 1.7. **I1** holds in Tier 1 and Tier 1k, with two exceptions that no record can value
  (section 4): the proceeds of free units of a coin no market prices, and gains beyond the basis. In Tier 2 and Tier 3, own money of
  the account's other positions at the same contract can also wait. Foreign money is never counted own.
- **Three rules of today break I2 and the model drops them.**
  - P1: free units of a coin no market prices, sold on a FIN pair in an own call, bring back whatever the book pays. This has no
    bound (4.1).
  - `absorb` fires only when the message had a payout in the input's coin. This leaves case (a) at 5,000 RUNE counted own where 1 or
    100 is right.
  - `park` parks free units in a contract's made group. Unrelated free units then unlock a frozen basis (4.1).
- **The owner's cases.**
  - Case (a), Tier 1: rune 1 or 100, and the third party's 5,000 never.
  - Case (b), Tier 1 or 1k: D gives rune 100,001 of 100,001, C gives 5,400 of 5,400, R3 gives 1,400.
  - With bank sends alone (Tier 3): case (a) gives rune 0 (the new range's input waits). Case (b): D gives 1, C 400, R3 1,400.
  - Case (b) is closed by Tier 1k, which needs no amounts in FIN's events.
- **The change** (section 5): settle each message's credits together; one pool per (contract, coin); the tiers; P1 out (the owner's
  decision of 30.11. reversed, so it needs the owner's word); claims of fills in a coin no market prices become made units; a reader
  for FIN's position events. That reader needs FIN's event schema confirmed against recorded mainnet transactions first.
- **Round 2 (1.9).** The fourth review's ten findings changed σ of claims (offers since the coin last came back), E-53's message
  share (per contract), own calls at a FIN pair (made by the rule), carried units (back first, at their basis only, never in a new
  basis), the spend order (D4), the yield allowance (only on what a draw may take), P1 (off) and the Reserve (R1: made units of a coin
  no market prices are attested only from a self-only contract). P1 and R1 reverse parts of the owner's decisions of 30.11.2026.
- **Round 3 (1.10).** The fifth review's five findings changed: whether a message paid a contract is read per contract, so a plan of
  several calls reads as its calls one by one (B; 1.5's premise that every debit of a message comes before its credits is false for
  such plans); F3's exception keeps back only the open offer net of what of it came back (O); a claim values the basis of carried made
  units, and a pool basis it converts, at the better of their own block and the claim's (C, OMK row 3); a carried basis paid back
  accrues at its maker only from then on (N2b); of a coin no market prices only free units repay a CR-2 lien (CR2, which broke I2
  with no bound). None needs the owner's word: B, C and N2b are exact in every case found; O and CR2 err toward waiting, bounded in 4.8.
- **Round 4 (1.11).** The sixth review's four findings changed: τ comes before steps 5 and 6, and its base is every step's (T); a
  claim at a pair keeps back the open offer of a coin net of what came back, as F3 does (K); the better block of a claim's lots
  only at one of Rujira's FIN pairs (F); and there the lift it gives beyond the claim block draws on one budget per sub-wallet of
  200 % of the principal inside, which does not renew (R). R is the one residual the records force: a chain of claims over price
  swings cannot be told from an honest trader's. Within the budget it errs toward own, beyond it toward waiting (4.9). Tier 1 ends it.
  Owner 04.12.2026: 200 % (it was 100 % in round 4), because a very volatile coin can give an honest trader a very good fill; a claim
  of the whole principal keeps its full lift up to the claimed coin rising 3x against the offered one (1.11 R).
- **Round 5 (1.12).** The seventh review's fifteen findings changed the model in five places and the code in four more. In the model:
  the principal both budgets are a share of is the most the Reserve had inside at one time, at prices no later block changes (P); a
  repaid loan and the second leg of a round trip leave the collateral as a link whose gain draws on the lift budget, where CR-2 gave it
  back with no price and no bound (L, which broke I2); what is made of made units refers to them, so a basis is found through every
  contract the units go on to, and one basis pays all the coins a share is redeemed in (B); a self-only contract pays in the share of
  what is in it now, not of everything that ever was (S, which broke I2); made units leave before free ones where nothing prices the
  coin (D). In the code: a claim takes the order that was filled (C); a contract the message paid nothing has no message share (M); τ
  never costs what a parked basis could have paid (T); units sold are no open offer (O). Nothing waits for the owner's word but one
  reading of his budget (1.12 P); the errors left are in 4.10.
- **Round 6 (1.13).** The eighth review's eleven findings changed the model in six places and the code in five more. In the model: a
  sale, claim or range taken out at a pair beside a resting order takes what it converted, and the other reading stays an order link (E);
  an order is worth any block of its life, not only its two ends (W); made units given as a loan's collateral come back with their basis
  when it is repaid (G); a link's units may rest in a pool's basis (L); a message's share is that of the value its call paid (M); the
  budgets keep what they gave in the principal's own coins (P). In the code: a link's units are plain units, never carried ones (L), a
  payout to a stake is yield before it is a sale (Y), stale offers of a stranger weigh on no later claim (O). The errors left are in 4.11.
- **Round 7 (1.14).** The ninth review's three findings changed the model in two places. A link that gives made units back is booked only
  for what of the payout the contribution and the basis of the pools the message redeems do not cover, so made units sold where no pair
  is, read as a loan, no longer take the free units and the deposit paid in there after them (G, which broke I1 in a common case). What a
  budget gave is kept per peak of the principal; of a peak whose coins left it counts as given of what took their place, never below what
  it was given at, so a cycle through another coin and that coin's fall reopen neither budget, and a part no price names counts what it was
  given at, not nothing (P, which broke I2: at a fall to 1/10 each cycle reopened most of the lift budget). The errors left are in 4.12.
- **Found while modelling, not probed in this step.**
  - Today a claim (`order.withdraw`) of a resting bid's fill in a coin no market prices counts nothing. This is I1 in a common case.
  - A FIN price that one party sets on both sides of a book is no bound for free units (I2, outside made units).
  - The inherited 5 % tolerance renews with every fresh sub-wallet.

## 1. The model

### 1.1 Terms

- **Priced coin**: a coin the price reference values at the block, either from a THORChain pool or from a FIN range (1,000 RUNE of
  depth on both sides).
- **Coin no market prices**: a coin no THORChain pool names (`noMarketDenom`), for which the price reference reads "no market" from
  full reads (`noMarket`). Both definitions are unchanged. The examples use `x/thin`.
- **Free units**: own units of such a coin with no basis. They came from the Reserve, or were deposited.
- **Made units**: own units of such a coin that a contract paid out for own value the account spent there.
- **Lot**: own units of one coin that the account put into one contract and has not had back, with the height they came in at
  (OMK row 3). The **contribution** of a contract is its lots. Tier 1 keeps the lots per position (an order, a range).
- **Pool (C, x)**: the made units of coin `x` that contract C made for the account, wherever they are now, together with their
  **basis**. The basis is the lots at C that those units stand for. Made units are **held** while the account holds them as own, and
  **parked** while they rest in C again (an ask of them). One pool exists per (C, x).
- **Ordinary lots**: the lots of a contribution that are in no pool's basis.
- **σ**: the own share of what the account paid C, the lowest over the coins (today's `shareBy(plain)`).
- **τ**: the 5 % tolerance, drawn from the sub-wallet's one budget (`TOLERANCE_BUDGET_BPS`, `CONTRACT_TOLERANCE_BPS`). Also THORChain's
  1 % per action, and the yield allowance (`YIELD_ALLOWANCE_BPS_PER_YEAR`). None of these change in this design (4.7).

### 1.2 Records the node reads

These are read today and are unchanged:

- Bank transfers of the sub-wallet per transaction and message (`msg_index`): debits (into a contract with its product, into a
  THORChain position, to the Reserve, public, another sub-wallet) and credits (Reserve funding or withdrawal; external with
  `product`, `paidIn`, `ownCall`, `claim`, `selfOnly`, `minted`; move; unfollowed).
- `message` events (`sender`, `action`), which say whose call it was. `execute`/`wasm` events (`_contract_address`, `action`), which
  say which contracts ran.
- The claim events of the user-priced list (`wasm-rujira-fin/order.withdraw` with attribute `owner`, from the policy file).
- `mint` events of the `denom` module (`mint_to_address`, `amount`), which say a contract minted a receipt (`receiptMinter`).
- THORNode's records linking a payout to the sub-wallet's own inbound, its position events (LP, RUNEPool, TCY), and the swap queue.
- Since the owner's decision of 2026-12-06 (1.15): THORNode's `bond` events of the account's own node bonds (`bond_paid`,
  `bond_returned`, `bond_reward`), and the rebonds and operator rotations that name the account (`rebond`, `operator_rotate`).
- The price reference: pool prices, FIN ranges at bucket ends (with their cut marks), `noMarket`, `finPair` (a pair made by an address
  that stored FIN code, listed at or after the block) and `recorded`.
- The policy file's self-only list.

These are new in the model, and come from the same transaction results the node already parses:

- **Tier 1**: FIN's own events of the account's messages and claims. Per position of the account that changed (owner, kind, side and
  price or range id), the amounts in, out and filled, and for a trade the maker order's owner.
- **Tier 1k**: only the kinds, that is which of the account's positions at a pair are orders and which side they offer. These can come
  from the same events or from the execute message bodies.

The node reads one of these events today (`order.withdraw`, attribute `owner`). The others, and whether any carries amounts, are
**not confirmed**. Section 5 makes confirming them against recorded mainnet transactions the first step.

### 1.3 State per sub-wallet

`own[d]` and `foreign[d]` per coin; `freeOwn[x]` and `madeBy[x][C]` (unchanged); per contract C the ordinary lots and the pools (C, x)
with units, parked and basis; and, unchanged, the tolerance budget, the yield allowance, CR-2 liens and links, the self-only
positions and the receipts.

### 1.4 Debits

- **D1.** Own units the account pays into C become lots of C (today's `contributions`, `placeLot`). Made units of `x` paid into the
  contract that made them are parked in pool (C, x) and add no lot (`park`). Only made units held as made are parked, never free
  units (4.1).
- **D2.** Foreign units add no lot. They lower the own share of the account's position at C (`position`).
- **D3.** Units that leave to the Reserve, a public address, another sub-wallet, a third party or another contract take their
  pool's cover with them (`heldMade` falls). The basis share they stood for stays hidden at C, and is **frozen**: no draw sees it.
  Into another contract the claim goes with them (carried units, 1.9 N1b), and through what is made of them (1.12 B).
- **D4.** Which own units of a coin no market prices leave first: 1.9 F6 and 1.12 D.

### 1.5 Credits: one settlement per message and contract

In an execute with funds, the funds move before the contract runs, so a call's debits come before its credits. One message can hold
several calls, though: the sub-wallet's `call_subwallet` runs a plan of calls in one message, and the plan's fee sends come after
all of them. (Until round 3 this section said that every debit of a message comes before its credits; for such plans that is false,
1.10 B.) The node therefore settles the credits from C to the account in one message (`tx|msg_index`) together, after that message's
debits into C before them; a debit into C after them starts the next settlement. Whether the message paid C is read from what it
paid C before the credits (`input`), never from the message as a whole (`paidIn` says only that the sub-wallet sent value somewhere
in it), so a contract the message paid nothing is read as when it was called alone. The order of the bank sends inside the message
(fill first, refund first, one send) then makes no difference. Settlement runs these steps in order. Each step takes only what the
steps before it left.

1. **Parked made units come back.** A payout of `x`, up to what pool (C, x) has parked, is own made units, one for one. The pool's
   parked count falls; its basis and units stay.
2. **The same coin back.** This step has two parts.
   - (a) In the message that paid C, a payout of a coin the message paid and did not park comes back one for one from that
     message's own lot, up to what it paid. This is a refund. For a coin no market prices it holds only when the message paid C
     nothing else (free units then come back free). Otherwise the rule can have made those units from the other coin, so their
     payouts go to step 3, whose basis covers the message's own lot of that coin too. Tier 1 follows the statements instead of (a).
     A claim at a FIN pair that pays one coin is a fill, never such a refund: (a) is skipped there (1.13 E).
   - (b) After that, a payout in a coin that the rule does not make in this message is drawn one for one from that coin's lots. A claim
     at a FIN pair that pays one coin is the fill of an order in the other coin, so there step 4 on the other coins' lots comes first,
     and (b) takes what is left (1.12 C). An action that pays one coin a market prices is a sale of what its message paid in the other
     coins: that input pays it first, at the block's price, after the links are booked, and (b) takes what is left (1.13 E). At a FIN
     pair the other reading of either draw stays an order link, and so does a coin (b) took one for one while the other coin's lots stay
     (at the end of the settlement). Which lots depends on the tier:
     - Tier 1: the position the statement names.
     - Tier 2: the action's input. Nothing else is there.
     - Tier 3: the ordinary lots at C.
     - Tier 1k: for the coin the account offers at C, the ordinary lots and then the pool basis of that coin. The payout is unspent
       offer, so it never was part of what the units were made from.

   Steps 2 and 4 together are today's `draw`, so τ applies to the base of both, and of 5 and 6 (1.11 T).
3. **Made by the rule.** The rule applies when either of these holds:
   - The account called C and paid it own value in this message (`ownCall`, `input`, not a claim), and C minted the coin (`minted`)
     or C is one of Rujira's FIN pairs (`finPair`).
   - With FIN's records (Tier 1, 1k, 3 on a Rujira FIN pair), the payout is a claim of a fill. A claim-flagged message can also
     carry a retract's unspent offer (FIN marks the message, not each send). So a claim keeps back, of a coin the account still
     offers there, the open offer net of what of it came back, up to its ordinary lots of that coin; 2 (b) returns those one for one,
     and the rule takes the rest (1.11 K).

   A payout in a coin no market prices that the rule applies to is made units, own in the share σ. They join pool (C, x). The basis
   that joins with them depends on the tier:
   - Tier 1: the lots the statement says the fill spent.
   - Tier 2: the action's input less the refunds of step 2.
   - Tier 1k and Tier 3: every ordinary lot at C in the coins the account offered there. Of `x` itself, the smaller of two amounts:
     the units made, or the ordinary lots of `x` at C (the message's own lot of `x` included).
4. **Priced coins, E-53.** A payout of a priced coin draws the ordinary lots of other coins by their value at the block. A claim at
   one of Rujira's FIN pairs values each lot at the best hour of its life too, from its placement to the claim (OMK row 3; 1.11 F;
   1.13 W), the lots that give most first (1.12 C); what that
   gives beyond the claim block's value (the lift) draws on one budget per sub-wallet, 200 % of the principal (1.12 P), which does not
   renew (1.11 R). Made units carried in from another contract count at their maker's basis only (1.9 N1b); such a claim values that
   basis at the block they were carried in too (1.10 C). A loan's draw on them, at a contract that is no order book, is recorded and
   given back when the loan is repaid (1.13 G). A payout of a message that paid C nothing takes the yield allowance before carried units
   (1.13 Y); one that paid C takes them first. Then τ from the budget.
5. **Parked units converted.** What step 4 left draws on the basis share of the pool units parked at C, and gives those parked units up
   in proportion: the contract converted them, as when an ask fills. Carried units that made units of C stand for (1.12 B) are drawn
   here too, after the parked ones, or the receipts a message redeems would find their basis gone. Then τ is topped up.
6. **Either or.** What step 5 left draws on pool bases only as far as their units are still held. It turns that share of the units
   foreign. Such a claim values those basis lots by their own blocks too, as step 4 does (1.10 C). Then τ is topped up.
   τ is 5 % of the base of steps 2, 4, 5 and 6 together, once per coin, and comes before steps 5 and 6: a gain within τ never turns
   made units foreign or gives parked units up (1.11 T).
7. **The rest is foreign.**

In steps 4 to 6 the coins one message pays draw one basis together (1.12 B), and before a payout draws at all, a link of C may be
booked as the collateral it stands for (CR-2, 1.12 L).

When a pool has no units left (all of them came back to C and were converted), its basis becomes ordinary lots again (`prune`). A
pool whose units left the account keeps its basis frozen. Only step 2 in Tier 1 or Tier 1k draws a frozen basis.

When one message has credits from several contracts, the contracts are settled in address order, so the shared τ budget is used in
a fixed order.

### 1.6 Tiers

- **Tier 1, statements.** C is a FIN pair (by code checksum, as `finPair`) and FIN's events in the message name each of the
  account's positions at C that changed, with the amounts in, out and filled. Those amounts reconcile per coin with the bank sends.
  A trade names its maker order's owner, so a fill of the account's own order by its own swap is no conversion. Every credit then
  belongs to its position, and the lots are per position. If the amounts do not reconcile, the message is settled as Tier 3 and
  `own_funds.fin_statement_unreconciled` is counted.
- **Tier 1k, kinds.** C is a FIN pair and the account's positions at C are orders (no range) that all offer the same coin. Tier 1k
  rests on FIN's order rule: a pair pays an order's owner only (a) the unspent offer of that owner's orders, (b) the filled proceeds
  of those orders, and (c) in the owner's own message, a swap's output and refund. Under that rule, a payout of the offered coin is
  unspent offer (step 2), and a payout of the other coin is proceeds (step 3). Both the rule and the kinds have to be confirmed
  (4.5).
- **Tier 2, alone.** Before the message, C held no ordinary lot, no pool basis and no parked unit of the account. Every credit of C in
  the message is then the action's.
- **Tier 3, pooled.** Every other case: any app without such events, a FIN range, or orders on both sides of a pair.

### 1.7 I2, proved

**Statement.** For a sub-wallet, the own value it can count is at most the own value the Reserve paid in, plus the market moves of
priced lots it holds, plus τ, the yield allowance and the lift budget (200 % of the principal, 1.11 R and 1.12 P). Made units count only
through their basis. The full definition follows below.

Call the account's **claims** its own units held, its ordinary lots, and the pool bases whose units are held or parked. A frozen
basis is not a claim.

- **L1, claims are created only by own funding and by the allowances.** A Reserve funding of the sub-wallet creates claims. τ, the
  yield allowance and the lift budget (at most 200 % of the principal) add claims within their bounds. A deposit is not in a
  sub-wallet at all before the Reserve's wait. A third party's transfer onto the sub-wallet creates no claim (D2, and it is foreign on
  arrival). Every other step moves a claim or ends it.
- **L2, every own label ends at least the claim it labels.** Taking the steps in turn:
  - Steps 1 and 2 move a lot or parked units back to the wallet one for one.
  - Step 4 ends lots worth at least what it labels at the claim's block, less τ and the lift. Until round 4 this read "less τ" alone:
    under OMK row 3 a lot is worth what it labels only at its placement block, and a chain of claims compounds the move (1.11 R). The
    lifts of all claims together stay within the budget, 200 % of the principal. So do the gains of all links (1.12 L): until round 5
    a repay moved the collateral back at any price, which no step of this proof covered. Round 6 (1.13): a lot's best hour lies anywhere
    in its life (W), an order link holds the other reading of a payout at a pair (E), and a repaid loan gives back the made units it drew
    with their basis (G); each draws on the same budget for what it gives beyond the units, and each link's units are its own plain units
    (or kept for it in a pool's basis), ended when it is booked or paid back. What the budgets gave is kept in the principal's own coins
    (P), so a move of RUNE neither reopens nor shrinks them.
  - Step 3 turns lots into basis and creates units that are worth nothing priced except through that basis.
  - Steps 5 and 6 end basis worth what they label, and end the units that basis stood for (given up, or turned foreign).
  - Tier 1k's draw of a basis in step 2 ends the part FIN's rule proves unspent. That part never paid for the units.
- **L3, a basis is never drawn twice.** A basis leaves a pool only by step 5 or 6 (its units end with it), by step 2 in Tier 1 or 1k
  (it is not what the units were made from), or by `prune` (no units are left). A frozen basis (D3) stays out of every other draw, so
  units that left with real value are never followed by their basis counted again. What is made of carried units refers to them and
  holds no basis of its own (1.12 B): whichever way a basis is drawn, at its maker, where its units were carried, or where something
  made of them was sold, it is taken where it rests, once.
- **L4, Tier 3's basis covers every reading.** A payout in a coin no market prices can stand for any amount of the coins the account
  offered at C, because no price limits it. Taking every ordinary lot of those coins covers every reading of the bank sends. Of `x`
  itself, a payout of `u` units can be at most `u` of the account's own `x` handed back, which gives step 3's smaller of the two.
  Tier 2 and Tier 1 are the cases where the records narrow the readings to one.

From L1 to L4, each own label consumes a claim that was created from own money or within an allowance. New money creates none. So
new money is never counted own beyond τ, the yield allowance and the lift budget, whatever it is converted into: a contract's payout counts own only
by consuming a claim. Made into units of a coin no market prices: those units are worth only their basis. Sent around through
contracts: lots move and are never copied. ∎

### 1.8 I1, proved, and where it does not reach

Call a history **honest** when all of the following hold:

- No third party sends value onto the sub-wallet.
- Every contract pays only what its own rules give the account: unspent offer, proceeds of fills, a swap's output and refund, receipts
  for deposits, and redemptions of up to the deposit plus yield within the allowance.
- Every priced conversion falls within the block's price range and τ.

**Tier 1.** Every payout belongs to its position.

- The same coin back finds its lot, so it is own (step 2).
- A priced conversion is within the cap, so it is own (step 4).
- A payout in a coin no market prices is made units, own (step 3).
- Units handed back are own (step 1).
- Units sold back count up to their basis plus τ (step 5).

So everything is own except two kinds of payout, and records cannot value either (section 4):

- the proceeds of free units of a coin no market prices (4.1);
- what made units bring beyond their basis plus τ (4.2).

**Tier 1k.** The same holds for an account whose orders on a pair all offer the same coin, because step 2 gives back every unspent
offer one for one, including from the basis. Fills and retracts across calls and partial fills therefore cost nothing.

**Tier 2.** An order that partly rests after its message, and whose rest comes back in a later call, falls to steps 5 and 6. The cost
is bounded in 4.3.

**Tier 3.** Own lots at C that were taken into a basis wait if the units leave before those lots come back. The cost is bounded in
4.3.

The model defines the own part of a conversion of a coin no market prices as its basis. That definition is the owner's to confirm:
a gain such a coin makes cannot be told from a third party's payment, because no price values it.

### 1.9 Round 2: what the fourth review found in the model, and what changed

The fourth review of the code built from this model (`846b792`) confirmed ten findings. Seven were the model's own gaps, so the model
changed with the code; the reasons follow. Each has a test that fails at `846b792` (`ownFunds.test.ts`, `OWNFUNDS-MADE-UNITS ROUND 2`)
and the property file runs their sequence shapes (`ownFunds.property.test.ts`, the third test).

- **σ of a claim (F1, F5; was: the lowest own share of the account's lifetime position at C).** The position counted own units of a
  coin no market prices only if they were free or made by C, so own units another contract made (bow shares, x/thin bought on another
  pair) offered at C and taken back cut every later claim at C (1,000 of 101,000 counted; a 1-unit trigger cut a 1,000,000 RUNE bid
  to 1,000). And a lifetime share kept an ask long retracted in it (214 of 1,107). Now (`offers`): per (C, coin), what the account
  offered C since that coin last came back in full, and of it the own units of any maker. A claim of `x` (FIN pays a claim of one coin
  for offers of the other) takes the lowest own share over the other coins' offers. A coin consumed by a fill never comes back, so its
  offer stays in the share until the coin is offered and returned in full; the share then also holds an older own offer. σ only labels
  units: made units are worth their basis (L2), so a share that is too high labels units own that carry no more value, and one that is
  too low leaves the basis with fewer units (toward waiting in units, never in value). Round 6 (1.13 O): wrong. A stranger's offer that
  a claim or a buy took out stayed in the offers for good, so every later claim of own orders there was own only in that old share, and
  sold for another coin the payout's value waited too (x/thin 100,000 of 1,000,000). Such a part now weighs on no later claim.
- **E-53's message share (F2; was: the own share of everything the message paid, all contracts together).** A third party's dust paid
  to one contract cut another contract's payout in the same message to nothing (1,000,000 USDC from 1,000,000 own RUNE). Now the
  share is that of what the message paid the contract that pays; without a payment to it, the message's as before (wrong, and gone
  since round 5: 1.12 M). Round 6 (1.13 M): a share of units let a stranger's dust beside own units parked there take most of an own
  payout; the share is now of the value the call paid.
- **An own call at a FIN pair that is neither an action nor a claim (F3; was: nothing made).** A range converted and withdrawn alone,
  or a withdrawal no `order.withdraw` event marks, counted the converted coin as nothing (5,000 RUNE in, 5,000 x/thin back, all
  waiting). Now, after steps 1 to 6, what is left of a coin no market prices is made by the rule as for a claim (σ from the offers, the
  claim's basis), except a coin the account still offers at C: its own units of that offer came back by steps 1 and 2, and the rest
  stays foreign (toward waiting; bound: the account's open offer of that coin at C). C6 (FIN's statements) would name the position.
  Round 3 (1.10 O): the code kept back the whole payout of such a coin, so that bound did not hold; it now keeps back only the open
  offer net of what of it came back.
- **Made units of another contract back in a two-coin action (F4; was: made anew by the rule).** An action that paid C a priced coin
  and got back made units the account had carried into C (D3) made them C's units with a new basis, and their maker's basis stayed
  frozen for good (0 of 1,000 RUNE). Now, in an action, carried units come back one for one first, as their maker's units with its
  basis active again; only the rest goes to the rule.
- **Carried units at a price (N1b; was: ordinary lots for step 4).** Made units carried into another contract were valued there by
  the reference once a price appeared: 1 RUNE made 1,000,000 units that brought 1,000,000 RUNE elsewhere. Now steps 4 and 3 never see
  carried units for another coin (the same coin still comes back one for one); a payout in another coin draws, after step 4, on the
  basis frozen for them at their maker (`drawCarried`, since 1.12 B `drawStakes`; E-53 on that basis) and ends that share of the units and of the basis, so the
  basis counts once, at the maker or where the units went (1 RUNE in the case above). Round 3 (1.10 C): a claim values that basis at
  the block the units were carried in too.
- **Carried units in a new basis (N1c; was: taken by step 3).** An action paying carried units made new units whose basis took the
  carried units at their count, valued later at a price. Now step 3's basis never takes carried units; they keep their own basis.
  Since round 5 (1.12 B) the new units refer to them, and are worth that basis.
- **Spend order (F6, D4; was: made units first everywhere).** A sale of x/thin at another pair took the units FIN made first, freezing
  their basis there, and the free units then sold at FIN counted nothing (0 of 1,000). Now (D4): units with no known maker first (no
  basis); into C, then C's own made units (parked, basis kept), then free units, then other makers' units (carried); into the Reserve,
  the units the Reserve takes as own first (free units, then a self-only contract's made units), then the rest; anywhere else, made
  units before free units.
- **The yield allowance (N2, 4.7; was: on the whole contribution).** It accrued on frozen lots that no draw may see, and on carried
  units at their count: 1,000,000 RUNE frozen gave 250,018 own a year later. Now it accrues on what a draw may take: the contribution
  less frozen lots, carried units at their maker's basis, accrued before a debit adds to it, carries units in or freezes lots.
  Round 3 (1.10 N2b): and at the maker before a carried basis is active there again.
- **P1 (4.1, C4).** Off by default (`FREE_UNITS_FIN_SALE` false). On, one free unit sold into a bid of any size counted the bid own.
  Off, the surplus of such a sale waits R (toward waiting). This reverses the owner's decision of 30.11.2026 for P1 and needs the
  owner's word; the switch stays for that word.
- **R1, made units at the Reserve (N1a, N1d).** A made unit of a coin no market prices is worth only its basis, but the Reserve's note
  carries a count, not a basis: units made from 1 RUNE (any count a giveaway fill or the account's own contract hands out) were taken
  as own and came back as free units, valued at a price later. No reading of one sub-wallet can see the note come back. Now the Reserve
  takes as own, of a coin no market prices, only free units and the made units of a self-only contract (the DAO's list: their counts
  are the contract's rule, not a counterparty's). Other made units stay own where they are (I1 at their maker: handed back, sold back,
  redeemed); shielded, they take the path of a third party's money: R, the hourly cap, and incident mode's floor. `unattested` in the
  reading names them and `ownAmountsOf` leaves them out; a Strict return's debit names only the attested part (`reserveDebits`).
  Which way it errs: toward waiting, for the made units of contracts not on the list (FIN's fills, an app's receipts) moved into the
  Reserve; bound: those units; with R at its start value 0 they do not wait, only the cap and incident mode apply. This reverses the
  owner's decision of 30.11.2026 for P2's move into the Reserve (C8) for such receipts and needs the owner's word. The exact rule that
  keeps both is a note that carries its basis through the Reserve, which changes the proxy (a new cut).

What stays open, unchanged: 4.6 (a FIN price one party sets on both sides values free units at any price; free units that came out of
the Reserve after R are such units) and C6 (FIN's statements, Tier 1 and 1k).

L2 and L3 with these changes: step 1's carried return moves carried units back to their maker one for one with their basis; the
carried draw ends a frozen basis once, with the units it stood for; step 3 never takes carried units; the allowance accrues only on
claims. L1 gains R1: a shield creates a claim in the Reserve only from attested units, so a count of made units no basis covers never
becomes a free unit without the wait a third party's money takes.

### 1.10 Round 3: what the fifth review found in the model, and what changed

The fifth review of the code built from 1.9 (`0a2de39`) confirmed five findings. Three were gaps in the model's text: B (1.5's
premise about the order of a message's debits and credits), O (the bound 1.9 stated for F3, which the rule did not keep) and CR2
(CR-2's release of a lien had no rule for made units). In the other two the model's rule was right and the code missed a case: C
(OMK row 3 for a carried basis; 1.9 N1b did not say at which block) and N2b (1.9 N2's list of the points at which a contract accrues
missed one). Each has a test that fails on `0a2de39`'s code (`ownFunds.test.ts`, `OWNFUNDS-MADE-UNITS ROUND 3`, and for B the real
reader in `ownFundsBatched.test.ts`), and the property file runs their sequence shapes (`ownFunds.property.test.ts`, the fourth test).

- **B, a plan of several calls (`:1424`; was: an own call that is neither an action nor a claim needs `paidIn` unset, and a receipt
  needs `paidIn`).** 1.5 said that every debit of a message comes before its credits. That is false for `call_subwallet`, which runs
  a plan of several calls in one message, with the plan's fee sends after all of them; and `paidIn` marks every credit of a message
  in which the sub-wallet sent value anywhere. A credit of FIN beside a funded call to another contract was then neither an action
  (FIN was paid nothing) nor F3's own call (`paidIn` set):
  - a converted 5,000 RUNE range withdrawn beside a payment of 1,000 RUNE to another pair counted nothing, in either order, where
    withdrawn alone it counts x/thin 5,000;
  - a range partly converted (4,000 RUNE, 1,000 x/thin) withdrawn beside a payment to an app counted rune 4,000 without the x/thin;
  - a new range placed on the same pair in the same message hid the old one's 5,000 x/thin;
  - once the units left FIN it showed: sold on another pair for 5,000 USDC, a 5,000 USDC return was refused (granted alone).

  The receipts rule (OMK rows 5, 6, 9) had the same gap the other way: an app the plan paid nothing paid receipts, and redeeming them
  raised the message share (1,000 USDC where the calls one by one count 666). Now whether the message paid C is what it paid C
  before the credits (`input`). A contract the message paid nothing is read as when it was called alone: an own call of it (F3
  applies), no receipt. The plan reads as its calls one by one, which `ownFundsBatched.test.ts` checks through the real reader
  (`call_subwallet` with the plan's transfers and `execute_plan`'s fee sends).
  - **Which way it errs:** as the calls one by one.
  - **I2:** the rule makes only units of a coin no market prices, worth their basis (L2). A pair the account offered nothing pays
    nothing own in such a message (1,000,000 x/thin: nothing), and the units of an own bid sold back count at most the bid and τ
    (1,050 for 1,000). A pair the message did not pay at all (a router's hop) is read the same way (4.8).
- **O, F3's exception for a coin still offered (`:1661`; was: never of a coin the account still offers at C, with the bound "the
  account's open offer of that coin at C").** The rule kept back the whole payout of such a coin, not the open offer, so the bound
  did not hold:
  - a range of 1,000,000 RUNE and 1 x/thin (a unit the pair had made) converted and withdrawn counted x/thin 1 of 1,000,001 (the
    same range without the unit: 1,000,000); half converted, x/thin 1 of 500,001;
  - a converted RUNE range beside a resting ask of 1 free x/thin: 1 (2 after the ask was retracted); 1 base unit beside 10^12 RUNE: 1;
  - sold on another pair, the units brought usdc 1 where 1,000,001 is right.

  Now F3 keeps back, of a coin the account still offers at C (`offers`, its `out`), only that open offer less what of it came back
  one for one by steps 1 and 2 in this settlement; the rest is made by the rule as for a claim.
  - **Which way it errs:** toward waiting, at most the open offer of that coin at C net of what came back. Those units may be the
    offer itself; Tier 3 cannot tell, C6 would.
  - **I2:** the units the rule makes are worth their basis (L2) and take R into the Reserve (R1). A third party's units offered beside
    an own range stay theirs (an own range of 1,000 RUNE beside their 1,000,000 x/thin: at most 1,000; sold on another pair: at most
    1,050; attested in the Reserve: at most the account's 1 free unit).
  - **F5b of round 4** (the ask retracted after the made units left) now counts x/thin 1,000, Tier 1's reading T, where the old
    exception gave 500: the buy closed 500 of the 1,000 offered, step 2 gives 500 back, and the rest can only be the ask unfilled.
    The 500 the rule makes there carry no ordinary lot (the buy's basis left with the shielded units), so they count nothing elsewhere
    and the Reserve takes none of them as own.
- **C, a claim of carried made units (`:1297`; was: 1.9 N1b, E-53 on the carried basis at no stated block).** OMK row 3 values each
  lot of a claim at the better of its placement block and the claim block (step 4): an ask may fill at any time between the two, at
  the price it was placed at. `drawCarried` valued the basis of made units carried in at the claim block only:
  - 1,000 x/thin bought with 1,000 own RUNE, asked on another pair at 1 USDC (USDC worth 1 RUNE) and claimed after RUNE halved
    against USDC counted usdc 526 of 1,000, and a 1,000 USDC shield was refused;
  - any move of the payout coin beyond the 5 % budget showed (6 %: 991, 10 %: 955, 25 %: 841, 50 %: 700, 2x: 526, 10x: 105); filled
    in halves: 501; units an app minted: 526; a coin priced only after it was made: 526;
  - step 6 had the same gap for a claim that converts a pool's basis (an app's claim after a deposit: usdc 526).

  Now a carried entry keeps the block it was carried in (`height`), and a claim values its basis at that block or at its own,
  whichever gives more; step 6 of a claim values the basis lots by their own blocks (`lotsFor`), as step 4 does. Round 6 (1.13 W): an
  ask may fill at any block between the two, not only at one of them, so a lot is now valued at the best hour of its life, within the
  same lift budget.
  - **Which way it errs:** in these cases not at all (1,000 in each).
  - **I2:** the basis counts once, at the better of two blocks, plus τ and the allowance (a claim of 1,000,000 USDC after the move: at
    most 1,060; two claims: 1,060; carried in two parts: 1,060). A basis retracted after the move and asked again is dated at the new
    ask (at most 530: the stale price is not regained, and the gain beyond the basis waits, 4.2). A third party's units count
    nothing. The better block is the choice OMK row 3 makes for every lot of a claim, with its bound: the move of the price between
    placement and claim, on own value already put in.
- **N2b, the allowance when carried units come back (`:1209`; was: 1.9 N2's list of the points at which a contract accrues).** While
  made units are carried in another contract, their basis is frozen at the maker and accrues at the carrier (it is what a draw may
  take there). Paid back one for one (`backOf`), the basis became active at the maker without the maker accruing first, so its next
  accrual counted the time away a second time. B = 1,000,000 RUNE made into 1,000 x/thin at FIN, carried into an app and paid back a
  year later, gave 1,550,004 own where 1,300,004 (held at FIN all the time) is right; after four years 3,050,004 for 2,050,004.
  Cycles did not add (k = 1, 4, 16 in a year: the same 250,000 more). Now the maker accrues up to that block before the basis is
  active again (`accrueContract(maker, now)`).
  - **Which way it errs:** not at all (via the app equals held at FIN within 2 base units; k round trips a year add nothing).
- **CR2, a lien repaid with made units (`:2023`; was: CR-2 gives the collateral back for any own repay in the loan's coin, unit for
  unit).** CR-2 books a cross-coin draw as a lien in the payout's units, and an own debit into the same contract in that coin gives
  the collateral back unit for unit. Of a coin no market prices, a unit's count is a value only for free units (R1); made units are
  worth their basis (L2, 1.9 N1b). Paid in as a repay, made units released collateral by their count while their basis was carried
  in as well:
  - 1 RUNE bought 1,000,000 x/thin at one pair (basis 1 RUNE); a bid of 1,000 RUNE at FIN was claimed as 1,000 x/thin while a price
    held (step 4, a lien on the 1,000 RUNE); those 1,000 free units were shielded; 1,000 of the made units were asked at FIN and a
    third party's 1,000 RUNE claimed. The Reserve took x/thin 1,000 and rune 1,000 as own from 1,001 RUNE funded, and a return of
    1,000 RUNE was granted;
  - the same with no price at the ask, with units an app minted, with the lien at an app of the account's, and without the Reserve;
  - at fixed own capital C it grew with the cycles (C 10^6: 999,999 beyond funding at k 1, 99,999,999 at k 100).

  This broke I2 with no bound. Now, of a coin no market prices, only free units repay a lien, unit for unit. Made units of another
  maker (carried) and units with no known maker never free collateral; the contract's own made units are parked, as before.
  - **Which way it errs:** toward waiting, only where made units stand in for the loan's units: the lien stays open, the made units
    count at their basis where they went (steps 1 and 5, `drawCarried`), the loan's own units stay own where they are, and the
    collateral comes back when free units of that coin repay it. Bound: the open liens' collateral at C (4.8).
  - **I2:** 0 beyond funding at C 10^6 for k 1, 10 and 100, within τ at 10^12. The controls are unchanged (the free units asked repay:
    rune 1,000 and the return granted).

What stays open, unchanged: 4.6, C6, P1 and R1 (the owner's word), and the note carrying its basis through the Reserve (a new cut).

L1 to L3 with these changes: L2 gains CR2 (a release ends a lien only for units whose count is their value) and C (a claim ends a
carried basis at its better block, once); L3 gains N2b (a basis accrues at one place at a time); 1.5's settlement reads whether the
message paid C per contract (B), so the debits it settles after are the debits into C.

### 1.11 Round 4: what the sixth review found in the model, and what changed

The sixth review of the code built from 1.10 (`1e862d6`) confirmed four findings. Two were gaps in the model's text: T (1.5 put τ
after step 6 in the code's order and gave its base as steps 2 and 4 only) and R (1.7's L2 held under OMK row 3 only at the
placement block). In the other two the model's rule was right and the code missed a case: K (a claim-flagged message can carry a
retract's unspent offer, which F3's keep-back already covered for an own call) and F (OMK row 3 is a rule for Rujira's FIN pairs; the
code gave it to any contract whose event marked a claim). Each has a test that fails on `1e862d6`'s code (`ownFunds.test.ts`,
`OWNFUNDS-MADE-UNITS ROUND 4`), and the property file runs their sequence shapes (`ownFunds.property.test.ts`, the fifth test).

- **T, τ after steps 5 and 6 (`:1628`; was: step 4 and step 5 in one draw, then the allowance, step 6, and τ last).** A payout that a
  range or an ask returned with a gain within τ drew steps 5 and 6 before τ, so the gain was taken from the basis of made units held or
  parked beside it, and those units turned foreign or were given up:
  - 1,000 x/thin made from 1,000 own RUNE and held, a separate range of 1,000 RUNE withdrawn with 1,020: x/thin 980 where 1,000 is right;
  - 99,000 of 100,000 made units sold back on the pair for 103,950 (5 %): the 1,000 held counted 0;
  - the made units parked as an ask, the range withdrawn at 2 %, the ask retracted: 980; ten ranges at 5 % beside 10,000 held drained
    them.

  Now step 4 draws the ordinary lots, the carried basis and the yield allowance, then τ; step 5 draws the parked basis, then τ is
  topped up; step 6 converts, then τ is topped up. τ is 5 % of the base of all steps together, once per coin, from the one budget.
  - **Which way it errs:** not at all (1,000; 1,000 and the return granted; 1,000; 10,000).
  - **I2:** τ's bound is unchanged. A payout far beyond counts the range, the basis either or and 5 % of the two (2,100 of 2,000 put
    in); a third party's RUNE beside stays foreign.
- **K, a claim-flagged retract of an own ask of free units (`:1520`; was: a claim at a pair hands every unit of a coin no market
  prices to the rule).** FIN marks a message that withdraws a fill (`order.withdraw`), not each send in it. A retract of an ask partly
  filled is such a message, and the unfilled rest of the offer came back in it. The rule made those units from the account's offers at
  the pair, and step 6 then turned them foreign:
  - 10 x/thin bought, 1,000 free asked, 400 filled, the rest retracted: x/thin 10, a shield of the 600 attests 10 (an own call: 600);
  - the buy's units gone before: 600 own but not attested; 10^9 free units asked beside 1 bought, 1 filled: 0 own;
  - a bid's fill and an unfilled ask claimed in one message: 2,000 own, the 1,000 free units not attested.

  Now a claim at a pair keeps back what F3 keeps back for an own call (1.10 O): the open offer of the coin there net of what of it
  came back, up to the ordinary lots of that coin. 2 (b) returns those one for one; the rule takes the rest.
  - **Which way it errs:** as the own call (600, attested 600; 600 attested; 999,999,999; 1,000 attested). Left: a retract of one ask
    of made and free units in the message of a fill counts 700 of 1,100 (in two messages 1,100), as the own call does: step 1 returns
    the parked units before step 6 converts them for the fill. Toward waiting, bounded by the made units in that ask (4.9).
  - **I2:** a third party's units asked beside stay foreign (at most the 10 bought attested); a bid's claim with no open offer of that
    coin is made by the rule as before.
- **F, the better block at any contract that emits FIN's claim event (`own-funds-contract-policy.json:17`, `:1629`, `:1636`,
  `:1652`; was: OMK row 3 for every payout marked a claim).** The policy's user-priced FIN entry names the event type only, so a
  contract the account instantiates that emits `wasm-rujira-fin/order.withdraw` naming the sub-wallet marks its payouts claims. Such a
  contract pays what it likes, so the better block there is no reading of any record:
  - the ratchet below at two such contracts: 1,250,000 and 2,441,406 own from 1,000,000 funded (k 1 and 4), returns granted;
  - one claim after USDC rose 25 % against RUNE: 1,000,000 USDC own and a return granted, where the claim block gives 840,380.

  Now the better block is only for a claim at one of Rujira's FIN pairs (`finPair`, from the codes FIN's storer stored), in steps 4, 5
  and 6 and for a carried basis. Elsewhere a claim is valued at its block, as any payout. The policy file is unchanged (its hash is
  pinned in the store kit).
  - **Which way it errs:** toward waiting only where an app's claim-flagged payout follows a move against the lots it was paid for
    (1.10 C's ordinary lot at such a contract and an app's step 6: 1,000 to 526). Bound: that move on the claimed lots (4.9).
  - **I2:** 840,739 and 431,619 at k 1 and 4, below funding; the event adds nothing; one claim 840,380, refused.
- **R, the better block compounds (OMK row 3, `:936`; was: each claim's lots at the better of their placement block and its own,
  with no bound over claims).** The node sees an order's placement and its claim, never the block of its fill. One claim's error is
  the move between them (1.10 C). A chain compounds it, because the next claim's own value is the count the last one gave: an ask of all
  own RUNE at 1 USDC filled after RUNE fell 20 %, a bid of those USDC at 5/4 RUNE filled after RUNE came back, each claimed after the
  move, k times over two pairs: 1,250,000 / 1,562,500 / 2,441,406 / 5,960,462 own from 1,000,000 (k 1, 2, 4, 8), and 18,679,044
  over 120 days of 5 % swings. At Rujira's FIN pairs the records force it: an honest trader who sold at the market, claimed after the
  move, bought back and claimed again has the records of k 1 and is 1,250,000 own (I1). The claim block alone, a 5 % budget and dating
  lots by their lineage each leave such a trader waiting, and the claim block alone also an own ask filled at once and claimed after a
  10 % move (954,975 of 1,000,000). That is I1 in a common case, which the owner's rule forbids.

  Now what the placement block gives beyond the claim block's value (the lift) draws on one budget per sub-wallet, 200 % of the
  principal inside at the reading (`LIFT_BUDGET_BPS`, valued as τ's), which does not renew. Each claim's lifts together take at most
  what is left; beyond it each lot's lift is cut in the same proportion, so its value falls toward the claim block's. (Round 5 changed
  what the principal is, 1.12 P, and cuts only the lift of what the claim takes, lot by lot, 1.12 C. Round 6 values a lot at the best
  hour of its life, 1.13 W, and keeps what the budget gave in the principal's own coins, 1.13 P; the budget and its bound are the same.)

  Owner 04.12.2026: 200 % (round 4 set 100 %). A very volatile coin can give an honest trader a very good fill, and the budget is
  what such a trader keeps without a wait. A claim of a principal P after the claimed coin rose m times against the offered one
  lifts P (m − 1), so at 200 % a claim of the whole principal keeps its full lift up to m = 3.
  - **Which way it errs:** within the budget toward own, beyond it toward waiting. The honest twins keep their figures (1,250,000; an
    own ask claimed after 10 %, 1,000,000; 1.10 C's moves up to 3x, 1,000; an order placed at 50 and claimed at 125 in two parts,
    1,042; the ratchet at 25 % swings up to k 3, 1,953,125; ten rounds of 5 % swings, 1,628,891). A claim of the whole principal
    after the claimed coin rose more than 3x against the offered one, or a run of claims whose lifts sum past twice the principal,
    waits beyond the budget. 3,000,000 RUNE asked at 1 USDC and claimed in full after USDC rose 3x keep all 3,000,000 USDC; after
    3.1x the 96,776 USDC beyond the budget are cut and τ and the allowance give back half of them (2,951,667); 1.10 C gives 761 of
    1,000 at 4x and 304 at 10x. The ratchet at 2x swings lifts exactly 200 % in one round (2,000,000 own from 1,000,000, the return
    granted); a third claim after it keeps none of its lift (1,025,642 of 2,000,000). At round 4's 100 % the same cases gave 682 at
    3x and 205 at 10x for 1.10 C, 1,002 for the order at 50, 1,050,472 for the 2x round and 1,438,044 for the 5 % swings.
  - **Bound toward own:** 200 % of the principal per sub-wallet: the lifts add at most twice the principal to what it counts
    own, so the ratchet ends at most at three times the principal, τ and the allowance. The chain stops at it: 1,250,000 at k 1,
    1,562,500 at k 2, 1,953,125 at k 3, then lower (1,682,067 at k 4, 691,456 at k 8, every later claim at its block), and the
    returns beyond are refused (round 4's 100 % stopped it at 1,488,562 at k 2). A fresh sub-wallet has a fresh budget, as τ (4.7):
    to move N this way, N/2 is cycled through fresh sub-wallets, each with market swings at Rujira's FIN pairs between placement and
    claim that sum to twice the principal over its claims, every fill crossing the better orders of the book.
  - **Exact:** Tier 1 (C6). The fill's block from FIN's events values each fill at its market, both ways.

L1 to L3 with these changes: L1 gains the lift budget (it adds claims within its bound, as τ); L2's step 4 ends lots worth what it
labels at the claim's block less τ and the lift (R), and steps 5 and 6 end basis only for what τ did not cover (T); the rule makes
no units from an offer that came back unspent (K); a claim's placement block is read only where the records say what it means (F).

### 1.12 Round 5: what the seventh review found in the model, and what changed

The seventh review of the code (`0d27aa2`) confirmed fifteen findings; seven more of the same kinds turned up while they were fixed. Five
were the model's own: P (1.11 R and 4.7 took "the principal inside at the reading" as a fixed sum), L (CR-2 had no rule in this model
at all, and 1.7 did not cover it), B (1.9 N1c left what is made of carried units with no basis), S (1.3 and section 2 left the
self-only position outside the design) and D (1.9 F6 sent free units first because a price values them, also where none does). In C,
M, T and O the model's rule was right and the code missed a case, or the order of two steps was not the model's. Each has a test that
fails on `0d27aa2`'s code (`ownFunds.test.ts`, `OWNFUNDS-MADE-UNITS ROUND 5`; through the real reader in `ownFundsBatched.test.ts` and
`mainnetShapes.test.ts`), and the property file runs their sequence shapes (`ownFunds.property.test.ts`, the sixth test). Line numbers
are `ownFunds.ts` at `0d27aa2`.

- **P, the principal (`:887`, `:892`, `:902`; was: what the Reserve funded and is still inside at the reading, each coin of it valued at
  the reading's block).** Both budgets are a share of it (τ 5 %, the lift 200 %). The sum changed with things that are none of the
  account's: a later block's price, and the coin in which value left:
  - 1,000,000 units of ETH asked at 1 USDC each, filled, claimed at half the price: all own, but read when ETH stood at 1/5, 1/10 and
    1/50 of it 910,214, 705,214 and 541,214 of the same 1,000,000. A funded coin no price named at the claim: nothing own of 1,000,000.
  - 1,000,000 RUNE grown to 2,000,000, 1,000,000 of them shielded: no principal was left, and an ask claimed after a 10 % move counted
    909,521 of 1,000,000.
  - The other way (I2): value that left in another coin than it was funded in took nothing out of the sum. RUNE funded, shielded as USDC
    and funded again was twice the principal, and so on: one claim after a 10x move counted 305,006 / 510,006 / 920,006 / 1,000,000 for
    0 / 1 / 3 / 4 such cycles, and a contract that pays 5 % more gave 50,000 / 250,000 / 1,000,000 beyond the funding for 1 / 5 / 20.

  Now the principal is **the most the Reserve's funding had inside at one time**. A count reads the fundings and what left the sub-wallet
  (public, a fee, the Reserve, another sub-wallet; made units leave as the basis they carried) in chain order: what leaves takes its own
  coin first, then its RUNE value at the block it left out of the other parts. The parts that were inside together are valued at the
  payout's block, or each at its own funding's where that is more. No price of the reading's own block is read, so a reading at any later
  block finds the same. The count asks at most 16 prices of its own (`PRINCIPAL_PRICE_LOOKUPS`).
  - **Which way it errs:** value that was inside and left again still counts for the budgets, never twice. An outflow the count cannot
    price clears what is inside (toward waiting; the most that was inside before stays).
  - **I2:** 305,005 for every number of cycles, and 50,000, one time 5 %. A cycle creates no budget; only new principal beside the old one
    does.
  - **The owner's budget** is untouched (200 %, not renewing). What "the principal inside" means had to be said: at the reading it neither
    stood still (the first two cases) nor kept from renewing (the third). The other exact reading, what is inside at the payout, takes the
    budget from an account that shielded a gain (the second case). He can have it.
- **L, a repaid loan and the second leg of a round trip (`:661`, `:1051`, `:1079`; was: CR-2, an own debit in a lien's coin puts the units
  the lien took back into the contribution, unit for unit, and a later payout may book the debit's own units instead).** A payout in
  another coin takes units of the contribution at that block's price; a repay put them back at any later price. A round trip at the
  market costs nothing, so each one left an option on the price of its block, and the number of options had no bound:
  - the lien stack: 1,000,000 RUNE to USDC at one contract and back at a second, k times at the market; after USDC rose 5 %, RUNE paid to
    the second contract for USDC at each old rate, the USDC sold at a third. Own 1,050,000 / 1,499,997 / 5,999,983 for k 1 / 10 / 100,
    with no claim event and no FIN pair, at contracts of the attacker's, all granted. This is new money of any size;
  - the link ratchet: the round trip made before a move, then the contract pays the coin that rose although it holds the other: 1,250,000
    / 2,441,406 / 5,960,462 / 14,551,907 for 1 / 4 / 8 / 12 swings of 25 %;
  - toward waiting: a round trip on one pair with two claims counted 1,050,479 of 1,250,000 where the same on two pairs is all own.

  Nothing in the records tells a loan's repay from the second leg of a round trip, and both are common: the collateral of a repaid loan is
  the account's own whatever its price did (CR-2), and the coin of the second leg is what truly went in. Now the contribution holds the
  debit's own units, and a **link** names the collateral they may stand for instead. Before a payout draws, each link is booked as the
  form that is worth more to it at its block, never both, and what the collateral is worth beyond the units there is a price move between
  two blocks of the account's own actions at a contract, as a claim's better block is: it draws on the same lift budget. Beyond the budget
  the units count as themselves. What was booked and not used is put back; a loan taken again opens its lien again. Round 6 (1.13): a
  link's units are its own plain units, never another link's or carried made units, and a pool's basis keeps them for the link (L); a
  repay gives back the made units the loan drew, with their basis (G); an order link holds the other reading of a payout at a pair (E).
  All draw on the same budget.
  - **Which way it errs:** within the budget toward own, beyond it toward waiting. Loans keep their collateral at any price move the budget
    covers: three loans of 500,000 USDC against 2,000,000 RUNE one after the other, RUNE at 2.5x at each repay, are own in full.
  - **I2:** the lien stack ends at the principal, 200 % of it and τ: 3,049,991 of 1,000,000 for k 100 (3,049,990 since round 6, by
    rounding: 1.13 L, P), and no k, move or contract gives
    more. The link ratchet gives 1,250,000 and 1,953,125 for 1 and 3 swings and 1,678,959 / 690,178 / 283,710 for 4 / 8 / 12, where the
    return is refused. An account that holds the coin that rises keeps the market's gain and draws on nothing (5,960,462 after 8 swings).
  - **The budget is one** for the claims' better block and the links, so neither adds to the other's bound (4.10).
- **C, which order a claim ends (`:980`, `:1014`, `:1607`; was: a claim's lift was cut over all lots of the contribution, the oldest lots
  went first, and a claim's coin came back one for one before the other coin was drawn).**
  - an ask of 1,000,000 RUNE half filled, the fill claimed after USDC stood at 4: the budget was held against the lift of the whole ask:
    rune 350,428 of the 500,000 retracted;
  - a second ask placed and retracted after the move, before the first one's fill was claimed: usdc 954,944 of 1,000,000 at 10 %, 525,220
    at 2x; an ask that never fills beside one that does: rune 841,382 of 1,000,000;
  - a fill claimed beside a resting bid of the same coin: the claim took the bid's units one for one: usdc 1,955,358 of 2,000,000 at 10 %,
    1,525,638 at 2x; the same for an order closed half filled in one message (1,253,804 of 1,312,500; found here).

  Now a contribution's lots are candidates by their block, none larger than what is still held. A claim takes the lots that give most
  first, names them, and only their lifts draw on the budget, lot by lot. A claim at a FIN pair that pays one coin draws the other coins'
  lots before the paid coin's own (1.5, 2 (b)). One that pays both coins leaves a link for each order it may have been (L). Round 6
  (1.13 E): an action beside a resting order of the coin it pays had the same choice, and the order came first; now what the message
  paid in the other coin is drawn first, and an order link keeps the other reading.
  - **Which way it errs:** toward the lot that gives most. Where the order that filled was another one, the lift between the two is on the
    budget (toward own, within it). Round 6 (1.13 W): not only toward own. A claim took the best lots even where its own block covered the
    payout, and they could be another order's that filled and was not claimed yet; that claim then found only worse lots and waited. A lot
    is now valued at the best hour of its life, ties newest first, so the other order's lots keep their hour.
  - **I2:** orders placed and retracted leave no choice of blocks behind (no lot is larger than what is held), and a claim's lots are gone
    with it.
- **B, the basis through several contracts and several coins (`:1665`; was: 1.9 N1c, what is made of carried units has no basis, and the
  first coin a message pays takes a share's whole basis).**
  - 1,000,000 RUNE to x/thin on one pair, the x/thin staked for x/s at a contract or sold for x/y on a second pair, and that sold for RUNE
    at the market: nothing own, where one hop was;
  - found here: a pool's share made of 500,000 RUNE and 500,000 USDC, redeemed for both: own the RUNE only as soon as the pool had moved
    (505,000 of 1,000,000 at 505,000 and 495,000); a share of RUNE and a coin no market prices, redeemed in two parts: the basis of that
    coin waited; a receipt locked at the contract that made it for a second one, and that sold elsewhere: nothing own;
  - found here, toward own: x/thin made into x/y, the x/y spent or shielded, and the second pair then paying 1,000,000 RUNE: all of it own,
    because the x/y did not stand for the x/thin.

  Now what the rule makes of carried units holds a **reference** to them, and so does what is made of that in turn. A basis stays where it
  rests and is taken there, once, whichever way leads to it: units sold back, sold elsewhere, or paid back one for one, which makes them
  their maker's units again with their basis. The coins one message pays draw a share's basis together, and the units it gives up are the
  part of the basis they drew, all together. Carried units a receipt stands for are drawn after the receipts the message redeems.
  - **Which way it errs:** not at all in an honest history at the market, in any order and any parts (PROP-I1-r5, `receipts5`), but for a
    pool that pays back more units of a coin no market prices than went in (4.10). What units bring beyond their basis waits (4.2).
  - **I2:** the second contract pays ten times the value: the basis once, and τ (1,050,000); both the units and their price paid out: the
    same. What is made of carried units takes them along when it leaves the account. Nothing is copied, so L3 holds as before.
  - **The work is bounded.** References form a web whose paths could double with every conversion. The carried units of one route are one
    entry per coin, maker and depth, so a route taken in many parts costs no more than one; a basis is followed through at most 32
    contracts, 16,384 references a settlement and 262,144 a reading (`MAX_BASIS_DEPTH`, `MAX_BASIS_PARTS`, `MAX_BASIS_PARTS_READING`).
    What lies beyond is not found, or ends (toward waiting, 4.10).
- **M, the message's share (`:1489`; was: a contract the message paid nothing takes the own share of everything the message paid).** A plan
  that paid 5 of a stranger's x/dust to an app and withdrew a fill of 1,000,000 USDC from a pair counted nothing, where the withdrawal
  alone is all own. 1.9 F2 had kept that case. Now such a contract is read as when it was called alone, as 1.10 B reads the rest of it.
  Found here, toward own: the share was taken again of what each step left, so 60 % own counted 1,452 of 2,000 where 1,200 is right; it
  now bounds a payout once, over all steps. Round 6 (1.13 M): 1,200 was 60 % of the units; the stranger's part is worth 400, so 1,600 is
  right, and the share is of the value the call paid.
- **T, τ spent where a parked basis would have paid (`:1739`; was: 1.11 T, τ before step 5).** τ comes before step 5 so that a gain never
  gives up a resting ask. But a range of RUNE and x/thin withdrawn more in RUNE and less in x/thin is no gain, and it spent τ all the
  same: after four such ranges a gain of 4 % counted 8,000 of 8,320. Now τ that a payout took while the basis of parked units at the
  contract could have paid it is noted (`loans`), and when the budget falls short later, that basis pays it back: its units are given up,
  and the budget has that much again.
  - **Which way it errs:** toward giving up parked units, only once the budget is spent. **I2:** the budget is the same; a second gain of
    4 % finds only what is left of it (8,400 of 8,652).
- **O, an open offer (`:1772`; was: 1.10 O's keep-back counts everything offered there that did not come back in the same coin).** Own
  x/thin sold on the pair never come back, so they stayed "open" for ever, and a converted range withdrawn later was kept back as if it
  were that offer: 0 of 1,000,000 x/thin. Now units a payout gave up (an ask that filled, carried units sold) are no open offer any more.
  A stranger's ask there still is.
- **D, which units leave first (`:765`; was: 1.9 F6, into another contract free units before other makers' made units).** Free units go first
  because a price values them there. Where no market prices the coin they bring nothing back (P1 off), and the made ones bring their
  basis: 500 free and 500 bought x/thin, 500 sold on a second pair: rune 0 and no x/thin the Reserve takes, where 500 and 500 are right.
  Now, where the reference says no market prices the coin at that block, other makers' units leave before free ones, but into a self-only
  contract, whose share counts free units only.
- **S, a self-only contract's position (`:1784`, K-N6; was: the own share of everything the account ever put in, "lowered for good" by a
  third party's value and never by a withdrawal).** P own USDC lent to the Ghost vault and withdrawn k times counted k P, so a stranger's
  N lent then was k P / (k P + N) own: 500,000 / 900,000 / 990,000 of 1,000,000 for k 1 / 9 / 99, receipts and USDC, with nothing of the
  account's left inside. This is new money of any size. Now what is paid back leaves the position in the same proportion, a position paid
  back in full ends (its last share still holds for late interest until the next deposit), and the own part of what the same message paid
  bounds its payout.
  - **Which way it errs:** toward waiting in one mixed case (4.10). An account that put in own value only is own in full, whatever the gain.
    A stranger's value that was lent and withdrawn lowers nothing any more: P own lent after it comes back with its gain, 1,200,000 of
    1,200,000 (before 1,050,000).
  - **I2:** 0 for every k and N, and the same where the vault pays another coin out; a stranger's P lent beside an open own P: 1,000,000 of
    2,000,000 receipts (before 1,500,000).

L1 to L3 with these changes: L1's budgets are shares of one principal that a cycle does not add to (P) and that the gains of links draw
on (L); L2 covers CR-2 (a repay moves no lot any more; a link's gain is a lift) and the self-only share (value had back weighs nothing,
S); L3 gains the references (a claim is found again, never copied, B).

### 1.13 Round 6: what the eighth review found in the model, and what changed

The eighth review of the code (`3b8634b`) confirmed eleven findings. Six were the model's own: E (1.5 step 2 (b) took a resting order's
coin one for one before a sale's own input), W (OMK row 3 took the placement's block and the claim's, nothing between), G (CR-2 gave
back priced lots only, so made units lent against stayed sold), L (1.12 L let a pool's basis take a link's units and end the link), M
(1.9's message share was a share of units, whatever they were worth) and P (1.12 P kept what the budgets gave as RUNE at the block it was
given). In Y, O, the two links of one contract and the carried units the model's rule was right and the code missed it. Each has a test
that fails on `018a098`'s code (`ownFunds.test.ts`, `OWNFUNDS-MADE-UNITS ROUND 6`, 19 of 21 fail before; the other two are guards that
hold either way), and the property file runs every sequence shape (`ownFunds.property.test.ts`, the seventh test). Line numbers are
`ownFunds.ts` at `3b8634b`.

- **E, either or at a pair (`:2142`, `:2090`; was: step 2 (b) first, so the payout's coin came one for one out of a resting order of
  it, and what the message paid in the other coin stayed).** A sale at the market beside a resting bid took the bid's USDC; when the
  bid was taken back after USDC moved it was the sale's RUNE at the new price: 1,954,937 / 1,525,218 / 1,262,611 of 2,000,000 at USDC
  11/10, 2 and 4 RUNE, the same for a bid placed and a fill claimed in one message, a range converted and taken out, ten small sales, a
  buy beside an ask, a claim-flagged retract beside an ask, and a sale at an app beside a deposit there. Now:
  - an action that pays one coin a market prices draws what its message paid in the other coins first, at the block's price, after the
    links are booked (a repay's units are no sale); only the rest comes of the coin's own lots;
  - a claim at a pair that pays one coin is a fill: never the refund of what the same message paid (2 (a) is skipped);
  - the other reading stays an **order link**: where a payout at a pair drew other coins, the paid coin's own lots left may stand for
    what was drawn; where a payout took a coin one for one while the other coin's lots stay, those lots may stand for it (at the end of
    the settlement). An order link ends when its units are paid back one for one, with no lien taken again.
  - **Which way it errs:** never toward own beyond one reading: the link's units are its own (1.12 L), and booking it draws on the lift
    budget for what the collateral is worth beyond them. **I2:** the sale beside a bid with both coins taken out counts one reading at
    most, the better at the end's prices, and the tolerance; the swing test (whichever coin rose taken out, 1 to 12 rounds) counts the
    honest reading exactly.
- **W, the blocks between (`:1078`, `:1143`; was: the better of the placement's block and the claim's).** An ask filled in a spike and
  claimed after the price came back counted the claim's price: 1,051,374 of 1,500,000 for a fill at 3/2, and gains beyond τ waited from
  the third of twelve rounds of 2 % each. A claim beside another order that filled and is not claimed yet took that order's lots at their
  own block. Now a lot's best rate is the best of any hour of its life, from its placement to the claim: a light node's recorded prices
  cost nothing; on a reference with no recordings, at most `BETWEEN_PRICE_LOOKUPS` (24) hours a reading, spread evenly over the ones it
  lacks. Ties take the newest lots first. What the best hour gives beyond the claim's is the lift, from the same budget.
  - **Which way it errs:** toward waiting where a reference without recordings misses the hour of the fill (4.11). **I2:** a fill no hour
    between ever showed counts the best hour's value and the tolerance; the spike ratchet (filled at 2 in each spike, bought back at 1)
    counts the principal, 200 % and 5 % of it and the yield allowance, whatever the number of spikes.
- **G, a loan against made units (`:2324`; was: a loan drew the basis of carried or parked made units, sold them, and a repay linked
  the priced lots only).** A pool's share lent against at a vault or at its maker came back 500,000 / 750,000 / 875,000 / 990,000 of
  1,000,000 for loans of a half to a hundredth; redeemed, 525,006 RUNE of 1,000,000. Now a loan's draw at a contract that is no order
  book records what it took of made units: the carried entry's units and basis (at its maker), the parked units, what they were made of,
  the offers. Its lien keeps that record, a repay links it, and the link gives it back as it was when it is booked; for a payout of the
  made coin it is booked before step 1, so parked units come back in kind. The units are worth themselves in their own coin, and the
  basis they bring back beyond the collateral draws on the lift budget at what the loan drew of it.
  - **Which way it errs:** a basis retired while the loan was open (units sent away, the bound of 1.12 B) is not given back (toward
    waiting). **I2:** not repaid, or repaid with a stranger's coin, the units stay the vault's: the principal and the tolerance at most.
  - **One draw, its liens and the cuts of its record (fixes after `98940fb`).** A draw makes a lien per coin paid and per stake or coin
    drawn on, and the record went whole to the first of them: a repay of the small lien alone gave every made unit back with its whole
    basis while the others stayed open, and the next payout counted it again (PROP-I2-value, seed 1598482907: 990 own of 545 + 27). Now
    where the draw keeps no collateral (made units carried in), its liens in one coin are one lien, which keeps the whole record. Liens in
    several coins, and the liens of parked units (each keeps its own collateral coin), each keep the part of the record they stand for, by
    what they drew in RUNE then (their units where nothing was priced). Every cut of the record (a repay of part of a lien, a booking of
    part of a link, a link taken again in part, the split over the liens) leaves two sides, and either may be repaid while the other
    never is. So each side gives back at most its share of every step and made coin (rounded down) and is charged at least its share of
    the worth (rounded up); what a cut leaves between them neither side gives back. With the rest carried to one side instead, a part of
    a few RUNE paid back and returned left the rest giving back units its worth did not pay for: up to 12 units over the bound once the
    units were lent against again.
    - **Which way it errs:** toward waiting, by at most a unit of each step and made coin a cut, and a unit of worth charged twice.
    - **Known cost (the review of `769a7c6`, not redesigned).** Made units of a few base units (1 to 9) lose a step to 0 at a cut, so
      the link that gives them back is worth nothing and the account's money waits: 1 x/a made for 1,000 RUNE, lent against for 1,000,
      repaid 400 and 600, back and sold for 1,000 reads 0 own (630 on `98940fb`). It only ever waits, and a base unit is 10^-8 of a coin:
      with 1,000 units the same history is all own, and with 10^3 to 10^10 units an honest loan repaid in one to four installments is
      own but for a unit an installment (PROP-I1-installments).
  - **A lien's and a link's collateral and strike (round 5 L; cut since the review of `769a7c6`).** A repay of fewer units than one unit
    of the collateral stands for took none of it (the part rounded down) while the rest kept all of it for less, the strike too: booked at
    a contract that is no pair, the rest gave the whole collateral back for 1 RUNE, and the units repaid first came back one for one beside
    it. A coin of 997 RUNE a unit lent for 997, 996 then 1 paid back, the coin and 996 RUNE paid out: 1,993 own of 997 + 49 (the same with
    the coin priced at the draw and no market at the booking). Now a repay, a booking of part of a link and a link taken again cut the
    collateral as the record's steps are cut (each side at most its share, rounded down) and the strike as its worth (each side at least
    its share, rounded up): 997. The settlement that puts booked collateral back on its link is no cut and stays as it was.
    - **Which way it errs:** toward waiting, by at most a base unit of each collateral coin a cut.
- **L, a link's units (`:1266`, `:2228`, `:1184`; was: any plain or carried unit of the coin could stand for a link, and a supply's pool
  basis took a link's units and the link ended).** Two loans in one vault let one loan's collateral stand for the other's units: btc
  882,737 / 788,169 of 1,000,000; a supply beside a repaid loan: btc 840,217 / 735,216 / 651,216 and x/sup 20,869 / 0 of 100,000. Now a
  link's units are plain units of the contribution (never made units carried in), each link's its own; a pool's basis that takes them
  keeps them for the link (after the plain units the other links need), and booking the link takes them out of the basis, at no gain too.
  - **I2:** cheap made units beside the units that repay a lien repay nothing (k 1 to 8): what the same history counts without them.
- **M, the message's share (`:1981`, `:2074`; was: a share of the units the call paid).** A stranger's dust beside an own payout made
  most of it foreign: 1,200 of 2,000 for 400 of a stranger's 1,000 RUNE beside 2,000 own units parked there. Now the share is that of the
  value the call paid, where every coin of it has a price (the foreign part at the higher end), and what the payout is worth beyond the
  foreign part's value is the account's: 1,600; a claim at a pair has no message share (it pays the account's own orders). The share is
  taken once per call: a later call of the same message is no part of it.
  - **I2:** a stranger's N sold beside own value resting there is the stranger's, in one call or two, and with own dust beside it.
- **P, the budgets (`:1039`; was: what τ and the lift gave was kept in RUNE at the block it was given).** When RUNE moved against the
  coin funded, a budget given in RUNE reopened: USDC funded, ETH swinging, 4,000,000 / 6,000,000 / 8,000,000 USDC own of 1,000,000 as
  USDC went 1 to 2, to 8, to 32 RUNE. Now a budget keeps what it gave as a basket of the principal's parts (their coins and fundings), and
  both are valued at the same prices at each payout: neither reopens nor shrinks when RUNE moves.
- **Y, O and carried units (code).** A payout of a message that paid the contract nothing (a reward) comes out of the yield allowance
  before it sells part of a stake of carried units (80,000 of a reward took 8 % of the stake before). A stranger's order that a claim or
  a buy took out at a pair, of a coin no market prices, weighs on no later claim of own orders there (toward own in count only: R1
  stands). A link's units are never made units carried in (above, L).

Each change was rerun against every earlier round's tests: three pinned figures moved by a unit or by the change itself (1,200 to 1,600
in M; the lien stack's 3,049,991 to 3,049,990 and round 5 L end to end's 304,994,956,101 to 304,994,956,100 by rounding), and one round 5
case was rebuilt so it still tests what it named (round 5 C, "the lots a claim drew": the second order is now placed after the first one's
better hour, or W would value it there).

**The first fix against the earlier property tests.** The first round 6 fix (`611e5b4`) passed the unit tests and the seventh property
test, but the earlier property tests drew five histories it read wrong (seeds 1, 2, 777 and 20261204). Each is now a written history in
the property file (`OWNFUNDS-MADE-UNITS ROUND 6 FIX`; all five fail on `611e5b4`). G and L were wrong in the model in two places:

- **G: a mint is no repay.** The made units a loan drew were given back at any payout of their coin before step 1, a mint at their maker
  too. A redemption at the maker read as a loan of the units, and a later mint there as its repay: 452 own after the shield where 129 may
  count (PROP-I2-launder, seed 1), and 718 of the account's units not own in a history of receipts of receipts (PROP-I1-r5, seed 1). Now
  only units sent back give a loan's made units back; units minted are new.
- **L: a link in a pool's basis and a redemption of that pool.** A link whose units a pool's basis held was booked at no gain at any
  payout, a redemption of the same pool too. That payout is the basis coming back (step 1), the link's units in it with it; booked out of
  the basis as well, they left it twice, and the pool's made units sold later stood for less than was paid for them: 1,288, then 519 of
  the account's units not own (PROP-I1-r5, seed 20261204), and 475, then 644 with the change of G alone (seed 2). Now a payout that
  redeems the pool's made units books no link out of that basis at no gain; at a gain the link is booked as before.
- **Code:** a link with no units left was divided by when it was settled (PROP-I2-value, seed 777). The rule of L above ends that
  history; a check that skips such a link stays as a second lock (no test reaches it now).

### 1.14 Round 7: what the ninth review found in the model, and what changed

The ninth review of the code (`89c77de`) confirmed three findings. Two were the model's own: G (1.13 G booked a link that gives made units
back in full, whatever else of the account's paid the payout) and P (1.13 P kept what a budget gave in the coins of the peak it was given
against and valued them at the reading's prices, whatever peak the reading found). The third (an unpriced part of what a budget gave counted
nothing, where 4.10 says a miss errs toward waiting) was the code's and closes with P. Each has a test that fails on `89c77de`'s code
(`ownFunds.test.ts`, `OWNFUNDS-MADE-UNITS ROUND 7`, 7 of 12 subtests fail before; the other five are guards that hold either way), and the
property file runs every sequence shape (`ownFunds.property.test.ts`, the eighth test; `saleLoan7`, `cycles7`, `moves7` and `tau7` fail
on `89c77de`). Line numbers are `ownFunds.ts` at `89c77de`.

- **G, made units sold where no pair is (`:1406`, `:2333`, `:2477`; was: a link with made units given back was booked in full at a payout
  of their coin, without the limit to what the contribution does not cover).** Made units of a coin no market prices sold into a capped
  contract that is no pair (an AMM, an app) are a loan's draw to the records (`asLoan`): the next own deposit there of the coin they were
  sold for links as its repay. A payout of the made coin then booked the whole link before step 1: the deposit left the contribution and
  the pool's basis, the free units paid in beside it came back as the made units sold (unattested, R1), and the collateral was empty, so
  nothing came back for the deposit. RUNE and free x/thin added as liquidity after such a sale and taken out: rune 1,500 of 2,000 own
  (1,750 in two halves), and the 500 x/thin shielded brought in nothing own; free units lent and RUNE deposited there, the units taken out
  first: rune 1,000 of 2,000 (100,004 of 200,000 at 100,000), or the units back unattested; the deposit in another message, or of USDC:
  1,575 of 2,000 and 2,575 of 3,000. Now:
  - such a link is booked as one whose repay is the payout's coin: only for what of the payout the contribution does not cover;
  - the cover counts the share of the basis of the pools whose made units the message sends back (steps 1 and 5 pay the payout out of
    it), at the first booking (before step 1) and at the others.
  - **Why the model was wrong:** 1.13 G took every link with made units given back as a loan repaid against them. A sale of made units at
    a contract the records cannot tell from a lender is one too, and the account's later deposit there is no repay of it. Booked only for
    what nothing else of the account's there pays, the sale's made units come back where they are the payout, and the free units and the
    deposit come back as themselves.
  - **Which way it errs:** where the contribution covers a payout of the made coin, the link stays open for a later payout (toward
    waiting if none comes; bound: the link's units and the basis they bring). **I2:** a stranger's coins paid in where made units were
    sold (a deposit, units lent, ten times the sale, into the pool beside own free units) repay nothing: the funding at most (a guard).
- **P, the budgets after the principal left (`:1179`, `:1132`; was: one basket of the parts of every peak a budget was given against,
  valued at the reading's prices against the peak the reading finds).** The principal shielded, funded again in another coin, the old coin
  falling after it left: the basket kept in the old coin was worth what that coin is worth now, and the new peak's budget opened again.
  The Reserve took 5,075,594 / 5,895,630 own at two epochs (the old coin at 1/2 and 1/10 after), 6,588,329 / 8,556,436 at three and
  7,844,782 / 11,051,188 at four, where the fundings, 200 % of the principal, τ and the allowance allow 4,053,900 / 5,055,726 / 6,057,553;
  the tolerance the same way, 2,095,000 and 4,171,950 where 2,050,000 and 4,050,000 may count. A part the reading could not price counted
  nothing: units of the first epoch's coin sent away one an hour (to the Reserve or publicly) spend the principal's 16 lookups, and the
  same history took 5,589,568 where 4,054,585 may count. The old coin worth twice as much in its rounds as after it left, and a new
  principal 1.2 times the old one: 6,613,474 where 6,362,484 to 6,468,914 may count (what was used, kept in the old coin, counted at its
  price now). Now:
  - a budget keeps what it gave per peak of the principal it was given against: in that peak's parts, and with each part's RUNE value
    when it was given;
  - what was given against a peak whose parts the reading's peak holds is valued as in 1.13 P, in those parts at the reading's prices
    (neither reopening nor shrinking when RUNE moves);
  - of a peak whose parts left, the parts still held count so; what was given of the parts that left counts as given of the reading's
    peak's other parts, in the share it was given in, up to what it gave of them: their value at the better of their funding's price and
    the reading's, and never less than their RUNE value when given (where no price names them now, that).
  - **Why the model was wrong:** 1.13 P valued what was given in the coins of an old peak at today's price of those coins, against a new
    peak of other coins: a fall of a coin the account no longer holds gave the budget back. What a budget gave is a share of the
    principal; given against one peak, it stays given of whatever peak takes that one's place.
  - **Which way it errs:** a part no price names counts its RUNE value when given, toward waiting if its coin rose since (4.12). **I2:**
    whatever coins the principal cycles through and whatever they do after they left, the budgets give at most their share of the most
    principal inside at once, at the reading's prices: the epochs above take 4,050,486 / 5,050,654 / 6,050,822 at every fall, the
    tolerance exactly 5 %, the dust history 4,050,363, the old coin worth more in its rounds 6,422,837 (the share used, of the new
    principal; exact but for τ); every coin rising against RUNE after the cycle reopens nothing, nor does half of an old principal still
    inside beside a new one, its budget drawn out (guards). **I1:** the twins hold as before (guards): every funding and the whole budget
    come back in every cycle above; a new principal beside part of an old one whose budget was half used (the budget of both, 1.5 P); a
    later peak worth more (the new coin at 2 and 10 times); the old coin rising after it left; and the old coin worth more in its rounds
    keeps the rest of the share for the new principal (above).

Each change was rerun against every earlier round's tests: no pinned figure moved.

**Found beside, not changed.** On a reference with no recordings a reading's payouts past `MAX_PRICE_LOOKUPS` (64) are not priced and
wait (K-N3): a third cycle of the dust history reaches it, before and after this round. A light node's recordings end it; `cycles7` keeps
its dust histories at two cycles.

### 1.15 Owner's decision of 2026-12-06: bond positions

A Strict Spending account can bond RUNE to a node (`BOND:<node>`) and unbond it (`UNBOND:<node>:<amount>`). The RUNE that comes back is
own when it goes into the Reserve, as a RUNEPool withdrawal is. Made units are not involved: a bond is RUNE in and RUNE out. The rule
lives in the position part of the replay (`ownFunds.ts` header, "bond positions"; `fundingSources.ts`):

- **The position.** `bond:<node>`, the node's thor1 address. Two nodes are two positions.
- **Put in.** Only the account's own BOND: THORNode's `bond` event of type `bond_paid` in the account's own transaction (its id is the
  transaction's hash or `hash-idx`), with `bond_address` and `from` the account. The amount is the event's; the own and foreign split
  is that of the debit into the bond module. Each debit into the bond module pairs with the `bond_paid` that follows it, in order
  (review L5: several BONDs in one call are told apart by place, not by amount). A bond THORNode took a cost from (`bond_cost`), a refused
  BOND (no event) and anyone else's BOND for the same node add nothing.
- **A BOND that created the node** (review H1). THORNode's BOND handler (handler_bond.go `validate`) takes a bond from an address that is
  not a provider only when it is the node's operator or the node does not exist; in the second case it creates the node with the signer
  as operator (`new_node` in the transaction) and credits the RUNE to the provider record, which an earlier node of that address may have
  left behind (a node deleted with no bond keeps its record): it may not credit the signer, and the node marks the bond either way. Such a BOND puts nothing into `bond:<node>` (the debit
  carries `newNode`, the ledger's `new_node`) and marks that node for good from its block, whatever the index holds, and whatever
  `bond_paid` records (THORNode's 1 RUNE `bond_cost` to a new node address lowers it, the usual case for such a BOND). The only other way
  to become a node's operator is a rotation, which puts the operator into the record and is itself a mark. A transaction beyond the
  per-transaction caps is never parsed (its debit is one THORChain debit, `withheld`); where the account paid the bond module in it,
  that debit carries `new_node` `*` and marks every node from its block (re-review R1; a `new_node` there alone is someone else's BOND,
  which marks nothing, re-review F2). Any other debit into the bond module with neither a position nor `new_node` (no `bond_paid`
  answers it: a bond THORNode took its `bond_cost` from at a node it did not create, an UNBOND or LEAVE with coins, and every bond of a
  checkpoint kept at a revision before 5, which recorded no bond) marks every node from its block as well (re-review F1), and so does
  every withheld transaction's debit into THORChain in a checkpoint kept at a revision before 6, which withholdEvents wrote with no
  marker (it may hold such a BOND padded past the caps; whatever it paid, toward waiting).
- **Paid out.** A `bond_returned` to the account together with the bond module's credit in the same place: in the transaction that
  asked for it (the event's id is that transaction's: the account's own UNBOND, or its LEAVE as the node's operator, or the operator's
  UNBOND of the account's bond), or in a block's end (THORNode's clean-up of a bond of 1 RUNE or less) only where nothing else can be
  meant: an empty id, at most 1 RUNE, and no `bond_reward` of the same node in that block part (that marks the operator's fee). A bond-module credit no such event names is foreign. The payout draws on the contribution by RUNEPool's capped rule:
  RUNE one for one, then the 5 % tolerance from the one budget, then the yield allowance (25 % a year of the own contribution, which
  covers the bond's rewards).
- **Marks.** The bond's own claim holds only while nothing else could have touched it. The node reads every rebond and operator
  rotation that names the account (old or new bond address; signer or operator address) from its index, in transactions and in blocks'
  own events (review L3: THORNode's EndBlock), from the block the operator names on (`HOPS_OWN_FUNDS_BOND_INDEX_FROM`, at or after
  THORNode's restart with the four index keys). The marks are kept in the account's checkpoint, continued from its trail where the index
  holds all of that trail (re-review R4; else read again from the start) and never forgotten; a continued checkpoint's marks are complete from the later of its own start and the setting (review L2), and an RPC that
  cannot say where its history starts is not read for them (review L4: unavailable). A payout out of `bond:<node>` is own only when the
  marks are complete from at or before the account's first own BOND at that node, and no mark of that node (or of every node, `*`) lies
  at or before the payout. A mark is for good: a full exit and a new BOND does not clear it. That is the safe choice: a stake rebonded in
  by someone else, or moved out and back in, is never drawn on as the account's own principal. A mark whose node cannot be read, a
  reading over the history cap or its budget, and a block the index names below THORNode's first block mark every node. More than 64
  nodes keep the 63 earliest marks and mark every node from the earliest of the rest (review L1: never earlier, so no return already
  made becomes foreign).
- **The relay** (review M1). The relay screen relays `bond:<node>` only after THORNode's record of the node shows it exists, lists the
  account as a provider and is not operated by it (relayScreen.ts `bondNodes`, bondNode.ts). That keeps an honest node from relaying
  the BOND of a node it would create; the replay's mark above holds where the record changed after the read. Re-review R2: the read
  is made only from a current RPC (`bondNodesCurrent`, else 503), and the node's operator and other providers as read are screened with the
  bond, so a node removed before the bond's block credits the RUNE only to screened providers, but for one the operator added in between.
- **A slash.** It lowers what comes back, never the contribution. Nobody else can refill the account's bond: another provider's BOND is
  that provider's bond, and a rebond into the account marks it. So nobody can draw on what the account once put in after a slash.

Unset (`HOPS_OWN_FUNDS_BOND_INDEX_FROM` not set, or an index without the keys), no mark is read and every bond payout is foreign, as
before. Anything that is not a bond is read exactly as before. `LEDGER_REVISION` is 6 (5 recorded the bond events, 6 the BOND that created a node and the withheld one, re-review R3): a checkpoint of an older revision is read again
from the account's creation (BL-N04), so the bond events of its history are recorded.

## 2. Today's code against the model

| Code | Lines | In the model | Verdict |
| --- | --- | --- | --- |
| `heldMade` | 998-1000 | a pool's cover (units held as made) | same |
| `prune` | 1001-1008 | a pool with no units left gives its basis back as ordinary lots; with no basis left it ends | same |
| `fit` | 1009-1023 | a pool's basis never exceeds the contribution | same; the newest-first cut is not needed with one pool per coin |
| `hiddenOf`, `ordinaryOf` | 1025-1029, 1102-1112 | the ordinary lots (pool bases hidden) | same |
| `absorb` | 1039-1049 | Tier 3 basis (step 3) | **wrong** both ways. It acts only after a payout of the input's coin drawn as another position's (`otherOut`), so a fully converted older position is never covered: case (a), 5,000 RUNE own where 1 or 100 is right. It also acts where FIN's records decide: case (b), D 11 of 100,001 and C 1,450 of 5,400. Replaced by step 3 per tier |
| `merge` | 1059-1074 | one pool per (C, x) | not needed; it is the pool, always merged |
| `linkMade` | 1076-1097 | step 3: units and basis join the pool; CR-2 links end | same core; its `releaseParks`, `merge` and `absorb` calls go |
| `clampParked` | 1114-1116 | parked ≤ units | same |
| `park` | 1126-1149 | D1 | same for made units; **wrong** for free units, which it parks "from the Reserve too". Free units sent to their maker then unlock a frozen basis (4.1) |
| `restore` | 1151-1194 | none | not needed: one settlement per message |
| `givenUp` | 1196-1212 | none | not needed: one settlement per message |
| `unpark` | 1214-1242 | step 1 | same for the pool; the action-first part and the `restore` call are not needed |
| `releaseParks` | 1244-1275 | none (step 5 draws the parked basis) | not needed: one settlement per message |
| `drawable` | 1282-1334 | step 5 | same |
| `convert` | 1342-1384 | step 6 | same |
| `ruleShare`, coin no market prices | 1404 | step 3 | same; extended to FIN claims of fills (5, C5) |
| `ruleShare`, free units on a FIN pair (P1) | 1405-1409 | none | **wrong** for I2, with no bound (4.1); out by the owner's decision |
| `contractPayout`: `prefer`, then `unpark` | 1455-1460 | CR-2, then step 1 | same |
| `freeOf` | 1462-1468 | the label of free units | same |
| `regular`, capped | 1469-1479 | steps 4, 5, 6 | same |
| `regular`, self-only, K-N6 | 1480-1493 | self-only rule | same; outside this design |
| full rule: `back`, `mine = left - taken` | 1495-1512 | step 2 | `back` becomes the action's input less the message's refunds, settled together; `taken` not needed |
| full rule, paid coin beyond `back`, `givenUp` | 1514-1528 | steps 2, 3, 5 | not needed: the order of arrival no longer matters |
| full rule, coin no market prices, the take into `taken` | 1540-1549 | step 3, the `x` part of the Tier 3 basis | same rule, moved into step 3; not needed in Tier 1 |
| full rule, priced coin, the take | 1550-1557 | none | reachable only through P1; not needed once P1 is out (round 3 item 3, round 4 item 3, the phantom) |
| mixed input | 1559-1562 | step 3 with σ < 1 | same |
| fresh refund `given`, `merge` | 1574-1585 | Tier 2: input less refunds; Tier 3: pooled | not needed |
| `otherOut`, `absorb` | 1586-1592 | Tier 3 basis | **wrong**: conditional, as `absorb` above |
| replay debit: position, `productInputs` | 1816-1838 | D1, D2 | same |
| `paid.group.fresh = false` | 1840 | none | not needed |
| `park(…, fromOwn, …)` | 1841 | D1 | made units only (see `park`) |
| contribution, CR-2 `release`, `freeHeld`, `placeLot` | 1842-1862 | D1 | same; Tier 1 keeps FIN's lots per position |
| replay credit: `receive`, `freeOwn`, `madeBy`, `linkMade` | 1870-1897 | labels from the settlement | same |
| claims (`lotsFor`, E-53 on `order.withdraw`) | 607-630, 1470-1475 | step 4 for priced coins; step 3 for a fill in a coin no market prices | **wrong for I1** (found while modelling, from the rules, not probed). A resting bid whose fill is a coin no market prices, claimed later, counts nothing: `draw` finds no price, the allowance is in RUNE, and no group exists. A common case |

## 3. The review cases and the owner's cases

"T" and "O" are the two readings of a buy beside the account's own ask. T: the buy filled a third party's ask. O: it filled the own
ask. Tier 1 tells them apart (maker owner). The Tier 3 figures follow from the rules in 1.5. Section 5's tests pin them.

### Round 1 (review against `0a924ba`)

| Item | Probe | `51d3ec7` | Tier 1 | Tier 3 |
| --- | --- | --- | --- | --- |
| 1 (`:1435`) | 1,000 own RUNE buy 1,000 x/thin; an ask of them retracted | x/thin 1,000 | x/thin 1,000 | x/thin 1,000 |
| | half filled (500 for 500 RUNE), the rest retracted | rune 500, x/thin 500 | same | same |
| | retracted, then a RUNE payout of the pair | rune 1,000, x/thin foreign | same (no position names it) | same |
| 2 (`:1188`) | 5,000 RUNE bid rests; a buy with 1,000 gets 400 back and 1,000 x/thin; the bid retracted | rune 5,400, x/thin 141 | rune 5,400, x/thin 1,000 (Tier 1k too) | rune 5,400, x/thin 107 |
| | the same, 5,600 back | rune 6,000, x/thin 10 | 600 is not reconciled: Tier 3 | rune 6,000, x/thin 0 |
| 3 (`:1019`) | V1, V2, V4, C1 to C4: made units sent back, part back unfilled, the rest sold at any price | rune 1,049 to 1,050, x/thin foreign | same | same |
| | V3 (500 back, 500 sold for 500) | rune 500, x/thin 500 | same | same |

### Round 2 (review against `daa0414`)

| Item | Probe | `51d3ec7` | Tier 1 | Tier 3 |
| --- | --- | --- | --- | --- |
| 1 (`:1319`) | P6: older 5,000 RUNE range (1,000 converted); a plan puts 1,000 into a new range and withdraws the older (4,000 RUNE, 1,000 x/thin); new range withdrawn; x/thin to the Reserve; a third party's 1,000 x/thin sold in an own call | rune 5,000 | rune 5,000; x/thin 1,000 own until shielded | rune 5,000; x/thin 500 own until shielded (the new range's 1,000 draws half the basis) |
| | P1: 5,000 bid; one message pays 1,000 (filled) and retracts the bid; a later claim of 1,000 RUNE | rune 6,000, x/thin foreign | same | same |
| | P1, a third party's x/thin sold instead of the claim | rune 5,000 | same | same |
| 2 (`:1325`) | P5: made x/thin through the Reserve (now free), sold in one own call: 600 for 600 RUNE, 400 back | rune 600, x/thin 400 (by P1) | rune 0, x/thin 400; the 600 RUNE wait while R > 0 (4.1) | same as Tier 1 |
| | P5b: an ask of 1,000 made x/thin and a buy of 500 in one message, the ask back unfilled | x/thin 1,500 | same | same |
| seen | P2: free x/thin sold (RUNE own by P1), the RUNE to the Reserve, a third party's 1,000 RUNE buy 1,000 x/thin in an own call | x/thin 1,000 beside the RUNE counted own | the RUNE wait; the later x/thin foreign | the RUNE wait; x/thin 1,000 own (the account's own units, counted once) |
| seen | P4: made x/thin parked as an ask; a third party's RUNE buys 1,000 x/thin in an own call; the ask claimed | at most 1,000 own in all | at most 1,000 (O: the units back, the RUNE foreign; T: the claim at its basis) | as `51d3ec7` |

### Round 3 (review lines `:1459`, `:1423`, `:1444`)

| Item | Probe | `51d3ec7` | Tier 1 | Tier 3 |
| --- | --- | --- | --- | --- |
| 1 (`:1459`) | a repeat buy (1,000 then 1,000 RUNE; 600 x/thin, 400 back), every order | rune 400, x/thin 1,600 (600 with the first shielded) | same | same |
| | an app's receipts, the same | rune 400, x/shares 1,600 (600) | same | same |
| | an older order half filled, its rest retracted beside a repeat buy | rune 900, x/thin 1,100 | same | same |
| | then 500 sold back; then a third party's x/thin; or a claim of 600 | rune 1,400, x/thin 600; rune 1,400; rune 2,000 | same | same |
| | an ask of 300 beside the repeat buy, back unfilled; then 800 sold back and a claim of 800 | rune 400, x/thin 1,600; rune 2,000 | same | same |
| 2 (`:1423`) | P6 with input 1, 100, 500, 1,000; the new range withdrawn | rune 4,000 + input, x/thin 1,000 | same | rune 4,000 + input; x/thin 999, 909, 666, 500 |
| | then x/thin to the Reserve and a third party's 1,000 x/thin sold | rune 4,000 + input | same | same |
| | an older priced USDC position partly withdrawn beside the fill | usdc 2,000, x/thin 1,000 | same | same (USDC is not a coin the action offered) |
| | R3: an older 5,000 bid (4,600 filled into 1,000 x/thin) withdrawn beside a new 1,000 bid, then a third party's 4,600 x/thin sold | rune 1,400 | rune 1,400 (Tier 1k too) | rune 1,400 |
| 3 (`:1444`) | a 5,000 RUNE range and 1 free x/thin; one message sells the x/thin (1 RUNE) and withdraws the range | rune 5,001 (by P1) | rune 5,000; the 1 RUNE waits (4.1) | rune 5,001 (the 1 RUNE from τ) |
| | then a third party's 5,000 x/thin sold, an ask claimed, or a claim | nothing more | nothing more | nothing more |
| | through the book only (an ask of the other free x/thin, claimed) | nothing; shield refused | same | same |

### Round 4 (review against `947094f`)

| Item | Probe | `51d3ec7` | Tier 1 | Tier 3 |
| --- | --- | --- | --- | --- |
| 1 (`:1527`) | F2, F3, F4, F6, K4: a buy of 500 beside an own ask of 1,000 free x/thin; the x/thin shielded; a third party's RUNE later | nothing | nothing | nothing |
| | E3: a buy of 600 (500 x/thin, 100 back) | rune 100 | rune 100 | rune 100 |
| | F5: the ask retracted after the units left, a third party's 500 x/thin sold at the pair before | x/thin 500 | T: x/thin 1,000 | x/thin 500 |
| | F5b: the ask retracted after the units left | x/thin 500 | T: x/thin 1,000 | x/thin 1,000 since round 3 (1.10 O; 500 before) |
| | F5c: the units held, the ask retracted | x/thin 1,000 of 1,500 | T: 1,500 | 1,000 |
| | G1, G2, K3, K6: a RUNE payout of the pair in an own call beside the buy's units | as in the round 4 report | O: the ask's proceeds are the buy's own RUNE, one for one (G1 rune 500, x/thin 500; G2 x/thin 1,000). A payout no position names: Tier 3 | as `51d3ec7` |
| | H1: the units sold back to the pair, the ask retracted later | rune 500, x/thin 1,000 | same | same |
| 2 (`:1030`) | D: 100,000 RUNE bid; an own buy of 10 (10 x/thin, 1 RUNE back); x/thin shielded; the bid retracted | rune 11 of 100,001 | rune 100,001 (Tier 1k too) | rune 1 (the refund) |
| | D, the x/thin held | rune 100,001 | rune 100,001, x/thin 10 | rune 100,001, x/thin 0 |
| | C: 5,000 bid; an own buy of 1,000 (1,000 x/thin, 400 back); x/thin shielded; the bid retracted | rune 1,450 of 5,400 | rune 5,400 (Tier 1k too) | rune 400 |
| | R3: the same bank sends read as round 3's R3 | rune 1,400 | rune 1,400 | rune 1,400 |
| 3 (`:1520`) | F: 5,000 bid; 1,000 free x/thin sold for 5,000 RUNE in a later own call; the bid retracted | rune 5,000 of 10,000 | rune 5,000: the bid. The sale's 5,000 wait (4.1) | rune 5,000: the sale's payout draws the bid's lots (pooled) |
| | F, the sale's RUNE shielded first | the bid nothing | the bid 5,000; the sale's RUNE are foreign | as `51d3ec7` |
| | A: 1,000 free x/thin as an ask; a buy of 500; the ask retracted | x/thin 1,000 of 1,500 | T: 1,500 | 1,000 |
| | the range variant | rune 1,000, x/thin 1,000 of 1,500 | T: rune 1,000, x/thin 1,500 | as `51d3ec7` |
| | control: 5,000 bid; 300 (1,000) free x/thin sold later; the bid withdrawn | 5,235 of 5,300 (5,200 of 6,000) | 5,000 of 5,300 (5,000 of 6,000) | 5,235 (5,200), the extra by τ |
| seen | phantom: 1,000 free x/thin sold for 1,000 RUNE, then a claim of 1,000 x/thin | rune 1,000, x/thin 1,000 | the RUNE wait; x/thin foreign | the RUNE wait; x/thin 1,000 own (the account's own units, once) |

Earlier tests, for completeness:

- FINAL-REVIEW1 (3) "resting" (10 USDC swapped beside a resting 100): x/red 4 today; Tier 1 gives 50; Tier 3 gives 4.
- FINAL-REVIEW3 (1a) to (1c) and (2): the same in every tier.

### The owner's cases

**(a) An older position fully converted and withdrawn beside a small new input.** An older 5,000 RUNE range is fully converted
into 5,000 x/thin. One plan withdraws it beside a new range of 1 RUNE (or 100). Then the own x/thin go to the Reserve, and a third
party's 5,000 x/thin are sold on the pair in an own call. Today: rune 5,000 own.

- **Tier 1.** The withdraw statement says the 5,000 x/thin were made from the range's 5,000 RUNE, so the basis is 5,000. The new
  range's 1 (100) RUNE stay ordinary and come back own when it is withdrawn. The third party's sale is a position of foreign input,
  so its payout is foreign. Result: **rune 1 (100)**, and the 5,000 never.
- **Tier 3** (a range, so not Tier 1k).
  - The basis is 5,001 (5,100), which includes the new input.
  - The third party's sale finds no ordinary lot and a frozen basis, so it counts nothing: **rune 0**.
  - The new range's 1 (100) RUNE wait.
  - With the x/thin still held, the new range's withdrawal is own and turns 1 (99) units foreign.
  - The cost is the input and nothing else: the older range's 5,000 RUNE really were spent.

**(b) `absorb` beside an untouched own resting bid.** The answers are in round 4, item 2:

| Probe | Tier 1 and Tier 1k | Tier 3 |
| --- | --- | --- |
| D | rune 100,001 of 100,001 | rune 1 of 100,001 |
| D, x/thin held | rune 100,001, x/thin 10 | rune 100,001, x/thin 0 |
| C | rune 5,400 of 5,400 | rune 400 of 5,400 |
| R3 | rune 1,400 | rune 1,400 |

In D, C and R3 every position of the account at the pair is a bid. Under FIN's order rule, every RUNE payout is unspent offer, so it is
own one for one even from the basis, and every x/thin payout is proceeds. Taking `absorb` out is not one of the model's options: in
Tier 3 it lets R3 count 3,600 of a third party's RUNE.

Tier 3 gives D 1 and C 400, below today's 11 and 1,450. Today's partial cover leaves part of the bid drawable. That is unsafe in the reading where
both orders were spent, which the bank sends allow: a third party's sale through an own call would then draw that part. This follows
from the rules and was not probed.

## 4. Where the records cannot decide

Every error the model keeps is toward waiting: own money read as foreign. Such an error waits only while R > 0. R starts at 0, and
nodes set it from 0 to 14,400 blocks (E-89). An error toward waiting can only lengthen a wait, never shorten one, so none of the bounds
below can be used to skip the wait for new money. Round 3's errors toward waiting are in 4.8, round 5's in 4.10. The errors toward own
that are left are the inherited allowances (4.7), the better block of a claim's lots at Rujira's FIN pairs (OMK row 3, 1.10 C, 1.11 R
and 4.9) and the price moves of repaid loans and round trips (CR-2, 1.12 L), both within the one lift budget, a trust in prices (4.6), and Tier 1k's premise about FIN's code (4.5). The first two lie outside the made-units rules. The third is a fact about
pinned code, to be confirmed before Tier 1k is turned on.

### 4.1 Free units of a coin no market prices, converted into a priced coin

- **What the records say.** The units came from the Reserve, or from a deposit that waited. The Reserve unlinks them by design, so the
  node cannot see what was paid for them, and anyone can be on the other side of the sale.
- **The model.** E-53 with the price, or nothing when there is none. Proceeds wait while R > 0.
  - **Direction:** toward waiting.
  - **Bound** of the I1 cost: the proceeds of such sales of a coin that has no range at the bucket ends around the block. Nothing else
    waits because of it.
  - At R = 0, nothing waits.
- **Why not the other way (P1).** The construction:
  1. The attacker deposits a few units of a token T that Rujira lists on a pair with an ask side under 1,000 RUNE of depth, so T has no
     range. He waits D once.
  2. He funds any number of fresh sub-wallets with 1 free T each.
  3. A wallet of his, W, bids N RUNE for T on that pair.
  4. Each sub-wallet sells its 1 T into W's bid in an own call, and P1 counts N RUNE of W's money own. This works for any N and any
    number of sub-wallets.

  The records cannot bound it: the bid is real money of an unknown party, and `noMarket` is true at both bucket ends because the ask
  side stays thin. So P1 is out of the model. Removing it reverses the owner's decision of 30.11., and needs the owner's word. Since
  round 2 (1.9) the code has it off by default (`FREE_UNITS_FIN_SALE` false); the switch (`freeUnitsFinSale`) is kept for that word.
- **The same for `park`.** Free units sent to their maker are parked today, and a payout then draws the frozen basis of units that left
  earlier:
  1. A sub-wallet buys x/evil with A own RUNE from a wallet of the attacker's. The basis is A.
  2. It shields the x/evil.
  3. Later it receives 1 free x/evil, sells it into W's bid of A, and counts A of W's money own.

  This repeats with the same own capital. The model parks made units only.
- **What would make it exact.** The note itself carries the basis across the Reserve. That is a contract change (NEEDS NEW CUT) and is
  not in this round. Until then, a user who sells made units before shielding them keeps I1. Since round 2 the Reserve takes made
  units of a coin no market prices as own only from a self-only contract (R1, 1.9): a count of made units no longer becomes free units
  without the wait a third party's money takes.

### 4.2 Gains beyond the basis

Made units that bring back more than their basis plus τ have gained in a coin no price can value. The excess waits while R > 0.

- **Direction:** toward waiting.
- **Bound:** the gain.

Until round 2, made units sold on another contract than their maker counted nothing there. Since then they count their basis at their
maker wherever they are sold (1.9 N1b), and since round 5 so does what another contract made of them (1.12 B).

### 4.3 No FIN events (Tier 2, Tier 3)

- **Tier 2.** An order of input I fills a share f in its message and rests (1 − f). A retract of the rest in a later call turns
  (1 − f) of the made units foreign while they are held. That is a value of (1 − f)·f·I ≤ I/4. Once they have left, (1 − f)·I waits.
- **Tier 3.** The cost is bounded by the account's ordinary lots at C, in the coins it offered there, at the time of the fill, plus
  of `x` at most the units paid out. These lots come back when the units come back to C and are converted (`prune`), or one for one
  in Tier 1k. Round 6 (1.13 L): the bound did not hold where those lots were a repaid loan's units: the basis took them and the loan's
  link ended (btc 651,216 of 1,000,000, x/sup 0 of 100,000). A link's units in a basis are now kept for the link, and the bound holds.

Both costs are toward waiting.

### 4.4 Both sides and self-trades

When the account has orders on both sides of a pair, or a range, Tier 1k does not apply. Tier 1 then needs the maker owner on trade
events to tell a fill of its own order (O) from a third party's (T). Without it, the message is Tier 3.

### 4.5 FIN's order rule and the kinds (Tier 1k's premise)

Tier 1k counts one for one any payout of the offered coin to an account with orders on one side only. Two things would make it wrong:

- FIN pays an owner more of that coin than the unspent offer (a rebate, a path by which someone else adds to the order).
- A range is taken for an order. A range trades both ways, so it can pay back more of a coin than was put in.

In either case Tier 1k would count that excess own. The bound is that excess. Both facts concern Rujira's FIN code at the checksums the
node pins, and are read once from that code before Tier 1k is turned on. With amounts (Tier 1), reconciliation catches either case
instead.

### 4.6 A price one party sets (found while modelling, outside made units, not probed)

E-53 values free units of a token that only FIN prices at the FIN range. A party that holds the whole float of a token (for example a
denom it minted) can post 1,000 RUNE of depth on both sides at any price across a bucket end, at no risk, because no one else can sell
into its bid. Free units of that token, deposited once, are then worth what it chose, and its own bid pays for them with new money.

The price reference counts a pair anyone made for a token Rujira's pairs do not price, so the question is whether FIN pairs can be
instantiated by anyone on mainnet. That has to be checked; it is outside this step. A thin pair of Rujira's own leaves the same
exposure, with the cost of being sold into while the bid stands across the bucket end. This is for the owner and the next round.
The proposal: for free units, count a FIN-only price only from Rujira's own pairs, and state the residual.

### 4.7 Inherited allowances (unchanged here)

- **τ, 5 %.** One budget per sub-wallet, 5 % of the principal: the most the Reserve had inside at one time (1.12 P), what it gave kept
  in the principal's own coins since round 6 (1.13 P). A fresh sub-wallet has a fresh budget, so a fill rigged at 5 %
  against one's own counterparty wallet moves 5 % of the own value put through each sub-wallet. To move N, 20·N is cycled.
- **THORChain, 1 % per action.** Only the hourly price gap: a pool pays no more than the input is worth at the block.
- **Yield, 25 % a year of own principal.** Since round 2 (1.9, N2) it accrues on what a draw may take at the contract: its own lots
  less frozen lots, carried made units at their maker's basis. Before, a frozen basis kept accruing (25 % a year of it, counted own
  through any later payout of the contract). Since round 3 (1.10 N2b) a basis accrues at one place at a time. The yield compounds:
  what it gave is own principal from then on, so over t years it gives at most e^(0.25 t) of what it started from.

- **The lift, 200 % (1.11 R; owner 04.12.2026: 200 %, 100 % in round 4).** One budget per sub-wallet, 200 % of the principal (1.12 P),
  for what a claim's placement block gives beyond the claim's at Rujira's FIN pairs and, since round 5, for what the collateral of a
  repaid loan or the first coin of a round trip is worth beyond the units paid in for it, at any contract (1.12 L; before, with no
  bound). Since round 6 (1.13) the claim's best hour of the order's life (W), the other reading at a pair (E) and the basis a repaid loan
  gives back (G) draw on it too, and what it gave is kept in the principal's own coins (P). A fresh sub-wallet has a fresh budget: to move N, N/2 is cycled, with market moves between two of the account's own actions
  that sum to twice the principal in each sub-wallet.

Each of these scales with own capital, with the number of cycles or with time, so on its own none meets the owner's "any size" test.
They are E-53 and BL-N02 decisions, named here so the whole picture is in one place.

### 4.8 Round 3 (1.10)

- **F3's keep-back (O).** Of a coin no market prices that the account still offers at a FIN pair, the payout of an own call there that
  is neither an action nor a claim keeps back the open offer net of what of it came back. Direction: toward waiting. Bound: per coin
  and pair, that open offer. C6 names the position and ends it.
- **A lien repaid with made units (CR2).** Direction: toward waiting. Bound: the open liens' collateral at the contract. The made
  units count at their basis and the loan's units stay own.
- **A router's hop (B).** A pair the message did not pay, paying the account in its own message (another contract paid the pair), is
  read as an own call of that pair. Of a coin no market prices it counts by the rule with the account's offers there (L2), and nothing
  where it has none, as before round 3. Direction: toward waiting. Bound: the hop's payout.

### 4.9 Round 4 (1.11)

- **The lift budget (R).** At Rujira's FIN pairs, within the budget toward own: at most 200 % of the principal per sub-wallet
  (4.7; owner 04.12.2026). Beyond it toward waiting: the lifts beyond the budget, for one claim of the whole principal past a 3x move
  of the claimed coin against the offered one. Tier 1 ends both. Round 6 (1.13 W): the lift is now from the best hour of the order's
  life, not only its placement block; the bound is the same budget.
- **A claim at a contract that is no FIN pair (F).** Valued at its block. Direction: toward waiting. Bound: the move between placement
  and claim on the claimed lots. The records cannot say at which block such a contract filled anything.
- **A claim's keep-back (K).** As F3's (4.8). Left: one message that retracts an ask of made and free units and claims a fill of it
  counts the made units by steps 1 and 6 (700 of 1,100; in two messages exact). Bound: the made units in that ask. C6 names the
  position and ends it.

### 4.10 Round 5 (1.12)

Toward own:

- **The links (L).** Within the lift budget: at most 200 % of the principal per sub-wallet, together with the claims' lifts (4.7). Until
  round 5 there was no bound. An honest account that uses the budget up with loans has none left for its claims, and the other way round;
  what is beyond it waits. Since round 6 order links and the basis a repaid loan gives back share it too (4.11). A record that says whether a payout was a loan (the contract's own events) would end it.
- **The principal (P).** What was inside at one time and left counts for both budgets, at the better of two blocks' prices. Bound: the same
  shares, of money the Reserve's entry checked. Value that left through THORChain or stayed in a contract is not seen to leave; funded
  again, it is new principal beside the old one. It came back through the Reserve's entry, with the wait.

Toward waiting:

- **The principal's prices (P).** An outflow in another coin that the count cannot price (no price, or beyond its 16 lookups) clears what is
  inside. Bound: the budgets of the principal funded up to then, beyond what was inside before.
- **Two-sided closes (C).** An order closed half filled in one message beside orders on both sides, at a price that moved since: the coins do
  not say which order it was. Bound: the move on that order. C6 names the position.
- **An ask of another maker's units beside a buy of the same coin on one pair.** 2 (a) and F4 give the ask's units back before the rule makes
  any, so a buy beside such an ask counts the ask's units first and the ask's return the rest by the rule. Bound: that ask's basis. C6.
- **A pool of a coin no market prices that moved (B, Tier 3).** A share that pays back more units of that coin than went in: the units beyond
  have no basis. Bound: what the pool's other side lost.
- **A self-only position after a payout in another coin (S).** A loan of USDC against a mixed position (own and a stranger's) closes its RUNE
  value of both; own value put in after that is weighed against what is left. Bound: that loan.
- **A loan still open (L).** Collateral withdrawn beyond the contribution while a loan is open and after the collateral rose waits until the
  loan is repaid; of several loans at one contract the oldest is repaid first. Bound: the open loans' collateral, as before.
- **The bound on the work (B).** A basis more than 32 contracts away, and what a settlement or a reading would find beyond 16,384 and 262,144
  references. Bound: that basis. Only a history built for it comes near: a route of any number of parts is one reference a step.

### 4.11 Round 6 (1.13)

Toward own:

- **Either or at a pair (E).** Of the two readings of a sale, claim or range beside a resting order, a later payout may book the other one
  through its order link. Bound: one reading (the link's units are its own and end with it), and what the collateral is worth beyond its
  units draws on the lift budget (200 % of the principal, with every other lift). A stranger's value is in neither reading.
- **The blocks between (W).** A claim values a lot at the best hour of its life, where an order of the account's may have filled. Bound:
  the lift budget, as for the two ends before; the hour's price is the market's, never one a party sets for the claim.
- **Stale offers (O).** Units of a coin no market prices that a stranger's order paid out, taken out of the open offer, are own in count
  for later claims. Bound: their basis; the Reserve never takes them as own (R1), and a price values them only by the account's lots.

Toward waiting:

- **A reference without recordings (W).** At most 24 hours between placement and claim are asked a reading, spread evenly; a fill in an
  hour not asked counts the hours that were. Bound: the move between those hours. A light node's recordings close it.
- **A loan against made units whose basis was retired (G).** Units sent away while the loan was open take their basis with them (1.12 B's
  bound); the repay gives back what is left. Bound: that basis.
- **Two mutations no test tells apart (W5, L4, 5.2).** A link's cover valued at the lots' placement only, and a link booked with its
  units left in the basis, change nothing any test or property history sees; the bound that holds there instead is not shown.
- **A link in a pool's basis (L).** Booked out of the basis at no gain, so the pool's made units stand for less (not at a payout that
  redeems them: the basis brings the link's units back with it). Bound: the link's units, which a supply beside the repay had taken as
  its basis.

### 4.12 Round 7 (1.14)

Toward waiting:

- **A link the contribution covers (G).** A link that gives made units back is booked only for what of a payout of their coin the
  contribution and the redeemed pools' basis do not cover; where they cover it, the link waits for a later payout. Bound: the link's units
  and the basis they bring, until a payout the contribution does not cover.
- **A part no price names (P).** What a budget gave of a part that left, where no price names that part at the reading, counts its RUNE
  value when given, less room than the share would leave if the coin rose since. Bound: that rise, on what was given of the part.

Toward own: nothing new. A budget still gives at most its share of the most principal inside at once, at the reading's prices (4.10).

### 4.13 Bond positions (1.15)

Toward waiting:

- **Every bond payout the rule cannot place.** The operator's fee, a return over 1 RUNE in a block's end, a return beside a `bond_reward`
  of the same node, Ragnarok's refunds and any bond-module credit with no `bond_returned` are foreign. Bound: the whole payout waits.
- **A mark is for good.** A third party can rebond a little into the account, or name it in an operator rotation, and every later payout
  of that bond waits. It costs the third party the rebonded RUNE (for `*`, a node it controls). Bound: the account's bond payouts.
- **Marks not complete.** A bond made before the marks are complete (before `HOPS_OWN_FUNDS_BOND_INDEX_FROM`, after a gap in the index)
  is foreign, also the account's first bond there when the setting came later.
- **What THORNode keeps of an own bond** (review L5). The 1 RUNE THORNode moves to a new node address (`bond_cost`) leaves `bond_paid`
  lower than the debit: that whole bond adds nothing and its return waits. A node address of 32 bytes is no position (the bond waits).
  A BOND that created the node (H1) and every later return from that node wait. Bound: those bonds' payouts.
- **The 64-node fold.** Past 64 nodes the latest marks fold into `*` from the earliest of them: other nodes' later returns wait.

Toward own:

- **A rebond the index never held.** A rebond into an address before the account was created (the address can be computed) or before
  the marks are complete is not seen, but then the account's first own BOND is after it, and the marks must be complete from that BOND
  on. A rebond in before that BOND adds to the bond's value, not the contribution, so what it brings comes back own only through the
  5 % tolerance and the yield allowance. A slash costs the attacker as much as the account.
- **A stale provider record** (review H1). Closed: an own BOND is uncredited only when it made the account the node's operator
  (`new_node`), and such a BOND marks the node. The relay screen refuses such a BOND beforehand where THORNode's record already shows it
  (M1); between that read and the block a node can be removed, and the mark covers it. A BOND inside a transaction too large to parse
  marks every node (re-review R1).

## 5. The change and the tests

### 5.1 Code (`src/v2/screening/`)

| # | Change | Removes | Needs |
| --- | --- | --- | --- |
| C1 | Settle the credits of one own message from one contract together (1.5). The replay groups credits by `tx`, `scope` and product, settles each group when it reaches the first credit, and labels each credit from the result | `fresh`, `given` (1574-1585), `restore`, `Released`, `givenUp`, `parkedIn`, `parkedOut`, `releaseParks`, the action-first part of `unpark`, `otherOut`, `taken` | nothing |
| C2 | One pool per (C, x): `pools: Map<product, Map<coin, { basis, units, parked }>>` | the group list, `seq`, `merge`, the newest-first `fit`; `convert`, `drawable`, `heldMade`, `prune`, `park`, `unpark` work per pool | nothing |
| C3 | Step 3's basis per tier: Tier 2 when C held nothing of the account's before the message, otherwise Tier 3 (every ordinary lot of the offered coins, plus of `x` the smaller of the units and its ordinary lots) | `absorb` (1039-1049), the take into `taken` (1540-1549) | nothing |
| C4 | P1 out: `ruleShare` decides only payouts in a coin no market prices. Round 2: off by default, the switch kept | 1405-1409; the priced take 1550-1557 | the owner's word (4.1) |
| C5 | `park` parks made units only (free units are ordinary lots); a claim of a fill in a coin no market prices on a Rujira FIN pair goes to step 3 | | nothing |
| C6 | FIN's positions: `fundingSources.ts` collects FIN's events per scope (kind, owner, side and price or range id, amounts, maker owner); a new `finStatements.ts` reconciles them with the bank sends; FIN's lots are kept per position; Tier 1, and Tier 1k with the kinds | | FIN's event schema and order rule confirmed (4.5) |
| C7 | Docs: the same-action row of `docs/hops-node.md` and the header of `ownFunds.ts` | | |
| C8 | Round 2 (1.9): `offers` and σ of claims; E-53's message share per contract; the own-call rule at a FIN pair; carried units back first in an action, never by a price (`drawCarried`), never in a new basis; the spend order D4; the allowance on `accrualOf`; P1 off by default; R1 (`unattested`, attested `reserveDebits`) | `position` no longer gives σ (it stays for K-N6) | P1 and R1: the owner's word |
| C10 | Round 4 (1.11): τ after steps 4, 5 and 6 in turn, topped up to 5 % of every step's base (T); a claim at a pair keeps back the open offer net of what came back (K); the better block only at Rujira's FIN pairs (F); the lift budget, `LIFT_BUDGET_BPS` and `liftLeft` (R), 200 % of the principal inside (owner 04.12.2026; 100 % in round 4) | the better block at any contract that marks a claim | nothing |
| C9 | Round 3 (1.10): `input`, not `paidIn`, in the own-call rule and the receipts rule (B); F3 keeps back the open offer net of what came back (O); `Carried.height` and a claim's dating in `drawCarried` and in `convert` (C); the maker accrues before `backOf` makes a carried basis active again (N2b); of a coin no market prices only free units repay a lien (CR2) | F3's exception for any coin still offered | nothing |
| C11 | Round 5 (1.12): the principal as a log of fundings and outflows with two counts (`flows`, `countUp`, `principalOf`, `budgetLeft`), no price of the reading's block (P); links instead of released collateral, booked by a payout and charged on the lift budget (`release`, `exercise`, `settleLinks`; L); lots as candidates, the best first, named by the claim that takes them, the other coins before the paid one (`capLots`, `lotsFor`, `draw`, `eitherOrder`; C); references from what is made to the carried units it was made of, one basis for all coins of a message (`Ref`, `Stake`, `drawStakes`, `drawnOf`, `redeem`, `joinCarried`; B) and their bounds; the message's share of the contract that pays, once over all steps (`limitOf`; M); τ repaid by a parked basis (`repayLoans`; T); units sold are no open offer (`sold`; O); D4 where no market prices the coin (`spend`, `unpriced`; D); a self-only position of what is inside (`Holding`, `leavePosition`; S) | the collateral moved by `release`; the reading's prices in the budgets; `drawCarried`, `drawable` and `convert` as separate draws | nothing; the owner can have another reading of "the principal inside" (1.12 P) |
| C12 | Round 6 (1.13): an action's input of other coins drawn first, a claim at a pair as a fill, order links from a pair's either-or (`drewOthers`, `eitherOrder` at the end of `settle`, `Link.order`; E); the best hour of an order's life (`bestRate`, `priceBetween`, `BETWEEN_PRICE_LOOKUPS`; W); what a loan took of made units, given back with its link when units are sent back, never at a mint (`Given`, `asLoan`, `splitGiven`, `record`; G); a link's units plain, or kept in a pool's basis and left there at a redemption of the pool (`plainOf`, `linkRoom`, `Link.pool`, `redeemed`; L); the message share by value and once per call (`foreignUnits`, `limitOf`; M); budgets as baskets of the principal's parts (`Budget`, `charge`, `giveBack`, `basketValue`; P); yield before a stake's sale (`yieldOf`; Y); stale offers (O) | step 2 (b) before a sale's own input; the two ends only; budgets in RUNE | nothing |
| C13 | Round 7 (1.14): a link that gives made units back booked only for what the contribution and the basis of the pools the message redeems do not cover (`exercise`, `uncovered`, `redeemed` with the units redeemed, passed to the first booking too; G); what a budget gave kept per peak, with each part's RUNE value when given, and valued against the reading's peak by what took the place of parts that left (`Charged`, `peakOf`, `charge`, `giveBack`, `usedOf`, `Grant.values`; P) | a given link booked in full; one basket for every peak | nothing |

C1 to C3 and C5 together give the Tier 2 and Tier 3 model everywhere. I2 is then exact, and I1 costs what 4.3 states. C4 follows the
owner's word. C6 is what gives I1 on FIN: case (b) with Tier 1k, and case (a), ranges and both sides with Tier 1. The basis moves with
made units sold on another contract since C8 and C11 (4.2). By size, the change deletes most of the
park/absorb/take machinery and adds the settlement, the pools and the FIN reader.

The work order:

1. Confirm FIN's events and order rule from recorded mainnet transactions and FIN's code. This needs no live service: archived
   transaction results and the pinned code.
2. C1, C2, C3 and C5 in one commit, with the tests below.
3. C4 after the owner's word.
4. C6.

### 5.2 Tests (`ownFunds.test.ts`, plus a property file)

Each test runs on the code before and after. A test that passes on both says so in its name.

| Test | Content | Tiers |
| --- | --- | --- |
| Round 1 (1) to (3) | every probe of section 3, round 1, in every order (fill first, refund first, one send) | 1, 3 |
| Round 2 (1), (2), P2, P4 | as section 3 | 1, 3 |
| Round 3 (1) to (3) | as section 3, inputs 1, 100, 500, 1,000 | 1, 3 |
| Round 4 (1) to (3), phantom | as section 3, with readings T and O where Tier 1 tells them apart | 1, 3 |
| Owner (a) | input 1 and 100: Tier 1 rune 1 and 100; Tier 3 rune 0, with the input converting 1 and 99 units while held | 1, 3 |
| Owner (b) | D, D held, C, R3 | 1, 1k, 3 |
| Claims of fills | a resting bid on x/thin, filled 40 % and claimed, the rest retracted: Tier 1 and 1k rune 600, x/thin own; Tier 3 either or; today nothing | 1, 1k, 3 |
| Free units into a frozen basis (4.1) | buy, shield, 1 free unit sold into a third party's bid: nothing own | 3 |
| P1 construction (4.1) | 1 free T per fresh sub-wallet sold into W's bid of N: nothing own for any N | all |
| Tier 1k premise | a range taken as a bid; a payout beyond the unspent offer | 1k |
| Unreconciled statement | an event missing or an amount off by one: Tier 3 and the counter | 1 |
| Round 3 B (1.10) | a plan of several calls: a range withdrawn beside a payment to another pair or an app, either order; a new range in the same message; an app's receipts in a plan; through the real reader (`ownFundsBatched.test.ts`, E1 to E7) | 3 |
| Round 3 O | a range with the pair's own made unit, half converted, beside an ask, 10^12; sold on another pair; a third party's units beside | 3 |
| Round 3 C | a carried ask claimed after a move of the payout coin (1 % to 10x, halves, an app's units, a coin priced later); step 6 of a claim | 3 |
| Round 3 CR2 | a lien repaid with another maker's made units: no price at the ask, an app's units, without the Reserve; cycles at 10^6 and 10^12 | 3 |
| Round 3 N2b | carried into an app and paid back after 1 and 4 years, k = 1, 4, 16 times a year, and never paid back | 3 |
| Round 4 T | a range withdrawn with a gain within τ beside made units held or parked; ten such ranges; 99,000 of 100,000 sold back at 5 % | 3 |
| Round 4 K | a claim-flagged retract of an ask of free units (R3, V1, 10^9 beside 1, a bid's fill in the same message); a third party's units | 3 |
| Round 4 F | the ratchet at two contracts that emit FIN's claim event (k 1 and 4), without the event, one claim; the honest twins at FIN pairs | 3 |
| Round 4 R | the ratchet at FIN pairs (k 1, 2, 3, 4, 8; 10 and 60 rounds of 5 %); funded again after a shield | 3 |
| LIFT 200 | the budget at its edge (owner 04.12.2026): one claim of the whole principal after a 3x move (all of it own) and after 3.1x and 4x (the excess cut); a payout beyond the market at 3x; the ratchet at 2x swings, exactly 200 % in one round, and past it (a third claim, the next round) | 3 |
| Round 5 C (1.12) | an ask half filled and the rest retracted (3.5x to 5x); a second ask retracted before the first is claimed; an ask that never fills beside one that does; a fill beside a resting bid in its coin, claimed or retracted first; an order closed half filled in one message; I2: lots of retracted orders and lots a claim drew are gone | 3 |
| Round 5 P | one history read at three later prices; a funded coin with no price at the claim; a gain shielded; I2: 0 to 12 cycles through USDC, the lift and τ | 3 |
| Round 5 L | the lien stack (k 1 to 150, moves of 1 %, 5 % and 25 %, contracts and FIN pairs); the link ratchet (k 1 to 16) and its honest twin; one pair there and back; three loans, the collateral up to 2.5x; a loan taken again; a round trip's two coins taken out in parts, the price up and down; through the real reader (`mainnetShapes.test.ts`, k 1, 10, 60) | 3 |
| Round 5 B | made units through two and three contracts, in parts, ten times the value, paid out twice; a share of two coins redeemed in both, and asked on a pair and filled in quarters; a pool of a coin no market prices; a second receipt of the contract that made the first; a route in sixty parts, a web of thirty rounds, and webs beyond the bound; I2: units sent away take the basis behind them along; through the real reader (`ownFundsBatched.test.ts`) | 3 |
| Round 5 M, T, O, D, S | as 1.12; S also with payouts in another coin, and own value lent after a stranger's was withdrawn; M also through the real reader (`ownFundsBatched.test.ts`), S through `mainnetShapes.test.ts` (the Ghost vault, k 0, 1, 9, 30) | 3 |
| Round 6 E, W, G, M, O, L, Y, P | as 1.13: eleven shapes of either or at a pair under six moves, a resting order filled beside a sale, I2 both readings and the swings; a spike ask and bid, a grid of gains, a claim beside a filled order, no recordings, I2 a fill no hour showed and the spike ratchet; loans against made units at a vault and at the maker, in parts, taken again, receipts of receipts, I2 the units or the loan; the message share; stale offers; two loans in a vault, a supply beside a repaid loan, I2 cheap made units; rewards of a stake; the budgets in the principal's coins; two guards of W: a claim draws first the order whose hours give most where the hours asked for an older one missed the newer one's, and one reading asks at most 24 hours between | 3 |
| Round 6, the first fix | the five histories the earlier property tests drew against `611e5b4` (`OWNFUNDS-MADE-UNITS ROUND 6 FIX`, in the property file): a redemption at the maker, then a mint there; receipts of receipts and pools redeemed in two coins (three histories); a link with no units left | 3 |
| Round 6 G, the liens and the cuts | a loan against made units of two coins carried in, its small lien repaid, and repaid whole (`ROUND 6 G, LIENS`); units on a basis of RUNE and USDC lent against, a few RUNE paid back, the rest repaid and lent against again, at the pair and at the app, and parked units lent against at their maker (`ROUND 6 G, CUTS`); a coin of 997 RUNE a unit pledged and repaid 996 then 1, priced or with no market at the booking (`ROUND 6 G, PLEDGES`); PROP-I1-installments and PROP-I2-loans in the property file | 3 |
| Round 7 G, P | as 1.14: made units sold where no pair is and RUNE and free units paid in there after, at an AMM pool (at once, in halves) and at a lending app (10 to 10^5 units lent, 1 to all of them back, either order), the deposit in a message of its own or of USDC; I2 a stranger's coins paid in there; the budgets after the principal cycled into another coin that fell (2 to 4 epochs, 1/2 and 1/10), the tolerance the same way, the principal's lookups spent by dust sent to the Reserve or publicly; the old coin worth more in its rounds than after it left beside a new principal worth more than it is now (I1 and I2); five guards: the old coin rising after it left, every coin rising against RUNE after the cycle, half of an old principal beside a new one with the budget drawn out, a later peak worth more, a new principal beside part of an old one | 3 |

Property tests (`ownFunds.property.test.ts`, seeded, the seed printed on failure, 2,000 histories of 1 to 14 steps):

- **Generator.**
  - Actors: the sub-wallet S, a third party W, and makers M.
  - Coins: rune and usdc, which are priced, and x/thin, which no market prices.
  - Steps:
    - funding from the Reserve;
    - a transfer in from W;
    - a bid or ask (size and price);
    - a market swap with a partial fill and refund;
    - a fill of S's order by M or W at the order's price, partial f;
    - a retract, in its own call or in one message with other steps;
    - a claim (`order.withdraw`);
    - a range put in and withdrawn;
    - an app deposit with a receipt minted, and its redemption;
    - a shield to the Reserve;
    - and, for I2, W's units sold by S in an own call.
  - The credits of a message come in a random order or as one send.
  - The generator keeps the true positions (a small FIN book with owners, offers and fills) and emits the bank sends, with FIN's
    events for Tier 1.
- **PROP-I2-value.** For every history, the priced value labelled own that leaves to the Reserve is at most the funding, plus the
  priced lots' market moves, plus the τ and allowance draws, all recorded by the reader. The same holds per coin no market prices
  for units, counting made units at their basis.
- **PROP-I2-launder.** After any history, shield every own unit. Then let W send any coin and S run any own calls and claims: nothing
  more is own beyond τ.
- **PROP-I1-honest.** With no W step and fills at the order's price, Tier 1 labels own everything the true positions say is own. The
  exceptions are the classes of 4.1 and 4.2, which the oracle computes. Tier 1k does the same for one-sided accounts.
- **PROP-T3-bound.** The own value under Tier 3 is at least the own value under Tier 1, less the bound of 4.3 summed over the fills.
  It is never more than the Tier 1 value plus the τ that Tier 3 drew beyond it (pooled lots give τ a larger base).
- **PROP-order.** Permuting the credits of a message, or merging them into one send, gives the same labels.
- **PROP-reconcile.** A dropped or altered FIN event turns that message into Tier 3, and PROP-I2 still holds.
- **Round 3 (the fourth test).** PROP-I1-shapes-r3 runs the sequence shapes of 1.10 with random sizes and price moves: a plan of
  several calls (B), a range beside an offer and beside an ask (O), a carried ask claimed after a move (C), units carried away and
  back (N2b) and a lien. PROP-I2-r3 adds those steps to the adversary (plans, cheap made units paid in as a repay, units carried away
  and back, price jumps) under round 2's value and units bounds, and PROP-order permutes the credits of every message.
- **Round 4 (the fifth test).** PROP-I1-shapes-r4 runs the shapes of 1.11: a gain within τ beside made units held or parked, made
  units sold back in part with a gain, a claim-flagged retract of a free ask (exact and attested) and beside a buy (as the own call),
  and the ratchet at one round within the budget, its edge included (the honest twin). PROP-I2-r4 runs the ratchet over FIN pairs
  and over contracts that emit FIN's claim event, with random swings and rounds: at most three times the principal (the principal
  and the lift budget of 200 %), τ and the yield at FIN pairs, the principal, τ and the yield elsewhere. PROP-order permutes and
  merges the credits of every history. Round 3's carried-ask shape keeps each lift within the budget.
- **Round 5 (the sixth test).** PROP-I1-r5 runs honest histories and wants every unit the account holds own, but for the rounding of the
  steps: limit orders filled whole, half or not while the price moves, claimed and retracted in any order (`trades5`); loans and round
  trips (`loans5`); coins no market prices through up to three contracts, pools redeemed in both coins (`receipts5`); the single shapes
  (`single5`). PROP-I2-r5 bounds the adversary by the principal, τ, the yield and the lift budget: stacks of liens (`stack5`), link
  ratchets (`ratchet5`), a stranger's value in a self-only vault after k own terms (`vault5`), cycles through another coin (`cycles5`),
  and contracts that pay any amounts of coins no market prices (`adversary5`). PROP-order permutes and merges the credits of every one.
- **Round 6 (the seventh test).** PROP-I1-r6 wants every unit of honest histories own but for rounding: either or at a pair and at an app
  (`eitherOr6`), fills between placement and claim (`between6`), loans against made units (`madeLoan6`), a supply beside a repaid loan
  and two loans in one vault (`supply6`), rewards of a stake (`yield6`), an own order topped up by a stranger's dust (`share6`), own bids
  after a stranger's order at the pair was taken out (`stale6`). PROP-I2-r6 bounds the spike ratchet (`spike6`), both readings at a pair
  (`both6`), cheap made units beside a repay (`cheap6`), a loan repaid by a stranger or not at all (`strangerLoan6`), a stranger's value
  sold beside own value (`strangerShare6`), a stranger's order filled in two parts beside an own one (`stale6`) and the lift budget while
  RUNE moves against the coin funded (`budget6`). PROP-order permutes and merges the credits of every one.
- **Round 6 G (PROP-I2-loans, PROP-I1-installments).** PROP-I2-loans: one to four coins made at the pair or minted at the app on RUNE,
  or on RUNE and USDC (at 1 RUNE or 7/3); a third of the histories a loan cycle against made units (every made unit lent against at a
  contract or at the app that made it, for RUNE and in some for USDC too, one to three repays of a few units, paid back in part or not, a
  repay of any size, the USDC apart, with units back, payouts of made units and then of RUNE, lent against again), a third a pledge of 1
  to 20 units of a coin worth 500 to 2,000 RUNE a unit (or of x/p, with no market from the first repay on in half of them) repaid in cuts
  just below what a unit stands for or of any size, some paid back at once, then payouts of the coin, of RUNE or USDC and at the maker,
  the others three to ten random steps (units carried for any RUNE, repays of a few or any units, units back alone, payouts, a
  stranger's RUNE). PROP-I2-value on every step, every coin at its fair price, PROP-order on every history. It fails on `98940fb` (the
  record on one lien), on `86033fa` (the record's cuts) and on `769a7c6` (the collateral's cuts) for every seed tried. PROP-I1-installments:
  honest loans against 10^3 to 10^10 made units repaid in one to four installments are own but for a unit an installment.
- **Round 7 (the eighth test).** PROP-I1-r7 wants every unit own and attested but for rounding where made units were sold into a contract
  that is no pair and RUNE and free units were paid in there after (`saleLoan7`), and every unit own where a new principal is funded beside
  part of an old one whose budget was half used (`beside7`). PROP-I2-r7 bounds a stranger's coins paid in where made units were sold
  (`saleStranger7`), the lift budget after the principal cycled into other coins that fell after they left, in some histories with the
  principal's lookups spent by dust (`cycles7`, which also wants every funding and the budget back: I1), the coin that left and the one
  that took its place moving after the cycle, RUNE against both or the old one worth more in its rounds than after it left (`moves7`,
  exact but for rounding and τ: I1 and I2), and the tolerance the same way (`tau7`, exact). PROP-order permutes and merges the credits of
  every one. Histories with dust run at most two cycles (the 64 lookups, 1.14).

Mutations, each killed by a named test:

| Mutation | Killed by |
| --- | --- |
| step 3 back to `absorb` on `otherOut` | Owner (a) |
| no Tier 3 cover | R3, PROP-I2-launder |
| P1 back | the P1 construction |
| free units parked | free units into a frozen basis |
| settlement per credit | PROP-order |
| Tier 1k on a range | Tier 1k premise |
| a definite draw in Tier 3 | C's both-spent reading |
| one pool split per action | round 3 (1), the older group |
| round 3 B: `paidIn` back in the own-call rule | ROUND 3 B; B end to end E1, E2, E4, E7; PROP-I1-shapes-r3 (batched) |
| round 3 B: `paidIn` back in the receipts rule | ROUND 3 B (receipts) |
| round 3 O: F3's exception for any coin still offered | round 4 (1) F5b; ROUND 3 O; PROP-I1-shapes-r3 (beside an ask, a range beside an offer) |
| round 3 C: `drawCarried` at the claim block only | ROUND 3 C; PROP-I1-shapes-r3 (carried ask) |
| round 3 C: step 6 of a claim at the claim block only | ROUND 3 C (step 6) |
| round 3 CR2: any own units repay a lien | ROUND 3 CR2; PROP-I2-value (round 3) |
| round 3 N2b: no accrual at the maker before a carried basis is active again | ROUND 3 N2b; PROP-I2-value (round 3, away) |
| round 4 T: τ after step 6 only, as before | ROUND 4 T; PROP-I1-shapes-r4 (gain beside held, beside parked, sold back) |
| round 4 K: no keep-back for a claim | ROUND 4 K; PROP-I1-shapes-r4 (claimed retract beside a buy) |
| round 4 F: the better block for any claim | ROUND 4 F; ROUND 3 C (a contract that is no FIN pair); PROP-I2-r4 (the claim event elsewhere) |
| round 4 R: no lift budget | ROUND 4 R; LIFT 200; ROUND 3 C (4x, 10x); PROP-I2-r4 (FIN pairs) |
| the lift budget back at 100 % (owner 04.12.2026: 200 %) | LIFT 200 (3x); ROUND 4 R (k 2); ROUND 3 C (3x); REVIEW1-node OMK row 3 |
| the lift budget renewed with every claim | LIFT 200 (a third claim past 200 %); ROUND 4 R (k 4) |
| round 5 P: value that left in another coin stays in the principal; the principal is what is inside now; no funding is worth its own block's price | ROUND 5 P; PROP-I1-r5 (the first two) |
| round 5 L: the collateral's gain draws on no budget; a repaid loan's collateral is never booked; a repay puts the collateral back with no link | ROUND 5 L, and end to end; CR-2's tests; PROP-I1-r5, PROP-I2-r5 |
| round 5 L: what was booked and not used stays booked; a loan taken again opens no lien | ROUND 5 L (one form at a time, a loan taken again) |
| round 5 C: the oldest lots first; a claim leaves the lots it named; the claimed coin's own lots first; no link where both coins are paid; lots larger than what is held; the budget held against the whole contribution | ROUND 5 C; PROP-I1-r5 (the first, the third and the last) |
| round 5 B: no reference to carried units; units back one for one sold too; carried units before their receipts; units the contract made itself only parked; parked stakes redeem nothing | ROUND 5 B; PROP-I1-r5 |
| round 5 B: a two-coin basis gone with the first coin drawn; units sent away leave their basis behind | ROUND 5 B (filled in quarters; gone with them) |
| round 5 B: a route's units are not one entry; two references to one entry kept apart; no bound on the references | ROUND 5 B (many parts, the bound on the work) |
| round 5 M: a contract paid nothing takes the others' share; the share at every step | ROUND 5 M; PROP-I1-r5 (the first) |
| round 5 T, O, D: τ never paid back; units sold stay an open offer; free units first whatever prices the coin | ROUND 5 T, O, D; PROP-I1-r5 |
| round 5 S: value had back stays in the position; a payout in another coin closes nothing; a position paid back in full keeps its count; the message's own share is not asked | ROUND 5 S; PROP-I2-r5 (the first) |
| round 6 E: an action's input in the other coin not drawn first; a claim at a pair the refund of what its message paid; no order link from a draw at a pair, from an action's draw, or from one for one at a pair | ROUND 6 E; PROP-I1-r6 |
| round 6 W: the two ends only; recorded prices cost a lookup; no bound on the hours asked between | ROUND 6 W; PROP-I1-r6 (recorded prices); ROUND 6 W, a guard of its bound |
| round 5 C: the oldest lots first (again, since W: an older order's life holds a newer one's) | ROUND 6 W, a guard (the hours asked for the older order missed the newer one's) |
| round 6 G: a repay gives nothing back; the basis given back draws on no budget; the made units count nothing in the link's value; a loan's draw records nothing; the made units not back before step 1; parked units a loan drew no loan | ROUND 6 G; PROP-I1-r6 |
| round 6 G (the first fix): a mint gives a loan's made units back | ROUND 6 FIX (seed 1, histories 907 and 1004) |
| round 6 G (after `98940fb`): the record whole on the first lien a draw made | ROUND 6 G, LIENS; PROP-I2-loans |
| round 6 G (after `98940fb`): a cut rounds the part down and leaves the rest to what stays; one lien of two collateral coins for the parked units a draw took | ROUND 6 G, CUTS; PROP-I2-loans |
| round 5 L (after `769a7c6`): a repay, a booking in part or a link taken again rounds its part of the collateral and the strike down and leaves the rest on the lien or the link | ROUND 6 G, PLEDGES; PROP-I2-loans |
| round 6 L: a link's units any units of the coin; a link in a basis takes the other links' plain units; units in a basis booked only at a gain; a basis keeps no units for a link | ROUND 6 L; PROP-I1-r6 |
| round 6 L (the first fix): a redemption of the pool books the link out of its basis as well | ROUND 6 FIX (seed 2, history 1192; seed 20261204, history 418) |
| round 6 M, P, Y, O: a share of units only; a claim at a pair takes the message's share; a later call shares the input; the budgets kept in RUNE; a reward sells carried units first; a stranger's part of an offer weighs on later claims | ROUND 6 M, P, Y, O; PROP-I1-r6 (P, Y, O) |
| round 7 G: a link that gives made units back booked in full, whatever covers it; the pools a message redeems cover nothing of a link; the first booking does not know them | ROUND 7 G; PROP-I1-r7 (`saleLoan7`) |
| round 7 P: what a budget gave valued in its own peak's parts whatever peak the reading finds (round 6's rule); a part that left counts nothing of its RUNE value when given; nothing at its funding's price; its whole value, not capped at the share of what took its place; only that share, with no floor; the parts still inside count nothing | ROUND 7 P; PROP-I1-r7, PROP-I2-r7 (`cycles7`, `moves7`, `beside7`) |
| round 7 P: what a budget gets back leaves its record as it was | ROUND 5 L end to end, ROUND 5 T; PROP-I1-r5 |

One mutation of round 5 changes nothing: that the parts a draw shows of one lot are together at most what rests there (`drawStakes`,
`used`). A basis lies in one place and its shares never add up to more, so the check never binds (0 times in the unit tests, 6,000 random
histories of each property test and 26,600 of the probes). It stays as a second lock on L3.

Four mutations of round 6 survive every test. W3 (ties keep the oldest block): the block of a tie names only the price of the claimed coin
where the claim's own block has none, and only the lift's RUNE value follows it. W5 (a link's cover values the lots at their placement
only) would book more links at a claim, and L4 (booking a link leaves its units in the basis) would let the pool's made units stand for
them as well: no unit test and no property history tells either apart, and which bound holds there instead is not shown (4.11). L7 is
the second lock of the code item in 1.13 (a link with no units left). Run on `89c77de`: 64 mutations, seed 1 and 2,000 histories a
property test; C5's property run ran out of its time (its unit tests kill it).

Run on `f1b6593` (round 7): 74 mutations, round 6's P adapted to the records of 1.14 P, seed 1 and 2,000 histories a property test. Every
mutation of round 7 is killed by its unit tests and by the eighth property test. The five above survive as on `89c77de` (W3, W5, L4, L7,
and B10 of round 5); nothing of round 7 changes why. Two mutations of round 7 P had survived the tests of the round's first commit
(`686febb`): what was given of a part that left counted only at its RUNE value when given, or whole, not capped at the share of what took
its place; and the parts still inside counting nothing was killed by the property file only. The three subtests of ROUND 7 P with every
coin rising against RUNE after the cycle, the old coin worth more in its rounds than after it left, and half of an old principal beside a
new one with the budget drawn out, and the shape `moves7`, came after and kill all three; the old coin worth more in its rounds and
`moves7` also fail on `89c77de`'s code (1.14).

Every run is logged under `reports/final-audit-2026-11-18/`.
