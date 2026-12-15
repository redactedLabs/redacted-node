import assert = require('node:assert/strict')
import test = require('node:test')

import { fromHex, toHex } from './bytes'
import { deploymentId, kdf, sha256 } from './hash'
import {
  signHedged, SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhKeygenFromSeeds, slhKeyPairFromSecret, slhSignDeterministic, slhSignWithRandomness,
  slhVerify,
} from './slhdsa'
import { loadVector } from '../testing/vectors'

const attestation = loadVector('attestation.json')
const signatures = loadVector('signatures.json')
const keys = loadVector('keys.json')
const accounts = loadVector('accounts.json')

test('SLH-DSA parameter sets: sizes of FIPS 205 table 2', () => {
  assert.equal(SLH_DSA_SHA2_128S.sigBytes, 7_856)
  assert.equal(SLH_DSA_SHA2_128S.pkBytes, 32)
  assert.equal(SLH_DSA_SHA2_128S.len, 35)
  assert.equal(SLH_DSA_SHA2_192S.sigBytes, 16_224)
  assert.equal(SLH_DSA_SHA2_192S.pkBytes, 48)
  assert.equal(SLH_DSA_SHA2_192S.len, 51)
})

test('attestation.json: the deterministic SLH-DSA-SHA2-128s signature of the root reproduces byte for byte', () => {
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, fromHex(attestation.attest_key.sk_seed + attestation.attest_key.sk_prf + attestation.attest_key.pk_seed))
  assert.equal(toHex(keypair.publicKey), attestation.attest_key.attest_vk)
  const signature = slhSignDeterministic(SLH_DSA_SHA2_128S, fromHex(attestation.signed_digest), keypair.secretKey)
  assert.equal(signature.length, attestation.signature_bytes)
  assert.equal(toHex(signature), attestation.signature)
  assert.equal(toHex(sha256(signature)), attestation.signature_sha256)
  assert.ok(slhVerify(SLH_DSA_SHA2_128S, fromHex(attestation.signed_digest), signature, keypair.publicKey))
  // The published signature verifies on its own, and any change of message, signature or key fails.
  assert.ok(slhVerify(SLH_DSA_SHA2_128S, fromHex(attestation.signed_digest), fromHex(attestation.signature), fromHex(attestation.attest_key.attest_vk)))
  const flipped = (bytes: Uint8Array, at: number) => { const out = Uint8Array.from(bytes); out[at] ^= 0x01; return out }
  for (const at of [0, 15, 16, 2_000, 7_855]) assert.equal(slhVerify(SLH_DSA_SHA2_128S, fromHex(attestation.signed_digest), flipped(signature, at), keypair.publicKey), false, `byte ${at}`)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, flipped(fromHex(attestation.signed_digest), 31), signature, keypair.publicKey), false)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, fromHex(attestation.signed_digest), signature, flipped(keypair.publicKey, 20)), false)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, fromHex(attestation.signed_digest), signature.subarray(1), keypair.publicKey), false)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, fromHex(attestation.signed_digest), signature, keypair.publicKey.subarray(1)), false)
})

test('signatures.json: the veto key and the account full key reproduce the deterministic signatures (by hash)', () => {
  const veto = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, fromHex(keys.veto_key.sk_seed + keys.veto_key.sk_prf + keys.veto_key.pk_seed))
  assert.equal(toHex(sha256(slhSignDeterministic(SLH_DSA_SHA2_128S, fromHex(signatures.veto_cancel.digest), veto.secretKey))),
    signatures.veto_cancel.signature_sha256)
  const full = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, fromHex(accounts.full_key.sk_seed + accounts.full_key.sk_prf + accounts.full_key.pk_seed))
  assert.equal(toHex(sha256(slhSignDeterministic(SLH_DSA_SHA2_128S, fromHex(signatures.account_call.digest), full.secretKey))),
    signatures.account_call.signature_sha256)
})

test('signatures.json: SLH-DSA-SHA2-192s from hops/v1/kdf/node-operator reproduces the timelock co-signature (by hash)', () => {
  const dep = deploymentId(keys.chain_id, keys.proxy)
  const operator = slhKeygenFromSeeds(SLH_DSA_SHA2_192S, kdf(fromHex(attestation.attest_key.ikm), 'hops/v1/kdf/node-operator', 72, dep))
  assert.equal(toHex(operator.publicKey), signatures.gov_cosign.vk)
  const signature = slhSignDeterministic(SLH_DSA_SHA2_192S, fromHex(signatures.gov_cosign.digest), operator.secretKey)
  assert.equal(signature.length, signatures.gov_cosign.signature_bytes)
  assert.equal(toHex(sha256(signature)), signatures.gov_cosign.signature_sha256)
  assert.ok(slhVerify(SLH_DSA_SHA2_192S, fromHex(signatures.gov_cosign.digest), signature, operator.publicKey))
  const tampered = Uint8Array.from(signature)
  tampered[9_000] ^= 0x80
  assert.equal(slhVerify(SLH_DSA_SHA2_192S, fromHex(signatures.gov_cosign.digest), tampered, operator.publicKey), false)
})

test('hedged signing: fresh randomness, a different valid signature each time, self-verified; only 32-byte digests', () => {
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, fromHex(attestation.attest_key.sk_seed + attestation.attest_key.sk_prf + attestation.attest_key.pk_seed))
  const digest = fromHex(attestation.signed_digest)
  const first = signHedged(keypair, digest)
  const second = signHedged(keypair, digest)
  assert.notEqual(toHex(first), toHex(second))
  assert.notEqual(toHex(first), attestation.signature)
  assert.ok(slhVerify(SLH_DSA_SHA2_128S, digest, first, keypair.publicKey))
  assert.ok(slhVerify(SLH_DSA_SHA2_128S, digest, second, keypair.publicKey))
  // opt_rand = PK.seed is the deterministic signature.
  assert.equal(toHex(slhSignWithRandomness(SLH_DSA_SHA2_128S, digest, keypair.secretKey, keypair.publicKey.subarray(0, 16))), attestation.signature)
  assert.throws(() => signHedged(keypair, new Uint8Array(31)), /32-byte digests/)
  // A faulty signer never releases what does not verify: a broken key pair (the wrong public key) refuses.
  const broken = { ...keypair, publicKey: Uint8Array.from(keypair.publicKey).fill(7, 16) }
  assert.throws(() => signHedged(broken, digest), /failed its own verification/)
  assert.equal(toHex(slhKeyPairFromSecret(SLH_DSA_SHA2_128S, keypair.secretKey).publicKey), toHex(keypair.publicKey))
})
