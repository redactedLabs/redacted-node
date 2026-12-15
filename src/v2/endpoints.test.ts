import assert = require('node:assert/strict')
import test = require('node:test')
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'

import { allowLoopbackHttp, isLoopbackHost, loopbackHttpWarning, parseProducerUrl, parseRpcV2 } from './endpoints'
import { parseV2NodeConfig, parseSnapshotUrls } from './nodeConfig'
import { parseMidgardUrl } from './screening/fundingSources'
import { parseOzoneUrl } from './screening/ozone'
import { parseReadFailoverRpcs } from './relayer'

const operator = toBech32('thor', new Uint8Array(20).fill(7))
const kEnv = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PREFIX: 'thor', REDACTED_NODE_MODE: 'k', REDACTED_NODE_OPERATOR: operator, REDACTED_NODE_ATTESTATION_KEY: '0'.repeat(63) + '9', REDACTED_RELAYER_GAS_PRICE: '0rune',
  REDACTED_SCREENING_STATE_DIR: '/var/lib/redacted-node/screening', REDACTED_SCREENING_MIDGARD_URL: 'https://midgard.example',
  REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example', REDACTED_SCREENING_OPERATOR_HOSTS: 'midgard.example,rpc.example', ...overrides,
})

test('producer URLs: https, or plain http to this host only when the operator allows it explicitly', () => {
  for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '[::1]', '::1']) assert.equal(isLoopbackHost(host), true, host)
  for (const host of ['128.0.0.1', 'example.com', '[2001:db8::1]', '10.0.0.1']) assert.equal(isLoopbackHost(host), false, host)
  assert.equal(parseProducerUrl('https://rpc.example/path', 'X').loopbackHttp, false)
  for (const url of ['http://127.0.0.1:26657', 'http://localhost:26657/rpc', 'http://[::1]:26657']) {
    assert.throws(() => parseProducerUrl(url, 'X'), /^Error: Invalid X: plain http to this host needs X_ALLOW_LOOPBACK_HTTP=true/, url)
    assert.equal(parseProducerUrl(url, 'X', { allowLoopbackHttp: true }).loopbackHttp, true, url)
  }
  for (const url of ['http://rpc.example', 'ws://127.0.0.1:26657', 'wss://rpc.example', 'ftp://rpc.example', 'file:///tmp/x', 'nonsense', '',
    'https://user:pw@rpc.example', 'https://rpc.example/?apikey=1', 'https://rpc.example/#x']) {
    assert.throws(() => parseProducerUrl(url, 'X', { allowLoopbackHttp: true }), /^Error: Invalid X/, url)
  }
  assert.equal(allowLoopbackHttp({}, 'X'), false)
  assert.equal(allowLoopbackHttp({ X_ALLOW_LOOPBACK_HTTP: 'true' }, 'X'), true)
  assert.throws(() => allowLoopbackHttp({ X_ALLOW_LOOPBACK_HTTP: 'yes' }, 'X'), /Invalid X_ALLOW_LOOPBACK_HTTP/)
  assert.match(loopbackHttpWarning('X'), /^Warning: X uses plain http to this host: .*single-tenant host/)
})

