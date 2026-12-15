import { createHash } from 'node:crypto'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { V2ScreeningRefusedError } from '../../v2/screening/errors'
import { outsideRecordReserve } from '../../v2/screening/log'
import { fromBase64, fromHex32, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, slhVerify } from '../primitives/slhdsa'
import { rootFromPath } from '../protocol/trees'
import { AttestationDeps, HttpAnswer, issueScreenedReturn, screenedReturnClosed, SpendAttestation } from './attest'
import { HopsChain } from './chain'
import { isRescueBuild } from './monitor'
import { ChainAnswerError, DenomConfig, fullKeyInForce } from './chainTypes'
import { RelayDeps, relayRequest } from './relay'
import { kitOutranks, leastOf, orderReturnMessage, parseReturnKit, returnableOf, ReturnKit, returnKitDigest, returnKitKey, SplitSlot, splitReturn } from './returnKit'
import { ReturnKitStore, sameKit, StoredKit } from './returnKitStore'

/**
 * Return kits, the node's side of Stage A (keyless inbound; docs/hops-node.md "Return kits"): the intake of `POST /return-kit` and the
 * watcher that runs the kits. A person starts a swap, their page sets a standing order on the swap's pay-in account and hands every
 * node the kit (returnKit.ts); the page may then close. When the coins land on the pay-in account, a node that holds the kit returns
 * them into the kit's slots under the standing order, with its own screened-return leaf, as its own transaction. No key of the owner
 * is at the node, and all the node can do with a kit is return the coins into the owner's slots, or not.
 *
 * **Intake.** A kit is parsed strictly (returnKit.ts) and then checked against the chain before anything is said of the store, so
 * that the store holds only kits that can run and only who can build a kit of an account learns what the node holds for it: the
 * account is a Spending account of this proxy, every slot is inside its slots, on its slot root and unused, the order exists, is
 * live, names the kit's denomination and expires where the kit says, the kit's `min_balance`, if it has one, is at or above the
 * order's minimum, and the proxy lists the denomination and has it enabled. Only then: the node keeps one kit per account (another
 * kit for an account it holds one for is `409`), a day's total and the store's cap bound all clients together (`429`; a full store
 * first lets go of the oldest kit of a swap that was never paid: one whose account never held a balance that was due). A client's allowance (the router's, per address bucket and per IPv6
 * /48) is spent where the chain is first read. The same kit again is answered as before and costs nothing. A kit is kept for
 * `lifetimeBlocks` (three days by default), never past its order's expiry; the answer's `until` says so, and the same kit can be
 * handed over again afterwards.
 *
 * **Kits are not authenticated yet** (the owner's signature over a kit needs a signing call the client does not have): the first kit
 * a node gets for an account stays. See the note in docs/hops-node.md for what that costs (the page-free path, never money).
 *
 * **The watcher**, on the node's tick, reads the bank balance of each kit's account (new kits every tick, older ones less often, at
 * most `maxPerTick` a tick) and, with it, the chain's height: a balance is known as of the height read after it, never as of the
 * tick's start, and once a return was sent in a tick (which waits for its block) every later kit of that tick is read afresh. A kit
 * is due when its denomination's balance is at or above `max(the order's minimum, the denomination's min_deposit)` and the kit's own
 * `min_balance`, if it has one (less is not the deposit: left alone, not screened), and has stood for `settleBlocks` plus this node's
 * own 0 to `staggerBlocks` blocks for this account (`hash(operator, account)`, so that several nodes holding the kit do not all send
 * in one block). A balance that grows by at most a thousandth of what stood does not start that wait again (a stranger's unit a
 * block would otherwise hold a deposit up for ever); a larger change, or any fall, does.
 *
 * Then, in this order, and nothing of it on a guess:
 *
 * 1. **What `POST /relay` would refuse anyway** is asked first (the hourly cap of new money, the relayer at its balance floor, a
 *    denomination that is disabled; a slot below `min_deposit` cannot come out of the split): no leaf is made, and no line written on
 *    the screening record, for a return that could not be sent.
 * 2. **The reading.** The node reads its funding-source accounting for the account, through the settled reading the attest endpoints
 *    read through (settledReading.ts; `attest.accounting` is that one): a reading is used only when it holds the account's last
 *    movement, or reaches the tip it was asked at; one that is still behind after its wait is `reading_in_progress`. That, an
 *    accounting that is busy or away, a swap of the account still running, or an accounting that does not know the account yet
 *    although the proxy does, says nothing about the coins: the kit waits and is asked again, at no cost to it. The leaf (4.) reads
 *    through the same.
 * 3. **The amount** by the kit's rule (returnKit.ts): the whole balance, or, when the reading lets less through, that part, if the
 *    contract takes such a return (`returnableOf`). What stays is never returned by the node.
 * 4. **The leaf** through `issueScreenedReturn` (the checks of `POST /attest/screened-return`, not a copy of them), for exactly that
 *    amount, and the `return` through `relayRequest` (the checks of `POST /relay`).
 *
 * - **Refused screening** (the leaf's own checks refuse, and say so on the screening record): nothing is returned. The kit stays, the
 *   reason is kept with it, and the node asks again later, at most `maxAttempts` times in a day of blocks (14,400): each refusal writes
 *   on the record, and anyone can send coins to an account. Only such a refusal counts. Everything else (no answer, a busy accounting,
 *   a nonce that moved, a relay that could not send) is tried again after a wait and never uses a kit up.
 * - **A lost race**: another node (or the owner's page) returned first, so the slots are used or the coins are gone. Expected: the
 *   kit is dropped, counted, and nothing is said.
 * - **Bunker-P, a pause of new money, the emergency exit, a node that is not active**: no kit is run, exactly where the attest route
 *   issues no screened-return leaf (`screenedReturnClosed`) and the relay route relays nothing. The kits wait.
 * - **No answer from the chain**: the kit is looked at again after a wait that doubles (blocks); a chain that answers nothing at all
 *   stops the tick.
 * - **A kit leaves** when it is used, at the end of its lifetime, and when its order is used up, revoked or expired; that is asked on a
 *   slow cadence for a kit whose account is empty too, so a revoked order does not keep a place in the store.
 */
