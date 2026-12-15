import { BACKFILL_RETRY_SECONDS, V2HistoryNotIndexedError, V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { decideOwnFunds, OwnFundsDecision, OwnFundsReading, ReserveDebit } from '../../v2/screening/ownFunds'
import { StandingOrder } from './chainTypes'
import { ShieldAccounting } from '../../v2/screening/relayScreening'

/**
 * Own-funds accounting for return slots (spec §8.2, §6.6.6, §7.3). The rules are today's (`own_funds.rs`,
 * screening/ownFunds.ts): per Spending account and denomination, the value that came from the Reserve's funding and the
 * account's own actions, replayed in chain order, debits taking own value first; third-party inflows are never own. The
 * Strict change is what is attested: the slots of one `return` (k, inner, denomination, amount) for the account's
 * current nonce, instead of a shield's coins under a control nullifier and root. A return's slots together may carry at
 * most the own value of each denomination; anything else returns without an attestation and waits in the admission
 * window.
 *
 * The reading comes from the existing accounting of a full node or a light node with its trusted tracing RPC and
 * THORNode's pool prices (the 1 % cap): `ownFundsFromAccounting` adapts it. Its event dialect is the K contract's until
 * the Strict proxy's events are frozen (§6.8: `hops_spend` with `kind: fund` is the Reserve's funding of an account,
 * `hops_account_call` and `hops_agent` its own calls, `hops_return` its returns).
 */
export interface OwnFundsSource {
  /** The account's own value per denomination at the reading's height; throws the screening errors of the accounting. */
  read(account: string): Promise<OwnFundsReading>
  /** Whether the address is a Spending account of this proxy (asked before anything is screened). */
  isAccount?(address: string): Promise<boolean>
  /**
   * Errata E-90 (X1): what the account paid the Reserve, coin by coin in chain order, with how much of each the replay took from its own
   * value, at the reading's height. Absent: this node signs no own-return admission leaf.
   */
  returns?(account: string): Promise<OwnReturnsReading>
}

/** Errata E-90: the account's debits to the Reserve as one reading replayed them; nothing of it counts unless `consistent`. */
export type OwnReturnsReading = { height: number; consistent: boolean; debits: ReserveDebit[] }

export const ownFundsFromAccounting = (accounting: ShieldAccounting): OwnFundsSource => ({
  read: async account => {
    const result = await accounting.account(account, undefined, { ownFunds: true })
    if (!result.ownFunds) throw new V2ScreeningUnavailableError()
    return result.ownFunds
  },
  ...(accounting.isSubwallet ? { isAccount: (address: string) => accounting.isSubwallet!(address) } : {}),
  returns: async account => {
    const result = await accounting.account(account, undefined, { ownFunds: true, returnDebits: true })
    if (!result.ownFunds) throw new V2ScreeningUnavailableError()
    return { height: result.ownFunds.height, consistent: result.ownFunds.consistent === true, debits: result.ownFunds.reserveDebits ?? [] }
  },
})

/**
 * FINAL-GAP KI-N3: an own-funds source whose `history_not_indexed` (an account older than the node's chain, with no checkpoint in its
 * index) hands the account to the index's archive backfill (ownFundsIndex.ts `noteUnindexed`). When the backfill will read it, the 503
 * says so with Retry-After BACKFILL_RETRY_SECONDS (the same kind: a client keeps the coins in Spending and asks again, and then the
 * account has its own leaf here); otherwise it is the error as it was.
 */
export const withArchiveBackfill = (source: OwnFundsSource, noteUnindexed: (account: string) => boolean): OwnFundsSource => {
  const handed = async <T>(account: string, read: () => Promise<T>): Promise<T> => {
    try {
      return await read()
    } catch (error) {
      if (error instanceof V2ScreeningUnavailableError && error.kind === 'history_not_indexed' && noteUnindexed(account)) {
        throw new V2HistoryNotIndexedError(BACKFILL_RETRY_SECONDS, true)
      }
      throw error
    }
  }
  return {
    ...source,
    read: account => handed(account, () => source.read(account)),
    ...(source.returns ? { returns: (account: string) => handed(account, () => source.returns!(account)) } : {}),
  }
}

export type SlotCoin = { denom: string; amount: bigint }

/** The slots' coins summed per denomination, sorted by denomination: what the reading must cover. */
export const slotTotals = (slots: readonly SlotCoin[]): SlotCoin[] => {
  const totals = new Map<string, bigint>()
  for (const slot of slots) totals.set(slot.denom, (totals.get(slot.denom) ?? 0n) + slot.amount)
  return [...totals.entries()].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
    .map(([denom, amount]) => ({ denom, amount }))
}

/** Whether a return's slots are within the account's own value (today's decision on the per-denomination totals). */
export const decideSlotReturn = (reading: OwnFundsReading, slots: readonly SlotCoin[]): OwnFundsDecision =>
  decideOwnFunds(reading, slotTotals(slots))

/**
 * REVIEW1-node (own leaf twice): whether one of the account's standing orders can still run a return of one of these denominations (uses
 * left, not expired at `height`, a minimum in the denomination). An own-funds leaf is bound to the account's nonce and its slots only, and
 * a return by standing order leaves the nonce alone (errata E-67), so while such an order can run, a leaf granted now could be used after
 * the order's return took the same own value: two leaves at one nonce, or one leaf after a queued order return (X1), let one own value in
 * twice. An order is set and revoked only by a signed message, which moves the nonce, so an order that cannot run when the leaf is
 * granted cannot run while the leaf lives. `height` is the newest the node knows; an older one only counts more orders.
 */
export const orderCanReturn = (orders: readonly StandingOrder[], denoms: Iterable<string>, height: number): boolean => {
  const wanted = new Set(denoms)
  return orders.some(order => order.used < order.maxReturns && order.expiryHeight >= height && order.minAmounts.some(min => wanted.has(min.denom)))
}

/**
 * Errata E-90 (X1): whether a pending return entry of the account (its coin, queued at `height` as third-party money) left the account as
 * its own value. By the accounting's own rule a debit takes own value first. It is own when every coin of its denomination the account
 * paid the proxy in the entry's block came out of own value whole. REVIEW-node L1: the proxy pulls each slot of a return from the account
 * by its own transfer (`ReturnToProxy`, one coin each) and queues one entry per slot, so the entry's coin is one of the account's debits
 * to the proxy in that block of its denomination and amount; it is also own when every such debit of its amount came out of own value
 * whole (whichever of them is the entry's, it is own). So an own slot beside a stranger's in the same block or return is own on its own,
 * and of two slots of the same amount, one partly a stranger's, neither is where the reading cannot tell which is the entry's; FU-N8: where it
 * names each debit's slot (the `hops_return` event's slots, in transfer order), the entry's own slot (`inner`) decides alone. `not_seen`:
 * the reading does not hold the entry's coin (it stops before the block, or the account's index starts after it); the reading must be
 * consistent, or nothing is own: `inconsistent` (VERIFY2 L2) is a reading that does not end where the chain is (a debt left, balances
 * that differ), a fault of the reading and not a verdict on the money, so it is answered as transient (503) and asked again soon.
 *
 * REVIEW1-node (X1 after a standing order): the own value the replay gives the entry must not have left at once a second time. A debit
 * takes own value first, in chain order, so a later return of the same denomination that went in at once on an own-funds leaf granted
 * before the entry (a standing-order return leaves the nonce alone, errata E-67, so such a leaf stays valid after it) shows in the replay
 * as a debit that is not wholly own: it took the entry's own value. Admitting the entry as well would let that value in twice. So every
 * later debit of the denomination to the proxy (after the entry's first candidate in chain order, up to the reading's height) that did
 * not come out of own value whole and may have gone in on an own-funds leaf (its return's `leaf` is `own`, or the reading cannot tell) is
 * named (`later_not_own`): the entry is own only when each of them still waits in the admission queue as an entry of its own (attest.ts
 * `laterReturnsQueued`), which went in at once is not. A later return on a screened-return leaf or on none took no own value as own: the
 * node screened its coins, or they wait their window.
 */
export type PendingReturnVerdict =
  | { own: true }
  | { own: false; kind: 'not_own_funds' | 'not_seen' | 'inconsistent' }
  | { own: false; kind: 'later_not_own'; later: ReserveDebit[] }

export const decidePendingReturn = (reading: OwnReturnsReading, entry: { height: number; denom: string; amount: bigint; inner?: string }, proxy: string): PendingReturnVerdict => {
  if (!reading.consistent) return { own: false, kind: 'inconsistent' }
  if (reading.height < entry.height || entry.amount <= 0n) return { own: false, kind: 'not_seen' }
  const ofDenom = (debit: ReserveDebit) => debit.to === proxy && debit.denom === entry.denom
  const inBlock = reading.debits.filter(debit => debit.height === entry.height && ofDenom(debit))
  const whole = (debit: ReserveDebit) => debit.fromOwn === debit.amount
  const slots = inBlock.filter(debit => debit.amount === entry.amount)
  // FU-N8: the debit that paid the entry's own slot, where the reading names the slot (its inner): that one decides, whatever the other
  // slots of its amount are. Of two slots of one amount, one partly a stranger's, the own one is then own on its own.
  const named = entry.inner !== undefined ? slots.filter(debit => debit.inner === entry.inner) : []
  let candidates: ReserveDebit[]
  if (named.length === 1) {
    if (!whole(named[0])) return { own: false, kind: 'not_own_funds' }
    candidates = named
  } else if (slots.length > 0 && slots.every(whole)) candidates = slots
  else {
    const paid = inBlock.reduce((sum, debit) => sum + debit.amount, 0n)
    if (paid < entry.amount) return { own: false, kind: 'not_seen' }
    if (!inBlock.every(whole)) return { own: false, kind: 'not_own_funds' }
    candidates = inBlock
  }
  const first = reading.debits.indexOf(candidates[0])
  const asOwn = (debit: ReserveDebit) => debit.leaf !== 'screened' && debit.leaf !== 'none'
  const later = reading.debits.filter((debit, index) => index > first && ofDenom(debit) && !candidates.includes(debit) && !whole(debit) && asOwn(debit))
  return later.length > 0 ? { own: false, kind: 'later_not_own', later } : { own: true }
}
