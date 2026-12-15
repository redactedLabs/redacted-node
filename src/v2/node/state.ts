import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { NodeChainReader } from './chain'
import { ChainConfirmer } from './confirm'
import { AdmissionConfig, ChurnEvent, ChurnMove, churnMoveOf, ChurnStatus, DepositStatus, NodeCoin, NodeMimir, NodeRecord, signerLinked } from './contract'

export type NodeSignerState = {
  address: string
  /** The operator itself, or listed by the operator and consenting (`set_operator`). */
  linked: boolean
  /** Linked to this operator's node while that node is active. */
  active: boolean
}

export type NodeSnapshot = {
  /** Local time of the reading. */
  at: number
  height: number
  operator: string
  registered: boolean
  /** The contract's verdict: a member of the active set (D16) with active status and at least the current minimum bond. */
  active: boolean
  /**
   * D16: registered with at least the minimum stake but outside the active set, waiting for a churn (the contract's `standby`).
   * It sends heartbeats and serves nothing. False on a build without churn.
   */
  standby: boolean
  /** D16: the contract's `ready` (a relay or heartbeat within the ready window); undefined on a build without churn. */
  ready?: boolean
  /** D16: the height the node last joined the active set (the contract's `active_since`); undefined outside it. */
  activeSince?: number
  status: 'active' | 'unbonding' | 'removed' | 'unregistered'
  endpoint: string
  attestationPubkey?: string
  /** The registered attestation key equals this node's local key. */
  attestationKeyMatches: boolean
  lastActiveHeight?: number
  bond?: NodeCoin
  registry: {
    minimumBond: NodeCoin
    lastActivityHeight: number
    emergencyExitHeight: number
    emergencyExitOpen: boolean
    maxAttestationValidityBlocks: number
    /** The contract's emergency-exit window (`params.emergency_exit_blocks`). */
    emergencyExitBlocks?: number
  }
  /** k-network reward epoch length from the contract; undefined without node rewards. */
  rewardEpochBlocks?: number
  signers: NodeSignerState[]
  /** k-network node mimir values; undefined on a contract without node mimir (K-launch). */
  mimir?: NodeMimir
  /** k-network deposit switches (guardian pause, mimir pause, cap, exit); undefined without them. */
  depositStatus?: DepositStatus
  /** D10 deposit admission window: the queue, its release height, pauses and incident mode; undefined without it. */
  admission?: AdmissionConfig
  /** D16 churn: the parameters, the last and next churn height and whether it is due; undefined on a build without churn. */
  churn?: ChurnStatus
  /**
   * Node queries the contract answered it does not have in this reading
   * (`node_mimir`, `deposit_status`, `node_reward_pool`, `admission_config`,
   * `churn_status`): the reading went without them. Never on the pinned
   * K-network build, whose readings fail instead.
   */
  absentQueries?: string[]
  /**
   * Strict screening as an independent read failover reported it in this
   * reading: true or false, null when a failover is configured but none
   * answered (then strict is assumed), undefined without one (REDACTED_RPC alone).
   */
  failoverStrict?: boolean | null
}

/**
 * Strict screening demanded by the chain (node mimir `strict_screening` or
 * `deposit_status`), as REDACTED_RPC or an independent read failover reports it: a
 * disagreement, or a configured failover that did not answer, means strict
 * (audit: one RPC's answer could switch it off).
 */
export const chainStrictScreening = (snapshot: NodeSnapshot | undefined): boolean =>
  snapshot?.depositStatus?.strict_screening === true || snapshot?.mimir?.strict_screening === 1 ||
  snapshot?.failoverStrict === true || snapshot?.failoverStrict === null

/** Thrown when the pinned K-network build does not answer a node query: the reading fails. */
export const NODE_QUERIES_UNANSWERED = 'K mode: the pinned K-network build did not answer'

