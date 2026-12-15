const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { assertRootOwnedRelease } = require('./release.cjs');

// The release of the HOPS Strict node (src/hops/main.ts), staged as the K node's release is (release.cjs): the source
// files the service, its signer process and the operator tool load, the packaging files that start and check it, and a
// manifest that binds each by its SHA-256. The service's bootstrap (hops-bootstrap.cjs) verifies every file against the
// manifest before anything runs, and refuses a release another account than root can change.
//
// The source list is not written out by hand: it is the import closure of the entry points, computed from the source
// at staging and computed again from the staged copy at every start, which must give the same list (a module can then
// neither be missing from a release nor be loaded from outside the manifest). Data files a module reads next to itself
// are named here.

// What the release runs: the service, the signer process it forks, the operator tool.
const entryPoints = ['src/hops/main.ts', 'src/hops/signer/signerProcess.ts', 'src/hops/cli.ts'];
// Read at run time next to the module that reads them (userPriced.ts: the DAO's own-funds contract policy and its pin, pass 14;
// cosign/freeze3.ts: the freeze 3 schemas `hops-cli cosign` checks every message against, under their pinned SHA256SUMS: v2.13.1 for
// release B, v2.14.1 for release C, FU-N11).
const dataFiles = ['src/v2/screening/own-funds-contract-policy.json', 'src/v2/screening/own-funds-contract-policy.pin.json',
  ...['freeze3-v2.13.1', 'freeze3-v2.14.1'].flatMap((freeze) => ['SHA256SUMS', 'SOURCE.txt', 'hops-timelock/raw/execute.json', 'hops-proxy/raw/execute.json', 'hops-proxy/raw/migrate.json']
    .map((file) => `src/hops/cosign/${freeze}/${file}`))];
const projectFiles = ['package.json', 'package-lock.json', 'tsconfig.json'];
const hopsRuntimeFiles = [
  'hops-bootstrap.cjs', 'hops-release.cjs', 'release.cjs', 'credential-policy.cjs', 'independent-verifier.cjs', 'independent-verifier.json', 'hops-cli.cjs', 'hops-cli',
  'install-linux.sh', 'hops-install-linux.sh', 'hops-verify-runtime.cjs',
  'redacted-hops.service', 'redacted-hops.socket', 'hops.caddy', 'nginx-hops-api.conf',
];
const executables = ['hops-cli', 'hops-install-linux.sh', 'install-linux.sh'];

// Every relative import, followed from the entry points (release.test.cjs's rule, with side-effect and dynamic imports).
function importClosure(root, entries = entryPoints) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    // `from './x'`, `require('./x')`, `import './x'` (a module loaded for its effects) and `import('./x')`.
    for (const match of text.matchAll(/(?:from\s+|require\(\s*|import\s+|import\(\s*)'(\.{1,2}\/[^']+)'/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      const found = [`${target}.ts`, `${target}/index.ts`, target].find((candidate) => fs.existsSync(path.join(root, candidate)) &&
        fs.lstatSync(path.join(root, candidate)).isFile());
      assert(found, `Release: ${file} imports ${match[1]}, which does not exist`);
      if (found.endsWith('.ts')) visit(found);
      else seen.add(found);
    }
  };
  entries.forEach(visit);
  return [...seen].sort();
}

const hopsSourceFiles = (root) => [...projectFiles, ...importClosure(root), ...dataFiles];
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function verifyHopsRelease(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'release.json'), 'utf8'));
  assert.equal(manifest.edition, 'hops-strict', 'Release: not a Strict node release');
  const sources = hopsSourceFiles(path.join(directory, 'source'));
  const expected = [...sources.map((file) => `source/${file}`), ...hopsRuntimeFiles].sort();
  assert.deepEqual(Object.keys(manifest.files).sort(), expected, 'Release: unexpected release file list');
  for (const file of expected) {
    const target = path.join(directory, file);
    assert(fs.lstatSync(target).isFile(), `Release: ${file} is not a regular file`);
    assert.equal(sha256(target), manifest.files[file], `Release: changed release file: ${file}`);
  }
  return manifest;
}

