/**
 * `statement build` (the partner, from the rows its clients uploaded), the checks of both parts, and `statement pin`.
 *
 * The partner holds only rows (`{ period, operator, kind, bucket, leaf, sealed }`); it never sees `action_ref`, `r`, a receipt or an exact fee.
 * The public statement carries rounded totals only; the verifier part carries the exact count, Σ bucket and per-operator sums, and names the
 * public statement by its hash. The public statement's hash is pinned in the registry before the seed block S = E + 28,900.
 */
import {
  ed25519PublicKey, EMPTY_ROOT, fromHex, jcs, ladderFloor, merkleRoot, parseRow, partnerIdOf, PartnerRow, PublicStatement, r10Floor, signBody,
  statementDigest, statementSha256, toHex, verifierStatementDigest, VerifierStatement, verifyBodySignature,
} from './format'
import { compareUtf8, fromHex32 } from './nodePrimitives'
import { activeIn, partnerOf, pinOf, Registry } from './registry'

export type BuiltStatements = { public: PublicStatement; verifier: VerifierStatement; rows: PartnerRow[] }

/** The period's rows, parsed, deduplicated (an upload retried is one row) and sorted strictly increasing by leaf. */
export const periodRows = (rows: readonly unknown[], period: number): PartnerRow[] => {
  const byLeaf = new Map<string, PartnerRow>()
  for (const value of rows) {
    const row = parseRow(value)
    if (row.period !== period) continue
    const seen = byLeaf.get(row.leaf)
    if (seen && jcs(seen) !== jcs(row)) throw new Error(`two different rows share the leaf ${row.leaf}`)
    byLeaf.set(row.leaf, row)
  }
  return [...byLeaf.values()].sort((a, b) => (a.leaf < b.leaf ? -1 : a.leaf > b.leaf ? 1 : 0))
}

export const buildStatements = (input: { registry: Registry; statementSeed: Uint8Array; period: number; rows: readonly unknown[] }): BuiltStatements => {
  const partnerId = toHex(partnerIdOf(ed25519PublicKey(input.statementSeed)))
  const entry = partnerOf(input.registry, partnerId)
  if (!entry) throw new Error('this statement key has no registry entry')
  if (!activeIn(entry, input.period)) throw new Error(`the entry is not active in period ${input.period}`)
  const rows = periodRows(input.rows, input.period)
  const root = toHex(merkleRoot(rows.map(row => fromHex(row.leaf))))
  const bucketTotal = rows.reduce((sum, row) => sum + BigInt(row.bucket), 0n)
  const perOperator = new Map<string, { count: number; bucket: bigint }>()
  for (const row of rows) {
    const entryOf = perOperator.get(row.operator) ?? { count: 0, bucket: 0n }
    entryOf.count++
    entryOf.bucket += BigInt(row.bucket)
    perOperator.set(row.operator, entryOf)
  }
  const statement = signBody(statementDigest, {
    v: 1 as const, partner_id: partnerId, period: input.period, root, leaf_count: Number(r10Floor(BigInt(rows.length))),
    rune_total: ladderFloor(bucketTotal).toString(), payout_address: entry.payout.address,
  }, input.statementSeed)
  const verifier = signBody(verifierStatementDigest, {
    v: 1 as const, partner_id: partnerId, period: input.period, root, statement_sha256: statementSha256(statement), leaf_count: rows.length,
    bucket_total: bucketTotal.toString(),
    per_operator: [...perOperator.entries()].sort(([a], [b]) => compareUtf8(a, b))
      .map(([operator, sums]) => ({ operator, count: sums.count, bucket_total: sums.bucket.toString() })),
  }, input.statementSeed)
  return { public: statement, verifier, rows }
}

export type StatementIssue = { code: string; message: string; strike: boolean }

/**
 * The public checks of a partner's two statement parts against the registry. A signature that is not the partner's is no strike (someone
 * else's file); two parts the partner signed that disagree are (it signed an inconsistent claim).
 */
