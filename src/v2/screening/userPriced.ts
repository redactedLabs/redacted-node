import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fromBech32, toBech32 } from '@cosmjs/encoding'

/**
 * The own-funds contract policy: the one thing the node knows about products, kept as data (pass 14, errata E-53, decision D12).
 *
 * The own-funds rule counts what a contract pays a Spending account back, in an action of the account's own, **capped by default**:
 * up to the market value of the own value the account put into that contract and has not had back, plus a 5 % tolerance
 * (ownFunds.ts). A third party can grow another address's position inside a contract (a deposit, a repayment, a fill at a price it
 * sets) without touching that address's account, so a proportional rule would count such value as the account's own gain. Only the
 * contracts the DAO lists as **self-only** (nobody but the position's owner can grow its claim; named by address or by code
 * checksum, never by an event) keep the proportional rule; the **user-priced** list (order books: FIN) names contracts and claim
 * events whose payouts are capped whatever any other list says, as before. The policy ships with the release as one file
 * (`own-funds-contract-policy.json`, format 2) whose SHA-256 the DAO publishes (`values.json` `OWN_FUNDS_CONTRACT_POLICY_SHA256`)
 * and the release pins (`own-funds-contract-policy.pin.json`): a Strict node refuses to start when the file's hash differs from
 * the pin (`verifyOwnFundsContractPolicyPin`). An operator may only tighten it: an overlay (`HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY`)
 * moves contracts from self-only to capped, never the reverse (`tightened`); the K node's own user-priced file
 * (`REDACTED_USER_PRICED_CONTRACTS_FILE`, format 1) replaces the user-priced section only, the self-only list stays the release's.
 *
 * A user-priced entry names contracts (`addresses`, `codeChecksums`: SHA-256 of the wasm code as the chain records it) and/or a claim
 * event (`claimEvent`, the event type a contract emits when it pays filled proceeds out to an order's owner, with the attribute that
 * names the owner). An entry with contracts and no claim event guards every payout of those contracts; one with a claim event only the
 * payout in which the contract emitted it naming the receiving account; with both, only theirs.
 *
 * A self-only entry names contracts only, and binds a deployment, never a code alone (FU-REVIEW4 H1): a stored code may be instantiated
 * by anyone, and whoever is a contract's admin chooses who may borrow from it (Ghost's SudoMsg SetBorrower) and may migrate it, so the
 * same code under another admin lets a third party grow a lender's claim. Everything an entry names must hold, every time:
 * - `addresses`: the contract is one of them;
 * - `codeChecksums`: every code the contract ran from the first block the account paid it in up to the payout's block is listed (its
 *   code history as the chain records it, read at or above the payout: never the code it runs at the tip, which a later migration
 *   changes; a migration in the window from or to an unlisted code makes the payout capped);
 * - `creators`: who instantiated the contract (the chain never changes it) is listed;
 * - `admins`: the contract has an admin, and it is listed (read at or above the payout; a contract without one is not self-only).
 * An entry that names code checksums and no addresses names creators and admins too (the parser refuses it otherwise).
 */

/** The event a contract emits when it pays filled proceeds out to an order's owner, and the attribute that names the owner. */
export type ClaimEvent = { type: string; owner: string }

export type UserPricedEntry = {
  name: string
  addresses: readonly string[]
  codeChecksums: readonly string[]
  claimEvent?: ClaimEvent
}

/**
 * A self-only entry: contracts by address, or by code checksum bound to their deployment (creators and admins); never an event. Every
 * list it names must hold (the header).
 */
export type SelfOnlyEntry = {
  name: string
  addresses: readonly string[]
  codeChecksums: readonly string[]
  creators: readonly string[]
  admins: readonly string[]
}

/** An overlay's entry (contracts moved from self-only to capped): by address or code checksum. */
export type CappedEntry = { name: string; addresses: readonly string[]; codeChecksums: readonly string[] }

/**
 * What the chain records of a contract, read at `height` (fundingSources.ts `FundingChain.contractRecord`): what a self-only entry that
 * binds a deployment is judged by.
 */
