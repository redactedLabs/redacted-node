import assert = require('node:assert/strict')
import test = require('node:test')

import { DEFAULT_PROXY_CHECKSUMS, proxyBuildOf, RELEASE_B_PROXY_CHECKSUM, RESCUE_B_PROXY_CHECKSUM, rescueAllows, rescueGuarded, rescueRefused } from './proxyBuild'
import { HopsSubmitter, SIMULATION_REFUSED, SubmissionFailedError, toContract, TxMessage } from './submitter'

const PROXY = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3'

test('errata E-10: the build by the code checksum: release B\'s pair by default, more from the settings, anything else unknown', () => {
  assert.deepEqual([proxyBuildOf(RELEASE_B_PROXY_CHECKSUM), proxyBuildOf(RESCUE_B_PROXY_CHECKSUM), proxyBuildOf(RESCUE_B_PROXY_CHECKSUM.toUpperCase())], ['release', 'rescue', 'rescue'])
  assert.deepEqual([proxyBuildOf(undefined), proxyBuildOf('ab'.repeat(32))], ['unknown', 'unknown'])
  const releaseC = 'cd'.repeat(32)
  assert.equal(proxyBuildOf(releaseC, { release: [...DEFAULT_PROXY_CHECKSUMS.release, releaseC], rescue: DEFAULT_PROXY_CHECKSUMS.rescue }), 'release')
  assert.equal(proxyBuildOf(releaseC, { release: DEFAULT_PROXY_CHECKSUMS.release, rescue: [releaseC] }), 'rescue')
})

test('errata E-10: what the rescue build takes (contract.rs rescue_allows): exits, sweeps home, the Safe key\'s account calls, headers, holdbacks, reject votes, a node\'s way out', () => {
  for (const message of [{ exit_lock: {} }, { exit_reveal: {} }, { lineage_audit: {} }, { queue_redirect_home: {} }, { queue_audit_release: {} }, { expire_challenge: { id: 1 } },
    { sweep_home_request: {} }, { sweep_home: {} }, { cancel_pending_deposit: {} }, { reject_pending_deposit: {} }, { finalize_holdback: {} }, { claim_holdback: {} },
    { header_commit: {} }, { header_reveal: {} }, { check_solvency: {} }, { account_call: { key: 'safe' } },
    ...['unbond', 'claim', 'set_payout', 'claim_rewards', 'undelegate', 'claim_undelegated', 'claim_delegation_rewards'].map(kind => ({ node: { [kind]: {} } }))]) {
    assert.ok(rescueAllows(message), JSON.stringify(message))
  }
  for (const message of [{ withdraw: {} }, { fund: {} }, { merge: {} }, { slow_request: {} }, { slow_release: {} }, { veto: {} }, { deposit: {} }, { return: {} },
    { create_account: {} }, { queue_release: {} }, { challenge: {} }, { prove_second: {} }, { submit_batch: {} }, { admit_deposits: {} }, { apply_pending: {} },
    { set_standing_order: {} }, { revoke_standing_order: {} }, { policy_update: {} }, { agent_execute: {} }, { account_call: { key: 'full' } }, { account_call: {} },
    ...['heartbeat', 'churn', 'mimir_vote', 'alarm_vote', 'attest_root', 'register', 'update', 'bond', 'rebond', 'challenge'].map(kind => ({ node: { [kind]: {} } })),
    { node: { unbond: {}, claim: {} } }, { exit_lock: {}, withdraw: {} }]) {
    assert.ok(!rescueAllows(message), JSON.stringify(message))
  }
  // A verifier's own message is not the proxy's: the transaction is judged by its proxy messages.
  assert.equal(rescueRefused([toContract('thor1verifier', { verify: {} }), { prove_second: {} }], PROXY), 'prove_second')
  assert.equal(rescueRefused([{ node: { heartbeat: {} } }], PROXY), 'node.heartbeat')
  assert.equal(rescueRefused([{ exit_lock: {} }, toContract('thor1other', { anything: {} })], PROXY), undefined)
})

test('errata E-10: the guarded submitter refuses, before anything is signed or sent, what the rescue build refuses, and only while it runs', async () => {
  const sent: TxMessage[][] = []
  const simulated: TxMessage[][] = []
  const inner: HopsSubmitter = {
    address: 'thor1relayer',
    submit: async messages => { sent.push(messages); return { txHash: 'AA', code: 0 } },
    simulate: async messages => { simulated.push(messages) },
  }
  let build: 'release' | 'rescue' | 'unknown' = 'release'
  const guarded = rescueGuarded(inner, PROXY, () => build)
  assert.equal(guarded.address, 'thor1relayer')
  await guarded.submit([{ node: { heartbeat: {} } }])
  build = 'rescue'
  await assert.rejects(guarded.submit([{ node: { heartbeat: {} } }]), (error: unknown) =>
    error instanceof SubmissionFailedError && error.code === SIMULATION_REFUSED && /rescue build.*node\.heartbeat.*Unauthorized/.test(error.log))
  await assert.rejects(guarded.simulate!([{ withdraw: {} }]), SubmissionFailedError)
  await guarded.submit([{ exit_lock: {} }])
  await guarded.submit([{ reject_pending_deposit: { id: 1 } }])
  build = 'unknown'
  await guarded.submit([{ withdraw: {} }])
  assert.deepEqual(sent.map(item => Object.keys(item[0] as object)[0]), ['node', 'exit_lock', 'reject_pending_deposit', 'withdraw'])
  assert.deepEqual(simulated, [])
  // A submitter without a dry run gets none.
  assert.equal(rescueGuarded({ address: 'x', submit: inner.submit }, PROXY, () => build).simulate, undefined)
})
