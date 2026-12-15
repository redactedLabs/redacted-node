import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import { FundingMidgard, FundingReport, PriceReference } from './fundingSources'
import { HoldBackResult } from './holdBack'
import { OwnFundsReading, readOwnFunds } from './ownFunds'

/**
 * Shadow mode of a light node's own funds (REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL, docs/node-operator.md "Own funds on a light node"). A
 * light node attests own funds priced by THORNode's pool depths (thornodePrices.ts); in shadow mode it also reads the same return the way
 * a full node decides it with Midgard: the same flow and the same holds, valued at Midgard's pool prices (fundingSources.ts
 * createPoolPrices), and Midgard's view of a swap of the sub-wallet still running. It counts every difference and logs one line for each,
 * with the public sub-wallet address, the denomination and the two amounts only. It never changes an answer: the comparison runs after
 * the answer, detached, bounded in time, and any failure of it is counted and nothing else.
 *
 * Counters (`own_funds.shadow.*`): `compared`, `same`, `thornode_more` (the node attests more of a denomination with THORNode's prices than
 * the Midgard-priced reading: the difference to look at), `thornode_less`, `swap_running_differs` (Midgard and the chain rule disagree on a
 * swap still running), `error` (the priced reading or Midgard failed or timed out), `skipped` (SHADOW_MAX_IN_FLIGHT comparisons were
 * running already: a comparison holds its reading until it ends, so their number is bounded).
 */
/** Comparisons running at once, at most (each holds its reading until it ends); beyond it a reading is not compared (`skipped`). */
export const SHADOW_MAX_IN_FLIGHT = 4
export type OwnFundsShadow = {
  /** Compares the node's own-funds reading of a return (THORNode's prices) with Midgard's of the same reading. Never throws. */
  compare(report: FundingReport, holdBack: HoldBackResult, reading: OwnFundsReading): Promise<void>
  /** Resolves once every comparison started so far has ended (tests, shutdown). */
  settled(): Promise<void>
}

export const createOwnFundsShadow = (config: {
  /** Midgard's pool prices around a block (createPoolPrices over the shadow Midgard and the tracing RPC's block times). */
  prices: PriceReference
  /** Midgard's actions of an address, newest first: a pending one is a swap still running. */
  midgard?: Pick<FundingMidgard, 'actions'>
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  /** One comparison at most (the priced reading and Midgard together). */
  timeoutMs?: number
}): OwnFundsShadow => {
  const metrics = config.metrics ?? noRelayMetrics
  const log = config.log ?? (() => undefined)
  const timeoutMs = config.timeoutMs ?? 30_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) throw new Error('Invalid own-funds shadow bounds')
  const count = (name: string) => metrics.count(`own_funds.shadow.${name}`)
  const running = new Set<Promise<void>>()

  /** Midgard's view: a swap of the sub-wallet that is still pending among its newest actions. */
  const midgardSwapRunning = async (subwallet: string): Promise<boolean | undefined> => {
    if (!config.midgard) return undefined
    const page = await config.midgard.actions(subwallet)
    return page.actions.some(action => action.status === 'pending')
  }

  const compareOnce = async (report: FundingReport, holdBack: HoldBackResult, reading: OwnFundsReading): Promise<void> => {
    count('compared')
    const [priced, swapRunning] = await Promise.all([
      readOwnFunds(report.flow, holdBack, { prices: config.prices }),
      midgardSwapRunning(report.subwallet),
    ])
    let differs = false
    if (swapRunning !== undefined && swapRunning !== reading.swapRunning) {
      differs = true
      count('swap_running_differs')
      log(`Own-funds shadow: ${report.subwallet} at ${reading.height}: a swap still running, thornode ${reading.swapRunning ? 'yes' : 'no'}, midgard ${swapRunning ? 'yes' : 'no'}`)
    }
    for (const denom of [...new Set([...reading.own.keys(), ...priced.own.keys()])].sort()) {
      const ours = reading.own.get(denom) ?? 0n
      const theirs = priced.own.get(denom) ?? 0n
      if (ours === theirs) continue
      differs = true
      count(ours > theirs ? 'thornode_more' : 'thornode_less')
      log(`Own-funds shadow: ${report.subwallet} at ${reading.height}: ${denom} thornode ${ours} midgard ${theirs}`)
    }
    if (!differs) count('same')
  }

  return {
    compare(report, holdBack, reading) {
      if (running.size >= SHADOW_MAX_IN_FLIGHT) {
        count('skipped')
        return Promise.resolve()
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = Promise.race([
        compareOnce(report, holdBack, reading),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs) }),
      ]).catch(() => count('error')).finally(() => {
        if (timer) clearTimeout(timer)
        running.delete(done)
      })
      running.add(done)
      return done
    },
    async settled() {
      while (running.size) await Promise.all([...running])
    },
  }
}
