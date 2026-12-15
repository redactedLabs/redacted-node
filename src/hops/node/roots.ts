import { fromBase64, toHex } from '../primitives/bytes'
import {
  attestTree, inlineAttestation, MAX_ATTESTATION_VALIDITY, MAX_ROOT_LEAVES, MAX_ROOTS_PER_BLOCK, NodeAttestationJson,
} from '../protocol/attestation'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { NodeSigner, SignRefusedError } from '../signer/requests'

/**
 * One SLH-DSA signature per node per block (spec §7.3, §8.2, decision D10): leaves the node issues are collected into a
 * batch, the batch's root is signed once (row 1) with the current height as its issue height, and every requester gets
 * the root inline with the signature and its own path. A batch closes `windowMs` after its first leaf (about a block),
 * or at once when it is full. At most four roots are issued per height (the contract's `TooManyRoots` bound, which the
 * signer enforces too); a fifth batch waits for the next block. A leaf whose expiry the issue height cannot cover
 * (`expiry > issue_height + 600`) or that has expired is refused instead of signed.
 *
 * Errata E-30 (freeze 3 v2.5): roots die with the hot key. Every root is registered under the node's attestation-key
 * generation, which `node.update` with another `attest_vk` raises; an attestation under a root of an older generation fails
 * (`InvalidAttestation`) and the client asks again. So right before it signs a root the batcher checks that the registered
 * `attest_vk` is still the signer's (`keyCurrent`), and signs nothing for a rotated key: the waiting requests are refused
 * (`signer`) instead of getting an attestation that is dead on arrival.
 */
export class RootUnavailableError extends Error {
  constructor(readonly kind: 'signer' | 'expired' | 'height' | 'closed') {
    super(`Attestation root unavailable: ${kind}`)
    this.name = 'RootUnavailableError'
  }
}

type Waiter = { leaf: Uint8Array; expiryHeight: number; resolve(value: NodeAttestationJson): void; reject(error: Error): void }

export interface RootBatcher {
  /** Adds a leaf to the open batch; resolves with its `NodeAttestation` once the batch's root is signed. */
  issue(leaf: Uint8Array, expiryHeight: number): Promise<NodeAttestationJson>
  /** Roots signed since start (for GET /node). */
  stats(): { roots: number; leaves: number; lastIssueHeight?: number }
  close(): void
}

export const createRootBatcher = (params: {
  signer: NodeSigner
  node: string
  height: () => Promise<number>
  windowMs?: number
  maxLeaves?: number
  /** How long a batch waits for the next block when four roots already went out at this height. */
  blockWaitMs?: number
  metrics?: V2RelayMetrics
  /** E-30: whether the registered `attest_vk` is the signer's key now (checked before each root); signs regardless when absent. */
  keyCurrent?: () => Promise<boolean>
  /** Registers the root on chain too (`node.attest_root`), so that later uses verify nothing (§8.2: MAY). */
  register?: (root: { root: string; issueHeight: number; count: number; signature: string }) => Promise<void>
}): RootBatcher => {
  const windowMs = params.windowMs ?? 2_000
  const maxLeaves = Math.min(params.maxLeaves ?? 4_096, MAX_ROOT_LEAVES)
  const blockWaitMs = params.blockWaitMs ?? 1_000
  const metrics = params.metrics ?? noRelayMetrics
  let open: Waiter[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const perHeight = new Map<number, number>()
  let roots = 0
  let leaves = 0
  let lastIssueHeight: number | undefined
  let chain: Promise<void> = Promise.resolve()

  const issueHeight = async (): Promise<number> => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const height = await params.height()
      if ((perHeight.get(height) ?? 0) < MAX_ROOTS_PER_BLOCK) return height
      await new Promise(resolve => setTimeout(resolve, blockWaitMs))
    }
    throw new RootUnavailableError('height')
  }

  const seal = async (batch: Waiter[]): Promise<void> => {
    let height: number
    try {
      height = await issueHeight()
    } catch (error) {
      for (const waiter of batch) waiter.reject(error instanceof RootUnavailableError ? error : new RootUnavailableError('height'))
      return
    }
    // A leaf the issue height cannot cover, or one that has expired, is not signed.
    const usable = batch.filter(waiter => waiter.expiryHeight >= height && waiter.expiryHeight <= height + MAX_ATTESTATION_VALIDITY)
    for (const waiter of batch) if (!usable.includes(waiter)) waiter.reject(new RootUnavailableError('expired'))
    if (!usable.length) return
    if (params.keyCurrent && !await params.keyCurrent().catch(() => false)) {
      metrics.count('hops.roots.key_not_current')
      for (const waiter of usable) waiter.reject(new RootUnavailableError('signer'))
      return
    }
    const tree = attestTree(usable.map(waiter => waiter.leaf))
    const root = toHex(tree.root)
    let signature: string
    try {
      const signed = await params.signer.sign({ type: 'attest_root', issueHeight: height, count: tree.count, root })
      signature = signed.signature
    } catch (error) {
      metrics.count('hops.roots.sign_failed')
      for (const waiter of usable) waiter.reject(error instanceof SignRefusedError || error instanceof RootUnavailableError ? new RootUnavailableError('signer') : new RootUnavailableError('signer'))
      return
    }
    perHeight.set(height, (perHeight.get(height) ?? 0) + 1)
    for (const key of perHeight.keys()) if (key + MAX_ATTESTATION_VALIDITY < height) perHeight.delete(key)
    roots++
    leaves += usable.length
    lastIssueHeight = height
    metrics.count('hops.roots.signed')
    metrics.count('hops.roots.leaves', usable.length)
    usable.forEach((waiter, index) => waiter.resolve(inlineAttestation({
      node: params.node, expiryHeight: waiter.expiryHeight, root: tree.root, issueHeight: height, count: tree.count,
      signature: fromBase64(signature), leafIndex: index, path: tree.paths[index],
    })))
    if (params.register) params.register({ root, issueHeight: height, count: tree.count, signature }).catch(() => metrics.count('hops.roots.register_failed'))
  }

  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
    const batch = open
    open = []
    if (!batch.length) return
    // Batches are signed one after another (one signer, one signature at a time).
    chain = chain.then(() => seal(batch))
  }

  return {
    issue(leaf, expiryHeight) {
      if (closed) return Promise.reject(new RootUnavailableError('closed'))
      return new Promise<NodeAttestationJson>((resolve, reject) => {
        open.push({ leaf, expiryHeight, resolve, reject })
        if (open.length >= maxLeaves) flush()
        else if (!timer) timer = setTimeout(flush, windowMs)
      })
    },
    stats: () => ({ roots, leaves, ...(lastIssueHeight !== undefined ? { lastIssueHeight } : {}) }),
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      for (const waiter of open) waiter.reject(new RootUnavailableError('closed'))
      open = []
    },
  }
}
