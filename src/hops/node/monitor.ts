import { equalBytes, toHex } from '../primitives/bytes'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { AdmissionConfig, isUnknownQuery } from '../../v2/node/contract'
import { HopsChain, ProxyCode, RescueCode } from './chain'
import { HopsConfig, HopsMode, NodeInfo, NodeMimir } from './chainTypes'
import { DEFAULT_PROXY_CHECKSUMS, ProxyBuild, proxyBuildFor, proxyBuildOf, ProxyChecksums, registeredRescueOf } from './proxyBuild'

/**
 * The node's reading of its own place on chain, refreshed every `intervalMs`: the height, the proxy's configuration
 * and mode, the node switches (node mimir, E-2 included), its registry record and whether the registered `attest_vk` is
 * the signer's key. Every gate below answers from the last reading; a reading older than `graceMs` closes them all
 * (`node_state_unknown`), so that the node never attests or votes on stale state.
 */
export type HopsSnapshot = {
  height: number
  /** When the reading was taken (ms). */
  at: number
  config: HopsConfig
  mode: HopsMode
  mimir: NodeMimir
  node?: NodeInfo
  /** The registered `attest_vk` is the signer's key. */
  keyRegistered: boolean
  /** The registered `attest_vk` (hex), if the node is registered. */
  attestVk?: string
  /** `admission_config {}` (pass 14: the two windows and the waits in force); absent on a proxy without the query. */
  admission?: AdmissionConfig
  /**
   * Errata E-10: the code the proxy runs (absent where the chain reader cannot say), and which build that is: by its checksum, else by the
   * rescue lane's registration in the proxy's timelock (proxyBuild.ts).
   */
  proxyCode?: ProxyCode
  proxyBuild?: ProxyBuild
}

/** The proxy runs its rescue build (errata E-10): only exits, sweeps home, Safe-key account calls, headers, holdbacks and reject votes go through. */
export const isRescueBuild = (snapshot: Pick<HopsSnapshot, 'proxyBuild'> | undefined): boolean => snapshot?.proxyBuild === 'rescue'

/**
 * The admission waits in force, in blocks (pass 14, errata E-52): the deposit window, the screened-return window, the unattested
 * wait (`max` of both) and the incident delay, each as set and as in force now. From `admission_config`; a proxy without it has the
 * deposit window of `config` only, no incident reading (the node then treats no window as zero).
 *
 * Errata E-89 (release C): `node_deposit` and `node_return` are the nodes' entry waits in force (node mimir `deposit_delay`,
 * `return_delay`), null while the nodes follow the DAO's window of that kind. A value in force replaces the DAO's window in either
 * direction (7,200 about 12 h, 0 at once) and incident mode stays on top; `effective_*` is the proxy's own answer of that, taken
 * as it is (the proxy applies it at admission). `deposit`, `return` and `unattested` stay the DAO's windows. `effective_unattested`
 * 0 means an unattested return is refused (`UNSCREENED_RETURN`): both effective waits are 0. Own money never waits (I5): no window
 * here applies to it. `node_delay_keys` says whether the proxy has the keys at all (false on release B: no node value, the DAO's
 * windows only).
 */
export type AdmissionWindows = {
  deposit: number; return: number; unattested: number; incident: number
  effective_deposit: number; effective_return: number; effective_unattested: number
  incident_mode: boolean
  node_deposit: number | null; node_return: number | null; node_delay_keys: boolean
}

export const admissionWindows = (snapshot: Pick<HopsSnapshot, 'config' | 'admission'>): AdmissionWindows | undefined => {
  const admission = snapshot.admission
  if (!admission) return undefined
  const deposit = admission.admission_delay_blocks
  const returns = admission.return_delay_blocks ?? deposit
  const effectiveDeposit = admission.effective_delay_blocks
  const effectiveReturn = admission.effective_return_delay_blocks ?? effectiveDeposit
  return {
    deposit, return: returns, unattested: Math.max(deposit, returns), incident: admission.incident_delay_blocks,
    effective_deposit: effectiveDeposit, effective_return: effectiveReturn,
    effective_unattested: admission.unattested_return_delay_blocks ?? Math.max(effectiveDeposit, effectiveReturn),
    incident_mode: admission.incident_mode,
    node_deposit: admission.node_deposit_delay_blocks ?? null, node_return: admission.node_return_delay_blocks ?? null,
    node_delay_keys: admission.node_deposit_delay_blocks !== undefined || admission.node_return_delay_blocks !== undefined,
  }
}

