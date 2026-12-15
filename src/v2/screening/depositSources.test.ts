import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import { createRelayMetrics } from '../metrics'
import { normalizeAddress } from './addresses'
import {
  createDepositSourceCheck, DEPOSIT_SOURCE_BOUNDS, DepositSourceCheck, MAX_CONTRACT_PAYMENTS, MAX_DEPOSIT_SOURCES, MAX_FOLLOW_DEPTH, MAX_FOLLOWED_INPUTS,
} from './depositSources'
import { V2DepositSourceRefusedError, V2ScreeningRefusedError, V2ScreeningUnavailableError } from './errors'
import {
  CreditAttribution, FlowCoin, FundingSource, FundingSourcesTooManyError, FundingSourcesUnavailableError, FundingSourceReader, RecentCredit, RecentDebit, ThorCoin,
} from './fundingSources'
import { DEFAULT_DUST, DustPolicy, Verdict } from './holdBack'
import { Screener, ScreeningTarget } from './screener'
import { sameKeyTwinsOf } from './twins'

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const depositor = thor(7)
const fresh = thor(8)
const fin = thor(5, 32)
const keeper = thor(12)
const flaggedEth = `0x${'ab'.repeat(20)}`
const cleanBtc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const eth = { address: flaggedEth, chain: 'ETH' }
const btc = { address: cleanBtc, chain: 'BTC' }
const key = (source: FundingSource) => `${source.chain.toUpperCase()}:${normalizeAddress(source.address)}`
/** No dust allowance: every amount below counts (the dust rules have their own test). */
const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }

const fromSources = (...sources: FundingSource[]): CreditAttribution => ({ kind: 'sources', sources })
const credit = (attribution: CreditAttribution, amount = 1_000n, height = 500, denom = 'rune'): RecentCredit => ({ height, denom, amount, attribution })
/** One clean credit, from an address of its own (seed), of this amount. */
const clean = (seed: number, amount = 1_000n, height = 500, denom = 'rune') => credit(fromSources({ address: thor(seed), chain: 'THOR' }), amount, height, denom)
const flagged = (amount = 1_000n, height = 500, denom = 'rune') => credit(fromSources(eth), amount, height, denom)

/** A screener with these verdicts (by `CHAIN:address`, everything else clean); what was asked, call by call, is recorded. */
const screenerWith = (verdicts: Record<string, Verdict> = {}, options: { down?: boolean; twinFlags?: string[] } = {}) => {
  const asked: string[][] = []
  const screener = {
    verdicts: async (targets: ScreeningTarget[]) => {
      asked.push(targets.map(target => `${target.purpose}:${key(target)}`))
      if (options.down) throw new V2ScreeningUnavailableError()
      return new Map(targets.map(target => [key(target), verdicts[key(target)] ?? 'clean'] as const))
    },
    sameKeyFlags: async (twins: ScreeningTarget[]) => new Set(twins.map(key).filter(twin => (options.twinFlags ?? []).includes(twin))),
  } as unknown as Screener
  return { screener, asked }
}
const EVIL: Record<string, Verdict> = { [key(eth)]: 'flagged' }

/** `credits` may carry debits between them (D14: `{ debit }` items, newest first like the credits) for a reader asked for them. */
type Scripted = RecentCredit | { debit: RecentDebit }
type Script = { credits: Scripted[]; balance?: bigint; boundAfter?: number }
const debit = (amount: bigint, height: number, denom = 'rune'): Scripted => ({ debit: { height, denom, amount } })
type Payments = Array<{ height: number; coins: FlowCoin[] }>

