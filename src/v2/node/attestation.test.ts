import assert = require('node:assert/strict')
import test = require('node:test')
import { createHash, generateKeyPairSync, verify as opensslVerify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fromBase64, toBase64, toHex } from '@cosmjs/encoding'

import {
  assertPublishedOwnFundsVectors, ATTESTATION_DOMAIN, assertPublishedAttestationVector, attestationDigest, attestationPreimage, attestationPublicKey,
  isCanonicalCoinList, isCanonicalCommitment, OWN_FUNDS_DOMAIN, ownFundsDigest, ownFundsPreimage, parseAttestationPrivateKey,
  parseAttestationPublicKey, PUBLISHED_ATTESTATION_VECTOR, PUBLISHED_OWN_FUNDS_NEGATIVE_DIGESTS, PUBLISHED_OWN_FUNDS_VECTOR,
  PUBLISHED_TWO_COIN_OWN_FUNDS_DIGEST, signAttestationDigest, signDepositAttestation, signOwnFundsAttestation, verifyAttestationSignature,
} from './attestation'
import { contractSchemaErrors } from '../testing/jsonSchema'
import { OWN_FUNDS_FORMS, ownFundsFormDigest } from '../testing/ownFundsForms'

const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

/** A key made by OpenSSL, so signing and verification are checked independently. */
const opensslKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' })
  const d = privateKey.export({ format: 'jwk' }).d!
  return { hex: Buffer.from(d, 'base64url').toString('hex').padStart(64, '0'), publicKey }
}

test('the encoder reproduces the published vector byte for byte', () => {
  const vector = PUBLISHED_ATTESTATION_VECTOR
  assert.equal(toHex(attestationPreimage(vector)), vector.preimageHex)
  assert.equal(toHex(attestationDigest(vector)), '38543a636d0d876790cdcc3815d6f6419fe7ea9c95a0313815bf4e1487dda635')
  assert.equal(createHash('sha256').update(Buffer.from(vector.preimageHex, 'hex')).digest('hex'), vector.digestHex)
  assert.doesNotThrow(assertPublishedAttestationVector)
  assert.equal(ATTESTATION_DOMAIN, 'redacted-deposit-attestation-v1')
})

test('k-network degraded attestations: same fields under the degraded domain, the published degraded vector', async () => {
  const vector = PUBLISHED_ATTESTATION_VECTOR
  assert.equal(toHex(attestationDigest({ ...vector, degraded: true })), '1dae33efb577e34196faba6336cd3e2488e45be649d40cd19fd4749e29673d3e')
  assert.equal(toHex(attestationDigest({ ...vector, degraded: false })), vector.digestHex)
  const key = parseAttestationPrivateKey('0'.repeat(63) + '7')
  const plain = await signDepositAttestation(vector, key)
  const degraded = await signDepositAttestation({ ...vector, degraded: true }, key)
  assert.deepEqual(Object.keys(plain), ['node', 'expiry_height', 'signature'], 'the flag is omitted when false')
  assert.deepEqual(Object.keys(degraded), ['node', 'expiry_height', 'signature', 'degraded'])
  assert.equal(degraded.degraded, true)
  const publicKey = await attestationPublicKey(key)
  assert(await verifyAttestationSignature(attestationDigest({ ...vector, degraded: true }), fromBase64(degraded.signature), publicKey))
  assert.equal(await verifyAttestationSignature(attestationDigest(vector), fromBase64(degraded.signature), publicKey), false)
})

test('every signed field changes the digest', () => {
  const vector = PUBLISHED_ATTESTATION_VECTOR
  const base = toHex(attestationDigest(vector))
  for (const changed of [
    { ...vector, chainId: 'thorchain-2' }, { ...vector, proxyContract: 'thor1proxz' },
    { ...vector, node: 'thor1nodf' }, { ...vector, depositor: 'thor1depositos' },
    { ...vector, amount: { denom: 'tcy', amount: '100000000' } }, { ...vector, amount: { denom: 'rune', amount: '100000001' } },
    { ...vector, commitment: '0'.repeat(63) + '2' }, { ...vector, expiryHeight: 27_990_001 },
  ]) assert.notEqual(toHex(attestationDigest(changed)), base)
})

