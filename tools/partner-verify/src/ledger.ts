/**
 * The public period ledger (partner-spec §5 "Ledger"): JSONL, one JCS record per line, of every proxy `account_call` and `agent_execute` of
 * one period in height, transaction and message order, with snapshots of the node registry (operator → `attest_vk`, relayers, the reward
 * params' `fee_share_bps`) and hourly pool prices. node1 is pruned and resyncs every 14 days, so `collect --follow` records it live; two
 * independent collectors must produce the same `ledger_sha256`. Nothing in it is private: every field is public chain data.
 */
import { Coin, FormatError, isChainAddress, jcs, periodRange, PeriodParams, RUNE } from './format'
import { isHex32, isRecord, isU64Number, parseUint128, sha256, toHex, utf8 } from './nodePrimitives'
import type { ListedCoin } from './registry'

export const LEDGER_VERSION = 1
/** Registry snapshots at the period's first block, every 14,400 blocks (a day) and at its last block. */
export const SNAPSHOT_EVERY_BLOCKS = 14_400
/** Pool price samples every 600 blocks (about an hour) for the TWAP. */
export const PRICE_EVERY_BLOCKS = 600
export const PRICE_SCALE = 10n ** 18n

export type LedgerFee = { policy_version: number; bps: number; coins: Coin[] }

export type HeadRecord = {
  t: 'head'
  v: 1
  deployment: { chain_id: string; proxy: string; deployment_id: string }
  periods: PeriodParams
  period: number
  from_height: number
  end_height: number
  listed_coins: ListedCoin[]
}
export type SnapshotNode = { operator: string; attest_vk: string; relayers: string[] }
export type SnapshotRecord = { t: 'snapshot'; height: number; fee_share_bps: number; nodes: SnapshotNode[] }
export type PriceRecord = { t: 'price'; height: number; prices: Array<{ denom: string; rune: string; asset: string }> }
export type CallRecord = {
  t: 'call'
  height: number
  tx: number
  msg: number
  tx_hash: string
  code: number
  signer: string
  operator: string | null
  variant: 'account_call' | 'agent_execute'
  action_ref: string
  expiry_height: number
  fee: LedgerFee | null
}
/** Blocks the collector did not see (a late start or a gap): a ledger with one is incomplete and never verifies. */
export type GapRecord = { t: 'gap'; from_height: number; to_height: number }
export type TailRecord = { t: 'tail'; end_height: number; calls: number }
export type LedgerRecord = HeadRecord | SnapshotRecord | PriceRecord | CallRecord | GapRecord | TailRecord

export const recordLine = (record: LedgerRecord): string => `${jcs(record)}\n`

export const ledgerSha256 = (text: string): string => toHex(sha256(utf8(text)))

const bad = (line: number, message: string): never => {
  throw new FormatError('ledger', `ledger line ${line}: ${message}`)
}

const isCoinList = (value: unknown): value is Coin[] =>
  Array.isArray(value) && value.every(coin => isRecord(coin) && typeof coin.denom === 'string' && parseUint128(coin.amount) !== undefined)

