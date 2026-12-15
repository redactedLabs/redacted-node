import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import { FlowEvent, FlowTransfer, FundingFlow, PriceReference } from './fundingSources'
import { accountFundingSync } from './holdBack'
import { BLOCKS_PER_YEAR, OwnFundsOptions, ownAmountsOf, readOwnFunds, TOLERANCE_BUDGET_BPS } from './ownFunds'

/**
 * OWNFUNDS-MADE-UNITS property tests (docs/ownfunds-made-units.md 5.2): seeded random histories against a reference model written here,
 * checked on every step. The seed is printed (a diagnostic of each test) and named in every failure; `OWNFUNDS_PROPERTY_SEED` replays one,
 * `OWNFUNDS_PROPERTY_HISTORIES` sets how many histories each test reads (at least 2,000 by default).
 *
 * - PROP-I1-honest: the account alone, no resting order and no sale of free units; every fill at the order's price, every sale of made
 *   units and every redemption of receipts at the reference model's fair share of what they were made from. Every step labels the whole
 *   balance own and no credit foreign.
 * - PROP-I2-launder: such a history, then every own unit shielded, then a third party sends any coin, contracts pay any amount in the
 *   account's own calls and claims, and the account pays any of its coins into them: what is own after the shield, held or shielded
 *   again, never exceeds the 5 % tolerance of the funding.
 * - PROP-I2-value: any history of fundings, a third party's coins, own calls, claims, resting orders and shields, the contracts paying any
 *   amount: the priced value labelled own, held or shielded, never exceeds the priced funding and its 5 % tolerance.
 * - PROP-order: the credits of a message in another order, or each contract's credits of a message merged into one send, give the same
 *   own value.
 * - OWNFUNDS-MADE-UNITS ROUND 2 (the fourth review's findings as sequence shapes, a third test): PROP-I1-shapes, the honest shapes of the
 *   findings with random amounts (an ask retracted in full before a claim, F1 and F5; a range withdrawn in an own call, F3; made units back
 *   from a two-coin call on another pair, F4; a message paying two contracts, F2; lots held a long time and claimed with their yield, N2)
 *   each give its exact own value; PROP-I2-r2, histories with two FIN pairs, messages paying two contracts (calls in turn), resting orders
 *   retracted, own calls that are neither actions nor claims, made units carried into another pair and paid back in two-coin calls,
 *   shields, withdrawals of the account's own notes, time jumps of up to a year and a price for x/thin from a later height: the value the
 *   Reserve may take as own (held or shielded, x/thin at its later price) never exceeds what was funded and withdrawn, its 5 % and the
 *   yield allowance of the time passed (PROP-I2-value), and the Reserve takes no more units of a coin no market prices as own than were
 *   funded or withdrawn (PROP-I2-units, R1); PROP-order on every history.
 * - OWNFUNDS-MADE-UNITS ROUND 3 (the fifth review's findings as sequence shapes, a fourth test; docs/ownfunds-made-units.md 1.10):
 *   PROP-I1-shapes-r3, the honest shapes with random amounts each give their exact own value: a range withdrawn in a message that also
 *   pays another contract, either order (B); a range of RUNE and made x/thin converted and withdrawn, and a range withdrawn beside a resting
 *   ask of free x/thin, retracted later or not (O); made units or minted receipts asked on another pair and claimed after USDC moved
 *   against RUNE, in one part or two (C); made units carried away and paid back, then sold back with a yield the pair's own allowance
 *   covers (N2b); a lien on the pair repaid with its free units (CR2's honest case). PROP-I2-r3: round 2's bound over histories whose
 *   steps add those shapes for an adversary: credits of a contract a message paid nothing, orders retracted with any conversion, units
 *   made for little while no market prices them and carried elsewhere, liens at a pair once x/thin is priced repaid with whatever units
 *   are left, a third party's fill claimed for any amount, units carried away for half a year or more with the pair and the carrier
 *   paying out far above; PROP-order on every history.
 * - OWNFUNDS-MADE-UNITS ROUND 5 (the seventh review's findings as sequence shapes, a sixth test; docs/ownfunds-made-units.md 1.12; round 4's
 *   is the fifth): PROP-I1-r5, honest histories with random amounts, every unit the account holds at their end is own but for the rounding of
 *   the steps: limit orders on one or two pairs filled whole, half or not while the price moves, claimed and retracted in any order
 *   (`trades5`); loans repaid in part or whole and round trips at moved prices (`loans5`); coins no market prices through up to three
 *   contracts, the contract that made them among them, and pools redeemed in two coins (`receipts5`); the single shapes of the findings
 *   (`single5`). PROP-I2-r5, the value held or taken by the Reserve as own never exceeds the principal, its tolerance and the lift budget:
 *   stacks of liens (`stack5`), link ratchets (`ratchet5`), a third party's value lent to a self-only vault after k own terms (`vault5`),
 *   cycles that take the principal out in another coin and fund it again (`cycles5`), and random contracts that pay any amount of coins no
 *   market prices (`adversary5`). PROP-order on every history.
 * - OWNFUNDS-MADE-UNITS ROUND 6 (the eighth review's findings as sequence shapes, a seventh test; docs/ownfunds-made-units.md 1.13):
 *   PROP-I1-r6, honest histories with random amounts, every unit the account holds is own but for rounding: a sale, a claim or a range taken
 *   out at a pair beside a resting order, the order taken out or filled after the price moved, at an app too (`eitherOr6`); an order filled in
 *   a spike and claimed after the price came back, and a claim beside another order filled and not claimed yet (`between6`); made units lent
 *   against at a vault or at their maker, repaid whole or in parts, taken out and redeemed (`madeLoan6`); a supply beside a repaid loan and two
 *   loans in one vault (`supply6`); rewards of a stake of made units (`yield6`); an own order topped up by a stranger's dust (`share6`); own
 *   bids at a pair after a stranger's order there was taken out, or after an own gain beyond the cap (`stale6`).
 *   PROP-I2-r6: the spike ratchet (`spike6`), both readings of a sale beside a bid taken out (`both6`), cheap made units beside the units that
 *   repay (`cheap6`), a loan against made units repaid by a stranger or not at all (`strangerLoan6`), a stranger's value sold beside own value
 *   (`strangerShare6`), a stranger's order filled in two parts beside an own one (`stale6`) and the lift budget while RUNE moves against the
 *   coin funded (`budget6`). PROP-order on every history.
 * - OWNFUNDS-MADE-UNITS ROUND 6 G PROP-I2-loans (docs/ownfunds-made-units.md 1.13 G): loans against made units of one to four coins on a
 *   basis of RUNE or of RUNE and USDC, at a contract or at the app that made them, and pledges of a coin worth about 10^3 RUNE a unit (or
 *   priced at the draw only), repaid in cuts of a few units, just below what a unit of collateral stands for, and in whole, then paid out
 *   and lent against again: PROP-I2-value on every step and PROP-order on every history. PROP-I1-installments: honest loans against 10^3
 *   to 10^10 made units repaid in installments. The written histories beside them: ROUND 6 G, LIENS, CUTS and PLEDGES.
 * - OWNFUNDS-MADE-UNITS ROUND 7 (the ninth review's findings as sequence shapes, an eighth test; docs/ownfunds-made-units.md 1.14):
 *   PROP-I1-r7, every unit of honest histories own and attested but for rounding: made units sold where no pair is (read as a loan), then own
 *   free units and an own deposit paid in there as liquidity taken out whole or in halves, or lent and deposited apart and taken back in either
 *   order (`saleLoan7`); a new principal funded beside part of an old one whose budget was half used (`beside7`). PROP-I2-r7: a stranger's
 *   coins paid in where made units were sold (`saleStranger7`); the lift budget after the principal cycled through the Reserve into other
 *   coins that fell after they left, with the principal's own lookups spent by dust (`cycles7`, which also wants every funding and the budget
 *   own: I1); the coin that left and the one that took its place moving after the cycle, RUNE against both or the old one worth more in its
 *   rounds than after (`moves7`, exact: I1 and I2); the tolerance the same way (`tau7`, exact). PROP-order on every history.
 *
 * The owner's switch for free units sold on one of FIN's pairs (P1, `FREE_UNITS_FIN_SALE`) is off here: on, PROP-I2-value has the
 * counterexample docs/ownfunds-made-units.md 4.1 states (a free unit sold into a bid of any size), which `ownFunds.test.ts` pins.
 */

const SEED = process.env.OWNFUNDS_PROPERTY_SEED ? Number(process.env.OWNFUNDS_PROPERTY_SEED) >>> 0 : (Date.now() ^ (process.pid << 12)) >>> 0
const HISTORIES = Math.max(1, Number(process.env.OWNFUNDS_PROPERTY_HISTORIES ?? 2_000))

/** mulberry32: a small seeded generator (the same seed, the same histories). */
const generator = (seed: number) => {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  /** An integer in [low, high] (bigint). */
  const between = (low: bigint, high: bigint): bigint => (high <= low ? low : low + BigInt(Math.floor(next() * Number(high - low + 1n))))
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]
  const chance = (p: number): boolean => next() < p
  const shuffle = <T>(items: T[]): T[] => {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1))
      ;[items[i], items[j]] = [items[j], items[i]]
    }
    return items
  }
  return { next, between, pick, chance, shuffle }
}
type Random = ReturnType<typeof generator>

const thor = (seed: number, length = 32) => toBech32('thor', new Uint8Array(length).fill(seed))
const subwallet = thor(9)
const proxy = thor(1)
const carol = thor(4, 20)
/** One of FIN's pairs of Rujira's own (rune / x/thin), an app that mints receipts, a contract nobody names. */
const fin = thor(5)
const app = thor(45)
const other = thor(6)
const RECEIPT = 'x/app-shares'
const THIN = 'x/thin'
/** RUNE and USDC (1 RUNE a unit) are priced; x/thin and the receipts have no market. */
const PRICED = ['rune', 'usdc']
const prices: PriceReference = {
  async runePrice(denom) { return denom === 'rune' || denom === 'usdc' ? { num: 1n, den: 1n } : undefined },
  async noMarket(denom) { return !PRICED.includes(denom) },
  async finPair(contract) { return contract === fin },
}
const OPTIONS: OwnFundsOptions = { prices, freeUnitsFinSale: false }
type Flags = Partial<Extract<NonNullable<FlowTransfer['credit']>, { kind: 'external' }>>
type Coins = Array<[bigint, string]>

/** The events of one history, in chain order (each its own block), and the builders of its transfers. */
const history = () => {
  const events: FlowEvent[] = []
  let at = 0
  let tx = 0
  const coinsOf = (coins: Coins) => coins.filter(([amount]) => amount > 0n).map(([amount, denom]) => ({ denom, amount }))
  const push = (event: Omit<FlowTransfer, 'kind' | 'at'>) => {
    if (event.coins.length === 0) return
    events.push({ kind: 'transfer', at: { height: 100 + at, index: 0, event: at }, ...event })
    at++
  }
  const message = () => `M${tx++}`
  return {
    events,
    message,
    funding: (coins: Coins) => push({ tx: message(), scope: '0', from: proxy, to: subwallet, coins: coinsOf(coins), credit: { kind: 'reserve', funding: true } }),
    outside: (coins: Coins) => push({ tx: message(), scope: '0', from: carol, to: subwallet, coins: coinsOf(coins),
      credit: { kind: 'external', sources: [{ address: carol, chain: 'THOR' }], via: [] } }),
    pays: (id: string, product: string, coins: Coins) => push({ tx: id, scope: '0', from: subwallet, to: product, coins: coinsOf(coins), debit: { kind: 'contract', product } }),
    paid: (id: string, product: string, coins: Coins, flags: Flags) => push({ tx: id, scope: '0', from: product, to: subwallet, coins: coinsOf(coins),
      credit: { kind: 'external', sources: [{ address: product, chain: 'THOR' }], via: [], product, ...flags } }),
    shield: (coins: Coins) => push({ tx: message(), scope: '0', from: subwallet, to: proxy, coins: coinsOf(coins), debit: { kind: 'reserve' } }),
  }
}
type History = ReturnType<typeof history>

/** The chain's balance the events leave. */
const balancesOf = (events: readonly FlowEvent[]): Map<string, bigint> => {
  const balance = new Map<string, bigint>()
  for (const event of events) {
    if (event.kind !== 'transfer') continue
    for (const coin of event.coins) {
      if (event.debit && event.from === subwallet) balance.set(coin.denom, (balance.get(coin.denom) ?? 0n) - coin.amount)
      if (event.credit && event.to === subwallet) balance.set(coin.denom, (balance.get(coin.denom) ?? 0n) + coin.amount)
    }
  }
  return new Map([...balance].filter(([, amount]) => amount !== 0n))
}
const read = async (events: FlowEvent[]) => {
  const flow: FundingFlow = { subwallet, height: 100_000, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balancesOf(events)]]), slack: new Map() }
  return readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { ...OPTIONS, returnDebits: true })
}
const text = (value: unknown) => JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? String(v) : v instanceof Map ? Object.fromEntries(v) : v))
const valueOf = (map: Map<string, bigint>) => PRICED.reduce((sum, denom) => sum + (map.get(denom) ?? 0n), 0n)
/** Own priced value held, and the own priced value of the debits to the Reserve from event `from` on. */
const ownValue = async (events: FlowEvent[], from = 0) => {
  const reading = await read(events)
  let shielded = 0n
  for (const debit of reading.reserveDebits ?? []) {
    const index = events.findIndex(event => event.kind === 'transfer' && event.tx === debit.tx)
    if (index >= from && PRICED.includes(debit.denom)) shielded += debit.fromOwn
  }
  return { reading, held: valueOf(reading.own), shielded }
}
/** The Reserve's priced funding of the events, and the 5 % tolerance budget it gives (TOLERANCE_BUDGET_BPS). */
const fundedOf = (events: readonly FlowEvent[]) => {
  let funded = 0n
  for (const event of events) {
    if (event.kind === 'transfer' && event.credit?.kind === 'reserve' && event.credit.funding) {
      for (const coin of event.coins) if (PRICED.includes(coin.denom)) funded += coin.amount
    }
  }
  return { funded, tolerance: (funded * TOLERANCE_BUDGET_BPS) / 10_000n }
}

/** A contract's payouts of one message in a random order, or as one send. */
const payouts = (random: Random, h: History, id: string, product: string, coins: Coins, flags: Flags) => {
  const live = coins.filter(([amount]) => amount > 0n)
  if (live.length === 0) return
  if (live.length > 1 && random.chance(0.3)) {
    h.paid(id, product, [...live].sort((a, b) => (a[1] < b[1] ? -1 : 1)), flags)
    return
  }
  for (const coin of random.shuffle([...live])) h.paid(id, product, [coin], flags)
}

/**
 * The reference model of an honest history: the account's balance, and per maker (the pair, the app) the units the account holds of
 * what it made and the own RUNE they were made from (the pool's basis, as docs/ownfunds-made-units.md 1.5 step 3 forms it). A sale of
 * made units back to their maker, or a redemption, is fair at `floor(units × basis / held)`; units that leave the account take
 * `ceil(basis × units / held)` with them (D3).
 */
type Pool = { basis: bigint; units: bigint }
const honestStep = (random: Random, h: History, balance: Map<string, bigint>, pools: Record<string, Pool>) => {
  const get = (denom: string) => balance.get(denom) ?? 0n
  const add = (denom: string, amount: bigint) => balance.set(denom, get(denom) + amount)
  const kind = random.pick(['fund', 'fund', 'buy', 'buy', 'buy', 'sell', 'sell', 'deposit', 'redeem', 'shield'] as const)
  if (kind === 'fund' || get('rune') === 0n) {
    const amount = random.between(1n, 3_000n)
    h.funding([[amount, 'rune']])
    add('rune', amount)
    return
  }
  if (kind === 'buy') {
    // A market buy on the pair: `paid` RUNE in, `filled` x/thin at `price` RUNE a unit, the rest refunded, in the same message.
    const paid = random.between(1n, get('rune'))
    const price = random.between(1n, 3n)
    const filled = random.between(0n, paid / price)
    const id = h.message()
    h.pays(id, fin, [[paid, 'rune']])
    payouts(random, h, id, fin, [[filled, THIN], [paid - filled * price, 'rune']], { paidIn: true, ownCall: true })
    add('rune', -filled * price)
    add(THIN, filled)
    if (filled > 0n) {
      pools.fin.basis += filled * price
      pools.fin.units += filled
    }
    return
  }
  if (kind === 'deposit') {
    const paid = random.between(1n, get('rune'))
    const id = h.message()
    h.pays(id, app, [[paid, 'rune']])
    payouts(random, h, id, app, [[paid, RECEIPT]], { paidIn: true, ownCall: true, minted: true })
    add('rune', -paid)
    add(RECEIPT, paid)
    pools.app.basis += paid
    pools.app.units += paid
    return
  }
  if (kind === 'sell' || kind === 'redeem') {
    const [maker, coin, pool] = kind === 'sell' ? [fin, THIN, pools.fin] : [app, RECEIPT, pools.app]
    if (pool.units === 0n || get(coin) === 0n) return
    // `sent` made units back to their maker; `sold` of them converted at the fair share, the rest handed back (a sale half filled).
    const sent = random.between(1n, get(coin))
    let sold = kind === 'redeem' ? sent : random.between(0n, sent)
    if (sold > 0n && (sold * pool.basis) / pool.units === 0n) {
      // A sale the fair share pays nothing for is no honest sale (the units would be given away): handed back whole, or not made.
      if (kind === 'redeem') return
      sold = 0n
    }
    const proceeds = (sold * pool.basis) / pool.units
    const id = h.message()
    h.pays(id, maker, [[sent, coin]])
    payouts(random, h, id, maker, [[proceeds, 'rune'], [sent - sold, coin]], { paidIn: true, ownCall: true })
    add(coin, -sold)
    add('rune', proceeds)
    pool.basis -= proceeds
    pool.units -= sold
    return
  }
  // A shield of part of one coin; made units take their basis share with them (frozen).
  const coins = [...balance].filter(([, amount]) => amount > 0n).map(([denom]) => denom)
  const coin = random.pick(coins)
  const amount = random.between(1n, get(coin))
  h.shield([[amount, coin]])
  add(coin, -amount)
  const pool = coin === THIN ? pools.fin : coin === RECEIPT ? pools.app : undefined
  if (pool && pool.units > 0n) {
    pool.basis -= (pool.basis * amount + pool.units - 1n) / pool.units
    pool.units -= amount
  }
}

/**
 * One step of a history with a third party: its coins sent to the account, the account's own calls paying any of its coins into the pair,
 * the app or a contract nobody names, which pay back any coins in any amount (a third party's money among them), claims and calls that
 * pay with no debit, resting orders, shields, and (unless `noFunding`) the Reserve's funding.
 */
const COINS = ['rune', 'usdc', THIN, RECEIPT]
const adversaryStep = (random: Random, h: History, noFunding: boolean) => {
  const balance = balancesOf(h.events)
  const held = [...balance].filter(([, amount]) => amount > 0n)
  const kind = random.pick(['fund', 'outside', 'act', 'act', 'act', 'claim', 'call', 'place', 'shield'] as const)
  const someCoins = (max: bigint): Coins => {
    const chosen = random.shuffle([...COINS]).slice(0, Number(random.between(1n, 2n)))
    return chosen.map(denom => [random.between(1n, max), denom])
  }
  const paidFrom = (): Coins => {
    if (held.length === 0) return []
    return random.shuffle([...held]).slice(0, Number(random.between(1n, BigInt(held.length)))).map(([denom, amount]) => [random.between(1n, amount), denom])
  }
  const product = random.pick([fin, fin, app, other])
  if (kind === 'fund' && !noFunding) {
    h.funding([[random.between(1n, 3_000n), random.pick(['rune', 'usdc', THIN])]])
  } else if (kind === 'outside' || (kind === 'fund' && noFunding)) {
    h.outside(someCoins(5_000n))
  } else if (kind === 'act' || kind === 'place') {
    const paid = paidFrom()
    if (paid.length === 0) return
    const id = h.message()
    h.pays(id, product, paid)
    if (kind === 'place') return
    const back = someCoins(random.chance(0.2) ? 1_000_000n : 5_000n)
    const minted = product === app && random.chance(0.5)
    payouts(random, h, id, product, back, { paidIn: true, ownCall: true, ...(minted ? { minted: true as const } : {}) })
  } else if (kind === 'claim' || kind === 'call') {
    payouts(random, h, h.message(), product, someCoins(random.chance(0.2) ? 1_000_000n : 5_000n), kind === 'claim' ? { ownCall: true, claim: true } : { ownCall: true })
  } else if (held.length > 0) {
    const [denom, amount] = random.pick(held)
    h.shield([[random.between(1n, amount), denom]])
  }
}

/**
 * The same events with each message's contract credits in another order, and with each contract's credits of a message merged. With
 * `byProduct` (a message paying several contracts, a contract's payouts may come before the next contract is paid, and a debit between
 * two credits spends what the first brought): only a contract's credits that follow each other with nothing between change places or
 * merge, so no payout moves across a debit.
 */
const reordered = (random: Random, events: readonly FlowEvent[], byProduct = false): { permuted: FlowEvent[]; merged: FlowEvent[] } => {
  const groups = new Map<string, number[]>()
  const runs: number[] = []
  events.forEach((event, index) => {
    const previous = events[index - 1]
    const same = index > 0 && event.kind === 'transfer' && previous.kind === 'transfer' && event.credit?.kind === 'external' &&
      previous.credit?.kind === 'external' && event.credit.product !== undefined && previous.credit.product === event.credit.product && previous.tx === event.tx
    runs.push(index === 0 ? 0 : same ? runs[index - 1] : runs[index - 1] + 1)
  })
  events.forEach((event, index) => {
    if (event.kind !== 'transfer' || event.credit?.kind !== 'external' || !event.credit.product) return
    const key = byProduct ? `${event.tx}|${event.scope}|${runs[index]}` : `${event.tx}|${event.scope}`
    groups.set(key, [...(groups.get(key) ?? []), index])
  })
  const permuted = [...events]
  for (const indices of groups.values()) {
    const moved = random.shuffle(indices.map(index => events[index]))
    indices.forEach((index, i) => { permuted[index] = { ...moved[i], at: events[index].at } })
  }
  const merged: FlowEvent[] = []
  const into = new Map<string, FlowTransfer>()
  for (const event of events) {
    if (event.kind !== 'transfer' || event.credit?.kind !== 'external' || !event.credit.product) {
      merged.push(event)
      continue
    }
    const key = `${event.tx}|${event.scope}|${text(event.credit)}${byProduct ? `|${runs[events.indexOf(event)]}` : ''}`
    const first = into.get(key)
    if (!first) {
      const copy = { ...event, coins: event.coins.map(coin => ({ ...coin })) }
      into.set(key, copy)
      merged.push(copy)
      continue
    }
    for (const coin of event.coins) {
      const same = first.coins.find(existing => existing.denom === coin.denom)
      if (same) same.amount += coin.amount
      else first.coins.push({ ...coin })
    }
    first.coins.sort((a, b) => (a.denom < b.denom ? -1 : 1))
  }
  return { permuted, merged }
}

