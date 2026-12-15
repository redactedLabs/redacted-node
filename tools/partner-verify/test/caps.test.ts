/**
 * `caps` (partner-spec §5 "Caps", §8 F2, Sybil partners, node collusion): value-weighted node caps against the median over a partner's own
 * operators, the shared per-node floor budget, over-ledger scaling, self-made tokens, determinism.
 */
import assert = require('node:assert/strict')
import test = require('node:test')

import { computeCaps, PartnerCredit } from '../src/caps'
import { bucketOf, jcs, VerifierStatement } from '../src/format'
import { indexLedger, operatorTotals } from '../src/ledger'
import type { PartnerStatus, PartnerVerdict } from '../src/verify'
import { Action, ledgerText, operator, Operator, Partner, partner, registryFor } from './fixtures'

const ops = [0, 1, 2, 3].map(operator)
const [op0, op1, op2, op3] = ops
const RUNE = 100_000_000n
const P = partner('acme')
const Q = partner('beta')

/** A complete period ledger: each entry lands `count` fee-bearing calls of `amount` `denom` at its operator. */
const ledgerOf = (landings: Array<[Operator, number, bigint?, string?]>) => {
  const actions: Action[] = []
  let serial = 0
  for (const [op, count, amount = 30_000_000n, denom = 'rune'] of landings) {
    for (let index = 0; index < count; index++, serial++) {
      actions.push({ label: `${op.name}-${denom}-${index}`, op, height: 1 + (serial % 990), fee: [{ denom, amount: amount.toString() }] })
    }
  }
  return indexLedger(ledgerText(0, actions, { extraOperators: ops }))
}

/** A verdict as `rows verify` leaves it: only the verifier part's per-operator numbers and the sample's cut share matter here. */
const verdict = (p: Partner, perOperator: Array<[Operator, number, bigint]>, options: { sampled?: number; cut?: number; status?: PartnerStatus } = {}): PartnerVerdict => {
  const per = perOperator.map(([op, count, total]) => ({ operator: op.operator, count, bucket_total: total.toString() }))
    .sort((a, b) => (a.operator < b.operator ? -1 : 1))
  const verifier: VerifierStatement = {
    v: 1, partner_id: p.id, period: 0, root: '00'.repeat(32), statement_sha256: '00'.repeat(32), leaf_count: per.reduce((sum, entry) => sum + entry.count, 0),
    bucket_total: per.reduce((sum, entry) => sum + BigInt(entry.bucket_total), 0n).toString(), per_operator: per, signature: '',
  }
  return {
    partner_id: p.id, period: 0, status: options.status ?? 'pass', strike: false, reasons: [], sampled: options.sampled ?? 20, cut: options.cut ?? 0,
    verifier, statement_sha256: null, rows: [],
  }
}

const creditOf = (credits: readonly PartnerCredit[], p: Partner) => credits.find(credit => credit.partner_id === p.id)
const nodeOf = (credit: PartnerCredit | undefined, op: Operator) => credit?.nodes.find(node => node.operator === op.operator)

/** Σ_P credit(P, n) ≤ L_n at every node, and credit ≤ the counted claim. */
const assertBounded = (ledger: ReturnType<typeof ledgerOf>, credits: readonly PartnerCredit[]) => {
  const totals = operatorTotals(ledger)
  for (const op of ops) {
    const sum = credits.reduce((total, credit) => total + (nodeOf(credit, op)?.credit ?? 0n), 0n)
    assert.ok(sum <= (totals.get(op.operator)?.value ?? 0n), `Σ credit at ${op.name} ≤ L_n`)
  }
  for (const credit of credits) for (const node of credit.nodes) assert.ok(node.credit <= node.counted)
}

const registry = registryFor([])

test('an honest partner across three nodes keeps its whole claim', () => {
  const ledger = ledgerOf([[op0, 100], [op1, 100], [op2, 100]])
  const { credits, nodeFlags } = computeCaps(registry, ledger, [verdict(P, [[op0, 40, 10n * RUNE], [op1, 40, 10n * RUNE], [op2, 40, 10n * RUNE]])])
  const credit = creditOf(credits, P)!
  assert.equal(credit.credit, 30n * RUNE)
  assert.equal(credit.operators, 3)
  assert.equal(nodeOf(credit, op0)!.cap, 2n * 30n * RUNE / 3n, 'factor 2 × L_n × median(c/L)')
  assert.equal(nodeOf(credit, op0)!.floor, 10n * RUNE / 3n, 'one floor spread by the claims')
  assert.deepEqual(nodeFlags, [])
  assertBounded(ledger, credits)
})