/** Parses and checks a ledger file: one head first, records in height order, a tail last when the period is complete. */
export const parseLedger = (text: string): LedgerRecord[] => {
  if (text.length > 0 && !text.endsWith('\n')) throw new FormatError('ledger', 'a ledger ends with a newline')
  const lines = text.length === 0 ? [] : text.slice(0, -1).split('\n')
  const records: LedgerRecord[] = []
  let lastHeight = -1
  let lastCall: [number, number, number] = [-1, -1, -1]
  lines.forEach((line, index) => {
    const number = index + 1
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      return bad(number, 'not JSON')
    }
    if (jcs(value) !== line) bad(number, 'not in JCS form')
    if (!isRecord(value)) return bad(number, 'not an object')
    if ((index === 0) !== (value.t === 'head')) bad(number, 'exactly one head, first')
    if (records.some(record => record.t === 'tail')) bad(number, 'nothing after the tail')
    const height = value.t === 'head' ? (value.from_height as number) : value.t === 'gap' ? (value.from_height as number)
      : value.t === 'tail' ? (value.end_height as number) : (value.height as number)
    if (!isU64Number(height)) bad(number, 'bad height')
    if (value.t !== 'tail' && height < lastHeight) bad(number, 'records out of height order')
    switch (value.t) {
      case 'head':
        if (value.v !== LEDGER_VERSION || !isRecord(value.deployment) || !isRecord(value.periods) || !isU64Number(value.period) || !isU64Number(value.end_height)
          || !Array.isArray(value.listed_coins)) bad(number, 'bad head')
        {
          const range = periodRange(value.period as number, value.periods as PeriodParams)
          if (range.from !== value.from_height || range.end !== value.end_height) bad(number, 'head heights are not the period\'s')
        }
        break
      case 'snapshot':
        if (!Number.isInteger(value.fee_share_bps) || !Array.isArray(value.nodes) || !value.nodes.every(node => isRecord(node) && isChainAddress(node.operator)
          && isHex32(node.attest_vk) && Array.isArray(node.relayers) && node.relayers.every(relayer => isChainAddress(relayer)))) bad(number, 'bad snapshot')
        break
      case 'price':
        if (!Array.isArray(value.prices) || !value.prices.every(price => isRecord(price) && typeof price.denom === 'string' && parseUint128(price.rune) !== undefined
          && parseUint128(price.asset) !== undefined)) bad(number, 'bad price')
        break
      case 'call': {
        if (!isU64Number(value.tx) || !isU64Number(value.msg) || typeof value.tx_hash !== 'string' || !/^[0-9A-F]{64}$/.test(value.tx_hash)
          || !Number.isInteger(value.code) || !isChainAddress(value.signer) || !(value.operator === null || isChainAddress(value.operator))
          || (value.variant !== 'account_call' && value.variant !== 'agent_execute') || !isHex32(value.action_ref) || !isU64Number(value.expiry_height)) {
          bad(number, 'bad call')
        }
        const fee = value.fee
        if (fee !== null && !(isRecord(fee) && isU64Number(fee.policy_version) && Number.isInteger(fee.bps) && isCoinList(fee.coins) && fee.coins.length > 0)) bad(number, 'bad fee')
        const position: [number, number, number] = [height, value.tx as number, value.msg as number]
        const order = position[0] - lastCall[0] || position[1] - lastCall[1] || position[2] - lastCall[2]
        if (order <= 0) bad(number, 'calls out of order')
        lastCall = position
        break
      }
      case 'gap':
        if (!isU64Number(value.to_height) || (value.to_height as number) < height) bad(number, 'bad gap')
        break
      case 'tail':
        if (!isU64Number(value.calls)) bad(number, 'bad tail')
        break
      default:
        bad(number, 'unknown record type')
    }
    lastHeight = Math.max(lastHeight, height)
    records.push(value as LedgerRecord)
  })
  return records
}

export type LedgerIndex = {
  head: HeadRecord
  complete: boolean
  sha256: string
  calls: CallRecord[]
  byActionRef: Map<string, CallRecord[]>
  snapshots: SnapshotRecord[]
  prices: PriceRecord[]
  /** RUNE per base unit of each listed coin, scaled by 10^18 (rune = 10^18); a coin without samples is absent (it counts 0). */
  twap: Map<string, bigint>
  /** Operators of the period's snapshots with every `attest_vk` and relayer they had. */
  operators: Map<string, { attestVks: Set<string>; relayers: Set<string> }>
  /** The highest `fee_share_bps` of the period's snapshots (the share cap uses it). */
  feeShareBps: number
}

