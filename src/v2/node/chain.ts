import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'

import { pinnedBalances, pinnedSmartQuery, queryClientOf } from '../pinnedQuery'
import { applyTransportTimeout, isTransientReadError } from '../relayer'
import {
  AdmissionConfig, admissionConfigQuery, ChurnEvent, ChurnStatus, churnStatusQuery, depositAttestationDigestQuery, DepositStatus,
  depositStatusQuery, isKnownRootQuery, isUnknownQuery, NodeCoin, NodeMimir, nodeMimirQuery, nodeQuery, NodeRecord, NodeRegistry,
  nodeRegistryQuery, nodesQuery, ownFundsAttestationDigestQuery, parseAdmissionConfig, parseChurnEvent, parseChurnStatus,
  parseDepositStatus, parseDigestResponse, parseKnownRoot, parseNodeMimir, parseNodeRegistry, parseNodes, parseOptionalNodeRecord,
  parsePendingDeposit, parsePendingDeposits, parseRewardEpochBlocks, PendingDeposit, pendingDepositQuery, pendingDepositsQuery,
} from './contract'

/** Read-only access to the proxy's node state. Never signs anything. */
export type NodeChainReader = {
  height(): Promise<number>
  registry(): Promise<NodeRegistry>
  /** The node `address` submits for (operator or linked relayer), if any. */
  node(address: string): Promise<NodeRecord | undefined>
  nodes(startAfter?: string, limit?: number): Promise<NodeRecord[]>
  /** The contract's own attestation digest (hex) for these fields. */
  digest(params: { node: string; depositor: string; amount: NodeCoin; commitment: string; expiryHeight: number; degraded?: boolean }): Promise<string>
  /**
   * D12: the contract's own-funds attestation digest (hex, v3 since D12c) for these fields (an earlier build answers it has no
   * such query; the v2 and v1 forms of it do not parse on this one).
   */
  ownFundsDigest?(params: {
    node: string; subwallet: string; coins: NodeCoin[]; reserveCommitment: string; controlNullifier: string; root: string; expiryHeight: number
  }): Promise<string>
  /**
   * D12c: whether `root` was a known root of the proxy at exactly `height`: an ABCI query at that height, refused (it throws) when
   * the answer names another height or the node cannot answer at it (pinnedQuery.ts). Without proofs: one node's answer, which
   * node/knownRoot.ts confirms on an independent failover. Absent on a reader that cannot pin a height.
   */
  knownRootAt?(root: string, height: number): Promise<boolean>
  /**
   * An account's bank balances at exactly `height` (pinnedQuery.ts pinnedBalances): the second source a light node checks an own-funds
   * reading of its tracing RPC against (screening/shieldSenders.ts). Absent on a reader that cannot pin a height.
   */
  balancesAt?(address: string, height: number): Promise<Map<string, bigint>>
  /**
   * k-network node mimir values; undefined when the contract answers that it
   * has no such query. Asked anew on every call: an answer without it never
   * turns into a lasting "unsupported" (audit: one matching RPC error did).
   */
  mimir(): Promise<NodeMimir | undefined>
  /** k-network deposit switches (guardian, mimir, cap, exit); undefined as for `mimir`, asked anew on every call. */
  depositStatus(): Promise<DepositStatus | undefined>
  /** k-network reward epoch length (`node_reward_pool.epoch_blocks`, a code constant, kept once read); undefined as for `mimir`. */
  rewardEpochBlocks?(): Promise<number | undefined>
  /** D10 `admission_config`: the queue, its window, pauses and incident mode; undefined as for `mimir`. */
  admissionConfig?(): Promise<AdmissionConfig | undefined>
  /** D10 `pending_deposits`, in id order after `startAfter`; undefined as for `mimir`. */
  pendingDeposits?(startAfter?: number, limit?: number): Promise<PendingDeposit[] | undefined>
  /** D10 `pending_deposit {id}`: null once admitted or refunded; undefined as for `mimir`. */
  pendingDeposit?(id: number): Promise<PendingDeposit | null | undefined>
  /**
   * D16 `churn_status`: the churn's parameters, its last and next height and whether it is due; undefined as for `mimir` (a build
   * without churn), asked anew on every call.
   */
  churnStatus?(): Promise<ChurnStatus | undefined>
  /**
   * D16: the `churn` event of the crank that ran at `height` (a churn status's `last_churn_height`), read from that block's
   * transaction results: one block, once per churn. Undefined when the block holds none, or when this reader cannot read block
   * results; it throws when the block cannot be read (pruned, or an RPC without it). Informational only.
   */
  churnEvent?(height: number): Promise<ChurnEvent | undefined>
  /** The raw smart query, for contract messages this version does not model yet. */
  query(message: Record<string, unknown>): Promise<unknown>
  /** SHA-256 (lowercase hex) of the code the proxy runs now. */
  codeChecksum(): Promise<string>
}

export class NodeReadTimeoutError extends Error {
  constructor() {
    super('Node state read timed out')
    this.name = 'NodeReadTimeoutError'
  }
}

const withTimeout = async <T>(pending: Promise<T>, milliseconds: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new NodeReadTimeoutError()), milliseconds) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

type QueryClient = Pick<CosmWasmClient, 'queryContractSmart' | 'getHeight'> &
  Partial<Pick<CosmWasmClient, 'getContract' | 'getCodeDetails'>>

/** The part of cosmjs' CometBFT client a block's transaction results need (`block_results`). */
type BlockResultsClient = {
  blockResults(height?: number): Promise<{
    height: number
    results: ReadonlyArray<{ code: number; events: ReadonlyArray<{ type: string; attributes: ReadonlyArray<{ key: string; value: string }> }> }>
  }>
}

