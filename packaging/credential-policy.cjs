const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

// Node edition of relayer-release/credential-policy.cjs. Every credential is a
// systemd service credential (LoadCredential=), read only after the directory
// and file ownership, mode and ACL admit this service's UID alone.

function assertAcl(actual, expected) {
  assert.equal(typeof actual, 'string', 'Credential ACL is unavailable');
  const entries = actual.trim().split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(entries, [...expected].sort(), 'Unexpected credential ACL');
}

// `sizes`: the byte sizes a credential may have. Keys are 64 hex characters
// with an optional newline; an optional credential that systemd supplied
// from its empty SetCredential= default has size 0.
function assertCredentialMetadata({ directory, file, directoryAcl, fileAcl, uid, gid, sizes = [64, 65] }) {
  assert(Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0,
    'A dedicated non-root service identity is required');
  assert(directory.isDirectory() && file.isFile(), 'Credential paths must not be symlinks');
  assert(Number.isSafeInteger(file.size) && sizes.some((size) => Array.isArray(size)
    ? file.size >= size[0] && file.size <= size[1] : file.size === size), 'Unexpected credential size');
  const rootOwned = (stat) => stat.uid === 0 && stat.gid === 0;
  const serviceOwned = (stat) => stat.uid === uid && [0, gid].includes(stat.gid);
  const directoryMode = directory.mode & 0o7777;
  if (rootOwned(directory) && directoryMode === 0o550) {
    assertAcl(directoryAcl, ['user::r-x', `user:${uid}:r-x`, 'group::---', 'mask::r-x', 'other::---']);
  } else {
    assert(serviceOwned(directory) && directoryMode === 0o500, 'Unsafe credential directory ownership or mode');
    assertAcl(directoryAcl, ['user::r-x', 'group::---', 'other::---']);
  }
  const fileMode = file.mode & 0o7777;
  if (rootOwned(file) && fileMode === 0o440) {
    // systemd uses a named-user ACL. The apparent group-read bit is its mask;
    // the owning group itself has no access. Admit only this service's UID.
    assertAcl(fileAcl, ['user::r--', `user:${uid}:r--`, 'group::---', 'mask::r--', 'other::---']);
  } else {
    assert(serviceOwned(file) && [0o400, 0o600].includes(fileMode), 'Unsafe credential ownership or mode');
    assertAcl(fileAcl, [`user::${fileMode === 0o600 ? 'rw-' : 'r--'}`, 'group::---', 'other::---']);
  }
}

// Signers: relayer.key (primary), relayer-2.key to relayer-16.key. The node's
// deposit-attestation key: attestation.key (K mode). Ozone's API key, when
// Ozone's online API needs one: ozone-api.key. The operator key: operator.key,
// read only with REDACTED_NODE_REJECT_VOTE_SENDER=operator (never by default: launch
// kit N1 keeps it off the relay host).
const credentialName = /^(?:relayer(?:-(?:[2-9]|1[0-6]))?|attestation|ozone-api|operator)\.key$/;

function credentialPath(directory, name) {
  assert.equal(os.userInfo().username, 'redacted-node', 'Unexpected service user');
  assert(typeof directory === 'string' && /^\/run\/credentials\/[^/]+\.service$/.test(directory),
    'A systemd service credential directory is required');
  assert.equal(fs.realpathSync(directory), directory, 'Credential directory must be canonical');
  assert(credentialName.test(name), 'Unexpected credential name');
  return path.join(directory, name);
}

function checkedRead(directory, name, sizes) {
  const filePath = credentialPath(directory, name);
  const readAcl = (file) => execFileSync('/usr/bin/getfacl', [
    '--numeric', '--omit-header', '--absolute-names', '--', file,
  ], { encoding: 'utf8', timeout: 5000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'ignore'] });
  assertCredentialMetadata({
    directory: fs.lstatSync(directory), file: fs.lstatSync(filePath),
    directoryAcl: readAcl(directory), fileAcl: readAcl(filePath),
    uid: process.getuid(), gid: process.getgid(), sizes,
  });
  return fs.readFileSync(filePath, 'utf8').trim();
}

// A secp256k1 key: a relayer signer or the attestation key.
function readDedicatedCredential(directory, name = 'relayer.key') {
  assert(name !== 'ozone-api.key', 'Not a key credential');
  const privateKey = checkedRead(directory, name, [64, 65]);
  assert(/^[0-9a-f]{64}$/.test(privateKey), 'Expected one dedicated key');
  return privateKey;
}

// Optional credentials may be empty (the unit's SetCredential= default):
// undefined then. A present key must be well-formed.
function readOptionalKeyCredential(directory, name) {
  const value = checkedRead(directory, name, [0, 64, 65]);
  if (value === '') return undefined;
  assert(/^[0-9a-f]{64}$/.test(value), 'Expected one dedicated key');
  return value;
}

function readOzoneApiKey(directory) {
  const value = checkedRead(directory, 'ozone-api.key', [[0, 513]]);
  if (value === '') return undefined;
  assert(/^[\x21-\x7e]{8,512}$/.test(value), 'Unexpected Ozone API key format');
  return value;
}

module.exports = {
  assertCredentialMetadata, readDedicatedCredential, readOptionalKeyCredential, readOzoneApiKey, credentialName,
};
