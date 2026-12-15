import assert = require('node:assert/strict')
import test = require('node:test')
import http = require('node:http')
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express = require('express')
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { fromBase64, toBase64, toBech32, toHex } from '@cosmjs/encoding'
import { EncodeObject } from '@cosmjs/proto-signing'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { createHash } from 'node:crypto'

import fixtures = require('./fixtures/one-rule-fee-policy-dev.json')
import { V2RelayPolicy } from './relayPolicy'
import { createCosmjsV2Relayer, V2RelayExecutor, V2RelayPreflightError } from './relayer'
import { createV2RelayRouter, V2RelayNodeGate } from './relayApi'
import { V2ProtocolFeePolicy } from './feePolicy'
import {
  V2OwnFundsRefusedError, V2OwnFundsUnavailableError, V2ScreeningRefusedError, V2ScreeningUnavailableError, V2ShieldHeldBackError, V2ShieldsPausedError,
} from './screening/errors'
import { attestationBaseHeight, createV2NodeRouter, NODE_SOFTWARE } from './nodeApi'
import { LEGACY_ROUTE_PREFIX, mountNodeRoutes } from './routes'
import { createRelayMetrics } from './metrics'
import { attestationDigest, attestationPublicKey, ownFundsDigest, parseAttestationPrivateKey, verifyAttestationSignature } from './node/attestation'
import { createNodeMonitor, NODE_STANDBY_ERROR, NodeSnapshot } from './node/state'
import { AdmissionCrank } from './node/admission'
import { ChurnEvent } from './node/contract'
import { RejectVoter } from './node/rejectVotes'
import { createScreener, Screener } from './screening/screener'
import { V2DepositSourceRefusedError } from './screening/errors'
import { createScreeningLog } from './screening/log'
import { staticSnapshotSource } from './screening/snapshot'
import { createRelayScreening } from './screening/relayScreening'
import { assertNodeSponsorship, parseV2NodeConfig, parseV2NodeMode } from './nodeConfig'
import { assertLiveAttestationDigest, assertLiveOwnFundsDigest, createNodeSnapshotSource, prepareV2Node } from './nodeService'
import { OzoneUnavailableError } from './screening/ozone'
import { nodeChainReaderFromClient } from './node/chain'
import { createOzoneProvider } from './screening/provider'
import { noSnapshotSource } from './screening/snapshot'
import { buildSnapshot, createOzoneSnapshotSource, generateSigningKey, loadPrivateKey, OzoneClient, segwitEncode } from './screening/ozone-client'
import { sameKeyTwins } from './screening/twins'
import { admitDepositsMsg, churnMsg, heartbeatMsg, K_NETWORK_REVIEWED_BUILD, parseAdmissionConfig, rejectPendingDepositMsg } from './node/contract'
import {
  END_BLOCK, FundingReport, FundingSourceReader, FundingSourcesInProgressError, FundingSourcesTooManyError, FundingSourcesUnavailableError,
  moduleAccount, THORNODE_MODULE_NAMES,
} from './screening/fundingSources'
import { createShieldAccounting, ShieldAccounting } from './screening/relayScreening'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'
import { OWN_FUNDS_FORMS, OwnFundsForm, ownFundsFormDigest } from './testing/ownFundsForms'

// K mode end to end with genuine development proofs; chain and Ozone are mocked.
// The one fee rule of the genuine fixtures: version 1 at 1,000 bps; the `withdraw` fixture pays a 10% withdrawal fee.
const feePolicy: V2ProtocolFeePolicy = {
  policy_version: 1, protocol_fee_bps: 1000, withdraw_fee_bps: 1000, fee_discounts: [], fee_collector: fixtures[0].fee_collector,
}
const relayPolicy: V2RelayPolicy = {
  addressPrefix: 'cosmwasm', minFees: new Map(), callRelayerFeeCaps: new Map([['rune', 100n]]),
  sponsoredActions: new Set(['withdraw', 'transfer_to_subwallet', 'merge_reserve_notes', 'create_subwallet', 'call_subwallet', 'shield_from_subwallet']),
  feeAuthorization: true, maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
}
const config = {
  rpc: 'https://rpc.example', proxyContract: fixtures[0].fee_collector,
  prefix: 'cosmwasm', gasPrice: '0rune', chainId: TEST_CHAIN_ID, privateKey: '0'.repeat(63) + '1',
}
const fixture = (name: string): Record<string, any> => structuredClone(fixtures.find(item => item.name === name)!.message)
const quote = (name: string) => ({
  policy_version: 1, protocol_fee_bps: 1000,
  taxable_amounts: name === 'call_subwallet' ? [{ denom: 'usdc', amount: '10000' }] : [],
  protocol_fees: name === 'call_subwallet' ? [{ denom: 'usdc', amount: '1000' }] : [],
  relayer_fee_allowed: name === 'call_subwallet',
})
const quoteFor = (subwallet: string, calls: unknown[]) => {
  const matched = fixtures.find(item => {
    const body = (item.message as Record<string, any>).call_subwallet
    return body && subwallet === body.subwallet && JSON.stringify(calls) === JSON.stringify(body.calls)
  })
  assert.ok(matched)
  return quote(matched.name)
}

type Chain = { events: string[]; signed: unknown[][]; heights?: number }
const mockChain = (context: { mock: { method: (...args: any[]) => unknown } }, chain: Chain) => {
  const signedTx = TxRaw.fromPartial({ bodyBytes: new Uint8Array([7]), signatures: [new Uint8Array([8])] })
  const hash = createHash('sha256').update(TxRaw.encode(signedTx).finish()).digest('hex').toUpperCase()
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { chain.heights = (chain.heights ?? 0) + 1; return 26700 },
    async simulate(_sender: string, messages: EncodeObject[]) {
      chain.events.push('simulate')
      return 100 + messages.length
    },
    async getBalance() { return { denom: 'rune', amount: '0' } },
    async sign(_sender: string, messages: EncodeObject[]) {
      chain.events.push('sign')
      chain.signed.push(messages.map(message => JSON.parse(Buffer.from(message.value.msg).toString('utf8'))))
      return signedTx
    },
    async broadcastTx() { chain.events.push('broadcast'); return { transactionHash: hash, code: 0, height: 26701 } },
    async queryContractSmart() { return { next_index: 1, next_nullifier_index: 0, root: '0'.repeat(64), root_sequence: 1, depth: 32 } },
  } as unknown as SigningCosmWasmClient))
  return hash
}

const serve = async (router: express.Router) => {
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, router)
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const base = `http://127.0.0.1:${port}`
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  return { base, post, close: async () => { server.closeAllConnections(); server.close(); await once(server, 'close') } }
}

const relayRouter = (executor: V2RelayExecutor, node?: V2RelayNodeGate, additionalExecutors: V2RelayExecutor[] = []) => createV2RelayRouter({
  executor, additionalExecutors, policy: relayPolicy, chainId: 'testing', proxyContract: config.proxyContract,
  requestsPerMinute: 100, globalRequestsPerMinute: 1_000, readProtocolFeePolicy: async () => feePolicy,
  ...(node ? { node } : {}),
})

test('K mode screens every relay in preflight and again in the queue, before any simulation', async context => {
  const chain: Chain = { events: [], signed: [] }
  const hash = mockChain(context, chain)
  const screened: Array<Record<string, unknown>[]> = []
  let verdict: 'pass' | 'flagged' | 'unavailable' | 'paused' | 'capped' = 'pass'
  const executor = await createCosmjsV2Relayer({ ...config,
    readProtocolFeePolicy: async () => feePolicy, readCallFeeQuote: async (subwallet, calls) => quoteFor(subwallet, calls),
    screen: async messages => {
      screened.push(messages)
      chain.events.push('screen')
      if (verdict === 'flagged') throw new V2ScreeningRefusedError('flagged')
      if (verdict === 'unavailable') throw new V2ScreeningUnavailableError()
      if (verdict === 'paused') throw new V2ShieldsPausedError('deposits_paused', 300)
      if (verdict === 'capped') throw new V2ShieldsPausedError('deposit_cap_reached', 1_200)
    },
  })
  const { post, close } = await serve(relayRouter(executor))
  try {
    const bundle = [fixture('transfer_to_subwallet'), fixture('call_subwallet')]
    verdict = 'flagged'
    const refused = await post('/relay-bundle', { relayer_address: executor.address, msgs: bundle })
    assert.equal(refused.status, 403)
    assert.deepEqual(await refused.json(), {
      error: 'This node cannot serve this action for an address it involves. No transaction was submitted.',
      code: 'SCREENING_REFUSED', kind: 'flagged',
    })
    assert.deepEqual(chain.events, ['screen'], 'refused before simulation; nothing signed')
    verdict = 'unavailable'
    const busy = await post('/relay-bundle', { relayer_address: executor.address, msgs: bundle })
    assert.equal(busy.status, 503)
    assert.equal(busy.headers.get('retry-after'), '30')
    assert.deepEqual(await busy.json(), {
      error: 'Address screening is temporarily unavailable. No transaction was submitted.',
      code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'screening_unavailable',
    })
    // A shield above what may be shielded: final for this amount, with the amount that passes and why.
    const hold = { denom: 'rune', balance: 1_000n, shieldable: 600n, heldBack: 400n,
      reasons: new Map([['flagged_source', 300n], ['unscreenable_source', 100n]] as const), height: 26_698 }
    let heldBack: V2ShieldHeldBackError | undefined = new V2ShieldHeldBackError(hold)
    const originalVerdict = verdict
    verdict = 'pass'
    const executorScreen = screened.length
    const heldResponse = await (async () => {
      const heldExecutor = await createCosmjsV2Relayer({ ...config,
        readProtocolFeePolicy: async () => feePolicy, readCallFeeQuote: async (subwallet, calls) => quoteFor(subwallet, calls),
        screen: async () => { if (heldBack) throw heldBack },
      })
      const served = await serve(relayRouter(heldExecutor))
      try {
        return await served.post('/relay-bundle', { relayer_address: heldExecutor.address, msgs: bundle })
      } finally { await served.close() }
    })()
    heldBack = undefined
    verdict = originalVerdict
    assert.equal(screened.length, executorScreen)
    assert.equal(heldResponse.status, 403)
    assert.deepEqual(await heldResponse.json(), {
      error: 'Part of this sub-wallet\'s balance cannot be moved into Private Mode now (where it came from, or a swap from it still running). Shield at most the shieldable amount. No transaction was submitted.',
      code: 'SCREENING_REFUSED', kind: 'held_back',
      shieldable: { denom: 'rune', amount: '600' },
      held_back: { denom: 'rune', balance: '1000', shieldable: '600', held_back: '400', reasons: [
        { reason: 'flagged_source', amount: '300' }, { reason: 'unscreenable_source', amount: '100' },
      ] },
      height: 26_698,
    })
    // K-network deposit switches refuse shields early (N5): typed, with how long to wait.
    for (const [state, code, retry] of [['paused', 'DEPOSITS_PAUSED', '300'], ['capped', 'DEPOSIT_CAP_REACHED', '1200']] as const) {
      verdict = state
      const held = await post('/relay-bundle', { relayer_address: executor.address, msgs: bundle })
      assert.equal(held.status, 503)
      assert.equal(held.headers.get('retry-after'), retry)
      assert.equal((await held.json()).code, code)
    }
    // The notes were released each time: the same bundle relays once screening passes.
    verdict = 'pass'
    chain.events = []
    const relayed = await post('/relay-bundle', { relayer_address: executor.address, msgs: bundle })
    assert.equal(relayed.status, 200)
    assert.deepEqual(await relayed.json(), { ok: true, transaction_hash: hash })
    assert.deepEqual(chain.events, ['screen', 'simulate', 'screen', 'simulate', 'sign', 'broadcast'])
    assert.deepEqual(screened.at(-1), bundle, 'the queue screens the exact messages it signs')
    assert.deepEqual(chain.signed, [bundle])
  } finally { await close() }
})

test('D12: a shield whose own-funds attestation no longer holds is 403 OWN_FUNDS_REFUSED, nothing signed; without it, it relays', async () => {
  const subwallet = toBech32('cosmwasm', new Uint8Array(32).fill(9))
  const own = { node: toBech32('cosmwasm', new Uint8Array(20).fill(1)), expiry_height: 27_000, signature: Buffer.alloc(64, 1).toString('base64') }
  const shield = (ownFunds?: Record<string, unknown>) => ({ shield_from_subwallet: {
    root: '0'.repeat(63) + '1', nullifier: '0'.repeat(63) + '2', output_commitment: '0'.repeat(63) + '3', encrypted_output: 'AAAA',
    subwallet, amount: { denom: 'rune', amount: '5' }, reserve_commitment: '0'.repeat(63) + '4', encrypted_reserve_note: 'AAAA',
    reserve_deposit_proof: '1'.repeat(512), expiry_height: 26_900, control_proof: '1'.repeat(512), ...(ownFunds ? { own_funds: ownFunds } : {}),
  } })
  const relayed: unknown[] = []
  const executor: V2RelayExecutor = {
    address: toBech32('cosmwasm', new Uint8Array(20).fill(2)),
    async relay(message) {
      // The signer queue's screening (relayScreening.ts): the attested condition no longer holds at this reading.
      if ((message.shield_from_subwallet as Record<string, unknown>).own_funds) throw new V2OwnFundsRefusedError('not_own_funds', 26_698)
      relayed.push(message)
      return { transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 }
    },
  }
  const metrics = createRelayMetrics()
  const { post, close } = await serve(createV2RelayRouter({
    executor, policy: { ...relayPolicy, ownFunds: true }, chainId: 'testing', proxyContract: config.proxyContract,
    requestsPerMinute: 100, globalRequestsPerMinute: 1_000, metrics,
  }))
  try {
    const refused = await post('/relay', { relayer_address: executor.address, msg: shield(own) })
    assert.equal(refused.status, 403)
    assert.deepEqual(await refused.json(), {
      error: 'This return carries an own-funds attestation, but the sub-wallet\'s history no longer shows only its own funds. ' +
        'Send it without the attestation: it then waits in the admission window. No transaction was submitted.',
      code: 'OWN_FUNDS_REFUSED', kind: 'not_own_funds', height: 26_698,
    })
    assert.equal(metrics.flush().counters['relay.outcome.own_funds_not_own_funds'], 1)
    // The notes were released: the same shield, without the attestation, relays (it waits in the window).
    const plain = await post('/relay', { relayer_address: executor.address, msg: shield() })
    assert.deepEqual([plain.status, (await plain.json()).ok], [200, true])
    assert.deepEqual(relayed, [shield()])
  } finally { await close() }
})

test('D12: a swap of the sub-wallet that started after the attestation is a transient 503 OWN_FUNDS_UNAVAILABLE swap_in_progress (Retry-After 30), not the 403 refusal; the same shield relays once it ended', async () => {
  const subwallet = toBech32('cosmwasm', new Uint8Array(32).fill(9))
  const own = { node: toBech32('cosmwasm', new Uint8Array(20).fill(1)), expiry_height: 27_000, signature: Buffer.alloc(64, 1).toString('base64') }
  const shield = (ownFunds?: Record<string, unknown>) => ({ shield_from_subwallet: {
    root: '0'.repeat(63) + '1', nullifier: '0'.repeat(63) + '2', output_commitment: '0'.repeat(63) + '3', encrypted_output: 'AAAA',
    subwallet, amount: { denom: 'rune', amount: '5' }, reserve_commitment: '0'.repeat(63) + '4', encrypted_reserve_note: 'AAAA',
    reserve_deposit_proof: '1'.repeat(512), expiry_height: 26_900, control_proof: '1'.repeat(512), ...(ownFunds ? { own_funds: ownFunds } : {}),
  } })
  let swapRunning = true
  const relayed: unknown[] = []
  const executor: V2RelayExecutor = {
    address: toBech32('cosmwasm', new Uint8Array(20).fill(2)),
    async relay(message) {
      // The signer queue's screening (relayScreening.ts): a swap of the sub-wallet is running, so the attestation cannot be checked.
      if (swapRunning && (message.shield_from_subwallet as Record<string, unknown>).own_funds) throw new V2OwnFundsUnavailableError()
      relayed.push(message)
      return { transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 }
    },
  }
  const metrics = createRelayMetrics()
  // One request a minute per client: the transient answer gives the allowance back, so asking again is not rate-limited.
  const { post, close } = await serve(createV2RelayRouter({
    executor, policy: { ...relayPolicy, ownFunds: true }, chainId: 'testing', proxyContract: config.proxyContract,
    requestsPerMinute: 1, globalRequestsPerMinute: 1_000, metrics,
  }))
  try {
    const running = await post('/relay', { relayer_address: executor.address, msg: shield(own) })
    assert.equal(running.status, 503)
    assert.equal(running.headers.get('retry-after'), '30')
    assert.deepEqual(await running.json(), {
      error: 'A swap of this sub-wallet is still running, so this return\'s own-funds attestation cannot be checked now. ' +
        'Try again shortly, or send it without the attestation: it then waits in the admission window. No transaction was submitted.',
      code: 'OWN_FUNDS_UNAVAILABLE', kind: 'swap_in_progress',
    })
    const counters = metrics.flush().counters
    assert.deepEqual([counters['relay.outcome.own_funds_swap_in_progress'], counters['relay.outcome.own_funds_held_back']], [1, undefined])
    assert.deepEqual(relayed, [], 'nothing was relayed')
    // The notes were released and the allowance given back: once the swap ended, the same attested shield relays.
    swapRunning = false
    const again = await post('/relay', { relayer_address: executor.address, msg: shield(own) })
    assert.deepEqual([again.status, (await again.json()).ok], [200, true])
    assert.deepEqual(relayed, [shield(own)])
  } finally { await close() }
})

test('a heartbeat goes through the signer queue without expiry, fees or screening, and never as a relay', async context => {
  const chain: Chain = { events: [], signed: [] }
  const hash = mockChain(context, chain)
  let screens = 0
  const executor = await createCosmjsV2Relayer({ ...config, nodeHeartbeat: true, screen: async () => { screens++ },
    readProtocolFeePolicy: async () => feePolicy })
  assert.equal((await executor.heartbeat!()).transactionHash, hash)
  assert.deepEqual(chain.signed, [[{ node: { heartbeat: {} } }]])
  assert.equal(screens, 0)
  await assert.rejects(executor.relay(heartbeatMsg()), V2RelayPreflightError)
  await assert.rejects(executor.relayBundle!([fixture('withdraw'), heartbeatMsg()]), V2RelayPreflightError)
  await assert.rejects(executor.preflight!([heartbeatMsg()]), V2RelayPreflightError)
  assert.equal(chain.signed.length, 1)
  const plain = await createCosmjsV2Relayer({ ...config })
  assert.equal(plain.heartbeat, undefined, 'only K mode signers can send heartbeats')
})

