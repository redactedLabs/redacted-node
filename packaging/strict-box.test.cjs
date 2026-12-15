const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { importClosure } = require('./hops-release.cjs');
const { checkSettings } = require('./hops-bootstrap.cjs');

// packaging/strict-box: the Strict node in a box. Docker, systemd and a real server are not here, so the box is tested as
// packaging/box is: its files as files, and its scripts' logic against stand-ins for the system (every system fact is a
// function or a command on the PATH that the test replaces). What only a server shows (Docker, systemd, a certificate, a
// mainnet state sync) is the guide's "Not tested here". THORNode's pruning flags ran on a local chain
// (packaging/strict-box/test/pruning-localnet.sh), and the node behind its socket against the local chain
// (packaging/strict-box/test/node-localnet.sh).
const repository = path.resolve(__dirname, '..');
const box = path.join(__dirname, 'strict-box');
const read = (name) => fs.readFileSync(path.join(box, name), 'utf8');
const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const hasTool = (name, args = ['--version']) => spawnSync(name, args, { stdio: 'ignore' }).status === 0;
const needsJq = hasTool('jq') ? {} : { skip: 'jq is not installed' };
const scratch = (body) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-box-'));
  try { return body(directory); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
};
const bash = (script, { env = {}, input } = {}) => spawnSync('bash', ['-c', script], { encoding: 'utf8', input: input ?? '', env: { ...process.env, ...env } });
// `install -o root -g root` as the test's own account: the ownership is dropped, everything else is install's.
const unprivileged = 'install() { local a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; command install "${a[@]}"; }';
const withInstall = (body) => `source ${q(path.join(box, 'install.sh'))}; ${unprivileged}; set +e; ${body}`;
const withGuard = (body) => `source ${q(path.join(box, 'disk-guard.sh'))}; ${unprivileged}; ${body}`;
const MINIMAL_LINE = /minimal\) export THORNODE_INDEX_EVENTS="([^"]+)"/;

// --- the files -----------------------------------------------------------------------------------------------------------------------------------