export const checkStatements = (registry: Registry, statement: PublicStatement, verifier: VerifierStatement | null): StatementIssue[] => {
  const issues: StatementIssue[] = []
  const entry = partnerOf(registry, statement.partner_id)
  if (!entry) return [{ code: 'not_listed', message: 'the partner is not in the registry', strike: false }]
  const key = fromHex32(entry.statement_key)
  if (!verifyBodySignature(statementDigest(statement), statement.signature, key)) {
    return [{ code: 'statement_signature', message: 'the public statement is not signed by the registered key', strike: false }]
  }
  if (!activeIn(entry, statement.period)) issues.push({ code: 'inactive', message: 'the entry is not active in this period', strike: false })
  if (statement.payout_address !== entry.payout.address) issues.push({ code: 'payout_address', message: 'the statement names another payout address', strike: true })
  if (!verifier) return issues
  if (!verifyBodySignature(verifierStatementDigest(verifier), verifier.signature, key)) {
    issues.push({ code: 'verifier_signature', message: 'the verifier part is not signed by the registered key', strike: false })
    return issues
  }
  const mismatch = (code: string, message: string) => issues.push({ code, message, strike: true })
  if (verifier.partner_id !== statement.partner_id || verifier.period !== statement.period || verifier.root !== statement.root) mismatch('parts_differ', 'the two parts name another partner, period or root')
  if (verifier.statement_sha256 !== statementSha256(statement)) mismatch('parts_differ', 'the verifier part names another public statement')
  if (BigInt(statement.leaf_count) !== r10Floor(BigInt(verifier.leaf_count))) mismatch('rounding', 'the public count is not the exact count rounded down to R10')
  if (BigInt(statement.rune_total) !== ladderFloor(BigInt(verifier.bucket_total))) mismatch('rounding', 'the public total is not Σ bucket rounded down to the ladder')
  const count = verifier.per_operator.reduce((sum, entryOf) => sum + entryOf.count, 0)
  const bucket = verifier.per_operator.reduce((sum, entryOf) => sum + BigInt(entryOf.bucket_total), 0n)
  if (count !== verifier.leaf_count || bucket !== BigInt(verifier.bucket_total)) mismatch('sums', 'the per-operator sums do not add up')
  if (verifier.leaf_count === 0 && verifier.root !== toHex(EMPTY_ROOT)) mismatch('empty_root', 'an empty statement has the empty root')
  return issues
}

/** The partner's PR body: the registry with this statement's pin added. A different pin for the same period is a change (a strike after S). */
export const pinStatement = (registry: Registry, statement: PublicStatement): Registry => {
  const hash = statementSha256(statement)
  const existing = pinOf(registry, statement.partner_id, statement.period)
  if (existing === hash) return registry
  if (existing) throw new Error('this period already has another pin: changing it after the seed counts as a strike')
  const pins = [...registry.pins, { partner_id: statement.partner_id, period: statement.period, statement_sha256: hash }]
    .sort((a, b) => (a.partner_id < b.partner_id ? -1 : a.partner_id > b.partner_id ? 1 : a.period - b.period))
  return { ...registry, pins }
}

export type PinStatus = 'pinned' | 'unpinned' | 'changed' | 'withdrawn'

/**
 * Pinned before the seed: `registryAtSeed` is the registry as merged before block S, `registryNow` the current one. Unpinned at S: the
 * statement is late and moves to the next period (no strike). Another statement than the one pinned, or a pin changed or withdrawn after S:
 * a strike.
 */
export const pinStatus = (registryAtSeed: Registry, registryNow: Registry, statement: PublicStatement): PinStatus => {
  const hash = statementSha256(statement)
  const atSeed = pinOf(registryAtSeed, statement.partner_id, statement.period)
  if (atSeed === undefined) return 'unpinned'
  if (atSeed !== hash) return 'changed'
  const now = pinOf(registryNow, statement.partner_id, statement.period)
  if (now === undefined) return 'withdrawn'
  return now === hash ? 'pinned' : 'changed'
}