test('node-service messages: the crank and votes go through the signer queue with simulated gas, alone, only where allowed', async context => {
  const chain: Chain = { events: [], signed: [] }
  const hash = mockChain(context, chain)
  let screens = 0
  const executor = await createCosmjsV2Relayer({ ...config, nodeHeartbeat: true, nodeMessages: ['admit_deposits'],
    screen: async () => { screens++ }, readProtocolFeePolicy: async () => feePolicy })
  assert.equal((await executor.nodeMessage!(admitDepositsMsg())).transactionHash, hash)
  assert.deepEqual(chain.events, ['simulate', 'sign', 'broadcast'], 'the gas is the simulation\'s')
  assert.deepEqual(chain.signed, [[{ admit_deposits: { limit: 20 } }]])
  assert.equal(screens, 0, 'nothing to screen: no proof, no addresses')
  // Not allowed for this signer, relayed as a user action, bundled, preflighted or malformed: refused before anything is signed.
  await assert.rejects(executor.nodeMessage!(rejectPendingDepositMsg(1, 'flagged')), V2RelayPreflightError)
  await assert.rejects(executor.relay(admitDepositsMsg()), V2RelayPreflightError)
  await assert.rejects(executor.relayBundle!([fixture('withdraw'), admitDepositsMsg()]), V2RelayPreflightError)
  await assert.rejects(executor.preflight!([admitDepositsMsg()]), V2RelayPreflightError)
  await assert.rejects(executor.nodeMessage!({ admit_deposits: { limit: 21 } }), V2RelayPreflightError)
  assert.equal(chain.signed.length, 1)
  // A vote-only signer (the operator's, when so configured) sends reject votes and relays nothing.
  const voter = await createCosmjsV2Relayer({ ...config, privateKey: '0'.repeat(63) + '3', nodeMessages: ['reject_pending_deposit'], relays: false })
  assert.equal(voter.heartbeat, undefined)
  assert.equal((await voter.nodeMessage!(rejectPendingDepositMsg(4, 'flagged'))).transactionHash, hash)
  assert.deepEqual(chain.signed[1], [{ reject_pending_deposit: { id: 4, reason: 'flagged' } }])
  await assert.rejects(voter.relay(fixture('withdraw')), V2RelayPreflightError)
  await assert.rejects(voter.preflight!([fixture('withdraw')]), V2RelayPreflightError)
  await assert.rejects(voter.nodeMessage!(admitDepositsMsg()), V2RelayPreflightError)
  // Node signers sign only at a zero gas price; only the known node-service messages exist.
  await assert.rejects(createCosmjsV2Relayer({ ...config, gasPrice: '1rune', nodeMessages: ['admit_deposits'] }), /0rune/)
  await assert.rejects(createCosmjsV2Relayer({ ...config, nodeMessages: ['heartbeat' as never] }), /node-service/)
  const plain = await createCosmjsV2Relayer({ ...config })
  assert.equal(plain.nodeMessage, undefined)
})

test('D16 the churn crank goes through the signer queue like the heartbeat: exactly {"node":{"churn":{}}}, alone, with the simulation\'s gas, and only for a K-mode signer', async context => {
  const chain: Chain = { events: [], signed: [] }
  const hash = mockChain(context, chain)
  let screens = 0
  const executor = await createCosmjsV2Relayer({ ...config, nodeHeartbeat: true, nodeChurn: true, nodeMessages: ['admit_deposits'],
    screen: async () => { screens++ }, readProtocolFeePolicy: async () => feePolicy })
  assert.equal((await executor.churn!()).transactionHash, hash)
  assert.deepEqual(chain.events, ['simulate', 'sign', 'broadcast'], 'the gas is the simulation\'s')
  assert.deepEqual(chain.signed, [[{ node: { churn: {} } }]])
  assert.equal(screens, 0, 'nothing to screen: no proof, no addresses')
  // Never as a relay, bundled, preflighted or as one of the other node-service messages: refused before anything is signed.
  await assert.rejects(executor.relay(churnMsg()), V2RelayPreflightError)
  await assert.rejects(executor.relayBundle!([fixture('withdraw'), churnMsg()]), V2RelayPreflightError)
  await assert.rejects(executor.relayBundle!([churnMsg(), heartbeatMsg()]), V2RelayPreflightError)
  await assert.rejects(executor.preflight!([churnMsg()]), V2RelayPreflightError)
  await assert.rejects(executor.nodeMessage!({ node: { churn: { extra: 1 } } }), V2RelayPreflightError)
  await assert.rejects(executor.nodeMessage!({ node: { unbond: {} } }), V2RelayPreflightError)
  assert.equal(chain.signed.length, 1)
  // The heartbeat of the same signer still goes, and each is its own method.
  assert.equal((await executor.heartbeat!()).transactionHash, hash)
  assert.deepEqual(chain.signed[1], [{ node: { heartbeat: {} } }])
  // A signer that may send the heartbeat only, a plain relay signer and the operator's vote-only signer cannot send it.
  const heartbeatOnly = await createCosmjsV2Relayer({ ...config, nodeHeartbeat: true })
  assert.equal(heartbeatOnly.churn, undefined)
  assert.equal(heartbeatOnly.nodeMessage, undefined)
  const plain = await createCosmjsV2Relayer({ ...config })
  assert.equal(plain.churn, undefined, 'only K mode signers can send the crank')
  const voter = await createCosmjsV2Relayer({ ...config, privateKey: '0'.repeat(63) + '3', nodeMessages: ['reject_pending_deposit'], relays: false })
  assert.equal(voter.churn, undefined)
  await assert.rejects(voter.nodeMessage!(churnMsg()), V2RelayPreflightError)
  // The crank is no entry of the list of other node-service messages, and a node signer signs at a zero gas price only.
  await assert.rejects(createCosmjsV2Relayer({ ...config, nodeMessages: ['churn' as never] }), /node-service/)
  await assert.rejects(createCosmjsV2Relayer({ ...config, gasPrice: '1rune', nodeChurn: true }), /0rune/)
  assert.equal(chain.signed.length, 2)
})

test('K mode refuses relays through a signer that is not linked; GET /relayer names the node and each signer', async context => {
  const chain: Chain = { events: [], signed: [] }
  mockChain(context, chain)
  const executor = await createCosmjsV2Relayer({ ...config, readProtocolFeePolicy: async () => feePolicy,
    readCallFeeQuote: async (subwallet, calls) => quoteFor(subwallet, calls) })
  const second = await createCosmjsV2Relayer({ ...config, privateKey: '0'.repeat(63) + '2', readProtocolFeePolicy: async () => feePolicy,
    readCallFeeQuote: async (subwallet, calls) => quoteFor(subwallet, calls) })
  const operator = toBech32('cosmwasm', new Uint8Array(20).fill(42))
  let linked = new Set([executor.address])
  let unknown = false
  let standby = false
  const gate: V2RelayNodeGate = {
    operator,
    signerOpen: address => linked.has(address),
    signerClosedReason: () => (unknown ? 'unknown' : standby ? 'standby' : 'inactive'),
    signerStatus: address => ({ linked: linked.has(address), active: linked.has(address) }),
  }
  const legacy = await serve(relayRouter(executor, undefined, [second]))
  const k = await serve(relayRouter(executor, gate, [second]))
  try {
    const before = await (await fetch(`${legacy.base}/relayer`)).json()
    const metadata = await (await fetch(`${k.base}/relayer`)).json()
    const { node_operator, relayers, ...rest } = metadata
    const { relayers: legacyRelayers, ...legacyRest } = before
    assert.deepEqual(rest, legacyRest, 'every previous field unchanged')
    assert.equal(node_operator, operator)
    assert.deepEqual(relayers.map((item: Record<string, unknown>) => [item.address, item.linked, item.active, item.available]),
      [[executor.address, true, true, true], [second.address, false, false, false]])
    assert.deepEqual(legacyRelayers.map((item: Record<string, unknown>) => Object.keys(item).sort()),
      [['address', 'available', 'estimated_wait_seconds'], ['address', 'available', 'estimated_wait_seconds']])
    // Not linked or not active on chain: final for this node (the K UI moves the action on).
    const refused = await k.post('/relay', { relayer_address: second.address, msg: fixture('withdraw') })
    assert.equal(refused.status, 403)
    assert.deepEqual(await refused.json(), {
      error: 'This relayer node is not active right now. No transaction was submitted.', code: 'NODE_INACTIVE',
    })
    // Node state unreadable: retry later.
    unknown = true
    const later = await k.post('/relay', { relayer_address: second.address, msg: fixture('withdraw') })
    assert.equal(later.status, 503)
    assert.equal(later.headers.get('retry-after'), '30')
    assert.deepEqual(await later.json(), {
      error: 'This relayer node is not active right now. No transaction was submitted.',
      code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'node_state_unknown',
    })
    unknown = false
    // D16: a node that waits on standby for a churn answers 503 NODE_STANDBY (not the final 403): nothing was submitted, another node takes the
    // action. No Retry-After: asking this node again does not help until a churn gives it a slot.
    standby = true
    const waiting = await k.post('/relay', { relayer_address: second.address, msg: fixture('withdraw') })
    assert.equal(waiting.status, 503)
    assert.equal(waiting.headers.get('retry-after'), null)
    assert.deepEqual(await waiting.json(), { error: NODE_STANDBY_ERROR, code: 'NODE_STANDBY' })
    standby = false
    assert.deepEqual(chain.events, [])
    linked = new Set([executor.address, second.address])
    assert.equal((await k.post('/relay', { relayer_address: second.address, msg: fixture('withdraw') })).status, 200)
  } finally { await legacy.close(); await k.close() }
})

// --- node routes ------------------------------------------------------------------------

const operator = toBech32('thor', new Uint8Array(20).fill(1))
const depositor = toBech32('thor', new Uint8Array(20).fill(7))
const signerAddresses = [operator, toBech32('thor', new Uint8Array(20).fill(2))]
const snapshotWith = (overrides: Partial<NodeSnapshot> = {}, key = ''): NodeSnapshot => ({
  at: Date.now(), height: 28_000_000, operator, registered: true, active: true, standby: false, status: 'active',
  endpoint: 'https://node.example/private-api', attestationPubkey: key, attestationKeyMatches: true, lastActiveHeight: 27_999_000,
  bond: { denom: 'rune', amount: '1000000000000' },
  registry: { minimumBond: { denom: 'rune', amount: '1000000000000' }, lastActivityHeight: 27_999_000,
    emergencyExitHeight: 28_099_800, emergencyExitOpen: false, maxAttestationValidityBlocks: 600 },
  signers: signerAddresses.map(address => ({ address, linked: true, active: true })),
  ...overrides,
})
const fakeScreener = (verdict: () => 'pass' | 'degraded' | 'flagged' | 'unscreenable' | 'unavailable', seen: string[] = []): Screener => ({
  async screen(targets) {
    seen.push(...targets.map(target => `${target.purpose}:${target.address}`))
    const value = verdict()
    if (value === 'flagged' || value === 'unscreenable') throw new V2ScreeningRefusedError(value)
    if (value === 'unavailable') throw new V2ScreeningUnavailableError()
    return { degraded: value === 'degraded' }
  },
  async verdicts(targets) {
    seen.push(...targets.map(target => `${target.purpose}:${target.address}`))
    if (verdict() === 'unavailable') throw new V2ScreeningUnavailableError()
    return new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const]))
  },
  mode: () => 'ozone', strict: () => false, canServe: () => verdict() !== 'unavailable', restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: false, snapshot: { version: 'v1', age_seconds: 60 }, online: 'ok' }),
})

test('deposit attestations: screened depositor, the contract digest signed, expiry at most height + 300', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  let snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  let verdict: 'pass' | 'degraded' | 'flagged' | 'unscreenable' | 'unavailable' = 'pass'
  const seen: string[] = []
  const logs: unknown[] = []
  const originalLog = console.log, originalWarn = console.warn, originalError = console.error
  console.log = (...args) => logs.push(args); console.warn = (...args) => logs.push(args); console.error = (...args) => logs.push(args)
  const { post, base, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => verdict, seen),
    height: async () => 28_000_000, signers: signerAddresses, requestsPerMinute: 5, release: 'abc1234',
  }))
  const request = { depositor, amount: { denom: 'rune', amount: '100000000' }, commitment: '0'.repeat(63) + '1' }
  try {
    const response = await post('/deposit-attestation', request)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const attestation = await response.json()
    assert.deepEqual(Object.keys(attestation), ['node', 'expiry_height', 'signature'])
    assert.equal(attestation.node, operator)
    assert.equal(attestation.expiry_height, 28_000_300)
    const digest = attestationDigest({ chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)),
      node: operator, depositor, amount: request.amount, commitment: request.commitment, expiryHeight: 28_000_300 })
    assert(await verifyAttestationSignature(digest, fromBase64(attestation.signature), publicKey))
    // The depositor, then the same key's addresses on other chains (optional twins).
    assert.deepEqual(seen, [`deposit_depositor:${depositor}`, ...sameKeyTwins(depositor).map(twin => `deposit_depositor_twin:${twin.address}`)])
    for (const bad of [{}, { ...request, extra: 1 }, { ...request, depositor: 'thor1nope' }, { ...request, commitment: 'F'.repeat(64) },
      { ...request, amount: { denom: 'rune', amount: '0' } }, { ...request, amount: { denom: 'r', amount: '1' } }, [request]].entries()) {
      // Malformed requests also count toward a client's limit, so each comes from its own client here.
      assert.equal((await post('/deposit-attestation', bad[1], { 'x-forwarded-for': `10.1.0.${bad[0]}` })).status, 400)
    }
    verdict = 'flagged'
    const flagged = await post('/deposit-attestation', request)
    assert.equal(flagged.status, 403)
    // The K UI's final answer for a refused depositor (it asks no other node).
    assert.deepEqual(await flagged.json(), { error: 'This address cannot deposit into Private Mode.', code: 'DEPOSITOR_REFUSED' })
    // A degraded screening on K-launch (no mark exists there): nothing is signed; another node may be fresh.
    verdict = 'degraded'
    const launch = await post('/deposit-attestation', { ...request, commitment: '0'.repeat(63) + '5' }, { 'x-forwarded-for': '10.0.0.9' })
    assert.equal(launch.status, 503)
    assert.deepEqual(await launch.json(), { error: 'This node cannot attest deposits right now. Try another node.', code: 'ATTESTATION_UNAVAILABLE', kind: 'screening_unavailable' })
    verdict = 'unavailable'
    const down = await post('/deposit-attestation', { ...request, commitment: '0'.repeat(63) + '2' }, { 'x-forwarded-for': '10.0.0.2' })
    assert.equal(down.status, 503)
    assert.equal((await down.json()).code, 'ATTESTATION_UNAVAILABLE')
    // Rate limited per client (5 a minute here).
    verdict = 'pass'
    const statuses: number[] = []
    for (let attempt = 0; attempt < 4; attempt++) statuses.push((await post('/deposit-attestation', request)).status)
    assert.deepEqual(statuses, [200, 200, 200, 429])
    // Emergency exit open or node inactive: no attestation (deposits would fail).
    snapshot = snapshotWith({ registry: { ...snapshot.registry, emergencyExitOpen: true } }, toBase64(publicKey))
    await monitor.refresh()
    const paused = await post('/deposit-attestation', request, { 'x-forwarded-for': '10.0.0.3' })
    assert.equal(paused.status, 503)
    assert.equal((await paused.json()).kind, 'emergency_exit_open')
    snapshot = snapshotWith({ attestationKeyMatches: false }, 'AAAA')
    await monitor.refresh()
    assert.equal((await (await post('/deposit-attestation', request, { 'x-forwarded-for': '10.0.0.4' })).json()).kind, 'attestation_key_mismatch')
    // Discovery information for the UI.
    const info = await (await fetch(`${base}/node`)).json()
    assert.deepEqual(info.software, { ...NODE_SOFTWARE, release: 'abc1234' })
    assert.equal(info.node_operator, operator)
    assert.equal(info.status, 'active')
    assert.equal(info.endpoint, 'https://node.example/private-api')
    assert.equal(info.attestation.available, false)
    assert.equal(info.attestation.public_key, toBase64(publicKey))
    assert.deepEqual(info.screening, { mode: 'ozone', strict: false, snapshot: { version: 'v1', age_seconds: 60 }, online: 'ok' })
    assert.deepEqual(info.signers, signerAddresses.map(address => ({ address, linked: true, active: true })))
    assert.equal(info.relaying, true)
    // No independent read failover here: REDACTED_RPC alone decides, and the node says so.
    assert.deepEqual(info.chain_confirmation, { mode: 'primary_only', failovers: 0 })
    assert.equal(info.node_mimir, undefined, 'a reading without node mimir shows none')
    // The D2/D10 switches are shown in the node state; neither closes attestations or relays.
    const switches = { pause_deposits: 0, strict_screening: 0, deposit_cap: 0, pause_registrations: 1, incident_mode: 1 }
    snapshot = snapshotWith({ mimir: switches }, toBase64(publicKey))
    await monitor.refresh()
    const shown = await (await fetch(`${base}/node`)).json()
    assert.deepEqual(shown.node_mimir, switches)
    assert.equal(shown.attestation.available, true)
    assert.equal(shown.relaying, true)
    assert.equal((await post('/deposit-attestation', request, { 'x-forwarded-for': '10.0.0.5' })).status, 200)
  } finally {
    console.log = originalLog; console.warn = originalWarn; console.error = originalError
    await close()
  }
  // Only fixed-text node-gate transitions were logged; nothing about any request
  // (depositor, commitment or client address).
  const text = JSON.stringify(logs)
  assert(logs.length > 0 && !text.includes(depositor) && !text.includes('0'.repeat(63)) && !/10\.0\.0|127\.0\.0\.1/.test(text))
})

test('refunds go only to the depositor: a THORNode module account, which no key controls, is refused before any screening, final', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const seen: string[] = []
  const metrics = createRelayMetrics()
  const { post, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass', seen),
    height: async () => 28_000_000, signers: signerAddresses, requestsPerMinute: 100, metrics,
  }))
  const attest = (from: string) => post('/deposit-attestation', { depositor: from, amount: { denom: 'rune', amount: '100000000' }, commitment: '0'.repeat(63) + '1' })
  try {
    // THORNode 3.20.3's 19 module accounts (app.go maccPerms): SHA-256 of the name, 20 bytes; Asgard as THORChain knows it.
    assert.equal(THORNODE_MODULE_NAMES.length, 19)
    assert.equal(moduleAccount('asgard'), 'thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0')
    for (const name of THORNODE_MODULE_NAMES) {
      const refused = await attest(moduleAccount(name))
      assert.equal(refused.status, 403, name)
      assert.deepEqual(await refused.json(), {
        error: 'A deposit from this address could never be refunded: it is a THORChain module account, which no key controls, ' +
          'and a refund goes only to the depositor. Deposit from your own wallet.',
        code: 'DEPOSITOR_REFUSED', kind: 'depositor_cannot_take_refund',
      })
    }
    assert.deepEqual(seen, [], 'refused before any screening')
    assert.equal(metrics.flush().counters['attestation.outcome.depositor_cannot_take_refund'], 19)
    // Any other account is screened and attested as before, and so is a contract (it takes a refund as a bank send;
    // what it does with it is its own code's). A hashed chain's mapped account cannot be told from its address.
    for (const other of [depositor, toBech32('thor', new Uint8Array(32).fill(12))]) {
      assert.equal((await attest(other)).status, 200, other)
    }
  } finally { await close() }
})

