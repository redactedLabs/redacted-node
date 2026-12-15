export type V2NoteKind = 'reserve' | 'control'

export type V2NoteRecord = {
  index: number
  commitment: string
  kind: V2NoteKind
  encrypted_note: string
  block_height: number
}

export type V2Tree = {
  next_index: number
  next_nullifier_index: number
  root: string
  root_sequence: number
  depth: number
}

export type V2NullifierRecord = {
  index: number
  nullifier: string
}

/**
 * The proxy's public history, every read at one explicit height (answered at
 * exactly that height, or refused): a tree and the pages read at the same
 * height belong together. Nothing here is proven: the answers are the RPC's.
 */
export type V2ChainSource = {
  /** The latest height the RPC has committed: what a recovery reading is pinned to. */
  height(): Promise<number>
  tree(height: number): Promise<V2Tree>
  notes(height: number, startAfter: number | undefined, limit: number): Promise<V2NoteRecord[]>
  nullifiers(height: number, startAfter: number | undefined, limit: number): Promise<V2NullifierRecord[]>
}

/** A page of the proxy's history that cannot be the contract's own answer at its height. */
export class V2HistoryPageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HistoryPageError'
  }
}

/**
 * One page of an indexed list (notes, nullifiers) read at the tree's height:
 * it starts right after `startAfter`, runs without a gap in ascending order,
 * holds at most `limit` and stays below `next` (the tree's count at that
 * height). Empty only where nothing is left. The contract answers exactly
 * this way; anything else is an RPC that omits, reorders or invents entries.
 */
export const assertContiguousPage = (indexes: readonly number[], startAfter: number | undefined, limit: number,
  next: number): void => {
  const first = startAfter === undefined ? 0 : startAfter + 1
  if (indexes.length > limit) throw new V2HistoryPageError('Redacted chain page is longer than asked')
  if (indexes.length === 0) {
    if (first < next) throw new V2HistoryPageError('Redacted chain history ended unexpectedly')
    return
  }
  let expected = first
  for (const index of indexes) {
    if (index !== expected) throw new V2HistoryPageError('Redacted chain history contains a gap or is out of order')
    expected += 1
  }
  if (expected > next) throw new V2HistoryPageError('Redacted chain page runs past the tree at its height')
}

export const FIELD_HEX = /^[0-9a-f]{64}$/

const asSafeInteger = (value: unknown, name: string): number => {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(parsed) || Number(parsed) < 0) {
    throw new Error(`Invalid ${name} returned by Redacted contract`)
  }
  return Number(parsed)
}

const asField = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !FIELD_HEX.test(value)) {
    throw new Error(`Invalid ${name} returned by Redacted contract`)
  }
  return value
}

export const parseV2Tree = (value: unknown): V2Tree => {
  if (!value || typeof value !== 'object') throw new Error('Invalid Redacted tree response')
  const tree = value as Record<string, unknown>
  const depth = asSafeInteger(tree.depth, 'tree depth')
  if (depth !== 32) throw new Error('Unsupported Redacted tree depth')
  return {
    next_index: asSafeInteger(tree.next_index, 'next index'),
    next_nullifier_index: asSafeInteger(tree.next_nullifier_index, 'next nullifier index'),
    root: asField(tree.root, 'tree root'),
    root_sequence: asSafeInteger(tree.root_sequence, 'root sequence'),
    depth,
  }
}

export const parseV2Nullifier = (value: unknown): V2NullifierRecord => {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid Redacted nullifier response')
  }
  const record = value as Record<string, unknown>
  return {
    index: asSafeInteger(record.index, 'nullifier index'),
    nullifier: asField(record.nullifier, 'nullifier'),
  }
}

export const parseV2Note = (value: unknown): V2NoteRecord => {
  if (!value || typeof value !== 'object') throw new Error('Invalid Redacted note response')
  const note = value as Record<string, unknown>
  if (note.kind !== 'reserve' && note.kind !== 'control') {
    throw new Error('Invalid Redacted note kind')
  }
  if (
    typeof note.encrypted_note !== 'string' ||
    note.encrypted_note.length < 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(note.encrypted_note)
  ) {
    throw new Error('Invalid Redacted encrypted note')
  }
  return {
    index: asSafeInteger(note.index, 'note index'),
    commitment: asField(note.commitment, 'note commitment'),
    kind: note.kind,
    encrypted_note: note.encrypted_note,
    block_height: asSafeInteger(note.block_height, 'note block height'),
  }
}