test('strict box: its files, the scripts parse and are executable, no file a package refuses', () => {
  const names = fs.readdirSync(box).filter((name) => name !== 'test').sort();
  assert.deepEqual(names, ['Caddyfile', 'README.md', 'disk-guard.sh', 'docker-compose.yml', 'hops.env.template', 'install.sh', 'nginx-hops.conf',
    'redacted-hops-diskguard.service', 'redacted-hops-diskguard.timer', 'redacted-hops-resync.service', 'redacted-hops-resync.timer', 'rolling-resync.sh',
    'snapshot.sh', 'thornode-start.sh']);
  const scripts = ['install.sh', 'disk-guard.sh', 'rolling-resync.sh', 'snapshot.sh', 'thornode-start.sh', ...fs.readdirSync(path.join(box, 'test')).map((name) => `test/${name}`)];
  for (const script of scripts) {
    assert.equal(spawnSync('bash', ['-n', path.join(box, script)]).status, 0, script);
    assert(read(script).startsWith('#!/usr/bin/env bash\n'), script);
    assert(!read(script).includes('\r'), script);
  }
  if (fs.existsSync(path.join(repository, '.git'))) {
    const listing = execFileSync('git', ['ls-files', '-s', '--', 'packaging/strict-box'], { cwd: repository, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    for (const line of listing) {
      const [meta, name] = line.split('\t');
      assert.equal(meta.split(' ')[0], name.endsWith('.sh') ? '100755' : '100644', name);
    }
  }
  const refused = /(^|\/)(\.env|\.env\.[^/]*|[^/]*\.(key|pem|p12|pfx|zkey|wasm)|\.DS_Store|node_modules|\.git|dist|\.artifacts)(\/|$)/i;
  for (const name of names) assert(!refused.test(name), name);
});

test('compose: THORNode and Caddy, pinned as the K box pins them, THORNode on this host only with the Strict history settings', { skip: !hasTool('ruby') && 'ruby is not installed' }, () => {
  const yaml = (file) => JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.load_file(ARGV[0]))', file], { encoding: 'utf8' }));
  const file = yaml(path.join(box, 'docker-compose.yml'));
  const kBox = yaml(path.join(__dirname, 'box', 'docker-compose.yml'));
  assert.equal(file.name, 'redacted-strict');
  assert.deepEqual(Object.keys(file.services), ['thornode', 'thornode-next', 'caddy']);
  const { thornode, caddy } = file.services;
  const next = file.services['thornode-next'];
  assert.equal(thornode.image, kBox.services.thornode.image, 'the THORNode the K box pins');
  assert.equal(caddy.image, kBox.services.caddy.image, 'the Caddy the K box pins');
  for (const service of [thornode, caddy]) {
    assert.match(service.image, /^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/);
    assert.equal(service.restart, 'unless-stopped');
  }
  assert.deepEqual(thornode.ports, ['127.0.0.1:27147:27147', '127.0.0.1:1317:1317']);
  assert.deepEqual(thornode.command, ['/bin/bash', '/box/thornode-start.sh']);
  assert(thornode.volumes.includes('./thornode-start.sh:/box/thornode-start.sh:ro'));
  assert.equal(thornode.environment.THOR_AUTO_STATE_SYNC_ENABLED, 'true');
  assert.equal(thornode.environment.THOR_AUTO_STATE_SYNC_BLOCK_BUFFER, '5000');
  assert.equal(thornode.environment.THOR_COSMOS_STATE_SYNC_SNAPSHOT_INTERVAL, '0');
  assert.deepEqual([thornode.environment.BOX_STATE_KEEP_RECENT, thornode.environment.BOX_MIN_RETAIN_BLOCKS, thornode.environment.BOX_INDEX_EVENTS],
    ['${BOX_STATE_KEEP_RECENT:-14400}', '${BOX_MIN_RETAIN_BLOCKS:-129600}', '${BOX_INDEX_EVENTS:-minimal}']);
  assert.equal(thornode.stop_grace_period, '2m', 'a clean stop: the disk guard relies on it');
  assert(thornode.mem_limit && thornode.cpus, 'resource limits');
  // The rolling resync's second THORNode: the same image, script and settings, its own data, its RPC at 27247 on this host, only under the profile.
  assert.deepEqual(next.profiles, ['resync']);
  assert.equal(next.image, thornode.image);
  assert.deepEqual(next.command, thornode.command);
  // The same settings, but for the light client's RPC servers: a fresh box checks against the gateway and two other providers that answer JSON-RPC over POST,
  // the rolling resync against this box's running THORNode first (2026-11-11: one gateway listed twice refused every snapshot after one timeout).
  const { THOR_TENDERMINT_STATE_SYNC_RPC_SERVERS: firstServers, ...firstRest } = thornode.environment;
  const { THOR_TENDERMINT_STATE_SYNC_RPC_SERVERS: nextServers, ...nextRest } = next.environment;
  assert.deepEqual(nextRest, firstRest);
  assert.equal(firstServers, '${BOX_STATE_SYNC_RPC_SERVERS:-https://gateway.liquify.com/chain/thorchain_rpc,https://rpc.rujira.network,https://thorchain.ibs.team/rpc}');
  assert.equal(nextServers, '${BOX_RESYNC_RPC_SERVERS:-http://thornode:27147,https://gateway.liquify.com/chain/thorchain_rpc,https://rpc.rujira.network}');
  assert.deepEqual(next.ports, ['127.0.0.1:27247:27147']);
  assert(next.volumes.includes('${BOX_DATA:?set BOX_DATA in .env}/thornode-next:/root/.thornode') && next.volumes.includes('./thornode-start.sh:/box/thornode-start.sh:ro'));
  assert.deepEqual([next.stop_grace_period, next.mem_limit, next.cpus], [thornode.stop_grace_period, thornode.mem_limit, thornode.cpus]);
  // FOCUSED-GAP node (R16): the second THORNode yields to the running one: an eighth of its CPU weight, the lowest IO weight; the
  // running THORNode keeps Docker's defaults (2026-11-30 on node1: the state sync's restore stalled the running THORNode).
  assert.deepEqual([next.cpu_shares, next.blkio_config && next.blkio_config.weight], [128, 10]);
  assert.deepEqual([thornode.cpu_shares, thornode.blkio_config], [undefined, undefined]);
  assert.equal(caddy.network_mode, 'host');
  assert.deepEqual([caddy.cap_drop, caddy.cap_add, caddy.read_only], [['ALL'], ['NET_BIND_SERVICE'], true]);
  assert(caddy.volumes.includes('./hops.caddy:/etc/caddy/hops.caddy:ro') && caddy.volumes.includes('/run/redacted-node:/run/redacted-node:ro'));
  assert.equal(caddy.ports, undefined);
});

test('Caddy: the Strict route of hops.caddy only, no access log, the proxy\'s error lines left out, admin off', () => {
  const caddyfile = read('Caddyfile');
  const code = caddyfile.replace(/^\s*#.*$/gm, '');
  assert.match(code, /admin off/);
  assert.match(code, /log \{\s+exclude http\.log\.error\s+\}/);
  assert.match(code, /import \/etc\/caddy\/hops\.caddy/);
  assert.match(code, /respond "Not found" 404/);
  assert.equal((code.match(/^\s*log\s*\{/gm) ?? []).length, 1, 'the one global log block, which excludes error lines');
  assert.doesNotMatch(code, /access_log|output\s+(file|stdout|stderr|net)/, 'no log output of any kind');
  assert.doesNotMatch(code, /reverse_proxy|file_server/, 'nothing but the Strict route');
});

// --- THORNode: history, pruning, index --------------------------------------------------------------------------------------------------------------

const runStart = (dir, env = {}, { renderFails = false } = {}) => {
  const scripts = path.join(dir, 'scripts');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(scripts, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(scripts, 'core.sh'), `init_chain() { IFS=","; mkdir -p "$HOME/.thornode/config"; echo '{}' > "$HOME/.thornode/config/genesis.json"; echo init >> ${q(path.join(dir, 'calls'))}; }\n`);
  // render-config fetches the genesis (thornodeFetchGenesis), as the image's does; or fails, as with no state sync trust.
  fs.writeFileSync(path.join(bin, 'thornode'), `#!/bin/sh
echo "thornode $* index=\${THORNODE_INDEX_EVENTS-unset}" >> ${q(path.join(dir, 'calls'))}
[ "$1" = render-config ] && [ -n "${renderFails ? '1' : ''}" ] && exit 1
[ "$1" = render-config ] && echo '{}' > "$HOME/.thornode/config/genesis.json" && printf 'laddr = "tcp://0.0.0.0:27147"\nmax_body_bytes = 1000000\n' > "$HOME/.thornode/config/config.toml"
exit 0
`, { mode: 0o755 });
  const result = bash(`bash ${q(path.join(box, 'thornode-start.sh'))}`, {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, THORNODE_SCRIPTS: scripts, BOX_STATE_KEEP_RECENT: '', BOX_MIN_RETAIN_BLOCKS: '', BOX_INDEX_EVENTS: '', ...env },
  });
  const calls = fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n') : [];
  fs.rmSync(path.join(dir, 'calls'), { force: true });
  return { ...result, calls };
};

test('THORNode start: a first state sync is marked, and one that never finished starts over; a synced data directory is kept', () => scratch((dir) => {
  const home = path.join(dir, '.thornode');
  const mark = path.join(home, '.box-first-sync');
  // A fresh box: no data directory, so the start marks a first sync (render-config state-syncs into the empty directory).
  let result = runStart(dir);
  assert.equal(result.status, 0, result.stderr);
  assert(fs.existsSync(mark), 'a first sync is marked');
  assert(result.calls.includes('init'));
  // Restarted before THORNode held a block: the data directory of the unfinished sync goes, and the sync starts over.
  fs.mkdirSync(path.join(home, 'data', 'state.db'), { recursive: true });
  fs.writeFileSync(path.join(home, 'data', 'state.db', 'MANIFEST'), 'x');
  result = runStart(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /the first state sync did not finish; it starts over/);
  assert(!fs.existsSync(path.join(home, 'data', 'state.db')), 'the unfinished sync\'s data is wiped');
  assert(result.calls.includes('init') && fs.existsSync(mark), 'initialized again and marked again');
  // A synced box (no mark): its data directory stays, and nothing is initialized.
  fs.rmSync(mark);
  fs.mkdirSync(path.join(home, 'data', 'state.db'), { recursive: true });
  result = runStart(dir);
  assert.equal(result.status, 0, result.stderr);
  assert(fs.existsSync(path.join(home, 'data', 'state.db')) && !fs.existsSync(mark), 'kept, not marked');
  assert(!result.calls.includes('init'));
  assert.doesNotMatch(result.stderr, /starts over/);
}));

test('THORNode start: app state of a day, the window of blocks by default, every block on request, the minimal index; refusals', () => scratch((dir) => {
  const minimal = read('thornode-start.sh').match(MINIMAL_LINE)[1];
  const first = runStart(dir);
  assert.equal(first.status, 0, first.stderr);
  // the RPC's request limit: 10 MB by default after render-config (a relay's dry run carries its proofs hex-encoded)
  assert.match(fs.readFileSync(path.join(dir, '.thornode/config/config.toml'), 'utf8'), /^max_body_bytes = 10000000$/m);
  assert.deepEqual(first.calls, [
    'init',
    `thornode render-config index=${minimal}`,
    `thornode start --pruning=custom --pruning-keep-recent=14400 --pruning-interval=10 --min-retain-blocks=129600 index=${minimal}`,
  ]);
  // A second start: the chain is initialised already. Every block (since-start) on request.
  const whole = runStart(dir, { BOX_MIN_RETAIN_BLOCKS: '0', BOX_INDEX_EVENTS: 'all', BOX_STATE_KEEP_RECENT: '3600' });
  assert.deepEqual(whole.calls, ['thornode render-config index=unset',
    'thornode start --pruning=custom --pruning-keep-recent=3600 --pruning-interval=10 --min-retain-blocks=0 index=unset']);
  for (const [env, pattern] of [[{ BOX_STATE_KEEP_RECENT: '600' }, /at least 1200/], [{ BOX_MIN_RETAIN_BLOCKS: '100000' }, /0 \(every block\) or at least 129600/],
    [{ BOX_MIN_RETAIN_BLOCKS: 'x' }, /number of blocks/], [{ BOX_INDEX_EVENTS: 'some' }, /minimal or all/]]) {
    const refused = runStart(dir, env);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, pattern);
    assert.deepEqual(refused.calls, [], 'nothing started');
  }
  const failed = runStart(dir, {}, { renderFails: true });
  assert.notEqual(failed.status, 0, 'a failed render-config (no state sync trust) does not start THORNode');
  assert.equal(failed.calls.length, 1);
}));

test('THORNode index: the minimal list holds every event attribute the node searches, and nothing it does not', () => {
  const minimal = new Set(read('thornode-start.sh').match(MINIMAL_LINE)[1].split(' '));
  // Every `<type>.<attribute><op>${…}` or `<op>'${…}'` in the node's source (CometBFT queries are template strings); tx.height,
  // tx.hash and block.height are indexed always.
  const searched = new Set();
  for (const file of importClosure(repository).filter((name) => name.endsWith('.ts'))) {
    for (const match of fs.readFileSync(path.join(repository, file), 'utf8').matchAll(/\b([a-z][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s*(?:=|<=|>=|<|>)\s*'?\$\{/g)) {
      const key = `${match[1]}.${match[2]}`;
      if (!['tx.height', 'tx.hash', 'block.height'].includes(key)) searched.add(key);
    }
  }
  // LOCALNET-FIX: a query whose key is a variable (`${key}='${id}'`) takes it from SWAP_END_KEYS (the swap rule's ends): those keys are
  // searched too, and must be indexed (before, the scan missed them and a box never saw a refunded swap end).
  let swapEndKeys;
  for (const file of importClosure(repository).filter((name) => name.endsWith('.ts'))) {
    const text = fs.readFileSync(path.join(repository, file), 'utf8');
    const declared = /\bexport const SWAP_END_KEYS = \[([^\]]*)\]/.exec(text);
    if (declared) swapEndKeys = [...declared[1].matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map((match) => match[1]);
    for (const match of text.matchAll(/`\$\{([A-Za-z_][A-Za-z0-9_]*)\}\s*(?:=|<=|>=|<|>)\s*'/g)) {
      assert.equal(match[1], 'key', `${file}: a search by a variable key other than SWAP_END_KEYS' (${match[0]})`);
      assert.match(text, /for \(const key of SWAP_END_KEYS\)|SWAP_END_KEYS\.flatMap\(key =>/, `${file}: \${key} is not a key of SWAP_END_KEYS`);
    }
  }
  assert.deepEqual(swapEndKeys, ['outbound.in_tx_id', 'scheduled_outbound.in_hash', 'refund.id', 'streaming_swap.tx_id']);
  for (const key of swapEndKeys) searched.add(key);
  assert(searched.size >= 5, `the scan finds the node's searches (${[...searched].join(', ')})`);
  assert.deepEqual([...searched].sort(), [...minimal].sort());
});

// --- the node's settings ----------------------------------------------------------------------------------------------------------------------------

const answers = {
  BOX_CHAIN_ID: 'thorchain-1', BOX_PROXY: 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3', BOX_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k',
  BOX_ROLES: 'relay,attest,watch,blob', BOX_DOMAIN: 'node.example.org', BOX_INDEPENDENT_VERIFIER: '/opt/redacted-hops/bin/hops-verify',
  BOX_APP_ORIGINS: 'https://app.example.org,https://vault.example.org', BOX_OZONE_URL: 'https://ozone.example.org/api/screen?x=1&y=2',
  BOX_OZONE_SNAPSHOT_URL: 'https://ozone.example.org/api/v1/snapshot', BOX_OZONE_SNAPSHOT_KEY: `ed25519:${'A'.repeat(43)}=`,
};
const parseEnvFile = (text) => Object.fromEntries(text.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));

test('hops.env: rendered from the answers, with no placeholder left; the node\'s own parser and the bootstrap take it', needsJq, () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  fs.mkdirSync(keys);
  const result = bash(withInstall(`KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; render_hops_env; echo "rc=$?"; open_placeholders`), { env: answers });
  assert.match(result.stdout, /rc=0/, result.stderr);
  const text = fs.readFileSync(path.join(keys, 'hops.env'), 'utf8');
  assert.equal(fs.statSync(path.join(keys, 'hops.env')).mode & 0o777, 0o600);
  assert.doesNotMatch(text, /<[A-Z0-9_]+>/);
  const env = parseEnvFile(text);
  assert.equal(env.REDACTED_SCREENING_OZONE_URL, answers.BOX_OZONE_URL, 'a URL with & survives sed');
  assert.equal(env.HOPS_ENDPOINT, 'https://node.example.org/private-api/hops/v1');
  assert.equal(env.HOPS_INDEPENDENT_VERIFIER, 'command:/opt/redacted-hops/bin/hops-verify');
  assert.equal(env.HOPS_DISK_STATUS_FILE, '/run/redacted-hops/disk.json');
  assert.deepEqual([env.REQUIRE_HTTPS, env.TRUST_PROXY_HOPS, env.CORS_ORIGIN], ['true', '1', answers.BOX_APP_ORIGINS]);
  // The node's own settings parser, as the service starts it (the socket systemd passes, the key as a credential).
  const parsed = spawnSync(process.execPath, ['-r', 'ts-node/register', '-e', `
    const { parseHopsConfig } = require('./src/hops/config.ts')
    const { parseCorsOrigins, parseRequireHttps, parseTrustProxyHops } = require('./src/security.ts')
    const env = JSON.parse(process.argv[1])
    const config = parseHopsConfig(env)
    parseCorsOrigins(env.CORS_ORIGIN); parseRequireHttps(env.REQUIRE_HTTPS); parseTrustProxyHops(env.TRUST_PROXY_HOPS)
    console.log(JSON.stringify({ roles: config.roles, fd: config.listenFd, disk: config.diskStatusFile, own: config.ownFundsRpc, rpc: config.rpc, key: config.attestKeyFile, fin: config.finCodeChecksums }))`,
  JSON.stringify({ ...env, HOPS_LISTEN_FD: '3', CREDENTIALS_DIRECTORY: '/run/credentials/redacted-hops.service' })],
  { cwd: repository, encoding: 'utf8', env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' } });
  assert.equal(parsed.status, 0, parsed.stderr);
  // REVIEW5-node M1: FIN's mainnet codes without a setting (the template sets none), so tokens with no THORChain pool have a price.
  assert.deepEqual(JSON.parse(parsed.stdout), { roles: ['relay', 'attest', 'watch', 'blob'], fd: 3, disk: '/run/redacted-hops/disk.json',
    own: 'http://127.0.0.1:27147', rpc: 'http://127.0.0.1:27147', key: '/run/credentials/redacted-hops.service/hops-attest.key',
    fin: ['5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071', '2cd5dc97b5da032dcb35a0ac08e02a255ba5efe8188d3298cdc8f69bd509b606'] });
  assert.equal(env.HOPS_FIN_CODE_CHECKSUMS, undefined);
  // The bootstrap's settings check, but for the verifier binary, which this machine does not have.
  checkSettings({ ...env, HOPS_INDEPENDENT_VERIFIER: 'mock', REDACTED_CHAIN_ID: 'thorchain-localnet-1' });
  // A second run keeps the file (an edit of yours); BOX_REPLACE_SETTINGS=1 renders it again; an aggregator adds its lines.
  fs.appendFileSync(path.join(keys, 'hops.env'), 'MINE=1\n');
  bash(withInstall(`KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; render_hops_env`), { env: answers });
  assert.match(fs.readFileSync(path.join(keys, 'hops.env'), 'utf8'), /MINE=1/);
  bash(withInstall(`KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; render_hops_env`),
    { env: { ...answers, BOX_REPLACE_SETTINGS: '1', BOX_AGGREGATOR: '/opt/redacted-hops/bin/agg', BOX_AGGREGATOR_SET_DIGEST: 'ab'.repeat(32) } });
  const again = parseEnvFile(fs.readFileSync(path.join(keys, 'hops.env'), 'utf8'));
  assert.equal(again.MINE, undefined);
  assert.deepEqual([again.HOPS_AGGREGATOR, again.HOPS_AGGREGATOR_SET_DIGEST], ['command:/opt/redacted-hops/bin/agg', 'ab'.repeat(32)]);
  // An answer left empty keeps its placeholder, which the bootstrap refuses at start.
  const partial = path.join(keys, 'partial.env');
  bash(withInstall(`KEYS_DIR=${q(keys)}; HOPS_ENV=${q(partial)}; BOX_PROXY=''; BOX_OZONE_SNAPSHOT_KEY=''; render_hops_env; open_placeholders`), { env: { ...answers, BOX_PROXY: '', BOX_OZONE_SNAPSHOT_KEY: '' } });
  assert.throws(() => checkSettings({ ...parseEnvFile(fs.readFileSync(partial, 'utf8')), HOPS_INDEPENDENT_VERIFIER: 'mock', REDACTED_CHAIN_ID: 'x-local' }), /placeholder/);
  // The operator address may be given later too (a staged box): its placeholder stays, and the bootstrap refuses it.
  const staged = path.join(keys, 'staged.env');
  bash(withInstall(`KEYS_DIR=${q(keys)}; HOPS_ENV=${q(staged)}; render_hops_env; open_placeholders`), { env: { ...answers, BOX_OPERATOR: '' } });
  assert.equal(parseEnvFile(fs.readFileSync(staged, 'utf8')).HOPS_NODE_OPERATOR, '<OPERATOR_ADDRESS>');
  // An external THORNode: both RPC settings of the node point at it (the same parser as above takes them).
  const external = path.join(keys, 'external.env');
  bash(withInstall(`KEYS_DIR=${q(keys)}; HOPS_ENV=${q(external)}; render_hops_env`), { env: { ...answers, BOX_THORNODE: 'external', BOX_THORNODE_RPC: 'http://127.0.0.1:26657' } });
  const theirs = parseEnvFile(fs.readFileSync(external, 'utf8'));
  assert.deepEqual([theirs.REDACTED_RPC, theirs.HOPS_OWN_FUNDS_RPC, theirs.REDACTED_RPC_ALLOW_LOOPBACK_HTTP], ['http://127.0.0.1:26657', 'http://127.0.0.1:26657', 'true']);
  assert.doesNotMatch(fs.readFileSync(external, 'utf8'), /<[A-Z0-9_]+>/);
}));

test('box settings: the history profiles, THORNode\'s memory and CPUs from the server\'s size, the thresholds\' order', needsJq, () => scratch((dir) => {
  const run = (env) => bash(withInstall(`BOX_HOME=${q(dir)}; probe_ram_gib() { echo 32; }; probe_cpus() { echo 8; }; resolve_settings; render_env 999; echo "rc=$?"`),
    { env: { BOX_DOMAIN: 'node.example.org', ...env } });
  const ok = run({});
  assert.match(ok.stdout, /rc=0/, ok.stderr);
  const env = parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8'));
  assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o777, 0o600);
  // The window by default (owner's decision of 2026-10-20: small disks; the own-funds index keeps own-money returns instant).
  assert.deepEqual([env.BOX_HISTORY, env.BOX_MIN_RETAIN_BLOCKS, env.BOX_STATE_KEEP_RECENT, env.BOX_INDEX_EVENTS], ['window', '129600', '14400', 'minimal']);
  assert.deepEqual([env.BOX_THORNODE_MEMORY, env.BOX_THORNODE_CPUS, env.REDACTED_API_GID, env.BOX_DATA], ['20g', '6', '999', '/var/lib/redacted-hops']);
  assert.deepEqual([env.BOX_DISK_LOW_GIB, env.BOX_DISK_CRITICAL_GIB, env.BOX_DISK_STOP_GIB, env.BOX_DISK_WARN_DAYS], ['150', '60', '25', '30']);
  assert.deepEqual([env.BOX_RESYNC_DAYS, env.BOX_RESYNC_FREE_GIB, env.BOX_RESYNC_RAM_GIB], ['14', '150', '16']);
  // POST-REVIEW1-FIX node (6): the resync's peak and the guard's hysteresis are written as the others are (before: neither, so a value
  // given at install was read by no script).
  assert.deepEqual([env.BOX_RESYNC_PEAK_GIB, env.BOX_DISK_WARN_HYSTERESIS_DAYS], ['136', '3']);
  run({ BOX_HISTORY: 'since-start', BOX_RESYNC_DAYS: '0', BOX_RESYNC_PEAK_GIB: '180', BOX_DISK_WARN_HYSTERESIS_DAYS: '5' });
  const whole = parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8'));
  assert.deepEqual([whole.BOX_MIN_RETAIN_BLOCKS, whole.BOX_RESYNC_DAYS], ['0', '0']);
  assert.deepEqual([whole.BOX_RESYNC_PEAK_GIB, whole.BOX_DISK_WARN_HYSTERESIS_DAYS], ['180', '5']);
  // A later run keeps them (they are read back from .env).
  run({});
  const kept = parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8'));
  assert.deepEqual([kept.BOX_RESYNC_PEAK_GIB, kept.BOX_DISK_WARN_HYSTERESIS_DAYS], ['180', '5']);
  // The light client's RPC servers: empty by default (compose's defaults apply), kept by a later run once set (2026-12-15: a run that
  // dropped them restarted THORNode with other settings), and only http(s) URLs.
  assert.deepEqual([env.BOX_STATE_SYNC_RPC_SERVERS, env.BOX_RESYNC_RPC_SERVERS], ['', '']);
  run({ BOX_STATE_SYNC_RPC_SERVERS: 'https://rpc.one.example,https://rpc.two.example/rpc' });
  run({});
  assert.equal(parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8')).BOX_STATE_SYNC_RPC_SERVERS, 'https://rpc.one.example,https://rpc.two.example/rpc');
  assert.match(run({ BOX_RESYNC_RPC_SERVERS: 'https://a.example, https://b.example' }).stderr, /comma-separated http\(s\) URLs/);
  // The box's own THORNode and Caddy by default; the stack's shape is recorded for every later command.
  assert.deepEqual([env.BOX_THORNODE, env.BOX_TLS, env.BOX_THORNODE_RPC, env.BOX_THORNODE_LCD, env.BOX_THORNODE_CONTAINER, env.BOX_THORNODE_DATA, env.BOX_NGINX_USER],
    ['box', 'caddy', 'http://127.0.0.1:27147', 'http://127.0.0.1:1317', '', '', 'www-data']);
  run({ BOX_HISTORY: 'window' });
  assert.equal(parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8')).BOX_MIN_RETAIN_BLOCKS, '129600');
  assert.equal(bash(withInstall('thornode_memory 16; thornode_memory 64; thornode_cpus 4; thornode_cpus 32')).stdout, '10g\n20g\n2\n6\n');
  // An external THORNode behind this host's nginx: where it answers, which container the guard may stop, where its data is.
  const external = run({ BOX_THORNODE: 'external', BOX_TLS: 'nginx', BOX_THORNODE_RPC: 'http://127.0.0.1:26657', BOX_THORNODE_CONTAINER: 'their-thornode-1', BOX_THORNODE_DATA: '/var/lib/theirs', BOX_NGINX_USER: 'nginx' });
  assert.match(external.stdout, /rc=0/, external.stderr);
  const theirs = parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8'));
  assert.deepEqual([theirs.BOX_THORNODE, theirs.BOX_TLS, theirs.BOX_THORNODE_RPC, theirs.BOX_THORNODE_CONTAINER, theirs.BOX_THORNODE_DATA, theirs.BOX_NGINX_USER],
    ['external', 'nginx', 'http://127.0.0.1:26657', 'their-thornode-1', '/var/lib/theirs', 'nginx']);
  // Back to a box of its own (the stored shape would otherwise refuse box-mode settings below); its data path stays recorded.
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_DATA=/var/lib/redacted-hops\n');
  for (const [settings, pattern] of [[{ BOX_HISTORY: 'forever' }, /since-start or window/], [{ BOX_INDEX_EVENTS: 'some' }, /minimal or all/],
    [{ BOX_DISK_STOP_GIB: '70' }, /STOP_GIB < BOX_DISK_CRITICAL_GIB/], [{ BOX_STATE_KEEP_RECENT: '100' }, /at least 1200/], [{ BOX_RESYNC_DAYS: 'x' }, /BOX_RESYNC_\* settings/],
    [{ BOX_RESYNC_PEAK_GIB: 'lots' }, /BOX_RESYNC_\* settings/], [{ BOX_DISK_WARN_HYSTERESIS_DAYS: '3d' }, /BOX_DISK_\* settings must be whole numbers/],
    [{ BOX_ALERT_WEBHOOK: 'http://hook.example' }, /https URL/], [{ BOX_DATA: '/var/lib/x' }, /data of this box is in/],
    [{ BOX_THORNODE: 'theirs' }, /box .* or external/], [{ BOX_TLS: 'apache' }, /caddy .* or nginx/],
    [{ BOX_THORNODE: 'external', BOX_THORNODE_RPC: 'http://10.0.0.5:27147' }, /http:\/\/127\.0\.0\.1:PORT .* or https/],
    [{ BOX_THORNODE: 'external', BOX_THORNODE_CONTAINER: 'bad name' }, /not a Docker container name/],
    [{ BOX_THORNODE: 'external', BOX_THORNODE_DATA: '/var/lib/redacted-hops' }, /must not be BOX_DATA/],
    [{ BOX_THORNODE_CONTAINER: 'their-thornode-1' }, /describe an external THORNode/], [{ BOX_NGINX_USER: 'Not A User' }, /not an account name/]]) {
    const refused = run(settings);
    assert.doesNotMatch(refused.stdout, /rc=0/, JSON.stringify(settings));
    assert.match(refused.stderr, pattern, JSON.stringify(settings));
  }
}));

// --- the installer's commands against stand-ins ---------------------------------------------------------------------------------------------------

test('check: the minimums, and what each refusal says', () => {
  const run = (overrides) => bash(withInstall(`probe_uid() { echo 0; }; probe_arch() { echo x86_64; }; probe_os() { echo "ubuntu 24.04"; };
    probe_systemd() { echo 255; }; probe_cpus() { echo 8; }; probe_ram_gib() { echo 32; }; probe_disk_gib() { echo 2000; }; probe_listening() { return 1; }; probe_time_sync() { return 0; };
    ${overrides}
    check_host /var/lib/redacted-hops-test; echo "rc=$?"`));
  assert.match(run('').stdout, /rc=0/);
  assert.doesNotMatch(run('').stdout, /warn/);
  const small = run('probe_cpus() { echo 4; }; probe_ram_gib() { echo 16; }; probe_disk_gib() { echo 600; }');
  assert.match(small.stdout, /rc=0/);
  assert.match(small.stdout, /warn {2}8 cores are advised/);
  assert.match(small.stdout, /warn {2}32 GiB are advised .*rolling resync/);
  assert.doesNotMatch(small.stdout, /1000 GiB are advised/, 'the default window needs no larger disk');
  assert.match(run('BOX_HISTORY=since-start; probe_disk_gib() { echo 600; }').stdout, /warn {2}1000 GiB are advised with BOX_HISTORY=since-start/);
  for (const [override, pattern] of [['probe_uid() { echo 1000; }', /not root/], ['probe_arch() { echo aarch64; }', /x86_64/],
    ['probe_os() { echo "ubuntu 22.04"; }', /Ubuntu 24.04/], ['probe_systemd() { echo 249; }', /250 or later/], ['probe_cpus() { echo 2; }', /at least 4/],
    ['probe_ram_gib() { echo 8; }', /at least 16/], ['probe_disk_gib() { echo 300; }', /at least 500/],
    ['probe_listening() { return 0; }; probe_box_caddy() { return 1; }', /80 or 443/], ['BOX_AGGREGATOR=/opt/agg; probe_ram_gib() { echo 24; }', /aggregate role/]]) {
    const result = run(override);
    assert.match(result.stdout, /rc=1/, override);
    assert.match(result.stdout, pattern, override);
  }
  // An external THORNode behind this host's nginx: the minimums are the node's own, the ports are nginx's, and the THORNode
  // that answers is said so (one that does not answer yet is a note, not a refusal: the node refuses to start without it).
  const theirs = (extra) => run(`BOX_THORNODE=external; BOX_TLS=nginx; probe_cpus() { echo 2; }; probe_ram_gib() { echo 4; }; probe_disk_gib() { echo 40; };
    probe_listening() { return 0; }; probe_box_caddy() { return 1; }; thornode_rpc() { echo '{"result":{"node_info":{"network":"thorchain-1"}}}'; };
    probe_rpc_body() { echo probed >&2; return 0; }; ${extra}`);
  const node_only = theirs('');
  assert.match(node_only.stdout, /rc=0/, node_only.stdout);
  assert.match(node_only.stdout, /ok {4}the external THORNode answers on http:\/\/127\.0\.0\.1:27147/);
  // G7 review 2: it must take a request of 10,000,000 bytes (CometBFT's default max_body_bytes, 1 MB, refuses a private action's dry run).
  assert.match(node_only.stdout, /ok {4}it takes a request of 10000000 bytes \(max_body_bytes\)/);
  const small_body = theirs('probe_rpc_body() { return 1; }');
  assert.match(small_body.stdout, /rc=1/, small_body.stdout);
  assert.match(small_body.stdout, /FAIL {2}it refuses a request of 10000000 bytes: set max_body_bytes = 10000000 or more in the \[rpc\] section of its config\.toml/);
  assert.match(small_body.stdout, /and let any proxy in front of it take as much/);
  assert.match(node_only.stdout, /ok {4}ports 80 and 443 are held by this host's own web server/);
  assert.doesNotMatch(node_only.stdout, /advised/);
  const silent = theirs(`thornode_rpc() { echo ''; }`);
  assert.match(silent.stdout, /rc=0/);
  assert.doesNotMatch(silent.stderr, /probed/, 'no request of that size to an RPC that does not answer');
  assert.match(silent.stdout, /warn {2}no THORNode answers on http:\/\/127\.0\.0\.1:27147 yet/);
  assert.match(theirs('probe_disk_gib() { echo 20; }').stdout, /FAIL {2}20 GiB free .* at least 30 \(the node's release and state/);
  assert.match(theirs('probe_listening() { return 1; }').stdout, /warn {2}nothing listens on port 80 or 443 yet/);
});

test('external THORNode and nginx: no compose and no resync, nginx\'s worker joins the socket group, the include is placed, nothing of theirs is purged', needsJq, () => scratch((dir) => {
  const home = path.join(dir, 'opt');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.env'), 'BOX_THORNODE=external\nBOX_TLS=nginx\nBOX_DATA=/var/lib/redacted-hops\n');
  const run = (body, env = {}) => bash(withInstall(`BOX_HOME=${q(home)}; KEYS_DIR=${q(path.join(dir, 'etc'))}; UNIT_DIR=${q(path.join(dir, 'units'))}; probe_uid() { echo 0; };
    docker() { echo "docker $*" >> ${q(path.join(dir, 'docker'))}; }; systemctl() { echo "systemctl $*"; }; ${body}; echo "rc=$?"`), { env });
  // Nothing of this box runs in Docker: compose is refused before it reaches docker, and so is a resync of a THORNode that is not this box's.
  const refused = run('compose up -d thornode');
  assert.match(refused.stderr, /runs no container of its own .*compose up is not for it/);
  assert.match(run('cmd_resync', { BOX_YES: '1' }).stderr, /THORNode is external/);
  assert.match(run('cmd_resync --rolling', { BOX_YES: '1' }).stderr, /THORNode is external .* runs no rolling resync of it/);
  for (const args of ['', '--now', '--check']) {
    const rolling = bash(`source ${q(path.join(box, 'rolling-resync.sh'))}; BOX_HOME=${q(home)}; probe_uid() { echo 0; }; compose() { echo "compose $*" >> ${q(path.join(dir, 'docker'))}; }; main ${args}; echo "rc=$?"`);
    assert.match(rolling.stderr, /THORNode is external .* not this box's to resync; nothing was changed/, args);
    assert.doesNotMatch(rolling.stdout, /rc=0/, args);
  }
  assert(!fs.existsSync(path.join(dir, 'docker')), 'docker was never called');
  // The files of this mode: the nginx include and the guard, not Caddy's or THORNode's.
  fs.mkdirSync(path.join(dir, 'units'));
  const placed = run('copy_files');
  assert.match(placed.stdout, /rc=0/, placed.stderr);
  assert.deepEqual(fs.readdirSync(home).sort(), ['.env', 'disk-guard.sh', 'nginx-hops.conf']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'units')).sort(), ['redacted-hops-diskguard.service', 'redacted-hops-diskguard.timer', 'redacted-hops.service', 'redacted-hops.socket']);
  // nginx's worker account joins the socket's group once (a reload picks it up); an account that is a member already is left alone.
  const accounts = (groups) => run(`getent() { case "$1 $2" in "group redacted-node-api") echo "redacted-node-api:x:999:" ;; "passwd redacted-node"|"passwd www-data") echo "$2:x:33:33::/nonexistent:/usr/sbin/nologin" ;; *) return 1 ;; esac; };
    id() { echo ${q(groups)}; }; usermod() { echo "usermod $*" >&2; }; useradd() { echo "useradd $*" >&2; }; ensure_accounts`);
  const joined = accounts('www-data');
  assert.equal(joined.stdout, '999\nrc=0\n', 'the group id alone on stdout');
  assert.match(joined.stderr, /usermod -aG redacted-node-api www-data/);
  assert.match(joined.stderr, /nginx picks it up at its next reload/);
  assert.doesNotMatch(accounts('www-data redacted-node-api').stderr, /usermod/);
  // uninstall --purge deletes the box's data, never the external THORNode's (even when the two were recorded as the same path).
  const data = path.join(dir, 'theirs');
  fs.mkdirSync(path.join(data, 'thornode', 'data'), { recursive: true });
  fs.writeFileSync(path.join(home, '.env'), `BOX_THORNODE=external\nBOX_TLS=nginx\nBOX_DATA=${data}\nBOX_THORNODE_DATA=${data}\n`);
  const removed = run('cmd_uninstall --purge', { BOX_YES: '1' });
  assert.match(removed.stdout, /rc=0/, removed.stderr);
  assert(fs.existsSync(path.join(data, 'thornode', 'data')), 'the external THORNode data stays');
  assert(!fs.existsSync(path.join(dir, 'docker')), 'no compose down: docker was never called');
}));

test('the node\'s CORS: any origin by default, as the box writes it; an operator\'s list stays; nothing else is taken', needsJq, () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  fs.mkdirSync(keys);
  const { BOX_APP_ORIGINS: list, ...others } = answers;
  // No answer needed: without a terminal the install does not stop for it, and the file says `*`.
  const render = (env) => {
    const result = bash(withInstall(`KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; BOX_REPLACE_SETTINGS=1 render_hops_env; echo "rc=$?"`), { env });
    assert.match(result.stdout, /rc=0/, result.stderr);
    return fs.readFileSync(path.join(keys, 'hops.env'), 'utf8');
  };
  const open = render(others);
  assert.equal(parseEnvFile(open).CORS_ORIGIN, '*');
  assert.match(open, /restrict/i, 'the file says how to restrict it');
  assert.equal(parseEnvFile(render({ ...others, BOX_APP_ORIGINS: list })).CORS_ORIGIN, list);
  // As the install's check and a shell read the file: no word expansion of the `*` (there are files in this directory to expand it to).
  render(others);
  const sourced = spawnSync('bash', ['-c', 'set -a; . "$1"; set +a; printf "%s" "$CORS_ORIGIN"', 'read', path.join(keys, 'hops.env')], { cwd: box, encoding: 'utf8' });
  assert.equal(sourced.stdout, '*', sourced.stderr);
  // The node's own parser takes what the box writes.
  const parsed = spawnSync(process.execPath, ['-r', 'ts-node/register', '-e', `
    const { parseHopsConfig } = require('./src/hops/config.ts')
    console.log(JSON.stringify(parseHopsConfig({ ...JSON.parse(process.argv[1]), HOPS_LISTEN_FD: '3', CREDENTIALS_DIRECTORY: '/run/credentials/redacted-hops.service' }).corsOrigin))`,
  JSON.stringify(parseEnvFile(render(others)))], { cwd: repository, encoding: 'utf8', env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' } });
  assert.equal(parsed.status, 0, parsed.stderr);
  assert.equal(JSON.parse(parsed.stdout), '*');
  // The check of the answer.
  const valid = (value) => bash(withInstall(`valid_origins ${q(value)}; echo "rc=$?"`)).stdout.trim();
  assert.equal(valid('*'), 'rc=0');
  assert.equal(valid('https://app.example.org,https://vault.example.org:8443'), 'rc=0');
  for (const bad of ['*,https://app.example.org', 'http://app.example.org', 'https://app.example.org/', 'https://*.example.org', '']) assert.notEqual(valid(bad), 'rc=0', bad);
  // The install asks for nothing here and refuses a wrong list.
  const home = path.join(dir, 'opt');
  fs.mkdirSync(home, { recursive: true });
  const stubs = `BOX_HOME=${q(home)}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; probe_uid() { echo 0; }; check_host() { return 0; };
    install_packages() { :; }; enable_time_sync() { :; }; ensure_accounts() { echo 999; }; prepare_directories() { :; }; render_env() { :; }; render_hops_env() { echo "origins=$BOX_APP_ORIGINS"; }; copy_files() { :; };
    stage_release() { echo /r1; }; switch_current() { :; }; systemctl() { :; }; dns_note() { :; }; compose() { :; }; open_placeholders() { :; }`;
  const env = { BOX_DOMAIN: 'node.example.org', BOX_OPERATOR: answers.BOX_OPERATOR, BOX_PROXY: '' };
  const quiet = bash(withInstall(`${stubs}; cmd_install; echo "rc=$?"`), { env });
  assert.match(quiet.stdout, /rc=0/, quiet.stderr);
  assert.match(quiet.stdout, /origins=\*/);
  const wrong = bash(withInstall(`${stubs}; (cmd_install); echo "rc=$?"`), { env: { ...env, BOX_APP_ORIGINS: 'http://app.example.org' } });
  assert.doesNotMatch(wrong.stdout, /rc=0/);
  assert.match(wrong.stderr + wrong.stdout, /BOX_APP_ORIGINS/);
}));

test('install: the stack each mode starts (stand-ins for everything but the flow)', needsJq, () => scratch((dir) => {
  const home = path.join(dir, 'opt');
  fs.mkdirSync(home, { recursive: true });
  const stubs = `BOX_HOME=${q(home)}; KEYS_DIR=${q(path.join(dir, 'etc'))}; HOPS_ENV=${q(path.join(dir, 'etc', 'hops.env'))}; probe_uid() { echo 0; }; check_host() { return 0; };
    install_packages() { echo packages; }; ensure_accounts() { echo 999; }; prepare_directories() { :; }; render_env() { :; }; render_hops_env() { :; }; copy_files() { :; };
    stage_release() { echo /r1; }; switch_current() { :; }; systemctl() { echo "systemctl $*"; }; dns_note() { :; }; compose() { echo "compose $*"; }; open_placeholders() { :; }`;
  const env = { BOX_DOMAIN: 'node.example.org', BOX_OPERATOR: answers.BOX_OPERATOR, BOX_APP_ORIGINS: 'https://app.example.org', BOX_PROXY: '' };
  const own = bash(withInstall(`${stubs}; cmd_install; echo "rc=$?"`), { env });
  assert.match(own.stdout, /rc=0/, own.stderr);
  assert.match(own.stdout, /compose pull --quiet\n/);
  assert.match(own.stdout, /compose up -d thornode[\s\S]*compose up -d (--force-recreate )?caddy/);
  assert.match(own.stdout, /systemctl enable --now redacted-hops-resync\.timer/);
  assert.doesNotMatch(own.stdout, /nginx-hops\.conf/);
  // POST-REVIEW2-FIX node (review 2, install.sh:679): with BOX_RESYNC_DAYS=0 the timer runs too (its daily run removes a leftover second
  // THORNode and resyncs nothing). Before: disabled, so a leftover was removed by no run.
  const never = bash(withInstall(`${stubs}; cmd_install; echo "rc=$?"`), { env: { ...env, BOX_RESYNC_DAYS: '0' } });
  assert.match(never.stdout, /rc=0/, never.stderr);
  assert.match(never.stdout, /systemctl enable --now redacted-hops-resync\.timer/);
  assert.doesNotMatch(never.stdout, /systemctl disable --now redacted-hops-resync\.timer/);
  const theirs = bash(withInstall(`${stubs}; cmd_install; echo "rc=$?"`), { env: { ...env, BOX_THORNODE: 'external', BOX_TLS: 'nginx', BOX_THORNODE_CONTAINER: 'their-thornode-1' } });
  assert.match(theirs.stdout, /rc=0/, theirs.stderr);
  assert.doesNotMatch(theirs.stdout, /compose /, 'nothing of the Docker stack');
  assert.match(theirs.stdout, /THORNode is external: the node reads http:\/\/127\.0\.0\.1:27147/);
  assert.match(theirs.stdout, /Your THORNode \(http:\/\/127\.0\.0\.1:27147\) must be in sync/);
  assert.match(theirs.stdout, new RegExp(`nginx: include ${home.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/nginx-hops\\.conf in the HTTPS server block of node\\.example\\.org`));
  assert.match(theirs.stdout, /systemctl enable --now redacted-hops-diskguard\.timer/);
  assert.match(theirs.stdout, /systemctl disable --now redacted-hops-resync\.timer/, 'no rolling resync of an external THORNode');
  assert.doesNotMatch(theirs.stdout, /systemctl enable --now redacted-hops-resync\.timer/);
  assert.doesNotMatch(theirs.stdout, /redacted-hops\.service|redacted-hops\.socket/, 'the node is staged, not started');
  // An external THORNode behind the box's own Caddy: Caddy only.
  const mixed = bash(withInstall(`${stubs}; cmd_install; echo "rc=$?"`), { env: { ...env, BOX_THORNODE: 'external' } });
  assert.match(mixed.stdout, /compose pull --quiet caddy/);
  assert.doesNotMatch(mixed.stdout, /compose up -d thornode/);
  assert.match(mixed.stdout, /compose up -d (--force-recreate )?caddy/);
}));

test('nginx include: the one public route and the health alias to the node\'s socket, no log of any kind, 503 with a fixed body while the node is not running', () => {
  const conf = read('nginx-hops.conf');
  const code = conf.replace(/^\s*#.*$/gm, '');
  assert.match(code, /location \^~ \/private-api\/hops\/v1\/ \{/);
  assert.match(code, /location = \/hops\/v1\/health \{/);
  assert.deepEqual([...code.matchAll(/proxy_pass\s+([^;]+);/g)].map((match) => match[1]),
    ['http://unix:/run/redacted-node/api.sock:/hops/v1/', 'http://unix:/run/redacted-node/api.sock:/hops/v1/health']);
  assert.equal(Number(/client_max_body_size (\d+)k;/.exec(code)[1]), Number(/client_max_body_size (\d+)k;/.exec(fs.readFileSync(path.join(__dirname, 'nginx-hops-api.conf'), 'utf8'))[1]));
  assert(!/127\.0\.0\.1|localhost/.test(code), 'no TCP upstream');
  // Each location up to its first closing brace (the fixed JSON body of @hops_down holds braces: its no-log lines come before it).
  const bodies = [...code.matchAll(/location\s+[^{]+\{([^}]*)\}/g)].map((match) => match[1]);
  assert.equal(bodies.length, 3);
  for (const body of bodies) {
    assert.match(body, /^\s*access_log off;$/m);
    assert.match(body, /^\s*error_log \/dev\/null crit;$/m);
  }
  for (const body of bodies.filter((location) => /proxy_pass/.test(location))) {
    assert.match(body, /error_page 502 504 =503 @hops_down;/);
    assert.match(body, /proxy_set_header X-Forwarded-Proto \$scheme;/);
    assert.match(body, /Strict-Transport-Security/);
  }
  assert.match(code, /location @hops_down \{[\s\S]*?return 503 '\{"status":"down","checks":\{"node":"not_running"\},"code":"STAGED"\}';\n\}/);
  assert.doesNotMatch(code, /log_format|proxy_intercept_errors/);
});

test('health: the node\'s answer on its socket, with an exit code per status', needsJq, () => {
  for (const [answer, code] of [['{"status":"ok","checks":{}}', 0], ['{"status":"degraded"}', 1], ['{"status":"down"}', 2], ['', 3], ['<html>', 3]]) {
    const result = bash(withInstall(`node_get() { printf '%s' ${q(answer)}; }; cmd_health; echo "rc=$?"`));
    assert.match(result.stdout, new RegExp(`rc=${code}`), answer);
  }
});

test('start: refused without keys, with placeholders or with THORNode not in sync; then the socket and the service', needsJq, () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  const home = path.join(dir, 'opt');
  fs.mkdirSync(keys);
  fs.mkdirSync(path.join(home, 'releases', 'r1'), { recursive: true });
  fs.symlinkSync(path.join(home, 'releases', 'r1'), path.join(home, 'current'));
  fs.writeFileSync(path.join(home, '.env'), 'BOX_DOMAIN=node.example.org\n');
  fs.writeFileSync(path.join(keys, 'hops.env'), 'REDACTED_PROXY=<STRICT_PROXY_ADDRESS>\n');
  const run = (extra = '') => bash(withInstall(`BOX_HOME=${q(home)}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; probe_uid() { echo 0; };
    bootstrap_check() { echo bootstrap-check; }; systemctl() { echo "systemctl $*"; }; thornode_rpc() { echo '{"result":{"sync_info":{"catching_up":'"\${SYNCING:-false}"'}}}'; };
    ${extra}
    cmd_start; echo "rc=$?"`));
  assert.match(run().stderr, /missing in .*: relayer\.key hops-attest\.key/);
  fs.writeFileSync(path.join(keys, 'relayer.key'), 'k');
  fs.writeFileSync(path.join(keys, 'hops-attest.key'), 'k');
  assert.match(run().stderr, /still holds: <STRICT_PROXY_ADDRESS>/);
  fs.writeFileSync(path.join(keys, 'hops.env'), 'REDACTED_PROXY=thor1x\n');
  assert.match(run('SYNCING=true').stderr, /not in sync yet/);
  const started = run();
  assert.match(started.stdout, /bootstrap-check/);
  assert.match(started.stdout, /systemctl enable --now redacted-hops\.socket redacted-hops\.service/);
  assert.match(started.stdout, /rc=0/);
  assert.match(run('SYNCING=true; BOX_START_ANYWAY=1').stdout, /rc=0/);
  // systemd 257 refuses a unit whose optional LoadCredential= file is missing (2.11.2026): start makes the empty ozone-api.key.
  assert.equal(fs.statSync(path.join(keys, 'ozone-api.key')).size, 0);
}));

test('ozone-api.key (systemd 257, 2.11.2026): an empty root-only 0400 file when there is none; a key or a link in place stays; install, start, upgrade and rollback make it', () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  const key = path.join(keys, 'ozone-api.key');
  const ensure = () => bash(withInstall(`KEYS_DIR=${q(keys)}; ensure_ozone_key; echo "rc=$?"`));
  // No keys directory: nothing is made (and nothing written outside it).
  assert.match(ensure().stdout, /rc=0/);
  assert(!fs.existsSync(keys));
  fs.mkdirSync(keys);
  const made = ensure();
  assert.match(made.stdout, /rc=0/);
  assert.match(made.stderr, /ozone-api\.key is empty \(no Ozone API key: the node screens on Ozone's network snapshot\)/);
  assert.equal(fs.statSync(key).size, 0);
  assert.equal(fs.statSync(key).mode & 0o777, 0o400);
  // An empty file is "no key" to the node (credential-policy.cjs readOzoneApiKey: sizes 0..513, '' is undefined).
  assert.equal(ensure().stderr, '', 'made once, then left alone');
  fs.chmodSync(key, 0o600);
  fs.writeFileSync(key, 'their-key\n');
  fs.chmodSync(key, 0o400);
  assert.match(ensure().stdout, /rc=0/);
  assert.equal(fs.readFileSync(key, 'utf8'), 'their-key\n', 'a key in place is never touched');
  fs.rmSync(key, { force: true });
  fs.symlinkSync(path.join(dir, 'elsewhere.key'), key);
  assert.match(ensure().stdout, /rc=0/);
  assert(fs.lstatSync(key).isSymbolicLink(), 'a link (even a dangling one) is the operator\'s');
  fs.rmSync(key, { force: true });
  // A keys directory that takes no files (root writes anyway): a warning and a non-zero answer (start refuses, rollback goes on).
  if (process.getuid?.() !== 0) {
    fs.chmodSync(keys, 0o500);
    try {
      const refused = ensure();
      assert.match(refused.stdout, /rc=1/);
      assert.match(refused.stderr, /does not start without it/);
      assert(!fs.existsSync(key));
    } finally { fs.chmodSync(keys, 0o700); }
  }
  // Every step that starts or restarts the node calls it.
  const script = read('install.sh');
  for (const name of ['prepare_directories', 'cmd_start', 'cmd_upgrade', 'cmd_rollback']) {
    const body = script.slice(script.indexOf(`${name}() {`), script.indexOf('\n}\n', script.indexOf(`${name}() {`)));
    assert.match(body, /ensure_ozone_key/, `${name} makes the empty ozone-api.key`);
  }
}));

test('attest-key: installed root-only 0400, the key before kept as retired, the node restarted when it runs; no file, no change', () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  const release = path.join(dir, 'opt', 'releases', 'r1');
  fs.mkdirSync(keys);
  fs.mkdirSync(release, { recursive: true });
  fs.symlinkSync(release, path.join(dir, 'opt', 'current'));
  // The release's hops-cli (stand-in): a public key for a well-formed key file, a refusal otherwise.
  fs.writeFileSync(path.join(release, 'hops-cli'), '#!/bin/sh\ngrep -Eq "^[0-9a-f]{96}$" "$5" && echo "$(head -c 64 "$5")" || { echo "bad key" >&2; exit 1; }\n', { mode: 0o755 });
  const carried = path.join(dir, 'carried.key');
  fs.writeFileSync(carried, `${'ab'.repeat(48)}\n`, { mode: 0o600 });
  const run = (file, active = false) => bash(withInstall(`BOX_HOME=${q(path.join(dir, 'opt'))}; KEYS_DIR=${q(keys)}; probe_uid() { echo 0; };
    service_active() { ${active ? 'return 0' : 'return 1'}; }; systemctl() { echo "systemctl $*"; }; cmd_attest_key ${q(file)}; echo "rc=$?"`));
  const first = run(carried);
  assert.match(first.stdout, /attest_vk abab/);
  assert.equal(fs.statSync(path.join(keys, 'hops-attest.key')).mode & 0o777, 0o400);
  assert.doesNotMatch(first.stdout, /systemctl restart/);
  fs.writeFileSync(carried, `${'cd'.repeat(48)}\n`, { mode: 0o600 });
  const rotation = run(carried, true);
  assert.match(rotation.stdout, /systemctl restart redacted-hops\.service/);
  assert.match(fs.readFileSync(path.join(keys, 'hops-attest.key'), 'utf8'), /^cdcd/);
  assert.equal(fs.readdirSync(keys).filter((name) => name.startsWith('hops-attest.key.retired-')).length, 1);
  const bad = path.join(dir, 'bad.key');
  fs.writeFileSync(bad, 'nope\n');
  const refused = run(bad, true);
  assert.match(refused.stderr, /no attestation key file/);
  assert.match(fs.readFileSync(path.join(keys, 'hops-attest.key'), 'utf8'), /^cdcd/, 'the key in place stays');
  assert(!fs.existsSync(path.join(keys, 'hops-attest.key.new')));
  assert.match(run(path.join(dir, 'missing.key')).stderr, /give the attestation key file/);
}));

test('link: the relayer account\'s set_operator through the release\'s hops-cli, with the operator, the proxy, the chain and the RPC from hops.env; refused until they are filled in', () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  const release = path.join(dir, 'opt', 'releases', 'r1');
  fs.mkdirSync(keys);
  fs.mkdirSync(release, { recursive: true });
  fs.symlinkSync(release, path.join(dir, 'opt', 'current'));
  // The release's hops-cli (stand-in): `address` prints an address, `link` prints its arguments, one per line.
  fs.writeFileSync(path.join(release, 'hops-cli'), '#!/bin/sh\nif [ "$1" = address ]; then echo thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2; exit 0; fi\nfor a in "$@"; do echo "arg $a"; done\n', { mode: 0o755 });
  const operator = 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k';
  const proxy = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3';
  const env = (fields) => fs.writeFileSync(path.join(keys, 'hops.env'), `${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  const filled = { REDACTED_CHAIN_ID: 'thorchain-1', REDACTED_PROXY: proxy, PREFIX: 'thor', REDACTED_RPC: 'http://127.0.0.1:27147', HOPS_NODE_OPERATOR: operator, REDACTED_RELAYER_GAS_PRICE: '0rune' };
  const run = (arg = '', uid = 0) => bash(withInstall(`BOX_HOME=${q(path.join(dir, 'opt'))}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; probe_uid() { echo ${uid}; };
    cmd_link ${arg}; echo "rc=$?"`));
  env(filled);
  assert.match(run().stderr, /no relayer account key/);
  fs.writeFileSync(path.join(keys, 'relayer.key'), `${'ab'.repeat(32)}\n`, { mode: 0o400 });
  assert.match(run('', 1000).stderr, /run as root/);
  assert.match(run('--now').stderr, /--dry-run or nothing/);
  env({ ...filled, HOPS_NODE_OPERATOR: '<OPERATOR_ADDRESS>' });
  assert.match(run().stderr, /HOPS_NODE_OPERATOR .* no operator address yet \(<OPERATOR_ADDRESS>\)/);
  env({ ...filled, REDACTED_PROXY: '<STRICT_PROXY_ADDRESS>' });
  assert.match(run().stderr, /REDACTED_PROXY .* no proxy address yet/);
  env({ ...filled, REDACTED_RPC: 'http://10.0.0.5:27147' });
  assert.match(run().stderr, /REDACTED_RPC .* this host's THORNode/);
  env(filled);
  const linked = run();
  assert.match(linked.stdout, /relayer account thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2 names the node thor1qtzj/);
  const args = linked.stdout.split('\n').filter((line) => line.startsWith('arg ')).map((line) => line.slice(4));
  assert.deepEqual(args, ['link', '--key', path.join(keys, 'relayer.key'), '--operator', operator, '--proxy', proxy, '--chain-id', 'thorchain-1',
    '--rpc', 'http://127.0.0.1:27147', '--gas-price', '0rune', '--prefix', 'thor']);
  assert.match(linked.stdout, /rc=0/);
  const dry = run('--dry-run').stdout.split('\n').filter((line) => line.startsWith('arg ')).map((line) => line.slice(4));
  assert.equal(dry[dry.length - 1], '--dry-run');
  // the box's guide names the step, and the commands' list
  assert.match(read('install.sh'), /install\.sh link --dry-run && sudo .*install\.sh link/);
  assert.match(bash(withInstall('main nope')).stderr, /link \[--dry-run\]/);
}));

test('payout (errata E-79): the release\'s hops-cli reads it with the operator, the proxy and the RPC from hops.env, and signs and sends nothing; the box\'s list of steps names it', () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  const release = path.join(dir, 'opt', 'releases', 'r1');
  fs.mkdirSync(keys);
  fs.mkdirSync(release, { recursive: true });
  const operator = 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k';
  const proxy = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3';
  const env = (fields) => fs.writeFileSync(path.join(keys, 'hops.env'), `${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  const filled = { REDACTED_PROXY: proxy, REDACTED_RPC: 'http://127.0.0.1:27147', HOPS_NODE_OPERATOR: operator };
  const run = (uid = 0) => bash(withInstall(`BOX_HOME=${q(path.join(dir, 'opt'))}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; probe_uid() { echo ${uid}; };
    cmd_payout; echo "rc=$?"`));
  env(filled);
  assert.match(run().stderr, /no node release is installed yet/);
  fs.symlinkSync(release, path.join(dir, 'opt', 'current'));
  fs.writeFileSync(path.join(release, 'hops-cli'), '#!/bin/sh\nfor a in "$@"; do echo "arg $a"; done\n', { mode: 0o755 });
  assert.match(run(1000).stderr, /run as root/);
  env({ ...filled, HOPS_NODE_OPERATOR: '<OPERATOR_ADDRESS>' });
  assert.match(run().stderr, /HOPS_NODE_OPERATOR .* no operator address yet/);
  env({ ...filled, REDACTED_PROXY: '<STRICT_PROXY_ADDRESS>' });
  assert.match(run().stderr, /REDACTED_PROXY .* no proxy address yet/);
  env({ ...filled, REDACTED_RPC: 'http://10.0.0.5:27147' });
  assert.match(run().stderr, /REDACTED_RPC .* this host's THORNode/);
  env(filled);
  const read = run();
  assert.deepEqual(read.stdout.split('\n').filter((line) => line.startsWith('arg ')).map((line) => line.slice(4)),
    ['payout', '--operator', operator, '--proxy', proxy, '--rpc', 'http://127.0.0.1:27147']);
  assert.match(read.stdout, /rc=0/);
  assert.match(bash(withInstall('main nope')).stderr, /link \[--dry-run\], payout, start/);
  const install = fs.readFileSync(path.join(box, 'install.sh'), 'utf8');
  assert.match(install, /5\. Your payout, once, as soon as the registration landed/);
  assert.match(install, /hops-cli set-payout <address> \(it can only be signed after the registration\)/);
  assert.match(install, /install\.sh payout/);
}));

test('verifier (errata E-44): only the binary this package pins, answering as hops-verify2 does, installed root 0755 where hops.env names it', needsJq, () => scratch((dir) => {
  const digest = 'fa493148a771a8457a967817e92b3883f397dd7c576d9a154754036888e93d98';
  const ids = '[257,258,259,273,513,514,515,516,769,770,771]';
  // Stand-ins for the binary: the protocol's answers (an honest one, and one that names other keys).
  const standIn = (name, setDigest) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh
case "$1" in
  --info) printf '%s\\n' '{"name":"hops-verify2","protocol":1,"version":"0.1.0","vk_ids":${ids},"set_digest":"${setDigest}"}'; exit 0 ;;
  "") input="$(cat)"; case "$input" in *'"proof":"AQEBAAAAAA=="'*) printf '{"valid":false}\\n'; exit 0 ;; *) exit 2 ;; esac ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    return file;
  };
  const honest = standIn('hops-verify2', digest);
  const liar = standIn('liar', '00'.repeat(32));
  const sha = (file) => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const pinOf = (file) => JSON.stringify({ name: 'hops-verify2', protocol: 1, source: 's', build: 'b', set_digest: digest, vk_ids: JSON.parse(ids),
    binaries: { 'linux-x64': file ? { sha256: sha(file), bytes: fs.statSync(file).size } : null, 'darwin-arm64': null } });
  const pin = path.join(dir, 'pin.json');
  const etc = path.join(dir, 'etc');
  const target = path.join(dir, 'opt', 'bin', 'hops-verify');
  fs.mkdirSync(etc);
  fs.writeFileSync(path.join(etc, 'hops.env'), `REDACTED_CHAIN_ID=thorchain-1\nHOPS_INDEPENDENT_VERIFIER=command:${target}\n`);
  const release = path.join(dir, 'opt', 'releases', 'r1');
  fs.mkdirSync(release, { recursive: true });
  const run = (file, { active = false } = {}) => bash(withInstall(`BOX_HOME=${q(path.join(dir, 'opt'))}; KEYS_DIR=${q(etc)}; HOPS_ENV=${q(path.join(etc, 'hops.env'))};
    probe_uid() { echo 0; }; service_active() { ${active ? 'return 0' : 'return 1'}; }; systemctl() { echo "systemctl $*"; };
    verifier_pin() { echo ${q(pin)}; }; box_platform() { echo linux-x64; }; cmd_verifier ${q(file)}; echo "rc=$?"`));
  const state = () => bash(withInstall(`BOX_HOME=${q(path.join(dir, 'opt'))}; HOPS_ENV=${q(path.join(etc, 'hops.env'))}; box_platform() { echo linux-x64; }; verifier_state`)).stdout;

  assert.match(state(), /hops-verify: missing \(install\.sh verifier FILE\)/);
  fs.writeFileSync(pin, pinOf(undefined));
  assert.match(run(honest).stderr, /pins no independent verifier for linux-x64 yet/);
  fs.writeFileSync(pin, pinOf(honest));
  assert.match(run(liar).stderr, /is not the release's hops-verify2 for linux-x64: SHA-256 [0-9a-f]{64}, this package pins/);
  assert.match(run(path.join(dir, 'missing')).stderr, /give the verifier binary/);
  assert(!fs.existsSync(target), 'nothing installed');
  // The pinned bytes that answer otherwise (another set digest): refused, nothing left behind.
  fs.writeFileSync(pin, pinOf(liar));
  assert.match(run(liar).stderr, /does not answer as hops-verify2 does/);
  assert(!fs.existsSync(target) && !fs.existsSync(`${target}.new`));
  // The pinned binary: installed where hops.env names it, 0755, the same bytes; no release in service yet, nothing restarted.
  fs.writeFileSync(pin, pinOf(honest));
  const first = run(honest, { active: true });
  assert.match(first.stdout, /independent verifier installed: .*hops-verify \(hops-verify2 for linux-x64, SHA-256 [0-9a-f]{64}, set_digest fa493148/);
  assert.doesNotMatch(first.stdout, /systemctl restart|run install\.sh upgrade/, 'no release in service yet: install.sh stages this package\'s');
  assert.equal(fs.statSync(target).mode & 0o777, 0o755);
  assert.deepEqual(fs.readFileSync(target), fs.readFileSync(honest));
  // The release in service pins it: the running node restarts with it, and status says it is the pin.
  fs.writeFileSync(path.join(release, 'independent-verifier.json'), pinOf(honest));
  fs.symlinkSync(release, path.join(dir, 'opt', 'current'));
  assert.match(run(honest, { active: true }).stdout, /systemctl restart redacted-hops\.service/);
  assert.match(state(), /hops-verify: the release's pinned hops-verify2 \([0-9a-f]{64}\)/);
  // The release in service pins another binary: no restart (its bootstrap would refuse this one), the upgrade is named.
  fs.writeFileSync(path.join(release, 'independent-verifier.json'), pinOf(liar));
  const other = run(honest, { active: true });
  assert.match(other.stdout, /the node release in service pins another verifier \([0-9a-f]{64}\): run install\.sh upgrade/);
  assert.doesNotMatch(other.stdout, /systemctl restart/);
  assert.match(state(), /NOT the release's pin/);
  fs.writeFileSync(path.join(release, 'independent-verifier.json'), pinOf(undefined));
  assert.match(state(), /the node release in service pins none for linux-x64/);
}));

test('upgrade and rollback: `current` moves atomically and `previous` remembers the release before', () => scratch((dir) => {
  for (const id of ['r1', 'r2']) fs.mkdirSync(path.join(dir, 'releases', id), { recursive: true });
  const run = (body) => bash(withInstall(`BOX_HOME=${q(dir)}; KEYS_DIR=${q(path.join(dir, 'etc'))}; probe_uid() { echo 0; }; service_active() { return 0; }; systemctl() { echo "systemctl $*"; }; ${body}`));
  run(`switch_current ${q(path.join(dir, 'releases', 'r1'))}`);
  assert.equal(fs.readlinkSync(path.join(dir, 'current')), path.join(dir, 'releases', 'r1'));
  assert(!fs.existsSync(path.join(dir, 'previous')));
  run(`switch_current ${q(path.join(dir, 'releases', 'r2'))}`);
  assert.equal(fs.readlinkSync(path.join(dir, 'current')), path.join(dir, 'releases', 'r2'));
  assert.equal(fs.readFileSync(path.join(dir, 'previous'), 'utf8').trim(), path.join(dir, 'releases', 'r1'));
  const back = run('cmd_rollback');
  assert.match(back.stdout, /systemctl restart redacted-hops\.service/);
  assert.equal(fs.readlinkSync(path.join(dir, 'current')), path.join(dir, 'releases', 'r1'));
}));

test('POST-REVIEW3-FIX node (install.sh:981, :1000): status reads the resync timer from systemd; upgrade turns it on at BOX_RESYNC_DAYS=0 and keeps a hand\'s off at another value', needsJq, () => {
  // systemctl stand-in: the timer's state from a file (enabled/active or disabled/inactive), every call recorded; enable --now turns it on.
  const run = (dir, body) => bash(withInstall(`BOX_HOME=${q(dir)}; KEYS_DIR=${q(path.join(dir, 'etc'))}; HOPS_ENV=${q(path.join(dir, 'etc', 'hops.env'))}; probe_uid() { echo 0; };
    systemctl() {
      echo "systemctl $*" >> ${q(path.join(dir, 'calls'))}
      case "$*" in
        'is-enabled redacted-hops-resync.timer') read -r enabled _ < ${q(path.join(dir, 'timer'))}; echo "$enabled"; [ "$enabled" = enabled ] ;;
        'is-active redacted-hops-resync.timer') read -r _ active < ${q(path.join(dir, 'timer'))}; echo "$active"; [ "$active" = active ] ;;
        'enable --now redacted-hops-resync.timer') echo 'enabled active' > ${q(path.join(dir, 'timer'))} ;;
      esac
    }
    compose() { echo "compose $*"; }; stage_release() { echo ${q(path.join(dir, 'releases', 'r2'))}; }; bootstrap_check() { return 0; }
    copy_files() { :; }; ensure_ozone_key() { return 0; }; switch_current() { :; }; service_active() { return 1; }
    probe_docker() { return 1; }; thornode_rpc() { return 1; }; verifier_state() { echo none; }; open_placeholders() { :; }
    ${body}; echo "rc=$?"`));
  const setUp = (dir, env, timer) => {
    fs.mkdirSync(path.join(dir, 'etc'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'etc', 'hops.env'), '');
    fs.writeFileSync(path.join(dir, '.env'), env);
    fs.writeFileSync(path.join(dir, 'timer'), `${timer}\n`);
    fs.rmSync(path.join(dir, 'calls'), { force: true });
  };
  const calls = (dir) => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8') : '');
  const resyncLine = (result) => result.stdout.split('\n').find((line) => line.startsWith('redacted-strict: rolling resync:')) ?? '';
  // BOX_RESYNC_DAYS=0, the timer off as a package before POST-REVIEW2-FIX node left it. Before: upgrade enabled nothing, and status said
  // "the daily timer still removes a second THORNode" from BOX_RESYNC_DAYS alone.
  for (const env of ['BOX_THORNODE=box\nBOX_RESYNC_DAYS=0\n', 'BOX_THORNODE=box\n']) scratch((dir) => {
    setUp(dir, env, 'disabled inactive');
    const before = run(dir, 'cmd_status');
    assert.match(before.stdout, /rc=0/, before.stderr);
    assert.match(resyncLine(before), /its daily timer does not run \(redacted-hops-resync\.timer: disabled, inactive\)/);
    assert.match(resyncLine(before), /no run removes a second THORNode a resync left over \(the disk guard does, at its critical line\); systemctl enable --now redacted-hops-resync\.timer turns it on/);
    assert.doesNotMatch(resyncLine(before), /still removes/);
    const upgraded = run(dir, 'cmd_upgrade');
    assert.match(upgraded.stdout, /rc=0/, upgraded.stderr);
    assert.match(calls(dir), /^systemctl enable --now redacted-hops-resync\.timer$/m, env);
    assert.match(upgraded.stdout, /the rolling resync's timer was off \(disabled, inactive\); it is turned on/);
    if (env.includes('DAYS=0')) assert.doesNotMatch(upgraded.stdout, /resyncs every/);
    else assert.match(upgraded.stdout, /with BOX_RESYNC_DAYS not set it resyncs every 14 days, as rolling-resync\.sh reads it \(BOX_RESYNC_DAYS=0 in .*\/\.env keeps only the removal\)/);
    const after = run(dir, 'cmd_status');
    assert.match(resyncLine(after), env.includes('DAYS=0')
      ? /^redacted-strict: rolling resync: off \(BOX_RESYNC_DAYS=0\); its daily timer \(redacted-hops-resync\.timer: enabled, active\) still removes a second THORNode a resync left over$/
      : /^redacted-strict: rolling resync: every 14 days by its daily timer \(redacted-hops-resync\.timer: enabled, active\), which also removes a second THORNode a resync left over/);
  });
  // BOX_RESYNC_DAYS=14 and the timer off: a hand turned it off (this package and the ones before turn it on there); it stays off.
  scratch((dir) => {
    setUp(dir, 'BOX_THORNODE=box\nBOX_RESYNC_DAYS=14\n', 'disabled inactive');
    const upgraded = run(dir, 'cmd_upgrade');
    assert.match(upgraded.stdout, /rc=0/, upgraded.stderr);
    assert.doesNotMatch(calls(dir), /^systemctl enable/m);
    assert.match(upgraded.stdout, /the rolling resync's timer stays off as it was turned off \(redacted-hops-resync\.timer: disabled, inactive\)/);
    assert.match(resyncLine(run(dir, 'cmd_status')), /its daily timer does not run \(redacted-hops-resync\.timer: disabled, inactive\), so no resync is due by it \(BOX_RESYNC_DAYS=14\)/);
  });
  // On already: upgrade says nothing of it (enable --now at 0 changes nothing); status names it.
  scratch((dir) => {
    setUp(dir, 'BOX_THORNODE=box\nBOX_RESYNC_DAYS=14\n', 'enabled active');
    const upgraded = run(dir, 'cmd_upgrade');
    assert.doesNotMatch(upgraded.stdout, /resync's timer/);
    assert.doesNotMatch(calls(dir), /^systemctl enable/m);
    assert.match(resyncLine(run(dir, 'cmd_status')), /every 14 days by its daily timer \(redacted-hops-resync\.timer: enabled, active\)/);
  });
  // An external THORNode: no timer of the box's, nothing enabled, status as before.
  scratch((dir) => {
    setUp(dir, 'BOX_THORNODE=external\nBOX_TLS=nginx\nBOX_RESYNC_DAYS=0\n', 'disabled inactive');
    const upgraded = run(dir, 'cmd_upgrade');
    assert.match(upgraded.stdout, /rc=0/, upgraded.stderr);
    assert.doesNotMatch(calls(dir), /^systemctl enable/m);
    assert.match(resyncLine(run(dir, 'cmd_status')), /rolling resync: none \(the external THORNode's history, index and resync are its operator's\)/);
  });
});

test('resync and uninstall ask first, and without a terminal need BOX_YES=1; keys are never removed', () => scratch((dir) => {
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'thornode', 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), `BOX_DATA=${data}\n`);
  const run = (body, env = {}) => bash(withInstall(`BOX_HOME=${q(dir)}; KEYS_DIR=${q(path.join(dir, 'etc'))}; UNIT_DIR=${q(path.join(dir, 'units'))}; probe_uid() { echo 0; };
    compose() { echo "compose $*"; }; systemctl() { echo "systemctl $*"; }; probe_docker() { return 0; }
    ${body}; echo "rc=$?"`), { env });
  const refused = run('cmd_resync');
  assert.match(refused.stderr, /BOX_YES=1/);
  assert(fs.existsSync(path.join(data, 'thornode', 'data')));
  assert.match(refused.stderr, /the own-funds index cannot continue/);
  // --rolling hands over to rolling-resync.sh (no question: the running THORNode is never touched until the switch). POST-REVIEW2-FIX
  // node (review 2, install.sh:1041): as a unit of its own (systemd-run, as the timer's service: 72 hours, a stop reaches the script
  // alone, 15 minutes for a switch), never in this terminal (before: exec here, so a closed SSH session ended it mid-sync and left its
  // second THORNode running). Not on a terminal, the log is not followed.
  fs.writeFileSync(path.join(dir, 'rolling-resync.sh'), '#!/bin/sh\necho "rolling $*"\n', { mode: 0o755 });
  const rolling = run('systemd-run() { echo "systemd-run $*"; }; journalctl() { echo "journalctl $*"; }; cmd_resync --rolling');
  assert.match(rolling.stdout, /rc=0/, rolling.stderr);
  assert.doesNotMatch(rolling.stdout, /^rolling --now$/m, 'not run in this terminal');
  const started = rolling.stdout.split('\n').find((line) => line.startsWith('systemd-run '));
  assert.ok(started, rolling.stdout);
  // POST-REVIEW3-FIX node (install.sh:1048): after Docker and wanting it, as the timer's service (redacted-hops-resync.service).
  for (const part of ['--unit=redacted-hops-resync-now', '--collect', '--property=After=docker.service', '--property=Wants=docker.service',
    '--property=TimeoutStartSec=72h', '--property=TimeoutStopSec=15min', '--property=KillMode=mixed',
    '--property=UMask=0022', `--setenv=BOX_HOME=${dir}`, `${dir}/rolling-resync.sh --now`]) assert.ok(started.includes(part), `${part}: ${started}`);
  const unit = read('redacted-hops-resync.service');
  for (const line of ['After=docker.service', 'Wants=docker.service']) assert.match(unit, new RegExp(`^${line.replace('.', '\\.')}$`, 'm'), `the timer's service has ${line} too`);
  assert.match(rolling.stdout, /the rolling resync runs as redacted-hops-resync-now \(hours; closing this terminal does not stop it/);
  assert.doesNotMatch(rolling.stdout, /^journalctl /m, 'not followed off a terminal');
  const busy = run('systemd-run() { return 1; }; cmd_resync --rolling');
  assert.match(busy.stderr, /could not be started as redacted-hops-resync-now \(one may run already/);
  const resynced = run('cmd_resync', { BOX_YES: '1' });
  assert.match(resynced.stdout, /compose stop thornode[\s\S]*compose up -d thornode/);
  assert(!fs.existsSync(path.join(data, 'thornode', 'data')) && fs.existsSync(path.join(data, 'thornode')));
  fs.mkdirSync(path.join(dir, 'etc'));
  fs.writeFileSync(path.join(dir, 'etc', 'relayer.key'), 'k');
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), '');
  const removed = run('cmd_uninstall', { BOX_YES: '1' });
  assert.match(removed.stdout, /systemctl disable --now redacted-hops\.service redacted-hops\.socket redacted-hops-diskguard\.timer redacted-hops-resync\.timer/);
  assert.match(removed.stdout, /systemctl stop redacted-hops-resync\.service redacted-hops-resync-now\.service/);
  assert.match(removed.stdout, /compose --profile resync down/);
  assert(fs.existsSync(path.join(dir, 'etc', 'relayer.key')) && fs.existsSync(data), 'keys and data stay without --purge');
}));

// --- THORNode from a published snapshot ---------------------------------------------------------------------------------------------------------

const OWN_MANIFEST = 'https://snapshots.example.org/thornode/latest.json';
const LIQUIFY_LIST = 'https://snapshot-api.liquify.com/files/by-network/thorchain?type=mainnet-pruned';
const LIQUIFY_ID = '5b346bde-7a1b-5c92-bedb-72036b67bd03';
const epoch = (iso) => Date.parse(iso) / 1000;

// A box with THORNode's data (an unfinished first state sync: its mark beside the data), an archive of another THORNode's data
// (its own config and validator state inside, which must never be taken), and stand-ins for the network, the disk and Docker.
const snapshotBox = (dir, options = {}) => {
  const data = path.join(dir, 'data');
  const home = path.join(data, 'thornode');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'genesis.json'), '{"chain_id":"thorchain-1"}');
  fs.writeFileSync(path.join(home, 'config', 'node_key.json'), 'this box\'s node key');
  fs.writeFileSync(path.join(home, 'data', 'state.db'), 'old');
  fs.writeFileSync(path.join(home, 'data', 'priv_validator_state.json'), '{"height":"29000000"}');
  fs.writeFileSync(path.join(home, '.box-first-sync'), '');
  const source = path.join(dir, 'source');
  fs.mkdirSync(path.join(source, 'data', 'application.db'), { recursive: true });
  fs.mkdirSync(path.join(source, 'config'), { recursive: true });
  fs.writeFileSync(path.join(source, 'data', 'state.db'), 'new');
  fs.writeFileSync(path.join(source, 'data', 'application.db', '000001.ldb'), 'table');
  fs.writeFileSync(path.join(source, 'data', 'priv_validator_state.json'), '{"height":"1"}');
  fs.writeFileSync(path.join(source, 'config', 'node_key.json'), 'the publisher\'s node key');
  const archive = path.join(dir, 'archive.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', source, 'data', 'config']);
  const bytes = fs.readFileSync(archive);
  const sha = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const manifest = { format: 'redacted-thornode-snapshot/1', chain_id: 'thorchain-1', block_height: options.ownHeight ?? 29110000,
    created_at: '2026-12-16T00:05:00Z', file: '29110000_thorchain-1.tar.gz', size_bytes: bytes.length, sha256: options.ownSha ?? sha };
  const liquify = { count: 1, files: [{ block_height: 29101740, created_at: '2026-12-15T09:07:00+00:00', display_name: '29101740_thorchain-1_pruned.tar.gz',
    id: LIQUIFY_ID, sha256: sha, size_bytes: bytes.length, type: 'mainnet-pruned' }, { block_height: 29999999, created_at: '2026-12-15T09:07:00+00:00',
    display_name: 'archive.tar.gz', id: LIQUIFY_ID, sha256: sha, size_bytes: bytes.length, type: 'mainnet-archive' }] };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'liquify.json'), JSON.stringify(liquify));
  fs.writeFileSync(path.join(dir, '.env'), `BOX_DATA=${data}\nBOX_SNAPSHOT_SOURCES=${options.sources ?? `${OWN_MANIFEST} ${LIQUIFY_LIST}`}\n${options.env ?? ''}`);
  const calls = path.join(dir, 'calls');
  const run = (args = '', more = '') => {
    fs.rmSync(calls, { force: true });
    const result = bash(`source ${q(path.join(box, 'snapshot.sh'))}; ${unprivileged}
      BOX_HOME=${q(dir)}; RESYNC_LOCK=${q(path.join(dir, 'lock'))}; PROC_DIR=${q(path.join(dir, 'proc'))}; GUARD_STATE=${q(path.join(dir, 'guard'))}
      probe_uid() { echo 0; }; probe_now() { echo ${options.now ?? epoch('2026-12-16T06:00:00Z')}; }; probe_free_bytes() { echo ${options.free ?? 1e12}; }
      fetch() { case "$1" in ${q(OWN_MANIFEST)}) ${options.ownDown ? 'return 22' : `cat ${q(path.join(dir, 'manifest.json'))}`} ;; ${q(LIQUIFY_LIST)}) cat ${q(path.join(dir, 'liquify.json'))} ;; *) return 22 ;; esac; }
      fetch_post() { echo "post $1" >> ${q(calls)}; echo '{"urls":{"DE":"https://dl.example.org/signed/1"}}'; }
      download() { echo "download $1" >> ${q(calls)}; cp ${q(archive)} "$2"; }
      unpack() { echo unpack >> ${q(calls)}; ${options.unpackFails ? 'return 2' : 'tar -xzf "$1" -C "$2"'}; }
      can_unpack_into() { ${options.unreachable ? 'return 1' : 'return 0'}; }; own_unpacked() { echo own >> ${q(calls)}; }
      stop_thornode() { echo stop >> ${q(calls)}; }; start_thornode() { echo start >> ${q(calls)}; }; pause() { :; }
      ${more}
      ( main ${args} ); echo "rc=$?"`);
    const lines = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [];
    return { ...result, calls: lines };
  };
  const untouched = () => {
    assert.equal(fs.readFileSync(path.join(home, 'data', 'state.db'), 'utf8'), 'old');
    assert(fs.existsSync(path.join(home, '.box-first-sync')));
  };
  return { data, home, run, untouched, size: bytes.length };
};

test('snapshot: the archive with the highest block over the sources, Liquify\'s pruned list read too; --check says it and changes nothing', needsJq, () => scratch((dir) => {
  const { run, untouched } = snapshotBox(dir);
  const check = run('--check');
  assert.match(check.stdout, /rc=0/, check.stderr);
  assert.match(check.stdout, /the archive: block 29110000, 5 hours old, .* \(29110000_thorchain-1\.tar\.gz, https:\/\/snapshots\.example\.org\/thornode\/\)/);
  assert.match(check.stdout, /room: .* free, .* needed; install\.sh snapshot takes it/);
  assert.deepEqual(check.calls, [], 'nothing downloaded, nothing stopped');
  untouched();
  assert(!fs.existsSync(path.join(dir, 'lock')), '--check takes no lock');
  // A lower block on the own manifest: Liquify's (its mainnet-pruned archive only, not a higher archive of another type).
  const lower = snapshotBox(path.join(dir, 'lower'), { ownHeight: 29000000 });
  fs.mkdirSync(path.join(dir, 'lower'), { recursive: true });
  assert.match(lower.run('--check').stdout, /the archive: block 29101740, 20 hours old, .*\(29101740_thorchain-1_pruned\.tar\.gz, Liquify\)/);
}));

test('snapshot: the restore takes the archive\'s data only, keeps this box\'s config and validator state, and removes the first sync\'s mark', needsJq, () => scratch((dir) => {
  const { home, data, run } = snapshotBox(dir, { ownDown: true });
  fs.mkdirSync(path.join(dir, 'guard'));
  fs.writeFileSync(path.join(dir, 'guard', 'samples'), '1797300000 900000000\n');
  fs.writeFileSync(path.join(dir, 'guard', 'level'), 'ok\n');
  const done = run();
  assert.match(done.stdout, /rc=0/, done.stderr);
  // Liquify's archive (the own source did not answer): its URL asked for at the try, signed.
  assert.deepEqual(done.calls, [`post https://snapshot-api.liquify.com/files/${LIQUIFY_ID}/download-url`, 'download https://dl.example.org/signed/1', 'stop', 'unpack', 'own', 'start']);
  assert.equal(fs.readFileSync(path.join(home, 'data', 'state.db'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(home, 'data', 'application.db', '000001.ldb'), 'utf8'), 'table');
  assert.equal(fs.readFileSync(path.join(home, 'data', 'priv_validator_state.json'), 'utf8'), '{"height":"29000000"}', 'this box\'s validator state');
  assert.equal(fs.readFileSync(path.join(home, 'config', 'node_key.json'), 'utf8'), 'this box\'s node key', 'never the archive\'s config');
  assert(!fs.existsSync(path.join(home, '.box-first-sync')), 'thornode-start.sh would wipe the restored data with the mark');
  assert.deepEqual(fs.readdirSync(data).sort(), ['snapshot', 'thornode'], 'no data aside, no unpacking directory left');
  assert.deepEqual(fs.readdirSync(path.join(data, 'snapshot')), [], 'the archive goes');
  assert(!fs.existsSync(path.join(dir, 'lock')), 'the lock goes');
  assert(!fs.existsSync(path.join(dir, 'guard', 'samples')), 'the disk guard measures its growth anew: the restore is no growth');
  assert(fs.existsSync(path.join(dir, 'guard', 'level')), 'the guard\'s other state stays');
  assert.match(done.stdout, /THORNode starts from block 29101740/);
}));

test('snapshot: refusals that leave THORNode as it is (too old, no room, a wrong SHA-256, a resync running, an external THORNode)', needsJq, () => scratch((dir) => {
  const old = snapshotBox(path.join(dir, 'old'), { now: epoch('2026-12-20T00:00:00Z') });
  const stale = old.run();
  assert.match(stale.stderr, /the newest archive \(block 29110000, 29110000_thorchain-1\.tar\.gz\) is 95 hours old, more than BOX_SNAPSHOT_MAX_AGE_HOURS \(72\); THORNode was not touched/);
  assert.deepEqual(stale.calls, []);
  old.untouched();
  // Room: the download, three times its size for the unpacking and the disk guard's critical line (60 GiB).
  const small = snapshotBox(path.join(dir, 'small'), { free: 60 * 1073741824 });
  const full = small.run();
  assert.match(full.stderr, /60\.0 GiB free on the data disk; the download, its unpacking \(3 times its size\) and the disk guard's critical line \(60 GiB\) need/);
  assert.deepEqual(full.calls, []);
  small.untouched();
  const wrong = snapshotBox(path.join(dir, 'wrong'), { ownSha: 'a'.repeat(64) });
  const bad = wrong.run();
  assert.match(bad.stderr, /the archive's SHA-256 is not the published one: removed; THORNode was not touched/);
  assert.deepEqual(bad.calls, ['download https://snapshots.example.org/thornode/29110000_thorchain-1.tar.gz']);
  assert.deepEqual(fs.readdirSync(path.join(wrong.data, 'snapshot')), []);
  wrong.untouched();
  // A rolling resync (or another restore) that holds the lock: refused before anything is read.
  const busy = snapshotBox(path.join(dir, 'busy'));
  fs.mkdirSync(path.join(dir, 'busy', 'lock'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'busy', 'lock', 'pid'), '4242\n');
  fs.writeFileSync(path.join(dir, 'busy', 'lock', 'id'), 'boot-b 777\n');
  const held = busy.run('', 'process_id() { [ "$1" = 4242 ] && echo "boot-b 777" || true; }');
  assert.match(held.stderr, /a rolling resync or another snapshot restore is running \(pid 4242\); nothing was changed/);
  assert.deepEqual(held.calls, []);
  busy.untouched();
  const unreachable = snapshotBox(path.join(dir, 'unreachable'), { unreachable: true }).run();
  assert.match(unreachable.stderr, /cannot reach .*thornode\.snapshot: a directory above it lets no other account pass \(chmod o\+x\); THORNode was not touched/);
  assert(!unreachable.calls.includes('stop'));
  const external = snapshotBox(path.join(dir, 'external'), { env: 'BOX_THORNODE=external\n' }).run();
  assert.match(external.stderr, /THORNode is external \(BOX_THORNODE=external\): not this box's to replace; nothing was changed/);
  const user = snapshotBox(path.join(dir, 'user')).run('', 'probe_uid() { echo 1000; }');
  assert.match(user.stderr, /run as root \(sudo\)/);
}));

test('snapshot: an unpacking that fails puts the old data back and starts THORNode on it; the archive stays for the next try', needsJq, () => scratch((dir) => {
  const { home, data, run, untouched } = snapshotBox(dir, { unpackFails: true });
  const failed = run();
  assert.match(failed.stderr, /the archive could not be unpacked \(or holds no data\/state\.db\); THORNode runs on its data as before\. The archive stays in .*29110000_thorchain-1\.tar\.gz/);
  assert.deepEqual(failed.calls, ['download https://snapshots.example.org/thornode/29110000_thorchain-1.tar.gz', 'stop', 'unpack', 'start']);
  untouched();
  assert.equal(fs.readFileSync(path.join(home, 'data', 'priv_validator_state.json'), 'utf8'), '{"height":"29000000"}');
  assert.deepEqual(fs.readdirSync(data).sort(), ['snapshot', 'thornode']);
  assert.deepEqual(fs.readdirSync(path.join(data, 'snapshot')), ['29110000_thorchain-1.tar.gz']);
  // The next try uses it: no second download.
  const again = snapshotBox(path.join(dir, 'again'));
  fs.mkdirSync(path.join(again.data, 'snapshot'), { recursive: true });
  fs.copyFileSync(path.join(dir, 'again', 'archive.tar.gz'), path.join(again.data, 'snapshot', '29110000_thorchain-1.tar.gz'));
  fs.writeFileSync(path.join(again.data, 'snapshot', 'older.tar.gz.part'), 'x');
  const kept = again.run();
  assert.match(kept.stdout, /rc=0/, kept.stderr);
  assert.deepEqual(kept.calls, ['stop', 'unpack', 'own', 'start'], 'the archive in place, checked again, not downloaded again');
}));

test('snapshot: the unpacking itself, as root never: the archive\'s config, keys, validator state, WAL and wasm cache stay out', () => {
  const script = read('snapshot.sh');
  const unpack = script.slice(script.indexOf('unpack() {'), script.indexOf('# Whether UNPACK_UID'));
  assert.match(unpack, /setpriv --reuid="\$\{UNPACK_UID\}" --regid="\$\{UNPACK_UID\}" --clear-groups --no-new-privs\s*\\\s*tar -xf - -C "\$\{into\}" --no-same-owner --no-same-permissions --anchored/);
  for (const name of ['config', 'keyring-file', 'data/priv_validator_state.json', 'data/cs.wal', 'data/wasm/cache', 'data/snapshots']) {
    assert(unpack.includes(`--exclude=${name} `) || unpack.includes(`--exclude=${name}\n`), name);
    assert(unpack.includes(`--exclude=./${name}`), `./${name}`);
  }
  assert.match(script, /^UNPACK_UID=65534$/m);
  // The default sources: the box's own published archive first, Liquify's list after it.
  assert.match(script, /^DEFAULT_SOURCES="https:\/\/node\.redacted\.money\/snapshots\/latest\.json https:\/\/snapshot-api\.liquify\.com\/files\/by-network\/thorchain\?type=mainnet-pruned"$/m);
  // The lock is the rolling resync's (the same place and holder identity), so the two never run at once.
  const defaults = bash(`source ${q(path.join(box, 'snapshot.sh'))}; echo "$RESYNC_LOCK"; echo "$PROC_DIR"`);
  assert.equal(defaults.stdout, '/run/redacted-hops/resync.lock\n/proc\n');
});

test('install.sh snapshot: asks first, runs snapshot.sh as a unit of its own; --check runs it here; refused for an external THORNode', () => scratch((dir) => {
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'thornode', 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), `BOX_DATA=${data}\n`);
  const run = (body, env = {}) => bash(withInstall(`BOX_HOME=${q(dir)}; KEYS_DIR=${q(path.join(dir, 'etc'))}; UNIT_DIR=${q(path.join(dir, 'units'))}; probe_uid() { echo 0; };
    systemd-run() { echo "systemd-run $*"; }; journalctl() { echo "journalctl $*"; }; ${body}; echo "rc=$?"`), { env });
  assert.match(run('cmd_snapshot').stderr, /no snapshot\.sh in .*: run install\.sh upgrade \(from this package\) first/);
  fs.writeFileSync(path.join(dir, 'snapshot.sh'), '#!/bin/sh\necho "snapshot $*"\n', { mode: 0o755 });
  const check = run('cmd_snapshot --check');
  assert.match(check.stdout, /^snapshot --check$/m);
  assert.match(check.stdout, /rc=0/);
  const asked = run('cmd_snapshot');
  assert.match(asked.stderr, /BOX_YES=1/);
  assert.doesNotMatch(asked.stdout, /systemd-run/);
  const started = run('cmd_snapshot', { BOX_YES: '1' });
  const line = started.stdout.split('\n').find((entry) => entry.startsWith('systemd-run '));
  assert.ok(line, started.stdout + started.stderr);
  for (const part of ['--unit=redacted-hops-snapshot', '--collect', '--property=After=docker.service', '--property=Wants=docker.service',
    '--property=TimeoutStopSec=30min', '--property=KillMode=mixed', `--setenv=BOX_HOME=${dir}`, `${dir}/snapshot.sh`]) assert.ok(line.includes(part), `${part}: ${line}`);
  assert.match(started.stdout, /the restore runs as redacted-hops-snapshot/);
  assert.doesNotMatch(started.stdout, /^journalctl /m, 'not followed off a terminal');
  assert.match(run('cmd_snapshot --now').stderr, /unknown option --now \(--check\)/);
  assert.match(run('main help').stderr, /snapshot \[--check\]/);
  fs.writeFileSync(path.join(dir, '.env'), `BOX_DATA=${data}\nBOX_THORNODE=external\nBOX_TLS=nginx\n`);
  assert.match(run('cmd_snapshot', { BOX_YES: '1' }).stderr, /THORNode is external \(BOX_THORNODE=external\): this box holds no data of it to replace/);
  // The box's own THORNode gets snapshot.sh placed with the other scripts (install and upgrade).
  fs.writeFileSync(path.join(dir, '.env'), `BOX_DATA=${data}\nBOX_THORNODE=box\nBOX_TLS=caddy\n`);
  fs.rmSync(path.join(dir, 'snapshot.sh'));
  fs.mkdirSync(path.join(dir, 'units'));
  const placed = run('copy_files');
  assert.match(placed.stdout, /rc=0/, placed.stderr);
  assert.equal(fs.readFileSync(path.join(dir, 'snapshot.sh'), 'utf8'), read('snapshot.sh'));
  assert.equal(fs.statSync(path.join(dir, 'snapshot.sh')).mode & 0o777, 0o755);
}));

// --- the own-funds index and the rolling resync -------------------------------------------------------------------------------------------------

test('index: what the node reports, or the files on disk while it is down; --rebuild stops the node, moves the index aside and starts it again', needsJq, () => scratch((dir) => {
  const index = path.join(dir, 'index');
  fs.mkdirSync(path.join(index, 'ledgers'), { recursive: true });
  fs.writeFileSync(path.join(index, 'ledgers', 'thor1a.json'), '{}\n{}\n');
  fs.writeFileSync(path.join(index, 'ledgers', 'thor1b.json'), '{}\n{}\n');
  const run = (body, env = {}) => bash(withInstall(`BOX_HOME=${q(dir)}; BOX_INDEX_DIR=${q(index)}; probe_uid() { echo 0; };
    systemctl() { echo "systemctl $*"; }; node_get() { echo '{"jobs":{"own_funds_index":{"accounts":12,"indexed":11,"unindexable":1,"oldest_height":500}}}'; }
    ${body}; echo "rc=$?"`), { env });
  const down = run('service_active() { return 1; }; cmd_index');
  assert.match(down.stdout, /the node is not running; the index on disk: 2 account\(s\)/);
  const up = run('service_active() { return 0; }; cmd_index');
  assert.match(up.stdout, /own-funds index: \{"accounts":12,"indexed":11,"unindexable":1,"oldest_height":500\}/);
  assert.match(run('service_active() { return 0; }; cmd_index --rebuild').stderr, /BOX_YES=1/, 'asks first');
  const rebuilt = run('service_active() { return 0; }; cmd_index --rebuild', { BOX_YES: '1' });
  assert.match(rebuilt.stdout, /systemctl stop redacted-hops\.service[\s\S]*moved to .*index\.retired-[\s\S]*systemctl start redacted-hops\.service/);
  assert(!fs.existsSync(index), 'moved aside, not deleted');
  assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith('index.retired-')).length, 1);
}));

test('reindex-account (CR-6, REVIEW4-node M3): the release\'s hops-cli as the node\'s user (setpriv), with hops.env and the service\'s HOPS_STATE_DIR only, umask 077; refused unless root, with no release, settings or index', () => scratch((dir) => {
  const home = path.join(dir, 'opt');
  const release = path.join(home, 'releases', 'r1');
  const keys = path.join(dir, 'etc');
  const state = path.join(dir, 'state');
  const stubs = path.join(dir, 'bin');
  for (const made of [release, keys, stubs]) fs.mkdirSync(made, { recursive: true });
  // setpriv (stand-in): what it was asked, the umask and the environment it got, then the command after `--`.
  fs.writeFileSync(path.join(stubs, 'setpriv'), '#!/bin/sh\necho "setpriv $*"\necho "umask $(umask)"\nenv | sort | sed "s/^/env /"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  // What the service's UnsetEnvironment removes, written into hops.env by mistake: removed here too.
  fs.writeFileSync(path.join(keys, 'hops.env'), 'REDACTED_CHAIN_ID=thorchain-1\nHOPS_ROLES=relay,attest,watch,blob\nNODE_OPTIONS=--require=/tmp/x.js\n' +
    'HOPS_ATTEST_KEY_FILE=/etc/redacted-node/hops-attest.key\nREDACTED_RELAYER_KEY=kept-out\nREDACTED_SCREENING_OZONE_API_KEY=kept-out\nHOPS_LISTEN_FD=3\n');
  const run = (args, uid = 0) => bash(withInstall(`BOX_HOME=${q(home)}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; NODE_STATE_DIR=${q(state)}; probe_uid() { echo ${uid}; };
    main reindex-account ${args}; echo "rc=$?"`), { env: { PATH: `${stubs}:${process.env.PATH}`, OPERATOR_SECRET: 'kept-out' } });
  const args = `--account thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm --archive 'https://a.example,https://b.example'`;
  assert.match(run(args, 1000).stderr, /run as root/);
  assert.match(run(args).stderr, /no node release is installed yet/);
  fs.symlinkSync(release, path.join(home, 'current'));
  fs.writeFileSync(path.join(release, 'hops-cli'), '#!/bin/sh\nfor a in "$@"; do echo "arg $a"; done\n', { mode: 0o755 });
  assert.match(run(args).stderr, /no own-funds index at .*own-funds-index/);
  fs.mkdirSync(path.join(state, 'own-funds-index'), { recursive: true });
  assert.match(run('').stderr, /reindex-account --account <address> --archive/);
  const done = run(args);
  const lines = done.stdout.split('\n');
  assert.ok(lines.includes(`setpriv --reuid=redacted-node --regid=redacted-node --init-groups --inh-caps=-all --no-new-privs -- ${path.join(home, 'current', 'hops-cli')} reindex-account --account thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm --archive https://a.example,https://b.example`), done.stdout);
  assert.ok(lines.includes('umask 0077'));
  const env = lines.filter((line) => line.startsWith('env ')).map((line) => line.slice(4));
  for (const wanted of [`HOPS_STATE_DIR=${state}`, 'REDACTED_CHAIN_ID=thorchain-1', 'HOPS_ROLES=relay,attest,watch,blob', 'LANG=C.UTF-8', `PATH=${path.join(home, 'current', 'runtime', 'bin')}:/usr/bin:/bin`]) {
    assert.ok(env.includes(wanted), `${wanted} in ${env.join(' ')}`);
  }
  assert.ok(!env.some((line) => line.startsWith('OPERATOR_SECRET=') || line.startsWith('CREDENTIALS_DIRECTORY=')), 'nothing of the caller\'s environment');
  for (const removed of ['NODE_OPTIONS', 'HOPS_ATTEST_KEY_FILE', 'REDACTED_RELAYER_KEY', 'REDACTED_SCREENING_OZONE_API_KEY', 'HOPS_LISTEN_FD']) {
    assert.ok(!env.some((line) => line.startsWith(`${removed}=`)), `${removed}: the service's UnsetEnvironment, removed here too`);
  }
  assert.deepEqual(lines.filter((line) => line.startsWith('arg ')).map((line) => line.slice(4)),
    ['reindex-account', '--account', 'thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm', '--archive', 'https://a.example,https://b.example']);
  assert.match(done.stdout, /rc=0/);
  // hops-cli's own refusal comes back as the command's.
  fs.writeFileSync(path.join(release, 'hops-cli'), '#!/bin/sh\necho "refused" >&2\nexit 3\n', { mode: 0o755 });
  assert.match(run(args).stdout, /rc=3/);
  assert.match(bash(withInstall('main nope')).stderr, /index \[--rebuild\], reindex-account, resync/);
  assert.match(read('install.sh'), /install\.sh reindex-account --account <address> --archive <url>,<url>\[,<url>\] \| --archive <url> --own-archive/);
}));

test('resync units: a oneshot service with hours to spare, a daily timer at night that catches up a missed night', () => {
  const service = read('redacted-hops-resync.service');
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^ExecStart=\/opt\/redacted-hops\/rolling-resync\.sh$/m);
  assert.match(service, /^TimeoutStartSec=72h$/m);
  // POST-REVIEW2-FIX node: a stop reaches the script alone, which removes its second THORNode (before the switch) or finishes the switch.
  assert.match(service, /^KillMode=mixed$/m);
  assert.match(service, /^TimeoutStopSec=15min$/m);
  const timer = read('redacted-hops-resync.timer');
  assert.match(timer, /^OnCalendar=\*-\*-\* 03:00:00 UTC$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^RandomizedDelaySec=1h$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
});

/**
 * POST-REVIEW2-FIX node: stand-ins for process_id and process_cmd (rolling-resync.sh, disk-guard.sh): `live` maps a pid to the identity
 * and command line of the process that has it; the shell running the script is "boot-test self", any other pid runs nothing.
 */
const liveProcesses = (live) => `
    process_id() { case "$1" in ${Object.entries(live).map(([pid, item]) => `${pid}) echo ${q(item.id)} ;;`).join(' ')} *) [ "$1" = "$$" ] && echo 'boot-test self' || true ;; esac; }
    process_cmd() { case "$1" in ${Object.entries(live).map(([pid, item]) => `${pid}) echo ${q(item.cmd ?? 'node')} ;;`).join(' ')} *) [ "$1" = "$$" ] && echo 'bash rolling-resync.sh' || true ;; esac; }`;

/**
 * rolling-resync.sh against stand-ins: the data directory in a scratch, THORNode's answers scripted per RPC (a list of sync states the
 * new node goes through, one per probe), the node's index heights likewise, every action logged, every pause instant.
 * POST-REVIEW2-FIX node: `lock` a lock under /run as this package writes it (its pid and the identity it recorded), `legacyLock` the pid
 * of a lock an earlier package wrote in the guard's state, `live` the processes that run (pid: their identity and command line; the run
 * itself is "boot-test self"), `stopAt` a signal the run gets after its `count`th action of that name (pause, stop), `currentAfter` what
 * THORNode answers once it runs on the new data. POST-REVIEW4-FIX node: `uid` the user the run is (0: root, as the timer and sudo run it).
 */
const resync = (dir, { args = '', env = {}, now = 1_760_000_000, synced = 1_760_000_000 - 100 * 86_400, free = 400, available = 20,
  current = 'synced', next = ['catching_up', 'catching_up', 'synced'], earliest = 28_000_000, index = ['27_999_000', '28_000_100'], lock,
  legacyLock = '', live = {}, stopAt, currentAfter, used = 100, frees = [], leftoverGib = 0, container = false, uid = 0 } = {}) => {
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'thornode', 'config'), { recursive: true });
  // POST-REVIEW1-FIX node (5): a second THORNode left over by a resync that did not finish: its data (leftoverGib of the disk, which
  // every free-space probe sees taken while it is there) and/or its container.
  if (leftoverGib) { fs.mkdirSync(path.join(data, 'thornode-next', 'config'), { recursive: true }); fs.writeFileSync(path.join(data, 'thornode-next', 'marker'), 'leftover'); fs.writeFileSync(path.join(data, 'thornode-next', 'leftover'), ''); }
  if (container) fs.writeFileSync(path.join(dir, 'next-container'), '');
  fs.writeFileSync(path.join(data, 'thornode', 'config', 'genesis.json'), '{}');
  fs.writeFileSync(path.join(data, 'thornode', 'marker'), 'old');
  fs.writeFileSync(path.join(dir, '.env'), `BOX_DOMAIN=node.example.org\nBOX_DATA=${data}\n${Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'next-states'), next.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'index-heights'), index.map((item) => String(item).replace(/_/g, '')).join('\n') + '\n');
  // FOCUSED-GAP node: the free space each later probe sees (one line a probe, the last one stays); the first probe sees `free`.
  fs.writeFileSync(path.join(dir, 'frees'), [free, ...frees].join('\n') + '\n');
  if (lock) { fs.mkdirSync(path.join(dir, 'run', 'resync.lock'), { recursive: true }); fs.writeFileSync(path.join(dir, 'run', 'resync.lock', 'pid'), lock.pid); fs.writeFileSync(path.join(dir, 'run', 'resync.lock', 'id'), lock.id); }
  if (legacyLock) { fs.mkdirSync(path.join(dir, 'guard', 'resync.lock'), { recursive: true }); fs.writeFileSync(path.join(dir, 'guard', 'resync.lock', 'pid'), legacyLock); }
  const script = `source ${q(path.join(box, 'rolling-resync.sh'))}; ${unprivileged}
    BOX_HOME=${q(dir)}; GUARD_STATE=${q(path.join(dir, 'guard'))}; RESYNC_LOCK=${q(path.join(dir, 'run', 'resync.lock'))}
    ${liveProcesses(live)}
    stop_after() { ${stopAt ? `[ "$1" = ${q(stopAt.action)} ] && [ "$(grep -c "^$1" ${q(path.join(dir, 'actions'))})" = ${stopAt.count ?? 1} ] && kill -s ${stopAt.signal ?? 'TERM'} $$;` : ''} return 0; }
    probe_now() { echo ${now}; }; probe_synced_at() { echo ${synced}; }; probe_available_gib() { echo ${available}; }; probe_uid() { echo ${uid}; }
    probe_used_gib() { case "$1" in */thornode-next) echo ${leftoverGib} ;; *) echo ${used} ;; esac; }
    probe_free_gib() {
      local free; free="$(head -n 1 ${q(path.join(dir, 'frees'))})"
      [ -f ${q(path.join(data, 'thornode-next', 'leftover'))} ] && [[ "$free" =~ ^[0-9]+$ ]] && free=$((free - ${leftoverGib}))
      echo "$free"
      [ "$(wc -l < ${q(path.join(dir, 'frees'))})" -gt 1 ] && sed -i.bak '1d' ${q(path.join(dir, 'frees'))}
      return 0
    }
    next_container() { [ -f ${q(path.join(dir, 'next-container'))} ] && echo 0123abcd || true; }
    # The new THORNode's state advances one line per probe; the current one answers one state throughout.
    thornode_status() {
      local state
      if [ "$1" = "\${NEXT_RPC}" ]; then state="$(head -n 1 ${q(path.join(dir, 'next-states'))})"; sed -i.bak '1{/./d;}' ${q(path.join(dir, 'next-states'))} 2> /dev/null || true; [ -n "$state" ] || state=synced
      else state=${q(current)}; [ -f ${q(path.join(dir, 'data', 'thornode', 'marker'))} ] || state=down
        ${currentAfter ? `[ "$(cat ${q(path.join(dir, 'data', 'thornode', 'marker'))} 2> /dev/null)" = new ] && state=${q(currentAfter)};` : ''}
      fi
      case "$state" in synced) echo '{"result":{"sync_info":{"catching_up":false,"earliest_block_height":"${earliest}"}}}' ;;
        catching_up) echo '{"result":{"sync_info":{"catching_up":true}}}' ;; *) return 1 ;; esac
    }
    node_get() {
      local height; height="$(head -n 1 ${q(path.join(dir, 'index-heights'))})"; [ -n "$height" ] || { echo '{"jobs":{}}'; return 0; }
      [ "$(wc -l < ${q(path.join(dir, 'index-heights'))})" -gt 1 ] && sed -i.bak '1d' ${q(path.join(dir, 'index-heights'))}
      echo '{"jobs":{"own_funds_index":{"indexed":3,"oldest_height":'"$height"'}}}'
    }
    start_next() { echo start-next >> ${q(path.join(dir, 'actions'))}; mkdir -p ${q(path.join(dir, 'data', 'thornode-next', 'config'))}; echo new > ${q(path.join(dir, 'data', 'thornode-next', 'marker'))}; }
    remove_next() { echo remove-next >> ${q(path.join(dir, 'actions'))}; rm -f ${q(path.join(dir, 'next-container'))}; }
    stop_thornode() { echo stop >> ${q(path.join(dir, 'actions'))}; stop_after stop; }
    start_thornode() { echo start >> ${q(path.join(dir, 'actions'))}; }
    pause() { echo "pause $1" >> ${q(path.join(dir, 'actions'))}; stop_after pause; }
    alert() { echo "$1" >> ${q(path.join(dir, 'alerts'))}; }
    set +e; main ${args}; echo "rc=$?"`;
  const result = bash(script);
  const lines = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').filter(Boolean) : []);
  const marker = (name) => (fs.existsSync(path.join(data, name, 'marker')) ? fs.readFileSync(path.join(data, name, 'marker'), 'utf8').trim() : undefined);
  return { ...result, actions: lines('actions'), alerts: lines('alerts'), marker };
};

test('rolling resync: off, not due, due without room (an alert, nothing started), and --check says where things stand', needsJq, () => {
  scratch((dir) => {
    const off = resync(dir, { env: { BOX_RESYNC_DAYS: 0 } });
    assert.match(off.stdout, /off \(BOX_RESYNC_DAYS=0[;)][\s\S]*rc=0/);
    assert.deepEqual([off.actions, off.alerts], [[], []]);
  });
  scratch((dir) => {
    const early = resync(dir, { synced: 1_760_000_000 - 10 * 86_400 });
    assert.match(early.stdout, /not due: the data was synced 10 days ago \(every 14 days\)[\s\S]*rc=0/);
    assert.deepEqual(early.actions, []);
  });
  scratch((dir) => {
    const cramped = resync(dir, { free: 100, available: 8 });
    assert.match(cramped.stdout, /rc=1/);
    assert.deepEqual(cramped.actions, []);
    assert.match(cramped.alerts[0], /due \(the data was synced 100 days ago\) but cannot run: 100 GiB free on the data disk \(196 needed.*; 8 GiB of memory available \(16 needed/);
    assert.match(cramped.alerts[0], /resync by hand \(install\.sh resync: the own-funds index then starts over\)/);
  });
  scratch((dir) => {
    const down = resync(dir, { current: 'down' });
    assert.match(down.alerts[0], /THORNode is down \(it must be in sync to keep serving\)/);
  });
  scratch((dir) => {
    const check = resync(dir, { args: '--check', synced: 1_760_000_000 - 10 * 86_400 });
    assert.match(check.stdout, /data synced 10 days ago \(resync every 14 days: not due\); 400 GiB free \(196 needed\), 20 GiB of memory available, THORNode synced; index: 3 accounts, oldest checkpoint 27999000/);
    assert.match(check.stdout, /a rolling resync could run now[\s\S]*rc=0/);
    assert.deepEqual([check.actions, check.alerts], [[], []]);
    const blocked = resync(dir, { args: '--check', free: 10 });
    assert.match(blocked.stdout, /a rolling resync cannot run now: 10 GiB free/);
  });
});

test('POST-REVIEW3-FIX node (rolling-resync.sh:201): --check with a resync running says so, and calls its second THORNode no leftover', needsJq, () => {
  // A resync holds the lock (this package's, or an earlier package's whose pid runs rolling-resync.sh) and its second THORNode syncs
  // with 90 GiB. Before: --check called it a leftover a run removes first and counted its 90 GiB as free (150 GiB free on the disk:
  // 240, "could run now"; 100 GiB: 190 of 196), where the timer run and --now in the same state say a resync is running and touch
  // nothing. The stand-in's `free` is the disk's free space with the second THORNode's 90 GiB not yet taken.
  for (const [name, holding] of [
    ['this package\'s lock', { lock: { pid: '4242', id: 'boot-b 777' }, live: { 4242: { id: 'boot-b 777', cmd: 'bash /opt/redacted-hops/rolling-resync.sh' } } }],
    ['an earlier package\'s lock', { legacyLock: '5151', live: { 5151: { id: 'boot-b 5', cmd: 'bash /opt/redacted-hops/rolling-resync.sh --now' } } }],
  ]) {
    for (const free of [240, 190]) {
      scratch((dir) => {
        const check = resync(dir, { args: '--check', leftoverGib: 90, container: true, free, ...holding });
        const pid = holding.lock ? '4242' : '5151';
        assert.match(check.stdout, new RegExp(`a rolling resync is running \\(pid ${pid}\\)[\\s\\S]*rc=0`), `${name}, ${free} GiB: ${check.stdout}${check.stderr}`);
        assert.doesNotMatch(check.stdout, /left over|counted as free|could run now|cannot run now/, `${name}, ${free} GiB`);
        assert.deepEqual([check.actions, check.alerts, check.marker('thornode-next'), fs.existsSync(path.join(dir, 'next-container'))], [[], [], 'leftover', true], `${name}, ${free} GiB`);
        // The run's own lock stays as it was: --check takes none.
        if (holding.lock) assert.equal(fs.readFileSync(path.join(dir, 'run', 'resync.lock', 'pid'), 'utf8'), '4242');
        else assert.equal(fs.readFileSync(path.join(dir, 'guard', 'resync.lock', 'pid'), 'utf8'), '5151');
      });
    }
  }
  // Without a holder the same second THORNode is a leftover, as before: named, its room counted as free, nothing removed by --check.
  scratch((dir) => {
    const check = resync(dir, { args: '--check', leftoverGib: 90, container: true, free: 240 });
    assert.match(check.stdout, /a second THORNode is left over \(90 GiB, counted as free\): a run removes it first/);
    assert.match(check.stdout, /240 GiB free \(196 needed\)[\s\S]*a rolling resync could run now/);
    assert.deepEqual([check.actions, check.marker('thornode-next')], [[], 'leftover']);
  });
  // The guide says so.
  const guide = fs.readFileSync(path.join(repository, 'docs', 'OPERATOR-GUIDE-STRICT.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(guide, /`--check` names it and counts its room as free; while a resync runs, `--check` says so and names no leftover/);
});

test('POST-REVIEW4-FIX node (rolling-resync.sh:178): every mode refuses a run that is not root, --check too, and the guide says sudo', needsJq, () => {
  // The lock is root's (0700) and the box's .env root's (0600). Before, --check run by another user (the guide gave it without sudo)
  // found no holder, called a running resync's second THORNode a leftover a run removes first, counted its 90 GiB as free ("could run
  // now") and read every setting at its default. Now a run that is not root reads nothing and changes nothing, in every mode; the
  // stand-ins below can read the lock and the settings, so before the change each of these runs went on as root's would.
  for (const args of ['--check', '--now', '']) {
    for (const [name, holding] of [
      ['a resync running', { lock: { pid: '4242', id: 'boot-b 777' }, live: { 4242: { id: 'boot-b 777', cmd: 'bash /opt/redacted-hops/rolling-resync.sh' } } }],
      ['no resync running', {}],
    ]) {
      scratch((dir) => {
        const run = resync(dir, { args, uid: 1000, leftoverGib: 90, container: true, free: 240, ...holding });
        const label = `${args || 'timer'}, ${name}: ${run.stdout}${run.stderr}`;
        assert.match(run.stderr, /run as root \(sudo\): the resync's lock and the box's settings are root's; nothing was read or changed/, label);
        assert.equal(run.status, 1, label);
        assert.doesNotMatch(run.stdout, /rc=0|left over|counted as free|could run now|cannot run now|is running|due|starting/, label);
        assert.deepEqual([run.actions, run.alerts, run.marker('thornode-next'), run.marker('thornode'), fs.existsSync(path.join(dir, 'next-container'))], [[], [], 'leftover', 'old', true], label);
        if (holding.lock) assert.equal(fs.readFileSync(path.join(dir, 'run', 'resync.lock', 'pid'), 'utf8'), '4242', label);
        else assert(!fs.existsSync(path.join(dir, 'run', 'resync.lock')), `${label}: no lock taken`);
      });
    }
  }
  // As root (the timer, sudo) the same --check reads the lock: a resync is running, no leftover.
  scratch((dir) => {
    const check = resync(dir, { args: '--check', leftoverGib: 90, container: true, free: 240, lock: { pid: '4242', id: 'boot-b 777' }, live: { 4242: { id: 'boot-b 777', cmd: 'bash /opt/redacted-hops/rolling-resync.sh' } } });
    assert.match(check.stdout, /a rolling resync is running \(pid 4242\)[\s\S]*rc=0/, check.stderr);
  });
  // The guide gives --check with sudo, at both places, and nowhere without.
  const guide = fs.readFileSync(path.join(repository, 'docs', 'OPERATOR-GUIDE-STRICT.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(guide, /`sudo \/opt\/redacted-hops\/rolling-resync\.sh --check` says whether one is due and possible/);
  assert.match(guide, /`sudo \/opt\/redacted-hops\/rolling-resync\.sh --check` says how much/);
  assert.doesNotMatch(guide, /`(?!sudo )[^`]*rolling-resync\.sh --check`/);
});

