import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import {
  CreditSource, DebitKind, END_BLOCK, FlowEvent, FlowPayout, FlowTransfer, FundingFlow, FundingSource, FundingSourcesUnavailableError,
  PayoutSender,
} from './fundingSources'
import {
  accountFunding as accountFundingPaced, accountFundingSync as accountFunding, ACCOUNTING_YIELD_EVERY, assertDustPolicy, DEFAULT_DUST, DustPolicy, HoldReason, MAX_FUNDING_TARGETS, MAX_SOURCES_PER_CREDIT, selectFundingSources,
  sourceKey, Verdict,
} from './holdBack'

// Haircut accounting on hand-built flows: every attack a sender or the owner could try.

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const W = thor(9, 32)
const S = thor(10, 32)
const T = thor(11, 32)
const proxy = thor(1, 32)
const relayer = thor(2)
const alice = thor(3)
const mallory = thor(4)
const bob = thor(6)
const fin = thor(5, 32)
const calc = thor(7, 32)
const asgard = thor(8)
const adaSender = 'addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x'
const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }

const coins = (value: string) => value.split(',').map(item => {
  const match = /^(\d+)(.+)$/.exec(item)!
  return { denom: match[2], amount: BigInt(match[1]) }
})

/** A flow builder: positions in call order unless a height is given; balances follow from the events. */
const flowOf = (traced: string[], build: (b: Builder) => void, options: { balances?: Record<string, Record<string, bigint>> } = {}): FundingFlow => {
  const builder = new Builder()
  build(builder)
  const balances = new Map<string, Map<string, bigint>>(traced.map(address => [address, new Map()]))
  const bump = (address: string, denom: string, amount: bigint) => {
    const map = balances.get(address)
    if (map) map.set(denom, (map.get(denom) ?? 0n) + amount)
  }
  for (const event of builder.events) {
    for (const coin of event.coins) {
      if (event.kind === 'payout') bump(event.to, coin.denom, coin.amount)
      else {
        if (event.debit) bump(event.from, coin.denom, -coin.amount)
        if (event.credit) bump(event.to, coin.denom, coin.amount)
      }
    }
  }
  for (const map of balances.values()) for (const [denom, amount] of map) if (amount === 0n) map.delete(denom)
  if (options.balances) for (const [address, value] of Object.entries(options.balances)) balances.set(address, new Map(Object.entries(value)))
  const events = [...builder.events].sort((a, b) => a.at.height - b.at.height || a.at.index - b.at.index || a.at.event - b.at.event)
  return {
    subwallet: traced[0], height: builder.height, traced, unfollowed: [], events, balances,
    slack: new Map(traced.map(address => [address, builder.slack.get(address) ?? new Map()])),
  }
}

class Builder {
  events: FlowEvent[] = []
  slack = new Map<string, Map<string, bigint>>()
  height = 100
  private tx = 0
  private at(height?: number): { height: number; index: number; event: number } {
    this.height = Math.max(this.height, (height ?? this.height) + 1)
    return { height: height ?? this.height, index: this.tx++, event: 0 }
  }
  private transfer(from: string, to: string, value: string, debit: DebitKind | undefined, credit: CreditSource | undefined,
    options: { height?: number; tx?: string; scope?: string; product?: string; event?: number } = {}): FlowTransfer {
    const at = this.at(options.height)
    const event: FlowTransfer = {
      kind: 'transfer', at: { ...at, event: options.event ?? 0 }, tx: options.tx ?? `TX${at.index}`, scope: options.scope ?? '0', from, to,
      coins: coins(value),
      ...(debit ? { debit: { kind: debit, ...(options.product ? { product: options.product } : {}) } } : {}),
      ...(credit ? { credit } : {}),
    }
    this.events.push(event)
    return event
  }
  /** An external account (or contract) pays `to`; `signers` made it pay. */
  receive(to: string, from: string, value: string, options: { height?: number; signers?: string[]; via?: string[]; product?: string; tx?: string; scope?: string; chain?: string } = {}) {
    const sources: FundingSource[] = [{ address: from, chain: options.chain ?? 'THOR' }, ...(options.signers ?? []).map(address => ({ address, chain: 'THOR' }))]
    return this.transfer(from, to, value, undefined, { kind: 'external', sources, via: options.via ?? [], ...(options.product ? { product: options.product } : {}) }, options)
  }
  reserve(to: string, value: string, height?: number) {
    return this.transfer(proxy, to, value, undefined, { kind: 'reserve' }, { height })
  }
  move(from: string, to: string, value: string, options: { height?: number } = {}) {
    return this.transfer(from, to, value, 'move', { kind: 'move' }, options)
  }
  fromUnfollowed(to: string, from: string, value: string, height?: number) {
    return this.transfer(from, to, value, undefined, { kind: 'unfollowed', subwallet: from }, { height })
  }
  pay(from: string, to: string, value: string, height?: number) {
    return this.transfer(from, to, value, 'public', undefined, { height })
  }
  shield(from: string, value: string, height?: number) {
    return this.transfer(from, proxy, value, 'reserve', undefined, { height })
  }
  toSubwallet(from: string, to: string, value: string, height?: number) {
    return this.transfer(from, to, value, 'subwallet', undefined, { height })
  }
  deposit(from: string, value: string, options: { height?: number; tx?: string; scope?: string } = {}) {
    return this.transfer(from, asgard, value, 'thorchain', undefined, options)
  }
  execute(from: string, contract: string, value: string, options: { height?: number; tx?: string; scope?: string } = {}) {
    return this.transfer(from, contract, value, 'contract', undefined, { ...options, product: contract })
  }
  payout(to: string, senders: PayoutSender[], value: string, height?: number) {
    const at = this.at(height)
    const event: FlowPayout = { kind: 'payout', at: { height: at.height, index: END_BLOCK, event: at.index }, id: `P${at.index}`, to, coins: coins(value), senders }
    this.events.push(event)
    return event
  }
}

const verdicts = (map: Record<string, Verdict> = {}) => (source: FundingSource): Verdict | undefined => {
  const byChain = map[sourceKey(source)]
  if (byChain) return byChain
  return map[source.address] ?? 'clean'
}
const account = (flow: FundingFlow, map: Record<string, Verdict> = {}, dust: DustPolicy = DEFAULT_DUST) =>
  accountFunding(flow, verdicts(map), dust)
