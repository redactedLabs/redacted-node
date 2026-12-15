import { Router } from 'express'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { equalBytes, fromHex32 } from '../primitives/bytes'
import { DepositSourceCheck } from '../../v2/screening/depositSources'
import { ScreeningDecision } from '../../v2/screening/log'
import { STRICT_DIALECT, useProxyDialect } from '../../v2/screening/proxyDialect'
import { createDailyClientAllowance } from '../../v2/relayApi'
import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { Screener } from '../../v2/screening/screener'
import { createHopsRouter, HopsRole } from '../api/router'
import { Deployment } from '../protocol/deployment'
import { ParsedExecuteMsg } from '../protocol/messages'
import { DEFAULT_SECOND_VK_IDS } from '../protocol/proofs'
import { NodeSigner } from '../signer/requests'
import { AttestationDeps } from './attest'
import { createDepositAttestationLedger } from './attestLedger'
import { Aggregator, BatchIntake, createBatchIntake } from './batch'
import { createBlobStore } from './blobStore'
import { createChurnHoldLimit } from './churnHold'
import { HopsChain } from './chain'
import { aggVerifierFor, destMaskOf, verifierFor } from './chainTypes'
import { createQueueCrank, createStrictAdmissionCrank, createStrictChurnCrank, createStrictRejectVoter } from './cranks'
import { createDriver, DriveEscrowChain } from './drive'
import { createReceiptSigner } from './receiptSigner'
import { DriveProver } from './driveProver'
import { DriveKeys } from './driveSeal'
import { createDriveSnapshots } from './driveSnapshot'
import { createDriveStore } from './driveStore'
import { createFeedReader } from './feeds'
import { createForcedExits, ForcedExitJob } from './forcedExit'
import { createGossip, createSecondProofOutbox } from './gossip'
import type { OnionFetch } from './torSocks'
import { createNodeHealth, DiskStatus } from './health'
import { createHeartbeatJob, HeartbeatGate, heartbeatFirst } from './heartbeat'
import { chainIsCurrent, createHoldQueue, HOLD_REDRAW_GAP_MS, NothingSentError, NothingSentForThisOneError } from './holds'
import { SubmissionFailedError } from './submitter'
import { createHopsMonitor, isRescueBuild, vetoOpen } from './monitor'
import { createNodeActions } from './nodeActions'
import { createGrantWatch } from './grantWatch'
import { OwnFundsSource } from './ownFunds'
import { OwnFundsIndexer } from './ownFundsIndex'
import { createSettledReading, settledAccounting, settledOwnFunds } from './settledReading'
import { contractErrorOf, DEFAULT_CALL_TARGETS_PER_CLIENT_PER_DAY, DEFAULT_CALL_TARGETS_PER_NETWORK_PER_DAY, decodeHeldPayload, DEFAULT_MAX_HOLD_BLOCKS, encodeHeldPayload, hasSignedCall, RelayDeps, RelayPayload, RelayRefusal, screenRelayed, simulateBeforeHeldScreen, spendsOf, storedSpendsOf, submitPayload } from './relay'
import { createSponsorship, Sponsorship, SponsorshipPolicy } from './sponsorship'
import { BondNodeReader, createRelayScreen, DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS, LiquidityRecordReader, ownerPolicyReaderOf, RelayScreen, zeroAmountDepositsOf } from './relayScreen'
import { createOwnReturnAdmitter } from './ownReturnAdmit'
import { createReturnKitStore } from './returnKitStore'
import { createReturnKitWatcher } from './returnKitWatcher'
import { ProxyChecksums, rescueGuarded } from './proxyBuild'
import { createRootBatcher } from './roots'
import { ChainTxSource, createChainScanner, disagreementLine } from './scanner'
import { createOpeningsIndex } from './openings'
import { createSecondProofStore } from './secondProofs'
import { HopsSubmitter } from './submitter'
import { createContractVerifier, ProofVerifier } from './verifiers'
import { createSecondProofContractVerifier, secondProofVerifiers } from './secondVerifier'
import { createQueueWatcher } from './watch'
import { createWatchtower, watchtowerLine, WatchtowerOwner } from './watchtower'

/**
 * The HOPS Strict node (spec §8, §16 row E) assembled from its parts: the monitor of its own chain state, the attestation
 * service with one signed root per block, the relay API with independent verification, held and batched submission,
 * heartbeats, Alarm votes on a verifier disagreement, the watch duty (second proofs, gossip, challenges and their expiry,
 * the chain scanner), the cranks (queue release, admission, churn) and reject votes, the watchtower and forced exits for an
 * owner's own node, bulk feeds and the blob store, all behind the
 * `/hops/v1` router. Everything that touches a chain or a key comes in through an interface, so the same assembly runs
 * against a THORNode (main.ts) and against the mock proxy (the integration tests).
 */
