import assert = require('node:assert/strict')
import test = require('node:test')

import { runLoadScenario } from './loadHarness'

// Compressed chain time (one 6 s block = 60 ms). Assertions are structural so
// a slow CI host cannot turn them into timing flakes.
const fast = { scale: 100, clientTimeoutMs: 3_600_000 }

test('mocked chain lands a burst without double spends', async () => {
  const report = await runLoadScenario({ ...fast, requests: 8 })
  assert.deepEqual(report.outcomes, { 200: 8 })
  assert.equal(report.landed, 8)
  assert.equal(report.duplicateSpends, 0)
  assert.equal(report.maxTxsPerBlock, 1, 'one signer lands at most one transaction per block')
})

test('the retained root window caps a bundle burst until stale proofs are re-proved', async () => {
  const report = await runLoadScenario({ ...fast, requests: 8, bundles: true, rootHistory: 8 })
  assert(report.staleRootResponses >= 1, 'bundles beyond the root window see STALE_ROOT')
  assert.equal(report.landed, 8, 'a re-proved request lands')
  assert.equal(report.duplicateSpends, 0)
})

test('several signers land several transactions per block for clients that choose a signer', async () => {
  const report = await runLoadScenario({ ...fast, requests: 8, signers: 2, client: 'retrying' })
  assert.equal(report.landed, 8)
  assert.equal(report.duplicateSpends, 0)
  assert(report.maxTxsPerBlock >= 2, `max ${report.maxTxsPerBlock} per block`)
  const legacy = await runLoadScenario({ ...fast, requests: 4, signers: 2 })
  assert.equal(legacy.maxTxsPerBlock, 1, 'old clients only know the primary signer')
})
