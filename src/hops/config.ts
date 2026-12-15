import { join } from 'node:path'

import { isAccountAddress } from '../v2/node/contract'
import { DEFAULT_RECORD_MAX_DAY_BYTES, DEFAULT_RECORD_MAX_TOTAL_BYTES } from '../v2/screening/log'
import { DEFAULT_FIN_CODE_CHECKSUMS, parseFinCodeChecksums } from '../v2/screening/thornodePrices'
import { archiveSetProblem } from './node/archiveSet'
import {
  DEFAULT_BLOB_CREATES_PER_CLIENT_PER_DAY, DEFAULT_BLOB_CREATES_PER_NETWORK_PER_DAY, DEFAULT_BLOB_READS_PER_CLIENT_PER_MINUTE, DEFAULT_BLOB_WRITES_PER_CLIENT_PER_MINUTE, DEFAULT_DRIVE_PER_CLIENT_PER_DAY, DEFAULT_GLOBAL_PER_MINUTE, DEFAULT_PER_CLIENT_PER_MINUTE,
  DEFAULT_RETURN_KITS_PER_CLIENT_PER_DAY, HOPS_ROLES, HopsRole,
} from './api/router'
import { DEFAULT_BLOB_MAX_BYTES, DEFAULT_BLOB_MAX_ENTRIES, DEFAULT_BLOB_READS_PER_ID_PER_HOUR } from './node/blobStore'
import { DEFAULT_HOLD_MAX_BYTES, DEFAULT_HOLD_MAX_ENTRIES, DEFAULT_HOLD_PER_CLIENT, DEFAULT_MAX_HOLD_BLOCKS } from './node/holds'
import { DEFAULT_DRIVE_PACKAGES_PER_DAY } from './node/drive'
import { DEFAULT_SNAPSHOT_MAX_RECORDS } from './node/driveSnapshot'
import { DEFAULT_MAX_DRIVE_PACKAGES } from './node/driveStore'
import { DEFAULT_MAX_RETURN_KITS } from './node/returnKitStore'
import { DEFAULT_RETURN_KITS_PER_DAY } from './node/returnKitWatcher'
import { DEFAULT_SPONSORSHIP, SponsorshipPolicy } from './node/sponsorship'
import { DEFAULT_PROXY_CHECKSUMS, ProxyChecksums } from './node/proxyBuild'
import { DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS } from './node/relayScreen'
import { parseTorSocks, TorSocks } from './node/torSocks'
import { isOnionHost, isOnionV3Host, onionV3Address } from './protocol/endpoints'

/**
 * The HOPS Strict node's settings (`npm run start-hops`, docs/hops-node.md). Every setting is checked before anything
 * starts, and a wrong one stops the node with a fixed message that names the setting, never its value. Keys never come
 * from these settings: the attestation key is a file only the signer process reads (`HOPS_ATTEST_KEY_FILE`, a systemd
 * credential in the package), and the relayer account key arrives as today's `REDACTED_RELAYER_KEY` credential value.
 */
