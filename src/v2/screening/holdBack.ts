import { normalizeAddress } from './addresses'
import {
  FlowCoin, FlowEvent, FlowPayout, FlowTransfer, FundingFlow, FundingSource, FundingSourcesUnavailableError, unexplainedPayoutId,
} from './fundingSources'

/**
 * Haircut accounting for shields (griefing-safe screening of funding sources).
 *
 * Anyone can send coins to a sub-wallet. Refusing a whole shield because one
 * credit came from a flagged or unscreenable address would let anyone block a
 * victim's shields with dust. Instead the node replays the sub-wallet's
 * traced history (fundingSources.ts) and holds back, per denomination, what
 * came from sources it cannot let into the Reserve:
 *
 *   shieldable = balance - held back
 *
 * where "held back" is what remains of the flagged credits and of the
 * unattributable credits above the dust allowance. It stays in the
 * sub-wallet: usable publicly, never shielded.
 *
 * Replay rules (chain order, every traced sub-wallet at once):
 *
 * - A credit is clean, or held back under one reason (the most severe of its
 *   sources, `HOLD_REASONS`). Flagged credits are never ignored. Credits held
 *   back only for being unattributable (`DUST_REASONS`) are ignored while they
 *   are dust: at most `maxCredit` each and `maxPerWindow` in total per
 *   sub-wallet, denomination and window of `windowBlocks` (heights, so a
 *   restart cannot reset it).
 * - Debits use clean value first, so held-back value stays where it is:
 *   transfers to another sub-wallet (a traced one receives exactly the
 *   held-back value the transfer took), shields, deposits into THORChain and
 *   the funds of contract calls. Payments out of the private system (a bank
 *   send to an account, a relayer fee, a protocol fee to the fee collector or
 *   the node's share of it) use held-back value first: spending it publicly
 *   is what it is for.
 * - A deposit into THORChain or a contract that takes held-back value (it
 *   spent more than the clean part) converts it. The sub-wallet's conversion
 *   share is the largest proportion of held-back value one of its
 *   conversions took (held-back value taken / amount spent; a proportion
 *   compares across denominations without prices). From then on that share
 *   of every payment a product makes to it (any contract, a token a contract
 *   mints to it, a module paying it inside a transaction, a contract's
 *   THORChain action, THORChain payouts of its own actions) and of every
 *   payment made through it (a contract paying another sub-wallet in a
 *   message it paid into, a THORChain action of it paying another sub-wallet) is
 *   held back (`converted_held_back`, rounded up); the rest is judged by its
 *   own sources. Converting 100 held-back and 900 clean
 *   holds back a tenth of the proceeds, whatever their denomination; diluting
 *   with more clean value holds back less of more; the largest share stays,
 *   so a later clean conversion dilutes nothing. Proportions also keep a
 *   verdict or budget change that makes a little spent value held back
 *   (below) from holding back everything a product pays later. What a
 *   product pays another sub-wallet outside such a message (an order the
 *   other one fills, a strategy's later payouts, a product's THORChain swap
 *   for it) is the product's: value inside a product is not followed, like
 *   its counterparties (decision 2). A UI that leaves held-back value alone
 *   never triggers any of this.
 * - A shield that took held-back value in the past (a verdict that changed
 *   since, or another node) is history: counted in `deficits`, nothing more.
 * - A debit that spends value the replay credits only later (a payout placed
 *   at the end of its block, or what THORChain paid without a Midgard record,
 *   placed at the end of the reading) counts as spending held-back value
 *   (`unattributed_source`); the later credit repays it. Unexplained dust
 *   (at most `maxCredit`) is credited at the start instead.
 * - A secured asset that a swap still running may yet take (the swap queue
 *   debits it in EndBlock, with no new action of the sub-wallet) is reserved
 *   from the clean part (`swap_in_progress`) until the swap ends.
 *
 * Every input is chain data at one height plus the current verdicts, so a
 * checkpointed (incremental) reading, a full one and one after a restart
 * come out the same.
 */
