import assert = require('node:assert/strict')
import test = require('node:test')

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts = require('typescript')

import { HopsConfigError, parseHopsConfig } from '../config'
import { onionV3HostOf } from '../protocol/endpoints'

const base = {
  REDACTED_CHAIN_ID: 'hops-localnet-1', REDACTED_RPC: 'http://127.0.0.1:26657', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true',
  REDACTED_PROXY: 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3', HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k',
  HOPS_ATTEST_KEY_FILE: '/run/credentials/redacted-node.service/hops-attest.key', HOPS_INDEPENDENT_VERIFIER: 'mock',
}

test('config: CORS_ORIGIN: the public routes answer any origin unless the operator restricts them; a mistake stops the node, naming the setting and not its value', () => {
  assert.equal(parseHopsConfig(base).corsOrigin, '*', 'unset')
  assert.equal(parseHopsConfig({ ...base, CORS_ORIGIN: '*' }).corsOrigin, '*')
  assert.equal(parseHopsConfig({ ...base, CORS_ORIGIN: ' * ' }).corsOrigin, '*')
  assert.deepEqual(parseHopsConfig({ ...base, CORS_ORIGIN: 'https://app.example.org, https://vault.example.org:8443' }).corsOrigin, ['https://app.example.org', 'https://vault.example.org:8443'])
  assert.deepEqual(parseHopsConfig({ ...base, CORS_ORIGIN: 'http://localhost:5173' }).corsOrigin, ['http://localhost:5173'], 'a local frontend')
  assert.equal(parseHopsConfig({ ...base, CORS_ORIGIN: '' }).corsOrigin, false, 'empty: no browser at all')
  for (const bad of ['*,https://app.example.org', 'https://app.example.org/', 'https://app.example.org/path', 'app.example.org', 'https://*.example.org', 'ftp://x.example.org', 'https://user@x.example.org']) {
    assert.throws(() => parseHopsConfig({ ...base, CORS_ORIGIN: bad }), (error: unknown) => error instanceof HopsConfigError && /CORS_ORIGIN/.test(error.message) && !error.message.includes(bad), bad)
  }
})

test('config: the defaults of a local node; every setting checked, refusals name the setting and never its value', () => {
  const config = parseHopsConfig(base)
  assert.deepEqual([config.roles, config.heartbeatBlocks, config.maxHoldBlocks, config.attestationValidityBlocks, config.gasPrice, config.listenHost],
    [['relay', 'attest', 'watch'], 600, 3_600, 300, '0rune', '127.0.0.1'])
  // Errata E-75: holds up to 3,600 blocks, kept on disk within 1,800 entries (review node-6: what one signer sends) and 2 GiB by default.
  assert.deepEqual([config.holdMaxEntries, config.holdMaxBytes, config.holdPerClient], [1_800, 2 * 1024 * 1024 * 1024, 64])
  assert.deepEqual([parseHopsConfig({ ...base, HOPS_MAX_HOLD_BLOCKS: '3600', HOPS_HOLD_MAX_ENTRIES: '20000', HOPS_HOLD_MAX_MB: '512' })].map(item => [item.maxHoldBlocks, item.holdMaxEntries, item.holdMaxBytes]),
    [[3_600, 20_000, 512 * 1024 * 1024]])
  // Errata E-75 (14): the screening record's bounds, as on a v2 node (main.ts passed the defaults whatever they said).
  assert.deepEqual([config.screeningRecordMaxDayBytes, config.screeningRecordMaxTotalBytes], [256 * 1024 * 1024, 4 * 1024 * 1024 * 1024])
  assert.deepEqual([parseHopsConfig({ ...base, REDACTED_SCREENING_RECORD_MAX_DAY_BYTES: '2097152', REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES: '8388608' })].map(item => [item.screeningRecordMaxDayBytes, item.screeningRecordMaxTotalBytes]),
    [[2_097_152, 8_388_608]])
  // A larger day bound brings the default total along, at twice it.
  assert.equal(parseHopsConfig({ ...base, REDACTED_SCREENING_RECORD_MAX_DAY_BYTES: String(4 * 1024 * 1024 * 1024) }).screeningRecordMaxTotalBytes, 8 * 1024 * 1024 * 1024)
  assert.deepEqual(config.independentVerifier, { kind: 'mock' })
  assert.deepEqual([config.listenPort, config.monitorMs, config.jobMs, config.cranks], [43_100, 15_000, 30_000, true])
  assert.deepEqual([parseHopsConfig({ ...base, HOPS_MONITOR_MS: '1000', HOPS_JOB_MS: '2000', HOPS_CRANKS: 'false' })].map(item => [item.monitorMs, item.jobMs, item.cranks]),
    [[1_000, 2_000, false]])
  assert.equal(parseHopsConfig({ ...base, CREDENTIALS_DIRECTORY: '/run/credentials/x.service', HOPS_ATTEST_KEY_FILE: '' }).attestKeyFile, '/run/credentials/x.service/hops-attest.key')
  const refused = (env: Record<string, string>, pattern: RegExp) => assert.throws(() => parseHopsConfig({ ...base, ...env }), (error: unknown) => error instanceof HopsConfigError && pattern.test(error.message))
  refused({ REDACTED_CHAIN_ID: '' }, /REDACTED_CHAIN_ID/)
  refused({ REDACTED_RPC: 'http://rpc.example:26657' }, /REDACTED_RPC must be https/)
  refused({ REDACTED_RPC_ALLOW_LOOPBACK_HTTP: '' }, /REDACTED_RPC must be https/)
  refused({ REDACTED_PROXY: 'thor1nope' }, /REDACTED_PROXY/)
  refused({ HOPS_NODE_OPERATOR: 'cosmos1x' }, /HOPS_NODE_OPERATOR/)
  refused({ HOPS_ATTEST_KEY_FILE: 'relative.key' }, /HOPS_ATTEST_KEY_FILE/)
  refused({ HOPS_INDEPENDENT_VERIFIER: '' }, /independent verifier/)
  refused({ REDACTED_CHAIN_ID: 'thorchain-1' }, /mock runs only on a local chain/)
  refused({ HOPS_ROLES: 'relay,miner' }, /HOPS_ROLES/)
  refused({ HOPS_ROLES: 'relay,relay' }, /HOPS_ROLES/)
  refused({ HOPS_MAX_HOLD_BLOCKS: '3601' }, /HOPS_MAX_HOLD_BLOCKS/)
  refused({ HOPS_HOLD_MAX_ENTRIES: '0' }, /HOPS_HOLD_MAX_ENTRIES/)
  refused({ HOPS_HOLD_MAX_MB: '8' }, /HOPS_HOLD_MAX_MB/)
  refused({ HOPS_HOLD_PER_CLIENT: '0' }, /HOPS_HOLD_PER_CLIENT/)
  refused({ REDACTED_SCREENING_RECORD_MAX_DAY_BYTES: '1024' }, /REDACTED_SCREENING_RECORD_MAX_DAY_BYTES/)
  refused({ REDACTED_SCREENING_RECORD_MAX_DAY_BYTES: '2097152', REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES: '2097152' }, /REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES/)
  refused({ HOPS_ATTESTATION_VALIDITY_BLOCKS: '600' }, /HOPS_ATTESTATION_VALIDITY_BLOCKS/)
  refused({ HOPS_PEERS: 'http://127.0.0.1:43001' }, /HOPS_PEERS must be https/)
  refused({ HOPS_WATCHTOWER_FILE: '/etc/hops/watchtower.json' }, /watchtower role/)
  refused({ HOPS_OWN_FUNDS_RPC: 'http://rpc.example' }, /HOPS_OWN_FUNDS_RPC must be https/)
  refused({ HOPS_ENDPOINT: 'https://user:pw@node.example' }, /credentials/)
  refused({ HOPS_MONITOR_MS: '999' }, /HOPS_MONITOR_MS/)
  refused({ HOPS_AGGREGATOR: '/opt/agg' }, /HOPS_AGGREGATOR must be/)
  refused({ HOPS_AGGREGATOR: 'command:/opt/agg' }, /aggregate role/)
  assert.equal(parseHopsConfig({ ...base, HOPS_ROLES: 'relay,aggregate', HOPS_AGGREGATOR: 'command:/opt/hops/bin/agg' }).aggregatorPath, '/opt/hops/bin/agg')
  // E-26, E-27: the set the aggregator was built for (pass 7's 74d9e5c0…), never a pinned default.
  const agg = { ...base, HOPS_ROLES: 'relay,aggregate', HOPS_AGGREGATOR: 'command:/opt/hops/bin/agg' }
  assert.equal(parseHopsConfig(agg).aggregatorSetDigest, undefined)
  assert.equal(parseHopsConfig({ ...agg, HOPS_AGGREGATOR_SET_DIGEST: '74d9e5c00e1b507ab27d24ffeee6b33c53d5036686eba6160f82c72e677ded3a' }).aggregatorSetDigest,
    '74d9e5c00e1b507ab27d24ffeee6b33c53d5036686eba6160f82c72e677ded3a')
  refused({ ...agg, HOPS_AGGREGATOR_SET_DIGEST: '74D9' }, /HOPS_AGGREGATOR_SET_DIGEST/)
  refused({ HOPS_AGGREGATOR_SET_DIGEST: '00'.repeat(32) }, /needs HOPS_AGGREGATOR/)
  refused({ HOPS_CRANKS: 'yes' }, /HOPS_CRANKS/)
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_PEERS: 'http://127.0.0.1:43001', HOPS_PEERS_ALLOW_LOOPBACK_HTTP: 'true' }).peers, ['http://127.0.0.1:43001'])
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_INDEPENDENT_VERIFIER: 'command:/opt/hops/bin/hops-verify', REDACTED_CHAIN_ID: 'thorchain-1' }).independentVerifier,
    { kind: 'command', path: '/opt/hops/bin/hops-verify' })
  // The box (packaging/strict-box): the socket systemd passed, and the disk guard's reading.
  assert.deepEqual([config.listenFd, config.diskStatusFile], [undefined, undefined])
  const boxed = parseHopsConfig({ ...base, HOPS_LISTEN_FD: '3', HOPS_DISK_STATUS_FILE: '/run/redacted-hops/disk.json' })
  assert.deepEqual([boxed.listenFd, boxed.diskStatusFile], [3, '/run/redacted-hops/disk.json'])
  refused({ HOPS_LISTEN_FD: '2' }, /HOPS_LISTEN_FD/)
  refused({ HOPS_LISTEN_FD: 'x' }, /HOPS_LISTEN_FD/)
  refused({ HOPS_DISK_STATUS_FILE: 'disk.json' }, /HOPS_DISK_STATUS_FILE/)
  // A message never carries a value: the setting's name only.
  try { parseHopsConfig({ ...base, REDACTED_PROXY: 'thor1secretvalue' }) } catch (error) { assert.doesNotMatch((error as Error).message, /secretvalue/) }
})

