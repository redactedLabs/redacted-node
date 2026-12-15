import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelayMetrics } from '../../v2/metrics'
import { FundingSourcesUnavailableError } from '../../v2/screening/fundingSources'
import { DustPolicy } from '../../v2/screening/holdBack'
import { createLedgerStore, ledgerStoreDir } from '../../v2/screening/ledgerStore'
import { decideOwnFunds } from '../../v2/screening/ownFunds'
import { K_DIALECT, STRICT_DIALECT, useProxyDialect } from '../../v2/screening/proxyDialect'
import { Screener } from '../../v2/screening/screener'
import { createSendersAccounting, createSendersSources } from '../../v2/screening/shieldSenders'
import { createThornodePrices } from '../../v2/screening/thornodePrices'
import { emptySwapQueue } from '../../v2/screening/thornodeSwapQueue'
import { shippedOwnFundsContractPolicy } from '../../v2/screening/userPriced'
import { fakeTracingChain } from '../../v2/testing/fakeFundingChain'
import { ACCOUNT, FUND_28605009, POOLS_28605842, PROXY } from '../../v2/testing/mainnetShapes'
import { run } from '../cli'
import { parseHopsConfig } from '../config'
import { reindexAccount, ReindexError } from './reindexAccount'

// CR-6: an account created before the node's earliest block gets its own leaf after a one-account re-index from an archive RPC.

const CHAIN_ID = 'thorchain-1'
const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }
const screener: Screener = {
  async screen() { return { degraded: false } },
  async verdicts(targets) { return new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])) },
  async sameKeyFlags() { return new Set<string>() },
  async flags() { return { flags: [], unscreenable: false, unavailable: false } },
  mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
}
const policy = shippedOwnFundsContractPolicy()
const TIP = 28_700_100
/** The account's funding (740 btc-btc) on a chain with the whole history, or on one whose blocks start after it (a pruned node). */
const chainFrom = (earliest: number) => fakeTracingChain({
  txs: [{ height: FUND_28605009.height, index: FUND_28605009.index, hash: FUND_28605009.hash, events: FUND_28605009.events }],
  balances: { [ACCOUNT]: { 'btc-btc': 740n } }, proxy: PROXY, subwallet: ACCOUNT, height: TIP, earliest, createdAt: { [ACCOUNT]: 28605009 },
}).chain

const nodeOf = (stateDir: string, chainId = CHAIN_ID) => {
  const store = createLedgerStore({ dir: ledgerStoreDir(stateDir), chainId, proxy: PROXY })
  const metrics = createRelayMetrics()
  const sources = createSendersSources({ rpc: 'https://rpc.example', proxyContract: PROXY, chainId, metrics, chain: chainFrom(28_700_000), checkpoints: store,
    userPriced: policy.userPriced, selfOnly: policy.selfOnly, callTxs: async () => ({ totalCount: 0, txs: [] }), swapQueue: emptySwapQueue })
  const prices = createThornodePrices({ pools: { height: async () => TIP, pools: async () => POOLS_28605842 } })
  const accounting = createSendersAccounting({ screener, sources, proxyContract: PROXY, dust: NO_DUST, metrics,
    ownFunds: { prices, balancesAt: async () => new Map([['btc-btc', 740n]]) } })
  return { sources, accounting }
}

