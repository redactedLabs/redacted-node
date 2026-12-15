import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { Coin } from '@cosmjs/stargate'
import { parseV2RegistrationFee } from './relayPolicy'

export class V2RegistrationSponsorUnavailableError extends Error {
  constructor() {
    super('Account creation is temporarily unavailable. Please try again.')
    this.name = 'RegistrationSponsorUnavailableError'
  }
}

/**
 * Operator limits of sponsored registrations. The fee itself is not here: it
 * is the chain's `registration_fee`, read right before each registration is
 * signed (the DAO can raise it at once, D2), and paid exactly. A fee above
 * `maxFee` stops sponsorship until the operator raises the cap: a deliberate
 * budget decision, never an automatic one.
 */
export type V2RegistrationSponsorship = {
  /** REDACTED_REGISTRATION_SPONSOR_MAX_FEE: the most one registration may attach (its denomination is the fee's). */
  maxFee: Coin
  /** Includes registration and outer network fees in the same denomination. */
  dailyBudget: string
  maxRegistrationsPerDay: number
  /** Private operator file; never published or exposed through an API. */
  journalPath: string
}

/** The chain's `registration_status` (D2): whether a registration is accepted in this block, and at what fee. */
export type V2RegistrationStatus = {
  /** Not paused and this block's count below the limit. */
  open: boolean
  /** Node mimir `pause_registrations`. */
  paused: boolean
  fee: Coin
  maxPerBlock?: number
  inBlock?: number
  height?: number
}

const countOf = (value: unknown, maximum: number, name: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > maximum) throw new Error(`Invalid ${name}`)
  return Number(value)
}

/** `registration_status {}` exactly as the contract answers it. */
export const parseV2RegistrationStatus = (value: unknown): V2RegistrationStatus => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid registration status')
  const status = value as Record<string, unknown>
  if (Object.keys(status).sort().join(',') !==
      'height,max_registrations_per_block,open,paused,registration_fee,registrations_in_block' ||
      typeof status.open !== 'boolean' || typeof status.paused !== 'boolean') {
    throw new Error('Invalid registration status')
  }
  const maxPerBlock = countOf(status.max_registrations_per_block, 0xffffffff, 'registration limit')
  const inBlock = countOf(status.registrations_in_block, 0xffffffff, 'registration count')
  // The contract's own rule; an answer that contradicts it is not read as open.
  if (status.open !== (!status.paused && inBlock < maxPerBlock)) throw new Error('Invalid registration status')
  return {
    open: status.open, paused: status.paused, fee: parseV2RegistrationFee(status.registration_fee),
    maxPerBlock, inBlock, height: countOf(status.height, Number.MAX_SAFE_INTEGER, 'registration status height'),
  }
}

/** The contract's own texts for the registration brakes (error.rs, relayers.rs). */
export const REGISTRATION_BLOCK_FULL_TEXT = 'the registration limit of this block is reached; retry in the next block'
export const REGISTRATIONS_PAUSED_TEXT = 'new private accounts are paused by the nodes; retry later'

/** Node mimir `pause_registrations` is 1: nothing was signed; the pause lifts only by a node vote. */
export class V2RegistrationsPausedError extends Error {
  constructor() {
    super('New private accounts are paused by the nodes right now. Try again later. No transaction was submitted.')
    this.name = 'RegistrationsPausedError'
  }
}

/** This block's registrations stayed at the contract's limit while the relay waited: nothing was signed. */
export class V2RegistrationLimitError extends Error {
  readonly retryAfterSeconds = 6
  constructor() {
    super('Account creation is busy right now. Try again in a few seconds. No transaction was submitted.')
    this.name = 'RegistrationLimitError'
  }
}

type RecordEntry = { key: string; hash: string; at: number; cost: string; failed?: true }
type Journal = { version: 1; domain: string; entries: RecordEntry[] }
const DAY_MS = 86_400_000
/**
 * Entries older than this many whole UTC days are dropped. They no longer
 * count toward any allowance, and their other use, recognizing a repeated
 * commitment, falls to the contract: it rejects a duplicate commitment in
 * simulation, before anything is signed or broadcast. A week also outlasts
 * any transaction of ours that was never included (later transactions from
 * the same signer use up its sequence). The journal stays small instead of
 * reaching its 100,000-entry ceiling, which would stop sponsorship for good.
 */