test('config: main.ts builds the screening record with the configured bounds, not the defaults (REDACTED_SCREENING_RECORD_MAX_*, errata E-75 (14))', () => {
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /createScreeningLog\(\{ dir: stateDir, maxDayBytes: config\.screeningRecordMaxDayBytes, maxTotalBytes: config\.screeningRecordMaxTotalBytes \}\)/)
})

test('config: reviewed THORName affiliates default to the pairs rj:50 and redacted:30 (partner-spec N6); the operator may set other pairs or bare names; a bad entry stops the node', () => {
  // local E2E 2026-11-03: without reviewed names every private swap with the swap page's quote memo (…:rj:50) was refused
  assert.deepEqual(parseHopsConfig(base).reviewedAffiliates, ['rj:50', 'redacted:30'])
  assert.deepEqual(parseHopsConfig({ ...base, REDACTED_SCREENING_REVIEWED_AFFILIATES: 'rj:50, redacted:30' }).reviewedAffiliates, ['rj:50', 'redacted:30'])
  assert.deepEqual(parseHopsConfig({ ...base, REDACTED_SCREENING_REVIEWED_AFFILIATES: 'rj, redacted:0, x:10000' }).reviewedAffiliates, ['rj', 'redacted:0', 'x:10000'])
  assert.deepEqual(parseHopsConfig({ ...base, REDACTED_SCREENING_REVIEWED_AFFILIATES: '' }).reviewedAffiliates, [])
  for (const bad of ['rj,bad name', 'rj:10001', 'rj:050', 'rj:-1', 'rj:50:1', 'rj/redacted', ':30', 'thor1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq:30']) {
    assert.throws(() => parseHopsConfig({ ...base, REDACTED_SCREENING_REVIEWED_AFFILIATES: bad }), (error: unknown) => error instanceof HopsConfigError && /REVIEWED_AFFILIATES/.test(error.message), bad)
  }
})

test('config: open-all N4: the account code checksums that take a zero-amount deposit default to release C\'s sub-wallet; HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS adds to them', () => {
  const c = '8ac9174c0594db6eb70b0f55adc19b6773b019ac4859a9b3c5b80fa913033a03'
  assert.deepEqual(parseHopsConfig(base).zeroAmountAccountChecksums, [c])
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS: `${'ab'.repeat(32)}, ${c}` }).zeroAmountAccountChecksums, [c, 'ab'.repeat(32)])
  for (const bad of ['xyz', 'ab'.repeat(31), 'ab'.repeat(33)]) {
    assert.throws(() => parseHopsConfig({ ...base, HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS: bad }), (error: unknown) => error instanceof HopsConfigError && /HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS/.test(error.message), bad)
  }
})