/** A reader whose credits are scripted, per asked (denoms, before): they are visited newest first until the visitor stops; `boundAfter` reaches a bound. */
const readerWith = (script: (denoms: readonly string[], before: number | undefined) => Script | Error,
  payments?: (contract: string, before: number, limit: number) => Payments | Error) => {
  const calls: Array<{ denoms: readonly string[]; before: number | undefined; visited: number }> = []
  const asked: Array<{ contract: string; before: number; limit: number }> = []
  const fundingSources = {
    recentCredits: async (_address: string, denoms: readonly string[], options: { before?: number; begin?: (info: { height: number; balance: bigint }) => void
      visit: (credit: RecentCredit) => Promise<boolean>; debit?: (debit: RecentDebit) => void }) => {
      const answer = script(denoms, options.before)
      const call = { denoms, before: options.before, visited: 0 }
      calls.push(call)
      if (answer instanceof Error) throw answer
      const balance = options.before === undefined ? answer.balance ?? 1_000_000n : 0n
      options.begin?.({ height: 998, balance })
      for (const item of answer.credits) {
        if ('debit' in item) {
          options.debit?.(item.debit)
          continue
        }
        if (answer.boundAfter === call.visited) throw new FundingSourcesTooManyError()
        call.visited++
        if (!await options.visit(item)) return { height: 998, balance, exhausted: false }
      }
      if (answer.boundAfter === call.visited) throw new FundingSourcesTooManyError()
      return { height: 998, balance, exhausted: true }
    },
    ...(payments ? { recentPayments: async (_address: string, contract: string, options: { before: number; limit: number }) => {
      asked.push({ contract, ...options })
      const answer = payments(contract, options.before, options.limit)
      if (answer instanceof Error) throw answer
      return answer
    } } : {}),
  } as unknown as FundingSourceReader
  return { fundingSources, calls, asked }
}

const checkWith = (script: Parameters<typeof readerWith>[0], screener: Screener, extra: Partial<Parameters<typeof createDepositSourceCheck>[0]> = {},
  payments?: Parameters<typeof readerWith>[1]) => {
  const reader = readerWith(script, payments)
  const check = createDepositSourceCheck({ screener, fundingSources: reader.fundingSources, dust: NO_DUST, ...extra }) as DepositSourceCheck
  return { check, calls: reader.calls, payments: reader.asked }
}
/** The same credits and balance whatever is asked (the top-level reading). */
const credits = (list: Scripted[], balance?: bigint, boundAfter?: number) => () => ({ credits: list, ...(balance === undefined ? {} : { balance }), ...(boundAfter === undefined ? {} : { boundAfter }) })
const deposit = (amount: bigint, denom = 'rune') => ({ denom, amount })
const refusedFlagged = (error: unknown) => error instanceof V2DepositSourceRefusedError && error.kind === 'flagged_source'
const unscreenable = (detail?: string) => (error: unknown) =>
  error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable' && (detail === undefined || error.detail === detail)

test('a flagged source needed to cover the amount refuses the deposit, final; clean sources pass; nothing names the address', async () => {
  // "Flagged ETH, SECURE+ to a fresh thor1, deposit": the secured asset's credit names its Layer-1 sender.
  const { screener, asked } = screenerWith(EVIL)
  const { check, calls } = checkWith(credits([flagged(100_000n)], 100_000n), screener)
  await assert.rejects(check(fresh, deposit(100_000n)), refusedFlagged)
  // Also for part of it: the credit is flagged, nothing else funded the account, what is left of it cannot cover the amount.
  await assert.rejects(check(fresh, deposit(10_000n)), refusedFlagged)
  assert.deepEqual(calls[0], { denoms: ['rune'], before: undefined, visited: 1 })
  assert.deepEqual(asked[0], [`deposit_funding_source:ETH:${flaggedEth}`])
  // Clean sources, several credits and chains: passes, every source screened once.
  await checkWith(credits([credit(fromSources(btc), 600n), credit(fromSources({ address: thor(9), chain: 'THOR' }, btc), 600n)], 1_200n), screenerWith().screener).check(depositor, deposit(1_000n))
  const error = await check(fresh, deposit(100_000n)).then(() => new Error('passed'), (caught: Error) => caught)
  assert(error instanceof V2DepositSourceRefusedError && !error.message.includes(flaggedEth))
})

