const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { stageHopsRelease, verifyHopsRelease, importClosure, hopsRuntimeFiles, entryPoints } = require('./hops-release.cjs');
const { checkSettings, inheritedSocket, FORBIDDEN_SETTINGS, SAFE_REASON } = require('./hops-bootstrap.cjs');
const { PIN_FILE, PLATFORMS, parsePin, readPin, checkPinnedVerifier, sha256 } = require('./independent-verifier.cjs');

// The Redacted node's release (hops-release.cjs) and its start under systemd (hops-bootstrap.cjs, redacted-hops.service and
// .socket, hops-install-linux.sh). The start itself needs Linux, the pinned Node.js and systemd: what runs here is its every
// check against stand-ins, the staged release, and the operator tool run from a staged copy.
const repository = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
const scratch = (body) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hops-release-'));
  try { return body(directory); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
};
const quiet = (body) => { const original = console.log; console.log = () => {}; try { return body(); } finally { console.log = original; } };

test('release: the import closure of the service, its signer process and the operator tool, the data the service reads, nothing of K\'s demo or tests', () => {
  const closure = importClosure(repository);
  for (const entry of entryPoints) assert(closure.includes(entry), entry);
  assert(closure.includes('src/hops/node/health.ts'));
  assert(!closure.some((file) => file.endsWith('.test.ts') || file.startsWith('src/hops/testing/') || file.startsWith('src/lib/')), 'no test or V1 code ships');
  assert(!closure.includes('src/api.ts'), 'the K service is not part of the Strict release');
  for (const file of hopsRuntimeFiles) assert(fs.lstatSync(path.join(__dirname, file)).isFile(), file);
});

test('release: staged once, every file bound by its hash, a change or an extra listed file refused, never overwritten', () => scratch((dir) => {
  const output = path.join(dir, 'release');
  const staged = stageHopsRelease(repository, output);
  assert.equal(staged.sourceCommit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim());
  const manifest = verifyHopsRelease(output);
  assert.equal(manifest.edition, 'hops-strict');
  const installer = read('install-linux.sh');
  assert.equal(manifest.node, installer.match(/^node_version=(\S+)$/m)[1], 'the Node.js install-linux.sh pins');
  assert.equal(manifest.npm, installer.match(/^npm_version=(\S+)$/m)[1]);
  assert(manifest.files['source/src/v2/screening/own-funds-contract-policy.json'], 'the data the service reads ships under the manifest');
  assert(manifest.files['source/src/v2/screening/own-funds-contract-policy.pin.json'], 'the DAO\'s pin of the policy ships under the manifest');
  // FU-N11: `hops-cli cosign` reads release B's freeze (v2.13.1) and release C's (v2.14.1, `--release c`) next to cosign/freeze3.ts.
  for (const freeze of ['freeze3-v2.13.1', 'freeze3-v2.14.1']) {
    for (const file of ['SHA256SUMS', 'SOURCE.txt', 'hops-timelock/raw/execute.json', 'hops-proxy/raw/execute.json', 'hops-proxy/raw/migrate.json']) {
      assert(manifest.files[`source/src/hops/cosign/${freeze}/${file}`], `${freeze}/${file} ships under the manifest`);
    }
  }
  for (const file of ['hops-cli', 'hops-install-linux.sh', 'install-linux.sh']) assert.equal(fs.statSync(path.join(output, file)).mode & 0o777, 0o755, file);
  assert.throws(() => stageHopsRelease(repository, output), /never overwrite/);
  fs.appendFileSync(path.join(output, 'source/src/hops/node/relay.ts'), '\n');
  assert.throws(() => verifyHopsRelease(output), /changed release file: source\/src\/hops\/node\/relay.ts/);
  fs.writeFileSync(path.join(output, 'source/src/hops/node/relay.ts'), fs.readFileSync(path.join(repository, 'src/hops/node/relay.ts')));
  verifyHopsRelease(output);
  // A module the manifest does not bind, imported by a changed file, is refused twice over: the file list and the hash.
  fs.writeFileSync(path.join(output, 'source/src/hops/extra.ts'), 'export const x = 1\n');
  fs.appendFileSync(path.join(output, 'source/src/hops/main.ts'), "\nimport './extra'\n");
  assert.throws(() => verifyHopsRelease(output), /unexpected release file list/);
  // The K release's manifest is no Strict release.
  const other = path.join(dir, 'k');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'release.json'), JSON.stringify({ files: {} }));
  assert.throws(() => verifyHopsRelease(other), /not a Redacted node release/);
}));

