const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stageRelease, verifyRelease } = require('./release.cjs');

// One Node.js runtime, pinned by the installer (version, the npm inside it, the SHA-256 of its linux-x64 archive),
// and every other place that names it agrees: the checks the release runs, its manifest, the toolchain's version
// files, the CI image, the engines field, the lock file and the guide. A bump that leaves one behind fails here.
const repository = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(repository, file), 'utf8');
const installer = read('packaging/install-linux.sh');
const assigned = (name) => {
  const match = installer.match(new RegExp(`^${name}=(\\S+)$`, 'm'));
  assert(match, `packaging/install-linux.sh sets ${name}`);
  return match[1];
};
const nodeVersion = assigned('node_version');
const npmVersion = assigned('npm_version');
const nodeSha256 = assigned('node_sha256');
const semver = /^\d+\.\d+\.\d+$/;

test('the installer pins a Node.js release, its npm and the SHA-256 of the official linux-x64 archive', () => {
  assert.match(nodeVersion, semver);
  assert.match(npmVersion, semver);
  assert.match(nodeSha256, /^[0-9a-f]{64}$/);
  // The one download: https only, the official host, the pinned version in the path and the file name.
  const commandLines = installer.split('\n').filter((line) => !/^\s*#/.test(line));
  assert.deepEqual(commandLines.join('\n').match(/https?:\/\/[^"\s]+/g),
    ['https://nodejs.org/dist/v${node_version}/node-v${node_version}-linux-x64.tar.xz']);
  assert(installer.includes('--proto \'=https\' --tlsv1.2'));
  assert(installer.includes('sha256sum --check --status') && installer.includes('"${node_sha256}"'));
  assert(installer.includes('test "$(node --version)" = "v${node_version}"'));
  assert(installer.includes('test "$(npm --version)" = "${npm_version}"'));
  // The comment names the official list the checksum comes from, for the release's reviewer: it follows the pin.
  assert(installer.includes(`https://nodejs.org/dist/v${nodeVersion}/SHASUMS256.txt`), 'the comment names the list of this version');
  assert(installer.includes(`node-v${nodeVersion}-linux-x64.tar.xz`), 'the comment names the archive of this version');
  // No second, hard-coded version in the commands: everything is read from the three values at the top.
  const commands = commandLines.filter((line) => !/^(node_version|npm_version|node_sha256)=/.test(line)).join('\n');
  assert.deepEqual(commands.match(/\b\d+\.\d+\.\d+\b/g) ?? [], [], 'no literal version outside the three values');
  assert.deepEqual(commands.match(/\b[0-9a-f]{64}\b/g) ?? [], [], 'no literal checksum outside the three values');
});

test('the checks the release runs, its manifest and the toolchain files name the same runtime as the installer', () => {
  for (const file of ['packaging/bootstrap.cjs', 'packaging/verify-runtime.cjs']) {
    assert(read(file).includes(`assert.equal(process.version, 'v${nodeVersion}');`), `${file} checks v${nodeVersion}`);
  }
  assert.equal(read('.nvmrc'), `${nodeVersion}\n`);
  assert.equal(read('.tool-versions'), `nodejs ${nodeVersion}\nnpm ${npmVersion}\n`);
  assert(read('.gitlab-ci.yml').includes(`image: node:${nodeVersion}-bookworm\n`), 'the CI image is the pinned release');
  const [major, minor] = nodeVersion.split('.');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.engines.node, `${major}.${minor}.x`);
  assert.equal(pkg.packageManager, `npm@${npmVersion}`);
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].engines.node, pkg.engines.node, 'the lock file agrees with package.json');
  // The guide names it where it describes the installer.
  assert(read('docs/node-operator.md').includes(`downloads the pinned Node.js ${nodeVersion} (checksum-verified`));
});

test('a staged release records the pinned Node.js and npm', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-pin-'));
  try {
    const output = path.join(scratch, 'release');
    const original = console.log;
    console.log = () => {};
    try { stageRelease(repository, output); } finally { console.log = original; }
    const manifest = verifyRelease(output);
    assert.equal(manifest.node, nodeVersion);
    assert.equal(manifest.npm, npmVersion);
    // The installer a release carries is this one.
    assert.equal(fs.readFileSync(path.join(output, 'install-linux.sh'), 'utf8'), installer);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});
