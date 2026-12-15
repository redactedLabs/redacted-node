import assert = require('node:assert/strict')
import test = require('node:test')
import http = require('node:http')
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express = require('express')
import { fromBase64, toBase64, toBech32, toHex } from '@cosmjs/encoding'

import fixtures = require('./fixtures/one-rule-fee-policy-dev.json')
import {
  INDEX_MODES, indexInfo, IndexMode, LIGHT_OWN_FUNDS_NO_BASIS_LINE, NODE_LIGHT_CODE, NODE_LIGHT_ERROR, NODE_LIGHT_NO_WINDOW_ERROR,
  NODE_LIGHT_OWN_FUNDS_ERROR, parseIndexMode, PROVIDER_SETTINGS,
} from './indexMode'
import { createRelayMetrics } from './metrics'
import { createV2NodeRouter } from './nodeApi'
import { parseV2NodeConfig } from './nodeConfig'
import { prepareV2Node } from './nodeService'
import { nodeChainReaderFromClient } from './node/chain'
import { attestationDigest, attestationPublicKey, parseAttestationPrivateKey, verifyAttestationSignature } from './node/attestation'
import { createNodeMonitor, NODE_STANDBY_CODE, NodeSnapshot } from './node/state'
import { V2RelayPolicy } from './relayPolicy'
import { createV2RelayRouter, V2RelayNodeGate } from './relayApi'
import { V2RelayExecutor } from './relayer'
import { mountNodeRoutes } from './routes'
import { V2NodeLightError, V2ScreeningRefusedError, V2ScreeningUnavailableError } from './screening/errors'
import { createLazyFundingChain } from './screening/agreeingSources'
import { FundingMidgard, FundingSourceReader } from './screening/fundingSources'
import { createOzoneProvider } from './screening/provider'
import { noSnapshotSource } from './screening/snapshot'
import { Screener } from './screening/screener'
import { createShieldAccounting } from './screening/relayScreening'
import { createSendersAccounting, createSendersSources } from './screening/shieldSenders'
import { createThornodePrices, PoolDepth } from './screening/thornodePrices'
import { emptySwapQueue } from './screening/thornodeSwapQueue'
import { attrs, createdEvent, executeEvent, EXECUTE, fakeTracingChain, messageEvent, signedByEvent, transferEvent } from './testing/fakeFundingChain'

// REDACTED_NODE_INDEX (indexMode.ts): `own` is the node as it was; `providers` signs every deposit attestation degraded and, unless the operator
// says otherwise, offers no own-funds attestation; `none` (a light node) attests no own funds (503 NODE_LIGHT) and screens no shield, unless it has
// a tracing RPC: then it screens a shield by its senders (screening/shieldSenders.ts) and relays it without an own-funds attestation.

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const operator = thor(1)
const signerAddresses = [operator, thor(2)]
const proxy = thor(3, 32)
const depositor = thor(4)
const MODES = ['own', 'providers', 'none'] as const

// --- the settings of each mode ----------------------------------------------------------------------------------------------------------------------

const kEnv = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PREFIX: 'thor', REDACTED_NODE_MODE: 'k', REDACTED_NODE_OPERATOR: operator, REDACTED_NODE_ATTESTATION_KEY: '0'.repeat(63) + '9', REDACTED_RELAYER_GAS_PRICE: '0rune',
  REDACTED_SCREENING_STATE_DIR: '/var/lib/redacted-node/screening', ...overrides,
})
const OWN = {
  REDACTED_SCREENING_MIDGARD_URL: 'https://midgard.example', REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_SCREENING_OPERATOR_HOSTS: 'midgard.example,rpc.example',
}
const PROVIDERS = {
  REDACTED_NODE_INDEX: 'providers',
  REDACTED_PROVIDER_1_TX_SEARCH_RPC: 'https://gateway.liquify.com/chain/thorchain_rpc',
  REDACTED_PROVIDER_1_MIDGARD_URL: 'https://gateway.liquify.com/chain/thorchain_midgard/',
  REDACTED_PROVIDER_2_TX_SEARCH_RPC: 'https://rpc.second-provider.example/thorchain',
  REDACTED_PROVIDER_2_MIDGARD_URL: 'https://midgard.second-provider.example',
}
const NONE = { REDACTED_NODE_INDEX: 'none' }
const parse = (...parts: Array<Record<string, string>>) => parseV2NodeConfig(kEnv(Object.assign({}, ...parts)))!
const refusal = (error: unknown, pattern: RegExp) => error instanceof Error && /^K mode: /.test(error.message) && pattern.test(error.message)

test('the index mode is own unless the setting says providers or none; anything else is refused', () => {
  assert.deepEqual([undefined, '', 'own', 'providers', 'none'].map(value => parseIndexMode(value === undefined ? {} : { REDACTED_NODE_INDEX: value })),
    ['own', 'own', 'own', 'providers', 'none'])
  for (const value of ['Own', 'light', 'provider', 'NONE', ' none', 'full']) assert.throws(() => parseIndexMode({ REDACTED_NODE_INDEX: value }), /^Error: Invalid REDACTED_NODE_INDEX$/, value)
  assert.deepEqual(INDEX_MODES, ['own', 'providers', 'none'])
  // The node that has always run is `own`: its parsed configuration names the operator's own tracing RPC and Midgard, as before.
  const own = parse(OWN)
  assert.deepEqual([own.index.mode, own.index.providers, own.index.ownFunds], ['own', [], true])
  assert.deepEqual([own.screening.txSearchRpc, own.screening.midgardUrl], ['https://rpc.example/', 'https://midgard.example'])
  assert.deepEqual(parse(OWN, { REDACTED_NODE_INDEX: 'own' }).index, own.index)
  assert.throws(() => parse(OWN, { REDACTED_NODE_INDEX: 'light' }), /Invalid REDACTED_NODE_INDEX/)
})

