const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

// Node edition of relayer-release/release.cjs. The source list is every file
// the service (src/api.ts), the bootstrap's own checks and the operator tool
// (src/v2/node/cli.ts) load; release.test.cjs proves it equals their import
// closure, so a module can never be missing from a release (launch kit R8:
// the earlier list lacked src/v2/feePolicy.ts).
const sourceFiles = [
  'package.json', 'package-lock.json', 'tsconfig.json',
  'src/api.ts', 'src/security.ts',
  'src/v2/api.ts', 'src/v2/chain.ts', 'src/v2/clientKeys.ts', 'src/v2/endpoints.ts', 'src/v2/failedIntents.ts', 'src/v2/feePolicy.ts', 'src/v2/indexMode.ts',
  'src/v2/metrics.ts',
  'src/v2/nodeApi.ts', 'src/v2/nodeConfig.ts', 'src/v2/nodeService.ts', 'src/v2/pinnedQuery.ts', 'src/v2/proxyMode.ts',
  'src/v2/registrationSponsorship.ts', 'src/v2/relayApi.ts', 'src/v2/relayPolicy.ts', 'src/v2/relayer.ts', 'src/v2/routes.ts',
  'src/v2/types.ts',
  'src/v2/node/admission.ts', 'src/v2/node/attestation.ts', 'src/v2/node/chain.ts', 'src/v2/node/churn.ts', 'src/v2/node/cli.ts',
  'src/v2/node/confirm.ts', 'src/v2/node/contract.ts',
  'src/v2/node/heartbeat.ts', 'src/v2/node/knownRoot.ts', 'src/v2/node/rejectVotes.ts', 'src/v2/node/shieldGate.ts', 'src/v2/node/state.ts',
  'src/v2/screening/addresses.ts', 'src/v2/screening/agreeingSources.ts', 'src/v2/screening/depositSources.ts', 'src/v2/screening/errors.ts',
  'src/v2/screening/fundingSources.ts',
  'src/v2/screening/holdBack.ts', 'src/v2/screening/log.ts', 'src/v2/screening/memo.ts', 'src/v2/screening/ownFunds.ts',
  'src/v2/screening/ownFundsShadow.ts',
  'src/v2/screening/ozone.ts', 'src/v2/screening/provider.ts', 'src/v2/screening/proxyDialect.ts',
  'src/v2/screening/relayScreening.ts', 'src/v2/screening/returnToSender.ts', 'src/v2/screening/screener.ts', 'src/v2/screening/shieldSenders.ts',
  'src/v2/screening/snapshot.ts',
  'src/v2/screening/snapshotCache.ts', 'src/v2/screening/targets.ts', 'src/v2/screening/thornodePrices.ts', 'src/v2/screening/thornodeSwapQueue.ts', 'src/v2/screening/twins.ts',
  'src/v2/screening/userPriced.ts',
  // The DAO's own-funds contract policy, as data (pass 14; the operator may replace its user-priced section: REDACTED_USER_PRICED_CONTRACTS_FILE).
  'src/v2/screening/own-funds-contract-policy.json',
  'src/v2/screening/own-funds-contract-policy.pin.json',
  // Ozone's node client (ozone-next), vendored by scripts/vendor-ozone-client.mjs.
  'src/v2/screening/ozone-client/build.ts', 'src/v2/screening/ozone-client/canonical.ts',
  'src/v2/screening/ozone-client/chains.ts', 'src/v2/screening/ozone-client/client.ts',
  'src/v2/screening/ozone-client/crypto.ts', 'src/v2/screening/ozone-client/encoding.ts',
  'src/v2/screening/ozone-client/index.ts', 'src/v2/screening/ozone-client/response.ts',
  'src/v2/screening/ozone-client/snapshot.ts', 'src/v2/screening/ozone-client/verdict.ts',
];
const runtimeFiles = [
  'bootstrap.cjs', 'gas-policy.cjs', 'credential-policy.cjs', 'release.cjs', 'runtime.json',
  'install-linux.sh', 'start-relay.sh', 'verify-runtime.cjs', 'node-cli.cjs', 'redacted-node',
  'redacted-node@.service', 'redacted-node@.socket', 'nginx-private-api.conf', 'gas-policy.test.cjs', 'credential-policy.test.cjs',
  'submission-policy.cjs', 'submission-policy.test.cjs',
];
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const files = () => [...sourceFiles.map((file) => `source/${file}`), ...runtimeFiles];

function verifyRelease(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'release.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest.files).sort(), files().sort(), 'Unexpected release file list');
  for (const file of files()) {
    const target = path.join(directory, file);
    assert(fs.lstatSync(target).isFile(), 'Release file is not a regular file');
    assert.equal(sha256(target), manifest.files[file], `Changed release file: ${file}`);
  }
  return manifest;
}

