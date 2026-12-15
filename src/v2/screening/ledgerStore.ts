import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'

import { noRelayMetrics, V2RelayMetrics } from '../metrics'
import {
  BondMarks, ChainSender, CheckpointStore, isBondMarkNode, isThorchainPosition, Ledger, LedgerTx, LEDGER_FORMAT, MAX_BOND_MARK_NODES, Scope, ThorCoin,
} from './fundingSources'

/**
 * The persistent own-funds index of a Strict node (owner's decision of 2026-10-20: operators run small disks, THORNode keeps a
 * window of blocks, and own-money returns stay instant). It is the reader's checkpoint store (fundingSources.ts
 * `CheckpointStore`): per Spending account, the verified checkpoint of its history as the reader keeps it in memory, which is
 * exactly what the own-funds attestation reads (every credit with the scope that attributes it, the Reserve's funding, every
 * debit, withheld and unexplained value, the balances at the checkpoint's height). The attestation then reads the chain only
 * above the checkpoint, so the history below it may be pruned. Nothing is summarised further: a credit's source is screened at
 * each reading with the verdicts of that moment, so credits are kept one by one, as in memory (bounded by the reader's own
 * compaction, MAX_LEDGER_SIZE).
 *
 * Layout: `<dir>/manifest.json` names the format (fundingSources.ts LEDGER_FORMAT), the chain and the proxy; a store made for
 * another is moved aside (`<dir>.retired-<when>`) and started over, and a line says so. `<dir>/ledgers/<address>.json` holds one
 * account: a header line (`format`, `address`, `height`, `bytes`, `sha256` of the body) and the body line (the checkpoint in JSON,
 * amounts as strings). Written to a temporary file, synced, renamed over the old one: a crash leaves the old checkpoint or the
 * new one, never a torn file, and a file whose body does not match its header is dropped (the account is read again from the
 * chain, where the chain still holds it). Rebuild: remove the directory while the node is stopped (the box's `install.sh index
 * --rebuild`): the node reads every account again whose creation its THORNode still holds.
 *
 * The store never throws into the reader: a file that cannot be read is no checkpoint, one that cannot be written is counted
 * (`own_funds_index.write_failed`) and said once an hour, and the checkpoint serves from memory meanwhile.
 *
 * REVIEW4-node M3 (CR-6 `hops-cli reindex-account` beside the running node): two processes may open the store at once. Each write goes to
 * a temporary file of its own (`<address>.json.<pid>-<random>.tmp`), and a store removes only temporary files older than STALE_TMP_MS
 * (a crash's; no write takes that long), never another process's write in flight. A checkpoint file the node cannot read (its owner or
 * permissions: one written by another account) is left as it is, counted (`own_funds_index.read_failed`) and said once an hour, never
 * dropped as corrupt; only a file it reads and finds malformed is.
 */
export type LedgerStore = CheckpointStore & {
  /** Where it lives. */
  dir: string
  /** Every account in the store with the height its checkpoint is verified to (the header line only, never the body). */
  list(): Array<{ address: string; height: number }>
  /** Counts for `GET /node`. */
  stats(): { accounts: number; oldestHeight?: number; newestHeight?: number }
  /** Whether a store found here was for another format, chain or proxy and was moved aside at open. */
  retired?: string
}

const ADDRESS = /^[a-z0-9]{8,90}$/
const AMOUNT = /^-?\d{1,78}$/
const MAX_FILE_BYTES = 256 * 1_048_576
const MAX_HEADER_BYTES = 512
const WARN_EVERY_MS = 3_600_000
/** REVIEW4-node M3: a temporary file this old is a crash's, never a write in flight. */
export const STALE_TMP_MS = 3_600_000
const unreadable = (error: unknown) => (error as NodeJS.ErrnoException)?.code !== 'ENOENT'