const hold = (flow: FundingFlow, denom: string, map: Record<string, Verdict> = {}, dust?: DustPolicy) => {
  const coin = account(flow, map, dust).coins.get(denom)
  return coin ? { balance: coin.balance, shieldable: coin.shieldable, reasons: Object.fromEntries(coin.reasons) } : undefined
}
const reasons = (entries: Array<[HoldReason, bigint]>) => Object.fromEntries(entries)

test('flagged dust never blocks a shield: only the flagged amount is held back, however small', () => {
  const flow = flowOf([W], b => {
    b.reserve(W, '100000000rune')
    b.receive(W, mallory, '1rune')
  })
  assert.deepEqual(hold(flow, 'rune', { [mallory]: 'flagged' }), {
    balance: 100_000_001n, shieldable: 100_000_000n, reasons: reasons([['flagged_source', 1n]]),
  })
  // Flagged credits are never dust, whatever the dust settings.
  assert.deepEqual(hold(flow, 'rune', { [mallory]: 'flagged' }, { maxCredit: 1_000_000n, maxPerWindow: 1_000_000n, windowBlocks: 100 })!.reasons,
    reasons([['flagged_source', 1n]]))
  // A flagged signer taints what it made an account pay, too.
  const signed = flowOf([W], b => { b.reserve(W, '500rune'); b.receive(W, alice, '70rune', { signers: [mallory] }) })
  assert.deepEqual(hold(signed, 'rune', { [mallory]: 'flagged' })!.reasons, reasons([['flagged_source', 70n]]))
  assert.deepEqual(hold(signed, 'rune')!.reasons, {})
})

test('one swap from a chain Ozone cannot screen (ADA, DOT, SUI, TAO) holds back that swap only; dust of it is ignored', () => {
  const ada = (value: string) => flowOf([W], b => {
    b.reserve(W, '1000000rune')
    b.payout(W, [{ kind: 'external', address: adaSender, chains: ['ADA'] }], value)
  })
  const unscreenable = { [`ADA:${adaSender}`]: 'unscreenable' as Verdict }
  assert.deepEqual(hold(ada('50000rune'), 'rune', unscreenable), {
    balance: 1_050_000n, shieldable: 1_000_000n, reasons: reasons([['unscreenable_source', 50_000n]]),
  })
  // At most 1,000 base units is dust: ignored, within the window's allowance.
  assert.deepEqual(hold(ada('1000rune'), 'rune', unscreenable), { balance: 1_001_000n, shieldable: 1_001_000n, reasons: {} })
  assert.deepEqual(hold(ada('1001rune'), 'rune', unscreenable)!.reasons, reasons([['unscreenable_source', 1_001n]]))
  // A payout that names nobody (module accounts only: preferred-asset swaps, review H1) likewise.
  const nobody = flowOf([W], b => { b.reserve(W, '10rune'); b.payout(W, [{ kind: 'unattributed' }], '900000tcy') })
  assert.deepEqual(hold(nobody, 'tcy'), { balance: 900_000n, shieldable: 0n, reasons: reasons([['unattributed_source', 900_000n]]) })
  assert.deepEqual(hold(nobody, 'rune'), { balance: 10n, shieldable: 10n, reasons: {} })
})

test('splitting: unattributable dust is ignored up to the window allowance, then counted; flagged splits are all counted', () => {
  // 30 unscreenable credits of 1,000 in one window (heights 101..130): 10,000 ignored, 20,000 held back.
  const split = flowOf([W], b => {
    b.reserve(W, '5000rune')
    for (let index = 0; index < 30; index++) b.payout(W, [{ kind: 'external', address: adaSender, chains: ['ADA'] }], '1000rune')
  })
  assert.deepEqual(hold(split, 'rune', { [`ADA:${adaSender}`]: 'unscreenable' }), {
    balance: 35_000n, shieldable: 15_000n, reasons: reasons([['unscreenable_source', 20_000n]]),
  })
  // The allowance is per window of 14,400 blocks: the next window allows another 10,000.
  const spread = flowOf([W], b => {
    for (let index = 0; index < 20; index++) b.payout(W, [{ kind: 'external', address: adaSender, chains: ['ADA'] }], '1000rune', 100 + index * 1_000)
  })
  // Heights 100..14,100 lie in window 0 (15 credits), 15,100..19,100 in window 1 (5 credits).
  assert.deepEqual(hold(spread, 'rune', { [`ADA:${adaSender}`]: 'unscreenable' })!.reasons, reasons([['unscreenable_source', 5_000n]]))
  // Per denomination: dust of another coin does not use this coin's allowance.
  const twoCoins = flowOf([W], b => {
    for (let index = 0; index < 10; index++) b.payout(W, [{ kind: 'unattributed' }], '1000tcy')
    for (let index = 0; index < 10; index++) b.payout(W, [{ kind: 'unattributed' }], '1000rune')
  })
  assert.deepEqual([hold(twoCoins, 'tcy')!.shieldable, hold(twoCoins, 'rune')!.shieldable], [10_000n, 10_000n])
  // Flagged value split into single base units: every unit held back.
  const flagged = flowOf([W], b => {
    b.reserve(W, '10rune')
    for (let index = 0; index < 50; index++) b.receive(W, mallory, '1rune')
  })
  assert.deepEqual(hold(flagged, 'rune', { [mallory]: 'flagged' }), { balance: 60n, shieldable: 10n, reasons: reasons([['flagged_source', 50n]]) })
  assert.throws(() => assertDustPolicy({ maxCredit: 10n, maxPerWindow: 5n, windowBlocks: 14_400 }), /dust/)
  assert.throws(() => assertDustPolicy({ maxCredit: 1n, maxPerWindow: 5n, windowBlocks: 10 }), /dust/)
})