test('commitments and amounts must be what the contract can parse', () => {
  const vector = PUBLISHED_ATTESTATION_VECTOR
  const modulus = '30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001'
  assert(isCanonicalCommitment('30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000'))
  for (const commitment of [modulus, 'f'.repeat(64), 'A'.repeat(64), '1', '0'.repeat(63), `0x${'0'.repeat(62)}`, 1]) {
    assert.equal(isCanonicalCommitment(commitment), false)
    assert.throws(() => attestationPreimage({ ...vector, commitment: commitment as string }), /commitment/)
  }
  for (const amount of ['-1', '01', '1.5', '', ((1n << 128n)).toString(), '1e3']) {
    assert.throws(() => attestationPreimage({ ...vector, amount: { denom: 'rune', amount } }), /amount/)
  }
  assert.doesNotThrow(() => attestationPreimage({ ...vector, amount: { denom: 'rune', amount: ((1n << 128n) - 1n).toString() } }))
  for (const expiryHeight of [-1, 1.5, Number.NaN, 2 ** 53]) {
    assert.throws(() => attestationPreimage({ ...vector, expiryHeight }), /expiry/)
  }
  assert.throws(() => attestationPreimage({ ...vector, depositor: '' }), /depositor/)
})

test('signatures are compact low-S, deterministic and verify with OpenSSL over the same digest', async () => {
  for (let round = 0; round < 12; round++) {
    const key = opensslKey()
    const privateKey = parseAttestationPrivateKey(key.hex)
    const fields = { ...PUBLISHED_ATTESTATION_VECTOR, expiryHeight: 28_000_000 + round }
    const digest = attestationDigest(fields)
    const signature = await signAttestationDigest(digest, privateKey)
    assert.equal(signature.length, 64)
    assert(BigInt(`0x${toHex(signature.slice(32))}`) <= ORDER / 2n, 'low-S')
    assert.deepEqual(await signAttestationDigest(digest, privateKey), signature)
    // OpenSSL hashes the preimage itself: the same SHA-256 digest is signed.
    assert(opensslVerify('sha256', attestationPreimage(fields), { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, signature))
    const publicKey = await attestationPublicKey(privateKey)
    assert.equal(publicKey.length, 33)
    const jwk = key.publicKey.export({ format: 'jwk' })
    const x = Buffer.from(jwk.x!, 'base64url').toString('hex').padStart(64, '0')
    assert.equal(toHex(publicKey.slice(1)), x)
    assert(await verifyAttestationSignature(digest, signature, publicKey))
    // The chain accepts high-S too; the node never emits it.
    const s = BigInt(`0x${toHex(signature.slice(32))}`)
    const high = new Uint8Array(64)
    high.set(signature.slice(0, 32))
    high.set(Buffer.from((ORDER - s).toString(16).padStart(64, '0'), 'hex'), 32)
    assert(await verifyAttestationSignature(digest, high, publicKey))
    const other = await attestationPublicKey(parseAttestationPrivateKey(opensslKey().hex))
    assert.equal(await verifyAttestationSignature(digest, signature, other), false)
  }
})

test('the deposit attestation object has exactly the contract fields', async () => {
  const privateKey = parseAttestationPrivateKey('0'.repeat(63) + '7')
  const fields = { ...PUBLISHED_ATTESTATION_VECTOR }
  const attestation = await signDepositAttestation(fields, privateKey)
  assert.deepEqual(Object.keys(attestation), ['node', 'expiry_height', 'signature'])
  assert.equal(attestation.node, 'thor1node')
  assert.equal(attestation.expiry_height, 27_990_000)
  assert.equal(fromBase64(attestation.signature).length, 64)
  assert(await verifyAttestationSignature(attestationDigest(fields), fromBase64(attestation.signature),
    await attestationPublicKey(privateKey)))
})

test('keys are strict: private scalars in range, registered keys 33 bytes with an 02/03 prefix', async () => {
  for (const invalid of [undefined, '', '0'.repeat(64), 'F'.repeat(64), ORDER.toString(16), '0'.repeat(63), `0x${'1'.repeat(62)}`]) {
    assert.throws(() => parseAttestationPrivateKey(invalid), /attestation key/)
  }
  const publicKey = await attestationPublicKey(parseAttestationPrivateKey('0'.repeat(63) + '1'))
  assert.deepEqual(parseAttestationPublicKey(toBase64(publicKey)), publicKey)
  for (const invalid of [toBase64(publicKey).slice(0, -1), toBase64(new Uint8Array(33).fill(4)),
    toBase64(new Uint8Array(65).fill(4)), toBase64(publicKey.slice(0, 32)), 42, null]) {
    assert.throws(() => parseAttestationPublicKey(invalid), /public key/)
  }
})

test('a signed attestation is exactly the attestation of the contract deposit message', async () => {
  const schema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-launch-proxy-schema.json'), 'utf8'))
  const attestation = await signDepositAttestation(PUBLISHED_ATTESTATION_VECTOR, parseAttestationPrivateKey('0'.repeat(63) + '7'))
  const deposit = { deposit: { commitment: '0'.repeat(63) + '1', encrypted_note: 'AAAA', proof: '1'.repeat(512), attestation } }
  assert.deepEqual(contractSchemaErrors(schema, 'execute', deposit), [])
  assert.notDeepEqual(contractSchemaErrors(schema, 'execute', { deposit: { ...deposit.deposit, attestation: { ...attestation, extra: 1 } } }), [])
})

// --- own-funds attestations (D12, own_funds.rs; v3 since D12c) --------------------------------------

const V3_DOMAIN = 'redacted-own-funds-return-v3'

test('own-funds (D12c): the encoder reproduces both published v3 vectors byte for byte', () => {
  const vector = PUBLISHED_OWN_FUNDS_VECTOR
  assert.equal(OWN_FUNDS_DOMAIN, V3_DOMAIN)
  // chain thorchain-1, proxy thor1proxy, node thor1node, sub-wallet thor1subwallet, [500000000 rune], commitment 1,
  // control nullifier 2, root 3, expiry 27990000.
  assert.deepEqual([vector.chainId, vector.proxyContract, vector.node, vector.subwallet, vector.coins, vector.reserveCommitment,
    vector.controlNullifier, vector.root, vector.expiryHeight],
  ['thorchain-1', 'thor1proxy', 'thor1node', 'thor1subwallet', [{ denom: 'rune', amount: '500000000' }], '0'.repeat(63) + '1',
    '0'.repeat(63) + '2', '0'.repeat(63) + '3', 27_990_000])
  assert.equal(toHex(ownFundsPreimage(vector)), vector.preimageHex)
  assert.equal(ownFundsPreimage(vector).length, 224, 'the contract documents a 224-byte preimage')
  assert.equal(toHex(ownFundsDigest(vector)), '1a3b57ed724bd1e2bfaa9843aa2ebe560c9abb4ef2f59f18c99dfe9ef118a555')
  // OpenSSL's SHA-256 of the contract's published preimage is the same digest.
  assert.equal(createHash('sha256').update(Buffer.from(vector.preimageHex, 'hex')).digest('hex'), vector.digestHex)
  // Two coins in canonical order (the contract's second vector, 251 bytes).
  const twoCoins = { ...vector, coins: [{ denom: 'btc-btc', amount: '7' }, { denom: 'rune', amount: '500000000' }] }
  assert.equal(ownFundsPreimage(twoCoins).length, 251)
  assert.equal(toHex(ownFundsDigest(twoCoins)), '4045cba74cac1e369cb2567134a85e08ba9bb6b272c9bfd8b2fa562a82bfbd40')
  assert.equal(PUBLISHED_TWO_COIN_OWN_FUNDS_DIGEST, '4045cba74cac1e369cb2567134a85e08ba9bb6b272c9bfd8b2fa562a82bfbd40')
  assert.doesNotThrow(assertPublishedOwnFundsVectors)
  // An independent encoding (testing/ownFundsForms.ts: Buffer arithmetic and OpenSSL, none of this encoder) gives both.
  assert.equal(ownFundsFormDigest(vector, 'v3'), vector.digestHex)
  assert.equal(ownFundsFormDigest(twoCoins, 'v3'), PUBLISHED_TWO_COIN_OWN_FUNDS_DIGEST)
  // Its own domain: a deposit attestation over the same values is another digest.
  assert.notEqual(toHex(attestationDigest({ chainId: vector.chainId, proxyContract: vector.proxyContract, node: vector.node,
    depositor: vector.subwallet, amount: vector.coins[0], commitment: vector.reserveCommitment, expiryHeight: vector.expiryHeight })), vector.digestHex)
})

test('own-funds (D12c): the published negative vectors: an independent encoder makes each, and this encoder gives none of them', () => {
  const vector = PUBLISHED_OWN_FUNDS_VECTOR
  const negatives = PUBLISHED_OWN_FUNDS_NEGATIVE_DIGESTS
  // The four the launch brief names, and the two more of docs/relayer-nodes.md; every one is a distinct digest.
  assert.deepEqual(negatives, {
    v2: 'e6f81ea095603ce26a89e72e8f01d04eb20df3e74a98a8809f25c2c1a05ae793',
    v1: '5df0fa91bd094851ab1c5994a62d42ddb87eb516ee49f30d7dcdfb3e77f583cd',
    v3_without_root: '4d9eede4011c7c6e6e6f14d42c68c34aca846ff864d4ebbb5c0f80e8c8d49502',
    v3_without_nullifier: '72a9301df8b2d59df98b153669c9e84a2f459549988d42bcd9a71a368e640075',
    v2_with_root: '120752ef4e1c485b33b558357fe648d16ee057eb0238b00bf75c21b8ef91bf27',
    root_before_nullifier: 'cc353c428140f3ad11411de41dbadd3931aa4f9c4b43140f8804834fcd618cb5',
  })
  assert.equal(new Set(Object.values(negatives)).size, 6)
  // What an earlier or half-way encoder produces for the vector's own fields: the independent encoder makes each published digest.
  assert.deepEqual(OWN_FUNDS_FORMS.filter(form => form !== 'v3').sort(), Object.keys(negatives).sort(), 'the forms are the published negative vectors')
  for (const [name, expected] of Object.entries(negatives)) {
    assert.equal(ownFundsFormDigest(vector, name as never), expected, name)
    assert.notEqual(expected, toHex(ownFundsDigest(vector)), `${name} is not the v3 digest`)
  }
  // The two-coin forms of the D12b and D12 builds (the docs abbreviate them `78bae220…b7a4` and `59dce11e…4881`).
  const twoCoins = { ...vector, coins: [{ denom: 'btc-btc', amount: '7' }, ...vector.coins] }
  assert.match(ownFundsFormDigest(twoCoins, 'v2'), /^78bae220.*b7a4$/)
  assert.match(ownFundsFormDigest(twoCoins, 'v1'), /^59dce11e.*4881$/)
  // This encoder gives none of them, for one coin or two, whichever way its fields are read.
  const produced = new Set([
    toHex(ownFundsDigest(vector)), toHex(ownFundsDigest({ ...vector, coins: [{ denom: 'btc-btc', amount: '7' }, ...vector.coins] })),
  ])
  for (const digest of Object.values(negatives)) assert(!produced.has(digest), digest)
  // The value-level half-way form of the fields: the root where the nullifier goes and the nullifier where the root goes.
  assert.equal(toHex(ownFundsDigest({ ...vector, controlNullifier: vector.root, root: vector.controlNullifier })), negatives.root_before_nullifier)
  assert.doesNotThrow(assertPublishedOwnFundsVectors)
})

test('own-funds (D12c): every signed field changes the digest, the control nullifier and the root among them, and so does swapping the two', () => {
  const vector = PUBLISHED_OWN_FUNDS_VECTOR
  const base = toHex(ownFundsDigest(vector))
  const changes = [
    { ...vector, chainId: 'thorchain-2' }, { ...vector, proxyContract: 'thor1other' }, { ...vector, node: 'thor1other' },
    { ...vector, subwallet: 'thor1other' }, { ...vector, coins: [{ denom: 'rune', amount: '500000001' }] },
    { ...vector, coins: [{ denom: 'tcy', amount: '500000000' }] }, { ...vector, reserveCommitment: '0'.repeat(63) + '4' },
    { ...vector, controlNullifier: '0'.repeat(63) + '4' }, { ...vector, root: '0'.repeat(63) + '4' },
    { ...vector, controlNullifier: vector.root, root: vector.controlNullifier },
    { ...vector, expiryHeight: 27_990_001 }, { ...vector, coins: [{ denom: 'btc-btc', amount: '7' }, ...vector.coins] },
  ]
  for (const changed of changes) assert.notEqual(toHex(ownFundsDigest(changed)), base, JSON.stringify(changed))
  assert.equal(new Set(changes.map(changed => toHex(ownFundsDigest(changed)))).size, changes.length, 'every change gives its own digest')
})

test('own-funds (D12c): only the contract\'s canonical coin list encodes: sorted by bytes, unique, non-zero, not empty', () => {
  const vector = PUBLISHED_OWN_FUNDS_VECTOR
  const btc = { denom: 'btc-btc', amount: '7' }
  const rune = { denom: 'rune', amount: '500000000' }
  assert(isCanonicalCoinList([btc, rune]))
  for (const coins of [[rune, btc], [rune, rune], [{ denom: 'rune', amount: '0' }], [], [{ denom: '', amount: '1' }],
    [{ denom: 'rune', amount: '01' }], [{ denom: 'rune', amount: (1n << 128n).toString() }], [{ denom: 'rune' }], 'rune', [null]]) {
    assert.equal(isCanonicalCoinList(coins), false, JSON.stringify(coins))
    assert.throws(() => ownFundsPreimage({ ...vector, coins: coins as never }), /coins/, JSON.stringify(coins))
  }
  // Byte order, as the contract compares denominations: upper case sorts before lower case.
  assert(isCanonicalCoinList([{ denom: 'ZZZ', amount: '1' }, { denom: 'aaa', amount: '1' }]))
  assert.equal(isCanonicalCoinList([{ denom: 'aaa', amount: '1' }, { denom: 'ZZZ', amount: '1' }]), false)
  assert.throws(() => ownFundsPreimage({ ...vector, reserveCommitment: 'F'.repeat(64) }), /commitment/)
  assert.throws(() => ownFundsPreimage({ ...vector, expiryHeight: -1 }), /expiry/)
  assert.throws(() => ownFundsPreimage({ ...vector, subwallet: '' }), /subwallet/)
  // The control nullifier and the root are canonical field elements like the commitment: 64 lowercase hex below the modulus.
  const modulus = '30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001'
  for (const bad of ['F'.repeat(64), 'A'.repeat(64), modulus, '1'.repeat(63), `0x${'1'.repeat(62)}`, '', '0'.repeat(65)]) {
    assert.throws(() => ownFundsPreimage({ ...vector, controlNullifier: bad }), /control nullifier/, `nullifier ${bad}`)
    assert.throws(() => ownFundsPreimage({ ...vector, root: bad }), /root/, `root ${bad}`)
  }
  assert.throws(() => ownFundsPreimage({ ...vector, controlNullifier: undefined as never }), /control nullifier/, 'the v2 form has none')
  assert.throws(() => ownFundsPreimage({ ...vector, root: undefined as never }), /root/, 'the v2 form has no root')
  assert.doesNotThrow(() => ownFundsPreimage({ ...vector, root: '30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000' }), 'the largest field element')
})

test('own-funds (D12c): the signed object is exactly a shield\'s own_funds: low-S, verifiable with the registered key', async () => {
  for (let round = 0; round < 8; round++) {
    const key = opensslKey()
    const privateKey = parseAttestationPrivateKey(key.hex)
    const fields = { ...PUBLISHED_OWN_FUNDS_VECTOR, expiryHeight: 28_000_000 + round }
    const attestation = await signOwnFundsAttestation(fields, privateKey)
    assert.deepEqual(Object.keys(attestation), ['node', 'expiry_height', 'signature'])
    assert.deepEqual([attestation.node, attestation.expiry_height], ['thor1node', 28_000_000 + round])
    const signature = fromBase64(attestation.signature)
    assert.equal(signature.length, 64)
    assert(BigInt(`0x${toHex(signature.slice(32))}`) <= ORDER / 2n, 'low-S: the contract refuses the high-S twin here')
    assert(opensslVerify('sha256', ownFundsPreimage(fields), { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, signature))
    assert(await verifyAttestationSignature(ownFundsDigest(fields), signature, await attestationPublicKey(privateKey)))
    assert.equal(await verifyAttestationSignature(attestationDigest({ ...PUBLISHED_ATTESTATION_VECTOR, expiryHeight: fields.expiryHeight }),
      signature, await attestationPublicKey(privateKey)), false)
  }
  const schema = JSON.parse(readFileSync(join(__dirname, '../fixtures/k-network-d16-proxy-schema.json'), 'utf8'))
  const own = await signOwnFundsAttestation(PUBLISHED_OWN_FUNDS_VECTOR, parseAttestationPrivateKey('0'.repeat(63) + '7'))
  // The shield's own `nullifier` and `root` are the attestation's control nullifier and root.
  const body = {
    root: PUBLISHED_OWN_FUNDS_VECTOR.root, nullifier: PUBLISHED_OWN_FUNDS_VECTOR.controlNullifier, output_commitment: '0'.repeat(63) + '3', encrypted_output: 'AAAA',
    subwallet: 'thor1subwallet', amount: { denom: 'rune', amount: '500000000' }, reserve_commitment: '0'.repeat(63) + '1',
    encrypted_reserve_note: 'AAAA', reserve_deposit_proof: '1'.repeat(512), expiry_height: 28_000_000, control_proof: '1'.repeat(512),
  }
  assert.deepEqual(contractSchemaErrors(schema, 'execute', { shield_from_subwallet: { ...body, own_funds: own } }), [])
  assert.deepEqual(contractSchemaErrors(schema, 'execute', { shield_from_subwallet: body }), [], 'optional: a return without it waits')
  assert.notDeepEqual(contractSchemaErrors(schema, 'execute', { shield_from_subwallet: { ...body, own_funds: { ...own, extra: 1 } } }), [])
})
