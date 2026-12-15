import assert = require('node:assert/strict')
import test = require('node:test')
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fromHex, toBase64, toBech32 } from '@cosmjs/encoding'
import { DirectSecp256k1Wallet } from '@cosmjs/proto-signing'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'

import { nodeStateOf, parseAmount, parseCliArgs, readKeyFile, rewardsPaid, runNodeCli } from './cli'
import { nodeChainReaderFromClient } from './chain'
import { K_NETWORK_REVIEWED_BUILD } from './contract'
import { attestationPublicKey, parseAttestationPrivateKey } from './attestation'
import { contractSchemaErrors } from '../testing/jsonSchema'

const schema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-launch-proxy-schema.json'), 'utf8'))
const proxy = toBech32('thor', new Uint8Array(32).fill(3))
const thor20 = (seed: number) => toBech32('thor', new Uint8Array(20).fill(seed))
const OPERATOR_KEY = '0'.repeat(63) + '1'
const SIGNER_KEYS = ['0'.repeat(63) + '2', '0'.repeat(63) + '3']
const address = async (hex: string) => (await (await DirectSecp256k1Wallet.fromKey(fromHex(hex), 'thor')).getAccounts())[0].address

const withDir = async (body: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-cli-'))
  try { await body(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const keyFile = (dir: string, name: string, hex: string, mode = 0o600) => {
  const path = join(dir, name)
  writeFileSync(path, `${hex}\n`)
  chmodSync(path, mode)
  return path
}
const capture = (confirm?: (question: string) => Promise<boolean>) => {
  const out: string[] = []
  const err: string[] = []
  return { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line), confirm }, out, err }
}

const registryJson = (extra: Record<string, unknown> = {}) => ({
  params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 },
  pending_bond_update: null, total_bonded: { denom: 'rune', amount: '0' }, last_activity_height: 27_990_000,
  emergency_exit_height: 28_090_800, emergency_exit_open: false, max_attestation_validity_blocks: 600,
  max_node_relayers: 16, bond_update_notice_blocks: 14_400, ...extra,
})
const fakeReader = (state: { registry?: unknown; nodes?: Record<string, unknown>; invites?: string[]; rewards?: Record<string, unknown>; mimir?: unknown
  /** D10: `pending_deposit` answers by id (absent: the contract has no admission window), and `admission_config`. */
  pending?: Record<number, unknown>; admission?: unknown
  /** The running proxy build (code checksum); absent: the client cannot read it. */
  codeChecksum?: string
  /** k-network `node_reward_pool.epoch_blocks`. */
  epochBlocks?: number
  /** D16 `churn_status` (absent: the contract has no churn), and the block results by height (absent: the RPC cannot answer them). */
  churn?: unknown
  blocks?: Record<number, unknown> } = {}) => async () =>
  nodeChainReaderFromClient({
    async getHeight() { return 28_000_000 },
    ...(state.blocks ? { forceGetCometClient: () => ({ async blockResults(height: number) {
      const block = state.blocks![height]
      if (block === undefined) throw new Error(`height ${height} is not available, lowest height is 27999999`)
      return block
    } }) } : {}),
    ...(state.codeChecksum ? {
      async getContract() { return { codeId: 777 } },
      async getCodeDetails() { return { checksum: state.codeChecksum!.toUpperCase() } },
    } : {}),
    async queryContractSmart(_contract: string, query: Record<string, any>) {
      if ('node_registry' in query) return state.registry ?? registryJson()
      if ('node' in query) return state.nodes?.[query.node.address] ?? null
      if ('nodes' in query) {
        // Every record once, by operator, after start_after, at most `limit` (the contract's paging).
        const records = [...new Map(Object.values(state.nodes ?? {}).map(record => [(record as { operator: string }).operator, record])).values()]
          .sort((a, b) => ((a as { operator: string }).operator < (b as { operator: string }).operator ? -1 : 1))
          .filter(record => query.nodes.start_after === null || (record as { operator: string }).operator > query.nodes.start_after)
        return { nodes: records.slice(0, query.nodes.limit ?? 20) }
      }
      if ('node_invites' in query) return { admission: 'invite_only', invites: state.invites ?? [] }
      if ('node_rewards' in query && state.rewards) return state.rewards
      if ('node_reward_pool' in query && state.epochBlocks) return { epoch_blocks: state.epochBlocks, current_epoch: 1, pool: [], held: [] }
      if ('node_mimir' in query && state.mimir) return state.mimir
      if ('churn_status' in query && state.churn) return state.churn
      if ('pending_deposit' in query && state.pending) return state.pending[query.pending_deposit.id] ?? null
      if ('admission_config' in query && state.admission) return state.admission
      // What a contract answers for a query it does not have (k-launch and node_rewards).
      throw new Error(`Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant \`${Object.keys(query)[0]}\`: query wasm contract failed`)
    },
  } as never, { proxyContract: proxy })

test('arguments: flags, repeatable keys and strict unknown options', () => {
  const parsed = parseCliArgs(['link', '--key-file', 'a', '--key-file=b', '--operator', 'thor1x', '--dry-run'])
  assert.equal(parsed.command, 'link')
  assert.deepEqual(parsed.values.get('key-file'), ['a', 'b'])
  assert(parsed.flags.has('dry-run'))
  assert.throws(() => parseCliArgs(['status', '--nope']), /Unknown option/)
  assert.throws(() => parseCliArgs(['status', '--rpc']), /needs a value/)
  assert.throws(() => parseCliArgs(['status', '--rpc', 'a', '--rpc', 'b']), /given twice/)
  assert.deepEqual(parseAmount('1000000000000', 'rune'), { denom: 'rune', amount: '1000000000000' })
  assert.deepEqual(parseAmount('5tcy', 'rune'), { denom: 'tcy', amount: '5' })
  for (const bad of ['0', '1.5', '-1', '', '10 rune', '1e3']) assert.throws(() => parseAmount(bad, 'rune'))
})

test('key files must be private and hold one hex key; keygen writes a new 0600 file and prints only the public key', async () => {
  await withDir(async dir => {
    assert.equal(readKeyFile(keyFile(dir, 'ok.key', OPERATOR_KEY)), OPERATOR_KEY)
    assert.throws(() => readKeyFile(keyFile(dir, 'open.key', OPERATOR_KEY, 0o644)), /chmod 600/)
    assert.throws(() => readKeyFile(keyFile(dir, 'bad.key', 'xyz')), /64 lowercase hex/)
    const written: Array<[string, string]> = []
    const { io, out } = capture()
    const key = new Uint8Array(32).fill(7)
    assert.equal(await runNodeCli(['keygen', '--out', join(dir, 'attestation.key')], {
      io, randomKey: () => key, writeKeyFile: (path, content) => written.push([path, content]),
    }), 0)
    assert.equal(written.length, 1)
    assert.equal(written[0][1], `${'07'.repeat(32)}\n`)
    const publicKey = toBase64(await attestationPublicKey(key))
    assert(out.join('\n').includes(publicKey))
    assert(!out.join('\n').includes('07'.repeat(32)), 'the private key is never printed')
    // The real writer refuses to overwrite an existing file.
    const existing = keyFile(dir, 'exists.key', OPERATOR_KEY)
    const refused = capture()
    assert.equal(await runNodeCli(['keygen', '--out', existing], { io: refused.io }), 1)
    assert.match(refused.err.join('\n'), /EEXIST/)
  })
})