test('config: partner receipts (HOPS_PARTNER_RECEIPTS) are on by default; false turns them off; main.ts passes the switch', () => {
  assert.equal(parseHopsConfig(base).partnerReceipts, true)
  assert.equal(parseHopsConfig({ ...base, HOPS_PARTNER_RECEIPTS: '' }).partnerReceipts, true)
  assert.equal(parseHopsConfig({ ...base, HOPS_PARTNER_RECEIPTS: 'true' }).partnerReceipts, true)
  assert.equal(parseHopsConfig({ ...base, HOPS_PARTNER_RECEIPTS: 'false' }).partnerReceipts, false)
  assert.throws(() => parseHopsConfig({ ...base, HOPS_PARTNER_RECEIPTS: 'yes' }), (error: unknown) => error instanceof HopsConfigError && /HOPS_PARTNER_RECEIPTS/.test(error.message))
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /partnerReceipts: config\.partnerReceipts/)
})

test('config: the own-return admitter (HOPS_OWN_RETURN_ADMIT, errata E-90) is on by default; false turns it off; main.ts passes the switch', () => {
  assert.equal(parseHopsConfig(base).ownReturnAdmit, true)
  assert.equal(parseHopsConfig({ ...base, HOPS_OWN_RETURN_ADMIT: '' }).ownReturnAdmit, true)
  assert.equal(parseHopsConfig({ ...base, HOPS_OWN_RETURN_ADMIT: 'false' }).ownReturnAdmit, false)
  assert.throws(() => parseHopsConfig({ ...base, HOPS_OWN_RETURN_ADMIT: 'off' }), (error: unknown) => error instanceof HopsConfigError && /HOPS_OWN_RETURN_ADMIT/.test(error.message))
  assert.match(readFileSync(join(__dirname, '..', 'main.ts'), 'utf8'), /ownReturnAdmit: config\.ownReturnAdmit/)
})

test('config: the API limits per client and per node a minute (the 42-coin review): 600 and 30,000 by default, the operator may set them, main.ts passes them to the router', () => {
  const config = parseHopsConfig(base)
  assert.deepEqual([config.apiPerClientPerMinute, config.apiGlobalPerMinute], [600, 30_000])
  const set = parseHopsConfig({ ...base, HOPS_API_PER_CLIENT_PER_MINUTE: '1200', HOPS_API_GLOBAL_PER_MINUTE: '60000' })
  assert.deepEqual([set.apiPerClientPerMinute, set.apiGlobalPerMinute], [1_200, 60_000])
  for (const [key, bad] of [['HOPS_API_PER_CLIENT_PER_MINUTE', '10'], ['HOPS_API_PER_CLIENT_PER_MINUTE', 'lots'], ['HOPS_API_GLOBAL_PER_MINUTE', '100']]) {
    assert.throws(() => parseHopsConfig({ ...base, [key]: bad }), (error: unknown) => error instanceof HopsConfigError && error.message.includes(key), `${key}=${bad}`)
  }
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /limits: \{ perClientPerMinute: config\.apiPerClientPerMinute, globalPerMinute: config\.apiGlobalPerMinute,/)
})

test('config: the blob limits (errata E-94, F1): 30 reads per client a minute, 60 reads of one blob an hour, 10 writes per client a minute; main.ts passes them', () => {
  const config = parseHopsConfig(base)
  assert.deepEqual([config.blobReadsPerClientPerMinute, config.blobReadsPerIdPerHour, config.blobWritesPerClientPerMinute], [30, 60, 10])
  const set = parseHopsConfig({ ...base, HOPS_BLOB_READS_PER_CLIENT_PER_MINUTE: '60', HOPS_BLOB_READS_PER_ID_PER_HOUR: '120', HOPS_BLOB_WRITES_PER_CLIENT_PER_MINUTE: '20' })
  assert.deepEqual([set.blobReadsPerClientPerMinute, set.blobReadsPerIdPerHour, set.blobWritesPerClientPerMinute], [60, 120, 20])
  for (const [key, bad] of [['HOPS_BLOB_READS_PER_CLIENT_PER_MINUTE', '1'], ['HOPS_BLOB_READS_PER_ID_PER_HOUR', '5'], ['HOPS_BLOB_WRITES_PER_CLIENT_PER_MINUTE', '0'], ['HOPS_BLOB_READS_PER_ID_PER_HOUR', 'many']]) {
    assert.throws(() => parseHopsConfig({ ...base, [key]: bad }), (error: unknown) => error instanceof HopsConfigError && error.message.includes(key), `${key}=${bad}`)
  }
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /blobReadsPerClientPerMinute: config\.blobReadsPerClientPerMinute, blobWritesPerClientPerMinute: config\.blobWritesPerClientPerMinute/)
  assert.match(main, /blobReadsPerIdPerHour: config\.blobReadsPerIdPerHour/)
})

test('config: REVIEW4-node M2, new blobs a client (100) and an IPv6 /48 (400) may make a UTC day, and the store\'s bounds (1,024 MB, 100,000 blobs); main.ts passes them', () => {
  const config = parseHopsConfig(base)
  assert.deepEqual([config.blobCreatesPerClientPerDay, config.blobCreatesPerNetworkPerDay, config.blobMaxBytes, config.blobMaxEntries], [100, 400, 1_073_741_824, 100_000])
  const set = parseHopsConfig({ ...base, HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY: '20', HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY: '50', HOPS_BLOB_MAX_MB: '4096', HOPS_BLOB_MAX_ENTRIES: '500000' })
  assert.deepEqual([set.blobCreatesPerClientPerDay, set.blobCreatesPerNetworkPerDay, set.blobMaxBytes, set.blobMaxEntries], [20, 50, 4_294_967_296, 500_000])
  // A per-client allowance above the default network one raises the network's default with it.
  assert.equal(parseHopsConfig({ ...base, HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY: '1000' }).blobCreatesPerNetworkPerDay, 1_000)
  for (const [key, bad] of [['HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY', '0'], ['HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY', '10001'], ['HOPS_BLOB_MAX_MB', '8'],
    ['HOPS_BLOB_MAX_ENTRIES', '999'], ['HOPS_BLOB_MAX_ENTRIES', 'many']]) {
    assert.throws(() => parseHopsConfig({ ...base, [key]: bad }), (error: unknown) => error instanceof HopsConfigError && error.message.includes(key), `${key}=${bad}`)
  }
  assert.throws(() => parseHopsConfig({ ...base, HOPS_BLOB_CREATES_PER_CLIENT_PER_DAY: '50', HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY: '40' }),
    (error: unknown) => error instanceof HopsConfigError && error.message.includes('HOPS_BLOB_CREATES_PER_NETWORK_PER_DAY'))
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /blobCreatesPerClientPerDay: config\.blobCreatesPerClientPerDay, blobCreatesPerNetworkPerDay: config\.blobCreatesPerNetworkPerDay/)
  assert.match(main, /blobMaxBytes: config\.blobMaxBytes, blobMaxEntries: config\.blobMaxEntries/)
  const service = readFileSync(join(__dirname, 'service.ts'), 'utf8')
  assert.match(service, /maxBytes: params\.blobMaxBytes/)
  assert.match(service, /maxEntries: params\.blobMaxEntries/)
})

