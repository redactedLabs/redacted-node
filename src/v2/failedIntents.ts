import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

/**
 * The fields of a relay action that no proof binds: its Groth16 proofs (re-encodable without changing what they
 * prove) and a shield's own-funds attestation (D12: anyone can add, drop or replace it; the same action).
 */
const UNBOUND_FIELDS = new Set(['proof', 'reserve_deposit_proof', 'control_proof', 'own_funds'])

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]))
  }
  return value
}

export type FailedIntent = {
  /** SHA-256 of chain, proxy, signer and the message without its proofs (and without an own-funds attestation). */
  key: string
  /** The message's own expiry height: after it no proof for it can be accepted. */
  expiry: number
}

/**
 * One relay message as an intent, whatever proof encoding carries it: the
 * signer the proof binds, plus the message without its proof fields (a
 * Groth16 proof can be re-encoded, (-A, -B, C) for one, and still verify),
 * the same idea as registration's proof-free identity. A shield's own-funds
 * attestation is left out too: it is not part of the proofs, so a failed
 * shield is the same intent with it, without it or with another one. Undefined for a
 * message without an expiry height (registration), which is never retired.
 */
export const failedIntentOf = (params: {
  chainId: string
  proxyContract: string
  signer: string
  message: Record<string, unknown>
}): FailedIntent | undefined => {
  const [action, body] = Object.entries(params.message)[0] ?? []
  if (!action || !body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const expiry = (body as Record<string, unknown>).expiry_height
  if (!Number.isSafeInteger(expiry) || Number(expiry) < 1) return undefined
  const withoutProofs = Object.fromEntries(Object.entries(body as Record<string, unknown>).filter(([field]) => !UNBOUND_FIELDS.has(field)))
  const key = createHash('sha256').update(JSON.stringify(canonical({
    chain: params.chainId, proxy: params.proxyContract, relayer: params.signer, msg: { [action]: withoutProofs },
  }))).digest('hex')
  return { key, expiry: Number(expiry) }
}

type Journal = { version: 1; domain: string; entries: FailedIntent[] }

/**
 * Relay intents that failed on-chain (a definitive failed receipt), kept
 * until their expiry height has passed: a failed transaction is public with
 * every message and proof, so without this anyone could relay it again,
 * re-encoded or split out of its bundle, as long as its proof lives. With
 * \`journalPath\` the set is written to disk (a private file, atomic writes)
 * and survives a restart; without, it is memory only.
 */
export const createFailedIntents = (config: {
  /** Absolute path of the private journal file; absent: memory only. */
  journalPath?: string
  /** Chain and proxy: a journal of another deployment starts empty. */
  domain: string
  maxEntries?: number
  /** Called when the journal cannot be written (the set stays in memory). */
  onWriteFailed?: () => void
}) => {
  const maxEntries = config.maxEntries ?? 100_000
  if (!config.domain || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 1_000_000 ||
      (config.journalPath !== undefined && !isAbsolute(config.journalPath))) {
    throw new Error('Invalid failed-relay journal settings')
  }
  const domain = createHash('sha256').update(config.domain).digest('hex')
  const intents = new Map<string, number>()
  const journalPath = config.journalPath
  const persist = () => {
    if (!journalPath) return
    const temporary = `${journalPath}.${process.pid}.tmp`
    let replaced = false
    try {
      rmSync(temporary, { force: true })
      const descriptor = openSync(temporary, 'wx', 0o600)
      try {
        try {
          const journal: Journal = { version: 1, domain, entries: [...intents].map(([key, expiry]) => ({ key, expiry })) }
          writeFileSync(descriptor, JSON.stringify(journal))
          fsyncSync(descriptor)
        } finally { closeSync(descriptor) }
        renameSync(temporary, journalPath)
        replaced = true
        const directory = openSync(dirname(journalPath), 'r')
        try { fsyncSync(directory) } finally { closeSync(directory) }
      } finally {
        if (!replaced) rmSync(temporary, { force: true })
      }
    } catch (_error) {
      config.onWriteFailed?.()
    }
  }
  if (journalPath) {
    const directory = dirname(journalPath)
    if (existsSync(directory)) {
      const prefix = `${basename(journalPath)}.`
      for (const name of readdirSync(directory)) {
        const path = join(directory, name)
        if (name.startsWith(prefix) && /^\d+\.tmp$/.test(name.slice(prefix.length)) && lstatSync(path).isFile()) rmSync(path, { force: true })
      }
    }
    if (existsSync(journalPath)) {
      const info = lstatSync(journalPath)
      if (!info.isFile() || info.size > 20_000_000 || (info.mode & 0o077) !== 0) throw new Error('Unsafe failed-relay journal')
      const parsed = JSON.parse(readFileSync(journalPath, 'utf8')) as Journal
      if (!parsed || parsed.version !== 1 || typeof parsed.domain !== 'string' || !Array.isArray(parsed.entries) ||
          parsed.entries.length > maxEntries || parsed.entries.some(entry => !entry || typeof entry.key !== 'string' ||
            !/^[0-9a-f]{64}$/.test(entry.key) || !Number.isSafeInteger(entry.expiry) || entry.expiry < 1)) {
        throw new Error('Invalid failed-relay journal')
      }
      if (parsed.domain === domain) for (const entry of parsed.entries) intents.set(entry.key, entry.expiry)
    } else {
      // Prove durable storage is writable before accepting any relay.
      persist()
      if (!existsSync(journalPath)) throw new Error('The failed-relay journal cannot be written')
    }
  }
  return {
    has: (key: string) => intents.has(key),
    /** Retires these intents (each until its own expiry) and writes the journal. */
    add(entries: FailedIntent[]): void {
      if (entries.length === 0) return
      for (const { key, expiry } of entries) intents.set(key, Math.max(expiry, intents.get(key) ?? 0))
      // Beyond the bound, the intents that expire first go first.
      if (intents.size > maxEntries) {
        const soonest = [...intents].sort(([, a], [, b]) => a - b).slice(0, intents.size - maxEntries)
        for (const [key] of soonest) intents.delete(key)
      }
      persist()
    },
    /** Drops what can no longer execute: intents whose expiry lies before `height`. */
    prune(height: number): number {
      let dropped = 0
      for (const [key, expiry] of intents) {
        if (expiry < height) {
          intents.delete(key)
          dropped++
        }
      }
      if (dropped) persist()
      return dropped
    },
    size: () => intents.size,
  }
}
