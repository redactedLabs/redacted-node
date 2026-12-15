import assert = require('node:assert/strict')
import test = require('node:test')
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { fromBase64, fromHex32, toHex } from '../primitives/bytes'
import { sha256 } from '../primitives/hash'
import { SLH_DSA_SHA2_128S, slhKeygenFromSeeds, slhVerify } from '../primitives/slhdsa'
import { utf8 } from '../primitives/bytes'
import {
  CERT_REFRESH_BLOCKS, ed25519PublicKey, RECEIPT_KEY_ROTATION_BLOCKS, receiptDigest, receiptFieldsFor, receiptKeyDigest, signReceipt, verifyCertificate,
  verifyReceiptSignature,
} from '../protocol/partnerReceipt'
import { parseRelayRequest } from './relay'
import { createReceiptSigner } from './receiptSigner'
import { createLocalSigner } from '../signer/localSigner'
import { createSignPolicy, digestOf, parseSignRequest, SignRefusedError } from '../signer/requests'

// Partner-spec §5, node N1-N5: the node's side against the shared golden vectors (tools/partner-verify/vectors/partner-vectors.json).

const vectors = JSON.parse(readFileSync(join(__dirname, '../../../tools/partner-verify/vectors/partner-vectors.json'), 'utf8'))
const deployment = { deploymentId: fromHex32(vectors.deployment.deployment_id), chainId: vectors.deployment.chain_id, proxy: vectors.deployment.proxy }
const operator: string = vectors.receipt.fields.operator
const label = (text: string) => sha256(utf8(text))
const counter = () => {
  const counts: string[] = []
  return { counts, metrics: { count: (name: string) => counts.push(name), observe() { /* none */ }, gauge() { /* none */ }, flush: () => ({ counters: {}, gauges: {}, histograms: {} }) } as never }
}

test('partner N2: the node\'s receipt of the vectors\' relayed message is byte for byte the golden receipt', () => {
  const seed = label(vectors.receipt.receipt_key_seed_label)
  const fields = receiptFieldsFor(deployment, { operator, receiptKey: ed25519PublicKey(seed), tag: vectors.tag.tag, variant: 'account_call', body: vectors.relayed_message,
    acceptedHeight: vectors.receipt.fields.accepted_height, disposition: 'held', duplicate: false })!
  assert.deepEqual(fields, vectors.receipt.fields)
  assert.equal(toHex(receiptDigest(deployment, fields)), vectors.receipt.receipt_digest)
  assert.deepEqual(signReceipt(deployment, fields, seed), vectors.receipt.receipt)
  // A held duplicate: null (the vectors' `held_duplicate`).
  assert.equal(receiptFieldsFor(deployment, { operator, receiptKey: ed25519PublicKey(seed), tag: vectors.tag.tag, variant: 'account_call', body: vectors.relayed_message,
    acceptedHeight: 1, disposition: 'held', duplicate: true }), vectors.held_duplicate)
})

test('partner N4: the signer\'s typed request receipt_key signs exactly the certificate digest of the vectors; its height never goes back', async () => {
  assert.deepEqual(parseSignRequest({ type: 'receipt_key', receiptKey: vectors.certificate.certificate.receipt_key, signedHeight: 28_699_800 }),
    { type: 'receipt_key', receiptKey: vectors.certificate.certificate.receipt_key, signedHeight: 28_699_800 })
  for (const bad of [
    { type: 'receipt_key', receiptKey: 'AB'.repeat(32), signedHeight: 5 }, { type: 'receipt_key', receiptKey: 'ab'.repeat(31), signedHeight: 5 },
    { type: 'receipt_key', receiptKey: 'ab'.repeat(32), signedHeight: 0 }, { type: 'receipt_key', receiptKey: 'ab'.repeat(32), signedHeight: 5, digest: '00'.repeat(32) },
    { type: 'receipt_key', signedHeight: 5 },
  ]) assert.throws(() => parseSignRequest(bad), (error: unknown) => error instanceof SignRefusedError && error.code === 'invalid_request', JSON.stringify(bad))
  const digest = digestOf(deployment, operator, { type: 'receipt_key', receiptKey: vectors.certificate.certificate.receipt_key, signedHeight: 28_699_800 })
  assert.equal(toHex(digest), vectors.certificate.digest)
  assert.equal(toHex(receiptKeyDigest(deployment, operator, fromHex32(vectors.certificate.certificate.receipt_key), 28_699_800)), vectors.certificate.digest)
  // The vectors' attest key signs it as the node's signer does; the certificate verifies under attest_vk.
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array([...label('vector-attest-a'), ...label('vector-attest-b').slice(0, 16)]))
  assert.equal(toHex(keypair.publicKey), vectors.certificate.attest_vk)
  const signer = createLocalSigner({ keypair, deployment, node: operator })
  const signed = await signer.sign({ type: 'receipt_key', receiptKey: vectors.certificate.certificate.receipt_key, signedHeight: 28_699_800 })
  assert.equal(signed.digest, vectors.certificate.digest)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, fromHex32(signed.digest), fromBase64(signed.signature), keypair.publicKey), true)
  const policy = createSignPolicy()
  policy.admit({ type: 'receipt_key', receiptKey: 'ab'.repeat(32), signedHeight: 700 })
  policy.admit({ type: 'receipt_key', receiptKey: 'ab'.repeat(32), signedHeight: 700 })
  policy.admit({ type: 'receipt_key', receiptKey: 'cd'.repeat(32), signedHeight: 1_300 })
  assert.throws(() => policy.admit({ type: 'receipt_key', receiptKey: 'ab'.repeat(32), signedHeight: 1_299 }), /height_not_rising/)
  // A drive key's height is its own.
  policy.admit({ type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 5 })
  await signer.close()
})

