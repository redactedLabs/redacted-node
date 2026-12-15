const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sourceFiles, runtimeFiles, stageRelease, verifyRelease } = require('./release.cjs');

const repository = path.resolve(__dirname, '..');

// Every relative import, followed from the entry points the release runs.
const importClosure = (entries) => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(path.join(repository, file), 'utf8');
    for (const match of text.matchAll(/(?:from\s+|require\()\s*'(\.{1,2}\/[^']+)'/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      const candidates = [`${target}.ts`, `${target}/index.ts`, target];
      const found = candidates.find((candidate) => fs.existsSync(path.join(repository, candidate)) &&
        fs.lstatSync(path.join(repository, candidate)).isFile());
      assert(found, `${file} imports ${match[1]}, which does not exist`);
      if (found.endsWith('.ts')) visit(found);
    }
  };
  entries.forEach(visit);
  return seen;
};

test('the release ships exactly the import closure of the service, the bootstrap checks and the operator tool', () => {
  const closure = importClosure([
    'src/api.ts', 'src/v2/node/cli.ts',
    // Loaded directly by bootstrap.cjs and verify-runtime.cjs.
    'src/v2/chain.ts', 'src/v2/relayer.ts', 'src/v2/node/chain.ts', 'src/v2/node/state.ts', 'src/v2/node/attestation.ts',
    'src/v2/proxyMode.ts',
  ]);
  const shipped = sourceFiles.filter((file) => file.endsWith('.ts'));
  assert.deepEqual([...closure].sort(), [...shipped].sort());
  assert(shipped.includes('src/v2/feePolicy.ts'), 'R8: the fee policy module ships');
  assert(!shipped.some((file) => file.startsWith('src/lib/') || file.endsWith('.test.ts')), 'no V1 or test code ships');
  for (const file of runtimeFiles) assert(fs.lstatSync(path.join(__dirname, file)).isFile(), file);
});

test('the own-funds contract policy (and the DAO\'s pin of it) ships with the release as data, under the manifest, and is the file the service reads', () => {
  const list = 'src/v2/screening/own-funds-contract-policy.json';
  assert(sourceFiles.includes(list) && sourceFiles.includes('src/v2/screening/own-funds-contract-policy.pin.json') && sourceFiles.includes('src/v2/screening/userPriced.ts'));
  const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-release-')), 'release');
  try {
    const original = console.log;
    console.log = () => {};
    try { stageRelease(repository, output); } finally { console.log = original; }
    const manifest = verifyRelease(output);
    assert.equal(manifest.files[`source/${list}`], require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(repository, list))).digest('hex'));
    // The service finds it next to the module that reads it, in the release as in a checkout.
    assert.equal(fs.readFileSync(path.join(output, 'source', list), 'utf8'), fs.readFileSync(path.join(repository, list), 'utf8'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'source', list), 'utf8')).format, 2);
    fs.appendFileSync(path.join(output, 'source', list), ' ');
    assert.throws(() => verifyRelease(output), /Changed release file: source\/src\/v2\/screening\/own-funds-contract-policy.json/, 'a changed policy is refused at start');
  } finally { fs.rmSync(path.dirname(output), { recursive: true, force: true }); }
});

test('a staged release records the source commit and every file hash, and detects any change', () => {
  const output = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-release-')), 'release');
  try {
    const runtime = path.join(path.dirname(output), 'runtime.json');
    fs.writeFileSync(runtime, fs.readFileSync(path.join(__dirname, 'runtime.json')));
    const logged = [];
    const original = console.log;
    console.log = (line) => logged.push(line);
    try { stageRelease(repository, output, runtime); } finally { console.log = original; }
    const manifest = verifyRelease(output);
    assert.equal(manifest.sourceCommit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim());
    assert.equal(Object.keys(manifest.files).length, sourceFiles.length + runtimeFiles.length);
    for (const file of ['install-linux.sh', 'start-relay.sh', 'redacted-node']) {
      assert.equal(fs.statSync(path.join(output, file)).mode & 0o777, 0o755, file);
    }
    fs.appendFileSync(path.join(output, 'source/src/v2/screening/screener.ts'), '\n');
    assert.throws(() => verifyRelease(output), /Changed release file: source\/src\/v2\/screening\/screener.ts/);
    assert.throws(() => stageRelease(repository, output, runtime), /never overwrite/);
  } finally { fs.rmSync(path.dirname(output), { recursive: true, force: true }); }
});

