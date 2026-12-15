/**
 * `caps` (partner-spec §5 "Caps"): all values in RUNE base units of attributed protocol fees per period, listed coins only.
 *
 *   c(P, n)        P's Σ bucket at operator n (verifier part), cut by the share of P's sample that did not land, then scaled down with every
 *                  partner at n when the partners together claim more than n landed (count or fee value: the node is flagged `over_ledger`).
 *   L_n            n's landed fee value in the ledger at the period TWAP (w_n = L_n / Σ L; never a count, so cheap calls do not raise it).
 *   cap(P, n)      factor · w_n · median_m(c(P, m) / w_m) = factor · L_n · median_m(c(P, m) / L_m), the lower median over the operators that
 *                  landed any of P's rows, when there are at least `median_min_operators` (3); otherwise no median cap (the floor alone).
 *   floor(P, n)    P's one floor `floor_rune` spread over its operators by c(P, n), paid only with rows from at least `floor_min_operators` (2),
 *                  and drawn from a per-node budget `floor_budget_rune` that all partners at n share pro rata.
 *   credit(P, n) = min(c(P, n), max(floor(P, n), cap(P, n)));  Σ_P credit(P, n) ≤ L_n.
 *
 * Every division rounds down, in a fixed order, so the result is deterministic.
 */
import { LedgerIndex, operatorTotals } from './ledger'
import type { Registry } from './registry'
import type { NodeFlag, PartnerVerdict } from './verify'

export type NodeCredit = { operator: string; claimed: bigint; counted: bigint; floor: bigint; cap: bigint | null; credit: bigint }
export type PartnerCredit = { partner_id: string; credit: bigint; operators: number; nodes: NodeCredit[] }

const sortById = <T extends { partner_id: string }>(list: T[]): T[] => list.sort((a, b) => (a.partner_id < b.partner_id ? -1 : a.partner_id > b.partner_id ? 1 : 0))

const scaleDown = (value: bigint, numerator: bigint, denominator: bigint): bigint => (denominator === 0n ? 0n : (value * numerator) / denominator)

