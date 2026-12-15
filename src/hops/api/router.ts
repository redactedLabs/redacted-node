import { json, NextFunction, Request, RequestHandler, Response, Router } from 'express'

import { CLIENT_PRUNE_INTERVAL_MS, clientAddressPrefix, createClientKeys, requestAddress } from '../../v2/clientKeys'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { createDailyClientAllowance } from '../../v2/relayApi'
import { outsideRecordReserve } from '../../v2/screening/log'
import { isHex32, isRecord, toHex } from '../primitives/bytes'
import { attestDeposit, AttestationDeps, attestOwnReturnAdmit, attestReturn, attestScreenedReturn, HttpAnswer, SpendAttestation } from '../node/attest'
import { BatchIntake } from '../node/batch'
import { BlobStore } from '../node/blobStore'
import type { HoldStatus } from '../node/holds'
import { Driver } from '../node/drive'
import type { ReceiptSigner } from '../node/receiptSigner'
import { FeedReader } from '../node/feeds'
import { SecondProofOutbox } from '../node/gossip'
import { aggVerifierFor, verifierSetFor } from '../node/chainTypes'
import { NodeHealth } from '../node/health'
import { accountFundingOf, admissionWindows, HopsMonitor, HopsSnapshot, isRescueBuild, newAccountsPaused, strictScreeningOf } from '../node/monitor'
import { RelayDeps, relayRequest } from '../node/relay'
import { ReturnKitWatcher } from '../node/returnKitWatcher'
import { SecondProofStore, toWire } from '../node/secondProofs'

/**
 * The node's HTTP API (spec §8.3) at `/hops/v1` (the packaged node serves it behind nginx's `/private-api/`, which strips
 * to the app's root). JSON, the error envelope `{ error, code, kind }`, `Retry-After` on 503. No access log, nothing of a
 * request is logged or stored but a held message (errata E-75 (9): the message itself, until it is public on chain or its window
 * closed, nothing about the client; holds.ts), and every per-client limit knows a client only by a daily-salted HMAC of its
 * address bucket (clientKeys.ts) (rule N1). No endpoint takes a user identifier for a per-user read (rule N2): the user-specific reads are
 * the bulk feeds.
 */
export const HOPS_ROLES = ['relay', 'attest', 'watch', 'aggregate', 'watchtower', 'blob'] as const
export type HopsRole = typeof HOPS_ROLES[number]
/** The largest request body: one transaction (1,000,000 bytes) as JSON, or a P-128U second proof, with room. */
export const MAX_BODY_BYTES = 1_100_000

export type NodeInfo = {
  operator: string
  attestVk: Uint8Array
  operatorVk?: string
  endpoint?: string
  deploymentId: Uint8Array
  chainId: string
  proxy: string
  version: string
  roles: readonly HopsRole[]
  maxHoldBlocks: number
  maxBatchWindow: number
  /** The account that relays (and is paid a relayer fee a call binds). */
  relayer: string
}

export type HopsApiDeps = {
  info: NodeInfo
  monitor: HopsMonitor
  relay?: RelayDeps
  relayed?: (txHash: string) => { status: string; height?: number } | undefined
  /** FU-N12: what a held relay's status token says of its hold (holds.ts `status`). */
  heldStatus?: (token: string) => HoldStatus | undefined
  attest?: AttestationDeps
  secondProofs?: SecondProofStore
  /** Errata E-75, review node-10: passes a new second proof on once its action is on chain. */
  secondProofOutbox?: SecondProofOutbox
  feeds?: FeedReader
  blobs?: BlobStore
  batch?: BatchIntake
  /** Errata E-75, review proxy-3: the last height this node should send a held message at (`max_hold_blocks` in GET /node is what is left of it). */
  holdLimit?: () => number | undefined
  /** Status of the watch and node jobs for GET /node. */
  status?: () => Record<string, unknown>
  /** GET /health (health.ts), and the disk guard's level: the blob store takes nothing new while the disk is critical. */
  health?: Pick<NodeHealth, 'report' | 'diskLevel'>
  /** Stage A, keyless inbound (returnKitWatcher.ts): the intake of `POST /return-kit`. Absent (the default): the node offers no return kits. */
  returnKits?: Pick<ReturnKitWatcher, 'offer'>
  /** Stage B, the driven exit (drive.ts): the intake of `POST /drive` and the key packages are sealed to. Absent (the default): the node drives no swaps. */
  drive?: Pick<Driver, 'offer' | 'publicKey' | 'keySignature' | 'escrow'>
  /** Partner receipts (receiptSigner.ts): the receipt key and its certificate for GET /node. Absent (`HOPS_PARTNER_RECEIPTS=false`): no receipts. */
  receipts?: Pick<ReceiptSigner, 'statement'>
  /**
   * Errata E-90: whether this node admits own returns now (an own-funds source, a proxy that takes the message, and its own-return admitter
   * running and not off): only then is `own_return_admit` listed, since the client asks such a node and never sends the message itself.
   */
  ownReturnAdmit?: () => boolean
  /** Errata E-90 (REVIEW-node M1): a leaf `POST /attest/own-return-admit` granted, handed to this node's admitter to send at once. */
  ownReturnGranted?: (id: number, attestation: unknown) => void
  limits?: { perClientPerMinute?: number; globalPerMinute?: number; relayPerClientPerMinute?: number; attestPerClientPerMinute?: number; attestPerClientPerDay?: number; attestPerNetworkPerDay?: number; callTargetsPerClientPerDay?: number; callTargetsPerNetworkPerDay?: number
    returnKitsPerClientPerMinute?: number; returnKitsPerClientPerDay?: number; returnKitsPerNetworkPerDay?: number
    drivePerClientPerMinute?: number; drivePerClientPerDay?: number; drivePerNetworkPerDay?: number
    blobReadsPerClientPerMinute?: number; blobWritesPerClientPerMinute?: number; blobCreatesPerClientPerDay?: number; blobCreatesPerNetworkPerDay?: number }
  metrics?: V2RelayMetrics
  clock?: () => number
}

