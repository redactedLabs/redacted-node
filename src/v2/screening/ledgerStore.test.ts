import assert = require('node:assert/strict')
import test = require('node:test')
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'

import { createRelayMetrics } from '../metrics'
import {
  FundingChain, FundingReport, fundingSourceReader, FundingSourcesUnavailableError, INDEX_TRAIL_BLOCKS, Ledger, LEDGER_FORMAT, LEDGER_REVISION, moduleAccount,
  REVISION_REPLAY_MAX_MS, TxEvent,
} from './fundingSources'
import { accountFundingSync as accountFunding, DustPolicy, sourceKey, Verdict } from './holdBack'
import { createLedgerStore, decodeLedger, encodeLedger, STALE_TMP_MS } from './ledgerStore'
import { OwnFundsReading, readOwnFunds } from './ownFunds'

// The persistent own-funds index (ledgerStore.ts): the codec, the store's crash safety, and the proof the owner asked for (2026-10-20):
// a node whose THORNode keeps only a window of blocks answers an own-funds reading from the index exactly as a node with the whole
// history answers it from the chain, for every account of random histories, with the blocks below the index's checkpoints gone.

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const proxy = thor(1, 32)
const subwallet = thor(9, 32)
const spending = thor(20, 32)
const relayer = thor(2)
const alice = thor(3)
const carol = thor(4)
const bob = thor(6)
const asgard = moduleAccount('asgard')
const thorchain = moduleAccount('thorchain')
const EXECUTE = '/cosmwasm.wasm.v1.MsgExecuteContract'

const attrs = (pairs: Array<[string, string]>, index?: number) =>
  [...pairs, ...(index === undefined ? [] : [['msg_index', String(index)] as [string, string]])].map(([key, value]) => ({ key, value }))
const transfer = (recipient: string, sender: string, amount: string, index?: number): TxEvent =>
  ({ type: 'transfer', attributes: attrs([['recipient', recipient], ['sender', sender], ['amount', amount]], index) })
const message = (action: string, sender: string, index?: number): TxEvent =>
  ({ type: 'message', attributes: attrs([['action', action], ['sender', sender], ['module', 'x']], index) })
const execute = (contract: string, index?: number): TxEvent => ({ type: 'execute', attributes: attrs([['_contract_address', contract]], index) })
const created = (contract: string): TxEvent => ({ type: 'instantiate', attributes: attrs([['_contract_address', contract], ['code_id', '7']], 0) })
const signedBy = (address: string): TxEvent => ({ type: 'tx', attributes: attrs([['acc_seq', `${address}/12`]]) })
const txId = (seed: number) => seed.toString(16).toUpperCase().padStart(64, '0')

type FakeTx = { height: number; code?: number; events: TxEvent[]; index?: number; hash?: string }
const relayedSend = (height: number, from: string, to: string, amount: string): FakeTx => ({ height, index: 0,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(from, 0), transfer(to, from, amount, 0), signedBy(relayer)] })
const bankSend = (height: number, from: string, to: string, amount: string): FakeTx => ({ height, index: 0,
  events: [message('/cosmos.bank.v1beta1.MsgSend', from, 0), transfer(to, from, amount, 0), signedBy(from)] })
const reserveFunding = (height: number, to: string, amount: string): FakeTx => ({ height, index: 0,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), transfer(to, proxy, amount, 0), signedBy(relayer)] })
/** The account's own swap: its deposit into THORChain in a relayed call, with a known hash (the inbound id its payout names). */
const relayedSwap = (height: number, from: string, amount: string, hash: string): FakeTx => ({ height, index: 0, hash,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(from, 0), transfer(asgard, from, amount, 0), signedBy(relayer)] })
/** THORChain paying `to` in EndBlock for its own inbound (THORNode's `swap` record names the account as `from`): read from block_results. */
const paidOut = (to: string, amount: string, inTxId: string, input: string): TxEvent[] => [
  { type: 'swap', attributes: attrs([['pool', 'BTC.BTC'], ['id', inTxId], ['chain', 'THOR'], ['from', to], ['to', to], ['coin', input], ['memo', '=:x'], ['mode', 'EndBlock']]) },
  { type: 'transfer', attributes: attrs([['recipient', to], ['sender', thorchain], ['amount', amount], ['mode', 'EndBlock']]) },
  { type: 'outbound', attributes: attrs([['in_tx_id', inTxId], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', thorchain], ['to', to],
    ['coin', `${/^(\d+)/.exec(amount)![1]} THOR.RUNE`], ['memo', `OUT:${inTxId}`], ['mode', 'EndBlock']]) },
]

type State = { height: number; txs: FakeTx[]; blocks: Record<number, TxEvent[]>; balances: Record<string, Record<string, bigint>>; subwallets: string[] }

/** A tracing RPC with the whole history (the queries the reader asks, answered from the lists). */
const fakeChain = (state: State): FundingChain => {
  const matches = (event: TxEvent, key: string, address: string) => {
    const [type, attribute] = key.split('.')
    return event.type === type && event.attributes.some(item => item.key === attribute && item.value === address)
  }
  return {
    blockSearch: async (query, page, perPage) => {
      const single = /^block\.height=(\d+)$/.exec(query)
      if (single) {
        const height = Number(single[1])
        return height >= 1 && height <= state.height ? { totalCount: 1, heights: [height] } : { totalCount: 0, heights: [] }
      }
      const parsed = /^([a-z_]+\.[a-z_]+)='([^']+)' AND (?:block\.height>(\d+) AND )?block\.height<=(\d+)$/.exec(query)
      assert(parsed, query)
      const [, key, value, min, max] = parsed
      const found = Object.entries(state.blocks).map(([height, events]) => ({ height: Number(height), events }))
        .filter(block => block.height > Number(min ?? 0) && block.height <= Number(max) && block.events.some(event => matches(event, key, value)))
        .sort((a, b) => a.height - b.height)
      return { totalCount: found.length, heights: found.slice((page - 1) * perPage, page * perPage).map(block => block.height) }
    },
    blockTxCount: async height => state.txs.filter(tx => tx.height === height).length,
    blockEvents: async height => state.blocks[height] ?? [],
    contractCreator: async address => (state.subwallets.includes(address) ? proxy : thor(98)),
    // The shipped self-only list names code checksums (K-N6): no contract of this chain runs a listed code.
    contractCode: async () => undefined,
    // FU-REVIEW4 H1: the shipped policy binds the Ghost vaults to their deployment, so a reader asks for contract records (none here).
    contractRecord: async () => undefined,
    codeChecksum: async () => undefined,
    contractCreationHeight: async address => state.txs.find(tx => tx.events.some(event => matches(event, 'instantiate._contract_address', address)))?.height,
    height: async () => state.height,
    earliestHeight: async () => 1,
    balances: async address => new Map(Object.entries(state.balances[address] ?? {})),
    search: async (query, page, perPage) => {
      const exact = /^tx\.height=(\d+)$/.exec(query)
      const parsed = exact ? undefined : /^((?:[a-z_]+\.[a-z_]+='[^']+' AND )+)(?:tx\.height>(\d+) AND )?tx\.height<=(\d+)$/.exec(query)
      assert(exact || parsed, query)
      const conditions = parsed ? [...parsed[1].matchAll(/([a-z_]+\.[a-z_]+)='([^']+)'/g)].map(item => [item[1], item[2]]) : []
      const found = exact ? state.txs.filter(tx => tx.height === Number(exact[1])) : state.txs.filter(tx => tx.height > Number(parsed![2] ?? 0) &&
        tx.height <= Number(parsed![3]) && conditions.every(([key, value]) => tx.events.some(event => matches(event, key, value))))
      return {
        totalCount: found.length,
        txs: found.slice((page - 1) * perPage, page * perPage).map(tx => ({
          height: tx.height, code: tx.code ?? 0, events: tx.events, ...(tx.index !== undefined ? { index: tx.index } : {}), ...(tx.hash !== undefined ? { hash: tx.hash } : {}),
        })),
      }
    },
    isSubwallet: async address => state.subwallets.includes(address),
    knownRoot: async () => false,
  }
}

