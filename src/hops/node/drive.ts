import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { fromBech32 } from '@cosmjs/encoding'

import { isAccountAddress } from '../../v2/node/contract'
import { outsideRecordReserve } from '../../v2/screening/log'
import { toHex } from '../primitives/bytes'
import { ParsedExecuteMsg } from '../protocol/messages'
import { HttpAnswer, SpendAttestation } from './attest'
import { HopsChain } from './chain'
import { admissionWindows, isRescueBuild } from './monitor'
import {
  DriveEnvelope, DriveEscrow, EscrowOrder, escrowOrderJson, escrowSource, escrowSwapMemo, MAX_DRIVE_BLOCKS, parseDriveEnvelope, parseDriveRequest, parseEscrowOrder, samePlan,
} from './driveEnvelope'
import { DriveProver, DriveProverError, DriverExit, DriverNote, DriverNotes } from './driveProver'
import { DriveKeys, openEnvelope } from './driveSeal'
import { DriveSnapshot, DriveSnapshots } from './driveSnapshot'
import { DriveNoteRecord, DrivePackage, DriveStore, lineHashOf, MAX_NOTE_RECORDS } from './driveStore'
import { NothingSentError } from './holds'
import { RelayDeps, RelayRefusal, relayRequest } from './relay'
import { SubmissionFailedError, toContract } from './submitter'

/**
 * The drive role, the node's side of Stage B (the driven exit; docs/hops-node.md "Drive"): the intake of `POST /drive` and the loop
 * that pays a swap vault's notes to their home while the person's page is closed.
 *
 * A person starts a swap whose vault is made for that one swap. Its home is the swap's destination (a payout in RUNE) or the swap's
 * escrow (every other payout). Their page seals a **driver package** to this node's `drive_key` and hands it over; it may then close.
 * The package holds the vault's spend key without its device factor. By the circuit's rule F10 a proof made with it pays a note to
 * the home its key binds and to no other address. So all this node can do with a package is pay each note home, at a time of its
 * choice, or not at all. (The one other power of the key, a SLOW request to any address, this node never uses: it has no code that
 * builds one. A standby and the person's own page end such a request by paying the note home.)
 *
 * **Intake.** The envelope is opened with the drive key and parsed strictly (driveEnvelope.ts). Whether the package is one is
 * vault-core's own word: the node runs `hops-vault driver notes` on it with its current reading of the chain, and what that refuses
 * is refused. The answer names the homes, the standby height (0: this node is the driver, else the standby) and, for a swap vault,
 * the escrow its home is, with its order (the package's own: vault-core binds a vault whose home is a contract to exactly that order;
 * an envelope cannot name one), and for each generation whether its header is written on chain and its SLOW class: a package is taken only
 * when every header is written and of class 3 (the vault exists, and a SLOW request on it waits 30 days). Then: `expires_height` at most 28
 * days ahead; every home an address of this chain, and a contract
 * only as the escrow the package names, and never one the proxy refuses to pay (`config.refused_recipients`, asked again before every
 * proof); an escrow only under the factory the operator set (`HOPS_DRIVE_ESCROW_FACTORY`), and only
 * when that factory's own `address { order }` is the home; and the destinations (a home as a withdrawal's recipient, an escrow order's
 * destination as the destination of the swap memo the escrow sends) looked up in the node's own lists: the operator's list, the last
 * verified Ozone snapshot, the flags Ozone returned in the last day, each with the same key's other encodings. A flagged or unreadable
 * destination refuses the package, so the person sees it at once. That look asks nothing online and writes no line on the screening
 * record unless a list flags an address: the full screening, with its record line, is made when a payment is about to be public (the
 * relay's own of the home at each payment; the escrow's destination before each payment into it and before each swap). The same envelope again is answered as before; the same package with another plan is not taken (the first
 * stays), and neither is another package of a vault the node keeps already (the same vault with another standby height: `409`, kind `vault`). A client's allowance, a day's total and the store's cap bound it. (The store's cap is what packages past their expiry with
 * notes still unpaid count against, too: `hops.drive.overdue` shows them.)
 *
 * **The loop**, on the node's tick, looks at each package when it is due: it builds the chain snapshot the prover reads, asks
 * `driver notes`, and for each of the vault's notes that is payable and due pays it: `driver pay` makes the `withdraw` to home with its
 * proof (one proof at a time, each with a time limit), and the node sends it as its own relay through `relayRequest`, so the relay's
 * checks apply (the independent verifier, the screen of the recipient, the balance floor, the signer's queue).
 *
 * - **Due.** A note takes its time from the plan when the node first sees it admitted: by `cm_hint` where an entry names it, else the
 *   next entry in the plan's order (the notes in leaf order: a return's slots become leaves in its order; the notes do not exist when
 *   the plan is made, so their order is all that tells them apart). An entry with `after_blocks` (the relative plan) gives the note's
 *   admission height plus that offset: the height of the note's leaf in the chain's notes feed, so the times spread from the deposit
 *   whenever it comes, and every node that holds the envelope computes the same ones. An entry with `not_before_height` gives that
 *   absolute height. A note beyond the plan's entries (a second return into the vault) takes the relative entries again, from its own
 *   admission; with none, it is due at once. A change note (the rest of a note paid in part) is due at once. And so is any note with
 *   a SLOW request pending on it, whatever the plan says.
 * - **Standby.** A package with a standby height is left alone until the chain is past it (`standby_due`); then it is driven like any
 *   other, for what is left. A standby whose envelope carries `standby_after_blocks` is read from the hand-over on and pays a note
 *   that is still unspent that many blocks after the note's own admission, and not before (not for the plan's time, not for a SLOW
 *   request: until then the driver is the one to act), so a deposit that comes after the standby height is not proved by both.
 * - **Never twice.** Before a proof is made, the height its `withdraw` expires at is written on the note's record. Until the relay
 *   says for certain that nothing was sent, or the chain is past that height, or the note shows spent, no other `withdraw` of the note
 *   is made, across a restart too. A note the chain shows spent (by this node, by the standby or the driver, or by the person's own
 *   page) is done.
 * - **Too large for one payment.** A payment above 80 % of its denomination's `eff(V2)` would need a second proof, which a driver cannot
 *   make. A note above that leaves in parts of 80 % of `eff(V2)` each (`driver pay --amount`): a part spends the note and leaves the rest
 *   in a change note, which the next look finds and pays at once, part by part. The first part ends a SLOW request on the note.
 * - **An escrow home.** Before the first `withdraw` the escrow must stand: the node reads the chain, and creates it at the factory
 *   if no contract is there (`create { order }`, after asking the factory once more that the order's address is the home; an escrow
 *   there with another order stops the package). After a payment has landed,
 *   and whenever the escrow holds at least the order's `min_part`, the node starts its swap (`swap {}`, the destination screened again
 *   first). `RateBelowMinimum` and `BelowMinimumPart` are not errors: the node tries again later, up to the package's expiry. A swap that
 *   THORChain refunds (the RUNE is back at the escrow with nothing new paid in) is not sent again at once: the next waits 10 blocks, then
 *   20, 40, up to a day; a new payment into the escrow is swapped at once.
 * - **A payout astray.** `driver notes` lists the payout queue's items that come from the vault's notes, each with what queued it. A
 *   released SLOW request that is not on its way home is a payout a holder of the package started (the spend key is all a SLOW request
 *   needs): the node has the binary make its `queue_redirect_home` (`driver redirect-home`) and relays it, with the same bookkeeping as
 *   a payment. A FAST payout that does not pay home is the owner's own withdrawal (to another address than home a FAST proof needs the
 *   device factor, rule F10, which no package holds): it is left alone, and does not keep the package.
 * - **Kept until its expiry.** A package stays until `expires_height`, also when every note it found is spent: the pay-in's standing
 *   order allows further returns into the same vault (a second send to the same pay-in), and a package that left at the first reading
 *   with every note spent would leave those notes to nobody. Once nothing waits, it is looked at every 100 blocks; a note that comes
 *   later and that the plan has no entry left for is paid at once.
 * - **Expiry.** Past `expires_height` the node stops waiting for the plan: every payable note is paid home at once, a standby
 *   included. A package is never dropped while its vault has an unspent note, a note in admission, a pending SLOW request or a
 *   released SLOW request not on its way home: it leaves only when a reading of the chain shows none of them, or a day (14,400 blocks)
 *   after its expiry, whatever is unpaid then (with one line in the log; the owner has the swap code).
 * - **Every state of the node.** The packages are read and their records brought up to the chain whatever the node may do, and one past its
 *   expiry with nothing left leaves (a day after the expiry, whatever is left). While the node sends nothing (it is not active, its key is not
 *   registered, the emergency exit is open) and in **Bunker-P** (no proof is taken; the proxy cancels pending SLOW requests) nothing is paid.
 *   In **Bunker-K** a driver's proof pays no home, so the plan's payments wait for the mode to end; but a note with a pending SLOW request
 *   leaves by the proof-free exit to home (`driver exit-home`: the lock, the audits, the reveal, relayed), and a released request in the
 *   queue is redirected home with the destination proof (`driver redirect-home --mode bunker-k`).
 *
 * Nothing of a package is in the node's log or its metrics but its fingerprint, and that only where something went wrong: no destination,
 * no amount, no key. The screening record (the node's own file of screening decisions) names a home or a destination only where a payment
 * to it was about to be public, or where one of the node's lists flagged it at the hand-over; a hand-over that passes writes nothing there.
 *
 * **What a standby learns, and when.** The intake cannot leave a package sealed: its role (the standby height is inside the package), its
 * homes, its escrow and its headers are the prover's reading of it, and a client wants a refusal at once. So a standby opens the package at
 * the hand-over exactly as a driver does and learns the same: the pay-in to home link, the homes, the escrow's order with its destination,
 * the standby height, and whatever notes are there already. From then to its height it does nothing with it: the package is not read
 * again, nothing is screened, logged or sent, and the package lies sealed under the store key on disk and in memory (the homes and the
 * escrow's order of its record are kept beside it, in the same sealed file and in memory).
 */
export const DEFAULT_DRIVE_PACKAGES_PER_DAY = 500
export const DEFAULT_DRIVE_LOOKS_PER_TICK = 16
export const DEFAULT_DRIVE_PAYS_PER_TICK = 4
/** Blocks a driver's `withdraw` is valid for (about 12 minutes): long enough to land, short enough that an attempt that died frees its note soon. */
export const DEFAULT_DRIVE_EXPIRY_BLOCKS = 120
/** The drive key is signed anew when its signature is this many blocks old (an hour): a client need not take one much older. */
export const DRIVE_KEY_SIGN_BLOCKS = 600
/** Escrow creations this node sends for one package at most (transactions that went out; one that never left the node is not counted). */
const MAX_ESCROW_CREATES = 3
/** How long a package with notes that wait is left unlooked at most: a SLOW request filed on one is then seen within about 10 minutes (its delay is 30 days). */
const WATCH_BLOCKS = 100
/** While the node does not pay (not serving, Bunker-P, Bunker-K with nothing to end): how often a package with something due is read all the same (two minutes). */
const QUIET_LOOK_BLOCKS = 20
const MAX_TRANSIENT_WAIT_BLOCKS = 100
/** The wait after a refusal that does not clear in a few blocks (an hour). */
const REFUSED_WAIT_BLOCKS = 600
/** The wait after a destination was refused by the screen at a payment (a day). */
const LISTED_WAIT_BLOCKS = 14_400
/** A proof is made from a reading of the chain at most this many blocks old (the binary itself refuses one more than ten behind). */
const MAX_SNAPSHOT_LAG_BLOCKS = 5
/**
 * How long past its expiry a package is kept at most (a day), whatever of its vault is unpaid. Until then an unspent note, a note in admission, a
 * pending SLOW request or a released one astray keeps it, and everything payable is tried at once and again.
 */