test('register --dry-run prints the exact contract message with the bond, relayers and endpoint from runtime.json', async () => {
  await withDir(async dir => {
    const operator = await address(OPERATOR_KEY)
    const signers = await Promise.all(SIGNER_KEYS.map(address))
    const runtime = join(dir, 'runtime.json')
    writeFileSync(runtime, JSON.stringify({
      publicPrefix: 'https://node.example/private-api', expectedRelayerAddress: operator, expectedAdditionalRelayerAddresses: signers,
      env: { REDACTED_RPC: 'https://rpc.example', REDACTED_PROXY: proxy, REDACTED_CHAIN_ID: 'thorchain-1', PREFIX: 'thor', REDACTED_NODE_OPERATOR: operator },
    }))
    const attestationKey = keyFile(dir, 'attestation.key', '0'.repeat(63) + '9')
    const { io, out } = capture()
    const code = await runNodeCli(['register', '--runtime', runtime, '--sender', operator, '--attestation-key-file', attestationKey, '--dry-run', '--json'],
      { io, connectReader: fakeReader() })
    assert.equal(code, 0)
    const plan = JSON.parse(out.join('\n'))
    const pubkey = toBase64(await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '9')))
    assert.deepEqual(plan.messages, [{
      type_url: '/cosmwasm.wasm.v1.MsgExecuteContract', sender: operator, contract: proxy,
      msg: { node: { register: { attestation_pubkey: pubkey, relayers: signers, endpoint: 'https://node.example/private-api' } } },
      funds: [{ denom: 'rune', amount: '1000000000000' }],
    }])
    assert.deepEqual(contractSchemaErrors(schema, 'execute', plan.messages[0].msg), [])
    assert.match(plan.thornode_cli[0], /^thornode tx wasm execute thor1.* --amount 1000000000000rune --from thor1.* --chain-id thorchain-1$/)
    // Refusals the contract would give, before anything is signed.
    for (const [args, pattern] of [
      [['--bond', '999999999999'], /below the minimum/],
      [['--bond', '1000000000000tcy'], /must be in rune/],
    ] as Array<[string[], RegExp]>) {
      const refused = capture()
      assert.equal(await runNodeCli(['register', '--runtime', runtime, '--sender', operator, '--attestation-key-file', attestationKey, '--dry-run', ...args],
        { io: refused.io, connectReader: fakeReader() }), 1)
      assert.match(refused.err.join('\n'), pattern)
    }
    // With the DAO's delegation switch on, the own bond may start at 10% of the minimum (ceil).
    const selfBond = capture()
    assert.equal(await runNodeCli(['register', '--runtime', runtime, '--sender', operator, '--attestation-key-file', attestationKey, '--dry-run', '--bond', '100000000000'],
      { io: selfBond.io, connectReader: fakeReader({ registry: registryJson({ admission: 'open', legacy_bond: null, delegation_enabled: true, delegated: { denom: 'rune', amount: '0' } }) }) }), 0)
    assert.match(selfBond.err.join('\n'), /active once delegations complete it/)
    const tooLittle = capture()
    assert.equal(await runNodeCli(['register', '--runtime', runtime, '--sender', operator, '--attestation-key-file', attestationKey, '--dry-run', '--bond', '99999999999'],
      { io: tooLittle.io, connectReader: fakeReader({ registry: registryJson({ admission: 'open', legacy_bond: null, delegation_enabled: true, delegated: { denom: 'rune', amount: '0' } }) }) }), 1)
    assert.match(tooLittle.err.join('\n'), /below the minimum 100000000000rune/)
    const invited = capture()
    assert.equal(await runNodeCli(['register', '--runtime', runtime, '--sender', operator, '--attestation-key-file', attestationKey, '--dry-run'],
      { io: invited.io, connectReader: fakeReader({ registry: registryJson({ admission: 'invite_only', legacy_bond: null }) }) }), 1)
    assert.match(invited.err.join('\n'), /invite-only and this operator is not invited/)
    assert.equal(await runNodeCli(['register', '--runtime', runtime, '--sender', operator, '--attestation-key-file', attestationKey, '--dry-run'],
      { io: capture().io, connectReader: fakeReader({ registry: registryJson({ admission: 'invite_only', legacy_bond: null }), invites: [operator] }) }), 0)
    // Offline dry run: no chain needed when every value is given.
    const offline = capture()
    assert.equal(await runNodeCli(['register', '--proxy', proxy, '--sender', operator, '--attestation-key-file', attestationKey,
      '--relayers', signers.join(','), '--endpoint', '', '--bond', '1000000000000rune', '--dry-run', '--json'], { io: offline.io }), 0)
    assert.deepEqual(JSON.parse(offline.out.join('\n')).messages[0].msg.node.register.endpoint, '')
  })
})

test('D2: a relayer address serves one node; register, update and link refuse one another record lists', async () => {
  await withDir(async dir => {
    const operator = await address(OPERATOR_KEY)
    const signers = await Promise.all(SIGNER_KEYS.map(address))
    const pubkey = toBase64(await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '9')))
    const record = (owner: string, relayers: string[], status: Record<string, unknown> = { active: {} }) => ({
      operator: owner, active: true, status, bond: { denom: 'rune', amount: '1000000000000' }, attestation_pubkey: pubkey,
      relayers: relayers.map(relayer => ({ address: relayer, linked: false })), endpoint: '', registered_height: 1, last_active_height: 1,
    })
    // 60 other records (two pages of 50): the last one, a removed node not yet claimed, still lists the second signer.
    const others = Object.fromEntries(Array.from({ length: 60 }, (_, index) => {
      const owner = thor20(100 + index)
      return [owner, record(owner, index === 59 ? [signers[1]] : [], index === 59 ? { removed: { claimable_height: 29_000_000 } } : { active: {} })]
    }))
    const reader = fakeReader({ registry: registryJson({ admission: 'open' }), nodes: others })
    const attestationKey = keyFile(dir, 'attestation.key', '0'.repeat(63) + '9')
    const run = async (args: string[], connectReader = reader) => {
      const result = capture()
      const code = await runNodeCli([...args, '--rpc', 'https://rpc.example', '--proxy', proxy, '--dry-run', '--json'], { io: result.io, connectReader })
      return { code, err: result.err.join('\n'), out: result.out.join('\n') }
    }
    for (const args of [
      ['register', '--sender', operator, '--attestation-key-file', attestationKey, '--relayers', signers.join(','), '--endpoint', ''],
      ['update', '--sender', operator, '--relayers', signers[1]],
      ['link', '--operator', operator, '--signer', signers[1]],
    ]) {
      const refused = await run(args)
      assert.equal(refused.code, 1, args[0])
      assert.match(refused.err, new RegExp(`serves one node: ${signers[1]} is listed by the node of ${thor20(159)}`), args[0])
    }
    // Free addresses pass; the operator's own record may keep listing its own relayers.
    assert.equal((await run(['register', '--sender', operator, '--attestation-key-file', attestationKey, '--relayers', signers[0], '--endpoint', ''])).code, 0)
    const own = fakeReader({ registry: registryJson({ admission: 'open' }), nodes: { ...others, [operator]: record(operator, [signers[0]]) } })
    assert.equal((await run(['update', '--sender', operator, '--relayers', signers[0]], own)).code, 0)
    assert.equal((await run(['link', '--operator', operator, '--signer', signers[0]], own)).code, 0)
    // Unlinking consents to nobody: nothing to check.
    assert.equal((await run(['unlink', '--signer', signers[1]])).code, 0)
  })
})

test('D2: endpoints follow the contract\'s grammar before anything is signed', async () => {
  await withDir(async dir => {
    const operator = await address(OPERATOR_KEY)
    const attestationKey = keyFile(dir, 'attestation.key', '0'.repeat(63) + '9')
    for (const [endpoint, code] of [
      ['https://node.example:8443/private-api', 0], ['', 0],
      ['https://node.example/private-api?x=1', 1], ['https://Node.example', 1], ['https://user@node.example', 1], ['http://node.example', 1],
    ] as Array<[string, number]>) {
      const result = capture()
      assert.equal(await runNodeCli(['register', '--proxy', proxy, '--sender', operator, '--attestation-key-file', attestationKey,
        '--relayers', '', '--endpoint', endpoint, '--bond', '1000000000000rune', '--dry-run'], { io: result.io }), code, endpoint)
      if (code) assert.match(result.err.join('\n'), /lowercase DNS host/)
    }
    const runtime = join(dir, 'runtime.json')
    writeFileSync(runtime, JSON.stringify({ publicPrefix: 'https://node.example/private-api?v=2', env: { REDACTED_PROXY: proxy, REDACTED_NODE_OPERATOR: operator } }))
    const fromRuntime = capture()
    assert.equal(await runNodeCli(['register', '--runtime', runtime, '--sender', operator, '--attestation-key-file', attestationKey,
      '--relayers', '', '--bond', '1000000000000rune', '--dry-run'], { io: fromRuntime.io }), 1)
    assert.match(fromRuntime.err.join('\n'), /runtime\.json publicPrefix/)
  })
})

