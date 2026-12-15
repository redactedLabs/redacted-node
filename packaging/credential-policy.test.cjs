const assert = require('node:assert/strict');
const test = require('node:test');
const { assertCredentialMetadata } = require('./credential-policy.cjs');

const metadata = () => ({
  uid: 999, gid: 986,
  directory: { uid: 0, gid: 0, mode: 0o40550, isDirectory: () => true },
  file: { uid: 0, gid: 0, mode: 0o100440, size: 65, isFile: () => true },
  directoryAcl: 'user::r-x\nuser:999:r-x\ngroup::---\nmask::r-x\nother::---\n',
  fileAcl: 'user::r--\nuser:999:r--\ngroup::---\nmask::r--\nother::---\n',
});

test('accepts systemd root-owned credentials granting only the service UID read access', () => {
  assert.doesNotThrow(() => assertCredentialMetadata(metadata()));
});

test('accepts service-owned owner-only credential layouts without additional ACLs', () => {
  for (const mode of [0o400, 0o600]) {
    for (const gid of [0, 986]) {
      const candidate = metadata();
      Object.assign(candidate.directory, { uid: 999, gid, mode: 0o40500 });
      Object.assign(candidate.file, { uid: 999, gid, mode: 0o100000 | mode, size: 64 });
      candidate.directoryAcl = 'user::r-x\ngroup::---\nother::---\n';
      candidate.fileAcl = `user::${mode === 0o600 ? 'rw-' : 'r--'}\ngroup::---\nother::---\n`;
      assert.doesNotThrow(() => assertCredentialMetadata(candidate));
    }
  }
});

test('rejects another UID, readable groups, other access and unexpected ACL entries', () => {
  for (const mutate of [
    (m) => { m.uid = 1000; },
    (m) => { m.uid = 0; },
    (m) => { m.gid = 0; },
    (m) => { m.fileAcl = m.fileAcl.replace('group::---', 'group::r--'); },
    (m) => { m.fileAcl = m.fileAcl.replace('other::---', 'other::r--'); },
    (m) => { m.fileAcl += 'user:1000:r--\n'; },
    (m) => { m.fileAcl += 'group:986:r--\n'; },
    (m) => { m.directoryAcl += 'user:1000:r-x\n'; },
    (m) => { m.directoryAcl += 'default:user::r-x\n'; },
    (m) => { m.fileAcl = undefined; },
  ]) {
    const candidate = metadata(); mutate(candidate);
    assert.throws(() => assertCredentialMetadata(candidate));
  }
});

test('rejects unsafe modes, owners, special files and out-of-bounds credential sizes', () => {
  for (const mutate of [
    (m) => { m.file.mode = 0o100444; },
    (m) => { m.file.mode = 0o100660; },
    (m) => { m.file.mode = 0o104440; },
    (m) => { m.directory.mode = 0o40750; },
    (m) => { m.file.uid = 998; },
    (m) => { m.file.gid = 986; },
    (m) => { m.directory.gid = 986; },
    (m) => { m.file.isFile = () => false; },
    (m) => { m.directory.isDirectory = () => false; },
    (m) => { m.file.size = 63; },
    (m) => { m.file.size = 66; },
  ]) {
    const candidate = metadata(); mutate(candidate);
    assert.throws(() => assertCredentialMetadata(candidate));
  }
});

test('credential names admit the signer keys, the attestation key, the Ozone API key and the opt-in operator key only', () => {
  const { credentialName } = require('./credential-policy.cjs');
  // operator.key is read only with REDACTED_NODE_REJECT_VOTE_SENDER=operator (bootstrap.cjs); never by default.
  for (const name of ['relayer.key', 'relayer-2.key', 'relayer-9.key', 'relayer-10.key', 'relayer-16.key', 'attestation.key', 'ozone-api.key',
    'operator.key']) {
    assert(credentialName.test(name), name);
  }
  for (const name of ['relayer-1.key', 'relayer-0.key', 'relayer-17.key', 'relayer-2.key.bak', '../relayer.key', 'relayer-x.key',
    'other.key', 'attestation-2.key', 'operator-2.key', 'operator.key.bak', 'ozone.key']) {
    assert(!credentialName.test(name), name);
  }
});

test('optional credentials may be empty systemd defaults; keys never', () => {
  const empty = metadata();
  empty.file.size = 0;
  assert.throws(() => assertCredentialMetadata(empty));
  assert.doesNotThrow(() => assertCredentialMetadata({ ...empty, sizes: [0, 64, 65] }));
  const apiKey = metadata();
  apiKey.file.size = 300;
  assert.doesNotThrow(() => assertCredentialMetadata({ ...apiKey, sizes: [[0, 513]] }));
  apiKey.file.size = 514;
  assert.throws(() => assertCredentialMetadata({ ...apiKey, sizes: [[0, 513]] }));
});
