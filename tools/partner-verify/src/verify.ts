/**
 * `rows verify`: the verifiers' checks per sampled row (partner-spec §5 "Verifier checks per sampled row"), run locally. Sampled rows are
 * opened here and discarded; what leaves this module is a verdict per partner (pass or void, the cut share, the strike reasons) and never a
 * row, an index, a leaf or an `action_ref`.
 *
 * Outcomes:
 * - `forged` (voids the partner's period, a strike): the row does not open, its path or order fails, the tag, receipt signature, key
 *   certificate, bucket, leaf, fee, kind or heights do not match, it claims a period its action cannot be in, or one partner lists an action twice.
 * - `cut` (no strike; the claimed total is cut by the row's share of the sample): a valid receipt whose action did not land at its operator
 *   (not in the ledger, failed, landed by another node's relayer), or a landed action another partner's valid sampled row also claims
 *   (`contested`: the landing node signed two receipts for one action and is flagged; neither partner can read the other's sealed rows, so
 *   neither is struck for it).
 */
import {
  bucketOf, certificateCovers, equalCoins, FormatError, fromHex, fromHex32, openRow, partnerTag, periodRange, PublicStatement, ReceiptKeyCertificate,
  receiptDigestOf, rowLeaf, toHex, verifyCertificate, VerifierStatement, verifyMerklePath, verifyReceiptSignature, periodOf,
} from './format'
import { CallRecord, LedgerIndex } from './ledger'
import { Deployment, equalBytes } from './nodePrimitives'
import { activeIn, deploymentOfRegistry, partnerOf, pinOf, Registry } from './registry'
import { indexesFor, SamplePackage } from './sample'
import { checkStatements, pinStatus, StatementIssue } from './statement'

export type RowOutcome = 'valid' | 'cut' | 'forged'

/** Local only: never written to a report. */
export type RowVerdict = { index: number; outcome: RowOutcome; reason: string; actionRef?: string; operator?: string }

export type PartnerStatus = 'pass' | 'void' | 'unpinned' | 'inactive' | 'statement_invalid' | 'no_statement'

export type PartnerVerdict = {
  partner_id: string
  period: number
  status: PartnerStatus
  strike: boolean
  /** Reason codes only (no row data). */
  reasons: string[]
  sampled: number
  cut: number
  verifier: VerifierStatement | null
  statement_sha256: string | null
  /** Local only. */
  rows: RowVerdict[]
}

export type Submission = { statement: PublicStatement; verifier: VerifierStatement | null; sample: SamplePackage | null }

export type VerifyContext = {
  registry: Registry
  /** The registry as merged before the seed block S (the pins in force at S). */
  registryAtSeed: Registry
  ledger: LedgerIndex
  /** Ledgers of neighbouring periods (optional): a row whose action landed there claims the wrong period. */
  otherLedgers?: LedgerIndex[]
  certificates: readonly ReceiptKeyCertificate[]
  verifierSecret: Uint8Array
  /** The block hash at S, from `seeds.jsonl`. */
  seed: string
}

export type NodeFlag = { operator: string; flag: 'double_receipt' | 'over_ledger' }

const forged = (index: number, reason: string, extra: Partial<RowVerdict> = {}): RowVerdict => ({ index, outcome: 'forged', reason, ...extra })
const cut = (index: number, reason: string, extra: Partial<RowVerdict> = {}): RowVerdict => ({ index, outcome: 'cut', reason, ...extra })

const landedCall = (calls: readonly CallRecord[] | undefined): CallRecord | undefined => calls?.find(call => call.code === 0)

