/**
 * `sample`: the seed is the block hash at S = E + 28,900, `k = clamp(ceil(2 % · leaf_count), 20, 400)`. For each sampled index the partner
 * hands the verifiers the row (with its sealed opening) and its Merkle path, plus the right neighbour's leaf and path for strict order. The
 * neighbour's opening is never handed over.
 */
import {
  fromHex, fromHex32, isChainAddress, merklePath, merkleRoot, parseRow, PartnerRow, sampleIndexes, sampleSize, SampleParams, toHex, VerifierStatement,
} from './format'
import { isHex32, isRecord, isU64Number } from './nodePrimitives'
import { periodRows } from './statement'

export type SampledRow = { index: number; row: PartnerRow; path: string[]; neighbour: { leaf: string; path: string[] } | null }

export type SamplePackage = { v: 1; partner_id: string; period: number; root: string; leaf_count: number; seed: string; rows: SampledRow[] }

export const indexesFor = (seed: string, partnerId: string, root: string, count: number, params: SampleParams): number[] =>
  sampleIndexes(fromHex32(seed), fromHex32(partnerId), fromHex32(root), count, sampleSize(count, params))

/** A package of the given row indexes (with paths and right neighbours) from the partner's stored rows: a sample, or the rows of a dispute. */
export const packageFor = (input: { verifier: VerifierStatement; rows: readonly unknown[]; indexes: readonly number[]; seed: string }): SamplePackage => {
  const rows = periodRows(input.rows, input.verifier.period)
  const leaves = rows.map(row => fromHex(row.leaf))
  if (rows.length !== input.verifier.leaf_count || toHex(merkleRoot(leaves)) !== input.verifier.root) {
    throw new Error('the stored rows are not the ones the statement commits to')
  }
  if (input.indexes.some(index => !Number.isSafeInteger(index) || index < 0 || index >= rows.length)) throw new Error('an index is outside the tree')
  return {
    v: 1, partner_id: input.verifier.partner_id, period: input.verifier.period, root: input.verifier.root, leaf_count: rows.length, seed: input.seed,
    rows: input.indexes.map(index => ({
      index, row: rows[index], path: merklePath(leaves, index).map(toHex),
      neighbour: index + 1 < rows.length ? { leaf: rows[index + 1].leaf, path: merklePath(leaves, index + 1).map(toHex) } : null,
    })),
  }
}

/** The partner's sample package from its stored rows, after the seed is known. */
export const buildSample = (input: { verifier: VerifierStatement; rows: readonly unknown[]; seed: string; params: SampleParams }): SamplePackage =>
  packageFor({
    ...input, indexes: indexesFor(input.seed, input.verifier.partner_id, input.verifier.root, input.verifier.leaf_count, input.params),
  })

const isPath = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 64 && value.every(isHex32)

export const parseSamplePackage = (value: unknown): SamplePackage => {
  if (!isRecord(value) || value.v !== 1 || !isHex32(value.partner_id) || !isU64Number(value.period) || !isHex32(value.root) || !isU64Number(value.leaf_count)
    || !isHex32(value.seed) || !Array.isArray(value.rows)) {
    throw new Error('bad sample package')
  }
  const rows = value.rows.map(entry => {
    if (!isRecord(entry) || !isU64Number(entry.index) || !isPath(entry.path)) throw new Error('bad sampled row')
    const neighbour = entry.neighbour
    if (!(neighbour === null || (isRecord(neighbour) && isHex32(neighbour.leaf) && isPath(neighbour.path)))) throw new Error('bad neighbour')
    if (!isRecord(entry.row) || !isChainAddress(entry.row.operator)) throw new Error('bad sampled row')
    return { index: entry.index, row: parseRow(entry.row), path: entry.path, neighbour: neighbour as SampledRow['neighbour'] }
  })
  return { v: 1, partner_id: value.partner_id, period: value.period, root: value.root, leaf_count: value.leaf_count, seed: value.seed, rows }
}
