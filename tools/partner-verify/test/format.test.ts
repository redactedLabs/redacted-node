import assert = require('node:assert/strict')
import test = require('node:test')
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  bech32Decode, bech32Encode, bucketOf, buildRow, certificateCovers, DOMAIN, ed25519PublicKey, ed25519Sign, ed25519Verify, EMPTY_ROOT, FormatError,
  freshTag, fromBase64, fromHex32, gridFloor, isChainAddress, jcs, ladderFloor, merklePath, merkleRoot, openRow, openSeal, parseCanonicalJson,
  parseCertificate, parseReceipt, parseReceiptTags, parseRow, partnerIdOf, partnerTag, r10Floor, receiptFieldsFor, sampleIndexes, sampleSize, seal,
  sortLeaves, toBase64, toHex, verifyCertificate, verifyMerklePath, verifyReceiptSignature, x25519, x25519PublicKey, periodOf, periodRange, seedHeight,
} from '../src/format'
import { deploymentId, sha256, utf8 } from '../src/nodePrimitives'
import { addr, certificate, DEPLOYMENT, h, operator, partner, receiptFor, rowFor, VERIFIER_A, VERIFIER_B, VERIFIER_KEYS } from './fixtures'


const throwsCode = (fn: () => unknown, code: string) => assert.throws(fn, (error: unknown) => error instanceof FormatError && error.code === code)

test('no partner domain equals a domain the node already hashes with', () => {
  const root = join(__dirname, '..', '..', '..', 'src')
  const found = new Set<string>()
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (path.endsWith('.ts')) for (const match of readFileSync(path, 'utf8').matchAll(/'(hops\/v1\/[a-z0-9/_-]+)'/g)) found.add(match[1])
    }
  }
  walk(root)
  assert.ok(found.size > 30, 'read the node domains')
  const ours = Object.values(DOMAIN)
  assert.equal(new Set(ours).size, ours.length, 'our domains are distinct')
  for (const domain of ours) assert.ok(!found.has(domain), `${domain} is new`)
})

test('partner_id is self-certifying and the tag binds partner_id and r', () => {
  const p = partner('acme')
  assert.equal(p.id, toHex(partnerIdOf(ed25519PublicKey(p.seed))))
  const r = h('r')
  assert.notDeepEqual(partnerTag(fromHex32(p.id), r), partnerTag(fromHex32(partner('other').id), r))
  assert.notDeepEqual(partnerTag(fromHex32(p.id), r), partnerTag(fromHex32(p.id), h('r2')))
})

test('fresh r is never reused across 10,000 messages; organic and partner tags have the same shape', () => {
  const p = partner('acme')
  const rs = new Set<string>()
  const tags = new Set<string>()
  for (let index = 0; index < 10_000; index++) {
    const tagged = freshTag(index % 2 === 0 ? fromHex32(p.id) : undefined)
    rs.add(toHex(tagged.r))
    tags.add(toHex(tagged.tag))
    assert.equal(tagged.tag.length, 32)
    assert.deepEqual(tagged.tag, partnerTag(tagged.partnerId, tagged.r))
  }
  assert.equal(rs.size, 10_000)
  assert.equal(tags.size, 10_000)
  // Organic ids are fresh too.
  assert.notDeepEqual(freshTag().partnerId, freshTag().partnerId)
})

test('receipt: signs, verifies, binds the deployment, and never names an account', () => {
  const op = operator(0)
  const act = { label: 'a', op, height: 100 }
  const receipt = receiptFor(act, h('tag'))
  assert.ok(verifyReceiptSignature(DEPLOYMENT, receipt))
  assert.deepEqual(Object.keys(receipt).sort(), ['accepted_height', 'action_ref', 'disposition', 'expiry_height', 'fee', 'kind', 'operator', 'receipt_key', 'signature', 'tag', 'v'])
  const other = { ...DEPLOYMENT, deploymentId: deploymentId('thorchain-2', DEPLOYMENT.proxy), chainId: 'thorchain-2' }
  assert.equal(verifyReceiptSignature(other, receipt), false, 'another deployment does not accept it')
  for (const change of [{ accepted_height: receipt.accepted_height + 1 }, { disposition: 'batched' }, { fee: { ...receipt.fee, bps: 16 } }, { tag: toHex(h('x')) }]) {
    assert.equal(verifyReceiptSignature(DEPLOYMENT, { ...receipt, ...change } as typeof receipt), false)
  }
})

