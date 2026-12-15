import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { sha256 } from '../primitives/hash'
import { parseExecuteMsg, verifyMessage } from '../protocol/messages'
import { buildEnvelope, PROFILE_P128J3, vkId } from '../protocol/proofs'
import { STMT_FAST1 } from '../protocol/notes'
import { receiptId } from '../protocol/receipts'
import { transactionOf } from '../node/relay'
import { toContract } from '../node/submitter'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, get, post, startMock, startTestNode, TestNode } from '../testing/harness'
import { MockContractError } from '../testing/mockProxy'

// Node-level integration of errata E-20 and E-20a (verification receipts): a relayed proof goes in the verifier's
// `verify { …, consumer: <proxy> }`, the proxy's message after it carries neither the proof nor a hash of it, and the proxy
// consumes the receipt its own key and public inputs name. Batches go the same way through the aggregation verifier.

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, aggregation: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 91), d: Buffer.alloc(32, 92), home: address(95), rescue: address(96) })
const depositor = address(97)
let node: TestNode
let notes: ReturnType<typeof owner.deposit>[]

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  // WP-C's mock aggregation rule: the outer proof's bytes are SHA-256 of batch_digest, under agg_vk_id.
  node = await startTestNode(proxy, { seed: 81, roles: ['relay', 'attest', 'watch', 'aggregate'], batchWindowBlocks: 5,
    aggregator: { prove: async request => buildEnvelope(request.aggVkId, sha256(request.batchDigest)) } })
  notes = await depositThrough(proxy, node.base, depositor, Array.from({ length: 8 }, (_value, counter) => owner.deposit(counter, 'rune', 10n * RUNE)))
})
test.after(async () => { await node?.close() })