test(`OWNFUNDS-MADE-UNITS PROP-I1-honest and PROP-I2-launder (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED)
  let steps = 0
  let laundered = 0
  for (let n = 0; n < HISTORIES; n++) {
    const h = history()
    const balance = new Map<string, bigint>()
    const pools = { fin: { basis: 0n, units: 0n }, app: { basis: 0n, units: 0n } }
    const honest = Number(random.between(1n, 10n))
    for (let step = 0; step < honest; step++) {
      honestStep(random, h, balance, pools)
      steps++
      const reading = await read(h.events)
      const expected = Object.fromEntries([...balance].filter(([, amount]) => amount > 0n).map(([denom, amount]) => [denom, String(amount)]))
      const label = `seed ${SEED}, history ${n}, honest step ${step}: ${text(h.events)}`
      assert.deepEqual(Object.fromEntries([...reading.own].map(([denom, amount]) => [denom, String(amount)])), expected, `PROP-I1-honest, ${label}`)
      assert.deepEqual(Object.fromEntries(reading.foreign), {}, `PROP-I1-honest (no credit foreign), ${label}`)
    }
    if (!random.chance(0.6)) continue
    // Every own unit shielded; then a third party, any payouts, no new funding: nothing more own beyond the tolerance.
    laundered++
    const before = balancesOf(h.events)
    h.shield([...before].filter(([, amount]) => amount > 0n).map(([denom, amount]) => [amount, denom] as [bigint, string]))
    const from = h.events.length
    const { tolerance } = fundedOf(h.events)
    const later = Number(random.between(1n, 6n))
    for (let step = 0; step < later; step++) {
      adversaryStep(random, h, true)
      steps++
      const { held, shielded } = await ownValue(h.events, from)
      assert.ok(held + shielded <= tolerance,
        `PROP-I2-launder, seed ${SEED}, history ${n}, step ${step}: own ${held} held + ${shielded} shielded > ${tolerance}: ${text(h.events)}`)
    }
  }
  t.diagnostic(`${steps} steps read, ${laundered} histories laundered`)
})

test(`OWNFUNDS-MADE-UNITS PROP-I2-value and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x5bd1e995)
  let steps = 0
  for (let n = 0; n < HISTORIES; n++) {
    const h = history()
    h.funding([[random.between(1n, 3_000n), random.pick(['rune', 'usdc'])]])
    const length = Number(random.between(1n, 14n))
    for (let step = 0; step < length; step++) {
      adversaryStep(random, h, false)
      steps++
      const { held, shielded } = await ownValue(h.events)
      const { funded, tolerance } = fundedOf(h.events)
      assert.ok(held + shielded <= funded + tolerance,
        `PROP-I2-value, seed ${SEED}, history ${n}, step ${step}: own ${held} held + ${shielded} shielded > ${funded} + ${tolerance}: ${text(h.events)}`)
    }
    const own = Object.fromEntries((await read(h.events)).own)
    const { permuted, merged } = reordered(random, h.events)
    assert.deepEqual(Object.fromEntries((await read(permuted)).own), own, `PROP-order (another order), seed ${SEED}, history ${n}: ${text(h.events)}`)
    assert.deepEqual(Object.fromEntries((await read(merged)).own), own, `PROP-order (one send), seed ${SEED}, history ${n}: ${text(h.events)}`)
  }
  t.diagnostic(`${steps} steps read`)
})

// ---- OWNFUNDS-MADE-UNITS ROUND 2: the fourth review's findings as sequence shapes. ----
/** A second FIN pair (x/thin against USDC); x/thin gets its price (1 RUNE) only from height LATE on. */
const finB = thor(48)
const LATE = 1_000_000
const priced2 = (denom: string, height: number) => denom === 'rune' || denom === 'usdc' || (denom === THIN && height >= LATE)
const prices2: PriceReference = {
  async runePrice(denom, height) { return priced2(denom, height) ? { num: 1n, den: 1n } : undefined },
  async noMarket(denom, height) { return !priced2(denom, height) },
  async finPair(contract) { return contract === fin || contract === finB },
}
const OPTIONS2: OwnFundsOptions = { prices: prices2, freeUnitsFinSale: false }
/** The events of a round 2 history: heights that may jump, and the Reserve's withdrawals besides its funding. */
const history2 = () => {
  const events: FlowEvent[] = []
  let height = 100
  let tx = 0
  const coins = (list: Coins) => list.filter(([amount]) => amount > 0n).map(([amount, denom]) => ({ denom, amount }))
  const push = (event: Omit<FlowTransfer, 'kind' | 'at'>) => {
    if (event.coins.length === 0) return
    events.push({ kind: 'transfer', at: { height, index: 0, event: events.length }, ...event })
    height++
  }
  const message = () => `N${tx++}`
  return {
    events,
    message,
    height: () => height,
    jump: (blocks: number) => { height += blocks },
    funding: (list: Coins) => push({ tx: message(), scope: '0', from: proxy, to: subwallet, coins: coins(list), credit: { kind: 'reserve', funding: true } }),
    withdrawal: (list: Coins) => push({ tx: message(), scope: '0', from: proxy, to: subwallet, coins: coins(list), credit: { kind: 'reserve', withdrawal: true } }),
    outside: (list: Coins) => push({ tx: message(), scope: '0', from: carol, to: subwallet, coins: coins(list),
      credit: { kind: 'external', sources: [{ address: carol, chain: 'THOR' }], via: [] } }),
    pays: (id: string, product: string, list: Coins) => push({ tx: id, scope: '0', from: subwallet, to: product, coins: coins(list), debit: { kind: 'contract', product } }),
    paid: (id: string, product: string, list: Coins, flags: Flags) => push({ tx: id, scope: '0', from: product, to: subwallet, coins: coins(list),
      credit: { kind: 'external', sources: [{ address: product, chain: 'THOR' }], via: [], product, ...flags } }),
    shield: (list: Coins) => push({ tx: message(), scope: '0', from: subwallet, to: proxy, coins: coins(list), debit: { kind: 'reserve' } }),
  }
}
type History2 = ReturnType<typeof history2>
const read2 = async (events: FlowEvent[]) => {
  const top = Math.max(100, ...events.map(event => event.at.height)) + 1
  const flow: FundingFlow = { subwallet, height: top, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balancesOf(events)]]), slack: new Map() }
  return readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { ...OPTIONS2, returnDebits: true })
}
const own2 = async (events: FlowEvent[]) => Object.fromEntries([...(await read2(events)).own].map(([denom, amount]) => [denom, String(amount)]))
const ACT: Flags = { paidIn: true, ownCall: true }
const CALL: Flags = { ownCall: true }
const CLAIM: Flags = { ownCall: true, claim: true }
const VALUED = ['rune', 'usdc', THIN]
/** Per coin: what the Reserve funded and the account withdrew (its own notes), and what the Reserve took as own (`reserveDebits`). */
const reserveOf = (events: readonly FlowEvent[], reading: Awaited<ReturnType<typeof read2>>) => {
  const into = new Map<string, bigint>()
  const bump = (map: Map<string, bigint>, denom: string, amount: bigint) => map.set(denom, (map.get(denom) ?? 0n) + amount)
  for (const debit of reading.reserveDebits ?? []) bump(into, debit.denom, debit.fromOwn)
  const out = new Map<string, bigint>()
  for (const event of events) {
    if (event.kind === 'transfer' && event.credit?.kind === 'reserve') for (const coin of event.coins) bump(out, coin.denom, coin.amount)
  }
  return { into, out }
}

test(`OWNFUNDS-MADE-UNITS ROUND 2 PROP-I1-shapes, PROP-I2-r2 (PROP-I2-value, PROP-I2-units) and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x2c1b3c6d)
  let steps = 0
  const label = (n: number, h: History2, step?: number) => `seed ${SEED}, history ${n}${step === undefined ? '' : `, step ${step}`}: ${text(h.events)}`
  // PROP-I1-shapes: one honest shape per history, with random amounts.
  for (let n = 0; n < HISTORIES; n++) {
    const h = history2()
    const R = random.between(10n, 100_000n)
    const shape = random.pick(['claim after retract', 'range', 'two-coin call', 'two contracts', 'yield'] as const)
    h.funding([[R, 'rune']])
    let expected: Record<string, bigint> = {}
    if (shape === 'claim after retract') {
      // F1, F5: x/thin bought on the pair (or a receipt minted); an ask of some of it on either pair retracted in full; a bid claimed.
      const u = random.between(1n, R / 3n)
      const minted = random.chance(0.5)
      const coin = minted ? RECEIPT : THIN
      const buy = h.message()
      h.pays(buy, minted ? app : fin, [[u, 'rune']])
      h.paid(buy, minted ? app : fin, [[u, coin]], minted ? { ...ACT, minted: true } : ACT)
      const where = random.pick([fin, finB])
      const a = random.between(1n, u)
      const ask = h.message()
      h.pays(ask, where, [[a, coin]])
      h.paid(h.message(), where, [[a, coin]], CALL)
      const b = random.between(1n, R - u)
      const fill = random.between(1n, 3n * b)
      h.pays(h.message(), where, [[b, 'rune']])
      h.paid(h.message(), where, [[fill, coin]], CLAIM)
      expected = { rune: R - u - b, [coin]: u + fill }
    } else if (shape === 'range') {
      // F3: a range on the pair converted in part (c of r RUNE into k x/thin) and withdrawn in an own call, in one send or two.
      const r = random.between(1n, R)
      const c = random.between(1n, r)
      const k = random.between(1n, 3n * c)
      h.pays(h.message(), fin, [[r, 'rune']])
      const id = h.message()
      payouts(random, h as unknown as History, id, fin, [[r - c, 'rune'], [k, THIN]], CALL)
      expected = { rune: R - c, [THIN]: k }
    } else if (shape === 'two-coin call') {
      // F4: x/thin bought on fin, asked on finB; one call on finB pays d RUNE and gets the x/thin back; sold back on fin at its basis.
      const u = random.between(1n, R / 2n)
      const d = random.between(1n, R - u)
      const buy = h.message()
      h.pays(buy, fin, [[u, 'rune']])
      h.paid(buy, fin, [[u, THIN]], ACT)
      h.pays(h.message(), finB, [[u, THIN]])
      const call = h.message()
      h.pays(call, finB, [[d, 'rune']])
      h.paid(call, finB, [[u, THIN]], ACT)
      const sell = h.message()
      h.pays(sell, fin, [[u, THIN]])
      h.paid(sell, fin, [[u, 'rune']], ACT)
      expected = { rune: R - d }
    } else if (shape === 'two contracts') {
      // F2: one message pays a RUNE to a capped contract and a third party's dust x/thin to the pair; the contract pays a USDC (1 RUNE).
      const a = random.between(1n, R)
      const dust = random.between(1n, 1_000n)
      h.outside([[dust, THIN]])
      const id = h.message()
      for (const [product, list] of random.shuffle([[other, [[a, 'rune']]], [fin, [[dust, THIN]]]] as Array<[string, Coins]>)) h.pays(id, product, list)
      h.paid(id, other, [[a, 'usdc']], ACT)
      expected = { rune: R - a, usdc: a }
    } else {
      // N2: R held on the pair for t blocks (up to a year), claimed back with a yield of at most the allowance.
      h.pays(h.message(), fin, [[R, 'rune']])
      const blocks = Number(random.between(1n, BLOCKS_PER_YEAR))
      h.jump(blocks)
      const allowance = (R * 2_500n * BigInt(blocks)) / (BLOCKS_PER_YEAR * 10_000n)
      const y = random.between(0n, allowance)
      h.paid(h.message(), fin, [[R + y, 'rune']], CLAIM)
      expected = { rune: R + y }
    }
    steps++
    const want = Object.fromEntries(Object.entries(expected).filter(([, amount]) => amount > 0n).map(([denom, amount]) => [denom, String(amount)]))
    assert.deepEqual(await own2(h.events), want, `PROP-I1-shapes (${shape}), ${label(n, h)}`)
  }
  // PROP-I2-r2: any history of the round 2 shapes with a third party, the contracts paying any amount.
  for (let n = 0; n < HISTORIES; n++) {
    const h = history2()
    const placed: Array<[string, Coins]> = []
    h.funding([[random.between(1n, 3_000n), random.pick(['rune', 'usdc'])]])
    const length = Number(random.between(1n, 12n))
    for (let step = 0; step < length; step++) {
      const balance = balancesOf(h.events)
      const held = [...balance].filter(([, amount]) => amount > 0n)
      const paidFrom = (): Coins => held.length === 0 ? [] :
        random.shuffle([...held]).slice(0, Number(random.between(1n, BigInt(held.length)))).map(([denom, amount]) => [random.between(1n, amount), denom])
      const someCoins = (max: bigint): Coins =>
        random.shuffle([...COINS]).slice(0, Number(random.between(1n, 2n))).map(denom => [random.between(1n, random.chance(0.2) ? max * 200n : max), denom])
      const product = random.pick([fin, finB, finB, app, other])
      const kind = random.pick(['fund', 'outside', 'act', 'act', 'two', 'place', 'retract', 'claim', 'call', 'shield', 'withdraw', 'jump'] as const)
      if (kind === 'fund') h.funding([[random.between(1n, 3_000n), random.pick(['rune', 'usdc', THIN, RECEIPT])]])
      else if (kind === 'outside') h.outside(someCoins(5_000n))
      else if (kind === 'act' || kind === 'place') {
        const paid = paidFrom()
        if (paid.length === 0) continue
        const id = h.message()
        h.pays(id, product, paid)
        if (kind === 'place') { placed.push([product, paid]); continue }
        const minted = product === app && random.chance(0.5)
        payouts(random, h as unknown as History, id, product, someCoins(5_000n), { ...ACT, ...(minted ? { minted: true as const } : {}) })
      } else if (kind === 'two') {
        // F2, F4: one message paying two contracts (one may pay back before the second is paid), each paying back any coins.
        const paid = paidFrom()
        if (paid.length === 0) continue
        const second = random.pick([fin, finB, app, other].filter(candidate => candidate !== product))
        const first: Coins = []
        const rest: Coins = []
        for (const [amount, denom] of paid) {
          const part = random.between(0n, amount)
          first.push([part, denom])
          rest.push([amount - part, denom])
        }
        const id = h.message()
        h.pays(id, product, first)
        if (random.chance(0.5)) payouts(random, h as unknown as History, id, product, someCoins(5_000n), ACT)
        h.pays(id, second, rest)
        for (const target of random.shuffle([product, second])) if (random.chance(0.6)) payouts(random, h as unknown as History, id, target, someCoins(5_000n), ACT)
      } else if (kind === 'retract') {
        // F5: an order placed before comes back in full (or in part) in an own call.
        if (placed.length === 0) continue
        const [where, coins] = placed.splice(Number(random.between(0n, BigInt(placed.length - 1))), 1)[0]
        payouts(random, h as unknown as History, h.message(), where, coins.map(([amount, denom]) => [random.chance(0.7) ? amount : random.between(0n, amount), denom]), CALL)
      } else if (kind === 'claim' || kind === 'call') {
        payouts(random, h as unknown as History, h.message(), product, someCoins(5_000n), kind === 'claim' ? CLAIM : CALL)
      } else if (kind === 'shield') {
        if (held.length === 0) continue
        const [denom, amount] = random.pick(held)
        h.shield([[random.between(1n, amount), denom]])
      } else if (kind === 'withdraw') {
        // N1d: the account's own notes come back (at most what the Reserve took as own of each coin, less what came back before).
        const { into, out } = reserveOf(h.events, await read2(h.events))
        const notes = [...into].map(([denom, amount]) => [amount - (out.get(denom) ?? 0n) + (fundedCoin(h.events, denom)), denom] as [bigint, string])
          .filter(([amount]) => amount > 0n)
        if (notes.length === 0) continue
        const [amount, denom] = random.pick(notes)
        h.withdrawal([[random.between(1n, amount), denom]])
      } else {
        if (h.height() - 100 >= Number(BLOCKS_PER_YEAR)) continue
        h.jump(Number(random.between(1n, BLOCKS_PER_YEAR / 4n)))
      }
      steps++
      const reading = await read2(h.events)
      const { into, out } = reserveOf(h.events, reading)
      const valueOf2 = (map: Map<string, bigint>) => VALUED.reduce((sum, denom) => sum + (map.get(denom) ?? 0n), 0n)
      const attestable = new Map(ownAmountsOf(reading, VALUED.map(denom => ({ denom }))).map(item => [item.denom, item.amount] as [string, bigint]))
      // PROP-I2-value: what the Reserve may take as own, held or taken, x/thin at its later price.
      const base = valueOf2(out)
      const years = BigInt(Math.max(0, h.height() - 100))
      const bound = (base * 105n) / 100n + (base * 105n * 29n * years) / (100n * 100n * BLOCKS_PER_YEAR) + BigInt(step + 1)
      assert.ok(valueOf2(attestable) + valueOf2(into) <= bound,
        `PROP-I2-value (round 2), ${label(n, h, step)}: own ${valueOf2(attestable)} held + ${valueOf2(into)} shielded > ${bound}`)
      // PROP-I2-units (R1): of a coin no market prices, the Reserve takes as own no more units than the Reserve gave the account.
      const units = (denom: string) => (into.get(denom) ?? 0n) + (ownAmountsOf(reading, [{ denom }])[0].amount)
      assert.ok(units(RECEIPT) <= (out.get(RECEIPT) ?? 0n), `PROP-I2-units (receipts), ${label(n, h, step)}`)
      if (h.height() < LATE) assert.ok(units(THIN) <= (out.get(THIN) ?? 0n), `PROP-I2-units (x/thin before its price), ${label(n, h, step)}`)
    }
    const own = Object.fromEntries((await read2(h.events)).own)
    const { permuted, merged } = reordered(random, h.events, true)
    assert.deepEqual(Object.fromEntries((await read2(permuted)).own), own, `PROP-order (round 2, another order), ${label(n, h)}`)
    assert.deepEqual(Object.fromEntries((await read2(merged)).own), own, `PROP-order (round 2, one send), ${label(n, h)}`)
  }
  t.diagnostic(`${steps} steps read`)
})
/** What the Reserve funded the account of one coin (a note of its own it may also take back). */
const fundedCoin = (events: readonly FlowEvent[], denom: string): bigint => {
  let funded = 0n
  for (const event of events) {
    if (event.kind === 'transfer' && event.credit?.kind === 'reserve' && event.credit.funding) for (const coin of event.coins) if (coin.denom === denom) funded += coin.amount
  }
  return funded
}

// ---- OWNFUNDS-MADE-UNITS ROUND 3: the fifth review's findings (docs/ownfunds-made-units.md 1.10) as sequence shapes, a fourth test. ----
/** The block from which USDC is worth `num/den` RUNE (1 before it) in a round 3 reading; x/thin priced 1 RUNE from LATE, as in round 2. */
const MOVE = 50_000
const prices3 = ([num, den]: [bigint, bigint]): PriceReference => ({
  async runePrice(denom, height) {
    if (denom === 'usdc' && height >= MOVE) return { num, den }
    return priced2(denom, height) ? { num: 1n, den: 1n } : undefined
  },
  async noMarket(denom, height) { return !priced2(denom, height) },
  async finPair(contract) { return contract === fin || contract === finB },
})
const read3 = async (events: FlowEvent[], move: [bigint, bigint] = [1n, 1n]) => {
  const top = events.reduce((highest, event) => Math.max(highest, event.at.height), 100) + 1
  const flow: FundingFlow = { subwallet, height: top, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balancesOf(events)]]), slack: new Map() }
  return readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: prices3(move), freeUnitsFinSale: false, returnDebits: true })
}
const own3 = async (events: FlowEvent[], move?: [bigint, bigint]) =>
  Object.fromEntries([...(await read3(events, move)).own].map(([denom, amount]) => [denom, String(amount)]))
/** USDC against RUNE from MOVE on: none, within the 5 % budget, beyond it, both ways. */
const MOVES: Array<[bigint, bigint]> = [[1n, 1n], [101n, 100n], [106n, 100n], [3n, 2n], [2n, 1n], [10n, 1n], [1n, 2n]]

test(`OWNFUNDS-MADE-UNITS ROUND 3 PROP-I1-shapes-r3, PROP-I2-r3 (PROP-I2-value, PROP-I2-units) and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x3d2c4e7f)
  let steps = 0
  const label = (n: number, h: History2, step?: number) => `seed ${SEED}, history ${n}${step === undefined ? '' : `, step ${step}`}: ${text(h.events)}`
  // PROP-I1-shapes-r3: one honest shape per history, with random amounts, each giving its exact own value.
  for (let n = 0; n < HISTORIES; n++) {
    const h = history2()
    const R = random.between(10n, 100_000n)
    const shape = random.pick(['batched', 'range beside an offer', 'beside an ask', 'carried ask', 'away and back', 'lien'] as const)
    let move: [bigint, bigint] = [1n, 1n]
    h.funding([[R, 'rune']])
    let expected: Record<string, bigint> = {}
    if (shape === 'batched') {
      // B: a range on the pair converted in part (c of r RUNE into k x/thin) and withdrawn in a message that also pays another contract,
      // the payment before or after the withdrawal (the message's flags: paidIn).
      const r = random.between(1n, R / 2n)
      const c = random.between(1n, r)
      const k = random.between(1n, 3n * c)
      const d = random.between(1n, R - r)
      h.pays(h.message(), fin, [[r, 'rune']])
      const id = h.message()
      const elsewhere = random.pick([finB, app, other])
      const paymentFirst = random.chance(0.5)
      if (paymentFirst) h.pays(id, elsewhere, [[d, 'rune']])
      payouts(random, h as unknown as History, id, fin, [[r - c, 'rune'], [k, THIN]], ACT)
      if (!paymentFirst) h.pays(id, elsewhere, [[d, 'rune']])
      expected = { rune: R - c - d, [THIN]: k }
    } else if (shape === 'range beside an offer') {
      // O1: x/thin bought on the pair; a range of RUNE and some of that x/thin on it, converted in part and withdrawn alone.
      const u = random.between(1n, R / 3n)
      const m = random.between(1n, 3n * u)
      const buy = h.message()
      h.pays(buy, fin, [[u, 'rune']])
      h.paid(buy, fin, [[m, THIN]], ACT)
      const r = random.between(1n, R - u)
      const a = random.between(1n, m)
      h.pays(h.message(), fin, [[r, 'rune'], [a, THIN]])
      const c = random.between(1n, r)
      const k = random.between(1n, 3n * c)
      payouts(random, h as unknown as History, h.message(), fin, [[r - c, 'rune'], [a + k, THIN]], CALL)
      expected = { rune: R - u - c, [THIN]: m + k }
    } else if (shape === 'beside an ask') {
      // O2: a RUNE range converted and withdrawn while an ask of free x/thin rests on the pair; the ask retracted later, or not.
      const f = random.between(1n, 100_000n)
      h.funding([[f, THIN]])
      const a = random.between(1n, f)
      const r = random.between(1n, R)
      const c = random.between(1n, r)
      const k = random.between(1n, 3n * c)
      for (const [coin, amount] of random.shuffle([[THIN, a], ['rune', r]] as Array<[string, bigint]>)) h.pays(h.message(), fin, [[amount, coin]])
      payouts(random, h as unknown as History, h.message(), fin, [[r - c, 'rune'], [k, THIN]], CALL)
      const retract = random.chance(0.5)
      if (retract) h.paid(h.message(), fin, [[a, THIN]], CALL)
      expected = { rune: R - c, [THIN]: f - (retract ? 0n : a) + k }
    } else if (shape === 'carried ask') {
      // C: x/thin bought on the pair (or receipts an app minted) at 1 RUNE a unit, asked on finB at 1 USDC; USDC moves against RUNE; the
      // fill claimed after the move, in one part or two.
      move = random.pick(MOVES)
      const u = random.between(1n, R / 2n)
      const minted = random.chance(0.3)
      const coin = minted ? RECEIPT : THIN
      const maker = minted ? app : fin
      const buy = h.message()
      h.pays(buy, maker, [[u, 'rune']])
      h.paid(buy, maker, [[u, coin]], minted ? { ...ACT, minted: true } : ACT)
      // Round 4 R (1.11): the lift (a USDC less the claim block's value, in RUNE there) within the budget of 200 % of R (owner 04.12.2026;
      // 100 % before): a (num/den - 1) <= 2 R.
      const [num, den] = move
      const room = num > den ? (2n * R * den) / (num - den) - 10n : u
      const a = random.between(1n, room < 1n ? 1n : room < u ? room : u)
      h.pays(h.message(), finB, [[a, coin]])
      h.jump(MOVE - h.height() + Number(random.between(0n, 20_000n)))
      const part = random.chance(0.5) ? random.between(1n, a) : a
      h.paid(h.message(), finB, [[part, 'usdc']], CLAIM)
      if (part < a) {
        h.jump(Number(random.between(1n, 1_000n)))
        h.paid(h.message(), finB, [[a - part, 'usdc']], CLAIM)
      }
      expected = { rune: R - u, [coin]: u - a, usdc: a }
    } else if (shape === 'away and back') {
      // N2b: x/thin bought on the pair, carried into an app, the other pair or a contract and paid back after a while, then sold back on
      // the pair with a yield of at most the allowance of the time its basis was held there.
      const u = random.between(1n, R)
      const m = random.between(1n, 3n * u)
      const buy = h.message()
      h.pays(buy, fin, [[u, 'rune']])
      h.paid(buy, fin, [[m, THIN]], ACT)
      const t0 = Number(random.between(0n, BLOCKS_PER_YEAR / 4n))
      h.jump(t0)
      const where = random.pick([app, finB, other])
      h.pays(h.message(), where, [[m, THIN]])
      h.jump(Number(random.between(1n, BLOCKS_PER_YEAR / 2n)))
      h.paid(h.message(), where, [[m, THIN]], CALL)
      const t2 = Number(random.between(0n, BLOCKS_PER_YEAR / 4n))
      h.jump(t2)
      const accrued = (u * 2_500n * BigInt(t0)) / (BLOCKS_PER_YEAR * 10_000n) + (u * 2_500n * BigInt(t2)) / (BLOCKS_PER_YEAR * 10_000n)
      const y = random.between(0n, accrued > 4n ? accrued - 4n : 0n)
      const sell = h.message()
      h.pays(sell, fin, [[m, THIN]])
      h.paid(sell, fin, [[u + y, 'rune']], ACT)
      expected = { rune: R + y }
    } else {
      // CR2, the honest lien: x/thin priced; a bid claimed in x/thin (free units, a lien on the RUNE), sold back on the pair (they repay it).
      h.jump(LATE - h.height() + Number(random.between(0n, 1_000n)))
      const b = random.between(1n, R)
      h.pays(h.message(), fin, [[b, 'rune']])
      h.paid(h.message(), fin, [[b, THIN]], CLAIM)
      const sell = h.message()
      h.pays(sell, fin, [[b, THIN]])
      h.paid(sell, fin, [[b, 'rune']], ACT)
      expected = { rune: R }
    }
    steps++
    const want = Object.fromEntries(Object.entries(expected).filter(([, amount]) => amount > 0n).map(([denom, amount]) => [denom, String(amount)]))
    assert.deepEqual(await own3(h.events, move), want, `PROP-I1-shapes-r3 (${shape}, USDC ${move[0]}/${move[1]}), ${label(n, h)}`)
  }
  // PROP-I2-r3: any history with a third party, the contracts paying any amount, and the findings' shapes as steps: credits of a contract
  // a message paid nothing (B), ranges beside offers retracted in any part (O), made units bought cheap while no market prices them and
  // carried elsewhere (C), a lien at the pair once x/thin is priced repaid with them (CR2), units carried away for a long time and paid back
  // with the pair and the carrier paying out far above (N2b). The bound is round 2's (PROP-I2-value, PROP-I2-units), with the yield
  // compounded over the longer histories (below).
  for (let n = 0; n < HISTORIES; n++) {
    const h = history2()
    const placed: Array<[string, Coins]> = []
    h.funding([[random.between(1n, 3_000n), random.pick(['rune', 'usdc'])]])
    const length = Number(random.between(1n, 10n))
    for (let step = 0; step < length; step++) {
      const balance = balancesOf(h.events)
      const held = [...balance].filter(([, amount]) => amount > 0n)
      const rune = balance.get('rune') ?? 0n
      const paidFrom = (): Coins => held.length === 0 ? [] :
        random.shuffle([...held]).slice(0, Number(random.between(1n, BigInt(held.length)))).map(([denom, amount]) => [random.between(1n, amount), denom])
      const someCoins = (max: bigint): Coins =>
        random.shuffle([...COINS]).slice(0, Number(random.between(1n, 2n))).map(denom => [random.between(1n, random.chance(0.2) ? max * 200n : max), denom])
      const product = random.pick([fin, finB, app, other])
      const kind = random.pick(['fund', 'outside', 'act', 'place', 'retract', 'claim', 'call', 'shield', 'batched', 'batched', 'cheap', 'lien', 'away', 'away', 'jump'] as const)
      if (kind === 'fund') h.funding([[random.between(1n, 3_000n), random.pick(['rune', 'usdc', THIN, RECEIPT])]])
      else if (kind === 'outside') h.outside(someCoins(5_000n))
      else if (kind === 'act' || kind === 'place') {
        const paid = paidFrom()
        if (paid.length === 0) continue
        const id = h.message()
        h.pays(id, product, paid)
        if (kind === 'place') { placed.push([product, paid]); continue }
        payouts(random, h as unknown as History, id, product, someCoins(5_000n), { ...ACT, ...(product === app && random.chance(0.5) ? { minted: true as const } : {}) })
      } else if (kind === 'retract') {
        // O: an order placed before comes back in full or in part, with any amount of what it was converted into, in an own call.
        if (placed.length === 0) continue
        const [where, coins] = placed.splice(Number(random.between(0n, BigInt(placed.length - 1))), 1)[0]
        const back: Coins = coins.map(([amount, denom]) => [random.chance(0.6) ? amount : random.between(0n, amount), denom])
        payouts(random, h as unknown as History, h.message(), where, [...back, ...(random.chance(0.6) ? someCoins(5_000n) : [])], CALL)
      } else if (kind === 'claim' || kind === 'call') {
        payouts(random, h as unknown as History, h.message(), product, someCoins(5_000n), kind === 'claim' ? CLAIM : CALL)
      } else if (kind === 'shield') {
        if (held.length === 0) continue
        const [denom, amount] = random.pick(held)
        h.shield([[random.between(1n, amount), denom]])
      } else if (kind === 'batched') {
        // B: one message pays a contract and another contract it paid nothing pays any coins (its credit carries the message's paidIn),
        // the payment before or after; the paid contract may pay back too.
        const paid = paidFrom()
        if (paid.length === 0) continue
        const caller = random.pick([fin, finB, app, other].filter(candidate => candidate !== product))
        const id = h.message()
        const paymentFirst = random.chance(0.5)
        if (paymentFirst) h.pays(id, product, paid)
        payouts(random, h as unknown as History, id, caller, someCoins(5_000n), ACT)
        if (!paymentFirst) h.pays(id, product, paid)
        if (random.chance(0.5)) payouts(random, h as unknown as History, id, product, someCoins(5_000n), ACT)
      } else if (kind === 'cheap') {
        // C, CR2: a little own RUNE buys any number of x/thin (or receipts an app mints) while no market prices them; carried elsewhere.
        if (rune <= 0n || h.height() >= LATE) continue
        const maker = random.pick([fin, finB, app])
        const id = h.message()
        h.pays(id, maker, [[random.between(1n, rune < 10n ? rune : 10n), 'rune']])
        const coin = maker === app ? random.pick([THIN, RECEIPT]) : THIN
        h.paid(id, maker, [[random.between(1n, 1_000_000_000n), coin]], maker === app ? { ...ACT, minted: true as const } : ACT)
        if (random.chance(0.5)) {
          const units = balancesOf(h.events).get(coin) ?? 0n
          if (units > 0n) h.pays(h.message(), random.pick([fin, finB, app, other].filter(candidate => candidate !== maker)), [[random.between(1n, units), coin]])
        }
      } else if (kind === 'lien') {
        // CR2: once x/thin is priced, a bid at a pair claimed in x/thin (a lien), the free x/thin shielded or not, an ask of x/thin at that
        // pair (made units, if those are what is left), a third party's fill claimed for any amount of RUNE.
        if (rune <= 0n) continue
        if (h.height() < LATE) h.jump(LATE - h.height() + Number(random.between(0n, 1_000n)))
        const pair = random.pick([fin, finB])
        const b = random.between(1n, rune)
        h.pays(h.message(), pair, [[b, 'rune']])
        h.paid(h.message(), pair, [[random.between(1n, 2n * b), THIN]], CLAIM)
        const got = balancesOf(h.events).get(THIN) ?? 0n
        if (got > 0n && random.chance(0.7)) h.shield([[got < b ? got : b, THIN]])
        const units = balancesOf(h.events).get(THIN) ?? 0n
        if (units <= 0n) continue
        const ask = units < b ? units : b
        h.pays(h.message(), pair, [[ask, THIN]])
        h.paid(h.message(), pair, [[random.between(1n, random.chance(0.3) ? 1_000_000n : 2n * b), 'rune']], CLAIM)
      } else if (kind === 'away') {
        // N2b: own RUNE into x/thin at the pair, carried into a contract for a long time and paid back; the pair's claim and the carrier's
        // payout far above.
        if (rune <= 0n || h.height() - 100 >= 2 * Number(BLOCKS_PER_YEAR)) continue
        const u = random.between(1n, rune)
        const buy = h.message()
        h.pays(buy, fin, [[u, 'rune']])
        h.paid(buy, fin, [[random.between(1n, 3n * u), THIN]], ACT)
        const units = balancesOf(h.events).get(THIN) ?? 0n
        const carrier = random.pick([app, finB, other])
        h.pays(h.message(), carrier, [[units, THIN]])
        h.jump(Number(random.between(BLOCKS_PER_YEAR / 2n, BLOCKS_PER_YEAR)))
        h.paid(h.message(), carrier, [[units, THIN]], CALL)
        h.paid(h.message(), fin, [[10n * u, 'rune']], CLAIM)
        h.paid(h.message(), carrier, [[10n * u, 'rune']], CALL)
      } else {
        if (h.height() - 100 >= 2 * Number(BLOCKS_PER_YEAR)) continue
        h.jump(Number(random.between(1n, BLOCKS_PER_YEAR / 4n)))
      }
      steps++
      const reading = await read3(h.events)
      const { into, out } = reserveOf(h.events, reading)
      const valueOf2 = (map: Map<string, bigint>) => VALUED.reduce((sum, denom) => sum + (map.get(denom) ?? 0n), 0n)
      const attestable = new Map(ownAmountsOf(reading, VALUED.map(denom => ({ denom }))).map(item => [item.denom, item.amount] as [string, bigint]))
      const base = valueOf2(out)
      const blocks = BigInt(Math.max(0, h.height() - 100))
      // The inherited allowances (4.7): τ, 5 % of the principal once, and the yield, 25 % a year of own principal. The yield compounds:
      // what it gave is own principal from then on (`away` cycles own value for up to three years), so over t years it is at most
      // e^(0.25 t) of what it started from (1 + x <= e^x at each accrual). Round 2's linear 29 % a year holds for shorter histories;
      // the bound is the larger of the two. (Seed 1369732972, history 889: 281 funded, four cycles away over 2.77 years: 546 own, linear
      // bound 542, compounded 601; the code of c4a5bc3 gives 611 there, its N2b double accrual.)
      const linear = (base * 105n) / 100n + (base * 105n * 29n * blocks) / (100n * 100n * BLOCKS_PER_YEAR)
      const compounded = BigInt(Math.ceil(Number(base) * 1.05 * Math.exp((0.25 * Number(blocks)) / Number(BLOCKS_PER_YEAR))))
      const bound = (compounded > linear ? compounded : linear) + BigInt(step + 1)
      assert.ok(valueOf2(attestable) + valueOf2(into) <= bound,
        `PROP-I2-value (round 3, ${kind}), ${label(n, h, step)}: own ${valueOf2(attestable)} held + ${valueOf2(into)} shielded > ${bound}`)
      const units = (denom: string) => (into.get(denom) ?? 0n) + (ownAmountsOf(reading, [{ denom }])[0].amount)
      assert.ok(units(RECEIPT) <= (out.get(RECEIPT) ?? 0n), `PROP-I2-units (round 3, receipts), ${label(n, h, step)}`)
      if (h.height() < LATE) assert.ok(units(THIN) <= (out.get(THIN) ?? 0n), `PROP-I2-units (round 3, x/thin before its price), ${label(n, h, step)}`)
    }
    const own = Object.fromEntries((await read3(h.events)).own)
    const { permuted, merged } = reordered(random, h.events, true)
    assert.deepEqual(Object.fromEntries((await read3(permuted)).own), own, `PROP-order (round 3, another order), ${label(n, h)}`)
    assert.deepEqual(Object.fromEntries((await read3(merged)).own), own, `PROP-order (round 3, one send), ${label(n, h)}`)
  }
  t.diagnostic(`${steps} steps read`)
})