const MAX_CLIENTS = 10_000
/**
 * The 42-coin review (blocker 1): the general limit per client and per node a minute (`HOPS_API_PER_CLIENT_PER_MINUTE`,
 * `HOPS_API_GLOBAL_PER_MINUTE`). A browser's sync reads about ten feed pages from each of two nodes (120 a minute let a swap and its
 * return stall for a minute), and the people behind one address share its count.
 */
export const DEFAULT_PER_CLIENT_PER_MINUTE = 600
export const DEFAULT_GLOBAL_PER_MINUTE = 30_000
/** Errata E-75 (14): attestations a client (and an IPv6 /48) may start in a UTC day, counted at the screen: anyone can ask for one, and each writes on the screening record. */
export const DEFAULT_ATTEST_PER_CLIENT_PER_DAY = 100
export const DEFAULT_ATTEST_PER_NETWORK_PER_DAY = 400
/**
 * Stage A: return kits a client (and an IPv6 /48) may hand this node in a UTC day. A swap needs one, and a client starts about as many swaps a day
 * as the node sponsors account creations for it (10); the rest is room for a kit sent again before its order is on chain.
 */
export const DEFAULT_RETURN_KITS_PER_CLIENT_PER_DAY = 40
export const DEFAULT_RETURN_KITS_PER_NETWORK_PER_DAY = 160
/**
 * Stage B: driver packages a client (and an IPv6 /48) may hand this node in a UTC day. A swap needs one (and one more at its standby); each makes the
 * node run its prover's reader once and screen the destination, which writes on the screening record.
 */
export const DEFAULT_DRIVE_PER_CLIENT_PER_DAY = 20
export const DEFAULT_DRIVE_PER_NETWORK_PER_DAY = 80
/**
 * Errata E-94 (F1): blob reads and writes a client may make a minute (the blob role). A sign-in reads an account's few blobs from a few
 * nodes, a sync writes one; the per-blob read limit is the store's (blobStore.ts).
 */
export const DEFAULT_BLOB_READS_PER_CLIENT_PER_MINUTE = 30
export const DEFAULT_BLOB_WRITES_PER_CLIENT_PER_MINUTE = 10
/**
 * REVIEW4-node M2: new blob ids (a first write of an id) a client and an IPv6 /48 may make in a UTC day. An account makes a few (its state
 * blob, its device-key blob, a resume copy per swap); the people behind one address share the count. A re-write is never counted.
 */
export const DEFAULT_BLOB_CREATES_PER_CLIENT_PER_DAY = 100
export const DEFAULT_BLOB_CREATES_PER_NETWORK_PER_DAY = 400
/** REVIEW4-node M2: all /64s of one IPv6 /48 together get this many clients' worth of the blob reads and writes a minute. */
const BLOB_NETWORK_CLIENTS = 4

/** The bucket of an IPv6 /48 for a per-network limit (domain-separated from a client's); undefined for IPv4, where one address is one client. */
const networkBucket = (address: string): string | undefined => {
  const prefix = clientAddressPrefix(address)
  return prefix === undefined ? undefined : `network:${prefix}`
}

