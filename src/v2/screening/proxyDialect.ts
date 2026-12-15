/**
 * The proxy's own names as the funding-source accounting reads them (fundingSources.ts, shieldSenders.ts): which events
 * and messages are a Spending account's own call, a return into the Reserve, and the Reserve's payouts to an account.
 * One node process serves one proxy, so the dialect is a process setting: the K contract's names unless the HOPS Strict
 * node selects its own at start (src/hops/node/service.ts). The rules that use them are unchanged: Strict keeps today's
 * own-funds accounting (bunker/12-strict-spec.md §8.2) and changes only the names it reads.
 *
 * Strict names (spec §6.6, §6.8; WP-C's freeze 3): the proxy's own events, which wasmd writes as `wasm-<name>` events with
 * the contract's address. `hops_spend` with `kind` `fund` is the Reserve's funding of an account, `slow_release` and
 * `veto_home` other payouts of an owner's notes to it, `hops_queue_paid` a queued payout; `hops_account_call` and
 * `hops_agent` the account's own calls (`account_call`, `agent_execute`, each naming `account`); `hops_return` a return
 * (`return { account }`). A refund of a rejected pending return is none of these: it stays foreign.
 *
 * Pass 14 (errata E-51, decisions D1 and D11): in the Strict dialect a Reserve payout into an account is the account's own money
 * only with the owner's consent on the event. `hops_spend#fund` carries `consent` (`owner`: the owner's signed consent, `create`:
 * the fund created the account and its safe key signed this fund's notes, spec row 26f, errata E-77 (2), so a stranger's note cannot carry a
 * copy of the proof; `none`: the DAO's `account_funding = open` let a stranger fund it), `hops_spend#slow_release` and
 * every `hops_queue_paid` carry it too (a redirected item carries `none`; a veto home never carries `owner`). The accounting records
 * such an event as `action[#kind]@consent` and reads only `@owner` and `@create` as own; a `fund` with `none` is the foreign class
 * `unconsented_funding`, every other Reserve payout `reserve_withdrawal`. A queued item keeps its consent, so the instalments of a queued
 * `fund { create }` carry `create` and are own too (pass 14 review). The K dialect is unchanged (the K contract is live and audited).
 *
 * Per credit (pass 14 review): one message can pay several accounts, or one account several times (a `queue_release` crank pays up to 30
 * items, a batch several actions), with different consents. The Strict dialect therefore reads each credit's own payout event, never the
 * message's: every payout event that moved coins in the message (`hops_spend` with `lane = instant`, every `hops_queue_paid`) is recorded
 * once more as `contract#action[#kind][@consent]>recipient#n`, n counting that recipient's payouts in the message in event order. The
 * proxy sends each payout's coins in the same order (one bank send per payout, sub-messages in order), so the n-th transfer from the
 * proxy to an account pairs with its n-th payout event (`reserveCreditOf`).
 *
 * Errata E-67 (pass 16): a pending entry is also refunded inside another action's message (cause `evicted`: the owner's FAST spend,
 * fund, merge or SLOW request takes the change commitment a pending deposit or return held) and so beside that message's payouts, to the
 * entry's `source` (a Spending account for a pending return). The refund (`pending_deposit_refunded`, every cause) is recorded as a payout
 * to its source like the others, keyed `pending_deposit_refunded#<cause>`, and is never own value; a message that refunds an account is
 * never paired by order for that account: each of its credits there is own only as far as every payout to it in the message is, so a
 * refund is never read as the owner's consented funding beside it.
 */
