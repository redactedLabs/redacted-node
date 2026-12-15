import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fromBase64, fromHex32, toHex } from '../primitives/bytes'
import { receiptFieldsFor, verifyCertificate, verifyReceiptSignature } from '../protocol/partnerReceipt'
import { actionRef } from '../../../tools/partner-verify/src/format'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, get, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Partner-spec §5, node N1-N5: a relay with `receipt_tags` gets a stateless signed receipt per fee-paying message of a 200 answer
// (submitted, held, batched), null for a held duplicate and for a message without a protocol fee, nothing on a refusal; the key is
// certified under the node's attest_vk and served by GET /node with the feature `partner_receipts`; nothing of a tag is kept.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 61), d: Buffer.alloc(32, 62), home: address(670), rescue: address(671) })
const payee = address(672)
const holdDir = mkdtempSync(join(tmpdir(), 'partner-receipts-holds-'))
let node: TestNode
let account: ReturnType<typeof createTestAccount>
/** A second account of the same owner, for a message that carries the held call beside a call of its own. */
let second: ReturnType<typeof createTestAccount>
const tag = (byte: number) => toHex(Buffer.alloc(32, byte))
const FEE = { policy_version: 0, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '1500000' }] }
/** A signed bank send at `nonce`, with a protocol fee in its authorization (the mock proxy takes the fee field as it is). */
const feeCall = (nonce: number, fee: unknown = FEE, from: ReturnType<typeof createTestAccount> = account) => {
  const message = from.callMessage(nonce, [{ bank_send: { to_address: payee, amount: [{ denom: 'rune', amount: '1000' }] } }], proxy.height + 200) as { account_call: Record<string, unknown> }
  message.account_call.fee_authorization = fee
  return message
}
const allFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? allFiles(path) : [path]
})

test.before(async () => {
  node = await startTestNode(proxy, { seed: 61, holdDir })
  account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', 100n * RUNE)
  second = createTestAccount(proxy.deployment, owner, 1, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: second.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(second.address, 'rune', 100n * RUNE)
  await node.node.tickAll()
})
test.after(async () => {
  await node?.close()
  rmSync(holdDir, { recursive: true, force: true })
})

test('partner N4: GET /node serves the receipt key and its certificate under attest_vk, and lists partner_receipts', async () => {
  const info = (await get(node.base, '/node')).body
  assert.ok(info.features.includes('partner_receipts'), JSON.stringify(info.features))
  assert.match(info.receipt_key, /^[0-9a-f]{64}$/)
  // Signed at the height of the node's last reading of the chain.
  assert.ok(info.receipt_key_signature.signed_height >= 1 && info.receipt_key_signature.signed_height <= proxy.height)
  const cert = { v: 1 as const, operator: node.operator, receipt_key: info.receipt_key, signed_height: info.receipt_key_signature.signed_height, signature: info.receipt_key_signature.signature }
  assert.equal(verifyCertificate(proxy.deployment, cert, fromHex32(info.attest_vk)), true)
  assert.equal(verifyCertificate(proxy.deployment, { ...cert, signed_height: cert.signed_height + 1 }, fromHex32(info.attest_vk)), false)
})

test('partner N1-N3: a submitted fee-paying call gets a signed receipt; no tags leave the answer unchanged; a call without a protocol fee gets null', async () => {
  const info = (await get(node.base, '/node')).body
  const message = feeCall(0)
  const answer = await post(node.base, '/relay', { msgs: [message], receipt_tags: [tag(1)] })
  assert.deepEqual([answer.status, answer.body.status], [200, 'submitted'], JSON.stringify(answer.body))
  const [receipt] = answer.body.partner_receipts
  assert.equal(verifyReceiptSignature(proxy.deployment, receipt), true)
  assert.deepEqual(receipt, { ...receiptFieldsFor(proxy.deployment, { operator: node.operator, receiptKey: fromHex32(info.receipt_key), tag: tag(1), variant: 'account_call',
    body: message.account_call, acceptedHeight: receipt.accepted_height, disposition: 'submitted', duplicate: false })!, signature: receipt.signature })
  assert.deepEqual([receipt.kind, receipt.disposition, receipt.fee, receipt.expiry_height, receipt.operator],
    ['account_call', 'submitted', { policy_version: 0, bps: 15, coins: [{ denom: 'rune', amount: '1500000' }] }, message.account_call.expiry_height, node.operator])
  assert.equal(receipt.action_ref, toHex(actionRef(proxy.deployment, 'account_call', fromBase64(message.account_call.signature as string))))
  // It names no account, nonce, transaction, client or time.
  assert.deepEqual(Object.keys(receipt).sort(), ['accepted_height', 'action_ref', 'disposition', 'expiry_height', 'fee', 'kind', 'operator', 'receipt_key', 'signature', 'tag', 'v'])
  // Without tags the 200 body is as before.
  const plain = await post(node.base, '/relay', { msgs: [feeCall(1)] })
  assert.deepEqual(Object.keys(plain.body).sort(), ['height', 'status', 'tx_hash'].filter(key => key in plain.body).sort())
  assert.equal('partner_receipts' in plain.body, false)
  // A call that pays no protocol fee: null.
  const feeless = await post(node.base, '/relay', { msgs: [feeCall(2, null)], receipt_tags: [tag(2)] })
  assert.deepEqual([feeless.status, feeless.body.partner_receipts], [200, [null]])
})

test('partner N1: receipt_tags of another length, case or type refuse the relay whole (400 INVALID_REQUEST), before anything is read', async () => {
  const txs = proxy.state.txs.length
  for (const tags of [[], [tag(1), tag(2)], ['AB'.repeat(32)], ['ab'.repeat(31)], 'x', [1]]) {
    const answer = await post(node.base, '/relay', { msgs: [feeCall(3)], receipt_tags: tags })
    assert.deepEqual([answer.status, answer.body.code], [400, 'INVALID_REQUEST'], JSON.stringify(tags))
  }
  assert.equal(proxy.state.txs.length, txs)
  // `null` is the same as no tags.
  const none = await post(node.base, '/relay', { msgs: [feeCall(3)], receipt_tags: null })
  assert.deepEqual([none.status, 'partner_receipts' in none.body], [200, false])
})

test('partner N3: a refusal carries no receipt; a held call gets one (held), its duplicate under other tags gets null; no tag is stored', async () => {
  const refused = await post(node.base, '/relay', { msgs: [feeCall(0)], receipt_tags: [tag(3)] })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.code, 'BAD_NONCE')
  assert.equal('partner_receipts' in refused.body, false)
  const message = feeCall(4)
  const held = await post(node.base, '/relay', { msgs: [message], hold: { max_blocks: 100 }, receipt_tags: [tag(4)] })
  assert.deepEqual([held.status, held.body.status], [200, 'held'], JSON.stringify(held.body))
  assert.equal(held.body.partner_receipts[0].disposition, 'held')
  assert.equal(verifyReceiptSignature(proxy.deployment, held.body.partner_receipts[0]), true)
  const again = await post(node.base, '/relay', { msgs: [message], hold: { max_blocks: 100 }, receipt_tags: [tag(5)] })
  assert.deepEqual([again.status, again.body.status, again.body.partner_receipts], [200, 'held', [null]])
  // The hold store keeps the message, never a tag.
  const stored = allFiles(holdDir).map(file => readFileSync(file).toString('latin1')).join('\n')
  assert.ok(stored.length > 0, 'the hold was written')
  for (const byte of [4, 5]) {
    assert.equal(stored.includes(tag(byte)), false)
    assert.equal(stored.includes(Buffer.alloc(32, byte).toString('base64')), false)
  }
  assert.equal(node.log.some(line => line.includes(tag(4)) || line.includes(tag(5))), false)
})

