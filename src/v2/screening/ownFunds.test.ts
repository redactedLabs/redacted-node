import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import {
  BondMarks, END_BLOCK, FlowEvent, FlowPayout, FlowTransfer, FundingFlow, MIN_POOL_RUNE_DEPTH, PriceReference, ThorCoin, unexplainedPayoutId,
} from './fundingSources'
import { accountFundingSync, HoldBackResult } from './holdBack'
import { BLOCKS_PER_YEAR, creditOwner, decideOwnFunds, FREE_UNITS_FIN_SALE, LIFT_BUDGET_BPS, MAX_BASIS_DEPTH, MAX_PRICE_LOOKUPS, OwnFundsOptions, OWN_FUNDS_YIELD_EVERY, ownAmountsOf, PRICE_BUCKET_BLOCKS, PRINCIPAL_PRICE_LOOKUPS, readOwnFunds, YIELD_ALLOWANCE_BPS_PER_YEAR } from './ownFunds'
import { createShieldAccounting } from './relayScreening'
import { combinePriceReferences } from './agreeingSources'
import { createThornodePrices, FIN_MIN_DEPTH_RUNE, FinMarkets, parseFinBook, PoolDepth, ThornodePools, withFinFallback } from './thornodePrices'

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const subwallet = thor(9, 32)
const other = thor(8, 32)
const proxy = thor(1, 32)
const fin = thor(5, 32)
const carol = thor(4)

let position = 0
const transfer = (from: string, credit: FlowTransfer['credit'], amount = 10n, to = subwallet): FlowTransfer => ({
  kind: 'transfer', at: { height: 100 + position++, index: 0, event: 0 }, tx: `T${position}`, scope: '0', from, to,
  coins: [{ denom: 'rune', amount }], ...(credit ? { credit } : {}),
})
const payout = (senders: FlowPayout['senders'], amount = 10n, id = `P${position}`): FlowPayout => ({
  kind: 'payout', at: { height: 100 + position++, index: END_BLOCK, event: 0 }, id, to: subwallet, coins: [{ denom: 'rune', amount }], senders,
})
const external = (sources: string[], extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>> = {}) =>
  ({ kind: 'external' as const, sources: sources.map(address => ({ address, chain: 'THOR' })), via: [], ...extra })

test('whose a credit is: the Reserve\'s funding, a product in the sub-wallet\'s own message, its own THORChain payouts; nothing else', () => {
  const cases: Array<[FlowEvent, string | undefined]> = [
    [transfer(proxy, { kind: 'reserve', funding: true }), 'own'],
    // A withdrawal to the sub-wallet's address (anyone's note: a payment between Redacted users) is checked value too; a refund is not.
    [transfer(proxy, { kind: 'reserve', withdrawal: true }), 'own'],
    [transfer(proxy, { kind: 'reserve' }), 'reserve_withdrawal'],
    [transfer(other, { kind: 'move' }), 'other_subwallet'],
    [transfer(other, { kind: 'unfollowed', subwallet: other }), 'other_subwallet'],
    // A product paying in the sub-wallet's own message, with nobody else's value in it.
    [transfer(fin, external([fin], { product: fin, paidIn: true })), 'own'],
    // ... not in a message the sub-wallet paid into, with a paying co-signer, or through another sub-wallet.
    [transfer(fin, external([fin], { product: fin })), 'third_party'],
    [transfer(fin, external([fin, carol], { product: fin, paidIn: true })), 'third_party'],
    [transfer(fin, external([fin], { product: fin, paidIn: true, via: [other] })), 'other_subwallet'],
    // An account paying, whatever the message: clean or not, it is someone else's.
    [transfer(carol, external([carol], { paidIn: true })), 'third_party'],
    [transfer(carol, external([carol])), 'third_party'],
    [payout([{ kind: 'own' }]), 'own'],
    [payout([{ kind: 'own' }, { kind: 'unattributed' }]), 'other_payout'],
    [payout([{ kind: 'subwallet', address: other }]), 'other_subwallet'],
    [payout([{ kind: 'external', address: carol, chains: ['THOR'] }]), 'other_payout'],
    [payout([{ kind: 'external', address: fin, chains: ['THOR'], product: true }]), 'other_payout'],
    [payout([{ kind: 'unattributed' }]), 'other_payout'],
    [payout([]), 'other_payout'],
    [payout([{ kind: 'unattributed' }], 10n, unexplainedPayoutId(subwallet)), 'unexplained'],
    // Not a credit of the shielded sub-wallet: a debit, another traced one's credit, or a credit its withheld total carries.
    [{ ...transfer(subwallet, undefined, 10n, carol), debit: { kind: 'public' } }, undefined],
    [transfer(proxy, { kind: 'reserve', funding: true }, 10n, other), undefined],
    [{ ...transfer(other, undefined), debit: { kind: 'subwallet' } }, undefined],
  ]
  for (const [event, expected] of cases) assert.equal(creditOwner(event, subwallet), expected, JSON.stringify(event, (_key, value) => (typeof value === 'bigint' ? String(value) : value)))
})

const flowOf = (events: FlowEvent[], balance: bigint | Record<string, bigint>): FundingFlow => ({
  subwallet, height: 1_000, traced: [subwallet], unfollowed: [], events,
  balances: new Map([[subwallet, new Map(typeof balance === 'bigint' ? [['rune', balance]] : Object.entries(balance))]]), slack: new Map(),
})
const accounted = (flow: FundingFlow, flagged: string[] = []): HoldBackResult =>
  accountFundingSync(flow, source => (flagged.includes(source.address) ? 'flagged' : 'clean'))
const read = (flow: FundingFlow, flagged: string[] = []) => readOwnFunds(flow, accounted(flow, flagged))
const funding = (amount: bigint, denom = 'rune'): FlowTransfer => ({ ...transfer(proxy, { kind: 'reserve', funding: true }, amount), coins: [{ denom, amount }] })
const outside = (amount: bigint, denom = 'rune'): FlowTransfer => ({ ...transfer(carol, external([carol]), amount), coins: [{ denom, amount }] })
/** The sub-wallet paying out of the private system (a bank send, a fee): a public debit. */
const spendPublicly = (amount: bigint, denom = 'rune'): FlowTransfer =>
  ({ ...transfer(subwallet, undefined, amount, carol), from: subwallet, coins: [{ denom, amount }], debit: { kind: 'public' } })
const entries = (map: Map<string, bigint>) => Object.fromEntries([...map].map(([denom, amount]) => [denom, String(amount)]))
/** The same message: the events of one transaction and message (a debit's payout is in the message that took its funds). */
const inMessage = <T extends FlowTransfer>(tx: string, event: T, scope = '0'): T => ({ ...event, tx, scope })
/** The sub-wallet paying `amount` into a product that runs in the message (the funds of its call). */
const paysProduct = (amount: bigint, denom = 'rune', product = fin): FlowTransfer =>
  ({ ...transfer(subwallet, undefined, amount, product), coins: [{ denom, amount }], debit: { kind: 'contract', product } })
/** A product paying the sub-wallet. */
const productPays = (amount: bigint, denom = 'rune', extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>> = {}, product = fin): FlowTransfer =>
  ({ ...transfer(product, external([product], { product, ...extra }), amount), coins: [{ denom, amount }] })
/** The sub-wallet paying THORChain (a swap's input): a debit of the transaction that starts the action. */
const paysThorchain = (tx: string, amount: bigint, denom = 'rune'): FlowTransfer =>
  ({ ...transfer(subwallet, undefined, amount, moduleAsgard), coins: [{ denom, amount }], tx, debit: { kind: 'thorchain' } })
/**
 * THORChain paying the sub-wallet the proceeds of its own action (`inTx`: the inbound it answers, if the record names one; `input`: the coin
 * that record says the inbound put in, which links an inbound the swap queue took in EndBlock).
 */
const thorchainPays = (amount: bigint, denom: string, inTx?: string, input?: ThorCoin[]): FlowPayout =>
  ({ ...payout([{ kind: 'own', ...(inTx ? { inTx } : {}), ...(input ? { input } : {}) }], amount), coins: [{ denom, amount }] })
const moduleAsgard = thor(7)
/** The chain's balance a list of events leaves (the replay must end there). */
const derived = (events: FlowEvent[]): Record<string, bigint> => {
  const balance: Record<string, bigint> = {}
  const add = (denom: string, amount: bigint) => { balance[denom] = (balance[denom] ?? 0n) + amount }
  for (const event of events) {
    for (const coin of event.coins) {
      if (event.kind === 'payout') add(coin.denom, coin.amount)
      else {
        if (event.debit && event.from === subwallet) add(coin.denom, -coin.amount)
        if (event.credit && event.to === subwallet) add(coin.denom, coin.amount)
      }
    }
  }
  return Object.fromEntries(Object.entries(balance).filter(([, amount]) => amount !== 0n))
}
/**
 * A price table: RUNE per base unit of a denomination, as `[num, den]`; the rest has no price. FINAL-REVIEW2-FIX node: a table knows its
 * whole market, so a coin it does not price has none (`noMarket`), and `fin` (thor(5)) is one of FIN's pairs of Rujira's own (`finPair`).
 */
const priceTable = (table: Record<string, [bigint, bigint]>, seen: string[] = []): PriceReference => ({
  async runePrice(denom, height) {
    seen.push(`${denom}@${height}`)
    return table[denom] ? { num: table[denom][0], den: table[denom][1] } : undefined
  },
  async noMarket(denom) {
    return table[denom] === undefined
  },
  async finPair(contract) {
    return contract === fin
  },
})
/** FINAL-REVIEW2-FIX node: the reference of a reading that names none: it prices nothing and knows every coin it does not price has no market. */
const MARKETS = priceTable({})
/** OWNFUNDS-MADE-UNITS round 2: P1 is off by default (docs/ownfunds-made-units.md 4.1, C4); tests of the switch turn it on here. */
const P1_ON: OwnFundsOptions = { prices: MARKETS, freeUnitsFinSale: true }
const readEvents = (events: FlowEvent[], options: OwnFundsOptions = { prices: MARKETS }, flagged: string[] = []) => {
  const flow = flowOf(events, derived(events))
  return readOwnFunds(flow, accounted(flow, flagged), options)
}

/** A price table with ranges: RUNE per base unit of a denomination, as `[[lowNum, lowDen], [highNum, highDen]]`. */
const rangeTable = (table: Record<string, [[bigint, bigint], [bigint, bigint]]>): PriceReference => ({
  async runePrice(denom) {
    const entry = table[denom]
    return entry ? { low: { num: entry[0][0], den: entry[0][1] }, high: { num: entry[1][0], den: entry[1][1] } } : undefined
  },
  async noMarket(denom) {
    return table[denom] === undefined
  },
  async finPair(contract) {
    return contract === fin
  },
})

test('own value per denomination: one outside credit, however small, no longer blocks; the own part is attested and reported', async () => {
  // The Reserve's 1,000 and a clean third party's 5 (dust): before, the credit alone refused every return of the account.
  const flow = flowOf([funding(1_000n), outside(5n)], 1_005n)
  const reading = await read(flow)
  assert.deepEqual([Object.fromEntries(reading.foreign), reading.swapRunning, entries(reading.own), reading.height], [{ third_party: 1 }, false, { rune: '1000' }, 1_000])
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 1_000n }]), { granted: true })
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 600n }]), { granted: true })
  // Above the own part: refused, and the refusal names what could be attested.
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 1_005n }]),
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 1_000n }] })
  // No own value at all in a coin (a denomination it does not hold, or holds as a third party's only): not own funds; 0 named.
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'tcy', amount: 1n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: 'tcy', amount: 0n }] })
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 1_000n }, { denom: 'tcy', amount: 1n }]),
    { granted: false, kind: 'not_own_funds', own: [{ denom: 'rune', amount: 1_000n }, { denom: 'tcy', amount: 0n }] })
  const onlyOutside = await read(flowOf([outside(50n, 'tcy')], { tcy: 50n }))
  assert.deepEqual(entries(onlyOutside.own), {})
  assert.deepEqual(decideOwnFunds(onlyOutside, [{ denom: 'tcy', amount: 50n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: 'tcy', amount: 0n }] })
  // Malformed requests are insufficient, with the amounts all the same.
  assert.deepEqual(decideOwnFunds(reading, []), { granted: false, kind: 'own_funds_insufficient', own: [] })
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 0n }]), { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 1_000n }] })
  assert.deepEqual(ownAmountsOf(reading, [{ denom: 'rune' }, { denom: 'btc-btc' }]), [{ denom: 'rune', amount: 1_000n }, { denom: 'btc-btc', amount: 0n }])
  // Each denomination has its own account: RUNE is fully own, TCY is only a third party's.
  const both = await read(flowOf([funding(700n), outside(9n, 'tcy'), outside(1n)], { rune: 701n, tcy: 9n }))
  assert.deepEqual(entries(both.own), { rune: '700' })
})

test('a debit consumes own value first, capped at what there is, and the rest from foreign (the balance that remains is the smallest own part)', async () => {
  // 1,000 own and 500 from a third party. A public payment of 600 takes own first: 400 own and 500 foreign remain.
  const flow = flowOf([funding(1_000n), outside(500n), spendPublicly(600n)], 900n)
  assert.deepEqual(entries((await read(flow)).own), { rune: '400' })
  // More than the own part: the rest comes out of foreign; nothing own is left.
  assert.deepEqual(entries((await read(flowOf([funding(1_000n), outside(500n), spendPublicly(1_200n)], 300n))).own), {})
  // Own value credited after a payment is untouched by it (the third party's first, then the Reserve's).
  assert.deepEqual(entries((await read(flowOf([outside(500n), spendPublicly(300n), funding(1_000n)], 1_200n))).own), { rune: '1000' })
  // A shield into the Reserve (the return itself) takes own value first too, so the next return is bounded by what is left.
  const shield: FlowTransfer = { ...transfer(subwallet, undefined, 1_000n, proxy), from: subwallet, to: proxy, debit: { kind: 'reserve' } }
  assert.deepEqual(entries((await read(flowOf([funding(1_000n), outside(20n), shield, funding(300n)], 320n))).own), { rune: '300' })
  // The own part is never more than what is shieldable: a flagged third party's value is held back and is foreign anyway.
  const flagged = await read(flowOf([funding(1_000n), outside(400n)], 1_400n), [carol])
  assert.deepEqual(entries(flagged.own), { rune: '1000' })
  assert.deepEqual(decideOwnFunds(flagged, [{ denom: 'rune', amount: 1_000n }]), { granted: true })
})

test('errata E-90 (X1): asked for, the replay gives every debit to the Reserve with its own part, in chain order, and whether it is consistent; otherwise the reading is as before', async () => {
  const toReserve = (amount: bigint, denom = 'rune'): FlowTransfer =>
    ({ ...transfer(subwallet, undefined, amount, proxy), from: subwallet, to: proxy, coins: [{ denom, amount }], debit: { kind: 'reserve' } })
  // 1,000 own, a return of 700 (all own), 400 from a third party, a return of 500 (300 own left, so 200 of it foreign).
  const first = toReserve(700n)
  const second = toReserve(500n)
  const events = [funding(1_000n), first, outside(400n), second]
  const flow = flowOf(events, derived(events))
  const reading = await readOwnFunds(flow, accounted(flow), { returnDebits: true })
  assert.deepEqual(reading.reserveDebits, [
    { height: first.at.height, tx: first.tx, to: proxy, denom: 'rune', amount: 700n, fromOwn: 700n },
    { height: second.at.height, tx: second.tx, to: proxy, denom: 'rune', amount: 500n, fromOwn: 300n },
  ])
  assert.equal(reading.consistent, true)
  // A public payment is no debit to the Reserve; without the option nothing is added to the reading.
  const plain = await readOwnFunds(flow, accounted(flow))
  assert.equal('reserveDebits' in plain, false)
  assert.equal('consistent' in plain, false)
  assert.deepEqual(entries(plain.own), entries(reading.own))
  const paid = [funding(1_000n), spendPublicly(100n)]
  assert.deepEqual((await readOwnFunds(flowOf(paid, derived(paid)), accounted(flowOf(paid, derived(paid))), { returnDebits: true })).reserveDebits, [])
  // A replay that misses the chain's balance says so.
  assert.equal((await readOwnFunds(flowOf(events, 1n), accounted(flow), { returnDebits: true })).consistent, false)
})

test('held-back value is foreign by definition, also when the credit itself would be the sub-wallet\'s own', async () => {
  // The sub-wallet pays a contract 100 in its own message, which pays 105 back (5 % yield), and the contract is flagged since: its
  // payment is held back, so not own (the 900 that stayed are).
  const flaggedProduct = flowOf([funding(1_000n), inMessage('M0', paysProduct(100n)), inMessage('M0', transfer(fin, external([fin], { product: fin, paidIn: true }), 105n))], 1_005n)
  const reading = await read(flaggedProduct, [fin])
  assert.deepEqual([Object.fromEntries(reading.foreign), entries(reading.own)], [{}, { rune: '900' }])
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 900n }]), { granted: true })
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 901n }]),
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 900n }] })
  // Not flagged: the same payment is the sub-wallet's own.
  assert.deepEqual(entries((await read(flaggedProduct)).own), { rune: '1005' })
  // Held back only for being converted held-back value (a share of a product's payment): that share is not own.
  const converted = flowOf([outside(100n), funding(900n), inMessage('M0', paysProduct(1_000n)),
    inMessage('M0', transfer(fin, external([fin], { product: fin, paidIn: true }), 200n))], 200n)
  const convertedReading = await read(converted, [carol])
  // 100 of the 1,000 spent were the flagged third party's: a tenth of the 200 is held back (converted), so 180 are own.
  assert.deepEqual(entries(convertedReading.own), { rune: '180' })
})

test('K-N1: a swap of the sub-wallet still running holds only the coins it may take (transient); every other coin is decided as at any other time', async () => {
  const flow = { ...flowOf([funding(1_000n, 'btc-btc'), funding(50n)], { 'btc-btc': 1_000n, rune: 50n }),
    pending: new Map([[subwallet, new Map([['btc-btc', 600n]])]]) }
  const reading = await read(flow)
  assert.deepEqual([reading.swapRunning, reading.swapDenoms], [true, ['btc-btc']])
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'btc-btc', amount: 400n }]), { granted: false, kind: 'held_back', own: [{ denom: 'btc-btc', amount: 0n }] })
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 50n }]), { granted: true })
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 51n }]), { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 50n }] })
  // A request with a held coin among others is held as a whole.
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 50n }, { denom: 'btc-btc', amount: 1n }]).granted, false)
  // A reading that names no coins (a reader of before K-N1) holds every coin while a swap runs, as before.
  const unnamed = { ...reading, swapDenoms: undefined }
  for (const coins of [[{ denom: 'btc-btc', amount: 400n }], [{ denom: 'rune', amount: 50n }]]) {
    assert.deepEqual(decideOwnFunds(unnamed, coins), { granted: false, kind: 'held_back', own: [{ denom: coins[0].denom, amount: 0n }] })
  }
  // Once it ended, the own value is attested again.
  const ended = await read(flowOf([funding(1_000n, 'btc-btc'), funding(50n)], { 'btc-btc': 1_000n, rune: 50n }))
  assert.deepEqual([ended.swapRunning, entries(ended.own)], [false, { 'btc-btc': '1000', rune: '50' }])
})

test('a debit that spends value the replay credits only later is foreign debt, repaid by that credit (own first); a replay that misses the balance attests nothing', async () => {
  // 100 own, then a payment of 150 (50 of it credited later at the end of its block), then that 50 (an own payout).
  const late: FlowPayout = { ...payout([{ kind: 'own' }], 50n), at: { height: 500, index: END_BLOCK, event: 0 } }
  const owed = await read(flowOf([{ ...funding(100n), at: { height: 100, index: 0, event: 0 } }, { ...spendPublicly(150n), at: { height: 500, index: 1, event: 0 } }, late], 0n))
  assert.deepEqual(entries(owed.own), {})
  const kept = await read(flowOf([{ ...funding(100n), at: { height: 100, index: 0, event: 0 } }, { ...spendPublicly(150n), at: { height: 500, index: 1, event: 0 } },
    late, { ...funding(70n), at: { height: 600, index: 0, event: 0 } }], 70n))
  assert.deepEqual(entries(kept.own), { rune: '70' })
  // The chain's balance is not what the events sum to: nothing of it is attested (never more than the reading proves).
  const off = await readOwnFunds(flowOf([funding(1_000n)], 999n), accounted(flowOf([funding(1_000n)], 1_000n)))
  assert.deepEqual(entries(off.own), {})
})

test('a long history is classified with turns of the event loop in between (relays and node duties are not stalled)', async () => {
  const events = Array.from({ length: 3 * OWN_FUNDS_YIELD_EVERY }, () => transfer(proxy, { kind: 'reserve', funding: true }, 1n))
  const flow = flowOf(events, BigInt(events.length))
  const result = accounted(flow)
  let turns = 0
  let running = true
  const ticker = (): void => { if (running) { turns++; setImmediate(ticker) } }
  setImmediate(ticker)
  const reading = await readOwnFunds(flow, result)
  running = false
  assert.equal(reading.foreign.size, 0)
  assert(turns >= 2, `the event loop ran ${turns} times during the classification`)
})

test('the shield accounting classifies the credits of the same reading, only when asked (own-funds attestations and relays)', async () => {
  const flow = flowOf([transfer(proxy, { kind: 'reserve', funding: true }, 1_000n)], 1_000n)
  let readings = 0
  const accounting = createShieldAccounting({
    // No funding source to screen here: the Reserve and the sub-wallet itself are not sources (the sub-wallet's own verdict is clean).
    screener: { verdicts: async (targets: Array<{ chain: string; address: string }>) => new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])) } as never,
    fundingSources: { sources: async () => { readings++; return { subwallet, height: 1_000, balances: new Map([['rune', 1_000n]]), flow } }, knownRoot: async () => true },
  })
  const plain = await accounting.account(subwallet)
  assert.equal(plain.ownFunds, undefined)
  const asked = await accounting.account(subwallet, undefined, { ownFunds: true })
  assert.deepEqual([asked.coins.get('rune')?.shieldable, asked.ownFunds?.foreign.size, asked.ownFunds?.swapRunning], [1_000n, 0, false])
  assert.deepEqual(decideOwnFunds(asked.ownFunds!, [{ denom: 'rune', amount: 1_000n }]), { granted: true })
  assert.equal(readings, 2)
})

// --- a contract's payouts count as own under two rules for every contract (owner's decisions of 2026-09-29 and 2026-09-30; no list of products) ----

/** An arbitrary contract: nothing names it anywhere. */
const anyContract = thor(6, 32)
/**
 * A payout in the message the sub-wallet paid into. On the chain that is always its own call too (only its own call moves its value into a
 * contract), so since FINISH-FIX P1/P2 it carries `ownCall`: the same-action rule applies to every payout of the contract it paid.
 */
const inputs = { paidIn: true as const, ownCall: true as const }
/** The same without `ownCall`, which no chain history gives: the guard that the rule needs the account's own call. */
const paidOnly = { paidIn: true as const }
const ownCall = { ownCall: true as const }
/** A claim of limit-order proceeds: FIN's `order.withdraw` named the sub-wallet as the order's owner (the orderbook guard's case). */
const claim = { ownCall: true as const, claim: true as const }
/** THORChain pool prices: 1 btc-btc is 100 RUNE. */
const btc100 = priceTable({ 'btc-btc': [100n, 1n] })

test('D12: a payout from any contract, in an action of its own, is capped at what the sub-wallet put in and has not had back plus 5 % (one budget); a self-only contract keeps the proportional rule', async () => {
  // Deposit 1,000 (own) in one call; a later call of its own that puts nothing in gets 1,050 back: own (the 50 are the tolerance, 5 % of the funding).
  const deposit = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract))]
  const back = (amount: bigint, denom = 'rune', tx = 'C2', product = anyContract) => inMessage(tx, productPays(amount, denom, ownCall, product))
  const selfOnly = { ...ownCall, selfOnly: true as const }
  const backSelf = (amount: bigint, denom = 'rune', tx = 'C2', product = anyContract) => inMessage(tx, productPays(amount, denom, selfOnly, product))
  const roundTrip = [...deposit, back(1_050n)]
  assert.deepEqual(entries((await readEvents(roundTrip)).own), { rune: '1050' })
  // The cap (hunt #1: a third party can grow the position inside the contract without touching the account): 1,200 back is 1,050 own and
  // 150 foreign, however large the gain; a self-only contract pays every gain back as own, in the proportion of the own part (all of it).
  const rich = await readEvents([...deposit, back(1_200n)])
  assert.deepEqual([entries(rich.own), Object.fromEntries(rich.foreign)], [{ rune: '1050' }, { third_party: 1 }])
  assert.deepEqual(entries((await readEvents([...deposit, back(5_000_000n)])).own), { rune: '1050' })
  assert.deepEqual(entries((await readEvents([...deposit, backSelf(1_200n)])).own), { rune: '1200' })
  assert.deepEqual(entries((await readEvents([...deposit, backSelf(5_000_000n)])).own), { rune: '5000000' })
  // Another denomination needs a price under the cap (none here: nothing counts); the self-only proportion needs none.
  assert.deepEqual(entries((await readEvents([...deposit, back(7n, 'x/ruji'), back(9_000n, 'btc-btc', 'C3')])).own), {})
  assert.deepEqual(entries((await readEvents([...deposit, backSelf(7n, 'x/ruji'), backSelf(9_000n, 'btc-btc', 'C3')])).own), { 'x/ruji': '7', 'btc-btc': '9000' })
  // A closing in parts spends the contribution one for one; interest after the position is closed finds nothing to draw on (self-only: 1,020).
  assert.deepEqual(entries((await readEvents([...deposit, back(400n), back(600n, 'rune', 'C3'), back(20n, 'rune', 'C4')])).own), { rune: '1000' })
  assert.deepEqual(entries((await readEvents([...deposit, backSelf(400n), backSelf(600n, 'rune', 'C3'), backSelf(20n, 'rune', 'C4')])).own), { rune: '1020' })
  // A contribution of 600 own and 400 from a third party: the own 600 come back one for one, plus the tolerance of the own funding (30): 630,
  // once (a second payout finds the contribution spent); self-only: 60 % of every payout, whatever the gain.
  const mixed = await readEvents([outside(400n), funding(600n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), back(1_100n)])
  assert.deepEqual([entries(mixed.own), Object.fromEntries(mixed.foreign)], [{ rune: '630' }, { third_party: 2 }])
  assert.deepEqual(entries((await readEvents([outside(400n), funding(600n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), back(1_100n), back(1_000n, 'rune', 'C3')])).own),
    { rune: '630' })
  assert.deepEqual(entries((await readEvents([outside(400n), funding(600n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), backSelf(1_100n), backSelf(1_000n, 'rune', 'C3')])).own),
    { rune: '1260' })
  // More third-party value paid into the contract later: capped at the own 600 plus the tolerance; self-only's proportion is 600 own of 1,600
  // put in, for good, and a self-only payout never counts less than the capped rule (K-N6 fix round): 630.
  const later = [funding(600n), outside(1_000n), inMessage('D1', paysProduct(600n, 'rune', anyContract)), inMessage('D2', paysProduct(1_000n, 'rune', anyContract))]
  assert.deepEqual(entries((await readEvents([...later, back(1_600n)])).own), { rune: '630' })
  assert.deepEqual(entries((await readEvents([...later, backSelf(1_600n)])).own), { rune: '630' })
  // Every contract has its own position: what one was given does not count for another, and a contract nothing was put into counts nothing.
  const other = thor(41, 32)
  assert.deepEqual(entries((await readEvents([...deposit, back(1_050n, 'rune', 'C2', other)])).own), {})
  assert.deepEqual(entries((await readEvents([inMessage('C2', productPays(50n, 'rune', ownCall, anyContract))])).own), {})
  assert.deepEqual(entries((await readEvents([inMessage('C2', productPays(50n, 'rune', selfOnly, anyContract))])).own), {})
  // A payout before its input counts nothing (there was no position yet).
  assert.deepEqual(entries((await readEvents([funding(100n), back(50n), inMessage('D9', paysProduct(10n, 'rune', anyContract))])).own), { rune: '90' })
  // Value held back is foreign also here: the contract is flagged since.
  assert.deepEqual(entries((await readEvents(roundTrip, {}, [anyContract])).own), {})
  // The hunt's two cases (rule2-uncapped-gains): one base unit put in, a payout of 1e12 of another denomination in a later own call (value a
  // third party credited to the position): own at most the market value of the one unit plus 5 % (nothing here: one unit prices to nothing).
  const evilCall = [funding(1n), inMessage('D1', paysProduct(1n, 'rune', anyContract)), inMessage('C2', productPays(1_000_000_000_000n, 'btc-btc', ownCall, anyContract))]
  assert.deepEqual(entries((await readEvents(evilCall, { prices: btc100 })).own), {})
  assert.deepEqual(decideOwnFunds(await readEvents(evilCall, { prices: btc100 }), [{ denom: 'btc-btc', amount: 1n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: 'btc-btc', amount: 0n }] })
  // And a taker swap of one unit into FIN filled at a giveaway in the same message: capped in the account's own call too (FINAL-REVIEW1-FIX
  // node: both coins are priced, so the owner's rule for coins no market prices does not apply; FINISH-FIX P1/P2 had made it own), as a
  // user-priced claim, and without the account's own call: nothing here (one unit prices to nothing).
  const taker = (extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>>) =>
    [funding(1n), inMessage('S1', paysProduct(1n, 'rune', fin)), inMessage('S1', productPays(50_000n, 'btc-btc', extra, fin))]
  assert.deepEqual(entries((await readEvents(taker(inputs), { prices: btc100 })).own), {})
  assert.deepEqual(entries((await readEvents(taker({ ...inputs, claim: true }), { prices: btc100 })).own), {})
  assert.deepEqual(entries((await readEvents(taker(paidOnly), { prices: btc100 })).own), {})
  // The same with a meaningful input: 10,000 RUNE in, 50,000 btc-btc out (worth 5,000,000 RUNE): own 100 (the market value) plus 5 (the
  // tolerance), however it is called.
  const bigTaker = (extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>>) =>
    [funding(10_000n), inMessage('S1', paysProduct(10_000n, 'rune', fin)), inMessage('S1', productPays(50_000n, 'btc-btc', extra, fin))]
  assert.deepEqual(entries((await readEvents(bigTaker(inputs), { prices: btc100 })).own), { 'btc-btc': '105' })
  assert.deepEqual(entries((await readEvents(bigTaker({ ...inputs, claim: true }), { prices: btc100 })).own), { 'btc-btc': '105' })
  assert.deepEqual(entries((await readEvents(bigTaker(paidOnly), { prices: btc100 })).own), { 'btc-btc': '105' })
})

test('guard 1, own action only: a contract paying inside someone else\'s transaction is foreign, whatever the recipient names or was put in', async () => {
  const deposit = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract))]
  // The same payout in a call that is not the sub-wallet's own (a swap of a third party whose recipient is the sub-wallet, an order
  // someone filled): foreign, though the sub-wallet has 1,000 in that very contract.
  assert.deepEqual(entries((await readEvents([...deposit, inMessage('T1', productPays(1_050n, 'rune', {}, anyContract))])).own), {})
  assert.deepEqual(entries((await readEvents([funding(1_000n), inMessage('T1', productPays(1_050n, 'btc-btc', {}, anyContract))], { prices: btc100 })).own), { rune: '1000' })
  // Nobody else's value in the message: a paying co-signer, another sub-wallet, an account: foreign.
  for (const credit of [external([anyContract, carol], { product: anyContract, ownCall: true }), external([anyContract], { product: anyContract, ownCall: true, via: [other] }),
    external([carol], { ownCall: true })]) {
    const paid = { ...productPays(1_050n, 'rune', {}, anyContract), credit }
    assert.deepEqual(entries((await readEvents([...deposit, inMessage('C2', paid)])).own), {})
  }
  // A direct send from any account and a transfer from another sub-wallet: foreign, as before.
  assert.deepEqual(entries((await readEvents([funding(1_000n), outside(50n), transfer(other, { kind: 'move' }, 70n)])).own), { rune: '1000' })
})

test('in a message the sub-wallet paid into (D12): own up to the market value of its own input plus 5 %, nothing without a price, in its own call too; a coin no market prices is own in the own proportion (FINISH-FIX P1/P2, FINAL-REVIEW1-FIX); a self-only contract keeps the proportion at any price or none', async () => {
  const priced: OwnFundsOptions = { prices: btc100 }
  const selfOnly = { ...inputs, selfOnly: true as const }
  // 6,000 own and 4,000 from a third party; it pays a contract 10,000 (own first: 6,000) and gets 100 btc-btc back in that message (the market
  // value of the 10,000): the own 6,000 are worth 60 btc-btc, and the cap allows at most the own proportion of the output (60): 60.
  const mixed = await readEvents([funding(6_000n), outside(4_000n), inMessage('S1', paysProduct(10_000n)), inMessage('S1', productPays(100n, 'btc-btc', inputs))], priced)
  assert.deepEqual([entries(mixed.own), Object.fromEntries(mixed.foreign)], [{ 'btc-btc': '60' }, { third_party: 2 }])
  assert.deepEqual(decideOwnFunds(mixed, [{ denom: 'btc-btc', amount: 60n }]), { granted: true })
  // Fully own input: at the market price all of it; at a rigged one (500 for it) the market value of the input plus 5 % (100 + 5), in the
  // account's own call as without it (FINAL-REVIEW1-FIX: a price values the conversion, so the cap decides); without a price nothing (btc-btc
  // has its pool: a moment it cannot be priced is no licence). A self-only contract: all of it, at any price, priced or not.
  const swap = (received: bigint, extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>> = inputs, denom = 'btc-btc') =>
    [funding(10_000n), inMessage('S1', paysProduct(10_000n)), inMessage('S1', productPays(received, denom, extra))]
  for (const extra of [inputs, paidOnly]) {
    assert.deepEqual(entries((await readEvents(swap(100n, extra), priced)).own), { 'btc-btc': '100' })
    assert.deepEqual(entries((await readEvents(swap(500n, extra), priced)).own), { 'btc-btc': '105' })
    assert.deepEqual(entries((await readEvents(swap(500n, extra))).own), {})
  }
  // A coin no market prices (x/red: no pool names it, and no reference prices it), in the account's own call: all of it (the owner's rule);
  // without the account's own call: nothing (the cap needs a price).
  assert.deepEqual(entries((await readEvents(swap(500n, inputs, 'x/red'))).own), { 'x/red': '500' })
  assert.deepEqual(entries((await readEvents(swap(500n, inputs, 'x/red'), priced)).own), { 'x/red': '500' })
  assert.deepEqual(entries((await readEvents(swap(500n, paidOnly, 'x/red'))).own), {})
  for (const options of [{}, priced]) {
    assert.deepEqual(entries((await readEvents(swap(100n, selfOnly), options)).own), { 'btc-btc': '100' })
    assert.deepEqual(entries((await readEvents(swap(500n, selfOnly), options)).own), { 'btc-btc': '500' })
  }
  // A later call of the contract paying RUNE: the swap's output drew the whole contribution (one input is never counted twice), so it finds
  // nothing; a self-only contract's position is not spent by the swap's payout and pays it back as own.
  assert.deepEqual(entries((await readEvents([...swap(100n), inMessage('C9', productPays(10_000n, 'rune', ownCall))], priced)).own), { 'btc-btc': '100' })
  assert.deepEqual(entries((await readEvents([...swap(100n, selfOnly), inMessage('C9', productPays(10_000n, 'rune', { ...ownCall, selfOnly: true as const }))])).own), { 'btc-btc': '100', rune: '10000' })
  // A mixed input paid back at five times the market price: the own 6,000 are worth 60, plus 5 % of them (3): 63; self-only: 60 % of all of
  // it; in a coin no market prices, 60 % of all of it (the owner's rule).
  const rigged = [funding(6_000n), outside(4_000n), inMessage('S1', paysProduct(10_000n))]
  assert.deepEqual(entries((await readEvents([...rigged, inMessage('S1', productPays(500n, 'btc-btc', inputs))], priced)).own), { 'btc-btc': '63' })
  assert.deepEqual(entries((await readEvents([...rigged, inMessage('S1', productPays(500n, 'btc-btc', paidOnly))], priced)).own), { 'btc-btc': '63' })
  assert.deepEqual(entries((await readEvents([...rigged, inMessage('S1', productPays(500n, 'btc-btc', selfOnly))])).own), { 'btc-btc': '300' })
  assert.deepEqual(entries((await readEvents([...rigged, inMessage('S1', productPays(500n, 'x/red', inputs))])).own), { 'x/red': '300' })
  // Paid in with a third party's value only: nothing of it is own, however it is priced.
  assert.deepEqual(entries((await readEvents([outside(10_000n), inMessage('S1', paysProduct(10_000n)), inMessage('S1', productPays(100n, 'btc-btc', inputs))], priced)).own), {})
  assert.deepEqual(entries((await readEvents([outside(10_000n), inMessage('S1', paysProduct(10_000n)), inMessage('S1', productPays(100n, 'x/red', inputs))])).own), {})
  // A swap that pays the unspent part of the input back in the same message: both are own (the refund one for one, the output at the market
  // value, nothing of it without a price; in a coin no market prices all of it).
  const refunded = (denom = 'btc-btc') =>
    [funding(10_000n), inMessage('S1', paysProduct(10_000n)), inMessage('S1', productPays(90n, denom, inputs)), inMessage('S1', productPays(1_000n, 'rune', inputs))]
  assert.deepEqual(entries((await readEvents(refunded(), priced)).own), { 'btc-btc': '90', rune: '1000' })
  assert.deepEqual(entries((await readEvents(refunded())).own), { rune: '1000' })
  assert.deepEqual(entries((await readEvents(refunded('x/red'))).own), { 'x/red': '90', rune: '1000' })
  // A message in which it paid only a fee, and a payout before its input: no input to take a proportion of.
  assert.deepEqual(entries((await readEvents([funding(100n), inMessage('M2', spendPublicly(1n)), inMessage('M2', productPays(50n, 'btc-btc', inputs))])).own), { rune: '99' })
  assert.deepEqual(entries((await readEvents([funding(100n), inMessage('M3', productPays(50n, 'btc-btc', inputs)), inMessage('M3', paysProduct(10n))])).own), { rune: '90' })
  assert.deepEqual(entries((await readEvents([funding(100n), inMessage('M2', spendPublicly(1n)), inMessage('M2', productPays(50n, 'x/red', inputs))])).own), { rune: '99' })
  assert.deepEqual(entries((await readEvents([funding(100n), inMessage('M3', productPays(50n, 'x/red', inputs)), inMessage('M3', paysProduct(10n))])).own), { rune: '90' })
})

test('a receipt: what a contract mints for a deposit is a payout of the same position (own in the account\'s own call, FINISH-FIX P2; capped without it: it needs a price; self-only: own as before), and the deposit comes back own with it or without', async () => {
  const selfOnly = { ...inputs, selfOnly: true as const, minted: true as const }
  // FINAL-REVIEW2-FIX node: a receipt is the contract's mint for the deposit (`minted`).
  const receipts = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', { ...inputs, minted: true as const }, anyContract))]
  assert.deepEqual(entries((await readEvents(receipts)).own), { 'x/shares': '1000' })
  const capped = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', { ...paidOnly, minted: true as const }, anyContract))]
  assert.deepEqual(entries((await readEvents(capped)).own), {})
  assert.deepEqual(entries((await readEvents([...capped, inMessage('W1', paysProduct(1_000n, 'x/shares', anyContract)), inMessage('W1', productPays(1_000n, 'rune', paidOnly, anyContract))])).own),
    { rune: '1000' })
  const selfReceipts = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', selfOnly, anyContract))]
  assert.deepEqual(entries((await readEvents(selfReceipts)).own), { 'x/shares': '1000' })
  const withReceipts = [...receipts, inMessage('W1', paysProduct(1_000n, 'x/shares', anyContract)), inMessage('W1', productPays(1_000n, 'rune', inputs, anyContract))]
  assert.deepEqual(entries((await readEvents(withReceipts)).own), { rune: '1000' })
})

/** FINISH-FIX P1/P2: the account's own call (the proxy ran it) that paid the contract in the same message. */
const act = { paidIn: true as const, ownCall: true as const }
/** FINAL-REVIEW2-FIX node: the same, a receipt the contract minted for the deposit (fundingSources.ts `receiptMinter`). */
const mint = { ...act, minted: true as const }

test('FINISH-FIX P1/P2 (the owner\'s rule, bounded by FINAL-REVIEW1-FIX): a coin no market prices, paid out or minted by the contract the account called and paid in the same action, is own, and so is what that contract pays for such a coin the account held free; a claim, a later call and another contract keep the cap', async () => {
  // P1, the local chain's g69 case 3: own x/red (no pool prices it) swapped on FIN for 10 RUNE in the account's own call; 9.7 RUNE go on
  // into THORChain in the same message and the 0.3 RUNE above the least return stay. Before: the RUNE counted nothing (unpriced input), so
  // the 0.3 RUNE waited as new money.
  const xred = [funding(5_000n, 'x/red'), inMessage('S1', paysProduct(5_000n, 'x/red', fin)), inMessage('S1', productPays(1_000_000_000n, 'rune', act, fin)),
    paysThorchain('S1', 970_000_000n)]
  // OWNFUNDS-MADE-UNITS round 2 (P1 off by default, docs/ownfunds-made-units.md 4.1): free units no market prices sold on a FIN pair count
  // nothing of the RUNE (it waits R, the error toward waiting 4.1 states); with the owner's switch on, as before.
  const off = await readEvents(xred)
  assert.deepEqual([entries(off.own), Object.fromEntries(off.foreign)], [{}, { third_party: 1 }])
  const surplus = await readEvents(xred, P1_ON)
  assert.deepEqual([entries(surplus.own), Object.fromEntries(surplus.foreign)], [{ rune: '30000000' }, {}])
  assert.deepEqual(decideOwnFunds(surplus, [{ denom: 'rune', amount: 30_000_000n }]), { granted: true })
  // The x/red bought on FIN in an earlier own call (RUNE in, x/red out) is own too, and so is what it is swapped back into.
  const bought = [funding(2_000_000_000n), inMessage('S0', paysProduct(2_000_000_000n, 'rune', fin)), inMessage('S0', productPays(5_000n, 'x/red', act, fin))]
  assert.deepEqual(entries((await readEvents(bought)).own), { 'x/red': '5000' })
  assert.deepEqual(entries((await readEvents([...bought, ...xred.slice(1)])).own), { rune: '30000000' })
  // P2, g68 case 2: an app's receipt (any contract, not on the self-only list) minted for an own deposit in the account's own call: own, and
  // moved into the Reserve as it is (C8) it does not wait; sent back to the app, the deposit comes back own with the 5 % tolerance and the
  // yield allowance (FINAL-REVIEW1-FIX node: the receipt came from the rule, so its redemption into a priced coin is capped by what the app
  // holds of the account's own; an instant 10 % beyond them is what a third party's value in the app would look like, FU-REVIEW4 H1).
  const deposit = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', mint, anyContract))]
  const receipt = await readEvents(deposit)
  assert.deepEqual([entries(receipt.own), Object.fromEntries(receipt.foreign)], [{ 'x/shares': '1000' }, {}])
  // OWNFUNDS-MADE-UNITS round 2 (R1, docs/ownfunds-made-units.md 1.9): the receipt is own where it is, but the Reserve takes made units of
  // a coin no market prices as own only from a self-only contract (the note carries no basis); moved in as it is it takes R. A self-only
  // app's receipt does not wait.
  assert.deepEqual(receipt.unattested ? entries(receipt.unattested) : {}, { 'x/shares': '1000' })
  assert.deepEqual(decideOwnFunds(receipt, [{ denom: 'x/shares', amount: 1_000n }]), { granted: false, kind: 'not_own_funds', own: [{ denom: 'x/shares', amount: 0n }] })
  const trusted = await readEvents([...deposit.slice(0, 2), inMessage('D1', productPays(1_000n, 'x/shares', { ...mint, selfOnly: true as const }, anyContract))])
  assert.deepEqual([entries(trusted.own), trusted.unattested], [{ 'x/shares': '1000' }, undefined])
  assert.deepEqual(decideOwnFunds(trusted, [{ denom: 'x/shares', amount: 1_000n }]), { granted: true })
  const redeemed = [...deposit, inMessage('W1', paysProduct(1_000n, 'x/shares', anyContract)), inMessage('W1', productPays(1_100n, 'rune', act, anyContract))]
  assert.deepEqual(entries((await readEvents(redeemed)).own), { rune: '1050' })
  // A mixed input (600 own, 400 a third party's): the own proportion of the receipt; the third party's part never becomes the account's claim,
  // so sent back it brings back the own 600 and what the cap adds to them (the 5 % tolerance of the funding: 30), never the 1,000.
  const mixed = [funding(600n), outside(400n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', mint, anyContract))]
  assert.deepEqual(entries((await readEvents(mixed)).own), { 'x/shares': '600' })
  assert.deepEqual(entries((await readEvents([...mixed, inMessage('W1', paysProduct(1_000n, 'x/shares', anyContract)), inMessage('W1', productPays(1_000n, 'rune', act, anyContract))])).own),
    { rune: '630' })
  // A claim of a fill on one of FIN's pairs in a coin no market prices: made units by the rule (docs/ownfunds-made-units.md C5, step 3), in
  // the own share of the account's position there (before: capped, nothing; the design's "claims of fills" row: today nothing, wrong for I1).
  assert.deepEqual(entries((await readEvents([funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(5_000n, 'x/red', { ...act, claim: true as const }, fin))])).own),
    { 'x/red': '5000' })
  // A payout in a later call of its own (no input into that contract in the message): capped.
  assert.deepEqual(entries((await readEvents([funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('C2', productPays(5_000n, 'x/red', act, anyContract))])).own),
    {})
  // Another contract than the one the account paid in the message: capped (it put nothing into that one).
  assert.deepEqual(entries((await readEvents([funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(5_000n, 'x/red', act, anyContract))])).own),
    {})
  // A payout before the debit of the message, and a message that paid only a fee: no input to take a proportion of.
  assert.deepEqual(entries((await readEvents([funding(100n), inMessage('M3', productPays(50n, 'x/red', act)), inMessage('M3', paysProduct(10n))])).own), { rune: '90' })
  assert.deepEqual(entries((await readEvents([funding(100n), inMessage('M2', spendPublicly(1n)), inMessage('M2', productPays(50n, 'x/red', act))])).own), { rune: '99' })
  // Paid in with a third party's value only: nothing of it is own.
  assert.deepEqual(entries((await readEvents([outside(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(5_000n, 'x/red', act, fin))])).own), {})
  // FINAL-REVIEW1-FIX node: the payout no market prices takes nothing of the contribution, so what the contract kept comes back own in a later
  // call (the node cannot tell a partial fill from a whole one without a price); priced value never comes out twice: the x/red sold back on
  // the pair afterwards finds the contribution spent, and the units the rule made carry nothing into a priced coin. FINAL-REVIEW3-FIX node:
  // the kept input and the x/red made from it are one claim (either or): the RUNE back turns the x/red foreign (before: both own).
  const kept = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(5_000n, 'x/red', act, fin)),
    inMessage('C2', productPays(1_000n, 'rune', ownCall, fin))]
  assert.deepEqual(entries((await readEvents(kept)).own), { rune: '1000' })
  assert.deepEqual(entries((await readEvents([...kept, inMessage('S3', paysProduct(5_000n, 'x/red', fin)), inMessage('S3', productPays(1_000n, 'rune', act, fin))])).own),
    { rune: '1000' })
})

/** FINAL-REVIEW1-FIX node: two apps and a vault nobody lists, and a reading's own value as plain entries. */
const appA = thor(42, 32)
const appB = thor(43, 32)
const vault = thor(44, 32)
const plain = (events: FlowEvent[], options: OwnFundsOptions = { prices: MARKETS }) => readEvents(events, options).then(reading => entries(reading.own))

test('FINAL-REVIEW1 node (1): the same-action rule takes the own share of what that very contract was paid in the message, and needs own value paid into it', async () => {
  // (1) Each contract's own share (finding 1, ownFunds.ts:915/1041). A plan of one message: 9,000 own RUNE into THORChain (own first) and a
  // third party's 1,000 into FIN, which pays 5,000 x/red: FIN was paid nothing own, so nothing of the x/red is (before: 4,500 of it).
  const thorchainLeg = [funding(9_000n), outside(1_000n), paysThorchain('S1', 9_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)),
    inMessage('S1', productPays(5_000n, 'x/red', act, fin)), thorchainPays(90n, 'btc-btc', 'S1')]
  assert.deepEqual(await plain(thorchainLeg, { prices: btc100 }), { 'btc-btc': '90' })
  // 1,000 own RUNE kept by contract A and a third party's 1,000 into app B, which pays 5,000 x/red: none of it own; A's 1,000 come back own,
  // once (before: x/red 2,500 and the 1,000 RUNE from 1,000 own).
  const keptLeg = [funding(1_000n), outside(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', appA)), inMessage('S1', paysProduct(1_000n, 'rune', appB)),
    inMessage('S1', productPays(5_000n, 'x/red', act, appB))]
  assert.deepEqual(await plain(keptLeg), {})
  assert.deepEqual(await plain([...keptLeg, inMessage('C2', productPays(1_000n, 'rune', ownCall, appA))]), { rune: '1000' })
  // Two FIN pairs in one plan, the own leg first: the x/red of the pair the third party's value paid is not own (before: 4,500).
  const pairs = [funding(9_000n), outside(1_000n), inMessage('S1', paysProduct(9_000n, 'rune', appA)), inMessage('S1', productPays(90n, 'btc-btc', act, appA)),
    inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(5_000n, 'x/red', act, fin))]
  assert.deepEqual(await plain(pairs, { prices: btc100 }), { 'btc-btc': '90' })
  // The same contract paid own and a third party's value in one message keeps the own proportion of the coin no market prices (2,500).
  assert.deepEqual(await plain([funding(1_000n), outside(1_000n), inMessage('S1', paysProduct(2_000n, 'rune', fin)), inMessage('S1', productPays(5_000n, 'x/red', act, fin))]),
    { 'x/red': '2500' })
})

test('FINAL-REVIEW1 node (2): where a price values the conversion the same action keeps E-53\'s cap; a coin from the rule stays capped when it is converted back', async () => {
  // (2) A price values the conversion: E-53's cap, in the account's own call too (findings 2 and 4, ownFunds.ts:776). 1 RUNE in, 1,000,000
  // RUNE out of the contract in the same message: the 1 RUNE (and the 5 % of it, nothing at one unit), never the 1,000,000.
  const giveaway = [funding(1n), inMessage('S1', paysProduct(1n, 'rune', appA)), inMessage('S1', productPays(1_000_000n, 'rune', act, appA))]
  assert.deepEqual(await plain(giveaway), { rune: '1' })
  assert.deepEqual(decideOwnFunds(await readEvents(giveaway), [{ denom: 'rune', amount: 1_000_000n }]),
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 1n }] })
  // A FIN fill at a giveaway price, both coins priced: 10,000 RUNE in, 50,000 btc-btc (worth 5,000,000 RUNE) out: the market value and 5 %.
  const fill = [funding(10_000n), inMessage('S1', paysProduct(10_000n, 'rune', fin)), inMessage('S1', productPays(50_000n, 'btc-btc', act, fin))]
  assert.deepEqual(await plain(fill, { prices: btc100 }), { 'btc-btc': '105' })
  // A price the reading may not ask for (the lookup bound) or a coin a pool prices but not at this height is no licence: capped (nothing).
  assert.deepEqual(await plain(fill, { prices: btc100, maxPriceLookups: 0 }), {})
  assert.deepEqual(await plain(fill), {})
  // FU-REVIEW4 H1: a vault nobody listed mints 10,000 receipts for 1 USDC (own: a coin no market prices, the owner's rule), then pays 10,000
  // USDC for them: the receipts came from the rule, so their redemption is capped by what the vault holds of the account's own (1 USDC).
  const receiptRoundTrip = [funding(1n, 'usdc'), inMessage('D1', paysProduct(1n, 'usdc', vault)), inMessage('D1', productPays(10_000n, 'x/ghost-vault/usdc', mint, vault)),
    inMessage('W1', paysProduct(10_000n, 'x/ghost-vault/usdc', vault)), inMessage('W1', productPays(10_000n, 'usdc', act, vault))]
  assert.deepEqual(await plain(receiptRoundTrip, { prices: priceTable({ usdc: [1n, 1n] }) }), { usdc: '1' })
  // Two hops: 1 RUNE buys 1,000,000 of a token no market prices at a giveaway (own, the owner's rule), which another contract buys back for
  // 1,000,000,000 RUNE: the token's units came from the rule, so the RUNE is capped there (OWNFUNDS-MADE-UNITS round 2, N1b: at their own
  // basis, the 1 RUNE they were made for, once; before: nothing, that contract holds no own RUNE).
  const twoHops = [funding(1n), inMessage('S1', paysProduct(1n, 'rune', appA)), inMessage('S1', productPays(1_000_000n, 'x/junk', mint, appA)),
    inMessage('S2', paysProduct(1_000_000n, 'x/junk', appB)), inMessage('S2', productPays(1_000_000_000n, 'rune', act, appB))]
  assert.deepEqual(await plain(twoHops), { rune: '1' })
  assert.deepEqual(await plain([...twoHops, inMessage('S3', productPays(1n, 'rune', ownCall, appA))]), { rune: '1' })
  // And parked in a third contract first and taken back: still from the rule (the contract hands back what it was given, as it was).
  const parked = [funding(1n), inMessage('S1', paysProduct(1n, 'rune', appA)), inMessage('S1', productPays(1_000_000n, 'x/junk', mint, appA)),
    inMessage('P1', paysProduct(1_000_000n, 'x/junk', vault)), inMessage('P2', productPays(1_000_000n, 'x/junk', ownCall, vault)),
    inMessage('S2', paysProduct(1_000_000n, 'x/junk', appB)), inMessage('S2', productPays(1_000_000_000n, 'rune', act, appB))]
  assert.deepEqual(await plain(parked), { rune: '1' })
})

test('FINAL-REVIEW1 node (3): what the contract kept of the action\'s input stays in the contribution and comes back own in a later call', async () => {
  // (3) What the contract kept stays the account's own (findings 3 and 5, ownFunds.ts:793). 110 own USDC: 10 swapped into x/red (no market)
  // and 100 left on the same pair in one message; the order retracted later (in a call of its own, or as a claim) comes back own.
  // FINAL-REVIEW3-FIX node: the node cannot tell the swapped 10 from the resting 100 (no price), so the x/red stands for all 110 (either or):
  // the 100 back turn 46 of the 50 x/red foreign (100 of 110, rounded up; before: all 50 stayed own beside the USDC).
  const resting = [funding(110n, 'usdc'), inMessage('S1', paysProduct(10n, 'usdc', fin)), inMessage('S1', paysProduct(100n, 'usdc', fin)),
    inMessage('S1', productPays(50n, 'x/red', act, fin))]
  assert.deepEqual(await plain([...resting, inMessage('C2', productPays(100n, 'usdc', ownCall, fin))]), { usdc: '100', 'x/red': '4' })
  assert.deepEqual(await plain([...resting, inMessage('C2', productPays(100n, 'usdc', claim, fin))]), { usdc: '100', 'x/red': '4' })
  // A limit order of 1,000 own RUNE, 400 x/red filled in the same message, 600 RUNE retracted later: 240 of the x/red turn foreign.
  const order = [funding(1_000n), inMessage('O1', paysProduct(1_000n, 'rune', fin)), inMessage('O1', productPays(400n, 'x/red', act, fin))]
  assert.deepEqual(await plain([...order, inMessage('R1', productPays(600n, 'rune', ownCall, fin))]), { rune: '600', 'x/red': '160' })
  assert.deepEqual(await plain([...order, inMessage('R1', productPays(600n, 'rune', claim, fin))]), { rune: '600', 'x/red': '160' })
  // Refunded in the order's own message instead (what the fill did not take): the 400 x/red stay own.
  assert.deepEqual(await plain([...order, inMessage('O1', productPays(600n, 'rune', act, fin))]), { rune: '600', 'x/red': '400' })
  // A deposit paid with points no market prices, the principal withdrawn later (the points turn foreign); a receipt, a reward claimed later
  // (beyond the yield allowance, 10 of the 1,000 shares turn foreign; a year later the allowance covers it, FINAL-REVIEW3 node (2)).
  const points = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(50n, 'x/points', mint, anyContract))]
  assert.deepEqual(await plain([...points, inMessage('W1', productPays(1_000n, 'rune', ownCall, anyContract))]), { rune: '1000' })
  const receipt = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', mint, anyContract))]
  assert.deepEqual(await plain([...receipt, inMessage('C1', productPays(10n, 'rune', ownCall, anyContract))]), { rune: '10', 'x/shares': '990' })
  // Priced value never comes out twice: after the retract the x/red sold back on the pair finds the contribution spent (nothing more).
  assert.deepEqual(await plain([...order, inMessage('R1', productPays(1_000n, 'rune', ownCall, fin)), inMessage('S2', paysProduct(400n, 'x/red', fin)),
    inMessage('S2', productPays(1_000n, 'rune', act, fin))]), { rune: '1000' })
})

test('FINAL-REVIEW1 node (4): the owner\'s rule as before for coins no market prices (P1, P2), and a fair priced swap', async () => {
  const receipt = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', mint, anyContract))]
  // (4) The owner's rule as before. P1: own x/red from the Reserve (no market prices it) sold on FIN for RUNE in the account's own call, the
  // RUNE above the least return staying: own. P2: an app's receipt for an own deposit: own. A swap at the market price: own.
  const surplus = [funding(5_000n, 'x/red'), inMessage('S1', paysProduct(5_000n, 'x/red', fin)), inMessage('S1', productPays(1_000_000_000n, 'rune', act, fin)),
    paysThorchain('S1', 970_000_000n)]
  // OWNFUNDS-MADE-UNITS round 2: P1 only with the owner's switch on (off by default, docs/ownfunds-made-units.md 4.1).
  assert.deepEqual(await plain(surplus, P1_ON), { rune: '30000000' })
  assert.deepEqual(await plain(surplus), {})
  assert.deepEqual(await plain(receipt), { 'x/shares': '1000' })
  assert.deepEqual(await plain([funding(10_000n), inMessage('S1', paysProduct(10_000n, 'rune', fin)), inMessage('S1', productPays(100n, 'btc-btc', act, fin))], { prices: btc100 }),
    { 'btc-btc': '100' })
  // The x/red refunded unfilled in the same message stays as it came (from the Reserve): sold later it is own again.
  const refunded = [funding(5_000n, 'x/red'), inMessage('S1', paysProduct(5_000n, 'x/red', fin)), inMessage('S1', productPays(1_000n, 'x/red', act, fin)),
    inMessage('S1', productPays(800_000_000n, 'rune', act, fin)), inMessage('S2', paysProduct(1_000n, 'x/red', fin)), inMessage('S2', productPays(200_000_000n, 'rune', act, fin))]
  assert.deepEqual(await plain(refunded, P1_ON), { rune: '1000000000' })
  assert.deepEqual(await plain(refunded), {})
  assert.deepEqual(await plain(refunded.slice(0, 4)), { 'x/red': '1000' })
})

/** FINAL-REVIEW2-FIX node: the sub-wallet paying the Reserve (a shield, or a return of its own value), and the Reserve paying it back. */
const shields = (amount: bigint, denom: string): FlowTransfer =>
  ({ ...transfer(subwallet, undefined, amount, proxy), from: subwallet, coins: [{ denom, amount }], debit: { kind: 'reserve' } })
const withdrawal = (amount: bigint, denom = 'rune'): FlowTransfer => ({ ...transfer(proxy, { kind: 'reserve', withdrawal: true }, amount), coins: [{ denom, amount }] })
/** A Ghost vault's receipt (no market prices it), USDC priced at 1 RUNE, and a payout of a contract on the self-only list. */
const GHOST_RECEIPT = 'x/ghost-vault/usdc'
const usdcPriced: OwnFundsOptions = { prices: priceTable({ usdc: [1n, 1n] }) }
const selfOnlyAct = { ...act, selfOnly: true as const }

test('FINAL-REVIEW2 node (1): a coin no market prices is own by the same-action rule only where the action made it (the contract minted it for the deposit, or a FIN pair filled it); units another contract made never grow a self-only position', async () => {
  // Finding 1 (ownFunds.ts:869): a contract that pays out coins it holds (a third party's receipts, sent there) in the account's own call,
  // 1 RUNE paid in. Before: 1,000,000 receipts own and, redeemed at Rujira's self-only vault, 1,000,000 USDC own. Now capped: nothing.
  const handed = [funding(1n), inMessage('S1', paysProduct(1n, 'rune', appA)), inMessage('S1', productPays(1_000_000n, GHOST_RECEIPT, act, appA))]
  assert.deepEqual(await plain(handed, usdcPriced), {})
  assert.equal(decideOwnFunds(await readEvents(handed, usdcPriced), [{ denom: GHOST_RECEIPT, amount: 1_000_000n }]).granted, false)
  assert.deepEqual(await plain([...handed, inMessage('W1', paysProduct(1_000_000n, GHOST_RECEIPT, vault)),
    inMessage('W1', productPays(1_000_000n, 'usdc', selfOnlyAct, vault))], usdcPriced), {})
  // The same coin paid out by any contract without minting it: capped (before: 5,000 own).
  assert.deepEqual(await plain([funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', anyContract)), inMessage('S1', productPays(5_000n, 'x/red', act, anyContract))]), {})
  // Judge 2: receipts bought on a FIN pair (FIN made them: own, the owner's rule) and redeemed at the self-only vault: the vault paid nothing
  // for them, so its position holds none of the account's own (before: 1,000,000 USDC own); the USDC waits (no price for the receipts).
  const bought = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000_000n, GHOST_RECEIPT, act, fin))]
  assert.deepEqual(await plain(bought, usdcPriced), { [GHOST_RECEIPT]: '1000000' })
  assert.deepEqual(await plain([...bought, inMessage('W1', paysProduct(1_000_000n, GHOST_RECEIPT, vault)),
    inMessage('W1', productPays(1_000_000n, 'usdc', selfOnlyAct, vault))], usdcPriced), {})
  // Judge 1's control: an own deposit at the self-only vault, its receipts (minted, or bound only by the list) redeemed with interest: all own.
  for (const credit of [{ ...selfOnlyAct, minted: true as const }, selfOnlyAct]) {
    const lent = [funding(1_000n, 'usdc'), inMessage('D1', paysProduct(1_000n, 'usdc', vault)), inMessage('D1', productPays(1_000n, GHOST_RECEIPT, credit, vault))]
    assert.deepEqual(await plain(lent, usdcPriced), { [GHOST_RECEIPT]: '1000' })
    assert.deepEqual(await plain([...lent, inMessage('W1', paysProduct(1_000n, GHOST_RECEIPT, vault)), inMessage('W1', productPays(1_010n, 'usdc', selfOnlyAct, vault))], usdcPriced),
      { usdc: '1010' })
  }
  // Judge 1's mixed case: the own deposit's 1,000 receipts and the 1,000,000 handed over, all redeemed: the own deposit and the 5 % (before: 1,001,000).
  const mixed = [funding(1_000n, 'usdc'), funding(1n), inMessage('D1', paysProduct(1_000n, 'usdc', vault)), inMessage('D1', productPays(1_000n, GHOST_RECEIPT, selfOnlyAct, vault)),
    inMessage('S1', paysProduct(1n, 'rune', appA)), inMessage('S1', productPays(1_000_000n, GHOST_RECEIPT, act, appA)),
    inMessage('W1', paysProduct(1_001_000n, GHOST_RECEIPT, vault)), inMessage('W1', productPays(1_001_000n, 'usdc', selfOnlyAct, vault))]
  const own = BigInt((await plain(mixed, usdcPriced)).usdc ?? '0')
  assert.ok(own >= 1_000n && own <= 1_050n, String(own))
})

test('FINAL-REVIEW2 node (2): "no market" only as the price reference knows it from full reads; a reference that cannot say, a price that could not be read, no reference at all: the cap', async () => {
  const receipt = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/shares', mint, anyContract))]
  const surplus = [funding(5_000n, 'x/red'), inMessage('S1', paysProduct(5_000n, 'x/red', fin)), inMessage('S1', productPays(1_000_000_000n, 'rune', act, fin)),
    paysThorchain('S1', 970_000_000n)]
  // The reference knows the whole market (MARKETS): P2 and P1 as the owner decided (P1 with the switch on, OWNFUNDS-MADE-UNITS round 2).
  assert.deepEqual(await plain(receipt), { 'x/shares': '1000' })
  assert.deepEqual(await plain(surplus, P1_ON), { rune: '30000000' })
  // Findings 2 and 5 (ownFunds.ts:631): a reference whose price is undefined and which says nothing more (createThornodePrices on a miss
  // before this fix), one that cannot tell, one that fails, and none at all: no licence (before: own, except the failing one).
  const silent: PriceReference = { async runePrice() { return undefined } }
  const unsure: PriceReference = { ...silent, async noMarket() { return undefined }, async finPair() { return true } }
  const failing: PriceReference = { async runePrice() { throw new Error('timeout') }, async noMarket() { throw new Error('timeout') }, async finPair() { return true } }
  for (const [name, options] of [['silent', { prices: silent }], ['unsure', { prices: unsure }], ['failing', { prices: failing }], ['none', {}]] as Array<[string, OwnFundsOptions]>) {
    assert.deepEqual(await plain(receipt, options), {}, name)
    assert.deepEqual(await plain(surplus, options), {}, name)
  }
  // Judge 1's probe on THORNode's reference (createThornodePrices): FIN prices x/thin at about 1 RUNE (bid 0.99, ask 1.01, ten times the
  // depth); 10,000 RUNE into FIN's pair and 1,000,000 x/thin out in the same own call. Read: capped at the market value. Every read that
  // failed (THORNode's status, pruned bucket ends, FIN's pair list or a book, one of two agreeing references): never the 1,000,000 (before:
  // own and granted).
  const at = <T extends FlowTransfer>(event: T, height: number, index = 0): T => ({ ...event, at: { height, index, event: index } })
  const events = [at(funding(10_000n), 1_100), at(inMessage('S1', paysProduct(10_000n, 'rune', fin)), 1_234), at(inMessage('S1', productPays(1_000_000n, 'x/thin', act, fin)), 1_234, 1)]
  const readAt = (prices?: PriceReference) => {
    const flow = { ...flowOf(events, derived(events)), height: 5_000 }
    return readOwnFunds(flow, accounted(flow), prices ? { prices } : {})
  }
  const book = parseFinBook({ base: [{ price: '1.01', total: String(FIN_MIN_DEPTH_RUNE * 10n) }], quote: [{ price: '0.99', total: String(FIN_MIN_DEPTH_RUNE * 10n) }] })
  type Faults = { tip?: boolean; pools?: boolean; pairs?: boolean; book?: boolean; noPair?: boolean }
  const reference = (faults: Faults = {}) => {
    const pools: ThornodePools = {
      height: async () => { if (faults.tip) throw new Error('ETIMEDOUT'); return 5_000 },
      pools: async height => { if (faults.pools) throw new Error(`Query failed with (38): failed to load state at height ${height}; version does not exist`); return [] },
    }
    const finMarkets: FinMarkets = {
      pairs: async () => { if (faults.pairs) throw new Error('timeout'); return faults.noPair ? [] : [{ contract: fin, base: 'x/thin', quote: 'rune', trusted: true }] },
      book: async () => { if (faults.book) throw new Error('timeout'); return book },
    }
    return createThornodePrices({ pools, fin: finMarkets })
  }
  const healthy = (await readAt(reference())).own.get('x/thin') ?? 0n
  assert.ok(healthy > 10_000n && healthy < 11_000n, String(healthy))
  const faulty: Array<[string, PriceReference]> = [['tip', reference({ tip: true })], ['pruned', reference({ pools: true })], ['pairs', reference({ pairs: true })],
    ['book', reference({ book: true })], ['no pair (no venue)', reference({ noPair: true })], ['one agreeing down', combinePriceReferences([reference(), reference({ tip: true })])!]]
  for (const [name, prices] of faulty) {
    const reading = await readAt(prices)
    assert.ok((reading.own.get('x/thin') ?? 0n) <= healthy, `${name}: ${reading.own.get('x/thin')}`)
    assert.equal(decideOwnFunds(reading, [{ denom: 'x/thin', amount: 1_000_000n }]).granted, false, name)
  }
})

test('FOCUSED-GAP node R1 (F2-8, kept as is): a FIN read that failed holds the surplus for that reading only; the next reading asks again and the owner\'s rule (P1) applies', async () => {
  // The rule's licence comes only from full reads (FINAL-REVIEW2 node (2)). A miss is not remembered: the reference is asked again at the
  // next reading (the node's E-90 admitter after 100 blocks, the client hourly and at other nodes), and the surplus is own once it answers.
  const surplus = [funding(5_000n, 'x/red'), inMessage('S1', paysProduct(5_000n, 'x/red', fin)), inMessage('S1', productPays(1_000_000_000n, 'rune', act, fin)),
    paysThorchain('S1', 970_000_000n)]
  let fails = 1
  const flaky: PriceReference = {
    async runePrice(denom, height) { return MARKETS.runePrice(denom, height) },
    async noMarket(denom, height) { if (fails > 0) { fails -= 1; throw new Error('timeout') } return MARKETS.noMarket!(denom, height) },
    async finPair(contract, height) { return MARKETS.finPair!(contract, height) },
  }
  // OWNFUNDS-MADE-UNITS round 2: P1 is the owner's switch (off by default); this is the switch's retry, so it is on here.
  const first = await readEvents(surplus, { prices: flaky, freeUnitsFinSale: true })
  assert.deepEqual(entries(first.own), {}, 'the read failed: capped')
  assert.equal(decideOwnFunds(first, [{ denom: 'rune', amount: 30_000_000n }]).granted, false)
  const again = await readEvents(surplus, { prices: flaky, freeUnitsFinSale: true })
  assert.deepEqual(entries(again.own), { rune: '30000000' }, 'asked again: own by the owner\'s rule')
  assert.equal(decideOwnFunds(again, [{ denom: 'rune', amount: 30_000_000n }]).granted, true)
})

test('FINAL-REVIEW2 node (3): what a coin no market prices is converted into counts by the rule only on a FIN pair (P1); elsewhere the cap decides, wherever the units were parked, the Reserve included', async () => {
  // Finding 3 (ownFunds.ts:981), judge 1's probe A: an unlisted vault mints 10,000 receipts for 1 USDC (own, P2); shielded into the Reserve
  // and back (as funding or as a withdrawal) they are free; redeemed at the vault for 10,000 USDC: what the vault holds of the account's own
  // (1 USDC). Before: 10,000 own and granted. A fresh sub-wallet funded with the receipts: nothing (before: 10,000).
  // docs/ownfunds-made-units.md D3 and C5 (4.1, "the same for park"): the receipts that left for the Reserve froze the vault's basis, and units
  // that come back free never unlock it: the 1 USDC waits (toward waiting; before the made-units model: 1).
  const deposit = [funding(1n, 'usdc'), inMessage('D1', paysProduct(1n, 'usdc', vault)), inMessage('D1', productPays(10_000n, GHOST_RECEIPT, mint, vault))]
  for (const back of [funding, withdrawal]) {
    const reading = await readEvents([...deposit, shields(10_000n, GHOST_RECEIPT), back(10_000n, GHOST_RECEIPT), inMessage('W1', paysProduct(10_000n, GHOST_RECEIPT, vault)),
      inMessage('W1', productPays(10_000n, 'usdc', act, vault))], usdcPriced)
    assert.deepEqual(entries(reading.own), {}, back.name)
    assert.equal(decideOwnFunds(reading, [{ denom: 'usdc', amount: 10_000n }]).granted, false, back.name)
  }
  assert.deepEqual(await plain([funding(10_000n, GHOST_RECEIPT), inMessage('W1', paysProduct(10_000n, GHOST_RECEIPT, vault)), inMessage('W1', productPays(10_000n, 'usdc', act, vault))],
    usdcPriced), {})
  // Probe B: 1,000,000 x/junk made for 1 RUNE (own, P2), parked in the Reserve, one unit sold to another app for 1,000,000,000 RUNE: capped
  // (nothing; before: own and granted).
  const made = [funding(1n), inMessage('S1', paysProduct(1n, 'rune', appA)), inMessage('S1', productPays(1_000_000n, 'x/junk', mint, appA))]
  const via = await readEvents([...made, shields(1_000_000n, 'x/junk'), funding(1n, 'x/junk'), inMessage('S2', paysProduct(1n, 'x/junk', appB)),
    inMessage('S2', productPays(1_000_000_000n, 'rune', act, appB))])
  assert.deepEqual(entries(via.own), {})
  assert.equal(decideOwnFunds(via, [{ denom: 'rune', amount: 1_000_000_000n }]).granted, false)
  // Free x/red from the Reserve sold to a contract that is no FIN pair: capped (before: 1,000,000,000 own). On FIN's pair (P1): own.
  const sell = (product: string) => [funding(5_000n, 'x/red'), inMessage('S1', paysProduct(5_000n, 'x/red', product)), inMessage('S1', productPays(1_000_000_000n, 'rune', act, product))]
  assert.deepEqual(await plain(sell(anyContract)), {})
  assert.deepEqual(await plain(sell(fin), P1_ON), { rune: '1000000000' })
  assert.deepEqual(await plain(sell(fin)), {})
})

test('FINAL-REVIEW2 node (4): on a Midgard node a coin no pool names is FIN\'s to answer, from FIN\'s recordings: 70 receipts in 70 price buckets are all own; a FIN without recordings stays bounded', async () => {
  // Finding 4 (fundingSources.ts:4166), judge 1's probe D: 70 own deposits into an app, each in its own price bucket, each minting 1,000
  // x/shares in the own call. Before: withFinFallback kept only Midgard's `recorded` (none), so every check was a lookup: 64,000 own.
  const at = <T extends FlowTransfer>(event: T, height: number, index = 0): T => ({ ...event, at: { height, index, event: index } })
  const events: FlowEvent[] = [at(funding(70_000n), 50)]
  for (let i = 0; i < 70; i++) {
    const height = 2_000 + i * PRICE_BUCKET_BLOCKS
    events.push(at(inMessage(`D${i}`, paysProduct(1_000n, 'rune', appA)), height), at(inMessage(`D${i}`, productPays(1_000n, 'x/shares', mint, appA)), height, 1))
  }
  const flow = { ...flowOf(events, derived(events)), height: 1_000_000 }
  const shares = async (prices: PriceReference) => (await readOwnFunds(flow, accounted(flow), { prices })).own.get('x/shares') ?? 0n
  const midgardPools: PriceReference = { async runePrice(denom) { return denom === 'rune' ? { num: 1n, den: 1n } : undefined } }
  const finRecorded: PriceReference = { async runePrice() { return undefined }, recorded: () => true, async noMarket() { return true } }
  assert.equal(await shares(withFinFallback(midgardPools, finRecorded)), 70_000n)
  assert.equal(await shares(withFinFallback(combinePriceReferences([midgardPools, midgardPools])!, finRecorded)), 70_000n)
  // FIN's answers not recorded: each bucket a question, bounded as every price (MAX_PRICE_LOOKUPS): the newest beyond the bound keep the cap.
  const finUnrecorded: PriceReference = { async runePrice() { return undefined }, async noMarket() { return true } }
  assert.equal(await shares(withFinFallback(midgardPools, finUnrecorded)), BigInt(MAX_PRICE_LOOKUPS) * 1_000n)
})

/** FINAL-REVIEW3-FIX node: an AMM that mints a share for a deposit (no FIN pair, not on the self-only list), and a farm that stakes it. */
const bow = thor(45, 32)
const farm = thor(46, 32)
/** A reading with the own part of every debit to the Reserve (what a shield brought in as own), per denomination. */
const shielded = async (events: FlowEvent[], options: OwnFundsOptions) => {
  const reading = await readEvents(events, { ...options, returnDebits: true })
  const fromOwn: Record<string, string> = {}
  for (const debit of reading.reserveDebits ?? []) fromOwn[debit.denom] = String(BigInt(fromOwn[debit.denom] ?? '0') + debit.fromOwn)
  return { own: entries(reading.own), shielded: fromOwn, reading }
}

test('FINAL-REVIEW3 node (1a): a coin the same-action rule made and the input it was made from are one claim, either or: on a FIN pair the input comes back own only with the made units, never beside them', async () => {
  // The reviewer's probe 1 (ownFunds.ts:966), a FIN pair: 1,000 own RUNE buy 1,000 x/thin (no market prices it: own by the rule). One x/thin
  // sold into a third party's 1,000 RUNE bid, in the own call and as a claim later. Before: rune 1,000 and x/thin 999 own from 1,000 RUNE.
  const bought = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  assert.deepEqual(await plain(bought), { 'x/thin': '1000' })
  const sold = await readEvents([...bought, inMessage('S2', paysProduct(1n, 'x/thin', fin)), inMessage('S2', productPays(1_000n, 'rune', act, fin))])
  assert.deepEqual(entries(sold.own), { rune: '1000' })
  assert.equal(decideOwnFunds(sold, [{ denom: 'x/thin', amount: 999n }]).granted, false)
  assert.deepEqual(await plain([...bought, inMessage('S2', paysProduct(1n, 'x/thin', fin)), inMessage('C3', productPays(1_000n, 'rune', claim, fin))]), { rune: '1000' })
  // The same in one message (bought, one unit sold back, the RUNE paid): the same either or.
  assert.deepEqual(await plain([...bought, inMessage('S1', paysProduct(1n, 'x/thin', fin)), inMessage('S1', productPays(1_000n, 'rune', act, fin))]), { rune: '1000' })
})

test('FINAL-REVIEW3 node (1b): the same at an app that mints a receipt: the receipt shielded, the deposit is no longer there to draw on', async () => {
  // The reviewer's probe 2, an AMM (no FIN pair): 1,000 own RUNE deposited, 1,000 shares minted (own by the rule) and shielded in full (they do
  // not wait); then an own swap at the same AMM, 1 USDC in and 1,001 RUNE out after a third party pushed the pool. Before: 1,001 RUNE own.
  const deposit = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', bow)), inMessage('D1', productPays(1_000n, 'x/bow-shares', mint, bow))]
  const pushed = await shielded([...deposit, inMessage('R1', shields(1_000n, 'x/bow-shares')), funding(1n, 'usdc'), inMessage('S1', paysProduct(1n, 'usdc', bow)),
    inMessage('S1', productPays(1_001n, 'rune', act, bow))], usdcPriced)
  // OWNFUNDS-MADE-UNITS round 2 (R1): the shares are made units of an app that is no self-only contract: the Reserve does not take them as
  // own (they take R), and the deposit they stand for is still no longer there to draw on.
  assert.deepEqual([pushed.shielded, pushed.own], [{ 'x/bow-shares': '0' }, { rune: '1' }])
  assert.equal(decideOwnFunds(pushed.reading, [{ denom: 'rune', amount: 1_001n }]).granted, false)
  // Held instead of shielded: the RUNE comes back own and the shares turn foreign (either or).
  const held = await shielded([...deposit, funding(1n, 'usdc'), inMessage('S1', paysProduct(1n, 'usdc', bow)), inMessage('S1', productPays(1_001n, 'rune', act, bow))], usdcPriced)
  assert.deepEqual(held.own, { rune: '1001' })
})

test('FINAL-REVIEW3 node (1c): judge 2\'s rounds: 1,000 own RUNE recycled through an app that mints a receipt never bring out more own value than went in', async () => {
  // Three rounds of: deposit, shares shielded, a pushed swap. Before: 3,000 shares went into the Reserve as own and 1,000 RUNE stayed own.
  // Now the own value out never exceeds the own value in (1,000 RUNE and 3 USDC).
  const rounds: FlowEvent[] = [funding(1_000n)]
  for (let round = 0; round < 3; round++) {
    rounds.push(inMessage(`D${round}`, paysProduct(1_000n, 'rune', bow)), inMessage(`D${round}`, productPays(1_000n, 'x/bow-shares', mint, bow)),
      inMessage(`R${round}`, shields(1_000n, 'x/bow-shares')), funding(1n, 'usdc'), inMessage(`S${round}`, paysProduct(1n, 'usdc', bow)),
      inMessage(`S${round}`, productPays(1_000n, 'rune', act, bow)))
  }
  const recycled = await shielded(rounds, usdcPriced)
  const out = BigInt(recycled.shielded['x/bow-shares'] ?? '0') + BigInt(recycled.own.rune ?? '0')
  assert.ok(out <= 1_003n, `own out ${out}: ${JSON.stringify({ own: recycled.own, shielded: recycled.shielded })}`)
})

test('FINAL-REVIEW3 node (2): the owner\'s rule keeps its own money: a receipt redeemed (held, after the Reserve, after a farm), a refund in the same action, a reward from the yield allowance', async () => {
  const deposit = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', bow)), inMessage('D1', productPays(1_000n, 'x/bow-shares', mint, bow))]
  const redeem = (tx: string) => [inMessage(tx, paysProduct(1_000n, 'x/bow-shares', bow)), inMessage(tx, productPays(1_000n, 'rune', act, bow))]
  // The shares redeemed as they are, or after a farm staked them (the farm's own receipt sent back, the shares paid back one for one: the
  // claim moved with them and comes back with them, `carried`): the deposit comes back own each time. After a C8 move into the Reserve and
  // back (a withdrawal or a funding) the shares are free: docs/ownfunds-made-units.md D3 and C5 (4.1, the park construction) freeze the
  // basis of units that left and never let free units unlock it, so the deposit waits (before the made-units model: 1,000 own; the design's
  // "the same in every tier" for this case contradicts its own C5, which this test follows).
  assert.deepEqual(await plain([...deposit, ...redeem('W1')]), { rune: '1000' })
  for (const back of [funding, withdrawal]) {
    assert.deepEqual(await plain([...deposit, inMessage('R1', shields(1_000n, 'x/bow-shares')), back(1_000n, 'x/bow-shares'), ...redeem('W1')]), {}, back.name)
  }
  const farmed = [...deposit, inMessage('F1', paysProduct(1_000n, 'x/bow-shares', farm)), inMessage('F1', productPays(1_000n, 'x/farm-stake', mint, farm))]
  assert.deepEqual(await plain(farmed), { 'x/farm-stake': '1000' })
  assert.deepEqual(await plain([...farmed, inMessage('U1', paysProduct(1_000n, 'x/farm-stake', farm)), inMessage('U1', productPays(1_000n, 'x/bow-shares', act, farm)),
    ...redeem('W1')]), { rune: '1000' })
  // A FIN swap filled in part: 1,000 RUNE in, 400 x/red out and 600 RUNE refunded in the same message, in either order: all own.
  const swap = (refundFirst: boolean) => {
    const fill = inMessage('S1', productPays(400n, 'x/red', act, fin))
    const refund = inMessage('S1', productPays(600n, 'rune', act, fin))
    return [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), ...(refundFirst ? [refund, fill] : [fill, refund])]
  }
  assert.deepEqual(await plain(swap(false)), { rune: '600', 'x/red': '400' })
  assert.deepEqual(await plain(swap(true)), { rune: '600', 'x/red': '400' })
  // A reward claimed a year after the deposit comes from the position's yield allowance (25 % a year): the shares stay own.
  const at = <T extends FlowTransfer>(event: T, height: number): T => ({ ...event, at: { height, index: 0, event: 0 } })
  const year = Number(BLOCKS_PER_YEAR)
  assert.deepEqual(await plain([at(funding(1_000n), 10), at(inMessage('D1', paysProduct(1_000n, 'rune', bow)), 20), at(inMessage('D1', productPays(1_000n, 'x/bow-shares', mint, bow)), 20),
    at(inMessage('C1', productPays(10n, 'rune', ownCall, bow)), 20 + year)]), { rune: '10', 'x/bow-shares': '1000' })
})

/** POST-REVIEW1-FIX node: one bank send of a contract with several coins (the chain sorts them by denomination: `rune` before `x/…`). */
const productSends = (coins: Array<[bigint, string]>, extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>>, product = fin): FlowTransfer =>
  ({ ...productPays(1n, 'rune', extra, product), coins: coins.map(([amount, denom]) => ({ denom, amount })) })

test('POST-REVIEW1-FIX node (1): made units sent back to their maker and handed back unchanged stay the account\'s own: an ask retracted, the unfilled rest of an ask half filled', async () => {
  // Review 1 (ownFunds.ts:1435): 1,000 own RUNE buy 1,000 x/thin on FIN's pair (own by the rule); an ask of all of them on the same pair, then
  // the ask retracted (an own call or a claim). Before: the ask freed the RUNE input and the x/thin came back as third-party money (own {}).
  const bought = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  const ask = [...bought, inMessage('A2', paysProduct(1_000n, 'x/thin', fin))]
  for (const how of [ownCall, claim]) {
    const name = how === claim ? 'claim' : 'own call'
    assert.deepEqual(await plain([...ask, inMessage('R3', productPays(1_000n, 'x/thin', how, fin))]), { 'x/thin': '1000' }, name)
    // Half filled by a third party, then retracted: the 500 RUNE of the fill and the 500 x/thin left, in either order and in one send.
    // Before: rune 500 only.
    assert.deepEqual(await plain([...ask, inMessage('R3', productPays(500n, 'rune', how, fin)), inMessage('R3', productPays(500n, 'x/thin', how, fin))]),
      { rune: '500', 'x/thin': '500' }, `${name}, fill first`)
    assert.deepEqual(await plain([...ask, inMessage('R3', productPays(500n, 'x/thin', how, fin)), inMessage('R3', productPays(500n, 'rune', how, fin))]),
      { rune: '500', 'x/thin': '500' }, `${name}, rest first`)
    assert.deepEqual(await plain([...ask, inMessage('R3', productSends([[500n, 'rune'], [500n, 'x/thin']], how))]), { rune: '500', 'x/thin': '500' }, `${name}, one send`)
  }
  // Retracted, the x/thin and the RUNE input are one claim again, either or: a later RUNE payout of the pair turns them foreign.
  const back = [...ask, inMessage('R3', productPays(1_000n, 'x/thin', ownCall, fin))]
  assert.deepEqual(await plain([...back, inMessage('C4', productPays(1_000n, 'rune', claim, fin))]), { rune: '1000' })
  // Retracted in part (400 x/thin back): 600 x/thin stay in the pair, the 400 are own; a RUNE payout draws first on the input the 600 stand for.
  assert.deepEqual(await plain([...ask, inMessage('R3', productPays(400n, 'x/thin', ownCall, fin)), inMessage('C4', productPays(600n, 'rune', claim, fin))]),
    { rune: '600', 'x/thin': '400' })
})

test('POST-REVIEW1-FIX node (2), as POST-REVIEW2-FIX node bounds it: a refund beside an older resting bid of the same coin is drawn as the bid\'s first, in every order; the made units stand for their whole input, never less', async () => {
  // Review 1 (ownFunds.ts:1188): a 5,000 own RUNE bid rests on FIN's pair; a market buy with 1,000 RUNE gets 400 RUNE refunded and 1,000 x/thin
  // filled in the same message; later the resting bid is retracted (5,000 RUNE back). Round 1 took the refund off the action's input
  // (`settle`, and `given` with the fill first); review 2 showed that the bank sends cannot tell it from the older bid reduced or retracted in
  // the same message (POST-REVIEW2-FIX node (1)), so the refund is the bid's first: the group stands for 1,000 RUNE, hides 400 of the bid, and
  // the retract turns 170 x/thin foreign (own money that waits, never counted twice). The same in every order, by own call and by claim.
  // POST-REVIEW3-FIX node (review 3, ownFunds.ts:1423): read as the bid's, that payout says the bid paid out in the action's message, and the
  // bid's rest may be what it converted into the x/thin (a bid partly filled, withdrawn beside a new resting bid of 1,000: probe R3 below,
  // HEAD rune 5,000 where 1,400 is right): the x/thin stand for that rest too (4,600 of RUNE, `absorb`), so the retract finds 1,000 RUNE
  // beside them and turns 859 x/thin foreign (own money that waits longer, still never counted twice); 5,600 back: 990 of them.
  const bid = [funding(6_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin))]
  const fill = inMessage('M1', productPays(1_000n, 'x/thin', act, fin))
  const refund = inMessage('M1', productPays(400n, 'rune', act, fin))
  const orders: Array<[string, FlowEvent[]]> = [['fill first', [fill, refund]], ['refund first', [refund, fill]],
    ['one send', [inMessage('M1', productSends([[400n, 'rune'], [1_000n, 'x/thin']], act))]]]
  for (const [name, payouts] of orders) {
    for (const how of [ownCall, claim]) {
      const events = [...bid, inMessage('M1', paysProduct(1_000n, 'rune', fin)), ...payouts, inMessage('R2', productPays(5_000n, 'rune', how, fin))]
      // docs/ownfunds-made-units.md round 1 item 2, Tier 3: the basis is every ordinary RUNE lot at the pair (6,000 less the 400 back: 5,600),
      // so the retract turns ceil(1,000 × 5,000 / 5,600) = 893 x/thin foreign (before the made-units model: 141 left).
      assert.deepEqual(await plain(events), { rune: '5400', 'x/thin': '107' }, `${name}, ${how === claim ? 'claim' : 'own call'}`)
    }
    // 5,600 RUNE back: never both the input and the x/thin made of it (rune 6,000; Tier 3 leaves no x/thin, before: 10).
    const later = await plain([...bid, inMessage('M1', paysProduct(1_000n, 'rune', fin)), ...payouts, inMessage('R2', productPays(5_600n, 'rune', ownCall, fin))])
    assert.deepEqual(later, { rune: '6000' }, name)
  }
  // With no older position of that coin the refund leaves the action's input, in every order: the group stands for the 600 the pair kept, so
  // a later claim of 1,000 RUNE finds those 600 only by turning the x/thin foreign (either or), and the 5 % beside them.
  for (const [name, payouts] of orders) {
    const alone = [funding(1_000n), inMessage('M1', paysProduct(1_000n, 'rune', fin)), ...payouts]
    assert.deepEqual(await plain(alone), { rune: '400', 'x/thin': '1000' }, name)
    assert.deepEqual(await plain([...alone, inMessage('C2', productPays(1_000n, 'rune', claim, fin))]), { rune: '1030' }, `${name}, claim`)
  }
})

test('POST-REVIEW1-FIX node (3): made units sent back with part handed back in the same call are either or with the input they stand for, in every order', async () => {
  // Review 1 (ownFunds.ts:1019): 1,000 own RUNE buy 1,000 x/thin (own by the rule); in one later own call all 1,000 go back to the pair, 500 come
  // back unfilled and the 500 sold pay 2,000 RUNE. Before, rest first: rune 1,000 and x/thin 500 own from 1,000 RUNE (both).
  const bought = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  const sell = (sent: bigint, rest: bigint, proceeds: bigint, order: 'rest first' | 'proceeds first' | 'one send') => {
    const back = inMessage('M2', productPays(rest, 'x/thin', act, fin))
    const paid = inMessage('M2', productPays(proceeds, 'rune', act, fin))
    const payouts = order === 'one send' ? [inMessage('M2', productSends([[proceeds, 'rune'], [rest, 'x/thin']], act))] : order === 'rest first' ? [back, paid] : [paid, back]
    return [...bought, inMessage('M2', paysProduct(sent, 'x/thin', fin)), ...payouts]
  }
  /** Either the units back stay own and the RUNE is the input of the units sold (and 5 %), or the RUNE is the whole input (and 5 %) and they are foreign. */
  const eitherOr = (own: Record<string, string>, rest: bigint, sold: bigint, label: string) => {
    const rune = BigInt(own.rune ?? '0')
    const made = BigInt(own['x/thin'] ?? '0')
    const kept = made === rest && rune <= sold + (sold * 5n) / 100n
    const turned = made === 0n && rune <= 1_050n
    assert.ok(kept || turned, `${label}: ${JSON.stringify(own)}`)
  }
  for (const order of ['rest first', 'proceeds first', 'one send'] as const) {
    eitherOr(await plain(sell(1_000n, 500n, 2_000n, order)), 500n, 500n, `500 back, 500 sold for 2,000, ${order}`)
    eitherOr(await plain(sell(1_000n, 999n, 2_000_000n, order)), 999n, 1n, `999 back, 1 sold for 2,000,000, ${order}`)
  }
  // The honest case: 500 back, 500 sold for 500 RUNE: both own, in either order.
  for (const order of ['rest first', 'proceeds first', 'one send'] as const) {
    assert.deepEqual(await plain(sell(1_000n, 500n, 500n, order)), { rune: '500', 'x/thin': '500' }, order)
  }
  // All sold, none back: the whole input and its 5 %, the x/thin gone.
  assert.deepEqual(await plain([...bought, inMessage('M2', paysProduct(1_000n, 'x/thin', fin)), inMessage('M2', productPays(2_000n, 'rune', act, fin))]), { rune: '1050' })
  // Moved through the Reserve the x/thin are free; sold on the pair in an own call they bring back what the book pays (P1), and the RUNE input
  // they stood for leaves with them: a later claim of the pair finds nothing (the rule's payout makes the parked units' input the action's).
  const free = [...bought, inMessage('R1', shields(1_000n, 'x/thin')), funding(1_000n, 'x/thin'), inMessage('M2', paysProduct(1_000n, 'x/thin', fin)),
    inMessage('M2', productPays(1_000n, 'rune', act, fin))]
  assert.deepEqual(await plain(free, P1_ON), { rune: '1000' })
  assert.deepEqual(await plain([...free, inMessage('C3', productPays(1_000n, 'rune', claim, fin))], P1_ON), { rune: '1000' })
  // OWNFUNDS-MADE-UNITS round 2: P1 off by default (docs/ownfunds-made-units.md 4.1): the RUNE waits, in the call and in a later claim.
  assert.deepEqual(await plain(free), {})
  assert.deepEqual(await plain([...free, inMessage('C3', productPays(1_000n, 'rune', claim, fin))]), {})
})

test('POST-REVIEW2-FIX node (1): an older position\'s payout of the same coin in the message of a fill never empties the input the made units stand for, in every order', async () => {
  // Review 2 (ownFunds.ts:1319 `settle`, 1353 `given`). P6: an older FIN range holds 5,000 own RUNE; one plan message puts 1,000 own RUNE into a
  // new range and withdraws the older one (4,000 RUNE and 1,000 x/thin back). The new range is withdrawn later (1,000 RUNE); the own x/thin go
  // to the Reserve; then a third party's 1,000 x/thin are sold on the pair for 1,000 RUNE in an own call. Before: rune 6,000 own (the third
  // party's 1,000 RUNE counted as own: the made x/thin and the input they were made from both counted).
  const plan = (payouts: FlowEvent[]) => [funding(6_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin)), inMessage('M1', paysProduct(1_000n, 'rune', fin)), ...payouts]
  const ranges: Array<[string, FlowEvent[]]> = [
    ['one send', [inMessage('M1', productSends([[4_000n, 'rune'], [1_000n, 'x/thin']], act))]],
    ['rune first', [inMessage('M1', productPays(4_000n, 'rune', act, fin)), inMessage('M1', productPays(1_000n, 'x/thin', act, fin))]],
    ['x/thin first', [inMessage('M1', productPays(1_000n, 'x/thin', act, fin)), inMessage('M1', productPays(4_000n, 'rune', act, fin))]]]
  for (const [name, payouts] of ranges) {
    // docs/ownfunds-made-units.md round 2 item 1, Tier 3: the basis is the 2,000 ordinary RUNE left at the pair, so the new range's 1,000
    // back turns half the x/thin foreign (before the made-units model: x/thin 1,000).
    const closed = [...plan(payouts), inMessage('C2', productPays(1_000n, 'rune', ownCall, fin))]
    assert.deepEqual(await plain(closed), { rune: '5000', 'x/thin': '500' }, name)
    assert.deepEqual(await plain([...closed, inMessage('R3', shields(1_000n, 'x/thin')), outside(1_000n, 'x/thin'), inMessage('S4', paysProduct(1_000n, 'x/thin', fin)),
      inMessage('S4', productPays(1_000n, 'rune', act, fin))]), { rune: '5000' }, `${name}: a third party's x/thin sold`)
  }
  // P1: a resting 5,000 own RUNE bid; one message puts 1,000 own RUNE in (filled at once) and retracts the bid (5,000 RUNE and 1,000 x/thin
  // back). A later claim of 1,000 RUNE comes only by turning the x/thin foreign. Before: rune 6,000 and x/thin 1,000 own, in every order.
  const bid = [funding(6_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin)), inMessage('M1', paysProduct(1_000n, 'rune', fin))]
  const fill = inMessage('M1', productPays(1_000n, 'x/thin', act, fin))
  const retract = inMessage('M1', productPays(5_000n, 'rune', act, fin))
  const orders: Array<[string, FlowEvent[]]> = [['one send', [inMessage('M1', productSends([[5_000n, 'rune'], [1_000n, 'x/thin']], act))]],
    ['retract first', [retract, fill]], ['fill first', [fill, retract]]]
  for (const [name, payouts] of orders) {
    assert.deepEqual(await plain([...bid, ...payouts]), { rune: '5000', 'x/thin': '1000' }, name)
    assert.deepEqual(await plain([...bid, ...payouts, inMessage('C2', productPays(1_000n, 'rune', claim, fin))]), { rune: '6000' }, `${name}: a later claim`)
    assert.deepEqual(await plain([...bid, ...payouts, inMessage('R2', shields(1_000n, 'x/thin')), outside(1_000n, 'x/thin'), inMessage('S3', paysProduct(1_000n, 'x/thin', fin)),
      inMessage('S3', productPays(1_000n, 'rune', act, fin))]), { rune: '5000' }, `${name}: a third party's x/thin sold`)
  }
})

test('POST-REVIEW2-FIX node (2): parked units a rule payout released come back own when their unfilled rest comes back later in the same message; a buy beside an ask keeps its fill', async () => {
  // Review 2 (ownFunds.ts:1325): 1,000 own RUNE buy 1,000 x/thin on FIN's pair (a group); the x/thin go through the Reserve and come back free;
  // in one own call the 1,000 free x/thin are market-sold: 600 fill for 600 RUNE and 400 come back unfilled. Before, the proceeds first or in
  // one send (the chain sorts rune before x/…): rune 600 own and the 400 x/thin foreign.
  const bought = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('R1', shields(1_000n, 'x/thin')), funding(1_000n, 'x/thin')]
  const refund = inMessage('M2', productPays(400n, 'x/thin', act, fin))
  const proceeds = inMessage('M2', productPays(600n, 'rune', act, fin))
  const sells: Array<[string, FlowEvent[]]> = [['refund first', [refund, proceeds]], ['proceeds first', [proceeds, refund]],
    ['one send', [inMessage('M2', productSends([[600n, 'rune'], [400n, 'x/thin']], act))]]]
  // OWNFUNDS-MADE-UNITS round 2: the 600 RUNE the free units fetched are own only with P1 on (off by default, docs 4.1); the 400 back either way.
  for (const [p1, options, expected] of [['P1 on', P1_ON, { rune: '600', 'x/thin': '400' }], ['P1 off', undefined, { 'x/thin': '400' }]] as const) {
    for (const [name, payouts] of sells) {
      const sold = [...bought, inMessage('M2', paysProduct(1_000n, 'x/thin', fin)), ...payouts]
      assert.deepEqual(await plain(sold, options), expected, `${p1}, ${name}`)
      // The 400 back are free units (they went through the Reserve): free units never unlock the frozen basis of the units that left
      // (docs/ownfunds-made-units.md C5, 4.1 "the same for park"), so a later claim of 400 RUNE counts nothing and the 400 stay own.
      // Before the made-units model: rune 1,000 (the free units parked, and the frozen basis drawn through them).
      assert.deepEqual(await plain([...sold, inMessage('C3', productPays(400n, 'rune', claim, fin))], options), expected, `${p1}, ${name}: a later claim`)
      // Sent back again and retracted, they stay own (parked and handed back).
      assert.deepEqual(await plain([...sold, inMessage('A3', paysProduct(400n, 'x/thin', fin)), inMessage('A4', productPays(400n, 'x/thin', ownCall, fin))], options),
        expected, `${p1}, ${name}: sent back and retracted`)
    }
  }
  // One message: an ask of the 1,000 own made x/thin and a buy of 500 x/thin with 500 own RUNE; the ask comes back unfilled. Before: x/thin 1,000
  // own of 1,500 in every order (the 500 bought were capped as the ask's units).
  const made = [funding(1_500n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  const buy = inMessage('M2', productPays(500n, 'x/thin', act, fin))
  const ask = inMessage('M2', productPays(1_000n, 'x/thin', act, fin))
  const plans: Array<[string, FlowEvent[]]> = [['fill first', [buy, ask]], ['ask first', [ask, buy]], ['one send', [inMessage('M2', productSends([[1_500n, 'x/thin']], act))]]]
  for (const [name, payouts] of plans) {
    const both = [...made, inMessage('M2', paysProduct(1_000n, 'x/thin', fin)), inMessage('M2', paysProduct(500n, 'rune', fin)), ...payouts]
    assert.deepEqual(await plain(both), { 'x/thin': '1500' }, name)
    // Either or: a later claim of the 1,500 RUNE input turns the x/thin foreign (what stays is inside the 5 % budget).
    const claimed = await plain([...both, inMessage('C3', productPays(1_500n, 'rune', claim, fin))])
    assert.ok(BigInt(claimed.rune ?? '0') + BigInt(claimed['x/thin'] ?? '0') <= 1_575n, `${name}: ${JSON.stringify(claimed)}`)
  }
  // Units given up stay capped: an ask of the made units filled first (the RUNE drawn on their input), then 999 x/thin back in the same
  // message beside a 500 RUNE buy: never both the RUNE and the units (round 1 item 3).
  const filled = await plain([...made, inMessage('M2', paysProduct(1_000n, 'x/thin', fin)), inMessage('M2', paysProduct(500n, 'rune', fin)),
    inMessage('M2', productPays(2_000_000n, 'rune', act, fin)), inMessage('M2', productPays(999n, 'x/thin', act, fin))])
  assert.deepEqual(filled, { rune: '1575' })
})

/**
 * POST-REVIEW3-FIX node: review 3's three ownFunds findings, each against the probe that showed it (reports/final-audit-2026-11-18,
 * JUDGE1-repeat-buy-older-group, JUDGE1-made-units-small-input, JUDGE1-rule-payout-older-range).
 */
test('POST-REVIEW3-FIX node (1): a repeat buy or deposit beside an older, fully converted made group gives its refund back from its own input, in every order, shielded first or not', async () => {
  // Review 3 (ownFunds.ts:1459): the narrowed refund counted the input an older made group hides as the contract's other contribution, so
  // with the fill or the mint read before the refund nothing was given back and the refund was drawn through `convert`: a repeat FIN buy
  // (1,000 then 1,000 RUNE, 600 x/thin filled and 400 RUNE back) read x/thin 1,200 of 1,600 (200 of 600 with the earlier units shielded).
  type Order = 'fill first' | 'refund first' | 'one send'
  const finRepeat = (order: Order, shieldFirst: boolean) => {
    const earlier: FlowEvent[] = [funding(2_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
    if (shieldFirst) earlier.push(inMessage('R1', shields(1_000n, 'x/thin')))
    const fill = inMessage('M2', productPays(600n, 'x/thin', act, fin))
    const refund = inMessage('M2', productPays(400n, 'rune', act, fin))
    const payouts = order === 'one send' ? [inMessage('M2', productSends([[400n, 'rune'], [600n, 'x/thin']], act))] : order === 'fill first' ? [fill, refund] : [refund, fill]
    return [...earlier, inMessage('M2', paysProduct(1_000n, 'rune', fin)), ...payouts]
  }
  for (const order of ['fill first', 'refund first', 'one send'] as Order[]) {
    assert.deepEqual(await plain(finRepeat(order, false)), { rune: '400', 'x/thin': '1600' }, order)
    assert.deepEqual(await plain(finRepeat(order, true)), { rune: '400', 'x/thin': '600' }, `${order}, the earlier units shielded`)
  }
  // An app that mints a receipt (no FIN pair): the same with the mint before the refund (before: x/shares 1,200 and 200).
  const appRepeat = (order: 'mint first' | 'refund first', shieldFirst: boolean) => {
    const earlier: FlowEvent[] = [funding(2_000n), inMessage('D1', paysProduct(1_000n, 'rune', bow)), inMessage('D1', productPays(1_000n, 'x/shares', mint, bow))]
    if (shieldFirst) earlier.push(inMessage('R1', shields(1_000n, 'x/shares')))
    const minted = inMessage('D2', productPays(600n, 'x/shares', mint, bow))
    const refund = inMessage('D2', productPays(400n, 'rune', act, bow))
    return [...earlier, inMessage('D2', paysProduct(1_000n, 'rune', bow)), ...(order === 'mint first' ? [minted, refund] : [refund, minted])]
  }
  for (const order of ['mint first', 'refund first'] as const) {
    assert.deepEqual(await plain(appRepeat(order, false)), { rune: '400', 'x/shares': '1600' }, order)
    assert.deepEqual(await plain(appRepeat(order, true)), { rune: '400', 'x/shares': '600' }, `${order}, the earlier receipts shielded`)
  }
  // An older group whose input still rests: an earlier order of 1,000 RUNE half filled (500 x/thin), 500 RUNE resting; one message buys
  // again (600 x/thin, 400 RUNE back) and retracts it (500 RUNE). The bank sends do not say whose RUNE is whose: the two groups become one
  // (`merge`), so the 1,100 x/thin stand for the 1,100 RUNE both orders converted, in every order. Before: x/thin 650 or 900 by the order.
  const older = [funding(2_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(500n, 'x/thin', act, fin))]
  const orders: Array<[string, FlowEvent[]]> = [
    ['fill, refund, retract', [inMessage('M2', productPays(600n, 'x/thin', act, fin)), inMessage('M2', productPays(400n, 'rune', act, fin)), inMessage('M2', productPays(500n, 'rune', act, fin))]],
    ['retract, fill, refund', [inMessage('M2', productPays(500n, 'rune', act, fin)), inMessage('M2', productPays(600n, 'x/thin', act, fin)), inMessage('M2', productPays(400n, 'rune', act, fin))]],
    ['one send', [inMessage('M2', productSends([[900n, 'rune'], [600n, 'x/thin']], act))]],
  ]
  for (const [name, payouts] of orders) {
    const both = [...older, inMessage('M2', paysProduct(1_000n, 'rune', fin)), ...payouts]
    assert.deepEqual(await plain(both), { rune: '900', 'x/thin': '1100' }, name)
    // 500 of them sold back on the pair for 500 RUNE: own; the 600 left stand for the 600 RUNE still in the group (before: 150 or 400 left).
    const sold = [...both, inMessage('S3', paysProduct(500n, 'x/thin', fin)), inMessage('S3', productPays(500n, 'rune', act, fin))]
    assert.deepEqual(await plain(sold), { rune: '1400', 'x/thin': '600' }, `${name}, 500 sold back`)
    // Then the other 600 shielded and a third party's 500 x/thin sold on the pair in an own call: nothing of it own. Before, and with the
    // refund off the action's input alone (no merge, every order): the older group stood for 1,000 RUNE at 2 a unit and the 500 sold back
    // drew only half of it, leaving 250 units parked that the pair had converted, so the third party's 500 RUNE counted own in part or whole.
    assert.deepEqual(await plain([...sold, inMessage('R4', shields(600n, 'x/thin')), outside(500n, 'x/thin'), inMessage('S5', paysProduct(500n, 'x/thin', fin)),
      inMessage('S5', productPays(500n, 'rune', act, fin))]), { rune: '1400' }, `${name}, 500 sold back, the rest shielded, a third party's x/thin sold`)
    // Or a claim of 600 RUNE beside the 600 x/thin: either or (before: x/thin 10, 15 or 150 beside the 600 RUNE).
    assert.deepEqual(await plain([...sold, inMessage('C5', productPays(600n, 'rune', claim, fin))]), { rune: '2000' }, `${name}, 500 sold back, a claim of 600`)
    // Shielded, a third party's 1,100 x/thin sold on the pair in an own call: nothing of it own (the group's input only with its units).
    assert.deepEqual(await plain([...both, inMessage('R3', shields(1_100n, 'x/thin')), outside(1_100n, 'x/thin'), inMessage('S4', paysProduct(1_100n, 'x/thin', fin)),
      inMessage('S4', productPays(1_100n, 'rune', act, fin))]), { rune: '900' }, `${name}, a third party's x/thin sold`)
  }
  // An ask of 300 of the earlier units in the same message as the repeat buy, back unfilled after the fill (a release the rule decided, then
  // its rest): the refund still leaves the input, in every order (before: x/thin 1,200 with the fill first).
  const bought = [funding(2_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('M2', paysProduct(1_000n, 'rune', fin)), inMessage('M2', paysProduct(300n, 'x/thin', fin))]
  const fill = inMessage('M2', productPays(600n, 'x/thin', act, fin))
  const refund = inMessage('M2', productPays(400n, 'rune', act, fin))
  const rest = inMessage('M2', productPays(300n, 'x/thin', act, fin))
  for (const [name, payouts] of [['fill, refund, rest', [fill, refund, rest]], ['fill, rest, refund', [fill, rest, refund]], ['refund, fill, rest', [refund, fill, rest]],
    ['one send', [inMessage('M2', productSends([[400n, 'rune'], [900n, 'x/thin']], act))]]] as Array<[string, FlowEvent[]]>) {
    assert.deepEqual(await plain([...bought, ...payouts]), { rune: '400', 'x/thin': '1600' }, `ask beside the buy, ${name}`)
    assert.deepEqual(await plain([...bought, ...payouts, inMessage('S3', paysProduct(800n, 'x/thin', fin)), inMessage('S3', productPays(800n, 'rune', act, fin)),
      inMessage('C4', productPays(800n, 'rune', claim, fin))]), { rune: '2000' }, `ask beside the buy, ${name}: 800 sold back, a claim of 800`)
  }
})

test('POST-REVIEW3-FIX node (2): made units in the message of an older position\'s payout of the input\'s coin stand for that position\'s rest too, so an input smaller than its converted part leaves none of it ordinary', async () => {
  // Review 3 (ownFunds.ts:1423), P6 with a small input: an older 5,000 RUNE range converted 1,000 RUNE into 1,000 x/thin; one plan puts
  // `input` own RUNE into a new range and withdraws the older one (4,000 RUNE and 1,000 x/thin). The rule counts the x/thin own from the
  // new input, and they stood for that input alone: 1,000 less the input of the older range's RUNE stayed ordinary, and after the new range
  // came back and the own x/thin left for the Reserve, a third party's x/thin sold on the pair in an own call drew it own (input 1: 999 over,
  // input 100: 900). Right: 4,000 + input own RUNE at the end, in every order.
  type Order = 'one send' | 'rune first' | 'x/thin first'
  const planOf = (input: bigint, order: Order): FlowEvent[] => {
    const pays = order === 'one send'
      ? [inMessage('M1', productSends([[4_000n, 'rune'], [1_000n, 'x/thin']], act))]
      : order === 'rune first'
        ? [inMessage('M1', productPays(4_000n, 'rune', act)), inMessage('M1', productPays(1_000n, 'x/thin', act))]
        : [inMessage('M1', productPays(1_000n, 'x/thin', act)), inMessage('M1', productPays(4_000n, 'rune', act))]
    return [funding(5_000n + input), inMessage('B0', paysProduct(5_000n)), inMessage('M1', paysProduct(input)), ...pays]
  }
  for (const input of [1n, 100n, 500n, 1_000n]) {
    for (const order of ['one send', 'rune first', 'x/thin first'] as Order[]) {
      const plan = planOf(input, order)
      const closed = [...plan, inMessage('C2', productPays(input, 'rune', ownCall))]
      const last = [...closed, inMessage('R3', shields(1_000n, 'x/thin')), outside(1_000n, 'x/thin'), inMessage('S4', paysProduct(1_000n, 'x/thin')),
        inMessage('S4', productPays(1_000n, 'rune', act))]
      const name = `input ${input}, ${order}`
      assert.deepEqual(await plain(plan), { rune: '4000', 'x/thin': '1000' }, name)
      // docs/ownfunds-made-units.md round 3 item 2, Tier 3: the basis is the older range's 1,000 converted RUNE and the input, so the input
      // back turns its share of the x/thin foreign: 999, 909, 666, 500 left (before the made-units model: 1,000).
      const left = { 1: 999n, 100: 909n, 500: 666n, 1000: 500n }[Number(input)]!
      assert.deepEqual(await plain(closed), { rune: String(4_000n + input), 'x/thin': String(left) }, `${name}: the new range withdrawn`)
      assert.deepEqual(await plain(last), { rune: String(4_000n + input) }, `${name}: a third party's x/thin sold`)
    }
  }
  // Only the input's coins: an older USDC position (priced) partly withdrawn in the message of the fill links nothing to the made units, so
  // the rest of it comes back own later beside them.
  const usdc = [funding(1_000n), funding(2_000n, 'usdc'), inMessage('O0', paysProduct(2_000n, 'usdc', fin)), inMessage('M1', paysProduct(1_000n, 'rune', fin)),
    inMessage('M1', productPays(1_000n, 'x/thin', act, fin)), inMessage('M1', productPays(1_000n, 'usdc', act, fin)), inMessage('W2', productPays(1_000n, 'usdc', ownCall, fin))]
  assert.deepEqual(await plain(usdc, usdcPriced), { usdc: '2000', 'x/thin': '1000' })
  const shieldedFirst = [...usdc.slice(0, -1), inMessage('R2', shields(1_000n, 'x/thin')), usdc[usdc.length - 1]!]
  assert.deepEqual(await plain(shieldedFirst, usdcPriced), { usdc: '2000' }, 'the made units shielded first: the USDC rest stays ordinary')
  // The same message read the other way (POST-REVIEW1-FIX node (2)): an older 5,000 RUNE bid partly filled (4,600 RUNE into 1,000 x/thin) is
  // withdrawn (400 RUNE and the x/thin) beside a new resting bid of 1,000 RUNE; the new bid withdrawn, the own x/thin shielded, a third
  // party's 4,600 x/thin sold on the pair in an own call. Right: 1,400 own RUNE (before: 5,000).
  const bid = [funding(6_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin)), inMessage('M1', paysProduct(1_000n, 'rune', fin))]
  for (const [name, payouts] of [['x/thin first', [inMessage('M1', productPays(1_000n, 'x/thin', act, fin)), inMessage('M1', productPays(400n, 'rune', act, fin))]],
    ['rune first', [inMessage('M1', productPays(400n, 'rune', act, fin)), inMessage('M1', productPays(1_000n, 'x/thin', act, fin))]],
    ['one send', [inMessage('M1', productSends([[400n, 'rune'], [1_000n, 'x/thin']], act))]]] as Array<[string, FlowEvent[]]>) {
    assert.deepEqual(await plain([...bid, ...payouts, inMessage('W2', productPays(1_000n, 'rune', ownCall, fin)), inMessage('R3', shields(1_000n, 'x/thin')),
      outside(4_600n, 'x/thin'), inMessage('S4', paysProduct(4_600n, 'x/thin', fin)), inMessage('S4', productPays(4_600n, 'rune', act, fin))]), { rune: '1400' }, name)
  }
})

test('POST-REVIEW3-FIX node (3): a rule payout in a coin the action did not pay takes an older position\'s payout of that coin in the same message off the contribution', async () => {
  // Review 3 (ownFunds.ts:1444): 5,000 own RUNE in an older range on the pair, 1 free x/thin from the Reserve; one own message sells the 1
  // x/thin (1 RUNE) and withdraws the range (5,000 RUNE). The rule counts all 5,001 RUNE own (the free x/thin) and took nothing off the
  // contribution, so the range's principal stayed there: a third party's 5,000 x/thin sold on the pair in an own call counted 5,000 RUNE
  // own a second time (10,001), also after the own RUNE left for the Reserve (5,000), and a 5,000 RUNE shield was granted.
  const start = [funding(5_000n), funding(1n, 'x/thin'), inMessage('B0', paysProduct(5_000n))]
  const orders: Array<[string, FlowEvent[]]> = [['one send', [inMessage('M1', productSends([[5_001n, 'rune']], act))]],
    ['range first', [inMessage('M1', productPays(5_000n, 'rune', act)), inMessage('M1', productPays(1n, 'rune', act))]],
    ['proceeds first', [inMessage('M1', productPays(1n, 'rune', act)), inMessage('M1', productPays(5_000n, 'rune', act))]]]
  for (const [name, payouts] of orders) {
    const plan = [...start, inMessage('M1', paysProduct(1n, 'x/thin')), ...payouts]
    assert.deepEqual(await plain(plan), { rune: '5001' }, name)
    assert.deepEqual(await plain([...plan, outside(5_000n, 'x/thin'), inMessage('S2', paysProduct(5_000n, 'x/thin')), inMessage('S2', productPays(5_000n, 'rune', act))]),
      { rune: '5001' }, `${name}: a third party's x/thin sold`)
    const away = [...plan, inMessage('R2', shields(5_001n, 'rune'))]
    assert.deepEqual(await plain([...away, outside(5_000n, 'x/thin'), inMessage('S3', paysProduct(5_000n, 'x/thin')), inMessage('S3', productPays(5_000n, 'rune', act))]),
      {}, `${name}: own RUNE to the Reserve, a third party's x/thin sold`)
    assert.deepEqual(await plain([...away, outside(5_000n, 'x/thin'), inMessage('A3', paysProduct(5_000n, 'x/thin')), inMessage('C4', productPays(5_000n, 'rune', claim))]),
      {}, `${name}: a third party's x/thin as an ask, claimed`)
    assert.deepEqual(await plain([...away, inMessage('C4', productPays(5_000n, 'rune', claim))]), {}, `${name}: a claim`)
  }
  // Through the book only: an ask of the other free x/thin filled by a third party for 5,000 RUNE and claimed. Before: granted.
  const book = [funding(5_000n), funding(2n, 'x/thin'), inMessage('B0', paysProduct(5_000n)), inMessage('M1', paysProduct(1n, 'x/thin')),
    inMessage('M1', productSends([[5_001n, 'rune']], act)), inMessage('R2', shields(5_001n, 'rune')), inMessage('A3', paysProduct(1n, 'x/thin')),
    inMessage('C4', productPays(5_000n, 'rune', claim))]
  assert.deepEqual(await plain(book), {})
  assert.equal(decideOwnFunds(await readEvents(book), [{ denom: 'rune', amount: 5_000n }]).granted, false)
  // Controls, as before: the range withdrawn in its own call (alone, or after the sale) and a range withdrawn in a message that paid RUNE.
  const alone = [...start, inMessage('W1', productPays(5_000n, 'rune', ownCall))]
  assert.deepEqual(await plain(alone), { rune: '5000', 'x/thin': '1' })
  // The one free x/thin among the 5,000 sold: 1 RUNE with P1 on; nothing with P1 off (OWNFUNDS-MADE-UNITS round 2, docs 4.1).
  const soldAfter = [...alone, inMessage('R2', shields(5_000n, 'rune')), outside(5_000n, 'x/thin'), inMessage('S3', paysProduct(5_000n, 'x/thin')),
    inMessage('S3', productPays(5_000n, 'rune', act))]
  assert.deepEqual(await plain(soldAfter, P1_ON), { rune: '1' })
  assert.deepEqual(await plain(soldAfter), {})
  const after = [...start, inMessage('M1', paysProduct(1n, 'x/thin')), inMessage('M1', productPays(1n, 'rune', act)), inMessage('W2', productPays(5_000n, 'rune', ownCall))]
  assert.deepEqual(await plain(after), { rune: '5001' })
  assert.deepEqual(await plain([...after, inMessage('R2', shields(5_001n, 'rune')), outside(5_000n, 'x/thin'), inMessage('S3', paysProduct(5_000n, 'x/thin')),
    inMessage('S3', productPays(5_000n, 'rune', act))]), {})
  const paid = [funding(5_001n), inMessage('B0', paysProduct(5_000n)), inMessage('M1', paysProduct(1n)), inMessage('M1', productPays(1n, 'x/thin', act)),
    inMessage('M1', productPays(5_000n, 'rune', act))]
  assert.deepEqual(await plain(paid), { rune: '5000', 'x/thin': '1' })
  const gc = [funding(5_000n), funding(2n, 'x/thin'), inMessage('B0', paysProduct(5_000n)), inMessage('M1', paysProduct(1n, 'x/thin')),
    inMessage('M1', productPays(1n, 'rune', act)), inMessage('W2', productPays(5_000n, 'rune', ownCall)), inMessage('R2', shields(5_001n, 'rune')),
    inMessage('A3', paysProduct(1n, 'x/thin')), inMessage('C4', productPays(5_000n, 'rune', claim))]
  assert.deepEqual(await plain(gc), {})
  assert.equal(decideOwnFunds(await readEvents(gc), [{ denom: 'rune', amount: 5_000n }]).granted, false)
})

test('POST-REVIEW4-FIX node (1): a buy\'s payout beside an own resting order of the coin it bought stands for the buy\'s input and that order\'s units, either or, so once the units left a later payout draws neither', async () => {
  // Review 4 (ownFunds.ts:1527): 1,000 free x/thin (the Reserve) rest as an own ask on the pair; one own message pays 500 RUNE and gets
  // 500 x/thin. The bank sends do not say whether the buy filled the own ask (the 500 RUNE then rest in the ask) or a third party's (the
  // RUNE went to that party, the ask is untouched), or whether the ask was retracted in part beside a resting bid. Before, the payout came
  // back as the ask's free units, no group formed and the buy's 500 RUNE stayed ordinary: with the x/thin shielded, a later RUNE payout (a
  // third party's x/thin sold in an own call, sold as an ask and claimed, or a claim) drew that RUNE own, the third party's RUNE included
  // (500 RUNE own, a 500 RUNE shield granted). Now the payout's units are made units for the buy's RUNE and the ask's units it may have
  // been, either or: while they are the account's a payout drawing on either turns them foreign; once they left, neither is drawn.
  const base = [funding(500n), funding(1_000n, 'x/thin'), inMessage('A1', paysProduct(1_000n, 'x/thin')), inMessage('B2', paysProduct(500n)),
    inMessage('B2', productPays(500n, 'x/thin', act))]
  assert.deepEqual(await plain(base), { 'x/thin': '500' })
  const shielded = [...base, inMessage('R3', shields(500n, 'x/thin'))]
  assert.deepEqual(await plain(shielded), {})
  const later: Array<[string, FlowEvent[]]> = [
    ['a third party\'s x/thin sold in an own call', [outside(500n, 'x/thin'), inMessage('S4', paysProduct(500n, 'x/thin')), inMessage('S4', productPays(500n, 'rune', act))]],
    ['a third party\'s x/thin as an ask, claimed', [outside(500n, 'x/thin'), inMessage('A4', paysProduct(500n, 'x/thin')), inMessage('C5', productPays(500n, 'rune', claim))]],
    ['a claim', [inMessage('C5', productPays(500n, 'rune', claim))]]]
  for (const [name, events] of later) {
    assert.deepEqual(await plain([...shielded, ...events]), {}, name)
    assert.equal(decideOwnFunds(await readEvents([...shielded, ...events]), [{ denom: 'rune', amount: 500n }]).granted, false, name)
  }
  // Two such buys, each shielded, then a third party's 1,000 x/thin sold. Before: 1,000 RUNE own.
  const twice = [funding(1_000n), funding(1_000n, 'x/thin'), inMessage('A1', paysProduct(1_000n, 'x/thin')),
    inMessage('B2', paysProduct(500n)), inMessage('B2', productPays(500n, 'x/thin', act)), inMessage('R3', shields(500n, 'x/thin')),
    inMessage('B4', paysProduct(500n)), inMessage('B4', productPays(500n, 'x/thin', act)), inMessage('R5', shields(500n, 'x/thin')),
    outside(1_000n, 'x/thin'), inMessage('S6', paysProduct(1_000n, 'x/thin')), inMessage('S6', productPays(1_000n, 'rune', act))]
  assert.deepEqual(await plain(twice), {})
  assert.equal(decideOwnFunds(await readEvents(twice), [{ denom: 'rune', amount: 1_000n }]).granted, false)
  // Two payouts of x/thin in the buy's message (500 each): both stand for the buy's RUNE and the ask's units. Shielded, then 500 RUNE in an
  // own call. Before: 500 RUNE own.
  const two = [funding(500n), funding(1_000n, 'x/thin'), inMessage('A1', paysProduct(1_000n, 'x/thin')), inMessage('B2', paysProduct(500n)),
    inMessage('B2', productPays(500n, 'x/thin', act)), inMessage('B2', productPays(500n, 'x/thin', act))]
  assert.deepEqual(await plain(two), { 'x/thin': '1000' })
  assert.deepEqual(await plain([...two, inMessage('R3', shields(1_000n, 'x/thin')), inMessage('W4', productPays(500n, 'rune', ownCall))]), {})
  // Three payouts (300, 300, 600): each joins the input as far as the ask's units go, none is the buy's input given back (that was RUNE).
  // All shielded, a third party's 500 RUNE sold for 500 x/thin in an own call draws none of the ask's units own.
  const three = [...two.slice(0, 4), inMessage('B2', productPays(300n, 'x/thin', act)), inMessage('B2', productPays(300n, 'x/thin', act)),
    inMessage('B2', productPays(600n, 'x/thin', act))]
  assert.deepEqual(await plain(three), { 'x/thin': '1200' })
  assert.deepEqual(await plain([...three, inMessage('R3', shields(1_200n, 'x/thin')), outside(500n), inMessage('S4', paysProduct(500n)),
    inMessage('S4', productPays(500n, 'x/thin', act))]), {})
  // A refund of the buy's RUNE in its message stays own; the rest of the RUNE stands with the ask's units. Before: 600 RUNE after a third
  // party's x/thin sold.
  const refund = [funding(600n), funding(1_000n, 'x/thin'), inMessage('A1', paysProduct(1_000n, 'x/thin')), inMessage('B2', paysProduct(600n)),
    inMessage('B2', productPays(500n, 'x/thin', act)), inMessage('B2', productPays(100n, 'rune', act))]
  assert.deepEqual(await plain(refund), { rune: '100', 'x/thin': '500' })
  assert.deepEqual(await plain([...refund, inMessage('R3', shields(500n, 'x/thin')), outside(500n, 'x/thin'), inMessage('S4', paysProduct(500n, 'x/thin')),
    inMessage('S4', productPays(500n, 'rune', act))]), { rune: '100' })
  // Either or, not neither: with the made units held, the ask retracted comes back own (1,000 of the 1,500 x/thin: 500 stand for the buy's
  // RUNE), and the RUNE drawn in an own call turns the made units foreign (500 RUNE, the x/thin no longer own).
  assert.deepEqual(await plain([...base, inMessage('W3', productPays(1_000n, 'x/thin', ownCall))]), { 'x/thin': '1000' })
  const retracted = [...base, inMessage('W3', productPays(500n, 'rune', ownCall))]
  assert.deepEqual(await plain(retracted), { rune: '500' })
  assert.deepEqual(await plain([...retracted, inMessage('W4', productPays(500n, 'x/thin', ownCall))]), { rune: '500', 'x/thin': '500' })
  // The made units sold back on the pair in an own call, then the ask retracted: the sale's RUNE and all of the ask's units are own.
  assert.deepEqual(await plain([...base, inMessage('S3', paysProduct(500n, 'x/thin')), inMessage('S3', productPays(500n, 'rune', act)),
    inMessage('W4', productPays(1_000n, 'x/thin', ownCall))]), { rune: '500', 'x/thin': '1000' })
})

test('THORChain payouts are own only when linked to an inbound that was the sub-wallet\'s action, and then up to the priced value of that action\'s own input', async () => {
  const options: OwnFundsOptions = { prices: btc100 }
  // 6,000 own and 4,000 from a third party; one swap of 10,000 (6,000 own) that returns 100 btc-btc (10,000 RUNE) and names it: the own 60 %.
  const mixed = [funding(6_000n), outside(4_000n), paysThorchain('S1', 10_000n)]
  assert.deepEqual(entries((await readEvents([...mixed, thorchainPays(100n, 'btc-btc', 'S1')], options)).own), { 'btc-btc': '60' })
  // Two swaps, one paid with own value (10,000), one with a third party's (10,000): each payout is counted against its own action's input.
  const two = [funding(10_000n), outside(10_000n), paysThorchain('A1', 10_000n), paysThorchain('B1', 10_000n)]
  assert.deepEqual(entries((await readEvents([...two, thorchainPays(100n, 'btc-btc', 'A1'), thorchainPays(100n, 'btc-btc', 'B1')], options)).own), { 'btc-btc': '100' })
  assert.deepEqual(entries((await readEvents([...two, thorchainPays(100n, 'btc-btc', 'B1')], options)).own), {})
  // A payout above its input's value (a rigged price, the withdrawal of a position someone else funded): the input's value (100) and 1 % of it as
  // tolerance, never the payout: the other 4,899 wait.
  const rich = await readEvents([funding(10_000n), paysThorchain('S1', 10_000n), thorchainPays(5_000n, 'btc-btc', 'S1')], options)
  assert.deepEqual([entries(rich.own), Object.fromEntries(rich.foreign)], [{ 'btc-btc': '101' }, { third_party: 1 }])
  // A withdrawal that a dust input (1 RUNE) started, paying 1,000 btc-btc or 50,000 RUNE out: what the dust is worth, no more.
  const dust = [funding(1_000_000n), paysThorchain('W1', 1n)]
  assert.deepEqual(entries((await readEvents([...dust, thorchainPays(1_000n, 'btc-btc', 'W1')], options)).own), { rune: '999999' })
  assert.deepEqual(entries((await readEvents([...dust, thorchainPays(50_000n, 'rune', 'W1')], options)).own), { rune: '1000000' })
  // The payouts of one inbound draw on the same input: two of 60 btc-btc for one swap of 10,000 RUNE (100 btc-btc) count 100, not 120.
  const split = await readEvents([funding(10_000n), paysThorchain('S1', 10_000n), thorchainPays(60n, 'btc-btc', 'S1'), thorchainPays(60n, 'btc-btc', 'S1')], options)
  assert.deepEqual(entries(split.own), { 'btc-btc': '100' })
  // A payout that answers no inbound of the sub-wallet's that was paid for is foreign: one no debit of the sub-wallet's answers (after a dust swap of its own,
  // however large the payout), and one that names no inbound at all (there is no worst action of its own to fall back to any more).
  assert.deepEqual(entries((await readEvents([funding(1n), paysThorchain('A1', 1n), thorchainPays(1_000_000n, 'btc-btc', 'ZZ9')], options)).own), {})
  assert.deepEqual(entries((await readEvents([funding(200n), paysThorchain('A1', 100n), thorchainPays(500n, 'btc-btc'), thorchainPays(9n, 'tcy', 'X9')], options)).own), { rune: '100' })
  assert.deepEqual(entries((await readEvents([thorchainPays(500n, 'btc-btc', 'Z1')], options)).own), {})
  // No price for the pair: not proven, foreign (the same denomination needs none: a refund comes back one for one).
  assert.deepEqual(entries((await readEvents([...mixed, thorchainPays(100n, 'btc-btc', 'S1')])).own), {})
  assert.deepEqual(entries((await readEvents([funding(100n), paysThorchain('R1', 100n), thorchainPays(99n, 'rune', 'R1')])).own), { rune: '99' })
  // Someone else's action, or one that names nobody (an inbound from another chain that names the sub-wallet): foreign, as before.
  const others: FlowPayout[] = [{ ...payout([{ kind: 'external', address: carol, chains: ['BTC'] }], 10n), coins: [{ denom: 'btc-btc', amount: 10n }] },
    { ...payout([{ kind: 'unattributed' }], 10n), coins: [{ denom: 'btc-btc', amount: 10n }] }]
  assert.deepEqual(entries((await readEvents([funding(100n), paysThorchain('A1', 100n), ...others], options)).own), {})
})

test('REVIEW-node M3: a THORChain position of its own (LP, RUNEPool, TCY): what it put in is the position\'s, not an inbound\'s input; its payouts draw on it once, capped', async () => {
  const intoPool = (tx: string, amount: bigint, position = 'lp:ETH.ETH', denom = 'rune'): FlowTransfer =>
    ({ ...paysThorchain(tx, amount, denom), debit: { kind: 'thorchain', position } })
  const outOf = (amount: bigint, inTx: string, position = 'lp:ETH.ETH', denom = 'rune'): FlowPayout =>
    ({ ...payout([{ kind: 'own', inTx, position }], amount), coins: [{ denom, amount }] })
  // 100 in; back in two withdraws of 60: 60, then the 40 left and 5 % of it (2): 102 own of 120.
  assert.deepEqual(entries((await readEvents([funding(100n), intoPool('A1', 100n), outOf(60n, 'W1'), outOf(60n, 'W2')])).own), { rune: '102' })
  // What it put in is never an inbound's input as well: a payout answering the add itself (no position) draws nothing.
  assert.deepEqual(entries((await readEvents([funding(100n), intoPool('A1', 100n), thorchainPays(100n, 'rune', 'A1')])).own), {})
  // Another position, or a payout that names none: nothing of it.
  assert.deepEqual(entries((await readEvents([funding(100n), intoPool('A1', 100n), outOf(100n, 'W1', 'lp:BTC.BTC'), outOf(100n, 'W2', 'runepool')])).own), {})
  // The withdraw's own request input first (1 own RUNE of dust), then the position.
  assert.deepEqual(entries((await readEvents([funding(101n), intoPool('A1', 100n), paysThorchain('W1', 1n), outOf(101n, 'W1')])).own), { rune: '101' })
  // A third party's value in the account's balance put into the position: own value first, the rest foreign, and only the own part comes back own.
  assert.deepEqual(entries((await readEvents([funding(60n), outside(40n), intoPool('A1', 100n), outOf(100n, 'W1')])).own), { rune: '63' })
  // TCY in its own denomination: one for one.
  assert.deepEqual(entries((await readEvents([funding(500n, 'tcy'), intoPool('S1', 500n, 'tcy', 'tcy'), outOf(500n, 'U1', 'tcy', 'tcy')])).own), { tcy: '500' })
})

// Owner's decision of 2026-12-06: the RUNE the account bonds to a node as a provider of its own, and THORNode returns to it, is its own money by
// the RUNEPool rule (the principal, the 5 % tolerance from the one budget, the yield allowance), but only while the reading knows every
// rebond and operator rotation that named it from its first bond at that node on (FundingFlow.bondMarks) and none touched its bond there.
test('owner\'s decision of 2026-12-06: a node bond of its own comes back own (capped like RUNEPool) while no rebond or operator rotation touched it; a mark is for good', async () => {
  const [nodeA, nodeB] = [thor(21), thor(22)]
  const bondTo = (node: string, amount: bigint): FlowTransfer =>
    ({ ...paysThorchain(`BOND${position}`, amount), debit: { kind: 'thorchain', position: `bond:${node}` } })
  const back = (node: string, amount: bigint): FlowPayout => ({ ...payout([{ kind: 'own', position: `bond:${node}` }], amount), coins: [{ denom: 'rune', amount }] })
  const NONE: BondMarks = { from: 1, nodes: new Map() }
  const ownWith = async (list: FlowEvent[], marks: BondMarks | 'unread' = NONE) => {
    const flow: FundingFlow = { ...flowOf(list, derived(list)), ...(marks !== 'unread' ? { bondMarks: marks } : {}) }
    return entries((await readOwnFunds(flow, accounted(flow))).own)
  }
  // 1. Its own bond, then its own unbond: every RUNE own.
  const plain = [funding(100n), bondTo(nodeA, 100n), back(nodeA, 100n)]
  assert.deepEqual(await ownWith(plain), { rune: '100' })
  // A reading that read no rebonds (an index without them), or read them only from after the bond: none of it.
  assert.deepEqual(await ownWith(plain, 'unread'), {})
  assert.deepEqual(await ownWith(plain, { from: plain[1].at.height + 1, nodes: new Map() }), {})
  assert.deepEqual(await ownWith(plain, { from: plain[1].at.height, nodes: new Map() }), { rune: '100' })
  // 2. Above the contribution: 104 back is inside the 5 % tolerance; 200 back is the principal and 5 (the rest waits).
  assert.deepEqual(await ownWith([funding(100n), bondTo(nodeA, 100n), back(nodeA, 104n)]), { rune: '104' })
  assert.deepEqual(await ownWith([funding(100n), bondTo(nodeA, 100n), back(nodeA, 200n)]), { rune: '105' })
  // A year bonded: the yield allowance (25 %) on top; 140 back is 130 own, 125 back all of it.
  const yearLater = (event: FlowPayout, from: FlowEvent): FlowPayout => ({ ...event, at: { ...event.at, height: from.at.height + Number(BLOCKS_PER_YEAR) } })
  const bonded = [funding(100n), bondTo(nodeA, 100n)]
  assert.deepEqual(await ownWith([...bonded, yearLater(back(nodeA, 140n), bonded[1])]), { rune: '130' })
  assert.deepEqual(await ownWith([...bonded, yearLater(back(nodeA, 125n), bonded[1])]), { rune: '125' })
  // 3. Two nodes are two positions: what came back from A beyond its bond does not draw on B's, and B's comes back own on its own.
  const two = [funding(200n), bondTo(nodeA, 100n), bondTo(nodeB, 100n), back(nodeA, 150n), back(nodeB, 100n)]
  assert.deepEqual(await ownWith(two), { rune: '205' })
  assert.deepEqual(await ownWith([funding(100n), bondTo(nodeA, 100n), back(nodeB, 100n)]), {})
  // 4. A rebond or rotation at the node at or before the return (in or out, whoever's): foreign, from that height on. One after it, or at
  // another node: no effect. One at every node (`*`, too many to read): foreign.
  const marked = (node: string, height: number): BondMarks => ({ from: 1, nodes: new Map([[node, height]]) })
  const at = plain[2].at.height
  assert.deepEqual(await ownWith(plain, marked(nodeA, at)), {})
  assert.deepEqual(await ownWith(plain, marked(nodeA, plain[1].at.height - 5)), {})
  assert.deepEqual(await ownWith(plain, marked(nodeA, at + 1)), { rune: '100' })
  assert.deepEqual(await ownWith(plain, marked(nodeB, at)), { rune: '100' })
  assert.deepEqual(await ownWith(plain, marked('*', at)), {})
  // 5. A mark is for good: 50 bonded and back in full (own), then a rebond there, then 50 bonded again and back: the second 50 are not own.
  const later = <T extends FlowEvent>(event: T, blocks: number): T => ({ ...event, at: { ...event.at, height: event.at.height + blocks } })
  const again = [funding(100n), bondTo(nodeA, 50n), back(nodeA, 50n), later(bondTo(nodeA, 50n), 20), later(back(nodeA, 50n), 20)]
  assert.deepEqual(await ownWith(again), { rune: '100' })
  assert.deepEqual(await ownWith(again, marked(nodeA, again[2].at.height + 10)), { rune: '50' })
  // 6. Slashed: 100 bonded, 50 back (own); someone rebonds 50 into the account's bond there (a mark), and 50 more come back: the 50 of the
  // contribution the slash took are never drawn on by what the stranger put in.
  const slashed = [funding(100n), bondTo(nodeA, 100n), back(nodeA, 50n), later(back(nodeA, 50n), 20)]
  assert.deepEqual(await ownWith(slashed, marked(nodeA, slashed[2].at.height + 10)), { rune: '50' })
  // ... and with no mark (the reading knows nothing touched it) the second 50 are the rest of the own bond.
  assert.deepEqual(await ownWith(slashed), { rune: '100' })
})

test('REVIEW2-node L1: a TCY reward is shared by the claims THORNode staked for the account (no debit of its own) in chain order, and by stake THORNode\'s record shows beyond them; claims or the record not known leave no reward own', async () => {
  const stakeIn = (amount: bigint): FlowTransfer => ({ ...paysThorchain('S1', amount, 'tcy'), debit: { kind: 'thorchain', position: 'tcy' } })
  const rewardOf = (amount: bigint): FlowPayout => ({ ...payout([{ kind: 'own', position: 'tcy', reward: true }], amount), coins: [{ denom: 'rune', amount }] })
  const unstakeOf = (amount: bigint): FlowPayout => ({ ...payout([{ kind: 'own', inTx: 'U1', position: 'tcy' }], amount), coins: [{ denom: 'tcy', amount }] })
  const events: FlowEvent[] = [funding(100n, 'tcy'), stakeIn(100n), rewardOf(101n)]
  const at = events[2].at.height
  const ownWith = async (claims?: FundingFlow['tcyClaims'], stake?: bigint | 'none', list = events) => {
    // THORNode's record: by default what the own stake and the claims add up to.
    const record = stake === 'none' ? undefined : stake ?? 100n + (Array.isArray(claims) ? claims.reduce((sum, claim) => sum + claim.amount, 0n) : 0n)
    const flow: FundingFlow = { ...flowOf(list, derived(list)), ...(claims !== undefined ? { tcyClaims: claims } : {}), ...(record !== undefined ? { tcyStake: record } : {}) }
    return entries((await readOwnFunds(flow, accounted(flow))).own)
  }
  // No claim: the whole stake is own, the whole reward.
  assert.deepEqual(await ownWith([]), { rune: '101' })
  // 10,000 claimed for it before the reward (or in its block): 100 of 10,100 staked is own, 1 of the 101.
  assert.deepEqual(await ownWith([{ height: at - 1, amount: 10_000n }]), { rune: '1' })
  assert.deepEqual(await ownWith([{ height: at, amount: 10_000n }]), { rune: '1' })
  // Before the account's own stake too: the same stake.
  assert.deepEqual(await ownWith([{ height: events[0].at.height - 1, amount: 4_900n }, { height: at - 1, amount: 5_100n }]), { rune: '1' })
  // After the reward: not its stake yet.
  assert.deepEqual(await ownWith([{ height: at + 1, amount: 10_000n }]), { rune: '101' })
  // A claim older than the node's index (none found) that THORNode's record still holds: 10,000 staked beyond the flow, from the start.
  assert.deepEqual(await ownWith([], 10_100n), { rune: '1' })
  // THORNode's record below what the flow shows: nothing more shares it.
  assert.deepEqual(await ownWith([], 50n), { rune: '101' })
  // An unstake of more than the flow shows staked (10,100 out of 100): stake it does not explain was there; no reward own.
  const unstaked = [...events, unstakeOf(10_100n)]
  assert.deepEqual(await ownWith([], 0n, unstaked), { tcy: '100' })
  // Claims that could not be read whole, a reading that did not read them, or no record of THORNode's: nothing of the reward is own.
  assert.deepEqual(await ownWith('unknown'), {})
  assert.deepEqual(await ownWith(undefined), {})
  assert.deepEqual(await ownWith([], 'none'), {})
})

test('THORChain secured assets, which the swap queue takes in EndBlock: the inbound record\'s coin claims the queue\'s debits, once, and what no debit backs counts nothing', async () => {
  const options: OwnFundsOptions = { prices: btc100 }
  // 1,000 btc-btc of the Reserve's taken in block 500 (no transaction of the inbound's); the record names them and 100,000 RUNE are paid (1,000 x 100).
  const queued = (recorded: bigint) => [funding(1_000n, 'btc-btc'), paysThorchain('BLOCK-500-end', 1_000n, 'btc-btc'),
    thorchainPays(100_000n, 'rune', 'X1', [{ denoms: ['btc-btc'], amount: recorded }])]
  assert.deepEqual(entries((await readEvents(queued(1_000n), options)).own), { rune: '100000' })
  // The record names more than the queue took (2,000 for 1,000): the half that a debit backs.
  assert.deepEqual(entries((await readEvents(queued(2_000n), options)).own), { rune: '50000' })
  // A dust coin in the record (1 btc-btc): what that is worth (100 RUNE) and 1 % of it, not the payout. No coin in the record, or another denomination: nothing.
  assert.deepEqual(entries((await readEvents(queued(1n), options)).own), { rune: '101' })
  assert.deepEqual(entries((await readEvents([...queued(1_000n).slice(0, 2), thorchainPays(100_000n, 'rune', 'X1')], options)).own), {})
  assert.deepEqual(entries((await readEvents([...queued(1_000n).slice(0, 2), thorchainPays(100_000n, 'rune', 'X1', [{ denoms: ['eth-eth'], amount: 1_000n }])], options)).own), {})
  // Two records naming the same 1,000: the first takes them, the second finds none left.
  const twice = [...queued(1_000n), thorchainPays(100_000n, 'rune', 'X2', [{ denoms: ['btc-btc'], amount: 1_000n }])]
  assert.deepEqual(entries((await readEvents(twice, options)).own), { rune: '100000' })
  // Mixed: 600 own and 400 from a third party (the foreign part is taken last: own first) is queued as 1,000; an own share of the record's coin: 60 %.
  const mixedQueue = [funding(600n, 'btc-btc'), outside(400n, 'btc-btc'), paysThorchain('BLOCK-500-end', 1_000n, 'btc-btc'),
    thorchainPays(100_000n, 'rune', 'X1', [{ denoms: ['btc-btc'], amount: 1_000n }])]
  assert.deepEqual(entries((await readEvents(mixedQueue, options)).own), { rune: '60000' })
  // A debit that is a transaction's (a MsgDeposit) links by its hash, and the record's coin adds nothing to it: the debit is the input.
  const native = [funding(1_000n, 'btc-btc'), paysThorchain('T1', 1_000n, 'btc-btc'), thorchainPays(100_000n, 'rune', 'T1', [{ denoms: ['btc-btc'], amount: 1n }])]
  assert.deepEqual(entries((await readEvents(native, options)).own), { rune: '100000' })
})

test('OMK row 3: a limit order placed at one price and claimed after the market moved is own at the price of its placement; a rigged fill only up to that and the budget; other payouts keep the claim\'s block', async () => {
  // 100,000 own RUNE on FIN's book for btc-btc at 100 RUNE each (1,000 btc-btc); an hour later (another price bucket) BTC is at 125 RUNE
  // when the account claims.
  const fund = funding(100_000n)
  const placed = inMessage('O1', paysProduct(100_000n, 'rune', fin))
  const later = placed.at.height + 600
  const at = <T extends FlowTransfer>(event: T, height: number): T => ({ ...event, at: { ...event.at, height } })
  const priced = (after: bigint): OwnFundsOptions => ({ prices: { async runePrice(denom, height) {
    if (denom !== 'btc-btc') return undefined
    const num = height >= later ? after : 100n
    return { low: { num, den: 1n }, high: { num, den: 1n } }
  }, async finPair(contract) { return contract === fin } } })
  const claimed = (amount: bigint, extra: typeof claim | typeof ownCall = claim) => [fund, placed, at(inMessage('C1', productPays(amount, 'btc-btc', extra, fin)), later)]
  const rising = priced(125n)
  // Filled at the order's price: 1,000 btc-btc, own (at the claim's block they are worth 125,000 RUNE; the order put in 100,000).
  assert.deepEqual(entries((await readEvents(claimed(1_000n), rising)).own), { 'btc-btc': '1000' })
  // A fill beyond the market at either block (2,000 btc-btc): the 1,000 and the budget's 5 % of 100,000 RUNE at 125 (40), no more.
  assert.deepEqual(entries((await readEvents(claimed(2_000n), rising)).own), { 'btc-btc': '1040' })
  // A payout that is no claim (a loan, a swap's payout in a later call) keeps the claim's block: 100,000 RUNE are 800 btc-btc, and the budget's 40.
  assert.deepEqual(entries((await readEvents(claimed(1_000n, ownCall), rising)).own), { 'btc-btc': '840' })
  // The market falling instead (BTC at 80 RUNE at the claim): the claim's block gives more, 1,250 btc-btc, as before.
  assert.deepEqual(entries((await readEvents(claimed(1_250n), priced(80n))).own), { 'btc-btc': '1250' })
  // The oldest contribution still held is the order's: once everything was drawn, a later contribution starts it again (a second order
  // placed after the rise is valued at 125 only: 800 btc-btc and the 5 % of them, 40).
  const again = [fund, placed, at(inMessage('C1', productPays(1_000n, 'btc-btc', claim, fin)), later), at(funding(100_000n), later + 1),
    at(inMessage('O2', paysProduct(100_000n, 'rune', fin)), later + 2), at(inMessage('C2', productPays(1_000n, 'btc-btc', claim, fin)), later + 3)]
  assert.deepEqual(entries((await readEvents(again, rising)).own), { 'btc-btc': '1840' })
})

// REVIEW1-node (OMK row 3, judge 1): each part of a contribution is valued at its own placement. Before, the claim was valued at the block of
// the oldest contribution still held, so a 1-RUNE order left open on FIN since an old price dated a large order placed after the rise:
// 2,000 btc-btc own instead of 840.
test('REVIEW1-node OMK row 3: a dust order left open since an old price dates only itself, never a later order; each lot by its own placement', async () => {
  // btc-btc at 50 RUNE below block 10,000 and 125 from it.
  const prices: OwnFundsOptions = { prices: { async runePrice(denom, height) {
    if (denom !== 'btc-btc') return undefined
    const num = height >= 10_000 ? 125n : 50n
    return { low: { num, den: 1n }, high: { num, den: 1n } }
  }, async finPair(contract) { return contract === fin } } }
  const at = <T extends FlowTransfer>(event: T, height: number): T => ({ ...event, at: { ...event.at, height } })
  const dust = [at(funding(1n), 100), at(inMessage('D1', paysProduct(1n, 'rune', fin)), 100)]
  const big = [at(funding(100_000n), 10_001), at(inMessage('O2', paysProduct(100_000n, 'rune', fin)), 10_001),
    at(inMessage('C2', productPays(2_000n, 'btc-btc', claim, fin)), 10_002)]
  // Without the dust: 100,000 RUNE placed at 125 are 800 btc-btc, and the budget's 5 % of them, 40.
  assert.deepEqual(entries((await readEvents(big, prices)).own), { 'btc-btc': '840' })
  // With it: the same 840 (the dust order's own lot is dated at 100 and worth 0.02 btc-btc there, nothing in whole units).
  assert.deepEqual(entries((await readEvents([...dust, ...big], prices)).own), { 'btc-btc': '840' })
  // A real order placed before the rise keeps its price, its own part only: 10,000 RUNE at 50 (200 btc-btc) and 100,000 at 125 (800), with
  // the tolerance (5 % of the 1,000, within the budget of 5 % of the 110,000 RUNE at 125: 44): 1,044 of the 2,000 paid (all of it before).
  const early = [at(funding(10_000n), 100), at(inMessage('E1', paysProduct(10_000n, 'rune', fin)), 100), ...big]
  assert.deepEqual(entries((await readEvents(early, prices)).own), { 'btc-btc': '1044' })
  // A claim takes the oldest lots first, by their value: a first claim of 150 of the early order's 200 leaves 2,500 RUNE of it dated 100
  // (50 btc-btc); the later claim values that at 50 and the order at 10,001 at 125 only (800) and 5 % of the 850 (42), never all of it at
  // the early price (2,000 more before). Round 4 R (1.11): BTC rose 2.5 times between the early order and the first claim; its lift
  // (120 btc-btc, 15,000 RUNE) is within the budget of 200 % of the 10,000 RUNE inside then (20,000 RUNE), so the first claim's 150 take
  // 150 of the lot's 200 btc-btc, leaving 2,500 RUNE of it dated 100 (50 btc-btc): 150, 50, 800 and 5 % of the 850 (42). Owner 04.12.2026,
  // the budget from 100 % to 200 %: 1,002 to 1,042 (at 100 % the lift was beyond the budget and the first claim took more of the early lot).
  const twice = [at(funding(10_000n), 100), at(inMessage('E1', paysProduct(10_000n, 'rune', fin)), 100), at(inMessage('C1', productPays(150n, 'btc-btc', claim, fin)), 10_000),
    ...big]
  assert.deepEqual(entries((await readEvents(twice, prices)).own), { 'btc-btc': '1042' })
})

test('the price is a range: what the sub-wallet holds or pays in is valued at its lower end, what it receives at its higher (and a range is read the right way round)', async () => {
  // 1 btc-btc is worth 100 RUNE at the lower end of the two samples and 125 at the higher.
  const range = { prices: rangeTable({ 'btc-btc': [[100n, 1n], [125n, 1n]] }) }
  const flipped = { prices: rangeTable({ 'btc-btc': [[125n, 1n], [100n, 1n]] }) }
  // RUNE in, btc-btc out: 10,000 RUNE buy 100 units at the lower price but only 80 at the higher: 80 count.
  const buy = [funding(10_000n), paysThorchain('S1', 10_000n), thorchainPays(100n, 'btc-btc', 'S1')]
  assert.deepEqual(entries((await readEvents(buy, range)).own), { 'btc-btc': '80' })
  assert.deepEqual(entries((await readEvents(buy, flipped)).own), { 'btc-btc': '80' })
  // btc-btc in, RUNE out: 100 units are 10,000 RUNE at the lower price (12,500 at the higher): 10,000 and 1 % of them count, not the 12,500 paid.
  const sell = [funding(100n, 'btc-btc'), paysThorchain('S1', 100n, 'btc-btc'), thorchainPays(12_500n, 'rune', 'S1')]
  assert.deepEqual(entries((await readEvents(sell, range)).own), { rune: '10100' })
  // An orderbook claim in a message the sub-wallet paid into (the guard): the same ends (80), and its tolerance (5 % of 80, within the budget of 5 % of the 10,000: 4 units).
  const fill = [funding(10_000n), inMessage('S1', paysProduct(10_000n, 'rune', anyContract)), inMessage('S1', productPays(100n, 'btc-btc', { ...inputs, claim: true as const }, anyContract))]
  assert.deepEqual(entries((await readEvents(fill, range)).own), { 'btc-btc': '84' })
  // The tolerance budget values the principal at the lower end and gives it in units at the higher: 100 btc-btc funded are 10,000 RUNE, the budget 500 RUNE, which
  // are 4 units at 125 (5 % of the 100 would be 5): 104 of the 120 paid back.
  const yielded = [funding(100n, 'btc-btc'), inMessage('D1', paysProduct(100n, 'btc-btc', anyContract)), inMessage('C1', productPays(120n, 'btc-btc', claim, anyContract))]
  assert.deepEqual(entries((await readEvents(yielded, range)).own), { 'btc-btc': '104' })
  assert.deepEqual(entries((await readEvents(yielded, { prices: btc100 })).own), { 'btc-btc': '105' })
})

/** Own value at the reference price, times 3 (RUNE 3, btc-btc 300, tcy 1: 1 tcy is a third of a RUNE), for the bound below. */
const valueOf3 = (own: Map<string, bigint>): bigint => (own.get('rune') ?? 0n) * 3n + (own.get('btc-btc') ?? 0n) * 300n + (own.get('tcy') ?? 0n)

test('the orderbook guard: a claim of limit-order proceeds is own only up to the market value of the own value put into the contract and a 5 % tolerance; the rest waits', async () => {
  const options: OwnFundsOptions = { prices: btc100 }
  // A resting order of 100,000 RUNE; 1 btc-btc is worth 100 RUNE.
  const resting = [funding(100_000n), inMessage('O1', paysProduct(100_000n, 'rune', anyContract))]
  const later = (amount: bigint, denom = 'btc-btc', tx = 'C1') => [...resting, inMessage(tx, productPays(amount, denom, claim, anyContract))]
  // Filled at market (1,000 btc-btc = 100,000 RUNE): own.
  assert.deepEqual(entries((await readEvents(later(1_000n), options)).own), { 'btc-btc': '1000' })
  // The order "filled" from an outside wallet at a rigged price (50,000 btc-btc for it): own only up to the market value of the own value
  // put in and the 5 % tolerance: 1,050. The rest, 48,950, is foreign and waits in the window.
  const rigged = await readEvents(later(50_000n), options)
  assert.deepEqual([entries(rigged.own), Object.fromEntries(rigged.foreign)], [{ 'btc-btc': '1050' }, { third_party: 1 }])
  assert(valueOf3(rigged.own) <= 105_000n * 3n)
  // One unit put in cannot be turned into a million: the pair at its market value, or nothing.
  const evil = thor(40, 32)
  assert.deepEqual(entries((await readEvents([funding(1n), inMessage('E1', paysProduct(1n, 'rune', evil)), inMessage('E1', productPays(1_000_000n, 'btc-btc', { ...inputs, claim: true as const }, evil))], options)).own), {})
  // A payout with no price is foreign: no reference, a denomination without a pool, a source that fails.
  assert.deepEqual(entries((await readEvents(later(1_000n))).own), {})
  assert.deepEqual(entries((await readEvents(later(1_000n, 'x/ruji'), options)).own), {})
  assert.deepEqual(entries((await readEvents(later(1_000n), { prices: { runePrice: async () => { throw new Error('down') } } })).own), {})
  // The same denomination needs no price and gets no tolerance without one: an unpriced token comes back one for one, up to what was put in.
  assert.deepEqual(entries((await readEvents([funding(500n, 'x/ruji'), inMessage('P1', paysProduct(500n, 'x/ruji', anyContract)),
    inMessage('P2', productPays(600n, 'x/ruji', claim, anyContract))])).own), { 'x/ruji': '500' })
  // A rigged claim carried in a call with a dust payment into the contract: the same cap, the contract's whole contribution.
  const dust = [...resting, funding(1n), inMessage('C1', paysProduct(1n, 'rune', anyContract)), inMessage('C1', productPays(50_000n, 'btc-btc', { ...inputs, ...claim }, anyContract))]
  assert.deepEqual(entries((await readEvents(dust, options)).own), { 'btc-btc': '1050' })
  // At most maxPriceLookups: a claim that needs more prices than that counts only what the prices it got show (the offer here is in two
  // denominations besides RUNE: 1,000 tcy are worth 10 btc-btc, 1,000 eth-eth 500).
  const seen: string[] = []
  const two = [funding(1_000n, 'tcy'), funding(1_000n, 'eth-eth'), inMessage('O1', paysProduct(1_000n, 'tcy', anyContract)), inMessage('O2', paysProduct(1_000n, 'eth-eth', anyContract)),
    inMessage('C1', productPays(20n, 'btc-btc', claim, anyContract))]
  const table = priceTable({ 'btc-btc': [100n, 1n], tcy: [1n, 1n], 'eth-eth': [50n, 1n] }, seen)
  assert.deepEqual(entries((await readEvents(two, { prices: table })).own), { 'btc-btc': '20' })
  assert.equal(new Set(seen.map(item => item.split('@')[0])).size, 3, 'one price for each denomination')
  assert.deepEqual(entries((await readEvents(two, { prices: table, maxPriceLookups: 2 })).own), { 'btc-btc': '10' })
  assert.deepEqual(entries((await readEvents(two, { prices: table, maxPriceLookups: 1 })).own), {})
})

test('K-N3: an account with 100 cross-coin payouts in distinct price buckets: a price the reference holds recorded is no lookup, so the newest payout is own', async () => {
  const events: FlowEvent[] = [funding(1_000_000n)]
  for (let index = 0; index < 100; index++) {
    const height = 2_000 + index * PRICE_BUCKET_BLOCKS
    // A payout in the paying message of a coin a pool prices needs its price, in the account's own call too (FINAL-REVIEW1-FIX node).
    events.push({ ...inMessage(`K${index}`, paysProduct(1_000n)), at: { height, index: 0, event: 0 } },
      { ...inMessage(`K${index}`, productPays(10n, 'btc-btc', { paidIn: true, ownCall: true })), at: { height, index: 0, event: 1 } })
  }
  const table = priceTable({ 'btc-btc': [100n, 1n] })
  // Every price a question to THORNode: beyond the 64 lookups of a reading the newest payouts are not priced, so not own.
  const asked = await readEvents(events, { prices: table })
  assert.ok((asked.own.get('btc-btc') ?? 0n) < 1_000n, String(asked.own.get('btc-btc')))
  assert.equal(decideOwnFunds(asked, [{ denom: 'btc-btc', amount: 1_000n }]).granted, false)
  // The node's reference holds every bucket end recorded: none of them is a lookup, and every payout is own.
  const recorded = await readEvents(events, { prices: { ...table, recorded: () => true } })
  assert.deepEqual(entries(recorded.own), { 'btc-btc': '1000', rune: '900000' })
  assert.deepEqual(decideOwnFunds(recorded, [{ denom: 'btc-btc', amount: 1_000n }]), { granted: true })
})

test('D12: the cap is every payout\'s, there is no switch; a self-only contract keeps the proportion, except for a user-priced claim; one contribution serves every payout once', async () => {
  const options: OwnFundsOptions = { prices: btc100 }
  const resting = [funding(100_000n), inMessage('O1', paysProduct(100_000n, 'rune', anyContract))]
  const rigged = (extra: typeof claim | typeof ownCall | { ownCall: true; selfOnly: true }) => [...resting, inMessage('C1', productPays(50_000n, 'btc-btc', extra, anyContract))]
  const selfOnly = { ...ownCall, selfOnly: true as const }
  // A rigged fill, claimed or in any other call of its own: capped at the market value of the 100,000 put in (1,000) plus 5 %; without a price nothing.
  assert.deepEqual(entries((await readEvents(rigged(claim), options)).own), { 'btc-btc': '1050' })
  assert.deepEqual(entries((await readEvents(rigged(ownCall), options)).own), { 'btc-btc': '1050' })
  assert.deepEqual(entries((await readEvents(rigged(ownCall))).own), {})
  // A self-only contract: the proportion, priced or not; a claim of a user-priced contract stays capped even when self-only names it too.
  assert.deepEqual(entries((await readEvents(rigged(selfOnly), options)).own), { 'btc-btc': '50000' })
  assert.deepEqual(entries((await readEvents(rigged(selfOnly))).own), { 'btc-btc': '50000' })
  assert.deepEqual(entries((await readEvents(rigged({ ...claim, selfOnly: true as const }), options)).own), { 'btc-btc': '1050' })
  // The cap spends the contribution, so a claim after a cancel finds only what the cancel left: the cancel's 99,000 RUNE come back one for one,
  // and the claim gets only the 1,000 RUNE left at the market price (10 btc-btc); the other way round the claim takes it all and the cancel
  // finds nothing (one input is never counted twice).
  const cancel = inMessage('C2', productPays(99_000n, 'rune', ownCall, anyContract))
  const claimed = inMessage('C1', productPays(1_050n, 'btc-btc', claim, anyContract))
  assert.deepEqual(entries((await readEvents([...resting, cancel, claimed], options)).own), { rune: '99000', 'btc-btc': '10' })
  assert.deepEqual(entries((await readEvents([...resting, claimed, cancel], options)).own), { 'btc-btc': '1050' })
})

test('round trips of orderbook claims cannot compound the tolerance: through one contract or many, own value counted from them exceeds what was put in by at most 5 % of the funding', async () => {
  // The sub-wallet is funded with 1,000. Each cycle it puts everything it holds into a contract and gets 5 % more back (the contract pays from
  // outside): compounded, 30 cycles would make 1,000 into 4,321. Own value counted stays at 1,000 + 5 % of the funding, 1,050, for good.
  const cycles = 30
  const compound = async (contractOf: (cycle: number) => string, funded = 1_000n) => {
    const events: FlowEvent[] = [funding(funded)]
    let held = funded
    for (let cycle = 0; cycle < cycles; cycle++) {
      events.push(inMessage(`D${cycle}`, paysProduct(held, 'rune', contractOf(cycle))))
      held = (held * 105n) / 100n
      events.push(inMessage(`C${cycle}`, productPays(held, 'rune', claim, contractOf(cycle))))
    }
    return { reading: await readEvents(events), balance: held }
  }
  const same = await compound(() => anyContract)
  assert.deepEqual(entries(same.reading.own), { rune: '1050' })
  assert(same.balance > 4_000n, `the contract paid ${same.balance} in the end, from outside`)
  // Every cycle through a contract of its own (a fresh contract each time): the tolerance is one budget for all of them.
  const hopping = await compound(cycle => thor(50 + cycle, 32))
  assert.deepEqual(entries(hopping.reading.own), { rune: '1050' })
  // The bound is 5 % of what the Reserve funded it with, however that is spread: 20,000 funded, 1,000 cycled at first.
  const funded = 20_000n
  const events: FlowEvent[] = [funding(funded)]
  let held = 1_000n
  for (let cycle = 0; cycle < 100; cycle++) {
    events.push(inMessage(`D${cycle}`, paysProduct(held, 'rune', anyContract)))
    held = (held * 105n) / 100n
    events.push(inMessage(`C${cycle}`, productPays(held, 'rune', claim, anyContract)))
  }
  const big = await readEvents(events)
  assert.equal(entries(big.own).rune, String(funded + (funded * 5n) / 100n), 'the whole budget is used, and no more')
  assert(held > 3n * funded, 'the contract really paid far more than the funding, from outside')
  // The Reserve funding the sub-wallet again with what came back from it is no new principal: 1,000 funded, a round trip that gives 50 of
  // tolerance, everything (1,050) shielded back to the Reserve and 1,000 funded again: the tolerance is spent, and a second round trip gets none
  // (counting all the funding ever, 2,000, the budget would allow 50 more, and again with every turn round the Reserve).
  const shield = (amount: bigint): FlowTransfer => ({ ...transfer(subwallet, undefined, amount, proxy), coins: [{ denom: 'rune', amount }], from: subwallet, to: proxy, debit: { kind: 'reserve' } })
  const recycled = await readEvents([funding(1_000n), inMessage('D1', paysProduct(1_000n)), inMessage('C1', productPays(1_050n, 'rune', claim)), shield(1_050n),
    funding(1_000n), inMessage('D2', paysProduct(1_000n)), inMessage('C2', productPays(1_050n, 'rune', claim))])
  assert.deepEqual(entries(recycled.own), { rune: '1000' })
  let turns: FlowEvent[] = [funding(1_000n)]
  for (let turn = 0; turn < 20; turn++) {
    turns = [...turns, inMessage(`D${turn}`, paysProduct(1_000n)), inMessage(`C${turn}`, productPays(1_050n, 'rune', claim)), shield(1_000n), funding(1_000n)]
  }
  // Twenty turns: the balance holds the 1,000 funded last, plus the 50 that stayed (foreign but for the first tolerance).
  assert(BigInt(entries((await readEvents(turns)).own).rune) <= 1_050n)
  // The same principal spent publicly and funded again is no new principal either.
  const spentAndRefunded = await readEvents([funding(1_000n), inMessage('D1', paysProduct(1_000n)), inMessage('C1', productPays(1_050n, 'rune', claim)), spendPublicly(1_050n),
    funding(1_000n), inMessage('D2', paysProduct(1_000n)), inMessage('C2', productPays(1_050n, 'rune', claim))])
  assert.deepEqual(entries(spentAndRefunded.own), { rune: '1000' })
})

test('round trips through THORChain: the 1 % is each action\'s own (K-N4), so a payout far above its input gains at most 1 % a leg, and it takes nothing from the claims\' budget', async () => {
  // Funded with 1,000. Each cycle the sub-wallet swaps everything it holds and THORChain pays 10 % more back (value it should not have: someone else's LP position,
  // for instance). Counted per cycle at most 1 % of the own input: 1,000 x 1.01^30 (about 1,347) own in the end, never the 10 % a cycle.
  const cycles = 30
  const events: FlowEvent[] = [funding(1_000n)]
  let held = 1_000n
  let bound = 1_000n
  for (let cycle = 0; cycle < cycles; cycle++) {
    events.push(paysThorchain(`T${cycle}`, held))
    held = (held * 110n) / 100n
    bound += bound / 100n + 1n
    events.push(thorchainPays(held, 'rune', `T${cycle}`))
  }
  const reading = await readEvents(events)
  const own = BigInt(entries(reading.own).rune)
  assert(own <= bound && own >= 1_300n, `${own} own after ${cycles} cycles (bound ${bound})`)
  assert(held > 17_000n, `THORChain paid ${held} in the end, from outside`)
  // The claims' budget is theirs alone: a swap's 1 % (10 of 1,000) before a claim's round trip leaves the claim its whole 5 % of the funding (50): 1,060.
  const mixed = await readEvents([funding(1_000n), paysThorchain('T1', 1_000n), thorchainPays(1_100n, 'rune', 'T1'),
    inMessage('D1', paysProduct(1_010n, 'rune', anyContract)), inMessage('C1', productPays(1_160n, 'rune', claim, anyContract))])
  assert.equal(entries(mixed.own).rune, '1060')
})

test('K-N4: fifty round trips at the edge of the hourly range keep the account\'s value its own, and the fifty-first is granted', async () => {
  // 1 btc-btc is worth 100 RUNE at the lower sample and 101 at the higher. Each round trip swaps 10,100,000 RUNE into btc-btc at the lower price
  // (101,000 units: 1 % more than the 100,000 the higher end proves) and all of it back at the higher price (10,201,000 RUNE: 1 % more than the
  // lower end proves). Each leg needs the whole 1 % of its own action; before K-N4 they shared one budget of 5 % of the funding, used up after
  // about two round trips, and from then on every round trip left about 2 % of its value foreign.
  const prices = { prices: rangeTable({ 'btc-btc': [[100n, 1n], [101n, 1n]] }) }
  const stake = 10_100_000n
  const roundTrip = (index: number): FlowEvent[] => [
    paysThorchain(`B${index}`, stake), thorchainPays(101_000n, 'btc-btc', `B${index}`),
    paysThorchain(`S${index}`, 101_000n, 'btc-btc'), thorchainPays(10_201_000n, 'rune', `S${index}`),
  ]
  const events: FlowEvent[] = [funding(stake)]
  for (let index = 0; index < 50; index++) events.push(...roundTrip(index))
  const fifty = await readEvents(events, prices)
  assert.deepEqual([entries(fifty.own), Object.fromEntries(fifty.foreign)], [{ rune: String(stake + 50n * 101_000n) }, {}])
  events.push(...roundTrip(50))
  const reading = await readEvents(events, prices)
  const balance = stake + 51n * 101_000n
  assert.deepEqual(entries(reading.own), { rune: String(balance) })
  // The return of the fifty-first round trip's proceeds, and of everything: granted own.
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: 10_201_000n }]), { granted: true })
  assert.deepEqual(decideOwnFunds(reading, [{ denom: 'rune', amount: balance }]), { granted: true })
  // The action bounds its tolerance: a payout 2 % above the edge (10,303,000 for the 101,000 units) is own up to the 1 % (10,201,000); the rest waits.
  const rigged = await readEvents([funding(stake), ...roundTrip(0).slice(0, 3), thorchainPays(10_303_000n, 'rune', 'S0')], prices)
  assert.deepEqual([entries(rigged.own), Object.fromEntries(rigged.foreign)], [{ rune: '10201000' }, { third_party: 1 }])
})

test('the shield accounting reads own value with the price reference of its funding-source reader', async () => {
  const events = [funding(100_000n), inMessage('O1', paysProduct(100_000n, 'rune', anyContract)), inMessage('C1', productPays(50_000n, 'btc-btc', claim, anyContract))]
  const flow = flowOf(events, derived(events))
  const screener = { verdicts: async (targets: Array<{ chain: string; address: string }>) => new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])) } as never
  const own = async (prices?: PriceReference) => {
    const accounting = createShieldAccounting({ screener, fundingSources: {
      sources: async () => ({ subwallet, height: 1_000, balances: flow.balances.get(subwallet)!, flow }), knownRoot: async () => true, ...(prices ? { prices } : {}),
    } })
    return entries((await accounting.account(subwallet, undefined, { ownFunds: true })).ownFunds!.own)
  }
  // The rigged fill's claim is own up to its market value and the tolerance (1,050); without a reference nothing of it is (D12: no switch).
  assert.deepEqual(await own(btc100), { 'btc-btc': '1050' })
  assert.deepEqual(await own(), {})
})

test('random histories: no own value without an own credit, never more than the balance, (with claims only) never more than was put in plus the 5 % budget, and the plain cases match a simple model', async () => {
  // A seeded generator: the same histories on every run.
  let state = 20260929
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]
  const between = (low: number, high: number) => BigInt(low + Math.floor(random() * (high - low + 1)))
  const denoms = ['rune', 'btc-btc', 'tcy'] as const
  const contracts = [thor(31, 32), thor(32, 32), thor(33, 32), thor(34, 32)]
  // Odd rounds price with a range (btc-btc 80 to 125 RUNE, tcy 4/15 to 5/12), even rounds with one price (100, 1/3). The bound is valued at the lower end,
  // in whole numbers: RUNE 3, btc-btc 300, tcy 1 (one price, times 3), or 15, 1,200 and 4 (the lower ends, times 15).
  const constant: OwnFundsOptions = { prices: priceTable({ 'btc-btc': [100n, 1n], tcy: [1n, 3n] }) }
  const ranged: OwnFundsOptions = { prices: rangeTable({ 'btc-btc': [[80n, 1n], [125n, 1n]], tcy: [[4n, 15n], [5n, 12n]] }) }
  for (let round = 0; round < 400; round++) {
    const options = round % 2 === 1 ? ranged : constant
    const weight: Record<string, bigint> = round % 2 === 1 ? { rune: 15n, 'btc-btc': 1_200n, tcy: 4n } : { rune: 3n, 'btc-btc': 300n, tcy: 1n }
    const putIn: Record<string, bigint> = { rune: 0n, 'btc-btc': 0n, tcy: 0n }
    const funded = round % 4 !== 0
    const plain = round % 4 === 1
    // D12: every contract payout is capped (two rounds in three as user-priced claims, the third as plain own calls: the same cap). Every
    // coin here has its pool, so the same-action rule for coins no market prices never applies (FINAL-REVIEW1-FIX node): no exception.
    const capped = true
    const call = { ownCall: true as const, ...(round % 3 !== 0 ? { claim: true as const } : {}) }
    const events: FlowEvent[] = []
    const balance: Record<string, bigint> = { rune: 0n, 'btc-btc': 0n, tcy: 0n }
    let counter = 0
    const push = (event: FlowEvent) => {
      events.push(event)
      for (const coin of event.coins) {
        if (event.kind === 'payout') balance[coin.denom] += coin.amount
        else {
          if (event.debit && event.from === subwallet) balance[coin.denom] -= coin.amount
          if (event.credit && event.to === subwallet) balance[coin.denom] += coin.amount
        }
      }
    }
    const model = { own: { rune: 0n, 'btc-btc': 0n, tcy: 0n } as Record<string, bigint> }
    for (let step = 0; step < 14; step++) {
      const denom = pick(denoms)
      const tx = `R${round}-${counter++}`
      const kind = plain ? pick(['fund', 'outside', 'spend']) : pick(['fund', 'outside', 'spend', 'product', 'later', 'swap', 'orderbook'])
      const affordable = balance[denom]
      if (kind === 'fund' && funded) {
        const amount = between(1, 5_000)
        push(funding(amount, denom))
        model.own[denom] += amount
        putIn[denom] += amount
      } else if (kind === 'outside' || kind === 'fund') {
        push(outside(between(1, 5_000), denom))
      } else if (kind === 'spend' && affordable > 0n) {
        const amount = 1n + BigInt(Math.floor(random() * Number(affordable)))
        push(spendPublicly(amount, denom))
        model.own[denom] -= amount < model.own[denom] ? amount : model.own[denom]
      } else if (kind === 'product' && affordable > 0n) {
        const product = pick(contracts)
        const amount = 1n + BigInt(Math.floor(random() * Number(affordable)))
        push(inMessage(tx, paysProduct(amount, denom, product)))
        if (random() < 0.7) push(inMessage(tx, productPays(between(1, 9_000), pick(denoms), { paidIn: true, ...call }, product)))
      } else if (kind === 'later') {
        push(inMessage(tx, productPays(between(1, 9_000), pick(denoms), random() < 0.8 ? call : {}, pick(contracts))))
      } else if (kind === 'swap' && affordable > 0n) {
        const amount = 1n + BigInt(Math.floor(random() * Number(affordable)))
        // A transaction's own debit, or the swap queue's in EndBlock (claimed by the record's coin, of any size).
        const queue = random() < 0.3
        const inbound = queue ? `Q${tx}` : tx
        push(paysThorchain(queue ? `BLOCK-${round}-${counter}-end` : tx, amount, denom))
        const paid = thorchainPays(between(1, 9_000), pick(denoms), random() < 0.7 ? inbound : undefined,
          queue ? [{ denoms: [pick(denoms)], amount: between(1, 9_000) }] : undefined)
        push(paid)
        if (random() < 0.3) push(thorchainPays(between(1, 9_000), pick(denoms), inbound))
      } else if (kind === 'orderbook' && affordable > 0n) {
        push(inMessage(tx, paysProduct(1n + BigInt(Math.floor(random() * Number(affordable))), denom, pick(contracts))))
      }
    }
    const flow = flowOf(events, Object.fromEntries(Object.entries(balance).filter(([, amount]) => amount !== 0n)))
    const reading = await readOwnFunds(flow, accounted(flow), options)
    for (const [denom, amount] of reading.own) {
      assert(amount > 0n && amount <= balance[denom], `round ${round}: ${amount} of ${denom} attested, the balance is ${balance[denom]}`)
    }
    // Without an own credit nothing is its own, however it is converted or paid back by a product.
    if (!funded) assert.equal(reading.own.size, 0, `round ${round}: own value without an own credit`)
    // The bound, across all contract payouts and THORChain actions (D12: every contract payout is capped): the own value counted, at the lower
    // prices, is at most what the Reserve funded the sub-wallet with and the 5 % budget of it (a debit only takes own value away, so this holds with
    // public payments in the history too).
    const valued = (amounts: Record<string, bigint>) => Object.entries(amounts).reduce((sum, [denom, amount]) => sum + amount * weight[denom], 0n)
    const counted = valued(Object.fromEntries(reading.own))
    if (capped) assert(counted * 100n <= valued(putIn) * 105n, `round ${round}: own value ${counted} above what was put in ${valued(putIn)} and the 5 % budget`)
    // A history of credits and public payments only: exactly the simple model (own value first).
    if (plain) assert.deepEqual(entries(reading.own), Object.fromEntries(Object.entries(model.own).filter(([denom, amount]) => amount > 0n && balance[denom] > 0n)
      .map(([denom, amount]) => [denom, String(amount < balance[denom] ? amount : balance[denom])])), `round ${round}`)
  }
})

// A light node's reference (thornodePrices.ts): THORNode's pool depths at the bucket ends around a payout. The same `draw` and the same 1 %
// as on a full node: no swap's output is ever counted without a price, and none beyond the market value of its own input.
/** A million RUNE (8 decimals): the depth of the tests' pools (ten times the floor a pool needed until 2026-11-10). */
const TEST_POOL_RUNE = 100_000_000_000_000n
const btcPool = (price: bigint): PoolDepth => ({ asset: 'BTC.BTC', status: 'Available', balanceRune: TEST_POOL_RUNE, balanceAsset: TEST_POOL_RUNE / price })
/** THORNode as a fake: the pools at a height (undefined: pruned), its tip far ahead. */
const thornodeAt = (states: (height: number) => PoolDepth[] | undefined, finMarkets?: FinMarkets): PriceReference => createThornodePrices({ pools: {
  height: async () => 1_000_000,
  pools: async height => {
    const answer = states(height)
    if (!answer) throw new Error('Query failed with (38): failed to load state at height')
    return answer
  },
}, ...(finMarkets ? { fin: finMarkets } : {}) })
const bucketEndAfter = (height: number) => (Math.floor(height / PRICE_BUCKET_BLOCKS) + 1) * PRICE_BUCKET_BLOCKS - 1

test('a light node prices with THORNode\'s pool depths: a swap pushed above the pool\'s price counts only up to the market value of its own input and 1 %; the excess is foreign and waits', async () => {
  // Funded by the Reserve with 10,000 RUNE, all of it swapped to btc-btc; the pool's price at the bucket ends is 100 RUNE units per unit.
  const fair = thornodeAt(() => [btcPool(100n)])
  const swapOf = (output: bigint) => [funding(10_000n), paysThorchain('S1', 10_000n), thorchainPays(output, 'btc-btc', 'S1')]
  // A swap at the market price: all of it own (100 units for 10,000 RUNE).
  assert.deepEqual(entries((await readEvents(swapOf(100n), { prices: fair })).own), { 'btc-btc': '100' })
  // Value a third party moved through the pool into the account's own swap (5,000 units for 10,000 RUNE): the own part is the cap, 100 units and
  // 1 % on top, and attested at once; the rest is foreign, and waits in the admission window.
  const pushed = await readEvents(swapOf(5_000n), { prices: fair })
  assert.deepEqual([entries(pushed.own), Object.fromEntries(pushed.foreign)], [{ 'btc-btc': '101' }, { third_party: 1 }])
  assert.deepEqual(decideOwnFunds(pushed, [{ denom: 'btc-btc', amount: 101n }]), { granted: true })
  assert.deepEqual(decideOwnFunds(pushed, [{ denom: 'btc-btc', amount: 5_000n }]),
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'btc-btc', amount: 101n }] })
  // A sample pushed at one bucket end only widens the range: the units received are valued at the higher price, so fewer count as own.
  const events = swapOf(100n)
  const at = events[2].at.height
  const widened = thornodeAt(height => [btcPool(height === bucketEndAfter(at) ? 400n : 100n)])
  assert.deepEqual(entries((await readEvents(events, { prices: widened })).own), { 'btc-btc': '25' })
  // The other way round (the unit made cheap) changes nothing: the higher end is still 100.
  const cheap = thornodeAt(height => [btcPool(height === bucketEndAfter(at) ? 25n : 100n)])
  assert.deepEqual(entries((await readEvents(events, { prices: cheap })).own), { 'btc-btc': '100' })
})

test('K-N5: RUJI and THORChain\'s other native tokens are priced by their THORChain pools, so trades, rewards and loans with them come back own', async () => {
  const usdc = 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  const at = <T extends FlowEvent>(event: T, height: number, index = 0): T => ({ ...event, at: { height, index, event: index } })
  const poolAt = (asset: string, price: bigint): PoolDepth => ({ asset, status: 'Available', balanceRune: TEST_POOL_RUNE, balanceAsset: TEST_POOL_RUNE / price })
  // RUNE units per unit: x/ruji 50 (THOR.RUJI), thor.kuji 20 (THOR.KUJI), USDC 200 (its secured pool).
  const prices = thornodeAt(() => [poolAt('THOR.RUJI', 50n), poolAt('THOR.KUJI', 20n), poolAt('ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', 200n)])
  const staking = thor(11, 32)
  const credit = thor(12, 32)
  // USDC -> RUJI -> USDC on FIN, each at the market: all of it own (before, RUJI had no price and every leg was foreign).
  const trade = [at(funding(1_000_000n, usdc), 2_000),
    at(inMessage('F1', paysProduct(1_000_000n, usdc)), 2_100, 0), at(inMessage('F1', productPays(4_000_000n, 'x/ruji', inputs)), 2_100, 1),
    at(inMessage('F2', paysProduct(4_000_000n, 'x/ruji')), 2_200, 0), at(inMessage('F2', productPays(1_000_000n, usdc, inputs)), 2_200, 1)]
  const traded = await readEvents(trade, { prices })
  assert.deepEqual([entries(traded.own), Object.fromEntries(traded.foreign)], [{ [usdc]: '1000000' }, {}])
  assert.deepEqual(decideOwnFunds(traded, [{ denom: usdc, amount: 1_000_000n }]), { granted: true })
  // Bought and held: the RUJI is own, and returns.
  const held = await readEvents(trade.slice(0, 3), { prices })
  assert.deepEqual(decideOwnFunds(held, [{ denom: 'x/ruji', amount: 4_000_000n }]), { granted: true })
  // Staking own RUJI and claiming a reward in USDC in a call of its own: the reward (worth 1 % of the stake) is own.
  const reward = await readEvents([...trade.slice(0, 3), at(inMessage('K1', paysProduct(4_000_000n, 'x/ruji', staking)), 2_300, 0),
    at(inMessage('K2', productPays(10_000n, usdc, ownCall, staking)), 2_900, 0)], { prices })
  assert.deepEqual([entries(reward.own), Object.fromEntries(reward.foreign)], [{ [usdc]: '10000' }, {}])
  // A loan against RUJI: 4,000,000 x/ruji (200,000,000 RUNE) as collateral, 500,000 USDC (100,000,000 RUNE) borrowed: own, and returns.
  const loan = await readEvents([...trade.slice(0, 3), at(inMessage('L1', paysProduct(4_000_000n, 'x/ruji', credit)), 2_300, 0),
    at(inMessage('L2', productPays(500_000n, usdc, ownCall, credit)), 2_400, 0)], { prices })
  assert.deepEqual([entries(loan.own), Object.fromEntries(loan.foreign)], [{ [usdc]: '500000' }, {}])
  assert.deepEqual(decideOwnFunds(loan, [{ denom: usdc, amount: 500_000n }]), { granted: true })
  // thor.kuji through its THOR.KUJI pool: a THORChain swap of 1,000,000 RUNE units pays 50,000 thor.kuji, own; and back.
  const kuji = await readEvents([at(funding(1_000_000n), 3_000), at(paysThorchain('Q1', 1_000_000n), 3_100), at(thorchainPays(50_000n, 'thor.kuji', 'Q1'), 3_100, 1)], { prices })
  assert.deepEqual([entries(kuji.own), Object.fromEntries(kuji.foreign)], [{ 'thor.kuji': '50000' }, {}])
  // A token anyone can create (any other x/…) names no THORChain pool: its payout is unpriced; in the account's own call that paid the contract
  // it is own all the same (FINISH-FIX P1/P2, the owner's rule for a coin no market prices), and capped (a later call, a claim) it waits.
  // FINAL-REVIEW2-FIX node: the node reads FIN in full (a pair of Rujira's own, `fin`, with an empty book) and so knows that no market prices x/kuji.
  const thinFin: FinMarkets = { pairs: async () => [{ contract: fin, base: 'x/kuji', quote: usdc, trusted: true }], book: async () => ({ bids: [], asks: [] }) }
  const withFin = thornodeAt(() => [poolAt('THOR.RUJI', 50n), poolAt('THOR.KUJI', 20n), poolAt('ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', 200n)], thinFin)
  const minted = (extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>>, tx = 'M1') =>
    readEvents([at(funding(1_000_000n, usdc), 2_000), at(inMessage('M1', paysProduct(1_000_000n, usdc)), 2_100, 0),
      at(inMessage(tx, productPays(4_000_000n, 'x/kuji', extra)), 2_100, 1)], { prices: withFin })
  assert.deepEqual(entries((await minted(inputs)).own), { 'x/kuji': '4000000' })
  // A claim of a fill on one of FIN's pairs is made units by the rule (docs/ownfunds-made-units.md C5; before: capped, nothing).
  assert.deepEqual(entries((await minted({ ...inputs, claim: true })).own), { 'x/kuji': '4000000' })
  // OWNFUNDS-MADE-UNITS round 2 (F3): a later own call at the pair that is neither an action nor a claim (an order withdrawn that no event
  // marks) is made units by the rule as a claim is, in the own share of what the account offered there (before: nothing, the usdc waited).
  const later = await minted(ownCall, 'M2')
  assert.deepEqual([entries(later.own), later.unattested ? entries(later.unattested) : {}], [{ 'x/kuji': '4000000' }, { 'x/kuji': '4000000' }])
})

test('a light node: a payout THORNode cannot price (a pruned height, a pool with no RUNE or a staged one) counts nothing and waits; what needs no price is as before', async () => {
  const swap = [funding(10_000n), paysThorchain('S1', 5_000n), thorchainPays(50n, 'btc-btc', 'S1')]
  for (const [label, prices] of [
    ['pruned', thornodeAt(() => undefined)],
    ['no RUNE side', thornodeAt(() => [{ ...btcPool(100n), balanceRune: MIN_POOL_RUNE_DEPTH - 1n, balanceAsset: 1_000n }])],
    ['staged', thornodeAt(() => [{ ...btcPool(100n), status: 'Staged' }])],
    ['no pool', thornodeAt(() => [])],
  ] as const) {
    const reading = await readEvents(swap, { prices })
    // The RUNE that was not swapped is own (no price needed); the swap's output is not, and its return waits.
    assert.deepEqual(entries(reading.own), { rune: '5000' }, label)
  }
  // A refund in the same denomination needs no price; a contract's payout in an own call in another denomination does (D12: capped), unless the
  // contract is on the DAO's self-only list (the proportion needs none).
  const none = thornodeAt(() => undefined)
  assert.deepEqual(entries((await readEvents([funding(100n), paysThorchain('R1', 100n), thorchainPays(99n, 'rune', 'R1')], { prices: none })).own), { rune: '99' })
  assert.deepEqual(entries((await readEvents([funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)),
    inMessage('C2', productPays(9_000n, 'btc-btc', ownCall, anyContract))], { prices: none })).own), {})
  assert.deepEqual(entries((await readEvents([funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)),
    inMessage('C2', productPays(9_000n, 'btc-btc', { ...ownCall, selfOnly: true as const }, anyContract))], { prices: none })).own), { 'btc-btc': '9000' })
  // Without any reference (no price at all), no swap output counts: there is no uncapped rule.
  assert.deepEqual(entries((await readEvents([funding(10_000n), paysThorchain('S1', 10_000n), thorchainPays(100n, 'btc-btc', 'S1')])).own), {})
})

/**
 * OWNFUNDS-MADE-UNITS (docs/ownfunds-made-units.md 5.2): the probes of review rounds 1 to 4 and the owner's cases at the model's Tier 3
 * figures (Tier 1 and Tier 1k need FIN's statements, C6, which this change does not build), in every order of the bank sends. A test
 * whose figures the code before the model gave too says so in its name ("before and after"); each other one fails on that code
 * (reports/final-audit-2026-11-18/OWNFUNDS-MADE-UNITS-FIX-node-before.log). The tests above that review rounds 1 to 4 added carry the
 * rest of the probes; those whose figures the model changes say so where they assert them.
 */
const p1Off: OwnFundsOptions = { prices: MARKETS, freeUnitsFinSale: false }
type Sends = Array<[string, FlowEvent[]]>
/** A pair's payout of `units` x/thin and `rune` RUNE in message `tx`, in every order: the x/thin first, the RUNE first, one send. */
const everyOrder = (tx: string, units: bigint, rune: bigint, extra: Partial<Extract<FlowTransfer['credit'], { kind: 'external' }>> = act): Sends => [
  ['x/thin first', [inMessage(tx, productPays(units, 'x/thin', extra, fin)), inMessage(tx, productPays(rune, 'rune', extra, fin))]],
  ['rune first', [inMessage(tx, productPays(rune, 'rune', extra, fin)), inMessage(tx, productPays(units, 'x/thin', extra, fin))]],
  ['one send', [inMessage(tx, productSends([[rune, 'rune'], [units, 'x/thin']], extra))]],
]

test('OWNFUNDS-MADE-UNITS round 1 (1) and (3), before and after: made units sent back to the pair, handed back, half filled or sold at any price', async () => {
  const bought = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  const ask = [...bought, inMessage('A2', paysProduct(1_000n, 'x/thin', fin))]
  // (1) The ask retracted: the made units again. Half filled (500 for 500 RUNE) and the rest retracted: both own, in every order.
  assert.deepEqual(await plain([...ask, inMessage('W3', productPays(1_000n, 'x/thin', ownCall, fin))]), { 'x/thin': '1000' })
  for (const [name, payouts] of everyOrder('W3', 500n, 500n, ownCall)) assert.deepEqual(await plain([...ask, ...payouts]), { rune: '500', 'x/thin': '500' }, name)
  // Retracted, then a RUNE payout of the pair: the input, and the x/thin turn foreign (either or).
  assert.deepEqual(await plain([...ask, inMessage('W3', productPays(1_000n, 'x/thin', ownCall, fin)), inMessage('W4', productPays(1_000n, 'rune', ownCall, fin))]),
    { rune: '1000' })
  // (3) All 1,000 sent back in one own call, part back unfilled and the rest sold at any price: never both, the RUNE at most the input and 5 %.
  for (const [rest, proceeds] of [[500n, 2_000n], [999n, 2_000_000n], [1n, 2_000n], [500n, 1_000_000n]] as Array<[bigint, bigint]>) {
    for (const [name, payouts] of everyOrder('M2', rest, proceeds)) {
      const own = await plain([...bought, inMessage('M2', paysProduct(1_000n, 'x/thin', fin)), ...payouts])
      const rune = BigInt(own.rune ?? '0')
      assert.ok(own['x/thin'] === undefined && rune >= 1_049n && rune <= 1_050n, `${rest} back, ${proceeds} paid, ${name}: ${JSON.stringify(own)}`)
    }
  }
  // V3: 500 back and 500 sold for 500 RUNE: both own, in every order.
  for (const [name, payouts] of everyOrder('M2', 500n, 500n)) {
    assert.deepEqual(await plain([...bought, inMessage('M2', paysProduct(1_000n, 'x/thin', fin)), ...payouts]), { rune: '500', 'x/thin': '500' }, name)
  }
})

test('OWNFUNDS-MADE-UNITS round 1 (2), round 4 (2) and the owner\'s case (b): a buy beside an older own resting bid pools the bid\'s RUNE into the basis (Tier 3), in every order', async () => {
  // D: a 100,000 RUNE bid rests; an own buy of 10 RUNE fills 10 x/thin and gives 1 RUNE back; the bid retracted. Tier 3: the refund only
  // once the x/thin left (the bank sends allow the reading in which the bid paid for the fill), all of it with the x/thin held (either or).
  // Before: 11, as `absorb` covered the basis in part.
  const startD = [funding(100_010n), inMessage('B0', paysProduct(100_000n, 'rune', fin)), inMessage('M1', paysProduct(10n, 'rune', fin))]
  // C: a 5,000 RUNE bid; an own buy of 1,000 (1,000 x/thin, 400 RUNE back); the bid retracted. Before: 1,450 shielded, 141 x/thin held.
  const startC = [funding(6_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin)), inMessage('M1', paysProduct(1_000n, 'rune', fin))]
  for (const how of [ownCall, claim]) {
    const by = how === claim ? 'claim' : 'own call'
    for (const [name, payouts] of everyOrder('M1', 10n, 1n)) {
      assert.deepEqual(await plain([...startD, ...payouts]), { rune: '1', 'x/thin': '10' }, `D ${name}`)
      const shielded = [...startD, ...payouts, inMessage('R2', shields(10n, 'x/thin')), inMessage('W3', productPays(100_000n, 'rune', how, fin))]
      assert.deepEqual(await plain(shielded), { rune: '1' }, `D ${name}, shielded, ${by}`)
      assert.equal(decideOwnFunds(await readEvents(shielded), [{ denom: 'rune', amount: 100_001n }]).granted, false, `D ${name}, ${by}`)
      assert.deepEqual(await plain([...startD, ...payouts, inMessage('W3', productPays(100_000n, 'rune', how, fin))]), { rune: '100001' }, `D ${name}, held, ${by}`)
    }
    for (const [name, payouts] of everyOrder('M1', 1_000n, 400n)) {
      assert.deepEqual(await plain([...startC, ...payouts, inMessage('R2', shields(1_000n, 'x/thin')), inMessage('W3', productPays(5_000n, 'rune', how, fin))]),
        { rune: '400' }, `C ${name}, shielded, ${by}`)
      assert.deepEqual(await plain([...startC, ...payouts, inMessage('W3', productPays(5_000n, 'rune', how, fin))]), { rune: '5400', 'x/thin': '107' }, `C ${name}, held, ${by}`)
    }
  }
  // R3: the same bank sends read as an older bid partly filled: 1,400 and never the third party's 4,600.
  for (const [name, payouts] of everyOrder('M1', 1_000n, 400n)) {
    assert.deepEqual(await plain([...startC, ...payouts, inMessage('W2', productPays(1_000n, 'rune', ownCall, fin)), inMessage('R3', shields(1_000n, 'x/thin')),
      outside(4_600n, 'x/thin'), inMessage('S4', paysProduct(4_600n, 'x/thin', fin)), inMessage('S4', productPays(4_600n, 'rune', act, fin))]), { rune: '1400' }, `R3 ${name}`)
  }
})

test('OWNFUNDS-MADE-UNITS the owner\'s case (a): an older range fully converted and withdrawn beside a small new range; the input converts its share while held', async () => {
  // An older 5,000 RUNE range fully converted into 5,000 x/thin, withdrawn in one plan beside a new range of 1 (100) RUNE. Tier 3: the basis
  // is 5,001 (5,100). The own x/thin shielded, a third party's 5,000 x/thin sold on the pair in an own call: nothing (before: 5,000 RUNE
  // own); the new range's RUNE then wait. With the x/thin held, the new range withdrawn is own and turns 1 (99) units foreign.
  for (const [input, turned] of [[1n, 1n], [100n, 99n]] as Array<[bigint, bigint]>) {
    const pays: Sends = [['one send', [inMessage('M1', productSends([[5_000n, 'x/thin']], act))]],
      ['two sends', [inMessage('M1', productPays(2_000n, 'x/thin', act)), inMessage('M1', productPays(3_000n, 'x/thin', act))]]]
    for (const [name, payouts] of pays) {
      const plan = [funding(5_000n + input), inMessage('B0', paysProduct(5_000n)), inMessage('M1', paysProduct(input)), ...payouts]
      const label = `input ${input}, ${name}`
      assert.deepEqual(await plain(plan), { 'x/thin': '5000' }, label)
      const away = [...plan, inMessage('R2', shields(5_000n, 'x/thin')), outside(5_000n, 'x/thin'), inMessage('S3', paysProduct(5_000n, 'x/thin')),
        inMessage('S3', productPays(5_000n, 'rune', act))]
      assert.deepEqual(await plain(away), {}, `${label}: shielded, a third party's x/thin sold`)
      assert.equal(decideOwnFunds(await readEvents(away), [{ denom: 'rune', amount: 5_000n }]).granted, false, label)
      assert.deepEqual(await plain([...away, inMessage('W4', productPays(input, 'rune', ownCall))]), {}, `${label}: the new range withdrawn after`)
      assert.deepEqual(await plain([...plan, inMessage('W4', productPays(input, 'rune', ownCall))]), { rune: String(input), 'x/thin': String(5_000n - turned) },
        `${label}: the new range withdrawn, the x/thin held`)
    }
  }
})

test('OWNFUNDS-MADE-UNITS round 2: P5 with the owner\'s switch off waits the RUNE; P2 and the phantom count the account\'s own units once; P4 at most the input', async () => {
  // P5: made x/thin through the Reserve (free again), sold in one own call: 600 for 600 RUNE, 400 back. P1 off: the RUNE wait (4.1), the
  // 400 are own. P1 on (the owner's decision of 30.11.2026, FREE_UNITS_FIN_SALE): rune 600 as before.
  const bought = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('R1', shields(1_000n, 'x/thin')), funding(1_000n, 'x/thin')]
  for (const [name, payouts] of everyOrder('M2', 400n, 600n)) {
    const sold = [...bought, inMessage('M2', paysProduct(1_000n, 'x/thin', fin)), ...payouts]
    assert.deepEqual(await plain(sold, p1Off), { 'x/thin': '400' }, `P5 ${name}`)
    assert.deepEqual(await plain(sold, P1_ON), { rune: '600', 'x/thin': '400' }, `P5 ${name}, P1 on`)
    assert.deepEqual(await plain(sold), { 'x/thin': '400' }, `P5 ${name}, the default (round 2: P1 off)`)
  }
  // P2: free x/thin sold, the RUNE to the Reserve, a third party's 1,000 RUNE buy 1,000 x/thin in an own call. P1 off: the RUNE wait and the
  // 1,000 x/thin are the account's own units, counted once; P1 on: the RUNE own and the x/thin foreign (before: both, 2,000 of 1,000).
  const p2 = [funding(1_000n, 'x/thin'), inMessage('S1', paysProduct(1_000n, 'x/thin', fin)), inMessage('S1', productPays(1_000n, 'rune', act, fin))]
  const p2Later = [...p2, inMessage('R2', shields(1_000n, 'rune')), outside(1_000n), inMessage('S3', paysProduct(1_000n, 'rune', fin)), inMessage('S3', productPays(1_000n, 'x/thin', act, fin))]
  const off = await shielded(p2Later, p1Off)
  assert.deepEqual([off.shielded, off.own], [{ rune: '0' }, { 'x/thin': '1000' }], 'P2, P1 off')
  const on = await shielded(p2Later, P1_ON)
  assert.deepEqual([on.shielded, on.own], [{ rune: '1000' }, {}], 'P2, P1 on')
  // The phantom: 1,000 free x/thin sold for 1,000 RUNE, then a claim of 1,000 x/thin. P1 off: the RUNE wait, the x/thin own once.
  const phantom = [funding(1_000n, 'x/thin'), inMessage('S1', paysProduct(1_000n, 'x/thin', fin)), inMessage('S1', productPays(1_000n, 'rune', act, fin)),
    inMessage('C2', productPays(1_000n, 'x/thin', claim, fin))]
  assert.deepEqual(await plain(phantom, p1Off), { 'x/thin': '1000' }, 'phantom, P1 off')
  // P4: made x/thin parked as an ask; a third party's RUNE buys 1,000 x/thin in an own call; the ask claimed: at most the 1,000 RUNE input.
  const p4 = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('A2', paysProduct(1_000n, 'x/thin', fin)), outside(1_000n), inMessage('S3', paysProduct(1_000n, 'rune', fin)), inMessage('S3', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('C4', productPays(1_000n, 'rune', claim, fin))]
  for (const options of [p1Off, P1_ON]) {
    const own = await plain(p4, options)
    assert.ok(BigInt(own.rune ?? '0') + BigInt(own['x/thin'] ?? '0') <= 1_000n, `P4: ${JSON.stringify(own)}`)
  }
})

test('OWNFUNDS-MADE-UNITS round 3 (3) with the owner\'s switch off, before and after: a range withdrawn beside a sale of 1 free x/thin brings the 1 RUNE back by the tolerance only', async () => {
  const start = [funding(5_000n), funding(1n, 'x/thin'), inMessage('B0', paysProduct(5_000n))]
  const orders: Sends = [['one send', [inMessage('M1', productSends([[5_001n, 'rune']], act))]],
    ['range first', [inMessage('M1', productPays(5_000n, 'rune', act)), inMessage('M1', productPays(1n, 'rune', act))]],
    ['proceeds first', [inMessage('M1', productPays(1n, 'rune', act)), inMessage('M1', productPays(5_000n, 'rune', act))]]]
  for (const [name, payouts] of orders) {
    const plan = [...start, inMessage('M1', paysProduct(1n, 'x/thin')), ...payouts]
    assert.deepEqual(await plain(plan, p1Off), { rune: '5001' }, name)
    const away = [...plan, inMessage('R2', shields(5_001n, 'rune'))]
    for (const [later, events] of [['a third party\'s x/thin sold', [outside(5_000n, 'x/thin'), inMessage('S3', paysProduct(5_000n, 'x/thin')), inMessage('S3', productPays(5_000n, 'rune', act))]],
      ['a third party\'s x/thin as an ask, claimed', [outside(5_000n, 'x/thin'), inMessage('A3', paysProduct(5_000n, 'x/thin')), inMessage('C4', productPays(5_000n, 'rune', claim))]],
      ['a claim', [inMessage('C4', productPays(5_000n, 'rune', claim))]]] as Sends) {
      assert.deepEqual(await plain([...away, ...events], p1Off), {}, `${name}: ${later}`)
    }
  }
})

test('OWNFUNDS-MADE-UNITS round 4 (1), before and after: an ask of free x/thin beside a buy, the ask retracted after the units left or with them held (Tier 3)', async () => {
  const base = [funding(500n), funding(1_000n, 'x/thin'), inMessage('A1', paysProduct(1_000n, 'x/thin')), inMessage('B2', paysProduct(500n)),
    inMessage('B2', productPays(500n, 'x/thin', act))]
  const shieldedBase = [...base, inMessage('R3', shields(500n, 'x/thin'))]
  const third = [...shieldedBase, outside(500n, 'x/thin'), inMessage('S4', paysProduct(500n, 'x/thin')), inMessage('S4', productPays(500n, 'rune', act))]
  // F5 and F5b: the ask retracted after the made units left: 500 of its units (the other 500 stood for the buy, either or).
  assert.deepEqual(await plain([...third, inMessage('W6', productPays(1_000n, 'x/thin', ownCall))]), { 'x/thin': '500' }, 'F5')
  // OWNFUNDS-MADE-UNITS round 2 (F3) kept the rule from a coin the account still offered there (500 here). Round 3 (O): F3's exception
  // keeps back only what is still offered net of what came back: the buy's 500 x/thin closed 500 of the 1,000 offered, step 2 (b) gives the
  // other 500 back one for one, and the rest of the 1,000 can only be the ask unfilled (FIN pays an owner its unspent offer and proceeds):
  // 1,000, the T reading. The 500 the rule makes carry no ordinary lot (the buy's basis left with the shielded units), so they count
  // nothing anywhere else and the Reserve takes none of them as own (R1).
  assert.deepEqual(await plain([...shieldedBase, inMessage('W6', productPays(1_000n, 'x/thin', ownCall))]), { 'x/thin': '1000' }, 'F5b')
  // F5c: the made units held, the ask retracted: 1,000 of the 1,500 (the 500 made turned foreign for the ask's units back).
  assert.deepEqual(await plain([...base, inMessage('W6', productPays(1_000n, 'x/thin', ownCall))]), { 'x/thin': '1000' }, 'F5c')
  // A (round 4 (3)), the same on the pair: 1,000 free x/thin as an ask, a buy of 500, the ask retracted: 1,000 of 1,500.
  const a0 = [funding(500n), funding(1_000n, 'x/thin'), inMessage('A0', paysProduct(1_000n, 'x/thin', fin)), inMessage('M1', paysProduct(500n, 'rune', fin)),
    inMessage('M1', productPays(500n, 'x/thin', act, fin))]
  assert.deepEqual(await plain([...a0, inMessage('W2', productPays(1_000n, 'x/thin', ownCall, fin))]), { 'x/thin': '1000' }, 'A')
})

test('OWNFUNDS-MADE-UNITS round 4 (3), before and after: a sale of free x/thin beside an own bid draws the bid\'s lots; a range; the control at 5,235 and 5,200', async () => {
  // F: a 5,000 RUNE bid; 1,000 free x/thin sold for 5,000 RUNE in a later own call; the bid retracted: 5,000 (the sale's payout draws the bid's
  // lots one for one, pooled), whatever the owner's switch.
  const f0 = [funding(5_000n), funding(1_000n, 'x/thin'), inMessage('B0', paysProduct(5_000n, 'rune', fin))]
  const sale = [...f0, inMessage('M1', paysProduct(1_000n, 'x/thin', fin)), inMessage('M1', productPays(5_000n, 'rune', act, fin))]
  for (const options of [p1Off, { prices: MARKETS }]) {
    assert.deepEqual(await plain([...sale, inMessage('W2', productPays(5_000n, 'rune', ownCall, fin))], options), { rune: '5000' }, 'F')
    const first = await shielded([...sale, inMessage('R2', shields(5_000n, 'rune')), inMessage('W3', productPays(5_000n, 'rune', ownCall, fin))], options)
    assert.deepEqual([first.shielded, first.own], [{ rune: '5000' }, {}], 'F, the sale\'s RUNE shielded first')
  }
  // The range variant: 1,000 RUNE and 1,000 free x/thin in a range, a buy of 500 x/thin with 500 RUNE, the range withdrawn.
  const r0 = [funding(1_500n), funding(1_000n, 'x/thin'), inMessage('B0', paysProduct(1_000n, 'rune', fin)), inMessage('B0', paysProduct(1_000n, 'x/thin', fin)),
    inMessage('M1', paysProduct(500n, 'rune', fin)), inMessage('M1', productPays(500n, 'x/thin', act, fin))]
  assert.deepEqual(await plain([...r0, inMessage('W2', productSends([[1_000n, 'rune'], [1_000n, 'x/thin']], ownCall))]), { rune: '1000', 'x/thin': '1000' }, 'range')
  // The control: a 5,000 RUNE bid, `sold` free x/thin sold later for as many RUNE, the bid withdrawn: 5,000 and the 5 % tolerance.
  for (const [sold, right] of [[1n, 5_001n], [300n, 5_235n], [1_000n, 5_200n]] as Array<[bigint, bigint]>) {
    const ctl = [funding(5_000n), funding(sold, 'x/thin'), inMessage('B0', paysProduct(5_000n)), inMessage('M1', paysProduct(sold, 'x/thin')),
      inMessage('M1', productPays(sold, 'rune', act)), inMessage('W2', productPays(5_000n, 'rune', ownCall))]
    for (const options of [p1Off, { prices: MARKETS }]) assert.deepEqual(await plain(ctl, options), { rune: String(right) }, `control, sold ${sold}`)
  }
})

test('OWNFUNDS-MADE-UNITS claims of fills: a resting bid filled in part and claimed is made units by the rule (C5), either or with the rest retracted', async () => {
  // A 1,000 RUNE bid on x/thin, 40 % filled by a third party and claimed (400 x/thin), the rest retracted (600 RUNE). Before: the claim was
  // capped (no price: nothing), so the account's own fill waited.
  const bid = [funding(1_000n), inMessage('B0', paysProduct(1_000n, 'rune', fin)), inMessage('C1', productPays(400n, 'x/thin', claim, fin))]
  assert.deepEqual(await plain(bid), { 'x/thin': '400' })
  // The rest retracted with the x/thin held: the RUNE back draws the pooled basis and turns that share of the x/thin foreign (either or).
  assert.deepEqual(await plain([...bid, inMessage('W2', productPays(600n, 'rune', ownCall, fin))]), { rune: '600', 'x/thin': '160' })
  // Retracted first: the RUNE one for one, then the claim of the fill.
  assert.deepEqual(await plain([funding(1_000n), inMessage('B0', paysProduct(1_000n, 'rune', fin)), inMessage('W2', productPays(600n, 'rune', ownCall, fin)),
    inMessage('C1', productPays(400n, 'x/thin', claim, fin))]), { rune: '600', 'x/thin': '400' })
  // The x/thin shielded first: the basis is frozen, the 600 RUNE wait (Tier 3, toward waiting). OWNFUNDS-MADE-UNITS round 2 (R1): the
  // Reserve does not take the pair's made units as own either (they take R; docs/ownfunds-made-units.md 1.9).
  const away = await shielded([...bid, inMessage('R2', shields(400n, 'x/thin')), inMessage('W3', productPays(600n, 'rune', ownCall, fin))], { prices: MARKETS })
  assert.deepEqual([away.shielded, away.own], [{ 'x/thin': '0' }, {}])
  // A claim on a contract that is none of FIN's pairs stays capped (nothing without a price).
  assert.deepEqual(await plain([funding(1_000n), inMessage('B0', paysProduct(1_000n, 'rune', anyContract)), inMessage('C1', productPays(400n, 'x/thin', claim, anyContract))]), {})
})

test('OWNFUNDS-MADE-UNITS free units into a frozen basis (4.1): free units sent to their maker never unlock the basis of the made units that left', async () => {
  // An app: 1,000 own RUNE deposited for 1,000 receipts, the receipts shielded; 1 free receipt (the Reserve) redeemed for 1,000 RUNE. Before:
  // the free unit was parked and unlocked the frozen basis (1,000 own).
  const app = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', bow)), inMessage('D1', productPays(1_000n, 'x/bow-shares', mint, bow)),
    inMessage('R2', shields(1_000n, 'x/bow-shares')), funding(1n, 'x/bow-shares'), inMessage('W3', paysProduct(1n, 'x/bow-shares', bow)),
    inMessage('W3', productPays(1_000n, 'rune', act, bow))]
  for (const options of [p1Off, { prices: MARKETS }]) assert.deepEqual(await plain(app, options), {})
  // On the pair: bought, shielded, 1 free unit sold into a third party's 1,000 RUNE bid: nothing with the owner's switch off.
  const pair = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('R2', shields(1_000n, 'x/thin')), funding(1n, 'x/thin'), inMessage('S3', paysProduct(1n, 'x/thin', fin)), inMessage('S3', productPays(1_000n, 'rune', act, fin))]
  assert.deepEqual(await plain(pair, p1Off), {})
  // Sent back as an ask and retracted: the free unit comes back, the basis stays frozen.
  assert.deepEqual(await plain([...pair.slice(0, 5), inMessage('A3', paysProduct(1n, 'x/thin', fin)), inMessage('W4', productPays(1n, 'x/thin', ownCall, fin)),
    inMessage('W5', productPays(1_000n, 'rune', ownCall, fin))], p1Off), { 'x/thin': '1' })
})

test('OWNFUNDS-MADE-UNITS the P1 construction (4.1): 1 free unit sold into a bid of N on the pair is nothing own for any N with the owner\'s switch off; on, the book\'s payout (the hole 4.1 states)', async () => {
  for (const n of [1n, 1_000n, 1_000_000_000n, 10n ** 15n]) {
    const sale = [funding(1n, 'x/thin'), inMessage('S1', paysProduct(1n, 'x/thin', fin)), inMessage('S1', productPays(n, 'rune', act, fin))]
    assert.deepEqual(await plain(sale, p1Off), {}, `N ${n}`)
    assert.deepEqual(await plain(sale), {}, `N ${n}, the default`)
    assert.deepEqual(await plain(sale, P1_ON), { rune: String(n) }, `N ${n}, P1 on`)
    // Fresh sub-wallets do not add up: each reading is one sub-wallet, and each is nothing.
    assert.equal(decideOwnFunds(await readEvents(sale, p1Off), [{ denom: 'rune', amount: n }]).granted, false, `N ${n}`)
    assert.equal(decideOwnFunds(await readEvents(sale), [{ denom: 'rune', amount: n }]).granted, false, `N ${n}, the default`)
  }
  // OWNFUNDS-MADE-UNITS round 2 (P1, ownFunds.ts:329): the switch is off by default (C4, docs/ownfunds-made-units.md 4.1): with it on, any
  // amount of new money in a bid would skip its wait through one free unit; off, the surplus of such a sale waits R (toward waiting).
  assert.equal(FREE_UNITS_FIN_SALE, false)
})

// ---- OWNFUNDS-MADE-UNITS ROUND 2: the ten confirmed findings of the fourth review of the made-units model, each a test that fails at 846b792. ----
/** A second FIN pair of Rujira's own (x/thin against another quote). */
const finB = thor(48, 32)
/** Two FIN pairs (`fin`, `finB`); RUNE and the coins of `table` priced (RUNE per unit), every other coin no market prices. */
const twoPairs = (table: Record<string, [bigint, bigint]> = {}, from = 0): PriceReference => ({
  async runePrice(denom, height) {
    if (denom === 'rune') return { num: 1n, den: 1n }
    return table[denom] && height >= from ? { num: table[denom][0], den: table[denom][1] } : undefined
  },
  async noMarket(denom, height) { return denom !== 'rune' && !(table[denom] && height >= from) },
  async finPair(contract) { return contract === fin || contract === finB },
})
const PAIRS: OwnFundsOptions = { prices: twoPairs({ usdc: [1n, 1n] }) }
const atHeight = <T extends FlowEvent>(event: T, height: number, index = 0): T => ({ ...event, at: { height, index, event: index } })
/** The Reserve's view: per coin, how much of what the sub-wallet paid it the Reserve took as own (`reserveDebits`). */
const toReserve = async (events: FlowEvent[], options: OwnFundsOptions) => (await shielded(events, options)).shielded

test('OWNFUNDS-MADE-UNITS ROUND 2 F1 (ownFunds.ts:1314): the share of a claim counts own units any contract made; an ask retracted in full no longer cuts later claims', async () => {
  // A1: 1,000 bow shares (made by bow) asked on fin and retracted; a 100,000 RUNE bid on fin filled and claimed. Before: 1,000 (the
  // claim's share 0: units another contract made counted as no own share of the position).
  const a1Head = [funding(101_000n), inMessage('D1', paysProduct(1_000n, 'rune', bow)), inMessage('D1', productPays(1_000n, 'x/bow-shares', mint, bow))]
  const a1Ask = [inMessage('A2', paysProduct(1_000n, 'x/bow-shares', fin)), inMessage('W3', productPays(1_000n, 'x/bow-shares', ownCall, fin))]
  const a1Bid = [inMessage('B4', paysProduct(100_000n, 'rune', fin)), inMessage('C5', productPays(100_000n, 'x/bow-shares', claim, fin))]
  assert.deepEqual(await plain([...a1Head, ...a1Bid], PAIRS), { 'x/bow-shares': '101000' }, 'A1 control')
  assert.deepEqual(await plain([...a1Head, ...a1Ask, ...a1Bid], PAIRS), { 'x/bow-shares': '101000' }, 'A1')
  // A2: x/thin bought on fin, asked on finB and retracted (1,000 units or 1); a 500 RUNE bid on finB claimed. Before: 1,000.
  const a2Head = [funding(1_500n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  const a2Ask = (units: bigint) => [inMessage('A2', paysProduct(units, 'x/thin', finB)), inMessage('W3', productPays(units, 'x/thin', ownCall, finB))]
  const a2Bid = [inMessage('B4', paysProduct(500n, 'rune', finB)), inMessage('C5', productPays(500n, 'x/thin', claim, finB))]
  for (const units of [1_000n, 1n]) assert.deepEqual(await plain([...a2Head, ...a2Ask(units), ...a2Bid], PAIRS), { 'x/thin': '1500' }, `A2 ${units}`)
  // The 1-unit trigger before a 1,000,000 RUNE bid. Before: 1,000 of 1,001,000.
  const big = [funding(1_001_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)), ...a2Ask(1n),
    inMessage('B4', paysProduct(1_000_000n, 'rune', finB)), inMessage('C5', productPays(1_000_000n, 'x/thin', claim, finB))]
  assert.deepEqual(await plain(big, PAIRS), { 'x/thin': '1001000' }, 'A2 big')
  // A4: the same with a USDC bid on finB.
  const a4 = [funding(1_000n), funding(500n, 'usdc'), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    ...a2Ask(1_000n), inMessage('B4', paysProduct(500n, 'usdc', finB)), inMessage('C5', productPays(500n, 'x/thin', claim, finB))]
  assert.deepEqual(await plain(a4, PAIRS), { 'x/thin': '1500' }, 'A4')
  // I2: a third party's value in the bid still lowers the share (a 1,000 RUNE bid, 1 own): the claim counts 1 of 1,000.
  const mixed = [funding(1n), outside(999n), inMessage('B4', paysProduct(1_000n, 'rune', finB)), inMessage('C5', productPays(1_000_000n, 'x/thin', claim, finB))]
  assert.deepEqual(await plain(mixed, PAIRS), { 'x/thin': '1000' }, 'a third party\'s bid')
  // A5: 1,000 bow shares asked on fin, still resting, filled with x/thin and claimed: the share is that of the resting offer, own units bow
  // made, so the 1,000 x/thin are own. Before: nothing. A third party's shares asked the same way: nothing (I2).
  const a5 = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', bow)), inMessage('D1', productPays(1_000n, 'x/bow-shares', mint, bow)),
    inMessage('A2', paysProduct(1_000n, 'x/bow-shares', fin)), inMessage('C3', productPays(1_000n, 'x/thin', claim, fin))]
  assert.deepEqual(await plain(a5, PAIRS), { 'x/thin': '1000' }, 'A5')
  const a5Theirs = [outside(1_000n, 'x/bow-shares'), inMessage('A2', paysProduct(1_000n, 'x/bow-shares', fin)), inMessage('C3', productPays(1_000n, 'x/thin', claim, fin))]
  assert.deepEqual(await plain(a5Theirs, PAIRS), {}, 'A5, a third party\'s shares')
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F2 (ownFunds.ts:1255): E-53\'s message share is that of what the message paid the contract that pays, not of the whole message', async () => {
  // C2: 1,000,000 own RUNE to finB (a capped contract here) and a third party's 1 x/thin to fin in one message; finB pays 1,000,000 USDC.
  // Before: nothing (the message's share, 0 of 1 x/thin, limited finB's draw).
  const capped: OwnFundsOptions = { prices: priceTable({ usdc: [1n, 1n] }) }
  const c2 = (first: 'dust' | 'swap') => {
    const dust = inMessage('M1', paysProduct(1n, 'x/thin', fin))
    const swap = inMessage('M1', paysProduct(1_000_000n, 'rune', finB))
    return [funding(1_000_000n), outside(1n, 'x/thin'), ...(first === 'dust' ? [dust, swap] : [swap, dust]), inMessage('M1', productPays(1_000_000n, 'usdc', act, finB))]
  }
  for (const first of ['dust', 'swap'] as const) {
    assert.deepEqual(await plain(c2(first), capped), { usdc: '1000000' }, `C2 ${first} first`)
    assert.deepEqual(await plain(c2(first), PAIRS), { usdc: '1000000' }, `C2 ${first} first, finB a pair`)
  }
  // I2: a third party's value paid into the paying contract still lowers its share: 1 own RUNE beside 999,999 of another's: 1 USDC (and 5 %).
  const theirs = [funding(1n), outside(999_999n), inMessage('M1', paysProduct(1_000_000n, 'rune', finB)), inMessage('M1', productPays(1_000_000n, 'usdc', act, finB))]
  assert.deepEqual(await plain(theirs, capped), { usdc: '1' })
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F3 (ownFunds.ts:1317): an own call on a FIN pair that is neither an action nor a claim (a range withdrawn) makes units of a coin no market prices by the rule', async () => {
  const start = [funding(5_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin))]
  // D1: the range converted in full, withdrawn alone: 5,000 x/thin. Before: nothing (the 5,000 RUNE waited).
  const d1 = [...start, inMessage('W1', productPays(5_000n, 'x/thin', ownCall, fin))]
  assert.deepEqual(await plain(d1), { 'x/thin': '5000' })
  // D2: 4,000 RUNE and 1,000 x/thin back: both own, in every order. Before: rune 4,000 only.
  const d2: Array<[string, FlowEvent[]]> = [
    ['x/thin first', [inMessage('W1', productPays(1_000n, 'x/thin', ownCall, fin)), inMessage('W1', productPays(4_000n, 'rune', ownCall, fin))]],
    ['rune first', [inMessage('W1', productPays(4_000n, 'rune', ownCall, fin)), inMessage('W1', productPays(1_000n, 'x/thin', ownCall, fin))]],
    ['one send', [inMessage('W1', productSends([[4_000n, 'rune'], [1_000n, 'x/thin']], ownCall, fin))]],
  ]
  for (const [name, payouts] of d2) assert.deepEqual(await plain([...start, ...payouts]), { rune: '4000', 'x/thin': '1000' }, `D2 ${name}`)
  // Either or: the x/thin sold back on the pair bring the range's RUNE back, never more; a third party's range withdrawn is nothing.
  assert.deepEqual(await plain([...d1, inMessage('S2', paysProduct(5_000n, 'x/thin', fin)), inMessage('S2', productPays(5_000n, 'rune', act, fin))]), { rune: '5000' })
  assert.deepEqual(await plain([outside(5_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin)), inMessage('W1', productPays(5_000n, 'x/thin', ownCall, fin))]), {})
  // Not on a pair: the cap, as before.
  assert.deepEqual(await plain([funding(5_000n), inMessage('B0', paysProduct(5_000n, 'rune', anyContract)), inMessage('W1', productPays(5_000n, 'x/thin', ownCall, anyContract))]), {})
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F4 (ownFunds.ts:1341): made units of another contract paid back in a two-coin own action come back as that contract\'s, their basis active again', async () => {
  const noPrices: OwnFundsOptions = { prices: { async runePrice() { return undefined }, async noMarket() { return true }, async finPair(contract) { return contract === fin || contract === finB } } }
  // B1: bow shares asked on fin; one call pays 10 RUNE and gets the 1,000 shares back; the shares redeemed at bow for 1,000 RUNE. Before: 0.
  const d1 = [funding(1_010n), inMessage('D1', paysProduct(1_000n, 'rune', bow)), inMessage('D1', productPays(1_000n, 'x/bow-shares', mint, bow)),
    inMessage('A2', paysProduct(1_000n, 'x/bow-shares', fin))]
  const m3 = [...d1, inMessage('M3', paysProduct(10n, 'rune', fin)), inMessage('M3', productPays(1_000n, 'x/bow-shares', act, fin))]
  const r4 = [...m3, inMessage('R4', paysProduct(1_000n, 'x/bow-shares', bow)), inMessage('R4', productPays(1_000n, 'rune', act, bow))]
  assert.deepEqual(await plain(r4, noPrices), { rune: '1000' }, 'B1')
  // B2: x/thin bought on fin, asked on finB; one call on finB pays 10 RUNE and gets them back; sold back on fin for 1,000 RUNE. Before: 0.
  const s3 = [funding(1_010n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('S2', paysProduct(1_000n, 'x/thin', finB)), inMessage('S3', paysProduct(10n, 'rune', finB)), inMessage('S3', productPays(1_000n, 'x/thin', act, finB))]
  assert.deepEqual(await plain([...s3, inMessage('S4', paysProduct(1_000n, 'x/thin', fin)), inMessage('S4', productPays(1_000n, 'rune', act, fin))], noPrices), { rune: '1000' }, 'B2')
  // I2: the units back are worth their maker's basis once: sold on fin into a third party's bid of 1,000,000, at most the 1,000 RUNE and 5 %.
  const evil = [funding(1_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/evil', act, fin)),
    inMessage('S2', paysProduct(1_000n, 'x/evil', finB)), outside(1_000_000n), inMessage('S3', paysProduct(1_000_000n, 'rune', finB)),
    inMessage('S3', productPays(1_000n, 'x/evil', act, finB)), inMessage('S4', paysProduct(1_000n, 'x/evil', fin)), inMessage('S4', productPays(1_000_000n, 'rune', act, fin))]
  const own = await plain(evil, { prices: twoPairs(), freeUnitsFinSale: false })
  assert.ok(BigInt(own.rune ?? '0') <= 1_050n, JSON.stringify(own))
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F5 (ownFunds.ts:1314): the share of a claim is that of what the account has offered since it last came back, not of its lifetime position', async () => {
  // 'C held': a 5,000 RUNE bid; a buy of 1,000 x/thin with 1,000 RUNE (400 RUNE back); the bid retracted: rune 6,400 and x/thin 107 of
  // 1,000 own. Then the 1,000 x/thin asked and retracted in full; an own 1,000 RUNE bid claimed. Before: 214 (the lifetime share 107/1,000
  // of x/thin cut the claim); right 1,107.
  const buy = [inMessage('M1', productSends([[400n, 'rune'], [1_000n, 'x/thin']], act))]
  const cHeld = [funding(7_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin)), inMessage('M1', paysProduct(1_000n, 'rune', fin)), ...buy,
    inMessage('W3', productPays(5_000n, 'rune', ownCall, fin))]
  assert.deepEqual(await plain(cHeld), { rune: '6400', 'x/thin': '107' })
  const asked = [...cHeld, inMessage('A4', paysProduct(1_000n, 'x/thin', fin)), inMessage('W5', productPays(1_000n, 'x/thin', ownCall, fin))]
  const claimed = [...asked, inMessage('B6', paysProduct(1_000n, 'rune', fin)), inMessage('C7', productPays(1_000n, 'x/thin', claim, fin))]
  assert.deepEqual(await plain(claimed), { rune: '5400', 'x/thin': '1107' })
  // The sale variant: the 1,000 x/thin sold for 600 RUNE first; then a 1,000 RUNE bid claimed: the 1,000 x/thin own.
  const sold = [...cHeld, inMessage('S4', paysProduct(1_000n, 'x/thin', fin)), inMessage('S4', productPays(600n, 'rune', act, fin))]
  const after = await plain([...sold, inMessage('B6', paysProduct(1_000n, 'rune', fin)), inMessage('C7', productPays(1_000n, 'x/thin', claim, fin))])
  assert.equal(after['x/thin'], '1000', JSON.stringify(after))
  // I2: a bid with a third party's value in it (the own RUNE shielded first): the share counts what the account offered in RUNE since RUNE
  // last came back in full (the 600 the buy consumed with it), but units made by the rule are worth only their basis: sold back into a third
  // party's bid of 1,000,000 they bring at most the own RUNE still at the pair (1,600) and 5 %; the Reserve takes none of them as own (R1).
  const half = [...asked, inMessage('R5', shields(6_400n, 'rune')), funding(1_000n), outside(1_000n), inMessage('B6', paysProduct(2_000n, 'rune', fin)),
    inMessage('C7', productPays(2_000n, 'x/thin', claim, fin))]
  const units = BigInt((await plain(half))['x/thin'] ?? '0')
  assert.ok(units >= 1_107n && units <= 2_107n, String(units))
  const back = await plain([...half, outside(1_000_000n), inMessage('S8', paysProduct(3_000n, 'x/thin', fin)), inMessage('S8', productPays(1_000_000n, 'rune', act, fin))])
  assert.ok(BigInt(back.rune ?? '0') <= 1_680n, JSON.stringify(back))
  assert.deepEqual(await toReserve([...half, inMessage('R8', shields(units, 'x/thin'))], { prices: MARKETS }), { rune: '6400', 'x/thin': '0' })
  // A bid with a third party's value retracted in full closes the offer: a later own bid's claim is all own (before: about half, the
  // lifetime share). Left open (the third party's bid filled), the later claim keeps the lower share (I2).
  const mixedBid = [funding(1n), outside(999n), inMessage('B1', paysProduct(1_000n, 'rune', fin))]
  const ownBid = [funding(1_000n), inMessage('B3', paysProduct(1_000n, 'rune', fin)), inMessage('C4', productPays(1_000n, 'x/thin', claim, fin))]
  assert.deepEqual(await plain([...mixedBid, inMessage('W2', productPays(1_000n, 'rune', ownCall, fin)), ...ownBid]), { rune: '1', 'x/thin': '1000' }, 'closed')
  const open = await plain([...mixedBid, inMessage('C2', productPays(1_000n, 'x/thin', claim, fin)), ...ownBid])
  assert.ok(BigInt(open['x/thin'] ?? '0') <= 1_001n, JSON.stringify(open))
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F6 (ownFunds.ts:669): units paid into a contract leave as the units that keep their worth there; the Reserve takes the units it takes as own first', async () => {
  const onePair: OwnFundsOptions = { prices: { async runePrice() { return undefined }, async noMarket() { return true }, async finPair(contract) { return contract === fin } } }
  const both: OwnFundsOptions = { prices: { async runePrice() { return undefined }, async noMarket() { return true }, async finPair(contract) { return contract === fin || contract === finB } } }
  const base = [funding(1_000n), funding(1_000n, 'x/thin'), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  const sell = (tx: string, where: string) => [inMessage(tx, paysProduct(1_000n, 'x/thin', where)), inMessage(tx, productPays(1_000n, 'rune', act, where))]
  // E1: 1,000 sold on finB (or another app), then 1,000 on fin, and reversed: the made units go back to their maker: 1,000 RUNE. Before: 0.
  for (const [name, other, options] of [['finB', finB, both], ['an app', anyContract, onePair]] as Array<[string, string, OwnFundsOptions]>) {
    assert.deepEqual(await plain([...base, ...sell('S2', other), ...sell('S3', fin)], options), { rune: '1000' }, `E1 ${name}`)
    assert.deepEqual(await plain([...base, ...sell('S3', fin), ...sell('S2', other)], options), { rune: '1000' }, `E1 reversed ${name}`)
  }
  // E2: 1,000 shielded, the other 1,000 sold back on fin: the free units to the Reserve (own there), the made ones to fin: 1,000 RUNE.
  const e2 = [...base, inMessage('R2', shields(1_000n, 'x/thin')), ...sell('S3', fin)]
  assert.deepEqual(await plain(e2, onePair), { rune: '1000' }, 'E2')
  assert.deepEqual(await toReserve(e2, onePair), { 'x/thin': '1000' }, 'E2 Reserve')
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F7 (N1a, N1d, ownFunds.ts:1317): made units of a coin no market prices are own where they are, but the Reserve takes them as own only from a self-only contract (R1)', async () => {
  for (const N of [1_000_000n, 1_000_000_000_000n]) {
    const cases: Array<[string, FlowEvent[], string]> = [
      ['an own buy of 1 RUNE filled by a giveaway ask', [funding(1n), inMessage('S1', paysProduct(1n, 'rune', fin)), inMessage('S1', productPays(N, 'x/thin', act, fin))], 'x/thin'],
      ['an own bid of 1 RUNE filled and claimed', [funding(1n), inMessage('B0', paysProduct(1n, 'rune', fin)), inMessage('C1', productPays(N, 'x/thin', claim, fin))], 'x/thin'],
      ['an app the account made mints N for 1 RUNE', [funding(1n), inMessage('D1', paysProduct(1n, 'rune', anyContract)), inMessage('D1', productPays(N, 'x/evil', mint, anyContract))], 'x/evil'],
    ]
    for (const [name, events, denom] of cases) {
      const reading = await readEvents(events)
      // Own where they are (I1 at their maker), never attested into the Reserve without R (before: granted, and the shield own in full).
      assert.deepEqual(entries(reading.own), { [denom]: String(N) }, name)
      assert.deepEqual(decideOwnFunds(reading, [{ denom, amount: N }]), { granted: false, kind: 'not_own_funds', own: [{ denom, amount: 0n }] }, name)
      assert.deepEqual(await toReserve([...events, inMessage('R2', shields(N, denom))], { prices: MARKETS }), { [denom]: '0' }, name)
    }
  }
  // A self-only contract's made units and free units: taken as own, as before; a shield of both takes the free ones first.
  const selfOnly = [funding(1_000n), inMessage('D1', paysProduct(1_000n, 'rune', anyContract)), inMessage('D1', productPays(1_000n, 'x/evil', { ...mint, selfOnly: true as const }, anyContract))]
  assert.deepEqual(decideOwnFunds(await readEvents(selfOnly), [{ denom: 'x/evil', amount: 1_000n }]), { granted: true })
  const mixed = [funding(1n), funding(10n, 'x/thin'), inMessage('S1', paysProduct(1n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin))]
  assert.deepEqual(ownAmountsOf(await readEvents(mixed), [{ denom: 'x/thin' }]), [{ denom: 'x/thin', amount: 10n }])
  assert.deepEqual(await toReserve([...mixed, inMessage('R2', shields(10n, 'x/thin'))], { prices: MARKETS }), { 'x/thin': '10' })
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F8 (N1b, ownFunds.ts:1126): made units carried into another contract count there at their own basis once, never at a price', async () => {
  const U = 1_000_000n
  const H = 10_000
  const later: OwnFundsOptions = { prices: twoPairs({ 'x/thin': [1n, 1n], usdc: [1n, 1n] }, H) }
  const made = [atHeight(funding(1n), 200), atHeight(inMessage('S1', paysProduct(1n, 'rune', fin)), 300), atHeight(inMessage('S1', productPays(U, 'x/thin', act, fin)), 300, 1)]
  const sale = (product: string, denom: string) => [atHeight(inMessage('S2', paysProduct(U, 'x/thin', product)), H + 10), atHeight(inMessage('S2', productPays(U, denom, act, product)), H + 10, 1)]
  // Sold once priced, at an app the account made and at finB: the 1 RUNE they were made for (before: 1,000,000 RUNE, 1,000,000 USDC).
  assert.deepEqual(await plain([...made, ...sale(anyContract, 'rune')], later), { rune: '1' })
  assert.deepEqual(await plain([...made, ...sale(finB, 'usdc')], later), { usdc: '1' })
  // At the maker: the 1 RUNE, as before; and once only: the basis drawn elsewhere is gone at the maker.
  assert.deepEqual(await plain([...made, ...sale(fin, 'rune')], later), { rune: '1' })
  assert.deepEqual(await plain([...made, ...sale(anyContract, 'rune'), atHeight(inMessage('W3', productPays(1n, 'rune', ownCall, fin)), H + 20)], later), { rune: '1' })
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F9 (N1c, ownFunds.ts:1397): made units of another contract paid into an action are no basis of what it makes', async () => {
  const H = 10_000
  const later: OwnFundsOptions = { prices: twoPairs({ 'x/thin': [1n, 1n] }, H) }
  const bought = [atHeight(funding(1n), 200), atHeight(inMessage('S1', paysProduct(1n, 'rune', fin)), 300), atHeight(inMessage('S1', productPays(1_000_000n, 'x/thin', act, fin)), 300, 1)]
  // The mint path: the x/thin into an app that mints 1 x/zzz; once x/thin is priced, the x/zzz redeemed for 1,000,000 RUNE. Before: 1,000,000.
  const n1c = [...bought, atHeight(inMessage('M1', paysProduct(1_000_000n, 'x/thin', appA)), 400), atHeight(inMessage('M1', productPays(1n, 'x/zzz', mint, appA)), 400, 1),
    atHeight(inMessage('M2', paysProduct(1n, 'x/zzz', appA)), H + 10), atHeight(inMessage('M2', productPays(1_000_000n, 'rune', act, appA)), H + 10, 1)]
  assert.deepEqual(await plain(n1c, later), { rune: '1' })
  assert.deepEqual(await toReserve([...n1c, atHeight(inMessage('R3', shields(1n, 'rune')), H + 20)], later), { rune: '1' })
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F10 (N2, ownFunds.ts:1259, :1798): the yield allowance accrues on what a claim may draw, never on frozen lots or carried made units', async () => {
  const Y = Number(BLOCKS_PER_YEAR)
  const B = 1_000_000n
  const start = [atHeight(funding(B), 200), atHeight(inMessage('S1', paysProduct(B, 'rune', fin)), 300), atHeight(inMessage('S1', productPays(1_000n, 'x/thin', act, fin)), 300, 1),
    atHeight(inMessage('R2', shields(1_000n, 'x/thin')), 400), atHeight(funding(1n, 'x/thin'), 500), atHeight(inMessage('A3', paysProduct(1n, 'x/thin', fin)), 600)]
  // A third party fills the free unit's ask with B and the account claims a year or four later: before 250,018 and 1,000,000 own (the
  // allowance of the frozen B). Now only the allowance of the 100 blocks the basis was held before its units left (300 to 400), at most.
  const held100 = (B * 2_500n * 100n) / (BLOCKS_PER_YEAR * 10_000n)
  for (const [when, height] of [['a year', 700 + Y], ['four years', 700 + 4 * Y]] as Array<[string, number]>) {
    const own = BigInt((await plain([...start, atHeight(inMessage('C4', productPays(B, 'rune', claim, fin)), height)])).rune ?? '0')
    assert.ok(own <= held100, `${when}: ${own}`)
  }
  // Carried made units accrue at their basis: 1 RUNE buys 1,000,000 x/thin, carried into an app for a year: the allowance is of 1 RUNE.
  const carriedIn = [atHeight(funding(1n), 200), atHeight(inMessage('S1', paysProduct(1n, 'rune', fin)), 300), atHeight(inMessage('S1', productPays(1_000_000n, 'x/thin', act, fin)), 300, 1),
    atHeight(inMessage('P2', paysProduct(1_000_000n, 'x/thin', anyContract)), 400), atHeight(inMessage('W3', productPays(1_000_000n, 'x/thin', ownCall, anyContract)), 400 + Y),
    atHeight(inMessage('W4', productPays(1_000_000n, 'x/thin', ownCall, anyContract)), 400 + Y + 1)]
  assert.deepEqual(await plain(carriedIn), { 'x/thin': '1000000' })
  // Control: the lots held (not frozen) accrue as before: B at the pair a year, claimed back in RUNE: B and its year's allowance.
  const held = [atHeight(funding(B), 200), atHeight(inMessage('B1', paysProduct(B, 'rune', fin)), 300), atHeight(inMessage('C2', productPays(B + B / 4n, 'rune', claim, fin)), 300 + Y)]
  const own = BigInt((await plain(held)).rune ?? '0')
  assert.ok(own > B + B / 5n && own <= B + B / 4n + B / 20n, String(own))
})

test('OWNFUNDS-MADE-UNITS ROUND 2 F11 (P1, ownFunds.ts:329): the default reading does not count a FIN sale of free units no market prices by the book', async () => {
  // 1 free x/thin sold on the pair into a bid of N in an own call: before, by default, N own and a return of N granted.
  for (const n of [1_000n, 10n ** 15n]) {
    const sale = [funding(1n, 'x/thin'), inMessage('S1', paysProduct(1n, 'x/thin', fin)), inMessage('S1', productPays(n, 'rune', act, fin))]
    const reading = await readEvents(sale)
    assert.deepEqual(entries(reading.own), {}, String(n))
    assert.equal(decideOwnFunds(reading, [{ denom: 'rune', amount: n }]).granted, false, String(n))
  }
})

// ---- OWNFUNDS-MADE-UNITS ROUND 3: the five confirmed findings of the fifth review of the made-units model (B, O, C, CR2, N2b), each a
// test that fails at c4a5bc3 (code of 0a2de39); docs/ownfunds-made-units.md 1.10. ----
const M3 = 1_000_000n

test('OWNFUNDS-MADE-UNITS ROUND 3 B (ownFunds.ts:1424): a credit of a contract the message paid nothing is an own call of that contract, as when the call ran alone (a plan of several calls)', async () => {
  const start = [funding(6_000n), inMessage('B0', paysProduct(5_000n, 'rune', fin))]
  // B1: a converted 5,000 RUNE range withdrawn in a message that also pays 1,000 RUNE to finB, either order (paidIn is the message's,
  // the scope where the sub-wallet sent value). Before: {} both ways; alone (paidIn unset) x/thin 5,000.
  const withdraw = inMessage('W1', productPays(5_000n, 'x/thin', act, fin))
  const payment = inMessage('W1', paysProduct(1_000n, 'rune', finB))
  assert.deepEqual(await plain([...start, withdraw, payment], PAIRS), { 'x/thin': '5000' }, 'B1 withdraw first')
  assert.deepEqual(await plain([...start, payment, withdraw], PAIRS), { 'x/thin': '5000' }, 'B1 payment first')
  assert.deepEqual(await plain([...start, inMessage('W1', productPays(5_000n, 'x/thin', ownCall, fin)), inMessage('W2', paysProduct(1_000n, 'rune', finB))], PAIRS),
    { 'x/thin': '5000' }, 'B1 the calls one by one')
  // B2: the older range withdrawn and a new range placed on the same pair in one message; the new one withdrawn later. Before: {}, rune 1,000.
  const plan = [inMessage('W1', productPays(5_000n, 'x/thin', act, fin)), inMessage('W1', paysProduct(1_000n, 'rune', fin))]
  assert.deepEqual(await plain([...start, ...plan], PAIRS), { 'x/thin': '5000' }, 'B2')
  assert.deepEqual(await plain([...start, ...plan, inMessage('W2', productPays(1_000n, 'rune', ownCall, fin))], PAIRS), { rune: '1000', 'x/thin': '5000' }, 'B2 later')
  // B3: a range partly converted (4,000 RUNE, 1,000 x/thin) withdrawn in a message that pays an app. Before: rune 4,000 only.
  assert.deepEqual(await plain([...start, inMessage('W1', productSends([[4_000n, 'rune'], [1_000n, 'x/thin']], act, fin)), inMessage('W1', paysProduct(1_000n, 'rune', appA))], PAIRS),
    { rune: '4000', 'x/thin': '1000' }, 'B3')
  // I2: a pair the account offered nothing pays nothing own in such a message; units the rule makes of an own bid are worth its basis.
  assert.deepEqual(await plain([funding(1_000n), inMessage('W1', paysProduct(1_000n, 'rune', finB)), inMessage('W1', productPays(M3, 'x/thin', act, fin))], PAIRS), {}, 'B-I2 none')
  const bid = [funding(2_000n), inMessage('B0', paysProduct(1_000n, 'rune', fin)), inMessage('W1', paysProduct(1_000n, 'rune', finB)),
    inMessage('W1', productPays(M3, 'x/thin', act, fin)), inMessage('S2', paysProduct(M3, 'x/thin', fin)), inMessage('S2', productPays(M3, 'rune', act, fin))]
  const sold = await plain(bid, PAIRS)
  assert.ok(BigInt(sold.rune ?? '0') <= 1_050n && sold['x/thin'] === undefined, JSON.stringify(sold))
  // Receipts (OMK rows 5, 6, 9) are a contract's payout for a deposit the message paid it: an app paid nothing in a plan of several
  // calls pays no receipt, as alone. Before: the plan's 500 x/r were receipts, and their redemption raised the message share (1,000 USDC
  // where the calls one by one count 666).
  const deposit = [funding(2_000n), inMessage('D1', paysProduct(1_000n, 'rune', appA)), inMessage('D1', productPays(1_000n, 'x/r', act, appA))]
  const redeem = [inMessage('R1', paysProduct(1_500n, 'x/r', appA)), inMessage('R1', productPays(1_000n, 'usdc', act, appA))]
  const batched = await plain([...deposit, inMessage('W1', paysProduct(10n, 'rune', finB)), inMessage('W1', productPays(500n, 'x/r', act, appA)), ...redeem], PAIRS)
  const apart = await plain([...deposit, inMessage('W1', productPays(500n, 'x/r', ownCall, appA)), inMessage('W2', paysProduct(10n, 'rune', finB)), ...redeem], PAIRS)
  assert.deepEqual(batched, apart, 'receipts')
  assert.deepEqual(apart, { rune: '990', usdc: '666' }, 'receipts, the calls one by one')
})

test('OWNFUNDS-MADE-UNITS ROUND 3 O (ownFunds.ts:1661): F3\'s exception keeps back only what the account still offers of the coin at the pair, net of what came back of it', async () => {
  const M = M3
  const o1 = [funding(M + 1n), inMessage('S1', paysProduct(1n, 'rune', fin)), inMessage('S1', productPays(1n, 'x/thin', act, fin)),
    inMessage('R2', paysProduct(M, 'rune', fin)), inMessage('R2', paysProduct(1n, 'x/thin', fin))]
  const o1all = [...o1, inMessage('W3', productPays(M + 1n, 'x/thin', ownCall, fin))]
  // O1: a two-coin range (M RUNE and the 1 x/thin the pair made) converted and withdrawn alone: M + 1. Before: 1 (half: x/thin 1).
  assert.deepEqual(await plain(o1all, PAIRS), { 'x/thin': String(M + 1n) }, 'O1')
  assert.deepEqual(await plain([...o1, inMessage('W3', productSends([[M / 2n, 'rune'], [M / 2n + 1n, 'x/thin']], ownCall, fin))], PAIRS),
    { rune: String(M / 2n), 'x/thin': String(M / 2n + 1n) }, 'O1 half')
  assert.deepEqual(await plain([funding(M), inMessage('R2', paysProduct(M, 'rune', fin)), inMessage('W3', productPays(M, 'x/thin', ownCall, fin))], PAIRS), { 'x/thin': String(M) }, 'control')
  // O2: a converted RUNE range withdrawn while an ask of 1 free x/thin rests on the pair: M; M + 1 once the ask is retracted. Before: 1, 2.
  const o2 = [funding(M), funding(1n, 'x/thin'), inMessage('R1', paysProduct(M, 'rune', fin)), inMessage('A2', paysProduct(1n, 'x/thin', fin)),
    inMessage('W3', productPays(M, 'x/thin', ownCall, fin))]
  assert.deepEqual(await plain(o2, PAIRS), { 'x/thin': String(M) }, 'O2')
  assert.deepEqual(await plain([...o2, inMessage('W4', productPays(1n, 'x/thin', ownCall, fin))], PAIRS), { 'x/thin': String(M + 1n) }, 'O2 retracted')
  // Any size: 1 base unit of free x/thin in a 10^12 RUNE range. Before: 1.
  const N = 10n ** 12n
  assert.deepEqual(await plain([funding(N), funding(1n, 'x/thin'), inMessage('R2', paysProduct(N, 'rune', fin)), inMessage('R2', paysProduct(1n, 'x/thin', fin)),
    inMessage('W3', productPays(N + 1n, 'x/thin', ownCall, fin))], PAIRS), { 'x/thin': String(N + 1n) }, 'scale')
  // Where it showed: the units sold on finB for USDC. Before: usdc 1 (O1), nothing (O2).
  const sellB = (n: bigint, tx = 'S9') => [inMessage(tx, paysProduct(n, 'x/thin', finB)), inMessage(tx, productPays(n, 'usdc', act, finB))]
  assert.deepEqual(await plain([...o1all, ...sellB(M + 1n)], PAIRS), { usdc: String(M + 1n) }, 'O1 sold on finB')
  assert.deepEqual(await plain([...o2, ...sellB(M)], PAIRS), { usdc: String(M) }, 'O2 sold on finB')
  // I2: a third party's x/thin offered beside an own range stays the third party's; what the rule makes is worth its basis only (L2, R1).
  const usdcOf = (own: Record<string, string>) => BigInt(own.usdc ?? '0')
  const theirs = [funding(1_000n), outside(M, 'x/thin'), inMessage('R1', paysProduct(1_000n, 'rune', fin)), inMessage('A2', paysProduct(M, 'x/thin', fin)),
    inMessage('W3', productPays(M + 1_000n, 'x/thin', ownCall, fin))]
  assert.ok(BigInt((await plain(theirs, PAIRS))['x/thin'] ?? '0') <= 1_000n, 'O-I2')
  assert.ok(usdcOf(await plain([...theirs, ...sellB(M + 1_000n)], PAIRS)) <= 1_050n, 'A1')
  const a2 = [funding(1n), funding(1n, 'x/thin'), inMessage('R1', paysProduct(1n, 'rune', fin)), inMessage('A2', paysProduct(1n, 'x/thin', fin)),
    inMessage('W3', productPays(M, 'x/thin', ownCall, fin))]
  assert.ok(usdcOf(await plain([...a2, ...sellB(M)], PAIRS)) <= 2n, 'A2')
  const a3 = [funding(1_000n), funding(1n, 'x/thin'), outside(M, 'x/thin'), inMessage('R1', paysProduct(1_000n, 'rune', fin)),
    inMessage('A2', paysProduct(M + 1n, 'x/thin', fin)), inMessage('W3', productPays(M + 1_001n, 'x/thin', ownCall, fin))]
  assert.ok(usdcOf(await plain([...a3, ...sellB(M + 1_001n)], PAIRS)) <= 1_051n, 'A3 sold')
  const a3held = await readEvents(a3, PAIRS)
  assert.ok((a3held.own.get('x/thin') ?? 0n) - (a3held.unattested?.get('x/thin') ?? 0n) <= 1n, 'A3 attested')
  const a4 = [funding(1_000n), funding(1n, 'x/thin'), inMessage('R1', paysProduct(1_000n, 'rune', fin)), inMessage('A2', paysProduct(1n, 'x/thin', fin)),
    inMessage('W3', productPays(M, 'x/thin', ownCall, fin))]
  const back = (n: bigint, tx: string) => [inMessage(tx, paysProduct(n, 'x/thin', fin)), inMessage(tx, productPays(n, 'rune', act, fin))]
  assert.ok(BigInt((await plain([...a4, ...back(M / 2n, 'S8'), outside(M, 'x/thin'), ...back(M, 'S9')], PAIRS)).rune ?? '0') <= 1_051n, 'A4')
})

/**
 * USDC worth 1 RUNE before `from` and `num/den` RUNE from it; x/thin worth what USDC is from `thinFrom` (if given); every other coin but
 * RUNE no market prices. `fin` and `finB` are FIN pairs.
 */
const usdcMoves = (from: number, num: bigint, den = 1n, thinFrom?: number): OwnFundsOptions => {
  const thin = (height: number) => thinFrom !== undefined && height >= thinFrom
  return { prices: {
    async runePrice(denom, height) {
      if (denom === 'rune') return { num: 1n, den: 1n }
      const usdc = height >= from ? { num, den } : { num: 1n, den: 1n }
      return denom === 'usdc' || (denom === 'x/thin' && thin(height)) ? usdc : undefined
    },
    async noMarket(denom, height) { return denom !== 'rune' && denom !== 'usdc' && !(denom === 'x/thin' && thin(height)) },
    async finPair(contract) { return contract === fin || contract === finB },
  } }
}

test('OWNFUNDS-MADE-UNITS ROUND 3 C (ownFunds.ts:1297): a claim values the basis of made units carried in at the better of their carry block and its own, as every other lot of a claim (OMK row 3)', async () => {
  // 1,000 x/thin bought for 1,000 own RUNE on fin (made units, basis 1,000 RUNE), carried into finB as an ask at 1 USDC (USDC 1 RUNE).
  const head = [atHeight(funding(1_000n), 1_000), atHeight(inMessage('S1', paysProduct(1_000n, 'rune', fin)), 1_100),
    atHeight(inMessage('S1', productPays(1_000n, 'x/thin', act, fin)), 1_100, 1), atHeight(inMessage('A2', paysProduct(1_000n, 'x/thin', finB)), 1_200)]
  const claimAt = (usdc: bigint, height = 60_000, tx = 'C3', where = finB) => atHeight(inMessage(tx, productPays(usdc, 'usdc', claim, where)), height)
  // C1: the fill claimed after RUNE halved against USDC: 1,000 and a 1,000 USDC shield granted. Before: 526 and refused.
  assert.deepEqual(await plain([...head, claimAt(1_000n)], usdcMoves(50_000, 2n)), { usdc: '1000' }, 'C1')
  assert.deepEqual(decideOwnFunds(await readEvents([...head, claimAt(1_000n)], usdcMoves(50_000, 2n)), [{ denom: 'usdc', amount: 1_000n }]), { granted: true }, 'C1 shield')
  assert.deepEqual(await plain([...head, claimAt(1_000n)], usdcMoves(10_000_000, 2n)), { usdc: '1000' }, 'C1 no move')
  // An ordinary lot claimed at one of Rujira's FIN pairs: the better block. Round 4 F (1.11): at a contract that is none (it may emit FIN's
  // claim event and pay what it likes), the claim's block: 500 USDC, τ and the allowance (526).
  const ordinary = (where: string) => [atHeight(funding(1_000n), 1_000), atHeight(inMessage('B1', paysProduct(1_000n, 'rune', where)), 1_200), claimAt(1_000n, 60_000, 'C3', where)]
  assert.deepEqual(await plain(ordinary(fin), usdcMoves(50_000, 2n)), { usdc: '1000' }, 'C1 an ordinary lot')
  assert.deepEqual(await plain(ordinary(anyContract), usdcMoves(50_000, 2n)), { usdc: '526' }, 'C1 an ordinary lot at a contract that is no FIN pair')
  // Every common move. Before: 6 % 991, 10 % 955, 25 % 841, 50 % 700, 2x 526, 10x 105. Round 4 R (1.11): the lift (1,000 USDC less the
  // claim block's value) draws on the budget of 200 % of the 1,000 RUNE inside (owner 04.12.2026; 100 % before): 2x needs 500 USDC of
  // lift (1,000 RUNE); 3x, the edge, 667, of which the budget gives 666 (2,000 RUNE, all of it) and τ the unit the rounding left (682 at
  // 100 %); at 4x the claim block gives 250 USDC, the budget 500 and τ 12 (512 at 100 %); at 10x 100, 200 and 5 (205 at 100 %); the rest
  // waits. Round 5 C (1.12) spends the budget lot by lot, rounded down: a unit less of each (761 and 304; 762 and 305 before).
  const beyond: Record<string, string> = { '4/1': '761', '10/1': '304' }
  for (const [num, den] of [[101n, 100n], [105n, 100n], [106n, 100n], [110n, 100n], [125n, 100n], [150n, 100n], [2n, 1n], [3n, 1n], [4n, 1n], [10n, 1n], [1n, 2n]] as Array<[bigint, bigint]>) {
    assert.deepEqual(await plain([...head, claimAt(1_000n)], usdcMoves(50_000, num, den)), { usdc: beyond[`${num}/${den}`] ?? '1000' }, `USDC ${num}/${den} RUNE`)
  }
  // Filled in halves, each claimed after the move. Before: 501.
  assert.deepEqual(await plain([...head, claimAt(500n, 60_000, 'C3'), claimAt(500n, 61_000, 'C4')], usdcMoves(50_000, 2n)), { usdc: '1000' }, 'halves')
  // Units an app minted (no second pair), and a coin priced after it was made. Before: 526, 955, 526.
  const minted = [atHeight(funding(1_000n), 1_000), atHeight(inMessage('S1', paysProduct(1_000n, 'rune', appA)), 1_100),
    atHeight(inMessage('S1', productPays(1_000n, 'x/thin', mint, appA)), 1_100, 1), atHeight(inMessage('A2', paysProduct(1_000n, 'x/thin', finB)), 1_200)]
  assert.deepEqual(await plain([...minted, claimAt(1_000n)], usdcMoves(50_000, 2n)), { usdc: '1000' }, 'app-made 2x')
  assert.deepEqual(await plain([...minted, claimAt(1_000n)], usdcMoves(50_000, 11n, 10n)), { usdc: '1000' }, 'app-made 10 %')
  assert.deepEqual(await plain([...head, claimAt(1_000n)], usdcMoves(50_000, 2n, 1n, 30_000)), { usdc: '1000' }, 'priced later')
  // I2: what counts is the basis at the better of the two blocks, 5 % and the allowance, once; a third party's units nothing.
  const usdcOf = async (events: FlowEvent[], options: OwnFundsOptions) => BigInt((await plain(events, options)).usdc ?? '0')
  assert.ok(await usdcOf([...head, claimAt(M3)], usdcMoves(50_000, 2n)) <= 1_060n, 'a claim of 1,000,000 after the move')
  assert.ok(await usdcOf([...head, claimAt(M3)], usdcMoves(50_000, 10n)) <= 1_060n, 'a claim of 1,000,000, USDC 10x')
  assert.ok(await usdcOf([...head, claimAt(M3)], usdcMoves(50_000, 1n)) <= 1_060n, 'a claim of 1,000,000, no move')
  assert.ok(await usdcOf([...head, claimAt(M3)], usdcMoves(50_000, 1n, 2n)) <= 2_110n, 'a claim of 1,000,000, USDC halved (2,000 USDC at the claim)')
  assert.ok(await usdcOf([...head, claimAt(M3, 60_000, 'C3'), claimAt(M3, 61_000, 'C4')], usdcMoves(50_000, 2n)) <= 1_060n, 'two claims')
  // Retracted after the move and asked again: dated at the new ask (the stale price is not regained; the gain beyond the basis waits, 4.2).
  const again = [...head, atHeight(inMessage('W3', productPays(1_000n, 'x/thin', ownCall, finB)), 55_000), atHeight(inMessage('A4', paysProduct(1_000n, 'x/thin', finB)), 56_000), claimAt(1_000n)]
  assert.ok(await usdcOf(again, usdcMoves(50_000, 2n)) <= 530n, 'asked again after the move')
  const split = [atHeight(funding(1_000n), 1_000), atHeight(inMessage('S1', paysProduct(1_000n, 'rune', fin)), 1_100), atHeight(inMessage('S1', productPays(1_000n, 'x/thin', act, fin)), 1_100, 1),
    atHeight(inMessage('A2', paysProduct(500n, 'x/thin', finB)), 1_200), atHeight(inMessage('A3', paysProduct(500n, 'x/thin', finB)), 55_000), claimAt(M3)]
  assert.ok(await usdcOf(split, usdcMoves(50_000, 2n)) <= 1_060n, 'carried in two parts')
  const theirs = [atHeight(funding(1_000n), 1_000), atHeight(outside(1_000n, 'x/thin'), 1_050), atHeight(inMessage('A2', paysProduct(1_000n, 'x/thin', finB)), 1_200), claimAt(M3)]
  assert.deepEqual(await plain(theirs, usdcMoves(50_000, 2n)), { rune: '1000' }, 'a third party\'s units')
  // The same rule for a claim that converts a pool's basis (step 6): 1,000 RUNE into an app that mints receipts; the app pays a claim of
  // 1,000 USDC after RUNE halved against USDC: the basis valued at the deposit's block too. Before: usdc 526.
  // Round 4 F (1.11): an app is no FIN pair, so its claim-flagged payout is valued at the claim's block (526, as before round 3); at one of
  // Rujira's FIN pairs, the pool of x/thin bought there: 1,000 (and x/thin 1: the allowance drew 1 USDC first).
  const receipts = [atHeight(funding(1_000n), 1_000), atHeight(inMessage('D1', paysProduct(1_000n, 'rune', appA)), 1_100),
    atHeight(inMessage('D1', productPays(1_000n, 'x/r', mint, appA)), 1_100, 1), claimAt(1_000n, 60_000, 'C3', appA)]
  assert.equal((await plain(receipts, usdcMoves(50_000, 2n))).usdc, '526', 'a claim through step 6 at an app')
  const atPair = [atHeight(funding(1_000n), 1_000), atHeight(inMessage('S1', paysProduct(1_000n, 'rune', fin)), 1_100),
    atHeight(inMessage('S1', productPays(1_000n, 'x/thin', act, fin)), 1_100, 1), claimAt(1_000n, 60_000, 'C3', fin)]
  assert.deepEqual(await plain(atPair, usdcMoves(50_000, 2n)), { usdc: '1000', 'x/thin': '1' }, 'a claim through step 6')
  assert.ok(await usdcOf([...receipts.slice(0, -1), claimAt(M3, 60_000, 'C3', appA)], usdcMoves(50_000, 2n)) <= 1_060n, 'step 6, a claim of 1,000,000')
})

test('OWNFUNDS-MADE-UNITS ROUND 3 CR2 (ownFunds.ts:2023): of a coin no market prices, only free units repay a lien; made units of another maker paid in are worth their basis there', async () => {
  const H = 10_000
  /** x/thin priced 1 RUNE from `from` (up to `until`), no market before and after; fin and finB are FIN pairs. */
  const window = (from: number, until = Infinity): OwnFundsOptions => ({ prices: {
    async runePrice(denom, height) {
      if (denom === 'rune') return { num: 1n, den: 1n }
      return denom === 'x/thin' && height >= from && height < until ? { num: 1n, den: 1n } : undefined
    },
    async noMarket(denom, height) { return denom !== 'rune' && !(denom === 'x/thin' && height >= from && height < until) },
    async finPair(contract) { return contract === fin || contract === finB },
  } })
  const priced = window(H)
  const B = 1_000n
  // Made units: 1 RUNE buys 1,000,000 x/thin at finB (or an app mints them) while no market prices x/thin (basis 1 RUNE).
  const made = (pair = finB, flags: typeof act = act) =>
    [atHeight(inMessage('S1', paysProduct(1n, 'rune', pair)), 300), atHeight(inMessage('S1', productPays(M3, 'x/thin', flags, pair)), 300, 1)]
  // The lien: a bid of B RUNE at fin claimed as B x/thin, priced (step 4: free units, a lien of x/thin B on rune B).
  const lien = (pair = fin, payout: typeof claim | typeof ownCall = claim) =>
    [atHeight(inMessage('B1', paysProduct(B, 'rune', pair)), H + 10), atHeight(inMessage('C1', productPays(B, 'x/thin', payout, pair)), H + 20)]
  // An ask of B x/thin at fin a third party fills (B RUNE claimed).
  const ask = (pair = fin, payout: typeof claim | typeof ownCall = claim) =>
    [atHeight(inMessage('A1', paysProduct(B, 'x/thin', pair)), H + 40), atHeight(inMessage('C2', productPays(B, 'rune', payout, pair)), H + 50)]
  const shieldThin = atHeight(inMessage('R1', shields(B, 'x/thin')), H + 30)
  const shieldRune = atHeight(inMessage('R2', shields(B, 'rune')), H + 60)
  const beyond = async (events: FlowEvent[], options: OwnFundsOptions, funded: bigint) => {
    const taken = await toReserve(events, options)
    const value = BigInt(taken.rune ?? '0') + BigInt(taken['x/thin'] ?? '0')
    return value > funded ? value - funded : 0n
  }
  const refused = { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 1n }] }
  // A: the free units shielded, the made units asked at fin: the ask repaid the lien, so the collateral came back and the third party's
  // B RUNE counted own. Before: the Reserve took x/thin 1,000 and rune 1,000 as own of 1,001 funded; a return of 1,000 RUNE granted.
  const A = [atHeight(funding(B + 1n), 200), ...made(), ...lien(), shieldThin, ...ask(), shieldRune]
  assert.deepEqual(await toReserve(A, priced), { 'x/thin': '1000', rune: '1' }, 'A')
  assert.deepEqual(decideOwnFunds(await readEvents(A.slice(0, -1), priced), [{ denom: 'rune', amount: B }]), refused, 'A return')
  // No price at the ask, units an app minted, the lien and the ask at an app of the account's: the same.
  assert.equal(await beyond(A, window(H, H + 35), B + 1n), 0n, 'V1')
  const V2 = [atHeight(funding(B + 1n), 200), ...made(appA, mint), ...lien(), shieldThin, ...ask(), shieldRune]
  assert.equal(await beyond(V2, priced, B + 1n), 0n, 'V2')
  const V3 = [atHeight(funding(B + 1n), 200), ...made(appA, mint), ...lien(anyContract, ownCall), shieldThin, ...ask(anyContract, ownCall), shieldRune]
  assert.equal(await beyond(V3, priced, B + 1n), 0n, 'V3')
  // V4: no Reserve: the free units paid into another app, the made units asked at fin. Before: rune 1,000 own and a return granted.
  const V4 = [atHeight(funding(B + 1n), 200), ...made(), ...lien(), atHeight(inMessage('P1', paysProduct(B, 'x/thin', appB)), H + 30), ...ask()]
  assert.deepEqual(await plain(V4, priced), { rune: '1', 'x/thin': '999000' }, 'V4')
  assert.deepEqual(decideOwnFunds(await readEvents(V4, priced), [{ denom: 'rune', amount: B }]), refused, 'V4 return')
  // Controls, unchanged: the made units alone are worth their basis; the lien alone, and the free units asked, count B.
  const K1 = [atHeight(funding(1n), 200), ...made(), ...ask(), shieldRune]
  assert.deepEqual(await plain(K1.slice(0, -1), priced), { rune: '1', 'x/thin': '999000' }, 'K1')
  assert.deepEqual(await toReserve(K1, priced), { rune: '1' }, 'K1 Reserve')
  assert.deepEqual(await toReserve([atHeight(funding(B + 1n), 200), ...made(), ...lien(), shieldThin], priced), { 'x/thin': '1000' }, 'K2')
  const K3 = [atHeight(funding(B + 1n), 200), ...made(), ...lien(), ...ask(), shieldRune]
  assert.deepEqual(await toReserve(K3, priced), { rune: '1000' }, 'K3')
  assert.deepEqual(decideOwnFunds(await readEvents(K3.slice(0, -1), priced), [{ denom: 'rune', amount: B }]), { granted: true }, 'K3 return')
  // K4: a public send takes made units first, so the later ask sells the free units: own, as before.
  const K4 = [atHeight(funding(B + 1n), 200), ...made(), ...lien(), atHeight(inMessage('P1', spendPublicly(B, 'x/thin')), H + 30), ...ask()]
  assert.deepEqual(await plain(K4, priced), { rune: '1000', 'x/thin': '999000' }, 'K4')
  // Any size, any number of cycles: own capital C cycled k times (bid, claim, shield, made-unit ask, claim) after one 1 RUNE purchase of
  // 10^15 made units. Before: 999,999 beyond funding at C 10^6 and k 1, 99,999,999 at k 100, about 10^14 at C 10^12.
  for (const [C, k] of [[M3, 1], [M3, 10], [M3, 100], [10n ** 12n, 100]] as Array<[bigint, number]>) {
    const events: FlowEvent[] = [atHeight(funding(C + 1n), 200), atHeight(inMessage('S1', paysProduct(1n, 'rune', finB)), 300), atHeight(inMessage('S1', productPays(10n ** 15n, 'x/thin', act, finB)), 300, 1)]
    let t = H
    for (let i = 0; i < k; i++) {
      events.push(atHeight(inMessage(`B${i}`, paysProduct(C, 'rune', fin)), t += 10), atHeight(inMessage(`C${i}`, productPays(C, 'x/thin', claim, fin)), t += 10),
        atHeight(inMessage(`R${i}`, shields(C, 'x/thin')), t += 10), atHeight(inMessage(`A${i}`, paysProduct(C, 'x/thin', fin)), t += 10),
        atHeight(inMessage(`D${i}`, productPays(C, 'rune', claim, fin)), t += 10))
    }
    events.push(atHeight(inMessage('RR', shields(C, 'rune')), t += 10))
    const over = await beyond(events, priced, C + 1n)
    assert.ok(over <= ((C + 1n) * 500n) / 10_000n, `C ${C}, k ${k}: ${over} beyond funding`)
    if (C === M3) assert.equal(over, 0n, `C ${C}, k ${k}`)
  }
})

test('OWNFUNDS-MADE-UNITS ROUND 3 N2b (ownFunds.ts:1209): made units carried out and paid back: their maker accrues from then on, never again for the time they were away', async () => {
  const Y = Number(BLOCKS_PER_YEAR)
  const B = 1_000_000n
  const ownRune = async (events: FlowEvent[]) => BigInt((await plain(events)).rune ?? '0')
  const bought = [atHeight(funding(B), 200), atHeight(inMessage('S1', paysProduct(B, 'rune', fin)), 300), atHeight(inMessage('S1', productPays(1_000n, 'x/thin', act, fin)), 300, 1)]
  // B made into 1,000 x/thin at fin, carried into an app, paid back after a year or four; fin claimed and the app paid out, each far above.
  // Before: 1,550,004 for 1,300,004 held at fin (a year), 3,050,004 for 2,050,004 (four): the time away accrued at the app and at fin.
  for (const years of [1, 4]) {
    const T = 400 + years * Y
    const away = [...bought, atHeight(inMessage('P2', paysProduct(1_000n, 'x/thin', appA)), 400), atHeight(inMessage('W3', productPays(1_000n, 'x/thin', ownCall, appA)), T),
      atHeight(inMessage('C4', productPays(10n * B, 'rune', claim, fin)), T + 1), atHeight(inMessage('W5', productPays(10n * B, 'rune', ownCall, appA)), T + 2)]
    const held = [...bought, atHeight(inMessage('C4', productPays(10n * B, 'rune', claim, fin)), T + 1)]
    const [withApp, control] = [await ownRune(away), await ownRune(held)]
    assert.ok(withApp <= control + 2n, `${years} years: ${withApp} via the app, ${control} held at fin`)
  }
  // Carried and paid back k times within a year: the same as held (no cycle adds). Before: 250,000 more for every k.
  for (const k of [1, 4, 16]) {
    const events: FlowEvent[] = [...bought]
    const step = Math.floor(Y / k)
    let h = 400
    for (let i = 0; i < k; i++) {
      events.push(atHeight(inMessage(`P${i}`, paysProduct(1_000n, 'x/thin', appA)), h))
      h += step
      events.push(atHeight(inMessage(`W${i}`, productPays(1_000n, 'x/thin', ownCall, appA)), h))
      h += 1
    }
    const control = await ownRune([...bought, atHeight(inMessage('CZ', productPays(10n * B, 'rune', claim, fin)), h + 1)])
    events.push(atHeight(inMessage('CZ', productPays(10n * B, 'rune', claim, fin)), h + 1), atHeight(inMessage('WZ', productPays(10n * B, 'rune', ownCall, appA)), h + 2))
    const total = await ownRune(events)
    assert.ok(total <= control + 2n, `k ${k}: ${total}, held ${control}`)
  }
  // The carrier's own allowance is right: carried and never paid back, the app pays B and a year's allowance at most (and its 5 %).
  const stay = [...bought, atHeight(inMessage('P2', paysProduct(1_000n, 'x/thin', appA)), 400), atHeight(inMessage('W5', productPays(10n * B, 'rune', ownCall, appA)), 402 + Y)]
  assert.ok(await ownRune(stay) <= B + B / 4n + B / 20n, 'carried, never back')
})

// ---- OWNFUNDS-MADE-UNITS ROUND 4: the four confirmed findings of the sixth review (T, K, R, F), each a test that fails at c54553d
// (code of 1e862d6); docs/ownfunds-made-units.md 1.11. ----
const attested = async (events: FlowEvent[], options: OwnFundsOptions = { prices: MARKETS }) => (await shielded(events, options)).shielded

test('OWNFUNDS-MADE-UNITS ROUND 4 T (ownFunds.ts:1628): τ comes before the parked draw (step 5) and step 6, so a gain within τ beside made units held or parked never turns them foreign', async () => {
  // T1: 1,000 x/thin made from 1,000 own RUNE at fin and held; a separate RUNE range of 1,000 at fin withdrawn with 1,020. Before: x/thin 980.
  const buy1 = [funding(2_000n), inMessage('S1', paysProduct(1_000n, 'rune', fin)), inMessage('S1', productPays(1_000n, 'x/thin', act, fin)),
    inMessage('R2', paysProduct(1_000n, 'rune', fin))]
  for (const [back, flags] of [[1_020n, ownCall], [1_050n, ownCall], [1_020n, claim]] as Array<[bigint, typeof ownCall]>) {
    assert.deepEqual(await plain([...buy1, inMessage('W3', productPays(back, 'rune', flags, fin))], PAIRS), { rune: String(back), 'x/thin': '1000' }, `T1 ${back}`)
  }
  // Ten such ranges at +5 % beside 10,000 held: the made units stay. Before: they drained.
  let seq: FlowEvent[] = [funding(20_000n), inMessage('S1', paysProduct(10_000n, 'rune', fin)), inMessage('S1', productPays(10_000n, 'x/thin', act, fin))]
  for (let k = 0; k < 10; k++) seq = [...seq, inMessage(`R${k}`, paysProduct(1_000n, 'rune', fin)), inMessage(`W${k}`, productPays(1_050n, 'rune', ownCall, fin))]
  assert.deepEqual(await plain(seq, PAIRS), { rune: '10500', 'x/thin': '10000' }, 'ten ranges')
  // T2 scale: 100,000 x/thin made, 99,000 of them sold back on the pair for 103,950 (+5 %): the 1,000 held stay own, and a return of the
  // 103,950 is granted. Before: x/thin 0 of 1,000.
  const big = [funding(100_000n), inMessage('S1', paysProduct(100_000n, 'rune', fin)), inMessage('S1', productPays(100_000n, 'x/thin', act, fin)),
    inMessage('M2', paysProduct(99_000n, 'x/thin', fin)), inMessage('M2', productPays(103_950n, 'rune', act, fin))]
  assert.deepEqual(await plain(big, PAIRS), { rune: '103950', 'x/thin': '1000' }, 'T2 scale')
  assert.deepEqual(decideOwnFunds(await readEvents(big, PAIRS), [{ denom: 'rune', amount: 103_950n }]), { granted: true }, 'T2 scale, return')
  // P: the made units parked (all asked at fin), a separate range withdrawn at +2 %, then the ask retracted. Before: x/thin 980.
  const Y = Number(BLOCKS_PER_YEAR)
  const head = [atHeight(funding(2_000n), 200), atHeight(inMessage('S1', paysProduct(1_000n, 'rune', fin)), 300), atHeight(inMessage('S1', productPays(1_000n, 'x/thin', act, fin)), 300, 1),
    atHeight(inMessage('A2', paysProduct(1_000n, 'x/thin', fin)), 400), atHeight(inMessage('R3', paysProduct(1_000n, 'rune', fin)), 500)]
  for (const at of [600, 600 + Y]) {
    const events = [...head, atHeight(inMessage('W4', productPays(1_020n, 'rune', ownCall, fin)), at), atHeight(inMessage('W5', productPays(1_000n, 'x/thin', ownCall, fin)), at + 10)]
    assert.deepEqual(await plain(events, PAIRS), { rune: '1020', 'x/thin': '1000' }, `P at ${at}`)
  }
  // I2: τ is drawn once per coin in all (5 % of every step's base), from the one budget: a payout far beyond counts the range, the made
  // units' basis (either or: they turn foreign or are given up) and 5 % of the two; a third party's RUNE beside stays foreign.
  const value = async (events: FlowEvent[]) => Object.values(await plain(events, PAIRS)).reduce((sum, units) => sum + BigInt(units), 0n)
  assert.ok(await value([...buy1, inMessage('W3', productPays(10_000n, 'rune', ownCall, fin))]) <= 2_100n, 'far beyond')
  assert.deepEqual(await plain([...buy1, outside(1_000n), inMessage('W3', productPays(1_020n, 'rune', ownCall, fin))], PAIRS), { rune: '1020', 'x/thin': '1000' }, 'a third party\'s RUNE')
  assert.ok(await value([...head, atHeight(inMessage('W4', productPays(10_000n, 'rune', ownCall, fin)), 600)]) <= 2_100n, 'parked, far beyond')
})

test('OWNFUNDS-MADE-UNITS ROUND 4 K (ownFunds.ts:1520): a claim-flagged retract of an own ask of free units hands the unfilled rest back one for one, as the own call does', async () => {
  const x = 'x/thin'
  // R3: 10 x/thin bought with 10 RUNE; 1,000 free x/thin asked at fin, 400 filled, the rest retracted in a claim-flagged message: 600 back
  // own and a shield of 600 attested. Before: x/thin 10, the shield attests 10.
  const withBuy = [funding(10n), funding(1_000n, x), inMessage('S0', paysProduct(10n, 'rune', fin)), inMessage('S0', productPays(10n, x, act, fin)),
    inMessage('A1', paysProduct(1_000n, x, fin))]
  const r3 = [...withBuy, inMessage('W2', productSends([[400n, 'rune'], [600n, x]], claim, fin))]
  const r3own = [...withBuy, inMessage('W2', productSends([[400n, 'rune'], [600n, x]], ownCall, fin))]
  assert.equal((await plain(r3))[x], '600', 'R3')
  assert.equal((await attested([...r3, inMessage('R9', shields(600n, x))]))[x], '600', 'R3 shield')
  assert.deepEqual(await plain(r3), await plain(r3own), 'R3 as the own call')
  // V1: the buy's units gone before, the ask all free: 600 own and attested. Before: own but unattested, the shield 0.
  const v1base = [funding(100n), inMessage('S0', paysProduct(100n, 'rune', fin)), inMessage('S0', productPays(100n, x, act, fin)),
    spendPublicly(100n, x), funding(1_000n, x), inMessage('A1', paysProduct(1_000n, x, fin))]
  const v1 = [...v1base, inMessage('W2', productSends([[400n, 'rune'], [600n, x]], claim, fin))]
  assert.equal((await plain(v1))[x], '600', 'V1')
  assert.equal((await attested([...v1, inMessage('R9', shields(600n, x))]))[x], '600', 'V1 shield')
  // SCALE: 1 RUNE bought 1 x/thin; an ask of 10^9 free units and that 1; 1 filled; the rest retracted claim-flagged. Before: x/thin 0.
  const big = 1_000_000_000n
  const scale = [funding(1n), inMessage('S0', paysProduct(1n, 'rune', fin)), inMessage('S0', productPays(1n, x, act, fin)),
    funding(big, x), inMessage('A1', paysProduct(big + 1n, x, fin)), inMessage('W2', productSends([[1n, 'rune'], [big, x]], claim, fin))]
  assert.ok(BigInt((await plain(scale))[x] ?? '0') >= big - 1n, 'SCALE')
  // R5: one claim-flagged message claims a filled own RUNE bid (1,000 x/thin) and an unfilled own ask of 1,000 free x/thin: 2,000 own,
  // the 1,000 free attested, as in two messages. Before: one message attested 0.
  const r5pre = [funding(1_000n), funding(1_000n, x), inMessage('B1', paysProduct(1_000n, 'rune', fin)), inMessage('A2', paysProduct(1_000n, x, fin))]
  const r5 = [...r5pre, inMessage('W3', productPays(2_000n, x, claim, fin))]
  const r5two = [...r5pre, inMessage('W3', productPays(1_000n, x, claim, fin)), inMessage('W4', productPays(1_000n, x, ownCall, fin))]
  assert.equal((await plain(r5))[x], '2000', 'R5')
  assert.equal((await attested([...r5, inMessage('R9', shields(2_000n, x))]))[x], '1000', 'R5 shield')
  assert.equal((await attested([...r5two, inMessage('R9', shields(2_000n, x))]))[x], '1000', 'R5 two messages, shield')
  // I2: a third party's units in the ask stay foreign; a claim of a fill with no open offer of that coin is made by the rule as before.
  const a1 = [funding(10n), inMessage('S0', paysProduct(10n, 'rune', fin)), inMessage('S0', productPays(10n, x, act, fin)), outside(1_000_000n, x),
    inMessage('A1', paysProduct(1_000_010n, x, fin)), inMessage('W2', productSends([[1n, 'rune'], [1_000_009n, x]], claim, fin))]
  assert.ok(BigInt((await attested([...a1, inMessage('R9', shields(1_000_009n, x))], { prices: MARKETS }))[x] ?? '0') <= 10n, 'a third party\'s units')
  const bid = [funding(1_000n), inMessage('B1', paysProduct(1_000n, 'rune', fin)), inMessage('C2', productPays(1_000n, x, claim, fin))]
  assert.deepEqual(await plain(bid), { [x]: '1000' }, 'a bid claimed')
})

/** USDC worth 5/4 RUNE (or `up`) in odd periods of 10,000 blocks, 1 RUNE in even ones; RUNE 1; fin and finB Rujira's FIN pairs. */
const swing = (up: [bigint, bigint] = [5n, 4n]): OwnFundsOptions => ({ prices: {
  async runePrice(denom, height) {
    if (denom === 'rune') return { num: 1n, den: 1n }
    if (denom !== 'usdc') return undefined
    return Math.floor(height / 10_000) % 2 === 1 ? { num: up[0], den: up[1] } : { num: 1n, den: 1n }
  },
  async noMarket(denom) { return denom !== 'rune' && denom !== 'usdc' },
  async finPair(contract) { return contract === fin || contract === finB },
} })
/**
 * The sixth review's ratchet: an ask of all own RUNE at 1 USDC on the first contract, filled at that price after RUNE fell and claimed; a
 * bid of those USDC at 5/4 RUNE on the second, filled after RUNE came back and claimed; k times. Each claim's lots counted at the better
 * block (OMK row 3) compound.
 */
const ratchet = (C: bigint, k: number, pairs: [string, string], up: [bigint, bigint] = [5n, 4n]) => {
  const events: FlowEvent[] = [atHeight(funding(C), 1_000)]
  let rune = C
  for (let i = 0; i < k; i++) {
    const h0 = 20_000 * i + 1_100
    const h1 = 20_000 * i + 10_100
    events.push(atHeight(inMessage(`A${i}`, paysProduct(rune, 'rune', pairs[0])), h0))
    const usdc = rune
    events.push(atHeight(inMessage(`C${i}`, productPays(usdc, 'usdc', claim, pairs[0])), h1))
    events.push(atHeight(inMessage(`B${i}`, paysProduct(usdc, 'usdc', pairs[1])), h1 + 10))
    rune = (usdc * up[0]) / up[1]
    events.push(atHeight(inMessage(`D${i}`, productPays(rune, 'rune', claim, pairs[1])), 20_000 * i + 20_050))
  }
  return { events, rune }
}

test('OWNFUNDS-MADE-UNITS ROUND 4 F (own-funds-contract-policy.json:17, ownFunds.ts:1629, 1636, 1652): the better block only for a claim at one of Rujira\'s FIN pairs; a contract that emits FIN\'s claim event is valued at the claim\'s block', async () => {
  const C = 1_000_000n
  const ownRune = async (events: FlowEvent[]) => BigInt((await plain(events, swing())).rune ?? '0')
  // The ratchet at two contracts the attacker instantiates that emit FIN's claim event: never beyond funding and τ. Before: 1,250,000 and
  // 2,441,406 own, and a return of them granted.
  for (const k of [1, 4]) {
    const { events, rune } = ratchet(C, k, [appA, appB])
    assert.ok(await ownRune(events) <= C + C / 20n, `apps, k ${k}: ${await ownRune(events)}`)
    assert.equal(decideOwnFunds(await readEvents(events, swing()), [{ denom: 'rune', amount: rune }]).granted, false, `apps, k ${k}, return`)
  }
  // Without the event the same (the event adds nothing there).
  const { events: once } = ratchet(C, 1, [appA, appB])
  const unflagged = once.map(event => (event.kind === 'transfer' && event.credit?.kind === 'external' && event.credit.claim ? { ...event, credit: { ...event.credit, claim: undefined } } : event))
  assert.equal(await ownRune(once), await ownRune(unflagged), 'the event adds nothing')
  // One claim, no swing back: 1,000,000 own RUNE into an app; it pays 1,000,000 USDC claim-flagged after USDC rose 25 %. Before: 1,000,000
  // and a return granted; now the claim block's value, τ and the allowance.
  const single = [atHeight(funding(C), 1_000), atHeight(inMessage('A', paysProduct(C, 'rune', appA)), 1_100), atHeight(inMessage('C', productPays(C, 'usdc', claim, appA)), 11_100)]
  assert.ok(BigInt((await plain(single, swing())).usdc ?? '0') <= 841_000n, 'one claim at an app')
  assert.equal(decideOwnFunds(await readEvents(single, swing()), [{ denom: 'usdc', amount: C }]).granted, false, 'one claim at an app, return')
  // At Rujira's FIN pairs the honest twins keep the better block (I1): H1, an own ask filled at once, claimed after USDC rose 10 %; H2, the
  // ratchet's k 1 as an honest trader; H3, the second leg alone with USDC from the Reserve.
  const h1 = [atHeight(funding(C), 1_000), atHeight(inMessage('A', paysProduct(C, 'rune', fin)), 1_100), atHeight(inMessage('C', productPays(C, 'usdc', claim, fin)), 11_100)]
  assert.deepEqual(await plain(h1, swing([11n, 10n])), { usdc: String(C) }, 'H1')
  assert.equal(decideOwnFunds(await readEvents(h1, swing([11n, 10n])), [{ denom: 'usdc', amount: C }]).granted, true, 'H1, return')
  const { events: h2, rune: h2rune } = ratchet(C, 1, [fin, finB])
  assert.deepEqual(await plain(h2, swing()), { rune: String(h2rune) }, 'H2')
  assert.equal(decideOwnFunds(await readEvents(h2, swing()), [{ denom: 'rune', amount: h2rune }]).granted, true, 'H2, return')
  const h3 = [atHeight(funding(C, 'usdc'), 1_000), atHeight(inMessage('B', paysProduct(C, 'usdc', finB)), 11_110), atHeight(inMessage('D', productPays(1_250_000n, 'rune', claim, finB)), 20_050)]
  assert.deepEqual(await plain(h3, swing()), { rune: '1250000' }, 'H3')
})

test('OWNFUNDS-MADE-UNITS ROUND 4 R (ownFunds.ts:936, the better-block ratchet): at Rujira\'s FIN pairs the lifts beyond the claim block draw on one budget per sub-wallet (200 % of the principal inside), which does not renew', async () => {
  const C = 1_000_000n
  const ownRune = async (events: FlowEvent[], up?: [bigint, bigint]) => BigInt((await plain(events, swing(up))).rune ?? '0')
  // Before: k 1/4/8 gave 1,250,000 / 2,441,406 / 5,960,462 own from 1,000,000 funded, and a return of all of it granted. Now the budget
  // is 200 % of the principal (owner 04.12.2026; 100 % in round 4). Each of a round's two claims lifts a quarter of the RUNE the round
  // starts with, so the lifts sum to 500,000 at k 1, 1,125,000 at k 2 and 1,906,250 at k 3: within the budget, the honest twins'
  // 1,250,000, 1,562,500 and 1,953,125 (at 100 %: 1,250,000, 1,488,562, 1,192,692), returns granted. k 4 needs 2,882,812: the first
  // claim gets the 93,750 left, the rest is cut (1,682,067 own, 955,012 at 100 %). The chain stops at three times the principal, τ and
  // the allowance of the time (160,000 blocks at most here: under 2 %).
  const bound = 3n * C + C / 20n + C / 50n
  const figures: Record<number, bigint> = { 1: 1_250_000n, 2: 1_562_500n, 3: 1_953_125n, 4: 1_682_067n }
  for (const k of [1, 2, 3, 4, 8]) {
    const { events, rune } = ratchet(C, k, [fin, finB])
    const own = await ownRune(events)
    if (figures[k] !== undefined) assert.equal(own, figures[k], `k ${k}`)
    assert.ok(own <= bound, `k ${k}: ${own}`)
    assert.equal(decideOwnFunds(await readEvents(events, swing()), [{ denom: 'rune', amount: rune }]).granted, k <= 3, `k ${k}, return`)
  }
  // 5 % swings, 10 rounds: the lifts sum to 1,257,789, within the budget: the honest twin's 1,628,891 (1,438,044 at 100 %). 60 rounds:
  // the same bound. Before: 18,679,044 own over 120 days (14,400-block periods in the review; 10,000 here).
  const { events: ten, rune: tenRune } = ratchet(C, 10, [fin, finB], [21n, 20n])
  assert.equal(await ownRune(ten, [21n, 20n]), tenRune, '5 % swings, k 10')
  const { events: small } = ratchet(C, 60, [fin, finB], [21n, 20n])
  assert.ok(await ownRune(small, [21n, 20n]) <= bound + C / 10n, `5 % swings: ${await ownRune(small, [21n, 20n])}`)
  // The budget does not renew: the whole balance shielded to the Reserve and funded again does not refill it beyond the principal inside.
  const { events: four, rune: fourRune } = ratchet(C, 4, [fin, finB])
  const refunded = [...four, atHeight(inMessage('R', shields(fourRune, 'rune')), 80_200), atHeight(funding(fourRune), 80_300)]
  const { events: again } = ratchet(fourRune, 4, [fin, finB])
  const later = again.slice(1).map(event => (event.kind === 'transfer' ? { ...event, tx: `L${event.tx}`, at: { ...event.at, height: event.at.height + 100_000 } } : event))
  assert.ok(await ownRune([...refunded, ...later]) <= bound + C / 10n, `funded again: ${await ownRune([...refunded, ...later])}`)
})

test('OWNFUNDS-MADE-UNITS LIFT 200 (LIFT_BUDGET_BPS, owner 04.12.2026): at Rujira\'s FIN pairs the lifts keep their full value up to exactly 200 % of the principal inside; past it the excess is cut, for one claim and for a chain', async () => {
  // One claim of the whole principal: 3,000,000 own RUNE asked on fin at 1 USDC (block 49,200), claimed in full after USDC rose m times
  // against RUNE (block 50,400; the move at 50,000). Its lift is the 3,000,000 USDC less the claim block's value, P (m - 1) in RUNE at
  // the claim block, so a budget of 200 % of P holds it up to m = 3.
  const P = 3_000_000n
  const single = (num: bigint, den: bigint, paid = P) => readEvents([atHeight(funding(P), 1_000), atHeight(inMessage('A', paysProduct(P, 'rune', fin)), 49_200),
    atHeight(inMessage('C', productPays(paid, 'usdc', claim, fin)), 50_400)], usdcMoves(50_000, num, den))
  // At 3x, the edge: the claim block gives 1,000,000 USDC; the lift, 2,000,000 USDC, is 6,000,000 RUNE, the whole budget: all of the
  // claim own, the return granted (at 100 %: the claim block's 1,000,000, the budget's 1,000,000, the allowance and τ, 2,050,057, refused).
  const edge = await single(3n, 1n)
  assert.deepEqual(entries(edge.own), { usdc: String(P) }, '3x')
  assert.deepEqual(decideOwnFunds(edge, [{ denom: 'usdc', amount: P }]), { granted: true }, '3x, return')
  // Just above, at 3.1x: the claim block gives 967,741 USDC and the lift is 2,032,259 against the budget's 1,935,483 (6,000,000 RUNE at
  // 3.1): the 96,776 beyond it are cut. The allowance (171 RUNE over 1,200 blocks: 55) and τ (150,000 RUNE: 48,387) give back half of
  // them: 2,951,667 (a unit more since round 5, which spends the budget lot by lot), and the return of 3,000,000 waits. Up to about 3.05x τ and the allowance cover the cut. At 4x: the claim block's
  // 750,000, the budget's 1,500,000, 42 and 37,500.
  const above = await single(31n, 10n)
  assert.deepEqual(entries(above.own), { usdc: '2951667' }, '3.1x')
  assert.equal(decideOwnFunds(above, [{ denom: 'usdc', amount: P }]).granted, false, '3.1x, return')
  assert.deepEqual(entries((await single(4n, 1n)).own), { usdc: '2287542' }, '4x')
  // I2 at the edge: a payout beyond the market (twice the fill) counts the 3,000,000, the allowance (57) and τ (50,000), no more.
  assert.deepEqual(entries((await single(3n, 1n, 2n * P)).own), { usdc: '3050057' }, '3x, a payout beyond the market')
  // A chain: the ratchet at 2x swings. Its first claim lifts 1,000,000 RUNE (100 % of the 1,000,000 funded), the second another
  // 1,000,000: together exactly 200 %, all of it kept: 2,000,000 own, the return granted (at 100 %: 1,050,472, refused).
  const C = 1_000_000n
  const { events: chain, rune: chainRune } = ratchet(C, 1, [fin, finB], [2n, 1n])
  const atEdge = await readEvents(chain, swing([2n, 1n]))
  assert.deepEqual(entries(atEdge.own), { rune: '2000000' }, 'a chain at 200 %')
  assert.deepEqual(decideOwnFunds(atEdge, [{ denom: 'rune', amount: chainRune }]), { granted: true }, 'a chain at 200 %, return')
  // Past it nothing of the budget is left: a third claim (the 2,000,000 RUNE asked at 1 USDC, claimed after USDC doubled again) keeps none
  // of its lift: the claim block's 1,000,000 USDC, the allowance of the lots held at fin (1,284 RUNE: 642) and τ (50,000 RUNE: 25,000),
  // 1,025,642 of 2,000,000 (at 100 %: 525,674); the return waits. The ratchet's next round: 1,026,598 of 4,000,000.
  const third = [...chain, atHeight(inMessage('A9', paysProduct(2n * C, 'rune', fin)), 21_100), atHeight(inMessage('C9', productPays(2n * C, 'usdc', claim, fin)), 30_100)]
  const past = await readEvents(third, swing([2n, 1n]))
  assert.deepEqual(entries(past.own), { usdc: '1025642' }, 'a third claim past 200 %')
  assert.equal(decideOwnFunds(past, [{ denom: 'usdc', amount: 2n * C }]).granted, false, 'a third claim past 200 %, return')
  const { events: two, rune: twoRune } = ratchet(C, 2, [fin, finB], [2n, 1n])
  const next = await readEvents(two, swing([2n, 1n]))
  assert.deepEqual(entries(next.own), { rune: '1026598' }, 'the next round past 200 %')
  assert.equal(decideOwnFunds(next, [{ denom: 'rune', amount: twoRune }]).granted, false, 'the next round past 200 %, return')
  // The figures above follow the constant.
  assert.equal(LIFT_BUDGET_BPS, 20_000n)
})

// --- round 5 (docs/ownfunds-made-units.md 1.12): the order, the principal, the links, the basis through several contracts ------------------
/** Own calls at a block: paying a contract, being paid by it, both in one message (`deal`), and what comes from outside. */
const on = (height: number, tx: string, event: FlowTransfer): FlowTransfer => atHeight(inMessage(tx, event), height)
const puts = (height: number, tx: string, amount: bigint, denom: string, product: string) => on(height, tx, paysProduct(amount, denom, product))
const takes = (height: number, tx: string, amount: bigint, denom: string, product: string, extra: typeof ownCall | typeof claim | typeof act | typeof mint = ownCall) =>
  on(height, tx, productPays(amount, denom, extra, product))
const deal = (height: number, tx: string, product: string, paid: [bigint, string], got: [bigint, string], extra: typeof act | typeof mint = act) =>
  [puts(height, tx, ...paid, product), takes(height, tx, ...got, product, extra)]
const funds = (height: number, amount: bigint, denom = 'rune') => atHeight(funding(amount, denom), height)
/** RUNE per unit of each coin of `table` by block; a coin not in it, or with no price at a block, has no market; `fin`, `finB`, `finC` are FIN's. */
const finC = thor(49, 32)
const byBlock = (table: Record<string, (height: number) => [bigint, bigint] | undefined>): OwnFundsOptions => ({ prices: {
  async runePrice(denom, height) {
    const price = denom === 'rune' ? [1n, 1n] as const : table[denom]?.(height)
    return price ? { num: price[0], den: price[1] } : undefined
  },
  async noMarket(denom, height) { return denom !== 'rune' && table[denom]?.(height) === undefined },
  async finPair(contract) { return contract === fin || contract === finB || contract === finC },
} })
const still = (): [bigint, bigint] => [1n, 1n]
const PAR = byBlock({ usdc: still })
/** `usdc` at `num`/`den` RUNE from a block on, 1 RUNE before. */
const usdcFrom = (from: number, num: bigint, den = 1n) => byBlock({ usdc: height => (height >= from ? [num, den] : [1n, 1n]) })
/** The reading of `events` at their last block, or later. */
const readAt = async (events: FlowEvent[], options: OwnFundsOptions, later = 0) => {
  const flow = { ...flowOf(events, derived(events)), height: Math.max(later, ...events.map(event => event.at.height)) }
  return readOwnFunds(flow, accounted(flow), options)
}
/** What of each coin the account holds is own, and whether a return of all it holds is granted. */
const standing = async (events: FlowEvent[], options: OwnFundsOptions, later = 0) => {
  const reading = await readAt(events, options, later)
  return { own: entries(reading.own), returned: decideOwnFunds(reading, Object.entries(derived(events)).map(([denom, amount]) => ({ denom, amount }))).granted }
}
const all = (events: FlowEvent[]) => ({ own: Object.fromEntries(Object.entries(derived(events)).map(([denom, amount]) => [denom, String(amount)])), returned: true })

test('OWNFUNDS-MADE-UNITS ROUND 5 C (ownFunds.ts:980, :1014, :1607): a claim takes the order that was filled: only its lift draws on the budget, an order retracted or still open beside it costs nothing', async t => {
  const C = 1_000_000n
  await t.test('an order half filled, claimed and the rest retracted', async () => {
    // 1. 1,000,000 RUNE asked at 1 USDC, half filled; USDC at 4 RUNE; the fill claimed, the rest retracted. Before: the budget (2,000,000 RUNE)
    // was held against the lift of the whole order (3,000,000), not of the half claimed (1,500,000): rune 350,428 of 500,000 (from 3.5x on).
    for (const [num, den] of [[4n, 1n], [7n, 2n], [5n, 1n]] as const) {
      const half = [funds(1_000, C), puts(1_100, 'A', C, 'rune', fin), takes(10_100, 'B', C / 2n, 'usdc', fin, claim), takes(10_200, 'D', C / 2n, 'rune', fin)]
      assert.deepEqual(await standing(half, usdcFrom(10_000, num, den)), all(half), `half filled at ${num}/${den}`)
    }
  })
  await t.test('a second order retracted before the first one is claimed', async () => {
    // 2. An ask filled before USDC rose, a second one placed and retracted after it, then the first claimed. Before: the retract took the first
    // order's lots and left the second's: usdc 954,944 at +10 %, 525,220 at 2x.
    for (const [num, den] of [[11n, 10n], [2n, 1n]] as const) {
      const second = [funds(1_000, 2n * C), puts(1_100, 'A', C, 'rune', fin), puts(10_100, 'N', C, 'rune', fin), takes(10_200, 'W', C, 'rune', fin), takes(10_300, 'B', C, 'usdc', fin, claim)]
      assert.deepEqual(await standing(second, usdcFrom(10_000, num, den)), all(second), `a second order retracted, ${num}/${den}`)
    }
  })
  await t.test('an order that never fills beside one that does', async () => {
    // 3. An ask at 5/4 that never fills, another at 1 that does. Before: the claim took the first one's lots: rune 841,382 of 1,000,000.
    const dip = byBlock({ usdc: height => (height >= 10_000 && height < 20_000 ? [1n, 1n] : [5n, 4n]) })
    const open = [funds(1_000, 2n * C), puts(1_100, 'X', C, 'rune', fin), puts(10_100, 'Y', C, 'rune', fin), takes(20_100, 'B', C, 'usdc', fin, claim), takes(20_200, 'D', C, 'rune', fin)]
    assert.deepEqual(await standing(open, dip), all(open), 'an order that never fills')
    // The same when both orders' blocks give more than the claim's (USDC at 2): the lots that give most are the filled order's. Before: the same 841,382.
    const rise = byBlock({ usdc: height => (height >= 10_000 && height < 20_000 ? [1n, 1n] : height < 10_000 ? [5n, 4n] : [2n, 1n]) })
    assert.deepEqual(await standing(open, rise), all(open), 'an order that never fills, both blocks better')
  })
  await t.test('a fill claimed beside a resting bid in its coin', async () => {
    // 4. A fill claimed beside a resting bid in the coin claimed, then the bid retracted. Before: the claim took the bid's units one for one:
    // usdc 1,955,358 of 2,000,000 at +10 %, 1,525,638 at 2x.
    for (const [num, den] of [[11n, 10n], [2n, 1n]] as const) {
      for (const first of ['claim', 'retract'] as const) {
        const beside = [funds(1_000, C), funds(1_001, C, 'usdc'), puts(1_100, 'A', C, 'rune', fin), puts(1_200, 'Z', C, 'usdc', fin),
          takes(10_100, 'B', C, 'usdc', fin, first === 'claim' ? claim : ownCall), takes(10_200, 'W', C, 'usdc', fin, first === 'claim' ? ownCall : claim)]
        assert.deepEqual(await standing(beside, usdcFrom(10_000, num, den)), all(beside), `beside a resting bid, ${first} first, ${num}/${den}`)
      }
    }
  })
  await t.test('a half filled order closed in one message beside a resting bid', async () => {
    // 5. USDC at 4/5: a bid of 1,000,000 USDC that never fills, an ask of 500,000 RUNE half filled. USDC at 6/5: the ask closed in one message
    // (312,500 USDC and 250,000 RUNE), then the bid retracted. Before: the fill's USDC came out of the bid's units: usdc 1,253,804 of 1,312,500.
    const both = [funds(1_000, C / 2n), funds(1_001, C, 'usdc'), puts(1_100, 'Z', C, 'usdc', fin), puts(1_200, 'A', C / 2n, 'rune', fin),
      on(11_200, 'B', productSends([[C / 4n, 'rune'], [312_500n, 'usdc']], claim, fin)), takes(11_300, 'W', C, 'usdc', fin)]
    const steps = byBlock({ usdc: height => (height < 10_000 ? [4n, 5n] : [6n, 5n]) })
    assert.deepEqual(await standing(both, steps), all(both), 'a half filled order closed in one message')
  })
  await t.test('I2: the lots of orders that came back are no choice any more', async () => {
    // I2: the lots are candidates, never more than what is held. An order retracted ten times over leaves no second block to choose from, and a
    // claim beyond every order counts what the orders were worth, the lift budget and the tolerance.
    const swings = byBlock({ usdc: height => (Math.floor(height / 10_000) % 2 === 1 ? [2n, 1n] : [1n, 1n]) })
    const churn: FlowEvent[] = [funds(100, C)]
    for (let i = 0; i < 10; i++) churn.push(puts(1_100 + i * 10_000, `A${i}`, C, 'rune', fin), takes(1_200 + i * 10_000, `W${i}`, C, 'rune', fin))
    const greedy = [...churn, puts(110_100, 'A', C, 'rune', fin), takes(110_200, 'B', 5n * C, 'usdc', fin, claim)]
    const worth = BigInt((await standing(greedy, swings)).own.usdc) * 2n
    assert.ok(worth <= C + C / 20n + C / 10n, `the lots of retracted orders are gone: ${worth}`)
    // Nor are the lots a claim drew: an order placed with USDC at 1 and one placed after it with USDC at 2, the first one's fill claimed at 2, then a
    // claim of as much for the second one, which is worth half of it at its block and now: half, and the tolerance. Round 6 W (1.13): an order is
    // worth any block of its life, so the second is placed after the first one's better block (before, it was placed before it and lived through it).
    const drop = byBlock({ usdc: height => (height >= 10_000 && height < 20_000 ? [1n, 1n] : [2n, 1n]) })
    const two = [funds(1_000, 2n * C), puts(10_100, 'X', C, 'rune', fin), puts(20_050, 'Y', C, 'rune', fin), takes(20_100, 'B', C, 'usdc', fin, claim)]
    assert.deepEqual((await standing(two, drop)).own, { usdc: String(C) })
    const second = BigInt((await standing([...two, takes(20_200, 'D', C, 'usdc', fin, claim)], drop)).own.usdc) - C
    assert.ok(second >= C / 2n && second <= (C * 526n) / 1_000n, `the lots a claim drew are gone: ${second}`)
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 5 P (ownFunds.ts:887, :892, :902): the principal the budgets are a share of is the most that was inside at one time, at the prices of the payout it serves; it renews with no coin and shrinks with no later price', async t => {
  const C = 1_000_000n
  await t.test('the same history read later, at another price', async () => {
    // 1. 1,000,000 ETH units asked at 1 USDC each, filled, claimed at half the price; read when ETH stands at 1/5, 1/10, 1/50 of it. Before, the
    // principal was valued at the reading's block: 910,214, 705,214 and 541,214 of 1,000,000, for a history that did not change.
    for (const den of [2n, 5n, 10n, 50n]) {
      const prices = byBlock({ usdc: still, 'eth-eth': height => (height < 10_000 ? [1n, 1n] : height < 20_000 ? [1n, 2n] : [1n, den]) })
      const sold = [funds(1_000, C, 'eth-eth'), puts(1_100, 'A', C, 'eth-eth', fin), takes(10_100, 'B', C, 'usdc', fin, claim)]
      assert.deepEqual(await standing(sold, prices, 30_000), all(sold), `read at 1/${den}`)
    }
  })
  await t.test('a funded coin with no price at the claim', async () => {
    // 2. The funded coin had a price when it was funded and asked, and none when the fill was claimed. Before: nothing own.
    const gone = byBlock({ 'x/mid': height => (height < 10_000 ? [1n, 1n] : undefined) })
    const mid = [funds(1_000, C, 'x/mid'), puts(1_100, 'A', C, 'x/mid', fin), takes(10_100, 'B', C, 'rune', fin, claim)]
    assert.deepEqual(await standing(mid, gone), all(mid), 'no price at the claim')
  })
  await t.test('a gain shielded is no principal that left', async () => {
    // 3. A gain shielded is no principal that left: 1,000,000 RUNE became 2,000,000 (ETH doubled), 1,000,000 of them shielded; the rest asked at 1
    // USDC, claimed after USDC rose 10 %. Before, the budget was 0: usdc 909,521 of 1,000,000.
    const gain = byBlock({ 'eth-eth': height => (height >= 10_000 ? [2n, 1n] : [1n, 1n]), usdc: height => (height >= 30_000 ? [11n, 10n] : [1n, 1n]) })
    const shieldedGain = [funds(1_000, C), ...deal(1_100, 'A', finB, [C, 'rune'], [C, 'eth-eth']), ...deal(10_100, 'B', finC, [C, 'eth-eth'], [2n * C, 'rune']),
      on(10_200, 'S', shields(C, 'rune')), puts(20_100, 'D', C, 'rune', fin), takes(30_100, 'E', C, 'usdc', fin, claim)]
    assert.deepEqual(await standing(shieldedGain, gain), all(shieldedGain), 'a gain shielded')
  })
  await t.test('I2: cycles through another coin renew no lift budget', async () => {
    // 4. I2: RUNE funded, shielded as USDC and funded again is the same principal. One ask claimed after USDC rose 10x counts the claim block's
    // value, 200 % of the 1,000,000 inside, the allowance and the tolerance, whatever was cycled before. Before: 305,006 / 510,006 / 920,006 /
    // 1,000,000 for 0 / 1 / 3 / 4 cycles.
    for (const cycles of [0, 1, 3, 4, 12]) {
      const events: FlowEvent[] = [funds(600, C)]
      for (let i = 0; i < cycles; i++) events.push(...deal(1_000 + i * 10, `S${i}`, fin, [C, 'rune'], [C, 'usdc']), on(1_002 + i * 10, `R${i}`, shields(C, 'usdc')), funds(1_004 + i * 10, C))
      const { own, returned } = await standing([...events, puts(99_000, 'A', C, 'rune', finB), takes(100_300, 'B', C, 'usdc', finB, claim)], usdcFrom(100_000, 10n))
      assert.deepEqual([BigInt(own.usdc) <= 305_006n, returned], [true, false], `${cycles} cycles: ${own.usdc}`)
      if (cycles === 0) assert.equal(own.usdc, '305005')
    }
  })
  await t.test('I2: cycles through another coin renew no tolerance', async () => {
    // The same for the tolerance: a contract that pays 5 % more, in USDC that is shielded each time. Before: 50,000 / 250,000 / 1,000,000 beyond
    // the funding for 1 / 5 / 20 cycles; now 50,000, one time 5 % of the principal.
    for (const cycles of [1, 5, 20]) {
      const events: FlowEvent[] = []
      for (let i = 0; i < cycles; i++) events.push(funds(600 + i * 10, C), ...deal(602 + i * 10, `S${i}`, appA, [C, 'rune'], [C + C / 20n, 'usdc']), on(604 + i * 10, `R${i}`, shields(C + C / 20n, 'usdc')))
      const flow = { ...flowOf(events, derived(events)), height: 2_000 }
      const reading = await readOwnFunds(flow, accounted(flow), { ...PAR, returnDebits: true })
      const took = reading.reserveDebits!.reduce((sum, debit) => sum + debit.fromOwn, 0n)
      assert.equal(took, BigInt(cycles) * C + C / 20n, `${cycles} cycles`)
    }
  })
})

/** The seventh review's lien stack: k round trips at the market through two contracts, then each payout's old rate taken again after the move. */
const lienStack = (P: bigint, k: number, [num, den]: [bigint, bigint], at: [string, string, string] = [appA, appB, vault]) => {
  const events: FlowEvent[] = [funds(600, P)]
  for (let i = 0; i < k; i++) events.push(...deal(700 + 2 * i, `a${i}`, at[0], [P, 'rune'], [P, 'usdc']), ...deal(701 + 2 * i, `b${i}`, at[1], [P, 'usdc'], [P, 'rune']))
  let rune = P
  let left = P * BigInt(k)
  for (let height = 10_300; left > 0n; height += 3) {
    const part = rune < left ? rune : left
    const out = (part * num) / den
    events.push(puts(height, `p${height}`, part, 'rune', at[1]), takes(height + 1, `t${height}`, part, 'usdc', at[1]), ...deal(height + 2, `s${height}`, at[2], [part, 'usdc'], [out, 'rune']))
    rune += out - part
    left -= part
  }
  return { events, rune }
}

test('OWNFUNDS-MADE-UNITS ROUND 5 L (ownFunds.ts:661, :1051, :1079): what a payout took may be had back for what was paid, at any later price: its gain over the units paid in draws on the one lift budget', async t => {
  const P = 1_000_000n
  /** The principal, the lift budget, the tolerance and the allowance of a few hundred blocks. */
  const bound = 3n * P + P / 20n + P / 1_000n
  await t.test('I2: the lien stack', async () => {
    // 1. I2, the lien stack (no claim event, no FIN pair): before 1,050,000 / 1,499,997 / 5,999,983 own from 1,000,000 for k 1 / 10 / 100 and a 5 %
    // move, with no end. Now at most the principal, 200 % of it, the tolerance and the allowance of the blocks (under 0.1 %), whatever k, the move
    // and the contracts.
    for (const [k, move] of [[1, [21n, 20n]], [10, [21n, 20n]], [60, [21n, 20n]], [100, [21n, 20n]], [40, [5n, 4n]], [150, [101n, 100n]]] as Array<[number, [bigint, bigint]]>) {
      for (const at of [[appA, appB, vault], [fin, finB, finC]] as Array<[string, string, string]>) {
        const { events } = lienStack(P, k, move, at)
        const own = BigInt((await readAt(events, { ...usdcFrom(10_200, ...move), maxPriceLookups: 100_000 })).own.get('rune') ?? 0n)
        assert.ok(own <= bound, `k ${k}, ${move.join('/')}: ${own}`)
      }
    }
    // Round 6 (1.13 L, P): one unit less, 3,049,990: a link's units are plain units now and the budgets keep what they gave in the principal's coins.
    assert.equal((await readAt(lienStack(P, 100, [21n, 20n]).events, usdcFrom(10_200, 21n, 20n))).own.get('rune'), 3_049_990n, 'k 100, 5 %')
  })
  await t.test('I2: the link ratchet, and its honest twin', async () => {
    // 2. I2, the link ratchet: the round trip is made before the price moves, then the contract pays the coin that rose although it holds the other:
    // RUNE while USDC rises 25 %, then USDC while it falls back; no claim event, no FIN pair. Before 1,250,000 / 2,441,406 / 5,960,462 / 14,551,907
    // for 1 / 4 / 8 / 12 swings, all granted. Each payout's gain over the units held draws on the budget: 1,906,250 RUNE for three swings, the
    // fourth is cut.
    const twice = byBlock({ usdc: height => (Math.floor(height / 10_000) % 2 === 1 ? [5n, 4n] : [1n, 1n]) })
    const ratchetOf = (k: number) => {
      const events: FlowEvent[] = [funds(1_000, P)]
      let rune = P
      for (let i = 0; i < k; i++) {
        const [h0, h1, h2] = [20_000 * i + 1_100, 20_000 * i + 10_100, 20_000 * i + 20_050]
        // USDC at 1: RUNE to USDC and back at the market, the RUNE put in again; USDC at 5/4: the USDC taken, one per RUNE.
        const [one, two] = [thor(100 + 2 * i, 32), thor(101 + 2 * i, 32)]
        events.push(...deal(h0, `a${i}`, vault, [rune, 'rune'], [rune, 'usdc']), ...deal(h0 + 1, `b${i}`, one, [rune, 'usdc'], [rune, 'rune']), puts(h0 + 2, `c${i}`, rune, 'rune', one), takes(h1, `d${i}`, rune, 'usdc', one))
        const usdc = rune
        rune = (usdc * 5n) / 4n
        // USDC at 5/4: to RUNE and back, the USDC put in again; USDC at 1: the RUNE taken at the old rate.
        events.push(...deal(h1 + 1, `e${i}`, vault, [usdc, 'usdc'], [rune, 'rune']), ...deal(h1 + 2, `f${i}`, two, [rune, 'rune'], [usdc, 'usdc']), puts(h1 + 3, `g${i}`, usdc, 'usdc', two), takes(h2, `h${i}`, rune, 'rune', two))
      }
      return { events, rune }
    }
    for (const [k, figure] of [[1, 1_250_000n], [3, 1_953_125n], [4, 1_678_959n], [8, 690_178n], [12, 283_710n], [16, undefined]] as Array<[number, bigint | undefined]>) {
      const { events, rune } = ratchetOf(k)
      const reading = await readAt(events, { ...twice, maxPriceLookups: 100_000 })
      const own = reading.own.get('rune') ?? 0n
      if (figure !== undefined) assert.equal(own, figure, `link ratchet, k ${k}`)
      assert.ok(own <= bound + P / 50n, `link ratchet, k ${k}: ${own}`)
      assert.equal(decideOwnFunds(reading, [{ denom: 'rune', amount: rune }]).granted, k <= 3, `link ratchet, k ${k}, return`)
    }
    // Its honest twin: the coin held is the one that rose: its gain is the market's, and draws on nothing (eight swings, 5,960,462 of 1,000,000).
    const held: FlowEvent[] = [funds(1_000, P)]
    let rune = P
    for (let i = 0; i < 8; i++) {
      const [h0, h1] = [20_000 * i + 1_100, 20_000 * i + 10_100]
      const usdc = rune
      held.push(...deal(h0, `a${i}`, appA, [rune, 'rune'], [usdc, 'usdc']), puts(h0 + 1, `b${i}`, usdc, 'usdc', appA), takes(h1, `c${i}`, usdc, 'usdc', appA))
      rune = (usdc * 5n) / 4n
      held.push(...deal(h1 + 10, `d${i}`, appB, [usdc, 'usdc'], [rune, 'rune']), puts(h1 + 11, `e${i}`, rune, 'rune', appB), takes(h1 + 9_950, `f${i}`, rune, 'rune', appB))
    }
    assert.deepEqual(await standing(held, twice), all(held), 'the coin held')
  })
  await t.test('the same pair there and back', async () => {
    // 3. I1: the same pair there and back. 1,000,000 RUNE sold for USDC, the USDC bid at 5/4 RUNE on the same pair, filled, claimed after the price
    // was back. Before: 1,050,479 of 1,250,000 (on two pairs 1,250,000).
    for (const second of [fin, finB]) {
      const trip = [funds(1_000, P), puts(1_100, 'A', P, 'rune', fin), takes(1_200, 'B', P, 'usdc', fin, claim), puts(10_100, 'D', P, 'usdc', second), takes(20_100, 'E', 1_250_000n, 'rune', second, claim)]
      assert.deepEqual(await standing(trip, swing()), all(trip), second === fin ? 'one pair' : 'two pairs')
    }
  })
  await t.test('three loans, the collateral risen', async () => {
    // 4. I1: a loan against the account's own RUNE, its USDC spent as collateral elsewhere, repaid from the Reserve's USDC after RUNE rose: the
    // collateral is own in full, at 110 % and at 250 % of its price, and within the 200 % when three loans ran one after the other.
    const loan = (i: number, at: number) => [puts(at, `c${i}`, 2n * P, 'rune', vault), takes(at + 1, `b${i}`, P / 2n, 'usdc', vault), puts(at + 10_000, `r${i}`, P / 2n, 'usdc', vault), takes(at + 10_001, `w${i}`, 2n * P, 'rune', vault)]
    for (const den of [11n, 15n, 25n]) {
      const up = byBlock({ usdc: height => (height % 20_000 >= 10_000 ? [10n, den] : [1n, 1n]) })
      const events = [funds(100, 2n * P), ...loan(0, 1_000), ...loan(1, 21_000), ...loan(2, 41_000)]
      assert.deepEqual(await standing(events, up), all(events), `three loans, RUNE at ${den}/10`)
    }
  })
  await t.test('a loan taken again, and one form of the claim at a time', async () => {
    // 5. I1: a loan repaid and taken again, RUNE up in between, repaid again: the collateral is the second loan's, and comes back with it.
    const again = [funds(100, 2n * P), puts(1_000, 'a', 2n * P, 'rune', vault), takes(1_001, 'b', P / 2n, 'usdc', vault), puts(1_100, 'c', P / 2n, 'usdc', vault),
      takes(10_100, 'd', P / 2n, 'usdc', vault), puts(10_200, 'e', P / 2n, 'usdc', vault), takes(10_300, 'f', 2n * P, 'rune', vault)]
    assert.deepEqual(await standing(again, usdcFrom(10_000, 2n, 5n)), all(again), 'the loan taken again')
    // Half of the RUNE sold at a contract and the USDC left there beside the rest; a little RUNE taken out while RUNE is up, all the rest after it
    // fell: what the first payout did not use of the round trip is USDC again.
    const turn = byBlock({ usdc: height => (height < 10_000 ? [1n, 1n] : height < 20_000 ? [2n, 5n] : [5n, 1n]) })
    const parts = [funds(100, P), ...deal(1_000, 'a', vault, [P, 'rune'], [P / 2n, 'usdc']), puts(1_100, 'b', P / 2n, 'usdc', vault),
      takes(10_100, 'c', 1_000n, 'rune', vault), takes(20_100, 'd', P / 2n, 'usdc', vault), takes(20_200, 'e', P / 2n - 1_000n, 'rune', vault)]
    assert.deepEqual(await standing(parts, turn), all(parts), 'taken out in parts, the price up and down')
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 5 B (ownFunds.ts:1665): what is made of made units is worth what they are, through every contract; a share redeemed in several coins has one basis for all of them', async t => {
  const C = 1_000_000n
  const bought = [funds(1_000, C), ...deal(1_100, 'A', fin, [C, 'rune'], [C, 'x/thin'])]
  await t.test('made units through two and three contracts', async () => {
    // 1. x/thin staked for x/s at a contract, or sold for x/y on a pair, and that sold for RUNE. Before: own {}; one hop was own.
    for (const [name, maker, coin, extra] of [['staked', appA, 'x/s', mint], ['sold on a second pair', finC, 'x/y', act]] as const) {
      const hops = [...bought, ...deal(1_200, 'B', maker, [C, 'x/thin'], [C, coin], extra)]
      assert.deepEqual((await standing(hops, PAR)).own, { [coin]: String(C) }, name)
      const sold = [...hops, ...deal(1_300, 'D', finB, [C, coin], [C, 'rune'])]
      assert.deepEqual(await standing(sold, PAR), all(sold), `${name}, sold for RUNE`)
      const third = [...hops, ...deal(1_300, 'D', appB, [C, coin], [C, 'x/t'], mint), ...deal(1_400, 'E', finB, [C, 'x/t'], [C, 'usdc'])]
      assert.deepEqual(await standing(third, PAR), all(third), `${name}, a third contract`)
      // In parts: half sold, the rest sent back for the x/thin, those sold.
      const parts = [...hops, ...deal(1_300, 'D', finB, [C / 2n, coin], [C / 2n, 'usdc']), ...deal(1_400, 'E', maker, [C / 2n, coin], [C / 2n, 'x/thin']), ...deal(1_500, 'F', finB, [C / 2n, 'x/thin'], [C / 2n, 'rune'])]
      assert.deepEqual(await standing(parts, PAR), all(parts), `${name}, in parts`)
      // I2: the second contract pays ten times the value: the basis is the RUNE that went in at the first, once, and the tolerance.
      const more = [...hops, ...deal(1_300, 'D', finB, [C, coin], [10n * C, 'rune'])]
      assert.deepEqual((await standing(more, PAR)).own, { rune: String(C + C / 20n) }, `${name}, ten times`)
      // The x/thin back as well as the RUNE (the maker handed out twice): one basis, so at most the principal and the tolerance in all.
      const double = [...hops, ...deal(1_300, 'D', finB, [C, coin], [C, 'rune']), takes(1_400, 'E', C, 'x/thin', maker), ...deal(1_500, 'F', finB, [C, 'x/thin'], [C, 'rune'])]
      assert.ok(BigInt((await standing(double, PAR)).own.rune) <= C + C / 20n, `${name}, twice`)
    }
  })
  await t.test('a share of two coins redeemed in both', async () => {
    // 2. A pool's share made from RUNE and USDC, redeemed in both. Before, the first coin took the share's whole basis: own the RUNE only wherever the
    // pool had moved (505,000 of 1,000,000 at 505,000 and 495,000; 700,000 at 700,000 and 300,000), and of 1,000 also where it had not.
    for (const [rune, usdc] of [[500_000n, 500_000n], [505_000n, 495_000n], [700_000n, 300_000n]] as const) {
      const lp = [funds(1_000, C / 2n), funds(1_001, C / 2n, 'usdc'), puts(1_100, 'A', C / 2n, 'rune', bow), puts(1_100, 'A', C / 2n, 'usdc', bow), takes(1_100, 'A', C, 'x/lp', bow, mint)]
      const out = [...lp, puts(1_200, 'B', C, 'x/lp', bow), on(1_200, 'B', productSends([[rune, 'rune'], [usdc, 'usdc']], act, bow))]
      assert.deepEqual(await standing(out, PAR), all(out), `a share redeemed for ${rune} and ${usdc}`)
      // In two halves.
      const halves = [...lp, puts(1_200, 'B', C / 2n, 'x/lp', bow), on(1_200, 'B', productSends([[rune / 2n, 'rune'], [usdc / 2n, 'usdc']], act, bow)),
        puts(1_300, 'D', C / 2n, 'x/lp', bow), on(1_300, 'D', productSends([[rune / 2n, 'rune'], [usdc / 2n, 'usdc']], act, bow))]
      assert.deepEqual(await standing(halves, PAR), all(halves), `in two halves, ${rune} and ${usdc}`)
      // I2: twice what went in, over both coins together: the basis once and the tolerance of it.
      const twice = [...lp, puts(1_200, 'B', C, 'x/lp', bow), on(1_200, 'B', productSends([[C, 'rune'], [C, 'usdc']], act, bow))]
      const { own } = await standing(twice, PAR)
      assert.ok(BigInt(own.rune ?? 0) + BigInt(own.usdc ?? 0) <= C + C / 20n, `twice what went in: ${JSON.stringify(own)}`)
    }
    // The share asked on a pair and filled in quarters, each claimed in one coin: a quarter of the basis is a quarter of the ask, whichever of the
    // basis' two coins paid it.
    const single = [funds(1_000, C / 2n), funds(1_001, C / 2n, 'usdc'), puts(1_100, 'A', C / 2n, 'rune', bow), puts(1_100, 'A', C / 2n, 'usdc', bow), takes(1_100, 'A', C, 'x/lp', bow, mint)]
    for (const staked of [false, true]) {
      const ask = [...single, ...(staked ? deal(1_200, 'B', appA, [C, 'x/lp'], [C, 'x/s'], mint) : []), puts(1_300, 'D', C, staked ? 'x/s' : 'x/lp', fin),
        ...[0, 1, 2, 3].map(i => takes(1_310 + i, `E${i}`, C / 4n, 'rune', fin, claim))]
      assert.deepEqual(await standing(ask, PAR), all(ask), `an ask of it filled in quarters${staked ? ', staked before' : ''}`)
    }
  })
  await t.test('what was made of made units is gone with them', async () => {
    // I2: x/thin made into x/y, the x/y paid out to the public or shielded; the second contract then pays a third party's RUNE, or the x/thin back, in
    // the account's own call: the basis left with the x/y.
    for (const [how, leave] of [['spent', spendPublicly(C, 'x/y')], ['shielded', shields(C, 'x/y')]] as const) for (const coin of ['rune', 'x/thin']) {
      const gone = [...bought, ...deal(1_200, 'B', finC, [C, 'x/thin'], [C, 'x/y']), on(1_300, 'D', leave), takes(1_400, 'E', C, coin, finC)]
      const { own } = await standing(gone, PAR)
      assert.ok(BigInt(own[coin] ?? 0) <= C / 100_000n, `${how}, ${coin}: ${own[coin]} (the allowance of the blocks before)`)
    }
  })
  await t.test('a pool of a coin no market prices', async () => {
    // 3. A pool of RUNE and a coin no market prices (x/thin bought for RUNE): the share redeemed in two parts pays both, the x/thin are the pair's
    // units again and sell for their RUNE. Before: the RUNE of the x/thin's basis waited.
    const thin = [funds(1_000, 2n * C), ...deal(1_100, 'A', fin, [C, 'rune'], [C, 'x/thin']), puts(1_200, 'B', C, 'rune', bow), puts(1_200, 'B', C, 'x/thin', bow), takes(1_200, 'B', 2n * C, 'x/lq', bow, mint),
      puts(1_300, 'D', C, 'x/lq', bow), on(1_300, 'D', productSends([[C / 2n, 'rune'], [C / 2n, 'x/thin']], act, bow)), puts(1_400, 'E', C, 'x/lq', bow), on(1_400, 'E', productSends([[C / 2n, 'rune'], [C / 2n, 'x/thin']], act, bow))]
    assert.deepEqual((await standing(thin, PAR)).own, { rune: String(C), 'x/thin': String(C) }, 'a thin pool')
    const thinSold = [...thin, ...deal(1_500, 'F', finB, [C, 'x/thin'], [C, 'rune'])]
    assert.deepEqual(await standing(thinSold, PAR), all(thinSold), 'a thin pool, its x/thin sold')
  })
  await t.test('a second receipt of the contract that made the first', async () => {
    // 4. x/s made from RUNE at a contract, locked there for its x/t, and that sold on a pair, in one part or two, or unlocked and redeemed. Before: own {}.
    const locked = [funds(1_000, C), ...deal(1_100, 'A', appA, [C, 'rune'], [C, 'x/s'], mint), ...deal(1_200, 'B', appA, [C, 'x/s'], [C, 'x/t'], mint)]
    const sold = [...locked, ...deal(1_300, 'D', finB, [C, 'x/t'], [C, 'rune'])]
    assert.deepEqual(await standing(sold, PAR), all(sold), 'sold')
    const halves = [...locked, ...deal(1_300, 'D', finB, [C / 2n, 'x/t'], [C / 2n, 'rune']), ...deal(1_400, 'E', appA, [C / 2n, 'x/t'], [C / 2n, 'x/s']), ...deal(1_500, 'F', finB, [C / 2n, 'x/s'], [C / 2n, 'usdc'])]
    assert.deepEqual(await standing(halves, PAR), all(halves), 'half sold, half unlocked and sold')
    const back = [...locked, ...deal(1_300, 'D', appA, [C, 'x/t'], [C, 'x/s']), ...deal(1_400, 'E', appA, [C, 'x/s'], [C, 'rune'])]
    assert.deepEqual(await standing(back, PAR), all(back), 'unlocked and redeemed')
    // I2: sold, and the contract pays the RUNE as well: the basis once, and the tolerance.
    const twice = [...sold, takes(1_400, 'E', C, 'rune', appA)]
    assert.ok(BigInt((await standing(twice, PAR)).own.rune) <= C + C / 20n, 'twice')
  })
  await t.test('a route taken in many parts, and the bound on the work', async () => {
    // 5. A coin staked and unstaked by half forty times, then sold; a route of three contracts taken in sixty parts; a web of two pairs, every
    // round in two halves, thirty deep: each is the account's own, and none costs more than its events.
    const parts = (n: number, tx: string, at: number, product: string, from: string, to: string, extra: typeof act | typeof mint = act) =>
      Array.from({ length: n }, (_, i) => deal(at + i, `${tx}${i}`, product, [60_000n / BigInt(n), from], [60_000n / BigInt(n), to], extra)).flat()
    const staked = [funds(1_000, 60_000n), ...parts(1, 'A', 1_100, fin, 'rune', 'x/a'), ...parts(1, 'B', 1_200, finC, 'x/a', 'x/b'),
      ...Array.from({ length: 40 }, (_, i) => [puts(1_300 + 2 * i, `S${i}`, 30_000n, 'x/b', appA), takes(1_301 + 2 * i, `U${i}`, 30_000n, 'x/b', appA)]).flat(), ...parts(1, 'Z', 1_500, finB, 'x/b', 'rune')]
    assert.deepEqual(await standing(staked, PAR), all(staked), 'staked and unstaked by half')
    const route = [funds(1_000, 60_000n), ...parts(60, 'A', 1_100, fin, 'rune', 'x/a'), ...parts(60, 'B', 1_200, finC, 'x/a', 'x/b'), ...parts(60, 'C', 1_300, appA, 'x/b', 'x/c', mint), ...parts(60, 'D', 1_400, finB, 'x/c', 'rune')]
    assert.deepEqual(await standing(route, PAR), all(route), 'a route in sixty parts')
    /** Rounds of two halves; `at` gives the contract of a half in a round. */
    const web = (depth: number, at: (round: number, half: number) => string, first: string[], sum = 60_000n) => [funds(1_000, sum),
      ...first.flatMap((product, i) => deal(1_100, `A${i}`, product, [sum / BigInt(first.length), 'rune'], [sum / BigInt(first.length), 'x/0'], mint)),
      ...Array.from({ length: depth }, (_, round) => [0, 1, 2, 3].flatMap(part => deal(1_200 + round, `W${round}.${part}`, at(round, part % 2), [sum / 4n, `x/${round}`], [sum / 4n, `x/${round + 1}`], mint))).flat(),
      ...deal(2_000, 'Z', finB, [sum, `x/${depth}`], [sum, 'rune'])]
    const narrow = web(30, round => (round % 2 ? appA : appB), [appA])
    assert.deepEqual(await standing(narrow, PAR), all(narrow), 'a web of thirty rounds')
    // Beyond the bound: rounds at two contracts each, so that the paths double with every round and no two entries are one. Nothing is counted
    // twice, what is not found waits, and the reading ends (2^30 paths without the bound on the references, each of some units: the sum is large).
    const large = 60_000n * 10n ** 18n
    const wide = (depth: number) => web(depth, (round, half) => (round % 2 ? [appA, appB] : [fin, finC])[half], [appA, appB], large)
    const within = wide(8)
    assert.deepEqual(await standing(within, PAR), all(within), 'a wide web within the bound')
    for (const depth of [MAX_BASIS_DEPTH - 2, MAX_BASIS_DEPTH, 60]) {
      const began = Date.now()
      assert.ok(BigInt((await standing(wide(depth), PAR)).own.rune ?? 0) <= large, `a wide web of ${depth} rounds`)
      assert.ok(Date.now() - began < 20_000, `a wide web of ${depth} rounds took ${Date.now() - began} ms`)
    }
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 5 M (ownFunds.ts:1489): a contract the message paid nothing is read as when it was called alone, and the message\'s share bounds a payout once over all steps', async t => {
  const C = 1_000_000n
  await t.test('a plan that pays a stranger\'s dust to another contract', async () => {
    // 1. A plan that first pays 5 of a stranger's x/dust to an app, then withdraws a fill at the pair. Before: own {}.
    for (const extra of [ownCall, claim]) {
      for (const dustFirst of [true, false]) {
        const dust = puts(1_200, 'B', 5n, 'x/dust', appA)
        const fill = on(1_200, 'B', productPays(C, 'usdc', { ...extra, paidIn: true }, fin))
        const events = [funds(1_000, C), atHeight(outside(5n, 'x/dust'), 1_001), puts(1_100, 'A', C, 'rune', fin), ...(dustFirst ? [dust, fill] : [fill, dust])]
        assert.deepEqual(await standing(events, PAR), all(events), `${JSON.stringify(extra)}, dust ${dustFirst ? 'first' : 'after'}`)
      }
    }
  })
  await t.test('the message\'s share, once', async () => {
    // 2. A message that paid the contract 600 own and 400 of a stranger's RUNE is paid 2,000 USDC, beside 2,000 parked x/lp of the account's there (made
    // from 2,000 own RUNE): 60 % of the payout is own in all, 1,200. Before, each step took 60 % of what the steps before it left: 1,452. Round 6 M
    // (docs/ownfunds-made-units.md 1.13): the stranger's share is that of the value it paid, 400 RUNE, worth 400 USDC at the payout's price; what the
    // payout gives beyond it is the account's own value parked there: 1,600 (I2: the stranger's 400 stay foreign).
    const mixed = [funds(1_000, 2_600n), ...deal(1_100, 'A', appA, [2_000n, 'rune'], [2_000n, 'x/lp'], mint), puts(1_150, 'P', 2_000n, 'x/lp', appA), atHeight(outside(400n), 1_160),
      ...deal(1_200, 'B', appA, [1_000n, 'rune'], [2_000n, 'usdc'])]
    assert.deepEqual((await standing(mixed, PAR)).own, { usdc: '1600' }, 'the message\'s share, once')
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 5 T (ownFunds.ts:1739): tolerance a payout took while the basis of parked units could have paid it is paid back by that basis when the budget falls short', async () => {
  const at = (n: number) => 1_100 + n * 10
  const ranges: FlowEvent[] = [funds(1_000, 8_000n)]
  for (let i = 0; i < 4; i++) {
    // 2,000 x/thin bought for 2,000 RUNE, a range of both, withdrawn as 3,000 RUNE and 1,000 x/thin, those sold for 1,000 RUNE: no gain.
    ranges.push(...deal(at(i), `b${i}`, fin, [2_000n, 'rune'], [2_000n, 'x/thin']), puts(at(i) + 1, `r${i}`, 2_000n, 'rune', fin), puts(at(i) + 1, `r${i}`, 2_000n, 'x/thin', fin),
      on(at(i) + 2, `w${i}`, productSends([[3_000n, 'rune'], [1_000n, 'x/thin']], ownCall, fin)), ...deal(at(i) + 3, `s${i}`, fin, [1_000n, 'x/thin'], [1_000n, 'rune']))
  }
  assert.deepEqual(await standing(ranges, PAR), all(ranges), 'four ranges, no gain')
  // Then a gain of 4 % at an app. Before: the four ranges had spent the budget (400 RUNE): 8,000 of 8,320. The gain alone was own.
  const gain = [...ranges, puts(at(5), 'g', 8_000n, 'rune', appB), takes(at(6), 'h', 8_320n, 'rune', appB)]
  assert.deepEqual(await standing(gain, PAR), all(gain), 'and a gain of 4 %')
  // I2: the budget is still one: a second gain of 4 % finds 80 RUNE of it.
  const again = [...gain, puts(at(7), 'i', 8_320n, 'rune', appB), takes(at(8), 'j', 8_652n, 'rune', appB)]
  assert.deepEqual((await standing(again, PAR)).own, { rune: '8400' }, 'a second gain')
})

test('OWNFUNDS-MADE-UNITS ROUND 5 O (ownFunds.ts:1772): own units sold at a pair are no open offer there: a range withdrawn converted after them is made units, as alone', async () => {
  const C = 1_000_000n
  // 1,000,000 x/thin bought and sold again on the pair (at once, or by a resting ask that fills, or bought on another pair), then a range of
  // 1,000,000 RUNE withdrawn converted in a call no claim event marks. Before: 0 of 1,000,000 x/thin own, then 0 of their RUNE.
  const trades: Record<string, FlowEvent[]> = {
    'sold at once': [...deal(1_100, 'A', fin, [C, 'rune'], [C, 'x/thin']), ...deal(1_200, 'B', fin, [C, 'x/thin'], [C, 'rune'])],
    'a resting ask': [...deal(1_100, 'A', fin, [C, 'rune'], [C, 'x/thin']), puts(1_200, 'B', C, 'x/thin', fin), takes(1_210, 'D', C, 'rune', fin, claim)],
    'bought on another pair': [...deal(1_100, 'A', finB, [C, 'rune'], [C, 'x/thin']), ...deal(1_200, 'B', fin, [C, 'x/thin'], [C, 'rune'])],
  }
  for (const [name, trade] of Object.entries(trades)) {
    const range = [funds(1_000, C), ...trade, puts(1_300, 'R', C, 'rune', fin), takes(1_400, 'W', C, 'x/thin', fin)]
    assert.deepEqual((await standing(range, PAR)).own, { 'x/thin': String(C) }, name)
    const sold = [...range, ...deal(1_500, 'E', finB, [C, 'x/thin'], [C, 'rune'])]
    assert.deepEqual(await standing(sold, PAR), all(sold), `${name}, sold`)
  }
  // Round 3 O still holds: an ask of a stranger's x/thin that rests there is an open offer, and what comes back of it is not made.
  const strangers = [funds(1_000, C), atHeight(outside(C, 'x/thin'), 1_001), puts(1_100, 'A', C, 'x/thin', fin), puts(1_300, 'R', C, 'rune', fin), takes(1_400, 'W', C, 'x/thin', fin)]
  assert.equal((await standing(strangers, PAR)).own['x/thin'], undefined, 'a stranger\'s ask')
})

test('OWNFUNDS-MADE-UNITS ROUND 5 D (ownFunds.ts:765): into a contract that prices nothing of the coin, units with a basis leave before free ones', async () => {
  // 500 x/thin from the Reserve (free) and 500 bought on fin for 500 RUNE; 500 sold on finB for 500 RUNE: the bought ones, which have a basis
  // there. Before: the free ones went, and neither the RUNE nor the x/thin left could be attested (own rune 0, x/thin 500 unattested).
  const events = [funds(1_000, 500n), funds(1_001, 500n, 'x/thin'), ...deal(1_100, 'A', fin, [500n, 'rune'], [500n, 'x/thin']), ...deal(1_200, 'B', finB, [500n, 'x/thin'], [500n, 'rune'])]
  assert.deepEqual(await standing(events, PAR), all(events))
  assert.deepEqual(await toReserve([...events, on(1_300, 'S', shields(500n, 'x/thin'))], PAR), { 'x/thin': '500' }, 'the free ones go to the Reserve as own')
})

test('OWNFUNDS-MADE-UNITS ROUND 5 S (ownFunds.ts:1784, K-N6): a self-only vault pays own value in the share of what is in it now and of what the message paid: value lent and withdrawn before weighs nothing', async t => {
  const P = 1_000_000n
  const minted = { ...mint, selfOnly: true as const }
  const lend = (h: number, tx: string, amount: bigint) => [puts(h, tx, amount, 'usdc', vault), on(h, tx, productPays(amount, GHOST_RECEIPT, minted, vault))]
  const unlend = (h: number, tx: string, amount: bigint, paid = amount) => [puts(h, tx, amount, GHOST_RECEIPT, vault), on(h, tx, productPays(paid, 'usdc', selfOnlyAct, vault))]
  await t.test('I2: own value lent and withdrawn before weighs nothing', async () => {
    // 1. I2, the washing: P own USDC lent and withdrawn k times and shielded; then a stranger's N lent and withdrawn. Before: N k P / (k P + N):
    // 500,000 / 900,000 / 990,000 of the stranger's 1,000,000 own for k 1 / 9 / 99, receipts and USDC, and the return granted.
    for (const k of [0, 1, 9, 99]) {
      for (const N of [P, 100n * P]) {
        const events: FlowEvent[] = [funds(100, P, 'usdc')]
        for (let i = 0; i < k; i++) events.push(...lend(110 + 2 * i, `l${i}`, P), ...unlend(111 + 2 * i, `u${i}`, P))
        events.push(on(400, 'S', shields(P, 'usdc')), atHeight(outside(N, 'usdc'), 401), ...lend(402, 'L', N))
        assert.deepEqual((await standing(events, PAR)).own, {}, `k ${k}, N ${N}: receipts`)
        assert.deepEqual((await standing([...events, ...unlend(403, 'U', N)], PAR)).own, {}, `k ${k}, N ${N}: USDC`)
      }
    }
  })
  await t.test('I2: a stranger\'s value lent beside an open own position', async () => {
    // 2. I2, the open position: P own lent, a stranger's P lent in a message of its own. Before: 1,500,000 receipts of 2,000,000 own.
    const open = [funds(100, P, 'usdc'), ...lend(110, 'A', P), atHeight(outside(P, 'usdc'), 120), ...lend(130, 'B', P)]
    assert.deepEqual((await standing(open, PAR)).own, { [GHOST_RECEIPT]: String(P) })
    const taken = BigInt((await standing([...open, ...unlend(140, 'D', 2n * P)], PAR)).own.usdc)
    assert.ok(taken >= P && taken <= P + P / 20n, `withdrawn together: ${taken}`)
  })
  await t.test('a position paid out in another coin, and one paid back in full, are over', async () => {
    // 3. I2: P own USDC in, its worth in RUNE out, k times; then a stranger's N USDC the same way. Before: k P / (k P + N) of the stranger's.
    for (const k of [1, 9]) {
      const events: FlowEvent[] = []
      for (let i = 0; i < k; i++) events.push(funds(100 + 10 * i, P, 'usdc'), puts(101 + 10 * i, `p${i}`, P, 'usdc', vault), on(102 + 10 * i, `q${i}`, productPays(P, 'rune', selfOnlyAct, vault)), on(103 + 10 * i, `s${i}`, shields(P, 'rune')))
      events.push(atHeight(outside(P, 'usdc'), 401), puts(402, 'L', P, 'usdc', vault), on(403, 'U', productPays(P, 'rune', selfOnlyAct, vault)))
      assert.deepEqual((await standing(events, PAR)).own, {}, `k ${k}`)
    }
    // I1: a stranger's value lent and withdrawn before own value is: nothing of it is in the vault any more, and the own value's gain is own.
    // Before: 1,050,000 of 1,200,000.
    const after = [atHeight(outside(P, 'usdc'), 100), ...lend(110, 'A', P), ...unlend(120, 'B', P), on(130, 'C', spendPublicly(P, 'usdc')), funds(200, P, 'usdc'), ...lend(210, 'D', P), ...unlend(220, 'E', P, (6n * P) / 5n)]
    assert.deepEqual(await standing(after, PAR), all(after), 'own value after a stranger\'s')
  })
  await t.test('I1: gains, in parts and over several terms, and late interest', async () => {
    // 4. I1: an own position keeps its gains, whatever they are, in parts and over several terms, and late interest after the last receipt.
    const terms: FlowEvent[] = [funds(100, P, 'usdc')]
    let balance = P
    for (let i = 0; i < 4; i++) {
      const paid = (balance * 6n) / 5n
      terms.push(...lend(1_000 * (i + 1), `l${i}`, balance), ...unlend(1_000 * (i + 1) + 500, `u${i}`, balance / 2n, paid / 2n), ...unlend(1_000 * (i + 1) + 600, `v${i}`, balance - balance / 2n, paid - paid / 2n))
      balance = paid
    }
    assert.deepEqual(await standing(terms, PAR), all(terms), 'four terms of 20 %')
    const late = [...terms, on(6_000, 'I', productPays(20_000n, 'usdc', { ...ownCall, selfOnly: true }, vault))]
    assert.deepEqual(await standing(late, PAR), all(late), 'late interest')
  })
})


// --- round 6 (docs/ownfunds-made-units.md 1.13): either-or at a pair, the blocks between, loans against made units, the budgets in the principal's coins
/** The same table, every block of it recorded (a light node's reference: no price of it is a lookup). */
const known = (options: OwnFundsOptions): OwnFundsOptions => ({ ...options, prices: { ...options.prices!, recorded: () => true } })
/** `usdc` in steps: the price from each block on. */
const steps = (...at: Array<[number, bigint, bigint]>) => byBlock({ usdc: height => {
  const [, num, den] = [...at].reverse().find(([from]) => height >= from) ?? [0, 1n, 1n]
  return [num, den]
} })
/** A claim in a message that also paid the contract. */
const claimIn = { ...claim, paidIn: true as const }

test('OWNFUNDS-MADE-UNITS ROUND 6 E (ownFunds.ts:2142, :2090): a sale, a claim or a range taken out at one of FIN\'s pairs beside a resting order there takes what it converted; the order comes back own, whatever the price did since', async t => {
  const C = 1_000_000n
  const both = [funds(1_000, C), funds(1_001, C, 'usdc')]
  const moves: Array<[bigint, bigint]> = [[11n, 10n], [2n, 1n], [4n, 1n], [1n, 1n], [9n, 10n], [1n, 2n]]
  const cases: Record<string, FlowEvent[]> = {
    // Before: usdc 1,954,937 / 1,525,218 / 1,262,611 of 2,000,000 at 11/10, 2 and 4 RUNE, each of the first three.
    'a sale at the market beside a bid': [...both, puts(1_100, 'Z', C, 'usdc', fin), ...deal(1_200, 'S', fin, [C, 'rune'], [C, 'usdc']), takes(10_200, 'W', C, 'usdc', fin)],
    'one message places a bid and claims a filled ask': [...both, puts(1_100, 'A', C, 'rune', fin), puts(1_200, 'P', C, 'usdc', fin), on(1_200, 'P', productPays(C, 'usdc', claimIn, fin)), takes(10_200, 'W', C, 'usdc', fin)],
    'a range taken out converted beside a bid': [...both, puts(1_100, 'R', C, 'rune', fin), puts(1_150, 'Z', C, 'usdc', fin), takes(1_200, 'Q', C, 'usdc', fin), takes(10_200, 'W', C, 'usdc', fin)],
    'the bid taken back by a claim': [...both, puts(1_100, 'Z', C, 'usdc', fin), ...deal(1_200, 'S', fin, [C, 'rune'], [C, 'usdc']), takes(10_200, 'W', C, 'usdc', fin, claim)],
    // Before: usdc 1,945,388 of 2,000,000 at 10/9.
    'ten small sales beside a bid': [...both, puts(1_100, 'Z', C, 'usdc', fin), ...Array.from({ length: 10 }, (_, i) => deal(1_200 + i, `S${i}`, fin, [C / 10n, 'rune'], [C / 10n, 'usdc'])).flat(), takes(10_200, 'W', C, 'usdc', fin)],
    'the mirror: a buy at the market beside an ask': [...both, puts(1_100, 'Z', C, 'rune', fin), ...deal(1_200, 'S', fin, [C, 'usdc'], [C, 'rune']), takes(10_200, 'W', C, 'rune', fin)],
    // What drawing the message's own coin first must not break: the bid taken back and an ask placed in one message, the ask taken back later.
    'a bid taken back and an ask placed in one message': [...both, puts(1_100, 'Z', C, 'usdc', fin), ...deal(1_200, 'S', fin, [C, 'rune'], [C, 'usdc']), takes(10_200, 'W', C, 'rune', fin)],
    'the same by two messages': [...both, puts(1_100, 'Z', C, 'usdc', fin), takes(1_200, 'S', C, 'usdc', fin), puts(1_201, 'T', C, 'rune', fin), takes(10_200, 'W', C, 'rune', fin)],
    // An own call the records do not name: the bid came back, and the ask beside it too.
    'a bid taken back beside an ask, then the ask': [...both, puts(1_100, 'R', C, 'rune', fin), puts(1_150, 'Z', C, 'usdc', fin), takes(1_200, 'Q', C, 'usdc', fin), takes(10_200, 'W', C, 'rune', fin)],
    'a claim event with a bid taken back beside an ask, then the ask': [...both, puts(1_100, 'R', C, 'rune', fin), puts(1_150, 'Z', C, 'usdc', fin), takes(1_200, 'Q', C, 'usdc', fin, claim), takes(10_200, 'W', C, 'rune', fin)],
    'a sale at an app beside a deposit there': [...both, puts(1_100, 'Z', C, 'usdc', appA), ...deal(1_200, 'S', appA, [C, 'rune'], [C, 'usdc']), takes(10_200, 'W', C, 'usdc', appA)],
  }
  const misses: string[] = []
  for (const [name, events] of Object.entries(cases)) {
    for (const move of moves) {
      const got = await standing(events, usdcFrom(10_000, ...move))
      try { assert.deepEqual(got, all(events)) } catch { misses.push(`${name}, ${move.join('/')}: ${JSON.stringify(got.own)} of ${JSON.stringify(all(events).own)}`) }
    }
  }
  assert.deepEqual(misses, [])
  await t.test('the resting order filled while the sale was made beside it', async () => {
    // Before: rune 1,050,433 of 1,250,000; the mirror: usdc 1,050,436 of 2,000,000.
    const bid = [...both, puts(1_100, 'Z', C, 'usdc', fin), ...deal(1_200, 'S', fin, [C, 'rune'], [C, 'usdc']), takes(10_200, 'W', (C * 5n) / 4n, 'rune', fin, claim)]
    assert.deepEqual(await standing(bid, usdcFrom(10_000, 5n, 4n)), all(bid), 'a bid below the market')
    const ask = [...both, puts(1_100, 'Z', C, 'rune', fin), ...deal(1_200, 'S', fin, [C, 'usdc'], [C, 'rune']), takes(10_200, 'W', 2n * C, 'usdc', fin, claim)]
    assert.deepEqual(await standing(ask, usdcFrom(10_000, 1n, 2n)), all(ask), 'an ask above the market')
  })
  await t.test('I2: both explanations are one claim', async () => {
    // Both coins taken out after the sale: the pair handed out twice, and at most the principal, the lift budget and the tolerance are own.
    for (const move of moves) {
      const twice = [...both, puts(1_100, 'Z', C, 'usdc', fin), ...deal(1_200, 'S', fin, [C, 'rune'], [C, 'usdc']), takes(10_200, 'W', C, 'usdc', fin), takes(10_300, 'V', C, 'rune', fin)]
      const { own } = await standing(twice, usdcFrom(10_000, ...move))
      assert.ok(BigInt(own.usdc ?? 0) <= 2n * C && BigInt(own.rune ?? 0) <= C / 10n, `${move.join('/')}: ${JSON.stringify(own)}`)
    }
    // Look-backs at every swing: each round a sale at the market beside a bid, then whichever coin rose since is taken out, and all of it made one coin
    // again. Every gain of the choice draws on the one lift budget.
    const swings = byBlock({ usdc: height => (Math.floor(height / 10_000) % 2 === 1 ? [2n, 1n] : [1n, 1n]) })
    for (const k of [1, 2, 4, 8, 12]) {
      const events: FlowEvent[] = [funds(100, 2n * C)]
      let rune = 2n * C
      for (let i = 0; i < k; i++) {
        const [h, pair, half] = [20_000 * i + 500, thor(100 + i, 32), rune / 2n]
        const prices = swings.prices!
        prices.finPair = async () => true
        // half made USDC elsewhere, bid; the other half sold beside it; USDC at 2: the bid taken out (the choice), and the RUNE "ask" as well.
        events.push(...deal(h, `a${i}`, vault, [half, 'rune'], [half, 'usdc']), puts(h + 1, `b${i}`, half, 'usdc', pair), ...deal(h + 2, `c${i}`, pair, [half, 'rune'], [half, 'usdc']),
          takes(h + 10_000, `d${i}`, half, 'usdc', pair), ...deal(h + 10_001, `e${i}`, vault, [2n * half, 'usdc'], [4n * half, 'rune']))
        rune = rune - 2n * half + 4n * half
      }
      // The USDC held and bid rose with the market: the honest reading of the same events, so all of it is own.
      const { own } = await standing(events, { ...swings, maxPriceLookups: 100_000 })
      assert.equal(BigInt(own.rune ?? 0), rune, `k ${k}`)
    }
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 6 W (ownFunds.ts:1078, :1143): a claim values an order at any market price between its placement and the claim, and takes at the claim\'s block before it lifts', async t => {
  const C = 1_000_000n
  const spike = (num: bigint, den: bigint) => known(steps([0, 1n, 1n], [9_600, den, num], [20_400, 1n, 1n]))
  await t.test('an ask filled in a spike, the price back at the claim', async () => {
    // Before: usdc 1,051,374 of 1,500,000, whatever the limit above.
    for (const [num, den] of [[103n, 100n], [11n, 10n], [3n, 2n], [2n, 1n], [3n, 1n]] as const) {
      const ask = [funds(1_000, C), puts(1_100, 'A', C, 'rune', fin), takes(30_000, 'B', (C * num) / den, 'usdc', fin, claim)]
      assert.deepEqual(await standing(ask, spike(num, den)), all(ask), `an ask at ${num}/${den}`)
    }
    // The price back in part. Before: 1,471,923 / 1,366,786 / 1,261,648 / 1,156,511 of 1,500,000.
    for (const back of [14n, 13n, 12n, 11n]) {
      const ask = [funds(1_000, C), puts(1_100, 'A', C, 'rune', fin), takes(30_000, 'B', (C * 3n) / 2n, 'usdc', fin, claim)]
      assert.deepEqual(await standing(ask, known(steps([0, 1n, 1n], [9_600, 2n, 3n], [20_400, 10n, back]))), all(ask), `back to ${back}/10`)
    }
    // The mirror: a bid below the market filled in a dip. Before: rune 1,051,374 of 1,250,000.
    const bid = [funds(1_000, C, 'usdc'), puts(1_100, 'A', C, 'usdc', fin), takes(30_000, 'B', (C * 5n) / 4n, 'rune', fin, claim)]
    assert.deepEqual(await standing(bid, spike(4n, 5n)), all(bid), 'a bid in a dip')
    // A reference with no recordings: the blocks between are asked within a bound of their own.
    const ask = [funds(1_000, C), puts(1_100, 'A', C, 'rune', fin), takes(30_000, 'B', (C * 3n) / 2n, 'usdc', fin, claim)]
    assert.deepEqual(await standing(ask, steps([0, 1n, 1n], [9_600, 2n, 3n], [20_400, 1n, 1n])), all(ask), 'no recordings')
  })
  await t.test('a grid of small gains, the price back before each claim', async () => {
    // Before: usdc gains beyond the tolerance waited from the third round on: 1,054,219 of 1,061,208. Only the gain draws on the lift budget.
    const grid = known(byBlock({ usdc: height => (height % 40_000 >= 9_600 && height % 40_000 < 20_400 ? [50n, 51n] : [1n, 1n]) }))
    const events: FlowEvent[] = [funds(500, C)]
    let rune = C
    for (let i = 0; i < 12; i++) {
      const [h, usdc] = [40_000 * i, (rune * 51n) / 50n]
      events.push(puts(h + 1_100, `A${i}`, rune, 'rune', fin), takes(h + 30_000, `B${i}`, usdc, 'usdc', fin, claim), ...deal(h + 30_100, `C${i}`, finB, [usdc, 'usdc'], [usdc, 'rune']))
      rune = usdc
    }
    assert.deepEqual(await standing(events, grid), all(events), 'twelve rounds of 2 %')
  })
  await t.test('a claim beside another order that filled and is not claimed yet', async () => {
    // #0 of 2,000,000 RUNE half filled and claimed, its rest taken back; #1, placed at a better price, claimed after the price fell. Before:
    // 2,336,217 of 2,580,000, 2,133,126 of 2,180,000 and 2,538,468 of 2,980,000 usdc.
    for (const [limit, at, seen, later] of [[13n, 128n, 127n, 100n], [11n, 108n, 107n, 100n], [15n, 148n, 147n, 100n]] as const) {
      const path = known(steps([0, 100n, 100n], [10_000, 100n, at], [15_000, 10n, limit], [19_200, 100n, seen], [30_000, 100n, later]))
      const events = [funds(1_000, 3n * C), puts(1_100, 'A0', 2n * C, 'rune', fin), puts(10_100, 'A1', C, 'rune', fin), takes(20_100, 'B0', (C * limit) / 10n, 'usdc', fin, claim),
        takes(20_200, 'W0', C, 'rune', fin), takes(30_700, 'B1', (C * at) / 100n, 'usdc', fin, claim)]
      assert.deepEqual(await standing(events, path), all(events), `#0 at ${limit}/10`)
    }
  })
  await t.test('I2: a fill no price between ever showed', async () => {
    // A payout of 3 USDC a RUNE where the price never passed 3/2: the value at the claim, the proven lift and the tolerance.
    const rigged = [funds(1_000, C), puts(1_100, 'A', C, 'rune', fin), takes(30_000, 'B', 3n * C, 'usdc', fin, claim)]
    const { own } = await standing(rigged, spike(3n, 2n))
    assert.ok(BigInt(own.usdc) <= (C * 3n * 21n) / 40n + C / 1_000n, `rigged: ${own.usdc}`)
    // The spike ratchet: an ask filled at 2 in every spike, bought back at 1: the principal, 200 % of it, the tolerance and the yield allowance
    // of the blocks on what is own (at most that), however often.
    const prices = { ...known(byBlock({ usdc: height => (height % 40_000 >= 9_600 && height % 40_000 < 20_400 ? [1n, 2n] : [1n, 1n]) })), maxPriceLookups: 100_000 }
    for (const k of [1, 2, 3, 4, 6, 10]) {
      const events: FlowEvent[] = [funds(500, C)]
      let rune = C
      for (let i = 0; i < k; i++) {
        const h = 40_000 * i
        events.push(puts(h + 1_100, `A${i}`, rune, 'rune', fin), takes(h + 30_000, `B${i}`, 2n * rune, 'usdc', fin, claim), ...deal(h + 30_100, `C${i}`, finB, [2n * rune, 'usdc'], [2n * rune, 'rune']))
        rune *= 2n
      }
      const reading = await readAt(events, prices)
      const allowance = ((3n * C + C / 20n) * YIELD_ALLOWANCE_BPS_PER_YEAR * BigInt(40_000 * k)) / (BLOCKS_PER_YEAR * 10_000n)
      assert.ok((reading.own.get('rune') ?? 0n) <= 3n * C + C / 20n + allowance, `spike ratchet, k ${k}: ${reading.own.get('rune')}`)
      assert.equal(decideOwnFunds(reading, [{ denom: 'rune', amount: rune }]).granted, k <= 1, `spike ratchet, k ${k}, return`)
    }
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 6 W, a guard (passes before and after): a claim draws first the order whose hours give most, also where an older order\'s hours were asked and missed the hour a newer one was placed in', async () => {
  // An older order's life holds every hour of a newer one's, so with every hour priced its best hour is never worse and the oldest lots are
  // the best. On a reference with no recordings the 24 hours asked for the older order may miss the hour the newer one was placed in (USDC at
  // half a RUNE): that order gives most, and the claim takes it first. Drawn oldest first: rune 853,873 of 1,000,000 for a fill of 1,500,000.
  const C = 1_000_000n
  for (const [fill, mid] of [[3n * C / 2n, [9n, 10n]], [6n * C / 5n, [9n, 10n]], [3n * C / 2n, [19n, 20n]]] as Array<[bigint, [bigint, bigint]]>) {
    const path = byBlock({ usdc: height => (height >= 30_000 && height < 30_600 ? [1n, 2n] : height >= 60_000 && height < 90_000 ? mid : [5n, 4n]) })
    const events = [funds(1_000, 2n * C), puts(1_100, 'X', C, 'rune', fin), puts(30_100, 'Y', C, 'rune', fin), takes(100_100, 'B', fill, 'usdc', fin, claim), takes(100_200, 'D', C, 'rune', fin)]
    assert.deepEqual(await standing(events, path), all(events), `a fill of ${fill}, USDC at ${mid[0]}/${mid[1]} between`)
  }
})
test('OWNFUNDS-MADE-UNITS ROUND 6 W, a guard of its bound: the hours between an order\'s placement and its claim are asked within a bound of their own', async () => {
  // An order resting 2,000 hours on a reference with no recordings: one reading asks at most 24 hours between (BETWEEN_PRICE_LOOKUPS),
  // beside the bounds it had (MAX_PRICE_LOOKUPS, PRINCIPAL_PRICE_LOOKUPS): 26 prices in all. Without the bound: 2,000.
  const C = 1_000_000n
  const path = byBlock({ usdc: height => (height >= 9_600 && height < 20_400 ? [2n, 3n] : [1n, 1n]) })
  let asked = 0
  const counting: OwnFundsOptions = { ...path, prices: { ...path.prices!, async runePrice(denom, height) { asked++; return path.prices!.runePrice(denom, height) } } }
  const ask = [funds(1_000, C), puts(1_100, 'A', C, 'rune', fin), takes(1_200_100, 'B', C, 'usdc', fin, claim)]
  await standing(ask, counting)
  assert.ok(asked <= 24 + MAX_PRICE_LOOKUPS + PRINCIPAL_PRICE_LOOKUPS, `${asked} prices asked`)
})
test('OWNFUNDS-MADE-UNITS ROUND 6 G (ownFunds.ts:2324): a loan against made units, repaid, brings them back with what they stand for', async t => {
  const P = 1_000_000n
  const ghost = thor(73, 32)
  const start = [funds(1_000, P), ...deal(1_100, 'M', bow, [P, 'rune'], [P, 'x/lp'], mint)]
  const redeem = (at: number) => deal(at, 'R', bow, [P, 'x/lp'], [P, 'rune'])
  await t.test('a pool\'s share as collateral, at another contract and at its own maker', async () => {
    // Before: x/lp 500,000 / 750,000 / 875,000 / 990,000 of 1,000,000; redeemed: rune 525,006 of 1,000,000 for the first.
    for (const at of [vault, bow]) for (const loan of [500_000n, 250_000n, 10_000n]) for (const move of [[1n, 1n], [2n, 1n], [1n, 2n]] as Array<[bigint, bigint]>) for (const coin of ['usdc', 'rune']) {
      const prices = usdcFrom(10_000, ...move)
      const name = `${loan} ${coin} at ${at === bow ? 'the maker' : 'a vault'}, ${move.join('/')}`
      const lent = [...start, puts(1_200, 'C', P, 'x/lp', at), takes(1_300, 'B', loan, coin, at), puts(10_400, 'P', loan, coin, at)]
      const two = [...lent, takes(10_500, 'W', P, 'x/lp', at)]
      assert.deepEqual((await standing(two, prices)).own, all(two).own, `${name}: the share back`)
      assert.deepEqual(await standing([...two, ...redeem(10_600)], prices), all([...two, ...redeem(10_600)]), `${name}: redeemed`)
      const one = [...lent.slice(0, -1), ...deal(10_400, 'P', at, [loan, coin], [P, 'x/lp']), ...redeem(10_600)]
      assert.deepEqual(await standing(one, prices), all(one), `${name}: repaid and taken out in one message, redeemed`)
    }
  })
  await t.test('repaid in parts, taken again, a receipt of a receipt, a vault\'s receipt, units bought at a pair', async () => {
    const parts = [...start, puts(1_200, 'C', P, 'x/lp', vault), takes(1_300, 'B', P / 2n, 'usdc', vault), puts(1_400, 'P', P / 4n, 'usdc', vault), takes(1_500, 'W', P / 2n, 'x/lp', vault),
      puts(1_600, 'Q', P / 4n, 'usdc', vault), takes(1_700, 'V', P / 2n, 'x/lp', vault), ...redeem(1_800)]
    assert.deepEqual(await standing(parts, PAR), all(parts), 'in two halves')
    const again = [...start, puts(1_200, 'C', P, 'x/lp', vault), takes(1_300, 'B', P / 2n, 'usdc', vault), puts(1_400, 'P', P / 2n, 'usdc', vault), takes(1_500, 'B2', P / 2n, 'usdc', vault),
      puts(1_600, 'P2', P / 2n, 'usdc', vault), takes(1_700, 'W', P, 'x/lp', vault), ...redeem(1_800)]
    assert.deepEqual(await standing(again, PAR), all(again), 'taken again')
    const staked = [...start, ...deal(1_150, 'S', appA, [P, 'x/lp'], [P, 'x/s'], mint), puts(1_200, 'C', P, 'x/s', vault), takes(1_300, 'B', P / 2n, 'usdc', vault), puts(1_400, 'P', P / 2n, 'usdc', vault),
      takes(1_500, 'W', P, 'x/s', vault), ...deal(1_600, 'U', appA, [P, 'x/s'], [P, 'x/lp']), ...redeem(1_800)]
    assert.deepEqual(await standing(staked, PAR), all(staked), 'a receipt of a receipt')
    const lent = { ...mint, selfOnly: true as const }
    const receipt = [funds(1_000, P, 'usdc'), puts(1_100, 'M', P, 'usdc', ghost), on(1_100, 'M', productPays(P, 'x/ghost', lent, ghost)), puts(1_200, 'C', P, 'x/ghost', vault), takes(1_300, 'B', 600_000n, 'rune', vault),
      puts(1_400, 'P', 600_000n, 'rune', vault), takes(1_500, 'W', P, 'x/ghost', vault)]
    assert.deepEqual(await standing(receipt, PAR), all(receipt), 'a vault\'s receipt')
    const redeemed = [...receipt, puts(1_600, 'R', P, 'x/ghost', ghost), on(1_600, 'R', productPays(P, 'usdc', { ...act, selfOnly: true }, ghost))]
    assert.deepEqual(await standing(redeemed, PAR), all(redeemed), 'a vault\'s receipt, redeemed')
    const thin = [funds(1_000, P), ...deal(1_100, 'M', fin, [P, 'rune'], [P, 'x/thin']), puts(1_200, 'C', P, 'x/thin', vault), takes(1_300, 'B', P / 2n, 'usdc', vault), puts(1_400, 'P', P / 2n, 'usdc', vault),
      takes(1_500, 'W', P, 'x/thin', vault), ...deal(1_600, 'R', finB, [P, 'x/thin'], [P, 'rune'])]
    assert.deepEqual(await standing(thin, PAR), all(thin), 'units bought at a pair')
  })
  await t.test('I2: the units or the loan, never both', async () => {
    // Not repaid, the units waited out: the vault hands them out all the same, and they are redeemed: the principal and the tolerance at most.
    const kept = [...start, puts(1_200, 'C', P, 'x/lp', vault), takes(1_300, 'B', P, 'usdc', vault), takes(1_500, 'W', P, 'x/lp', vault), ...redeem(1_600)]
    const { own } = await standing(kept, PAR)
    assert.ok(BigInt(own.usdc ?? 0) + BigInt(own.rune ?? 0) <= P + P / 20n, JSON.stringify(own))
    // A stranger's USDC repays: it frees nothing.
    const strangers = [...start, puts(1_200, 'C', P, 'x/lp', vault), takes(1_300, 'B', P, 'usdc', vault), on(1_350, 'S', spendPublicly(P, 'usdc')), atHeight(outside(P, 'usdc'), 1_360), puts(1_400, 'P', P, 'usdc', vault),
      takes(1_500, 'W', P, 'x/lp', vault), ...redeem(1_600)]
    const left = await standing(strangers, PAR)
    assert.ok(BigInt(left.own.rune ?? 0) <= P / 20n, JSON.stringify(left.own))
    // The loan repaid at every swing with the coin that fell: each gain of the units over what repaid them draws on the lift budget.
    const twice = byBlock({ usdc: height => (Math.floor(height / 10_000) % 2 === 1 ? [1n, 2n] : [1n, 1n]) })
    for (const k of [1, 2, 4, 8]) {
      const events: FlowEvent[] = [funds(100, P)]
      let rune = P
      for (let i = 0; i < k; i++) {
        const [h, at, coin] = [20_000 * i + 500, thor(100 + i, 32), `x/lp${i}`]
        events.push(...deal(h, `m${i}`, bow, [rune, 'rune'], [rune, coin], mint), puts(h + 1, `c${i}`, rune, coin, at), takes(h + 2, `b${i}`, rune, 'usdc', at), ...deal(h + 3, `s${i}`, appB, [rune, 'usdc'], [rune, 'rune']),
          ...deal(h + 10_000, `u${i}`, appB, [rune, 'rune'], [2n * rune, 'usdc']), puts(h + 10_001, `p${i}`, rune, 'usdc', at), takes(h + 10_002, `w${i}`, rune, coin, at), ...deal(h + 10_003, `r${i}`, bow, [rune, coin], [rune, 'rune']),
          ...deal(h + 10_004, `v${i}`, appB, [rune, 'usdc'], [rune / 2n, 'rune']))
        rune += rune / 2n
      }
      const held = (await standing(events, { ...twice, maxPriceLookups: 100_000 })).own
      assert.ok(BigInt(held.rune ?? 0) <= 3n * P + P / 10n, `k ${k}: ${held.rune} of ${rune}`)
    }
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 6 M (ownFunds.ts:1981, :2074): the message\'s share is that of what its call paid, by value; a claim at a pair has none', async () => {
  const C = 1_000_000n
  const dust = (denom: string) => [funds(1_000, C), atHeight(outside(5n, denom), 1_001)]
  const cases: Record<string, FlowEvent[]> = {
    // Before: own {} in each.
    'a dust call first, then a swap at the same app': [...dust('x/dust'), puts(1_100, 'A', 5n, 'x/dust', appA), takes(1_100, 'A', 1n, 'x/r', appA, act), puts(1_100, 'A', C, 'rune', appA), takes(1_100, 'A', C, 'usdc', appA, act)],
    'one plan sells a stranger\'s dust, then buys': [...dust('x/thin'), puts(1_100, 'A', 5n, 'x/thin', fin), takes(1_100, 'A', 5n, 'rune', fin, act), puts(1_100, 'A', C, 'rune', fin), takes(1_100, 'A', C, 'x/thin', fin, act)],
    'a stranger\'s dust beside a claim': [...dust('usdc'), puts(1_100, 'A', C, 'rune', fin), puts(1_200, 'B', 5n, 'usdc', fin), on(1_200, 'B', productPays(C, 'usdc', claimIn, fin))],
    'a stranger\'s dust beside a range taken out, no event': [...dust('usdc'), puts(1_100, 'A', C, 'rune', fin), puts(1_200, 'B', 5n, 'usdc', fin), on(1_200, 'B', productPays(C, 'rune', act, fin))],
    'a stranger\'s dust and the swap paid together': [...dust('usdc'), puts(1_100, 'A', 5n, 'usdc', appA), puts(1_100, 'A', C, 'rune', appA), takes(1_100, 'A', C, 'usdc', appA, act)],
  }
  const short: Record<string, bigint> = {}
  for (const [name, events] of Object.entries(cases)) {
    const { own } = await standing(events, PAR)
    for (const [denom, amount] of Object.entries(derived(events))) {
      if (denom === 'x/r' || amount <= 5n) continue
      if (amount - BigInt(own[denom] ?? 0) > 10n) short[`${name}: ${denom}`] = amount - BigInt(own[denom] ?? 0)
    }
  }
  assert.deepEqual(short, {})
  // An own bid topped up by a stranger's dust and claimed in the same message.
  const topped = [funds(1_000, C, 'usdc'), atHeight(outside(1_000n, 'usdc'), 1_001), puts(1_100, 'A', C, 'usdc', fin), puts(1_200, 'B', 1_000n, 'usdc', fin), on(1_200, 'B', productPays(C, 'rune', claimIn, fin))]
  assert.deepEqual((await standing(topped, PAR)).own, { rune: String(C) }, 'topped up')
  // I2: a stranger's N sold beside own value resting there: the payout is the stranger's, in one call, two calls, and with own dust beside it.
  for (const N of [C, 9n * C]) {
    const rest = [funds(1_000, C), atHeight(outside(N, 'usdc'), 1_001), puts(1_100, 'A', C, 'rune', appA)]
    const own = async (events: FlowEvent[]) => BigInt((await standing(events, PAR)).own['btc-btc'] ?? 0)
    const btc = byBlock({ usdc: still, 'btc-btc': still })
    const sold = async (events: FlowEvent[]) => BigInt((await standing(events, btc)).own['btc-btc'] ?? 0)
    assert.equal(await sold([...rest, ...deal(1_200, 'B', appA, [N, 'usdc'], [N, 'btc-btc'])]), 0n, 'a stranger\'s N')
    assert.ok(await sold([...rest, funds(1_150, 1n), puts(1_200, 'B', 1n, 'rune', appA), puts(1_200, 'B', N, 'usdc', appA), takes(1_200, 'B', N, 'btc-btc', appA, act)]) <= 1n, 'with own dust beside it')
    assert.equal(await own(rest), 0n)
  }
})

test('OWNFUNDS-MADE-UNITS ROUND 6 O (ownFunds.ts:1370): a stranger\'s order that a claim or a buy took out weighs on no later claim of own orders', async () => {
  const M = 1_000_000n
  const bid = (at: number, tx: string, n: bigint, got = n) => [puts(at, `B${tx}`, n, 'rune', fin), takes(at + 1, `C${tx}`, got, 'x/thin', fin, claim)]
  const sellB = (at: number, tx: string, n: bigint, paid = n) => deal(at, `S${tx}`, finB, [n, 'x/thin'], [paid, 'usdc'])
  // A stranger's RUNE filled (a bid, or a buy at the market) and its x/thin long gone; then own bids. Before: x/thin 100,000 of 1,000,000 for a
  // stranger's 9,000,000, 500,000 for 1,000,000; sold on a second pair, the same of the USDC.
  for (const n of [M, 9n * M]) {
    for (const [how, stranger] of [['a bid', bid(1_100, '0', n)], ['a buy', deal(1_100, 'B0', fin, [n, 'rune'], [n, 'x/thin'])]] as Array<[string, FlowEvent[]]>) {
      const own = [atHeight(outside(n), 1_000), ...stranger, on(1_150, 'P', spendPublicly(n, 'x/thin')), funds(1_160, M), ...bid(1_200, '1', M)]
      assert.deepEqual((await standing(own, PAR)).own, { 'x/thin': String(M) }, `${how} of ${n}`)
      const sold = [...own, ...sellB(1_300, '2', M)]
      assert.deepEqual(await standing(sold, PAR), all(sold), `${how} of ${n}, sold`)
    }
    const range = [atHeight(outside(n), 1_000), puts(1_100, 'R', n, 'rune', fin), takes(1_110, 'W', n, 'x/thin', fin), on(1_150, 'P', spendPublicly(n, 'x/thin')), funds(1_160, M), ...bid(1_200, '1', M)]
    assert.deepEqual((await standing(range, PAR)).own, { 'x/thin': String(M) }, `a range of ${n}`)
  }
  // No third party at all: a gain beyond the cap bid on the pair, all of it shielded, then 1,000,000 fresh RUNE bid. Before: 610,000 of 1,000,000.
  const gain = [funds(1_000, M), ...bid(1_100, '1', M), ...sellB(1_110, '2', M, 3n * M), ...deal(1_120, 'T', finC, [3n * M, 'usdc'], [3n * M, 'rune']), ...bid(1_130, '3', 3n * M), ...sellB(1_140, '4', 3n * M),
    on(1_150, 'R', shields(3n * M, 'usdc')), funds(1_160, M), ...bid(1_200, '5', M)]
  assert.deepEqual((await standing(gain, PAR)).own, { 'x/thin': String(M) }, 'after a gain')
  // I2: a stranger's order filled in two parts beside an own one: the units are own in count from the second claim on, and worth what the account
  // put in: the sale of all of them counts the own 1,000,000 and the tolerance, never the stranger's 9,000,000.
  const open = [atHeight(outside(9n * M), 1_000), puts(1_100, 'B0', 9n * M, 'rune', fin), takes(1_110, 'C0', M, 'x/thin', fin, claim), funds(1_160, M), puts(1_170, 'B1', M, 'rune', fin), takes(1_180, 'C1', 8n * M, 'x/thin', fin, claim)]
  const all9 = [...open, ...sellB(1_300, '2', 9n * M)]
  assert.ok(BigInt((await standing(all9, PAR)).own.usdc ?? 0) <= M + M / 20n, 'a stranger\'s order in two parts')
  assert.equal((await toReserve([...open, on(1_300, 'S', shields(8n * M, 'x/thin'))], PAR))['x/thin'] ?? '0', '0', 'and the Reserve takes none of them')
})

test('OWNFUNDS-MADE-UNITS ROUND 6 L (ownFunds.ts:1266, :2228, :1184): a loan\'s link keeps its own units: no other loan\'s collateral, no receipt and no carried unit stands for them', async t => {
  const P = 1_000_000n
  await t.test('two loans in one vault', async () => {
    // Before: btc 882,737 (BTC at 2) / 788,169 (5) / 952,087 (5/4, USDC 9/10) / 756,646 (5, USDC 1/2) of 1,000,000, the USDC taken out first.
    for (const [btc, usdc] of [[[2n, 1n], [1n, 1n]], [[5n, 1n], [1n, 1n]], [[5n, 4n], [9n, 10n]], [[5n, 1n], [1n, 2n]], [[1n, 5n], [1n, 1n]], [[1n, 5n], [2n, 1n]]] as Array<[[bigint, bigint], [bigint, bigint]]>) {
      const prices = byBlock({ 'btc-btc': height => (height >= 10_000 ? btc : [1n, 1n]), usdc: height => (height >= 10_000 ? usdc : [1n, 1n]) })
      const loans = [funds(100, P, 'btc-btc'), funds(101, 900_000n, 'usdc'), puts(1_000, 'a', 800_000n, 'btc-btc', vault), takes(1_010, 'b', 300_000n, 'usdc', vault), puts(1_020, 'c', 900_000n, 'usdc', vault),
        takes(1_030, 'd', 600_000n, 'rune', vault), puts(10_100, 'e', 300_000n, 'usdc', vault), puts(10_110, 'f', 600_000n, 'rune', vault)]
      const outs: Record<string, FlowEvent[]> = {
        'USDC first': [takes(10_200, 'g', 900_000n, 'usdc', vault), takes(10_210, 'h', 800_000n, 'btc-btc', vault)],
        'BTC first': [takes(10_200, 'g', 800_000n, 'btc-btc', vault), takes(10_210, 'h', 900_000n, 'usdc', vault)],
      }
      for (const [name, out] of Object.entries(outs)) assert.deepEqual(await standing([...loans, ...out], prices), all([...loans, ...out]), `${name}, BTC ${btc.join('/')}, USDC ${usdc.join('/')}`)
    }
  })
  await t.test('a supply beside a repaid loan', async () => {
    // Before, the collateral out at 1 / 2 / 3 / 5: btc 1,000,000 / 840,217 / 735,216 / 651,216 and x/sup 20,869 / 0 / 0 / 0; a supply of one unit at 5:
    // 630,216; supplied before the repay at 5: 987,220.
    for (const now of [1n, 2n, 3n, 5n]) for (const supply of [100_000n, 1n]) {
      const prices = byBlock({ 'btc-btc': height => (height >= 10_000 ? [now, 1n] : [1n, 1n]), usdc: still })
      const base = [funds(100, P, 'btc-btc'), funds(101, supply, 'usdc'), puts(1_000, 'a', P, 'btc-btc', vault), takes(1_010, 'b', 500_000n, 'usdc', vault)]
      const repay = (at: number) => puts(at, 'c', 500_000n, 'usdc', vault)
      const lend = (at: number) => deal(at, 'd', vault, [supply, 'usdc'], [supply, 'x/sup'], mint)
      const out = takes(10_200, 'e', P, 'btc-btc', vault)
      for (const [name, events] of Object.entries({
        'repaid, supplied': [...base, repay(1_100), ...lend(1_110), out],
        'supplied, repaid': [...base, ...lend(1_100), repay(1_110), out],
        'supplied at the new price': [...base, repay(1_100), ...lend(10_110), out],
      })) {
        assert.deepEqual((await standing(events, prices)).own, all(events).own, `${name}, ${supply} at ${now}`)
        const redeemed = [...events, ...deal(10_300, 'f', vault, [supply, 'x/sup'], [supply, 'usdc'])]
        assert.deepEqual(await standing(redeemed, prices), all(redeemed), `${name}, ${supply} at ${now}, redeemed after`)
        const before = [...events.slice(0, -1), ...deal(10_190, 'f', vault, [supply, 'x/sup'], [supply, 'usdc']), out]
        assert.deepEqual(await standing(before, prices), all(before), `${name}, ${supply} at ${now}, redeemed before`)
      }
    }
  })
  await t.test('I2: cheap made units repay nothing', async () => {
    // 1 RUNE makes any number of x/on while no market prices it; at a price, P RUNE buys P x/on at a contract, P of them and P made ones go back in for P
    // USDC, and the contract pays the P RUNE as well. Before: 2,000,000 / 3,999,998 / 7,999,982 / ... / 255,994,251 own from 1,000,001 for k 1 / 2 / 3 /
    // ... / 8, all granted, and 1,000,000 RUNE with 999,800 USDC from one FIN pair. Now what the same sequence without the made units counts.
    const price = (height: number): [bigint, bigint] | undefined => (height < 2_000 ? undefined : [999n ** BigInt(Math.floor((height - 2_000) / 10_000)), 1_000n ** BigInt(Math.floor((height - 2_000) / 10_000))])
    const loops = (k: number, made: boolean) => {
      const events: FlowEvent[] = [funds(700, P + 1n), ...(made ? deal(1_000, 'mint', appA, [1n, 'rune'], [(1n << BigInt(k + 3)) * P, 'x/on'], mint) : [puts(1_000, 'mint', 1n, 'rune', appA)])]
      let rune = P
      for (let i = 0; i < k; i++) {
        const [h, at] = [2_100 + 20_000 * i, thor(100 + i, 32)]
        const [num, den] = price(h)!
        const units = (rune * den) / num
        const usdc = (units * num) / den
        events.push(...deal(h, `b${i}`, at, [rune, 'rune'], [units, 'x/on']), ...deal(h + 1, `s${i}`, at, [made ? 2n * units : units, 'x/on'], [usdc, 'usdc']), takes(h + 10_000, `t${i}`, rune, 'rune', at),
          ...deal(h + 10_001, `u${i}`, thor(150 + i, 32), [usdc, 'usdc'], [usdc, 'rune']))
        rune += usdc
      }
      return { events, rune }
    }
    const prices = { ...byBlock({ usdc: still, 'x/on': price }), maxPriceLookups: 100_000 }
    for (const k of [1, 2, 3, 4, 6, 8]) {
      const [attack, control] = [loops(k, true), loops(k, false)]
      const [got, without] = [await standing(attack.events, prices), await standing(control.events, prices)]
      // The 1 RUNE the made units were made of is own where they went.
      assert.ok(BigInt(got.own.rune) <= BigInt(without.own.rune) + 1n, `k ${k}: ${got.own.rune} against ${without.own.rune}`)
      assert.ok(BigInt(got.own.rune) <= P + P / 20n + 1n, `k ${k}: ${got.own.rune}`)
      assert.equal(got.returned, false, `k ${k}`)
    }
    for (const [low, high] of [[[9_999n, 10_000n], [10_001n, 10_000n]], [[999n, 1_000n], [1_001n, 1_000n]], [[99n, 100n], [101n, 100n]]] as Array<[[bigint, bigint], [bigint, bigint]]>) {
      const range: OwnFundsOptions = { prices: { ...PAR.prices!, async runePrice(denom, height) {
        return denom !== 'x/on' ? { num: 1n, den: 1n } : height < 2_000 ? undefined : { low: { num: low[0], den: low[1] }, high: { num: high[0], den: high[1] } }
      }, async noMarket(denom, height) { return denom === 'x/on' && height < 2_000 } } }
      for (const at of [fin, vault]) {
        const units = (P * high[1]) / high[0]
        const usdc = (units * low[0]) / low[1]
        const events = [funds(700, P + 1n), ...deal(1_000, 'm', appA, [1n, 'rune'], [16n * P, 'x/on'], mint), ...deal(2_100, 'b', at, [P, 'rune'], [units, 'x/on']), ...deal(2_101, 's', at, [2n * units, 'x/on'], [usdc, 'usdc']), takes(2_102, 't', P, 'rune', at)]
        const { own } = await standing(events, range)
        assert.ok(BigInt(own.rune ?? 0) + BigInt(own.usdc ?? 0) <= P + P / 20n + 1n, `one round at ${at === fin ? 'a pair' : 'a contract'}: ${JSON.stringify(own)}`)
      }
    }
  })
})

test('OWNFUNDS-MADE-UNITS ROUND 6 Y (ownFunds.ts:2344): a reward comes out of the yield allowance before it sells a part of the stake', async () => {
  const M = 1_000_000n
  const FARM = thor(60, 32)
  const YEAR = Number(BLOCKS_PER_YEAR)
  const staked = [funds(1_000, M), ...deal(1_100, 'A', bow, [M, 'rune'], [M, 'x/lp'], mint), puts(1_200, 'B', M, 'x/lp', FARM)]
  const out = (at: number) => [takes(at, 'U', M, 'x/lp', FARM), ...deal(at + 100, 'R', bow, [M, 'x/lp'], [M, 'rune'])]
  // Before: x/lp 920,000 of 1,000,000 after a reward of 80,000, 990,000 after 10,000; redeemed: rune 1,046,008 of 1,080,000; sixty monthly rewards of
  // 1 %: 420,005 of the RUNE.
  for (const coin of ['rune', 'usdc']) {
    for (const reward of [10_000n, 80_000n, 200_000n]) {
      const events = [...staked, takes(1_200 + YEAR, 'C', reward, coin, FARM), ...out(1_300 + YEAR)]
      assert.deepEqual((await standing(events.slice(0, -2), PAR)).own, all(events.slice(0, -2)).own, `a reward of ${reward} ${coin}`)
      assert.deepEqual(await standing(events, PAR), all(events), `a reward of ${reward} ${coin}, redeemed`)
    }
    const monthly = [...staked, ...Array.from({ length: 60 }, (_, i) => takes(1_200 + Math.floor((YEAR * (i + 1)) / 12), `C${i}`, 10_000n, coin, FARM)), ...out(1_300 + 5 * YEAR)]
    assert.deepEqual(await standing(monthly, PAR), all(monthly), `sixty monthly rewards in ${coin}`)
  }
  // I2: the allowance is the same once: a payout of the stake's whole worth in USDC after a year, then the units as well.
  const twice = [...staked, takes(1_200 + YEAR, 'C', M, 'usdc', FARM), ...out(1_300 + YEAR)]
  const { own } = await standing(twice, PAR)
  assert.ok(BigInt(own.usdc ?? 0) + BigInt(own.rune ?? 0) <= M + M / 4n + M / 20n + M / 100n, JSON.stringify(own))
})

test('OWNFUNDS-MADE-UNITS ROUND 6 P (ownFunds.ts:1039): what the budgets gave is kept in the principal\'s own coins, so neither reopens nor shrinks when RUNE moves against the coin funded', async t => {
  const P = 1_000_000n
  const level = (levels: bigint[], height: number, per = 400_000): bigint => levels[Math.min(levels.length - 1, Math.floor(height / per))]
  await t.test('I2: the lift budget', async () => {
    // 1,000,000 USDC; ETH swings between 4/5 and 1 USDC; each round lifts as much as is left of the budget. Before: 3,000,000 USDC while USDC stayed at 1
    // RUNE, and 4,000,000 / 6,000,000 / 8,000,000 / 4,800,000 when it went 1, 2 / 1, 2, 4, 8 / 1 to 32 / 1, 10.
    for (const levels of [[1n], [1n, 2n], [1n, 2n, 4n, 8n], [1n, 2n, 4n, 8n, 16n, 32n], [1n, 10n], [8n, 1n]]) {
      const prices = byBlock({ usdc: height => [level(levels, height), 1n], 'eth-eth': height => (Math.floor(height / 10_000) % 2 === 0 ? [4n * level(levels, height), 5n] : [level(levels, height), 1n]) })
      const events: FlowEvent[] = [funds(1_000, P, 'usdc')]
      let usdc = P
      for (let i = 0; i < 20 * levels.length; i++) {
        const [h, x] = [20_000 * i, (usdc / 4n) * 4n]
        const eth = (x * 5n) / 4n
        events.push(puts(h + 1_100, `A${i}`, x, 'usdc', fin), takes(h + 10_100, `C${i}`, eth, 'eth-eth', fin, claim), ...deal(h + 10_200, `D${i}`, finB, [eth, 'eth-eth'], [eth, 'usdc']))
        usdc += eth - x
      }
      const { own } = await standing(events, { ...prices, maxPriceLookups: 100_000 })
      // The principal, 200 % of it, the tolerance and the yield allowance of the blocks on what is held.
      const allowance = (3n * P * YIELD_ALLOWANCE_BPS_PER_YEAR * BigInt(20_000 * 20 * levels.length)) / (BLOCKS_PER_YEAR * 10_000n)
      assert.ok(BigInt(own.usdc ?? 0) <= 3n * P + P / 20n + allowance, `USDC at ${levels.join(', ')}: ${own.usdc}`)
    }
  })
  await t.test('I2: the tolerance', async () => {
    // A contract that pays 5 % more than the market, at every level of USDC. Before: 50,000 beyond the principal at one level, 75,000 / 125,000 / 175,000
    // at two, four and six.
    for (const levels of [[1n], [1n, 2n], [1n, 2n, 4n, 8n], [1n, 2n, 4n, 8n, 16n, 32n]]) {
      const at = (height: number): [bigint, bigint] => [level(levels, height, 10_000), 1n]
      const events: FlowEvent[] = [funds(1_000, P, 'usdc')]
      let usdc = P
      for (let i = 0; i < levels.length + 2; i++) {
        const more = usdc + usdc / 20n
        events.push(...deal(10_000 * i + 1_100, `A${i}`, appA, [usdc, 'usdc'], [more, 'eth-eth']), ...deal(10_000 * i + 1_200, `B${i}`, appB, [more, 'eth-eth'], [more, 'usdc']))
        usdc = more
      }
      const { own } = await standing(events, byBlock({ usdc: at, 'eth-eth': at }))
      assert.equal(own.usdc, String(P + P / 20n), `USDC at ${levels.join(', ')}`)
    }
  })
  await t.test('I1: the same the other way', async () => {
    // Half of the budget used while USDC stood at 8 RUNE, the rest at 1. Before: usdc 1,300,968 of 1,562,500.
    const prices = byBlock({ usdc: height => [height < 20_000 ? 8n : 1n, 1n], 'eth-eth': height => { const at = height < 20_000 ? 8n : 1n; return Math.floor(height / 10_000) % 2 === 0 ? [4n * at, 5n] : [at, 1n] } })
    const events: FlowEvent[] = [funds(1_000, P, 'usdc')]
    let usdc = P
    for (let i = 0; i < 2; i++) {
      const eth = (usdc * 5n) / 4n
      events.push(puts(20_000 * i + 1_100, `A${i}`, usdc, 'usdc', fin), takes(20_000 * i + 10_100, `C${i}`, eth, 'eth-eth', fin, claim), ...deal(20_000 * i + 10_200, `D${i}`, finB, [eth, 'eth-eth'], [eth, 'usdc']))
      usdc = eth
    }
    assert.deepEqual(await standing(events, prices), all(events))
  })
})

// --- round 7 (docs/ownfunds-made-units.md 1.14): a sale of made units read as a loan, the budgets after the principal left for other coins ---
/** A payout of several coins in one message. */
const paysAll = (height: number, tx: string, coins: Array<[bigint, string]>, product: string, extra: typeof act | typeof mint = act): FlowTransfer =>
  ({ ...takes(height, tx, ...coins[0], product, extra), coins: coins.map(([amount, denom]) => ({ denom, amount })) })
const shieldsAt = (height: number, amount: bigint, denom: string) => atHeight(shields(amount, denom), height)
/** What the Reserve took as own of each coin over all shields of `events`, read at their last block. */
const reserveTook = async (events: FlowEvent[], options: OwnFundsOptions): Promise<Record<string, bigint>> => {
  const reading = await readAt(events, { ...options, returnDebits: true })
  const took: Record<string, bigint> = {}
  for (const debit of reading.reserveDebits ?? []) took[debit.denom] = (took[debit.denom] ?? 0n) + debit.fromOwn
  return took
}

test('OWNFUNDS-MADE-UNITS ROUND 7 G (ownFunds.ts:1505, :2427): made units sold where no pair is, read as a loan, take nothing of the free units and the deposits paid in there later', async t => {
  const sold = (N: bigint, at: string, coin = 'rune') => [...deal(1_000, 'B', fin, [N, 'rune'], [N, 'x/thin']), ...deal(2_000, 'S', at, [N, 'x/thin'], [N, coin])]
  await t.test('an AMM pool: RUNE and free units added as liquidity after the sale and taken out, at once or in halves (S5c, S5e)', async () => {
    // Before: rune 1,500 of 2,000 own (1,750 in halves) and the x/thin unattested; the 500 x/thin shielded brought in nothing own.
    const added = [funds(100, 2_000n), funds(101, 500n, 'x/thin'), ...sold(1_000n, bow), puts(3_000, 'L', 500n, 'rune', bow), puts(3_000, 'L', 500n, 'x/thin', bow),
      paysAll(3_000, 'L', [[1_000n, 'x/lp']], bow, mint)]
    const out = [...added, puts(4_000, 'W', 1_000n, 'x/lp', bow), paysAll(4_000, 'W', [[500n, 'rune'], [500n, 'x/thin']], bow)]
    assert.deepEqual(await standing(out, PAR), all(out), 'taken out')
    assert.equal((await reserveTook([...out, shieldsAt(5_000, 500n, 'x/thin')], PAR))['x/thin'], 500n, 'the free units shielded')
    const halves = [...added, puts(4_000, 'W', 500n, 'x/lp', bow), paysAll(4_000, 'W', [[250n, 'rune'], [250n, 'x/thin']], bow),
      puts(4_100, 'V', 500n, 'x/lp', bow), paysAll(4_100, 'V', [[250n, 'rune'], [250n, 'x/thin']], bow)]
    assert.deepEqual(await standing(halves, PAR), all(halves), 'in halves')
  })
  await t.test('a lending app: free units lent and RUNE deposited after the sale, taken out in either order, at any size (S4)', async () => {
    // Before, the units taken out first: rune 1,000 of 2,000 own (100,004 of 200,000 at 100,000), or the units back unattested; RUNE first was right.
    for (const [N, lent, got] of [[1_000n, 1_000n, 1n], [1_000n, 1_000n, 1_000n], [100_000n, 100_000n, 100_000n], [1_000n, 10n, 10n]]) for (const first of ['x/thin', 'rune']) {
      const paid = [funds(100, 2n * N), funds(101, lent, 'x/thin'), ...sold(N, appA), puts(3_000, 'L', lent, 'x/thin', appA), puts(3_100, 'D', N, 'rune', appA)]
      const back = [takes(4_000, 'W', got, 'x/thin', appA), takes(4_000, 'V', N, 'rune', appA)]
      const events = [...paid, ...(first === 'x/thin' ? back : back.reverse()).map((event, index) => atHeight(event, 4_000 + 100 * index))]
      const name = `${N}, ${lent} lent and ${got} back, ${first} first`
      assert.deepEqual(await standing(events, PAR), all(events), name)
      assert.equal((await reserveTook([...events, shieldsAt(5_000, got, 'x/thin')], PAR))['x/thin'], got, `${name}: shielded`)
    }
  })
  await t.test('the deposit in a message of its own, or of another coin (S5f, S5g)', async () => {
    // Before: rune 1,575 of 2,000 and usdc 2,575 of 3,000 own, the x/thin unattested.
    const apart = [funds(100, 2_000n), funds(101, 500n, 'x/thin'), ...sold(1_000n, bow), puts(3_000, 'L', 500n, 'x/thin', bow), puts(3_100, 'D', 2_000n, 'rune', bow),
      takes(4_000, 'W', 500n, 'x/thin', bow), takes(4_100, 'V', 2_000n, 'rune', bow)]
    assert.deepEqual(await standing(apart, PAR), all(apart), 'RUNE apart')
    const usdc = [funds(100, 1_000n), funds(101, 500n, 'x/thin'), funds(102, 2_000n, 'usdc'), ...sold(1_000n, bow, 'usdc'), puts(3_000, 'L', 500n, 'x/thin', bow),
      puts(3_100, 'D', 2_000n, 'usdc', bow), takes(4_000, 'W', 500n, 'x/thin', bow), takes(4_100, 'V', 2_000n, 'usdc', bow)]
    assert.deepEqual(await standing(usdc, PAR), all(usdc), 'USDC')
  })
  await t.test('I2: a stranger\'s coins paid in there are no repay (passes before and after)', async () => {
    const N = 1_000n
    const worth = (own: Record<string, string>) => Object.values(own).reduce((sum, units) => sum + BigInt(units), 0n)
    const cases: Record<string, FlowEvent[]> = {
      'a stranger\'s RUNE deposited, the units paid out': [funds(100, N), ...sold(N, appA), atHeight(outside(N), 2_500), puts(3_000, 'L', N, 'rune', appA), takes(4_000, 'W', N, 'x/thin', appA)],
      'the proceeds spent, a stranger\'s RUNE deposited, both back': [funds(100, N), ...sold(N, appA), on(2_200, 'Q', spendPublicly(N, 'rune')), atHeight(outside(N), 2_500),
        puts(3_000, 'L', N, 'rune', appA), takes(4_000, 'W', N, 'x/thin', appA), takes(4_100, 'V', N, 'rune', appA)],
      'a stranger\'s x/thin lent beside an own deposit': [funds(100, N), ...sold(N, appA), atHeight(outside(N, 'x/thin'), 2_500), puts(3_000, 'L', N, 'x/thin', appA),
        puts(3_100, 'D', N, 'rune', appA), takes(4_000, 'W', N, 'x/thin', appA), takes(4_100, 'V', N, 'rune', appA)],
      'ten times as much of a stranger\'s RUNE': [funds(100, N), ...sold(N, appA), atHeight(outside(10n * N), 2_500), puts(3_000, 'L', 10n * N, 'rune', appA),
        takes(4_000, 'W', N, 'x/thin', appA), takes(4_100, 'V', 10n * N, 'rune', appA)],
      'a stranger\'s RUNE into the pool beside own free units': [funds(100, N), funds(101, 500n, 'x/thin'), ...sold(N, bow), on(2_200, 'Q', spendPublicly(N, 'rune')),
        atHeight(outside(500n), 2_500), puts(3_000, 'L', 500n, 'rune', bow), puts(3_000, 'L', 500n, 'x/thin', bow), paysAll(3_000, 'L', [[N, 'x/lp']], bow, mint),
        puts(4_000, 'W', N, 'x/lp', bow), paysAll(4_000, 'W', [[500n, 'rune'], [500n, 'x/thin']], bow)],
    }
    const funded: Record<string, bigint> = { 'a stranger\'s RUNE into the pool beside own free units': N + 500n }
    for (const [name, events] of Object.entries(cases)) assert.ok(worth((await standing(events, PAR)).own) <= (funded[name] ?? N), name)
  })
})

/** Twelve FIN pairs of their own (each epoch's two). */
const ownPairs = Array.from({ length: 12 }, (_, index) => thor(60 + index, 32))
const pricedBy = (table: Record<string, (height: number) => [bigint, bigint]>, recorded: boolean): OwnFundsOptions => ({ prices: {
  async runePrice(denom, height) {
    const price = denom === 'rune' ? [1n, 1n] as const : table[denom]?.(height)
    return price ? { num: price[0], den: price[1] } : undefined
  },
  async noMarket(denom, height) { return denom !== 'rune' && table[denom]?.(height) === undefined },
  async finPair(contract) { return ownPairs.includes(contract) },
  ...(recorded ? { recorded: () => true } : {}),
} })
/**
 * The principal cycled through the Reserve into other coins (1.14 P). Each epoch k the Reserve funds P of c_k (1 RUNE each); `rounds` rounds at
 * two FIN pairs of the epoch each lift 25 % (s_k at 4/5 c_k in the placement's hour, at 1 in the claim's: the ratchet of 1.11 R); all c_k is
 * shielded, and c_k stands at `fall` after (`rise`: each later c_k from its funding to its shield, s_k swinging about it; `first`: c_0 so).
 * `dust`: before each later epoch's rounds, that many units of s_0 bought and sent away one by one in distinct hours (to the Reserve, or
 * `publicly`). `size`: what the Reserve funds of each later c_k (P by default); `rounds` may name each epoch's.
 */
const cycles = (P: bigint, epochs: number, opts: { rounds?: number | number[]; fall?: [bigint, bigint]; rise?: [bigint, bigint]; first?: [bigint, bigint]; size?: bigint; dust?: number; publicly?: boolean } = {}) => {
  const [fall, dust] = [opts.fall ?? [1n, 1n] as [bigint, bigint], opts.dust ?? 0]
  const events: FlowEvent[] = []
  const table: Record<string, (height: number) => [bigint, bigint]> = {}
  const hour = (height: number) => Math.floor(height / 600) % 2 === 0
  let [h, lifts] = [1_200, 0n]
  for (let k = 0; k < epochs; k++) {
    const [c, s, funded] = [`c${k}`, `s${k}`, h]
    const rise: [bigint, bigint] = k > 0 ? opts.rise ?? [1n, 1n] : opts.first ?? [1n, 1n]
    const rounds = Array.isArray(opts.rounds) ? opts.rounds[k] : opts.rounds ?? 6
    const size = k > 0 ? opts.size ?? P : P
    events.push(funds(h, size, c))
    let held = size
    h = Math.ceil((h + 100) / 1_200) * 1_200
    if (k > 0 && dust > 0) {
      events.push(...deal(h + 10, `Z${k}`, ownPairs[11], [BigInt(dust), c], [BigInt(dust), 's0']))
      held -= BigInt(dust)
      for (let d = 0; d < dust; d++) events.push(opts.publicly ? on(h + 600 * (d + 1) + 10, `Q${k}.${d}`, spendPublicly(1n, 's0')) : shieldsAt(h + 600 * (d + 1) + 10, 1n, 's0'))
      h = Math.ceil((h + 600 * (dust + 2)) / 1_200) * 1_200
    }
    const first = h
    for (let j = 0; j < rounds; j++, h += 1_200) {
      const x = (held / 4n) * 4n
      const y = (x * 5n) / 4n
      events.push(puts(h + 50, `E${k}.${j}`, x, c, ownPairs[2 * k]), takes(h + 650, `F${k}.${j}`, y, s, ownPairs[2 * k], claim), ...deal(h + 700, `G${k}.${j}`, ownPairs[2 * k + 1], [y, s], [y, c]))
      held += y - x
    }
    const end = h + 100
    events.push(shieldsAt(end, held, c))
    lifts += held - size + (k > 0 ? BigInt(dust) : 0n)
    table[c] = height => (height < funded + 600 ? [1n, 1n] : height <= end + 300 ? rise : fall)
    table[s] = height => (height >= first && height <= end ? (hour(height) ? [4n * rise[0], 5n * rise[1]] : rise) : [1n, 1n])
    h = end + 1_200
  }
  return { events, table, last: h, lifts }
}
/** What the Reserve took as own over all shields but the dust, each at its coin's price at the shield. */
const tookValue = async (events: FlowEvent[], table: Record<string, (height: number) => [bigint, bigint]>, recorded: boolean) => {
  const reading = await readAt(events, { ...pricedBy(table, recorded), returnDebits: true })
  let value = 0n
  for (const debit of reading.reserveDebits ?? []) {
    if (debit.denom === 's0') continue
    const [num, den] = debit.denom === 'rune' ? [1n, 1n] : table[debit.denom](debit.height)
    value += (debit.fromOwn * num) / den
  }
  return value
}
/** The fundings, 200 % of the principal at its most, τ once and the yield allowance on at most 4 P held over the history. */
const liftBound = (fundings: bigint, principal: bigint, last: number) =>
  fundings + 2n * principal + principal / 20n + (4n * principal * YIELD_ALLOWANCE_BPS_PER_YEAR * BigInt(last)) / (BLOCKS_PER_YEAR * 10_000n)

test('OWNFUNDS-MADE-UNITS ROUND 7 P (ownFunds.ts:1211): what a budget gave against a peak whose coins left stays given of what took their place; a part no price names counts what it was given at', async t => {
  const P = 1_000_000n
  await t.test('I2: the lift budget after the principal cycled into another coin and the old one fell', async () => {
    // Before: 5,075,594 / 5,895,630 at two epochs (c_k at 1/2, 1/10 after), 6,588,329 / 8,556,436 at three, 7,844,782 / 11,051,188 at four.
    for (const epochs of [2, 3, 4]) for (const fall of [[1n, 1n], [1n, 2n], [1n, 10n]] as Array<[bigint, bigint]>) {
      const { events, table, last } = cycles(P, epochs, { fall })
      const took = await tookValue(events, table, true)
      assert.ok(took <= liftBound(BigInt(epochs) * P, P, last), `${epochs} epochs, ${fall.join('/')}: ${took}`)
      // I1: every funding and the whole budget come back own.
      assert.ok(took >= BigInt(epochs) * P + 2n * P, `${epochs} epochs, ${fall.join('/')}: ${took}, I1`)
    }
  })
  await t.test('I2: the tolerance the same way', async () => {
    // Each epoch the Reserve funds P of c_k and a contract pays 5 % more of d_k, all shielded; c_k falls to 1/10 after. Before: 2,095,000 and
    // 4,171,950 own at two and four epochs.
    for (const epochs of [1, 2, 4]) for (const fall of [[1n, 1n], [1n, 10n]] as Array<[bigint, bigint]>) {
      const events: FlowEvent[] = []
      const table: Record<string, (height: number) => [bigint, bigint]> = {}
      for (let k = 0, h = 1_200; k < epochs; k++, h += 1_200) {
        const end = h + 200
        events.push(funds(h, P, `c${k}`), ...deal(h + 100, `A${k}`, appA, [P, `c${k}`], [P + P / 20n, `d${k}`]), shieldsAt(end, P + P / 20n, `d${k}`))
        table[`c${k}`] = height => (height <= end + 300 ? [1n, 1n] : fall)
        table[`d${k}`] = still
      }
      const took = Object.values(await reserveTook(events, pricedBy(table, true))).reduce((sum, units) => sum + units, 0n)
      assert.equal(took, BigInt(epochs) * P + P / 20n, `${epochs} epochs, ${fall.join('/')}`)
    }
  })
  await t.test('I2: the principal\'s own lookups spent by dust sent away, so no price names the coin the budget was used in (4.10)', async () => {
    // Default lookups, nothing recorded. Before: 5,589,568 own for 8 units sent to the Reserve or publicly, 5,589,548 for 16.
    for (const [dust, publicly] of [[0, false], [8, false], [8, true], [16, false]] as Array<[number, boolean]>) {
      const { events, table, last } = cycles(P, 2, { rounds: 5, dust, publicly })
      const took = await tookValue(events, table, false)
      assert.ok(took <= liftBound(2n * P, P, last), `${dust} ${publicly ? 'publicly' : 'to the Reserve'}: ${took}`)
      assert.ok(took >= 2n * P + 2n * P - BigInt(dust), `${dust} ${publicly ? 'publicly' : 'to the Reserve'}: ${took}, I1`)
    }
  })
  await t.test('I1: the coin the budget was used in rising after it left takes no more of it (passes before and after)', async () => {
    // Two epochs of two and three rounds (the budget not used up), c_k at 1, 2 and 10 RUNE after its shield: the old peak, and what was given
    // against it, rise together.
    for (const rounds of [2, 3]) for (const fall of [[1n, 1n], [2n, 1n], [10n, 1n]] as Array<[bigint, bigint]>) {
      const { events, table, last, lifts } = cycles(P, 2, { rounds, fall })
      const took = await tookValue(events, table, true)
      assert.ok(lifts < 2n * P && took >= 2n * P + lifts - 16n && took <= liftBound(2n * P, P, last), `${rounds} rounds, ${fall.join('/')}: ${took} of ${2n * P + lifts}`)
    }
  })
  await t.test('I2: every coin rising against RUNE after the principal cycled into another coin reopens nothing of what was given of the one that left (a guard, passes before and after)', async () => {
    // c0's budget used up and c0 shielded; c1 funded at 1.1 P and 2 P; then c0, c1 and s1 at 4 RUNE: of the lift only 200 % of what c1 adds
    // to the principal is left, and of τ 5 % of it. What was given of c0 counts at c0's price now, so a move of RUNE reopens nothing (1.13 P).
    for (const size of [(11n * P) / 10n, 2n * P]) for (const x of [1n, 4n]) {
      const { events, table, last } = cycles(P, 2, { fall: [x, 1n], rise: [x, 1n], size })
      const took = await tookValue(events, table, true)
      const budget = 3n * P + x * (size + 2n * (size - P))
      const slack = P / 20n + (x * (size - P)) / 20n + (4n * x * size * YIELD_ALLOWANCE_BPS_PER_YEAR * BigInt(last)) / (BLOCKS_PER_YEAR * 10_000n)
      assert.ok(took >= budget && took <= budget + slack, `c1 ${size} at ${x}: ${took}, ${budget} to ${budget + slack}`)
    }
  })
  await t.test('I1 and I2: the coin that left rose before its claims and fell back after, and a new principal is worth more than it is now', async () => {
    // c0 at 2 RUNE in its rounds (the budget half used against 2 P), at 1 after; c1 funded at 1.2 P: what was used is that share of c1's
    // budget, the rest of it is left. Before: 6,613,474 own at 3 rounds, where 6,362,484 to 6,468,914 may count (the share reopened).
    for (const rounds of [3, 4]) {
      const used = cycles(P, 1, { first: [2n, 1n], rounds: [rounds] }).lifts
      const size = (12n * P) / 10n
      const { events, table, last } = cycles(P, 2, { first: [2n, 1n], rounds: [rounds, 6], size })
      const took = await tookValue(events, table, true)
      const own = 2n * (P + used) + size + (size * (2n * P - used)) / P - 16n
      const slack = (2n * P) / 20n + (8n * P * YIELD_ALLOWANCE_BPS_PER_YEAR * BigInt(last)) / (BLOCKS_PER_YEAR * 10_000n)
      assert.ok(took >= own && took <= own + slack, `${rounds} rounds: ${took}, ${own} to ${own + slack}`)
    }
  })
  await t.test('I2: a new principal beside part of an old one whose budget was half used: the part still inside counts what was used of it (a guard, passes before and after)', async () => {
    // As in the next test, but c1's claim asks 3 P of lift where 2 P are left: the budget of both is 3 P (the principal 1.5 P), of it 1 P used
    // against c0, half of c0 still inside.
    const table: Record<string, (height: number) => [bigint, bigint]> = {
      c0: still, c1: still, s0: height => (height < 1_800 ? [1n, 2n] : [1n, 1n]), s1: height => (height < 6_600 ? [1n, 4n] : [1n, 1n]),
    }
    const events = [funds(1_200, P, 'c0'), puts(1_250, 'E0', P, 'c0', ownPairs[0]), takes(1_850, 'F0', 2n * P, 's0', ownPairs[0], claim),
      ...deal(1_900, 'G0', ownPairs[1], [2n * P, 's0'], [2n * P, 'c0']), shieldsAt(2_000, P / 2n, 'c0'), funds(6_000, P, 'c1'), puts(6_050, 'E1', P, 'c1', ownPairs[2]),
      takes(6_650, 'F1', 4n * P, 's1', ownPairs[2], claim), ...deal(6_700, 'G1', ownPairs[3], [4n * P, 's1'], [4n * P, 'c1']), shieldsAt(6_800, (3n * P) / 2n, 'c0'),
      shieldsAt(6_810, 4n * P, 'c1')]
    const took = await tookValue(events, table, true)
    const slack = (3n * P) / 40n + (6n * P * YIELD_ALLOWANCE_BPS_PER_YEAR * 6_810n) / (BLOCKS_PER_YEAR * 10_000n)
    assert.ok(took >= 5n * P - 16n && took <= 5n * P + slack, `${took}, ${5n * P - 16n} to ${5n * P + slack}`)
  })
  await t.test('I1: a later peak worth more, and a new principal beside part of the old one (pass before and after)', async () => {
    // c1 rises after its funding: 200 % of the risen principal.
    for (const rise of [[2n, 1n], [10n, 1n]] as Array<[bigint, bigint]>) {
      const { events, table, last } = cycles(P, 2, { rise })
      const principal = (P * rise[0]) / rise[1]
      const took = await tookValue(events, table, true)
      assert.ok(took >= P + 3n * principal && took <= liftBound(P + principal, principal, last), `c1 at ${rise.join('/')}: ${took}`)
    }
    // Half the budget used on c0, half of c0 shielded, P of c1 funded beside the rest: the principal 1.5 P, its budget 3 P, of it 1 P used.
    const table: Record<string, (height: number) => [bigint, bigint]> = {
      c0: still, c1: still, s0: height => (height < 1_800 ? [1n, 2n] : [1n, 1n]), s1: height => (height < 6_600 ? [1n, 3n] : [1n, 1n]),
    }
    const beside = [funds(1_200, P, 'c0'), puts(1_250, 'E0', P, 'c0', ownPairs[0]), takes(1_850, 'F0', 2n * P, 's0', ownPairs[0], claim),
      ...deal(1_900, 'G0', ownPairs[1], [2n * P, 's0'], [2n * P, 'c0']), shieldsAt(2_000, P / 2n, 'c0'), funds(6_000, P, 'c1'), puts(6_050, 'E1', P, 'c1', ownPairs[2]),
      takes(6_650, 'F1', 3n * P, 's1', ownPairs[2], claim)]
    assert.deepEqual(await standing(beside, pricedBy(table, true)), all(beside))
  })
})