// Its commit and the source files changed since (a git checkout), or packaging/SOURCE_COMMIT of make-dist.sh's package.
function sourceIdentity(source, files) {
  if (fs.existsSync(path.join(source, '.git'))) {
    return {
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(),
      modifiedFiles: execFileSync('git', ['diff', 'HEAD', '--name-only', '--', ...files], { cwd: source, encoding: 'utf8' }).trim().split('\n').filter(Boolean),
    };
  }
  const file = path.join(source, 'packaging/SOURCE_COMMIT');
  const recorded = fs.existsSync(file) && fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8').trim() : '';
  assert(/^[0-9a-f]{40}$/.test(recorded), `Source: ${source} is no git checkout, and packaging/SOURCE_COMMIT names no commit`);
  return { sourceCommit: recorded, modifiedFiles: [] };
}

// Staged as root, the release is root's and writable by no other account, however the package was unpacked: Node's copyFileSync
// keeps the source file's owner, so a package unpacked by the operator's own account (the guide's `tar -xzf`) gave a release of
// that account's files, which hops-install-linux.sh then refused (2026-12-15).
function ownedByRoot(directory) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  const settle = (entry) => {
    const stat = fs.lstatSync(entry);
    assert(stat.isFile() || stat.isDirectory(), `Release: ${entry} is neither a file nor a directory`);
    fs.chownSync(entry, 0, 0);
    fs.chmodSync(entry, stat.mode & 0o755);
    if (stat.isDirectory()) for (const name of fs.readdirSync(entry)) settle(path.join(entry, name));
  };
  settle(directory);
}

// `source`: a git checkout of this repository or make-dist.sh's unpacked package. `output`: a new directory.
function stageHopsRelease(source, output) {
  source = fs.realpathSync(source);
  output = path.resolve(output);
  assert(!fs.existsSync(output), 'Release output already exists; never overwrite a release');
  const files = hopsSourceFiles(source);
  const { sourceCommit, modifiedFiles } = sourceIdentity(source, files);
  const installer = fs.readFileSync(path.join(__dirname, 'install-linux.sh'), 'utf8');
  const pinned = (name) => (installer.match(new RegExp(`^${name}=(\\S+)$`, 'm')) ?? [])[1];
  fs.mkdirSync(output, { recursive: true, mode: 0o755 });
  for (const file of files) {
    const original = path.join(source, file);
    assert(fs.lstatSync(original).isFile(), `Source: ${file} must be a regular file`);
    fs.mkdirSync(path.dirname(path.join(output, 'source', file)), { recursive: true });
    fs.copyFileSync(original, path.join(output, 'source', file), fs.constants.COPYFILE_EXCL);
  }
  for (const file of hopsRuntimeFiles) fs.copyFileSync(path.join(__dirname, file), path.join(output, file), fs.constants.COPYFILE_EXCL);
  for (const file of executables) fs.chmodSync(path.join(output, file), 0o755);
  ownedByRoot(output);
  const all = [...files.map((file) => `source/${file}`), ...hopsRuntimeFiles];
  const manifest = {
    edition: 'hops-strict', sourceCommit, modifiedFiles, node: pinned('node_version'), npm: pinned('npm_version'),
    files: Object.fromEntries(all.map((file) => [file, sha256(path.join(output, file))])),
  };
  fs.writeFileSync(path.join(output, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o644 });
  verifyHopsRelease(output);
  return { release: output, sourceCommit, modifiedFiles, files: all.length, manifestSha256: sha256(path.join(output, 'release.json')) };
}

if (require.main === module) {
  assert.equal(process.argv.length, 4, 'Usage: node hops-release.cjs SOURCE_DIR NEW_RELEASE_DIR');
  console.log(JSON.stringify(stageHopsRelease(process.argv[2], process.argv[3])));
}
module.exports = { stageHopsRelease, verifyHopsRelease, importClosure, hopsSourceFiles, hopsRuntimeFiles, entryPoints, dataFiles, assertRootOwnedRelease };
