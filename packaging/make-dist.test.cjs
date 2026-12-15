const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync, spawnSync } = require('node:child_process');

// packaging/make-dist.sh builds the package operators download from one commit: the tarball (git archive), its
// SHA256SUMS, RELEASE.json and QUICKSTART.md. The same commit gives the same bytes, the tarball holds the
// commit's files and nothing else, and what only exists on a maintainer's machine (.env, keys, node_modules,
// uncommitted edits) never gets in.
const repository = path.resolve(__dirname, '..');
const script = path.join(__dirname, 'make-dist.sh');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-dist-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

// No GIT_* variable of the caller (a hook's GIT_DIR, say) steers the repositories used here.
const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))), ...extra });
const git = (cwd, args, extra = {}) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd, encoding: 'utf8', env: cleanEnv(extra), maxBuffer: 1 << 28 });
const makeDist = (scriptPath, args, { cwd = os.tmpdir(), env = {}, umask } = {}) => spawnSync(
  umask ? 'sh' : 'bash', umask ? ['-c', `umask ${umask} && exec bash "$0" "$@"`, scriptPath, ...args] : [scriptPath, ...args],
  { cwd, encoding: 'utf8', env: cleanEnv(env), timeout: 120_000 });
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// A reader for what git archive writes (ustar headers, pax headers for the commit and for long paths), with the
// header checksums verified, so that the checks below read the file itself and not a listing of it.
const readTar = (compressed) => {
  const buffer = zlib.gunzipSync(compressed);
  const field = (header, start, length) => header.toString('latin1', start, start + length).replace(/\0[\s\S]*$/, '');
  const octal = (header, start, length) => parseInt(field(header, start, length).trim() || '0', 8);
  const records = (data) => {
    const found = {};
    for (let offset = 0; offset < data.length;) {
      const space = data.indexOf(0x20, offset);
      const length = parseInt(data.toString('latin1', offset, space), 10);
      const record = data.toString('utf8', space + 1, offset + length - 1);
      found[record.slice(0, record.indexOf('='))] = record.slice(record.indexOf('=') + 1);
      offset += length;
    }
    return found;
  };
  const entries = [];
  let global = {};
  let pending = {};
  for (let offset = 0; offset + 512 <= buffer.length;) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    let sum = 0;
    header.forEach((byte, index) => { sum += index >= 148 && index < 156 ? 0x20 : byte; });
    assert.equal(sum, octal(header, 148, 8), 'the tar header checksum');
    const size = octal(header, 124, 12);
    const type = field(header, 156, 1) || '0';
    const data = Buffer.from(buffer.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'g') { global = { ...global, ...records(data) }; continue; }
    if (type === 'x') { pending = records(data); continue; }
    const prefix = field(header, 345, 155);
    entries.push({
      path: pending.path ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100)), type, size, data,
      mode: octal(header, 100, 8), uid: octal(header, 108, 8), gid: octal(header, 116, 8), mtime: Number(pending.mtime ?? octal(header, 136, 12)),
      uname: field(header, 265, 32), gname: field(header, 297, 32),
    });
    pending = {};
  }
  return { entries, global };
};
const treeEntries = (dir, commit) => git(dir, ['ls-tree', '-r', '-t', '-z', commit]).split('\0').filter(Boolean).map((line) => {
  const [meta, file] = line.split('\t');
  const [mode, type, sha] = meta.split(' ');
  return { mode, type, sha, path: file };
});
const gitObjectId = (data) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data])).digest('hex');
// G7 review 2: the repository's reports/ (the audit runs and their logs) stays out of the package where the commit's .gitattributes says
// `/reports export-ignore`; nothing else is dropped.
const reportsIgnored = (dir, commit) => {
  const attributes = spawnSync('git', ['show', `${commit}:.gitattributes`], { cwd: dir, encoding: 'utf8', env: cleanEnv() });
  return attributes.status === 0 && attributes.stdout.split('\n').includes('/reports export-ignore');
};
const expectedPaths = (dir, commit, prefix) => {
  const skip = reportsIgnored(dir, commit);
  return [`${prefix}/`, ...treeEntries(dir, commit).filter((entry) => !(skip && (entry.path === 'reports' || entry.path.startsWith('reports/'))))
    .map((entry) => `${prefix}/${entry.path}${entry.type === 'tree' ? '/' : ''}`)].sort(byteOrder);
};