test('link sends set_operator from every signer key; the operator is never linked to itself', async () => {
  await withDir(async dir => {
    const operator = await address(OPERATOR_KEY)
    const signers = await Promise.all(SIGNER_KEYS.map(address))
    const files = SIGNER_KEYS.map((hex, index) => keyFile(dir, `relayer-${index + 2}.key`, hex))
    const { io, out, err } = capture()
    assert.equal(await runNodeCli(['link', '--proxy', proxy, '--operator', operator, '--key-file', files[0], '--key-file', files[1], '--dry-run', '--json'], { io }), 0)
    const plan = JSON.parse(out.join('\n'))
    assert.deepEqual(plan.messages.map((item: Record<string, unknown>) => [item.sender, item.msg]), signers.map(sender => [sender, { node: { set_operator: { operator } } }]))
    const addresses = capture()
    assert.equal(await runNodeCli(['address', '--key-file', files[0], '--key-file', files[1], '--json'], { io: addresses.io }), 0)
    assert.deepEqual(JSON.parse(addresses.out.join('\n')), signers)
    for (const item of plan.messages) assert.deepEqual(contractSchemaErrors(schema, 'execute', item.msg), [])
    assert.deepEqual(err, [])
    const self = capture()
    assert.equal(await runNodeCli(['link', '--proxy', proxy, '--operator', operator, '--key-file', keyFile(dir, 'op.key', OPERATOR_KEY), '--dry-run'], { io: self.io }), 1)
    assert.match(self.err.join('\n'), /never linked to itself/)
    const unlink = capture()
    assert.equal(await runNodeCli(['unlink', '--proxy', proxy, '--key-file', files[0], '--dry-run', '--json'], { io: unlink.io }), 0)
    assert.deepEqual(JSON.parse(unlink.out.join('\n')).messages[0].msg, { node: { set_operator: { operator: null } } })
  })
})

test('signing: simulate, sign and broadcast the printed message only after confirmation', async () => {
  await withDir(async dir => {
    const operator = await address(OPERATOR_KEY)
    const operatorKey = keyFile(dir, 'operator.key', OPERATOR_KEY)
    const calls: unknown[] = []
    let network = 'thorchain-1'
    const connectSigner = async () => ({
      async simulate(sender: string, messages: readonly any[]) { calls.push(['simulate', sender, messages.length]); return 200_000 },
      async getSequence() { return { accountNumber: 44, sequence: 7 } },
      getCometClient: () => ({ status: async () => ({ nodeInfo: { network } }) }),
      async sign(sender: string, messages: readonly any[], fee: any, memo: string, signerData: unknown) {
        calls.push(['sign', sender, JSON.parse(Buffer.from(messages[0].value.msg).toString()), messages[0].value.funds, fee, signerData])
        return TxRaw.fromPartial({ bodyBytes: new Uint8Array([1]), authInfoBytes: new Uint8Array([2]), signatures: [new Uint8Array(64)] })
      },
      async broadcastTx(bytes: Uint8Array) {
        calls.push(['broadcast', bytes.length > 0])
        return { transactionHash: 'AB'.repeat(32), height: 28_000_001, code: 0 } as never
      },
    })
    const base = ['bond', '--rpc', 'https://rpc.example', '--proxy', proxy, '--chain-id', 'thorchain-1', '--key-file', operatorKey, '--amount', '5000']
    const nodes = { [operator]: { operator, active: true, status: { active: {} }, bond: { denom: 'tcy', amount: '1' },
      attestation_pubkey: toBase64(await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '9'))),
      relayers: [], endpoint: '', registered_height: 1, last_active_height: 27_999_000 } }
    // Not a terminal and no --yes: nothing is signed.
    const refused = capture()
    assert.equal(await runNodeCli(base, { io: refused.io, connectReader: fakeReader({ nodes }), connectSigner: connectSigner as never }), 4)
    assert.deepEqual(calls, [])
    const declined = capture(async () => false)
    assert.equal(await runNodeCli(base, { io: declined.io, connectReader: fakeReader({ nodes }), connectSigner: connectSigner as never }), 4)
    assert.deepEqual(calls, [])
    const accepted = capture(async () => true)
    assert.equal(await runNodeCli(base, { io: accepted.io, connectReader: fakeReader({ nodes }), connectSigner: connectSigner as never }), 0)
    // The top-up is in the node's own bond currency (k-network: it may differ from the current one). The signature
    // names REDACTED_CHAIN_ID in explicit signer data, with the account number and sequence the RPC gave.
    assert.deepEqual(calls, [
      ['simulate', operator, 1],
      ['sign', operator, { node: { bond: {} } }, [{ denom: 'tcy', amount: '5000' }], { amount: [{ denom: 'rune', amount: '0' }], gas: '260000' },
        { accountNumber: 44, sequence: 7, chainId: 'thorchain-1' }],
      ['broadcast', true],
    ])
    assert.match(accepted.out.at(-1)!, /^Included: (AB){32} at height 28000001 \(code 0\)$/)
    // The RPC reports another network right before the signature: refused with fixed text, nothing signed or sent.
    calls.length = 0
    network = 'thorchain-stagenet-2'
    const elsewhere = capture(async () => true)
    assert.equal(await runNodeCli(base, { io: elsewhere.io, connectReader: fakeReader({ nodes }), connectSigner: connectSigner as never }), 1)
    assert.match(elsewhere.err.join('\n'), /Chain: the RPC serves another network than REDACTED_CHAIN_ID; nothing was signed/)
    assert.deepEqual(calls, [['simulate', operator, 1]])
    // Without REDACTED_CHAIN_ID nothing is signed either (a dry run still prints the plan).
    network = 'thorchain-1'
    calls.length = 0
    const unnamed = capture(async () => true)
    assert.equal(await runNodeCli(base.filter((item, index) => item !== '--chain-id' && base[index - 1] !== '--chain-id'),
      { io: unnamed.io, connectReader: fakeReader({ nodes }), connectSigner: connectSigner as never }), 1)
    assert.match(unnamed.err.join('\n'), /Signing needs REDACTED_CHAIN_ID/)
    assert.deepEqual(calls, [])
    // A reward claim shows what the contract paid (event action=claim_node_rewards).
    assert.deepEqual(rewardsPaid([{ type: 'message', attributes: [{ key: 'action', value: 'x' }] },
      { type: 'wasm', attributes: [{ key: '_contract_address', value: proxy }, { key: 'action', value: 'claim_node_rewards' },
        { key: 'owner', value: operator }, { key: 'amount', value: '120rune,5x/ruji' }, { key: 'more', value: 'false' }] }]),
    { amount: '120rune,5x/ruji', more: false })
    assert.equal(rewardsPaid([{ type: 'wasm', attributes: [{ key: 'action', value: 'heartbeat' }] }]), undefined)
  })
})

