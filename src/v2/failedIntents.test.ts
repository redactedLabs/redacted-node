import assert = require('node:assert/strict')
import test = require('node:test')
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createFailedIntents, failedIntentOf } from './failedIntents'

const field = (value: number) => value.toString(16).padStart(64, '0')
const withdrawal = (proof = '1') => ({ withdraw: {
  root: field(1), nullifier: field(2), output_commitment: field(3), encrypted_output: 'AAAA', denom: 'rune', spend_amount: '1000',
  relayer_fee: '0', recipient: 'thor1x', expiry_height: 123, proof: proof.repeat(512),
} })

test('an intent is the signer plus the message without its proofs; registration has none', () => {
  const base = { chainId: 'thorchain-1', proxyContract: 'thor1proxy', signer: 'thor1signer' }
  const one = failedIntentOf({ ...base, message: withdrawal('1') })!
  assert.deepEqual(failedIntentOf({ ...base, message: withdrawal('2') }), one, 'another proof encoding is the same intent')
  assert.equal(one.expiry, 123)
  assert.notEqual(failedIntentOf({ ...base, signer: 'thor1other', message: withdrawal() })!.key, one.key)
  assert.notEqual(failedIntentOf({ ...base, proxyContract: 'thor1another', message: withdrawal() })!.key, one.key)
  const shield = (control: string, deposit: string) => ({ shield_from_subwallet: {
    subwallet: 'thor1sub', expiry_height: 50, control_proof: control.repeat(512), reserve_deposit_proof: deposit.repeat(512) } })
  assert.deepEqual(failedIntentOf({ ...base, message: shield('1', '1') }), failedIntentOf({ ...base, message: shield('2', '3') }))
  assert.equal(failedIntentOf({ ...base, message: { register_control: { commitment: field(1), encrypted_note: 'AAAA', proof: '1'.repeat(512) } } }), undefined)
})

test('D12: a failed shield is the same intent with its own-funds attestation, without it or with another (no proof binds it)', () => {
  const base = { chainId: 'thorchain-1', proxyContract: 'thor1proxy', signer: 'thor1signer' }
  const shield = (extra: Record<string, unknown> = {}) => ({ shield_from_subwallet: {
    subwallet: 'thor1sub', amount: { denom: 'rune', amount: '5' }, reserve_commitment: field(4), expiry_height: 50,
    control_proof: '1'.repeat(512), reserve_deposit_proof: '1'.repeat(512), ...extra,
  } })
  const plain = failedIntentOf({ ...base, message: shield() })!
  for (const ownFunds of [{ node: 'thor1node', expiry_height: 60, signature: 'AA=='.repeat(22) },
    { node: 'thor1other', expiry_height: 70, signature: 'BB=='.repeat(22) }]) {
    assert.deepEqual(failedIntentOf({ ...base, message: shield({ own_funds: ownFunds }) }), plain)
  }
  // What the proofs bind still tells intents apart.
  assert.notEqual(failedIntentOf({ ...base, message: shield({ reserve_commitment: field(5) }) })!.key, plain.key)
})

test('the failed-relay journal is private, validated, per deployment, and pruned by height', () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-failed-journal-'))
  try {
    const journalPath = join(dir, 'failed-intents.json')
    writeFileSync(`${journalPath}.4242.tmp`, 'stale')
    const intents = createFailedIntents({ journalPath, domain: 'thorchain-1:thor1proxy' })
    assert.throws(() => readFileSync(`${journalPath}.4242.tmp`), /ENOENT/, 'stale temporary files are removed')
    intents.add([{ key: 'a'.repeat(64), expiry: 100 }, { key: 'b'.repeat(64), expiry: 200 }])
    assert.equal(createFailedIntents({ journalPath, domain: 'thorchain-1:thor1proxy' }).size(), 2)
    assert.equal(createFailedIntents({ journalPath, domain: 'thorchain-1:thor1other' }).size(), 0, 'another deployment starts empty')
    assert.equal(intents.prune(150), 1)
    assert.equal(intents.has('a'.repeat(64)), false)
    assert.equal(createFailedIntents({ journalPath, domain: 'thorchain-1:thor1proxy' }).has('b'.repeat(64)), true)
    chmodSync(journalPath, 0o644)
    assert.throws(() => createFailedIntents({ journalPath, domain: 'thorchain-1:thor1proxy' }), /Unsafe failed-relay journal/)
    chmodSync(journalPath, 0o600)
    writeFileSync(journalPath, JSON.stringify({ version: 1, domain: 'x', entries: [{ key: 'nope', expiry: 1 }] }), { mode: 0o600 })
    assert.throws(() => createFailedIntents({ journalPath, domain: 'thorchain-1:thor1proxy' }), /Invalid failed-relay journal/)
    // Bounded: beyond the maximum the intents that expire first go first.
    const small = createFailedIntents({ domain: 'memory', maxEntries: 2 })
    small.add([{ key: 'c'.repeat(64), expiry: 10 }, { key: 'd'.repeat(64), expiry: 30 }, { key: 'e'.repeat(64), expiry: 20 }])
    assert.deepEqual(['c', 'd', 'e'].map(letter => small.has(letter.repeat(64))), [false, true, true])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
