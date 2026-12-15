import { equalBytes } from '../primitives/bytes'
import { C, Domain } from '../primitives/hash'
import { ZERO32 } from './notes'

/**
 * The binary Merkle trees of the protocol (spec §4.4, §4.5, §7.3): the depth-26 note tree under `C_node`, the depth-10
 * slot trees under `C_sn` and the attestation trees under `C_an`. A path is the list of siblings bottom-up; at level ℓ
 * the node is `C(cur ‖ sib)` when bit ℓ of the index is 0, else `C(sib ‖ cur)`.
 */

export const TREE_DEPTH = 26
export const SLOT_DEPTH = 10
export const SLOT_COUNT = 1 << SLOT_DEPTH

export const zeroNodes = (domain: Domain, depth: number): Uint8Array[] => {
  const zeros: Uint8Array[] = [ZERO32]
  for (let level = 0; level < depth; level++) zeros.push(C(domain, zeros[level], zeros[level]))
  return zeros
}

export const rootFromPath = (domain: Domain, leaf: Uint8Array, index: number, siblings: readonly Uint8Array[]): Uint8Array => {
  if (!Number.isSafeInteger(index) || index < 0 || (siblings.length < 53 && index >= 2 ** siblings.length)) {
    throw new Error('Leaf index outside the tree')
  }
  let current = leaf
  let rest = index
  for (const sibling of siblings) {
    current = rest % 2 === 0 ? C(domain, current, sibling) : C(domain, sibling, current)
    rest = Math.floor(rest / 2)
  }
  return current
}

/** Root of a full tree of `2^depth` leaves, the missing ones `0^32`. */
export const fullTreeRoot = (domain: Domain, leaves: readonly Uint8Array[], depth: number): Uint8Array => {
  let level = padLevel(leaves, depth)
  for (let height = 0; height < depth; height++) level = nextLevel(domain, level)
  return level[0]
}

/** Every level of a full tree, leaves first, root last. */
export const fullTreeLevels = (domain: Domain, leaves: readonly Uint8Array[], depth: number): Uint8Array[][] => {
  const levels = [padLevel(leaves, depth)]
  for (let height = 0; height < depth; height++) levels.push(nextLevel(domain, levels[height]))
  return levels
}

export const pathFromLevels = (levels: readonly Uint8Array[][], index: number): Uint8Array[] => {
  const siblings: Uint8Array[] = []
  let rest = index
  for (let height = 0; height < levels.length - 1; height++) {
    siblings.push(levels[height][rest ^ 1])
    rest >>= 1
  }
  return siblings
}

const padLevel = (leaves: readonly Uint8Array[], depth: number): Uint8Array[] => {
  const size = 2 ** depth
  if (leaves.length > size) throw new Error('Too many leaves for the tree')
  const level = leaves.slice()
  while (level.length < size) level.push(ZERO32)
  return level
}

const nextLevel = (domain: Domain, level: readonly Uint8Array[]): Uint8Array[] => {
  const out: Uint8Array[] = []
  for (let index = 0; index < level.length; index += 2) out.push(C(domain, level[index], level[index + 1]))
  return out
}

/**
 * The note tree as the contract keeps it (today's `merkle.rs`: the filled-subtree frontier, 26 compressions per
 * insert). The node uses it to check the tree vectors and, in tests, as the mock contract's tree.
 */
export class IncrementalTree {
  readonly zeros: Uint8Array[]
  private readonly filled: Uint8Array[]
  private count = 0
  root: Uint8Array

  constructor(readonly depth = TREE_DEPTH, readonly domain: Domain = 'node') {
    this.zeros = zeroNodes(domain, depth)
    this.filled = this.zeros.slice(0, depth)
    this.root = this.zeros[depth]
  }

  get size(): number { return this.count }

  append(leaf: Uint8Array): { index: number; root: Uint8Array } {
    const index = this.count
    if (index >= 2 ** this.depth) throw new Error('TreeFull')
    let current = leaf
    let rest = index
    for (let level = 0; level < this.depth; level++) {
      if (rest % 2 === 0) {
        this.filled[level] = current
        current = C(this.domain, current, this.zeros[level])
      } else {
        current = C(this.domain, this.filled[level], current)
      }
      rest = Math.floor(rest / 2)
    }
    this.count++
    this.root = current
    return { index, root: current }
  }
}

/** A sparse view of the note tree from all its leaves, for paths (tests and the mock contract only: O(n) per path). */
export const notePath = (leaves: readonly Uint8Array[], index: number, depth = TREE_DEPTH, domain: Domain = 'node'): Uint8Array[] => {
  const zeros = zeroNodes(domain, depth)
  let level = leaves.slice()
  const siblings: Uint8Array[] = []
  let rest = index
  for (let height = 0; height < depth; height++) {
    const sibling = rest ^ 1
    siblings.push(sibling < level.length ? level[sibling] : zeros[height])
    const next: Uint8Array[] = []
    for (let at = 0; at < level.length; at += 2) next.push(C(domain, level[at], at + 1 < level.length ? level[at + 1] : zeros[height]))
    level = next
    rest >>= 1
  }
  return siblings
}

export const sameRoot = (left: Uint8Array, right: Uint8Array): boolean => equalBytes(left, right)
