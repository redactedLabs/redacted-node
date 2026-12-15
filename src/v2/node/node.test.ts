import assert = require('node:assert/strict')
import test = require('node:test')
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toBase64, toBech32 } from '@cosmjs/encoding'

import {
  IDLE_EVICTION_BLOCKS, K_NETWORK_REVIEWED_BUILD, knownIdleEvictionBlocks,
  bondNodeMsg, claimNodeBondMsg, claimNodeRewardsMsg, closeDelegationMsg, depositAttestationDigestQuery, depositStatusQuery,
  heartbeatMsg, isHeartbeatMsg, isValidNodeEndpoint, mimirTallyMsg, mimirVoteMsg, nodeMimirQuery, nodeQuery,
  nodeRegistryQuery, nodesQuery, openDelegationMsg, parseDepositStatus, evictNodeMsg, claimUndelegatedMsg, parseNodeMimir, parseNodeRecord, parseNodeRegistry,
  parseNodeRewards, parseOptionalNodeRecord, rebondNodeMsg, registerNodeMsg, setOperatorMsg, signerLinked, unbondNodeMsg,
  updateNodeMsg, validateNodeRelayers,
} from './contract'
import { nodeChainReaderFromClient, NodeReadTimeoutError } from './chain'
import { assertNodeReady, chainStrictScreening, createNodeMonitor, nodeProblems, NodeSnapshot, readNodeSnapshot } from './state'
import { createChainConfirmer } from './confirm'
import { createScreener } from '../screening/screener'
import { V2ScreeningUnavailableError } from '../screening/errors'
import { createHeartbeatJob, heartbeatDueBlocks, heartbeatPlan } from './heartbeat'
import { createShieldGate } from './shieldGate'
import {
  admissionConfigQuery, admitDepositsMsg, isAdmitDepositsMsg, isKnownRootQuery, isRejectVoteMsg, nodeServiceMessageOf, ownFundsAttestationDigestQuery,
  parseAdmissionConfig, parseKnownRoot, parsePendingDeposit, parsePendingDeposits, pendingDepositQuery, pendingDepositsQuery, rejectPendingDepositMsg,
  CHURN_NOT_DUE_TEXT, churnMsg, churnStatusQuery, isChurnMsg, parseChurnEvent, parseChurnStatus,
} from './contract'
import { ADMISSION_PAUSED_TEXT, createAdmissionCrank, CrankSender, NOTHING_TO_ADMIT_TEXT } from './admission'
import { ChurnSender, createChurnCrank } from './churn'
import { V2RelayTransactionFailedError } from '../relayer'
import { V2ShieldsPausedError } from '../screening/errors'
import { attestationPublicKey, parseAttestationPrivateKey } from './attestation'
import { contractSchemaErrors } from '../testing/jsonSchema'
import { createRelayMetrics } from '../metrics'

/** The K-launch contract's own published schema (contracts/proxy-v2/schema). */
const schema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-launch-proxy-schema.json'), 'utf8'))
/**
 * The node-network contract's schema of the final D16 build: the audit-fix build with the deposit
 * admission window, reject votes from relayer accounts, own-funds returns whose attestation names the
 * shield's control note and Merkle root, and the churn of the active set with the fixes of its review
 * (contract-k-audit-fixes build record D16r in 68c525a, WASM source d9bfdf9, proxy 75f4397f…446f);
 * byte for byte the contract's own schema (contracts/proxy/schema/redacted-proxy.json).
 */
const networkSchema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-network-d16-proxy-schema.json'), 'utf8'))
const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const operator = thor(1)
const signers = [thor(1), thor(2), thor(3), thor(4)]
const HEX_KEY = '0'.repeat(63) + '5'

const key = async (hex = HEX_KEY) => toBase64(await attestationPublicKey(parseAttestationPrivateKey(hex)))

/** A contract-shaped node record (NodeResponse JSON of the D16 build: an active member that is ready). */
const nodeJson = (overrides: Record<string, unknown> = {}, pubkey = '') => ({
  operator, active: true, standby: false, ready: true, active_since: 100, status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' },
  attestation_pubkey: pubkey, relayers: signers.slice(1).map(address => ({ address, linked: true })),
  endpoint: 'https://node.example/private-api', registered_height: 100, last_active_height: 27_990_000,
  ...overrides,
})
/** A contract-shaped `admission_config` answer (docs/relayer-nodes.md "Queries"). */
const admissionJson = (overrides: Record<string, unknown> = {}) => ({
  admission_delay_blocks: 1_200, incident_delay_blocks: 14_400, effective_delay_blocks: 1_200, pending_update: null,
  incident_mode: false, incident_mimir: false, incident_guardian_until: null, admission_paused: false, pending_count: 1,
  next_release_height: 29_000, active_nodes: 3, reject_threshold: 2, max_admissions_per_call: 20, max_reject_reason_bytes: 256,
  update_notice_blocks: 14_400, max_admission_delay_blocks: 14_400, min_incident_delay_blocks: 7_200, max_incident_delay_blocks: 43_200,
  // D12: the DAO flag of own-funds returns and whether the fast path is open now.
  own_funds_fast_path: true, own_funds_fast_path_open: true,
  ...overrides,
})
/**
 * A contract-shaped `churn_status` answer of the D16 build (docs/relayer-nodes.md "Queries"): the launch parameters, 4,400 blocks before the
 * next churn is due, from the height the node tests read at (27,995,000).
 */
const churnJson = (overrides: Record<string, unknown> = {}) => ({
  params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, pending_update: null,
  last_churn_height: 27_985_000, next_churn_height: 27_999_400, due: false, active_nodes: 3, standby_nodes: 1,
  max_active_nodes: 100, max_rotation_exits: 7, max_standby_scan: 64, update_notice_blocks: 14_400, min_target_active: 3,
  min_churn_interval_blocks: 2_400, max_churn_interval_blocks: 201_600, min_ready_window_blocks: 1_200, max_ready_window_blocks: 14_400,
  ...overrides,
})
const registryJson = (overrides: Record<string, unknown> = {}) => ({
  params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 },
  pending_bond_update: null, total_bonded: { denom: 'rune', amount: '1000000000000' },
  last_activity_height: 27_990_000, emergency_exit_height: 28_090_800, emergency_exit_open: false,
  max_attestation_validity_blocks: 600, max_node_relayers: 16, bond_update_notice_blocks: 14_400,
  ...overrides,
})

test('node execute messages match the contract schema exactly', async () => {
  const pubkey = await key()
  const messages = [
    registerNodeMsg({ attestationPubkey: pubkey, relayers: signers.slice(1), endpoint: 'https://node.example', operator }),
    registerNodeMsg({ attestationPubkey: pubkey, relayers: [], endpoint: '' }),
    bondNodeMsg(),
    updateNodeMsg({ attestationPubkey: pubkey }),
    updateNodeMsg({ relayers: [thor(9)], endpoint: 'https://other.example', operator }),
    setOperatorMsg(operator), setOperatorMsg(null),
    heartbeatMsg(), unbondNodeMsg(), claimNodeBondMsg(),
  ]
  for (const message of messages) assert.deepEqual(contractSchemaErrors(schema, 'execute', message), [], JSON.stringify(message))
  assert.deepEqual(messages[0], { node: { register: {
    attestation_pubkey: pubkey, relayers: signers.slice(1), endpoint: 'https://node.example',
  } } })
  assert.deepEqual(messages[3], { node: { update: { attestation_pubkey: pubkey } } })
  assert.deepEqual(messages[6], { node: { set_operator: { operator: null } } })
  assert(isHeartbeatMsg(heartbeatMsg()))
  for (const other of [unbondNodeMsg(), { node: { heartbeat: { extra: 1 } } }, { node: { heartbeat: {} }, extra: {} }, null]) {
    assert.equal(isHeartbeatMsg(other), false)
  }
  for (const query of [nodeRegistryQuery(), nodeQuery(operator), nodesQuery(), nodesQuery(operator, 50),
    depositAttestationDigestQuery({ node: operator, depositor: thor(7), amount: { denom: 'rune', amount: '5' }, commitment: '0'.repeat(63) + '1', expiryHeight: 9 })]) {
    assert.deepEqual(contractSchemaErrors(schema, 'query', query), [], JSON.stringify(query))
  }
})

test('node messages, queries and responses match the node-network contract schema (k-network)', async () => {
  const pubkey = await key()
  const messages = [
    registerNodeMsg({ attestationPubkey: pubkey, relayers: signers.slice(1), endpoint: 'https://node.example', operator }),
    bondNodeMsg(), updateNodeMsg({ attestationPubkey: pubkey }), setOperatorMsg(operator), setOperatorMsg(null),
    heartbeatMsg(), unbondNodeMsg(), claimNodeBondMsg(), claimNodeRewardsMsg(), rebondNodeMsg(),
    openDelegationMsg(500), closeDelegationMsg(), evictNodeMsg(thor(9)), claimUndelegatedMsg(operator), claimUndelegatedMsg(operator, thor(8)),
    mimirVoteMsg('pause_deposits', 1), mimirVoteMsg('strict_screening', null), mimirVoteMsg('deposit_cap', 250), mimirTallyMsg('deposit_cap'),
  ]
  for (const message of messages) assert.deepEqual(contractSchemaErrors(networkSchema, 'execute', message), [], JSON.stringify(message))
  for (const query of [nodeRegistryQuery(), nodeQuery(operator), nodesQuery(operator, 50), nodeMimirQuery(), depositStatusQuery(),
    depositAttestationDigestQuery({ node: operator, depositor: thor(7), amount: { denom: 'rune', amount: '5' }, commitment: '0'.repeat(63) + '1', expiryHeight: 9, degraded: true }),
    { node_rewards: { address: operator } }, { node_invites: { start_after: null, limit: 50 } }]) {
    assert.deepEqual(contractSchemaErrors(networkSchema, 'query', query), [], JSON.stringify(query))
  }
  const coin = { denom: 'rune', amount: '1000000000000' }
  const registry = registryJson({
    pending_bond_update: { amount: '2000000000000', activation_height: 28_000_000, denom: 'tcy', grace_blocks: 100_800 },
    active_status_nodes: 3, admission: 'invite_only', bonded: [coin], delegated: { denom: 'rune', amount: '0' },
    delegation_enabled: false, max_active_nodes: 100, legacy_bond: { bond: coin, valid_until_height: 28_100_800 },
    target_active: 21, standby_nodes: 2,
  })
  const node = nodeJson({ released_bond: { amount: { denom: 'tcy', amount: '5' }, claimable_height: 28_200_000 } }, pubkey)
  const mimir = { values: [{ key: 'pause_deposits', value: 0 }, { key: 'strict_screening', value: 1 }, { key: 'deposit_cap', value: 0 }],
    min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 }
  const status = { open: false, emergency_exit_open: false, guardian_paused_until: 28_000_100, mimir_paused: false, strict_screening: true,
    deposit_cap: 0, deposits_in_window: 0, window_blocks: 600 }
  const rewards = { address: operator, claimable: [coin], presence: { epoch: 5, ended: false, share: [{ denom: 'rune', amount: '7' }] } }
  for (const [name, value] of [['node_registry', registry], ['node', node], ['node_mimir', mimir], ['deposit_status', status],
    ['node_rewards', rewards], ['node_invites', { admission: 'open', invites: [] }]] as Array<[string, unknown]>) {
    assert.deepEqual(contractSchemaErrors(networkSchema, `responses.${name}`, value), [], name)
  }
  // The node reads every one of them (extra fields are forward compatible).
  assert.equal(parseNodeRegistry(registry).params.bond.denom, 'rune')
  assert.equal(parseNodeRecord(node).active, true)
  // A build without the D2/D10 switches reads them as 0.
  assert.deepEqual(parseNodeMimir(mimir), { pause_deposits: 0, strict_screening: 1, deposit_cap: 0, pause_registrations: 0, incident_mode: 0 })
  assert.equal(parseDepositStatus(status).guardian_paused_until, 28_000_100)
  assert.equal(parseNodeRewards(rewards).claimable[0].amount, '1000000000000')
})

test('D2/D10 node mimir: pause_registrations and incident_mode are read, voted and shown; an unknown key still refuses', () => {
  // The reviewed build's answer carries all five keys (docs/relayer-nodes.md "Queries").
  const mimir = { values: [{ key: 'pause_deposits', value: 0 }, { key: 'strict_screening', value: 0 }, { key: 'deposit_cap', value: 50 },
    { key: 'pause_registrations', value: 1 }, { key: 'incident_mode', value: 1 }], min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 }
  assert.deepEqual(contractSchemaErrors(networkSchema, 'responses.node_mimir', mimir), [])
  assert.deepEqual(parseNodeMimir(mimir), { pause_deposits: 0, strict_screening: 0, deposit_cap: 50, pause_registrations: 1, incident_mode: 1 })
  // A switch this software does not know is never silently ignored.
  for (const values of [[{ key: 'pause_withdrawals', value: 1 }], [{ key: 'incident_mode', value: -1 }], [{ key: 'pause_registrations', value: '1' }]]) {
    assert.throws(() => parseNodeMimir({ ...mimir, values }), /Invalid node mimir response/)
  }
  for (const key of ['pause_registrations', 'incident_mode'] as const) {
    for (const message of [mimirVoteMsg(key, 1), mimirVoteMsg(key, 0), mimirVoteMsg(key, null), mimirTallyMsg(key)]) {
      assert.deepEqual(contractSchemaErrors(networkSchema, 'execute', message), [], JSON.stringify(message))
    }
    assert.throws(() => mimirVoteMsg(key, 2), /Invalid mimir vote/)
    assert.deepEqual(contractSchemaErrors(networkSchema, 'query', { node_mimir_votes: { key } }), [])
  }
  assert.deepEqual(mimirVoteMsg('deposit_cap', 10_000), { node: { mimir_vote: { key: 'deposit_cap', value: 10_000 } } })
  assert.throws(() => mimirVoteMsg('deposit_cap', 10_001), /Invalid mimir vote/)
})

