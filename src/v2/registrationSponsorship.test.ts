import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { toBech32 } from '@cosmjs/encoding'
import { BroadcastTxError } from '@cosmjs/stargate'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { validateV2RelayMessage, V2RelayPolicy } from './relayPolicy'
import {
  assertV2RelayExpiry, createCosmjsV2Relayer, V2RegistrationLimitError, V2RegistrationsPausedError, V2RelayNotAcceptedError,
  V2RelayOutcomeUnknownError, V2RelayPreflightError,
} from './relayer'
import {
  createRegistrationSponsorJournal, parseV2RegistrationStatus, V2RegistrationSponsorship, V2RegistrationSponsorUnavailableError,
} from './registrationSponsorship'
import { signingChain, TEST_CHAIN_ID } from './testing/signingChain'

const registration = (value = 1) => ({ register_control: {
  commitment: value.toString(16).padStart(64, '0'),
  encrypted_note: Buffer.from('public encrypted recovery note').toString('base64'),
  proof: '1'.repeat(512),
} })
const sponsorConfig = (journalPath: string): V2RegistrationSponsorship => ({
  maxFee: { denom: 'rune', amount: '1' }, dailyBudget: '1000', maxRegistrationsPerDay: 2, journalPath,
})
const policy = (): V2RelayPolicy => ({
  addressPrefix: 'thor', minFees: new Map(), sponsoredActions: new Set(['register_control']),
  registrationMaxFee: { denom: 'rune', amount: '1' },
  maxCiphertextBytes: 4096, maxMessageBytes: 65536, maxCalls: 16,
})
/** The chain's `registration_status {}` (D2): open, at the given fee. */
const statusAnswer = (overrides: Record<string, unknown> = {}) => ({
  open: true, paused: false, registration_fee: { denom: 'rune', amount: '1' },
  max_registrations_per_block: 16, registrations_in_block: 0, height: 100, ...overrides,
})
const signed = TxRaw.fromPartial({ bodyBytes: new Uint8Array([1]), authInfoBytes: new Uint8Array([2]), signatures: [new Uint8Array([3])] })
const signedBytes = TxRaw.encode(signed).finish()
const hash = createHash('sha256').update(signedBytes).digest('hex').toUpperCase()
const executorConfig = {
  rpc: 'https://rpc.example', proxyContract: toBech32('thor', new Uint8Array(32).fill(1)),
  chainId: 'thorchain-1', prefix: 'thor', gasPrice: '0rune',
  // Public deterministic fixture; every network/signing method is mocked.
  privateKey: '0'.repeat(63) + '1',
}

test('only strict explicitly sponsored registration schema bypasses expiry', () => {
  const message = registration()
  assert.deepEqual(validateV2RelayMessage(message, policy()).nullifiers, [`registration:${message.register_control.commitment}`])
  assert.doesNotThrow(() => assertV2RelayExpiry(message, 100, 5))
  for (const invalid of [
    { register_control: { ...message.register_control, funds: [{ denom: 'rune', amount: '10' }] } },
    { register_control: { ...message.register_control, fee: '0' } },
    { register_control: { ...message.register_control, expiry_height: 200 } },
    { register_control: { ...message.register_control, proof: 'invalid' } },
    { register_control: { ...message.register_control, commitment: 'invalid' } },
    { register_control: { ...message.register_control, encrypted_note: '' } },
    { register_control: message.register_control, call_subwallet: {} },
  ]) {
    assert.throws(() => validateV2RelayMessage(invalid, policy()))
    assert.throws(() => assertV2RelayExpiry(invalid, 100, 5))
  }
  assert.throws(() => validateV2RelayMessage(message, { ...policy(), registrationMaxFee: undefined }))
  assert.throws(() => validateV2RelayMessage(message, { ...policy(), sponsoredActions: new Set() }))
  assert.throws(() => assertV2RelayExpiry({ call_subwallet: {} }, 100, 5), /expires/)
})