test('D10 status: GET /node shows the queue length, incident mode, the last crank and the votes cast (the metrics too)', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const admission = (overrides: Record<string, unknown> = {}) => parseAdmissionConfig({
    admission_delay_blocks: 1_200, incident_delay_blocks: 14_400, effective_delay_blocks: 1_200, pending_update: null,
    incident_mode: false, incident_mimir: false, incident_guardian_until: null, admission_paused: false, pending_count: 3,
    next_release_height: 28_000_100, active_nodes: 3, reject_threshold: 2, max_admissions_per_call: 20, max_reject_reason_bytes: 256,
    update_notice_blocks: 14_400, max_admission_delay_blocks: 14_400, min_incident_delay_blocks: 7_200, max_incident_delay_blocks: 43_200,
    ...overrides,
  })
  let snapshot = snapshotWith({ admission: admission() }, toBase64(publicKey))
  const metrics = createRelayMetrics()
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot, metrics })
  const at = Date.parse('2026-09-28T10:00:00Z')
  let crankStatus: ReturnType<AdmissionCrank['status']> = { failures: 0, inFlight: false }
  let voterStatus: ReturnType<RejectVoter['status']> = { votesCast: 0, flagged: 0, tracked: 0 }
  const router = (admissionParam?: Parameters<typeof createV2NodeRouter>[0]['admission']) => createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'),
    height: async () => 28_000_000, signers: signerAddresses, ...(admissionParam ? { admission: admissionParam } : {}),
  })
  const { base, close } = await serve(router({ crank: { status: () => crankStatus }, voter: { status: () => voterStatus }, rejectVoteSender: 'relayer' }))
  try {
    const before = (await (await fetch(`${base}/node`)).json()).admission
    assert.deepEqual(before, {
      pending_count: 3, next_release_height: 28_000_100, effective_delay_blocks: 1_200, incident_mode: false, admission_paused: false,
      reject_threshold: 2, crank: { enabled: true, last_crank: null }, reject_votes: { sender: 'relayer', votes_cast: 0, last_vote: null },
    })
    crankStatus = { lastCrank: { at, height: 28_000_100, transactionHash: 'AB'.repeat(32) }, lastOutcome: 'admitted', failures: 0, inFlight: false }
    voterStatus = { votesCast: 2, lastVote: { at: at + 60_000, pendingId: 41, transactionHash: 'CD'.repeat(32) }, flagged: 2, tracked: 3 }
    snapshot = snapshotWith({ admission: admission({ incident_mode: true, incident_mimir: true, effective_delay_blocks: 14_400, pending_count: 5 }) },
      toBase64(publicKey))
    await monitor.refresh()
    const after = (await (await fetch(`${base}/node`)).json()).admission
    assert.deepEqual(after, {
      pending_count: 5, next_release_height: 28_000_100, effective_delay_blocks: 14_400, incident_mode: true, admission_paused: false,
      reject_threshold: 2,
      crank: { enabled: true, last_crank: { height: 28_000_100, at: '2026-09-28T10:00:00.000Z', tx: 'AB'.repeat(32) } },
      reject_votes: { sender: 'relayer', votes_cast: 2, last_vote: { pending_id: 41, at: '2026-09-28T10:01:00.000Z', tx: 'CD'.repeat(32) } },
    })
    // Only what the chain shows anyway: no screening results (flagged, tracked) and no crank failures.
    assert(!/flagged|tracked|failures|outcome/.test(JSON.stringify(after)))
    const { gauges } = metrics.flush()
    assert.deepEqual([gauges['node.admission.pending_count'], gauges['node.admission.incident_mode'], gauges['node.admission.paused']], [5, 1, 0])
  } finally { await close() }
  // Crank switched off, votes by the operator; a build without the window shows no admission at all.
  const off = await serve(router({ rejectVoteSender: 'operator' }))
  try {
    const shown = (await (await fetch(`${off.base}/node`)).json()).admission
    assert.deepEqual([shown.crank, shown.reject_votes], [{ enabled: false }, { sender: 'operator', votes_cast: 0, last_vote: null }])
  } finally { await off.close() }
  snapshot = snapshotWith({}, toBase64(publicKey))
  await monitor.refresh()
  const none = await serve(router())
  try {
    assert.equal((await (await fetch(`${none.base}/node`)).json()).admission, undefined)
  } finally { await none.close() }
})

test('node-network contract: a degraded screening is marked and signed under the degraded domain', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  let verdict: 'pass' | 'degraded' = 'degraded'
  const proxy = toBech32('thor', new Uint8Array(32).fill(3))
  const { post, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: proxy, operator, addressPrefix: 'thor', attestationKey: key, attestationPublicKey: publicKey,
    monitor, screener: fakeScreener(() => verdict), height: async () => 28_000_000, signers: signerAddresses, degradedAttestations: true,
  }))
  try {
    const request = { depositor, amount: { denom: 'rune', amount: '5' }, commitment: '0'.repeat(63) + '3' }
    const marked = await (await post('/deposit-attestation', request)).json()
    assert.deepEqual(Object.keys(marked), ['node', 'expiry_height', 'signature', 'degraded'])
    assert.equal(marked.degraded, true)
    const fields = { chainId: 'thorchain-1', proxyContract: proxy, node: operator, depositor, amount: request.amount,
      commitment: request.commitment, expiryHeight: marked.expiry_height }
    assert(await verifyAttestationSignature(attestationDigest({ ...fields, degraded: true }), fromBase64(marked.signature), publicKey))
    assert.equal(await verifyAttestationSignature(attestationDigest(fields), fromBase64(marked.signature), publicKey), false)
    // A live verdict stays unmarked, byte for byte as on K-launch.
    verdict = 'pass'
    const plain = await (await post('/deposit-attestation', { ...request, commitment: '0'.repeat(63) + '4' })).json()
    assert.deepEqual(Object.keys(plain), ['node', 'expiry_height', 'signature'])
    assert(await verifyAttestationSignature(attestationDigest({ ...fields, commitment: '0'.repeat(63) + '4', expiryHeight: plain.expiry_height }),
      fromBase64(plain.signature), publicKey))
  } finally { await close() }
})

test('deposit attestations: the source check (node pass J) runs after a full screening, refuses a flagged source, and keeps degraded mode as it was', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  let verdict: 'pass' | 'degraded' | 'flagged' = 'pass'
  const asked: Array<{ depositor: string; denom: string; amount: bigint }> = []
  let outcome: 'pass' | 'flagged_source' | 'unscreenable' | 'unavailable' | 'never' = 'pass'
  const metrics = createRelayMetrics()
  const depositSources = async (from: string, amount: { denom: string; amount: bigint }) => {
    asked.push({ depositor: from, ...amount })
    if (outcome === 'flagged_source') throw new V2DepositSourceRefusedError()
    if (outcome === 'unscreenable') throw new V2ScreeningRefusedError('unscreenable', 'history_too_long')
    if (outcome === 'unavailable') throw new V2ScreeningUnavailableError(10)
    if (outcome === 'never') await new Promise<void>(() => undefined)
  }
  const { post, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor', attestationKey: key,
    attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => verdict), height: async () => 28_000_000, signers: signerAddresses,
    degradedAttestations: true, requestsPerMinute: 100, metrics, depositSources, shieldableDeadlineMs: 1_000, shieldableMaxPendingPerClient: 1,
  }))
  const request = { depositor, amount: { denom: 'rune', amount: '100000000' }, commitment: '0'.repeat(63) + '1' }
  const counters = () => metrics.flush().counters
  try {
    // A clean source: attested, as before; the check was asked the depositor and the amount.
    assert.equal((await post('/deposit-attestation', request)).status, 200)
    assert.deepEqual(asked, [{ depositor, denom: 'rune', amount: 100_000_000n }])
    // A flagged source: final for the UI, like a flagged depositor, and nothing says which source or list.
    outcome = 'flagged_source'
    const flagged = await post('/deposit-attestation', request)
    assert.equal(flagged.status, 403)
    assert.deepEqual(await flagged.json(), {
      error: 'This node does not accept this deposit: part of the funds it would move came from a source this node cannot let into the Reserve. ' +
        'Nothing was signed.', code: 'DEPOSITOR_REFUSED', kind: 'flagged_source',
    })
    // An incomplete or over-bound reading: transient, another node may try.
    outcome = 'unscreenable'
    const unscreenable = await post('/deposit-attestation', request)
    assert.equal(unscreenable.status, 503)
    assert.equal(unscreenable.headers.get('retry-after'), '30')
    assert.deepEqual(await unscreenable.json(), { error: 'This node cannot attest deposits right now. Try another node.', code: 'ATTESTATION_UNAVAILABLE', kind: 'unscreenable' })
    // Funds newer than the reading, or a failed read: the same 503 family, with the reading's own retry time.
    outcome = 'unavailable'
    const unavailable = await post('/deposit-attestation', request)
    assert.equal(unavailable.status, 503)
    assert.equal(unavailable.headers.get('retry-after'), '10')
    assert.equal((await unavailable.json()).kind, 'screening_unavailable')
    // A check that does not end is answered at the deadline, and its client's place is held until it ends (one at a time here).
    outcome = 'never'
    const slow = post('/deposit-attestation', request)
    await new Promise(resolve => setTimeout(resolve, 50))
    const crowded = await post('/deposit-attestation', request)
    assert.equal(crowded.status, 503)
    assert.equal(crowded.headers.get('retry-after'), '10')
    const late = await slow
    assert.equal(late.status, 503)
    assert.equal((await late.json()).kind, 'screening_unavailable')
    // A flagged depositor is refused before any source is read.
    outcome = 'pass'
    asked.length = 0
    verdict = 'flagged'
    assert.equal((await post('/deposit-attestation', request)).status, 403)
    assert.deepEqual(asked, [])
    // Degraded mode keeps today's rules: a source is never screened on a degraded basis, so the check is not run and the mark is signed.
    verdict = 'degraded'
    const marked = await (await post('/deposit-attestation', { ...request, commitment: '0'.repeat(63) + '2' })).json()
    assert.equal(marked.degraded, true)
    assert.deepEqual(asked, [])
    const seen = counters()
    assert.equal(seen['attestation.source_check.skipped_degraded'], 1)
    assert.deepEqual([seen['attestation.outcome.source_flagged'], seen['attestation.outcome.source_unscreenable'], seen['attestation.outcome.source_unavailable'],
      seen['attestation.outcome.signed'], seen['attestation.outcome.signed_degraded']], [1, 1, 2, 1, 1])
  } finally { await close() }
  // Without a check (a node without a funding-source reader) deposit attestations keep the rules they had.
  const plain = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor', attestationKey: key,
    attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'), height: async () => 28_000_000, signers: signerAddresses,
  }))
  try { assert.equal((await plain.post('/deposit-attestation', request)).status, 200) } finally { await plain.close() }
})

test('every node route answers CORS for the site origin with the service\'s own CORS settings', async () => {
  // The same middleware and settings as src/api.ts.
  const cors = require('cors') as (options: Record<string, unknown>) => express.RequestHandler
  const { parseCorsOrigins } = require('../security') as typeof import('../security')
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const app = express()
  app.use(express.json({ limit: '128kb' }))
  app.use(cors({ origin: parseCorsOrigins('https://ruji.redacted.money'), exposedHeaders: ['Retry-After'] }))
  mountNodeRoutes(app, createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'),
    height: async () => 28_000_000, signers: signerAddresses,
  }))
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const preflight = await fetch(`${base}/deposit-attestation`, { method: 'OPTIONS', headers: {
      origin: 'https://ruji.redacted.money', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type',
    } })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://ruji.redacted.money')
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/)
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /content-type/i)
    const posted = await fetch(`${base}/deposit-attestation`, { method: 'POST',
      headers: { origin: 'https://ruji.redacted.money', 'content-type': 'application/json' },
      body: JSON.stringify({ depositor, amount: { denom: 'rune', amount: '1' }, commitment: '0'.repeat(63) + '1' }) })
    assert.equal(posted.status, 200)
    assert.equal(posted.headers.get('access-control-allow-origin'), 'https://ruji.redacted.money')
    const info = await fetch(`${base}/node`, { headers: { origin: 'https://ruji.redacted.money' } })
    assert.equal(info.headers.get('access-control-allow-origin'), 'https://ruji.redacted.money')
    const foreign = await fetch(`${base}/node`, { headers: { origin: 'https://evil.example' } })
    assert.equal(foreign.headers.get('access-control-allow-origin'), null)
  } finally { server.close(); await once(server, 'close') }
})

// --- assembly -------------------------------------------------------------------------

const kEnv = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PREFIX: 'thor', REDACTED_NODE_MODE: 'k', REDACTED_NODE_OPERATOR: operator, REDACTED_NODE_ATTESTATION_KEY: '0'.repeat(63) + '9', REDACTED_RELAYER_GAS_PRICE: '0rune',
  REDACTED_SCREENING_STATE_DIR: '/var/lib/redacted-node/screening', REDACTED_SCREENING_MIDGARD_URL: 'https://midgard.example',
  REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_SCREENING_OPERATOR_HOSTS: 'midgard.example,rpc.example', ...overrides,
})
const noFunding: FundingSourceReader = {
  sources: async subwallet => ({ subwallet, height: 1, balances: new Map<string, bigint>(), flow: {
    subwallet, height: 1, traced: [subwallet], unfollowed: [], events: [], balances: new Map([[subwallet, new Map<string, bigint>()]]), slack: new Map(),
  } }),
  knownRoot: async () => true,
}

test('D10: the admission crank is on by default in K mode and its timing is bounded', () => {
  const defaults = parseV2NodeConfig(kEnv())!
  assert.deepEqual([defaults.admissionCrank, defaults.admissionCheckMs], [true, 30_000])
  const off = parseV2NodeConfig(kEnv({ REDACTED_NODE_ADMISSION_CRANK: 'false', REDACTED_NODE_ADMISSION_CHECK_MS: '5000' }))!
  assert.deepEqual([off.admissionCrank, off.admissionCheckMs], [false, 5_000])
  for (const env of [{ REDACTED_NODE_ADMISSION_CRANK: 'yes' }, { REDACTED_NODE_ADMISSION_CHECK_MS: '4999' }, { REDACTED_NODE_ADMISSION_CHECK_MS: '600001' }]) {
    assert.throws(() => parseV2NodeConfig(kEnv(env)), /Invalid REDACTED_NODE_ADMISSION/, JSON.stringify(env))
  }
})

test('D10b: reject votes are sent from a linked relayer account by default; the operator key is loaded only for the operator sender', () => {
  const defaults = parseV2NodeConfig(kEnv())!
  assert.deepEqual([defaults.rejectVoteSender, defaults.rejectCheckMs, defaults.rejectRescreenMs, defaults.operatorKeyHex],
    ['relayer', 60_000, 600_000, undefined])
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: '' }))!.rejectVoteSender, 'relayer')
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: 'off' }))!.rejectVoteSender, 'off')
  const operatorKey = 'a'.repeat(64)
  const byOperator = parseV2NodeConfig(kEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: 'operator', REDACTED_NODE_OPERATOR_KEY: operatorKey,
    REDACTED_NODE_REJECT_CHECK_MS: '10000', REDACTED_NODE_REJECT_RESCREEN_MS: '60000' }))!
  assert.deepEqual([byOperator.rejectVoteSender, byOperator.operatorKeyHex, byOperator.rejectCheckMs, byOperator.rejectRescreenMs],
    ['operator', operatorKey, 10_000, 60_000])
  // Launch kit N1: the operator key never sits on the server unless the operator chose it as the sender.
  for (const sender of ['', 'relayer', 'off']) {
    assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: sender, REDACTED_NODE_OPERATOR_KEY: operatorKey })),
      /operator key is only loaded with REDACTED_NODE_REJECT_VOTE_SENDER=operator/, sender)
  }
  for (const key of [undefined, '', 'A'.repeat(64), 'a'.repeat(63)]) {
    assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: 'operator', ...(key === undefined ? {} : { REDACTED_NODE_OPERATOR_KEY: key }) })),
      /needs the operator key credential/, String(key))
  }
  for (const env of [{ REDACTED_NODE_REJECT_VOTE_SENDER: 'dao' }, { REDACTED_NODE_REJECT_CHECK_MS: '9999' }, { REDACTED_NODE_REJECT_RESCREEN_MS: '59999' },
    { REDACTED_NODE_REJECT_RESCREEN_MS: '86400001' }]) {
    assert.throws(() => parseV2NodeConfig(kEnv(env)), /Invalid REDACTED_NODE_REJECT/, JSON.stringify(env))
  }
})

