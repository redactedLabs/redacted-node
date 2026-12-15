const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const template = require('./runtime.json');
const { checkRuntime, inheritedSocket, SAFE_REASON, SOCKET_PATH } = require('./bootstrap.cjs');
const { runtimeFiles } = require('./release.cjs');

const read = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8');
const filled = () => {
  const runtime = structuredClone(template);
  const signer = (fill) => `thor1${fill.repeat(38)}`;
  runtime.expectedRelayerAddress = signer('q');
  runtime.expectedAdditionalRelayerAddresses = [signer('p'), signer('z'), signer('r')];
  runtime.env.REDACTED_NODE_OPERATOR = signer('y');
  runtime.env.REDACTED_PROXY = `thor1${'q'.repeat(58)}`;
  runtime.env.REDACTED_EXPECTED_PROXY_ADMIN = `thor1${'x'.repeat(58)}`;
  runtime.env.REDACTED_SCREENING_SNAPSHOT_SIGNERS = `ed25519:${Buffer.alloc(32, 7).toString('base64')}`;
  runtime.env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS = `ed25519:${Buffer.alloc(32, 8).toString('base64')}`;
  // The operator's own tracing RPC and Midgard (audit).
  runtime.env.REDACTED_SCREENING_TX_SEARCH_RPC = 'https://rpc.node.example';
  runtime.env.REDACTED_SCREENING_MIDGARD_URL = 'https://midgard.node.example';
  runtime.env.REDACTED_SCREENING_OPERATOR_HOSTS = 'rpc.node.example,midgard.node.example';
  return runtime;
};

test('the upstream is a Unix socket held by systemd for nginx\'s group, never a loopback TCP port', () => {
  assert.equal(SOCKET_PATH, '/run/redacted-node/api.sock');
  const socket = read('redacted-node@.socket');
  const setting = (name) => [...socket.matchAll(new RegExp(`^${name}=(.*)$`, 'gm'))].map((match) => match[1]);
  assert.deepEqual(setting('ListenStream'), [SOCKET_PATH], 'one listener, a file system socket');
  assert.deepEqual(setting('SocketUser'), ['redacted-node']);
  assert.deepEqual(setting('SocketGroup'), ['redacted-node-api']);
  assert.deepEqual(setting('SocketMode'), ['0660'], 'only the service user and nginx\'s group can connect');
  assert.deepEqual(setting('Accept'), ['no']);
  assert(!/^Listen(Stream|Datagram|SequentialPacket)=.*\d+$/m.test(socket), 'no TCP or UDP listener');
  const unit = read('redacted-node@.service');
  assert.match(unit, /^Requires=redacted-node@%i\.socket$/m);
  assert.match(unit, /^After=.*\bredacted-node@%i\.socket\b/m);
  const nginx = read('nginx-private-api.conf');
  assert.deepEqual([...nginx.matchAll(/proxy_pass\s+([^;]+);/g)].map((match) => match[1]), [`http://unix:${SOCKET_PATH}:/`]);
  assert(!/127\.0\.0\.1|localhost|:18082/.test(nginx), 'no TCP upstream is left');
  assert.equal(template.socket, SOCKET_PATH);
  assert(!('host' in template) && !('PORT' in template.env));
  assert(runtimeFiles.includes('redacted-node@.socket'), 'every release ships the socket unit');
});

test('runtime.json may name neither a TCP host nor a port, and must name the socket', () => {
  assert.equal(checkRuntime(filled()).socket, SOCKET_PATH);
  for (const [label, mutate] of [
    ['a port', (runtime) => { runtime.env.PORT = '18082'; }],
    ['a listen host', (runtime) => { runtime.env.LISTEN_HOST = '0.0.0.0'; }],
    ['a loopback host', (runtime) => { runtime.host = '127.0.0.1'; }],
    ['no socket', (runtime) => { delete runtime.socket; }],
    ['another socket', (runtime) => { runtime.socket = '/tmp/api.sock'; }],
  ]) {
    const runtime = filled();
    mutate(runtime);
    assert.throws(() => checkRuntime(runtime), (error) => SAFE_REASON.test(error.message) && /^Systemd socket: /.test(error.message), label);
  }
});

test('the bootstrap takes exactly one listening socket from systemd, for its own process', () => {
  const socketStat = () => ({ isSocket: () => true });
  assert.equal(inheritedSocket({ LISTEN_PID: '42', LISTEN_FDS: '1' }, 42, socketStat), 3);
  for (const env of [{}, { LISTEN_FDS: '1' }, { LISTEN_PID: '41', LISTEN_FDS: '1' }, { LISTEN_PID: '42', LISTEN_FDS: '2' }]) {
    assert.throws(() => inheritedSocket(env, 42, socketStat), /^AssertionError|Systemd socket: no listening socket/, JSON.stringify(env));
  }
  assert.throws(() => inheritedSocket({ LISTEN_PID: '42', LISTEN_FDS: '1' }, 42, () => ({ isSocket: () => false })), /not a socket/);
});

test('a service asking for a TCP port is served on the inherited socket only (a squatted port gets nothing)', async (context) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redacted-socket-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Plays systemd: a listening Unix socket passed to the service as descriptor 3. Bound under a
  // temporary name and moved, so closing this process's copy does not remove the live path.
  const bound = path.join(dir, 'bound.sock');
  const live = path.join(dir, 'api.sock');
  const holder = net.createServer();
  holder.listen(bound);
  await once(holder, 'listening');
  fs.renameSync(bound, live);
  const service = `
    const http = require('node:http');
    const { inheritedSocket, serveOnlyOn } = require(${JSON.stringify(path.join(__dirname, 'bootstrap.cjs'))});
    const fd = inheritedSocket({ LISTEN_PID: String(process.pid), LISTEN_FDS: '1' }, process.pid);
    serveOnlyOn(http.Server, fd);
    const server = http.createServer((request, response) => response.end('node'));
    server.listen(18082, () => {
      let again = 'accepted';
      try { http.createServer().listen(18083); } catch (error) { again = error.message; }
      process.stdout.write(JSON.stringify({ address: server.address(), again }) + '\\n');
    });`;
  // The descriptor itself, as systemd passes it (sd_listen_fds: descriptor 3).
  const child = spawn(process.execPath, ['-e', service], { stdio: ['ignore', 'pipe', 'inherit', holder._handle.fd] });
  const stop = setTimeout(() => child.kill(), 20_000);
  context.after(() => { clearTimeout(stop); child.kill(); });
  holder.close();
  const [line] = await once(child.stdout, 'data');
  const reported = JSON.parse(String(line));
  assert(reported.address === null || typeof reported.address === 'string', 'not a TCP address');
  assert.match(reported.again, /Systemd socket: the service listens once/);
  const body = await new Promise((resolve, reject) => {
    http.get({ socketPath: live, path: '/node' }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve(text));
    }).on('error', reject);
  });
  assert.equal(body, 'node');
});
