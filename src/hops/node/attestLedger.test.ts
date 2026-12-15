import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDepositAttestationLedger, MAX_LEDGER_ENTRIES } from './attestLedger'
import { address } from '../testing/harness'

// D14: the ledger of outstanding deposit attestations: summed per depositor and denomination, dropped when expired or when the inner is
// seen on chain, kept across a restart, bounded, and started empty from a file that is not its own.

const depositor = address(5)
const other = address(6)
const inner = (seed: number) => new Uint8Array(32).fill(seed)
const neverSeen = async () => false

test('outstanding: per depositor and denomination, dropped at expiry and once the inner is seen', async () => {
  const ledger = createDepositAttestationLedger()
  ledger.record({ depositor, denom: 'rune', amount: 100n, inner: inner(1), expiryHeight: 130 })
  ledger.record({ depositor, denom: 'rune', amount: 50n, inner: inner(2), expiryHeight: 140 })
  ledger.record({ depositor, denom: 'btc-btc', amount: 7n, inner: inner(3), expiryHeight: 140 })
  ledger.record({ depositor: other, denom: 'rune', amount: 9n, inner: inner(4), expiryHeight: 140 })
  assert.equal(await ledger.outstanding(depositor, 'rune', 100, neverSeen), 150n)
  assert.equal(await ledger.outstanding(depositor, 'btc-btc', 100, neverSeen), 7n)
  assert.equal(await ledger.outstanding(other, 'rune', 100, neverSeen), 9n)
  assert.equal(await ledger.outstanding(address(7), 'rune', 100, neverSeen), 0n)
  // The first leaf expires at 130: past it only the second counts.
  assert.equal(await ledger.outstanding(depositor, 'rune', 131, neverSeen), 50n)
  assert.equal(ledger.size(), 3)
  // The second landed (its inner is seen): nothing is outstanding, and the entry is gone.
  assert.equal(await ledger.outstanding(depositor, 'rune', 131, async candidate => Buffer.compare(Buffer.from(candidate), Buffer.from(inner(2))) === 0), 0n)
  assert.equal(ledger.size(), 2)
})

test('kept across a restart in its file; a file that is not this ledger\'s starts it empty; bounded by the oldest expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-ledger-'))
  try {
    const file = join(dir, 'nested', 'deposit-attestations.json')
    const first = createDepositAttestationLedger({ file })
    first.record({ depositor, denom: 'rune', amount: 100n, inner: inner(1), expiryHeight: 130 })
    const written = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(written, { version: 1, entries: [{ depositor, denom: 'rune', amount: '100', inner: '01'.repeat(32), expiry: 130 }] })
    const second = createDepositAttestationLedger({ file })
    assert.equal(await second.outstanding(depositor, 'rune', 100, neverSeen), 100n)
    // Dropping an expired entry is written too.
    await second.outstanding(depositor, 'rune', 200, neverSeen)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).entries, [])
    const lines: string[] = []
    writeFileSync(file, '{"version":2}')
    const third = createDepositAttestationLedger({ file, log: line => lines.push(line) })
    assert.equal(third.size(), 0)
    assert.match(lines[0], /could not be read; starting it empty/)
    writeFileSync(file, JSON.stringify({ version: 1, entries: [{ depositor: 'nobody', denom: 'rune', amount: '1', inner: '00'.repeat(32), expiry: 1 }] }))
    assert.equal(createDepositAttestationLedger({ file }).size(), 0)
    // The bound: the oldest expiries go first (leaves signed in one stretch expire within their 30-block validity of each other).
    const bounded = createDepositAttestationLedger()
    for (let index = 0; index < MAX_LEDGER_ENTRIES + 5; index++) bounded.record({ depositor, denom: 'rune', amount: 1n, inner: inner(index % 256), expiryHeight: 100_000 + (index % 30) })
    assert.equal(bounded.size(), MAX_LEDGER_ENTRIES)
    assert.equal(await bounded.outstanding(depositor, 'rune', 100_000, neverSeen), BigInt(MAX_LEDGER_ENTRIES))
    // A record certainly past its validity when a new one is signed is dropped on the way (expiries at most 600 apart).
    bounded.record({ depositor, denom: 'rune', amount: 1n, inner: inner(9), expiryHeight: 100_700 })
    assert.equal(bounded.size(), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
