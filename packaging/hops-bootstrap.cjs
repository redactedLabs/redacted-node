const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { verifyHopsRelease, assertRootOwnedRelease } = require('./hops-release.cjs');
const { readDedicatedCredential, readOzoneApiKey } = require('./credential-policy.cjs');
const { readPin, checkPinnedVerifier } = require('./independent-verifier.cjs');

// The Redacted node's start under systemd (redacted-hops.service): the K node's bootstrap rules (bootstrap.cjs) for
// the Strict service. Before anything of the node runs it checks
//   - the pinned Node.js on linux-x64, the release file by file against its manifest (hops-release.cjs), and that no
//     account but root can change the release;
//   - that the settings (EnvironmentFile=/etc/redacted-node/hops.env) carry no secret and no key path: the relayer
//     account's key, the attestation key and Ozone's API key are the unit's credentials (LoadCredential=), never settings;
//   - that the independent verifier is a root-owned executable and, on a public chain, the release's pinned `hops-verify2`
//     for this platform (independent-verifier.json, errata E-44);
//   - the listening socket systemd passed (redacted-hops.socket), the only one the node serves on (HOPS_LISTEN_FD).
// Then it hands the relayer key to the service the way the service reads it (REDACTED_RELAYER_KEY, which main.ts removes
// from its environment once read), points the signer at its credential (HOPS_ATTEST_KEY_FILE: only the forked signer
// process reads it), and loads src/hops/main.ts from the verified source. `--check` stops after the release and settings
// checks (the installer's, and an operator's after an upgrade). Every refusal is fixed text that names a setting, never a
// value.

const SD_LISTEN_FDS_START = 3;
// The settings that would carry a secret or move a key out of the unit's credentials.
const FORBIDDEN_SETTINGS = ['REDACTED_RELAYER_KEY', 'REDACTED_SCREENING_OZONE_API_KEY', 'HOPS_ATTEST_KEY_FILE', 'HOPS_LISTEN_FD', 'NODE_OPTIONS'];
const SECRET_NAME = /SECRET|PASSWORD|MNEMONIC|PRIVATE|TOKEN/;

// `verifierPin` and `platform` are the release's pin and this machine's (tests pass their own).
function checkSettings(env, { verifierPin = () => readPin(__dirname), platform = `${process.platform}-${process.arch}` } = {}) {
  for (const name of FORBIDDEN_SETTINGS) {
    assert(env[name] === undefined || env[name] === '', `Runtime: ${name} is not a setting of the Redacted node (the unit's credentials and socket provide it); remove it from hops.env`);
  }
  for (const name of Object.keys(env)) {
    assert(!SECRET_NAME.test(name), `Runtime: ${name} looks like a secret; the Redacted node takes secrets only as the unit's credentials`);
  }
  for (const name of ['REDACTED_CHAIN_ID', 'REDACTED_RPC', 'REDACTED_PROXY', 'HOPS_NODE_OPERATOR', 'HOPS_INDEPENDENT_VERIFIER']) {
    assert(env[name], `Runtime: ${name} is required (hops.env)`);
  }
  for (const [name, value] of Object.entries(env)) {
    assert(!/<[A-Z0-9_]+>/.test(value ?? ''), `Runtime: ${name} still holds a placeholder of hops.env.template; fill it in`);
  }
  assert(env.HOPS_INDEPENDENT_VERIFIER !== 'mock' || /local/i.test(env.REDACTED_CHAIN_ID), 'Runtime: HOPS_INDEPENDENT_VERIFIER=mock runs only on a local chain');
  if (env.HOPS_INDEPENDENT_VERIFIER.startsWith('command:')) {
    const binary = env.HOPS_INDEPENDENT_VERIFIER.slice('command:'.length);
    let stat;
    try { stat = fs.statSync(binary); } catch (_error) { stat = undefined; }
    assert(stat && stat.isFile() && (stat.mode & 0o111) !== 0, 'Runtime: HOPS_INDEPENDENT_VERIFIER names no executable file');
    assert(stat.uid === 0 && (stat.mode & 0o022) === 0, 'Runtime: the independent verifier must be owned by root and writable by no other account');
    // A local chain runs stand-ins (the local end-to-end harness); every other chain the release's binary.
    if (!/local/i.test(env.REDACTED_CHAIN_ID)) checkPinnedVerifier(binary, verifierPin(), platform);
  }
}

// Exactly one listening socket, passed to this process.
function inheritedSocket(env, pid, fstat = fs.fstatSync) {
  assert(env.LISTEN_PID === String(pid) && env.LISTEN_FDS === '1',
    'Systemd socket: no listening socket was passed; start the node with systemctl (redacted-hops.socket)');
  assert(fstat(SD_LISTEN_FDS_START).isSocket(), 'Systemd socket: the descriptor systemd passed is not a socket');
  return SD_LISTEN_FDS_START;
}

const SAFE_REASON = /^(Runtime: |Release: |Systemd socket: |Credential|Unsafe credential|Unexpected credential|Expected one dedicated key|A systemd service credential|A dedicated non-root)/;

function start() {
  const check = process.argv[2] === '--check';
  assert(process.argv.length === 2 || (check && process.argv.length === 3), 'Use no argument (the service) or --check');
  // The Node.js install-linux.sh pins (packaging/node-runtime-pin.test.cjs and hops-release.test.cjs hold this to it).
  assert.equal(process.version, 'v22.23.3');
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  const manifest = verifyHopsRelease(__dirname);
  assertRootOwnedRelease(__dirname);
  const env = process.env;
  checkSettings(env);
  const source = path.join(__dirname, 'source');
  if (check) {
    console.log(`Redacted node release ${manifest.sourceCommit} verified (${Object.keys(manifest.files).length} files); settings checked`);
    return;
  }
  const fd = inheritedSocket(env, process.pid);
  const credentials = env.CREDENTIALS_DIRECTORY;
  const relayerKey = readDedicatedCredential(credentials, 'relayer.key');
  const ozoneApiKey = readOzoneApiKey(credentials);
  const attestKeyFile = path.join(credentials, 'hops-attest.key');
  assert(fs.lstatSync(attestKeyFile).isFile(), 'Credential: hops-attest.key is missing');
  for (const name of ['LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES']) delete env[name];
  env.HOPS_LISTEN_FD = String(fd);
  env.HOPS_ATTEST_KEY_FILE = attestKeyFile;
  env.REDACTED_RELAYER_KEY = relayerKey;
  if (ozoneApiKey !== undefined) env.REDACTED_SCREENING_OZONE_API_KEY = ozoneApiKey;
  env.TS_NODE_PROJECT = path.join(source, 'tsconfig.json');
  // The installer type-checked the release (hops-install-linux.sh); the service and its signer compile without checks.
  env.TS_NODE_TRANSPILE_ONLY = 'true';
  const sourceRequire = createRequire(path.join(source, 'package.json'));
  sourceRequire('ts-node/register');
  sourceRequire(path.join(source, 'src/hops/main.ts'));
}

module.exports = { checkSettings, inheritedSocket, FORBIDDEN_SETTINGS, SAFE_REASON };
if (require.main === module) {
  try {
    start();
  } catch (error) {
    const message = error && typeof error.message === 'string' ? error.message : '';
    process.stderr.write(`${SAFE_REASON.test(message) ? `Startup check failed: ${message}` : 'Startup check failed'}\n`);
    process.exitCode = 1;
  }
}