test('no third party blocks a depositor by paying it: flagged dust and flagged credits the deposit does not need never refuse', async () => {
  const { screener, asked } = screenerWith(EVIL)
  // Flagged dust (500) on top of a clean balance of 1,000,000: the clean credit covers the deposit.
  const newest = [flagged(500n, 600), clean(10, 1_000_000n, 500)]
  const dust = checkWith(credits(newest, 1_000_500n), screener)
  await dust.check(depositor, deposit(1_000_000n))
  assert.equal(asked.length, 1, 'one call screens the credits of the batch together, never one call per credit')
  // Flagged credits do not cover: the walk goes past them, until the clean credits do (here through five credits, in two batches).
  const mixed = [clean(11, 40n, 900), flagged(30n, 800), clean(12, 40n, 700), flagged(30n, 600), clean(13, 40n, 500)]
  const walk = checkWith(credits(mixed, 180n), screenerWith(EVIL).screener)
  await walk.check(depositor, deposit(100n))
  assert.equal(walk.calls[0].visited, 5)
  // A flagged credit of any size that the deposit does not need, among clean ones: passes.
  await checkWith(credits([flagged(900_000n, 900), clean(14, 500_000n, 500)], 1_400_000n), screener).check(depositor, deposit(500_000n))
  // The whole balance: what is left once the flagged value is set aside (1,000,000) does not cover it, so flagged value is part of the deposit.
  await assert.rejects(dust.check(depositor, deposit(1_000_500n)), refusedFlagged)
  // With the haircut accounting's dust allowance (1,000 each, 10,000 together) the flagged dust is set aside: the whole balance goes.
  await checkWith(credits(newest, 1_000_500n), screener, { dust: DEFAULT_DUST }).check(depositor, deposit(1_000_500n))
  // ... but only that much of it: twelve flagged credits of 1,000 are 12,000; the last two count, and the whole balance is refused.
  const many = [...Array.from({ length: 12 }, (_, step) => flagged(1_000n, 900 - step)), clean(15, 1_000_000n, 100)]
  const swarm = checkWith(credits(many, 1_012_000n), screener, { dust: DEFAULT_DUST })
  await assert.rejects(swarm.check(depositor, deposit(1_012_000n)), refusedFlagged)
  await swarm.check(depositor, deposit(1_000_000n))
})

test('a large flagged credit that is needed to cover the amount refuses; older funds beyond the lookback pass', async () => {
  const { screener } = screenerWith(EVIL)
  // 500,000 flagged and 100,000 clean: a deposit of 100,000 is covered by the clean credit, more needs the flagged one.
  const both = credits([flagged(500_000n, 900), clean(20, 100_000n, 500)], 600_000n)
  await checkWith(both, screener).check(depositor, deposit(100_000n))
  for (const amount of [100_001n, 500_000n, 600_000n]) await assert.rejects(checkWith(both, screener).check(depositor, deposit(amount)), refusedFlagged)
  // The account holds 100,050 more, older than the lookback (no credit of it inside): what the flagged credit does not make up is older funds.
  await checkWith(credits([flagged(10_000n, 900), clean(21, 50n, 500)], 100_050n), screener).check(depositor, deposit(100n))
  // Older funds alone (no credit inside the lookback): passes, as before.
  await checkWith(credits([], 1_000n), screener).check(depositor, deposit(1_000n))
})

