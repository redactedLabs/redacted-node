import assert = require('node:assert/strict')
import test = require('node:test')

import { toBase64, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, slhKeygenFromSeeds } from '../primitives/slhdsa'
import { SLOW_CLASS_BLOCKS } from '../protocol/notes'
import { parseReturnKit, returnKitDigest } from '../node/returnKit'
import { createTestAccount, createTestOwner, testSign } from '../testing/client'
import { address, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// REVIEW3-node (finding 2), errata E-86 (release C, D-18): the re-key `policy_update { ops: [{ set_full_key: { full_vk } }] }`, so that a lost
// device key never strands a position. The node refused it as an unknown variant (`400 INVALID_MESSAGE`), so no node could relay a device's
// new full key to a release C proxy. The same node build now relays it to either proxy: release C records the new key (by the full key at
// once, by the safe key after REKEY_DELAY_BLOCKS), release B refuses the operation itself as an unknown variant (nothing changes).

const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const releaseB = startMock({ instantMax: 50n * 100_000_000n, watchThreshold: 80n * 100_000_000n })
const releaseC = startMock({ instantMax: 50n * 100_000_000n, watchThreshold: 80n * 100_000_000n, rekey: true })
const nodes: TestNode[] = []
const NEW_KEY = 'c4'.repeat(32)

test.before(async () => {
  nodes.push(await startTestNode(releaseB, { seed: 91 }), await startTestNode(releaseC, { seed: 92 }))
})
test.after(async () => { await Promise.all(nodes.map(node => node.close())) })

const accountOn = (proxy: typeof releaseB, node: TestNode, n: number) => {
  const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 93), d: Buffer.alloc(32, 94), home: address(590), rescue: address(591) })
  const account = createTestAccount(proxy.deployment, owner, n, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  return account
}

test('E-86: a release C proxy gets the re-key through the node: by the full key the new key is in force at once; by the safe key it waits', async () => {
  const [, node] = nodes
  await node.node.monitor.refresh()
  const account = accountOn(releaseC, node, 0)
  const byFull = await post(node.base, '/relay', { msgs: [account.rekeyMessage(0, NEW_KEY, 'full', releaseC.height + 100)] })
  assert.equal(byFull.body.status, 'submitted', JSON.stringify(byFull.body))
  const record = await releaseC.chain.account(account.address)
  assert.deepEqual([toHex(record!.fullVk), record!.nonce], [NEW_KEY, 1])
  assert.ok(releaseC.state.events.some(event => event.action === 'hops_policy' && event.account === account.address && event.rekey === 'applied'))
  // By the safe key: relayed alike; the proxy holds it pending (the key in force stays the old one).
  const second = accountOn(releaseC, node, 1)
  const bySafe = await post(node.base, '/relay', { msgs: [second.rekeyMessage(0, NEW_KEY, 'safe', releaseC.height + 100)] })
  assert.equal(bySafe.body.status, 'submitted', JSON.stringify(bySafe.body))
  const pending = await releaseC.chain.account(second.address)
  assert.deepEqual([toHex(pending!.fullVk), pending!.nonce], [toHex(second.full.publicKey), 1])
  assert.ok(releaseC.state.events.some(event => event.action === 'hops_policy' && event.account === second.address && event.rekey === 'pending'))
})

test('E-86: the node relays the re-key to release B as well, whose proxy refuses the operation as an unknown variant; the node never refuses it as a malformed message', async () => {
  const [node] = nodes
  await node.node.monitor.refresh()
  const account = accountOn(releaseB, node, 0)
  const sent = await post(node.base, '/relay', { msgs: [account.rekeyMessage(0, NEW_KEY, 'full', releaseB.height + 100)] })
  assert.notEqual(sent.body.code, 'INVALID_MESSAGE', JSON.stringify(sent.body))
  assert.equal(sent.body.code, 'CHAIN_REFUSED', JSON.stringify(sent.body))
  const record = await releaseB.chain.account(account.address)
  assert.deepEqual([toHex(record!.fullVk), record!.nonce], [toHex(account.full.publicKey), 0])
  // A re-key that is no Hex32 is the node's to refuse: the proxy's own parser would refuse it too (`InvalidHex`).
  const malformed = account.rekeyMessage(0, NEW_KEY, 'full', releaseB.height + 100)
  ;(malformed.policy_update.ops[0] as { set_full_key: { full_vk: string } }).set_full_key.full_vk = NEW_KEY.toUpperCase()
  const refused = await post(node.base, '/relay', { msgs: [malformed] })
  assert.deepEqual([refused.status, refused.body.code], [400, 'INVALID_MESSAGE'])
})

