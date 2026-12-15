import assert = require('node:assert/strict')
import test = require('node:test')

import { toBase64 } from '../primitives/bytes'
import { KEY_FULL, KEY_SAFE, policyVetoDigest } from '../protocol/signed'
import { RESCUE_B_PROXY_CHECKSUM, rescueAllows, rescueRefused } from '../node/proxyBuild'
import { createTestAccount, createTestOwner, testSign } from '../testing/client'
import { address, post, startMock, startTestNode, TestNode } from '../testing/harness'
import { RELEASE_C_RESCUE } from '../testing/releaseC'

// Errata E-129 (release C, the cut of cb8f5e1): `policy_veto` needs no node and no current nonce. Its nonce must not be ahead of the
// account's, so a message that moved the nonce (a thief's sweep request with the phrase's safe key, say) no longer voids a veto the owner
// signed; a replay finds no pending change (`NoPendingUpdate`); and the rescue build takes the veto. The node relays such a veto (release B
// keeps the exact nonce), dry-runs it first so that a replay or a wrong key costs it no gas, and takes it under that rescue build. The cut
// is told by its mode answer (`solvency_alarms`, E-132, the same cut: `vetoOpen`); the mock's `e132` gives both.

const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const NEW_KEY = 'c5'.repeat(32)

test('E-129: the rescue list takes policy_veto only where the cut\'s rescue build does', () => {
  const veto = { policy_veto: { account: 'thor1x', nonce: 0 } }
  assert.equal(rescueAllows(veto), false, 'release B\'s rescue code 204 and the release C cuts before')
  assert.equal(rescueAllows(veto, { policyVeto: true }), true)
  assert.equal(rescueRefused([veto], 'thor1proxy'), 'policy_veto')
  assert.equal(rescueRefused([veto], 'thor1proxy', { policyVeto: true }), undefined)
  // Nothing else changes: the full key's call and apply_pending stay refused (E-77, E-129 (4)).
  assert.equal(rescueAllows({ account_call: { key: 'full' } }, { policyVeto: true }), false)
  assert.equal(rescueAllows({ apply_pending: { account: 'thor1x' } }, { policyVeto: true }), false)
})

const setup = async (postAudit: boolean, seed: number) => {
  const proxy = startMock({ instantMax: 50n * 100_000_000n, watchThreshold: 80n * 100_000_000n, rekey: true, e132: postAudit })
  const node = await startTestNode(proxy, { seed })
  await node.node.monitor.refresh()
  const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, seed), d: Buffer.alloc(32, seed + 1), home: address(600), rescue: address(601) })
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  // A re-key by the safe key waits (a thief with the phrase, say): nonce 0 → 1, pending change id below.
  proxy.execute(node.relayer, [account.rekeyMessage(0, NEW_KEY, 'safe', proxy.height + 100)])
  const pendingId = (await proxy.chain.pendingRekeys!(account.address))[0].id
  const veto = (nonce: number, key: 'full' | 'safe' = 'full', id = pendingId) => {
    const expiry = proxy.height + 100
    const digest = policyVetoDigest(proxy.deployment, { account: account.address, nonce, key: key === 'full' ? KEY_FULL : KEY_SAFE, pendingId: id, expiryHeight: expiry })
    return { policy_veto: { account: account.address, nonce, key, pending_id: id, expiry_height: expiry, signature: toBase64(testSign(key === 'full' ? account.full : account.safe, digest)) } }
  }
  return { proxy, node, account, veto, pendingId }
}

const nonceOf = async (proxy: ReturnType<typeof startMock>, address: string) => (await proxy.chain.account(address))!.nonce

