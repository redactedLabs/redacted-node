import assert = require('node:assert/strict')
import test = require('node:test')

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { fromBase64, fromHex32, toHex } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { SLH_DSA_SHA2_128S, slhVerify } from '../primitives/slhdsa'
import {
  accountSaltOf, boundRelayer, canonicalJson, EXECUTE_SCHEMAS, expiryOf, nullifiersOf, parseExecuteMsg, parseRelayMessage, PROOF_CARRYING, RELAYABLE, relayFormOf,
  VERIFIER_SCHEMAS, verifyMessage, ZK_ACTIONS,
} from './messages'
import { tagged } from './schema'
import { assetForm, canonicalCalls, encodePolicy, KEY_FULL, KEY_SAFE, KeyKind, Policy, policyDigest, PolicyOp, policyOps, ThorAllow, thorAllowCode, ThorchainAssetJson } from './signed'
import { SchemaError } from './schema'
import { deploymentOf } from './deployment'
import { loadVector } from '../testing/vectors'

const hex = (byte: string) => byte.repeat(32)
const sig128 = Buffer.alloc(7_856).toString('base64')
const address = 'thor1gqdqn8l2xxew7wuv7vnhpj5d8n40h4s2maymdu'
const account = 'thor106795mdrxvudpl9774awkqvhdtqhxtszc02znq40v4gjv22mmcnqflfyrc'
const proof = Buffer.from([1, 1, 1, 0, 0, 0, 0]).toString('base64')

const withdraw = (extra: Record<string, unknown> = {}) => ({ withdraw: {
  nullifiers: [hex('11')], root: hex('22'), cm_out: hex('33'), hc: hex('44'), recipient: address, denom: 'rune', amount: '5000',
  home_only: false, relayer: address, expiry_height: 100, ...extra,
} })

test('messages: strict schemas refuse unknown fields, wrong types and non-canonical values', () => {
  assert.doesNotThrow(() => parseExecuteMsg(withdraw()))
  const refused = [
    withdraw({ extra: 1 }), withdraw({ amount: '0' }), withdraw({ amount: 5000 }), withdraw({ amount: '05' }), withdraw({ root: hex('2').toUpperCase() }),
    withdraw({ recipient: address.toUpperCase() }), withdraw({ nullifiers: [] }), withdraw({ nullifiers: [hex('11'), hex('12'), hex('13')] }),
    withdraw({ proof }), withdraw({ proof_hash: hex('55') }), withdraw({ expiry_height: -1 }), withdraw({ expiry_height: 1.5 }), withdraw({ home_only: 'false' }),
    { withdraw: withdraw().withdraw, merge: {} }, { no_such_message: {} }, [], 'withdraw',
  ]
  for (const message of refused) assert.throws(() => parseExecuteMsg(message), SchemaError, JSON.stringify(message).slice(0, 80))
})

test('messages (open-all N7): a denomination of the proxy\'s valid_native_denom form, upper case included, parses; others are refused', () => {
  for (const denom of ['rune', 'RUNE', 'x/ruji', 'thor.tcy', 'btc-btc', 'ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2']) {
    assert.equal(parseExecuteMsg(withdraw({ denom })).body.denom, denom, denom)
  }
  for (const denom of ['ru', '1rune', '*', 'rune coin', '', 'r'.repeat(129), 'é-coin']) {
    assert.throws(() => parseExecuteMsg(withdraw({ denom })), SchemaError, denom)
  }
})

