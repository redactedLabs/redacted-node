const path = require('node:path');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
require('./release.cjs').verifyRelease(__dirname);
assert.equal(process.version, 'v22.23.3');
const source = path.join(__dirname, 'source');
const sourceRequire = createRequire(path.join(source, 'package.json'));
process.env.TS_NODE_PROJECT = path.join(source, 'tsconfig.json');
sourceRequire('ts-node/register');
// Loading these modules does not start a server, query a chain or load a key.
for (const file of [
  'security', 'v2/api', 'v2/routes', 'v2/proxyMode', 'v2/chain', 'v2/types', 'v2/relayApi', 'v2/relayPolicy', 'v2/relayer', 'v2/metrics', 'v2/feePolicy',
  'v2/nodeApi', 'v2/nodeConfig', 'v2/nodeService', 'v2/node/attestation', 'v2/node/chain', 'v2/node/contract', 'v2/node/state',
  'v2/node/heartbeat', 'v2/node/admission', 'v2/node/churn', 'v2/node/rejectVotes', 'v2/node/cli', 'v2/screening/screener', 'v2/screening/relayScreening', 'v2/screening/holdBack',
  'v2/screening/ownFunds', 'v2/node/knownRoot',
]) {
  sourceRequire(path.join(source, `src/${file}.ts`));
}
// The attestation encoders reproduce the contract's published vectors (deposits, and own-funds returns: the v3 digest
// of D12c and none of its negative vectors).
const attestation = sourceRequire(path.join(source, 'src/v2/node/attestation.ts'));
attestation.assertPublishedAttestationVector();
attestation.assertPublishedOwnFundsVectors();
assert(!Object.keys(require.cache).some((file) => /[\\/](@prisma|\.prisma)[\\/]/.test(file)), 'REST runtime unexpectedly loaded Prisma');
console.log('Node dependencies and release checksums verified; attestation vectors reproduced; no database required');