test('durable sponsor journal enforces cap, budget and duplicate identity across restart', context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-journal-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = sponsorConfig(join(dir, 'state.json'))
  let now = 86_400_000
  const journal = createRegistrationSponsorJournal(config, 'deployment', () => now)
  journal.reserve(registration().register_control.commitment, hash, 400n)
  assert.throws(() => journal.reserve(registration().register_control.commitment, hash, 400n), V2RegistrationSponsorUnavailableError)
  const restarted = createRegistrationSponsorJournal(config, 'deployment', () => now)
  assert.equal(restarted.previous(registration().register_control.commitment)?.hash, hash)
  assert.throws(() => restarted.assertAllowance(601n), V2RegistrationSponsorUnavailableError)
  restarted.failed(registration().register_control.commitment, hash)
  assert.equal(restarted.previous(registration().register_control.commitment), undefined)
  restarted.reserve(registration(2).register_control.commitment, hash, 400n)
  assert.throws(() => restarted.assertAllowance(1n), V2RegistrationSponsorUnavailableError)
  now += 86_400_000
  assert.doesNotThrow(() => restarted.assertAllowance(400n))
  assert.equal(restarted.previous(registration(2).register_control.commitment)?.hash, hash)
  assert.throws(() => createRegistrationSponsorJournal(config, 'another deployment'), /journal/)
  // The budget covers at least one registration at the cap; the cap is a valid coin.
  assert.throws(() => createRegistrationSponsorJournal({ ...config, maxFee: { denom: 'rune', amount: '1001' } }, 'deployment'), /policy/)
  assert.throws(() => createRegistrationSponsorJournal({ ...config, maxFee: { denom: 'rune', amount: '0' } }, 'deployment'), /registration fee/)
  writeFileSync(config.journalPath, '{broken')
  assert.throws(() => createRegistrationSponsorJournal(config, 'deployment'))
})

test('empty sponsor safely retries after a top-up, attaches only exact fee and never resubmits a registration', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-relay-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = sponsorConfig(join(dir, 'state.json'))
  let balance = '0', broadcasts = 0, simulations = 0, signs = 0
  let receipt: unknown
  let observed: unknown
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart() { return statusAnswer() },
    async getBalance() { return { denom: 'rune', amount: balance } },
    async simulate(_address: string, messages: unknown[]) { simulations++; observed = messages; return 100 },
    async sign() { signs++; return signed },
    async broadcastTx() {
      broadcasts++
      assert.equal(JSON.parse(readFileSync(config.journalPath, 'utf8')).entries[0].hash, hash)
      return { transactionHash: hash, height: 101, code: 0 }
    },
    async getTx() { return receipt },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  await assert.rejects(executor.relay(registration()), V2RegistrationSponsorUnavailableError)
  assert.equal(simulations, 0)
  assert.equal(signs, 0)
  assert.equal(broadcasts, 0)
  balance = '1'
  assert.equal((await executor.relay(registration())).transactionHash, hash)
  const funds = (observed as Array<{ value: { funds: unknown } }>)[0].value.funds
  assert.deepEqual(funds, [{ denom: 'rune', amount: '1' }])
  assert.equal(broadcasts, 1)
  const rerandomized = registration()
  rerandomized.register_control.proof = '2'.repeat(512)
  await assert.rejects(executor.relay(rerandomized), V2RelayOutcomeUnknownError)
  assert.equal(simulations, 1)
  assert.equal(signs, 1)
  receipt = { hash, tx: signedBytes, height: 101, code: 0 }
  const restarted = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  assert.equal((await restarted.relay(rerandomized)).transactionHash, hash)
  assert.equal(broadcasts, 1)
  assert.equal(signs, 1)
  const disabled = await createCosmjsV2Relayer(executorConfig)
  await assert.rejects(disabled.relay(registration(2)), V2RegistrationSponsorUnavailableError)
})