test('messages (errata E-79): node.set_payout needs its cold signature; node.claim_rewards keeps its old JSON and names an operator; neither is relayable', () => {
  const op = { nonce: 12, expiry_height: 100, signature: Buffer.alloc(16_224).toString('base64') }
  const setPayout = { node: { set_payout: { operator: address, payout: account, op } } }
  assert.deepEqual(parseExecuteMsg(setPayout).canonical, setPayout)
  for (const body of [{ operator: address, payout: account }, { operator: address, op }, { payout: account, op }, { operator: 'no address', payout: account, op },
    { operator: address, payout: 'no address', op }, { operator: address, payout: account, op: { ...op, signature: Buffer.alloc(7_856).toString('base64') } },
    { operator: address, payout: account, op, extra: 1 }]) {
    assert.throws(() => parseExecuteMsg({ node: { set_payout: body } }), SchemaError, JSON.stringify(body).slice(0, 80))
  }
  assert.deepEqual(parseExecuteMsg({ node: { claim_rewards: {} } }).canonical, { node: { claim_rewards: { operator: null } } })
  assert.deepEqual(parseExecuteMsg({ node: { claim_rewards: { operator: null } } }).canonical, { node: { claim_rewards: { operator: null } } })
  assert.deepEqual(parseExecuteMsg({ node: { claim_rewards: { operator: address } } }).canonical, { node: { claim_rewards: { operator: address } } })
  assert.throws(() => parseExecuteMsg({ node: { claim_rewards: { operator: 'no address' } } }), SchemaError)
  assert.throws(() => parseExecuteMsg({ node: { claim_rewards: { to: address } } }), SchemaError)
  assert.equal(RELAYABLE.has('node'), false)
})

test('messages (E-20a): the proxy\'s ZK actions and prove_second carry no proof and no hash of it; a relay request carries the proof, the node splits it off', () => {
  const relayed = parseRelayMessage(withdraw({ proof }))
  assert.deepEqual([relayed.message.variant, 'proof' in relayed.message.body, Buffer.from(relayed.proof!).toString('base64')], ['withdraw', false, proof])
  assert.deepEqual(parseRelayMessage(relayFormOf(withdraw(), Buffer.from(proof, 'base64'))).message.canonical, parseExecuteMsg(withdraw()).canonical)
  // A proof-carrying message needs its proof in a relay request, as a §5.8 envelope; other messages are the proxy's as they are.
  assert.throws(() => parseRelayMessage(withdraw()), SchemaError)
  assert.throws(() => parseRelayMessage(withdraw({ proof: 'not base64!' })), SchemaError)
  assert.throws(() => parseRelayMessage(withdraw({ proof: Buffer.alloc(3).toString('base64') })), SchemaError)
  assert.equal(parseRelayMessage({ exit_lock: { nullifiers: [hex('aa')] } }).proof, undefined)
  assert.throws(() => parseRelayMessage({ exit_lock: { nullifiers: [hex('aa')], proof } }), SchemaError)
  assert.deepEqual([...PROOF_CARRYING].sort(), ['fund', 'merge', 'prove_second', 'slow_request', 'withdraw'])
  const second = parseRelayMessage({ prove_second: { id: 4, public_inputs: Buffer.alloc(248).toString('base64'), proof } })
  assert.deepEqual(Object.keys(second.message.body), ['id', 'public_inputs'])
  // The verifier's verify (§6.12 with E-20): its fields and the consumer.
  const verify = verifyMessage(0x0101, new Uint8Array(248), Buffer.from(proof, 'base64'), account)
  assert.deepEqual(tagged(VERIFIER_SCHEMAS)(verify, 'verifier'), verify)
  assert.deepEqual(Object.keys((verify as any).verify), ['vk_id', 'public_inputs', 'proof', 'consumer'])
})

test('messages: the canonical form (N3) has one spelling: declaration order, absent options as null, serde-skipped fields omitted', () => {
  const shuffled = { withdraw: { expiry_height: 100, relayer: address, home_only: false, amount: '5000', denom: 'rune', recipient: address,
    hc: hex('44'), cm_out: hex('33'), root: hex('22'), nullifiers: [hex('11')] } }
  const parsed = parseExecuteMsg(shuffled)
  assert.deepEqual(Object.keys(parsed.body), ['nullifiers', 'root', 'cm_out', 'hc', 'recipient', 'denom', 'amount', 'home_only', 'relayer',
    'fee_authorization', 'expiry_height'])
  assert.equal(parsed.body.fee_authorization, null)
  assert.equal(canonicalJson(parsed), canonicalJson(parseExecuteMsg(withdraw({ fee_authorization: null }))))
  // FeeAuthorization: `protocol_fees` (Option, skipped when None) and `fee_discounts` (Vec, skipped when empty) are omitted, as serde writes them.
  const fees = parseExecuteMsg(withdraw({ fee_authorization: { protocol_fee_bps: 15, policy_version: 2, fee_discounts: [] } }))
  assert.deepEqual(fees.body.fee_authorization, { policy_version: 2, protocol_fee_bps: 15 })
  const discounted = parseExecuteMsg(withdraw({ fee_authorization: { policy_version: 2, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '7' }],
    fee_discounts: [{ target: { code_id: 7 }, bps: 5 }] } }))
  assert.equal(JSON.stringify(discounted.body.fee_authorization), '{"policy_version":2,"protocol_fee_bps":15,"protocol_fees":[{"denom":"rune","amount":"7"}],"fee_discounts":[{"target":{"code_id":7},"bps":5}]}')
  assert.equal(boundRelayer(parsed), address)
  assert.equal(boundRelayer(parseExecuteMsg(withdraw({ relayer: null }))), undefined)
  assert.equal(expiryOf(parsed), 100)
  assert.deepEqual(nullifiersOf(parsed), [hex('11')])
})