test('config: return kits (Stage A, keyless inbound) are off by default; the switch needs the relay and attest roles and the tracing RPC, and main.ts passes its bounds', () => {
  const config = parseHopsConfig(base)
  assert.deepEqual([config.returnKits, config.returnKitsMax, config.returnKitsPerDay, config.returnKitsPerClientPerDay, config.returnKitsLifetimeDays], [false, 2_000, 1_000, 40, 3])
  const tracing = { HOPS_OWN_FUNDS_RPC: 'http://127.0.0.1:26657', HOPS_OWN_FUNDS_RPC_ALLOW_LOOPBACK_HTTP: 'true' }
  assert.equal(parseHopsConfig({ ...base, ...tracing, HOPS_RETURN_KITS: 'false' }).returnKits, false)
  const on = parseHopsConfig({ ...base, ...tracing, HOPS_RETURN_KITS: 'true', HOPS_RETURN_KITS_MAX: '500', HOPS_RETURN_KITS_PER_DAY: '200', HOPS_RETURN_KITS_PER_CLIENT_PER_DAY: '10' })
  assert.deepEqual([on.returnKits, on.returnKitsMax, on.returnKitsPerDay, on.returnKitsPerClientPerDay], [true, 500, 200, 10])
  const refused = (env: Record<string, string>, pattern: RegExp) => assert.throws(() => parseHopsConfig({ ...base, ...env }), (error: unknown) => error instanceof HopsConfigError && pattern.test(error.message))
  // Without the funding-source accounting the node issues no screened-return leaf: the switch alone would promise what the node cannot do.
  refused({ HOPS_RETURN_KITS: 'true' }, /HOPS_RETURN_KITS needs HOPS_OWN_FUNDS_RPC/)
  refused({ ...tracing, HOPS_RETURN_KITS: 'true', HOPS_ROLES: 'relay,watch' }, /HOPS_RETURN_KITS needs the relay and attest roles/)
  refused({ ...tracing, HOPS_RETURN_KITS: 'true', HOPS_ROLES: 'attest,watch' }, /HOPS_RETURN_KITS needs the relay and attest roles/)
  refused({ HOPS_RETURN_KITS: 'yes' }, /HOPS_RETURN_KITS/)
  refused({ HOPS_RETURN_KITS_MAX: '0' }, /HOPS_RETURN_KITS_MAX/)
  refused({ HOPS_RETURN_KITS_MAX: '100001' }, /HOPS_RETURN_KITS_MAX/)
  refused({ HOPS_RETURN_KITS_PER_DAY: '0' }, /HOPS_RETURN_KITS_PER_DAY/)
  refused({ HOPS_RETURN_KITS_PER_CLIENT_PER_DAY: '2501' }, /HOPS_RETURN_KITS_PER_CLIENT_PER_DAY/)
  // A kit's lifetime at the node: days of blocks, at most an order's own 28.
  assert.equal(parseHopsConfig({ ...base, HOPS_RETURN_KITS_LIFETIME_DAYS: '7' }).returnKitsLifetimeDays, 7)
  refused({ HOPS_RETURN_KITS_LIFETIME_DAYS: '0' }, /HOPS_RETURN_KITS_LIFETIME_DAYS/)
  refused({ HOPS_RETURN_KITS_LIFETIME_DAYS: '29' }, /HOPS_RETURN_KITS_LIFETIME_DAYS/)
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /config\.returnKits \? \{ returnKits: \{ dir: join\(config\.stateDir, 'return-kits'\), maxKits: config\.returnKitsMax, perDay: config\.returnKitsPerDay, perClientPerDay: config\.returnKitsPerClientPerDay, lifetimeBlocks: 14_400 \* config\.returnKitsLifetimeDays \} \} : \{\}/)
})