/**
 * Per-client and global requests per minute (a client by its keyed hash only). With `bucketOf`, per that bucket instead (a request it gives
 * none passes untouched).
 */
const limiter = (perClient: number, global: number, keys: ReturnType<typeof createClientKeys>, clock: () => number,
  bucketOf?: (address: string) => string | undefined): RequestHandler => {
  const byClient = new Map<string, number[]>()
  const all: number[] = []
  const prune = (cutoff: number) => {
    while (all.length && all[0] <= cutoff) all.shift()
    for (const [key, times] of byClient) {
      if (times[times.length - 1] <= cutoff) byClient.delete(key)
      else break
    }
  }
  const timer = setInterval(() => prune(clock() - 60_000), CLIENT_PRUNE_INTERVAL_MS)
  timer.unref?.()
  return (req, res, next) => {
    const bucket = bucketOf ? bucketOf(requestAddress(req)) : requestAddress(req)
    if (bucket === undefined) return next()
    const now = clock()
    prune(now - 60_000)
    const client = keys.of(bucket)
    const recent = byClient.get(client) ?? []
    // Per minute, also for a client that never pauses: `prune` only removes a client whose newest request is past the cutoff.
    while (recent.length && recent[0] <= now - 60_000) recent.shift()
    if (recent.length >= perClient || all.length >= global || (!byClient.has(client) && byClient.size >= MAX_CLIENTS)) {
      res.setHeader('Retry-After', '60')
      res.status(429).send({ error: 'This node is busy. Please try again shortly.', code: 'BUSY' })
      return
    }
    recent.push(now)
    all.push(now)
    byClient.delete(client)
    byClient.set(client, recent)
    next()
  }
}

const send = (res: Response, answer: HttpAnswer, cache = 'no-store') => {
  if (answer.retryAfter !== undefined) res.setHeader('Retry-After', String(answer.retryAfter))
  res.setHeader('Cache-Control', cache)
  res.status(answer.status).send(answer.body)
}

