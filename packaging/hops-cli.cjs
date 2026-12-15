const path = require('node:path');
const { createRequire } = require('node:module');
// The Strict node's operator tool (src/hops/cli.ts: keygen, pubkey, address, register, mimir-vote, update-attest, update-node,
// unbond, claim, set-payout, claim-rewards, payout, link) from this release's own verified source, with the release's Node.js and ts-node. As root, only from a release no other account can
// change (the hops-cli launcher checks it before its node runs, and this checks it again).
const release = require('./hops-release.cjs');
release.verifyHopsRelease(__dirname);
if (typeof process.getuid === 'function' && process.getuid() === 0) release.assertRootOwnedRelease(__dirname);
const source = path.join(__dirname, 'source');
const sourceRequire = createRequire(path.join(source, 'package.json'));
process.env.TS_NODE_PROJECT = path.join(source, 'tsconfig.json');
process.env.TS_NODE_TRANSPILE_ONLY = 'true';
sourceRequire('ts-node/register');
const { run } = sourceRequire(path.join(source, 'src/hops/cli.ts'));
const fail = (error) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'error'}\n`);
  process.exitCode = 1;
};
try {
  // `link`, `payout` and `claim-rewards --rpc` answer with a promise (they read, and `link` sends, through a THORNode's RPC); every other command returns at once
  Promise.resolve(run(process.argv.slice(2))).catch(fail);
} catch (error) {
  fail(error);
}
