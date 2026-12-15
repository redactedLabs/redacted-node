import { isAccountAddress } from './node/contract'
import { DEFAULT_ACTIVITY_ALERT_BLOCKS, DEFAULT_HEARTBEAT_BLOCKS, MAX_HEARTBEAT_BLOCKS } from './node/heartbeat'
import { NODE_MAX_ATTESTATION_VALIDITY_BLOCKS } from './node/attestation'
import {
  DEFAULT_FRESH_TTL_MS, DEFAULT_RECENT_TTL_MS, DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS, DEFAULT_SNAPSHOT_MAX_AGE_MS,
  MAX_SNAPSHOT_DEGRADED_AGE_MS, THORCHAIN_CHAINS,
} from './screening/screener'
import { DEFAULT_OZONE_TIMEOUT_MS, parseOzoneUrl } from './screening/ozone'
import { DEFAULT_RECORD_MAX_DAY_BYTES, DEFAULT_RECORD_MAX_TOTAL_BYTES } from './screening/log'
import { parsePublicKey } from './screening/ozone-client'
import { parseMidgardUrl } from './screening/fundingSources'
import { DEFAULT_FIN_CODE_CHECKSUMS, parseFinCodeChecksums } from './screening/thornodePrices'
import { USER_PRICED_SETTING, UserPricedContracts, UserPricedContractsError, userPricedContractsFrom } from './screening/userPriced'
import { V2RelayAction } from './relayPolicy'
import { allowLoopbackHttp, isLoopbackHost, isThisHostOrPrivate, normalizedHost, parseProducerUrl, ProducerUrl } from './endpoints'
import {
  IndexMode, LIGHT_INDEX_SETTINGS, LIGHT_OWN_FUNDS_RPC_SETTINGS, LIGHT_OWN_FUNDS_SETTING, LIGHT_RPC_OWN_SETTING, LIGHT_SECOND_RPC_SETTING,
  OWN_FUNDS_SHADOW_MIDGARD_SETTING, OWN_INDEX_SETTINGS, OwnFundsRpc, parseIndexMode, PROVIDER_SETTINGS, PROVIDERS_OWN_FUNDS_SETTING,
} from './indexMode'
import { GasPrice } from '@cosmjs/stargate'
import { isZeroRunePrice, K_MODE_GAS_PRICE_REFUSAL } from './relayer'

/**
 * K mode: everything node-related (screening, attestations, the node gate,
 * heartbeats, the node routes) is switched on by `REDACTED_NODE_MODE=k` and by
 * nothing else. Without it the service runs exactly as before; with it,
 * every setting below is checked before anything starts. Credentials (the
 * attestation key, the Ozone API key) arrive only as environment values set
 * by the bootstrap from systemd credentials, never from runtime.json.
 */