test('status reports the node, its signers and activity; the exit code says whether it is active', async () => {
  const operator = await address(OPERATOR_KEY)
  const signers = await Promise.all(SIGNER_KEYS.map(address))
  const pubkey = toBase64(await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '9')))
  const record = (active: boolean) => ({ operator, active, status: active ? { active: {} } : { unbonding: { claimable_height: 28_200_000 } },
    bond: { denom: 'rune', amount: '1000000000000' }, attestation_pubkey: pubkey,
    relayers: [{ address: signers[0], linked: true }, { address: signers[1], linked: false }],
    endpoint: 'https://node.example', registered_height: 1, last_active_height: 27_970_000 })
  const { io, out } = capture()
  assert.equal(await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator, '--json'],
    { io, connectReader: fakeReader({ nodes: { [operator]: record(true) } }) }), 0)
  const status = JSON.parse(out.join('\n'))
  assert.equal(status.node.active, true)
  assert.equal(status.activity_lag_blocks, 30_000)
  assert.equal(status.heartbeat_due, true)
  assert.equal(status.rewards, undefined, 'a k-launch contract has no node rewards')
  const withRewards = capture()
  await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator],
    { io: withRewards.io, connectReader: fakeReader({ nodes: { [operator]: record(true) },
      rewards: { address: operator, claimable: [{ denom: 'rune', amount: '120' }], presence: { epoch: 1944, ended: true, share: [{ denom: 'rune', amount: '7' }] } } }) })
  assert.match(withRewards.out.join('\n'), /rewards claimable: 120rune; epoch 1944 stipend share 7rune \(credited at the next activity or claim\)/)
  // The windows come from the contract, not from the release: its emergency-exit window bounds the
  // heartbeat interval (half of it), its reward epoch (k-network) asks for one heartbeat per epoch.
  assert.deepEqual(status.windows, { heartbeat_blocks: 4_800, emergency_exit_blocks: 100_800, reward_epoch_blocks: null, idle_eviction_blocks: null })
  const shortWindows = async (lag: number, extra: Parameters<typeof fakeReader>[0] = {}) => {
    const out = capture()
    await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator, '--json'], { io: out.io,
      connectReader: fakeReader({ registry: registryJson({ params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 40, emergency_exit_blocks: 1_000 } }),
        nodes: { [operator]: { ...record(true), last_active_height: 28_000_000 - lag } }, ...extra }) })
    return JSON.parse(out.out.join('\n'))
  }
  assert.deepEqual([(await shortWindows(499)).heartbeat_due, (await shortWindows(500)).heartbeat_due], [false, true])
  assert.equal((await shortWindows(499)).windows.heartbeat_blocks, 500)
  // k-network epoch of 30 blocks: the node's last activity (27,999,980) lies in the previous epoch
  // (epochs start at multiples of 30: 27,999,990 is the current one's first block).
  const network = await shortWindows(20, { epochBlocks: 30 })
  assert.equal(network.heartbeat_due, true)
  assert.equal((await shortWindows(10, { epochBlocks: 30 })).heartbeat_due, false)
  assert.equal(network.windows.reward_epoch_blocks, 30)
  const k = { registry: registryJson({ admission: 'open' }) }
  assert.equal((await shortWindows(0, { ...k, codeChecksum: K_NETWORK_REVIEWED_BUILD })).evictable_from_height, 28_000_000 + 201_600)
  assert.equal((await shortWindows(0, { ...k, codeChecksum: 'ab'.repeat(32) })).evictable_from_height, null)
  const text = capture()
  assert.equal(await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator],
    { io: text.io, connectReader: fakeReader({ nodes: { [operator]: record(false) } }) }), 3)
  assert.match(text.out.join('\n'), /NOT ACTIVE \(unbonding\)/)
  assert.match(text.out.join('\n'), /NOT linked \(send link from its key\)/)
  assert.match(text.out.join('\n'), /30000 blocks ago, ALERT/)
  assert.match(text.out.join('\n'), /heartbeat DUE \(after 4800 blocks without activity\)/)
})

test('D16 a registration or a heartbeat says where it left the node: active, on standby or below the minimum', async () => {
  const wasm = (action: string, state: string | undefined, extra: Array<{ key: string; value: string }> = []) => ({ type: 'wasm', attributes: [
    { key: '_contract_address', value: proxy }, { key: 'action', value: action }, { key: 'operator', value: thor20(1) },
    ...(state === undefined ? [] : [{ key: 'state', value: state }]), ...extra] })
  for (const state of ['active', 'standby', 'below_minimum']) {
    assert.equal(nodeStateOf([{ type: 'message', attributes: [] }, wasm('register_node', state)]), state)
    assert.equal(nodeStateOf([wasm('node_heartbeat', state)]), state)
  }
  // No other transaction names one, and nothing else is read as one.
  assert.equal(nodeStateOf([wasm('claim_node_rewards', 'standby')]), undefined)
  assert.equal(nodeStateOf([wasm('register_node', 'unbonding')]), undefined)
  assert.equal(nodeStateOf([wasm('register_node', undefined)]), undefined)
  assert.equal(nodeStateOf([{ type: 'transfer', attributes: [{ key: 'action', value: 'register_node' }, { key: 'state', value: 'active' }] }]), undefined)
  assert.equal(nodeStateOf(undefined), undefined)
  // Through the tool: the line after the transaction's hash, and the JSON field.
  await withDir(async dir => {
    const operator = await address(OPERATOR_KEY)
    const operatorKey = keyFile(dir, 'operator.key', OPERATOR_KEY)
    const connectSigner = (state: string) => async () => ({
      async simulate() { return 200_000 },
      async getSequence() { return { accountNumber: 44, sequence: 7 } },
      getCometClient: () => ({ status: async () => ({ nodeInfo: { network: 'thorchain-1' } }) }),
      async sign() { return TxRaw.fromPartial({ bodyBytes: new Uint8Array([1]), authInfoBytes: new Uint8Array([2]), signatures: [new Uint8Array(64)] }) },
      async broadcastTx() { return { transactionHash: 'AB'.repeat(32), height: 28_000_001, code: 0, events: [wasm('node_heartbeat', state)] } as never },
    })
    const heartbeat = ['heartbeat', '--rpc', 'https://rpc.example', '--proxy', proxy, '--chain-id', 'thorchain-1', '--key-file', operatorKey, '--yes']
    const standby = capture()
    assert.equal(await runNodeCli(heartbeat, { io: standby.io, connectReader: fakeReader(), connectSigner: connectSigner('standby') as never }), 0)
    assert.match(standby.out.at(-1)!, /^Included: (AB){32} at height 28000001 \(code 0\)\nThe node is on standby: it waits for a churn to give it a slot, and heartbeats keep it ready\.$/)
    const json = capture()
    assert.equal(await runNodeCli([...heartbeat, '--json'], { io: json.io, connectReader: fakeReader(), connectSigner: connectSigner('active') as never }), 0)
    assert.deepEqual(JSON.parse(json.out.at(-1)!), { sender: operator, transaction_hash: 'AB'.repeat(32), height: 28_000_001, code: 0, node_state: 'active' })
  })
})

