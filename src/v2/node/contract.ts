import { fromBech32, toBech32 } from '@cosmjs/encoding'

import { isAttestationPublicKey, isCanonicalCoinList, isCanonicalCommitment, parseAttestationPublicKey } from './attestation'

/**
 * Relayer-node messages and queries of the K contract
 * (contracts/proxy-v2/src/relayers.rs, msg.rs), with the contract's own
 * validation rules, so a node never signs a message the chain would refuse
 * for a reason it could have seen first. Every builder returns the exact
 * JSON the contract deserializes.
 */

/** relayers.rs */
export const MAX_NODE_RELAYERS = 16
export const MAX_ENDPOINT_BYTES = 256
/** node queries: at most 50 per page (DEFAULT 20). */
export const MAX_NODE_QUERY_LIMIT = 50

export type NodeCoin = { denom: string; amount: string }

const MAX_U128 = (1n << 128n) - 1n
const UINT = /^(0|[1-9]\d{0,38})$/
const NATIVE_DENOM = /^[A-Za-z][A-Za-z0-9/:._-]{2,127}$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** A canonical lowercase bech32 account of `prefix` (20 or 32 bytes), as addr_validate. */
export const isAccountAddress = (value: unknown, prefix = 'thor'): value is string => {
  if (typeof value !== 'string' || value.length > 128) return false
  try {
    const decoded = fromBech32(value)
    return decoded.prefix === prefix && [20, 32].includes(decoded.data.length) && toBech32(prefix, decoded.data) === value
  } catch (_error) {
    return false
  }
}

const requireAddress = (value: unknown, name: string, prefix: string): string => {
  if (!isAccountAddress(value, prefix)) throw new Error(`Invalid ${name}`)
  return value
}

export const parseUint128 = (value: unknown, name: string): bigint => {
  if (typeof value !== 'string' || !UINT.test(value)) throw new Error(`Invalid ${name}`)
  const parsed = BigInt(value)
  if (parsed > MAX_U128) throw new Error(`Invalid ${name}`)
  return parsed
}

const u64 = (value: unknown, name: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`Invalid ${name}`)
  return Number(value)
}

export const parseNodeCoin = (value: unknown, name: string): NodeCoin => {
  if (!isRecord(value) || typeof value.denom !== 'string' || !NATIVE_DENOM.test(value.denom)) {
    throw new Error(`Invalid ${name}`)
  }
  parseUint128(value.amount, `${name} amount`)
  return { denom: value.denom, amount: value.amount as string }
}

/** One DNS label as the contract reads it: 1 to 63 lowercase letters, digits and hyphens, no hyphen at either end. */
const ENDPOINT_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * relayers.rs `validate_endpoint` (audit-fix build, D2 item 6): empty (not
 * publicly reachable), or `https://host[:port][/path]` of at most 256 bytes:
 * a host of dot-separated lowercase letter-digit-hyphen labels (at most 253
 * bytes), a port of 1 to 65535 without leading zeros, and a path of letters,
 * digits and `- . _ ~ /`. No userinfo, query, fragment, wildcard or quote, so
 * clients can put it into an allow-list or a CSP source list as it is.
 */
export const isValidNodeEndpoint = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  if (value === '') return true
  if (Buffer.byteLength(value, 'utf8') > MAX_ENDPOINT_BYTES || !value.startsWith('https://')) return false
  const rest = value.slice('https://'.length)
  const slash = rest.indexOf('/')
  const authority = slash < 0 ? rest : rest.slice(0, slash)
  const path = slash < 0 ? '' : rest.slice(slash)
  const colon = authority.indexOf(':')
  const host = colon < 0 ? authority : authority.slice(0, colon)
  const port = colon < 0 ? undefined : authority.slice(colon + 1)
  return host.length <= 253 && host.split('.').every(label => ENDPOINT_LABEL.test(label)) &&
    (port === undefined || (/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65_535)) &&
    /^[A-Za-z0-9._~/-]*$/.test(path)
}

/**
 * An endpoint as a node record may hold it: empty, or https:// with printable
 * ASCII, at most 256 bytes. Wider than `isValidNodeEndpoint`: a record written
 * under an earlier build's rule (an instance migrated to this code) is still
 * read; every endpoint this software sends passes the contract's grammar.
 */
export const isRecordedNodeEndpoint = (value: unknown): value is string =>
  typeof value === 'string' && (value === '' || (
    value.length <= MAX_ENDPOINT_BYTES && value.length > 'https://'.length && value.startsWith('https://') &&
    /^[\x21-\x7e]+$/.test(value)))

/** relayers.rs validate_relayers: valid, unique, not the operator, at most 16. */
export const validateNodeRelayers = (relayers: unknown, operator: string | undefined, prefix = 'thor'): string[] => {
  if (!Array.isArray(relayers) || relayers.length > MAX_NODE_RELAYERS) throw new Error('Invalid node relayers')
  const seen = new Set<string>()
  for (const relayer of relayers) {
    if (!isAccountAddress(relayer, prefix) || relayer === operator || seen.has(relayer)) {
      throw new Error('Invalid node relayers')
    }
    seen.add(relayer)
  }
  return [...relayers] as string[]
}

const attestationKey = (value: string): string => {
  parseAttestationPublicKey(value)
  return value
}

// --- execute messages -------------------------------------------------------

export type NodeExecuteMsg = { node: Record<string, Record<string, unknown>> }

/** Anyone; attach at least the minimum bond (one coin of the bond denom). */
export const registerNodeMsg = (params: {
  attestationPubkey: string
  relayers: string[]
  endpoint: string
  operator?: string
  prefix?: string
}): NodeExecuteMsg => {
  if (!isValidNodeEndpoint(params.endpoint)) throw new Error('Invalid node endpoint')
  return { node: { register: {
    attestation_pubkey: attestationKey(params.attestationPubkey),
    relayers: validateNodeRelayers(params.relayers, params.operator, params.prefix),
    endpoint: params.endpoint,
  } } }
}

