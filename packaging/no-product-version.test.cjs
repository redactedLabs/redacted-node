const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// The node software carries no product version in anything an operator or an integrator reads: its settings, its
// units and paths, what it logs and answers, the guide. docs/RENAMES.md names the old names by design and is left out.
// Not covered here, on purpose (docs/RENAMES.md, "Kept as it was"): the src/v2/ folder and the TypeScript names in it,
// the wire `version` field, Midgard's own paths, the database cache, the contract's own names, the digest form numbers.
const repository = path.resolve(__dirname, '..');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repository, encoding: 'utf8' }).split('\0').filter(Boolean);
const OUT_OF_SCOPE = [
  'package-lock.json', 'docs/RENAMES.md', 'packaging/no-product-version.test.cjs',
  'src/v2/fixtures/', 'src/v2/screening/ozone-client/', 'prisma/migrations/',
];
const files = tracked.filter((file) => !OUT_OF_SCOPE.some((prefix) => file.startsWith(prefix)) && /\.(ts|cjs|mjs|json|md|sh|service|socket|conf|yml|prisma)$|^\.env\.example$|^packaging\/redacted-node$/.test(file));
const text = (file) => fs.readFileSync(path.join(repository, file), 'utf8');
const isTest = (file) => /\.test\.(ts|cjs)$/.test(file);
const isDoc = (file) => file === 'README.md' || file.startsWith('docs/');

// Each pattern, and the files it applies to. A line matches when the pattern does.
const rules = [
  ['a setting named V2_X (it is REDACTED_X)', /(?<![A-Za-z0-9_])V2_[A-Z0-9_]/, () => true],
  ['a setting named X_V2 (RPC_V2, CHAIN_ID_V2, PROXY_V2 are REDACTED_RPC, REDACTED_CHAIN_ID, REDACTED_PROXY)', /(?<![a-z])[A-Z][A-Z0-9_]*_V2(?![A-Za-z0-9])/, () => true],
  ['a unit, path, user or group named redacted-v2 (it is redacted-node)', /redacted[-_]v2/i, () => true],
  ['a message that starts with V2 (V2 relayer node: ..., Redacted V2 ...)', /(?<![A-Za-z0-9_])V2 [a-z]|Redacted V2 /, () => true],
  ['a route of the node with the /v2 prefix in the documentation (the docs name only the new paths)',
    /(?<![A-Za-z0-9_.])\/v2\/(relay-bundle|relayer|relay|own-funds-quote|own-funds-attestation|deposit-attestation|shieldable|deployment|nullifiers|notes|tree|node)(?![A-Za-z0-9_-])/,
    isDoc],
  ['the old file and script names', /\.env\.v2\.example|v2-operations|test:v2|load:v2|start-indexer:v2/, () => true],
];

test('no operator-facing name carries the product version any more', () => {
  const found = [];
  for (const file of files) {
    text(file).split('\n').forEach((line, index) => {
      for (const [what, pattern, applies] of rules) {
        if (applies(file) && pattern.test(line)) found.push(`${file}:${index + 1}: ${what}: ${line.trim().slice(0, 120)}`);
      }
    });
  }
  assert.deepEqual(found, []);
});

test('the guards above are live: each rule matches the name it is about', () => {
  const samples = [
    ['V2_NODE_MODE', 0], ['RPC_V2', 1], ['CHAIN_ID_V2=1', 1], ['/etc/redacted-v2/relayer.key', 2], ['redacted_v2', 2],
    ['V2 relayer node: ready', 3], ['Redacted V2 contract', 3], ['GET /v2/node', 4], ['POST /v2/relay-bundle', 4],
    ['cp .env.v2.example .env', 5], ['npm run test:v2', 5],
  ];
  for (const [line, index] of samples) assert(rules[index][1].test(line), `${index}: ${line}`);
  // What stays is not caught: source paths, Midgard's API, the contract's names, identifiers, other words.
  for (const line of ['src/v2/node/cli.ts', "'./v2/relayer'", '/v2/health', '/v2/actions?address=x', 'redacted_proxy_v2::msg::QueryMsg',
    'contracts/proxy-v2/src/own_funds.rs', 'createCosmjsV2Relayer', 'V2RelayPolicy', 'v22.23.3', 'v20.15.1', 'addr1qx2fxv2umyhttk']) {
    for (const [, pattern] of rules) assert(!pattern.test(line), line);
  }
});