/** One reading of the node's on-chain state (three queries, up to seven on the node-network contract). */
export const readNodeSnapshot = async (params: {
  reader: NodeChainReader
  operator: string
  signers: string[]
  /** Base64 of the local 33-byte attestation key. */
  attestationPubkey: string
  /**
   * The pinned K-network build runs (REDACTED_NODE_PROXY_CODE_CHECKSUM, checked at
   * start): it has `node_mimir`, `deposit_status` and `node_reward_pool`,
   * so any error on them fails the reading (grace period, then
   * node_state_unknown), never a reading without the strict and pause switches.
   */
  requireNodeQueries?: boolean
  /** The independent read failovers: strict screening is read there too (absent or none configured: REDACTED_RPC alone). */
  confirmer?: ChainConfirmer
  clock?: () => number
}): Promise<NodeSnapshot> => {
  const clock = params.clock ?? Date.now
  const [height, registry, node, mimir, depositStatus, rewardEpochBlocks, admission, churn] = await Promise.all([
    params.reader.height(), params.reader.registry(), params.reader.node(params.operator), params.reader.mimir(),
    params.reader.depositStatus(), params.reader.rewardEpochBlocks ? params.reader.rewardEpochBlocks() : undefined,
    params.reader.admissionConfig ? params.reader.admissionConfig() : undefined,
    params.reader.churnStatus ? params.reader.churnStatus() : undefined,
  ])
  const absentQueries = [
    ...(mimir === undefined ? ['node_mimir'] : []),
    ...(depositStatus === undefined ? ['deposit_status'] : []),
    ...(params.reader.rewardEpochBlocks && rewardEpochBlocks === undefined ? ['node_reward_pool'] : []),
    ...(params.reader.admissionConfig && admission === undefined ? ['admission_config'] : []),
    ...(params.reader.churnStatus && churn === undefined ? ['churn_status'] : []),
  ]
  if (params.requireNodeQueries && absentQueries.length) {
    throw new Error(`${NODE_QUERIES_UNANSWERED} ${absentQueries.join(', ')}`)
  }
  // Strict screening confirmed on an independent failover: undefined (none answered) is kept as null.
  const failoverStrict = params.confirmer && params.confirmer.configured > 0
    ? (await params.confirmer.strictScreening(params.requireNodeQueries === true)) ?? null
    : undefined
  // `node {address}` resolves a linked relayer to its operator: only the
  // operator's own record counts here.
  const own: NodeRecord | undefined = node && node.operator === params.operator ? node : undefined
  return {
    at: clock(),
    height,
    operator: params.operator,
    registered: own !== undefined,
    active: own?.active === true,
    standby: own?.standby === true,
    ...(own?.ready !== undefined ? { ready: own.ready } : {}),
    ...(own?.active_since !== undefined ? { activeSince: own.active_since } : {}),
    status: own ? own.status.kind : 'unregistered',
    endpoint: own?.endpoint ?? '',
    attestationPubkey: own?.attestation_pubkey,
    attestationKeyMatches: own !== undefined && own.attestation_pubkey === params.attestationPubkey,
    lastActiveHeight: own?.last_active_height,
    bond: own?.bond,
    registry: {
      minimumBond: registry.params.bond,
      lastActivityHeight: registry.last_activity_height,
      emergencyExitHeight: registry.emergency_exit_height,
      emergencyExitOpen: registry.emergency_exit_open,
      maxAttestationValidityBlocks: registry.max_attestation_validity_blocks,
      emergencyExitBlocks: registry.params.emergency_exit_blocks,
    },
    ...(rewardEpochBlocks !== undefined ? { rewardEpochBlocks } : {}),
    signers: params.signers.map(address => {
      const linked = own !== undefined && signerLinked(own, address)
      return { address, linked, active: linked && own!.active }
    }),
    ...(mimir ? { mimir } : {}),
    ...(depositStatus ? { depositStatus } : {}),
    ...(admission ? { admission } : {}),
    ...(churn ? { churn } : {}),
    ...(absentQueries.length ? { absentQueries } : {}),
    ...(failoverStrict !== undefined ? { failoverStrict } : {}),
  }
}

/**
 * Why this node can neither serve nor stand by; empty when it can: active, or (D16) on standby, which is no
 * problem: a registered node outside the active set starts, sends heartbeats and waits for a churn. Signers
 * are named by index (s0 is the primary), like the metrics, never by address.
 */
