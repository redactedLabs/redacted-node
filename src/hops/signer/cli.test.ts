import assert = require('node:assert/strict')
import test = require('node:test')
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fromBase64, fromHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhVerify } from '../primitives/slhdsa'
import { deploymentOf } from '../protocol/deployment'
import { MIMIR_DELAY_FOLLOW_DAO, parseExecuteMsg } from '../protocol/messages'
import { nodeOpDigest, nodeRegisterDigest, setPayoutPayload } from '../protocol/signed'
import { DirectSecp256k1Wallet } from '@cosmjs/proto-signing'

import { chainAddressOf, claimRewardsMessage, endpointRefusal, isLinkRpc, mimirVotePayload, parseArgs, run, updatePayload } from '../cli'
import { onionV3HostOf } from '../protocol/endpoints'
import { linkRelayer, planLink, setOperatorMessage } from '../link'
import { NodeInfo } from '../node/chainTypes'
import { moduleAccount } from '../../v2/screening/fundingSources'
import { REFUSED_MODULE_NAMES } from '../payout'

const proxy = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3'
const operator = 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k'

test('hops-cli: fresh keys written once and owner-only; register carries both proofs of possession; the E-2 mimir vote carries the cold key\'s OperatorAuth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-cli-'))
  try {
    const lines: string[] = []
    const out = (line: string) => lines.push(line)
    run(['keygen', '--kind', 'attest', '--out', join(dir, 'attest.key')], out)
    run(['keygen', '--kind', 'operator', '--out', join(dir, 'operator.key')], out)
    assert.equal(statSync(join(dir, 'attest.key')).mode & 0o777, 0o600)
    assert.throws(() => run(['keygen', '--kind', 'attest', '--out', join(dir, 'attest.key')], out), /never overwritten/)
    const [attestVk, operatorVk] = lines
    assert.equal(attestVk.length, 64)
    assert.equal(operatorVk.length, 96)
    run(['pubkey', '--kind', 'attest', '--key', join(dir, 'attest.key')], out)
    assert.equal(lines[2], attestVk)
    run(['register', '--attest-key', join(dir, 'attest.key'), '--operator-key', join(dir, 'operator.key'), '--operator', operator,
      '--endpoint', 'https://node.example/private-api', '--relayers', 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9', '--chain-id', 'thorchain-1', '--proxy', proxy], out)
    const register = JSON.parse(lines[3])
    assert.doesNotThrow(() => parseExecuteMsg(register))
    const deployment = deploymentOf('thorchain-1', proxy)
    const digest = nodeRegisterDigest(deployment, operator, fromHex(attestVk), fromHex(operatorVk))
    assert.ok(slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(register.node.register.pop_attest), fromHex(attestVk)))
    assert.ok(slhVerify(SLH_DSA_SHA2_192S, digest, fromBase64(register.node.register.pop_operator), fromHex(operatorVk)))
    run(['mimir-vote', '--operator-key', join(dir, 'operator.key'), '--operator', operator, '--value', '1', '--nonce', '4', '--expiry', '1000600',
      '--chain-id', 'thorchain-1', '--proxy', proxy], out)
    const vote = JSON.parse(lines[4])
    assert.doesNotThrow(() => parseExecuteMsg(vote))
    assert.deepEqual([vote.node.mimir_vote.key, vote.node.mimir_vote.value, vote.node.mimir_vote.op.nonce], ['pause_registrations', 1, 4])
    const opDigest = nodeOpDigest(deployment, operator, 'mimir_vote', mimirVotePayload('pause_registrations', 1), 4, 1_000_600)
    assert.ok(slhVerify(SLH_DSA_SHA2_192S, opDigest, fromBase64(vote.node.mimir_vote.op.signature), fromHex(operatorVk)))
    assert.throws(() => parseArgs(['keygen', '--kind']), /Invalid argument/)
    assert.throws(() => run(['register', '--chain-id', 'thorchain-1', '--proxy', proxy, '--operator', operator, '--endpoint', 'http://node.example'], out), /https/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hops-cli mimir-vote, errata E-89: the entry waits deposit_delay and return_delay take 0 to 14,400 blocks, dao or none; values outside a key\'s range are refused before signing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-cli-'))
  try {
    const lines: string[] = []
    const out = (line: string) => lines.push(line)
    run(['keygen', '--kind', 'operator', '--out', join(dir, 'operator.key')], out)
    const operatorVk = lines[0]
    const deployment = deploymentOf('thorchain-1', proxy)
    const vote = (key: string, value: string, nonce = 7) => {
      run(['mimir-vote', '--operator-key', join(dir, 'operator.key'), '--operator', operator, '--key', key, '--value', value, '--nonce', String(nonce), '--expiry', '1000600',
        '--chain-id', 'thorchain-1', '--proxy', proxy], out)
      return JSON.parse(lines[lines.length - 1])
    }
    // 12 h, at once, the DAO's window again, and withdrawn; each signed over the value the message carries.
    for (const [key, value, sent] of [['deposit_delay', '7200', 7_200], ['return_delay', '0', 0], ['deposit_delay', 'dao', MIMIR_DELAY_FOLLOW_DAO],
      ['return_delay', 'dao', MIMIR_DELAY_FOLLOW_DAO], ['deposit_delay', '14400', 14_400], ['return_delay', 'none', null]] as const) {
      const message = vote(key, value)
      assert.doesNotThrow(() => parseExecuteMsg(message))
      assert.deepEqual([message.node.mimir_vote.key, message.node.mimir_vote.value], [key, sent])
      const opDigest = nodeOpDigest(deployment, operator, 'mimir_vote', mimirVotePayload(key, sent), 7, 1_000_600)
      assert.ok(slhVerify(SLH_DSA_SHA2_192S, opDigest, fromBase64(message.node.mimir_vote.op.signature), fromHex(operatorVk)), `${key} ${value}`)
    }
    assert.equal(MIMIR_DELAY_FOLLOW_DAO, 4_294_967_295, 'the proxy\'s FOLLOW_DAO (u32::MAX)')
    const signed = lines.length
    assert.throws(() => vote('deposit_delay', '14401'), /0 to 14400/)
    assert.throws(() => vote('return_delay', 'soon'), /number of blocks, dao or none/)
    assert.throws(() => vote('deposit_delay', String(MIMIR_DELAY_FOLLOW_DAO)), /--value dao/)
    assert.throws(() => vote('pause_deposits', 'dao'), /deposit_delay and return_delay only/)
    assert.throws(() => vote('pause_deposits', '2'), /0 or 1/)
    assert.throws(() => vote('deposit_cap', '10001'), /0 to 10000/)
    assert.throws(() => vote('entry_wait', '7200'), /--key must be one of/)
    assert.equal(lines.length, signed, 'nothing signed for a refused value')
    // The switches as before.
    assert.equal(vote('incident_mode', '1').node.mimir_vote.value, 1)
    assert.equal(vote('deposit_cap', '10000').node.mimir_vote.value, 10_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hops-cli: a chain key (the relayer account) written once and owner-only, in the credential format; its address is the one cosmjs derives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-cli-'))
  try {
    const lines: string[] = []
    const out = (line: string) => lines.push(line)
    const file = join(dir, 'relayer.key')
    run(['keygen', '--kind', 'chain', '--out', file], out)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const text = readFileSync(file, 'utf8')
    assert.match(text, /^[0-9a-f]{64}\n$/)
    assert.match(lines[0], /^thor1[02-9ac-hj-np-z]{38}$/)
    const wallet = await DirectSecp256k1Wallet.fromKey(Buffer.from(text.trim(), 'hex'), 'thor')
    assert.equal((await wallet.getAccounts())[0].address, lines[0])
    assert.throws(() => run(['keygen', '--kind', 'chain', '--out', file], out), /never overwritten/)
    run(['address', '--key', file], out)
    assert.equal(lines[1], lines[0])
    run(['address', '--key', file, '--prefix', 'sthor'], out)
    assert.match(lines[2], /^sthor1/)
    // A known key: the address cosmjs gives it.
    const known = Buffer.alloc(32, 7)
    assert.equal(chainAddressOf(known), (await (await DirectSecp256k1Wallet.fromKey(known, 'thor')).getAccounts())[0].address)
    assert.throws(() => chainAddressOf(Buffer.alloc(32)), 'zero is no private key')
    assert.throws(() => chainAddressOf(Buffer.alloc(32, 0xff)), 'not below the order')
    chmodSync(file, 0o644)
    assert.throws(() => run(['address', '--key', file], out), /owner only/)
    const bad = join(dir, 'bad.key')
    writeFileSync(bad, 'XYZ', { mode: 0o600 })
    assert.throws(() => run(['address', '--key', bad], out), /64 lowercase hex/)
    assert.throws(() => run(['keygen', '--kind', 'chain', '--out', join(dir, 'x.key'), '--prefix', 'THOR'], out), /--prefix/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hops-cli set-payout (errata E-79): the cold key signs row 3 with op_kind 8 over the payout; what the proxy would refuse never gets a signature', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-cli-'))
  try {
    const lines: string[] = []
    const out = (line: string) => lines.push(line)
    run(['keygen', '--kind', 'operator', '--out', join(dir, 'operator.key')], out)
    const operatorVk = fromHex(lines[0])
    const deployment = deploymentOf('thorchain-1', proxy)
    const payout = 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9'
    const common = ['--operator-key', join(dir, 'operator.key'), '--operator', operator, '--nonce', '28400000', '--expiry', '28400300', '--chain-id', 'thorchain-1', '--proxy', proxy]
    run(['set-payout', payout, ...common], out)
    const message = JSON.parse(lines[1])
    assert.deepEqual(parseExecuteMsg(message).canonical, message, 'the node\'s own schema takes it as it is')
    assert.deepEqual([message.node.set_payout.operator, message.node.set_payout.payout, message.node.set_payout.op.nonce, message.node.set_payout.op.expiry_height],
      [operator, payout, 28_400_000, 28_400_300])
    const signature = fromBase64(message.node.set_payout.op.signature)
    assert.ok(slhVerify(SLH_DSA_SHA2_192S, nodeOpDigest(deployment, operator, 'set_payout', setPayoutPayload(payout), 28_400_000, 28_400_300), signature, operatorVk))
    // Over the payout it names, and only as op_kind 8: a signature of `claim` or of another address is another digest.
    assert.equal(slhVerify(SLH_DSA_SHA2_192S, nodeOpDigest(deployment, operator, 'claim', setPayoutPayload(payout), 28_400_000, 28_400_300), signature, operatorVk), false)
    assert.equal(slhVerify(SLH_DSA_SHA2_192S, nodeOpDigest(deployment, operator, 'set_payout', setPayoutPayload(operator), 28_400_000, 28_400_300), signature, operatorVk), false)

    const before = lines.length
    assert.throws(() => run(['set-payout', ...common], out), /set-payout <address>/)
    assert.throws(() => run(['set-payout', 'no-address', ...common], out), /set-payout <address>/)
    assert.throws(() => run(['set-payout', 'cosmos1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9', ...common], out), /set-payout <address>/)
    // `--payout` is no way around the address that is printed in front of it.
    assert.throws(() => run(['set-payout', '--payout', payout, ...common], out), /set-payout <address>/)
    assert.throws(() => run(['set-payout', proxy, ...common], out), /InvalidParams/)
    for (const name of REFUSED_MODULE_NAMES) assert.throws(() => run(['set-payout', moduleAccount(name), ...common], out), /InvalidRecipient/, name)
    assert.throws(() => run(['set-payout', operator, ...common], out), /chain address/)
    const noNonce = common.filter((item, index) => item !== '--nonce' && common[index - 1] !== '--nonce')
    assert.throws(() => run(['set-payout', payout, ...noNonce], out), /--nonce and --expiry/)
    // A nonce signed ahead of the registration: op_nonce starts at its height, so it never lands.
    const zero = common.map((item, index) => (common[index - 1] === '--nonce' ? '0' : item))
    assert.throws(() => run(['set-payout', payout, ...zero], out), /--nonce 0 cannot land/)
    assert.equal(lines.length, before, 'nothing was printed, so nothing was signed')
    // The contract's own rule is wider: the chain address is the operator's choice, said out loud.
    run(['set-payout', operator, '--allow-chain-address', ...common], out)
    assert.equal(JSON.parse(lines[lines.length - 1]).node.set_payout.payout, operator)
    assert.deepEqual(parseArgs(['set-payout', payout, '--nonce', '5']), { command: 'set-payout', options: { nonce: '5' }, address: payout })
    assert.throws(() => parseArgs(['unbond', payout]), /Invalid argument/)
    // A wrong key file signs nothing either.
    assert.throws(() => run(['set-payout', payout, ...common.map(item => (item === join(dir, 'operator.key') ? join(dir, 'none.key') : item))], out))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hops-cli claim-rewards (errata E-79): no key, both forms; hops-cli payout and claim-rewards --rpc refuse what is no address and any RPC but https or this host', async () => {
  const lines: string[] = []
  const out = (line: string) => lines.push(line)
  run(['claim-rewards'], out)
  assert.deepEqual(JSON.parse(lines[0]), { node: { claim_rewards: {} } })
  run(['claim-rewards', '--operator', operator], out)
  assert.deepEqual(JSON.parse(lines[1]), { node: { claim_rewards: { operator } } })
  assert.deepEqual(claimRewardsMessage(operator), JSON.parse(lines[1]))
  for (const line of lines) assert.doesNotThrow(() => parseExecuteMsg(JSON.parse(line)))
  assert.throws(() => run(['claim-rewards', '--operator', 'no-address'], out), /--operator/)
  // On a stagenet the prefix comes from the proxy or --prefix: another network's address is refused.
  assert.throws(() => run(['claim-rewards', '--operator', operator, '--prefix', 'sthor'], out), /--operator/)
  await assert.rejects(Promise.resolve(run(['claim-rewards', '--operator', operator, '--rpc', 'http://10.1.2.3:27147', '--proxy', proxy], out)), /--rpc must be/)
  await assert.rejects(Promise.resolve(run(['claim-rewards', '--rpc', 'http://127.0.0.1:27147', '--proxy', proxy], out)), /--operator and --proxy are required/)
  await assert.rejects(Promise.resolve(run(['claim-rewards', '--operator', operator, '--rpc', 'http://127.0.0.1:27147'], out)), /--operator and --proxy are required/)
  await assert.rejects(Promise.resolve(run(['payout', '--operator', operator, '--proxy', proxy], out)), /--rpc must be/)
  await assert.rejects(Promise.resolve(run(['payout', '--operator', operator, '--proxy', proxy, '--rpc', 'http://10.1.2.3:27147'], out)), /--rpc must be/)
  await assert.rejects(Promise.resolve(run(['payout', '--proxy', proxy, '--rpc', 'http://127.0.0.1:27147'], out)), /--operator and --proxy are required/)
  await assert.rejects(Promise.resolve(run(['payout', '--operator', operator, '--proxy', 'no-address', '--rpc', 'http://127.0.0.1:27147'], out)), /--proxy/)
  await assert.rejects(Promise.resolve(run(['payout', '--operator', 'no-address', '--proxy', proxy, '--rpc', 'http://127.0.0.1:27147'], out)), /--operator/)
  assert.equal(lines.length, 2)
  // The help names them.
  run(['help'], out)
  for (const name of ['set-payout', 'claim-rewards', 'payout']) assert.match(lines[2], new RegExp(`\\b${name}\\b`))
})

test('hops-cli: update-node (relayers, endpoint), unbond and claim carry the cold key\'s OperatorAuth over the proxy\'s op_payload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-cli-'))
  try {
    const lines: string[] = []
    const out = (line: string) => lines.push(line)
    run(['keygen', '--kind', 'operator', '--out', join(dir, 'operator.key')], out)
    const operatorVk = fromHex(lines[0])
    const deployment = deploymentOf('thorchain-1', proxy)
    const common = ['--operator-key', join(dir, 'operator.key'), '--operator', operator, '--nonce', '7', '--expiry', '1000600', '--chain-id', 'thorchain-1', '--proxy', proxy]
    const relayer = 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9'
    run(['update-node', '--relayers', relayer, '--endpoint', 'https://node2.example/private-api/hops/v1', ...common], out)
    const update = JSON.parse(lines[1])
    assert.doesNotThrow(() => parseExecuteMsg(update))
    assert.deepEqual([update.node.update.attest_vk, update.node.update.relayers, update.node.update.endpoint, update.node.update.pop_attest],
      [null, [relayer], 'https://node2.example/private-api/hops/v1', null])
    // WP-C's update_payload: opt(attest_vk) ‖ opt(operator_vk) ‖ opt(relayers) ‖ opt(endpoint) ‖ opt(pop_attest) ‖ opt(pop_operator).
    const payload = updatePayload({ relayers: [relayer], endpoint: 'https://node2.example/private-api/hops/v1' })
    assert.ok(slhVerify(SLH_DSA_SHA2_192S, nodeOpDigest(deployment, operator, 'update', payload, 7, 1_000_600), fromBase64(update.node.update.op.signature), operatorVk))
    for (const kind of ['unbond', 'claim'] as const) {
      run([kind, ...common], out)
      const message = JSON.parse(lines[lines.length - 1])
      assert.doesNotThrow(() => parseExecuteMsg(message))
      assert.deepEqual(Object.keys(message.node[kind]), ['op'])
      // relayers.rs: Unbond and Claim are signed over an empty op_payload (op_kind 2 and 3).
      assert.ok(slhVerify(SLH_DSA_SHA2_192S, nodeOpDigest(deployment, operator, kind, new Uint8Array(0), 7, 1_000_600), fromBase64(message.node[kind].op.signature), operatorVk))
    }
    assert.throws(() => run(['update-node', ...common], out), /--relayers, --endpoint or both/)
    assert.throws(() => run(['update-node', '--endpoint', 'http://node.example', ...common], out), /https/)
    assert.throws(() => run(['update-node', '--relayers', 'cosmos1x', ...common], out), /account addresses/)
    assert.throws(() => run(['unbond', ...common.filter((item, index) => index < 4)], out), /--nonce and --expiry|--chain-id/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hops-cli link: the relayer account\'s set_operator, checked against the node before it is sent and after', async () => {
  const relayer = 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9'
  const other = 'thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2'
  const message = setOperatorMessage(operator)
  assert.deepEqual(message, { node: { set_operator: { operator } } })
  assert.doesNotThrow(() => parseExecuteMsg(message))
  const plan = planLink({ relayer, operator, proxy })
  assert.throws(() => planLink({ relayer: operator, operator, proxy }), /operator's own account/)
  assert.throws(() => planLink({ relayer, operator, proxy, expectRelayer: other }), /holds the account .* not thor1lfxc7/)
  assert.throws(() => planLink({ relayer, operator: 'cosmos1x', proxy }), /--operator/)
  assert.throws(() => planLink({ relayer, operator, proxy: 'thor1nope' }), /--proxy/)
  const nodeWith = (relayers: Array<{ address: string; linked: boolean }>): NodeInfo =>
    ({ operator, active: false, standby: true, relayers, endpoint: 'https://node1.example/private-api/hops/v1', lastActiveHeight: 0 })
  // a chain stand-in: the node's record, and a send that links when the node names the relayer
  const chain = (initial: NodeInfo | undefined) => {
    let record = initial
    const sent: unknown[] = []
    return {
      sent,
      deps: {
        node: async () => record,
        send: async (msg: unknown) => {
          sent.push(msg)
          if (record) record = { ...record, relayers: record.relayers.map(item => (item.address === relayer ? { ...item, linked: true } : item)) }
          return { txHash: 'AB'.repeat(32), height: 1234, code: 0 }
        },
      },
    }
  }
  const lines: string[] = []
  const out = (line: string) => lines.push(line)
  // registered, named, not linked: sent once, then shown linked
  const named = chain(nodeWith([{ address: other, linked: true }, { address: relayer, linked: false }]))
  assert.equal(await linkRelayer(plan, named.deps, out), 'linked')
  assert.deepEqual(named.sent, [message])
  assert.match(lines.join('\n'), /sent: tx ABAB.* at height 1234[\s\S]*linked: node /)
  // already linked: nothing sent
  assert.equal(await linkRelayer(plan, named.deps, out), 'already-linked')
  assert.equal(named.sent.length, 1)
  // a dry run reads and prints, sends nothing
  const dry = chain(nodeWith([{ address: relayer, linked: false }]))
  assert.equal(await linkRelayer(plan, dry.deps, out, { dryRun: true }), 'dry-run')
  assert.equal(dry.sent.length, 0)
  // registered without this relayer: refused, nothing sent
  const foreign = chain(nodeWith([{ address: other, linked: false }]))
  await assert.rejects(linkRelayer(plan, foreign.deps, out), /names the relayer accounts thor1lfxc7.*not thor1zks.*update-node --relayers/)
  assert.equal(foreign.sent.length, 0)
  // not registered yet: linked ahead
  const ahead = chain(undefined)
  assert.equal(await linkRelayer(plan, ahead.deps, out), 'linked-ahead')
  assert.equal(ahead.sent.length, 1)
  // sent, but the chain does not show the link: an error, never a quiet success
  const stuck = { node: async () => nodeWith([{ address: relayer, linked: false }]), send: async () => ({ txHash: 'CD'.repeat(32), code: 0 }) }
  await assert.rejects(linkRelayer(plan, stuck, out), /does not show .* linked/)
})

test('hops-cli link: its arguments (the RPC on this host\'s loopback or https, an owner-only key file) are checked before anything is read or sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-cli-'))
  try {
    const out = () => undefined
    assert.deepEqual(parseArgs(['link', '--dry-run', '--rpc', 'http://127.0.0.1:27147']).options, { 'dry-run': 'true', rpc: 'http://127.0.0.1:27147' })
    assert.deepEqual(parseArgs(['link', '--rpc', 'x', '--dry-run']).options, { rpc: 'x', 'dry-run': 'true' })
    for (const good of ['http://127.0.0.1:27147', 'http://localhost:26657/', 'http://[::1]:27147', 'https://rpc.example.org']) assert.ok(isLinkRpc(good), good)
    for (const bad of ['http://10.0.0.1:27147', 'http://rpc.example.org', 'ftp://127.0.0.1:1', '']) assert.ok(!isLinkRpc(bad), bad)
    const key = join(dir, 'relayer.key')
    run(['keygen', '--kind', 'chain', '--out', key], out)
    const common = ['--key', key, '--operator', operator, '--proxy', proxy, '--chain-id', 'thorchain-1']
    await assert.rejects(Promise.resolve(run(['link', ...common, '--rpc', 'http://10.1.2.3:27147'], out)), /--rpc must be/)
    await assert.rejects(Promise.resolve(run(['link', ...common.slice(0, 6), '--rpc', 'http://127.0.0.1:27147'], out)), /--chain-id/)
    await assert.rejects(Promise.resolve(run(['link', ...common, '--rpc', 'http://127.0.0.1:27147', '--gas-price', 'free'], out)), /--gas-price/)
    await assert.rejects(Promise.resolve(run(['link', ...common, '--rpc', 'http://127.0.0.1:27147', '--relayer', 'thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2'], out)), /holds the account/)
    chmodSync(key, 0o644)
    await assert.rejects(Promise.resolve(run(['link', ...common, '--rpc', 'http://127.0.0.1:27147'], out)), /owner only/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The endpoint as the proxy's registry takes it (validate_endpoint, protocol/endpoints.ts), before anything is signed: release B's rule by
// default (https only), release C's with --release c (also http for a v3 .onion host). Before, any printable https URL passed and the proxy
// refused the rest after the offline signature.
test('hops-cli register and update-node: --endpoint as the registry takes it; http only for a v3 .onion host and only with --release c', () => {
  const onion = onionV3HostOf(new Uint8Array(32).fill(7))
  const typo = `${onion.slice(0, 10)}${onion[10] === 'a' ? 'b' : 'a'}${onion.slice(11)}`
  assert.equal(endpointRefusal('https://node.example/private-api/hops/v1', 'b'), undefined)
  assert.equal(endpointRefusal(`https://${onion}/hops/v1`, 'b'), undefined)
  assert.equal(endpointRefusal(`http://${onion}/hops/v1`, 'c'), undefined)
  assert.match(endpointRefusal(`http://${onion}/hops/v1`, 'b') ?? '', /release B's registry takes https only .*--release c/)
  assert.match(endpointRefusal('http://node.example', 'c') ?? '', /http only for a v3 \.onion host/)
  assert.match(endpointRefusal(`https://${typo}/hops/v1`, 'b') ?? '', /not a v3 one whose checksum holds/)
  assert.match(endpointRefusal(`http://${typo}/hops/v1`, 'c') ?? '', /not a v3 one whose checksum holds/)
  assert.match(endpointRefusal('https://expyuzz4wqqyqhjn.onion', 'b') ?? '', /not a v3 one/)
  // Errata E-114 as cut (2fc4801): release C's registry takes no name under a v3 address, under https either; release B's takes it as a DNS name.
  assert.match(endpointRefusal(`https://www.${onion}/hops/v1`, 'c') ?? '', /a \.onion host must be exactly a v3 address/)
  assert.equal(endpointRefusal(`https://www.${onion}/hops/v1`, 'b'), undefined)
  assert.match(endpointRefusal('https://Node.example', 'b') ?? '', /the host must be lowercase/)
  assert.match(endpointRefusal('https://node.example:0', 'b') ?? '', /the port must be 1 to 65535/)
  assert.match(endpointRefusal('https://node.example/?x=1', 'b') ?? '', /the path may hold/)
  assert.match(endpointRefusal(`https://node.example/${'a'.repeat(250)}`, 'b') ?? '', /256 bytes/)
  assert.match(endpointRefusal('', 'c') ?? '', /https URL/)
  assert.match(endpointRefusal(undefined, 'c') ?? '', /https URL/)
  const dir = mkdtempSync(join(tmpdir(), 'hops-cli-'))
  try {
    const lines: string[] = []
    const out = (line: string) => lines.push(line)
    run(['keygen', '--kind', 'attest', '--out', join(dir, 'attest.key')], out)
    run(['keygen', '--kind', 'operator', '--out', join(dir, 'operator.key')], out)
    const keys = ['--attest-key', join(dir, 'attest.key'), '--operator-key', join(dir, 'operator.key'), '--operator', operator, '--chain-id', 'thorchain-1', '--proxy', proxy]
    assert.throws(() => run(['register', ...keys, '--endpoint', `http://${onion}/hops/v1`], out), /release B's registry takes https only/)
    assert.throws(() => run(['register', ...keys, '--endpoint', `http://${onion}/hops/v1`, '--release', 'b'], out), /release B's registry takes https only/)
    assert.throws(() => run(['register', ...keys, '--endpoint', 'https://node.example', '--release', 'd'], out), /--release must be b or c/)
    assert.throws(() => run(['register', ...keys, '--endpoint', 'https://Node.example/hops/v1'], out), /lowercase/)
    const signed = lines.length
    assert.throws(() => run(['register', ...keys, '--endpoint', `https://www.${onion}/hops/v1`, '--release', 'c'], out), /exactly a v3 address/)
    assert.equal(lines.length, signed, 'nothing signed')
    run(['register', ...keys, '--endpoint', `http://${onion}/hops/v1`, '--release', 'c'], out)
    const register = JSON.parse(lines[lines.length - 1])
    assert.doesNotThrow(() => parseExecuteMsg(register))
    assert.equal(register.node.register.endpoint, `http://${onion}/hops/v1`)
    const common = ['--operator-key', join(dir, 'operator.key'), '--operator', operator, '--nonce', '7', '--expiry', '1000600', '--chain-id', 'thorchain-1', '--proxy', proxy]
    assert.throws(() => run(['update-node', '--endpoint', `http://${onion}:8080/hops/v1`, ...common], out), /release B's registry takes https only/)
    assert.throws(() => run(['update-node', '--endpoint', `http://${typo}/hops/v1`, '--release', 'c', ...common], out), /checksum/)
    run(['update-node', '--endpoint', `http://${onion}:8080/hops/v1`, '--release', 'c', ...common], out)
    const update = JSON.parse(lines[lines.length - 1])
    assert.doesNotThrow(() => parseExecuteMsg(update))
    assert.equal(update.node.update.endpoint, `http://${onion}:8080/hops/v1`)
    assert.deepEqual(update.node.update.relayers, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
