/**
 * `payout` (partner-spec §5 "Payout", §8 self-referral, wash trading): marginal share, the cap tied to `fee_share_bps`, minimum and carry,
 * lapse, ladder rounding, Ozone screening, void periods, strikes and removal, key rotation, the DAO proposal.
 */
import assert = require('node:assert/strict')
import test = require('node:test')

import type { PartnerCredit } from '../src/caps'
import { jcs, ladderFloor } from '../src/format'
import {
  CarryState, commandScreen, computePayouts, fileScreen, marginalShare, MAX_PROPOSAL_BYTES, PartnerPayout, PayoutInput, proposalOf, removalProposed, Screen,
  shareCapBps, StrikeState,
} from '../src/payout'
import { makeEntry, Registry } from '../src/registry'
import { addr, h, partner, Partner, registryFor } from './fixtures'

const RUNE = 100_000_000n
const P = partner('acme')
const Q = partner('beta')
const registry = registryFor([P, Q])
const clear: Screen = () => 'clear'

const credit = (p: Partner, value: bigint): PartnerCredit => ({ partner_id: p.id, credit: value, operators: 3, nodes: [] })

const pay = (over: Partial<PayoutInput> = {}) => computePayouts({
  registry, period: 0, credits: [], voided: [], struck: [], feeShareBps: 1_000, carry: {}, strikes: {}, screen: clear, ...over,
})
const of = (payouts: readonly PartnerPayout[], p: Partner) => payouts.find(payout => payout.partner_id === p.id)!

test('the share is marginal like tax brackets and rounds down once', () => {
  // 10 % up to 1,000 RUNE, 20 % above.
  assert.equal(marginalShare(registry, 500n * RUNE, 2_000), 50n * RUNE)
  assert.equal(marginalShare(registry, 1_000n * RUNE, 2_000), 100n * RUNE)
  assert.equal(marginalShare(registry, 2_000n * RUNE, 2_000), 300n * RUNE)
  assert.equal(marginalShare(registry, 2_000n * RUNE, 1_500), 250n * RUNE, 'the cap bounds each step')
  assert.equal(marginalShare(registry, 9n, 1_000), 0n)
  assert.equal(marginalShare(registry, 0n, 2_000), 0n)
})

test('the share cap follows fee_share_bps so the DAO always keeps at least 10 % of each fee', () => {
  const generous: Registry = { ...registry, share_cap_bps: 9_000, share_schedule: [{ from_rune: '0', share_bps: 9_000 }] }
  assert.equal(shareCapBps(registry, 1_000), 2_000)
  assert.equal(shareCapBps(generous, 0), 9_000)
  assert.equal(shareCapBps(generous, 1_000), 8_000)
  assert.equal(shareCapBps(generous, 5_000), 4_000)
  assert.equal(shareCapBps(generous, 9_500), 0)
  for (const feeShare of [0, 1_000, 2_500, 5_000, 8_000]) {
    const fee = 10_000n * RUNE
    const share = marginalShare(generous, fee, shareCapBps(generous, feeShare))
    const nodes = (fee * BigInt(feeShare)) / 10_000n
    assert.ok(fee - share - nodes >= fee / 10n, `fee_share ${feeShare}: the DAO keeps ≥ 10 %`)
  }
  const result = pay({ registry: generous, credits: [credit(P, 1_000n * RUNE)], feeShareBps: 5_000 })
  assert.equal(result.capBps, 4_000)
  assert.equal(of(result.payouts, P).share_rune, (400n * RUNE).toString())
})

test('wash trading loses money: fees paid are never earned back, as partner and node together', () => {
  for (const feeShare of [0, 1_000, 3_000, 5_000]) {
    for (const cap of [2_000, 9_000]) {
      const r: Registry = { ...registry, share_cap_bps: cap, share_schedule: [{ from_rune: '0', share_bps: 1_000 }, { from_rune: '1', share_bps: cap }] }
      const fee = 1_000_000n * RUNE
      const back = marginalShare(r, fee, shareCapBps(r, feeShare)) + (fee * BigInt(feeShare)) / 10_000n
      assert.ok(back <= (fee * 9n) / 10n, `fee_share ${feeShare}, cap ${cap}: at most 90 % back`)
    }
  }
})

