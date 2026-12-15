/**
 * `report`: the whole verifier run for one period (rows verify → caps → payout) and the one publishable result. The report names partners,
 * verdicts, capped credits, payouts and node flags; it never prints a row, an index, a leaf, an `action_ref`, a per-node number or a
 * per-coin number. Same inputs give the same bytes (JCS) and so the same `report_sha256`.
 */
import { computeCaps, PartnerCredit } from './caps'
import { jcs, ReceiptKeyCertificate, toHex } from './format'
import { indexLedger } from './ledger'
import { sha256, utf8 } from './nodePrimitives'
import { CarryState, computePayouts, PartnerPayout, proposalOf, removalProposed, Screen, StrikeState } from './payout'
import { Registry, registrySha256 } from './registry'
import { NodeFlag, PartnerVerdict, publicVerdict, Submission, verifyAll } from './verify'

export type ReportInput = {
  registry: Registry
  registryAtSeed: Registry
  ledgerText: string
  otherLedgerTexts?: string[]
  certificates: readonly ReceiptKeyCertificate[]
  verifierSecret: Uint8Array
  seed: string
  submissions: readonly Submission[]
  carry: CarryState
  strikes: StrikeState
  screen: Screen
}

export type PublicReport = {
  v: 1
  period: number
  registry_sha256: string
  ledger_sha256: string
  seed: string
  fee_share_bps: number
  share_cap_bps: number
  partners: Array<ReturnType<typeof publicVerdict> & {
    credit_rune: string
    share_rune: string
    payout_rune: string
    carried_rune: string
    lapsed_rune: string
    screening: string
    outcome: string
    strikes: number
    removal_proposed: boolean
  }>
  nodes: Array<{ operator: string; flags: string[] }>
}

export type ReportOutput = {
  report: PublicReport
  reportSha256: string
  proposal: ReturnType<typeof proposalOf>
  payouts: PartnerPayout[]
  carry: CarryState
  strikes: StrikeState
  /** Local only (rows and per-node numbers): never published. */
  local: { verdicts: PartnerVerdict[]; credits: PartnerCredit[] }
}

export const reportSha256 = (report: PublicReport): string => toHex(sha256(utf8(jcs(report))))

export const runReport = (input: ReportInput): ReportOutput => {
  const ledger = indexLedger(input.ledgerText)
  const otherLedgers = (input.otherLedgerTexts ?? []).map(indexLedger)
  const { verdicts, nodeFlags: doubleReceipts } = verifyAll({
    registry: input.registry, registryAtSeed: input.registryAtSeed, ledger, otherLedgers, certificates: input.certificates,
    verifierSecret: input.verifierSecret, seed: input.seed,
  }, input.submissions)
  const { credits, nodeFlags: overLedger } = computeCaps(input.registry, ledger, verdicts)
  const period = ledger.head.period
  const payout = computePayouts({
    registry: input.registry, period, credits, voided: verdicts.filter(verdict => verdict.status === 'void').map(verdict => verdict.partner_id),
    struck: verdicts.filter(verdict => verdict.strike).map(verdict => verdict.partner_id), feeShareBps: ledger.feeShareBps, carry: input.carry,
    strikes: input.strikes, screen: input.screen,
  })
  const removal = new Set(removalProposed(payout.strikes))
  const flags = new Map<string, Set<string>>()
  for (const flag of [...doubleReceipts, ...overLedger] as NodeFlag[]) flags.set(flag.operator, (flags.get(flag.operator) ?? new Set<string>()).add(flag.flag))
  const ids = [...new Set([...verdicts.map(verdict => verdict.partner_id), ...payout.payouts.map(item => item.partner_id)])].sort()
  const report: PublicReport = {
    v: 1, period, registry_sha256: registrySha256(input.registry), ledger_sha256: ledger.sha256, seed: input.seed, fee_share_bps: ledger.feeShareBps,
    share_cap_bps: payout.capBps,
    partners: ids.map(id => {
      const verdict = verdicts.find(candidate => candidate.partner_id === id)
      const paid = payout.payouts.find(candidate => candidate.partner_id === id)
      const base = verdict ? publicVerdict(verdict) : { partner_id: id, period, status: 'no_statement' as const, strike: false, reasons: [] as string[], sampled: 0, cut: 0, statement_sha256: null }
      return {
        ...base, credit_rune: paid?.credit_rune ?? '0', share_rune: paid?.share_rune ?? '0', payout_rune: paid?.payout_rune ?? '0',
        carried_rune: paid?.carried_out_rune ?? '0', lapsed_rune: paid?.lapsed_rune ?? '0', screening: paid?.screening ?? 'not_needed',
        outcome: paid?.outcome ?? 'none', strikes: payout.strikes[id]?.length ?? 0, removal_proposed: removal.has(id),
      }
    }),
    nodes: [...flags.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([operator, set]) => ({ operator, flags: [...set].sort() })),
  }
  const hash = reportSha256(report)
  return {
    report, reportSha256: hash, proposal: proposalOf(period, payout.payouts, hash), payouts: payout.payouts, carry: payout.carry, strikes: payout.strikes,
    local: { verdicts, credits },
  }
}