test('user-priced contracts: the node reads the list of the release unless REDACTED_USER_PRICED_CONTRACTS_FILE names the operator\'s own in its place, and starts only with a list it understands', () => {
  const release = parseV2NodeConfig(kEnv())!.screening.userPriced
  assert.deepEqual([release.source, release.entries.map(entry => entry.name), [...release.claimEvents]], ['release', ['Rujira FIN limit orders'], [['wasm-rujira-fin/order.withdraw', 'owner']]])
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_USER_PRICED_CONTRACTS_FILE: '' }))!.screening.userPriced.source, 'release')
  const dir = mkdtempSync(join(tmpdir(), 'redacted-user-priced-config-'))
  try {
    const file = join(dir, 'user-priced.json')
    const book = toBech32('thor', new Uint8Array(32).fill(7))
    writeFileSync(file, JSON.stringify({ format: 1, userPriced: [{ name: 'Another book', addresses: [book] }] }), { mode: 0o600 })
    const own = parseV2NodeConfig(kEnv({ REDACTED_USER_PRICED_CONTRACTS_FILE: file }))!.screening.userPriced
    // The operator's file replaces the list: FIN's claim event is not read from the release any more.
    assert.deepEqual([own.source, own.entries.map(entry => [entry.name, entry.addresses]), [...own.claimEvents]], ['operator', [['Another book', [book]]], []])
    // The list of a test chain is read with its own address prefix (PREFIX).
    const testBook = toBech32('cosmwasm', new Uint8Array(32).fill(7))
    writeFileSync(file, JSON.stringify({ format: 1, userPriced: [{ name: 'A test book', addresses: [testBook] }] }), { mode: 0o600 })
    assert.equal(parseV2NodeConfig(kEnv({ PREFIX: 'cosmwasm', REDACTED_NODE_OPERATOR: toBech32('cosmwasm', new Uint8Array(20).fill(1)),
      REDACTED_USER_PRICED_CONTRACTS_FILE: file }))!.screening.userPriced.entries[0].addresses[0], testBook)
    // A file the node does not understand, or may not trust, stops it: fixed text with the setting's name, shown at start.
    for (const [what, content, mode] of [['a list that names nothing', '{"format":1,"userPriced":[{"name":"x"}]}', 0o600], ['no JSON', 'x', 0o600],
      ['a file others can write', JSON.stringify({ format: 1, userPriced: [] }), 0o666]] as Array<[string, string, number]>) {
      writeFileSync(file, content, { mode })
      chmodSync(file, mode)
      assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_USER_PRICED_CONTRACTS_FILE: file })),
        (error: unknown) => error instanceof Error && /^K mode: Invalid REDACTED_USER_PRICED_CONTRACTS_FILE: /.test(error.message) && !error.message.includes(dir), what)
    }
    for (const value of ['relative.json', './user-priced.json']) {
      assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_USER_PRICED_CONTRACTS_FILE: value })), /^Error: K mode: Invalid REDACTED_USER_PRICED_CONTRACTS_FILE: give an absolute path|K mode: Invalid REDACTED_USER_PRICED_CONTRACTS_FILE: give an absolute path/, value)
    }
    assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_USER_PRICED_CONTRACTS_FILE: join(dir, 'missing.json') })), /cannot be read/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('K mode is off unless REDACTED_NODE_MODE=k; its settings are strict', () => {
  assert.equal(parseV2NodeConfig({}), undefined)
  assert.equal(parseV2NodeConfig({ REDACTED_NODE_MODE: '' }), undefined)
  assert.equal(parseV2NodeConfig({ REDACTED_NODE_MODE: 'off', REDACTED_NODE_OPERATOR: 'anything' }), undefined)
  assert.equal(parseV2NodeMode({ REDACTED_NODE_MODE: 'k' }), 'k')
  assert.throws(() => parseV2NodeConfig({ REDACTED_NODE_MODE: 'K' }), /REDACTED_NODE_MODE/)
  const parsed = parseV2NodeConfig(kEnv())!
  assert.equal(parsed.operator, operator)
  assert.equal(parsed.attestationValidityBlocks, 300)
  assert.equal(parsed.heartbeatBlocks, 4_800)
  assert.equal(parsed.screening.strict, false)
  assert.equal(parsed.screening.ozoneUrl, 'https://ozone.redacted.gg/api/screen')
  assert.deepEqual(parsed.screening.reviewedAffiliates, ['rj'])
  assert.equal(parsed.screening.midgardUrl, 'https://midgard.example')
  // Haircut accounting: dust 0.00001 per credit and 0.0001 per day and denomination, per-denomination budgets.
  assert.deepEqual([parsed.screening.dustMaxCredit, parsed.screening.dustMaxPerWindow, parsed.screening.dustWindowBlocks], [1_000n, 10_000n, 14_400])
  assert.deepEqual([parsed.screening.fundingMaxSources, parsed.screening.fundingMaxSubwallets, parsed.screening.fundingMaxTransactions,
    parsed.screening.fundingMaxActions], [128, 16, 5_000, 2_000])
  assert.deepEqual([parsed.shieldableRequestsPerMinute, parsed.shieldableGlobalRequestsPerMinute], [20, 600])
  const noDust = parseV2NodeConfig(kEnv({ REDACTED_SCREENING_DUST_MAX_CREDIT: '0', REDACTED_SCREENING_DUST_MAX_PER_WINDOW: '0' }))!
  assert.deepEqual([noDust.screening.dustMaxCredit, noDust.screening.dustMaxPerWindow], [0n, 0n])
  const localMidgard = parseV2NodeConfig(kEnv({ REDACTED_SCREENING_MIDGARD_URL: 'http://127.0.0.1:8080/', REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP: 'true' }))!
  assert.equal(localMidgard.screening.midgardUrl, 'http://127.0.0.1:8080')
  assert.deepEqual(localMidgard.screening.loopbackHttp, ['REDACTED_SCREENING_MIDGARD_URL'])
  assert.deepEqual(parsed.screening.loopbackHttp, [])
  assert(parsed.screening.chains.includes('BTC'))
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_SCREENING_STRICT: 'true' }))!.screening.strict, true)
  // Pass 14 (D12): the cap of contract payouts is no longer a switch; the old setting is refused, whatever its value.
  for (const value of ['', 'true', 'false']) {
    assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_OWN_FUNDS_ORDERBOOK_GUARD: value })), /REDACTED_OWN_FUNDS_ORDERBOOK_GUARD was removed \(pass 14\)/, value)
  }
  // A return of value to a sanctions-listed sender (G6) is off unless the operator says `1` or `true`.
  assert.equal(parsed.screening.returnToSanctionedSender, false)
  for (const value of ['', '0', 'false']) assert.equal(parseV2NodeConfig(kEnv({ REDACTED_RETURN_TO_SANCTIONED_SENDER: value }))!.screening.returnToSanctionedSender, false, value)
  for (const value of ['1', 'true']) assert.equal(parseV2NodeConfig(kEnv({ REDACTED_RETURN_TO_SANCTIONED_SENDER: value }))!.screening.returnToSanctionedSender, true, value)
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_SCREENING_OZONE_URL: '' }))!.screening.ozoneUrl, undefined)
  for (const [name, value] of [
    ['REDACTED_NODE_OPERATOR', 'thor1invalid'], ['REDACTED_NODE_ATTESTATION_KEY', ''], ['REDACTED_NODE_ATTESTATION_VALIDITY_BLOCKS', '301'],
    ['REDACTED_NODE_HEARTBEAT_BLOCKS', '12001'], ['REDACTED_SCREENING_STRICT', 'yes'], ['REDACTED_SCREENING_STATE_DIR', 'relative'],
    ['REDACTED_SCREENING_OZONE_URL', 'http://ozone.example'], ['REDACTED_SCREENING_CHAINS', 'btc'], ['REDACTED_NODE_RELEASE', 'not-a-commit'],
    ['REDACTED_SCREENING_TX_SEARCH_RPC', 'http://remote.example'], ['REDACTED_SCREENING_MIDGARD_URL', ''],
    ['REDACTED_SCREENING_MIDGARD_URL', 'http://midgard.example'], ['REDACTED_SCREENING_MIDGARD_URL', 'https://user:pw@midgard.example'],
    ['REDACTED_SCREENING_FUNDING_MAX_SUBWALLETS', '65'], ['REDACTED_SCREENING_MIDGARD_MAX_LAG_BLOCKS', '0'],
    ['REDACTED_SCREENING_FUNDING_MAX_SOURCES', '1025'], ['REDACTED_SCREENING_FUNDING_MAX_TRANSACTIONS', '50001'],
    ['REDACTED_SCREENING_DUST_MAX_CREDIT', '-1'], ['REDACTED_SCREENING_DUST_MAX_PER_WINDOW', '999'], ['REDACTED_SCREENING_DUST_WINDOW_BLOCKS', '99'],
    ['REDACTED_NODE_SHIELDABLE_REQUESTS_PER_MINUTE', '0'], ['REDACTED_OWN_FUNDS_ORDERBOOK_GUARD', 'off'], ['REDACTED_RETURN_TO_SANCTIONED_SENDER', 'yes'],
  ]) assert.throws(() => parseV2NodeConfig(kEnv({ [name]: value })), undefined, name)
  assert.throws(() => assertNodeSponsorship(new Set(['withdraw', 'call_subwallet'])), /missing: transfer_to_subwallet,merge_reserve_notes,create_subwallet,shield_from_subwallet/)
  const ozoneKey = loadPrivateKey(generateSigningKey().seedHex).publicKey.spec
  const withSnapshot = parseV2NodeConfig(kEnv({
    REDACTED_SCREENING_SNAPSHOT_URL: 'https://ozone.example/api/v1/snapshot, https://mirror.example/latest.json', REDACTED_SCREENING_SNAPSHOT_SIGNERS: ozoneKey,
  }))!
  assert.deepEqual(withSnapshot.screening.snapshotUrls, ['https://ozone.example/api/v1/snapshot', 'https://mirror.example/latest.json'])
  assert.deepEqual(withSnapshot.screening.snapshotSigners, [ozoneKey])
  assert.equal(withSnapshot.screening.snapshotRefreshMs, 600_000)
  assert.equal(withSnapshot.screening.ozoneSecondOpinion, false)
  assert.deepEqual(parsed.screening.snapshotUrls, [])
  for (const env of [
    { REDACTED_SCREENING_SNAPSHOT_URL: 'http://ozone.example/snapshot', REDACTED_SCREENING_SNAPSHOT_SIGNERS: ozoneKey },
    { REDACTED_SCREENING_SNAPSHOT_URL: 'https://ozone.example/api/v1/snapshot' },
    { REDACTED_SCREENING_SNAPSHOT_URL: 'https://ozone.example/api/v1/snapshot', REDACTED_SCREENING_SNAPSHOT_SIGNERS: 'ozone-signer-key-000000001' },
    { REDACTED_SCREENING_SNAPSHOT_URL: 'https://ozone.example/api/v1/snapshot', REDACTED_SCREENING_SNAPSHOT_SIGNERS: '<OZONE_SNAPSHOT_KEY>' },
  ]) assert.throws(() => parseV2NodeConfig(kEnv(env)), /SNAPSHOT/, JSON.stringify(env))
  assert.deepEqual(parseV2NodeConfig(kEnv({ REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: ozoneKey }))!.screening.ozoneResponseSigners, [ozoneKey])
  assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: '<OZONE_RESPONSE_KEY>' })), /RESPONSE_SIGNERS/)
  // The live API first needs a live API (docs promise).
  assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_SCREENING_OZONE_SECOND_OPINION: 'true', REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: ozoneKey,
    REDACTED_SCREENING_OZONE_URL: '' })), /REDACTED_SCREENING_OZONE_SECOND_OPINION needs REDACTED_SCREENING_OZONE_URL/)
})

test('audit: K mode signs only zero-fee transactions, however the service was started', async context => {
  // Before the fix only the release bootstrap pinned 0rune: `npm run start-api` with REDACTED_NODE_MODE=k paid gas
  // at any configured price for the zero-fee relays K mode must sponsor, and for its heartbeats.
  for (const price of ['0.02rune', '1rune', '0uatom', '', 'rune']) {
    assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_RELAYER_GAS_PRICE: price })), /K mode: REDACTED_RELAYER_GAS_PRICE must be 0rune/, price)
  }
  const unset = kEnv()
  delete unset.REDACTED_RELAYER_GAS_PRICE
  assert.throws(() => parseV2NodeConfig(unset), /K mode: REDACTED_RELAYER_GAS_PRICE must be 0rune/)
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_RELAYER_GAS_PRICE: '0.0rune' }))!.operator, operator)
  // The signer factory refuses too: the last point before any fee is signed.
  mockChain(context, { events: [], signed: [] })
  for (const kSigner of [{ nodeHeartbeat: true }, { screen: async () => undefined }]) {
    await assert.rejects(createCosmjsV2Relayer({ ...config, gasPrice: '0.02rune', ...kSigner }), /K mode: REDACTED_RELAYER_GAS_PRICE must be 0rune/)
    assert.ok(await createCosmjsV2Relayer({ ...config, ...kSigner }))
  }
  // Outside K mode the price is the operator's choice, as before.
  assert.ok(await createCosmjsV2Relayer({ ...config, gasPrice: '0.02rune' }))
})

test('startup: an unlinked signer starts closed and opens once linked; a different digest refuses to start', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-k-'))
  const chain: Chain = { events: [], signed: [] }
  mockChain(context, chain)
  try {
    const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
    const publicKey = toBase64(await attestationPublicKey(key))
    const signerOne = await createCosmjsV2Relayer({ ...config, prefix: 'thor', nodeHeartbeat: true })
    const signerTwo = await createCosmjsV2Relayer({ ...config, prefix: 'thor', privateKey: '0'.repeat(63) + '2', nodeHeartbeat: true })
    const nodeOperator = signerOne.address
    const proxy = toBech32('thor', new Uint8Array(32).fill(3))
    let linkedSecond = false
    let digestOverride: string | undefined
    // D12c: what an earlier build answers to the v3 own-funds query (it ignores the two fields it does not know): its own encoding.
    let ownFundsForm: OwnFundsForm | undefined
    let kNetwork = false
    // The deployed K-launch release (fc6e2dce) ignores the unknown `degraded` field (E2E finding F4).
    let launchIgnoresDegraded = false
    let mimirStrict = 0
    const record = () => ({
      operator: nodeOperator, active: true, status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' },
      attestation_pubkey: publicKey, relayers: [{ address: signerTwo.address, linked: linkedSecond }],
      endpoint: 'https://node.example', registered_height: 1, last_active_height: 27_999_000,
    })
    const K_NETWORK_BUILD = K_NETWORK_REVIEWED_BUILD
    let runningBuild = K_NETWORK_BUILD
    const client = {
      async getHeight() { return 28_000_000 },
      async getContract() { return { codeId: 777 } },
      async getCodeDetails(codeId: number) { assert.equal(codeId, 777); return { checksum: runningBuild.toUpperCase() } },
      async queryContractSmart(_contract: string, query: Record<string, any>) {
        if ('node_registry' in query) return {
          params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 },
          pending_bond_update: null, total_bonded: { denom: 'rune', amount: '1000000000000' }, last_activity_height: 27_999_000,
          emergency_exit_height: 28_099_800, emergency_exit_open: false, max_attestation_validity_blocks: 600,
          max_node_relayers: 16, bond_update_notice_blocks: 14_400,
        }
        if ('node' in query) return query.node.address === nodeOperator || query.node.address === signerTwo.address ? record() : null
        if ('deposit_attestation_digest' in query) {
          const fields = query.deposit_attestation_digest
          // A K-launch contract has no degraded encoding: it refuses the field, or (the deployed
          // release) ignores it and answers the unmarked digest.
          if ('degraded' in fields && !kNetwork && !launchIgnoresDegraded) throw new Error('Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown field `degraded`')
          return { digest: digestOverride ?? toHex(attestationDigest({ chainId: 'thorchain-1', proxyContract: proxy, node: fields.node,
            depositor: fields.depositor, amount: fields.amount, commitment: fields.commitment, expiryHeight: fields.expiry_height,
            degraded: kNetwork && fields.degraded === true })) }
        }
        if ('node_mimir' in query && kNetwork) {
          return { values: [{ key: 'pause_deposits', value: 0 }, { key: 'strict_screening', value: mimirStrict }, { key: 'deposit_cap', value: 0 }],
            min_nodes: 3, deposit_window_blocks: 600, max_deposit_cap: 10_000 }
        }
        if ('deposit_status' in query && kNetwork) {
          return { open: true, emergency_exit_open: false, guardian_paused_until: null, mimir_paused: false,
            strict_screening: mimirStrict === 1, deposit_cap: 0, deposits_in_window: 0, window_blocks: 600 }
        }
        if ('node_reward_pool' in query && kNetwork) return { epoch_blocks: 14_400, current_epoch: 1, pool: [], held: [] }
        // D12c: the pinned build answers its own-funds digest, v3: it names the shield's control nullifier and root (earlier
        // builds have no such query, and the v2 and v1 forms of it do not parse on this one).
        if ('own_funds_attestation_digest' in query && kNetwork) {
          const fields = query.own_funds_attestation_digest
          assert.deepEqual(Object.keys(fields).sort(), ['coins', 'control_nullifier', 'expiry_height', 'node', 'reserve_commitment', 'root', 'subwallet'])
          const asked = { chainId: 'thorchain-1', proxyContract: proxy, node: fields.node, subwallet: fields.subwallet,
            coins: fields.coins, reserveCommitment: fields.reserve_commitment, controlNullifier: fields.control_nullifier, root: fields.root,
            expiryHeight: fields.expiry_height }
          return { digest: ownFundsForm ? ownFundsFormDigest(asked, ownFundsForm) : toHex(ownFundsDigest(asked)) }
        }
        if ('admission_config' in query && kNetwork) {
          return { admission_delay_blocks: 1_200, incident_delay_blocks: 14_400, effective_delay_blocks: 1_200, pending_update: null,
            incident_mode: false, incident_mimir: false, incident_guardian_until: null, admission_paused: false, pending_count: 0,
            next_release_height: null, active_nodes: 1, reject_threshold: 2, max_admissions_per_call: 20, max_reject_reason_bytes: 256,
            update_notice_blocks: 14_400, max_admission_delay_blocks: 14_400, min_incident_delay_blocks: 7_200, max_incident_delay_blocks: 43_200 }
        }
        // D16: the pinned build answers the churn too (the launch parameters, 4,400 blocks before the next churn is due).
        if ('churn_status' in query && kNetwork) {
          return { params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, pending_update: null,
            last_churn_height: 27_990_000, next_churn_height: 28_004_400, due: false, active_nodes: 1, standby_nodes: 0,
            max_active_nodes: 100, max_rotation_exits: 7, max_standby_scan: 64, update_notice_blocks: 14_400, min_target_active: 3,
            min_churn_interval_blocks: 2_400, max_churn_interval_blocks: 201_600, min_ready_window_blocks: 1_200, max_ready_window_blocks: 14_400 }
        }
        throw new Error(`Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant \`${Object.keys(query)[0]}\``)
      },
    }
    const nodeConfig = parseV2NodeConfig(kEnv({ REDACTED_NODE_OPERATOR: nodeOperator, REDACTED_SCREENING_STATE_DIR: dir }))!
    const prepare = (sponsored = relayPolicy.sponsoredActions) => prepareV2Node({
      config: nodeConfig, rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: sponsored, log: () => undefined,
      reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
      fundingSources: noFunding,
    })
    await assert.rejects(prepare(new Set(['withdraw'])), /must sponsor every free relay action/)
    // A configured Ozone snapshot is verified and used (ozone-next's client); no online API needed.
    await prepareV2Node({
      config: parseV2NodeConfig(kEnv({
        REDACTED_NODE_OPERATOR: nodeOperator, REDACTED_SCREENING_STATE_DIR: dir, REDACTED_SCREENING_OZONE_URL: '',
        REDACTED_SCREENING_SNAPSHOT_URL: 'https://ozone.example/api/v1/snapshot', REDACTED_SCREENING_SNAPSHOT_SIGNERS: loadPrivateKey(generateSigningKey().seedHex).publicKey.spec,
      }))!,
      rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: relayPolicy.sponsoredActions, fundingSources: noFunding, log: () => undefined,
      reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
    })
    const logs: string[] = []
    const node = await prepareV2Node({
      config: nodeConfig, rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: relayPolicy.sponsoredActions, log: line => logs.push(line),
      reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
      fundingSources: noFunding,
    })
    digestOverride = 'ab'.repeat(32)
    await assert.rejects(node.start([signerOne, signerTwo]), /attestation digest differs/)
    digestOverride = undefined
    // R14: pinned to the reviewed K-network build; another build refuses to start.
    const pinned = await prepareV2Node({
      config: parseV2NodeConfig(kEnv({ REDACTED_NODE_OPERATOR: nodeOperator, REDACTED_SCREENING_STATE_DIR: dir, REDACTED_NODE_PROXY_CODE_CHECKSUM: K_NETWORK_BUILD }))!,
      rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: relayPolicy.sponsoredActions, log: () => undefined,
      reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
      fundingSources: noFunding,
    })
    runningBuild = 'ab'.repeat(32)
    await assert.rejects(pinned.start([signerOne, signerTwo]), /different code build/)
    runningBuild = K_NETWORK_BUILD
    // The pinned build has node mimir, deposit_status, node_reward_pool and admission_config: an
    // answer that it has none fails the reading, so the node does not start without them (audit).
    await assert.rejects(pinned.start([signerOne, signerTwo]),
      /K mode: the pinned K-network build did not answer node_mimir, deposit_status, node_reward_pool, admission_config, churn_status/)
    kNetwork = true
    // D12c: a contract that answers another encoding of the v3 query (the v1 or v2 digest of an earlier build, or any half-way
    // form) is not this software's: the node refuses to start, and never signs what the contract would read differently.
    for (const form of OWN_FUNDS_FORMS.filter(other => other !== 'v3')) {
      ownFundsForm = form
      await assert.rejects(pinned.start([signerOne, signerTwo]), /^Error: The contract attestation digest differs from this node software \(own-funds encoding\); refusing to start$/, form)
    }
    ownFundsForm = undefined
    // ... and a reader that cannot read a known root at a pinned height would sign without that check: refused at start too.
    const { knownRootAt: _pinned, ...unpinnedReader } = nodeChainReaderFromClient(client as never, { proxyContract: proxy })
    const unpinnedNode = await prepareV2Node({
      config: parseV2NodeConfig(kEnv({ REDACTED_NODE_OPERATOR: nodeOperator, REDACTED_SCREENING_STATE_DIR: dir, REDACTED_NODE_PROXY_CODE_CHECKSUM: K_NETWORK_BUILD }))!,
      rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: relayPolicy.sponsoredActions, log: () => undefined, reader: unpinnedReader,
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
      fundingSources: noFunding,
    })
    await assert.rejects(unpinnedNode.start([signerOne, signerTwo]),
      /^Error: K mode: this node cannot read is_known_root at a pinned height, which own-funds attestations need; refusing to start$/)
    const pinnedRuntime = await pinned.start([signerOne, signerTwo])
    assert.equal(pinnedRuntime.ownFundsAttestations, true, 'D12: the pinned build takes own-funds attestations')
    // The assembled node offers them, and keeps each decision in its screening record.
    const assembled = await serve(pinnedRuntime.router)
    try {
      assert.equal((await (await fetch(`${assembled.base}/node`)).json()).own_funds.version, 2)
      const shieldingSubwallet = toBech32('thor', new Uint8Array(32).fill(9))
      const answer = await assembled.post('/own-funds-attestation', { subwallet: shieldingSubwallet, coins: [{ denom: 'rune', amount: '1' }],
        reserve_commitment: '0'.repeat(63) + '1', control_nullifier: '0'.repeat(63) + '2', root: '0'.repeat(63) + '3' })
      // Nothing in this sub-wallet's (empty) history: nothing of it is its own to return.
      assert.deepEqual([answer.status, (await answer.json()).kind], [403, 'not_own_funds'])
      const recorded = readdirSync(dir).filter(name => name.startsWith('screening-'))
        .flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
        .filter(line => line.own_funds)
      assert.deepEqual(recorded.map(line => [line.address, line.own_funds.outcome, line.own_funds.kind]),
        [[shieldingSubwallet, 'refused', 'not_own_funds']])
    } finally {
      await assembled.close()
      pinnedRuntime.stop()
    }
    // No list of products anywhere: a contract's payout in the sub-wallet's own later call is its own up to what it put in (the quote says so,
    // POST /own-funds-quote), and the same payout in a call the sub-wallet did not start is foreign, through the assembled node.
    const historySubwallet = toBech32('thor', new Uint8Array(32).fill(9))
    const contract = toBech32('thor', new Uint8Array(32).fill(31))
    const at = (height: number) => ({ height, index: 0, event: 0 })
    const historyOf = (ownCall: boolean): FundingSourceReader => ({
      sources: async subwallet => ({ subwallet, height: 100, balances: new Map([['rune', 1_050n]]), flow: {
        subwallet, height: 100, traced: [subwallet], unfollowed: [], balances: new Map([[subwallet, new Map([['rune', 1_050n]])]]), slack: new Map(),
        events: [
          { kind: 'transfer', at: at(10), tx: 'F', scope: '0', from: proxy, to: subwallet, coins: [{ denom: 'rune', amount: 1_000n }], credit: { kind: 'reserve', funding: true } },
          { kind: 'transfer', at: at(20), tx: 'D', scope: '0', from: subwallet, to: contract, coins: [{ denom: 'rune', amount: 1_000n }], debit: { kind: 'contract', product: contract } },
          { kind: 'transfer', at: at(30), tx: 'C', scope: '0', from: contract, to: subwallet, coins: [{ denom: 'rune', amount: 1_050n }],
            credit: { kind: 'external', sources: [{ address: contract, chain: 'THOR' }], via: [], product: contract, ...(ownCall ? { ownCall: true as const } : {}) } },
        ],
      } }),
      knownRoot: async () => true,
    })
    // (Their own state directory: the screening record above is this test's evidence.)
    const ownCallDir = mkdtempSync(join(tmpdir(), 'redacted-k-owncall-'))
    for (const [ownCall, expected] of [[true, [{ denom: 'rune', amount: '1050' }]], [false, []]] as Array<[boolean, unknown]>) {
      const quotingNode = await prepareV2Node({
        config: parseV2NodeConfig(kEnv({ REDACTED_NODE_OPERATOR: nodeOperator, REDACTED_SCREENING_STATE_DIR: ownCallDir, REDACTED_NODE_PROXY_CODE_CHECKSUM: K_NETWORK_BUILD }))!,
        rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
        sponsoredActions: relayPolicy.sponsoredActions, log: () => undefined,
        reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
        provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
        fundingSources: historyOf(ownCall),
      })
      const runtime = await quotingNode.start([signerOne, signerTwo])
      const served = await serve(runtime.router)
      try {
        const quoted = await served.post('/own-funds-quote', { subwallet: historySubwallet })
        assert.deepEqual([quoted.status, (await quoted.json()).own], [200, expected], `the sub-wallet's own call: ${ownCall}`)
      } finally {
        await served.close()
        runtime.stop()
      }
    }
    rmSync(ownCallDir, { recursive: true, force: true })
    kNetwork = false
    assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_NODE_PROXY_CODE_CHECKSUM: 'fc6e2dce' })), /PROXY_CODE_CHECKSUM/)
    // Not ready yet: the service starts closed for the unlinked signer and says why.
    const closed = await node.start([signerOne, signerTwo])
    try {
      assert.equal(closed.relayGate.signerOpen(signerOne.address), true)
      assert.equal(closed.relayGate.signerOpen(signerTwo.address), false)
      assert.match(logs.join('\n'), /starts closed: signer s1 is not the operator or a linked relayer/)
      linkedSecond = true
      await closed.monitor.refresh()
      assert.equal(closed.relayGate.signerOpen(signerTwo.address), true)
    } finally { closed.stop() }
    // K-launch: no degraded encoding and no node mimir: strict only by configuration.
    const launchRuntime = await node.start([signerOne, signerTwo])
    assert.equal(launchRuntime.screener.strict(), false)
    assert.equal(launchRuntime.ownFundsAttestations, false, 'no own-funds digest: none offered')
    launchRuntime.stop()
    // The deployed K-launch release ignores the `degraded` field: the node starts all the same (F4).
    launchIgnoresDegraded = true
    const releaseRuntime = await node.start([signerOne, signerTwo])
    releaseRuntime.stop()
    launchIgnoresDegraded = false
    // Node network (a different contract, so a new process with its own reader):
    // the degraded encoding is checked too, and node mimir can switch strict screening on.
    kNetwork = true
    mimirStrict = 1
    const networkNode = await prepareV2Node({
      config: nodeConfig, rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: relayPolicy.sponsoredActions, log: () => undefined,
      reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
      fundingSources: noFunding,
    })
    const networkRuntime = await networkNode.start([signerOne, signerTwo])
    assert.equal(networkRuntime.screener.strict(), true)
    mimirStrict = 0
    await networkRuntime.monitor.refresh()
    assert.equal(networkRuntime.screener.strict(), false)
    networkRuntime.stop()
    kNetwork = false
    const runtime = await node.start([signerOne, signerTwo])
    try {
      assert.equal(runtime.relayGate.signerOpen(signerTwo.address), true)
      assert.deepEqual(runtime.relayGate.signerStatus(signerTwo.address), { linked: true, active: true })
      // The screening hook screens through Ozone and records the decision.
      await runtime.screen([{ withdraw: { recipient: depositor } }])
      const lines = readdirSync(dir).filter(name => name.startsWith('screening-'))
        .flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
      // (The own-funds lines of the pinned node above share this record directory.)
      const own = lines.filter(line => !line.purposes.includes('withdraw_recipient_twin') &&
        !line.purposes.some((purpose: string) => purpose.startsWith('own_funds')))
      assert.deepEqual(own.map(line => [line.address, line.result, line.basis]), [[depositor, 'clean', 'ozone_online']])
      // No snapshot here: the same key's other encodings were screened online like any address, and recorded.
      assert.deepEqual(lines.filter(line => line.purposes.includes('withdraw_recipient_twin')).map(line => line.address).sort(),
        sameKeyTwins(depositor).filter(twin => twin.chain !== 'BNB').map(twin => twin.address).sort())
    } finally { runtime.stop() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('D16 standby: every route that attests, quotes or reads for a client answers 503 NODE_STANDBY and does nothing; the node serves again once a reading shows it active', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const onStandby = (): NodeSnapshot => snapshotWith({ active: false, standby: true, ready: true,
    signers: signerAddresses.map(address => ({ address, linked: true, active: false })) }, toBase64(publicKey))
  let snapshot = onStandby()
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const touched: string[] = []
  const accounting = {
    account: async () => { touched.push('account'); throw new Error('a node on standby reads nothing') },
    isSubwallet: async () => { touched.push('isSubwallet'); return true },
    knownRoot: async () => { touched.push('knownRoot'); return true },
    dust: { maxCredit: 1_000n, maxPerWindow: 10_000n, windowBlocks: 14_400 },
  } as unknown as ShieldAccounting
  const seen: string[] = []
  const metrics = createRelayMetrics()
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass', seen), height: async () => 28_000_000,
    signers: signerAddresses, requestsPerMinute: 50, shieldableRequestsPerMinute: 50, metrics, accounting,
    ownFunds: { record: () => { touched.push('record') }, knownRoot: async () => { touched.push('root check'); return 'known' } },
  }))
  const subwallet = toBech32('thor', new Uint8Array(32).fill(9))
  const attest = { depositor, amount: { denom: 'rune', amount: '100000000' }, commitment: '0'.repeat(63) + '1' }
  const returned = { subwallet, coins: [{ denom: 'rune', amount: '1' }], reserve_commitment: '0'.repeat(63) + '1', control_nullifier: '0'.repeat(63) + '2', root: '0'.repeat(63) + '3' }
  try {
    const answers = [
      await served.post('/deposit-attestation', attest), await served.post('/own-funds-attestation', returned),
      await served.post('/own-funds-quote', { subwallet }), await fetch(`${served.base}/shieldable?subwallet=${subwallet}`),
      // The earlier prefixed spelling is the same router.
      await served.post(`${LEGACY_ROUTE_PREFIX}/deposit-attestation`, attest),
    ]
    for (const answer of answers) {
      assert.equal(answer.status, 503)
      assert.equal(answer.headers.get('retry-after'), null, 'asking this node again does not help: no Retry-After')
      assert.equal(answer.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await answer.json(), { error: NODE_STANDBY_ERROR, code: 'NODE_STANDBY' })
    }
    // Nothing was screened, read, recorded or signed.
    assert.deepEqual([touched, seen], [[], []])
    const counters = metrics.flush().counters
    assert.deepEqual([counters['attestation.outcome.node_standby'], counters['own_funds.refused.node_standby'], counters['own_funds.quote.refused.node_standby'],
      counters['shieldable.outcome.node_standby']], [2, 1, 1, 1])
    // A request that is no request is still a 400: the node's state is told to a client only through a request it could make.
    assert.equal((await served.post('/deposit-attestation', {})).status, 400)
    assert.equal((await served.post('/own-funds-quote', {})).status, 400)
    assert.equal((await fetch(`${served.base}/shieldable`)).status, 400)
    // Discovery goes on answering: it relays and attests nothing.
    const info = await (await fetch(`${served.base}/node`)).json()
    assert.equal(info.relaying, false)
    assert.equal(info.attestation.available, false)
    assert.equal(info.own_funds.available, false)
    // A churn gave it a slot: the next reading opens it.
    snapshot = snapshotWith({}, toBase64(publicKey))
    await monitor.refresh()
    const attested = await served.post('/deposit-attestation', attest, { 'x-forwarded-for': '10.2.0.1' })
    assert.equal(attested.status, 200)
    assert.deepEqual(Object.keys(await attested.json()), ['node', 'expiry_height', 'signature'])
    assert.equal((await (await fetch(`${served.base}/node`)).json()).relaying, true)
  } finally { await served.close() }
})