export type ContractRecord = {
  /** Who instantiated it (the chain never changes it). */
  creator: string
  /** Its admin at `height` (who may migrate it and send it sudo messages); undefined: none. */
  admin?: string
  /**
   * Its code history up to `height` as the chain records it, in order: the code it was instantiated with, then each migration's, each with
   * the block it took effect in. A code id names one stored code for good (`codeChecksum`).
   */
  codes: ReadonlyArray<{ codeId: string; height: number }>
  /** The whole history was read; false: longer than the node reads (MAX_CONTRACT_HISTORY), and never self-only. */
  complete: boolean
  /** The height it was read at. */
  height: number
}

export type SelfOnlyQuestion = {
  /** The contract that paid. */
  contract: string
  /** The block of the payout. */
  at: number
  /**
   * The first block the receiving account paid the contract in (where its position there starts), at most `at`; `at` where it paid it
   * nothing before. The codes the contract ran from there to `at` are what an entry's code checksums are checked against.
   */
  since: number
  /** The contract's record read at or above `at`; asked only where an entry binds a deployment (code checksums, creators, admins). */
  recordOf?: (contract: string, at: number) => Promise<ContractRecord | undefined>
  /** The checksum (lower-case hex) of a stored code by its id. */
  checksumOfCode?: (codeId: string) => Promise<string | undefined>
}

/**
 * The code ids a contract ran at some point in the blocks `since` to `at` by its code history: the one in force when block `since` began,
 * and every one that took effect in those blocks. The chain dates a migration by its block only, so an entry of block `since` or `at`
 * counts with the code before it (a payout and a migration in one block, in either order).
 */
export const codesRan = (codes: ContractRecord['codes'], since: number, at: number): string[] => {
  const from = Math.min(since, at)
  const ran = new Set<string>()
  let before: string | undefined
  for (const entry of codes) {
    if (entry.height < from) before = entry.codeId
    else if (entry.height <= at) ran.add(entry.codeId)
  }
  if (before !== undefined) ran.add(before)
  return [...ran]
}

/** The key of a claim in a message's scope: the contract that emitted the event, and the owner it named. */
export const claimKey = (type: string, contract: string, owner: string): string => `${type}|${contract}>${owner}`

export type GuardQuestion = {
  /** The contract that paid. */
  contract: string
  /** The traced account it paid. */
  receiver: string
  /** The claims of the message the payout was in (`claimKey`s of the events of its claim types). */
  claimed: ReadonlySet<string>
  /** The contract's code checksum (lower-case hex), asked only when an entry names code checksums. */
  checksumOf?: (contract: string) => Promise<string | undefined>
}

export type UserPricedContracts = {
  /** The list that ships with the release, or the operator's own file. */
  source: 'release' | 'operator'
  entries: readonly UserPricedEntry[]
  /** The claim event types of the list, each with the attribute that names the owner (what the transaction parser keeps). */
  claimEvents: ReadonlyMap<string, string>
  /** Some entry names code checksums: the reader then asks the chain for the code of each contract that pays. */
  needsCodeChecksums: boolean
  /** Whether this payout is one of a user-priced contract (see the header). */
  guards(question: GuardQuestion): Promise<boolean>
}

export type SelfOnlyContracts = {
  source: 'release' | 'operator'
  entries: readonly SelfOnlyEntry[]
  /** Some entry binds a deployment (code checksums, creators, admins): the reader then reads the record of each contract that pays. */
  needsContractRecords: boolean
  /** Whether this payout is one of a contract on the self-only list (it then follows the proportional rule); see the header. */
  covers(question: SelfOnlyQuestion): Promise<boolean>
  /** The list without the overlay's contracts (an operator may only tighten: capped, never self-only). */
  tightened(overlay: PolicyOverlay): SelfOnlyContracts
}

export type OwnFundsContractPolicy = {
  source: 'release' | 'operator'
  format: 2
  userPriced: UserPricedContracts
  selfOnly: SelfOnlyContracts
  /** SHA-256 of the file's bytes, which the DAO publishes and the release pins. */
  sha256: string
}

/** An operator's overlay: contracts moved from self-only to capped. */
export type PolicyOverlay = { capped: readonly CappedEntry[] }