test('below the minimum the share carries; once due reaches it the payout is ladder-rounded and the rest carries', () => {
  let carry: CarryState = {}
  const paid: string[] = []
  for (const period of [0, 1, 2]) {
    const result = pay({ period, credits: [credit(P, 110n * RUNE)], carry })
    carry = result.carry
    paid.push(of(result.payouts, P).outcome)
    if (period < 2) assert.equal(of(result.payouts, P).screening, 'not_needed', 'no screening below the minimum')
  }
  assert.deepEqual(paid, ['below_minimum', 'below_minimum', 'paid'])
  // 3 × 11 RUNE = 33 RUNE → 20 RUNE paid on the ladder, 13 RUNE carried.
  assert.deepEqual(carry, { [P.id]: [{ period: 2, amount: (13n * RUNE).toString() }] })
  assert.equal(ladderFloor(33n * RUNE), 20n * RUNE)
  const last = pay({ period: 3, credits: [credit(P, 120n * RUNE)], carry })
  assert.equal(of(last.payouts, P).payout_rune, (20n * RUNE).toString(), '13 + 12 = 25 RUNE due → 20 paid')
  assert.equal(of(last.payouts, P).carried_out_rune, (5n * RUNE).toString())
})

test('self-referral at the floor: a share below the minimum carries for 12 periods, then lapses unpaid', () => {
  // A self-referring id at the floor (10 RUNE credit): 1 RUNE share a period.
  let carry: CarryState = {}
  let lapsed = 0n
  let paid = 0n
  for (let period = 0; period < 30; period++) {
    const result = pay({ period, credits: [credit(P, 10n * RUNE)], carry })
    carry = result.carry
    lapsed += BigInt(of(result.payouts, P).lapsed_rune)
    paid += BigInt(of(result.payouts, P).payout_rune)
    assert.ok((carry[P.id] ?? []).every(entry => entry.period > period - 12))
  }
  assert.equal(paid, 0n)
  assert.equal(lapsed, 18n * RUNE)
  // The same partner with real volume elsewhere crosses the minimum and is paid.
  const real = pay({ period: 30, credits: [credit(P, 200n * RUNE)], carry })
  assert.equal(of(real.payouts, P).outcome, 'paid')
})

test('carry lapses after carry_periods', () => {
  const carry: CarryState = { [P.id]: [{ period: 0, amount: (10n * RUNE).toString() }, { period: 5, amount: (1n * RUNE).toString() }] }
  const kept = pay({ period: 11, carry })
  assert.equal(of(kept.payouts, P).lapsed_rune, '0')
  const lapsed = pay({ period: 12, carry })
  assert.equal(of(lapsed.payouts, P).lapsed_rune, (10n * RUNE).toString())
  assert.deepEqual(lapsed.carry, { [P.id]: [{ period: 5, amount: (1n * RUNE).toString() }] })
})

test('Ozone: a flagged address is withheld and its amount carries; screening runs only when a payout is due', () => {
  const screened: string[] = []
  const result = pay({ credits: [credit(P, 500n * RUNE), credit(Q, 500n * RUNE)], screen: address => (screened.push(address), address === P.payout ? 'flagged' : 'clear') })
  assert.deepEqual([of(result.payouts, P).outcome, of(result.payouts, P).screening, of(result.payouts, P).payout_rune], ['withheld', 'flagged', '0'])
  assert.equal(of(result.payouts, P).carried_out_rune, (50n * RUNE).toString())
  assert.deepEqual([of(result.payouts, Q).outcome, of(result.payouts, Q).payout_rune], ['paid', (50n * RUNE).toString()])
  assert.deepEqual(screened.sort(), [P.payout, Q.payout].sort())
  assert.equal(commandScreen('/usr/bin/true')(P.payout), 'clear')
  assert.equal(commandScreen('/usr/bin/false')(P.payout), 'flagged')
  assert.equal(commandScreen('/usr/bin/true')('thor1 not an address; rm -rf'), 'flagged', 'never spawned with a bad address')
  assert.equal(fileScreen({ [P.payout]: 'clear' })(P.payout), 'clear')
  assert.equal(fileScreen({ [P.payout]: 'clear' })(Q.payout), 'flagged', 'an address the file does not name is withheld')
})