test('own: the operator\'s own tracing RPC and Midgard, as always; the settings of the other modes are refused, never ignored', () => {
  // Own hosts are still required, and a third party's is still refused.
  assert.throws(() => parse({ REDACTED_SCREENING_MIDGARD_URL: 'https://midgard.example' }), /needs REDACTED_SCREENING_TX_SEARCH_RPC/)
  assert.throws(() => parse({ REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example' }), /needs REDACTED_SCREENING_MIDGARD_URL/)
  assert.throws(() => parse(OWN, { REDACTED_SCREENING_OPERATOR_HOSTS: 'midgard.example' }), /must be the operator's own RPC/)
  for (const name of [...PROVIDER_SETTINGS.flatMap(item => [item.rpc, item.midgard]), 'REDACTED_PROVIDERS_OWN_FUNDS']) {
    assert.throws(() => parse(OWN, { [name]: 'https://x.example' }), (error: unknown) => refusal(error, new RegExp(`${name}`)) &&
      /settings? of REDACTED_NODE_INDEX=providers/.test((error as Error).message) && !(error as Error).message.includes('x.example'), name)
  }
  assert.doesNotThrow(() => parse(OWN, { REDACTED_PROVIDER_1_TX_SEARCH_RPC: '', REDACTED_PROVIDERS_OWN_FUNDS: '' }), 'empty is unset')
})

test('providers: two third-party sources on different hosts, https only; nothing is asked at start; own-funds attestations only on the operator\'s say', () => {
  const config = parse(PROVIDERS)
  assert.deepEqual(config.index, { mode: 'providers', ownFunds: false, providers: [
    { rpc: 'https://gateway.liquify.com/chain/thorchain_rpc', midgard: 'https://gateway.liquify.com/chain/thorchain_midgard' },
    { rpc: 'https://rpc.second-provider.example/thorchain', midgard: 'https://midgard.second-provider.example' },
  ] })
  // No tracing RPC or Midgard of the operator's own here, and nothing about plain http to this host.
  assert.deepEqual([config.screening.txSearchRpc, config.screening.midgardUrl, config.screening.operatorHosts, config.screening.loopbackHttp], [undefined, undefined, [], []])
  assert.equal(parse(PROVIDERS, { REDACTED_PROVIDERS_OWN_FUNDS: 'true' }).index.ownFunds, true)
  assert.equal(parse(PROVIDERS, { REDACTED_PROVIDERS_OWN_FUNDS: 'false' }).index.ownFunds, false)
  assert.equal(parse(PROVIDERS, { REDACTED_PROVIDERS_OWN_FUNDS: '' }).index.ownFunds, false)
  assert.throws(() => parse(PROVIDERS, { REDACTED_PROVIDERS_OWN_FUNDS: 'yes' }), /Invalid REDACTED_PROVIDERS_OWN_FUNDS/)
  // Each of the four settings is needed.
  for (const item of PROVIDER_SETTINGS) for (const name of [item.rpc, item.midgard]) {
    for (const value of [undefined, '']) {
      const env = { ...PROVIDERS, ...(value === undefined ? {} : { [name]: value }) } as Record<string, string>
      if (value === undefined) delete env[name]
      assert.throws(() => parse(env), (error: unknown) => refusal(error, new RegExp(`needs ${name}`)), `${name} ${String(value)}`)
    }
  }
  // https, a host that is no business of this host, no credentials, query or fragment: the text names the setting, never the value.
  const rpc1 = 'REDACTED_PROVIDER_1_TX_SEARCH_RPC'
  for (const value of ['http://gateway.liquify.com/rpc', 'https://127.0.0.1/rpc', 'https://localhost/rpc', 'https://[::1]/rpc', 'http://127.0.0.1:26657',
    'https://user:pw@gateway.liquify.com/rpc', 'https://gateway.liquify.com/rpc?key=secret', 'https://gateway.liquify.com/rpc#x', 'ftp://gateway.liquify.com', 'nonsense']) {
    assert.throws(() => parse(PROVIDERS, { [rpc1]: value }), (error: unknown) => refusal(error, new RegExp(rpc1)) &&
      !/secret|pw@/.test((error as Error).message), value)
  }
  // Plain http to this host is not a way in either: a provider is a third party.
  assert.throws(() => parse(PROVIDERS, { [rpc1]: 'http://127.0.0.1:26657', REDACTED_PROVIDER_1_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' }), /REDACTED_PROVIDER_1_TX_SEARCH_RPC/)
  // The two providers run on different hosts: no host serves both (the same host on another port or path is the same host).
  for (const [name, value] of [
    ['REDACTED_PROVIDER_2_TX_SEARCH_RPC', 'https://gateway.liquify.com/chain/thorchain_rpc'], ['REDACTED_PROVIDER_2_TX_SEARCH_RPC', 'https://GATEWAY.liquify.com:8443/other'],
    ['REDACTED_PROVIDER_2_MIDGARD_URL', 'https://gateway.liquify.com/chain/thorchain_midgard'], ['REDACTED_PROVIDER_1_MIDGARD_URL', 'https://rpc.second-provider.example/midgard'],
  ]) assert.throws(() => parse(PROVIDERS, { [name]: value }), /must run on different hosts/, `${name} ${value}`)
  // One provider may serve its RPC and its Midgard from one host (Liquify does), as the first one here does.
  assert.equal(parse(PROVIDERS).index.providers[0].rpc.startsWith('https://gateway.liquify.com/'), true)
  // The operator's own tracing RPC and Midgard have no place here.
  for (const name of ['REDACTED_SCREENING_TX_SEARCH_RPC', 'REDACTED_SCREENING_MIDGARD_URL', 'REDACTED_SCREENING_OPERATOR_HOSTS']) {
    assert.throws(() => parse(PROVIDERS, { [name]: name.endsWith('HOSTS') ? 'rpc.example' : 'https://rpc.example' }), (error: unknown) => refusal(error, new RegExp(name)) &&
      /only REDACTED_NODE_INDEX=own uses/.test((error as Error).message), name)
  }
  // The rest of the node's configuration is checked as in any mode.
  assert.throws(() => parse(PROVIDERS, { REDACTED_NODE_OPERATOR: 'thor1invalid' }), /REDACTED_NODE_OPERATOR/)
})

test('none: a light node has no Midgard and no provider; any of them is refused, and without a tracing RPC it screens no shield', () => {
  const config = parse(NONE)
  assert.deepEqual(config.index, { mode: 'none', providers: [], ownFunds: false })
  assert.deepEqual([config.screening.txSearchRpc, config.screening.midgardUrl], [undefined, undefined])
  for (const name of ['REDACTED_SCREENING_MIDGARD_URL', 'REDACTED_SCREENING_OPERATOR_HOSTS', 'REDACTED_PROVIDERS_OWN_FUNDS', 'REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP',
    ...PROVIDER_SETTINGS.flatMap(item => [item.rpc, item.midgard])]) {
    const value = name.endsWith('FUNDS') ? 'false' : name.endsWith('LOOPBACK_HTTP') ? 'true' : 'https://x.example'
    assert.throws(() => parse(NONE, { [name]: value }), (error: unknown) => refusal(error, new RegExp(name)) &&
      /light node/.test((error as Error).message) && !(error as Error).message.includes('x.example'), name)
    // ... also beside a tracing RPC, its one optional index.
    assert.throws(() => parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', [name]: value }), (error: unknown) => refusal(error, new RegExp(name)), `${name} with a tracing RPC`)
  }
  // Ozone's snapshot or live API is what a light node screens against: it still needs one of them (nodeService.ts), and its other settings are as ever.
  assert.equal(parse(NONE, { REDACTED_SCREENING_STRICT: 'true' }).screening.strict, true)
})

test('none with a tracing RPC: it screens shields by their senders; any https host, plain http to this host only with its permission', () => {
  const config = parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://gateway.liquify.com/chain/thorchain_rpc' })
  // ... and, on a third party's RPC with nothing to back it, attests no own funds (below: the two bases that turn them on).
  assert.deepEqual(config.index, { mode: 'none', providers: [], ownFunds: false, shields: 'senders', ownFundsNoBasis: true })
  assert.deepEqual([config.screening.txSearchRpc, config.screening.midgardUrl, config.screening.loopbackHttp],
    ['https://gateway.liquify.com/chain/thorchain_rpc', undefined, []])
  // Any host over https: a third party's (the shield still waits in the admission window, where other nodes can reject it), or the operator's own.
  for (const value of ['https://rpc.example', 'https://127.0.0.1:27147', 'https://localhost/rpc', 'https://10.1.2.3/rpc']) {
    assert.equal(parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: value }).index.shields, 'senders', value)
  }
  // Plain http to this host only with the permission (warned about at start); plain http elsewhere, credentials, a query or a fragment never.
  const loopback = parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' })
  assert.deepEqual([loopback.index.shields, loopback.screening.loopbackHttp], ['senders', ['REDACTED_SCREENING_TX_SEARCH_RPC']])
  for (const [value, permission] of [['http://127.0.0.1:27147', undefined], ['http://127.0.0.1:27147', 'false'], ['http://rpc.example', 'true'],
    ['https://user:pw@rpc.example', undefined], ['https://rpc.example/?key=secret', undefined], ['https://rpc.example/#x', undefined], ['nonsense', undefined]] as const) {
    assert.throws(() => parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: value, ...(permission ? { REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: permission } : {}) }),
      (error: unknown) => refusal(error, /REDACTED_SCREENING_TX_SEARCH_RPC/) && !/secret|pw@/.test((error as Error).message), `${value} ${permission}`)
  }
  assert.throws(() => parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'yes' }),
    /Invalid REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP/)
  // The permission alone is no setting of a light node without the RPC: refused, never silently ignored.
  assert.throws(() => parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' }),
    /^Error: K mode: REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP is a permission of REDACTED_SCREENING_TX_SEARCH_RPC, which this light node does not set; remove it or set the tracing RPC$/)
  // A list of user-priced contracts is refused where no own funds are attested (it would guard nothing).
  assert.throws(() => parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_LIGHT_OWN_FUNDS: 'false',
    REDACTED_USER_PRICED_CONTRACTS_FILE: '/opt/redacted-node/list.json' }), /has no use for a list of user-priced contracts; remove REDACTED_USER_PRICED_CONTRACTS_FILE/)
  // The other modes are as they were: `own` still needs its own hosts, `providers` still refuses the setting.
  assert.equal(parse(OWN).index.shields, undefined)
  assert.throws(() => parse(OWN, { REDACTED_SCREENING_OPERATOR_HOSTS: 'midgard.example' }), /must be the operator's own RPC/)
  assert.equal(parse(PROVIDERS).index.shields, undefined)
  assert.throws(() => parse(PROVIDERS, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example' }), /only REDACTED_NODE_INDEX=own uses/)
})

test('none with a tracing RPC attests own funds only on a basis it can trust the RPC on: its own (this host, a private network, or declared) or two that agree', () => {
  const thirdParty = { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://gateway.liquify.com/chain/thorchain_rpc' }
  // Its own: this host (the node-in-a-box's plain http with its permission), a private network, or a public host the operator declares theirs.
  for (const settings of [
    { REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' },
    { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://localhost/rpc' }, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://10.1.2.3/rpc' },
    { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://[fd00::5]:27147' }, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://thornode.lan.localhost' },
    { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' },
  ]) {
    const config = parse(NONE, settings)
    assert.deepEqual([config.index.ownFunds, config.index.ownFundsRpc, config.index.ownFundsNoBasis, config.screening.txSearchRpc2],
      [true, 'own', undefined, undefined], JSON.stringify(settings))
  }
  // Two that must agree: a second tracing RPC on another host (the first one's URL rules), read for own funds only.
  const agreeing = parse(NONE, thirdParty, { REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.ninerealms.example/' })
  assert.deepEqual([agreeing.index.ownFunds, agreeing.index.ownFundsRpc, agreeing.screening.txSearchRpc2], [true, 'agreeing', 'https://rpc.ninerealms.example/'])
  const loopbackSecond = parse(NONE, thirdParty, { REDACTED_SCREENING_TX_SEARCH_RPC_2: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP: 'true' })
  assert.deepEqual([loopbackSecond.index.ownFundsRpc, loopbackSecond.screening.loopbackHttp], ['agreeing', ['REDACTED_SCREENING_TX_SEARCH_RPC_2']])
  // A third party's RPC alone: off, and the node says how to turn them on (ownFundsNoBasis); `true` said without a basis is refused, naming both ways.
  for (const value of ['', undefined]) {
    const config = parse(NONE, thirdParty, value === undefined ? {} : { REDACTED_LIGHT_OWN_FUNDS: value })
    assert.deepEqual([config.index.ownFunds, config.index.ownFundsNoBasis, config.index.ownFundsRpc], [false, true, undefined])
  }
  assert.throws(() => parse(NONE, thirdParty, { REDACTED_LIGHT_OWN_FUNDS: 'true' }),
    /^Error: K mode: REDACTED_LIGHT_OWN_FUNDS=true needs a tracing RPC this light node can trust for own funds: your own \(on this host or your private network, or REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true for your own THORNode on another server\), or a second tracing RPC on another host that must agree with it \(REDACTED_SCREENING_TX_SEARCH_RPC_2\)$/)
  // REDACTED_LIGHT_OWN_FUNDS=false turns them off on any basis (no line on how to turn them on: the operator said so).
  const off = parse(NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://10.1.2.3/rpc', REDACTED_LIGHT_OWN_FUNDS: 'false' })
  assert.deepEqual(off.index, { mode: 'none', providers: [], ownFunds: false, shields: 'senders' })
  assert.deepEqual(parse(NONE, thirdParty, { REDACTED_LIGHT_OWN_FUNDS: 'false' }).index, { mode: 'none', providers: [], ownFunds: false, shields: 'senders' })
  assert.throws(() => parse(NONE, thirdParty, { REDACTED_LIGHT_OWN_FUNDS: 'yes' }), /Invalid REDACTED_LIGHT_OWN_FUNDS/)
  assert.throws(() => parse(NONE, thirdParty, { REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'yes' }), /Invalid REDACTED_SCREENING_TX_SEARCH_RPC_OWN/)
  // What does not apply is refused, never silently ignored.
  for (const [label, settings, pattern] of [
    ['a basis with own funds off', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true', REDACTED_LIGHT_OWN_FUNDS: 'false' },
      /^Error: K mode: REDACTED_SCREENING_TX_SEARCH_RPC_OWN is a basis for own-funds attestations, which REDACTED_LIGHT_OWN_FUNDS=false turns off on this node; remove it$/],
    ['a second RPC with own funds off', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.other.example', REDACTED_LIGHT_OWN_FUNDS: 'false' },
      /^Error: K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2 is a basis for own-funds attestations, which REDACTED_LIGHT_OWN_FUNDS=false turns off on this node; remove it$/],
    ['declared on this host', { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' },
      /^Error: K mode: REDACTED_SCREENING_TX_SEARCH_RPC_OWN declares a tracing RPC on a public host your own; REDACTED_SCREENING_TX_SEARCH_RPC is on this host or a private network, which is your own already; remove it$/],
    ['declared (false) on a private network', { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://192.168.1.5', REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'false' }, /declares a tracing RPC on a public host your own/],
    ['a second beside a declared one', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true', REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.other.example' },
      /^Error: K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2 is a second tracing RPC for a first one that is not your own, and REDACTED_SCREENING_TX_SEARCH_RPC is your own \(this host, a private network or REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true\); remove it$/],
    ['a second beside one on this host', { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://localhost', REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.other.example' },
      /is a second tracing RPC for a first one that is not your own/],
    ['a second on the same host', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://GATEWAY.liquify.com.:8443/other' },
      /^Error: K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2 must be on another host than REDACTED_SCREENING_TX_SEARCH_RPC: two answers of one host are one source$/],
    ['a second over plain http elsewhere', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'http://rpc.other.example' }, /^Error: K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC_2$/],
    ['a second on loopback without its permission', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'http://127.0.0.1:27147' },
      /^Error: K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC_2: plain http to this host needs REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP=true on a single-tenant host$/],
    ['a second with a key in it', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.other.example/?key=secret' }, /^Error: K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC_2$/],
    ['the second permission alone', { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP: 'true' },
      /^Error: K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP is a permission of REDACTED_SCREENING_TX_SEARCH_RPC_2, which this light node does not set; remove it or set the second tracing RPC$/],
  ] as const) assert.throws(() => parse(NONE, settings), pattern, label)
  // Every setting of a light node's own funds is refused on any other node.
  for (const name of ['REDACTED_LIGHT_OWN_FUNDS', 'REDACTED_SCREENING_TX_SEARCH_RPC_OWN', 'REDACTED_SCREENING_TX_SEARCH_RPC_2', 'REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP']) {
    const value = name.endsWith('_2') ? 'https://rpc.other.example' : 'true'
    const lightOnly = new RegExp(`^Error: K mode: ${name} is a setting of a light node with a tracing RPC \\(REDACTED_NODE_INDEX=none and REDACTED_SCREENING_TX_SEARCH_RPC\\); remove it$`)
    for (const [label, parts] of [['own', [OWN]], ['providers', [PROVIDERS]], ['none without a tracing RPC', [NONE]]] as const) {
      assert.throws(() => parse(...parts, { [name]: value }), lightOnly, `${name} ${label}`)
    }
  }
  // The shadow Midgard (https only), where a light node attests own funds; refused anywhere else, never ignored.
  const own = { ...thirdParty, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' }
  const shadow = { REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL: 'https://gateway.liquify.com/chain/thorchain_midgard/' }
  assert.equal(parse(NONE, own, shadow).screening.ownFundsShadowMidgardUrl, 'https://gateway.liquify.com/chain/thorchain_midgard')
  assert.equal(parse(NONE, own).screening.ownFundsShadowMidgardUrl, undefined)
  const shadowOnly = /^Error: K mode: REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL compares the own funds a light node attests, which this node does not; remove it$/
  for (const [label, parts] of [['own', [OWN]], ['providers', [PROVIDERS]], ['none', [NONE]], ['no basis', [NONE, thirdParty]],
    ['own funds off', [NONE, { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://10.0.0.1', REDACTED_LIGHT_OWN_FUNDS: 'false' }]]] as const) {
    assert.throws(() => parse(...parts, shadow), shadowOnly, label)
  }
  for (const value of ['http://midgard.example', 'https://user:pw@midgard.example', 'https://midgard.example/?key=secret', 'nonsense']) {
    assert.throws(() => parse(NONE, own, { REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL: value }),
      (error: unknown) => refusal(error, /^K mode: Invalid REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL: an https URL of a Midgard$/) && !/secret|pw@/.test((error as Error).message), value)
  }
  // The list of user-priced contracts guards the claims of such a node's own funds: the operator's own replaces the release's user-priced
  // section (pass 14: the policy file, format 2, is the release's; an operator file is a format-1 list); refused where none.
  const listDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'redacted-user-priced-')) as string
  const list = require('node:path').join(listDir, 'user-priced.json') as string
  require('node:fs').writeFileSync(list, JSON.stringify({ format: 1, userPriced: [] }), { mode: 0o600 })
  try {
    assert.equal(parse(NONE, own, { REDACTED_USER_PRICED_CONTRACTS_FILE: list }).screening.userPriced.source, 'operator')
    assert.throws(() => parse(NONE, thirdParty, { REDACTED_USER_PRICED_CONTRACTS_FILE: list }), /has no use for a list of user-priced contracts/)
  } finally {
    require('node:fs').rmSync(listDir, { recursive: true, force: true })
  }
  // `own` and `providers` are unchanged.
  assert.deepEqual([parse(OWN).index.ownFunds, parse(PROVIDERS).index.ownFunds, parse(PROVIDERS, { REDACTED_PROVIDERS_OWN_FUNDS: 'true' }).index.ownFunds], [true, false, true])
  assert.equal(parse(OWN).index.ownFundsRpc, undefined)
})

// The service (nodeConfig.ts) and the bootstrap (packaging/bootstrap.cjs) are two implementations of one rule: a setting is accepted by both or by neither.
const bootstrap = require('../../packaging/bootstrap.cjs') as { checkRuntime: (runtime: unknown) => unknown }
const template = require('../../packaging/runtime.json') as { expectedRelayerAddress: string; expectedAdditionalRelayerAddresses: string[]; env: Record<string, string> }
const runtimeWith = (settings: Record<string, string>, drop: string[] = []) => {
  const runtime = structuredClone(template)
  const account = (fill: string) => `thor1${fill.repeat(38)}`
  runtime.expectedRelayerAddress = account('q')
  runtime.expectedAdditionalRelayerAddresses = [account('p'), account('z'), account('r')]
  Object.assign(runtime.env, {
    REDACTED_NODE_OPERATOR: account('y'), REDACTED_PROXY: `thor1${'q'.repeat(58)}`, REDACTED_EXPECTED_PROXY_CODE_ID: '999',
    REDACTED_EXPECTED_PROXY_ADMIN: `thor1${'x'.repeat(58)}`,
    REDACTED_SCREENING_SNAPSHOT_SIGNERS: `ed25519:${Buffer.alloc(32, 7).toString('base64')}`,
    REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS: `ed25519:${Buffer.alloc(32, 8).toString('base64')}`,
  })
  for (const name of drop) delete runtime.env[name]
  Object.assign(runtime.env, settings)
  return runtime
}
const OWN_NAMES = ['REDACTED_SCREENING_TX_SEARCH_RPC', 'REDACTED_SCREENING_MIDGARD_URL', 'REDACTED_SCREENING_OPERATOR_HOSTS']
const accepts = (run: () => unknown): boolean => { try { run(); return true } catch (_error) { return false } }
/** Whether the service and the bootstrap accept a providers setup with these changes; they must say the same. */
const providersAccepted = (changes: Record<string, string>) => {
  const service = accepts(() => parse(PROVIDERS, changes))
  const packaged = accepts(() => bootstrap.checkRuntime(runtimeWith({ ...PROVIDERS, ...changes }, OWN_NAMES)))
  assert.equal(service, packaged, `service and bootstrap disagree on ${JSON.stringify(changes)}`)
  return service
}

test('a provider is a third party: this host and private networks are refused in every form a URL can name them, by the service and the bootstrap alike', () => {
  const rpc1 = 'REDACTED_PROVIDER_1_TX_SEARCH_RPC'
  assert.equal(providersAccepted({}), true)
  for (const host of ['localhost.', 'x.localhost', 'LOCALHOST', '0.0.0.0', '[::]', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '127.0.0.1', '127.1', '2130706433', '0x7f.1',
    '10.1.2.3', '192.168.1.5', '169.254.169.254', '172.20.0.1', '100.64.0.1', '[fe80::1]', '[fd00::1]', '[::ffff:10.0.0.1]']) {
    assert.equal(providersAccepted({ [rpc1]: `https://${host}/rpc` }), false, host)
  }
  for (const host of ['rpc.provider.example', '8.8.8.8', '172.32.0.1', '192.169.0.1', '[2606:4700::1111]', '[::ffff:8.8.8.8]', 'localhost.example']) {
    assert.equal(providersAccepted({ [rpc1]: `https://${host}/rpc` }), true, host)
  }
  // The two providers are on different hosts also when one writes its name as a fully qualified one (a trailing dot is the same host).
  for (const [name, value] of [['REDACTED_PROVIDER_2_TX_SEARCH_RPC', 'https://gateway.liquify.com./other'], ['REDACTED_PROVIDER_2_MIDGARD_URL', 'https://GATEWAY.liquify.com.:8443/x']]) {
    assert.equal(providersAccepted({ [name]: value }), false, value)
  }
  // Credentials in a URL cannot be hidden in runtime.json, which is public: a provider that wants a key in the URL cannot be used.
  assert.equal(providersAccepted({ [rpc1]: 'https://gateway.liquify.com/rpc?key=x' }), false)
  assert.equal(providersAccepted({ [rpc1]: 'https://user:pw@gateway.liquify.com/rpc' }), false)
})

const NONE_DROPS = [...OWN_NAMES, ...PROVIDER_SETTINGS.flatMap(item => [item.rpc, item.midgard])]
test('a light node\'s tracing RPC: the service and the bootstrap accept and refuse the same settings', () => {
  const lightAccepted = (changes: Record<string, string>) => {
    const service = accepts(() => parse(NONE, changes))
    const packaged = accepts(() => bootstrap.checkRuntime(runtimeWith({ ...NONE, ...changes }, NONE_DROPS)))
    assert.equal(service, packaged, `service and bootstrap disagree on ${JSON.stringify(changes)}`)
    return service
  }
  const rpc = 'REDACTED_SCREENING_TX_SEARCH_RPC'
  const permission = `${rpc}_ALLOW_LOOPBACK_HTTP`
  assert.equal(lightAccepted({}), true)
  for (const value of ['https://gateway.liquify.com/chain/thorchain_rpc', 'https://rpc.example:8443/path', 'https://127.0.0.1:27147', 'https://localhost', 'https://[::1]:27147']) {
    assert.equal(lightAccepted({ [rpc]: value }), true, value)
  }
  for (const value of ['http://127.0.0.1:27147', 'http://localhost:27147', 'http://[::1]:27147']) {
    assert.equal(lightAccepted({ [rpc]: value }), false, `${value} without the permission`)
    assert.equal(lightAccepted({ [rpc]: value, [permission]: 'true' }), true, `${value} with the permission`)
    assert.equal(lightAccepted({ [rpc]: value, [permission]: 'false' }), false, `${value} with the permission off`)
  }
  for (const value of ['http://rpc.example', 'http://10.0.0.5:27147', 'https://user:pw@rpc.example', 'https://rpc.example?key=x', 'https://rpc.example#x', 'ftp://rpc.example', 'nonsense']) {
    assert.equal(lightAccepted({ [rpc]: value, [permission]: 'true' }), false, value)
  }
  assert.equal(lightAccepted({ [rpc]: 'https://rpc.example', [permission]: 'yes' }), false)
  assert.equal(lightAccepted({ [permission]: 'true' }), false, 'the permission without the RPC')
  assert.equal(lightAccepted({ [rpc]: 'https://rpc.example', REDACTED_SCREENING_MIDGARD_URL: 'https://midgard.example' }), false, 'no Midgard on a light node')
  assert.equal(lightAccepted({ [rpc]: 'https://rpc.example', REDACTED_SCREENING_OPERATOR_HOSTS: 'rpc.example' }), false, 'no operator hosts on a light node')
  // The basis of its own funds: every combination of the first RPC's host, the declaration, a second RPC and the switch, alike.
  const second = 'REDACTED_SCREENING_TX_SEARCH_RPC_2'
  const firsts = [{ [rpc]: 'https://rpc.example' }, { [rpc]: 'https://10.0.0.5:27147' }, { [rpc]: 'http://127.0.0.1:27147', [permission]: 'true' }]
  const declarations = [{}, { REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' }, { REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'false' }, { REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'yes' }]
  const seconds = [{}, { [second]: 'https://rpc2.example' }, { [second]: 'https://RPC.example.:1/x' }, { [second]: 'http://127.0.0.1:2', [`${second}_ALLOW_LOOPBACK_HTTP`]: 'true' },
    { [second]: 'http://127.0.0.1:2' }, { [`${second}_ALLOW_LOOPBACK_HTTP`]: 'true' }, { [second]: 'http://rpc2.example' }]
  const switches = [{}, { REDACTED_LIGHT_OWN_FUNDS: 'true' }, { REDACTED_LIGHT_OWN_FUNDS: 'false' }]
  let accepted = 0
  for (const first of firsts) for (const declaration of declarations) for (const other of seconds) for (const toggle of switches) {
    if (lightAccepted({ ...first, ...declaration, ...other, ...toggle })) accepted++
  }
  assert(accepted > 10 && accepted < firsts.length * declarations.length * seconds.length * switches.length, `accepted ${accepted}`)
  // Every refusal of the bootstrap is one the operator is shown (fixed text: the names, never a value).
  for (const changes of [{ [rpc]: 'http://rpc.example' }, { [rpc]: 'https://user:pw@rpc.example' }, { [permission]: 'true' }, { [rpc]: 'http://127.0.0.1:1' },
    { [rpc]: 'https://rpc.example', [second]: 'https://user:pw@rpc2.example' }, { [rpc]: 'https://rpc.example', [second]: 'https://rpc.example:9' }]) {
    assert.throws(() => bootstrap.checkRuntime(runtimeWith({ ...NONE, ...changes }, NONE_DROPS)),
      (error: unknown) => error instanceof Error && /^K mode: /.test(error.message) && !/pw@|rpc\.example|127\.0\.0\.1/.test(error.message), JSON.stringify(changes))
  }
})

test('own on one host (packaging/box): THORNode and Midgard on 127.0.0.1 over plain http, with the two permissions, are the operator\'s own index; without a permission they are refused', () => {
  const box = {
    REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true',
    REDACTED_SCREENING_MIDGARD_URL: 'http://127.0.0.1:8080', REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP: 'true',
  }
  const config = parse(box)
  assert.deepEqual([config.index.mode, config.screening.txSearchRpc, config.screening.midgardUrl], ['own', 'http://127.0.0.1:27147/', 'http://127.0.0.1:8080'])
  // Each use of plain http to this host is warned about at start (the single-tenant host the guide asks for).
  assert.deepEqual([...config.screening.loopbackHttp].sort(), ['REDACTED_SCREENING_MIDGARD_URL', 'REDACTED_SCREENING_TX_SEARCH_RPC'])
  for (const name of ['REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP', 'REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP']) {
    assert.throws(() => parse(box, { [name]: 'false' }), /ALLOW_LOOPBACK_HTTP|plain http/, name)
  }
  // The bootstrap takes the same settings.
  assert.doesNotThrow(() => bootstrap.checkRuntime(runtimeWith(box)))
})

test('the settings of the own index, plain-http permissions included, and the list of user-priced contracts have no place in the other modes: refused, never ignored', () => {
  const loopback = ['REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP', 'REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP']
  for (const name of loopback) {
    // (A light node's tracing RPC permission is refused there only without the RPC, which is the case here.)
    for (const [label, env, drop] of [['providers', PROVIDERS, OWN_NAMES], ['none', NONE, [...OWN_NAMES, ...PROVIDER_SETTINGS.flatMap(item => [item.rpc, item.midgard])]]] as const) {
      const service = () => parse(env, { [name]: 'true' })
      assert.throws(service, (error: unknown) => refusal(error, new RegExp(name)), `${label} ${name}`)
      const runtime = runtimeWith({ ...env, [name]: 'true' }, [...drop])
      assert.throws(() => bootstrap.checkRuntime(runtime), (error: unknown) => error instanceof Error && error.message.includes(name), `bootstrap ${label} ${name}`)
    }
    // The own index is where they belong.
    assert.doesNotThrow(() => parse(OWN, { [name]: 'false' }), name)
  }
  // A light node traces no funding source: a list of user-priced contracts is of no use to it. The setting is refused by both, with the same words.
  const list = '/opt/redacted-node/user-priced-contracts.json'
  const words = /^K mode: REDACTED_NODE_INDEX=none is a light node that traces no funding source and has no use for a list of user-priced contracts; remove REDACTED_USER_PRICED_CONTRACTS_FILE$/
  const said = (error: unknown) => error instanceof Error && words.test(error.message)
  assert.throws(() => parse(NONE, { REDACTED_USER_PRICED_CONTRACTS_FILE: list }), said)
  assert.throws(() => bootstrap.checkRuntime(runtimeWith({ ...NONE, REDACTED_USER_PRICED_CONTRACTS_FILE: list }, [...OWN_NAMES, ...PROVIDER_SETTINGS.flatMap(item => [item.rpc, item.midgard])])), said)
  assert.doesNotThrow(() => parse(NONE, { REDACTED_USER_PRICED_CONTRACTS_FILE: '' }), 'empty is unset')
})

test('what each mode leaves out is published the same way everywhere', () => {
  assert.deepEqual(indexInfo({ mode: 'own', ownFunds: true }), { mode: 'own', off: [] })
  assert.deepEqual(indexInfo({ mode: 'own', ownFunds: false }), { mode: 'own', off: [] }, 'own: whatever the contract takes')
  assert.deepEqual(indexInfo({ mode: 'providers', ownFunds: false }), { mode: 'providers', off: ['own_funds_attestations'], deposit_attestations: 'degraded' })
  assert.deepEqual(indexInfo({ mode: 'providers', ownFunds: true }), { mode: 'providers', off: [], deposit_attestations: 'degraded' })
  assert.deepEqual(indexInfo({ mode: 'none', ownFunds: true }), { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' })
  // A light node with a tracing RPC: exactly this shape (the client relies on it). Shield screening is no longer off; `shields` says how.
  const senders = indexInfo({ mode: 'none', ownFunds: false, shields: 'senders' })
  assert.deepEqual(senders, { mode: 'none', off: ['own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders' })
  assert.equal(JSON.stringify(senders), '{"mode":"none","off":["own_funds_attestations","deposit_source_check"],"deposit_attestations":"degraded","shields":"senders"}')
  // A light node with a tracing RPC it can trust for own funds that attests them: no `own_funds_attestations` in `off`, `own_funds: "thornode"`
  // and the basis (`own_funds_rpc`: its own, or two that agree).
  for (const basis of ['own', 'agreeing'] as const) {
    assert.equal(JSON.stringify(indexInfo({ mode: 'none', ownFunds: true, shields: 'senders', ownFundsRpc: basis })),
      `{"mode":"none","off":["deposit_source_check"],"deposit_attestations":"degraded","shields":"senders","own_funds":"thornode","own_funds_rpc":"${basis}"}`)
  }
  // Own funds need a tracing RPC and a basis: without one a light node attests none, whatever is passed (`own_funds_attestations` is off again).
  assert.deepEqual(indexInfo({ mode: 'none', ownFunds: true }), { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' })
  assert.deepEqual(indexInfo({ mode: 'none', ownFunds: true, shields: 'senders' }), senders)
  assert.deepEqual(indexInfo({ mode: 'none', ownFunds: false, shields: 'senders', ownFundsRpc: 'own' }), senders)
  // The other modes never say it.
  assert.deepEqual(indexInfo({ mode: 'own', ownFunds: true, shields: 'senders' }), { mode: 'own', off: [] })
  assert.deepEqual(indexInfo({ mode: 'providers', ownFunds: false, shields: 'senders' }), { mode: 'providers', off: ['own_funds_attestations'], deposit_attestations: 'degraded' })
})

// --- the routes of each mode ----------------------------------------------------------------------------------------------------------------------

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
  return { base, post, get: (path: string) => fetch(`${base}${path}`), close: async () => { server.closeAllConnections(); server.close(); await once(server, 'close') } }
}

const snapshotWith = (overrides: Partial<NodeSnapshot> = {}, key = ''): NodeSnapshot => ({
  at: Date.now(), height: 28_000_000, operator, registered: true, active: true, standby: false, status: 'active',
  endpoint: 'https://node.example/private-api', attestationPubkey: key, attestationKeyMatches: true, lastActiveHeight: 27_999_000,
  bond: { denom: 'rune', amount: '10000000000' },
  registry: { minimumBond: { denom: 'rune', amount: '10000000000' }, lastActivityHeight: 27_999_000,
    emergencyExitHeight: 28_099_800, emergencyExitOpen: false, maxAttestationValidityBlocks: 600 },
  signers: signerAddresses.map(address => ({ address, linked: true, active: true })),
  ...overrides,
})

type Verdict = 'pass' | 'degraded' | 'flagged'
const fakeScreener = (verdict: () => Verdict, strict: () => boolean = () => false): Screener => ({
  async screen() {
    const value = verdict()
    if (value === 'flagged') throw new V2ScreeningRefusedError('flagged')
    return { degraded: value === 'degraded' }
  },
  async verdicts(targets) { return new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])) },
  mode: () => 'ozone', strict, canServe: () => true, restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: strict(), online: 'ok' }),
})

const REQUEST = { depositor, amount: { denom: 'rune', amount: '5' }, commitment: '0'.repeat(62) + 'ab' }

/** The tracing RPC of a light node: a sub-wallet created at 10 and funded by the Reserve at 20 (nothing else paid it). */
const sendersWallet = thor(9, 32)
const sendersChain = () => fakeTracingChain({
  txs: [
    { height: 10, events: [createdEvent(sendersWallet), messageEvent(EXECUTE, thor(2), 0), executeEvent(proxy, 0), signedByEvent(thor(2))] },
    // The proxy's `transfer_to_subwallet` (its `reserve_transfer` answer with `action_kind` 2): the Reserve's funding.
    { height: 20, events: [messageEvent(EXECUTE, thor(2), 0), executeEvent(proxy, 0),
      { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'reserve_transfer'], ['action_kind', '2']], 0) },
      transferEvent(sendersWallet, proxy, '1000rune', 0), signedByEvent(thor(2))] },
  ],
  balances: { [sendersWallet]: { rune: 1_000n } }, proxy, subwallet: sendersWallet, createdAt: { [sendersWallet]: 10 },
})
const sendersAccounting = (ownFunds = false) => createSendersAccounting({
  screener: fakeScreener(() => 'pass'), proxyContract: proxy,
  sources: createSendersSources({ rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1',
    chain: { ...sendersChain().chain, knownRoot: async () => true }, callTxs: async () => ({ totalCount: 0, txs: [] }), swapQueue: emptySwapQueue }),
  // Own funds priced by THORNode (here no pool at all: the account holds RUNE only), with REDACTED_RPC's balances agreeing with the tracing RPC's.
  ...(ownFunds ? { ownFunds: {
    balancesAt: async () => new Map([['rune', 1_000n]]),
    prices: createThornodePrices({ pools: { height: async () => 1_000, pools: async () => [] } }),
  } } : {}),
})

const nodeOf = async (params: {
  mode?: IndexMode
  ownFunds?: boolean
  verdict?: () => Verdict
  strict?: () => boolean
  degradedAttestations?: boolean
  sourceCheck?: boolean
  standby?: boolean
  withIndex?: boolean
  withAccounting?: boolean
  withOwnFunds?: boolean
  /** A light node's senders screening (shieldSenders.ts) over a tracing RPC that holds a sub-wallet funded by the Reserve. */
  withSenders?: boolean
  /** ... that also reads own funds, priced by THORNode, on its own tracing RPC (`index.own_funds: "thornode"`, `own_funds_rpc: "own"`). */
  withThornodeSenders?: boolean
  metrics?: ReturnType<typeof createRelayMetrics>
}) => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith(params.standby ? { active: false, standby: true } : {}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot, log: () => undefined })
  const sourceChecks: Array<{ depositor: string; amount: bigint }> = []
  const accounting = params.withAccounting ? createShieldAccounting({ screener: fakeScreener(() => 'pass'), fundingSources: {
    sources: async () => { throw new V2ScreeningUnavailableError() }, knownRoot: async () => true,
  } satisfies FundingSourceReader }) : params.withSenders || params.withThornodeSenders ? sendersAccounting(params.withThornodeSenders === true) : undefined
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: proxy, operator, addressPrefix: 'thor', attestationKey: key, attestationPublicKey: publicKey,
    monitor, screener: fakeScreener(params.verdict ?? (() => 'pass'), params.strict), height: async () => 28_000_000, signers: signerAddresses,
    requestsPerMinute: 1_000, globalRequestsPerMinute: 10_000,
    ...(params.degradedAttestations === false ? {} : { degradedAttestations: true }),
    ...(params.withIndex === false ? {} : { index: { mode: params.mode ?? 'own', ownFunds: params.ownFunds ?? (params.mode ?? 'own') === 'own',
      ...(params.mode === 'none' && params.ownFunds ? { ownFundsRpc: 'own' as const } : {}) } }),
    ...(params.sourceCheck ? { depositSources: async (from: string, amount: { denom: string; amount: bigint }) => { sourceChecks.push({ depositor: from, amount: amount.amount }) } } : {}),
    ...(accounting ? { accounting } : {}),
    ...(params.withOwnFunds ? { ownFunds: { record: () => undefined, knownRoot: async () => 'known' as const } } : {}),
    ...(params.metrics ? { metrics: params.metrics } : {}),
  }))
  let client = 0
  const asClient = () => ({ 'x-forwarded-for': `10.7.${Math.floor(++client / 250)}.${client % 250}` })
  return { ...served, key, publicKey, sourceChecks, attest: (body: unknown = REQUEST) => served.post('/deposit-attestation', body, asClient()),
    postAs: (path: string, body: unknown) => served.post(path, body, asClient()) }
}

const signedWith = async (answer: { expiry_height: number; signature: string; degraded?: boolean }, publicKey: Uint8Array) => {
  const fields = { chainId: 'thorchain-1', proxyContract: proxy, node: operator, depositor, amount: REQUEST.amount, commitment: REQUEST.commitment, expiryHeight: answer.expiry_height }
  const signature = fromBase64(answer.signature)
  return {
    regular: await verifyAttestationSignature(attestationDigest(fields), signature, publicKey),
    degraded: await verifyAttestationSignature(attestationDigest({ ...fields, degraded: true }), signature, publicKey),
  }
}

test('deposit attestations: own signs as it always did; providers and none sign every one under the degraded domain, so that strict screening can refuse them', async () => {
  for (const mode of MODES) {
    const node = await nodeOf({ mode, sourceCheck: mode !== 'none' })
    try {
      const response = await node.attest()
      assert.equal(response.status, 200, mode)
      const answer = await response.json()
      const verified = await signedWith(answer, node.publicKey)
      if (mode === 'own') {
        // A live, fresh screening: the unmarked attestation, byte for byte as before.
        assert.deepEqual([Object.keys(answer), verified], [['node', 'expiry_height', 'signature'], { regular: true, degraded: false }], mode)
      } else {
        assert.deepEqual([Object.keys(answer), answer.degraded, verified], [['node', 'expiry_height', 'signature', 'degraded'], true, { regular: false, degraded: true }], mode)
      }
      // `own` and `providers` check where the depositor's money came from (on a full screening); a light node has no index to ask.
      assert.equal(node.sourceChecks.length, mode === 'none' ? 0 : 1, mode)
      // A flagged depositor is refused in every mode, final.
      const flagged = await nodeOf({ mode, verdict: () => 'flagged' })
      try {
        const refused = await flagged.attest()
        assert.deepEqual([refused.status, (await refused.json()).code], [403, 'DEPOSITOR_REFUSED'], mode)
      } finally { await flagged.close() }
    } finally { await node.close() }
  }
})

test('deposit attestations: a screening that is degraded already (a stale list) keeps today\'s rule in every mode: marked, and no source check', async () => {
  for (const mode of MODES) {
    const metrics = createRelayMetrics()
    const node = await nodeOf({ mode, sourceCheck: mode !== 'none', verdict: () => 'degraded', metrics })
    try {
      const answer = await (await node.attest()).json()
      assert.equal(answer.degraded, true, mode)
      assert.deepEqual(await signedWith(answer, node.publicKey), { regular: false, degraded: true }, mode)
      assert.equal(node.sourceChecks.length, 0, `${mode}: a source is never screened on a degraded basis`)
      assert.equal(metrics.flush().counters['attestation.outcome.signed_degraded'], 1, mode)
    } finally { await node.close() }
  }
})

test('deposit attestations: on a contract that cannot mark them (no degraded domain) providers and none sign no deposit, and say they cannot; own is unchanged', async () => {
  for (const mode of MODES) {
    const metrics = createRelayMetrics()
    const node = await nodeOf({ mode, degradedAttestations: false, metrics, sourceCheck: mode !== 'none' })
    try {
      const response = await node.attest()
      const info = await (await node.get('/node')).json()
      if (mode === 'own') {
        assert.equal(response.status, 200)
        assert.deepEqual(await signedWith(await response.json(), node.publicKey), { regular: true, degraded: false })
        assert.equal(info.attestation.available, true)
      } else {
        // Nothing is signed: an unmarked signature would claim a full screening.
        assert.equal(response.status, 503, mode)
        assert.equal(response.headers.get('retry-after'), '30')
        assert.deepEqual(await response.json(), { error: 'This node cannot attest deposits right now. Try another node.', code: 'ATTESTATION_UNAVAILABLE', kind: 'screening_unavailable' })
        assert.equal(metrics.flush().counters['attestation.outcome.screening_degraded_unmarkable'], 1)
        assert.equal(info.attestation.available, false, 'GET /node says so')
        assert.equal(node.sourceChecks.length, 0)
      }
    } finally { await node.close() }
  }
})

test('deposit attestations under strict screening: a node whose every attestation is degraded signs none while it applies, and says so; own is unchanged', async () => {
  let strict = true
  for (const mode of MODES) {
    const metrics = createRelayMetrics()
    const node = await nodeOf({ mode, strict: () => strict, metrics, sourceCheck: mode !== 'none' })
    try {
      strict = true
      const response = await node.attest()
      const info = await (await node.get('/node')).json()
      if (mode === 'own') {
        // A full screening is no degraded basis: strict changes nothing for it.
        assert.equal(response.status, 200)
        assert.deepEqual(await signedWith(await response.json(), node.publicKey), { regular: true, degraded: false })
        assert.equal(info.attestation.available, true)
      } else {
        assert.equal(response.status, 503, mode)
        assert.equal(response.headers.get('retry-after'), '30')
        assert.deepEqual(await response.json(), { error: 'This node cannot attest deposits right now. Try another node.', code: 'ATTESTATION_UNAVAILABLE', kind: 'screening_unavailable' })
        assert.equal(metrics.flush().counters['attestation.outcome.screening_degraded_strict'], 1)
        assert.equal(info.attestation.available, false, 'GET /node says so')
        assert.equal(node.sourceChecks.length, 0)
        // Strict lifted: the node signs again, degraded.
        strict = false
        const again = await node.attest()
        assert.equal(again.status, 200, mode)
        assert.deepEqual(await signedWith(await again.json(), node.publicKey), { regular: false, degraded: true })
        assert.equal((await (await node.get('/node')).json()).attestation.available, true)
      }
    } finally { await node.close() }
  }
})

test('GET /node says which index mode the node runs and what it leaves out; a router built without the setting says nothing new', async () => {
  const shown = async (params: Parameters<typeof nodeOf>[0]) => {
    const node = await nodeOf(params)
    try { return (await (await node.get('/node')).json()) } finally { await node.close() }
  }
  assert.deepEqual((await shown({ mode: 'own' })).index, { mode: 'own', off: [] })
  assert.deepEqual((await shown({ mode: 'providers', ownFunds: false })).index, { mode: 'providers', off: ['own_funds_attestations'], deposit_attestations: 'degraded' })
  assert.deepEqual((await shown({ mode: 'providers', ownFunds: true })).index, { mode: 'providers', off: [], deposit_attestations: 'degraded' })
  assert.deepEqual((await shown({ mode: 'none' })).index, { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' })
  assert.equal((await shown({ withIndex: false })).index, undefined)
  // A light node publishes no shield accounting and no own-funds offer (there is none to give).
  const light = await shown({ mode: 'none' })
  assert.deepEqual([light.shield_accounting, light.own_funds], [undefined, undefined])
  // A light node with a tracing RPC screens shields by their senders: exactly this `index`, its shield accounting, and still no own-funds offer.
  const senders = await shown({ mode: 'none', withSenders: true, withOwnFunds: true })
  assert.deepEqual(senders.index, { mode: 'none', off: ['own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders' })
  assert.deepEqual([senders.shield_accounting?.version, senders.own_funds], [1, undefined])
  // Every other mode is unchanged by it: a senders accounting given to a full node is that node's accounting, never a light node's word.
  assert.deepEqual((await shown({ mode: 'own', withSenders: true })).index, { mode: 'own', off: [] })
  assert.deepEqual((await shown({ mode: 'providers', ownFunds: false, withSenders: true })).index, { mode: 'providers', off: ['own_funds_attestations'], deposit_attestations: 'degraded' })
  // One that also attests own funds (priced by THORNode, on its own tracing RPC): `own_funds: "thornode"`, `own_funds_rpc: "own"`, and the
  // own-funds offer of a full node.
  const thornode = await shown({ mode: 'none', ownFunds: true, withThornodeSenders: true, withOwnFunds: true })
  assert.deepEqual(thornode.index, { mode: 'none', off: ['deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders', own_funds: 'thornode',
    own_funds_rpc: 'own' })
  assert.deepEqual([thornode.shield_accounting?.version, thornode.own_funds], [1, { version: 2, available: true }])
  // A senders accounting that reads no own funds never says so, whatever the caller passes.
  assert.deepEqual((await shown({ mode: 'none', ownFunds: true, withSenders: true, withOwnFunds: true })).index,
    { mode: 'none', off: ['own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders' })
  // ... and a light node without one says what it always said, whatever accounting a caller passes (the full one is not used there).
  assert.deepEqual((await shown({ mode: 'none', withAccounting: true })).index, { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' })
})

test('a light node with a tracing RPC answers GET /shieldable by the senders; own funds stay 503 NODE_LIGHT, saying how to send the return', async () => {
  const metrics = createRelayMetrics()
  const node = await nodeOf({ mode: 'none', withSenders: true, withOwnFunds: true, metrics })
  try {
    const response = await node.get(`/shieldable?subwallet=${sendersWallet}`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual([body.subwallet, body.height, body.coins], [sendersWallet, 998, [{ denom: 'rune', balance: '1000', shieldable: '1000', held_back: '0', reasons: [] }]])
    // An address that is no sub-wallet is refused before anything about it is screened, as on a full node.
    const refused = await node.get(`/shieldable?subwallet=${thor(4)}`)
    assert.deepEqual([refused.status, (await refused.json()).reason], [403, 'not_subwallet'])
    for (const [path, body] of [['/own-funds-attestation', { subwallet: sendersWallet, coins: [{ denom: 'rune', amount: '1' }] }], ['/own-funds-quote', { subwallet: sendersWallet }]] as const) {
      const answer = await node.postAs(path, body)
      assert.equal(answer.status, 503, path)
      assert.equal(answer.headers.get('retry-after'), null)
      assert.deepEqual(await answer.json(), { error: NODE_LIGHT_OWN_FUNDS_ERROR, code: NODE_LIGHT_CODE }, path)
    }
    const counters = metrics.flush().counters
    assert.deepEqual([counters['shieldable.outcome.ok'], counters['own_funds.refused.node_light'], counters['own_funds.quote.refused.node_light']], [1, 1, 1])
    assert.match(NODE_LIGHT_OWN_FUNDS_ERROR, /^This node is a light node: it screens a return by its senders and attests no own funds\. Nothing was submitted or signed\. Send the return without an own-funds attestation \(it then waits in the admission window\), or use a full node for this\.$/)
    assert(!/[–—]|v2/i.test(NODE_LIGHT_OWN_FUNDS_ERROR))
  } finally { await node.close() }
  // On standby it says NODE_STANDBY first, as every node does.
  const standby = await nodeOf({ mode: 'none', withSenders: true, standby: true })
  try {
    assert.equal((await (await standby.get(`/shieldable?subwallet=${sendersWallet}`)).json()).code, NODE_STANDBY_CODE)
    assert.equal((await (await standby.postAs('/own-funds-quote', { subwallet: sendersWallet })).json()).code, NODE_STANDBY_CODE)
  } finally { await standby.close() }
})

test('a light node that attests own funds (priced by THORNode) serves the own-funds quote and attestation as a full node does', async () => {
  const metrics = createRelayMetrics()
  const node = await nodeOf({ mode: 'none', ownFunds: true, withThornodeSenders: true, withOwnFunds: true, metrics })
  try {
    const quote = await node.postAs('/own-funds-quote', { subwallet: sendersWallet })
    assert.equal(quote.status, 200)
    assert.deepEqual(await quote.json(), { height: 998, own: [{ denom: 'rune', amount: '1000' }] })
    const field = (byte: string) => byte.repeat(32)
    const request = { subwallet: sendersWallet, coins: [{ denom: 'rune', amount: '1000' }], reserve_commitment: field('0a'), control_nullifier: field('0b'), root: field('0c') }
    const signed = await node.postAs('/own-funds-attestation', request)
    const body = await signed.json()
    assert.equal(signed.status, 200, JSON.stringify(body))
    assert.deepEqual(Object.keys(body).sort(), ['expiry_height', 'node', 'signature'])
    // More than its own value: refused with what could be attested (the return goes without the attestation for the rest, and waits).
    const more = await node.postAs('/own-funds-attestation', { ...request, coins: [{ denom: 'rune', amount: '1001' }] })
    assert.deepEqual([more.status, (await more.json()).own], [403, [{ denom: 'rune', amount: '1000' }]])
    const counters = metrics.flush().counters
    assert.deepEqual([counters['own_funds.quote.ok'], counters['own_funds.granted'], counters['own_funds.refused.own_funds_insufficient']], [1, 1, 1])
  } finally { await node.close() }
})

test('a light node answers 503 NODE_LIGHT, calmly, on the routes it does not serve; on standby it says NODE_STANDBY first', async () => {
  const metrics = createRelayMetrics()
  const node = await nodeOf({ mode: 'none', metrics })
  try {
    for (const [method, path, body] of [['GET', `/shieldable?subwallet=${thor(9, 32)}`, undefined],
      ['POST', '/own-funds-attestation', { subwallet: thor(9, 32), coins: [{ denom: 'rune', amount: '1' }] }], ['POST', '/own-funds-quote', { subwallet: thor(9, 32) }]] as const) {
      const response = method === 'GET' ? await node.get(path) : await node.postAs(path, body)
      assert.equal(response.status, 503, path)
      assert.equal(response.headers.get('retry-after'), null, 'no hour will serve it')
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await response.json(), { error: NODE_LIGHT_ERROR, code: NODE_LIGHT_CODE }, path)
    }
    const counters = metrics.flush().counters
    assert.deepEqual([counters['shieldable.outcome.node_light'], counters['own_funds.refused.node_light'], counters['own_funds.quote.refused.node_light']], [1, 1, 1])
    assert.match(NODE_LIGHT_ERROR, /^This node is a light node: it does not screen shields or attest own funds\. Nothing was submitted or signed\. Use a full node for this\.$/)
    assert(!/[–—]|v2/i.test(NODE_LIGHT_ERROR))
  } finally { await node.close() }
  const standby = await nodeOf({ mode: 'none', standby: true })
  try {
    for (const path of ['/own-funds-attestation', '/own-funds-quote']) {
      const response = await standby.postAs(path, {})
      assert.deepEqual([response.status, (await response.json()).code], [503, NODE_STANDBY_CODE], path)
    }
    assert.equal((await (await standby.get(`/shieldable?subwallet=${thor(9, 32)}`)).json()).code, NODE_STANDBY_CODE)
  } finally { await standby.close() }
  // Whatever a caller passes for a funding source on a light node is not used: no route is mounted from it, no source is traced for a
  // deposit, and GET /node does not describe an accounting the node does not have.
  const mistaken = await nodeOf({ mode: 'none', withAccounting: true, withOwnFunds: true, sourceCheck: true })
  try {
    for (const [path, body] of [['/own-funds-attestation', { subwallet: thor(9, 32), coins: [{ denom: 'rune', amount: '1' }] }], ['/own-funds-quote', { subwallet: thor(9, 32) }]] as const) {
      assert.deepEqual([(await mistaken.postAs(path, body)).status, 'NODE_LIGHT'], [503, 'NODE_LIGHT'], path)
    }
    assert.equal((await (await mistaken.get(`/shieldable?subwallet=${thor(9, 32)}`)).json()).code, NODE_LIGHT_CODE)
    assert.equal((await mistaken.attest()).status, 200)
    assert.deepEqual(mistaken.sourceChecks, [])
    const info = await (await mistaken.get('/node')).json()
    assert(!('shield_accounting' in info) && !('own_funds' in info), 'a light node publishes no accounting')
  } finally { await mistaken.close() }
  // A node of another mode has none of these answers: its routes are the ones it always had.
  const full = await nodeOf({ mode: 'own' })
  try {
    assert.equal((await full.get(`/shieldable?subwallet=${thor(9, 32)}`)).status, 404, 'no accounting here: no such route, as before')
  } finally { await full.close() }
})

test('providers without the own-funds setting offer no own-funds attestation: the routes are not there, and the return waits its window', async () => {
  const off = await nodeOf({ mode: 'providers', ownFunds: false, withAccounting: true })
  try {
    for (const path of ['/own-funds-attestation', '/own-funds-quote']) assert.equal((await off.postAs(path, {})).status, 404, path)
    const info = await (await off.get('/node')).json()
    assert.deepEqual([info.own_funds, info.index.off, info.shield_accounting.version], [undefined, ['own_funds_attestations'], 1], 'shields are still screened, on the providers')
    // The shieldable accounting of a sub-wallet is served through the providers (here: no reading can be had, so it is unavailable, never a guess).
    const shieldable = await off.get(`/shieldable?subwallet=${thor(9, 32)}`)
    assert.deepEqual([shieldable.status, (await shieldable.json()).code], [503, 'SHIELDABLE_UNAVAILABLE'])
  } finally { await off.close() }
  const on = await nodeOf({ mode: 'providers', ownFunds: true, withAccounting: true, withOwnFunds: true })
  try {
    // On, the routes are the full node's: an invalid request is refused as it always was.
    assert.deepEqual([(await on.postAs('/own-funds-attestation', {})).status, (await on.postAs('/own-funds-quote', {})).status], [400, 400])
    const info = await (await on.get('/node')).json()
    assert.deepEqual([info.own_funds, info.index.off], [{ version: 2, available: true }, []])
  } finally { await on.close() }
})

// --- relays: a light node takes no shield -----------------------------------------------------------------------------------------------------

const relayPolicy: V2RelayPolicy = {
  addressPrefix: 'cosmwasm', minFees: new Map(), callRelayerFeeCaps: new Map([['rune', 100n]]),
  sponsoredActions: new Set(['withdraw', 'transfer_to_subwallet', 'merge_reserve_notes', 'create_subwallet', 'call_subwallet', 'shield_from_subwallet']),
  feeAuthorization: true, maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
}
const shield = () => ({ shield_from_subwallet: {
  root: '0'.repeat(63) + '1', nullifier: '0'.repeat(63) + '2', output_commitment: '0'.repeat(63) + '3', encrypted_output: 'AAAA',
  subwallet: toBech32('cosmwasm', new Uint8Array(32).fill(9)), amount: { denom: 'rune', amount: '5' }, reserve_commitment: '0'.repeat(63) + '4',
  encrypted_reserve_note: 'AAAA', reserve_deposit_proof: '1'.repeat(512), expiry_height: 26_900, control_proof: '1'.repeat(512),
} })
const withdraw = () => structuredClone(fixtures.find(item => item.name === 'withdraw')!.message) as Record<string, unknown>

test('a light node answers a relay with a shield 503 NODE_LIGHT before any limit is spent; every other relay is served as always', async () => {
  const relayed: unknown[] = []
  const executor: V2RelayExecutor = {
    address: toBech32('cosmwasm', new Uint8Array(20).fill(2)),
    async relay(message) { relayed.push(message); return { transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 } },
  }
  const metrics = createRelayMetrics()
  const gate = (light: boolean): V2RelayNodeGate => ({ operator, signerOpen: () => true, signerStatus: () => ({ linked: true, active: true }), ...(light ? { light: true } : {}) })
  const router = (light: boolean) => createV2RelayRouter({
    executor, policy: relayPolicy, chainId: 'testing', proxyContract: proxy, node: gate(light),
    // One request a minute per client: a refusal that spent the allowance would show on the next request.
    requestsPerMinute: 1, globalRequestsPerMinute: 1_000, metrics, readProtocolFeePolicy: async () => ({
      policy_version: 1, protocol_fee_bps: 1000, withdraw_fee_bps: 1000, fee_discounts: [], fee_collector: fixtures[0].fee_collector }),
  })
  const light = await serve(router(true))
  try {
    // A shield is relayed alone (a bundle is a funding transfer and a call), so /relay is the route that can carry one.
    const refused = await light.post('/relay', { relayer_address: executor.address, msg: shield() })
    assert.deepEqual([refused.status, refused.headers.get('retry-after'), await refused.json()], [503, null, { error: NODE_LIGHT_ERROR, code: NODE_LIGHT_CODE }])
    assert.deepEqual(relayed, [], 'nothing was submitted')
    assert.equal(metrics.flush().counters['relay.outcome.node_light'], 1)
    // The allowance was not spent (one request a minute): a relay without a shield goes through at once.
    const ok = await light.post('/relay', { relayer_address: executor.address, msg: withdraw() })
    assert.deepEqual([ok.status, (await ok.json()).ok], [200, true])
    assert.equal(relayed.length, 1)
  } finally { await light.close() }
  // A node that is not light relays the same shield as before.
  relayed.length = 0
  const full = await serve(router(false))
  try {
    const response = await full.post('/relay', { relayer_address: executor.address, msg: shield() })
    assert.deepEqual([response.status, (await response.json()).ok, relayed.length], [200, true, 1])
  } finally { await full.close() }
})

test('a light node with a tracing RPC takes a shield without an own-funds attestation; one that carries an attestation is 503 NODE_LIGHT before any limit is spent', async () => {
  const relayed: unknown[] = []
  const executor: V2RelayExecutor = {
    address: toBech32('cosmwasm', new Uint8Array(20).fill(2)),
    async relay(message) { relayed.push(message); return { transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 } },
  }
  const metrics = createRelayMetrics()
  const gate: V2RelayNodeGate = { operator, signerOpen: () => true, signerStatus: () => ({ linked: true, active: true }), light: true, shields: 'senders' }
  const attestation = { node: toBech32('cosmwasm', new Uint8Array(20).fill(7)), expiry_height: 27_000, signature: Buffer.alloc(64, 1).toString('base64') }
  // A deployment whose relay policy takes `own_funds` (a full node's); a light node's own policy never does (below).
  const router = (ownFunds: boolean) => createV2RelayRouter({
    executor, policy: { ...relayPolicy, ownFunds }, chainId: 'testing', proxyContract: proxy, node: gate,
    requestsPerMinute: 1, globalRequestsPerMinute: 1_000, metrics, readProtocolFeePolicy: async () => ({
      policy_version: 1, protocol_fee_bps: 1000, withdraw_fee_bps: 1000, fee_discounts: [], fee_collector: fixtures[0].fee_collector }),
  })
  const served = await serve(router(true))
  try {
    const withAttestation = { shield_from_subwallet: { ...shield().shield_from_subwallet, own_funds: attestation } }
    const refused = await served.post('/relay', { relayer_address: executor.address, msg: withAttestation })
    assert.deepEqual([refused.status, refused.headers.get('retry-after'), await refused.json()], [503, null, { error: NODE_LIGHT_OWN_FUNDS_ERROR, code: NODE_LIGHT_CODE }])
    assert.deepEqual(relayed, [], 'nothing was submitted')
    assert.equal(metrics.flush().counters['relay.outcome.node_light'], 1)
    // The allowance was not spent (one request a minute): the same shield without the attestation is relayed at once, as it is.
    const ok = await served.post('/relay', { relayer_address: executor.address, msg: shield() })
    assert.deepEqual([ok.status, (await ok.json()).ok], [200, true])
    assert.deepEqual(relayed, [shield()])
  } finally { await served.close() }
  // A light node's own policy (no own-funds attestations) refuses the field as malformed, as every node without them does.
  const own = await serve(router(false))
  try {
    const response = await own.post('/relay', { relayer_address: executor.address, msg: { shield_from_subwallet: { ...shield().shield_from_subwallet, own_funds: attestation } } })
    assert.equal(response.status, 400)
  } finally { await own.close() }
})

test('a light node that attests own funds (priced by THORNode) takes a shield that carries an own-funds attestation, as a full node does', async () => {
  const relayed: unknown[] = []
  const executor: V2RelayExecutor = {
    address: toBech32('cosmwasm', new Uint8Array(20).fill(2)),
    async relay(message) { relayed.push(message); return { transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 } },
  }
  const gate: V2RelayNodeGate = { operator, signerOpen: () => true, signerStatus: () => ({ linked: true, active: true }), light: true, shields: 'senders', ownFunds: 'thornode' }
  const attestation = { node: toBech32('cosmwasm', new Uint8Array(20).fill(7)), expiry_height: 27_000, signature: Buffer.alloc(64, 1).toString('base64') }
  const served = await serve(createV2RelayRouter({
    executor, policy: { ...relayPolicy, ownFunds: true }, chainId: 'testing', proxyContract: proxy, node: gate,
    requestsPerMinute: 10, globalRequestsPerMinute: 1_000, readProtocolFeePolicy: async () => ({
      policy_version: 1, protocol_fee_bps: 1000, withdraw_fee_bps: 1000, fee_discounts: [], fee_collector: fixtures[0].fee_collector }),
  }))
  try {
    const withAttestation = { shield_from_subwallet: { ...shield().shield_from_subwallet, own_funds: attestation } }
    const ok = await served.post('/relay', { relayer_address: executor.address, msg: withAttestation })
    assert.deepEqual([ok.status, (await ok.json()).ok], [200, true])
    assert.deepEqual(relayed, [withAttestation])
  } finally { await served.close() }
})

test('a light node that screens by the senders says why it relays no shield now: no admission window, or an own-funds attestation', async () => {
  for (const kind of ['no_window', 'own_funds'] as const) {
    const executor: V2RelayExecutor = {
      address: toBech32('cosmwasm', new Uint8Array(20).fill(2)),
      async relay(message) {
        if (message.shield_from_subwallet) throw new V2NodeLightError(kind)
        return { transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 }
      },
    }
    const { post, close } = await serve(createV2RelayRouter({
      executor, policy: relayPolicy, chainId: 'testing', proxyContract: proxy, requestsPerMinute: 1, globalRequestsPerMinute: 1_000,
      node: { operator, signerOpen: () => true, signerStatus: () => ({ linked: true, active: true }), light: true, shields: 'senders' },
    }))
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await post('/relay', { relayer_address: executor.address, msg: shield() })
        assert.deepEqual([response.status, response.headers.get('retry-after'), await response.json()],
          [503, null, { error: kind === 'no_window' ? NODE_LIGHT_NO_WINDOW_ERROR : NODE_LIGHT_OWN_FUNDS_ERROR, code: NODE_LIGHT_CODE }], `${kind} ${attempt}`)
      }
    } finally { await close() }
  }
  assert.match(NODE_LIGHT_NO_WINDOW_ERROR, /^This node is a light node: it relays a return only while the contract makes returns wait in the admission window, and no window is in force now\. Nothing was submitted\. Use a full node for this\.$/)
  assert(!/[–—]|v2/i.test(NODE_LIGHT_NO_WINDOW_ERROR))
})

test('a light node\'s screening hook refuses a shield with the same answer, and gives the note and the allowance back', async () => {
  let screens = 0
  const executor: V2RelayExecutor = {
    address: toBech32('cosmwasm', new Uint8Array(20).fill(2)),
    async relay(message) {
      screens++
      // The signer queue's screening of a node that is light (relayScreening.ts), reached here by a gate that did not know.
      if (message.shield_from_subwallet) throw new V2NodeLightError()
      return { transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 }
    },
  }
  const { post, close } = await serve(createV2RelayRouter({
    executor, policy: relayPolicy, chainId: 'testing', proxyContract: proxy, requestsPerMinute: 1, globalRequestsPerMinute: 1_000,
  }))
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post('/relay', { relayer_address: executor.address, msg: shield() })
      assert.deepEqual([response.status, await response.json()], [503, { error: NODE_LIGHT_ERROR, code: NODE_LIGHT_CODE }], `attempt ${attempt}: the same shield again is not a conflict`)
    }
    assert.equal(screens, 2)
  } finally { await close() }
})

// --- the assembled node ---------------------------------------------------------------------------------------------------------------------------

test('the node assembled in each mode: where its accounting comes from, what it serves, and that none reads an index it does not have', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-index-'))
  try {
    // Signers that can send a heartbeat (the node keeps one on its linked signers); nothing here relays.
    const signer = (address: string) => ({ address, heartbeat: async () => ({ transactionHash: 'AB'.repeat(32), gasUsed: 1, gasLimit: 1 }) }) as unknown as V2RelayExecutor
    const signerOne = signer(operator)
    const signerTwo = signer(signerAddresses[1])
    const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
    const publicKey = toBase64(await attestationPublicKey(key))
    const record = () => ({
      operator, active: true, status: { active: {} }, bond: { denom: 'rune', amount: '1000000000000' }, attestation_pubkey: publicKey,
      relayers: [{ address: signerAddresses[1], linked: true }], endpoint: 'https://node.example', registered_height: 1, last_active_height: 27_999_000,
    })
    // A node-network contract that marks degraded attestations; own-funds digests are answered below where a mode needs them.
    const queries: string[] = []
    const client = {
      async getHeight() { return 28_000_000 },
      async queryContractSmart(_contract: string, query: Record<string, any>) {
        queries.push(Object.keys(query)[0])
        if ('node_registry' in query) return {
          params: { bond: { denom: 'rune', amount: '1000000000000' }, unbonding_blocks: 201_600, emergency_exit_blocks: 100_800 },
          pending_bond_update: null, total_bonded: { denom: 'rune', amount: '1000000000000' }, last_activity_height: 27_999_000,
          emergency_exit_height: 28_099_800, emergency_exit_open: false, max_attestation_validity_blocks: 600, max_node_relayers: 16, bond_update_notice_blocks: 14_400,
        }
        if ('node' in query) return query.node.address === operator || query.node.address === signerAddresses[1] ? record() : null
        if ('deposit_attestation_digest' in query) {
          const fields = query.deposit_attestation_digest
          return { digest: toHex(attestationDigest({ chainId: 'thorchain-1', proxyContract: proxy, node: fields.node, depositor: fields.depositor, amount: fields.amount,
            commitment: fields.commitment, expiryHeight: fields.expiry_height, degraded: fields.degraded === true })) }
        }
        throw new Error(`Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant \`${Object.keys(query)[0]}\``)
      },
    }
    // A reading that finds nothing wrong with the depositor (older funds), and none for a sub-wallet: the two sources of a mode that agree, or the operator's own.
    const noFunding: FundingSourceReader = {
      sources: async () => { throw new V2ScreeningUnavailableError() }, knownRoot: async () => true,
      recentCredits: async (_address, _denoms, options) => { options.begin?.({ height: 27_999_998, balance: 10n }); return { height: 27_999_998, balance: 10n, exhausted: true } },
    }
    const logs: string[] = []
    // Providers that cannot be reached (no test asks a real host).
    const downProvider = () => ({
      chain: createLazyFundingChain(async () => { throw new Error('down') }),
      midgard: { height: async () => 28_000_000, actions: async () => ({ actions: [] }) } as FundingMidgard,
    })
    // THORNode's pools over a light node's tracing RPC (no test asks a real host): one Available pool, ten times the floor deep.
    const poolsAsked: string[] = []
    const thornodePools = (rpc: string) => ({
      height: async () => 28_000_000,
      pools: async (): Promise<PoolDepth[]> => { poolsAsked.push(rpc); return [{ asset: 'BTC.BTC', status: 'Available', balanceAsset: 1n, balanceRune: 10n ** 14n }] },
    })
    const assemble = async (env: Record<string, string>, extra: {
      reader?: ReturnType<typeof nodeChainReaderFromClient>; fundingSources?: FundingSourceReader
      sendersSources?: Parameters<typeof prepareV2Node>[0]['sendersSources']
      secondSendersSources?: Parameters<typeof prepareV2Node>[0]['secondSendersSources']
    } = {}) => {
      const logged: string[] = []
      const node = await prepareV2Node({
        config: parseV2NodeConfig(kEnv({ REDACTED_SCREENING_STATE_DIR: dir, ...env }))!, rpc: 'https://rpc.example', proxyContract: proxy, chainId: 'thorchain-1', prefix: 'thor',
        sponsoredActions: relayPolicy.sponsoredActions, log: line => { logged.push(line); logs.push(line) },
        reader: extra.reader ?? nodeChainReaderFromClient(client as never, { proxyContract: proxy }),
        provider: createOzoneProvider({ snapshot: noSnapshotSource, online: { screen: async () => ({ flagged: false }) } }),
        ...(extra.fundingSources ? { fundingSources: extra.fundingSources } : {}), providerSources: downProvider,
        ...(extra.sendersSources ? { sendersSources: extra.sendersSources } : {}),
        ...(extra.secondSendersSources ? { secondSendersSources: extra.secondSendersSources } : {}), thornodePools,
      })
      return { node, logged }
    }
    const shieldMessage = shield().shield_from_subwallet
    const subwallet = thor(9, 32)
    const shieldOf = { shield_from_subwallet: { ...shieldMessage, subwallet, root: '0'.repeat(63) + '1' } }
    const withdrawal = { withdraw: { recipient: thor(7) } } as Record<string, unknown>
    void withdrawal

    // own: the funding-source reader is the operator's own (here a seam); the accounting exists and nothing is logged about modes.
    const own = await assemble(OWN, { fundingSources: noFunding })
    assert.deepEqual([own.node.index, own.node.accounting !== undefined, own.logged.some(line => /index mode/.test(line))], [{ mode: 'own', off: [] }, true, false])

    // providers: the reader is built over the two providers, lazily (nothing is asked at start, so a provider that is down does not stop the node).
    const providers = await assemble(PROVIDERS)
    assert.deepEqual([providers.node.index, providers.node.accounting !== undefined], [{ mode: 'providers', off: ['own_funds_attestations'], deposit_attestations: 'degraded' }, true])
    assert.equal(providers.logged.filter(line => /index mode providers/.test(line)).length, 1)
    assert(providers.logged.every(line => !/provider-?[12]|liquify|second-provider/.test(line)), 'no host is logged')
    assert.deepEqual((await assemble({ ...PROVIDERS, REDACTED_PROVIDERS_OWN_FUNDS: 'true' })).node.index, { mode: 'providers', off: [], deposit_attestations: 'degraded' })
    // The reading of a sub-wallet through providers that cannot be reached is unavailable (503), never a pass.
    await assert.rejects(providers.node.accounting!.account(subwallet), (error: unknown) => error instanceof V2ScreeningUnavailableError, 'a reading needs both providers')

    // none: no reader, no accounting; a relay that carries a shield is refused as a light node's before anything is screened.
    const none = await assemble(NONE)
    assert.deepEqual([none.node.index.mode, none.node.accounting, none.logged.filter(line => /index mode none/.test(line)).length], ['none', undefined, 1])
    queries.length = 0
    await assert.rejects(none.node.screen([shieldOf]), V2NodeLightError)
    // ... and the contract's deposit switches are not even read for it: no reader query for `deposit_status` was made.
    assert.deepEqual(queries.filter(name => name === 'deposit_status'), [])
    // A withdrawal is screened on the lists as on any node: it is never this feature's refusal.
    await none.node.screen([{ withdraw: { recipient: thor(7) } }])

    // none with a tracing RPC: the senders screening over it (here a seam), read only when a shield needs it; the deposit switches are read first,
    // and the shield is relayed only while the contract's admission window makes it wait (its `admission_config`, from the node state's reading).
    let delay = 1_200
    const windowed = { ...client, async queryContractSmart(contract: string, query: Record<string, any>) {
      if ('admission_config' in query) {
        queries.push('admission_config')
        return { admission_delay_blocks: delay, incident_delay_blocks: 14_400, effective_delay_blocks: delay, incident_mode: false, incident_mimir: false,
          incident_guardian_until: null, admission_paused: false, pending_count: 0, next_release_height: null, active_nodes: 3, reject_threshold: 2,
          max_admissions_per_call: 20, max_reject_reason_bytes: 256 }
      }
      return client.queryContractSmart(contract, query)
    } }
    const tracing = { chain: { ...sendersChain().chain, knownRoot: async () => true }, callTxs: async () => ({ totalCount: 0, txs: [] }) }
    const windowedReader = () => nodeChainReaderFromClient(windowed as never, { proxyContract: proxy })
    const NO_OWN_FUNDS = { mode: 'none', off: ['own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders' }
    // A third party's tracing RPC alone (a public host, nothing backs it): shields by their senders, no own funds, and one line saying how to
    // turn them on.
    const senders = await assemble({ ...NONE, REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example' }, { sendersSources: tracing, reader: windowedReader() })
    assert.deepEqual([senders.node.accounting?.basis, senders.node.accounting?.ownFunds, senders.node.index], ['senders', undefined, NO_OWN_FUNDS])
    assert.deepEqual(senders.logged.filter(line => line === LIGHT_OWN_FUNDS_NO_BASIS_LINE), [LIGHT_OWN_FUNDS_NO_BASIS_LINE])
    assert.match(LIGHT_OWN_FUNDS_NO_BASIS_LINE, /^Relayer node: own-funds attestations are off on this light node: its tracing RPC is on a public host, which is no basis for them; to turn them on, run the tracing RPC on this host or your private network, set REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true if it is your own THORNode on another server, or add a second tracing RPC on another host \(REDACTED_SCREENING_TX_SEARCH_RPC_2\) that must agree with it; returns through this node wait in the admission window$/)
    // The operator's own (declared): own funds priced by THORNode on it, `own_funds_rpc: "own"`.
    const declared = await assemble({ ...NONE, REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' },
      { sendersSources: tracing, reader: windowedReader() })
    assert.deepEqual([declared.node.accounting?.ownFunds, declared.node.index], ['thornode',
      { mode: 'none', off: ['deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders', own_funds: 'thornode', own_funds_rpc: 'own' }])
    assert.equal(declared.logged.filter(line => /own funds are attested with the full node's rules and caps, priced by THORNode's pool depths \(own_funds thornode, on the operator's own tracing RPC\), each reading checked against REDACTED_RPC's balances/.test(line)).length, 1)
    assert(!declared.logged.includes(LIGHT_OWN_FUNDS_NO_BASIS_LINE))
    // Two that must agree: `own_funds_rpc: "agreeing"`, the second one read for own funds (and priced on both), never for a shield alone.
    const agreeing = await assemble({ ...NONE, REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc2.example' },
      { sendersSources: tracing, secondSendersSources: tracing,
        // REDACTED_RPC shows the sub-wallet's balances at the reading's height as the two tracing RPCs do.
        reader: { ...windowedReader(), balancesAt: async () => new Map([['rune', 1_000n]]) } })
    assert.deepEqual([agreeing.node.accounting?.ownFunds, agreeing.node.index.own_funds_rpc], ['thornode', 'agreeing'])
    assert.equal(agreeing.logged.filter(line => /\(own_funds thornode, read on two tracing RPCs that must agree\)/.test(line)).length, 1)
    poolsAsked.length = 0
    const quoted = await agreeing.node.accounting!.account(sendersWallet, undefined, { ownFunds: true })
    assert.deepEqual([...quoted.ownFunds!.own, ...poolsAsked], [['rune', 1_000n]], 'RUNE needs no price: THORNode is not asked')
    // REDACTED_LIGHT_OWN_FUNDS=false: the senders screening as before, no own funds, and no line on how to turn them on.
    const sendersOnly = await assemble({ ...NONE, REDACTED_SCREENING_TX_SEARCH_RPC: 'https://10.0.0.5:27147', REDACTED_LIGHT_OWN_FUNDS: 'false' },
      { sendersSources: tracing, reader: windowedReader() })
    assert.deepEqual([sendersOnly.node.accounting?.ownFunds, sendersOnly.node.index, sendersOnly.logged.includes(LIGHT_OWN_FUNDS_NO_BASIS_LINE)],
      [undefined, NO_OWN_FUNDS, false])
    // A reader that cannot read balances at a pinned height cannot check a reading: such a node does not start with own funds.
    const { balancesAt: _unused, ...noBalances } = windowedReader()
    await assert.rejects(assemble({ ...NONE, REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' },
      { sendersSources: tracing, reader: noBalances }),
      /cannot read balances at a pinned height on REDACTED_RPC, which own-funds attestations need; refusing to start \(or set REDACTED_LIGHT_OWN_FUNDS=false\)/)
    assert.equal(senders.logged.filter(line => /index mode none \(a light node\) with a tracing RPC: shields are screened by their senders/.test(line)).length, 1)
    assert(senders.logged.every(line => !/rpc\.example/.test(line)), 'no host is logged')
    const sendersShield = { shield_from_subwallet: { ...shieldMessage, subwallet: sendersWallet, root: '0'.repeat(63) + '1', amount: { denom: 'rune', amount: '5' } } }
    // Before the node state is read nothing says the window is in force: no shield is relayed.
    await assert.rejects(senders.node.screen([sendersShield]), (error: unknown) => error instanceof V2NodeLightError && error.kind === 'no_window')

    // Started: GET /node and the routes follow the mode, on a contract that marks degraded attestations.
    for (const [mode, env, expected] of [
      ['own', OWN, { index: { mode: 'own', off: [] }, ownFunds: false, light: false }],
      ['providers', PROVIDERS, { index: { mode: 'providers', off: ['own_funds_attestations'], deposit_attestations: 'degraded' }, ownFunds: false, light: false }],
      ['none', NONE, { index: { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' }, ownFunds: false, light: true }],
    ] as const) {
      const { node } = await assemble(env, mode === 'none' ? {} : { fundingSources: noFunding })
      const runtime = await node.start([signerOne, signerTwo])
      const served = await serve(runtime.router)
      try {
        const info = await (await served.get('/node')).json()
        assert.deepEqual([info.index, runtime.ownFundsAttestations, runtime.relayGate.light === true], [expected.index, expected.ownFunds, expected.light], mode)
        // The deposit attestation of this assembled node is signed as the mode says.
        const attested = await served.post('/deposit-attestation', REQUEST)
        assert.equal(attested.status, 200, mode)
        const answer = await attested.json()
        const verified = await signedWith(answer, fromBase64(publicKey))
        assert.deepEqual(verified, mode === 'own' ? { regular: true, degraded: false } : { regular: false, degraded: true }, mode)
        const shieldable = await served.get(`/shieldable?subwallet=${subwallet}`)
        assert.deepEqual([shieldable.status, (await shieldable.json()).code], mode === 'none' ? [503, NODE_LIGHT_CODE] : [503, 'SHIELDABLE_UNAVAILABLE'], mode)
        if (mode === 'providers') {
          // The providers are what the deposit's source check reads through: with none to answer, a deposit is unavailable, not signed.
          const unreachable = await assemble(PROVIDERS)
          const served2 = await serve((await unreachable.node.start([signerOne, signerTwo])).router)
          try {
            const refused = await served2.post('/deposit-attestation', REQUEST)
            assert.deepEqual([refused.status, (await refused.json()).kind], [503, 'screening_unavailable'])
          } finally { await served2.close() }
        }
      } finally {
        await served.close()
        runtime.stop()
      }
    }
    // Started with a tracing RPC: GET /node says how shields are screened, GET /shieldable answers by the senders, the relay gate takes shields.
    {
      const runtime = await senders.node.start([signerOne, signerTwo])
      const served = await serve(runtime.router)
      try {
        queries.length = 0
        await senders.node.screen([sendersShield])
        assert.equal(queries.filter(name => name === 'deposit_status').length, 1, 'the deposit switches are read for a shield')
        // One with an own-funds attestation is a light node's refusal (it checks no own funds).
        await assert.rejects(senders.node.screen([{ shield_from_subwallet: { ...sendersShield.shield_from_subwallet, own_funds: {} } }]),
          (error: unknown) => error instanceof V2NodeLightError && error.kind === 'own_funds')
        // The DAO sets the window to 0: from the next reading of the node state no shield is relayed (nothing could reject it).
        delay = 0
        await runtime.monitor.refresh()
        await assert.rejects(senders.node.screen([sendersShield]), (error: unknown) => error instanceof V2NodeLightError && error.kind === 'no_window' &&
          /no window is in force now/.test(error.message))
        // Every other relay goes on.
        await senders.node.screen([{ withdraw: { recipient: thor(7) } }])
        delay = 1_200
        await runtime.monitor.refresh()
        await senders.node.screen([sendersShield])
        const info = await (await served.get('/node')).json()
        assert.deepEqual([info.index, runtime.ownFundsAttestations, runtime.relayGate.light, runtime.relayGate.shields],
          [{ mode: 'none', off: ['own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders' }, false, true, 'senders'])
        const shieldable = await served.get(`/shieldable?subwallet=${sendersWallet}`)
        assert.deepEqual([shieldable.status, (await shieldable.json()).coins], [200, [{ denom: 'rune', balance: '1000', shieldable: '1000', held_back: '0', reasons: [] }]])
        assert.deepEqual([(await served.post('/own-funds-quote', { subwallet: sendersWallet })).status], [503])
        // A deposit attestation is a light node's: the lists only, degraded.
        const attested = await served.post('/deposit-attestation', REQUEST)
        assert.deepEqual(await signedWith(await attested.json(), fromBase64(publicKey)), { regular: false, degraded: true })
      } finally {
        await served.close()
        runtime.stop()
      }
    }
    // A contract without the degraded domain: a node in providers or none mode says so at start and attests no deposit.
    const unmarked = { ...client, async queryContractSmart(contract: string, query: Record<string, any>) {
      if ('deposit_attestation_digest' in query && 'degraded' in query.deposit_attestation_digest) throw new Error('Query failed with (6): unknown field `degraded`')
      return client.queryContractSmart(contract, query)
    } }
    const { node: lightOnOld, logged } = await assemble(NONE, { reader: nodeChainReaderFromClient(unmarked as never, { proxyContract: proxy }) })
    const runtime = await lightOnOld.start([signerOne, signerTwo])
    try {
      assert(logged.some(line => /no degraded attestations, so a node in index mode providers or none attests no deposit/.test(line)))
      const served = await serve(runtime.router)
      try {
        assert.equal((await served.post('/deposit-attestation', REQUEST)).status, 503)
        assert.equal((await (await served.get('/node')).json()).attestation.available, false)
      } finally { await served.close() }
    } finally { runtime.stop() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// FINAL-GAP KI-N1: the K/v2 node priced tokens with no THORChain pool by nothing (its light path built THORNode's prices without FIN,
// its Midgard modes Midgard's pools only): own money spent on FIN for such a token counted foreign. FIN's codes are known there too now.
test('FINAL-GAP KI-N1: a K node knows FIN\'s mainnet codes, REDACTED_SCREENING_FIN_CODE_CHECKSUMS adds; its light and Midgard prices both read FIN', () => {
  const builtIn = ['5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071', '2cd5dc97b5da032dcb35a0ac08e02a255ba5efe8188d3298cdc8f69bd509b606']
  assert.deepEqual(parse(OWN).screening.finCodeChecksums, builtIn)
  assert.deepEqual(parse(NONE, { REDACTED_SCREENING_FIN_CODE_CHECKSUMS: `${'AB'.repeat(32)}` }).screening.finCodeChecksums, [...builtIn, 'ab'.repeat(32)])
  assert.throws(() => parse(OWN, { REDACTED_SCREENING_FIN_CODE_CHECKSUMS: 'abc' }), (error: unknown) => refusal(error, /Invalid REDACTED_SCREENING_FIN_CODE_CHECKSUMS/))
  const service = require('node:fs').readFileSync(join(__dirname, 'nodeService.ts'), 'utf8') as string
  // The light path: THORNode's pools and FIN's books over the tracing RPC.
  assert.match(service, /recorder: createPoolRecorder\(\{ file: poolRecordFile\(config\.screening\.stateDir, rpc\), metrics, log \}\), metrics, fin: finOver\(rpc\),/)
  // The Midgard modes: Midgard's pools first, FIN's books behind them, for the reader of each mode.
  assert.match(service, /codeChecksums: config\.screening\.finCodeChecksums/)
  assert.equal((service.match(/\.\.\.\(finFallback \? \{ finFallback \} : \{\}\)/g) ?? []).length, 2)
})
