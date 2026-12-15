import { ScreeningQuery } from './provider'

/**
 * A verified, versioned Ozone snapshot held locally, so a node screens
 * without a central server at request time.
 *
 * Ozone (redactedLabs/OZONE, being rebuilt as `ozone-next`) publishes signed,
 * versioned snapshots and a small client module that verifies and queries
 * them. This interface is what the node needs from that module; the concrete
 * implementation is wired in once ozone-next's INTEGRATION.md and client
 * exist. Until then `noSnapshotSource` stands in (no snapshot: every verdict
 * must come from the online API) and tests use `staticSnapshotSource`.
 */
export type SnapshotInfo = {
  /** Ozone's snapshot version identifier. */
  version: string
  /** When Ozone built the snapshot (ms since epoch). */
  createdAt: number
  /** SHA-256 (hex) of the snapshot bytes whose signature was verified. */
  sha256?: string
}

export type SnapshotLookup =
  | { status: 'clean' | 'flagged'; reference?: string }
  | { status: 'unsupported_chain' }

export type OzoneSnapshotSource = {
  /** The last verified snapshot, or undefined when none is loaded. */
  info(): SnapshotInfo | undefined
  lookup(query: ScreeningQuery): SnapshotLookup
  /** Fetches and verifies a newer snapshot; keeps the current one on failure. */
  refresh(): Promise<void>
  start(): void
  stop(): void
}

/** No snapshot (until the ozone-next client is wired in). */
export const noSnapshotSource: OzoneSnapshotSource = {
  info: () => undefined,
  lookup: () => { throw new Error('No Ozone snapshot is loaded') },
  refresh: async () => undefined,
  start() { /* nothing to schedule */ },
  stop() { /* nothing to stop */ },
}

/** A fixed snapshot for tests: `flagged` addresses per chain; `chains` it covers. */
export const staticSnapshotSource = (params: {
  info: SnapshotInfo
  chains: string[]
  flagged: ScreeningQuery[]
  normalize?: (address: string) => string
}): OzoneSnapshotSource => {
  const normalize = params.normalize ?? (address => address)
  const chains = new Set(params.chains.map(chain => chain.toUpperCase()))
  const flagged = new Set(params.flagged.map(item => `${item.chain.toUpperCase()}:${normalize(item.address)}`))
  return {
    info: () => params.info,
    lookup(query) {
      const chain = query.chain.toUpperCase()
      if (!chains.has(chain)) return { status: 'unsupported_chain' }
      return flagged.has(`${chain}:${normalize(query.address)}`)
        ? { status: 'flagged', reference: `snapshot:${params.info.version}` }
        : { status: 'clean' }
    },
    refresh: async () => undefined,
    start() { /* static */ },
    stop() { /* static */ },
  }
}
