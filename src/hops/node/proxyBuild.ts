import { isRecord } from '../primitives/bytes'
import type { ProxyCode, RescueCode } from './chain'
import { HopsSubmitter, resolveTx, SIMULATION_REFUSED, SubmissionFailedError, TxMessage } from './submitter'

/**
 * Which build of the proxy answers at the proxy's address (errata E-10): the release build, or the rescue build the DAO migrates to when
 * the release build must stop (it only lets money out). Both answer `mode`, `config` and cw2 alike; only the code tells them apart, so the
 * node reads the contract's code (`proxyCode`) and compares its checksum with the checksums it knows. A code it does not know by its
 * checksum is still the rescue build where the proxy's admin, the upgrade timelock, registered it for its rescue lane (T02, `rescue_codes`:
 * the DAO registers only the proxy's rescue build there, and the rescue lane migrates only to such a code). Anything else is `unknown`: the
 * node then behaves as with the release build (the proxy refuses what its build refuses; nothing is lost but a simulation).
 */
export type ProxyBuild = 'release' | 'rescue' | 'unknown'

/** Release B as stored on 2026-11-02 (code 203): the proxy's checksum (launch-strict values.json). */
export const RELEASE_B_PROXY_CHECKSUM = '55e0f604ab44de34054cde013d89fe30744c0fae61c9ff667e68e96614be9e97'
/** Release B's rescue build (code 204), the same source with the `rescue` feature. */
export const RESCUE_B_PROXY_CHECKSUM = '7e9e3df8bd72200cade47cf2c587e14665f7bd66071a5e00fd244fe5e1e1326a'

export type ProxyChecksums = { release: readonly string[]; rescue: readonly string[] }
/**
 * The checksums a node knows without a setting: release B's pair. `HOPS_PROXY_RELEASE_CHECKSUMS` / `HOPS_PROXY_RESCUE_CHECKSUMS` add more (the
 * store record's values); a rescue build the proxy's timelock registered needs none (`proxyBuildFor`).
 */
export const DEFAULT_PROXY_CHECKSUMS: ProxyChecksums = { release: [RELEASE_B_PROXY_CHECKSUM], rescue: [RESCUE_B_PROXY_CHECKSUM] }

export const proxyBuildOf = (checksum: string | undefined, checksums: ProxyChecksums = DEFAULT_PROXY_CHECKSUMS): ProxyBuild => {
  if (checksum === undefined) return 'unknown'
  const value = checksum.toLowerCase()
  if (checksums.rescue.includes(value)) return 'rescue'
  if (checksums.release.includes(value)) return 'release'
  return 'unknown'
}

/** Errata E-10, T02: the proxy runs a code its timelock registered for the rescue lane (the code id with the checksum the timelock checked). */
export const registeredRescueOf = (code: Pick<ProxyCode, 'codeId' | 'checksum'>, registered: readonly RescueCode[]): boolean =>
  registered.some(entry => entry.codeId === code.codeId && entry.checksum === code.checksum.toLowerCase())

/**
 * The build: by the checksums the node knows first (the store record's values win), then, for a code they do not name, by the timelock's
 * registration of the rescue lane. A registered code the node knows as the release build stays the release build.
 */
export const proxyBuildFor = (code: ProxyCode | undefined, checksums: ProxyChecksums, registered: readonly RescueCode[] = []): ProxyBuild => {
  const byChecksum = proxyBuildOf(code?.checksum, checksums)
  if (byChecksum !== 'unknown' || !code) return byChecksum
  return registeredRescueOf(code, registered) ? 'rescue' : 'unknown'
}

/** The proxy's own messages the rescue build takes (hops-proxy contract.rs `rescue_allows`); everything else it refuses (`Unauthorized`). */
const RESCUE_MESSAGES: ReadonlySet<string> = new Set([
  'exit_lock', 'exit_reveal', 'lineage_audit', 'queue_redirect_home', 'queue_audit_release', 'expire_challenge', 'sweep_home_request', 'sweep_home',
  'cancel_pending_deposit', 'reject_pending_deposit', 'finalize_holdback', 'claim_holdback', 'header_commit', 'header_reveal', 'check_solvency',
])
/** `node { … }` under the rescue build: a node's and a delegator's way out only (E-77). */
const RESCUE_NODE_MESSAGES: ReadonlySet<string> = new Set(['unbond', 'claim', 'set_payout', 'claim_rewards', 'undelegate', 'claim_undelegated', 'claim_delegation_rewards'])

/**
 * Rescue build options. `policyVeto`: errata E-129 (release C's cut of cb8f5e1, `vetoOpen`): that rescue build also takes `policy_veto`,
 * so a re-key waiting when the DAO switched to it can still be stopped; release B's rescue code 204 and the release C cuts before refuse it.
 */
export type RescueRules = { policyVeto?: boolean }

/** Whether the rescue build takes this proxy message: an exit, a sweep home, a Safe-key account call, a header, a holdback, a node's exit (and E-129's veto). */
export const rescueAllows = (message: Record<string, unknown>, rules: RescueRules = {}): boolean => {
  const variants = Object.keys(message)
  if (variants.length !== 1) return false
  const [variant] = variants
  const body = message[variant]
  if (variant === 'account_call') return isRecord(body) && body.key === 'safe'
  if (variant === 'policy_veto') return rules.policyVeto === true
  if (variant === 'node') {
    if (!isRecord(body) || Object.keys(body).length !== 1) return false
    return RESCUE_NODE_MESSAGES.has(Object.keys(body)[0])
  }
  return RESCUE_MESSAGES.has(variant)
}

/** The first message of a transaction to the proxy that the rescue build refuses, by its variant; undefined when it takes them all. */
export const rescueRefused = (messages: TxMessage[], proxy: string, rules: RescueRules = {}): string | undefined => {
  for (const { contract, msg } of resolveTx(messages, proxy).resolved) {
    if (contract !== proxy) continue
    if (!rescueAllows(msg, rules)) {
      const [variant] = Object.keys(msg)
      return variant === 'node' && isRecord(msg.node) ? `node.${Object.keys(msg.node)[0]}` : variant
    }
  }
  return undefined
}

/**
 * The node's submitter, refusing before anything is signed or paid what the rescue build would refuse while the proxy runs it: one place
 * for every sender of the node (relays, cranks, votes, heartbeats, return kits, drive), on top of each one's own refusal. The refusal is
 * the chain's own answer in a simulation (`SIMULATION_REFUSED`, `Unauthorized`), so callers treat it as a refused transaction.
 */
export const rescueGuarded = (submitter: HopsSubmitter, proxy: string, build: () => ProxyBuild, rules: () => RescueRules = () => ({})): HopsSubmitter => {
  const check = (messages: TxMessage[]) => {
    if (build() !== 'rescue') return
    const refused = rescueRefused(messages, proxy, rules())
    if (refused) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, `the proxy runs its rescue build, which refuses ${refused}: Unauthorized`)
  }
  return {
    get address() { return submitter.address },
    submit: async (messages, options) => {
      check(messages)
      return submitter.submit(messages, options)
    },
    ...(submitter.simulate ? {
      simulate: async (messages: TxMessage[], options?: { funds?: Array<{ denom: string; amount: string }>; memo?: string }) => {
        check(messages)
        return submitter.simulate!(messages, options)
      },
    } : {}),
  }
}