test('rolling resync: the new THORNode syncs beside the old, the index catches up past its first block, then the switch; the old data goes', needsJq, () => scratch((dir) => {
  const done = resync(dir);
  assert.match(done.stdout, /rc=0/, done.stderr);
  assert.deepEqual(done.actions, ['remove-next', 'start-next', 'pause 60', 'pause 60', 'pause 300', 'stop', 'remove-next', 'start'], 'a leftover next node is removed first');
  assert.deepEqual([done.marker('thornode'), done.marker('thornode-old'), done.marker('thornode-next')], ['new', undefined, undefined]);
  assert.match(done.alerts[0], /starting a new state sync beside the running THORNode \(400 GiB free; the data was synced 100 days ago\)/);
  assert.match(done.alerts[1], /done; the history now starts at block 28000000, the old data is removed, the own-funds index continues/);
  assert.match(done.stdout, /the own-funds index is at or past block 28000000 \(oldest checkpoint 28000100\)/);
  assert(!fs.existsSync(path.join(dir, 'run', 'resync.lock')) && !fs.existsSync(path.join(dir, 'guard', 'resync.lock')), 'the lock is released');
}));

test('rolling resync: --now runs although not due; a node without an index waits for nothing; a running resync is not doubled', needsJq, () => {
  scratch((dir) => {
    const now = resync(dir, { args: '--now', synced: 1_760_000_000 - 10 * 86_400, index: [''] });
    assert.match(now.stdout, /the node reports no own-funds index[\s\S]*rc=0/);
    assert.deepEqual(now.actions, ['remove-next', 'start-next', 'pause 60', 'pause 60', 'stop', 'remove-next', 'start']);
  });
  scratch((dir) => {
    const twice = resync(dir, { lock: { pid: '4242', id: 'boot-b 777' }, live: { 4242: { id: 'boot-b 777', cmd: 'bash /opt/redacted-hops/rolling-resync.sh' } } });
    assert.match(twice.stdout, /a rolling resync is running \(pid 4242\)/);
    assert.deepEqual(twice.actions, []);
  });
});