test('audit: REDACTED_RPC is checked like every other producer, in every start path', () => {
  // Before the fix REDACTED_RPC was taken with no scheme or host check at all.
  assert.equal(parseRpcV2({ REDACTED_RPC: 'https://thorchain.ibs.team/rpc' }).loopbackHttp, false)
  for (const value of ['http://rpc.example', 'ws://127.0.0.1:26657', 'https://user:pw@rpc.example', 'https://rpc.example/?key=1', 'rpc.example', undefined]) {
    assert.throws(() => parseRpcV2({ REDACTED_RPC: value, REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true' }), /Invalid REDACTED_RPC/, String(value))
  }
  assert.throws(() => parseRpcV2({ REDACTED_RPC: 'http://127.0.0.1:26657' }), /REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true/)
  assert.equal(parseRpcV2({ REDACTED_RPC: 'http://127.0.0.1:26657', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true' }).loopbackHttp, true)
  const read = (file: string) => readFileSync(join(__dirname, file), 'utf8')
  assert.match(read('../api.ts'), /parseRpcV2\(process\.env\)/)
  assert.match(read('run-indexer.ts'), /parseRpcV2\(process\.env\)/)
  assert.match(read('node/cli.ts'), /parseProducerUrl\(rpc, 'REDACTED_RPC'/)
  assert.match(read('../api.ts'), /parseReadFailoverRpcs\(process\.env\.REDACTED_RELAYER_READ_FAILOVER_RPCS,\s+allowLoopbackHttp\(process\.env, 'REDACTED_RELAYER_READ_FAILOVER_RPCS'\)\)/)
})

test('audit: every loopback-http producer of a node needs its explicit setting, and is named for the startup warning', () => {
  const producers: Array<[string, string]> = [
    ['REDACTED_SCREENING_OZONE_URL', 'http://127.0.0.1:8090/api/screen'],
    ['REDACTED_SCREENING_MIDGARD_URL', 'http://127.0.0.1:8080'],
    ['REDACTED_SCREENING_TX_SEARCH_RPC', 'http://127.0.0.1:27147'],
  ]
  for (const [name, url] of producers) {
    // Before the fix each of these was accepted as it stands: whichever local account held the port was the producer.
    assert.throws(() => parseV2NodeConfig(kEnv({ [name]: url })), new RegExp(`${name}_ALLOW_LOOPBACK_HTTP=true`), name)
    const parsed = parseV2NodeConfig(kEnv({ [name]: url, [`${name}_ALLOW_LOOPBACK_HTTP`]: 'true' }))!
    assert.deepEqual(parsed.screening.loopbackHttp, [name], name)
  }
  const snapshot = kEnv({
    REDACTED_SCREENING_SNAPSHOT_URL: 'http://127.0.0.1:8091/api/v1/snapshot', REDACTED_SCREENING_SNAPSHOT_SIGNERS: `ed25519:${Buffer.alloc(32, 7).toString('base64')}`,
  })
  assert.throws(() => parseV2NodeConfig(snapshot), /REDACTED_SCREENING_SNAPSHOT_URL_ALLOW_LOOPBACK_HTTP=true/)
  assert.deepEqual(parseV2NodeConfig({ ...snapshot, REDACTED_SCREENING_SNAPSHOT_URL_ALLOW_LOOPBACK_HTTP: 'true' })!.screening.loopbackHttp,
    ['REDACTED_SCREENING_SNAPSHOT_URL'])
  // A local file and a query on a snapshot mirror stay allowed (as before); never plain http elsewhere.
  assert.deepEqual(parseSnapshotUrls('file:///var/lib/ozone/manifest.json,https://mirror.example/m.json?v=1'),
    ['file:///var/lib/ozone/manifest.json', 'https://mirror.example/m.json?v=1'])
  for (const parse of [(url: string) => parseOzoneUrl(url, true), (url: string) => parseMidgardUrl(url, true),
    (url: string) => parseReadFailoverRpcs(url, true), (url: string) => parseSnapshotUrls(url, true)]) {
    assert.throws(() => parse('http://producer.example/x'), /Invalid REDACTED_/)
  }
})

test('audit: K mode traces funding sources only through the operator\'s own RPC and Midgard, never REDACTED_RPC or a third party', () => {
  // Before the fix the tracing RPC defaulted to REDACTED_RPC (a third party's public RPC in the template), and any
  // https Midgard (the template's shared gateway) decided which payouts and running swaps shields saw.
  const unset = kEnv()
  delete unset.REDACTED_SCREENING_TX_SEARCH_RPC
  assert.throws(() => parseV2NodeConfig(unset), /K mode needs REDACTED_SCREENING_TX_SEARCH_RPC/)
  for (const [name, value] of [['REDACTED_SCREENING_TX_SEARCH_RPC', 'https://thorchain.ibs.team/rpc'],
    ['REDACTED_SCREENING_MIDGARD_URL', 'https://gateway.liquify.com/chain/thorchain_midgard']]) {
    assert.throws(() => parseV2NodeConfig(kEnv({ [name]: value })), new RegExp(`K mode: ${name} must be the operator's own`), name)
  }
  // A host the operator pins, or this host.
  const pinned = parseV2NodeConfig(kEnv({ REDACTED_SCREENING_TX_SEARCH_RPC: 'https://thornode.mine.example:27147',
    REDACTED_SCREENING_OPERATOR_HOSTS: 'midgard.example,thornode.mine.example' }))!
  assert.equal(pinned.screening.txSearchRpc, 'https://thornode.mine.example:27147/')
  assert.deepEqual(pinned.screening.operatorHosts, ['midgard.example', 'thornode.mine.example'])
  assert.equal(parseV2NodeConfig(kEnv({ REDACTED_SCREENING_TX_SEARCH_RPC: 'https://127.0.0.1:27147', REDACTED_SCREENING_OPERATOR_HOSTS: 'midgard.example' }))!
    .screening.txSearchRpc, 'https://127.0.0.1:27147/')
  for (const hosts of ['Midgard.Example', 'midgard.example,', 'https://midgard.example', 'midgard.example,midgard.example']) {
    assert.throws(() => parseV2NodeConfig(kEnv({ REDACTED_SCREENING_OPERATOR_HOSTS: hosts })), /REDACTED_SCREENING_OPERATOR_HOSTS|operator's own/, hosts)
  }
})
