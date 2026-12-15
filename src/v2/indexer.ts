import { getPrisma } from '../lib/prisma'
import { assertContiguousPage, V2ChainSource, V2NoteRecord, V2Tree } from './types'

export type V2IndexState = V2Tree

export type V2IndexStore = {
  contiguousNextIndex(deployment: string): Promise<number | null>
  clear(deployment: string): Promise<void>
  upsertNote(deployment: string, note: V2NoteRecord): Promise<void>
  saveState(deployment: string, state: V2IndexState): Promise<void>
}

const toSafeNumber = (value: bigint): number | null => {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 0 ? number : null
}

export const prismaV2IndexStore = (): V2IndexStore => ({
  async contiguousNextIndex(deployment) {
    const [count, last] = await Promise.all([
      getPrisma().v2Note.count({ where: { deployment } }),
      getPrisma().v2Note.findFirst({ where: { deployment }, orderBy: { index: 'desc' } }),
    ])
    if (!last) return count === 0 ? 0 : null
    const lastIndex = toSafeNumber(last.index)
    return lastIndex !== null && lastIndex + 1 === count ? count : null
  },
  async clear(deployment) {
    await getPrisma().$transaction([
      getPrisma().v2Note.deleteMany({ where: { deployment } }),
      getPrisma().v2TreeState.deleteMany({ where: { deployment } }),
    ])
  },
  async upsertNote(deployment, note) {
    await getPrisma().v2Note.upsert({
      where: { deployment_index: { deployment, index: BigInt(note.index) } },
      create: {
        deployment,
        index: BigInt(note.index),
        commitment: note.commitment,
        kind: note.kind,
        encryptedNote: note.encrypted_note,
        blockHeight: BigInt(note.block_height),
      },
      update: {
        commitment: note.commitment,
        kind: note.kind,
        encryptedNote: note.encrypted_note,
        blockHeight: BigInt(note.block_height),
      },
    })
  },
  async saveState(deployment, state) {
    const data = {
      nextIndex: BigInt(state.next_index),
      root: state.root,
      rootSequence: BigInt(state.root_sequence),
      depth: state.depth,
    }
    await getPrisma().v2TreeState.upsert({
      where: { deployment },
      create: { deployment, ...data },
      update: data,
    })
  },
})

export const syncV2Index = async (params: {
  deployment: string
  source: V2ChainSource
  store: V2IndexStore
  pageSize?: number
}): Promise<V2Tree> => {
  const pageSize = params.pageSize ?? 200
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
    throw new Error('Redacted index page size must be between 1 and 200')
  }

  // One height for the tree and every page: the snapshot saved below is exactly the notes stored.
  const height = await params.source.height()
  const snapshot = await params.source.tree(height)
  let next = await params.store.contiguousNextIndex(params.deployment)
  if (next === null || next > snapshot.next_index) {
    await params.store.clear(params.deployment)
    next = 0
  }

  while (next < snapshot.next_index) {
    const startAfter = next === 0 ? undefined : next - 1
    const notes = await params.source.notes(height, startAfter, pageSize)
    // Contiguous from `next`, below the tree's count at this height, empty only at the end.
    assertContiguousPage(notes.map(note => note.index), startAfter, pageSize, snapshot.next_index)
    for (const note of notes) {
      await params.store.upsertNote(params.deployment, note)
      next += 1
    }
  }

  await params.store.saveState(params.deployment, snapshot)
  return snapshot
}