test('pause_registrations closes the registration gate only; incident_mode closes no gate and is published as a gauge', async () => {
  const pubkey = await key()
  const metrics = createRelayMetrics()
  const base: NodeSnapshot = {
    at: Date.now(), height: 27_995_000, operator, registered: true, active: true, standby: false, status: 'active', endpoint: 'https://node.example',
    attestationPubkey: pubkey, attestationKeyMatches: true, lastActiveHeight: 27_990_000, bond: { denom: 'rune', amount: '1000000000000' },
    registry: { minimumBond: { denom: 'rune', amount: '1000000000000' }, lastActivityHeight: 27_990_000, emergencyExitHeight: 28_090_800,
      emergencyExitOpen: false, maxAttestationValidityBlocks: 600, emergencyExitBlocks: 100_800 },
    signers: signers.map(address => ({ address, linked: true, active: true })),
  }
  const snapshotWith = (mimir: Partial<NodeSnapshot['mimir'] & object>): NodeSnapshot => ({
    ...base, at: Date.now(),
    mimir: { pause_deposits: 0, strict_screening: 0, deposit_cap: 0, pause_registrations: 0, incident_mode: 0, ...mimir },
  })
  for (const [mimir, registration] of [
    [{}, true], [{ pause_registrations: 1 }, false], [{ incident_mode: 1 }, true], [{ pause_registrations: 1, incident_mode: 1 }, false],
  ] as Array<[Partial<NodeSnapshot['mimir'] & object>, boolean]>) {
    const monitor = createNodeMonitor({ read: async () => snapshotWith(mimir), intervalMs: 1_000, graceMs: 60_000,
      initial: snapshotWith(mimir), log: () => undefined, metrics })
    assert.deepEqual(monitor.registrationGate(), registration ? { open: true } : { open: false, reason: 'registrations_paused' }, JSON.stringify(mimir))
    // Relays, attestations: untouched by either switch (incident mode only lengthens the admission window).
    for (const signer of signers) assert.deepEqual(monitor.signerGate(signer), { open: true })
    assert.deepEqual(monitor.attestationGate(), { open: true })
    const { gauges } = metrics.flush()
    assert.equal(gauges['node.mimir_pause_registrations'], mimir.pause_registrations ?? 0)
    assert.equal(gauges['node.mimir_incident_mode'], mimir.incident_mode ?? 0)
  }
  // Without node mimir (K-launch) or without a reading, registration is not closed here (the signer gate closes relays then).
  const launch = createNodeMonitor({ read: async () => ({ ...base, at: Date.now() }), intervalMs: 1_000, graceMs: 60_000,
    initial: { ...base, at: Date.now() }, log: () => undefined })
  assert.deepEqual(launch.registrationGate(), { open: true })
  const unknown = createNodeMonitor({ read: async () => { throw new Error('down') }, intervalMs: 1_000, graceMs: 1_000, log: () => undefined })
  assert.deepEqual(unknown.registrationGate(), { open: true })
  assert.deepEqual(unknown.signerGate(signers[0]), { open: false, reason: 'node_state_unknown' })
})

test('node message builders refuse what the contract would refuse', async () => {
  const pubkey = await key()
  assert.throws(() => updateNodeMsg({}), /at least one field/)
  // relayers.rs validate_endpoint (D2): an https origin clients can put into an allow-list or a CSP as it is.
  for (const endpoint of ['http://node.example', 'https://', 'https://has space', `https://${'a'.repeat(250)}`, 'ftp://x',
    'https://Node.example', 'https://user@node.example', 'https://user:pw@node.example', 'https://node.example?x=1',
    'https://node.example/api?x=1', 'https://node.example/#top', 'https://*.example', 'https://node.example.',
    'https://node..example', 'https://-node.example', 'https://node-.example', `https://${'a'.repeat(64)}.example`,
    'https://node.example:0', 'https://node.example:080', 'https://node.example:65536', 'https://node.example:', 'https://node.example:1:2',
    'https://node.example/a%20b', "https://node.example/it's", 'https://node.example/"x"', 'https://node_x.example', 'https://nöde.example',
    `https://${Array.from({ length: 64 }, () => 'abc').join('.')}`,
    `https://node.example/${'p'.repeat(256 - 'https://node.example/'.length + 1)}`]) {
    assert.equal(isValidNodeEndpoint(endpoint), false, endpoint)
    assert.throws(() => registerNodeMsg({ attestationPubkey: pubkey, relayers: [], endpoint }), /endpoint/)
  }
  for (const endpoint of ['', 'https://node.example', 'https://node.example/private-api', 'https://a-b.c1.example:8443/x_y~z.v1/',
    'https://localhost:1', 'https://1.2.3.4:65535', 'https://node.example/API/Path', `https://node.example/${'p'.repeat(256 - 'https://node.example/'.length)}`]) {
    assert(isValidNodeEndpoint(endpoint), endpoint)
  }
  for (const relayers of [[operator], [thor(2), thor(2)], Array.from({ length: 17 }, (_, index) => thor(10 + index)),
    ['cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'], [thor(2).toUpperCase()]]) {
    assert.throws(() => validateNodeRelayers(relayers, operator), /relayers/)
  }
  assert.throws(() => registerNodeMsg({ attestationPubkey: toBase64(new Uint8Array(33).fill(4)), relayers: [], endpoint: '' }), /public key/)
  assert.throws(() => setOperatorMsg('thor1invalid'), /operator/)
})

test('node query responses are parsed as the contract serializes them', async () => {
  const pubkey = await key()
  // The K-launch contract's records have no standby, ready or active_since: the D16 build's do (and it is read the same way).
  const { standby: _standby, ready: _ready, active_since: _activeSince, ...launchNode } = nodeJson({}, pubkey)
  for (const [name, value] of [['node_registry', registryJson()], ['node', launchNode], ['node', null],
    ['nodes', { nodes: [launchNode] }]] as Array<[string, unknown]>) {
    assert.deepEqual(contractSchemaErrors(schema, `responses.${name}`, value), [], name)
  }
  for (const [name, value] of [['node', nodeJson({}, pubkey)], ['node', nodeJson({ active: false, standby: true, ready: false, active_since: null }, pubkey)],
    ['nodes', { nodes: [nodeJson({}, pubkey)] }], ['active_nodes', { nodes: [nodeJson({}, pubkey)] }]] as Array<[string, unknown]>) {
    assert.deepEqual(contractSchemaErrors(networkSchema, `responses.${name}`, value), [], name)
  }
  const registry = parseNodeRegistry(registryJson({ pending_bond_update: { amount: '2000000000000', activation_height: 28_000_000 } }))
  assert.deepEqual(registry.pending_bond_update, { amount: '2000000000000', activation_height: 28_000_000 })
  assert.equal(registry.params.bond.denom, 'rune')
  const node = parseNodeRecord(nodeJson({ status: { unbonding: { claimable_height: 30_000_000 } }, active: false }, pubkey))
  assert.deepEqual(node.status, { kind: 'unbonding', claimable_height: 30_000_000 })
  assert.equal(parseOptionalNodeRecord(null), undefined)
  // Forward compatible: a later contract may add fields (rewards, admission, mimir).
  assert.equal(parseNodeRecord({ ...nodeJson({}, pubkey), rewards: { denom: 'rune', amount: '5' } }).active, true)
  // A record written under an earlier build's endpoint rule (a migrated instance) is still read.
  assert.equal(parseNodeRecord(nodeJson({ endpoint: 'https://Node.Example/api?v=1' }, pubkey)).endpoint, 'https://Node.Example/api?v=1')
  for (const bad of [
    nodeJson({ active: 'yes' }, pubkey), nodeJson({ status: { paused: {} } }, pubkey), nodeJson({ endpoint: 'http://x' }, pubkey),
    nodeJson({ relayers: [{ address: 'x', linked: true }] }, pubkey), nodeJson({}, 'AAAA'), nodeJson({ bond: { denom: 'rune', amount: '-1' } }, pubkey),
    nodeJson({ last_active_height: -1 }, pubkey),
  ]) assert.throws(() => parseNodeRecord(bad), /Invalid/)
  assert.throws(() => parseNodeRegistry(registryJson({ emergency_exit_open: 'false' })), /Invalid/)
  assert(signerLinked(node, operator))
  assert(signerLinked(node, signers[1]))
  assert.equal(signerLinked({ ...node, relayers: [{ address: signers[1], linked: false }] }, signers[1]), false)
})

/** A mocked query client answering like the K contract. */
const fakeClient = (state: { height: number; registry: unknown; nodes: Record<string, unknown>; failNext?: number; hang?: boolean; mimir?: unknown; depositStatus?: unknown; epochBlocks?: number; churn?: unknown }) => ({
  async getHeight() { return state.height },
  async queryContractSmart(_contract: string, query: Record<string, Record<string, unknown>>) {
    if (state.hang) return new Promise(() => undefined)
    if (state.failNext && state.failNext-- > 0) throw new Error('Bad status on response: 503')
    if ('node_registry' in query) return state.registry
    if ('node' in query) return state.nodes[query.node.address as string] ?? null
    if ('node_mimir' in query && state.mimir) return state.mimir
    if ('deposit_status' in query && state.depositStatus) return state.depositStatus
    if ('node_reward_pool' in query && state.epochBlocks) return { epoch_blocks: state.epochBlocks, current_epoch: 1, pool: [], held: [] }
    if ('churn_status' in query && state.churn) return state.churn
    // What a K-launch contract answers for a query it does not have.
    throw new Error(`Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant \`${Object.keys(query)[0]}\``)
  },
})

test('queries a contract answers it does not have are asked again every time, never dropped for good (audit)', async () => {
  let asked = 0
  let epochs = 0
  const reader = nodeChainReaderFromClient({
    async getHeight() { return 1 },
    async queryContractSmart(_contract: string, query: Record<string, unknown>) {
      asked++
      if ('node_reward_pool' in query && epochs++ > 0) return { epoch_blocks: 14_400, current_epoch: 1, pool: [], held: [] }
      throw new Error(`Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant \`${Object.keys(query)[0]}\``)
    },
  } as never, { proxyContract: thor(99, 32) })
  for (let round = 0; round < 3; round++) {
    assert.equal(await reader.mimir(), undefined)
    assert.equal(await reader.depositStatus(), undefined)
  }
  assert.equal(asked, 6)
  // The reward epoch is a code constant: absent is asked again, a value read is kept.
  assert.equal(await reader.rewardEpochBlocks!(), undefined)
  assert.equal(await reader.rewardEpochBlocks!(), 14_400)
  assert.equal(await reader.rewardEpochBlocks!(), 14_400)
  assert.equal(asked, 8)
})

test('the chain reader retries one transient failure and bounds every read', async () => {
  const pubkey = await key()
  const state = { height: 27_995_000, registry: registryJson(), nodes: { [operator]: nodeJson({}, pubkey) }, failNext: 1, hang: false }
  const reader = nodeChainReaderFromClient(fakeClient(state) as never, { proxyContract: thor(99, 32), retryDelayMs: 1, timeoutMs: 200 })
  assert.equal((await reader.registry()).emergency_exit_open, false)
  state.failNext = 2
  await assert.rejects(reader.registry(), /503/)
  state.hang = true
  await assert.rejects(reader.node(operator), NodeReadTimeoutError)
})

const snapshotFor = async (overrides: { node?: Record<string, unknown> | null; registry?: Record<string, unknown>; localKey?: string; mimir?: unknown; depositStatus?: unknown; epochBlocks?: number; churn?: unknown } = {}) => {
  const pubkey = await key()
  const nodes: Record<string, unknown> = {}
  if (overrides.node !== null) {
    const record = nodeJson(overrides.node ?? {}, pubkey)
    nodes[operator] = record
    for (const relayer of record.relayers as Array<{ address: string }>) nodes[relayer.address] = record
  }
  const reader = nodeChainReaderFromClient(fakeClient({ height: 27_995_000, registry: registryJson(overrides.registry), nodes, mimir: overrides.mimir,
    depositStatus: overrides.depositStatus, epochBlocks: overrides.epochBlocks, churn: overrides.churn }) as never,
    { proxyContract: thor(99, 32) })
  return readNodeSnapshot({ reader, operator, signers, attestationPubkey: overrides.localKey ?? pubkey, clock: () => 1_000 })
}

