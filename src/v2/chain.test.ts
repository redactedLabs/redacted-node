import assert = require('node:assert/strict')
import test = require('node:test')

import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { toBech32 } from '@cosmjs/encoding'

import { attestV2Deployment, validateV2DeploymentAttestation } from './chain'

test('deployment attestation accepts only the pinned code IDs and upgrade admin', () => {
  const expected = {
    expectedProxyCodeId: 184,
    expectedSubwalletCodeId: 185,
    expectedSubwalletCodeChecksum: '11'.repeat(32),
    expectedProxyAdmin: undefined,
  }
  assert.doesNotThrow(() => validateV2DeploymentAttestation({
    ...expected,
    actualProxyCodeId: 184,
    actualSubwalletCodeId: 185,
    actualSubwalletCodeChecksum: '11'.repeat(32),
    actualProxyAdmin: undefined,
  }))
  assert.throws(() => validateV2DeploymentAttestation({
    ...expected,
    actualProxyCodeId: 999,
    actualSubwalletCodeId: 185,
    actualSubwalletCodeChecksum: '11'.repeat(32),
    actualProxyAdmin: undefined,
  }), /proxy code ID/)
  assert.throws(() => validateV2DeploymentAttestation({
    ...expected,
    actualProxyCodeId: 184,
    actualSubwalletCodeId: 185,
    actualSubwalletCodeChecksum: '11'.repeat(32),
    actualProxyAdmin: 'thor1developer',
  }), /upgrade admin/)
  assert.throws(() => validateV2DeploymentAttestation({
    ...expected,
    actualProxyCodeId: 184,
    actualSubwalletCodeId: 185,
    actualSubwalletCodeChecksum: '22'.repeat(32),
    actualProxyAdmin: undefined,
  }), /checksum/)
})

test('D13: the proxy\'s wasm admin is the upgrade timelock: it is the admin a deployment is attested with, never the DAO core', async context => {
  // The timelock is a contract (32-byte address) without a wasm admin of its own; the operator pins its address from the deployment.
  const timelock = toBech32('thor', new Uint8Array(32).fill(7))
  const daoCore = 'thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt'
  const validate = (actual: string | undefined, expected: string | undefined) => validateV2DeploymentAttestation({
    expectedProxyCodeId: 184, expectedSubwalletCodeId: 185, expectedSubwalletCodeChecksum: '11'.repeat(32), expectedProxyAdmin: expected,
    actualProxyCodeId: 184, actualSubwalletCodeId: 185, actualSubwalletCodeChecksum: '11'.repeat(32), actualProxyAdmin: actual,
  })
  assert.doesNotThrow(() => validate(timelock, timelock))
  // The DAO core as the admin (the pre-D13 launch) is refused where the timelock is expected, and the other way round.
  assert.throws(() => validate(daoCore, timelock), /upgrade admin/)
  assert.throws(() => validate(timelock, daoCore), /upgrade admin/)
  // An admin where none is expected (after ClearAdmin), and a cleared admin where the timelock is expected.
  assert.throws(() => validate(timelock, undefined), /upgrade admin/)
  assert.throws(() => validate(undefined, timelock), /upgrade admin/)
  // Through the service's startup attestation and every fee-policy read after it: the deployment's admin is read from the chain.
  let admin: string | undefined = timelock
  context.mock.method(CosmWasmClient, 'connect', async () => ({
    async getContract() { return { codeId: 184, admin } },
    async queryContractSmart() {
      return { subwallet_code_id: 185, subwallet_code_checksum: Buffer.from('11'.repeat(32), 'hex').toString('base64'), call_relayer_fee_caps: [] }
    },
  }) as unknown as CosmWasmClient)
  const config = {
    rpc: 'https://rpc.example', proxyContract: 'thor1proxy', expectedProxyCodeId: '184', expectedSubwalletCodeId: '185',
    expectedSubwalletCodeChecksum: '11'.repeat(32), expectedProxyAdmin: timelock,
  }
  const attested = await attestV2Deployment(config)
  await assert.rejects(attestV2Deployment({ ...config, expectedProxyAdmin: daoCore }), /upgrade admin/)
  await assert.rejects(attestV2Deployment({ ...config, expectedProxyAdmin: 'none' }), /upgrade admin/)
  assert.deepEqual([...attested.callRelayerFeeCaps], [])
  // An admin change (the DAO schedules one through the timelock) is noticed on the next read.
  admin = daoCore
  await assert.rejects(attested.readProtocolFeePolicy(), /upgrade admin/)
})