/** Operator of an active node: top up (attach coins of the bond denom). */
export const bondNodeMsg = (): NodeExecuteMsg => ({ node: { bond: {} } })

/** Operator of an active node: rotate the key, replace the relayer list or the endpoint. */
export const updateNodeMsg = (params: {
  attestationPubkey?: string
  relayers?: string[]
  endpoint?: string
  operator?: string
  prefix?: string
}): NodeExecuteMsg => {
  const update: Record<string, unknown> = {}
  if (params.attestationPubkey !== undefined) update.attestation_pubkey = attestationKey(params.attestationPubkey)
  if (params.relayers !== undefined) update.relayers = validateNodeRelayers(params.relayers, params.operator, params.prefix)
  if (params.endpoint !== undefined) {
    if (!isValidNodeEndpoint(params.endpoint)) throw new Error('Invalid node endpoint')
    update.endpoint = params.endpoint
  }
  // relayers.rs EmptyUpdate
  if (Object.keys(update).length === 0) throw new Error('A node update must change at least one field')
  return { node: { update } }
}

/** Sent by a relayer address: submit for this operator, or (null) for none. */
export const setOperatorMsg = (operator: string | null, prefix = 'thor'): NodeExecuteMsg => ({
  node: { set_operator: { operator: operator === null ? null : requireAddress(operator, 'operator', prefix) } },
})

export const heartbeatMsg = (): NodeExecuteMsg => ({ node: { heartbeat: {} } })
/** k-network: pays the sender's credited node rewards (fee share and stipend). */
export const claimNodeRewardsMsg = (): NodeExecuteMsg => ({ node: { claim_rewards: {} } })
/** k-network: a node bonded in a previous currency moves to the current one (attach the minimum). */
export const rebondNodeMsg = (): NodeExecuteMsg => ({ node: { rebond: {} } })
/** k-network delegation (phase B): the most an operator may charge delegators. */
export const MAX_COMMISSION_BPS = 2_000
/** k-network delegation: with delegations, the operator's own bond is at least 10% of the minimum. */
export const MIN_SELF_BOND_BPS = 1_000n
/** node_delegation::minimum_self_bond: ceil(minimum x 10%). */
export const minimumSelfBond = (minimum: bigint): bigint => (minimum * MIN_SELF_BOND_BPS + 9_999n) / 10_000n
/** Operator of an active node in the current bond currency: accept delegations at this commission. */
export const openDelegationMsg = (commissionBps: number): NodeExecuteMsg => {
  if (!Number.isSafeInteger(commissionBps) || commissionBps < 0 || commissionBps > MAX_COMMISSION_BPS) {
    throw new Error('The commission must be 0 to 2,000 bps')
  }
  return { node: { open_delegation: { commission_bps: commissionBps } } }
}
/** Operator: stop accepting new delegations. */
export const closeDelegationMsg = (): NodeExecuteMsg => ({ node: { close_delegation: {} } })

/** k-network: a node with neither a relay nor a heartbeat for this many blocks can be evicted by anyone. */
export const IDLE_EVICTION_BLOCKS = 201_600
/**
 * Legacy (C3): the K network's (v2) reviewed proxy build. Only the K-mode node
 * (`REDACTED_NODE_MODE=k`, packaging/runtime.json) pins it; the HOPS Strict node
 * (src/hops, the Strict box) never reads it and checks its own deployment.
 *
 * The reviewed proxy build this software was checked against: the audit-fix
 * build with the deposit admission window, reject votes from a node's relayer
 * accounts, own-funds returns whose attestation names the shield's control
 * note and Merkle root, and the churn of the active set with the fixes of its
 * review (active and standby nodes, the crank, the ready window; contract-k
 * `k-network-audit-fixes`, WASM source d9bfdf9, build record D16r in 68c525a,
 * decisions D2, D10, D10b, D12, D12b, D12c, D14, D15 and D16; with D13 the
 * deployment's wasm admin is the upgrade timelock). The one place this file
 * names it: a new reviewed build changes this line. No query names the
 * idle-eviction window (relayers.rs `IDLE_EVICTION_BLOCKS`, a code constant,
 * 201,600 in this build as in the ones before it), so it is known only for
 * this build; for any other build the contract's own check decides (the
 * operator tool simulates before signing).
 */
export const K_NETWORK_REVIEWED_BUILD = '75f4397f58d8d46b690291e8189581f13765139cf9ad1e447a6102b8bede446f'
export const knownIdleEvictionBlocks = (codeChecksum: string | undefined): number | undefined =>
  codeChecksum?.toLowerCase() === K_NETWORK_REVIEWED_BUILD ? IDLE_EVICTION_BLOCKS : undefined

/** k-network `node_reward_pool {}`: the reward epoch length the contract uses (`epoch_blocks`). */
export const parseRewardEpochBlocks = (value: unknown): number => {
  if (!isRecord(value) || !Number.isSafeInteger(value.epoch_blocks) || Number(value.epoch_blocks) < 1) {
    throw new Error('Invalid node reward pool response')
  }
  return Number(value.epoch_blocks)
}

/** k-network `evict {operator}`: anyone moves an idle node into unbonding (no slash). */
export const evictNodeMsg = (operator: string, prefix = 'thor'): NodeExecuteMsg => {
  if (!isAccountAddress(operator, prefix)) throw new Error('Invalid operator address')
  return { node: { evict: { operator } } }
}

/** k-network `claim_undelegated {operator, delegator?}`: anyone pays a delegator's due undelegations to the delegator. */
export const claimUndelegatedMsg = (operator: string, delegator?: string, prefix = 'thor'): NodeExecuteMsg => {
  if (!isAccountAddress(operator, prefix)) throw new Error('Invalid operator address')
  if (delegator !== undefined && !isAccountAddress(delegator, prefix)) throw new Error('Invalid delegator address')
  return { node: { claim_undelegated: { operator, ...(delegator !== undefined ? { delegator } : {}) } } }
}
export const unbondNodeMsg = (): NodeExecuteMsg => ({ node: { unbond: {} } })
export const claimNodeBondMsg = (): NodeExecuteMsg => ({ node: { claim: {} } })

