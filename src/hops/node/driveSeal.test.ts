import assert = require('node:assert/strict')
import test = require('node:test')
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DRIVE_KEY_FILE, DRIVE_PREVIOUS_KEY_FILE, DRIVE_STORE_KEY_FILE, DriveKeyError, driveKeyPairOf, generateDriveKeyPair, loadDriveKeys, openAtRest, openEnvelope, openSealed, SEAL_OVERHEAD_BYTES,
  sealAtRest, sealToDriveKey,
} from './driveSeal'

// Stage B, the driven exit: the sealing of a driver package to a node's drive key (X25519, HKDF-SHA-256, AES-256-GCM), the node's key
// files, and the sealing of the package store at rest.

const text = (value: string) => Buffer.from(value)

test('the sealing: an envelope opens with the key it was sealed to, and every envelope is new', () => {
  const keys = generateDriveKeyPair()
  for (const plaintext of [text(''), text('x'), text('{"v":1}'), Buffer.alloc(70_000, 7)]) {
    const sealed = sealToDriveKey(keys.publicKey, plaintext)
    assert.equal(sealed.length, plaintext.length + SEAL_OVERHEAD_BYTES, 'the ephemeral key, the nonce and the tag around the ciphertext')
    assert.deepEqual(openSealed(keys, sealed), plaintext)
  }
  // A fresh ephemeral key and nonce each time: the same plaintext never seals to the same bytes, and nothing of it shows.
  const first = sealToDriveKey(keys.publicKey, text('the same package'))
  const second = sealToDriveKey(keys.publicKey, text('the same package'))
  assert.notDeepEqual(first, second)
  assert.notDeepEqual(first.subarray(0, 32), second.subarray(0, 32))
  assert.ok(!first.includes(text('the same package')))
  // The key pair from its 32 secret bytes is the same pair: what a restart reads back opens what was sealed before it.
  const secret = Buffer.alloc(32, 9)
  const pair = driveKeyPairOf(secret)
  assert.deepEqual(driveKeyPairOf(Buffer.alloc(32, 9)).publicKey, pair.publicKey)
  assert.deepEqual(openSealed(driveKeyPairOf(Buffer.alloc(32, 9)), sealToDriveKey(pair.publicKey, text('again'))), text('again'))
  assert.throws(() => driveKeyPairOf(Buffer.alloc(31)), DriveKeyError)
  assert.throws(() => sealToDriveKey(Buffer.alloc(31), text('x')), DriveKeyError)
})

test('the sealing: a changed byte anywhere, a cut envelope, another key and a low-order point all open nothing', () => {
  const keys = generateDriveKeyPair()
  const sealed = sealToDriveKey(keys.publicKey, text('a driver package'))
  for (let index = 0; index < sealed.length; index++) {
    const tampered = Buffer.from(sealed)
    tampered[index] ^= 1
    assert.equal(openSealed(keys, tampered), undefined, `byte ${index}`)
  }
  for (const length of [0, 1, 32, 44, SEAL_OVERHEAD_BYTES - 1, sealed.length - 1]) assert.equal(openSealed(keys, sealed.subarray(0, length)), undefined, `cut to ${length}`)
  assert.equal(openSealed(keys, Buffer.concat([sealed, Buffer.from([0])])), undefined, 'a byte more')
  assert.equal(openSealed(generateDriveKeyPair(), sealed), undefined, 'another node\'s key')
  // An ephemeral key of low order makes the shared secret zero for every recipient: never a key.
  for (const point of [Buffer.alloc(32), Buffer.from('0100000000000000000000000000000000000000000000000000000000000000', 'hex'),
    Buffer.from('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', 'hex')]) {
    assert.equal(openSealed(keys, Buffer.concat([point, sealed.subarray(32)])), undefined)
    assert.throws(() => sealToDriveKey(point, text('x')))
  }
})