/**
 * The same RPC on a THORNode that keeps blocks from `earliest` on (packaging/strict-box/test/pruning-localnet.sh, CometBFT 0.38): blocks
 * and block results below it are gone ("height is not available"), and so is the application state there; the transaction and block
 * indexes are never pruned (tx_search and block_search still answer for pruned heights).
 */
const pruned = (chain: FundingChain, earliest: number): FundingChain => {
  const gone = () => { throw new FundingSourcesUnavailableError(`height is not available, lowest height is ${earliest}`) }
  return {
    ...chain,
    earliestHeight: async () => earliest,
    blockEvents: async height => (height < earliest ? gone() : chain.blockEvents(height)),
    blockTxCount: async height => (height < earliest ? gone() : chain.blockTxCount(height)),
    balances: async (address, height) => (height < earliest ? gone() : chain.balances(address, height)),
  }
}

const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }
// REVIEW4-node M3 (CR-6 beside the running node): `hops-cli reindex-account` run as root wrote a checkpoint the node's user could not read,
// and the node's list() dropped it as corrupt; and opening the store removed every temporary file, the running node's write in flight too.
test('REVIEW4-node M3: a checkpoint the store cannot read is left as it is and counted, never dropped as corrupt; readable again, it is read', { skip: process.getuid?.() === 0 && 'root reads every file' }, () => {
  const dir = scratch()
  try {
    const metrics = createRelayMetrics()
    const lines: string[] = []
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy, metrics, log: line => { lines.push(line) } })
    const ledger = richLedger()
    store.save(ledger)
    const file = join(dir, 'index', 'ledgers', `${subwallet}.json`)
    chmodSync(file, 0o000)
    assert.deepEqual(store.list(), [])
    assert.equal(store.load(subwallet), undefined)
    assert.ok(existsSync(file), 'left as it is')
    const counters = metrics.flush().counters
    assert.deepEqual([counters['own_funds_index.read_failed'], counters['own_funds_index.corrupt']], [2, undefined])
    assert.equal(lines.length, 1, 'said once an hour')
    assert.match(lines[0], /cannot be read \(its owner or permissions; run hops-cli as the node's own user/)
    // Another store's open (the node's restart) leaves it too.
    createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy }).list()
    assert.ok(existsSync(file))
    chmodSync(file, 0o600)
    assert.deepEqual(store.load(subwallet), ledger)
    assert.deepEqual(store.list(), [{ address: subwallet, height: 1_234 }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('REVIEW4-node M3: each write has a temporary file of its own; an open or a listing removes only a crash\'s (older than an hour), never a write in flight', () => {
  const dir = scratch()
  try {
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    const ledgers = join(dir, 'index', 'ledgers')
    const file = join(ledgers, `${subwallet}.json`)
    // Another process's writes in flight: the name an older build writes, and one of this build's.
    const inFlight = [`${subwallet}.json.tmp`, `${subwallet}.json.4242-0123456789ab.tmp`]
    for (const name of inFlight) writeFileSync(join(ledgers, name), 'half')
    // A second process opens the store (hops-cli reindex-account beside the running node) and writes the same account.
    const other = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    other.save(richLedger())
    assert.deepEqual(readdirSync(ledgers).filter(name => name.endsWith('.tmp')).sort(), [...inFlight].sort(), 'neither removed nor written over')
    assert.deepEqual(store.load(subwallet), richLedger())
    assert.deepEqual(store.list(), [{ address: subwallet, height: 1_234 }])
    assert.ok(existsSync(file))
    // A crash's temporary file (older than STALE_TMP_MS) goes at the next listing or open.
    const crashed = (Date.now() - STALE_TMP_MS - 60_000) / 1_000
    utimesSync(join(ledgers, inFlight[1]), crashed, crashed)
    store.list()
    assert.deepEqual(readdirSync(ledgers).filter(name => name.endsWith('.tmp')), [inFlight[0]])
    utimesSync(join(ledgers, inFlight[0]), crashed, crashed)
    createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    assert.deepEqual(readdirSync(ledgers), [`${subwallet}.json`])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const settle = (report: FundingReport, flagged: Record<string, Verdict> = {}, dust: DustPolicy = NO_DUST) =>
  accountFunding(report.flow, source => flagged[sourceKey(source)] ?? flagged[source.address] ?? 'clean', dust)
/** The own-funds answer the attestation decides on, in a comparable form. */
const ownOf = async (report: FundingReport, flagged: Record<string, Verdict> = {}, dust: DustPolicy = NO_DUST) => {
  const reading: OwnFundsReading = await readOwnFunds(report.flow, settle(report, flagged, dust))
  return { height: reading.height, swapRunning: reading.swapRunning, own: [...reading.own], foreign: [...reading.foreign] }
}
const scratch = () => mkdtempSync(join(tmpdir(), 'own-funds-index-'))

// --- the codec ------------------------------------------------------------------------------------------------------------------

const richLedger = (): Ledger => {
  const scope = (seed: string) => ({
    signers: new Set([`${seed}-signer`]), executed: new Set([proxy, subwallet]), actions: new Set([EXECUTE]), wasm: new Set([`${proxy}#call_subwallet`]),
    providers: new Set([relayer, alice]), claims: new Set<string>(),
    // K-N6: the mints of a message (a ledger written before the field has none, and reads back without it).
    ...(seed === 'a' ? { mints: new Set([`${proxy}#x/ghost-vault/rune#9800`]) } : {}),
  })
  return {
    address: subwallet, height: 1_234, balances: new Map([['rune', 10n ** 30n], ['btc-btc', 7n]]),
    txs: [
      { hash: 'AA'.repeat(32), height: 20, index: 0, transfers: [{ recipient: subwallet, sender: proxy, coins: [{ denom: 'rune', amount: 500n }], scope: '0', event: 0 },
        // REVIEW-node M3: a debit into an LP position of its own (a ledger written before the field has none, and reads back without it).
        { recipient: thorchain, sender: subwallet, coins: [{ denom: 'rune', amount: 100n }], scope: '0', event: 1, position: 'lp:ETH.ETH' }],
        scopes: new Map([['0', scope('a')]]), indexed: true, size: 10 },
      { hash: 'BLOCK-30-end', height: 30, index: 2_147_483_647, transfers: [{ recipient: subwallet, sender: thorchain, coins: [{ denom: 'rune', amount: 490n }, { denom: 'x', amount: 1n }], scope: '', event: 1,
        payout: [{ address: subwallet, chain: 'THOR', inTx: txId(7), input: [{ denoms: ['rune', 'thor.rune'], amount: 500n }], position: 'runepool' },
          // BL-N02: THORNode's TCY reward (`tcy_distribution`): position `tcy`, no inbound.
          { address: subwallet, chain: 'THOR', position: 'tcy', reward: true }] }],
        scopes: new Map(), indexed: false, merged: scope('b'), size: 12 },
      { hash: 'CC'.repeat(32), height: 40, index: 3, transfers: [], scopes: new Map(), indexed: false, size: 1, withheld: true },
    ],
    unexplained: new Map([['rune', 3n]]), withheld: new Map([['usdc', 12n]]), midgardFull: true, pending: new Map([['btc-btc', 7n]]), pendingFrom: 33, size: 22,
  }
}

test('codec: a checkpoint survives the round trip exactly (amounts beyond 2^64, sets, maps, payout senders, a withheld stub); anything else is refused', () => {
  const ledger = richLedger()
  const text = encodeLedger(ledger)
  assert(!text.includes('\n'), 'one line')
  assert.deepEqual(decodeLedger(text), ledger)
  assert.equal(encodeLedger(decodeLedger(text)), text, 'stable')
  // A reading in progress is never stored.
  assert.throws(() => encodeLedger({ ...ledger, progress: { cursor: { height: 1, done: new Set() }, txs: [], net: new Map(), withheld: new Map(), size: 0 } }))
  const broken = (edit: (value: any) => void) => {
    const value = JSON.parse(text)
    edit(value)
    assert.throws(() => decodeLedger(JSON.stringify(value)))
  }
  broken(value => { value.height = -1 })
  broken(value => { value.balances[0][1] = '1.5' })
  broken(value => { value.txs[0].transfers[0].coins[0][1] = 5 })
  broken(value => { value.txs[1].transfers[0].payout[0].in_tx = 7 })
  broken(value => { value.txs[1].transfers[0].payout[0].position = 'lp:' })
  broken(value => { value.txs[0].transfers[1].position = 'savers' })
  // BL-N02: a reward is `true` and only of the TCY position.
  broken(value => { value.txs[1].transfers[0].payout[1].reward = 'yes' })
  broken(value => { value.txs[1].transfers[0].payout[1].position = 'runepool' })
  // REVIEW-node M3: a checkpoint written before the positions reads back without them (LEDGER_FORMAT unchanged).
  const older = JSON.parse(text)
  delete older.txs[0].transfers[1].position
  delete older.txs[1].transfers[0].payout[0].position
  const read = decodeLedger(JSON.stringify(older))
  assert.deepEqual([read.txs[0].transfers[1].position, read.txs[1].transfers[0].payout![0]!.position], [undefined, undefined])
  broken(value => { value.txs[0].scopes[0][1].signers = 'x' })
  broken(value => { value.txs.reverse() })
  broken(value => { delete value.midgard_full })
  broken(value => { value.txs[2].withheld = false })
  // BL-N04: the replay's revision survives the round trip; absent it is 1 (never stored), and nothing else is a revision.
  const revised: Ledger = { ...ledger, revision: LEDGER_REVISION }
  assert.deepEqual(decodeLedger(encodeLedger(revised)), revised)
  assert.equal(encodeLedger({ ...ledger, revision: 1 }), text)
  broken(value => { value.revision = 1 })
  broken(value => { value.revision = '2' })
  // Owner's decision of 2026-12-06: the rebonds and operator rotations that named the account (`bondMarks`) survive the round trip; a
  // checkpoint without them reads back without them (no bond payout own), and a mark list that is not one is refused.
  const marked: Ledger = { ...ledger, bondMarks: { from: 5, nodes: new Map([[thor(31), 10], ['*', 20]]) } }
  const markedText = encodeLedger(marked)
  assert.deepEqual(decodeLedger(markedText), marked)
  assert.equal(encodeLedger(decodeLedger(markedText)), markedText, 'stable')
  assert.equal(decodeLedger(text).bondMarks, undefined)
  assert.deepEqual(decodeLedger(encodeLedger({ ...ledger, bondMarks: { from: 7, nodes: new Map() } })).bondMarks, { from: 7, nodes: new Map() })
  const brokenMarks = (edit: (value: any) => void) => {
    const value = JSON.parse(markedText)
    edit(value)
    assert.throws(() => decodeLedger(JSON.stringify(value)))
  }
  brokenMarks(value => { value.bond_marks.from = 0 })
  brokenMarks(value => { value.bond_marks.from = '5' })
  brokenMarks(value => { value.bond_marks.nodes = {} })
  brokenMarks(value => { value.bond_marks.nodes[0][0] = 'thor1x' })
  brokenMarks(value => { value.bond_marks.nodes[0][0] = 'savers' })
  brokenMarks(value => { value.bond_marks.nodes[0][1] = 0 })
  brokenMarks(value => { value.bond_marks.nodes[0][1] = '10' })
  brokenMarks(value => { value.bond_marks.nodes.push([thor(31), 11]) })
  brokenMarks(value => { value.bond_marks.nodes = Array.from({ length: 65 }, (_, index) => [thor(100 + index), 1]) })
  assert.deepEqual(decodeLedger(JSON.stringify({ ...JSON.parse(markedText), bond_marks: { from: 5, nodes: Array.from({ length: 64 }, (_, index) => [thor(100 + index), 1]) } })).bondMarks!.nodes.size, 64)
  // Review H1: a BOND that made the account a node's operator (`new_node`) survives the round trip; it names a node's address, never `*`,
  // and never stands beside a position. A checkpoint without it reads back without it.
  const made = richLedger()
  made.txs[0]!.transfers[0] = { ...made.txs[0]!.transfers[0]!, newNode: thor(31) }
  const madeText = encodeLedger(made)
  assert(madeText.includes(`"new_node":"${thor(31)}"`))
  assert.deepEqual(decodeLedger(madeText), made)
  assert.equal(encodeLedger(decodeLedger(madeText)), madeText, 'stable')
  assert.equal(decodeLedger(text).txs[0]!.transfers[0]!.newNode, undefined)
  const brokenMade = (edit: (value: any) => void) => {
    const value = JSON.parse(madeText)
    edit(value)
    assert.throws(() => decodeLedger(JSON.stringify(value)), /new_node/)
  }
  brokenMade(value => { value.txs[0].transfers[0].new_node = '*' })
  brokenMade(value => { value.txs[0].transfers[0].new_node = 'thor1x' })
  // Re-review R1: a withheld transaction's one debit that paid the bond module marks every node (`*`): kept there, refused on a parsed
  // transaction and beside a position.
  const everyNode = richLedger()
  everyNode.txs[2] = { ...everyNode.txs[2]!, transfers: [{ recipient: thorchain, sender: subwallet, coins: [{ denom: 'rune', amount: 100n }], scope: '', event: 0, newNode: '*' }], size: 2 }
  const everyText = encodeLedger(everyNode)
  assert.deepEqual(decodeLedger(everyText), everyNode)
  assert.equal(encodeLedger(decodeLedger(everyText)), everyText, 'stable')
  const brokenEvery = (edit: (value: any) => void) => {
    const value = JSON.parse(everyText)
    edit(value)
    assert.throws(() => decodeLedger(JSON.stringify(value)), /new_node/)
  }
  brokenEvery(value => { delete value.txs[2].withheld })
  brokenEvery(value => { value.txs[2].transfers[0].position = 'runepool' })
  brokenMade(value => { value.txs[0].transfers[0].new_node = 31 })
  brokenMade(value => { value.txs[0].transfers[1].new_node = thor(31) })
})

// --- the store ------------------------------------------------------------------------------------------------------------------

test('store: a checkpoint is written durably and read back; a torn or tampered file, or one of another format, is dropped, never read', () => {
  const dir = scratch()
  try {
    const metrics = createRelayMetrics()
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy, metrics })
    assert.equal(store.load(subwallet), undefined)
    const ledger = richLedger()
    store.save(ledger)
    assert.deepEqual(store.load(subwallet), ledger)
    assert.deepEqual(store.list(), [{ address: subwallet, height: 1_234 }])
    assert.deepEqual(store.stats(), { accounts: 1, oldestHeight: 1_234, newestHeight: 1_234 })
    const file = join(dir, 'index', 'ledgers', `${subwallet}.json`)
    const [header, body] = readFileSync(file, 'utf8').split('\n')
    assert.deepEqual(Object.keys(JSON.parse(header)), ['format', 'address', 'height', 'bytes', 'sha256'])
    assert.equal(JSON.parse(header).format, LEDGER_FORMAT)
    // Tampered body (a changed amount): the checksum fails, the file goes, the account is read again from the chain.
    writeFileSync(file, `${header}\n${body.replace('"500"', '"501"')}\n`)
    assert.equal(store.load(subwallet), undefined)
    assert(!existsSync(file))
    // Torn: a header with no body (a crash between the header and the body cannot happen with the rename, but a damaged disk can leave it).
    writeFileSync(file, `${header}\n`)
    assert.equal(store.load(subwallet), undefined)
    // Another format's file is not read either (and not listed).
    writeFileSync(file, `${header.replace(`"format":${LEDGER_FORMAT}`, `"format":${LEDGER_FORMAT + 1}`)}\n${body}\n`)
    assert.deepEqual(store.list(), [])
    assert.equal(store.load(subwallet), undefined)
    store.save(ledger)
    store.forget(subwallet)
    assert.equal(store.load(subwallet), undefined)
    assert.deepEqual(store.list(), [])
    const counters = metrics.flush().counters
    assert.equal(counters['own_funds_index.saved'], 2)
    assert.equal(counters['own_funds_index.corrupt'], 3)
    assert.equal(counters['own_funds_index.forgotten'], 1)
    // A leftover temporary file of an interrupted write (older than STALE_TMP_MS: REVIEW4-node M3) is removed at open, and never read.
    writeFileSync(join(dir, 'index', 'ledgers', `${spending}.json.tmp`), 'half')
    const crashed = (Date.now() - STALE_TMP_MS - 60_000) / 1_000
    utimesSync(join(dir, 'index', 'ledgers', `${spending}.json.tmp`), crashed, crashed)
    const reopened = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    assert.deepEqual(readdirSync(join(dir, 'index', 'ledgers')), [])
    assert.equal(reopened.retired, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('store: a store made for another proxy, chain or ledger format is moved aside at open and the index starts over', () => {
  const dir = scratch()
  try {
    const first = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    first.save(richLedger())
    const lines: string[] = []
    const other = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy: thor(77, 32), log: line => lines.push(line) })
    assert.equal(other.load(subwallet), undefined)
    assert(other.retired?.startsWith(join(dir, 'index.retired-')), other.retired)
    assert(existsSync(join(other.retired!, 'ledgers', `${subwallet}.json`)), 'kept aside, not deleted')
    assert.equal(lines.length, 1)
    assert.match(lines[0], /moved to .*index\.retired-/)
    // The same again, now the right one: nothing happens.
    const again = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy: thor(77, 32) })
    assert.equal(again.retired, undefined)
    // A newer ledger format starts over too (the reader's parsing changed: the stored checkpoints would not equal a full reading).
    again.save(richLedger())
    const newer = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy: thor(77, 32), format: LEDGER_FORMAT + 1 })
    assert.equal(newer.load(subwallet), undefined)
    assert(newer.retired)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- the equivalence ----------------------------------------------------------------------------------------------------------

/** Random histories of two Spending accounts paying each other, third parties, the Reserve and THORChain (own swaps paid out in EndBlock). */
const randomHistory = (seed: number) => {
  const rnd = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648 }
  const people = [alice, carol, bob, thor(70)]
  const state: State = {
    height: 20, txs: [{ height: 10, events: [created(subwallet), message(EXECUTE, relayer, 0), execute(proxy, 0), signedBy(relayer)] }, { height: 11, events: [created(spending)] }],
    blocks: {}, balances: { [subwallet]: {}, [spending]: {} }, subwallets: [subwallet, spending],
  }
  const add = (address: string, amount: bigint) => { state.balances[address].rune = (state.balances[address].rune ?? 0n) + amount }
  let height = 20
  let swaps = 0
  /** Some blocks of history: `steps` actions, then the chain a few blocks further. */
  const extend = (steps: number) => {
    for (let step = 0; step < steps; step++) {
      height += 1 + Math.floor(rnd() * 30)
      const roll = rnd()
      const wallet = rnd() < 0.5 ? subwallet : spending
      const other = wallet === subwallet ? spending : subwallet
      const have = state.balances[wallet].rune ?? 0n
      const amount = BigInt(1 + Math.floor(rnd() * 900))
      const spend = amount > have ? have : amount
      if (roll < 0.3) { state.txs.push(bankSend(height, people[Math.floor(rnd() * people.length)], wallet, `${amount}rune`)); add(wallet, amount) }
      else if (roll < 0.5 || have === 0n) { state.txs.push(reserveFunding(height, wallet, `${amount}rune`)); add(wallet, amount) }
      else if (roll < 0.65) { state.txs.push(relayedSend(height, wallet, other, `${spend}rune`)); add(wallet, -spend); add(other, spend) }
      else if (roll < 0.8) { state.txs.push(relayedSend(height, wallet, bob, `${spend}rune`)); add(wallet, -spend) }
      else {
        // The account's own swap, paid out by THORChain in the next block's EndBlock (a little less: the pool's fee).
        const id = txId(1_000 + swaps++)
        state.txs.push(relayedSwap(height, wallet, `${spend}rune`, id))
        add(wallet, -spend)
        const back = (spend * 98n) / 100n
        if (back > 0n) {
          height += 1
          state.blocks[height] = paidOut(wallet, `${back}rune`, id, `${spend} THOR.RUNE`)
          add(wallet, back)
        }
      }
    }
    state.height = height + 3
    height = state.height
  }
  return { state, extend }
}
const verdictSets: Record<string, Verdict>[] = [{}, { [alice]: 'flagged' }, { [carol]: 'unscreenable', [thor(70)]: 'flagged' }]
const dust: DustPolicy = { maxCredit: 1_000n, maxPerWindow: 10_000n, windowBlocks: 100 }

test('equivalence: with the index, a node whose blocks below the checkpoints are pruned answers exactly as a node with the whole history (random histories, both accounts)', async () => {
  const dir = scratch()
  try {
    let compared = 0
    let bareRefusals = 0
    for (let seed = 1; seed <= 24; seed++) {
      const { state, extend } = randomHistory(seed)
      const store = createLedgerStore({ dir: join(dir, `index-${seed}`), chainId: 'thorchain-1', proxy })
      // The follower: a reader that keeps the index as the chain grows (its checkpoints go to the store).
      const follower = fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store })
      let checkpointed: number | undefined
      for (let round = 0; round < 5; round++) {
        extend(8)
        if (checkpointed !== undefined) {
          // A node that starts fresh (nothing in memory) on a THORNode that lost every block up to the checkpoint: the strictest cut the
          // index allows (blocks above the checkpoint exist; the checkpoint's trail is re-read from the unpruned transaction index).
          const earliest = checkpointed + 1
          const indexed = fundingSourceReader({ chain: pruned(fakeChain(state), earliest), proxyContract: proxy, checkpoints: store })
          const full = fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy })
          for (const account of [subwallet, spending]) {
            const fromIndex = await indexed.sources(account)
            const fromHistory = await full.sources(account)
            assert.equal(fromIndex.height, fromHistory.height)
            for (const flagged of verdictSets) {
              assert.deepEqual(settle(fromIndex, flagged, dust), settle(fromHistory, flagged, dust), `seed ${seed} round ${round} ${account}`)
              assert.deepEqual(await ownOf(fromIndex, flagged, dust), await ownOf(fromHistory, flagged, dust), `own funds: seed ${seed} round ${round} ${account}`)
            }
            compared++
          }
          // Without the index the same node cannot read a history whose own EndBlock events (block_results) are below the cut: the
          // pruning is real. (CometBFT never prunes its transaction index, so a history of transactions alone still reads; THORChain
          // pays every swap out in EndBlock, so a real account's history is never that.)
          const bare = fundingSourceReader({ chain: pruned(fakeChain(state), earliest), proxyContract: proxy })
          const prunedPayouts = Object.entries(state.blocks).some(([height, events]) => Number(height) < earliest &&
            events.some(event => event.type === 'transfer' && event.attributes.some(item => item.key === 'recipient' && item.value === subwallet)))
          if (prunedPayouts) {
            await assert.rejects(bare.sources(subwallet), FundingSourcesUnavailableError)
            bareRefusals++
          }
        }
        // The follower advances the index (both accounts: one is read as the other's payer, but not always; read each).
        for (const account of [subwallet, spending]) await follower.sources(account)
        checkpointed = Math.min(...[subwallet, spending].map(account => follower.checkpoint!(account)!.height))
        assert.equal(checkpointed, state.height - 2, 'the checkpoint is the reading height (two blocks behind the tip)')
      }
    }
    assert(compared >= 24 * 4 * 2, `${compared} comparisons`)
    assert(bareRefusals >= 24, `${bareRefusals} readings a node without the index could not make`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('equivalence: a stored checkpoint whose trail the chain no longer confirms is forgotten, never continued; a checkpoint needs blocks only above itself', async () => {
  const dir = scratch()
  try {
    // A history in which THORChain paid the account out in EndBlock early on (block_results a pruned node no longer holds).
    const paidEarly = (candidate: ReturnType<typeof randomHistory>) => Object.entries(candidate.state.blocks).some(([height, events]) =>
      Number(height) < candidate.state.height - 40 && events.some(event => event.type === 'transfer' && event.attributes.some(item => item.key === 'recipient' && item.value === subwallet)))
    let history = randomHistory(99)
    history.extend(12)
    for (let seed = 100; !paidEarly(history); seed++) {
      history = randomHistory(seed)
      history.extend(12)
    }
    const { state, extend } = history
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    // The follower indexes every registered account (a payer that is not indexed could not be followed after the pruning: held back).
    const follower = fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store })
    for (const account of [subwallet, spending]) await follower.sources(account)
    const saved = store.load(subwallet)!
    const checkpoint = saved.height
    extend(6)
    // Exactly at the edge: the first retained block is the one after the checkpoint (fine), one block later it is not (the block after the
    // checkpoint may hold the account's own EndBlock events and is gone).
    const atEdge = fundingSourceReader({ chain: pruned(fakeChain(state), checkpoint + 1), proxyContract: proxy, checkpoints: store })
    const full = await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy }).sources(subwallet)
    assert.deepEqual(settle(await atEdge.sources(subwallet)), settle(full))
    assert.equal(atEdge.checkpoint!(subwallet)!.height, state.height - 2)
    // A checkpoint whose last blocks the index no longer reads the same (audit): forgotten, from the store too, and the history is read
    // in full, which a pruned node cannot: unavailable, never an answer from a checkpoint the chain does not confirm.
    const tampered: Ledger = { ...saved, txs: [...saved.txs, { hash: 'DD'.repeat(32), height: checkpoint - 1, index: 0, transfers: [], scopes: new Map(), indexed: false, size: 1, withheld: true }] }
    const other = createLedgerStore({ dir: join(dir, 'index-2'), chainId: 'thorchain-1', proxy })
    other.save(tampered)
    const suspicious = fundingSourceReader({ chain: pruned(fakeChain(state), checkpoint + 1), proxyContract: proxy, checkpoints: other })
    await assert.rejects(suspicious.sources(subwallet), FundingSourcesUnavailableError)
    assert.equal(other.load(subwallet), undefined, 'forgotten from the store')
    // On a node with the whole history the same tampered checkpoint is forgotten and the history read in full, exactly like a full reading.
    const whole = createLedgerStore({ dir: join(dir, 'index-3'), chainId: 'thorchain-1', proxy })
    whole.save(tampered)
    const healed = fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: whole })
    assert.deepEqual(settle(await healed.sources(subwallet)), settle(full))
    assert.equal(whole.load(subwallet)!.height, state.height - 2, 'the new checkpoint replaces the tampered one')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('BL-N04: a stored checkpoint of an older revision is read again from the creation where the chain holds it, stays as it is where it does not, and serves again when the replay fails or takes too long', async () => {
  const dir = scratch()
  try {
    // A history in which THORChain paid the account for its own swaps (a payout whose sender an older replay may not have recorded).
    const paid = (candidate: ReturnType<typeof randomHistory>) => Object.values(candidate.state.blocks).some(events => events.some(event => event.type === 'outbound' &&
      event.attributes.some(item => item.key === 'to' && item.value === subwallet)))
    let history = randomHistory(200)
    history.extend(8)
    for (let seed = 201; !paid(history); seed++) {
      history = randomHistory(seed)
      history.extend(8)
    }
    const { state } = history
    const fresh = createLedgerStore({ dir: join(dir, 'fresh'), chainId: 'thorchain-1', proxy })
    await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: fresh }).sources(subwallet)
    const saved = fresh.load(subwallet)!
    assert.equal(saved.revision, LEDGER_REVISION, 'a reading from the creation writes this revision')
    // The same checkpoint as an older node wrote it: no revision, and its payouts with no sender recorded (what it did not record counts
    // less as own: the payouts name nobody).
    const older: Ledger = { ...saved, txs: saved.txs.map(tx => ({ ...tx, transfers: tx.transfers.map(item => (item.payout ? { ...item, payout: item.payout.map(() => null) } : item)) })) }
    delete older.revision
    const olderStore = (name: string) => {
      const store = createLedgerStore({ dir: join(dir, name), chainId: 'thorchain-1', proxy })
      store.save(older)
      return store
    }
    const extended = { ...state, height: state.height + 4 }
    const truthLater = await ownOf(await fundingSourceReader({ chain: fakeChain(extended), proxyContract: proxy }).sources(subwallet))
    // The chain holds the account's whole history: read again from the creation, the same answer as a full reading, and the new checkpoint
    // (this revision) replaces the older one.
    const outcomes: string[] = []
    const replayStore = olderStore('replay')
    const replay = fundingSourceReader({ chain: fakeChain(extended), proxyContract: proxy, checkpoints: replayStore, onRevision: outcome => outcomes.push(outcome) })
    assert.deepEqual(await ownOf(await replay.sources(subwallet)), truthLater)
    assert.deepEqual([outcomes, replayStore.load(subwallet)!.revision], [['replayed'], LEDGER_REVISION])
    await replay.sources(subwallet)
    assert.deepEqual(outcomes, ['replayed'], 'once')
    // A pruned node (its first block after the creation, right after the checkpoint): the older checkpoint stays as it is and is read on
    // from (it counts less as own than the full reading, never more), once asked; the checkpoint read on from it keeps the older revision.
    const keptOutcomes: string[] = []
    const keptStore = olderStore('kept')
    const kept = fundingSourceReader({ chain: pruned(fakeChain(extended), older.height + 1), proxyContract: proxy, checkpoints: keptStore,
      onRevision: outcome => keptOutcomes.push(outcome) })
    const keptAnswer = await ownOf(await kept.sources(subwallet))
    assert.notDeepEqual(keptAnswer, truthLater)
    await kept.sources(subwallet)
    assert.deepEqual([keptOutcomes, keptStore.load(subwallet)!.revision, keptStore.load(subwallet)!.height], [['kept'], undefined, extended.height - 2])
    // A replay that fails (here the creation cannot be read): the older checkpoint serves again, as on the pruned node, and is not replayed again.
    const failingOutcomes: string[] = []
    const failingStore = olderStore('failing')
    const whole = fakeChain(extended)
    const noCreation: FundingChain = { ...whole, search: async (query, page, perPage) => {
      if (query.startsWith('instantiate.')) throw new Error('down')
      return whole.search(query, page, perPage)
    } }
    const failing = fundingSourceReader({ chain: noCreation, proxyContract: proxy, checkpoints: failingStore, onRevision: outcome => failingOutcomes.push(outcome) })
    await assert.rejects(failing.sources(subwallet), FundingSourcesUnavailableError)
    assert.deepEqual([failingOutcomes, failingStore.load(subwallet)!.height], [['replayed', 'restored'], older.height])
    assert.deepEqual(await ownOf(await failing.sources(subwallet)), keptAnswer)
    assert.deepEqual(failingOutcomes, ['replayed', 'restored'])
    // A replay still unfinished after REVISION_REPLAY_MAX_MS gives up the same way (a long history read over many readings, here one
    // that cannot proceed because the chain is busy).
    let now = 1_000_000
    const slowOutcomes: string[] = []
    const slowStore = olderStore('slow')
    let busy = true
    const busyChain: FundingChain = { ...whole, search: async (query, page, perPage) => {
      if (busy && query.startsWith('instantiate.')) throw new FundingSourcesUnavailableError('busy', 'busy')
      return whole.search(query, page, perPage)
    } }
    const slow = fundingSourceReader({ chain: busyChain, proxyContract: proxy, checkpoints: slowStore, clock: () => now, onRevision: outcome => slowOutcomes.push(outcome) })
    await assert.rejects(slow.sources(subwallet), FundingSourcesUnavailableError)
    assert.deepEqual(slowOutcomes, ['replayed'], 'the chain\'s state is no failure of the replay')
    now += REVISION_REPLAY_MAX_MS + 1
    busy = false
    assert.deepEqual(await ownOf(await slow.sources(subwallet)), keptAnswer)
    assert.deepEqual(slowOutcomes, ['replayed', 'restored'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a failed write keeps the checkpoint in memory and counts it; the next reading still answers', async () => {
  const dir = scratch()
  try {
    const { state, extend } = randomHistory(7)
    extend(6)
    const metrics = createRelayMetrics()
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy, metrics })
    // The ledgers directory replaced by a file: nothing can be written there.
    rmSync(join(dir, 'index', 'ledgers'), { recursive: true })
    writeFileSync(join(dir, 'index', 'ledgers'), 'not a directory')
    const funding = fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store })
    const first = await funding.sources(subwallet)
    assert(metrics.flush().counters['own_funds_index.write_failed'] >= 1, 'the write failed and was counted')
    assert.equal(funding.checkpoint!(subwallet)!.height, first.height, 'in memory all the same')
    extend(3)
    assert.deepEqual(settle(await funding.sources(subwallet)), settle(await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy }).sources(subwallet)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Owner's decision of 2026-12-06: the rebonds and operator rotations that name an account (Ledger.bondMarks), read beside its history.
const rebondOf = (height: number, node: string, from: string, to: string): FakeTx => ({ height, index: 0, events: [message('/types.MsgDeposit', from, 0),
  { type: 'rebond', attributes: attrs([['amount', '500'], ['node_address', node], ['old_bond_address', from], ['new_bond_address', to]]) }, signedBy(from)] })
const rotateOf = (height: number, node: string, signer: string, operator: string): FakeTx => ({ height, index: 0, events: [message('/types.MsgDeposit', signer, 0),
  { type: 'operator_rotate', attributes: attrs([['signer', signer], ['node_address', node], ['operator_address', operator]]) }, signedBy(signer)] })
/** The chain, with the searches for rebonds and operator rotations written down (each once: a reading asks for a page more than once). */
const markSearches = (chain: FundingChain, queries: string[]): FundingChain => ({ ...chain, search: async (query, page, perPage) => {
  if (/^(rebond|operator_rotate)\./.test(query) && !queries.includes(query)) queries.push(query)
  return chain.search(query, page, perPage)
} })

test('owner\'s decision of 2026-12-06: the rebonds and operator rotations that name an account are read only where the index holds them, kept in its checkpoint, continued from its trail, read whole again after a gap, and never forgotten', async () => {
  const dir = scratch()
  try {
    const { state, extend } = randomHistory(5)
    extend(10)
    state.height = Math.max(state.height, 400)
    const [node, node2, node3] = [thor(31), thor(32), thor(33)]
    const [first, second] = [state.height - 250, state.height - 240]
    state.txs.push(rebondOf(first, node, alice, subwallet), rotateOf(second, node2, alice, subwallet))
    // Unset (an index without the keys): none is searched for, none is kept, and the flow carries none (every bond payout foreign).
    const unsetQueries: string[] = []
    const unsetStore = createLedgerStore({ dir: join(dir, 'unset'), chainId: 'thorchain-1', proxy })
    const unset = await fundingSourceReader({ chain: markSearches(fakeChain(state), unsetQueries), proxyContract: proxy, checkpoints: unsetStore }).sources(subwallet)
    assert.deepEqual(unsetQueries, [])
    assert.equal(unset.flow.bondMarks, undefined)
    assert.equal(unsetStore.load(subwallet)!.bondMarks, undefined)
    assert.throws(() => fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, bondIndexFrom: 0 }), /Invalid funding source bounds/)
    assert.throws(() => fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, bondIndexFrom: 1.5 }), /Invalid funding source bounds/)
    // Set: the account's first reading searches the whole index; the marks are complete from the later of `bondIndexFrom` and the chain's first block.
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    const queries: string[] = []
    const reader = () => fundingSourceReader({ chain: markSearches(fakeChain(state), queries), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1 })
    const read = await reader().sources(subwallet)
    assert.deepEqual(read.flow.bondMarks, { from: 1, nodes: new Map([[node, first], [node2, second]]) })
    assert.equal(queries.length, 4)
    assert(queries.every(query => !query.includes('tx.height>')), 'the whole index')
    assert.deepEqual(queries.map(query => query.split('=')[0]).sort(), ['operator_rotate.operator_address', 'operator_rotate.signer', 'rebond.new_bond_address', 'rebond.old_bond_address'])
    assert.deepEqual((await reader().sources(spending)).flow.bondMarks, { from: 1, nodes: new Map() }, 'another account: none of its own')
    const checkpoint = store.load(subwallet)!
    assert.deepEqual(checkpoint.bondMarks, { from: 1, nodes: new Map([[node, first], [node2, second]]) }, 'kept in the checkpoint')
    // Continued: only the checkpoint's trail on is searched; the marks below it stay (never forgotten), a new one is added, and a rotation
    // whose node cannot be read marks every node.
    state.height += 300
    const [third, fourth] = [state.height - 30, state.height - 20]
    state.txs.push(rebondOf(third, node3, bob, subwallet), rotateOf(fourth, 'not-a-node', subwallet, bob))
    queries.length = 0
    const continued = await reader().sources(subwallet)
    assert.equal(queries.length, 4)
    assert(queries.every(query => query.includes(`tx.height>${checkpoint.height - INDEX_TRAIL_BLOCKS} AND `)), 'from the trail')
    assert(checkpoint.height - INDEX_TRAIL_BLOCKS > second, 'the earlier marks are below the trail')
    assert.deepEqual(continued.flow.bondMarks, { from: 1, nodes: new Map([[node, first], [node2, second], [node3, third], ['*', fourth]]) })
    // A gap (the index holds them only from a later block on, as after THORNode's resync): read whole again, complete only from there on;
    // the marks read before stay.
    const later = store.load(subwallet)!.height + 50
    state.height += 200
    queries.length = 0
    const gap = await fundingSourceReader({ chain: markSearches(fakeChain(state), queries), proxyContract: proxy, checkpoints: store, bondIndexFrom: later }).sources(subwallet)
    assert(queries.length === 4 && queries.every(query => !query.includes('tx.height>')), 'the whole index')
    assert.deepEqual(gap.flow.bondMarks, { from: later, nodes: new Map([[node, first], [node2, second], [node3, third], ['*', fourth]]) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('owner\'s decision of 2026-12-06: more rebonds than the history cap mark every node from the first block searched; more nodes than a checkpoint keeps fold only the latest into every node, never a guess', async () => {
  const dir = scratch()
  try {
    for (const [name, count, distinct] of [['too many', 101, false], ['too many nodes', 65, true]] as const) {
      const { state, extend } = randomHistory(6)
      extend(6)
      state.height += 200
      const base = state.height - 150
      for (let index = 0; index < count; index++) state.txs.push(rebondOf(base + index, distinct ? thor(100 + index) : thor(31), alice, subwallet))
      const store = createLedgerStore({ dir: join(dir, name.replace(/ /g, '-')), chainId: 'thorchain-1', proxy })
      const report = await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1, maxTransactions: 100 }).sources(subwallet)
      // Beyond the cap: from the first block searched (1). Beyond 64 nodes (review L1): the 63 earliest marks stay as they are, and every
      // node is marked from the earliest of the rest (base + 63), never from the first mark (that was retroactive for every other node).
      const expected = distinct
        ? new Map<string, number>([...Array.from({ length: 63 }, (_, index) => [thor(100 + index), base + index] as [string, number]), ['*', base + 63]])
        : new Map([['*', 1]])
      assert.deepEqual(report.flow.bondMarks, { from: 1, nodes: expected }, name)
      assert.deepEqual(store.load(subwallet)!.bondMarks, report.flow.bondMarks, name)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('review L3: a rebond or operator rotation THORNode runs in EndBlock (a block\'s own events, block_search) marks its node too; a block the index names below the chain\'s first block marks every node from there', async () => {
  const dir = scratch()
  try {
    const { state, extend } = randomHistory(7)
    extend(6)
    state.height = Math.max(state.height, 300) + 100
    const [node, node2] = [thor(41), thor(42)]
    const [rebonded, rotated, other] = [state.height - 60, state.height - 40, state.height - 30]
    const endBlock = (pairs: Array<[string, string]>) => [...pairs, ['mode', 'EndBlock']] as Array<[string, string]>
    state.blocks[rebonded] = [...(state.blocks[rebonded] ?? []),
      { type: 'rebond', attributes: attrs(endBlock([['amount', '500'], ['node_address', node], ['old_bond_address', alice], ['new_bond_address', subwallet]])) }]
    state.blocks[rotated] = [...(state.blocks[rotated] ?? []),
      { type: 'operator_rotate', attributes: attrs(endBlock([['signer', subwallet], ['node_address', node2], ['operator_address', bob]])) }]
    // Another account's rebond in a block: not this account's mark.
    state.blocks[other] = [...(state.blocks[other] ?? []),
      { type: 'rebond', attributes: attrs(endBlock([['amount', '500'], ['node_address', thor(43)], ['old_bond_address', alice], ['new_bond_address', bob]])) }]
    const blockQueries: string[] = []
    const chain = fakeChain(state)
    const searched: FundingChain = { ...chain, blockSearch: async (query, page, perPage) => {
      if (/^(rebond|operator_rotate)\./.test(query) && !blockQueries.includes(query)) blockQueries.push(query)
      return chain.blockSearch(query, page, perPage)
    } }
    const report = await fundingSourceReader({ chain: searched, proxyContract: proxy, bondIndexFrom: 1 }).sources(subwallet)
    assert.deepEqual(report.flow.bondMarks, { from: 1, nodes: new Map([[node, rebonded], [node2, rotated]]) })
    assert.deepEqual(blockQueries.map(query => query.split('=')[0]).sort(), ['operator_rotate.operator_address', 'operator_rotate.signer', 'rebond.new_bond_address', 'rebond.old_bond_address'])
    assert(blockQueries.every(query => query.endsWith(` AND block.height<=${report.height}`)), 'the whole index, to the reading height')
    // The block of the rebond below the chain's first block (its events gone; the index still names it): every node from that block on,
    // and the block is never asked for.
    assert.equal(state.blocks[rebonded]!.length, 1, 'a block of the rebond alone')
    const below: FundingChain = { ...searched, earliestHeight: async () => rebonded + 1,
      blockEvents: async height => { if (height === rebonded) throw new Error('height is not available'); return chain.blockEvents(height) } }
    const reading = await fundingSourceReader({ chain: below, proxyContract: proxy, bondIndexFrom: 1 }).sources(subwallet)
    assert.deepEqual(reading.flow.bondMarks, { from: rebonded + 1, nodes: new Map([['*', rebonded], [node2, rotated]]) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('review L2 and L4: a raised bondIndexFrom raises a continued checkpoint\'s `from`; a chain that cannot say where its history starts is not read for marks (unavailable)', async () => {
  const dir = scratch()
  try {
    const { state, extend } = randomHistory(8)
    extend(8)
    state.height = Math.max(state.height, 400)
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    const read = await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1 }).sources(subwallet)
    assert.deepEqual(read.flow.bondMarks, { from: 1, nodes: new Map() })
    // The operator raises the setting to a block the checkpoint already covers (the index holds the keys only from there on): the checkpoint
    // is continued, and its marks are complete only from the raised block (before the fix it stayed at 1).
    const raised = store.load(subwallet)!.height - 10
    state.height += 50
    const continued = await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store, bondIndexFrom: raised }).sources(subwallet)
    assert.deepEqual(continued.flow.bondMarks, { from: raised, nodes: new Map() })
    // Lowered again: never below what the checkpoint holds.
    state.height += 50
    const lowered = await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1 }).sources(subwallet)
    assert.equal(lowered.flow.bondMarks!.from, raised)
    // L4: without `earliestHeight` the reading with marks is unavailable (it was read as a chain holding every block from 0); without the
    // setting nothing asks for it.
    const { earliestHeight: _unused, ...unknown } = fakeChain(state)
    await assert.rejects(fundingSourceReader({ chain: unknown, proxyContract: proxy, bondIndexFrom: 1 }).sources(subwallet),
      (error: unknown) => error instanceof FundingSourcesUnavailableError && /where its history starts/.test(error.message))
    assert.equal((await fundingSourceReader({ chain: unknown, proxyContract: proxy }).sources(subwallet)).flow.bondMarks, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('re-review R4: a checkpoint\'s marks are continued only where the index holds its whole trail; a chain whose first block lies inside the trail is read again from there', async () => {
  const dir = scratch()
  try {
    const { state, extend } = randomHistory(8)
    extend(8)
    state.height = Math.max(state.height, 400)
    const store = createLedgerStore({ dir: join(dir, 'index'), chainId: 'thorchain-1', proxy })
    const startingAt = (first: number): FundingChain => ({ ...fakeChain(state), earliestHeight: async () => first })
    const read = await fundingSourceReader({ chain: fakeChain(state), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1 }).sources(subwallet)
    assert.deepEqual(read.flow.bondMarks, { from: 1, nodes: new Map() })
    // The chain's first block moves into the checkpoint's trail: the continuation would read the trail from below that block, which the index
    // no longer holds. Read again from that block, complete only from there (before the fix: continued, still `from: 1`).
    const inside = store.load(subwallet)!.height - 10
    state.height += 50
    const again = await fundingSourceReader({ chain: startingAt(inside), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1 }).sources(subwallet)
    assert.deepEqual(again.flow.bondMarks, { from: inside, nodes: new Map() })
    // At the trail's first block the whole trail is held: continued as before (`from` stays; read again it would be that block).
    const trailFirst = store.load(subwallet)!.height - INDEX_TRAIL_BLOCKS + 1
    assert(trailFirst < inside, 'the trail starts below the earlier first block')
    state.height += 50
    const continued = await fundingSourceReader({ chain: startingAt(trailFirst), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1 }).sources(subwallet)
    assert.deepEqual(continued.flow.bondMarks, { from: inside, nodes: new Map() })
    // One block later the trail's first block is gone: read again.
    const gone = store.load(subwallet)!.height - INDEX_TRAIL_BLOCKS + 2
    state.height += 50
    const regone = await fundingSourceReader({ chain: startingAt(gone), proxyContract: proxy, checkpoints: store, bondIndexFrom: 1 }).sources(subwallet)
    assert.deepEqual(regone.flow.bondMarks, { from: gone, nodes: new Map() })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
