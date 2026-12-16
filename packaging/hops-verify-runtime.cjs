const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
// The Redacted node release's runtime check (hops-install-linux.sh runs it once installed): the manifest, the pinned Node.js,
// every module of the service loads (nothing starts, no chain is asked, no key is read), and SLH-DSA-SHA2-128s and -192s
// sign and verify on this machine with the release's own code (key generation from fixed test seeds: never a node key).
const manifest = require('./hops-release.cjs').verifyHopsRelease(__dirname);
assert.equal(process.version, 'v22.23.3');
const source = path.join(__dirname, 'source');
const sourceRequire = createRequire(path.join(source, 'package.json'));
process.env.TS_NODE_PROJECT = path.join(source, 'tsconfig.json');
process.env.TS_NODE_TRANSPILE_ONLY = 'true';
sourceRequire('ts-node/register');
for (const file of ['src/hops/config.ts', 'src/hops/node/service.ts', 'src/hops/node/chain.ts', 'src/hops/node/submitter.ts', 'src/hops/node/health.ts',
  'src/hops/signer/signerClient.ts', 'src/hops/cli.ts']) {
  sourceRequire(path.join(source, file));
}
const slh = sourceRequire(path.join(source, 'src/hops/primitives/slhdsa.ts'));
for (const [params, n] of [[slh.SLH_DSA_SHA2_128S, 16], [slh.SLH_DSA_SHA2_192S, 24]]) {
  const keypair = slh.slhKeygenFromSeeds(params, new Uint8Array(3 * n).fill(7));
  const digest = new Uint8Array(32).fill(9);
  const signature = slh.signHedged(keypair, digest);
  assert(slh.slhVerify(params, digest, signature, keypair.publicKey), 'SLH-DSA verifies its own signature');
  digest[0] ^= 1;
  assert(!slh.slhVerify(params, digest, signature, keypair.publicKey), 'SLH-DSA refuses another digest');
}
assert(!Object.keys(require.cache).some((file) => /[\\/](@prisma|\.prisma)[\\/]/.test(file)), 'the Redacted node loads no database client');
console.log(`Redacted node release ${manifest.sourceCommit} verified: dependencies load, SLH-DSA signs and verifies, no database required`);