/** True only for the exact heartbeat message (the one node message the service sends). */
export const isHeartbeatMsg = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).length === 1 && isRecord(value.node) &&
  Object.keys(value.node).length === 1 && isRecord(value.node.heartbeat) &&
  Object.keys(value.node.heartbeat).length === 0

// --- queries ------------------------------------------------------------------

export const nodeRegistryQuery = () => ({ node_registry: {} })
export const nodeQuery = (address: string) => ({ node: { address } })
export const nodesQuery = (startAfter?: string, limit?: number) => ({
  nodes: { start_after: startAfter ?? null, limit: limit ?? null },
})
export const depositAttestationDigestQuery = (params: {
  node: string; depositor: string; amount: NodeCoin; commitment: string; expiryHeight: number
  /** k-network: the degraded-mode encoding (sent only when true; k-launch has no such field). */
  degraded?: boolean
}) => {
  if (!isCanonicalCommitment(params.commitment)) throw new Error('Invalid attestation commitment')
  return { deposit_attestation_digest: {
    node: params.node, depositor: params.depositor,
    amount: { denom: params.amount.denom, amount: params.amount.amount },
    commitment: params.commitment, expiry_height: params.expiryHeight,
    ...(params.degraded ? { degraded: true } : {}),
  } }
}

/**
 * D12 `own_funds_attestation_digest` (v3, D12c): the digest this deployment
 * signs for an own-funds attestation, the coins as the contract takes them
 * (sorted by denomination bytes, unique, non-zero; a shield returns one).
 * `controlNullifier` is the shield's `nullifier` and `root` its `root`
 * (canonical 64-hex field elements); the query encodes any root, known or not.
 * A query without them (the v2 and v1 forms) does not parse on this contract,
 * so it is never built.
 */
export const ownFundsAttestationDigestQuery = (params: {
  node: string; subwallet: string; coins: NodeCoin[]; reserveCommitment: string
  controlNullifier: string; root: string; expiryHeight: number
}) => {
  if (!isCanonicalCommitment(params.reserveCommitment)) throw new Error('Invalid attestation commitment')
  if (!isCanonicalCommitment(params.controlNullifier)) throw new Error('Invalid attestation control nullifier')
  if (!isCanonicalCommitment(params.root)) throw new Error('Invalid attestation root')
  if (!isCanonicalCoinList(params.coins)) throw new Error('Invalid own-funds coins')
  return { own_funds_attestation_digest: {
    node: params.node, subwallet: params.subwallet,
    coins: params.coins.map(coin => ({ denom: coin.denom, amount: coin.amount })),
    reserve_commitment: params.reserveCommitment, control_nullifier: params.controlNullifier, root: params.root,
    expiry_height: params.expiryHeight,
  } }
}

/** `is_known_root {root}`: `{known: true}` while the root is in the contract's retained window (a node attests an own-funds return only then). */
export const isKnownRootQuery = (root: string) => {
  if (!isCanonicalCommitment(root)) throw new Error('Invalid root')
  return { is_known_root: { root } }
}

/** The answer of `is_known_root`: exactly a boolean `known`, else the answer is refused. */
export const parseKnownRoot = (value: unknown): boolean => {
  if (!isRecord(value) || typeof value.known !== 'boolean') throw new Error('Invalid known root response')
  return value.known
}

/**
 * Node mimir keys (node_mimir.rs `MimirKey`) of the reviewed build: the K-network
 * three, and from the audit-fix build (D2, D10) `pause_registrations` (1 refuses
 * `register_control` only) and `incident_mode` (1 makes new money wait
 * `incident_delay_blocks`; no node gate reads it). A key outside this list is
 * still refused when read (a switch this software does not know is never
 * silently ignored).
 */
