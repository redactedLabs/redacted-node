// Copies Ozone's node client (ozone-next packages/ozone-client/src) into
// src/v2/screening/ozone-client for ts-node's CommonJS loader: the only change
// is dropping the `.js` suffix of relative imports. Each file records the
// SHA-256 of the upstream file it came from, so a vendored copy can be checked
// against Ozone's repository.
//
//   node scripts/vendor-ozone-client.mjs /path/to/ozone-next/packages/ozone-client/src
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = process.argv[2];
if (!source || process.argv.length !== 3) throw new Error('Usage: node scripts/vendor-ozone-client.mjs OZONE_CLIENT_SRC_DIR');
const target = new URL('../src/v2/screening/ozone-client/', import.meta.url).pathname;
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
const files = readdirSync(source).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts')).sort();
for (const name of files) {
  const original = readFileSync(join(source, name), 'utf8');
  const digest = createHash('sha256').update(original).digest('hex');
  const rewritten = original.replace(/((?:from|import)\s*\(?\s*')(\.{1,2}\/[^']+?)\.js(')/g, '$1$2$3');
  writeFileSync(join(target, name),
    `// Vendored from ozone-next packages/ozone-client/src/${name} (upstream SHA-256 ${digest}).\n` +
    '// Regenerate with scripts/vendor-ozone-client.mjs; do not edit here.\n' + rewritten);
  console.log(`${name} ${digest}`);
}