test('D16 standby: the service starts on standby, closed to relays and attestations, cranks the churn when it is due, and serves as soon as a reading shows the node active', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-k-standby-'))
  const chain: Chain = { events: [], signed: [] }
  mockChain(context, chain)
  try {
    const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
    const publicKey = toBase64(await attestationPublicKey(key))
    const signerOne = await createCosmjsV2Relayer({ ...config, prefix: 'thor', nodeHeartbeat: true, nodeChurn: true })
    const signerTwo = await createCosmjsV2Relayer({ ...config, prefix: 'thor', privateKey: '0'.repeat(63) + '2', nodeHeartbeat: true, nodeChurn: true })
    const nodeOperator = signerOne.address
    const proxy = toBech32('thor', new Uint8Array(32).fill(3))
    let state: 'standby' | 'active' = 'standby'
    let churnDue = false
    let nodeReads = 0
    const client = {
      async getHeight() { return 28_000_000 },
      async queryContractSmart(_contract: string, query: Record<string, any>) {
        if ('node_registry' in query) return {
          params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 },
          pending_bond_update: null, total_bonded: { denom: 'rune', amount: '1000000000000' }, last_activity_height: 27_999_000,
          emergency_exit_height: 28_099_800, emergency_exit_open: false, max_attestation_validity_blocks: 600,
          max_node_relayers: 16, bond_update_notice_blocks: 14_400,
        }
        if ('node' in query) {
          nodeReads++
          return query.node.address === nodeOperator || query.node.address === signerTwo.address ? {
            operator: nodeOperator, active: state === 'active', standby: state === 'standby', ready: true, active_since: state === 'active' ? 27_990_000 : null,
            status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' }, attestation_pubkey: publicKey,
            relayers: [{ address: signerTwo.address, linked: true }], endpoint: 'https://node.example', registered_height: 1, last_active_height: 27_999_000,
          } : null
        }
        if ('deposit_attestation_digest' in query) {
          const fields = query.deposit_attestation_digest
          return { digest: toHex(attestationDigest({ chainId: 'thorchain-1', proxyContract: proxy, node: fields.node, depositor: fields.depositor,
            amount: fields.amount, commitment: fields.commitment, expiryHeight: fields.expiry_height, degraded: false })) }
        }
        if ('churn_status' in query) {
          return { params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, pending_update: null,
            last_churn_height: churnDue ? 27_985_000 : 27_990_000, next_churn_height: churnDue ? 27_999_400 : 28_004_400, due: churnDue,
            active_nodes: 21, standby_nodes: 1 }
        }
        throw new Error(`Query failed with (6): Error parsing into type redacted_proxy::msg::QueryMsg: unknown variant \`${Object.keys(query)[0]}\``)
      },
    }
    const logs: string[] = []
    const node = await prepareV2Node({
      config: parseV2NodeConfig(kEnv({ REDACTED_NODE_OPERATOR: nodeOperator, REDACTED_SCREENING_STATE_DIR: dir }))!,
      rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: relayPolicy.sponsoredActions, log: line => logs.push(line),
      reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
      provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
      fundingSources: noFunding, churnTiming: { sendJitterMs: 0 },
    })
    // It starts (the startup gate lets a registered node on standby through) and says it stands by, not that it starts closed.
    const runtime = await node.start([signerOne, signerTwo])
    const served = await serve(runtime.router)
    try {
      assert.equal(runtime.monitor.standby(), true)
      for (const signer of [signerOne, signerTwo]) {
        assert.equal(runtime.relayGate.signerOpen(signer.address), false)
        assert.equal(runtime.relayGate.signerClosedReason!(signer.address), 'standby')
        assert.deepEqual(runtime.relayGate.signerStatus(signer.address), { linked: true, active: false })
      }
      assert(logs.some(line => /^Relayer node on standby: /.test(line)))
      assert(!logs.some(line => /starts closed/.test(line)))
      const waiting = await served.post('/deposit-attestation', { depositor, amount: { denom: 'rune', amount: '100000000' }, commitment: '0'.repeat(63) + '1' })
      assert.deepEqual([waiting.status, (await waiting.json()).code], [503, 'NODE_STANDBY'])
      assert.equal((await (await fetch(`${served.base}/node`)).json()).relaying, false)
      // A node on standby cranks the churn too (it is the node that takes a slot): nothing while it is not due, then one message from one signer.
      assert.equal(await runtime.churnCrank!.tick(), 'not_due')
      assert.deepEqual(chain.signed, [])
      churnDue = true
      // The churn changes who is active: the node reads its state at once after its own crank (a churn_status query shows it).
      const readsBefore = nodeReads
      assert.equal(await runtime.churnCrank!.tick(), 'churned')
      await new Promise(resolve => setImmediate(resolve))
      assert(nodeReads > readsBefore, 'the state is read again right after the crank')
      assert.deepEqual(chain.signed, [[{ node: { churn: {} } }]])
      assert.equal(runtime.churnCrank!.status().lastCrank?.dueHeight, 27_999_400)
      // GET /node says where the node stands and shows its crank.
      const discovery = await (await fetch(`${served.base}/node`)).json()
      assert.equal(discovery.status, 'standby')
      assert.deepEqual([discovery.churn.state, discovery.churn.ready, discovery.churn.active_since, discovery.churn.ready_window_blocks], ['standby', true, null, 4_800])
      assert.equal(discovery.churn.crank.last_crank.due_height, 27_999_400)
      assert.match(discovery.churn.crank.last_crank.tx, /^[0-9A-F]{64}$/)
      // A node that is not registered cranks nothing.
      const stranger = await createCosmjsV2Relayer({ ...config, prefix: 'thor', privateKey: '0'.repeat(63) + '7', nodeHeartbeat: true, nodeChurn: true })
      assert.equal(runtime.relayGate.signerStatus(stranger.address), undefined)
      churnDue = false
      // The next reading shows a slot: it serves, with no restart.
      state = 'active'
      await runtime.monitor.refresh()
      assert.equal(runtime.monitor.standby(), false)
      for (const signer of [signerOne, signerTwo]) assert.equal(runtime.relayGate.signerOpen(signer.address), true)
      assert((await served.post('/deposit-attestation', { depositor, amount: { denom: 'rune', amount: '100000000' }, commitment: '0'.repeat(63) + '1' })).status === 200)
      assert(logs.some(line => /^Relayer node is active: a churn gave it a slot/.test(line)))
    } finally {
      await served.close()
      runtime.stop()
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('D16 GET /node: status says active or standby, and churn shows the state, ready, active_since, the next churn, the last move and this node\'s last crank', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const churnStatus = (overrides: Record<string, unknown> = {}) => ({
    params: { target_active: 21, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, pending_update: null, last_churn_height: 27_990_000,
    next_churn_height: 28_004_400, due: false, active_nodes: 21, standby_nodes: 3, ...overrides,
  })
  const linkedOnly = signerAddresses.map(address => ({ address, linked: true, active: false }))
  const onStandby = () => snapshotWith({ active: false, standby: true, ready: true, churn: churnStatus(), signers: linkedOnly }, toBase64(publicKey))
  let snapshot = onStandby()
  // The latest churn's event, by the height asked: at 27,990,000 this node went out as the lowest-stake member; at 28,004,400 it came in.
  const events = new Map<number, ChurnEvent>([
    [27_990_000, { cause: 'crank', height: 27_990_000, in: [toBech32('thor', new Uint8Array(20).fill(5))], out: [{ operator, reason: 'lowest_stake' }] }],
    [28_004_400, { cause: 'crank', height: 28_004_400, in: [operator], out: [] }],
  ])
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 600_000, initial: snapshot, churnEvent: async height => events.get(height) })
  monitor.start()
  const crank = { status: () => ({ failures: 0, inFlight: false, lastCrank: { at: Date.UTC(2026, 9, 2, 10, 0, 0), dueHeight: 27_990_000, transactionHash: 'AB'.repeat(32) } }) }
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'), height: async () => 28_000_000,
    signers: signerAddresses, churn: { crank },
  }))
  const info = async () => (await fetch(`${served.base}/node`)).json()
  try {
    await new Promise(resolve => setImmediate(resolve))
    // On standby: registered, waiting, ready; it left at the last churn and says why.
    let shown = await info()
    assert.equal(shown.status, 'standby')
    assert.equal(shown.node_status, 'active')
    assert.equal(shown.relaying, false)
    assert.deepEqual(shown.churn, {
      state: 'standby', ready: true, active_since: null, next_churn_height: 28_004_400, due: false, ready_window_blocks: 4_800,
      last_move: { height: 27_990_000, to: 'standby', reason: 'lowest_stake' },
      crank: { last_crank: { due_height: 27_990_000, at: '2026-10-02T10:00:00.000Z', tx: 'AB'.repeat(32) } },
    })
    assert.deepEqual(shown.signers, signerAddresses.map(address => ({ address, linked: true, active: false })))
    // A churn gave it a slot: the next reading shows it active since that height, and the move in.
    snapshot = snapshotWith({ ready: true, activeSince: 28_004_400, churn: churnStatus({ last_churn_height: 28_004_400, next_churn_height: 28_018_800 }) }, toBase64(publicKey))
    await monitor.refresh()
    await new Promise(resolve => setImmediate(resolve))
    shown = await info()
    assert.equal(shown.status, 'active')
    assert.deepEqual(shown.churn, {
      state: 'active', ready: true, active_since: 28_004_400, next_churn_height: 28_018_800, due: false, ready_window_blocks: 4_800,
      last_move: { height: 28_004_400, to: 'active' },
      crank: { last_crank: { due_height: 27_990_000, at: '2026-10-02T10:00:00.000Z', tx: 'AB'.repeat(32) } },
    })
    // A move the monitor remembers that no longer describes the node (it joined later, at a churn it could not read) is not shown.
    snapshot = snapshotWith({ ready: false, activeSince: 28_100_000, churn: churnStatus({ due: true }) }, toBase64(publicKey))
    await monitor.refresh()
    shown = await info()
    assert.deepEqual([shown.churn.state, shown.churn.ready, shown.churn.active_since, shown.churn.due, shown.churn.last_move], ['active', false, 28_100_000, true, undefined])
    // A registered node that is neither (below the minimum stake, unbonding) is inactive and not in the rotation; so is none registered.
    snapshot = snapshotWith({ active: false, standby: false, ready: false, churn: churnStatus() }, toBase64(publicKey))
    await monitor.refresh()
    shown = await info()
    assert.deepEqual([shown.status, shown.churn], ['inactive', undefined])
    snapshot = snapshotWith({ active: false, standby: false, registered: false, status: 'unregistered', churn: churnStatus() }, toBase64(publicKey))
    await monitor.refresh()
    shown = await info()
    assert.deepEqual([shown.status, shown.churn], ['unregistered', undefined])
    // A build without churn says nothing of it, and an active node is as it was.
    snapshot = snapshotWith({}, toBase64(publicKey))
    await monitor.refresh()
    shown = await info()
    assert.deepEqual([shown.status, shown.churn], ['active', undefined])
    // Without a reading nothing is known.
    const none = await serve(createV2NodeRouter({
      chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
      attestationKey: key, attestationPublicKey: publicKey, monitor: createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000 }),
      screener: fakeScreener(() => 'pass'), height: async () => 28_000_000, signers: signerAddresses, churn: { crank },
    }))
    try {
      const unknown = await (await fetch(`${none.base}/node`)).json()
      assert.deepEqual([unknown.status, unknown.churn], ['unknown', undefined])
    } finally { await none.close() }
    // Nothing the chain does not show: a node that never cranked says so.
    const quiet = await serve(createV2NodeRouter({
      chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
      attestationKey: key, attestationPublicKey: publicKey, monitor: createNodeMonitor({ read: async () => onStandby(), intervalMs: 15_000, graceMs: 60_000, initial: onStandby() }),
      screener: fakeScreener(() => 'pass'), height: async () => 28_000_000, signers: signerAddresses,
      churn: { crank: { status: () => ({ failures: 0, inFlight: false }) } },
    }))
    try {
      const idle = await (await fetch(`${quiet.base}/node`)).json()
      assert.deepEqual(idle.churn, { state: 'standby', ready: true, active_since: null, next_churn_height: 28_004_400, due: false, ready_window_blocks: 4_800,
        crank: { last_crank: null } })
    } finally { await quiet.close() }
  } finally {
    monitor.stop()
    await served.close()
  }
})