export const nodeProblems = (snapshot: NodeSnapshot): string[] => {
  const problems: string[] = []
  if (!snapshot.registered) return ['the operator has no node record']
  if (!snapshot.active && !snapshot.standby) {
    problems.push(`the node is not active (status ${snapshot.status}, or its bond is below the minimum)`)
  }
  snapshot.signers.forEach((signer, index) => {
    if (!signer.linked) problems.push(`signer s${index} is not the operator or a linked relayer of this node`)
  })
  if (!snapshot.attestationKeyMatches) problems.push('the registered attestation key differs from the local attestation key')
  return problems
}

/** Startup gate (R5): refuse to run unless every signer is linked to the node, which is active or (D16) on standby. */
export const assertNodeReady = (snapshot: NodeSnapshot): void => {
  const problems = nodeProblems(snapshot)
  if (problems.length) throw new Error(`Relayer node is not ready: ${problems.join('; ')}`)
}

/**
 * D16: a node on standby answers every route that relays, attests, quotes or votes with `503` and this code, a calm
 * message and nothing done: the contract would refuse it as a non-active node's anyway, and a client moves to another node.
 */
export const NODE_STANDBY_CODE = 'NODE_STANDBY'
export const NODE_STANDBY_ERROR = 'This node is on standby right now and serves no requests. Nothing was submitted or signed. Try another node.'

export type NodeGate = { open: true } | {
  open: false
  reason: 'node_inactive' | 'node_standby' | 'node_state_unknown' | 'emergency_exit_open' | 'attestation_key_mismatch' | 'deposits_paused'
    | 'deposit_cap_reached' | 'registrations_paused'
}

export type NodeMonitor = {
  refresh(): Promise<NodeSnapshot>
  /** The last successful reading while it is within the grace period. */
  snapshot(): NodeSnapshot | undefined
  /** Relays through this signer are open. */
  signerGate(address: string): NodeGate
  /** Deposit attestations are open. */
  attestationGate(): NodeGate
  /**
   * D16: the last verified reading shows this node registered and on standby: it relays, attests, quotes and votes for no
   * one until a churn gives it a slot, and its routes answer `NODE_STANDBY`.
   */
  standby(): boolean
  /**
   * D16: this node's last move into or out of the active set that the monitor read from a `churn` event (the latest churn's, at
   * start, and every later one while it runs); undefined when none named this node since. Informational: nothing gates on it.
   */
  lastMove(): ChurnMove | undefined
  /**
   * Sponsored registrations (`register_control`) are open: closed only while
   * node mimir `pause_registrations` is 1 (D2), which refuses nothing else.
   * The relay also reads `registration_status` right before it signs; this
   * is the early answer from the last reading. Open without a reading: the
   * signer gate closes every relay then.
   */
  registrationGate(): NodeGate
  signerState(address: string): NodeSignerState | undefined
  start(): void
  stop(): void
}

/**
 * Re-reads node state on an interval (R5: closes relaying when a signer is
 * not linked to an active node). A failed reading keeps the last verified one
 * for `graceMs`; after that the node counts as unknown and nothing is served.
 * Logs only transitions, with fixed text and signer indexes.
 */
