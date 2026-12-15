import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, KeyObject, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * The two keys of the drive role (Stage B, the driven exit; docs/hops-node.md "Drive") and the sealing they are used for. Node's
 * built-in crypto only.
 *
 * **The drive key** is an X25519 key pair. Its public half is `drive_key` in `GET /node`; a client seals a driver package to it
 * (`POST /drive`). The private half is one file in the node's state directory (`drive/drive.key`, mode 0600, 64 hex characters), made
 * at the first start with the role on. It is never logged and never leaves this module but as a key object.
 *
 * **A sealed envelope** is `ephemeral public key (32) ‖ nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)`. The AES key is
 * `HKDF-SHA-256(ikm = X25519(ephemeral, drive_key), salt = ephemeral public key ‖ drive_key, info = SEAL_INFO)`, 32 bytes; the same
 * 64 bytes of the two public keys are the additional data. A fresh ephemeral key per envelope, so the nonce is random and never reused
 * under one key. Opening fails on any change of a byte, on another recipient's key and on a shared secret of zero (a low-order point).
 *
 * **The store key** is 32 random bytes of the node's own (`drive/store.key`, mode 0600, 64 hex characters), separate from the drive
 * key: packages are kept under it at rest (driveStore.ts), as `nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)` with the caller's
 * additional data. Who holds the drive key alone opens no stored package, and who holds the store key alone opens no envelope.
 */
export const SEAL_INFO = 'redacted/hops/drive/seal/v1'
export const X25519_KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
/** The least a sealed envelope can be: the ephemeral key, the nonce and the tag of an empty plaintext. */
export const SEAL_OVERHEAD_BYTES = X25519_KEY_BYTES + NONCE_BYTES + TAG_BYTES
const KEY_FILE = /^[0-9a-f]{64}\n?$/

export class DriveKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DriveKeyError'
  }
}

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const publicKeyOf = (raw: Uint8Array): KeyObject => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: base64url(raw) }, format: 'jwk' })
const rawPublic = (key: KeyObject): Buffer => Buffer.from(String((key.export({ format: 'jwk' }) as { x?: string }).x), 'base64url')

export type DriveKeyPair = {
  /** The raw public key (32 bytes): `drive_key`. */
  publicKey: Buffer
  privateKey: KeyObject
}

/** A key pair from its 32 secret bytes (the file's content). */
export const driveKeyPairOf = (secret: Uint8Array): DriveKeyPair => {
  if (secret.length !== X25519_KEY_BYTES) throw new DriveKeyError('Invalid drive key')
  // The public half is derived by the library from the secret alone: a file never carries a public key that could differ.
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(secret)])
  const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })
  pkcs8.fill(0)
  return { publicKey: rawPublic(createPublicKey(privateKey)), privateKey }
}

export const generateDriveKeyPair = (): DriveKeyPair => {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  return { publicKey: rawPublic(publicKey), privateKey }
}

const sealKey = (shared: Buffer, ephemeral: Uint8Array, recipient: Uint8Array): Buffer => {
  // A low-order public key gives a shared secret of zero, whatever the other side's key is: never a key.
  if (shared.length !== X25519_KEY_BYTES || shared.every(byte => byte === 0)) throw new DriveKeyError('Invalid shared secret')
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([ephemeral, recipient]), SEAL_INFO, 32))
}

/** Seals `plaintext` to a drive key (the client's side; here for the tests and the tools). */
export const sealToDriveKey = (recipient: Uint8Array, plaintext: Uint8Array): Buffer => {
  if (recipient.length !== X25519_KEY_BYTES) throw new DriveKeyError('Invalid drive key')
  const ephemeral = generateDriveKeyPair()
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: publicKeyOf(recipient) })
  const key = sealKey(shared, ephemeral.publicKey, recipient)
  shared.fill(0)
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.concat([ephemeral.publicKey, recipient]))
  const sealed = Buffer.concat([ephemeral.publicKey, nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
  key.fill(0)
  return sealed
}

/** Opens an envelope sealed to this key pair; undefined for anything that is not one (a changed byte, another key, a short input). */
export const openSealed = (keys: DriveKeyPair, sealed: Uint8Array): Buffer | undefined => {
  if (sealed.length < SEAL_OVERHEAD_BYTES) return undefined
  const bytes = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength)
  const ephemeral = bytes.subarray(0, X25519_KEY_BYTES)
  const nonce = bytes.subarray(X25519_KEY_BYTES, X25519_KEY_BYTES + NONCE_BYTES)
  const tag = bytes.subarray(bytes.length - TAG_BYTES)
  let key: Buffer | undefined
  try {
    const shared = diffieHellman({ privateKey: keys.privateKey, publicKey: publicKeyOf(ephemeral) })
    key = sealKey(shared, ephemeral, keys.publicKey)
    shared.fill(0)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(Buffer.concat([ephemeral, keys.publicKey]))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(bytes.subarray(X25519_KEY_BYTES + NONCE_BYTES, bytes.length - TAG_BYTES)), decipher.final()])
  } catch (_error) {
    return undefined
  } finally {
    key?.fill(0)
  }
}