export type HopsConfig = {
  rpc: string
  proxy: string
  chainId: string
  prefix: string
  operator: string
  attestKeyFile: string
  /** The registered attest_vk the key file must hold (optional: checked against the chain anyway). */
  attestVk?: string
  gasPrice: string
  roles: HopsRole[]
  /** `mock` (local chains only) or `command:<path>`: WP-B's independent verifier binary. */
  independentVerifier: { kind: 'mock' } | { kind: 'command'; path: string }
  /** WP-F's outer prover for the aggregate role (`command:<path>` to its `agg` binary, run as `agg prove-batch`). */
  aggregatorPath?: string
  /**
   * Errata E-26, E-27: the aggregation verifiers' `vk_set` digest the aggregator binary was built for (`74d9e5c0…` for pass 7's
   * release `agg`); the node then batches only for an aggregation verifier of that set. Optional: the verifier's own `verify`
   * query refuses another circuit's outer proof before any gas either way.
   */
  aggregatorSetDigest?: string
  stateDir: string
  /** The public endpoint as registered: https, or http for a v3 .onion host (release C's registry); GET /node shows it. */
  endpoint?: string
  peers: string[]
  peersAllowLoopbackHttp: boolean
  /** `HOPS_TOR_SOCKS` (host:port): the only way to a .onion peer (torSocks.ts); without it gossip skips such peers. */
  torSocks?: TorSocks
  heartbeatBlocks: number
  attestationValidityBlocks: number
  /** D14, D5 (pass 14): deposit and screened-return leaves are valid this long; 30 blocks by default (10 to 590). */
  depositAttestationValidityBlocks: number
  screenedAttestationValidityBlocks: number
  /** Errata E-75: the longest hold (0 to 3,600 blocks, 3,600 by default) and the hold store's limits (holds.ts). */
  maxHoldBlocks: number
  holdMaxEntries: number
  holdMaxBytes: number
  /** Errata E-75, review node-1: a client's live holds. */
  holdPerClient: number
  /** The screening record's bounds (log.ts), the same settings and limits as a v2 node's: one UTC day's file, and all day files together, at least twice that. */
  screeningRecordMaxDayBytes: number
  screeningRecordMaxTotalBytes: number
  batchWindowBlocks: number
  /**
   * The 42-coin review (blocker 1): the API's requests per client a minute (`HOPS_API_PER_CLIENT_PER_MINUTE`, 600 by default, 30 to 100,000)
   * and per node (`HOPS_API_GLOBAL_PER_MINUTE`, 30,000 by default, 600 to 1,000,000). A client is its IP address (an IPv6 /64), so the
   * people behind one address share it; a browser's sync reads about ten feed pages from each of two nodes.
   */
  apiPerClientPerMinute: number
  apiGlobalPerMinute: number
  /**
   * Errata E-94 (F1), the blob role: blob reads a client may make a minute (`HOPS_BLOB_READS_PER_CLIENT_PER_MINUTE`, 30 by default, 5 to
   * 1,000), reads of one stored blob an hour by anyone (`HOPS_BLOB_READS_PER_ID_PER_HOUR`, 60 by default, 10 to 10,000), and blob writes a
   * client may make a minute (`HOPS_BLOB_WRITES_PER_CLIENT_PER_MINUTE`, 10 by default, 1 to 1,000).
   */
  blobReadsPerClientPerMinute: number
  blobReadsPerIdPerHour: number
  blobWritesPerClientPerMinute: number
  /**
   * REVIEW4-node M2: new blob ids a client may make in a UTC day (`HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY`, 100 by default, 1 to 10,000) and
   * all /64s of one IPv6 /48 together (`HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY`, 400 by default, at least the per-client one, up to 10,000);
   * the store's bounds (`HOPS_BLOB_MAX_MB`, 1,024 by default, 16 to 1,048,576; `HOPS_BLOB_MAX_ENTRIES`, 100,000 by default, 1,000 to
   * 10,000,000).
   */
  blobCreatesPerClientPerDay: number
  blobCreatesPerNetworkPerDay: number
  blobMaxBytes: number
  blobMaxEntries: number
  watchtowerFile?: string
  /** The operator's own tracing RPC for own-funds readings (the light-node logic); without it the node attests no returns. */
  ownFundsRpc?: string
  /**
   * K-N5: the code checksums of Rujira's FIN: its pairs price the tokens with no THORChain pool (thornodePrices.ts `createFinMarkets`).
   * REVIEW5-node M1: mainnet's (DEFAULT_FIN_CODE_CHECKSUMS) always, and those `HOPS_FIN_CODE_CHECKSUMS` adds (comma-separated); later
   * FIN codes of the same storer are found on chain.
   */
  finCodeChecksums: string[]
  /**
   * Pass 14 (D12): an overlay on the DAO's own-funds contract policy (userPriced.ts): contracts moved from self-only to capped, never the
   * reverse (`HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY`, an absolute path). The policy itself ships with the release under the DAO's pin.
   */
  ownFundsPolicyOverlay?: string
  /** D16: the operator's extra refusals of the relay screen (`HOPS_RELAY_SCREEN_EXTRA_LIST`, an absolute path to a JSON list of `CHAIN:address`); the screen itself is always on. */
  relayScreenExtraList?: string
  /**
   * THORName affiliates the operator reviewed (`REDACTED_SCREENING_REVIEWED_AFFILIATES`, comma list of `name:bps` pairs, default
   * `rj:50,redacted:30`: Rujira's swap page quote and the app's own private memo). Partner-spec §6.3 N6: a memo passes with no affiliate or
   * with exactly one listed pair; a raw address, another bps or several names are refused, so no client can mark its users on chain. A bare
   * name (`rj`) keeps the older meaning: that name with any bps. Without any reviewed name every private swap with the swap page's quote
   * memo (`…:rj:50`) was refused (local E2E 2026-11-03).
   */
  reviewedAffiliates: string[]
  /**
   * Open-all N4: account code checksums whose sub-wallet takes a zero-amount `thorchain_deposit` for any memo (errata E-91;
   * `HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS` adds to release C's `8ac9174c…`): under one of them the relay screen serves TCY staking, RUNEPool
   * and limit swaps.
   */
  zeroAmountAccountChecksums: string[]
  /**
   * Partner receipts (partner-spec §5; `HOPS_PARTNER_RECEIPTS`, default on): with the relay role, a relay that carries `receipt_tags` gets a
   * signed receipt for each message that pays a protocol fee (receiptSigner.ts), and `GET /node` lists `partner_receipts`. `false` turns it off.
   */
  partnerReceipts: boolean
  /**
   * Errata E-90 (release C, X1; `HOPS_OWN_RETURN_ADMIT`, default on): with the relay and attest roles and an own-funds source, the node sends
   * `admit_own_return` for a queued return its replay finds to be the account's own money, where the proxy takes the message
   * (ownReturnAdmit.ts). `false` turns the admitter off; `POST /attest/own-return-admit` stays with the attest role.
   */
  ownReturnAdmit: boolean
  /** D17: the sponsorship policy (sponsorship.ts; `HOPS_SPONSOR_*`, `HOPS_RELAYER_BALANCE_FLOOR`, `HOPS_FEELESS_*`). */
  sponsorship: SponsorshipPolicy
  /**
   * The persistent own-funds index (ledgerStore.ts, ownFundsIndex.ts; `HOPS_OWN_FUNDS_INDEX`, on by default with a tracing RPC): every
   * registered account's checkpoint kept under the state directory and inside THORNode's window of blocks, so that own-money returns stay
   * instant on a box that prunes its blocks. `ownFundsFollowBlocks`: an account is read again once its checkpoint is this far behind the tip.
   */
  ownFundsIndex: boolean
  ownFundsFollowBlocks: number
  /**
   * Owner's decision of 2026-12-06 (`HOPS_OWN_FUNDS_BOND_INDEX_FROM`): the first block from which the own-funds RPC's transaction index
   * holds THORNode's rebonds and operator rotations by address (`rebond.old_bond_address`, `rebond.new_bond_address`,
   * `operator_rotate.signer`, `operator_rotate.operator_address`; the box's minimal list has them). Set, the RUNE a Spending account bonded
   * to a node and THORNode returned to it is its own money (fundingSources.ts `bondIndexFrom`); unset, every bond return is foreign.
   */
  ownFundsBondIndexFrom?: number
  /**
   * FINAL-GAP KI-N3: archive RPCs (Tendermint RPCs of THORNodes that keep every block, with the transaction index;
   * `HOPS_OWN_FUNDS_ARCHIVE_RPCS`, comma-separated): an account older than this node's chain, with no checkpoint in its index, is read
   * from them into the index on its own (ownFundsIndex.ts), and the old payouts it holds are priced from them. The CLI's trust rule
   * (reindexAccount.ts): two or more on different hosts that must agree, or one with `HOPS_OWN_FUNDS_ARCHIVE_OWN=true`, the operator's own.
   */
  ownFundsArchives: string[]
  ownFundsArchiveOwn: boolean
  /**
   * KI-9: other THORNode RPCs the node's heartbeat goes to as well as REDACTED_RPC (`HOPS_HEARTBEAT_RPCS`, comma-separated, at most 8;
   * https, or plain http to this host with `HOPS_HEARTBEAT_RPCS_ALLOW_LOOPBACK_HTTP=true`). They only broadcast the signed heartbeat: the
   * node reads nothing from them. After a halt the heartbeat must land in the first blocks that take contract calls again (release B).
   */
  heartbeatRpcs: string[]
  /**
   * Stage A, keyless inbound (returnKitWatcher.ts; `HOPS_RETURN_KITS`, off by default): the node takes return kits (`POST /return-kit`) and returns the
   * coins of a paid swap into the owner's slots itself, with its own screened-return leaf. It needs the relay and attest roles and the tracing RPC
   * (`HOPS_OWN_FUNDS_RPC`: without the funding-source accounting the node issues no such leaf). The kits are kept under `<HOPS_STATE_DIR>/return-kits`:
   * at most `returnKitsMax` at once (`HOPS_RETURN_KITS_MAX`, 2,000), `returnKitsPerDay` new ones in a UTC day from all clients
   * (`HOPS_RETURN_KITS_PER_DAY`, 1,000) and `returnKitsPerClientPerDay` from one (`HOPS_RETURN_KITS_PER_CLIENT_PER_DAY`, 40; an IPv6 /48 four times that).
   * A kit is kept `returnKitsLifetimeDays` days of blocks (`HOPS_RETURN_KITS_LIFETIME_DAYS`, 3; 1 to 28), never past its order's expiry.
   */
  returnKits: boolean
  returnKitsMax: number
  returnKitsPerDay: number
  returnKitsPerClientPerDay: number
  returnKitsLifetimeDays: number
  /**
   * Stage B, the driven exit (drive.ts; `HOPS_DRIVE`, off by default): the node takes driver packages (`POST /drive`), sealed to its `drive_key`, and
   * pays a swap vault's notes to their home itself. It needs the relay role and the prover, vault-core's `hops-vault` binary (`HOPS_DRIVE_PROVER`, an
   * absolute path; the node does not start with the switch on and a binary it cannot run). The keys and the packages (encrypted) are kept under
   * `<HOPS_STATE_DIR>/drive`: at most `driveMax` packages at once (`HOPS_DRIVE_MAX`, 200), `drivePerDay` new ones in a UTC day from all clients
   * (`HOPS_DRIVE_PER_DAY`, 500) and `drivePerClientPerDay` from one (`HOPS_DRIVE_PER_CLIENT_PER_DAY`, 20; an IPv6 /48 four times that).
   * `driveRuntimeDir` (`HOPS_DRIVE_RUNTIME_DIR`, `<HOPS_STATE_DIR>/drive/run`): where the chain snapshots the prover reads are written (public
   * data, rewritten at each look; a memory file system spares the disk). A package never stands there: it goes to the prover over a pipe.
   * `driveEscrowFactory` and `driveEscrowCodeChecksum` (`HOPS_DRIVE_ESCROW_FACTORY`, `HOPS_DRIVE_ESCROW_CODE_CHECKSUM`, set together): the one
   * swap-escrow factory this node creates escrows at and the SHA-256 of the escrow's code; unset, it drives payouts in RUNE only.
   * The node has the binary pin both in the deployment file it reads. `driveProofTimeoutMs` (`HOPS_DRIVE_PROOF_TIMEOUT_MS`, 120,000): the time limit of one proof.
   * `driveSnapshotMaxRecords` (`HOPS_DRIVE_SNAPSHOT_MAX_RECORDS`, 2,000,000): the notes and nullifiers the node holds in memory for the prover's
   * reading of the chain. `driveLocalnetFast` (`HOPS_DRIVE_LOCALNET_FAST`): a local chain built with the short windows.
   */
  drive: boolean
  driveProver?: string
  driveEscrowFactory?: string
  driveEscrowCodeChecksum?: string
  driveMax: number
  drivePerDay: number
  drivePerClientPerDay: number
  driveRuntimeDir: string
  driveProofTimeoutMs: number
  driveSnapshotMaxRecords: number
  driveLocalnetFast: boolean
  /**
   * Errata E-10: the proxy code checksums the node knows as the release build and as the rescue build (proxyBuild.ts), release B's pair always
   * (`55e0f604…`, `7e9e3df8…`) and the ones `HOPS_PROXY_RELEASE_CHECKSUMS` / `HOPS_PROXY_RESCUE_CHECKSUMS` add (comma lists of 64 hex
   * characters; a checksum in both is a setting error). A code they do not name is the rescue build where the proxy's timelock registered it
   * for its rescue lane (monitor.ts). Under the rescue build the node offers nothing that build refuses; under a code it does not know it says
   * `unknown` and behaves as under the release build.
   */
  proxyChecksums: ProxyChecksums
  listenHost: string
  listenPort: number
  /**
   * The listening socket systemd passed (`HOPS_LISTEN_FD`, set by packaging/hops-bootstrap.cjs from LISTEN_FDS for
   * redacted-hops.socket): the node then serves only on it, never on a TCP port (`LISTEN_HOST`/`PORT` are not used).
   */
  listenFd?: number
  /**
   * Browser origins that may call `/hops/v1` (`CORS_ORIGIN`). The routes are public and carry no cookies and no credentials, so any origin may by default
   * (`*`, also when unset): third-party frontends and IPFS gateways call nodes from a browser. An operator may restrict it to exact origins; empty closes browsers altogether.
   */
  corsOrigin: '*' | string[] | false
  /** The box's disk guard reading (packaging/strict-box/disk-guard.sh), for `GET /health` and the blob store. */
  diskStatusFile?: string
  /** How often the node reads its own state (ms; a fast local chain wants it short). */
  monitorMs: number
  /** How often the watch, scanner, cranks and reject votes run (ms). */
  jobMs: number
  /** The cranks (queue release, admission, churn) and the reject voter (on, as today's package). */
  cranks: boolean
  /**
   * Errata E-66 (12): the proxy's instantiation height (`HOPS_OPENINGS_FROM_HEIGHT`, watch role): the node indexes the published owner
   * openings from there and serves the `openings` feed once the index is complete. Unset: no openings feed (404).
   */
  openingsFromHeight?: number
}

