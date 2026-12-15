import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { deploymentId } from '../primitives/hash'
import { OWN_LEAF_SAMPLE_SLOTS_USED, ownLeafSample } from '../protocol/attestation'
import { Deployment } from '../protocol/deployment'
import { address } from '../testing/harness'
import { RELEASE_C_PROXY } from '../testing/releaseC'
import { createHopsChainReader, OWN_LEAF_FORM_RECHECK_MS, OWN_LEAF_PROBE_EXPIRY } from './chain'
import { OwnLeafEncodingError, ownLeafFormOf } from './ownLeafForm'

// Errata E-108 (FU-REVIEW1-FIX node): the chain reader's probe of the own-funds leaf the proxy checks, and the node's comparison of the
// proxy's digest with its own encoding (ownLeafForm.ts). Release B (the live proxy, code 203) refuses the sample with `slots_used`; the
// node then asks release B's form, and a form counts only where the proxy's digest of it is this node's, whatever the refusal's wording.

const PROXY = address(203, 32)
const deployment: Deployment = { deploymentId: deploymentId('thorchain-1', PROXY), chainId: 'thorchain-1', proxy: PROXY }
const E108_DIGEST = toHex(ownLeafSample(deployment, PROXY, OWN_LEAF_PROBE_EXPIRY, OWN_LEAF_SAMPLE_SLOTS_USED))
const RELEASE_B_DIGEST = toHex(ownLeafSample(deployment, PROXY, OWN_LEAF_PROBE_EXPIRY, null))
const parsing = (text: string) => new Error(`Query failed with (18): Error parsing into type hops_proxy::msg::QueryMsg: ${text}: query wasm contract failed`)
const RELEASE_B_REFUSAL = 'unknown field `slots_used`, expected one of `node`, `account`, `account_nonce`, `slots`, `expiry_height`'

/** A reader over a proxy that answers the probe's two forms with `withSlots` and `without` (a digest, or an error to throw). */
const readerOf = (withSlots: string | Error, without: string | Error) => {
  const asked: Array<'slots_used' | 'nonce'> = []
  const chain = createHopsChainReader({
    proxy: PROXY,
    query: async (_contract, message) => {
      const body = (message as { own_funds_leaf_digest?: Record<string, unknown> }).own_funds_leaf_digest
      if (!body) throw new Error('only the probe is asked here')
      const form = 'slots_used' in body ? 'slots_used' : 'nonce'
      asked.push(form)
      const answer = form === 'slots_used' ? withSlots : without
      if (answer instanceof Error) throw answer
      return { digest: answer }
    },
    height: async () => 100,
    balancesAt: async () => new Map(),
    queryAt: async () => { throw new Error('not here') },
  })
  let code: { codeId: number; checksum: string } | undefined = { codeId: 203, checksum: '55e0f604'.padEnd(64, '0') }
  const monitor = { snapshot: () => (code ? { proxyCode: code } : undefined) as never }
  return { chain, asked, form: () => ownLeafFormOf({ chain, deployment, monitor }), setCode: (next: typeof code) => { code = next } }
}

test('E-108 probe: release C\'s proxy checks the leaf with slots_used, release B\'s the nonce only; the digests are compared with this node\'s', async () => {
  const releaseC = readerOf(E108_DIGEST, parsing('missing field `slots_used`'))
  assert.equal(await releaseC.form(), 'slots_used')
  assert.deepEqual(releaseC.asked, ['slots_used'])
  // Release B as stored: slots_used refused as an unknown field, its own form answered.
  const releaseB = readerOf(parsing(RELEASE_B_REFUSAL), RELEASE_B_DIGEST)
  assert.equal(await releaseB.form(), 'nonce')
  assert.deepEqual(releaseB.asked, ['slots_used', 'nonce'])
  // Before the hardening only that exact wording led to release B's form; any other refusal of the fields is asked it too (its digest decides).
  for (const text of ['invalid length 6, expected struct variant QueryMsg::OwnFundsLeafDigest with 5 elements', 'unknown field slots_used']) {
    const worded = readerOf(parsing(text), RELEASE_B_DIGEST)
    assert.equal(await worded.form(), 'nonce', text)
  }
  // A proxy without the query: release B's form, nothing to compare.
  assert.equal(await readerOf(parsing('unknown variant `own_funds_leaf_digest`, expected one of `config`'), parsing('unknown variant `own_funds_leaf_digest`')).form(), 'nonce')
})

test('E-108 probe: a digest that is not this node\'s refuses (OwnLeafEncodingError), in either form; a proxy that refuses both forms, or no answer, is no verdict', async () => {
  await assert.rejects(readerOf('ab'.repeat(32), RELEASE_B_DIGEST).form(), (error: unknown) => error instanceof OwnLeafEncodingError && error.form === 'slots_used')
  await assert.rejects(readerOf(parsing(RELEASE_B_REFUSAL), 'cd'.repeat(32)).form(), (error: unknown) => error instanceof OwnLeafEncodingError && error.form === 'nonce')
  // Release B's digest answered to the form with slots_used (a proxy that ignores the field): not this node's E-108 leaf, refused.
  await assert.rejects(readerOf(RELEASE_B_DIGEST, RELEASE_B_DIGEST).form(), OwnLeafEncodingError)
  // Both forms refused: thrown as it is (the callers answer 503 chain_unavailable), never taken as release B's.
  const both = readerOf(parsing('missing field `slots_used`'), parsing('missing field `slots_used`'))
  await assert.rejects(both.form(), (error: unknown) => !(error instanceof OwnLeafEncodingError) && /missing field/.test(String(error)))
  // No answer: thrown, release B's form not asked.
  const away = readerOf(new Error('fetch failed'), RELEASE_B_DIGEST)
  await assert.rejects(away.form(), /fetch failed/)
  assert.deepEqual(away.asked, ['slots_used'])
  // A malformed digest is no answer.
  await assert.rejects(readerOf('not hex', RELEASE_B_DIGEST).form(), (error: unknown) => !(error instanceof OwnLeafEncodingError))
})

test('E-108 probe: an answer stands while the proxy\'s code is the same and is read again when it changes (a migration, no restart); without a code, for 10 minutes', async () => {
  const reader = readerOf(parsing(RELEASE_B_REFUSAL), RELEASE_B_DIGEST)
  assert.equal(await reader.form(), 'nonce')
  assert.equal(await reader.form(), 'nonce')
  assert.equal(reader.asked.length, 2, 'asked once (two forms)')
  // The proxy migrates: another code, read again.
  reader.setCode({ codeId: 205, checksum: RELEASE_C_PROXY })
  await reader.form()
  assert.equal(reader.asked.length, 4)
  // No code known: the answer stands OWN_LEAF_FORM_RECHECK_MS.
  reader.setCode(undefined)
  const now = Date.now
  try {
    let clock = now()
    Date.now = () => clock
    await reader.form()
    const asked = reader.asked.length
    await reader.form()
    assert.equal(reader.asked.length, asked)
    clock += OWN_LEAF_FORM_RECHECK_MS + 1
    await reader.form()
    assert.equal(reader.asked.length, asked + 2)
  } finally {
    Date.now = now
  }
})
