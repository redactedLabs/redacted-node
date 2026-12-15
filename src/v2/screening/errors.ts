import { NODE_LIGHT_ERROR, NODE_LIGHT_NO_WINDOW_ERROR, NODE_LIGHT_OWN_FUNDS_ERROR } from '../indexMode'
import type { HoldReason } from './holdBack'
import type { ReturnToSender } from './returnToSender'

/**
 * Screening outcomes that refuse a request before anything is signed. They
 * carry no address, list name or Ozone detail: a client learns only that this
 * node will not serve the action, and whether retrying later can help.
 */
export class V2ScreeningRefusedError extends Error {
  constructor(
    readonly kind: 'flagged' | 'unscreenable' | 'held_back',
    /**
     * Why a sub-wallet's history cannot be accounted for at all (a shield or
     * GET /shieldable): longer than this node reads, not a sub-wallet of
     * this deployment, or (a reader that refuses them) funds nothing explains.
     */
    readonly detail?: 'history_too_long' | 'history_unexplained' | 'not_subwallet',
  ) {
    super(kind === 'flagged'
      ? 'This node cannot serve this action for an address it involves. No transaction was submitted.'
      : kind === 'held_back'
      ? 'Part of this sub-wallet\'s balance cannot be moved into Private Mode now (where it came from, or a swap from it still running). Shield at most the shieldable amount. No transaction was submitted.'
      : 'This node cannot screen an address this action involves. No transaction was submitted.')
    this.name = 'ScreeningRefusedError'
  }
}

/**
 * A direct Reserve deposit whose funds a flagged source paid (depositSources.ts): among the most recent credits of the depositor's
 * account that cover the amount, one came from an address Ozone flags. Final for the depositor on this node (every node reading the
 * same chain with the same lists answers the same): `403 DEPOSITOR_REFUSED`, `kind: flagged_source`. Nothing names the address or the list.
 */
export class V2DepositSourceRefusedError extends Error {
  readonly kind = 'flagged_source'

  constructor() {
    super('The funds of this deposit came, in part, from a source this node cannot let into the Reserve. No attestation was signed.')
    this.name = 'DepositSourceRefusedError'
  }
}

/** Held back in one denomination of a sub-wallet, per reason (haircut accounting, holdBack.ts). */
export type ShieldHold = {
  denom: string
  balance: bigint
  shieldable: bigint
  heldBack: bigint
  reasons: ReadonlyMap<HoldReason, bigint>
  /** The chain height the accounting read. */
  height: number
  /**
   * G6 (GET /shieldable only): per recorded Layer-1 sender of this held-back secured coin, what a return to it would be
   * (returnToSender.ts). Absent for any other coin and in a shield's refusal.
   */
  returnToSender?: readonly ReturnToSender[]
}

/** The wire form of a hold (amounts as base-unit strings), for the UI. */
export const shieldHoldBody = (hold: ShieldHold) => ({
  denom: hold.denom,
  balance: hold.balance.toString(),
  shieldable: hold.shieldable.toString(),
  held_back: hold.heldBack.toString(),
  reasons: [...hold.reasons].map(([reason, amount]) => ({ reason, amount: amount.toString() })),
  // G6: only where a recorded sender can be told; the client shows "Send back to sender" for an entry that is `allowed`.
  ...(hold.returnToSender?.length ? {
    return_to_sender: hold.returnToSender.map(entry => ({
      address: entry.address, denom: entry.denom, amount: entry.amount.toString(), allowed: entry.allowed, reason: entry.reason ?? null,
    })),
  } : {}),
})

/**
 * A shield larger than what may be shielded (`403 SCREENING_REFUSED`, `kind:
 * held_back`): the rest of the balance came from flagged or unattributable
 * sources. A new proof for at most `shieldable` passes; the held-back part
 * stays usable in the sub-wallet. Amounts only, never the sources.
 */
export class V2ShieldHeldBackError extends V2ScreeningRefusedError {
  constructor(readonly hold: ShieldHold) {
    super('held_back')
    this.name = 'ShieldHeldBackError'
  }

  body() {
    return {
      shieldable: { denom: this.hold.denom, amount: this.hold.shieldable.toString() },
      held_back: shieldHoldBody(this.hold),
      height: this.hold.height,
    }
  }
}

/**
 * K-network: the contract refuses shields right now, under the switches that
 * gate deposits (a guardian or node-mimir pause, the deposit cap of the
 * current window). Nothing was signed; the funds stay in the sub-wallet.
 */
export class V2ShieldsPausedError extends Error {
  constructor(readonly kind: 'deposits_paused' | 'deposit_cap_reached', readonly retryAfterSeconds: number) {
    super(kind === 'deposits_paused'
      ? 'Deposits and shields are paused by the contract right now. No transaction was submitted.'
      : 'The contract\'s deposit cap for this window is reached. No transaction was submitted.')
    this.name = 'ShieldsPausedError'
  }
}

/**
 * D12: a shield that carries an own-funds attestation, relayed while the
 * sub-wallet's reading no longer shows the coin within its own value (`403
 * OWN_FUNDS_REFUSED` with the kind and the reading's height): less of it is own
 * than the shield returns (`not_own_funds`, `own_funds_insufficient`). Nothing
 * was signed; sent again without `own_funds`, the return waits in the
 * admission window. (A swap of the sub-wallet that started since the attestation
 * is no refusal: V2OwnFundsUnavailableError.)
 */
export class V2OwnFundsRefusedError extends Error {
  constructor(readonly kind: 'not_own_funds' | 'own_funds_insufficient', readonly height: number) {
    super('This return carries an own-funds attestation, but the sub-wallet\'s history no longer shows only its own funds. ' +
      'Send it without the attestation: it then waits in the admission window. No transaction was submitted.')
    this.name = 'OwnFundsRefusedError'
  }
}