// A virtual tree for assertRootOwnedRelease: path -> { uid, mode, type }.
const virtualTree = (entries) => {
  const stat = (target) => {
    const entry = entries[target];
    assert(entry, `no entry ${target}`);
    return { uid: entry.uid ?? 0, mode: entry.mode ?? (entry.type === 'dir' ? 0o755 : 0o644), isSymbolicLink: () => entry.type === 'link' };
  };
  const readdir = (dir) => Object.keys(entries).filter((target) => target !== dir && path.dirname(target) === dir)
    .map((target) => ({ name: path.basename(target), isDirectory: () => entries[target].type === 'dir' }));
  return { lstat: stat, readdir, realpath: (value) => value };
};
const installedRelease = () => ({
  '/': { type: 'dir' }, '/opt': { type: 'dir' }, '/opt/redacted-node': { type: 'dir' }, '/opt/redacted-node/releases': { type: 'dir' },
  '/opt/redacted-node/releases/r1': { type: 'dir' },
  '/opt/redacted-node/releases/r1/runtime': { type: 'dir' }, '/opt/redacted-node/releases/r1/runtime/bin': { type: 'dir' },
  '/opt/redacted-node/releases/r1/runtime/bin/node': { mode: 0o755 },
  '/opt/redacted-node/releases/r1/source': { type: 'dir' }, '/opt/redacted-node/releases/r1/source/node_modules': { type: 'dir' },
  '/opt/redacted-node/releases/r1/source/node_modules/.bin': { type: 'dir' },
  '/opt/redacted-node/releases/r1/source/node_modules/.bin/tsc': { type: 'link', mode: 0o777 },
  '/opt/redacted-node/releases/r1/source/node_modules/ts-node': { type: 'dir' },
  '/opt/redacted-node/releases/r1/source/node_modules/ts-node/register.js': {},
});

test('audit: root runs only a release no other account can write, node_modules and runtime included', () => {
  const { assertRootOwnedRelease } = require('./release.cjs');
  const release = '/opt/redacted-node/releases/r1';
  assert.doesNotThrow(() => assertRootOwnedRelease(release, virtualTree(installedRelease())));
  for (const [label, target, change] of [
    ['a module the service account owns', '/source/node_modules/ts-node/register.js', { uid: 999 }],
    ['the runtime the service account owns', '/runtime/bin/node', { uid: 999, mode: 0o755 }],
    ['a group-writable module directory', '/source/node_modules/ts-node', { type: 'dir', mode: 0o775 }],
    ['a world-writable file', '/source/node_modules/ts-node/register.js', { mode: 0o666 }],
    ['a link another account made', '/source/node_modules/.bin/tsc', { type: 'link', mode: 0o777, uid: 999 }],
    ['the release directory itself', '', { type: 'dir', uid: 999 }],
    ['a directory above the release', '/..', { type: 'dir', mode: 0o777 }],
  ]) {
    const tree = installedRelease();
    const key = target === '/..' ? '/opt/redacted-node/releases' : `${release}${target}`;
    tree[key] = { ...tree[key], ...change };
    assert.throws(() => assertRootOwnedRelease(release, virtualTree(tree)), /^AssertionError.*Release: .* must be owned by root/, label);
  }
  // The service and the operator tool check it before loading anything from node_modules.
  const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  assert(bootstrap.indexOf('assertRootOwnedRelease(__dirname)') < bootstrap.indexOf("sourceRequire('ts-node/register')"));
  const cli = fs.readFileSync(path.join(__dirname, 'node-cli.cjs'), 'utf8');
  assert(cli.indexOf('assertRootOwnedRelease(__dirname)') < cli.indexOf("sourceRequire('ts-node/register')"));
});

// Runs a packaging shell script from a scratch release whose files the test user owns, with a fake
// `id` (the uid the script believes it has) and a fake runtime/bin/node that leaves a marker.
const runScript = (script, uid) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-root-'));
  try {
    const release = path.join(scratch, 'release');
    fs.mkdirSync(path.join(release, 'runtime', 'bin'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, script), path.join(release, script));
    const marker = path.join(scratch, 'ran');
    fs.writeFileSync(path.join(release, 'runtime', 'bin', 'node'), `#!/bin/sh\necho "$@" > '${marker}'\n`, { mode: 0o755 });
    const fake = path.join(scratch, 'bin');
    fs.mkdirSync(fake);
    fs.writeFileSync(path.join(fake, 'id'), `#!/bin/sh\necho ${uid}\n`, { mode: 0o755 });
    const result = require('node:child_process').spawnSync('bash', [path.join(release, script), 'status'], {
      encoding: 'utf8', env: { PATH: `${fake}:/usr/bin:/bin` }, timeout: 20_000,
    });
    return { status: result.status, stderr: result.stderr, ran: fs.existsSync(marker) };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
};

