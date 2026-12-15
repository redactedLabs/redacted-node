import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import {
  V2HistoryNotIndexedError, V2NodeLightError, V2OwnFundsRefusedError, V2OwnFundsUnavailableError, V2ScreeningInProgressError, V2ScreeningRefusedError,
  V2ScreeningUnavailableError, V2ShieldHeldBackError,
} from './errors'
import {
  FundingReport, FundingSourceReader, FundingSourcesAnswerTooLargeError, FundingSourcesBudgetError, FundingSourcesInProgressError,
  FundingSourcesNotSubwalletError, FundingSourcesTooManyError, FundingSourcesUnavailableError, FundingSourcesUnexplainedError,
} from './fundingSources'
import { accountFunding, CoinHold, DEFAULT_DUST, DustPolicy, HoldBackResult, selectFundingSources, sourceKey } from './holdBack'
import type { ScreeningDecision } from './log'
import { decideOwnFunds, OwnFundsReading, readOwnFunds } from './ownFunds'
import { OwnFundsShadow } from './ownFundsShadow'
import {
  checkReturn, judgeDestination, Judged, returnEntries, ReturnRefusal, ReturnRequest, ReturnToSender, securedChain, senderLedgers,
} from './returnToSender'
import { ExitOption, Screener, ScreeningTarget } from './screener'
import { relayScreeningNeeds } from './targets'
import { THOR_CHAIN } from './addresses'
import { sameKeyFlagsOf, sameKeyTwinsOf, twinKey } from './twins'
import { FundingSource, SecuredExit } from './fundingSources'

export type RelayScreening = (messages: Record<string, unknown>[]) => Promise<void>

/** Default screening budget: credits whose sources are screened, per denomination (REDACTED_SCREENING_FUNDING_MAX_SOURCES). */
export const DEFAULT_FUNDING_SOURCES_PER_DENOMINATION = 128
/** Default bound on accountings in flight at once (REDACTED_SCREENING_FUNDING_MAX_READINGS). */
export const DEFAULT_MAX_FUNDING_READINGS = 16

/** A screened funding source that is flagged, by its own verdict or through one of the same key's other encodings. */
export type FlaggedFundingSource = FundingSource & { twin?: { address: string; chain: string } }

export type ShieldAccountingResult = HoldBackResult & {
  /** The funding sources flagged under the current verdicts (a reject vote cites one). */
  flaggedSources: FlaggedFundingSource[]
  /** D12: the sub-wallet's own value per denomination, from the same reading (ownFunds.ts); only when asked for. */
  ownFunds?: OwnFundsReading
  /**
   * G6: per held-back secured coin, what a return to each recorded Layer-1 sender would be (returnToSender.ts); only when asked for
   * (`returnToSender`), and only for a coin with recorded senders.
   */
  returns?: Map<string, ReturnToSender[]>
}