export type V2NodeConfig = {
  operator: string
  attestationKeyHex: string
  attestationValidityBlocks: number
  attestationRequestsPerMinute: number
  attestationGlobalRequestsPerMinute: number
  /** GET /shieldable per client and in total (each reads a sub-wallet's history). */
  shieldableRequestsPerMinute: number
  shieldableGlobalRequestsPerMinute: number
  /** GET /shieldable readings one client may have in flight (until each ends). */
  shieldableMaxPendingPerClient: number
  checkIntervalMs: number
  stateGraceMs: number
  heartbeatBlocks: number
  heartbeatCheckMs: number
  activityAlertBlocks: number
  /** D10: send `admit_deposits` when the oldest pending entry is due (REDACTED_NODE_ADMISSION_CRANK, default on). */
  admissionCrank: boolean
  /** How often the admission queue is looked at (REDACTED_NODE_ADMISSION_CHECK_MS). */
  admissionCheckMs: number
  /**
   * D10/D10b: who sends the automatic reject votes on flagged pending entries
   * (REDACTED_NODE_REJECT_VOTE_SENDER): `relayer` (default) a linked relayer account
   * of the active node, the node's own server keys; `operator` the operator key
   * (REDACTED_NODE_OPERATOR_KEY, loaded only then; launch kit N1 keeps it off the
   * relay host); `off` flags are screened and recorded, never voted on.
   */
  rejectVoteSender: 'relayer' | 'operator' | 'off'
  /** How often the pending queue is looked at (REDACTED_NODE_REJECT_CHECK_MS). */
  rejectCheckMs: number
  /** A waiting entry is screened again at most this often (REDACTED_NODE_REJECT_RESCREEN_MS). */
  rejectRescreenMs: number
  /** Only with the `operator` sender: the operator's key (a systemd credential in the release). */
  operatorKeyHex?: string
  /** release.json sourceCommit, published on GET /node. */
  release?: string
  /**
   * REDACTED_NODE_INDEX (indexMode.ts): where the history behind shields and deposits comes from. `own`: the operator's own tracing RPC and
   * Midgard (`screening.txSearchRpc`, `screening.midgardUrl`); `providers`: two independent third-party sources that must agree (`providers`,
   * each a tracing RPC and a Midgard, on different hosts) and `ownFunds`, whether they also back own-funds attestations
   * (REDACTED_PROVIDERS_OWN_FUNDS); `none`: no Midgard and no provider (a light node). `shields: 'senders'`: a light node with a tracing
   * RPC (`screening.txSearchRpc`), which screens a shield by its senders (screening/shieldSenders.ts); its `ownFunds` is on where
   * `ownFundsRpc` names a basis it can trust the tracing RPC on (indexMode.ts: `own`, or `agreeing` with `screening.txSearchRpc2`) and
   * REDACTED_LIGHT_OWN_FUNDS is not `false`: own funds priced by THORNode's pool depths (screening/thornodePrices.ts).
   * `ownFundsNoBasis`: such a node whose own funds are off only for want of that basis (the start line says how to give one).
   */
  index: {
    mode: IndexMode
    providers: Array<{ rpc: string; midgard: string }>
    ownFunds: boolean
    shields?: 'senders'
    ownFundsRpc?: OwnFundsRpc
    ownFundsNoBasis?: true
  }
  /** SHA-256 of the reviewed proxy build the node software was checked against (R14); the service refuses another. */
  proxyCodeChecksum?: string
  screening: {
    stateDir: string
    /** The screening record's bounds (log.ts): one UTC day's file, and every day file together, in bytes. */
    recordMaxDayBytes: number
    recordMaxTotalBytes: number
    /** Ozone's online API; empty disables it (then a verified snapshot is required). */
    ozoneUrl?: string
    /** REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP and REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP. */
    ozoneAllowLoopbackHttp: boolean
    midgardAllowLoopbackHttp: boolean
    /** Producer settings that use plain http to this host (endpoints.ts), for the startup warning. */
    loopbackHttp: string[]
    /** Ozone's snapshot manifest URLs (the first, then mirrors), with the pinned keys that sign them. */
    snapshotUrls: string[]
    snapshotSigners: string[]
    snapshotRefreshMs: number
    /** Ask Ozone online even when the local snapshot is fresh (sends every screened address to Ozone). */
    ozoneSecondOpinion: boolean
    ozoneTimeoutMs: number
    ozoneApiKey?: string
    ozoneAuthHeader?: string
    /** Ozone's pinned response keys: online answers must carry its signed attestation. */
    ozoneResponseSigners: string[]
    strict: boolean
    snapshotMaxAgeMs: number
    snapshotDegradedMaxAgeMs: number
    freshTtlMs: number
    recentTtlMs: number
    chains: string[]
    reviewedAffiliates: string[]
    /**
     * The CometBFT RPC with `tx_search`, `block_search` and `block_results` for funding sources: the operator's own (`own`: required; never
     * REDACTED_RPC by default), or, on a light node (`none`, optional), any https host (or plain http to this host with its permission), whose
     * history a shield's senders are read on (screening/shieldSenders.ts).
     */
    txSearchRpc?: string
    /**
     * REDACTED_SCREENING_TX_SEARCH_RPC_2 (a light node whose own funds are `agreeing`): a second tracing RPC on another host, which every
     * own-funds reading (the funding reading and THORNode's pool depths) goes through together with the first.
     */
    txSearchRpc2?: string
    /** REDACTED_SCREENING_OPERATOR_HOSTS: hosts the operator runs (its own tracing RPC and Midgard, when not on this host). */
    operatorHosts: string[]
    /** Midgard, for what THORChain paid a sub-wallet outside transactions (`own`). */
    midgardUrl?: string
    midgardMaxLagBlocks: number
    /**
     * Transactions per query (credits, debits) one reading reads of one sub-wallet; a longer history is read
     * over several readings (503 `reading_in_progress` meanwhile), never refused for its length.
     */
    fundingMaxTransactions: number
    /** Credits whose sources are screened, per denomination of one shield, the largest first (holdBack.ts). */
    fundingMaxSources: number
    /** Sub-wallets traced for one shield, the shielded one included. */
    fundingMaxSubwallets: number
    /** Accountings (funding-source readings) in flight at once, shields and GET /shieldable together. */
    fundingMaxReadings: number
    /**
     * REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL (screening/ownFundsShadow.ts): a light node that attests own funds without a price compares
     * each reading with this Midgard's (pool prices, running swaps) and counts the differences; it changes no answer.
     */
    ownFundsShadowMidgardUrl?: string
    /**
     * The contracts where users choose the price (userPriced.ts): the list that ships with the release, or the operator's own file
     * (REDACTED_USER_PRICED_CONTRACTS_FILE) in its place. Their payouts keep the market-value cap where the guard above is on.
     */
    userPriced: UserPricedContracts
    /**
     * FINAL-GAP KI-N1: Rujira FIN's code checksums (thornodePrices.ts createFinMarkets): mainnet's built in, `REDACTED_SCREENING_FIN_CODE_CHECKSUMS`
     * adds (comma-separated). Own-funds prices of tokens with no THORChain pool come from FIN's books, on a light node as on a Midgard one.
     */
    finCodeChecksums: string[]
    /**
     * REDACTED_RETURN_TO_SANCTIONED_SENDER (default off): value goes back to its recorded Layer-1 sender (G6, returnToSender.ts) also where a
     * sanctions source (OFAC, EU, UK, the sanctions oracles) lists that sender. An operator may not be allowed to send to a sanctioned party.
     */
    returnToSanctionedSender: boolean
    /**
     * REDACTED_EXITS_REQUIRE_FRESH_SCREENING (default off): a withdrawal and the other exits wait for a fresh screening basis like every relay,
     * and are refused (503) while the snapshot is stale or missing, or strict screening applies. Off, no age of the basis blocks an exit: it is
     * screened on the last verified snapshot however old it is (screener.ts rule 8), the public promise that withdrawals are always open.
     */
    exitsRequireFreshScreening: boolean
    /**
     * Blocks with a sub-wallet's own events one reading reads per query (then it continues in the next), and
     * Midgard actions one reading examines (beyond them what Midgard could not check is held back).
     */
    fundingMaxActions: number
    /** Unattributable credits ignored as dust (holdBack.ts `DustPolicy`), in base units and blocks. */
    dustMaxCredit: bigint
    dustMaxPerWindow: bigint
    dustWindowBlocks: number
  }
}