/** The setting that replaces the user-priced section (an absolute path; the K node). */
export const USER_PRICED_SETTING = 'REDACTED_USER_PRICED_CONTRACTS_FILE'
/** The Strict node's overlay setting (an absolute path): contracts moved from self-only to capped. */
export const POLICY_OVERLAY_SETTING = 'HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY'
/** The policy that ships with the release, and the DAO's pin of its hash. */
export const SHIPPED_POLICY_FILE = join(__dirname, 'own-funds-contract-policy.json')
export const SHIPPED_POLICY_PIN_FILE = join(__dirname, 'own-funds-contract-policy.pin.json')
/** Kept for the K node's documentation: the user-priced section once shipped as its own file. */
export const SHIPPED_USER_PRICED_FILE = SHIPPED_POLICY_FILE

export const MAX_USER_PRICED_BYTES = 262_144
const MAX_ENTRIES = 64
const MAX_ADDRESSES = 2_048
const MAX_CHECKSUMS = 256
/** A contract's own event type: CosmWasm prefixes every custom event with `wasm-`, which also keeps this clear of the structural events. */
const EVENT_TYPE = /^wasm-[A-Za-z0-9_.:/-]{1,120}$/
const ATTRIBUTE = /^[a-z][a-z0-9_]{0,63}$/
const NAME = /^[\x20-\x7e]{1,80}$/
const DESCRIPTION = /^[\x20-\x7e]{0,2000}$/
const CHECKSUM = /^[0-9a-f]{64}$/

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** The error of a list that is no list: fixed text naming the setting or the release file, never the content. */
export class UserPricedContractsError extends Error {
  constructor(source: 'release' | 'operator', reason: string, what: 'list' | 'policy' | 'overlay' = 'list') {
    super(source === 'operator'
      ? `Invalid ${what === 'overlay' ? POLICY_OVERLAY_SETTING : USER_PRICED_SETTING}: ${reason}`
      : `The release's ${what === 'policy' ? 'own-funds contract policy' : 'list of user-priced contracts'} is invalid: ${reason}`)
    this.name = 'UserPricedContractsError'
  }
}

/** The DAO's pin of the policy file does not match the file: the node refuses to start (fixed text, never the content). */
export class OwnFundsContractPolicyPinError extends Error {
  constructor(reason: string) {
    super(`The own-funds contract policy is not the one the DAO published: ${reason}`)
    this.name = 'OwnFundsContractPolicyPinError'
  }
}

/** A contract address of this chain: bech32 with the deployment's prefix and a 32-byte payload (an account is no contract). */
const isContractAddress = (value: unknown, prefix: string): value is string => {
  if (typeof value !== 'string') return false
  try {
    const decoded = fromBech32(value)
    return decoded.prefix === prefix && decoded.data.length === 32 && toBech32(prefix, decoded.data) === value
  } catch (_error) {
    return false
  }
}

const only = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every(key => allowed.includes(key))

type Fail = (reason: string) => never

/**
 * A creator or an admin (a wallet, a multisig or a DAO's contract): a canonical bech32 address of 20 or 32 bytes, compared as written with
 * what the chain records. Of any prefix: the release's policy names mainnet's deployments, and on a chain of another prefix (a test network)
 * none of them is any contract's creator or admin, so such an entry covers nothing there, and the node still starts.
 */
const isDeployer = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  try {
    const decoded = fromBech32(value)
    return (decoded.data.length === 20 || decoded.data.length === 32) && toBech32(decoded.prefix, decoded.data) === value
  } catch (_error) {
    return false
  }
}

/** Creators or admins one self-only entry names. */
const MAX_DEPLOYERS = 16

/** An entry as parsed: a user-priced entry's fields, and a self-only entry's deployment (empty elsewhere). */
type ParsedEntry = UserPricedEntry & { creators: string[]; admins: string[] }

/**
 * The entries of one section, each understood in full (see the header). `section`: the user-priced section may name a claim event; the
 * self-only section creators and admins (and an entry of it that names code checksums and no addresses must name both); an overlay's
 * entry names contracts by address or code checksum only.
 */