test('audit: redacted-node refuses to run a release another account can write as root, before its node binary runs', () => {
  // Before the fix the launcher exec'd runtime/bin/node whoever owned it.
  const asRoot = runScript('redacted-node', 0);
  assert.notEqual(asRoot.status, 0);
  assert.match(asRoot.stderr, /refusing to run as root/);
  assert.equal(asRoot.ran, false, 'the release\'s node binary never ran');
  const asUser = runScript('redacted-node', 1000);
  assert.equal(asUser.status, 0, asUser.stderr);
  assert.equal(asUser.ran, true, 'another user runs it as before (it gains nothing)');
});

test('audit: install-linux.sh runs only as root and only on a release no other account can write', () => {
  const asService = runScript('install-linux.sh', 999);
  assert.notEqual(asService.status, 0);
  assert.match(asService.stderr, /run as root .*never as the service account/);
  const asRoot = runScript('install-linux.sh', 0);
  assert.notEqual(asRoot.status, 0);
  assert.match(asRoot.stderr, /must be owned by root and writable by no other account|another account owns or can write/);
  const script = fs.readFileSync(path.join(__dirname, 'install-linux.sh'), 'utf8');
  assert.match(script, /tar --no-same-owner /, 'the Node.js archive\'s owner is never kept');
  assert(script.lastIndexOf('unsafe_paths "${release_dir}"') > script.indexOf('npm ci'), 'checked again after the install');
});

// The unpacked package of packaging/make-dist.sh: the files of a `git archive` of one commit, so no .git, and
// packaging/SOURCE_COMMIT holding the commit that git archive wrote into it (export-subst).
const unpackedPackage = (parent, sourceCommit) => {
  const tree = path.join(parent, 'package');
  for (const file of sourceFiles) {
    fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
    fs.copyFileSync(path.join(repository, file), path.join(tree, file));
  }
  if (sourceCommit !== undefined) fs.writeFileSync(path.join(tree, 'packaging', 'SOURCE_COMMIT'), sourceCommit);
  return tree;
};
const quietly = (action) => {
  const original = console.log;
  console.log = () => {};
  try { return action(); } finally { console.log = original; }
};

test('a release staged from the unpacked package records the commit the package names, and never asks a repository above it', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-package-'));
  try {
    // The package sits inside a repository of its own, as an operator's home directory may be one.
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: scratch, encoding: 'utf8' });
    git('init', '-q', '.');
    git('commit', '-q', '--allow-empty', '-m', 'a repository above the package');
    const above = git('rev-parse', 'HEAD').trim();
    const commit = '0123456789abcdef0123456789abcdef01234567';
    fs.mkdirSync(path.join(scratch, 'package', 'packaging'), { recursive: true });
    const tree = unpackedPackage(scratch, `${commit}\n`);
    assert(!fs.existsSync(path.join(tree, '.git')));
    const output = path.join(scratch, 'release');
    quietly(() => stageRelease(tree, output));
    const manifest = verifyRelease(output);
    assert.equal(manifest.sourceCommit, commit);
    assert.notEqual(manifest.sourceCommit, above);
    assert.deepEqual(manifest.modifiedFiles, []);
    assert.equal(Object.keys(manifest.files).length, sourceFiles.length + runtimeFiles.length);
    // The service reads this value as REDACTED_NODE_RELEASE (src/v2/nodeConfig.ts).
    assert.match(manifest.sourceCommit, /^[0-9a-f]{7,64}$/);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('a tree that is no checkout and names no commit is refused, whatever stands in the commit file', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-package-'));
  try {
    fs.mkdirSync(path.join(scratch, 'package', 'packaging'), { recursive: true });
    const stage = (tree, name) => quietly(() => stageRelease(tree, path.join(scratch, name)));
    // A checkout copied without its .git still holds the placeholder git archive would have filled in.
    assert.equal(fs.readFileSync(path.join(repository, 'packaging', 'SOURCE_COMMIT'), 'utf8'), '$Format:%H$\n');
    const refused = /is no git checkout, and packaging\/SOURCE_COMMIT names no commit/;
    const withoutFile = unpackedPackage(scratch);
    assert.throws(() => stage(withoutFile, 'none'), refused);
    let attempt = 0;
    for (const content of ['$Format:%H$\n', '', '\n', '0123456789abcdef', `${'0123456789abcdef'.repeat(2)}01234567\n0123456789abcdef0123456789abcdef01234567\n`,
      '0123456789ABCDEF0123456789ABCDEF01234567\n', `${'0123456789abcdef'.repeat(2)}012345678\n`, 'not a commit at all\n']) {
      fs.writeFileSync(path.join(withoutFile, 'packaging', 'SOURCE_COMMIT'), content);
      assert.throws(() => stage(withoutFile, `refused-${attempt++}`), refused, JSON.stringify(content));
    }
    // Nothing was staged by any refusal.
    assert.deepEqual(fs.readdirSync(scratch).filter((name) => name.startsWith('refused-') || name === 'none'), []);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});