test('the digest self-check: a contract that refuses or ignores the degraded field has no degraded encoding (F4)', async () => {
  const proxy = toBech32('thor', new Uint8Array(32).fill(3))
  const local = (fields: Record<string, any>, degraded: boolean) => toHex(attestationDigest({
    chainId: 'thorchain-1', proxyContract: proxy, node: fields.node, depositor: fields.depositor, amount: fields.amount,
    commitment: fields.commitment, expiryHeight: fields.expiryHeight, degraded,
  }))
  const readerFor = (answer: (fields: Record<string, any>) => string) => ({
    height: async () => 28_000_000,
    digest: async (fields: Record<string, any>) => answer(fields),
  }) as never
  const check = (reader: never) => assertLiveAttestationDigest({ reader, chainId: 'thorchain-1', proxyContract: proxy, operator, denom: 'rune' })
  // K-launch as deployed (fc6e2dce): the unknown field is ignored, the unmarked digest answered.
  assert.equal(await check(readerFor(fields => local(fields, false))), false)
  // A contract that refuses the field.
  assert.equal(await check(readerFor(fields => {
    if (fields.degraded) throw new Error('Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown field `degraded`')
    return local(fields, false)
  })), false)
  // k-network: the degraded domain.
  assert.equal(await check(readerFor(fields => local(fields, fields.degraded === true))), true)
  // Anything else still refuses to start.
  await assert.rejects(check(readerFor(fields => (fields.degraded ? 'ab'.repeat(32) : local(fields, false)))), /degraded encoding/)
  await assert.rejects(check(readerFor(() => 'ab'.repeat(32))), /differs from this node software; refusing to start/)
  await assert.rejects(check(readerFor(fields => {
    if (fields.degraded) throw new Error('rpc down')
    return local(fields, false)
  })), /rpc down/)
})

test('D12c self-check: the contract\'s v3 own-funds digest must be this software\'s; a build without the query offers none, the pinned build must have it', async () => {
  const proxy = toBech32('thor', new Uint8Array(32).fill(3))
  const local = (fields: Record<string, any>) => toHex(ownFundsDigest({ chainId: 'thorchain-1', proxyContract: proxy, node: fields.node,
    subwallet: fields.subwallet, coins: fields.coins, reserveCommitment: fields.reserveCommitment, controlNullifier: fields.controlNullifier,
    root: fields.root, expiryHeight: fields.expiryHeight }))
  const unknown = () => { throw new Error('Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant `own_funds_attestation_digest`') }
  const readerFor = (answer?: (fields: Record<string, any>) => string) => ({
    height: async () => 28_000_000,
    ...(answer ? { ownFundsDigest: async (fields: Record<string, any>) => answer(fields) } : {}),
  }) as never
  const check = (reader: never, required = false) =>
    assertLiveOwnFundsDigest({ reader, chainId: 'thorchain-1', proxyContract: proxy, operator, denom: 'rune', required })
  assert.equal(await check(readerFor(local)), true)
  assert.equal(await check(readerFor(local), true), true)
  // A build before D12 answers it has no such query: no own-funds attestations; the pinned build must answer.
  assert.equal(await check(readerFor(unknown)), false)
  await assert.rejects(check(readerFor(unknown), true), /K mode: the pinned K-network build did not answer own_funds_attestation_digest/)
  assert.equal(await check(readerFor()), false)
  await assert.rejects(check(readerFor(), true), /did not answer own_funds_attestation_digest/)
  // Another encoding, or a failed read, refuses to start (the fixed text the service prints on stderr).
  await assert.rejects(check(readerFor(() => 'ab'.repeat(32))),
    /^Error: The contract attestation digest differs from this node software \(own-funds encoding\); refusing to start$/)
  await assert.rejects(check(readerFor(() => { throw new Error('rpc down') })), /rpc down/)
  // What it asks, in the v3 form: any valid address as the sub-wallet (the operator's), one coin of the bond denomination, and the
  // published vectors' commitment 1, control nullifier 2 and root 3, at the height.
  let asked: Record<string, any> | undefined
  await check(readerFor(fields => { asked = fields; return local(fields) }))
  assert.deepEqual(asked, { node: operator, subwallet: operator, coins: [{ denom: 'rune', amount: '1' }],
    reserveCommitment: '0'.repeat(63) + '1', controlNullifier: '0'.repeat(63) + '2', root: '0'.repeat(63) + '3', expiryHeight: 28_000_000 })
  // Every earlier or half-way encoding of those fields, as a contract that has it would answer them: the v2 digest of
  // the D12b build (it takes no root), the v1 digest of the D12 build (neither field) and the four half-way forms of the
  // contract's negative vectors. Each is another digest than this software's, so the node does not start.
  const fields = { node: operator, subwallet: operator, coins: [{ denom: 'rune', amount: '1' }], reserveCommitment: '0'.repeat(63) + '1',
    controlNullifier: '0'.repeat(63) + '2', root: '0'.repeat(63) + '3', expiryHeight: 28_000_000 }
  const form = (fieldsAsked: Record<string, any>, name: OwnFundsForm) => ownFundsFormDigest({ chainId: 'thorchain-1', proxyContract: proxy, node: fieldsAsked.node,
    subwallet: fieldsAsked.subwallet, coins: fieldsAsked.coins, reserveCommitment: fieldsAsked.reserveCommitment, controlNullifier: fieldsAsked.controlNullifier,
    root: fieldsAsked.root, expiryHeight: fieldsAsked.expiryHeight }, name)
  assert.equal(form(fields, 'v3'), local(fields), 'the independent v3 encoding is this software\'s')
  for (const name of OWN_FUNDS_FORMS.filter(other => other !== 'v3')) {
    assert.notEqual(form(fields, name), local(fields), name)
    for (const required of [false, true]) {
      await assert.rejects(check(readerFor(asked => form(asked, name)), required),
        /^Error: The contract attestation digest differs from this node software \(own-funds encoding\); refusing to start$/, `${name} ${required}`)
    }
  }
  // A contract that refuses the v3 query form (an earlier build that rejects the two fields it does not know) has no v3 digest to
  // compare: no own-funds attestations are offered, and the pinned build must answer it. Never a match.
  const refuses = () => { throw new Error('Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown field `root`') }
  assert.equal(await check(readerFor(refuses)), false)
  await assert.rejects(check(readerFor(refuses), true), /K mode: the pinned K-network build did not answer own_funds_attestation_digest/)
})

test('a node without a snapshot that cannot reach Ozone publishes "unavailable" and sends no heartbeat until Ozone answers (F3)', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-k-'))
  const chain: Chain = { events: [], signed: [] }
  mockChain(context, chain)
  // Ozone on this host: first down (connection refused), then answering.
  let answering = false
  const asked: string[] = []
  const ozone = http.createServer((req, res) => {
    asked.push(new URL(req.url!, 'http://x').searchParams.get('address') ?? '')
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ flagged: false }))
  })
  const closed = http.createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const port = (closed.address() as { port: number }).port
  closed.close()
  await once(closed, 'close')
  try {
    const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
    const publicKey = toBase64(await attestationPublicKey(key))
    const signer = await createCosmjsV2Relayer({ ...config, prefix: 'thor', nodeHeartbeat: true })
    const proxy = toBech32('thor', new Uint8Array(32).fill(3))
    const client = {
      async getHeight() { return 28_000_000 },
      async queryContractSmart(_contract: string, query: Record<string, any>) {
        if ('node_registry' in query) return {
          params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 },
          pending_bond_update: null, total_bonded: { denom: 'rune', amount: '1000000000000' }, last_activity_height: 27_990_000,
          emergency_exit_height: 28_090_800, emergency_exit_open: false, max_attestation_validity_blocks: 600,
          max_node_relayers: 16, bond_update_notice_blocks: 14_400,
        }
        // Idle for 10,000 blocks: a heartbeat is due as soon as the node can serve.
        if ('node' in query) return { operator: signer.address, active: true, status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' },
          attestation_pubkey: publicKey, relayers: [], endpoint: 'https://node.example', registered_height: 1, last_active_height: 27_990_000 }
        if ('deposit_attestation_digest' in query) {
          const fields = query.deposit_attestation_digest
          return { digest: toHex(attestationDigest({ chainId: 'thorchain-1', proxyContract: proxy, node: fields.node, depositor: fields.depositor,
            amount: fields.amount, commitment: fields.commitment, expiryHeight: fields.expiry_height })) }
        }
        throw new Error(`Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant \`${Object.keys(query)[0]}\``)
      },
    }
    const nodeConfig = parseV2NodeConfig(kEnv({
      REDACTED_NODE_OPERATOR: signer.address, REDACTED_SCREENING_STATE_DIR: dir, REDACTED_SCREENING_OZONE_URL: `http://127.0.0.1:${port}/api/screen`,
      REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP: 'true',
    }))!
    const logged: string[] = []
    const node = await prepareV2Node({
      config: nodeConfig, rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
      sponsoredActions: relayPolicy.sponsoredActions, log: line => { logged.push(line) },
      reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }), fundingSources: noFunding,
    })
    // Allowed explicitly, and warned about: whichever local account holds that port is trusted as Ozone.
    assert(logged.includes('Warning: REDACTED_SCREENING_OZONE_URL uses plain http to this host: whichever local account holds that port is trusted as its producer; ' +
      'run the node on a single-tenant host (no untrusted local accounts)'), logged.join('\n'))
    const runtime = await node.start([signer])
    const { base, close } = await serve(runtime.router)
    try {
      // Start waits for the first health check: the first answer is already the true mode.
      const info = await (await fetch(`${base}/node`)).json()
      // Exits are the exception (screener.ts rule 8): with no list at all they still go on, and the node says so.
      assert.deepEqual(info.screening, { mode: 'unavailable', strict: false, online: 'failing', exits: { screened_on: 'nothing', require_fresh: false } })
      assert.equal(info.attestation.available, false)
      assert.equal(await runtime.heartbeat.tick(), 'not_serving')
      assert.deepEqual(chain.signed, [], 'no heartbeat while nothing can be screened')
      // Ozone comes up on that port: the health probe (every 30 s) is replaced here by a direct screening.
      ozone.listen(port, '127.0.0.1')
      await once(ozone, 'listening')
      answering = true
      await runtime.screen([{ withdraw: { recipient: signer.address } }])
      const healthy = await (await fetch(`${base}/node`)).json()
      assert.deepEqual(healthy.screening, { mode: 'ozone', strict: false, online: 'ok', exits: { screened_on: 'live_api', require_fresh: false } })
      assert.equal(await runtime.heartbeat.tick(), 'sent')
      assert.deepEqual(chain.signed, [[{ node: { heartbeat: {} } }]])
      assert(answering && asked.includes(signer.address))
      // A node started while Ozone answers publishes "ozone" at once: start waits for its first health check.
      const fresh = await prepareV2Node({
        config: nodeConfig, rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
        sponsoredActions: relayPolicy.sponsoredActions, log: () => undefined,
        reader: nodeChainReaderFromClient(client as never, { proxyContract: proxy }), fundingSources: noFunding,
      })
      const freshRuntime = await fresh.start([signer])
      const served = await serve(freshRuntime.router)
      try {
        assert.deepEqual((await (await fetch(`${served.base}/node`)).json()).screening,
          { mode: 'ozone', strict: false, online: 'ok', exits: { screened_on: 'live_api', require_fresh: false } })
        // The assembled node answers GET /shieldable with its accounting and settings.
        const subwallet = toBech32('thor', new Uint8Array(32).fill(9))
        assert.deepEqual(await (await fetch(`${served.base}/shieldable?subwallet=${subwallet}`)).json(), {
          subwallet, height: 1, coins: [], dust: { max_credit: '1000', max_per_window: '10000', window_blocks: 14_400 },
        })
      } finally {
        freshRuntime.stop()
        await served.close()
      }
    } finally {
      runtime.stop()
      await close()
    }
  } finally {
    if (ozone.listening) { ozone.closeAllConnections(); ozone.close() }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET /shieldable: per coin the balance, what may be shielded and what is held back and why', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const subwallet = toBech32('thor', new Uint8Array(32).fill(9))
  const flagged = toBech32('thor', new Uint8Array(20).fill(4))
  const clean = toBech32('thor', new Uint8Array(20).fill(5))
  const ada = 'addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x'
  let failure: Error | undefined
  const reading = (): FundingReport => {
    const balances = new Map([['rune', 1_000_500n], ['tcy', 70_000n]])
    return { subwallet, height: 27_999_998, balances: new Map(balances), flow: {
      subwallet, height: 27_999_998, traced: [subwallet], unfollowed: [], balances: new Map([[subwallet, balances]]), slack: new Map(),
      events: [
        { kind: 'transfer', at: { height: 100, index: 0, event: 0 }, tx: 'A', scope: '0', from: clean, to: subwallet,
          coins: [{ denom: 'rune', amount: 1_000_000n }], credit: { kind: 'external', sources: [{ address: clean, chain: 'THOR' }], via: [] } },
        { kind: 'transfer', at: { height: 101, index: 0, event: 0 }, tx: 'B', scope: '0', from: flagged, to: subwallet,
          coins: [{ denom: 'rune', amount: 500n }], credit: { kind: 'external', sources: [{ address: flagged, chain: 'THOR' }], via: [] } },
        { kind: 'payout', at: { height: 102, index: END_BLOCK, event: 0 }, id: 'P', to: subwallet, coins: [{ denom: 'tcy', amount: 70_000n }],
          senders: [{ kind: 'external', address: ada, chains: ['ADA'] }] },
      ],
    } }
  }
  const fundingSources: FundingSourceReader = {
    sources: async () => { if (failure) throw failure; return reading() },
    knownRoot: async () => true,
  }
  let subwalletVerdict: 'pass' | 'flagged' = 'pass'
  const seen: string[] = []
  const screener: Screener = {
    ...fakeScreener(() => subwalletVerdict, seen),
    async verdicts(targets) {
      seen.push(...targets.map(target => `${target.purpose}:${target.address}`))
      return new Map(targets.map(target => [`${target.chain}:${target.address}`,
        target.address === flagged || (target.address === subwallet && subwalletVerdict === 'flagged') ? 'flagged' as const
          : target.chain === 'ADA' ? 'unscreenable' as const : 'clean' as const]))
    },
  }
  const accounting = createShieldAccounting({ screener, fundingSources })
  const logs: unknown[] = []
  const originalWarn = console.warn, originalLog = console.log
  console.warn = (...args) => logs.push(args); console.log = (...args) => logs.push(args)
  const { base, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener, height: async () => 28_000_000, signers: signerAddresses,
    accounting, shieldableRequestsPerMinute: 8,
  }))
  const get = (query: string, headers: Record<string, string> = {}) => fetch(`${base}/shieldable${query}`, { headers })
  try {
    const response = await get(`?subwallet=${subwallet}`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), {
      subwallet, height: 27_999_998,
      coins: [
        { denom: 'rune', balance: '1000500', shieldable: '1000000', held_back: '500', reasons: [{ reason: 'flagged_source', amount: '500' }] },
        { denom: 'tcy', balance: '70000', shieldable: '0', held_back: '70000', reasons: [{ reason: 'unscreenable_source', amount: '70000' }] },
      ],
      dust: { max_credit: '1000', max_per_window: '10000', window_blocks: 14_400 },
    })
    // The sub-wallet itself, then its funding sources, like a shield, then their same-key twins.
    assert.equal(seen[0], `subwallet:${subwallet}`)
    const twinLookups = seen.slice(1).filter(entry => entry.startsWith('subwallet_funding_source_twin:'))
    assert.deepEqual(seen.slice(1).filter(entry => !twinLookups.includes(entry)).sort(), [`subwallet_funding_source:${ada}`,
      `subwallet_funding_source:${clean}`, `subwallet_funding_source:${flagged}`].sort())
    assert(twinLookups.length > 0, 'the same-key twins of the sources were screened')
    for (const query of ['', '?subwallet=thor1nope', `?subwallet=${subwallet}&extra=1`, `?subwallet=${subwallet.toUpperCase()}`]) {
      assert.equal((await get(query, { 'x-forwarded-for': '10.2.0.1' })).status, 400, query)
    }
    // The sub-wallet itself flagged (traced as the recipient of flagged value, say): everything in it is held back, each coin shieldable 0 with the
    // reason `flagged_source` (the UI shows it); its funding sources are not even asked about.
    subwalletVerdict = 'flagged'
    seen.length = 0
    const held = await get(`?subwallet=${subwallet}`, { 'x-forwarded-for': '10.2.0.2' })
    assert.equal(held.status, 200)
    assert.deepEqual(await held.json(), {
      subwallet, height: 27_999_998,
      coins: [
        { denom: 'rune', balance: '1000500', shieldable: '0', held_back: '1000500', reasons: [{ reason: 'flagged_source', amount: '1000500' }] },
        { denom: 'tcy', balance: '70000', shieldable: '0', held_back: '70000', reasons: [{ reason: 'flagged_source', amount: '70000' }] },
      ],
      dust: { max_credit: '1000', max_per_window: '10000', window_blocks: 14_400 },
    })
    assert.deepEqual(seen, [`subwallet:${subwallet}`])
    subwalletVerdict = 'pass'
    failure = new FundingSourcesTooManyError()
    const tooLong = await get(`?subwallet=${subwallet}`, { 'x-forwarded-for': '10.2.0.3' })
    assert.equal(tooLong.status, 403)
    assert.deepEqual(await tooLong.json(), { error: 'This node cannot screen an address this action involves. No transaction was submitted.',
      code: 'SCREENING_REFUSED', kind: 'unscreenable', reason: 'history_too_long' })
    // A history longer than one reading (owner's decision: resume, don't fail): asking again continues it.
    failure = new FundingSourcesInProgressError()
    const inProgress = await get(`?subwallet=${subwallet}`, { 'x-forwarded-for': '10.2.0.5' })
    assert.equal(inProgress.status, 503)
    assert.equal(inProgress.headers.get('retry-after'), '5')
    assert.deepEqual(await inProgress.json(), { error: 'This node cannot account for this sub-wallet right now. Try again shortly.',
      code: 'SHIELDABLE_UNAVAILABLE', kind: 'reading_in_progress' })
    failure = new FundingSourcesUnavailableError('The transaction index does not reach the sub-wallet creation', 'index_incomplete')
    const later = await get(`?subwallet=${subwallet}`, { 'x-forwarded-for': '10.2.0.4' })
    assert.equal(later.status, 503)
    assert.equal(later.headers.get('retry-after'), '30')
    assert.equal((await later.json()).code, 'SHIELDABLE_UNAVAILABLE')
    failure = undefined
    // A reading that takes too long answers 503 (it goes on in the background).
    const hanging = await serve(createV2NodeRouter({
      chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
      attestationKey: key, attestationPublicKey: publicKey, monitor, screener, height: async () => 28_000_000, signers: signerAddresses,
      accounting: createShieldAccounting({ screener, fundingSources: { sources: () => new Promise(() => undefined), knownRoot: async () => true } }),
      shieldableDeadlineMs: 1_000,
    }))
    try {
      const slow = await fetch(`${hanging.base}/shieldable?subwallet=${subwallet}`)
      assert.equal(slow.status, 503)
      assert.equal((await slow.json()).code, 'SHIELDABLE_UNAVAILABLE')
    } finally { await hanging.close() }
    // Rate limited per client (8 a minute here).
    const statuses: number[] = []
    for (let attempt = 0; attempt < 9; attempt++) statuses.push((await get(`?subwallet=${subwallet}`, { 'x-forwarded-for': '10.2.0.9' })).status)
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 429])
  } finally {
    console.warn = originalWarn; console.log = originalLog
    await close()
  }
  // Nothing about a request is logged (no sub-wallet, no client address).
  assert(!JSON.stringify(logs).includes(subwallet) && !/10\.2\.0/.test(JSON.stringify(logs)))
  // Discovery says the node accounts for shields, with its dust settings.
  const discovered = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener, height: async () => 28_000_000, signers: signerAddresses, accounting,
  }))
  try {
    assert.deepEqual((await (await fetch(`${discovered.base}/node`)).json()).shield_accounting,
      { version: 1, dust: { max_credit: '1000', max_per_window: '10000', window_blocks: 14_400 } })
  } finally { await discovered.close() }
  // Without accounting (K mode off, or not wired) the route does not exist.
  const without = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener, height: async () => 28_000_000, signers: signerAddresses,
  }))
  try { assert.equal((await fetch(`${without.base}/shieldable?subwallet=${subwallet}`)).status, 404) } finally { await without.close() }
})