const parseEntries = (list: unknown, prefix: string, fail: Fail, section: 'userPriced' | 'selfOnly' | 'overlay'): { entries: ParsedEntry[]; claimEvents: Map<string, string> } => {
  if (!Array.isArray(list) || list.length > MAX_ENTRIES) return fail('not a list of at most 64 entries')
  const entries: ParsedEntry[] = []
  const names = new Set<string>()
  const addresses = new Set<string>()
  const checksums = new Set<string>()
  const claimEvents = new Map<string, string>()
  const claims = section === 'userPriced'
  const deployment = section === 'selfOnly'
  for (const item of list) {
    if (!isRecord(item) || !only(item, ['name', 'description', 'addresses', 'codeChecksums', ...(claims ? ['claimEvent'] : []), ...(deployment ? ['creators', 'admins'] : [])])) {
      return fail('an entry has an unexpected form')
    }
    if (typeof item.name !== 'string' || !NAME.test(item.name) || names.has(item.name)) return fail('an entry has no name or a name used twice')
    names.add(item.name)
    if (item.description !== undefined && (typeof item.description !== 'string' || !DESCRIPTION.test(item.description))) return fail('an entry has an unexpected description')
    const listed = (value: unknown, valid: (item: unknown) => boolean, seen: Set<string>, limit: number, what: string, plural: string): string[] => {
      const one = /^[aeiou]/.test(what) ? `an ${what}` : `a ${what}`
      if (value === undefined) return []
      if (!Array.isArray(value) || !value.every(valid)) return fail(`an entry has ${one} that is none`)
      for (const entry of value as string[]) {
        if (seen.has(entry)) return fail(`${one} is listed twice`)
        seen.add(entry)
      }
      if (seen.size > limit) return fail(`more than ${limit} ${plural}`)
      return [...(value as string[])]
    }
    const contracts = listed(item.addresses, value => isContractAddress(value, prefix), addresses, MAX_ADDRESSES, 'contract address', 'contract addresses')
    const codes = listed(item.codeChecksums, value => typeof value === 'string' && CHECKSUM.test(value), checksums, MAX_CHECKSUMS, 'code checksum', 'code checksums')
    // A creator or an admin is named once per entry; two entries may name the same (the DAO creates and administers many contracts).
    const creators = deployment ? listed(item.creators, isDeployer, new Set(), MAX_DEPLOYERS, 'creator', 'creators in an entry') : []
    const admins = deployment ? listed(item.admins, isDeployer, new Set(), MAX_DEPLOYERS, 'admin', 'admins in an entry') : []
    let claimEvent: ClaimEvent | undefined
    if (claims && item.claimEvent !== undefined) {
      const event = item.claimEvent
      if (!isRecord(event) || !only(event, ['type', 'owner']) || typeof event.type !== 'string' || !EVENT_TYPE.test(event.type) ||
          typeof event.owner !== 'string' || !ATTRIBUTE.test(event.owner)) return fail('an entry has a claim event that is none')
      // One event type names its owner in one attribute.
      if (claimEvents.has(event.type) && claimEvents.get(event.type) !== event.owner) return fail('a claim event names its owner in two attributes')
      claimEvents.set(event.type, event.owner)
      claimEvent = { type: event.type, owner: event.owner }
    }
    if (contracts.length === 0 && codes.length === 0 && claimEvent === undefined) return fail('an entry names no contract, code checksum or claim event')
    // FU-REVIEW4 H1: a stored code may be instantiated by anyone, under an admin of their choosing; a code checksum alone binds no deployment.
    if (deployment && contracts.length === 0 && (creators.length === 0 || admins.length === 0)) {
      return fail('an entry that names code checksums and no addresses names their creators and admins too')
    }
    entries.push({ name: item.name, addresses: contracts, codeChecksums: codes, ...(claimEvent ? { claimEvent } : {}), creators, admins })
  }
  return { entries, claimEvents }
}