test('partner N5: HOPS_PARTNER_RECEIPTS=false: no feature, no key, tags accepted and answered without receipts', async () => {
  const quiet = await startTestNode(proxy, { seed: 63, partnerReceipts: false })
  try {
    await quiet.node.tickAll()
    const info = (await get(quiet.base, '/node')).body
    assert.equal(info.features.includes('partner_receipts'), false)
    assert.equal('receipt_key' in info, false)
    // The call node 61 holds (nonce 4), relayed here at once.
    const answer = await post(quiet.base, '/relay', { msgs: [feeCall(4)], receipt_tags: [tag(6)] })
    assert.deepEqual([answer.status, 'partner_receipts' in answer.body], [200, false], JSON.stringify(answer.body))
  } finally {
    await quiet.close()
  }
})

test('partner N3, VERIFY2 M1: a held call sent at once beside its hold ("Send now") still goes out, without a second receipt: null for the held copy and for a held call in another message; a second hold of it is refused', async () => {
  // N5 sent nonce 4 elsewhere: the account is at nonce 5, and node 61's hold of nonce 4 is refused at its send.
  const call = feeCall(5)
  const held = await post(node.base, '/relay', { msgs: [call], hold: { max_blocks: 100 }, receipt_tags: [tag(10)] })
  assert.deepEqual([held.status, held.body.status, held.body.partner_receipts[0]?.disposition], [200, 'held', 'held'], JSON.stringify(held.body))
  // Another message that carries the held call (beside a call of another account), held: refused as a second hold of it, nothing kept.
  const wider = { msgs: [call, feeCall(0, FEE, second)], receipt_tags: [tag(11), tag(12)] }
  const twice = await post(node.base, '/relay', { ...wider, hold: { max_blocks: 100 } })
  assert.deepEqual([twice.status, twice.body.code, 'partner_receipts' in twice.body], [409, 'NULLIFIER_HELD', false], JSON.stringify(twice.body))
  // Sent at once: it goes out; the held call gets null, the other call its receipt.
  const txs = proxy.state.txs.length
  const now = await post(node.base, '/relay', wider)
  assert.deepEqual([now.status, now.body.status], [200, 'submitted'], JSON.stringify(now.body))
  assert.equal(proxy.state.txs.length, txs + 1)
  assert.equal(now.body.partner_receipts[0], null)
  assert.equal(now.body.partner_receipts[1].disposition, 'submitted')
  assert.equal(verifyReceiptSignature(proxy.deployment, now.body.partner_receipts[1]), true)
  // The same message held and then sent at once ("Send now"): out at once, its receipt null.
  const again = feeCall(1, FEE, second)
  assert.equal((await post(node.base, '/relay', { msgs: [again], hold: { max_blocks: 100 }, receipt_tags: [tag(13)] })).body.partner_receipts[0].disposition, 'held')
  const sendNow = await post(node.base, '/relay', { msgs: [again], receipt_tags: [tag(14)] })
  assert.deepEqual([sendNow.status, sendNow.body.status, sendNow.body.partner_receipts], [200, 'submitted', [null]], JSON.stringify(sendNow.body))
  // A call this node holds nothing of keeps its receipt.
  const plain = await post(node.base, '/relay', { msgs: [feeCall(2, FEE, second)], receipt_tags: [tag(15)] })
  assert.deepEqual([plain.status, plain.body.partner_receipts[0]?.disposition], [200, 'submitted'], JSON.stringify(plain.body))
})

