import assert = require('node:assert/strict')
import test = require('node:test')

import { toBase64, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhKeygenFromSeeds } from '../primitives/slhdsa'
import { updateAttestMessage } from '../cli'
import { parseExecuteMsg } from '../protocol/messages'
import { RootUnavailableError } from '../node/roots'
import { createTestOwner } from '../testing/client'
import { address, post, startMock, startTestNode, TestNode } from '../testing/harness'
import { MockContractError } from '../testing/mockProxy'

// Node-level integration of errata E-30 (freeze 3 v2.5): attestation roots die with the hot key. `node.update` with another
// attest_vk (hops-cli update-attest) starts a new key generation: an attestation signed under the old key fails, a root
// registered under it reads as not registered, and the node, whose signer still holds the old key, signs nothing more.

const RUNE = 100_000_000n
const proxy = startMock()
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 21), d: Buffer.alloc(32, 22), home: address(23) })
const depositor = address(24)
const operatorKey = slhKeygenFromSeeds(SLH_DSA_SHA2_192S, new Uint8Array(72).fill(25))
const nextKey = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array(48).fill(26))
let node: TestNode

test.before(async () => {
  proxy.fund(depositor, 'rune', 100n * RUNE)
  node = await startTestNode(proxy, { seed: 27 })
  // The node's cold operator key, so that the mock checks the update's OperatorAuth.
  proxy.node(node.operator)!.operatorVk = toHex(operatorKey.publicKey)
})
test.after(async () => { await node?.close() })

const failsWith = (code: string) => (error: unknown) => error instanceof MockContractError && error.code === code

test('E-30: after a hot-key rotation the old key\'s attestations and registered roots are dead, and the node signs no root for the old key', async () => {
  const notes = [owner.deposit(0, 'rune', 2n * RUNE), owner.deposit(1, 'rune', 2n * RUNE)]
  const attest = async (note: typeof notes[number]) => post(node.base, '/attest/deposit', { depositor, denom: 'rune', amount: note.amount.toString(), inner: toHex(note.inner) })
  const before = await attest(notes[0])
  assert.equal(before.status, 200)
  // A root registered under the current key (node.attest_root) reads as registered.
  const root = (before.body.attestation.root.inline) as { root: string; issue_height: number; count: number; signature: string }
  await node.node.actions.attestRoot({ root: root.root, issueHeight: root.issue_height, count: root.count, signature: root.signature })
  assert.ok(await proxy.chain.attestRoot(node.operator, Buffer.from(root.root, 'hex')))

  // The operator rotates the hot key (hops-cli update-attest, signed offline with the operator key).
  const message = updateAttestMessage(proxy.deployment, node.operator, nextKey, operatorKey, proxy.node(node.operator)!.opNonce, proxy.height + 100)
  assert.deepEqual(parseExecuteMsg(message).canonical, message, 'the node\'s own schema takes it as it is')
  proxy.execute(node.operator, [message])
  assert.equal(proxy.attestKeyGen(node.operator), 1)
  assert.ok(proxy.state.events.some(event => event.action === 'update_node' && event.attest_key_gen === 1))
  // A replayed update (the nonce moved) is refused.
  assert.throws(() => proxy.execute(node.operator, [message]), failsWith('BadNonce'))

  // The old key's attestation fails at the proxy; the registered root reads as not registered (by generation).
  assert.throws(() => proxy.execute(depositor, [{ deposit: { inner: toHex(notes[0].inner), attestation: before.body.attestation } }], [{ denom: 'rune', amount: notes[0].amount.toString() }]),
    failsWith('InvalidAttestation'))
  assert.equal(await proxy.chain.attestRoot(node.operator, Buffer.from(root.root, 'hex')), undefined)
  // A `registered` reference to it is refused as well.
  const registered = { ...before.body.attestation, root: { registered: { root: root.root } } }
  assert.throws(() => proxy.execute(depositor, [{ deposit: { inner: toHex(notes[0].inner), attestation: registered } }], [{ denom: 'rune', amount: notes[0].amount.toString() }]),
    failsWith('InvalidAttestation'))

  // The node's root batcher checks the registered key right before it signs: nothing for the old key, even before the monitor
  // has read the rotation.
  await assert.rejects(node.node.batcher.issue(new Uint8Array(32).fill(1), proxy.height + 100), (error: unknown) => error instanceof RootUnavailableError && error.kind === 'signer')
  // The monitor notices the new generation; attestations stay closed until the node runs the new key.
  await node.node.monitor.refresh()
  assert.ok(node.log.some(line => line.includes('the registered attest_vk changed')))
  const after = await attest(notes[1])
  assert.deepEqual([after.status, after.body.code, after.body.kind], [503, 'ATTESTATION_UNAVAILABLE', 'attest_key_not_registered'])
  assert.equal(toBase64(nextKey.publicKey), toBase64(proxy.node(node.operator)!.attestVk))
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