test('registration checks combined network and attached funds after simulation and rejects bad proofs without sponsorship spending', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-combined-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = sponsorConfig(join(dir, 'state.json'))
  let balance = '130', badProof = false, broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart() { return statusAnswer() },
    async getBalance() { return { denom: 'rune', amount: balance } },
    async simulate() { if (badProof) throw new Error('Invalid proof'); return 100 },
    async sign() { return signed },
    async broadcastTx() { broadcasts++; return { transactionHash: hash, height: 101, code: 0 } },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, gasPrice: '1rune', registrationSponsorship: config })
  await assert.rejects(executor.relay(registration()), V2RegistrationSponsorUnavailableError)
  assert.equal(broadcasts, 0)
  assert.equal(JSON.parse(readFileSync(config.journalPath, 'utf8')).entries.length, 0)
  balance = '131'
  badProof = true
  await assert.rejects(executor.relay(registration()), V2RelayPreflightError)
  assert.equal(broadcasts, 0)
  assert.equal(JSON.parse(readFileSync(config.journalPath, 'utf8')).entries.length, 0)
  badProof = false
  await executor.relay(registration())
  assert.equal(broadcasts, 1)
  assert.equal(JSON.parse(readFileSync(config.journalPath, 'utf8')).entries[0].cost, '131')
})

test('an explicit registration retry independently proves an old failure and retains both budget entries', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-failed-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = sponsorConfig(join(dir, 'state.json'))
  const signedAgain = TxRaw.fromPartial({ bodyBytes: new Uint8Array([4]), authInfoBytes: new Uint8Array([2]), signatures: [new Uint8Array([3])] })
  const againBytes = TxRaw.encode(signedAgain).finish()
  const againHash = createHash('sha256').update(againBytes).digest('hex').toUpperCase()
  let receipt: unknown, signs = 0, broadcasts = 0
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart() { return statusAnswer() },
    async getBalance() { return { denom: 'rune', amount: '10' } },
    async simulate() { return 100 },
    async sign() { signs++; return signs === 1 ? signed : signedAgain },
    async broadcastTx() {
      broadcasts++
      if (broadcasts === 1) throw new Error('lost response')
      return { transactionHash: againHash, height: 102, code: 0 }
    },
    async getTx() { return receipt },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  await assert.rejects(executor.relay(registration()), V2RelayOutcomeUnknownError)
  await assert.rejects(executor.relay(registration()), V2RelayOutcomeUnknownError)
  assert.equal(signs, 1)
  assert.equal(broadcasts, 1)
  receipt = { hash, tx: signedBytes, height: 101, code: 5 }
  assert.equal((await executor.relay(registration())).transactionHash, againHash)
  const entries = JSON.parse(readFileSync(config.journalPath, 'utf8')).entries
  assert.equal(entries.length, 2)
  assert.equal(entries[0].failed, true)
  assert.equal(entries[1].failed, undefined)
  assert.equal(entries[0].cost, '1')
  assert.equal(entries[1].cost, '1')
  assert.equal(signs, 2)
  assert.equal(broadcasts, 2)
  await assert.rejects(executor.relay(registration(2)), V2RegistrationSponsorUnavailableError)
  assert.equal(broadcasts, 2, 'failed attempt still consumed the daily count')
})

