import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { createAgreeingChain } from '../../v2/screening/agreeingSources'
import { CheckpointStore, createFundingChain, FundingChain, FundingSourcesInProgressError, LEDGER_FORMAT } from '../../v2/screening/fundingSources'
import { createLedgerStore, ledgerStoreDir } from '../../v2/screening/ledgerStore'
import { CallTxSearch, createSendersSources } from '../../v2/screening/shieldSenders'
import { SwapQueue } from '../../v2/screening/thornodeSwapQueue'
import { SelfOnlyContracts, UserPricedContracts } from '../../v2/screening/userPriced'
import { ArchiveSetProblem, archiveSetProblem } from './archiveSet'

/**
 * CR-6: the one-account re-index from an archive RPC (`hops-cli reindex-account`). A node keeps THORNode's blocks for a window only, so
 * an account created before the node's earliest block, with no checkpoint in the node's own-funds index, has no own leaf on that node
 * (503 `history_not_indexed`): the node joined late, was resynced, or was down longer than the window. This reads that one account's whole
 * history from archive RPCs the operator names (Tendermint RPCs with the transaction index; two or more on different hosts, every answer
 * must agree, agreeingSources.ts; or one the operator names as its own, `--own-archive`), through the same reader the attestation uses, and leaves the verified checkpoint in the node's own index. The
 * node's reader then continues from it on its own chain, which needs blocks only above the checkpoint; a running node takes it at the
 * account's next reading (a checkpoint the reader has no copy of in memory is loaded from the store), no restart.
 *
 * What it trusts: the archives' answers become the node's reading of that account's past, as the node's own RPC's are for the rest, so
 * the operator names RPCs it trusts as it trusts its own (two independent ones agree or nothing is written; one alone only as its own). It writes only into the
 * node's existing index, never a new or another one: opening a store whose manifest differs would move the node's whole index aside.
 *
 * REVIEW4-node M3: and only as the index's owner (the node's user). Run as root it wrote checkpoints the node could not read (root's,
 * 0600), which the node's listing then dropped; so a process whose user is not the owner of the index is refused before anything is
 * read. The box's `install.sh reindex-account` runs it as the node's user with the node's settings.
 */
export class ReindexError extends Error {}
export { archiveSetProblem } from './archiveSet'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export const reindexAccount = async (params: {
  account: string
  /** The archive RPCs that hold the account's whole history: two or more on different hosts, every answer must agree; one only with `ownArchive`. */
  archives: readonly string[]
  /** The operator's word that the one archive is its own, trusted as its own RPC (`--own-archive`, as `HOPS_OWN_FUNDS_RPC` is); refused for two or more. */
  ownArchive?: boolean
  /** The node's own settings (HOPS_STATE_DIR, REDACTED_CHAIN_ID, REDACTED_PROXY, the address prefix) and its own-funds contract policy. */
  stateDir: string
  chainId: string
  proxy: string
  prefix: string
  userPriced: UserPricedContracts
  selfOnly: SelfOnlyContracts
  /** Tests: the archive chain itself (`archives` then only names it). */
  chain?: FundingChain
  /** REVIEW4-node M3: the user this runs as (tests; `process.getuid()` by default, none where the platform has no users). */
  uid?: number
  /** A long history is read over several readings (FundingSourcesInProgressError); at most this many (default 1,000). */
  maxRounds?: number
  timeoutMs?: number
  log?: (line: string) => void
}): Promise<{ height: number; rounds: number }> => {
  const dir = ledgerStoreDir(params.stateDir)
  const manifestFile = join(dir, 'manifest.json')
  if (!existsSync(manifestFile)) throw new ReindexError(`No own-funds index at ${dir}: the node keeps one with HOPS_OWN_FUNDS_INDEX on, from its first start`)
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  } catch (_error) {
    throw new ReindexError(`The own-funds index manifest ${manifestFile} cannot be read`)
  }
  if (!isRecord(manifest) || manifest.store !== 1 || manifest.format !== LEDGER_FORMAT || manifest.chain_id !== params.chainId || manifest.proxy !== params.proxy) {
    throw new ReindexError(`The own-funds index at ${dir} is for another chain, proxy or format: run this with the node's own settings`)
  }
  const uid = params.uid ?? process.getuid?.()
  if (uid !== undefined) {
    const owners = [dir, join(dir, 'ledgers')].filter(path => existsSync(path)).map(path => statSync(path).uid)
    const owner = owners.find(item => item !== uid)
    if (owner !== undefined) {
      throw new ReindexError(`The own-funds index at ${dir} is user ${owner}'s (the node's) and this runs as user ${uid}: what it wrote the node could not read. ` +
        'Run it as the node\'s user: on the box, sudo ./packaging/strict-box/install.sh reindex-account --account <address> --archive <url>,<url>')
    }
  }
  const problem = archiveSetProblem(params.archives, params.ownArchive)
  if (problem) throw new ReindexError(ARCHIVE_SET_MESSAGES[problem])
  const timeoutMs = params.timeoutMs ?? 30_000
  const chain = params.chain ?? await openArchiveChain({ archives: params.archives, proxy: params.proxy, chainId: params.chainId, timeoutMs })
  const store = createLedgerStore({ dir, chainId: params.chainId, proxy: params.proxy, ...(params.log ? { log: params.log } : {}) })
  return readArchiveHistory({ account: params.account, archives: params.archives, chain, store, chainId: params.chainId, proxy: params.proxy, prefix: params.prefix,
    userPriced: params.userPriced, selfOnly: params.selfOnly, timeoutMs, ...(params.maxRounds !== undefined ? { maxRounds: params.maxRounds } : {}) })
}