export type ShieldAccounting = {
  /**
   * The haircut accounting of a sub-wallet now: its traced history (the
   * shielded sub-wallet and those that paid it), the funding sources
   * screened, the replay. `beforeScreening` runs on the reading first (for
   * checks that make screening pointless). Failures are typed like relay
   * screening failures: V2ScreeningRefusedError (`unscreenable`: the history
   * cannot be accounted for) or V2ScreeningUnavailableError (retry).
   * `ownFunds`: also read the sub-wallet's own value per denomination (its own
   * credits and conversions, and what contracts paid back of what it put in;
   * own-funds returns, D12), from the same reading.
   */
  account(subwallet: string, beforeScreening?: (report: FundingReport) => Promise<void>,
    options?: { ownFunds?: boolean; returnToSender?: boolean; returnDebits?: boolean }): Promise<ShieldAccountingResult>
  /**
   * G6 (returnToSender.ts): whether a relay of one secured-coin exit to `request.destination`, which a list names, is a return of value to its
   * recorded sender that this node relays: `allowed` once it has recorded the decision (a decision that cannot be recorded is not used), or
   * `not_listed` when the lists no longer name the destination. Throws V2ScreeningRefusedError (`flagged`, the ordinary refusal; `unscreenable`)
   * or V2ScreeningUnavailableError otherwise. `beforeScreening` runs on the reading first, as for `account`. Absent where the reader cannot read
   * a sub-wallet's exits: every such relay is refused as before. `options.exit`: the relay is an exit, which no age of the lists blocks
   * (screener.ts rule 8): the lists are read as for any exit.
   */
  returnToSender?(subwallet: string, request: ReturnRequest, beforeScreening?: (report: FundingReport) => Promise<void>,
    options?: ExitOption): Promise<'allowed' | 'not_listed'>
  /**
   * Whether the address is a sub-wallet of the proxy (see FundingSourceReader.isSubwallet): the node's endpoints ask it before
   * they screen the address, so that a refusal never tells whether an address that is none is on a list. Absent where the
   * reader cannot say; `account` then refuses a non-sub-wallet all the same.
   */
  isSubwallet?(address: string): Promise<boolean>
  /** The proxy's is_known_root at a reading's height (see FundingSourceReader.knownRoot). */
  knownRoot(root: string, height: number): Promise<boolean>
  /** The dust policy in force (published with the accounting). */
  dust: DustPolicy
  /**
   * `senders`: the accounting of a light node with a tracing RPC (shieldSenders.ts): a shield is screened by its senders, nothing of it is
   * own funds (it reads none: `ownFunds` is never asked of it), and it returns no `returns`. Absent: the haircut accounting (holdBack.ts).
   * With `ownFunds: 'thornode'` it does read own funds, priced by THORNode's pool depths.
   */
  basis?: 'senders'
  /**
   * `thornode`: own funds are read with the full node's rules and caps, priced by THORNode's pool depths (screening/thornodePrices.ts: a light
   * node with a tracing RPC it can trust for them, `GET /node` `index.own_funds: "thornode"`); such an accounting is asked `ownFunds`, and a
   * relay may carry an own-funds attestation. Absent: as `basis` says (a full node reads them with its price reference; the senders accounting
   * of a light node without that basis reads none).
   */
  ownFunds?: 'thornode'
}

/** Reading failures as screening outcomes, counted for the metrics. */
export const fundingFailure = (error: unknown, metrics: V2RelayMetrics): Error => {
  if (error instanceof V2ScreeningRefusedError || error instanceof V2ScreeningUnavailableError) return error
  // A history read over several readings (owner's decision: resume, don't fail): ask again shortly.
  if (error instanceof FundingSourcesInProgressError) {
    metrics.count('screening.funding_sources.in_progress')
    return new V2ScreeningInProgressError()
  }
  if (error instanceof FundingSourcesTooManyError) {
    metrics.count('screening.funding_sources.too_many')
    // Which bound: the reading's budget, an oversized answer, or a count (transactions, actions, caps).
    if (error instanceof FundingSourcesBudgetError) metrics.count('screening.funding_sources.too_many.budget')
    else if (error instanceof FundingSourcesAnswerTooLargeError) metrics.count('screening.funding_sources.too_many.answer_size')
    return new V2ScreeningRefusedError('unscreenable', 'history_too_long')
  }
  if (error instanceof FundingSourcesUnexplainedError) {
    metrics.count('screening.funding_sources.unexplained')
    return new V2ScreeningRefusedError('unscreenable', 'history_unexplained')
  }
  if (error instanceof FundingSourcesNotSubwalletError) {
    metrics.count('screening.funding_sources.not_subwallet')
    return new V2ScreeningRefusedError('unscreenable', 'not_subwallet')
  }
  // A pruned node without an index of the account (shieldSenders.ts): final for this node, another node or the admission window serves it.
  if (error instanceof FundingSourcesUnavailableError && error.reason === 'history_not_indexed') {
    metrics.count('screening.funding_sources.history_not_indexed')
    return new V2HistoryNotIndexedError()
  }
  // An index that cannot prove the history or a Midgard behind the chain is an operator's fix.
  metrics.count(`screening.funding_sources.${error instanceof FundingSourcesUnavailableError ? error.reason : 'read'}`)
  return new V2ScreeningUnavailableError()
}