test('partner N4: the key is certified at the first reading, renewed every 600 blocks, rotated every 14,400 (served only once certified); a refused or stale certificate gives null receipts, never an error', async () => {
  let height: number | undefined
  let refuseSigning = false
  const signedAt: number[] = []
  let seeds = 0
  const { counts, metrics } = counter()
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array(48).fill(9))
  const signer = createLocalSigner({ keypair, deployment, node: operator })
  const receipts = createReceiptSigner({
    deployment, operator, height: () => height, metrics, newSeed: () => label(`seed-${seeds++}`),
    signKey: async (receiptKey, signedHeight) => {
      if (refuseSigning) throw new Error('refused')
      signedAt.push(signedHeight)
      return (await signer.sign({ type: 'receipt_key', receiptKey, signedHeight })).signature
    },
  })
  const relayOf = (disposition: 'submitted' | 'held' | 'batched' = 'submitted', duplicate = false) =>
    receipts.receiptsFor({ tags: [vectors.tag.tag, vectors.tag.tag], messages: [{ variant: 'account_call', body: vectors.relayed_message }, { variant: 'withdraw', body: {} }], disposition, duplicate })
  // No reading yet: no key, no receipts.
  await receipts.refresh()
  assert.equal(receipts.statement(), undefined)
  assert.deepEqual(relayOf(), [null, null])
  height = 10_000
  await receipts.refresh()
  const first = receipts.statement()!
  assert.deepEqual([first.receiptKey, first.signedHeight], [toHex(ed25519PublicKey(label('seed-0'))), 10_000])
  assert.equal(verifyCertificate(deployment, { v: 1, operator, receipt_key: first.receiptKey, signed_height: first.signedHeight, signature: first.signature }, keypair.publicKey), true)
  const [receipt, withdraw] = relayOf('batched')
  assert.deepEqual([receipt!.disposition, receipt!.receipt_key, receipt!.accepted_height, withdraw], ['batched', first.receiptKey, 10_000, null])
  assert.equal(verifyReceiptSignature(deployment, receipt!), true)
  assert.deepEqual(relayOf('held', true), [null, null], 'a held duplicate')
  // Renewed only when 600 blocks old; never at a height below the last.
  height = 10_000 + CERT_REFRESH_BLOCKS - 1
  await receipts.refresh()
  height = 9_000
  await receipts.refresh()
  assert.deepEqual(signedAt, [10_000])
  height = 10_000 + CERT_REFRESH_BLOCKS
  await receipts.refresh()
  assert.deepEqual([signedAt, receipts.statement()!.receiptKey], [[10_000, 10_600], first.receiptKey])
  // A refused renewal keeps the last certificate; past its window (1,200 blocks) receipts are null and counted, the relay goes on.
  refuseSigning = true
  height = 10_600 + 1_201
  await receipts.refresh()
  assert.equal(receipts.statement()!.signedHeight, 10_600)
  assert.deepEqual(relayOf(), [null, null])
  assert.ok(counts.includes('hops.partner_receipts.key_cert_failed'))
  assert.ok(counts.includes('hops.partner_receipts.uncertified'))
  refuseSigning = false
  // Rotation at 14,400 blocks: the new key serves from its own certificate on; a failed certificate of the successor keeps the old key.
  height = 10_000 + RECEIPT_KEY_ROTATION_BLOCKS
  refuseSigning = true
  await receipts.refresh()
  assert.equal(receipts.statement()!.receiptKey, first.receiptKey)
  refuseSigning = false
  await receipts.refresh()
  const second = receipts.statement()!
  assert.deepEqual([second.receiptKey, second.signedHeight], [toHex(ed25519PublicKey(label('seed-1'))), 24_400])
  assert.equal(relayOf()[0]!.receipt_key, second.receiptKey)
  assert.ok(counts.includes('hops.partner_receipts.key_rotated'))
  // A restart is a new key (memory only).
  const restarted = createReceiptSigner({ deployment, operator, height: () => height, metrics, newSeed: () => label(`seed-${seeds++}`),
    signKey: async (receiptKey, signedHeight) => (await signer.sign({ type: 'receipt_key', receiptKey, signedHeight })).signature })
  await restarted.refresh()
  assert.notEqual(restarted.statement()!.receiptKey, second.receiptKey)
  await signer.close()
})