test('the startup gate needs an active node, every signer linked and the registered attestation key', async () => {
  const ready = await snapshotFor()
  assert.deepEqual(nodeProblems(ready), [])
  assert.doesNotThrow(() => assertNodeReady(ready))
  assert.deepEqual(ready.signers.map(signer => signer.active), [true, true, true, true])
  assert.deepEqual(nodeProblems(await snapshotFor({ node: null })), ['the operator has no node record'])
  const inactive = await snapshotFor({ node: { active: false, status: { unbonding: { claimable_height: 30_000_000 } } } })
  assert.match(nodeProblems(inactive)[0], /not active \(status unbonding/)
  const unlinked = await snapshotFor({ node: { relayers: [{ address: signers[1], linked: true }, { address: signers[2], linked: false }] } })
  assert.deepEqual(nodeProblems(unlinked), [
    'signer s2 is not the operator or a linked relayer of this node',
    'signer s3 is not the operator or a linked relayer of this node',
  ])
  const otherKey = await snapshotFor({ localKey: await key('0'.repeat(63) + '6') })
  assert.deepEqual(nodeProblems(otherKey), ['the registered attestation key differs from the local attestation key'])
  assert.throws(() => assertNodeReady(unlinked), /Relayer node is not ready: signer s2/)
  // Addresses never appear in the reasons (signers by index only).
  assert(!nodeProblems(unlinked).join(' ').includes('thor1'))
})

test('the node monitor closes a signer that is no longer linked, keeps a verified reading for its grace period, then closes', async () => {
  let now = 1_000
  const logs: string[] = []
  let snapshot: NodeSnapshot = await snapshotFor()
  let fail = false
  const monitor = createNodeMonitor({
    read: async () => { if (fail) throw new Error('rpc down'); return { ...snapshot, at: now } },
    intervalMs: 15_000, graceMs: 60_000, clock: () => now, log: line => logs.push(line), metrics: createRelayMetrics(),
  })
  await monitor.refresh()
  assert.deepEqual(monitor.signerGate(signers[2]), { open: true })
  assert.deepEqual(monitor.attestationGate(), { open: true })
  snapshot = await snapshotFor({ node: { relayers: [{ address: signers[1], linked: true }, { address: signers[2], linked: false }, { address: signers[3], linked: true }] } })
  await monitor.refresh()
  assert.deepEqual(monitor.signerGate(signers[2]), { open: false, reason: 'node_inactive' })
  assert.deepEqual(monitor.signerGate(signers[1]), { open: true })
  assert.match(logs.at(-1)!, /signer s2 is not the operator or a linked relayer/)
  snapshot = await snapshotFor({ registry: { emergency_exit_open: true } })
  await monitor.refresh()
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'emergency_exit_open' })
  assert.deepEqual(monitor.signerGate(signers[2]), { open: true }, 'nodes keep relaying while the exit is open')
  snapshot = await snapshotFor({ localKey: await key('0'.repeat(63) + '6') })
  await monitor.refresh()
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'attestation_key_mismatch' })
  // k-network node mimir: paused deposits close attestations, never relays.
  snapshot = await snapshotFor({ mimir: { values: [{ key: 'pause_deposits', value: 1 }, { key: 'strict_screening', value: 0 }, { key: 'deposit_cap', value: 0 }], min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 } })
  await monitor.refresh()
  assert.deepEqual(snapshot.mimir, { pause_deposits: 1, strict_screening: 0, deposit_cap: 0, pause_registrations: 0, incident_mode: 0 })
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'deposits_paused' })
  assert.deepEqual(monitor.signerGate(signers[1]), { open: true })
  assert.equal((await snapshotFor()).mimir, undefined, 'a K-launch contract has no node mimir')
  // k-network deposit_status: a guardian pause or a full cap window close attestations too.
  const status = (overrides: Record<string, unknown>) => ({ open: false, emergency_exit_open: false, guardian_paused_until: null,
    mimir_paused: false, strict_screening: false, deposit_cap: 0, deposits_in_window: 0, window_blocks: 600, ...overrides })
  snapshot = await snapshotFor({ depositStatus: status({ guardian_paused_until: 28_010_000 }) })
  await monitor.refresh()
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'deposits_paused' })
  snapshot = await snapshotFor({ depositStatus: status({ deposit_cap: 5, deposits_in_window: 5 }) })
  await monitor.refresh()
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'deposit_cap_reached' })
  snapshot = await snapshotFor({ depositStatus: status({ open: true, strict_screening: true }) })
  await monitor.refresh()
  assert.deepEqual(monitor.attestationGate(), { open: true })
  assert.equal(chainStrictScreening(monitor.snapshot()), true)
  assert.equal(chainStrictScreening(await snapshotFor()), false)
  snapshot = await snapshotFor()
  await monitor.refresh()
  // Gate transitions (the node-query lines are logged apart, below in their own test).
  assert.equal(logs.filter(line => !line.startsWith('Relayer node: ')).at(-1), 'Relayer node ready again')
  fail = true
  now += 30_000
  await assert.rejects(monitor.refresh())
  assert.deepEqual(monitor.signerGate(signers[0]), { open: true }, 'within the grace period')
  now += 31_000
  assert.deepEqual(monitor.signerGate(signers[0]), { open: false, reason: 'node_state_unknown' })
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'node_state_unknown' })
  assert(logs.every(line => !line.includes('thor1')))
})

test('D16 pin: the reviewed build is the final D16 proxy, and its idle-eviction window is the contract\'s 201,600 blocks, known for it alone', () => {
  assert.equal(K_NETWORK_REVIEWED_BUILD, '75f4397f58d8d46b690291e8189581f13765139cf9ad1e447a6102b8bede446f')
  // relayers.rs IDLE_EVICTION_BLOCKS is 201,600 in this build (a code constant no query names), as in the builds before it.
  assert.equal(IDLE_EVICTION_BLOCKS, 201_600)
  assert.equal(knownIdleEvictionBlocks(K_NETWORK_REVIEWED_BUILD), 201_600)
  assert.equal(knownIdleEvictionBlocks(K_NETWORK_REVIEWED_BUILD.toUpperCase()), 201_600)
  // Any other build: the contract's own check decides.
  assert.equal(knownIdleEvictionBlocks('ab'.repeat(32)), undefined)
  assert.equal(knownIdleEvictionBlocks(K_NETWORK_REVIEWED_BUILD.slice(0, 63)), undefined)
  assert.equal(knownIdleEvictionBlocks(undefined), undefined)
})

// --- D16: the churn of the active set ---------------------------------------------------------------

/** What the D16 build answers for a registered node outside the active set that has at least the minimum stake. */
const standbyRecord = { active: false, standby: true, ready: true, active_since: null }

test('D16 node records: standby, ready and active_since are read as the contract serializes them; a build without churn sends none', async () => {
  const pubkey = await key()
  const member = parseNodeRecord(nodeJson({}, pubkey))
  assert.deepEqual([member.active, member.standby, member.ready, member.active_since], [true, false, true, 100])
  const waiting = parseNodeRecord(nodeJson(standbyRecord, pubkey))
  assert.deepEqual([waiting.active, waiting.standby, waiting.ready, waiting.active_since], [false, true, true, undefined])
  // Below the minimum, in or out of the set: neither active nor standby, and not ready.
  const below = parseNodeRecord(nodeJson({ active: false, standby: false, ready: false, active_since: 100 }, pubkey))
  assert.deepEqual([below.active, below.standby, below.ready, below.active_since], [false, false, false, 100])
  // The K-launch and earlier node-network builds have none of the three: no standby, nothing said about readiness.
  const { standby: _a, ready: _b, active_since: _c, ...older } = nodeJson({}, pubkey)
  const old = parseNodeRecord(older)
  assert.deepEqual([old.active, old.standby, old.ready, old.active_since], [true, false, undefined, undefined])
  // Whatever it sends must be of the form the contract uses.
  for (const bad of [nodeJson({ standby: 'yes' }, pubkey), nodeJson({ ready: 1 }, pubkey), nodeJson({ active_since: -1 }, pubkey),
    nodeJson({ active_since: '100' }, pubkey), nodeJson({ active_since: 1.5 }, pubkey)]) assert.throws(() => parseNodeRecord(bad), /Invalid/)
  for (const [name, value] of [['node', nodeJson(standbyRecord, pubkey)], ['nodes', { nodes: [nodeJson(standbyRecord, pubkey)] }]] as Array<[string, unknown]>) {
    assert.deepEqual(contractSchemaErrors(networkSchema, `responses.${name}`, value), [], name)
  }
})

test('D16 churn_status and the crank: the query, the answer and the message match the reviewed schema; the answer is read field by field', () => {
  assert.deepEqual(churnStatusQuery(), { churn_status: {} })
  assert.deepEqual(churnMsg(), { node: { churn: {} } })
  assert.deepEqual(contractSchemaErrors(networkSchema, 'query', churnStatusQuery()), [])
  assert.deepEqual(contractSchemaErrors(networkSchema, 'query', { active_nodes: { start_after: null, limit: 100 } }), [])
  assert.deepEqual(contractSchemaErrors(networkSchema, 'execute', churnMsg()), [])
  assert.deepEqual(contractSchemaErrors(networkSchema, 'responses.churn_status', churnJson()), [])
  assert.deepEqual(contractSchemaErrors(networkSchema, 'responses.churn_status', churnJson({ pending_update: {
    params: { target_active: 30, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, activation_height: 28_100_000 } })), [])
  assert.deepEqual(parseChurnStatus(churnJson()), {
    params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 },
    last_churn_height: 27_985_000, next_churn_height: 27_999_400, due: false, active_nodes: 3, standby_nodes: 1,
  })
  assert.equal(parseChurnStatus(churnJson({ due: true })).due, true)
  // Forward compatible: a later build may add fields.
  assert.equal(parseChurnStatus({ ...churnJson(), later: 1 }).params.ready_window_blocks, 4_800)
  for (const bad of [null, [], {}, churnJson({ due: 'false' }), churnJson({ params: null }), churnJson({ params: { target_active: 21, churn_interval_blocks: 14_400 } }),
    churnJson({ params: { target_active: 0, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 } }),
    churnJson({ params: { target_active: 21, churn_interval_blocks: 0, ready_window_blocks: 4_800 } }),
    churnJson({ params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 0 } }),
    churnJson({ last_churn_height: -1 }), churnJson({ next_churn_height: '27999400' }), churnJson({ active_nodes: 1.5 }), churnJson({ standby_nodes: undefined })]) {
    assert.throws(() => parseChurnStatus(bad), /Invalid/, JSON.stringify(bad))
  }
  // The crank is exactly this message: nothing added, nothing else of the node's messages, nothing wrapped.
  assert(isChurnMsg(churnMsg()))
  for (const other of [heartbeatMsg(), unbondNodeMsg(), { node: { churn: { extra: 1 } } }, { node: { churn: {} }, extra: {} }, { node: { churn: {}, heartbeat: {} } },
    { churn: {} }, { node: { apply_churn_update: {} } }, { node: {} }, null, [], 'churn']) {
    assert.equal(isChurnMsg(other), false, JSON.stringify(other))
  }
  assert.equal(nodeServiceMessageOf(churnMsg()), 'churn')
  assert.equal(nodeServiceMessageOf({ node: { churn: { extra: 1 } } }), undefined)
  assert.equal(nodeServiceMessageOf(heartbeatMsg()), 'heartbeat')
  assert.equal(CHURN_NOT_DUE_TEXT, 'the churn runs once per interval')
})

test('D16 startup gate: a registered node on standby may start and stand by; unregistered, below the minimum or with an unlinked signer it may not', async () => {
  const waiting = await snapshotFor({ node: standbyRecord, churn: churnJson() })
  assert.deepEqual([waiting.active, waiting.standby, waiting.ready, waiting.activeSince], [false, true, true, undefined])
  assert.equal(waiting.churn?.next_churn_height, 27_999_400)
  assert.deepEqual(waiting.signers.map(signer => [signer.linked, signer.active]), [[true, false], [true, false], [true, false], [true, false]],
    'linked, but no signer of a standby node is active')
  assert.deepEqual(nodeProblems(waiting), [])
  assert.doesNotThrow(() => assertNodeReady(waiting))
  // The rest of the gate is the same: every signer linked, the registered key the local one.
  const unlinked = await snapshotFor({ node: { ...standbyRecord, relayers: [{ address: signers[1], linked: true }, { address: signers[2], linked: false }] } })
  assert.deepEqual(nodeProblems(unlinked), [
    'signer s2 is not the operator or a linked relayer of this node', 'signer s3 is not the operator or a linked relayer of this node',
  ])
  assert.deepEqual(nodeProblems(await snapshotFor({ node: standbyRecord, localKey: await key('0'.repeat(63) + '6') })),
    ['the registered attestation key differs from the local attestation key'])
  assert.deepEqual(nodeProblems(await snapshotFor({ node: null })), ['the operator has no node record'])
  // Neither a member nor a node on standby: below the minimum stake (it counts for nothing until it tops up), or not registered at all.
  const below = await snapshotFor({ node: { active: false, standby: false, ready: false, active_since: 100 } })
  assert.match(nodeProblems(below)[0], /not active \(status active, or its bond is below the minimum\)/)
  assert.throws(() => assertNodeReady(below), /Relayer node is not ready: the node is not active/)
  const unbonding = await snapshotFor({ node: { ...standbyRecord, active: false, standby: false, status: { unbonding: { claimable_height: 30_000_000 } } } })
  assert.match(nodeProblems(unbonding)[0], /not active \(status unbonding/)
  // A contract without churn answers no churn status: the reading goes without it (and the pinned build must answer it).
  assert.equal((await snapshotFor({ node: standbyRecord })).churn, undefined)
  assert((await snapshotFor({ node: standbyRecord })).absentQueries!.includes('churn_status'))
  assert.equal((await snapshotFor()).standby, false)
})

test('D16 standby: its signers and attestations are closed as standby, it opens as soon as a reading shows it active, each change logged once', async () => {
  let now = 1_000
  const logs: string[] = []
  const metrics = createRelayMetrics()
  let snapshot: NodeSnapshot = await snapshotFor({ node: standbyRecord, churn: churnJson() })
  const monitor = createNodeMonitor({ read: async () => ({ ...snapshot, at: now }), intervalMs: 15_000, graceMs: 60_000, clock: () => now,
    log: line => logs.push(line), metrics })
  // (The lines about node queries the fake contract lacks are logged apart; these are the gate's.)
  const gateLogs = () => logs.filter(line => !line.startsWith('Relayer node: '))
  await monitor.refresh()
  assert.equal(monitor.standby(), true)
  for (const signer of signers) assert.deepEqual(monitor.signerGate(signer), { open: false, reason: 'node_standby' })
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'node_standby' })
  assert.deepEqual(monitor.signerState(signers[1]), { address: signers[1], linked: true, active: false })
  assert.equal(monitor.registrationGate().open, true, 'registrations are refused with the relay, as every relay of a standby node is')
  assert.deepEqual(gateLogs(), ['Relayer node on standby: it relays, attests and votes for no one until a churn gives it a slot; its heartbeats go on'])
  const gauges = metrics.flush().gauges
  assert.deepEqual([gauges['node.active'], gauges['node.standby'], gauges['node.ready'], gauges['node.churn.next_height'], gauges['node.churn.due']],
    [0, 1, 1, 27_999_400, 0])
  // The same state again is not logged again; a signer that is not linked is not on standby, it is not part of this node.
  await monitor.refresh()
  assert.equal(gateLogs().length, 1)
  snapshot = await snapshotFor({ node: { ...standbyRecord, relayers: [{ address: signers[1], linked: true }, { address: signers[2], linked: false }, { address: signers[3], linked: true }] },
    churn: churnJson() })
  await monitor.refresh()
  assert.deepEqual(monitor.signerGate(signers[2]), { open: false, reason: 'node_inactive' })
  assert.deepEqual(monitor.signerGate(signers[1]), { open: false, reason: 'node_standby' })
  assert.match(gateLogs().at(-1)!, /^Relayer node gate: signer s2 is not the operator or a linked relayer/)
  // A churn gives it a slot: the next reading (every 15 s) opens it.
  snapshot = await snapshotFor({ churn: churnJson({ last_churn_height: 27_995_000, next_churn_height: 28_009_400 }) })
  await monitor.refresh()
  assert.equal(monitor.standby(), false)
  assert.deepEqual(monitor.signerGate(signers[2]), { open: true })
  assert.deepEqual(monitor.attestationGate(), { open: true })
  assert.equal(gateLogs().at(-1), 'Relayer node ready again', 'from a problem state')
  // Rotated out again: standby, then active (the node says which).
  snapshot = await snapshotFor({ node: standbyRecord, churn: churnJson() })
  await monitor.refresh()
  assert.equal(monitor.standby(), true)
  snapshot = await snapshotFor({ churn: churnJson() })
  await monitor.refresh()
  assert.equal(gateLogs().at(-1), 'Relayer node is active: a churn gave it a slot, it serves again')
  assert(logs.every(line => !line.includes('thor1')), 'no address in a log line')
  // A reading that is too old closes a standby node like any other.
  snapshot = await snapshotFor({ node: standbyRecord, churn: churnJson() })
  await monitor.refresh()
  now += 61_000
  assert.deepEqual(monitor.signerGate(signers[1]), { open: false, reason: 'node_state_unknown' })
  assert.equal(monitor.standby(), false, 'nothing is known: not standing by either')
})

