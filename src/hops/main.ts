import { createServer } from 'node:http'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const express = require('express')

import { createRelayMetrics, startRelayMetricsLog } from '../v2/metrics'
import { createNodeSnapshotSource } from '../v2/nodeService'
import { parseSnapshotUrls } from '../v2/nodeConfig'
import { allowLoopbackHttp } from '../v2/endpoints'
import { createScreeningLog } from '../v2/screening/log'
import { createOzoneClient, DEFAULT_OZONE_TIMEOUT_MS, parseOzoneUrl } from '../v2/screening/ozone'
import { createOzoneProvider } from '../v2/screening/provider'
import {
  createScreener, DEFAULT_FRESH_TTL_MS, DEFAULT_RECENT_TTL_MS, DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS, DEFAULT_SNAPSHOT_MAX_AGE_MS, THORCHAIN_CHAINS,
} from '../v2/screening/screener'
import { createLedgerStore, ledgerStoreDir } from '../v2/screening/ledgerStore'
import { createEndedSwapStore, createSendersAccounting, createSendersSources } from '../v2/screening/shieldSenders'
import { readPolicyOverlay, shippedOwnFundsContractPolicy, shippedSelfOnlyContracts, verifyOwnFundsContractPolicyPin } from '../v2/screening/userPriced'
import { startFailureMessage } from './node/startFailure'
import { agreeingBooks, agreeingPools, createFinMarkets, createPoolRecorder, createThornodePools, createThornodePrices, poolOldRecordFile, poolRecordFile } from '../v2/screening/thornodePrices'
import { createInboundChains, thornodeInboundAddresses } from './node/inboundChains'
import { thornodeBondNode } from './node/bondNode'
import { thornodeLiquidityRecord } from './node/liquidityRecord'
import { noSnapshotSource } from '../v2/screening/snapshot'
import { parseRequireHttps, parseRequireHttpsAllowLoopbackHttp, parseTrustProxyHops, trustProxySetting } from '../security'
import { mountHopsApi } from './api/serve'
import { SLH_DSA_SHA2_128S } from './primitives/slhdsa'
import { servedEndpointNote } from './protocol/endpoints'
import { setAddressPrefix } from './protocol/schema'
import { parseHopsConfig } from './config'
import { createCosmjsHopsChain } from './node/chain'
import { verifierContractsOf } from './node/chainTypes'
import { createCosmjsDriveEscrowChain } from './node/driveChain'
import { createDriveProver, DriveProverError } from './node/driveProver'
import { loadDriveKeys } from './node/driveSeal'
import { parseExtraList } from './node/relayScreen'
import { parseForcedExitJob } from './node/forcedExit'
import { ownFundsFromAccounting, withArchiveBackfill } from './node/ownFunds'
import { createArchiveBackfill } from './node/reindexAccount'
import { createOwnFundsIndexer } from './node/ownFundsIndex'
import { checkDeployment, checkLeafEncodings } from './node/selfCheck'
import { createHopsNode } from './node/service'
import { createCosmjsSubmitter } from './node/submitter'
import { createCosmjsTxSource } from './node/txSource'
import { createOnionFetch } from './node/torSocks'
import { createCommandVerifier, createMockVerifier } from './node/verifiers'
import { createCommandAggregator } from './node/batch'
import { readDiskStatus } from './node/health'
import { parseWatchtowerOwner } from './node/watchtower'
import { loadKeyPair } from './signer/keyFile'
import { startSignerProcess } from './signer/signerClient'

/**
 * The HOPS Strict node (`npm run start-hops`): reads its settings (config.ts), checks the deployment (the proxy's
 * `deployment_id` must be `H(chain id at instantiation, proxy)`) and its attestation leaf encodings against the proxy's
 * (node/selfCheck.ts), starts the signer process with the attestation key file,
 * builds screening (Ozone, as today) and, with the operator's own tracing RPC, own-funds readings (the light-node logic),
 * and serves `/hops/v1` on its port (the packaged node behind nginx's `/private-api/`, with access logs off). It writes
 * fixed status lines only: never a request, an address of a client or a key.
 */