test('a flag is conclusive whatever else could not be read; nothing incomplete is a pass', async () => {
  const { screener } = screenerWith({ ...EVIL, [`ADA:addr1qxy`]: 'unscreenable' })
  const unsupported = { address: 'addr1qxy', chain: 'ADA' }
  // A flagged credit that the amount needs, then a bound of the reading: the flag refuses (more credits beyond the bound can only add to it).
  await assert.rejects(checkWith(credits([flagged(900_000n)], 1_000_000n, 1), screener).check(depositor, deposit(500_000n)), refusedFlagged)
  // ... one it does not need leaves the bound: the clean credits could not be found, so the reading is incomplete (a transient answer).
  await assert.rejects(checkWith(credits([flagged(900_000n)], 1_000_000n, 1), screener).check(depositor, deposit(50_000n)), unscreenable('history_too_long'))
  // Unproven value (a credit no record attributes, a source this node cannot screen) does not cover either: needed, it is incomplete ...
  const unattributed = credit({ kind: 'unattributed' }, 5_000n, 900)
  const ada = credit(fromSources(unsupported), 5_000n, 900)
  for (const odd of [unattributed, ada]) {
    await checkWith(credits([odd, clean(22, 200n, 500)], 5_200n), screener).check(depositor, deposit(200n))
    await assert.rejects(checkWith(credits([odd, clean(22, 200n, 500)], 5_200n), screener).check(depositor, deposit(5_200n)), unscreenable('history_unexplained'))
  }
  // ... and a flag wins over it.
  await assert.rejects(checkWith(credits([flagged(4_000n, 900), ada, clean(23, 100n, 500)], 4_100n + 5_000n), screener).check(depositor, deposit(8_000n)), refusedFlagged)
  // No verdict now is unavailable, never a pass.
  await assert.rejects(checkWith(credits([flagged()], 1_000n), screenerWith({}, { down: true }).screener).check(depositor, deposit(1_000n)), V2ScreeningUnavailableError)
})

test('a same-key twin of a source that is flagged is a flagged source', async () => {
  const source = { address: thor(13), chain: 'THOR' }
  const twin = sameKeyTwinsOf(source.address, 'THOR').find(item => item.chain === 'BTC')!
  const { screener } = screenerWith({}, { twinFlags: [key(twin)] })
  await assert.rejects(checkWith(credits([credit(fromSources(source), 5_000n)], 5_000n), screener).check(depositor, deposit(5_000n)), refusedFlagged)
  // A twin nobody flags changes nothing.
  await checkWith(credits([credit(fromSources(source), 5_000n)], 5_000n), screenerWith().screener).check(depositor, deposit(5_000n))
})

test('the Reserve\'s own payouts need no screening; unattributed dust is set aside like the haircut accounting sets it aside, more is not', async () => {
  const { screener, asked } = screenerWith()
  await checkWith(credits([credit({ kind: 'reserve' }, 600n), credit({ kind: 'reserve' }, 600n)], 1_200n), screener).check(depositor, deposit(1_000n))
  assert.deepEqual(asked, [], 'nothing to screen')
  const dust = (amount: bigint) => credit({ kind: 'unattributed' }, amount)
  const within = DEFAULT_DUST.maxCredit
  // A dust credit each, up to the window's allowance: the whole balance goes; more dust than that is unproven value.
  await checkWith(credits([dust(within), dust(within), credit({ kind: 'reserve' }, 500n)], 2_500n), screener, { dust: DEFAULT_DUST }).check(depositor, deposit(2_500n))
  await assert.rejects(checkWith(credits([dust(within + 1n)], within + 1n), screener, { dust: DEFAULT_DUST }).check(depositor, deposit(within + 1n)), unscreenable())
  const many = Array.from({ length: Number(DEFAULT_DUST.maxPerWindow / within) + 1 }, () => dust(within))
  await assert.rejects(checkWith(credits(many, within * BigInt(many.length)), screener, { dust: DEFAULT_DUST }).check(depositor, deposit(within * BigInt(many.length))), unscreenable())
})