test('startup attestation returns caps from the pinned proxy config query', async context => {
  const config = {
    rpc: 'https://rpc.example', proxyContract: 'thor1proxy',
    expectedProxyCodeId: '184', expectedSubwalletCodeId: '185',
    expectedSubwalletCodeChecksum: '11'.repeat(32), expectedProxyAdmin: 'none',
  }
  let proxyCodeId = 184
  let caps: Record<string, unknown> = {
    call_relayer_fee_caps: [{ denom: 'rune', amount: '200' }],
    registration_fee: { denom: 'rune', amount: '1' },
  }
  let queries = 0
  const connect = context.mock.method(CosmWasmClient, 'connect', async (rpc: string) => {
    assert.equal(rpc, config.rpc)
    return {
      async getContract(proxy: string) {
        assert.equal(proxy, config.proxyContract)
        return { codeId: proxyCodeId, admin: undefined }
      },
      async queryContractSmart(proxy: string, message: unknown) {
        assert.equal(proxy, config.proxyContract)
        assert.deepEqual(message, { config: {} })
        queries += 1
        return {
          subwallet_code_id: 185,
          subwallet_code_checksum: Buffer.from('11'.repeat(32), 'hex').toString('base64'),
          ...caps,
        }
      },
    } as unknown as CosmWasmClient
  })
  const attested = await attestV2Deployment(config)
  assert.deepEqual([...attested.callRelayerFeeCaps], [['rune', 200n]])
  assert.deepEqual(attested.registrationFee, { denom: 'rune', amount: '1' })
  assert.equal(connect.mock.callCount(), 1)
  assert.equal(queries, 1)

  const collector = toBech32('thor', new Uint8Array(20).fill(9))
  assert.equal(await attested.readProtocolFeePolicy(), undefined)
  caps = { ...caps, fee_policy_version: 0, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: collector }
  assert.deepEqual(await attested.readProtocolFeePolicy(), {
    policy_version: 0, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: collector,
  })
  caps = { ...caps, fee_policy_version: 1, protocol_fee_bps: 25, withdraw_fee_bps: 5 }
  assert.deepEqual(await attested.readProtocolFeePolicy(), {
    policy_version: 1, protocol_fee_bps: 25, withdraw_fee_bps: 5, fee_discounts: [], fee_collector: collector,
  })
  caps = { ...caps, protocol_fee_bps: 1001 }
  await assert.rejects(attested.readProtocolFeePolicy(), /fee rate/)

  caps = {}
  assert.deepEqual([...(await attestV2Deployment(config)).callRelayerFeeCaps], [])
  for (const fee of [null, { denom: 'rune', amount: '01' }, { denom: 'rune', amount: '0' }, { denom: 'rune', amount: '1', target: 'attacker' }]) {
    caps = { registration_fee: fee }
    await assert.rejects(attestV2Deployment(config), /registration fee/)
  }
  caps = { call_relayer_fee_caps: null }
  await assert.rejects(attestV2Deployment(config), /on-chain call relayer fee caps/)
  caps = { call_relayer_fee_caps: [{ denom: 'rune', amount: '01' }] }
  await assert.rejects(attestV2Deployment(config), /amount/)

  caps = { call_relayer_fee_caps: [{ denom: 'rune', amount: '200' }] }
  proxyCodeId = 999
  await assert.rejects(attestV2Deployment(config), /proxy code ID/)
  await assert.rejects(attested.readProtocolFeePolicy(), /proxy code ID/)
})