test('a refused registration broadcast frees its sponsor entry and a sequence re-sign journals the new hash', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-refused-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = { ...sponsorConfig(join(dir, 'state.json')), maxRegistrationsPerDay: 10 }
  const signedAgain = TxRaw.fromPartial({ bodyBytes: new Uint8Array([4]), authInfoBytes: new Uint8Array([2]), signatures: [new Uint8Array([3])] })
  const againBytes = TxRaw.encode(signedAgain).finish()
  const againHash = createHash('sha256').update(againBytes).digest('hex').toUpperCase()
  let refusal: Error | undefined = new BroadcastTxError(32, 'sdk', 'account sequence mismatch, expected 3, got 2: incorrect account sequence')
  const journaledAtBroadcast: unknown[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart() { return statusAnswer() },
    async getBalance() { return { denom: 'rune', amount: '10' } },
    async simulate() { return 100 },
    async getSequence() { return { accountNumber: 5, sequence: 2 } },
    async getChainId() { return 'thorchain-1' },
    async sign(_sender: string, _messages: unknown[], _fee: unknown, _memo: string, explicit?: unknown) {
      // Both signatures carry explicit signer data; the re-sign has the sequence the node expects.
      return (explicit as { sequence?: number } | undefined)?.sequence === 2 ? signed : signedAgain
    },
    async broadcastTx(bytes: Uint8Array) {
      journaledAtBroadcast.push(JSON.parse(readFileSync(config.journalPath, 'utf8')).entries.map((entry: { hash: string; failed?: true }) => [entry.hash, !!entry.failed]))
      const current = createHash('sha256').update(bytes).digest('hex').toUpperCase()
      if (current === hash && refusal) throw refusal
      return { transactionHash: current, height: 101, code: 0 }
    },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  assert.equal((await executor.relay(registration())).transactionHash, againHash)
  assert.deepEqual(journaledAtBroadcast, [[[hash, false]], [[hash, true], [againHash, false]]],
    'each broadcast is journaled first; the refused one no longer blocks the commitment')

  refusal = new Error('{"code":-32603,"message":"Internal error","data":"mempool is full: number of txs 5000"}')
  await assert.rejects(executor.relay(registration(2)), V2RelayNotAcceptedError)
  const journal = createRegistrationSponsorJournal(config, `${executorConfig.chainId}:${executorConfig.proxyContract}:${executor.address}`)
  assert.equal(journal.previous(registration(2).register_control.commitment), undefined, 'a refused registration may be retried')
  refusal = undefined
  assert.equal((await executor.relay(registration(2))).transactionHash, hash)
})

test('the journal warns once per UTC day when half of either daily limit is used, without identifiers', context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-warning-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const warnings: string[] = []
  context.mock.method(console, 'warn', (line: string) => { warnings.push(line) })
  let now = Date.UTC(2026, 8, 26, 12)
  const config = { ...sponsorConfig(join(dir, 'state.json')), dailyBudget: '500', maxRegistrationsPerDay: 4 }
  const journal = createRegistrationSponsorJournal(config, 'deployment', () => now)
  const commitment = (value: number) => registration(value).register_control.commitment
  journal.reserve(commitment(1), hash, 1n)
  assert.deepEqual(warnings, [])
  journal.reserve(commitment(2), hash, 1n)
  assert.deepEqual(warnings, ["Registration sponsorship: half of today's budget used (2/4 registrations, 2/500 rune base units)"])
  journal.failed(commitment(2), hash)
  journal.reserve(commitment(3), hash, 1n)
  assert.equal(warnings.length, 1, 'once per day')
  // A restart past the half mark does not repeat it.
  const restarted = createRegistrationSponsorJournal(config, 'deployment', () => now)
  restarted.reserve(commitment(4), hash, 1n)
  assert.equal(warnings.length, 1)
  now += 86_400_000
  restarted.reserve(commitment(5), hash, 1n)
  assert.equal(warnings.length, 1)
  restarted.reserve(commitment(6), hash, 1n)
  assert.equal(warnings.length, 2, 'again on the next UTC day')
  // The amount alone can cross half first.
  now += 86_400_000
  restarted.reserve(commitment(7), hash, 250n)
  assert.equal(warnings.length, 3)
  assert.match(warnings[2], /^Registration sponsorship: half of today's budget used \(1\/4 registrations, 250\/500 rune base units\)$/)
  for (const line of warnings) {
    assert(!line.includes(hash) && !/[0-9a-f]{64}/i.test(line) && !line.includes(config.journalPath))
  }
})