test('ordering: debits use clean value first, so no order of credits and debits frees held-back value', () => {
  const orders: Array<[string, (b: Builder) => void]> = [
    ['flagged first', b => { b.receive(W, mallory, '100rune'); b.reserve(W, '100rune'); b.execute(W, fin, '100rune') }],
    ['clean first', b => { b.reserve(W, '100rune'); b.receive(W, mallory, '100rune'); b.execute(W, fin, '100rune') }],
    ['spent before the flag arrives', b => { b.reserve(W, '100rune'); b.execute(W, fin, '100rune'); b.receive(W, mallory, '100rune') }],
    ['many small spends', b => { b.receive(W, mallory, '100rune'); b.reserve(W, '100rune'); for (let index = 0; index < 10; index++) b.execute(W, fin, '10rune') }],
    ['shield then spend', b => { b.receive(W, mallory, '100rune'); b.reserve(W, '200rune'); b.shield(W, '100rune'); b.toSubwallet(W, T, '100rune') }],
  ]
  for (const [label, build] of orders) {
    const flow = flowOf([W], build)
    const coin = hold(flow, 'rune', { [mallory]: 'flagged' })!
    assert.equal(coin.shieldable, 0n, label)
    assert.deepEqual(coin.reasons, reasons([['flagged_source', 100n]]), label)
  }
  // Spending more than the clean part takes held-back value with it: the product is tainted (below).
  const dipped = flowOf([W], b => { b.receive(W, mallory, '100rune'); b.reserve(W, '100rune'); b.execute(W, fin, '150rune') })
  assert.deepEqual(hold(dipped, 'rune', { [mallory]: 'flagged' }), { balance: 50n, shieldable: 0n, reasons: reasons([['flagged_source', 50n]]) })
})

test('public payments use held-back value first: the victim can spend it publicly and shield the rest', () => {
  const flow = flowOf([W], b => {
    b.reserve(W, '1000rune')
    b.receive(W, mallory, '300rune')
    b.pay(W, bob, '200rune')
  })
  assert.deepEqual(hold(flow, 'rune', { [mallory]: 'flagged' }), { balance: 1_100n, shieldable: 1_000n, reasons: reasons([['flagged_source', 100n]]) })
  const all = flowOf([W], b => { b.reserve(W, '1000rune'); b.receive(W, mallory, '300rune'); b.pay(W, bob, '300rune') })
  assert.deepEqual(hold(all, 'rune', { [mallory]: 'flagged' }), { balance: 1_000n, shieldable: 1_000n, reasons: {} })
  // Paying out more than was held back uses clean value for the rest.
  const more = flowOf([W], b => { b.reserve(W, '1000rune'); b.receive(W, mallory, '300rune'); b.pay(W, bob, '500rune') })
  assert.deepEqual(hold(more, 'rune', { [mallory]: 'flagged' }), { balance: 800n, shieldable: 800n, reasons: {} })
})

test('moving between the owner\'s sub-wallets: held-back value moves with the value (never multiplied, never lost)', () => {
  const held = (flow: FundingFlow, address: string) => {
    const result = accountFunding({ ...flow, subwallet: address, traced: [address, ...flow.traced.filter(item => item !== address)] },
      verdicts({ [mallory]: 'flagged' }), NO_DUST)
    return result.coins.get('rune')?.heldBack ?? 0n
  }
  // W holds 100 clean and 100 flagged; a move within the clean part leaves the flagged part in W.
  const within = flowOf([W, S], b => { b.reserve(W, '100rune'); b.receive(W, mallory, '100rune'); b.move(W, S, '100rune') })
  assert.deepEqual([held(within, W), held(within, S)], [100n, 0n])
  // A move beyond it takes the flagged value along: held back in S instead.
  const beyond = flowOf([W, S], b => { b.reserve(W, '100rune'); b.receive(W, mallory, '100rune'); b.move(W, S, '150rune') })
  assert.deepEqual([held(beyond, W), held(beyond, S)], [50n, 50n])
  // Split across several sub-wallets and back and forth (cycles): the total stays 100.
  const cycle = flowOf([W, S, T], b => {
    b.reserve(W, '100rune'); b.receive(W, mallory, '100rune')
    b.move(W, S, '200rune'); b.move(S, T, '120rune'); b.move(T, W, '70rune'); b.move(S, W, '80rune'); b.move(W, T, '150rune')
  })
  const totals = [held(cycle, W), held(cycle, S), held(cycle, T)]
  assert.equal(totals.reduce((sum, value) => sum + value, 0n), 100n)
  for (const address of [W, S, T]) {
    const result = accountFunding({ ...cycle, subwallet: address }, verdicts({ [mallory]: 'flagged' }), NO_DUST)
    const coin = result.coins.get('rune')
    if (coin) assert.equal(coin.shieldable + coin.heldBack, coin.balance)
  }
  // The reason moves along: S's held-back part is still a flagged source.
  const moved = accountFunding({ ...beyond, subwallet: S, traced: [S, W] }, verdicts({ [mallory]: 'flagged' }), NO_DUST)
  assert.deepEqual(Object.fromEntries(moved.coins.get('rune')!.reasons), reasons([['flagged_source', 50n]]))
  // From a sub-wallet this reading did not trace: held back (dust-eligible).
  const unfollowed = flowOf([W], b => { b.reserve(W, '10rune'); b.fromUnfollowed(W, T, '5000rune') })
  assert.deepEqual(hold(unfollowed, 'rune')!.reasons, reasons([['unfollowed_subwallet', 5_000n]]))
})