test('a void period pays nothing, not even old carry; strikes add up and two propose removal', () => {
  const carry: CarryState = { [P.id]: [{ period: 0, amount: (40n * RUNE).toString() }] }
  const result = pay({ period: 1, credits: [credit(P, 500n * RUNE)], voided: [P.id], struck: [P.id], carry, strikes: { [P.id]: [0] } })
  const payout = of(result.payouts, P)
  assert.deepEqual([payout.outcome, payout.share_rune, payout.payout_rune, payout.screening], ['void', '0', '0', 'not_needed'])
  assert.deepEqual(result.carry, carry, 'the earlier carry waits')
  assert.deepEqual(result.strikes, { [P.id]: [0, 1] })
  assert.deepEqual(removalProposed(result.strikes), [P.id])
  assert.deepEqual(removalProposed({ [Q.id]: [3] }), [])
})

test('a rotated key takes its carry and strikes along', () => {
  const next = partner('acme-new')
  const old = makeEntry({ statementSeed: P.seed, slug: 'acme', fromPeriod: 0, untilPeriod: 4, payoutAddress: P.payout })
  const fresh = makeEntry({ statementSeed: next.seed, slug: 'acme-new', fromPeriod: 5, payoutAddress: next.payout, rotateFrom: { partnerId: P.id, oldSeed: P.seed } })
  const rotated: Registry = { ...registryFor([]), partners: [old, fresh].sort((a, b) => (a.partner_id < b.partner_id ? -1 : 1)) }
  const strikes: StrikeState = { [P.id]: [2] }
  const result = pay({ registry: rotated, period: 5, credits: [credit(next, 200n * RUNE)], carry: { [P.id]: [{ period: 4, amount: (10n * RUNE).toString() }] }, strikes, struck: [next.id] })
  assert.equal(result.payouts.length, 1)
  assert.deepEqual([result.payouts[0].partner_id, result.payouts[0].address, result.payouts[0].payout_rune], [next.id, next.payout, (20n * RUNE).toString()])
  assert.deepEqual(result.strikes, { [next.id]: [2, 5] })
  assert.deepEqual(removalProposed(result.strikes), [next.id])
})

test('the DAO proposal: one RUNE bank.send per paid partner, the report hash in the text, at most 30,000 bytes', () => {
  const result = pay({ credits: [credit(P, 500n * RUNE), credit(Q, 100n * RUNE)] })
  const hash = Buffer.from(h('report')).toString('hex')
  const proposal = proposalOf(0, result.payouts, hash)
  assert.deepEqual(proposal, {
    propose: {
      title: 'Partner payouts, period 0', description: `Report sha256 ${hash}.`,
      msgs: [{ bank: { send: { to_address: P.payout, amount: [{ denom: 'rune', amount: (50n * RUNE).toString() }] } } }],
    },
  })
  const many: PartnerPayout[] = Array.from({ length: 400 }, (_, index) => ({
    ...of(result.payouts, P), partner_id: index.toString(16).padStart(64, '0'), address: addr(`payee-${index}`),
  }))
  assert.ok(Buffer.byteLength(jcs(proposalOf(0, many.slice(0, 100), hash))) <= MAX_PROPOSAL_BYTES)
  assert.throws(() => proposalOf(0, many, hash), /30,000 bytes/)
})

test('payouts are deterministic', () => {
  const input = { credits: [credit(Q, 300n * RUNE), credit(P, 700n * RUNE)], carry: { [Q.id]: [{ period: 0, amount: '7' }] } }
  const once = pay({ period: 1, ...input })
  const again = pay({ period: 1, credits: [...input.credits].reverse(), carry: input.carry })
  assert.equal(jcs(once), jcs(again))
})