export const createShieldAccounting = (config: {
  screener: Screener
  fundingSources: FundingSourceReader
  /** Credits whose sources are screened, per denomination (the rest are held back as `too_many_sources`). */
  maxSourcesPerDenomination?: number
  dust?: DustPolicy
  /** Shadow mode of a light node's own funds (ownFundsShadow.ts): each own-funds reading is compared with Midgard's, after the answer. */
  ownFundsShadow?: OwnFundsShadow
  /**
   * `REDACTED_RETURN_TO_SANCTIONED_SENDER=1` (default off): a return of value to its recorded sender (returnToSender.ts) is relayed also where a
   * sanctions source lists the sender. Off, such a return is refused like every other relay to a listed address.
   */
  returnToSanctionedSender?: boolean
  /** Where a return's decision is recorded (the screening record, log.ts); without it nothing is written (tests). */
  record?: (decision: ScreeningDecision) => void
  /**
   * Accountings (a funding-source reading and the screening of its sources)
   * in flight at once, for GET /shieldable and shields together. One keeps
   * its place until it has ended, also after its caller stopped waiting (a
   * long first reading goes on and is checkpointed); beyond the bound a new
   * one is unavailable (503) at once.
   */
  maxConcurrentReadings?: number
  metrics?: V2RelayMetrics
}): ShieldAccounting => {
  const perDenomination = config.maxSourcesPerDenomination ?? DEFAULT_FUNDING_SOURCES_PER_DENOMINATION
  const dust = config.dust ?? DEFAULT_DUST
  const metrics = config.metrics ?? noRelayMetrics
  const maxConcurrent = config.maxConcurrentReadings ?? DEFAULT_MAX_FUNDING_READINGS
  if (!Number.isSafeInteger(perDenomination) || perDenomination < 1 || perDenomination > 1_024) {
    throw new Error('Invalid funding source budget')
  }
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 256) {
    throw new Error('Invalid funding reading bound')
  }
  let active = 0
  metrics.gauge('screening.funding_sources.in_flight', () => active)
  const returnToSanctioned = config.returnToSanctionedSender === true
  /**
   * G6, for GET /shieldable: per held-back secured coin that has recorded Layer-1 senders, what a return to each would be. Never the
   * answer's failure: exits that cannot be read now make every entry `unavailable`.
   */
  const returnsOf = async (report: FundingReport, coins: ReadonlyMap<string, CoinHold>): Promise<Map<string, ReturnToSender[]> | undefined> => {
    if (!config.fundingSources.securedExits) return undefined
    const held = [...coins.values()].filter(coin => coin.heldBack > 0n && securedChain(coin.denom) !== undefined)
    const recorded = senderLedgers(report.flow, report.subwallet, [])
    const wanted = held.filter(coin => recorded.has(coin.denom))
    if (!wanted.length) return undefined
    let exits: SecuredExit[] | undefined
    try {
      exits = await config.fundingSources.securedExits(report.subwallet, { height: report.height })
    } catch (_error) {
      metrics.count('screening.return_to_sender.exits_unavailable')
    }
    const ledgers = senderLedgers(report.flow, report.subwallet, exits ?? [])
    const found = new Map<string, ReturnToSender[]>()
    for (const coin of wanted) {
      found.set(coin.denom, await returnEntries({
        denom: coin.denom, balance: coin.balance, ledgers: ledgers.get(coin.denom) ?? [], exits: exits !== undefined,
        screener: config.screener, returnToSanctionedSender: returnToSanctioned,
      }))
    }
    return found
  }
  /** G6: the decision of a return judged, recorded before it is used (a decision that cannot be recorded is not used). */
  const recordReturn = (request: ReturnRequest, judged: Extract<Judged, { listed: true }>, outcome: 'allowed' | 'refused', kind?: ReturnRefusal, height?: number) => {
    if (!config.record) return
    try {
      config.record({
        address: request.destination.address, chain: request.destination.chain, purposes: ['return_to_sender'], result: 'flagged',
        basis: 'funding_history', ...(judged.reference === undefined ? {} : { ozoneReference: judged.reference }),
        returnToSender: { outcome, ...(kind === undefined ? {} : { kind }), ...(height === undefined ? {} : { height }) },
      })
    } catch (_error) {
      metrics.count('screening.log_failed')
      throw new V2ScreeningUnavailableError()
    }
  }
  return {
    dust,
    knownRoot: (root, height) => config.fundingSources.knownRoot(root, height),
    ...(config.fundingSources.isSubwallet ? {
      async isSubwallet(address: string) {
        try {
          return await config.fundingSources.isSubwallet!(address)
        } catch (error) {
          throw fundingFailure(error, metrics)
        }
      },
    } : {}),
    ...(config.fundingSources.securedExits ? {
      async returnToSender(subwallet: string, request: ReturnRequest, beforeScreening?: (report: FundingReport) => Promise<void>, options?: ExitOption) {
        // Whether it is a sub-wallet at all comes first, as everywhere: what a refusal says never depends on the lists for an address that is none.
        if (config.fundingSources.isSubwallet) {
          let registered: boolean
          try {
            registered = await config.fundingSources.isSubwallet(subwallet)
          } catch (error) {
            throw fundingFailure(error, metrics)
          }
          if (!registered) throw new V2ScreeningRefusedError('unscreenable', 'not_subwallet')
        }
        // What the lists say of the destination comes next (rule 4): cheap, and a refusal needs no reading of the sub-wallet's history.
        const judged = await judgeDestination(config.screener, request.destination, options)
        if (!judged.listed) {
          metrics.count('screening.return_to_sender.not_listed')
          return 'not_listed' as const
        }
        const refuse = (kind: ReturnRefusal, height?: number): never => {
          metrics.count(`screening.return_to_sender.refused.${kind}`)
          recordReturn(request, judged, 'refused', kind, height)
          throw new V2ScreeningRefusedError('flagged')
        }
        if (judged.sanctions && !returnToSanctioned) return refuse('sanctioned')
        if (active >= maxConcurrent) {
          metrics.count('screening.funding_sources.busy')
          throw new V2ScreeningUnavailableError(10)
        }
        active++
        try {
          const report = await config.fundingSources.sources(subwallet)
          if (beforeScreening) await beforeScreening(report)
          const exits = await config.fundingSources.securedExits!(report.subwallet, { height: report.height })
          const verdict = checkReturn(senderLedgers(report.flow, report.subwallet, exits), request)
          if (verdict !== 'ok') return refuse(verdict, report.height)
          metrics.count('screening.return_to_sender.allowed')
          recordReturn(request, judged, 'allowed', undefined, report.height)
          return 'allowed' as const
        } catch (error) {
          throw fundingFailure(error, metrics)
        } finally {
          active--
        }
      },
    } : {}),
    async account(subwallet, beforeScreening, options) {
      if (active >= maxConcurrent) {
        metrics.count('screening.funding_sources.busy')
        throw new V2ScreeningUnavailableError(10)
      }
      active++
      try {
        const report = await config.fundingSources.sources(subwallet)
        if (beforeScreening) await beforeScreening(report)
        // A flagged sub-wallet holds back everything in it (owner's decision of 2026-09-30): for instance one traced as the recipient of
        // flagged value through a Rujira trade. Nothing of it is shieldable or own (never on a degraded basis, like every screening here);
        // its value stays usable publicly. Whether it is a sub-wallet at all came first (the reading refuses an address that is none).
        const itself = (await config.screener.verdicts([{ address: subwallet, chain: THOR_CHAIN, purpose: 'subwallet' }]))
          .get(sourceKey({ address: subwallet, chain: THOR_CHAIN }))
        if (itself === undefined) throw new V2ScreeningUnavailableError()
        if (itself === 'unscreenable') throw new V2ScreeningRefusedError('unscreenable')
        if (itself === 'flagged') {
          metrics.count('screening.funding_sources.flagged_subwallet')
          const coins = new Map<string, CoinHold>()
          for (const [denom, balance] of [...report.balances].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
            if (balance > 0n) coins.set(denom, { denom, balance, shieldable: 0n, heldBack: balance, reasons: new Map([['flagged_source', balance]]) })
          }
          // Where the one thing the owner may still do with it, a return to its sender, is told (G6).
          const returns = options?.returnToSender ? await returnsOf(report, coins) : undefined
          return {
            subwallet: report.subwallet, height: report.height, coins, deficits: 0, shields: [], flaggedSources: [],
            ...(options?.ownFunds ? { ownFunds: { subwallet: report.subwallet, height: report.height, foreign: new Map(), swapRunning: false, own: new Map(),
              ...(options.returnDebits ? { reserveDebits: [], consistent: false } : {}) } } : {}),
            ...(returns ? { returns } : {}),
          }
        }
        const targets = selectFundingSources(report.flow, perDenomination)
        const verdicts = targets.length
          ? await config.screener.verdicts(targets.map(source => ({ ...source, purpose: 'subwallet_funding_source' })))
          : new Map<string, 'clean' | 'flagged' | 'unscreenable'>()
        // A source whose key is listed under another encoding is a flagged source (audit).
        const twinsOf = new Map(targets.map(source => [sourceKey(source), sameKeyTwinsOf(source.address, source.chain)]))
        const flags = await sameKeyFlagsOf(config.screener, [...twinsOf.values()].flat()
          .map(twin => ({ ...twin, purpose: 'subwallet_funding_source_twin' })))
        if (flags.size) metrics.count('screening.funding_sources.same_key_flagged')
        const verdictOf = (source: FundingSource) => {
          const own = verdicts.get(sourceKey(source))
          return own !== 'flagged' && (twinsOf.get(sourceKey(source)) ?? []).some(twin => flags.has(twinKey(twin))) ? 'flagged' : own
        }
        // The event loop gets a turn every few hundred items of the replay (holdBack.ts).
        const result = await accountFunding(report.flow, verdictOf, dust)
        if (result.deficits) metrics.count('screening.funding_sources.historic_deficit')
        const flaggedSources: FlaggedFundingSource[] = targets.flatMap(source => {
          if (verdicts.get(sourceKey(source)) === 'flagged') return [{ ...source }]
          const twin = (twinsOf.get(sourceKey(source)) ?? []).find(item => flags.has(twinKey(item)))
          return twin ? [{ ...source, twin: { address: twin.address, chain: twin.chain } }] : []
        })
        // Own-funds returns (D12): the same reading, its own value per denomination (the event loop gets its turns);
        // a contract's or THORChain's payout in another denomination is priced by the reader's reference (THORChain's pools: Midgard's
        // depth history on a full node, THORNode's pool depths on a light one), where it has one.
        const ownFunds = options?.ownFunds
          ? await readOwnFunds(report.flow, result, { prices: config.fundingSources.prices, ...(options.returnDebits ? { returnDebits: true } : {}) })
          : undefined
        // Shadow mode: the same reading as Midgard would decide it, compared after the answer (never awaited, never the answer).
        if (ownFunds && config.ownFundsShadow && !options?.returnDebits) void config.ownFundsShadow.compare(report, result, ownFunds)
        const returns = options?.returnToSender ? await returnsOf(report, result.coins) : undefined
        return { ...result, flaggedSources, ...(ownFunds ? { ownFunds } : {}), ...(returns ? { returns } : {}) }
      } catch (error) {
        throw fundingFailure(error, metrics)
      } finally {
        active--
      }
    },
  }
}