/** One sampled row through every check, in the spec's order. */
export const verifyRow = (ctx: VerifyContext, deployment: Deployment, partnerId: string, sample: SamplePackage, entry: SamplePackage['rows'][number]): RowVerdict => {
  const { index, row } = entry
  const count = sample.leaf_count
  const period = sample.period
  if (row.period !== period) return forged(index, 'wrong_period')
  if (!verifyMerklePath(fromHex32(row.leaf), index, count, entry.path.map(fromHex32), fromHex32(sample.root))) return forged(index, 'bad_path')
  if (index + 1 < count) {
    if (!entry.neighbour || !verifyMerklePath(fromHex32(entry.neighbour.leaf), index + 1, count, entry.neighbour.path.map(fromHex32), fromHex32(sample.root))
      || !(row.leaf < entry.neighbour.leaf)) return forged(index, 'bad_order')
  } else if (entry.neighbour !== null) {
    return forged(index, 'bad_order')
  }
  let opening
  try {
    opening = openRow(deployment, fromHex32(partnerId), row, ctx.verifierSecret)
  } catch (error) {
    return forged(index, error instanceof FormatError && error.code === 'seal' ? 'seal' : 'opening')
  }
  const receipt = opening.receipt
  const extra = { actionRef: receipt.action_ref, operator: receipt.operator }
  if (opening.action_ref !== receipt.action_ref) return forged(index, 'opening', extra)
  if (!equalBytes(partnerTag(fromHex32(partnerId), fromHex32(opening.r)), fromHex32(receipt.tag))) return forged(index, 'tag', extra)
  if (!verifyReceiptSignature(deployment, receipt)) return forged(index, 'receipt_signature', extra)
  const keys = ctx.ledger.operators.get(receipt.operator)?.attestVks ?? new Set<string>()
  const certs = ctx.certificates.filter(cert => cert.operator === receipt.operator && cert.receipt_key === receipt.receipt_key
    && [...keys].some(key => verifyCertificate(deployment, cert, fromHex32(key))))
  if (certs.length === 0) return forged(index, 'certificate', extra)
  if (!certs.some(cert => certificateCovers(cert, receipt))) return forged(index, 'certificate_window', extra)
  if (row.operator !== receipt.operator || row.kind !== receipt.kind) return forged(index, 'row_mismatch', extra)
  if (BigInt(row.bucket) !== bucketOf(receipt.fee, ctx.registry.bucket_grid)) return forged(index, 'bucket', extra)
  if (toHex(rowLeaf(fromHex32(receipt.action_ref), fromHex32(opening.r), receiptDigestOf(deployment, receipt))) !== row.leaf) return forged(index, 'leaf', extra)
  const range = periodRange(period, ctx.registry.periods)
  if (receipt.expiry_height < range.from || receipt.accepted_height >= range.end || receipt.accepted_height > receipt.expiry_height) {
    return forged(index, 'wrong_period', extra)
  }
  const calls = ctx.ledger.byActionRef.get(receipt.action_ref)
  const landed = landedCall(calls)
  if (!landed) {
    const elsewhere = ctx.otherLedgers?.map(other => landedCall(other.byActionRef.get(receipt.action_ref))).find(Boolean)
    if (elsewhere && elsewhere.operator === receipt.operator && periodOf(elsewhere.height, ctx.registry.periods) !== period) return forged(index, 'wrong_period', extra)
    return cut(index, calls ? 'failed' : 'not_landed', extra)
  }
  const relayers = ctx.ledger.operators.get(receipt.operator)?.relayers
  if (landed.operator !== receipt.operator || !relayers?.has(landed.signer)) return cut(index, 'other_operator', extra)
  if (landed.variant !== receipt.kind) return forged(index, 'kind_mismatch', extra)
  if (!landed.fee || landed.fee.policy_version !== receipt.fee.policy_version || landed.fee.bps !== receipt.fee.bps || !equalCoins(landed.fee.coins, receipt.fee.coins)) {
    return forged(index, 'fee_mismatch', extra)
  }
  if (landed.expiry_height !== receipt.expiry_height || landed.height < receipt.accepted_height || landed.height > receipt.expiry_height) {
    return forged(index, 'height_mismatch', extra)
  }
  return { index, outcome: 'valid', reason: 'valid', ...extra }
}

const statementVerdict = (partnerId: string, period: number, status: PartnerStatus, strike: boolean, reasons: string[], submission: Submission,
  statementHash: string | null): PartnerVerdict =>
  ({ partner_id: partnerId, period, status, strike, reasons, sampled: 0, cut: 0, verifier: submission.verifier, statement_sha256: statementHash, rows: [] })

/** One partner's period: statement checks, pin, sample package, every sampled row; cross-partner duplicates are settled in `verifyAll`. */
export const verifyPartner = (ctx: VerifyContext, submission: Submission): PartnerVerdict => {
  const { statement, verifier, sample } = submission
  const partnerId = statement.partner_id
  const period = statement.period
  const deployment = deploymentOfRegistry(ctx.registry)
  if (period !== ctx.ledger.head.period) throw new Error('the statement is for another period than the ledger')
  const issues: StatementIssue[] = checkStatements(ctx.registry, statement, verifier)
  const hash = issues.some(issue => issue.code === 'statement_signature' || issue.code === 'not_listed') ? null : verifier?.statement_sha256 ?? null
  if (issues.some(issue => issue.code === 'not_listed' || issue.code === 'statement_signature')) {
    return statementVerdict(partnerId, period, 'statement_invalid', false, issues.map(issue => issue.code), submission, null)
  }
  if (issues.some(issue => issue.code === 'inactive')) {
    // An entry that was active and pinned at the seed and reads inactive now was ended or moved after S: a withdrawal (a strike), never a
    // way to turn a void period into an inactive one.
    const atSeed = partnerOf(ctx.registryAtSeed, partnerId)
    if (atSeed && activeIn(atSeed, period) && pinOf(ctx.registryAtSeed, partnerId, period) !== undefined) {
      return statementVerdict(partnerId, period, 'void', true, ['entry_withdrawn'], submission, hash)
    }
    return statementVerdict(partnerId, period, 'inactive', false, ['inactive'], submission, hash)
  }
  const pin = pinStatus(ctx.registryAtSeed, ctx.registry, statement)
  if (pin === 'unpinned') return statementVerdict(partnerId, period, 'unpinned', false, ['unpinned'], submission, hash)
  if (pin !== 'pinned') return statementVerdict(partnerId, period, 'void', true, [`pin_${pin}`], submission, hash)
  if (!verifier) return statementVerdict(partnerId, period, 'void', true, ['no_verifier_part'], submission, hash)
  if (issues.length > 0) {
    const strike = issues.some(issue => issue.strike)
    return statementVerdict(partnerId, period, strike ? 'void' : 'statement_invalid', strike, issues.map(issue => issue.code), submission, hash)
  }
  if (verifier.leaf_count === 0) return { ...statementVerdict(partnerId, period, 'pass', false, [], submission, hash) }
  if (!sample) return statementVerdict(partnerId, period, 'void', true, ['no_sample'], submission, hash)
  const expected = indexesFor(ctx.seed, partnerId, verifier.root, verifier.leaf_count, ctx.registry.sample)
  const given = sample.rows.map(entry => entry.index)
  if (sample.partner_id !== partnerId || sample.period !== period || sample.root !== verifier.root || sample.leaf_count !== verifier.leaf_count
    || sample.seed !== ctx.seed || given.length !== expected.length || given.some((index, position) => index !== expected[position])) {
    return statementVerdict(partnerId, period, 'void', true, ['bad_sample'], submission, hash)
  }
  const rows = sample.rows.map(entry => verifyRow(ctx, deployment, partnerId, sample, entry))
  const seen = new Map<string, number>()
  for (const verdict of rows) if (verdict.actionRef) seen.set(verdict.actionRef, (seen.get(verdict.actionRef) ?? 0) + 1)
  const settled = rows.map(verdict => (verdict.actionRef && (seen.get(verdict.actionRef) ?? 0) > 1 && verdict.outcome !== 'forged'
    ? { ...verdict, outcome: 'forged' as const, reason: 'duplicate' } : verdict))
  return finish({ partner_id: partnerId, period, status: 'pass', strike: false, reasons: [], sampled: settled.length, cut: 0, verifier, statement_sha256: hash, rows: settled })
}