test('FU-L9: a submitted call\'s receipt carries the height the node took it at, below the block it landed in, though the node read the chain past the landing before the submitter answered', async () => {
  // A submitter answers once the transaction is in a block, and the node's reading of the chain goes on meanwhile: here the chain moves
  // 10 blocks past the landing and the node reads them before the answer (g54 step 7 on release B: accepted 9 or 10 blocks above the landing).
  let late: TestNode | undefined
  const submitterFor = proxy.submitterFor
  proxy.submitterFor = (address: string) => {
    const inner = submitterFor(address)
    return { ...inner, async submit(messages, options) {
      const submission = await inner.submit(messages, options)
      proxy.advance(10)
      await late?.node.monitor.refresh()
      return submission
    } }
  }
  try {
    late = await startTestNode(proxy, { seed: 64 })
  } finally {
    proxy.submitterFor = submitterFor
  }
  try {
    await late.node.tickAll()
    const taken = late.node.monitor.snapshot()!.height
    // The M1 test sent nonce 5 of the account at once: 6 is the next.
    const answer = await post(late.base, '/relay', { msgs: [feeCall(6)], receipt_tags: [tag(20)] })
    assert.deepEqual([answer.status, answer.body.status], [200, 'submitted'], JSON.stringify(answer.body))
    const landed = proxy.state.txs.at(-1)!
    assert.equal(landed.height, answer.body.height)
    const [receipt] = answer.body.partner_receipts
    assert.equal(verifyReceiptSignature(proxy.deployment, receipt), true)
    // The node's reading is now past the landing; the receipt carries the one it took the call at (partner-verify: landed >= accepted).
    assert.ok(late.node.monitor.snapshot()!.height > landed.height)
    assert.equal(receipt.accepted_height, taken)
    assert.ok(receipt.accepted_height <= landed.height, `${receipt.accepted_height} <= ${landed.height}`)
  } finally {
    await late.close()
  }
})

test('FU-L9: a submitter that answers a block below the node\'s reading (two chain APIs a few blocks apart): the receipt carries that block, never one above it', async () => {
  let low: TestNode | undefined
  const submitterFor = proxy.submitterFor
  proxy.submitterFor = (address: string) => {
    const inner = submitterFor(address)
    return { ...inner, async submit(messages, options) {
      const submission = await inner.submit(messages, options)
      return { ...submission, height: low!.node.monitor.snapshot()!.height - 3 }
    } }
  }
  try {
    low = await startTestNode(proxy, { seed: 65 })
  } finally {
    proxy.submitterFor = submitterFor
  }
  try {
    await low.node.tickAll()
    const taken = low.node.monitor.snapshot()!.height
    // feeCall(6) was the test before: 7 is the next.
    const answer = await post(low.base, '/relay', { msgs: [feeCall(7)], receipt_tags: [tag(21)] })
    assert.deepEqual([answer.status, answer.body.status, answer.body.height], [200, 'submitted', taken - 3], JSON.stringify(answer.body))
    const [receipt] = answer.body.partner_receipts
    assert.equal(verifyReceiptSignature(proxy.deployment, receipt), true)
    assert.equal(receipt.accepted_height, taken - 3)
  } finally {
    await low.close()
  }
})