export const MIMIR_KEYS = ['pause_deposits', 'strict_screening', 'deposit_cap', 'pause_registrations', 'incident_mode'] as const
export type MimirKey = typeof MIMIR_KEYS[number]
export const isMimirKey = (value: unknown): value is MimirKey => MIMIR_KEYS.includes(value as MimirKey)
/** MimirKey::valid: switches are 0 or 1, the deposit cap 0 to 10,000. */
export const validMimirValue = (key: MimirKey, value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0 && value <= (key === 'deposit_cap' ? 10_000 : 1)

/** Operator of an active node: vote on a mimir key, or withdraw the vote with null. */
export const mimirVoteMsg = (key: MimirKey, value: number | null): NodeExecuteMsg => {
  if (!isMimirKey(key) || (value !== null && !validMimirValue(key, value))) throw new Error('Invalid mimir vote')
  return { node: { mimir_vote: { key, value } } }
}
/** Anyone: recount a mimir key. */
export const mimirTallyMsg = (key: MimirKey): NodeExecuteMsg => {
  if (!isMimirKey(key)) throw new Error('Invalid mimir key')
  return { node: { mimir_tally: { key } } }
}
export const nodeMimirQuery = () => ({ node_mimir: {} })

export type NodeMimir = {
  pause_deposits: number
  strict_screening: number
  deposit_cap: number
  /** D2: 1 refuses `register_control` (a spam brake); nothing else reads it. */
  pause_registrations: number
  /** D10: 1 lengthens the admission window of new money; no node gate reads it. */
  incident_mode: number
}

/**
 * `node_mimir {}`: applied values (0 for a key never set, and for a key an
 * older build does not have). A key this software does not know refuses the
 * whole answer.
 */
export const parseNodeMimir = (value: unknown): NodeMimir => {
  if (!isRecord(value) || !Array.isArray(value.values)) throw new Error('Invalid node mimir response')
  const mimir: NodeMimir = { pause_deposits: 0, strict_screening: 0, deposit_cap: 0, pause_registrations: 0, incident_mode: 0 }
  for (const entry of value.values) {
    if (!isRecord(entry) || !isMimirKey(entry.key) || !Number.isSafeInteger(entry.value) || Number(entry.value) < 0) {
      throw new Error('Invalid node mimir response')
    }
    mimir[entry.key] = Number(entry.value)
  }
  return mimir
}

export type NodeParams = { bond: NodeCoin; unbonding_blocks: number; emergency_exit_blocks: number }
export type NodeRegistry = {
  params: NodeParams
  pending_bond_update: { amount: string; activation_height: number } | null
  total_bonded: NodeCoin
  last_activity_height: number
  emergency_exit_height: number
  emergency_exit_open: boolean
  max_attestation_validity_blocks: number
  max_node_relayers: number
  bond_update_notice_blocks: number
}
export type NodeStatus =
  | { kind: 'active' }
  | { kind: 'unbonding'; claimable_height: number }
  | { kind: 'removed'; claimable_height: number }
export type NodeRecord = {
  operator: string
  /** A member of the active set (D16) with at least the minimum stake: the only node that relays, attests and votes. */
  active: boolean
  /** D16: registered with at least the minimum stake, outside the active set, waiting for a churn. False on a build without churn. */
  standby: boolean
  /**
   * D16: a relay or heartbeat within the ready window (judged at the next churn's due height once it is due, now before it): a member
   * keeps its slot at the next churn, a standby node can take one. Absent on a build without churn.
   */
  ready?: boolean
  /** D16: the height at which the node last joined the active set; absent outside it and on a build without churn. */
  active_since?: number
  status: NodeStatus
  bond: NodeCoin
  attestation_pubkey: string
  relayers: { address: string; linked: boolean }[]
  endpoint: string
  registered_height: number
  last_active_height: number
}

/**
 * Responses are parsed field by field. Unknown extra fields are ignored so a
 * later contract version that adds a field (node rewards, admission, mimir)
 * does not break reading the fields this software acts on; `active` is always
 * the contract's own verdict.
 */
export const parseNodeRegistry = (value: unknown): NodeRegistry => {
  if (!isRecord(value) || !isRecord(value.params)) throw new Error('Invalid node registry response')
  const pending = value.pending_bond_update
  if (pending !== null && pending !== undefined && !isRecord(pending)) throw new Error('Invalid node registry response')
  if (typeof value.emergency_exit_open !== 'boolean') throw new Error('Invalid node registry response')
  return {
    params: {
      bond: parseNodeCoin(value.params.bond, 'node bond'),
      unbonding_blocks: u64(value.params.unbonding_blocks, 'unbonding period'),
      emergency_exit_blocks: u64(value.params.emergency_exit_blocks, 'emergency exit window'),
    },
    pending_bond_update: isRecord(pending) ? {
      amount: parseUint128(pending.amount, 'pending bond').toString(),
      activation_height: u64(pending.activation_height, 'pending bond height'),
    } : null,
    total_bonded: parseNodeCoin(value.total_bonded, 'total bonded'),
    last_activity_height: u64(value.last_activity_height, 'last activity height'),
    emergency_exit_height: u64(value.emergency_exit_height, 'emergency exit height'),
    emergency_exit_open: value.emergency_exit_open,
    max_attestation_validity_blocks: u64(value.max_attestation_validity_blocks, 'attestation validity'),
    max_node_relayers: u64(value.max_node_relayers, 'node relayer limit'),
    bond_update_notice_blocks: u64(value.bond_update_notice_blocks, 'bond notice'),
  }
}

const parseStatus = (value: unknown): NodeStatus => {
  if (!isRecord(value) || Object.keys(value).length !== 1) throw new Error('Invalid node status')
  const [kind] = Object.keys(value)
  const detail = value[kind]
  if (!isRecord(detail)) throw new Error('Invalid node status')
  if (kind === 'active') return { kind: 'active' }
  if (kind === 'unbonding' || kind === 'removed') {
    return { kind, claimable_height: u64(detail.claimable_height, 'claimable height') }
  }
  throw new Error('Invalid node status')
}

export const parseNodeRecord = (value: unknown, prefix = 'thor'): NodeRecord => {
  if (!isRecord(value) || typeof value.active !== 'boolean' || !Array.isArray(value.relayers) ||
      typeof value.attestation_pubkey !== 'string' || !isRecordedNodeEndpoint(value.endpoint)) {
    throw new Error('Invalid node response')
  }
  const key = parseAttestationPublicKey(value.attestation_pubkey)
  if (!isAttestationPublicKey(key)) throw new Error('Invalid node response')
  // D16 fields: each is a boolean (or a height) when the contract sends it; a build without churn sends none of them.
  for (const name of ['standby', 'ready'] as const) {
    if (value[name] !== undefined && typeof value[name] !== 'boolean') throw new Error('Invalid node response')
  }
  if (value.active_since !== undefined && value.active_since !== null) u64(value.active_since, 'active since')
  return {
    operator: requireAddress(value.operator, 'node operator', prefix),
    active: value.active,
    standby: value.standby === true,
    ...(typeof value.ready === 'boolean' ? { ready: value.ready } : {}),
    ...(value.active_since !== undefined && value.active_since !== null ? { active_since: Number(value.active_since) } : {}),
    status: parseStatus(value.status),
    bond: parseNodeCoin(value.bond, 'node bond'),
    attestation_pubkey: value.attestation_pubkey,
    relayers: value.relayers.map(relayer => {
      if (!isRecord(relayer) || typeof relayer.linked !== 'boolean') throw new Error('Invalid node relayer')
      return { address: requireAddress(relayer.address, 'node relayer', prefix), linked: relayer.linked }
    }),
    endpoint: value.endpoint,
    registered_height: u64(value.registered_height, 'registered height'),
    last_active_height: u64(value.last_active_height, 'last active height'),
  }
}

/** `node {address}` answers Option<NodeResponse>: JSON null when none. */
export const parseOptionalNodeRecord = (value: unknown, prefix = 'thor'): NodeRecord | undefined =>
  value === null || value === undefined ? undefined : parseNodeRecord(value, prefix)

export const parseNodes = (value: unknown, prefix = 'thor'): NodeRecord[] => {
  if (!isRecord(value) || !Array.isArray(value.nodes)) throw new Error('Invalid nodes response')
  return value.nodes.map(node => parseNodeRecord(node, prefix))
}

export type NodeRewards = {
  address: string
  claimable: NodeCoin[]
  presence: { epoch: number; ended: boolean; share: NodeCoin[] } | null
}

/** k-network `node_rewards {address}`. */
export const parseNodeRewards = (value: unknown): NodeRewards => {
  if (!isRecord(value) || typeof value.address !== 'string' || !Array.isArray(value.claimable)) {
    throw new Error('Invalid node rewards response')
  }
  const presence = value.presence
  if (presence !== null && presence !== undefined &&
      (!isRecord(presence) || typeof presence.ended !== 'boolean' || !Array.isArray(presence.share))) {
    throw new Error('Invalid node rewards response')
  }
  return {
    address: value.address,
    claimable: value.claimable.map(coin => parseNodeCoin(coin, 'reward')),
    presence: isRecord(presence) ? {
      epoch: u64(presence.epoch, 'reward epoch'), ended: presence.ended as boolean,
      share: (presence.share as unknown[]).map(coin => parseNodeCoin(coin, 'reward share')),
    } : null,
  }
}

export type DepositStatus = {
  /** A deposit with a regular attestation passes every switch now. */
  open: boolean
  emergency_exit_open: boolean
  guardian_paused_until: number | null
  mimir_paused: boolean
  strict_screening: boolean
  deposit_cap: number
  deposits_in_window: number
  /** Blocks per deposit-cap window (600). */
  window_blocks: number
}

export const depositStatusQuery = () => ({ deposit_status: {} })

/** k-network `deposit_status {}`: every switch that gates new deposits (guardian, mimir, cap, emergency exit). */
export const parseDepositStatus = (value: unknown): DepositStatus => {
  if (!isRecord(value) || typeof value.open !== 'boolean' || typeof value.emergency_exit_open !== 'boolean' ||
      typeof value.mimir_paused !== 'boolean' || typeof value.strict_screening !== 'boolean' ||
      (value.guardian_paused_until !== null && value.guardian_paused_until !== undefined &&
        !Number.isSafeInteger(value.guardian_paused_until))) {
    throw new Error('Invalid deposit status response')
  }
  return {
    open: value.open,
    emergency_exit_open: value.emergency_exit_open,
    guardian_paused_until: value.guardian_paused_until === undefined || value.guardian_paused_until === null
      ? null : Number(value.guardian_paused_until),
    mimir_paused: value.mimir_paused,
    strict_screening: value.strict_screening,
    deposit_cap: u64(value.deposit_cap, 'deposit cap'),
    deposits_in_window: u64(value.deposits_in_window, 'deposits in window'),
    window_blocks: value.window_blocks === undefined ? 600 : u64(value.window_blocks, 'deposit window'),
  }
}

// --- the churn of the active set (D16, churn.rs) ------------------------------

/**
 * Anyone, at most once per churn interval (the crank): members below the minimum or not ready go to standby, the oldest and the
 * lowest-stake member give way to waiting ready nodes, and the free slots are filled by stake. Exactly this message, alone.
 */
export const churnMsg = (): NodeExecuteMsg => ({ node: { churn: {} } })

/** True only for the exact crank message. */
export const isChurnMsg = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).length === 1 && isRecord(value.node) &&
  Object.keys(value.node).length === 1 && isRecord(value.node.churn) && Object.keys(value.node.churn).length === 0

