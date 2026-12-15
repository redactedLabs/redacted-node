import assert = require('node:assert/strict')
import test = require('node:test')
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fromBase64, fromHex, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, slhKeygenFromSeeds, slhVerify } from '../primitives/slhdsa'
import { attestRootDigest } from '../protocol/attestation'
import { deploymentOf } from '../protocol/deployment'
import { challengeDigest, driveKeyDigest, heartbeatDigest } from '../protocol/signed'
import { loadVector } from '../testing/vectors'
import { KeyFileError, keyFileReadersOk, loadKeyPair, readKeyFile } from './keyFile'
import { createLocalSigner, createSigningCore } from './localSigner'
import { createSignPolicy, digestOf, parseSignRequest, SignRefusedError } from './requests'
import { SignerUnavailableError, startSignerProcess } from './signerClient'

const attestation = loadVector('attestation.json')
const keys = loadVector('keys.json')
const deployment = deploymentOf(keys.chain_id, keys.proxy)
const node = attestation.node
const seedsHex = attestation.attest_key.sk_seed + attestation.attest_key.sk_prf + attestation.attest_key.pk_seed

const tempKeyFile = (content: string, mode = 0o600) => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-signer-'))
  const path = join(dir, 'hops-attest.key')
  writeFileSync(path, content)
  chmodSync(path, mode)
  return { dir, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('sign requests are typed and strict: unknown types, extra fields and bad values are refused', () => {
  assert.deepEqual(parseSignRequest({ type: 'heartbeat', signedHeight: 5 }), { type: 'heartbeat', signedHeight: 5 })
  for (const bad of [
    { type: 'digest', digest: '00'.repeat(32) }, { type: 'heartbeat', signedHeight: 0 }, { type: 'heartbeat', signedHeight: 5, extra: 1 },
    { type: 'attest_root', issueHeight: 1, count: 0, root: '00'.repeat(32) }, { type: 'attest_root', issueHeight: 1, count: 65_537, root: '00'.repeat(32) },
    { type: 'attest_root', issueHeight: 1, count: 1, root: 'AA'.repeat(32) }, { type: 'reject', pendingId: 1, reason: 'x'.repeat(257), signedHeight: 1 },
    { type: 'challenge', itemId: -1, signedHeight: 1 }, null, 'heartbeat',
    { type: 'drive_key', driveKey: 'ab'.repeat(31), signedHeight: 5 }, { type: 'drive_key', driveKey: 'AB'.repeat(32), signedHeight: 5 }, { type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 0 },
    { type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 5, digest: '00'.repeat(32) }, { type: 'drive_key', signedHeight: 5 },
  ]) assert.throws(() => parseSignRequest(bad), SignRefusedError, JSON.stringify(bad))
  // The node's own statement of its drive key (Stage B): its own tag, the deployment, the operator, the key and the height. Written out here
  // byte for byte, as a client builds it: SHA-256(str(tag) ‖ b32(deployment_id) ‖ str(chain_id) ‖ str(proxy) ‖ str(node) ‖ b32(drive_key) ‖ u64(height)).
  assert.deepEqual(parseSignRequest({ type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 5 }), { type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 5 })
  const str = (text: string) => { const bytes = Buffer.from(text, 'utf8'); const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length); return Buffer.concat([length, bytes]) }
  const height = Buffer.alloc(8)
  height.writeBigUInt64BE(1_000_000n)
  const byHand = createHash('sha256').update(Buffer.concat([str('hops/v1/sig/node-drive-key'), Buffer.from(deployment.deploymentId), str(deployment.chainId), str(deployment.proxy), str(node),
    Buffer.alloc(32, 0xab), height])).digest('hex')
  assert.equal(toHex(digestOf(deployment, node, { type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 1_000_000 })), byHand)
  assert.equal(toHex(driveKeyDigest(deployment, node, Buffer.alloc(32, 0xab), 1_000_000)), byHand)
  assert.notEqual(toHex(digestOf(deployment, node, { type: 'heartbeat', signedHeight: 1_000_000 })), byHand, 'no other type\'s digest')
  // The digest is the signer's own: built from the typed fields and its deployment and operator.
  assert.equal(toHex(digestOf(deployment, node, { type: 'heartbeat', signedHeight: 1_000_000 })), loadVector('signatures.json').node_heartbeat.digest)
  assert.equal(toHex(digestOf(deployment, node, { type: 'attest_root', issueHeight: attestation.issue_height, count: 3, root: attestation.root })),
    attestation.signed_digest)
})