test('a swap of the depositor\'s own is followed to what funded it, up to two hops; flagged value converted first does not hide', async () => {
  const input = (denom: string, amount: bigint): ThorCoin[] => [{ denoms: [denom], amount }]
  const swapped = (denom: string, amount: bigint) => credit({ kind: 'own_action', input: input(denom, amount) }, 100_000n, 700)
  const script = (funding: RecentCredit[]) => (denoms: readonly string[], before: number | undefined) =>
    denoms[0] === 'rune' && before === undefined ? { credits: [swapped('eth-eth', 9_000n)], balance: 100_000n }
      : denoms[0] === 'eth-eth' && before === 701 ? { credits: funding } : new Error('unexpected')
  // The rune was paid for the depositor's own swap of 9,000 eth-eth; those were paid in by the flagged ETH sender.
  const first = checkWith(script([flagged(9_000n, 600, 'eth-eth')]), screenerWith(EVIL).screener)
  await assert.rejects(first.check(depositor, deposit(100_000n)), refusedFlagged)
  assert.deepEqual(first.calls.map(call => [call.denoms, call.before]), [[['rune'], undefined], [['eth-eth'], 701]], 'what it put in, before the payout (its own block included)')
  // Clean funding of the swap: a pass.
  await checkWith(script([credit(fromSources(btc), 9_000n, 600, 'eth-eth')]), screenerWith().screener).check(depositor, deposit(100_000n))
  // Older funds and flagged dust: the swap was funded by funds older than the lookback, and a third party sent flagged dust since. Not flagged:
  // the flagged credits cannot make up the gap (9,000).
  await checkWith(script([flagged(500n, 600, 'eth-eth')]), screenerWith(EVIL).screener).check(depositor, deposit(100_000n))
  // ... nor can they when clean credits cover most of it and the rest is older funds.
  await checkWith(script([flagged(500n, 650, 'eth-eth'), credit(fromSources(btc), 4_000n, 600, 'eth-eth')]), screenerWith(EVIL).screener).check(depositor, deposit(100_000n))
  // Flagged credits that could make up the whole gap: flagged value is part of what funded the swap (8,000 clean, 1,500 flagged, 9,000 needed).
  await assert.rejects(checkWith(script([flagged(1_500n, 650, 'eth-eth'), credit(fromSources(btc), 8_000n, 600, 'eth-eth')]), screenerWith(EVIL).screener)
    .check(depositor, deposit(100_000n)), refusedFlagged)
  // A gap of dust is no evidence (8,999 of 9,000 clean, the allowance is 10,000): clean.
  await checkWith(script([credit(fromSources(btc), 8_999n, 600, 'eth-eth')]), screenerWith().screener, { dust: DEFAULT_DUST }).check(depositor, deposit(100_000n))
  // Unproven credits that could make up the gap, or a bound before the funding is found: unproven, incomplete.
  await assert.rejects(checkWith(script([credit({ kind: 'unattributed' }, 9_000n, 600, 'eth-eth')]), screenerWith().screener).check(depositor, deposit(100_000n)), unscreenable('history_unexplained'))
  await assert.rejects(checkWith((denoms, before) => (before === undefined ? { credits: [swapped('eth-eth', 9_000n)], balance: 100_000n } : { credits: [], boundAfter: 0 }), screenerWith().screener)
    .check(depositor, deposit(100_000n)), unscreenable('history_too_long'))
  // Swaps of swaps: two hops are followed, the third is not.
  const chain = (denoms: readonly string[], before: number | undefined) => {
    const depth = before === undefined ? 0 : Math.round((before - 1) / 100)
    return depth < 3 ? { credits: [credit({ kind: 'own_action', input: input(`coin${depth}`, 10_000n) }, 10_000n, (depth + 1) * 100, denoms[0])], balance: 10_000n }
      : { credits: [credit(fromSources(btc), 10_000n, 50, denoms[0])] }
  }
  const deep = checkWith(chain, screenerWith().screener)
  await assert.rejects(deep.check(depositor, deposit(10_000n)), unscreenable('history_unexplained'))
  assert.equal(deep.calls.length, MAX_FOLLOW_DEPTH + 1)
  // An action whose input is unknown (no record, no bank coin, nothing put in) cannot be followed: incomplete.
  for (const attribution of [{ kind: 'own_action' }, { kind: 'own_action', input: [{ denoms: [], amount: 5_000n }] }, { kind: 'own_action', input: [] }] as CreditAttribution[]) {
    await assert.rejects(checkWith(credits([credit(attribution, 1_000n)], 1_000n), screenerWith().screener).check(depositor, deposit(1_000n)), unscreenable('history_unexplained'))
  }
  // More inputs than one check follows: incomplete too.
  const wide = Array.from({ length: MAX_FOLLOWED_INPUTS + 1 }, (_, step) => ({ denoms: [`c${step}`], amount: 1_000n }))
  await assert.rejects(checkWith(credits([credit({ kind: 'own_action', input: wide }, 1_000n)], 1_000n), screenerWith().screener).check(depositor, deposit(1_000n)), unscreenable('history_unexplained'))
})