// FU-N5 (REVIEW3-node risk): a re-key by the safe key waits REKEY_DELAY_BLOCKS; once due it is the account's full key before anyone applies it
// (`full_vk_in_force`), and the owner's device signs with it. The return-kit intake read the key on record only, so it refused the owner's signed
// kit (`bad_signature`) until someone sent `apply_pending`, and the own return waited. It now reads `pending_changes` for the key in force.
test('FU-N5 (E-86): a kit signed by the new full key is taken once the re-key is due (before it is applied); before that, and by the old key after it, it is not', async () => {
  const kitNode = await startTestNode(releaseC, { seed: 93, accounting: screenedTable(releaseC).accounting, returnKits: { settleBlocks: 2, staggerBlocks: 0 } })
  try {
    await kitNode.node.monitor.refresh()
    const account = accountOn(releaseC, kitNode, 2)
    const fresh = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array(48).fill(77))
    const rekeyed = await post(kitNode.base, '/relay', { msgs: [account.rekeyMessage(0, toHex(fresh.publicKey), 'safe', releaseC.height + 100)] })
    assert.equal(rekeyed.body.status, 'submitted', JSON.stringify(rekeyed.body))
    const due = releaseC.height + SLOW_CLASS_BLOCKS[1]
    const expiry = due + 50_000
    releaseC.state.standingOrders.set(`${account.address}#1`, { minAmounts: new Map([['rune', 100_000_000n]]), maxReturns: 3, expiry, uses: 0 })
    const kit = { v: 1, account: account.address, order_id: 1, denom: 'rune', slots: [account.slot(0)], split: [], order_expiry_height: expiry }
    const signed = (keys: typeof fresh, issued: number) =>
      ({ ...kit, auth: { key: 'full', issued, signature: toBase64(testSign(keys, returnKitDigest(releaseC.deployment, parseReturnKit(kit, 'thor')!, issued))) } })
    const offer = async (body: unknown) => {
      await kitNode.node.monitor.refresh()
      const answer = await post(kitNode.base, '/return-kit', body)
      return [answer.status, answer.body.kind ?? answer.body.accepted ?? answer.body.code]
    }
    // Pending, not due: the key in force is still the old one.
    assert.deepEqual(await offer(signed(fresh, releaseC.height)), [400, 'bad_signature'])
    assert.deepEqual((await releaseC.chain.pendingRekeys!(account.address)).map(rekey => [toHex(rekey.fullVk), rekey.effectiveHeight]), [[toHex(fresh.publicKey), due]])
    // Due and not applied (the account record still names the old key): the new key's kit is taken, the old key's is not.
    releaseC.advance(due - releaseC.height)
    assert.equal(toHex((await releaseC.chain.account(account.address))!.fullVk), toHex(account.full.publicKey), 'not applied on record')
    assert.deepEqual(await offer(signed(account.full, releaseC.height)), [400, 'bad_signature'])
    assert.deepEqual(await offer(signed(fresh, releaseC.height)), [202, true])
  } finally {
    await kitNode.close()
  }
})

test('freeze 3 (E-86): every message this file sent on chain and every query and answer conform to WP-C\'s schemas with release C\'s re-key', () => {
  assert.deepEqual(releaseB.schemaViolations, [])
  assert.deepEqual(releaseC.schemaViolations, [])
})