test('the signer policy: four roots per issue height, none too old; rising heartbeat and Alarm heights; one vote and one challenge per subject; five challenges a day', () => {
  const policy = createSignPolicy()
  const root = { type: 'attest_root' as const, count: 1, root: '11'.repeat(32) }
  for (let index = 0; index < 4; index++) policy.admit({ ...root, issueHeight: 1_000 })
  assert.throws(() => policy.admit({ ...root, issueHeight: 1_000 }), /too_many_roots/)
  policy.admit({ ...root, issueHeight: 1_601 })
  assert.throws(() => policy.admit({ ...root, issueHeight: 1_000 }), /root_too_old/)
  policy.admit({ type: 'heartbeat', signedHeight: 10 })
  assert.throws(() => policy.admit({ type: 'heartbeat', signedHeight: 10 }), /height_not_rising/)
  policy.admit({ type: 'alarm', on: true, signedHeight: 10 })
  assert.throws(() => policy.admit({ type: 'alarm', on: false, signedHeight: 9 }), /height_not_rising/)
  // A drive key: the same height again is the same statement (a restart of the node), a lower one is refused.
  policy.admit({ type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 700 })
  policy.admit({ type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 700 })
  policy.admit({ type: 'drive_key', driveKey: 'cd'.repeat(32), signedHeight: 1_300 })
  assert.throws(() => policy.admit({ type: 'drive_key', driveKey: 'ab'.repeat(32), signedHeight: 1_299 }), /height_not_rising/)
  policy.admit({ type: 'reject', pendingId: 7, reason: 'flagged', signedHeight: 1 })
  assert.throws(() => policy.admit({ type: 'reject', pendingId: 7, reason: 'other', signedHeight: 2 }), /already_voted/)
  for (let item = 0; item < 5; item++) policy.admit({ type: 'challenge', itemId: item, signedHeight: 14_400 + item })
  assert.throws(() => policy.admit({ type: 'challenge', itemId: 0, signedHeight: 30_000 }), /already_challenged/)
  assert.throws(() => policy.admit({ type: 'challenge', itemId: 99, signedHeight: 20_000 }), /challenge_limit/)
  policy.admit({ type: 'challenge', itemId: 99, signedHeight: 28_800 })
  // A refused signature gives its place back.
  policy.release({ type: 'challenge', itemId: 99, signedHeight: 28_800 })
  policy.admit({ type: 'challenge', itemId: 99, signedHeight: 28_801 })
})

test('key files: only a regular owner-only file with the seeds as lowercase hex; the expected key must match', () => {
  const good = tempKeyFile(`${seedsHex}\n`)
  try {
    assert.equal(toHex(readKeyFile(good.path)), seedsHex)
    assert.equal(toHex(loadKeyPair(good.path, SLH_DSA_SHA2_128S, attestation.attest_key.attest_vk).publicKey), attestation.attest_key.attest_vk)
    assert.throws(() => loadKeyPair(good.path, SLH_DSA_SHA2_128S, '00'.repeat(32)), KeyFileError)
    const link = join(good.dir, 'link.key')
    symlinkSync(good.path, link)
    assert.throws(() => readKeyFile(link), /regular file/)
  } finally { good.cleanup() }
  const open = tempKeyFile(seedsHex, 0o644)
  try { assert.throws(() => readKeyFile(open.path), /owner only/) } finally { open.cleanup() }
  const upper = tempKeyFile(seedsHex.toUpperCase())
  try { assert.throws(() => readKeyFile(upper.path), /lowercase hex/) } finally { upper.cleanup() }
  const short = tempKeyFile(seedsHex.slice(2))
  try { assert.throws(() => readKeyFile(short.path), /size/) } finally { short.cleanup() }
  assert.throws(() => readKeyFile('/nonexistent/hops-attest.key'), /cannot be read/)
})

