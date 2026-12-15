import assert = require('node:assert/strict')
import test = require('node:test')

import { OwnFundsContractPolicyPinError } from '../../v2/screening/userPriced'
import { NodeReadTimeoutError } from '../../v2/node/chain'
import { V2ReadTimeoutError } from '../../v2/relayer'
import { CHAIN_READ_TIMEOUT_AT_START, GENERIC_START_FAILURE, isTimeoutError, startFailureMessage } from './startFailure'

test('start failure: the policy pin names its fixed reason (localnet g33 found it hidden behind the generic line), the node\'s own checks speak, anything else is generic', () => {
  // Pass 14 (D12): an operator whose policy file differs from the DAO's pin must see why the node did not start
  assert.equal(startFailureMessage(new OwnFundsContractPolicyPinError('the policy file\'s hash differs from the pin')),
    'HOPS node: The own-funds contract policy is not the one the DAO published: the policy file\'s hash differs from the pin')
  assert.equal(startFailureMessage(new Error('HOPS node: HOPS_SPONSOR_PER_NETWORK_PER_DAY must be at least the per-client allowance')),
    'HOPS node: HOPS_SPONSOR_PER_NETWORK_PER_DAY must be at least the per-client allowance')
  // a library's error, a path, a value: never printed
  assert.equal(startFailureMessage(new Error('ENOENT: no such file or directory, open /etc/redacted/secret.key')), GENERIC_START_FAILURE)
  assert.equal(startFailureMessage('not an error'), GENERIC_START_FAILURE)
  assert.equal(startFailureMessage(undefined), GENERIC_START_FAILURE)
})

test('start failure: a chain read that ran into its time limit is named (not the generic line), however it is wrapped; other network failures stay generic', async () => {
  // cosmjs 0.36's HTTP transport: fetch with AbortSignal.timeout, rejecting with a DOMException named TimeoutError
  const aborted = await fetch('http://127.0.0.1:9/', { signal: AbortSignal.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')) })
    .then(() => undefined, (error: unknown) => error)
  assert(aborted instanceof Error, 'a DOMException is an Error on Node 20')
  assert.equal(startFailureMessage(aborted), CHAIN_READ_TIMEOUT_AT_START)
  assert.equal(startFailureMessage(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), CHAIN_READ_TIMEOUT_AT_START)
  // the readers' own limits
  assert.equal(startFailureMessage(new NodeReadTimeoutError()), CHAIN_READ_TIMEOUT_AT_START)
  assert.equal(startFailureMessage(new V2ReadTimeoutError()), CHAIN_READ_TIMEOUT_AT_START)
  // undici: "fetch failed" carrying a ConnectTimeoutError, by code or by text only
  assert.equal(startFailureMessage(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })), CHAIN_READ_TIMEOUT_AT_START)
  assert.equal(startFailureMessage(new Error('Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)')), CHAIN_READ_TIMEOUT_AT_START)
  assert.equal(startFailureMessage(Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:26657'), { code: 'ETIMEDOUT' })), CHAIN_READ_TIMEOUT_AT_START)
  assert.equal(startFailureMessage(new AggregateError([new Error('refused'), Object.assign(new Error('x'), { code: 'ETIMEDOUT' })], 'all failed')), CHAIN_READ_TIMEOUT_AT_START)
  // the fixed line only: the RPC's address in the cause never reaches the journal
  assert.doesNotMatch(startFailureMessage(new Error('connect ETIMEDOUT 10.0.0.1:26657')), /10\.0\.0\.1/)
  // a node's own check that names a timeout keeps its own words
  assert.equal(startFailureMessage(new Error('HOPS node: the proxy did not answer in time')), 'HOPS node: the proxy did not answer in time')
  // not a timeout: a refused connection, a prover killed at its limit (not a chain read), a cycle in causes
  assert.equal(startFailureMessage(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:26657'), { code: 'ECONNREFUSED' }) })), GENERIC_START_FAILURE)
  assert.equal(startFailureMessage(Object.assign(new Error("The driver's prover gave no result (timeout)"), { name: 'DriveProverError' })), GENERIC_START_FAILURE)
  const loop = new Error('loop') as Error & { cause?: unknown }
  loop.cause = loop
  assert.equal(isTimeoutError(loop), false)
})