/** Relay actions a node must sponsor: free actions may not be refused for lack of a fee (duty 3). */
export const NODE_SPONSORED_ACTIONS: V2RelayAction[] = [
  'withdraw', 'transfer_to_subwallet', 'merge_reserve_notes', 'create_subwallet', 'call_subwallet', 'shield_from_subwallet',
]

const integer = (env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: number, maximum: number): number => {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${name}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${name}`)
  return value
}

const flag = (env: NodeJS.ProcessEnv, name: string): boolean => {
  const raw = env[name]
  if (raw === undefined || raw === '' || raw === 'false') return false
  if (raw === 'true') return true
  throw new Error(`Invalid ${name}`)
}

/** A switch that is off unless it says `1` or `true` (`0` and `false` say off). */
const optIn = (env: NodeJS.ProcessEnv, name: string): boolean => {
  const raw = env[name]
  if (raw === undefined || raw === '' || raw === '0' || raw === 'false') return false
  if (raw === '1' || raw === 'true') return true
  throw new Error(`Invalid ${name}`)
}

/** A switch that is on unless it says `false`. */
const flagOn = (env: NodeJS.ProcessEnv, name: string): boolean => {
  const raw = env[name]
  if (raw === undefined || raw === '' || raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`Invalid ${name}`)
}

const list = (env: NodeJS.ProcessEnv, name: string, fallback: string[], item: RegExp): string[] => {
  const raw = env[name]
  if (raw === undefined) return fallback
  const values = raw.split(',').map(value => value.trim()).filter(Boolean)
  if (values.length > 64 || values.some(value => !item.test(value)) || new Set(values).size !== values.length) {
    throw new Error(`Invalid ${name}`)
  }
  return values
}

/**
 * Ozone snapshot manifest URLs, comma-separated (mirrors after the first):
 * https, a local file, or http to this host with
 * REDACTED_SCREENING_SNAPSHOT_URL_ALLOW_LOOPBACK_HTTP=true (endpoints.ts).
 */
export const parseSnapshotUrls = (value: string | undefined, allowLoopback = false): string[] => {
  const urls = (value ?? '').split(',').map(item => item.trim()).filter(Boolean)
  if (urls.length > 8 || new Set(urls).size !== urls.length) throw new Error('Invalid REDACTED_SCREENING_SNAPSHOT_URL')
  for (const item of urls) parseProducerUrl(item, 'REDACTED_SCREENING_SNAPSHOT_URL', { allowLoopbackHttp: allowLoopback, schemes: ['file:'], allowQuery: true })
  return urls
}

export const parseV2NodeMode = (env: NodeJS.ProcessEnv): 'off' | 'k' => {
  const mode = env.REDACTED_NODE_MODE
  if (mode === undefined || mode === '' || mode === 'off') return 'off'
  if (mode === 'k') return 'k'
  throw new Error('Invalid REDACTED_NODE_MODE')
}

/** A setting that belongs to another index mode is refused, never silently ignored (fixed text: the names, never a value). */
const refuseSettings = (env: NodeJS.ProcessEnv, mode: IndexMode, names: readonly string[]): void => {
  const given = names.filter(name => env[name] !== undefined && env[name] !== '')
  if (given.length === 0) return
  const list = given.join(', ')
  const remove = given.length === 1 ? 'it' : 'them'
  if (mode === 'none') {
    throw new Error(`K mode: REDACTED_NODE_INDEX=none is a light node and uses no Midgard and no provider (its one index is an optional tracing RPC, REDACTED_SCREENING_TX_SEARCH_RPC); remove ${list}`)
  }
  throw new Error(mode === 'own'
    ? `K mode: ${list} ${given.length === 1 ? 'is a setting' : 'are settings'} of REDACTED_NODE_INDEX=providers; remove ${remove} or change REDACTED_NODE_INDEX`
    : `K mode: ${list} ${given.length === 1 ? 'names a host' : 'name hosts'} of your own, which only REDACTED_NODE_INDEX=own uses; remove ${remove} or change REDACTED_NODE_INDEX`)
}

/**
 * The two providers of `REDACTED_NODE_INDEX=providers`: each a tracing RPC and a Midgard, https only and never this host (they are third
 * parties), the two on different hosts so that one of them cannot be both. Nothing is asked here (the first reading connects); the node
 * acts only on what both answer alike.
 */
const parseProviders = (env: NodeJS.ProcessEnv): Array<{ rpc: string; midgard: string }> => {
  const url = (name: string): URL => {
    const value = env[name]
    if (value === undefined || value === '') throw new Error(`K mode: REDACTED_NODE_INDEX=providers needs ${name} (a provider's tracing RPC and Midgard, two providers)`)
    let parsed: URL
    try {
      parsed = parseProducerUrl(value, name).url
    } catch (_error) {
      throw new Error(`K mode: Invalid ${name}: give a provider's https URL`)
    }
    if (parsed.protocol !== 'https:' || isThisHostOrPrivate(parsed.hostname)) {
      throw new Error(`K mode: ${name} must be a third party's https URL, never this host`)
    }
    return parsed
  }
  const parsed = PROVIDER_SETTINGS.map(item => ({ rpc: url(item.rpc), midgard: url(item.midgard), names: item }))
  const hostsOf = (provider: typeof parsed[number]) => new Set([normalizedHost(provider.rpc.hostname), normalizedHost(provider.midgard.hostname)])
  const [first, second] = parsed.map(hostsOf)
  if ([...first].some(host => second.has(host))) {
    throw new Error('K mode: the two providers must run on different hosts: no host may serve both (REDACTED_PROVIDER_1_* and REDACTED_PROVIDER_2_*)')
  }
  return parsed.map(provider => ({ rpc: provider.rpc.toString(), midgard: provider.midgard.toString().replace(/\/+$/, '') }))
}