type Manifest = { store: 1; format: number; chain_id: string; proxy: string }

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === 'string'
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const strings = (value: unknown): string[] => {
  if (!Array.isArray(value) || !value.every(isString)) throw new Error('strings')
  return value
}
const amount = (value: unknown): bigint => {
  if (!isString(value) || !AMOUNT.test(value)) throw new Error('amount')
  return BigInt(value)
}
const amountMap = (value: unknown): Map<string, bigint> => {
  if (!Array.isArray(value)) throw new Error('map')
  const map = new Map<string, bigint>()
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isString(pair[0]) || map.has(pair[0])) throw new Error('map entry')
    map.set(pair[0], amount(pair[1]))
  }
  return map
}

// --- the codec ------------------------------------------------------------------------------------------------------------------

const encodeAmountMap = (map: ReadonlyMap<string, bigint>) => [...map].map(([denom, value]) => [denom, value.toString()])
const encodeScope = (scope: Scope) => ({
  signers: [...scope.signers], executed: [...scope.executed], actions: [...scope.actions], wasm: [...scope.wasm],
  providers: [...scope.providers], claims: [...scope.claims], ...(scope.mints ? { mints: [...scope.mints] } : {}),
})
const decodeScope = (value: unknown): Scope => {
  if (!isRecord(value)) throw new Error('scope')
  return {
    signers: new Set(strings(value.signers)), executed: new Set(strings(value.executed)), actions: new Set(strings(value.actions)),
    wasm: new Set(strings(value.wasm)), providers: new Set(strings(value.providers)), claims: new Set(strings(value.claims)),
    // K-N6: a ledger written before the field has no mints (no receipt is bound for those transactions).
    ...(value.mints !== undefined ? { mints: new Set(strings(value.mints)) } : {}),
  }
}
/**
 * REVIEW-node M3: a THORChain position on a transfer or a payout's sender (optional; LEDGER_FORMAT stays 1). A ledger written before the
 * field has none: its LP adds, RUNEPool deposits and TCY stakes stay THORChain inputs of their own transaction, and their payouts count
 * only what their own request paid in, as before (never own by mistake). A fresh reading of the history has them.
 */