export const DROP_AFTER_EXPIRY_BLOCKS = 14_400
/** How long a redirect that may have gone out keeps its item from another one (a redirect carries no expiry of its own). */
const REDIRECT_OPEN_BLOCKS = 20
/** The same for an exit to home in Bunker-K (its messages carry no expiry either). */
const EXIT_OPEN_BLOCKS = 20
/** The SLOW class of a vault made for one swap (432,000 blocks, about 30 days): the only one a package is taken under. */
const DRIVEN_SLOW_CLASS = 3
/**
 * The wait before the next `swap {}` when the escrow's RUNE came back with nothing new paid in (a swap THORChain refunded): this long after the
 * last swap the first time, twice as long each further time, a day at most.
 */
const SWAP_REFUND_WAIT_BLOCKS = 10
const MAX_SWAP_REFUND_WAIT_BLOCKS = 14_400
const DAY_MS = 86_400_000
/** The relay's `client` of the node's own payments: no address, and no client's quota is touched. */
const OWN_DRIVE = 'drive'
// FU-N2 (errata E-107): `SwapInFlight`, a secured coin's last swap may not have run yet, clears in a few blocks as the other two do.
const ESCROW_SOFT_REFUSALS = ['RateBelowMinimum', 'BelowMinimumPart', 'SwapInFlight']
const ESCROW_ERRORS = [...ESCROW_SOFT_REFUSALS, 'InvalidOrder', 'InvalidQuote', 'NotFactory', 'NotEscrow', 'WrongAddress', 'FactoryHasAdmin', 'NothingToSend']
/** The escrow contract's error identifier in a refusal's text (its errors start with their name). */
export const escrowErrorOf = (log: string): string | undefined => ESCROW_ERRORS.find(name => new RegExp(`\\b${name}\\b`).test(log))

/** FU-N2 (errata E-107): the bank denomination of the coin an order's escrow swaps from (RUNE, or its `from`), which the node reads the escrow's balance in. */
export const escrowDenomOf = (order: EscrowOrder): string => escrowSource(order.from)!.denom
/**
 * Whether the escrow's balance of that coin may carry a swap. A secured coin is held as shares of its THORChain pool and the escrow counts its
 * value (`secured_value`), which the node does not read: any balance may, and the escrow's dry run says `BelowMinimumPart` (a soft refusal) if not.
 */
export const escrowSwappable = (order: EscrowOrder, balance: bigint): boolean => (escrowSource(order.from)!.secured ? balance > 0n : balance >= order.minPart)
/** The `thorchain_deposit` asset the escrow sends its swap in, as the proxy's calls name it (relayScreen.ts reads its chain and `synth`). */
const depositAssetOf = (order: EscrowOrder): Record<string, unknown> => {
  const source = escrowSource(order.from)!
  return { chain: source.chain, symbol: source.symbol, ticker: source.ticker, ...(source.secured ? { secured: true } : {}), ...(source.synth ? { synth: true } : {}) }
}

/**
 * Whether a failed `submit` of the node's own says for certain that no transaction left the node: no answer before the broadcast, or the submitter's
 * own refusal before it (the contract refused the dry run, the gas is above the maximum; its codes are below zero, a chain's never are).
 */
const neverBroadcast = (error: unknown): boolean => error instanceof NothingSentError || (error instanceof SubmissionFailedError && error.code < 0)

/** What the drive role reads of contracts other than the proxy: the escrow factory and the escrows. */
export type DriveEscrowChain = {
  /** A smart query of a contract at the latest height. Throws with the contract's error text when it refuses. */
  query(contract: string, message: Record<string, unknown>): Promise<unknown>
  /** Whether a contract stands at `address`. Throws when the chain gives no answer. */
  contractAt(address: string): Promise<boolean>
}

export type DriveTick = {
  /**
   * `not_serving`: the node sends nothing now (not active, its key not registered, the emergency exit open); `paused`: Bunker-P, in which the proxy
   * takes no proof and cancels pending SLOW requests. In both the packages are still read and those with nothing left leave at their expiry.
   */
  outcome: 'idle' | 'ran' | 'busy' | 'not_serving' | 'paused' | 'chain_unavailable'
  /** Packages looked at. */
  looked: number
  paid: number
  swapped: number
  done: number
}

export type Driver = {
  /** `drive_key` of `GET /node`: the X25519 public key packages are sealed to (hex). */
  publicKey(): string
  /**
   * `drive_key_signature` of `GET /node`: the node's hot key's signature over its drive key (protocol/signed.ts `driveKeyDigest`), with the
   * height it was signed at. Undefined until the first one is made (a moment after the start), and where the node was given no signer.
   */
  keySignature(): { signedHeight: number; signature: string } | undefined
  /** The swap-escrow factory this node creates escrows at and the escrow code's checksum, if it drives escrow payouts. */
  escrow(): { factory: string; codeChecksum: string } | undefined
  /** `POST /drive`. `spend`: the client's allowance of packages today (the router's), spent before the prover is asked. */
  offer(body: unknown, spend?: SpendAttestation): Promise<HttpAnswer>
  tick(): Promise<DriveTick>
  start(): void
  stop(): void
  status(): { kept: number; paid: number; swapped: number; redirected: number; lastOutcome?: DriveTick['outcome'] }
}

/**
 * What a look may do, by the node's state and the proxy's mode. `pay`: Normal and Alarm, everything. `bunker-k`: a driver's proof pays no home there
 * (without the device factor only a rescue, which a driven vault has none of), so the plan's payments wait; what cannot wait is done the way
 * vault-core gives for the mode: a note with a pending SLOW request leaves by the proof-free exit to home (`driver exit-home`), and a released
 * request in the queue is redirected home with the destination proof (`driver redirect-home --mode bunker-k`). `none`: the node sends nothing
 * (it is not serving, or Bunker-P, which takes no proof and cancels pending SLOW requests): the package is read, its record brought up to the
 * chain, and it leaves when it is past its expiry with nothing left.
 */
type Acting = 'pay' | 'bunker-k' | 'none'

type Look = {
  nextLook: number
  /** While the node does not pay (`bunker-k`, `none`): a package a look did nothing for is not looked at again before this height. */
  quietUntil: number
  failures: number
  /** Per note: the height before which it is not tried again, and how often it failed in a row. */
  noteNext: Map<string, number>
  noteFailures: Map<string, number>
  /** Per queue item: the height before which its redirect is not tried again. */
  redirectNext: Map<string, number>
  escrowNext: number
  escrowFailures: number
  /** An escrow's destination is not screened again before this height (it was refused, or the screening gave no answer). */
  destinationNext: number
  swapNext: number
  swapFailures: number
  /** The height before which no swap is sent because the last one was refunded (0: none); set anew at each look from the package's record. */
  swapRefundUntil: number
  /** NODE STEP 3: the notes of another coin than the escrow swaps from, counted once each (they are never paid into it). */
  otherCoin: Set<string>
}

/** How often a package without notes yet is looked at, by its age in blocks: most swaps are paid within the hour, a package can wait four weeks. */
const strideOf = (age: number): number => (age < 1_200 ? 5 : age < 14_400 ? 20 : 100)