/** A contract-shaped `wasm-churn` event, as a transaction's events show it. */
const churnEventJson = (overrides: Record<string, string> = {}, proxy = thor(99, 32)) => ({
  type: 'wasm-churn',
  attributes: Object.entries({
    _contract_address: proxy, cause: 'crank', height: '27985000', in: JSON.stringify([thor(5)]),
    out: JSON.stringify([{ operator, reason: 'oldest' }, { operator: thor(6), reason: 'not_ready' }]),
    skipped: '0', active_nodes: '3', standby_nodes: '1', next_churn_height: '27999400', ...overrides,
  }).map(([key, value]) => ({ key, value })),
})
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test('D16 the churn event of a block: the contract\'s own event, in its exact form, from a successful transaction of that block', async () => {
  const proxy = thor(99, 32)
  const parsed = parseChurnEvent(churnEventJson(), proxy)
  assert.deepEqual(parsed, { cause: 'crank', height: 27_985_000, in: [thor(5)], out: [{ operator, reason: 'oldest' }, { operator: thor(6), reason: 'not_ready' }] })
  for (const reason of ['not_ready', 'under_stake', 'oldest', 'lowest_stake', 'over_target']) {
    assert.equal(parseChurnEvent(churnEventJson({ out: JSON.stringify([{ operator, reason }]) }), proxy)?.out[0].reason, reason)
  }
  assert.equal(parseChurnEvent(churnEventJson({ cause: 'target_lowered' }), proxy)?.cause, 'target_lowered')
  // Not this contract's, not this event, not this form: nothing is read from it.
  const bads = [
    parseChurnEvent(churnEventJson({}, thor(98, 32)), proxy), parseChurnEvent({ ...churnEventJson(), type: 'wasm-heartbeat' }, proxy),
    parseChurnEvent(churnEventJson({ cause: 'other' }), proxy), parseChurnEvent(churnEventJson({ height: '0' }), proxy),
    parseChurnEvent(churnEventJson({ height: '-1' }), proxy), parseChurnEvent(churnEventJson({ height: '1.5' }), proxy),
    parseChurnEvent(churnEventJson({ height: '9999999999999999' }), proxy), parseChurnEvent(churnEventJson({ in: 'not json' }), proxy),
    parseChurnEvent(churnEventJson({ in: JSON.stringify({}) }), proxy), parseChurnEvent(churnEventJson({ in: JSON.stringify(['thor1nope']) }), proxy),
    parseChurnEvent(churnEventJson({ out: JSON.stringify([{ operator, reason: 'because' }]) }), proxy),
    parseChurnEvent(churnEventJson({ out: JSON.stringify([operator]) }), proxy),
    parseChurnEvent(churnEventJson({ in: JSON.stringify(Array.from({ length: 257 }, () => thor(5))) }), proxy),
    parseChurnEvent(churnEventJson({ in: JSON.stringify([thor(5)]).padEnd(70_000, ' ') }), proxy),
    parseChurnEvent({ type: 'wasm-churn', attributes: [] }, proxy),
  ]
  assert.deepEqual(bads, bads.map(() => undefined))

  // The reader asks one block for its transaction results.
  const asked: number[] = []
  let results: Array<{ code: number; events: unknown[] }> = [{ code: 0, events: [{ type: 'transfer', attributes: [] }, churnEventJson()] }]
  let answerHeight: number | undefined
  const client = {
    async getHeight() { return 27_995_000 },
    async queryContractSmart() { throw new Error('not used') },
    forceGetCometClient: () => ({ async blockResults(height: number) { asked.push(height); return { height: answerHeight ?? height, results } } }),
  }
  const reader = nodeChainReaderFromClient(client as never, { proxyContract: proxy })
  assert.deepEqual(await reader.churnEvent!(27_985_000), parseChurnEvent(churnEventJson(), proxy))
  assert.deepEqual(asked, [27_985_000])
  // A failed transaction, another contract's event, another height's event, a migration: none is the crank that ran at this height.
  results = [{ code: 5, events: [churnEventJson()] }, { code: 0, events: [churnEventJson({}, thor(98, 32)), churnEventJson({ height: '27985001' }), churnEventJson({ cause: 'migration' })] }]
  assert.equal(await reader.churnEvent!(27_985_000), undefined)
  results = []
  assert.equal(await reader.churnEvent!(27_985_000), undefined)
  // A block that answers another height, or a request that is no height, is an error; a client without block results offers none.
  answerHeight = 27_985_001
  await assert.rejects(reader.churnEvent!(27_985_000), /another height/)
  await assert.rejects(reader.churnEvent!(0), /Invalid churn height/)
  const { forceGetCometClient: _comet, ...withoutBlocks } = client
  assert.equal(await nodeChainReaderFromClient(withoutBlocks as never, { proxyContract: proxy }).churnEvent!(27_985_000), undefined)
})

test('D16 the monitor reads the latest churn event once per churn height, beside the readings; a block it cannot read changes nothing', async () => {
  let now = 1_000
  const logs: string[] = []
  const metrics = createRelayMetrics()
  let snapshot: NodeSnapshot = await snapshotFor({ node: standbyRecord, churn: churnJson() })
  const asked: number[] = []
  const events = new Map<number, ReturnType<typeof parseChurnEvent> | 'unreadable' | 'throws'>()
  const monitor = createNodeMonitor({
    read: async () => ({ ...snapshot, at: now }), intervalMs: 15_000, graceMs: 600_000, clock: () => now, log: line => logs.push(line), metrics,
    churnEvent: height => {
      asked.push(height)
      const event = events.get(height)
      if (event === 'throws') throw new Error('not even a promise')
      if (event === 'unreadable') return Promise.reject(new Error('height 27985000 is not available'))
      return Promise.resolve(event ?? undefined)
    },
  })
  events.set(27_985_000, { cause: 'crank', height: 27_985_000, in: [thor(5)], out: [{ operator, reason: 'lowest_stake' }] })
  assert.equal(monitor.lastMove(), undefined)
  await monitor.refresh()
  await settle()
  // The reading does not wait for it; the node moved out at that churn, and the event says why.
  assert.deepEqual(monitor.lastMove(), { height: 27_985_000, to: 'standby', reason: 'lowest_stake' })
  await monitor.refresh()
  await monitor.refresh()
  await settle()
  assert.deepEqual(asked, [27_985_000], 'once per churn height')
  // A later churn that names other nodes only: this node's last move is still the one before.
  events.set(27_999_400, { cause: 'crank', height: 27_999_400, in: [thor(5)], out: [{ operator: thor(6), reason: 'oldest' }] })
  snapshot = await snapshotFor({ node: standbyRecord, churn: churnJson({ last_churn_height: 27_999_400, next_churn_height: 28_013_800 }) })
  await monitor.refresh()
  await settle()
  assert.deepEqual(asked, [27_985_000, 27_999_400])
  assert.deepEqual(monitor.lastMove(), { height: 27_985_000, to: 'standby', reason: 'lowest_stake' })
  // A block that cannot be read: the reading and the gates go on; it is asked again after ten minutes, not before.
  events.set(28_013_800, 'unreadable')
  snapshot = await snapshotFor({ node: standbyRecord, churn: churnJson({ last_churn_height: 28_013_800, next_churn_height: 28_028_200 }) })
  await monitor.refresh()
  await settle()
  assert.deepEqual(asked.slice(2), [28_013_800])
  assert.equal(metrics.flush().counters['node.churn.event_unreadable'], 1)
  assert.equal(monitor.standby(), true)
  await monitor.refresh()
  await settle()
  assert.equal(asked.length, 3, 'not before ten minutes')
  now += 601_000
  events.set(28_013_800, { cause: 'crank', height: 28_013_800, in: [operator], out: [] })
  await monitor.refresh()
  await settle()
  assert.deepEqual(monitor.lastMove(), { height: 28_013_800, to: 'active' })
  assert.deepEqual(asked.slice(3), [28_013_800])
  // A hook that throws before it returns a promise changes nothing either; a block with no churn event is not asked again.
  events.set(28_028_200, 'throws')
  snapshot = await snapshotFor({ node: standbyRecord, churn: churnJson({ last_churn_height: 28_028_200, next_churn_height: 28_042_600 }) })
  await monitor.refresh()
  await settle()
  assert.equal(monitor.snapshot()?.churn?.last_churn_height, 28_028_200)
  now += 601_000
  events.set(28_028_200, undefined as never)
  await monitor.refresh()
  await monitor.refresh()
  await settle()
  assert.deepEqual(asked.slice(4), [28_028_200, 28_028_200])
  // Without the hook (a reader that cannot read blocks) there is no move to show, and nothing is asked.
  const plain = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, clock: () => now })
  await plain.refresh()
  assert.equal(plain.lastMove(), undefined)
  assert(logs.every(line => !line.includes('thor1')))
})

test('heartbeats are sent when due, only while serving, through linked signers in turn', async () => {
  let snapshot: NodeSnapshot = await snapshotFor()
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, clock: () => 1_000 })
  await monitor.refresh()
  const sent: string[] = []
  let failing = false
  const logs: string[] = []
  let serving = true
  const job = createHeartbeatJob({
    monitor, heartbeatBlocks: 12_000, canServe: () => serving, log: line => logs.push(line), clock: () => 1_000,
    signers: signers.map(address => ({ address, async heartbeat() {
      if (failing) throw new Error('broadcast failed')
      sent.push(address)
      return { transactionHash: 'A'.repeat(64) }
    } })),
  })
  // Last activity 100 blocks ago, in the current reward epoch: not due.
  snapshot = { ...snapshot, height: snapshot.lastActiveHeight! + 100 }
  assert.equal(Math.floor(snapshot.height / 14_400), Math.floor(snapshot.lastActiveHeight! / 14_400))
  assert.equal(await job.tick(), 'not_due')
  // A new reward epoch (height / 14,400) without activity yet: due at once.
  const epochStart = Math.ceil((snapshot.lastActiveHeight! + 1) / 14_400) * 14_400
  snapshot = { ...snapshot, height: epochStart + 3 }
  assert.equal(await job.tick(), 'sent')
  // 12,000 blocks without activity: due in any case; signers take turns.
  snapshot = { ...snapshot, height: snapshot.lastActiveHeight! + 12_000 }
  assert.equal(await job.tick(), 'sent')
  assert.equal(await job.tick(), 'sent')
  assert.deepEqual(sent, [signers[0], signers[1], signers[2]])
  serving = false
  assert.equal(await job.tick(), 'not_serving')
  serving = true
  failing = true
  assert.equal(await job.tick(), 'failed')
  assert(logs.some(line => /heartbeat failed/.test(line)))
  // Alerts when node activity lags by more than 28,800 blocks.
  snapshot = { ...snapshot, height: snapshot.registry.lastActivityHeight + 30_000 }
  failing = false
  await job.tick()
  assert(logs.some(line => /no node relayed or sent a heartbeat for 30000 blocks/.test(line)))
  assert(logs.every(line => !line.includes('thor1')))
  // An inactive node never sends one.
  snapshot = { ...(await snapshotFor({ node: { active: false } })), height: 99_999_999 }
  assert.equal(await job.tick(), 'not_serving')
  assert.throws(() => createHeartbeatJob({ monitor, signers: [], heartbeatBlocks: 12_000 }), /heartbeat settings/)
  assert.throws(() => createHeartbeatJob({ monitor, signers: [{ address: operator, heartbeat: async () => ({ transactionHash: '' }) }], heartbeatBlocks: 20_000 }), /heartbeat settings/)
})