export type HoldReason =
  /** A credit from an address Ozone flags (snapshot or online). */
  | 'flagged_source'
  /** Proceeds of a product (THORChain, a contract) that held-back value was converted into. */
  | 'converted_held_back'
  /** A credit from an address Ozone cannot screen (ADA, DOT, SUI, TAO, …), or on a chain this node does not screen. */
  | 'unscreenable_source'
  /** A THORChain payout that names nobody (module accounts only, or a sender no address format explains). */
  | 'unattributed_source'
  /** A credit whose sources did not fit this node's screening budget for its denomination. */
  | 'too_many_sources'
  /** A credit from, or made through, another sub-wallet this node did not trace (bound reached, or its history unreadable). */
  | 'unfollowed_subwallet'
  /**
   * Not a source: a secured asset that a swap of the sub-wallet still running
   * may yet take (THORChain's swap queue takes it in EndBlock, without a new
   * action of the sub-wallet). Not shieldable until the swap ends.
   */
  | 'swap_in_progress'

/** Most severe first: a credit with several reasons is held back under the first. */
export const HOLD_REASONS: readonly HoldReason[] = [
  'flagged_source', 'converted_held_back', 'unscreenable_source', 'unattributed_source', 'too_many_sources', 'unfollowed_subwallet',
  'swap_in_progress',
]

/** Unattributable only: small credits of these may be ignored (dust). Flagged sources and conversions never are. */
export const DUST_REASONS: ReadonlySet<HoldReason> = new Set<HoldReason>([
  'unscreenable_source', 'unattributed_source', 'too_many_sources', 'unfollowed_subwallet',
])

export type Verdict = 'clean' | 'flagged' | 'unscreenable'

export type DustPolicy = {
  /** An unattributable credit of at most this many base units may be ignored. */
  maxCredit: bigint
  /** Ignored unattributable credits per sub-wallet, denomination and window, in base units. */
  maxPerWindow: bigint
  /** Window length in blocks (windows are `height / windowBlocks`). */
  windowBlocks: number
}

/** THORChain assets have 8 decimals: 0.00001 per credit, 0.0001 per day and denomination. */
export const DEFAULT_DUST: DustPolicy = { maxCredit: 1_000n, maxPerWindow: 10_000n, windowBlocks: 14_400 }

export const assertDustPolicy = (dust: DustPolicy): void => {
  if (dust.maxCredit < 0n || dust.maxPerWindow < dust.maxCredit || dust.maxPerWindow > 1_000_000_000_000n ||
      !Number.isSafeInteger(dust.windowBlocks) || dust.windowBlocks < 100 || dust.windowBlocks > 1_000_000) {
    throw new Error('Invalid dust policy')
  }
}

/** One decision per address and chain. */
export const sourceKey = (source: FundingSource): string => `${source.chain.toUpperCase()}:${normalizeAddress(source.address)}`

export type CoinHold = {
  denom: string
  balance: bigint
  shieldable: bigint
  heldBack: bigint
  /** Held back per reason; the amounts add up to `heldBack`. */
  reasons: Map<HoldReason, bigint>
}

/** One shield of the shielded sub-wallet (its debit to the proxy) and the held-back value it took under the current verdicts. */
export type ShieldDebit = {
  tx: string
  height: number
  denom: string
  amount: bigint
  /** Of the amount: value held back because a flagged source paid it (the only part a reject vote rests on). */
  flagged: bigint
  /** Of the amount: all held-back value it took, whatever the reason. */
  heldBack: bigint
}

export type HoldBackResult = {
  subwallet: string
  height: number
  /** Every denomination the sub-wallet holds. */
  coins: Map<string, CoinHold>
  /** Past debits to the proxy (shields, fees) that took held-back value. */
  deficits: number
  /**
   * Every shield of the shielded sub-wallet in the reading, with what it took
   * (D10: a shield still waiting in the admission window is matched to its
   * pending entry by height, denomination and amount).
   */
  shields: ShieldDebit[]
  /**
   * Per credit of the shielded sub-wallet (its event, per coin in the event's order) that was held back at least
   * in part: how much of it (own-funds returns, ownFunds.ts: held-back value is never counted as the sub-wallet's
   * own). Credits held back in no part are absent.
   */
  heldCredits?: ReadonlyMap<FlowEvent, readonly bigint[]>
}