const finish = (verdict: PartnerVerdict): PartnerVerdict => {
  if (verdict.status !== 'pass' || verdict.rows.length === 0) return verdict
  const forgedRows = verdict.rows.filter(row => row.outcome === 'forged')
  const reasons = [...new Set(forgedRows.map(row => row.reason))].sort()
  if (forgedRows.length > 0) return { ...verdict, status: 'void', strike: true, reasons, cut: 0 }
  const cuts = verdict.rows.filter(row => row.outcome === 'cut')
  return { ...verdict, cut: cuts.length, reasons: [...new Set(cuts.map(row => `cut_${row.reason}`))].sort() }
}

/**
 * Every partner of the period in one run, so that an action claimed by two partners' sampled rows is found (`contested`).
 *
 * Only rows that are `valid` on their own (landed with code 0 by a relayer of the receipt's operator) compete for an action. A row already cut
 * by the relayer check (a copy of the signed message relayed by another node, or a receipt for an action that never landed) cannot be the
 * action's claim (partner-spec §8 "Copy relayed by another node: counts only if that node's transaction lands"), so it never cuts the landing
 * partner's row and flags no node. Two valid rows of one action were both signed by the landing operator under two tags: that operator is
 * flagged `double_receipt`.
 */
export const verifyAll = (ctx: VerifyContext, submissions: readonly Submission[]): { verdicts: PartnerVerdict[]; nodeFlags: NodeFlag[] } => {
  if (!ctx.ledger.complete) throw new Error('the ledger is incomplete (a gap, or no tail yet): collect the whole period first')
  const ids = submissions.map(submission => submission.statement.partner_id)
  if (new Set(ids).size !== ids.length) throw new Error('one submission per partner')
  const verdicts = submissions.map(submission => verifyPartner(ctx, submission))
  const claims = new Map<string, Set<string>>()
  for (const verdict of verdicts) {
    for (const row of verdict.rows) {
      if (!row.actionRef || row.outcome !== 'valid') continue
      claims.set(row.actionRef, (claims.get(row.actionRef) ?? new Set<string>()).add(verdict.partner_id))
    }
  }
  const flagged = new Set<string>()
  const settled = verdicts.map(verdict => {
    if (verdict.rows.length === 0) return verdict
    const rows = verdict.rows.map(row => {
      if (!row.actionRef || row.outcome !== 'valid' || (claims.get(row.actionRef)?.size ?? 0) < 2) return row
      if (row.operator) flagged.add(row.operator)
      return { ...row, outcome: 'cut' as const, reason: 'contested' }
    })
    // A verdict with rows got through every statement check: its status comes from its rows alone.
    return finish({ ...verdict, status: 'pass', strike: false, reasons: [], cut: 0, rows })
  })
  return { verdicts: settled.sort((a, b) => (a.partner_id < b.partner_id ? -1 : 1)), nodeFlags: [...flagged].sort().map(operator => ({ operator, flag: 'double_receipt' as const })) }
}

/** The publishable form of a verdict: no rows, no indexes, no leaves, no action refs. */
export const publicVerdict = (verdict: PartnerVerdict) => ({
  partner_id: verdict.partner_id, period: verdict.period, status: verdict.status, strike: verdict.strike, reasons: verdict.reasons, sampled: verdict.sampled,
  cut: verdict.cut, statement_sha256: verdict.statement_sha256,
})

export { fromHex }
