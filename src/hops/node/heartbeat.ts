import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { HopsChain } from './chain'
import { NothingSentError } from './holds'
import { HopsMonitor, HopsSnapshot, isRescueBuild } from './monitor'
import { NodeActions } from './nodeActions'
import { HopsSubmitter, isHaltRefusal, SubmitOptions, TxMessage } from './submitter'

/**
 * Heartbeats about every 600 blocks (spec §6.6.8; 190 KB a day per node, 08 R-2): each one is an SLH-DSA-signed
 * `node { heartbeat { auth } }` whose signed height is above the node's last one. They keep the node ready for the churn
 * and the emergency exit closed. A node sends one when its last heartbeat on chain (`node_keys.last_heartbeat`) is
 * `heartbeatBlocks` old, with a random lead of up to `jitterBlocks` so that the nodes do not beat in step; a standby node
 * sends them too (it stays ready for the next churn). Nothing is sent while its key is not the registered one.
 *
 * KI-9 (release B, live until release C is stored; release C's E-112 no longer counts a quiet stretch): release B counts every
 * block of a halt of THORChain's contract calls (`HALTWASMGLOBAL`) toward its idle eviction (201,600 blocks) and its emergency exit, so
 * after a long halt any account may evict the node in the first block that runs contract calls again, before the node's heartbeat
 * lands. A due heartbeat that THORNode refuses as halted puts the job in its after-halt state: it then signs nothing more and asks
 * every `haltPollMs` (a sixth of a block) with an unsigned dry run whether the chain takes the call again; from the first answer that
 * it does, it signs the heartbeat at the height now and sends it at once, to the node's own RPC and to every RPC named for heartbeats
 * (`HOPS_HEARTBEAT_RPCS`), again in every block (signed anew, inside the contract's 100-block window) until one lands, at most
 * `MAX_AFTER_HALT_TRIES` blocks. Until then nothing else of the node's goes out (`heartbeatFirst`): a send whose dry run finds the
 * chain open sends the heartbeat first. Once one landed the job reads the node's record and says whether the node is active. Where no
 * heartbeat can go out (the proxy runs its rescue build, this signer's key is not the registered one, the node has no record) nothing is
 * owed and nothing is held (G7 review 1).
 */
export const DEFAULT_HEARTBEAT_BLOCKS = 600
/** KI-9: how often a node that owes its heartbeat after a halt asks whether contract calls run again (a block is about 6 s). */
export const DEFAULT_HALT_POLL_MS = 1_000
/** KI-9: tries after the halt's end, one a block, before the job goes back to its usual cadence (about ten minutes). */
export const MAX_AFTER_HALT_TRIES = 100

/** KI-9: what the node's other sends ask before they go out after a halt. */
export type HeartbeatGate = {
  /** The node owes its heartbeat after a halt of contract calls: nothing else of the node's goes out first. */
  owed(): boolean
  /** A send found the chain taking contract calls again: the heartbeat goes now (resolves once it landed or this try failed). */
  lifted(): Promise<void>
}

export type HeartbeatStatus = { lastSentHeight?: number; lastError?: string; afterHalt?: { since: number; tries: number } }

export type HeartbeatJob = {
  /** One check now: sends a heartbeat when one is due; resolves with whether it sent one. */
  tick(): Promise<boolean>
  /** KI-9: one look while the heartbeat is owed after a halt (sends it when the chain takes calls again, at most once a block). */
  afterHalt(): Promise<boolean>
  gate: HeartbeatGate
  status(): HeartbeatStatus
  start(): void
  stop(): void
}

const serving = (snapshot: HopsSnapshot | undefined): snapshot is HopsSnapshot & { node: NonNullable<HopsSnapshot['node']> } =>
  // Errata E-10: the rescue build refuses a heartbeat (every sender counts as an active node there).
  !!snapshot?.node && snapshot.keyRegistered && (snapshot.node.active || snapshot.node.standby) && !isRescueBuild(snapshot)

