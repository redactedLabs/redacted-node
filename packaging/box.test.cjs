const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const template = require('./runtime.json');
const { checkRuntime } = require('./bootstrap.cjs');

// packaging/box: the node-in-a-box. Docker and a real server are not available where this runs, so the box is tested as far as it can be: its files
// as files (the compose file, the Caddyfile against the nginx snippet it replaces), and its scripts' logic against stand-ins for the system, each
// system fact being a function the test replaces (the checks, the listing of the snapshot service, the downloads, what the stack answers).
// None of it has run on a real server; README.md says so, and says what that leaves open.
const repository = path.resolve(__dirname, '..');
const box = path.join(__dirname, 'box');
const install = path.join(box, 'install.sh');
const restore = path.join(box, 'restore-thornode.sh');
const read = (name) => fs.readFileSync(path.join(box, name), 'utf8');
const q = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const hasTool = (name, args = ['--version']) => spawnSync(name, args, { stdio: 'ignore' }).status === 0;
const hasRuby = hasTool('ruby');
// The scripts read JSON with jq, as the server they are for has it. A machine without it (the CI image of this repository has none) skips what
// needs it, and says so, rather than failing for a tool the tests did not bring.
const needsJq = hasTool('jq') ? {} : { skip: 'jq is not installed' };

const scratch = (body) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-box-'));
  try { return body(directory); } finally { fs.rmSync(directory, { recursive: true, force: true }); }
};