test('the journal drops entries older than seven UTC days and keeps recent ones for duplicate checks', context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-prune-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = { ...sponsorConfig(join(dir, 'state.json')), maxRegistrationsPerDay: 10 }
  const day = 86_400_000
  let now = Date.UTC(2026, 8, 1, 12)
  const commitment = (value: number) => registration(value).register_control.commitment
  const journal = createRegistrationSponsorJournal(config, 'deployment', () => now)
  journal.reserve(commitment(1), hash, 1n)
  now += day
  journal.reserve(commitment(2), hash, 1n)
  const onDisk = () => JSON.parse(readFileSync(config.journalPath, 'utf8')).entries as Array<{ at: number }>
  assert.equal(onDisk().length, 2)
  // Seven whole days after the first entry it is still kept.
  now = Date.UTC(2026, 8, 8, 0, 0, 1)
  journal.reserve(commitment(3), hash, 1n)
  assert.equal(onDisk().length, 3)
  assert.equal(journal.previous(commitment(1))?.hash, hash)
  // On the eighth day it is gone; recent entries stay.
  now = Date.UTC(2026, 8, 9, 0, 0, 1)
  journal.reserve(commitment(4), hash, 1n)
  assert.deepEqual(onDisk().map(entry => entry.at), [Date.UTC(2026, 8, 2, 12), Date.UTC(2026, 8, 8, 0, 0, 1), now])
  assert.equal(journal.previous(commitment(1)), undefined)
  assert.equal(journal.previous(commitment(2))?.hash, hash)

  // A journal loaded near the old lifetime ceiling is pruned at start, so
  // sponsorship does not stop for good once 100,000 entries accumulated.
  const old = { key: 'a'.repeat(64), hash, at: Date.UTC(2026, 0, 1), cost: '1' }
  writeFileSync(config.journalPath, JSON.stringify({
    version: 1, domain: createHash('sha256').update('deployment').digest('hex'),
    entries: [...new Array(100_000 - 1).fill(old), { key: 'b'.repeat(64), hash, at: now, cost: '1' }],
  }), { mode: 0o600 })
  const loaded = createRegistrationSponsorJournal(config, 'deployment', () => now)
  assert.doesNotThrow(() => loaded.assertAllowance(1n))
  loaded.reserve(commitment(5), hash, 1n)
  assert.equal(onDisk().length, 2)
})

// --- journal write failures (audit: relayer-node/src/v2/registrationSponsorship.ts:persist) ---------

test('a failed journal write leaves no temporary file and no entry: later writes and the same commitment work', context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-write-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const fs = require('node:fs') as typeof import('node:fs')
  const config = { ...sponsorConfig(join(dir, 'registration.json')), maxRegistrationsPerDay: 2 }
  const temporary = `${config.journalPath}.${process.pid}.tmp`
  const warnings: string[] = []
  context.mock.method(console, 'warn', (line: string) => { warnings.push(line) })
  // Stale temporary files of earlier processes (one with this very pid) are removed at start.
  writeFileSync(`${config.journalPath}.4242.tmp`, 'stale')
  writeFileSync(temporary, 'stale')
  const journal = createRegistrationSponsorJournal(config, 'deployment')
  assert.deepEqual(fs.readdirSync(dir), ['registration.json'])
  const onDisk = () => JSON.parse(readFileSync(config.journalPath, 'utf8')).entries as Array<{ hash: string; failed?: true }>
  const commitment = (value: number) => registration(value).register_control.commitment
  const failNext = (name: 'writeFileSync' | 'fsyncSync', times = 1) => {
    const original = fs[name] as (...args: unknown[]) => unknown
    let left = times
    context.mock.method(fs, name, (...args: unknown[]) => {
      if (left-- > 0) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return original(...args)
    })
  }
  // The write never reached the journal and nothing was broadcast: refused, no entry, no file left.
  failNext('writeFileSync')
  assert.throws(() => journal.reserve(commitment(1), hash, 1n), V2RegistrationSponsorUnavailableError)
  assert.equal(fs.existsSync(temporary), false, 'the temporary file is removed')
  assert.equal(journal.previous(commitment(1)), undefined, 'no phantom attempt')
  assert.deepEqual(onDisk(), [])
  assert.equal(warnings.length, 1)
  assert(!warnings[0].includes(hash) && !warnings[0].includes(dir))
  // The next write is not blocked (no EEXIST) and the same commitment can be sponsored.
  journal.reserve(commitment(1), hash, 1n)
  assert.deepEqual(onDisk().map(entry => entry.hash), [hash])
  // A failed file fsync is cleaned up the same way, and the phantom did not use today's count.
  failNext('fsyncSync')
  assert.throws(() => journal.reserve(commitment(2), hash, 1n), V2RegistrationSponsorUnavailableError)
  assert.equal(fs.existsSync(temporary), false)
  journal.reserve(commitment(2), hash, 1n)
  assert.throws(() => journal.assertAllowance(1n), V2RegistrationSponsorUnavailableError, 'two real attempts, the cap')
})