/**
 * The relay screening hook (R4): the targets of every message screened (any
 * refusal refuses the relay), then for a shield (a user's, or the automatic
 * return) the haircut accounting of the sub-wallet: the shield may move at
 * most the part of the balance that did not come from flagged or
 * unattributable sources (holdBack.ts). More is refused with
 * V2ShieldHeldBackError (403 `held_back`, with the shieldable amount), so the
 * UI can prove a shield of the allowed part instead. A shield that carries an
 * own-funds attestation (D12) is checked again on the same reading: no swap
 * of the sub-wallet running and the coin still within its own value
 * (ownFunds.ts); otherwise V2OwnFundsRefusedError (403
 * OWN_FUNDS_REFUSED: send it without the attestation), or, while a swap of the
 * sub-wallet that started since is running, V2OwnFundsUnavailableError (503
 * OWN_FUNDS_UNAVAILABLE `swap_in_progress`: ask again). The contract verifies
 * the signature; this keeps a return from using an attestation after the
 * sub-wallet spent its own value. A withdrawal and a call of a sub-wallet are
 * exits (targets.ts `exit`): no age of the screening basis blocks them, they
 * are screened on the last verified snapshot however old it is (screener.ts
 * rule 8). Bounded as a whole; a
 * timeout is "unavailable" (503), never a pass. Runs in the preflight pool
 * and again in the signer queue next to the fee checks (verdicts are cached,
 * so the second run is local, except an exit's on a stale snapshot or on no list).
 */
