import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import { FlowEvent, FundingChain, FundingMidgard, fundingSourceReader, PriceReference, TxEvent } from './fundingSources'
import { accountFundingSync } from './holdBack'
import { decideOwnFunds, ownAmountsOf, OwnFundsReading, readOwnFunds } from './ownFunds'

/**
 * OWNFUNDS-MADE-UNITS ROUND 3 B (ownFunds.ts:1424, docs/ownfunds-made-units.md 1.10), end to end: a plan of several calls in one
 * `call_subwallet` message (the proxy's execute_plan runs every call of the plan in one message and sends the protocol and relayer fees
 * from the sub-wallet after them) as chain transactions, read by the real reader (which sets `paidIn`, `ownCall`, `claim` per message
 * scope) and then by the own-funds reading. A credit of a contract the message paid nothing reads as when that call ran alone.
 */

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const proxy = thor(1, 32)
const subwallet = thor(9, 32)
const relayer = thor(2)
const collector = thor(7)
const fin = thor(5, 32)
const finB = thor(48, 32)
const app = thor(46, 32)
const EXECUTE = '/cosmwasm.wasm.v1.MsgExecuteContract'

type FakeTx = { height: number; events: TxEvent[] }
const attrs = (pairs: Array<[string, string]>, index?: number) =>
  [...pairs, ...(index === undefined ? [] : [['msg_index', String(index)] as [string, string]])].map(([key, value]) => ({ key, value }))
/** A bank transfer event: `recipient` gets `amount` from `sender`. */
const transfer = (recipient: string, sender: string, amount: string, index = 0): TxEvent =>
  ({ type: 'transfer', attributes: attrs([['recipient', recipient], ['sender', sender], ['amount', amount]], index) })
const message = (action: string, sender: string, index?: number): TxEvent =>
  ({ type: 'message', attributes: attrs([['action', action], ['sender', sender], ['module', 'x']], index) })
const execute = (contract: string, index?: number): TxEvent => ({ type: 'execute', attributes: attrs([['_contract_address', contract]], index) })
const created = (contract: string): TxEvent => ({ type: 'instantiate', attributes: attrs([['_contract_address', contract], ['code_id', '7']], 0) })
const signedBy = (address: string): TxEvent => ({ type: 'tx', attributes: attrs([['acc_seq', `${address}/12`]]) })
const proxyAction = (action: string, index = 0): TxEvent => ({ type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', action]], index) })
const reserveTransfer = (kind: string, index = 0): TxEvent =>
  ({ type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'reserve_transfer'], ['note_index', '4'], ['action_kind', kind]], index) })

const creation: FakeTx = { height: 10, events: [created(subwallet), message(EXECUTE, relayer, 0), execute(proxy, 0), signedBy(relayer)] }
const funded = (height: number, amount: string): FakeTx => ({ height,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), reserveTransfer('2', 0), transfer(subwallet, proxy, amount, 0), signedBy(relayer)] })
/** The sub-wallet's own call: the proxy's call_subwallet runs the sub-wallet's plan (`contracts` executed, `transfers` made). */
const ownCallTx = (height: number, contracts: string[], transfers: TxEvent[]): FakeTx => ({ height,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), proxyAction('call_subwallet'), execute(subwallet, 0), ...contracts.map(contract => execute(contract, 0)),
    ...transfers, signedBy(relayer)] })
/** The proxy's fee sends at the end of a plan that attached coins: the collector's part, the node's part. */
const fees = (collectorPart: string, nodePart: string) => [transfer(collector, subwallet, collectorPart), transfer(proxy, subwallet, nodePart)]

/** The sub-wallet's balances after `txs`, from their transfer events (what the chain answers). */
const balancesOf = (txs: FakeTx[]): Record<string, bigint> => {
  const balance: Record<string, bigint> = {}
  for (const tx of txs) {
    for (const event of tx.events) {
      if (event.type !== 'transfer') continue
      const get = (key: string) => String(event.attributes.find(item => item.key === key)!.value)
      for (const coin of get('amount').split(',')) {
        const [, units, denom] = /^(\d+)(.+)$/.exec(coin)!
        if (get('recipient') === subwallet) balance[denom] = (balance[denom] ?? 0n) + BigInt(units)
        if (get('sender') === subwallet) balance[denom] = (balance[denom] ?? 0n) - BigInt(units)
      }
    }
  }
  return Object.fromEntries(Object.entries(balance).filter(([, amount]) => amount !== 0n))
}