test('a contract\'s payout in the depositor\'s own call is followed to what funded it: what it paid in that message, else what it paid into the contract', async () => {
  const swapCall = (paid: FlowCoin[]) => credit({ kind: 'own_contract', contract: fin, paid, fallback: [{ address: fin, chain: 'THOR' }, { address: keeper, chain: 'THOR' }] }, 100_000n, 700)
  // What it paid in the same message (a swap's input, a deposit's): followed like an own swap's.
  const inMessage = (funding: RecentCredit[]) => (denoms: readonly string[], before: number | undefined) =>
    before === undefined ? { credits: [swapCall([{ denom: 'btc-btc', amount: 9_000n }])], balance: 100_000n }
      : denoms[0] === 'btc-btc' && before === 701 ? { credits: funding } : new Error('unexpected')
  await assert.rejects(checkWith(inMessage([flagged(9_000n, 600, 'btc-btc')]), screenerWith(EVIL).screener).check(depositor, deposit(100_000n)), refusedFlagged)
  await checkWith(inMessage([credit(fromSources(btc), 9_000n, 600, 'btc-btc')]), screenerWith().screener).check(depositor, deposit(100_000n))
  // A later call of its own that paid nothing in (a liquidity or lending withdrawal, a claim): what it most recently paid into that contract funded it,
  // however long ago (two payments at most): its deposit of 5,000 rune and 300 btc-btc.
  const deposits: Payments = [{ height: 300, coins: [{ denom: 'btc-btc', amount: 300n }, { denom: 'rune', amount: 5_000n }] }]
  const later = (funding: (denoms: readonly string[], before: number) => RecentCredit[]) => (denoms: readonly string[], before: number | undefined) =>
    before === undefined ? { credits: [swapCall([])], balance: 100_000n } : { credits: funding(denoms, before) }
  const lending = checkWith(later((denoms, before) => (before === 301 ? [flagged(5_000n, 250, denoms[0])] : [])), screenerWith(EVIL).screener, {}, () => deposits)
  await assert.rejects(lending.check(depositor, deposit(100_000n)), refusedFlagged)
  assert.deepEqual(lending.payments, [{ contract: fin, before: 701, limit: MAX_CONTRACT_PAYMENTS }])
  assert.deepEqual(lending.calls.slice(1).map(call => [call.denoms, call.before]), [[['btc-btc'], 301], [['rune'], 301]])
  // Its deposit was funded by clean credits: the withdrawal is clean.
  await checkWith(later((denoms, before) => (before === 301 ? [credit(fromSources(btc), 99_999_999n, 250, denoms[0])] : [])), screenerWith().screener, {}, () => deposits).check(depositor, deposit(100_000n))
  // Nothing it ever paid into that contract (an airdrop, a reward): the contract's and the signers' value, screened like any payout's sources.
  const none = checkWith(later(() => []), screenerWith({ [key({ address: keeper, chain: 'THOR' })]: 'flagged' }).screener, {}, () => [])
  await assert.rejects(none.check(depositor, deposit(100_000n)), refusedFlagged)
  await checkWith(later(() => []), screenerWith().screener, {}, () => []).check(depositor, deposit(100_000n))
  // ... and without a way to ask, the same.
  await checkWith(later(() => []), screenerWith().screener).check(depositor, deposit(100_000n))
  // Every payout of one contract is followed once: two withdrawals, one question about the contract.
  const twice = checkWith((denoms, before) => (before === undefined ? { credits: [swapCall([]), { ...swapCall([]), height: 600 }], balance: 200_000n } : { credits: [credit(fromSources(btc), 99_999_999n, 250, denoms[0])] }),
    screenerWith().screener, {}, () => deposits)
  await twice.check(depositor, deposit(200_000n))
  assert.equal(twice.payments.length, 1)
  // A bound while reading what it paid, or more inputs than one check follows: incomplete.
  await assert.rejects(checkWith(later(() => []), screenerWith().screener, {}, () => new FundingSourcesTooManyError()).check(depositor, deposit(100_000n)), unscreenable('history_too_long'))
  const wide = Array.from({ length: MAX_FOLLOWED_INPUTS + 1 }, (_, step) => ({ denom: `c${step}`, amount: 1_000n }))
  await assert.rejects(checkWith(credits([swapCall(wide)], 100_000n), screenerWith().screener).check(depositor, deposit(100_000n)), unscreenable('history_unexplained'))
  // A failed read is unavailable.
  await assert.rejects(checkWith(later(() => []), screenerWith().screener, {}, () => new FundingSourcesUnavailableError()).check(depositor, deposit(100_000n)), V2ScreeningUnavailableError)
})