/**
 * churn.rs `ChurnNotDue`: "the churn runs once per interval: the next one is due at height N". The normal answer to a crank that comes
 * early, or after another node's crank already ran this interval.
 */
export const CHURN_NOT_DUE_TEXT = 'the churn runs once per interval'

export const churnStatusQuery = () => ({ churn_status: {} })

export type ChurnParams = {
  /** Slots of the active set (3 to 100; 21 at launch). */
  target_active: number
  /** Blocks from one churn to the next (14,400 at launch). */
  churn_interval_blocks: number
  /** A node is ready while its last relay or heartbeat is at most this many blocks old (4,800 at launch; at most the interval). */
  ready_window_blocks: number
}

export type ChurnStatus = {
  params: ChurnParams
  last_churn_height: number
  /** `last_churn_height + churn_interval_blocks`: from this height the crank is accepted. */
  next_churn_height: number
  /** The chain's height is at least `next_churn_height`. */
  due: boolean
  /** Members of the active set. */
  active_nodes: number
  /** Registered nodes outside it (the standby index: ready or not). */
  standby_nodes: number
}

/** `churn_status {}` (field by field; the bounds and a pending change it also names are not read here). */
export const parseChurnStatus = (value: unknown): ChurnStatus => {
  if (!isRecord(value) || !isRecord(value.params) || typeof value.due !== 'boolean') throw new Error('Invalid churn status response')
  const params: ChurnParams = {
    target_active: u64(value.params.target_active, 'target active nodes'),
    churn_interval_blocks: u64(value.params.churn_interval_blocks, 'churn interval'),
    ready_window_blocks: u64(value.params.ready_window_blocks, 'ready window'),
  }
  // A window or an interval of nothing would make every node ready or none: refuse the answer.
  if (params.target_active < 1 || params.churn_interval_blocks < 1 || params.ready_window_blocks < 1) throw new Error('Invalid churn status response')
  return {
    params,
    last_churn_height: u64(value.last_churn_height, 'last churn height'),
    next_churn_height: u64(value.next_churn_height, 'next churn height'),
    due: value.due,
    active_nodes: u64(value.active_nodes, 'active nodes'),
    standby_nodes: u64(value.standby_nodes, 'standby nodes'),
  }
}

/** Why a node left the active set (churn.rs `ChurnReason`). */
export const CHURN_REASONS = ['not_ready', 'under_stake', 'oldest', 'lowest_stake', 'over_target'] as const
export type ChurnReason = typeof CHURN_REASONS[number]

