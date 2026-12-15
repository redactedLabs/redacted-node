/**
 * `payout` (partner-spec §5 "Payout"): `credit × s(V)`, marginal like tax brackets, the share capped at
 * `min(share_cap_bps, 10,000 − fee_share_bps − 1,000)` so the DAO always keeps at least 10 % of each fee; paid in RUNE, ladder-rounded down,
 * one `bank.send` per partner in one DAO proposal per period from `fee_collector` (DAO core), the report hash in the proposal text. The payout
 * address is screened with Ozone first. Below the minimum (about 25 RUNE) the amount carries forward for up to `carry_periods`, then lapses.
 */
import { spawnSync } from 'node:child_process'

import { isChainAddress, jcs, ladderFloor, RUNE } from './format'
import type { PartnerCredit } from './caps'
import { DAO_KEEP_BPS, partnerOf, Registry, rotationChain } from './registry'

export const MAX_PROPOSAL_BYTES = 30_000

export type CarryEntry = { period: number; amount: string }
/** Per partner id: what was owed but not yet paid, oldest first. */
export type CarryState = Record<string, CarryEntry[]>
/** Per partner id: the periods it was struck in. */
export type StrikeState = Record<string, number[]>

export type Screening = 'clear' | 'flagged'
export type Screen = (address: string) => Screening

export type PartnerPayout = {
  partner_id: string
  address: string
  credit_rune: string
  share_rune: string
  carried_in_rune: string
  lapsed_rune: string
  payout_rune: string
  carried_out_rune: string
  screening: Screening | 'not_needed'
  outcome: 'paid' | 'below_minimum' | 'withheld' | 'void' | 'none'
}

/** The share cap in bps for this period. */
export const shareCapBps = (registry: Registry, feeShareBps: number): number =>
  Math.max(0, Math.min(registry.share_cap_bps, 10_000 - feeShareBps - DAO_KEEP_BPS))

/** `s(V)`: Σ over the schedule's steps of the part of V inside the step times its (capped) share, rounded down once at the end. */
export const marginalShare = (registry: Registry, value: bigint, capBps: number): bigint => {
  let sum = 0n
  registry.share_schedule.forEach((step, index) => {
    const from = BigInt(step.from_rune)
    const to = index + 1 < registry.share_schedule.length ? BigInt(registry.share_schedule[index + 1].from_rune) : value
    const upper = value < to ? value : to
    if (upper <= from) return
    sum += (upper - from) * BigInt(Math.min(step.share_bps, capBps))
  })
  return sum / 10_000n
}

/** Ozone through a command: `<command> <address>` exits 0 when the address is clear; anything else withholds the payout. */
export const commandScreen = (command: string, args: readonly string[] = []): Screen => (address: string) => {
  if (!isChainAddress(address)) return 'flagged'
  const result = spawnSync(command, [...args, address], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 60_000 })
  return result.status === 0 ? 'clear' : 'flagged'
}

/** Ozone verdicts from a file: `{ "<address>": "clear" | "flagged" }`; an address it does not name is withheld. */
export const fileScreen = (verdicts: Record<string, string>): Screen => (address: string) => (verdicts[address] === 'clear' ? 'clear' : 'flagged')

export type PayoutInput = {
  registry: Registry
  period: number
  credits: readonly PartnerCredit[]
  /** Partners whose period is void (nothing is paid this period; earlier carry stays and ages). */
  voided: readonly string[]
  struck: readonly string[]
  feeShareBps: number
  carry: CarryState
  strikes: StrikeState
  screen: Screen
}

const sumCarry = (entries: readonly CarryEntry[]): bigint => entries.reduce((sum, entry) => sum + BigInt(entry.amount), 0n)