/** `Retry-After` of `swap_in_progress`, on the attestation, the quote and the relay alike (its queue takes secured assets block by block). */
export const SWAP_IN_PROGRESS_RETRY_SECONDS = 30

/**
 * D12: a shield that carries an own-funds attestation, relayed while a swap of the sub-wallet is running (it started after the
 * attestation was signed): its secured assets are taken from the balance later, so nothing about the coin is proven now. Not a
 * refusal, which would read as "this is not the account's own funds": transient (`503 OWN_FUNDS_UNAVAILABLE`, `kind:
 * swap_in_progress`, `Retry-After`), as the attestation and the quote answer it. Nothing was signed; asked again after the swap
 * ended, the return can carry an attestation.
 */
export class V2OwnFundsUnavailableError extends Error {
  constructor(readonly kind: 'swap_in_progress' = 'swap_in_progress', readonly retryAfterSeconds = SWAP_IN_PROGRESS_RETRY_SECONDS) {
    super('A swap of this sub-wallet is still running, so this return\'s own-funds attestation cannot be checked now. ' +
      'Try again shortly, or send it without the attestation: it then waits in the admission window. No transaction was submitted.')
    this.name = 'OwnFundsUnavailableError'
  }
}

/**
 * A light node (`REDACTED_NODE_INDEX=none`) without a tracing RPC screens no shield: it traces no funding source (indexMode.ts). A relay that
 * carries a shield answers `503 NODE_LIGHT` before anything is screened, read or signed; the client uses a full node. A light node that
 * screens shields by their senders (shieldSenders.ts) answers the same for a shield that carries an own-funds attestation (`own_funds`:
 * it attests and checks no own funds, and relays a return only without one, so that it waits in the admission window), and for any shield
 * while no admission window is in force (`no_window`: nothing could reject it after its screening). The message is fixed text (indexMode.ts).
 */
export class V2NodeLightError extends Error {
  constructor(readonly kind: 'shield' | 'own_funds' | 'no_window' = 'shield') {
    super(kind === 'own_funds' ? NODE_LIGHT_OWN_FUNDS_ERROR : kind === 'no_window' ? NODE_LIGHT_NO_WINDOW_ERROR : NODE_LIGHT_ERROR)
    this.name = 'NodeLightError'
  }
}

/** Screening could not reach a verdict now (fail closed); nothing was signed. */
export class V2ScreeningUnavailableError extends Error {
  /**
   * 30 s by default; a reading that only has to catch up with the chain (two blocks) says 10. `kind` is
   * what a 503 names (`screening_unavailable`, `reading_in_progress`, or `history_not_indexed`).
   */
  constructor(readonly retryAfterSeconds = 30, readonly kind: 'screening_unavailable' | 'reading_in_progress' | 'history_not_indexed' = 'screening_unavailable') {
    super('Address screening is temporarily unavailable. No transaction was submitted.')
    this.name = 'ScreeningUnavailableError'
  }
}

/** `Retry-After` of `history_not_indexed`: nothing changes on this node soon (an hour; another node serves the account meanwhile). */
export const HISTORY_NOT_INDEXED_RETRY_SECONDS = 3_600

/**
 * The Strict box's own-funds index (ledgerStore.ts): this node's THORNode keeps a window of blocks that starts after the account's
 * creation, and its index holds no checkpoint of the account to continue the history from (the node joined, or was resynced, after
 * the account was made). Final for this node (503 `history_not_indexed`): a client asks another node, or sends the return without
 * an attestation, which then waits in the admission window. Nothing names the account.
 */
export class V2HistoryNotIndexedError extends V2ScreeningUnavailableError {
  /**
   * FINAL-GAP KI-N3: `backfilling` when the node reads the account's history from its archive RPCs now (HOPS_OWN_FUNDS_ARCHIVE_RPCS,
   * ownFundsIndex.ts): the same kind, asked again after `retryAfterSeconds` (BACKFILL_RETRY_SECONDS), when the account has its own leaf here.
   */
  constructor(retryAfterSeconds = HISTORY_NOT_INDEXED_RETRY_SECONDS, backfilling = false) {
    super(retryAfterSeconds, 'history_not_indexed')
    this.message = backfilling
      ? 'This node is reading this account\'s history from its archive. Ask again in a few minutes. No transaction was submitted.'
      : 'This node\'s chain history does not reach this account\'s creation and its own-funds index holds no record of the account. ' +
        'Ask another node, or send the return without an attestation: it then waits in the admission window. No transaction was submitted.'
    this.name = 'HistoryNotIndexedError'
  }
}

/** FINAL-GAP KI-N3: `Retry-After` of `history_not_indexed` while the node reads the account from its archive RPCs (ten minutes). */
export const BACKFILL_RETRY_SECONDS = 600

/** A sub-wallet's history is read over several readings: ask again in a few seconds. */
export const READING_IN_PROGRESS_RETRY_SECONDS = 5

/**
 * A sub-wallet's history is longer than one reading (fundingSources.ts): this
 * one read on from where the last stopped and stopped again at its budget.
 * Not a refusal: asking again continues it (503 `reading_in_progress`).
 */
export class V2ScreeningInProgressError extends V2ScreeningUnavailableError {
  constructor() {
    super(READING_IN_PROGRESS_RETRY_SECONDS, 'reading_in_progress')
    this.message = 'This node is still reading this sub-wallet\'s history; ask again in a few seconds. No transaction was submitted.'
    this.name = 'ScreeningInProgressError'
  }
}
