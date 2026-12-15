const http = require('http')
const express = require('express')
require('dotenv').config()
var cors = require('cors')

import { createV2RecoveryRouter } from './v2/api'
import { attestV2Deployment, createV2ChainSource } from './v2/chain'
import { createRelayMetrics, startRelayMetricsLog } from './v2/metrics'
import { createV2RelayRouter } from './v2/relayApi'
import { createCosmjsV2Relayer, parseReadFailoverRpcs } from './v2/relayer'
import { parseSponsoredActions, parseV2MinFees } from './v2/relayPolicy'
import { V2RegistrationSponsorship } from './v2/registrationSponsorship'
import { parseV2NodeConfig, parseV2NodeMode } from './v2/nodeConfig'
import { allowLoopbackHttp, loopbackHttpWarning, parseRpcV2 } from './v2/endpoints'
import { prepareV2Node } from './v2/nodeService'
import { mountNodeRoutes } from './v2/routes'
import { createNodeChainReader, NodeChainReader } from './v2/node/chain'
import { assertOffModeProxy, createOffModeGate, ProxyKind, readProxyKind } from './v2/proxyMode'
import {
  parseCorsOrigins, parseListenSettings, parseRequireHttps, parseRequireHttpsAllowLoopbackHttp, parseTrustProxyHops, requireHttpsGate,
  trustProxySetting,
} from './security'

// PORT on LISTEN_HOST (default 127.0.0.1): only this host unless set otherwise, with a warning.
const listen = parseListenSettings(process.env)

const app = express()

