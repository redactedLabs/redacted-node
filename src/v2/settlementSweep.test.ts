import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import http = require('node:http')
import { test } from 'node:test'
import express = require('express')
import { toBech32 } from '@cosmjs/encoding'

import { createV2RelayRouter } from './relayApi'
import { mountNodeRoutes } from './routes'
import { V2RelayExecutor, V2RelayOutcomeUnknownError } from './relayer'

const field = (value: number) => value.toString(16).padStart(64, '0')
const address = toBech32('thor', new Uint8Array(20).fill(7))
const withdrawal = (nullifier: number, root = 1) => ({ withdraw: {
  root: field(root), nullifier: field(nullifier), output_commitment: field(3),
  encrypted_output: Buffer.from('authenticated ciphertext').toString('base64'),
  denom: 'rune', spend_amount: '1000', relayer_fee: '100', recipient: address,
  expiry_height: 123, proof: '1'.repeat(512),
} })

test('outcomes that stay unknown cannot starve later ones of background settlement', async () => {
  let executions = 0
  const checked = new Set<string>()
  const executor: V2RelayExecutor = {
    address,
    async relay() { executions++; throw new V2RelayOutcomeUnknownError(field(1000 + executions), 0) },
    async lookup() { return { status: 'unavailable' } },
    async height() { return 500 },
    async nullifiersUnspent(nullifiers) {
      checked.add(nullifiers[0])
      // Notes 10..17: spent by some transaction whose receipt the primary cannot return.
      return Number.parseInt(nullifiers[0], 16) < 18 ? 'spent' : 'unspent'
    },
  }
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, createV2RelayRouter({
    executor, chainId: 'thorchain-1', proxyContract: address, requestsPerMinute: 30, globalRequestsPerMinute: 300,
    unknownSweepMs: 5, maxPendingPerClient: 20,
    policy: { addressPrefix: 'thor', minFees: new Map([['rune', 100n]]), sponsoredActions: new Set(),
      maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16 },
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const post = (msg: unknown) => fetch(`http://127.0.0.1:${port}/relay`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ relayer_address: address, msg }),
  })
  try {
    for (let note = 10; note <= 18; note++) assert.equal((await post(withdrawal(note))).status, 202)
    for (let i = 0; i < 100 && !checked.has(field(18)); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert(checked.has(field(18)), 'the sweep reaches the ninth unknown outcome')
    // Settled as expired by the sweep: a fresh proof for that note is admitted.
    assert.equal((await post(withdrawal(18, 9))).status, 202)
    assert.equal(executions, 10)
  } finally { server.close(); await once(server, 'close') }
})