/** `nonce ‖ ciphertext ‖ tag` under the store key, bound to `aad` (the file's name and scope: a file moved to another name does not open). */
export const sealAtRest = (key: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Buffer => {
  if (key.length !== 32) throw new DriveKeyError('Invalid store key')
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(aad)
  return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
}

export const openAtRest = (key: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Buffer | undefined => {
  if (key.length !== 32 || sealed.length < NONCE_BYTES + TAG_BYTES) return undefined
  const bytes = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, NONCE_BYTES))
    decipher.setAAD(aad)
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES))
    return Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES)), decipher.final()])
  } catch (_error) {
    return undefined
  }
}

/**
 * The 32 secret bytes of a key file. Like the attestation key's file (signer/keyFile.ts): a regular file, no symlink, that only its owner
 * can read, holding lowercase hex and an optional newline. Undefined when there is no such file; anything else that is there and is not
 * such a file throws: the node does not start on a key it cannot trust, and never writes over one.
 */
const readSecretFile = (path: string): Buffer | undefined => {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new DriveKeyError('A drive key file cannot be read')
  }
  if (!stat.isFile()) throw new DriveKeyError('A drive key file must be a regular file, not a symlink')
  if ((stat.mode & 0o077) !== 0) throw new DriveKeyError('A drive key file must be readable by its owner only (mode 0600)')
  const text = readFileSync(path, 'utf8')
  if (!KEY_FILE.test(text)) throw new DriveKeyError('A drive key file must hold 32 bytes as lowercase hex')
  return Buffer.from(text.trim(), 'hex')
}

/** Writes a new secret file (mode 0600, whole and renamed into place); never over an existing one. */
const writeSecretFile = (path: string, secret: Uint8Array): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp`
  try {
    const descriptor = openSync(temporary, 'wx', 0o600)
    try {
      writeFileSync(descriptor, `${Buffer.from(secret).toString('hex')}\n`)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    chmodSync(temporary, 0o600)
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

const secretOf = (path: string): Buffer => {
  const known = readSecretFile(path)
  if (known) return known
  // A leftover of a start that died between the write and the rename holds nothing that was ever published or used.
  rmSync(`${path}.tmp`, { force: true })
  const fresh = randomBytes(32)
  writeSecretFile(path, fresh)
  return fresh
}

export type DriveKeys = {
  /** The key envelopes are sealed to now (`drive_key`). */
  current: DriveKeyPair
  /** The key before a rotation, while its file is there: an envelope sealed to it a moment before the rotation still opens. */
  previous?: DriveKeyPair
  storeKey: Buffer
}

export const DRIVE_KEY_FILE = 'drive.key'
export const DRIVE_PREVIOUS_KEY_FILE = 'drive.key.previous'
export const DRIVE_STORE_KEY_FILE = 'store.key'

/**
 * The drive role's keys under `dir` (`<HOPS_STATE_DIR>/drive`), made where they are missing.
 *
 * Rotation of the drive key (the operator's, with the node stopped): rename `drive.key` to `drive.key.previous` and start the node. It
 * makes a new `drive.key` and publishes its public half; an envelope a client sealed to the old key just before still opens. Delete
 * `drive.key.previous` a day later. Packages already kept are not touched: they lie under the store key. The store key is not
 * rotated while packages are kept (deleting it makes them unreadable: they are dropped at the next start, and the people's swaps then
 * need their page or the standby).
 */
export const loadDriveKeys = (dir: string): DriveKeys => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const current = driveKeyPairOf(secretOf(join(dir, DRIVE_KEY_FILE)))
  const before = readSecretFile(join(dir, DRIVE_PREVIOUS_KEY_FILE))
  const storeKey = secretOf(join(dir, DRIVE_STORE_KEY_FILE))
  return { current, ...(before ? { previous: driveKeyPairOf(before) } : {}), storeKey }
}

/** Opens an envelope with the current key, else with the one before a rotation. */
export const openEnvelope = (keys: Pick<DriveKeys, 'current' | 'previous'>, sealed: Uint8Array): Buffer | undefined =>
  openSealed(keys.current, sealed) ?? (keys.previous ? openSealed(keys.previous, sealed) : undefined)