test('rows of the sample that did not land cut the claim by their share', () => {
  const ledger = ledgerOf([[op0, 100], [op1, 100], [op2, 100]])
  const { credits } = computeCaps(registry, ledger, [verdict(P, [[op0, 40, 10n * RUNE], [op1, 40, 10n * RUNE], [op2, 40, 10n * RUNE]], { sampled: 20, cut: 5 })])
  assert.equal(creditOf(credits, P)!.credit, 3n * 750_000_000n)
  assert.ok(creditOf(credits, P)!.nodes.every(node => node.claimed === 10n * RUNE && node.counted === 750_000_000n))
})

test('cap: a claim far above the partner\'s median share at one node is held to factor × w_n × median (re-tagging node)', () => {
  const ledger = ledgerOf([[op0, 100], [op1, 100], [op2, 100], [op3, 100]])
  // 10 % of L at three nodes; op3 signs receipts for all of its landings under P's tag (100 %).
  const { credits, nodeFlags } = computeCaps(registry, ledger, [verdict(P, [[op0, 10, 3n * RUNE], [op1, 10, 3n * RUNE], [op2, 10, 3n * RUNE], [op3, 100, 30n * RUNE]])])
  const credit = creditOf(credits, P)!
  const at3 = nodeOf(credit, op3)!
  assert.equal(at3.cap, 6n * RUNE, '2 × 30 RUNE × lower median 10 %')
  assert.equal(at3.floor, (10n * RUNE * 30n) / 39n)
  assert.equal(at3.credit, at3.floor, 'max(floor, cap), far below the 30 RUNE claimed')
  assert.ok(credit.nodes.filter(node => node.operator !== op3.operator).every(node => node.credit === 3n * RUNE))
  assert.ok(credit.credit < 17n * RUNE, "39 RUNE claimed")
  assert.deepEqual(nodeFlags, [])
  assertBounded(ledger, credits)
})

test('fewer than three operators: the floor alone; one operator: nothing (a floor needs rows from two)', () => {
  const ledger = ledgerOf([[op0, 100], [op1, 100], [op2, 100]])
  const { credits } = computeCaps(registry, ledger, [
    verdict(P, [[op0, 50, 15n * RUNE], [op1, 50, 15n * RUNE]]),
    verdict(Q, [[op2, 40, 10n * RUNE]]),
  ])
  const p = creditOf(credits, P)!
  assert.ok(p.nodes.every(node => node.cap === null))
  assert.equal(p.credit, 10n * RUNE, 'floor_rune once across both nodes')
  assert.equal(creditOf(credits, Q)!.credit, 0n)
  assertBounded(ledger, credits)
})

test('Sybil partners share one floor budget per node: more ids do not earn more', () => {
  const ledger = ledgerOf([[op0, 400], [op1, 400]])
  const sybils = (count: number, each: bigint) => Array.from({ length: count }, (_, index) => verdict(partner(`sybil-${count}-${index}`), [[op0, 10, each], [op1, 10, each]]))
  const total = (list: PartnerVerdict[]) => computeCaps(registry, ledger, list).credits.reduce((sum, credit) => sum + credit.credit, 0n)
  assert.equal(total(sybils(2, 10n * RUNE)), 20n * RUNE, 'two ids: one floor each')
  assert.equal(total(sybils(10, 10n * RUNE)), 60n * RUNE, 'ten ids: the two node budgets (30 RUNE each)')
  assert.equal(total(sybils(30, 4n * RUNE)), 60n * RUNE, 'thirty ids: still the two budgets')
  const { credits } = computeCaps(registry, ledger, sybils(10, 10n * RUNE))
  assert.ok(credits.every(credit => credit.nodes.every(node => node.floor === 3n * RUNE)), 'pro rata: 5 RUNE wanted, 3 RUNE each')
  assertBounded(ledger, credits)
})