test('heartbeats follow the contract\'s own windows: half its emergency-exit window at most, and its reward epoch', async () => {
  // An instance with short windows (a test build): emergency exit after 400 blocks, 30-block reward epochs.
  let snapshot: NodeSnapshot = await snapshotFor({
    registry: { params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 40, emergency_exit_blocks: 400 } }, epochBlocks: 30,
  })
  assert.equal(snapshot.registry.emergencyExitBlocks, 400)
  assert.equal(snapshot.rewardEpochBlocks, 30)
  assert.equal(heartbeatDueBlocks(4_800, 400), 200)
  assert.equal(heartbeatDueBlocks(4_800, 100_800), 4_800, 'the launch windows leave the configured interval')
  assert.equal(heartbeatDueBlocks(4_800, undefined), 4_800)
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, clock: () => 1_000 })
  await monitor.refresh()
  let sent = 0
  const job = createHeartbeatJob({ monitor, heartbeatBlocks: 4_800, clock: () => 1_000, log: () => undefined,
    signers: [{ address: operator, async heartbeat() { sent++; return { transactionHash: 'A'.repeat(64) } } }] })
  const last = 27_990_000 // 30 x 933,000: the first block of an epoch
  snapshot = { ...snapshot, lastActiveHeight: last, height: last + 29 }
  assert.equal(await job.tick(), 'not_due')
  // The next 30-block epoch: one heartbeat in it (the release's 14,400 would wait for hours here).
  snapshot = { ...snapshot, height: last + 30 }
  assert.equal(await job.tick(), 'sent')
  // Without an epoch rule, 200 blocks (half the exit window) are enough, far below the configured 4,800.
  const noEpoch = createHeartbeatJob({ monitor, heartbeatBlocks: 4_800, epochBlocks: 0, clock: () => 1_000, log: () => undefined,
    signers: [{ address: operator, async heartbeat() { sent++; return { transactionHash: 'A'.repeat(64) } } }] })
  snapshot = { ...snapshot, height: last + 199 }
  assert.equal(await noEpoch.tick(), 'not_due')
  snapshot = { ...snapshot, height: last + 200 }
  assert.equal(await noEpoch.tick(), 'sent')
  assert.equal(sent, 2)
})

test('D16 heartbeats: at most every half of the chain\'s ready window, read from it and never a number of this software\'s own', () => {
  // The launch windows: 4,800 ready window, 100,800 emergency exit; the configured 4,800 is only a ceiling now.
  assert.equal(heartbeatDueBlocks(4_800, 100_800, 4_800), 2_400)
  // The DAO moves the window (1,200 to 14,400, at most the churn interval): the heartbeat follows it.
  assert.equal(heartbeatDueBlocks(4_800, 100_800, 1_200), 600)
  assert.equal(heartbeatDueBlocks(4_800, 100_800, 2_000), 1_000)
  assert.equal(heartbeatDueBlocks(4_800, 100_800, 14_400), 4_800, 'the operator\'s own ceiling still holds')
  assert.equal(heartbeatDueBlocks(12_000, 100_800, 14_400), 7_200)
  // Every bound at once: the smallest wins; an odd window rounds down; nothing is ever below one block.
  assert.equal(heartbeatDueBlocks(4_800, 400, 4_800), 200)
  assert.equal(heartbeatDueBlocks(4_800, 400, 1_200), 200)
  assert.equal(heartbeatDueBlocks(4_800, 100_800, 4_801), 2_400)
  assert.equal(heartbeatDueBlocks(4_800, 1, 1), 1)
  // A build without churn (no window read): the rules of before.
  assert.equal(heartbeatDueBlocks(4_800, 100_800, undefined), 4_800)
  assert.equal(heartbeatDueBlocks(4_800, undefined, undefined), 4_800)
})

test('D16 heartbeat plan: the interval, the early heartbeat of an active node in a new reward epoch, and one inside the last window before each churn', () => {
  // A churn ran at 1,000,000 (the launch interval 14,400): the next is due at 1,014,400 and its last window starts at 1,009,600.
  const base = { heartbeatBlocks: 4_800, emergencyExitBlocks: 100_800, readyWindowBlocks: 4_800, nextChurnHeight: 1_014_400, epochBlocks: 14_400, active: true }
  const plan = (height: number, lastActiveHeight: number | undefined, more: Record<string, unknown> = {}) =>
    heartbeatPlan({ ...base, height, lastActiveHeight, ...more })
  // The interval is half the window: 2,400 blocks of silence.
  assert.deepEqual(plan(1_003_000, 1_002_000), { due: false, dueBlocks: 2_400 })
  assert.deepEqual(plan(1_004_400, 1_002_000), { due: true, dueBlocks: 2_400, because: 'interval' })
  assert.deepEqual(plan(1_004_399, 1_002_000), { due: false, dueBlocks: 2_400 })
  assert.equal(plan(1_003_000, undefined).because, 'interval', 'no activity at all')
  // An active node is present early in every reward epoch (1,008,000 / 14,400 = 70.0: the epoch changes at 1,008,000).
  assert.deepEqual(plan(1_008_100, 1_007_990), { due: true, dueBlocks: 2_400, because: 'epoch' })
  assert.equal(plan(1_008_100, 1_007_990, { active: false }).due, false, 'a standby heartbeat is no presence in the epoch')
  assert.equal(plan(1_008_100, 1_007_990, { epochBlocks: 0 }).due, false)
  // The last window before the due height: from 1,009,600 on, a last activity older than that is not inside it.
  assert.equal(plan(1_009_599, 1_009_000).due, false, 'the window has not begun')
  assert.deepEqual(plan(1_009_600, 1_009_000), { due: true, dueBlocks: 2_400, because: 'window' })
  assert.equal(plan(1_009_600, 1_009_600).due, false, 'a heartbeat at the first block of the window counts')
  assert.equal(plan(1_012_000, 1_009_700).due, false, 'inside the window already')
  assert.equal(plan(1_009_650, 1_009_000, { active: false }).because, 'window', 'a standby node needs one there to be a candidate')
  // The interval is half the window, so a last activity older than the window's start is also 2,400 blocks old from the middle of the
  // window on: from there the interval asks, and after the due height, before the crank runs, a heartbeat still counts at that churn.
  assert.equal(plan(1_012_000, 1_009_000).because, 'interval')
  assert.equal(plan(1_014_500, 1_009_000).because, 'interval')
  assert.equal(plan(1_014_500, 1_014_000).due, false, 'inside the window, and not 2,400 blocks old')
  assert.equal(plan(1_014_500, 1_009_000, { nextChurnHeight: 1_028_800 }).because, 'interval', 'whatever the next churn')
  assert.equal(plan(1_014_500, 1_014_000, { nextChurnHeight: 1_028_800 }).due, false, 'the next churn is far off')
  // A build without churn (nothing read from it): only the interval and the epoch.
  const { readyWindowBlocks: _window, nextChurnHeight: _due, ...noChurn } = base
  assert.deepEqual(heartbeatPlan({ ...noChurn, height: 1_009_650, lastActiveHeight: 1_009_000 }), { due: false, dueBlocks: 4_800 })
  assert.equal(heartbeatPlan({ ...noChurn, height: 1_013_800, lastActiveHeight: 1_009_000 }).because, 'interval')
})

test('D16 heartbeat job: a node on standby heartbeats from its linked signers; the cadence is half the ready window, and one lands in the last window before a churn', async () => {
  // Launch windows (read from churn_status): ready window 4,800; the next churn is due at 27,999,400, its last window starts at 27,994,600.
  let snapshot: NodeSnapshot = await snapshotFor({ node: standbyRecord, churn: churnJson() })
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, clock: () => 1_000, log: () => undefined })
  await monitor.refresh()
  const sent: string[] = []
  const logs: string[] = []
  const metrics = createRelayMetrics()
  let serving = true
  const job = createHeartbeatJob({
    monitor, canServe: () => serving, log: line => logs.push(line), clock: () => 1_000, metrics,
    signers: signers.map(address => ({ address, async heartbeat() { sent.push(address); return { transactionHash: 'A'.repeat(64) } } })),
  })
  const at = (height: number, lastActiveHeight: number, overrides: Partial<NodeSnapshot> = {}) => {
    snapshot = { ...snapshot, height, lastActiveHeight, ...overrides }
  }
  // Before the last window, 1,000 blocks after its last heartbeat: nothing to do. (The configured 4,800 is only a ceiling.)
  at(27_993_000, 27_992_000)
  assert.equal(await job.tick(), 'not_due')
  // 2,400 blocks of silence, half the chain's ready window: a heartbeat, from a linked signer although none of them is active.
  at(27_994_400, 27_992_000)
  assert.deepEqual(monitor.signerState(signers[0]), { address: signers[0], linked: true, active: false })
  assert.equal(await job.tick(), 'sent')
  assert.deepEqual(sent, [signers[0]])
  assert.match(logs.at(-1)!, /^Relayer node heartbeat sent at height 27994400 \(standby\)$/)
  // The last window begins at 27,994,600: a heartbeat of 27,994,500 is older than it, so one more goes at the first check inside it.
  at(27_994_600, 27_994_500)
  assert.equal(await job.tick(), 'sent')
  assert.deepEqual(sent, [signers[0], signers[1]], 'signers in turn')
  assert.equal(metrics.flush().counters['node.heartbeat.sent_for_churn'], 1)
  // One inside the window is enough: nothing more until the interval is up.
  at(27_996_000, 27_994_700)
  assert.equal(await job.tick(), 'not_due')
  // The churn is due and has not run: a heartbeat before it runs still counts at it, so a node without one inside the window sends it.
  at(27_999_500, 27_994_000)
  assert.equal(await job.tick(), 'sent')
  // After the churn (next due height 14,400 later) the rule waits for its window again.
  snapshot = { ...snapshot, churn: { ...snapshot.churn!, last_churn_height: 27_999_450, next_churn_height: 28_013_850, due: false } }
  at(27_999_800, 27_999_700)
  assert.equal(await job.tick(), 'not_due')
  // It sends nothing it could not serve: a link missing, screening unavailable, or a node below the minimum or not registered.
  at(28_010_000, 27_990_000)
  serving = false
  assert.equal(await job.tick(), 'not_serving')
  serving = true
  const count = sent.length
  snapshot = { ...(await snapshotFor({ node: { ...standbyRecord, relayers: [] }, churn: churnJson() })), height: 28_010_000, lastActiveHeight: 27_990_000 }
  const lonely = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, clock: () => 1_000, log: () => undefined })
  await lonely.refresh()
  const withoutLinks = createHeartbeatJob({ monitor: lonely, clock: () => 1_000, log: () => undefined, signers: [
    { address: thor(77), async heartbeat() { sent.push('unlinked'); return { transactionHash: 'A'.repeat(64) } } }] })
  assert.equal(await withoutLinks.tick(), 'not_serving')
  for (const node of [{ active: false, standby: false, ready: false, active_since: 100 }, null]) {
    snapshot = { ...(await snapshotFor({ node, churn: churnJson() })), height: 28_010_000, lastActiveHeight: 27_990_000 }
    const other = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, clock: () => 1_000, log: () => undefined })
    await other.refresh()
    const unfit = createHeartbeatJob({ monitor: other, clock: () => 1_000, log: () => undefined, signers: [
      { address: operator, async heartbeat() { sent.push('unfit'); return { transactionHash: 'A'.repeat(64) } } }] })
    assert.equal(await unfit.tick(), 'not_serving', JSON.stringify(node))
  }
  assert.equal(sent.length, count, 'none of them sent one')
  assert(logs.every(line => !line.includes('thor1')))
})

test('D16 heartbeat job: an active node keeps its early heartbeat in a reward epoch, follows a window the DAO changed, and a build without churn keeps the rules of before', async () => {
  let snapshot: NodeSnapshot = await snapshotFor({ churn: churnJson({ params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 1_200 },
    last_churn_height: 27_990_000, next_churn_height: 28_004_400 }), epochBlocks: 14_400 })
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, clock: () => 1_000, log: () => undefined })
  await monitor.refresh()
  const sent: string[] = []
  const job = createHeartbeatJob({ monitor, clock: () => 1_000, log: () => undefined,
    signers: [{ address: operator, async heartbeat() { sent.push('beat'); return { transactionHash: 'A'.repeat(64) } } }] })
  // The window is 1,200 now: a heartbeat every 600 blocks (the ceiling 4,800 and the exit window leave it alone).
  snapshot = { ...snapshot, height: 27_995_599, lastActiveHeight: 27_995_000 }
  assert.equal(await job.tick(), 'not_due')
  snapshot = { ...snapshot, height: 27_995_600 }
  assert.equal(await job.tick(), 'sent')
  // An active node is also present early in every reward epoch (27,995,000 / 14,400: the epoch changed at 27,993,600).
  snapshot = { ...snapshot, height: 27_993_700, lastActiveHeight: 27_993_599 }
  assert.equal(await job.tick(), 'sent')
  assert.equal(sent.length, 2)
  // On a build without churn nothing of D16 applies: the interval is the configured one (and the exit window's half).
  snapshot = { ...(await snapshotFor({})), height: 27_997_700, lastActiveHeight: 27_993_700 }
  assert.equal(snapshot.churn, undefined)
  assert.equal(await job.tick(), 'not_due', '4,000 blocks: below the configured 4,800')
  snapshot = { ...snapshot, height: 27_998_500 }
  assert.equal(await job.tick(), 'sent')
  assert.equal(sent.length, 3)
})

test('D16 heartbeat job: a node that is not ready says so, at most once an hour, in fixed text', async () => {
  let now = 1_000_000
  const logs: string[] = []
  let snapshot: NodeSnapshot = { ...(await snapshotFor({ node: { ...standbyRecord, ready: false }, churn: churnJson() })), height: 27_995_000, lastActiveHeight: 27_994_900 }
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 3_600_000, clock: () => now, log: () => undefined })
  await monitor.refresh()
  const job = createHeartbeatJob({ monitor, clock: () => now, log: line => logs.push(line), canServe: () => false,
    signers: [{ address: operator, async heartbeat() { return { transactionHash: 'A'.repeat(64) } } }] })
  // Screening is down, so it sends nothing, but the operator is told what it costs.
  assert.equal(await job.tick(), 'not_serving')
  assert.equal(await job.tick(), 'not_serving')
  assert.deepEqual(logs, ['Relayer node: this node is on standby and not ready (no relay or heartbeat within the ready window); it cannot take a slot at a churn until one lands'])
  now += 3_600_001
  snapshot = { ...(await snapshotFor({ node: { ready: false }, churn: churnJson() })), height: 27_995_000, lastActiveHeight: 27_994_900 }
  await monitor.refresh()
  assert.equal(await job.tick(), 'not_serving')
  assert.equal(logs.at(-1), 'Relayer node: this node is not ready (no relay or heartbeat within the ready window); a churn moves it to standby unless one lands first')
  assert.equal(logs.length, 2)
  // A ready node, and a build that does not say, are never told this.
  now += 3_600_001
  snapshot = { ...(await snapshotFor({ churn: churnJson() })), height: 27_995_000, lastActiveHeight: 27_994_900 }
  await monitor.refresh()
  assert.equal(await job.tick(), 'not_serving')
  assert.equal(logs.length, 2)
})