// A small repository shaped like this one where the script reads: the installer's pin, the reviewed proxy
// build, the quickstart, and the commit record that git archive fills in. Every commit has the same date.
const BUILD = '75f4397f58d8d46b690291e8189581f13765139cf9ad1e447a6102b8bede446f';
const COMMIT_DATE = '2026-01-02T03:04:05+01:00';
const baseFiles = () => ({
  '.gitignore': '.env\n/node_modules\n/dist\n*.key\n',
  '.gitattributes': 'packaging/SOURCE_COMMIT export-subst\n',
  'packaging/SOURCE_COMMIT': '$Format:%H$\n',
  'packaging/install-linux.sh': '#!/usr/bin/env bash\nnode_version=22.9.9\nnpm_version=10.9.9\n',
  'packaging/runtime.json': `${JSON.stringify({ env: { REDACTED_NODE_PROXY_CODE_CHECKSUM: BUILD } }, null, 4)}\n`,
  'src/v2/node/contract.ts': `export const K_NETWORK_REVIEWED_BUILD = '${BUILD}'\n`,
  'docs/QUICKSTART.md': '# Quickstart\n',
  '.env.example': 'PORT=1\n',
  'README.md': 'readme\n',
});
let repositories = 0;
const makeRepository = (changes = {}) => {
  const dir = path.join(scratch, `repository-${repositories++}`);
  fs.mkdirSync(path.join(dir, 'packaging'), { recursive: true });
  git(dir, ['init', '-q', '.']);
  const files = { ...baseFiles(), ...changes };
  for (const [file, content] of Object.entries(files)) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  fs.copyFileSync(script, path.join(dir, 'packaging', 'make-dist.sh'));
  git(dir, ['add', '-A']);
  // What the test commits on purpose is committed even where .gitignore would keep it out.
  for (const file of Object.keys(changes).filter((name) => changes[name] !== null)) git(dir, ['add', '-f', '--', file]);
  git(dir, ['commit', '-q', '--no-verify', '-m', 'package'], { GIT_AUTHOR_DATE: COMMIT_DATE, GIT_COMMITTER_DATE: COMMIT_DATE });
  return { dir, script: path.join(dir, 'packaging', 'make-dist.sh'), commit: git(dir, ['rev-parse', 'HEAD']).trim() };
};
const COMMIT_SECONDS = Date.UTC(2026, 0, 2, 2, 4, 5) / 1000;

// The package of this repository's HEAD, built once for the tests that read it; a second copy, built in other
// conditions, for the one that compares them.
const headPackage = (() => {
  let built;
  return () => {
    if (built) return built;
    const head = git(repository, ['rev-parse', 'HEAD']).trim();
    const short = head.slice(0, 7);
    const out = path.join(scratch, 'head-one');
    const run = makeDist(script, ['HEAD', out]);
    assert.equal(run.status, 0, run.stderr);
    built = { head, short, prefix: `redacted-node-${short}`, tarball: `redacted-node-${short}.tar.gz`, out, stdout: run.stdout };
    return built;
  };
})();
const read = (dir, name) => fs.readFileSync(path.join(dir, name));

test('the package of a commit is the same bytes every time, whatever the time zone, umask, working directory or spelling of the commit', () => {
  const { head, tarball, out } = headPackage();
  const other = path.join(scratch, 'head-two');
  const run = makeDist(script, [head, other], { cwd: repository, env: { TZ: 'Pacific/Auckland', LANG: 'de_DE.UTF-8' }, umask: '077' });
  assert.equal(run.status, 0, run.stderr);
  const names = [tarball, 'SHA256SUMS', 'RELEASE.json', 'QUICKSTART.md'];
  assert.deepEqual(fs.readdirSync(out).sort(), [...names].sort());
  assert.deepEqual(fs.readdirSync(other).sort(), [...names].sort());
  for (const name of names) assert(read(out, name).equals(read(other, name)), `${name} is the same bytes`);
  // The same tree, message and dates in another repository on another path are the same commit and the same package.
  const a = makeRepository();
  const b = makeRepository();
  assert.equal(a.commit, b.commit);
  assert.equal(makeDist(a.script, [a.commit, path.join(scratch, 'twin-a')]).status, 0);
  assert.equal(makeDist(b.script, ['HEAD', path.join(scratch, 'twin-b')], { env: { TZ: 'Asia/Kolkata' } }).status, 0);
  for (const name of fs.readdirSync(path.join(scratch, 'twin-a'))) {
    assert(read(path.join(scratch, 'twin-a'), name).equals(read(path.join(scratch, 'twin-b'), name)), `${name} of twin repositories`);
  }
});