const built = (index: number, recipient: string, amount: bigint, relayer: string | null = node.operator) =>
  withMockProof(withdrawMessage(owner, proxy, notes[index], { recipient, amount, relayer, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
const failsWith = (code: string) => (error: unknown) => error instanceof MockContractError && error.code === code

test('E-20: a relayed withdrawal is the verifier\'s verify (consumer: the proxy) and then the withdrawal without its proof; the proxy consumes the receipt', async () => {
  const withdrawal = built(0, address(98), 3n * RUNE)
  const relayed = await post(node.base, '/relay', { msgs: [withdrawal.message] })
  assert.equal(relayed.body.status, 'submitted', JSON.stringify(relayed.body))
  const tx = proxy.state.txs[proxy.state.txs.length - 1]
  assert.deepEqual(tx.messages.map(message => [message.contract, Object.keys(message.msg as object)[0]]), [[proxy.verifier, 'verify'], [proxy.proxy, 'withdraw']])
  const verify = (tx.messages[0].msg as any).verify
  assert.deepEqual([verify.vk_id, verify.consumer], [vkId(STMT_FAST1, PROFILE_P128J3), proxy.proxy])
  assert.equal('proof' in (tx.messages[1].msg as any).withdraw || 'proof_hash' in (tx.messages[1].msg as any).withdraw, false)
  assert.equal(proxy.balance(address(98), 'rune'), 3n * RUNE)
  assert.equal(proxy.receipts.size, 0, 'consumed')
  // The receipt id the proxy consumed: SHA-256(u16 vk_id ‖ public inputs ‖ the proxy's address) (E-20a).
  assert.equal(toHex(receiptId(verify.vk_id, withdrawal.statement.publicInputs, proxy.proxy)).length, 64)
})

test('receipts: the proxy needs its own: none, another consumer\'s, a used or an expired one is refused; a failed transaction keeps none; verify and action may be split within the TTL', () => {
  const sender = node.relayer
  const withdrawal = built(1, address(99), 2n * RUNE)
  const verify = (consumer: string) => toContract(proxy.verifier, verifyMessage(vkId(STMT_FAST1, PROFILE_P128J3), withdrawal.statement.publicInputs, withdrawal.proof, consumer))
  assert.throws(() => proxy.execute(sender, [withdrawal.onChain]), failsWith('ReceiptNotFound'))
  assert.throws(() => proxy.execute(sender, [verify(address(10, 32)), withdrawal.onChain]), failsWith('ReceiptNotFound'))
  // A failed action reverts its transaction's receipt too.
  const unknownRoot = { withdraw: { ...withdrawal.onChain.withdraw, root: 'ab'.repeat(32) } }
  assert.throws(() => proxy.execute(sender, [verify(proxy.proxy), unknownRoot]), failsWith('UnknownRoot'))
  assert.equal([...proxy.receipts.keys()].filter(key => key.includes(`#${proxy.proxy}#`)).length, 0)
  // Split over two transactions: the receipt waits (a copied verify only refreshes it), then the action consumes it, once.
  proxy.execute(sender, [verify(proxy.proxy)])
  proxy.execute(depositor, [verify(proxy.proxy)])
  assert.equal([...proxy.receipts.keys()].filter(key => key.includes(`#${proxy.proxy}#`)).length, 1)
  proxy.execute(sender, [withdrawal.onChain])
  assert.equal(proxy.balance(address(99), 'rune'), 2n * RUNE)
  // Expired: a receipt lives 600 blocks.
  const late = built(2, address(99), 1n * RUNE)
  proxy.execute(sender, [toContract(proxy.verifier, verifyMessage(vkId(STMT_FAST1, PROFILE_P128J3), late.statement.publicInputs, late.proof, proxy.proxy))])
  proxy.advance(601)
  const stale = { withdraw: { ...late.onChain.withdraw, expiry_height: proxy.height + 50 } }
  assert.throws(() => proxy.execute(sender, [stale]), failsWith('ReceiptNotFound'), 'other public inputs (the expiry is in ctx): another receipt')
  assert.throws(() => proxy.execute(sender, [late.onChain]), (error: unknown) => error instanceof MockContractError && ['ReceiptExpired', 'Expired'].includes(error.code))
  // A verify the verifier refuses keeps no receipt.
  const forged = buildEnvelope(vkId(STMT_FAST1, PROFILE_P128J3), new Uint8Array(32))
  const fresh = built(3, address(99), 1n * RUNE)
  assert.throws(() => proxy.execute(sender, [toContract(proxy.verifier, verifyMessage(vkId(STMT_FAST1, PROFILE_P128J3), fresh.statement.publicInputs, forged, proxy.proxy)), fresh.onChain]),
    failsWith('InvalidProof'))
})

test('batches (§10 with E-20): batch: true actions go out as the aggregation verifier\'s verify and one submit_batch without the outer proof; the proxy consumes that receipt and pays both', async () => {
  const first = built(4, address(100), 2n * RUNE)
  const second = built(5, address(101), 3n * RUNE)
  for (const action of [first, second]) {
    const held = await post(node.base, '/relay', { msgs: [action.message], batch: true })
    assert.equal(held.body.status, 'held', JSON.stringify(held.body))
  }
  assert.equal(node.node.batch!.size(), 2)
  proxy.advance(5)
  const submission = await node.node.batch!.tick()
  assert.ok(submission)
  const tx = proxy.state.txs[proxy.state.txs.length - 1]
  assert.deepEqual(tx.messages.map(message => [message.contract, Object.keys(message.msg as object)[0]]), [[proxy.aggVerifier, 'verify'], [proxy.proxy, 'submit_batch']])
  // E-19a: the aggregation key is the one the proxy's config names (3, W-J127B).
  assert.equal((tx.messages[0].msg as any).verify.agg_vk_id, 3)
  const batch = (tx.messages[1].msg as any).submit_batch
  assert.deepEqual([Object.keys(batch), batch.actions.length], [['actions', 'expiry_height'], 2])
  assert.deepEqual(batch.actions.map((action: any) => parseExecuteMsg(action).canonical), [first.onChain, second.onChain].map(message => parseExecuteMsg(message).canonical))
  assert.deepEqual([proxy.balance(address(100), 'rune'), proxy.balance(address(101), 'rune')], [2n * RUNE, 3n * RUNE])
  assert.equal([...proxy.receipts.keys()].filter(key => key.startsWith(`${proxy.aggVerifier}#`)).length, 0, 'the aggregation receipt is consumed')
  // The inner proofs are published for other nodes to re-verify (R11).
  const published = await get(node.base, `/batch/${submission!.txHash}`)
  assert.deepEqual([published.status, published.body.actions.length], [200, 2])
})

test('verifier switch (§13.2): an action expiring at or after the activation height verifies at the new verifier, a second proof at the one in force now', () => {
  const config = { verifier: address(1, 32), verifierSwitch: { verifier: address(2, 32), activationHeight: 2_000 } }
  const withdrawal = built(6, address(102), 1n * RUNE)
  const message = parseExecuteMsg(withdrawal.onChain)
  const entry = (expiry: number) => ({ message: { ...message, body: { ...message.body, expiry_height: expiry } }, proof: { vkId: 0x0101, publicInputs: withdrawal.statement.publicInputs, proof: withdrawal.proof, kind: 'action' as const } })
  assert.equal((transactionOf(proxy.proxy, config, [entry(1_999)], 1_500)[0] as any).contract, address(1, 32))
  assert.equal((transactionOf(proxy.proxy, config, [entry(2_000)], 1_500)[0] as any).contract, address(2, 32))
  const second = { message: parseExecuteMsg({ prove_second: { id: 1, public_inputs: Buffer.from(withdrawal.statement.publicInputs).toString('base64') } }),
    proof: { vkId: 0x0102, publicInputs: withdrawal.statement.publicInputs, proof: withdrawal.proof, kind: 'second' as const } }
  assert.equal((transactionOf(proxy.proxy, config, [second], 1_999)[0] as any).contract, address(1, 32))
  assert.equal((transactionOf(proxy.proxy, config, [second], 2_000)[0] as any).contract, address(2, 32))
  // Messages without a proof go alone.
  assert.deepEqual(transactionOf(proxy.proxy, config, [{ message: parseExecuteMsg({ exit_lock: { nullifiers: ['aa'.repeat(32)] } }) }], 1), [{ exit_lock: { nullifiers: ['aa'.repeat(32)], to: null, hsalt: null } }])
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