test('an independent digest check: the contract encoding hashed by OpenSSL', () => {
  // Same bytes as deposit_attestation.rs's test vector, hashed without this repository's encoder.
  const preimage = Buffer.concat([
    Buffer.from('0000001f', 'hex'), Buffer.from('redacted-deposit-attestation-v1'),
    Buffer.from('0000000b', 'hex'), Buffer.from('thorchain-1'),
    Buffer.from('0000000a', 'hex'), Buffer.from('thor1proxy'),
    Buffer.from('00000009', 'hex'), Buffer.from('thor1node'),
    Buffer.from('0000000e', 'hex'), Buffer.from('thor1depositor'),
    Buffer.from('00000004', 'hex'), Buffer.from('rune'),
    Buffer.from('00000000000000000000000005f5e100', 'hex'),
    Buffer.from('0'.repeat(63) + '1', 'hex'),
    Buffer.from('0000000001ab17f0', 'hex'),
  ])
  assert.equal(createHash('sha256').update(preimage).digest('hex'), '38543a636d0d876790cdcc3815d6f6419fe7ea9c95a0313815bf4e1487dda635')
})

test('shields pass the deposit switches first (k-network N5): paused or capped is refused early, with the wait', async () => {
  const open = { open: true, emergency_exit_open: false, guardian_paused_until: null, mimir_paused: false, strict_screening: false,
    deposit_cap: 0, deposits_in_window: 0, window_blocks: 600 }
  let status: unknown = open
  let reads = 0
  const gate = createShieldGate({
    depositStatus: async () => { reads++; if (status instanceof Error) throw status; return status as never },
    height: async () => 28_000_100,
  })
  const shield = [{ shield_from_subwallet: { subwallet: thor(9, 32) } }]
  await gate([{ withdraw: {} }])
  assert.equal(reads, 0, 'only a relay with a shield reads the switches')
  await gate(shield)
  // The emergency exit is no shield switch.
  status = { ...open, open: false, emergency_exit_open: true }
  await gate(shield)
  const refusedWith = async (kind: string, seconds: number) => assert.rejects(gate(shield),
    (error: unknown) => error instanceof V2ShieldsPausedError && error.kind === kind && error.retryAfterSeconds === seconds)
  status = { ...open, open: false, guardian_paused_until: 28_000_150 }
  await refusedWith('deposits_paused', 300)
  status = { ...open, open: false, guardian_paused_until: 28_043_300 }
  await refusedWith('deposits_paused', 3_600)
  status = { ...open, open: false, mimir_paused: true }
  await refusedWith('deposits_paused', 300)
  status = { ...open, open: false, deposit_cap: 5, deposits_in_window: 5 }
  await refusedWith('deposit_cap_reached', (600 - (28_000_100 % 600)) * 6)
  // K-launch (no deposit_status) or a failed read: simulation decides.
  status = undefined
  await gate(shield)
  status = new Error('rpc down')
  await gate(shield)
})

// --- node queries (audit: src/v2/node/chain.ts:optional:sticky-unsupported-query-from-error-text) ------

/** A contract whose node_mimir and deposit_status fail once with parse-error text, then demand strict screening and pause deposits. */
const flakyNodeQueries = async (failures: { mimir: number; status: number }) => {
  const pubkey = await key()
  const record = nodeJson({}, pubkey)
  const asked = { mimir: 0, status: 0 }
  const unknown = (name: string) => new Error(`Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant \`${name}\``)
  const client = {
    async getHeight() { return 27_995_000 },
    async queryContractSmart(_contract: string, query: Record<string, Record<string, unknown>>) {
      if ('node_registry' in query) return registryJson()
      if ('node' in query) return query.node.address === operator || signers.includes(query.node.address as string) ? record : null
      if ('node_mimir' in query) {
        if (asked.mimir++ < failures.mimir) throw unknown('node_mimir')
        return { values: [{ key: 'pause_deposits', value: 1 }, { key: 'strict_screening', value: 1 }, { key: 'deposit_cap', value: 0 }],
          min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 }
      }
      if ('deposit_status' in query) {
        if (asked.status++ < failures.status) throw unknown('deposit_status')
        return { open: false, emergency_exit_open: false, guardian_paused_until: null, mimir_paused: true, strict_screening: true,
          deposit_cap: 0, deposits_in_window: 0, window_blocks: 600 }
      }
      if ('node_reward_pool' in query) return { epoch_blocks: 14_400, current_epoch: 1, pool: [], held: [] }
      // The reviewed build (D10) also answers the admission window, and (D16) the churn.
      if ('admission_config' in query) return admissionJson()
      if ('churn_status' in query) return churnJson()
      throw unknown(Object.keys(query)[0])
    },
  }
  const reader = nodeChainReaderFromClient(client as never, { proxyContract: thor(99, 32) })
  return { reader, asked, pubkey }
}

test('one "unknown query" answer never drops strict screening or the deposit switches for later readings (audit)', async () => {
  const { reader, asked, pubkey } = await flakyNodeQueries({ mimir: 1, status: 1 })
  const logs: string[] = []
  const metrics = createRelayMetrics()
  const monitor = createNodeMonitor({
    read: () => readNodeSnapshot({ reader, operator, signers, attestationPubkey: pubkey }),
    intervalMs: 15_000, graceMs: 60_000, log: line => logs.push(line), metrics,
  })
  const provider = {
    // A snapshot two days old and Ozone online failing: degraded, which only strict refuses.
    status: () => ({ online: 'failing' as const, snapshot: { version: 'v1', createdAt: 0, ageMs: 172_800_000 } }),
    screen: async (queries: unknown[]) => queries.map(() => ({ status: 'clean' as const, source: 'snapshot' as const,
      snapshot: { version: 'v1', createdAt: 0, ageMs: 172_800_000 } })),
    start() { /* static */ }, stop() { /* static */ },
  }
  const screener = createScreener({
    provider, log: { append() { /* recorded elsewhere */ }, readSince: () => [] }, chains: ['THOR'],
    strict: () => chainStrictScreening(monitor.snapshot()),
  })
  const target = [{ address: thor(7), chain: 'THOR', purpose: 'withdraw_recipient' }]
  await monitor.refresh()
  // The first reading went without them: counted and logged, never a verdict that the chain is not strict.
  assert.deepEqual(monitor.snapshot()?.absentQueries, ['node_mimir', 'deposit_status'])
  assert.equal(metrics.flush().counters['node.state.read_without_queries'], 1)
  assert.match(logs.join('\n'), /node state read without node_mimir, deposit_status/)
  for (let round = 2; round <= 3; round++) {
    await monitor.refresh()
    assert.equal(chainStrictScreening(monitor.snapshot()), true, `reading ${round}`)
    assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'deposits_paused' })
    await assert.rejects(screener.screen(target), V2ScreeningUnavailableError)
    assert.equal(screener.canServe(), false)
  }
  assert.deepEqual(asked, { mimir: 3, status: 3 }, 'asked again on every reading')
  assert.match(logs.at(-1)!, /the contract answers node_mimir, deposit_status again/)
})

test('on the pinned K-network build any error on the node queries fails the reading, then the grace period, then node_state_unknown', async () => {
  let now = 1_000_000
  const { reader, pubkey } = await flakyNodeQueries({ mimir: 0, status: 0 })
  const good = await readNodeSnapshot({ reader, operator, signers, attestationPubkey: pubkey, requireNodeQueries: true, clock: () => now })
  assert.equal(good.absentQueries, undefined)
  const { reader: missing } = await flakyNodeQueries({ mimir: 99, status: 0 })
  const read = () => readNodeSnapshot({ reader: missing, operator, signers, attestationPubkey: pubkey, requireNodeQueries: true, clock: () => now })
  await assert.rejects(read(), /K mode: the pinned K-network build did not answer node_mimir/)
  const monitor = createNodeMonitor({ read, intervalMs: 15_000, graceMs: 60_000, clock: () => now, initial: good, log: () => undefined })
  now += 30_000
  await assert.rejects(monitor.refresh())
  assert.deepEqual(monitor.signerGate(signers[0]), { open: true }, 'within the grace period')
  now += 31_000
  assert.deepEqual(monitor.signerGate(signers[0]), { open: false, reason: 'node_state_unknown' })
  assert.deepEqual(monitor.attestationGate(), { open: false, reason: 'node_state_unknown' })
  // Unpinned (any other build), the same answer is a reading without them, asked again next time.
  const unpinned = await readNodeSnapshot({ reader: missing, operator, signers, attestationPubkey: pubkey })
  assert.deepEqual(unpinned.absentQueries, ['node_mimir'])
})

/** A contract-shaped pending entry (PendingDepositResponse JSON). */
const pendingJson = (overrides: Record<string, unknown> = {}) => ({
  id: 0, kind: 'deposit', commitment: '0'.repeat(63) + '1', encrypted_note: 'AQ==', amount: { denom: 'rune', amount: '100000000' },
  source: thor(7), node: operator, deposit_height: 27_800, release_height: 29_000, status: 'waiting', votes: [], ...overrides,
})

test('D10 admission: the crank, reject votes, queries and answers match the reviewed schema', () => {
  const messages = [admitDepositsMsg(), admitDepositsMsg(1), rejectPendingDepositMsg(7, 'ozone: source flagged (oz:v12:flagged:OFAC_SDN)')]
  for (const message of messages) assert.deepEqual(contractSchemaErrors(networkSchema, 'execute', message), [], JSON.stringify(message))
  assert.deepEqual(admitDepositsMsg(), { admit_deposits: { limit: 20 } })
  for (const query of [admissionConfigQuery(), pendingDepositsQuery(), pendingDepositsQuery(4, 30), pendingDepositQuery(9)]) {
    assert.deepEqual(contractSchemaErrors(networkSchema, 'query', query), [], JSON.stringify(query))
  }
  const shield = pendingJson({ id: 1, kind: 'shield', node: null, source: thor(8, 32), status: 'ready',
    votes: [{ operator: thor(9), reason: 'ozone: …', active: true }] })
  for (const [name, value] of [['admission_config', admissionJson()], ['pending_deposit', pendingJson()], ['pending_deposit', null],
    ['pending_deposits', { pending: [pendingJson(), shield] }]] as Array<[string, unknown]>) {
    assert.deepEqual(contractSchemaErrors(networkSchema, `responses.${name}`, value), [], name)
  }
  assert.deepEqual(parseAdmissionConfig(admissionJson()), {
    admission_delay_blocks: 1_200, incident_delay_blocks: 14_400, effective_delay_blocks: 1_200, incident_mode: false, incident_mimir: false,
    incident_guardian_until: null, admission_paused: false, pending_count: 1, next_release_height: 29_000, active_nodes: 3,
    reject_threshold: 2, max_admissions_per_call: 20, max_reject_reason_bytes: 256, own_funds_fast_path: true, own_funds_fast_path_open: true,
  })
  assert.equal(parseAdmissionConfig(admissionJson({ next_release_height: null, pending_count: 0 })).next_release_height, null)
  const [deposit, pendingShield] = parsePendingDeposits({ pending: [pendingJson(), shield] })
  assert.deepEqual([deposit.kind, deposit.node, deposit.source], ['deposit', operator, thor(7)])
  assert.deepEqual([pendingShield.kind, pendingShield.node, pendingShield.source, pendingShield.votes],
    ['shield', null, thor(8, 32), [{ operator: thor(9), reason: 'ozone: …', active: true }]])
  for (const bad of [pendingJson({ kind: 'bond' }), pendingJson({ status: 'done' }), pendingJson({ node: null }),
    pendingJson({ kind: 'shield' }), pendingJson({ amount: { denom: 'rune', amount: '0' } }), pendingJson({ source: 'thor1x' }),
    pendingJson({ commitment: 'F'.repeat(64) }), pendingJson({ votes: [{ operator: thor(9), reason: 1, active: true }] })]) {
    assert.throws(() => parsePendingDeposit(bad), /Invalid/, JSON.stringify(bad))
  }
  assert.throws(() => parsePendingDeposits({ pending: [pendingJson({ id: 2 }), pendingJson({ id: 1 })] }), /Invalid/)
  assert.throws(() => parseAdmissionConfig(admissionJson({ admission_paused: 'no' })), /Invalid/)
  // The contract's refusals, before anything is signed.
  for (const limit of [0, 21, 1.5]) assert.throws(() => admitDepositsMsg(limit), /admission limit/)
  for (const reason of ['', '   ', 'x'.repeat(257), 'no\nnewline', 'ümlaut']) assert.throws(() => rejectPendingDepositMsg(1, reason), /reason/)
  assert.throws(() => rejectPendingDepositMsg(-1, 'reason'), /id/)
  assert.equal(rejectPendingDepositMsg(3, 'x'.repeat(256)).reject_pending_deposit.reason.length, 256)
  // Only the exact node-service shapes are recognized as such.
  assert.equal(nodeServiceMessageOf(heartbeatMsg()), 'heartbeat')
  assert.equal(nodeServiceMessageOf(admitDepositsMsg()), 'admit_deposits')
  assert.equal(nodeServiceMessageOf(rejectPendingDepositMsg(1, 'why')), 'reject_pending_deposit')
  for (const other of [{ admit_deposits: { limit: 21 } }, { admit_deposits: { limit: 20, extra: 1 } }, { admit_deposits: {} },
    { reject_pending_deposit: { id: 1 } }, { reject_pending_deposit: { id: 1, reason: '' } }, { reject_pending_deposit: { id: '1', reason: 'x' } },
    { admit_deposits: { limit: 20 }, heartbeat: {} }, { cancel_pending_deposit: { id: 1 } }]) {
    assert.equal(nodeServiceMessageOf(other), undefined, JSON.stringify(other))
    assert.equal(isAdmitDepositsMsg(other) || isRejectVoteMsg(other), false)
  }
})