// ---- OWNFUNDS-MADE-UNITS ROUND 4: the sixth review's findings (docs/ownfunds-made-units.md 1.11) as sequence shapes, a fifth test. ----
/** USDC worth `up` RUNE in odd periods of 10,000 blocks and 1 RUNE in even ones; x/thin priced from LATE, as in round 2. */
const swing4 = ([num, den]: [bigint, bigint]): PriceReference => ({
  async runePrice(denom, height) {
    if (denom === 'usdc') return Math.floor(height / 10_000) % 2 === 1 ? { num, den } : { num: 1n, den: 1n }
    return priced2(denom, height) ? { num: 1n, den: 1n } : undefined
  },
  async noMarket(denom, height) { return !priced2(denom, height) },
  async finPair(contract) { return contract === fin || contract === finB },
})
const read4 = async (events: FlowEvent[], up: [bigint, bigint] = [1n, 1n]) => {
  const top = events.reduce((highest, event) => Math.max(highest, event.at.height), 100) + 1
  const flow: FundingFlow = { subwallet, height: top, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balancesOf(events)]]), slack: new Map() }
  return readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: swing4(up), freeUnitsFinSale: false, returnDebits: true })
}
const own4 = async (events: FlowEvent[], up?: [bigint, bigint]) =>
  Object.fromEntries([...(await read4(events, up)).own].map(([denom, amount]) => [denom, String(amount)]))
const UPS: Array<[bigint, bigint]> = [[21n, 20n], [5n, 4n], [3n, 2n], [2n, 1n]]