export const DEFAULT_RETURN_KITS_PER_DAY = 1_000
/** Leaves the watcher asks for in a UTC day: each writes on the screening record. */
export const DEFAULT_KIT_SCREENINGS_PER_DAY = 2_000
/** Refused screenings of one kit's coins in a day of blocks. */
export const DEFAULT_KIT_MAX_ATTEMPTS = 8
/** Blocks a balance must stand before it is returned (the accounting's reading trails the tip by 2). */
export const DEFAULT_KIT_SETTLE_BLOCKS = 3
/** A node waits 0 to this many blocks more, by `hash(operator, account)`. */
export const DEFAULT_KIT_STAGGER_BLOCKS = 2
/** How long a node keeps a kit (three days of blocks), never past its order's expiry. */
export const DEFAULT_KIT_LIFETIME_BLOCKS = 43_200
export const DEFAULT_KITS_PER_TICK = 500
/** A day of blocks: a kit's refused screenings are counted per such day. */
export const KIT_DAY_BLOCKS = 14_400
/**
 * A balance that grew by at most this fraction of what stood (a thousandth) does not restart the settle wait. Coins that arrive in parts
 * differ by far more; a stranger who adds a unit a block would otherwise hold a deposit up for as long as they like. What such a late
 * crumb adds may not be in the reading yet: it then stays on the account (`returnableOf`).
 */
export const SETTLE_TOLERANCE_DIVISOR = 1_000n
/**
 * What may have landed after the reading of a balance that is returned all the same (it stays on the account): a few such crumbs, a
 * 250th of the balance. More than that is a part of the deposit: the kit is not used without it, and the node looks again.
 */
export const UNREAD_TOLERANCE_DIVISOR = 250n
/** The wait after the n-th refused screening of a kit in a day, in blocks: 10 minutes, an hour, six hours. */
const REFUSED_WAIT_BLOCKS = [100, 600, 3_600]
/** The wait after the relay refused a return for another reason than a race, or would (an hour; the cap of new money is hourly). */
const RELAY_REFUSED_WAIT_BLOCKS = 600
const MAX_TRANSIENT_WAIT_BLOCKS = 100
const BALANCE_READS_AT_ONCE = 8
const DAY_MS = 86_400_000
/** The relay's `client` of the node's own returns: no address, and no client's quota is touched. */
const OWN_RETURN = 'return-kit'

export type ReturnKitTick = {
  outcome: 'idle' | 'ran' | 'busy' | 'not_serving' | 'paused' | 'chain_unavailable'
  /** Accounts whose balance was read. */
  looked: number
  returned: number
  refused: number
  raced: number
  dropped: number
}

export type ReturnKitWatcher = {
  /** `POST /return-kit`. `spend`: the client's allowance of kits today (the router's), spent before the chain is read. */
  offer(body: unknown, spend?: SpendAttestation): Promise<HttpAnswer>
  tick(): Promise<ReturnKitTick>
  start(): void
  stop(): void
  status(): { kept: number; returned: number; refused: number; raced: number; lastOutcome?: ReturnKitTick['outcome'] }
}

/** `seen`: the balance that stands, and the height read right after it was first read (so it stood then at the latest). */
type Look = { nextLook: number; nextOrderCheck: number; failures: number; seen?: { amount: bigint; height: number } }

/** How often an account is looked at, by the kit's age in blocks: most swaps are paid within the hour. */
const strideOf = (age: number): number => (age < 1_200 ? 1 : age < 14_400 ? 20 : 100)

