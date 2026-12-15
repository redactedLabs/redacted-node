import { createHmac, randomBytes } from 'node:crypto'

import { noRelayMetrics, V2RelayMetrics } from '../../v2/metrics'
import { OwnReturnsReading, SlotCoin, slotTotals } from './ownFunds'

/**
 * WH-H17 H14: the return leaves this node granted (an own-funds leaf, `attestReturn`, or a screened one, `issueScreenedReturn`) that no
 * return of the account used before the leaf expired. The client asks for a leaf just before it sends the return, so a granted leaf the
 * chain never saw is a return that failed or was never sent: the node counts it and logs it, for the operator to compare with the proxy's
 * `hops_return` events (the counters `hops.attest.return.granted` against the returns on chain, VERIFY2 and REVIEW-node). It decides
 * nothing: no leaf is refused because of it.
 *
 * Each grant is kept (at most GRANT_WATCH_MAX, the oldest dropped and counted) until the chain is GRANT_WATCH_SETTLE_BLOCKS past its expiry;
 * then the account's debits to the Reserve (the same replay that admits a queued own return, E-90: `OwnFundsSource.returns`) decide it:
 * seen when, between the reading the grant was made on and the expiry, the account paid the Reserve at least the leaf's coins in each of
 * its denominations (a return counting for the latest grant made before it, `grantSeen`); else unseen. A reading that is not consistent or not yet past the expiry waits for the next check, at most
 * GRANT_WATCH_MAX_TRIES times (then `undecided`). The log names the account by a tag only, never by its address: an HMAC of the address
 * under a random key this watch makes and never stores or logs (REVIEW2-node L2: a plain hash of the address was reversible against the
 * proxy's public account list). The same account has the same tag while the process runs; after a restart, a new one.
 *
 * Counters (`hops.attest.grant_watch.*`): `seen.<kind>`, `unseen.<kind>`, `undecided.<kind>`, `dropped` (beyond the bound), `read_failed`.
 */
export const GRANT_WATCH_MAX = 10_000
export const GRANT_WATCH_SETTLE_BLOCKS = 2
export const GRANT_WATCH_MAX_TRIES = 5

export type GrantKind = 'own' | 'screened'
export type Grant = { account: string; kind: GrantKind; slots: readonly SlotCoin[]; height: number; expiry: number }

export type GrantWatch = {
  /** A leaf this node just granted. */
  granted(grant: Grant): void
  /** Decide the grants whose expiry the chain at `tip` is past (one reading per account and check). */
  check(tip: number): Promise<void>
  /** The grants still waiting. */
  size(): number
}

/**
 * Whether the account paid the Reserve the leaf's coins between the reading the grant was made on and its expiry. A return uses the leaf
 * its client asked for just before it, so a debit counts for the latest of the account's watched grants (`grants`, this one among them)
 * made before it and not expired at it: two leaves of one account are never both seen by one return.
 */
export const grantSeen = (grant: Grant, reading: OwnReturnsReading, grants: readonly Grant[] = [grant]): boolean => {
  const paid = new Map<string, bigint>()
  for (const debit of reading.debits) {
    if (debit.height <= grant.height || debit.height > grant.expiry) continue
    const later = grants.some(other => other !== grant && other.height > grant.height && other.height < debit.height && debit.height <= other.expiry)
    if (!later) paid.set(debit.denom, (paid.get(debit.denom) ?? 0n) + debit.amount)
  }
  return slotTotals([...grant.slots]).every(coin => (paid.get(coin.denom) ?? 0n) >= coin.amount)
}

export const createGrantWatch = (deps: {
  returns: (account: string) => Promise<OwnReturnsReading>
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  max?: number
}): GrantWatch => {
  const metrics = deps.metrics ?? noRelayMetrics
  const count = (name: string) => metrics.count(`hops.attest.grant_watch.${name}`)
  const max = deps.max ?? GRANT_WATCH_MAX
  const pending: Array<Grant & { tries: number }> = []
  let checking: Promise<void> | undefined
  /** REVIEW2-node L2: the log's account tag, under a key of this watch's own (never stored, never logged). */
  const tagKey = randomBytes(32)
  const tag = (account: string): string => createHmac('sha256', tagKey).update(account).digest('hex').slice(0, 12)
  return {
    granted(grant) {
      pending.push({ ...grant, slots: grant.slots.map(slot => ({ denom: slot.denom, amount: slot.amount })), tries: 0 })
      while (pending.length > max) {
        pending.shift()
        count('dropped')
      }
    },
    check(tip) {
      checking ??= (async () => {
        const due = pending.filter(grant => grant.expiry + GRANT_WATCH_SETTLE_BLOCKS <= tip)
        const readings = new Map<string, Promise<OwnReturnsReading | undefined>>()
        for (const grant of due) {
          let read = readings.get(grant.account)
          if (!read) {
            read = deps.returns(grant.account).catch(() => {
              count('read_failed')
              return undefined
            })
            readings.set(grant.account, read)
          }
          const reading = await read
          let verdict: 'seen' | 'unseen' | 'undecided' | undefined
          if (reading && reading.consistent && reading.height >= grant.expiry) {
            verdict = grantSeen(grant, reading, pending.filter(other => other.account === grant.account)) ? 'seen' : 'unseen'
          }
          else if (++grant.tries >= GRANT_WATCH_MAX_TRIES) verdict = 'undecided'
          if (!verdict) continue
          pending.splice(pending.indexOf(grant), 1)
          count(`${verdict}.${grant.kind}`)
          if (verdict !== 'seen') {
            deps.log?.(`hops attest: ${grant.kind === 'own' ? 'an own' : 'a screened'} return leaf granted at ${grant.height} (expiry ${grant.expiry}) was ${verdict === 'unseen' ? 'never used on chain' : 'not decided'}: account ${tag(grant.account)}, ${slotTotals([...grant.slots]).map(coin => coin.denom).join(', ')}`)
          }
        }
      })().finally(() => { checking = undefined })
      return checking
    },
    size: () => pending.length,
  }
}