const positionOf = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  if (!isString(value) || !isThorchainPosition(value)) throw new Error('position')
  return value
}
const encodeSender = (sender: ChainSender) => sender === null ? null : {
  address: sender.address, chain: sender.chain, ...(sender.inTx !== undefined ? { in_tx: sender.inTx } : {}),
  ...(sender.input ? { input: sender.input.map(coin => ({ denoms: coin.denoms, amount: coin.amount.toString() })) } : {}),
  ...(sender.position !== undefined ? { position: sender.position } : {}),
  ...(sender.reward ? { reward: true } : {}),
}
const decodeSender = (value: unknown): ChainSender => {
  if (value === null) return null
  if (!isRecord(value) || !isString(value.address) || !isString(value.chain)) throw new Error('sender')
  let input: ThorCoin[] | undefined
  if (value.input !== undefined) {
    if (!Array.isArray(value.input)) throw new Error('input')
    input = value.input.map(coin => {
      if (!isRecord(coin)) throw new Error('input coin')
      return { denoms: strings(coin.denoms), amount: amount(coin.amount) }
    })
  }
  const inTx = value.in_tx
  if (inTx !== undefined && !isString(inTx)) throw new Error('in_tx')
  const position = positionOf(value.position)
  // BL-N02: a TCY reward (optional, LEDGER_FORMAT stays 1). A ledger written before it holds the reward with no record (null): foreign, as before.
  if (value.reward !== undefined && (value.reward !== true || position !== 'tcy')) throw new Error('reward')
  return { address: value.address, chain: value.chain, ...(isString(inTx) ? { inTx } : {}), ...(input ? { input } : {}), ...(position ? { position } : {}),
    ...(value.reward === true ? { reward: true as const } : {}) }
}
const encodeTx = (tx: LedgerTx) => ({
  hash: tx.hash, height: tx.height, index: tx.index,
  transfers: tx.transfers.map(transfer => ({
    recipient: transfer.recipient, sender: transfer.sender, scope: transfer.scope, event: transfer.event,
    coins: transfer.coins.map(coin => [coin.denom, coin.amount.toString()]),
    ...(transfer.payout ? { payout: transfer.payout.map(encodeSender) } : {}),
    ...(transfer.position !== undefined ? { position: transfer.position } : {}),
    ...(transfer.newNode !== undefined ? { new_node: transfer.newNode } : {}),
  })),
  scopes: [...tx.scopes].map(([key, scope]) => [key, encodeScope(scope)]),
  indexed: tx.indexed, ...(tx.merged ? { merged: encodeScope(tx.merged) } : {}), size: tx.size, ...(tx.withheld ? { withheld: true } : {}),
})
const decodeTx = (value: unknown): LedgerTx => {
  if (!isRecord(value) || !isString(value.hash) || !isCount(value.height) || !isCount(value.index) || !Array.isArray(value.transfers) ||
      !Array.isArray(value.scopes) || typeof value.indexed !== 'boolean' || !isCount(value.size)) throw new Error('tx')
  // Re-review R1: a withheld transaction's debit may mark every bond position (`new_node` `*`).
  const withheldTx = value.withheld === true
  const transfers: LedgerTx['transfers'] = value.transfers.map(item => {
    if (!isRecord(item) || !isString(item.recipient) || !isString(item.sender) || !isString(item.scope) || !isCount(item.event) ||
        !Array.isArray(item.coins)) throw new Error('transfer')
    const coins = item.coins.map(coin => {
      if (!Array.isArray(coin) || coin.length !== 2 || !isString(coin[0])) throw new Error('coin')
      return { denom: coin[0], amount: amount(coin[1]) }
    })
    let payout: ChainSender[] | undefined
    if (item.payout !== undefined) {
      if (!Array.isArray(item.payout)) throw new Error('payout')
      payout = item.payout.map(decodeSender)
    }
    const position = positionOf(item.position)
    // Review H1 (optional, LEDGER_FORMAT stays 1): the node a BOND made the account the operator of; a node address, on a debit with no
    // position. Re-review R1: `*` (every node) only on a withheld transaction's debit, which cannot tell its bonds apart.
    const newNode = item.new_node
    if (newNode !== undefined && (!isString(newNode) || !isBondMarkNode(newNode) || position !== undefined || (newNode === '*' && !withheldTx))) {
      throw new Error('new_node')
    }
    return { recipient: item.recipient, sender: item.sender, scope: item.scope, event: item.event, coins, ...(payout ? { payout } : {}), ...(position ? { position } : {}),
      ...(isString(newNode) ? { newNode } : {}) }
  })
  const scopes = new Map<string, Scope>()
  for (const pair of value.scopes) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isString(pair[0]) || scopes.has(pair[0])) throw new Error('scopes')
    scopes.set(pair[0], decodeScope(pair[1]))
  }
  if (value.withheld !== undefined && value.withheld !== true) throw new Error('withheld')
  return {
    hash: value.hash, height: value.height, index: value.index, transfers, scopes, indexed: value.indexed,
    ...(value.merged !== undefined ? { merged: decodeScope(value.merged) } : {}), size: value.size, ...(value.withheld ? { withheld: true } : {}),
  }
}

/** A verified checkpoint as JSON (one line; amounts as strings, maps and sets as arrays). Never a reading in progress. */
export const encodeLedger = (ledger: Ledger): string => {
  if (ledger.progress) throw new Error('A checkpoint with a reading in progress is not stored')
  return JSON.stringify({
    address: ledger.address, height: ledger.height, balances: encodeAmountMap(ledger.balances), txs: ledger.txs.map(encodeTx),
    unexplained: encodeAmountMap(ledger.unexplained), withheld: encodeAmountMap(ledger.withheld), midgard_full: ledger.midgardFull,
    pending: encodeAmountMap(ledger.pending), ...(ledger.pendingFrom !== undefined ? { pending_from: ledger.pendingFrom } : {}), size: ledger.size,
    ...(ledger.revision !== undefined && ledger.revision > 1 ? { revision: ledger.revision } : {}),
    ...(ledger.bondMarks ? { bond_marks: { from: ledger.bondMarks.from, nodes: [...ledger.bondMarks.nodes] } } : {}),
  })
}
/**
 * Owner's decision of 2026-12-06: the rebonds and operator rotations that named the account (optional, LEDGER_FORMAT stays 1). A checkpoint
 * written without them has none read: no bond payout is own until a reading reads them.
 */