test('messages: every relayable variant parses, and the node\'s own messages are not relayable', () => {
  const opening = { a: hex('01'), g: hex('02'), v: hex('03'), rules: hex('04'), hd: hex('05'), rd: hex('06'), nk: hex('07'), hsalt: hex('08') }
  const note = { index: 3, rho: hex('09'), denom: 'rune', amount: '10' }
  const examples: Record<string, unknown> = {
    exit_lock: { nullifiers: [hex('aa')] },
    exit_reveal: { to: 'home', address, opening, notes: [note], ancestry: [] },
    lineage_audit: { opening, notes: [note, { ...note, index: 4 }], ancestry: [] },
    header_commit: { commitment: hex('aa') },
    veto: { nullifier: hex('aa'), action: { cancel: {} }, expiry_height: 5, signature: sig128 },
    slow_release: { nullifier: hex('aa') },
    queue_redirect_home: { id: 4, home: address, salt: hex('bb') },
    prove_second: { id: 4, public_inputs: Buffer.alloc(248).toString('base64') },
    return: { account, nonce: 0, slots: [{ k: 0, inner: hex('cc'), path: Array(10).fill(hex('dd')), coin: { denom: 'rune', amount: '1' } }],
      attestation: null, auth: { standing_order: { order_id: 1 } }, expiry_height: 9 },
    account_call: { account, nonce: 1, key: 'full', calls: [{ bank_send: { to_address: address, amount: [{ denom: 'rune', amount: '3' }] } }],
      relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: sig128 },
    policy_update: { account, nonce: 2, key: 'safe', ops: [{ remove_bucket: { target: { owner: {} }, class: 'send', denom: 'rune' } },
      { add_allow: { target: { delegation: { id: 1 } }, entry: { bank: { address } } } }, { freeze_agents: {} }], expiry_height: 9, signature: sig128 },
  }
  for (const [variant, body] of Object.entries(examples)) {
    assert.ok(RELAYABLE.has(variant), variant)
    assert.doesNotThrow(() => parseExecuteMsg({ [variant]: body }), variant)
  }
  for (const own of ['deposit', 'node', 'challenge', 'reject_pending_deposit', 'admit_deposits', 'submit_batch', 'queue_release', 'expire_challenge']) {
    assert.equal(RELAYABLE.has(own), false, own)
  }
  assert.deepEqual([...ZK_ACTIONS].sort(), ['fund', 'merge', 'slow_request', 'withdraw'])
  for (const variant of RELAYABLE) assert.ok(EXECUTE_SCHEMAS[variant], variant)
  // The node's own messages have schemas too: heartbeats, votes, roots.
  assert.doesNotThrow(() => parseExecuteMsg({ node: { heartbeat: { auth: { signed_height: 9, signature: sig128 } } } }))
  assert.doesNotThrow(() => parseExecuteMsg({ node: { alarm_vote: { on: true, auth: { signed_height: 9, signature: sig128 } } } }))
  assert.doesNotThrow(() => parseExecuteMsg({ node: { attest_root: { root: hex('aa'), issue_height: 9, count: 3, signature: sig128 } } }))
  assert.doesNotThrow(() => parseExecuteMsg({ challenge: { id: 9, node_auth: { signed_height: 9, signature: sig128 } } }))
  assert.throws(() => parseExecuteMsg({ veto: { nullifier: hex('aa'), action: { cancel: {} }, expiry_height: 5, signature: Buffer.alloc(64).toString('base64') } }), SchemaError)
})

