import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { NodeMonitor } from './state'

/**
 * relayers.rs: an emergency exit opens after 100,800 blocks without activity
 * and an idle node can be evicted after 201,600. The launch kit recommends
 * 4,800 (about 8 h) for margin within every 14,400-block reward epoch (N4). Since
 * D16 this is the operator's ceiling: the chain's ready window asks for more
 * (at most half of it between heartbeats: `heartbeatDueBlocks`).
 */
export const DEFAULT_HEARTBEAT_BLOCKS = 4_800
/** Below one 14,400-block reward epoch (N4), with room for the check interval: at most 12,000. */
export const MAX_HEARTBEAT_BLOCKS = 12_000
/** R6: alert when activity lags by more than 28,800 blocks. */
export const DEFAULT_ACTIVITY_ALERT_BLOCKS = 28_800
/**
 * k-network node rewards pay a stipend per epoch of 14,400 blocks
 * (`height / 14,400`) to every node active in it: one heartbeat early in each
 * epoch keeps the node present in all of them.
 */
export const REWARD_EPOCH_BLOCKS = 14_400

/**
 * Blocks after the node's last activity at which a heartbeat is due: the
 * configured interval, but never more than half the contract's
 * emergency-exit window (read from `node_registry`), so an instance with
 * short windows is kept alive too, and (D16, review observation O1) never more
 * than half the churn's ready window (read from `churn_status`: 2,400 of the
 * launch window of 4,800). A node is ready, and keeps its slot or can take
 * one, only while its last activity is within that window when a churn judges
 * it; a heartbeat sent only once the window has passed leaves a gap in every
 * cycle in which a churn moves the node out. Derived from the chain, never a
 * number of this software's own: the DAO can change the window.
 */
export const heartbeatDueBlocks = (
  heartbeatBlocks: number, emergencyExitBlocks: number | undefined, readyWindowBlocks?: number,
): number => {
  let due = heartbeatBlocks
  if (emergencyExitBlocks !== undefined && emergencyExitBlocks > 0) due = Math.min(due, Math.max(1, Math.floor(emergencyExitBlocks / 2)))
  if (readyWindowBlocks !== undefined && readyWindowBlocks > 0) due = Math.min(due, Math.max(1, Math.floor(readyWindowBlocks / 2)))
  return due
}

export type HeartbeatPlan = {
  due: boolean
  /** Blocks after the last activity at which the interval rule asks for one. */
  dueBlocks: number
  /** Which rule asks for it: `interval`, `epoch` (an active node's early heartbeat in a reward epoch it has no activity in) or `window`. */
  because?: 'interval' | 'epoch' | 'window'
}

/**
 * Whether a heartbeat is due for a node last active at `lastActiveHeight`, by the first of these rules that holds:
 *
 * - `interval`: its last activity is `heartbeatDueBlocks` old, or it has none;
 * - `epoch` (an active node only: a standby heartbeat is no presence in the reward epoch): the reward epoch (k-network, 14,400
 *   blocks) has changed since its last activity, so it is present early in every one;
 * - `window` (D16): the last window before the next churn's due height has begun and the node's last activity is older than
 *   it. A standby node is a candidate of that churn, and a member is kept at it, only with a relay or heartbeat inside that
 *   window (`last + window >= due`; a heartbeat after the due height and before the churn runs counts too), so one is sent at the
 *   first check of the window and, until the churn runs, whenever the last one is older than it. With the interval above this
 *   holds without the rule; the rule is what makes it certain (a failed heartbeat, a pause, a changed window).
 */