export const createNodeMonitor = (params: {
  read: () => Promise<NodeSnapshot>
  intervalMs: number
  graceMs: number
  clock?: () => number
  log?: (line: string) => void
  metrics?: V2RelayMetrics
  initial?: NodeSnapshot
  /**
   * D16: the `churn` event of the crank that ran at a height (the reader's `churnEvent`), asked once per churn height, never inside a
   * reading and never awaited by one: a block that cannot be read costs the node its `lastMove` and nothing else.
   */
  churnEvent?: (height: number) => Promise<ChurnEvent | undefined>
}): NodeMonitor => {
  const clock = params.clock ?? Date.now
  const log = params.log ?? (line => console.warn(line))
  const metrics = params.metrics ?? noRelayMetrics
  if (!Number.isSafeInteger(params.intervalMs) || params.intervalMs < 1_000 || params.intervalMs > 600_000 ||
      !Number.isSafeInteger(params.graceMs) || params.graceMs < params.intervalMs || params.graceMs > 3_600_000) {
    throw new Error('Invalid node monitor timing')
  }
  let last: NodeSnapshot | undefined = params.initial
  let pending: Promise<NodeSnapshot> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let reported: string | undefined
  let reportedAbsent = params.initial?.absentQueries?.join(', ') ?? ''
  /**
   * Every reading taken without a node query is counted (the per-minute
   * metrics line); a change of which ones are missing is logged, fixed text.
   */
  const noteAbsent = (snapshot: NodeSnapshot) => {
    const absent = snapshot.absentQueries?.join(', ') ?? ''
    if (absent) metrics.count('node.state.read_without_queries')
    if (absent === reportedAbsent) return
    log(absent
      ? `Relayer node: node state read without ${absent} (the contract answered it has no such query; strict screening and deposit switches from it are not applied)`
      : `Relayer node: the contract answers ${reportedAbsent} again`)
    reportedAbsent = absent
  }
  let reportedStrict = ''
  /** A change in how strict screening was confirmed is logged (fixed text); each unconfirmed reading is counted. */
  const noteStrict = (snapshot: NodeSnapshot) => {
    const primary = snapshot.depositStatus?.strict_screening === true || snapshot.mimir?.strict_screening === 1
    const state = snapshot.failoverStrict === undefined ? ''
      : snapshot.failoverStrict === null ? 'unconfirmed'
      : snapshot.failoverStrict === primary ? '' : 'disagree'
    if (state) metrics.count(`node.state.strict_${state}`)
    if (state === reportedStrict) return
    log(state === 'unconfirmed'
      ? 'Relayer node: no independent read failover confirmed strict screening; strict screening applies until one does'
      : state === 'disagree'
      ? 'Relayer node: REDACTED_RPC and an independent read failover disagree on strict screening; strict screening applies'
      : 'Relayer node: strict screening is confirmed again')
    reportedStrict = state
  }
  if (params.initial) noteStrict(params.initial)
  const current = (): NodeSnapshot | undefined =>
    last && clock() - last.at <= params.graceMs ? last : undefined
  const describe = (): string => {
    const snapshot = current()
    if (!snapshot) return 'node state could not be verified'
    const problems = nodeProblems(snapshot)
    if (snapshot.registry.emergencyExitOpen) problems.push('the emergency exit is open')
    if (problems.length) return problems.join('; ')
    return snapshot.standby ? 'standby' : 'ready'
  }
  const noteTransition = () => {
    const state = describe()
    if (state === reported) return
    const first = reported === undefined
    const before = reported
    reported = state
    if (state === 'ready') {
      if (!first) log(before === 'standby' ? 'Relayer node is active: a churn gave it a slot, it serves again' : 'Relayer node ready again')
    } else if (state === 'standby') {
      // Fixed text, once per change: the node is registered and waits for a churn; its heartbeats go on.
      log('Relayer node on standby: it relays, attests and votes for no one until a churn gives it a slot; its heartbeats go on')
    } else {
      log(`Relayer node gate: ${state}`)
    }
  }
  // D16: the latest churn's event, read once per churn height beside the readings, never inside one.
  let eventRead = 0
  let eventFailed: { height: number; until: number } | undefined
  let eventPending: Promise<void> | undefined
  let move: ChurnMove | undefined
  const watchChurn = (snapshot: NodeSnapshot) => {
    const height = snapshot.churn?.last_churn_height
    if (!params.churnEvent || height === undefined || height < 1 || height === eventRead || eventPending ||
        (eventFailed !== undefined && eventFailed.height === height && clock() < eventFailed.until)) return
    const own = snapshot.operator
    eventPending = (async () => params.churnEvent!(height))().then(event => {
      eventRead = height
      eventFailed = undefined
      if (!event || event.height !== height) return
      move = churnMoveOf(event, own) ?? move
    }, () => {
      // A block that cannot be read (pruned, an RPC without block results): asked again in ten minutes, nothing else changes.
      eventFailed = { height, until: clock() + 600_000 }
      metrics.count('node.churn.event_unreadable')
    }).finally(() => { eventPending = undefined })
  }
  const refresh = (): Promise<NodeSnapshot> => {
    if (pending) return pending
    pending = params.read().then(snapshot => {
      last = snapshot
      metrics.count('node.state.read_ok')
      noteAbsent(snapshot)
      noteStrict(snapshot)
      watchChurn(snapshot)
      return snapshot
    }, error => {
      metrics.count('node.state.read_failed')
      throw error
    }).finally(() => {
      pending = undefined
      noteTransition()
    })
    return pending
  }
  const signerState = (address: string) => current()?.signers.find(signer => signer.address === address)
  metrics.gauge('node.active', () => (current()?.active ? 1 : 0))
  // D16: standby, ready for the next churn, and when it is due.
  metrics.gauge('node.standby', () => (current()?.standby ? 1 : 0))
  metrics.gauge('node.ready', () => (current()?.ready ? 1 : 0))
  metrics.gauge('node.churn.next_height', () => current()?.churn?.next_churn_height ?? 0)
  metrics.gauge('node.churn.due', () => (current()?.churn?.due ? 1 : 0))
  metrics.gauge('node.emergency_exit_open', () => (current()?.registry.emergencyExitOpen ? 1 : 0))
  metrics.gauge('node.mimir_strict_screening', () => current()?.mimir?.strict_screening ?? 0)
  // Strict screening as applied: REDACTED_RPC's switches, or an independent failover's, or assumed while none confirms.
  metrics.gauge('node.strict_screening_applied', () => (chainStrictScreening(current()) ? 1 : 0))
  // D2 and D10 switches: shown, never a gate beyond registration (incident mode only lengthens the admission window).
  metrics.gauge('node.mimir_pause_registrations', () => current()?.mimir?.pause_registrations ?? 0)
  metrics.gauge('node.mimir_incident_mode', () => current()?.mimir?.incident_mode ?? 0)
  // D10: the admission queue and incident mode (node mimir or the guardian), from the last reading.
  metrics.gauge('node.admission.pending_count', () => current()?.admission?.pending_count ?? 0)
  metrics.gauge('node.admission.incident_mode', () => (current()?.admission?.incident_mode ? 1 : 0))
  metrics.gauge('node.admission.paused', () => (current()?.admission?.admission_paused ? 1 : 0))
  metrics.gauge('node.state.queries_absent', () => current()?.absentQueries?.length ?? 0)
  return {
    refresh,
    snapshot: current,
    signerGate(address) {
      const snapshot = current()
      if (!snapshot) return { open: false, reason: 'node_state_unknown' }
      const signer = snapshot.signers.find(item => item.address === address)
      // D16: a linked signer of a node on standby is closed as standby (its relays are refused by the contract as a non-active node's).
      if (snapshot.standby && signer?.linked) return { open: false, reason: 'node_standby' }
      if (!snapshot.active || !signer?.active) return { open: false, reason: 'node_inactive' }
      return { open: true }
    },
    attestationGate() {
      const snapshot = current()
      if (!snapshot) return { open: false, reason: 'node_state_unknown' }
      if (snapshot.standby) return { open: false, reason: 'node_standby' }
      if (!snapshot.active) return { open: false, reason: 'node_inactive' }
      if (!snapshot.attestationKeyMatches) return { open: false, reason: 'attestation_key_mismatch' }
      // Deposits pause while the exit is open, or while node mimir pauses
      // them (k-network): an attestation could not be used.
      if (snapshot.registry.emergencyExitOpen) return { open: false, reason: 'emergency_exit_open' }
      if (snapshot.mimir?.pause_deposits === 1) return { open: false, reason: 'deposits_paused' }
      // k-network: the contract's own summary of every deposit switch
      // (guardian pause, mimir pause, the cap of the current window).
      const status = snapshot.depositStatus
      if (status && !status.open) {
        if (status.emergency_exit_open) return { open: false, reason: 'emergency_exit_open' }
        if (status.guardian_paused_until !== null || status.mimir_paused) return { open: false, reason: 'deposits_paused' }
        return { open: false, reason: 'deposit_cap_reached' }
      }
      return { open: true }
    },
    registrationGate() {
      return current()?.mimir?.pause_registrations === 1 ? { open: false, reason: 'registrations_paused' } : { open: true }
    },
    standby: () => current()?.standby === true,
    lastMove: () => move,
    signerState,
    start() {
      if (timer) return
      noteTransition()
      if (params.initial) watchChurn(params.initial)
      timer = setInterval(() => { refresh().catch(() => undefined) }, params.intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
