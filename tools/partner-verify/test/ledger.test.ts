import assert = require('node:assert/strict')
import test = require('node:test')
import { appendFileSync, mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ChainBlock, ChainSource, collect, periodFile, Pool, seedFromFile, seedPeriodAt } from '../src/collect'
import { toBase64, toHex } from '../src/format'
import { indexLedger, ledgerSha256, operatorTotals, parseLedger, PRICE_SCALE, SnapshotNode, twapOf, valueInRune } from '../src/ledger'
import { encodeExecuteContract, encodeTx, MSG_EXECUTE_CONTRACT } from '../src/protobuf'
import { actionRefOf, addr, DEPLOYMENT, h, operator, PROXY, registryFor, signatureOf } from './fixtures'

type FakeTx = { signer: string; contract?: string; msg: unknown; code?: number }

class FakeChain implements ChainSource {
  calls = { nodes: 0 }
  constructor(readonly latest: number, readonly txs: Map<number, FakeTx[]>, readonly nodesAt: (height: number) => SnapshotNode[],
    readonly poolsAt: (height: number) => Pool[] = () => []) {}
  async latestHeight() { return this.latest }
  async block(height: number): Promise<ChainBlock> {
    const txs = this.txs.get(height) ?? []
    return {
      height, hash: toHex(h(`block-${height}`)).toUpperCase(),
      txs: txs.map(tx => encodeTx([{ typeUrl: MSG_EXECUTE_CONTRACT, value: encodeExecuteContract({ sender: tx.signer, contract: tx.contract ?? PROXY, msg: Buffer.from(JSON.stringify(tx.msg)), funds: [] }) }])),
      codes: txs.map(tx => tx.code ?? 0),
    }
  }
  async nodes(height: number) { this.calls.nodes++; return this.nodesAt(height) }
  async feeShareBps() { return 1_000 }
  async pools(height: number) { return this.poolsAt(height) }
}

const callMsg = (label: string, fee = true, variant = 'account_call') => ({
  [variant]: {
    account: addr(`acct-${label}`, 32), nonce: 1, key: 'full', calls: [], expiry_height: 9_999, signature: toBase64(signatureOf(label)),
    ...(fee ? { fee_authorization: { policy_version: 3, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '30000000' }] } } : {}),
  },
})

const op0 = operator(0)
const op1 = operator(1)
const node = (op: typeof op0): SnapshotNode => ({ operator: op.operator, attest_vk: toHex(op.attestVk), relayers: [op.relayer] })

const world = () => {
  const txs = new Map<number, FakeTx[]>([
    [10, [{ signer: op0.relayer, msg: callMsg('a') }, { signer: op0.relayer, msg: callMsg('b'), code: 5 }]],
    [20, [{ signer: op0.operator, msg: callMsg('c', false) }, { signer: op0.relayer, msg: { withdraw: {} } }, { signer: op0.relayer, msg: callMsg('d'), contract: addr('other', 32) }]],
    [30, [{ signer: op0.relayer, msg: 'not an object' }, { signer: op0.relayer, msg: callMsg('e', true, 'agent_execute') }]],
    [650, [{ signer: op1.relayer, msg: callMsg('f') }]],
    [1_000, [{ signer: op0.relayer, msg: callMsg('g') }]],
  ])
  return new FakeChain(1_005, txs, height => (height >= 600 ? [node(op0), node(op1)] : [node(op0)]))
}

const registry = registryFor([])
const dir = () => mkdtempSync(join(tmpdir(), 'partner-ledger-'))

test('collect writes a complete, deterministic period ledger with every proxy call and nothing else', async () => {
  const out = dir()
  const next = await collect({ registry, source: world(), outDir: out, from: 0 })
  assert.equal(next, 1_006)
  const text = readFileSync(periodFile(out, 0), 'utf8')
  const ledger = indexLedger(text)
  assert.ok(ledger.complete)
  assert.deepEqual(ledger.calls.map(call => [call.height, call.code, call.variant, call.operator, call.fee === null]), [
    [10, 0, 'account_call', op0.operator, false], [10, 5, 'account_call', op0.operator, false], [20, 0, 'account_call', op0.operator, true],
    [30, 0, 'agent_execute', op0.operator, false], [650, 0, 'account_call', op1.operator, false],
  ])
  assert.equal(ledger.calls[0].action_ref, actionRefOf({ label: 'a', op: op0, height: 10 }))
  assert.equal(ledger.calls[3].action_ref, actionRefOf({ label: 'e', op: op0, height: 30, kind: 'agent_execute' }))
  assert.ok(ledger.snapshots.some(snapshot => snapshot.height === 650), 'a new signer takes a snapshot at once')
  assert.deepEqual([...ledger.operators.keys()].sort(), [op0.operator, op1.operator].sort())
  assert.deepEqual(operatorTotals(ledger).get(op0.operator), { count: 2, value: 60_000_000n }, 'landed fee-bearing only')
  const again = dir()
  await collect({ registry, source: world(), outDir: again, from: 0 })
  assert.equal(ledgerSha256(readFileSync(periodFile(again, 0), 'utf8')), ledger.sha256, 'two collectors agree')
  assert.ok(!indexLedger(readFileSync(periodFile(out, 1), 'utf8')).complete, 'the running period has no tail yet')
})

