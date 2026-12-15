/**
 * `dispute`: a partner files a signed claim in the registry within `dispute_periods` (2) periods, naming row indices of its statement. The
 * verifiers re-run those sealed rows (the partner hands them over with their paths, as for a sample) and publish only a verdict per index,
 * never a row.
 */
import { disputeDigest, ed25519Sign, toBase64, verifierStatementDigest, verifyBodySignature, VerifierStatement } from './format'
import { fromHex32, isHex32, isRecord, isU64Number } from './nodePrimitives'
import { deploymentOfRegistry, partnerOf, pinOf } from './registry'
import type { SamplePackage } from './sample'
import { RowOutcome, VerifyContext, verifyRow } from './verify'

export type DisputeClaim = { v: 1; partner_id: string; period: number; filed_period: number; indices: number[]; signature: string }

export const MAX_DISPUTE_ROWS = 400

export const parseDispute = (value: unknown): DisputeClaim => {
  if (!isRecord(value) || value.v !== 1 || !isHex32(value.partner_id) || !isU64Number(value.period) || !isU64Number(value.filed_period)
    || !Array.isArray(value.indices) || typeof value.signature !== 'string' || Object.keys(value).length !== 6) {
    throw new Error('bad dispute claim')
  }
  const indices = value.indices
  if (indices.length < 1 || indices.length > MAX_DISPUTE_ROWS || !indices.every(isU64Number)
    || indices.some((index, position) => position > 0 && (index as number) <= (indices[position - 1] as number))) {
    throw new Error('indices: 1 to 400, strictly increasing')
  }
  return value as DisputeClaim
}

export const makeDispute = (statementSeed: Uint8Array, claim: Omit<DisputeClaim, 'signature' | 'v'>): DisputeClaim => {
  const body = { v: 1 as const, ...claim }
  return { ...body, signature: toBase64(ed25519Sign(statementSeed, disputeDigest(body))) }
}

export type DisputeResult = { partner_id: string; period: number; verdicts: Array<{ index: number; verdict: RowOutcome }> }

export const checkDispute = (ctx: VerifyContext, claim: DisputeClaim, verifier: VerifierStatement, rows: SamplePackage): DisputeResult => {
  const entry = partnerOf(ctx.registry, claim.partner_id)
  if (!entry || !verifyBodySignature(disputeDigest(claim), claim.signature, fromHex32(entry.statement_key))) throw new Error('the claim is not signed by the partner')
  if (claim.filed_period < claim.period || claim.filed_period - claim.period > ctx.registry.dispute_periods) throw new Error('the dispute window has passed')
  if (verifier.partner_id !== claim.partner_id || verifier.period !== claim.period || rows.root !== verifier.root || rows.leaf_count !== verifier.leaf_count
    || rows.partner_id !== claim.partner_id || rows.period !== claim.period) {
    throw new Error('the rows are not the statement\'s')
  }
  // Only the tree the partner signed and pinned before the seed can be disputed: never a verifier part of another (later) tree.
  if (!verifyBodySignature(verifierStatementDigest(verifier), verifier.signature, fromHex32(entry.statement_key))) {
    throw new Error('the verifier part is not signed by the partner')
  }
  const pinned = pinOf(ctx.registry, claim.partner_id, claim.period)
  if (pinned === undefined || pinned !== verifier.statement_sha256) throw new Error('the verifier part is not the one of the pinned statement')
  if (ctx.ledger.head.period !== claim.period) throw new Error('the ledger is for another period than the claim')
  if (!ctx.ledger.complete) throw new Error('the ledger is incomplete (a gap, or no tail yet): collect the whole period first')
  const given = rows.rows.map(row => row.index)
  if (given.length !== claim.indices.length || given.some((index, position) => index !== claim.indices[position])) throw new Error('the rows are not the claimed indices')
  const deployment = deploymentOfRegistry(ctx.registry)
  return {
    partner_id: claim.partner_id, period: claim.period,
    verdicts: rows.rows.map(row => ({ index: row.index, verdict: verifyRow(ctx, deployment, claim.partner_id, rows, row).outcome })),
  }
}
