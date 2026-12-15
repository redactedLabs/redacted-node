import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { V2DepositSourceRefusedError, V2ScreeningRefusedError, V2ScreeningUnavailableError } from './errors'
import {
  FundingSource, FundingSourceReader, FundingSourcesTooManyError, FundingSourcesUnavailableError, RECENT_CREDIT_BOUNDS, RecentCredit, RecentDebit,
} from './fundingSources'
import { assertDustPolicy, DEFAULT_DUST, DustPolicy, MAX_SOURCES_PER_CREDIT, sourceKey } from './holdBack'
import { Screener } from './screener'
import { sameKeyFlagsOf, sameKeyTwinsOf, twinKey } from './twins'

/**
 * The source check of a direct Reserve deposit (node pass J). A deposit attestation screened the depositor's own THORChain account and its
 * same-key twins, and nothing of where its money came from: "flagged ETH, `SECURE+` to a fresh thor1, deposit" passed whenever Ozone had not
 * flagged that account. Before signing, the node now reads the depositor's credits in the deposited denomination, newest first
 * (fundingSources.ts `recentCredits`, within RECENT_CREDIT_BOUNDS), attributes each to whoever made it pay with the machinery of a
 * sub-wallet's flow, and screens those sources with its own Ozone:
 *
 * - THORChain inbound records: a `secured_asset_deposit` names the Layer-1 sender, an `outbound`'s inbound record (a swap, a refund, a
 *   withdrawal) its sender; a bank send names its sender. A contract's payout started by someone else (a taker's swap, a fill of the
 *   depositor's resting order, a keeper's claim) names the contract and the accounts that signed the message: those are the sources.
 * - A credit of the Reserve's own (a withdrawal, a refund) is value that was checked when it entered: no source.
 * - A payout for an action of the depositor's own is followed to what funded the action, up to MAX_FOLLOW_DEPTH hops and
 *   MAX_FOLLOWED_INPUTS inputs, so that converting flagged value first (a swap, a liquidity or lending deposit, then the withdrawal) does
 *   not hide it: THORChain's payout for its own swap to the coin its record names as the input; a contract's payout in a message the
 *   depositor signed or paid into to what it paid in that message or, for a later call of its own (a withdrawal, a claim), to what it
 *   most recently paid into that contract (`recentPayments`, MAX_CONTRACT_PAYMENTS of them, however long ago). Value the depositor never
 *   paid that contract is the contract's and the signers' (screened as any payout's sources).
 *
 * No third party can block a depositor by paying it (the principle of ownFunds.ts and the haircut accounting). Flagged credits, and the
 * credits that cannot be attributed or screened, never count toward covering the amount: the walk goes on past them, newest first,
 * within the same bounds, until the clean credits cover it (screened in batches, never one call per credit). Then:
 *
 * - The clean credits cover the amount: it passes, whatever flagged credits lie among or beyond them (flagged dust, or a flagged credit
 *   the deposit does not need).
 * - They do not, and every credit inside the lookback was read: the amount is refused as a flagged source only when flagged credits make
 *   the difference, `balance - flagged < amount` (what is left of the account once the flagged value is set aside cannot cover it): V2DepositSourceRefusedError,
 *   `403 DEPOSITOR_REFUSED`, `kind: flagged_source`, final. It wins over everything that could not be read. Flagged credits of dust (at most
 *   `maxCredit` each and `maxPerWindow` together, the haircut accounting's allowance) are set aside like unattributable dust: they neither
 *   cover nor refuse, so a full-balance deposit does not fail on a flagged dust credit.
 * - Otherwise, when value this node could not prove clean (a credit no record attributes, a source on a chain it cannot screen, more
 *   sources than one check screens, an own action that cannot be followed) makes the difference, `balance - flagged - unknown < amount`,
 *   or a bound of the reading was reached before the clean credits covered the amount: V2ScreeningRefusedError `unscreenable`, which the
 *   endpoint answers as a transient `503`, so that another node (another index, other chains) may try. Nothing is ever assumed clean.
 * - Otherwise the rest of the amount is older than the lookback (older funds): it passes; time is the test there, and the admission
 *   window stays the second line.
 * - The account does not hold the amount at the reading yet (funds newer than the reading, which trails the tip by a couple of blocks):
 *   V2ScreeningUnavailableError, try again in ten seconds.
 *
 * Followed inputs follow the same walk with no balance to compare with (the swap's input was spent): clean credits cover the input, or a
 * gap of dust is left; or the flagged credits could make up the whole gap (`flagged >= gap`: flagged); or a bound, or unproven credits that
 * could, leave it unknown; otherwise the rest of the gap is older funds.
 *
 * Pass 14 (D14, hunt #6): the check is debit-aware. The reader hands over the depositor's debits in the same window, newest first between
 * the credits, and a credit covers only what the debits newer than it have not spent, the clean credits first (conservative: a spent clean
 * credit never covers a deposit of flagged money that arrived later, and a flagged credit is never read as spent). The node's own
 * outstanding deposit attestations for the depositor and denomination (`options.outstanding`, the leaves it signed that are neither
 * included nor expired) are subtracted from the balance: `balance − flagged − outstanding ≥ amount`, else refused; a balance that does not
 * cover the amount plus what is outstanding is asked again shortly (the leaf expires in 30 blocks).
 *
 * Degraded screening keeps today's rules: a source is never screened on a degraded basis (node duty 1), so on a deposit whose depositor
 * passed only on a degraded basis the endpoint does not run this check (the attestation is marked degraded as before).
 *
 * The check is made at signing time against the chain as the node read it. Not followed: a liquidity position someone transferred to the
 * depositor, what a source itself was funded with (one level: Ozone's own tracing flags the accounts downstream of a flagged one), and
 * more than MAX_FOLLOW_DEPTH hops. Older payouts of a contract are followed as the newest one is (by the newest payout's deposits).
 */