export const computeCaps = (registry: Registry, ledger: LedgerIndex, verdicts: readonly PartnerVerdict[]): { credits: PartnerCredit[]; nodeFlags: NodeFlag[] } => {
  const totals = operatorTotals(ledger)
  const eligible = verdicts.filter(verdict => verdict.status === 'pass' && verdict.verifier && verdict.verifier.leaf_count > 0)

  // c1(P, n): the claim cut by the share of the sample that did not land at its operator.
  const claims = new Map<string, Map<string, { count: number; claimed: bigint; value: bigint }>>()
  for (const verdict of eligible) {
    const keep = BigInt(verdict.sampled - verdict.cut)
    const of = BigInt(verdict.sampled)
    const perNode = new Map<string, { count: number; claimed: bigint; value: bigint }>()
    for (const entry of verdict.verifier!.per_operator) {
      const claimed = BigInt(entry.bucket_total)
      perNode.set(entry.operator, { count: entry.count, claimed, value: of === 0n ? claimed : scaleDown(claimed, keep, of) })
    }
    claims.set(verdict.partner_id, perNode)
  }

  // Over the ledger at a node: every partner there is scaled down by the stronger of the count and value ratios.
  const flags: NodeFlag[] = []
  const operators = [...new Set([...claims.values()].flatMap(perNode => [...perNode.keys()]))].sort()
  for (const operator of operators) {
    const landed = totals.get(operator) ?? { count: 0, value: 0n }
    let count = 0
    let value = 0n
    for (const perNode of claims.values()) {
      const entry = perNode.get(operator)
      if (entry) {
        count += entry.count
        value += entry.value
      }
    }
    if (count <= landed.count && value <= landed.value) continue
    flags.push({ operator, flag: 'over_ledger' })
    // Scale by min(N/ΣN, L/ΣL): compare the two ratios by cross-multiplication.
    const byCount = BigInt(landed.count) * value <= landed.value * BigInt(count)
    const [numerator, denominator] = count === 0 || value === 0n ? [0n, 1n] : byCount ? [BigInt(landed.count), BigInt(count)] : [landed.value, value]
    for (const perNode of claims.values()) {
      const entry = perNode.get(operator)
      if (entry) entry.value = scaleDown(entry.value, numerator, denominator)
    }
  }

  const factor = BigInt(registry.node_cap.factor_bps)
  const floorRune = BigInt(registry.node_cap.floor_rune)
  const budget = BigInt(registry.node_cap.floor_budget_rune)

  // Floors: spread P's one floor over its operators by its counted claims, then share each node's budget pro rata.
  const floors = new Map<string, Map<string, bigint>>()
  for (const [partnerId, perNode] of claims) {
    const counted = [...perNode.entries()].filter(([operator, entry]) => entry.value > 0n && (totals.get(operator)?.value ?? 0n) > 0n)
    const sum = counted.reduce((total, [, entry]) => total + entry.value, 0n)
    const allocation = new Map<string, bigint>()
    if (counted.length >= registry.node_cap.floor_min_operators && sum > 0n) {
      for (const [operator, entry] of counted) allocation.set(operator, scaleDown(floorRune, entry.value, sum))
    }
    floors.set(partnerId, allocation)
  }
  for (const operator of operators) {
    const demand = [...floors.values()].reduce((total, allocation) => total + (allocation.get(operator) ?? 0n), 0n)
    if (demand <= budget) continue
    for (const allocation of floors.values()) {
      const value = allocation.get(operator)
      if (value !== undefined) allocation.set(operator, scaleDown(value, budget, demand))
    }
  }

  const credits: PartnerCredit[] = []
  for (const [partnerId, perNode] of claims) {
    const ratios = [...perNode.entries()].filter(([operator, entry]) => entry.count > 0 && (totals.get(operator)?.value ?? 0n) > 0n)
      .map(([operator, entry]) => ({ operator, c: entry.value, l: totals.get(operator)!.value }))
      .sort((a, b) => (a.c * b.l < b.c * a.l ? -1 : a.c * b.l > b.c * a.l ? 1 : a.operator < b.operator ? -1 : 1))
    const median = ratios.length >= registry.node_cap.median_min_operators ? ratios[Math.floor((ratios.length - 1) / 2)] : undefined
    const nodes: NodeCredit[] = [...perNode.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([operator, entry]) => {
      const landed = totals.get(operator)?.value ?? 0n
      const cap = median ? (median.l === 0n ? 0n : (factor * landed * median.c) / (10_000n * median.l)) : null
      const floor = floors.get(partnerId)?.get(operator) ?? 0n
      const ceiling = cap === null ? floor : (floor > cap ? floor : cap)
      return { operator, claimed: entry.claimed, counted: entry.value, floor, cap, credit: entry.value < ceiling ? entry.value : ceiling }
    })
    credits.push({ partner_id: partnerId, credit: 0n, operators: ratios.length, nodes })
  }

  // Per node: the sum over all partners never passes what the node landed.
  for (const operator of operators) {
    const landed = totals.get(operator)?.value ?? 0n
    const sum = credits.reduce((total, credit) => total + (credit.nodes.find(node => node.operator === operator)?.credit ?? 0n), 0n)
    if (sum <= landed) continue
    if (!flags.some(flag => flag.operator === operator)) flags.push({ operator, flag: 'over_ledger' })
    for (const credit of credits) {
      const node = credit.nodes.find(candidate => candidate.operator === operator)
      if (node) node.credit = scaleDown(node.credit, landed, sum)
    }
  }
  for (const credit of credits) credit.credit = credit.nodes.reduce((total, node) => total + node.credit, 0n)
  return { credits: sortById(credits), nodeFlags: flags.sort((a, b) => (a.operator < b.operator ? -1 : 1)) }
}