test('rolling resync: gives up, keeping the running THORNode, when the new one never syncs or the index does not catch up in time', needsJq, () => {
  scratch((dir) => {
    const never = resync(dir, { env: { BOX_RESYNC_SYNC_HOURS: 1 }, next: Array(70).fill('catching_up') });
    assert.match(never.stdout, /rc=1/);
    assert.match(never.alerts[1], /the new THORNode is catching_up after 1 hours; giving up/);
    assert.deepEqual(never.actions.filter((action) => !action.startsWith('pause')), ['remove-next', 'start-next', 'remove-next']);
    assert.deepEqual([never.marker('thornode'), never.marker('thornode-next')], ['old', undefined]);
  });
  scratch((dir) => {
    const behind = resync(dir, { env: { BOX_RESYNC_WAIT_HOURS: 1 }, index: ['27999000'] });
    assert.match(behind.stdout, /rc=1/);
    assert.match(behind.alerts[1], /the own-funds index did not catch up past block 28000000 in 1 hours \(oldest checkpoint 27999000\); giving up/);
    assert.deepEqual(behind.actions.filter((action) => !action.startsWith('pause')), ['remove-next', 'start-next', 'remove-next']);
    assert.equal(behind.marker('thornode'), 'old');
  });
});

/**
 * FOCUSED-GAP node (R16): the room a rolling resync needs is not a fixed 150 GiB. It needs the second THORNode's peak (BOX_RESYNC_PEAK_GIB,
 * 136) above the disk guard's critical line, so that neither the guard's 507 for new blobs nor its stop of THORNode is ever reached by the
 * resync; and it watches the room while the new node fills. POST-REVIEW1-FIX node (7): the peak is the one estimate. A state sync fetches
 * the chain's state, not the running THORNode's blocks and transaction index, so the running one's size (which grows by 0.65 GB a day of
 * index) refused a bloated box, the very box a resync is for; the room read at every look while the new node fills is the safety net.
 */