const start = async () => {
  const env = process.env
  const config = parseHopsConfig(env)
  setAddressPrefix(config.prefix)
  const metrics = createRelayMetrics()
  const log = (line: string) => console.warn(line)
  // Pass 14 (D12): the DAO's own-funds contract policy ships with the release under the DAO's pin; a node whose copy differs does not start.
  const policyHash = verifyOwnFundsContractPolicyPin()
  const policy = shippedOwnFundsContractPolicy(config.prefix)
  const selfOnly = config.ownFundsPolicyOverlay ? shippedSelfOnlyContracts(config.prefix).tightened(readPolicyOverlay(config.ownFundsPolicyOverlay, { prefix: config.prefix })) : policy.selfOnly
  log(`HOPS node: own-funds contract policy ${policyHash.slice(0, 16)}… (${policy.selfOnly.entries.length} self-only, ${policy.userPriced.entries.length} user-priced entries${config.ownFundsPolicyOverlay ? `; the overlay leaves ${selfOnly.entries.length} self-only` : ''})`)
  const chain = await createCosmjsHopsChain({ rpc: config.rpc, proxy: config.proxy })
  const deployment = await checkDeployment(chain, config.chainId, config.proxy)
  const leaves = await checkLeafEncodings(chain, deployment, config.operator)
  if (leaves.status === 'unsupported') log('HOPS node: this proxy lacks a leaf digest query; the attestation leaf encodings it has no query for were not checked against it')
  // Errata E-108: the own-funds leaf the proxy checks now; the node reads it again when the proxy's code changes (ownLeafForm.ts).
  if (leaves.ownLeaf) log(`HOPS node: own-funds leaves ${leaves.ownLeaf === 'slots_used' ? 'bind the account\'s slots_used (errata E-108)' : 'bind the nonce only (release B)'}`)
  // Release C's registry also takes http for a v3 .onion host; release B's (the release C probe answers no) takes https only.
  const endpointNote = servedEndpointNote(config.endpoint, chain.admitsOwnReturns ? await chain.admitsOwnReturns().catch(() => true) : false)
  if (endpointNote) log(endpointNote)
  const signer = await startSignerProcess({ keyFile: config.attestKeyFile, deployment, node: config.operator, ...(config.attestVk ? { expectedPublicKey: config.attestVk } : {}) })
  const relayerKey = env.REDACTED_RELAYER_KEY
  if (!relayerKey || !/^[0-9a-f]{64}$/.test(relayerKey)) throw new Error('HOPS node: the relayer account credential (REDACTED_RELAYER_KEY) is required')
  // KI-9: the heartbeat also goes to the operator's other RPCs (HOPS_HEARTBEAT_RPCS), so that it lands in the first blocks after a halt.
  const submitter = await createCosmjsSubmitter({ rpc: config.rpc, proxy: config.proxy, privateKeyHex: relayerKey, prefix: config.prefix, gasPrice: config.gasPrice, chainId: config.chainId,
    ...(config.heartbeatRpcs.length ? { heartbeatRpcs: config.heartbeatRpcs } : {}) })
  if (config.heartbeatRpcs.length) log(`HOPS node: heartbeats go to REDACTED_RPC and ${config.heartbeatRpcs.length} more RPC${config.heartbeatRpcs.length === 1 ? '' : 's'} (HOPS_HEARTBEAT_RPCS)`)
  delete env.REDACTED_RELAYER_KEY
  const independent = config.independentVerifier.kind === 'mock' ? createMockVerifier(config.chainId) : createCommandVerifier({ path: config.independentVerifier.path })

  // Screening as today (Ozone online and its signed snapshots, the screening record).
  const stateDir = env.REDACTED_SCREENING_STATE_DIR || join(config.stateDir, 'screening')
  const snapshotUrls = parseSnapshotUrls(env.REDACTED_SCREENING_SNAPSHOT_URL, allowLoopbackHttp(env, 'REDACTED_SCREENING_SNAPSHOT_URL'))
  const snapshotSigners = (env.REDACTED_SCREENING_SNAPSHOT_SIGNERS || '').split(',').map(item => item.trim()).filter(Boolean)
  const snapshotMaxAgeMs = Number(env.REDACTED_SCREENING_SNAPSHOT_MAX_AGE_MS || DEFAULT_SNAPSHOT_MAX_AGE_MS)
  const snapshot = createNodeSnapshotSource({ stateDir, snapshotUrls, snapshotSigners, snapshotRefreshMs: 600_000, snapshotMaxAgeMs }, { metrics, log }) ?? noSnapshotSource
  const ozoneUrl = env.REDACTED_SCREENING_OZONE_URL === '' ? undefined : parseOzoneUrl(env.REDACTED_SCREENING_OZONE_URL, allowLoopbackHttp(env, 'REDACTED_SCREENING_OZONE_URL'))
  const ozoneTimeoutMs = Number(env.REDACTED_SCREENING_OZONE_TIMEOUT_MS || DEFAULT_OZONE_TIMEOUT_MS)
  const online = ozoneUrl ? createOzoneClient({ url: ozoneUrl, timeoutMs: ozoneTimeoutMs, ...(env.REDACTED_SCREENING_OZONE_API_KEY ? { apiKey: env.REDACTED_SCREENING_OZONE_API_KEY } : {}),
    responseSigners: [], allowLoopbackHttp: allowLoopbackHttp(env, 'REDACTED_SCREENING_OZONE_URL') }) : undefined
  if (!online && snapshot === noSnapshotSource) throw new Error('HOPS node: screening needs Ozone: an online API URL or a verified Ozone snapshot')
  const provider = createOzoneProvider({ snapshot, online, freshSnapshotMs: snapshotMaxAgeMs, secondOpinion: false, healthProbe: { address: config.operator, chain: 'THOR' } })
  const screeningLog = createScreeningLog({ dir: stateDir, maxDayBytes: config.screeningRecordMaxDayBytes, maxTotalBytes: config.screeningRecordMaxTotalBytes })
  // Open-all N6: the payout chains THORNode lists beyond the built-in ones (inboundChains.ts), screened where Ozone covers them.
  const inboundChains = createInboundChains({ read: thornodeInboundAddresses(config.rpc), metrics, log })
  inboundChains.start()
  const screener = createScreener({
    provider, log: screeningLog, chains: THORCHAIN_CHAINS, moreChains: () => inboundChains.chains(), strict: () => env.REDACTED_SCREENING_STRICT === 'true', freshTtlMs: DEFAULT_FRESH_TTL_MS,
    recentTtlMs: DEFAULT_RECENT_TTL_MS, snapshotMaxAgeMs, snapshotDegradedMaxAgeMs: DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS, exitsRequireFresh: false, metrics, warn: log,
  })
  screener.restore()
  provider.start()

  // Own funds of Spending accounts on the operator's own tracing RPC, priced by THORNode's pool depths (the light-node logic, §8.2), with
  // the persistent own-funds index (ledgerStore.ts): the reader's checkpoints under the state directory, and the follower that keeps every
  // registered account's checkpoint inside THORNode's window of blocks (ownFundsIndex.ts), so that own-money returns stay instant on a
  // box that keeps blocks for nine days only (BOX_HISTORY=window).
  let ownFunds
  let accounting
  let ownFundsIndex
  if (config.ownFundsRpc) {
    const store = config.ownFundsIndex ? createLedgerStore({ dir: ledgerStoreDir(config.stateDir), chainId: config.chainId, proxy: config.proxy, metrics, log }) : undefined
    const sources = createSendersSources({ rpc: config.ownFundsRpc, proxyContract: config.proxy, chainId: config.chainId, addressPrefix: config.prefix, metrics,
      ...(store ? { checkpoints: store } : {}), userPriced: policy.userPriced, selfOnly,
      ...(config.ownFundsBondIndexFrom !== undefined ? { bondIndexFrom: config.ownFundsBondIndexFrom } : {}) })
    // K-N5: FIN's pairs price the tokens with no THORChain pool. REVIEW5-node M1: by FIN's built-in codes (and HOPS_FIN_CODE_CHECKSUMS),
    // with Rujira's later FIN codes found on chain; a listing without a pair is logged.
    const fin = createFinMarkets({ rpc: config.ownFundsRpc, codeChecksums: config.finCodeChecksums, metrics, log })
    // FINAL-GAP KI-N3: the operator's archive RPCs price the bucket ends THORNode pruned (the old payouts of an account the backfill read):
    // the one own archive, or every archive agreeing on the pools and on FIN's books.
    const archives = store && config.ownFundsArchives.length ? config.ownFundsArchives : []
    const archive = archives.length ? {
      pools: agreeingPools(archives.map(rpc => createThornodePools({ rpc, chainId: config.chainId }))),
      books: agreeingBooks(archives.map(rpc => {
        const markets = createFinMarkets({ rpc, codeChecksums: [], metrics })
        return (contract: string, height: number, offset?: number) => markets.book(contract, height, offset)
      })),
    } : undefined
    const prices = createThornodePrices({ pools: createThornodePools({ rpc: config.ownFundsRpc, chainId: config.chainId }),
      recorder: createPoolRecorder({ file: poolRecordFile(stateDir, config.ownFundsRpc), metrics, log }),
      // FU-N9: bucket ends older than 400 days (an old account's payouts the archive backfill read), kept once read in full.
      oldRecorder: createPoolRecorder({ file: poolOldRecordFile(stateDir, config.ownFundsRpc), metrics, log, keep: 'count' }),
      metrics, fin, ...(archive ? { archive } : {}) })
    prices.start()
    // The proxy's verifier contracts (its own configuration: the STARK verifier, a scheduled switch's, the aggregation verifier and the
    // verifier its keys were checked against): a `verify` of one of them beside an account's call leaves the transaction readable
    // (shieldSenders.ts callsOfTx). Read at most once a minute; every verifier this process has seen stays known (a switch does not
    // make an older transaction unreadable while the process lives).
    const verifierContracts = new Set<string>()
    let verifiersReadAt = 0
    const inertContracts = async (): Promise<ReadonlySet<string>> => {
      if (Date.now() - verifiersReadAt > 60_000) {
        // CR-7: with the verifier a settled switch replaced and a scheduled aggregation verifier (verifierContractsOf).
        for (const address of verifierContractsOf(await chain.config())) verifierContracts.add(address)
        verifiersReadAt = Date.now()
      }
      return verifierContracts
    }
    accounting = createSendersAccounting({ screener, sources, proxyContract: config.proxy, addressPrefix: config.prefix, metrics, inertContracts,
      // K-N2: the swaps whose end THORNode recorded stay known across restarts (no lookup again).
      endedSwaps: createEndedSwapStore({ file: join(stateDir, 'ended-swaps.txt'), log }),
      ownFunds: { prices, balancesAt: (address, height) => chain.balancesAt(address, height) } })
    ownFunds = ownFundsFromAccounting(accounting)
    if (store) {
      // FINAL-GAP KI-N3: an account older than this node's chain, with no checkpoint, is read from the archive RPCs on its own.
      const backfill = archives.length ? createArchiveBackfill({ archives, ownArchive: config.ownFundsArchiveOwn, store, chainId: config.chainId, proxy: config.proxy,
        prefix: config.prefix, userPriced: policy.userPriced, selfOnly }) : undefined
      ownFundsIndex = createOwnFundsIndexer({
        read: account => sources.fundingSources.sources(account),
        checkpoint: account => sources.fundingSources.checkpoint?.(account)?.height,
        indexed: () => store.list(),
        forget: account => store.forget(account),
        // The proxy's registry, a page at a time, read at the chain's tip (the `accounts` query of the bulk feeds).
        accounts: async (startAfter, limit) => {
          const answer = await chain.queryAt({ accounts: { start_after: startAfter ?? null, limit } }, await chain.height()) as { accounts?: unknown[] }
          return (answer.accounts ?? []).flatMap(record => (record && typeof record === 'object' && typeof (record as { address?: unknown }).address === 'string'
            ? [(record as { address: string }).address] : []))
        },
        height: () => sources.chain.height(),
        earliest: () => sources.chain.earliestHeight!(),
        followEveryBlocks: config.ownFundsFollowBlocks, intervalMs: config.jobMs, metrics, log,
        ...(backfill ? { backfill } : {}),
      })
      if (backfill) {
        const index = ownFundsIndex
        ownFunds = withArchiveBackfill(ownFunds, account => index.noteUnindexed(account))
      }
      log(`HOPS node: own-funds index at ${store.dir} (${store.list().length} accounts${store.retired ? `; the store found there was for another format, chain or proxy and was moved to ${store.retired}` : ''}` +
        `${backfill ? `; accounts older than this node's chain are read from ${archives.length} archive RPC${archives.length > 1 ? 's that must agree' : ' (the operator\'s own)'}` : ''})`)
    }
  } else {
    log('HOPS node: no HOPS_OWN_FUNDS_RPC: this node attests no own-funds returns (they go without an attestation and wait in the admission window)')
  }

  let watchtowerOwners
  let forcedExits
  if (config.watchtowerFile) {
    const file = JSON.parse(readFileSync(config.watchtowerFile, 'utf8')) as { owners?: unknown[]; forced_exits?: unknown[] }
    watchtowerOwners = (file.owners ?? []).map(owner => parseWatchtowerOwner(owner, config.prefix, path => loadKeyPair(path, SLH_DSA_SHA2_128S)))
    forcedExits = (file.forced_exits ?? []).map(parseForcedExitJob)
  }

  // Stage B, the driven exit: off unless HOPS_DRIVE is set. With it on, the node does not start without a prover it can run for this deployment.
  let drive
  let driveLine: string | undefined
  if (config.drive) {
    const runtimeDir = config.driveRuntimeDir
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
    const answer = await chain.queryAt({ config: {} }, await chain.height()) as { chain_id_at_instantiation?: unknown } | undefined
    const proxyConfig = await chain.config()
    const prover = createDriveProver({
      path: config.driveProver!, runtimeDir, proofTimeoutMs: config.driveProofTimeoutMs,
      // The proxy's mock verifier (a local chain) takes the binary's mock proofs only.
      proverKind: config.independentVerifier.kind === 'mock' ? 'mock' : 'native',
      deployment: {
        chainIdAtInstantiation: typeof answer?.chain_id_at_instantiation === 'string' ? answer.chain_id_at_instantiation : config.chainId,
        chainId: config.chainId, proxy: config.proxy, prefix: config.prefix, deploymentId: Buffer.from(deployment.deploymentId).toString('hex'),
        ...(proxyConfig.accountCodeChecksum ? { accountCodeChecksum: Buffer.from(proxyConfig.accountCodeChecksum).toString('hex') } : {}),
        // vault-core takes the proxy's bounds only (100 to 3,600); outside them its own default stands, and the node asks for fewer blocks anyway.
        ...(proxyConfig.maxExpiryDelta >= 100 && proxyConfig.maxExpiryDelta <= 3_600 ? { maxExpiryDelta: proxyConfig.maxExpiryDelta } : {}),
        localnetFast: config.driveLocalnetFast,
        // The deployment file the binary reads comes from this node's settings alone: with them the binary pins the swap escrow's factory and code.
        ...(config.driveEscrowFactory && config.driveEscrowCodeChecksum ? { swapEscrowFactory: config.driveEscrowFactory, swapEscrowCodeChecksum: config.driveEscrowCodeChecksum } : {}),
      },
    })
    let version: string
    try {
      version = (await prover.check()).version
    } catch (error) {
      const why = error instanceof DriveProverError ? `${error.kind}${error.code ? `: ${error.code}` : ''}` : 'unavailable'
      throw new Error(`HOPS node: HOPS_DRIVE is on and the prover (HOPS_DRIVE_PROVER) cannot be run for this deployment (${why}); refusing to start`)
    }
    drive = {
      keys: loadDriveKeys(join(config.stateDir, 'drive')), prover, runtimeDir, dir: join(config.stateDir, 'drive', 'packages'),
      maxPackages: config.driveMax, perDay: config.drivePerDay, perClientPerDay: config.drivePerClientPerDay, snapshotMaxRecords: config.driveSnapshotMaxRecords,
      ...(config.driveEscrowFactory && config.driveEscrowCodeChecksum
        ? { escrowFactory: config.driveEscrowFactory, escrowCodeChecksum: config.driveEscrowCodeChecksum, escrowChain: await createCosmjsDriveEscrowChain({ rpc: config.rpc }) } : {}),
    }
    driveLine = `HOPS node: the drive role is on (at most ${config.driveMax} packages kept, ${config.drivePerDay} new a day; prover ${version.slice(0, 40)}; ${config.driveEscrowFactory
      ? `escrows at ${config.driveEscrowFactory}` : 'payouts in RUNE only, no escrow factory set'}): this node pays a swap vault's notes to their home itself`
  }

  // D16: the relay screen is always on; the operator may only add refusals.
  const relayScreenExtraList = config.relayScreenExtraList ? parseExtraList(readFileSync(config.relayScreenExtraList, 'utf8')) : undefined
  if (relayScreenExtraList) log(`HOPS node: relay screen with ${relayScreenExtraList.size} extra refusals from the operator's list`)
  const node = await createHopsNode({
    deployment, operator: config.operator, prefix: config.prefix, chain, txSource: await createCosmjsTxSource({ rpc: config.rpc }),
    signer, submitter, independent, screener, ...(ownFunds ? { ownFunds } : {}), ...(accounting ? { accounting } : {}), ...(ownFundsIndex ? { ownFundsIndex } : {}),
    record: decision => screeningLog.append([decision]), roles: config.roles,
    ...(config.peers.length ? { peers: async () => [...config.peers, ...(await chain.activeNodes()).filter(item => item.operator !== config.operator).map(item => item.endpoint)] } : {}),
    allowLoopbackPeers: config.peersAllowLoopbackHttp, ...(config.torSocks ? { onionFetch: createOnionFetch({ socks: config.torSocks }) } : {}), secondProofDir: join(config.stateDir, 'second-proofs'), blobDir: join(config.stateDir, 'blobs'),
    attestLedgerFile: join(config.stateDir, 'deposit-attestations.json'),
    sponsorshipPolicy: config.sponsorship, sponsorshipJournalFile: join(config.stateDir, 'sponsorship.json'),
    ...(relayScreenExtraList ? { relayScreenExtraList } : {}), reviewedAffiliates: config.reviewedAffiliates, zeroAmountAccountChecksums: config.zeroAmountAccountChecksums,
    // NODE STEP 3 (errata E-106): the unpaired RUNE add's record, read on the node's THORNode (relayed on release C only); review M1: a node
    // bond's node, read there too.
    liquidityRecord: thornodeLiquidityRecord(config.rpc), bondNode: thornodeBondNode(config.rpc), partnerReceipts: config.partnerReceipts, ownReturnAdmit: config.ownReturnAdmit, proxyChecksums: config.proxyChecksums,
    ...(watchtowerOwners ? { watchtowerOwners } : {}), ...(forcedExits ? { forcedExits } : {}),
    heartbeatBlocks: config.heartbeatBlocks, attestationValidityBlocks: config.attestationValidityBlocks, maxHoldBlocks: config.maxHoldBlocks,
    holdDir: join(config.stateDir, 'holds'), holdMaxEntries: config.holdMaxEntries, holdMaxBytes: config.holdMaxBytes, holdPerClient: config.holdPerClient,
    depositAttestationValidityBlocks: config.depositAttestationValidityBlocks, screenedAttestationValidityBlocks: config.screenedAttestationValidityBlocks,
    batchWindowBlocks: config.batchWindowBlocks, version: 'hops-strict-v1', ...(config.endpoint ? { endpoint: config.endpoint } : {}), metrics, log,
    limits: { perClientPerMinute: config.apiPerClientPerMinute, globalPerMinute: config.apiGlobalPerMinute,
      blobReadsPerClientPerMinute: config.blobReadsPerClientPerMinute, blobWritesPerClientPerMinute: config.blobWritesPerClientPerMinute,
      blobCreatesPerClientPerDay: config.blobCreatesPerClientPerDay, blobCreatesPerNetworkPerDay: config.blobCreatesPerNetworkPerDay },
    blobReadsPerIdPerHour: config.blobReadsPerIdPerHour, blobMaxBytes: config.blobMaxBytes, blobMaxEntries: config.blobMaxEntries,
    cranks: config.cranks,
    // Stage A, keyless inbound: off unless HOPS_RETURN_KITS is set (config.ts checks its roles and the tracing RPC).
    ...(config.returnKits ? { returnKits: { dir: join(config.stateDir, 'return-kits'), maxKits: config.returnKitsMax, perDay: config.returnKitsPerDay, perClientPerDay: config.returnKitsPerClientPerDay, lifetimeBlocks: 14_400 * config.returnKitsLifetimeDays } } : {}),
    // Stage B, the driven exit: off unless HOPS_DRIVE is set (config.ts checks its role and the prover's path; the prover itself was run above).
    ...(drive ? { drive } : {}),
    ...(config.openingsFromHeight !== undefined ? { openingsFromHeight: config.openingsFromHeight, openingsFile: join(config.stateDir, 'openings.jsonl') } : {}),
    ...(config.diskStatusFile ? { diskStatus: () => readDiskStatus(config.diskStatusFile!) } : {}),
    ...(config.aggregatorPath ? { aggregator: createCommandAggregator({ path: config.aggregatorPath }) } : {}),
    ...(config.aggregatorSetDigest ? { aggregatorSetDigest: config.aggregatorSetDigest } : {}),
    intervals: { monitorMs: config.monitorMs, watchMs: config.jobMs, scannerMs: config.jobMs, queueCrankMs: config.jobMs, admissionMs: config.jobMs,
      churnMs: config.jobMs, rejectMs: Math.max(config.jobMs, 10_000), returnKitsMs: config.jobMs, driveMs: config.jobMs },
  })
  const app = express()
  mountHopsApi(app, node.router, { corsOrigin: config.corsOrigin, requireHttps: parseRequireHttps(env.REQUIRE_HTTPS), allowLoopbackHttp: parseRequireHttpsAllowLoopbackHttp(env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP) })
  const server = createServer(app)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    // Under systemd (packaging/redacted-hops.socket) the node serves only on the socket it was handed, never on a TCP port.
    if (config.listenFd !== undefined) server.listen({ fd: config.listenFd }, () => resolve())
    else server.listen(config.listenPort, config.listenHost, () => resolve())
  })
  // On the socket systemd passed, the only peer is the TLS proxy in front (the box's Caddy, nginx): a Unix socket has no peer
  // address, so the first hop is trusted for its X-Forwarded-For and X-Forwarded-Proto (as the K node's packaged API does).
  const unixSocket = config.listenFd !== undefined
  // A TCP listener reports its address and port; a Unix socket handed over by descriptor reports no path (or its path).
  const listening = server.address()
  if (unixSocket && listening !== null && typeof listening === 'object') {
    server.close()
    throw new Error('HOPS node: HOPS_LISTEN_FD must be a Unix socket (redacted-hops.socket)')
  }
  app.set('trust proxy', trustProxySetting(parseTrustProxyHops(env.TRUST_PROXY_HOPS), unixSocket))
  if (config.returnKits) log(`HOPS node: return kits are on (at most ${config.returnKitsMax} kept, ${config.returnKitsPerDay} new a day): this node returns the coins of a paid swap into the owner's slots itself`)
  if (driveLine) log(driveLine)
  if (config.torSocks) log('HOPS node: .onion peers go through the Tor SOCKS port (HOPS_TOR_SOCKS); no other request does')
  node.start()
  startRelayMetricsLog(metrics, { intervalMs: 60_000 })
  log(`HOPS node: serving /hops/v1 ${config.listenFd !== undefined ? 'on the socket systemd passed' : `on ${config.listenHost} port ${config.listenPort}`} (roles ${config.roles.join(', ')}; browsers: ${config.corsOrigin === '*' ? 'any origin' : config.corsOrigin === false ? 'none' : `${config.corsOrigin.length} origin(s)`})`)
}

start().catch(error => {
  process.stderr.write(`${startFailureMessage(error)}\n`)
  process.exitCode = 1
})