test('the tarball holds exactly the commit\'s files under one prefix, sorted, with the commit\'s time, root as owner and nothing writable by group or others', () => {
  const { head, short, prefix, tarball, out } = headPackage();
  assert.match(tarball, /^redacted-node-[0-9a-f]{7}\.tar\.gz$/);
  const { entries, global } = readTar(read(out, tarball));
  assert.equal(global.comment, head, 'git archive names the commit it archived');
  const tree = treeEntries(repository, head);
  assert.deepEqual(entries.map((entry) => entry.path), expectedPaths(repository, head, prefix), 'the commit\'s tree, in byte order');
  const commitTime = Number(git(repository, ['show', '-s', '--format=%ct', head]).trim());
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (const entry of entries) {
    assert.equal(entry.mtime, commitTime, `${entry.path}: the commit's time, never now`);
    assert.deepEqual([entry.uid, entry.gid, entry.uname, entry.gname], [0, 0, 'root', 'root'], entry.path);
    assert.equal(entry.mode & 0o022, 0, `${entry.path} is writable by group or others`);
  }
  // G7 review 2: where this repository's reports/ is in the commit, it is not in the package (the public repository has none).
  assert.ok(reportsIgnored(repository, head), 'the commit\'s .gitattributes keeps reports/ out');
  assert.deepEqual(entries.filter((entry) => entry.path === `${prefix}/reports/` || entry.path.startsWith(`${prefix}/reports/`)), [], 'no report in the package');
  for (const item of tree.filter((entry) => entry.type === 'blob' && !entry.path.startsWith('reports/'))) {
    const entry = byPath.get(`${prefix}/${item.path}`);
    assert.equal(entry.type, '0', `${item.path} is a regular file`);
    assert.equal(entry.mode, item.mode === '100755' ? 0o755 : 0o644, `${item.path}: the mode git has`);
    // Every file is the commit's blob, byte for byte: the one exception is the file that carries the commit.
    if (item.path !== 'packaging/SOURCE_COMMIT') assert.equal(gitObjectId(entry.data), item.sha, `${item.path} is the commit's`);
  }
  assert.equal(byPath.get(`${prefix}/packaging/SOURCE_COMMIT`).data.toString(), `${head}\n`, 'the package names its commit');
  assert.equal(short.length, 7);
  // What stays on a maintainer's machine is not in the commit, and so not in the package.
  assert.equal(git(repository, ['ls-files', '-ci', '--exclude-standard']).trim(), '', 'no tracked file that .gitignore names');
  const names = entries.map((entry) => entry.path.slice(prefix.length + 1));
  for (const name of names) {
    assert(!/(^|\/)(\.env|\.env\.(?!example$)[^/]*|[^/]*\.(key|pem|p12|pfx|zkey|wasm)|\.DS_Store|node_modules|\.git|dist|\.artifacts)(\/|$)/i.test(name), name);
  }
  assert(names.includes('.env.example') && names.includes('docs/QUICKSTART.md'), 'the template and the quickstart are in');
});