/** Optional non-negative integer setting; absent or empty means the default. */
const optionalInteger = (name: string, fallback: number): number => {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${name}`)
  return Number(raw)
}

// Forwarded headers count only on connections from this host (set once listening, below).
const trustProxyHops = parseTrustProxyHops(process.env.TRUST_PROXY_HOPS)
// REQUIRE_HTTPS: off unless set (the packaged node's runtime.json always sets it); the escape
// hatch is a development-only exception the packaged runtime refuses (packaging/bootstrap.cjs).
const requireHttps = parseRequireHttps(process.env.REQUIRE_HTTPS)
const requireHttpsAllowLoopbackHttp = parseRequireHttpsAllowLoopbackHttp(process.env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP)

app.use(express.json({ limit: '128kb' }))
app.use(cors({
  // Browser access is fail-closed unless exact application origins are set.
  // Requests without an Origin header (health checks/server-to-server) still work.
  origin: parseCorsOrigins(process.env.CORS_ORIGIN),
  // Busy and not-accepted answers say when to retry; let allowed origins read it.
  exposedHeaders: ['Retry-After'],
}))
// Every route below (the packaged node is reached only through nginx's /private-api/, which
// strips to this app's root): refuse a request that did not arrive over https, once REQUIRE_HTTPS
// is set. req.secure honors TRUST_PROXY_HOPS only once 'trust proxy' is set, below, after listen();
// no request reaches here before then (audit vn35).
app.use(requireHttpsGate(requireHttps, requireHttpsAllowLoopbackHttp))

app.get("/", (req, res) => {
  res.send({ service: 'Redacted', ready: true })
})

const mountV2RecoveryApi = async () => {
  const rpc = process.env.REDACTED_RPC
  const proxyContract = process.env.REDACTED_PROXY
  const chainId = process.env.REDACTED_CHAIN_ID
  if (!rpc || !proxyContract || !chainId) {
    throw new Error('REDACTED_RPC, REDACTED_PROXY, and REDACTED_CHAIN_ID are required')
  }
  // https, or plain http to this host only with REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true, like every producer.
  if (parseRpcV2(process.env).loopbackHttp) console.warn(loopbackHttpWarning('REDACTED_RPC'))
  const readRpcs = parseReadFailoverRpcs(process.env.REDACTED_RELAYER_READ_FAILOVER_RPCS,
    allowLoopbackHttp(process.env, 'REDACTED_RELAYER_READ_FAILOVER_RPCS'))
  if (readRpcs.some(url => new URL(url).protocol === 'http:')) console.warn(loopbackHttpWarning('REDACTED_RELAYER_READ_FAILOVER_RPCS'))
  const {
    callRelayerFeeCaps, registrationFee, protocolFeePolicy, readProtocolFeePolicy, readCallFeeQuote, readRegistrationFee,
  } = await attestV2Deployment({
    rpc,
    proxyContract,
    expectedProxyCodeId: process.env.REDACTED_EXPECTED_PROXY_CODE_ID,
    expectedSubwalletCodeId: process.env.REDACTED_EXPECTED_SUBWALLET_CODE_ID,
    expectedSubwalletCodeChecksum:
      process.env.REDACTED_EXPECTED_SUBWALLET_CODE_CHECKSUM,
    expectedProxyAdmin: process.env.REDACTED_EXPECTED_PROXY_ADMIN,
    // Relays within this window share one attested fee-policy read.
    feePolicyCacheMs: optionalInteger('REDACTED_RELAYER_FEE_POLICY_CACHE_MS', 2_000),
  })
  // A deployment whose attested config has a fee policy version gets fee
  // authorization and the fee checks. A legacy deployment has neither and
  // relays exactly as before (it can only gain a policy through a code
  // migration, which fails the pinned code ID until the service is updated).
  const feeAware = protocolFeePolicy !== undefined
  // Recovery reads (/tree, /notes, /nullifiers) only outside K mode, each pinned to one
  // height: the K client never calls them (it reads the contract through two independent
  // LCDs), and a node would only repeat REDACTED_RPC's unproven answers (audit). /deployment stays.
  const kMode = parseV2NodeMode(process.env) === 'k'
  // Off mode screens nothing: legitimate only against the legacy proxy (audit vn37). Screening follows the
  // contract, not a setting: against a K proxy off mode does not start ("Mode: ..."), and the proxy is looked at
  // again every few minutes while it runs (below). The reader connects on first use (a failure is "unknown").
  let proxyReader: Promise<NodeChainReader> | undefined
  const readKind = kMode ? undefined : async (): Promise<ProxyKind> => {
    proxyReader ??= createNodeChainReader({ rpc, proxyContract, prefix: process.env.PREFIX || 'thor' })
      .catch(error => { proxyReader = undefined; throw error })
    const reader = await proxyReader
    return readProxyKind(message => reader.query(message))
  }
  if (readKind) await assertOffModeProxy(readKind)
  const source = kMode ? undefined : await createV2ChainSource(rpc, proxyContract)
  mountNodeRoutes(app, createV2RecoveryRouter({
    ...(source ? { source } : {}),
    chainId,
    proxyContract,
    // Per client (IPv4 address or IPv6 /64), and all recovery requests together.
    requestsPerMinute: Number(process.env.REDACTED_RECOVERY_REQUESTS_PER_MINUTE || '120'),
    ...(process.env.REDACTED_RECOVERY_GLOBAL_REQUESTS_PER_MINUTE
      ? { globalRequestsPerMinute: optionalInteger('REDACTED_RECOVERY_GLOBAL_REQUESTS_PER_MINUTE', 1_200) } : {}),
    cacheTtlMs: Number(process.env.REDACTED_RECOVERY_CACHE_TTL_MS || '2000'),
  }))

  // K mode (relayer nodes) only with REDACTED_NODE_MODE=k; otherwise undefined and
  // nothing below changes.
  const nodeConfig = parseV2NodeConfig(process.env)
  const privateKey = process.env.REDACTED_RELAYER_KEY
  if (!privateKey) {
    if (nodeConfig) throw new Error('K mode needs the relayer signer keys')
    console.warn('Redacted relayer disabled: REDACTED_RELAYER_KEY is not configured')
    return
  }
  const prefix = process.env.PREFIX
  const gasPrice = process.env.REDACTED_RELAYER_GAS_PRICE
  if (!prefix || !gasPrice) throw new Error('PREFIX and REDACTED_RELAYER_GAS_PRICE are required')
  const sponsoredActions = parseSponsoredActions(process.env.REDACTED_RELAYER_SPONSORED_ACTIONS || '')
  // Sponsored registration: the operator's cap and limits. The fee paid is the chain's own
  // registration_fee, read right before each registration (the DAO can raise it at once, D2);
  // above the cap sponsorship pauses until the operator raises it (a budget decision).
  let registrationSponsorship: V2RegistrationSponsorship | undefined
  if (sponsoredActions.has('register_control')) {
    if (!registrationFee || !process.env.REDACTED_REGISTRATION_SPONSOR_MAX_FEE ||
        !process.env.REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET ||
        !process.env.REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT ||
        !process.env.REDACTED_REGISTRATION_SPONSOR_JOURNAL) {
      throw new Error('Registration sponsorship requires an attested fee and explicit operator limits/journal')
    }
    const maximum = parseV2MinFees(process.env.REDACTED_REGISTRATION_SPONSOR_MAX_FEE)
    // The cap names the fee's denomination (a DAO update changes the amount, never the denomination).
    if (maximum.size !== 1 || !maximum.has(registrationFee.denom)) {
      throw new Error('Invalid REDACTED_REGISTRATION_SPONSOR_MAX_FEE')
    }
    registrationSponsorship = {
      maxFee: { denom: registrationFee.denom, amount: maximum.get(registrationFee.denom)!.toString() },
      dailyBudget: process.env.REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET,
      maxRegistrationsPerDay: Number(process.env.REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT),
      journalPath: process.env.REDACTED_REGISTRATION_SPONSOR_JOURNAL,
    }
    if (BigInt(registrationFee.amount) > BigInt(registrationSponsorship.maxFee.amount)) {
      console.warn('Redacted relayer: the chain\'s registration fee is above REDACTED_REGISTRATION_SPONSOR_MAX_FEE; ' +
        'account creation is not sponsored until the cap is raised')
    }
  }
  const metricsIntervalMs = optionalInteger('REDACTED_RELAYER_METRICS_INTERVAL_MS', 60_000)
  if (metricsIntervalMs !== 0 && metricsIntervalMs < 1_000) throw new Error('Invalid REDACTED_RELAYER_METRICS_INTERVAL_MS')
  // Aggregate counts only (no addresses, amounts, hashes or client addresses).
  const metrics = createRelayMetrics()
  // Off mode: once the proxy answers as a K proxy, every signer and the relay route refuse relays (503,
  // kind node_mode_required) until the node restarts in K mode.
  const modeGate = readKind ? createOffModeGate({ readKind, metrics }) : undefined
  modeGate?.start()
  // K mode: screening and the node checks, prepared before any signer exists.
  const node = nodeConfig ? await prepareV2Node({
    config: nodeConfig, rpc, proxyContract, chainId, prefix, sponsoredActions, metrics, readRpcs,
  }) : undefined
  const signerConfig = {
    rpc,
    proxyContract,
    prefix,
    gasPrice,
    maxSimulatedGas: process.env.REDACTED_RELAYER_MAX_SIMULATED_GAS,
    gasMultiplier: process.env.REDACTED_RELAYER_GAS_MULTIPLIER,
    minExpiryBlocks: process.env.REDACTED_RELAYER_MIN_EXPIRY_BLOCKS,
    chainId,
    metrics,
    // Reads fail over in this order after REDACTED_RPC; broadcasts stay on REDACTED_RPC.
    readRpcs,
    readTimeoutMs: optionalInteger('REDACTED_RELAYER_READ_TIMEOUT_MS', 8_000),
    simulateTimeoutMs: optionalInteger('REDACTED_RELAYER_SIMULATE_TIMEOUT_MS', 12_000),
    // Every signer (primary and additional) checks fees the same way.
    ...(feeAware ? { readProtocolFeePolicy, readCallFeeQuote, sponsoredActions } : {}),
    // K mode: every signer screens the same way and may send heartbeats, the churn's crank (D16) and the admission crank (D10).
    ...(node ? { screen: node.screen, nodeHeartbeat: true, nodeChurn: true, nodeMessages: node.nodeMessages } : {}),
    // Off mode: no signer relays once the proxy answered as a K proxy.
    ...(modeGate ? { relayOpen: () => modeGate.open() } : {}),
  }
  const executor = await createCosmjsV2Relayer({ ...signerConfig, privateKey, registrationSponsorship })
  // Optional extra signers (operator-provisioned keys, each a funded account)
  // with their own queues. Only the primary sponsors registration. Each is
  // created through the same exported factory as the primary.
  const additionalKeys = (process.env.REDACTED_RELAYER_ADDITIONAL_KEYS || '').split(',').map(key => key.trim()).filter(Boolean)
  if (additionalKeys.length > 15) throw new Error('Invalid REDACTED_RELAYER_ADDITIONAL_KEYS')
  const additionalExecutors = []
  for (const key of additionalKeys) {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid REDACTED_RELAYER_ADDITIONAL_KEYS')
    additionalExecutors.push(await createCosmjsV2Relayer({ ...signerConfig, privateKey: key }))
  }
  const signerAddresses = [executor.address, ...additionalExecutors.map(extra => extra.address)]
  if (new Set(signerAddresses).size !== signerAddresses.length) throw new Error('Duplicate relayer signer key')
  // D10b: reject votes come from a linked relayer account; the operator key is used only when configured
  // (REDACTED_NODE_REJECT_VOTE_SENDER=operator), in a signer that sends reject votes and relays nothing.
  const voteExecutor = nodeConfig?.rejectVoteSender === 'operator' ? await createCosmjsV2Relayer({
    rpc, proxyContract, prefix, gasPrice, chainId, metrics, readRpcs,
    maxSimulatedGas: process.env.REDACTED_RELAYER_MAX_SIMULATED_GAS, gasMultiplier: process.env.REDACTED_RELAYER_GAS_MULTIPLIER,
    readTimeoutMs: optionalInteger('REDACTED_RELAYER_READ_TIMEOUT_MS', 8_000),
    simulateTimeoutMs: optionalInteger('REDACTED_RELAYER_SIMULATE_TIMEOUT_MS', 12_000),
    privateKey: nodeConfig.operatorKeyHex!, nodeMessages: ['reject_pending_deposit'], relays: false,
  }) : undefined
  if (voteExecutor && voteExecutor.address !== nodeConfig?.operator) {
    throw new Error('K mode: the operator key credential is not the key of REDACTED_NODE_OPERATOR')
  }
  if (voteExecutor && signerAddresses.includes(voteExecutor.address)) {
    throw new Error('K mode: the operator is also a relay signer; use REDACTED_NODE_REJECT_VOTE_SENDER=relayer')
  }
  // K mode startup gate (R5): the contract's digest must match (else no
  // start); relays through a signer not linked to the active node, and
  // attestations without the registered key, stay closed until the monitor
  // sees them ready. Then heartbeats and the node routes.
  const nodeRuntime = node ? await node.start([executor, ...additionalExecutors], { voteExecutor }) : undefined
  if (nodeRuntime) mountNodeRoutes(app, nodeRuntime.router)
  const requestsPerMinute = Number(process.env.REDACTED_RELAYER_REQUESTS_PER_MINUTE || '30')
  mountNodeRoutes(app, createV2RelayRouter({
    executor,
    additionalExecutors,
    chainId,
    proxyContract,
    requestsPerMinute,
    globalRequestsPerMinute: Number(
      process.env.REDACTED_RELAYER_GLOBAL_REQUESTS_PER_MINUTE || '300',
    ),
    maxQueueDepth: optionalInteger('REDACTED_RELAYER_MAX_QUEUE_DEPTH', 10),
    maxQueueWaitMs: optionalInteger('REDACTED_RELAYER_MAX_QUEUE_WAIT_MS', 60_000),
    maxPendingPerClient: optionalInteger('REDACTED_RELAYER_MAX_PENDING_PER_CLIENT', 2),
    expirySettleMarginBlocks: optionalInteger('REDACTED_RELAYER_EXPIRY_SETTLE_MARGIN_BLOCKS', 10),
    preflightConcurrency: optionalInteger('REDACTED_RELAYER_PREFLIGHT_CONCURRENCY', 4),
    preflightMaxWaitMs: optionalInteger('REDACTED_RELAYER_PREFLIGHT_MAX_WAIT_MS', 20_000),
    // Per client (IPv4 address or IPv6 /64) and UTC day; 1 to 10,000. All /64s of one
    // IPv6 /48 together: four clients' worth unless set (at least the per-client limit).
    registrationsPerClientPerDay: optionalInteger('REDACTED_REGISTRATION_SPONSOR_PER_CLIENT_DAILY_LIMIT', 3),
    ...(process.env.REDACTED_REGISTRATION_SPONSOR_PER_NETWORK_DAILY_LIMIT ? {
      registrationsPerNetworkPerDay: optionalInteger('REDACTED_REGISTRATION_SPONSOR_PER_NETWORK_DAILY_LIMIT', 12),
    } : {}),
    metrics,
    // Relays that failed on-chain stay retired until their proofs expire, across restarts.
    ...(process.env.REDACTED_RELAYER_FAILED_INTENT_JOURNAL ? { failedIntentJournal: process.env.REDACTED_RELAYER_FAILED_INTENT_JOURNAL } : {}),
    ...(feeAware ? { readProtocolFeePolicy } : {}),
    // GET /relayer offers registration at the chain's current fee, within the cap.
    ...(registrationSponsorship ? { readRegistrationFee } : {}),
    ...(nodeRuntime ? { node: nodeRuntime.relayGate } : {}),
    ...(modeGate ? { modeGate } : {}),
    policy: {
      addressPrefix: prefix,
      minFees: parseV2MinFees(process.env.REDACTED_RELAYER_MIN_FEES || ''),
      callRelayerFeeCaps,
      registrationMaxFee: registrationSponsorship?.maxFee,
      sponsoredActions,
      feeAuthorization: feeAware,
      // D12: shields may carry an own-funds attestation where the contract takes them (the node's self-check).
      ownFunds: nodeRuntime?.ownFundsAttestations === true,
      maxCiphertextBytes: Number(process.env.REDACTED_MAX_CIPHERTEXT_BYTES || '4096'),
      maxMessageBytes: Number(process.env.REDACTED_RELAYER_MAX_MESSAGE_BYTES || '65536'),
      maxCalls: Number(process.env.REDACTED_RELAYER_MAX_CALLS || '16'),
    },
  }))
  // One JSON line per interval on stdout; never a listener on any port.
  if (metricsIntervalMs > 0) startRelayMetricsLog(metrics, { intervalMs: metricsIntervalMs })
}

const start = async () => {
  // Never advertise readiness before the configured contract bytecode and
  // admin state have been attested and every enabled route is mounted.
  await mountV2RecoveryApi()
  const httpServer = http.createServer(app)
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(listen.port, listen.host, () => resolve())
  })
  // The packaged node listens on its systemd socket instead (packaging/bootstrap.cjs): no port then.
  const bound = httpServer.address()
  const tcp = bound !== null && typeof bound === 'object'
  // Every peer of the Unix socket is on this host (nginx); on TCP only loopback peers are.
  app.set('trust proxy', trustProxySetting(trustProxyHops, !tcp))
  if (tcp && listen.warning) console.warn(listen.warning)
  console.log('Http Server running', tcp ? `on ${listen.host} port ${(bound as { port: number }).port}` : 'on its service socket')
}

start().catch(error => {
  console.error('Unable to start Redacted API', error)
  // K mode refusals are fixed text without secrets or request data (signers by
  // index): written directly, so an operator sees them even where the release
  // bootstrap silences console.error.
  const message = error instanceof Error ? error.message : ''
  if (/^(Relayer node is not ready: |The contract attestation digest differs|K mode[ :]|Chain: |Mode: )/.test(message)) {
    process.stderr.write(`Redacted node refused to start: ${message}\n`)
  }
  process.exitCode = 1
})
