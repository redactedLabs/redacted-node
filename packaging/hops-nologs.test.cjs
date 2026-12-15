const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Privacy rule N1 of the HOPS Strict node (bunker/12-strict-spec.md §8.4): no access logs, no stored request bodies.
// The configuration that ships is checked here; the node's own silence is tested in src/hops/integration/relay.test.ts.
const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const sourceDir = process.env.REDACTED_TEST_SOURCE_DIR || path.join(__dirname, '..');

const locations = (conf) => [...conf.matchAll(/location\s+[^{]+\{([^}]*)\}/g)].map((match) => match[1]);

test('nginx: every location of the node, the Strict one and the box\'s include for an existing nginx included, logs no access and no error line', () => {
  for (const name of ['nginx-private-api.conf', 'nginx-hops-api.conf', 'strict-box/nginx-hops.conf']) {
    const conf = read(name);
    assert.doesNotMatch(conf, /log_format/, name);
    for (const body of locations(conf).filter((location) => /proxy_pass/.test(location))) {
      assert.match(body, /^\s*access_log off;$/m, name);
      assert.match(body, /^\s*error_log \/dev\/null crit;$/m, name);
    }
  }
});

test('nginx: the Strict API takes one transaction or one second proof per request, on the node\'s own socket, under /private-api/hops/v1/', () => {
  const conf = read('nginx-hops-api.conf');
  assert.match(conf, /location \^~ \/private-api\/hops\/v1\/ \{/);
  assert.deepEqual([...conf.matchAll(/proxy_pass\s+([^;]+);/g)].map((match) => match[1]), ['http://unix:/run/redacted-node/api.sock:/hops/v1/']);
  assert.equal(Number(/client_max_body_size (\d+)k;/.exec(conf)[1]), 1100);
  assert(!/127\.0\.0\.1|localhost/.test(conf), 'no TCP upstream');
  // The node decides caching per route (feeds are cacheable): nginx adds no Cache-Control of its own here.
  assert.doesNotMatch(conf.replace(/^#.*$/gm, ''), /Cache-Control/);
});

test('Caddy: the box\'s Strict route has the same path, limit and socket, and no log of its own', () => {
  const caddy = read('hops.caddy');
  const nginx = read('nginx-hops-api.conf');
  assert(caddy.includes('handle_path /private-api/hops/v1/*') && caddy.includes('rewrite * /hops/v1{path}'));
  assert.equal(Number(/max_size (\d+)KiB/.exec(caddy)[1]), Number(/client_max_body_size (\d+)k;/.exec(nginx)[1]));
  assert(caddy.includes('reverse_proxy unix//run/redacted-node/api.sock'));
  assert.doesNotMatch(caddy.replace(/^#.*$/gm, ''), /\blog\b/);
  assert.match(read('box/Caddyfile'), /log \{\s+exclude http\.log\.error\s+\}/);
});

test('the Strict node mounts no request logger and stores no request body but a held message: the message, mode 0600, nothing about the client', () => {
  const main = fs.readFileSync(path.join(sourceDir, 'src/hops/main.ts'), 'utf8');
  const router = fs.readFileSync(path.join(sourceDir, 'src/hops/api/router.ts'), 'utf8');
  for (const source of [main, router]) {
    assert.doesNotMatch(source, /require\(['"]morgan['"]\)|from ['"]morgan['"]|express-winston|pino-http/);
    assert.doesNotMatch(source, /console\.(log|info|warn|error)\([^)]*req\b/);
  }
  // Errata E-75 (9): a held relay is on disk until it is public or its window closed: one file each, 0600, and of a request only the message.
  const holds = fs.readFileSync(path.join(sourceDir, 'src/hops/node/holds.ts'), 'utf8');
  assert.match(holds, /openSync\(temporary, 'w', 0o600\)/);
  assert.match(holds, /JSON\.stringify\(\{ v: FILE_VERSION, scope: persist\.scope, submit_before: window\.high, payload: persist\.encode\(payload\) \}\)/);
  assert.doesNotMatch(holds, /appendFile|createWriteStream/);
  const relay = fs.readFileSync(path.join(sourceDir, 'src/hops/node/relay.ts'), 'utf8');
  const encoded = relay.slice(relay.indexOf('export const encodeHeldPayload'), relay.indexOf('/** The stored form back'));
  assert.deepEqual([...encoded.matchAll(/\b(msg|proof|funds|client|address|ip)\b:/g)].map((match) => match[1]).filter((field, index, all) => all.indexOf(field) === index), ['msg', 'proof', 'funds']);
  // The texts say so too: the router's header, the guide's privacy line and its table of what the state directory holds.
  assert.doesNotMatch(router.slice(0, router.indexOf('export const HOPS_ROLES')), /no request\s+(\*\s+)?body is stored/);
  const guide = fs.readFileSync(path.join(sourceDir, 'docs/OPERATOR-GUIDE-STRICT.md'), 'utf8');
  assert.doesNotMatch(guide, /no request body stored,/);
  assert.match(guide, /`\/var\/lib\/redacted-node\/hops` \| The node's state: [^\n]*held messages \(`holds\/`/);
});

test('the operator guide advises full-disk encryption and says what a stolen disk reveals (errata E-75, review node-9)', () => {
  const guide = fs.readFileSync(path.join(sourceDir, 'docs/OPERATOR-GUIDE-STRICT.md'), 'utf8');
  assert.match(guide, /\*\*Encrypt the disk\.\*\*/);
  assert.match(guide, /LUKS/);
  const advice = guide.slice(guide.indexOf('**Encrypt the disk.**'), guide.indexOf('\n\n', guide.indexOf('**Encrypt the disk.**')));
  for (const fact of [/held message/, /arrival/, /submit_before/, /no address/i]) assert.match(advice, fact);
});