test('receipt parse is strict', () => {
  const receipt = receiptFor({ label: 'a', op: operator(0), height: 100 }, h('tag'))
  assert.doesNotThrow(() => parseReceipt(receipt))
  throwsCode(() => parseReceipt({ ...receipt, account: 'thor1x' }), 'format')
  throwsCode(() => parseReceipt({ ...receipt, tag: receipt.tag.toUpperCase() }), 'format')
  throwsCode(() => parseReceipt({ ...receipt, kind: 'withdraw' }), 'reserved_kind')
  throwsCode(() => parseReceipt({ ...receipt, fee: { ...receipt.fee, coins: [] } }), 'format')
  throwsCode(() => parseReceipt({ ...receipt, fee: { ...receipt.fee, coins: [{ denom: 'rune', amount: '1' }, { denom: 'btc-btc', amount: '1' }] } }), 'format')
  throwsCode(() => parseReceipt({ ...receipt, fee: { ...receipt.fee, coins: [{ denom: 'rune', amount: '0' }] } }), 'format')
  throwsCode(() => parseReceipt({ ...receipt, signature: toBase64(new Uint8Array(63)) }), 'format')
  throwsCode(() => parseReceipt({ ...receipt, disposition: 'duplicate' }), 'format')
  throwsCode(() => parseReceipt(null), 'format')
})

test('node side: receipt_tags parse, and no receipt for a held duplicate, a fee-free or an uncovered message', () => {
  const tag = toHex(h('tag'))
  assert.deepEqual(parseReceiptTags([tag, tag], 2), [tag, tag])
  assert.equal(parseReceiptTags(undefined, 2), null)
  assert.equal(parseReceiptTags(null, 2), null)
  assert.equal(parseReceiptTags([tag], 2), 'invalid')
  assert.equal(parseReceiptTags([tag.toUpperCase()], 1), 'invalid')
  assert.equal(parseReceiptTags([`0x${tag.slice(2)}`], 1), 'invalid')
  assert.equal(parseReceiptTags('x', 1), 'invalid')
  const body = {
    signature: toBase64(new Uint8Array(7856).fill(1)), expiry_height: 500,
    fee_authorization: { policy_version: 3, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '1500' }] },
  }
  const base = { operator: operator(0).operator, receiptKey: fromHex32(operator(0).receiptKey), tag, variant: 'account_call', body, acceptedHeight: 400, disposition: 'held' as const, duplicate: false }
  const fields = receiptFieldsFor(DEPLOYMENT, base)
  assert.ok(fields)
  assert.equal(fields!.expiry_height, 500)
  assert.equal(receiptFieldsFor(DEPLOYMENT, { ...base, duplicate: true }), null, 'a held duplicate gets null')
  assert.equal(receiptFieldsFor(DEPLOYMENT, { ...base, variant: 'withdraw' }), null)
  assert.equal(receiptFieldsFor(DEPLOYMENT, { ...base, variant: 'fund' }), null)
  assert.equal(receiptFieldsFor(DEPLOYMENT, { ...base, body: { ...body, fee_authorization: { ...body.fee_authorization, protocol_fees: [] } } }), null)
  assert.equal(receiptFieldsFor(DEPLOYMENT, { ...base, body: { ...body, fee_authorization: undefined } }), null)
  assert.ok(receiptFieldsFor(DEPLOYMENT, { ...base, variant: 'agent_execute' }))
})

test('certificate: verifies under the attest key only, and covers ±1,200 blocks', () => {
  const op = operator(0)
  const cert = certificate(op, 500)
  assert.doesNotThrow(() => parseCertificate(cert))
  assert.ok(verifyCertificate(DEPLOYMENT, cert, op.attestVk))
  assert.equal(verifyCertificate(DEPLOYMENT, cert, operator(1).attestVk), false)
  assert.equal(verifyCertificate(DEPLOYMENT, { ...cert, signed_height: 501 }, op.attestVk), false)
  const receipt = receiptFor({ label: 'a', op, height: 1_700 }, h('t'), { fields: { accepted_height: 1_700 } })
  assert.ok(certificateCovers(cert, receipt))
  assert.equal(certificateCovers(cert, { ...receipt, accepted_height: 1_701 }), false)
  assert.equal(certificateCovers(cert, { ...receipt, receipt_key: operator(1).receiptKey }), false)
})