test('config: the drive role (Stage B, the driven exit) is off by default; the switch needs the relay role and the prover\'s path, and main.ts refuses to start without a prover it can run', () => {
  const config = parseHopsConfig(base)
  assert.deepEqual([config.drive, config.driveProver, config.driveEscrowFactory, config.driveEscrowCodeChecksum, config.driveMax, config.drivePerDay, config.drivePerClientPerDay,
    config.driveRuntimeDir, config.driveProofTimeoutMs, config.driveSnapshotMaxRecords, config.driveLocalnetFast],
  [false, undefined, undefined, undefined, 200, 500, 20, '/var/lib/redacted-node/hops/drive/run', 120_000, 2_000_000, false])
  // The prover's path alone switches nothing on.
  assert.equal(parseHopsConfig({ ...base, HOPS_DRIVE_PROVER: '/opt/redacted-hops/bin/hops-vault' }).drive, false)
  assert.equal(parseHopsConfig({ ...base, HOPS_DRIVE: 'false' }).drive, false)
  const factory = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3'
  const checksum = '5f'.repeat(32)
  const on = parseHopsConfig({ ...base, HOPS_DRIVE: 'true', HOPS_DRIVE_PROVER: '/opt/redacted-hops/bin/hops-vault', HOPS_DRIVE_ESCROW_FACTORY: factory, HOPS_DRIVE_ESCROW_CODE_CHECKSUM: checksum,
    HOPS_DRIVE_MAX: '50', HOPS_DRIVE_PER_DAY: '100', HOPS_DRIVE_PER_CLIENT_PER_DAY: '5', HOPS_DRIVE_RUNTIME_DIR: '/dev/shm/redacted-drive',
    HOPS_DRIVE_PROOF_TIMEOUT_MS: '60000', HOPS_DRIVE_SNAPSHOT_MAX_RECORDS: '5000000', HOPS_DRIVE_LOCALNET_FAST: 'true' })
  assert.deepEqual([on.drive, on.driveProver, on.driveEscrowFactory, on.driveEscrowCodeChecksum, on.driveMax, on.drivePerDay, on.drivePerClientPerDay, on.driveRuntimeDir, on.driveProofTimeoutMs,
    on.driveSnapshotMaxRecords, on.driveLocalnetFast],
  [true, '/opt/redacted-hops/bin/hops-vault', factory, checksum, 50, 100, 5, '/dev/shm/redacted-drive', 60_000, 5_000_000, true])
  assert.equal(parseHopsConfig({ ...base, HOPS_STATE_DIR: '/srv/hops' }).driveRuntimeDir, '/srv/hops/drive/run')
  const refused = (env: Record<string, string>, pattern: RegExp) => assert.throws(() => parseHopsConfig({ ...base, ...env }), (error: unknown) => error instanceof HopsConfigError && pattern.test(error.message))
  refused({ HOPS_DRIVE: 'true' }, /HOPS_DRIVE needs HOPS_DRIVE_PROVER/)
  refused({ HOPS_DRIVE: 'true', HOPS_DRIVE_PROVER: '/opt/hops-vault', HOPS_ROLES: 'attest,watch' }, /HOPS_DRIVE needs the relay role/)
  refused({ HOPS_DRIVE: 'yes' }, /HOPS_DRIVE/)
  refused({ HOPS_DRIVE_PROVER: 'hops-vault' }, /HOPS_DRIVE_PROVER must be the absolute path/)
  refused({ HOPS_DRIVE_ESCROW_FACTORY: 'thor1nope', HOPS_DRIVE_ESCROW_CODE_CHECKSUM: checksum }, /HOPS_DRIVE_ESCROW_FACTORY/)
  // The factory and the escrow code are set together: the node takes an escrow only of that code under that factory.
  refused({ HOPS_DRIVE_ESCROW_FACTORY: factory }, /HOPS_DRIVE_ESCROW_FACTORY and HOPS_DRIVE_ESCROW_CODE_CHECKSUM are set together/)
  refused({ HOPS_DRIVE_ESCROW_CODE_CHECKSUM: checksum }, /set together/)
  refused({ HOPS_DRIVE_ESCROW_FACTORY: factory, HOPS_DRIVE_ESCROW_CODE_CHECKSUM: 'AB'.repeat(32) }, /HOPS_DRIVE_ESCROW_CODE_CHECKSUM/)
  refused({ HOPS_DRIVE_RUNTIME_DIR: 'shm' }, /HOPS_DRIVE_RUNTIME_DIR/)
  refused({ HOPS_DRIVE_MAX: '0' }, /HOPS_DRIVE_MAX/)
  refused({ HOPS_DRIVE_PER_CLIENT_PER_DAY: '2501' }, /HOPS_DRIVE_PER_CLIENT_PER_DAY/)
  refused({ HOPS_DRIVE_PROOF_TIMEOUT_MS: '100' }, /HOPS_DRIVE_PROOF_TIMEOUT_MS/)
  // The short windows are a local chain's.
  assert.throws(() => parseHopsConfig({ ...base, REDACTED_CHAIN_ID: 'thorchain-1', HOPS_INDEPENDENT_VERIFIER: 'command:/opt/verify', HOPS_DRIVE_LOCALNET_FAST: 'true' }), /HOPS_DRIVE_LOCALNET_FAST is for a local chain only/)
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  // The start: the prover is run for this deployment before the node serves, the deployment file it reads is made from this node's settings (the escrow's factory and code pinned),
  // and the keys and packages lie under the state directory.
  assert.match(main, /version = \(await prover\.check\(\)\)\.version/)
  assert.match(main, /HOPS_DRIVE is on and the prover \(HOPS_DRIVE_PROVER\) cannot be run for this deployment \(\$\{why\}\); refusing to start/)
  assert.match(main, /\{ swapEscrowFactory: config\.driveEscrowFactory, swapEscrowCodeChecksum: config\.driveEscrowCodeChecksum \}/)
  assert.match(main, /keys: loadDriveKeys\(join\(config\.stateDir, 'drive'\)\), prover, runtimeDir, dir: join\(config\.stateDir, 'drive', 'packages'\)/)
  assert.match(main, /\.\.\.\(drive \? \{ drive \} : \{\}\)/)
})

test('config: errata E-10, the proxy checksums: release B\'s pair always, the settings add more, a checksum in both or not 64 hex stops the node', () => {
  const config = parseHopsConfig(base)
  assert.deepEqual(config.proxyChecksums, { release: ['55e0f604ab44de34054cde013d89fe30744c0fae61c9ff667e68e96614be9e97'], rescue: ['7e9e3df8bd72200cade47cf2c587e14665f7bd66071a5e00fd244fe5e1e1326a'] })
  const releaseC = 'AB'.repeat(32)
  const rescueC = 'cd'.repeat(32)
  const more = parseHopsConfig({ ...base, HOPS_PROXY_RELEASE_CHECKSUMS: ` ${releaseC} `, HOPS_PROXY_RESCUE_CHECKSUMS: `${rescueC},${rescueC}` })
  assert.deepEqual(more.proxyChecksums, { release: [config.proxyChecksums.release[0], 'ab'.repeat(32)], rescue: [config.proxyChecksums.rescue[0], rescueC] })
  for (const [name, value] of [['HOPS_PROXY_RELEASE_CHECKSUMS', 'ab'], ['HOPS_PROXY_RESCUE_CHECKSUMS', 'zz'.repeat(32)]]) {
    assert.throws(() => parseHopsConfig({ ...base, [name]: value }), (error: unknown) => error instanceof HopsConfigError && error.message.includes(name) && !error.message.includes(value))
  }
  assert.throws(() => parseHopsConfig({ ...base, HOPS_PROXY_RESCUE_CHECKSUMS: config.proxyChecksums.release[0] }), /name the same checksum/)
  // main.ts passes them to the node.
  assert.match(readFileSync(join(__dirname, '..', 'main.ts'), 'utf8'), /proxyChecksums: config\.proxyChecksums/)
})


/** REVIEW5-node M1: Rujira FIN's mainnet codes (code 196 and code 194 of the K launch kit's chain snapshot). */
const FIN_196 = '5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071'
const FIN_194 = '2cd5dc97b5da032dcb35a0ac08e02a255ba5efe8188d3298cdc8f69bd509b606'