/** What a `churn` event of the contract says: who came in and who went out, with the reasons. */
export type ChurnEvent = {
  cause: 'crank' | 'target_lowered' | 'migration'
  height: number
  in: string[]
  out: Array<{ operator: string; reason: ChurnReason }>
}

/** The last time a node moved into or out of the active set, as the `churn` event of that churn named it (the reason only for a node that left). */
export type ChurnMove = { height: number; to: 'active' | 'standby'; reason?: ChurnReason }

/** What `event` says about `operator`: it left (with the reason), it joined, or neither (undefined). */
export const churnMoveOf = (event: ChurnEvent, operator: string): ChurnMove | undefined => {
  const out = event.out.find(item => item.operator === operator)
  if (out) return { height: event.height, to: 'standby', reason: out.reason }
  return event.in.includes(operator) ? { height: event.height, to: 'active' } : undefined
}

/** The lists of an event name at most the 100 members of the set in and 100 out; anything longer is not this contract's event. */
const MAX_CHURN_EVENT_LIST = 256
const MAX_CHURN_EVENT_ATTRIBUTE = 65_536

/**
 * The contract's `churn` event (type `wasm-churn`, attributes `cause`, `height`, `in` a JSON list of operators and `out` a JSON list of
 * `{operator, reason}`), as a transaction's events show it; undefined for any other event, for one another contract emitted, and for one
 * that is not exactly in this form (it is shown to an operator, never acted on).
 */
export const parseChurnEvent = (
  event: { type: string; attributes: ReadonlyArray<{ key: string; value: string }> }, proxyContract: string, prefix = 'thor',
): ChurnEvent | undefined => {
  if (event.type !== 'wasm-churn' || !Array.isArray(event.attributes)) return undefined
  const attribute = (key: string): string | undefined => {
    const found = event.attributes.find(item => item.key === key)?.value
    return typeof found === 'string' && found.length <= MAX_CHURN_EVENT_ATTRIBUTE ? found : undefined
  }
  const cause = attribute('cause')
  const heightText = attribute('height')
  if (attribute('_contract_address') !== proxyContract || (cause !== 'crank' && cause !== 'target_lowered' && cause !== 'migration') ||
      heightText === undefined || !/^[1-9][0-9]{0,15}$/.test(heightText) || !Number.isSafeInteger(Number(heightText))) return undefined
  let joined: unknown
  let left: unknown
  try {
    joined = JSON.parse(attribute('in') ?? '')
    left = JSON.parse(attribute('out') ?? '')
  } catch (_error) {
    return undefined
  }
  if (!Array.isArray(joined) || joined.length > MAX_CHURN_EVENT_LIST || !joined.every(item => isAccountAddress(item, prefix)) ||
      !Array.isArray(left) || left.length > MAX_CHURN_EVENT_LIST ||
      !left.every(item => isRecord(item) && isAccountAddress(item.operator, prefix) && CHURN_REASONS.includes(item.reason as ChurnReason))) {
    return undefined
  }
  return {
    cause, height: Number(heightText), in: joined as string[],
    out: (left as Array<{ operator: string; reason: ChurnReason }>).map(item => ({ operator: item.operator, reason: item.reason })),
  }
}

// --- deposit admission window (D10, admission.rs) ----------------------------

/** admission.rs `MAX_ADMISSIONS_PER_CALL`: a larger limit is cut to 20, 0 is refused. */
export const MAX_ADMISSIONS_PER_CALL = 20
/** admission.rs `MAX_REJECT_REASON_BYTES`: a reason is 1 to 256 bytes (not only blanks). */
export const MAX_REJECT_REASON_BYTES = 256
/** `pending_deposits` pages: at most 30 entries (default 10). */
export const MAX_PENDING_QUERY_LIMIT = 30

/** Anyone (the crank): admit the due entries, oldest first, at most 20 per call, one new root. */
export const admitDepositsMsg = (limit = MAX_ADMISSIONS_PER_CALL) => {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ADMISSIONS_PER_CALL) throw new Error('Invalid admission limit')
  return { admit_deposits: { limit } }
}

/** A reject reason the contract takes: 1 to 256 bytes, not only blanks; this software sends printable ASCII only. */
export const isRejectReason = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= MAX_REJECT_REASON_BYTES &&
  /^[\x20-\x7e]+$/.test(value)

/**
 * An active node's vote to send a pending entry back to its source (D10):
 * from its operator or, since D10b, one of its linked relayer accounts;
 * counted under the operator, one final vote per node and entry.
 */
export const rejectPendingDepositMsg = (id: number, reason: string) => {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error('Invalid pending deposit id')
  if (!isRejectReason(reason)) throw new Error('Invalid reject reason: 1 to 256 printable bytes')
  return { reject_pending_deposit: { id, reason } }
}

/** True only for the exact crank message (`admit_deposits {limit: 1..20}`). */
export const isAdmitDepositsMsg = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).length === 1 && isRecord(value.admit_deposits) &&
  Object.keys(value.admit_deposits).length === 1 && Number.isSafeInteger(value.admit_deposits.limit) &&
  Number(value.admit_deposits.limit) >= 1 && Number(value.admit_deposits.limit) <= MAX_ADMISSIONS_PER_CALL

/** True only for an exact reject vote (`reject_pending_deposit {id, reason}` with a reason this software sends). */
export const isRejectVoteMsg = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).length === 1 && isRecord(value.reject_pending_deposit) &&
  Object.keys(value.reject_pending_deposit).sort().join(',') === 'id,reason' &&
  Number.isSafeInteger(value.reject_pending_deposit.id) && Number(value.reject_pending_deposit.id) >= 0 &&
  isRejectReason(value.reject_pending_deposit.reason)

/** The node-service messages a node's own signers send besides relays (never with a relay, never bundled). */
export type NodeServiceMessage = 'heartbeat' | 'churn' | 'admit_deposits' | 'reject_pending_deposit'
export const nodeServiceMessageOf = (value: unknown): NodeServiceMessage | undefined =>
  isHeartbeatMsg(value) ? 'heartbeat' : isChurnMsg(value) ? 'churn' : isAdmitDepositsMsg(value) ? 'admit_deposits'
    : isRejectVoteMsg(value) ? 'reject_pending_deposit' : undefined