test('messages: policy operations in WP-C\'s shapes encode with their tags (targets, allow entries)', () => {
  const bytes = policyOps([
    { remove_bucket: { target: { owner: {} }, class: 'send', denom: 'rune' } },
    { add_allow: { target: { delegation: { id: 1 } }, entry: { bank: { address } } } },
    { remove_allow: { target: { owner: {} }, entry: { thor: { thor: 'swap_to_self' } } } },
  ])
  const expected = new CE().u32(3)
    .u8(4).u8(0).u8(1).str('rune')
    .u8(5).u8(1).u32(1).u8(1).str(address)
    .u8(6).u8(0).u8(3).u8(1)
    .finish()
  assert.equal(toHex(bytes), toHex(expected))
})

// REVIEW1-node, errata E-98 (release C): a THORChain asset may be a synth. `synth` absent is false and false is written absent (release B's
// `deny_unknown_fields` takes the native and secured forms unchanged); a synth keeps `synth: true`, its form in the canonical bytes 2.
test('messages (errata E-98): a synth asset parses and keeps synth true; false or absent is written absent; its canonical bytes are release C\'s (form 2)', () => {
  const callWith = (asset: Record<string, unknown>, denom = 'btc/btc') => ({ account_call: { account, nonce: 1, key: 'full',
    calls: [{ thorchain_deposit: { denom, asset, amount: '5', memo: '=:BTC.BTC:bc1qdest' } }], relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: sig128 } })
  const assetOf = (message: unknown) => (((parseExecuteMsg(message).canonical as any).account_call.calls[0].thorchain_deposit.asset) as Record<string, unknown>)
  const base = { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: false }
  assert.deepEqual(assetOf(callWith({ ...base, synth: true })), { ...base, synth: true })
  assert.deepEqual(assetOf(callWith({ ...base, synth: false })), base)
  assert.deepEqual(assetOf(callWith(base)), base)
  assert.equal(canonicalJson(parseExecuteMsg(callWith({ ...base, secured: true, synth: false }, 'btc-btc'))).includes('synth'), false)
  for (const bad of [null, 'true', 1, {}]) assert.throws(() => parseExecuteMsg(callWith({ ...base, synth: bad })), SchemaError, String(bad))
  assert.throws(() => parseExecuteMsg(callWith({ ...base, synth: true, extra: 1 })), SchemaError)
  // Release C's canonical bytes of a synth swap (hops-proxy calls.rs `SYNTH_SWAP_CE`, vault-core's calls tests): btc/btc, 5, form 2.
  const synthSwap = { thorchain_deposit: { denom: 'btc/btc', asset: { ...base, synth: true }, amount: '5', memo: '=:BTC.BTC:bc1qdest' } }
  assert.equal(toHex(canonicalCalls([synthSwap])),
    '000000010003000000076274632f627463000000034254430000000342544300000003425443000200000000000000000000000000000005000000123d3a4254432e4254433a6263317164657374')
  const form = (asset: ThorchainAssetJson) => assetForm(asset)
  assert.deepEqual([form(base), form({ ...base, secured: true }), form({ ...base, synth: true }), form({ ...base, synth: false })], [0, 1, 2, 0])
})

// NODE STEP 3: every coin the proxy takes (class '*'): a secured token whose symbol carries a 64-digit contract address (71 characters) parses,
// up to the proxy's 128; past it, or with a character THORNode's symbol has not (`:`, `/`), the message is refused as the proxy and THORNode refuse it.
test('messages (NODE STEP 3): a thorchain_deposit asset symbol up to the proxy\'s 128 characters parses; longer or with other characters is refused', () => {
  const callWith = (symbol: string) => ({ account_call: { account, nonce: 1, key: 'full',
    calls: [{ thorchain_deposit: { denom: `sui-${symbol.toLowerCase()}`, asset: { chain: 'SUI', symbol, ticker: symbol.split('-')[0], secured: true }, amount: '5', memo: 'secure-:0x' + 'ab'.repeat(32) } }],
    relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: sig128 } })
  const long = `USDC-0X${'DB'.repeat(32)}`
  assert.equal(long.length, 71)
  assert.doesNotThrow(() => parseExecuteMsg(callWith(long)))
  // The bank coin bounds it too: `sui-` and the symbol in 128 characters (the chain's denomination rule).
  assert.doesNotThrow(() => parseExecuteMsg(callWith(`X-${'A'.repeat(122)}`)))
  for (const bad of [`X-${'A'.repeat(127)}`, `USDC-0X${'DB'.repeat(32)}::USDC`, 'USDC/0X1']) assert.throws(() => parseExecuteMsg(callWith(bad)), SchemaError, bad)
})