test('converting held-back value (a swap, an order, a product) cannot make it shieldable', () => {
  const flagged = { [mallory]: 'flagged' as Verdict }
  // W swaps more RUNE than its clean part through THORChain: half of what it swapped was held back,
  // so half of the output is, and half of every later THORChain payout to W (the largest share
  // stays: a later clean swap does not dilute it).
  const swap = flowOf([W], b => {
    b.reserve(W, '100rune'); b.receive(W, mallory, '100rune')
    b.deposit(W, '200rune')
    b.payout(W, [{ kind: 'own' }], '5000btc-btc')
    b.reserve(W, '100rune')
    b.deposit(W, '50rune')
    b.payout(W, [{ kind: 'own' }], '1000btc-btc')
  })
  assert.deepEqual(hold(swap, 'btc-btc', flagged), { balance: 6_000n, shieldable: 3_000n, reasons: reasons([['converted_held_back', 3_000n]]) })
  assert.deepEqual(hold(swap, 'rune', flagged), { balance: 50n, shieldable: 50n, reasons: {} })
  // All of it held back: all of the output. Diluting with clean value holds back less of more.
  const whole = flowOf([W], b => { b.receive(W, mallory, '100rune'); b.deposit(W, '100rune'); b.payout(W, [{ kind: 'own' }], '5000btc-btc') })
  assert.deepEqual(hold(whole, 'btc-btc', flagged)!.reasons, reasons([['converted_held_back', 5_000n]]))
  const diluted = flowOf([W], b => {
    b.reserve(W, '9900rune'); b.receive(W, mallory, '100rune'); b.deposit(W, '10000rune'); b.payout(W, [{ kind: 'own' }], '500000btc-btc')
  })
  assert.deepEqual(hold(diluted, 'btc-btc', flagged)!.reasons, reasons([['converted_held_back', 5_000n]]))
  // Rounded up: a single base unit of held-back value in a conversion holds back at least one unit.
  const unit = flowOf([W], b => {
    b.reserve(W, '999999rune'); b.receive(W, mallory, '1rune'); b.deposit(W, '1000000rune'); b.payout(W, [{ kind: 'own' }], '3btc-btc')
  })
  assert.deepEqual(hold(unit, 'btc-btc', flagged)!.reasons, reasons([['converted_held_back', 1n]]))
  // A swap within the clean part: the output is W's own clean value.
  const clean = flowOf([W], b => {
    b.reserve(W, '100rune'); b.receive(W, mallory, '100rune')
    b.deposit(W, '100rune')
    b.payout(W, [{ kind: 'own' }], '5000btc-btc')
  })
  assert.deepEqual(hold(clean, 'btc-btc', flagged)!.shieldable, 5_000n)
  assert.deepEqual(hold(clean, 'rune', flagged), { balance: 100n, shieldable: 0n, reasons: reasons([['flagged_source', 100n]]) })
  // A contract (FIN) that took a third held-back value: a third of what it pays back in the same
  // message and later (an order's fills) is held back, and of what any other product pays (value
  // parked in one can be paid back by another); each credit rounded up (40 → 14, 30 → 10, 9 → 3).
  const market = flowOf([W], b => {
    b.reserve(W, '100rune'); b.receive(W, mallory, '100rune')
    b.execute(W, fin, '150rune', { tx: 'SWAP', scope: '0' })
    b.receive(W, fin, '40usdc', { tx: 'SWAP', scope: '0', signers: [relayer], product: fin })
    b.receive(W, fin, '30usdc', { signers: [relayer], product: fin })
    b.receive(W, calc, '9usdc', { signers: [relayer], product: calc })
    // Accounts outside (not products) are screened as ever.
    b.receive(W, alice, '5usdc')
  })
  assert.deepEqual(hold(market, 'usdc', flagged), { balance: 84n, shieldable: 57n, reasons: reasons([['converted_held_back', 27n]]) })
  // A product paying through THORChain (a swap the contract makes for W) is a product paying.
  const product = (address: string): PayoutSender => ({ kind: 'external', address, chains: ['THOR'], product: true })
  const routed = flowOf([W], b => {
    b.reserve(W, '100rune'); b.receive(W, mallory, '100rune')
    b.execute(W, calc, '150rune')
    b.payout(W, [product(calc)], '700btc-btc')
    b.payout(W, [{ kind: 'external', address: alice, chains: ['BTC'] }], '5btc-btc')
  })
  assert.deepEqual(hold(routed, 'btc-btc', flagged), { balance: 705n, shieldable: 471n, reasons: reasons([['converted_held_back', 234n]]) })
  // The converted share and the credit's own reason add up: a product's payment from an address
  // Ozone cannot screen holds back the share as converted and the rest as unscreenable.
  const mixed = flowOf([W], b => {
    b.reserve(W, '100rune'); b.receive(W, mallory, '100rune')
    b.execute(W, calc, '200rune')
    b.receive(W, calc, '90000usdc', { signers: [thor(71)], product: calc })
  })
  assert.deepEqual(hold(mixed, 'usdc', { ...flagged, [thor(71)]: 'unscreenable' })!.reasons,
    reasons([['converted_held_back', 45_000n], ['unscreenable_source', 45_000n]]))
  // A flagged product (or signer) holds back all of it, whatever the share.
  assert.deepEqual(hold(mixed, 'usdc', { ...flagged, [calc]: 'flagged' })!.reasons, reasons([['flagged_source', 90_000n]]))
  // A sub-wallet that never converted held-back value keeps its product proceeds.
  const honest = flowOf([W], b => {
    b.reserve(W, '100rune'); b.receive(W, mallory, '100rune')
    b.execute(W, fin, '100rune')
    b.receive(W, fin, '40usdc', { signers: [relayer], product: fin })
    b.execute(W, calc, '0rune')
    b.receive(W, calc, '9usdc', { signers: [relayer], product: calc })
    b.payout(W, [product(calc)], '700btc-btc')
  })
  assert.deepEqual(hold(honest, 'usdc', flagged), { balance: 49n, shieldable: 49n, reasons: {} })
  assert.deepEqual(hold(honest, 'btc-btc', flagged), { balance: 700n, shieldable: 700n, reasons: {} })
  // Through another sub-wallet: S converts held-back value (half of what it spent) in a message in
  // which the product pays W: S's share of it is held back.
  const through = flowOf([W, S], b => {
    b.reserve(S, '100rune'); b.receive(S, mallory, '100rune')
    b.execute(S, fin, '200rune', { tx: 'OTC', scope: '0' })
    b.receive(W, fin, '80usdc', { tx: 'OTC', scope: '0', signers: [relayer], via: [S], product: fin })
  })
  assert.deepEqual(hold(through, 'usdc', flagged)!.reasons, reasons([['converted_held_back', 40n]]))
  // S's THORChain swap paying W, after S converted held-back value into THORChain.
  const swapTo = flowOf([W, S], b => {
    b.reserve(S, '100rune'); b.receive(S, mallory, '100rune')
    b.deposit(S, '200rune')
    b.payout(W, [{ kind: 'subwallet', address: S }], '7000btc-btc')
  })
  assert.deepEqual(hold(swapTo, 'btc-btc', flagged)!.reasons, reasons([['converted_held_back', 3_500n]]))
  const untainted = flowOf([W, S], b => { b.reserve(S, '100rune'); b.deposit(S, '100rune'); b.payout(W, [{ kind: 'subwallet', address: S }], '7000btc-btc') })
  assert.deepEqual(hold(untainted, 'btc-btc')!.shieldable, 7_000n)
  // An untraced sub-wallet's swap paying W: held back (it could not be traced).
  const unknown = flowOf([W], b => { b.payout(W, [{ kind: 'subwallet', address: T }], '7000btc-btc') })
  assert.deepEqual(hold(unknown, 'btc-btc')!.reasons, reasons([['unfollowed_subwallet', 7_000n]]))
})