const decodeBondMarks = (value: unknown): BondMarks | undefined => {
  if (value === undefined) return undefined
  if (!isRecord(value) || !isCount(value.from) || value.from < 1 || !Array.isArray(value.nodes) || value.nodes.length > MAX_BOND_MARK_NODES) {
    throw new Error('bond marks')
  }
  const nodes = new Map<string, number>()
  for (const pair of value.nodes) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isString(pair[0]) || !isBondMarkNode(pair[0]) || nodes.has(pair[0]) || !isCount(pair[1]) ||
        pair[1] < 1) throw new Error('bond mark')
    nodes.set(pair[0], pair[1])
  }
  return { from: value.from, nodes }
}

/** The checkpoint of `encodeLedger`; throws on anything that is not exactly its shape. */
export const decodeLedger = (text: string): Ledger => {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value) || !isString(value.address) || !isCount(value.height) || !Array.isArray(value.txs) || typeof value.midgard_full !== 'boolean' ||
      !isCount(value.size) || (value.pending_from !== undefined && !isCount(value.pending_from)) ||
      // BL-N04: the replay's revision (optional, LEDGER_FORMAT stays 1); absent: 1, written before the field.
      (value.revision !== undefined && (!isCount(value.revision) || value.revision < 2))) throw new Error('ledger')
  const pendingFrom = value.pending_from as number | undefined
  const bondMarks = decodeBondMarks(value.bond_marks)
  const txs = value.txs.map(decodeTx)
  for (let index = 1; index < txs.length; index++) {
    const before = txs[index - 1]
    const tx = txs[index]
    if (before.height > tx.height || (before.height === tx.height && before.index > tx.index)) throw new Error('ledger order')
  }
  return {
    address: value.address, height: value.height, balances: amountMap(value.balances), txs, unexplained: amountMap(value.unexplained),
    withheld: amountMap(value.withheld), midgardFull: value.midgard_full, pending: amountMap(value.pending),
    ...(pendingFrom !== undefined ? { pendingFrom } : {}), size: value.size, ...(value.revision !== undefined ? { revision: value.revision as number } : {}),
    ...(bondMarks ? { bondMarks } : {}),
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** The header line of a stored account: what `list()` reads without the body. */
type Header = { format: number; address: string; height: number; bytes: number; sha256: string }
const parseHeader = (line: string): Header | undefined => {
  let value: unknown
  try { value = JSON.parse(line) } catch (_error) { return undefined }
  if (!isRecord(value) || !isCount(value.format) || !isString(value.address) || !ADDRESS.test(value.address) || !isCount(value.height) ||
      !isCount(value.bytes) || !isString(value.sha256) || !/^[0-9a-f]{64}$/.test(value.sha256)) return undefined
  return { format: value.format, address: value.address, height: value.height, bytes: value.bytes, sha256: value.sha256 }
}

export const createLedgerStore = (config: {
  dir: string
  chainId: string
  proxy: string
  /** The format the reader writes (LEDGER_FORMAT; tests pass another to see a store start over). */
  format?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
  clock?: () => number
}): LedgerStore => {
  const metrics = config.metrics ?? noRelayMetrics
  const clock = config.clock ?? Date.now
  const format = config.format ?? LEDGER_FORMAT
  const dir = config.dir
  const ledgers = join(dir, 'ledgers')
  const manifestFile = join(dir, 'manifest.json')
  const wanted: Manifest = { store: 1, format, chain_id: config.chainId, proxy: config.proxy }
  let lastWarning = -Infinity
  const warn = (line: string) => {
    if (!config.log || clock() - lastWarning < WARN_EVERY_MS) return
    lastWarning = clock()
    config.log(line)
  }
  const fileOf = (address: string) => join(ledgers, `${address}.json`)
  /** REVIEW4-node M3: a temporary file of this process's own for one write. */
  const tmpOf = (file: string) => `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`
  /** REVIEW4-node M3: the temporary files a crash left (older than STALE_TMP_MS), never another process's write in flight. */
  const sweepTmp = (names: readonly string[]) => {
    for (const name of names) {
      if (!name.endsWith('.tmp')) continue
      try {
        if (clock() - statSync(join(ledgers, name)).mtimeMs > STALE_TMP_MS) rmSync(join(ledgers, name), { force: true })
      } catch (_error) { /* gone meanwhile, or not ours to remove */ }
    }
  }

  // Open: the manifest must be this store's; another one (an older format, another chain or proxy) is moved aside whole.
  let retired: string | undefined
  if (existsSync(dir)) {
    let found: Manifest | undefined
    try {
      const value: unknown = JSON.parse(readFileSync(manifestFile, 'utf8'))
      if (isRecord(value) && value.store === 1 && isCount(value.format) && isString(value.chain_id) && isString(value.proxy)) {
        found = { store: 1, format: value.format, chain_id: value.chain_id, proxy: value.proxy }
      }
    } catch (_error) {
      found = undefined
    }
    const same = found && found.format === wanted.format && found.chain_id === wanted.chain_id && found.proxy === wanted.proxy
    if (!same) {
      retired = `${dir}.retired-${new Date(clock()).toISOString().replace(/[:.]/g, '-')}`
      renameSync(dir, retired)
      config.log?.(`own-funds index: the store at ${dir} was ${found ? `format ${found.format} for another chain, proxy or format` : 'not readable'}; moved to ${retired} and started over`)
      metrics.count('own_funds_index.retired')
    }
  }
  mkdirSync(ledgers, { recursive: true, mode: 0o700 })
  if (!existsSync(manifestFile)) {
    const tmp = `${manifestFile}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`
    const descriptor = openSync(tmp, 'w', 0o600)
    try {
      writeSync(descriptor, JSON.stringify(wanted))
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    renameSync(tmp, manifestFile)
  }
  // A write a crash interrupted: never read as a checkpoint (and, REVIEW4-node M3, never another process's write in flight).
  sweepTmp(readdirSync(ledgers))

  /**
   * The header of one account's file (its first line, at most MAX_HEADER_BYTES); undefined when it is malformed; 'unreadable' when the
   * file cannot be read (REVIEW4-node M3: its owner or permissions), 'gone' when it was removed meanwhile.
   */
  const headerOf = (file: string): Header | undefined | 'unreadable' | 'gone' => {
    let descriptor: number | undefined
    try {
      descriptor = openSync(file, 'r')
      const buffer = Buffer.alloc(MAX_HEADER_BYTES)
      const read = readSync(descriptor, buffer, 0, MAX_HEADER_BYTES, 0)
      const text = buffer.subarray(0, read).toString('utf8')
      const end = text.indexOf('\n')
      return end < 0 ? undefined : parseHeader(text.slice(0, end))
    } catch (error) {
      return unreadable(error) ? 'unreadable' : 'gone'
    } finally {
      if (descriptor !== undefined) closeSync(descriptor)
    }
  }
  /** REVIEW4-node M3: a checkpoint this process cannot read is left as it is (another account wrote it), counted and said. */
  const cannotRead = () => {
    metrics.count('own_funds_index.read_failed')
    warn(`own-funds index: a checkpoint in ${ledgers} cannot be read (its owner or permissions; run hops-cli as the node's own user, the box's install.sh reindex-account does); it is left as it is`)
  }
  const drop = (address: string, why: string) => {
    rmSync(fileOf(address), { force: true })
    metrics.count(`own_funds_index.${why}`)
  }

  const list = (): Array<{ address: string; height: number }> => {
    let names: string[]
    try { names = readdirSync(ledgers) } catch (_error) { return [] }
    const found: Array<{ address: string; height: number }> = []
    sweepTmp(names)
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const address = name.slice(0, -'.json'.length)
      if (!ADDRESS.test(address)) continue
      const header = headerOf(join(ledgers, name))
      if (header === 'gone') continue
      if (header === 'unreadable') {
        cannotRead()
        continue
      }
      if (!header || header.address !== address || header.format !== format) {
        drop(address, 'corrupt')
        continue
      }
      found.push({ address, height: header.height })
    }
    return found.sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0))
  }

  return {
    dir,
    ...(retired ? { retired } : {}),
    load(address) {
      if (!ADDRESS.test(address)) return undefined
      const file = fileOf(address)
      let text: string
      try {
        if (!existsSync(file)) return undefined
        if (statSync(file).size > MAX_FILE_BYTES) {
          drop(address, 'corrupt')
          return undefined
        }
        text = readFileSync(file, 'utf8')
      } catch (error) {
        if (unreadable(error)) cannotRead()
        return undefined
      }
      const end = text.indexOf('\n')
      const header = end < 0 ? undefined : parseHeader(text.slice(0, end))
      const body = end < 0 ? '' : text.slice(end + 1, text.endsWith('\n') ? -1 : undefined)
      if (!header || header.address !== address || header.format !== format || Buffer.byteLength(body, 'utf8') !== header.bytes || sha256(body) !== header.sha256) {
        drop(address, 'corrupt')
        return undefined
      }
      try {
        const ledger = decodeLedger(body)
        if (ledger.address !== address || ledger.height !== header.height) throw new Error('header')
        metrics.count('own_funds_index.loaded')
        return ledger
      } catch (_error) {
        drop(address, 'corrupt')
        return undefined
      }
    },
    save(ledger) {
      if (!ADDRESS.test(ledger.address) || ledger.progress) return
      const file = fileOf(ledger.address)
      let tmp: string | undefined
      try {
        const body = encodeLedger(ledger)
        const header: Header = { format, address: ledger.address, height: ledger.height, bytes: Buffer.byteLength(body, 'utf8'), sha256: sha256(body) }
        tmp = tmpOf(file)
        const descriptor = openSync(tmp, 'w', 0o600)
        try {
          writeSync(descriptor, `${JSON.stringify(header)}\n${body}\n`)
          fsyncSync(descriptor)
        } finally {
          closeSync(descriptor)
        }
        renameSync(tmp, file)
        // The directory entry too, where the file system allows it (best effort: a missed one leaves the old file, never a torn one).
        try {
          const directory = openSync(ledgers, 'r')
          try { fsyncSync(directory) } finally { closeSync(directory) }
        } catch (_error) { /* not every platform syncs a directory */ }
        metrics.count('own_funds_index.saved')
      } catch (_error) {
        try { if (tmp) rmSync(tmp, { force: true }) } catch (_cleanup) { /* the directory itself is gone or unwritable */ }
        metrics.count('own_funds_index.write_failed')
        warn('own-funds index: a checkpoint could not be written (the disk, or the directory\'s permissions); it serves from memory meanwhile')
      }
    },
    forget(address) {
      if (!ADDRESS.test(address)) return
      try {
        rmSync(fileOf(address), { force: true })
        metrics.count('own_funds_index.forgotten')
      } catch (_error) {
        metrics.count('own_funds_index.write_failed')
      }
    },
    list,
    stats() {
      const all = list()
      let oldest: number | undefined
      let newest: number | undefined
      for (const item of all) {
        oldest = oldest === undefined || item.height < oldest ? item.height : oldest
        newest = newest === undefined || item.height > newest ? item.height : newest
      }
      return { accounts: all.length, ...(oldest !== undefined ? { oldestHeight: oldest } : {}), ...(newest !== undefined ? { newestHeight: newest } : {}) }
    },
  }
}

/** Where the node keeps its own-funds index: under its state directory. */
export const ledgerStoreDir = (stateDir: string): string => join(stateDir, 'own-funds-index')