const fakeChain = (txs: FakeTx[]): FundingChain => ({
  blockSearch: async (query: string) => {
    const single = /^block\.height=(\d+)$/.exec(query)
    return single && Number(single[1]) <= 1_000 ? { totalCount: 1, heights: [Number(single[1])] } : { totalCount: 0, heights: [] }
  },
  blockTxCount: async (height: number) => txs.filter(tx => tx.height === height).length,
  blockEvents: async () => [],
  contractCreator: async (address: string) => (address === subwallet ? proxy : thor(98)),
  contractCode: async () => undefined,
  contractRecord: async () => undefined,
  codeChecksum: async () => undefined,
  height: async () => 1_000,
  balances: async (address: string) => new Map(Object.entries(address === subwallet ? balancesOf(txs) : {})),
  search: async (query: string, page: number, perPage: number) => {
    const matches = (event: TxEvent, key: string, address: string) => {
      const [type, attribute] = key.split('.')
      return event.type === type && event.attributes.some(item => item.key === attribute && item.value === address)
    }
    const exact = /^tx\.height=(\d+)$/.exec(query)
    const parsed = exact ? undefined : /^((?:[a-z_]+\.[a-z_]+='[^']+' AND )+)(?:tx\.height>(\d+) AND )?tx\.height<=(\d+)$/.exec(query)
    assert(exact || parsed, query)
    const conditions = parsed ? [...parsed[1].matchAll(/([a-z_]+\.[a-z_]+)='([^']+)'/g)].map(item => [item[1], item[2]]) : []
    const found = exact ? txs.filter(tx => tx.height === Number(exact[1])) : txs.filter(tx => tx.height > Number(parsed![2] ?? 0) &&
      tx.height <= Number(parsed![3]) && conditions.every(([key, value]) => tx.events.some(event => matches(event, key, value))))
    return { totalCount: found.length, txs: found.slice((page - 1) * perPage, page * perPage).map(tx => ({ height: tx.height, code: 0, events: tx.events })) }
  },
  isSubwallet: async (address: string) => address === subwallet,
  knownRoot: async () => false,
})
const inSync: FundingMidgard = { height: async () => 1_000, actions: async () => ({ actions: [] }) }

/** RUNE and USDC priced (1:1); every other coin no market prices; fin and finB are FIN pairs. */
const prices: PriceReference = {
  async runePrice(denom) { return denom === 'rune' || denom === 'usdc' ? { num: 1n, den: 1n } : undefined },
  async noMarket(denom) { return denom !== 'rune' && denom !== 'usdc' },
  async finPair(contract) { return contract === fin || contract === finB },
}
const read = async (txs: FakeTx[]) => {
  const report = await fundingSourceReader({ chain: fakeChain(txs), midgard: inSync, proxyContract: proxy }).sources(subwallet)
  const reading: OwnFundsReading = await readOwnFunds(report.flow, accountFundingSync(report.flow, () => 'clean'), { prices })
  const name = (product: string | undefined) => (product === fin ? 'fin' : product === finB ? 'finB' : product)
  const flags = report.flow.events.flatMap((event: FlowEvent) => event.kind === 'transfer' && event.to === subwallet && event.credit?.kind === 'external'
    ? [`${event.at.height}:${name(event.credit.product)}:paidIn=${event.credit.paidIn === true}:ownCall=${event.credit.ownCall === true}:claim=${event.credit.claim === true}`] : [])
  const own = Object.fromEntries([...reading.own].map(([denom, amount]) => [denom, String(amount)]))
  return { reading, own, flags }
}
const attest = (reading: OwnFundsReading, denom: string) => String(ownAmountsOf(reading, [{ denom }])[0].amount)

// A 5,000 RUNE range on fin, converted in full: 5,000 x/thin come back by a withdrawal (no funds attached, no fee).
const start = [creation, funded(20, '6015rune'), ownCallTx(30, [fin], [transfer(fin, subwallet, '5000rune')])]
const alone = ownCallTx(40, [fin], [transfer(subwallet, fin, '5000x/thin')])
// The same withdrawal in one call_subwallet beside a 1,000 RUNE call to finB (fees 10 + 5 RUNE): the withdrawal first, or the payment first.
const batchedFirst = ownCallTx(40, [fin, finB], [transfer(subwallet, fin, '5000x/thin'), transfer(finB, subwallet, '1000rune'), ...fees('10rune', '5rune')])
const batchedAfter = ownCallTx(40, [finB, fin], [transfer(finB, subwallet, '1000rune'), transfer(subwallet, fin, '5000x/thin'), ...fees('10rune', '5rune')])
// Later, in a call of its own: the 5,000 x/thin sold on finB (x/thin/USDC) for 5,000 USDC, or sold back on fin for 5,000 RUNE.
const soldOnB = ownCallTx(50, [finB], [transfer(finB, subwallet, '5000x/thin'), transfer(subwallet, finB, '5000usdc')])
const soldOnFin = ownCallTx(50, [fin], [transfer(fin, subwallet, '5000x/thin'), transfer(subwallet, fin, '5000rune')])

test('OWNFUNDS-MADE-UNITS ROUND 3 B end to end (E1): fin\'s withdrawal credit in a plan of two calls is paidIn (the scope\'s), ownCall, no claim; it counts as when withdrawn alone', async () => {
  const lone = await read([...start, alone])
  const first = await read([...start, batchedFirst])
  const after = await read([...start, batchedAfter])
  assert.deepEqual(lone.flags, ['40:fin:paidIn=false:ownCall=true:claim=false'])
  assert.deepEqual(first.flags, ['40:fin:paidIn=true:ownCall=true:claim=false'])
  // I1: the converted range is own made units in every form of the plan, as when withdrawn alone. Before: {} both ways.
  assert.deepEqual(lone.own, { rune: '1015', 'x/thin': '5000' })
  assert.deepEqual([first.own, after.own], [{ 'x/thin': '5000' }, { 'x/thin': '5000' }])
})

test('OWNFUNDS-MADE-UNITS ROUND 3 B end to end (E2): the x/thin of the plan sold on finB for 5,000 USDC; a 5,000 USDC return is granted, as alone', async () => {
  const lone = await read([...start, alone, soldOnB])
  const first = await read([...start, batchedFirst, soldOnB])
  assert.ok(BigInt(lone.own.usdc ?? '0') >= 5_000n, JSON.stringify(lone.own))
  assert.ok(BigInt(first.own.usdc ?? '0') >= 5_000n, JSON.stringify(first.own))
  assert.deepEqual(decideOwnFunds(first.reading, [{ denom: 'usdc', amount: 5_000n }]), { granted: true })
})

test('OWNFUNDS-MADE-UNITS ROUND 3 B end to end (E3, a control): the x/thin shield itself (R1: FIN made units never attested), and a sale back on fin', async () => {
  const lone = await read([...start, alone])
  const first = await read([...start, batchedFirst])
  assert.equal(attest(lone.reading, 'x/thin'), attest(first.reading, 'x/thin'))
  assert.deepEqual((await read([...start, batchedFirst, soldOnFin])).own, { rune: '5000' })
})

test('OWNFUNDS-MADE-UNITS ROUND 3 B end to end (E4): a range partly converted (4,000 RUNE, 1,000 x/thin) withdrawn beside a 1,000 RUNE app payment', async () => {
  const plan = ownCallTx(40, [fin, app], [transfer(subwallet, fin, '4000rune,1000x/thin'), transfer(app, subwallet, '1000rune'), ...fees('10rune', '5rune')])
  // Before: rune 4,000 only.
  assert.deepEqual((await read([...start, plan])).own, { rune: '4000', 'x/thin': '1000' })
})

test('OWNFUNDS-MADE-UNITS ROUND 3 B end to end (E5, a control): a priced coin withdrawn in the same plan counts by value', async () => {
  const priced = ownCallTx(40, [fin, finB], [transfer(subwallet, fin, '5000usdc'), transfer(finB, subwallet, '1000rune'), ...fees('10rune', '5rune')])
  assert.deepEqual((await read([...start, priced])).own, { usdc: '5000' })
})

test('OWNFUNDS-MADE-UNITS ROUND 3 B end to end (E6, I2): a pair the account offered nothing pays 1,000,000 x/thin in a plan: nothing own', async () => {
  const none = ownCallTx(40, [fin, finB], [transfer(subwallet, fin, '1000000x/thin'), transfer(finB, subwallet, '1000rune'), ...fees('10rune', '5rune')])
  assert.deepEqual((await read([creation, funded(20, '1015rune'), none])).own, {})
})

test('OWNFUNDS-MADE-UNITS ROUND 3 B end to end (E7, I2): a third party\'s range moved to the account, withdrawn beside its 1 RUNE offer, sold into a 1,000,000 USDC bid: the plan reads as its calls one by one', async () => {
  // The account's 1 RUNE offer rests on fin; a third party moves its filled range to the account (no bank send); the account withdraws it
  // alone or in a plan of two calls, then sells the 1,000,000 x/thin into the third party's 1,000,000 USDC bid on finB.
  const base = [creation, funded(20, '1016rune'), ownCallTx(30, [fin], [transfer(fin, subwallet, '1rune')])]
  const loneW = ownCallTx(40, [fin], [transfer(subwallet, fin, '1000000x/thin')])
  const batchW = ownCallTx(40, [fin, finB], [transfer(subwallet, fin, '1000000x/thin'), transfer(finB, subwallet, '1000rune'), ...fees('10rune', '5rune')])
  const sale = ownCallTx(50, [finB], [transfer(finB, subwallet, '1000000x/thin'), transfer(subwallet, finB, '1000000usdc')])
  const apart = ownCallTx(45, [finB], [transfer(finB, subwallet, '1000rune'), ...fees('10rune', '5rune')])
  const batched = await read([...base, batchW, sale])
  const oneByOne = await read([...base, loneW, apart, sale])
  // E-53: the own value put into finB and not had back (1,000 RUNE) and 5 %, and the basis of the made units at fin (1 RUNE).
  for (const item of [await read([...base, loneW, sale]), batched, oneByOne]) assert.ok(BigInt(item.own.usdc ?? '0') <= 1_051n, JSON.stringify(item.own))
  assert.deepEqual(batched.own, oneByOne.own)
})

/** A third party's bank send onto the sub-wallet. */
const sentBy = (height: number, sender: string, amount: string): FakeTx => ({ height,
  events: [message('/cosmos.bank.v1beta1.MsgSend', sender, 0), transfer(subwallet, sender, amount), signedBy(sender)] })

test('OWNFUNDS-MADE-UNITS ROUND 5 M end to end (ownFunds.ts:1489): a plan that pays 5 of a stranger\'s x/dust to an app and withdraws a filled ask from fin, with and without the pair\'s withdraw event, in both orders: the fill is own, as when withdrawn alone', async () => {
  const start5 = [creation, funded(20, '1000000rune'), sentBy(25, thor(4), '5x/dust'), ownCallTx(30, [fin], [transfer(fin, subwallet, '1000000rune')])]
  const withdrawn: TxEvent = { type: 'wasm-rujira-fin/order.withdraw', attributes: attrs([['_contract_address', fin], ['owner', subwallet]], 0) }
  const dust = transfer(app, subwallet, '5x/dust')
  const fill = transfer(subwallet, fin, '1000000usdc')
  for (const marked of [[], [withdrawn]]) {
    for (const transfers of [[dust, ...marked, fill], [...marked, fill, dust]]) {
      const plan = await read([...start5, ownCallTx(40, [app, fin], transfers)])
      // Before: {} and the return refused: the share of the dust (nothing own) was held against the pair's payout.
      assert.deepEqual(plan.own, { usdc: '1000000' }, plan.flags.join(' '))
      assert.deepEqual(decideOwnFunds(plan.reading, [{ denom: 'usdc', amount: 1_000_000n }]), { granted: true })
    }
  }
})

test('OWNFUNDS-MADE-UNITS ROUND 5 B end to end (ownFunds.ts:1665): RUNE to x/thin on fin, x/thin to x/y on finB, x/y to USDC on fin: own at every step; the second pair paying ten times the value adds the tolerance only', async () => {
  const first = [creation, funded(20, '100000rune'), ownCallTx(30, [fin], [transfer(fin, subwallet, '100000rune'), transfer(subwallet, fin, '100000x/thin')]),
    ownCallTx(40, [finB], [transfer(finB, subwallet, '100000x/thin'), transfer(subwallet, finB, '100000x/y')])]
  const sold = (amount: string) => ownCallTx(50, [fin], [transfer(fin, subwallet, '100000x/y'), transfer(subwallet, fin, `${amount}usdc`)])
  assert.deepEqual((await read(first)).own, { 'x/y': '100000' })
  // Before: {}.
  const market = await read([...first, sold('100000')])
  assert.deepEqual(market.own, { usdc: '100000' })
  assert.deepEqual(decideOwnFunds(market.reading, [{ denom: 'usdc', amount: 100_000n }]), { granted: true })
  assert.deepEqual((await read([...first, sold('1000000')])).own, { usdc: '105000' })
})