export const createHeartbeatJob = (params: {
  chain: Pick<HopsChain, 'height' | 'nodeKeys'> & Partial<Pick<HopsChain, 'node'>>
  monitor: HopsMonitor
  actions: Pick<NodeActions, 'heartbeat'> & Partial<Pick<NodeActions, 'heartbeatOpen'>>
  operator: string
  heartbeatBlocks?: number
  jitterBlocks?: number
  intervalMs?: number
  haltPollMs?: number
  random?: () => number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): HeartbeatJob => {
  const heartbeatBlocks = params.heartbeatBlocks ?? DEFAULT_HEARTBEAT_BLOCKS
  const jitterBlocks = Math.min(params.jitterBlocks ?? 30, Math.floor(heartbeatBlocks / 4))
  const random = params.random ?? Math.random
  const metrics = params.metrics ?? noRelayMetrics
  let lead = Math.floor(random() * (jitterBlocks + 1))
  let lastSentHeight: number | undefined
  let lastError: string | undefined
  /** KI-9: the height a due heartbeat was first refused as halted, the tries since the chain took calls again and the last try's height. */
  let owed: { since: number; tries: number; lastTry?: number } | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let haltTimer: ReturnType<typeof setInterval> | undefined
  let current: Promise<boolean> | undefined

  /** One task at a time: the one running, or this one started. */
  const exclusive = (task: () => Promise<boolean>): { started: boolean; done: Promise<boolean> } => {
    if (current) return { started: false, done: current }
    const done = task().finally(() => { current = undefined })
    current = done
    return { started: true, done }
  }
  const failed = (error: unknown) => {
    lastError = error instanceof Error ? error.name : 'error'
  }

  /** `block`: the block it landed in, where the send says (a heartbeat found on chain later says none). */
  const landed = async (block?: number) => {
    owed = undefined
    lead = Math.floor(random() * (jitterBlocks + 1))
    metrics.count('hops.heartbeat.after_halt.landed')
    // The record the runbook reads (`node { address }`): active again, its last activity after the halt, the emergency exit closed.
    const node = await params.chain.node?.(params.operator).catch(() => undefined)
    await params.monitor.refresh().catch(() => undefined)
    const exitOpen = params.monitor.snapshot()?.mode.emergencyExitOpen
    if (node && !node.active && !node.standby) {
      metrics.count('hops.heartbeat.after_halt.not_active')
      params.log?.('HOPS node: the heartbeat after the halt landed, but the node is no longer active (evicted or unbonding before it landed): see the operator guide, "When THORChain lifts a halt"')
      return
    }
    params.log?.(`HOPS node: the heartbeat after the halt landed${block !== undefined ? ` in block ${block}` : ''}${node ? `; the node is ${node.active ? 'active' : 'standby'}, last active at block ${node.lastActiveHeight}` : ''}${exitOpen === undefined ? '' : exitOpen ? '; the emergency exit is still open' : '; the emergency exit is closed'}`)
  }
  const leave = (why: 'not_active' | 'gave_up' | 'cannot_send', line?: string) => {
    owed = undefined
    metrics.count(`hops.heartbeat.after_halt.${why}`)
    params.log?.(line ?? (why === 'not_active'
      ? 'HOPS node: the node is no longer active or standby: no heartbeat is owed after the halt'
      : `HOPS node: the heartbeat after the halt did not land in ${MAX_AFTER_HALT_TRIES} blocks; the node goes back to its usual cadence`))
  }
  /**
   * G7 review 1: why no heartbeat can go out now, where none can: the proxy runs its rescue build (it refuses a heartbeat; the timelock's
   * rescue lane migrates the proxy also while THORNode halts the release build's code), this signer's key is not the registered one, or
   * the node has no record. Nothing is owed then, and nothing else of the node's waits for it (before, the debt never ended there and
   * every send, the exits the rescue build exists for among them, was held until a restart). The usual check sends one again once it can.
   */
  const cannotSend = (snapshot: HopsSnapshot): string | undefined => {
    if (!snapshot.node) return 'HOPS node: the node is not registered: no heartbeat is owed after the halt'
    if (isRescueBuild(snapshot)) return 'HOPS node: the proxy runs its rescue build, which takes no heartbeat: none is owed after the halt, and the node\'s other sends go out'
    if (!snapshot.keyRegistered) return 'HOPS node: the registered attest_vk is not this signer\'s key: no heartbeat can go out, none is owed after the halt, and the node\'s other sends go out'
    return undefined
  }

  const afterHaltOnce = async (): Promise<boolean> => {
    const state = owed
    if (!state) return false
    const snapshot = params.monitor.snapshot()
    if (snapshot?.node && !snapshot.node.active && !snapshot.node.standby) {
      leave('not_active')
      return false
    }
    const unsendable = snapshot && cannotSend(snapshot)
    if (unsendable) {
      leave('cannot_send', unsendable)
      return false
    }
    if (!serving(snapshot)) return false
    try {
      const [height, keys] = await Promise.all([params.chain.height(), params.chain.nodeKeys(params.operator)])
      // A heartbeat signed since the halt began is on chain (a try that was answered late): nothing more is owed.
      if ((keys?.lastHeartbeat ?? 0) >= state.since) {
        await landed()
        return false
      }
      // Signed again in every block, never twice in one (the signer refuses a height that does not rise).
      if (state.lastTry !== undefined && height <= state.lastTry) return false
      const open = params.actions.heartbeatOpen ? await params.actions.heartbeatOpen() : 'open'
      if (open !== 'open') return false
      state.lastTry = height
      state.tries++
      metrics.count('hops.heartbeat.after_halt.sent')
      let block: number | undefined
      try {
        block = (await params.actions.heartbeat()).height
      } catch (error) {
        failed(error)
        // Halted again (another halt mimir), or refused in its block: the next block tries again.
        if (!isHaltRefusal(error)) metrics.count('hops.heartbeat.after_halt.failed')
        if (state.tries >= MAX_AFTER_HALT_TRIES) leave('gave_up')
        return false
      }
      lastSentHeight = height
      lastError = undefined
      metrics.count('hops.heartbeat.sent')
      await landed(block)
      return true
    } catch (error) {
      failed(error)
      return false
    }
  }

  const tickOnce = async (): Promise<boolean> => {
    if (owed) return afterHaltOnce()
    const snapshot = params.monitor.snapshot()
    if (!serving(snapshot)) return false
    let height: number | undefined
    try {
      const [now, keys] = await Promise.all([params.chain.height(), params.chain.nodeKeys(params.operator)])
      height = now
      const last = Math.max(keys?.lastHeartbeat ?? 0, lastSentHeight ?? 0)
      if (now - last < heartbeatBlocks - lead) return false
      await params.actions.heartbeat()
      lastSentHeight = now
      lastError = undefined
      lead = Math.floor(random() * (jitterBlocks + 1))
      metrics.count('hops.heartbeat.sent')
      return true
    } catch (error) {
      failed(error)
      metrics.count('hops.heartbeat.failed')
      if (isHaltRefusal(error) && height !== undefined) {
        // This block's try was the refused one (the signer takes no second heartbeat at this height): the next try is in a later block.
        owed = { since: height, tries: 0, lastTry: height }
        metrics.count('hops.heartbeat.halted')
        params.log?.('HOPS node: THORChain halts contract calls; the heartbeat goes out in the first block that takes them again, before anything else this node sends')
        return false
      }
      params.log?.('HOPS node: a heartbeat could not be sent; it is tried again at the next check')
      return false
    }
  }

  const run = (task: () => Promise<boolean>) => {
    const attempt = exclusive(task)
    return attempt.started ? attempt.done : Promise.resolve(false)
  }

  return {
    tick: () => run(tickOnce),
    afterHalt: () => run(afterHaltOnce),
    gate: {
      owed: () => owed !== undefined,
      async lifted() {
        if (!owed) return
        const attempt = exclusive(afterHaltOnce)
        await attempt.done
        // Another task ran (the usual check): this send's own look follows it.
        if (!attempt.started && owed) await exclusive(afterHaltOnce).done
      },
    },
    status: () => ({
      ...(lastSentHeight !== undefined ? { lastSentHeight } : {}), ...(lastError ? { lastError } : {}),
      ...(owed ? { afterHalt: { since: owed.since, tries: owed.tries } } : {}),
    }),
    start() {
      if (timer) return
      // A start after a halt (or during one) learns it at once, before the other jobs' first sends.
      run(tickOnce).catch(() => undefined)
      timer = setInterval(() => { run(tickOnce).catch(() => undefined) }, params.intervalMs ?? 60_000)
      timer.unref?.()
      haltTimer = setInterval(() => { if (owed) run(afterHaltOnce).catch(() => undefined) }, params.haltPollMs ?? DEFAULT_HALT_POLL_MS)
      haltTimer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      if (haltTimer) clearInterval(haltTimer)
      timer = undefined
      haltTimer = undefined
    },
  }
}

/**
 * KI-9: the node's sends (relays, votes, cranks, every job) while its heartbeat is owed after a halt. A send whose dry run THORNode
 * still refuses as halted fails as it would have (nothing was sent); any other answer of the dry run (it passes, or the contract
 * refuses it) may mean the chain takes calls again: the heartbeat goes first (its own look decides), and the send follows once it
 * landed (else nothing was sent, and the job that sent it tries again later). The heartbeat itself (`heartbeat: true`) passes.
 */
export const heartbeatFirst = (submitter: HopsSubmitter, gate: () => HeartbeatGate | undefined, metrics: V2RelayMetrics = noRelayMetrics): HopsSubmitter => ({
  get address() { return submitter.address },
  submit: async (messages: TxMessage[], options: SubmitOptions = {}) => {
    const owing = gate()
    if (!options.heartbeat && owing?.owed()) {
      if (submitter.simulate) {
        try {
          await submitter.simulate(messages, options)
        } catch (error) {
          if (isHaltRefusal(error)) throw error
        }
      }
      await owing.lifted()
      if (owing.owed()) {
        metrics.count('hops.heartbeat.held_send')
        throw new NothingSentError('the heartbeat after the halt goes out first')
      }
    }
    return submitter.submit(messages, options)
  },
  ...(submitter.simulate ? { simulate: (messages: TxMessage[], options?: SubmitOptions) => submitter.simulate!(messages, options) } : {}),
})
