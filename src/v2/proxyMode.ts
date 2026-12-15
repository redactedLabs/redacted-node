import { noRelayMetrics, V2RelayMetrics } from './metrics'
import { isUnknownQuery, nodeRegistryQuery } from './node/contract'

/**
 * Off mode (`REDACTED_NODE_MODE` unset or `off`) screens nothing. It is legitimate
 * only against the legacy proxy, which has no node network. The K contract
 * takes shields, sub-wallet creation, merges, transfers and (outside an
 * emergency exit) withdrawals and calls only from an active bonded node's
 * operator or linked relayer account, and shields then wait in the admission
 * window; a node-linked signer whose software runs in off mode would relay
 * them unscreened (audit relayer-node run-1, vn37). So screening follows the
 * contract, not a setting: against a K proxy off mode refuses to start, and
 * once the proxy answers as one at run time the node relays nothing more
 * until it restarts in K mode.
 *
 * The signal: a K proxy (every build since K-launch) answers `node_registry {}`
 * with its node network's settings; the legacy proxy has no such query and
 * refuses it as unknown. It is read from REDACTED_RPC, like the startup attestation.
 * The two other candidates are weaker: no K build's `config {}` answer carries
 * a node-network field (contract-k-audit-fixes 1c2fa1d `ConfigResponse`, and
 * the K-launch, k-network and D10b schemas), and a list of known K code
 * checksums misses every later K build, which would then pass as legacy.
 */
export type ProxyKind = 'k' | 'legacy'

/** Startup refusals (fixed text, no values; the service and the bootstrap show them). */
export const OFF_MODE_K_PROXY_REFUSAL =
  'Mode: REDACTED_PROXY is a K proxy (it has a node network) and REDACTED_NODE_MODE is off, which screens nothing; start the node in K mode (REDACTED_NODE_MODE=k)'
export const OFF_MODE_PROXY_UNREADABLE_REFUSAL =
  'Mode: whether REDACTED_PROXY is a K proxy could not be read; REDACTED_NODE_MODE off does not start until it can'
/** Logged once when a running off-mode node finds a K proxy. */
export const OFF_MODE_K_PROXY_DETECTED =
  'Mode: REDACTED_PROXY now answers as a K proxy; this node relays nothing until it restarts in K mode (REDACTED_NODE_MODE=k)'

/** How often a running off-mode node looks at the proxy again. */
export const PROXY_KIND_CHECK_MS = 5 * 60_000

/**
 * The proxy's kind from its answer to `node_registry {}`: any answer is the K
 * contract's (even one this software could not parse: the query exists); the
 * contract refusing the query as unknown is the legacy proxy. Anything else
 * (a failed read) throws: the kind is unknown.
 */
export const readProxyKind = async (query: (message: Record<string, unknown>) => Promise<unknown>): Promise<ProxyKind> => {
  try {
    await query(nodeRegistryQuery())
    return 'k'
  } catch (error) {
    if (isUnknownQuery(error)) return 'legacy'
    throw error
  }
}

/** Off mode at startup: only against the legacy proxy (fixed-text refusals otherwise). */
export const assertOffModeProxy = async (readKind: () => Promise<ProxyKind>): Promise<void> => {
  let kind: ProxyKind
  try {
    kind = await readKind()
  } catch (_error) {
    throw new Error(OFF_MODE_PROXY_UNREADABLE_REFUSAL)
  }
  if (kind === 'k') throw new Error(OFF_MODE_K_PROXY_REFUSAL)
}

/**
 * A relay refused because this off-mode node found a K proxy (503, `kind:
 * node_mode_required`): nothing was signed; another node, in K mode, serves it.
 */
export class V2NodeModeRequiredError extends Error {
  constructor() {
    super('This relayer runs without node screening and cannot relay for this contract. No transaction was submitted.')
    this.name = 'NodeModeRequiredError'
  }

  /** A restart in K mode is needed: a client asks another node meanwhile. */
  get retryAfterSeconds(): number {
    return 300
  }
}

export type OffModeGate = {
  /** False once the proxy answered as a K proxy (for the life of the process). */
  open(): boolean
  /** One reading of the proxy's kind (a failed reading changes nothing). */
  check(): Promise<void>
  start(): void
  stop(): void
}

/**
 * The running off-mode node's gate: open while the proxy is the legacy one,
 * read again every `intervalMs`. Once the proxy answers as a K proxy it closes
 * for good (a restart in K mode is what opens relaying again) and logs one
 * fixed line. A reading that fails keeps the last state (counted).
 */
export const createOffModeGate = (params: {
  readKind: () => Promise<ProxyKind>
  intervalMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): OffModeGate => {
  const intervalMs = params.intervalMs ?? PROXY_KIND_CHECK_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 3_600_000) throw new Error('Invalid proxy kind check interval')
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (line => console.warn(line))
  let closed = false
  let checking: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  metrics.gauge('relay.node_mode_required', () => (closed ? 1 : 0))
  const check = (): Promise<void> => {
    checking ??= (async () => {
      try {
        const kind = await params.readKind()
        metrics.count(`relay.proxy_kind.${kind}`)
        if (kind === 'k' && !closed) {
          closed = true
          log(OFF_MODE_K_PROXY_DETECTED)
        }
      } catch (_error) {
        metrics.count('relay.proxy_kind.unavailable')
      }
    })().finally(() => { checking = undefined })
    return checking
  }
  return {
    open: () => !closed,
    check,
    start() {
      if (timer) return
      timer = setInterval(() => { void check() }, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