/** Partner-spec §6.3 N6: the reviewed affiliates by default, as `name:bps` pairs (node1's decided names, each at its one bps). */
export const DEFAULT_REVIEWED_AFFILIATES: readonly string[] = ['rj:50', 'redacted:30']

export class HopsConfigError extends Error {
  constructor(message: string) {
    super(`HOPS node: ${message}`)
    this.name = 'HopsConfigError'
  }
}

const integer = (env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number => {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new HopsConfigError(`Invalid ${name}`)
  return Number(raw)
}

/** An amount in base units (at most u128). */
const amount = (env: NodeJS.ProcessEnv, name: string, fallback: bigint): bigint => {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d{1,39}$/.test(raw) || BigInt(raw) > (1n << 128n) - 1n) throw new HopsConfigError(`Invalid ${name}`)
  return BigInt(raw)
}

/**
 * A .onion host: `served` for this node's own endpoint, `peer` for a peer reached through HOPS_TOR_SOCKS, `refused` everywhere else (the
 * chain and archive RPCs: their clients would look the name up by DNS). Where taken, a v3 address whose checksum holds, over https or over
 * http for exactly `<56 base32 characters>.onion` (release C's registry).
 */
type OnionUse = 'refused' | 'served' | 'peer'

const url = (value: string | undefined, name: string, allowLoopbackHttp: boolean, onion: OnionUse = 'refused', torSocks?: TorSocks): string => {
  let parsed: URL
  try { parsed = new URL(value ?? '') } catch (_error) { throw new HopsConfigError(`${name} must be a URL`) }
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname)
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new HopsConfigError(`${name} must not carry credentials, a query or a fragment`)
  if (isOnionHost(parsed.hostname)) {
    if (onion === 'refused') throw new HopsConfigError(`${name} cannot be a .onion address`)
    if (onion === 'peer' && !torSocks) throw new HopsConfigError(`${name} names a .onion address: set HOPS_TOR_SOCKS (host:port of a Tor SOCKS port)`)
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isOnionV3Host(parsed.hostname))) {
      throw new HopsConfigError(`${name} must be https, or http for a v3 .onion address`)
    }
    if (!onionV3Address(parsed.hostname)) throw new HopsConfigError(`${name} must name a v3 .onion address whose checksum holds`)
    return parsed.toString().replace(/\/+$/, '')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback && allowLoopbackHttp)) {
    throw new HopsConfigError(`${name} must be https (plain http only to this host, with ${name}_ALLOW_LOOPBACK_HTTP=true)`)
  }
  return parsed.toString().replace(/\/+$/, '')
}