export const createRelayScreening = (config: {
  screener: Screener
  /** Without one, shielding is refused as unscreenable (or, on a light node, as `NODE_LIGHT`). */
  accounting?: ShieldAccounting
  /**
   * A light node (`REDACTED_NODE_INDEX=none`, indexMode.ts): it traces no funding source, so a relay that carries a shield is answered
   * `NODE_LIGHT` (V2NodeLightError) before any address of it is screened. Every other relay is screened as always. With an accounting
   * whose basis is `senders` (a tracing RPC, shieldSenders.ts) a shield is screened by its senders instead, and only one that carries
   * an own-funds attestation is answered `NODE_LIGHT`: such a node checks no own funds, unless its accounting reads them
   * (`ownFunds: 'thornode'`), which then checks the attestation as a full node does.
   */
  light?: boolean
  reviewedAffiliates: Iterable<string>
  /** The chain's account prefix (`PREFIX`, thor on THORChain). */
  addressPrefix?: string
  deadlineMs?: number
  metrics?: V2RelayMetrics
}): RelayScreening => {
  const reviewedAffiliates = new Set(config.reviewedAffiliates)
  const deadlineMs = config.deadlineMs ?? 10_000
  const metrics = config.metrics ?? noRelayMetrics
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1_000 || deadlineMs > 60_000) {
    throw new Error('Invalid relay screening deadline')
  }
  /** A shield's control note is in its root: the sub-wallet's previous action (which created it) must be in the reading. */
  const requireRoot = async (root: string | undefined, report: FundingReport) => {
    if (!root) return
    let known: boolean
    try {
      // On the source that made the reading, where the reading says which (a light node's own funds on two tracing RPCs that agree).
      known = report.knownRoot ? await report.knownRoot(root) : await config.accounting!.knownRoot(root, report.height)
    } catch (_error) {
      metrics.count('screening.funding_sources.read')
      throw new V2ScreeningUnavailableError()
    }
    if (!known) {
      metrics.count('screening.funding_sources.newer_action')
      throw new V2ScreeningUnavailableError(10)
    }
  }
  /**
   * Every target screened (any refusal refuses the relay), then the same key's other encodings of each (a flag refuses the relay: audit).
   * `options.exit`: an exit (targets.ts), which no age of the screening basis blocks (screener.ts rule 8).
   */
  const screenTargets = async (targets: ScreeningTarget[], options?: ExitOption) => {
    await config.screener.screen(targets, options)
    const flags = await sameKeyFlagsOf(config.screener, targets.flatMap(target =>
      sameKeyTwinsOf(target.address, target.chain).map(twin => ({ ...twin, purpose: `${target.purpose}_twin` }))), options)
    if (flags.size) {
      metrics.count('screening.refused.same_key')
      throw new V2ScreeningRefusedError('flagged')
    }
  }
  /** A light node that screens shields by their senders (shieldSenders.ts). */
  const lightSenders = config.light === true && config.accounting?.basis === 'senders'
  const run = async (messages: Record<string, unknown>[]) => {
    const needs = relayScreeningNeeds(messages, { reviewedAffiliates, addressPrefix: config.addressPrefix })
    if (config.light === true && needs.fundingSourcesOf.length > 0) {
      // Without a tracing RPC a light node screens no shield. With one it screens a shield by its senders, and relays it only without an
      // own-funds attestation (it checks no own funds): the return then waits in the admission window.
      if (!lightSenders) throw new V2NodeLightError()
      if (config.accounting?.ownFunds !== 'thornode' && needs.fundingSourcesOf.some(shield => shield.ownFunds)) throw new V2NodeLightError('own_funds')
    }
    // A withdrawal or a call of a sub-wallet: no age of the screening basis blocks it (screener.ts rule 8).
    const exitOptions: ExitOption | undefined = needs.exit ? { exit: true } : undefined
    // Relays carry no screening mark; only attestations do.
    if (needs.targets.length) {
      try {
        await screenTargets(needs.targets, exitOptions)
      } catch (error) {
        // G6: the one exit of a secured coin to a destination a list names may be a return of value to its sender (returnToSender.ts); every
        // other refusal, and every other shape of relay, stands.
        const exit = needs.securedReturn
        // A light node traces nothing, so it cannot tell a return of value to its sender from any other exit to a listed address. It does
        // not answer a refusal that looks final for what a full node may serve: the client takes it there (503, nothing was submitted).
        if (exit && config.light === true && error instanceof V2ScreeningRefusedError && error.kind === 'flagged') throw new V2NodeLightError()
        if (!exit || !config.accounting?.returnToSender || !(error instanceof V2ScreeningRefusedError) || error.kind !== 'flagged') throw error
        const outcome = await config.accounting.returnToSender(exit.subwallet,
          { denom: exit.denom, amount: exit.amount, destination: exit.destination, ...(exit.root ? { root: exit.root } : {}) },
          report => requireRoot(exit.root, report), exitOptions)
        // The lists no longer name it (they changed since the refusal): the ordinary screening decides again.
        if (outcome === 'not_listed') await screenTargets(needs.targets, exitOptions)
      }
    }
    for (const shield of needs.fundingSourcesOf) {
      if (!config.accounting) throw new V2ScreeningRefusedError('unscreenable')
      const result = await config.accounting.account(shield.subwallet, async report => {
        // The shield's control note is in its root: the sub-wallet's previous action (which created
        // it) must be in the reading, or its debits are missing from it. Retry once the index has it.
        await requireRoot(shield.root, report)
        // A shield larger than the balance that was traced would move funds
        // that arrived after the reading: not screened yet, so retry later.
        if ((report.balances.get(shield.amount.denom) ?? 0n) < shield.amount.amount) {
          metrics.count('screening.funding_sources.newer_funds')
          throw new V2ScreeningUnavailableError(10)
        }
      }, shield.ownFunds ? { ownFunds: true } : undefined)
      const coin = result.coins.get(shield.amount.denom)
      if (!coin || coin.shieldable < shield.amount.amount) {
        metrics.count('screening.funding_sources.held_back')
        throw new V2ShieldHeldBackError({
          denom: shield.amount.denom, balance: coin?.balance ?? 0n, shieldable: coin?.shieldable ?? 0n,
          heldBack: coin?.heldBack ?? 0n, reasons: coin?.reasons ?? new Map(), height: result.height,
        })
      }
      if (shield.ownFunds) {
        // D12: what the attestation stated must still hold at this reading (the contract checks the signature only).
        const decision = result.ownFunds ? decideOwnFunds(result.ownFunds, [shield.amount]) : { granted: false as const, kind: 'not_own_funds' as const }
        if (decision.granted === false) {
          // A swap of the sub-wallet that started since the attestation: nothing is proven while it runs, and it is no verdict on the
          // funds. Transient (503), as the attestation and the quote answer it; the client asks again after the swap ended.
          if (decision.kind === 'held_back') {
            metrics.count('screening.own_funds.unavailable.swap_in_progress')
            throw new V2OwnFundsUnavailableError('swap_in_progress')
          }
          metrics.count(`screening.own_funds.refused.${decision.kind}`)
          throw new V2OwnFundsRefusedError(decision.kind, result.height)
        }
      }
    }
  }
  return async messages => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        run(messages),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new V2ScreeningUnavailableError()), deadlineMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