test('the release template\'s screening and node settings parse as K settings', () => {
  const template = JSON.parse(readFileSync(join(__dirname, '../../packaging/runtime.json'), 'utf8')) as { env: Record<string, string> }
  const unfilled: NodeJS.ProcessEnv = { ...template.env, REDACTED_NODE_OPERATOR: operator, REDACTED_NODE_ATTESTATION_KEY: '0'.repeat(63) + '9',
    REDACTED_SCREENING_SNAPSHOT_SIGNERS: loadPrivateKey(generateSigningKey().seedHex).publicKey.spec,
    REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: loadPrivateKey(generateSigningKey().seedHex).publicKey.spec }
  // The operator fills in its own Midgard and tracing RPC (on this host here); the template names neither.
  assert.throws(() => parseV2NodeConfig(unfilled), /MIDGARD_URL|TX_SEARCH_RPC/)
  const env: NodeJS.ProcessEnv = { ...unfilled, REDACTED_SCREENING_MIDGARD_URL: 'http://127.0.0.1:8080', REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP: 'true',
    REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' }
  const parsed = parseV2NodeConfig(env)!
  assert.deepEqual([parsed.screening.dustMaxCredit, parsed.screening.dustMaxPerWindow, parsed.screening.dustWindowBlocks], [1_000n, 10_000n, 14_400])
  assert.deepEqual([parsed.screening.fundingMaxTransactions, parsed.screening.fundingMaxSources, parsed.screening.fundingMaxSubwallets], [5_000, 128, 16])
  assert.deepEqual([parsed.shieldableRequestsPerMinute, parsed.shieldableGlobalRequestsPerMinute], [20, 600])
  assert.deepEqual([parsed.shieldableMaxPendingPerClient, parsed.screening.fundingMaxReadings], [2, 16])
  // The template is snapshot-only: no screened address goes to Ozone's live API while the snapshot is fresh (the live API stays the
  // fallback of a stale or missing snapshot, with its answers signed). The online second opinion is the operator's choice.
  assert.equal(template.env.REDACTED_SCREENING_OZONE_SECOND_OPINION, 'false')
  assert.equal(parsed.screening.ozoneSecondOpinion, false)
  assert.equal(parsed.screening.ozoneUrl, 'https://ozone.redacted.gg/api/screen')
  assert.equal(parsed.screening.ozoneResponseSigners.length, 1)
  // Switched on it asks Ozone's live API about every address, with signed answers only.
  assert.equal(parseV2NodeConfig({ ...env, REDACTED_SCREENING_OZONE_SECOND_OPINION: 'true' })!.screening.ozoneSecondOpinion, true)
  assert.throws(() => parseV2NodeConfig({ ...env, REDACTED_SCREENING_OZONE_SECOND_OPINION: 'true', REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: '' }),
    /K mode: REDACTED_SCREENING_OZONE_SECOND_OPINION needs/)
  assert.equal(parseV2NodeConfig({ ...env, REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: '' })!.screening.ozoneSecondOpinion, false, 'unsigned answers only without it')
  // The template pins the final D16 build (build record D16r, 68c525a: the churn of the active set with the fixes of its review, on top of
  // D12c's own-funds attestation, which names the shield's control note and root), the one K_NETWORK_REVIEWED_BUILD names; the guide names it
  // and the launch bond of the invite-only phase (100 RUNE), never an earlier build (the D12 build 3bf24b6b, the D12b build 337fa80a, the D12c
  // build 236a4256, the D14 build 5d0d4bf4, the D15 build f225ef5a, the D16 build before its review ea39f1f5) or the old 10,000 RUNE.
  assert.equal(K_NETWORK_REVIEWED_BUILD, '75f4397f58d8d46b690291e8189581f13765139cf9ad1e447a6102b8bede446f')
  assert.equal(parsed.proxyCodeChecksum, K_NETWORK_REVIEWED_BUILD)
  const guide = readFileSync(join(__dirname, '../../docs/node-operator.md'), 'utf8')
  assert(guide.includes('(`REDACTED_NODE_PROXY_CODE_CHECKSUM` = `75f4397f…`)') && guide.includes('`75f4397f…446f` in the template'))
  const EARLIER_BUILDS = /43ea82db|2ae83000|3bf24b6b|337fa80a|236a4256|5d0d4bf4|f225ef5a|ea39f1f5/
  assert(!EARLIER_BUILDS.test(guide), 'no earlier build is named as the pin')
  assert(guide.includes('the minimum bond (100 RUNE at launch') && !/10,000 RUNE/.test(guide))
  // No file of the node names an earlier build: the pins move together (the template, the constant, the guides, the schema fixture).
  for (const file of ['../../packaging/runtime.json', '../../.env.example', '../../docs/QUICKSTART.md', '../../README.md', 'node/contract.ts']) {
    assert(!EARLIER_BUILDS.test(readFileSync(join(__dirname, file), 'utf8')), file)
  }
  // The guard sees what it is about: each earlier build's prefix is caught, the pin is not.
  for (const earlier of ['43ea82db', '2ae83000', '3bf24b6b', '337fa80a', '236a4256', '5d0d4bf4', 'f225ef5a', 'ea39f1f5']) {
    assert(EARLIER_BUILDS.test(`pinned ${earlier}…`), earlier)
  }
  assert(!EARLIER_BUILDS.test(K_NETWORK_REVIEWED_BUILD))
  // D13: the proxy's wasm admin is the upgrade timelock, whose address the operator takes from the deployment: the template
  // holds a placeholder for it, never the DAO core's address (which would be the wrong pin).
  assert.equal(template.env.REDACTED_EXPECTED_PROXY_ADMIN, '<TIMELOCK_ADDRESS>')
  assert(!JSON.stringify(template).includes('thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt'), 'the DAO core is no pin')
  assert(guide.includes('`REDACTED_EXPECTED_PROXY_ADMIN`') && /upgrade timelock/.test(guide) && !guide.includes('thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt'))
})

// The earlier spelling of the routes (the same names under LEGACY_ROUTE_PREFIX, undocumented, for the legacy client and the
// live relayer until launch) is the same router: its answers and its limits are the new spelling's.
test('the earlier prefixed spelling of the node routes answers from the same router: one limit for both', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'),
    height: async () => 28_000_000, signers: signerAddresses, requestsPerMinute: 3,
  }))
  try {
    const current = await fetch(`${served.base}/node`)
    const earlier = await fetch(`${served.base}${LEGACY_ROUTE_PREFIX}/node`)
    assert.equal(current.status, 200)
    assert.equal(earlier.status, 200)
    const info = await current.json()
    assert.equal(info.node_operator, operator)
    assert.deepEqual(await earlier.json(), info)
    // Three attestation requests a minute for this client, counted across both spellings.
    const statuses: number[] = []
    for (const path of ['/deposit-attestation', `${LEGACY_ROUTE_PREFIX}/deposit-attestation`, '/deposit-attestation', `${LEGACY_ROUTE_PREFIX}/deposit-attestation`]) {
      statuses.push((await served.post(path, {})).status)
    }
    assert.deepEqual(statuses, [400, 400, 400, 429])
    // A route that does not exist is a 404 in both spellings.
    for (const path of ['/nothing', `${LEGACY_ROUTE_PREFIX}/nothing`, LEGACY_ROUTE_PREFIX]) {
      assert.equal((await fetch(`${served.base}${path}`)).status, 404, path)
    }
  } finally {
    await served.close()
  }
})

test('node routes know a client by its IPv4 address or IPv6 /64 and keep no address past its minute', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] })
  let now = 1_700_000_000_000
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  // The limiter tables: the Maps that receive request times.
  const tables: Map<unknown, unknown>[] = []
  const keys: unknown[] = []
  const original = Map.prototype.set
  Map.prototype.set = function (this: Map<unknown, unknown>, mapKey: unknown, value: unknown) {
    keys.push(mapKey)
    if (Array.isArray(value) && value.every(item => typeof item === 'number') && !tables.includes(this)) tables.push(this)
    return original.call(this, mapKey, value)
  }
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'),
    height: async () => 28_000_000, signers: signerAddresses, requestsPerMinute: 3, clock: () => now,
  }))
  try {
    const statuses: number[] = []
    for (let suffix = 1; suffix <= 4; suffix++) {
      statuses.push((await served.post('/deposit-attestation', {}, { 'x-forwarded-for': `2001:db8:a:b::${suffix}` })).status)
    }
    assert.deepEqual(statuses, [400, 400, 400, 429], 'rotating addresses inside one /64 is one client')
    assert.equal((await served.post('/deposit-attestation', {}, { 'x-forwarded-for': '2001:db8:a:c::1' })).status, 400)
    assert.equal((await served.post('/deposit-attestation', {}, { 'x-forwarded-for': '203.0.113.79' })).status, 400)
    Map.prototype.set = original
    assert(!keys.some(item => typeof item === 'string' && /203\.0\.113|2001:db8/.test(item)), 'only keyed hashes')
    assert(tables.length >= 1 && tables.some(table => table.size === 3))
    // A minute later, without any request, every entry is gone.
    now += 61_000
    context.mock.timers.tick(10_000)
    assert.deepEqual(tables.map(table => table.size), tables.map(() => 0))
  } finally {
    Map.prototype.set = original
    await served.close()
  }
})

test('GET /shieldable readings are bounded in flight, per client and in total, also after their 503 deadline', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const subwallet = (seed: number) => toBech32('thor', new Uint8Array(32).fill(seed))
  // Readings that never end until released: each one keeps running after its caller got 503.
  const started: string[] = []
  const releases: Array<() => void> = []
  const fundingSources: FundingSourceReader = {
    sources: address => {
      started.push(address)
      return new Promise((resolve) => {
        releases.push(() => resolve({ subwallet: address, height: 1, balances: new Map(), flow: {
          subwallet: address, height: 1, traced: [address], unfollowed: [], events: [],
          balances: new Map([[address, new Map<string, bigint>()]]), slack: new Map(),
        } }))
      })
    },
    knownRoot: async () => true,
  }
  const screener = fakeScreener(() => 'pass')
  const accounting = createShieldAccounting({ screener, fundingSources, maxConcurrentReadings: 3 })
  const { base, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener, height: async () => 28_000_000, signers: signerAddresses,
    accounting, shieldableDeadlineMs: 1_000, shieldableMaxPendingPerClient: 2,
  }))
  const get = (seed: number, ip: string) => fetch(`${base}/shieldable?subwallet=${subwallet(seed)}`, { headers: { 'x-forwarded-for': ip } })
  try {
    // One client (one /64): two readings run on after their deadline; a third is refused at once.
    const firstTwo = await Promise.all([get(10, '2001:db8:5::1'), get(11, '2001:db8:5::2')])
    assert.deepEqual(firstTwo.map(response => response.status), [503, 503])
    assert.equal(started.length, 2, 'both readings went on in the background')
    const third = await get(12, '2001:db8:5::3')
    assert.equal(third.status, 503)
    assert.equal(third.headers.get('retry-after'), '10')
    assert.equal((await third.json()).code, 'SHIELDABLE_UNAVAILABLE')
    assert.equal(started.length, 2, 'no reading was started for it')
    // Another client may start one: three in flight, the global bound. A fourth client is refused at once.
    assert.equal((await get(13, '198.51.100.70')).status, 503)
    assert.equal(started.length, 3)
    const saturated = await get(14, '198.51.100.71')
    assert.equal(saturated.status, 503)
    assert.equal(saturated.headers.get('retry-after'), '10')
    assert.equal(started.length, 3, 'the node never runs more readings than its bound')
    // When the readings end their places are free again.
    for (const release of releases.splice(0)) release()
    await new Promise(resolve => setImmediate(resolve))
    releases.length = 0
    const again = get(15, '2001:db8:5::4')
    await new Promise(resolve => setTimeout(resolve, 50))
    for (const release of releases.splice(0)) release()
    assert.equal((await again).status, 200)
  } finally {
    for (const release of releases) release()
    await close()
  }
  assert.throws(() => createShieldAccounting({ screener, fundingSources, maxConcurrentReadings: 0 }), /reading bound/)
})

