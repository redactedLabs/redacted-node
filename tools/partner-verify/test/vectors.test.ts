import assert = require('node:assert/strict')
import test = require('node:test')
import { readFileSync } from 'node:fs'

import {
  actionRef, fromBase64, fromHex32, openSeal, parseCertificate, parseReceipt, receiptDigestOf, sealAad, toHex, verifyCertificate, verifyReceiptSignature,
  rowLeaf, partnerTag, jcs,
} from '../src/format'
import { buildVectors, VECTORS_PATH } from '../scripts/make-vectors'
import { deploymentId, sha256, utf8 } from '../src/nodePrimitives'

const file = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))

test('the golden vectors are exactly what format.ts computes today', () => {
  assert.equal(jcs(file), jcs(JSON.parse(jcs(buildVectors()))))
})

test('the vectors check out on their own (what the node and the client re-run)', () => {
  const deployment = { deploymentId: fromHex32(file.deployment.deployment_id), chainId: file.deployment.chain_id, proxy: file.deployment.proxy }
  assert.equal(toHex(deploymentId(file.deployment.chain_id, file.deployment.proxy)), file.deployment.deployment_id)
  const signature = fromBase64(file.relayed_message.signature)
  assert.equal(toHex(sha256(signature)), file.action.signature_sha256)
  assert.equal(toHex(actionRef(deployment, 'account_call', signature)), file.action.action_ref)
  assert.equal(toHex(partnerTag(fromHex32(file.partner.partner_id), fromHex32(file.tag.r))), file.tag.tag)
  const receipt = parseReceipt(file.receipt.receipt)
  assert.ok(verifyReceiptSignature(deployment, receipt))
  assert.equal(toHex(receiptDigestOf(deployment, receipt)), file.receipt.receipt_digest)
  assert.equal(receipt.action_ref, file.action.action_ref)
  assert.equal(file.held_duplicate, null)
  assert.ok(verifyCertificate(deployment, parseCertificate(file.certificate.certificate), fromHex32(file.certificate.attest_vk)))
  assert.equal(toHex(rowLeaf(fromHex32(receipt.action_ref), fromHex32(file.tag.r), fromHex32(file.receipt.receipt_digest))), file.row.leaf)
  const opened = openSeal(fromBase64(file.row.row.sealed), sealAad(deployment, fromHex32(file.partner.partner_id), file.row.row), sha256(utf8('vector-verifier-a')))
  assert.equal(Buffer.from(opened).toString('utf8'), jcs(file.row.opening))
})