test('D16 status shows where the node stands in the rotation: active or standby, ready, since when, the next churn and its last move', async () => {
  const operator = await address(OPERATOR_KEY)
  const signers = await Promise.all(SIGNER_KEYS.map(address))
  const pubkey = toBase64(await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '9')))
  // The chain is at 28,000,000; the last churn ran at 27,990,000, the next is due 4,400 blocks from now.
  const churn = (overrides: Record<string, unknown> = {}) => ({
    params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, pending_update: null, last_churn_height: 27_990_000,
    next_churn_height: 28_004_400, due: false, active_nodes: 21, standby_nodes: 3, max_active_nodes: 100, ...overrides,
  })
  const record = (overrides: Record<string, unknown> = {}) => ({
    operator, active: false, standby: true, ready: true, active_since: null, status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' },
    attestation_pubkey: pubkey, relayers: [{ address: signers[0], linked: true }, { address: signers[1], linked: true }],
    endpoint: 'https://node.example', registered_height: 1, last_active_height: 27_999_700, ...overrides,
  })
  /** The block of the churn that ran at 27,990,000, with the contract's own event naming who went out and who came in. */
  const block = (join: string[], out: Array<{ operator: string; reason: string }>) => ({ height: 27_990_000, results: [
    { code: 0, events: [{ type: 'wasm-heartbeat', attributes: [] }, { type: 'wasm-churn', attributes: Object.entries({
      _contract_address: proxy, cause: 'crank', height: '27990000', in: JSON.stringify(join), out: JSON.stringify(out), skipped: '0',
      active_nodes: '21', standby_nodes: '3', next_churn_height: '28004400' }).map(([key, value]) => ({ key, value })) }] }] })
  const run = async (args: string[], state: Parameters<typeof fakeReader>[0]) => {
    const { io, out } = capture()
    const code = await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator, ...args], { io, connectReader: fakeReader(state) })
    return { code, text: out.join('\n') }
  }
  const json = async (state: Parameters<typeof fakeReader>[0]) => {
    const result = await run(['--json'], state)
    return { code: result.code, status: JSON.parse(result.text) }
  }

  // On standby: exit 0 (a node in good order), ready, waiting; the last move is read from the latest churn's event.
  const standby = await json({ churn: churn(), nodes: { [operator]: record() }, blocks: { 27_990_000: block([thor20(5)], [{ operator, reason: 'oldest' }]) } })
  assert.equal(standby.code, 0)
  assert.deepEqual(standby.status.churn, {
    state: 'standby', ready: true, active_since: null, next_churn_height: 28_004_400, due: false, blocks_to_next_churn: 4_400, last_churn_height: 27_990_000,
    params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, active_nodes: 21, standby_nodes: 3,
    last_move: { height: 27_990_000, to: 'standby', reason: 'oldest' },
  })
  assert.equal(standby.status.node.standby, true)
  assert.equal(standby.status.node.active, false)
  // The heartbeat follows the chain's window: half of 4,800, and one inside the last window before the next churn (it starts at 27,999,600).
  assert.deepEqual(standby.status.windows, { heartbeat_blocks: 2_400, emergency_exit_blocks: 100_800, reward_epoch_blocks: null, idle_eviction_blocks: null, ready_window_blocks: 4_800 })
  assert.equal(standby.status.heartbeat_due, false, '300 blocks of silence, and the last activity is inside the last window')
  assert.equal((await json({ churn: churn(), nodes: { [operator]: record({ last_active_height: 27_997_000 }) } })).status.heartbeat_due, true, '3,000 blocks of silence')
  assert.equal((await json({ churn: churn(), nodes: { [operator]: record({ last_active_height: 27_999_000 }) } })).status.heartbeat_due, true,
    'only 1,000 blocks of silence, but the last window began at 27,999,600 and the last activity is older: one more is due')
  const text = await run([], { churn: churn(), nodes: { [operator]: record() }, blocks: { 27_990_000: block([thor20(5)], [{ operator, reason: 'oldest' }]) } })
  assert.equal(text.code, 0)
  assert.match(text.text, /node thor1\w+: STANDBY \(active\), bond 1000000000000rune/)
  assert.match(text.text, /churn: waiting for a slot on standby \(it relays and attests nothing\); ready$/m)
  assert.match(text.text, /next churn due at height 28004400 \(in 4400 blocks\); ready window 4800 blocks; 21 of 21 slots held, 3 on standby/)
  assert.match(text.text, /last move: went to standby at height 27990000 \(rotation: the oldest member steps back\)/)
  assert.match(text.text, /heartbeat not due \(after 2400 blocks without activity, once inside the last ready window before each churn\)/)

  // Not ready, and the churn due: it says what that costs.
  const idle = await run([], { churn: churn({ due: true, next_churn_height: 27_999_000 }), nodes: { [operator]: record({ ready: false, last_active_height: 27_990_000 }) } })
  assert.match(idle.text, /NOT READY \(it cannot take a slot until a heartbeat lands\)/)
  assert.match(idle.text, /next churn due at height 27999000 \(DUE NOW: any node may send it\)/)
  assert.match(idle.text, /heartbeat DUE/)

  // In the active set: since when, ready or not; no last move without an event naming the node.
  const active = await json({ churn: churn(), nodes: { [operator]: record({ active: true, standby: false, active_since: 27_000_000 }) },
    blocks: { 27_990_000: block([thor20(5)], [{ operator: thor20(6), reason: 'not_ready' }]) } })
  assert.equal(active.code, 0)
  assert.deepEqual([active.status.churn.state, active.status.churn.active_since, active.status.churn.last_move], ['active', 27_000_000, undefined])
  const joined = await json({ churn: churn(), nodes: { [operator]: record({ active: true, standby: false, active_since: 27_990_000 }) },
    blocks: { 27_990_000: block([operator], []) } })
  assert.deepEqual(joined.status.churn.last_move, { height: 27_990_000, to: 'active' })
  const activeText = await run([], { churn: churn(), nodes: { [operator]: record({ active: true, standby: false, active_since: 27_000_000, ready: false }) } })
  assert.match(activeText.text, /ACTIVE \(active\), bond/)
  assert.match(activeText.text, /churn: in the active set since height 27000000; NOT READY \(a churn moves it to standby unless a heartbeat lands first\)/)
  assert.match(activeText.text, /heartbeat (DUE|not due) \(after 2400 blocks without activity, once inside the last ready window before each churn\)/)
  const reasons = await run([], { churn: churn(), nodes: { [operator]: record() }, blocks: { 27_990_000: block([], [{ operator, reason: 'not_ready' }]) } })
  assert.match(reasons.text, /went to standby at height 27990000 \(it was not ready: no relay or heartbeat within the ready window\)/)

  // A block the RPC cannot answer costs the last move and nothing else; so does an event of another contract.
  const unreadable = await json({ churn: churn(), nodes: { [operator]: record() }, blocks: {} })
  assert.equal(unreadable.code, 0)
  assert.equal(unreadable.status.churn.state, 'standby')
  assert.equal(unreadable.status.churn.last_move, undefined)
  const noBlocks = await json({ churn: churn(), nodes: { [operator]: record() } })
  assert.equal(noBlocks.status.churn.last_move, undefined)
  const foreign = block([], [{ operator, reason: 'oldest' }])
  foreign.results[0].events[1].attributes[0].value = thor20(9)
  assert.equal((await json({ churn: churn(), nodes: { [operator]: record() }, blocks: { 27_990_000: foreign } })).status.churn.last_move, undefined)

  // Neither active nor on standby (below the minimum stake, unbonding), or no record: no rotation to show, and exit 3.
  for (const other of [record({ active: false, standby: false, ready: false, active_since: 27_000_000 }),
    record({ active: false, standby: false, status: { unbonding: { claimable_height: 28_200_000 } } })]) {
    const below = await run([], { churn: churn(), nodes: { [operator]: other } })
    assert.equal(below.code, 3)
    assert.match(below.text, /NOT ACTIVE \(/)
    assert(!/^churn:/m.test(below.text))
    assert.equal((await json({ churn: churn(), nodes: { [operator]: other } })).status.churn, undefined)
  }
  assert.equal((await json({ churn: churn(), nodes: {} })).code, 3)
  // A build without churn: an active node, as before (no rotation, no window).
  const before = await json({ nodes: { [operator]: record({ active: true, standby: false, active_since: undefined, ready: undefined }) } })
  assert.equal(before.code, 0)
  assert.equal(before.status.churn, undefined)
  assert.equal(before.status.windows.ready_window_blocks, undefined)
  assert.equal(before.status.windows.heartbeat_blocks, 4_800)
})