const userPricedOf = (source: 'release' | 'operator', parsed: readonly UserPricedEntry[], claimEvents: Map<string, string>): UserPricedContracts => {
  const entries: UserPricedEntry[] = parsed.map(entry => ({
    name: entry.name, addresses: entry.addresses, codeChecksums: entry.codeChecksums, ...(entry.claimEvent ? { claimEvent: entry.claimEvent } : {}),
  }))
  const lookups = entries.map(entry => ({ entry, addresses: new Set(entry.addresses), checksums: new Set(entry.codeChecksums) }))
  return {
    source,
    entries,
    claimEvents,
    needsCodeChecksums: entries.some(entry => entry.codeChecksums.length > 0),
    async guards({ contract, receiver, claimed, checksumOf }) {
      for (const { entry, addresses: byAddress, checksums: byChecksum } of lookups) {
        // An entry that names contracts covers those; one that names none (a claim event alone) covers whichever contract emits the event.
        if (byAddress.size > 0 || byChecksum.size > 0) {
          let covered = byAddress.has(contract)
          if (!covered && byChecksum.size > 0 && checksumOf) {
            const checksum = await checksumOf(contract)
            covered = checksum !== undefined && byChecksum.has(checksum)
          }
          if (!covered) continue
        }
        if (entry.claimEvent === undefined || claimed.has(claimKey(entry.claimEvent.type, contract, receiver))) return true
      }
      return false
    },
  }
}

/**
 * The self-only list (the header): an entry covers a payout when everything it names holds. `excluded`: contracts an operator's overlay
 * moved to capped by address, which no entry covers whatever else it names (an entry that binds a code covers contracts it does not list).
 */
const selfOnlyOf = (source: 'release' | 'operator', entries: SelfOnlyEntry[], excluded: ReadonlySet<string>): SelfOnlyContracts => {
  const lookups = entries.map(entry => ({
    entry, addresses: new Set(entry.addresses), checksums: new Set(entry.codeChecksums), creators: new Set(entry.creators), admins: new Set(entry.admins),
    binds: entry.codeChecksums.length > 0 || entry.creators.length > 0 || entry.admins.length > 0,
  }))
  return {
    source,
    entries,
    needsContractRecords: lookups.some(lookup => lookup.binds),
    async covers({ contract, at, since, recordOf, checksumOfCode }) {
      if (excluded.has(contract)) return false
      // The contract's record, read once for all entries (only where one binds a deployment).
      let record: ContractRecord | undefined
      let read = false
      const recordNow = async (): Promise<ContractRecord | undefined> => {
        if (!read) {
          record = recordOf ? await recordOf(contract, at) : undefined
          read = true
        }
        return record
      }
      for (const lookup of lookups) {
        if (lookup.addresses.size > 0 && !lookup.addresses.has(contract)) continue
        if (!lookup.binds) return true
        const known = await recordNow()
        // A record read below the payout knows nothing of what the contract ran when it paid.
        if (!known || known.height < at) continue
        if (lookup.creators.size > 0 && !lookup.creators.has(known.creator)) continue
        if (lookup.admins.size > 0 && (known.admin === undefined || !lookup.admins.has(known.admin))) continue
        if (lookup.checksums.size > 0) {
          if (!known.complete || !checksumOfCode) continue
          const ran = codesRan(known.codes, since, at)
          let listed = ran.length > 0
          for (const codeId of ran) {
            if (!listed) break
            const checksum = await checksumOfCode(codeId)
            listed = checksum !== undefined && lookup.checksums.has(checksum)
          }
          if (!listed) continue
        }
        return true
      }
      return false
    },
    tightened(overlay) {
      const cappedAddresses = new Set(overlay.capped.flatMap(entry => entry.addresses))
      const cappedChecksums = new Set(overlay.capped.flatMap(entry => entry.codeChecksums))
      // An entry keeps what the overlay leaves of its lists; one that loses all its addresses or all its code checksums goes (what is left
      // of it would cover more than it did: any address running the code, or the address whatever code it runs).
      const kept = entries.map(entry => ({
        ...entry,
        addresses: entry.addresses.filter(address => !cappedAddresses.has(address)),
        codeChecksums: entry.codeChecksums.filter(checksum => !cappedChecksums.has(checksum)),
      })).filter((entry, index) => (entries[index].addresses.length === 0 || entry.addresses.length > 0) &&
        (entries[index].codeChecksums.length === 0 || entry.codeChecksums.length > 0))
      return selfOnlyOf('operator', kept, new Set([...excluded, ...cappedAddresses]))
    },
  }
}

/**
 * A user-priced list from its text (format 1: the K operator's own file), validated before anything uses it: the form, every address and
 * checksum, no duplicates, the bounds. Anything the node does not understand is refused (a list that guards less than it says would be a
 * silent loss of the guard).
 */