test('rolling resync: the room it needs is the peak above the disk guard\'s critical line; the 30.11. case is refused before anything starts', needsJq, () => {
  scratch((dir) => {
    // node1 on 30.11.: 163 GiB free, the guard's stop line 70 and critical line 90 (136 + 90 = 226): a static 150 let it start.
    const node1 = resync(dir, { free: 163, used: 176, env: { BOX_DISK_STOP_GIB: 70, BOX_DISK_CRITICAL_GIB: 90 } });
    assert.match(node1.stdout, /rc=1/);
    assert.deepEqual(node1.actions, [], 'nothing is started');
    assert.match(node1.alerts[0], /cannot run: 163 GiB free on the data disk \(226 needed: a second THORNode's peak of 136 GiB above the disk guard's critical line of 90 GiB\)/);
  });
  scratch((dir) => {
    // POST-REVIEW1-FIX node (7): a bloated box (the running THORNode at 176 GiB, 200 free) has room for the peak above the critical line
    // (196) and resyncs; the size of the running data is not read at all.
    const bloated = resync(dir, { free: 200, used: 176 });
    assert.match(bloated.stdout, /rc=0/, bloated.stderr + bloated.alerts.join('\n'));
    assert.deepEqual(bloated.actions, ['remove-next', 'start-next', 'pause 60', 'pause 60', 'pause 300', 'stop', 'remove-next', 'start']);
    assert.equal(bloated.marker('thornode'), 'new');
    const unreadable = resync(dir, { args: '--check', free: 200, used: '' });
    assert.match(unreadable.stdout, /200 GiB free \(196 needed\)[\s\S]*a rolling resync could run now/);
  });
  scratch((dir) => {
    // A small running THORNode: the measured peak counts (136 + 60).
    const peak = resync(dir, { args: '--check', free: 190, used: 120 });
    assert.match(peak.stdout, /190 GiB free \(196 needed\)/);
    assert.match(peak.stdout, /a rolling resync cannot run now: 190 GiB free on the data disk \(196 needed: a second THORNode's peak of 136 GiB/);
    // BOX_RESYNC_FREE_GIB stays a floor an operator can raise.
    const floor = resync(dir, { args: '--check', free: 250, used: 120, env: { BOX_RESYNC_FREE_GIB: 300 } });
    assert.match(floor.stdout, /250 GiB free \(300 needed\)[\s\S]*cannot run now: 250 GiB free/);
  });
  scratch((dir) => {
    // A free space that cannot be read is no room.
    const unknown = resync(dir, { free: 'x' });
    assert.match(unknown.stdout, /rc=1/);
    assert.deepEqual(unknown.actions, []);
    assert.match(unknown.alerts[0], /the free space on the data disk cannot be read/);
  });
  scratch((dir) => {
    const bad = resync(dir, { env: { BOX_RESYNC_PEAK_GIB: 'lots' } });
    assert.match(bad.stderr, /whole numbers/);
    assert.deepEqual(bad.actions, []);
  });
});

/**
 * POST-REVIEW1-FIX node (5): a second THORNode left over by a resync that did not finish (a reboot or a kill: its container restarts by
 * itself; or the give-up when the new node does not say where its history starts) was counted against the room and never removed: with
 * 150 to 195 GiB free beside it the timer alerted "cannot run" every day and kept it, while it kept filling the disk. The lock comes first,
 * the leftover (container and data) goes before anything is measured, every give-up removes the new data, and --check names it.
 */
test('rolling resync: a leftover second THORNode is removed (container and data) before the room is measured; a running resync\'s is not touched', needsJq, () => {
  // 316 GiB free without the leftover; 150, 170 and 195 GiB free beside it (below the 196 needed).
  for (const beside of [150, 170, 195]) {
    scratch((dir) => {
      const left = resync(dir, { free: 316, leftoverGib: 316 - beside, container: true });
      assert.match(left.stdout, /rc=0/, `${beside}: ${left.stderr}${left.alerts.join('\n')}`);
      assert.match(left.alerts[0], /a second THORNode was left over by a resync that did not finish; it is removed \(container and data\)/, String(beside));
      assert.match(left.alerts[1], /starting a new state sync beside the running THORNode \(316 GiB free; /, String(beside));
      assert.deepEqual(left.actions, ['remove-next', 'remove-next', 'start-next', 'pause 60', 'pause 60', 'pause 300', 'stop', 'remove-next', 'start'], String(beside));
      assert.deepEqual([left.marker('thornode'), left.marker('thornode-next'), left.marker('thornode-old')], ['new', undefined, undefined], String(beside));
      assert(!fs.existsSync(path.join(dir, 'next-container')), 'the container is removed');
    });
  }
  scratch((dir) => {
    // Not due: the timer's daily run removes it all the same (it fills the disk whether or not a resync is due).
    const early = resync(dir, { synced: 1_760_000_000 - 10 * 86_400, leftoverGib: 40 });
    assert.match(early.stdout, /not due: the data was synced 10 days ago[\s\S]*rc=0/);
    assert.deepEqual([early.actions, early.marker('thornode-next'), early.marker('thornode')], [['remove-next'], undefined, 'old']);
    assert(!fs.existsSync(path.join(dir, 'data', 'thornode-next')), 'its data is removed');
  });
  scratch((dir) => {
    // Its container alone (the data already gone) is a leftover too.
    const only = resync(dir, { synced: 1_760_000_000 - 10 * 86_400, container: true });
    assert.deepEqual([only.actions, fs.existsSync(path.join(dir, 'next-container'))], [['remove-next'], false]);
    assert.match(only.alerts[0], /left over/);
  });
  scratch((dir) => {
    // A resync that runs (its lock names the live process it recorded) owns its second THORNode: nothing is touched.
    const running = resync(dir, { lock: { pid: '4242', id: 'boot-b 777' }, live: { 4242: { id: 'boot-b 777', cmd: 'bash /opt/redacted-hops/rolling-resync.sh' } }, leftoverGib: 100, container: true });
    assert.match(running.stdout, /a rolling resync is running \(pid 4242\)/);
    assert.deepEqual([running.actions, running.alerts, running.marker('thornode-next'), fs.existsSync(path.join(dir, 'next-container'))], [[], [], 'leftover', true]);
  });
  scratch((dir) => {
    // --check changes nothing, names the leftover and counts its room as free for the verdict.
    const check = resync(dir, { args: '--check', free: 316, leftoverGib: 146, container: true });
    assert.match(check.stdout, /316 GiB free \(196 needed\)/);
    assert.match(check.stdout, /a second THORNode is left over \(146 GiB, counted as free\): a run removes it first/);
    assert.match(check.stdout, /a rolling resync could run now[\s\S]*rc=0/);
    assert.deepEqual([check.actions, check.alerts, check.marker('thornode-next')], [[], [], 'leftover']);
  });
  scratch((dir) => {
    // The give-up when the new THORNode does not say where its history starts removes its data too (before: its container only).
    const blind = resync(dir, { earliest: '' });
    assert.match(blind.stdout, /rc=1/);
    assert.match(blind.alerts[1], /the new THORNode does not say where its history starts; giving up/);
    assert.deepEqual(blind.actions.filter((action) => !action.startsWith('pause')), ['remove-next', 'start-next', 'remove-next']);
    assert.deepEqual([blind.marker('thornode'), blind.marker('thornode-next')], ['old', undefined]);
    assert(!fs.existsSync(path.join(dir, 'data', 'thornode-next')), 'its data is removed');
  });
});

test('rolling resync: gives up when free space falls to the disk guard\'s critical line while the new THORNode syncs or the index catches up', needsJq, () => {
  scratch((dir) => {
    // 400 GiB at the start, 300 at the first look, then 50: below the critical line of 60 while the new node still syncs.
    const filling = resync(dir, { frees: [300, 50] });
    assert.match(filling.stdout, /rc=1/);
    assert.deepEqual(filling.actions, ['remove-next', 'start-next', 'pause 60', 'remove-next'], 'the running THORNode is never stopped');
    assert.match(filling.alerts[1], /50 GiB free on the data disk, below the disk guard's critical line of 60 GiB, while the new THORNode synced; giving up/);
    assert.deepEqual([filling.marker('thornode'), filling.marker('thornode-next')], ['old', undefined]);
  });
  scratch((dir) => {
    const waiting = resync(dir, { next: ['synced'], index: ['27999000', '27999000', '28000100'], frees: [300, 40] });
    assert.match(waiting.stdout, /rc=1/);
    assert.deepEqual(waiting.actions, ['remove-next', 'start-next', 'remove-next']);
    assert.match(waiting.alerts[1], /40 GiB free on the data disk, below the disk guard's critical line of 60 GiB, while the own-funds index caught up; giving up/);
    assert.equal(waiting.marker('thornode'), 'old');
  });
  scratch((dir) => {
    // A node without an index goes straight to the switch: the last look is before the running THORNode is stopped.
    const late = resync(dir, { next: ['synced'], index: [''], frees: [300, 40] });
    assert.match(late.stdout, /rc=1/);
    assert.deepEqual(late.actions, ['remove-next', 'start-next', 'remove-next'], 'the running THORNode is not stopped');
    assert.match(late.alerts[1], /40 GiB free on the data disk, below the disk guard's critical line of 60 GiB, before the switch; giving up/);
    assert.deepEqual([late.marker('thornode'), late.marker('thornode-next')], ['old', undefined]);
  });
  scratch((dir) => {
    const blind = resync(dir, { frees: ['x'] });
    assert.match(blind.stdout, /rc=1/);
    assert.match(blind.alerts[1], /free space on the data disk cannot be read while the new THORNode synced; giving up/);
    assert.equal(blind.marker('thornode'), 'old');
  });
});

/**
 * POST-REVIEW2-FIX node (review 2, items 3 and 7: rolling-resync.sh:127-130, disk-guard.sh:59): the lock lived in the guard's state on
 * disk (kept across a reboot) and counted as held while `kill -0` on its pid succeeded. A kill -9 or a reset during a resync left it, and
 * once the kernel gave its pid to another long-lived process, every daily run said "a rolling resync is running" (rc 0) and kept a
 * leftover second THORNode, and the disk guard stopped the leftover as a running resync's and then THORNode. The lock is under /run now
 * (a reboot clears it) and holds its process's identity (this boot's id and the process's start); a pid that is another process is no
 * holder, and a lock an earlier package wrote counts only while its pid runs rolling-resync.sh.
 */
test('POST-REVIEW2-FIX node (3, 7): the resync lock is under /run and held only by the process it recorded; a pid another process got is no holder', needsJq, () => {
  scratch((dir) => {
    // A lock an earlier package wrote (the guard's state, its pid only), left by a kill -9 or a reset, whose pid is another live
    // process (this test's own runner). Before: "a rolling resync is running (pid ...)", rc 0, the leftover kept.
    const legacy = resync(dir, { legacyLock: String(process.pid), synced: 1_760_000_000 - 10 * 86_400, leftoverGib: 40, container: true });
    assert.doesNotMatch(legacy.stdout, /is running/);
    assert.deepEqual([legacy.actions, legacy.marker('thornode-next')], [['remove-next'], undefined]);
    assert(!fs.existsSync(path.join(dir, 'guard', 'resync.lock')), 'the stale lock of the earlier package is removed');
  });
  scratch((dir) => {
    // A resync killed with kill -9 (no reboot): its lock names pid 4242 as boot-b 777; pid 4242 is another process now (boot-b 999).
    const reused = resync(dir, { lock: { pid: '4242', id: 'boot-b 777' }, live: { 4242: { id: 'boot-b 999' } }, synced: 1_760_000_000 - 10 * 86_400, leftoverGib: 40, container: true });
    assert.match(reused.stdout, /not due: the data was synced 10 days ago[\s\S]*rc=0/, reused.stderr);
    assert.doesNotMatch(reused.stdout, /is running/);
    assert.deepEqual([reused.actions, reused.marker('thornode-next'), fs.existsSync(path.join(dir, 'next-container'))], [['remove-next'], undefined, false]);
    assert.match(reused.alerts[0], /left over/);
    assert(!fs.existsSync(path.join(dir, 'run', 'resync.lock')), 'the stale lock was taken over and released');
  });
  scratch((dir) => {
    // Its pid running rolling-resync.sh (an earlier package's resync, during an upgrade): held, nothing touched.
    fs.mkdirSync(path.join(dir, 'data', 'thornode-next'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'thornode-next', 'marker'), 'theirs');
    const older = resync(dir, { legacyLock: '5151', live: { 5151: { id: 'boot-b 5', cmd: 'bash /opt/redacted-hops/rolling-resync.sh --now' } } });
    assert.match(older.stdout, /a rolling resync is running \(pid 5151\)/);
    assert.deepEqual([older.actions, older.marker('thornode-next')], [[], 'theirs']);
  });
  scratch((dir) => {
    // The identity as /proc gives it: the boot's id and the 22nd field of stat, read after a command name with spaces and parentheses.
    const proc = path.join(dir, 'proc');
    fs.mkdirSync(path.join(proc, 'sys', 'kernel', 'random'), { recursive: true });
    fs.writeFileSync(path.join(proc, 'sys', 'kernel', 'random', 'boot_id'), 'b1d0c0de-0000-4000-8000-000000000001\n');
    fs.mkdirSync(path.join(proc, '4242'));
    const fields = Array.from({ length: 50 }, (_value, index) => String(index + 3));
    fs.writeFileSync(path.join(proc, '4242', 'stat'), `4242 (odd) name) ${fields.join(' ')}\n`);
    fs.writeFileSync(path.join(proc, '4242', 'cmdline'), 'bash\0/opt/redacted-hops/rolling-resync.sh\0--now\0');
    for (const script of ['rolling-resync.sh', 'disk-guard.sh']) {
      const read = bash(`source ${q(path.join(box, script))}; PROC_DIR=${q(proc)}; process_id 4242; echo "[$(process_id 4343)]"; process_cmd 4242; echo`);
      assert.equal(read.stdout, 'b1d0c0de-0000-4000-8000-000000000001 22\n[]\nbash /opt/redacted-hops/rolling-resync.sh --now \n', script);
    }
  });
  for (const script of ['rolling-resync.sh', 'disk-guard.sh']) {
    const defaults = bash(`source ${q(path.join(box, script))}; echo "$RESYNC_LOCK"; echo "$PROC_DIR"`);
    assert.equal(defaults.stdout, '/run/redacted-hops/resync.lock\n/proc\n', script);
  }
});

/**
 * POST-REVIEW2-FIX node (review 2, item 6: install.sh:679 and :1041): the timer was off at BOX_RESYNC_DAYS=0, so no run removed a
 * leftover second THORNode; `install.sh resync --rolling` ran the resync in the operator's terminal (exec), so a closed SSH session's
 * HUP ended it mid-sync with the second THORNode left running (its container restarts by itself), and a stop of the timer's service
 * did the same. A stop before the switch now removes the second THORNode, container and data; during the switch it waits until
 * THORNode runs on the new data.
 */
test('POST-REVIEW2-FIX node (6): a rolling resync that is stopped removes its second THORNode before the switch, finishes a switch it is in, and keeps the old data after it', needsJq, () => {
  scratch((dir) => {
    // TERM (systemctl stop) while the new THORNode syncs. Before: the run ended, its second THORNode (container and data) stayed.
    const syncing = resync(dir, { stopAt: { action: 'pause', count: 1, signal: 'TERM' }, container: false });
    assert.deepEqual(syncing.actions, ['remove-next', 'start-next', 'pause 60', 'remove-next'], syncing.stderr);
    assert.match(syncing.alerts.at(-1), /stopped before the switch; the second THORNode is removed \(container and data\); the running THORNode was never touched/);
    assert.deepEqual([syncing.marker('thornode'), syncing.marker('thornode-next')], ['old', undefined]);
    assert(!fs.existsSync(path.join(dir, 'run', 'resync.lock')), 'the lock is released');
  });
  scratch((dir) => {
    // HUP (a closed terminal) while the own-funds index catches up: the same.
    const waiting = resync(dir, { next: ['synced'], index: ['27999000', '27999000', '28000100'], stopAt: { action: 'pause', count: 1, signal: 'HUP' } });
    assert.deepEqual(waiting.actions, ['remove-next', 'start-next', 'pause 300', 'remove-next'], waiting.stderr);
    assert.deepEqual([waiting.marker('thornode'), waiting.marker('thornode-next')], ['old', undefined]);
  });
  scratch((dir) => {
    // TERM while the old THORNode stops for the switch: the switch finishes (THORNode on the new data), then the run ends. Before: it
    // ended after the stop, THORNode stopped, its data in place and the second THORNode's beside it.
    const switching = resync(dir, { stopAt: { action: 'stop', count: 1, signal: 'TERM' } });
    assert.deepEqual(switching.actions, ['remove-next', 'start-next', 'pause 60', 'pause 60', 'pause 300', 'stop', 'remove-next', 'start'], switching.stderr);
    assert.match(switching.stdout, /rc=1/);
    assert.match(switching.alerts.at(-1), /stopped during the switch; THORNode was started on the new data \(its history starts at block 28000000\); the old data is kept in .*thornode-old: remove it once THORNode is in sync/);
    assert.deepEqual([switching.marker('thornode'), switching.marker('thornode-old'), switching.marker('thornode-next')], ['new', 'old', undefined]);
  });
  scratch((dir) => {
    // TERM after the switch, while THORNode catches up on the new data: the run ends, the old data kept for a look.
    const after = resync(dir, { currentAfter: 'catching_up', stopAt: { action: 'pause', count: 4, signal: 'TERM' } });
    assert.deepEqual(after.actions, ['remove-next', 'start-next', 'pause 60', 'pause 60', 'pause 300', 'stop', 'remove-next', 'start', 'pause 30'], after.stderr);
    assert.match(after.alerts.at(-1), /stopped after the switch; THORNode runs on the new data; the old data is kept in .*thornode-old/);
    assert.deepEqual([after.marker('thornode'), after.marker('thornode-old')], ['new', 'old']);
  });
  scratch((dir) => {
    // BOX_RESYNC_DAYS=0: the timer's daily run resyncs nothing and removes a leftover all the same.
    const off = resync(dir, { env: { BOX_RESYNC_DAYS: 0 }, leftoverGib: 40, container: true });
    assert.match(off.stdout, /off \(BOX_RESYNC_DAYS=0; a leftover second THORNode is removed all the same\)[\s\S]*rc=0/);
    assert.deepEqual([off.actions, off.marker('thornode-next')], [['remove-next'], undefined]);
  });
});

// --- the disk guard -------------------------------------------------------------------------------------------------------------------------------

const GIB = 1048576;
const guard = (dir, freeGib, { now = 1_760_000_000, running = true, extra = '', live = {} } = {}) => {
  const result = bash(withGuard(`BOX_HOME=${q(dir)}; STATUS_DIR=${q(path.join(dir, 'run'))}; GUARD_STATE=${q(path.join(dir, 'state'))};
    RESYNC_LOCK=${q(path.join(dir, 'run', 'resync.lock'))}; ${liveProcesses(live)}
    probe_now() { echo ${now}; }; probe_df() { echo "${Math.round(freeGib * GIB)} ${1000 * GIB}"; };
    thornode_running() { [ -f ${q(path.join(dir, 'running'))} ]; }; stop_thornode() { echo stop >> ${q(path.join(dir, 'actions'))}; rm -f ${q(path.join(dir, 'running'))}; };
    start_thornode() { echo start >> ${q(path.join(dir, 'actions'))}; : > ${q(path.join(dir, 'running'))}; };
    alert() { echo "$1" >> ${q(path.join(dir, 'alerts'))}; }
    ${extra}
    main`));
  const disk = fs.existsSync(path.join(dir, 'run', 'disk.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'run', 'disk.json'), 'utf8')) : undefined;
  const lines = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n') : []);
  return { ...result, disk, actions: lines('actions'), alerts: lines('alerts') };
};

test('disk guard: ok, low, critical; THORNode stopped cleanly before the disk fills and started again once there is room', needsJq, () => scratch((dir) => {
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_DOMAIN=node.example.org\nBOX_DATA=/var/lib/redacted-hops\n');
  fs.writeFileSync(path.join(dir, 'running'), '');
  const ok = guard(dir, 400);
  assert.equal(ok.disk.level, 'ok', ok.stderr);
  assert.deepEqual([ok.disk.free_gib, ok.disk.size_gib, ok.disk.thornode, ok.disk.at], [400, 1000, 'running', 1_760_000_000]);
  assert.equal(fs.statSync(path.join(dir, 'run', 'disk.json')).mode & 0o777, 0o644, 'the node (another account) reads it');
  assert.deepEqual(ok.alerts, [], 'ok from the start: nothing to say');
  const low = guard(dir, 140, { now: 1_760_000_300 });
  assert.equal(low.disk.level, 'low');
  assert.match(low.alerts.at(-1), /disk guard on node\.example\.org: low: 140\.0 GiB free/);
  const critical = guard(dir, 50, { now: 1_760_000_600 });
  assert.equal(critical.disk.level, 'critical');
  assert.deepEqual(critical.actions, []);
  const stopped = guard(dir, 20, { now: 1_760_000_900 });
  assert.deepEqual([stopped.disk.level, stopped.disk.thornode, stopped.actions], ['stopped', 'stopped', ['stop']]);
  assert.match(stopped.alerts.at(-1), /below 25 GiB: stopping THORNode cleanly/);
  // Not enough room yet: it stays stopped (no second stop, no start).
  const still = guard(dir, 40, { now: 1_760_001_200 });
  assert.deepEqual([still.disk.level, still.actions], ['stopped', ['stop']]);
  // Room again above the critical line: started once, and the level is what the room says.
  const back = guard(dir, 100, { now: 1_760_001_500 });
  assert.deepEqual([back.disk.level, back.disk.thornode, back.actions], ['low', 'running', ['stop', 'start']]);
  assert.match(back.alerts.join('\n'), /free again: starting THORNode/);
}));

/**
 * POST-REVIEW1-FIX node (5): below the stop line the disk guard stopped THORNode while the rolling resync's second THORNode (the one
 * filling the disk) kept running. It goes first now: stopped when a resync holds it (the resync gives up at its next look and removes
 * it), removed with its data when it is a leftover; THORNode keeps serving that run, and is stopped at the next if there is still no room.
 */
test('disk guard: below the stop line the second THORNode of a rolling resync goes before THORNode', needsJq, () => {
  const setup = (dir, { thornodeData = true } = {}) => {
    const data = path.join(dir, 'data');
    if (thornodeData) fs.mkdirSync(path.join(data, 'thornode'), { recursive: true });
    fs.mkdirSync(path.join(data, 'thornode-next'), { recursive: true });
    fs.writeFileSync(path.join(data, 'thornode-next', 'marker'), 'next');
    fs.writeFileSync(path.join(dir, '.env'), `BOX_DOMAIN=node.example.org\nBOX_DATA=${data}\n`);
    fs.writeFileSync(path.join(dir, 'running'), '');
    fs.writeFileSync(path.join(dir, 'next-running'), '');
  };
  // Docker compose as the guard calls it for the second THORNode: \`ps\` answers whether it runs (\`ps -a\`: whether its container is
  // there, running or not), \`stop\` and \`rm\` are logged and stop it (\`rm\` removes the container).
  const compose = (dir) => `compose() {
      case "$*" in
        *" ps -a "*) { [ -f ${q(path.join(dir, 'next-running'))} ] || [ -f ${q(path.join(dir, 'next-container'))} ]; } && echo 0123abcd; return 0 ;;
        *" ps "*) [ -f ${q(path.join(dir, 'next-running'))} ] && echo 0123abcd; return 0 ;;
      esac
      echo "compose $*" >> ${q(path.join(dir, 'actions'))}; rm -f ${q(path.join(dir, 'next-running'))}
      case "$*" in *" rm "*) rm -f ${q(path.join(dir, 'next-container'))} ;; esac
    }`;
  // POST-REVIEW2-FIX node: a resync's lock as rolling-resync.sh writes it (under /run, its pid and identity), and that process.
  const holder = (dir) => {
    fs.mkdirSync(path.join(dir, 'run', 'resync.lock'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'run', 'resync.lock', 'pid'), '4242');
    fs.writeFileSync(path.join(dir, 'run', 'resync.lock', 'id'), 'boot-b 777');
    return { 4242: { id: 'boot-b 777', cmd: 'bash /opt/redacted-hops/rolling-resync.sh' } };
  };
  scratch((dir) => {
    // A leftover (no resync holds it): removed with its data; THORNode keeps running.
    setup(dir);
    const first = guard(dir, 20, { extra: compose(dir) });
    assert.equal(first.disk.level, 'critical', first.stderr);
    assert.deepEqual([first.disk.thornode, first.actions], ['running', ['compose --profile resync rm -s -f thornode-next']]);
    assert(!fs.existsSync(path.join(dir, 'data', 'thornode-next')), 'its data is removed');
    assert.match(first.alerts.at(-1), /below 25 GiB: removing a second THORNode left over by a rolling resync, with its data, first; THORNode keeps running/);
    // Still no room at the next run, and no second THORNode: now THORNode is stopped.
    const next = guard(dir, 20, { now: 1_760_000_300, extra: compose(dir) });
    assert.deepEqual([next.disk.level, next.disk.thornode, next.actions.at(-1)], ['stopped', 'stopped', 'stop']);
  });
  scratch((dir) => {
    // POST-REVIEW2-FIX node (3, 7): the lock a kill -9 left, its pid now another process (boot-b 999). Before (the lock in the guard's
    // state, `kill -0`): stopped as a running resync's, its data kept, and THORNode stopped at the next run.
    setup(dir);
    holder(dir);
    const reused = guard(dir, 20, { extra: compose(dir), live: { 4242: { id: 'boot-b 999' } } });
    assert.deepEqual([reused.disk.level, reused.disk.thornode, reused.actions], ['critical', 'running', ['compose --profile resync rm -s -f thornode-next']]);
    assert(!fs.existsSync(path.join(dir, 'data', 'thornode-next')), 'its data is removed');
  });
  scratch((dir) => {
    // The same with a lock an earlier package wrote (the guard's state, its pid only) whose pid is another live process (this test's runner).
    setup(dir);
    fs.mkdirSync(path.join(dir, 'state', 'resync.lock'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'resync.lock', 'pid'), String(process.pid));
    const legacy = guard(dir, 20, { extra: compose(dir) });
    assert.deepEqual([legacy.disk.level, legacy.actions], ['critical', ['compose --profile resync rm -s -f thornode-next']]);
    // Its pid running rolling-resync.sh (an earlier package's resync): stopped as a running resync's, as before.
    fs.writeFileSync(path.join(dir, 'next-running'), '');
    fs.mkdirSync(path.join(dir, 'data', 'thornode-next'), { recursive: true });
    const older = guard(dir, 20, { now: 1_760_000_300, extra: compose(dir), live: { [process.pid]: { id: 'x', cmd: 'bash /opt/redacted-hops/rolling-resync.sh' } } });
    assert.deepEqual(older.actions.at(-1), 'compose --profile resync stop thornode-next');
  });
  scratch((dir) => {
    // A resync that runs (its lock names the live process it recorded): its second THORNode is stopped, its data left to the resync.
    setup(dir);
    const live = guard(dir, 20, { extra: compose(dir), live: holder(dir) });
    assert.deepEqual([live.disk.level, live.disk.thornode, live.actions], ['critical', 'running', ['compose --profile resync stop thornode-next']]);
    assert.equal(fs.readFileSync(path.join(dir, 'data', 'thornode-next', 'marker'), 'utf8'), 'next', 'the resync removes its own data');
    assert.match(live.alerts.at(-1), /stopping the rolling resync's second THORNode first \(the resync gives up and removes it\); THORNode keeps running/);
  });
  scratch((dir) => {
    // A switch cut off between its two moves leaves the only data in thornode-next: the container goes, the data stays.
    setup(dir, { thornodeData: false });
    const cut = guard(dir, 20, { extra: compose(dir) });
    assert.deepEqual([cut.disk.level, cut.actions], ['critical', ['compose --profile resync rm -s -f thornode-next']]);
    assert.equal(fs.readFileSync(path.join(dir, 'data', 'thornode-next', 'marker'), 'utf8'), 'next');
  });
  scratch((dir) => {
    // Above the stop line a running resync's second THORNode is the resync's business: nothing is done to it.
    setup(dir);
    const room = guard(dir, 50, { extra: compose(dir), live: holder(dir) });
    assert.deepEqual([room.disk.level, room.actions], ['critical', []]);
    assert(fs.existsSync(path.join(dir, 'next-running')));
  });
});

/**
 * POST-REVIEW2-FIX node (review 2, item 6): a leftover second THORNode that does not run (stopped, or its container gone and its data
 * left) was never removed by the guard (only a running one, below the stop line), and with BOX_RESYNC_DAYS=0 by no resync run either. A
 * leftover, running or not, goes at the critical line already; a running resync's never; its data only while THORNode's own is there.
 */
test('POST-REVIEW2-FIX node (6): the disk guard removes a leftover second THORNode, running or not, at the critical line', needsJq, () => {
  const setup = (dir, { container = true, running = false, nextData = true, thornodeData = true } = {}) => {
    const data = path.join(dir, 'data');
    if (thornodeData) fs.mkdirSync(path.join(data, 'thornode'), { recursive: true });
    if (nextData) { fs.mkdirSync(path.join(data, 'thornode-next'), { recursive: true }); fs.writeFileSync(path.join(data, 'thornode-next', 'marker'), 'next'); }
    fs.writeFileSync(path.join(dir, '.env'), `BOX_DOMAIN=node.example.org\nBOX_DATA=${data}\n`);
    fs.writeFileSync(path.join(dir, 'running'), '');
    if (container) fs.writeFileSync(path.join(dir, 'next-container'), '');
    if (running) fs.writeFileSync(path.join(dir, 'next-running'), '');
  };
  const compose = (dir) => `compose() {
      case "$*" in
        *" ps -a "*) { [ -f ${q(path.join(dir, 'next-running'))} ] || [ -f ${q(path.join(dir, 'next-container'))} ]; } && echo 0123abcd; return 0 ;;
        *" ps "*) [ -f ${q(path.join(dir, 'next-running'))} ] && echo 0123abcd; return 0 ;;
      esac
      echo "compose $*" >> ${q(path.join(dir, 'actions'))}; rm -f ${q(path.join(dir, 'next-running'))}
      case "$*" in *" rm "*) rm -f ${q(path.join(dir, 'next-container'))} ;; esac
    }`;
  const nextData = (dir) => fs.existsSync(path.join(dir, 'data', 'thornode-next'));
  scratch((dir) => {
    // A stopped leftover (its container there, not running) at 50 GiB. Before: nothing (level critical, the leftover kept).
    setup(dir);
    const stopped = guard(dir, 50, { extra: compose(dir) });
    assert.deepEqual([stopped.disk.level, stopped.disk.thornode, stopped.actions, nextData(dir)], ['critical', 'running', ['compose --profile resync rm -s -f thornode-next'], false], stopped.stderr);
    assert.match(stopped.alerts.at(-1), /50\.0 GiB free, below 60 GiB: removing a second THORNode left over by a rolling resync \(its container, and its data while THORNode's own is there\) first/);
    // Nothing left: the next run says critical and does nothing.
    const after = guard(dir, 50, { now: 1_760_000_300, extra: compose(dir) });
    assert.deepEqual([after.disk.level, after.actions.length], ['critical', 1]);
  });
  scratch((dir) => {
    // A running leftover at the critical line (before: only below the stop line), and its data alone (the container gone).
    setup(dir, { running: true });
    const running = guard(dir, 55, { extra: compose(dir) });
    assert.deepEqual([running.actions, nextData(dir)], [['compose --profile resync rm -s -f thornode-next'], false]);
  });
  scratch((dir) => {
    setup(dir, { container: false });
    const dataOnly = guard(dir, 50, { extra: compose(dir) });
    assert.deepEqual([dataOnly.disk.level, dataOnly.actions, nextData(dir)], ['critical', ['compose --profile resync rm -s -f thornode-next'], false]);
  });
  scratch((dir) => {
    // Below the stop line a stopped leftover goes before THORNode: THORNode keeps running this run (before: THORNode stopped).
    setup(dir);
    const low = guard(dir, 20, { extra: compose(dir) });
    assert.deepEqual([low.disk.level, low.disk.thornode, low.actions], ['critical', 'running', ['compose --profile resync rm -s -f thornode-next']]);
  });
  scratch((dir) => {
    // A running resync's second THORNode (its lock names the process it recorded), stopped or running, above the stop line: untouched.
    setup(dir);
    fs.mkdirSync(path.join(dir, 'run', 'resync.lock'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'run', 'resync.lock', 'pid'), '4242');
    fs.writeFileSync(path.join(dir, 'run', 'resync.lock', 'id'), 'boot-b 777');
    const held = guard(dir, 50, { extra: compose(dir), live: { 4242: { id: 'boot-b 777' } } });
    assert.deepEqual([held.disk.level, held.actions, nextData(dir)], ['critical', [], true]);
  });
  scratch((dir) => {
    // A switch cut off between its two moves (no data/thornode): the data in thornode-next is the only data and no leftover: untouched.
    setup(dir, { container: false, thornodeData: false });
    const cut = guard(dir, 50, { extra: compose(dir) });
    assert.deepEqual([cut.disk.level, cut.actions, nextData(dir)], ['critical', [], true]);
  });
  scratch((dir) => {
    // Above the critical line: the resync timer's daily run removes it; the guard does nothing.
    setup(dir);
    const room = guard(dir, 100, { extra: compose(dir) });
    assert.deepEqual([room.disk.level, room.actions, nextData(dir)], ['low', [], true]);
  });
  scratch((dir) => {
    // THORNode stopped by the guard before and still no room: the leftover goes, the level stays stopped.
    setup(dir);
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'thornode-stopped'), '');
    fs.rmSync(path.join(dir, 'running'));
    const marked = guard(dir, 40, { extra: compose(dir) });
    assert.deepEqual([marked.disk.level, marked.disk.thornode, marked.actions], ['stopped', 'stopped', ['compose --profile resync rm -s -f thornode-next']]);
  });
});

test('disk guard: the use per day from its own samples, and "low" when the disk would reach the critical line within 30 days', needsJq, () => scratch((dir) => {
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_DOMAIN=node.example.org\n');
  fs.writeFileSync(path.join(dir, 'running'), '');
  const day = 86_400;
  guard(dir, 400, { now: 1_760_000_000 });
  const first = guard(dir, 380, { now: 1_760_000_000 + day });
  assert.equal(first.disk.growth_gib_per_day, 20);
  assert.equal(first.disk.days_left, 16, '(380 - 60) / 20');
  assert.equal(first.disk.level, 'low', 'fewer than 30 days left although far above 150 GiB');
  // A slower use: more than 30 days left, ok.
  scratch((other) => {
    fs.writeFileSync(path.join(other, '.env'), 'BOX_DOMAIN=node.example.org\n');
    fs.writeFileSync(path.join(other, 'running'), '');
    guard(other, 400, { now: 1_760_000_000 });
    const slow = guard(other, 398.5, { now: 1_760_000_000 + day });
    assert.equal(slow.disk.growth_gib_per_day, 1.5);
    assert.equal(slow.disk.level, 'ok');
    assert(slow.disk.days_left > 200);
  });
  // A disk that is not filling has no rate and no days left.
  const freed = guard(dir, 500, { now: 1_760_000_000 + 2 * day });
  assert.equal(freed.disk.growth_gib_per_day, undefined);
  assert.equal(freed.disk.days_left, undefined);
}));

test('disk guard: "low" for the days left has a hysteresis: a box at low is ok again only with 3 days more than the line', needsJq, () => scratch((dir) => {
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_DOMAIN=node.example.org\n');
  fs.writeFileSync(path.join(dir, 'running'), '');
  const day = 86_400, now = 1_760_000_000;
  // one sample a day ago with 10 GiB more free: 10 GiB a day, (free - 60) / 10 days to the critical line
  const at = (freeGib, previous, env = '') => {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'samples'), `${now - day} ${Math.round((freeGib + 10) * GIB)}\n`);
    fs.writeFileSync(path.join(dir, 'state', 'level'), `${previous}\n`);
    fs.writeFileSync(path.join(dir, '.env'), `BOX_DOMAIN=node.example.org\n${env}`);
    fs.rmSync(path.join(dir, 'run', 'disk.json'), { force: true });
    return guard(dir, freeGib, { now }).disk;
  };
  assert.deepEqual([at(370, 'ok').days_left, at(370, 'ok').level], [31, 'ok'], '31 days from ok: ok');
  assert.equal(at(350, 'ok').level, 'low', '29 days: low');
  assert.equal(at(370, 'low').level, 'low', '31 days from low: still low (the VPS went low, ok, low within two hours at the line)');
  assert.equal(at(380, 'low').level, 'low', '32 days from low: still low');
  assert.equal(at(390, 'low').level, 'ok', '33 days from low: ok again');
  assert.equal(at(370, 'low', 'BOX_DISK_WARN_HYSTERESIS_DAYS=0\n').level, 'ok', 'no hysteresis: back at the line');
  assert.equal(at(370, 'low', 'BOX_DISK_WARN_HYSTERESIS_DAYS=x\n'), undefined, 'a bad setting is refused (no reading written)');
  // the free-space line itself has no hysteresis: below 150 GiB is low whatever came before
  assert.equal(at(140, 'ok').level, 'low');
}));

// The guard with an external THORNode: docker and curl are the stand-ins, the guard's own thornode functions run.
const guardExternal = (dir, freeGib, { now = 1_760_000_000, env = '', answers = true } = {}) => {
  const result = bash(`source ${q(path.join(box, 'disk-guard.sh'))}; ${unprivileged}; BOX_HOME=${q(dir)}; STATUS_DIR=${q(path.join(dir, 'run'))}; GUARD_STATE=${q(path.join(dir, 'state'))};
    probe_now() { echo ${now}; }; probe_df() { echo "$1" >> ${q(path.join(dir, 'asked'))}; echo "${Math.round(freeGib * GIB)} ${1000 * GIB}"; };
    docker() { echo "docker $*" >> ${q(path.join(dir, 'actions'))}; case "$1" in inspect) if [ -f ${q(path.join(dir, 'running'))} ]; then echo true; else echo false; fi ;; stop) rm -f ${q(path.join(dir, 'running'))} ;; start) : > ${q(path.join(dir, 'running'))} ;; esac; };
    curl() { ${answers ? `echo '{"result":{"sync_info":{"latest_block_height":"5"}}}'` : 'echo ""'}; };
    alert() { echo "$1" >> ${q(path.join(dir, 'alerts'))}; }
    ${env}
    main`, { encoding: 'utf8', env: process.env });
  const lines = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n') : []);
  const disk = fs.existsSync(path.join(dir, 'run', 'disk.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'run', 'disk.json'), 'utf8')) : undefined;
  return { ...result, disk, actions: lines('actions'), alerts: lines('alerts'), asked: lines('asked') };
};

test('disk guard, external THORNode: the named container is stopped cleanly (2 minutes) and started again; its data disk is read', needsJq, () => scratch((dir) => {
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_DOMAIN=node.example.org\nBOX_THORNODE=external\nBOX_THORNODE_CONTAINER=their-thornode-1\nBOX_THORNODE_DATA=/var/lib/theirs\n');
  fs.writeFileSync(path.join(dir, 'running'), '');
  const ok = guardExternal(dir, 400);
  assert.deepEqual([ok.disk.level, ok.disk.thornode], ['ok', 'running'], ok.stderr);
  assert(ok.asked.includes('/var/lib/theirs'), 'the external THORNode data path is among the disks read');
  assert.deepEqual(ok.actions, ['docker inspect --format {{.State.Running}} their-thornode-1']);
  const stopped = guardExternal(dir, 20, { now: 1_760_000_300 });
  assert.deepEqual([stopped.disk.level, stopped.disk.thornode], ['stopped', 'stopped']);
  assert(stopped.actions.includes('docker stop --time 120 their-thornode-1'), stopped.actions.join('\n'));
  assert.match(stopped.alerts.at(-1), /stopping THORNode cleanly/);
  const back = guardExternal(dir, 100, { now: 1_760_000_600 });
  assert.deepEqual([back.disk.level, back.disk.thornode], ['low', 'running']);
  assert(back.actions.includes('docker start their-thornode-1'));
}));

test('disk guard, external THORNode without a container name: it reports (critical at worst) and stops nothing', needsJq, () => scratch((dir) => {
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_DOMAIN=node.example.org\nBOX_THORNODE=external\n');
  const ok = guardExternal(dir, 400);
  assert.deepEqual([ok.disk.level, ok.disk.thornode, ok.actions], ['ok', 'running', []], ok.stderr);
  const silent = guardExternal(dir, 400, { now: 1_760_000_300, answers: false });
  assert.equal(silent.disk.thornode, 'stopped', 'an RPC that does not answer is a THORNode that does not run');
  const full = guardExternal(dir, 20, { now: 1_760_000_600 });
  assert.deepEqual([full.disk.level, full.actions], ['critical', []]);
  assert.match(full.alerts.at(-1), /not this guard's to stop: stop it yourself/);
  assert(!fs.existsSync(path.join(dir, 'state', 'thornode-stopped')));
}));

test('disk guard: refuses thresholds out of order, and says so when it cannot read a disk', needsJq, () => scratch((dir) => {
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_DISK_STOP_GIB=80\n');
  assert.match(guard(dir, 400).stderr, /BOX_DISK_STOP_GIB < BOX_DISK_CRITICAL_GIB < BOX_DISK_LOW_GIB/);
  fs.writeFileSync(path.join(dir, '.env'), '');
  const blind = guard(dir, 400, { extra: 'probe_df() { return 1; }' });
  assert.notEqual(blind.status, 0);
  assert.match(blind.alerts.join('\n'), /cannot read the free space/);
}));

test('the clock: check_host says whether it follows NTP (a warning, the install turns it on); an install turns it on and leaves a synchronized host alone; the guide says why', () => {
  const host = 'probe_uid() { echo 0; }; probe_arch() { echo x86_64; }; probe_os() { echo "ubuntu 24.04"; }; probe_systemd() { echo 255; }; probe_cpus() { echo 16; }; probe_ram_gib() { echo 64; }; probe_disk_gib() { echo 4000; }; probe_listening() { return 1; }; probe_box_caddy() { return 1; }';
  const off = bash(withInstall(`${host}; probe_time_sync() { return 1; }; check_host /var/lib/redacted-hops-test; echo "rc=$?"`));
  assert.match(off.stdout, /warn {2}the clock is not synchronized \(NTP\)/);
  assert.match(off.stdout, /rc=0/, 'a warning: the install turns it on');
  const on = bash(withInstall(`${host}; probe_time_sync() { return 0; }; check_host /var/lib/redacted-hops-test; echo "rc=$?"`));
  assert.match(on.stdout, /ok {4}the clock is synchronized \(NTP\)/);
  const log = 'timedatectl() { echo "timedatectl $*"; }';
  assert.match(bash(withInstall(`${log}; probe_time_sync() { return 1; }; enable_time_sync`)).stdout, /timedatectl|NTP time synchronization turned on/);
  assert.doesNotMatch(bash(withInstall(`${log}; probe_time_sync() { return 0; }; enable_time_sync`)).stdout, /turned on/);
  const failing = bash(withInstall('timedatectl() { return 1; }; probe_time_sync() { return 1; }; enable_time_sync; echo "rc=$?"'));
  assert.match(failing.stdout, /rc=0/, 'it warns and goes on');
  assert.match(failing.stderr, /could not turn on NTP/);
  const guide = fs.readFileSync(path.join(__dirname, '..', 'docs', 'OPERATOR-GUIDE-STRICT.md'), 'utf8');
  assert.match(guide, /\| Clock \| NTP/);
  assert.match(guide, /`reader` \(`behind`/);
});

// --- G7 review 2: an external THORNode's request limit (docs/OPERATOR-GUIDE-STRICT.md:85-98, low) -----------------------------------------------
// The box's own THORNode takes requests of 10 MB (thornode-start.sh sets max_body_bytes after render-config); an external one keeps CometBFT's
// default of 1 MB unless its operator sets it, and a relay's dry run of a private action is above that. Before, neither the guide nor the
// installer said so, and nothing checked it: such a node answered every private action BUSY.

// A stand-in for an RPC as CometBFT serves it (a body above `limit` bytes is a JSON-RPC error with 400, `health` answers `{}`), or as an nginx in
// front of it with a smaller client_max_body_size answers (413, an HTML page). It runs in a process of its own, as the installer's curl does.
const RPC_STAND_IN = `
const http = require('node:http');
const [limit, mode] = [Number(process.argv[1]), process.argv[2]];
const server = http.createServer((request, response) => {
  const chunks = []; let size = 0;
  request.on('data', (chunk) => { size += chunk.length; if (size <= limit) chunks.push(chunk); });
  request.on('end', () => {
    process.stderr.write(JSON.stringify({ method: request.method, url: request.url, type: request.headers['content-type'], size }) + '\\n');
    if (size > limit && mode === 'nginx') { response.writeHead(413, { 'content-type': 'text/html' }); response.end('<html><body>413 Request Entity Too Large</body></html>'); return; }
    if (size > limit) { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"jsonrpc":"2.0","id":-1,"error":{"code":-32600,"message":"Invalid Request","data":"error reading request body: http: request body too large"}}'); return; }
    let call; try { call = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { response.writeHead(500); response.end('{"jsonrpc":"2.0","id":-1,"error":{"code":-32700,"message":"Parse error"}}'); return; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(call.method === 'health' && call.jsonrpc === '2.0' ? JSON.stringify({ jsonrpc: '2.0', id: call.id, result: {} }) : '{"jsonrpc":"2.0","id":-1,"error":{"code":-32601,"message":"Method not found"}}');
  });
});
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
`;
const withRpcStandIn = async (limit, mode, body) => {
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', RPC_STAND_IN, String(limit), mode], { stdio: ['ignore', 'pipe', 'pipe'] });
  const seen = [];
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  try {
    const port = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('\n')) resolve(Number(out.trim())); });
      child.on('exit', (code) => reject(new Error(`the stand-in stopped (${code}): ${errors}`)));
    });
    const result = await body(`http://127.0.0.1:${port}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const line of errors.split('\n').filter(Boolean)) seen.push(JSON.parse(line));
    return { result, seen };
  } finally { child.kill(); }
};
const probeAt = (rpc) => new Promise((resolve) => {
  const { spawn } = require('node:child_process');
  const run = spawn('bash', ['-c', withInstall('probe_rpc_body; echo "rc=$?"')], { env: { ...process.env, BOX_THORNODE_RPC: rpc, BOX_HOME: os.tmpdir() } });
  let stdout = '';
  let stderr = '';
  run.stdout.on('data', (chunk) => { stdout += chunk; });
  run.stderr.on('data', (chunk) => { stderr += chunk; });
  run.on('close', () => resolve({ stdout, stderr }));
});

test('G7 review 2: probe_rpc_body sends one JSON-RPC health request of exactly 10,000,000 bytes and passes only where the RPC answers it', { ...needsJq, timeout: 120_000 }, async () => {
  const taken = await withRpcStandIn(10_000_000, 'cometbft', probeAt);
  assert.match(taken.result.stdout, /rc=0/, taken.result.stderr);
  assert.deepEqual(taken.seen, [{ method: 'POST', url: '/', type: 'application/json', size: 10_000_000 }], 'one POST of exactly the size, to the RPC\'s root');
  for (const [limit, mode] of [[9_999_999, 'cometbft'], [1_000_000, 'cometbft'], [1_048_576, 'nginx']]) {
    const refused = await withRpcStandIn(limit, mode, probeAt);
    assert.match(refused.result.stdout, /rc=1/, `${limit} ${mode}: ${refused.result.stdout}${refused.result.stderr}`);
    assert.equal(refused.seen.length, 1, `${limit} ${mode}: one request`);
  }
  // Nothing answers: refused, not passed.
  const nothing = await probeAt('http://127.0.0.1:9');
  assert.match(nothing.stdout, /rc=1/);
});

test('G7 review 2: start refuses an external THORNode that refuses a request of 10,000,000 bytes (BOX_START_ANYWAY=1 starts anyway); the box\'s own is not probed', () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  const home = path.join(dir, 'opt');
  fs.mkdirSync(keys);
  fs.mkdirSync(path.join(home, 'releases', 'r1'), { recursive: true });
  fs.symlinkSync(path.join(home, 'releases', 'r1'), path.join(home, 'current'));
  fs.writeFileSync(path.join(home, '.env'), 'BOX_DOMAIN=node.example.org\nBOX_THORNODE=external\nBOX_TLS=nginx\n');
  fs.writeFileSync(path.join(keys, 'hops.env'), 'REDACTED_PROXY=thor1x\n');
  for (const key of ['relayer.key', 'hops-attest.key']) fs.writeFileSync(path.join(keys, key), 'k');
  const run = (extra = '') => bash(withInstall(`BOX_HOME=${q(home)}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; probe_uid() { echo 0; };
    bootstrap_check() { echo bootstrap-check; }; systemctl() { echo "systemctl $*"; }; thornode_rpc() { echo '{"result":{"sync_info":{"catching_up":false}}}'; };
    probe_rpc_body() { echo probed >&2; return \${BODY:-0}; };
    ${extra}
    cmd_start; echo "rc=$?"`));
  const refused = run('BODY=1');
  assert.match(refused.stderr, /the external THORNode \(http:\/\/127\.0\.0\.1:27147\) refuses a request of 10000000 bytes: set max_body_bytes = 10000000 or more/);
  assert.doesNotMatch(refused.stdout, /systemctl enable/);
  const started = run();
  assert.match(started.stdout, /systemctl enable --now redacted-hops\.socket redacted-hops\.service/);
  assert.match(started.stdout, /rc=0/);
  assert.match(run('BODY=1; BOX_START_ANYWAY=1').stdout, /rc=0/);
  fs.writeFileSync(path.join(home, '.env'), 'BOX_DOMAIN=node.example.org\n');
  const own = run('BODY=1');
  assert.match(own.stdout, /rc=0/, own.stderr);
  assert.doesNotMatch(own.stderr, /probed/, 'the box sets its own THORNode\'s limit (thornode-start.sh)');
}));

// --- FINISH-FIX probe-body (the final audit's finish round, node track) ---------------------------------------------------------------------------
// probe_rpc_body posts 10,000,000 bytes. Before, it went to whatever BOX_THORNODE_RPC named, somebody else's https RPC included, and `status`
// sent it again at every call. Now it goes only to the operator's own THORNode (this host, an address of a private network, a name that
// resolves to such addresses only, or BOX_THORNODE_RPC_OWN=1), and `status` reads what check and start found (BOX_HOME/.rpc-body).
const CURL_STAND_IN = `curl() { case " $* " in *' --data-binary '*) echo "sent $*" >&2; echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;; *) echo '' ;; esac; }`;
const sentCount = (stderr) => (stderr.match(/^sent /gm) ?? []).length;

test('FINISH-FIX probe-body: probe_rpc_body sends its 10,000,000 bytes only to the operator\'s own THORNode (rc 2: not sent)', needsJq, () => scratch((dir) => {
  const probe = (rpc, addresses, extra = '') => bash(withInstall(`BOX_HOME=${q(dir)}; ${CURL_STAND_IN}; probe_resolve() { printf '%s\\n' ${addresses.map(q).join(' ')}; }; ${extra}
    BOX_THORNODE_RPC=${q(rpc)}; probe_rpc_body; echo "rc=$?"`));
  for (const [rpc, addresses, extra] of [
    ['https://rpc.example.org', ['203.0.113.7']],
    ['https://rpc.example.org', ['10.0.0.5', '203.0.113.7']],
    ['https://rpc.example.org', []],
    ['https://127.0.0.1.example.org', ['198.51.100.1']],
    ['https://8.8.8.8', []],
    ['https://172.32.0.1:443', []],
    ['https://100.128.0.1', []],
    ['https://[2001:db8::1]:443', []],
    ['https://rpc.example.org', ['203.0.113.7'], 'BOX_THORNODE_RPC_OWN=0'],
  ]) {
    const result = probe(rpc, addresses, extra);
    assert.match(result.stdout, /rc=2/, `${rpc} ${addresses}: ${result.stdout}${result.stderr}`);
    assert.equal(sentCount(result.stderr), 0, `${rpc} ${addresses}: nothing is sent`);
  }
  for (const [rpc, addresses, extra] of [
    ['http://127.0.0.1:27147', []],
    ['http://localhost:27147', ['127.0.0.1', '::1']],
    ['http://[::1]:27147', []],
    ['https://10.1.2.3', []],
    ['https://172.16.0.9:8443', []],
    ['https://192.168.1.10', []],
    ['https://100.64.0.1', []],
    ['https://169.254.1.1', []],
    ['https://[fd00::1]:443', []],
    ['https://thornode.internal', ['10.0.0.7', 'fd00::7']],
    ['https://rpc.example.org', ['203.0.113.7'], 'BOX_THORNODE_RPC_OWN=1'],
  ]) {
    const result = probe(rpc, addresses, extra);
    assert.match(result.stdout, /rc=0/, `${rpc}: ${result.stdout}${result.stderr}`);
    assert.equal(sentCount(result.stderr), 1, `${rpc}: one request`);
  }
}));

test('FINISH-FIX probe-body: check fails on an RPC that is not the operator\'s own and sends it nothing; check records what it found', needsJq, () => scratch((dir) => {
  const run = (rpc, extra = '') => bash(withInstall(`BOX_HOME=${q(dir)}; probe_uid() { echo 0; }; probe_arch() { echo x86_64; }; probe_os() { echo "ubuntu 24.04"; }; probe_systemd() { echo 255; };
    probe_cpus() { echo 8; }; probe_ram_gib() { echo 32; }; probe_disk_gib() { echo 2000; }; probe_listening() { return 0; }; probe_box_caddy() { return 1; }; probe_time_sync() { return 0; };
    thornode_rpc() { echo '{"result":{"node_info":{"network":"thorchain-1"}}}'; }; ${CURL_STAND_IN}; probe_resolve() { echo 203.0.113.7; };
    BOX_THORNODE=external; BOX_TLS=nginx; BOX_THORNODE_RPC=${q(rpc)}; ${extra}
    check_host /var/lib/redacted-hops-test; echo "rc=$?"`));
  const record = () => fs.readFileSync(path.join(dir, '.rpc-body'), 'utf8');
  const theirs = run('https://rpc.example.org');
  assert.match(theirs.stdout, /rc=1/, theirs.stdout);
  assert.match(theirs.stdout, /FAIL {2}https:\/\/rpc\.example\.org is not this host's THORNode or one on a private network: no request of 10000000 bytes is sent to it .*BOX_THORNODE_RPC_OWN=1/);
  assert.equal(sentCount(theirs.stderr), 0);
  assert.match(record(), /^not-own \S+ https:\/\/rpc\.example\.org\n$/);
  const own = run('http://127.0.0.1:26657');
  assert.match(own.stdout, /rc=0/, own.stdout);
  assert.match(own.stdout, /ok {4}it takes a request of 10000000 bytes \(max_body_bytes\)/);
  assert.equal(sentCount(own.stderr), 1);
  assert.match(record(), /^taken \S+ http:\/\/127\.0\.0\.1:26657\n$/);
  const declared = run('https://rpc.example.org', 'BOX_THORNODE_RPC_OWN=1');
  assert.match(declared.stdout, /rc=0/, declared.stdout);
  assert.equal(sentCount(declared.stderr), 1);
  const refused = run('http://127.0.0.1:26657', `curl() { case " $* " in *' --data-binary '*) echo "sent $*" >&2; echo '<html>413</html>' ;; esac; }`);
  assert.match(refused.stdout, /rc=1/);
  assert.match(refused.stdout, /FAIL {2}it refuses a request of 10000000 bytes/);
  assert.match(record(), /^refused \S+ http:\/\/127\.0\.0\.1:26657\n$/);
}));

test('FINISH-FIX probe-body: status sends no request of that size; it says what check or start found for this RPC', needsJq, () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  fs.mkdirSync(keys);
  fs.writeFileSync(path.join(dir, '.env'), 'BOX_THORNODE=external\nBOX_TLS=nginx\nBOX_THORNODE_RPC=http://127.0.0.1:26657\n');
  const status = () => bash(withInstall(`BOX_HOME=${q(dir)}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; ${CURL_STAND_IN};
    thornode_rpc() { case "$1" in status) echo '{"result":{"sync_info":{"latest_block_height":"100","earliest_block_height":"1","catching_up":false,"latest_block_time":"t"}}}' ;; *) echo '{}' ;; esac; };
    docker() { return 1; }; verifier_state() { echo none; }; service_active() { return 1; }; open_placeholders() { :; };
    cmd_status; echo "rc=$?"`));
  const line = (result) => result.stdout.split('\n').find((text) => text.includes('requests of 10000000 bytes')) ?? '';
  const before = status();
  assert.match(before.stdout, /rc=0/, before.stderr);
  assert.equal(sentCount(before.stderr), 0, 'status sends no request of 10,000,000 bytes');
  assert.match(line(before), /requests of 10000000 bytes: not checked yet for http:\/\/127\.0\.0\.1:26657 \(install\.sh check; start checks it too\)/);
  fs.writeFileSync(path.join(dir, '.rpc-body'), 'taken 2026-12-01T10:00Z http://127.0.0.1:26657\n');
  const taken = status();
  assert.equal(sentCount(taken.stderr), 0);
  assert.match(line(taken), /requests of 10000000 bytes: taken \(checked 2026-12-01T10:00Z by install\.sh check or start\)/);
  fs.writeFileSync(path.join(dir, '.rpc-body'), 'refused 2026-12-01T10:00Z http://127.0.0.1:26657\n');
  assert.match(line(status()), /requests of 10000000 bytes: REFUSED \(checked 2026-12-01T10:00Z; max_body_bytes: docs\/OPERATOR-GUIDE-STRICT\.md, "An existing THORNode or nginx"\)/);
  fs.writeFileSync(path.join(dir, '.rpc-body'), 'not-own 2026-12-01T10:00Z http://127.0.0.1:26657\n');
  assert.match(line(status()), /requests of 10000000 bytes: not checked: not this host's THORNode or one on a private network \(BOX_THORNODE_RPC_OWN=1 if it is yours\)/);
  // A record of another address says nothing of this one.
  fs.writeFileSync(path.join(dir, '.rpc-body'), 'taken 2026-12-01T10:00Z http://127.0.0.1:27147\n');
  assert.match(line(status()), /not checked yet for http:\/\/127\.0\.0\.1:26657/);
  const script = read('install.sh');
  const body = script.slice(script.indexOf('cmd_status() {'), script.indexOf('\n}\n', script.indexOf('cmd_status() {')));
  assert.doesNotMatch(body, /probe_rpc_body/, 'cmd_status never calls the probe');
}));

test('FINISH-FIX probe-body: start refuses an RPC that is not the operator\'s own without sending it anything, and records an own one\'s answer', needsJq, () => scratch((dir) => {
  const keys = path.join(dir, 'etc');
  const home = path.join(dir, 'opt');
  fs.mkdirSync(keys);
  fs.mkdirSync(path.join(home, 'releases', 'r1'), { recursive: true });
  fs.symlinkSync(path.join(home, 'releases', 'r1'), path.join(home, 'current'));
  fs.writeFileSync(path.join(keys, 'hops.env'), 'REDACTED_PROXY=thor1x\n');
  for (const key of ['relayer.key', 'hops-attest.key']) fs.writeFileSync(path.join(keys, key), 'k');
  const run = (env, extra = '') => {
    fs.writeFileSync(path.join(home, '.env'), `BOX_DOMAIN=node.example.org\nBOX_THORNODE=external\nBOX_TLS=nginx\n${env}`);
    return bash(withInstall(`BOX_HOME=${q(home)}; KEYS_DIR=${q(keys)}; HOPS_ENV=${q(path.join(keys, 'hops.env'))}; probe_uid() { echo 0; };
      bootstrap_check() { echo bootstrap-check; }; systemctl() { echo "systemctl $*"; }; thornode_rpc() { echo '{"result":{"sync_info":{"catching_up":false}}}'; };
      ${CURL_STAND_IN}; probe_resolve() { echo 203.0.113.7; }; ${extra}
      cmd_start; echo "rc=$?"`));
  };
  const theirs = run('BOX_THORNODE_RPC=https://rpc.example.org\n');
  assert.match(theirs.stderr, /the external THORNode \(https:\/\/rpc\.example\.org\) is not this host's THORNode or one on a private network: no request of 10000000 bytes is sent to it/);
  assert.match(theirs.stderr, /BOX_THORNODE_RPC_OWN=1/);
  assert.equal(sentCount(theirs.stderr), 0);
  assert.doesNotMatch(theirs.stdout, /systemctl enable/);
  // BOX_THORNODE_RPC_OWN=1 in .env (as the install records it) says the name is the operator's own.
  const declared = run('BOX_THORNODE_RPC=https://rpc.example.org\nBOX_THORNODE_RPC_OWN=1\n');
  assert.match(declared.stdout, /rc=0/, declared.stderr);
  assert.equal(sentCount(declared.stderr), 1);
  const own = run('BOX_THORNODE_RPC=http://127.0.0.1:26657\n');
  assert.match(own.stdout, /systemctl enable --now redacted-hops\.socket redacted-hops\.service/);
  assert.equal(sentCount(own.stderr), 1);
  assert.match(fs.readFileSync(path.join(home, '.rpc-body'), 'utf8'), /^taken \S+ http:\/\/127\.0\.0\.1:26657\n$/);
  assert.match(run('BOX_THORNODE_RPC=https://rpc.example.org\n', 'BOX_START_ANYWAY=1').stdout, /rc=0/);
}));

test('FINISH-FIX probe-body: the install records BOX_THORNODE_RPC_OWN (0 or 1) with the stack\'s shape', needsJq, () => scratch((dir) => {
  const run = (env) => bash(withInstall(`BOX_HOME=${q(dir)}; probe_ram_gib() { echo 32; }; probe_cpus() { echo 8; }; resolve_settings; render_env 999; echo "rc=$?"`),
    { env: { BOX_DOMAIN: 'node.example.org', ...env } });
  assert.match(run({}).stdout, /rc=0/);
  assert.equal(parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8')).BOX_THORNODE_RPC_OWN, '0');
  const declared = run({ BOX_THORNODE: 'external', BOX_TLS: 'nginx', BOX_THORNODE_RPC: 'https://rpc.example.org', BOX_THORNODE_RPC_OWN: '1' });
  assert.match(declared.stdout, /rc=0/, declared.stderr);
  assert.equal(parseEnvFile(fs.readFileSync(path.join(dir, '.env'), 'utf8')).BOX_THORNODE_RPC_OWN, '1');
  const wrong = run({ BOX_THORNODE: 'external', BOX_THORNODE_RPC_OWN: 'yes' });
  assert.doesNotMatch(wrong.stdout, /rc=0/);
  assert.match(wrong.stderr, /BOX_THORNODE_RPC_OWN must be 0 or 1/);
}));

test('G7 review 2: the guide, the installer\'s texts and the box\'s THORNode name one request limit, and the external THORNode\'s needs as section 6 gives them', () => {
  const script = read('install.sh');
  const limit = script.match(/^RPC_MIN_BODY_BYTES=(\d+)$/m);
  assert.ok(limit, 'install.sh has RPC_MIN_BODY_BYTES');
  assert.equal(limit[1], '10000000');
  assert.match(read('thornode-start.sh'), new RegExp(`max_body="\\$\\{BOX_RPC_MAX_BODY_BYTES:-${limit[1]}\\}"`));
  assert.match(read('docker-compose.yml'), new RegExp(`BOX_RPC_MAX_BODY_BYTES: \\$\\{BOX_RPC_MAX_BODY_BYTES:-${limit[1]}\\}`));
  const guide = fs.readFileSync(path.join(__dirname, '..', 'docs', 'OPERATOR-GUIDE-STRICT.md'), 'utf8');
  const row = guide.split('\n').find((line) => line.startsWith('| `BOX_THORNODE_RPC`, `BOX_THORNODE_LCD` |')) ?? '';
  for (const fact of ['`max_body_bytes`', '10,000,000 bytes', 'any proxy in front of it', '`render-config`', '`install.sh check`', '`start`', '`status`', '129,600', '1,200 heights']) {
    assert.ok(row.includes(fact), `the guide's row names ${fact}`);
  }
  // The status line and the step after the install say the same, not "blocks since its earliest Spending account".
  assert.doesNotMatch(script, /blocks since its earliest Spending account/);
  const external = script.split('\n').find((line) => line.includes('history kept: the external THORNode')) ?? '';
  for (const fact of ['${WINDOW_BLOCKS} blocks', 'the own-funds index continues older accounts from its checkpoints', 'app state of 1,200 heights or more', 'the minimal list', 'section 6']) {
    assert.ok(external.includes(fact), `the status line names ${fact}`);
  }
  // FINISH-FIX probe-body: status reads what check and start found; it sends no request of that size itself.
  assert.match(script, /say "requests of \$\{RPC_MIN_BODY_BYTES\} bytes: \$\(recorded_rpc_body\)"/);
  for (const fact of ['`BOX_THORNODE_RPC_OWN=1`', 'a private network', 'sends no such request itself']) assert.ok(row.includes(fact), `the guide's row names ${fact}`);
  assert.match(script, /thornode_step="Your THORNode \(\$\(setting BOX_THORNODE_RPC "\$\{DEFAULT_THORNODE_RPC\}"\)\) must be in sync, keep its transaction index and take requests of \$\{RPC_MIN_BODY_BYTES\} bytes \(max_body_bytes\)/);
});