const RETENTION_DAYS = 7
const uint = (value: unknown): bigint => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value) || value.length > 39) {
    throw new Error('Invalid registration sponsorship amount')
  }
  const result = BigInt(value)
  if (result > (1n << 128n) - 1n) throw new Error('Invalid registration sponsorship amount')
  return result
}
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)

/**
 * A journal write that failed. `replaced`: the new file had already taken
 * the journal's name (only syncing its directory failed), so the new state
 * may be on disk; otherwise the journal on disk provably lacks it.
 */
class JournalWriteError extends Error {
  constructor(readonly replaced: boolean) {
    super('The registration sponsor journal could not be written')
    this.name = 'JournalWriteError'
  }
}

/** Single serialized executor owns this journal. It must not be shared across workers. */
export const createRegistrationSponsorJournal = (
  config: V2RegistrationSponsorship,
  domain: string,
  clock: () => number = Date.now,
) => {
  const maxFee = parseV2RegistrationFee(config.maxFee)
  const dailyBudget = uint(config.dailyBudget)
  // The budget covers at least one registration at the cap.
  if (dailyBudget < BigInt(maxFee.amount) || !Number.isSafeInteger(config.maxRegistrationsPerDay) ||
      config.maxRegistrationsPerDay < 1 || config.maxRegistrationsPerDay > 10_000 ||
      !isAbsolute(config.journalPath) || !domain) throw new Error('Invalid registration sponsorship policy')
  const domainHash = createHash('sha256').update(domain).digest('hex')
  let state: Journal = { version: 1, domain: domainHash, entries: [] }
  const directoryPath = dirname(config.journalPath)
  const temporary = `${config.journalPath}.${process.pid}.tmp`
  /**
   * Writes the whole journal (a temporary file, fsync, rename, directory
   * fsync). Any failure before the rename removes the temporary file, so one
   * disk error never blocks later writes. Throws JournalWriteError.
   */
  const persist = () => {
    let replaced = false
    try {
      // Named by this pid: a leftover is an earlier process's, never state.
      rmSync(temporary, { force: true })
      const descriptor = openSync(temporary, 'wx', 0o600)
      try {
        try {
          writeFileSync(descriptor, JSON.stringify(state))
          fsyncSync(descriptor)
        } finally { closeSync(descriptor) }
        renameSync(temporary, config.journalPath)
        replaced = true
        const directory = openSync(directoryPath, 'r')
        try { fsyncSync(directory) } finally { closeSync(directory) }
      } finally {
        if (!replaced) rmSync(temporary, { force: true })
      }
    } catch (_error) {
      throw new JournalWriteError(replaced)
    }
  }
  let warnedAt = -Infinity
  /** Fixed text, at most once a minute (console.error is silenced in production). */
  const warnWriteFailed = () => {
    if (clock() - warnedAt < 60_000) return
    warnedAt = clock()
    console.warn('Registration sponsorship: the journal could not be written; nothing was broadcast for it')
  }
  // Temporary files of earlier processes (a failed write, a crash mid-write) never hold state.
  if (existsSync(directoryPath)) {
    const prefix = `${basename(config.journalPath)}.`
    for (const name of readdirSync(directoryPath)) {
      const path = join(directoryPath, name)
      if (name.startsWith(prefix) && /^\d+\.tmp$/.test(name.slice(prefix.length)) && lstatSync(path).isFile()) {
        rmSync(path, { force: true })
      }
    }
  }
  if (existsSync(config.journalPath)) {
    const info = lstatSync(config.journalPath)
    if (!info.isFile() || info.size > 30_000_000 || (info.mode & 0o077) !== 0) {
      throw new Error('Unsafe registration sponsor journal')
    }
    const parsed = JSON.parse(readFileSync(config.journalPath, 'utf8')) as Journal
    if (parsed.version !== 1 || parsed.domain !== domainHash || !Array.isArray(parsed.entries) ||
        parsed.entries.length > 100_000 || parsed.entries.some(entry =>
          // Any positive cost: earlier entries paid the fee of their day, which the DAO may since have changed.
          !hex(entry.key) || !hex(entry.hash) || !Number.isSafeInteger(entry.at) || entry.at < 0 ||
          uint(entry.cost) < 1n || (entry.failed !== undefined && entry.failed !== true))) {
      throw new Error('Invalid registration sponsor journal')
    }
    state = parsed
  } else {
    // Prove durable storage is writable before accepting any sponsor request.
    persist()
  }
  const dayOf = (at: number) => Math.floor(at / DAY_MS)
  /** Drops entries past retention (persisted with the next write), then reports today's use. */
  const usage = (today: number) => {
    state.entries = state.entries.filter(entry => dayOf(entry.at) >= today - RETENTION_DAYS)
    let count = 0
    let spent = 0n
    // Failed attempts count. Future records also consume allowance after an
    // operator clock rollback.
    for (const entry of state.entries) {
      if (dayOf(entry.at) >= today) {
        count++
        spent += uint(entry.cost)
      }
    }
    return { count, spent }
  }
  const halfUsed = ({ count, spent }: { count: number; spent: bigint }) =>
    count * 2 >= config.maxRegistrationsPerDay || spent * 2n >= dailyBudget
  usage(dayOf(clock()))
  const identity = (commitment: string) => createHash('sha256').update(`${domainHash}:${commitment}`).digest('hex')
  const assertAllowance = (cost: bigint) => {
    const { count: used, spent } = usage(dayOf(clock()))
    if (cost < 1n || used >= config.maxRegistrationsPerDay || spent + cost > dailyBudget ||
        state.entries.length >= 100_000) throw new V2RegistrationSponsorUnavailableError()
  }
  return {
    maxFee,
    /**
     * The chain's current fee, when this sponsor may pay it: the cap's
     * denomination and at most the cap. Otherwise sponsorship is unavailable
     * (a DAO raise above the cap waits for the operator's budget decision).
     */
    payable(fee: Coin): Coin {
      const current = parseV2RegistrationFee(fee)
      if (current.denom !== maxFee.denom || BigInt(current.amount) > BigInt(maxFee.amount)) {
        throw new V2RegistrationSponsorUnavailableError()
      }
      return current
    },
    assertAllowance,
    previous(commitment: string): RecordEntry | undefined {
      const key = identity(commitment)
      return [...state.entries].reverse().find(entry => entry.key === key && !entry.failed)
    },
    reserve(commitment: string, hash: string, cost: bigint): void {
      assertAllowance(cost)
      if (!hex(hash) || this.previous(commitment)) throw new V2RegistrationSponsorUnavailableError()
      const at = clock()
      const before = usage(dayOf(at))
      const entry: RecordEntry = { key: identity(commitment), hash: hash.toUpperCase(), at, cost: cost.toString() }
      state.entries.push(entry)
      // Reserve *before* first broadcast: nothing is broadcast without this
      // record on disk. A failed write refuses the attempt (no broadcast).
      try {
        persist()
      } catch (error) {
        if (!(error instanceof JournalWriteError) || !error.replaced) {
          // The journal provably lacks it and nothing was broadcast: no entry,
          // so it neither counts today nor answers for the commitment.
          state.entries = state.entries.filter(item => item !== entry)
        } else {
          // It may be on disk, but nothing was broadcast for this hash: a
          // failed attempt (it counts today, and never blocks a retry).
          entry.failed = true
          try { persist() } catch (_error) { /* written with the next successful write */ }
        }
        warnWriteFailed()
        throw new V2RegistrationSponsorUnavailableError()
      }
      // Once per UTC day, when this reservation crosses half of either daily
      // limit. Aggregate numbers only (console.error is silenced in production).
      const after = usage(dayOf(at))
      if (!halfUsed(before) && halfUsed(after)) {
        console.warn(`Registration sponsorship: half of today's budget used (${after.count}/${config.maxRegistrationsPerDay} ` +
          `registrations, ${after.spent}/${dailyBudget} ${maxFee.denom} base units)`)
      }
    },
    failed(commitment: string, hash: string): void {
      const entry = this.previous(commitment)
      if (!entry || entry.hash !== hash.toUpperCase()) return
      entry.failed = true
      // Failed on-chain attempts still consume the daily budget/count. The
      // chain already decided this failure: a write that fails here keeps it
      // in memory (written with the next successful write) and never turns
      // the relay into an unknown outcome without a hash.
      try { persist() } catch (_error) { warnWriteFailed() }
    },
  }
}