test('a failed directory sync after the rename counts the attempt as failed; failed() never throws', context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-dirsync-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const fs = require('node:fs') as typeof import('node:fs')
  context.mock.method(console, 'warn', () => undefined)
  const config = { ...sponsorConfig(join(dir, 'registration.json')), maxRegistrationsPerDay: 10 }
  const journal = createRegistrationSponsorJournal(config, 'deployment')
  const onDisk = () => JSON.parse(readFileSync(config.journalPath, 'utf8')).entries as Array<{ hash: string; failed?: true }>
  const commitment = (value: number) => registration(value).register_control.commitment
  // fsync calls of one write: the temporary file, then the directory (after the rename).
  const original = fs.fsyncSync
  let call = 0
  context.mock.method(fs, 'fsyncSync', (descriptor: number) => {
    if (++call === 2) throw Object.assign(new Error('input/output error'), { code: 'EIO' })
    return original(descriptor)
  })
  assert.throws(() => journal.reserve(commitment(1), hash, 1n), V2RegistrationSponsorUnavailableError)
  // Nothing was broadcast: never a live attempt for the commitment, but it counts today.
  assert.equal(journal.previous(commitment(1)), undefined)
  assert.deepEqual(onDisk(), [{ ...onDisk()[0], hash, failed: true }])
  // failed() whose write fails keeps the failure in memory and returns; the next write records it.
  journal.reserve(commitment(2), hash, 1n)
  const write = fs.writeFileSync
  let refuse = true
  context.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (refuse) { refuse = false; throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }) }
    return write(...args)
  })
  assert.doesNotThrow(() => journal.failed(commitment(2), hash))
  assert.equal(journal.previous(commitment(2)), undefined)
  assert.equal(onDisk()[1].failed, undefined)
  journal.reserve(commitment(3), hash, 1n)
  assert.deepEqual(onDisk().map(entry => !!entry.failed), [true, true, false])
})

test('a registration whose journal write fails is a retryable sponsor outage, never a wedged unknown outcome', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-wedge-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const fs = require('node:fs') as typeof import('node:fs')
  context.mock.method(console, 'warn', () => undefined)
  const config = { ...sponsorConfig(join(dir, 'registration.json')), maxRegistrationsPerDay: 10 }
  const signedAgain = TxRaw.fromPartial({ bodyBytes: new Uint8Array([4]), authInfoBytes: new Uint8Array([2]), signatures: [new Uint8Array([3])] })
  const againBytes = TxRaw.encode(signedAgain).finish()
  const againHash = createHash('sha256').update(againBytes).digest('hex').toUpperCase()
  let receipt: unknown, signs = 0, broadcasts = 0, lose = false
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart() { return statusAnswer() },
    async getBalance() { return { denom: 'rune', amount: '10' } },
    async simulate() { return 100 },
    async sign() { signs++; return signs % 2 === 1 ? signed : signedAgain },
    async broadcastTx(bytes: Uint8Array) {
      broadcasts++
      if (lose) { lose = false; throw new Error('lost response') }
      return { transactionHash: createHash('sha256').update(bytes).digest('hex').toUpperCase(), height: 101, code: 0 }
    },
    async getTx() { return receipt },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  const write = fs.writeFileSync
  let failures = 1
  context.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    if (failures > 0) { failures--; throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }) }
    return write(...args)
  })
  // The reservation could not be written: nothing broadcast, a retryable 503 for the router.
  await assert.rejects(executor.relay(registration(1)), V2RegistrationSponsorUnavailableError)
  assert.equal(broadcasts, 0)
  assert.equal(fs.existsSync(`${config.journalPath}.${process.pid}.tmp`), false)
  // The same commitment is then sponsored normally: no phantom hash to reconcile forever.
  assert.equal((await executor.relay(registration(1))).transactionHash, againHash)
  assert.equal(broadcasts, 1)
  // An attempt whose outcome was lost and later proves failed on chain: the failed() write fails,
  // yet the retry goes on to a fresh signature instead of a hashless unknown outcome.
  lose = true
  await assert.rejects(executor.relay(registration(2)), V2RelayOutcomeUnknownError)
  receipt = { hash, tx: signedBytes, height: 101, code: 5 }
  failures = 1
  assert.equal((await executor.relay(registration(2))).transactionHash, againHash)
})

