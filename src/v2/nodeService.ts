import { toBase64, toHex } from '@cosmjs/encoding'
import { join } from 'node:path'
import { Router } from 'express'

import { noRelayMetrics, V2RelayMetrics } from './metrics'
import {
  assertPublishedAttestationVector, assertPublishedOwnFundsVectors, attestationDigest, attestationPublicKey, ownFundsDigest,
  parseAttestationPrivateKey,
} from './node/attestation'
import { createNodeChainReader, NodeChainReader } from './node/chain'
import { ChainConfirmer, createChainConfirmer } from './node/confirm'
import { isUnknownQuery, K_NETWORK_REVIEWED_BUILD } from './node/contract'
import { createRootCheck } from './node/knownRoot'
import { AdmissionCrank, createAdmissionCrank } from './node/admission'
import { ChurnCrank, createChurnCrank } from './node/churn'
import { createPendingEvidence, createRejectVoter, RejectVoter, VoteSender } from './node/rejectVotes'
import { createHeartbeatJob, HeartbeatJob } from './node/heartbeat'
import { chainStrictScreening, createNodeMonitor, NODE_QUERIES_UNANSWERED, NodeMonitor, nodeProblems, readNodeSnapshot } from './node/state'
import { createShieldGate } from './node/shieldGate'
import { createV2NodeRouter } from './nodeApi'
import { assertNodeSponsorship, V2NodeConfig } from './nodeConfig'
import { independentFailovers, loopbackHttpWarning } from './endpoints'
import { V2RelayNodeGate } from './relayApi'
import { V2RelayExecutor } from './relayer'
import { createDepositSourceCheck } from './screening/depositSources'
import {
  combinePriceReferences, createAgreeingCallTxSearch, createAgreeingChain, createAgreeingSwapQueries, createLazyFundingChain, createProvidersFundingSourceReader,
} from './screening/agreeingSources'
import {
  createFundingChain, createFundingSourceReader, createMidgardClient, createPoolPrices, FundingChain, FundingMidgard, FundingSourceReader,
} from './screening/fundingSources'
import { indexInfo, IndexInfo, LIGHT_OWN_FUNDS_NO_BASIS_LINE } from './indexMode'
import { createScreeningLog } from './screening/log'
import { createOzoneClient } from './screening/ozone'
import { createOzoneProvider, ScreeningProvider } from './screening/provider'
import { createRelayScreening, createShieldAccounting, RelayScreening, ShieldAccounting } from './screening/relayScreening'
import { V2NodeLightError } from './screening/errors'
import { createOwnFundsShadow, OwnFundsShadow } from './screening/ownFundsShadow'
import { createScreener, Screener } from './screening/screener'
import { CallTxSearch, createCallTxSearch, createSendersAccounting, createSendersSources } from './screening/shieldSenders'
import { createSwapQueue, createThornodeSwapQueries, emptySwapQueue, ThornodeSwapQueries } from './screening/thornodeSwapQueue'
import { createFinMarkets, createPoolRecorder, createThornodePools, createThornodePrices, FinMarkets, poolRecordFile, ThornodePools } from './screening/thornodePrices'
import { noSnapshotSource, OzoneSnapshotSource } from './screening/snapshot'
import { createOzoneSnapshotSource } from './screening/ozone-client'
import { pruneSnapshotCache } from './screening/snapshotCache'

/**
 * Self-check (R3): this deployment's own `deposit_attestation_digest` must
 * equal the local encoding for this chain id, proxy and operator, so a node
 * never signs attestations the contract would read differently. Also for the
 * degraded encoding where the contract has one (k-network): resolves true
 * then, false on a contract without it.
 *
 * A contract without the degraded encoding either refuses the `degraded`
 * field or, like the deployed K-launch release (fc6e2dce, E2E finding F4),
 * ignores it and answers the unmarked digest. Both mean "no degraded
 * encoding": the node then signs no degraded attestation (fail closed), and
 * it starts. Only a degraded digest that is neither the unmarked one nor the
 * local degraded encoding refuses to start.
 */
export const assertLiveAttestationDigest = async (params: {
  reader: NodeChainReader
  chainId: string
  proxyContract: string
  operator: string
  denom: string
}): Promise<boolean> => {
  const height = await params.reader.height()
  const fields = {
    node: params.operator, depositor: params.operator, amount: { denom: params.denom, amount: '1' },
    commitment: '0'.repeat(63) + '1', expiryHeight: height,
  }
  const local = (degraded: boolean) => toHex(attestationDigest({
    ...fields, degraded, chainId: params.chainId, proxyContract: params.proxyContract,
  }))
  const unmarked = await params.reader.digest(fields)
  if (unmarked !== local(false)) {
    throw new Error('The contract attestation digest differs from this node software; refusing to start')
  }
  let degraded: string
  try {
    degraded = await params.reader.digest({ ...fields, degraded: true })
  } catch (error) {
    if (isUnknownQuery(error)) return false
    throw error
  }
  // The field was ignored: the contract has one encoding only (K-launch).
  if (degraded === unmarked) return false
  if (degraded !== local(true)) {
    throw new Error('The contract attestation digest differs from this node software (degraded encoding); refusing to start')
  }
  return true
}

/**
 * Self-check (D12, "Own-funds returns": compare the published vectors with
 * `own_funds_attestation_digest` at startup): this deployment's own-funds
 * digest must equal the local encoding for this chain id, proxy and operator,
 * so a node never signs an own-funds attestation the contract reads
 * differently. The query is the v3 form of the D12c build, with the shield's
 * `control_nullifier` and `root`; a contract that answers another encoding (the
 * v2 or v1 digest of an earlier build, or any half-way form) differs from the
 * local one and the node refuses to start. Resolves true when it matches. A
 * contract without the query (a build before D12) answers that it has none:
 * false, and the node offers no own-funds attestations. On the pinned K-network
 * build (`required`), which has it, that answer refuses to start like any
 * other error; a digest that differs always refuses to start.
 */