test('product proceeds are attributed to the product, not its counterparties (decision 2)', () => {
  // W's FIN resting order is filled by a flagged account; FIN pays W when W withdraws (W's own
  // relayed call): the credit names FIN and the relayer, the taker is nowhere in it.
  const flow = flowOf([W], b => {
    b.reserve(W, '1000rune')
    b.execute(W, fin, '1000rune', { tx: 'PLACE' })
    b.receive(W, fin, '950usdc', { tx: 'WITHDRAW', signers: [relayer], product: fin })
  })
  assert.deepEqual(hold(flow, 'usdc', { [mallory]: 'flagged' }), { balance: 950n, shieldable: 950n, reasons: {} })
  // Only the product itself or whoever made it pay can taint the proceeds.
  assert.deepEqual(hold(flow, 'usdc', { [fin]: 'flagged' })!.reasons, reasons([['flagged_source', 950n]]))
  assert.deepEqual(hold(flow, 'usdc', { [relayer]: 'flagged' })!.reasons, reasons([['flagged_source', 950n]]))
  // The accepted consequence: value changes hands inside a product, also between two sub-wallets of
  // one owner. S's order takes flagged value (half of it); W fills it and withdraws: W's proceeds
  // are W's, S's held-back value stays accounted in S (half of its later product proceeds).
  const selfTrade = flowOf([W, S], b => {
    b.reserve(S, '100rune'); b.receive(S, mallory, '100rune')
    b.execute(S, fin, '200rune', { tx: 'S-ORDER' })
    b.reserve(W, '500usdc')
    b.execute(W, fin, '500usdc', { tx: 'W-FILL' })
    b.receive(W, fin, '200rune', { tx: 'W-WITHDRAW', signers: [relayer], product: fin })
    b.receive(S, fin, '500usdc', { tx: 'S-WITHDRAW', signers: [relayer], product: fin })
  })
  assert.deepEqual(hold(selfTrade, 'rune', { [mallory]: 'flagged' }), { balance: 200n, shieldable: 200n, reasons: {} })
  const seller = accountFunding({ ...selfTrade, subwallet: S, traced: [S, W] }, verdicts({ [mallory]: 'flagged' }), NO_DUST)
  assert.deepEqual(Object.fromEntries(seller.coins.get('usdc')!.reasons), reasons([['converted_held_back', 250n]]))
})

test('verdicts are applied at every reading: a source flagged since holds back what it paid, however old', () => {
  const flow = flowOf([W], b => { b.receive(W, alice, '7000rune', { height: 10 }); b.reserve(W, '3000rune', 20) })
  assert.deepEqual(hold(flow, 'rune'), { balance: 10_000n, shieldable: 10_000n, reasons: {} })
  assert.deepEqual(hold(flow, 'rune', { [alice]: 'flagged' }), { balance: 10_000n, shieldable: 3_000n, reasons: reasons([['flagged_source', 7_000n]]) })
  // Unscreenable now (a list or chain change): held back (far above dust).
  assert.deepEqual(hold(flow, 'rune', { [alice]: 'unscreenable' })!.reasons, reasons([['unscreenable_source', 7_000n]]))
})

test('pushing a real credit out of the screening budget costs more than it holds back', () => {
  // 8 clean senders each paying more than the victim's own external credit: with a budget of 8 per
  // denomination the victim's credit is not screened (held back as too many sources)...
  const flow = flowOf([W], b => {
    b.receive(W, alice, '5000rune')
    for (let index = 0; index < 8; index++) b.receive(W, thor(100 + index), '6000rune')
  })
  const chosen = selectFundingSources(flow, 8)
  const screened = new Map(chosen.map(source => [sourceKey(source), 'clean' as Verdict]))
  const coin = accountFunding(flow, source => screened.get(sourceKey(source)), NO_DUST).coins.get('rune')!
  assert.deepEqual([coin.heldBack, Object.fromEntries(coin.reasons)], [5_000n, reasons([['too_many_sources', 5_000n]])])
  // ...but what the attacker paid is shieldable by the victim: a gift ten times larger.
  assert.equal(coin.shieldable, 48_000n)
})

test('a verdict or budget change that makes spent value held back converts only its share (griefing stays proportional)', () => {
  // The victim swapped everything, including 1 RUNE from an address that was clean then; later
  // that address is flagged, or an attacker pushes its credit out of the screening budget. The
  // swap took 1 of 10,000 in held-back value: 1/10,000 of the proceeds is held back, not all of them.
  const flow = flowOf([W], b => {
    b.reserve(W, '999900000000rune')
    b.receive(W, mallory, '100000000rune')
    b.execute(W, fin, '1000000000000rune', { tx: 'SWAP' })
    b.receive(W, fin, '5000000000000usdc', { tx: 'SWAP', signers: [relayer], product: fin })
    b.receive(W, fin, '20000000000usdc', { signers: [relayer], product: fin })
  })
  assert.deepEqual(hold(flow, 'usdc'), { balance: 5_020_000_000_000n, shieldable: 5_020_000_000_000n, reasons: {} })
  const share = reasons([['converted_held_back', 500_000_000n + 2_000_000n]])
  assert.deepEqual(hold(flow, 'usdc', { [mallory]: 'flagged' })!.reasons, share)
  const unscreened = accountFunding(flow, source => (source.address === mallory ? undefined : 'clean'), DEFAULT_DUST).coins.get('usdc')!
  assert.deepEqual(Object.fromEntries(unscreened.reasons), share)
})

test('shields use clean value first; a past shield that took held-back value is history, counted', () => {
  const flow = flowOf([W], b => {
    b.reserve(W, '100rune'); b.receive(W, alice, '100rune')
    b.shield(W, '150rune')
  })
  // Alice was clean when the shield ran; flagged now: 50 of what remains is held back, and the
  // past shield counts as a deficit (it took 50 of now-held-back value).
  const result = account(flow, { [alice]: 'flagged' }, NO_DUST)
  assert.deepEqual([result.coins.get('rune')!.shieldable, result.coins.get('rune')!.heldBack, result.deficits], [0n, 50n, 1])
  assert.equal(account(flow, {}, NO_DUST).deficits, 0)
})

