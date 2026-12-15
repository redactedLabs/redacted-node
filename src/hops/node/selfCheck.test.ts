import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { address, startMock } from '../testing/harness'
import { checkDeployment, checkLeafEncodings, SelfCheckError } from './selfCheck'

test('start-up checks: the deployment id is this chain\'s and proxy\'s; the attestation leaf encodings equal the proxy\'s, or the node refuses to start', async () => {
  const proxy = startMock()
  const deployment = await checkDeployment(proxy.chain, 'hops-localnet-1', proxy.proxy)
  assert.equal(toHex(deployment.deploymentId), toHex(proxy.deployment.deploymentId))
  await assert.rejects(checkDeployment(proxy.chain, 'hops-localnet-1', address(9, 32)), SelfCheckError)
  // Release B: the own-funds leaf binds the nonce only (the proxy refuses slots_used as an unknown field, then answers release B's form).
  assert.deepEqual(await checkLeafEncodings(proxy.chain, deployment, address(1)), { status: 'ok', ownLeaf: 'nonce' })
  proxy.setTamperLeafDigests(true)
  await assert.rejects(checkLeafEncodings(proxy.chain, deployment, address(1)), /deposit leaf encoding differs/)
  proxy.setTamperLeafDigests(false)
  proxy.setTamperOwnLeafDigests(true)
  await assert.rejects(checkLeafEncodings(proxy.chain, deployment, address(1)), /own-funds leaf encoding differs/)
  proxy.setTamperOwnLeafDigests(false)
  // A proxy without the leaf digest queries: reported, not refused.
  const older = { height: proxy.chain.height, queryAt: async (message: Record<string, unknown>) => { throw new Error(`Error parsing into type hops_proxy::msg::QueryMsg: unknown variant \`${Object.keys(message)[0]}\`, expected one of \`config\`, \`mode\``) } }
  assert.deepEqual(await checkLeafEncodings(older, deployment, address(1)), { status: 'unsupported' })
  assert.deepEqual(proxy.schemaViolations, [])
})

test('errata E-108 (FU-N1): on release C the own-funds leaf binds slots_used, and the start-up check compares that form with the proxy\'s', async () => {
  const proxy = startMock({ e108: true })
  const deployment = await checkDeployment(proxy.chain, 'hops-localnet-1', proxy.proxy)
  assert.deepEqual(await checkLeafEncodings(proxy.chain, deployment, address(1)), { status: 'ok', ownLeaf: 'slots_used' })
  proxy.setTamperOwnLeafDigests(true)
  await assert.rejects(checkLeafEncodings(proxy.chain, deployment, address(1)), /own-funds leaf encoding differs/)
  assert.deepEqual(proxy.schemaViolations, [])
})

test('REVIEW1 judge finding (selfCheck missing field): a proxy that refuses the node\'s own-funds fields otherwise than as one unknown query is a mismatch; the node refuses to start', async () => {
  const proxy = startMock({ e108: true })
  const deployment = await checkDeployment(proxy.chain, 'hops-localnet-1', proxy.proxy)
  /** The mock's answers, except an own-funds digest query refused with `error` (each form, or only the one with `slots_used`). */
  const refusing = (error: (message: Record<string, any>) => string | undefined) => ({
    height: proxy.chain.height,
    queryAt: async (message: Record<string, any>, height: number) => {
      const text = 'own_funds_leaf_digest' in message ? error(message.own_funds_leaf_digest) : undefined
      if (text) throw new Error(`Query failed with (18): Error parsing into type hops_proxy::msg::QueryMsg: ${text}: query wasm contract failed`)
      return proxy.chain.queryAt(message, height)
    },
  })
  // Judge 1's case: before, this read "this proxy has no leaf digest queries" and the node served without checking either leaf.
  for (const text of ['missing field `slots_used`', 'missing field `slots_left`', 'unknown field `slots`, expected one of `node`', 'invalid type: string "7", expected u64']) {
    await assert.rejects(checkLeafEncodings(refusing(() => text), deployment, address(1)), (error: unknown) => error instanceof SelfCheckError && /own-funds leaf encoding differs/.test(error.message), text)
  }
  // Release B's refusal of exactly slots_used, then a refusal of its own form: a mismatch too.
  await assert.rejects(checkLeafEncodings(refusing(body => ('slots_used' in body ? 'unknown field `slots_used`, expected one of `node`, `account`' : 'missing field `epoch`')), deployment, address(1)),
    /own-funds leaf encoding differs/)
  // Only the query's own variant unknown is "unsupported", and the deposit leaf is still compared.
  assert.deepEqual(await checkLeafEncodings(refusing(() => 'unknown variant `own_funds_leaf_digest`, expected one of `config`, `deposit_leaf_digest`'), deployment, address(1)), { status: 'unsupported' })
  proxy.setTamperLeafDigests(true)
  await assert.rejects(checkLeafEncodings(refusing(() => 'unknown variant `own_funds_leaf_digest`'), deployment, address(1)), /deposit leaf encoding differs/)
  proxy.setTamperLeafDigests(false)
  // Another variant named in serde's "expected one of" list is no unknown variant of this query.
  await assert.rejects(checkLeafEncodings(refusing(() => 'unknown variant `foo`, expected one of `own_funds_leaf_digest`'), deployment, address(1)), SelfCheckError)
  // A failure that is no refusal of the fields (the RPC away) is no verdict: it is thrown as it is.
  await assert.rejects(checkLeafEncodings({ height: proxy.chain.height, queryAt: async () => { throw new Error('fetch failed') } }, deployment, address(1)), /fetch failed/)
})

test('errata E-108: a release B proxy whose refusal of slots_used is worded otherwise is still read as release B\'s, by its answer to its own form (compared with this node\'s)', async () => {
  const proxy = startMock()
  const deployment = await checkDeployment(proxy.chain, 'hops-localnet-1', proxy.proxy)
  const reworded = {
    height: proxy.chain.height,
    queryAt: async (message: Record<string, any>, height: number) => {
      if ('own_funds_leaf_digest' in message && 'slots_used' in message.own_funds_leaf_digest) {
        throw new Error('Query failed with (18): Error parsing into type hops_proxy::msg::QueryMsg: invalid length 6, expected struct variant with 5 elements: query wasm contract failed')
      }
      return proxy.chain.queryAt(message, height)
    },
  }
  // Before: a SelfCheckError (only "unknown field `slots_used`" led to release B's form), and the node did not start on the live proxy.
  assert.deepEqual(await checkLeafEncodings(reworded, deployment, address(1)), { status: 'ok', ownLeaf: 'nonce' })
  proxy.setTamperOwnLeafDigests(true)
  await assert.rejects(checkLeafEncodings(reworded, deployment, address(1)), /own-funds leaf encoding differs/)
  assert.deepEqual(proxy.schemaViolations, [])
})