export const parseUserPricedContracts = (text: string, options: { source: 'release' | 'operator'; prefix?: string }): UserPricedContracts => {
  const fail: Fail = reason => { throw new UserPricedContractsError(options.source, reason) }
  const prefix = options.prefix ?? 'thor'
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_USER_PRICED_BYTES) return fail('too large')
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (_error) { return fail('not JSON') }
  if (!isRecord(parsed) || !only(parsed, ['format', 'description', 'userPriced'])) return fail('unexpected form')
  if (parsed.format !== 1) return fail('unknown format')
  if (parsed.description !== undefined && (typeof parsed.description !== 'string' || !DESCRIPTION.test(parsed.description))) return fail('unexpected description')
  const { entries, claimEvents } = parseEntries(parsed.userPriced, prefix, reason => fail(reason === 'not a list of at most 64 entries' ? 'userPriced is no list of at most 64 entries' : reason), 'userPriced')
  return userPricedOf(options.source, entries, claimEvents)
}

/** The own-funds contract policy from its text (format 2: `selfOnly` and `userPriced`), validated like a list; `sha256` is of the bytes given. */
export const parseOwnFundsContractPolicy = (text: string, options: { source: 'release' | 'operator'; prefix?: string }): OwnFundsContractPolicy => {
  const fail: Fail = reason => { throw new UserPricedContractsError(options.source, reason, 'policy') }
  const prefix = options.prefix ?? 'thor'
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_USER_PRICED_BYTES) return fail('too large')
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (_error) { return fail('not JSON') }
  if (!isRecord(parsed) || !only(parsed, ['format', 'description', 'selfOnly', 'userPriced'])) return fail('unexpected form')
  if (parsed.format !== 2) return fail('unknown format')
  if (parsed.description !== undefined && (typeof parsed.description !== 'string' || !DESCRIPTION.test(parsed.description))) return fail('unexpected description')
  const selfOnly = parseEntries(parsed.selfOnly, prefix, reason => fail(`selfOnly: ${reason}`), 'selfOnly')
  const userPriced = parseEntries(parsed.userPriced, prefix, reason => fail(`userPriced: ${reason}`), 'userPriced')
  return {
    source: options.source, format: 2,
    userPriced: userPricedOf(options.source, userPriced.entries, userPriced.claimEvents),
    selfOnly: selfOnlyOf(options.source, selfOnly.entries.map(entry => ({
      name: entry.name, addresses: entry.addresses, codeChecksums: entry.codeChecksums, creators: entry.creators, admins: entry.admins,
    })), new Set()),
    sha256: createHash('sha256').update(text).digest('hex'),
  }
}

/** An operator's overlay from its text (format 1: `capped`, entries by address or code checksum): contracts moved from self-only to capped. */
export const parsePolicyOverlay = (text: string, options: { prefix?: string } = {}): PolicyOverlay => {
  const fail: Fail = reason => { throw new UserPricedContractsError('operator', reason, 'overlay') }
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_USER_PRICED_BYTES) return fail('too large')
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (_error) { return fail('not JSON') }
  if (!isRecord(parsed) || !only(parsed, ['format', 'description', 'capped'])) return fail('unexpected form')
  if (parsed.format !== 1) return fail('unknown format')
  const capped = parseEntries(parsed.capped, options.prefix ?? 'thor', reason => fail(`capped: ${reason}`), 'overlay')
  return { capped: capped.entries.map(entry => ({ name: entry.name, addresses: entry.addresses, codeChecksums: entry.codeChecksums })) }
}

const shipped = new Map<string, OwnFundsContractPolicy>()

/** The policy that ships with the release (memoized per address prefix): a release whose own policy is invalid does not start. */
export const shippedOwnFundsContractPolicy = (prefix = 'thor'): OwnFundsContractPolicy => {
  let policy = shipped.get(prefix)
  if (!policy) {
    policy = parseOwnFundsContractPolicy(readFileSync(SHIPPED_POLICY_FILE, 'utf8'), { source: 'release', prefix })
    shipped.set(prefix, policy)
  }
  return policy
}

/** The user-priced section of the release's policy (the K node's default list). */
export const shippedUserPricedContracts = (prefix = 'thor'): UserPricedContracts => shippedOwnFundsContractPolicy(prefix).userPriced
/** The self-only section of the release's policy. */
export const shippedSelfOnlyContracts = (prefix = 'thor'): SelfOnlyContracts => shippedOwnFundsContractPolicy(prefix).selfOnly