const flag = (env: NodeJS.ProcessEnv, name: string): boolean => {
  const raw = env[name]
  if (raw === undefined || raw === '' || raw === 'false') return false
  if (raw === 'true') return true
  throw new HopsConfigError(`Invalid ${name}`)
}

const corsOriginOf = (value: string | undefined): HopsConfig['corsOrigin'] => {
  if (value === undefined || value.trim() === '*') return '*'
  const origins = value.split(',').map(origin => origin.trim()).filter(Boolean)
  if (origins.length === 0) return false
  for (const origin of origins) {
    let parsed: URL | undefined
    try { parsed = new URL(origin) } catch (_error) { parsed = undefined }
    // Exactly what a browser sends as `Origin`: a mistake (a path, a trailing slash, a pattern) would match nothing and shut browsers out without a word.
    if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.origin !== origin || origin.includes('*')) {
      throw new HopsConfigError('CORS_ORIGIN must be * (any origin), a comma-separated list of exact origins (https://host or https://host:port), or empty (no browser)')
    }
  }
  return origins
}

/**
 * `options.attestKey` false (REVIEW4-node M3): a tool that never signs (`hops-cli reindex-account`, run with the node's hops.env, where the
 * attestation key is the service's credential, never a setting) reads the settings without the key's path; `attestKeyFile` is then empty.
 */