test('call quotes are read from the attested proxy and fail closed on migration or a deployment without a fee policy', async context => {
  const proxy = toBech32('thor', new Uint8Array(32).fill(8))
  const subwallet = toBech32('thor', new Uint8Array(32).fill(9))
  const calls = [{ wasm_execute: { contract_addr: proxy, msg: 'e30=', funds: [] } }]
  let feeAware = true, codeId = 184, queries = 0
  const quote = { policy_version: 1, protocol_fee_bps: 15, taxable_amounts: [], protocol_fees: [], relayer_fee_allowed: false }
  context.mock.method(CosmWasmClient, 'connect', async () => ({
    async getContract() { return { codeId, admin: undefined } },
    async queryContractSmart(address: string, message: unknown) {
      assert.equal(address, proxy)
      if ('config' in (message as object)) return {
        subwallet_code_id: 185, subwallet_code_checksum: Buffer.alloc(32, 17).toString('base64'),
        fee_collector: proxy, protocol_fee_bps: 15,
        ...(feeAware ? { fee_policy_version: 1, withdraw_fee_bps: 0, fee_discounts: [] } : {}),
      }
      queries++
      assert.deepEqual(message, { quote_call_fees: { subwallet, calls } })
      return quote
    },
  } as unknown as CosmWasmClient))
  const attested = await attestV2Deployment({ rpc: 'https://rpc.example', proxyContract: proxy,
    expectedProxyCodeId: '184', expectedSubwalletCodeId: '185', expectedSubwalletCodeChecksum: '11'.repeat(32),
    expectedProxyAdmin: 'none',
  })
  assert.equal((await attested.readProtocolFeePolicy())!.policy_version, 1)
  assert.deepEqual(await attested.readCallFeeQuote(subwallet, calls), quote)
  assert.equal(queries, 1)
  feeAware = false
  await assert.rejects(attested.readCallFeeQuote(subwallet, calls), /no fee policy/)
  feeAware = true; codeId = 999
  await assert.rejects(attested.readCallFeeQuote(subwallet, calls), /proxy code ID/)
  assert.equal(queries, 1)
})

const attestedDeployment = (context: { mock: { method: (...args: any[]) => unknown } }, state: {
  config: () => Record<string, unknown>
  quote?: () => unknown
  failures?: Error[]
}) => {
  const proxy = toBech32('thor', new Uint8Array(32).fill(8))
  const counts = { config: 0, contract: 0, quote: 0 }
  context.mock.method(CosmWasmClient, 'connect', async () => ({
    async getContract() {
      counts.contract++
      const failure = state.failures?.shift()
      if (failure) throw failure
      return { codeId: 184, admin: undefined }
    },
    async queryContractSmart(_address: string, message: Record<string, unknown>) {
      if ('config' in message) {
        counts.config++
        return {
          subwallet_code_id: 185, subwallet_code_checksum: Buffer.alloc(32, 17).toString('base64'),
          ...state.config(),
        }
      }
      counts.quote++
      return state.quote?.()
    },
  } as unknown as CosmWasmClient))
  const pins = {
    rpc: 'https://rpc.example', proxyContract: proxy,
    expectedProxyCodeId: '184', expectedSubwalletCodeId: '185', expectedSubwalletCodeChecksum: '11'.repeat(32),
    expectedProxyAdmin: 'none',
  }
  return { proxy, counts, pins }
}

test('startup reports the attested fee policy: none for a legacy deployment, the one rule for a fee-aware one', async context => {
  const collector = toBech32('thor', new Uint8Array(20).fill(9))
  let current: Record<string, unknown> = { fee_collector: collector, protocol_fee_bps: 15 }
  const { pins } = attestedDeployment(context, { config: () => current })
  assert.equal((await attestV2Deployment(pins)).protocolFeePolicy, undefined)
  current = { ...current, fee_policy_version: 0, withdraw_fee_bps: 0, fee_discounts: [] }
  assert.deepEqual((await attestV2Deployment(pins)).protocolFeePolicy, {
    policy_version: 0, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_discounts: [], fee_collector: collector,
  })
  const table = [{ target: { denom: 'x/bow-xyk-rune-tcy' }, bps: 0 }]
  current = { ...current, fee_policy_version: 2, withdraw_fee_bps: 10, fee_discounts: table, pending_protocol_fee_update: null }
  assert.deepEqual((await attestV2Deployment(pins)).protocolFeePolicy, {
    policy_version: 2, protocol_fee_bps: 15, withdraw_fee_bps: 10, fee_discounts: table, fee_collector: collector,
  })
  // A per-product registry (an earlier build), a policy without the one-rule fields or a malformed
  // discount table: this node does not know how that contract charges, so it does not start.
  for (const invalid of [
    { ...current, fee_rules: { products: [] } },
    { fee_collector: collector, protocol_fee_bps: 15, fee_rules: { products: [] } },
    { fee_collector: collector, protocol_fee_bps: 15, fee_policy_version: 1 },
    { ...current, fee_discounts: [{ target: { denom: 'r' }, bps: 1 }] },
  ]) {
    current = invalid
    await assert.rejects(attestV2Deployment(pins), /Invalid/)
  }
})

