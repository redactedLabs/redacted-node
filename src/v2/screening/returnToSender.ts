import { normalizeAddress } from './addresses'
import { V2ScreeningRefusedError, V2ScreeningUnavailableError } from './errors'
import { FundingFlow, isSecuredDenom, SecuredExit } from './fundingSources'
import { ExitOption, FlagEvidence, Screener } from './screener'
import { sameKeyFlagsOf, sameKeyTwinsOf, twinKey } from './twins'

/**
 * Value goes back to its sender (node pass J3, finding G6).
 *
 * A pay-in account (a sub-wallet) can hold a secured coin whose recorded Layer-1 sender is an address a list names: THORChain minted the coin
 * to the account and its `secured_asset_deposit` names the sender. The one action the account's owner has for it is "send back to sender",
 * a `SECURE-:ADDR` exit to exactly that address, and screening refuses every exit to a listed destination, so the value could never leave.
 * The owner's decision: the money goes back to its sender, no confiscation (the principle of the refund of a rejected deposit).
 *
 * A relay to a destination a list names is relayed when ALL of these hold:
 *
 * 1. It is one sub-wallet exit of a secured coin (`SECURE-:ADDR` of an `asset.secured` coin) and nothing else: one message, one call, no other
 *    recipient (targets.ts `securedReturn`). Anything else keeps the ordinary refusal.
 * 2. The destination is a recorded Layer-1 sender of that coin in the sub-wallet's own funding reading: THORNode's record of a deposit of
 *    this very asset (`secured_asset_deposit`: `asset_address` on the coin's own chain) credited it, in the same denomination.
 * 3. The amount is at most what that sender paid in, less what the sub-wallet already sent back to it (THORNode's `secured_asset_withdraw`
 *    records of the sub-wallet, to that address, of that coin). The reading holds the control note's root first: the sub-wallet's previous
 *    action, which may have been a return, is in it.
 * 4. A sanctions source does not list the address (OFAC, EU, UK, the sanctions oracles: `listingFrom`), unless the operator set
 *    `REDACTED_RETURN_TO_SANCTIONED_SENDER=1` (default off: an operator may not be allowed to send to a sanctioned party). A listing whose source
 *    cannot be told (no reference, a reference this reads no sources from, one cut at its bound, or only a same-key derivation) counts as a
 *    sanctions listing.
 *
 * A refusal is the ordinary `403 SCREENING_REFUSED` (`kind: flagged`): the client learns nothing about the lists from it. `GET /shieldable`
 * says beforehand, per recorded sender of a held-back coin, what would pass (`return_to_sender`), so that the client shows the button only then.
 */

/** Why a return to a recorded sender is not relayed (a fixed list: `reason` of GET /shieldable, never an address or a list name). */
export type ReturnRefusal =
  /** A sanctions source lists the address and `REDACTED_RETURN_TO_SANCTIONED_SENDER` is off. */
  | 'sanctioned'
  /** The destination is no recorded Layer-1 sender of the coin (relay only). */
  | 'not_a_sender'
  /** More than the sender paid in less what was sent back to it (relay only). */
  | 'amount_above_paid'
  /** Everything the sender paid in has been sent back, or the coin is gone. */
  | 'nothing_to_return'
  /** This node cannot screen the address (a chain it does not screen). */
  | 'unscreenable'
  /** No verdict now, or the exits cannot be read now: ask again. */
  | 'unavailable'

/** One recorded sender of a held-back coin, as GET /shieldable tells the client: `amount` is the most the node would relay back to it now. */
export type ReturnToSender = { address: string; denom: string; amount: bigint; allowed: boolean; reason?: ReturnRefusal }

/** Recorded senders told per coin: the ones with the most left to return (a stranger paying dust from many addresses cannot grow the answer). */
export const MAX_RETURN_SENDERS = 8

/** The chain of a secured coin's denomination (`eth-eth`, `eth-usdc-0x…`: its first part), undefined for any other coin. */
export const securedChain = (denom: string): string | undefined =>
  isSecuredDenom(denom) ? denom.slice(0, denom.indexOf('-')).toUpperCase() : undefined

export type SenderLedger = { address: string; paid: bigint; returned: bigint; remaining: bigint }

/**
 * Per secured coin, each recorded Layer-1 sender of the sub-wallet with what it paid in, what the sub-wallet sent back to it and what is left,
 * the most left first. A sender is recorded where THORNode's own record of a payout to the sub-wallet names exactly one (the Layer-1 sender of
 * a `secured_asset_deposit`, on the coin's own chain): never a module, a contract, a sub-wallet or an account of this chain, and never
 * a credit that names nobody (those are held back as ever).
 */