/** Distinct sources one check screens, altogether (the same budget as a sub-wallet's per-denomination funding sources). */
export const MAX_DEPOSIT_SOURCES = 128
/** The depositor's own actions followed to what funded them: hops, and inputs followed altogether. */
export const MAX_FOLLOW_DEPTH = 2
export const MAX_FOLLOWED_INPUTS = 8
/** Payments into a contract followed for one payout of its that paid nothing in its message (the most recent ones). */
export const MAX_CONTRACT_PAYMENTS = 2
/** Checks in flight at once on this node (a check reads a bounded part of one account's history). */
export const DEFAULT_MAX_DEPOSIT_CHECKS = 16

export type DepositSourceCheck = (depositor: string, amount: { denom: string; amount: bigint }, options?: DepositSourceOptions) => Promise<void>
/** D14: what this node has already attested for the depositor in this denomination (unexpired, not yet included). */
export type DepositSourceOptions = { outstanding?: bigint }

/** Why value could not be proven clean, for the metrics (never an address). */
type Incomplete = 'bound' | 'unattributed' | 'too_many_sources' | 'own_action' | 'unscreenable_source'
/** What a credit, or an input that funded an action, turned out to be for covering an amount. */
type Outcome = 'clean' | 'flagged' | Incomplete
/** What a walk over the credits of one coin found: the amounts of each kind read (dust set aside), and how it ended. */
type Walk = {
  clean: bigint; flagged: bigint; unknown: bigint; unknownWhy?: Incomplete
  exhausted: boolean; bound: boolean; balance: bigint
}

const worse = (a: Outcome, b: Outcome): Outcome => (a === 'flagged' || b === 'flagged' ? 'flagged' : a !== 'clean' ? a : b)
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b)