test('collect resumes after a stop and cuts a half-written block', async () => {
  const whole = dir()
  await collect({ registry, source: world(), outDir: whole, from: 0 })
  const parts = dir()
  await collect({ registry, source: world(), outDir: parts, from: 0, to: 15 })
  appendFileSync(periodFile(parts, 0), '{"half":')
  await collect({ registry, source: world(), outDir: parts, to: 400 })
  let stops = 0
  await collect({ registry, source: world(), outDir: parts, follow: true, shouldStop: () => ++stops > 2_000, sleep: async () => undefined })
  assert.equal(readFileSync(periodFile(parts, 0), 'utf8'), readFileSync(periodFile(whole, 0), 'utf8'))
})

test('a late start leaves a gap and the period never verifies', async () => {
  const out = dir()
  await collect({ registry, source: world(), outDir: out, from: 500 })
  const ledger = indexLedger(readFileSync(periodFile(out, 0), 'utf8'))
  assert.equal(ledger.complete, false)
  assert.ok(parseLedger(readFileSync(periodFile(out, 0), 'utf8')).some(record => record.t === 'gap'))
})

test('seeds: the block hash at S = E + 28,900 is recorded once per period', async () => {
  const small = registryFor([], { periods: { genesis_height: 0, blocks: 100 } })
  assert.equal(seedPeriodAt(29_000, small.periods), 0)
  assert.equal(seedPeriodAt(29_050, small.periods), undefined)
  const out = dir()
  const chain = new FakeChain(29_100, new Map(), () => [node(op0)])
  await collect({ registry: small, source: chain, outDir: out, from: 29_000, to: 29_100 })
  const seeds = readFileSync(join(out, 'seeds.jsonl'), 'utf8')
  assert.equal(seedFromFile(seeds, 0), toHex(h('block-29000')))
  assert.equal(seedFromFile(seeds, 1), toHex(h('block-29100')))
  assert.equal(seeds.trim().split('\n').length, 2)
})

test('pool prices every 600 blocks give the TWAP; unlisted coins count 0', async () => {
  const listed = registryFor([], { listed_coins: [{ denom: 'btc-btc', pool: 'BTC.BTC' }, { denom: 'rune' }] })
  const chain = new FakeChain(999, new Map(), () => [node(op0)], height => [{ asset: 'BTC.BTC', balance_rune: String(height === 0 ? 100_000 : 300_000), balance_asset: '1000' }])
  const out = dir()
  await collect({ registry: listed, source: chain, outDir: out, from: 0 })
  const ledger = indexLedger(readFileSync(periodFile(out, 0), 'utf8'))
  assert.equal(ledger.prices.length, 2)
  assert.equal(ledger.twap.get('btc-btc'), 200n * PRICE_SCALE)
  assert.equal(valueInRune([{ denom: 'btc-btc', amount: '3' }, { denom: 'rune', amount: '5' }, { denom: 'x/selfmade', amount: '1000000' }], ledger.twap), 605n)
  // One sandwiched sample moves the TWAP by its share only.
  const twap = twapOf([...ledger.prices, { t: 'price', height: 700, prices: [{ denom: 'btc-btc', rune: '100000000', asset: '1000' }] }], listed.listed_coins)
  assert.ok(twap.get('btc-btc')! < 40_000n * PRICE_SCALE)
})

test('the ledger parser refuses edits', async () => {
  const out = dir()
  await collect({ registry, source: world(), outDir: out, from: 0 })
  const text = readFileSync(periodFile(out, 0), 'utf8')
  const lines = text.trim().split('\n')
  assert.throws(() => parseLedger(`${lines[1]}\n`), 'head first')
  assert.throws(() => parseLedger(`${[lines[0], lines[3], lines[2], ...lines.slice(4)].join('\n')}\n`))
  assert.throws(() => parseLedger(`${lines.map(line => line.replace('"code":0', '"code": 0')).join('\n')}\n`), 'JCS only')
  const tampered = `${lines.map(line => line.replace(/"calls":\d+/, '"calls":99')).join('\n')}\n`
  assert.equal(indexLedger(tampered).complete, false)
  assert.ok(existsSync(join(out, 'progress.json')))
  void DEPLOYMENT
})
