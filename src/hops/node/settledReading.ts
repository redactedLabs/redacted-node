import { noRelayMetrics, V2RelayMetrics } from '../../v2/metrics'
import { V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { HopsChain } from './chain'
import { AccountRecord, parseAccount } from './chainTypes'
import { OwnFundsSource } from './ownFunds'

/**
 * A return's attestation rests on a reading that holds the account's last action (owner 9.11., mainnet).
 *
 * The accounting reads a Spending account's history a couple of blocks behind the chain's tip (fundingSources.ts: the transaction index
 * trails block commits), while the attest endpoints check the request against the tip: the account's current nonce and its balance now.
 * A return asked for within those blocks of the account's last action was therefore decided on a reading that did not hold that action:
 *
 * - What the action brought was not in it. On mainnet (9.11., blocks 28605011 and 28605050) the coins of a borrow and of a swap were
 *   asked back one block after the call; the reading ended two blocks before it, knew no such coin, and the node answered
 *   `NOT_OWN_FUNDS` (`not_own_funds`) and then `SCREENED_RETURN_REFUSED` (`sources_flagged`): final-looking refusals of money the same
 *   reading attests as the account's own two blocks later. The returns went without a leaf and waited the unattested window.
 * - What the action spent was still in it. A call that sent the account's own coins away left the reading's own value as it was for
 *   two blocks, and a return of other coins of that denomination (someone else's, paid in before) asked for in that time would have
 *   been attested as own. The K node closed this with the shield's root (`requireRoot`: the account's previous action must be in the
 *   reading, "or its debits are missing from it"); a Strict return has no root, and the nonce stands in its place here.
 *
 * The rule: a reading is used when nothing of the account moved between its height and the tip (the same account record in the proxy,
 * every field of it, and the same bank balances, every denomination), or when it reaches the tip the request arrived at. Otherwise the reading is taken
 * again, a block later, until it does: two blocks at most, then `503` `reading_in_progress` with a short `Retry-After` (a client asks
 * again; it never takes that for a refusal). The record moves with every message of the account that the proxy runs (its nonce with a
 * signed one, its used slots with a return by standing order), and nothing but those and THORChain's swap queue (held back while a swap
 * runs, holdBack.ts) debits it: an equal record and equal balances mean the reading's own value is still there. Someone else's payment after the request arrived only ends the wait at the request's tip; it never blocks an
 * attestation (no dust griefing), and it is not in the reading, so it is not attested either.
 *
 * Counters (`hops.attest.reading.*`): `waited` (a reading was behind the account and was taken again), `caught_up` (it then held the
 * account's last action), `behind` (it did not within the wait: 503), `unavailable` (the chain could not be asked).
 */
export type SettledChain = Pick<HopsChain, 'height' | 'balancesAt' | 'queryAt'>

/** How long a request waits for a reading to reach the account's last action: two blocks and the reading itself. */
export const DEFAULT_SETTLE_WAIT_MS = 20_000
/** The pause before a reading is taken again. */
export const DEFAULT_SETTLE_POLL_MS = 1_000
/** `Retry-After` of a reading still behind after the wait (the next block). */
export const SETTLE_RETRY_SECONDS = 3

/** Every field of the account's record, in a fixed order: two records are the same account state exactly when these are equal. */
const recordKey = (record: AccountRecord): string =>
  JSON.stringify(Object.keys(record).sort().map(key => [key, String((record as unknown as Record<string, unknown>)[key])]))

export type Settle = <T extends { height: number }>(account: string, read: () => Promise<T>) => Promise<T>

export const createSettledReading = (config: {
  chain: SettledChain
  maxWaitMs?: number
  pollMs?: number
  metrics?: V2RelayMetrics
  clock?: () => number
  sleep?: (ms: number) => Promise<void>
}): Settle => {
  const maxWaitMs = config.maxWaitMs ?? DEFAULT_SETTLE_WAIT_MS
  const pollMs = config.pollMs ?? DEFAULT_SETTLE_POLL_MS
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 120_000 || !Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 60_000) {
    throw new Error('Invalid settled reading bounds')
  }
  const metrics = config.metrics ?? noRelayMetrics
  const clock = config.clock ?? Date.now
  const sleep = config.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const count = (name: string) => metrics.count(`hops.attest.reading.${name}`)

  /**
   * The account as the chain holds it at `height`: its whole record in the proxy (none before it exists) and its bank balances above
   * zero. The record, not the nonce alone: a return by standing order leaves the nonce where it is (errata E-67) and moves the slots
   * it used, and with someone else's payment of the same amount in the same blocks the nonce and the balances would both read equal
   * while the account's own coins had gone (the other session's review of 10.11., its finding H1).
   */
  const stateAt = async (account: string, height: number): Promise<{ record: string | undefined; balances: Map<string, bigint> }> => {
    const [answer, balances] = await Promise.all([config.chain.queryAt({ account: { address: account } }, height), config.chain.balancesAt(account, height)])
    return {
      record: answer === null || answer === undefined ? undefined : recordKey(parseAccount(answer)),
      balances: new Map([...balances].filter(([, amount]) => amount > 0n)),
    }
  }
  /** Whether nothing of the account moved between the two heights. */
  const unmoved = async (account: string, from: number, to: number): Promise<boolean> => {
    const [then, now] = await Promise.all([stateAt(account, from), stateAt(account, to)])
    if (then.record === undefined || then.record !== now.record || then.balances.size !== now.balances.size) return false
    for (const [denom, amount] of then.balances) if (now.balances.get(denom) !== amount) return false
    return true
  }
  const chainOr = async <T>(ask: () => Promise<T>): Promise<T> => {
    try {
      return await ask()
    } catch (_error) {
      count('unavailable')
      throw new V2ScreeningUnavailableError(10)
    }
  }

  return async (account, read) => {
    const started = clock()
    // The tip the request arrived at: a reading that reaches it holds everything the request can rest on.
    const arrived = await chainOr(() => config.chain.height())
    let waited = false
    for (;;) {
      const reading = await read()
      const settled = reading.height >= arrived || await chainOr(async () => {
        const tip = await config.chain.height()
        return reading.height >= tip || unmoved(account, reading.height, tip)
      })
      if (settled) {
        if (waited) count('caught_up')
        return reading
      }
      if (clock() - started >= maxWaitMs) {
        count('behind')
        throw new V2ScreeningUnavailableError(SETTLE_RETRY_SECONDS, 'reading_in_progress')
      }
      if (!waited) count('waited')
      waited = true
      await sleep(pollMs)
    }
  }
}

/** The own-funds source of `/attest/return`, read settled. */
export const settledOwnFunds = (source: OwnFundsSource, settle: Settle): OwnFundsSource => ({
  ...source,
  read: account => settle(account, () => source.read(account)),
})

/** The accounting of `/attest/screened-return`, read settled. */
export const settledAccounting = (accounting: Pick<ShieldAccounting, 'account'>, settle: Settle): Pick<ShieldAccounting, 'account'> => ({
  account: (subwallet, beforeScreening, options) => settle(subwallet, () => accounting.account(subwallet, beforeScreening, options)),
})