test('a configured cache serves one attested fee-policy read; fresh reads and quotes always reach the chain', async context => {
  const collector = toBech32('thor', new Uint8Array(20).fill(9))
  let version = 1
  const quote = { policy_version: 1, protocol_fee_bps: 15, taxable_amounts: [], protocol_fees: [], relayer_fee_allowed: false }
  const { counts, pins } = attestedDeployment(context, {
    config: () => ({ fee_collector: collector, protocol_fee_bps: 15, fee_policy_version: version, withdraw_fee_bps: 0, fee_discounts: [] }),
    quote: () => quote,
  })
  const attested = await attestV2Deployment({ ...pins, feePolicyCacheMs: 60_000 })
  assert.equal(counts.config, 1)
  const [first, second] = await Promise.all([attested.readProtocolFeePolicy(), attested.readProtocolFeePolicy()])
  assert.equal(counts.config, 2, 'concurrent callers share one read')
  assert.equal(first, second)
  assert(Object.isFrozen(first))
  version = 2
  assert.equal((await attested.readProtocolFeePolicy())!.policy_version, 1, 'served from memory within the window')
  assert.equal(counts.config, 2)
  assert.equal((await attested.readProtocolFeePolicy({ fresh: true }))!.policy_version, 2)
  assert.equal(counts.config, 3)
  assert.equal((await attested.readProtocolFeePolicy())!.policy_version, 2, 'a fresh read refreshes the cache')
  for (let index = 0; index < 3; index++) {
    assert.deepEqual(await attested.readCallFeeQuote('thor1sub', []), quote)
  }
  assert.equal(counts.quote, 3, 'quotes are never cached')
  assert.equal(counts.config, 3)
})

test('the registration fee is read live from the attested config, never the startup value (D2)', async context => {
  const collector = toBech32('thor', new Uint8Array(20).fill(9))
  let fee: unknown = { denom: 'rune', amount: '1000000' }
  const { counts, pins } = attestedDeployment(context, {
    config: () => ({ fee_collector: collector, protocol_fee_bps: 15, registration_fee: fee }),
  })
  const attested = await attestV2Deployment({ ...pins, feePolicyCacheMs: 60_000 })
  assert.deepEqual(attested.registrationFee, { denom: 'rune', amount: '1000000' })
  const before = counts.config
  const [first, second] = await Promise.all([attested.readRegistrationFee(), attested.readRegistrationFee()])
  assert.deepEqual(first, { denom: 'rune', amount: '1000000' })
  assert.equal(first, second)
  assert.equal(counts.config - before, 1, 'concurrent callers share one read, within the fee-policy window')
  // A DAO raise applies at once: a reader without a window sees it on the next read.
  fee = { denom: 'rune', amount: '5000000' }
  const live = await attestV2Deployment({ ...pins, feePolicyCacheMs: 0 })
  assert.deepEqual(await live.readRegistrationFee(), { denom: 'rune', amount: '5000000' })
  // Malformed answers and a moved deployment fail; a failure is never kept.
  fee = { denom: 'rune', amount: '0' }
  await assert.rejects(live.readRegistrationFee(), /registration fee/)
  fee = { denom: 'rune', amount: '7' }
  assert.deepEqual(await live.readRegistrationFee(), { denom: 'rune', amount: '7' })
  fee = undefined
  assert.equal(await live.readRegistrationFee(), undefined)
})

test('attested fee reads retry one fast transient failure and never a deterministic one', async context => {
  const collector = toBech32('thor', new Uint8Array(20).fill(9))
  const failures: Error[] = []
  const { counts, pins } = attestedDeployment(context, {
    config: () => ({ fee_collector: collector, protocol_fee_bps: 15, fee_policy_version: 0, withdraw_fee_bps: 0, fee_discounts: [] }),
    failures,
  })
  const attested = await attestV2Deployment(pins)
  const before = counts.contract
  failures.push(new Error('Bad status on response: 503'))
  assert.equal((await attested.readProtocolFeePolicy())!.policy_version, 0)
  assert.equal(counts.contract - before, 2)
  failures.push(new Error('Bad status on response: 502'), new Error('fetch failed'))
  await assert.rejects(attested.readProtocolFeePolicy(), /fetch failed/)
  assert.equal(counts.contract - before, 4)
  failures.push(new Error('Query failed with (18): contract not found'))
  await assert.rejects(attested.readProtocolFeePolicy(), /contract not found/)
  assert.equal(counts.contract - before, 5)
})

