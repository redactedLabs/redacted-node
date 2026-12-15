import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { NodeChainReader } from './chain'
import { ChainConfirmer } from './confirm'

/**
 * Whether a Merkle root is a known root of the proxy at a pinned height, the
 * condition of node duty 11 (contract docs, "Own-funds returns", D12c): a
 * node signs an own-funds attestation only while the root the shield's proof
 * uses is a known root at the height it signs. A known root is one the tree
 * already had, so every note under it existed when the node signed; that ties
 * the attestation to the control note as it stood then, never to the note an
 * account's next action would create. Signing under a root that was not yet
 * known is a false attestation.
 *
 * As the other reads that REDACTED_RPC alone must not decide (audit, confirm.ts):
 *
 * - REDACTED_RPC answers `is_known_root` at exactly `height` (an ABCI query at that
 *   height; an answer from another height, or a node that cannot answer at it,
 *   is no answer). `known: false` there is `unknown`, and no failover is asked.
 * - Where independent read failovers are configured (https, another host than
 *   REDACTED_RPC), the first that answers must show the same at the same height:
 *   `known: true` confirms it (`known`); `known: false` contradicts REDACTED_RPC
 *   (`unknown`, counted: nothing is signed while the two disagree), and none
 *   answering leaves it unconfirmed (`unavailable`). Without one, REDACTED_RPC alone
 *   decides, as everywhere else, and GET /node says so.
 * - Any read that fails, or takes longer than the bound of the whole check,
 *   is `unavailable`: nothing is signed, and asking again may help.
 *
 * Refusing is always safe: the return then waits in the admission window.
 */
export type RootVerdict = 'known' | 'unknown' | 'unavailable'
export type RootCheck = (root: string, height: number) => Promise<RootVerdict>

/** The whole check, REDACTED_RPC and the failovers in turn (each read has its own bound too). */
export const ROOT_CHECK_TIMEOUT_MS = 8_000

export const createRootCheck = (params: {
  /** REDACTED_RPC's reader (node/chain.ts `knownRootAt`). */
  primary: Required<Pick<NodeChainReader, 'knownRootAt'>>
  /** The independent read failovers (node/confirm.ts); `configured` 0: REDACTED_RPC alone decides. */
  confirmer: Pick<ChainConfirmer, 'configured' | 'knownRoot'>
  metrics?: V2RelayMetrics
  timeoutMs?: number
}): RootCheck => {
  const metrics = params.metrics ?? noRelayMetrics
  const timeoutMs = params.timeoutMs ?? ROOT_CHECK_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) throw new Error('Invalid known root check bound')
  const outcome = (name: string) => metrics.count(`own_funds.root.${name}`)
  const check = async (root: string, height: number): Promise<RootVerdict> => {
    if (!Number.isSafeInteger(height) || height < 1) return 'unavailable'
    let primary: boolean
    try {
      primary = await params.primary.knownRootAt(root, height)
    } catch (_error) {
      outcome('primary_unavailable')
      return 'unavailable'
    }
    if (!primary) {
      outcome('primary_unknown')
      return 'unknown'
    }
    if (params.confirmer.configured === 0) {
      outcome('known_primary_only')
      return 'known'
    }
    const confirmed = await params.confirmer.knownRoot(root, height).catch(() => undefined)
    if (confirmed === true) {
      outcome('known')
      return 'known'
    }
    if (confirmed === false) {
      // REDACTED_RPC shows it known at this height and an independent failover does not: one of them is wrong.
      outcome('contradicted')
      return 'unknown'
    }
    outcome('unconfirmed')
    return 'unavailable'
  }
  return async (root, height) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        check(root, height),
        new Promise<RootVerdict>(resolve => {
          timer = setTimeout(() => {
            outcome('timeout')
            resolve('unavailable')
          }, timeoutMs)
        }),
      ])
    } catch (_error) {
      return 'unavailable'
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