export const senderLedgers = (flow: FundingFlow, subwallet: string, exits: readonly SecuredExit[]): Map<string, SenderLedger[]> => {
  const paid = new Map<string, Map<string, bigint>>()
  for (const event of flow.events) {
    if (event.kind !== 'payout' || event.to !== subwallet || event.senders.length !== 1) continue
    const [sender] = event.senders
    if (sender.kind !== 'external' || sender.product || sender.chains.length !== 1) continue
    for (const coin of event.coins) {
      if (coin.amount <= 0n || securedChain(coin.denom) !== sender.chains[0]) continue
      const senders = paid.get(coin.denom) ?? new Map<string, bigint>()
      paid.set(coin.denom, senders)
      const address = normalizeAddress(sender.address)
      senders.set(address, (senders.get(address) ?? 0n) + coin.amount)
    }
  }
  const returned = new Map<string, bigint>()
  for (const exit of exits) {
    if (securedChain(exit.denom) !== exit.chain) continue
    const key = `${exit.denom}|${normalizeAddress(exit.address)}`
    returned.set(key, (returned.get(key) ?? 0n) + exit.amount)
  }
  const ledgers = new Map<string, SenderLedger[]>()
  for (const [denom, senders] of paid) {
    ledgers.set(denom, [...senders].map(([address, total]): SenderLedger => {
      const back = returned.get(`${denom}|${address}`) ?? 0n
      return { address, paid: total, returned: back, remaining: total > back ? total - back : 0n }
    }).sort((a, b) => (a.remaining === b.remaining ? (a.address < b.address ? -1 : 1) : a.remaining > b.remaining ? -1 : 1)))
  }
  return ledgers
}

export type ReturnRequest = { denom: string; amount: bigint; destination: { address: string; chain: string }; root?: string }

/** Rules 2 and 3: the destination is a recorded sender of the coin, and the amount is within what is left to return to it. */
export const checkReturn = (ledgers: Map<string, SenderLedger[]>, request: ReturnRequest):
  'ok' | 'not_a_sender' | 'nothing_to_return' | 'amount_above_paid' => {
  const address = normalizeAddress(request.destination.address)
  const ledger = ledgers.get(request.denom)?.find(item => item.address === address)
  if (!ledger || securedChain(request.denom) !== request.destination.chain.toUpperCase()) return 'not_a_sender'
  if (ledger.remaining === 0n) return 'nothing_to_return'
  return request.amount > 0n && request.amount <= ledger.remaining ? 'ok' : 'amount_above_paid'
}

/** What a list reports of an address, per source (`ozone-client/verdict.ts` `referenceFor`): its reference is cut at this many characters. */
const REFERENCE_CAP = 128
/**
 * Sanctions sources by the names the screener reports them under: Ozone's source ids (`ofac_sdn`, `uk_fcdo`, `eu_fsf`, `chainalysis_oracle`,
 * `chainalysis_oracle_other_chains`), its reason codes (`OFAC_SDN`, `UK_SANCTIONS`, `EU_SANCTIONS`, `CHAINALYSIS_ORACLE`, and `LINKED_<code>`
 * for an account linked to a listed address) and the short names of the live API (`ofac`, `uk`, `eu`, `un`).
 */
const SANCTIONS_SOURCE = /ofac|sdn|sanction|ofsi|fcdo|hmt|eu_fsf|chainalysis|oracle/i
const SANCTIONS_NAME = /^(uk|eu|un|seco)$/i
/** A listing derived from another encoding of the same key: it says nothing of which list started it. */
const SAME_KEY = /^(same_key|key_twin)$/i

/**
 * What lists an address (the references the screener reports of its flags, and of its flagged same-key twins): `sanctions` when any of them is
 * a sanctions source, or when the sources cannot be told (rule 4 above); `other` when every flag names its sources and none is a sanctions list.
 * A reference is `oz:v<version>:<status>:<CODES>` (the local snapshot) or `matches:<sources>` (the live API).
 */
export const listingFrom = (evidence: readonly FlagEvidence[]): 'sanctions' | 'other' => {
  let named = false
  for (const item of evidence) {
    const reference = item.reference ?? ''
    if (reference.length >= REFERENCE_CAP) return 'sanctions'
    const list = /^oz:v\d+:[a-z]+:(.+)$/.exec(reference)?.[1] ?? /^matches:(.+)$/.exec(reference)?.[1]
    if (list === undefined) {
      if (SANCTIONS_SOURCE.test(reference)) return 'sanctions'
      continue
    }
    for (const name of list.split(',')) {
      if (SANCTIONS_SOURCE.test(name) || SANCTIONS_NAME.test(name)) return 'sanctions'
      if (name && !SAME_KEY.test(name)) named = true
    }
  }
  return named ? 'other' : 'sanctions'
}