test('K-N5, REVIEW5-node M1: FIN\'s mainnet codes are always known; HOPS_FIN_CODE_CHECKSUMS adds more (64 hex digits each, comma-separated), anything else is refused', () => {
  assert.deepEqual(parseHopsConfig(base).finCodeChecksums, [FIN_196, FIN_194])
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_FIN_CODE_CHECKSUMS: '' }).finCodeChecksums, [FIN_196, FIN_194])
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_FIN_CODE_CHECKSUMS: `${'AB'.repeat(32)}, ${'cd'.repeat(32)},${FIN_194.toUpperCase()}` }).finCodeChecksums,
    [FIN_196, FIN_194, 'ab'.repeat(32), 'cd'.repeat(32)])
  assert.throws(() => parseHopsConfig({ ...base, HOPS_FIN_CODE_CHECKSUMS: 'ab'.repeat(31) }), /Invalid HOPS_FIN_CODE_CHECKSUMS/)
  assert.throws(() => parseHopsConfig({ ...base, HOPS_FIN_CODE_CHECKSUMS: `${'ab'.repeat(32)},thor1x` }), HopsConfigError)
  // main.ts builds FIN's markets on every node with own-funds readings (no longer only when the setting is given), with the log and metrics.
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /const fin = createFinMarkets\(\{ rpc: config\.ownFundsRpc, codeChecksums: config\.finCodeChecksums, metrics, log \}\)/)
  assert.doesNotMatch(main, /finCodeChecksums\.length \?/)
})

test('REVIEW5-node M1 (judge 1): a node set up from the box\'s template, with own-funds readings and the index on, knows FIN\'s codes', () => {
  const text = readFileSync(join(__dirname, '..', '..', '..', 'packaging', 'strict-box', 'hops.env.template'), 'utf8')
  const fills: Record<string, string> = {
    '<CHAIN_ID>': 'thorchain-1', '<STRICT_PROXY_ADDRESS>': 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3',
    '<THORNODE_RPC>': 'http://127.0.0.1:27147', '<OPERATOR_ADDRESS>': 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k', '<ROLES>': 'relay,attest,watch,blob',
    // install.sh's form of the verifier answer (mainnet refuses the mock)
    '<DOMAIN>': 'node.example.org', '<INDEPENDENT_VERIFIER>': 'command:/opt/redacted-hops/bin/hops-verify', '<APP_ORIGINS>': '*',
    '<OZONE_URL>': 'https://ozone.example.org', '<OZONE_SNAPSHOT_URL>': 'https://ozone.example.org/snapshot', '<OZONE_SNAPSHOT_KEY>': 'ab'.repeat(32),
  }
  const env: Record<string, string> = { CREDENTIALS_DIRECTORY: '/run/credentials/redacted-hops.service' }
  for (const line of text.split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line)
    if (!match) continue
    let value = match[2]
    for (const [placeholder, fill] of Object.entries(fills)) value = value.split(placeholder).join(fill)
    assert.doesNotMatch(value, /<[A-Z_]+>/, match[1])
    env[match[1]] = value
  }
  assert.equal(env.HOPS_FIN_CODE_CHECKSUMS, undefined, 'the template sets no FIN checksums')
  const config = parseHopsConfig(env)
  assert.ok(config.ownFundsRpc)
  assert.equal(config.ownFundsIndex, true)
  assert.deepEqual(config.finCodeChecksums, [FIN_196, FIN_194])
})