test('payouts credited before their block ends: a debit that spends one first is repaid, never below zero', () => {
  // An observed inbound (a protocol message mid-block, credited by its Midgard payout at the
  // block's end) spent by the sub-wallet in the same block.
  const flow = flowOf([W], b => {
    b.reserve(W, '100rune', 100)
    b.deposit(W, '150rune', { height: 101 })
    b.payout(W, [{ kind: 'external', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', chains: ['BTC'] }], '80rune', 101)
  })
  const coin = account(flow, {}, NO_DUST).coins.get('rune')!
  assert.deepEqual([coin.balance, coin.shieldable], [30n, 30n])
  // The part spent before it was credited counts as held back: a third of the swap, so a third of
  // its output (rounded up).
  const swap = flowOf([W], b => {
    b.reserve(W, '100rune', 100)
    b.deposit(W, '150rune', { height: 101 })
    b.payout(W, [{ kind: 'external', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', chains: ['BTC'] }], '80rune', 101)
    b.payout(W, [{ kind: 'own' }], '400btc-btc', 102)
  })
  assert.deepEqual(hold(swap, 'btc-btc', {}, NO_DUST)!.reasons, reasons([['converted_held_back', 134n]]))
})

test('audit: payouts beyond what THORChain paid are dropped, those credited with no hold (own included) first, flagged last', () => {
  // A phantom own payout listed after a real flagged one of the same amount: before the fix the
  // flagged one (earlier) was cut and the phantom credited clean.
  const phantom = flowOf([W], b => {
    b.payout(W, [{ kind: 'external', address: mallory, chains: ['THOR'] }], '300rune', 101)
    b.payout(W, [{ kind: 'own' }], '300rune', 102)
    b.slack.set(W, new Map([['rune', 300n]]))
  }, { balances: { [W]: { rune: 300n } } })
  assert.deepEqual(hold(phantom, 'rune', { [mallory]: 'flagged' }), { balance: 300n, shieldable: 0n, reasons: reasons([['flagged_source', 300n]]) })
  // Held back least is cut before held back most (an unattributed payout before a flagged one).
  const mixed = flowOf([W], b => {
    b.payout(W, [{ kind: 'external', address: mallory, chains: ['THOR'] }], '50rune', 101)
    b.payout(W, [{ kind: 'unattributed' }], '50rune', 102)
    b.slack.set(W, new Map([['rune', 50n]]))
  }, { balances: { [W]: { rune: 50n } } })
  assert.deepEqual(hold(mixed, 'rune', { [mallory]: 'flagged' }), { balance: 50n, shieldable: 0n, reasons: reasons([['flagged_source', 50n]]) })
})

test('payouts beyond what THORChain paid are dropped, those that screened clean first', () => {
  const flow = flowOf([W], b => {
    b.payout(W, [{ kind: 'external', address: alice, chains: ['THOR'] }], '100rune')
    b.payout(W, [{ kind: 'external', address: mallory, chains: ['THOR'] }], '100rune')
    b.slack.set(W, new Map([['rune', 100n]]))
  }, { balances: { [W]: { rune: 100n } } })
  assert.deepEqual(hold(flow, 'rune', { [mallory]: 'flagged' }), { balance: 100n, shieldable: 0n, reasons: reasons([['flagged_source', 100n]]) })
  // Slack no payout covers, or a replay that misses the balance, is unavailable (never a pass).
  const broken = flowOf([W], b => { b.payout(W, [{ kind: 'own' }], '10rune'); b.slack.set(W, new Map([['rune', 20n]])) })
  assert.throws(() => account(broken), FundingSourcesUnavailableError)
  const mismatch = flowOf([W], b => { b.reserve(W, '10rune') }, { balances: { [W]: { rune: 11n } } })
  assert.throws(() => account(mismatch), (error: unknown) => error instanceof FundingSourcesUnavailableError && error.reason === 'index_incomplete')
})

test('the screening budget: per denomination the largest credits first, so a flood of small ones cannot push out a real one', () => {
  const flood = flowOf([W], b => {
    b.receive(W, alice, '5000000rune')
    for (let index = 0; index < 40; index++) b.receive(W, thor(100 + index), '1rune')
    // Another denomination's senders do not compete for RUNE's budget.
    for (let index = 0; index < 40; index++) b.receive(W, thor(160 + index), '999999999999junk')
  })
  const chosen = selectFundingSources(flood, 8)
  assert(chosen.some(source => source.address === alice), 'the large credit is screened')
  assert.equal(chosen.filter(source => source.address.startsWith('thor1') && source.address !== alice).length, 15)
  // Screen only what was chosen: the rest is held back as too many sources (dust here: ignored).
  const screened = new Map(chosen.map(source => [sourceKey(source), 'clean' as Verdict]))
  const result = accountFunding(flood, source => screened.get(sourceKey(source)), DEFAULT_DUST)
  assert.deepEqual([result.coins.get('rune')!.shieldable, result.coins.get('rune')!.heldBack], [5_000_040n, 0n])
  const strict = accountFunding(flood, source => screened.get(sourceKey(source)), NO_DUST)
  assert.deepEqual(Object.fromEntries(strict.coins.get('rune')!.reasons), reasons([['too_many_sources', 33n]]))
  assert.equal(strict.coins.get('junk')!.heldBack, 32n * 999_999_999_999n)
  // A credit is clean only when every source behind it was screened clean.
  const partly = flowOf([W], b => { b.receive(W, alice, '500rune', { signers: [bob] }) })
  assert.deepEqual(Object.fromEntries(accountFunding(partly, source => (source.address === alice ? 'clean' : undefined), NO_DUST)
    .coins.get('rune')!.reasons), reasons([['too_many_sources', 500n]]))
  assert(MAX_FUNDING_TARGETS >= 1_024)
  assert.throws(() => selectFundingSources(flood, 0), /budget/)
})

test('the budget counts credits: one credit naming many addresses cannot push real ones out of screening (review)', () => {
  // The victim's ten credits of 100,000; the attacker's one credit of 100,001 names 128 more
  // addresses (co-signers, or accounts paying into the same message). Before, it filled the whole
  // budget of 128 addresses: all 1,100,001 were held back. Now that credit is not screened at all.
  const victim = Array.from({ length: 10 }, (_, index) => thor(200 + index))
  const crowd = Array.from({ length: 128 }, (_, index) => thor(10 + index, 20))
  const flow = flowOf([W], b => {
    for (const sender of victim) b.receive(W, sender, '100000rune')
    b.receive(W, mallory, '100001rune', { signers: crowd })
  })
  const chosen = selectFundingSources(flow, 128)
  assert.deepEqual(chosen.map(source => source.address).sort(), [...victim].sort())
  const screened = new Map(chosen.map(source => [sourceKey(source), 'clean' as Verdict]))
  const coin = accountFunding(flow, source => screened.get(sourceKey(source)), NO_DUST).coins.get('rune')!
  assert.deepEqual([coin.shieldable, Object.fromEntries(coin.reasons)], [1_000_000n, reasons([['too_many_sources', 100_001n]])])
  // Up to eight addresses per credit are screened: a transaction with a few signers is fine.
  const few = flowOf([W], b => { b.receive(W, alice, '500rune', { signers: crowd.slice(0, MAX_SOURCES_PER_CREDIT - 1) }) })
  assert.equal(selectFundingSources(few, 128).length, MAX_SOURCES_PER_CREDIT)
  // Pushing the victim's credits out takes one larger credit per budget slot, each a gift.
  const expensive = flowOf([W], b => {
    for (const sender of victim) b.receive(W, sender, '100000rune')
    for (let index = 0; index < 8; index++) b.receive(W, mallory, '100001rune')
  })
  assert.deepEqual(selectFundingSources(expensive, 8).map(source => source.address), [mallory])
})

test('the most severe reason names a credit; amounts per reason add up to what is held back', () => {
  const flow = flowOf([W], b => {
    b.receive(W, alice, '100rune', { signers: [mallory], via: [T] })
    b.payout(W, [{ kind: 'external', address: adaSender, chains: ['ADA'] }, { kind: 'unattributed' }], '5000rune')
    b.fromUnfollowed(W, T, '7000rune')
  })
  const coin = account(flow, { [mallory]: 'flagged', [`ADA:${adaSender}`]: 'unscreenable' }, NO_DUST).coins.get('rune')!
  assert.deepEqual([...coin.reasons], [['flagged_source', 100n], ['unscreenable_source', 5_000n], ['unfollowed_subwallet', 7_000n]])
  assert.equal(coin.heldBack, 12_100n)
  assert.equal(coin.shieldable, 0n)
})

// --- properties over random histories ----------------------------------------------------

/** A small deterministic generator (mulberry32). */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
  return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
}
const senders = [alice, bob, mallory, thor(70), thor(71), thor(72)]
const wallets = [W, S, T]
/**
 * A random history of three sub-wallets: credits from outside (six senders) and the Reserve,
 * moves, public payments, conversions into two products with payouts back (directly or through
 * THORChain), THORChain swaps with their outputs, and shields that the node allowed (at most the
 * shieldable amount of the history so far, with the verdicts `flagged`).
 */
const randomHistory = (seed: number, flagged: Record<string, Verdict>): FundingFlow => {
  const next = random(seed)
  const pick = <T>(items: T[]) => items[Math.floor(next() * items.length)]
  const amount = (max: number) => BigInt(1 + Math.floor(next() * max))
  const builder = new Builder()
  const balance = (address: string, flow: FundingFlow) => flow.events.reduce((sum, event) => {
    let delta = 0n
    for (const coin of event.coins) {
      if (coin.denom !== 'rune') continue
      if (event.kind === 'payout') delta += event.to === address ? coin.amount : 0n
      else {
        if (event.debit && event.from === address) delta -= coin.amount
        if (event.credit && event.to === address) delta += coin.amount
      }
    }
    return sum + delta
  }, 0n)
  const current = () => flowOf(wallets, b => { b.events.push(...builder.events); b.height = builder.height })
  for (let step = 0; step < 60; step++) {
    const flow = current()
    const wallet = pick(wallets)
    const have = balance(wallet, flow)
    const roll = next()
    if (roll < 0.3 || have === 0n) {
      if (next() < 0.5) builder.receive(wallet, pick(senders), `${amount(5_000)}rune`)
      else builder.reserve(wallet, `${amount(5_000)}rune`)
    } else if (roll < 0.45) {
      builder.move(wallet, pick(wallets.filter(item => item !== wallet)), `${amount(Number(have))}rune`)
    } else if (roll < 0.55) {
      builder.pay(wallet, bob, `${amount(Number(have))}rune`)
    } else if (roll < 0.7) {
      const product = pick([fin, calc])
      const tx = `C${step}`
      builder.execute(wallet, product, `${amount(Number(have))}rune`, { tx })
      // The product pays back directly, or through a THORChain swap it makes.
      if (next() < 0.7) builder.receive(wallet, product, `${amount(3_000)}rune`, { tx, signers: [relayer], product })
      else builder.payout(wallet, [{ kind: 'external', address: product, chains: ['THOR'], product: true }], `${amount(3_000)}rune`)
    } else if (roll < 0.8) {
      builder.deposit(wallet, `${amount(Number(have))}rune`)
      builder.payout(wallet, [{ kind: 'own' }], `${amount(3_000)}rune`)
    } else {
      // A shield the node allows: at most what the history so far says may be shielded.
      const coin = accountFunding({ ...flow, subwallet: wallet, traced: [wallet, ...wallets.filter(item => item !== wallet)] },
        verdicts(flagged), DEFAULT_DUST).coins.get('rune')
      if (coin && coin.shieldable > 0n) builder.shield(wallet, `${amount(Number(coin.shieldable))}rune`)
    }
  }
  return current()
}

test('random histories: shields the node allowed never took held-back value; value is never created; more flags never free any', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const flagged: Record<string, Verdict> = { [mallory]: 'flagged', [thor(71)]: 'unscreenable' }
    const flow = randomHistory(seed, flagged)
    const totalTainted = flow.events.reduce((sum, event) => sum + (event.kind === 'transfer' && event.credit?.kind === 'external' &&
      event.credit.sources.some(source => flagged[source.address]) ? event.coins[0].amount : 0n), 0n)
    let held = 0n
    for (const wallet of wallets) {
      const result = accountFunding({ ...flow, subwallet: wallet, traced: [wallet, ...wallets.filter(item => item !== wallet)] },
        verdicts(flagged), DEFAULT_DUST)
      assert.equal(result.deficits, 0, `seed ${seed}: a shield the node allowed took held-back value`)
      const coin = result.coins.get('rune')
      if (!coin) continue
      assert(coin.heldBack >= 0n && coin.heldBack <= coin.balance && coin.shieldable === coin.balance - coin.heldBack)
      held += coin.reasons.get('flagged_source') ?? 0n
      held += coin.reasons.get('unscreenable_source') ?? 0n
      // Monotone: flagging (or finding unscreenable) one more sender, not screening one, or turning dust
      // off never makes more shieldable.
      const scope = { ...flow, subwallet: wallet, traced: [wallet, ...wallets.filter(item => item !== wallet)] }
      const stricter: Array<[(source: FundingSource) => Verdict | undefined, DustPolicy]> = [[verdicts(flagged), NO_DUST],
        [source => (source.address === alice ? undefined : verdicts(flagged)(source)), DEFAULT_DUST]]
      for (const sender of senders.filter(item => !flagged[item])) {
        for (const verdict of ['flagged', 'unscreenable'] as Verdict[]) stricter.push([verdicts({ ...flagged, [sender]: verdict }), DEFAULT_DUST])
      }
      for (const [verdictOf, dust] of stricter) {
        assert(accountFunding(scope, verdictOf, dust).coins.get('rune')!.shieldable <= coin.shieldable, `seed ${seed}: stricter verdicts freed value`)
      }
    }
    // Held back as flagged or unscreenable across the three: never more than such credits brought in.
    assert(held <= totalTainted, `seed ${seed}: held-back value was multiplied`)
  }
})

test('D10: every shield of the sub-wallet is listed with the flagged value it took (a reject vote rests on that only)', () => {
  // A clean note, then a flagged credit; the first shield takes clean value first, the second the flagged rest.
  const flow = flowOf([W], b => {
    b.reserve(W, '100rune', 200)
    b.receive(W, mallory, '50rune', { height: 210 })
    b.shield(W, '80rune', 220)
    b.shield(W, '70rune', 230)
  })
  const result = account(flow, { [mallory]: 'flagged' })
  assert.deepEqual(result.shields.map(({ height, denom, amount, flagged, heldBack }) => ({ height, denom, amount, flagged, heldBack })), [
    { height: 220, denom: 'rune', amount: 80n, flagged: 0n, heldBack: 0n },
    { height: 230, denom: 'rune', amount: 70n, flagged: 50n, heldBack: 50n },
  ])
  assert.equal(result.deficits, 1, 'the second shield took held-back value')
  assert(result.shields.every(shield => /^TX\d+$/.test(shield.tx)))
  // The same history under clean verdicts: no shield took flagged value.
  assert.deepEqual(account(flow).shields.map(shield => shield.flagged), [0n, 0n])
  // Held back for another reason (a chain Ozone cannot screen): taken, but not flagged value (dust off, 50 is below it).
  const unscreenable = account(flow, { [mallory]: 'unscreenable' }, NO_DUST).shields[1]
  assert.deepEqual([unscreenable.flagged, unscreenable.heldBack], [0n, 50n])
  // Only the shielded sub-wallet's own debits to the proxy are shields: another traced sub-wallet's are not.
  const two = flowOf([W, S], b => { b.reserve(S, '10rune', 200); b.shield(S, '10rune', 205); b.reserve(W, '10rune', 206); b.shield(W, '10rune', 207) })
  assert.deepEqual(account(two).shields.map(shield => shield.height), [207])
})

test('the node\'s replay gives the event loop a turn every few hundred items and accounts exactly like one run', async () => {
  // 3,000 credits from 30 senders, a flagged one among them, with moves and shields in between.
  const flow = flowOf([W, S], builder => {
    builder.reserve(W, '100000rune')
    for (let index = 0; index < 3_000; index++) {
      builder.receive(W, thor(100 + (index % 30)), '10rune')
      if (index % 100 === 0) builder.move(W, S, '5rune')
      if (index % 250 === 0) builder.shield(W, '7rune')
    }
  })
  const verdictOf = verdicts({ [thor(105)]: 'flagged' })
  let turns = 0
  let running = true
  const tick = () => { turns++; if (running) setImmediate(tick) }
  setImmediate(tick)
  const paced = await accountFundingPaced(flow, verdictOf, NO_DUST)
  running = false
  assert(turns >= Math.floor(flow.events.length / ACCOUNTING_YIELD_EVERY) - 1, `the event loop ran ${turns} times during ${flow.events.length} items`)
  assert.deepEqual(paced, accountFunding(flow, verdictOf, NO_DUST))
  assert.equal(ACCOUNTING_YIELD_EVERY, 256)
})

test('the credits of the shielded sub-wallet held back in part are recorded per coin (own-funds returns count held-back value as foreign); no others', () => {
  const flow = flowOf([W, S], b => {
    b.reserve(W, '1000rune')
    b.receive(W, mallory, '40rune')
    b.receive(W, alice, '7rune,3tcy')
    b.receive(W, bob, '5btc-btc')
    b.receive(S, mallory, '11rune')
  })
  const verdicts: Record<string, Verdict> = { [mallory]: 'flagged', [alice]: 'unscreenable' }
  const result = accountFunding(flow, source => verdicts[source.address] ?? 'clean', NO_DUST)
  const [, malloryEvent, aliceEvent] = flow.events
  // Mallory's 40 (flagged) and both coins of Alice's payment (unscreenable, not dust here); the clean ones and S's are absent.
  assert.deepEqual([...result.heldCredits!].map(([event, held]) => [event, held]), [[malloryEvent, [40n]], [aliceEvent, [7n, 3n]]])
  // A dust allowance ignores what it may (that part is not held back, so not recorded).
  const dusty = accountFunding(flow, source => verdicts[source.address] ?? 'clean', DEFAULT_DUST)
  assert.deepEqual([...dusty.heldCredits!].map(([event, held]) => [event, held]), [[malloryEvent, [40n]]])
})