const ARCHIVE_SET_MESSAGES: Record<ArchiveSetProblem, string> = {
  none: '--archive <url>[,<url>] is required',
  twice: 'An archive is named twice',
  one_not_own: 'One archive is trusted only as your own (--own-archive): otherwise name two or more on different hosts, whose answers must agree',
  own_with_many: '--own-archive names one archive, your own; two or more must agree instead',
  same_host: 'Two archives on the same host are one source: name archives on different hosts',
}

/** The archives as one chain: the one own archive, or every archive agreeing on every answer (agreeingSources.ts). */
export const openArchiveChain = async (params: { archives: readonly string[]; proxy: string; chainId: string; timeoutMs: number }): Promise<FundingChain> =>
  params.archives.length === 1
    ? createFundingChain({ rpc: params.archives[0], proxyContract: params.proxy, chainId: params.chainId, timeoutMs: params.timeoutMs })
    : createAgreeingChain(await Promise.all(params.archives.map(rpc => createFundingChain({ rpc, proxyContract: params.proxy, chainId: params.chainId, timeoutMs: params.timeoutMs }))))

/**
 * One account's whole history read over `chain` (the archives) through the attestation's own reader, its verified checkpoint left in
 * `store` (the node's index): a long history over several readings (FundingSourcesInProgressError), at most `maxRounds` (default 1,000).
 * A fresh reader each time, so nothing of the account stays in this process's memory beyond the store.
 */
export const readArchiveHistory = async (params: {
  account: string; archives: readonly string[]; chain: FundingChain; store: CheckpointStore; chainId: string; proxy: string; prefix: string
  userPriced: UserPricedContracts; selfOnly: SelfOnlyContracts; timeoutMs: number; maxRounds?: number
  /** Tests: the calls' search and THORNode's swap queue (production: over the first archive, as the reader's own). */
  callTxs?: CallTxSearch; swapQueue?: SwapQueue
}): Promise<{ height: number; rounds: number }> => {
  const sources = createSendersSources({
    rpc: params.archives[0], proxyContract: params.proxy, chainId: params.chainId, addressPrefix: params.prefix, chain: params.chain, checkpoints: params.store,
    userPriced: params.userPriced, selfOnly: params.selfOnly, timeoutMs: params.timeoutMs,
    ...(params.callTxs ? { callTxs: params.callTxs } : {}), ...(params.swapQueue ? { swapQueue: params.swapQueue } : {}),
  })
  const maxRounds = params.maxRounds ?? 1_000
  for (let round = 1; round <= maxRounds; round++) {
    try {
      await sources.fundingSources.sources(params.account)
    } catch (error) {
      // A long history: the next reading continues where this one stopped.
      if (error instanceof FundingSourcesInProgressError) continue
      throw error
    }
    const height = sources.fundingSources.checkpoint?.(params.account)?.height
    if (height === undefined) throw new ReindexError('The reading left no checkpoint')
    return { height, rounds: round }
  }
  throw new ReindexError(`The history was not read whole in ${maxRounds} readings`)
}

/**
 * FINAL-GAP KI-N3: the node's own backfill. An account older than the node's chain, with no checkpoint in its index (`unindexable` in
 * ownFundsIndex.ts), is read from the archive RPCs the operator named once (HOPS_OWN_FUNDS_ARCHIVE_RPCS, the CLI's trust rule) into the
 * running node's own index, exactly as `hops-cli reindex-account` reads it, with no operator at hand: the node's reader then continues
 * from the checkpoint on its own chain. The archive chain is opened on first use (an archive down at start does not stop the node) and
 * again after a failure. `chain`: tests.
 */
export const createArchiveBackfill = (params: {
  archives: readonly string[]; ownArchive?: boolean; store: CheckpointStore; chainId: string; proxy: string; prefix: string
  userPriced: UserPricedContracts; selfOnly: SelfOnlyContracts; timeoutMs?: number; maxRounds?: number; chain?: FundingChain
  callTxs?: CallTxSearch; swapQueue?: SwapQueue
}): ((account: string) => Promise<{ height: number; rounds: number }>) => {
  const problem = archiveSetProblem(params.archives, params.ownArchive)
  if (problem) throw new ReindexError(ARCHIVE_SET_MESSAGES[problem])
  const timeoutMs = params.timeoutMs ?? 30_000
  let chain: Promise<FundingChain> | undefined
  const open = () => {
    if (params.chain) return Promise.resolve(params.chain)
    chain ??= openArchiveChain({ archives: params.archives, proxy: params.proxy, chainId: params.chainId, timeoutMs }).catch(error => { chain = undefined; throw error })
    return chain
  }
  return async account => readArchiveHistory({ account, archives: params.archives, chain: await open(), store: params.store, chainId: params.chainId, proxy: params.proxy,
    prefix: params.prefix, userPriced: params.userPriced, selfOnly: params.selfOnly, timeoutMs, ...(params.maxRounds !== undefined ? { maxRounds: params.maxRounds } : {}),
    ...(params.callTxs ? { callTxs: params.callTxs } : {}), ...(params.swapQueue ? { swapQueue: params.swapQueue } : {}) })
}