export const admissionConfigQuery = () => ({ admission_config: {} })
export const pendingDepositsQuery = (startAfter?: number, limit?: number) => ({
  pending_deposits: { start_after: startAfter ?? null, limit: limit ?? null },
})
export const pendingDepositQuery = (id: number) => ({ pending_deposit: { id } })

export type AdmissionConfig = {
  admission_delay_blocks: number
  incident_delay_blocks: number
  /** The wait in force now: the admission delay, or in incident mode the larger of both. */
  effective_delay_blocks: number
  /** Incident mode from node mimir, the guardian, or both. */
  incident_mode: boolean
  incident_mimir: boolean
  incident_guardian_until: number | null
  /** Deposits are paused (the guardian, or node mimir outside the emergency exit): `admit_deposits` is refused. */
  admission_paused: boolean
  pending_count: number
  /** Release height of the oldest pending entry under the delay in force; null with an empty queue. */
  next_release_height: number | null
  active_nodes: number
  /** Votes of active nodes that reject an entry now: max(2, ceil(active / 3)). */
  reject_threshold: number
  max_admissions_per_call: number
  max_reject_reason_bytes: number
  /** D12: the DAO flag of own-funds returns (absent on an earlier build). */
  own_funds_fast_path?: boolean
  /**
   * D12: an attested own-funds return is inserted at once now: the flag is on,
   * incident mode is off, deposits are not paused and the emergency exit is closed.
   */
  own_funds_fast_path_open?: boolean
  /** Pass 14 (errata E-52): the window of screened third-party returns, and the waits in force (incident mode included); absent before. */
  return_delay_blocks?: number
  effective_return_delay_blocks?: number
  /** The wait of a return with no leaf, `max(return, deposit)`; at 0 such a return is refused while `strict_screening` is on. */
  unattested_return_delay_blocks?: number
  /** Errata E-51: `signed` | `open` | `create_only`. */
  account_funding?: string
  pending_deposits?: number
  pending_returns?: number
  /** Release height of the first entries of the return queue under the delays in force; null with an empty queue. */
  next_return_release_height?: number | null
  strict_screening?: boolean
  /**
   * Errata E-89 (release C): node mimir `deposit_delay` and `return_delay` in force, in blocks; null while the nodes follow the DAO's window of that
   * kind, absent on a proxy without the keys (release B). A value in force replaces the DAO's window (`admission_delay_blocks`,
   * `return_delay_blocks`) in either direction, incident mode on top; the effective fields above are the proxy's own result of that.
   */
  node_deposit_delay_blocks?: number | null
  node_return_delay_blocks?: number | null
}

const optionalBoolean = (value: unknown, name: string): boolean | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`Invalid ${name}`)
  return value
}

const nullableHeight = (value: unknown, name: string): number | null =>
  value === null || value === undefined ? null : u64(value, name)

/** `admission_config {}` (field by field; later additions are ignored). */
export const parseAdmissionConfig = (value: unknown): AdmissionConfig => {
  if (!isRecord(value) || typeof value.incident_mode !== 'boolean' || typeof value.incident_mimir !== 'boolean' ||
      typeof value.admission_paused !== 'boolean') {
    throw new Error('Invalid admission config response')
  }
  return {
    admission_delay_blocks: u64(value.admission_delay_blocks, 'admission delay'),
    incident_delay_blocks: u64(value.incident_delay_blocks, 'incident delay'),
    effective_delay_blocks: u64(value.effective_delay_blocks, 'effective delay'),
    incident_mode: value.incident_mode,
    incident_mimir: value.incident_mimir,
    incident_guardian_until: nullableHeight(value.incident_guardian_until, 'incident end'),
    admission_paused: value.admission_paused,
    pending_count: u64(value.pending_count, 'pending count'),
    next_release_height: nullableHeight(value.next_release_height, 'next release height'),
    active_nodes: u64(value.active_nodes, 'active nodes'),
    reject_threshold: u64(value.reject_threshold, 'reject threshold'),
    max_admissions_per_call: u64(value.max_admissions_per_call, 'admission limit'),
    max_reject_reason_bytes: u64(value.max_reject_reason_bytes, 'reject reason limit'),
    ...fastPath(value),
    ...windows(value),
  }
}

/** Pass 14's fields of `admission_config` (errata E-51, E-52), when the build has them; `effective_unattested_delay_blocks` is the design's name. */
const windows = (value: Record<string, unknown>): Pick<AdmissionConfig, 'return_delay_blocks' | 'effective_return_delay_blocks' | 'unattested_return_delay_blocks' |
  'account_funding' | 'pending_deposits' | 'pending_returns' | 'next_return_release_height' | 'strict_screening' | 'node_deposit_delay_blocks' | 'node_return_delay_blocks'> => {
  const optionalU64 = (field: unknown, name: string): number | undefined => (field === undefined || field === null ? undefined : u64(field, name))
  const returnDelay = optionalU64(value.return_delay_blocks, 'return delay')
  const effectiveReturn = optionalU64(value.effective_return_delay_blocks, 'effective return delay')
  const unattested = optionalU64(value.unattested_return_delay_blocks ?? value.effective_unattested_delay_blocks, 'unattested return delay')
  const pendingDeposits = optionalU64(value.pending_deposits, 'pending deposits')
  const pendingReturns = optionalU64(value.pending_returns, 'pending returns')
  const funding = value.account_funding
  if (funding !== undefined && funding !== null && (typeof funding !== 'string' || !['signed', 'open', 'create_only'].includes(funding))) throw new Error('Invalid account funding')
  const strict = optionalBoolean(value.strict_screening, 'admission config response')
  // Errata E-89: null is "the nodes follow the DAO", a missing field a proxy without the keys.
  const nodeDelay = (name: 'node_deposit_delay_blocks' | 'node_return_delay_blocks') =>
    name in value ? { [name]: value[name] === null ? null : u64(value[name], name.replace(/_/g, ' ')) } : {}
  return {
    ...(returnDelay !== undefined ? { return_delay_blocks: returnDelay } : {}),
    ...(effectiveReturn !== undefined ? { effective_return_delay_blocks: effectiveReturn } : {}),
    ...(unattested !== undefined ? { unattested_return_delay_blocks: unattested } : {}),
    ...(typeof funding === 'string' ? { account_funding: funding } : {}),
    ...(pendingDeposits !== undefined ? { pending_deposits: pendingDeposits } : {}),
    ...(pendingReturns !== undefined ? { pending_returns: pendingReturns } : {}),
    ...('next_return_release_height' in value ? { next_return_release_height: nullableHeight(value.next_return_release_height, 'next return release height') } : {}),
    ...(strict !== undefined ? { strict_screening: strict } : {}),
    ...nodeDelay('node_deposit_delay_blocks'),
    ...nodeDelay('node_return_delay_blocks'),
  }
}