export const createHopsRouter = (deps: HopsApiDeps): Router => {
  const clock = deps.clock ?? Date.now
  const metrics = deps.metrics ?? noRelayMetrics
  const keys = createClientKeys({ clock })
  const roles = new Set<HopsRole>(deps.info.roles)
  const general = limiter(deps.limits?.perClientPerMinute ?? DEFAULT_PER_CLIENT_PER_MINUTE, deps.limits?.globalPerMinute ?? DEFAULT_GLOBAL_PER_MINUTE, keys, clock)
  const relayLimit = limiter(deps.limits?.relayPerClientPerMinute ?? 30, Math.max(300, deps.limits?.relayPerClientPerMinute ?? 30), keys, clock)
  const attestLimit = limiter(deps.limits?.attestPerClientPerMinute ?? 20, 1_000, keys, clock)
  const attestAllowance = createDailyClientAllowance({ perDay: deps.limits?.attestPerClientPerDay ?? DEFAULT_ATTEST_PER_CLIENT_PER_DAY,
    perNetworkPerDay: deps.limits?.attestPerNetworkPerDay ?? DEFAULT_ATTEST_PER_NETWORK_PER_DAY, clock })
  const kitLimit = limiter(deps.limits?.returnKitsPerClientPerMinute ?? 10, 300, keys, clock)
  const kitAllowance = createDailyClientAllowance({ perDay: deps.limits?.returnKitsPerClientPerDay ?? DEFAULT_RETURN_KITS_PER_CLIENT_PER_DAY,
    perNetworkPerDay: deps.limits?.returnKitsPerNetworkPerDay ?? Math.max(DEFAULT_RETURN_KITS_PER_NETWORK_PER_DAY, deps.limits?.returnKitsPerClientPerDay ?? 0), clock })
  const driveLimit = limiter(deps.limits?.drivePerClientPerMinute ?? 6, 120, keys, clock)
  const blobReadLimit = limiter(deps.limits?.blobReadsPerClientPerMinute ?? DEFAULT_BLOB_READS_PER_CLIENT_PER_MINUTE, 3_000, keys, clock)
  const blobWriteLimit = limiter(deps.limits?.blobWritesPerClientPerMinute ?? DEFAULT_BLOB_WRITES_PER_CLIENT_PER_MINUTE, 1_000, keys, clock)
  // REVIEW4-node M2: one IPv6 /48 is one network, not 65,536 clients: it never takes the node's whole blob reads or writes of a minute
  // (asked before the per-client limits, so what a /48 is refused does not count against the node's cap of the minute).
  const blobReadNetworkLimit = limiter(BLOB_NETWORK_CLIENTS * (deps.limits?.blobReadsPerClientPerMinute ?? DEFAULT_BLOB_READS_PER_CLIENT_PER_MINUTE),
    Number.MAX_SAFE_INTEGER, keys, clock, networkBucket)
  const blobWriteNetworkLimit = limiter(BLOB_NETWORK_CLIENTS * (deps.limits?.blobWritesPerClientPerMinute ?? DEFAULT_BLOB_WRITES_PER_CLIENT_PER_MINUTE),
    Number.MAX_SAFE_INTEGER, keys, clock, networkBucket)
  const blobCreates = createDailyClientAllowance({ perDay: deps.limits?.blobCreatesPerClientPerDay ?? DEFAULT_BLOB_CREATES_PER_CLIENT_PER_DAY,
    perNetworkPerDay: deps.limits?.blobCreatesPerNetworkPerDay ?? Math.max(DEFAULT_BLOB_CREATES_PER_NETWORK_PER_DAY, deps.limits?.blobCreatesPerClientPerDay ?? 0), clock })
  const driveAllowance = createDailyClientAllowance({ perDay: deps.limits?.drivePerClientPerDay ?? DEFAULT_DRIVE_PER_CLIENT_PER_DAY,
    perNetworkPerDay: deps.limits?.drivePerNetworkPerDay ?? Math.max(DEFAULT_DRIVE_PER_NETWORK_PER_DAY, deps.limits?.drivePerClientPerDay ?? 0), clock })
  const router = Router()
  router.use(json({ limit: MAX_BODY_BYTES }))
  /** Express 4 does not catch a rejected handler: every failure is answered here, in fixed text. */
  const handle = (run: (req: Request, res: Response) => Promise<void> | void): RequestHandler => (req, res) => {
    Promise.resolve().then(() => run(req, res)).catch(() => {
      metrics.count('hops.api.error')
      if (!res.headersSent) send(res, { status: 503, body: { error: 'This node cannot answer right now.', code: 'UNAVAILABLE' }, retryAfter: 30 })
    })
  }
  const roleOff = (role: HopsRole): RequestHandler => (_req, res, next) => {
    if (roles.has(role)) return next()
    send(res, { status: 404, body: { error: `This node does not run the ${role} role.`, code: 'ROLE_OFF' } })
  }
  /**
   * Errata E-75 (14): anyone can ask for an attestation, without an account, and each one writes on the screening record: such a request stays out of the record's reserve,
   * which keeps exits and reject votes going (log.ts), and a client has a daily allowance, spent where the route reaches its screen. The per-client limits above are per minute.
   */
  const attestRoute = (run: (attest: AttestationDeps, body: unknown, spend: SpendAttestation) => Promise<HttpAnswer>) => handle(async (req, res) => {
    if (!deps.attest) return send(res, { status: 404, body: { error: 'This node does not attest.', code: 'ROLE_OFF' } })
    const client = requestAddress(req)
    const spend: SpendAttestation = () => {
      if (attestAllowance.refusal(client)) {
        // Retry-After stays short of the next UTC day: a client that honours it should not sit out a day on one node.
        return { status: 429, body: { error: 'This node has attested as much for you today as it does for one client. Ask another node.', code: 'BUSY', kind: 'attest_allowance' }, retryAfter: 600 }
      }
      attestAllowance.take(client)
      return undefined
    }
    send(res, await outsideRecordReserve(() => run(deps.attest!, req.body, spend)))
  })

  const verifiersNow = (snapshot: HopsSnapshot) => {
    const stark = verifierSetFor(snapshot.config, snapshot.height)
    const agg = aggVerifierFor(snapshot.config, snapshot.height)
    return {
      stark: { address: stark.verifier, set_digest: stark.setDigest ?? null },
      aggregation: agg ? { address: agg.address, set_digest: agg.setDigest ?? null, agg_vk_id: agg.aggVkId ?? null } : null,
      switch_height: snapshot.config.verifierSwitch?.activationHeight ?? null,
    }
  }

  router.get('/node', general, (_req, res) => {
    const snapshot = deps.monitor.snapshot()
    const gate = deps.monitor.nodeGate()
    send(res, { status: 200, body: {
      operator: deps.info.operator,
      attest_vk: toHex(deps.info.attestVk),
      operator_vk: deps.info.operatorVk ?? null,
      endpoint: deps.info.endpoint ?? null,
      deployment_id: toHex(deps.info.deploymentId),
      chain_id: deps.info.chainId,
      proxy: deps.info.proxy,
      version: deps.info.version,
      roles: [...deps.info.roles],
      max_hold_blocks: (() => {
        const limit = deps.holdLimit?.()
        return limit === undefined || !snapshot ? deps.info.maxHoldBlocks : Math.max(0, Math.min(deps.info.maxHoldBlocks, limit - snapshot.height))
      })(),
      max_batch_window: deps.info.maxBatchWindow,
      relayer: deps.info.relayer,
      // What this node offers beyond its roles. `return_kits` (Stage A): it takes return kits (POST /return-kit) and returns the coins of a paid swap itself.
      // `drive` (Stage B): it takes driver packages (POST /drive), sealed to `drive_key`, and pays a swap vault's notes to their home itself.
      // `drive_relative_plan`: its `POST /drive` takes a plan entry with `after_blocks` (blocks after the note's admission) and an envelope with `standby_after_blocks`.
      // Errata E-10: none of them under the proxy's rescue build, which takes no return and no private payment.
      // `partner_receipts` (partner-spec §5): a relay with `receipt_tags` gets signed partner receipts, under `receipt_key` and its certificate below.
      // `own_return_admit` (errata E-90): it signs own-return admission leaves (POST /attest/own-return-admit), the proxy takes `admit_own_return` (release C),
      // and its own admitter runs and sends the message for every leaf it grants (REVIEW-node M1: never listed where nothing would send it).
      features: isRescueBuild(snapshot) ? [] : [...(deps.returnKits ? ['return_kits'] : []), ...(deps.drive ? ['drive', 'drive_relative_plan'] : []),
        ...(deps.receipts?.statement() ? ['partner_receipts'] : []), ...(deps.attest && deps.ownReturnAdmit?.() ? ['own_return_admit'] : [])],
      // Errata E-10: which build of the proxy answers, by its code's checksum: `release`; `rescue` (only exits, sweeps home, Safe-key account calls
      // and headers go through: this node then signs no attestation and takes no return kit or driver package); or `unknown` (a checksum this node
      // was not given; it serves as under the release build). `proxy_code`: the code id and checksum it read (null before a reading).
      proxy_build: snapshot?.proxyBuild ?? 'unknown',
      proxy_code: snapshot?.proxyCode ? { code_id: snapshot.proxyCode.codeId, checksum: snapshot.proxyCode.checksum } : null,
      // `drive_key_signature`: `drive_key` under this node's `attest_vk` (protocol/signed.ts `driveKeyDigest`: the deployment, the operator, the key and
      // `signed_height`), so that a client can tell this node's key from one handed out by whoever answers for its endpoint: it verifies the signature
      // under the `attest_vk` the proxy's registry holds for `operator`. Null for the moment after a start before the first one is made.
      // `drive_escrow`: the swap-escrow factory it creates escrows at and the escrow code's checksum (null: it drives payouts in RUNE only).
      ...(deps.drive ? { drive_key: deps.drive.publicKey(),
        drive_key_signature: (() => { const signed = deps.drive!.keySignature(); return signed ? { signed_height: signed.signedHeight, signature: signed.signature } : null })(),
        drive_escrow: (() => { const escrow = deps.drive!.escrow(); return escrow ? { factory: escrow.factory, code_checksum: escrow.codeChecksum } : null })() } : {}),
      // `receipt_key`: the Ed25519 key partner receipts are signed with (memory only, new at each start and every 14,400 blocks);
      // `receipt_key_signature`: its certificate under this node's `attest_vk` (`hops/v1/sig/node-receipt-key`: the deployment, the operator,
      // the key and `signed_height`, renewed at least every 600 blocks). Absent until the first certificate is made.
      ...(() => { const statement = deps.receipts?.statement(); return statement ? { receipt_key: statement.receiptKey,
        receipt_key_signature: { signed_height: statement.signedHeight, signature: statement.signature } } : {} })(),
      status: !snapshot ? 'unknown' : snapshot.node?.active ? 'active' : snapshot.node?.standby ? 'standby' : snapshot.node ? 'inactive' : 'unregistered',
      ready: gate.open,
      ...(gate.open === false ? { closed_reason: gate.reason } : {}),
      ...(snapshot ? {
        height: snapshot.height,
        key_registered: snapshot.keyRegistered,
        mode: { alarm: snapshot.mode.alarmActive, bunker_p: snapshot.mode.bunkerP, bunker_k: snapshot.mode.bunkerK, emergency_exit_open: snapshot.mode.emergencyExitOpen,
          // Errata E-132 (release C): the coins whose own solvency Alarm runs (their deposits and third-party returns wait), as the proxy
          // lists them, and whether it cut the list; absent against release B, which has no coin Alarm.
          ...(snapshot.mode.solvencyAlarms ? { solvency_alarms: snapshot.mode.solvencyAlarms.map(alarm => ({ denom: alarm.denom, until: alarm.until, activations: alarm.activations })) } : {}),
          ...(snapshot.mode.solvencyAlarmsTruncated !== undefined ? { solvency_alarms_truncated: snapshot.mode.solvencyAlarmsTruncated } : {}) },
        // E-2: only new Spending accounts and never-seen depositors pause.
        new_accounts_paused: newAccountsPaused(snapshot),
        // Pass 14 (E-51, E-52): the admission windows in force, the funding rule and strict screening (what a client's settle time and
        // its choice of a consent or a screened leaf depend on).
        windows: admissionWindows(snapshot) ?? null,
        account_funding: accountFundingOf(snapshot) ?? null,
        strict_screening: strictScreeningOf(snapshot),
        // E-27: the verifiers in force now, with the set digests the proxy pinned (what a client's proof and a batch need).
        verifiers: verifiersNow(snapshot),
      } : {}),
      ...(deps.status ? { jobs: deps.status() } : {}),
    } })
  })

  // Operators and status pages: 200 while the node can serve (`status` ok or degraded, with the checks in fixed codes), 503
  // when it cannot (`down`). Nothing in it comes from a request or names a client.
  router.get('/health', general, (_req, res) => {
    if (!deps.health) return send(res, { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } })
    const report = deps.health.report()
    send(res, report.status === 'down' ? { status: 503, body: report, retryAfter: 30 } : { status: 200, body: report })
  })

  router.post('/relay', roleOff('relay'), relayLimit, handle(async (req, res) => {
    if (!deps.relay) return send(res, { status: 404, body: { error: 'This node does not relay.', code: 'ROLE_OFF' } })
    // D17: the sponsorship policy groups a client by its IPv6 /48 too, so it gets the request's address (kept only as a salted hash of the day).
    send(res, await relayRequest(deps.relay, req.body, requestAddress(req)))
  }))

  // FU-N12: how a held relay ended, for whoever holds its status token (the `held` answer's `hold_token`): in the body, never in the URL.
  router.post('/relay/held', roleOff('relay'), general, (req, res) => {
    const token = isRecord(req.body) && Object.keys(req.body).every(key => key === 'hold_token') ? req.body.hold_token : undefined
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return send(res, { status: 400, body: { error: 'Give { hold_token } as the held answer named it.', code: 'INVALID_REQUEST' } })
    const status = deps.heldStatus?.(token)
    if (!status) return send(res, { status: 404, body: { error: 'This node knows no hold of this token (never given here, or its outcome is no longer kept).', code: 'UNKNOWN_HOLD' } })
    send(res, { status: 200, body: status.state === 'held' ? { status: 'held', submit_before: status.submitBefore }
      : status.state === 'submitted' ? { status: 'submitted', ...(status.txHash ? { tx_hash: status.txHash } : {}), ...(status.height !== undefined ? { height: status.height } : {}) }
        : { status: 'dropped' } })
  })

  router.get('/relay/:tx', roleOff('relay'), general, (req, res) => {
    const tx = String(req.params.tx)
    if (!/^[0-9A-Fa-f]{64}$/.test(tx)) return send(res, { status: 400, body: { error: 'Invalid transaction hash', code: 'INVALID_REQUEST' } })
    const known = deps.relayed?.(tx.toUpperCase())
    if (!known) return send(res, { status: 404, body: { error: 'This node did not relay this transaction.', code: 'UNKNOWN_TX' } })
    send(res, { status: 200, body: { tx_hash: tx.toUpperCase(), ...known } })
  })

  router.post('/attest/deposit', roleOff('attest'), attestLimit, attestRoute(attestDeposit))

  router.post('/attest/return', roleOff('attest'), attestLimit, attestRoute(attestReturn))

  // E-52 (pass 14): the screened-return leaf for third-party money the node has screened.
  router.post('/attest/screened-return', roleOff('attest'), attestLimit, attestRoute(attestScreenedReturn))

  // Errata E-90 (release C, X1): the own-return admission leaf for a pending return the node finds to be the account's own money, and the
  // `admit_own_return` message that carries it (anyone may send it). `{ id }` only: the entry's account, coin and inner come from the chain.
  // REVIEW-node M1: a leaf it grants goes to this node's own admitter, which sends `admit_own_return` at once (where it runs).
  router.post('/attest/own-return-admit', roleOff('attest'), attestLimit, attestRoute(async (attest, body, spend) => {
    const answer = await attestOwnReturnAdmit(attest, body, spend)
    if (answer.status === 200 && deps.ownReturnGranted) {
      const message = (answer.body as { message?: { admit_own_return?: { id?: unknown; attestation?: unknown } } }).message?.admit_own_return
      if (message && typeof message.id === 'number') deps.ownReturnGranted(message.id, message.attestation)
    }
    return answer
  }))

  // Stage A, keyless inbound: a swap's return kit (no secret in it; returnKit.ts). `202 { accepted, until }`, `400 INVALID_REQUEST`, `429` (the client's
  // allowance of the day, the day's total, a full store), `503` (not offered, or not now). The same kit again is answered as before. Nothing of the request
  // but the kit is kept, and the kit names no client.
  router.post('/return-kit', kitLimit, handle(async (req, res) => {
    if (!deps.returnKits) return send(res, { status: 503, body: { error: 'This node takes no return kits. Ask another node.', code: 'RETURN_KITS_OFF' } })
    // The disk guard's critical level, as for blobs: what room is left belongs to THORNode's clean stop.
    const disk = deps.health?.diskLevel()
    if (disk === 'critical' || disk === 'stopped') {
      return send(res, { status: 503, body: { error: 'This node\'s disk is nearly full; ask another node.', code: 'RETURN_KITS_UNAVAILABLE', kind: 'disk_low' }, retryAfter: 600 })
    }
    const client = requestAddress(req)
    send(res, await deps.returnKits.offer(req.body, () => {
      if (kitAllowance.refusal(client)) {
        return { status: 429, body: { error: 'This node has taken as many return kits from you today as it does from one client. Ask another node.', code: 'BUSY', kind: 'kit_allowance' }, retryAfter: 600 }
      }
      kitAllowance.take(client)
      return undefined
    }))
  }))

  // Stage B, the driven exit: a swap vault's driver package, sealed to this node's `drive_key` (drive.ts). `202 { accepted, id }`, `400 INVALID_REQUEST`
  // (or `RECIPIENT_REFUSED`: a destination this node's screening refuses), `409 PACKAGE_EXISTS` (the package is held with another plan), `429` (the client's
  // allowance of the day, the day's total, a full store), `503` (not offered, or not now). The same envelope again is answered as before. Nothing of the
  // request but the package is kept, encrypted, and the package names no client.
  router.post('/drive', driveLimit, handle(async (req, res) => {
    if (!deps.drive) return send(res, { status: 503, body: { error: 'This node drives no swaps. Ask another node.', code: 'DRIVE_OFF' } })
    const disk = deps.health?.diskLevel()
    if (disk === 'critical' || disk === 'stopped') {
      return send(res, { status: 503, body: { error: 'This node\'s disk is nearly full; ask another node.', code: 'DRIVE_UNAVAILABLE', kind: 'disk_low' }, retryAfter: 600 })
    }
    const client = requestAddress(req)
    send(res, await deps.drive.offer(req.body, () => {
      if (driveAllowance.refusal(client)) {
        return { status: 429, body: { error: 'This node has taken as many driver packages from you today as it does from one client. Ask another node.', code: 'BUSY', kind: 'drive_allowance' }, retryAfter: 600 }
      }
      driveAllowance.take(client)
      return undefined
    }))
  }))

  const offerSecondProof = (gossiped: boolean) => handle(async (req, res) => {
    if (!deps.secondProofs) return send(res, { status: 404, body: { error: 'This node keeps no second proofs.', code: 'ROLE_OFF' } })
    const result = await deps.secondProofs.offer(req.body)
    if (result.accepted === false) {
      metrics.count(`hops.second_proof.${result.reason}`)
      if (result.reason === 'invalid') return send(res, { status: 400, body: { error: 'Invalid second proof request', code: 'INVALID_REQUEST', accepted: false } })
      if (result.reason === 'unavailable') return send(res, { status: 503, body: { error: 'This node cannot verify proofs right now.', code: 'UNAVAILABLE', accepted: false }, retryAfter: 30 })
      if (result.reason === 'full') return send(res, { status: 507, body: { error: 'This node keeps no more second proofs now.', code: 'STORE_FULL', accepted: false }, retryAfter: 600 })
      return send(res, { status: 422, body: { error: 'The second proof does not verify.', code: 'INVALID_PROOF', accepted: false } })
    }
    metrics.count(gossiped ? 'hops.second_proof.gossiped_in' : 'hops.second_proof.received')
    // A proof new to this node goes on to the others, once, when its action is on chain (a known one is not pushed again).
    if (result.isNew) deps.secondProofOutbox?.offered(result.proof).catch(() => undefined)
    send(res, { status: 200, body: { accepted: true } })
  })
  router.post('/second-proof', roleOff('watch'), general, offerSecondProof(false))
  router.post('/gossip/second-proof', roleOff('watch'), general, offerSecondProof(true))

  router.get('/second-proof/:nullifier', roleOff('watch'), general, (req, res) => {
    const nullifier = String(req.params.nullifier)
    const piDigest = req.query.pi_digest
    if (!isHex32(nullifier) || Object.keys(req.query).some(key => key !== 'pi_digest') || (piDigest !== undefined && !isHex32(piDigest))) {
      return send(res, { status: 400, body: { error: 'Invalid second proof request', code: 'INVALID_REQUEST' } })
    }
    const proof = deps.secondProofs?.get(nullifier, piDigest as string | undefined)
    if (!proof) return send(res, { status: 404, body: { error: 'No second proof for this nullifier.', code: 'NOT_FOUND' } })
    const { stmt_id: stmtId, public_inputs: publicInputs, proof: bytes } = toWire(proof)
    send(res, { status: 200, body: { stmt_id: stmtId, public_inputs: publicInputs, proof: bytes } }, 'public, max-age=60')
  })

  router.get('/feed/:kind', general, handle(async (req, res) => {
    if (!deps.feeds) return send(res, { status: 404, body: { error: 'This node serves no feeds.', code: 'ROLE_OFF' } })
    const answer = await deps.feeds.read(String(req.params.kind), req.query as Record<string, unknown>)
    send(res, answer, answer.status === 200 ? (req.query.height !== undefined ? 'public, max-age=3600, immutable' : 'public, max-age=2') : 'no-store')
  }))

  router.put('/blob/:id', roleOff('blob'), general, blobWriteNetworkLimit, blobWriteLimit, (req, res) => {
    if (!deps.blobs) return send(res, { status: 404, body: { error: 'This node keeps no blobs.', code: 'ROLE_OFF' } })
    // The disk guard's critical level: what room is left belongs to THORNode's clean stop, not to new blobs (reads go on).
    const disk = deps.health?.diskLevel()
    if (disk === 'critical' || disk === 'stopped') {
      return send(res, { status: 507, body: { error: 'This node\'s disk is nearly full; ask another node.', code: 'DISK_LOW' }, retryAfter: 600 })
    }
    // REVIEW4-node M2: a new id spends the client's daily allowance of new blobs (and its /48's); Retry-After stays within an hour, so a
    // client that honours it asks another node rather than sitting out a day.
    const client = requestAddress(req)
    send(res, deps.blobs.put(String(req.params.id), req.body, {
      refusal: () => {
        const refused = blobCreates.refusal(client)
        return refused ? { status: 429, body: { error: 'This node has stored as many new blobs for you today as it does for one client. Ask another node.',
          code: 'BUSY', kind: 'blob_creates' }, retryAfter: Math.min(3_600, refused.retryAfterSeconds) } : undefined
      },
      take: () => { blobCreates.take(client) },
    }))
  })
  router.get('/blob/:id', roleOff('blob'), general, blobReadNetworkLimit, blobReadLimit, (req, res) => {
    if (!deps.blobs) return send(res, { status: 404, body: { error: 'This node keeps no blobs.', code: 'ROLE_OFF' } })
    send(res, deps.blobs.get(String(req.params.id)))
  })

  router.get('/batch/:tx', roleOff('aggregate'), general, (req, res) => {
    const tx = String(req.params.tx)
    if (!/^[0-9A-Fa-f]{64}$/.test(tx)) return send(res, { status: 400, body: { error: 'Invalid transaction hash', code: 'INVALID_REQUEST' } })
    const published = deps.batch?.published(tx)
    if (!published) return send(res, { status: 404, body: { error: 'No batch of this node under this hash.', code: 'NOT_FOUND' } })
    send(res, { status: 200, body: published }, 'public, max-age=600')
  })

  // A body that is not JSON, or too large: the envelope, never the parser's text.
  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (!error) return next()
    const tooLarge = (error as { type?: string }).type === 'entity.too.large'
    send(res, tooLarge ? { status: 413, body: { error: 'The request is too large.', code: 'TOO_LARGE' } }
      : { status: 400, body: { error: 'The request is not valid JSON.', code: 'INVALID_REQUEST' } })
  })
  router.use((_req, res) => send(res, { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } }))
  return router
}