export type ProxyDialect = {
  name: 'k' | 'strict'
  events: {
    /** Whether the names are the contract's own events (`wasm-<name>`) rather than the `action` of its `wasm` event. */
    customEvents: boolean
    /** wasm `action`s of a message that ran a Spending account's own call. */
    ownCall: readonly string[]
    /** wasm `action`s of a message that returned an account's value into the Reserve. */
    returnToReserve: readonly string[]
    /** wasm `action`s whose kind attribute is recorded with them (`action#kind`). */
    kindAttribute: Readonly<Record<string, string>>
    /** wasm `action`s whose consent attribute is recorded with them (`action[#kind]@consent`; errata E-51). */
    consentAttribute: Readonly<Record<string, string>>
    /** `action`, `action#kind` or `action[#kind]@consent` keys of the Reserve's funding of an account (own value). */
    funding: readonly string[]
    /** ... and of other payouts of a Reserve note to an account that count as own value too (K: a payment between users; Strict: consented). */
    withdrawal: readonly string[]
    /** ... and of a Reserve funding of an account that nobody consented to (foreign: `unconsented_funding`); none in K. */
    unconsentedFunding: readonly string[]
    /** Errata E-67: the proxy's refunds of pending entries, by event name, with the attribute that names the payee (Strict: `source`). */
    refunds: Readonly<Record<string, string>>
  }
  messages: {
    /** Execute messages that run an account's calls, and the field that names the account. */
    call: ReadonlyArray<{ name: string; account: string }>
    /** Execute messages that return an account's value into the Reserve. */
    returnToReserve: ReadonlyArray<{ name: string; account: string }>
  }
  /** The proxy query that says whether an address is one of its Spending accounts. */
  accountQuery(address: string): Record<string, unknown>
  accountRegistered(answer: unknown): boolean | undefined
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export const K_DIALECT: ProxyDialect = {
  name: 'k',
  events: {
    customEvents: false,
    ownCall: ['call_subwallet'],
    returnToReserve: ['shield_from_subwallet'],
    kindAttribute: { reserve_transfer: 'action_kind' },
    consentAttribute: {},
    funding: ['reserve_transfer#2'],
    withdrawal: ['reserve_transfer#1'],
    unconsentedFunding: [],
    refunds: {},
  },
  messages: {
    call: [{ name: 'call_subwallet', account: 'subwallet' }],
    returnToReserve: [{ name: 'shield_from_subwallet', account: 'subwallet' }],
  },
  accountQuery: address => ({ is_subwallet: { address } }),
  accountRegistered: answer => (record(answer) && typeof answer.registered === 'boolean' ? answer.registered : undefined),
}

export const STRICT_DIALECT: ProxyDialect = {
  name: 'strict',
  events: {
    customEvents: true,
    ownCall: ['hops_account_call', 'hops_agent'],
    returnToReserve: ['hops_return'],
    // REVIEW1-node: a return's `leaf` (own, screened, none) is recorded with it too (fundingSources.ts `returnLeafOf`).
    kindAttribute: { hops_spend: 'kind', hops_return: 'leaf' },
    consentAttribute: { hops_spend: 'consent', hops_queue_paid: 'consent' },
    // E-51: own only with the owner's consent, or the account's creation in the fund, over whose notes its safe key signed (row 26f, E-77 (2)); a veto home never counts.
    funding: ['hops_spend#fund@owner', 'hops_spend#fund@create'],
    // A queued item keeps its consent: the instalments of a queued `fund { create }` carry `create` (pass 14 review).
    withdrawal: ['hops_spend#slow_release@owner', 'hops_queue_paid@owner', 'hops_queue_paid@create'],
    unconsentedFunding: ['hops_spend#fund'],
    // E-52, E-67: cancelled, rejected, refunded by the rescue build, or evicted by the owner's change note; paid back to its source.
    refunds: { pending_deposit_refunded: 'source' },
  },
  messages: {
    call: [{ name: 'account_call', account: 'account' }, { name: 'agent_execute', account: 'account' }],
    returnToReserve: [{ name: 'return', account: 'account' }],
  },
  // `account {address}` answers the record or null (WP-C's `Option<AccountResponse>`).
  accountQuery: address => ({ account: { address } }),
  accountRegistered: answer => (answer === null ? false : record(answer) ? true : undefined),
}

let current: ProxyDialect = K_DIALECT

export const proxyDialect = (): ProxyDialect => current

/** Selects the dialect for this process (the Strict node at start; tests around a case). */
export const useProxyDialect = (dialect: ProxyDialect): void => {
  current = dialect
}

/**
 * The action one event names for this dialect: the `action` attribute of a contract's `wasm` event, or (a dialect of custom
 * events) the name of a contract's own event `wasm-<name>`. Undefined for any other event.
 */
export const wasmEventAction = (type: string, attribute: (key: string) => string | undefined): string | undefined => {
  if (type === 'wasm') return attribute('action')
  if (current.events.customEvents && type.length > 5 && type.startsWith('wasm-')) return type.slice(5)
  return undefined
}

/** Whether the recorded wasm actions of one message (`contract#action[#kind]`) include one of these keys for `contract`. */
export const hasAction = (wasm: ReadonlySet<string>, contract: string, keys: readonly string[]): boolean =>
  keys.some(key => wasm.has(`${contract}#${key}`))

/** The class of a Reserve credit to an account: own value (`funding`, `withdrawal`), a funding nobody consented to, or another payout. */
export type ReserveCreditClass = { funding?: true; withdrawal?: true; unconsented?: true }

/**
 * Errata E-51 (pass 14 review): the per-credit key of one payout event in a message (`proxyDialect.ts` header): `key` is the dialect
 * key `action[#kind][@consent]`, `n` the number of this recipient's payouts recorded before it in the same message.
 */
export const payoutKey = (contract: string, key: string, recipient: string, n: number): string => `${contract}#${key}>${recipient}#${n}`

/** Whether a proxy event moved coins to its `recipient` in this message (a Reserve payout, not a queued one). */
export const paysInMessage = (action: string, attribute: (key: string) => string | undefined): boolean =>
  attribute('recipient') !== undefined && (action === 'hops_queue_paid' || attribute('lane') === 'instant')

/**
 * Errata E-67: a refund of a pending entry this event records, if it is one: the dialect key (`pending_deposit_refunded#<cause>`) and its
 * payee. The cause is kept as written when it is one of the proxy's four, else `unknown`.
 */
export const refundOf = (action: string, attribute: (key: string) => string | undefined): { key: string; recipient: string } | undefined => {
  const payee = current.events.refunds[action]
  const recipient = payee !== undefined ? attribute(payee) : undefined
  if (recipient === undefined) return undefined
  const cause = attribute('cause')
  return { key: `${action}#${cause === 'cancelled' || cause === 'rejected' || cause === 'rescue' || cause === 'evicted' ? cause : 'unknown'}`, recipient }
}

const isRefundKey = (key: string): boolean => Object.keys(current.events.refunds).some(action => key.startsWith(`${action}#`))

type Credit = 'funding' | 'withdrawal' | 'unconsented' | 'other'

const creditOfKey = (key: string): Credit => {
  const events = current.events
  if (events.funding.includes(key)) return 'funding'
  if (events.withdrawal.includes(key)) return 'withdrawal'
  if (events.unconsentedFunding.includes(key.split('@')[0])) return 'unconsented'
  return 'other'
}

const asClass = (credit: Credit): ReserveCreditClass =>
  credit === 'funding' ? { funding: true } : credit === 'withdrawal' ? { withdrawal: true } : credit === 'unconsented' ? { unconsented: true } : {}

/**
 * The class of the credit of one transfer from the proxy (`contract`) to an account (`recipient`). K (a dialect without consent keys)
 * keeps the message-wide rule. Strict reads the payout event this transfer pairs with: the `ordinal`-th of the `count` transfers from the
 * proxy to the recipient in the message, when the message is indexed (`paired`) and its payout events to the recipient are exactly
 * `count`. Otherwise (a payout event whose coins did not move, a transaction without message indices) the credit is own only when every
 * payout to the recipient in the message is own, unconsented when any is an unconsented funding, else another payout: never more own
 * than the least own payout that could be this one.
 */
export const reserveCreditOf = (wasm: ReadonlySet<string>, contract: string, recipient: string, ordinal: number, count: number,
  paired: boolean): ReserveCreditClass => {
  const events = current.events
  if (Object.keys(events.consentAttribute).length === 0) {
    return hasAction(wasm, contract, events.funding) ? { funding: true }
      : hasAction(wasm, contract, events.withdrawal) ? { withdrawal: true }
        : hasAction(wasm, contract, events.unconsentedFunding) ? { unconsented: true } : {}
  }
  const prefix = `${contract}#`
  const marker = `>${recipient}#`
  const found: Array<{ n: number; credit: Credit }> = []
  let refunded = false
  for (const key of wasm) {
    if (!key.startsWith(prefix)) continue
    const at = key.lastIndexOf(marker)
    if (at < 0) continue
    const n = Number(key.slice(at + marker.length))
    if (!Number.isSafeInteger(n) || n < 0) continue
    const dialectKey = key.slice(prefix.length, at)
    if (isRefundKey(dialectKey)) refunded = true
    found.push({ n, credit: creditOfKey(dialectKey) })
  }
  // E-67: never paired by order where the message refunded this recipient (an eviction's refund sits beside the action's own payouts).
  if (paired && !refunded && found.length === count && new Set(found.map(item => item.n)).size === count) {
    const own = found.find(item => item.n === ordinal)
    if (own) return asClass(own.credit)
  }
  if (found.length === 0) return {}
  if (found.every(item => item.credit === 'funding')) return { funding: true }
  if (found.every(item => item.credit === 'funding' || item.credit === 'withdrawal')) return { withdrawal: true }
  return found.some(item => item.credit === 'unconsented') ? { unconsented: true } : {}
}