/** What the lists say of a destination: not listed, or listed with the source class and the references the screener reported (for the record). */
export type Judged = { listed: false } | { listed: true; sanctions: boolean; reference?: string }

/**
 * The destination as the lists see it, decided and recorded like any screening (`flags`: the evidence of a flag comes with it, the
 * address itself and the other encodings of its key). Throws what an ordinary screening throws where it has no verdict (unavailable, 503) or
 * cannot screen the address (unscreenable, 403). A screener that cannot report evidence reports every listing as a sanctions listing.
 * `options.exit`: the relay is an exit, which no age of the lists blocks (screener.ts rule 8): a return to a sender is one.
 */
export const judgeDestination = async (screener: Screener, destination: { address: string; chain: string }, options?: ExitOption): Promise<Judged> => {
  if (!screener.flags) {
    const known = await screener.verdicts([{ ...destination, purpose: 'return_to_sender' }], options)
    const verdict = known.get(`${destination.chain.toUpperCase()}:${normalizeAddress(destination.address)}`)
    if (verdict === 'unscreenable') throw new V2ScreeningRefusedError('unscreenable')
    return verdict === 'clean' ? { listed: false } : { listed: true, sanctions: true }
  }
  const own = await screener.flags([{ ...destination, purpose: 'return_to_sender' }], options)
  if (own.unscreenable) throw new V2ScreeningRefusedError('unscreenable')
  if (own.unavailable) throw new V2ScreeningUnavailableError()
  const twins = sameKeyTwinsOf(destination.address, destination.chain).map(twin => ({ ...twin, purpose: 'return_to_sender_twin', optional: true }))
  const flagged = twins.length ? await sameKeyFlagsOf(screener, twins, options) : new Set<string>()
  const listedTwins = twins.filter(twin => flagged.has(twinKey(twin)))
  if (!own.flags.length && !listedTwins.length) return { listed: false }
  const evidence = [...own.flags]
  if (listedTwins.length) {
    const twinned = await screener.flags(listedTwins, options)
    if (twinned.unavailable) throw new V2ScreeningUnavailableError()
    evidence.push(...twinned.flags)
  }
  const references = [...new Set(evidence.flatMap(item => (item.reference === undefined ? [] : [item.reference])))]
  return {
    listed: true, sanctions: listingFrom(evidence) === 'sanctions',
    ...(references.length ? { reference: references.join(' ').slice(0, REFERENCE_CAP) } : {}),
  }
}

/**
 * What GET /shieldable tells of one held-back coin: per recorded sender (the ones with most left, at most MAX_RETURN_SENDERS), the most the
 * node would relay back now (what is left, within the balance) and whether it would. `exits` undefined: the sub-wallet's exits could not be read
 * now (what is left is not known: `unavailable`).
 */
export const returnEntries = async (params: {
  denom: string
  balance: bigint
  ledgers: readonly SenderLedger[]
  exits: boolean
  screener: Screener
  returnToSanctionedSender: boolean
}): Promise<ReturnToSender[]> => {
  const chain = securedChain(params.denom)
  // Together: each is a few lookups of a verdict the accounting mostly has, and the provider bounds what runs at once.
  return Promise.all(params.ledgers.slice(0, MAX_RETURN_SENDERS).map(async (ledger): Promise<ReturnToSender> => {
    const left = params.exits ? (ledger.remaining < params.balance ? ledger.remaining : params.balance) : 0n
    const entry = (allowed: boolean, reason?: ReturnRefusal): ReturnToSender =>
      ({ address: ledger.address, denom: params.denom, amount: left, allowed, ...(reason ? { reason } : {}) })
    if (!params.exits || !chain) return entry(false, 'unavailable')
    if (left <= 0n) return entry(false, 'nothing_to_return')
    try {
      const judged = await judgeDestination(params.screener, { address: ledger.address, chain })
      return judged.listed && judged.sanctions && !params.returnToSanctionedSender ? entry(false, 'sanctioned') : entry(true)
    } catch (error) {
      if (error instanceof V2ScreeningRefusedError) return entry(false, error.kind === 'unscreenable' ? 'unscreenable' : 'unavailable')
      if (error instanceof V2ScreeningUnavailableError) return entry(false, 'unavailable')
      throw error
    }
  }))
}