test('partner N3: a signing failure gives null and counts sign_failed; it never throws (the relay goes on)', async () => {
  const { counts, metrics } = counter()
  const broken = { ...deployment, deploymentId: new Uint8Array(3) }
  const receipts = createReceiptSigner({ deployment: broken, operator, height: () => 100, metrics, signKey: async () => 'c2ln' })
  await receipts.refresh()
  assert.ok(receipts.statement())
  assert.deepEqual(receipts.receiptsFor({ tags: [vectors.tag.tag], messages: [{ variant: 'account_call', body: vectors.relayed_message }], disposition: 'submitted', duplicate: false }), [null])
  assert.ok(counts.includes('hops.partner_receipts.sign_failed'))
  // Tags never reach a metric name.
  assert.equal(counts.some(name => name.includes(vectors.tag.tag)), false)
})

test('FU-L9: a receipt carries the height the node took the messages at (acceptedHeight), not the reading at the answer; taken with no reading, it is null', async () => {
  let height: number | undefined = 5_000
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array(48).fill(11))
  const signer = createLocalSigner({ keypair, deployment, node: operator })
  const receipts = createReceiptSigner({ deployment, operator, height: () => height, newSeed: () => label('fu-l9'),
    signKey: async (receiptKey, signedHeight) => (await signer.sign({ type: 'receipt_key', receiptKey, signedHeight })).signature })
  await receipts.refresh()
  const message = [{ variant: 'account_call', body: vectors.relayed_message }]
  // The relay reads the height as it takes the messages; the chain moves on (the submitter waits for the block) before the answer.
  const taken = receipts.height()
  height = 5_012
  const [receipt] = receipts.receiptsFor({ tags: [vectors.tag.tag], messages: message, disposition: 'submitted', duplicate: false, acceptedHeight: taken })
  assert.deepEqual([taken, receipt!.accepted_height, verifyReceiptSignature(deployment, receipt!)], [5_000, 5_000, true])
  // Left out: the last reading now (as before). Given as undefined (no reading when the messages were taken): null.
  assert.equal(receipts.receiptsFor({ tags: [vectors.tag.tag], messages: message, disposition: 'held', duplicate: false })[0]!.accepted_height, 5_012)
  assert.deepEqual(receipts.receiptsFor({ tags: [vectors.tag.tag], messages: message, disposition: 'submitted', duplicate: false, acceptedHeight: undefined }), [null])
  height = undefined
  assert.equal(receipts.height(), undefined)
  await signer.close()
})

test('partner N1: parseRelayRequest takes receipt_tags as the shared format reads them (the vectors\' cases); the rest of the envelope is unchanged', () => {
  const msgs = [{ a: 1 }]
  assert.deepEqual(parseRelayRequest({ msgs, receipt_tags: vectors.receipt_tags.ok }), { msgs, batch: false, receiptTags: vectors.receipt_tags.ok })
  assert.deepEqual(parseRelayRequest({ msgs, receipt_tags: vectors.receipt_tags.absent }), { msgs, batch: false })
  assert.deepEqual(parseRelayRequest({ msgs }), { msgs, batch: false })
  for (const tags of [[vectors.tag.tag.toUpperCase()], [vectors.tag.tag, vectors.tag.tag], [], 'x', [vectors.tag.tag.slice(2)]]) {
    assert.equal(parseRelayRequest({ msgs, receipt_tags: tags }), undefined, JSON.stringify(tags))
  }
  assert.equal(parseRelayRequest({ msgs, receipt_tag: vectors.receipt_tags.ok }), undefined, 'an unknown key')
})