/** Errata E-51: the `account_funding` in force, from `config` (the authority), else `admission_config`; undefined on a build before it. */
export const accountFundingOf = (snapshot: Pick<HopsSnapshot, 'config' | 'admission'>): 'signed' | 'open' | 'create_only' | undefined => {
  const funding = snapshot.config.accountFunding ?? snapshot.admission?.account_funding
  return funding === 'signed' || funding === 'open' || funding === 'create_only' ? funding : undefined
}

/** Node mimir `strict_screening`, as `deposit_status` or the mimir values state it. */
export const strictScreeningOf = (snapshot: Pick<HopsSnapshot, 'mode' | 'mimir'>): boolean => snapshot.mode.strictScreening ?? snapshot.mimir.strictScreening

/** E-2: the switch "pause new private accounts", as the mode answer states it, else from node mimir. */
export const newAccountsPaused = (snapshot: Pick<HopsSnapshot, 'mode' | 'mimir'>): boolean =>
  snapshot.mode.newAccountsPaused ?? snapshot.mimir.pauseNewAccounts

/**
 * Errata E-132 (release C): whether the coin's own solvency Alarm runs, which refuses its deposits and third-party returns while the
 * contract's `open` says true. A coin the mode answer lists (`solvency_alarms`) runs it until the `until` it names; where the proxy cut
 * the list (`solvency_alarms_truncated`) a coin not listed is asked of its lane (`lane { denom }` `alarm_active`, also true in the
 * contract's Alarm, which `depositsOpen` refuses first). Release B lists none and cuts nothing: never. A lane that cannot be read throws.
 */
export const coinSolvencyAlarm = async (snapshot: Pick<HopsSnapshot, 'height' | 'mode'>, denom: string,
  lane?: (denom: string) => Promise<{ alarmActive: boolean }>): Promise<boolean> => {
  const listed = snapshot.mode.solvencyAlarms?.find(alarm => alarm.denom === denom)
  if (listed) return listed.until > snapshot.height
  if (!snapshot.mode.solvencyAlarmsTruncated || !lane) return false
  return (await lane(denom)).alarmActive
}

/**
 * Errata E-129 and E-130 came in one cut with E-132 (release C after the external audit, cb8f5e1): a proxy whose mode answer carries
 * `solvency_alarms` takes `policy_veto` from any sender at a nonce not ahead of the account's, and its rescue build takes the veto. Release
 * B and the release C cuts before (no such field) keep the earlier rule: the current nonce, and no veto under the rescue build.
 */
export const vetoOpen = (snapshot: Pick<HopsSnapshot, 'mode'> | undefined): boolean => snapshot?.mode.solvencyAlarms !== undefined

/** Errata E-132: the first of `denoms` whose own solvency Alarm runs (`coinSolvencyAlarm`), or undefined. */
export const coinInSolvencyAlarm = async (snapshot: Pick<HopsSnapshot, 'height' | 'mode'>, denoms: Iterable<string>,
  lane?: (denom: string) => Promise<{ alarmActive: boolean }>): Promise<string | undefined> => {
  for (const denom of new Set(denoms)) if (await coinSolvencyAlarm(snapshot, denom, lane)) return denom
  return undefined
}

export type GateReason = 'node_state_unknown' | 'node_unregistered' | 'node_standby' | 'node_inactive' | 'attest_key_not_registered' | 'emergency_exit_open'
export type Gate = { open: true } | { open: false; reason: GateReason }

export interface HopsMonitor {
  snapshot(): HopsSnapshot | undefined
  refresh(): Promise<HopsSnapshot>
  /** Attestations, heartbeats, votes and challenges: an active node with its key registered, the emergency exit closed. */
  nodeGate(): Gate
  /** A relay through `signer`: the node gate, and the signer is the operator or a linked relayer account. */
  signerGate(signer: string): Gate
  start(): void
  stop(): void
}