export const createDriver = (params: {
  keys: DriveKeys
  store: DriveStore
  prover: DriveProver
  snapshots: DriveSnapshots
  chain: Pick<HopsChain, 'height' | 'balances' | 'watchThreshold'>
  relay: RelayDeps
  prefix: string
  /**
   * The one escrow factory this node creates escrows at and the escrow code's checksum (`HOPS_DRIVE_ESCROW_FACTORY`,
   * `HOPS_DRIVE_ESCROW_CODE_CHECKSUM`), with the reader of the factory; without all three, a package with an escrow home is refused.
   */
  escrowFactory?: string
  escrowCodeChecksum?: string
  escrowChain?: DriveEscrowChain
  perDay?: number
  maxLooksPerTick?: number
  maxPaysPerTick?: number
  expiryBlocks?: number
  intervalMs?: number
  clock?: () => number
  /**
   * The node's hot key (`attest_vk`) signing its drive key at a height (the signer's typed request `drive_key`): what a client checks against
   * the registry before it seals a package to `drive_key`. Without it `GET /node` carries no signature.
   */
  signKey?: (driveKey: string, signedHeight: number) => Promise<string>
  /** Tests: the relay a payment goes through (`relayRequest`). */
  send?: typeof relayRequest
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): Driver => {
  const { keys, store, prover, snapshots, chain, relay } = params
  const metrics = params.metrics ?? noRelayMetrics
  const log = params.log ?? (() => undefined)
  const clock = params.clock ?? Date.now
  const perDay = params.perDay ?? DEFAULT_DRIVE_PACKAGES_PER_DAY
  const maxLooksPerTick = params.maxLooksPerTick ?? DEFAULT_DRIVE_LOOKS_PER_TICK
  const maxPaysPerTick = params.maxPaysPerTick ?? DEFAULT_DRIVE_PAYS_PER_TICK
  const expiryBlocks = params.expiryBlocks ?? DEFAULT_DRIVE_EXPIRY_BLOCKS
  for (const [name, value, min, max] of [['perDay', perDay, 1, 1_000_000], ['maxLooksPerTick', maxLooksPerTick, 1, 10_000], ['maxPaysPerTick', maxPaysPerTick, 1, 1_000],
    ['expiryBlocks', expiryBlocks, 20, 3_600]] as const) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid drive bound ${name}`)
  }
  // A payment's home and an escrow's destination are screened by the relay's own screen: without it the role does not run.
  const screen = relay.screen
  if (!screen) throw new Error('The drive role needs the relay screen')
  if (params.escrowFactory !== undefined && (!params.escrowChain || !isAccountAddress(params.escrowFactory, params.prefix) || !/^[0-9a-f]{64}$/.test(params.escrowCodeChecksum ?? ''))) {
    throw new Error('Invalid drive escrow factory')
  }
  const count = (name: string, by = 1) => metrics.count(`hops.drive.${name}`, by)

  /** The day's count of packages taken (UTC). In memory: after a restart the store's cap still holds. */
  let day = Math.floor(clock() / DAY_MS)
  let takenToday = 0
  const rollover = () => {
    const today = Math.floor(clock() / DAY_MS)
    if (today === day) return
    day = today
    takenToday = 0
  }

  const looks = new Map<string, Look>()
  const lookOf = (entry: DrivePackage): Look => {
    let look = looks.get(entry.fingerprint)
    // A standby is first looked at when its height has passed; one with `standby_after_blocks` from the hand-over on (its time counts from each
    // note's admission, which it reads from the chain).
    if (!look) looks.set(entry.fingerprint, look = { nextLook: entry.role === 'standby' && entry.envelope.standbyAfterBlocks === undefined ? entry.standbyAfterHeight + 1 : 0, quietUntil: 0, failures: 0, noteNext: new Map(), noteFailures: new Map(),
      redirectNext: new Map(), escrowNext: 0, escrowFailures: 0, destinationNext: 0, swapNext: 0, swapFailures: 0, swapRefundUntil: 0, otherCoin: new Set() })
    return look
  }
  const totals = { paid: 0, swapped: 0, redirected: 0 }
  /** The height of the last round: what `hops.drive.overdue` counts against. */
  let lastHeight = 0
  metrics.gauge('hops.drive.overdue', () => store.list().filter(entry => entry.envelope.expiresHeight < lastHeight).length)
  let lastOutcome: DriveTick['outcome'] | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let running = false
  let chainFailures = 0
  let chainQuietUntil = 0
  /** One line an hour at most for each kind of trouble: a line per package and tick would date the swaps in the log. */
  const warned = new Map<string, number>()
  const warn = (kind: string, line: string) => {
    if (clock() - (warned.get(kind) ?? -Infinity) < 3_600_000) return
    warned.set(kind, clock())
    log(line)
  }

  // ------------------------------------------------------------------------------------------- the key's signature

  let keySignature: { signedHeight: number; signature: string } | undefined
  let signing = false
  /** Signs the drive key anew when there is no signature yet or the last is DRIVE_KEY_SIGN_BLOCKS old, at the height of the node's last reading of the chain. */
  const refreshKeySignature = async (): Promise<void> => {
    const height = relay.monitor.snapshot()?.height
    if (!params.signKey || signing || height === undefined || height < 1) return
    if (keySignature && height >= keySignature.signedHeight && height - keySignature.signedHeight < DRIVE_KEY_SIGN_BLOCKS) return
    // The signer takes no height below its last (a reading that went back): the last signature stands.
    if (keySignature && height < keySignature.signedHeight) return
    signing = true
    try {
      keySignature = { signedHeight: height, signature: await params.signKey(toHex(keys.current.publicKey), height) }
      count('key_signed')
    } catch (_error) {
      count('key_sign_failed')
      warn('key_sign', 'HOPS node: the drive key could not be signed (the signer gave no signature); GET /node carries the last one, or none')
    } finally {
      signing = false
    }
  }

  // ------------------------------------------------------------------------------------------------ screening

  /**
   * The addresses a package pays, as the messages the relay's screen reads (relayScreen.ts): a home as a withdrawal's recipient, an escrow
   * order's destination as the destination of the swap memo the escrow sends (`=:ASSET:DESTINATION:LIMIT`, from the order's coin: RUNE, or its
   * `from`, errata E-107).
   */
  const destinationMessages = (homes: readonly string[], order?: EscrowOrder): ParsedExecuteMsg[] => [
    ...homes.map(home => ({ variant: 'withdraw', body: { recipient: home }, canonical: {} })),
    ...(order ? [{ variant: 'account_call', canonical: {}, body: { calls: [{ thorchain_deposit: { asset: depositAssetOf(order), memo: escrowSwapMemo(order) } }] } }] : []),
  ] as ParsedExecuteMsg[]
  /**
   * The relay's own screen over them, when a payment to them is about to be public: asked online where the node does, and on the screening
   * record. Throws `RelayRefusal` as the relay does: 403 for a listed or unreadable destination, 503 when the screening has no answer.
   */
  const screenDestinations = (homes: readonly string[], order?: EscrowOrder): Promise<void> => screen(destinationMessages(homes, order))
  /**
   * The same addresses at the hand-over, hours or days before anything is paid: looked up in the node's own lists only. Nothing is asked online
   * and nothing is written on the screening record unless a list flags one (the refusal is then recorded, as every refusal is): a line with the
   * home or the destination and the time of the hand-over, which is close to the person's deposit, would let whoever reads the record join the
   * deposit to the destination, which the random payout times are there to prevent. Throws as `screenDestinations` does for a flagged or
   * unreadable one. `'no_list'`: this node has no local list (no verified snapshot yet): nothing is known, and the payment's screening decides.
   */
  const lookUpDestinations = async (homes: readonly string[], order?: EscrowOrder): Promise<'clean' | 'no_list'> =>
    (screen.local ? screen.local(destinationMessages(homes, order)) : 'no_list')

  // --------------------------------------------------------------------------------------------------- intake

  const invalid = (kind?: string): HttpAnswer => {
    count(kind ? `invalid.${kind}` : 'invalid')
    return { status: 400, body: { error: 'Invalid driver package', code: 'INVALID_REQUEST', ...(kind ? { kind } : {}) } }
  }
  const notNow = (kind: string, retryAfter?: number): HttpAnswer =>
    ({ status: 503, body: { error: 'This node takes no driver package right now. Ask another node.', code: 'DRIVE_UNAVAILABLE', kind }, ...(retryAfter !== undefined ? { retryAfter } : {}) })
  const quota = (kind: string, retryAfter: number): HttpAnswer =>
    ({ status: 429, body: { error: 'This node takes no more driver packages right now. Ask another node.', code: 'BUSY', kind }, retryAfter })
  const accepted = (entry: DrivePackage): HttpAnswer => ({ status: 202, body: { accepted: true, id: entry.fingerprint, role: entry.role, until: entry.envelope.expiresHeight } })
  const exists = (entry: DrivePackage): HttpAnswer => {
    count('conflict')
    return { status: 409, body: { error: 'This node holds this package already, with another plan; it keeps the first.', code: 'PACKAGE_EXISTS', id: entry.fingerprint } }
  }
  /** The vault is kept already, under another package (another standby height, say): one vault once, and the first stays. */
  const vaultExists = (entry: DrivePackage): HttpAnswer => {
    count('conflict_vault')
    return { status: 409, body: { error: 'This node holds a package of this vault already; it keeps the first.', code: 'PACKAGE_EXISTS', kind: 'vault', id: entry.fingerprint } }
  }
  const sameOrder = (left: EscrowOrder, right: EscrowOrder) => JSON.stringify(escrowOrderJson(left)) === JSON.stringify(escrowOrderJson(right))

  /**
   * The escrow a package's home is, by the package's own word (the prover's reading of it): one swap has one escrow, so every generation
   * of the package pays it, or none does. `refusal` otherwise, and for a home that is a contract without being the escrow the package names.
   */
  const escrowOf = (notes: DriverNotes): { escrow?: DriveEscrow & { codeChecksum: string }; refusal?: HttpAnswer } => {
    const named = notes.escrows?.[0]
    if ((notes.escrows?.length ?? 0) > 1 || (named && (notes.homes.length !== 1 || notes.homes[0].generation !== named.generation))) return { refusal: invalid('escrow_generations') }
    // An account address has 20 bytes; anything else is a contract. A contract is a home only as its own swap's escrow.
    if (!named && notes.homes.some(item => fromBech32(item.home).data.length !== 20)) return { refusal: invalid('home_contract') }
    return named ? { escrow: { factory: named.factory, order: named.order, codeChecksum: named.codeChecksum } } : {}
  }
  /** The address the factory creates this order's escrow at, by the factory's own `address { order }`. */
  const factoryAddressOf = async (escrow: DriveEscrow): Promise<unknown> =>
    ((await params.escrowChain!.query(escrow.factory, { address: { order: escrowOrderJson(escrow.order) } })) as { address?: unknown } | undefined)?.address

  const offer = async (body: unknown, spend?: SpendAttestation): Promise<HttpAnswer> => {
    const sealed = parseDriveRequest(body)
    if (!sealed) return invalid()
    // A node that is not active could not send a payment: the client asks the others.
    const gate = relay.monitor.signerGate(relay.submitter.address)
    if (gate.open === false) {
      count('offer_not_serving')
      return notNow(gate.reason, gate.reason === 'node_state_unknown' ? 30 : undefined)
    }
    // Errata E-10: the rescue build takes no withdrawal, fund or merge: a driven payout could never go (the ticks pay nothing the same way).
    if (isRescueBuild(relay.monitor.snapshot())) {
      count('offer_rescue_build')
      return { status: 409, body: { error: 'The Reserve runs its rescue build: it takes no private payment, so this node takes no driver package. Exits and sweeps home still go through.', code: 'RESCUE_BUILD' } }
    }
    const plaintext = openEnvelope(keys, sealed)
    if (!plaintext) return invalid('unsealable')
    // The package comes out of the plaintext as bytes and is never a string of this process (driveEnvelope.ts): both buffers are wiped, the
    // plaintext here and the package when the intake has ended, however it ends. What the node keeps of it is sealed (driveStore.ts).
    const envelope = parseDriveEnvelope(plaintext)
    plaintext.fill(0)
    if (!envelope) return invalid('envelope')
    try {
      return await take(envelope, spend)
    } finally {
      envelope.package.fill(0)
    }
  }
  const take = async (envelope: DriveEnvelope, spend?: SpendAttestation): Promise<HttpAnswer> => {
    // The same package again (only who holds it can send it): the same envelope is answered as before, at no cost; another plan is not taken.
    const lineHash = lineHashOf(envelope.package)
    const known = store.byLine(lineHash)
    if (known) return samePlan(known.envelope, envelope) ? accepted(known) : exists(known)
    let height: number
    try {
      height = await chain.height()
    } catch (_error) {
      return notNow('chain_unavailable', 10)
    }
    if (envelope.expiresHeight <= height) return invalid('expired')
    if (envelope.expiresHeight > height + MAX_DRIVE_BLOCKS) return invalid('expires_height')
    rollover()
    if (store.full()) {
      count('store_full')
      return quota('package_store_full', 600)
    }
    if (takenToday >= perDay) {
      count('day_spent')
      return quota('package_quota_total', 3_600)
    }
    const spent = spend?.()
    if (spent) {
      count('allowance_spent')
      return spent
    }
    // vault-core's own word on the package, at the node's current reading of the chain.
    let notes: DriverNotes
    let reading: DriveSnapshot | undefined
    try {
      reading = await snapshots.at(height)
      notes = await prover.notes(envelope.package, reading, height)
    } catch (error) {
      reading?.release()
      if (error instanceof DriveProverError && error.kind === 'refused' && (error.code === 'DRIVER_PACKAGE_INVALID' || error.code === 'DRIVER_REFUSED')) return invalid('package')
      count(error instanceof DriveProverError ? 'offer_prover_unavailable' : 'offer_chain_unavailable')
      return notNow(error instanceof DriveProverError ? 'prover_unavailable' : 'chain_unavailable', 30)
    }
    reading.release()
    const held = store.get(notes.fingerprint)
    if (held) return held.lineHash === lineHash && samePlan(held.envelope, envelope) ? accepted(held) : exists(held)
    // The vault is one: every generation's header stands on chain (a package of keys no header stands for drives nothing and would only fill the
    // store), and under the longest SLOW class (a standby may act four weeks later; under a shorter class a holder's SLOW request pays before that).
    if (!notes.headers) {
      count('offer_prover_outdated')
      warn('prover_outdated', 'HOPS node: the driver\'s prover does not say whether a package\'s header is on chain (`driver notes` without `headers`): no package is taken. Build hops-vault from the current release')
      return notNow('prover_unavailable', 600)
    }
    if (notes.headers.some(header => !header.written)) return invalid('header')
    if (notes.headers.some(header => header.slowClass !== DRIVEN_SLOW_CLASS)) return invalid('slow_class')
    // One vault once. Another package of a vault this node keeps (the same keys with another standby height: another fingerprint) replaces nothing
    // and is not taken: held twice, the node would prove each note once per entry, and one vault could fill the store.
    const vault = [...new Set(notes.headers.map(header => header.hd))]
    const twin = store.byVault(vault)
    if (twin) return vaultExists(twin)
    const role = notes.standbyAfterHeight > 0 ? 'standby' as const : 'driver' as const
    // A standby that would act only after its package has left acts never.
    if (role === 'standby' && notes.standbyAfterHeight >= envelope.expiresHeight) return invalid('standby_height')
    // `standby_after_blocks` is a standby's: a driver's envelope with it is a client's mistake (the role is the package's own word). And an offset,
    // the plan's or the standby's, that is as long as what is left of the package's life could never come before the expiry.
    if (envelope.standbyAfterBlocks !== undefined && (role !== 'standby' || envelope.standbyAfterBlocks >= envelope.expiresHeight - height)) return invalid('standby_after_blocks')
    if (envelope.plan.some(item => item.afterBlocks !== undefined && item.afterBlocks >= envelope.expiresHeight - height)) return invalid('after_blocks')
    // Errata E-89: the pay-in into the vault is third-party money and waits the return window in force (`effective_return`, up to 14,400 blocks
    // once the nodes vote it, incident mode on top: the proxy's own answer) before it is a note; a package that expires before its notes are
    // admitted pays every note home at once at its expiry, a burst that links by time. So the package must outlive that wait and the plan's
    // longest offset after it; the client sizes the package's life from GET /node `windows` (VERIFY-node, medium). The return window and not
    // the unattested wait (VERIFY2 L1, checked): a pay-in becomes the vault's notes only by a node's return kit, which returns it with that
    // node's screened-return leaf or not at all (returnKitWatcher.ts; returnKits.test.ts), so it never waits the unattested max(D, R); with
    // release B's D 1,200 and R 0 the larger bound would refuse every package shorter than 1,200 blocks for a wait none of them has.
    const entryWait = (() => { const snapshot = relay.monitor.snapshot(); return snapshot ? admissionWindows(snapshot)?.effective_return ?? 0 : 0 })()
    const longestOffset = Math.max(0, ...envelope.plan.map(item => item.afterBlocks ?? 0))
    if (entryWait > 0 && entryWait + longestOffset >= envelope.expiresHeight - height) return invalid('expires_before_admission')
    const homes = [...new Set(notes.homes.map(item => item.home))]
    if (homes.some(home => !isAccountAddress(home, params.prefix) || home === relay.deployment.proxy)) return invalid('home')
    // A home the proxy pays nothing to (THORNode's module accounts, `config.refused_recipients`): every payment there would be refused after its proof.
    const config = relay.monitor.snapshot()?.config
    if (!config) return notNow('node_state_unknown', 30)
    if (homes.some(home => config.refusedRecipients.includes(home))) return invalid('home_refused')
    const { escrow, refusal } = escrowOf(notes)
    if (refusal) return refusal
    if (escrow) {
      // Only at the factory the operator set, and only the escrow code the operator set: the node sends that contract a message of its own.
      if (!params.escrowFactory || !params.escrowChain || escrow.factory !== params.escrowFactory) return invalid('escrow_factory')
      if (escrow.codeChecksum !== params.escrowCodeChecksum) return invalid('escrow_code')
      let address: unknown
      try {
        address = await factoryAddressOf(escrow)
      } catch (error) {
        // The factory's own check of the order; anything else is no answer. NODE STEP 3: a factory whose escrow code predates errata E-107 cannot
        // read an order's `from` (its message parser refuses the unknown field): it never will, so the order is refused here as well, not waited for.
        const text = error instanceof Error ? error.message : ''
        if (escrowErrorOf(text) === 'InvalidOrder' || (escrow.order.from !== undefined && /unknown field `from`/.test(text))) return invalid('escrow_order')
        count('offer_chain_unavailable')
        return notNow('chain_unavailable', 10)
      }
      // vault-core computed the escrow's address itself when it read the package (the home is that address). The factory on chain must give the same
      // one: a withdrawal to any other address would never be swapped.
      if (homes.length !== 1 || address !== homes[0]) return invalid('escrow_home')
    }
    try {
      // In the node's own lists only: no online call, and no line on the record unless one flags an address (drive.ts `lookUpDestinations`).
      // Anyone can send a package, and a flag writes on the record: outside the record's reserve, as an attestation is.
      if (await outsideRecordReserve(() => lookUpDestinations(homes, escrow?.order)) === 'no_list') count('offer_no_local_list')
    } catch (error) {
      if (error instanceof RelayRefusal && error.answer.status === 403) {
        count('refused_destination')
        return { status: 400, body: { error: 'This node does not drive a swap to this destination (see its screening).', code: 'RECIPIENT_REFUSED',
          ...(typeof error.answer.body.kind === 'string' ? { kind: error.answer.body.kind } : {}) } }
      }
      count('offer_screening_unavailable')
      return notNow('screening_unavailable', 30)
    }
    const entry: DrivePackage = {
      fingerprint: notes.fingerprint, lineHash, sealed: store.seal(notes.fingerprint, envelope.package),
      envelope: { plan: envelope.plan, expiresHeight: envelope.expiresHeight, ...(envelope.standbyAfterBlocks !== undefined ? { standbyAfterBlocks: envelope.standbyAfterBlocks } : {}) }, role,
      standbyAfterHeight: notes.standbyAfterHeight, homes, vault, addedHeight: height, notes: {}, redirects: {},
      ...(escrow ? { escrow: { factory: escrow.factory, order: escrow.order, created: false, creates: 0, swaps: 0, swapReturns: 0 } } : {}),
    }
    let added: ReturnType<DriveStore['add']>
    try {
      added = store.add(entry)
    } catch (_error) {
      // Not written: not accepted (a package must survive a restart).
      count('store_failed')
      return notNow('store_unavailable', 60)
    }
    if (added === 'full') return quota('package_store_full', 600)
    if (added === 'exists') {
      // Two requests with the same package at once: the first one in is the one kept.
      const first = store.get(notes.fingerprint) ?? store.byLine(lineHash) ?? store.byVault(vault) ?? entry
      if (first.lineHash !== lineHash) return vaultExists(first)
      return samePlan(first.envelope, envelope) ? accepted(first) : exists(first)
    }
    takenToday++
    count(`accepted.${role}`)
    return accepted(entry)
  }

  // ----------------------------------------------------------------------------------------------------- loop

  const drop = (entry: DrivePackage, why: string) => {
    store.remove(entry.fingerprint)
    looks.delete(entry.fingerprint)
    count(`dropped.${why}`)
  }
  /** Writes a package's record; false when it could not be written (the change is then in memory only). */
  const save = (entry: DrivePackage): boolean => {
    try {
      store.save(entry.fingerprint)
      return true
    } catch (_error) {
      count('store.write_failed')
      warn('store', 'HOPS node: a driver package\'s record could not be written; nothing new is paid from it until it can')
      return false
    }
  }
  const remember = (entry: DrivePackage, last: string) => {
    if (entry.last === last) return
    entry.last = last
    save(entry)
  }
  const retry = (entry: DrivePackage, look: Look, height: number, last: string) => {
    look.failures = Math.min(look.failures + 1, 16)
    look.nextLook = height + Math.min(2 ** look.failures, MAX_TRANSIENT_WAIT_BLOCKS)
    remember(entry, last)
    count('retry')
  }
  const noteLater = (look: Look, cm: string, height: number, wait?: number) => {
    const failures = Math.min((look.noteFailures.get(cm) ?? 0) + 1, 16)
    look.noteFailures.set(cm, failures)
    look.noteNext.set(cm, height + (wait ?? Math.min(2 ** failures, MAX_TRANSIENT_WAIT_BLOCKS)))
  }

  /** Whether the node may send a transaction of its own now that earns it nothing: its relayer above the balance floor (sponsorship.ts). */
  const ownSendAllowed = async (): Promise<boolean> => {
    if (!relay.sponsorship) return true
    const denom = relay.monitor.snapshot()?.config.accountCreationFee?.denom ?? 'rune'
    return !relay.sponsorship.belowFloor((await chain.balances(relay.submitter.address)).get(denom) ?? 0n)
  }

  /**
   * The plan's time for a note the node sees admitted for the first time. `leaf`: the note's leaf as the chain's notes feed gives it (its
   * admission height, and whether it is a change note).
   *
   * Which entry: the one whose hint names the note; else, for the vault's notes in leaf order, the entries without a hint in the plan's order
   * (the notes do not exist when the plan is made, so nothing but their order can tell them apart: a return's slots become leaves in its
   * order). A note beyond the plan's entries (a second return into the vault) takes the entries with `after_blocks` again, in their order,
   * from its own admission; a plan of absolute heights has nothing to give it, and it is due at once. A change note, the rest of a note
   * paid in part, is due at once and takes no entry: its time came with the note it is the rest of.
   *
   * When: an entry with `after_blocks` gives the note's admission height plus the offset; one with `not_before_height` that height. Every
   * input is the chain's own (the leaf's index, height and origin) or the envelope's, so two nodes that hold the same envelope give a
   * note the same time without a word to each other, whenever each first looks.
   */
  const assign = (entry: DrivePackage, note: DriverNote, leaf: { height: number; change: boolean }): DriveNoteRecord => {
    const records = Object.values(entry.notes)
    if (leaf.change || records.some(record => record.change === note.cm)) return { notBefore: 0, admitted: leaf.height, state: 'waiting' }
    const plan = entry.envelope.plan
    const timeOf = (position: number) => (plan[position].afterBlocks !== undefined ? leaf.height + plan[position].afterBlocks! : plan[position].notBeforeHeight ?? 0)
    const taken = new Set(records.flatMap(record => (record.entry !== undefined ? [record.entry] : [])))
    const hinted = plan.findIndex((item, position) => item.cmHint === note.cm && !taken.has(position))
    if (hinted >= 0) return { notBefore: timeOf(hinted), entry: hinted, admitted: leaf.height, state: 'waiting' }
    // The note's number among those that take an entry without a hint, in leaf order.
    const seq = records.filter(record => record.seq !== undefined).length
    const open = plan.flatMap((item, position) => (item.cmHint === undefined ? [position] : []))
    const again = open.filter(position => plan[position].afterBlocks !== undefined)
    const position = seq < open.length ? open[seq] : again.length ? again[(seq - open.length) % again.length] : undefined
    return { notBefore: position === undefined ? 0 : timeOf(position), ...(position !== undefined ? { entry: position } : {}), admitted: leaf.height, seq, state: 'waiting' }
  }

  /**
   * A payment into an escrow is on its way to the order's destination: that one is screened here, when a payment is about to be public (at the
   * hand-over it was only looked up in the node's own lists), before an escrow is created or a proof made for coins this node would then not
   * swap. The home itself is the relay's to screen, as the recipient of the withdrawal it sends. False: not now; the package's payments wait.
   */
  const destinationCleared = async (entry: DrivePackage, look: Look, height: number): Promise<boolean> => {
    if (look.destinationNext > height) return false
    try {
      await screenDestinations([], entry.escrow!.order)
      return true
    } catch (error) {
      if (!(error instanceof RelayRefusal) || error.answer.status !== 403) {
        look.destinationNext = height + 10
        remember(entry, 'note:screening_unavailable')
        return false
      }
      count('destination_refused')
      warn('destination_refused', `HOPS node: driver package ${entry.fingerprint}: nothing is paid into its escrow: the swap's destination is refused by the screening now (see the screening record). The owner handles its notes with the swap code`)
      look.destinationNext = height + LISTED_WAIT_BLOCKS
      remember(entry, 'note:destination_refused')
      return false
    }
  }

  /** Whether the package's escrow stands (created by this node if no contract was there). False: not now; the package's payments wait. */
  const ensureEscrow = async (entry: DrivePackage, look: Look, height: number): Promise<boolean> => {
    const escrow = entry.escrow!
    if (escrow.created) return true
    if (look.escrowNext > height || !params.escrowChain) return false
    const home = entry.homes[0]
    const later = (wait: number, last: string) => {
      look.escrowNext = height + wait
      remember(entry, last)
      return false
    }
    const stands = async (): Promise<boolean | 'mismatch'> => {
      if (!await params.escrowChain!.contractAt(home)) return false
      // The address commits to the order (the escrow checks that at its creation); read it all the same before money goes there.
      const order = parseEscrowOrder(await params.escrowChain!.query(home, { order: {} }))
      return order && sameOrder(order, escrow.order) ? true : 'mismatch'
    }
    try {
      let there = await stands()
      if (there === false) {
        // Once more before the node creates anything: the factory's address for this order is the home.
        if (await factoryAddressOf(escrow) !== home) {
          count('escrow_mismatch')
          warn('escrow_address', `HOPS node: driver package ${entry.fingerprint}: the factory no longer gives its home for its order; nothing is created or paid`)
          return later(LISTED_WAIT_BLOCKS, 'escrow:address')
        }
        if (!await ownSendAllowed()) return later(WATCH_BLOCKS, 'escrow:balance_floor')
        if (escrow.creates >= MAX_ESCROW_CREATES) return later(LISTED_WAIT_BLOCKS, 'escrow:create_limit')
        // A creation counts when a transaction went out, and only then: one that never left the node (no answer at the simulation or the signature, the
        // factory's refusal of the dry run) costs nothing and uses up none of the package's creations.
        const sent = () => {
          escrow.creates++
          save(entry)
        }
        try {
          await relay.submitter.submit([toContract(escrow.factory, { create: { order: escrowOrderJson(escrow.order) } })])
        } catch (error) {
          if (!neverBroadcast(error)) sent()
          throw error
        }
        sent()
        count('escrow_created')
        there = await stands()
      }
      if (there === 'mismatch') {
        count('escrow_mismatch')
        warn('escrow_mismatch', `HOPS node: driver package ${entry.fingerprint}: the contract at its home is not the escrow of its order; nothing is paid there`)
        return later(LISTED_WAIT_BLOCKS, 'escrow:mismatch')
      }
      if (!there) return later(2, 'escrow:not_there')
      escrow.created = true
      look.escrowFailures = 0
      save(entry)
      return true
    } catch (error) {
      look.escrowFailures = Math.min(look.escrowFailures + 1, 16)
      const refused = error instanceof SubmissionFailedError ? escrowErrorOf(error.log) : undefined
      count(refused ? 'escrow_create_refused' : 'escrow_unavailable')
      // The factory's own refusal does not clear in a few blocks; no answer from the chain does.
      return later(refused ? REFUSED_WAIT_BLOCKS : Math.min(2 ** look.escrowFailures, MAX_TRANSIENT_WAIT_BLOCKS), refused ? `escrow:${refused}` : 'escrow:unavailable')
    }
  }

  /**
   * Starts the escrow's swap when it holds at least the order's `min_part`. Whether a swap was sent. `mark`: what has been paid into the escrow
   * so far, as this reading shows it (the vault's notes spent, and what the payout queue has paid the escrow).
   *
   * A swap takes the escrow's coins with it (RUNE, or the order's `from`). When the balance is back with nothing new paid in since the last swap, THORChain refunded that swap
   * (the limit missed at execution), less its fees: sent again at once it would be refunded again, every block, a fee each time. So the next
   * one waits, twice as long each time the balance comes back that way (10 blocks, 20, 40, up to a day). A new payment into the escrow is a
   * new part: swapped at once, and the wait starts over. The last swap's height, its mark and the count are on the package's record.
   */
  const swapIfDue = async (entry: DrivePackage, look: Look, height: number, balance: bigint, mark: string): Promise<boolean> => {
    const escrow = entry.escrow!
    if (!escrow.created || !escrowSwappable(escrow.order, balance)) return false
    const later = (wait: number, last: string) => {
      look.swapNext = height + wait
      remember(entry, last)
      return false
    }
    // The wait after a refunded swap holds only while nothing new was paid in: it is asked before the wait after a failure, and kept apart from it.
    const refunded = escrow.swapHeight !== undefined && escrow.swapMark === mark
    look.swapRefundUntil = refunded ? escrow.swapHeight! + Math.min(SWAP_REFUND_WAIT_BLOCKS * 2 ** Math.min(escrow.swapReturns, 20), MAX_SWAP_REFUND_WAIT_BLOCKS) : 0
    if (height < look.swapRefundUntil) {
      remember(entry, 'swap:refunded')
      return false
    }
    if (look.swapNext > height) return false
    try {
      if (!await ownSendAllowed()) return later(WATCH_BLOCKS, 'swap:balance_floor')
      // This node starts the payout, perhaps days after the intake: the destination is screened again first, as a held relay's payee is.
      try {
        await screenDestinations([], escrow.order)
      } catch (error) {
        if (!(error instanceof RelayRefusal) || error.answer.status !== 403) return later(10, 'swap:screening_unavailable')
        count('swap_refused_destination')
        warn('swap_refused', `HOPS node: driver package ${entry.fingerprint}: this node does not start its escrow's swap (the destination is refused by the screening now; see the screening record). The owner takes the coins out with the swap code`)
        return later(LISTED_WAIT_BLOCKS, 'swap:refused')
      }
      await relay.submitter.submit([toContract(entry.homes[0], { swap: {} })])
      escrow.swaps++
      escrow.swapReturns = refunded ? Math.min(escrow.swapReturns + 1, 64) : 0
      escrow.swapHeight = height
      escrow.swapMark = mark
      look.swapFailures = 0
      look.swapNext = height + 1
      save(entry)
      count('escrow_swapped')
      // The swap before this one came back: worth a number the operator can watch (each costs the swap's owner a fee).
      if (refunded) count('escrow_swap_refunded')
      totals.swapped++
      return true
    } catch (error) {
      look.swapFailures = Math.min(look.swapFailures + 1, 16)
      const refused = error instanceof SubmissionFailedError ? escrowErrorOf(error.log) : undefined
      // Not errors: the rate is below the order's minimum now, or the part is too small yet (nothing was sent: the chain refused the dry run). Again later, up to the package's expiry.
      if (refused && ESCROW_SOFT_REFUSALS.includes(refused)) {
        count('escrow_swap_waiting')
        return later(Math.min(10 * 2 ** (look.swapFailures - 1), REFUSED_WAIT_BLOCKS), `swap:${refused}`)
      }
      count(error instanceof NothingSentError || !refused ? 'escrow_swap_unavailable' : 'escrow_swap_refused')
      return later(refused ? REFUSED_WAIT_BLOCKS : Math.min(2 ** look.swapFailures, MAX_TRANSIENT_WAIT_BLOCKS), refused ? `swap:${refused}` : 'swap:unavailable')
    }
  }

  type PayOutcome = 'paid' | 'spent' | 'retry' | 'held'
  /** Pays one note to its home. */
  const pay = async (entry: DrivePackage, look: Look, note: DriverNote, snapshot: DriveSnapshot, height: number): Promise<PayOutcome> => {
    const record = entry.notes[note.cm]
    const home = note.home!
    const reading = relay.monitor.snapshot()
    // No proof in a mode that takes none, or in which it would pay no home (the mode may have changed since the round began).
    if (!reading || reading.mode.bunkerK || reading.mode.bunkerP) {
      noteLater(look, note.cm, height)
      return 'retry'
    }
    // Above 80 % of eff(V2) the lanes ask for a second proof, which a driver cannot make: unanswered, the payout would end audit-only. Such a note
    // leaves in parts of 80 % of eff(V2) each (`driver pay --amount`): each part spends the note it comes from and leaves the rest in a new one.
    let v2: bigint
    try {
      v2 = await chain.watchThreshold(note.denom)
    } catch (_error) {
      noteLater(look, note.cm, height)
      return 'retry'
    }
    // The proxy refuses this home (it was put on `config.refused_recipients` since the intake): no proof is made for a payment it would not take.
    if (reading.config.refusedRecipients.includes(home)) {
      count('home_refused_by_proxy')
      warn('home_refused_by_proxy', `HOPS node: driver package ${entry.fingerprint}: the proxy pays nothing to its home (a module account THORNode refuses); the owner handles its notes with the swap code`)
      noteLater(look, note.cm, height, LISTED_WAIT_BLOCKS)
      remember(entry, 'note:home_refused_by_proxy')
      return 'held'
    }
    const part = v2 * 8n / 10n
    const asked = note.amount > part ? part : note.amount
    // A threshold of nothing leaves no part that could be paid without a second proof.
    if (asked < 1n) {
      count('note_too_large')
      warn('too_large', `HOPS node: driver package ${entry.fingerprint}: its denomination's watch threshold leaves no amount a driver can pay without a second proof; the note is left for the owner's page`)
      noteLater(look, note.cm, height, REFUSED_WAIT_BLOCKS)
      remember(entry, 'note:second_proof_needed')
      return 'held'
    }
    // The chain's height now, read by the node itself: the binary is told it (`--min-height`) and refuses a snapshot too far behind it. A reading
    // that has aged (a long tick) is not used for a proof: at the next tick, from a new one.
    let now: number
    try {
      now = await chain.height()
    } catch (_error) {
      noteLater(look, note.cm, height)
      return 'retry'
    }
    if (now - snapshot.height > MAX_SNAPSHOT_LAG_BLOCKS) {
      look.noteNext.set(note.cm, height + 1)
      return 'retry'
    }
    const blocks = Math.min(expiryBlocks, reading.config.maxExpiryDelta)
    // On record before the proof is made: from here until the relay's answer this note may have a `withdraw` on its way.
    record.openUntil = now + blocks
    if (!save(entry)) {
      delete record.openUntil
      noteLater(look, note.cm, height)
      return 'retry'
    }
    /** Nothing was sent, for certain: the attempt is closed. */
    const close = () => {
      delete record.openUntil
      save(entry)
    }
    let payment
    try {
      payment = await store.withPackage(entry, line => prover.pay(line, snapshot, now, {
        cm: note.cm, height: now, relayer: relay.operator, feePolicyVersion: reading.config.feePolicyVersion, withdrawFeeBps: reading.config.withdrawFeeBps,
        expiryBlocks: blocks, mode: reading.mode.alarmActive ? 'alarm' : 'normal', v2, ...(asked < note.amount ? { amount: asked } : {}),
      }))
    } catch (error) {
      close()
      const kind = error instanceof DriveProverError ? error.kind : 'unavailable'
      count(`proof_${kind}`)
      if (kind === 'timeout') warn('proof_timeout', 'HOPS node: the driver\'s prover did not answer within its time limit; the payment is tried again later')
      noteLater(look, note.cm, height)
      remember(entry, `proof:${kind}`)
      return 'retry'
    }
    // What the binary printed must be this note's payment to its home, of the amount asked (the whole note, or the part), bound to this node, home-only.
    // The proof binds all of it; the node reads it all the same before it sends.
    const body = payment.msg.withdraw as Record<string, unknown>
    const plan = payment.plan
    // The binary's own word that this payment needs a second proof (the node's reading of the threshold above may be a block older): not sent.
    if (plan.secondProofNeeded) {
      close()
      count('note_too_large')
      warn('too_large', `HOPS node: driver package ${entry.fingerprint}: the prover says a payment needs a second proof, which a driver cannot make (the watch threshold moved); it is tried again later`)
      noteLater(look, note.cm, height, REFUSED_WAIT_BLOCKS)
      remember(entry, 'proof:second_proof_needed')
      return 'held'
    }
    if (plan.cm !== note.cm || plan.nf !== note.nf || plan.home !== home || plan.denom !== note.denom || plan.amount !== asked ||
        plan.expiryHeight <= now || plan.expiryHeight > record.openUntil! || body.recipient !== home || body.home_only !== true || body.relayer !== relay.operator ||
        body.denom !== note.denom || body.amount !== asked.toString() || body.cm_out !== plan.changeCm || body.expiry_height !== plan.expiryHeight ||
        !Array.isArray(body.nullifiers) || body.nullifiers.length !== 1 || body.nullifiers[0] !== note.nf || typeof body.proof !== 'string') {
      close()
      count('payment_mismatch')
      warn('payment_mismatch', `HOPS node: driver package ${entry.fingerprint}: the prover's message is not the payment asked for; nothing was sent`)
      noteLater(look, note.cm, height, REFUSED_WAIT_BLOCKS)
      remember(entry, 'proof:mismatch')
      return 'retry'
    }
    let answer: HttpAnswer
    try {
      answer = await (params.send ?? relayRequest)(relay, { msgs: [payment.msg] }, OWN_DRIVE)
    } catch (_error) {
      // No answer at all: the message may have gone out. The attempt stays open until its expiry.
      count('relay_uncertain')
      look.noteNext.set(note.cm, record.openUntil! + 1)
      return 'retry'
    }
    if (answer.status === 200 && answer.body.status === 'submitted') {
      record.state = 'sent'
      delete record.openUntil
      if (typeof answer.body.tx_hash === 'string' && /^[0-9A-F]{64}$/.test(answer.body.tx_hash)) record.txHash = answer.body.tx_hash
      record.sentHeight = typeof answer.body.height === 'number' && Number.isSafeInteger(answer.body.height) && answer.body.height >= 0 ? answer.body.height : now
      // A part: the rest is in the change note, which the next looks find and pay at once.
      if (asked < note.amount) {
        record.change = plan.changeCm
        count('paid_part')
      }
      look.noteFailures.delete(note.cm)
      save(entry)
      count('paid')
      totals.paid++
      return 'paid'
    }
    const code = String(answer.body.code ?? '')
    const kind = typeof answer.body.kind === 'string' ? answer.body.kind : ''
    // Spent already: the person's own page, or the other driver, paid it. Done.
    if (code === 'NULLIFIER_SPENT' || (code === 'CHAIN_REFUSED' && kind === 'NullifierSpent')) {
      record.state = 'done'
      close()
      count('note_spent_elsewhere')
      return 'spent'
    }
    // The relay names every refusal it makes before it sends. An answer it does not name (a failed broadcast, a hold) may have gone out: the attempt stays open until its expiry.
    if (!nothingWasSent(answer)) {
      count('relay_uncertain')
      look.noteNext.set(note.cm, record.openUntil! + 1)
      remember(entry, 'relay:uncertain')
      return 'retry'
    }
    close()
    if (code === 'RECIPIENT_REFUSED') {
      // The home was listed since the intake (or cannot be screened now): this node pays nothing there. The owner handles the note with the swap code.
      count('home_refused')
      warn('home_refused', `HOPS node: driver package ${entry.fingerprint}: a payment was not made: its home is refused by the screening now (see the screening record)`)
      noteLater(look, note.cm, height, LISTED_WAIT_BLOCKS)
      remember(entry, 'relay:recipient_refused')
      return 'retry'
    }
    // No answer from the chain, a full signer queue, a root that left the window: soon again. Any other refusal does not clear in a few blocks.
    const soon = code === 'BUSY' || code === 'UNKNOWN_ROOT' || code === 'RELAY_UNAVAILABLE' || code === 'NODE_STANDBY'
    noteLater(look, note.cm, height, soon ? undefined : REFUSED_WAIT_BLOCKS)
    count(soon ? 'relay_retry' : 'relay_refused')
    remember(entry, `relay:${code.toLowerCase() || 'refused'}`)
    return 'retry'
  }

  /** Whether the relay's answer says for certain that nothing was sent (it names every refusal it makes before it sends). */
  const nothingWasSent = (answer: HttpAnswer): boolean => {
    const code = String(answer.body.code ?? '')
    return (answer.status >= 400 && answer.status < 500) || (answer.status === 503 && (code === 'NODE_STANDBY' || (code === 'RELAY_UNAVAILABLE' && typeof answer.body.kind === 'string' && answer.body.kind !== '')))
  }

  /**
   * Redirects home one queued payout of the vault that is not on its way there: the binary makes the `queue_redirect_home`, the relay sends it.
   * Whether it was sent. The bookkeeping is a payment's: on record before the call, closed only when nothing went out for certain, `sent` once.
   */
  const redirectHome = async (entry: DrivePackage, look: Look, id: number, snapshot: DriveSnapshot, height: number): Promise<boolean> => {
    const key = String(id)
    const reading = relay.monitor.snapshot()
    const later = (wait: number, last: string) => {
      look.redirectNext.set(key, height + wait)
      remember(entry, last)
      return false
    }
    let now: number
    try {
      now = await chain.height()
    } catch (_error) {
      return later(2, 'unavailable:chain')
    }
    if (!reading || now - snapshot.height > MAX_SNAPSHOT_LAG_BLOCKS) return later(1, 'redirect:reading')
    if (!entry.redirects[key] && Object.keys(entry.redirects).length >= MAX_NOTE_RECORDS) {
      count('redirect_records_full')
      return later(WATCH_BLOCKS, 'redirect:records_full')
    }
    const record = entry.redirects[key] ?? (entry.redirects[key] = { state: 'waiting' })
    record.openUntil = now + REDIRECT_OPEN_BLOCKS
    if (!save(entry)) {
      delete record.openUntil
      return later(2, 'store')
    }
    const close = () => {
      delete record.openUntil
      save(entry)
    }
    let redirect
    try {
      // In Bunker-K the message carries the destination proof (the owner opening and the spent notes), which the binary adds for that mode.
      redirect = await store.withPackage(entry, line => prover.redirect(line, snapshot, now, { id, mode: reading.mode.bunkerK ? 'bunker-k' : reading.mode.alarmActive ? 'alarm' : 'normal' }))
    } catch (error) {
      close()
      const kind = error instanceof DriveProverError ? error.kind : 'unavailable'
      count(`redirect_${kind}`)
      return later(kind === 'refused' ? WATCH_BLOCKS : 4, `redirect:${kind}`)
    }
    // What the binary printed must be the redirect of this item to a home of this package.
    if (redirect.id !== id || !entry.homes.includes(redirect.home)) {
      close()
      count('payment_mismatch')
      warn('payment_mismatch', `HOPS node: driver package ${entry.fingerprint}: the prover's message is not the redirect asked for; nothing was sent`)
      return later(REFUSED_WAIT_BLOCKS, 'redirect:mismatch')
    }
    let answer: HttpAnswer
    try {
      answer = await (params.send ?? relayRequest)(relay, { msgs: [redirect.msg] }, OWN_DRIVE)
    } catch (_error) {
      count('relay_uncertain')
      return later(REDIRECT_OPEN_BLOCKS + 1, 'relay:uncertain')
    }
    if (answer.status === 200 && answer.body.status === 'submitted') {
      record.state = 'sent'
      delete record.openUntil
      if (typeof answer.body.tx_hash === 'string' && /^[0-9A-F]{64}$/.test(answer.body.tx_hash)) record.txHash = answer.body.tx_hash
      record.sentHeight = now
      save(entry)
      count('redirected')
      totals.redirected++
      // Worth a line: only a holder of the vault's spend key can have filed the SLOW request behind such a payout.
      warn('redirected', `HOPS node: driver package ${entry.fingerprint}: a released SLOW request of its vault was not on its way home and was redirected home`)
      return true
    }
    if (!nothingWasSent(answer)) {
      count('relay_uncertain')
      return later(REDIRECT_OPEN_BLOCKS + 1, 'relay:uncertain')
    }
    close()
    const code = String(answer.body.code ?? '')
    const soon = code === 'BUSY' || code === 'RELAY_UNAVAILABLE' || code === 'NODE_STANDBY'
    count(soon ? 'relay_retry' : 'relay_refused')
    return later(soon ? 2 : WATCH_BLOCKS, `relay:${code.toLowerCase() || 'refused'}`)
  }

  /**
   * Bunker-K: one note leaves by the proof-free exit to its home (`driver exit-home`), which the proxy pays there without the payee's lock (a driven
   * vault has no rescue). This ends a SLOW request pending on the note, as a payment home does in Normal. The binary gives the lock, the lineage
   * audits and the reveal; the node sends the audits first, each after the one before is in a block, then the lock and the reveal in one transaction,
   * all through the relay. The bookkeeping is a payment's: on record before the call, closed only when nothing went out for certain. An exit sent
   * twice does no harm (the second finds the note spent and is refused in the dry run), so the window is short.
   */
  const exitHome = async (entry: DrivePackage, look: Look, note: DriverNote, snapshot: DriveSnapshot, height: number): Promise<PayOutcome> => {
    const record = entry.notes[note.cm]
    const home = note.home!
    const reading = relay.monitor.snapshot()
    let now: number
    try {
      now = await chain.height()
    } catch (_error) {
      noteLater(look, note.cm, height)
      return 'retry'
    }
    if (!reading || !reading.mode.bunkerK || reading.mode.bunkerP || now - snapshot.height > MAX_SNAPSHOT_LAG_BLOCKS) {
      look.noteNext.set(note.cm, height + 1)
      return 'retry'
    }
    if (reading.config.refusedRecipients.includes(home)) {
      count('home_refused_by_proxy')
      noteLater(look, note.cm, height, LISTED_WAIT_BLOCKS)
      remember(entry, 'note:home_refused_by_proxy')
      return 'held'
    }
    record.openUntil = now + EXIT_OPEN_BLOCKS
    if (!save(entry)) {
      delete record.openUntil
      noteLater(look, note.cm, height)
      return 'retry'
    }
    const close = () => {
      delete record.openUntil
      save(entry)
    }
    const later = (last: string, wait?: number): PayOutcome => {
      noteLater(look, note.cm, height, wait)
      remember(entry, last)
      return 'retry'
    }
    let exit: DriverExit
    try {
      exit = await store.withPackage(entry, line => prover.exit(line, snapshot, now, { cm: note.cm, mode: 'bunker-k' }))
    } catch (error) {
      close()
      const kind = error instanceof DriveProverError ? error.kind : 'unavailable'
      count(`exit_${kind}`)
      return later(`exit:${kind}`, kind === 'refused' ? WATCH_BLOCKS : undefined)
    }
    // What the binary printed must be the exit of this one note, whole, to its home: read before anything is sent.
    const lock = exit.pin.exit_lock as Record<string, unknown>
    const reveal = exit.reveal.exit_reveal as Record<string, unknown>
    const opened = (reveal.notes as unknown[])[0] as Record<string, unknown> | undefined
    if (exit.home !== home || !entry.homes.includes(exit.home) || exit.total !== note.amount || exit.exited.length !== 1 || exit.exited[0] !== note.index ||
        reveal.to !== 'home' || reveal.address !== home || (reveal.notes as unknown[]).length !== 1 || opened?.index !== note.index || opened?.denom !== note.denom ||
        opened?.amount !== note.amount.toString() || !Array.isArray(lock.nullifiers) || lock.nullifiers.length !== 1 || lock.nullifiers[0] !== note.nf ||
        (lock.hsalt !== undefined && lock.hsalt !== null)) {
      close()
      count('payment_mismatch')
      warn('payment_mismatch', `HOPS node: driver package ${entry.fingerprint}: the prover's message is not the exit asked for; nothing was sent`)
      return later('exit:mismatch', REFUSED_WAIT_BLOCKS)
    }
    const relayed = async (msgs: Array<Record<string, unknown>>): Promise<HttpAnswer | undefined> => {
      try {
        return await (params.send ?? relayRequest)(relay, { msgs }, OWN_DRIVE)
      } catch (_error) {
        return undefined
      }
    }
    const sent = (answer: HttpAnswer | undefined): boolean => answer?.status === 200 && answer.body.status === 'submitted'
    // An audit of a note the chain has audited changes nothing, so one that may have gone out is simply sent again at the next try.
    for (const audit of exit.audits) {
      const answer = await relayed([audit])
      if (sent(answer)) continue
      close()
      count(answer && nothingWasSent(answer) ? 'relay_refused' : 'relay_uncertain')
      return later(`exit:audit_${String(answer?.body.code ?? 'unanswered').toLowerCase()}`)
    }
    const answer = await relayed([exit.pin, exit.reveal])
    if (answer && sent(answer)) {
      record.state = 'sent'
      delete record.openUntil
      if (typeof answer.body.tx_hash === 'string' && /^[0-9A-F]{64}$/.test(answer.body.tx_hash)) record.txHash = answer.body.tx_hash
      record.sentHeight = typeof answer.body.height === 'number' && Number.isSafeInteger(answer.body.height) && answer.body.height >= 0 ? answer.body.height : now
      look.noteFailures.delete(note.cm)
      save(entry)
      count('exited')
      totals.paid++
      return 'paid'
    }
    const code = String(answer?.body.code ?? '')
    const kind = typeof answer?.body.kind === 'string' ? answer.body.kind : ''
    // Spent or exited already (the person's own page, the other driver): done.
    if (code === 'NULLIFIER_SPENT' || code === 'NOTE_EXITED' || (code === 'CHAIN_REFUSED' && kind === 'NullifierSpent')) {
      record.state = 'done'
      close()
      count('note_spent_elsewhere')
      return 'spent'
    }
    if (!answer || !nothingWasSent(answer)) {
      count('relay_uncertain')
      look.noteNext.set(note.cm, record.openUntil! + 1)
      remember(entry, 'relay:uncertain')
      return 'retry'
    }
    close()
    const soon = code === 'BUSY' || code === 'RELAY_UNAVAILABLE' || code === 'NODE_STANDBY'
    count(soon ? 'relay_retry' : 'relay_refused')
    return later(`relay:${code.toLowerCase() || 'refused'}`, soon ? undefined : REFUSED_WAIT_BLOCKS)
  }

  /** One package at `height`. `mode`: what the node may do now (see `Acting`). */
  const lookAt = async (entry: DrivePackage, snapshot: DriveSnapshot, height: number, budget: { pays: number }, result: DriveTick, mode: Acting): Promise<void> => {
    const look = lookOf(entry)
    let notes: DriverNotes
    try {
      notes = await store.withPackage(entry, line => prover.notes(line, snapshot, height))
    } catch (error) {
      const kind = error instanceof DriveProverError ? error.kind : 'unavailable'
      count(`notes_${kind}`)
      return retry(entry, look, height, `notes:${kind}`)
    }
    if (notes.fingerprint !== entry.fingerprint) return retry(entry, look, height, 'notes:fingerprint')
    look.failures = 0
    // The notes that carry value under a generation the package names (a spend of a whole note leaves an empty change note).
    const real = notes.notes.filter(note => note.amount > 0n && note.home !== undefined)
    let changed = false
    for (const note of real.filter(item => item.index !== undefined && !entry.notes[item.cm]).sort((left, right) => left.index! - right.index!)) {
      // At most what the store's reader takes: a record beyond it could not be read back after a restart. A vault made for one swap has a few
      // notes; one with hundreds is not one, and what is beyond the bound is left for its owner.
      if (Object.keys(entry.notes).length >= MAX_NOTE_RECORDS) {
        count('note_records_full')
        warn('note_records_full', `HOPS node: driver package ${entry.fingerprint}: its vault has more notes than a package's record holds (${MAX_NOTE_RECORDS}); the notes beyond are not driven`)
        break
      }
      // The note's leaf in the notes feed this reading was made from (the binary read the same file): its admission height is what a relative
      // plan counts from. A leaf the feed does not show as this note is not assigned on this reading.
      const leaf = snapshot.leafOf(note.index!, note.cm)
      if (!leaf) {
        count('note_leaf_unknown')
        warn('note_leaf_unknown', `HOPS node: driver package ${entry.fingerprint}: the prover names a note the node's own reading of the notes feed does not show at its leaf; it is not paid until it does`)
        continue
      }
      entry.notes[note.cm] = assign(entry, note, leaf)
      changed = true
    }
    for (const note of real) {
      const record = entry.notes[note.cm]
      if (!record) continue
      if (note.state === 'spent' && record.state !== 'done') {
        record.state = 'done'
        delete record.openUntil
        changed = true
      } else if (record.openUntil !== undefined && height > record.openUntil && note.state === 'unspent') {
        // The `withdraw` that may have been on its way has expired, and the note is unspent: it is free again.
        delete record.openUntil
        changed = true
      }
    }
    if (changed && !save(entry)) return retry(entry, look, height, 'store')
    // Past its expiry a package no longer waits: not for the plan, and a standby not for its height (which the intake keeps before the expiry anyway).
    const overdue = height > entry.envelope.expiresHeight
    // A standby with `standby_after_blocks` pays a note from its admission plus that offset, and not before: a deposit that comes days after the
    // hand-over is then not proved by driver and standby at once. Without it the package's own `standby_after_height` decides, as before.
    const standbyOffset = entry.role === 'standby' ? entry.envelope.standbyAfterBlocks : undefined
    const active = entry.role === 'driver' || standbyOffset !== undefined || notes.standbyDue || overdue
    if (!active) {
      look.nextLook = Math.max(height + 1, entry.standbyAfterHeight + 1)
      return
    }
    /** The height a note is due at: by the plan, or for a standby with an offset by the note's admission. */
    const dueAt = (record: DriveNoteRecord): number => (standbyOffset !== undefined && record.admitted !== undefined ? record.admitted + standbyOffset : record.notBefore)
    // What has no admission of its own (a redirect, an escrow's swap) such a standby does once its time has come for one of the vault's notes,
    // or past the package's absolute standby height.
    const awake = standbyOffset === undefined || overdue || notes.standbyDue || Object.values(entry.notes).some(record => record.admitted !== undefined && height >= record.admitted + standbyOffset)
    const home = entry.homes[0]
    let balance = 0n
    if (entry.escrow) {
      try {
        // FU-N2: in the coin the order swaps from (RUNE unless it names `from`).
        balance = (await chain.balances(home)).get(escrowDenomOf(entry.escrow.order)) ?? 0n
      } catch (_error) {
        return retry(entry, look, height, 'unavailable:chain')
      }
    }
    // NODE STEP 3 (FU-N2, errata E-107): an escrow swaps only the coin its order names (RUNE, or its `from`). A note of another coin paid there
    // sits in the public escrow, out of the swap's reach, until the owner reclaims it with the swap code (a reclaim names where it goes): the
    // plan does not pay it, and while the package lives it stays in the vault, the owner's.
    const escrowDenom = entry.escrow ? escrowDenomOf(entry.escrow.order) : undefined
    const ours = (note: DriverNote): boolean => escrowDenom === undefined || note.denom === escrowDenom
    // G7 review 2: but the package's key must leave it nothing to redirect. Every holder of the package (the driver, the standby) can file a SLOW
    // request to any address on any note of the vault with the spend key. Such a request on a note of another coin is ended as on any note, by
    // paying the note home at once (into the escrow, where only the owner key's `reclaim` moves it); and past the package's expiry the note is
    // paid there too before the package leaves, so that no copy of the package can file one later that no honest holder would end.
    const guarded = (note: DriverNote): boolean => ours(note) || note.slowPending || overdue
    for (const note of real) {
      if (ours(note) || look.otherCoin.has(note.cm)) continue
      look.otherCoin.add(note.cm)
      count('escrow_other_coin')
      warn('escrow_other_coin', `HOPS node: driver package ${entry.fingerprint}: a note of another coin than its escrow swaps is not paid by the plan; it stays in the vault until a SLOW request on it or the package's expiry, then it is paid into the escrow for the owner's reclaim`)
      remember(entry, 'note:escrow_other_coin')
    }
    // Payable, of a positive amount, not paid by this node, with no `withdraw` of it on its way, and due: by a pending SLOW request at once, else by the plan.
    const waiting = real.filter(note => note.payable && guarded(note) && entry.notes[note.cm]?.state === 'waiting' && entry.notes[note.cm].openUntil === undefined)
    const due = waiting.filter(note => (overdue || (note.slowPending && standbyOffset === undefined) || height >= dueAt(entry.notes[note.cm])) && (look.noteNext.get(note.cm) ?? 0) <= height)
      .sort((left, right) => Number(right.slowPending) - Number(left.slowPending) || left.index! - right.index!)
    let acted = false
    // Payouts of the vault in the queue that a released SLOW request put there, are not on their way home, and that this node has not redirected:
    // first, they pay out on a clock. Only a SLOW request can be a package holder's. A FAST payout to another address than home needs the device
    // factor (rule F10), which only the owner has: that one is the owner's own withdrawal, and the node leaves it where the owner sent it.
    const astray = (notes.queued ?? []).filter(item => !item.paysHome && item.source === 'slow' && entry.redirects[String(item.id)]?.state !== 'sent')
    for (const item of astray) {
      const record = entry.redirects[String(item.id)]
      if (mode === 'none' || !awake || budget.pays <= 0 || (record?.openUntil !== undefined && height <= record.openUntil) || (look.redirectNext.get(String(item.id)) ?? 0) > height) continue
      budget.pays--
      if (await redirectHome(entry, look, item.id, snapshot, height)) acted = true
    }
    // In Bunker-K the plan's payments wait for the mode to end; only a note with a pending SLOW request leaves, by the exit to home.
    const now = mode === 'pay' ? due : mode === 'bunker-k' ? due.filter(note => note.slowPending) : []
    if (now.length && budget.pays > 0 && (!entry.escrow || (await destinationCleared(entry, look, height) && await ensureEscrow(entry, look, height)))) {
      budget.pays--
      const outcome = mode === 'pay' ? await pay(entry, look, now[0], snapshot, height) : await exitHome(entry, look, now[0], snapshot, height)
      if (outcome === 'paid') {
        result.paid++
        if (now[0].slowPending) count('slow_request_ended')
      }
      acted = acted || outcome === 'paid' || outcome === 'spent'
    }
    if (entry.escrow && mode !== 'none' && awake) {
      // Coins at the home with no escrow there yet (the person's page paid a note home): the escrow is made, so that they can be swapped.
      // What has been paid into the escrow so far: a note of the vault spent is a payment home (by this node, the other driver or the owner's page),
      // and the payout queue pays a queued one in instalments.
      // G7 review 2: of the coin the escrow swaps only. A note of another coin spent or paid there, or a payout of another coin, is no part of a swap,
      // and counted here it would end the wait after a refunded swap (the next would go at once, and be refunded again, a fee each time).
      const landed = real.filter(note => ours(note) && (note.state === 'spent' || (entry.notes[note.cm] !== undefined && entry.notes[note.cm].state !== 'waiting'))).length
      if (escrowSwappable(entry.escrow.order, balance) && await ensureEscrow(entry, look, height) && await swapIfDue(entry, look, height, balance, `${landed}/${snapshot.paidTo(home, escrowDenom)}`)) {
        result.swapped++
        acted = true
      }
    }
    // What is left of the vault to bring home: a note unspent (with or without a SLOW request on it) or in admission, a queued payout astray. Past
    // the expiry that is every note, of any coin (`guarded`): the package leaves only once nothing of the vault is left to its key.
    const live = real.filter(note => (note.state === 'unspent' || note.state === 'pending') && guarded(note))
    const owed = live.length > 0 || astray.length > 0
    // A package is kept until its expiry, also when every note it found is spent: the pay-in's standing order allows further returns into the same
    // vault, and their notes are found by the looks that go on (every WATCH_BLOCKS once nothing waits). Past its expiry it leaves on the first reading
    // of the chain that shows nothing left to bring home (an escrow's swap is anyone's to start): `done` when it paid or saw paid what it found.
    if (!acted && !owed && overdue) {
      drop(entry, real.length > 0 ? 'done' : 'expired')
      result.done++
      return
    }
    // When to look again: at once after a payment; when the next note is due; soon while notes wait for admission or coins for their swap; and
    // at least every WATCH_BLOCKS while notes wait, so that a SLOW request on one is seen.
    const age = Math.max(0, height - entry.addedHeight)
    // (A standby with an offset need not see a note the block it is admitted: the leaf's height is on the chain whenever it looks.)
    let next = height + (real.length === 0 && standbyOffset === undefined ? strideOf(age) : WATCH_BLOCKS)
    if (acted || (now.length > 0 && budget.pays <= 0)) next = height + 1
    // A note whose time has come is no reason to look every block while its escrow cannot be paid into (its destination refused, its creation waiting).
    const escrowWait = entry.escrow ? Math.max(look.destinationNext, entry.escrow.created ? 0 : look.escrowNext) : 0
    for (const note of waiting) next = Math.min(next, Math.max(height + 1, dueAt(entry.notes[note.cm]), look.noteNext.get(note.cm) ?? 0, escrowWait))
    for (const note of real) if (entry.notes[note.cm]?.openUntil !== undefined) next = Math.min(next, entry.notes[note.cm].openUntil! + 1)
    if (standbyOffset === undefined && real.some(note => note.state === 'pending')) next = Math.min(next, height + 5)
    // An escrow counts as empty below the order's `min_part`: it swaps nothing less (`BelowMinimumPart`), so a remainder, or dust anyone sent there,
    // is nothing this node can move and is no reason to look sooner (the owner takes it out with the swap code). Looked at soon only while the
    // escrow holds a part to swap, or the payout queue still owes it one.
    if (entry.escrow && (escrowSwappable(entry.escrow.order, balance) || snapshot.queuedFor(home, escrowDenom))) {
      next = Math.min(next, Math.max(height + 1, look.swapNext, look.swapRefundUntil, entry.escrow.created ? 0 : look.escrowNext, height + (escrowSwappable(entry.escrow.order, balance) ? 1 : 20)))
    }
    for (const item of astray) next = Math.min(next, Math.max(height + 1, look.redirectNext.get(String(item.id)) ?? 0, (entry.redirects[String(item.id)]?.openUntil ?? 0) + 1))
    // At its expiry a package is looked at whatever else is due: it leaves then, or pays what is left.
    if (!overdue) next = Math.min(next, entry.envelope.expiresHeight + 1)
    look.nextLook = Math.max(height + 1, next)
    // While the node does not pay, a note whose time has come would have the package read every block for nothing: every QUIET_LOOK_BLOCKS instead.
    // The moment the node pays again, `nextLook` alone counts, and what is due is paid at the next tick.
    if (mode !== 'pay' && !acted) look.quietUntil = height + QUIET_LOOK_BLOCKS
  }

  const summary = (outcome: DriveTick['outcome'], rest: Partial<DriveTick> = {}): DriveTick => {
    lastOutcome = outcome
    return { outcome, looked: 0, paid: 0, swapped: 0, done: 0, ...rest }
  }
  const round = async (): Promise<DriveTick> => {
    if (!store.size()) return summary('idle')
    if (clock() < chainQuietUntil) return summary('chain_unavailable')
    const chainDown = () => {
      chainFailures = Math.min(chainFailures + 1, 16)
      chainQuietUntil = clock() + Math.min(2 ** chainFailures * 1_000, 600_000)
      count('chain_unavailable')
      return summary('chain_unavailable')
    }
    let height: number
    try {
      height = await chain.height()
    } catch (_error) {
      return chainDown()
    }
    lastHeight = height
    // A fixed time after its expiry a package leaves, whatever of its vault is unpaid: what this node could not pay in a day past the expiry (a home
    // that is refused, a relay that refuses for good) it will not pay later, and a spend key is not kept at rest without an end. It needs the
    // chain's height and nothing else, so it holds in every state of the node.
    let overdue = 0
    for (const entry of store.list()) {
      if (height <= entry.envelope.expiresHeight + DROP_AFTER_EXPIRY_BLOCKS) continue
      drop(entry, 'overdue')
      overdue++
      warn('dropped_overdue', `HOPS node: driver package ${entry.fingerprint}: dropped ${DROP_AFTER_EXPIRY_BLOCKS} blocks after its expiry with something of its vault still unpaid; its owner handles it with the swap code`)
    }
    for (const fingerprint of [...looks.keys()]) if (!store.get(fingerprint)) looks.delete(fingerprint)
    // What the node may do now. What `POST /relay` asks of it before it sends anything: active, its key registered, the emergency exit closed;
    // without that it sends nothing. Bunker-P takes no proofs (and cancels pending SLOW requests). In Bunker-K a spend without the device factor
    // pays only a rescue, which a driven vault has none of: the plan's payments wait, and only what the mode has its own way for is done.
    // The packages are read in every state: their records follow the chain, and one past its expiry with nothing left leaves.
    const reading = relay.monitor.snapshot()
    const serving = relay.monitor.signerGate(relay.submitter.address).open !== false && !!reading
    // Errata E-10: under the rescue build nothing of a plan can be paid (it takes no withdrawal, fund or merge): as in Bunker-P, the packages wait.
    const halted = serving && (reading!.mode.bunkerP || isRescueBuild(reading))
    const mode: Acting = !serving || halted ? 'none' : reading!.mode.bunkerK ? 'bunker-k' : 'pay'
    const outcome = !serving ? 'not_serving' : halted ? 'paused' : 'ran'
    const due = store.list().filter(entry => lookOf(entry).nextLook <= height && (mode === 'pay' || lookOf(entry).quietUntil <= height))
      .sort((left, right) => lookOf(left).nextLook - lookOf(right).nextLook || left.addedHeight - right.addedHeight).slice(0, maxLooksPerTick)
    if (!due.length) return summary(outcome === 'ran' ? 'idle' : outcome, { done: overdue })
    let snapshot: DriveSnapshot
    try {
      snapshot = await snapshots.at(height)
    } catch (_error) {
      count('snapshot_failed')
      return chainDown()
    }
    chainFailures = 0
    const result: DriveTick = { outcome, looked: 0, paid: 0, swapped: 0, done: overdue }
    const budget = { pays: maxPaysPerTick }
    try {
      for (const entry of due) {
        if (!store.get(entry.fingerprint)) continue
        result.looked++
        try {
          await lookAt(entry, snapshot, height, budget, result, mode)
        } catch (_error) {
          if (store.get(entry.fingerprint)) retry(entry, lookOf(entry), height, 'unavailable:chain')
        }
      }
    } finally {
      // The round's one snapshot was held for all its packages (a `POST /drive` at a later height meanwhile could not remove its file): given back.
      snapshot.release()
    }
    return summary(outcome, result)
  }

  const tick = async (): Promise<DriveTick> => {
    if (running) return { outcome: 'busy', looked: 0, paid: 0, swapped: 0, done: 0 }
    running = true
    try {
      await refreshKeySignature()
      return await round()
    } finally {
      running = false
    }
  }

  return {
    publicKey: () => toHex(keys.current.publicKey),
    keySignature: () => keySignature,
    escrow: () => (params.escrowChain && params.escrowFactory && params.escrowCodeChecksum ? { factory: params.escrowFactory, codeChecksum: params.escrowCodeChecksum } : undefined),
    offer, tick,
    start() {
      if (timer) return
      // The first signature at once (the first tick is an interval away); if the chain is not read yet, the first tick makes it.
      refreshKeySignature().catch(() => undefined)
      timer = setInterval(() => { tick().catch(() => count('failed')) }, params.intervalMs ?? 30_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
      snapshots.clear()
    },
    status: () => ({ kept: store.size(), ...totals, ...(lastOutcome ? { lastOutcome } : {}) }),
  }
}