test('on a degraded basis only a deposit attestation is served (marked); funding transfers, shields and GET /shieldable are refused (node duty 1); exits go on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-degraded-'))
  const now = Date.parse('2026-09-28T12:00:00Z')
  try {
    // The last verified snapshot is two days old and Ozone's online API does not answer: degraded.
    const provider = createOzoneProvider({
      snapshot: staticSnapshotSource({ info: { version: 'v7', createdAt: now - 2 * 86_400_000 }, chains: ['THOR'], flagged: [] }),
      online: { screen: async () => { throw new Error('down') } }, freshSnapshotMs: 86_400_000, clock: () => now,
    })
    const screener = createScreener({ provider, log: createScreeningLog({ dir, clock: () => now }), chains: ['THOR'], strict: () => false, clock: () => now })
    assert.equal(screener.mode(), 'degraded')
    const recipient = toBech32('thor', new Uint8Array(20).fill(8))
    const relay = createRelayScreening({ screener, reviewedAffiliates: ['rj'] })
    // A funding transfer is no exit: it waits for a fresh basis. A withdrawal is one (screener.ts rule 8): no age of the snapshot blocks it.
    await assert.rejects(relay([{ transfer_to_subwallet: { subwallet: recipient } }]), V2ScreeningUnavailableError)
    await relay([{ withdraw: { recipient } }])
    await assert.rejects(screener.verdicts([{ address: recipient, chain: 'THOR', purpose: 'subwallet_funding_source' }]), V2ScreeningUnavailableError)
    const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
    const publicKey = await attestationPublicKey(key)
    const snapshot = snapshotWith({}, toBase64(publicKey))
    const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
    const subwallet = toBech32('thor', new Uint8Array(32).fill(9))
    const { post, base, close } = await serve(createV2NodeRouter({
      chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
      attestationKey: key, attestationPublicKey: publicKey, monitor, screener, height: async () => 28_000_000, signers: signerAddresses,
      degradedAttestations: true, accounting: createShieldAccounting({ screener, fundingSources: noFunding }),
      ownFunds: { record: () => undefined, knownRoot: async () => 'known' },
    }))
    try {
      const attested = await post('/deposit-attestation', { depositor, amount: { denom: 'rune', amount: '5' }, commitment: '0'.repeat(63) + '7' })
      assert.equal(attested.status, 200)
      assert.equal((await attested.json()).degraded, true)
      const shieldable = await fetch(`${base}/shieldable?subwallet=${subwallet}`)
      assert.equal(shieldable.status, 503)
      assert.equal((await shieldable.json()).code, 'SHIELDABLE_UNAVAILABLE')
      // D12: an own-funds attestation never rests on a degraded basis either.
      const own = await post('/own-funds-attestation', { subwallet, coins: [{ denom: 'rune', amount: '1' }], reserve_commitment: '0'.repeat(63) + '7',
        control_nullifier: '0'.repeat(63) + '8', root: '0'.repeat(63) + '9' })
      assert.equal(own.status, 503)
      assert.deepEqual([(await own.json()).kind], ['screening_unavailable'])
    } finally { await close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// --- exits (screener.ts rule 8) -------------------------------------------------------------

test('exits are never blocked by screening freshness: through the relay API a stale snapshot still relays a withdrawal and a Spending exit, still refuses a listed recipient, and no snapshot at all still relays', async context => {
  const chain: Chain = { events: [], signed: [] }
  const hash = mockChain(context, chain)
  const dir = mkdtempSync(join(tmpdir(), 'redacted-exits-'))
  const now = Date.parse('2026-10-01T12:00:00Z')
  const day = 86_400_000
  const recipient = fixture('withdraw').withdraw.recipient as string
  // A node whose last verified snapshot is `snapshotAge` old (none: `undefined`) and whose live Ozone API does not answer.
  const relayed = async (options: { snapshotAge?: number; listed?: boolean; exitsRequireFresh?: boolean }, name: string) => {
    const provider = createOzoneProvider({
      snapshot: options.snapshotAge === undefined ? noSnapshotSource : staticSnapshotSource({
        info: { version: 'v9', createdAt: now - options.snapshotAge }, chains: ['THOR'], flagged: options.listed ? [{ address: recipient, chain: 'THOR' }] : [],
      }),
      online: { screen: async () => { throw new OzoneUnavailableError('network') } }, freshSnapshotMs: day, clock: () => now,
    })
    const screener = createScreener({
      provider, log: createScreeningLog({ dir, clock: () => now }), chains: ['THOR'], strict: () => false, clock: () => now,
      exitsRequireFresh: options.exitsRequireFresh, warn: () => undefined,
    })
    const executor = await createCosmjsV2Relayer({ ...config, readProtocolFeePolicy: async () => feePolicy, readCallFeeQuote: async () => quote('call_subwallet'),
      screen: createRelayScreening({ screener, reviewedAffiliates: ['rj'], addressPrefix: 'cosmwasm' }) })
    const served = await serve(relayRouter(executor))
    const signed = chain.signed.length
    try {
      const response = await served.post('/relay', { relayer_address: executor.address, msg: fixture(name) })
      return { status: response.status, retryAfter: response.headers.get('retry-after'), body: await response.json(), signed: chain.signed.length - signed }
    } finally { await served.close() }
  }
  const relayedOk = { status: 200, retryAfter: null, body: { ok: true, transaction_hash: hash }, signed: 1 }
  const unavailableNow = { status: 503, retryAfter: '30', signed: 0,
    body: { error: 'Address screening is temporarily unavailable. No transaction was submitted.', code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'screening_unavailable' } }
  const refusedFlagged = { status: 403, retryAfter: null, signed: 0,
    body: { error: 'This node cannot serve this action for an address it involves. No transaction was submitted.', code: 'SCREENING_REFUSED', kind: 'flagged' } }
  try {
    // The last verified snapshot is three days old (past the 24 h limit), and Ozone's live API does not answer. Before: 503 for every one of these.
    assert.deepEqual(await relayed({ snapshotAge: 3 * day }, 'withdraw'), relayedOk, 'a stale snapshot still relays a withdrawal to a clean recipient')
    assert.deepEqual(await relayed({ snapshotAge: 3 * day }, 'call_subwallet_bank_send'), relayedOk, 'and a Spending account\'s exit')
    // Funding a Spending account is no exit: it keeps its rule, a fresh basis.
    assert.deepEqual(await relayed({ snapshotAge: 3 * day }, 'transfer_to_subwallet'), unavailableNow)
    // Not even the hard maximum of seven days changes it for an exit.
    assert.deepEqual(await relayed({ snapshotAge: 40 * day }, 'withdraw'), relayedOk)
    // The node's policy stays: a recipient on the last verified list is refused, however old that list is, and nothing is signed.
    assert.deepEqual(await relayed({ snapshotAge: 3 * day, listed: true }, 'withdraw'), refusedFlagged, 'a stale snapshot still refuses a listed recipient')
    assert.deepEqual(await relayed({ snapshotAge: 3 * day, listed: true }, 'call_subwallet_bank_send'), refusedFlagged)
    assert.deepEqual(await relayed({ snapshotAge: 40 * day, listed: true }, 'withdraw'), refusedFlagged)
    // No verified snapshot was ever loaded and Ozone gives no answer: there is no list, and exits still relay; everything else waits.
    assert.deepEqual(await relayed({}, 'withdraw'), relayedOk, 'no snapshot at all still relays a withdrawal')
    assert.deepEqual(await relayed({}, 'call_subwallet_bank_send'), relayedOk)
    assert.deepEqual(await relayed({}, 'transfer_to_subwallet'), unavailableNow)
    // A fresh snapshot is what it always was.
    assert.deepEqual(await relayed({ snapshotAge: 3_600_000 }, 'withdraw'), relayedOk)
    assert.deepEqual(await relayed({ snapshotAge: 3_600_000, listed: true }, 'withdraw'), refusedFlagged)
    // The operator's setting restores the old rule: exits wait for a fresh basis like every relay (503, nothing signed).
    assert.deepEqual(await relayed({ snapshotAge: 3 * day, exitsRequireFresh: true }, 'withdraw'), unavailableNow, 'the strict setting restores the old 503')
    assert.deepEqual(await relayed({ snapshotAge: 3 * day, exitsRequireFresh: true }, 'call_subwallet_bank_send'), unavailableNow)
    assert.deepEqual(await relayed({ exitsRequireFresh: true }, 'withdraw'), unavailableNow)
    assert.deepEqual(await relayed({ snapshotAge: 3_600_000, exitsRequireFresh: true }, 'withdraw'), relayedOk, 'a fresh basis serves it')
    assert.deepEqual(await relayed({ snapshotAge: 3 * day, exitsRequireFresh: true, listed: true }, 'withdraw'), refusedFlagged, 'a flag refuses either way')
    // The record says what each exit rested on, with the snapshot's version and age where there was one.
    const record = createScreeningLog({ dir }).readSince(0)
    const bases = (basis: string) => record.filter(entry => entry.basis === basis)
    assert(bases('exit_stale_snapshot').length >= 4 && bases('exit_stale_snapshot').every(entry => entry.result === 'clean' && entry.snapshotVersion === 'v9' &&
      (entry.snapshotAgeSeconds === 3 * 86_400 || entry.snapshotAgeSeconds === 40 * 86_400)), 'exits on a stale snapshot')
    // A relay is screened twice (the preflight, then the signer queue), and an exit that rests on no fresh basis is never reused from the cache.
    assert(bases('exit_no_snapshot').length === 4 && bases('exit_no_snapshot').every(entry => entry.result === 'clean' && entry.snapshotVersion === undefined), 'exits on no list')
    assert(bases('ozone_snapshot').some(entry => entry.result === 'flagged' && entry.snapshotAgeSeconds === 3 * 86_400), 'a flag on the stale snapshot')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('REDACTED_EXITS_REQUIRE_FRESH_SCREENING is off unless it says 1 or true; the assembled node follows it and says so, on GET /node and at start', async () => {
  const parsed = (value?: string) => parseV2NodeConfig(kEnv(value === undefined ? {} : { REDACTED_EXITS_REQUIRE_FRESH_SCREENING: value }))!.screening.exitsRequireFreshScreening
  assert.equal(parsed(), false)
  for (const value of ['', '0', 'false']) assert.equal(parsed(value), false, value)
  for (const value of ['1', 'true']) assert.equal(parsed(value), true, value)
  for (const value of ['yes', 'TRUE', 'on', '2', 'True']) assert.throws(() => parsed(value), /Invalid REDACTED_EXITS_REQUIRE_FRESH_SCREENING/, value)
  const dir = mkdtempSync(join(tmpdir(), 'redacted-exits-setting-'))
  try {
    const proxy = toBech32('thor', new Uint8Array(32).fill(3))
    const recipient = toBech32('thor', new Uint8Array(20).fill(8))
    // The node has no list at all (no snapshot, and Ozone does not answer).
    const assembled = async (value?: string) => {
      const logs: string[] = []
      const node = await prepareV2Node({
        config: parseV2NodeConfig(kEnv({ REDACTED_SCREENING_STATE_DIR: dir, ...(value === undefined ? {} : { REDACTED_EXITS_REQUIRE_FRESH_SCREENING: value }) }))!,
        rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor', sponsoredActions: relayPolicy.sponsoredActions,
        log: line => logs.push(line), reader: nodeChainReaderFromClient({} as never, { proxyContract: proxy }), fundingSources: noFunding,
        provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => { throw new OzoneUnavailableError('network') } } }),
      })
      return { node, logs }
    }
    const off = await assembled()
    await off.node.screen([{ withdraw: { recipient } }])
    await assert.rejects(off.node.screen([{ transfer_to_subwallet: { subwallet: recipient } }]), V2ScreeningUnavailableError)
    assert.deepEqual(off.node.screener.describe().exits, { screened_on: 'nothing', require_fresh: false })
    assert(!off.logs.some(line => line.includes('REDACTED_EXITS_REQUIRE_FRESH_SCREENING')), 'nothing to say at start')
    assert(off.logs.some(line => line.startsWith('Exits are screened on no Ozone list')), 'said when an exit went on without one')
    const on = await assembled('true')
    await assert.rejects(on.node.screen([{ withdraw: { recipient } }]), V2ScreeningUnavailableError)
    assert.deepEqual(on.node.screener.describe().exits, { screened_on: 'nothing', require_fresh: true })
    assert(on.logs.includes('Relayer node: REDACTED_EXITS_REQUIRE_FRESH_SCREENING is on: withdrawals and other exits wait for a fresh screening basis like every relay, ' +
      'and are refused (503) while the Ozone snapshot is stale or missing'), on.logs.join('\n'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('after a restart the last verified snapshot of a long outage is still the list an exit is screened against, however old its cache is', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-exits-cache-'))
  try {
    const signing = loadPrivateKey(generateSigningKey().seedHex)
    const listed = { code: 'OFAC_SDN', source: 'ofac_sdn', category: 'sanctions' as const, risk: 'severe' as const, text: 'test' }
    const recipient = toBech32('thor', new Uint8Array(20).fill(0x33))
    const day = 86_400_000
    // A verified snapshot from 20 days ago, in the cache the node keeps (the old wiring dropped anything past seven days at load).
    const built = buildSnapshot({
      version: 5, builtAt: new Date(Date.now() - 20 * day).toISOString(), chains: ['THOR'],
      sources: [{ id: 'ofac_sdn', name: 'test', kind: 'sanctions', entries: 1 }], records: [{ key: `thor:${recipient}`, reasons: [listed] }],
    }, signing)
    mkdirSync(join(dir, 'ozone-snapshot'))
    writeFileSync(join(dir, 'ozone-snapshot', 'manifest.json'), JSON.stringify(built.manifest))
    writeFileSync(join(dir, 'ozone-snapshot', 'payload-5.json.gz'), built.payload)
    const config = parseV2NodeConfig(kEnv({
      REDACTED_SCREENING_STATE_DIR: dir, REDACTED_SCREENING_SNAPSHOT_URL: 'https://ozone.example/api/v1/snapshot', REDACTED_SCREENING_SNAPSHOT_SIGNERS: signing.publicKey.spec,
    }))!
    const logs: string[] = []
    // Every mirror is down.
    const source = createNodeSnapshotSource(config.screening, { metrics: createRelayMetrics(), log: line => logs.push(line), fetch: async () => { throw new Error('down') } })!
    await assert.rejects(source.refresh(), /refresh failed/)
    assert.equal(source.info()?.version, '5')
    assert(logs.includes('Ozone snapshot 5 loaded (cache)'), logs.join('\n'))
    const provider = createOzoneProvider({ snapshot: source, freshSnapshotMs: config.screening.snapshotMaxAgeMs })
    const screener = createScreener({
      provider, log: createScreeningLog({ dir }), chains: ['THOR'], strict: () => false, snapshotMaxAgeMs: config.screening.snapshotMaxAgeMs,
      snapshotDegradedMaxAgeMs: config.screening.snapshotDegradedMaxAgeMs, warn: () => undefined,
    })
    const relay = createRelayScreening({ screener, reviewedAffiliates: ['rj'] })
    const clean = toBech32('thor', new Uint8Array(20).fill(0x44))
    await relay([{ withdraw: { recipient: clean } }])
    await assert.rejects(relay([{ withdraw: { recipient } }]), (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged')
    await assert.rejects(relay([{ transfer_to_subwallet: { subwallet: clean } }]), V2ScreeningUnavailableError)
    assert.equal(screener.describe().snapshot?.stale, true)
    assert.deepEqual(screener.describe().exits, { screened_on: 'stale_snapshot', require_fresh: false })
    assert(Math.abs(screener.describe().snapshot!.age_seconds - 20 * 86_400) < 120)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('seven days is the hard maximum for a snapshot, also in configuration', () => {
  const week = String(7 * 86_400_000)
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_SCREENING_SNAPSHOT_DEGRADED_MAX_AGE_MS: week }))!.screening.snapshotDegradedMaxAgeMs, 7 * 86_400_000)
  for (const name of ['REDACTED_SCREENING_SNAPSHOT_DEGRADED_MAX_AGE_MS', 'REDACTED_SCREENING_SNAPSHOT_MAX_AGE_MS']) {
    assert.throws(() => parseV2NodeConfig(kEnv({ [name]: String(7 * 86_400_000 + 1) })), new RegExp(name))
    assert.throws(() => parseV2NodeConfig(kEnv({ [name]: String(30 * 86_400_000) })), new RegExp(name))
  }
  const provider = createOzoneProvider({ snapshot: noSnapshotSource })
  const log = { append() { /* none */ }, readSince: () => [] }
  assert.throws(() => createScreener({ provider, log, chains: [], strict: () => false, snapshotDegradedMaxAgeMs: 8 * 86_400_000 }),
    /Invalid screening settings/)
})

test('a deposit attestation also screens the depositor key\'s other addresses; a listed twin refuses it (audit)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-twins-'))
  try {
    const signing = loadPrivateKey(generateSigningKey().seedHex)
    const listed = { code: 'OFAC_SDN', source: 'ofac_sdn', category: 'sanctions' as const, risk: 'severe' as const, text: 'test' }
    const bytes = (fill: number) => new Uint8Array(20).fill(fill)
    const built = buildSnapshot({
      version: 1, builtAt: new Date(Date.now() - 60_000).toISOString(),
      // The snapshot covers these chains only (not DOGE, which this node screens).
      chains: ['THOR', 'ETH', 'BTC', 'GAIA', 'TRON'],
      sources: [{ id: 'ofac_sdn', name: 'test', kind: 'sanctions', entries: 5 }],
      records: [
        { key: 'evm:0x' + '11'.repeat(20), reasons: [listed] },
        { key: 'btc:' + segwitEncode('bc', 0, bytes(0x22)), reasons: [listed] },
        { key: 'gaia:' + toBech32('cosmos', bytes(0x44)), reasons: [listed] },
        { key: 'thor:' + toBech32('thor', bytes(0x33)), reasons: [listed] },
      ],
    }, signing)
    const client = new OzoneClient({ trustedKeys: [signing.publicKey.spec], manifestUrls: ['http://127.0.0.1:9/manifest'] })
    client.loadFromBytes(built.manifest, built.payload)
    const provider = createOzoneProvider({ snapshot: createOzoneSnapshotSource(client), freshSnapshotMs: 86_400_000 })
    const screener = createScreener({ provider, log: createScreeningLog({ dir }), chains: ['THOR', 'ETH', 'BTC', 'GAIA', 'TRON', 'DOGE'], strict: () => false })
    const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
    const publicKey = await attestationPublicKey(key)
    const snapshot = snapshotWith({}, toBase64(publicKey))
    const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
    const { post, close } = await serve(createV2NodeRouter({
      chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
      attestationKey: key, attestationPublicKey: publicKey, monitor, screener, height: async () => 28_000_000, signers: signerAddresses,
      requestsPerMinute: 100,
    }))
    const attest = (fill: number) => post('/deposit-attestation', {
      depositor: toBech32('thor', bytes(fill)), amount: { denom: 'rune', amount: '100000000' }, commitment: '0'.repeat(63) + '1',
    })
    try {
      // Listed as the key's EVM address, its Bitcoin P2WPKH address, its Cosmos Hub address, and (control) its THORChain one.
      for (const fill of [0x11, 0x22, 0x44, 0x33]) {
        const refused = await attest(fill)
        assert.equal(refused.status, 403, `depositor bytes ${fill.toString(16)}`)
        assert.equal((await refused.json()).code, 'DEPOSITOR_REFUSED')
      }
      // An unlisted key passes: its DOGE twin (a chain the snapshot does not cover) is skipped, not refused.
      const clean = await attest(0x55)
      assert.equal(clean.status, 200)
      const lines = readdirSync(dir).flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
      assert.deepEqual(lines.filter(line => line.chain === 'ETH' && line.address === '0x' + '55'.repeat(20))
        .map(line => [line.result, line.purposes]), [['clean', ['deposit_depositor_twin']]], 'the twin is on record')
      assert(lines.some(line => line.chain === 'DOGE' && line.result === 'unscreenable'), 'the uncovered twin is recorded as unscreenable')
      assert(!lines.some(line => line.chain === 'BNB'), 'BNB is not screened here, so no BNB twin is asked')
    } finally { await close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('audit: GET /node and GET /relayer say who decides outcomes: independent failovers, or REDACTED_RPC alone', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  for (const [failovers, mode] of [[0, 'primary_only'], [2, 'independent_failover']] as const) {
    const { base, close } = await serve(createV2NodeRouter({
      chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
      attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'),
      height: async () => 28_000_000, signers: signerAddresses, independentFailovers: failovers,
    }))
    try {
      assert.deepEqual((await (await fetch(`${base}/node`)).json()).chain_confirmation, { mode, failovers })
    } finally {
      await close()
    }
  }
  for (const outcomeConfirmation of ['primary_only', 'independent_failover'] as const) {
    const executor: V2RelayExecutor = { address: signerAddresses[0], outcomeConfirmation, async relay() { throw new Error('unused') } }
    const { base, close } = await serve(createV2RelayRouter({
      executor, policy: relayPolicy, chainId: 'thorchain-1', proxyContract: config.proxyContract, requestsPerMinute: 30, globalRequestsPerMinute: 300,
    }))
    try {
      assert.equal((await (await fetch(`${base}/relayer`)).json()).outcome_confirmation, outcomeConfirmation)
    } finally {
      await close()
    }
  }
})

test('audit vn35: GET /node reports whether the request itself arrived over https', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const { base, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'),
    height: async () => 28_000_000, signers: signerAddresses,
  }))
  try {
    assert.equal((await (await fetch(`${base}/node`)).json()).https, false, 'plain http, nothing forwarded')
    const secure = await fetch(`${base}/node`, { headers: { 'x-forwarded-proto': 'https' } })
    assert.equal((await secure.json()).https, true)
  } finally {
    await close()
  }
})

test('audit: an attestation\'s base height is bounded by the verified height and time, and by every source; disagreement signs nothing', () => {
  // Verified at height 1,000; one minute later (10 blocks at 6 s): the bound is 1,000 + ceil(10 x 1.1) + 2 = 1,013.
  const verified = { height: 1_000, at: 0 }
  const base = (rpc: number, failovers: number[] = [], failoversConfigured = failovers.length) =>
    attestationBaseHeight({ verified, now: 60_000, rpc, failovers, failoversConfigured })
  assert.deepEqual(base(1_010), { height: 1_010 })
  assert.deepEqual(base(1_013), { height: 1_013 })
  assert.deepEqual(base(1_018), { height: 1_013 }, 'a little ahead of the bound: clamped to it')
  assert.deepEqual(base(1_019), { refused: 'height_disagreement' }, 'far ahead of the time since the verified reading')
  assert.deepEqual(base(1_300), { refused: 'height_disagreement' }, 'an RPC answering true height + 300')
  assert.deepEqual(base(994), { refused: 'height_disagreement' }, 'behind the verified height')
  assert.deepEqual(base(1_010, [1_009, 1_011]), { height: 1_009 }, 'the minimum over REDACTED_RPC and the failovers')
  assert.deepEqual(base(1_010, [1_004]), { refused: 'height_disagreement' }, 'six blocks apart')
  assert.deepEqual(base(1_010, [], 2), { refused: 'height_unconfirmed' }, 'failovers configured, none answered')
})

test('audit: deposit attestations sign only a bounded base height, within the contract\'s validity bound', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  let snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  let rpcHeight = 28_000_000
  let failoverHeights: number[] | Error = [28_000_000]
  const { post, close } = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: toBech32('thor', new Uint8Array(32).fill(3)), operator, addressPrefix: 'thor',
    attestationKey: key, attestationPublicKey: publicKey, monitor, screener: fakeScreener(() => 'pass'), signers: signerAddresses,
    height: async () => rpcHeight,
    failoverHeights: async () => { if (failoverHeights instanceof Error) throw failoverHeights; return failoverHeights },
    independentFailovers: 1, requestsPerMinute: 100,
    // No time passes since the verified reading: the bound is its height + 2.
    clock: () => snapshot.at,
  }))
  const request = (index: number) => ({ depositor, amount: { denom: 'rune', amount: '100000000' }, commitment: index.toString(16).padStart(64, '0') })
  let client = 0
  const attest = async (index: number) => {
    const response = await post('/deposit-attestation', request(index), { 'x-forwarded-for': `10.9.0.${++client}` })
    return { status: response.status, body: await response.json() }
  }
  try {
    assert.equal((await attest(1)).body.expiry_height, 28_000_300)
    // REDACTED_RPC answers a height far ahead (a peer shifting the usable window): refused, nothing signed.
    rpcHeight = 28_001_000
    const shifted = await attest(2)
    assert.equal(shifted.status, 503)
    assert.equal(shifted.body.kind, 'chain_unavailable')
    // A little ahead is clamped to the verified height and the time since (never more than the failovers show).
    rpcHeight = 28_000_004
    failoverHeights = [28_000_003]
    assert.equal((await attest(3)).body.expiry_height, 28_000_002 + 300)
    // The failovers' minimum bounds it; one far behind or none answering signs nothing.
    rpcHeight = 28_000_000
    failoverHeights = [27_999_999]
    assert.equal((await attest(4)).body.expiry_height, 27_999_999 + 300)
    failoverHeights = [27_999_990]
    assert.equal((await attest(5)).status, 503)
    failoverHeights = []
    assert.equal((await attest(6)).status, 503)
    failoverHeights = new Error('down')
    assert.equal((await attest(7)).status, 503)
    // The contract's own max_attestation_validity_blocks caps the expiry too.
    failoverHeights = [28_000_000]
    snapshot = snapshotWith({ registry: { ...snapshotWith().registry, maxAttestationValidityBlocks: 100 } }, toBase64(publicKey))
    await monitor.refresh()
    assert.equal((await attest(8)).body.expiry_height, 28_000_100)
  } finally {
    await close()
  }
})
