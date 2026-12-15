import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'

import { createRelayMetrics } from '../../v2/metrics'
import { V2ScreeningInProgressError, V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { createFundingChain, FundingChain, FundingSourcesUnavailableError } from '../../v2/screening/fundingSources'
import { createLedgerStore } from '../../v2/screening/ledgerStore'
import { STRICT_DIALECT, useProxyDialect } from '../../v2/screening/proxyDialect'
import { ShieldAccountingResult } from '../../v2/screening/relayScreening'
import { createSendersAccounting, createSendersSources } from '../../v2/screening/shieldSenders'
import { createPoolRecorder, createThornodePools, createThornodePrices, poolRecordFile } from '../../v2/screening/thornodePrices'
import { Screener } from '../../v2/screening/screener'
import { createOwnFundsIndexer } from '../node/ownFundsIndex'

/** A screener that answers every address clean (what the Ozone stand-in of node-localnet.sh answers): the accounting's rules, not Ozone, are under test. */
const cleanScreener: Screener = {
  async screen() { return { degraded: false } },
  async verdicts(targets) { return new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])) },
  async sameKeyFlags() { return new Set() },
  async flags() { return { flags: [], unscreenable: false, unavailable: false } },
  mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
}

/**
 * The own-funds index on a local chain (packaging/strict-box/test/own-funds-index-localnet.sh): for every Spending account of the Strict
 * proxies given, the attestation's reading (the senders accounting with THORNode's prices, as main.ts assembles it) on a THORNode with the
 * whole history must equal the reading on the same THORNode seen through a window that starts after every account's creation, continued
 * from the index the follower built. The height is pinned, so both readings see the same chain. One PASS line per account, exit 1 on the
 * first difference.
 *
 *   HOPS_TEST_PROXIES=thor1...,thor1... [HOPS_TEST_RPC=http://127.0.0.1:42657] [HOPS_TEST_CHAIN_ID=thorchain-localnet-1] \
 *     TS_NODE_TRANSPILE_ONLY=true node -r ts-node/register src/hops/testing/ownFundsIndexLocalnet.ts
 */
const rpc = process.env.HOPS_TEST_RPC ?? 'http://127.0.0.1:42657'
const chainId = process.env.HOPS_TEST_CHAIN_ID ?? 'thorchain-localnet-1'
const proxies = (process.env.HOPS_TEST_PROXIES ?? '').split(',').map(item => item.trim()).filter(Boolean)
if (!proxies.length) {
  process.stderr.write('set HOPS_TEST_PROXIES to the Strict proxies of the local chain (comma-separated)\n')
  process.exit(2)
}

const metrics = createRelayMetrics()
const pass = (line: string) => process.stdout.write(`PASS  ${line}\n`)
const fail = (line: string): never => {
  process.stdout.write(`FAIL  ${line}\n`)
  process.stdout.write(`info  counters ${JSON.stringify(metrics.flush().counters)}\n`)
  process.exit(1)
}
const info = (line: string) => process.stdout.write(`info  ${line}\n`)

/** The same RPC with a pinned height (both readings read the same chain) and, with `earliest`, as a THORNode pruned to a window sees it. */
const view = (chain: FundingChain, tip: number, earliest?: number): FundingChain => {
  const gone = (height: number) => { throw new FundingSourcesUnavailableError(`height ${height} is not available, lowest height is ${earliest}`) }
  return {
    ...chain,
    height: async () => tip,
    ...(earliest !== undefined ? {
      earliestHeight: async () => earliest,
      blockEvents: async height => (height < earliest ? gone(height) : chain.blockEvents(height)),
      blockTxCount: async height => (height < earliest ? gone(height) : chain.blockTxCount(height)),
      balances: async (address, height) => (height < earliest ? gone(height) : chain.balances(address, height)),
    } : {}),
  }
}

const comparable = (result: ShieldAccountingResult) => ({
  height: result.height,
  coins: [...result.coins.values()].map(coin => ({ denom: coin.denom, balance: coin.balance.toString(), shieldable: coin.shieldable.toString(),
    heldBack: coin.heldBack.toString(), reasons: [...coin.reasons].map(([reason, amount]) => [reason, amount.toString()]) })),
  own: result.ownFunds ? {
    height: result.ownFunds.height, swapRunning: result.ownFunds.swapRunning, own: [...result.ownFunds.own].map(([denom, amount]) => [denom, amount.toString()]),
    foreign: [...result.ownFunds.foreign],
  } : null,
})