// The manifest binds the source and packaging files only; the Node.js runtime
// and node_modules come from install-linux.sh. Root runs this release
// (redacted-node) and the service runs it, so no account but root may be able
// to change any of it: every entry is owned by root and neither group- nor
// world-writable, and so is the release directory and every directory above
// it (whoever can write one of those can swap the release). Symbolic links
// are checked for their owner only (their mode means nothing). Audit: an
// install as the service account left runtime/ and node_modules writable by
// it, and root then ran them.
function assertRootOwnedRelease(directory, { lstat = fs.lstatSync, readdir = fs.readdirSync, realpath = fs.realpathSync } = {}) {
  const root = realpath(directory);
  const unsafe = (target) => {
    const stat = lstat(target);
    return stat.uid !== 0 || (!stat.isSymbolicLink() && (stat.mode & 0o022) !== 0);
  };
  const refuse = (what) => `Release: ${what} must be owned by root and writable by no other account (install the release as root)`;
  for (let dir = root; ; dir = path.dirname(dir)) {
    assert(!unsafe(dir), refuse(dir));
    if (path.dirname(dir) === dir) break;
  }
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    for (const entry of readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      assert(!unsafe(target), refuse(path.relative(root, target)));
      if (entry.isDirectory()) pending.push(target);
    }
  }
}

// What the source tree says about itself: its commit, and the source files changed since. A git checkout asks
// git. The unpacked package of packaging/make-dist.sh is a `git archive` of one commit: it has no .git, and
// packaging/SOURCE_COMMIT, which git archive fills in (export-subst, .gitattributes), names that commit.
// The commit becomes REDACTED_NODE_RELEASE, which GET /node publishes, so a tree that names none is refused,
// and a repository that merely lies above the unpacked package is never asked.
const SOURCE_COMMIT_FILE = 'packaging/SOURCE_COMMIT';
function sourceIdentity(source) {
  if (fs.existsSync(path.join(source, '.git'))) {
    return {
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(),
      modifiedFiles: execFileSync('git', ['diff', 'HEAD', '--name-only', '--', ...sourceFiles], {
        cwd: source, encoding: 'utf8',
      }).trim().split('\n').filter(Boolean),
    };
  }
  const file = path.join(source, SOURCE_COMMIT_FILE);
  const recorded = fs.existsSync(file) && fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8').trim() : '';
  assert(/^[0-9a-f]{40}$/.test(recorded),
    `Source: ${source} is no git checkout, and ${SOURCE_COMMIT_FILE} names no commit (stage from a checkout or from the unpacked package of make-dist.sh)`);
  // The package is the commit's files, checked by its checksum before it was unpacked; nothing here can tell
  // whether one was edited since, so none is reported as modified.
  return { sourceCommit: recorded, modifiedFiles: [] };
}

// `source`: a git checkout of this repository, or the unpacked package of make-dist.sh.
// `runtimePath`: the operator's own runtime.json (default: the template next to
// this file, which the bootstrap refuses until its placeholders are filled).
function stageRelease(source, output, runtimePath = path.join(__dirname, 'runtime.json')) {
  source = fs.realpathSync(source);
  output = path.resolve(output);
  assert(!fs.existsSync(output), 'Release output already exists; never overwrite a release');
  const { sourceCommit, modifiedFiles } = sourceIdentity(source);
  fs.mkdirSync(output, { recursive: true, mode: 0o755 });
  for (const file of sourceFiles) {
    const original = path.join(source, file);
    assert(fs.lstatSync(original).isFile(), 'Source must be a regular file');
    fs.mkdirSync(path.dirname(path.join(output, 'source', file)), { recursive: true });
    fs.copyFileSync(original, path.join(output, 'source', file), fs.constants.COPYFILE_EXCL);
  }
  for (const file of runtimeFiles) {
    const from = file === 'runtime.json' ? runtimePath : path.join(__dirname, file);
    fs.copyFileSync(from, path.join(output, file), fs.constants.COPYFILE_EXCL);
  }
  for (const file of ['install-linux.sh', 'start-relay.sh', 'redacted-node']) fs.chmodSync(path.join(output, file), 0o755);
  const manifest = {
    sourceCommit, modifiedFiles, node: '22.23.3', npm: '10.9.9',
    files: Object.fromEntries(files().map((file) => [file, sha256(path.join(output, file))])),
  };
  fs.writeFileSync(path.join(output, 'release.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o644 });
  verifyRelease(output);
  console.log(JSON.stringify({ release: output, sourceCommit, modifiedFiles, manifestSha256: sha256(path.join(output, 'release.json')) }));
}
if (require.main === module) {
  assert([4, 5].includes(process.argv.length), 'Usage: node release.cjs SOURCE_DIR NEW_RELEASE_DIR [RUNTIME_JSON] (SOURCE_DIR: a git checkout or the unpacked package)');
  stageRelease(process.argv[2], process.argv[3], process.argv[4]);
}
module.exports = { verifyRelease, stageRelease, assertRootOwnedRelease, sourceFiles, runtimeFiles };