export const assertLiveOwnFundsDigest = async (params: {
  reader: NodeChainReader
  chainId: string
  proxyContract: string
  operator: string
  denom: string
  required: boolean
}): Promise<boolean> => {
  const unanswered = () => new Error(`${NODE_QUERIES_UNANSWERED} own_funds_attestation_digest`)
  if (!params.reader.ownFundsDigest) {
    if (params.required) throw unanswered()
    return false
  }
  const height = await params.reader.height()
  // Any valid address serves as the sub-wallet here, and any field elements as the nullifier and the root (the query
  // encodes a root known or not): the query only encodes them, as the published vectors do (1, 2 and 3).
  const fields = {
    node: params.operator, subwallet: params.operator, coins: [{ denom: params.denom, amount: '1' }],
    reserveCommitment: '0'.repeat(63) + '1', controlNullifier: '0'.repeat(63) + '2', root: '0'.repeat(63) + '3', expiryHeight: height,
  }
  let live: string
  try {
    live = await params.reader.ownFundsDigest(fields)
  } catch (error) {
    if (!isUnknownQuery(error)) throw error
    if (params.required) throw unanswered()
    return false
  }
  if (live !== toHex(ownFundsDigest({ ...fields, chainId: params.chainId, proxyContract: params.proxyContract }))) {
    throw new Error('The contract attestation digest differs from this node software (own-funds encoding); refusing to start')
  }
  return true
}

/**
 * Ozone's signed snapshots (ozone-next's client, INTEGRATION.md) as this node uses them: verified against the pinned keys, never rolled
 * back, cached on disk so a restart during an Ozone outage still screens with the last verified one. Undefined without a manifest URL.
 *
 * There is no age limit on a snapshot as it is loaded, from a mirror or from the cache after a restart: the screener judges its age on
 * every use (rules 2 and 3: past 24 h it serves a marked deposit attestation at most, past 7 days nothing), and an exit is screened on
 * the last verified snapshot however old it is (rule 8). A limit here would drop the cached snapshot of a long outage at a restart,
 * and with it the list an exit is screened against.
 */
export const createNodeSnapshotSource = (
  screening: Pick<V2NodeConfig['screening'], 'stateDir' | 'snapshotUrls' | 'snapshotSigners' | 'snapshotRefreshMs' | 'snapshotMaxAgeMs'>,
  hooks: { metrics: V2RelayMetrics; log: (line: string) => void; /** A test seam: the transport of the mirrors. */ fetch?: typeof fetch },
): OzoneSnapshotSource | undefined => {
  if (!screening.snapshotUrls.length) return undefined
  const cacheDir = join(screening.stateDir, 'ozone-snapshot')
  return createOzoneSnapshotSource({
    trustedKeys: screening.snapshotSigners,
    manifestUrls: screening.snapshotUrls,
    cacheDir,
    refreshIntervalMs: screening.snapshotRefreshMs,
    staleAfterMs: screening.snapshotMaxAgeMs,
    ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
    onEvent: event => {
      hooks.metrics.count(`screening.snapshot.${event.type}`)
      // Fixed text: versions and mirror positions, never an error body.
      if (event.type === 'loaded') {
        hooks.log(`Ozone snapshot ${event.version} loaded (${event.source})`)
        pruneSnapshotCache(cacheDir, event.version)
      } else if (event.type === 'rejected') {
        hooks.log(`Ozone snapshot rejected by mirror ${screening.snapshotUrls.indexOf(event.url) + 1}: ${event.code}`)
      }
    },
  })
}

/** Whether a relayed message is a shield that carries an own-funds attestation (`shield_from_subwallet.own_funds`). */
const carriesOwnFunds = (message: Record<string, unknown>): boolean => {
  const shield = message.shield_from_subwallet
  return !!shield && typeof shield === 'object' && (shield as Record<string, unknown>).own_funds !== undefined &&
    (shield as Record<string, unknown>).own_funds !== null
}

export type V2NodeRuntime = {
  screener: Screener
  screen: RelayScreening
  /**
   * Absent (undefined) on a light node (`REDACTED_NODE_INDEX=none`) without a tracing RPC: it traces no funding source, so it accounts for no
   * sub-wallet. On a light node with one, the senders screening (screening/shieldSenders.ts, `basis: 'senders'`).
   */
  accounting?: ShieldAccounting
  monitor: NodeMonitor
  heartbeat: HeartbeatJob
  /** D10: the admission crank (absent when switched off or on a build without the window). */
  crank?: AdmissionCrank
  /** D16: the churn's crank (absent where the chain reader cannot read `churn_status`). */
  churnCrank?: ChurnCrank
  /** D10/D10b: screening of the pending queue and the automatic reject votes (absent on a build without the window). */
  voter?: RejectVoter
  /** Who sends the reject votes (REDACTED_NODE_REJECT_VOTE_SENDER). */
  rejectVoteSender: V2NodeConfig['rejectVoteSender']
  /**
   * D12: the node offers own-funds attestations: the contract takes them and its digest matches this software's (assertLiveOwnFundsDigest),
   * and the index mode allows them (`none`: with a tracing RPC and without a price, unless REDACTED_LIGHT_OWN_FUNDS=false; `providers`: only
   * with REDACTED_PROVIDERS_OWN_FUNDS=true).
   */
  ownFundsAttestations: boolean
  /** REDACTED_NODE_INDEX: the mode and what it leaves out (published on GET /node). */
  index: IndexInfo
  relayGate: V2RelayNodeGate
  router: Router
  stop(): void
}