/**
 * The DAO's pin of the policy file (`own-funds-contract-policy.pin.json`: `{ sha256, published }`) against the policy file's bytes: a node
 * refuses to start on any difference. Returns the pinned hash.
 */
export const verifyOwnFundsContractPolicyPin = (policyFile = SHIPPED_POLICY_FILE, pinFile = SHIPPED_POLICY_PIN_FILE): string => {
  let pin: unknown
  try {
    pin = JSON.parse(readFileSync(pinFile, 'utf8'))
  } catch (_error) {
    throw new OwnFundsContractPolicyPinError('the pin file cannot be read')
  }
  if (!isRecord(pin) || typeof pin.sha256 !== 'string' || !CHECKSUM.test(pin.sha256)) throw new OwnFundsContractPolicyPinError('the pin file names no SHA-256')
  let actual: string
  try {
    actual = createHash('sha256').update(readFileSync(policyFile)).digest('hex')
  } catch (_error) {
    throw new OwnFundsContractPolicyPinError('the policy file cannot be read')
  }
  if (actual !== pin.sha256) throw new OwnFundsContractPolicyPinError('the policy file\'s hash differs from the pin')
  return actual
}

/** A private operator file: an absolute path to a regular file (never a link) that root or the node's account owns and no other account can write. */
const readOperatorFile = (path: string, fail: Fail, options: { uid?: number } = {}): string => {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return fail('give an absolute path')
  let descriptor: number | undefined
  try {
    const link = lstatSync(path)
    if (!link.isFile()) return fail('not a regular file (a link is refused)')
    // Opened once and judged by what was opened, so that the file cannot change between the checks and the read.
    descriptor = openSync(path, 'r')
    const stat = fstatSync(descriptor)
    const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
    if (!stat.isFile() || (stat.uid !== 0 && stat.uid !== uid) || (stat.mode & 0o022) !== 0) {
      return fail('the file must be owned by root or by the account that runs the node, and writable by no other account')
    }
    if (stat.size > MAX_USER_PRICED_BYTES) return fail('too large')
    return readFileSync(descriptor, 'utf8')
  } catch (error) {
    if (error instanceof UserPricedContractsError) throw error
    return fail('the file cannot be read')
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

/**
 * The operator's own list (`REDACTED_USER_PRICED_CONTRACTS_FILE`): it replaces the user-priced section of the release's policy. Read once, at start.
 */
export const readUserPricedContracts = (path: string, options: { prefix?: string; uid?: number } = {}): UserPricedContracts => {
  const fail: Fail = reason => { throw new UserPricedContractsError('operator', reason) }
  const text = readOperatorFile(path, fail, options)
  return parseUserPricedContracts(text, { source: 'operator', ...(options.prefix ? { prefix: options.prefix } : {}) })
}

/** The operator's overlay (`HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY`), read once at start under the same file rules. */
export const readPolicyOverlay = (path: string, options: { prefix?: string; uid?: number } = {}): PolicyOverlay => {
  const fail: Fail = reason => { throw new UserPricedContractsError('operator', reason, 'overlay') }
  const text = readOperatorFile(path, fail, options)
  return parsePolicyOverlay(text, { ...(options.prefix ? { prefix: options.prefix } : {}) })
}

/** The user-priced list in force: the operator's file where the setting names one, else the release's. */
export const userPricedContractsFrom = (env: NodeJS.ProcessEnv, prefix = 'thor'): UserPricedContracts => {
  const path = env[USER_PRICED_SETTING]
  return path === undefined || path === '' ? shippedUserPricedContracts(prefix) : readUserPricedContracts(path, { prefix })
}

/** The self-only list in force on a Strict node: the release's, tightened by the overlay where the setting names one. */
export const selfOnlyContractsFrom = (env: NodeJS.ProcessEnv, prefix = 'thor'): SelfOnlyContracts => {
  const path = env[POLICY_OVERLAY_SETTING]
  const shippedList = shippedSelfOnlyContracts(prefix)
  return path === undefined || path === '' ? shippedList : shippedList.tightened(readPolicyOverlay(path, { prefix }))
}