test('bounds and failures: over a bound is incomplete, a failed read is transient, funds newer than the reading are asked again', async () => {
  const { screener } = screenerWith()
  // Over a bound of the reading before anything clean covers the amount: incomplete, a transient unscreenable answer (history_too_long).
  await assert.rejects(checkWith(() => new FundingSourcesTooManyError(), screener).check(depositor, deposit(1_000n)), unscreenable('history_too_long'))
  await assert.rejects(checkWith(credits([clean(30, 400n)], 1_000n, 1), screener).check(depositor, deposit(1_000n)), unscreenable('history_too_long'))
  // The credits read before the bound count: enough of them pass, bound or not.
  await checkWith(credits([clean(31, 1_000n)], 1_000n, 1), screener).check(depositor, deposit(1_000n))
  // A failed read or a node at its readings' bound: unavailable (ten seconds for the bound).
  await assert.rejects(checkWith(() => new FundingSourcesUnavailableError(), screener).check(depositor, deposit(1_000n)),
    (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 30)
  await assert.rejects(checkWith(() => new FundingSourcesUnavailableError('busy', 'busy'), screener).check(depositor, deposit(1_000n)),
    (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 10)
  // The account does not hold the amount at the reading: newer funds, in ten seconds; holding exactly it passes.
  await assert.rejects(checkWith(credits([clean(32, 1_000n)], 999n), screener).check(depositor, deposit(1_000n)),
    (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 10)
  await checkWith(credits([clean(32, 1_000n)], 1_000n), screener).check(depositor, deposit(1_000n))
  // More sources than one credit may name (8), or than one check screens, are not screened at all: unproven.
  const crowd = (count: number, from = 20) => Array.from({ length: count }, (_, step) => ({ address: thor(from + step), chain: 'THOR' }))
  await assert.rejects(checkWith(credits([credit(fromSources(...crowd(9)), 1_000n)], 1_000n), screener).check(depositor, deposit(1_000n)), unscreenable('history_unexplained'))
  await checkWith(credits([credit(fromSources(...crowd(8)), 1_000n)], 1_000n), screener).check(depositor, deposit(1_000n))
  const two = [credit(fromSources(...crowd(8)), 600n, 900), credit(fromSources(...crowd(3, 40)), 600n, 800)]
  await assert.rejects(checkWith(credits(two, 1_200n), screener, { maxSources: 10 }).check(depositor, deposit(1_200n)), unscreenable('history_unexplained'))
})

test('checks in flight are bounded; a reader without recent credits offers no check; the bounds are the documented ones', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const slow = {
    recentCredits: async (_address: string, _denoms: string[], options: { begin?: (info: { height: number; balance: bigint }) => void }) => {
      options.begin?.({ height: 998, balance: 1_000n })
      await gate
      return { height: 998, balance: 1_000n, exhausted: true }
    },
  } as unknown as FundingSourceReader
  const metrics = createRelayMetrics()
  const check = createDepositSourceCheck({ screener: screenerWith().screener, fundingSources: slow, maxConcurrentChecks: 1, metrics })!
  const running = check(depositor, deposit(1_000n))
  await assert.rejects(check(depositor, deposit(1_000n)), (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 10)
  release()
  await running
  await check(depositor, deposit(1_000n))
  assert.equal(createDepositSourceCheck({ screener: screenerWith().screener, fundingSources: {} as FundingSourceReader }), undefined)
  assert.equal(metrics.flush().counters['screening.deposit_sources.busy'], 1)
  // The numbers docs/node-operator.md states (section 8, "The source check of a direct deposit").
  assert.deepEqual(DEPOSIT_SOURCE_BOUNDS, { lookback_blocks: 432_000, max_credits: 64, max_transactions: 200, max_blocks: 32,
    max_sources: MAX_DEPOSIT_SOURCES, max_follow_depth: 2, max_followed_inputs: 8, max_contract_payments: 2 })
  assert.equal(MAX_DEPOSIT_SOURCES, 128)
})

test('D14: a clean credit that was spent since no longer covers a deposit of flagged money (debits consume the clean credits first)', async () => {
  const { screener } = screenerWith(EVIL)
  // h=500 clean 100,000 arrives; h=550 the depositor sends 100,000 away; h=600 flagged 100,000 arrives. The balance is the flagged money.
  const spent = [flagged(100_000n, 600), debit(100_000n, 550), clean(10, 100_000n, 500)]
  await assert.rejects(checkWith(credits(spent, 100_000n), screener).check(fresh, deposit(100_000n)), refusedFlagged)
  // Only part of it spent: what is left of the clean credit still covers that much, no more.
  const partly = [flagged(100_000n, 600), debit(60_000n, 550), clean(10, 100_000n, 500)]
  await checkWith(credits(partly, 140_000n), screener).check(fresh, deposit(40_000n))
  await assert.rejects(checkWith(credits(partly, 140_000n), screener).check(fresh, deposit(40_001n)), refusedFlagged)
  // A debit older than the clean credit spent nothing of it (the order is the chain's).
  const older = [flagged(100_000n, 600), clean(10, 100_000n, 500), debit(100_000n, 400)]
  await checkWith(credits(older, 200_000n), screener).check(fresh, deposit(100_000n))
  // One debit is absorbed once, by the newest clean credit below it first; what it did not spend of the first it spends of the next.
  const two = [debit(150_000n, 700), clean(10, 100_000n, 600), flagged(50_000n, 550), clean(11, 100_000n, 500)]
  // 200,000 clean − 150,000 spent = 50,000 clean left, the flagged 50,000 untouched: a deposit of 50,000 passes, of 50,001 is refused.
  await checkWith(credits(two, 100_000n), screener).check(fresh, deposit(50_000n))
  await assert.rejects(checkWith(credits(two, 100_000n), screener).check(fresh, deposit(50_001n)), refusedFlagged)
})

test('D14: the node\'s outstanding deposit attestations are drawn on the same balance: what they cover is asked again shortly, and they make a flag decisive', async () => {
  const { screener } = screenerWith(EVIL)
  // One clean credit of 100,000 backs one deposit of 100,000, not two: with 100,000 attested and unexpired the balance no longer covers it.
  const one = credits([clean(10, 100_000n, 500)], 100_000n)
  await checkWith(one, screener).check(fresh, deposit(100_000n), { outstanding: 0n })
  await assert.rejects(checkWith(one, screener).check(fresh, deposit(100_000n), { outstanding: 100_000n }), V2ScreeningUnavailableError)
  await checkWith(credits([clean(10, 100_000n, 500), clean(11, 100_000n, 450)], 200_000n), screener).check(fresh, deposit(100_000n), { outstanding: 100_000n })
  // Flagged 100,000 and clean 100,000 in the balance, 100,000 attested already: the clean part is spoken for, the flagged part would fund this one.
  const mixed = credits([flagged(100_000n, 600), clean(10, 100_000n, 500)], 200_000n)
  await checkWith(mixed, screener).check(fresh, deposit(100_000n))
  await assert.rejects(checkWith(mixed, screener).check(fresh, deposit(100_000n), { outstanding: 100_000n }), refusedFlagged)
  await assert.rejects(checkWith(mixed, screener).check(fresh, deposit(1n), { outstanding: -1n }), /Invalid outstanding/)
})