test('each registration pays exactly the chain\'s fee of that moment, within the cap; nothing is frozen at start (D2)', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-live-fee-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  // The launch fee is 0.01 RUNE; the operator's cap is exactly that, 100 of them a day.
  const config: V2RegistrationSponsorship = { maxFee: { denom: 'rune', amount: '1000000' }, dailyBudget: '100000000',
    maxRegistrationsPerDay: 100, journalPath: join(dir, 'state.json') }
  let fee = '1000000', simulations = 0, signs = 0
  const attached: unknown[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart(_contract: string, query: unknown) {
      assert.deepEqual(query, { registration_status: {} })
      return statusAnswer({ registration_fee: { denom: 'rune', amount: fee } })
    },
    async getBalance() { return { denom: 'rune', amount: '1000000000' } },
    async simulate(_address: string, messages: Array<{ value: { funds: unknown } }>) { simulations++; attached.push(messages[0].value.funds); return 100 },
    async sign() { signs++; return signed },
    async broadcastTx() { return { transactionHash: hash, height: 101, code: 0 } },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  await executor.relay(registration(1))
  // A lowering applied after its notice: the next registration pays less.
  fee = '500000'
  await executor.relay(registration(2))
  assert.deepEqual(attached, [[{ denom: 'rune', amount: '1000000' }], [{ denom: 'rune', amount: '500000' }]])
  // The DAO raises the fee at once, above the operator's cap: nothing is simulated or signed until the cap is raised.
  fee = '2000000'
  await assert.rejects(executor.relay(registration(3)), V2RegistrationSponsorUnavailableError)
  assert.deepEqual([simulations, signs], [2, 2])
  const entries = JSON.parse(readFileSync(config.journalPath, 'utf8')).entries
  assert.deepEqual(entries.map((entry: { cost: string }) => entry.cost), ['1000000', '500000'])
  // Raised up to the cap: paid exactly. A restart keeps the earlier, cheaper entries valid.
  fee = '1000000'
  const restarted = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  await restarted.relay(registration(3))
  assert.deepEqual(attached[2], [{ denom: 'rune', amount: '1000000' }])
  // Another denomination is never paid, whatever its amount.
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart() { return statusAnswer({ registration_fee: { denom: 'tcy', amount: '1' } }) },
    async getBalance() { return { denom: 'rune', amount: '1000000000' } },
    async simulate() { assert.fail('a fee in another denomination is never simulated') },
  } as unknown as SigningCosmWasmClient))
  const tcy = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  await assert.rejects(tcy.relay(registration(4)), V2RegistrationSponsorUnavailableError)
})