export const parseHopsConfig = (env: NodeJS.ProcessEnv, options: { attestKey?: boolean } = {}): HopsConfig => {
  const prefix = env.PREFIX || 'thor'
  const chainId = env.REDACTED_CHAIN_ID
  if (!chainId || !/^[A-Za-z0-9._-]{1,64}$/.test(chainId)) throw new HopsConfigError('REDACTED_CHAIN_ID is required')
  const rpc = url(env.REDACTED_RPC, 'REDACTED_RPC', flag(env, 'REDACTED_RPC_ALLOW_LOOPBACK_HTTP'))
  const proxy = env.REDACTED_PROXY
  if (!isAccountAddress(proxy, prefix)) throw new HopsConfigError('REDACTED_PROXY must be the proxy\'s address')
  const operator = env.HOPS_NODE_OPERATOR
  if (!isAccountAddress(operator, prefix)) throw new HopsConfigError('HOPS_NODE_OPERATOR must be the node operator\'s address')
  const attestKeyFile = env.HOPS_ATTEST_KEY_FILE || (env.CREDENTIALS_DIRECTORY ? join(env.CREDENTIALS_DIRECTORY, 'hops-attest.key') : '')
  if (options.attestKey !== false && !attestKeyFile.startsWith('/')) throw new HopsConfigError('HOPS_ATTEST_KEY_FILE must be an absolute path (or the hops-attest.key credential)')
  const attestVk = env.HOPS_ATTEST_VK || undefined
  if (attestVk !== undefined && !/^[0-9a-f]{64}$/.test(attestVk)) throw new HopsConfigError('Invalid HOPS_ATTEST_VK')
  const roles = (env.HOPS_ROLES || 'relay,attest,watch').split(',').map(role => role.trim()).filter(Boolean)
  if (roles.some(role => !(HOPS_ROLES as readonly string[]).includes(role)) || new Set(roles).size !== roles.length) throw new HopsConfigError('Invalid HOPS_ROLES')
  const verifierSetting = env.HOPS_INDEPENDENT_VERIFIER || ''
  let independentVerifier: HopsConfig['independentVerifier']
  if (verifierSetting === 'mock') {
    if (!/local/i.test(chainId)) throw new HopsConfigError('HOPS_INDEPENDENT_VERIFIER=mock runs only on a local chain')
    independentVerifier = { kind: 'mock' }
  } else if (/^command:\//.test(verifierSetting)) {
    independentVerifier = { kind: 'command', path: verifierSetting.slice('command:'.length) }
  } else {
    throw new HopsConfigError('HOPS_INDEPENDENT_VERIFIER must name the independent verifier (command:/path/to/binary, or mock on a local chain)')
  }
  const aggregatorSetting = env.HOPS_AGGREGATOR || ''
  if (aggregatorSetting && !/^command:\//.test(aggregatorSetting)) throw new HopsConfigError('HOPS_AGGREGATOR must be command:/path/to/agg')
  if (aggregatorSetting && !roles.includes('aggregate')) throw new HopsConfigError('HOPS_AGGREGATOR needs the aggregate role')
  const aggregatorSetDigest = env.HOPS_AGGREGATOR_SET_DIGEST || undefined
  if (aggregatorSetDigest !== undefined && !/^[0-9a-f]{64}$/.test(aggregatorSetDigest)) throw new HopsConfigError('Invalid HOPS_AGGREGATOR_SET_DIGEST')
  if (aggregatorSetDigest !== undefined && !aggregatorSetting) throw new HopsConfigError('HOPS_AGGREGATOR_SET_DIGEST needs HOPS_AGGREGATOR')
  const stateDir = env.HOPS_STATE_DIR || '/var/lib/redacted-node/hops'
  if (!stateDir.startsWith('/')) throw new HopsConfigError('Invalid HOPS_STATE_DIR')
  const torSocks = env.HOPS_TOR_SOCKS ? parseTorSocks(env.HOPS_TOR_SOCKS) : undefined
  if (env.HOPS_TOR_SOCKS && !torSocks) throw new HopsConfigError('HOPS_TOR_SOCKS must be host:port (a Tor SOCKS port, 127.0.0.1:9050 say)')
  const peersAllowLoopbackHttp = flag(env, 'HOPS_PEERS_ALLOW_LOOPBACK_HTTP')
  const peers = (env.HOPS_PEERS || '').split(',').map(item => item.trim()).filter(Boolean).map(item => url(item, 'HOPS_PEERS', peersAllowLoopbackHttp, 'peer', torSocks))
  const endpoint = env.HOPS_ENDPOINT ? url(env.HOPS_ENDPOINT, 'HOPS_ENDPOINT', flag(env, 'HOPS_ENDPOINT_ALLOW_LOOPBACK_HTTP'), 'served') : undefined
  const ownFundsRpc = env.HOPS_OWN_FUNDS_RPC ? url(env.HOPS_OWN_FUNDS_RPC, 'HOPS_OWN_FUNDS_RPC', flag(env, 'HOPS_OWN_FUNDS_RPC_ALLOW_LOOPBACK_HTTP')) : undefined
  const ownFundsIndex = env.HOPS_OWN_FUNDS_INDEX === undefined || env.HOPS_OWN_FUNDS_INDEX === '' ? true : flag(env, 'HOPS_OWN_FUNDS_INDEX')
  // Owner's decision of 2026-12-06: where the own-funds RPC's index holds the rebonds and operator rotations (a block height).
  const ownFundsBondIndexFrom = env.HOPS_OWN_FUNDS_BOND_INDEX_FROM === undefined || env.HOPS_OWN_FUNDS_BOND_INDEX_FROM === ''
    ? undefined : integer(env, 'HOPS_OWN_FUNDS_BOND_INDEX_FROM', 1, 1, Number.MAX_SAFE_INTEGER)
  if (ownFundsBondIndexFrom !== undefined && !ownFundsRpc) throw new HopsConfigError('HOPS_OWN_FUNDS_BOND_INDEX_FROM needs HOPS_OWN_FUNDS_RPC')
  let finCodeChecksums: string[]
  try {
    finCodeChecksums = [...new Set([...DEFAULT_FIN_CODE_CHECKSUMS, ...parseFinCodeChecksums(env.HOPS_FIN_CODE_CHECKSUMS)])]
  } catch (_error) {
    throw new HopsConfigError('Invalid HOPS_FIN_CODE_CHECKSUMS (comma-separated 64-hex-digit code checksums)')
  }
  // FINAL-GAP KI-N3: the archive backfill, with the CLI's trust rule.
  const ownFundsArchiveAllowLoopbackHttp = flag(env, 'HOPS_OWN_FUNDS_ARCHIVE_RPCS_ALLOW_LOOPBACK_HTTP')
  const ownFundsArchives = (env.HOPS_OWN_FUNDS_ARCHIVE_RPCS || '').split(',').map(item => item.trim()).filter(Boolean)
    .map(item => url(item, 'HOPS_OWN_FUNDS_ARCHIVE_RPCS', ownFundsArchiveAllowLoopbackHttp))
  const ownFundsArchiveOwn = flag(env, 'HOPS_OWN_FUNDS_ARCHIVE_OWN')
  if (ownFundsArchives.length > 0) {
    if (!ownFundsRpc || !ownFundsIndex) throw new HopsConfigError('HOPS_OWN_FUNDS_ARCHIVE_RPCS needs HOPS_OWN_FUNDS_RPC and the own-funds index (HOPS_OWN_FUNDS_INDEX)')
    const problem = archiveSetProblem(ownFundsArchives, ownFundsArchiveOwn)
    if (problem === 'twice') throw new HopsConfigError('HOPS_OWN_FUNDS_ARCHIVE_RPCS names an archive twice')
    if (problem === 'one_not_own') throw new HopsConfigError('One archive in HOPS_OWN_FUNDS_ARCHIVE_RPCS is trusted only as your own (HOPS_OWN_FUNDS_ARCHIVE_OWN=true): otherwise name two or more on different hosts, whose answers must agree')
    if (problem === 'own_with_many') throw new HopsConfigError('HOPS_OWN_FUNDS_ARCHIVE_OWN names one archive, your own; two or more in HOPS_OWN_FUNDS_ARCHIVE_RPCS must agree instead')
    if (problem === 'same_host') throw new HopsConfigError('Two archives in HOPS_OWN_FUNDS_ARCHIVE_RPCS are on the same host: name archives on different hosts')
  } else if (ownFundsArchiveOwn) {
    throw new HopsConfigError('HOPS_OWN_FUNDS_ARCHIVE_OWN needs the archive in HOPS_OWN_FUNDS_ARCHIVE_RPCS')
  }
  // KI-9: the heartbeat's other RPCs (broadcast only).
  const heartbeatRpcsAllowLoopbackHttp = flag(env, 'HOPS_HEARTBEAT_RPCS_ALLOW_LOOPBACK_HTTP')
  const heartbeatRpcs = (env.HOPS_HEARTBEAT_RPCS || '').split(',').map(item => item.trim()).filter(Boolean)
    .map(item => url(item, 'HOPS_HEARTBEAT_RPCS', heartbeatRpcsAllowLoopbackHttp))
  if (heartbeatRpcs.length > 8) throw new HopsConfigError('HOPS_HEARTBEAT_RPCS names at most 8 RPCs')
  if (new Set(heartbeatRpcs).size !== heartbeatRpcs.length) throw new HopsConfigError('HOPS_HEARTBEAT_RPCS names an RPC twice')
  if (heartbeatRpcs.includes(rpc.replace(/\/+$/, ''))) throw new HopsConfigError('HOPS_HEARTBEAT_RPCS names REDACTED_RPC, which every heartbeat goes to already')
  const returnKits = flag(env, 'HOPS_RETURN_KITS')
  if (returnKits && !(roles.includes('relay') && roles.includes('attest'))) throw new HopsConfigError('HOPS_RETURN_KITS needs the relay and attest roles')
  if (returnKits && !ownFundsRpc) throw new HopsConfigError('HOPS_RETURN_KITS needs HOPS_OWN_FUNDS_RPC (a return by a kit carries this node\'s screened-return leaf, which needs the funding-source accounting)')
  const drive = flag(env, 'HOPS_DRIVE')
  const driveProver = env.HOPS_DRIVE_PROVER || undefined
  if (driveProver !== undefined && (!driveProver.startsWith('/') || driveProver.includes('\0'))) throw new HopsConfigError('HOPS_DRIVE_PROVER must be the absolute path of the hops-vault binary')
  if (drive && !roles.includes('relay')) throw new HopsConfigError('HOPS_DRIVE needs the relay role (a driver sends each payment as its own relay)')
  if (drive && !driveProver) throw new HopsConfigError('HOPS_DRIVE needs HOPS_DRIVE_PROVER (the absolute path of the hops-vault binary: it reads a driver package and makes its proofs)')
  const driveEscrowFactory = env.HOPS_DRIVE_ESCROW_FACTORY || undefined
  if (driveEscrowFactory !== undefined && !isAccountAddress(driveEscrowFactory, prefix)) throw new HopsConfigError('Invalid HOPS_DRIVE_ESCROW_FACTORY')
  const driveEscrowCodeChecksum = env.HOPS_DRIVE_ESCROW_CODE_CHECKSUM || undefined
  if (driveEscrowCodeChecksum !== undefined && !/^[0-9a-f]{64}$/.test(driveEscrowCodeChecksum)) throw new HopsConfigError('Invalid HOPS_DRIVE_ESCROW_CODE_CHECKSUM')
  if ((driveEscrowFactory === undefined) !== (driveEscrowCodeChecksum === undefined)) {
    throw new HopsConfigError('HOPS_DRIVE_ESCROW_FACTORY and HOPS_DRIVE_ESCROW_CODE_CHECKSUM are set together (the factory this node creates escrows at, and the escrow code it takes)')
  }
  const driveRuntimeDir = env.HOPS_DRIVE_RUNTIME_DIR || `${stateDir}/drive/run`
  if (!driveRuntimeDir.startsWith('/') || driveRuntimeDir.includes('\0')) throw new HopsConfigError('HOPS_DRIVE_RUNTIME_DIR must be an absolute path')
  const driveLocalnetFast = flag(env, 'HOPS_DRIVE_LOCALNET_FAST')
  if (driveLocalnetFast && !/local/i.test(chainId)) throw new HopsConfigError('HOPS_DRIVE_LOCALNET_FAST is for a local chain only')
  const relayScreenExtraList = env.HOPS_RELAY_SCREEN_EXTRA_LIST || undefined
  if (relayScreenExtraList !== undefined && (!relayScreenExtraList.startsWith('/') || relayScreenExtraList.includes('\0'))) throw new HopsConfigError('HOPS_RELAY_SCREEN_EXTRA_LIST must be an absolute path')
  const ownFundsPolicyOverlay = env.HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY || undefined
  if (ownFundsPolicyOverlay !== undefined && (!ownFundsPolicyOverlay.startsWith('/') || ownFundsPolicyOverlay.includes('\0'))) {
    throw new HopsConfigError('HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY must be an absolute path')
  }
  const reviewedAffiliates = env.REDACTED_SCREENING_REVIEWED_AFFILIATES === undefined
    ? [...DEFAULT_REVIEWED_AFFILIATES]
    : env.REDACTED_SCREENING_REVIEWED_AFFILIATES.split(',').map(item => item.trim()).filter(Boolean)
  // A THORName (THORNode: 1 to 30 of letters, digits and `+ _ -`), with or without its bps (0 to 10,000, no leading zero).
  if (reviewedAffiliates.some(item => !/^[A-Za-z0-9+_-]{1,30}(:(0|[1-9]\d{0,4}))?$/.test(item) || (item.includes(':') && Number(item.split(':')[1]) > 10_000))) {
    throw new HopsConfigError('Invalid REDACTED_SCREENING_REVIEWED_AFFILIATES (a comma list of THORName:bps pairs, or bare THORNames)')
  }
  const listenFd = env.HOPS_LISTEN_FD ? integer(env, 'HOPS_LISTEN_FD', 3, 3, 1_023) : undefined
  const screeningRecordMaxDayBytes = integer(env, 'REDACTED_SCREENING_RECORD_MAX_DAY_BYTES', DEFAULT_RECORD_MAX_DAY_BYTES, 1_048_576, 8 * 1_073_741_824)
  const diskStatusFile = env.HOPS_DISK_STATUS_FILE || undefined
  if (diskStatusFile !== undefined && !/^\/[A-Za-z0-9._/-]+$/.test(diskStatusFile)) throw new HopsConfigError('HOPS_DISK_STATUS_FILE must be an absolute path')
  const blobCreatesPerClientPerDay = integer(env, 'HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY', DEFAULT_BLOB_CREATES_PER_CLIENT_PER_DAY, 1, 10_000)
  const blobCreatesPerNetworkPerDay = integer(env, 'HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY', Math.max(DEFAULT_BLOB_CREATES_PER_NETWORK_PER_DAY, blobCreatesPerClientPerDay), 1, 10_000)
  if (blobCreatesPerNetworkPerDay < blobCreatesPerClientPerDay) throw new HopsConfigError('HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY must be at least HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY')
  const sponsorship: SponsorshipPolicy = {
    maxSponsoredFee: amount(env, 'HOPS_SPONSOR_MAX_FEE', DEFAULT_SPONSORSHIP.maxSponsoredFee),
    dailyBudget: amount(env, 'HOPS_SPONSOR_DAILY_BUDGET', DEFAULT_SPONSORSHIP.dailyBudget),
    perDay: integer(env, 'HOPS_SPONSOR_PER_DAY', DEFAULT_SPONSORSHIP.perDay, 1, 10_000),
    perClientPerDay: integer(env, 'HOPS_SPONSOR_PER_CLIENT_PER_DAY', DEFAULT_SPONSORSHIP.perClientPerDay, 1, 10_000),
    perNetworkPerDay: integer(env, 'HOPS_SPONSOR_PER_NETWORK_PER_DAY', DEFAULT_SPONSORSHIP.perNetworkPerDay, 1, 10_000),
    createPerClientPerDay: integer(env, 'HOPS_SPONSOR_CREATE_PER_CLIENT_PER_DAY', DEFAULT_SPONSORSHIP.createPerClientPerDay, 1, 10_000),
    createPerNetworkPerDay: integer(env, 'HOPS_SPONSOR_CREATE_PER_NETWORK_PER_DAY', DEFAULT_SPONSORSHIP.createPerNetworkPerDay, 1, 10_000),
    balanceFloor: amount(env, 'HOPS_RELAYER_BALANCE_FLOOR', DEFAULT_SPONSORSHIP.balanceFloor),
    feelessPerClientPerDay: integer(env, 'HOPS_FEELESS_PER_CLIENT_PER_DAY', DEFAULT_SPONSORSHIP.feelessPerClientPerDay, 1, 10_000),
    feelessPerDay: integer(env, 'HOPS_FEELESS_PER_DAY', DEFAULT_SPONSORSHIP.feelessPerDay, 1, 10_000),
  }
  if (sponsorship.dailyBudget < sponsorship.maxSponsoredFee) throw new HopsConfigError('HOPS_SPONSOR_DAILY_BUDGET must cover at least one creation at HOPS_SPONSOR_MAX_FEE')
  if (sponsorship.perNetworkPerDay < sponsorship.perClientPerDay || sponsorship.createPerNetworkPerDay < sponsorship.createPerClientPerDay) {
    throw new HopsConfigError('HOPS_SPONSOR_PER_NETWORK_PER_DAY must be at least the per-client allowance')
  }
  const openingsFromHeight = env.HOPS_OPENINGS_FROM_HEIGHT ? integer(env, 'HOPS_OPENINGS_FROM_HEIGHT', 1, 1, 9_007_199_254_740_991) : undefined
  if (openingsFromHeight !== undefined && !roles.includes('watch')) throw new HopsConfigError('HOPS_OPENINGS_FROM_HEIGHT needs the watch role')
  const checksumList = (name: string): string[] => {
    const items = (env[name] || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean)
    if (items.some(item => !/^[0-9a-f]{64}$/.test(item))) throw new HopsConfigError(`Invalid ${name} (a comma list of 64 hex characters)`)
    return items
  }
  const zeroAmountAccountChecksums = [...new Set([...DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS, ...checksumList('HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS')])]
  const partnerReceipts = env.HOPS_PARTNER_RECEIPTS === undefined || env.HOPS_PARTNER_RECEIPTS === '' ? true : flag(env, 'HOPS_PARTNER_RECEIPTS')
  const ownReturnAdmit = env.HOPS_OWN_RETURN_ADMIT === undefined || env.HOPS_OWN_RETURN_ADMIT === '' ? true : flag(env, 'HOPS_OWN_RETURN_ADMIT')
  const proxyChecksums: ProxyChecksums = {
    release: [...new Set([...DEFAULT_PROXY_CHECKSUMS.release, ...checksumList('HOPS_PROXY_RELEASE_CHECKSUMS')])],
    rescue: [...new Set([...DEFAULT_PROXY_CHECKSUMS.rescue, ...checksumList('HOPS_PROXY_RESCUE_CHECKSUMS')])],
  }
  if (proxyChecksums.release.some(item => proxyChecksums.rescue.includes(item))) {
    throw new HopsConfigError('HOPS_PROXY_RELEASE_CHECKSUMS and HOPS_PROXY_RESCUE_CHECKSUMS name the same checksum (a build is one or the other)')
  }
  const watchtowerFile = env.HOPS_WATCHTOWER_FILE || undefined
  if (watchtowerFile !== undefined && (!watchtowerFile.startsWith('/') || !roles.includes('watchtower'))) {
    throw new HopsConfigError('HOPS_WATCHTOWER_FILE needs an absolute path and the watchtower role')
  }
  return {
    corsOrigin: corsOriginOf(env.CORS_ORIGIN),
    rpc, proxy: proxy as string, chainId, prefix, operator: operator as string, attestKeyFile, ...(attestVk ? { attestVk } : {}),
    gasPrice: env.REDACTED_RELAYER_GAS_PRICE || '0rune', roles: roles as HopsRole[], independentVerifier,
    ...(aggregatorSetting ? { aggregatorPath: aggregatorSetting.slice('command:'.length) } : {}), ...(aggregatorSetDigest ? { aggregatorSetDigest } : {}), stateDir, ...(endpoint ? { endpoint } : {}),
    peers, peersAllowLoopbackHttp, ...(torSocks ? { torSocks } : {}),
    heartbeatBlocks: integer(env, 'HOPS_HEARTBEAT_BLOCKS', 600, 100, 14_400),
    attestationValidityBlocks: integer(env, 'HOPS_ATTESTATION_VALIDITY_BLOCKS', 300, 10, 590),
    depositAttestationValidityBlocks: integer(env, 'HOPS_DEPOSIT_ATTESTATION_VALIDITY_BLOCKS', 30, 10, 590),
    screenedAttestationValidityBlocks: integer(env, 'HOPS_SCREENED_ATTESTATION_VALIDITY_BLOCKS', 30, 10, 590),
    // E-75: up to the proxy's MAX_EXPIRY_DELTA (3,600 blocks, about 6 h); held messages are kept on disk (<HOPS_STATE_DIR>/holds).
    maxHoldBlocks: integer(env, 'HOPS_MAX_HOLD_BLOCKS', DEFAULT_MAX_HOLD_BLOCKS, 0, DEFAULT_MAX_HOLD_BLOCKS),
    holdMaxEntries: integer(env, 'HOPS_HOLD_MAX_ENTRIES', DEFAULT_HOLD_MAX_ENTRIES, 1, 100_000),
    holdMaxBytes: integer(env, 'HOPS_HOLD_MAX_MB', DEFAULT_HOLD_MAX_BYTES / (1024 * 1024), 16, 65_536) * 1024 * 1024,
    holdPerClient: integer(env, 'HOPS_HOLD_PER_CLIENT', DEFAULT_HOLD_PER_CLIENT, 1, 10_000),
    screeningRecordMaxDayBytes,
    screeningRecordMaxTotalBytes: integer(env, 'REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES', Math.max(DEFAULT_RECORD_MAX_TOTAL_BYTES, 2 * screeningRecordMaxDayBytes), 2 * screeningRecordMaxDayBytes, 1_099_511_627_776),
    batchWindowBlocks: integer(env, 'HOPS_BATCH_WINDOW_BLOCKS', 60, 1, 600),
    apiPerClientPerMinute: integer(env, 'HOPS_API_PER_CLIENT_PER_MINUTE', DEFAULT_PER_CLIENT_PER_MINUTE, 30, 100_000),
    apiGlobalPerMinute: integer(env, 'HOPS_API_GLOBAL_PER_MINUTE', DEFAULT_GLOBAL_PER_MINUTE, 600, 1_000_000),
    blobReadsPerClientPerMinute: integer(env, 'HOPS_BLOB_READS_PER_CLIENT_PER_MINUTE', DEFAULT_BLOB_READS_PER_CLIENT_PER_MINUTE, 5, 1_000),
    blobReadsPerIdPerHour: integer(env, 'HOPS_BLOB_READS_PER_ID_PER_HOUR', DEFAULT_BLOB_READS_PER_ID_PER_HOUR, 10, 10_000),
    blobWritesPerClientPerMinute: integer(env, 'HOPS_BLOB_WRITES_PER_CLIENT_PER_MINUTE', DEFAULT_BLOB_WRITES_PER_CLIENT_PER_MINUTE, 1, 1_000),
    blobCreatesPerClientPerDay,
    blobCreatesPerNetworkPerDay,
    blobMaxBytes: integer(env, 'HOPS_BLOB_MAX_MB', DEFAULT_BLOB_MAX_BYTES / (1024 * 1024), 16, 1_048_576) * 1024 * 1024,
    blobMaxEntries: integer(env, 'HOPS_BLOB_MAX_ENTRIES', DEFAULT_BLOB_MAX_ENTRIES, 1_000, 10_000_000),
    ...(watchtowerFile ? { watchtowerFile } : {}),
    ...(ownFundsRpc ? { ownFundsRpc } : {}),
    finCodeChecksums,
    ...(ownFundsPolicyOverlay ? { ownFundsPolicyOverlay } : {}),
    ...(relayScreenExtraList ? { relayScreenExtraList } : {}),
    reviewedAffiliates,
    zeroAmountAccountChecksums,
    partnerReceipts,
    ownReturnAdmit,
    proxyChecksums,
    sponsorship,
    ownFundsIndex,
    // At least an hour (600 blocks), at most seven days: the window of the box (129,600 blocks, nine days) must still hold the block after
    // every checkpoint after an outage of the node.
    ownFundsFollowBlocks: integer(env, 'HOPS_OWN_FUNDS_FOLLOW_BLOCKS', 14_400, 600, 100_800),
    ...(ownFundsBondIndexFrom !== undefined ? { ownFundsBondIndexFrom } : {}),
    ownFundsArchives,
    ownFundsArchiveOwn,
    heartbeatRpcs,
    returnKits,
    returnKitsMax: integer(env, 'HOPS_RETURN_KITS_MAX', DEFAULT_MAX_RETURN_KITS, 1, 100_000),
    returnKitsPerDay: integer(env, 'HOPS_RETURN_KITS_PER_DAY', DEFAULT_RETURN_KITS_PER_DAY, 1, 1_000_000),
    // An IPv6 /48 gets four times a client's allowance, and the allowance tables take at most 10,000.
    returnKitsPerClientPerDay: integer(env, 'HOPS_RETURN_KITS_PER_CLIENT_PER_DAY', DEFAULT_RETURN_KITS_PER_CLIENT_PER_DAY, 1, 2_500),
    // An order lives at most 403,200 blocks (28 days); a swap that is not paid within days is not coming.
    returnKitsLifetimeDays: integer(env, 'HOPS_RETURN_KITS_LIFETIME_DAYS', 3, 1, 28),
    drive,
    ...(driveProver ? { driveProver } : {}),
    ...(driveEscrowFactory && driveEscrowCodeChecksum ? { driveEscrowFactory, driveEscrowCodeChecksum } : {}),
    driveMax: integer(env, 'HOPS_DRIVE_MAX', DEFAULT_MAX_DRIVE_PACKAGES, 1, 10_000),
    drivePerDay: integer(env, 'HOPS_DRIVE_PER_DAY', DEFAULT_DRIVE_PACKAGES_PER_DAY, 1, 1_000_000),
    drivePerClientPerDay: integer(env, 'HOPS_DRIVE_PER_CLIENT_PER_DAY', DEFAULT_DRIVE_PER_CLIENT_PER_DAY, 1, 2_500),
    driveRuntimeDir,
    driveProofTimeoutMs: integer(env, 'HOPS_DRIVE_PROOF_TIMEOUT_MS', 120_000, 5_000, 3_600_000),
    driveSnapshotMaxRecords: integer(env, 'HOPS_DRIVE_SNAPSHOT_MAX_RECORDS', DEFAULT_SNAPSHOT_MAX_RECORDS, 1_000, 100_000_000),
    driveLocalnetFast,
    listenHost: env.LISTEN_HOST || '127.0.0.1',
    listenPort: integer(env, 'PORT', 43_100, 0, 65_535),
    ...(listenFd !== undefined ? { listenFd } : {}),
    ...(diskStatusFile ? { diskStatusFile } : {}),
    monitorMs: integer(env, 'HOPS_MONITOR_MS', 15_000, 1_000, 600_000),
    jobMs: integer(env, 'HOPS_JOB_MS', 30_000, 1_000, 600_000),
    cranks: env.HOPS_CRANKS === undefined || env.HOPS_CRANKS === '' ? true : flag(env, 'HOPS_CRANKS'),
    ...(openingsFromHeight !== undefined ? { openingsFromHeight } : {}),
  }
}