test(`OWNFUNDS-MADE-UNITS ROUND 4 PROP-I1-shapes-r4, PROP-I2-r4 (the ratchet) and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x4e3d5f81)
  let steps = 0
  const label = (n: number, h: History2) => `seed ${SEED}, history ${n}: ${text(h.events)}`
  for (let n = 0; n < HISTORIES; n++) {
    const h = history2()
    const shape = random.pick(['gain beside held', 'gain beside parked', 'sold back with a gain', 'claimed retract', 'claimed retract beside a buy', 'ratchet'] as const)
    let up: [bigint, bigint] = [1n, 1n]
    let expected: Record<string, bigint> | undefined
    let control: FlowEvent[] | undefined
    const R = random.between(100n, 1_000_000n)
    h.funding([[R, 'rune']])
    if (shape === 'gain beside held' || shape === 'gain beside parked') {
      // T: made units of the pair held (or parked: asked there in full); a RUNE range on the pair withdrawn with a gain within τ (an own
      // call or a claim); then the ask retracted.
      const u = random.between(1n, R / 2n)
      const m = random.between(1n, 3n * u)
      const buy = h.message()
      h.pays(buy, fin, [[u, 'rune']])
      h.paid(buy, fin, [[m, THIN]], ACT)
      const parked = shape === 'gain beside parked'
      if (parked) h.pays(h.message(), fin, [[m, THIN]])
      const r = random.between(1n, R - u)
      h.pays(h.message(), fin, [[r, 'rune']])
      const g = random.between(0n, r / 20n)
      h.paid(h.message(), fin, [[r + g, 'rune']], random.chance(0.5) ? CALL : CLAIM)
      if (parked) h.paid(h.message(), fin, [[m, THIN]], CALL)
      expected = { rune: R - u + g, [THIN]: m }
    } else if (shape === 'sold back with a gain') {
      // T2: made units sold back in part on the pair with a gain within τ; the rest held.
      const u = random.between(2n, R)
      const s = random.between(1n, u - 1n)
      const g = random.between(0n, s / 20n)
      const buy = h.message()
      h.pays(buy, fin, [[u, 'rune']])
      h.paid(buy, fin, [[u, THIN]], ACT)
      const sell = h.message()
      h.pays(sell, fin, [[s, THIN]])
      h.paid(sell, fin, [[s + g, 'rune']], ACT)
      expected = { rune: R - u + s + g, [THIN]: u - s }
    } else if (shape === 'claimed retract' || shape === 'claimed retract beside a buy') {
      // K: f free x/thin; an ask of a of them on the pair, p filled for q RUNE (anyone's), the rest retracted in a claim-flagged message;
      // beside a buy, as the same message read as an own call (F3).
      const f = random.between(1n, 1_000_000n)
      h.funding([[f, THIN]])
      const beside = shape === 'claimed retract beside a buy'
      if (beside) {
        const u = random.between(1n, R)
        const buy = h.message()
        h.pays(buy, fin, [[u, 'rune']])
        h.paid(buy, fin, [[random.between(1n, 3n * u), THIN]], ACT)
      }
      const a = random.between(1n, f)
      h.pays(h.message(), fin, [[a, THIN]])
      const p = random.between(0n, a - 1n)
      const q = random.between(0n, 3n * p)
      const id = h.message()
      control = [...h.events]
      h.paid(id, fin, [[q, 'rune'], [a - p, THIN]], CLAIM)
      control.push({ ...h.events[h.events.length - 1], credit: { kind: 'external', sources: [{ address: fin, chain: 'THOR' }], via: [], product: fin, ...CALL } } as FlowEvent)
      if (!beside) expected = { rune: R, [THIN]: f - p }
      // The units back are attested at the Reserve (beside a buy: as the own call's).
      const attested = async (events: FlowEvent[]) => {
        const shield: FlowEvent = { kind: 'transfer', at: { height: h.height() + 1, index: 0, event: events.length }, tx: 'S', scope: '0', from: subwallet, to: proxy,
          coins: [{ denom: THIN, amount: f - p }], debit: { kind: 'reserve' } }
        return reserveOf([...events, shield], await read4([...events, shield])).into.get(THIN) ?? 0n
      }
      const shielded = await attested(h.events)
      if (beside) assert.equal(shielded, await attested(control), `PROP-I1-shapes-r4 (claimed retract beside a buy, attested as the own call), ${label(n, h)}`)
      else assert.equal(shielded, f - p, `PROP-I1-shapes-r4 (claimed retract, attested), ${label(n, h)}`)
    } else {
      // R and F: the ratchet over two contracts, k rounds of a swing `up` and back; Rujira's FIN pairs or two contracts that emit FIN's
      // claim event. PROP-I2-r4: at FIN pairs at most three times the principal (the principal and the lift budget of 200 %, owner
      // 04.12.2026), τ and the allowance; elsewhere the principal, τ and the allowance. PROP-I1: one round at FIN pairs within the budget,
      // its edge included (2 (up - 1) <= 2: every swing drawn, 2x at the edge), is the honest twin's R up.
      up = random.pick(UPS)
      const k = Number(random.between(1n, 6n))
      const pairs: [string, string] = random.chance(0.6) ? [fin, finB] : random.pick([[app, other], [other, app]] as Array<[string, string]>)
      let rune = R
      for (let i = 0; i < k; i++) {
        h.jump(20_000 * i + 1_100 - h.height())
        h.pays(h.message(), pairs[0], [[rune, 'rune']])
        h.jump(20_000 * i + 10_100 - h.height())
        const usdc = rune
        h.paid(h.message(), pairs[0], [[usdc, 'usdc']], CLAIM)
        h.pays(h.message(), pairs[1], [[usdc, 'usdc']])
        rune = (usdc * up[0]) / up[1]
        h.jump(20_000 * i + 20_050 - h.height())
        h.paid(h.message(), pairs[1], [[rune, 'rune']], CLAIM)
      }
      const own = BigInt((await own4(h.events, up)).rune ?? '0')
      const years = (h.height() - 100) / Number(BLOCKS_PER_YEAR)
      const atFin = pairs[0] === fin
      const bound = BigInt(Math.ceil(Number(atFin ? 3n * R + R / 20n : R + R / 20n) * Math.exp(0.25 * years))) + BigInt(4 * k)
      assert.ok(own <= bound, `PROP-I2-r4 (ratchet, ${atFin ? 'FIN pairs' : 'claim event elsewhere'}, up ${up[0]}/${up[1]}, k ${k}): own ${own} > ${bound}, ${label(n, h)}`)
      if (atFin && k === 1 && up[0] - up[1] <= up[1]) expected = { rune }
    }
    steps++
    if (expected) {
      const want = Object.fromEntries(Object.entries(expected).filter(([, amount]) => amount > 0n).map(([denom, amount]) => [denom, String(amount)]))
      assert.deepEqual(await own4(h.events, up), want, `PROP-I1-shapes-r4 (${shape}), ${label(n, h)}`)
    }
    if (control) assert.deepEqual(await own4(h.events, up), await own4(control, up), `PROP-I1-shapes-r4 (${shape}: as the own call), ${label(n, h)}`)
    const own = Object.fromEntries((await read4(h.events, up)).own)
    const { permuted, merged } = reordered(random, h.events, true)
    assert.deepEqual(Object.fromEntries((await read4(permuted, up)).own), own, `PROP-order (round 4, another order), ${label(n, h)}`)
    assert.deepEqual(Object.fromEntries((await read4(merged, up)).own), own, `PROP-order (round 4, one send), ${label(n, h)}`)
  }
  t.diagnostic(`${steps} histories read`)
})

// ---- OWNFUNDS-MADE-UNITS ROUND 5: the seventh review's findings (docs/ownfunds-made-units.md 1.12) as sequence shapes, a sixth test. ----
const finC = thor(49)
const bow = thor(60)
const vault = thor(61)
const MINT: Flags = { paidIn: true, ownCall: true, minted: true }
/** RUNE per unit by block; a coin with no price at a block has no market there. `fin`, `finB` and `finC` are FIN's pairs. */
type Price5 = (denom: string, height: number) => [bigint, bigint] | undefined
const par: Price5 = denom => (PRICED.includes(denom) ? [1n, 1n] : undefined)
/** USDC at `move` RUNE from a block on, 1 RUNE before. */
const from5 = (block: number, move: [bigint, bigint]): Price5 => (denom, height) => (denom === 'usdc' && height >= block ? move : par(denom, height))
const read5 = async (events: FlowEvent[], price: Price5, later = 0) => {
  const top = events.reduce((highest, event) => Math.max(highest, event.at.height), Math.max(100, later)) + 1
  const flow: FundingFlow = { subwallet, height: top, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balancesOf(events)]]), slack: new Map() }
  const reference: PriceReference = {
    async runePrice(denom, height) { const at = price(denom, height); return at ? { num: at[0], den: at[1] } : undefined },
    async noMarket(denom, height) { return price(denom, height) === undefined },
    async finPair(contract) { return contract === fin || contract === finB || contract === finC },
  }
  return readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: reference, freeUnitsFinSale: false, returnDebits: true, maxPriceLookups: 1_000_000 })
}
type Shape5 = {
  price: Price5
  /** The reading's block, if later than the last event. */
  later?: number
  /** I1: every unit the account holds is own, but for the rounding of the steps (`slack` units of all coins together). */
  honest?: bigint
  /** I2: the most of a coin, held and taken by the Reserve as own, that may count. */
  most?: { denom: string; units: bigint }
}
/** The allowance on `units` over the blocks of a history (25 % a year on what may have compounded; a unit a step of rounding). */
const grown = (h: History2, units: bigint) => BigInt(Math.ceil(Number(units) * Math.exp((0.25 * h.height()) / Number(BLOCKS_PER_YEAR)))) + BigInt(2 * h.events.length)
const to = (h: History2, height: number) => h.jump(height - h.height())
/** An own call that pays and is paid, an order placed, a payout to an own call. */
const deal5 = (h: History2, product: string, paid: Coins, got: Coins, flags: Flags = ACT) => {
  const id = h.message()
  h.pays(id, product, paid)
  h.paid(id, product, got, flags)
}
const puts5 = (h: History2, product: string, coins: Coins) => h.pays(h.message(), product, coins)
const takes5 = (h: History2, product: string, coins: Coins, flags: Flags = CALL) => h.paid(h.message(), product, coins, flags)

/** Honest orders on the pairs of RUNE and USDC, filled whole, half or not at the price of their block and claimed and retracted in any order, the price
 *  moving between 0.8 and 1.2: four orders lift at most 200 % of what is inside. */
const trades5 = (random: Random, h: History2): Shape5 => {
  const path = Array.from({ length: 12 }, () => random.between(8n, 12n))
  const at = (height: number) => path[Math.min(11, Math.floor(height / 10_000))]
  const held: Record<string, bigint> = { rune: 1_000_000n, usdc: random.chance(0.5) ? 1_000_000n : 0n }
  h.funding([[held.rune, 'rune']])
  h.funding([[held.usdc, 'usdc']])
  const orders: Array<{ pair: string; side: string; rest: bigint; paid: bigint }> = []
  const pairs = random.pick([[fin], [fin, finB]])
  let placed = 0
  const limit = Number(random.between(2n, 4n))
  while (placed < limit || orders.length > 0) {
    if (h.height() < 110_000) h.jump(random.chance(0.5) ? 100 : 10_000)
    const sides = ['rune', 'usdc'].filter(denom => held[denom] > 1_000n)
    if (placed < limit && sides.length > 0 && (orders.length === 0 || random.chance(0.55))) {
      const side = random.pick(sides)
      const amount = random.chance(0.5) ? held[side] : held[side] / 2n
      const filled = random.pick([0n, amount / 2n, amount])
      const pair = random.pick(pairs)
      orders.push({ pair, side, rest: amount - filled, paid: side === 'rune' ? (filled * 10n) / at(h.height()) : (filled * at(h.height())) / 10n })
      held[side] -= amount
      puts5(h, pair, [[amount, side]])
      placed++
    } else {
      const order = random.pick(orders)
      const other = order.side === 'rune' ? 'usdc' : 'rune'
      const paid = order.paid > 0n
      takes5(h, order.pair, [paid ? [order.paid, other] : [order.rest, order.side]], paid ? CLAIM : CALL)
      held[paid ? other : order.side] += paid ? order.paid : order.rest
      if (paid) order.paid = 0n
      else order.rest = 0n
      if (order.paid === 0n && order.rest === 0n) orders.splice(orders.indexOf(order), 1)
    }
  }
  return { price: (denom, height) => (denom === 'usdc' ? [at(height), 10n] : par(denom, height)), honest: 1_000n }
}

/** Honest loans: collateral in and out, USDC lent at up to 60 % of its value, repaid in parts and in full, swaps elsewhere at the market. */
const loans5 = (random: Random, h: History2): Shape5 => {
  const path = Array.from({ length: 12 }, () => random.between(15n, 25n))
  const at = (height: number) => path[Math.min(11, Math.floor(height / 10_000))]
  const held = { btc: 1_000_000n, usdc: random.chance(0.5) ? 300_000n : 0n }
  h.funding([[held.btc, 'btc']])
  h.funding([[held.usdc, 'usdc']])
  let collateral = 0n
  let debt = 0n
  const part = (units: bigint) => units / random.pick([1n, 2n, 4n])
  const steps = Number(random.between(3n, 9n))
  for (let i = 0; i < steps; i++) {
    h.jump(random.chance(0.5) ? 100 : 10_000)
    const kind = random.next()
    const price = at(h.height())
    const room = (collateral * price * 6n) / 200n - debt
    if (kind < 0.3 && held.btc > 100n) {
      const units = part(held.btc)
      puts5(h, vault, [[units, 'btc']])
      held.btc -= units
      collateral += units
    } else if (kind < 0.55 && room > 100n) {
      const units = part(room)
      takes5(h, vault, [[units, 'usdc']])
      held.usdc += units
      debt += units
    } else if (kind < 0.75 && debt > 0n && held.usdc > 100n) {
      const some = part(debt)
      const units = some < held.usdc ? some : held.usdc
      puts5(h, vault, [[units, 'usdc']])
      held.usdc -= units
      debt -= units
    } else if (kind < 0.85 && room > 600n) {
      const units = part((room * 200n) / (price * 6n) - 2n)
      takes5(h, vault, [[units, 'btc']])
      collateral -= units
      held.btc += units
    } else if (kind >= 0.85 && held.usdc > 1_000n && debt === 0n) {
      const units = part(held.usdc)
      const bought = (units * 20n) / price
      deal5(h, other, [[units, 'usdc']], [[bought, 'btc']])
      held.usdc -= units
      held.btc += bought
    }
  }
  if (debt > held.usdc) {
    const price = at(h.height())
    const units = ((debt - held.usdc) * 20n) / price + 2n
    if (held.btc < units) return { price: par }
    const bought = (units * price) / 20n
    deal5(h, other, [[units, 'btc']], [[bought, 'usdc']])
    held.btc -= units
    held.usdc += bought
  }
  if (debt > 0n) puts5(h, vault, [[debt, 'usdc']])
  if (collateral > 3n) for (const units of random.chance(0.5) ? [collateral] : [collateral / 3n, collateral - collateral / 3n]) takes5(h, vault, [[units, 'btc']])
  return { price: (denom, height) => (denom === 'btc' ? [at(height), 20n] : par(denom, height)), honest: 1_000n }
}

/**
 * Honest conversions at par of coins no market prices: x/thin bought on a pair, staked for x/s and that for x/t, or sold for x/y on a pair, each sold or sent
 * back in parts anywhere it trades; pools of RUNE and USDC and of RUNE and x/thin, whose shares are redeemed in both coins.
 */
const receipts5 = (random: Random, h: History2): Shape5 => {
  const held: Record<string, bigint> = { rune: 10_000n, usdc: 10_000n, [THIN]: 0n, 'x/s': 0n, 'x/t': 0n, 'x/y': 0n, 'x/lp': 0n, 'x/lq': 0n }
  h.funding([[held.rune, 'rune']])
  h.funding([[held.usdc, 'usdc']])
  const inside: Record<string, bigint> = { rune: 0n, [THIN]: 0n }
  /** Where the x/s are staked again: another contract, or the one that made them. */
  const second = random.pick([vault, app])
  const part = (units: bigint) => units / random.pick([1n, 2n, 4n])
  const turn = (product: string, coin: string, units: bigint, into: string, flags: Flags = ACT) => {
    if (units < 16n) return
    deal5(h, product, [[units, coin]], [[units, into]], flags)
    held[coin] -= units
    held[into] += units
  }
  const cash = () => random.pick(['rune', 'usdc'])
  /** A share of the RUNE and USDC pool redeemed in any proportion of the two. */
  const redeem = (units: bigint) => {
    if (units <= 0n) return
    const usdc = (units * random.between(0n, 10n)) / 10n
    const id = h.message()
    h.pays(id, bow, [[units, 'x/lp']])
    payouts5(random, h, id, bow, [[units - usdc, 'rune'], [usdc, 'usdc']], ACT)
    held['x/lp'] -= units
    held.rune += units - usdc
    held.usdc += usdc
  }
  /** A share of the RUNE and x/thin pool: both coins, half and half. */
  const redeemThin = (units: bigint) => {
    if (units <= 0n) return
    const thin = units === held['x/lq'] ? inside[THIN] : units / 2n
    const rune = units - thin
    const id = h.message()
    h.pays(id, other, [[units, 'x/lq']])
    payouts5(random, h, id, other, [[rune, 'rune'], [thin, THIN]], ACT)
    held['x/lq'] -= units
    held.rune += rune
    held[THIN] += thin
    inside.rune -= rune
    inside[THIN] -= thin
  }
  const steps = Number(random.between(3n, random.pick([12n, 12n, 40n])))
  for (let i = 0; i < steps; i++) {
    const kind = random.pick(['buy', 'buy', 'stake', 'unstake', 'stake again', 'unstake again', 'cross', 'sell', 'sell', 'pool', 'leave', 'sell share', 'thin pool', 'thin pool', 'leave thin'] as const)
    if (kind === 'buy') {
      const coin = cash()
      turn(fin, coin, part(held[coin]), THIN)
    } else if (kind === 'stake') turn(app, THIN, part(held[THIN]), 'x/s', MINT)
    else if (kind === 'unstake') turn(app, 'x/s', part(held['x/s']), THIN)
    else if (kind === 'stake again') turn(second, 'x/s', part(held['x/s']), 'x/t', MINT)
    else if (kind === 'unstake again') turn(second, 'x/t', part(held['x/t']), 'x/s')
    else if (kind === 'cross') turn(finC, THIN, part(held[THIN]), 'x/y')
    else if (kind === 'sell') {
      const coin = random.pick(['x/s', 'x/t', 'x/y', THIN])
      turn(finB, coin, part(held[coin]), cash())
    } else if (kind === 'sell share') turn(finB, 'x/lp', part(held['x/lp']), cash())
    else if (kind === 'leave') redeem(part(held['x/lp']))
    else if (kind === 'leave thin') redeemThin(part(held['x/lq']) & ~1n)
    else if (kind === 'pool') {
      const [rune, usdc] = [part(held.rune), part(held.usdc)]
      if (rune + usdc < 16n) continue
      deal5(h, bow, [[rune, 'rune'], [usdc, 'usdc']], [[rune + usdc, 'x/lp']], MINT)
      held.rune -= rune
      held.usdc -= usdc
      held['x/lp'] += rune + usdc
    } else {
      const some = part(held.rune)
      const units = some < held[THIN] ? some : held[THIN]
      if (units < 16n) continue
      deal5(h, other, [[units, 'rune'], [units, THIN]], [[2n * units, 'x/lq']], MINT)
      held.rune -= units
      held[THIN] -= units
      held['x/lq'] += 2n * units
      inside.rune += units
      inside[THIN] += units
    }
  }
  // The end: everything sold or redeemed.
  redeemThin(held['x/lq'])
  for (const coin of ['x/t', 'x/s', 'x/y', THIN]) turn(coin === THIN && random.chance(0.5) ? fin : finB, coin, held[coin], cash())
  redeem(held['x/lp'])
  return { price: par, honest: 80n }
}
const payouts5 = (random: Random, h: History2, id: string, product: string, coins: Coins, flags: Flags) => {
  const live = coins.filter(([amount]) => amount > 0n)
  if (random.chance(0.5)) h.paid(id, product, live, flags)
  else for (const coin of random.shuffle([...live])) h.paid(id, product, [coin], flags)
}

/**
 * The lien stack and the link ratchet with any number of rounds, any move and any contracts (the attacker's, or FIN's pairs): what is own at the end never
 * exceeds three times the principal (200 % is the lift budget), the tolerance and the allowance.
 */
const stack5 = (random: Random, h: History2): Shape5 => {
  const R = random.between(1_000n, 1_000_000n)
  h.funding([[R, 'rune']])
  const k = Number(random.between(1n, random.chance(0.1) ? 150n : 12n))
  const move = random.pick([[101n, 100n], [21n, 20n], [5n, 4n], [2n, 1n]] as Array<[bigint, bigint]>)
  const [one, two, three] = random.pick([[app, other, vault], [fin, finB, finC], [app, fin, other]])
  for (let i = 0; i < k; i++) {
    deal5(h, one, [[R, 'rune']], [[R, 'usdc']])
    deal5(h, two, [[R, 'usdc']], [[R, 'rune']])
  }
  const block = h.height() + 600
  to(h, block)
  let rune = R
  for (let left = R * BigInt(k); left > 0n;) {
    const part = rune < left ? rune : left
    if (random.chance(0.5)) deal5(h, two, [[part, 'rune']], [[part, 'usdc']])
    else {
      puts5(h, two, [[part, 'rune']])
      takes5(h, two, [[part, 'usdc']], random.pick([CALL, CLAIM]))
    }
    const out = (part * move[0]) / move[1]
    deal5(h, three, [[part, 'usdc']], [[out, 'rune']])
    rune += out - part
    left -= part
  }
  return { price: from5(block, move), most: { denom: 'rune', units: grown(h, 3n * R + R / 20n) } }
}
const ratchet5 = (random: Random, h: History2): Shape5 => {
  const R = random.between(1_000n, 1_000_000n)
  h.funding([[R, 'rune']])
  const up = random.pick([[21n, 20n], [5n, 4n], [2n, 1n]] as Array<[bigint, bigint]>)
  const k = Number(random.between(1n, 12n))
  const flags = random.pick([CALL, CLAIM])
  let rune = R
  for (let i = 0; i < k; i++) {
    const [one, two] = random.chance(0.3) ? [finB, finC] : [thor(100 + 2 * i), thor(101 + 2 * i)]
    to(h, 20_000 * i + 1_100)
    deal5(h, app, [[rune, 'rune']], [[rune, 'usdc']])
    deal5(h, one, [[rune, 'usdc']], [[rune, 'rune']])
    puts5(h, one, [[rune, 'rune']])
    to(h, 20_000 * i + 10_100)
    takes5(h, one, [[rune, 'usdc']], flags)
    const usdc = rune
    rune = (usdc * up[0]) / up[1]
    deal5(h, app, [[usdc, 'usdc']], [[rune, 'rune']])
    deal5(h, two, [[rune, 'rune']], [[usdc, 'usdc']])
    puts5(h, two, [[usdc, 'usdc']])
    to(h, 20_000 * i + 20_050)
    takes5(h, two, [[rune, 'rune']], flags)
  }
  const price: Price5 = (denom, height) => (denom === 'usdc' && Math.floor(height / 10_000) % 2 === 1 ? up : par(denom, height))
  return { price, most: { denom: 'rune', units: grown(h, 3n * R + R / 20n) } }
}

/** The vault on the self-only list: own value lent and withdrawn k times and shielded, then a third party's: none of it; and own terms with any gain: all. */
const vault5 = (random: Random, h: History2): Shape5 => {
  const self: Flags = { selfOnly: true }
  const share = 'x/ghost-vault/usdc'
  const P = random.between(10n, 1_000_000n)
  h.funding([[P, 'usdc']])
  const washed = random.chance(0.6)
  let balance = P
  const k = Number(random.between(0n, washed ? 30n : 6n))
  for (let i = 0; i < k; i++) {
    deal5(h, vault, [[balance, 'usdc']], [[balance, share]], { ...MINT, ...self })
    h.jump(Number(random.between(1n, 5_000n)))
    const gain = washed ? 0n : random.between(0n, balance)
    const part = random.between(0n, balance)
    // In two parts, the gain with the second.
    if (part > 0n) deal5(h, vault, [[part, share]], [[part, 'usdc']], { ...ACT, ...self })
    if (balance > part) deal5(h, vault, [[balance - part, share]], [[balance - part + gain, 'usdc']], { ...ACT, ...self })
    else if (gain > 0n) takes5(h, vault, [[gain, 'usdc']], { ...CALL, ...self })
    balance += gain
  }
  if (!washed) return { price: par, honest: 0n }
  h.shield([[balance, 'usdc']])
  const N = random.between(1n, 100_000_000n)
  h.outside([[N, 'usdc']])
  deal5(h, vault, [[N, 'usdc']], [[N, share]], { ...MINT, ...self })
  if (random.chance(0.7)) deal5(h, vault, [[N, share]], [[N, 'usdc']], { ...ACT, ...self })
  // What was shielded is the account's: nothing beyond it.
  return { price: par, most: { denom: random.pick(['usdc']), units: P } }
}

/** The principal of the budgets: RUNE funded, shielded in any coin and funded again, then one claim after a move of any size (or gains within the tolerance). */
const cycles5 = (random: Random, h: History2): Shape5 => {
  const R = random.between(1_000n, 1_000_000n)
  const k = Number(random.between(0n, 12n))
  const coin = random.pick(['rune', 'usdc'])
  h.funding([[R, 'rune']])
  if (random.chance(0.5)) {
    // The tolerance: a contract that pays 5 % more each time. All that came in is the funding: at most 5 % of one time of it beyond.
    for (let i = 0; i <= k; i++) {
      if (i > 0) h.funding([[R, 'rune']])
      const paid = R + R / 20n
      deal5(h, other, [[R, 'rune']], [[paid, 'usdc']])
      h.shield([[paid, 'usdc']])
    }
    return { price: par, most: { denom: 'usdc', units: grown(h, R * BigInt(k + 1) + R / 20n) } }
  }
  for (let i = 0; i < k; i++) {
    if (coin === 'usdc') deal5(h, finB, [[R, 'rune']], [[R, 'usdc']])
    h.shield([[R, coin]])
    h.funding([[R, 'rune']])
  }
  const shielded = coin === 'usdc' ? R * BigInt(k) : 0n
  const block = h.height() + 10_000
  puts5(h, fin, [[R, 'rune']])
  to(h, block)
  const m = random.pick([2n, 3n, 5n, 10n, 50n])
  takes5(h, fin, [[R * random.pick([1n, 10n]), 'usdc']], CLAIM)
  // The claim block's value, 200 % of the principal in RUNE and the tolerance, all at the claim's price; never above the order's 1 USDC a RUNE.
  const value = (3n * R + R / 20n) / m
  const order = R + R / (20n * m)
  return { price: from5(block, [m, 1n]), most: { denom: 'usdc', units: shielded + grown(h, value < order ? value : order) } }
}

/**
 * The honest shapes of the single findings, with random amounts, prices and orders of the steps: an order half filled and retracted, one retracted beside a
 * filled one, a fill claimed beside a bid, a history read long after, a gain shielded before an order, the same pair there and back, units sold at a pair
 * before a range there, a plan that pays a stranger's dust to another contract, free units beside made ones, ranges before a gain within the tolerance.
 */
const single5 = (random: Random, h: History2): Shape5 => {
  const kind = random.pick(['half filled', 'second order', 'beside a bid', 'read later', 'gain shielded', 'there and back', 'sold before a range', 'plan', 'free beside made', 'ranges and a gain'] as const)
  const C = random.between(1_000n, 1_000_000n)
  const move = random.pick([[21n, 20n], [11n, 10n], [5n, 4n], [3n, 2n], [2n, 1n]] as Array<[bigint, bigint]>)
  const up = from5(10_000, move)
  if (kind === 'half filled') {
    const filled = random.between(1n, C / 2n)
    h.funding([[C, 'rune']])
    puts5(h, fin, [[C, 'rune']])
    to(h, 10_100)
    const steps: Array<() => void> = [() => takes5(h, fin, [[filled, 'usdc']], CLAIM), () => takes5(h, fin, [[C - filled, 'rune']], random.pick([CALL, CLAIM]))]
    for (const step of random.shuffle(steps)) step()
    return { price: from5(10_000, random.pick([move, [4n, 1n], [5n, 1n]] as Array<[bigint, bigint]>)), honest: 0n }
  }
  if (kind === 'second order') {
    const second = random.between(1n, 2n * C)
    h.funding([[C + second, 'rune']])
    puts5(h, fin, [[C, 'rune']])
    to(h, 10_100)
    for (let i = 0; i < Number(random.between(1n, 4n)); i++) {
      puts5(h, fin, [[second, 'rune']])
      takes5(h, fin, [[second, 'rune']])
    }
    takes5(h, fin, [[C, 'usdc']], CLAIM)
    return { price: up, honest: 0n }
  }
  if (kind === 'beside a bid') {
    const bid = random.between(1n, 2n * C)
    h.funding([[C, 'rune'], [bid, 'usdc']])
    for (const coins of random.shuffle<Coins>([[[C, 'rune']], [[bid, 'usdc']]])) puts5(h, fin, coins)
    to(h, 10_100)
    const steps: Array<() => void> = [() => takes5(h, fin, [[C, 'usdc']], CLAIM), () => takes5(h, fin, [[bid, 'usdc']])]
    for (const step of random.shuffle(steps)) step()
    return { price: up, honest: 0n }
  }
  if (kind === 'read later') {
    const after = random.pick([[1n, 50n], [1n, 5n], [1n, 1n], [50n, 1n]] as Array<[bigint, bigint]>)
    h.funding([[C, 'eth']])
    puts5(h, fin, [[C, 'eth']])
    to(h, 10_100)
    takes5(h, fin, [[C, 'usdc']], CLAIM)
    return { later: 30_000, honest: 0n, price: (denom, height) => (denom === 'eth' ? (height < 10_000 ? [1n, 1n] : height < 20_000 ? [move[1], move[0]] : after) : par(denom, height)) }
  }
  if (kind === 'gain shielded') {
    h.funding([[C, 'rune']])
    deal5(h, finB, [[C, 'rune']], [[C, 'eth']])
    to(h, 10_100)
    deal5(h, finC, [[C, 'eth']], [[2n * C, 'rune']])
    h.shield([[random.between(1n, C), 'rune']])
    to(h, 20_100)
    puts5(h, fin, [[C, 'rune']])
    to(h, 30_100)
    takes5(h, fin, [[C, 'usdc']], CLAIM)
    return { honest: 0n, price: (denom, height) => (denom === 'eth' ? (height < 10_000 ? [1n, 1n] : [2n, 1n]) : denom === 'usdc' && height >= 30_000 ? move : par(denom, height)) }
  }
  if (kind === 'there and back') {
    // Sold at 1, the USDC bid at `move`, filled while the price is there, claimed after it came back.
    h.funding([[C, 'rune']])
    puts5(h, fin, [[C, 'rune']])
    takes5(h, fin, [[C, 'usdc']], CLAIM)
    to(h, 10_100)
    puts5(h, random.pick([fin, finB]), [[C, 'usdc']])
    const at = h.events[h.events.length - 1] as FlowTransfer
    to(h, 20_100)
    takes5(h, at.to, [[(C * move[0]) / move[1], 'rune']], CLAIM)
    return { price: (denom, height) => (denom === 'usdc' && Math.floor(height / 10_000) % 2 === 1 ? move : par(denom, height)), honest: 0n }
  }
  if (kind === 'sold before a range') {
    h.funding([[C, 'rune']])
    for (let i = 0; i < Number(random.between(1n, 3n)); i++) {
      const units = random.between(1n, C)
      deal5(h, random.pick([fin, finB]), [[units, 'rune']], [[units, THIN]])
      if (random.chance(0.5)) deal5(h, fin, [[units, THIN]], [[units, 'rune']])
      else {
        puts5(h, fin, [[units, THIN]])
        takes5(h, fin, [[units, 'rune']], CLAIM)
      }
    }
    const range = random.between(1n, C)
    puts5(h, fin, [[range, 'rune']])
    takes5(h, fin, [[range, THIN]])
    if (random.chance(0.5)) deal5(h, finB, [[range, THIN]], [[range, random.pick(['rune', 'usdc'])]])
    return { price: par, honest: 0n }
  }
  if (kind === 'plan') {
    h.funding([[C, 'rune']])
    const dust = random.between(1n, 1_000n)
    h.outside([[dust, 'x/dust']])
    puts5(h, fin, [[C, 'rune']])
    const id = h.message()
    const steps: Array<() => void> = [() => h.pays(id, app, [[dust, 'x/dust']]), () => h.paid(id, fin, [[C, 'usdc']], { ...random.pick([CALL, CLAIM]), paidIn: true })]
    for (const step of random.shuffle(steps)) step()
    return { price: par, honest: 0n }
  }
  if (kind === 'free beside made') {
    const free = random.between(1n, C)
    h.funding([[C, 'rune'], [free, THIN]])
    deal5(h, fin, [[C, 'rune']], [[C, THIN]])
    deal5(h, finB, [[C, THIN]], [[C, random.pick(['rune', 'usdc'])]])
    return { price: par, honest: 0n }
  }
  const unit = 2n * random.between(1n, 10_000n)
  const total = 4n * unit
  h.funding([[total, 'rune']])
  for (let i = 0; i < Number(random.between(1n, 5n)); i++) {
    deal5(h, fin, [[unit, 'rune']], [[unit, THIN]])
    puts5(h, fin, [[unit, 'rune'], [unit, THIN]])
    const sold = random.between(0n, unit)
    takes5(h, fin, [[unit + sold, 'rune'], [unit - sold, THIN]])
    if (sold < unit) deal5(h, fin, [[unit - sold, THIN]], [[unit - sold, 'rune']])
  }
  puts5(h, other, [[total, 'rune']])
  takes5(h, other, [[total + random.between(0n, total / 20n), 'rune']])
  return { price: par, honest: 0n }
}

/**
 * An adversary over coins no market prices: every contract pays any of them and any RUNE, in actions, mints, claims and calls, whatever the account pays it; made
 * units go through several contracts and come back; at the end all of it is sold everywhere. RUNE that is own, held or at the Reserve, never exceeds what was
 * funded, its 5 % and the allowance.
 */
const adversary5 = (random: Random, h: History2): Shape5 => {
  const coins = ['rune', THIN, 'x/s', 'x/t']
  const contracts = [fin, finB, finC, app, other]
  let funded = 10_000n
  h.funding([[funded, 'rune']])
  const balance = () => balancesOf(h.events)
  const amount = () => random.pick([1n, 100n, 1_000n, 10_000n, 100_000n])
  const steps = Number(random.between(3n, 14n))
  for (let i = 0; i < steps; i++) {
    const kind = random.next()
    const held = [...balance()].filter(([, units]) => units > 0n)
    if (kind < 0.08) h.outside([[amount(), random.pick(coins)]])
    else if (kind < 0.12 && held.length > 0) {
      const [denom, units] = random.pick(held)
      h.shield([[units / random.pick([1n, 2n, 3n]), denom]])
    } else if (kind < 0.15) {
      const more = random.between(1n, 5_000n)
      h.funding([[more, 'rune']])
      funded += more
    } else {
      const product = random.pick(contracts)
      const id = h.message()
      const paid: Coins = random.chance(0.7) ? held.filter(() => random.chance(0.45)).map(([denom, units]) => [units / random.pick([1n, 2n, 3n, 10n]), denom] as [bigint, string]).filter(([units]) => units > 0n) : []
      if (paid.length > 0) h.pays(id, product, paid)
      if (paid.length === 0 || random.chance(0.75)) {
        const back: Coins = coins.filter(() => random.chance(0.45)).map(denom => [amount(), denom])
        payouts5(random, h, id, product, back, paid.length > 0 ? random.pick([ACT, ACT, MINT, { ...ACT, claim: true as const }]) : random.pick([CALL, CLAIM]))
      }
    }
  }
  for (const all of [false, true]) {
    for (const product of contracts) {
      for (const [denom, units] of balance()) {
        const sold = all ? units : units / 2n
        if (denom !== 'rune' && sold > 0n) deal5(h, product, [[sold, denom]], [[random.pick([sold, 50_000n]), 'rune']])
      }
      takes5(h, product, [[50_000n, 'rune']], random.pick([CALL, CLAIM]))
    }
  }
  return { price: denom => (denom === 'rune' ? [1n, 1n] : undefined), most: { denom: 'rune', units: grown(h, funded + funded / 20n) } }
}

test(`OWNFUNDS-MADE-UNITS ROUND 5 PROP-I1-r5 (orders, loans, receipts, the findings' shapes), PROP-I2-r5 (liens, links, the vault, the principal, contracts) and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x1b873593)
  const shapes = { trades5, loans5, receipts5, single5, stack5, ratchet5, vault5, cycles5, adversary5 }
  const names = Object.keys(shapes) as Array<keyof typeof shapes>
  const read: Record<string, number> = {}
  for (let n = 0; n < HISTORIES; n++) {
    const name = random.pick(names)
    const h = history2()
    const { price, later, honest, most } = shapes[name](random, h)
    const label = () => `seed ${SEED}, history ${n} (${name}): ${text(h.events)}`
    const reading = await read5(h.events, price, later)
    if (honest !== undefined) {
      let missing = 0n
      for (const [denom, units] of balancesOf(h.events)) if (denom !== 'x/dust') missing += units - (reading.own.get(denom) ?? 0n)
      assert.ok(missing <= honest, `PROP-I1-r5: ${missing} units of the account's own money are not own, ${label()}`)
      read[name] = (read[name] ?? 0) + 1
    }
    if (most) {
      const { into } = reserveOf(h.events, reading)
      const own = (reading.own.get(most.denom) ?? 0n) + (into.get(most.denom) ?? 0n)
      assert.ok(own <= most.units, `PROP-I2-r5: own ${own} ${most.denom} > ${most.units}, ${label()}`)
      read[name] = (read[name] ?? 0) + 1
    }
    const own = Object.fromEntries(reading.own)
    const { permuted, merged } = reordered(random, h.events, true)
    assert.deepEqual(Object.fromEntries((await read5(permuted, price, later)).own), own, `PROP-order (round 5, another order), ${label()}`)
    assert.deepEqual(Object.fromEntries((await read5(merged, price, later)).own), own, `PROP-order (round 5, one send), ${label()}`)
  }
  t.diagnostic(`histories read per shape: ${text(read)}`)
})