/** Most funding sources one shield screens, whatever the per-denomination budget. */
export const MAX_FUNDING_TARGETS = 4_096

const sum = (values: Iterable<bigint>): bigint => {
  let total = 0n
  for (const value of values) total += value
  return total
}
const add = (map: Map<HoldReason, bigint>, reason: HoldReason, amount: bigint) => {
  if (amount > 0n) map.set(reason, (map.get(reason) ?? 0n) + amount)
}
const moreSevere = (a: HoldReason | undefined, b: HoldReason): HoldReason =>
  a === undefined || HOLD_REASONS.indexOf(b) < HOLD_REASONS.indexOf(a) ? b : a

/** Sources screened for one credit at most: a credit naming more is held back unscreened and uses no budget. */
export const MAX_SOURCES_PER_CREDIT = 8

type RankedCredit = { denom: string; amount: bigint; order: number; sources: FundingSource[] }

/** Every credit of the flow from outside, per coin, with the addresses it names. */
const creditsOf = (flow: FundingFlow): RankedCredit[] => {
  const traced = new Set(flow.traced)
  const found: RankedCredit[] = []
  flow.events.forEach((event, order) => {
    if (event.kind === 'transfer') {
      if (event.credit?.kind !== 'external' || !traced.has(event.to)) return
      for (const coin of event.coins) found.push({ denom: coin.denom, amount: coin.amount, order, sources: event.credit.sources })
      return
    }
    const sources = event.senders.flatMap(sender => (sender.kind === 'external' ? sender.chains.map(chain => ({ address: sender.address, chain })) : []))
    if (!sources.length) return
    for (const coin of event.coins) found.push({ denom: coin.denom, amount: coin.amount, order, sources })
  })
  return found
}

/**
 * The funding sources to screen: per denomination the `maxPerDenomination`
 * largest credits (by amount, then chain order) and every address each names,
 * altogether at most `MAX_FUNDING_TARGETS` addresses, taken rank by rank across
 * denominations. The budget counts credits, not addresses, and a credit naming
 * more than `MAX_SOURCES_PER_CREDIT` addresses is not screened at all: pushing
 * a real credit out of screening takes that many larger credits (a gift to the
 * victim), not one credit with many co-signers or payers (review). Credits
 * whose sources are not screened are held back (`too_many_sources`,
 * dust-eligible); a credit from an address screened for another credit is
 * judged by that verdict.
 */
export const selectFundingSources = (flow: FundingFlow, maxPerDenomination: number): FundingSource[] => {
  if (!Number.isSafeInteger(maxPerDenomination) || maxPerDenomination < 1) throw new Error('Invalid funding source budget')
  const byDenom = new Map<string, RankedCredit[]>()
  for (const credit of creditsOf(flow)) {
    const unique = new Map(credit.sources.map(source => [sourceKey(source), source]))
    if (unique.size > MAX_SOURCES_PER_CREDIT) continue
    const sources = [...unique.values()].map(source => ({ address: normalizeAddress(source.address), chain: source.chain.toUpperCase() }))
    let list = byDenom.get(credit.denom)
    if (!list) byDenom.set(credit.denom, list = [])
    list.push({ ...credit, sources })
  }
  const lists = [...byDenom.keys()].sort().map(denom => byDenom.get(denom)!
    .sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0) || a.order - b.order)
    .slice(0, maxPerDenomination))
  const chosen = new Map<string, FundingSource>()
  for (let rank = 0; lists.some(list => rank < list.length); rank++) {
    for (const list of lists) {
      if (rank >= list.length) continue
      const fresh = list[rank].sources.filter(source => !chosen.has(sourceKey(source)))
      if (chosen.size + fresh.length > MAX_FUNDING_TARGETS) continue
      for (const source of fresh) chosen.set(sourceKey(source), source)
    }
  }
  return [...chosen.values()]
}