export const computePayouts = (input: PayoutInput): { payouts: PartnerPayout[]; carry: CarryState; strikes: StrikeState; capBps: number } => {
  const { registry, period } = input
  const capBps = shareCapBps(registry, input.feeShareBps)
  const minimum = BigInt(registry.min_payout_rune)
  const carry: CarryState = {}
  const strikes: StrikeState = {}
  // Carry and strikes follow a key rotation to the newest entry.
  const owner = (partnerId: string): string => {
    const successor = registry.partners.find(entry => entry.rotated_from?.partner_id === partnerId)
    return successor ? owner(successor.partner_id) : partnerId
  }
  for (const [id, entries] of Object.entries(input.carry)) carry[owner(id)] = [...(carry[owner(id)] ?? []), ...entries].sort((a, b) => a.period - b.period)
  for (const [id, list] of Object.entries(input.strikes)) strikes[owner(id)] = [...new Set([...(strikes[owner(id)] ?? []), ...list])].sort((a, b) => a - b)
  for (const id of input.struck) strikes[owner(id)] = [...new Set([...(strikes[owner(id)] ?? []), period])].sort((a, b) => a - b)

  const ids = [...new Set([...input.credits.map(credit => owner(credit.partner_id)), ...input.voided.map(owner), ...Object.keys(carry)])].sort()
  const payouts: PartnerPayout[] = []
  for (const id of ids) {
    const entry = partnerOf(registry, id)
    if (!entry) continue
    const credit = input.credits.filter(candidate => owner(candidate.partner_id) === id).reduce((sum, candidate) => sum + candidate.credit, 0n)
    const voided = rotationChain(registry, id).some(chainId => input.voided.includes(chainId))
    const share = voided ? 0n : marginalShare(registry, credit, capBps)
    const before = carry[id] ?? []
    const kept = before.filter(item => item.period > period - registry.carry_periods)
    const lapsed = sumCarry(before) - sumCarry(kept)
    const due = sumCarry(kept) + share
    let outcome: PartnerPayout['outcome'] = voided ? 'void' : due === 0n ? 'none' : 'below_minimum'
    let paid = 0n
    let screening: PartnerPayout['screening'] = 'not_needed'
    let next: CarryEntry[] = share > 0n ? [...kept, { period, amount: share.toString() }] : kept
    // A void period pays nothing, not even earlier carry: the carry waits (and may lapse) until a clean period.
    if (!voided && due >= minimum && due > 0n) {
      screening = input.screen(entry.payout.address)
      if (screening === 'clear') {
        paid = ladderFloor(due)
        const rest = due - paid
        next = rest > 0n ? [{ period, amount: rest.toString() }] : []
        outcome = 'paid'
      } else {
        outcome = 'withheld'
      }
    }
    if (next.length > 0) carry[id] = next
    else delete carry[id]
    payouts.push({
      partner_id: id, address: entry.payout.address, credit_rune: credit.toString(), share_rune: share.toString(), carried_in_rune: sumCarry(before).toString(),
      lapsed_rune: lapsed.toString(), payout_rune: paid.toString(), carried_out_rune: sumCarry(next).toString(), screening, outcome,
    })
  }
  return { payouts, carry, strikes, capBps }
}

/** Partners with at least two strikes: removal is the DAO's decision, the report proposes it. */
export const removalProposed = (strikes: StrikeState): string[] => Object.entries(strikes).filter(([, list]) => list.length >= 2).map(([id]) => id).sort()

/**
 * The DAO DAO proposal (`dao-proposal-single` `propose`): one `bank.send` in RUNE per paid partner, executed by DAO core, the
 * `fee_collector`. Title and text stay short and plain; the text carries the report hash.
 */
export const proposalOf = (period: number, payouts: readonly PartnerPayout[], reportSha256: string) => {
  const msgs = payouts.filter(payout => payout.outcome === 'paid' && BigInt(payout.payout_rune) > 0n)
    .map(payout => ({ bank: { send: { to_address: payout.address, amount: [{ denom: RUNE, amount: payout.payout_rune }] } } }))
  const proposal = { propose: { title: `Partner payouts, period ${period}`, description: `Report sha256 ${reportSha256}.`, msgs } }
  if (Buffer.byteLength(jcs(proposal)) > MAX_PROPOSAL_BYTES) throw new Error('the proposal is over 30,000 bytes: split it')
  return proposal
}