test('FINAL-GAP KI-N3: HOPS_OWN_FUNDS_ARCHIVE_RPCS: none by default; the CLI\'s trust rule (two on different hosts, or one as the operator\'s own); a mistake stops the node', () => {
  const tracing = { ...base, HOPS_OWN_FUNDS_RPC: 'https://rpc.example.org' }
  assert.deepEqual([parseHopsConfig(base).ownFundsArchives, parseHopsConfig(base).ownFundsArchiveOwn], [[], false])
  assert.deepEqual(parseHopsConfig({ ...tracing, HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://a.example.org, https://b.example.net/' }).ownFundsArchives,
    ['https://a.example.org', 'https://b.example.net'])
  const own = parseHopsConfig({ ...tracing, HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://archive.example.org', HOPS_OWN_FUNDS_ARCHIVE_OWN: 'true' })
  assert.deepEqual([own.ownFundsArchives, own.ownFundsArchiveOwn], [['https://archive.example.org'], true])
  assert.deepEqual(parseHopsConfig({ ...tracing, HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'http://127.0.0.1:27147', HOPS_OWN_FUNDS_ARCHIVE_OWN: 'true',
    HOPS_OWN_FUNDS_ARCHIVE_RPCS_ALLOW_LOOPBACK_HTTP: 'true' }).ownFundsArchives, ['http://127.0.0.1:27147'])
  const refused = (env: Record<string, string>, pattern: RegExp) => assert.throws(() => parseHopsConfig({ ...tracing, ...env }),
    (error: unknown) => error instanceof HopsConfigError && pattern.test(error.message), JSON.stringify(env))
  refused({ HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://archive.example.org' }, /trusted only as your own \(HOPS_OWN_FUNDS_ARCHIVE_OWN=true\)/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://a.example.org,https://b.example.org', HOPS_OWN_FUNDS_ARCHIVE_OWN: 'true' }, /must agree instead/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://a.example.org,https://a.example.org' }, /twice/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://a.example.org:443,https://A.example.org:26657' }, /same host/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'http://a.example.org,https://b.example.org' }, /HOPS_OWN_FUNDS_ARCHIVE_RPCS must be https/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://user:pw@a.example.org,https://b.example.org' }, /must not carry credentials/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_OWN: 'true' }, /needs the archive/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_OWN: 'yes', HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://archive.example.org' }, /Invalid HOPS_OWN_FUNDS_ARCHIVE_OWN/)
  refused({ HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://archive.example.org', HOPS_OWN_FUNDS_ARCHIVE_OWN: 'true', HOPS_OWN_FUNDS_INDEX: 'false' }, /needs HOPS_OWN_FUNDS_RPC and the own-funds index/)
  assert.throws(() => parseHopsConfig({ ...base, HOPS_OWN_FUNDS_ARCHIVE_RPCS: 'https://archive.example.org', HOPS_OWN_FUNDS_ARCHIVE_OWN: 'true' }), /needs HOPS_OWN_FUNDS_RPC/)
})

test('owner\'s decision of 2026-12-06: HOPS_OWN_FUNDS_BOND_INDEX_FROM is unset by default (every bond payout foreign); a block height with the own-funds RPC; anything else stops the node; main.ts passes it', () => {
  const tracing = { ...base, HOPS_OWN_FUNDS_RPC: 'https://rpc.example.org' }
  assert.equal(parseHopsConfig(base).ownFundsBondIndexFrom, undefined)
  assert.equal(parseHopsConfig({ ...tracing, HOPS_OWN_FUNDS_BOND_INDEX_FROM: '' }).ownFundsBondIndexFrom, undefined)
  assert.equal(parseHopsConfig({ ...tracing, HOPS_OWN_FUNDS_BOND_INDEX_FROM: '28620001' }).ownFundsBondIndexFrom, 28_620_001)
  for (const bad of ['0', '-1', '1.5', 'x', '99999999999999999999']) {
    assert.throws(() => parseHopsConfig({ ...tracing, HOPS_OWN_FUNDS_BOND_INDEX_FROM: bad }),
      (error: unknown) => error instanceof HopsConfigError && /HOPS_OWN_FUNDS_BOND_INDEX_FROM/.test(error.message), bad)
  }
  assert.throws(() => parseHopsConfig({ ...base, HOPS_OWN_FUNDS_BOND_INDEX_FROM: '28620001' }), /HOPS_OWN_FUNDS_BOND_INDEX_FROM needs HOPS_OWN_FUNDS_RPC/)
  assert.match(readFileSync(join(__dirname, '..', 'main.ts'), 'utf8'), /bondIndexFrom: config\.ownFundsBondIndexFrom/)
})

// FU-REVIEW5-FIX L1: blobStore.ts's header named the store's byte bound with `_BYTES` where the setting is `HOPS_BLOB_MAX_MB`, a name
// nothing reads, and parseHopsConfig warns about no unknown name, so an operator who set it from the comment kept the 1 GiB default
// without a word. The same check found reindexAccount.ts naming the chain and the proxy settings with a HOPS_ prefix (they are
// REDACTED_CHAIN_ID and REDACTED_PROXY), and reindexAccount.test.ts clearing the operator's overlay under a name without `_CONTRACT_`
// (the setting is HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY), so an overlay in the environment of whoever ran the suite reached the CLI under
// test. Every HOPS_ name the tree's texts give (comments, docs, the env template, the box's scripts, the tests' settings) is a setting the
// node's code reads (a string literal or `env.NAME` in code that is not a test, `$NAME` in a script), a switch a test reads itself
// (`process.env.NAME`, `$NAME` in a test script), or a constant of the code.
test('config: every HOPS_ name the texts give (comments, docs, the env template, scripts, tests) is a setting the code reads, a test switch or a code constant', () => {
  const root = join(__dirname, '..', '..', '..')
  const files: string[] = ['README.md']
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      // Never an .env file (secrets), nor what a build or an install leaves.
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  for (const dir of ['src', 'docs', 'packaging', 'scripts', 'tools']) walk(dir)
  const NAME = /\bHOPS_[A-Z0-9_]*[A-Z0-9]\b/g
  const isName = (text: string): boolean => /^HOPS_[A-Z0-9_]*[A-Z0-9]$/.test(text)
  const isTest = (path: string): boolean => /\.test\.(ts|cjs|mjs|js)$/.test(path) || path.split('/').includes('test')
  const read = new Set<string>()
  const named = new Map<string, Set<string>>()
  for (const path of files) {
    const bytes = readFileSync(join(root, path))
    if (bytes.includes(0)) continue
    const text = bytes.toString('utf8')
    if (!text.includes('HOPS_')) continue
    for (const match of text.matchAll(NAME)) named.set(match[0], (named.get(match[0]) ?? new Set()).add(path))
    if (/\.(ts|cjs|mjs|js)$/.test(path)) {
      // The code's own reads, from its syntax tree: comments and the words of a message are never a read.
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, /\.ts$/.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS)
      const inTest = isTest(path)
      const processEnv = (expression: ts.Expression): boolean => ts.isPropertyAccessExpression(expression) && expression.name.text === 'env'
        && ts.isIdentifier(expression.expression) && expression.expression.text === 'process'
      // What code deletes or sets (`delete env.NAME`, `env['NAME'] = ...`) is a setting, checked as any other, never a read.
      const writtenAt = (node: ts.Node): boolean => node.parent !== undefined
        && (ts.isDeleteExpression(node.parent) || (ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken))
      const visit = (node: ts.Node): void => {
        const written = writtenAt(node)
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isName(node.name.text)) read.add(node.name.text)
        if (inTest) {
          // A test's own switch: what it reads from `process.env` by name.
          if (!written && ts.isPropertyAccessExpression(node) && processEnv(node.expression) && isName(node.name.text)) read.add(node.name.text)
          if (!written && ts.isElementAccessExpression(node) && processEnv(node.expression) && ts.isStringLiteralLike(node.argumentExpression)
            && isName(node.argumentExpression.text)) read.add(node.argumentExpression.text)
        } else {
          const key = node.parent !== undefined && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node
          if (ts.isStringLiteralLike(node) && isName(node.text) && !(key && writtenAt(node.parent))) read.add(node.text)
          if (!written && ts.isPropertyAccessExpression(node) && isName(node.name.text)) read.add(node.name.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    } else if (/\.sh$/.test(path)) {
      for (const match of text.matchAll(/\$\{?(HOPS_[A-Z0-9_]*[A-Z0-9])\b/g)) read.add(match[1])
    }
  }
  assert.ok(read.has('HOPS_BLOB_MAX_MB') && read.has('HOPS_ROLES') && read.has('HOPS_AGG_BIN') && read.has('HOPS_BASE_PATH'), 'the reads are found at all')
  const unread = [...named].filter(([name]) => !read.has(name)).map(([name, where]) => `${name} (${[...where].sort().join(', ')})`).sort()
  assert.deepEqual(unread, [], 'names no code reads')
})

test('config: KI-9: HOPS_HEARTBEAT_RPCS names other RPCs the heartbeat is broadcast to as well (none by default); a bad entry, more than 8, one twice or REDACTED_RPC itself stops the node, never naming the value; main.ts passes them', () => {
  assert.deepEqual(parseHopsConfig(base).heartbeatRpcs, [])
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_HEARTBEAT_RPCS: '' }).heartbeatRpcs, [])
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_HEARTBEAT_RPCS: 'https://rpc-a.example.org, https://rpc-b.example.org:26657/' }).heartbeatRpcs, ['https://rpc-a.example.org', 'https://rpc-b.example.org:26657'])
  assert.deepEqual(parseHopsConfig({ ...base, HOPS_HEARTBEAT_RPCS: 'http://127.0.0.1:27657', HOPS_HEARTBEAT_RPCS_ALLOW_LOOPBACK_HTTP: 'true' }).heartbeatRpcs, ['http://127.0.0.1:27657'])
  const refused = (env: Record<string, string>, pattern: RegExp, value: string) => assert.throws(() => parseHopsConfig({ ...base, ...env }),
    (error: unknown) => error instanceof HopsConfigError && /HOPS_HEARTBEAT_RPCS/.test(error.message) && pattern.test(error.message) && !error.message.includes(value), JSON.stringify(env))
  refused({ HOPS_HEARTBEAT_RPCS: 'http://rpc-secret.example.org' }, /must be https/, 'rpc-secret')
  refused({ HOPS_HEARTBEAT_RPCS: 'http://127.0.0.1:27657' }, /must be https/, '27657')
  refused({ HOPS_HEARTBEAT_RPCS: 'https://user:secretpw@rpc.example.org' }, /credentials/, 'secretpw')
  refused({ HOPS_HEARTBEAT_RPCS: 'not a url secretword' }, /must be a URL/, 'secretword')
  refused({ HOPS_HEARTBEAT_RPCS: Array.from({ length: 9 }, (_value, index) => `https://rpc-${index}.example.org`).join(',') }, /at most 8/, 'rpc-8')
  refused({ HOPS_HEARTBEAT_RPCS: 'https://rpc-twice.example.org, https://rpc-twice.example.org/' }, /twice/, 'rpc-twice')
  refused({ HOPS_HEARTBEAT_RPCS: 'http://127.0.0.1:26657/', HOPS_HEARTBEAT_RPCS_ALLOW_LOOPBACK_HTTP: 'true' }, /REDACTED_RPC/, '26657')
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /heartbeatRpcs: config\.heartbeatRpcs/)
})

// Release C's registry takes http for a v3 .onion host. HOPS_ENDPOINT may be one (GET /node shows it); HOPS_PEERS may name one only with
// HOPS_TOR_SOCKS (the only way the node reaches it); every RPC setting refuses a .onion name (their clients would look it up by DNS).
test('config: an http .onion HOPS_ENDPOINT (a v3 address whose checksum holds), .onion HOPS_PEERS only with HOPS_TOR_SOCKS, no .onion RPC; refusals never name the value', () => {
  const onion = onionV3HostOf(new Uint8Array(32).fill(7))
  const typo = `${onion.slice(0, 10)}${onion[10] === 'a' ? 'b' : 'a'}${onion.slice(11)}`
  const refused = (env: Record<string, string>, pattern: RegExp) => assert.throws(() => parseHopsConfig({ ...base, ...env }),
    (error: unknown) => error instanceof HopsConfigError && pattern.test(error.message) && !error.message.includes(onion.slice(0, 20)) && !error.message.includes(typo.slice(0, 20)), JSON.stringify(env))
  assert.equal(parseHopsConfig({ ...base, HOPS_ENDPOINT: `http://${onion}/hops/v1` }).endpoint, `http://${onion}/hops/v1`)
  assert.equal(parseHopsConfig({ ...base, HOPS_ENDPOINT: `http://${onion}:8080/hops/v1/` }).endpoint, `http://${onion}:8080/hops/v1`)
  assert.equal(parseHopsConfig({ ...base, HOPS_ENDPOINT: `https://${onion}/hops/v1` }).endpoint, `https://${onion}/hops/v1`)
  assert.equal(parseHopsConfig({ ...base, HOPS_ENDPOINT: 'https://node.example/private-api/hops/v1' }).endpoint, 'https://node.example/private-api/hops/v1')
  refused({ HOPS_ENDPOINT: 'http://node.example/hops/v1' }, /HOPS_ENDPOINT must be https/)
  refused({ HOPS_ENDPOINT: `http://www.${onion}/hops/v1` }, /HOPS_ENDPOINT must be https, or http for a v3 \.onion address/)
  refused({ HOPS_ENDPOINT: `http://${typo}/hops/v1` }, /HOPS_ENDPOINT must name a v3 \.onion address whose checksum holds/)
  refused({ HOPS_ENDPOINT: 'http://expyuzz4wqqyqhjn.onion' }, /HOPS_ENDPOINT must be https, or http for a v3/)
  refused({ HOPS_ENDPOINT: 'https://expyuzz4wqqyqhjn.onion' }, /HOPS_ENDPOINT must name a v3/)
  refused({ HOPS_ENDPOINT: `ftp://${onion}` }, /HOPS_ENDPOINT must be https, or http for a v3/)
  // Peers: only with the SOCKS port; then http for exactly <56>.onion, https for any v3 name.
  assert.equal(parseHopsConfig(base).torSocks, undefined)
  refused({ HOPS_PEERS: `http://${onion}/hops/v1` }, /HOPS_PEERS names a \.onion address: set HOPS_TOR_SOCKS/)
  refused({ HOPS_PEERS: `https://${onion}/hops/v1` }, /HOPS_PEERS names a \.onion address: set HOPS_TOR_SOCKS/)
  const tor = { HOPS_TOR_SOCKS: '127.0.0.1:9050' }
  assert.deepEqual(parseHopsConfig({ ...base, ...tor }).torSocks, { host: '127.0.0.1', port: 9050 })
  assert.deepEqual(parseHopsConfig({ ...base, ...tor, HOPS_PEERS: `http://${onion}/hops/v1, https://www.${onion}, https://node.example/private-api` }).peers,
    [`http://${onion}/hops/v1`, `https://www.${onion}`, 'https://node.example/private-api'])
  refused({ ...tor, HOPS_PEERS: `http://${typo}/hops/v1` }, /HOPS_PEERS must name a v3/)
  refused({ ...tor, HOPS_PEERS: 'http://node.example' }, /HOPS_PEERS must be https/)
  for (const bad of ['9050', '127.0.0.1:0', 'socks5://127.0.0.1:9050', `${onion}:9050`]) refused({ HOPS_TOR_SOCKS: bad }, /HOPS_TOR_SOCKS must be host:port/)
  // The RPCs: never a .onion name, with or without the SOCKS port.
  const own = { HOPS_OWN_FUNDS_RPC: 'https://rpc.example.org' }
  for (const [name, env] of [
    ['REDACTED_RPC', { REDACTED_RPC: `https://${onion}` }],
    ['HOPS_OWN_FUNDS_RPC', { HOPS_OWN_FUNDS_RPC: `http://${onion}` }],
    ['HOPS_OWN_FUNDS_ARCHIVE_RPCS', { ...own, HOPS_OWN_FUNDS_ARCHIVE_RPCS: `https://${onion}`, HOPS_OWN_FUNDS_ARCHIVE_OWN: 'true' }],
    ['HOPS_HEARTBEAT_RPCS', { HOPS_HEARTBEAT_RPCS: `https://${onion}` }],
  ] as Array<[string, Record<string, string>]>) {
    refused({ ...tor, ...env }, new RegExp(`${name} cannot be a \\.onion address`))
    refused(env, new RegExp(`${name} cannot be a \\.onion address`))
  }
  // main.ts gives gossip the onion fetch over the SOCKS port, and says once at start what a release B registry makes of an http .onion endpoint.
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /config\.torSocks \? \{ onionFetch: createOnionFetch\(\{ socks: config\.torSocks \}\) \}/)
  assert.match(main, /servedEndpointNote\(config\.endpoint, chain\.admitsOwnReturns \?/)
})