export type HopsNodeParams = {
  deployment: Deployment
  operator: string
  prefix: string
  chain: HopsChain
  /** The block reader of the chain scanner (watch duty); without it, landed proofs are not re-verified. */
  txSource?: ChainTxSource
  signer: NodeSigner
  /** The node's linked relayer account: relays and the node's own messages. */
  submitter: HopsSubmitter
  independent: ProofVerifier
  contractVerifier?: ProofVerifier
  screener: Screener
  depositSources?: DepositSourceCheck
  ownFunds?: OwnFundsSource
  /** The own-funds accounting itself (the reject voter reads what a third-party return took from its funding). */
  accounting?: Pick<ShieldAccounting, 'account'>
  /** The follower of the persistent own-funds index (ownFundsIndex.ts): every registered account's checkpoint kept inside the window. */
  ownFundsIndex?: OwnFundsIndexer
  record?: (decision: ScreeningDecision) => void
  roles: HopsRole[]
  /** Peers' endpoints for gossip (the active set's by default). */
  peers?: () => Promise<string[]>
  allowLoopbackPeers?: boolean
  fetch?: typeof fetch
  /** HOPS_TOR_SOCKS: the .onion peers' way (torSocks.ts); without it gossip skips them. */
  onionFetch?: OnionFetch
  secondProofDir?: string
  blobDir?: string
  /** Errata E-94 (F1): reads of one stored blob an hour (`HOPS_BLOB_READS_PER_ID_PER_HOUR`; blobStore.ts's default otherwise). */
  blobReadsPerIdPerHour?: number
  /** REVIEW4-node M2: the blob store's bounds (`HOPS_BLOB_MAX_MB`, `HOPS_BLOB_MAX_ENTRIES`; blobStore.ts's defaults otherwise). */
  blobMaxBytes?: number
  blobMaxEntries?: number
  /** D14: where the outstanding deposit attestations are kept across restarts (in memory only without it). */
  attestLedgerFile?: string
  watchtowerOwners?: WatchtowerOwner[]
  /** A submitter for the watchtower and forced exits (the owner's own account); the relayer's by default. */
  ownerSubmitter?: HopsSubmitter
  forcedExits?: ForcedExitJob[]
  aggregator?: Aggregator
  /** E-26, E-27: the aggregation verifiers' set digest the aggregator was built for (`HOPS_AGGREGATOR_SET_DIGEST`). */
  aggregatorSetDigest?: string
  /** Vote Alarm on a verifier disagreement (on by default for the watch role). */
  alarmOnDisagreement?: boolean
  /**
   * Errata E-66 (12): the proxy's instantiation height; a watch node (with `txSource`) then indexes the published owner openings
   * from there and serves `GET /feed/openings` once the index is complete (404 `FEED_INCOMPLETE` until then).
   */
  openingsFromHeight?: number
  /** The openings index's file (`<HOPS_STATE_DIR>/openings.jsonl`): kept across restarts; without it the index lives in memory. */
  openingsFile?: string
  heartbeatBlocks?: number
  attestationValidityBlocks?: number
  /** D14, D5: deposit and screened-return leaves are valid this long (30 by default). */
  depositAttestationValidityBlocks?: number
  screenedAttestationValidityBlocks?: number
  /** How long a return's attestation waits for the reading to reach the account's last action (settledReading.ts; 20 s by default). */
  settleWaitMs?: number
  rootWindowMs?: number
  /** Errata E-75: the longest hold (3,600 blocks by default) and where held messages are kept across restarts (holds.ts). */
  maxHoldBlocks?: number
  holdDir?: string
  holdMaxEntries?: number
  holdMaxBytes?: number
  /** Errata E-75, review node-1: a client's live holds (64 by default). */
  holdPerClient?: number
  /** Tests: the height a hold is sent at, inside its window (uniform by default). */
  holdPick?: (low: number, high: number) => number
  /** Tests: how long a reading of the churn's limit on holds lasts (a minute by default). */
  churnHoldRefreshMs?: number
  batchWindowBlocks?: number
  /** Errata E-75 (14): what the batch intake keeps at once (batch.ts); tests. */
  batchMaxPending?: number
  batchMaxPendingBytes?: number
  /** D17: the sponsorship policy (sponsorship.ts) and its journal; a test may pass its own policy object. */
  sponsorship?: Sponsorship
  sponsorshipPolicy?: Partial<SponsorshipPolicy>
  sponsorshipJournalFile?: string
  /**
   * D16: the relay screen (relayScreen.ts) is on by default; a test may pass its own. `relayScreenExtraList`: the operator's extra refusals
   * (`CHAIN:address`); `reviewedAffiliates`: memo affiliates reviewed by the operator (never refused).
   */
  relayScreen?: RelayScreen
  relayScreenExtraList?: ReadonlySet<string>
  reviewedAffiliates?: Iterable<string>
  /**
   * Open-all N4: the account code checksums (lower-case hex) whose sub-wallet takes a zero-amount `thorchain_deposit` for any memo (errata
   * E-91; `HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS`, release C's sub-wallet by default). While the proxy's `config.account_code_checksum` is one of
   * them, the relay screen serves TCY staking, RUNEPool and limit swaps; otherwise it refuses them (a stake could not be left again).
   */
  zeroAmountAccountChecksums?: readonly string[]
  /**
   * NODE STEP 3 (review H3, errata E-106): the account's liquidity record in a pool, read on THORNode (liquidityRecord.ts, over the node's
   * RPC). With it, and while the proxy is release C (chain.ts `admitsOwnReturns`), the relay screen relays a RUNE add with no paired address
   * to a Layer-1 pool once the record pairs nobody; without it, or on release B, such an add stays refused.
   */
  liquidityRecord?: LiquidityRecordReader
  /**
   * Review M1 (node bonds): THORNode's record of a node (bondNode.ts, over the node's RPC). With it the relay screen relays a Spending
   * account's `bond:<node>` once the node exists, lists the account as a bond provider and is not operated by it; without it such a bond
   * stays refused.
   */
  bondNode?: BondNodeReader
  /**
   * Partner receipts (partner-spec §5, receiptSigner.ts; `HOPS_PARTNER_RECEIPTS`, default on): with the relay role, a relay that carries
   * `receipt_tags` gets a signed receipt for each message that pays a protocol fee, and `GET /node` lists `partner_receipts`.
   */
  partnerReceipts?: boolean
  /**
   * Errata E-90 (release C, owner decision X1; ownReturnAdmit.ts; `HOPS_OWN_RETURN_ADMIT`, default on): with the relay and attest roles, the
   * cranks and an own-funds source, the node sends `admit_own_return` for a queued return that its replay finds to be the account's own money,
   * where the proxy takes the message. `POST /attest/own-return-admit` follows the attest role alone.
   */
  ownReturnAdmit?: boolean
  /**
   * Stage A, keyless inbound (returnKitWatcher.ts; `HOPS_RETURN_KITS`): given, the node takes return kits (`POST /return-kit`) and returns the coins of a
   * paid swap itself. Off unless given, and only with the relay and attest roles and the funding-source accounting (a return needs this node's own
   * screened-return leaf). `dir`: where the kits are kept across restarts (`<HOPS_STATE_DIR>/return-kits`; memory only without it). The rest are the
   * store's cap, the day's total of kits, one client's kits a day (an IPv6 /48 four times that; `limits` wins where it names them), and the
   * watcher's bounds (tests).
   */
  returnKits?: { dir?: string; maxKits?: number; perDay?: number; perClientPerDay?: number; screeningsPerDay?: number; maxAttempts?: number; settleBlocks?: number; staggerBlocks?: number; lifetimeBlocks?: number; maxPerTick?: number }
  /**
   * Stage B, the driven exit (drive.ts; `HOPS_DRIVE`): given, the node takes driver packages (`POST /drive`) and pays a swap vault's notes to their home
   * itself. Off unless given, and only with the relay role. `keys`: the drive key and the store key (driveSeal.ts); `prover`: vault-core's command line
   * (driveProver.ts), checked by the caller before the node starts; `runtimeDir`: where the prover's chain snapshots are written; `dir`: where the
   * packages are kept, encrypted (`<HOPS_STATE_DIR>/drive/packages`; memory only without it); `escrowFactory`, `escrowCodeChecksum` and
   * `escrowChain`: the one swap-escrow factory this node creates escrows at, the escrow code's checksum, and the reader of the factory and the escrows. The rest are the store's cap, the day's total of packages, one
   * client's packages a day (an IPv6 /48 four times that; `limits` wins where it names them), and the loop's bounds (tests).
   */
  drive?: {
    keys: DriveKeys; prover: DriveProver; runtimeDir: string; dir?: string; escrowFactory?: string; escrowCodeChecksum?: string; escrowChain?: DriveEscrowChain
    maxPackages?: number; perDay?: number; perClientPerDay?: number; snapshotMaxRecords?: number; maxLooksPerTick?: number; maxPaysPerTick?: number; expiryBlocks?: number
  }
  intervals?: {
    monitorMs?: number; heartbeatMs?: number; heartbeatHaltPollMs?: number; watchMs?: number; scannerMs?: number; holdsMs?: number; watchtowerMs?: number; batchMs?: number
    queueCrankMs?: number; admissionMs?: number; churnMs?: number; rejectMs?: number; returnKitsMs?: number; driveMs?: number; ownReturnAdmitMs?: number
  }
  /** The cranks (queue release, admission, churn) and the reject voter; on by default (as today's package). */
  cranks?: boolean
  /** Longest random wait before the queue crank sends (tests: 0). */
  crankJitterMs?: number
  version: string
  endpoint?: string
  operatorVk?: string
  limits?: Parameters<typeof createHopsRouter>[0]['limits']
  /** The box's disk guard reading (`HOPS_DISK_STATUS_FILE`, health.ts); absent: no `disk` check. */
  diskStatus?: () => DiskStatus | undefined
  /** Errata E-10: the release and rescue builds' checksums (`HOPS_PROXY_*_CHECKSUMS`; release B's by default). */
  proxyChecksums?: ProxyChecksums
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  notify?: (line: string) => void
}