test('release: the operator tool runs from a staged copy (its verified source, its own ts-node) and makes a chain key', () => scratch((dir) => {
  const output = path.join(dir, 'release');
  stageHopsRelease(repository, output);
  // What hops-install-linux.sh would install: the dependencies (here the checkout's) and the runtime (here this Node.js).
  fs.symlinkSync(path.join(repository, 'node_modules'), path.join(output, 'source/node_modules'));
  const key = path.join(dir, 'relayer.key');
  const result = spawnSync(process.execPath, [path.join(output, 'hops-cli.cjs'), 'keygen', '--kind', 'chain', '--out', key], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^thor1[02-9ac-hj-np-z]{38}$/);
  const address = spawnSync(process.execPath, [path.join(output, 'hops-cli.cjs'), 'address', '--key', key], { encoding: 'utf8' });
  assert.equal(address.stdout.trim(), result.stdout.trim());
  fs.appendFileSync(path.join(output, 'source/src/hops/cli.ts'), '\n');
  const refused = spawnSync(process.execPath, [path.join(output, 'hops-cli.cjs'), 'address', '--key', key], { encoding: 'utf8' });
  assert.notEqual(refused.status, 0, 'a changed release does not run');
}));

test('the Strict release names the Node.js install-linux.sh pins, and its installer reads the pin from there (one runtime for K and Strict)', () => {
  const installer = read('install-linux.sh');
  const version = installer.match(/^node_version=(\S+)$/m)[1];
  for (const file of ['hops-bootstrap.cjs', 'hops-verify-runtime.cjs']) assert(read(file).includes(`assert.equal(process.version, 'v${version}');`), file);
  const hopsInstaller = read('hops-install-linux.sh');
  const commands = hopsInstaller.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  assert.deepEqual(commands.match(/https?:\/\/[^"\s]+/g), ['https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz']);
  assert.deepEqual(commands.match(/\b\d+\.\d+\.\d+\b/g) ?? [], [], 'no version of its own');
  assert.deepEqual(commands.match(/\b[0-9a-f]{64}\b/g) ?? [], [], 'no checksum of its own');
  assert(hopsInstaller.includes('sha256sum --check --status') && hopsInstaller.includes("--proto '=https' --tlsv1.2"));
  // Its parser reads exactly the three values of install-linux.sh.
  const parsed = spawnSync('bash', ['-c', `release_dir=${JSON.stringify(__dirname)}; ${hopsInstaller.match(/^pinned\(\) .*$/m)[0]}
    printf '%s %s %s' "$(pinned node_version '[0-9]+\\.[0-9]+\\.[0-9]+')" "$(pinned npm_version '[0-9]+\\.[0-9]+\\.[0-9]+')" "$(pinned node_sha256 '[0-9a-f]{64}')"`], { encoding: 'utf8' });
  assert.equal(parsed.stdout, [version, installer.match(/^npm_version=(\S+)$/m)[1], installer.match(/^node_sha256=(\S+)$/m)[1]].join(' '));
  assert(spawnSync('bash', ['-n', path.join(__dirname, 'hops-install-linux.sh')]).status === 0);
});

test('units: the service runs the release in service from its socket, with its keys as credentials and no secret in its environment', () => {
  const service = read('redacted-hops.service');
  const socket = read('redacted-hops.socket');
  const lines = (text, key) => text.split('\n').filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));
  assert.deepEqual(lines(service, 'ExecStart'), ['/opt/redacted-hops/current/runtime/bin/node /opt/redacted-hops/current/hops-bootstrap.cjs']);
  assert.deepEqual(lines(service, 'User'), ['redacted-node']);
  assert.deepEqual(lines(service, 'Requires'), ['redacted-hops.socket']);
  assert.deepEqual(lines(service, 'EnvironmentFile'), ['/etc/redacted-node/hops.env']);
  assert.deepEqual(lines(service, 'LoadCredential').sort(), [
    'hops-attest.key:/etc/redacted-node/hops-attest.key', 'ozone-api.key:/etc/redacted-node/ozone-api.key', 'relayer.key:/etc/redacted-node/relayer.key',
  ]);
  assert(!/operator/.test(lines(service, 'LoadCredential').join(' ')), 'the cold operator key never comes to the box');
  const unset = lines(service, 'UnsetEnvironment').join(' ').split(' ');
  for (const name of ['REDACTED_RELAYER_KEY', 'REDACTED_SCREENING_OZONE_API_KEY', 'HOPS_ATTEST_KEY_FILE', 'NODE_OPTIONS', 'HOPS_LISTEN_FD']) assert(unset.includes(name), name);
  for (const setting of ['NoNewPrivileges=true', 'ProtectSystem=strict', 'ProtectHome=true', 'PrivateTmp=true', 'CapabilityBoundingSet=', 'UMask=0077',
    'StateDirectory=redacted-node/hops', 'MemoryMax=2G', 'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX']) {
    assert(service.split('\n').includes(setting), setting);
  }
  // The socket is the one the box's Caddy (hops.caddy) and the nginx snippet proxy to; mode 0660, the proxy's group.
  assert.deepEqual(lines(socket, 'ListenStream'), ['/run/redacted-node/api.sock']);
  assert.deepEqual([lines(socket, 'SocketMode'), lines(socket, 'SocketGroup'), lines(socket, 'Accept')], [['0660'], ['redacted-node-api'], ['no']]);
  assert(read('hops.caddy').includes('reverse_proxy unix//run/redacted-node/api.sock'));
  assert(read('nginx-hops-api.conf').includes('http://unix:/run/redacted-node/api.sock:/hops/v1/'));
});

test('bootstrap: the settings carry no secret and no key path; what the node needs is there; the independent verifier is root\'s', () => scratch((dir) => {
  const base = {
    REDACTED_CHAIN_ID: 'thorchain-localnet-1', REDACTED_RPC: 'http://127.0.0.1:27147', REDACTED_PROXY: 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3',
    HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k', HOPS_INDEPENDENT_VERIFIER: 'mock', PATH: '/usr/bin:/bin', CREDENTIALS_DIRECTORY: '/run/credentials/redacted-hops.service',
  };
  checkSettings(base);
  const refused = (env, pattern) => assert.throws(() => checkSettings({ ...base, ...env }), (error) => pattern.test(error.message) && SAFE_REASON.test(error.message));
  for (const name of FORBIDDEN_SETTINGS) refused({ [name]: 'x' }, new RegExp(`${name} is not a setting`));
  refused({ OZONE_API_TOKEN: 'x' }, /looks like a secret/);
  refused({ BACKUP_MNEMONIC: 'x' }, /looks like a secret/);
  refused({ REDACTED_PROXY: '' }, /REDACTED_PROXY is required/);
  refused({ HOPS_NODE_OPERATOR: '<OPERATOR_ADDRESS>' }, /HOPS_NODE_OPERATOR still holds a placeholder/);
  refused({ HOPS_ENDPOINT: 'https://<DOMAIN>/private-api/hops/v1' }, /HOPS_ENDPOINT still holds a placeholder/);
  refused({ REDACTED_CHAIN_ID: 'thorchain-1' }, /mock runs only on a local chain/);
  refused({ HOPS_INDEPENDENT_VERIFIER: `command:${path.join(dir, 'missing')}` }, /no executable/);
  const verifier = path.join(dir, 'hops-verify');
  fs.writeFileSync(verifier, '#!/bin/sh\n', { mode: 0o755 });
  // A verifier the operator's own account owns (as every file here does) could be replaced by that account: refused.
  if (process.getuid() !== 0) refused({ REDACTED_CHAIN_ID: 'thorchain-1', HOPS_INDEPENDENT_VERIFIER: `command:${verifier}` }, /owned by root/);
}));

test('independent verifier pin (errata E-44): the shipped pin is well-formed and ships in the release; a binary is the pin or refused', () => scratch((dir) => {
  const pin = readPin(__dirname);
  assert.equal(pin.name, 'hops-verify2');
  assert.equal(pin.protocol, 1);
  assert.equal(pin.set_digest, 'fa493148a771a8457a967817e92b3883f397dd7c576d9a154754036888e93d98', 'the STARK verifier contract\'s keys (hops INTEGRATION.md §5.1)');
  assert.deepEqual(pin.vk_ids, [0x0101, 0x0102, 0x0103, 0x0111, 0x0201, 0x0202, 0x0203, 0x0204, 0x0301, 0x0302, 0x0303]);
  assert.deepEqual(Object.keys(pin.binaries).sort(), [...PLATFORMS].sort());
  // the release pins every platform (hops INTEGRATION.md §5.1, final pre-external-audit release): a box on a public chain
  // (linux-x64) starts only with a pinned verifier
  for (const platform of PLATFORMS) assert(pin.binaries[platform], `the release pins hops-verify2 for ${platform}`);
  assert(hopsRuntimeFiles.includes(PIN_FILE) && hopsRuntimeFiles.includes('independent-verifier.cjs'), 'the pin and its check ship in the release, bound by the manifest');
  // A binary with the pinned bytes passes; one byte else, another size or a platform without a value is refused, with fixed text.
  const binary = path.join(dir, 'hops-verify2');
  fs.writeFileSync(binary, 'the pinned bytes\n', { mode: 0o755 });
  const own = { ...pin, binaries: { 'linux-x64': { sha256: sha256(binary), bytes: fs.statSync(binary).size }, 'darwin-arm64': null } };
  checkPinnedVerifier(binary, own, 'linux-x64');
  const refused = (thePin, platform, pattern) => assert.throws(() => checkPinnedVerifier(binary, thePin, platform), (error) => pattern.test(error.message) && SAFE_REASON.test(error.message) && !error.message.includes(sha256(binary)));
  refused(own, 'darwin-arm64', /pins no independent verifier for darwin-arm64 yet/);
  refused(own, 'linux-arm64', /not made for linux-arm64/);
  refused({ ...own, binaries: { ...own.binaries, 'linux-x64': { ...own.binaries['linux-x64'], bytes: 1 } } }, 'linux-x64', /not the release's hops-verify2 for linux-x64/);
  fs.writeFileSync(binary, 'the pinned byteZ\n');
  refused(own, 'linux-x64', /not the release's hops-verify2 for linux-x64/);
  // The pin's own shape: other fields, a bad digest, a malformed entry are no pin.
  const text = JSON.stringify(pin);
  parsePin(text);
  assert.throws(() => parsePin(JSON.stringify({ ...pin, extra: 1 })), /other fields/);
  assert.throws(() => parsePin(JSON.stringify({ ...pin, set_digest: 'ab' })), /no set_digest/);
  assert.throws(() => parsePin(JSON.stringify({ ...pin, binaries: { ...pin.binaries, 'linux-x64': { sha256: 'x', bytes: 1 } } })), /pins linux-x64 badly/);
  assert.throws(() => parsePin(JSON.stringify({ ...pin, binaries: { 'linux-x64': null } })), /other platforms/);
  // The bootstrap: a local chain runs stand-ins (no pin is read); a mock is refused elsewhere before any pin.
  const base = {
    REDACTED_CHAIN_ID: 'thorchain-localnet-1', REDACTED_RPC: 'http://127.0.0.1:27147', REDACTED_PROXY: 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3',
    HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k', HOPS_INDEPENDENT_VERIFIER: 'mock', PATH: '/usr/bin:/bin', CREDENTIALS_DIRECTORY: '/run/credentials/redacted-hops.service',
  };
  checkSettings(base, { verifierPin: () => { throw new Error('a local chain reads no pin'); } });
  // As root (the service's check), a root-owned binary on a public chain is checked against the pin of this platform.
  if (process.getuid() === 0) {
    fs.writeFileSync(binary, 'the pinned bytes\n', { mode: 0o755 });
    checkSettings({ ...base, REDACTED_CHAIN_ID: 'thorchain-1', HOPS_INDEPENDENT_VERIFIER: `command:${binary}` }, { verifierPin: () => own, platform: 'linux-x64' });
    assert.throws(() => checkSettings({ ...base, REDACTED_CHAIN_ID: 'thorchain-1', HOPS_INDEPENDENT_VERIFIER: `command:${binary}` }, { verifierPin: () => own, platform: 'darwin-arm64' }), /pins no independent verifier/);
  }
  // The bootstrap reads the pin next to itself, so the release's copy (bound by the manifest) decides.
  assert(read('hops-bootstrap.cjs').includes('verifierPin = () => readPin(__dirname)'));
}));

test('bootstrap: exactly one listening socket, passed to this process', () => {
  const socket = () => ({ isSocket: () => true });
  assert.equal(inheritedSocket({ LISTEN_PID: '42', LISTEN_FDS: '1' }, 42, socket), 3);
  assert.throws(() => inheritedSocket({ LISTEN_PID: '41', LISTEN_FDS: '1' }, 42, socket), /no listening socket/);
  assert.throws(() => inheritedSocket({ LISTEN_PID: '42', LISTEN_FDS: '2' }, 42, socket), /no listening socket/);
  assert.throws(() => inheritedSocket({}, 42, socket), /no listening socket/);
  assert.throws(() => inheritedSocket({ LISTEN_PID: '42', LISTEN_FDS: '1' }, 42, () => ({ isSocket: () => false })), /not a socket/);
});