// A directory of stand-in commands that comes first on the PATH: `curl` answers from files, and `sha256sum --check` works on any system.
const fakeBin = (directory, answers = {}) => {
  const bin = path.join(directory, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const files = {};
  for (const [name, content] of Object.entries(answers)) {
    files[name] = path.join(directory, `answer-${name}`);
    fs.writeFileSync(files[name], content);
  }
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
echo "curl $*" >> ${q(path.join(directory, 'curl.log'))}
case "$*" in
  *--write-out*) printf '%s' "\${FAKE_HTTP_CODE:-200}" ;;
  *files/by-network/*) cat ${q(files.listing ?? '/dev/null')} ;;
  *download-url*) cat ${q(files.urls ?? '/dev/null')} ;;
  *thorchain_v1_rpc/genesis*) cat ${q(files.genesis ?? '/dev/null')} ;;
  *:27147/status*) cat ${q(files.status ?? '/dev/null')} ;;
  *:8080/v2/health*) cat ${q(files.health ?? '/dev/null')} ;;
  *:1317/cosmwasm/wasm/v1/contract/*) cat ${q(files.contract ?? '/dev/null')} ;;
  *) exit 22 ;;
esac
`, { mode: 0o755 });
  // `sha256sum --check --status` reads "<sum>  <file>" lines: the BSD tool of a developer machine has no such mode.
  fs.writeFileSync(path.join(bin, 'sha256sum'), `#!${process.execPath}
const crypto = require('node:crypto'); const fs = require('node:fs');
let ok = true;
for (const line of fs.readFileSync(0, 'utf8').split('\\n').filter(Boolean)) {
  const [sum, file] = [line.slice(0, 64), line.slice(66)];
  try { ok = ok && crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') === sum; } catch (_error) { ok = false; }
}
process.exit(ok ? 0 : 1);
`, { mode: 0o755 });
  return bin;
};

const bash = (script, { bin, env = {}, input } = {}) => spawnSync('bash', ['-c', script], {
  encoding: 'utf8', input: input ?? '',
  env: { ...process.env, PATH: bin ? `${bin}${path.delimiter}${process.env.PATH}` : process.env.PATH, ...env },
});
const withInstall = (body) => `source ${q(install)}; set +e; ${body}`;
const installScript = install;
// As the script runs: errexit stays on, so that a command that fails ends the run (and `rc=` is never reached).
const errexitRun = (body, options = {}) => bash(`source ${q(installScript)}; ${body}`, options);
const withRestore = (body) => `source ${q(restore)}; set +e; ${body}`;

// --- the files ---------------------------------------------------------------------------------------------------------------------------------

test('the box has the files it needs, its scripts parse and are executable, and nothing in it is a file make-dist.sh refuses', () => {
  const names = fs.readdirSync(box).sort();
  assert.deepEqual(names, ['.env.example', 'Caddyfile', 'README.md', 'docker-compose.yml', 'install.sh', 'midgard-config.json', 'restore-thornode.sh']);
  for (const script of [install, restore]) {
    const result = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert(fs.readFileSync(script, 'utf8').startsWith('#!/usr/bin/env bash\n'), script);
  }
  JSON.parse(read('midgard-config.json'));
  if (fs.existsSync(path.join(repository, '.git'))) {
    const listing = execFileSync('git', ['ls-files', '-s', '--', 'packaging/box'], { cwd: repository, encoding: 'utf8' }).trim().split('\n');
    const modes = Object.fromEntries(listing.map((line) => { const [meta, name] = line.split('\t'); return [path.basename(name), meta.split(' ')[0]]; }));
    assert.deepEqual(Object.keys(modes).sort(), names);
    for (const name of names) assert.equal(modes[name], name.endsWith('.sh') ? '100755' : '100644', name);
  }
  // The names make-dist.sh keeps out of a package (an .env file, key files, build directories), but for the example of an .env file.
  const refused = /(^|\/)(\.env|\.env\.[^/]*|[^/]*\.(key|pem|p12|pfx|zkey|wasm)|\.DS_Store|node_modules|\.git|dist|\.artifacts)(\/|$)/i;
  for (const name of names) assert(name === '.env.example' || !refused.test(name), name);
  // A package carries the box without a word of the scripts being edited by the tooling: no carriage return, no tab in a script's code.
  for (const script of [install, restore]) assert(!fs.readFileSync(script, 'utf8').includes('\r'), script);
});

test('compose: four services, each image pinned by tag and digest, the data plane reachable from this host only', { skip: !hasRuby && 'ruby is not installed' }, () => {
  const file = JSON.parse(execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.load_file(ARGV[0]))', path.join(box, 'docker-compose.yml')], { encoding: 'utf8' }));
  assert.equal(file.name, 'redacted-box');
  assert.deepEqual(Object.keys(file.services), ['thornode', 'timescaledb', 'midgard', 'caddy']);
  for (const [name, service] of Object.entries(file.services)) {
    assert.match(service.image, /^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/, `${name}: a tag and its digest`);
    assert(!/:latest@/.test(service.image), name);
    assert.equal(service.restart, 'unless-stopped', name);
    for (const port of service.ports ?? []) assert.match(port, /^127\.0\.0\.1:\d+:\d+$/, `${name}: ${port} is for this host only`);
  }
  const { thornode, timescaledb, midgard, caddy } = file.services;
  // THORNode: a full node that is no validator, with the history the screening reads: every event indexed (the default `kv`), nothing pruned.
  assert.deepEqual(thornode.command, ['/scripts/fullnode.sh']);
  assert.deepEqual([thornode.environment.NET, thornode.environment.CHAIN_ID, thornode.environment.THOR_COSMOS_PRUNING, thornode.environment.THOR_COSMOS_MIN_RETAIN_BLOCKS],
    ['mainnet', 'thorchain-1', 'nothing', '0']);
  assert.deepEqual(thornode.ports, ['127.0.0.1:27147:27147', '127.0.0.1:1317:1317']);
  assert(thornode.volumes.some((volume) => /\/thornode:\/root\/\.thornode$/.test(volume)));
  assert.equal(timescaledb.ports, undefined, 'the database is reachable on the compose network only');
  assert.equal(timescaledb.environment.POSTGRES_USER, 'midgard');
  assert.deepEqual(midgard.ports, ['127.0.0.1:8080:8080']);
  assert.deepEqual(midgard.command, ['./midgard', '/config.json']);
  assert(midgard.volumes.includes('./midgard-config.json:/config.json:ro'));
  assert.equal(midgard.environment.MIDGARD_BLOCKSTORE_LOCAL, '/blockstore');
  assert.equal(midgard.environment.MIDGARD_GENESIS_LOCAL, '/blockstore/genesis.json');
  assert.equal(midgard.depends_on.timescaledb.condition, 'service_healthy');
  // Caddy: the host's own network (every client with its own address, the host's firewall in charge, no published port at all), the least
  // it needs, and the node's socket directory read through the node's group.
  assert.equal(caddy.network_mode, 'host');
  assert.equal(caddy.ports, undefined);
  assert.deepEqual([caddy.cap_drop, caddy.cap_add, caddy.read_only, caddy.security_opt], [['ALL'], ['NET_BIND_SERVICE'], true, ['no-new-privileges:true']]);
  assert(caddy.group_add.every((group) => /REDACTED_API_GID/.test(group)));
  assert(caddy.volumes.includes('/run/redacted-node:/run/redacted-node:ro'));
  assert(caddy.volumes.includes('./Caddyfile:/etc/caddy/Caddyfile:ro'));
  // Every variable the compose file reads is one `.env.example` shows, and nothing there is read that the file does not use.
  const text = read('docker-compose.yml');
  const used = [...new Set([...text.matchAll(/\$\{([A-Z_]+)/g)].map((match) => match[1]))].sort();
  const shown = read('.env.example').split('\n').filter((line) => /^[A-Z_]+=/.test(line)).map((line) => line.split('=')[0]).sort();
  assert.deepEqual(used, shown);
  // The database password of the example is no secret, and the real one is made at install.
  assert.match(read('.env.example'), /^BOX_DB_PASSWORD=change-me$/m);
});

test('the pinned THORNode version and the height a snapshot must reach are named together, so that one cannot move without the other', () => {
  const tag = /thornode:(mainnet-\d+\.\d+\.\d+)@sha256:/.exec(read('docker-compose.yml'))[1];
  assert(read('restore-thornode.sh').includes(`docker-compose.yml runs THORNode ${tag}.`), 'the restore script names the version of the compose file');
  assert.match(read('restore-thornode.sh'), /^THORNODE_FROM_HEIGHT=29048000$/m);
  assert(read('README.md').includes(tag) && read('README.md').includes('29,048,000'));
});

test('the Caddyfile does what nginx-private-api.conf does: the same path, socket, limits, timeouts and headers', () => {
  const nginx = fs.readFileSync(path.join(__dirname, 'nginx-private-api.conf'), 'utf8');
  const caddy = read('Caddyfile');
  const socket = /unix:(\/[^:\s]+):\//.exec(nginx)[1];
  assert.equal(socket, template.socket);
  assert(caddy.includes(`reverse_proxy unix/${socket}`), 'the node\'s socket');
  assert(read('docker-compose.yml').includes(`${path.dirname(socket)}:${path.dirname(socket)}:ro`), 'its directory reaches the container');
  assert(fs.readFileSync(path.join(__dirname, 'redacted-node@.socket'), 'utf8').includes(`ListenStream=${socket}`));
  // /private-api/ is the prefix, stripped; /private-api goes to /private-api/ with a 308.
  assert(/location \^~ \/private-api\/ \{/.test(nginx) && caddy.includes('handle_path /private-api/*'));
  assert(nginx.includes('return 308 /private-api/;') && caddy.includes('redir @bare /private-api/ 308') && caddy.includes('@bare path /private-api'));
  // The body limit: 128k is 128 KiB.
  assert.equal(Number(/client_max_body_size (\d+)k;/.exec(nginx)[1]), Number(/max_size (\d+)KiB/.exec(caddy)[1]));
  // The timeouts: connect, read and send.
  assert.equal(/proxy_connect_timeout (\d+s);/.exec(nginx)[1], /dial_timeout (\d+s)/.exec(caddy)[1]);
  assert.equal(/proxy_read_timeout (\d+s);/.exec(nginx)[1], /read_timeout (\d+s)/.exec(caddy)[1]);
  assert.equal(/proxy_read_timeout (\d+s);/.exec(nginx)[1], /response_header_timeout (\d+s)/.exec(caddy)[1]);
  assert.equal(/proxy_send_timeout (\d+s);/.exec(nginx)[1], /write_timeout (\d+s)/.exec(caddy)[1]);
  // The headers: HSTS with the same age, nothing cached, the protocol the node's REQUIRE_HTTPS reads, and a response streamed at once.
  assert.equal(/Strict-Transport-Security "(max-age=\d+)"/.exec(nginx)[1], /Strict-Transport-Security "(max-age=\d+)"/.exec(caddy)[1]);
  assert(/Cache-Control "no-store"/.test(nginx) && /Cache-Control "no-store"/.test(caddy));
  assert(nginx.includes('proxy_set_header X-Forwarded-Proto $scheme;') && caddy.includes('header_up X-Forwarded-Proto {scheme}'));
  assert(nginx.includes('proxy_buffering off;') && caddy.includes('flush_interval -1'));
  // The name is the box's, from the environment; nothing else is served on it, and nothing is logged about a client.
  assert(caddy.includes('{$BOX_DOMAIN} {') && caddy.includes('respond "Not found" 404'));
  // On the host's network its admin interface would be every local account's: it is off.
  assert(/^\s+admin off$/m.test(caddy));
  assert(/log \{\s+exclude http\.log\.error\s+\}/.test(caddy) && !/\blog \{[^}]*output/.test(caddy.replace(/log \{\s+exclude http\.log\.error\s+\}/, '')));
  // The template's own settings fit it: one proxy in front, https required, the endpoint under /private-api.
  assert.equal(template.env.TRUST_PROXY_HOPS, '1');
  assert.equal(template.env.REQUIRE_HTTPS, 'true');
  assert(template.publicPrefix.endsWith('/private-api'));
});

// --- the checks of the server ------------------------------------------------------------------------------------------------------------------

const host = (overrides = {}) => {
  const facts = { uid: '0', arch: 'x86_64', os: 'ubuntu 24.04', systemd: '255', cpus: '16', ram: '64', disk: '4000', size: '4000', listening: 'return 1', caddy: 'return 1', ...overrides };
  return `probe_uid() { echo ${facts.uid}; }; probe_arch() { echo ${facts.arch}; }; probe_os() { echo ${q(facts.os)}; }; probe_systemd() { echo ${facts.systemd}; };
probe_cpus() { echo ${facts.cpus}; }; probe_ram_gib() { echo ${facts.ram}; }; probe_disk_gib() { echo ${facts.disk}; }; probe_disk_size_gib() { echo ${facts.size}; };
probe_listening() { ${facts.listening}; }; probe_box_caddy() { ${facts.caddy}; };`;
};
const checked = (overrides, env) => {
  const result = bash(withInstall(`${host(overrides)} check_host /var/lib/redacted-box; echo "rc=$? failures=$failures"`), { env });
  return { ...result, lines: result.stdout.split('\n').filter(Boolean) };
};

test('check: a server that meets the minimums passes, and each shortfall is named, with what is asked', () => {
  const good = checked();
  assert.equal(good.stderr, '');
  assert.deepEqual(good.lines.filter((line) => !/^\s+ok /.test(line)), ['rc=0 failures=0']);
  assert.equal(good.lines.filter((line) => /^\s+ok /.test(line)).length, 8);
  for (const [overrides, pattern] of [
    [{ uid: '1000' }, /FAIL +not root/],
    [{ arch: 'aarch64' }, /FAIL +aarch64: .*x86_64/],
    [{ os: 'ubuntu 22.04' }, /FAIL +ubuntu 22\.04: .*Ubuntu 24\.04 LTS or later/],
    [{ os: 'debian 12' }, /FAIL +debian 12/],
    [{ systemd: '249' }, /FAIL +systemd 249: .*250 or later/],
    [{ systemd: '' }, /FAIL +systemd unknown/],
    [{ cpus: '4' }, /FAIL +4 CPU cores: at least 8/],
    [{ ram: '8' }, /FAIL +8 GiB of memory: at least 16/],
    [{ disk: '500' }, /FAIL +500 GiB free where \/var\/lib\/redacted-box lives: at least 3072/],
    [{ listening: 'return 0' }, /FAIL +something already listens on port 80 or 443/],
  ]) {
    const result = checked(overrides);
    assert.match(result.stdout, pattern, JSON.stringify(overrides));
    assert.match(result.stdout, /rc=1 failures=\d/, JSON.stringify(overrides));
  }
  // Several shortfalls are all reported, not only the first.
  assert.match(checked({ cpus: '2', ram: '4', disk: '10' }).stdout, /rc=1 failures=3/);
  // Memory between the minimum and the advised size passes with a word of caution; the box's own Caddy may hold the ports.
  const modest = checked({ ram: '24' });
  assert.match(modest.stdout, /ok +24 GiB of memory/);
  assert.match(modest.stdout, /warn +32 GiB is what this box is sized for/);
  assert.match(modest.stdout, /rc=0/);
  assert.match(checked({ listening: 'return 0', caddy: 'return 0' }).stdout, /ports 80 and 443 are held by this box's Caddy[\s\S]*rc=0/);
  // The minimums can be lowered for a test machine, and another system tried on purpose.
  assert.match(checked({ cpus: '2', ram: '8', disk: '100' }, { BOX_MIN_CPUS: '2', BOX_MIN_RAM_GIB: '8', BOX_MIN_DISK_GIB: '100' }).stdout, /rc=0 failures=0/);
  assert.match(checked({ os: 'debian 13' }, { BOX_ALLOW_OTHER_OS: '1' }).stdout, /warn +debian 13 .* going on because BOX_ALLOW_OTHER_OS=1[\s\S]*rc=0/);
  assert.match(checked({ os: 'debian 13', systemd: '240' }, { BOX_ALLOW_OTHER_OS: '1' }).stdout, /FAIL +systemd 240/);
});

test('the system facts are read the way a Linux server gives them', () => {
  const parse = (fn, text) => bash(withInstall(fn), { input: text }).stdout.trim();
  // Memory in GiB, to the nearest: a "16 GiB" server reports a little under 16.
  const meminfo = (kb) => `MemTotal:       ${kb} kB\nMemFree:         123 kB\n`;
  assert.equal(parse('ram_gib_from_meminfo', meminfo(16_384_000)), '16');
  assert.equal(parse('ram_gib_from_meminfo', meminfo(8_049_000)), '8');
  assert.equal(parse('ram_gib_from_meminfo', meminfo(32_880_000)), '31', 'a "32 GiB" server that reports 31.4 is 31: the advice, not the minimum');
  // The free room, from `df -Pk` (1 KiB blocks, the fourth column).
  const df = (available) => `Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/nvme0n1p2  3844245148 100000000 ${available}       3% /var/lib\n`;
  assert.equal(parse('free_gib_from_df', df(3_758_096_384)), '3584');
  assert.equal(parse('free_gib_from_df', df(1_048_575)), '0');
  // The systemd of Ubuntu 24.04 and of 22.04, and what is no systemd.
  assert.equal(parse('systemd_major', 'systemd 255 (255.4-1ubuntu8.4)\n+PAM +AUDIT\n'), '255');
  assert.equal(parse('systemd_major', 'systemd 249 (249.11-0ubuntu3.12)\n'), '249');
  assert.equal(parse('systemd_major', 'command not found\n'), '');
  // The disk asked for is the one of the nearest directory that exists (the data directory is made later).
  scratch((directory) => {
    const out = bash(withInstall(`probe_disk_gib ${q(path.join(directory, 'not', 'there', 'yet'))}`));
    assert.match(out.stdout.trim(), /^\d+$/, out.stderr);
  });
  if (fs.existsSync('/etc/os-release')) assert.match(bash(withInstall('probe_os')).stdout, /^\S+ \S+$/m);
});

// --- the answers -------------------------------------------------------------------------------------------------------------------------------

test('answers: each value is checked as what it is, and a value that is none is refused with the setting\'s name', () => {
  const account = `thor1${'q'.repeat(38)}`;
  const contract = `thor1${'q'.repeat(58)}`;
  const key = `ed25519:${'A'.repeat(43)}=`;
  const verdicts = (validator, values) => bash(withInstall(values.map((value) => `${validator} ${q(value)} && echo y || echo n`).join('\n'))).stdout.trim().split('\n').join('');
  assert.equal(verdicts('valid_domain', ['node.example.org', 'a-b.example.co.uk', 'example', 'Node.example.org', 'node_1.example.org', 'node.example.org.', '-a.example.org', 'https://node.example.org', '10.0.0.1']), 'yynnnnnnn');
  assert.equal(verdicts('valid_account', [account, contract, `thor1${'q'.repeat(37)}`, `THOR1${'q'.repeat(38)}`, `thor1${'b'.repeat(38)}`, 'cosmos1' + 'q'.repeat(38), '']), 'ynnnnnn');
  assert.equal(verdicts('valid_contract', [contract, account, `thor1${'q'.repeat(57)}`]), 'ynn');
  assert.equal(verdicts('valid_admin', [contract, account, 'none', 'None', '']), 'yyynn');
  assert.equal(verdicts('valid_code_id', ['192', '1', '4294967295', '0', '012', '-3', '12a', '12345678901']), 'yyynnnnn');
  assert.equal(verdicts('valid_ozone_key', [key, `ed25519:${'A'.repeat(42)}=`, 'ed25519:' + 'A'.repeat(44), `ed25519:${'A'.repeat(43)}`, `secp:${'A'.repeat(43)}=`]), 'ynnnn');
  assert.equal(verdicts('valid_path', ['/var/lib/redacted-box', '/mnt/data_1/box.d', '/', 'relative/path', '/var/../etc', '/with space', '/semi;colon', '/new\nline']), 'yyynnnnn');
  assert.equal(verdicts('valid_url', ['https://snapshots.ninerealms.com/snapshots/midgard-blockstore/', 'https://example.org/a?b=c&d=e', 'http://example.org/', 'https://exa mple.org', 'https://example.org/$(x)']), 'yynnn');
  // ask: the variable first; an optional answer may stay empty; there is no terminal to ask on here, which a required answer says.
  const ok = bash(withInstall(`BOX_X=${q(account)}; ask BOX_X "an account" valid_account; echo "x=$BOX_X rc=$?"; ask BOX_OPT "a key" valid_ozone_key optional; echo "opt=[$BOX_OPT] rc=$?"`));
  assert.match(ok.stdout, new RegExp(`x=${account} rc=0\\nopt=\\[\\] rc=0`));
  const missing = bash(withInstall('ask BOX_NOPE "an account" valid_account'));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /BOX_NOPE is not set and there is no terminal to ask on: set BOX_NOPE \(an account\)/);
  const wrong = bash(withInstall('BOX_Y=thor1x; ask BOX_Y "an account" valid_account; echo unreachable'));
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /BOX_Y: this is not an account/);
  assert(!wrong.stdout.includes('unreachable'));
  // A value is never echoed back in a refusal: it can be a mistake that holds something private.
  assert(!wrong.stderr.includes('thor1x'));
  // At a terminal the answer comes from standard input: stdin is a pipe here, so it is not asked (`[ -t 0 ]`).
  assert.match(read('install.sh'), /if \[ -t 0 \]; then/);
});

// --- the files the installer writes ------------------------------------------------------------------------------------------------------------

const ANSWERS = {
  BOX_DOMAIN: 'node.example.org', BOX_OPERATOR: `thor1${'y'.repeat(38)}`, BOX_PROXY: `thor1${'q'.repeat(58)}`, BOX_PROXY_CODE_ID: '999',
  BOX_PROXY_ADMIN: `thor1${'x'.repeat(58)}`, BOX_OZONE_SNAPSHOT_KEY: `ed25519:${Buffer.alloc(32, 7).toString('base64')}`,
  BOX_OZONE_RESPONSE_KEY: `ed25519:${Buffer.alloc(32, 8).toString('base64')}`,
};
const PASSWORD = 'f'.repeat(48);
const rendered = (directory, answers = ANSWERS, steps = 'render_env 999; render_midgard_config; render_runtime') => {
  const home = path.join(directory, 'home');
  fs.mkdirSync(home, { recursive: true });
  const result = bash(withInstall(`random_hex() { printf %s ${PASSWORD}; }; BOX_HOME=${q(home)}; BOX_DATA=/var/lib/redacted-box; BOX_MIDGARD_BLOCKSTORE_REMOTE=https://blockstore.example/store/
${Object.entries(answers).map(([name, value]) => `${name}=${q(value)}`).join('\n')}
${steps}; echo "rc=$?"`));
  return { home, result };
};
const mode = (file) => fs.statSync(file).mode & 0o777;

test('the settings: .env and Midgard\'s configuration are private, carry a random password that is printed nowhere, and a second run keeps it', needsJq, () => scratch((directory) => {
  const { home, result } = rendered(directory);
  assert.match(result.stdout, /rc=0/, result.stderr);
  assert.equal(result.stdout.includes(PASSWORD) || result.stderr.includes(PASSWORD), false, 'the password is written to files, never shown');
  assert.equal(fs.readFileSync(path.join(home, '.env'), 'utf8'),
    `BOX_DOMAIN=node.example.org\nBOX_DATA=/var/lib/redacted-box\nBOX_DB_PASSWORD=${PASSWORD}\nREDACTED_API_GID=999\nBOX_MIDGARD_BLOCKSTORE_REMOTE=https://blockstore.example/store/\n`);
  assert.equal(mode(path.join(home, '.env')), 0o600);
  assert.equal(mode(path.join(home, 'midgard-config.json')), 0o600);
  // Midgard's configuration is the repository's with the password filled in, and nothing else changed.
  const config = JSON.parse(fs.readFileSync(path.join(home, 'midgard-config.json'), 'utf8'));
  const original = JSON.parse(read('midgard-config.json'));
  assert.equal(original.timescale.password, '<DB_PASSWORD>');
  assert.equal(config.timescale.password, PASSWORD);
  original.timescale.password = PASSWORD;
  assert.deepEqual(config, original);
  assert.deepEqual([config.timescale.host, config.thorchain.tendermint_url, config.thorchain.thornode_url],
    ['timescaledb', 'http://thornode:27147/websocket', 'http://thornode:1317/thorchain']);
  assert(!fs.readdirSync(home).some((name) => name.endsWith('.new')), 'no half-written file is left');
  // A second run with another domain keeps the password, the data directory and the blockstore, and takes the domain.
  const second = (settings, env = {}) => bash(withInstall(`random_hex() { printf %s ${'0'.repeat(48)}; }; BOX_HOME=${q(home)}; unset BOX_DOMAIN BOX_DATA BOX_MIDGARD_BLOCKSTORE_REMOTE
${Object.entries(settings).map(([name, value]) => `${name}=${q(value)}`).join('; ')}
resolve_settings && render_env 1234; echo "rc=$?"`), { env });
  const again = second({ BOX_DOMAIN: 'Other.Example.org' });
  assert.match(again.stdout, /rc=0/, again.stderr);
  assert.equal(fs.readFileSync(path.join(home, '.env'), 'utf8'),
    `BOX_DOMAIN=other.example.org\nBOX_DATA=/var/lib/redacted-box\nBOX_DB_PASSWORD=${PASSWORD}\nREDACTED_API_GID=1234\nBOX_MIDGARD_BLOCKSTORE_REMOTE=https://blockstore.example/store/\n`);
  assert.equal(mode(path.join(home, '.env')), 0o600);
  // A blockstore host given again replaces the one in .env (it is the way to mend an unreachable one); the same data directory is no change.
  const moved = second({ BOX_DOMAIN: 'other.example.org', BOX_MIDGARD_BLOCKSTORE_REMOTE: 'https://elsewhere.example/blockstore/', BOX_DATA: '/var/lib/redacted-box' });
  assert.match(moved.stdout, /rc=0/, moved.stderr);
  assert.match(fs.readFileSync(path.join(home, '.env'), 'utf8'), /^BOX_MIDGARD_BLOCKSTORE_REMOTE=https:\/\/elsewhere\.example\/blockstore\/$/m);
  assert.match(fs.readFileSync(path.join(home, '.env'), 'utf8'), new RegExp(`^BOX_DB_PASSWORD=${PASSWORD}$`, 'm'));
  // Another data directory is refused: the data is in the first one, and a new, empty place would start the box over without saying so.
  const elsewhere = second({ BOX_DOMAIN: 'other.example.org', BOX_DATA: '/mnt/bigger' });
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /BOX_DATA is \/mnt\/bigger, but the data of this box is in \/var\/lib\/redacted-box \(.*\.env\): moving it is yours to do, then edit that file/);
  assert.match(fs.readFileSync(path.join(home, '.env'), 'utf8'), /^BOX_DATA=\/var\/lib\/redacted-box$/m, '.env is as it was');
  // A first run takes the defaults.
  const fresh = path.join(directory, 'fresh-home');
  fs.mkdirSync(fresh);
  const defaults = bash(withInstall(`BOX_HOME=${q(fresh)}; unset BOX_DOMAIN BOX_DATA BOX_MIDGARD_BLOCKSTORE_REMOTE; BOX_DOMAIN=A.example.org; resolve_settings; echo "$BOX_DOMAIN $BOX_DATA $BOX_MIDGARD_BLOCKSTORE_REMOTE"`));
  assert.equal(defaults.stdout.trim(), 'a.example.org /var/lib/redacted-box https://snapshots.ninerealms.com/snapshots/midgard-blockstore/');
  // A .env whose password is unusable is not guessed at.
  fs.writeFileSync(path.join(home, '.env'), 'BOX_DOMAIN=x.example.org\nBOX_DB_PASSWORD=has space|and pipe\n');
  const broken = bash(withInstall(`BOX_HOME=${q(home)}; BOX_DOMAIN=x.example.org; render_env 1`));
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /no usable BOX_DB_PASSWORD/);
}));

test('runtime.json: the template with the endpoint, the operator, the index on this host and the deployment\'s pins, and nothing else changed; the bootstrap takes it once the signers are filled in', needsJq, () => scratch((directory) => {
  const { home, result } = rendered(directory);
  assert.match(result.stdout, /rc=0/, result.stderr);
  const runtime = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
  const expected = structuredClone(template);
  expected.publicPrefix = 'https://node.example.org/private-api';
  Object.assign(expected.env, {
    REDACTED_NODE_OPERATOR: ANSWERS.BOX_OPERATOR,
    REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true',
    REDACTED_SCREENING_MIDGARD_URL: 'http://127.0.0.1:8080', REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP: 'true',
    REDACTED_PROXY: ANSWERS.BOX_PROXY, REDACTED_EXPECTED_PROXY_CODE_ID: '999', REDACTED_EXPECTED_PROXY_ADMIN: ANSWERS.BOX_PROXY_ADMIN,
    REDACTED_SCREENING_SNAPSHOT_SIGNERS: ANSWERS.BOX_OZONE_SNAPSHOT_KEY, REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: ANSWERS.BOX_OZONE_RESPONSE_KEY,
  });
  assert.deepEqual(runtime, expected);
  assert.equal(mode(path.join(home, 'runtime.json')), 0o644, 'public settings only: nothing secret is in it');
  // Only the signer addresses are left, which the keys give later: the bootstrap refuses it as it is, and takes it with them.
  assert.throws(() => checkRuntime(runtime), /Unexpected relayer address/);
  const withSigners = structuredClone(runtime);
  withSigners.expectedRelayerAddress = `thor1${'q'.repeat(38)}`;
  withSigners.expectedAdditionalRelayerAddresses = ['p', 'z', 'r'].map((fill) => `thor1${fill.repeat(38)}`);
  assert.equal(checkRuntime(withSigners).nodeMode, 'k');
  assert.deepEqual(bash(withInstall(`BOX_HOME=${q(home)}; open_placeholders`)).stdout.trim().split(' ').sort(),
    ['<NODE_SIGNER_1_ADDRESS>', '<NODE_SIGNER_2_ADDRESS>', '<NODE_SIGNER_3_ADDRESS>', '<NODE_SIGNER_4_ADDRESS>']);
  // The index is the box's own, never a third party's: the node's own THORNode and Midgard, on this host, with the two permissions.
  assert.equal(runtime.env.REDACTED_NODE_INDEX, 'own');
  // Values left out stay placeholders (the bootstrap refuses them until they are filled), and nothing else is touched.
  const partial = rendered(path.join(directory, 'partial'), { BOX_DOMAIN: 'node.example.org', BOX_OPERATOR: ANSWERS.BOX_OPERATOR });
  const bare = JSON.parse(fs.readFileSync(path.join(partial.home, 'runtime.json'), 'utf8'));
  assert.deepEqual([bare.env.REDACTED_PROXY, bare.env.REDACTED_EXPECTED_PROXY_CODE_ID, bare.env.REDACTED_EXPECTED_PROXY_ADMIN, bare.env.REDACTED_SCREENING_SNAPSHOT_SIGNERS],
    [template.env.REDACTED_PROXY, template.env.REDACTED_EXPECTED_PROXY_CODE_ID, template.env.REDACTED_EXPECTED_PROXY_ADMIN, template.env.REDACTED_SCREENING_SNAPSHOT_SIGNERS]);
  assert.match(bash(withInstall(`BOX_HOME=${q(partial.home)}; open_placeholders`)).stdout, /<K_PROXY_ADDRESS>.*<OZONE_RESPONSE_KEY>.*<OZONE_SNAPSHOT_KEY>.*<TIMELOCK_ADDRESS>/);
  // A second run keeps the operator of the first (and the file).
  assert.equal(bash(withInstall(`BOX_HOME=${q(home)}; operator_in_runtime`)).stdout, ANSWERS.BOX_OPERATOR);
  assert.equal(bash(withInstall(`BOX_HOME=${q(partial.home)}; operator_in_runtime`)).stdout, ANSWERS.BOX_OPERATOR);
  const fresh = path.join(directory, 'fresh');
  fs.mkdirSync(fresh);
  assert.equal(bash(withInstall(`BOX_HOME=${q(fresh)}; operator_in_runtime`)).stdout, '', 'no file, no operator');
}));

test('the files of the package are copied once; a copy that differs is kept and said so, unless it is told to replace it', () => scratch((directory) => {
  const home = path.join(directory, 'home');
  fs.mkdirSync(home);
  // `install` stands in for the root-only tool: it copies the one source it is given to the destination.
  const stub = 'install() { local n=$#; cp "${@:$((n-1)):1}" "${@:$n:1}"; }';
  const run = (env = {}) => bash(withInstall(`${stub}; BOX_HOME=${q(home)}; copy_files; echo "rc=$?"`), { env });
  const first = run();
  assert.match(first.stdout, /rc=0/, first.stderr);
  for (const name of ['docker-compose.yml', 'Caddyfile', 'restore-thornode.sh']) assert.equal(fs.readFileSync(path.join(home, name), 'utf8'), read(name), name);
  assert.equal(first.stderr, '');
  // The same files again: nothing to say.
  assert.equal(run().stderr, '');
  // An edit of yours (a newer image, say) is kept, and the installer says which file and how to replace it.
  const edited = read('docker-compose.yml').replace('mainnet-3.22.0', 'mainnet-3.22.1');
  fs.writeFileSync(path.join(home, 'docker-compose.yml'), edited);
  const kept = run();
  assert.match(kept.stderr, /warning: .*docker-compose\.yml differs from docker-compose\.yml of this package and is kept \(BOX_REPLACE_FILES=1 replaces it\)/);
  assert.equal(fs.readFileSync(path.join(home, 'docker-compose.yml'), 'utf8'), edited);
  assert.equal(kept.stderr.split('\n').filter(Boolean).length, 1, 'only the file that differs is mentioned');
  // With the permission it is replaced by the package's.
  const replaced = run({ BOX_REPLACE_FILES: '1' });
  assert.equal(replaced.stderr, '');
  assert.equal(fs.readFileSync(path.join(home, 'docker-compose.yml'), 'utf8'), read('docker-compose.yml'));
}));

test('the data directories: public data readable, Caddy\'s certificates and keys for root alone', () => scratch((directory) => {
  const log = path.join(directory, 'install.log');
  const out = bash(withInstall(`install() { echo "install $*" >> ${q(log)}; }; BOX_HOME=/opt/redacted-box; BOX_DATA=/var/lib/redacted-box; prepare_directories; echo "rc=$?"`));
  assert.match(out.stdout, /rc=0/, out.stderr);
  const made = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(made, [
    'install -d -m 0755 -o root -g root /opt/redacted-box /var/lib/redacted-box',
    ...['thornode', 'timescaledb', 'midgard-blockstore', 'snapshot'].map((name) => `install -d -m 0755 -o root -g root /var/lib/redacted-box/${name}`),
    ...['caddy', 'caddy/data', 'caddy/config'].map((name) => `install -d -m 0700 -o root -g root /var/lib/redacted-box/${name}`),
  ]);
}));

test('the installer checks before it changes anything, and asks before it writes', () => {
  const text = read('install.sh');
  const order = ['check_host "${BOX_DATA}"', 'ask BOX_DOMAIN', 'ask BOX_OPERATOR', 'install_packages', 'ensure_accounts', 'prepare_directories', 'render_env', 'copy_files',
    'render_midgard_config', 'render_runtime', 'fetch_genesis', 'compose config --quiet', 'caddy validate', 'compose up -d timescaledb caddy', 'systemd-run'];
  const at = order.map((step) => text.indexOf(step, text.indexOf('cmd_install() {')));
  assert(at.every((position) => position > 0), `every step is there: ${at}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in this order');
  // THORNode and Midgard start only from restored data, by the restore (or here when it is done already), never first.
  assert(text.indexOf('.restored-snapshot', text.indexOf('cmd_install() {')) < text.indexOf('compose up -d thornode midgard'));
  assert.equal([...text.matchAll(/up -d thornode midgard/g)].length, 1);
  assert(read('restore-thornode.sh').includes('compose up -d thornode midgard'));
  // The node is staged by the box from the one pin of the package, never from a second copy of it.
  assert.match(text, /pinned_value node_version/);
  const installer = fs.readFileSync(path.join(__dirname, 'install-linux.sh'), 'utf8');
  const sha = /^node_sha256=([0-9a-f]{64})$/m.exec(installer)[1];
  const version = /^node_version=(\S+)$/m.exec(installer)[1];
  assert(!text.includes(version) && !text.includes(sha), 'neither the version nor the checksum is written here');
  const stage = bash(withInstall(`package_dir=${q(repository)}; echo "$(pinned_value node_version) $(pinned_value node_sha256)"`));
  assert.equal(stage.stdout.trim(), `${version} ${sha}`);
});

// --- a whole install against stand-ins -----------------------------------------------------------------------------------------------------------

// Every command of the system that cmd_install runs is a function that writes what it was told to a log: the run is then read back, in order.
const SYSTEM = (log) => `
note() { echo "$*" >> ${q(log)}; }
apt-get() { note "apt-get $*"; }
systemctl() { note "systemctl $*"; if [ "$1" = is-active ]; then return "\${FAKE_UNIT_ACTIVE:-3}"; fi; }
useradd() { note "useradd $*"; }
groupadd() { note "groupadd $*"; }
getent() {
  case "$1 $2" in
    "group redacted-node-api") echo "redacted-node-api:x:998:" ;;
    "passwd redacted-node") return 2 ;;
    "ahostsv4 node.example.org") echo "203.0.113.7     STREAM node.example.org" ;;
    *) return 2 ;;
  esac
}
# \`install -d DIR...\` makes the directories; \`install SOURCE DESTINATION\` copies. The owner and mode flags are for root, and are logged.
install() {
  note "install $*"
  local make=0 mode="" arguments=()
  while [ $# -gt 0 ]; do
    case "$1" in
      -d) make=1 ;;
      -m) mode="$2"; shift ;;
      -o | -g) shift ;;
      *) arguments+=("$1") ;;
    esac
    shift
  done
  if [ "$make" = 1 ]; then mkdir -p "\${arguments[@]}"; else cp "\${arguments[0]}" "\${arguments[1]}"; fi
}
docker() { note "docker $*"; case "$*" in *"compose version"*) ;; esac; }
systemd-run() { note "systemd-run $*"; }
random_hex() { printf %s ${'c'.repeat(48)}; }
probe_uid() { echo 0; }; probe_arch() { echo x86_64; }; probe_os() { echo "ubuntu 24.04"; }; probe_systemd() { echo 255; }
probe_cpus() { echo 16; }; probe_ram_gib() { echo 64; }; probe_disk_gib() { echo 4000; }; probe_disk_size_gib() { echo 4000; }; probe_listening() { return 1; }
`;

test('a whole install against stand-ins for the server: the commands it runs, in order, with what each is given; a second run, and the run after the restore', needsJq, () => scratch((directory) => {
  const log = path.join(directory, 'calls.log');
  const home = path.join(directory, 'home');
  const data = path.join(directory, 'data');
  const bin = fakeBin(directory, { genesis: JSON.stringify({ jsonrpc: '2.0', id: -1, result: { genesis: { chain_id: 'thorchain-mainnet-v1', app_state: {} } } }) });
  const environment = { ...ANSWERS, BOX_HOME: home, BOX_DATA: data, FAKE_HTTP_CODE: '200' };
  // Errexit on, as the script runs: a step that fails ends the run, and "rc=0" is only printed at the end of one that went through.
  const install = (extra = '', env = {}) => errexitRun(`${SYSTEM(log)}\n${extra}\ncmd_install; echo "rc=$?"`, { bin, env: { ...environment, ...env } });
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n');
  const compose = `docker compose --project-directory ${home} -f ${home}/docker-compose.yml --env-file ${home}/.env`;

  const first = install();
  assert.match(first.stdout, /rc=0/, first.stderr + first.stdout);
  // The server first (nothing was changed before it passed), then the packages, the accounts, the directories, the files, the checks, the start.
  assert.deepEqual(calls().filter((call) => !call.startsWith('install -d') && !call.startsWith('install -m')), [
    'apt-get -o DPkg::Lock::Timeout=600 update -qq',
    'apt-get -o DPkg::Lock::Timeout=600 install -y -qq ca-certificates curl jq acl aria2 zstd lz4 xz-utils tar gzip openssl docker.io docker-compose-v2',
    'systemctl enable --now docker',
    // The versions are shown, and Docker and its Compose plugin must answer before anything is set up on them.
    'docker --version', 'docker compose version', 'docker info', 'docker compose version',
    'useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin redacted-node',
    `${compose} config --quiet`,
    `${compose} pull --quiet`,
    `${compose} run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`,
    `${compose} ps --all --quiet caddy`,
    `${compose} up -d timescaledb caddy`,
    'systemctl is-active --quiet redacted-box-restore',
    `systemd-run --unit=redacted-box-restore --collect --setenv=BOX_HOME=${home} --description=Redacted box: restore a THORNode snapshot, then start THORNode and Midgard ${home}/restore-thornode.sh --then-start`,
  ]);
  const made = calls().filter((call) => call.startsWith('install -d')).join('\n');
  assert(made.includes(`install -d -m 0755 -o root -g root ${home} ${data}`));
  assert(made.includes(`install -d -m 0700 -o root -g root ${data}/caddy/data`));
  // What it wrote: the settings with the group's id, and a runtime.json whose operator and endpoint are the answers.
  assert.equal(fs.readFileSync(path.join(home, '.env'), 'utf8'),
    `BOX_DOMAIN=node.example.org\nBOX_DATA=${data}\nBOX_DB_PASSWORD=${'c'.repeat(48)}\nREDACTED_API_GID=998\nBOX_MIDGARD_BLOCKSTORE_REMOTE=https://snapshots.ninerealms.com/snapshots/midgard-blockstore/\n`);
  const runtime = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
  assert.deepEqual([runtime.publicPrefix, runtime.env.REDACTED_NODE_OPERATOR, runtime.env.REDACTED_NODE_INDEX], ['https://node.example.org/private-api', ANSWERS.BOX_OPERATOR, 'own']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'midgard-config.json'), 'utf8')).timescale.password, 'c'.repeat(48));
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'midgard-blockstore', 'genesis.json'), 'utf8')).chain_id, 'thorchain-mainnet-v1', 'the genesis is the answer\'s `result.genesis`');
  for (const name of ['docker-compose.yml', 'Caddyfile', 'restore-thornode.sh']) assert.equal(fs.readFileSync(path.join(home, name), 'utf8'), read(name), name);
  // What it says: where the domain points, that the blockstore host answers, how to follow the restore, and the steps that are left.
  assert.match(first.stdout, /node\.example\.org points at 203\.0\.113\.7 : make sure that is this server|node\.example\.org points at 203\.0\.113\.7\s*: make sure/);
  assert.match(first.stdout, /the blockstore host answers \(https:\/\/snapshots\.ninerealms\.com/);
  assert.match(first.stdout, /journalctl -fu redacted-box-restore/);
  assert.match(first.stdout, /install\.sh status[\s\S]*install\.sh stage[\s\S]*redacted-node@<id>\.socket redacted-node@<id>\.service/);
  assert(!first.stdout.includes('c'.repeat(48)) && !first.stderr.includes('c'.repeat(48)), 'the database password is shown nowhere');

  // A second run while the restore is running: it says so and starts nothing again; the settings stay as they were.
  fs.rmSync(log);
  const during = install('', { FAKE_UNIT_ACTIVE: '0' });
  assert.match(during.stdout, /the snapshot restore is running already: journalctl -fu redacted-box-restore/, during.stderr);
  assert(!calls().some((call) => call.startsWith('systemd-run')));
  assert.equal(fs.readFileSync(path.join(home, '.env'), 'utf8').includes(`BOX_DB_PASSWORD=${'c'.repeat(48)}`), true);

  // After the restore: THORNode and Midgard are started by the installer itself.
  fs.mkdirSync(path.join(data, 'thornode'), { recursive: true });
  fs.writeFileSync(path.join(data, 'thornode', '.restored-snapshot'), 'height=29508001\n');
  fs.rmSync(log);
  const after = install();
  assert.match(after.stdout, /THORNode's data is restored: starting THORNode and Midgard/, after.stderr);
  assert(calls().includes(`${compose} up -d thornode midgard`));
  assert(!calls().some((call) => call.startsWith('systemd-run')));
  // A server that fails a check is left as it was: nothing is installed, written or started.
  const bare = path.join(directory, 'bare');
  fs.rmSync(log);
  const failing = bash(withInstall(`${SYSTEM(log)}\nprobe_cpus() { echo 2; }\ncmd_install; echo "rc=$?"`), { bin, env: { ...environment, BOX_HOME: path.join(bare, 'home'), BOX_DATA: path.join(bare, 'data') } });
  assert.notEqual(failing.status, 0);
  assert.match(failing.stderr, /1 check\(s\) failed; nothing was changed/);
  assert.equal(fs.existsSync(log), false, 'no command ran');
  assert.equal(fs.existsSync(bare), false);
}));

test('stage: the release of this package is staged from the box\'s runtime.json with the Node.js the package pins, installed, and its units put in place; nothing is started', needsJq, () => scratch((directory) => {
  const log = path.join(directory, 'calls.log');
  const home = path.join(directory, 'home');
  const releases = path.join(directory, 'opt', 'redacted-node', 'releases');
  fs.mkdirSync(home);
  // A runtime.json as install.sh writes it (the signers are the only placeholders left), and the real staging of this checkout with it.
  const { result } = rendered(directory, ANSWERS, 'render_runtime');
  assert.match(result.stdout, /rc=0/, result.stderr);
  const staged = (extra = '', env = {}) => bash(withInstall(`${SYSTEM(log)}
BOX_HOME=${q(path.join(directory, 'home'))}; RELEASES_DIR=${q(releases)}
staging_node() { echo ${q(process.execPath)}; }
release_install() { note "release_install $1"; }
${extra}
cmd_stage; echo "rc=$?"`), { env: { BOX_RELEASE_ID: 'test-1', ...env } });
  const first = staged();
  assert.match(first.stdout, /rc=0/, first.stderr);
  const target = path.join(releases, 'test-1');
  // The release is this checkout's, with the box's runtime.json, and it checks out.
  const manifest = JSON.parse(fs.readFileSync(path.join(target, 'release.json'), 'utf8'));
  // A checkout names its commit through git, and the unpacked package of make-dist.sh in packaging/SOURCE_COMMIT (release.cjs reads either).
  const commit = fs.existsSync(path.join(repository, '.git'))
    ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    : fs.readFileSync(path.join(__dirname, 'SOURCE_COMMIT'), 'utf8').trim();
  assert.equal(manifest.sourceCommit, commit);
  assert.equal(fs.readFileSync(path.join(target, 'runtime.json'), 'utf8'), fs.readFileSync(path.join(directory, 'home', 'runtime.json'), 'utf8'));
  assert.deepEqual(fs.readdirSync(releases), ['test-1']);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.deepEqual(calls.filter((call) => !call.startsWith('install -d')), [
    `release_install ${target}`,
    `install -m 0644 -o root -g root ${target}/redacted-node@.service ${target}/redacted-node@.socket /etc/systemd/system/`,
    'systemctl daemon-reload',
  ]);
  assert(calls.some((call) => call === `install -d -m 0755 -o root -g root ${path.dirname(releases)} ${releases}`));
  assert(!calls.some((call) => /enable|start/.test(call.replace('daemon-reload', ''))), 'nothing is started: the node needs its keys and its registration first');
  // What it tells the operator: the tool of this release, the keys, and the signer addresses still to fill in.
  assert.match(first.stdout, new RegExp(`Release test-1 is installed in ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\. It is not running`));
  assert.match(first.stdout, /redacted-node keygen --out attestation\.key[\s\S]*redacted-node address --key-file relayer\.key --key-file relayer-2\.key --key-file relayer-3\.key --key-file relayer-4\.key/);
  assert.match(first.stdout, /Still to fill in .*runtime\.json: <NODE_SIGNER_1_ADDRESS> <NODE_SIGNER_2_ADDRESS> <NODE_SIGNER_3_ADDRESS> <NODE_SIGNER_4_ADDRESS>/);
  // A release is never overwritten, a name must be a name, and without a runtime.json there is nothing to stage.
  assert.match(staged('', { BOX_RELEASE_ID: 'test-1' }).stderr, /test-1 exists: a release is never overwritten/);
  assert.match(staged('', { BOX_RELEASE_ID: '../escape' }).stderr, /BOX_RELEASE_ID is not a release name/);
  assert.match(staged('', { BOX_RELEASE_ID: 'x'.repeat(65) }).stderr, /not a release name/);
  assert.deepEqual(fs.readdirSync(releases), ['test-1']);
  fs.rmSync(path.join(directory, 'home', 'runtime.json'));
  assert.match(staged('', { BOX_RELEASE_ID: 'test-2' }).stderr, /runtime\.json does not exist: run install\.sh first/);
  // Not as root: refused at once.
  assert.match(staged('probe_uid() { echo 1000; }', { BOX_RELEASE_ID: 'test-3' }).stderr, /run as root/);
  assert.equal(fs.existsSync(path.join(releases, 'test-3')), false);
}));

// --- the snapshot ------------------------------------------------------------------------------------------------------------------------------

const file = (height, extra = {}) => ({ id: `id-${height}`, block_height: height, size_bytes: 43_100_143_127, sha256: 'a'.repeat(64), type: 'mainnet-pruned', ...extra });
const pick = (listing, env = {}) => bash(withRestore('pick_snapshot'), { input: JSON.stringify(listing), env }).stdout.replace(/\n$/, '');

test('the snapshot: the newest one the pinned version can start from, with a published checksum; nothing older, nothing unverified unless said', needsJq, () => {
  const heights = [29_047_999, 29_048_000, 29_472_001, 29_508_001, 29_480_001];
  assert.equal(pick({ files: heights.map((height) => file(height)) }), `id-29508001\t29508001\t43100143127\t${'a'.repeat(64)}`);
  // The version's start height is allowed, the block before it is not.
  assert.equal(pick({ files: [file(29_047_999)] }), '');
  assert.match(pick({ files: [file(29_048_000)] }), /^id-29048000\t29048000\t/);
  // A newer snapshot without a checksum is passed over for an older one that has it; with the permission it is the newest.
  const files = [file(29_468_000), file(29_568_000, { sha256: '' }), file(29_668_000, { sha256: null }), file(29_768_000, { sha256: 'not hex' })];
  assert.match(pick({ files }), /^id-29468000\t/);
  // Unverified: the newest, with no checksum at all (a string that is no checksum is none, never something to check against).
  assert.equal(pick({ files }, { BOX_SNAPSHOT_ALLOW_UNVERIFIED: '1' }), 'id-29768000\t29768000\t43100143127\t');
  assert.equal(pick({ files: [file(29_568_000, { sha256: '' })] }, { BOX_SNAPSHOT_ALLOW_UNVERIFIED: '1' }), 'id-29568000\t29568000\t43100143127\t');
  // Listings that are no use: none, the wrong shape, heights that are no numbers, no size.
  for (const listing of [{ files: [] }, {}, { files: [{ id: 'x', block_height: '29468000', sha256: 'a'.repeat(64) }] }, { files: [{ id: 'x', sha256: 'a'.repeat(64) }] }]) {
    assert.equal(pick(listing), '', JSON.stringify(listing));
  }
  assert.match(pick({ files: [{ id: 'x', block_height: 29_468_000, sha256: 'a'.repeat(64) }] }), /^x\t29468000\t0\t/, 'no size is zero');
  // What the message names when none qualifies: the newest the listing has, whatever else.
  const newest = (listing) => bash(withRestore('newest_height'), { input: JSON.stringify(listing) }).stdout.trim();
  assert.equal(newest({ files: [file(28_303_666), file(25_390_400)] }), '28303666');
  assert.equal(newest({ files: [] }), 'none');
});

test('the snapshot service is asked for the listing and for the download addresses, over https, and nothing but https is downloaded from', needsJq, () => scratch((directory) => {
  const bin = fakeBin(directory, {
    listing: JSON.stringify({ files: [file(29_508_001)] }),
    urls: JSON.stringify({ urls: { GB: 'https://download-1.example/a/29508001.tar.zst?sig=1&x=2', US: 'https://download-2.example/a/29508001.tar.zst?sig=3' } }),
  });
  const listing = bash(withRestore('listing | pick_snapshot'), { bin });
  assert.equal(listing.stdout.trim().split('\t')[1], '29508001');
  const urls = bash(withRestore('download_urls id-29508001'), { bin });
  assert.deepEqual(urls.stdout.trim().split('\n'), ['https://download-1.example/a/29508001.tar.zst?sig=1&x=2', 'https://download-2.example/a/29508001.tar.zst?sig=3']);
  const calls = fs.readFileSync(path.join(directory, 'curl.log'), 'utf8').trim().split('\n');
  assert.match(calls[0], /--proto =https --tlsv1\.2 .*https:\/\/snapshot-api\.liquify\.com\/files\/by-network\/thorchain\?type=mainnet-pruned$/);
  assert.match(calls[1], /-X POST https:\/\/snapshot-api\.liquify\.com\/files\/id-29508001\/download-url$/);
  assert(calls.every((call) => !/--insecure|-k /.test(call)));
  // Another service, and another type, only by saying so.
  assert.match(bash(withRestore('listing > /dev/null'), { bin, env: { BOX_SNAPSHOT_API: 'https://snapshots.example', BOX_SNAPSHOT_TYPE: 'mainnet-archive' } }).stderr, /^$/);
  assert.match(fs.readFileSync(path.join(directory, 'curl.log'), 'utf8').trim().split('\n').pop(), /https:\/\/snapshots\.example\/files\/by-network\/thorchain\?type=mainnet-archive$/);
  // An address that is not https is no download: the whole answer is refused.
  const plain = fakeBin(path.join(directory, 'plain'), { urls: JSON.stringify({ urls: { GB: 'https://ok.example/a.tar.zst', US: 'http://plain.example/a.tar.zst' } }) });
  const refused = bash(withRestore('urls="$(download_urls x)"; echo "rc=$? [$urls]"'), { bin: plain });
  assert.match(refused.stderr, /not https; nothing is downloaded/);
  const none = fakeBin(path.join(directory, 'none'), { urls: JSON.stringify({ urls: {} }) });
  assert.equal(bash(withRestore('download_urls x'), { bin: none }).stdout, '');
  // The kind of archive, from the address and not from the query.
  const kinds = bash(withRestore(['https://a.example/x.tar.zst?f=y.tar.gz', 'https://a.example/x.tar.lz4', 'https://a.example/x.tar.gz?s=1'].map((url) => `archive_extension ${q(url)}`).join('; ')));
  assert.equal(kinds.stdout.trim().split('\n').join(' '), 'tar.zst tar.lz4 tar.gz');
  const unknown = bash(withRestore('archive_extension https://a.example/x.zip'));
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /of a kind this script does not unpack: x\.zip/);
}));

const tarGz = (directory, entries) => {
  const source = path.join(directory, 'source');
  for (const [name, content] of Object.entries(entries)) {
    fs.mkdirSync(path.dirname(path.join(source, name)), { recursive: true });
    fs.writeFileSync(path.join(source, name), content);
  }
  const archive = path.join(directory, 'snapshot.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', source, ...fs.readdirSync(source)], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  return archive;
};

test('unpacking: the data of the snapshot is the node\'s data, its own configuration and keys are kept, the snapshot\'s are not, the wasm cache goes', () => scratch((directory) => {
  const archive = tarGz(directory, {
    'data/application.db': 'state', 'data/blockstore.db': 'blocks', 'data/wasm/cache/module': 'compiled', 'data/wasm/state/code': 'stored',
    'data/priv_validator_state.json': '{"height":"29508001","round":0,"step":3}',
    'config/node_key.json': 'the source node\'s key', 'config/config.toml': 'the source node\'s configuration',
  });
  const home = path.join(directory, 'thornode');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.writeFileSync(path.join(home, 'config', 'node_key.json'), 'this node\'s key');
  fs.mkdirSync(path.join(home, 'data'));
  fs.writeFileSync(path.join(home, 'data', 'old.db'), 'what the first start made');
  fs.writeFileSync(path.join(home, 'data', 'priv_validator_state.json'), '{"height":"5","round":0,"step":0}');
  const result = bash(withRestore(`restore_into ${q(archive)} tar.gz ${q(home)}; echo "rc=$?"`));
  assert.match(result.stdout, /rc=0/, result.stderr);
  assert.equal(fs.readFileSync(path.join(home, 'data', 'application.db'), 'utf8'), 'state');
  assert.equal(fs.readFileSync(path.join(home, 'data', 'wasm', 'state', 'code'), 'utf8'), 'stored');
  assert(!fs.existsSync(path.join(home, 'data', 'old.db')), 'what the node had in data/ is replaced');
  assert(!fs.existsSync(path.join(home, 'data', 'wasm', 'cache')), 'the compiled cache is machine-local');
  assert.equal(fs.readFileSync(path.join(home, 'config', 'node_key.json'), 'utf8'), 'this node\'s key');
  assert(!fs.existsSync(path.join(home, 'config', 'config.toml')), 'the snapshot\'s configuration is not kept');
  assert.equal(fs.readFileSync(path.join(home, 'data', 'priv_validator_state.json'), 'utf8'), '{"height":"5","round":0,"step":0}', 'the node\'s own signing state');
  assert(!fs.existsSync(path.join(home, 'config.keep')) && !fs.existsSync(path.join(home, 'priv_validator_state.json.keep')));
  // A first start has no configuration of its own yet: the snapshot's is not left in its place, and the signing state starts empty.
  const fresh = path.join(directory, 'fresh');
  const first = bash(withRestore(`restore_into ${q(archive)} tar.gz ${q(fresh)}; echo "rc=$?"`));
  assert.match(first.stdout, /rc=0/, first.stderr);
  assert(!fs.existsSync(path.join(fresh, 'config')));
  assert.equal(fs.readFileSync(path.join(fresh, 'data', 'priv_validator_state.json'), 'utf8'), '{"height":"0","round":0,"step":0}\n');
  // A run that was stopped after it set the configuration aside: it comes back first, and a configuration beside it is a question for a person.
  const stopped = path.join(directory, 'stopped');
  fs.mkdirSync(path.join(stopped, 'config.keep'), { recursive: true });
  fs.writeFileSync(path.join(stopped, 'config.keep', 'node_key.json'), 'kept aside');
  assert.match(bash(withRestore(`restore_into ${q(archive)} tar.gz ${q(stopped)}; echo "rc=$?"`)).stdout, /rc=0/);
  assert.equal(fs.readFileSync(path.join(stopped, 'config', 'node_key.json'), 'utf8'), 'kept aside');
  const both = path.join(directory, 'both');
  fs.mkdirSync(path.join(both, 'config.keep'), { recursive: true });
  fs.mkdirSync(path.join(both, 'config'), { recursive: true });
  const refused = bash(withRestore(`restore_into ${q(archive)} tar.gz ${q(both)}`));
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /both exist/);
  // Nothing is removed without a home directory to remove it from.
  for (const bad of ['""', '/']) {
    const refused = bash(withRestore(`restore_into ${q(archive)} tar.gz ${bad}`));
    assert.equal(refused.status, 1, bad);
    assert.match(refused.stderr, /restore_into needs THORNode's home directory/);
  }
  // An archive with no data directory is no snapshot.
  const wrong = tarGz(path.join(directory, 'wrong'), { 'something/else': 'x' });
  const empty = bash(withRestore(`restore_into ${q(wrong)} tar.gz ${q(path.join(directory, 'wrong-home'))}`));
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /the archive holds no data directory \(it holds: something/);
  // The other archive kinds the service names.
  for (const [tool, extension, args] of [['zstd', 'tar.zst', (input, output) => ['-q', '-f', input, '-o', output]], ['lz4', 'tar.lz4', (input, output) => ['-q', '-f', input, output]]]) {
    if (!hasTool(tool)) continue;
    const plain = path.join(directory, `plain-${extension}.tar`);
    execFileSync('tar', ['-cf', plain, '-C', path.join(directory, 'source'), 'data'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const packed = path.join(directory, `snapshot.${extension}`);
    execFileSync(tool, args(plain, packed));
    const target = path.join(directory, `home-${extension}`);
    assert.match(bash(withRestore(`restore_into ${q(packed)} ${extension} ${q(target)}; echo "rc=$?"`)).stdout, /rc=0/, extension);
    assert.equal(fs.readFileSync(path.join(target, 'data', 'application.db'), 'utf8'), 'state', extension);
  }
}));

// A restore from end to end, the download being a copy of a local archive.
const restoring = (directory, { archive, sha256, extra = '', env = {}, listing } = {}) => {
  const bin = fakeBin(directory, {
    listing: JSON.stringify(listing ?? { files: [file(29_508_001, { sha256, size_bytes: 1_000_000 })] }),
    urls: JSON.stringify({ urls: { GB: 'https://download.example/a/29508001.tar.gz?sig=1' } }),
  });
  const data = path.join(directory, 'data');
  const home = path.join(directory, 'home');
  fs.mkdirSync(home, { recursive: true });
  const run = (flags = 0) => bash(withRestore(`BOX_HOME=${q(home)}; BOX_DATA=${q(data)}; free_gib() { echo 9999; }
download() { echo "download $1 $2 \${@:3}" >> ${q(path.join(directory, 'downloads.log'))}; cp ${q(archive)} "$1/$2"; }
${extra}
restore ${flags}; echo "rc=$?"`), { bin, env });
  return { run, data, bin, downloads: () => (fs.existsSync(path.join(directory, 'downloads.log')) ? fs.readFileSync(path.join(directory, 'downloads.log'), 'utf8') : '') };
};

test('a restore: download, check the checksum, unpack, record what was restored; a finished restore is left alone, and --force starts over', needsJq, () => scratch((directory) => {
  const archive = tarGz(directory, { 'data/application.db': 'state', 'data/wasm/cache/x': 'y' });
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const { run, data, downloads } = restoring(directory, { archive, sha256 });
  const first = run();
  assert.match(first.stdout, /snapshot id-29508001: mainnet-pruned at height 29508001, 0 GiB, SHA-256 [0-9a-f]{64}/, first.stderr);
  assert.match(first.stdout, /checking the download against the published checksum[\s\S]*restored: height 29508001[\s\S]*rc=0/);
  assert(downloads().includes(`download ${data}/snapshot 29508001.tar.gz https://download.example/a/29508001.tar.gz?sig=1`), downloads());
  assert.equal(fs.readFileSync(path.join(data, 'thornode', 'data', 'application.db'), 'utf8'), 'state');
  assert(!fs.existsSync(path.join(data, 'thornode', 'data', 'wasm', 'cache')));
  assert.equal(fs.readFileSync(path.join(data, 'thornode', '.restored-snapshot'), 'utf8'), `height=29508001\nid=id-29508001\nsha256=${sha256}\n`);
  assert.deepEqual(fs.readdirSync(path.join(data, 'snapshot')), [], 'the archive is removed once unpacked');
  assert(!fs.existsSync(path.join(data, 'thornode', '.restoring-snapshot')));
  // Again: nothing is downloaded, nothing changes.
  const before = downloads();
  const second = run();
  assert.match(second.stdout, /already restored \(height=29508001 id=id-29508001 sha256=[0-9a-f]{64} \)[\s\S]*rc=0/);
  assert.equal(downloads(), before);
  // --force replaces it.
  fs.writeFileSync(path.join(data, 'thornode', 'data', 'application.db'), 'changed since');
  const forced = run(1);
  assert.match(forced.stdout, /restored: height 29508001/);
  assert.equal(fs.readFileSync(path.join(data, 'thornode', 'data', 'application.db'), 'utf8'), 'state');
}));

test('a restore that stopped after the download goes on from the file it has, and stops THORNode only when it is about to replace its data', needsJq, () => scratch((directory) => {
  const archive = tarGz(directory, { 'data/application.db': 'state' });
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const stops = path.join(directory, 'stops.log');
  const { run, data, downloads } = restoring(directory, {
    archive, sha256,
    // The compose project exists here: a `docker` stand-in records what it is told, and when (before or after the download).
    extra: `mkdir -p "$BOX_HOME"; : > "$BOX_HOME/docker-compose.yml"
docker() { echo "docker $* [downloads so far: $(grep -c '^download' ${q(path.join(directory, 'downloads.log'))} 2> /dev/null)]" >> ${q(stops)}; }`,
  });
  // The file is there already, whole, with no control file of aria2: nothing is downloaded.
  fs.mkdirSync(path.join(data, 'snapshot'), { recursive: true });
  fs.copyFileSync(archive, path.join(data, 'snapshot', '29508001.tar.gz'));
  const resumed = run();
  assert.match(resumed.stdout, /29508001\.tar\.gz is downloaded already and matches the published checksum[\s\S]*restored: height 29508001[\s\S]*rc=0/, resumed.stderr);
  assert.equal(downloads(), '');
  assert.equal(fs.readFileSync(path.join(data, 'thornode', 'data', 'application.db'), 'utf8'), 'state');
  assert.match(fs.readFileSync(stops, 'utf8'), /docker compose .* stop thornode midgard/);
  // A file that is there but is not what the service published (a download that was cut) is fetched again, and THORNode is stopped after that.
  fs.rmSync(path.join(data, 'thornode'), { recursive: true });
  fs.writeFileSync(path.join(data, 'snapshot', '29508001.tar.gz'), 'cut short');
  fs.rmSync(stops);
  const again = run();
  assert.match(again.stdout, /restored: height 29508001/, again.stderr);
  assert.match(downloads(), /^download /);
  assert.match(fs.readFileSync(stops, 'utf8'), /stop thornode midgard \[downloads so far: 1\]/, 'stopped after the download, not before');
  // With a control file beside it (aria2 was still at it) the file is never taken for whole.
  fs.rmSync(path.join(data, 'thornode'), { recursive: true });
  fs.copyFileSync(archive, path.join(data, 'snapshot', '29508001.tar.gz'));
  fs.writeFileSync(path.join(data, 'snapshot', '29508001.tar.gz.aria2'), '');
  const before = downloads();
  run();
  assert.notEqual(downloads(), before, 'fetched again');
}));

test('a restore refuses what it cannot trust or fit: a download that is not the published file, a service with nothing usable, too little room, data it did not make', needsJq, () => scratch((directory) => {
  const archive = tarGz(directory, { 'data/application.db': 'state' });
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  // A download that is not what the service published: nothing is unpacked, the file stays for a person to look at, and no marker is written.
  const wrongSum = restoring(path.join(directory, 'wrong-sum'), { archive, sha256: 'e'.repeat(64) });
  const bad = wrongSum.run();
  assert.match(bad.stderr, /the download is not the file the service published \(SHA-256 differs\); it is left at .*29508001\.tar\.gz, and nothing was unpacked/);
  assert(!fs.existsSync(path.join(wrongSum.data, 'thornode', 'data')) && !fs.existsSync(path.join(wrongSum.data, 'thornode', '.restored-snapshot')));
  assert(fs.existsSync(path.join(wrongSum.data, 'snapshot', '29508001.tar.gz')));
  // No snapshot qualifies: the newest the service has is said, with what is needed.
  const old = restoring(path.join(directory, 'old'), { archive, sha256, listing: { files: [file(28_303_666, { type: 'mainnet-archive' })] } });
  const none = old.run();
  assert.match(none.stderr, /no mainnet-pruned snapshot qualifies: the newest is at height 28303666; the pinned THORNode version needs one from 29048000 on, and one whose SHA-256 the service publishes/);
  assert.equal(old.downloads(), '');
  // Not enough room: before anything is downloaded.
  const small = restoring(path.join(directory, 'small'), { archive, sha256, extra: 'free_gib() { echo 100; }' });
  const tight = small.run();
  assert.match(tight.stderr, /has 100 GiB free; this restore needs about 400 GiB/);
  assert.equal(small.downloads(), '');
  // Data this script did not make: not replaced unless it is said so; a stopped restore of its own is carried on.
  const foreign = restoring(path.join(directory, 'foreign'), { archive, sha256 });
  fs.mkdirSync(path.join(foreign.data, 'thornode', 'data'), { recursive: true });
  fs.writeFileSync(path.join(foreign.data, 'thornode', 'data', 'from-genesis.db'), 'a node that ran from the start');
  const refused = foreign.run();
  assert.match(refused.stderr, /holds data that this script did not restore/);
  assert.equal(foreign.downloads(), '');
  assert(fs.existsSync(path.join(foreign.data, 'thornode', 'data', 'from-genesis.db')), 'nothing was removed');
  fs.writeFileSync(path.join(foreign.data, 'thornode', '.restoring-snapshot'), '');
  assert.match(foreign.run().stdout, /restored: height 29508001/);
  // No BOX_DATA anywhere: the restore asks for the installer first (with errexit on, as it runs: a missing .env is no reason to stop without a word).
  const unset = asRun(restore, `BOX_HOME=${q(path.join(directory, 'nowhere'))}; unset BOX_DATA; restore 0`);
  assert.notEqual(unset.status, 0);
  assert.match(unset.stderr, /BOX_DATA is not set and .*\.env does not name it \(run install\.sh first\)/);
  // An unreachable service changes nothing.
  const down = restoring(path.join(directory, 'down'), { archive, sha256 });
  fs.writeFileSync(path.join(path.join(directory, 'down'), 'bin', 'curl'), '#!/bin/sh\nexit 6\n', { mode: 0o755 });
  const unreachable = down.run();
  assert.match(unreachable.stderr, /the snapshot service did not answer \(https:\/\/snapshot-api\.liquify\.com\); nothing was changed/);
  assert(!fs.existsSync(path.join(down.data, 'thornode', 'data')));
}));

test('the two scripts start the same compose project, and say so in the same words', () => {
  const body = (text) => /^compose\(\) \{ (.*) \}$/m.exec(text)[1];
  assert.equal(body(read('install.sh')), body(read('restore-thornode.sh')));
  assert.match(body(read('install.sh')), /^docker compose --project-directory "\$\{BOX_HOME\}" -f "\$\{BOX_HOME\}\/docker-compose\.yml" --env-file "\$\{BOX_HOME\}\/\.env" "\$@";$/);
  const envValue = (text) => /^env_value\(\) \{ (.*) \}$/m.exec(text)[1];
  assert(envValue(read('restore-thornode.sh')).includes('sed -n -E'), 'it reads .env without sourcing it');
  for (const text of [read('install.sh'), read('restore-thornode.sh')]) assert(!/\bsource\b[^\n]*\.env|\. "\$\{?BOX_HOME/.test(text), 'the .env file is read, never executed');
});

// --- what the stack says -----------------------------------------------------------------------------------------------------------------------

const status = (directory, answers, { releases = [], units = {}, proxy = `thor1${'q'.repeat(58)}` } = {}) => {
  const bin = fakeBin(directory, answers);
  const home = path.join(directory, 'home');
  const data = path.join(directory, 'data');
  const releasesDir = path.join(directory, 'releases');
  fs.mkdirSync(path.join(data, 'thornode'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(releasesDir, { recursive: true });
  for (const name of releases) fs.mkdirSync(path.join(releasesDir, name));
  fs.writeFileSync(path.join(home, '.env'), `BOX_DATA=${data}\n`);
  if (proxy) fs.writeFileSync(path.join(home, 'runtime.json'), JSON.stringify({ env: { REDACTED_PROXY: proxy } }));
  fs.writeFileSync(path.join(data, 'thornode', '.restored-snapshot'), 'height=29508001\n');
  const unitCases = Object.entries(units).map(([unit, state]) => `*${unit}*) echo ${state}; [ ${state} = active ] ;;`).join('\n');
  return bash(withInstall(`BOX_HOME=${q(home)}; RELEASES_DIR=${q(releasesDir)}; probe_docker() { return 1; }
systemctl() { case "$*" in ${unitCases}\n*) echo inactive; return 3 ;; esac; }
probe_uid() { echo 0; }
cmd_status`), { bin }).stdout;
};
const LIVE = {
  status: JSON.stringify({ result: { sync_info: { latest_block_height: '29508100', catching_up: false, earliest_block_height: '29368000' } } }),
  health: JSON.stringify({ inSync: true, scannerHeight: '29508099', lastThorNode: { height: '29508100' } }),
  contract: JSON.stringify({ contract_info: { created: { block_height: '29498000', tx_index: '3' } } }),
};

test('status: THORNode, Midgard and the index in words, and whether the history reaches back to the proxy', needsJq, () => scratch((directory) => {
  const out = status(directory, LIVE, { releases: ['20261001-100000', '20261002-090000'], units: { 'redacted-node@20261002-090000.service': 'active' } });
  assert.match(out, /THORNode's data: restored \(height=29508001 \)/);
  assert.match(out, /THORNode\n  height 29508100, catching up: false, history from block 29368000/);
  assert.match(out, /Midgard\n  in sync: true, scanner at block 29508099, THORNode at block 29508100/);
  assert.match(out, /THORNode's history reaches back to block 29368000, before the proxy was created \(block 29498000\): the index holds all of its life/);
  assert.match(out, /newest release: 20261002-090000 \(active\)/);
  // History that starts after the proxy was made leaves a gap, and the text says what covers it.
  const late = status(path.join(directory, 'late'), { ...LIVE, contract: JSON.stringify({ contract_info: { created: { block_height: '29268000' } } }) });
  assert.match(late, /history starts at block 29368000, after the proxy was created \(block 29268000\): what happened before is not in this index\.\n  A snapshot with the whole history \(the archive one\)/);
  assert.match(late, /no release is installed yet: install\.sh stage/);
  // The stack not answering, Midgard not in sync, the proxy not (yet) readable, no proxy known: each is said, none is a failure of the command.
  const quiet = status(path.join(directory, 'quiet'), { status: '', health: '', contract: '' });
  assert.match(quiet, /does not answer on 127\.0\.0\.1:27147/);
  assert.match(quiet, /does not answer on 127\.0\.0\.1:8080/);
  assert.match(quiet, /needs the K proxy address in .*runtime\.json and a THORNode that answers/);
  const behind = status(path.join(directory, 'behind'), { ...LIVE, health: JSON.stringify({ inSync: false, scannerHeight: '26806489' }), contract: '{"message":"not found"}' });
  assert.match(behind, /in sync: false, scanner at block 26806489, THORNode at block unknown/);
  assert.match(behind, /the proxy's creation is not readable yet/);
  const noProxy = status(path.join(directory, 'noproxy'), LIVE, { proxy: '' });
  assert.match(noProxy, /needs the K proxy address/);
  const garbage = status(path.join(directory, 'garbage'), { ...LIVE, status: 'not json at all' });
  assert.match(garbage, /catching up: unknown/);
}));

// --- what a failing step must not let go on ------------------------------------------------------------------------------------------------------

// The scripts run with `set -e`, which a command substitution does not inherit (before bash 4.4, or without `inherit_errexit`): what is read
// in one has to stop on its own account. These run as the scripts do, errexit on, and say whether the line after the failure was reached.
const asRun = (script, body, env = {}) => bash(`source ${q(script)}; ${body}`, { env });
const bashAtLeast44 = (() => { const [major, minor] = spawnSync('bash', ['-c', 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], { encoding: 'utf8' }).stdout.trim().split(' ').map(Number); return major > 4 || (major === 4 && minor >= 4); })();

test('both scripts stop a command substitution that fails (inherit_errexit), where bash has it', () => {
  for (const script of [install, restore]) {
    assert.match(fs.readFileSync(script, 'utf8'), /^shopt -s inherit_errexit 2> \/dev\/null \|\| true$/m, script);
    const out = asRun(script, 'x="$(false; echo went-on)"; echo "reached [$x]"');
    if (bashAtLeast44) {
      assert.equal(out.stdout, '', `${path.basename(script)}: nothing after the failure is run`);
      assert.notEqual(out.status, 0);
    } else {
      assert.equal(out.stdout.trim(), 'reached [went-on]', 'an older bash has no such option: the steps check themselves (below)');
    }
  }
});

test('the Node.js that stage runs as root is never one that failed its download or its pinned checksum, with or without errexit in the substitution', () => scratch((directory) => {
  const log = path.join(directory, 'calls.log');
  const dir = path.join(directory, 'scratch');
  fs.mkdirSync(dir);
  const stubs = (flaws) => `package_dir=${q(repository)}; note() { echo "$*" >> ${q(log)}; }
curl() { note "curl $*"; ${flaws.curl ? 'return 22' : ': > "${@: -1}"'}; }
sha256sum() { cat > /dev/null; note sha256sum; ${flaws.sha ? 'return 1' : 'return 0'}; }
tar() { note "tar $*"; ${flaws.tar ? 'return 2' : `mkdir -p ${q(dir)}/node/bin; printf '#!/bin/sh\\n' > ${q(dir)}/node/bin/node; chmod +x ${q(dir)}/node/bin/node`}; }
`;
  const run = (flaws) => {
    fs.rmSync(path.join(dir, 'node'), { recursive: true, force: true });
    if (fs.existsSync(log)) fs.rmSync(log);
    // Errexit on, as in cmd_stage: the substitution fails, the assignment fails, the line that would run the Node.js is not reached.
    const out = asRun(install, `${stubs(flaws)}\nnode="$(staging_node ${q(dir)})"; echo "ran $node"`);
    return { ...out, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
  };
  const good = run({});
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout.trim(), `ran ${dir}/node/bin/node`);
  assert.match(good.calls[0], /^curl --fail --show-error --silent --proto =https --tlsv1\.2 https:\/\/nodejs\.org\/dist\/v\d+\.\d+\.\d+\/node-v\d+\.\d+\.\d+-linux-x64\.tar\.xz -o .*node\.tar\.xz$/);
  assert.deepEqual(good.calls.slice(1).map((call) => call.split(' ')[0]), ['sha256sum', 'tar']);
  assert.match(good.calls[2], /^tar --no-same-owner -xJf .*node\.tar\.xz --strip-components=1 -C .*\/node$/);
  // A download that failed: nothing is checked, unpacked or run.
  const noDownload = run({ curl: true });
  assert.notEqual(noDownload.status, 0);
  assert(!noDownload.stdout.includes('ran'), noDownload.stdout);
  assert.match(noDownload.stderr, /archive could not be downloaded/);
  assert.deepEqual(noDownload.calls.map((call) => call.split(' ')[0]), ['curl']);
  // An archive that is not the pinned one: nothing is unpacked, and nothing is run.
  const wrongSum = run({ sha: true });
  assert.notEqual(wrongSum.status, 0);
  assert(!wrongSum.stdout.includes('ran'), wrongSum.stdout);
  assert.match(wrongSum.stderr, /is not the one that was pinned \(SHA-256 differs\); nothing was unpacked/);
  assert.equal(wrongSum.calls.some((call) => call.startsWith('tar')), false, 'the unverified archive is never unpacked');
  // An archive that does not unpack.
  const noUnpack = run({ tar: true });
  assert.notEqual(noUnpack.status, 0);
  assert(!noUnpack.stdout.includes('ran'));
  assert.match(noUnpack.stderr, /could not be unpacked/);
}));

test('accounts: a group or an account that cannot be made stops the install, and the group id Caddy joins is a number', () => {
  const stubs = (flaws) => `getent() { case "$1 $2" in
  "group redacted-node-api") ${flaws.noGroup ? 'return 2' : `echo "redacted-node-api:x:${flaws.gid ?? '998'}:"`} ;;
  "passwd redacted-node") return 2 ;;
  esac; }
groupadd() { echo "groupadd $*"; ${flaws.groupadd ? 'return 9' : 'return 0'}; }
useradd() { echo "useradd $*"; ${flaws.useradd ? 'return 9' : 'return 0'}; }`;
  const run = (flaws) => asRun(install, `${stubs(flaws)}\ngid="$(ensure_accounts)"; echo "gid=[$gid]"`);
  const good = run({});
  assert.equal(good.status, 0, good.stderr);
  // Whatever the tools print goes to standard error: the substitution that reads the id gets the id and nothing else.
  assert.equal(good.stdout.trim(), 'gid=[998]');
  assert.match(good.stderr.trim(), /^useradd --system --user-group --no-create-home --home-dir \/nonexistent --shell \/usr\/sbin\/nologin redacted-node$/);
  const noUser = run({ useradd: true });
  assert.notEqual(noUser.status, 0);
  assert.match(noUser.stderr, /the account redacted-node could not be made/);
  assert(!noUser.stdout.includes('gid='));
  assert.match(noUser.stderr, /^useradd /);
  const noGroup = run({ noGroup: true, groupadd: true });
  assert.notEqual(noGroup.status, 0);
  assert.match(noGroup.stderr, /the group redacted-node-api could not be made/);
  const odd = run({ gid: 'not-a-number' });
  assert.notEqual(odd.status, 0);
  assert.match(odd.stderr, /the group redacted-node-api has no numeric id/);
});

test('dns: a name that does not resolve yet is a warning, never the end of the install', () => {
  const resolving = asRun(install, 'getent() { echo "203.0.113.7     STREAM node.example.org"; echo "203.0.113.8     STREAM node.example.org"; }; dns_note node.example.org; echo "after"');
  assert.equal(resolving.stdout, 'redacted-box: node.example.org points at 203.0.113.7 203.0.113.8: make sure that is this server, or Caddy cannot get its certificate\nafter\n');
  const missing = asRun(install, 'getent() { return 2; }; dns_note node.example.org; echo "after"');
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout, 'after\n');
  assert.match(missing.stderr, /warning: node\.example\.org does not resolve yet: point it at this server before Caddy needs its certificate \(it retries\)/);
});

test('apt: it waits for the locks of a fresh server\'s first boot and tries again, ten times at most; Docker must answer before anything is set up on it', () => scratch((directory) => {
  const log = path.join(directory, 'calls.log');
  const stubs = (failures) => `note() { echo "$*" >> ${q(log)}; }; sleep() { note "sleep $*"; }
count=0
apt-get() { note "apt-get $*"; count=$((count + 1)); [ "$count" -gt ${failures} ]; }`;
  const run = (failures, body = 'apt_get update -qq') => { if (fs.existsSync(log)) fs.rmSync(log); const out = asRun(install, `${stubs(failures)}\n${body}; echo "rc=$?"`); return { ...out, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] }; };
  const once = run(0);
  assert.deepEqual(once.calls, ['apt-get -o DPkg::Lock::Timeout=600 update -qq']);
  const twice = run(2);
  assert.deepEqual(twice.calls.filter((call) => !call.startsWith('apt-get')), ['sleep 15', 'sleep 15']);
  assert.equal(twice.calls.filter((call) => call.startsWith('apt-get')).length, 3);
  assert.match(twice.stderr, /apt-get update -qq failed; trying again in 15 seconds \(2 of 10\)/);
  assert.match(twice.stdout, /rc=0/);
  const never = run(1000);
  assert.notEqual(never.status, 0);
  assert.equal(never.calls.filter((call) => call.startsWith('apt-get')).length, 10);
  assert.match(never.stderr, /apt-get update -qq failed ten times/);
  // Docker: shown, and it must answer; the Compose plugin too.
  const docker = (flaw) => asRun(install, `${stubs(0)}
systemctl() { note "systemctl $*"; }
docker() { case "$*" in
  "--version") echo "Docker version 20.10.25, build 20.10.25-0ubuntu1~24.04.1" ;;
  "compose version") ${flaw === 'compose' ? 'return 1' : 'echo "Docker Compose version 2.40.3"'} ;;
  "info") ${flaw === 'info' ? 'return 1' : 'return 0'} ;;
  esac; }
install_packages; echo "rc=$?"`);
  const fine = docker('');
  assert.match(fine.stdout, /installed: Docker version 20\.10\.25, build 20\.10\.25-0ubuntu1~24\.04\.1, Docker Compose version 2\.40\.3[\s\S]*rc=0/);
  const noDaemon = docker('info');
  assert.notEqual(noDaemon.status, 0);
  assert.match(noDaemon.stderr, /Docker does not answer \(docker info fails\)[\s\S]*BOX_SKIP_PACKAGES=1/);
  const noCompose = docker('compose');
  assert.notEqual(noCompose.status, 0);
  assert.match(noCompose.stderr, /the Docker Compose plugin does not answer/);
}));

test('status is for root: the settings and Docker are, and a user\'s run would claim that nothing is there', () => {
  const out = asRun(install, 'probe_uid() { echo 1000; }; cmd_status; echo unreachable');
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /run as root \(sudo .*install\.sh status\)/);
  assert(!out.stdout.includes('unreachable') && !out.stdout.includes('The stack'));
});

test('a second run that changes the Caddyfile or the domain starts Caddy again, one that changes nothing does not; what the restore reads is handed to its unit', needsJq, () => scratch((directory) => {
  const log = path.join(directory, 'calls.log');
  const home = path.join(directory, 'home');
  const data = path.join(directory, 'data');
  const bin = fakeBin(directory, { genesis: JSON.stringify({ result: { genesis: { chain_id: 'thorchain-mainnet-v1' } } }) });
  const environment = { ...ANSWERS, BOX_HOME: home, BOX_DATA: data, FAKE_HTTP_CODE: '200' };
  const install = (env = {}) => errexitRun(`${SYSTEM(log)}\ncmd_install; echo "rc=$?"`, { bin, env: { ...environment, ...env } });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const recreated = () => calls().filter((call) => /--force-recreate caddy$/.test(call));
  // The first run: nothing to start again. The unit gets BOX_HOME, and each variable of the restore that is set.
  const first = install({ BOX_SNAPSHOT_TYPE: 'mainnet-archive', BOX_SNAPSHOT_ALLOW_UNVERIFIED: '1', BOX_SNAPSHOT_API: 'https://snapshots.example', BOX_SNAPSHOT_HEADROOM_GIB: '900' });
  assert.match(first.stdout, /rc=0/, first.stderr);
  assert.deepEqual(recreated(), []);
  const unit = calls().find((call) => call.startsWith('systemd-run'));
  assert.equal(unit, `systemd-run --unit=redacted-box-restore --collect --setenv=BOX_HOME=${home} --setenv=BOX_SNAPSHOT_API=https://snapshots.example --setenv=BOX_SNAPSHOT_TYPE=mainnet-archive --setenv=BOX_SNAPSHOT_ALLOW_UNVERIFIED=1 --setenv=BOX_SNAPSHOT_HEADROOM_GIB=900 --description=Redacted box: restore a THORNode snapshot, then start THORNode and Midgard ${home}/restore-thornode.sh --then-start`);
  // The same run again: the same Caddyfile and the same settings, so Caddy is left running.
  fs.rmSync(log);
  assert.match(install().stdout, /rc=0/);
  assert.deepEqual(recreated(), []);
  // Another domain: Caddy reads its Caddyfile and its domain once, so it is started again.
  fs.rmSync(log);
  const moved = install({ BOX_DOMAIN: 'other.example.org' });
  assert.match(moved.stdout, /the Caddyfile or the settings changed: starting Caddy again/, moved.stderr);
  assert.equal(recreated().length, 1);
  assert.match(fs.readFileSync(path.join(home, '.env'), 'utf8'), /^BOX_DOMAIN=other\.example\.org$/m);
  // The unit is handed only what is set.
  assert.match(calls().find((call) => call.startsWith('systemd-run')), /^systemd-run --unit=redacted-box-restore --collect --setenv=BOX_HOME=\S+ --description=/);
}));

test('the closing text says what is known about Midgard when its blockstore host does not answer, and not otherwise', () => {
  const closing = (answers) => asRun(install, `BOX_HOME=/nonexistent-box; box_dir=/x; blockstore_answers=${answers}; print_next_steps`).stdout;
  assert.match(closing(0), /Midgard: the blockstore host did not answer above, so Midgard has no way to sync its history today\. Name another host in BOX_MIDGARD_BLOCKSTORE_REMOTE and run this again,\n  or use REDACTED_NODE_INDEX=providers/);
  assert(!/blockstore host did not answer/.test(closing(1)));
  // Either way the way to look at it is `status` with sudo, and where the open points are written.
  for (const answers of [0, 1]) assert.match(closing(answers), /sudo \/x\/install\.sh status[\s\S]*README\.md,\n\s+"Midgard's blockstore" and "Open points"/);
  // The probe sets the flag the closing text reads.
  const probe = (code) => bash(withInstall(`curl() { printf '%s' ${q(code)}; }; blockstore_answers=1; check_blockstore_remote https://blockstore.example/; echo "answers=$blockstore_answers"`));
  assert.match(probe('200').stdout, /the blockstore host answers[\s\S]*answers=1/);
  assert.match(probe('403').stdout, /answers=1/);
  assert.match(probe('000').stdout, /answers=0/);
  assert.match(probe('000').stderr, /the blockstore host does not answer \(https:\/\/blockstore\.example\/\)/);
  assert.match(probe('502').stdout, /answers=0/);
});

test('the download goes on with fresh addresses when aria2c stops (they expire after ten minutes), a few times, and says what it does', needsJq, () => scratch((directory) => {
  const archive = tarGz(directory, { 'data/application.db': 'state' });
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const { run, data, downloads } = restoring(directory, {
    archive, sha256,
    // The download stops twice, as one does when an address expires; the third time it is whole.
    extra: `attempts=0
download() { attempts=$((attempts + 1)); echo "download attempt $attempts" >> ${q(path.join(directory, 'downloads.log'))}; [ "$attempts" -ge 3 ] && cp ${q(archive)} "$1/$2"; }`,
  });
  const out = run();
  assert.match(out.stdout, /the download stopped; asking for fresh addresses and going on from what is downloaded \(attempt 2 of 12\)[\s\S]*\(attempt 3 of 12\)[\s\S]*restored: height 29508001[\s\S]*rc=0/, out.stderr);
  assert.equal(downloads().trim().split('\n').length, 3);
  // The addresses were asked for again each time: the listing once, the download addresses three times.
  const asked = fs.readFileSync(path.join(directory, 'curl.log'), 'utf8').trim().split('\n').filter((call) => call.includes('download-url'));
  assert.equal(asked.length, 3);
  assert.equal(fs.readFileSync(path.join(data, 'thornode', 'data', 'application.db'), 'utf8'), 'state');
  // A download that never finishes ends after the last attempt, with what to do, and unpacks nothing.
  const hopeless = restoring(path.join(directory, 'hopeless'), { archive, sha256, extra: 'download() { return 1; }' });
  const failed = hopeless.run();
  assert.match(failed.stderr, /the download stopped 12 times; run this again to go on from what is downloaded/);
  assert.equal(fs.existsSync(path.join(hopeless.data, 'thornode', 'data')), false);
  assert.equal(fs.existsSync(path.join(hopeless.data, 'thornode', '.restored-snapshot')), false);
}));

test('aria2c is asked for what the restore needs: every mirror, resumable, checked certificates, no zero-filled preallocation, a quiet journal', () => {
  const out = bash(withRestore(`aria2c() { printf '%s\\n' "$@"; }; download /snapshots 29508001.tar.zst https://one.example/f.tar.zst?a=1 https://two.example/f.tar.zst?a=2`));
  const lines = out.stdout.trim().split('\n');
  for (const flag of ['--continue=true', '--check-certificate=true', '--file-allocation=falloc', '--show-console-readout=false', '--split=16', '--max-connection-per-server=16', '--min-split-size=100M']) {
    assert(lines.includes(flag), flag);
  }
  assert.deepEqual(lines.slice(-6), ['--dir', '/snapshots', '--out', '29508001.tar.zst', 'https://one.example/f.tar.zst?a=1', 'https://two.example/f.tar.zst?a=2']);
  assert(!lines.includes('--check-certificate=false') && !lines.some((line) => /insecure|no-check/.test(line)));
});

// --- the scripts as commands --------------------------------------------------------------------------------------------------------------------

test('the scripts run as commands, not only when sourced: usage, an unknown word, and the refusal to run as anyone but root', () => {
  const asCommand = (script, args) => spawnSync('bash', [script, ...args], { encoding: 'utf8', input: '' });
  // install.sh: help is the header of the file, an unknown subcommand is a usage error (exit 2) on standard error.
  const help = asCommand(install, ['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Redacted node-in-a-box: one command on a fresh Ubuntu server/);
  assert.match(help.stdout, /sudo \.\/packaging\/box\/install\.sh status +what is running, how far the index is, what comes next/);
  assert(!help.stdout.includes('set -euo pipefail'), 'only the header comment');
  const unknown = asCommand(install, ['frobnicate']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^Redacted node-in-a-box:/);
  assert.equal(unknown.stdout, '');
  // The commands that change the system refuse anyone but root before anything else (this test is not root, or the CI container is, and says so).
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const stage = asCommand(install, ['stage']);
    assert.equal(stage.status, 1);
    assert.match(stage.stderr, /run as root \(sudo .*install\.sh stage\)/);
    const status = asCommand(install, ['status']);
    assert.equal(status.status, 1);
    assert.match(status.stderr, /run as root \(sudo .*install\.sh status\)/);
    const restoring = asCommand(restore, []);
    assert.equal(restoring.status, 1);
    assert.match(restoring.stderr, /run as root \(sudo .*restore-thornode\.sh\)/);
  }
  // restore-thornode.sh: help, and an option that is none.
  const restoreHelp = asCommand(restore, ['--help']);
  assert.equal(restoreHelp.status, 0, restoreHelp.stderr);
  assert.match(restoreHelp.stdout, /^Puts a published THORNode snapshot into the box's data directory/);
  assert.match(restoreHelp.stdout, /restore-thornode\.sh \[--then-start\] \[--force\]/);
  const bad = asCommand(restore, ['--nope']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown option: --nope \(usage: restore-thornode\.sh \[--then-start\] \[--force\]\)/);
  // Sourcing runs nothing: no output, no exit.
  for (const script of [install, restore]) {
    const sourced = bash(`source ${q(script)}; echo sourced`);
    assert.deepEqual([sourced.status, sourced.stdout, sourced.stderr], [0, 'sourced\n', '']);
  }
});

test('restore-thornode.sh main: --force goes to the restore, THORNode and Midgard are started only with --then-start and only after the restore', () => {
  const run = (args) => bash(withRestore(`id() { echo 0; }; restore() { echo "restore force=$1"; }; compose() { echo "compose $*"; }; main ${args}; echo "rc=$?"`));
  const plain = run('');
  assert.equal(plain.stdout, 'restore force=0\nrc=0\n', plain.stderr);
  const forced = run('--force');
  assert.equal(forced.stdout, 'restore force=1\nrc=0\n');
  const started = run('--then-start --force');
  assert.equal(started.stdout, 'restore force=1\nredacted-box: starting THORNode and Midgard\ncompose up -d thornode midgard\nrc=0\n');
  // A restore that fails ends the run (errexit is on, as in the script) before anything is started.
  const failing = asRun(restore, `id() { echo 0; }; restore() { echo "restore"; return 1; }; compose() { echo "compose $*"; }; main --then-start; echo "reached"`);
  assert.notEqual(failing.status, 0);
  assert.equal(failing.stdout, 'restore\n');
});

test('the account and the group of the node are made the same way by the guide and the installer', () => {
  // docs/node-operator.md is this relayer's guide; docs/QUICKSTART.md is the Strict node's short path, whose box makes its own account.
  const guide = fs.readFileSync(path.join(repository, 'docs', 'node-operator.md'), 'utf8');
  const flags = 'useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin';
  assert(guide.includes(`${flags} redacted-node\n`));
  assert(read('install.sh').includes(`${flags} "\${NODE_USER}"`));
  assert(guide.includes('groupadd --system redacted-node-api\n'));
  assert(read('install.sh').includes('groupadd --system "${API_GROUP}"'));
  // The names are the unit files': the socket's owner and group, the service's user.
  const socket = fs.readFileSync(path.join(__dirname, 'redacted-node@.socket'), 'utf8');
  const service = fs.readFileSync(path.join(__dirname, 'redacted-node@.service'), 'utf8');
  assert(socket.includes('SocketUser=redacted-node\n') && socket.includes('SocketGroup=redacted-node-api\n') && service.includes('User=redacted-node\n'));
  assert(read('install.sh').includes('API_GROUP=redacted-node-api') && read('install.sh').includes('NODE_USER=redacted-node'));
});

test('check: a box whose data is on the disk is asked for the size of its disk, not the room left, so that a second run is not refused because the data is where it should be; one without data is asked for the room', () => scratch((directory) => {
  const home = path.join(directory, 'home');
  const data = path.join(directory, 'data');
  fs.mkdirSync(home);
  const run = (overrides, env = {}) => bash(withInstall(`${host(overrides)} check_host ${q(data)}; echo "rc=$? failures=$failures"`), { env: { BOX_HOME: home, ...env } });
  // Not set up: the room that is free counts (as the first run), and the size of the disk does not make up for it.
  assert.match(run({ disk: '500', size: '4000' }).stdout, /FAIL +500 GiB free where .* lives: at least 3072[\s\S]*rc=1/);
  assert.match(run({ disk: '3500', size: '4000' }).stdout, /ok +3500 GiB free where[\s\S]*rc=0/);
  // What a first run that stopped before any data came leaves (the settings, the directories made empty, a database that has just started
  // and the genesis file) is no data: the room is still what is asked, or a disk that cannot hold the box would pass on the second run.
  fs.writeFileSync(path.join(home, '.env'), 'BOX_DOMAIN=node.example.org\n');
  for (const name of ['thornode', 'snapshot', 'timescaledb', 'midgard-blockstore', 'caddy']) fs.mkdirSync(path.join(data, name), { recursive: true });
  fs.writeFileSync(path.join(data, 'midgard-blockstore', 'genesis.json'), '{}');
  assert.match(run({ disk: '500', size: '4000' }).stdout, /FAIL +500 GiB free where .* lives: at least 3072[\s\S]*rc=1/);
  // A snapshot on its way (the download directory holds a file): the data is on the disk, the size counts, the room left does not, and the text says so.
  fs.writeFileSync(path.join(data, 'snapshot', 'mainnet-pruned.tar.zst.aria2'), '');
  const again = run({ disk: '500', size: '4000' });
  assert.match(again.stdout, /ok +4000 GiB in all where .* lives \(the box's data is there already: the size counts, not the room left\)[\s\S]*rc=0 failures=0/);
  assert.match(run({ disk: '500', size: '1000' }).stdout, /FAIL +1000 GiB in all where .* lives: at least 3072[\s\S]*rc=1/);
  // The same when THORNode's data is there instead (the download is gone, and the settings were lost).
  fs.rmSync(path.join(data, 'snapshot', 'mainnet-pruned.tar.zst.aria2'));
  fs.rmSync(path.join(home, '.env'));
  assert.match(run({ disk: '10', size: '4000' }).stdout, /FAIL +10 GiB free where/);
  fs.mkdirSync(path.join(data, 'thornode', 'data'), { recursive: true });
  assert.match(run({ disk: '10', size: '4000' }).stdout, /ok +4000 GiB in all[\s\S]*rc=0/);
  // The minimum is the same number either way.
  assert.match(run({ disk: '10', size: '2000' }, { BOX_MIN_DISK_GIB: '2000' }).stdout, /ok +2000 GiB in all[\s\S]*rc=0/);
  // What the parsers read: the second column of `df -Pk`.
  const df = `Filesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/nvme0n1p2  4294967296 100000000 3758096384       3% /var/lib\n`;
  assert.equal(bash(withInstall('size_gib_from_df'), { input: df }).stdout.trim(), '4096');
  assert.equal(bash(withInstall('free_gib_from_df'), { input: df }).stdout.trim(), '3584');
}));

test('Caddy is started again when what it reads changed since it was last started, also after a run that failed in between', needsJq, () => scratch((directory) => {
  const log = path.join(directory, 'calls.log');
  const home = path.join(directory, 'home');
  const data = path.join(directory, 'data');
  const bin = fakeBin(directory, { genesis: JSON.stringify({ result: { genesis: { chain_id: 'thorchain-mainnet-v1' } } }) });
  const environment = { ...ANSWERS, BOX_HOME: home, BOX_DATA: data, FAKE_HTTP_CODE: '200' };
  const run = (env = {}, extra = '') => errexitRun(`${SYSTEM(log)}\n${extra}\ncmd_install; echo "rc=$?"`, { bin, env: { ...environment, ...env } });
  const recreated = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []).filter((call) => /--force-recreate caddy$/.test(call)).length;
  const stamp = () => fs.readFileSync(path.join(home, '.caddy-applied'), 'utf8');
  assert.match(run().stdout, /rc=0/);
  const first = stamp();
  assert.match(first, /^\d+ \d+\n$/, 'a checksum and a size of what Caddy was started with');
  assert.equal(recreated(), 0, 'a first start is no restart');
  fs.rmSync(log);
  assert.match(run().stdout, /rc=0/);
  assert.equal([recreated(), stamp()].join('|'), `0|${first}`, 'nothing changed, nothing restarted');
  // A run that changed the file and failed before Caddy was started again (here: the check of the Caddyfile fails): the stamp is the old one,
  // so the next run, which changes nothing itself, still starts Caddy again.
  fs.rmSync(log);
  const failed = run({ BOX_DOMAIN: 'other.example.org' }, 'compose() { note "docker compose $*"; case "$*" in *validate*) return 1 ;; esac; }');
  assert.doesNotMatch(failed.stdout, /rc=0/);
  assert.equal(stamp(), first, 'the failed run did not claim that Caddy has what it wrote');
  assert.match(fs.readFileSync(path.join(home, '.env'), 'utf8'), /^BOX_DOMAIN=other\.example\.org$/m);
  fs.rmSync(log);
  const mended = run({ BOX_DOMAIN: 'other.example.org' });
  assert.match(mended.stdout, /the Caddyfile or the settings changed: starting Caddy again/, mended.stderr);
  assert.equal(recreated(), 1);
  assert.notEqual(stamp(), first);
  // An edit of the kept Caddyfile in /opt/redacted-box is a change as well.
  fs.rmSync(log);
  fs.appendFileSync(path.join(home, 'Caddyfile'), '# an edit\n');
  assert.match(run({ BOX_DOMAIN: 'other.example.org' }).stdout, /rc=0/);
  assert.equal(recreated(), 1);
}));

test('Caddy is started again once when its container exists and no record says what it read (a first run that stopped after making it, or an older script); the record is for root alone', needsJq, () => scratch((directory) => {
  const log = path.join(directory, 'calls.log');
  const home = path.join(directory, 'home');
  const data = path.join(directory, 'data');
  const bin = fakeBin(directory, { genesis: JSON.stringify({ result: { genesis: { chain_id: 'thorchain-mainnet-v1' } } }) });
  const environment = { ...ANSWERS, BOX_HOME: home, BOX_DATA: data, FAKE_HTTP_CODE: '200' };
  // Every compose command is logged, and `ps` names a container of the service where there is one.
  const compose = (container) => `compose() { note "docker compose $*"; case "$*" in "ps --all --quiet caddy") ${container ? 'echo 0123abcd4567' : ':'} ;; esac; }`;
  const run = (container) => errexitRun(`${SYSTEM(log)}\n${compose(container)}\ncmd_install; echo "rc=$?"`, { bin, env: environment });
  const recreated = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []).filter((call) => /--force-recreate caddy$/.test(call)).length;
  const record = path.join(home, '.caddy-applied');
  // A first run that made Caddy's container and stopped before it wrote the record: the container read the files of that run, which an
  // operator may have changed since (a domain that was wrong, an edit of the Caddyfile), and Compose does not see a bind-mounted file change.
  const first = run(true);
  assert.match(first.stdout, /Caddy was started by an earlier run, which did not record what it read: starting Caddy again/, first.stderr + first.stdout);
  assert.match(first.stdout, /rc=0/);
  assert.equal(recreated(), 1);
  assert.match(fs.readFileSync(record, 'utf8'), /^\d+ \d+\n$/);
  assert.equal(mode(record), 0o600, 'a checksum of a file with the database password: root alone');
  // From then on the record says what Caddy was started with.
  fs.rmSync(log);
  assert.match(run(true).stdout, /rc=0/);
  assert.equal(recreated(), 0);
  // No container, no record: a first start, which reads the files as they are and is no restart.
  fs.rmSync(record);
  fs.rmSync(log);
  const fresh = run(false);
  assert.match(fresh.stdout, /rc=0/);
  assert.doesNotMatch(fresh.stdout, /starting Caddy again/);
  assert.equal(recreated(), 0);
  assert.equal(mode(record), 0o600);
}));

const lookback = () => Number(/lookbackBlocks: ([\d_]+)/.exec(fs.readFileSync(path.join(repository, 'src', 'v2', 'screening', 'fundingSources.ts'), 'utf8'))[1].replace(/_/g, ''));

test('status says whether THORNode\'s history covers the 30 days a direct deposit\'s source check reads back, and that number is the node\'s own', needsJq, () => scratch((directory) => {
  assert.equal(Number(/^LOOKBACK_BLOCKS=(\d+)$/m.exec(read('install.sh'))[1]), lookback(), 'the script and src/v2/screening/fundingSources.ts name the same number of blocks');
  assert.equal(lookback(), 432_000);
  const reaches = (earliest) => ({ status: JSON.stringify({ result: { sync_info: { latest_block_height: '29508100', catching_up: false, earliest_block_height: String(earliest) } } }),
    health: JSON.stringify({ inSync: true, scannerHeight: '29508099', lastThorNode: { height: '29508100' } }), contract: JSON.stringify({ contract_info: { created: { block_height: '29498000' } } }) });
  // The window starts at 29508100 - 432000 + 1 = 29076101.
  const covered = status(path.join(directory, 'covered'), reaches(29_076_101));
  assert.match(covered, /A direct deposit's source check reads back 30 days \(432000 blocks\), from block 29076101: THORNode's history, from block 29076101, covers it/);
  const archive = status(path.join(directory, 'archive'), reaches(17_562_001));
  assert.match(archive, /from block 29076101: THORNode's history, from block 17562001, covers it/);
  const short = status(path.join(directory, 'short'), reaches(29_076_102));
  assert.match(short, /from block 29076101: THORNode's history starts at block 29076102, after it,\n  so part of that window is not in this index \(on your own index the node does not check; README\.md, "Snapshots"\)\./);
  // Without the proxy the window is still said; without THORNode nothing about it is.
  const noProxy = status(path.join(directory, 'noproxy'), reaches(29_076_101), { proxy: '' });
  assert.match(noProxy, /from block 29076101: THORNode's history, from block 29076101, covers it[\s\S]*needs the K proxy address/);
  const quiet = status(path.join(directory, 'quiet'), { status: '', health: '', contract: '' });
  assert.doesNotMatch(quiet, /source check reads back/);
}));

// --- the words ---------------------------------------------------------------------------------------------------------------------------------

test('the README names every setting the box reads, every image it pins, and says in its first lines that it has not run on a server', () => {
  const readme = read('README.md');
  const names = new Set();
  for (const text of [read('install.sh'), read('restore-thornode.sh'), read('docker-compose.yml'), read('.env.example'), read('Caddyfile')]) {
    for (const match of text.matchAll(/\bBOX_[A-Z0-9_]+/g)) names.add(match[0]);
  }
  for (const name of [...names].sort()) assert(readme.includes(`\`${name}\``) || readme.includes(name), `the README does not name ${name}`);
  for (const [, image, tag] of read('docker-compose.yml').matchAll(/image: ([a-z0-9./_-]+):([A-Za-z0-9._-]+)@sha256:/g)) {
    assert(readme.includes(`${image}:${tag}`) || readme.includes(`\`${image}:${tag}\``), `the README does not name ${image}:${tag}`);
  }
  assert.match(readme.split('\n').slice(0, 12).join('\n'), /never run on a real server/);
  assert(readme.indexOf('Where this stands') < readme.indexOf('What the server needs'));
  // The product's voice: no dashes for pauses, no product version, no bold run-in labels.
  assert(!/[–—]/.test(readme), 'no en or em dash');
  assert(!/\bv2\b/i.test(readme.replace(/docker-compose-v2/g, '')), 'no product version (Ubuntu\'s package of Docker Compose is named v2, and that is its own)');
  assert(!/\*\*[^*]+\*\*/.test(readme), 'no bold run-in labels');
  // The figures it quotes are the scripts': minimums, the snapshot's start height, the headroom.
  assert.equal(/MIN_CPUS="\$\{BOX_MIN_CPUS:-(\d+)\}"/.exec(read('install.sh'))[1], '8');
  assert.equal(/MIN_RAM_GIB="\$\{BOX_MIN_RAM_GIB:-(\d+)\}"/.exec(read('install.sh'))[1], '16');
  assert.equal(/MIN_DISK_GIB="\$\{BOX_MIN_DISK_GIB:-(\d+)\}"/.exec(read('install.sh'))[1], '3072');
  assert.match(readme, /`BOX_MIN_CPUS`, `BOX_MIN_RAM_GIB`, `BOX_MIN_DISK_GIB` \| 8, 16, 3072 \|/);
  assert.match(readme, /`BOX_SNAPSHOT_HEADROOM_GIB` \| 400 \|/);
  assert.match(read('restore-thornode.sh'), /BOX_SNAPSHOT_HEADROOM_GIB:-400/);
});