export const createHopsNode = async (params: HopsNodeParams) => {
  // This process serves the Strict proxy: the own-funds accounting reads its names (proxyDialect.ts).
  useProxyDialect(STRICT_DIALECT)
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (line => console.warn(line))
  const roles = new Set(params.roles)
  const contract = params.contractVerifier ?? createContractVerifier(params.chain)
  const monitor = createHopsMonitor({
    chain: params.chain, operator: params.operator, publicKey: () => params.signer.publicKey,
    ...(params.intervals?.monitorMs ? { intervalMs: params.intervals.monitorMs } : {}), metrics, log,
    ...(params.proxyChecksums ? { checksums: params.proxyChecksums } : {}),
  })
  await monitor.refresh().catch(() => log('HOPS node: the first reading of the chain failed; the node starts closed and reads again'))
  // Errata E-10: under the rescue build nothing the build refuses is signed or paid for, whichever job sends it (proxyBuild.ts).
  const proxyBuild = () => monitor.snapshot()?.proxyBuild ?? 'unknown'
  // KI-9: after a halt of contract calls, nothing of this node's goes out before its heartbeat (heartbeat.ts); the job is made below.
  let heartbeatGate: HeartbeatGate | undefined
  // E-129: release C's rescue build after the external audit takes a veto too (`vetoOpen`).
  const rescueRules = () => ({ policyVeto: vetoOpen(monitor.snapshot()) })
  const submitter = heartbeatFirst(rescueGuarded(params.submitter, params.deployment.proxy, proxyBuild, rescueRules), () => heartbeatGate, metrics)
  const config = () => monitor.snapshot()?.config
  const actions = createNodeActions({
    signer: params.signer, chain: params.chain, submitter, proxy: params.deployment.proxy,
    verifierAt: height => { const current = config(); return current ? verifierFor(current, height) : undefined },
    // Errata E-134: a second proof goes to the verifier that checked its item's first proof (secondVerifier.ts).
    secondProofVerifiersAt: height => { const current = config(); return current ? secondProofVerifiers(current, height) : [] }, metrics,
  })
  // E-30: a root is signed only while the registered attest_vk is this signer's (roots die with the key's generation).
  const batcher = createRootBatcher({ signer: params.signer, node: params.operator, height: () => params.chain.height(), windowMs: params.rootWindowMs, metrics,
    keyCurrent: async () => { const keys = await params.chain.nodeKeys(params.operator); return !!keys && equalBytes(keys.attestVk, params.signer.publicKey) } })
  // Errata E-134: the contract's check of an offered second proof takes one any verifier its item may have been checked at accepts.
  const secondContract = params.contractVerifier ?? createSecondProofContractVerifier((verifier, vkId, publicInputs, proof) => params.chain.contractVerify(vkId, publicInputs, proof, verifier),
    async () => { const current = config(); return current ? secondProofVerifiers(current, await params.chain.height()) : [] })
  const store = createSecondProofStore({ independent: params.independent, contract: secondContract, secondVkIds: () => config()?.secondVkIds ?? DEFAULT_SECOND_VK_IDS, dir: params.secondProofDir })
  const gossip = createGossip({
    peers: params.peers ?? (async () => (await params.chain.activeNodes()).filter(node => node.operator !== params.operator).map(node => node.endpoint)),
    allowLoopbackHttp: params.allowLoopbackPeers, ...(params.fetch ? { fetch: params.fetch } : {}), ...(params.onionFetch ? { onionFetch: params.onionFetch } : {}), metrics,
  })
  // Errata E-75, review node-10: a second proof goes to the other nodes only once its action is on chain.
  const secondProofOutbox = createSecondProofOutbox({ gossip, onChain: async nullifier => !!(await params.chain.nullifier(fromHex32(nullifier))) })
  const relayed = new Map<string, { status: string; height?: number }>()
  const onSubmitted = (txHash: string, _messages: unknown, height?: number) => {
    relayed.set(txHash.toUpperCase(), { status: 'submitted', ...(height !== undefined ? { height } : {}) })
    while (relayed.size > 10_000) relayed.delete(relayed.keys().next().value as string)
    // FINISH-FIX P4/P5: the feeds never answer a height below the block this relay was confirmed in (the client reads its account next).
    if (height !== undefined) feeds.observe(height)
  }
  const sponsorship = params.sponsorship ?? createSponsorship({ ...(params.sponsorshipPolicy ? { policy: params.sponsorshipPolicy } : {}),
    ...(params.sponsorshipJournalFile ? { journalPath: params.sponsorshipJournalFile } : {}), metrics, log })
  // Errata E-75, review proxy-3: a node the coming churn can take out sends what it holds before it, and takes and offers holds only up to there.
  const churnHold = createChurnHoldLimit({ chain: params.chain, operator: params.operator,
    ...(params.churnHoldRefreshMs !== undefined ? { refreshMs: params.churnHoldRefreshMs } : {}) })
  // Errata E-75, review node-5: nothing is read back, drawn or sent on a height from a reader that is behind. The recheck: and no new hold is taken, and /health says so.
  let readerBehind = false
  const readerCurrent = async () => {
    const info = await params.chain.syncInfo?.()
    const current = !info || chainIsCurrent(info, Date.now())
    readerBehind = !current
    return current
  }
  const holds = createHoldQueue<RelayPayload>({
    height: () => params.chain.height(),
    lastSendHeight: async () => churnHold.read(await params.chain.height()),
    current: readerCurrent,
    redrawGapMs: HOLD_REDRAW_GAP_MS,
    submit: async payload => {
      // Errata E-75, review node-3: a hold lasts up to 6 hours, so its payees are screened again right before the send (D16), a restored hold's too.
      // A listed payee ends the hold, as a chain's refusal would (the screener or the relay screen has recorded it). Errata E-75, the recheck: a screen without
      // an answer has sent nothing and says nothing about the message: it uses up no try and the hold stays until the late limit.
      // Errata E-80: a signed message that can no longer land writes nothing: the chain is asked first, as at intake. A signed call's lines stop at seven eighths of the record,
      // and one stopped there stops only itself, so the held withdrawals behind it go on.
      await simulateBeforeHeldScreen({ deployment: params.deployment, monitor, chain: params.chain, submitter }, payload)
      const messages = payload.entries.map(entry => entry.message)
      try {
        await screenRelayed(screen, messages)
      } catch (error) {
        if (!(error instanceof RelayRefusal) || error.answer.status !== 403) throw hasSignedCall(messages) ? new NothingSentForThisOneError(error) : new NothingSentError(error)
        metrics.count('hops.holds.refused_screen')
        log('HOPS node: a held message was dropped: a payee is on a list or cannot be screened now (see the screening record)')
        return 'dropped'
      }
      // D17: a held creation is sent only at the fee it was granted at (the DAO may raise the fee at once), with the relayer still above its floor.
      // Errata E-75, review node-2: only a reading decides that. No reading (the monitor's, the balance's) has sent nothing: the same rule as a screen without an answer.
      if (payload.funds) {
        const fee = monitor.snapshot()?.config.accountCreationFee
        if (!fee) throw new NothingSentError('The account creation fee is not known now')
        const balance = (await params.chain.balances(submitter.address).catch(error => { throw new NothingSentError(error) })).get(payload.funds[0].denom) ?? 0n
        if (fee.denom !== payload.funds[0].denom || fee.amount !== payload.funds[0].amount || sponsorship.belowFloor(balance, BigInt(fee.amount))) {
          metrics.count('hops.holds.dropped_sponsorship')
          log('HOPS node: a held account creation was dropped: the creation fee changed or the relayer balance reached its floor since it was accepted')
          return 'dropped'
        }
      }
      // FU-N12: what was sent is what the hold's status token reads.
      const submission = await submitPayload({ deployment: params.deployment, monitor, chain: params.chain, submitter, onSubmitted }, payload)
      return { txHash: submission.txHash, ...(submission.height !== undefined ? { height: submission.height } : {}) }
    },
    ...(params.intervals?.holdsMs ? { intervalMs: params.intervals.holdsMs } : {}), metrics, log,
    // E-75: held messages survive a restart (one file each under <HOPS_STATE_DIR>/holds), within the entry and byte limits and the disk guard.
    ...(params.holdDir ? { persist: { dir: params.holdDir, scope: `${params.deployment.chainId}/${params.deployment.proxy}`, encode: encodeHeldPayload, decode: decodeHeldPayload, spendsOf: storedSpendsOf } } : {}),
    ...(params.holdMaxEntries !== undefined ? { maxEntries: params.holdMaxEntries } : {}),
    ...(params.holdMaxBytes !== undefined ? { maxBytes: params.holdMaxBytes } : {}),
    ...(params.holdPerClient !== undefined ? { perClient: params.holdPerClient } : {}),
    ...(params.holdPick ? { pick: params.holdPick } : {}),
    // Review node-1: the same message is held once, whichever proof bytes it came with (only one can land). The recheck: so is what spends the same note, in any other bytes.
    identity: payload => ({ msgs: payload.entries.map(entry => entry.message.canonical), funds: payload.funds ?? null }),
    spends: payload => payload.entries.flatMap(entry => spendsOf(entry.message)),
    sizeOf: payload => Buffer.byteLength(JSON.stringify(encodeHeldPayload(payload))),
    diskLow: () => { const level = health.diskLevel(); return level === 'critical' || level === 'stopped' },
    // A refusal by the chain is final; no answer from it (the RPC, a timeout) is tried again inside the window. Errata E-75, review node-11: so is the one
    // refusal that clears by itself inside it: `TooManyAccounts` counts per block. `NotActiveNode` does not clear inside a hold, and `ZkOff` (Bunker-P) never.
    retryable: error => !(error instanceof SubmissionFailedError) || contractErrorOf(error.log) === 'TooManyAccounts',
  })
  // Errata E-75, review node-0: how much is held is the operator's to read (the metrics log), never in a public answer.
  metrics.gauge('hops.holds.held', () => holds.size())
  metrics.gauge('hops.holds.held_bytes', () => holds.bytes())
  const batch: BatchIntake | undefined = roles.has('aggregate') ? createBatchIntake({
    deployment: params.deployment, ...(params.aggregator ? { aggregator: params.aggregator } : {}), submitter,
    height: () => params.chain.height(), enabled: () => !(monitor.snapshot()?.mode.aggregationOff ?? true),
    // E-27: the aggregation verifier in force for the batch's expiry, selected as the proxy selects it.
    aggVerifier: expiry => { const current = config(); return current ? aggVerifierFor(current, expiry) : undefined },
    vkSetDigest: async verifier => (await params.chain.vkSet(verifier)).setDigest,
    preflight: (verifier, aggVkId, digest, proof) => params.chain.aggVerify(verifier, aggVkId, digest, proof),
    ...(params.aggregatorSetDigest ? { proverSetDigest: params.aggregatorSetDigest } : {}),
    // A batch that cannot be made goes out action by action, each with its own verify (E-20).
    fallback: async items => {
      for (const item of items) {
        await submitPayload({ deployment: params.deployment, monitor, chain: params.chain, submitter, onSubmitted }, {
          entries: [{ message: item.message, proof: { vkId: item.vkId, publicInputs: item.statement.publicInputs, proof: item.proof, kind: 'action' } }],
        }).catch(() => metrics.count('hops.batch.single_failed'))
      }
    },
    windowBlocks: params.batchWindowBlocks, contract, metrics, log,
    // Errata E-75 (14): a note is held once in the intake too.
    spends: spendsOf, ...(params.batchMaxPending !== undefined ? { maxPending: params.batchMaxPending } : {}), ...(params.batchMaxPendingBytes !== undefined ? { maxPendingBytes: params.batchMaxPendingBytes } : {}),
  }) : undefined
  // D16 (E-55): every payee of a relayed message is screened before the node pays gas (a node policy, not an on-chain guarantee).
  const zeroAmountChecksums = new Set((params.zeroAmountAccountChecksums ?? DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS).map(item => item.toLowerCase()))
  const screen = params.relayScreen ?? createRelayScreen({
    screener: params.screener, prefix: params.prefix, ...(params.relayScreenExtraList ? { extraList: params.relayScreenExtraList } : {}),
    ...(params.reviewedAffiliates ? { reviewedAffiliates: params.reviewedAffiliates } : {}), ...(params.record ? { record: params.record } : {}), metrics,
    // Open-all N4: the proxy's account code as of the monitor's last reading (it changes only by a migration of the proxy).
    zeroAmountDeposits: () => zeroAmountDepositsOf(monitor.snapshot()?.config.accountCodeChecksum, zeroAmountChecksums),
    // NODE STEP 3 (errata E-106): the unpaired RUNE add on release C only, by the proxy's feature check (cached 10 minutes in chain.ts). G7 review 2:
    // by the full key only under the account's owner policy `to_self` (read from the proxy's account record right before each send). G7 review 3:
    // with its waiting changes, so that a change due by the call's expiry counts (relayScreen.ts `ownerPolicyReaderOf`).
    ...(params.liquidityRecord && params.chain.admitsOwnReturns ? { liquidityAdds: { releaseC: () => params.chain.admitsOwnReturns!(), record: params.liquidityRecord,
      ownerPolicy: ownerPolicyReaderOf(params.chain) } } : {}),
    // Review M1: a node bond only once THORNode's record of the node, read right before each send, shows the account a provider there.
    ...(params.bondNode ? { bondNodes: params.bondNode } : {}),
    // Re-review R2: and only from a reader that is current, as the holds read.
    bondNodesCurrent: readerCurrent,
  })
  // Partner receipts: an Ed25519 key in memory only, certified by the hot key through the signer's typed request `receipt_key`.
  const receipts = roles.has('relay') && params.partnerReceipts !== false ? createReceiptSigner({
    deployment: params.deployment, operator: params.operator, height: () => monitor.snapshot()?.height,
    signKey: async (receiptKey, signedHeight) => (await params.signer.sign({ type: 'receipt_key', receiptKey, signedHeight })).signature, metrics, log,
  }) : undefined
  const relayDeps: RelayDeps = {
    deployment: params.deployment, operator: params.operator, chain: params.chain, monitor, submitter, independent: params.independent,
    holds, ...(batch ? { batch } : {}), sponsorship, onSubmitted, screen, ...(receipts ? { receipts } : {}),
    callTargetAllowance: createDailyClientAllowance({ perDay: params.limits?.callTargetsPerClientPerDay ?? DEFAULT_CALL_TARGETS_PER_CLIENT_PER_DAY,
      perNetworkPerDay: params.limits?.callTargetsPerNetworkPerDay ?? DEFAULT_CALL_TARGETS_PER_NETWORK_PER_DAY }),
    maxHoldBlocks: params.maxHoldBlocks ?? DEFAULT_MAX_HOLD_BLOCKS, holdLimit: height => churnHold.read(height), readerCurrent, exitedNote: index => scanner?.exited(index) ?? false, metrics,
  }
  // A return's leaf rests on a reading that holds the account's last action (settledReading.ts): the two attest endpoints read through it;
  // the reject voter, which reads pending entries in its own time, reads the accounting as it is.
  const settle = createSettledReading({ chain: params.chain, metrics, ...(params.settleWaitMs !== undefined ? { maxWaitMs: params.settleWaitMs } : {}) })
  const attestDeps: AttestationDeps = {
    deployment: params.deployment, operator: params.operator, prefix: params.prefix, chain: params.chain, monitor, batcher, screener: params.screener,
    ...(params.depositSources ? { depositSources: params.depositSources } : {}), ...(params.ownFunds ? { ownFunds: settledOwnFunds(params.ownFunds, settle) } : {}),
    ...(params.accounting ? { accounting: settledAccounting(params.accounting, settle) } : {}),
    attestLedger: createDepositAttestationLedger({ ...(params.attestLedgerFile ? { file: params.attestLedgerFile } : {}), prefix: params.prefix, metrics, log }),
    ...(params.record ? { record: params.record } : {}), validityBlocks: params.attestationValidityBlocks,
    ...(params.depositAttestationValidityBlocks !== undefined ? { depositValidityBlocks: params.depositAttestationValidityBlocks } : {}),
    ...(params.screenedAttestationValidityBlocks !== undefined ? { screenedValidityBlocks: params.screenedAttestationValidityBlocks } : {}), metrics,
  }
  // WH-H17 H14: the return leaves granted and never used on chain, counted and logged once they expired (grantWatch.ts).
  const ownReturns = params.ownFunds?.returns
  const grantWatch = ownReturns ? createGrantWatch({ returns: account => ownReturns.call(params.ownFunds, account), metrics, log }) : undefined
  if (grantWatch) attestDeps.grantWatch = grantWatch
  // Stage A: the node's own returns by a kit go through the same attestation and relay as a client's (attestDeps, relayDeps), so the
  // watcher reads the accounting, and asks for its leaf, through the settled reading as the attest endpoints do. Without the accounting no
  // screened-return leaf is issued, so no kit is taken either: the feature stays off, and says so once.
  const returnKitsOn = !!params.returnKits && roles.has('relay') && roles.has('attest') && !!params.accounting
  if (params.returnKits && !returnKitsOn) log('HOPS node: return kits are set but stay off: they need the relay and attest roles and the funding-source accounting (HOPS_OWN_FUNDS_RPC)')
  const returnKits = returnKitsOn ? createReturnKitWatcher({
    store: createReturnKitStore({ ...(params.returnKits!.dir ? { dir: params.returnKits!.dir } : {}), scope: `${params.deployment.chainId}/${params.deployment.proxy}`, prefix: params.prefix,
      ...(params.returnKits!.maxKits !== undefined ? { maxKits: params.returnKits!.maxKits } : {}), metrics, log }),
    chain: params.chain, attest: attestDeps, relay: relayDeps, prefix: params.prefix,
    ...(params.returnKits!.perDay !== undefined ? { perDay: params.returnKits!.perDay } : {}),
    ...(params.returnKits!.screeningsPerDay !== undefined ? { screeningsPerDay: params.returnKits!.screeningsPerDay } : {}),
    ...(params.returnKits!.maxAttempts !== undefined ? { maxAttempts: params.returnKits!.maxAttempts } : {}),
    ...(params.returnKits!.settleBlocks !== undefined ? { settleBlocks: params.returnKits!.settleBlocks } : {}),
    ...(params.returnKits!.staggerBlocks !== undefined ? { staggerBlocks: params.returnKits!.staggerBlocks } : {}),
    ...(params.returnKits!.lifetimeBlocks !== undefined ? { lifetimeBlocks: params.returnKits!.lifetimeBlocks } : {}),
    ...(params.returnKits!.maxPerTick !== undefined ? { maxPerTick: params.returnKits!.maxPerTick } : {}),
    ...(params.intervals?.returnKitsMs ? { intervalMs: params.intervals.returnKitsMs } : {}), metrics, log,
  }) : undefined
  // Stage B: a driver's payments go through the same relay as a client's (relayDeps: its checks, its screen, its signer queue).
  const driveOn = !!params.drive && roles.has('relay')
  if (params.drive && !driveOn) log('HOPS node: the drive role is set but stays off: it needs the relay role')
  const driver = driveOn ? createDriver({
    keys: params.drive!.keys,
    // The hot key's own statement of the drive key (GET /node `drive_key_signature`): through the signer's typed request, as every signature of it.
    signKey: async (driveKey, signedHeight) => (await params.signer.sign({ type: 'drive_key', driveKey, signedHeight })).signature,
    store: createDriveStore({ ...(params.drive!.dir ? { dir: params.drive!.dir } : {}), key: params.drive!.keys.storeKey, scope: `${params.deployment.chainId}/${params.deployment.proxy}`,
      prefix: params.prefix, ...(params.drive!.maxPackages !== undefined ? { maxPackages: params.drive!.maxPackages } : {}), metrics, log }),
    prover: params.drive!.prover,
    snapshots: createDriveSnapshots({ chain: params.chain, dir: params.drive!.runtimeDir, ...(params.drive!.snapshotMaxRecords !== undefined ? { maxRecords: params.drive!.snapshotMaxRecords } : {}) }),
    chain: params.chain, relay: relayDeps, prefix: params.prefix,
    ...(params.drive!.escrowFactory && params.drive!.escrowCodeChecksum && params.drive!.escrowChain
      ? { escrowFactory: params.drive!.escrowFactory, escrowCodeChecksum: params.drive!.escrowCodeChecksum, escrowChain: params.drive!.escrowChain } : {}),
    ...(params.drive!.perDay !== undefined ? { perDay: params.drive!.perDay } : {}),
    ...(params.drive!.maxLooksPerTick !== undefined ? { maxLooksPerTick: params.drive!.maxLooksPerTick } : {}),
    ...(params.drive!.maxPaysPerTick !== undefined ? { maxPaysPerTick: params.drive!.maxPaysPerTick } : {}),
    ...(params.drive!.expiryBlocks !== undefined ? { expiryBlocks: params.drive!.expiryBlocks } : {}),
    ...(params.intervals?.driveMs ? { intervalMs: params.intervals.driveMs } : {}), metrics, log,
  }) : undefined
  const heartbeat = createHeartbeatJob({
    chain: params.chain, monitor, actions, operator: params.operator, heartbeatBlocks: params.heartbeatBlocks,
    ...(params.intervals?.heartbeatMs ? { intervalMs: params.intervals.heartbeatMs } : {}),
    ...(params.intervals?.heartbeatHaltPollMs ? { haltPollMs: params.intervals.heartbeatHaltPollMs } : {}), metrics, log,
  })
  heartbeatGate = heartbeat.gate
  const watcher = roles.has('watch') ? createQueueWatcher({
    chain: params.chain, monitor, store, gossip, outbox: secondProofOutbox, actions, deltaC: () => config()?.deltaC ?? 43_200,
    ...(params.intervals?.watchMs ? { intervalMs: params.intervals.watchMs } : {}), metrics, log,
  }) : undefined
  // The cranks from the node's linked relayer account (anyone may; the package does) and today's reject votes on the
  // admission window (the attest role screens).
  const cranksOn = params.cranks !== false
  const queueCrank = cranksOn && roles.has('relay') ? createQueueCrank({
    chain: params.chain, monitor, actions, ...(params.crankJitterMs !== undefined ? { jitterMs: params.crankJitterMs } : {}),
    ...(params.intervals?.queueCrankMs ? { intervalMs: params.intervals.queueCrankMs } : {}), metrics, log,
  }) : undefined
  const admissionCrank = cranksOn && roles.has('relay') ? createStrictAdmissionCrank({
    chain: params.chain, monitor, actions, address: submitter.address, ...(params.crankJitterMs !== undefined ? { jitterMs: params.crankJitterMs } : {}),
    ...(params.intervals?.admissionMs ? { intervalMs: params.intervals.admissionMs } : {}), metrics, log,
  }) : undefined
  const churnCrank = cranksOn ? createStrictChurnCrank({
    chain: params.chain, monitor, actions, address: submitter.address, ...(params.crankJitterMs !== undefined ? { jitterMs: params.crankJitterMs } : {}),
    ...(params.intervals?.churnMs ? { intervalMs: params.intervals.churnMs } : {}), metrics, log,
  }) : undefined
  const rejectVoter = cranksOn && roles.has('attest') && params.record ? createStrictRejectVoter({
    operator: params.operator, chain: params.chain, monitor, actions, address: submitter.address, screener: params.screener,
    ...(params.accounting ? { accounting: params.accounting } : {}), ...(params.depositSources ? { depositSources: params.depositSources } : {}), record: params.record,
    ...(params.intervals?.rejectMs ? { intervalMs: params.intervals.rejectMs } : {}), metrics, log,
  }) : undefined
  const ownReturnAdmitter = cranksOn && roles.has('relay') && roles.has('attest') && params.ownReturnAdmit !== false && attestDeps.ownFunds?.returns ? createOwnReturnAdmitter({
    attest: attestDeps, actions, ...(params.intervals?.ownReturnAdmitMs ? { intervalMs: params.intervals.ownReturnAdmitMs } : {}), metrics, log,
  }) : undefined
  // Errata E-90: whether the proxy takes `admit_own_return` (chain.ts caches the probe for 10 minutes), for GET /node's feature.
  let proxyAdmitsOwnReturns = false
  const probeOwnReturns = async () => {
    if (!attestDeps.ownFunds?.returns || !params.chain.admitsOwnReturns || isRescueBuild(monitor.snapshot())) return
    proxyAdmitsOwnReturns = await params.chain.admitsOwnReturns().catch(() => proxyAdmitsOwnReturns)
  }
  let lastAlarmVote = 0
  const openings = roles.has('watch') && params.txSource && params.openingsFromHeight !== undefined
    ? createOpeningsIndex({ fromHeight: params.openingsFromHeight, ...(params.openingsFile ? { file: params.openingsFile } : {}), proxy: params.deployment.proxy, metrics, log })
    : undefined
  const scanner = roles.has('watch') && params.txSource ? createChainScanner({
    txs: params.txSource,
    // E-66 (12): the openings index; at the first tick the scanner reads back what it does not cover (all of it once, then only downtime).
    ...(openings ? {
      onOpening: openings.add, onScanned: (height: number) => openings.scanned(height, height), backfillRanges: (start: number) => openings.gaps(start - 1),
      afterTick: () => openings.flush(),
    } : {}),
    // E-20: the proofs land in the stark verifier's verify messages (the current verifier and a scheduled switch's); E-134: a second proof
    // of an item queued before a settled switch lands at the verifier it replaced (`previous_verifier`).
    contracts: () => {
      const current = config()
      return { proxy: params.deployment.proxy, verifiers: current ? [...new Set([current.verifier, ...(current.verifierSwitch ? [current.verifierSwitch.verifier] : []),
        ...(current.previousVerifier ? [current.previousVerifier.verifier] : [])])] : [] }
    },
    secondVkIds: () => config()?.secondVkIds ?? DEFAULT_SECOND_VK_IDS,
    independent: params.independent,
    onDisagreement: async event => {
      log(disagreementLine(event))
      if (params.alarmOnDisagreement === false || !monitor.nodeGate().open) return
      const height = await params.chain.height()
      if (height <= lastAlarmVote) return
      lastAlarmVote = height
      await actions.alarmVote(true).catch(() => metrics.count('hops.alarm_vote.failed'))
    },
    ...(params.intervals?.scannerMs ? { intervalMs: params.intervals.scannerMs } : {}), metrics, log,
  }) : undefined
  const ownerSubmitter = params.ownerSubmitter ? rescueGuarded(params.ownerSubmitter, params.deployment.proxy, proxyBuild, rescueRules) : submitter
  const notify = params.notify ?? log
  const watchtower = roles.has('watchtower') && params.watchtowerOwners?.length ? createWatchtower({
    deployment: params.deployment, chain: params.chain, submitter: ownerSubmitter, owners: params.watchtowerOwners,
    notify: event => notify(watchtowerLine(event)), ...(params.intervals?.watchtowerMs ? { intervalMs: params.intervals.watchtowerMs } : {}), metrics,
  }) : undefined
  const forced = roles.has('watchtower') && params.forcedExits?.length ? createForcedExits({
    chain: params.chain, monitor, submitter: ownerSubmitter, jobs: params.forcedExits, nForced: () => config()?.nForced ?? 14_400,
    context: () => {
      const snapshot = monitor.snapshot()
      return snapshot ? { deployment: params.deployment, fees: { feePolicyVersion: snapshot.config.feePolicyVersion, withdrawFeeBps: snapshot.config.withdrawFeeBps },
        destMask: destMaskOf(snapshot.mode) } : undefined
    },
    verifierAt: height => { const current = config(); return current ? verifierFor(current, height) : undefined }, metrics, log,
  }) : undefined
  const feeds = createFeedReader({ chain: params.chain, ...(openings ? { openings } : {}) })
  const health = createNodeHealth({ monitor, ...(params.diskStatus ? { disk: params.diskStatus } : {}), readerBehind: () => readerBehind,
    ...(params.intervals?.monitorMs ? { intervalMs: params.intervals.monitorMs } : {}) })
  const blobs = roles.has('blob') ? createBlobStore({ dir: params.blobDir, ...(params.blobReadsPerIdPerHour !== undefined ? { readsPerIdPerHour: params.blobReadsPerIdPerHour } : {}),
    ...(params.blobMaxBytes !== undefined ? { maxBytes: params.blobMaxBytes } : {}), ...(params.blobMaxEntries !== undefined ? { maxEntries: params.blobMaxEntries } : {}) }) : undefined
  const router: Router = createHopsRouter({
    info: {
      operator: params.operator, attestVk: params.signer.publicKey, ...(params.operatorVk ? { operatorVk: params.operatorVk } : {}),
      ...(params.endpoint ? { endpoint: params.endpoint } : {}), deploymentId: params.deployment.deploymentId, chainId: params.deployment.chainId,
      proxy: params.deployment.proxy, version: params.version, roles: params.roles, maxHoldBlocks: params.maxHoldBlocks ?? DEFAULT_MAX_HOLD_BLOCKS,
      maxBatchWindow: params.batchWindowBlocks ?? 60, relayer: submitter.address,
    },
    monitor, holdLimit: () => churnHold.known(),
    ...(roles.has('relay') ? { relay: relayDeps, relayed: (txHash: string) => relayed.get(txHash), heldStatus: (token: string) => holds.status(token) } : {}),
    ...(roles.has('attest') ? { attest: attestDeps } : {}),
    ...(roles.has('watch') ? { secondProofs: store, secondProofOutbox } : {}),
    feeds, ...(blobs ? { blobs } : {}), ...(batch ? { batch } : {}), ...(returnKits ? { returnKits } : {}), ...(driver ? { drive: driver } : {}), ...(receipts ? { receipts } : {}),
    // REVIEW-node M1: listed only where this node's admitter runs (the client asks such a node for the leaf and leaves the send to it).
    ownReturnAdmit: () => proxyAdmitsOwnReturns && !!attestDeps.ownFunds?.returns && ownReturnAdmitter !== undefined && !ownReturnAdmitter.status().off,
    ...(ownReturnAdmitter ? { ownReturnGranted: (id: number, attestation: unknown) => { ownReturnAdmitter.offer(id, attestation) } } : {}),
    // How many kits and packages are kept, and when one runs, moves with each swap: like the holds, that is the operator's to read (the metrics log), never in a public answer.
    status: () => ({
      heartbeat: heartbeat.status(), ...(watcher ? { watch: watcher.status() } : {}), ...(scanner ? { scanner: scanner.status() } : {}), ...(openings ? { openings: openings.status() } : {}),
      roots: batcher.stats(), ...(watchtower ? { watchtower: watchtower.status() } : {}), ...(forced ? { forced_exits: forced.status().length } : {}),
      ...(queueCrank ? { queue_crank: queueCrank.status() } : {}), ...(admissionCrank ? { admission_crank: admissionCrank.status() } : {}),
      ...(churnCrank ? { churn_crank: churnCrank.status() } : {}), ...(rejectVoter ? { reject_votes: rejectVoter.status() } : {}),
      ...(ownReturnAdmitter ? { own_return_admit: ownReturnAdmitter.status() } : {}),
      ...(params.ownFundsIndex ? { own_funds_index: params.ownFundsIndex.status() } : {}),
      // Errata E-75, review node-0: the policy only. The day's counts move when a held creation is accepted, as `held` and `held_bytes` move when
      // any hold is added and sent, which would date each held message for whoever polls: they go to the operator's metrics log (gauges above).
      sponsorship: { policy: sponsorship.status().policy },
    }),
    health, metrics,
    limits: {
      ...(params.returnKits?.perClientPerDay !== undefined ? { returnKitsPerClientPerDay: params.returnKits.perClientPerDay, returnKitsPerNetworkPerDay: 4 * params.returnKits.perClientPerDay } : {}),
      ...(params.drive?.perClientPerDay !== undefined ? { drivePerClientPerDay: params.drive.perClientPerDay, drivePerNetworkPerDay: 4 * params.drive.perClientPerDay } : {}),
      ...params.limits,
    },
  })
  const stops: Array<() => void> = []
  /** Watch duty 3: the scanner re-verifies the first proof of every queued item, back to the oldest one. */
  const tickWatch = async () => {
    const status = await watcher?.tick()
    if (scanner && status?.oldestCreated !== undefined) scanner.backfillFrom(status.oldestCreated)
    return status
  }
  return {
    router, monitor, actions, batcher, store, gossip, holds, batch, heartbeat, watcher, scanner, watchtower, forced, feeds, blobs, relayDeps, attestDeps, health,
    queueCrank, admissionCrank, churnCrank, rejectVoter, returnKits, driver, receipts, ownReturnAdmitter,
    /** One round of every job (the integration tests drive time themselves). */
    async tickAll() {
      await monitor.refresh().catch(() => undefined)
      await heartbeat.tick()
      await tickWatch()
      await scanner?.tick()
      await holds.tick()
      await batch?.tick()
      await watchtower?.tick()
      await forced?.tick()
      await queueCrank?.tick()
      await admissionCrank?.tick()
      await churnCrank?.tick()
      await rejectVoter?.tick()
      await probeOwnReturns()
      await ownReturnAdmitter?.tick()
      await params.ownFundsIndex?.tick()
      await returnKits?.tick()
      await driver?.tick()
      await receipts?.refresh()
    },
    start() {
      monitor.start()
      health.start()
      heartbeat.start()
      if (watcher) {
        const timer = setInterval(() => { tickWatch().catch(() => undefined) }, params.intervals?.watchMs ?? 30_000)
        timer.unref?.()
        stops.push(() => clearInterval(timer))
      }
      scanner?.start()
      holds.start()
      if (batch) {
        const timer = setInterval(() => { batch.tick().catch(() => metrics.count('hops.batch.failed')) }, params.intervals?.batchMs ?? 6_000)
        timer.unref?.()
        stops.push(() => clearInterval(timer))
      }
      watchtower?.start()
      forced?.start()
      queueCrank?.start()
      admissionCrank?.start()
      churnCrank?.start()
      rejectVoter?.start()
      ownReturnAdmitter?.start()
      if (attestDeps.ownFunds?.returns && roles.has('attest')) {
        void probeOwnReturns()
        const timer = setInterval(() => { void probeOwnReturns() }, 60_000)
        timer.unref?.()
        stops.push(() => clearInterval(timer))
      }
      if (grantWatch && roles.has('attest')) {
        const timer = setInterval(() => { params.chain.height().then(tip => grantWatch.check(tip)).catch(() => metrics.count('hops.attest.grant_watch.read_failed')) }, 60_000)
        timer.unref?.()
        stops.push(() => clearInterval(timer))
      }
      params.ownFundsIndex?.start()
      returnKits?.start()
      driver?.start()
      receipts?.start()
    },
    async stop() {
      monitor.stop(); health.stop(); heartbeat.stop(); watcher?.stop(); scanner?.stop(); openings?.flush(); holds.stop(); watchtower?.stop(); forced?.stop(); batcher.close()
      queueCrank?.stop(); admissionCrank?.stop(); churnCrank?.stop(); rejectVoter?.stop(); ownReturnAdmitter?.stop(); params.ownFundsIndex?.stop(); returnKits?.stop(); driver?.stop(); receipts?.stop()
      for (const stop of stops) stop()
      await params.signer.close()
    },
  }
}
export type HopsNode = Awaited<ReturnType<typeof createHopsNode>>
export type { ParsedExecuteMsg }