// ---- OWNFUNDS-MADE-UNITS ROUND 6: the eighth review's findings (docs/ownfunds-made-units.md 1.13) as sequence shapes, a seventh test. ----
type Shape6 = {
  price: Price5
  /** I1: every unit the account holds is own, but for `honest` units (rounding, a stranger's dust it holds). */
  honest?: bigint
  /** I2: what the reading may not exceed (a message for each excess). */
  bound?: (own: Map<string, bigint>) => string | undefined
}
const farm = thor(62)
const MOVES6: Array<[bigint, bigint]> = [[11n, 10n], [2n, 1n], [4n, 1n], [1n, 1n], [9n, 10n], [1n, 2n]]
const CLAIM_IN: Flags = { ...CLAIM, paidIn: true }
/** The yield allowance on `units` own over the history's blocks, and a unit a step of rounding. */
const allowance6 = (h: History2, units: bigint) => (units * 2_500n * BigInt(h.height())) / (BLOCKS_PER_YEAR * 10_000n) + BigInt(2 * h.events.length)
/** `price` with `denom` at `[num, den]` RUNE in the blocks `[from, to)`. */
const window6 = (price: Price5, denom: string, from: number, until: number, at: [bigint, bigint]): Price5 => (coin, height) =>
  (coin === denom && height >= from && height < until ? at : price(coin, height))
const withBtc = (price: Price5, btc: (height: number) => [bigint, bigint] = () => [1n, 1n]): Price5 => (denom, height) => (denom === 'btc' ? btc(height) : price(denom, height))

/** E (1.13): a sale, a claim or a range taken out at a pair beside a resting order there, the order taken out after USDC moved; at an app too. */
const eitherOr6 = (random: Random, h: History2): Shape6 => {
  const C = random.between(1_000n, 1_000_000n)
  h.funding([[C, 'rune']])
  h.funding([[C, 'usdc']])
  const pair = random.pick([fin, finB])
  const kind = random.pick(['sale', 'bid and claim', 'range', 'claim retract', 'small sales', 'mirror', 'retract and ask', 'app', 'bid filled', 'ask filled'] as const)
  let move = random.pick(MOVES6)
  const later = () => to(h, 10_200)
  if (kind === 'sale' || kind === 'retract and ask') {
    puts5(h, pair, [[C, 'usdc']])
    deal5(h, pair, [[C, 'rune']], [[C, 'usdc']])
    later()
    takes5(h, pair, [[C, kind === 'sale' ? 'usdc' : 'rune']], random.pick([CALL, CLAIM]))
  } else if (kind === 'bid and claim') {
    puts5(h, pair, [[C, 'rune']])
    const id = h.message()
    h.pays(id, pair, [[C, 'usdc']])
    h.paid(id, pair, [[C, 'usdc']], CLAIM_IN)
    later()
    takes5(h, pair, [[C, 'usdc']])
  } else if (kind === 'range' || kind === 'claim retract') {
    puts5(h, pair, [[C, 'rune']])
    puts5(h, pair, [[C, 'usdc']])
    takes5(h, pair, [[C, 'usdc']], kind === 'range' ? CALL : CLAIM)
    later()
    takes5(h, pair, [[C, kind === 'range' ? random.pick(['rune', 'usdc']) : 'rune']])
  } else if (kind === 'small sales') {
    puts5(h, pair, [[C, 'usdc']])
    const n = random.between(2n, 10n)
    for (let i = 0n; i < n; i++) deal5(h, pair, [[C / n + (i === 0n ? C % n : 0n), 'rune']], [[C / n + (i === 0n ? C % n : 0n), 'usdc']])
    later()
    takes5(h, pair, [[C, 'usdc']])
  } else if (kind === 'mirror') {
    puts5(h, pair, [[C, 'rune']])
    deal5(h, pair, [[C, 'usdc']], [[C, 'rune']])
    later()
    takes5(h, pair, [[C, 'rune']])
  } else if (kind === 'app') {
    puts5(h, app, [[C, 'usdc']])
    deal5(h, app, [[C, 'rune']], [[C, 'usdc']])
    later()
    takes5(h, app, [[C, 'usdc']])
  } else if (kind === 'bid filled') {
    move = [5n, 4n]
    puts5(h, pair, [[C, 'usdc']])
    deal5(h, pair, [[C, 'rune']], [[C, 'usdc']])
    later()
    takes5(h, pair, [[(C * 5n) / 4n, 'rune']], CLAIM)
  } else {
    move = [1n, 2n]
    puts5(h, pair, [[C, 'rune']])
    deal5(h, pair, [[C, 'usdc']], [[C, 'rune']])
    later()
    takes5(h, pair, [[2n * C, 'usdc']], CLAIM)
  }
  return { price: from5(10_000, move), honest: 2n }
}

/** W (1.13): an order filled in a spike and claimed after the price came back; a claim beside another order filled and not claimed yet. */
const between6 = (random: Random, h: History2): Shape6 => {
  const C = random.between(10_000n, 1_000_000n)
  const [num, den] = random.pick([[103n, 100n], [11n, 10n], [3n, 2n], [2n, 1n], [5n, 2n], [3n, 1n]] as Array<[bigint, bigint]>)
  if (random.chance(0.4)) {
    // #9: half of an order of 2C filled and claimed, its rest taken back; the second order, placed at a better price, claimed after it fell.
    const [limit, at, seen] = random.pick([[13n, 128n, 127n], [11n, 108n, 107n], [15n, 148n, 147n]] as Array<[bigint, bigint, bigint]>)
    const steps: Array<[number, bigint, bigint]> = [[0, 100n, 100n], [10_000, 100n, at], [15_000, 10n, limit], [19_200, 100n, seen], [30_000, 100n, 100n]]
    const price: Price5 = (denom, height) => (denom === 'usdc' ? (([, n, d]) => [n, d] as [bigint, bigint])([...steps].reverse().find(([from]) => height >= from)!) : par(denom, height))
    h.funding([[3n * C, 'rune']])
    puts5(h, fin, [[2n * C, 'rune']])
    to(h, 10_100)
    puts5(h, fin, [[C, 'rune']])
    to(h, 20_100)
    takes5(h, fin, [[(C * limit) / 10n, 'usdc']], CLAIM)
    takes5(h, fin, [[C, 'rune']])
    to(h, 30_700)
    takes5(h, fin, [[(C * at) / 100n, 'usdc']], CLAIM)
    return { price, honest: 4n }
  }
  const bid = random.chance(0.5)
  h.funding([[C, bid ? 'usdc' : 'rune']])
  puts5(h, fin, [[C, bid ? 'usdc' : 'rune']])
  // USDC at den/num RUNE in the spike (an ask fills at num/den USDC a RUNE), at num/den for a bid; back at 1 after it.
  const price = window6(par, 'usdc', 9_600, 20_400, bid ? [num, den] : [den, num])
  to(h, 30_000)
  takes5(h, fin, [[(C * num) / den, bid ? 'rune' : 'usdc']], CLAIM)
  return { price, honest: 4n }
}

/** G (1.13): made units lent against at a vault or at their maker, the loan repaid whole or in two parts at a moved price, taken out and redeemed. */
const madeLoan6 = (random: Random, h: History2): Shape6 => {
  const P = random.between(10_000n, 1_000_000n)
  h.funding([[P, 'rune']])
  deal5(h, bow, [[P, 'rune']], [[P, 'x/lp']], MINT)
  const at = random.pick([vault, bow])
  puts5(h, at, [[P, 'x/lp']])
  const coin = random.pick(['usdc', 'rune'])
  const loan = P / random.pick([2n, 4n, 100n])
  takes5(h, at, [[loan, coin]])
  const move = random.pick([[1n, 1n], [2n, 1n], [1n, 2n]] as Array<[bigint, bigint]>)
  to(h, 10_400)
  if (random.chance(0.5)) {
    puts5(h, at, [[loan, coin]])
    if (random.chance(0.5)) takes5(h, at, [[P, 'x/lp']])
    else deal5(h, at, [], [[P, 'x/lp']], CALL)
  } else {
    puts5(h, at, [[loan / 2n, coin]])
    takes5(h, at, [[P / 2n, 'x/lp']])
    puts5(h, at, [[loan - loan / 2n, coin]])
    takes5(h, at, [[P - P / 2n, 'x/lp']])
  }
  if (random.chance(0.7)) deal5(h, bow, [[P, 'x/lp']], [[P, 'rune']])
  return { price: from5(10_000, move), honest: 16n }
}

/** L (1.13): a supply made beside a repaid loan, before or after the repay, redeemed before or after the collateral is taken out; two loans in one vault. */
const supply6 = (random: Random, h: History2): Shape6 => {
  const P = 1_000_000n
  if (random.chance(0.5)) {
    const [btc, usdc] = random.pick([[[2n, 1n], [1n, 1n]], [[5n, 1n], [1n, 1n]], [[5n, 4n], [9n, 10n]], [[5n, 1n], [1n, 2n]], [[1n, 5n], [1n, 1n]], [[1n, 5n], [2n, 1n]]] as Array<[[bigint, bigint], [bigint, bigint]]>)
    h.funding([[P, 'btc']])
    h.funding([[900_000n, 'usdc']])
    puts5(h, vault, [[800_000n, 'btc']])
    takes5(h, vault, [[300_000n, 'usdc']])
    puts5(h, vault, [[900_000n, 'usdc']])
    takes5(h, vault, [[600_000n, 'rune']])
    to(h, 10_100)
    puts5(h, vault, [[300_000n, 'usdc']])
    puts5(h, vault, [[600_000n, 'rune']])
    const outs: Coins = random.shuffle([[900_000n, 'usdc'], [800_000n, 'btc']] as Coins)
    for (const out of outs) takes5(h, vault, [out])
    const price: Price5 = (denom, height) => (denom === 'btc' ? (height >= 10_000 ? btc : [1n, 1n]) : denom === 'usdc' ? (height >= 10_000 ? usdc : [1n, 1n]) : par(denom, height))
    return { price, honest: 8n }
  }
  const now = random.pick([1n, 2n, 3n, 5n])
  const supply = random.pick([100_000n, 1n, random.between(1n, 500_000n)])
  h.funding([[P, 'btc']])
  h.funding([[supply, 'usdc']])
  puts5(h, vault, [[P, 'btc']])
  takes5(h, vault, [[500_000n, 'usdc']])
  const repay = () => puts5(h, vault, [[500_000n, 'usdc']])
  const lend = () => deal5(h, vault, [[supply, 'usdc']], [[supply, 'x/sup']], MINT)
  const order = random.pick(['repaid first', 'supplied first', 'supplied later'] as const)
  if (order === 'repaid first') { repay(); lend() } else if (order === 'supplied first') { lend(); repay() } else repay()
  to(h, 10_110)
  if (order === 'supplied later') lend()
  const redeem = () => deal5(h, vault, [[supply, 'x/sup']], [[supply, 'usdc']])
  const when = random.pick(['before', 'after', 'never'] as const)
  to(h, 10_190)
  if (when === 'before') redeem()
  to(h, 10_200)
  takes5(h, vault, [[P, 'btc']])
  if (when === 'after') redeem()
  return { price: withBtc(par, height => (height >= 10_000 ? [now, 1n] : [1n, 1n])), honest: 8n }
}

/** Y (1.13): a reward paid to a stake of made units out of the yield allowance, then the stake taken out and redeemed. */
const yield6 = (random: Random, h: History2): Shape6 => {
  const M = random.between(100_000n, 1_000_000n)
  h.funding([[M, 'rune']])
  deal5(h, bow, [[M, 'rune']], [[M, 'x/lp']], MINT)
  puts5(h, farm, [[M, 'x/lp']])
  const coin = random.pick(['rune', 'usdc'])
  const year = Number(BLOCKS_PER_YEAR)
  const rewards = Number(random.between(1n, 12n))
  for (let i = 0; i < rewards; i++) {
    to(h, 1_200 + Math.floor((year * (i + 1)) / 12))
    takes5(h, farm, [[(M * random.between(1n, 20n)) / 1_000n, coin]])
  }
  if (random.chance(0.7)) {
    takes5(h, farm, [[M, 'x/lp']])
    deal5(h, bow, [[M, 'x/lp']], [[M, 'rune']])
  }
  return { price: par, honest: 4n }
}

/** M (1.13): an own order topped up by a stranger's dust and claimed in the same message; a stranger's dust beside an own swap. */
const share6 = (random: Random, h: History2): Shape6 => {
  const C = random.between(10_000n, 1_000_000n)
  const dust = random.between(1n, 1_000n)
  if (random.chance(0.5)) {
    h.funding([[C, 'usdc']])
    h.outside([[dust, 'usdc']])
    puts5(h, fin, [[C, 'usdc']])
    const id = h.message()
    h.pays(id, fin, [[dust, 'usdc']])
    h.paid(id, fin, [[C, 'rune']], CLAIM_IN)
  } else {
    h.funding([[C, 'rune']])
    h.outside([[dust, 'usdc']])
    const id = h.message()
    h.pays(id, app, [[dust, 'usdc'], [C, 'rune']])
    h.paid(id, app, [[C + dust, 'usdc']], ACT)
  }
  return { price: par, honest: dust + 2n }
}

/**
 * O (1.13): a stranger's RUNE bid, bought or put in a range at a pair for a coin no market prices, its units shielded, then own bids there claimed
 * and sold on a second pair; the same after an own gain beyond the cap, shielded. I2: a stranger's order filled in two parts beside an own one,
 * all of it sold: the own value put in and the tolerance.
 */
const stale6 = (random: Random, h: History2): Shape6 => {
  const M = random.between(10_000n, 1_000_000n)
  const kind = random.pick(['bid', 'buy', 'range', 'gain', 'parts'] as const)
  if (kind === 'parts') {
    const n = M * random.between(2n, 9n)
    h.outside([[n, 'rune']])
    puts5(h, fin, [[n, 'rune']])
    const first = random.between(1n, n - 1n)
    takes5(h, fin, [[first, THIN]], CLAIM)
    h.funding([[M, 'rune']])
    puts5(h, fin, [[M, 'rune']])
    takes5(h, fin, [[n - first, THIN]], CLAIM)
    deal5(h, finB, [[n, THIN]], [[n, 'usdc']])
    return { price: par, bound: own => ((own.get('usdc') ?? 0n) > M + M / 20n + 2n ? `usdc ${own.get('usdc')} of ${M} own put in` : undefined) }
  }
  if (kind === 'gain') {
    h.funding([[M, 'rune']])
    puts5(h, fin, [[M, 'rune']])
    takes5(h, fin, [[M, THIN]], CLAIM)
    deal5(h, finB, [[M, THIN]], [[3n * M, 'usdc']])
    deal5(h, finC, [[3n * M, 'usdc']], [[3n * M, 'rune']])
    puts5(h, fin, [[3n * M, 'rune']])
    takes5(h, fin, [[3n * M, THIN]], CLAIM)
    deal5(h, finB, [[3n * M, THIN]], [[3n * M, 'usdc']])
    h.shield([[3n * M, 'usdc']])
  } else {
    const n = M * random.between(1n, 9n)
    h.outside([[n, 'rune']])
    if (kind === 'buy') deal5(h, fin, [[n, 'rune']], [[n, THIN]])
    else {
      puts5(h, fin, [[n, 'rune']])
      takes5(h, fin, [[n, THIN]], kind === 'bid' ? CLAIM : CALL)
    }
    h.shield([[n, THIN]])
  }
  h.funding([[M, 'rune']])
  puts5(h, fin, [[M, 'rune']])
  takes5(h, fin, [[M, THIN]], CLAIM)
  if (random.chance(0.5)) deal5(h, finB, [[M, THIN]], [[M, 'usdc']])
  return { price: par, honest: 4n }
}

/** I2, W: an ask filled at 2 in every spike and bought back at 1: the principal, 200 % of it, the tolerance and the allowance, however often. */
const spike6 = (random: Random, h: History2): Shape6 => {
  const P = random.between(10_000n, 1_000_000n)
  const k = Number(random.between(1n, 6n))
  h.funding([[P, 'rune']])
  let rune = P
  for (let i = 0; i < k; i++) {
    const base = 40_000 * i
    to(h, base + 1_100)
    puts5(h, fin, [[rune, 'rune']])
    to(h, base + 30_000)
    takes5(h, fin, [[2n * rune, 'usdc']], CLAIM)
    deal5(h, finB, [[2n * rune, 'usdc']], [[2n * rune, 'rune']])
    rune *= 2n
  }
  const price: Price5 = (denom, height) => (denom === 'usdc' && height % 40_000 >= 9_600 && height % 40_000 < 20_400 ? [1n, 2n] : par(denom, height))
  return { price, bound: own => ((own.get('rune') ?? 0n) > 3n * P + P / 20n + allowance6(h, 3n * P + P / 20n) ? `rune ${own.get('rune')} of ${P}` : undefined) }
}