test('key files: systemd\'s credential layout (root, 0440, an ACL for this uid alone) is admitted only in /run/credentials/<unit>.service/', () => {
  const path = '/run/credentials/redacted-hops.service/hops-attest.key'
  const acl = (uid: number) => () => `user::r--\nuser:${uid}:r--\ngroup::---\nmask::r--\nother::---\n`
  assert.equal(keyFileReadersOk(path, { mode: 0o100400, uid: 990 }, 990, () => { throw new Error('not asked') }), true, 'owner-only needs no ACL')
  assert.equal(keyFileReadersOk(path, { mode: 0o100440, uid: 0 }, 990, acl(990)), true)
  assert.equal(keyFileReadersOk(path, { mode: 0o100440, uid: 0 }, 990, acl(991)), false, 'another uid in the ACL')
  assert.equal(keyFileReadersOk(path, { mode: 0o100440, uid: 0 }, 990, () => 'user::r--\nuser:990:r--\ngroup::r--\nmask::r--\nother::---\n'), false, 'the group reads it')
  assert.equal(keyFileReadersOk(path, { mode: 0o100440, uid: 0 }, 990, () => { throw new Error('no getfacl') }), false)
  assert.equal(keyFileReadersOk(path, { mode: 0o100444, uid: 0 }, 990, acl(990)), false, 'world-readable')
  assert.equal(keyFileReadersOk(path, { mode: 0o100440, uid: 5 }, 990, acl(990)), false, 'not root\'s')
  assert.equal(keyFileReadersOk(path, { mode: 0o100440, uid: 0 }, 0, acl(0)), false, 'never for root')
  assert.equal(keyFileReadersOk('/etc/redacted-node/hops-attest.key', { mode: 0o100440, uid: 0 }, 990, acl(990)), false, 'outside a credential directory')
  assert.equal(keyFileReadersOk('/run/credentials/x.service/sub/hops-attest.key', { mode: 0o100440, uid: 0 }, 990, acl(990)), false, 'directly inside it only')
})

test('the in-process signer signs typed requests, hedged and verifiable under the node key, in order', async () => {
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, fromHex(seedsHex))
  const signer = createLocalSigner({ keypair, deployment, node })
  const [first, second] = await Promise.all([
    signer.sign({ type: 'heartbeat', signedHeight: 100 }), signer.sign({ type: 'heartbeat', signedHeight: 100 }).catch(error => error),
  ])
  assert.equal(first.digest, toHex(heartbeatDigest(deployment, node, 100)))
  assert.ok(slhVerify(SLH_DSA_SHA2_128S, fromHex(first.digest), fromBase64(first.signature), keypair.publicKey))
  assert.ok(second instanceof SignRefusedError && second.code === 'height_not_rising')
  // A fault in signing is never released (a core whose random source breaks the signature verifies nothing).
  const broken = createSigningCore({ keypair: { ...keypair, publicKey: new Uint8Array(32) }, deployment, node })
  assert.throws(() => broken.sign({ type: 'challenge', itemId: 1, signedHeight: 1 }), /signature_fault/)
  // ... and gives the challenge's place back.
  const core = createSigningCore({ keypair, deployment, node })
  const signed = core.sign({ type: 'challenge', itemId: 1, signedHeight: 1 })
  assert.equal(signed.digest, toHex(challengeDigest(deployment, node, 1, 1)))
})

test('the separate signer process: it holds the key, signs typed requests only, and refuses a key it was not told to expect', async () => {
  const file = tempKeyFile(seedsHex)
  try {
    const signer = await startSignerProcess({ keyFile: file.path, deployment, node, expectedPublicKey: attestation.attest_key.attest_vk })
    try {
      assert.equal(toHex(signer.publicKey), attestation.attest_key.attest_vk)
      const result = await signer.sign({ type: 'attest_root', issueHeight: attestation.issue_height, count: 3, root: attestation.root })
      assert.equal(result.digest, attestation.signed_digest)
      const digest = attestRootDigest(deployment, node, attestation.issue_height, 3, fromHex(attestation.root))
      assert.ok(slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(result.signature), signer.publicKey))
      // Hedged: not the deterministic vector signature.
      assert.notEqual(toHex(fromBase64(result.signature)), attestation.signature)
      await assert.rejects(signer.sign({ type: 'digest', digest: '00'.repeat(32) } as never), (error: unknown) => error instanceof SignRefusedError && error.code === 'invalid_request')
    } finally {
      await signer.close()
    }
    await assert.rejects(startSignerProcess({ keyFile: file.path, deployment, node, expectedPublicKey: '00'.repeat(32) }),
      (error: unknown) => error instanceof SignerUnavailableError && error.code === 'key_file')
  } finally { file.cleanup() }
  const open = tempKeyFile(seedsHex, 0o640)
  try {
    await assert.rejects(startSignerProcess({ keyFile: open.path, deployment, node }), (error: unknown) => error instanceof SignerUnavailableError && error.code === 'key_file')
  } finally { open.cleanup() }
})