type CoinState = { balance: bigint; debt: bigint; held: Map<HoldReason, bigint> }
/** A proportion `num / den` (0 < num <= den). */
type Share = { num: bigint; den: bigint }
const largerShare = (a: Share | undefined, b: Share | undefined): Share | undefined =>
  (!a ? b : !b ? a : a.num * b.den >= b.num * a.den ? a : b)
/** `converted`: the largest share of held-back value one of the sub-wallet's conversions took. */
type Wallet = { coins: Map<string, CoinState>; converted?: Share; dust: Map<string, bigint> }
/** Why a credit is held back: `reason` for all of it (its sources), `share` for the converted part. */
type Hold = { reason?: HoldReason; share?: Share }

/** Flow items replayed between two turns of the event loop (like the readings, fundingSources.ts). */
export const ACCOUNTING_YIELD_EVERY = 256

/**
 * Replays `flow` with the current verdicts (`verdictOf` answers undefined
 * for an address that was not screened) and returns what the shielded
 * sub-wallet may shield, per denomination. Yields every ACCOUNTING_YIELD_EVERY
 * items: `accountFunding` gives the event loop a turn there, so a long flow
 * never stalls relays, attestations or heartbeats.
 */
function* replayFunding(flow: FundingFlow, verdictOf: (source: FundingSource) => Verdict | undefined,
  dust: DustPolicy): Generator<void, HoldBackResult, undefined> {
  assertDustPolicy(dust)
  let items = 0
  const due = () => ++items % ACCOUNTING_YIELD_EVERY === 0
  const traced = new Set(flow.traced)
  const wallets = new Map<string, Wallet>()
  const walletOf = (address: string): Wallet => {
    let wallet = wallets.get(address)
    if (!wallet) wallets.set(address, wallet = { coins: new Map(), dust: new Map() })
    return wallet
  }
  const coinOf = (address: string, denom: string): CoinState => {
    const wallet = walletOf(address)
    let coin = wallet.coins.get(denom)
    if (!coin) wallet.coins.set(denom, coin = { balance: 0n, debt: 0n, held: new Map() })
    return coin
  }
  /** Takes `amount` of held-back value, reasons in `order`. */
  const takeHeld = (coin: CoinState, amount: bigint, order: readonly HoldReason[]): Map<HoldReason, bigint> => {
    const taken = new Map<HoldReason, bigint>()
    let rest = amount
    for (const reason of order) {
      if (rest === 0n) break
      const available = coin.held.get(reason) ?? 0n
      const take = available < rest ? available : rest
      if (take === 0n) continue
      add(taken, reason, take)
      if (available === take) coin.held.delete(reason)
      else coin.held.set(reason, available - take)
      rest -= take
    }
    return taken
  }
  const REVERSED = [...HOLD_REASONS].reverse()
  /** A debit; returns the held-back value it took, per reason. */
  const debit = (address: string, denom: string, amount: bigint, heldFirst: boolean): Map<HoldReason, bigint> => {
    const coin = coinOf(address, denom)
    let spend = amount
    const taken = new Map<HoldReason, bigint>()
    if (coin.balance < spend) {
      // Spent before the replay credited it (a payout placed at the end of its block, used within
      // the block): assumed held back, repaid by the next credit.
      const missing = spend - coin.balance
      add(taken, 'unattributed_source', missing)
      coin.debt += missing
      spend = coin.balance
    }
    const held = sum(coin.held.values())
    const fromHeld = heldFirst ? (spend < held ? spend : held) : (spend > coin.balance - held ? spend - (coin.balance - held) : 0n)
    for (const [reason, value] of takeHeld(coin, fromHeld, heldFirst ? HOLD_REASONS : REVERSED)) add(taken, reason, value)
    coin.balance -= spend
    return taken
  }
  const credit = (address: string, denom: string, amount: bigint, held: Map<HoldReason, bigint>) => {
    const coin = coinOf(address, denom)
    let clean = amount - sum(held.values())
    const incoming = new Map(held)
    if (coin.debt > 0n) {
      // Repay value an earlier debit already spent: clean first, so held-back value stays.
      const fromClean = coin.debt < clean ? coin.debt : clean
      clean -= fromClean
      coin.debt -= fromClean
      if (coin.debt > 0n) {
        const repaid = takeHeld({ balance: 0n, debt: 0n, held: incoming }, coin.debt, REVERSED)
        coin.debt -= sum(repaid.values())
      }
    }
    coin.balance += clean + sum(incoming.values())
    for (const [reason, value] of incoming) add(coin.held, reason, value)
  }
  /**
   * Held back of a credit: all of it when a source is flagged; otherwise the
   * converted share (rounded up), and the rest under `reason` unless it is
   * dust within the window's allowance.
   */
  const holdFor = (address: string, coin: FlowCoin, hold: Hold, height: number): Map<HoldReason, bigint> => {
    if (hold.reason === 'flagged_source') return new Map([['flagged_source', coin.amount]])
    const held = new Map<HoldReason, bigint>()
    const converted = hold.share ? (coin.amount * hold.share.num + hold.share.den - 1n) / hold.share.den : 0n
    add(held, 'converted_held_back', converted)
    const rest = coin.amount - converted
    if (hold.reason === undefined || rest === 0n) return held
    if (DUST_REASONS.has(hold.reason) && rest <= dust.maxCredit) {
      const wallet = walletOf(address)
      const key = `${coin.denom}:${Math.floor(height / dust.windowBlocks)}`
      const used = wallet.dust.get(key) ?? 0n
      if (used + rest <= dust.maxPerWindow) {
        wallet.dust.set(key, used + rest)
        return held
      }
    }
    add(held, hold.reason, rest)
    return held
  }
  const verdictReason = (source: FundingSource): HoldReason | undefined => {
    const verdict = verdictOf(source)
    return verdict === 'flagged' ? 'flagged_source' : verdict === 'unscreenable' ? 'unscreenable_source'
      : verdict === 'clean' ? undefined : 'too_many_sources'
  }
  const transferHold = (event: FlowTransfer): Hold => {
    const source = event.credit!
    if (source.kind === 'reserve' || source.kind === 'move') return {}
    if (source.kind === 'unfollowed') return { reason: 'unfollowed_subwallet' }
    let worst: HoldReason | undefined
    let share: Share | undefined
    for (const item of source.sources) {
      const reason = verdictReason(item)
      if (reason) worst = moreSevere(worst, reason)
    }
    // A payment made through a sub-wallet that converted held-back value (it paid into this message).
    for (const via of source.via) {
      if (!traced.has(via)) worst = moreSevere(worst, 'unfollowed_subwallet')
      else share = largerShare(share, walletOf(via).converted)
    }
    // A product paying a sub-wallet that converted held-back value (any product: value parked in
    // one can be paid back by another).
    if (source.product) share = largerShare(share, walletOf(event.to).converted)
    return { reason: worst, share }
  }
  const payoutHold = (event: FlowPayout): Hold => {
    let worst: HoldReason | undefined
    let share: Share | undefined
    for (const sender of event.senders) {
      if (sender.kind === 'own') {
        share = largerShare(share, walletOf(event.to).converted)
      } else if (sender.kind === 'subwallet') {
        if (!traced.has(sender.address)) worst = moreSevere(worst, 'unfollowed_subwallet')
        else share = largerShare(share, walletOf(sender.address).converted)
      } else if (sender.kind === 'external') {
        for (const chain of sender.chains) {
          const reason = verdictReason({ address: sender.address, chain })
          if (reason) worst = moreSevere(worst, reason)
        }
        // A product's own THORChain action (a swap it made) paying a sub-wallet that converted held-back value.
        if (sender.product) share = largerShare(share, walletOf(event.to).converted)
      } else {
        worst = moreSevere(worst, 'unattributed_source')
      }
    }
    return { reason: worst, share }
  }

  // Payouts beyond what THORChain paid are not credited. (Payouts now come from the chain's own
  // records, so there is none; this stays as a bound.) The cut takes first the payouts that would be
  // credited with no hold (a clean sender, the sub-wallet's own), then those held back least, and the
  // most severely held back (flagged) last, earliest first within each: surplus can never make a
  // held-back payout disappear while a clean or own one is credited (audit).
  const reduced = new Map<string, bigint>()
  // Each payout ranked once, and grouped by sub-wallet and denomination in one pass over the flow
  // (audit: every sub-wallet and denomination with slack scanned every flow event again).
  const ranks = new Map<FlowPayout, number>()
  const cutRank = (event: FlowPayout): number => {
    let rank = ranks.get(event)
    if (rank === undefined) {
      const reason = payoutHold(event).reason
      rank = reason === undefined ? HOLD_REASONS.length : HOLD_REASONS.indexOf(reason)
      ranks.set(event, rank)
    }
    return rank
  }
  const payoutsBy = new Map<string, FlowPayout[]>()
  if ([...flow.slack.values()].some(slack => [...slack.values()].some(extra => extra > 0n))) {
    for (const event of flow.events) {
      if (due()) yield
      if (event.kind !== 'payout') continue
      for (const denomination of new Set(event.coins.map(coin => coin.denom))) {
        const key = `${event.to}\u0000${denomination}`
        const list = payoutsBy.get(key)
        if (list) list.push(event)
        else payoutsBy.set(key, [event])
      }
    }
  }
  const payoutsOf = (address: string, denom: string): FlowPayout[] => payoutsBy.get(`${address}\u0000${denom}`) ?? []
  for (const [address, slack] of flow.slack) {
    for (const [denom, extra] of slack) {
      if (extra <= 0n) continue
      const payouts = payoutsOf(address, denom)
      let rest = extra
      for (const event of [...payouts].sort((a, b) => cutRank(b) - cutRank(a))) {
        for (const coin of event.coins) {
          if (coin.denom !== denom || rest === 0n) continue
          const cut = coin.amount < rest ? coin.amount : rest
          reduced.set(`${event.id}:${denom}`, coin.amount - cut)
          rest -= cut
        }
      }
      if (rest > 0n) throw new FundingSourcesUnavailableError('Midgard payouts do not match the history', 'index_incomplete')
    }
  }

  // What THORChain paid that nothing explains sits at the end of the reading (the latest it can
  // have arrived), so a debit before it counts as spending held-back value. Dust of it (at most
  // `maxCredit` per sub-wallet and denomination) is ignored anyway: it is credited at the start
  // instead, so spending it never counts as a conversion of held-back value (review).
  const early = new Set<string>()
  for (const event of flow.events) {
    if (due()) yield
    if (event.kind !== 'payout' || event.id !== unexplainedPayoutId(event.to) || !traced.has(event.to)) continue
    for (const coin of event.coins) {
      if (coin.amount > dust.maxCredit) continue
      credit(event.to, coin.denom, coin.amount, new Map())
      early.add(`${event.to}:${coin.denom}`)
    }
  }

  let deficits = 0
  const shields: ShieldDebit[] = []
  const heldCredits = new Map<FlowEvent, bigint[]>()
  /** What was held back of one credit of the shielded sub-wallet (only when something was). */
  const noteHeld = (event: FlowEvent, coins: number, index: number, held: Map<HoldReason, bigint>) => {
    if (event.to !== flow.subwallet) return
    const total = sum(held.values())
    if (total === 0n) return
    let list = heldCredits.get(event)
    if (!list) heldCredits.set(event, list = new Array<bigint>(coins).fill(0n))
    list[index] = total
  }
  for (const event of flow.events) {
    if (due()) yield
    if (event.kind === 'transfer') {
      for (const [index, coin] of event.coins.entries()) {
        let carried = new Map<HoldReason, bigint>()
        if (event.debit && traced.has(event.from)) {
          const kind = event.debit.kind
          carried = debit(event.from, coin.denom, coin.amount, kind === 'public')
          const taken = sum(carried.values())
          if (taken > 0n) {
            if (kind === 'thorchain' || kind === 'contract') {
              const wallet = walletOf(event.from)
              wallet.converted = largerShare(wallet.converted, { num: taken, den: coin.amount })
            } else if (kind === 'reserve') deficits++
          }
          if (kind === 'reserve' && event.from === flow.subwallet) {
            shields.push({ tx: event.tx, height: event.at.height, denom: coin.denom, amount: coin.amount,
              flagged: carried.get('flagged_source') ?? 0n, heldBack: taken })
          }
        }
        if (event.credit && traced.has(event.to)) {
          if (event.credit.kind === 'move') credit(event.to, coin.denom, coin.amount, carried)
          else {
            const held = holdFor(event.to, coin, transferHold(event), event.at.height)
            credit(event.to, coin.denom, coin.amount, held)
            noteHeld(event, event.coins.length, index, held)
          }
        }
      }
    } else if (traced.has(event.to)) {
      const hold = payoutHold(event)
      for (const [index, coin] of event.coins.entries()) {
        if (event.id === unexplainedPayoutId(event.to) && early.has(`${event.to}:${coin.denom}`)) continue
        const amount = reduced.get(`${event.id}:${coin.denom}`) ?? coin.amount
        if (amount > 0n) {
          const held = holdFor(event.to, { denom: coin.denom, amount }, hold, event.at.height)
          credit(event.to, coin.denom, amount, held)
          noteHeld(event, event.coins.length, index, held)
        }
      }
    }
  }

  // The replay must end exactly where the chain is: every traced sub-wallet, every denomination.
  for (const address of flow.traced) {
    const actual = flow.balances.get(address) ?? new Map<string, bigint>()
    const replayed = walletOf(address).coins
    for (const denom of new Set([...actual.keys(), ...replayed.keys()])) {
      const coin = replayed.get(denom)
      if ((coin?.balance ?? 0n) !== (actual.get(denom) ?? 0n) || (coin?.debt ?? 0n) !== 0n) {
        throw new FundingSourcesUnavailableError('The replayed history does not reach the balance', 'index_incomplete')
      }
    }
  }
  const coins = new Map<string, CoinHold>()
  const own = walletOf(flow.subwallet).coins
  const running = flow.pending?.get(flow.subwallet) ?? new Map<string, bigint>()
  for (const [denom, balance] of [...(flow.balances.get(flow.subwallet) ?? new Map<string, bigint>())].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const reasons = new Map([...(own.get(denom)?.held ?? new Map<HoldReason, bigint>())].filter(([, value]) => value > 0n))
    // A swap still running takes clean value first when it takes the rest (EndBlock): reserve it.
    const free = balance - sum(reasons.values())
    const reserved = (running.get(denom) ?? 0n) < free ? (running.get(denom) ?? 0n) : free
    if (reserved > 0n) reasons.set('swap_in_progress', reserved)
    const sorted = new Map([...reasons].sort(([a], [b]) => HOLD_REASONS.indexOf(a) - HOLD_REASONS.indexOf(b)))
    const heldBack = sum(sorted.values())
    coins.set(denom, { denom, balance, shieldable: balance - heldBack, heldBack, reasons: sorted })
  }
  return { subwallet: flow.subwallet, height: flow.height, coins, deficits, shields, heldCredits }
}

/** The replay in one go (tests, and callers without an event loop to keep). */
export const accountFundingSync = (flow: FundingFlow, verdictOf: (source: FundingSource) => Verdict | undefined,
  dust: DustPolicy = DEFAULT_DUST): HoldBackResult => {
  const steps = replayFunding(flow, verdictOf, dust)
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value
}

/**
 * The replay as the node runs it (relayScreening.ts): the event loop gets a
 * turn every ACCOUNTING_YIELD_EVERY flow items (audit: a flow of many
 * thousand events was replayed in one synchronous run).
 */
export const accountFunding = async (flow: FundingFlow, verdictOf: (source: FundingSource) => Verdict | undefined,
  dust: DustPolicy = DEFAULT_DUST): Promise<HoldBackResult> => {
  const steps = replayFunding(flow, verdictOf, dust)
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}
