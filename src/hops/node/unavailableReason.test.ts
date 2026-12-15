import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { unavailableReason } from './relay'

test('a chain_unavailable refusal names only the category of the error, never its text', () => {
  assert.equal(unavailableReason(new Error('Request timed out after 30000 ms')), 'timeout')
  assert.equal(unavailableReason(new Error('out of gas in location: wasm contract; gasWanted: 3000000')), 'out_of_gas')
  assert.equal(unavailableReason(new Error('account thor1abc not found')), 'not_found')
  assert.equal(unavailableReason(new Error('Internal error')), 'rpc')
  assert.equal(unavailableReason('socket hang up'), 'rpc')
})