test('the recovery chain client has a transport timeout (an abandoned read cannot hold a socket)', async context => {
  const { createV2ChainSource } = await import('./chain')
  const transport = { timeout: undefined as number | undefined, execute() { return undefined } }
  context.mock.method(CosmWasmClient, 'connect', async () => ({ cometClient: { client: transport } }))
  await createV2ChainSource('https://rpc.example', toBech32('thor', new Uint8Array(32).fill(1)))
  assert.equal(transport.timeout, 15_000)
})

test('the recovery source reads at the height asked and refuses an answer from another height', async context => {
  const { createV2ChainSource } = await import('./chain')
  const { QuerySmartContractStateRequest, QuerySmartContractStateResponse } = await import('cosmjs-types/cosmwasm/wasm/v1/query')
  const field = (value: number) => value.toString(16).padStart(64, '0')
  const asked: Array<{ query: string; height?: number }> = []
  let answeredAt: number | undefined
  const answer = (query: Record<string, unknown>): unknown => {
    if ('tree' in query) return { depth: 32, next_index: 1, next_nullifier_index: 0, root: field(9), root_sequence: 1 }
    if ('notes' in query) {
      return { notes: [{ index: 0, commitment: field(1), kind: 'reserve', encrypted_note: 'AQ==', block_height: answeredAt ?? 0 }] }
    }
    return { nullifiers: [] }
  }
  const queryClient = {
    async queryAbci(_path: string, request: Uint8Array, height?: number) {
      const query = JSON.parse(Buffer.from(QuerySmartContractStateRequest.decode(request).queryData).toString())
      asked.push({ query: Object.keys(query)[0], height })
      const data = Buffer.from(JSON.stringify(answer(query)))
      return { value: QuerySmartContractStateResponse.encode({ data }).finish(), height: answeredAt ?? height }
    },
  }
  context.mock.method(CosmWasmClient, 'connect', async () => ({
    cometClient: { client: { timeout: undefined, execute() { return undefined } } },
    async getHeight() { return 700 },
    forceGetQueryClient: () => queryClient,
    async queryContractSmart() { assert.fail('recovery never reads at the latest height unpinned') },
  }))
  const source = await createV2ChainSource('https://rpc.example', toBech32('thor', new Uint8Array(32).fill(1)))
  assert.equal(await source.height(), 700)
  assert.equal((await source.tree(690)).next_index, 1)
  assert.equal((await source.notes(690, undefined, 5)).length, 1)
  assert.deepEqual(await source.nullifiers(690, 3, 5), [])
  assert.deepEqual(asked, [{ query: 'tree', height: 690 }, { query: 'notes', height: 690 }, { query: 'nullifiers', height: 690 }])
  // A backend answering from another height is refused, whatever it says.
  answeredAt = 689
  await assert.rejects(source.tree(690), /answered at another height/)
  await assert.rejects(source.notes(690, undefined, 5), /answered at another height/)
  // A note recorded after the height it was read at is not the contract's answer there.
  answeredAt = undefined
  const later = await createV2ChainSource('https://rpc.example', toBech32('thor', new Uint8Array(32).fill(1)))
  const original = answer
  queryClient.queryAbci = async (_path: string, request: Uint8Array, height?: number) => {
    const query = JSON.parse(Buffer.from(QuerySmartContractStateRequest.decode(request).queryData).toString())
    const value = 'notes' in query
      ? { notes: [{ index: 0, commitment: field(1), kind: 'reserve', encrypted_note: 'AQ==', block_height: (height ?? 0) + 1 }] }
      : original(query)
    return { value: QuerySmartContractStateResponse.encode({ data: Buffer.from(JSON.stringify(value)) }).finish(), height }
  }
  await assert.rejects(later.notes(690, undefined, 5), /after its height/)
})