test('the key files: made once, mode 0600, read back the same; a file others can read, a symlink or other content is refused, never replaced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-keys-'))
  try {
    const first = loadDriveKeys(join(dir, 'drive'))
    for (const name of [DRIVE_KEY_FILE, DRIVE_STORE_KEY_FILE]) {
      const file = join(dir, 'drive', name)
      assert.equal(statSync(file).mode & 0o777, 0o600, name)
      assert.match(readFileSync(file, 'utf8'), /^[0-9a-f]{64}\n$/)
    }
    assert.equal(statSync(join(dir, 'drive')).mode & 0o777, 0o700)
    assert.deepEqual(readdirSync(join(dir, 'drive')).sort(), [DRIVE_KEY_FILE, DRIVE_STORE_KEY_FILE].sort(), 'no temporary file is left')
    // The two keys are separate: neither file's bytes are the other's, and the store key opens no envelope.
    assert.notEqual(readFileSync(join(dir, 'drive', DRIVE_KEY_FILE), 'utf8'), readFileSync(join(dir, 'drive', DRIVE_STORE_KEY_FILE), 'utf8'))
    const sealed = sealToDriveKey(first.current.publicKey, text('package'))
    assert.equal(openSealed(driveKeyPairOf(first.storeKey), sealed), undefined)
    // A restart reads the same keys.
    const again = loadDriveKeys(join(dir, 'drive'))
    assert.deepEqual(again.current.publicKey, first.current.publicKey)
    assert.deepEqual(again.storeKey, first.storeKey)
    assert.equal(again.previous, undefined)
    assert.deepEqual(openEnvelope(again, sealed), text('package'))
    // Refused, and left as it is.
    const key = join(dir, 'drive', DRIVE_KEY_FILE)
    const content = readFileSync(key, 'utf8')
    chmodSync(key, 0o640)
    assert.throws(() => loadDriveKeys(join(dir, 'drive')), DriveKeyError)
    chmodSync(key, 0o600)
    for (const bad of ['', 'zz'.repeat(32), content.trim().slice(2), content.trim().toUpperCase(), `${content}${content}`]) {
      writeFileSync(key, bad)
      assert.throws(() => loadDriveKeys(join(dir, 'drive')), DriveKeyError, JSON.stringify(bad.slice(0, 8)))
      assert.equal(readFileSync(key, 'utf8'), bad, 'never written over')
    }
    rmSync(key)
    writeFileSync(join(dir, 'elsewhere'), content, { mode: 0o600 })
    symlinkSync(join(dir, 'elsewhere'), key)
    assert.throws(() => loadDriveKeys(join(dir, 'drive')), DriveKeyError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rotation: with drive.key renamed to drive.key.previous the node makes a new key, and an envelope sealed to the old one still opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-rotate-'))
  try {
    const before = loadDriveKeys(dir)
    const sealedBefore = sealToDriveKey(before.current.publicKey, text('sealed a moment before the rotation'))
    renameSync(join(dir, DRIVE_KEY_FILE), join(dir, DRIVE_PREVIOUS_KEY_FILE))
    const after = loadDriveKeys(dir)
    assert.notDeepEqual(after.current.publicKey, before.current.publicKey, 'a new drive_key is published')
    assert.deepEqual(after.previous?.publicKey, before.current.publicKey)
    assert.deepEqual(after.storeKey, before.storeKey, 'the packages already kept lie under the same store key')
    assert.deepEqual(openEnvelope(after, sealedBefore), text('sealed a moment before the rotation'))
    assert.deepEqual(openEnvelope(after, sealToDriveKey(after.current.publicKey, text('new'))), text('new'))
    // The old key's file gone: only the new key opens.
    rmSync(join(dir, DRIVE_PREVIOUS_KEY_FILE))
    assert.equal(openEnvelope(loadDriveKeys(dir), sealedBefore), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('at rest: a record opens under the store key and its own name only', () => {
  const key = Buffer.alloc(32, 3)
  const sealed = sealAtRest(key, text('{"package":"secret"}'), text('name-a'))
  assert.deepEqual(openAtRest(key, sealed, text('name-a')), text('{"package":"secret"}'))
  assert.ok(!sealed.includes(text('secret')))
  assert.notDeepEqual(sealAtRest(key, text('{"package":"secret"}'), text('name-a')), sealed, 'a new nonce each write')
  assert.equal(openAtRest(key, sealed, text('name-b')), undefined, 'a file under another name')
  assert.equal(openAtRest(Buffer.alloc(32, 4), sealed, text('name-a')), undefined, 'another key')
  for (let index = 0; index < sealed.length; index++) {
    const tampered = Buffer.from(sealed)
    tampered[index] ^= 0x80
    assert.equal(openAtRest(key, tampered, text('name-a')), undefined, `byte ${index}`)
  }
  assert.equal(openAtRest(key, sealed.subarray(0, 27), text('name-a')), undefined)
  assert.throws(() => sealAtRest(Buffer.alloc(16), text('x'), text('a')), DriveKeyError)
})
