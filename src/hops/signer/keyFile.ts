import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, Stats } from 'node:fs'

import { fromHex, toHex } from '../primitives/bytes'
import { SlhKeyPair, SlhParams, SLH_DSA_SHA2_128S, slhKeygenFromSeeds } from '../primitives/slhdsa'

/**
 * The node's SLH-DSA key files, following the existing credential pattern (packaging/credential-policy.cjs): a
 * dedicated file that only the service account can read, holding nothing but lowercase hex and an optional newline. The
 * hot attestation key (`hops-attest.key`, SLH-DSA-SHA2-128s) holds the 48 seed bytes `SK.seed ‖ SK.prf ‖ PK.seed` (96
 * hex characters), from which the key pair is regenerated (FIPS 205 algorithm 18). Under systemd the file is a
 * `LoadCredential=` credential in `$CREDENTIALS_DIRECTORY`; only the signer process reads it, never the API process.
 *
 * Node keys SHOULD come from fresh randomness (spec §8.1): `node-cli hops keygen` writes 3n bytes of OS randomness.
 */
export class KeyFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KeyFileError'
  }
}

/** A file directly in a systemd service's credential directory (`$CREDENTIALS_DIRECTORY`, LoadCredential=). */
const SYSTEMD_CREDENTIAL = /^\/run\/credentials\/[A-Za-z0-9@._:-]+\.service\/[A-Za-z0-9._-]+$/

/** The ACL of a file, as packaging/credential-policy.cjs reads it (numeric ids, no header). */
export const readAcl = (path: string): string => execFileSync('/usr/bin/getfacl', ['--numeric', '--omit-header', '--absolute-names', '--', path],
  { encoding: 'utf8', timeout: 5_000, maxBuffer: 16_384, stdio: ['ignore', 'pipe', 'ignore'] })

/**
 * Who may read a key file. Its owner alone (mode 0400 or 0600), or systemd's credential layout for a service with a User=
 * (systemd 250 and later on a file system with ACLs, Ubuntu 24.04's): directly in /run/credentials/<unit>.service/, owned by
 * root, mode 0440, with an ACL that gives this process's uid alone read access (the group bits are the ACL's mask; the owning
 * group itself has none), exactly as packaging/credential-policy.cjs admits the K node's credentials.
 */
export const keyFileReadersOk = (path: string, stat: Pick<Stats, 'mode' | 'uid'>, uid: number | undefined, acl: (path: string) => string = readAcl): boolean => {
  if ((stat.mode & 0o077) === 0) return true
  if (!SYSTEMD_CREDENTIAL.test(path) || stat.uid !== 0 || (stat.mode & 0o7777) !== 0o440 || uid === undefined || uid === 0) return false
  let entries: string[]
  try { entries = acl(path).trim().split(/\r?\n/).filter(Boolean).sort() } catch (_error) { return false }
  return JSON.stringify(entries) === JSON.stringify(['group::---', 'mask::r--', 'other::---', `user:${uid}:r--`, 'user::r--'].sort())
}

/** Reads a key file after checking it is a regular file (no symlink) that no account but this one can read. */
export const readKeyFile = (path: string, params: SlhParams = SLH_DSA_SHA2_128S): Uint8Array => {
  let stat
  try {
    stat = lstatSync(path)
  } catch (_error) {
    throw new KeyFileError('The key file cannot be read')
  }
  if (!stat.isFile()) throw new KeyFileError('The key file must be a regular file, not a symlink')
  if (!keyFileReadersOk(path, stat, typeof process.getuid === 'function' ? process.getuid() : undefined)) {
    throw new KeyFileError('The key file must be readable by its owner only (mode 0400 or 0600), or be a systemd credential of this service')
  }
  const hexLength = 6 * params.n
  if (stat.size !== hexLength && stat.size !== hexLength + 1) throw new KeyFileError('Unexpected key file size')
  const text = readFileSync(path, 'utf8')
  const value = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!new RegExp(`^[0-9a-f]{${hexLength}}$`).test(value)) throw new KeyFileError('The key file must hold the seeds as lowercase hex')
  return fromHex(value)
}

/** The key pair from a key file; with `expectedPublicKey`, a mismatch refuses (the registered `attest_vk` must be this key). */
export const loadKeyPair = (path: string, params: SlhParams = SLH_DSA_SHA2_128S, expectedPublicKey?: string): SlhKeyPair => {
  const seeds = readKeyFile(path, params)
  const keypair = slhKeygenFromSeeds(params, seeds)
  seeds.fill(0)
  if (expectedPublicKey !== undefined && toHex(keypair.publicKey) !== expectedPublicKey) {
    throw new KeyFileError('The key file does not hold the expected public key')
  }
  return keypair
}