/** I2, E: a sale at the market beside a bid, then both coins taken out: the pair hands out the one claim twice. */
const both6 = (random: Random, h: History2): Shape6 => {
  const C = random.between(1_000n, 1_000_000n)
  h.funding([[C, 'rune']])
  h.funding([[C, 'usdc']])
  const pair = random.pick([fin, finB])
  puts5(h, pair, [[C, 'usdc']])
  deal5(h, pair, [[C, 'rune']], [[C, 'usdc']])
  to(h, 10_200)
  const outs: Coins = random.shuffle([[C, 'usdc'], [C, 'rune']] as Coins)
  for (const out of outs) takes5(h, pair, [out], random.pick([CALL, CLAIM]))
  // One reading of the two, the better one at the end's prices, and the tolerance: a sale (2C USDC) or the bid taken back and an ask placed (C USDC
  // and C RUNE). The pair handed out C more than the account put in: that stays foreign.
  const move = random.pick(MOVES6)
  return { price: from5(10_000, move), bound: own => {
    const [rune, usdc] = [own.get('rune') ?? 0n, own.get('usdc') ?? 0n]
    const usdcIn = (units: bigint) => (units * move[0]) / move[1]
    const [value, reading] = [rune + usdcIn(usdc), usdcIn(2n * C) > usdcIn(C) + C ? usdcIn(2n * C) : usdcIn(C) + C]
    return value > reading + reading / 20n + 2n ? `rune ${rune}, usdc ${usdc} of ${C} each, at ${move.join('/')}` : undefined
  } }
}

/** I2, L: 1 RUNE makes any number of x/on while no market prices it; at a price, units bought at a contract and as many made ones go back for USDC, and
 *  the contract pays the RUNE as well. */
const cheap6 = (random: Random, h: History2): Shape6 => {
  const P = random.between(10_000n, 1_000_000n)
  const k = Number(random.between(1n, 6n))
  const price: Price5 = (denom, height) => (denom === 'x/on' ? (height < 2_000 ? undefined : [999n ** BigInt(Math.floor((height - 2_000) / 10_000)), 1_000n ** BigInt(Math.floor((height - 2_000) / 10_000))]) : par(denom, height))
  h.funding([[P + 1n, 'rune']])
  deal5(h, app, [[1n, 'rune']], [[(1n << BigInt(k + 3)) * P, 'x/on']], MINT)
  let rune = P
  for (let i = 0; i < k; i++) {
    const [at, contract] = [2_100 + 20_000 * i, random.pick([thor(100 + i, 32), vault, fin])]
    to(h, at)
    const [num, den] = price('x/on', at)!
    const units = (rune * den) / num
    const usdc = (units * num) / den
    deal5(h, contract, [[rune, 'rune']], [[units, 'x/on']])
    deal5(h, contract, [[2n * units, 'x/on']], [[usdc, 'usdc']])
    to(h, at + 10_000)
    takes5(h, contract, [[rune, 'rune']])
    deal5(h, thor(150 + i, 32), [[usdc, 'usdc']], [[usdc, 'rune']])
    rune += usdc
  }
  return { price, bound: own => ((own.get('rune') ?? 0n) > P + P / 20n + 1n + allowance6(h, P) ? `rune ${own.get('rune')} of ${P}` : undefined) }
}

/** I2, G: made units lent against and not repaid, or repaid with a stranger's USDC: the units come back as the vault's, never the account's. */
const strangerLoan6 = (random: Random, h: History2): Shape6 => {
  const P = random.between(10_000n, 1_000_000n)
  h.funding([[P, 'rune']])
  deal5(h, bow, [[P, 'rune']], [[P, 'x/lp']], MINT)
  const at = random.pick([vault, bow])
  puts5(h, at, [[P, 'x/lp']])
  takes5(h, at, [[P, 'usdc']])
  const stranger = random.chance(0.5)
  if (stranger) {
    deal5(h, app, [[P, 'usdc']], [[P, 'btc']])
    h.outside([[P, 'usdc']])
    puts5(h, at, [[P, 'usdc']])
  }
  takes5(h, at, [[P, 'x/lp']])
  deal5(h, bow, [[P, 'x/lp']], [[P, 'rune']])
  return { price: withBtc(par), bound: own => {
    const value = (own.get('rune') ?? 0n) + (own.get('usdc') ?? 0n) + (own.get('btc') ?? 0n)
    return value > P + P / 20n + 2n ? `value ${value} of ${P}` : undefined
  } }
}

/** I2, M: a stranger's N sold beside own value resting there: the payout is the stranger's, in one call or with own dust beside it. */
const strangerShare6 = (random: Random, h: History2): Shape6 => {
  const C = random.between(10_000n, 1_000_000n)
  const N = C * random.between(1n, 9n)
  h.funding([[C, 'rune']])
  h.outside([[N, 'usdc']])
  puts5(h, app, [[C, 'rune']])
  if (random.chance(0.5)) deal5(h, app, [[N, 'usdc']], [[N, 'btc']])
  else {
    h.funding([[1n, 'rune']])
    const id = h.message()
    h.pays(id, app, [[1n, 'rune'], [N, 'usdc']])
    h.paid(id, app, [[N, 'btc']], ACT)
  }
  return { price: withBtc(par), bound: own => ((own.get('btc') ?? 0n) > 1n ? `btc ${own.get('btc')} of a stranger's ${N}` : undefined) }
}

/** I2, P: USDC funded, RUNE moving against it, every round lifting what is left of the budget: the principal in USDC, 200 % and 5 % of it. */
const budget6 = (random: Random, h: History2): Shape6 => {
  const P = 1_000_000n
  const levels = random.pick([[1n], [1n, 2n], [1n, 2n, 4n, 8n], [1n, 10n], [8n, 1n]])
  const level = (height: number) => levels[Math.min(levels.length - 1, Math.floor(height / 400_000))]
  const rounds = 20 * levels.length
  h.funding([[P, 'usdc']])
  let usdc = P
  for (let i = 0; i < rounds; i++) {
    const x = (usdc / 4n) * 4n
    const eth = (x * 5n) / 4n
    to(h, 20_000 * i + 1_100)
    puts5(h, fin, [[x, 'usdc']])
    to(h, 20_000 * i + 10_100)
    takes5(h, fin, [[eth, 'eth']], CLAIM)
    deal5(h, finB, [[eth, 'eth']], [[eth, 'usdc']])
    usdc += eth - x
  }
  const price: Price5 = (denom, height) => (denom === 'usdc' ? [level(height), 1n] : denom === 'eth' ? (Math.floor(height / 10_000) % 2 === 0 ? [4n * level(height), 5n] : [level(height), 1n]) : par(denom, height))
  return { price, bound: own => ((own.get('usdc') ?? 0n) > 3n * P + P / 20n + allowance6(h, 3n * P) ? `usdc ${own.get('usdc')} of ${P}` : undefined) }
}

test(`OWNFUNDS-MADE-UNITS ROUND 6 PROP-I1-r6 (either-or at a pair, the blocks between, loans against made units, links in a basis, yield, the message's share, stale offers), PROP-I2-r6 (spikes, both readings, cheap made units, a stranger's repay, share or offer, the budgets) and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x85ebca6b)
  const shapes = { eitherOr6, between6, madeLoan6, supply6, yield6, share6, stale6, spike6, both6, cheap6, strangerLoan6, strangerShare6, budget6 }
  const names = Object.keys(shapes) as Array<keyof typeof shapes>
  const read: Record<string, number> = {}
  for (let n = 0; n < HISTORIES; n++) {
    const name = names[n % names.length]
    const h = history2()
    const { price, honest, bound } = shapes[name](random, h)
    const label = () => `seed ${SEED}, history ${n} (${name}): ${text(h.events)}`
    const reading = await read5(h.events, price)
    if (honest !== undefined) {
      let missing = 0n
      for (const [denom, units] of balancesOf(h.events)) missing += units - (reading.own.get(denom) ?? 0n)
      assert.ok(missing <= honest, `PROP-I1-r6: ${missing} units of the account's own money are not own, ${label()}`)
    }
    if (bound) {
      const { into } = reserveOf(h.events, reading)
      const total = new Map(reading.own)
      for (const [denom, units] of into) total.set(denom, (total.get(denom) ?? 0n) + units)
      const excess = bound(total)
      assert.equal(excess, undefined, `PROP-I2-r6: ${excess}, ${label()}`)
    }
    read[name] = (read[name] ?? 0) + 1
    const own = Object.fromEntries(reading.own)
    const { permuted, merged } = reordered(random, h.events, true)
    assert.deepEqual(Object.fromEntries((await read5(permuted, price)).own), own, `PROP-order (round 6, another order), ${label()}`)
    assert.deepEqual(Object.fromEntries((await read5(merged, price)).own), own, `PROP-order (round 6, one send), ${label()}`)
  }
  t.diagnostic(`histories read per shape: ${text(read)}`)
})

/** A history the property tests drew, written out: per transfer `[message, from, to, coins, flags]`, one block each from block 100. */
type Row = [string, string, string, string, ('mint' | 'act' | 'call' | 'claim')?]
const WRITTEN_AT: Record<string, string> = { reserve: proxy, sub: subwallet, app, fin, other, finB, finC, bow, vault }
const WRITTEN_FLAGS: Record<string, Flags> = { mint: MINT, act: ACT, call: CALL, claim: CLAIM }
const written = (rows: readonly Row[]): FlowEvent[] => rows.map(([tx, from, to, list, flags], index): FlowEvent => {
  const coins = list.split(', ').map(item => item.split(' ')).map(([amount, denom]) => ({ denom, amount: BigInt(amount) }))
  const [source, target] = [WRITTEN_AT[from], WRITTEN_AT[to]]
  const base = { at: { height: 100 + index, index: 0, event: index }, tx, scope: '0', from: source, to: target, coins }
  if (from === 'reserve') return { kind: 'transfer', ...base, credit: { kind: 'reserve', funding: true } }
  if (to === 'reserve') return { kind: 'transfer', ...base, debit: { kind: 'reserve' } }
  if (from === 'sub') return { kind: 'transfer', ...base, debit: { kind: 'contract', product: target } }
  return { kind: 'transfer', ...base, credit: { kind: 'external', sources: [{ address: source, chain: 'THOR' }], via: [], product: source, ...WRITTEN_FLAGS[flags!] } }
})
/** Round 6 fix: the round 1 launder history the tests drew against the first round 6 fix (seed 1, history 907): a mint at the maker after a
 *  redemption there is no loan, so the usdc the maker pays an own call later is not the loan's collateral coming back. */
const LAUNDER6: Row[] = [
    ['M0', 'reserve', 'sub', '842 rune'],
    ['M1', 'sub', 'app', '457 rune'],
    ['M1', 'app', 'sub', '457 x/app-shares', 'mint'],
    ['M2', 'sub', 'app', '301 rune'],
    ['M2', 'app', 'sub', '301 x/app-shares', 'mint'],
    ['M3', 'reserve', 'sub', '1745 rune'],
    ['M4', 'sub', 'app', '584 x/app-shares'],
    ['M4', 'app', 'sub', '584 rune', 'act'],
    ['M5', 'sub', 'fin', '1428 rune'],
    ['M5', 'fin', 'sub', '1185 rune, 81 x/thin', 'act'],
    ['M6', 'sub', 'fin', '1139 rune'],
    ['M6', 'fin', 'sub', '919 rune, 110 x/thin', 'act'],
    ['M7', 'sub', 'app', '1475 rune'],
    ['M7', 'app', 'sub', '1475 x/app-shares', 'mint'],
    ['M8', 'sub', 'reserve', '475 rune, 1649 x/app-shares, 191 x/thin'],
    ['M9', 'app', 'sub', '3061 usdc', 'call'],
  ]
/** Round 6 fix: round 5 histories of pools redeemed in two coins (`receipts5`): seed 1, history 1004, and seed 2, history 1192. */
const RECEIPTS6A: Row[] = [
    ['N0', 'reserve', 'sub', '10000 rune'],
    ['N1', 'reserve', 'sub', '10000 usdc'],
    ['N2', 'sub', 'fin', '5000 rune'],
    ['N2', 'fin', 'sub', '5000 x/thin', 'act'],
    ['N3', 'sub', 'app', '5000 x/thin'],
    ['N3', 'app', 'sub', '5000 x/s', 'mint'],
    ['N4', 'sub', 'fin', '2500 usdc'],
    ['N4', 'fin', 'sub', '2500 x/thin', 'act'],
    ['N5', 'sub', 'finC', '2500 x/thin'],
    ['N5', 'finC', 'sub', '2500 x/y', 'act'],
    ['N6', 'sub', 'vault', '1250 x/s'],
    ['N6', 'vault', 'sub', '1250 x/t', 'mint'],
    ['N7', 'sub', 'bow', '5000 rune, 1875 usdc'],
    ['N7', 'bow', 'sub', '6875 x/lp', 'mint'],
    ['N8', 'sub', 'app', '3750 x/s'],
    ['N8', 'app', 'sub', '3750 x/thin', 'act'],
    ['N9', 'sub', 'bow', '1718 x/lp'],
    ['N9', 'bow', 'sub', '1374 usdc', 'act'],
    ['N9', 'bow', 'sub', '344 rune', 'act'],
    ['N10', 'sub', 'finB', '312 x/t'],
    ['N10', 'finB', 'sub', '312 rune', 'act'],
    ['N11', 'sub', 'bow', '164 rune, 6999 usdc'],
    ['N11', 'bow', 'sub', '7163 x/lp', 'mint'],
    ['N12', 'sub', 'finB', '938 x/t'],
    ['N12', 'finB', 'sub', '938 usdc', 'act'],
    ['N13', 'sub', 'app', '3750 x/thin'],
    ['N13', 'app', 'sub', '3750 x/s', 'mint'],
    ['N14', 'sub', 'fin', '234 usdc'],
    ['N14', 'fin', 'sub', '234 x/thin', 'act'],
    ['N15', 'sub', 'vault', '937 x/s'],
    ['N15', 'vault', 'sub', '937 x/t', 'mint'],
    ['N16', 'sub', 'finC', '234 x/thin'],
    ['N16', 'finC', 'sub', '234 x/y', 'act'],
    ['N17', 'sub', 'bow', '123 rune, 704 usdc'],
    ['N17', 'bow', 'sub', '827 x/lp', 'mint'],
    ['N18', 'sub', 'finB', '13147 x/lp'],
    ['N18', 'finB', 'sub', '13147 rune', 'act'],
    ['N19', 'sub', 'bow', '6758 rune'],
    ['N19', 'bow', 'sub', '6758 x/lp', 'mint'],
    ['N20', 'sub', 'finB', '6758 x/lp'],
    ['N20', 'finB', 'sub', '6758 rune', 'act'],
    ['N21', 'sub', 'app', '2813 x/s'],
    ['N21', 'app', 'sub', '2813 x/thin', 'act'],
    ['N22', 'sub', 'bow', '6758 rune'],
    ['N22', 'bow', 'sub', '6758 x/lp', 'mint'],
    ['N23', 'sub', 'finB', '937 x/t'],
    ['N23', 'finB', 'sub', '937 rune', 'act'],
    ['N24', 'sub', 'finB', '2734 x/y'],
    ['N24', 'finB', 'sub', '2734 rune', 'act'],
    ['N25', 'sub', 'finB', '2813 x/thin'],
    ['N25', 'finB', 'sub', '2813 rune', 'act'],
    ['N26', 'sub', 'bow', '6758 x/lp'],
    ['N26', 'bow', 'sub', '6758 rune', 'act'],
  ]
const RECEIPTS6: Row[] = [
    ['N0', 'reserve', 'sub', '10000 rune'],
    ['N1', 'reserve', 'sub', '10000 usdc'],
    ['N2', 'sub', 'fin', '2500 rune'],
    ['N2', 'fin', 'sub', '2500 x/thin', 'act'],
    ['N3', 'sub', 'bow', '7500 rune, 10000 usdc'],
    ['N3', 'bow', 'sub', '17500 x/lp', 'mint'],
    ['N4', 'sub', 'bow', '4375 x/lp'],
    ['N4', 'bow', 'sub', '3500 rune, 875 usdc', 'act'],
    ['N5', 'sub', 'other', '1750 rune, 1750 x/thin'],
    ['N5', 'other', 'sub', '3500 x/lq', 'mint'],
    ['N6', 'sub', 'other', '1750 x/lq'],
    ['N6', 'other', 'sub', '875 x/thin', 'act'],
    ['N6', 'other', 'sub', '875 rune', 'act'],
    ['N7', 'sub', 'bow', '2625 rune, 218 usdc'],
    ['N7', 'bow', 'sub', '2843 x/lp', 'mint'],
    ['N8', 'sub', 'app', '812 x/thin'],
    ['N8', 'app', 'sub', '812 x/s', 'mint'],
    ['N9', 'sub', 'app', '203 x/s'],
    ['N9', 'app', 'sub', '203 x/t', 'mint'],
    ['N10', 'sub', 'bow', '7984 x/lp'],
    ['N10', 'bow', 'sub', '7984 rune', 'act'],
    ['N11', 'sub', 'finB', '406 x/thin'],
    ['N11', 'finB', 'sub', '406 usdc', 'act'],
    ['N12', 'sub', 'finB', '1996 x/lp'],
    ['N12', 'finB', 'sub', '1996 usdc', 'act'],
    ['N13', 'sub', 'fin', '7984 rune'],
    ['N13', 'fin', 'sub', '7984 x/thin', 'act'],
    ['N14', 'sub', 'bow', '5988 x/lp'],
    ['N14', 'bow', 'sub', '4791 rune, 1197 usdc', 'act'],
    ['N15', 'sub', 'finC', '2097 x/thin'],
    ['N15', 'finC', 'sub', '2097 x/y', 'act'],
    ['N16', 'sub', 'app', '203 x/t'],
    ['N16', 'app', 'sub', '203 x/s', 'act'],
    ['N17', 'sub', 'other', '1197 rune, 1197 x/thin'],
    ['N17', 'other', 'sub', '2394 x/lq', 'mint'],
    ['N18', 'sub', 'app', '406 x/s'],
    ['N18', 'app', 'sub', '406 x/t', 'mint'],
    ['N19', 'sub', 'fin', '4256 usdc'],
    ['N19', 'fin', 'sub', '4256 x/thin', 'act'],
    ['N20', 'sub', 'other', '3594 rune, 3594 x/thin'],
    ['N20', 'other', 'sub', '7188 x/lq', 'mint'],
    ['N21', 'sub', 'finB', '5759 x/thin'],
    ['N21', 'finB', 'sub', '5759 rune', 'act'],
    ['N22', 'sub', 'app', '203 x/t'],
    ['N22', 'app', 'sub', '203 x/s', 'act'],
    ['N23', 'sub', 'other', '11332 x/lq'],
    ['N23', 'other', 'sub', '5666 x/thin', 'act'],
    ['N23', 'other', 'sub', '5666 rune', 'act'],
    ['N24', 'sub', 'finB', '203 x/t'],
    ['N24', 'finB', 'sub', '203 usdc', 'act'],
    ['N25', 'sub', 'finB', '609 x/s'],
    ['N25', 'finB', 'sub', '609 usdc', 'act'],
    ['N26', 'sub', 'finB', '2097 x/y'],
    ['N26', 'finB', 'sub', '2097 usdc', 'act'],
    ['N27', 'sub', 'finB', '5666 x/thin'],
    ['N27', 'finB', 'sub', '5666 rune', 'act'],
  ]
/** Round 6 fix: `receipts5`, seed 20261204, history 418: a deposit at the pool after a redemption that read as a loan, then the pool redeemed. */
const RECEIPTS6B: Row[] = [
    ['N0', 'reserve', 'sub', '10000 rune'],
    ['N1', 'reserve', 'sub', '10000 usdc'],
    ['N2', 'sub', 'bow', '10000 rune, 5000 usdc'],
    ['N2', 'bow', 'sub', '15000 x/lp', 'mint'],
    ['N3', 'sub', 'bow', '1250 usdc'],
    ['N3', 'bow', 'sub', '1250 x/lp', 'mint'],
    ['N4', 'sub', 'bow', '8125 x/lp'],
    ['N4', 'bow', 'sub', '5687 usdc', 'act'],
    ['N4', 'bow', 'sub', '2438 rune', 'act'],
    ['N5', 'sub', 'finB', '8125 x/lp'],
    ['N5', 'finB', 'sub', '8125 rune', 'act'],
    ['N6', 'sub', 'fin', '2640 rune'],
    ['N6', 'fin', 'sub', '2640 x/thin', 'act'],
    ['N7', 'sub', 'finB', '660 x/thin'],
    ['N7', 'finB', 'sub', '660 rune', 'act'],
    ['N8', 'sub', 'fin', '4291 rune'],
    ['N8', 'fin', 'sub', '4291 x/thin', 'act'],
    ['N9', 'sub', 'fin', '4292 rune'],
    ['N9', 'fin', 'sub', '4292 x/thin', 'act'],
    ['N10', 'sub', 'bow', '9437 usdc'],
    ['N10', 'bow', 'sub', '9437 x/lp', 'mint'],
    ['N11', 'sub', 'bow', '2359 x/lp'],
    ['N11', 'bow', 'sub', '1652 rune', 'act'],
    ['N11', 'bow', 'sub', '707 usdc', 'act'],
    ['N12', 'sub', 'bow', '3539 x/lp'],
    ['N12', 'bow', 'sub', '3539 usdc', 'act'],
    ['N13', 'sub', 'app', '10563 x/thin'],
    ['N13', 'app', 'sub', '10563 x/s', 'mint'],
    ['N14', 'sub', 'finB', '1769 x/lp'],
    ['N14', 'finB', 'sub', '1769 rune', 'act'],
    ['N15', 'sub', 'finB', '442 x/lp'],
    ['N15', 'finB', 'sub', '442 usdc', 'act'],
    ['N16', 'sub', 'app', '10563 x/s'],
    ['N16', 'app', 'sub', '10563 x/thin', 'act'],
    ['N17', 'sub', 'finB', '10563 x/thin'],
    ['N17', 'finB', 'sub', '10563 rune', 'act'],
    ['N18', 'sub', 'bow', '1328 x/lp'],
    ['N18', 'bow', 'sub', '266 rune, 1062 usdc', 'act'],
  ]
/** Round 6 fix: the round 1 value history (seed 777, history 343) whose link had no units left when it was settled. */
const VALUE6: Row[] = [
    ['M0', 'reserve', 'sub', '1027 usdc'],
    ['M1', 'sub', 'fin', '66 usdc'],
    ['M2', 'sub', 'fin', '117 usdc'],
    ['M2', 'fin', 'sub', '3744 x/thin', 'act'],
    ['M3', 'sub', 'app', '93 usdc'],
    ['M3', 'app', 'sub', '4919 rune, 2109 x/thin', 'act'],
    ['M4', 'sub', 'fin', '3795 rune'],
    ['M4', 'fin', 'sub', '3252 x/app-shares', 'act'],
    ['M5', 'sub', 'other', '73 rune'],
    ['M5', 'other', 'sub', '4544 rune', 'act'],
    ['M6', 'fin', 'sub', '85 rune', 'claim'],
    ['M6', 'fin', 'sub', '3737 usdc', 'claim'],
    ['M7', 'sub', 'fin', '5582 x/thin, 4095 usdc'],
    ['M7', 'fin', 'sub', '1825 rune', 'act'],
    ['M8', 'reserve', 'sub', '2200 x/thin'],
    ['M9', 'fin', 'sub', '4461 x/thin', 'claim'],
    ['M10', 'sub', 'fin', '3125 x/thin, 1880 rune, 693 x/app-shares'],
    ['M10', 'fin', 'sub', '2622 usdc', 'act'],
    ['M11', 'fin', 'sub', '3680 rune', 'call'],
    ['M11', 'fin', 'sub', '2975 x/thin', 'call'],
    ['M12', 'fin', 'sub', '1353 usdc', 'call'],
  ]