test('CR-6: an account older than the node\'s chain has no own leaf (history_not_indexed); after reindex-account from an archive the running node grants it', async () => {
  useProxyDialect(STRICT_DIALECT)
  const stateDir = mkdtempSync(join(tmpdir(), 'reindex-'))
  try {
    const node = nodeOf(stateDir)
    await assert.rejects(node.sources.fundingSources.sources(ACCOUNT), (error: unknown) => error instanceof FundingSourcesUnavailableError && error.reason === 'history_not_indexed')
    // The operator re-indexes the one account from an archive RPC into the node's own index (the running node's store).
    const done = await reindexAccount({ account: ACCOUNT, archives: ['https://archive.example'], ownArchive: true, stateDir, chainId: CHAIN_ID, proxy: PROXY, prefix: 'thor',
      userPriced: policy.userPriced, selfOnly: policy.selfOnly, chain: chainFrom(1) })
    assert.equal(done.rounds, 1)
    assert.ok(done.height >= FUND_28605009.height && done.height <= TIP, String(done.height))
    // The same running node: its reader loads the checkpoint from the store and continues on its own chain above it.
    const result = await node.accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(Object.fromEntries(result.ownFunds!.own), { 'btc-btc': 740n })
    assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'btc-btc', amount: 740n }]), { granted: true })
    // A restarted node too.
    const restarted = await nodeOf(stateDir).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(decideOwnFunds(restarted.ownFunds!, [{ denom: 'btc-btc', amount: 740n }]), { granted: true })
  } finally {
    useProxyDialect(K_DIALECT)
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('CR-6: reindex-account writes only into the node\'s own index: none there, or one of another chain or proxy, is refused and left as it is', async () => {
  useProxyDialect(STRICT_DIALECT)
  const stateDir = mkdtempSync(join(tmpdir(), 'reindex-'))
  const run = (over: Partial<Parameters<typeof reindexAccount>[0]> = {}) => reindexAccount({ account: ACCOUNT, archives: ['https://archive.example'], ownArchive: true, stateDir, chainId: CHAIN_ID,
    proxy: PROXY, prefix: 'thor', userPriced: policy.userPriced, selfOnly: policy.selfOnly, chain: chainFrom(1), ...over })
  try {
    await assert.rejects(run(), (error: unknown) => error instanceof ReindexError && /No own-funds index/.test(error.message))
    createLedgerStore({ dir: ledgerStoreDir(stateDir), chainId: CHAIN_ID, proxy: PROXY })
    const manifest = readFileSync(join(ledgerStoreDir(stateDir), 'manifest.json'), 'utf8')
    await assert.rejects(run({ chainId: 'thorchain-stagenet-2' }), (error: unknown) => error instanceof ReindexError && /another chain, proxy or format/.test(error.message))
    await assert.rejects(run({ proxy: 'thor1t3w9chzut3w9chzut3w9chzut3w9chzueshsqd' }), /another chain, proxy or format/)
    assert.equal(readFileSync(join(ledgerStoreDir(stateDir), 'manifest.json'), 'utf8'), manifest, 'the node\'s index is untouched')
    await assert.rejects(run({ archives: [] }), /--archive/)
    await assert.rejects(run({ archives: ['https://a.example', 'https://a.example'], ownArchive: false }), /named twice/)
    // VERIFY2 L3: one archive only as the operator's own; two or more on different hosts, never with --own-archive.
    await assert.rejects(run({ ownArchive: false }), (error: unknown) => error instanceof ReindexError && /--own-archive/.test(error.message))
    await assert.rejects(run({ ownArchive: undefined }), /--own-archive/)
    await assert.rejects(run({ archives: ['https://a.example', 'https://b.example'] }), /two or more must agree/)
    await assert.rejects(run({ archives: ['https://a.example:26657', 'http://A.example/rpc'], ownArchive: false }), /same host/)
    assert.equal(readFileSync(join(ledgerStoreDir(stateDir), 'manifest.json'), 'utf8'), manifest, 'nothing written')
    assert.equal((await run({ archives: ['https://a.example', 'https://b.example'], ownArchive: false })).rounds, 1, 'two on different hosts')
    writeFileSync(join(ledgerStoreDir(stateDir), 'manifest.json'), '{')
    await assert.rejects(run(), /cannot be read/)
  } finally {
    useProxyDialect(K_DIALECT)
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('hops-cli reindex-account: an archive and the account are required before anything is read; the command is listed', () => {
  const lines: string[] = []
  const out = (line: string) => { lines.push(line) }
  assert.throws(() => run(['reindex-account', '--account', ACCOUNT], out), /--archive <url>/)
  assert.throws(() => run(['reindex-account', '--account', ACCOUNT, '--archive', 'archive.example'], out), /--archive <url>/)
  assert.throws(() => run(['reindex-account', '--account', ACCOUNT], out), /--own-archive/)
  run(['help'], out)
  assert.match(lines.join('\n'), /reindex-account/)
})

// REVIEW4-node M3 (judge 1's probe): run as root on the box, reindex-account wrote root's checkpoints (0600), which the node's user cannot
// read and its listing then dropped as corrupt; and with the node's hops.env alone the CLI asked for the attestation key, the service's
// credential that hops.env never names. Now a user that does not own the index is refused before anything is read (the box's install.sh
// reindex-account runs it as the node's user, packaging/strict-box.test.cjs), and the CLI reads the settings without the key.
test('REVIEW4-node M3: a user that does not own the node\'s index (root on the box) is refused before anything is read or written; its owner reads', async () => {
  useProxyDialect(STRICT_DIALECT)
  const stateDir = mkdtempSync(join(tmpdir(), 'reindex-'))
  const run = (over: Partial<Parameters<typeof reindexAccount>[0]> = {}) => reindexAccount({ account: ACCOUNT, archives: ['https://archive.example'], ownArchive: true, stateDir, chainId: CHAIN_ID,
    proxy: PROXY, prefix: 'thor', userPriced: policy.userPriced, selfOnly: policy.selfOnly, chain: chainFrom(1), ...over })
  try {
    createLedgerStore({ dir: ledgerStoreDir(stateDir), chainId: CHAIN_ID, proxy: PROXY })
    const owner = process.getuid?.() ?? 1_000
    for (const uid of [0, owner + 1].filter(item => item !== owner)) {
      await assert.rejects(run({ uid }), (error: unknown) => error instanceof ReindexError &&
        new RegExp(`is user ${owner}'s \\(the node's\\) and this runs as user ${uid}`).test(error.message) && /install\.sh reindex-account/.test(error.message))
    }
    assert.deepEqual(readdirSync(join(ledgerStoreDir(stateDir), 'ledgers')), [], 'nothing written')
    assert.equal((await run({ uid: owner })).rounds, 1)
    assert.deepEqual(readdirSync(join(ledgerStoreDir(stateDir), 'ledgers')), [`${ACCOUNT}.json`])
  } finally {
    useProxyDialect(K_DIALECT)
    rmSync(stateDir, { recursive: true, force: true })
  }
})

/**
 * The environment the CLI reads in these tests: the given settings and nothing else of the node's. Every HOPS_ and REDACTED_ setting and
 * CREDENTIALS_DIRECTORY of whoever runs the suite is set aside until the returned restore (FU-REVIEW5-FIX: an own-funds policy overlay set
 * there reached the CLI under test, which the earlier list cleared under a name nothing reads, and the M3 test cleared it not at all).
 */
const nodeEnvironment = (settings: Record<string, string>): (() => void) => {
  const node = (key: string): boolean => /^(HOPS_|REDACTED_)/.test(key) || key === 'CREDENTIALS_DIRECTORY'
  const saved = new Map([...Object.keys(process.env).filter(node), ...Object.keys(settings)].map(key => [key, process.env[key]]))
  for (const key of saved.keys()) delete process.env[key]
  Object.assign(process.env, settings)
  return () => {
    for (const key of Object.keys(process.env).filter(node)) if (!saved.has(key)) delete process.env[key]
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('REVIEW4-node M3: hops-cli reindex-account reads the node\'s settings without the attestation key (the service\'s credential, never in hops.env)', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'reindex-cli-'))
  const settings: Record<string, string> = {
    REDACTED_CHAIN_ID: 'hops-localnet-1', REDACTED_RPC: 'http://127.0.0.1:26657', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true', REDACTED_PROXY: PROXY,
    HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k', HOPS_INDEPENDENT_VERIFIER: 'mock', HOPS_STATE_DIR: stateDir,
  }
  const restore = nodeEnvironment(settings)
  try {
    assert.throws(() => parseHopsConfig(process.env), /HOPS_ATTEST_KEY_FILE/, 'the node itself still needs it')
    assert.equal(parseHopsConfig(process.env, { attestKey: false }).attestKeyFile, '')
    // It gets past the settings to the index (none here): never the attestation key's refusal.
    await assert.rejects(Promise.resolve(run(['reindex-account', '--account', ACCOUNT, '--archive', 'https://archive.example', '--own-archive'], () => undefined)),
      (error: unknown) => error instanceof Error && /No own-funds index/.test(error.message))
  } finally {
    restore()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

// FU-N3 (final-gap CR-6): `hops-cli reindex-account` is a process of its own, whose proxy dialect is the K contract's by default; the node
// selects the Strict names at start (service.ts). Read with K's names, the account's consented funding (`wasm-hops_spend` `fund@create`) was
// foreign in the checkpoint it left, so the node it was run for still refused the own leaf. The CLI path itself, from argv to the index.
test('FU-N3: hops-cli reindex-account reads with the Strict proxy\'s names in its own (K by default) process: the node then grants the own leaf', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'reindex-cli-'))
  const chainId = 'hops-localnet-1'
  const settings: Record<string, string> = {
    REDACTED_CHAIN_ID: chainId, REDACTED_RPC: 'http://127.0.0.1:26657', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true', REDACTED_PROXY: PROXY,
    HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k', HOPS_INDEPENDENT_VERIFIER: 'mock', HOPS_STATE_DIR: stateDir,
  }
  const restore = nodeEnvironment(settings)
  try {
    createLedgerStore({ dir: ledgerStoreDir(stateDir), chainId, proxy: PROXY })
    useProxyDialect(K_DIALECT)
    const lines: string[] = []
    await run(['reindex-account', '--account', ACCOUNT, '--archive', 'https://archive.example', '--own-archive'], line => { lines.push(line) }, { archiveChain: chainFrom(1) })
    assert.match(lines.join('\n'), new RegExp(`indexed ${ACCOUNT} to height \\d+ in 1 reading`))
    // The node (Strict names) continues from the CLI's checkpoint and grants the account's own 740 btc-btc.
    useProxyDialect(STRICT_DIALECT)
    const result = await nodeOf(stateDir, chainId).accounting.account(ACCOUNT, undefined, { ownFunds: true })
    assert.deepEqual(Object.fromEntries(result.ownFunds!.own), { 'btc-btc': 740n })
    assert.deepEqual(decideOwnFunds(result.ownFunds!, [{ denom: 'btc-btc', amount: 740n }]), { granted: true })
  } finally {
    useProxyDialect(K_DIALECT)
    restore()
    rmSync(stateDir, { recursive: true, force: true })
  }
})