test('over the ledger: every partner at the node is scaled by min(N/ΣN, L/ΣL) and the node is flagged', () => {
  const ledger = ledgerOf([[op0, 10], [op1, 100], [op2, 100]])
  // By value: 2.4 + 2.4 RUNE claimed, 3 RUNE landed → × 0.625.
  const byValue = computeCaps(registry, ledger, [verdict(P, [[op0, 8, 240_000_000n]]), verdict(Q, [[op0, 4, 240_000_000n]])])
  assert.deepEqual(byValue.nodeFlags, [{ operator: op0.operator, flag: 'over_ledger' }])
  assert.ok(byValue.credits.every(credit => nodeOf(credit, op0)!.counted === 150_000_000n))
  // By count: 15 rows claimed, 10 landed → × 2/3 although the value fits.
  const byCount = computeCaps(registry, ledger, [verdict(P, [[op0, 15, 150_000_000n], [op1, 10, 3n * RUNE], [op2, 10, 3n * RUNE]])])
  assert.deepEqual(byCount.nodeFlags, [{ operator: op0.operator, flag: 'over_ledger' }])
  assert.equal(nodeOf(creditOf(byCount.credits, P), op0)!.counted, 100_000_000n)
  assertBounded(ledger, byCount.credits)
  // A partner claiming rows at a node that landed nothing fee-bearing.
  const nothing = computeCaps(registry, ledger, [verdict(P, [[op3, 5, RUNE], [op1, 10, 3n * RUNE]])])
  assert.deepEqual(nothing.nodeFlags, [{ operator: op3.operator, flag: 'over_ledger' }])
  assert.equal(nodeOf(creditOf(nothing.credits, P), op3)!.credit, 0n)
})

test('a self-made token: fees in an unlisted coin give the node no value, the row no bucket and the partner no credit', () => {
  assert.equal(bucketOf({ policy_version: 3, bps: 15, coins: [{ denom: 'x/selfmade', amount: '1000000000000' }] }), 0n)
  const ledger = ledgerOf([[op0, 100, 10n ** 12n, 'x/selfmade'], [op1, 100, 10n ** 12n, 'x/selfmade'], [op2, 100, 10n ** 12n, 'x/selfmade']])
  assert.ok([...operatorTotals(ledger).values()].every(total => total.count === 100 && total.value === 0n))
  const { credits, nodeFlags } = computeCaps(registry, ledger, [verdict(P, [[op0, 50, 50n * RUNE], [op1, 50, 50n * RUNE], [op2, 50, 50n * RUNE]])])
  assert.equal(creditOf(credits, P)!.credit, 0n)
  assert.equal(nodeFlags.length, 3)
})

test('w_n is fee value, never a count: a flood of 1-unit calls does not raise a node\'s cap', () => {
  const ledger = ledgerOf([[op0, 100], [op1, 100], [op2, 100], [op3, 500, 1n]])
  const { credits } = computeCaps(registry, ledger, [verdict(P, [[op0, 10, 3n * RUNE], [op1, 10, 3n * RUNE], [op2, 10, 3n * RUNE], [op3, 10, 10n]])])
  assert.equal(nodeOf(creditOf(credits, P), op3)!.cap, 100n, '2 × 500 units × 10 %')
})

test('only passing verdicts are credited, and the result is deterministic', () => {
  const ledger = ledgerOf([[op0, 100], [op1, 100], [op2, 100]])
  const list = [
    verdict(P, [[op0, 40, 10n * RUNE], [op1, 30, 7n * RUNE], [op2, 20, 5n * RUNE]]),
    verdict(Q, [[op0, 20, 4n * RUNE], [op1, 30, 8n * RUNE], [op2, 40, 9n * RUNE]]),
    verdict(partner('void'), [[op0, 5, RUNE], [op1, 5, RUNE]], { status: 'void' }),
    verdict(partner('late'), [[op0, 5, RUNE], [op1, 5, RUNE]], { status: 'unpinned' }),
  ]
  const text = (value: ReturnType<typeof computeCaps>) => jcs(JSON.parse(JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item))))
  const once = computeCaps(registry, ledger, list)
  assert.deepEqual(once.credits.map(credit => credit.partner_id).sort(), [P.id, Q.id].sort())
  assert.equal(text(once), text(computeCaps(registry, ledger, [...list].reverse())))
  assertBounded(ledger, once.credits)
})