test('E-129: a veto the owner signed before the nonce moved still lands through the node; a replay and a nonce ahead are refused before gas', async () => {
  const { proxy, node, account, veto } = await setup(true, 111)
  try {
    const signed = veto(1)
    // Another message of the account moves the nonce past the signed veto (1 → 2).
    proxy.execute(node.relayer, [account.standingOrderMessage(1, { orderId: 1, minAmounts: [{ denom: 'rune', amount: 1n }], maxReturns: 1, orderExpiry: proxy.height + 1_000 }, proxy.height + 100)])
    assert.equal(await nonceOf(proxy, account.address), 2)
    const landed = await post(node.base, '/relay', { msgs: [signed] })
    assert.equal(landed.body.status, 'submitted', JSON.stringify(landed.body))
    assert.deepEqual(await proxy.chain.pendingRekeys!(account.address), [], 'the re-key is gone')
    assert.equal(await nonceOf(proxy, account.address), 3, 'a veto raises the nonce (I10)')
    // The same veto again: the pending change is gone. Refused by the dry run, nothing sent.
    const sent = proxy.state.txs.length
    const replay = await post(node.base, '/relay', { msgs: [signed] })
    assert.deepEqual([replay.status, replay.body.code], [409, 'NO_PENDING_UPDATE'], JSON.stringify(replay.body))
    assert.equal(proxy.state.txs.length, sent, 'nothing was sent')
    // A nonce ahead of the account's.
    const ahead = await post(node.base, '/relay', { msgs: [veto(4)] })
    assert.deepEqual([ahead.status, ahead.body.code, ahead.body.nonce], [409, 'BAD_NONCE', 3])
    assert.equal(proxy.state.txs.length, sent)
    assert.deepEqual(proxy.schemaViolations, [])
  } finally { await node.close() }
})

test('E-129: a veto by a key that does not hold is refused by the dry run before gas', async () => {
  const { proxy, node, account, veto, pendingId } = await setup(true, 113)
  try {
    const good = veto(1, 'safe')
    const forged = { policy_veto: { ...good.policy_veto, pending_id: pendingId, signature: veto(1, 'full').policy_veto.signature } }
    const sent = proxy.state.txs.length
    const refused = await post(node.base, '/relay', { msgs: [forged] })
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [409, 'CHAIN_REFUSED', 'InvalidSignature'], JSON.stringify(refused.body))
    assert.equal(proxy.state.txs.length, sent)
    assert.equal((await post(node.base, '/relay', { msgs: [good] })).body.status, 'submitted')
    assert.equal((await proxy.chain.pendingRekeys!(account.address)).length, 0)
  } finally { await node.close() }
})

test('E-129: the cut\'s rescue build takes a veto, and so does the node under it; release B\'s rescue build does not', async () => {
  const { proxy, node, account, veto } = await setup(true, 115)
  try {
    proxy.registerRescueCode(206, RELEASE_C_RESCUE)
    proxy.setProxyCode({ codeId: 206, checksum: RELEASE_C_RESCUE })
    await node.node.monitor.refresh()
    assert.equal(node.node.monitor.snapshot()!.proxyBuild, 'rescue')
    const landed = await post(node.base, '/relay', { msgs: [veto(1, 'safe')] })
    assert.equal(landed.body.status, 'submitted', JSON.stringify(landed.body))
    assert.deepEqual(await proxy.chain.pendingRekeys!(account.address), [])
  } finally { await node.close() }
  const before = await setup(false, 117)
  try {
    before.proxy.setProxyCode({ codeId: 204, checksum: RESCUE_B_PROXY_CHECKSUM })
    await before.node.node.monitor.refresh()
    const refused = await post(before.node.base, '/relay', { msgs: [before.veto(1, 'safe')] })
    assert.deepEqual([refused.status, refused.body.code, refused.body.variant], [409, 'RESCUE_BUILD', 'policy_veto'])
  } finally { await before.node.close() }
})

test('E-129 against release B (no `solvency_alarms`): the exact nonce as before; a veto signed before the nonce moved is refused', async () => {
  const { proxy, node, account, veto } = await setup(false, 119)
  try {
    const signed = veto(1)
    proxy.execute(node.relayer, [account.standingOrderMessage(1, { orderId: 1, minAmounts: [{ denom: 'rune', amount: 1n }], maxReturns: 1, orderExpiry: proxy.height + 1_000 }, proxy.height + 100)])
    const stale = await post(node.base, '/relay', { msgs: [signed] })
    assert.deepEqual([stale.status, stale.body.code, stale.body.nonce], [409, 'BAD_NONCE', 2])
    assert.equal((await post(node.base, '/relay', { msgs: [veto(2)] })).body.status, 'submitted')
    assert.deepEqual(await proxy.chain.pendingRekeys!(account.address), [])
  } finally { await node.close() }
})