test('R10 and ladder rounding', () => {
  const table: Array<[bigint, bigint]> = [[0n, 0n], [1n, 1n], [7n, 6n], [57n, 50n], [99n, 80n], [100n, 100n], [124n, 100n], [125n, 125n], [159n, 125n],
    [1_000n, 1_000n], [1_599_999n, 1_250_000n], [3_149_999n, 2_500_000n], [3_150_000n, 3_150_000n], [999_999_999n, 800_000_000n]]
  for (const [x, y] of table) assert.equal(r10Floor(x), y, `r10(${x})`)
  for (let x = 100n; x < 100_000n; x += 97n) {
    const y = r10Floor(x)
    assert.ok(y <= x && (x - y) * 100n <= x * 22n, `at most about 21 % below (${x} → ${y})`)
  }
  assert.equal(gridFloor(5n, [100, 500]), 5n)
  const ladder: Array<[bigint, bigint]> = [[0n, 0n], [1n, 1n], [3n, 2n], [9n, 5n], [10n, 10n], [19n, 10n], [20n, 20n], [49n, 20n], [50n, 50n], [3_712_345_678n, 2_000_000_000n]]
  for (const [x, y] of ladder) assert.equal(ladderFloor(x), y, `ladder(${x})`)
  assert.equal(bucketOf({ policy_version: 1, bps: 15, coins: [{ denom: 'btc-btc', amount: '999' }, { denom: 'rune', amount: '1500000' }] }), 1_250_000n)
  assert.equal(bucketOf({ policy_version: 1, bps: 15, coins: [{ denom: 'x/selfmade', amount: '999999999' }] }), 0n, 'an unlisted coin counts 0')
})

test('seal: both verifiers open it, nobody else, and any change is refused', () => {
  const aad = h('aad')
  const plaintext = utf8('opening')
  const sealed = seal(plaintext, VERIFIER_KEYS, aad)
  assert.deepEqual(openSeal(sealed, aad, VERIFIER_A), plaintext)
  assert.deepEqual(openSeal(sealed, aad, VERIFIER_B), plaintext)
  throwsCode(() => openSeal(sealed, aad, h('stranger')), 'seal')
  throwsCode(() => openSeal(sealed, h('other aad'), VERIFIER_A), 'seal')
  const flipped = Uint8Array.from(sealed)
  flipped[flipped.length - 20] ^= 1
  throwsCode(() => openSeal(flipped, aad, VERIFIER_A), 'seal')
  throwsCode(() => seal(plaintext, [VERIFIER_KEYS[0], VERIFIER_KEYS[0]], aad), 'seal')
  assert.notDeepEqual(seal(plaintext, VERIFIER_KEYS, aad), sealed, 'fresh randomness per seal')
  throwsCode(() => x25519(VERIFIER_A, new Uint8Array(32)), 'key')
  assert.deepEqual(x25519(VERIFIER_A, x25519PublicKey(VERIFIER_B)), x25519(VERIFIER_B, x25519PublicKey(VERIFIER_A)))
})

test('row: built by the client, opened by a verifier, bound to its partner and metadata', () => {
  const p = partner('acme')
  const act = { label: 'a', op: operator(0), height: 100 }
  const { row, r, receipt } = rowFor(p, act, 0)
  assert.doesNotThrow(() => parseRow(row))
  assert.equal(row.bucket, '25000000', 'R10 of 0.3 RUNE')
  assert.ok(!JSON.stringify(row).includes(receipt.action_ref), 'the row does not show action_ref')
  assert.ok(!JSON.stringify(row).includes(toHex(r)), 'the row does not show r')
  const opening = openRow(DEPLOYMENT, fromHex32(p.id), row, VERIFIER_A)
  assert.equal(opening.r, toHex(r))
  assert.equal(opening.receipt.signature, receipt.signature)
  throwsCode(() => openRow(DEPLOYMENT, fromHex32(partner('other').id), row, VERIFIER_A), 'seal')
  throwsCode(() => openRow(DEPLOYMENT, fromHex32(p.id), { ...row, bucket: '1' }, VERIFIER_A), 'seal')
  throwsCode(() => openRow(DEPLOYMENT, fromHex32(p.id), { ...row, period: 1 }, VERIFIER_A), 'seal')
  throwsCode(() => buildRow(DEPLOYMENT, { partnerId: fromHex32(partner('other').id), period: 0, receipt, r, verifierKeys: VERIFIER_KEYS }), 'tag')
})