export const parseV2NodeConfig = (env: NodeJS.ProcessEnv): V2NodeConfig | undefined => {
  if (parseV2NodeMode(env) === 'off') return undefined
  const prefix = env.PREFIX || 'thor'
  const operator = env.REDACTED_NODE_OPERATOR
  if (!isAccountAddress(operator, prefix)) throw new Error('REDACTED_NODE_OPERATOR must be the node operator address')
  // Every free relay action is sponsored (duty 3), so a node signs only zero-fee transactions,
  // however it is started: the release bootstrap is not the only way in (audit).
  let zeroGas = false
  try { zeroGas = isZeroRunePrice(GasPrice.fromString(env.REDACTED_RELAYER_GAS_PRICE ?? '')) } catch (_error) { zeroGas = false }
  if (!zeroGas) throw new Error(K_MODE_GAS_PRICE_REFUSAL)
  const attestationKeyHex = env.REDACTED_NODE_ATTESTATION_KEY
  if (!attestationKeyHex || !/^[0-9a-f]{64}$/.test(attestationKeyHex)) {
    throw new Error('K mode needs the node attestation key credential')
  }
  const heartbeatBlocks = integer(env, 'REDACTED_NODE_HEARTBEAT_BLOCKS', DEFAULT_HEARTBEAT_BLOCKS, 100, MAX_HEARTBEAT_BLOCKS)
  const checkIntervalMs = integer(env, 'REDACTED_NODE_CHECK_INTERVAL_MS', 15_000, 1_000, 600_000)
  // Seven days is the hard maximum for any use of a snapshot (fresh or degraded).
  const snapshotMaxAgeMs = integer(env, 'REDACTED_SCREENING_SNAPSHOT_MAX_AGE_MS', DEFAULT_SNAPSHOT_MAX_AGE_MS, 60_000, MAX_SNAPSHOT_DEGRADED_AGE_MS)
  const freshTtlMs = integer(env, 'REDACTED_SCREENING_FRESH_TTL_MS', DEFAULT_FRESH_TTL_MS, 0, 3_600_000)
  const stateDir = env.REDACTED_SCREENING_STATE_DIR || '/var/lib/redacted-node/screening'
  if (!stateDir.startsWith('/')) throw new Error('Invalid REDACTED_SCREENING_STATE_DIR')
  // The screening record is bounded (it shares the state file system with the sponsor journal).
  const recordMaxDayBytes = integer(env, 'REDACTED_SCREENING_RECORD_MAX_DAY_BYTES', DEFAULT_RECORD_MAX_DAY_BYTES, 1_048_576, 8 * 1_073_741_824)
  const recordMaxTotalBytes = integer(env, 'REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES', Math.max(DEFAULT_RECORD_MAX_TOTAL_BYTES, 2 * recordMaxDayBytes),
    2 * recordMaxDayBytes, 1_099_511_627_776)
  // Producers: https, or plain http to this host only when allowed explicitly (endpoints.ts).
  const ozoneAllowLoopbackHttp = allowLoopbackHttp(env, 'REDACTED_SCREENING_OZONE_URL')
  const ozoneUrl = env.REDACTED_SCREENING_OZONE_URL === '' ? undefined : parseOzoneUrl(env.REDACTED_SCREENING_OZONE_URL, ozoneAllowLoopbackHttp)
  const snapshotUrls = parseSnapshotUrls(env.REDACTED_SCREENING_SNAPSHOT_URL, allowLoopbackHttp(env, 'REDACTED_SCREENING_SNAPSHOT_URL'))
  const snapshotSigners = list(env, 'REDACTED_SCREENING_SNAPSHOT_SIGNERS', [], /^ed25519:[A-Za-z0-9+/]{43}=$/)
  for (const signer of snapshotSigners) {
    try { parsePublicKey(signer) } catch (_error) { throw new Error('Invalid REDACTED_SCREENING_SNAPSHOT_SIGNERS') }
  }
  const ozoneResponseSigners = list(env, 'REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS', [], /^ed25519:[A-Za-z0-9+/]{43}=$/)
  for (const signer of ozoneResponseSigners) {
    try { parsePublicKey(signer) } catch (_error) { throw new Error('Invalid REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS') }
  }
  if (snapshotUrls.length && !snapshotSigners.length) {
    throw new Error('K mode: REDACTED_SCREENING_SNAPSHOT_URL needs REDACTED_SCREENING_SNAPSHOT_SIGNERS (the pinned Ozone snapshot keys)')
  }
  // Asking Ozone online about every address (the snapshot as the backup) needs signed answers.
  if (flag(env, 'REDACTED_SCREENING_OZONE_SECOND_OPINION') && !ozoneResponseSigners.length) {
    throw new Error('K mode: REDACTED_SCREENING_OZONE_SECOND_OPINION needs REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS (signed Ozone answers)')
  }
  // The live API as the primary basis needs one: an empty REDACTED_SCREENING_OZONE_URL turns it off.
  if (flag(env, 'REDACTED_SCREENING_OZONE_SECOND_OPINION') && ozoneUrl === undefined) {
    throw new Error('K mode: REDACTED_SCREENING_OZONE_SECOND_OPINION needs REDACTED_SCREENING_OZONE_URL (Ozone\'s live API)')
  }
  const rejectVoteSender = env.REDACTED_NODE_REJECT_VOTE_SENDER === undefined || env.REDACTED_NODE_REJECT_VOTE_SENDER === ''
    ? 'relayer' : env.REDACTED_NODE_REJECT_VOTE_SENDER
  if (!['relayer', 'operator', 'off'].includes(rejectVoteSender)) throw new Error('Invalid REDACTED_NODE_REJECT_VOTE_SENDER')
  const operatorKeyHex = env.REDACTED_NODE_OPERATOR_KEY || undefined
  if (rejectVoteSender === 'operator' && (!operatorKeyHex || !/^[0-9a-f]{64}$/.test(operatorKeyHex))) {
    throw new Error('K mode: REDACTED_NODE_REJECT_VOTE_SENDER=operator needs the operator key credential')
  }
  // The operator key is never on the relay host unless it sends the votes (launch kit N1).
  if (rejectVoteSender !== 'operator' && operatorKeyHex !== undefined) {
    throw new Error('K mode: the operator key is only loaded with REDACTED_NODE_REJECT_VOTE_SENDER=operator; remove it')
  }
  const proxyCodeChecksum = env.REDACTED_NODE_PROXY_CODE_CHECKSUM ? env.REDACTED_NODE_PROXY_CODE_CHECKSUM.toLowerCase() : undefined
  if (proxyCodeChecksum !== undefined && !/^[0-9a-f]{64}$/.test(proxyCodeChecksum)) throw new Error('Invalid REDACTED_NODE_PROXY_CODE_CHECKSUM')
  const release = env.REDACTED_NODE_RELEASE || undefined
  if (release !== undefined && !/^[0-9a-f]{7,64}$/.test(release)) throw new Error('Invalid REDACTED_NODE_RELEASE')
  // Where the history behind shields and deposits comes from (indexMode.ts). `own` is exactly what the node always did; the other two
  // modes take other settings and refuse the ones that belong to another mode, so that no setting is ever silently ignored.
  const indexMode = parseIndexMode(env)
  if (indexMode !== 'providers') refuseSettings(env, indexMode, [...PROVIDER_SETTINGS.flatMap(item => [item.rpc, item.midgard]), PROVIDERS_OWN_FUNDS_SETTING])
  // A light node may have one index of its own: a tracing RPC, to screen a shield by its senders. The rest of the own index stays refused there.
  if (indexMode !== 'own') {
    refuseSettings(env, indexMode, [...OWN_INDEX_SETTINGS, 'REDACTED_SCREENING_OPERATOR_HOSTS']
      .filter(name => indexMode !== 'none' || !(LIGHT_INDEX_SETTINGS as readonly string[]).includes(name)))
  }
  const given = (name: string) => env[name] !== undefined && env[name] !== ''
  if (indexMode === 'none' && given('REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP') && !given('REDACTED_SCREENING_TX_SEARCH_RPC')) {
    throw new Error('K mode: REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP is a permission of REDACTED_SCREENING_TX_SEARCH_RPC, which this light node does not set; remove it or set the tracing RPC')
  }
  // A light node's own funds (indexMode.ts): its settings belong to a light node with a tracing RPC, and are refused anywhere else, never
  // silently ignored.
  const lightTracing = indexMode === 'none' && given('REDACTED_SCREENING_TX_SEARCH_RPC')
  for (const name of [LIGHT_OWN_FUNDS_SETTING, ...LIGHT_OWN_FUNDS_RPC_SETTINGS]) {
    if (!lightTracing && given(name)) {
      throw new Error(`K mode: ${name} is a setting of a light node with a tracing RPC (REDACTED_NODE_INDEX=none and REDACTED_SCREENING_TX_SEARCH_RPC); remove it`)
    }
  }
  // `own`: the operator's own (required, below). `none`: optional, any https host or plain http to this host with its permission, since
  // a shield screened on it by its senders still waits in the admission window, where other nodes can reject it (screening/shieldSenders.ts).
  const txSearchRpc = indexMode !== 'providers' ? env.REDACTED_SCREENING_TX_SEARCH_RPC || undefined : undefined
  let txSearch: ProducerUrl | undefined
  try {
    txSearch = txSearchRpc === undefined ? undefined : parseProducerUrl(txSearchRpc, 'REDACTED_SCREENING_TX_SEARCH_RPC', {
      allowLoopbackHttp: allowLoopbackHttp(env, 'REDACTED_SCREENING_TX_SEARCH_RPC'),
    })
  } catch (error) {
    // A light node's refusal names the setting in the words of the bootstrap (fixed text, never the value); `own` answers as it always did.
    if (indexMode === 'none' && error instanceof Error) throw new Error(`K mode: ${error.message}`)
    throw error
  }
  // Own funds skip the admission window, so a light node attests them only on a tracing RPC it can trust for them (indexMode.ts OwnFundsRpc):
  // its own (this host or a private network, or a public host the operator declares their own THORNode), or two on different hosts that must
  // agree on every own-funds reading. A third party's RPC alone could forge or hide an event and make foreign value look like the Reserve's
  // funding. Without either basis own funds are off; `true` said without one is refused at start, naming both ways.
  const lightOwnFundsWanted = lightTracing ? flagOn(env, LIGHT_OWN_FUNDS_SETTING) : false
  let txSearch2: ProducerUrl | undefined
  let ownFundsRpc: OwnFundsRpc | undefined
  if (lightTracing) {
    const declared = flag(env, LIGHT_RPC_OWN_SETTING)
    const ownHost = isThisHostOrPrivate(txSearch!.url.hostname)
    // Neither setting applies with own funds off: refused, never silently ignored.
    if (!lightOwnFundsWanted) {
      const basis = LIGHT_OWN_FUNDS_RPC_SETTINGS.find(name => given(name))
      if (basis) throw new Error(`K mode: ${basis} is a basis for own-funds attestations, which ${LIGHT_OWN_FUNDS_SETTING}=false turns off on this node; remove it`)
    }
    if (given(LIGHT_RPC_OWN_SETTING) && ownHost) {
      throw new Error(`K mode: ${LIGHT_RPC_OWN_SETTING} declares a tracing RPC on a public host your own; REDACTED_SCREENING_TX_SEARCH_RPC is on this host or a private network, which is your own already; remove it`)
    }
    const second = LIGHT_SECOND_RPC_SETTING
    if (given(`${second}_ALLOW_LOOPBACK_HTTP`) && !given(second)) {
      throw new Error(`K mode: ${second}_ALLOW_LOOPBACK_HTTP is a permission of ${second}, which this light node does not set; remove it or set the second tracing RPC`)
    }
    if (given(second)) {
      if (ownHost || declared) {
        throw new Error(`K mode: ${second} is a second tracing RPC for a first one that is not your own, and REDACTED_SCREENING_TX_SEARCH_RPC is your own (this host, a private network or ${LIGHT_RPC_OWN_SETTING}=true); remove it`)
      }
      try {
        txSearch2 = parseProducerUrl(env[second], second, { allowLoopbackHttp: allowLoopbackHttp(env, second) })
      } catch (error) {
        throw new Error(`K mode: ${error instanceof Error ? error.message : `Invalid ${second}`}`)
      }
      if (normalizedHost(txSearch2.url.hostname) === normalizedHost(txSearch!.url.hostname)) {
        throw new Error(`K mode: ${second} must be on another host than REDACTED_SCREENING_TX_SEARCH_RPC: two answers of one host are one source`)
      }
    }
    ownFundsRpc = ownHost || declared ? 'own' : txSearch2 ? 'agreeing' : undefined
    if (env[LIGHT_OWN_FUNDS_SETTING] === 'true' && ownFundsRpc === undefined) {
      throw new Error(`K mode: ${LIGHT_OWN_FUNDS_SETTING}=true needs a tracing RPC this light node can trust for own funds: your own (on this host or ` +
        `your private network, or ${LIGHT_RPC_OWN_SETTING}=true for your own THORNode on another server), or a second tracing RPC on another ` +
        `host that must agree with it (${second})`)
    }
  }
  const lightOwnFunds = lightTracing && lightOwnFundsWanted && ownFundsRpc !== undefined
  if (!lightOwnFunds && given(OWN_FUNDS_SHADOW_MIDGARD_SETTING)) {
    throw new Error(`K mode: ${OWN_FUNDS_SHADOW_MIDGARD_SETTING} compares the own funds a light node attests, which this node does not; remove it`)
  }
  let ownFundsShadowMidgardUrl: string | undefined
  try {
    ownFundsShadowMidgardUrl = lightOwnFunds && given(OWN_FUNDS_SHADOW_MIDGARD_SETTING) ? parseMidgardUrl(env[OWN_FUNDS_SHADOW_MIDGARD_SETTING]) : undefined
  } catch (_error) {
    throw new Error(`K mode: Invalid ${OWN_FUNDS_SHADOW_MIDGARD_SETTING}: an https URL of a Midgard`)
  }
  // A light node without own funds traces nothing a list of user-priced contracts could guard: refused, never silently ignored. One that
  // attests own funds keeps the orderbook guard, on the list of the release or the operator's own.
  if (indexMode === 'none' && !lightOwnFunds && env[USER_PRICED_SETTING] !== undefined && env[USER_PRICED_SETTING] !== '') {
    throw new Error(`K mode: REDACTED_NODE_INDEX=none is a light node that traces no funding source and has no use for a list of user-priced contracts; remove ${USER_PRICED_SETTING}`)
  }
  const providers = indexMode === 'providers' ? parseProviders(env) : []
  const providersOwnFunds = indexMode === 'providers' && flag(env, PROVIDERS_OWN_FUNDS_SETTING)
  if (indexMode === 'own' && !env.REDACTED_SCREENING_MIDGARD_URL) throw new Error('K mode needs REDACTED_SCREENING_MIDGARD_URL (Midgard, for the funding sources of a shield)')
  const midgardAllowLoopbackHttp = indexMode === 'own' ? allowLoopbackHttp(env, 'REDACTED_SCREENING_MIDGARD_URL') : false
  const midgardUrl = indexMode === 'own' ? parseMidgardUrl(env.REDACTED_SCREENING_MIDGARD_URL, midgardAllowLoopbackHttp) : undefined
  // Read once, here: a list the node does not understand is no list (the service does not start, with the reason in fixed text).
  // Pass 14 (D12): the cap applies to every contract payout unless the DAO's policy lists the contract as self-only; the switch is gone.
  if (env.REDACTED_OWN_FUNDS_ORDERBOOK_GUARD !== undefined) {
    throw new Error('K mode: REDACTED_OWN_FUNDS_ORDERBOOK_GUARD was removed (pass 14): the market-value cap applies to every contract payout unless the release\'s own-funds contract policy lists the contract as self-only; remove the setting')
  }
  let userPriced: UserPricedContracts
  try {
    userPriced = userPricedContractsFrom(env, prefix)
  } catch (error) {
    if (error instanceof UserPricedContractsError) throw new Error(`K mode: ${error.message}`)
    throw error
  }
  let finCodeChecksums: string[]
  try {
    finCodeChecksums = [...new Set([...DEFAULT_FIN_CODE_CHECKSUMS, ...parseFinCodeChecksums(env.REDACTED_SCREENING_FIN_CODE_CHECKSUMS)])]
  } catch (_error) {
    throw new Error('K mode: Invalid REDACTED_SCREENING_FIN_CODE_CHECKSUMS (comma-separated 64-hex-digit code checksums)')
  }
  const dustMaxCredit = integer(env, 'REDACTED_SCREENING_DUST_MAX_CREDIT', 1_000, 0, 1_000_000_000_000)
  const dustMaxPerWindow = integer(env, 'REDACTED_SCREENING_DUST_MAX_PER_WINDOW', 10_000, dustMaxCredit, 1_000_000_000_000)
  // The funding-source tracing RPC and Midgard decide what a shield may move: in K mode both are
  // the operator's own (audit), on this host or on a host the operator pins, and the tracing RPC
  // never defaults to REDACTED_RPC (a third party's public RPC in the template). (`own` only: in `providers` mode two independent
  // third parties must agree instead, and a light node has none.)
  const operatorHosts = indexMode === 'own'
    ? list(env, 'REDACTED_SCREENING_OPERATOR_HOSTS', [], /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/) : []
  const operatorRun = (url: URL) => isLoopbackHost(url.hostname) || operatorHosts.includes(url.hostname.toLowerCase())
  if (indexMode === 'own') {
    if (!txSearch) {
      throw new Error('K mode needs REDACTED_SCREENING_TX_SEARCH_RPC: the operator\'s own tracing RPC (it never defaults to REDACTED_RPC)')
    }
    if (!operatorRun(txSearch.url)) {
      throw new Error('K mode: REDACTED_SCREENING_TX_SEARCH_RPC must be the operator\'s own RPC: this host, or a host in REDACTED_SCREENING_OPERATOR_HOSTS')
    }
    if (!operatorRun(new URL(midgardUrl!))) {
      throw new Error('K mode: REDACTED_SCREENING_MIDGARD_URL must be the operator\'s own Midgard: this host, or a host in REDACTED_SCREENING_OPERATOR_HOSTS')
    }
  }
  // The settings that use plain http to this host: warned about at startup.
  const plainHttp = (url: string) => new URL(url).protocol === 'http:'
  const loopbackHttp = [
    ...(ozoneUrl !== undefined && plainHttp(ozoneUrl) ? ['REDACTED_SCREENING_OZONE_URL'] : []),
    ...(snapshotUrls.some(plainHttp) ? ['REDACTED_SCREENING_SNAPSHOT_URL'] : []),
    ...(midgardUrl !== undefined && plainHttp(midgardUrl) ? ['REDACTED_SCREENING_MIDGARD_URL'] : []),
    ...(txSearch?.loopbackHttp ? ['REDACTED_SCREENING_TX_SEARCH_RPC'] : []),
    ...(txSearch2?.loopbackHttp ? [LIGHT_SECOND_RPC_SETTING] : []),
  ]
  return {
    operator,
    attestationKeyHex,
    attestationValidityBlocks: integer(env, 'REDACTED_NODE_ATTESTATION_VALIDITY_BLOCKS', NODE_MAX_ATTESTATION_VALIDITY_BLOCKS,
      10, NODE_MAX_ATTESTATION_VALIDITY_BLOCKS),
    attestationRequestsPerMinute: integer(env, 'REDACTED_NODE_ATTESTATION_REQUESTS_PER_MINUTE', 10, 1, 1_000),
    attestationGlobalRequestsPerMinute: integer(env, 'REDACTED_NODE_ATTESTATION_GLOBAL_REQUESTS_PER_MINUTE', 300, 1, 100_000),
    shieldableRequestsPerMinute: integer(env, 'REDACTED_NODE_SHIELDABLE_REQUESTS_PER_MINUTE', 20, 1, 1_000),
    shieldableGlobalRequestsPerMinute: integer(env, 'REDACTED_NODE_SHIELDABLE_GLOBAL_REQUESTS_PER_MINUTE', 600, 1, 100_000),
    shieldableMaxPendingPerClient: integer(env, 'REDACTED_NODE_SHIELDABLE_MAX_PENDING_PER_CLIENT', 2, 1, 100),
    checkIntervalMs,
    stateGraceMs: integer(env, 'REDACTED_NODE_STATE_GRACE_MS', 300_000, checkIntervalMs, 3_600_000),
    heartbeatBlocks,
    heartbeatCheckMs: integer(env, 'REDACTED_NODE_HEARTBEAT_CHECK_MS', 15 * 60_000, 10_000, 3_600_000),
    activityAlertBlocks: integer(env, 'REDACTED_NODE_ACTIVITY_ALERT_BLOCKS', DEFAULT_ACTIVITY_ALERT_BLOCKS, heartbeatBlocks, 1_000_000),
    admissionCrank: env.REDACTED_NODE_ADMISSION_CRANK === undefined || env.REDACTED_NODE_ADMISSION_CRANK === '' ? true : flag(env, 'REDACTED_NODE_ADMISSION_CRANK'),
    admissionCheckMs: integer(env, 'REDACTED_NODE_ADMISSION_CHECK_MS', 30_000, 5_000, 600_000),
    rejectVoteSender: rejectVoteSender as V2NodeConfig['rejectVoteSender'],
    rejectCheckMs: integer(env, 'REDACTED_NODE_REJECT_CHECK_MS', 60_000, 10_000, 3_600_000),
    rejectRescreenMs: integer(env, 'REDACTED_NODE_REJECT_RESCREEN_MS', 600_000, 60_000, 86_400_000),
    ...(operatorKeyHex ? { operatorKeyHex } : {}),
    ...(release ? { release } : {}),
    ...(proxyCodeChecksum ? { proxyCodeChecksum } : {}),
    index: {
      mode: indexMode, providers, ownFunds: indexMode === 'own' || providersOwnFunds || (lightOwnFunds && txSearch !== undefined),
      ...(indexMode === 'none' && txSearch ? { shields: 'senders' as const } : {}),
      ...(lightOwnFunds && ownFundsRpc ? { ownFundsRpc } : {}),
      ...(lightTracing && lightOwnFundsWanted && ownFundsRpc === undefined ? { ownFundsNoBasis: true as const } : {}),
    },
    screening: {
      stateDir,
      finCodeChecksums,
      recordMaxDayBytes,
      recordMaxTotalBytes,
      ...(ozoneUrl ? { ozoneUrl } : {}),
      ozoneAllowLoopbackHttp,
      midgardAllowLoopbackHttp,
      loopbackHttp,
      snapshotUrls,
      snapshotSigners,
      snapshotRefreshMs: integer(env, 'REDACTED_SCREENING_SNAPSHOT_REFRESH_MS', 600_000, 60_000, 86_400_000),
      ozoneSecondOpinion: flag(env, 'REDACTED_SCREENING_OZONE_SECOND_OPINION'),
      ozoneTimeoutMs: integer(env, 'REDACTED_SCREENING_OZONE_TIMEOUT_MS', DEFAULT_OZONE_TIMEOUT_MS, 250, 10_000),
      ...(env.REDACTED_SCREENING_OZONE_API_KEY ? { ozoneApiKey: env.REDACTED_SCREENING_OZONE_API_KEY } : {}),
      ...(env.REDACTED_SCREENING_OZONE_AUTH_HEADER ? { ozoneAuthHeader: env.REDACTED_SCREENING_OZONE_AUTH_HEADER } : {}),
      ozoneResponseSigners,
      strict: flag(env, 'REDACTED_SCREENING_STRICT'),
      snapshotMaxAgeMs,
      snapshotDegradedMaxAgeMs: integer(env, 'REDACTED_SCREENING_SNAPSHOT_DEGRADED_MAX_AGE_MS', DEFAULT_SNAPSHOT_DEGRADED_MAX_AGE_MS,
        snapshotMaxAgeMs, MAX_SNAPSHOT_DEGRADED_AGE_MS),
      freshTtlMs,
      recentTtlMs: integer(env, 'REDACTED_SCREENING_RECENT_TTL_MS', DEFAULT_RECENT_TTL_MS, Math.max(freshTtlMs, 60_000), 7 * 86_400_000),
      chains: list(env, 'REDACTED_SCREENING_CHAINS', THORCHAIN_CHAINS, /^[A-Z0-9]{2,12}$/),
      reviewedAffiliates: list(env, 'REDACTED_SCREENING_REVIEWED_AFFILIATES', ['rj'], /^[A-Za-z0-9+_-]{1,30}$/),
      ...(txSearch ? { txSearchRpc: txSearch.url.toString() } : {}),
      ...(lightOwnFunds && txSearch2 ? { txSearchRpc2: txSearch2.url.toString() } : {}),
      operatorHosts,
      ...(midgardUrl !== undefined ? { midgardUrl } : {}),
      midgardMaxLagBlocks: integer(env, 'REDACTED_SCREENING_MIDGARD_MAX_LAG_BLOCKS', 30, 1, 1_000),
      fundingMaxTransactions: integer(env, 'REDACTED_SCREENING_FUNDING_MAX_TRANSACTIONS', 5_000, 100, 50_000),
      fundingMaxSources: integer(env, 'REDACTED_SCREENING_FUNDING_MAX_SOURCES', 128, 1, 1_024),
      fundingMaxSubwallets: integer(env, 'REDACTED_SCREENING_FUNDING_MAX_SUBWALLETS', 16, 1, 64),
      fundingMaxReadings: integer(env, 'REDACTED_SCREENING_FUNDING_MAX_READINGS', 16, 1, 256),
      ...(ownFundsShadowMidgardUrl !== undefined ? { ownFundsShadowMidgardUrl } : {}),
      userPriced,
      returnToSanctionedSender: optIn(env, 'REDACTED_RETURN_TO_SANCTIONED_SENDER'),
      exitsRequireFreshScreening: optIn(env, 'REDACTED_EXITS_REQUIRE_FRESH_SCREENING'),
      fundingMaxActions: integer(env, 'REDACTED_SCREENING_FUNDING_MAX_ACTIONS', 2_000, 50, 5_000),
      dustMaxCredit: BigInt(dustMaxCredit),
      dustMaxPerWindow: BigInt(dustMaxPerWindow),
      dustWindowBlocks: integer(env, 'REDACTED_SCREENING_DUST_WINDOW_BLOCKS', 14_400, 100, 1_000_000),
    },
  }
}

/** K mode sponsors every free relay action (duty 3); the service refuses to start otherwise. */
export const assertNodeSponsorship = (sponsored: ReadonlySet<string>): void => {
  const missing = NODE_SPONSORED_ACTIONS.filter(action => !sponsored.has(action))
  if (missing.length) throw new Error(`K mode must sponsor every free relay action; missing: ${missing.join(',')}`)
}