test('D12c own-funds: the v3 digest query and its answer, the known-root query, and admission_config\'s fast-path fields, match the reviewed schema', () => {
  const fields = {
    node: operator, subwallet: thor(8, 32), coins: [{ denom: 'btc-btc', amount: '7' }, { denom: 'rune', amount: '500000000' }],
    reserveCommitment: '0'.repeat(63) + '1', controlNullifier: '0'.repeat(63) + '2', root: '0'.repeat(63) + '3', expiryHeight: 27_990_000,
  }
  const query = ownFundsAttestationDigestQuery(fields)
  // Exactly the v3 form of the contract's docs: the shield's `nullifier` as `control_nullifier` and its `root`.
  assert.deepEqual(query, { own_funds_attestation_digest: {
    node: operator, subwallet: thor(8, 32), coins: [{ denom: 'btc-btc', amount: '7' }, { denom: 'rune', amount: '500000000' }],
    reserve_commitment: '0'.repeat(63) + '1', control_nullifier: '0'.repeat(63) + '2', root: '0'.repeat(63) + '3', expiry_height: 27_990_000,
  } })
  assert.deepEqual(contractSchemaErrors(networkSchema, 'query', query), [])
  assert.deepEqual(contractSchemaErrors(networkSchema, 'responses.own_funds_attestation_digest', { digest: 'ab'.repeat(32) }), [])
  // The v2 form (no root) and the v1 form (neither field) do not parse on this contract: the reviewed schema refuses them.
  const { root: _root, ...withoutRoot } = query.own_funds_attestation_digest
  const { control_nullifier: _nullifier, ...v1 } = withoutRoot
  assert.notDeepEqual(contractSchemaErrors(networkSchema, 'query', { own_funds_attestation_digest: withoutRoot }), [], 'v2 form')
  assert.notDeepEqual(contractSchemaErrors(networkSchema, 'query', { own_funds_attestation_digest: v1 }), [], 'v1 form')
  // The contract refuses unsorted, duplicate or zero coins and non-canonical commitments; the builder never asks.
  for (const bad of [{ coins: [{ denom: 'rune', amount: '1' }, { denom: 'btc-btc', amount: '1' }] }, { coins: [] },
    { coins: [{ denom: 'rune', amount: '0' }] }, { reserveCommitment: 'F'.repeat(64) }, { controlNullifier: 'F'.repeat(64) },
    { root: 'F'.repeat(64) }, { root: '0'.repeat(63) }, { controlNullifier: undefined }, { root: undefined }]) {
    assert.throws(() => ownFundsAttestationDigestQuery({ ...fields, coins: [{ denom: 'rune', amount: '1' }], ...bad } as never), /Invalid/, JSON.stringify(bad))
  }
  // is_known_root: the query and its answer, exactly a boolean.
  assert.deepEqual(isKnownRootQuery('0'.repeat(63) + '3'), { is_known_root: { root: '0'.repeat(63) + '3' } })
  assert.deepEqual(contractSchemaErrors(networkSchema, 'query', isKnownRootQuery('0'.repeat(63) + '3')), [])
  assert.deepEqual(contractSchemaErrors(networkSchema, 'responses.is_known_root', { known: true }), [])
  assert.throws(() => isKnownRootQuery('F'.repeat(64)), /Invalid root/)
  assert.equal(parseKnownRoot({ known: true }), true)
  assert.equal(parseKnownRoot({ known: false }), false)
  for (const bad of [undefined, null, {}, { known: 'true' }, { known: 1 }, [true], 'true']) {
    assert.throws(() => parseKnownRoot(bad), /Invalid known root response/, JSON.stringify(bad))
  }
  // An earlier build's admission_config has no fast-path fields: read without them; a non-boolean refuses the answer.
  const { own_funds_fast_path: _flag, own_funds_fast_path_open: _open, ...d10b } = admissionJson()
  const earlier = parseAdmissionConfig(d10b)
  assert.deepEqual([earlier.own_funds_fast_path, earlier.own_funds_fast_path_open], [undefined, undefined])
  assert.deepEqual(parseAdmissionConfig(admissionJson({ own_funds_fast_path_open: false })).own_funds_fast_path_open, false)
  for (const bad of [{ own_funds_fast_path: 1 }, { own_funds_fast_path_open: 'true' }]) {
    assert.throws(() => parseAdmissionConfig(admissionJson(bad)), /Invalid admission config response/, JSON.stringify(bad))
  }
})
test('the admission crank sends admit_deposits {limit: 20} from a linked relayer account only when due; the rest is normal or backs off', async () => {
  let now = 1_000_000
  let config: Record<string, unknown> | undefined = admissionJson({ next_release_height: 29_000 })
  let height = 28_999
  const sent: Array<{ address: string; message: unknown }> = []
  let answer: () => Promise<{ transactionHash: string }> = async () => ({ transactionHash: 'AB'.repeat(32) })
  let open = [signers[1], signers[2]]
  const senders = (): CrankSender[] => open.map(address => ({ address, send: async message => { sent.push({ address, message }); return answer() } }))
  const metrics = createRelayMetrics()
  const logs: string[] = []
  const crank = createAdmissionCrank({
    readAdmission: async () => (config === undefined ? undefined : parseAdmissionConfig(config)), height: async () => height,
    senders, clock: () => now, random: () => 0.5, metrics, log: line => logs.push(line), sleep: async () => undefined,
  })
  assert.equal(await crank.tick(), 'waiting')
  height = 29_000
  assert.equal(await crank.tick(), 'admitted')
  assert.deepEqual(sent, [{ address: signers[1], message: { admit_deposits: { limit: 20 } } }])
  assert.deepEqual(crank.status().lastCrank, { at: now, height: 29_000, transactionHash: 'AB'.repeat(32) })
  // Linked relayer accounts in turn.
  assert.equal(await crank.tick(), 'admitted')
  assert.equal(sent[1].address, signers[2])
  // Normal answers: another node's crank came first; deposits paused; an empty queue; a build without the window.
  answer = async () => { throw new Error(`failed to execute message; message index: 0: ${NOTHING_TO_ADMIT_TEXT}: execute wasm contract failed`) }
  assert.equal(await crank.tick(), 'nothing_due')
  answer = async () => { throw new Error(`rpc error: ${ADMISSION_PAUSED_TEXT}; pending deposits can still be rejected or cancelled`) }
  assert.equal(await crank.tick(), 'paused')
  config = admissionJson({ admission_paused: true })
  assert.equal(await crank.tick(), 'paused', 'admission paused: not even sent')
  config = admissionJson({ pending_count: 0, next_release_height: null })
  assert.equal(await crank.tick(), 'idle')
  config = undefined
  assert.equal(await crank.tick(), 'unsupported')
  assert.equal(sent.length, 4)
  assert.equal(crank.status().failures, 0)
  // Failures back off, doubling, and only one line per hour is logged.
  config = admissionJson()
  answer = async () => { throw new Error('Bad status on response: 503') }
  assert.equal(await crank.tick(), 'failed')
  assert.equal(await crank.tick(), 'backoff')
  assert.equal(crank.status().backoffUntil, now + 30_000)
  now += 30_000
  assert.equal(await crank.tick(), 'failed')
  assert.equal(crank.status().backoffUntil, now + 60_000)
  assert.equal(logs.length, 1)
  now += 60_000
  answer = async () => ({ transactionHash: 'CD'.repeat(32) })
  assert.equal(await crank.tick(), 'admitted')
  assert.equal(crank.status().failures, 0)
  // No linked relayer account of an active node: nothing is sent.
  open = []
  assert.equal(await crank.tick(), 'not_serving')
  // One crank in flight at a time.
  open = [signers[1]]
  let release: () => void = () => undefined
  answer = () => new Promise(resolve => { release = () => resolve({ transactionHash: 'EF'.repeat(32) }) })
  const first = crank.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await crank.tick(), 'busy')
  release()
  assert.equal(await first, 'admitted')
  const { counters, gauges } = metrics.flush()
  assert.equal(counters['node.admission.crank.admitted'], 4)
  assert.equal(counters['node.admission.crank.nothing_due'], 1)
  assert.equal(counters['node.admission.crank.failed'], 2)
  assert.equal(gauges['node.admission.last_crank_height'], 29_000)
  assert.throws(() => createAdmissionCrank({ readAdmission: async () => undefined, height: async () => 1, senders, intervalMs: 10 }), /timing/)
})

/** A failover's contract state for the confirmer: strict screening on or off, its chain, and whether it answers. */
const failoverClient = (state: { strict: boolean; chainId?: string; down?: boolean; height?: number; noMimir?: boolean }) => ({
  async getChainId() { return state.chainId ?? 'thorchain-1' },
  async getHeight() { if (state.down) throw new Error('Bad status on response: 503'); return state.height ?? 27_995_000 },
  async queryContractSmart(_contract: string, query: Record<string, unknown>) {
    if (state.down) throw new Error('Bad status on response: 503')
    if ('node_mimir' in query) {
      if (state.noMimir) throw new Error('Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant `node_mimir`')
      return { values: [{ key: 'pause_deposits', value: 0 }, { key: 'strict_screening', value: state.strict ? 1 : 0 }, { key: 'deposit_cap', value: 0 }],
        min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 }
    }
    if ('deposit_status' in query) {
      return { open: true, emergency_exit_open: false, guardian_paused_until: null, mimir_paused: false, strict_screening: state.strict,
        deposit_cap: 0, deposits_in_window: 0, window_blocks: 600 }
    }
    throw new Error('unexpected query')
  },
})

test('audit: strict screening is confirmed on an independent failover; a disagreement or no answer means strict', async () => {
  const failover = { strict: false } as { strict: boolean; chainId?: string; down?: boolean; noMimir?: boolean }
  const logs: string[] = []
  const confirmer = createChainConfirmer({
    urls: ['https://a.example', 'https://a.example'], chainId: 'thorchain-1', proxyContract: thor(99, 32),
    connect: async () => failoverClient(failover) as never, log: line => logs.push(line), timeoutMs: 200,
  })
  assert.equal(confirmer.configured, 1, 'one failover, named twice')
  assert.equal(await confirmer.strictScreening(true), false)
  failover.strict = true
  assert.equal(await confirmer.strictScreening(true), true)
  failover.down = true
  assert.equal(await confirmer.strictScreening(true), undefined)
  failover.down = false
  failover.noMimir = true
  assert.equal(await confirmer.strictScreening(true), undefined, 'the pinned build must answer node_mimir there too')
  assert.equal(await confirmer.strictScreening(false), true, 'elsewhere deposit_status alone decides')

  // REDACTED_RPC reports strict off; the snapshot applies strict whenever the failover says so or cannot say.
  const { reader, pubkey } = await flakyNodeQueries({ mimir: 0, status: 0 })
  const quiet = nodeChainReaderFromClient(fakeClient({ height: 27_995_000, registry: registryJson(), nodes: { [operator]: nodeJson({}, pubkey) },
    mimir: { values: [{ key: 'pause_deposits', value: 0 }, { key: 'strict_screening', value: 0 }, { key: 'deposit_cap', value: 0 }],
      min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 },
    depositStatus: { open: true, emergency_exit_open: false, guardian_paused_until: null, mimir_paused: false, strict_screening: false,
      deposit_cap: 0, deposits_in_window: 0, window_blocks: 600 } }) as never, { proxyContract: thor(99, 32) })
  void reader
  const snapshot = (withConfirmer = true) =>
    readNodeSnapshot({ reader: quiet, operator, signers, attestationPubkey: pubkey, ...(withConfirmer ? { confirmer } : {}) })
  failover.noMimir = false
  failover.strict = false
  assert.equal(chainStrictScreening(await snapshot()), false, 'both say off')
  failover.strict = true
  assert.equal(chainStrictScreening(await snapshot()), true, 'they disagree: strict')
  failover.down = true
  const unconfirmed = await snapshot()
  assert.equal(unconfirmed.failoverStrict, null)
  assert.equal(chainStrictScreening(unconfirmed), true, 'no failover answered: strict')
  assert.equal(chainStrictScreening(await snapshot(false)), false, 'without a failover, REDACTED_RPC alone decides')
  // The monitor logs how strict screening was confirmed when that changes, in fixed text.
  failover.down = false
  failover.strict = false
  const monitor = createNodeMonitor({ read: () => snapshot(), intervalMs: 15_000, graceMs: 60_000, log: line => logs.push(line) })
  await monitor.refresh()
  failover.down = true
  await monitor.refresh()
  await monitor.refresh()
  failover.down = false
  await monitor.refresh()
  const strictLines = logs.filter(line => /^Relayer node: (no independent read failover confirmed|REDACTED_RPC and an independent|strict screening is confirmed)/.test(line))
  assert.deepEqual(strictLines, [
    'Relayer node: no independent read failover confirmed strict screening; strict screening applies until one does',
    'Relayer node: strict screening is confirmed again',
  ])
})

test('audit: a failover serving another chain confirms nothing and is logged once; heights come from those that answer', async () => {
  const logs: string[] = []
  const states: Record<string, { strict: boolean; chainId?: string; down?: boolean; height?: number }> = {
    'https://other.example': { strict: false, chainId: 'thorchain-stagenet-2', height: 5 },
    'https://down.example': { strict: false, down: true },
    'https://good.example': { strict: true, height: 27_995_001 },
  }
  const confirmer = createChainConfirmer({
    urls: Object.keys(states), chainId: 'thorchain-1', proxyContract: thor(99, 32),
    connect: async url => failoverClient(states[url]) as never, log: line => logs.push(line), timeoutMs: 200,
  })
  assert.equal(await confirmer.strictScreening(true), true, 'the first failover that answers on this chain')
  assert.deepEqual(await confirmer.heights(), [27_995_001])
  assert.deepEqual(logs, ['Relayer node: a read failover serves a different chain and confirms nothing'])
  // Heights are shared for two seconds: many attestations a second do not each ask every failover.
  let now = 0
  let asked = 0
  const counted = createChainConfirmer({
    urls: ['https://good.example'], chainId: 'thorchain-1', proxyContract: thor(99, 32), clock: () => now, timeoutMs: 200,
    connect: async () => ({ ...failoverClient(states['https://good.example']), async getHeight() { asked++; return 27_995_001 } }) as never,
  })
  await Promise.all([counted.heights(), counted.heights(), counted.heights()])
  assert.equal(asked, 1)
  now += 2_001
  await counted.heights()
  assert.equal(asked, 2)
})