export const heartbeatPlan = (params: {
  height: number
  lastActiveHeight: number | undefined
  heartbeatBlocks: number
  emergencyExitBlocks?: number
  /** The churn's ready window and the next due height (`churn_status`); absent on a build without churn. */
  readyWindowBlocks?: number
  nextChurnHeight?: number
  /** The reward epoch length, 0 or absent for no epoch rule. */
  epochBlocks?: number
  active: boolean
}): HeartbeatPlan => {
  const dueBlocks = heartbeatDueBlocks(params.heartbeatBlocks, params.emergencyExitBlocks, params.readyWindowBlocks)
  const last = params.lastActiveHeight
  if (last === undefined || params.height - last >= dueBlocks) return { due: true, dueBlocks, because: 'interval' }
  const epoch = params.epochBlocks ?? 0
  if (params.active && epoch > 0 && Math.floor(last / epoch) < Math.floor(params.height / epoch)) return { due: true, dueBlocks, because: 'epoch' }
  if (params.readyWindowBlocks !== undefined && params.nextChurnHeight !== undefined) {
    const windowStart = params.nextChurnHeight - params.readyWindowBlocks
    if (params.height >= windowStart && last < windowStart) return { due: true, dueBlocks, because: 'window' }
  }
  return { due: false, dueBlocks }
}

export type HeartbeatSigner = {
  address: string
  /** Sends `{"node":{"heartbeat":{}}}` through this signer's own queue. */
  heartbeat(): Promise<{ transactionHash: string }>
}

export type HeartbeatJob = {
  /** One check; resolves with what it did (for tests and logs). */
  tick(): Promise<'sent' | 'not_due' | 'not_serving' | 'no_state' | 'failed' | 'busy'>
  start(): void
  stop(): void
}

/**
 * The node's heartbeats (R6, D16): when its last activity is `heartbeatDueBlocks`
 * old (the configured `heartbeatBlocks`, at most half the contract's
 * emergency-exit window and half the churn's ready window), early in every
 * reward epoch an active node has not been active in yet, and (D16) once the
 * last window before each churn's due height has begun and the last activity
 * is older than it (`heartbeatPlan`). A heartbeat is sent only while this node
 * actually serves requests, or waits on standby ready to serve (node duty 5):
 * its node is registered and active or on standby, a signer is linked and
 * `canServe` (screening and gas policy) holds. A node on standby heartbeats
 * all the same: that is what keeps it ready, a candidate of the next churn
 * and away from idle eviction. It goes through a signer's normal queue, so it
 * never races a relay for the account sequence. Alerts are fixed-text log
 * lines, at most one per kind and hour.
 */
