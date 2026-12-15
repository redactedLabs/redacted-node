import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { createDailyClientAllowance } from '../../v2/relayApi'
import { Coin } from './chainTypes'

/**
 * The sponsorship policy of the relay (pass 14, errata E-55, decision D17, hunt #14, #30, #44, #48). The node pays the account creation
 * fee of every `create_account` and `fund { create }` it relays, and the gas of every relay, from its own relayer account; before this
 * pass the only bound was ten creations per client address and UTC day, kept in memory, keyed by an address a client rotates for free.
 *
 * Now, as the K node's `v2/registrationSponsorship.ts` had it:
 * - **a maximum sponsored fee**: when the DAO's `account_creation_fee` is above it (the DAO may raise the fee at once, D2), the node
 *   sponsors nothing until the operator raises the cap (`503 SPONSORSHIP_PAUSED`, kind `fee_above_cap`): a budget decision, never automatic;
 * - **a daily budget and count for the whole node** (`429 SPONSORSHIP_LIMIT`), journaled, so a restart does not reset them;
 * - **per-client buckets**: `perClientPerDay` per IPv4 address or IPv6 /64 and `perNetworkPerDay` per IPv6 /48 (the block one holder
 *   routes for free), in a bounded table; `fund { create }` has its own allowance (it proves Reserve value, so bare-creation spam does not
 *   starve users who fund and create);
 * - **a relayer balance floor** below which the node relays only fee-bearing work (a call with a relayer fee) and verified ZK actions,
 *   sized by the operator for heartbeats, the watchtower and forced-exit signing (`503 SPONSORSHIP_PAUSED` / `RELAY_UNAVAILABLE`, kind
 *   `balance_floor`);
 * - **quotas for fee-less relays** (#48): `header_commit`, `header_reveal`, `lineage_audit`, `exit_lock` and `apply_pending` carry no proof
 *   and no fee, so a griefer could make the node pay gas without end; per client and UTC day, and node-wide per day (`429 RELAY_QUOTA`);
 * - a half-budget warning once a day, and the day's use in the operator's metrics log (`hops.sponsorship.sponsored_today`, `spent_today`,
 *   `feeless_today`) for the burn-rate alert; `GET /node` shows the policy only (errata E-75, review node-0: a public count would date held creations).
 *
 * The journal (`<state>/sponsorship.json`) keeps the current UTC day's counts and spend; written after every change (a temporary file,
 * fsync, rename); a file that cannot be read starts the day empty, said once.
 */
export type SponsorshipPolicy = {
  /** The most one creation may attach (base units of the fee's denomination). */
  maxSponsoredFee: bigint
  /** The node's daily budget (base units) and count of sponsored creations. */
  dailyBudget: bigint
  perDay: number
  /** Per client (IPv4 address or IPv6 /64) and per IPv6 /48 network, for bare `create_account`s. */
  perClientPerDay: number
  perNetworkPerDay: number
  /** `fund { create }`'s own allowance per client and network. */
  createPerClientPerDay: number
  createPerNetworkPerDay: number
  /** Below this relayer balance (base units of the fee's denomination) only fee-bearing work and ZK actions are relayed. */
  balanceFloor: bigint
  /** Fee-less relays (`header_*`, `lineage_audit`, `exit_lock`, `apply_pending`) per client and UTC day, and node-wide per day. */
  feelessPerClientPerDay: number
  feelessPerDay: number
  maxClients?: number
}

export const DEFAULT_SPONSORSHIP: SponsorshipPolicy = {
  maxSponsoredFee: 10_000_000n, dailyBudget: 2_000_000_000n, perDay: 500, perClientPerDay: 10, perNetworkPerDay: 20,
  createPerClientPerDay: 10, createPerNetworkPerDay: 40, balanceFloor: 2_000_000_000n, feelessPerClientPerDay: 50, feelessPerDay: 5_000,
}

/** The messages a client sends without a proof and without a fee (#48): quota'd. */
export const FEELESS_VARIANTS = new Set(['header_commit', 'header_reveal', 'lineage_audit', 'exit_lock', 'apply_pending'])

export type SponsorshipRefusal = { status: number; code: string; kind: string; retryAfter: number }
export type SponsorshipGrant = { commit(): void; giveBack(): void }