/**
 * K mode assembly, in the order the service needs it: screening first (the
 * signers' screening hook), then, once the signers exist, the startup gate,
 * the node monitor, heartbeats and the node routes. Throws (the service does
 * not start) on a configuration or software mismatch; a node that is merely
 * not ready starts closed (see `start`).
 */
export const prepareV2Node = async (params: {
  config: V2NodeConfig
  rpc: string
  proxyContract: string
  chainId: string
  prefix: string
  sponsoredActions: ReadonlySet<string>
  metrics?: V2RelayMetrics
  /**
   * REDACTED_RELAYER_READ_FAILOVER_RPCS: the independent ones among them (https,
   * another host than REDACTED_RPC) confirm strict screening and bound the
   * attestation height (none: REDACTED_RPC alone, and GET /node says so).
   */
  readRpcs?: string[]
  /** Test seams; production builds them from the configuration. */
  reader?: NodeChainReader
  confirmer?: ChainConfirmer
  provider?: ScreeningProvider
  snapshot?: OzoneSnapshotSource
  fundingSources?: FundingSourceReader
  /** A test seam (index mode `providers`): the tracing RPC and Midgard of a provider; production connects to its URLs, the first time they are needed. */
  providerSources?: (provider: { rpc: string; midgard: string }) => { chain: FundingChain; midgard: FundingMidgard }
  /**
   * A test seam (index mode `none` with REDACTED_SCREENING_TX_SEARCH_RPC): the tracing RPC a light node screens shields' senders on, and its
   * transactions with their bytes. Production connects to the URL, the first time it is needed.
   */
  sendersSources?: { chain: FundingChain; callTxs: CallTxSearch; swapQueries?: ThornodeSwapQueries }
  /**
   * Test seams of a light node's own funds: THORNode's pools over a tracing RPC (screening/thornodePrices.ts), and the second tracing RPC of
   * `own_funds_rpc: "agreeing"` (REDACTED_SCREENING_TX_SEARCH_RPC_2) with its transactions' bytes. Production connects to the URLs.
   */
  thornodePools?: (rpc: string) => ThornodePools
  /** FINAL-GAP KI-N1, a test seam: FIN's markets over a tracing RPC; production lists them on the RPC (createFinMarkets). */
  finMarkets?: (rpc: string) => FinMarkets
  secondSendersSources?: { chain: FundingChain; callTxs: CallTxSearch; swapQueries?: ThornodeSwapQueries }
  /** A test seam (REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL): the shadow Midgard; production connects to the URL. */
  shadowMidgard?: FundingMidgard
  /** A test seam for the churn crank's timing (its check interval and the longest wait before it sends); production uses the defaults. */
  churnTiming?: { intervalMs?: number; sendJitterMs?: number }
  log?: (line: string) => void
}) => {
  const { config } = params
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (line => console.warn(line))
  assertNodeSponsorship(params.sponsoredActions)
  assertPublishedAttestationVector()
  assertPublishedOwnFundsVectors()
  const attestationKey = parseAttestationPrivateKey(config.attestationKeyHex)
  const publicKey = await attestationPublicKey(attestationKey)

  const snapshot = params.snapshot ?? createNodeSnapshotSource(config.screening, { metrics, log }) ?? noSnapshotSource
  const online = config.screening.ozoneUrl ? createOzoneClient({
    url: config.screening.ozoneUrl, timeoutMs: config.screening.ozoneTimeoutMs,
    apiKey: config.screening.ozoneApiKey, apiKeyHeader: config.screening.ozoneAuthHeader,
    responseSigners: config.screening.ozoneResponseSigners, allowLoopbackHttp: config.screening.ozoneAllowLoopbackHttp,
  }) : undefined
  // Plain http to this host trusts whichever local account holds the port (endpoints.ts).
  for (const name of config.screening.loopbackHttp) log(loopbackHttpWarning(name))
  // The list of user-priced contracts is the operator's own where a file replaces the one that ships (docs/node-operator.md, section 8).
  if (config.screening.userPriced.source === 'operator') {
    log(`Relayer node: the list of user-priced contracts is the operator's file (${config.screening.userPriced.entries.length} entries), not the release's`)
  }
  if (!params.provider && !online && snapshot === noSnapshotSource) {
    throw new Error('K mode needs Ozone: an online API URL or a verified Ozone snapshot')
  }
  const provider = params.provider ?? createOzoneProvider({
    snapshot, online,
    freshSnapshotMs: config.screening.snapshotMaxAgeMs,
    secondOpinion: config.screening.ozoneSecondOpinion,
    onOnlineResult: outcome => metrics.count(`screening.online_calls.${outcome}`),
    // F3: Ozone online counts as healthy only once it answered; the probe asks
    // about the operator's own (public) address at start and periodically.
    healthProbe: { address: config.operator, chain: 'THOR' },
  })
  // Strict screening: this node's setting, or node mimir `strict_screening`
  // (k-network) once the monitor has read it.
  let mimirStrict = (): boolean => false
  // The one screening record: every decision, and the reject votes resting on a flag (D10 duty 10).
  const screeningLog = createScreeningLog({
    dir: config.screening.stateDir,
    maxDayBytes: config.screening.recordMaxDayBytes, maxTotalBytes: config.screening.recordMaxTotalBytes,
  })
  const screener = createScreener({
    provider,
    log: screeningLog,
    chains: config.screening.chains,
    strict: () => config.screening.strict || mimirStrict(),
    freshTtlMs: config.screening.freshTtlMs,
    recentTtlMs: config.screening.recentTtlMs,
    snapshotMaxAgeMs: config.screening.snapshotMaxAgeMs,
    snapshotDegradedMaxAgeMs: config.screening.snapshotDegradedMaxAgeMs,
    exitsRequireFresh: config.screening.exitsRequireFreshScreening,
    metrics,
    warn: log,
  })
  if (config.screening.exitsRequireFreshScreening) {
    log('Relayer node: REDACTED_EXITS_REQUIRE_FRESH_SCREENING is on: withdrawals and other exits wait for a fresh screening basis like every relay, ' +
      'and are refused (503) while the Ozone snapshot is stale or missing')
  }
  // Never throws: an unreadable or oversized record leaves degraded screening refused instead (screener.ts).
  screener.restore()
  const reader = params.reader ?? await createNodeChainReader({ rpc: params.rpc, proxyContract: params.proxyContract, prefix: params.prefix })
  // What REDACTED_RPC alone must not decide (audit): read again on the independent failovers.
  const confirmer = params.confirmer ?? createChainConfirmer({
    urls: independentFailovers(params.rpc, params.readRpcs ?? []), chainId: params.chainId,
    proxyContract: params.proxyContract, prefix: params.prefix, log,
  })
  if (confirmer.configured === 0) {
    log('Relayer node: no independent read failover (https, another host than REDACTED_RPC): REDACTED_RPC alone decides relay outcomes, strict screening, the attestation height and the known root of own-funds attestations')
  }
  // K-network (N5): shields pass the deposit switches; refused early, before any tracing.
  const shieldGate = createShieldGate({ depositStatus: () => reader.depositStatus(), height: () => reader.height() })
  // Haircut accounting (holdBack.ts): what a shield may move, for relays and GET /shieldable. Where the history comes from is the index
  // mode (indexMode.ts): the operator's own tracing RPC and Midgard (`own`), two independent providers that must agree (`providers`), or
  // none (`none`, a light node: with a tracing RPC the same accounting on a reading without Midgard, below; without one no shield is
  // screened).
  const index = config.index
  // FINAL-GAP KI-N1: FIN's markets price the tokens with no THORChain pool, on every kind of node (mainnet's FIN codes built in,
  // REDACTED_SCREENING_FIN_CODE_CHECKSUMS adds): a light node's prices over its tracing RPC, and on a Midgard node behind Midgard's pools.
  const finOver = (rpc: string) => params.finMarkets?.(rpc) ?? createFinMarkets({ rpc, codeChecksums: config.screening.finCodeChecksums, metrics, log })
  /** Started and stopped with the node, as the light node's prices (the recordings of FIN's bucket ends under `<state>/fin`). */
  const finReferences: ReturnType<typeof createThornodePrices>[] = []
  const finFallbackOver = (rpc: string) => {
    const reference = createThornodePrices({ pools: params.thornodePools?.(rpc) ?? createThornodePools({ rpc, chainId: params.chainId }), fin: finOver(rpc), finOnly: true,
      recorder: createPoolRecorder({ file: poolRecordFile(join(config.screening.stateDir, 'fin'), rpc), metrics, log }), metrics })
    finReferences.push(reference)
    return reference
  }
  // Only for the reader built here (a test's reader comes with its own prices).
  const finFallback = params.fundingSources ? undefined : index.mode === 'own' && config.screening.txSearchRpc ? finFallbackOver(config.screening.txSearchRpc)
    : index.mode === 'providers' && index.ownFunds ? combinePriceReferences(index.providers.map(provider => finFallbackOver(provider.rpc))) : undefined
  const fundingSources: FundingSourceReader | undefined = index.mode === 'none' ? undefined : params.fundingSources ?? (index.mode === 'own'
    ? await createFundingSourceReader({
      // The operator's own tracing RPC, never REDACTED_RPC (nodeConfig.ts).
      rpc: config.screening.txSearchRpc!, proxyContract: params.proxyContract, addressPrefix: params.prefix,
      midgardUrl: config.screening.midgardUrl!, midgardAllowLoopbackHttp: config.screening.midgardAllowLoopbackHttp,
      midgardMaxLagBlocks: config.screening.midgardMaxLagBlocks,
      maxTransactions: config.screening.fundingMaxTransactions,
      maxSubwallets: config.screening.fundingMaxSubwallets, maxActions: config.screening.fundingMaxActions,
      // The contracts where users choose the price: the list of the release, or the operator's own in its place.
      userPriced: config.screening.userPriced,
      ...(finFallback ? { finFallback } : {}),
    })
    : createProvidersFundingSourceReader({
      providers: index.providers, proxyContract: params.proxyContract, chainId: params.chainId, addressPrefix: params.prefix,
      midgardMaxLagBlocks: config.screening.midgardMaxLagBlocks,
      maxTransactions: config.screening.fundingMaxTransactions,
      maxSubwallets: config.screening.fundingMaxSubwallets, maxActions: config.screening.fundingMaxActions,
      userPriced: config.screening.userPriced, metrics, log,
      ...(params.providerSources ? { open: params.providerSources } : {}),
      ...(finFallback ? { finFallback } : {}),
    }))
  // A light node with a tracing RPC screens a shield by who paid the account (screening/shieldSenders.ts): the full node's accounting on the
  // reader of fundingSources.ts over that RPC, without Midgard, with the same funding limits. It connects the first time a shield needs it.
  const senders = index.mode === 'none' && index.shields === 'senders' ? createSendersSources({
    rpc: config.screening.txSearchRpc!, proxyContract: params.proxyContract, chainId: params.chainId, addressPrefix: params.prefix,
    maxTransactions: config.screening.fundingMaxTransactions, maxSubwallets: config.screening.fundingMaxSubwallets,
    maxActions: config.screening.fundingMaxActions, metrics, userPriced: config.screening.userPriced,
    ...(params.sendersSources ? { chain: params.sendersSources.chain, callTxs: params.sendersSources.callTxs,
      swapQueue: params.sendersSources.swapQueries ? createSwapQueue({ metrics, queries: params.sendersSources.swapQueries }) : emptySwapQueue } : {}),
  }) : undefined
  // ... and attests own funds where its tracing RPC is one it can trust for them (indexMode.ts OwnFundsRpc), unless REDACTED_LIGHT_OWN_FUNDS=false:
  // with the full node's rules and caps, priced by THORNode's pool depths over the same RPC (screening/thornodePrices.ts), each bucket end
  // recorded under the state directory. On two RPCs that must agree (`agreeing`) every own-funds reading goes through both (a shield without an
  // attestation is still screened on the first alone), and each RPC has its own price reference and recordings, combined to the widest range.
  // Each reading is checked against the sub-wallet's balances on REDACTED_RPC at the reading's height (pinned); a reader that cannot pin a
  // height cannot do that.
  const lightOwnFunds = senders !== undefined && index.ownFunds && index.ownFundsRpc !== undefined
  if (lightOwnFunds && !reader.balancesAt) {
    throw new Error('K mode: this light node cannot read balances at a pinned height on REDACTED_RPC, which own-funds attestations need; refusing to start (or set REDACTED_LIGHT_OWN_FUNDS=false)')
  }
  const ownFundsRpcs = lightOwnFunds
    ? [config.screening.txSearchRpc!, ...(index.ownFundsRpc === 'agreeing' ? [config.screening.txSearchRpc2!] : [])] : []
  const thornodePrices = ownFundsRpcs.map(rpc => createThornodePrices({
    pools: params.thornodePools?.(rpc) ?? createThornodePools({ rpc, chainId: params.chainId }),
    recorder: createPoolRecorder({ file: poolRecordFile(config.screening.stateDir, rpc), metrics, log }), metrics, fin: finOver(rpc),
  }))
  const ownFundsPrices = thornodePrices.length > 1 ? combinePriceReferences(thornodePrices) : thornodePrices[0]
  const ownFundsSources = senders && lightOwnFunds && index.ownFundsRpc === 'agreeing' ? (() => {
    const second = params.secondSendersSources ?? {
      chain: createLazyFundingChain(() => createFundingChain({ rpc: config.screening.txSearchRpc2!, proxyContract: params.proxyContract, chainId: params.chainId })),
      callTxs: createCallTxSearch({ rpc: config.screening.txSearchRpc2!, chainId: params.chainId }),
    }
    const hooks = { metrics, log, sources: 'own_funds_rpcs' as const }
    return createSendersSources({
      rpc: config.screening.txSearchRpc!, proxyContract: params.proxyContract, chainId: params.chainId, addressPrefix: params.prefix,
      maxTransactions: config.screening.fundingMaxTransactions, maxSubwallets: config.screening.fundingMaxSubwallets,
      maxActions: config.screening.fundingMaxActions, metrics, userPriced: config.screening.userPriced,
      chain: createAgreeingChain([senders.chain, second.chain], hooks), callTxs: createAgreeingCallTxSearch([senders.callTxs, second.callTxs], hooks),
      // REVIEW2-node H1: THORNode's swap queue on both as well (a test's fake chains come with their own queue, or none).
      swapQueue: params.sendersSources && !params.sendersSources.swapQueries ? emptySwapQueue : createSwapQueue({ metrics, queries: createAgreeingSwapQueries([
        params.sendersSources?.swapQueries ?? createThornodeSwapQueries({ rpc: config.screening.txSearchRpc!, chainId: params.chainId }),
        params.secondSendersSources?.swapQueries ?? createThornodeSwapQueries({ rpc: config.screening.txSearchRpc2!, chainId: params.chainId }),
      ], hooks) }),
    })
  })() : undefined
  // Shadow mode (REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL): each such reading also as Midgard decides it, compared and counted, never the answer.
  let shadow: OwnFundsShadow | undefined
  if (lightOwnFunds && config.screening.ownFundsShadowMidgardUrl) {
    const midgard = params.shadowMidgard ?? createMidgardClient({ url: config.screening.ownFundsShadowMidgardUrl })
    const prices = createPoolPrices({ chain: senders.chain, midgard })
    if (prices) {
      shadow = createOwnFundsShadow({ prices, midgard, metrics, log })
      log('Relayer node: own-funds shadow mode: every own-funds reading is compared with the shadow Midgard\'s; differences are counted and logged, no answer changes')
    } else {
      log('Relayer node: own-funds shadow mode is off: the tracing RPC cannot say a block\'s time')
    }
  }
  if (index.mode === 'providers') {
    log('Relayer node: index mode providers: shields and deposits are screened on two independent index providers that must agree, ' +
      `deposit attestations are signed degraded${index.ownFunds ? '' : ' and own-funds attestations are off'}`)
  } else if (index.mode === 'none' && senders && lightOwnFunds) {
    log('Relayer node: index mode none (a light node) with a tracing RPC: shields are screened by their senders; own funds are attested ' +
      'with the full node\'s rules and caps, priced by THORNode\'s pool depths (own_funds thornode, ' +
      `${index.ownFundsRpc === 'agreeing' ? 'read on two tracing RPCs that must agree' : 'on the operator\'s own tracing RPC'}), each reading ` +
      'checked against REDACTED_RPC\'s balances; a return without an attestation waits in the admission window; deposit attestations check ' +
      'the depositor against the lists only and are signed degraded')
  } else if (index.mode === 'none' && senders) {
    log('Relayer node: index mode none (a light node) with a tracing RPC: shields are screened by their senders and relayed without an own-funds ' +
      'attestation, so that they wait in the admission window; no own funds are attested (503 NODE_LIGHT); deposit attestations check the ' +
      'depositor against the lists only and are signed degraded')
    if (index.ownFundsNoBasis) log(LIGHT_OWN_FUNDS_NO_BASIS_LINE)
  } else if (index.mode === 'none') {
    log('Relayer node: index mode none (a light node): no shield is screened and no own funds are attested (503 NODE_LIGHT); ' +
      'deposit attestations check the depositor against the lists only and are signed degraded')
  }
  const dust = {
    maxCredit: config.screening.dustMaxCredit, maxPerWindow: config.screening.dustMaxPerWindow,
    windowBlocks: config.screening.dustWindowBlocks,
  }
  const accounting = fundingSources ? createShieldAccounting({
    screener,
    fundingSources,
    maxSourcesPerDenomination: config.screening.fundingMaxSources,
    maxConcurrentReadings: config.screening.fundingMaxReadings,
    dust,
    // G6: value goes back to its recorded sender; a sanctions listing refuses it unless the operator switched that on. Recorded as decided.
    returnToSanctionedSender: config.screening.returnToSanctionedSender,
    record: decision => screeningLog.append([decision]),
    metrics,
  }) : senders ? createSendersAccounting({
    screener, sources: senders, proxyContract: params.proxyContract, addressPrefix: params.prefix, dust,
    maxSourcesPerDenomination: config.screening.fundingMaxSources, maxConcurrentReadings: config.screening.fundingMaxReadings, metrics,
    ...(lightOwnFunds && ownFundsPrices ? { ownFunds: {
      prices: ownFundsPrices, ...(ownFundsSources ? { sources: ownFundsSources } : {}),
      balancesAt: (address: string, height: number) => reader.balancesAt!(address, height),
      ...(shadow ? { shadow } : {}),
    } } : {}),
  }) : undefined
  // Node pass J: where a direct deposit's money came from (the same tracing RPC and the same dust allowance); absent when the reader cannot,
  // and on a light node (nothing is traced there).
  const depositSources = fundingSources
    ? createDepositSourceCheck({ screener, fundingSources, dust, maxConcurrentChecks: config.screening.fundingMaxReadings, metrics }) : undefined
  const light = index.mode === 'none'
  /** A light node that screens shields by their senders (and relays them without an own-funds attestation). */
  const sendersShields = light && accounting?.basis === 'senders'
  const relayScreening = createRelayScreening({
    screener,
    ...(accounting ? { accounting } : {}),
    light,
    reviewedAffiliates: config.screening.reviewedAffiliates,
    addressPrefix: params.prefix,
    metrics,
  })
  /**
   * The admission window in force at the last reading of the node state (`effective_delay_blocks`; undefined before the first reading, or on a
   * build without the window). Set once the monitor exists.
   */
  let admissionDelay = (): number | undefined => undefined
  /** Whether the started node offers own-funds attestations (the contract takes them, and the mode allows them); false before it starts. */
  let ownFundsOffered = false
  const screen: RelayScreening = async messages => {
    // A light node without a tracing RPC screens no shield: it says so (relayScreening.ts) before it screens an address of the relay, and the
    // contract's deposit switches are not read for a relay it will not take. One that screens shields by their senders reads them first.
    if (!light || sendersShields) await shieldGate(messages)
    // ... and relays a shield only while the contract makes it wait: a screening on a tracing RPC that may be a third party's, and by the
    // senders alone, rests on the window in which the other nodes can still reject it. Without one (or without a reading of it), nothing is
    // submitted and the client takes the shield to a full node.
    // A light node takes a return that carries an own-funds attestation only while it offers them itself (the contract takes them, and it reads
    // own funds without a price): it then checks the attestation as a full node does, and such a return rests on that check, not on the window.
    if (sendersShields && !ownFundsOffered && messages.some(carriesOwnFunds)) throw new V2NodeLightError('own_funds')
    if (sendersShields && messages.some(message => Object.prototype.hasOwnProperty.call(message, 'shield_from_subwallet') &&
        !(ownFundsOffered && accounting?.ownFunds === 'thornode' && carriesOwnFunds(message))) && !((admissionDelay() ?? 0) > 0)) {
      metrics.count('screening.senders.no_window')
      throw new V2NodeLightError('no_window')
    }
    await relayScreening(messages)
  }

  /**
   * Once the signers exist: the startup gate, then monitoring, heartbeats and
   * routes. A node that is not ready yet (not active, a signer not linked, the
   * key not registered) starts closed: no relay through an unlinked signer, no
   * attestation, no heartbeat, while GET /node keeps answering; the monitor opens
   * it once the chain says so. A software/deployment mismatch (the digest)
   * refuses to start.
   */
  const start = async (executors: V2RelayExecutor[], extras: {
    /** REDACTED_NODE_REJECT_VOTE_SENDER=operator: the operator's vote-only signer (relays nothing). */
    voteExecutor?: V2RelayExecutor
  } = {}): Promise<V2NodeRuntime> => {
    const signers = executors.map(executor => executor.address)
    // Legacy (C3): K mode only; the HOPS Strict node does not run this service.
    // The pinned K-network build has node mimir, deposit_status and node_reward_pool: an
    // error on any of them fails the reading instead of dropping its switches (audit).
    // Any other build is read without them when it answers it has none (re-asked every time).
    const requireNodeQueries = config.proxyCodeChecksum === K_NETWORK_REVIEWED_BUILD
    const read = () => readNodeSnapshot({
      reader, operator: config.operator, signers, attestationPubkey: toBase64(publicKey), requireNodeQueries, confirmer,
    })
    // R14: the proxy must run the reviewed build this software was checked against.
    if (config.proxyCodeChecksum) {
      const running = await reader.codeChecksum()
      if (running !== config.proxyCodeChecksum) {
        throw new Error('K mode: the proxy runs a different code build than REDACTED_NODE_PROXY_CODE_CHECKSUM; refusing to start')
      }
    }
    const initial = await read()
    const problems = nodeProblems(initial)
    if (problems.length) log(`Relayer node starts closed: ${problems.join('; ')}`)
    const degradedAttestations = await assertLiveAttestationDigest({
      reader, chainId: params.chainId, proxyContract: params.proxyContract, operator: config.operator,
      denom: initial.registry.minimumBond.denom,
    })
    // D12: own-funds attestations only where the contract takes them and reads them as this software does.
    const contractOwnFunds = await assertLiveOwnFundsDigest({
      reader, chainId: params.chainId, proxyContract: params.proxyContract, operator: config.operator,
      denom: initial.registry.minimumBond.denom, required: requireNodeQueries,
    })
    if (!contractOwnFunds) log('Relayer node: the contract has no own-funds attestations (a build before D12); none are offered')
    // ... and where the index mode allows them (indexMode.ts: a light node only on a tracing RPC it can trust for them, `providers` only on the
    // operator's say), and a reading exists.
    const ownFundsAttestations = contractOwnFunds && index.ownFunds && accounting !== undefined
    ownFundsOffered = ownFundsAttestations
    // A node whose attestations are all degraded (`providers`, `none`) needs a contract that marks them; on one that does not it attests no deposit.
    if (index.mode !== 'own' && !degradedAttestations) {
      log('Relayer node: this contract has no degraded attestations, so a node in index mode providers or none attests no deposit')
    }
    // D12c (node duty 11): an own-funds attestation is signed only while its root is a known root at the signing height,
    // read at a pinned height on REDACTED_RPC and confirmed on the independent failovers; a reader that cannot pin a height
    // offers none, and the node does not start.
    if (ownFundsAttestations && !reader.knownRootAt) {
      throw new Error('K mode: this node cannot read is_known_root at a pinned height, which own-funds attestations need; refusing to start')
    }
    const rootCheck = ownFundsAttestations
      ? createRootCheck({ primary: { knownRootAt: reader.knownRootAt!.bind(reader) }, confirmer, metrics })
      : undefined
    // D16: the latest churn's event names this node's last move, read beside the readings, never inside one.
    const monitor = createNodeMonitor({
      read, intervalMs: config.checkIntervalMs, graceMs: config.stateGraceMs, metrics, initial, log,
      ...(reader.churnEvent ? { churnEvent: (height: number) => reader.churnEvent!(height) } : {}),
    })
    mimirStrict = () => chainStrictScreening(monitor.snapshot())
    admissionDelay = () => monitor.snapshot()?.admission?.effective_delay_blocks
    const heartbeat = createHeartbeatJob({
      monitor, heartbeatBlocks: config.heartbeatBlocks, alertBlocks: config.activityAlertBlocks,
      intervalMs: config.heartbeatCheckMs, canServe: () => screener.canServe(), metrics, log,
      signers: executors.filter(executor => executor.heartbeat).map(executor => ({
        address: executor.address, heartbeat: () => executor.heartbeat!(),
      })),
    })
    const relayGate: V2RelayNodeGate = {
      operator: config.operator,
      // A light node screens no shield: a relay that carries one is `503 NODE_LIGHT` before any limit is spent. One that screens shields by
      // their senders takes them, except one that carries an own-funds attestation, unless it also attests own funds itself.
      ...(light ? { light: true, ...(sendersShields ? { shields: 'senders' as const } : {}),
        ...(sendersShields && ownFundsAttestations ? { ownFunds: 'thornode' as const } : {}) } : {}),
      signerOpen: address => monitor.signerGate(address).open,
      signerClosedReason: address => {
        const gate = monitor.signerGate(address)
        if (gate.open === false && gate.reason === 'node_state_unknown') return 'unknown'
        // D16: a registered node outside the active set waits for a churn: not inactive, standing by.
        return gate.open === false && gate.reason === 'node_standby' ? 'standby' : 'inactive'
      },
      signerStatus: address => {
        const state = monitor.signerState(address)
        return state ? { linked: state.linked, active: state.active } : undefined
      },
      // Node mimir `pause_registrations` (D2) refuses registrations only.
      registrationOpen: () => monitor.registrationGate().open,
    }
    // D10: admit due entries from a linked relayer account of the active node (anyone may; the package does).
    const crank = config.admissionCrank && reader.admissionConfig ? createAdmissionCrank({
      readAdmission: () => reader.admissionConfig!(), height: () => reader.height(),
      senders: () => executors.filter(executor => executor.nodeMessage && monitor.signerGate(executor.address).open)
        .map(executor => ({ address: executor.address, send: message => executor.nodeMessage!(message) })),
      intervalMs: config.admissionCheckMs, metrics, log,
    }) : undefined
    // D16: the churn's crank, from one of the node's own signer accounts once `churn_status` shows the churn due. A node on standby
    // sends it too: it is the node that takes a slot, and the rotation does not wait for anyone else (the contract refuses a second
    // crank in the same interval, which is a normal answer).
    const churnCrank = reader.churnStatus ? createChurnCrank({
      readChurn: () => reader.churnStatus!(),
      senders: () => {
        const snapshot = monitor.snapshot()
        if (!snapshot || !(snapshot.active || snapshot.standby)) return []
        return executors.filter(executor => executor.churn && monitor.signerState(executor.address)?.linked).map(executor => ({
          address: executor.address,
          // The churn just changed who is active, this node maybe: read the state at once instead of at the next 15 s check.
          send: async () => {
            const result = await executor.churn!()
            monitor.refresh().catch(() => undefined)
            return result
          },
        }))
      },
      metrics, log, ...params.churnTiming,
    }) : undefined
    // D10/D10b: screen the pending queue again while it waits and vote on a flag (only a flag).
    const toSender = (executor: V2RelayExecutor): VoteSender => ({ address: executor.address, send: message => executor.nodeMessage!(message) })
    const voter = reader.pendingDeposits ? createRejectVoter({
      operator: config.operator,
      pendingDeposits: (startAfter, limit) => reader.pendingDeposits!(startAfter, limit),
      evidenceOf: createPendingEvidence({ screener, accounting }),
      senders: () => config.rejectVoteSender === 'operator'
        ? (extras.voteExecutor?.nodeMessage ? [toSender(extras.voteExecutor)] : [])
        : config.rejectVoteSender === 'relayer'
        ? executors.filter(executor => executor.nodeMessage && monitor.signerGate(executor.address).open).map(toSender)
        : [],
      voting: config.rejectVoteSender !== 'off',
      record: decision => screeningLog.append([decision]),
      active: () => monitor.snapshot()?.active === true,
      canScreen: () => screener.canServe(),
      intervalMs: config.rejectCheckMs, rescreenMs: config.rejectRescreenMs, metrics, log,
    }) : undefined
    const router = createV2NodeRouter({
      chainId: params.chainId, proxyContract: params.proxyContract, operator: config.operator,
      addressPrefix: params.prefix, attestationKey, attestationPublicKey: publicKey, monitor, screener,
      height: () => reader.height(), failoverHeights: () => confirmer.heights(),
      signers, validityBlocks: config.attestationValidityBlocks, degradedAttestations,
      index: { mode: index.mode, ownFunds: ownFundsAttestations, ...(lightOwnFunds && index.ownFundsRpc ? { ownFundsRpc: index.ownFundsRpc } : {}) },
      requestsPerMinute: config.attestationRequestsPerMinute,
      globalRequestsPerMinute: config.attestationGlobalRequestsPerMinute,
      release: config.release, metrics,
      ...(depositSources ? { depositSources } : {}),
      ...(accounting ? { accounting } : {}), shieldableRequestsPerMinute: config.shieldableRequestsPerMinute,
      shieldableGlobalRequestsPerMinute: config.shieldableGlobalRequestsPerMinute,
      shieldableMaxPendingPerClient: config.shieldableMaxPendingPerClient,
      admission: { ...(crank ? { crank } : {}), ...(voter ? { voter } : {}), rejectVoteSender: config.rejectVoteSender },
      ...(churnCrank ? { churn: { crank: churnCrank } } : {}),
      independentFailovers: confirmer.configured,
      // D12: own-funds attestations where the contract takes them; each decision goes to the screening record.
      ...(ownFundsAttestations ? { ownFunds: { record: decision => screeningLog.append([decision]), knownRoot: rootCheck! } } : {}),
    })
    monitor.start()
    heartbeat.start()
    // THORNode's pool depths at each bucket end, recorded from now on (the bucket ends THORNode still holds first).
    for (const prices of [...thornodePrices, ...finReferences]) prices.start()
    crank?.start()
    churnCrank?.start()
    voter?.start()
    provider.start()
    // The first online health check (F3) before the node publishes anything: its first answer on
    // GET /node is then the true screening mode. Bounded by the Ozone timeout.
    let waited: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      provider.started ? provider.started() : Promise.resolve(),
      new Promise<void>(resolve => { waited = setTimeout(resolve, config.screening.ozoneTimeoutMs + 1_000) }),
    ])
    if (waited) clearTimeout(waited)
    return {
      screener, screen, accounting, monitor, heartbeat, relayGate, router, ...(crank ? { crank } : {}), ...(churnCrank ? { churnCrank } : {}),
      ...(voter ? { voter } : {}), rejectVoteSender: config.rejectVoteSender, ownFundsAttestations,
      index: indexInfo({ mode: index.mode, ownFunds: ownFundsAttestations, ...(sendersShields ? { shields: 'senders' as const } : {}),
        ...(lightOwnFunds && index.ownFundsRpc ? { ownFundsRpc: index.ownFundsRpc } : {}) }),
      stop() {
        monitor.stop(); heartbeat.stop(); crank?.stop(); churnCrank?.stop(); voter?.stop(); provider.stop()
        for (const prices of [...thornodePrices, ...finReferences]) prices.stop()
      },
    }
  }
  /**
   * The node-service messages every node signer may send besides relays and
   * heartbeats (relayer.ts `nodeMessages`; the release's submission gate
   * allows exactly these): the admission crank when it is on, and the reject
   * votes when a linked relayer account sends them.
   */
  const nodeMessages: Array<'admit_deposits' | 'reject_pending_deposit'> = [
    ...(config.admissionCrank ? ['admit_deposits' as const] : []),
    // D10b: the node's linked relayer accounts cast its reject votes (the default sender).
    ...(config.rejectVoteSender === 'relayer' ? ['reject_pending_deposit' as const] : []),
  ]
  return {
    screener, screen, accounting, reader, publicKey, start, nodeMessages,
    index: indexInfo({ mode: index.mode, ownFunds: index.ownFunds, ...(sendersShields ? { shields: 'senders' as const } : {}),
      ...(lightOwnFunds && index.ownFundsRpc ? { ownFundsRpc: index.ownFundsRpc } : {}) }),
  }
}