test('rotation, rebond and rewards follow the contract that is deployed', async () => {
  await withDir(async dir => {
    const operator = await address(OPERATOR_KEY)
    const rotated = capture()
    assert.equal(await runNodeCli(['rotate-attestation-key', '--proxy', proxy, '--sender', operator, '--new-key-file', join(dir, 'new.key'), '--dry-run', '--json'],
      { io: rotated.io, randomKey: () => new Uint8Array(32).fill(5) }), 0)
    const pubkey = toBase64(await attestationPublicKey(new Uint8Array(32).fill(5)))
    assert.deepEqual(JSON.parse(rotated.out.join('\n')).messages[0].msg, { node: { update: { attestation_pubkey: pubkey } } })
    assert.match(rotated.err.join('\n'), /dry run: not written/)
    const launch = capture()
    assert.equal(await runNodeCli(['rebond', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run'],
      { io: launch.io, connectReader: fakeReader() }), 1)
    assert.match(launch.err.join('\n'), /no bond-currency switch/)
    const network = capture()
    assert.equal(await runNodeCli(['rebond', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run', '--json'],
      { io: network.io, connectReader: fakeReader({ registry: registryJson({ admission: 'open', legacy_bond: { bond: { denom: 'rune', amount: '1' }, valid_until_height: 1 },
        params: { bond: { denom: 'tcy', amount: '5000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 } }) }) }), 0)
    assert.deepEqual(JSON.parse(network.out.join('\n')).messages[0], {
      type_url: '/cosmwasm.wasm.v1.MsgExecuteContract', sender: operator, contract: proxy,
      msg: { node: { rebond: {} } }, funds: [{ denom: 'tcy', amount: '5000' }],
    })
    // Node rewards (k-network): only where the contract has them, and only when there is something to claim.
    const noRewards = capture()
    assert.equal(await runNodeCli(['claim-rewards', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run'],
      { io: noRewards.io, connectReader: fakeReader() }), 1)
    assert.match(noRewards.err.join('\n'), /has no node rewards/)
    const empty = capture()
    assert.equal(await runNodeCli(['claim-rewards', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run'],
      { io: empty.io, connectReader: fakeReader({ rewards: { address: operator, claimable: [], presence: { epoch: 1944, ended: false, share: [{ denom: 'rune', amount: '5' }] } } }) }), 1)
    assert.match(empty.err.join('\n'), /no node rewards to claim yet/)
    const claim = capture()
    assert.equal(await runNodeCli(['claim-rewards', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run', '--json'],
      { io: claim.io, connectReader: fakeReader({ rewards: { address: operator, claimable: [{ denom: 'rune', amount: '120' }], presence: null } }) }), 0)
    assert.deepEqual(JSON.parse(claim.out.join('\n')).messages[0].msg, { node: { claim_rewards: {} } })
    // Delegation (k-network phase B): operator commands, only where the contract has it.
    const k = { registry: registryJson({ admission: 'open', legacy_bond: null, delegation_enabled: true, delegated: { denom: 'rune', amount: '0' } }) }
    const open = capture()
    assert.equal(await runNodeCli(['open-delegation', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--commission-bps', '500', '--dry-run', '--json'],
      { io: open.io, connectReader: fakeReader(k) }), 0)
    assert.deepEqual(JSON.parse(open.out.join('\n')).messages[0].msg, { node: { open_delegation: { commission_bps: 500 } } })
    for (const [args, reader, pattern] of [
      [['--commission-bps', '2001'], fakeReader(k), /0 to 2,000/],
      [['--commission-bps', '500'], fakeReader(), /no delegation/],
      [['--commission-bps', '500'], fakeReader({ registry: registryJson({ delegation_enabled: false, delegated: { denom: 'rune', amount: '0' } }) }), /switched off/],
    ] as Array<[string[], ReturnType<typeof fakeReader>, RegExp]>) {
      const refused = capture()
      assert.equal(await runNodeCli(['open-delegation', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run', ...args],
        { io: refused.io, connectReader: reader }), 1)
      assert.match(refused.err.join('\n'), pattern)
    }
    const close = capture()
    assert.equal(await runNodeCli(['close-delegation', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run', '--json'],
      { io: close.io, connectReader: fakeReader(k) }), 0)
    assert.deepEqual(JSON.parse(close.out.join('\n')).messages[0].msg, { node: { close_delegation: {} } })
    // Node mimir (k-network): an active operator votes; anyone recounts.
    const mimir = { values: [{ key: 'pause_deposits', value: 0 }, { key: 'strict_screening', value: 1 }, { key: 'deposit_cap', value: 0 }],
      min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 }
    const activeNode = { [operator]: { operator, active: true, status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' },
      attestation_pubkey: toBase64(await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '9'))),
      relayers: [], endpoint: '', registered_height: 1, last_active_height: 1 } }
    const vote = capture()
    assert.equal(await runNodeCli(['mimir-vote', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--key', 'strict_screening', '--value', '1', '--dry-run', '--json'],
      { io: vote.io, connectReader: fakeReader({ mimir, nodes: activeNode }) }), 0)
    assert.deepEqual(JSON.parse(vote.out.join('\n')).messages[0].msg, { node: { mimir_vote: { key: 'strict_screening', value: 1 } } })
    const withdraw = capture()
    assert.equal(await runNodeCli(['mimir-vote', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--key', 'deposit_cap', '--value', 'none', '--dry-run', '--json'],
      { io: withdraw.io, connectReader: fakeReader({ mimir, nodes: activeNode }) }), 0)
    assert.deepEqual(JSON.parse(withdraw.out.join('\n')).messages[0].msg, { node: { mimir_vote: { key: 'deposit_cap', value: null } } })
    for (const [args, reader, pattern] of [
      [['--key', 'strict_screening', '--value', '2'], fakeReader({ mimir, nodes: activeNode }), /Invalid mimir vote/],
      [['--key', 'fees', '--value', '1'], fakeReader({ mimir, nodes: activeNode }), /--key must be/],
      [['--key', 'strict_screening', '--value', '1'], fakeReader({ mimir }), /Only the operator of an active node/],
      [['--key', 'strict_screening', '--value', '1'], fakeReader(), /no node mimir/],
    ] as Array<[string[], ReturnType<typeof fakeReader>, RegExp]>) {
      const refused = capture()
      assert.equal(await runNodeCli(['mimir-vote', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run', ...args],
        { io: refused.io, connectReader: reader }), 1)
      assert.match(refused.err.join('\n'), pattern)
    }
    const tally = capture()
    assert.equal(await runNodeCli(['mimir-tally', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--key', 'pause_deposits', '--dry-run', '--json'],
      { io: tally.io, connectReader: fakeReader({ mimir }) }), 0)
    assert.deepEqual(JSON.parse(tally.out.join('\n')).messages[0].msg, { node: { mimir_tally: { key: 'pause_deposits' } } })
    // D2/D10 switches: the reviewed build answers five keys; both new ones are voted and recounted like the others.
    const d10Schema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-network-d16-proxy-schema.json'), 'utf8'))
    const d10Mimir = { ...mimir, values: [...mimir.values, { key: 'pause_registrations', value: 1 }, { key: 'incident_mode', value: 0 }] }
    for (const [key, value] of [['pause_registrations', '1'], ['incident_mode', '1'], ['incident_mode', 'none']]) {
      const voted = capture()
      assert.equal(await runNodeCli(['mimir-vote', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--key', key, '--value', value, '--dry-run', '--json'],
        { io: voted.io, connectReader: fakeReader({ mimir: d10Mimir, nodes: activeNode }) }), 0, `${key}=${value}`)
      const msg = JSON.parse(voted.out.join('\n')).messages[0].msg
      assert.deepEqual(msg, { node: { mimir_vote: { key, value: value === 'none' ? null : Number(value) } } })
      assert.deepEqual(contractSchemaErrors(d10Schema, 'execute', msg), [])
    }
    const recount = capture()
    assert.equal(await runNodeCli(['mimir-tally', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--key', 'incident_mode', '--dry-run', '--json'],
      { io: recount.io, connectReader: fakeReader({ mimir: d10Mimir }) }), 0)
    assert.deepEqual(JSON.parse(recount.out.join('\n')).messages[0].msg, { node: { mimir_tally: { key: 'incident_mode' } } })
    const twoForSwitch = capture()
    assert.equal(await runNodeCli(['mimir-vote', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--key', 'pause_registrations', '--value', '2', '--dry-run'],
      { io: twoForSwitch.io, connectReader: fakeReader({ mimir: d10Mimir, nodes: activeNode }) }), 1)
    assert.match(twoForSwitch.err.join('\n'), /Invalid mimir vote: pause_registrations takes 0 or 1/)
    const shown = capture()
    await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator],
      { io: shown.io, connectReader: fakeReader({ mimir: d10Mimir, nodes: activeNode }) })
    assert.match(shown.out.join('\n'),
      /node mimir: pause_deposits 0, strict_screening 1, deposit_cap 0, pause_registrations 1, incident_mode 0/)
    // Eviction (k-network): anyone, for a node idle for the contract's window (201,600 blocks in the
    // reviewed build); claim_undelegated with an optional delegator.
    const reviewed = K_NETWORK_REVIEWED_BUILD
    const networkSchema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-network-d16-proxy-schema.json'), 'utf8'))
    const idle = thor20(40)
    const idleNode = (lastActive: number, status: Record<string, unknown> = { active: {} }) => ({ [idle]: {
      operator: idle, active: true, status, bond: { denom: 'rune', amount: '1000000000000' }, attestation_pubkey: activeNode[operator].attestation_pubkey,
      relayers: [], endpoint: '', registered_height: 1, last_active_height: lastActive } })
    const evicted = capture()
    assert.equal(await runNodeCli(['evict', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--operator', idle, '--dry-run', '--json'],
      { io: evicted.io, connectReader: fakeReader({ ...k, codeChecksum: reviewed, nodes: idleNode(28_000_000 - 201_600) }) }), 0)
    assert.deepEqual(evicted.err, [])
    const evictMsg = JSON.parse(evicted.out.join('\n')).messages[0].msg
    assert.deepEqual(evictMsg, { node: { evict: { operator: idle } } })
    assert.deepEqual(contractSchemaErrors(networkSchema, 'execute', evictMsg), [])
    // A build whose idle window this tool does not know (a test build with short windows): no local
    // refusal, the chain's own check decides when the transaction is simulated.
    const unknownBuild = capture()
    assert.equal(await runNodeCli(['evict', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--operator', idle, '--dry-run', '--json'],
      { io: unknownBuild.io, connectReader: fakeReader({ ...k, codeChecksum: 'ab'.repeat(32), nodes: idleNode(28_000_000 - 61) }) }), 0)
    assert.deepEqual(JSON.parse(unknownBuild.out.join('\n')).messages[0].msg, { node: { evict: { operator: idle } } })
    assert.match(unknownBuild.err.join('\n'), /not known here: the chain checks it \(node idle for 61 blocks\)/)
    for (const [args, reader, pattern] of [
      [['--operator', idle], fakeReader({ ...k, codeChecksum: reviewed, nodes: idleNode(28_000_000 - 201_599) }), /evictable from height 28000001/],
      [['--operator', idle], fakeReader({ ...k, nodes: idleNode(1, { unbonding: { claimable_height: 1 } }) }), /not active \(unbonding\)/],
      [['--operator', idle], fakeReader({ ...k }), /No node is registered/],
      [['--operator', idle], fakeReader({ nodes: idleNode(1) }), /no eviction/],
      [[], fakeReader(k), /evict needs --operator/],
    ] as Array<[string[], ReturnType<typeof fakeReader>, RegExp]>) {
      const refused = capture()
      assert.equal(await runNodeCli(['evict', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--dry-run', ...args],
        { io: refused.io, connectReader: reader }), 1)
      assert.match(refused.err.join('\n'), pattern)
    }
    for (const [args, expected] of [
      [[], { node: { claim_undelegated: { operator: idle } } }],
      [['--delegator', thor20(41)], { node: { claim_undelegated: { operator: idle, delegator: thor20(41) } } }],
    ] as Array<[string[], unknown]>) {
      const claimed = capture()
      assert.equal(await runNodeCli(['claim-undelegated', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--operator', idle, '--dry-run', '--json', ...args],
        { io: claimed.io, connectReader: fakeReader(k) }), 0)
      const msg = JSON.parse(claimed.out.join('\n')).messages[0].msg
      assert.deepEqual(msg, expected)
      assert.deepEqual(contractSchemaErrors(networkSchema, 'execute', msg), [])
    }
    const launchDelegation = capture()
    assert.equal(await runNodeCli(['claim-undelegated', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', operator, '--operator', idle, '--dry-run'],
      { io: launchDelegation.io, connectReader: fakeReader() }), 1)
    assert.match(launchDelegation.err.join('\n'), /no delegation/)
    for (const command of ['heartbeat', 'unbond', 'claim']) {
      const result = capture()
      assert.equal(await runNodeCli([command, '--proxy', proxy, '--sender', operator, '--dry-run', '--json'], { io: result.io }), 0)
      assert.deepEqual(contractSchemaErrors(schema, 'execute', JSON.parse(result.out.join('\n')).messages[0].msg), [])
    }
  })
})

test('D10/D10b: reject-pending votes from the operator or a linked relayer account of an active node, checked before anything is signed', async () => {
  const operator = thor20(1)
  const relayer = thor20(2)
  const pubkey = toBase64(await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '9')))
  const record = (overrides: Record<string, unknown> = {}) => ({ operator, active: true, status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' },
    attestation_pubkey: pubkey, relayers: [{ address: relayer, linked: true }], endpoint: '', registered_height: 1, last_active_height: 1, ...overrides })
  // The contract resolves a linked relayer to its node (relayers.rs submitting_node).
  const nodes = { [operator]: record(), [relayer]: record() }
  const entry = (overrides: Record<string, unknown> = {}) => ({
    id: 7, kind: 'deposit', commitment: '0'.repeat(63) + '1', encrypted_note: 'AQ==', amount: { denom: 'rune', amount: '100000000' },
    source: thor20(30), node: thor20(9), deposit_height: 27_999_000, release_height: 28_000_200, status: 'waiting', votes: [], ...overrides,
  })
  const networkSchema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-network-d16-proxy-schema.json'), 'utf8'))
  const reason = "Ozone flag: source THOR:thor1...; basis ozone_online; evidence ofac_sdn (the operator's own check)"
  const run = async (sender: string, args: string[], reader: ReturnType<typeof fakeReader>) => {
    const io = capture()
    const code = await runNodeCli(['reject-pending', '--rpc', 'https://rpc.example', '--proxy', proxy, '--sender', sender, '--dry-run', '--json', ...args],
      { io: io.io, connectReader: reader })
    return { code, out: io.out.join('\n'), err: io.err.join('\n') }
  }
  for (const sender of [operator, relayer]) {
    const voted = await run(sender, ['--id', '7', '--reason', reason], fakeReader({ nodes, pending: { 7: entry() } }))
    assert.equal(voted.code, 0, voted.err)
    const plan = JSON.parse(voted.out)
    assert.deepEqual(plan.messages[0].msg, { reject_pending_deposit: { id: 7, reason } })
    assert.equal(plan.messages[0].sender, sender)
    assert.deepEqual(contractSchemaErrors(networkSchema, 'execute', plan.messages[0].msg), [])
    // The printed shell command quotes the reason safely.
    assert(plan.thornode_cli[0].includes(`'{"reject_pending_deposit":{"id":7,"reason":"Ozone flag: source THOR:thor1...; basis ozone_online; evidence ofac_sdn (the operator'\\''s own check)"}}'`))
  }
  for (const [sender, args, reader, pattern] of [
    [operator, ['--reason', reason], fakeReader({ nodes, pending: { 7: entry() } }), /needs --id/],
    [operator, ['--id', '-1', '--reason', reason], fakeReader({ nodes, pending: { 7: entry() } }), /needs --id/],
    [operator, ['--id', '7'], fakeReader({ nodes, pending: { 7: entry() } }), /needs --reason/],
    [operator, ['--id', '7', '--reason', 'x'.repeat(257)], fakeReader({ nodes, pending: { 7: entry() } }), /needs --reason: 1 to 256/],
    [operator, ['--id', '7', '--reason', 'ünicode'], fakeReader({ nodes, pending: { 7: entry() } }), /needs --reason/],
    [operator, ['--id', '7', '--reason', reason], fakeReader({ nodes }), /no deposit admission window/],
    [operator, ['--id', '8', '--reason', reason], fakeReader({ nodes, pending: { 7: entry() } }), /no pending deposit with this id/],
    [operator, ['--id', '7', '--reason', reason], fakeReader({ nodes, pending: { 7: entry({ votes: [{ operator, reason: 'earlier', active: true }] }) } }),
      /already voted on this pending deposit/],
    // An unlinked relayer (or any other account) is no node's; an inactive node's vote is refused.
    [thor20(5), ['--id', '7', '--reason', reason], fakeReader({ nodes, pending: { 7: entry() } }), /Only the operator or a linked relayer account of an active node/],
    [relayer, ['--id', '7', '--reason', reason], fakeReader({ nodes: { [operator]: record({ active: false, status: { unbonding: { claimable_height: 1 } } }),
      [relayer]: record({ active: false, status: { unbonding: { claimable_height: 1 } } }) }, pending: { 7: entry() } }), /of an active node/],
  ] as Array<[string, string[], ReturnType<typeof fakeReader>, RegExp]>) {
    const refused = await run(sender, args, reader)
    assert.equal(refused.code, 1, `${args.join(' ')}: ${refused.out}`)
    assert.match(refused.err, pattern)
  }
  // Status shows the admission window.
  const admission = {
    admission_delay_blocks: 1_200, incident_delay_blocks: 14_400, effective_delay_blocks: 14_400, pending_update: null,
    incident_mode: true, incident_mimir: true, incident_guardian_until: null, admission_paused: false, pending_count: 4,
    next_release_height: 28_000_200, active_nodes: 3, reject_threshold: 2, max_admissions_per_call: 20, max_reject_reason_bytes: 256,
    update_notice_blocks: 14_400, max_admission_delay_blocks: 14_400, min_incident_delay_blocks: 7_200, max_incident_delay_blocks: 43_200,
  }
  const shown = capture()
  await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator],
    { io: shown.io, connectReader: fakeReader({ nodes, admission }) })
  assert.match(shown.out.join('\n'),
    /admission window: 4 pending, next release at 28000200; delay 14400 blocks \(INCIDENT MODE\); 2 of 3 active nodes reject/)
  const json = capture()
  await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator, '--json'],
    { io: json.io, connectReader: fakeReader({ nodes, admission }) })
  assert.equal(JSON.parse(json.out.join('\n')).admission.pending_count, 4)
})

test('local-chain E2E: REDACTED_RPC_ALLOW_LOOPBACK_HTTP is read from the environment, as the service reads it', async () => {
  const args = ['status', '--rpc', 'http://127.0.0.1:26657', '--proxy', proxy, '--operator', thor20(9)]
  const run = async (env: NodeJS.ProcessEnv, extra: string[] = []) => {
    const io = capture()
    return { code: await runNodeCli([...args, ...extra], { io: io.io, env, connectReader: fakeReader() }), err: io.err.join('\n') }
  }
  // Unset: refused, and the refusal names the variable to set.
  const refused = await run({})
  assert.equal(refused.code, 1)
  assert.match(refused.err, /plain http to this host needs REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true/)
  // Set in the environment it now takes effect (the status is read: no node record, exit code 3).
  assert.deepEqual(await run({ REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true' }), { code: 3, err: '' })
  assert.match((await run({ REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'yes' })).err, /Invalid REDACTED_RPC_ALLOW_LOOPBACK_HTTP/)
  // A --runtime file's env still counts; the environment, when set, decides (like the service's own env).
  await withDir(async dir => {
    const runtime = join(dir, 'runtime.json')
    writeFileSync(runtime, JSON.stringify({ env: { REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true' } }))
    assert.equal((await run({}, ['--runtime', runtime])).code, 3)
    assert.equal((await run({ REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'false' }, ['--runtime', runtime])).code, 1)
  })
})

test('status shows the index mode of the node\'s runtime.json and what it leaves out; a runtime without the setting is own', async () => {
  const operator = thor20(1)
  await withDir(async dir => {
    const show = async (env: Record<string, string> | undefined, ...flags: string[]) => {
      const args = ['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator, ...flags]
      if (env) {
        const runtime = join(dir, 'runtime.json')
        writeFileSync(runtime, JSON.stringify({ env }))
        args.push('--runtime', runtime)
      }
      const io = capture()
      await runNodeCli(args, { io: io.io, connectReader: fakeReader() })
      return io.out.join('\n')
    }
    const index = async (env: Record<string, string> | undefined) => JSON.parse(await show(env, '--json')).index
    assert.deepEqual(await index(undefined), { mode: 'own', off: [] })
    assert.deepEqual(await index({ REDACTED_NODE_INDEX: 'own' }), { mode: 'own', off: [] })
    assert.deepEqual(await index({ REDACTED_NODE_INDEX: 'providers' }), { mode: 'providers', off: ['own_funds_attestations'], deposit_attestations: 'degraded' })
    assert.deepEqual(await index({ REDACTED_NODE_INDEX: 'providers', REDACTED_PROVIDERS_OWN_FUNDS: 'true' }), { mode: 'providers', off: [], deposit_attestations: 'degraded' })
    assert.deepEqual(await index({ REDACTED_NODE_INDEX: 'none' }),
      { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' })
    // In words, on the second line of the plain output.
    assert.match((await show(undefined)).split('\n')[1], /^index: own$/)
    assert.match((await show({ REDACTED_NODE_INDEX: 'providers' })).split('\n')[1], /^index: providers; off: no own-funds attestations; deposit attestations are signed degraded$/)
    assert.match((await show({ REDACTED_NODE_INDEX: 'none' })).split('\n')[1],
      /^index: none; off: no shield is screened \(503 NODE_LIGHT\), no own-funds attestations, no depositor funding-source check; deposit attestations are signed degraded$/)
    // A light node with a tracing RPC screens shields by their senders, and attests own funds (priced by THORNode) on a basis it can trust the
    // RPC on: its own, or two that agree. The shape GET /node publishes, and in words.
    const thirdParty = { REDACTED_NODE_INDEX: 'none', REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example' }
    const NO_OWN_FUNDS = { mode: 'none', off: ['own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders' }
    const SENDERS_ONLY = /^index: none; off: no own-funds attestations, no depositor funding-source check; deposit attestations are signed degraded; shields are screened by their senders and wait in the admission window$/
    for (const [label, env, basis] of [
      ['declared', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' }, 'own'],
      ['this host', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147' }, 'own'],
      ['two that agree', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc2.example' }, 'agreeing'],
    ] as const) {
      assert.deepEqual(await index(env),
        { mode: 'none', off: ['deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders', own_funds: 'thornode', own_funds_rpc: basis }, label)
      assert.match((await show(env)).split('\n')[1], new RegExp('^index: none; off: no depositor funding-source check; deposit attestations are signed degraded; ' +
        'shields are screened by their senders and wait in the admission window unless they are own funds, attested at THORNode\'s pool prices \\(' +
        `${basis === 'own' ? 'on your own tracing RPC' : 'on two tracing RPCs that must agree'}; what is not provably own waits\\)$`), label)
    }
    // A third party's RPC alone, or REDACTED_LIGHT_OWN_FUNDS=false: by their senders alone.
    for (const env of [thirdParty, { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true', REDACTED_LIGHT_OWN_FUNDS: 'false' }]) {
      assert.deepEqual(await index(env), NO_OWN_FUNDS)
      assert.match((await show(env)).split('\n')[1], SENDERS_ONLY)
    }
    // The tracing RPC of a node of another mode changes nothing there.
    assert.deepEqual(await index({ REDACTED_NODE_INDEX: 'own', REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example' }), { mode: 'own', off: [] })
    assert.deepEqual(await index({ REDACTED_NODE_INDEX: 'none', REDACTED_SCREENING_TX_SEARCH_RPC: '' }),
      { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' })
    // A setting that is no mode is an error of the file, said plainly.
    writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ env: { REDACTED_NODE_INDEX: 'light' } }))
    const refused = capture()
    assert.equal(await runNodeCli(['status', '--rpc', 'https://rpc.example', '--proxy', proxy, '--operator', operator, '--runtime', join(dir, 'runtime.json')],
      { io: refused.io, connectReader: fakeReader() }), 1)
    assert.match(refused.err.join('\n'), /Invalid REDACTED_NODE_INDEX/)
  })
})
