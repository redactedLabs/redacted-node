import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import { nodeChainReaderFromClient } from './node/chain'
import {
  assertOffModeProxy, createOffModeGate, OFF_MODE_K_PROXY_DETECTED, OFF_MODE_K_PROXY_REFUSAL, OFF_MODE_PROXY_UNREADABLE_REFUSAL,
  ProxyKind, readProxyKind, V2NodeModeRequiredError,
} from './proxyMode'

const proxy = toBech32('thor', new Uint8Array(32).fill(3))
/** What the legacy proxy answers for a query it does not have (the contract's query parser). */
const LEGACY_REFUSAL = 'Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant `node_registry`, ' +
  'expected one of `config`, `tree`, `notes`: query wasm contract failed'
const registry = {
  params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 },
  pending_bond_update: null, total_bonded: { denom: 'rune', amount: '0' }, last_activity_height: 1, emergency_exit_height: 100_801,
  emergency_exit_open: false, max_attestation_validity_blocks: 600, max_node_relayers: 16, bond_update_notice_blocks: 14_400,
}
/** The chain reader the service uses, over a fake RPC client answering as a K proxy, as the legacy proxy, or failing. */
const proxyReader = (answer: () => unknown) => nodeChainReaderFromClient({
  async getHeight() { return 1_000 },
  async queryContractSmart(_contract: string, query: Record<string, unknown>) {
    assert.deepEqual(query, { node_registry: {} })
    return answer()
  },
} as never, { proxyContract: proxy, retryDelayMs: 1 })
const kindOf = (answer: () => unknown) => {
  const reader = proxyReader(answer)
  return () => readProxyKind(message => reader.query(message))
}

test('audit vn37: the proxy kind is the contract\'s own answer to node_registry, whatever REDACTED_NODE_MODE says', async () => {
  assert.equal(await kindOf(() => registry)(), 'k')
  // Any answer: the query exists (a later K build whose registry this software cannot parse is still a K proxy).
  assert.equal(await kindOf(() => ({ something: 'else' }))(), 'k')
  assert.equal(await kindOf(() => { throw new Error(LEGACY_REFUSAL) })(), 'legacy')
  // A failed read is no answer: the kind is unknown.
  await assert.rejects(kindOf(() => { throw new Error('fetch failed') })(), /fetch failed/)
  await assert.rejects(kindOf(() => { throw new Error('Query failed with (18): out of gas') })(), /out of gas/)
})

test('audit vn37: off mode with a K proxy refuses to start with a fixed Mode message; the legacy proxy starts as before', async () => {
  await assert.doesNotReject(assertOffModeProxy(kindOf(() => { throw new Error(LEGACY_REFUSAL) })))
  await assert.rejects(assertOffModeProxy(kindOf(() => registry)), (error: Error) => error.message === OFF_MODE_K_PROXY_REFUSAL)
  // Unreadable: no start either (a K proxy cannot be ruled out); fixed text, never the RPC's error.
  await assert.rejects(assertOffModeProxy(kindOf(() => { throw new Error('connect ECONNREFUSED https://rpc.example?key=secret') })),
    (error: Error) => error.message === OFF_MODE_PROXY_UNREADABLE_REFUSAL)
  for (const text of [OFF_MODE_K_PROXY_REFUSAL, OFF_MODE_PROXY_UNREADABLE_REFUSAL, OFF_MODE_K_PROXY_DETECTED]) assert.match(text, /^Mode: /)
})

test('audit vn37: a running off-mode node that finds a K proxy stops relaying for good; a failed reading changes nothing', async () => {
  let kind: ProxyKind | Error = 'legacy'
  const logs: string[] = []
  const counts: string[] = []
  const metrics = { count: (name: string) => { counts.push(name) }, gauge: () => undefined, observe: () => undefined }
  const gate = createOffModeGate({
    readKind: async () => { if (kind instanceof Error) throw kind; return kind }, metrics: metrics as never, log: line => logs.push(line),
  })
  await gate.check()
  assert.equal(gate.open(), true, 'the legacy proxy: unchanged')
  kind = new Error('timeout')
  await gate.check()
  assert.equal(gate.open(), true, 'no answer: the last state stays')
  kind = 'k'
  await gate.check()
  assert.equal(gate.open(), false)
  await gate.check()
  kind = 'legacy'
  await gate.check()
  assert.equal(gate.open(), false, 'closed until the node restarts (in K mode)')
  assert.deepEqual(logs, [OFF_MODE_K_PROXY_DETECTED], 'one fixed line')
  assert.deepEqual(counts, ['relay.proxy_kind.legacy', 'relay.proxy_kind.unavailable', 'relay.proxy_kind.k', 'relay.proxy_kind.k',
    'relay.proxy_kind.legacy'])
  const refusal = new V2NodeModeRequiredError()
  assert.equal(refusal.retryAfterSeconds, 300)
  assert.match(refusal.message, /No transaction was submitted/)
  assert.throws(() => createOffModeGate({ readKind: async () => 'legacy', intervalMs: 10 }), /interval/)
})

test('audit vn37: the gate reads the proxy again on its own interval', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  let reads = 0
  const gate = createOffModeGate({ readKind: async () => { reads++; return 'k' }, intervalMs: 5 * 60_000, log: () => undefined })
  gate.start()
  try {
    assert.equal(reads, 0)
    context.mock.timers.tick(5 * 60_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(reads, 1)
    assert.equal(gate.open(), false)
  } finally { gate.stop() }
})
