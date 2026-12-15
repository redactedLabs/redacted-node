import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { isAccountAddress } from '../../v2/node/contract'
import { isHex32, toHex } from '../primitives/bytes'

/**
 * The ledger of outstanding deposit attestations (pass 14, D14, hunt #6): every deposit leaf this node signed, by depositor and
 * denomination, with its inner and expiry. A deposit leaf binds no balance, so without it one clean balance covered any number of
 * deposits inside the leaf's validity; with it the source check subtracts what this node has already attested and neither saw
 * included (`inner_seen`) nor expired (`balance − flagged − outstanding ≥ amount`, depositSources.ts).
 *
 * Kept in memory and, when a file is given, written after every change (a temporary file, fsync, rename): a restart keeps what is
 * outstanding; a file that cannot be read or is not this ledger's starts it empty (said once, counted). Entries are dropped when
 * they expire or their inner is seen on chain; the ledger never holds more than MAX_ENTRIES (the oldest expiry goes first, a bound
 * on what a flood of attestations can make it keep).
 */
export type DepositAttestationLedger = {
  record(entry: { depositor: string; denom: string; amount: bigint; inner: Uint8Array; expiryHeight: number }): void
  /** The unexpired, not yet included leaves this node signed for the depositor in the denomination, summed. */
  outstanding(depositor: string, denom: string, height: number, innerSeen: (inner: Uint8Array) => Promise<boolean>): Promise<bigint>
  size(): number
}

type Entry = { depositor: string; denom: string; amount: bigint; inner: string; expiry: number }
export const MAX_LEDGER_ENTRIES = 10_000
const MAX_FILE_BYTES = 4 * 1024 * 1024

export const createDepositAttestationLedger = (options: { file?: string; prefix?: string; metrics?: V2RelayMetrics; log?: (line: string) => void } = {}): DepositAttestationLedger => {
  const metrics = options.metrics ?? noRelayMetrics
  const prefix = options.prefix ?? 'thor'
  let entries: Entry[] = []
  let warnedWrite = -Infinity

  const load = () => {
    if (!options.file || !existsSync(options.file)) return
    try {
      const text = readFileSync(options.file, 'utf8')
      if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error('too large')
      const parsed = JSON.parse(text) as { version?: unknown; entries?: unknown }
      if (parsed.version !== 1 || !Array.isArray(parsed.entries)) throw new Error('not this ledger')
      const loaded: Entry[] = []
      for (const item of parsed.entries) {
        const entry = item as Record<string, unknown>
        if (!isAccountAddress(entry.depositor, prefix) || typeof entry.denom !== 'string' || typeof entry.amount !== 'string' || !/^\d{1,39}$/.test(entry.amount) ||
            !isHex32(entry.inner) || !Number.isSafeInteger(entry.expiry)) throw new Error('corrupt entry')
        loaded.push({ depositor: entry.depositor, denom: entry.denom, amount: BigInt(entry.amount), inner: entry.inner as string, expiry: entry.expiry as number })
      }
      entries = loaded.slice(-MAX_LEDGER_ENTRIES)
    } catch (_error) {
      metrics.count('hops.attest.ledger.unreadable')
      options.log?.('HOPS node: the deposit attestation ledger could not be read; starting it empty')
      entries = []
    }
  }
  const persist = () => {
    if (!options.file) return
    const temporary = `${options.file}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(options.file), { recursive: true })
      rmSync(temporary, { force: true })
      const descriptor = openSync(temporary, 'wx', 0o600)
      try {
        writeFileSync(descriptor, JSON.stringify({ version: 1, entries: entries.map(entry => ({ ...entry, amount: entry.amount.toString() })) }))
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
      renameSync(temporary, options.file)
    } catch (_error) {
      rmSync(temporary, { force: true })
      metrics.count('hops.attest.ledger.write_failed')
      if (Date.now() - warnedWrite >= 3_600_000) {
        warnedWrite = Date.now()
        options.log?.('HOPS node: the deposit attestation ledger could not be written; it serves from memory meanwhile')
      }
    }
  }
  const prune = (height: number) => {
    const before = entries.length
    entries = entries.filter(entry => entry.expiry >= height)
    return entries.length !== before
  }
  load()
  metrics.gauge('hops.attest.ledger.entries', () => entries.length)
  return {
    record(entry) {
      prune(entry.expiryHeight - 600)
      entries.push({ depositor: entry.depositor, denom: entry.denom, amount: entry.amount, inner: toHex(entry.inner), expiry: entry.expiryHeight })
      if (entries.length > MAX_LEDGER_ENTRIES) {
        entries.sort((a, b) => a.expiry - b.expiry)
        entries = entries.slice(entries.length - MAX_LEDGER_ENTRIES)
        metrics.count('hops.attest.ledger.trimmed')
      }
      persist()
    },
    async outstanding(depositor, denom, height, innerSeen) {
      let changed = prune(height)
      let total = 0n
      for (const entry of [...entries]) {
        if (entry.depositor !== depositor || entry.denom !== denom) continue
        if (await innerSeen(Buffer.from(entry.inner, 'hex'))) {
          entries = entries.filter(item => item !== entry)
          changed = true
          continue
        }
        total += entry.amount
      }
      if (changed) persist()
      return total
    },
    size: () => entries.length,
  }
}