export const createHopsMonitor = (params: {
  chain: HopsChain
  operator: string
  publicKey: () => Uint8Array
  intervalMs?: number
  graceMs?: number
  clock?: () => number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  /** Errata E-10: the checksums of the release and the rescue build (release B's by default; `HOPS_PROXY_*_CHECKSUMS`). */
  checksums?: ProxyChecksums
  /** Errata E-10, T02: how long a reading of the timelock's rescue codes that does not register the proxy's code is used (10 minutes). */
  rescueRereadMs?: number
}): HopsMonitor => {
  const clock = params.clock ?? Date.now
  const checksums = params.checksums ?? DEFAULT_PROXY_CHECKSUMS
  const rescueRereadMs = params.rescueRereadMs ?? 600_000
  const intervalMs = params.intervalMs ?? 15_000
  const graceMs = params.graceMs ?? 120_000
  const metrics = params.metrics ?? noRelayMetrics
  let current: HopsSnapshot | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let reading: Promise<HopsSnapshot> | undefined

  /** `admission_config` (pass 14): a reading that fails loses the windows for this tick, never the node's state (the gates stay as they were). */
  const readAdmission = async (): Promise<AdmissionConfig | undefined> => {
    try {
      return await params.chain.admissionConfig?.()
    } catch (_error) {
      metrics.count('hops.monitor.admission_failed')
      return undefined
    }
  }
  /**
   * Errata E-79: setting a payout is this tooling's rule, not the contract's, and a stolen cold key's `set_payout` shows only here. Status lines, nothing the node acts on: a reading that fails
   * says nothing (and never touches the node's state); a registered node without a payout hears it once a run; a first payout shows; a payout that changes is an alert, since only the cold key moves it.
   */
  let payoutSeen: string | null | undefined
  const watchPayout = async (registered: boolean): Promise<void> => {
    if (!registered) return
    let payout: string | undefined
    try {
      payout = await params.chain.nodePayout(params.operator)
    } catch (_error) {
      metrics.count('hops.monitor.payout_failed')
      return
    }
    if (payout === undefined && payoutSeen === undefined) {
      metrics.count('hops.monitor.payout_not_set')
      params.log?.('HOPS node: no payout address is set: rewards stay held and a bond claim would pay the chain address; set one with the cold key (hops-cli set-payout)')
    }
    if (payout !== undefined && payoutSeen === null) {
      metrics.count('hops.monitor.payout_set')
      params.log?.('HOPS node: a payout address was set: if your cold key did not sign this, it is stolen (hops-cli payout, then the operator guide\'s incidents)')
    }
    if (payout !== undefined && typeof payoutSeen === 'string' && payout !== payoutSeen) {
      metrics.count('hops.monitor.payout_changed')
      params.log?.('HOPS node ALERT: the registered payout address changed: if your cold key did not sign this, it is stolen (hops-cli payout, then the operator guide\'s incidents)')
    }
    payoutSeen = payout ?? null
  }
  /**
   * Errata E-10: the proxy's code. A reading that fails keeps the code of the last reading (a migration is rare, an RPC that is away is not),
   * and never fails the node's reading.
   */
  const readProxyCode = async (): Promise<ProxyCode | undefined> => {
    if (!params.chain.proxyCode) return undefined
    try {
      return await params.chain.proxyCode()
    } catch (_error) {
      metrics.count('hops.monitor.proxy_code_failed')
      return current?.proxyCode
    }
  }
  /**
   * Errata E-10, T02: the rescue codes the proxy's admin (the upgrade timelock) registered, asked only while the proxy runs a code the node
   * does not know by its checksum: at once for a new code or admin, again after `rescueRereadMs` while the code is not registered (a
   * registration after a migration through the delay lane), never again once it is (the timelock never removes a registration). An admin
   * that is no timelock (it refuses the query, or is no contract) registers nothing, asked again on the same terms. Any other failure keeps
   * the last reading of that admin and is asked again at the next reading of the chain.
   */
  let registry: { admin: string; codeId: number; codes: RescueCode[]; at: number } | undefined
  const readRegistry = async (code: ProxyCode | undefined): Promise<readonly RescueCode[]> => {
    if (!code?.admin || !params.chain.rescueCodes || proxyBuildOf(code.checksum, checksums) !== 'unknown') return []
    const last = registry?.admin === code.admin ? registry : undefined
    if (last && (registeredRescueOf(code, last.codes) || (last.codeId === code.codeId && clock() - last.at < rescueRereadMs))) return last.codes
    try {
      const codes = await params.chain.rescueCodes(code.admin)
      registry = { admin: code.admin, codeId: code.codeId, codes, at: clock() }
      return codes
    } catch (error) {
      if (isUnknownQuery(error) || (error instanceof Error && /no such contract|No contract found|contract.{0,80}not found/i.test(error.message))) {
        metrics.count('hops.monitor.rescue_codes_none')
        registry = { admin: code.admin, codeId: code.codeId, codes: [], at: clock() }
        return []
      }
      metrics.count('hops.monitor.rescue_codes_failed')
      return last?.codes ?? []
    }
  }
  const read = async (): Promise<HopsSnapshot> => {
    const [height, config, mode, mimir, node, keys, admission, proxyCode] = await Promise.all([
      params.chain.height(), params.chain.config(), params.chain.mode(), params.chain.mimir(), params.chain.node(params.operator),
      params.chain.nodeKeys(params.operator), readAdmission(), readProxyCode(),
    ])
    const registered = await readRegistry(proxyCode)
    await watchPayout(!!keys)
    return { height, at: clock(), config, mode, mimir, ...(node ? { node } : {}), keyRegistered: !!keys && equalBytes(keys.attestVk, params.publicKey()),
      ...(keys ? { attestVk: toHex(keys.attestVk) } : {}), ...(admission ? { admission } : {}),
      ...(proxyCode ? { proxyCode } : {}), proxyBuild: proxyBuildFor(proxyCode, checksums, registered) }
  }
  /** One line when the build changes (and at the first reading of a build other than the release build). */
  const noteBuild = (previous: HopsSnapshot | undefined, snapshot: HopsSnapshot) => {
    const before = previous?.proxyBuild ?? 'release'
    if (snapshot.proxyBuild === before && previous?.proxyCode?.codeId === snapshot.proxyCode?.codeId) return
    if (snapshot.proxyBuild === 'rescue') {
      metrics.count('hops.monitor.proxy_rescue_build')
      const registered = proxyBuildOf(snapshot.proxyCode?.checksum, checksums) === 'unknown' ? ', registered in the timelock\'s rescue lane' : ''
      params.log?.(`HOPS node ALERT: the proxy runs its rescue build (code ${snapshot.proxyCode?.codeId}${registered}): the node now offers only what that build takes (exits, sweeps home, Safe-key account calls, headers, holdbacks, reject votes); no deposit, return, relay of other messages, return kit or drive`)
    } else if (snapshot.proxyBuild === 'unknown' && snapshot.proxyCode) {
      metrics.count('hops.monitor.proxy_build_unknown')
      params.log?.(`HOPS node: the proxy runs code ${snapshot.proxyCode.codeId} with a checksum this node does not know as the release or the rescue build, and its timelock has not registered it for the rescue lane; it serves as under the release build (HOPS_PROXY_RELEASE_CHECKSUMS / HOPS_PROXY_RESCUE_CHECKSUMS name it)`)
    } else if (before !== 'release' && snapshot.proxyBuild === 'release') {
      params.log?.(`HOPS node: the proxy runs its release build again (code ${snapshot.proxyCode?.codeId})`)
    }
  }

  /**
   * Errata E-132: one line when a coin's own solvency Alarm starts and when it is no longer listed, and one when the proxy's list is cut
   * (status lines; the gates read the snapshot itself).
   */
  const noteSolvency = (previous: HopsSnapshot | undefined, snapshot: HopsSnapshot) => {
    const before = new Map((previous?.mode.solvencyAlarms ?? []).map(alarm => [alarm.denom, alarm]))
    const now = new Map((snapshot.mode.solvencyAlarms ?? []).map(alarm => [alarm.denom, alarm]))
    for (const [denom, alarm] of now) {
      if (before.get(denom)?.until === alarm.until) continue
      metrics.count('hops.monitor.solvency_alarm')
      params.log?.(`HOPS node ALERT: the proxy holds less ${denom} than it owes: its own solvency Alarm runs until height ${alarm.until} (activation ${alarm.activations} of its episode); its deposits and third-party returns are refused, its instant lane is halved and its queue items wait (errata E-132)`)
    }
    // The node reads no events: it tells how a coin's Alarm left the list by the height. Run out (its `until` reached): the coin's
    // episode stays open until a covered `check_solvency` ends it (event `hops_solvency_episode_end`, E-132 (8)); a shortfall before then
    // raises its next activation. Before its `until`: the DAO's `dao_alarm { on: false }` ended every coin's Alarm and episode (E-132 (7)),
    // or, where the list is cut, the coin is no longer among the records read (its lane answers for it).
    for (const [denom, alarm] of before) {
      if (now.has(denom)) continue
      const how = snapshot.height >= alarm.until ? `ran out at height ${alarm.until}; its shortfall episode ends at the next covered check (hops_solvency_episode_end)`
        : snapshot.mode.solvencyAlarmsTruncated ? 'is no longer among the coin records the proxy reads; its lane answers for it'
          : `ended before height ${alarm.until}: the DAO switched the Alarm off, which ends every coin's Alarm and episode`
      params.log?.(`HOPS node: ${denom}'s own solvency Alarm is no longer listed: it ${how}`)
    }
    if (snapshot.mode.solvencyAlarmsTruncated && !previous?.mode.solvencyAlarmsTruncated) {
      metrics.count('hops.monitor.solvency_alarms_truncated')
      params.log?.('HOPS node: the proxy\'s list of coin solvency Alarms is cut (more coin records than it reads); a coin not listed is asked of its lane')
    }
  }

  const refresh = (): Promise<HopsSnapshot> => {
    reading ??= read().then(snapshot => {
      const wasKey = current?.keyRegistered
      // E-30: another attest_vk is a new key generation; every root signed under the old one is dead (clients ask again).
      if (current?.attestVk !== undefined && snapshot.attestVk !== undefined && current.attestVk !== snapshot.attestVk) {
        metrics.count('hops.monitor.attest_key_rotated')
        params.log?.('HOPS node: the registered attest_vk changed (a new key generation): attestations under the old key are dead; clients ask again')
      }
      noteBuild(current, snapshot)
      noteSolvency(current, snapshot)
      current = snapshot
      metrics.count('hops.monitor.ok')
      if (wasKey !== snapshot.keyRegistered && !snapshot.keyRegistered) params.log?.('HOPS node: the registered attest_vk is not this signer\'s key; attestations and votes stay closed')
      return snapshot
    }, error => {
      metrics.count('hops.monitor.failed')
      throw error
    }).finally(() => { reading = undefined })
    return reading
  }

  const fresh = (): HopsSnapshot | undefined => (current && clock() - current.at <= graceMs ? current : undefined)

  const nodeGate = (): Gate => {
    const snapshot = fresh()
    if (!snapshot) return { open: false, reason: 'node_state_unknown' }
    if (!snapshot.node) return { open: false, reason: 'node_unregistered' }
    if (!snapshot.node.active) return { open: false, reason: snapshot.node.standby ? 'node_standby' : 'node_inactive' }
    if (!snapshot.keyRegistered) return { open: false, reason: 'attest_key_not_registered' }
    if (snapshot.mode.emergencyExitOpen) return { open: false, reason: 'emergency_exit_open' }
    return { open: true }
  }

  return {
    snapshot: () => current,
    refresh,
    nodeGate,
    signerGate(signer) {
      const gate = nodeGate()
      if (gate.open === false) return gate
      const node = current!.node!
      const linked = signer === node.operator || node.relayers.some(relayer => relayer.address === signer && relayer.linked)
      return linked ? gate : { open: false, reason: 'node_inactive' }
    },
    start() {
      if (timer) return
      timer = setInterval(() => { refresh().catch(() => undefined) }, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