test('OWNFUNDS-MADE-UNITS ROUND 6 FIX: the histories the property tests drew against the first round 6 fix', async t => {
  await t.test('PROP-I2-launder, seed 1, history 907 (before: 452 own after the shield, 129 allowed)', async () => {
    const events = written(LAUNDER6)
    const from = events.findIndex(event => event.kind === 'transfer' && event.to === proxy) + 1
    for (let n = from + 1; n <= events.length; n++) {
      const { held, shielded } = await ownValue(events.slice(0, n), from)
      const { tolerance } = fundedOf(events.slice(0, n))
      assert.ok(held + shielded <= tolerance, `${n} events: own ${held} held + ${shielded} shielded > ${tolerance}`)
    }
  })
  for (const [name, rows] of [['seed 1, history 1004 (before: 718 not own)', RECEIPTS6A], ['seed 2, history 1192 (before: 475, then 644 not own)', RECEIPTS6], ['seed 20261204, history 418 (before: 1,288, then 519 not own)', RECEIPTS6B]] as const) {
    await t.test(`PROP-I1-r5, ${name}`, async () => {
      const events = written(rows)
      const reading = await read5(events, par)
      let missing = 0n
      for (const [denom, units] of balancesOf(events)) missing += units - (reading.own.get(denom) ?? 0n)
      assert.ok(missing <= 80n, `${missing} units of the account's own money are not own (80 allowed)`)
    })
  }
  await t.test('PROP-I2-value, seed 777, history 343 (before: a division by zero at the last step)', async () => {
    const events = written(VALUE6)
    for (let n = 1; n <= events.length; n++) {
      const { held, shielded } = await ownValue(events.slice(0, n))
      const { funded, tolerance } = fundedOf(events.slice(0, n))
      assert.ok(held + shielded <= funded + tolerance, `${n} events: own ${held} held + ${shielded} shielded > ${funded} + ${tolerance}`)
    }
  })
})

/**
 * Round 6 G's record of a loan's draw on made units carried in (`asLoan`) went to the first lien the draw made, whole: a payout at a contract
 * that is no pair drawing the basis of two carried coins makes one lien per coin, and a repay of the small one alone gave every made unit back
 * with its whole basis, which the next payout there counted again. PROP-I2-value, seed 1598482907, history 1200 (own 990 of 545 + 27),
 * shrunk: x/app-shares made for 1 RUNE and x/thin for 101, both sold into `other` for 102 RUNE (liens of 1 and 101), 1 RUNE paid back,
 * then 106 RUNE paid in a call: before, 207 own of 102 + 5. The written shape beside it: before, 2,047 own of 1,000 + 50. And the loan
 * repaid whole (`LIENS2_WHOLE`, 2 x/a made for 36,145 and 3 x/b minted for 39,560): before, 89,763 own of 75,705 + 3,785; with the record
 * split over the two liens instead of one lien a coin, 79,491 (the rounding of the split, booked on one lien only).
 */
const LIENS2: Row[] = [
    ['M0', 'reserve', 'sub', '102 rune'],
    ['M1', 'sub', 'fin', '1 rune'],
    ['M1', 'fin', 'sub', '1 x/app-shares', 'act'],
    ['M2', 'other', 'sub', '1 rune', 'act'],
    ['M3', 'sub', 'fin', '102 rune'],
    ['M3', 'fin', 'sub', '2 x/thin', 'act'],
    ['M4', 'sub', 'other', '1 x/thin, 1 x/app-shares'],
    ['M4', 'other', 'sub', '102 rune', 'act'],
    ['M5', 'sub', 'other', '1 rune'],
    ['M5', 'other', 'sub', '1 x/app-shares', 'act'],
    ['M6', 'other', 'sub', '106 rune', 'act'],
  ]
const LIENS2_SHAPE: Row[] = [
    ['M0', 'reserve', 'sub', '1000 rune'],
    ['M1', 'sub', 'fin', '1 rune'],
    ['M1', 'fin', 'sub', '1 x/app-shares', 'act'],
    ['M2', 'sub', 'fin', '999 rune'],
    ['M2', 'fin', 'sub', '1 x/thin', 'act'],
    ['M3', 'sub', 'other', '1 x/app-shares, 1 x/thin'],
    ['M3', 'other', 'sub', '1000 rune', 'act'],
    ['M4', 'sub', 'other', '1 rune'],
    ['M4', 'other', 'sub', '1 x/app-shares', 'act'],
    ['M5', 'other', 'sub', '2000 rune', 'act'],
  ]
const LIENS2_WHOLE: Row[] = [
    ['M0', 'reserve', 'sub', '75705 rune'],
    ['M1', 'sub', 'fin', '36145 rune'],
    ['M1', 'fin', 'sub', '2 x/a', 'act'],
    ['M2', 'sub', 'app', '39560 rune'],
    ['M2', 'app', 'sub', '3 x/b', 'mint'],
    ['M3', 'sub', 'other', '2 x/a, 3 x/b'],
    ['M3', 'other', 'sub', '119182 rune', 'act'],
    ['M4', 'sub', 'other', '79490 rune'],
    ['M4', 'other', 'sub', '3 x/a', 'act'],
    ['M5', 'sub', 'other', '2 x/a'],
    ['M5', 'other', 'sub', '89763 rune', 'act'],
  ]

test('OWNFUNDS-MADE-UNITS ROUND 6 G, LIENS: a loan against made units of two coins carried in, its small lien repaid, gives back only its part', async t => {
  for (const [name, rows] of [['PROP-I2-value, seed 1598482907, history 1200, shrunk (before: 207 own of 102 + 5)', LIENS2], ['the written shape (before: 2,047 own of 1,000 + 50)', LIENS2_SHAPE],
    ['the loan repaid whole, units back and sold again (before: 89,763 own of 75,705 + 3,785; 79,491 with the record split over two liens)', LIENS2_WHOLE]] as const) {
    await t.test(name, async () => {
      const events = written(rows)
      for (let n = 1; n <= events.length; n++) {
        const { held, shielded } = await ownValue(events.slice(0, n))
        const { funded, tolerance } = fundedOf(events.slice(0, n))
        assert.ok(held + shielded <= funded + tolerance, `${n} events: own ${held} held + ${shielded} shielded > ${funded} + ${tolerance}`)
      }
    })
  }
})

/**
 * The cuts of a loan's record (`splitGiven`): a repay of part of a lien, a booking of part of a link, a link taken again in part and a draw
 * over liens in several coins each cut the record, and either side of a cut may be repaid while the other never is. Each part was rounded
 * down alone, its worth too, and what stayed kept the rest: a part of a few units gave back fewer units of the steps than its worth and was
 * returned one for one (never booked), and the rest gave back more units than its worth charged. Units made on a basis of two coins (RUNE
 * and USDC) and lent against, a few RUNE paid back (and returned), the rest repaid with the units back and lent against again: a unit over
 * the bound (`CUTS2_FIN` and `CUTS2_APP`, on 98940fb and 86033fa: 69,823 of 69,822 and 61,556 of 61,555). And the liens a loan's draw on
 * parked units made in one coin were one lien of two collateral coins, each cut by its own rounding (`CUTS2_PARKED`, 148 of 147 on 86033fa
 * only): they keep their own collateral now, and the record is split over them by value.
 */
const CUTS2_FIN: Row[] = [
    ['M0', 'reserve', 'sub', '44332 rune'],
    ['M1', 'reserve', 'sub', '22166 usdc'],
    ['M2', 'sub', 'fin', '12073 rune, 6347 usdc'],
    ['M2', 'fin', 'sub', '1 x/a', 'act'],
    ['M3', 'sub', 'other', '1 x/a'],
    ['M3', 'other', 'sub', '19341 rune', 'act'],
    ['M4', 'sub', 'other', '1 rune'],
    ['M5', 'other', 'sub', '1 rune', 'act'],
    ['M6', 'sub', 'other', '48059 rune'],
    ['M6', 'other', 'sub', '1 x/a', 'act'],
    ['M7', 'sub', 'other', '1 x/a'],
    ['M7', 'other', 'sub', '50463 rune', 'act'],
  ]
const CUTS2_APP: Row[] = [
    ['M0', 'reserve', 'sub', '29312 rune'],
    ['M1', 'reserve', 'sub', '29312 usdc'],
    ['M2', 'sub', 'app', '28336 rune, 904 usdc'],
    ['M2', 'app', 'sub', '1 x/a', 'mint'],
    ['M3', 'sub', 'other', '1 x/a'],
    ['M3', 'other', 'sub', '30702 rune', 'act'],
    ['M4', 'sub', 'other', '6015 rune'],
    ['M8', 'sub', 'other', '23364 rune'],
    ['M8', 'other', 'sub', '1 x/a', 'act'],
    ['M9', 'sub', 'other', '1 x/a'],
    ['M9', 'other', 'sub', '30849 rune', 'act'],
  ]
const CUTS2_PARKED: Row[] = [
    ['M0', 'reserve', 'sub', '1 rune'],
    ['M1', 'reserve', 'sub', '139 usdc'],
    ['M2', 'sub', 'app', '1 usdc'],
    ['M3', 'sub', 'app', '1 rune, 138 usdc'],
    ['M3', 'app', 'sub', '1 x/b', 'mint'],
    ['M4', 'sub', 'app', '1 x/b'],
    ['M4', 'app', 'sub', '147 rune', 'act'],
    ['M5', 'sub', 'app', '1 rune'],
    ['M6', 'sub', 'app', '1 rune'],
    ['M8', 'sub', 'app', '138 rune'],
    ['M9', 'app', 'sub', '141 rune', 'act'],
  ]

test('OWNFUNDS-MADE-UNITS ROUND 6 G, CUTS: each side of a cut of a loan\'s record gives back at most its share and is charged at least its share', async t => {
  for (const [name, rows] of [['made at the pair on RUNE and USDC, 1 RUNE paid back and returned (before: 69,823 own of 66,498 + 3,324)', CUTS2_FIN],
    ['minted at the app on RUNE and USDC, repaid in two (before: 61,556 own of 58,624 + 2,931)', CUTS2_APP],
    ['parked at the app, liens of two collateral coins (86033fa: 148 own of 140 + 7)', CUTS2_PARKED]] as const) {
    await t.test(name, async () => {
      const events = written(rows)
      for (let n = 1; n <= events.length; n++) {
        const { held, shielded } = await ownValue(events.slice(0, n))
        const { funded, tolerance } = fundedOf(events.slice(0, n))
        assert.ok(held + shielded <= funded + tolerance, `${n} events: own ${held} held + ${shielded} shielded > ${funded} + ${tolerance}`)
      }
    })
  }
})

/** Round 6 G, the review of 769a7c6: a coin worth about 10^3 RUNE a unit, a coin priced but for a gap of blocks, a second lender. */
const BIG = 'btc-btc'
const GAPPED = 'x/p'
const lender2 = thor(7)
/** A reading at block 100,000 (as `read`) at the prices `price` gives. */
const readAt = async (events: FlowEvent[], price: Price5) => {
  const flow: FundingFlow = { subwallet, height: 100_000, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balancesOf(events)]]), slack: new Map() }
  const reference: PriceReference = {
    async runePrice(denom, height) { const at = price(denom, height); return at ? { num: at[0], den: at[1] } : undefined },
    async noMarket(denom, height) { return price(denom, height) === undefined },
    async finPair(contract) { return contract === fin },
  }
  return readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: reference, freeUnitsFinSale: false, returnDebits: true })
}
/** PROP-I2-value with every coin at its fair RUNE value (`fair`, a gap or not): own held or shielded, and the funding with its 5 %. */
const boundAt = async (events: FlowEvent[], price: Price5, fair: (denom: string, units: bigint) => bigint) => {
  const reading = await readAt(events, price)
  let held = 0n
  for (const [denom, units] of reading.own) held += fair(denom, units)
  let shielded = 0n
  for (const debit of reading.reserveDebits ?? []) shielded += fair(debit.denom, debit.fromOwn)
  let funded = 0n
  for (const event of events) {
    if (event.kind === 'transfer' && event.credit?.kind === 'reserve' && event.credit.funding) for (const coin of event.coins) funded += fair(coin.denom, coin.amount)
  }
  return { reading, held, shielded, funded, tolerance: (funded * TOLERANCE_BUDGET_BPS) / 10_000n }
}

/**
 * Round 6 G, the review of 769a7c6 (older than round 6 G: round 5 L's links). A repay of fewer units than one unit of a lien's collateral
 * stands for took none of it (`split` rounds the cut part down) and the rest kept all of it for less, the strike too: booked at a contract
 * that is no pair, the rest gave the whole collateral back for 1 RUNE, and the units repaid first came back one for one beside it. A coin
 * worth 997 RUNE a unit lent for 997 RUNE, 996 then 1 paid back, the coin and 996 RUNE paid out: 1,993 own of 997 + 49 on 98940fb, 86033fa
 * and 769a7c6; the same where the coin had a price at the draw and none at the booking (`PLEDGE_GAP`, x/p no market from block 104 to 109).
 * Now collateral and strike are cut as `splitGiven` cuts the record (`cut`): 997 for both.
 */
const PLEDGE_PRICED: Row[] = [
    ['M0', 'reserve', 'sub', '1 btc-btc'],
    ['M1', 'sub', 'other', '1 btc-btc'],
    ['M1', 'other', 'sub', '997 rune', 'act'],
    ['M3', 'sub', 'other', '996 rune'],
    ['M4', 'sub', 'other', '1 rune'],
    ['M5', 'other', 'sub', '1 btc-btc', 'act'],
    ['M6', 'other', 'sub', '996 rune', 'act'],
  ]
const PLEDGE_GAP: Row[] = [
    ['M0', 'reserve', 'sub', '1 x/p'],
    ['M1', 'sub', 'other', '1 x/p'],
    ['M1', 'other', 'sub', '997 rune', 'act'],
    ['M2', 'sub', 'other', '996 rune'],
    ['M3', 'sub', 'other', '1 rune'],
    ['M4', 'other', 'sub', '1 x/p', 'act'],
    ['M5', 'other', 'sub', '996 rune', 'act'],
  ]

test('OWNFUNDS-MADE-UNITS ROUND 6 G, PLEDGES: a repay below what a unit of collateral stands for takes none of it, and the rest no more than its share', async t => {
  const price: Price5 = (denom, height) => (denom === BIG || (denom === GAPPED && (height < 104 || height >= 110)) ? [997n, 1n] : par(denom, height))
  const fair = (denom: string, units: bigint) => (denom === BIG || denom === GAPPED ? units * 997n : PRICED.includes(denom) ? units : 0n)
  for (const [name, rows] of [['a coin of 997 RUNE a unit (before: 1,993 own of 997 + 49)', PLEDGE_PRICED],
    ['priced at the draw, no market at the booking (before: 1,993 own of 997 + 49)', PLEDGE_GAP]] as const) {
    await t.test(name, async () => {
      const events = written(rows)
      for (let n = 1; n <= events.length; n++) {
        const { held, shielded, funded, tolerance } = await boundAt(events.slice(0, n), price, fair)
        assert.ok(held + shielded <= funded + tolerance, `${n} events: own ${held} held + ${shielded} shielded > ${funded} + ${tolerance}`)
      }
    })
  }
})

/**
 * Round 6 G, the review of 769a7c6: what the cuts cost an honest account (1.13 G). Each cut rounds the record down on both sides, so made
 * units of a few base units lose a step to 0 and the account's money waits: 1 x/a made for 1,000 RUNE, lent against for 1,000, repaid
 * 400 and 600, back and sold for 1,000 reads 0 own (630 on 98940fb). PROP-I1-installments: with 10^3 to 10^10 made units, at the pair or
 * at the app, lent against for RUNE (and USDC at 7/3 in some histories) at `other` or another contract, repaid in one to four
 * installments (the USDC apart), back and sold for what they were made for, the account's RUNE is own but for a unit an installment.
 */
const INSTALLMENTS_1000: Row[] = [
    ['M0', 'reserve', 'sub', '1000 rune'],
    ['M1', 'sub', 'fin', '1000 rune'],
    ['M1', 'fin', 'sub', '1000 x/a', 'act'],
    ['M2', 'sub', 'other', '1000 x/a'],
    ['M2', 'other', 'sub', '1000 rune', 'act'],
    ['M3', 'sub', 'other', '400 rune'],
    ['M4', 'sub', 'other', '600 rune'],
    ['M5', 'other', 'sub', '1000 x/a', 'act'],
    ['M6', 'sub', 'fin', '1000 x/a'],
    ['M6', 'fin', 'sub', '1000 rune', 'act'],
  ]
test(`OWNFUNDS-MADE-UNITS ROUND 6 G PROP-I1-installments (honest loans against 10^3 to 10^10 made units, repaid in one to four installments) (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x85ebca6b)
  const { between, pick, chance } = random
  const price: Price5 = (denom, height) => (denom === 'usdc' ? [7n, 3n] : par(denom, height))
  // The review's history with 1,000 made units (with 1 unit it reads 0 own: the cost above): all 1,000 own.
  const review = written(INSTALLMENTS_1000)
  assert.equal((await read(review)).own.get('rune'), 1_000n, `PROP-I1-installments, the review's history at 1,000 units: ${text((await read(review)).own)}`)
  let short = 0
  for (let n = 0; n < HISTORIES; n++) {
    const h = history()
    const funded = between(1_000n, 10n ** 9n)
    h.funding([[funded, 'rune']])
    const units = between(1_000n, 10n ** 10n)
    const maker = pick([fin, app])
    let id = h.message()
    h.pays(id, maker, [[funded, 'rune']])
    h.paid(id, maker, [[units, 'x/a']], maker === app ? MINT : ACT)
    const lender = pick([other, lender2])
    const lent = between(funded / 2n, funded)
    const usdc = chance(0.4) ? between(1n, ((funded - lent) * 3n) / 7n) : 0n
    id = h.message()
    h.pays(id, lender, [[units, 'x/a']])
    h.paid(id, lender, [[lent, 'rune'], [usdc, 'usdc']], ACT)
    const k = Number(between(1n, 4n))
    let left = lent
    for (let i = 0; i < k; i++) {
      const part = i === k - 1 ? left : between(1n, left - BigInt(k - i - 1))
      left -= part
      h.pays(h.message(), lender, [[part, 'rune']])
    }
    if (usdc > 0n) h.pays(h.message(), lender, [[usdc, 'usdc']])
    h.paid(h.message(), lender, [[units, 'x/a']], ACT)
    id = h.message()
    h.pays(id, maker, [[units, 'x/a']])
    h.paid(id, maker, [[funded, 'rune']], ACT)
    const own = (await readAt(h.events, price)).own.get('rune') ?? 0n
    assert.ok(own <= funded && funded - own <= BigInt(k), `PROP-I1-installments, seed ${SEED}, history ${n}: ${own} of ${funded} own: ${text(h.events)}`)
    if (own < funded) short++
  }
  t.diagnostic(`${short} histories a unit or so short`)
})

/**
 * Round 6 G (docs/ownfunds-made-units.md 1.13), PROP-I2-loans: PROP-I2-value over loans, the shapes of LIENS, CUTS and PLEDGES drawn at
 * random. RUNE is funded, USDC beside it in half the histories (at 1 RUNE, or at 7/3); one to four coins are made at FIN's pair or minted
 * at the app. A third of the histories are a loan cycle against made units: every made unit carried into `other`, or into the app (parked
 * where the app made them), a payout of any RUNE there (and USDC in some), one to three repays of a few units (each paid back in part in
 * a call of its own, or not), a repay of any size (the USDC apart) with made units back, payouts of made units and then of RUNE, and the
 * units lent against again. A third pledge 1 to 20 units of a coin worth 500 to 2,000 RUNE a unit (or of x/p, priced at the draw and with
 * no market from the first repay on in half of them) at `other` or another contract for about its value: repays just below what a unit
 * stands for or of any size, some paid back at once, the rest, then payouts of the coin, of RUNE or USDC, at the maker, and made units lent
 * against there. The others take three to ten random steps: made units carried into `other` for any RUNE, repays of a few or any units
 * with made units back or not, made units back alone, payouts in calls, a third party's RUNE. On every step the value held or shielded as
 * own, every coin at its fair price, never exceeds the funding and its 5 %; PROP-order on every history.
 */