test('registration_status: paused is answered as such, a full block is waited out, one that stays full is a busy answer', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-brakes-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = { ...sponsorConfig(join(dir, 'state.json')), maxRegistrationsPerDay: 20 }
  const full = statusAnswer({ open: false, registrations_in_block: 16 })
  const paused = statusAnswer({ open: false, paused: true })
  let answers: unknown[] = [], height = 100, signs = 0, reads = 0
  let simulation: Array<Error | number> = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return height++ },
    async queryContractSmart() { reads++; return answers.length > 1 ? answers.shift() : answers[0] },
    async getBalance() { return { denom: 'rune', amount: '10' } },
    async simulate() {
      const next = simulation.length ? simulation.shift()! : 100
      if (next instanceof Error) throw next
      return next
    },
    async sign() { signs++; return signed },
    async broadcastTx() { return { transactionHash: hash, height: 101, code: 0 } },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config, blockPollMs: 1 })
  // Node mimir pause_registrations: refused, nothing signed.
  answers = [paused]
  await assert.rejects(executor.relay(registration(1)), V2RegistrationsPausedError)
  assert.equal(signs, 0)
  // This block is full: the next one takes it.
  answers = [full, statusAnswer()]
  reads = 0
  assert.equal((await executor.relay(registration(1))).transactionHash, hash)
  assert.deepEqual([reads, signs], [2, 1])
  // Full for three reads in a row: a retryable answer, nothing signed.
  answers = [full]
  reads = 0
  await assert.rejects(executor.relay(registration(2)), (error: unknown) => error instanceof V2RegistrationLimitError && error.retryAfterSeconds === 6)
  assert.deepEqual([reads, signs], [3, 1])
  // The block filled between the read and the simulation: waited out and simulated again.
  answers = [statusAnswer()]
  simulation = [new Error('rpc error: failed to execute message; message index: 0: the registration limit of this block is reached; retry in the next block: execute wasm contract failed')]
  assert.equal((await executor.relay(registration(3))).transactionHash, hash)
  assert.equal(signs, 2)
  // Paused between the read and the simulation: answered as paused.
  simulation = [new Error('rpc error: failed to execute message; message index: 0: new private accounts are paused by the nodes; retry later: execute wasm contract failed')]
  await assert.rejects(executor.relay(registration(4)), V2RegistrationsPausedError)
  assert.equal(signs, 2)
})

test('a build without registration_status pays the fee its config names; an unreadable status is a sponsor outage', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-sponsor-older-'))
  context.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = sponsorConfig(join(dir, 'state.json'))
  let broken = false
  const attached: unknown[] = []
  context.mock.method(SigningCosmWasmClient, 'connectWithSigner', async () => ({ ...signingChain(),
    async getHeight() { return 100 },
    async queryContractSmart(_contract: string, query: Record<string, unknown>) {
      if (broken) throw new Error('Query failed with (18): contract not found')
      if ('registration_status' in query) {
        throw new Error('Query failed with (6): Error parsing into type redacted_proxy_v2::msg::QueryMsg: unknown variant `registration_status`')
      }
      assert.deepEqual(query, { config: {} })
      return { registration_fee: { denom: 'rune', amount: '1' } }
    },
    async getBalance() { return { denom: 'rune', amount: '10' } },
    async simulate(_address: string, messages: Array<{ value: { funds: unknown } }>) { attached.push(messages[0].value.funds); return 100 },
    async sign() { return signed },
    async broadcastTx() { return { transactionHash: hash, height: 101, code: 0 } },
  } as unknown as SigningCosmWasmClient))
  const executor = await createCosmjsV2Relayer({ ...executorConfig, registrationSponsorship: config })
  await executor.relay(registration(1))
  assert.deepEqual(attached, [[{ denom: 'rune', amount: '1' }]])
  broken = true
  await assert.rejects(executor.relay(registration(2)), V2RegistrationSponsorUnavailableError)
  assert.equal(attached.length, 1)
})

test('registration_status is read exactly as the contract answers it', () => {
  assert.deepEqual(parseV2RegistrationStatus(statusAnswer()), {
    open: true, paused: false, fee: { denom: 'rune', amount: '1' }, maxPerBlock: 16, inBlock: 0, height: 100,
  })
  assert.equal(parseV2RegistrationStatus(statusAnswer({ open: false, registrations_in_block: 16 })).open, false)
  for (const invalid of [null, [], {}, { ...statusAnswer(), extra: 1 }, statusAnswer({ open: 'true' }),
    // open must be the contract's own rule: not paused and below the limit.
    statusAnswer({ open: true, paused: true }), statusAnswer({ open: true, registrations_in_block: 16 }),
    statusAnswer({ open: false }), statusAnswer({ registration_fee: { denom: 'rune', amount: '0' } }),
    statusAnswer({ height: -1 }), statusAnswer({ max_registrations_per_block: 1.5 })]) {
    assert.throws(() => parseV2RegistrationStatus(invalid), /Invalid/, JSON.stringify(invalid))
  }
})