/** C2: how far past the chain's height a signed kit's `issued` may be (the client read a node a block or two ahead). */
export const KIT_ISSUED_SLACK_BLOCKS = 5

export const createReturnKitWatcher = (params: {
  store: ReturnKitStore
  chain: HopsChain
  attest: AttestationDeps
  relay: RelayDeps
  prefix: string
  perDay?: number
  screeningsPerDay?: number
  maxAttempts?: number
  settleBlocks?: number
  staggerBlocks?: number
  lifetimeBlocks?: number
  maxPerTick?: number
  intervalMs?: number
  clock?: () => number
  /** Tests: the relay the return goes through (`relayRequest`), to put another node's return between this node's leaf and its send. */
  send?: typeof relayRequest
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): ReturnKitWatcher => {
  const { store, chain, attest, relay } = params
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (() => undefined)
  const clock = params.clock ?? Date.now
  const perDay = params.perDay ?? DEFAULT_RETURN_KITS_PER_DAY
  const screeningsPerDay = params.screeningsPerDay ?? DEFAULT_KIT_SCREENINGS_PER_DAY
  const maxAttempts = params.maxAttempts ?? DEFAULT_KIT_MAX_ATTEMPTS
  const settleBlocks = params.settleBlocks ?? DEFAULT_KIT_SETTLE_BLOCKS
  const staggerBlocks = params.staggerBlocks ?? DEFAULT_KIT_STAGGER_BLOCKS
  const lifetimeBlocks = params.lifetimeBlocks ?? DEFAULT_KIT_LIFETIME_BLOCKS
  const maxPerTick = params.maxPerTick ?? DEFAULT_KITS_PER_TICK
  for (const [name, value, min, max] of [['perDay', perDay, 1, 1_000_000], ['screeningsPerDay', screeningsPerDay, 1, 1_000_000], ['maxAttempts', maxAttempts, 1, 1_000],
    ['settleBlocks', settleBlocks, 0, 600], ['staggerBlocks', staggerBlocks, 0, 100], ['lifetimeBlocks', lifetimeBlocks, 100, 403_200], ['maxPerTick', maxPerTick, 1, 100_000]] as const) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid return kit bound ${name}`)
  }
  const count = (name: string, by = 1) => metrics.count(`hops.return_kits.${name}`, by)
  /** This node's own wait for an account, the same at every look: 0 to `staggerBlocks`. Another node's differs, so they seldom send in one block. */
  const staggerOf = (account: string): number =>
    createHash('sha256').update(`hops/return-kit/stagger\n${attest.operator}\n${account}`).digest().readUInt32BE(0) % (staggerBlocks + 1)

  /** The day's counts (UTC): kits taken, leaves asked for. In memory: after a restart the store's cap and each kit's own count still hold. */
  let day = Math.floor(clock() / DAY_MS)
  let takenToday = 0
  let screenedToday = 0
  const rollover = () => {
    const today = Math.floor(clock() / DAY_MS)
    if (today === day) return
    day = today
    takenToday = 0
    screenedToday = 0
  }

  const looks = new Map<string, Look>()
  const lookOf = (entry: StoredKit): Look => {
    const key = returnKitKey(entry.kit)
    let look = looks.get(key)
    if (!look) looks.set(key, look = { nextLook: 0, nextOrderCheck: entry.addedHeight + 20, failures: 0 })
    return look
  }
  const totals = { returned: 0, refused: 0, raced: 0 }
  let lastOutcome: ReturnKitTick['outcome'] | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let running = false
  /** The chain gave no answer at all: the ticks wait (ms), doubling up to ten minutes. */
  let chainFailures = 0
  let chainQuietUntil = 0
  /** A return was asked for in this tick: what was read before it is old by a block or more. */
  let acted = false

  const invalid = (kind?: string): HttpAnswer => {
    count(kind ? `invalid.${kind}` : 'invalid')
    return { status: 400, body: { error: 'Invalid return kit', code: 'INVALID_REQUEST', ...(kind ? { kind } : {}) } }
  }
  const notNow = (kind: string, retryAfter?: number): HttpAnswer =>
    ({ status: 503, body: { error: 'This node takes no return kit right now. Ask another node.', code: 'RETURN_KITS_UNAVAILABLE', kind }, ...(retryAfter !== undefined ? { retryAfter } : {}) })
  const quota = (kind: string, retryAfter: number): HttpAnswer =>
    ({ status: 429, body: { error: 'This node takes no more return kits right now. Ask another node.', code: 'BUSY', kind }, retryAfter })
  const accepted = (until: number): HttpAnswer => ({ status: 202, body: { accepted: true, until } })
  const exists = (): HttpAnswer => {
    count('conflict')
    return { status: 409, body: { error: 'This node holds another return kit for this account; it keeps the first.', code: 'KIT_EXISTS' } }
  }
  const pathLeadsToRoot = (slot: ReturnKit['slots'][number], slotRoot: Uint8Array): boolean =>
    toHex(rootFromPath('sn', fromHex32(slot.inner), slot.k, slot.path.map(fromHex32))) === toHex(slotRoot)
  /** The denomination as the proxy lists it; undefined when it lists none such (any other failure is the chain's and is thrown). */
  const denomOf = async (denom: string): Promise<DenomConfig | undefined> => {
    try {
      return await chain.denomConfig(denom)
    } catch (error) {
      if (error instanceof ChainAnswerError && error.message === new ChainAnswerError('denom').message) return undefined
      throw error
    }
  }

  const offer = async (body: unknown, spend?: SpendAttestation): Promise<HttpAnswer> => {
    const kit = parseReturnKit(body, params.prefix)
    if (!kit) return invalid()
    // A node that is not active (standby, unregistered, its state unknown) could not send the return: the client asks the others.
    const gate = relay.monitor.signerGate(relay.submitter.address)
    if (gate.open === false) {
      count('offer_not_serving')
      return notNow(gate.reason, gate.reason === 'node_state_unknown' ? 30 : undefined)
    }
    // Errata E-10: the rescue build takes no return; a kit could never run (the ticks wait the same way, screenedReturnClosed).
    if (isRescueBuild(relay.monitor.snapshot())) {
      count('offer_rescue_build')
      return { status: 409, body: { error: 'The Reserve runs its rescue build: it takes no return, so this node takes no return kit.', code: 'RESCUE_BUILD' } }
    }
    // The same kit again: as answered before, at no cost to anyone's quota.
    const known = store.get(returnKitKey(kit))
    if (known && sameKit(known.kit, kit)) return accepted(known.until)
    let height: number
    try {
      height = await chain.height()
    } catch (_error) {
      return notNow('chain_unavailable', 10)
    }
    store.sweep(height)
    if (kit.orderExpiryHeight < height) return invalid('order_expired')
    rollover()
    const spent = spend?.()
    if (spent) {
      count('allowance_spent')
      return spent
    }
    // The kit against the chain, before anything is said of the store: whoever cannot build a kit of this account gets the same `400`
    // whether the node holds a kit for it, has room, or neither.
    let until: number
    try {
      const account = await chain.account(kit.account)
      if (!account) return invalid('unknown_account')
      if (kit.slots.some(slot => slot.k >= account.slotCount || !pathLeadsToRoot(slot, account.slotRoot))) return invalid('bad_slot')
      const order = (await chain.standingOrders(kit.account)).find(item => item.orderId === kit.orderId)
      if (!order) return invalid('unknown_order')
      if (order.expiryHeight !== kit.orderExpiryHeight) return invalid('order_expiry')
      if (order.expiryHeight < height || order.used >= order.maxReturns) return invalid('order_spent')
      const minimum = order.minAmounts.find(min => min.denom === kit.denom)
      if (!minimum) return invalid('order_denom')
      // The kit's own threshold only raises the order's: below the order's minimum the contract would refuse the return anyway.
      if (kit.minBalance !== undefined && kit.minBalance < minimum.amount) return invalid('min_balance')
      // A denomination the proxy does not list, or has disabled, takes no return (`min_deposit` is read at each return: the DAO may change it).
      const denom = await denomOf(kit.denom)
      if (!denom) return invalid('denom')
      if (!denom.enabled) return invalid('denom_disabled')
      for (const slot of kit.slots) if (await chain.innerSeen(fromHex32(slot.inner))) return invalid('slot_used')
      // C2: a signed kit is the owner's word, by the account's full key, at a height the client read (not ahead of the chain).
      // FU-N5 (errata E-86): the full key in force, as the proxy counts it: a re-key of the safe key that is due is the full key before anyone
      // applies it (`full_vk_in_force`), so the owner's device signs with its new key from then on and its kit is taken.
      if (kit.auth && (kit.auth.issued > height + KIT_ISSUED_SLACK_BLOCKS || !slhVerify(SLH_DSA_SHA2_128S, returnKitDigest(relay.deployment, kit, kit.auth.issued),
          fromBase64(kit.auth.signature), fullKeyInForce(account.fullVk, (await chain.pendingRekeys?.(kit.account)) ?? [], height)))) return invalid('bad_signature')
      // The node's own lifetime for a kit, never past the order's.
      until = Math.min(order.expiryHeight, height + lifetimeBlocks)
    } catch (_error) {
      count('offer_chain_unavailable')
      return notNow('chain_unavailable', 10)
    }
    // One kit per account: another one, under this order or any other, is not taken while the first is held, unless it is the owner's
    // signed word over an unsigned kit or over an earlier signed one (C2: a variant someone else posted first cannot keep the owner out).
    const held = store.get(returnKitKey(kit))
    if (held && !kitOutranks(kit, held.kit)) return exists()
    if (takenToday >= perDay) {
      count('day_spent')
      return quota('kit_quota_total', 3_600)
    }
    let added: ReturnType<ReturnKitStore['add']>
    try {
      if (held) {
        // The file is written over in one rename: the account never has no kit, and the watcher looks at the new one afresh.
        store.replace(kit, height, until)
        looks.delete(returnKitKey(kit))
        count('replaced')
        added = 'added'
      } else {
        added = store.add(kit, height, until)
      }
    } catch (_error) {
      // Not written: not accepted (a kit must survive a restart).
      count('store_failed')
      return notNow('store_unavailable', 60)
    }
    if (added === 'different') return exists()
    // Every kit the store holds is of a funded account: none of them makes room.
    if (added === 'full') {
      count('store_full')
      return quota('kit_store_full', 600)
    }
    if (added === 'evicted') looks.forEach((_look, key) => { if (!store.get(key)) looks.delete(key) })
    if (added !== 'same') {
      takenToday++
      count('accepted')
    }
    return accepted(store.get(returnKitKey(kit))?.until ?? until)
  }

  const drop = (entry: StoredKit, why: string) => {
    const key = returnKitKey(entry.kit)
    store.remove(key)
    looks.delete(key)
    count(`dropped.${why}`)
  }
  const anyInnerSeen = async (kit: ReturnKit): Promise<boolean> => {
    for (const slot of kit.slots) if (await chain.innerSeen(fromHex32(slot.inner))) return true
    return false
  }
  const balanceOf = async (kit: ReturnKit): Promise<bigint> => (await chain.balances(kit.account)).get(kit.denom) ?? 0n
  type Outcome = 'waiting' | 'returned' | 'refused' | 'raced' | 'dropped' | 'retry' | 'budget'
  /** Remembers why a kit's coins were not returned (one word, with the kit) and when to look again. */
  const later = (entry: StoredKit, look: Look, height: number, wait: number, last?: string) => {
    look.nextLook = height + Math.max(1, wait)
    if (last !== undefined && entry.last !== last) store.note(returnKitKey(entry.kit), { last })
  }
  /** Nothing was learned of the coins (no answer, a busy accounting, a relay that could not send): again after a wait that doubles. Never counted against the kit. */
  const retry = (entry: StoredKit, look: Look, height: number, last: string): Outcome => {
    look.failures = Math.min(look.failures + 1, 16)
    later(entry, look, height, Math.min(2 ** look.failures, MAX_TRANSIENT_WAIT_BLOCKS), last)
    count('retry')
    return 'retry'
  }
  /**
   * What `POST /relay` would refuse before it sends a third-party return, asked before a leaf is made (relay.ts `checkReturn` and its
   * balance floor; the relay asks again when the return is sent): the hourly cap of new money and the relayer's balance floor.
   */
  const relayClosed = async (): Promise<'deposit_cap' | 'balance_floor' | 'node_state_unknown' | undefined> => {
    const snapshot = relay.monitor.snapshot()
    if (!snapshot) return 'node_state_unknown'
    if (snapshot.mode.depositCap !== undefined && snapshot.mode.depositCap > 0 && (snapshot.mode.depositsInWindow ?? 0) >= snapshot.mode.depositCap) return 'deposit_cap'
    if (relay.sponsorship) {
      const own = (await chain.balances(relay.submitter.address)).get(snapshot.config.accountCreationFee?.denom ?? 'rune') ?? 0n
      if (relay.sponsorship.belowFloor(own)) return 'balance_floor'
    }
    return undefined
  }
  /** The node's reading of the account's funding sources, or why there is none: `refused` is for the leaf's own checks to say (and record). */
  const readingOf = async (account: string) => {
    try {
      return { reading: await outsideRecordReserve(() => attest.accounting!.account(account)) }
    } catch (error) {
      // An account the proxy knows and the accounting does not (yet): the accounting is behind, the account is not refused.
      if (error instanceof V2ScreeningRefusedError && error.detail !== 'not_subwallet') return { refused: true as const }
      return { unavailable: error instanceof V2ScreeningRefusedError ? 'account_unread' : 'reading' }
    }
  }

  /** One kit whose account held `balance` of its denomination when the chain was at `height` at the latest. */
  const run = async (entry: StoredKit, balance: bigint, height: number): Promise<Outcome> => {
    const kit = entry.kit
    const key = returnKitKey(kit)
    const look = lookOf(entry)
    const age = Math.max(0, height - entry.addedHeight)
    /** Nothing to return now: no balance stands, and the account is looked at again by the kit's age. */
    const wait = (): Outcome => {
      look.failures = 0
      look.seen = undefined
      look.nextLook = height + strideOf(age)
      return 'waiting'
    }
    const liveOrder = async () => {
      const order = (await chain.standingOrders(kit.account)).find(item => item.orderId === kit.orderId)
      const minimum = order?.minAmounts.find(min => min.denom === kit.denom)
      return order && minimum && order.used < order.maxReturns && order.expiryHeight >= height ? { order, minimum: minimum.amount } : undefined
    }
    if (balance === 0n) {
      // A balance this node saw is gone, or it is time to ask (a slow cadence): a kit whose slots are used was run by another node or
      // by the owner's page, and a kit whose order was revoked, used up or has expired can never run. Neither keeps its place.
      if (look.seen || height >= look.nextOrderCheck) {
        look.nextOrderCheck = height + Math.max(20, 5 * strideOf(age))
        if (await anyInnerSeen(kit)) {
          drop(entry, 'used')
          return 'raced'
        }
        if (!await liveOrder()) {
          drop(entry, 'order_gone')
          return 'dropped'
        }
      }
      return wait()
    }
    const live = await liveOrder()
    if (!live) {
      drop(entry, 'order_gone')
      return 'dropped'
    }
    // Below the kit's own threshold (`min_balance`): not the deposit the kit is for (anyone can pay an account, and a kit runs once). Left
    // alone: nothing is returned, nothing screened, nothing counted.
    if (kit.minBalance !== undefined && balance < kit.minBalance) return wait()
    // Below the order's minimum: nothing the contract would take (dust, or a first part of the coins). No more is read for it.
    if (balance < leastOf(live.minimum)) return wait()
    const denom = await denomOf(kit.denom)
    // The DAO disabled the denomination (or took it off the list) since the kit was taken: no return until it is back.
    if (!denom?.enabled) {
      later(entry, look, height, RELAY_REFUSED_WAIT_BLOCKS, 'relay:denom_disabled')
      return 'retry'
    }
    if (balance < leastOf(live.minimum, denom.minDeposit)) return wait()
    // The swap is being paid: this kit no longer makes room for another when the store is full. (Dust does not count: anyone can send it.)
    if (!entry.funded) store.note(key, { funded: true })
    // The settle wait. It starts when a due balance is first seen, and again when the balance falls or grows by more than a thousandth.
    if (!look.seen || balance < look.seen.amount || balance - look.seen.amount > look.seen.amount / SETTLE_TOLERANCE_DIVISOR) look.seen = { amount: balance, height }
    else look.seen.amount = balance
    const stood = look.seen
    if (height - stood.height < settleBlocks + staggerOf(kit.account)) {
      look.nextLook = height + 1
      return 'waiting'
    }
    // Each refused screening writes on the record, and anyone can pay an account: a bounded number a day of blocks, refilled with the next.
    const today = Math.floor(height / KIT_DAY_BLOCKS)
    const attempts = entry.attemptsDay === today ? entry.attempts : 0
    if (attempts >= maxAttempts) {
      later(entry, look, height, (today + 1) * KIT_DAY_BLOCKS - height)
      return 'waiting'
    }
    rollover()
    if (screenedToday >= screeningsPerDay) return 'budget'
    acted = true
    // 1. What the relay would refuse anyway, before any leaf.
    const closed = await relayClosed()
    if (closed) {
      later(entry, look, height, closed === 'node_state_unknown' ? 1 : closed === 'deposit_cap' ? 100 : RELAY_REFUSED_WAIT_BLOCKS, `relay:${closed}`)
      count('relay_closed')
      return 'retry'
    }
    // The balance was read with other accounts', and a return sent before this one takes a block: it must still be what stood. A balance
    // that moved is looked at again next block (gone: another node was first; more: it may settle anew).
    if (await balanceOf(kit) !== balance) {
      look.nextLook = height + 1
      return 'waiting'
    }
    const account = await chain.account(kit.account)
    if (!account) {
      drop(entry, 'invalid')
      return 'dropped'
    }
    // 2. The reading. One that is older than the balance, or none, says nothing of these coins: no leaf is asked for on it.
    const read = await readingOf(kit.account)
    if ('unavailable' in read) return retry(entry, look, height, `unavailable:${read.unavailable}`)
    let plan = splitReturn(balance, kit, live.minimum, denom.minDeposit)
    if (!plan) return wait()
    const whole = plan
    if (!('refused' in read)) {
      const coin = read.reading.coins.get(kit.denom)
      // A swap of the account may yet take this coin (the accounting holds it back until the swap ended): not a source, no verdict.
      if ((coin?.reasons.get('swap_in_progress') ?? 0n) > 0n) return retry(entry, look, height, 'unavailable:swap_in_progress')
      const readBalance = coin?.balance ?? 0n
      const shieldable = coin?.shieldable ?? 0n
      // More than the account holds now: the reading and the balance are not of one state.
      if (readBalance > balance) return retry(entry, look, height, 'unavailable:balance_moved')
      // Coins that landed after the reading (the settled reading holds everything up to the tip it was asked at). A late crumb may stay
      // behind (below); more than that is a part of the deposit, and the kit is not used on the rest: looked at again, settled anew.
      if (balance - readBalance > balance / UNREAD_TOLERANCE_DIVISOR) return retry(entry, look, height, 'unavailable:balance_moved')
      // 3. The amount: all of it, or the part the reading lets through when the contract takes a return of that part.
      if (shieldable < balance) {
        const less = returnableOf(balance, shieldable, live.minimum, { minDeposit: denom.minDeposit, ...(kit.minBalance !== undefined ? { atLeast: kit.minBalance } : {}) })
        const fewer = less === undefined ? undefined : splitReturn(less, kit, live.minimum, denom.minDeposit)
        if (fewer) plan = fewer
        // A crumb is not in the reading yet and the rest does not make a return without it: asked again when it has been read.
        else if (readBalance < balance) return retry(entry, look, height, 'unavailable:balance_moved')
        // Else the reading covers the balance and holds back too much of it: the leaf's own checks refuse the whole, below, and record it.
      }
    }
    // 4. The leaf, by the attest route's checks, for exactly this plan.
    const returned = plan
    const answer = await outsideRecordReserve(() => issueScreenedReturn(attest, {
      account: kit.account, nonce: account.nonce,
      slots: returned.map(({ slot, amount }: SplitSlot) => ({ k: slot.k, inner: fromHex32(slot.inner), innerHex: slot.inner, denom: kit.denom, amount })),
    }, () => {
      screenedToday++
      return undefined
    }))
    if (answer.status !== 200) {
      const kind = typeof answer.body.kind === 'string' ? answer.body.kind : String(answer.body.code ?? 'error').toLowerCase()
      // No verdict: the node could not attest now, or the nonce moved between two reads.
      if (answer.status !== 403) return retry(entry, look, height, `unavailable:${kind}`)
      // What the attestation refuses without a screening: the slots or the coins are not what the node read a moment ago.
      if (kind === 'inner_seen') {
        drop(entry, 'used')
        return 'raced'
      }
      if (kind === 'unknown_account' || kind === 'bad_slot') {
        drop(entry, 'invalid')
        return 'dropped'
      }
      if (kind === 'insufficient_balance') return retry(entry, look, height, 'unavailable:balance_moved')
      // The accounting does not know the account the proxy just returned: behind, not a verdict.
      if (kind === 'not_account') return retry(entry, look, height, 'unavailable:account_unread')
      // The screening itself refused (the account, or a source of its coins), and wrote so on the record: nothing is returned, the kit
      // stays, and this is what counts against it today.
      store.note(key, { attempts: attempts + 1, attemptsDay: today })
      later(entry, look, height, REFUSED_WAIT_BLOCKS[attempts] ?? (today + 1) * KIT_DAY_BLOCKS - height, `refused:${kind}`)
      count('refused')
      totals.refused++
      log(`HOPS node: a return kit's coins were not returned: this node issues no screened-return leaf for them (${kind}; see the screening record). The kit stays; the owner returns such coins with the swap code`)
      return 'refused'
    }
    const expiry = answer.body.expiry_height
    if (typeof expiry !== 'number' || !answer.body.attestation) return retry(entry, look, height, 'unavailable:leaf')
    const sent = await (params.send ?? relayRequest)(relay, { msgs: [orderReturnMessage(kit, account.nonce, returned, answer.body.attestation as Record<string, unknown>, expiry)] }, OWN_RETURN)
    if (sent.status === 200 && sent.body.status === 'submitted') {
      drop(entry, 'returned')
      count('returned')
      // Less than the balance: the held-back part stays on the account, for the owner.
      if (returned !== whole) count('returned_less')
      totals.returned++
      return 'returned'
    }
    const code = String(sent.body.code ?? '')
    const refusedBy = typeof sent.body.kind === 'string' ? sent.body.kind : ''
    // Two nodes racing: the second return finds the slots used or the coins gone. Expected, not an error to alert on.
    if (code === 'INNER_SEEN' || code === 'BAD_NONCE' || (code === 'CHAIN_REFUSED' && ['InnerSeen', 'InsufficientAccountBalance', 'OrderInvalid', 'BadNonce'].includes(refusedBy))) {
      if (await anyInnerSeen(kit)) {
        drop(entry, 'used')
        return 'raced'
      }
      return retry(entry, look, height, 'relay:chain_refused')
    }
    // The account's slots were refreshed since the kit was made, or the account is none: this kit can never run.
    if (code === 'BAD_SLOT_PATH' || code === 'UNKNOWN_ACCOUNT' || code === 'DUPLICATE_SLOT') {
      drop(entry, 'invalid')
      return 'dropped'
    }
    // No answer from the chain or a full signer queue: soon again. Any other refusal does not clear in a few blocks. Neither counts
    // against the kit: the relay refused to send, the screening refused nothing.
    if (code === 'BUSY' || (code === 'RELAY_UNAVAILABLE' && refusedBy !== 'balance_floor')) return retry(entry, look, height, `relay:${code.toLowerCase()}`)
    later(entry, look, height, RELAY_REFUSED_WAIT_BLOCKS, `relay:${code.toLowerCase() || 'refused'}`)
    count('relay_refused')
    return 'retry'
  }

  const summary = (outcome: ReturnKitTick['outcome'], rest: Partial<ReturnKitTick> = {}): ReturnKitTick => {
    lastOutcome = outcome
    return { outcome, looked: 0, returned: 0, refused: 0, raced: 0, dropped: 0, ...rest }
  }
  const round = async (): Promise<ReturnKitTick> => {
    if (!store.size()) return summary('idle')
    if (clock() < chainQuietUntil) return summary('chain_unavailable')
    // What `POST /relay` asks of the node before it sends anything: active, its key registered, the emergency exit closed.
    if (relay.monitor.signerGate(relay.submitter.address).open === false) return summary('not_serving')
    // And where `POST /attest/screened-return` issues no leaf (Bunker-P, a pause of new money), no kit is run.
    if (screenedReturnClosed(attest)) return summary('paused')
    const chainDown = () => {
      chainFailures = Math.min(chainFailures + 1, 16)
      chainQuietUntil = clock() + Math.min(2 ** chainFailures * 1_000, 600_000)
      count('chain_unavailable')
      return summary('chain_unavailable')
    }
    let started: number
    try {
      started = await chain.height()
    } catch (_error) {
      return chainDown()
    }
    acted = false
    const expired = store.sweep(started)
    for (const key of [...looks.keys()]) if (!store.get(key)) looks.delete(key)
    const due = store.list().filter(entry => lookOf(entry).nextLook <= started)
      .sort((left, right) => lookOf(left).nextLook - lookOf(right).nextLook || left.addedHeight - right.addedHeight).slice(0, maxPerTick)
    const result = { looked: 0, returned: 0, refused: 0, raced: 0, dropped: expired }
    const read = (entry: StoredKit) => balanceOf(entry.kit).then(balance => balance, () => undefined)
    /** The height a balance is known at: read after it, so the balance stood then at the latest (never the tick's start). */
    const heightNow = () => chain.height().then(height => height, () => undefined)
    for (let start = 0; start < due.length; start += BALANCE_READS_AT_ONCE) {
      const batch = due.slice(start, start + BALANCE_READS_AT_ONCE)
      const balances = await Promise.all(batch.map(read))
      const readAt = await heightNow()
      result.looked += batch.length
      // Not one answer to the first reads: the chain is away, not these accounts.
      if (start === 0 && (readAt === undefined || balances.every(balance => balance === undefined))) return chainDown()
      for (const [index, entry] of batch.entries()) {
        // The kit may have left meanwhile (an offer's sweep or eviction).
        if (store.get(returnKitKey(entry.kit)) !== entry) continue
        let balance = balances[index]
        let height = readAt
        // A return was asked for since the batch was read (a leaf, a block's wait for the transaction): this kit is read afresh.
        if (acted) {
          balance = await read(entry)
          height = await heightNow()
        }
        let outcome: Outcome
        try {
          outcome = balance === undefined || height === undefined ? retry(entry, lookOf(entry), started, 'unavailable:chain') : await run(entry, balance, height)
        } catch (_error) {
          outcome = store.get(returnKitKey(entry.kit)) ? retry(entry, lookOf(entry), height ?? started, 'unavailable:chain') : 'dropped'
        }
        if (outcome === 'returned') result.returned++
        else if (outcome === 'refused') result.refused++
        else if (outcome === 'raced') { result.raced++; count('raced'); totals.raced++ }
        else if (outcome === 'dropped') result.dropped++
        // The day's leaves are spent: the kits that would need one wait for tomorrow; the others are still looked at next tick.
        else if (outcome === 'budget') count('screenings_spent')
      }
    }
    chainFailures = 0
    return summary('ran', result)
  }

  const tick = async (): Promise<ReturnKitTick> => {
    if (running) return { outcome: 'busy', looked: 0, returned: 0, refused: 0, raced: 0, dropped: 0 }
    running = true
    try {
      return await round()
    } finally {
      running = false
    }
  }

  return {
    offer, tick,
    start() {
      if (timer) return
      timer = setInterval(() => { tick().catch(() => count('failed')) }, params.intervalMs ?? 30_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
    status: () => ({ kept: store.size(), ...totals, ...(lastOutcome ? { lastOutcome } : {}) }),
  }
}