test('RELEASE.json, SHA256SUMS and QUICKSTART.md say what the commit and the tarball are', () => {
  const { head, prefix, tarball, out } = headPackage();
  const release = JSON.parse(read(out, 'RELEASE.json').toString());
  assert.deepEqual(Object.keys(release), ['commit', 'commitDate', 'tarball', 'tarballSha256', 'nodejs', 'proxyBuildChecksum']);
  const commitTime = Number(git(repository, ['show', '-s', '--format=%ct', head]).trim());
  assert.equal(release.commit, head);
  assert.equal(release.commitDate, new Date(commitTime * 1000).toISOString().replace('.000Z', 'Z'), 'the date of the commit, in UTC');
  assert.equal(release.tarball, tarball);
  assert.equal(release.tarballSha256, sha256(read(out, tarball)));
  assert.equal(read(out, 'SHA256SUMS').toString(), `${release.tarballSha256}  ${tarball}\n`);
  assert.equal(read(out, 'RELEASE.json').toString(), `${JSON.stringify(release, null, 2)}\n`);
  // The Node.js version is the installer's pin and the proxy build is the one the node pins, as the commit has them.
  const blob = (file) => git(repository, ['show', `${head}:${file}`]);
  assert.equal(release.nodejs, blob('packaging/install-linux.sh').match(/^node_version=(\S+)$/m)[1]);
  assert.equal(release.proxyBuildChecksum, blob('src/v2/node/contract.ts').match(/^export const K_NETWORK_REVIEWED_BUILD = '([0-9a-f]{64})'/m)[1]);
  assert.equal(release.proxyBuildChecksum, JSON.parse(blob('packaging/runtime.json')).env.REDACTED_NODE_PROXY_CODE_CHECKSUM);
  assert.equal(read(out, 'QUICKSTART.md').toString(), blob('docs/QUICKSTART.md'));
  const { entries } = readTar(read(out, tarball));
  assert(entries.find((entry) => entry.path === `${prefix}/docs/QUICKSTART.md`).data.equals(read(out, 'QUICKSTART.md')), 'the copy next to the tarball is the one inside');
  for (const name of fs.readdirSync(out)) assert.equal(fs.statSync(path.join(out, name)).mode & 0o777, 0o644, name);
  // The checksum file reads with the tool operators use, where it is installed.
  if (spawnSync('sha256sum', ['--version']).status === 0) {
    const check = spawnSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: out, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stdout + check.stderr);
  }
});

test('an operator unpacks the package and stages a release from it: the commit, the pinned Node.js and no file another account can write', () => {
  const { head, prefix, tarball, out } = headPackage();
  const unpacked = path.join(scratch, 'unpacked');
  fs.mkdirSync(unpacked);
  // -p: modes exactly as archived, which is what root gets from tar (an ordinary user's umask would hide a loose mode).
  const extract = spawnSync('tar', ['-xzpf', path.join(out, tarball), '-C', unpacked], { encoding: 'utf8' });
  assert.equal(extract.status, 0, extract.stderr);
  const tree = path.join(unpacked, prefix);
  assert(!fs.existsSync(path.join(tree, '.git')), 'a git archive has no .git');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => [path.join(dir, entry.name), ...(entry.isDirectory() ? walk(path.join(dir, entry.name)) : [])]);
  assert.deepEqual(walk(tree).filter((file) => fs.lstatSync(file).mode & 0o022), [], 'nothing unpacked is writable by group or others');
  const release = path.join(unpacked, 'release');
  const staged = spawnSync(process.execPath, [path.join(tree, 'packaging', 'release.cjs'), tree, release, path.join(tree, 'packaging', 'runtime.json')], { encoding: 'utf8' });
  assert.equal(staged.status, 0, staged.stderr);
  const { verifyRelease, sourceFiles, runtimeFiles } = require(path.join(tree, 'packaging', 'release.cjs'));
  const manifest = verifyRelease(release);
  assert.equal(manifest.sourceCommit, head);
  assert.deepEqual(manifest.modifiedFiles, []);
  assert.equal(manifest.node, JSON.parse(read(out, 'RELEASE.json').toString()).nodejs, 'the release records the Node.js version RELEASE.json names');
  assert.equal(Object.keys(manifest.files).length, sourceFiles.length + runtimeFiles.length);
  assert.deepEqual(walk(release).filter((file) => fs.lstatSync(file).mode & 0o022), [], 'nothing staged is writable by group or others');
  assert.equal(fs.statSync(path.join(release, 'install-linux.sh')).mode & 0o777, 0o755);
});