/** Prices every listed coin: the mean over the period's hourly samples of `balance_rune / balance_asset` (rune is 1). */
export const twapOf = (prices: readonly PriceRecord[], listed: readonly ListedCoin[]): Map<string, bigint> => {
  const twap = new Map<string, bigint>()
  for (const coin of listed) {
    if (coin.denom === RUNE) {
      twap.set(RUNE, PRICE_SCALE)
      continue
    }
    let sum = 0n
    let count = 0n
    for (const record of prices) {
      const price = record.prices.find(entry => entry.denom === coin.denom)
      if (!price || BigInt(price.asset) === 0n) continue
      sum += (BigInt(price.rune) * PRICE_SCALE) / BigInt(price.asset)
      count++
    }
    if (count > 0n) twap.set(coin.denom, sum / count)
  }
  return twap
}

/** Value in RUNE base units of a coin list: listed coins at the period's TWAP, every other coin 0 (a self-made token earns nothing). */
export const valueInRune = (coins: readonly Coin[], twap: ReadonlyMap<string, bigint>): bigint =>
  coins.reduce((sum, coin) => sum + (BigInt(coin.amount) * (twap.get(coin.denom) ?? 0n)) / PRICE_SCALE, 0n)

export const indexLedger = (text: string): LedgerIndex => {
  const records = parseLedger(text)
  const head = records[0]
  if (!head || head.t !== 'head') throw new FormatError('ledger', 'empty ledger')
  const calls = records.filter((record): record is CallRecord => record.t === 'call')
  const snapshots = records.filter((record): record is SnapshotRecord => record.t === 'snapshot')
  const prices = records.filter((record): record is PriceRecord => record.t === 'price')
  const tail = records.find((record): record is TailRecord => record.t === 'tail')
  const complete = !!tail && !records.some(record => record.t === 'gap') && tail.calls === calls.length && tail.end_height === head.end_height
  const byActionRef = new Map<string, CallRecord[]>()
  for (const call of calls) byActionRef.set(call.action_ref, [...(byActionRef.get(call.action_ref) ?? []), call])
  const operators = new Map<string, { attestVks: Set<string>; relayers: Set<string> }>()
  for (const snapshot of snapshots) {
    for (const node of snapshot.nodes) {
      const entry = operators.get(node.operator) ?? { attestVks: new Set<string>(), relayers: new Set<string>([node.operator]) }
      entry.attestVks.add(node.attest_vk)
      for (const relayer of node.relayers) entry.relayers.add(relayer)
      operators.set(node.operator, entry)
    }
  }
  return {
    head, complete, sha256: ledgerSha256(text), calls, byActionRef, snapshots, prices, twap: twapOf(prices, head.listed_coins), operators,
    feeShareBps: snapshots.reduce((max, snapshot) => Math.max(max, snapshot.fee_share_bps), 0),
  }
}

/** The landed, fee-bearing calls of an operator: code 0 with a protocol fee. */
export const landedFeeBearing = (ledger: LedgerIndex): CallRecord[] => ledger.calls.filter(call => call.code === 0 && call.fee !== null && call.operator !== null)

/** Per operator: landed fee-bearing count `N_n` and fee value `L_n` in RUNE at the period TWAP (listed coins only). */
export const operatorTotals = (ledger: LedgerIndex): Map<string, { count: number; value: bigint }> => {
  const totals = new Map<string, { count: number; value: bigint }>()
  for (const call of landedFeeBearing(ledger)) {
    const entry = totals.get(call.operator!) ?? { count: 0, value: 0n }
    entry.count++
    entry.value += valueInRune(call.fee!.coins, ledger.twap)
    totals.set(call.operator!, entry)
  }
  return totals
}

/** Which operator a transaction signer submitted for at `height`: the last snapshot at or before it that lists the signer, else the first after. */
export const operatorFor = (snapshots: readonly SnapshotRecord[], signer: string, height: number): string | null => {
  const lists = (snapshot: SnapshotRecord) => snapshot.nodes.find(node => node.operator === signer || node.relayers.includes(signer))?.operator
  for (let index = snapshots.length - 1; index >= 0; index--) {
    if (snapshots[index].height > height) continue
    const operator = lists(snapshots[index])
    if (operator) return operator
  }
  for (const snapshot of snapshots) {
    if (snapshot.height <= height) continue
    const operator = lists(snapshot)
    if (operator) return operator
  }
  return null
}