// REVIEW1-node, errata E-99 (release C): `ThorAllow::ToSelf`, CE 2, in a policy and in an allow entry.
test('messages (errata E-99): to_self parses in a policy and an allow entry and encodes as 2 (deny 0, swap_to_self 1); anything else is refused', () => {
  const policyOf = (thor: string) => ({ send: [], trade: [], allow: { bank: [], wasm: [], thor }, max_relayer_fee: null })
  const update = (op: unknown) => ({ policy_update: { account, nonce: 1, key: 'full', expiry_height: 100, ops: [op], signature: sig128 } })
  for (const thor of ['deny', 'swap_to_self', 'to_self']) {
    assert.doesNotThrow(() => parseExecuteMsg(update({ add_delegation: { agent_vk: '11'.repeat(32), policy: policyOf(thor), expiry_height: 200, can_return: false } })), thor)
    assert.doesNotThrow(() => parseExecuteMsg(update({ add_allow: { target: { delegation: { id: 1 } }, entry: { thor: { thor } } } })), thor)
  }
  assert.throws(() => parseExecuteMsg(update({ add_allow: { target: { owner: {} }, entry: { thor: { thor: 'to_others' } } } })), SchemaError)
  // A policy's CE (send, trade, bank, wasm, thor, max fee) ends in the code and the absent fee.
  for (const [thor, code] of [['deny', 0], ['swap_to_self', 1], ['to_self', 2]] as const) {
    assert.equal(toHex(encodePolicy(new CE(), policyOf(thor) as Policy).finish()), toHex(new CE().u32(0).u32(0).u32(0).u32(0).u8(code).u8(0).finish()), thor)
    assert.equal(toHex(policyOps([{ add_allow: { target: { owner: {} }, entry: { thor: { thor } } } }])), toHex(new CE().u32(1).u8(5).u8(0).u8(3).u8(code).finish()), thor)
  }
  assert.throws(() => thorAllowCode('other' as ThorAllow))
})

// REVIEW3-node, errata E-86 (release C, D-18): the re-key `policy_update { set_full_key { full_vk } }`, tag 15 (hops-proxy policy.rs `push_op`,
// vault-core policy.rs `PolicyOp::ce`: `u8(15) ‖ b32(full_vk)`). The node refused it as an unknown variant, so a release C proxy could never get
// a device's new full key through a node. The vector: two re-keys vault-core itself signed (test-vectors/rekey, its `_about`).
const REKEY = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'test-vectors', 'rekey', 'set-full-key-vault-core.json'), 'utf8'))

