import { toHex } from '../primitives/bytes'
import { OWN_LEAF_SAMPLE_SLOTS_USED, ownLeafSample } from '../protocol/attestation'
import { Deployment } from '../protocol/deployment'
import { HopsChain, OWN_LEAF_PROBE_EXPIRY, OwnLeafForm } from './chain'
import { HopsMonitor } from './monitor'

/**
 * Errata E-108 (release C): the own-funds leaf binds the account's `slots_used` right after the nonce. A return by standing order leaves
 * the nonce alone (E-67) but raises that count, so an own-funds leaf granted before such a return no longer verifies: the order cannot take
 * the leaf's own value first and leave the leaf valid. Release B's leaf binds the nonce only, which is why a node on release B grants no
 * own-funds leaf beside a live standing order and relays none on an order's return (REVIEW1-node).
 *
 * The node switches by the proxy's own answer, without a rebuild: `ownLeafFormOf` asks the chain's probe (chain.ts `ownLeafProbe`, read
 * again when the proxy's code changes) and compares the proxy's digest of the fixed sample with this node's encoding of it. A proxy whose
 * digest differs is refused (`OwnLeafEncodingError`): the node would sign leaves that proxy never accepts. A reader without the probe is
 * release B's.
 *
 * The leaf's own bytes keep the two releases apart: an E-108 leaf never verifies on release B (its own-funds leaf has no `slots_used`, and
 * the screened-return leaf another label), so the REVIEW1 refusals are dropped exactly where the node signs or checks an E-108 leaf.
 */
export class OwnLeafEncodingError extends Error {
  constructor(readonly form: OwnLeafForm) {
    super(`HOPS node: this node's own-funds leaf encoding (${form === 'slots_used' ? 'errata E-108, with slots_used' : 'release B'}) differs from the proxy's (own_funds_leaf_digest)`)
    this.name = 'OwnLeafEncodingError'
  }
}

/** The key the chain's probe answers stand under: the proxy's code as the monitor read it last, or none. */
export const proxyCodeKey = (monitor: Pick<HopsMonitor, 'snapshot'>): string | undefined => {
  const code = monitor.snapshot()?.proxyCode
  return code ? `${code.codeId}:${code.checksum}` : undefined
}

/** The own-funds leaf the proxy checks now, its digest of the sample checked against this node's own (throws `OwnLeafEncodingError`). */
export const ownLeafFormOf = async (deps: { chain: Pick<HopsChain, 'ownLeafProbe'>; deployment: Deployment; monitor: Pick<HopsMonitor, 'snapshot'> }): Promise<OwnLeafForm> => {
  if (!deps.chain.ownLeafProbe) return 'nonce'
  const probe = await deps.chain.ownLeafProbe(proxyCodeKey(deps.monitor))
  if (probe.digest === undefined) return probe.form
  const mine = toHex(ownLeafSample(deps.deployment, deps.deployment.proxy, OWN_LEAF_PROBE_EXPIRY, probe.form === 'slots_used' ? OWN_LEAF_SAMPLE_SLOTS_USED : null))
  if (mine !== probe.digest) throw new OwnLeafEncodingError(probe.form)
  return probe.form
}

/** The `slotsUsed` an own-funds leaf of this form binds: the account's count as read with its nonce (E-108), or none (release B). */
export const slotsUsedOf = (form: OwnLeafForm, account: { slotsUsed: number }): number | null => (form === 'slots_used' ? account.slotsUsed : null)