const main = async () => {
  useProxyDialect(STRICT_DIALECT)
  const work = mkdtempSync(join(tmpdir(), 'own-funds-index-localnet-'))
  const client = await CosmWasmClient.connect(rpc)
  const tip = await client.getHeight()
  info(`chain ${chainId} at ${rpc}, height pinned at ${tip}`)
  let compared = 0
  let bareRefused = 0
  try {
    for (const proxy of proxies) {
      // Every registered Spending account of this proxy (the `accounts` query, paged).
      const accounts: string[] = []
      let startAfter: string | null = null
      for (;;) {
        const page = await client.queryContractSmart(proxy, { accounts: { start_after: startAfter, limit: 100 } }) as { accounts: Array<{ address: string }> }
        accounts.push(...page.accounts.map(item => item.address))
        if (page.accounts.length < 100) break
        startAfter = page.accounts[page.accounts.length - 1].address
      }
      if (!accounts.length) {
        info(`${proxy}: no Spending accounts`)
        continue
      }
      const real = await createFundingChain({ rpc, proxyContract: proxy, chainId })
      const whole = view(real, tip)
      const prices = createThornodePrices({ pools: createThornodePools({ rpc, chainId }), recorder: createPoolRecorder({ file: poolRecordFile(join(work, 'state'), rpc), metrics }), metrics })
      prices.start()
      const common = { rpc, proxyContract: proxy, chainId, addressPrefix: 'thor', metrics }
      const accountingOf = (chain: FundingChain, store?: ReturnType<typeof createLedgerStore>) => {
        const sources = createSendersSources({ ...common, chain, ...(store ? { checkpoints: store } : {}) })
        const accounting = createSendersAccounting({ screener: cleanScreener, sources, proxyContract: proxy, addressPrefix: 'thor', metrics,
          ownFunds: { prices, balancesAt: (address, height) => real.balances(address, height) } })
        return { sources, accounting }
      }
      const read = async (accounting: ReturnType<typeof accountingOf>['accounting'], account: string, label: string) => {
        for (let attempt = 0; attempt < 60; attempt++) {
          try {
            return await accounting.account(account, undefined, { ownFunds: true })
          } catch (error) {
            if (error instanceof V2ScreeningInProgressError) continue
            if (error instanceof V2ScreeningUnavailableError) fail(`${account}: the ${label} reading is unavailable (${error.kind}, ${error.retryAfterSeconds} s): ${error.message}`)
            throw error
          }
        }
        return fail(`${account}: the ${label} reading did not complete in 60 attempts`)
      }

      // 1. The follower builds the index on the whole history (as the node does while its THORNode still holds the blocks).
      const store = createLedgerStore({ dir: join(work, `index-${proxy.slice(-8)}`), chainId, proxy })
      const follower = accountingOf(whole, store)
      const indexer = createOwnFundsIndexer({
        read: account => follower.sources.fundingSources.sources(account), checkpoint: account => follower.sources.fundingSources.checkpoint?.(account)?.height,
        indexed: () => store.list(), forget: account => store.forget(account),
        accounts: async (after, limit) => {
          const page = await client.queryContractSmart(proxy, { accounts: { start_after: after ?? null, limit } }) as { accounts: Array<{ address: string }> }
          return page.accounts.map(item => item.address)
        },
        height: async () => tip, earliest: async () => 1, maxReadsPerTick: 100, pagesPerTick: 100, metrics,
      })
      for (let tick = 0; tick < 60 && indexer.status().indexed < accounts.length; tick++) await indexer.tick()
      const status = indexer.status()
      if (status.indexed !== accounts.length) fail(`${proxy}: the follower indexed ${status.indexed} of ${accounts.length} accounts: ${JSON.stringify(status)}`)
      const checkpoints = store.list()
      const earliest = Math.min(...checkpoints.map(item => item.height)) + 1
      pass(`${proxy}: the follower indexed ${accounts.length} account(s); checkpoints at ${[...new Set(checkpoints.map(item => item.height))].join(', ')}; the window below is cut at ${earliest}`)

      // 2. Every account: the full reading on the whole history, and the reading on the windowed THORNode from the index, by a fresh node,
      // both at a later pinned height (a reading is two blocks behind its tip and needs the chain there: on a node that is the tip, above
      // the cut; here the chain must have moved on past the checkpoints first).
      let later = await client.getHeight()
      while (later < earliest + 3) {
        await new Promise(resolve => setTimeout(resolve, 500))
        later = await client.getHeight()
      }
      const full = accountingOf(view(real, later))
      const windowed = accountingOf(view(real, later, earliest), store)
      const bare = accountingOf(view(real, later, earliest))
      for (const account of accounts) {
        const created = await real.contractCreationHeight!(account)
        if (created === undefined || created >= earliest) fail(`${account}: created at ${created}, not below the cut ${earliest}`)
        const fromHistory = comparable(await read(full.accounting, account, 'whole-history'))
        const fromIndex = comparable(await read(windowed.accounting, account, 'windowed-from-index'))
        const same = JSON.stringify(fromHistory) === JSON.stringify(fromIndex)
        if (!same) fail(`${account}: index ${JSON.stringify(fromIndex)} differs from history ${JSON.stringify(fromHistory)}`)
        compared++
        let refused = 'read all the same (no EndBlock event of this account below the cut)'
        try {
          await bare.accounting.account(account, undefined, { ownFunds: true })
        } catch (error) {
          refused = error instanceof V2ScreeningUnavailableError ? `${error.kind} (${error.retryAfterSeconds} s)` : String(error)
          bareRefused++
        }
        pass(`${account} (created ${created}): own ${JSON.stringify(fromIndex.own?.own)} from the index == from the history at ${fromIndex.height}; coins ${fromIndex.coins.map(coin => `${coin.denom} ${coin.shieldable}/${coin.balance}`).join(', ') || 'none'}; without the index: ${refused}`)
      }
      prices.stop()
    }
    pass(`${compared} account(s) compared, ${bareRefused} unreadable without the index; metrics ${JSON.stringify(Object.fromEntries(Object.entries(metrics.flush().counters).filter(([name]) => name.startsWith('own_funds_index') || name.startsWith('screening.senders.history'))))}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  process.exit(0)
}

main().catch(error => { fail(`error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`) })