test('what only exists on the maintainer\'s machine never gets into the package: .env files, keys, node_modules, builds, notes and uncommitted edits', () => {
  const { dir, script: scriptPath, commit } = makeRepository();
  const decoys = {
    '.env': 'RELAYER_KEY=secret\n', '.env.production': 'RELAYER_KEY=secret\n', 'relayer.key': `${'a'.repeat(64)}\n`, 'relayer-2.key': `${'b'.repeat(64)}\n`,
    'attestation.key': `${'c'.repeat(64)}\n`, 'operator.key': `${'d'.repeat(64)}\n`, 'node_modules/left-pad/index.js': 'x\n', 'dist/tsconfig.tsbuildinfo': '{}\n',
    '.DS_Store': 'x', 'notes.local.md': 'private\n', 'runtime.json': '{"expectedRelayerAddress":"thor1mine"}\n', 'release/release.json': '{}\n', 'docs/draft.md': 'x\n',
  };
  for (const [file, content] of Object.entries(decoys)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
  fs.writeFileSync(path.join(dir, 'README.md'), 'an uncommitted edit\n');
  fs.writeFileSync(path.join(dir, 'docs', 'QUICKSTART.md'), 'a staged edit\n');
  git(dir, ['add', 'docs/QUICKSTART.md']);
  const out = path.join(scratch, 'decoys-out');
  const run = makeDist(scriptPath, [commit, out]);
  assert.equal(run.status, 0, run.stderr);
  const prefix = `redacted-node-${commit.slice(0, 7)}`;
  const { entries } = readTar(read(out, `${prefix}.tar.gz`));
  assert.deepEqual(entries.map((entry) => entry.path), expectedPaths(dir, commit, prefix));
  const names = entries.map((entry) => entry.path.slice(prefix.length + 1));
  for (const file of Object.keys(decoys)) assert(!names.includes(file), `${file} stays out`);
  for (const directory of ['node_modules/', 'dist/', 'release/']) assert(!names.includes(directory), `${directory} stays out`);
  const body = (file) => entries.find((entry) => entry.path === `${prefix}/${file}`).data.toString();
  assert.equal(body('README.md'), 'readme\n', 'the committed file, not the edit');
  assert.equal(body('docs/QUICKSTART.md'), '# Quickstart\n');
  assert.equal(read(out, 'QUICKSTART.md').toString(), '# Quickstart\n');
  // The commit's own date, in UTC, on the record and on every entry.
  assert.equal(JSON.parse(read(out, 'RELEASE.json').toString()).commitDate, '2026-01-02T02:04:05Z');
  for (const entry of entries) assert.equal(entry.mtime, COMMIT_SECONDS, entry.path);
  assert.equal(body('packaging/SOURCE_COMMIT'), `${commit}\n`);
  assert.deepEqual(JSON.parse(read(out, 'RELEASE.json').toString()), {
    commit, commitDate: '2026-01-02T02:04:05Z', tarball: `${prefix}.tar.gz`, tarballSha256: sha256(read(out, `${prefix}.tar.gz`)), nodejs: '22.9.9', proxyBuildChecksum: BUILD,
  });
});

test('a commit that holds an .env file, a key file or a build directory is refused, and nothing is left behind', () => {
  for (const file of ['.env', '.env.local', '.env.production', 'config/relayer.key', 'keys/attestation.pem', 'ceremony/circuit.zkey', 'proving/circuit.wasm', 'dist/index.js',
    'node_modules/a/b.js', 'src/.DS_Store', 'RELAYER.KEY']) {
    const { script: scriptPath, commit } = makeRepository({ [file]: 'x\n' });
    const out = path.join(scratch, `refused-${repositories}`);
    const run = makeDist(scriptPath, [commit, out]);
    assert.equal(run.status, 1, `${file}: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /holds files that stay on a machine, and none goes into a package/, file);
    assert(run.stderr.includes(file), `${file} is named`);
    assert(!fs.existsSync(out), `${file}: no output directory left behind`);
  }
  // .env.example is the template and goes in (the base repository has one); an empty output directory the caller made stays.
  const { script: scriptPath, commit } = makeRepository();
  const empty = path.join(scratch, 'empty-out');
  fs.mkdirSync(empty);
  assert.equal(makeDist(scriptPath, [commit, empty]).status, 0);
  const refusing = makeRepository({ '.env': 'x\n' });
  const mine = path.join(scratch, 'mine-out');
  fs.mkdirSync(mine);
  assert.equal(makeDist(refusing.script, [refusing.commit, mine]).status, 1);
  assert.deepEqual(fs.readdirSync(mine), [], 'a directory the caller made is left empty, with no scratch directory in it');
});

test('a commit that would give an unusable package is refused, and says why', () => {
  const refuse = (changes, pattern, label) => {
    const { script: scriptPath, commit } = makeRepository(changes);
    const out = path.join(scratch, `unusable-${repositories}`);
    const run = makeDist(scriptPath, [commit, out]);
    assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, pattern, label);
    assert(!fs.existsSync(out), `${label}: nothing written`);
  };
  refuse({ 'docs/QUICKSTART.md': null }, /docs\/QUICKSTART\.md is not in/, 'no quickstart');
  refuse({ 'packaging/install-linux.sh': '#!/usr/bin/env bash\n' }, /the Node\.js version the installer pins: packaging\/install-linux\.sh has 0 matches/, 'no pin');
  refuse({ 'packaging/install-linux.sh': 'node_version=22.9.9\nnode_version=22.9.8\n' }, /has 2 matches/, 'two pins');
  refuse({ 'packaging/install-linux.sh': 'node_version=22.9\n' }, /has 0 matches/, 'a pin that is no version');
  refuse({ 'packaging/install-linux.sh': null }, /packaging\/install-linux\.sh is not in/, 'no installer');
  refuse({ 'src/v2/node/contract.ts': 'export const K_NETWORK_REVIEWED_BUILD = \'abc\'\n' }, /K_NETWORK_REVIEWED_BUILD: src\/v2\/node\/contract\.ts has 0 matches/, 'no reviewed build');
  refuse({ 'packaging/runtime.json': `${JSON.stringify({ env: { REDACTED_NODE_PROXY_CODE_CHECKSUM: 'f'.repeat(64) } }, null, 4)}\n` },
    /packaging\/runtime\.json pins another proxy build than K_NETWORK_REVIEWED_BUILD/, 'a template that pins another build');
  refuse({ 'packaging/SOURCE_COMMIT': null }, /would not name its commit/, 'no commit record');
  refuse({ '.gitattributes': null }, /would not name its commit/, 'no export-subst attribute');
  // This repository's own .git/info/attributes (nothing in the commit) could drop files from the archive: the
  // archive must be exactly the commit's tree, so such a package is refused.
  const { dir, script: scriptPath, commit } = makeRepository();
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), 'README.md export-ignore\n');
  const out = path.join(scratch, 'dropped-out');
  const run = makeDist(scriptPath, [commit, out]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /is not the commit's tree/);
  assert(!fs.existsSync(out), 'nothing written');
});

test('G7 review 2: reports/ stays out of the package exactly where the commit\'s .gitattributes says `/reports export-ignore`; any other drop is refused', () => {
  const reports = { 'reports/final-audit/run-1.log': 'a run\n', 'reports/final-audit/notes.md': 'notes\n', 'src/reports/kept.txt': 'not the top-level reports\n' };
  const paths = (repo, out) => {
    const run = makeDist(repo.script, [repo.commit, out]);
    assert.equal(run.status, 0, run.stderr);
    const prefix = `redacted-node-${repo.commit.slice(0, 7)}`;
    return { prefix, names: readTar(read(out, `${prefix}.tar.gz`)).entries.map((entry) => entry.path) };
  };
  // With the attribute: everything of the commit but reports/.
  const ignored = makeRepository({ ...reports, '.gitattributes': 'packaging/SOURCE_COMMIT export-subst\n/reports export-ignore\n' });
  const without = paths(ignored, path.join(scratch, 'reports-ignored'));
  assert.deepEqual(without.names, expectedPaths(ignored.dir, ignored.commit, without.prefix));
  assert.ok(!without.names.some((name) => name.startsWith(`${without.prefix}/reports/`)), 'no report');
  assert.ok(without.names.includes(`${without.prefix}/src/reports/kept.txt`) && without.names.includes(`${without.prefix}/README.md`), 'the rest stays');
  assert.equal(without.names.length, treeEntries(ignored.dir, ignored.commit).length + 1 - 4, 'the prefix and the commit\'s entries but reports/, reports/final-audit/ and its two files');
  // Without it (an older commit): the whole tree, reports/ too, as before.
  const kept = makeRepository(reports);
  const all = paths(kept, path.join(scratch, 'reports-kept'));
  assert.deepEqual(all.names, [`${all.prefix}/`, ...treeEntries(kept.dir, kept.commit).map((entry) => `${all.prefix}/${entry.path}${entry.type === 'tree' ? '/' : ''}`)].sort(byteOrder));
  assert.ok(all.names.includes(`${all.prefix}/reports/final-audit/run-1.log`));
  // Any other export-ignore, in the commit or in this repository's own attributes, and one that takes reports/ back in, are refused.
  const refused = (repo, label) => {
    const out = path.join(scratch, `reports-refused-${repositories}-${label}`);
    const run = makeDist(repo.script, [repo.commit, out]);
    assert.equal(run.status, 1, `${label}: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /is not the commit's tree/, label);
    assert(!fs.existsSync(out), `${label}: nothing written`);
  };
  refused(makeRepository({ ...reports, '.gitattributes': 'packaging/SOURCE_COMMIT export-subst\n/reports export-ignore\nREADME.md export-ignore\n' }), 'another-in-commit');
  refused(makeRepository({ ...reports, '.gitattributes': 'packaging/SOURCE_COMMIT export-subst\n/src export-ignore\n' }), 'src-in-commit');
  const local = makeRepository({ ...reports, '.gitattributes': 'packaging/SOURCE_COMMIT export-subst\n/reports export-ignore\n' });
  fs.mkdirSync(path.join(local.dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(local.dir, '.git', 'info', 'attributes'), '/reports -export-ignore\n');
  refused(local, 'taken-back-locally');
});

test('the arguments are checked first: a commit this repository has, a new or empty directory, and nothing but them', () => {
  const { script: scriptPath, commit } = makeRepository();
  const out = path.join(scratch, 'args-out');
  for (const args of [[], [commit], [commit, out, 'extra'], ['', out], [commit, ''], ['--output=/tmp/x', out]]) {
    const run = makeDist(scriptPath, args);
    assert.equal(run.status, 2, `${JSON.stringify(args)}: ${run.stderr}`);
    assert.match(run.stderr, /^usage: packaging\/make-dist\.sh <commit> <outdir>/);
  }
  const help = makeDist(scriptPath, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: packaging\/make-dist\.sh <commit> <outdir>/);
  const unknown = makeDist(scriptPath, ['0'.repeat(40), out]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /is not a commit of/);
  assert(!fs.existsSync(out));
  // A package is never overwritten: a directory that holds anything stays as it is, the earlier package included.
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'keep.txt'), 'mine\n');
  const busy = makeDist(scriptPath, [commit, out]);
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /is not empty \(a package is never overwritten/);
  assert.deepEqual(fs.readdirSync(out), ['keep.txt']);
  const file = path.join(scratch, 'a-file');
  fs.writeFileSync(file, 'x');
  assert.match(makeDist(scriptPath, [commit, file]).stderr, /exists and is not a directory/);
  const done = path.join(scratch, 'args-done');
  assert.equal(makeDist(scriptPath, [commit, done]).status, 0);
  assert.match(makeDist(scriptPath, [commit, done]).stderr, /is not empty/);
});

test('the readers above are live: a loose mode, an unsorted entry or a foreign owner would not pass', () => {
  // The tar reader checks what it reads: a header with a wrong checksum is refused.
  const { out, tarball } = headPackage();
  const tar = zlib.gunzipSync(read(out, tarball));
  const broken = Buffer.from(tar);
  broken[100] ^= 1;
  assert.throws(() => readTar(zlib.gzipSync(broken)), /tar header checksum/);
  // The pattern for local-only files catches each kind and spares the template.
  const pattern = /(^|\/)(\.env|\.env\.(?!example$)[^/]*|[^/]*\.(key|pem|p12|pfx|zkey|wasm)|\.DS_Store|node_modules|\.git|dist|\.artifacts)(\/|$)/i;
  for (const name of ['.env', 'a/.env.local', 'relayer.key', 'k/a.PEM', 'x/node_modules/y', 'dist/a', '.git/config', 'a/.DS_Store', 'c.zkey', 'c.wasm']) assert(pattern.test(name), name);
  for (const name of ['.env.example', '.gitignore', '.gitattributes', '.gitlab-ci.yml', 'src/v2/clientKeys.ts', 'docs/distribution.md', 'packaging/runtime.json']) assert(!pattern.test(name), name);
  assert(byteOrder('a-b/x', 'a/x') < 0 && byteOrder('src/v2/node/z', 'src/v2/nodeApi.ts') < 0 && byteOrder('B', 'a') < 0);
  // Git's default tar.umask (0002) leaves every entry group-writable: the script's setting is what prevents it.
  const loose = execFileSync('git', ['-c', 'tar.umask=0002', 'archive', '--format=tar', 'HEAD'], { cwd: repository, env: cleanEnv(), maxBuffer: 1 << 28 });
  assert(readTar(zlib.gzipSync(loose)).entries.some((entry) => entry.mode & 0o020), 'without tar.umask 0022 entries are group-writable');
});
