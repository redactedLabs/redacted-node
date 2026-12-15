/**
 * Writes `vectors/partner-vectors.json`: golden vectors of every shared format (format.ts) for the node (N1-N5) and the client (C4).
 * Every input is derived from a label (`SHA-256(label)`), so another implementation can rebuild them without this code. The test
 * `vectors.test.ts` recomputes them and refuses any difference: a format change is a deliberate new file, never a silent one.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  actionRef, bech32Encode, buildRow, DOMAIN, ed25519PublicKey, EMPTY_ROOT, entryDigest, gridFloor, jcs, ladderFloor, merklePath, merkleRoot, openRow,
  parseReceiptTags, partnerIdOf, partnerTag, r10Floor, receiptDigest, ReceiptFields, receiptFieldsFor, receiptKeyDigest, rowLeaf, sampleIndexes, sampleSize,
  sealAad, signBody, signReceipt, sortLeaves, statementDigest, statementSha256, toBase64, toHex, verifierStatementDigest, x25519PublicKey, fromHex32,
} from '../src/format'
import { deploymentId, sha256, slhKeygenFromSeeds, slhSignDeterministic, SLH_DSA_SHA2_128S, utf8 } from '../src/nodePrimitives'
import { makeEntry } from '../src/registry'

const h = (label: string): Uint8Array => sha256(utf8(label))

export const buildVectors = () => {
  const chainId = 'thorchain-1'
  const proxy = bech32Encode('thor', h('vector-proxy'))
  const deployment = { deploymentId: deploymentId(chainId, proxy), chainId, proxy }
  const statementSeed = h('vector-statement-seed')
  const statementPk = ed25519PublicKey(statementSeed)
  const partnerId = partnerIdOf(statementPk)
  const r = h('vector-r')
  const tag = partnerTag(partnerId, r)
  const signature = new Uint8Array(SLH_DSA_SHA2_128S.sigBytes)
  for (let index = 0; index < signature.length; index++) signature[index] = (index * 31 + 7) & 0xff
  const ref = actionRef(deployment, 'account_call', signature)
  const operator = bech32Encode('thor', h('vector-operator').slice(0, 20))
  const receiptSeed = h('vector-receipt-key')
  const receiptKey = ed25519PublicKey(receiptSeed)
  const message = {
    account: bech32Encode('thor', h('vector-account')), nonce: 4, key: 'full', calls: [{ bank_send: { to_address: proxy, amount: [{ denom: 'rune', amount: '1000000000' }] } }],
    fee_authorization: { policy_version: 3, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '1500000' }] }, expiry_height: 28_703_600,
    signature: toBase64(signature),
  }
  const fields = receiptFieldsFor(deployment, {
    operator, receiptKey, tag: toHex(tag), variant: 'account_call', body: message, acceptedHeight: 28_700_000, disposition: 'held', duplicate: false,
  }) as ReceiptFields
  const receipt = signReceipt(deployment, fields, receiptSeed)
  const attest = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array([...h('vector-attest-a'), ...h('vector-attest-b').slice(0, 16)]))
  const certDigest = receiptKeyDigest(deployment, operator, receiptKey, 28_699_800)
  const certificate = { v: 1, operator, receipt_key: toHex(receiptKey), signed_height: 28_699_800, signature: toBase64(slhSignDeterministic(SLH_DSA_SHA2_128S, certDigest, attest.secretKey)) }
  const digest = receiptDigest(deployment, fields)
  const leaf = rowLeaf(ref, r, digest)
  const verifierSecrets = [h('vector-verifier-a'), h('vector-verifier-b')]
  const verifierKeys = verifierSecrets.map(x25519PublicKey)
  const randomness = { cek: h('vector-cek'), ephemeral: [h('vector-esk-0'), h('vector-esk-1')] }
  const period = Math.floor(28_700_000 / 432_000)
  const row = buildRow(deployment, { partnerId, period, receipt, r, verifierKeys, randomness })
  const opened = openRow(deployment, partnerId, row, verifierSecrets[1])
  const leaves = sortLeaves([0, 1, 2, 3, 4].map(index => h(`vector-leaf-${index}`)))
  const root = merkleRoot(leaves)
  const seed = h('vector-seed')
  const count = 1_000
  const params = { min: 20, rate_bps: 200, max: 400 }
  const statement = signBody(statementDigest, {
    v: 1 as const, partner_id: toHex(partnerId), period, root: toHex(root), leaf_count: Number(r10Floor(1_234n)), rune_total: ladderFloor(3_712_345_678n).toString(),
    payout_address: bech32Encode('thor', h('vector-payout').slice(0, 20)),
  }, statementSeed)
  const verifier = signBody(verifierStatementDigest, {
    v: 1 as const, partner_id: toHex(partnerId), period, root: toHex(root), statement_sha256: statementSha256(statement), leaf_count: 1_234,
    bucket_total: '3712345678', per_operator: [{ operator, count: 1_234, bucket_total: '3712345678' }],
  }, statementSeed)
  const entry = makeEntry({ statementSeed, slug: 'vector-partner', fromPeriod: period, payoutAddress: statement.payout_address })
  return {
    about: 'Golden vectors of the partner revenue-share formats (tools/partner-verify/src/format.ts). Inputs are SHA-256 of the labels named here.',
    domains: DOMAIN,
    deployment: { chain_id: chainId, proxy, deployment_id: toHex(deployment.deploymentId), proxy_label: 'vector-proxy (32 bytes)' },
    partner: { statement_seed_label: 'vector-statement-seed', statement_key: toHex(statementPk), partner_id: toHex(partnerId) },
    tag: { r_label: 'vector-r', r: toHex(r), tag: toHex(tag) },
    action: { variant: 'account_call', signature_rule: 'byte i = (31·i + 7) mod 256, 7,856 bytes', signature_sha256: toHex(sha256(signature)), action_ref: toHex(ref) },
    relayed_message: message,
    receipt: { receipt_key_seed_label: 'vector-receipt-key', fields, receipt_digest: toHex(digest), receipt },
    held_duplicate: receiptFieldsFor(deployment, {
      operator, receiptKey, tag: toHex(tag), variant: 'account_call', body: message, acceptedHeight: 28_700_000, disposition: 'held', duplicate: true,
    }),
    receipt_tags: {
      ok: parseReceiptTags([toHex(tag)], 1), absent: parseReceiptTags(undefined, 1), wrong_length: parseReceiptTags([toHex(tag), toHex(tag)], 1),
      uppercase: parseReceiptTags([toHex(tag).toUpperCase()], 1),
    },
    certificate: { attest_seed_labels: ['vector-attest-a', 'vector-attest-b (first 16 bytes)'], attest_vk: toHex(attest.publicKey), digest: toHex(certDigest), certificate },
    row: {
      period, bucket: row.bucket, leaf: toHex(leaf), aad: toHex(sealAad(deployment, partnerId, row)),
      verifier_secret_labels: ['vector-verifier-a', 'vector-verifier-b'], verifier_keys: verifierKeys.map(toHex),
      seal_randomness_labels: { cek: 'vector-cek', ephemeral: ['vector-esk-0', 'vector-esk-1'] }, row, opening: opened,
    },
    rounding: {
      r10: [0n, 1n, 7n, 9n, 10n, 57n, 99n, 100n, 124n, 125n, 1_499_999n, 1_500_000n, 3_149_999n, 999_999_999n].map(x => [x.toString(), r10Floor(x).toString()]),
      grid_r20: [[1_090n, gridFloor(1_090n, [100, 112, 125, 140, 160, 180, 200, 224, 250, 280, 315, 355, 400, 450, 500, 560, 630, 710, 800, 900]).toString()]].map(([x, y]) => [x.toString(), y]),
      ladder: [0n, 1n, 3n, 9n, 10n, 19n, 20n, 49n, 50n, 99n, 2_000_000_000n, 3_712_345_678n].map(x => [x.toString(), ladderFloor(x).toString()]),
    },
    merkle: {
      leaf_labels: [0, 1, 2, 3, 4].map(index => `vector-leaf-${index}`), sorted_leaves: leaves.map(toHex), root: toHex(root), empty_root: toHex(EMPTY_ROOT),
      paths: { '0': merklePath(leaves, 0).map(toHex), '3': merklePath(leaves, 3).map(toHex), '4': merklePath(leaves, 4).map(toHex) },
    },
    sample: { seed_label: 'vector-seed', seed: toHex(seed), count, params, k: sampleSize(count, params), indexes: sampleIndexes(seed, partnerId, root, count, sampleSize(count, params)) },
    statement: { public: statement, public_digest: toHex(statementDigest(statement)), statement_sha256: statementSha256(statement), verifier, verifier_digest: toHex(verifierStatementDigest(verifier)) },
    registry_entry: { entry, digest: toHex(entryDigest(entry as unknown as Record<string, unknown>)) },
    check: { certificate_verifies_under: toHex(attest.publicKey), row_opens_with: 'vector-verifier-b', tag_of_opening: toHex(partnerTag(partnerId, fromHex32(opened.r))) },
  }
}

export const VECTORS_PATH = join(__dirname, '..', 'vectors', 'partner-vectors.json')

if (require.main === module) {
  writeFileSync(VECTORS_PATH, `${JSON.stringify(JSON.parse(jcs(buildVectors())), null, 2)}\n`)
  process.stdout.write(`wrote ${VECTORS_PATH}\n`)
}