export const createDepositSourceCheck = (config: {
  screener: Screener
  fundingSources: FundingSourceReader
  dust?: DustPolicy
  maxSources?: number
  maxConcurrentChecks?: number
  metrics?: V2RelayMetrics
}): DepositSourceCheck | undefined => {
  const reader = config.fundingSources
  if (!reader.recentCredits) return undefined
  const dust = config.dust ?? DEFAULT_DUST
  const maxSources = config.maxSources ?? MAX_DEPOSIT_SOURCES
  const maxConcurrent = config.maxConcurrentChecks ?? DEFAULT_MAX_DEPOSIT_CHECKS
  const metrics = config.metrics ?? noRelayMetrics
  assertDustPolicy(dust)
  if (!Number.isSafeInteger(maxSources) || maxSources < 1 || maxSources > 1_024 ||
      !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 256) {
    throw new Error('Invalid deposit source check bounds')
  }
  let active = 0
  metrics.gauge('screening.deposit_sources.in_flight', () => active)

  /** A reading failure that is not a bound: transient. */
  const readingFailure = (error: unknown): Error => {
    if (error instanceof V2ScreeningRefusedError || error instanceof V2ScreeningUnavailableError) return error
    if (error instanceof FundingSourcesUnavailableError && error.reason === 'busy') {
      metrics.count('screening.deposit_sources.busy')
      return new V2ScreeningUnavailableError(10)
    }
    metrics.count('screening.deposit_sources.read')
    return new V2ScreeningUnavailableError()
  }

  return async (depositor, amount, options = {}) => {
    if (active >= maxConcurrent) {
      metrics.count('screening.deposit_sources.busy')
      throw new V2ScreeningUnavailableError(10)
    }
    const outstanding = options.outstanding ?? 0n
    if (outstanding < 0n) throw new Error('Invalid outstanding attestation amount')
    active++
    try {
      /** Per source key, for this check: a source whose same key is listed under another encoding is flagged. */
      const verdicts = new Map<string, 'clean' | 'flagged' | 'unscreenable'>()
      let inputs = 0
      let dustLeft = dust.maxPerWindow
      /** The outcome of a contract's payments followed, for every payout of it in this check. */
      const followedContracts = new Map<string, Outcome>()

      /** Screens the sources not screened yet, in one call (and their same-key twins in another); false: too many for one check, none screened. */
      const screen = async (list: readonly FundingSource[]): Promise<boolean> => {
        const fresh = new Map<string, FundingSource>()
        for (const source of list) {
          const key = sourceKey(source)
          if (!verdicts.has(key)) fresh.set(key, { address: source.address, chain: source.chain })
        }
        if (!fresh.size) return true
        if (verdicts.size + fresh.size > maxSources) return false
        const targets = [...fresh.values()]
        const twinsOf = new Map(targets.map(source => [sourceKey(source), sameKeyTwinsOf(source.address, source.chain)]))
        try {
          const answered = await config.screener.verdicts(targets.map(source => ({ ...source, purpose: 'deposit_funding_source' })))
          const flags = await sameKeyFlagsOf(config.screener, [...twinsOf.values()].flat().map(twin => ({ ...twin, purpose: 'deposit_funding_source_twin' })))
          for (const source of targets) {
            const key = sourceKey(source)
            const verdict = answered.get(key)
            if (verdict === undefined) throw new V2ScreeningUnavailableError()
            verdicts.set(key, verdict === 'flagged' || (twinsOf.get(key) ?? []).some(twin => flags.has(twinKey(twin))) ? 'flagged' : verdict)
          }
        } catch (error) {
          throw readingFailure(error)
        }
        return true
      }

      /** What the sources of one credit say (they are screened by now): one flagged source is flagged; one nothing could screen is unproven. */
      const outcomeOfSources = (list: readonly FundingSource[]): Outcome => {
        const unique = new Map(list.map(source => [sourceKey(source), source]))
        if (unique.size > MAX_SOURCES_PER_CREDIT) return 'too_many_sources'
        let result: Outcome = 'clean'
        for (const key of unique.keys()) {
          const verdict = verdicts.get(key)
          if (verdict === 'flagged') return 'flagged'
          if (verdict === undefined) result = 'too_many_sources'
          else if (verdict === 'unscreenable' && result === 'clean') result = 'unscreenable_source'
        }
        return result
      }

      /** What a walk over the credits that funded an input tells of it (no balance to compare with: the input was spent). */
      const interpret = (walk: Walk, wanted: bigint): Outcome => {
        if (walk.clean >= wanted) return 'clean'
        const gap = wanted - walk.clean
        // A gap of dust is no evidence of anything; flagged credits that could make up the whole gap are; a bound, or unproven credits that
        // could, leave it unknown; and what they cannot make up is older funds.
        if (gap <= dust.maxPerWindow) return 'clean'
        if (walk.flagged >= gap) return 'flagged'
        if (walk.bound) return 'bound'
        if (walk.unknown > 0n && walk.flagged + walk.unknown >= gap) return walk.unknownWhy ?? 'unscreenable_source'
        return 'clean'
      }

      /** An own action's inputs, each followed to the credits of its coin before it (the same walk, one hop deeper). */
      const followInputs = async (list: Array<{ denoms: readonly string[]; amount: bigint; before: number }>, depth: number): Promise<Outcome> => {
        const needed = list.filter(input => input.amount > 0n)
        if (depth >= MAX_FOLLOW_DEPTH || !needed.length || needed.some(input => !input.denoms.length) || inputs + needed.length > MAX_FOLLOWED_INPUTS) {
          return 'own_action'
        }
        inputs += needed.length
        let outcome: Outcome = 'clean'
        for (const input of needed) {
          metrics.count('screening.deposit_sources.followed')
          outcome = worse(outcome, interpret(await walk(input.denoms, input.amount, input.before, depth + 1), input.amount))
        }
        return outcome
      }

      /** What one credit turned out to be. */
      const classify = async (credit: RecentCredit, depth: number): Promise<Outcome> => {
        const attribution = credit.attribution
        switch (attribution.kind) {
          case 'reserve':
            return 'clean'
          case 'unattributed':
            return 'unattributed'
          case 'sources':
            return outcomeOfSources(attribution.sources)
          case 'own_action':
            // THORChain paid the depositor for its own swap: what funded the swap funded this payout.
            return followInputs((attribution.input ?? []).map(coin => ({ denoms: coin.denoms, amount: coin.amount, before: credit.height + 1 })), depth)
          case 'own_contract': {
            // A contract paid the depositor in a message it signed or paid into: what it paid in that message (a swap's or a deposit's
            // input), else what it most recently paid into that contract (a later call: a withdrawal, a claim), funded the payout.
            if (attribution.paid.length) {
              return followInputs(attribution.paid.map(coin => ({ denoms: [coin.denom], amount: coin.amount, before: credit.height + 1 })), depth)
            }
            const known = followedContracts.get(attribution.contract)
            if (known !== undefined) return known
            let payments: Array<{ height: number; coins: Array<{ denom: string; amount: bigint }> }> = []
            if (reader.recentPayments) {
              try {
                payments = await reader.recentPayments(depositor, attribution.contract, { before: credit.height + 1, limit: MAX_CONTRACT_PAYMENTS })
              } catch (error) {
                if (!(error instanceof FundingSourcesTooManyError)) throw readingFailure(error)
                followedContracts.set(attribution.contract, 'bound')
                return 'bound'
              }
            }
            let outcome: Outcome
            if (payments.length) {
              outcome = await followInputs(payments.flatMap(payment => payment.coins.map(coin => ({ denoms: [coin.denom], amount: coin.amount, before: payment.height + 1 }))), depth)
            } else {
              // Nothing the depositor paid this contract: the payout is the contract's and the signers' (an airdrop, a reward), as any payout's.
              outcome = await screen(attribution.fallback) ? outcomeOfSources(attribution.fallback) : 'too_many_sources'
            }
            followedContracts.set(attribution.contract, outcome)
            return outcome
          }
        }
      }

      /**
       * The depositor's credits of `denoms`, newest first, until the clean ones cover `wanted` (or there are no more, or a bound is reached).
       * A batch is read until its credits could cover what is still missing, then screened together; flagged credits and credits that could
       * not be proven clean never cover, so the walk goes on past them.
       */
      const walk = async (denoms: readonly string[], wanted: bigint, before: number | undefined, depth: number): Promise<Walk> => {
        const result: Walk = { clean: 0n, flagged: 0n, unknown: 0n, exhausted: false, bound: false, balance: 0n }
        // D14: the clean credits must also cover what this node already attested of the balance (the top-level reading only).
        const target = wanted + (before === undefined ? outstanding : 0n)
        /** Each credit with the debits newer than it (D14): what they spent of it is not there to cover the deposit, clean credits first. */
        let batch: Array<{ credit: RecentCredit; debitsNewer: bigint }> = []
        let pulled = 0n
        let debitsSeen = 0n
        let absorbed = 0n
        const settle = async () => {
          const pending = batch
          batch = []
          pulled = 0n
          if (!pending.length) return
          const together: FundingSource[] = []
          for (const { credit } of pending) if (credit.attribution.kind === 'sources') together.push(...credit.attribution.sources)
          // Over the budget of one check the sources are not screened: their credits are unproven (too_many_sources), never clean.
          await screen(together)
          for (const { credit, debitsNewer } of pending) {
            const outcome = await classify(credit, depth)
            if (outcome === 'clean') {
              // The debits newer than this credit that older clean credits have not absorbed yet spent it first.
              const spent = min(credit.amount, debitsNewer > absorbed ? debitsNewer - absorbed : 0n)
              absorbed += spent
              if (spent > 0n) metrics.count('screening.deposit_sources.spent_credit')
              result.clean += credit.amount - spent
            } else if (credit.amount <= dust.maxCredit && credit.amount <= dustLeft) {
              // Dust, flagged or not, is set aside: it neither covers nor refuses (no third party blocks a depositor by paying it).
              dustLeft -= credit.amount
            } else if (outcome === 'flagged') {
              result.flagged += credit.amount
            } else {
              result.unknown += credit.amount
              result.unknownWhy ??= outcome
            }
          }
        }
        try {
          const end = await reader.recentCredits!(depositor, denoms, {
            ...(before === undefined ? {} : { before }),
            begin: info => {
              result.balance = info.balance
              // The account must hold what it deposits at the reading: funds newer than it (it trails the tip by a couple of blocks) are
              // asked again shortly, never read as older funds.
              if (before === undefined && info.balance < wanted) {
                metrics.count('screening.deposit_sources.newer_funds')
                throw new V2ScreeningUnavailableError(10)
              }
              // D14: the leaves this node already signed for the depositor are drawn on the same balance until they land or expire.
              if (before === undefined && info.balance - outstanding < wanted) {
                metrics.count('screening.deposit_sources.outstanding_attested')
                throw new V2ScreeningUnavailableError(10)
              }
            },
            visit: async credit => {
              batch.push({ credit, debitsNewer: debitsSeen })
              pulled += credit.amount
              if (pulled < target - result.clean) return true
              await settle()
              return result.clean < target
            },
            debit: debit => { debitsSeen += debit.amount },
          })
          result.exhausted = end.exhausted
        } catch (error) {
          if (!(error instanceof FundingSourcesTooManyError)) throw readingFailure(error)
          result.bound = true
        }
        await settle()
        return result
      }

      const top = await walk([amount.denom], amount.amount, undefined, 0)
      // D14: the clean credits first cover what this node attested already (its unexpired leaves draw on the same balance).
      const cleanLeft = top.clean > outstanding ? top.clean - outstanding : 0n
      if (cleanLeft < amount.amount) {
        // The clean credits cannot cover the amount. A flag is conclusive whatever else could not be read: what is left of the account once
        // its flagged value is set aside does not cover it, so flagged value is part of the deposit.
        if (top.flagged > 0n && top.balance - outstanding - top.flagged < amount.amount) {
          metrics.count('screening.deposit_sources.flagged')
          throw new V2DepositSourceRefusedError()
        }
        // Nothing incomplete is ever a pass.
        if (top.bound || (top.unknown > 0n && top.balance - outstanding - top.flagged - top.unknown < amount.amount)) {
          const why: Incomplete = top.bound ? 'bound' : top.unknownWhy ?? 'unscreenable_source'
          metrics.count(`screening.deposit_sources.unscreenable.${why}`)
          throw new V2ScreeningRefusedError('unscreenable', why === 'bound' ? 'history_too_long' : 'history_unexplained')
        }
        // What the clean credits inside the lookback do not cover is older funds.
        metrics.count('screening.deposit_sources.aged')
      }
      if (top.flagged > 0n) metrics.count('screening.deposit_sources.flagged_not_needed')
      metrics.count('screening.deposit_sources.passed')
    } finally {
      active--
    }
  }
}

/** The bounds a check reads within, for the documentation (never the addresses). */
export const DEPOSIT_SOURCE_BOUNDS = {
  lookback_blocks: RECENT_CREDIT_BOUNDS.lookbackBlocks, max_credits: RECENT_CREDIT_BOUNDS.maxCredits,
  max_transactions: RECENT_CREDIT_BOUNDS.maxTransactions, max_blocks: RECENT_CREDIT_BOUNDS.maxBlocks,
  max_sources: MAX_DEPOSIT_SOURCES, max_follow_depth: MAX_FOLLOW_DEPTH, max_followed_inputs: MAX_FOLLOWED_INPUTS,
  max_contract_payments: MAX_CONTRACT_PAYMENTS,
} as const
export type { RecentDebit }