/** The CometBFT client inside a cosmjs (Signing)CosmWasmClient; undefined when it has none. */
const cometClientOf = (client: unknown): BlockResultsClient | undefined =>
  (client as { forceGetCometClient?: () => BlockResultsClient } | undefined)?.forceGetCometClient?.()

export const nodeChainReaderFromClient = (client: QueryClient, config: {
  proxyContract: string
  prefix?: string
  timeoutMs?: number
  /** Pause before the one retry of a transient failure (tests shorten it). */
  retryDelayMs?: number
}): NodeChainReader => {
  const prefix = config.prefix ?? 'thor'
  const timeoutMs = config.timeoutMs ?? 8_000
  const retryDelayMs = config.retryDelayMs ?? 250
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) throw new Error('Invalid node read timeout')
  const read = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await withTimeout(call(), timeoutMs)
    } catch (error) {
      if (!(error instanceof NodeReadTimeoutError) && !isTransientReadError(error)) throw error
      await new Promise(resolve => setTimeout(resolve, retryDelayMs))
      return withTimeout(call(), timeoutMs)
    }
  }
  const smart = (message: Record<string, unknown>) => read(() => client.queryContractSmart(config.proxyContract, message))
  // A query the contract answers it does not have (error text from REDACTED_RPC)
  // is undefined for this call only: never remembered, so a wrong or passing
  // answer cannot switch a gate off for the life of the process (audit).
  // Whether a reading may go without it is readNodeSnapshot's decision.
  let rewardEpoch: Promise<number> | undefined
  const optional = async <T>(message: Record<string, unknown>, parse: (value: unknown) => T): Promise<T | undefined> => {
    try {
      return parse(await smart(message))
    } catch (error) {
      if (!isUnknownQuery(error)) throw error
      return undefined
    }
  }
  return {
    async height() {
      const height = await read(() => client.getHeight())
      if (!Number.isSafeInteger(height) || height < 1) throw new Error('Invalid chain height')
      return height
    },
    async registry() { return parseNodeRegistry(await smart(nodeRegistryQuery())) },
    async node(address) { return parseOptionalNodeRecord(await smart(nodeQuery(address)), prefix) },
    async nodes(startAfter, limit) { return parseNodes(await smart(nodesQuery(startAfter, limit)), prefix) },
    async digest(params) { return parseDigestResponse(await smart(depositAttestationDigestQuery(params))) },
    async ownFundsDigest(params) { return parseDigestResponse(await smart(ownFundsAttestationDigestQuery(params))) },
    async knownRootAt(root, height) {
      const queryClient = queryClientOf(client)
      if (!queryClient) throw new Error('Pinned contract queries are unavailable')
      const query = isKnownRootQuery(root)
      return parseKnownRoot(await read(() => pinnedSmartQuery(queryClient, config.proxyContract, query, height)))
    },
    async balancesAt(address, height) {
      const queryClient = queryClientOf(client)
      if (!queryClient) throw new Error('Pinned queries are unavailable')
      return read(() => pinnedBalances(queryClient, address, height))
    },
    mimir: () => optional(nodeMimirQuery(), parseNodeMimir),
    depositStatus: () => optional(depositStatusQuery(), parseDepositStatus),
    // A code constant: a value read is kept for the process; an absent answer is asked again.
    rewardEpochBlocks: async () => {
      if (rewardEpoch) return rewardEpoch
      const epoch = await optional({ node_reward_pool: {} }, parseRewardEpochBlocks)
      if (epoch !== undefined) rewardEpoch = Promise.resolve(epoch)
      return epoch
    },
    admissionConfig: () => optional(admissionConfigQuery(), parseAdmissionConfig),
    pendingDeposits: (startAfter, limit) => optional(pendingDepositsQuery(startAfter, limit), value => parsePendingDeposits(value, prefix)),
    pendingDeposit: id => optional(pendingDepositQuery(id), value => (value === null ? null : parsePendingDeposit(value, prefix))),
    churnStatus: () => optional(churnStatusQuery(), parseChurnStatus),
    async churnEvent(height) {
      if (!Number.isSafeInteger(height) || height < 1) throw new Error('Invalid churn height')
      const comet = cometClientOf(client)
      if (!comet) return undefined
      const block = await read(() => comet.blockResults(height))
      if (block.height !== height) throw new Error('Block results answered another height')
      for (const result of block.results) {
        // A failed transaction emits no event of its own that counts: only an executed crank has one.
        if (result.code !== 0) continue
        for (const event of result.events) {
          const churn = parseChurnEvent(event, config.proxyContract, prefix)
          if (churn && churn.height === height && churn.cause === 'crank') return churn
        }
      }
      return undefined
    },
    query: smart,
    async codeChecksum() {
      if (!client.getContract || !client.getCodeDetails) throw new Error('This client cannot read code checksums')
      const contract = await read(() => client.getContract!(config.proxyContract))
      const details = await read(() => client.getCodeDetails!(contract.codeId))
      const checksum = String(details.checksum).toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(checksum)) throw new Error('Invalid code checksum')
      return checksum
    },
  }
}

export const createNodeChainReader = async (config: {
  rpc: string
  proxyContract: string
  prefix?: string
  timeoutMs?: number
}): Promise<NodeChainReader> => {
  if (!config.rpc || !config.proxyContract) throw new Error('REDACTED_RPC and REDACTED_PROXY are required')
  const client = await CosmWasmClient.connect(config.rpc)
  // cosmjs sets no HTTP timeout by default; an abandoned read must not hold a socket.
  applyTransportTimeout(client, (config.timeoutMs ?? 8_000) + 5_000)
  return nodeChainReaderFromClient(client, config)
}