export const createHeartbeatJob = (params: {
  monitor: NodeMonitor
  signers: HeartbeatSigner[]
  heartbeatBlocks?: number
  alertBlocks?: number
  /** Also send one when the node has no activity in the current epoch (0 disables). */
  epochBlocks?: number
  intervalMs?: number
  canServe?: () => boolean
  log?: (line: string) => void
  metrics?: V2RelayMetrics
  clock?: () => number
}): HeartbeatJob => {
  const heartbeatBlocks = params.heartbeatBlocks ?? DEFAULT_HEARTBEAT_BLOCKS
  const alertBlocks = params.alertBlocks ?? DEFAULT_ACTIVITY_ALERT_BLOCKS
  const intervalMs = params.intervalMs ?? 15 * 60_000
  const epochBlocks = params.epochBlocks ?? REWARD_EPOCH_BLOCKS
  if (!Number.isSafeInteger(epochBlocks) || epochBlocks < 0 ||
      !Number.isSafeInteger(heartbeatBlocks) || heartbeatBlocks < 100 || heartbeatBlocks > MAX_HEARTBEAT_BLOCKS ||
      !Number.isSafeInteger(alertBlocks) || alertBlocks < heartbeatBlocks ||
      !Number.isSafeInteger(intervalMs) || intervalMs < 10_000 || intervalMs > 3_600_000 || params.signers.length < 1) {
    throw new Error('Invalid node heartbeat settings')
  }
  const log = params.log ?? (line => console.warn(line))
  const metrics = params.metrics ?? noRelayMetrics
  const clock = params.clock ?? Date.now
  const canServe = params.canServe ?? (() => true)
  const alerted = new Map<string, number>()
  const alert = (kind: string, line: string) => {
    const now = clock()
    if (now - (alerted.get(kind) ?? -Infinity) < 3_600_000) return
    alerted.set(kind, now)
    log(line)
  }
  let running = false
  let timer: ReturnType<typeof setInterval> | undefined
  let rotation = 0

  const tick: HeartbeatJob['tick'] = async () => {
    if (running) return 'busy'
    running = true
    try {
      let snapshot
      try { snapshot = await params.monitor.refresh() } catch (_error) { snapshot = params.monitor.snapshot() }
      if (!snapshot) {
        metrics.count('node.heartbeat.no_state')
        return 'no_state'
      }
      const networkLag = snapshot.height - snapshot.registry.lastActivityHeight
      if (networkLag > alertBlocks) {
        alert('network', `Relayer nodes: no node relayed or sent a heartbeat for ${networkLag} blocks (emergency exit at height ${snapshot.registry.emergencyExitHeight})`)
      }
      const ownLag = snapshot.lastActiveHeight === undefined ? undefined : snapshot.height - snapshot.lastActiveHeight
      if (ownLag !== undefined && ownLag > alertBlocks) {
        alert('own', `Relayer node: this node's last activity is ${ownLag} blocks old`)
      }
      // D16: a node that is ready only if it keeps heartbeating, whether it holds a slot or waits for one.
      if ((snapshot.active || snapshot.standby) && snapshot.ready === false) {
        alert('ready', snapshot.active
          ? 'Relayer node: this node is not ready (no relay or heartbeat within the ready window); a churn moves it to standby unless one lands first'
          : 'Relayer node: this node is on standby and not ready (no relay or heartbeat within the ready window); it cannot take a slot at a churn until one lands')
      }
      // A node on standby heartbeats too, from the signers that are linked to it (none is active then).
      const linked = params.signers.filter(signer => params.monitor.signerState(signer.address)?.linked)
      if (!(snapshot.active || snapshot.standby) || linked.length === 0 || !canServe()) {
        metrics.count('node.heartbeat.not_serving')
        return 'not_serving'
      }
      // The contract's own windows where it names them: its reward epoch (k-network), at most half its
      // emergency-exit window between heartbeats (instances with short windows), and (D16) at most half the
      // churn's ready window, and one inside the last window before each churn's due height.
      const plan = heartbeatPlan({
        height: snapshot.height, lastActiveHeight: snapshot.lastActiveHeight, heartbeatBlocks,
        emergencyExitBlocks: snapshot.registry.emergencyExitBlocks,
        ...(snapshot.churn ? { readyWindowBlocks: snapshot.churn.params.ready_window_blocks, nextChurnHeight: snapshot.churn.next_churn_height } : {}),
        epochBlocks: epochBlocks === 0 ? 0 : snapshot.rewardEpochBlocks ?? epochBlocks, active: snapshot.active,
      })
      if (!plan.due) return 'not_due'
      // Spread heartbeats over the linked signers.
      const signer = linked[rotation++ % linked.length]
      try {
        await signer.heartbeat()
        metrics.count('node.heartbeat.sent')
        if (plan.because === 'window') metrics.count('node.heartbeat.sent_for_churn')
        log(`Relayer node heartbeat sent at height ${snapshot.height}${snapshot.standby ? ' (standby)' : ''}`)
        await params.monitor.refresh().catch(() => undefined)
        return 'sent'
      } catch (_error) {
        metrics.count('node.heartbeat.failed')
        alert('failed', 'Relayer node heartbeat failed; it is retried at the next check')
        return 'failed'
      }
    } finally {
      running = false
    }
  }
  return {
    tick,
    start() {
      if (timer) return
      timer = setInterval(() => { void tick() }, intervalMs)
      timer.unref?.()
      // A first check soon after startup, so a restart never delays a due heartbeat by a whole interval.
      const first = setTimeout(() => { void tick() }, Math.min(30_000, intervalMs))
      first.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