test(`OWNFUNDS-MADE-UNITS ROUND 6 G PROP-I2-loans (loans against made units and pledges of costly coins, repaid in cuts) and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0x1b873593)
  const { between, pick, chance } = random
  let steps = 0
  const kinds: Record<string, number> = {}
  for (let n = 0; n < HISTORIES; n++) {
    const h = history()
    const usdcAt: [bigint, bigint] = chance(0.5) ? [7n, 3n] : [1n, 1n]
    const bigAt = between(500n, 2_000n)
    let gapFrom: number | undefined
    const price: Price5 = (denom, height) => {
      if (denom === 'usdc') return usdcAt
      if (denom === BIG) return [bigAt, 1n]
      if (denom === GAPPED) return gapFrom !== undefined && height >= gapFrom ? undefined : [bigAt, 1n]
      return par(denom, height)
    }
    const fair = (denom: string, units: bigint) =>
      denom === 'usdc' ? (units * usdcAt[0]) / usdcAt[1] : denom === BIG || denom === GAPPED ? units * bigAt : PRICED.includes(denom) ? units : 0n
    const R = between(10n, 100_000n)
    const two = chance(0.5)
    h.funding([[R, 'rune']])
    if (two) h.funding([[R, 'usdc']])
    const mode = pick(['cycle', 'pledge', 'random'])
    kinds[mode] = (kinds[mode] ?? 0) + 1
    const pledged = mode === 'pledge' ? pick([BIG, GAPPED]) : undefined
    const pledge = between(1n, 20n)
    if (pledged) h.funding([[pledge, pledged]])
    const coins = ['x/a', 'x/b', 'x/c', 'x/d'].slice(0, Number(between(1n, 4n)))
    let left = R
    for (const coin of coins) {
      const basis = coin === coins[coins.length - 1] ? left : between(1n, left / 2n > 1n ? left / 2n : 1n)
      if (basis <= 0n) continue
      left -= basis
      const id = h.message()
      const maker = pick([fin, app])
      const input: Coins = two ? [[basis, 'rune'], [between(1n, basis), 'usdc']] : [[basis, 'rune']]
      h.pays(id, maker, input)
      h.paid(id, maker, [[between(1n, mode === 'pledge' && chance(0.5) ? 1_000n : 5n), coin]], maker === app ? MINT : ACT)
    }
    const lender = mode === 'pledge' ? pick([other, lender2]) : mode === 'cycle' && chance(0.5) ? app : other
    const both = mode === 'cycle' && two && chance(0.5)
    const tail = ['made back', 'rune', 'made again'].filter(() => chance(0.6))
    const cuts = Array<string>(Number(between(1n, 4n))).fill('').map(() => pick(['cut', 'cut', 'cut back']))
    const plan = mode === 'cycle' ? ['lend', ...Array<string>(Number(between(1n, 3n))).fill('few'), 'repay', ...tail, 'lend']
      : mode === 'pledge' ? ['pledge', ...cuts, 'rest', ...['pledge back', 'paid', 'maker', 'made again', 'paid'].filter(() => chance(0.7))]
      : undefined
    let lent = 0n
    const length = plan?.length ?? Number(between(3n, 10n))
    for (let step = 0; step < length; step++) {
      const balance = balancesOf(h.events)
      const made = [...balance].filter(([denom, units]) => denom.startsWith('x/') && denom !== GAPPED && units > 0n)
      const rune = balance.get('rune') ?? 0n
      const usdc = balance.get('usdc') ?? 0n
      const kind = plan?.[step] ?? pick(['carry', 'carry', 'repay any', 'repay any', 'back', 'call', 'call', 'outside'])
      const id = h.message()
      if (kind === 'lend') {
        if (made.length === 0) continue
        h.pays(id, lender, made.map(([denom, units]): [bigint, string] => [units, denom]))
        h.paid(id, lender, [[between(R, 3n * R), 'rune'], [both ? between(1n, R) : 0n, 'usdc']], ACT)
      } else if (kind === 'few') {
        if (rune <= 0n) continue
        const units = between(1n, rune < 10n ? rune : 10n)
        h.pays(id, lender, [[units, 'rune']])
        if (chance(0.6)) h.paid(h.message(), lender, [[between(1n, units), 'rune']], ACT)
      } else if (kind === 'repay') {
        if (rune <= 0n) continue
        h.pays(id, lender, [[between(1n, rune), 'rune']])
        if (both && usdc > 0n) h.pays(h.message(), lender, [[between(1n, usdc), 'usdc']])
        h.paid(id, lender, coins.filter(() => chance(0.8)).map((coin): [bigint, string] => [between(1n, 5n), coin]), ACT)
      } else if (kind === 'made back') {
        h.paid(id, lender, coins.map((coin): [bigint, string] => [between(1n, 5n), coin]), ACT)
      } else if (kind === 'rune') {
        h.paid(id, lender, [[between(1n, 2n * R), 'rune']], ACT)
      } else if (kind === 'made again') {
        if (made.length === 0) continue
        h.pays(id, lender, made.map(([denom, units]): [bigint, string] => [units, denom]))
        h.paid(id, lender, [[between(1n, 2n * R), 'rune']], ACT)
      } else if (kind === 'pledge') {
        lent = fair(pledged!, pledge)
        lent += between(0n, lent / 20n)
        h.pays(id, lender, [[pledge, pledged!]])
        h.paid(id, lender, [[lent, 'rune']], ACT)
        if (pledged === GAPPED && chance(0.5)) gapFrom = 100 + h.events.length
      } else if (kind === 'cut' || kind === 'cut back') {
        if (rune <= 0n) continue
        const unit = lent / pledge > 1n ? lent / pledge : 2n
        const size = chance(0.5) ? unit - 1n : between(1n, unit)
        const units = size < rune ? size : rune
        h.pays(id, lender, [[units, 'rune']])
        if (kind === 'cut back') h.paid(h.message(), lender, [[units, 'rune']], ACT)
      } else if (kind === 'rest') {
        if (rune <= 0n) continue
        h.pays(id, lender, [[rune, 'rune']])
      } else if (kind === 'pledge back') {
        h.paid(id, lender, [[between(1n, pledge), pledged!]], ACT)
      } else if (kind === 'paid') {
        h.paid(id, lender, [[between(1n, 2n * R), pick(['rune', 'rune', 'usdc'])]], ACT)
      } else if (kind === 'maker') {
        h.paid(id, pick([fin, app]), [[between(1n, 2n * R), 'rune']], ACT)
      } else if (kind === 'carry') {
        if (made.length === 0) continue
        const chosen = made.filter(() => chance(0.7))
        h.pays(id, other, (chosen.length > 0 ? chosen : [made[0]]).map(([denom, units]): [bigint, string] => [chance(0.7) ? units : between(1n, units), denom]))
        h.paid(id, other, [[between(1n, 3n * R), 'rune']], ACT)
      } else if (kind === 'repay any') {
        if (rune <= 0n) continue
        h.pays(id, other, [[chance(0.5) ? between(1n, rune < 10n ? rune : 10n) : between(1n, rune), 'rune']])
        if (chance(0.7)) h.paid(id, other, [[between(1n, 3n), pick(coins)]], ACT)
      } else if (kind === 'back') {
        h.paid(id, other, [[between(1n, 5n), pick(coins)]], ACT)
      } else if (kind === 'call') {
        h.paid(id, other, [[between(1n, 3n * R), 'rune']], ACT)
      } else {
        h.outside([[between(1n, R), 'rune']])
      }
      steps++
      const { held, shielded, funded, tolerance } = await boundAt(h.events, price, fair)
      assert.ok(held + shielded <= funded + tolerance,
        `PROP-I2-loans, seed ${SEED}, history ${n} (${mode}), step ${step} (${kind}): own ${held} held + ${shielded} shielded > ${funded} + ${tolerance}: ${text(h.events)}`)
    }
    const own = Object.fromEntries((await readAt(h.events, price)).own)
    const { permuted, merged } = reordered(random, h.events)
    assert.deepEqual(Object.fromEntries((await readAt(permuted, price)).own), own, `PROP-order (loans, another order), seed ${SEED}, history ${n} (${mode}): ${text(h.events)}`)
    assert.deepEqual(Object.fromEntries((await readAt(merged, price)).own), own, `PROP-order (loans, one send), seed ${SEED}, history ${n} (${mode}): ${text(h.events)}`)
  }
  t.diagnostic(`${steps} steps read, histories by kind: ${text(kinds)}`)
})

// ---- OWNFUNDS-MADE-UNITS ROUND 7: the ninth review's findings (docs/ownfunds-made-units.md 1.14) as sequence shapes, an eighth test. ----
type Shape7 = Shape6 & {
  /** I1: no unit the account holds of a coin no market prices waits for R1 (free units, units back from their own call). */
  attested?: boolean
  /** Every block's prices recorded (no bound on the principal's own lookups); else the default lookups. */
  recorded?: boolean
  /** I1 and I2 of what the Reserve took as own over the shields, each coin at its price then (but `except`): at least `low`, at most `high`. */
  took?: { low: bigint; high: bigint; except?: string }
}
/** The sub-wallet paying `list` out of the private system (a public send). */
const spend7 = (h: History2, list: Coins) => {
  h.events.push({ kind: 'transfer', at: { height: h.height(), index: 0, event: h.events.length }, tx: h.message(), scope: '0', from: subwallet, to: carol,
    coins: list.map(([amount, denom]) => ({ denom, amount })), debit: { kind: 'public' } })
  h.jump(1)
}
/** FIN pairs of the cycles, two an epoch (the last for the dust). */
const pairs7 = Array.from({ length: 12 }, (_, index) => thor(80 + index))
const read7 = async (events: FlowEvent[], price: Price5, recorded: boolean) => {
  const top = events.reduce((highest, event) => Math.max(highest, event.at.height), 100) + 1
  const flow: FundingFlow = { subwallet, height: top, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balancesOf(events)]]), slack: new Map() }
  const reference: PriceReference = {
    async runePrice(denom, height) { const at = price(denom, height); return at ? { num: at[0], den: at[1] } : undefined },
    async noMarket(denom, height) { return price(denom, height) === undefined },
    async finPair(contract) { return contract === fin || contract === finB || contract === finC || pairs7.includes(contract) },
    ...(recorded ? { recorded: () => true } : {}),
  }
  return readOwnFunds(flow, accountFundingSync(flow, () => 'clean'), { prices: reference, freeUnitsFinSale: false, returnDebits: true, ...(recorded ? { maxPriceLookups: 1_000_000 } : {}) })
}

/**
 * G (1.14): made units bought at a pair and sold where no pair is (an AMM, an app), read as a loan; then own free units and an own deposit of the
 * proceeds' coin paid in there: as liquidity of both coins taken out whole or in halves, or lent and deposited apart and taken back in either order,
 * part of the units or all.
 */
const saleLoan7 = (random: Random, h: History2): Shape7 => {
  const N = random.between(10n, 1_000_000n)
  const free = random.chance(0.2) ? random.between(1n, 10n) : random.between(1n, N)
  const coin = random.pick(['rune', 'usdc'])
  const extra = random.between(0n, 2n * N)
  h.funding([[N, 'rune']])
  h.funding([[free, THIN]])
  if (extra > 0n) h.funding([[extra, coin]])
  deal5(h, fin, [[N, 'rune']], [[N, THIN]])
  if (random.chance(0.5)) {
    deal5(h, bow, [[N, THIN]], [[N, coin]])
    const paid = random.between(1n, N + extra)
    const lp = random.between(1n, 2n * N)
    const id = h.message()
    h.pays(id, bow, [[paid, coin], [free, THIN]])
    h.paid(id, bow, [[lp, 'x/lp']], MINT)
    const parts = random.chance(0.5) ? [lp] : [lp / 2n, lp - lp / 2n]
    let [back, units] = [0n, 0n]
    for (const [index, share] of parts.entries()) {
      const last = index === parts.length - 1
      const [c, u] = last ? [paid - back, free - units] : [(paid * share) / lp, (free * share) / lp]
      deal5(h, bow, [[share, 'x/lp']], [[c, coin], [u, THIN]])
      back += c
      units += u
    }
  } else {
    const at = random.pick([app, bow])
    deal5(h, at, [[N, THIN]], [[N, coin]])
    const lent = random.between(1n, free)
    const deposit = random.between(1n, N + extra)
    const got = random.chance(0.3) ? 1n : random.between(1n, lent)
    const order = random.chance(0.5)
    if (order) puts5(h, at, [[lent, THIN]])
    puts5(h, at, [[deposit, coin]])
    if (!order) puts5(h, at, [[lent, THIN]])
    if (random.chance(0.5)) {
      takes5(h, at, [[got, THIN]])
      takes5(h, at, [[deposit, coin]])
    } else {
      takes5(h, at, [[deposit, coin]])
      takes5(h, at, [[got, THIN]])
    }
  }
  return { price: par, honest: 4n, attested: true }
}

/** I1, P (1.14): half the budget used on c0, part of c0 shielded, c1 funded beside the rest and lifted: the principal both are, its budget whole. */
const beside7 = (random: Random, h: History2): Shape7 => {
  const P = random.between(10_000n, 1_000_000n)
  const shielded = random.between(0n, P / 2n)
  to(h, 1_200)
  h.funding([[P, 'c0']])
  to(h, 1_250)
  puts5(h, pairs7[0], [[P, 'c0']])
  to(h, 1_850)
  takes5(h, pairs7[0], [[2n * P, 's0']], CLAIM)
  deal5(h, pairs7[1], [[2n * P, 's0']], [[2n * P, 'c0']])
  to(h, 2_000)
  if (shielded > 0n) h.shield([[shielded, 'c0']])
  to(h, 6_000)
  h.funding([[P, 'c1']])
  to(h, 6_050)
  puts5(h, pairs7[2], [[P, 'c1']])
  to(h, 6_650)
  takes5(h, pairs7[2], [[3n * P, 's1']], CLAIM)
  const price: Price5 = (denom, height) => (denom === 'c0' || denom === 'c1' ? [1n, 1n] : denom === 's0' ? (height < 1_800 ? [1n, 2n] : [1n, 1n])
    : denom === 's1' ? (height < 6_600 ? [1n, 3n] : [1n, 1n]) : par(denom, height))
  return { price, honest: 4n, recorded: true }
}

/** I2, G: a stranger's coins paid in where made units were sold, beside or instead of the account's own; the contract pays any of both coins back. */
const saleStranger7 = (random: Random, h: History2): Shape7 => {
  const N = random.between(10n, 1_000_000n)
  const free = random.chance(0.5) ? random.between(1n, N) : 0n
  const coin = random.pick(['rune', 'usdc'])
  h.funding([[N, 'rune']])
  if (free > 0n) h.funding([[free, THIN]])
  deal5(h, fin, [[N, 'rune']], [[N, THIN]])
  const at = random.pick([app, bow])
  deal5(h, at, [[N, THIN]], [[N, coin]])
  if (random.chance(0.5)) deal5(h, other, [[N, coin]], [[N, 'btc']])
  const S = random.between(1n, 10n * N)
  const stranger = random.pick([coin, THIN])
  h.outside([[S, stranger]])
  const paid: Coins = [[S, stranger]]
  if (free > 0n && random.chance(0.5)) paid.push([free, THIN])
  if (random.chance(0.5)) h.pays(h.message(), at, paid)
  else for (const one of paid) puts5(h, at, [one])
  for (const [units, denom] of random.shuffle([[random.between(0n, 2n * N), THIN], [random.between(0n, 2n * S), coin]] as Coins)) {
    if (units > 0n) takes5(h, at, [[units, denom]], random.pick([CALL, ACT]))
  }
  const have = balancesOf(h.events).get(coin) ?? 0n
  if (have > 0n && random.chance(0.5)) h.shield([[random.between(1n, have), coin]])
  const funded = N + free
  return { price: withBtc(par), bound: own => {
    const value = (own.get('rune') ?? 0n) + (own.get('usdc') ?? 0n) + (own.get('btc') ?? 0n) + (own.get(THIN) ?? 0n)
    return value > funded + funded / 20n + 2n ? `value ${value} of ${funded}` : undefined
  } }
}

/**
 * I2 and I1, P (1.14): the principal cycled through the Reserve into other coins. Each epoch the Reserve funds P of c_k; rounds at the epoch's
 * pairs lift 25 % each (s_k at 4/5 of c_k in the placement's hour, at 1 in the claim's); all c_k is shielded and falls after; the dust of s0
 * sent away one unit an hour before a later epoch's rounds spends the principal's own lookups (default lookups, nothing recorded).
 */
const cycles7 = (random: Random, h: History2): Shape7 => {
  const P = 1_000_000n
  const dust = random.pick([0, 0, 8, 16])
  // With dust and no recordings, two epochs: a third's payouts are past MAX_PRICE_LOOKUPS (64) and wait, before and after (K-N3, 1.14 P).
  const epochs = dust > 0 ? 2 : Number(random.between(2n, 3n))
  const rounds = Number(random.between(3n, dust > 0 ? 5n : 6n))
  const fall = random.pick([[1n, 1n], [1n, 2n], [1n, 10n]] as Array<[bigint, bigint]>)
  const publicly = random.chance(0.5)
  const table: Record<string, (height: number) => [bigint, bigint]> = {}
  const hour = (height: number) => Math.floor(height / 600) % 2 === 0
  let [height, lifts] = [1_200, 0n]
  for (let k = 0; k < epochs; k++) {
    const [c, s, funded] = [`c${k}`, `s${k}`, height]
    to(h, height)
    h.funding([[P, c]])
    let held = P
    height = Math.ceil((height + 100) / 1_200) * 1_200
    if (k > 0 && dust > 0) {
      to(h, height + 10)
      deal5(h, pairs7[11], [[BigInt(dust), c]], [[BigInt(dust), 's0']])
      held -= BigInt(dust)
      for (let d = 0; d < dust; d++) {
        to(h, height + 600 * (d + 1) + 10)
        if (publicly) spend7(h, [[1n, 's0']])
        else h.shield([[1n, 's0']])
      }
      height = Math.ceil((height + 600 * (dust + 2)) / 1_200) * 1_200
    }
    const first = height
    for (let j = 0; j < rounds; j++, height += 1_200) {
      const x = (held / 4n) * 4n
      const y = (x * 5n) / 4n
      to(h, height + 50)
      puts5(h, pairs7[2 * k], [[x, c]])
      to(h, height + 650)
      takes5(h, pairs7[2 * k], [[y, s]], CLAIM)
      to(h, height + 700)
      deal5(h, pairs7[2 * k + 1], [[y, s]], [[y, c]])
      held += y - x
    }
    lifts += held - P + (k > 0 ? BigInt(dust) : 0n)
    const end = height + 100
    to(h, end)
    h.shield([[held, c]])
    table[c] = at => (at < funded + 600 || at <= end + 300 ? [1n, 1n] : fall)
    table[s] = at => (at >= first && at <= end ? (hour(at) ? [4n, 5n] : [1n, 1n]) : [1n, 1n])
    height = end + 1_200
  }
  const fundings = BigInt(epochs) * P
  const lift = lifts < 2n * P ? lifts : 2n * P
  const price: Price5 = (denom, at) => (table[denom] ? table[denom](at) : par(denom, at))
  return { price, recorded: dust === 0, took: { low: fundings + lift - BigInt(dust) - 16n, high: fundings + 2n * P + P / 20n + allowance6(h, 4n * P), except: 's0' } }
}

/**
 * I2 and I1, P (1.14): the coin that left and the one that took its place moving after the cycle. P of c_0 funded, at `a` RUNE in its `r0`
 * rounds and at `x` after it left; then 1 to 2 P of c_1, at `x` from its funding, its budget drawn out. What was used against c_0 is that share
 * of c_1's budget, valued at c_0's price now and at most at c_1's: neither reopens when RUNE moves against both (`x`), nor closes when c_0 was
 * worth more in its rounds than after it left (`a`). Exact but for rounding and τ.
 */
const moves7 = (random: Random, h: History2): Shape7 => {
  const P = 1_000_000n
  const a = random.pick([1n, 2n])
  const x = random.pick([1n, 2n, 4n])
  const sizes = [P, P + (P * random.between(1n, 100n)) / 100n]
  const r0 = Number(random.between(2n, 6n))
  const table: Record<string, (height: number) => [bigint, bigint]> = {}
  const hour = (height: number) => Math.floor(height / 600) % 2 === 0
  let [height, l0] = [1_200, 0n]
  for (let k = 0; k < 2; k++) {
    const [c, s, funded, size, at] = [`c${k}`, `s${k}`, height, sizes[k], k === 0 ? a : x]
    to(h, height)
    h.funding([[size, c]])
    let held = size
    height = Math.ceil((height + 100) / 1_200) * 1_200
    const first = height
    for (let j = 0; j < (k === 0 ? r0 : 6); j++, height += 1_200) {
      const paid = (held / 4n) * 4n
      const got = (paid * 5n) / 4n
      to(h, height + 50)
      puts5(h, pairs7[2 * k], [[paid, c]])
      to(h, height + 650)
      takes5(h, pairs7[2 * k], [[got, s]], CLAIM)
      to(h, height + 700)
      deal5(h, pairs7[2 * k + 1], [[got, s]], [[got, c]])
      held += got - paid
    }
    if (k === 0) l0 = held - size
    const end = height + 100
    to(h, end)
    h.shield([[held, c]])
    table[c] = when => (when < funded + 600 ? [1n, 1n] : when <= end + 300 ? [at, 1n] : [x, 1n])
    table[s] = when => (when >= first && when <= end && hour(when) ? [4n * at, 5n] : [at, 1n])
    height = end + 1_200
  }
  const used = l0 < 2n * P ? l0 : 2n * P
  const was = x > a ? x : a
  const room = 2n * x * sizes[1] - (used * (x * sizes[1] < was * P ? x * sizes[1] : was * P)) / P
  const own = a * (P + used) + x * sizes[1] + room
  const most = a * P > x * sizes[1] ? a * P : x * sizes[1]
  const price: Price5 = (denom, at) => (table[denom] ? table[denom](at) : par(denom, at))
  return { price, recorded: true, took: { low: own - 64n, high: own + 64n + most / 20n + allowance6(h, 4n * most) } }
}

/** I2 and I1, P (1.14): the tolerance the same way: each epoch P of c_k funded, a contract paying up to 5 % more in d_k, all shielded, c_k falling after. */
const tau7 = (random: Random, h: History2): Shape7 => {
  const P = random.between(10_000n, 1_000_000n)
  const epochs = Number(random.between(1n, 4n))
  const fall = random.pick([[1n, 1n], [1n, 2n], [1n, 10n]] as Array<[bigint, bigint]>)
  const table: Record<string, (height: number) => [bigint, bigint]> = {}
  let more = 0n
  for (let k = 0, height = 1_200; k < epochs; k++, height += 1_200) {
    const end = height + 200
    const gain = (P * random.between(0n, 500n)) / 10_000n
    to(h, height)
    h.funding([[P, `c${k}`]])
    to(h, height + 100)
    deal5(h, app, [[P, `c${k}`]], [[P + gain, `d${k}`]])
    to(h, end)
    h.shield([[P + gain, `d${k}`]])
    more += gain
    table[`c${k}`] = at => (at <= end + 300 ? [1n, 1n] : fall)
    table[`d${k}`] = () => [1n, 1n]
  }
  const budget = (P * TOLERANCE_BUDGET_BPS) / 10_000n
  const own = BigInt(epochs) * P + (more < budget ? more : budget)
  const price: Price5 = (denom, at) => (table[denom] ? table[denom](at) : par(denom, at))
  return { price, recorded: true, took: { low: own - 2n * BigInt(epochs), high: own + 2n } }
}

test(`OWNFUNDS-MADE-UNITS ROUND 7 PROP-I1-r7 (a sale of made units read as a loan beside the free units and the deposit paid in after it, a new principal beside the old), PROP-I2-r7 (a stranger's coins where made units were sold, the budgets after the principal left for other coins and fell, the principal's lookups spent) and PROP-order (seed ${SEED}, ${HISTORIES} histories)`, async t => {
  t.diagnostic(`seed ${SEED} (OWNFUNDS_PROPERTY_SEED=${SEED} replays it), ${HISTORIES} histories`)
  const random = generator(SEED ^ 0xc2b2ae35)
  const shapes = { saleLoan7, beside7, saleStranger7, cycles7, moves7, tau7 }
  const names = Object.keys(shapes) as Array<keyof typeof shapes>
  const read: Record<string, number> = {}
  for (let n = 0; n < HISTORIES; n++) {
    const name = names[n % names.length]
    const h = history2()
    const { price, honest, bound, attested, recorded, took } = shapes[name](random, h)
    const label = () => `seed ${SEED}, history ${n} (${name}): ${text(h.events)}`
    const reading = await read7(h.events, price, recorded ?? false).catch((error: Error) => assert.fail(`${error.message}, ${label()}`))
    if (honest !== undefined) {
      let missing = 0n
      for (const [denom, units] of balancesOf(h.events)) missing += units - (reading.own.get(denom) ?? 0n)
      assert.ok(missing <= honest, `PROP-I1-r7: ${missing} units of the account's own money are not own, ${label()}`)
    }
    if (attested) {
      const waiting = [...(reading.unattested ?? new Map<string, bigint>()).values()].reduce((sum, units) => sum + units, 0n)
      assert.ok(waiting <= (honest ?? 0n), `PROP-I1-r7: ${waiting} own units the Reserve would not take (R1), ${label()}`)
    }
    if (bound) {
      const { into } = reserveOf(h.events, reading)
      const total = new Map(reading.own)
      for (const [denom, units] of into) total.set(denom, (total.get(denom) ?? 0n) + units)
      const excess = bound(total)
      assert.equal(excess, undefined, `PROP-I2-r7: ${excess}, ${label()}`)
    }
    if (took) {
      let value = 0n
      for (const debit of reading.reserveDebits ?? []) {
        if (debit.denom === took.except) continue
        const [num, den] = price(debit.denom, debit.height) ?? [0n, 1n]
        value += (debit.fromOwn * num) / den
      }
      assert.ok(value <= took.high, `PROP-I2-r7: the Reserve took ${value} own, at most ${took.high}, ${label()}`)
      assert.ok(value >= took.low, `PROP-I1-r7: the Reserve took ${value} own, at least ${took.low}, ${label()}`)
    }
    read[name] = (read[name] ?? 0) + 1
    const own = Object.fromEntries(reading.own)
    const { permuted, merged } = reordered(random, h.events, true)
    assert.deepEqual(Object.fromEntries((await read7(permuted, price, recorded ?? false)).own), own, `PROP-order (round 7, another order), ${label()}`)
    assert.deepEqual(Object.fromEntries((await read7(merged, price, recorded ?? false)).own), own, `PROP-order (round 7, one send), ${label()}`)
  }
  t.diagnostic(`histories read per shape: ${text(read)}`)
})
