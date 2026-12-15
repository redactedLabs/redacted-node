import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32, toUtf8 } from '@cosmjs/encoding'
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { proxyDialect, STRICT_DIALECT, useProxyDialect } from '../../v2/screening/proxyDialect'
import { callsOfTx } from '../../v2/screening/shieldSenders'
import { parseConfig, verifierContractsOf } from './chainTypes'

// CR-7: after a verifier switch settles and the node restarts, the proxy's configuration names the old STARK verifier only as
// `previous_verifier` (in force for expiries below `until_height`), and a scheduled aggregation verifier only as
// `pending_agg_verifier`. Both are verifier contracts whose `verify` beside an account's call leaves the transaction readable.

const address = (seed: number) => toBech32('thor', new Uint8Array(32).fill(seed))
const proxy = address(1)
const account = address(9)
const current = address(2)
const previous = address(3)
const applied = address(4)
const scheduled = address(5)

/** Release C's ConfigResponse fields the node reads (hops-proxy msg.rs ConfigResponse), after a settled switch from `previous` to `current`. */
const releaseC = {
  protocol: 'HOPS Strict v1', deployment_id: 'ab'.repeat(32), verifier: { verifier: current, set_digest: 'cd'.repeat(32) },
  l1_profile: 1, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_policy_version: 3, own_funds_fast_path: true, max_expiry_delta: 3_600,
  account_creation_fee: { denom: 'rune', amount: '1000000' }, verifier_switch: null,
  previous_verifier: { verifier: previous, set_digest: 'ee'.repeat(32), until_height: 30_000 },
  agg_verifier: { address: applied, set_digest: '11'.repeat(32), agg_vk_id: 3, verifier_set_digest: 'cd'.repeat(32), verifier: current },
  pending_agg_verifier: { address: scheduled, set_digest: '22'.repeat(32), activation_height: 31_000, agg_vk_id: 3, verifier: current },
}

const verifyBesideCall = (verifier: string) => {
  const execute = (contract: string, message: unknown) => ({
    typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
    value: MsgExecuteContract.encode(MsgExecuteContract.fromPartial({ sender: address(7), contract, msg: toUtf8(JSON.stringify(message)), funds: [] })).finish(),
  })
  const messages = [execute(verifier, { verify: { vk_id: 1, public_inputs: 'aa', proof: 'bb', consumer: proxy } }),
    execute(proxy, { account_call: { account, calls: [{ bank_send: { to_address: address(8), amount: [] } }] } })]
  return TxRaw.encode(TxRaw.fromPartial({ bodyBytes: TxBody.encode(TxBody.fromPartial({ messages })).finish() })).finish()
}

test('CR-7: the replaced STARK verifier and a scheduled aggregation verifier are parsed and are verifier contracts', () => {
  const config = parseConfig(releaseC)
  assert.deepEqual(config.previousVerifier, { verifier: previous, setDigest: 'ee'.repeat(32), untilHeight: 30_000 })
  assert.deepEqual(config.pendingAggVerifier, { address: scheduled, setDigest: '22'.repeat(32), aggVkId: 3, verifier: current, activationHeight: 31_000 })
  assert.deepEqual(verifierContractsOf(config).sort(), [current, previous, applied, scheduled].sort())
  // Release B answers both as null (or not at all): nothing more is named.
  const releaseB = parseConfig({ ...releaseC, previous_verifier: null, pending_agg_verifier: null })
  assert.deepEqual([releaseB.previousVerifier, releaseB.pendingAggVerifier], [undefined, undefined])
  assert.deepEqual(verifierContractsOf(releaseB).sort(), [current, applied].sort())
  assert.throws(() => parseConfig({ ...releaseC, previous_verifier: { verifier: previous, until_height: 'soon' } }))
})

test('CR-7: a call with a verify to the previous verifier is readable; without it in the set it is not', () => {
  const before = proxyDialect()
  useProxyDialect(STRICT_DIALECT)
  try {
    const inert = new Set(verifierContractsOf(parseConfig(releaseC)))
    const accountOf = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : undefined)
    const read = callsOfTx(verifyBesideCall(previous), proxy, accountOf, inert)
    assert.ok(read)
    assert.deepEqual([[...read.subwallets], read.deposits, read.contracts], [[account], [], false])
    // The set as it was before CR-7 (no previous verifier): the transaction is unreadable, and the account's secured coins were held.
    const withoutPrevious = new Set([...inert].filter(item => item !== previous))
    assert.equal(callsOfTx(verifyBesideCall(previous), proxy, accountOf, withoutPrevious), undefined)
    // The scheduled aggregation verifier's receipt reads the same.
    assert.ok(callsOfTx(verifyBesideCall(scheduled), proxy, accountOf, inert))
  } finally {
    useProxyDialect(before)
  }
})