test('G3: a crank that lost a same-block race and failed on chain is no failure when nothing was due any more; a real one still backs off', async () => {
  // The E2E evidence: at height 4628 node 1's crank admitted the due entries; node 2's, in the same block, failed (code 5).
  let config: Record<string, unknown> = admissionJson({ next_release_height: 4_600 })
  const height = 4_628
  let answer: () => Promise<{ transactionHash: string }> = async () => {
    // What the signer raises for an included transaction that failed on chain: fixed text, the inclusion height.
    config = admissionJson({ next_release_height: 5_800 })
    throw new V2RelayTransactionFailedError('6E23CDC4'.padEnd(64, '0'), 5, 4_628)
  }
  const metrics = createRelayMetrics()
  const logs: string[] = []
  const debug: string[] = []
  const crank = createAdmissionCrank({
    readAdmission: async () => parseAdmissionConfig(config), height: async () => height,
    senders: () => [{ address: signers[1], send: async () => answer() }], random: () => 0, metrics,
    log: line => logs.push(line), debug: line => debug.push(line), sleep: async () => undefined,
  })
  assert.equal(await crank.tick(), 'nothing_due')
  assert.equal(crank.status().failures, 0)
  assert.equal(crank.status().backoffUntil, undefined, 'no backoff')
  assert.deepEqual(logs, [], 'no warning')
  assert.equal(debug.length, 1)
  // The queue emptied (the winner admitted the last entry): the same.
  config = admissionJson({ next_release_height: 4_600 })
  answer = async () => {
    config = admissionJson({ pending_count: 0, next_release_height: null })
    throw new V2RelayTransactionFailedError('AB'.repeat(32), 5, 4_628)
  }
  assert.equal(await crank.tick(), 'nothing_due')
  assert.equal(debug.length, 1, 'the debug line once an hour')
  // Still due at the inclusion height: the crank itself failed (out of gas, a contract error): a failure, backoff.
  config = admissionJson({ next_release_height: 4_600 })
  answer = async () => { throw new V2RelayTransactionFailedError('CD'.repeat(32), 11, 4_628) }
  assert.equal(await crank.tick(), 'failed')
  assert.equal(crank.status().failures, 1)
  assert.equal(logs.length, 1)
  const { counters } = metrics.flush()
  assert.equal(counters['node.admission.crank.lost_race'], 2)
  assert.equal(counters['node.admission.crank.nothing_due'], 2)
  assert.equal(counters['node.admission.crank.failed'], 1)
})

test('G3: each node waits a small random time before a crank and reads the queue again; its checks start at a random offset', async context => {
  let config: Record<string, unknown> = admissionJson({ next_release_height: 29_000 })
  const waits: number[] = []
  const sent: string[] = []
  const crank = createAdmissionCrank({
    readAdmission: async () => parseAdmissionConfig(config), height: async () => 29_000,
    senders: () => [{ address: signers[1], send: async () => { sent.push('admit'); return { transactionHash: 'AB'.repeat(32) } } }],
    random: () => 0.5, sendJitterMs: 6_000, log: () => undefined, debug: () => undefined,
    // Another node's crank lands while this one waits.
    sleep: async milliseconds => { waits.push(milliseconds); config = admissionJson({ next_release_height: 30_200 }) },
  })
  assert.equal(await crank.tick(), 'waiting', 'nothing is sent: the queue read again shows the entry admitted')
  assert.deepEqual([waits, sent], [[3_000], []])
  // Without another crank meanwhile it is sent after the wait.
  const later = createAdmissionCrank({
    readAdmission: async () => parseAdmissionConfig(admissionJson()), height: async () => 29_000,
    senders: () => [{ address: signers[1], send: async () => { sent.push('admit'); return { transactionHash: 'AB'.repeat(32) } } }],
    random: () => 0.25, log: () => undefined, sleep: async milliseconds => { waits.push(milliseconds) },
  })
  assert.equal(await later.tick(), 'admitted')
  assert.deepEqual([waits, sent], [[3_000, 1_500], ['admit']])
  assert.throws(() => createAdmissionCrank({ readAdmission: async () => undefined, height: async () => 1, senders: () => [], sendJitterMs: -1 }), /timing/)
  // The first check comes at a random offset around 15 s (7.5 to 22.5 s), not in step with other nodes.
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  const started = createAdmissionCrank({ readAdmission: async () => { reads++; return undefined }, height: async () => 1, senders: () => [{ address: signers[1], send: async () => ({ transactionHash: 'AB'.repeat(32) }) }],
    random: () => 0.9, log: () => undefined })
  started.start()
  try {
    context.mock.timers.tick(20_999)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 0)
    context.mock.timers.tick(1)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 1)
  } finally { started.stop() }
})

// --- D16: the churn's crank ---------------------------------------------------------------------------

test('D16 the churn crank sends the crank from one of the node\'s own signers, only when churn_status shows the churn due; the rest is normal or backs off', async () => {
  let now = 1_000_000
  // The next churn is due at 27,999,400: the status says whether the chain has reached it.
  let status: Record<string, unknown> | undefined = churnJson()
  const sent: string[] = []
  let answer: () => Promise<{ transactionHash: string }> = async () => ({ transactionHash: 'AB'.repeat(32) })
  let open = [signers[1], signers[2]]
  const senders = (): ChurnSender[] => open.map(address => ({ address, send: async () => { sent.push(address); return answer() } }))
  const metrics = createRelayMetrics()
  const logs: string[] = []
  let reads = 0
  const crank = createChurnCrank({
    readChurn: async () => { reads++; return status === undefined ? undefined : parseChurnStatus(status) },
    senders, clock: () => now, random: () => 0.5, metrics, log: line => logs.push(line), sleep: async () => undefined,
  })
  assert.equal(await crank.tick(), 'not_due')
  assert.deepEqual(sent, [])
  status = churnJson({ due: true })
  assert.equal(await crank.tick(), 'churned')
  assert.deepEqual(sent, [signers[1]])
  assert.deepEqual(crank.status().lastCrank, { at: now, dueHeight: 27_999_400, transactionHash: 'AB'.repeat(32) })
  // One account at a time, in turn.
  assert.equal(await crank.tick(), 'churned')
  assert.deepEqual(sent, [signers[1], signers[2]])
  // Normal answers: the churn runs once per interval (it is not due, or another node's crank ran first, as the simulation reports it);
  // a build without churn, which is not asked at every check.
  answer = async () => { throw new Error(`failed to execute message; message index: 0: ${CHURN_NOT_DUE_TEXT}: the next one is due at height 28013800: execute wasm contract failed`) }
  assert.equal(await crank.tick(), 'nothing_due')
  assert.equal(crank.status().failures, 0)
  assert.equal(crank.status().backoffUntil, undefined)
  status = undefined
  assert.equal(await crank.tick(), 'unsupported')
  const asked = reads
  now += 599_000
  assert.equal(await crank.tick(), 'unsupported')
  assert.equal(reads, asked, 'not asked again within ten minutes')
  now += 2_000
  status = churnJson({ due: true })
  answer = async () => ({ transactionHash: 'CD'.repeat(32) })
  assert.equal(await crank.tick(), 'churned')
  assert.equal(sent.length, 4)
  // Failures back off, doubling, and only one line per hour is logged.
  answer = async () => { throw new Error('Bad status on response: 503') }
  assert.equal(await crank.tick(), 'failed')
  assert.equal(await crank.tick(), 'backoff')
  assert.equal(crank.status().backoffUntil, now + 30_000)
  now += 30_000
  assert.equal(await crank.tick(), 'failed')
  assert.equal(crank.status().backoffUntil, now + 60_000)
  assert.deepEqual(logs, ['Relayer node: the churn crank failed (Error); retried after a backoff'])
  // A status that cannot be read is a failure too (nothing is sent), then it recovers.
  now += 60_000
  status = churnJson({ due: true })
  const failing = createChurnCrank({ readChurn: async () => { throw new Error('rpc down') }, senders, clock: () => now, random: () => 0.5, log: () => undefined })
  assert.equal(await failing.tick(), 'failed')
  assert.equal(sent.length, 6, 'a status that cannot be read sends nothing')
  answer = async () => ({ transactionHash: 'EF'.repeat(32) })
  assert.equal(await crank.tick(), 'churned')
  assert.equal(crank.status().failures, 0)
  // No signer of a registered node may send: nothing is sent, and nothing is read.
  open = []
  const before = reads
  assert.equal(await crank.tick(), 'not_serving')
  assert.equal(reads, before)
  // One crank in flight at a time.
  open = [signers[1]]
  let release: () => void = () => undefined
  answer = () => new Promise(resolve => { release = () => resolve({ transactionHash: '12'.repeat(32) }) })
  const first = crank.tick()
  await settle()
  assert.equal(await crank.tick(), 'busy')
  release()
  assert.equal(await first, 'churned')
  const { counters, gauges } = metrics.flush()
  assert.equal(counters['node.churn.crank.churned'], 5)
  assert.equal(counters['node.churn.crank.nothing_due'], 1)
  assert.equal(counters['node.churn.crank.failed'], 2)
  assert.equal(counters['node.churn.crank.not_due'], 1)
  assert.equal(gauges['node.churn.last_crank_due_height'], 27_999_400)
  assert.throws(() => createChurnCrank({ readChurn: async () => undefined, senders, intervalMs: 10 }), /timing/)
  assert.throws(() => createChurnCrank({ readChurn: async () => undefined, senders, sendJitterMs: 120_001 }), /timing/)
  assert(logs.every(line => !line.includes('thor1')))
})

test('D16 the churn crank: a crank that lost a same-block race and failed on chain is no failure when the churn already ran; a real failure still backs off', async () => {
  let status: Record<string, unknown> = churnJson({ due: true })
  let answer: () => Promise<{ transactionHash: string }> = async () => {
    // Another node's crank landed in the same block, first: the status no longer shows the churn due.
    status = churnJson({ last_churn_height: 27_999_400, next_churn_height: 28_013_800, due: false })
    throw new V2RelayTransactionFailedError('6E23CDC4'.padEnd(64, '0'), 5, 27_999_401)
  }
  const metrics = createRelayMetrics()
  const logs: string[] = []
  const debug: string[] = []
  const crank = createChurnCrank({
    readChurn: async () => parseChurnStatus(status), senders: () => [{ address: signers[1], send: async () => answer() }], random: () => 0, metrics,
    log: line => logs.push(line), debug: line => debug.push(line), sleep: async () => undefined,
  })
  assert.equal(await crank.tick(), 'nothing_due')
  assert.equal(crank.status().failures, 0)
  assert.equal(crank.status().backoffUntil, undefined, 'no backoff')
  assert.deepEqual(logs, [], 'no warning')
  assert.equal(debug.length, 1)
  // Again, a day later: the debug line is once an hour.
  status = churnJson({ due: true })
  assert.equal(await crank.tick(), 'nothing_due')
  assert.equal(debug.length, 1)
  // Still due after the failed inclusion: the crank itself failed (out of gas, a contract error): a failure, backoff.
  status = churnJson({ due: true })
  answer = async () => { throw new V2RelayTransactionFailedError('CD'.repeat(32), 11, 27_999_401) }
  assert.equal(await crank.tick(), 'failed')
  assert.equal(crank.status().failures, 1)
  assert.equal(logs.length, 1)
  const { counters } = metrics.flush()
  assert.deepEqual([counters['node.churn.crank.lost_race'], counters['node.churn.crank.nothing_due'], counters['node.churn.crank.failed']], [2, 2, 1])
})

test('D16 the churn crank: each node waits a small random time and reads the status again, and its checks start at a random offset, so nodes do not send at once', async context => {
  let status: Record<string, unknown> = churnJson({ due: true })
  const waits: number[] = []
  const sent: string[] = []
  const send = async () => { sent.push('churn'); return { transactionHash: 'AB'.repeat(32) } }
  const crank = createChurnCrank({
    readChurn: async () => parseChurnStatus(status), senders: () => [{ address: signers[1], send }], random: () => 0.5, sendJitterMs: 30_000,
    log: () => undefined, debug: () => undefined,
    // Another node's crank lands while this one waits.
    sleep: async milliseconds => { waits.push(milliseconds); status = churnJson({ last_churn_height: 27_999_400, next_churn_height: 28_013_800, due: false }) },
  })
  assert.equal(await crank.tick(), 'not_due', 'nothing is sent: the status read again shows the churn done')
  assert.deepEqual([waits, sent], [[15_000], []])
  // Without another crank meanwhile it is sent after the wait (a quarter of the longest wait here).
  status = churnJson({ due: true })
  const later = createChurnCrank({
    readChurn: async () => parseChurnStatus(status), senders: () => [{ address: signers[1], send }], random: () => 0.25, log: () => undefined,
    sleep: async milliseconds => { waits.push(milliseconds) },
  })
  assert.equal(await later.tick(), 'churned')
  assert.deepEqual([waits, sent], [[15_000, 7_500], ['churn']])
  // No wait at all (jitter 0): sent at once.
  const eager = createChurnCrank({ readChurn: async () => parseChurnStatus(status), senders: () => [{ address: signers[1], send }], sendJitterMs: 0, log: () => undefined,
    sleep: async milliseconds => { waits.push(milliseconds) } })
  assert.equal(await eager.tick(), 'churned')
  assert.equal(waits.length, 2)
  // The first check comes at a random offset around 15 s (7.5 to 22.5 s), not in step with other nodes, then about every 30 s.
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  const started = createChurnCrank({ readChurn: async () => { reads++; return undefined }, senders: () => [{ address: signers[1], send }], random: () => 0.9, log: () => undefined })
  started.start()
  try {
    context.mock.timers.tick(20_999)
    await settle()
    assert.equal(reads, 0)
    context.mock.timers.tick(1)
    await settle()
    assert.equal(reads, 1)
  } finally { started.stop() }
})