export type Sponsorship = {
  /**
   * Whether this node sponsors one more creation of `kind` for `client` at `fee`, with the relayer at `balance`: the fee within the cap, the
   * day's budget and count, the client's and its network's bucket, the balance above the floor after paying. The grant counts at once
   * (`take`), and `giveBack` returns it when nothing was sent.
   */
  sponsor(kind: 'create_account' | 'fund_create', client: string, fee: Coin, balance: bigint): SponsorshipRefusal | SponsorshipGrant
  /** Whether a fee-less relay of `count` messages for `client` is within the quotas; the grant counts at once. */
  feeless(client: string, count: number, balance: bigint): SponsorshipRefusal | SponsorshipGrant
  /** Whether the relayer balance is below the floor (the hold queue's re-check). */
  belowFloor(balance: bigint, cost?: bigint): boolean
  status(): { day: number; sponsored: number; spent: string; feeless: number; policy: { max_sponsored_fee: string; daily_budget: string; per_day: number; balance_floor: string; feeless_per_day: number } }
  rollover(): void
}

type Journal = { version: 1; day: number; sponsored: number; spent: string; feeless: number }
const DAY_MS = 86_400_000

export const createSponsorship = (options: {
  policy?: Partial<SponsorshipPolicy>
  journalPath?: string
  clock?: () => number
  random?: (size: number) => Buffer
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): Sponsorship => {
  const policy: SponsorshipPolicy = { ...DEFAULT_SPONSORSHIP, ...options.policy }
  const clock = options.clock ?? Date.now
  const metrics = options.metrics ?? noRelayMetrics
  const log = options.log ?? (() => undefined)
  for (const [name, value] of [['perDay', policy.perDay], ['perClientPerDay', policy.perClientPerDay], ['perNetworkPerDay', policy.perNetworkPerDay],
    ['createPerClientPerDay', policy.createPerClientPerDay], ['createPerNetworkPerDay', policy.createPerNetworkPerDay], ['feelessPerClientPerDay', policy.feelessPerClientPerDay],
    ['feelessPerDay', policy.feelessPerDay]] as Array<[string, number]>) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 10_000) throw new Error(`Invalid sponsorship policy: ${name}`)
  }
  if (policy.maxSponsoredFee < 1n || policy.dailyBudget < policy.maxSponsoredFee || policy.balanceFloor < 0n || policy.perNetworkPerDay < policy.perClientPerDay ||
      policy.createPerNetworkPerDay < policy.createPerClientPerDay) throw new Error('Invalid sponsorship policy')
  const buckets = {
    create_account: createDailyClientAllowance({ perDay: policy.perClientPerDay, perNetworkPerDay: policy.perNetworkPerDay, ...(policy.maxClients ? { maxClients: policy.maxClients } : {}), clock, ...(options.random ? { random: options.random } : {}) }),
    fund_create: createDailyClientAllowance({ perDay: policy.createPerClientPerDay, perNetworkPerDay: policy.createPerNetworkPerDay, ...(policy.maxClients ? { maxClients: policy.maxClients } : {}), clock, ...(options.random ? { random: options.random } : {}) }),
    feeless: createDailyClientAllowance({ perDay: policy.feelessPerClientPerDay, perNetworkPerDay: Math.min(10_000, policy.feelessPerClientPerDay * 4), ...(policy.maxClients ? { maxClients: policy.maxClients } : {}), clock, ...(options.random ? { random: options.random } : {}) }),
  }
  const dayOf = (at: number) => Math.floor(at / DAY_MS)
  let journal: Journal = { version: 1, day: dayOf(clock()), sponsored: 0, spent: '0', feeless: 0 }
  let warnedWrite = -Infinity
  let warnedHalf = -1
  const load = () => {
    if (!options.journalPath || !existsSync(options.journalPath)) return
    try {
      const parsed = JSON.parse(readFileSync(options.journalPath, 'utf8')) as Journal
      if (parsed.version !== 1 || !Number.isSafeInteger(parsed.day) || !Number.isSafeInteger(parsed.sponsored) || parsed.sponsored < 0 ||
          typeof parsed.spent !== 'string' || !/^\d{1,39}$/.test(parsed.spent) || !Number.isSafeInteger(parsed.feeless) || parsed.feeless < 0) throw new Error('not this journal')
      // An earlier day's counts are over; a later day's (a clock that went back) still count today.
      if (parsed.day >= journal.day) journal = parsed
    } catch (_error) {
      metrics.count('hops.sponsorship.journal_unreadable')
      log('HOPS node: the sponsorship journal could not be read; starting the day empty')
    }
  }
  const persist = () => {
    if (!options.journalPath) return
    const temporary = `${options.journalPath}.${process.pid}.tmp`
    try {
      mkdirSync(dirname(options.journalPath), { recursive: true })
      rmSync(temporary, { force: true })
      const descriptor = openSync(temporary, 'wx', 0o600)
      try {
        writeFileSync(descriptor, JSON.stringify(journal))
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
      renameSync(temporary, options.journalPath)
    } catch (_error) {
      rmSync(temporary, { force: true })
      metrics.count('hops.sponsorship.journal_write_failed')
      if (clock() - warnedWrite >= 3_600_000) {
        warnedWrite = clock()
        log('HOPS node: the sponsorship journal could not be written; the counts serve from memory meanwhile')
      }
    }
  }
  const rollover = () => {
    const today = dayOf(clock())
    if (today > journal.day) {
      journal = { version: 1, day: today, sponsored: 0, spent: '0', feeless: 0 }
      persist()
    }
    for (const bucket of Object.values(buckets)) bucket.rollover()
  }
  const secondsUntilTomorrow = () => Math.max(1, Math.ceil(((dayOf(clock()) + 1) * DAY_MS - clock()) / 1_000))
  load()
  metrics.gauge('hops.sponsorship.sponsored_today', () => journal.sponsored)
  metrics.gauge('hops.sponsorship.feeless_today', () => journal.feeless)
  metrics.gauge('hops.sponsorship.spent_today', () => Number(journal.spent))
  const refuse = (status: number, code: string, kind: string, retryAfter = secondsUntilTomorrow()): SponsorshipRefusal => {
    metrics.count(`hops.sponsorship.refused.${kind}`)
    return { status, code, kind, retryAfter }
  }
  const belowFloor = (balance: bigint, cost = 0n) => balance - cost < policy.balanceFloor
  const warnHalf = () => {
    const spent = BigInt(journal.spent)
    if (warnedHalf !== journal.day && (journal.sponsored * 2 >= policy.perDay || spent * 2n >= policy.dailyBudget)) {
      warnedHalf = journal.day
      log(`HOPS node: half of today's sponsorship budget is used (${journal.sponsored}/${policy.perDay} creations, ${spent}/${policy.dailyBudget} base units)`)
    }
  }
  return {
    sponsor(kind, client, fee, balance) {
      rollover()
      const amount = BigInt(fee.amount)
      if (amount > policy.maxSponsoredFee) return refuse(503, 'SPONSORSHIP_PAUSED', 'fee_above_cap', 3_600)
      if (belowFloor(balance, amount)) return refuse(503, 'SPONSORSHIP_PAUSED', 'balance_floor', 3_600)
      const spent = BigInt(journal.spent)
      if (journal.sponsored >= policy.perDay || spent + amount > policy.dailyBudget) return refuse(429, 'SPONSORSHIP_LIMIT', 'budget')
      const bucket = buckets[kind]
      const refusal = bucket.refusal(client)
      if (refusal) return refuse(429, 'SPONSORSHIP_LIMIT', refusal.reason === 'network' ? 'network' : refusal.reason === 'full' ? 'table_full' : 'client', refusal.retryAfterSeconds)
      const give = bucket.take(client)
      const day = journal.day
      journal.sponsored++
      journal.spent = (spent + amount).toString()
      persist()
      metrics.count(`hops.sponsorship.granted.${kind}`)
      warnHalf()
      let returned = false
      return {
        commit: () => undefined,
        giveBack: () => {
          if (returned) return
          returned = true
          give()
          if (journal.day !== day) return
          journal.sponsored = Math.max(0, journal.sponsored - 1)
          const now = BigInt(journal.spent)
          journal.spent = (now > amount ? now - amount : 0n).toString()
          persist()
        },
      }
    },
    feeless(client, count, balance) {
      rollover()
      if (belowFloor(balance)) return refuse(503, 'RELAY_UNAVAILABLE', 'balance_floor', 3_600)
      if (journal.feeless + count > policy.feelessPerDay) return refuse(429, 'RELAY_QUOTA', 'feeless_budget')
      const bucket = buckets.feeless
      const refusal = bucket.refusal(client)
      if (refusal) return refuse(429, 'RELAY_QUOTA', refusal.reason === 'network' ? 'network' : refusal.reason === 'full' ? 'table_full' : 'client', refusal.retryAfterSeconds)
      const give = bucket.take(client)
      const day = journal.day
      journal.feeless += count
      persist()
      metrics.count('hops.relay.feeless', count)
      let returned = false
      return {
        commit: () => undefined,
        giveBack: () => {
          if (returned) return
          returned = true
          give()
          if (journal.day !== day) return
          journal.feeless = Math.max(0, journal.feeless - count)
          persist()
        },
      }
    },
    belowFloor,
    status: () => ({
      day: journal.day, sponsored: journal.sponsored, spent: journal.spent, feeless: journal.feeless,
      policy: { max_sponsored_fee: policy.maxSponsoredFee.toString(), daily_budget: policy.dailyBudget.toString(), per_day: policy.perDay, balance_floor: policy.balanceFloor.toString(), feeless_per_day: policy.feelessPerDay },
    }),
    rollover,
  }
}