test('messages (errata E-86): policy_update { set_full_key } parses for a relay; its bytes are release C\'s tag 15, and vault-core\'s own re-keys verify under the node\'s policy digest', () => {
  const deployment = deploymentOf(REKEY.chain_id, REKEY.proxy)
  assert.equal(toHex(deployment.deploymentId), REKEY.deployment_id)
  const cases: Array<[Record<string, any>, KeyKind, string]> = [[REKEY.by_safe, KEY_SAFE, REKEY.safe_vk], [REKEY.by_full, KEY_FULL, REKEY.full_vk]]
  for (const [message, key, vk] of cases) {
    const body = message.policy_update
    assert.deepEqual(Object.keys(body.ops[0]), ['set_full_key'])
    assert.ok(RELAYABLE.has('policy_update'))
    // Both ways a node reads it: a relay request's message and a message held or read back from the chain.
    const relayed = parseRelayMessage(message, 'msgs[0]')
    const parsed = parseExecuteMsg(message)
    assert.equal(relayed.message.variant, 'policy_update')
    assert.equal(relayed.proof, undefined)
    assert.equal(canonicalJson(relayed.message), canonicalJson(parsed))
    assert.deepEqual((parsed.body.ops as unknown[])[0], body.ops[0])
    // The operation's bytes: one op, tag 15, the 32 key bytes.
    const opsBytes = policyOps(body.ops as PolicyOp[])
    assert.equal(toHex(opsBytes), toHex(new CE().u32(1).u8(15).b32(fromHex32(body.ops[0].set_full_key.full_vk)).finish()))
    // vault-core signed row 14 over its own encoding; the node's digest over the node's encoding verifies it, so both encode alike.
    const digest = policyDigest(deployment, { account: body.account, nonce: body.nonce, key, opsBytes, expiryHeight: body.expiry_height })
    assert.equal(slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(body.signature), fromHex32(vk)), true, body.key)
    // Another key in the operation, or tag 14's layout, is another digest.
    const other = policyOps([{ set_full_key: { full_vk: '11'.repeat(32) } }])
    assert.equal(slhVerify(SLH_DSA_SHA2_128S, policyDigest(deployment, { account: body.account, nonce: body.nonce, key, opsBytes: other, expiryHeight: body.expiry_height }),
      fromBase64(body.signature), fromHex32(vk)), false)
    const tag14 = new CE().u32(1).u8(14).b32(fromHex32(body.ops[0].set_full_key.full_vk)).finish()
    assert.equal(slhVerify(SLH_DSA_SHA2_128S, policyDigest(deployment, { account: body.account, nonce: body.nonce, key, opsBytes: tag14, expiryHeight: body.expiry_height }),
      fromBase64(body.signature), fromHex32(vk)), false)
  }
  // The proxy's shape only: a Hex32 (64 lower-case hex characters) and no other field; the encoder refuses what the proxy's `ops_ce` refuses.
  const update = (op: unknown) => ({ policy_update: { account, nonce: 1, key: 'safe', expiry_height: 100, ops: [op], signature: sig128 } })
  assert.doesNotThrow(() => parseExecuteMsg(update({ set_full_key: { full_vk: hex('ab') } })))
  for (const bad of [{}, { full_vk: hex('AB') }, { full_vk: 'ab'.repeat(31) }, { full_vk: hex('ab'), extra: 1 }, { full_vk: null }, { full_vk: 7 }]) {
    assert.throws(() => parseExecuteMsg(update({ set_full_key: bad })), SchemaError, JSON.stringify(bad))
  }
  assert.throws(() => parseExecuteMsg(update({ set_full_key: null })), SchemaError)
  assert.throws(() => policyOps([{ set_full_key: { full_vk: hex('AB') } }]), /Hex32/)
  // Beside the other operations, as the proxy's serde reads it (the proxy, not the node, refuses a re-key that is not alone: InvalidPolicy).
  const mixed = update({ freeze_agents: {} })
  ;(mixed.policy_update.ops as unknown[]).push({ set_full_key: { full_vk: hex('ab') } })
  assert.equal(parseExecuteMsg(mixed).variant, 'policy_update')
  assert.equal(toHex(policyOps([{ freeze_agents: {} }, { set_full_key: { full_vk: hex('ab') } }])), toHex(new CE().u32(2).u8(12).u8(15).b32(fromHex32(hex('ab'))).finish()))
})

test('messages: fund { create } binds the account salt of §3.10 (the vector account)', () => {
  const accounts = loadVector('accounts.json')
  const keys = loadVector('keys.json')
  const params = { full_vk: accounts.full_key.vk, safe_vk: accounts.safe_key.vk, slot_root: accounts.slot_root, slot_count: 1024,
    dest_commit: accounts.dest_commit, policy: null, loosen_delay: 14_400, pop_safe: Buffer.alloc(7_856).toString('base64') }
  // pop_safe (errata E-75) is not part of the salt or the address.
  const parsed = parseExecuteMsg({ fund: { nullifiers: [hex('11')], root: hex('22'), cm_out: hex('33'), hc: hex('44'), account, denom: 'rune', amount: '1',
    create: params, relayer: null, expiry_height: 5 } })
  assert.equal(toHex(accountSaltOf(deploymentOf(keys.chain_id, keys.proxy).deploymentId, parsed.body.create as Record<string, unknown>)), accounts.instantiate2_salt)
})