test('Merkle: every index of every size up to 17 verifies, and nothing else does', () => {
  assert.deepEqual(merkleRoot([]), EMPTY_ROOT)
  for (let size = 1; size <= 17; size++) {
    const leaves = sortLeaves(Array.from({ length: size }, (_, index) => h(`leaf-${size}-${index}`)))
    const root = merkleRoot(leaves)
    for (let index = 0; index < size; index++) {
      const path = merklePath(leaves, index)
      assert.ok(verifyMerklePath(leaves[index], index, size, path, root), `size ${size} index ${index}`)
      // The count is committed by the signed verifier part, not by the path: only a different path shape fails here.
      if ((index ^ 1) < size) assert.equal(verifyMerklePath(leaves[index], index ^ 1, size, path, root), false, 'the index is bound')
      assert.equal(verifyMerklePath(leaves[index], index, index, path, root), false, 'an index outside the count fails')
      if (size > 1) assert.equal(verifyMerklePath(leaves[(index + 1) % size], index, size, path, root), false)
      if (path.length > 0) assert.equal(verifyMerklePath(leaves[index], index, size, path.slice(1), root), false)
    }
  }
  const leaves = sortLeaves([h('a'), h('b')])
  assert.throws(() => merkleRoot([leaves[1], leaves[0]]), 'unsorted leaves are refused')
  assert.throws(() => merkleRoot([leaves[0], leaves[0]]), 'duplicate leaves are refused')
  assert.equal(sortLeaves([leaves[0], leaves[0], leaves[1]]).length, 2)
})

test('sample size and indexes', () => {
  const params = { min: 20, rate_bps: 200, max: 400 }
  assert.equal(sampleSize(0, params), 0)
  assert.equal(sampleSize(5, params), 5)
  assert.equal(sampleSize(1_000, params), 20)
  assert.equal(sampleSize(1_001, params), 21)
  assert.equal(sampleSize(1_000_000, params), 400)
  const seed = h('seed')
  const indexes = sampleIndexes(seed, h('p'), h('root'), 1_000, 20)
  assert.equal(indexes.length, 20)
  assert.equal(new Set(indexes).size, 20)
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b))
  assert.deepEqual(sampleIndexes(seed, h('p'), h('root'), 1_000, 20), indexes, 'deterministic')
  assert.notDeepEqual(sampleIndexes(h('seed2'), h('p'), h('root'), 1_000, 20), indexes)
  assert.deepEqual(sampleIndexes(seed, h('p'), h('root'), 7, 7), [0, 1, 2, 3, 4, 5, 6])
})

test('JCS, bech32, keys and periods', () => {
  assert.equal(jcs({ b: 1, a: [true, null, 'x'], c: undefined }), '{"a":[true,null,"x"],"b":1}')
  assert.throws(() => parseCanonicalJson('{"b":1,"a":2}'))
  assert.deepEqual(parseCanonicalJson('{"a":2}\n'), { a: 2 })
  const address = addr('x')
  assert.ok(isChainAddress(address, 'thor'))
  assert.equal(isChainAddress(address, 'maya'), false)
  assert.equal(isChainAddress(address.slice(0, -1) + (address.endsWith('q') ? 'p' : 'q')), false, 'checksum')
  assert.deepEqual(bech32Decode(bech32Encode('thor', h('y')))!.data, h('y'))
  const seed = h('ed')
  const signature = ed25519Sign(seed, utf8('m'))
  assert.ok(ed25519Verify(ed25519PublicKey(seed), utf8('m'), signature))
  assert.equal(ed25519Verify(ed25519PublicKey(seed), utf8('n'), signature), false)
  assert.equal(ed25519Verify(new Uint8Array(32), utf8('m'), signature), false)
  const periods = { genesis_height: 100, blocks: 1_000 }
  assert.equal(periodOf(99, periods), -1)
  assert.equal(periodOf(100, periods), 0)
  assert.equal(periodOf(1_099, periods), 0)
  assert.equal(periodOf(1_100, periods), 1)
  assert.deepEqual(periodRange(1, periods), { from: 1_100, end: 2_100 })
  assert.equal(seedHeight(0, periods), 1_100 + 28_900)
  void sha256
  void fromBase64
})