/** D12's own-funds fields of `admission_config`, when the build has them. */
const fastPath = (value: Record<string, unknown>): Pick<AdmissionConfig, 'own_funds_fast_path' | 'own_funds_fast_path_open'> => {
  const flag = optionalBoolean(value.own_funds_fast_path, 'admission config response')
  const open = optionalBoolean(value.own_funds_fast_path_open, 'admission config response')
  return { ...(flag !== undefined ? { own_funds_fast_path: flag } : {}), ...(open !== undefined ? { own_funds_fast_path_open: open } : {}) }
}

export type PendingVote = { operator: string; reason: string; active: boolean }
export type PendingDeposit = {
  id: number
  /** `deposit`: the source is the depositor; `shield`: the source is the sub-wallet (no cancel). */
  kind: 'deposit' | 'shield'
  commitment: string
  amount: NodeCoin
  /** Where every refund goes and nowhere else: the depositor, or the shielding sub-wallet. */
  source: string
  /** The attesting node of a deposit (null for a shield). */
  node: string | null
  /** The block the coins arrived in (a shield's debit of its sub-wallet is in the same block). */
  deposit_height: number
  release_height: number
  status: 'waiting' | 'ready' | 'paused'
  /** Recorded votes, each under its node's operator (whichever of the node's accounts sent it, D10b). */
  votes: PendingVote[]
}

/** One `pending_deposit` entry (field by field; the encrypted note is not kept). */
export const parsePendingDeposit = (value: unknown, prefix = 'thor'): PendingDeposit => {
  if (!isRecord(value) || !Array.isArray(value.votes) || !['deposit', 'shield'].includes(value.kind as string) ||
      !['waiting', 'ready', 'paused'].includes(value.status as string) || !isCanonicalCommitment(value.commitment)) {
    throw new Error('Invalid pending deposit response')
  }
  const kind = value.kind as PendingDeposit['kind']
  const node = value.node === null || value.node === undefined ? null : requireAddress(value.node, 'attesting node', prefix)
  if ((kind === 'shield') !== (node === null)) throw new Error('Invalid pending deposit response')
  const amount = parseNodeCoin(value.amount, 'pending amount')
  if (BigInt(amount.amount) === 0n) throw new Error('Invalid pending amount')
  return {
    id: u64(value.id, 'pending deposit id'),
    kind,
    commitment: value.commitment as string,
    amount,
    source: requireAddress(value.source, 'pending source', prefix),
    node,
    deposit_height: u64(value.deposit_height, 'deposit height'),
    release_height: u64(value.release_height, 'release height'),
    status: value.status as PendingDeposit['status'],
    votes: value.votes.map(vote => {
      if (!isRecord(vote) || typeof vote.reason !== 'string' || typeof vote.active !== 'boolean') throw new Error('Invalid pending vote')
      return { operator: requireAddress(vote.operator, 'voting operator', prefix), reason: vote.reason, active: vote.active }
    }),
  }
}

/** `pending_deposits {start_after, limit}`: in id order. */
export const parsePendingDeposits = (value: unknown, prefix = 'thor'): PendingDeposit[] => {
  if (!isRecord(value) || !Array.isArray(value.pending) || value.pending.length > MAX_PENDING_QUERY_LIMIT) {
    throw new Error('Invalid pending deposits response')
  }
  const entries = value.pending.map(entry => parsePendingDeposit(entry, prefix))
  if (entries.some((entry, index) => index > 0 && entries[index - 1].id >= entry.id)) throw new Error('Invalid pending deposits response')
  return entries
}

/** A query (or query field) the deployed contract does not know (an older contract version). */
export const isUnknownQuery = (error: unknown): boolean =>
  error instanceof Error && /unknown variant|unknown field|Error parsing into type/i.test(error.message)

const quoted = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, '')
/**
 * Exactly one name refused, in serde's words through cosmwasm's "Error parsing into type": the variant `name` the contract does not
 * have ("unknown variant" and the name in backticks). The other names of the message (serde's "expected one of" list) never match:
 * the name must follow those words directly.
 */
export const isUnknownVariantNamed = (error: unknown, name: string): boolean =>
  error instanceof Error && new RegExp(`unknown variant \`${quoted(name)}\``, 'i').test(error.message)
/** The contract refused the message's fields or their values (serde, through cosmwasm's "Error parsing into type"): no answer about the chain. */
export const isFieldRefusal = (error: unknown): boolean =>
  error instanceof Error && /Error parsing into type|unknown field|missing field|unknown variant|invalid type|invalid value|invalid length|duplicate field/i.test(error.message)

export const parseDigestResponse = (value: unknown): string => {
  if (!isRecord(value) || typeof value.digest !== 'string' || !/^[0-9a-f]{64}$/.test(value.digest)) {
    throw new Error('Invalid attestation digest response')
  }
  return value.digest
}

/** Whether `signer` submits for `node`: the operator itself, or a linked relayer. */
export const signerLinked = (node: NodeRecord, signer: string): boolean =>
  signer === node.operator || node.relayers.some(relayer => relayer.address === signer && relayer.linked)
