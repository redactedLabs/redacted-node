import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import {
  cappedRpcClient, chainPayoutRecords, createMidgardClient, createPoolPrices, FundingChain, FundingMidgard, FundingReport, fundingSourceReader, FundingSourcesAnswerTooLargeError,
  FundingSourcesInProgressError, FundingSourcesNotSubwalletError, INDEX_TRAIL_BLOCKS,
  FundingSourcesTooManyError, FundingSourcesUnavailableError, midgardAssetChain, midgardAssetDenoms,
  FundingSourceReader, MidgardAction, MIN_POOL_RUNE_DEPTH, moduleAccount, parseEventCoins, parseIndexedTx, parseMidgardUrl, poolOfDenom, RecentCredit,
  TxEvent, unexplainedPayoutId,
} from './fundingSources'
import { createDepositSourceCheck } from './depositSources'
import { V2DepositSourceRefusedError, V2ScreeningUnavailableError } from './errors'
import { accountFundingSync as accountFunding, DEFAULT_DUST, DustPolicy, selectFundingSources, sourceKey, Verdict } from './holdBack'
import { decideOwnFunds, OwnFundsOptions, readOwnFunds } from './ownFunds'
import { parseOwnFundsContractPolicy, parseUserPricedContracts, shippedUserPricedContracts } from './userPriced'

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const proxy = thor(1, 32)
const subwallet = thor(9, 32)
const relayer = thor(2)
const alice = thor(3)
const carol = thor(4)
const bob = thor(6)
const fin = thor(5, 32)
const asgard = moduleAccount('asgard')
const btcSender = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const EXECUTE = '/cosmwasm.wasm.v1.MsgExecuteContract'

const attrs = (pairs: Array<[string, string]>, index?: number) =>
  [...pairs, ...(index === undefined ? [] : [['msg_index', String(index)] as [string, string]])].map(([key, value]) => ({ key, value }))
const transfer = (recipient: string, sender: string, amount: string, index?: number): TxEvent =>
  ({ type: 'transfer', attributes: attrs([['recipient', recipient], ['sender', sender], ['amount', amount]], index) })
const message = (action: string, sender: string, index?: number): TxEvent =>
  ({ type: 'message', attributes: attrs([['action', action], ['sender', sender], ['module', 'x']], index) })
const bankSender = (sender: string, index?: number): TxEvent => ({ type: 'message', attributes: attrs([['sender', sender]], index) })
const execute = (contract: string, index?: number): TxEvent => ({ type: 'execute', attributes: attrs([['_contract_address', contract]], index) })
const created = (contract: string): TxEvent => ({ type: 'instantiate', attributes: attrs([['_contract_address', contract], ['code_id', '7']], 0) })
const signedBy = (address: string): TxEvent => ({ type: 'tx', attributes: attrs([['acc_seq', `${address}/12`]]) })

type FakeTx = { height: number; code?: number; events: TxEvent[]; index?: number; hash?: string }

const fakeChain = (params: {
  txs: FakeTx[]
  balances: Record<string, Record<string, bigint>>
  subwallets?: string[]
  height?: number
  totalCountOverride?: number
  /** Heights from which each root is known (is_known_root at a height). */
  roots?: Record<string, number>
  /** Blocks' own events (FinalizeBlock), by height. */
  blocks?: Record<number, TxEvent[]>
  /** The first height the block event index covers (default 1). */
  blockIndexFrom?: number
  /** Addresses without a contract (yet); every other one was created by the proxy (sub-wallets) or someone else. */
  uncreated?: string[]
  /** Transactions a block holds that the transaction index does not (yet): per height. */
  unindexed?: Record<number, number>
}) => {
  const calls = { search: [] as string[], balances: [] as string[], isSubwallet: [] as string[], knownRoot: [] as string[], blocks: [] as string[],
    creators: [] as string[] }
  const matches = (event: TxEvent, key: string, address: string) => {
    const [type, attribute] = key.split('.')
    return event.type === type && event.attributes.some(item => item.key === attribute && item.value === address)
  }
  const chain: FundingChain = {
    blockSearch: async (query, page, perPage) => {
      calls.blocks.push(query)
      const from = params.blockIndexFrom ?? 1
      const single = /^block\.height=(\d+)$/.exec(query)
      if (single) {
        const height = Number(single[1])
        return height >= from && height <= (params.height ?? 1_000) ? { totalCount: 1, heights: [height] } : { totalCount: 0, heights: [] }
      }
      const parsed = /^([a-z_]+\.[a-z_]+)='([^']+)' AND (?:block\.height>(\d+) AND )?block\.height<=(\d+)$/.exec(query)
      assert(parsed, query)
      const [, key, value, min, max] = parsed
      const found = Object.entries(params.blocks ?? {}).map(([height, events]) => ({ height: Number(height), events }))
        .filter(block => block.height >= from && block.height > Number(min ?? 0) && block.height <= Number(max) &&
          block.events.some(event => matches(event, key, value)))
        .sort((a, b) => a.height - b.height)
      return { totalCount: found.length, heights: found.slice((page - 1) * perPage, page * perPage).map(block => block.height) }
    },
    blockTxCount: async height => params.txs.filter(tx => tx.height === height).length + (params.unindexed?.[height] ?? 0),
    blockEvents: async height => params.blocks?.[height] ?? [],
    contractCreator: async address => {
      calls.creators.push(address)
      if (params.uncreated?.includes(address)) return undefined
      return (params.subwallets ?? [subwallet]).includes(address) ? proxy : thor(98)
    },
    // The shipped self-only list names code checksums (K-N6): no contract of this chain runs a listed code (FU-REVIEW4 H1: none has a record).
    contractCode: async () => undefined,
    contractRecord: async () => undefined,
    codeChecksum: async () => undefined,
    height: async () => params.height ?? 1_000,
    balances: async (address, height) => {
      calls.balances.push(`${address}@${height}`)
      return new Map(Object.entries(params.balances[address] ?? {}))
    },
    search: async (query, page, perPage) => {
      calls.search.push(query)
      const exact = /^tx\.height=(\d+)$/.exec(query)
      // One or more `type.attribute='value'` conditions (each matched by some event of the transaction), then the heights.
      const parsed = exact ? undefined : /^((?:[a-z_]+\.[a-z_]+='[^']+' AND )+)(?:tx\.height>(\d+) AND )?tx\.height<=(\d+)$/.exec(query)
      assert(exact || parsed, query)
      const conditions = parsed ? [...parsed[1].matchAll(/([a-z_]+\.[a-z_]+)='([^']+)'/g)].map(item => [item[1], item[2]]) : []
      const found = exact ? params.txs.filter(tx => tx.height === Number(exact[1])) : params.txs.filter(tx => tx.height > Number(parsed![2] ?? 0) &&
        tx.height <= Number(parsed![3]) && conditions.every(([key, value]) => tx.events.some(event => matches(event, key, value))))
      return {
        totalCount: exact ? found.length : params.totalCountOverride ?? found.length,
        txs: found.slice((page - 1) * perPage, page * perPage).map(tx => ({
          height: tx.height, code: tx.code ?? 0, events: tx.events, ...(tx.index !== undefined ? { index: tx.index } : {}),
          ...(tx.hash !== undefined ? { hash: tx.hash } : {}),
        })),
      }
    },
    isSubwallet: async address => {
      calls.isSubwallet.push(address)
      return (params.subwallets ?? [subwallet]).includes(address)
    },
    knownRoot: async (root, height) => {
      calls.knownRoot.push(`${root}@${height}`)
      const from = params.roots?.[root]
      return from !== undefined && from <= height
    },
  }
  return { chain, calls }
}

const NO_DUST: DustPolicy = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }
/** Every address a report's credits name, as the old flat list (for comparisons). */
const sourcesOf = (report: FundingReport) => selectFundingSources(report.flow, 1_024)
  .sort((a, b) => `${a.chain}:${a.address}`.localeCompare(`${b.chain}:${b.address}`))
/** The accounting with these verdicts (everything else clean). */
const settle = (report: FundingReport, flagged: Record<string, Verdict> = {}, dust: DustPolicy = NO_DUST) =>
  accountFunding(report.flow, source => flagged[sourceKey(source)] ?? flagged[source.address] ?? 'clean', dust)
const heldOf = (report: FundingReport, denom: string, flagged: Record<string, Verdict> = {}, dust?: DustPolicy) => {
  const coin = settle(report, flagged, dust).coins.get(denom)!
  return { shieldable: coin.shieldable, reasons: Object.fromEntries(coin.reasons) }
}

const fakeMidgard = (params: { height?: number; actions: Record<string, MidgardAction[]>; fail?: boolean }) => {
  const calls = { health: 0, pages: 0 }
  const midgard: FundingMidgard = {
    height: async () => {
      calls.health++
      if (params.fail) throw new Error('down')
      return params.height
    },
    actions: async (address, token) => {
      calls.pages++
      if (params.fail) throw new Error('down')
      const list = params.actions[address] ?? []
      const start = token ? Number(token) : 0
      const page = list.slice(start, start + 50)
      return { actions: page, ...(start + 50 < list.length ? { nextPageToken: String(start + 50) } : {}) }
    },
  }
  return { midgard, calls }
}

const swap = (height: number, from: { address: string; asset: string; amount: string },
  to: { address: string; asset: string; amount: string; height?: number }): MidgardAction => ({
  height: String(height), type: 'swap', status: 'success',
  in: [{ address: from.address, coins: [{ asset: from.asset, amount: from.amount }] }],
  // Midgard lists a native payout twice: once paid (with its height), once as the outbound (no height).
  out: [
    { address: to.address, coins: [{ asset: to.asset, amount: to.amount }], height: String(to.height ?? height) },
    { address: to.address, coins: [{ asset: to.asset, amount: to.amount }], height: null },
  ],
})

/** An inbound transaction's id (THORNode `common.TxID`, upper-case hex). */
const txId = (seed: number) => seed.toString(16).toUpperCase().padStart(64, '0')
/**
 * THORChain paying `to` in a block's own events (EndBlock unless said otherwise), as THORNode
 * records it: the credit, the `outbound` naming the inbound transaction, and, when `from` is
 * given, the inbound's own record (a `swap`) naming its sender and chain and the coin it put in (`input`).
 */
const paidOut = (params: { to: string; amount: string; asset: string; inTxId: string; from?: string; chain?: string; module?: string; mode?: string; input?: string }): TxEvent[] => {
  const mode = params.mode ?? 'EndBlock'
  const units = /^(\d+)/.exec(params.amount)![1]
  const module = params.module ?? moduleAccount('thorchain')
  return [
    ...(params.from ? [{ type: 'swap', attributes: attrs([['pool', 'BTC.BTC'], ['id', params.inTxId], ['chain', params.chain ?? 'THOR'],
      ['from', params.from], ['to', params.to], ['coin', params.input ?? `1 ${params.asset}`], ['memo', '=:x'], ['mode', mode]]) }] : []),
    { type: 'transfer', attributes: attrs([['recipient', params.to], ['sender', module], ['amount', params.amount], ['mode', mode]]) },
    { type: 'outbound', attributes: attrs([['in_tx_id', params.inTxId], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', module],
      ['to', params.to], ['coin', `${units} ${params.asset}`], ['memo', `OUT:${params.inTxId}`], ['mode', mode]]) },
  ]
}

const creation: FakeTx = { height: 10, events: [created(subwallet), message(EXECUTE, relayer, 0), execute(proxy, 0), signedBy(relayer)] }
const reader = (chain: FundingChain, midgard?: FundingMidgard, extra: Partial<Parameters<typeof fundingSourceReader>[0]> = {}) =>
  fundingSourceReader({ chain, ...(midgard ? { midgard } : {}), proxyContract: proxy, ...extra })

test('credits inside transactions: senders and whoever put value into the message are screened; signers, the Reserve and the sub-wallet are not', async () => {
  const { chain, calls } = fakeChain({
    txs: [
      creation,
      // A third party's bank send.
      { height: 20, events: [message('/cosmos.bank.v1beta1.MsgSend', alice, 0), transfer(subwallet, alice, '50rune', 0), signedBy(alice)] },
      // Reserve payout (transfer_to_subwallet), relayed.
      { height: 30, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), transfer(subwallet, proxy, '100rune', 0), signedBy(relayer)] },
      // The sub-wallet pays someone (a debit), and a failed transaction that moved nothing.
      { height: 40, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), transfer(carol, subwallet, '30rune', 0)] },
      { height: 45, code: 5, events: [transfer(subwallet, thor(6), '999rune')] },
    ],
    balances: { [subwallet]: { rune: 120n } },
  })
  const { midgard, calls: midgardCalls } = fakeMidgard({ height: 1_000, actions: {} })
  const report = await reader(chain, midgard).sources(subwallet.toUpperCase())
  assert.deepEqual(sourcesOf(report), [{ address: alice, chain: 'THOR' }])
  // Nothing flagged: all of it may be shielded. Alice flagged: the later payment to Carol (a public
  // payment) used 30 of her 50 first, so 20 are held back.
  assert.deepEqual(heldOf(report, 'rune'), { shieldable: 120n, reasons: {} })
  assert.deepEqual(heldOf(report, 'rune', { [alice]: 'flagged' }), { shieldable: 100n, reasons: { flagged_source: 20n } })
  // Two blocks behind the tip: the transaction index has caught up with the balance.
  assert.equal(report.height, 998)
  assert.deepEqual([...report.balances], [['rune', 120n]])
  // Midgard is read as an index only: the sub-wallet's transactions it lists must be in the index.
  assert.equal(midgardCalls.pages, 1)
  assert.deepEqual(calls.search.sort(), [
    `instantiate._contract_address='${subwallet}' AND tx.height<=998`,
    `transfer.recipient='${subwallet}' AND tx.height<=998`,
    `transfer.sender='${subwallet}' AND tx.height<=998`,
    // The index reaches the reading height: every transaction of that block.
    'tx.height=998',
  ])
  // What each debit paid into: the Reserve payout is private value; the payment to Carol is public.
  const transfers = report.flow.events.filter(event => event.kind === 'transfer')
  assert.deepEqual(transfers.map(event => event.kind === 'transfer' ? [event.from, event.to, event.debit?.kind, event.credit?.kind] : []), [
    [alice, subwallet, undefined, 'external'], [proxy, subwallet, undefined, 'reserve'], [subwallet, carol, 'public', undefined],
  ])
})

test('THORChain payouts are attributed from the chain\'s own records, never Midgard\'s; what nothing records names nobody (held back)', async () => {
  const txs: FakeTx[] = [
    creation,
    { height: 15, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), transfer(subwallet, proxy, '100rune', 0)] },
    // The sub-wallet's own swap: RUNE leaves in the transaction, secured BTC arrives at end block.
    { height: 20, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), transfer(asgard, subwallet, '100rune', 0)] },
  ]
  const balances = { [subwallet]: { 'btc-btc': 800n } }
  const ownOut = paidOut({ to: subwallet, amount: '500btc-btc', asset: 'BTC-BTC', inTxId: txId(1), from: subwallet })
  const foreignOut = paidOut({ to: subwallet, amount: '300btc-btc', asset: 'BTC-BTC', inTxId: txId(2), from: btcSender, chain: 'BTC' })
  const blocks = { 21: ownOut, 25: foreignOut }
  const own = swap(20, { address: subwallet, asset: 'THOR.RUNE', amount: '100' }, { address: subwallet, asset: 'BTC-BTC', amount: '500', height: 21 })
  const foreign = swap(25, { address: btcSender, asset: 'BTC.BTC', amount: '301' }, { address: subwallet, asset: 'BTC-BTC', amount: '300' })
  const read = (chainParams: Partial<Parameters<typeof fakeChain>[0]>, actions: MidgardAction[] = [own, foreign]) =>
    reader(fakeChain({ txs, balances, blocks, ...chainParams }).chain, fakeMidgard({ height: 1_000, actions: { [subwallet]: actions } }).midgard)
      .sources(subwallet)
  const report = await read({})
  assert.deepEqual(sourcesOf(report), [{ address: btcSender, chain: 'BTC' }])
  // The own swap's output is the sub-wallet's own; the third party's 300 are theirs, credited where the chain paid them.
  const flagBtc = { [`BTC:${btcSender}`]: 'flagged' as Verdict }
  assert.deepEqual(heldOf(report, 'btc-btc', flagBtc), { shieldable: 500n, reasons: { flagged_source: 300n } })
  assert.deepEqual(heldOf(report, 'btc-btc'), { shieldable: 800n, reasons: {} })
  const payouts = report.flow.events.filter(event => event.kind === 'payout')
  assert.deepEqual(payouts.map(event => event.kind === 'payout' ? [event.at.height, event.senders] : []), [
    // The own payout names the inbound transaction it answers and the coin THORNode's record of that inbound names (the action
    // whose own input it is counted against).
    [21, [{ kind: 'own', inTx: txId(1), input: [{ denoms: ['btc-btc'], amount: 1n }] }]], [25, [{ kind: 'external', address: btcSender, chains: ['BTC'] }]],
  ])
  // Audit: Midgard naming a clean sender, the sub-wallet itself, or an earlier height for the flagged
  // payout changes nothing (before, the 300 became shieldable), and neither do phantom payouts it lists.
  const relabeled = (address: string): MidgardAction => ({ ...foreign, in: [{ address, coins: [{ asset: 'BTC.BTC', amount: '301' }] }] })
  const phantom = swap(30, { address: subwallet, asset: 'THOR.RUNE', amount: '1' }, { address: subwallet, asset: 'BTC-BTC', amount: '300' })
  for (const actions of [[own, relabeled('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa')], [own, relabeled(subwallet)],
    [own, swap(12, { address: btcSender, asset: 'BTC.BTC', amount: '301' }, { address: subwallet, asset: 'BTC-BTC', amount: '300', height: 12 })],
    [own, foreign, phantom], []]) {
    assert.deepEqual(heldOf(await read({}, actions), 'btc-btc', flagBtc), { shieldable: 500n, reasons: { flagged_source: 300n } })
  }
  // A credit THORChain paid without a record naming its inbound: held back as naming nobody, not a refusal
  // (anyone able to make THORChain pay a sub-wallet unrecorded could otherwise block its shields).
  const unrecorded = await read({ blocks: { 21: ownOut, 25: foreignOut.filter(event => event.type === 'transfer') } })
  assert.deepEqual(heldOf(unrecorded, 'btc-btc'), { shieldable: 500n, reasons: { unattributed_source: 300n } })
  // A record naming a sender no address format of its chain reads: held back too.
  const unreadable = await read({ blocks: { 21: ownOut, 25: paidOut({ to: subwallet, amount: '300btc-btc', asset: 'BTC-BTC', inTxId: txId(2),
    from: 'not-an-address', chain: 'BTC' }) } })
  assert.deepEqual(heldOf(unreadable, 'btc-btc'), { shieldable: 500n, reasons: { unattributed_source: 300n } })
  // What arrived outside every indexed event: at the end of the reading, naming nobody.
  const more = await read({ balances: { [subwallet]: { 'btc-btc': 1_000n } } })
  assert.deepEqual(heldOf(more, 'btc-btc'), { shieldable: 800n, reasons: { unattributed_source: 200n } })
  const credit = more.flow.events.at(-1)!
  assert.deepEqual(credit.kind === 'payout' ? [credit.id, credit.at.height, credit.senders] : [],
    [unexplainedPayoutId(subwallet), 998, [{ kind: 'unattributed' }]], 'at the end of the reading, naming nobody')
  // No Midgard: payouts are still attributed, but no running swap can be ruled out (secured assets wait).
  assert.deepEqual(heldOf(await reader(fakeChain({ txs, balances, blocks }).chain).sources(subwallet), 'btc-btc'),
    { shieldable: 0n, reasons: { swap_in_progress: 800n } })
  // Midgard out of sync, behind, or down: unavailable.
  await assert.rejects(reader(fakeChain({ txs, balances, blocks }).chain, fakeMidgard({ actions: {} }).midgard).sources(subwallet), FundingSourcesUnavailableError)
  await assert.rejects(reader(fakeChain({ txs, balances, blocks }).chain, fakeMidgard({ height: 900, actions: {} }).midgard).sources(subwallet), FundingSourcesUnavailableError)
  await assert.rejects(reader(fakeChain({ txs, balances, blocks }).chain, fakeMidgard({ fail: true, actions: {} }).midgard).sources(subwallet), FundingSourcesUnavailableError)
})

test('OMK row 11a: a done streaming swap\'s outbound has the whole input THORNode names (`streaming_swap`: `in`), not the last sub-swap\'s or the partial refund\'s coin', () => {
  const streamed = (id: string, input: string): TxEvent => ({ type: 'streaming_swap', attributes: attrs([['tx_id', id.toLowerCase()], ['quantity', '3'], ['count', '3'],
    ['deposit', '600 BTC-BTC'], ['in', input], ['out', '500 THOR.RUNE'], ['mode', 'EndBlock']]) })
  const out = paidOut({ to: subwallet, amount: '500rune', asset: 'THOR.RUNE', inTxId: txId(0xabcdef), from: subwallet, input: '200 BTC-BTC' })
  const inputOf = (events: TxEvent[]) => chainPayoutRecords(events, value => value === subwallet).map(record => record.sender && record.sender.input)
  // The last sub-swap's record alone names only its own 200.
  assert.deepEqual(inputOf(out), [[{ denoms: ['btc-btc'], amount: 200n }]])
  // With the streaming swap's record (in either order, its id in any case): all the sub-swaps took.
  assert.deepEqual(inputOf([...out, streamed(txId(0xabcdef), '600 BTC-BTC')]), [[{ denoms: ['btc-btc'], amount: 600n }]])
  assert.deepEqual(inputOf([streamed(txId(0xabcdef), '400 BTC-BTC'), ...out]), [[{ denoms: ['btc-btc'], amount: 400n }]])
  // Another inbound's streaming swap, or one that took nothing, changes nothing; nor does a streaming swap with no record naming the sender.
  assert.deepEqual(inputOf([...out, streamed(txId(2), '600 BTC-BTC')]), [[{ denoms: ['btc-btc'], amount: 200n }]])
  assert.deepEqual(inputOf([...out, streamed(txId(0xabcdef), '0 BTC-BTC')]), [[{ denoms: ['btc-btc'], amount: 200n }]])
  assert.deepEqual(inputOf([...paidOut({ to: subwallet, amount: '500rune', asset: 'THOR.RUNE', inTxId: txId(0xabcdef) }), streamed(txId(0xabcdef), '600 BTC-BTC')]), [null])
})

test('OMK row 11a: a block part keeps the done streaming swap of an inbound its outbound answers, and only that one', async () => {
  const txs: FakeTx[] = [creation, { height: 15, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), transfer(subwallet, proxy, '600btc-btc', 0)] }]
  const streamed = (id: string): TxEvent => ({ type: 'streaming_swap', attributes: attrs([['tx_id', id], ['quantity', '3'], ['count', '3'], ['deposit', '600 BTC-BTC'],
    ['in', '600 BTC-BTC'], ['out', '500 THOR.RUNE'], ['mode', 'EndBlock']]) })
  const take = (amount: string): TxEvent => ({ type: 'transfer', attributes: attrs([['recipient', moduleAccount('thorchain')], ['sender', subwallet], ['amount', amount], ['mode', 'EndBlock']]) })
  const end = [take('200btc-btc'), ...paidOut({ to: subwallet, amount: '500rune', asset: 'THOR.RUNE', inTxId: txId(1), from: subwallet, input: '200 BTC-BTC' }),
    streamed(txId(9)), streamed(txId(1))]
  const blocks = { 20: [take('200btc-btc')], 21: [take('200btc-btc')], 22: end }
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 500n } }, blocks }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  const payouts = report.flow.events.filter(event => event.kind === 'payout')
  assert.deepEqual(payouts.map(event => event.kind === 'payout' ? [event.at.height, event.senders] : []),
    [[22, [{ kind: 'own', inTx: txId(1), input: [{ denoms: ['btc-btc'], amount: 600n }] }]]])
})

test('open-all N12: THORChain paying a thor.* token is matched to its own record (the bank denomination thor.<symbol>)', async () => {
  const txs: FakeTx[] = [
    creation,
    { height: 15, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), transfer(subwallet, proxy, '100rune', 0)] },
    { height: 20, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), transfer(asgard, subwallet, '100rune', 0)] },
  ]
  // THORNode records the asset as THOR.FOO and the bank holds it as `thor.foo` (THORNode's Asset.Native() for a token without a name of its own).
  const ownOut = paidOut({ to: subwallet, amount: '700thor.foo', asset: 'THOR.FOO', inTxId: txId(7), from: subwallet, input: '100 THOR.RUNE' })
  const own = swap(20, { address: subwallet, asset: 'THOR.RUNE', amount: '100' }, { address: subwallet, asset: 'THOR.FOO', amount: '700', height: 21 })
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { 'thor.foo': 700n } }, blocks: { 21: ownOut } }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [own] } }).midgard).sources(subwallet)
  const payouts = report.flow.events.filter(event => event.kind === 'payout')
  assert.deepEqual(payouts.map(event => event.kind === 'payout' ? [event.at.height, event.senders] : []),
    [[21, [{ kind: 'own', inTx: txId(7), input: [{ denoms: ['rune'], amount: 100n }] }]]], 'the payout answers the account\'s own inbound, not nobody')
  assert.deepEqual(sourcesOf(report), [])
})

test('the reading height follows Midgard when it trails the chain by a few blocks', async () => {
  const { chain, calls } = fakeChain({ txs: [creation], balances: {}, height: 1_000 })
  const report = await reader(chain, fakeMidgard({ height: 998, actions: {} }).midgard).sources(subwallet)
  assert.equal(report.height, 996)
  assert(calls.search.every(query => query.endsWith('tx.height<=996') || query === 'tx.height=996'))
  assert.deepEqual(calls.balances, [`${subwallet}@996`])
})

test('the index must reach the creation, and indexed debits must fit the balance', async () => {
  const { midgard } = fakeMidgard({ height: 1_000, actions: {} })
  await assert.rejects(reader(fakeChain({ txs: [], balances: {} }).chain, midgard).sources(subwallet), /does not reach the sub-wallet creation/)
  const txs: FakeTx[] = [
    creation,
    { height: 20, events: [message('/cosmos.bank.v1beta1.MsgSend', alice, 0), transfer(subwallet, alice, '50rune', 0)] },
  ]
  // The balance holds less than indexed credits minus debits: a debit is missing from the index.
  await assert.rejects(reader(fakeChain({ txs, balances: { [subwallet]: { rune: 20n } } }).chain, midgard).sources(subwallet), /misses debits/)
  // Malformed events are a read failure, never a pass.
  const broken: FakeTx = { height: 30, events: [{ type: 'transfer', attributes: attrs([['recipient', subwallet], ['sender', alice], ['amount', '5 rune']]) }] }
  await assert.rejects(reader(fakeChain({ txs: [...txs, broken], balances: { [subwallet]: { rune: 55n } } }).chain, midgard).sources(subwallet),
    FundingSourcesUnavailableError)
})

test('sub-wallets that paid this one are followed, cycles included, within bounds', async () => {
  const first = thor(20, 32)
  const second = thor(21, 32)
  const txs: FakeTx[] = [
    creation,
    { height: 11, events: [created(first)] },
    { height: 12, events: [created(second)] },
    { height: 20, events: [message('/cosmos.bank.v1beta1.MsgSend', carol, 0), transfer(first, carol, '10rune', 0), signedBy(carol)] },
    // `first` pays the shielded sub-wallet in a relayed call; the shielded one pays `first` back.
    { height: 30, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(first, 0), transfer(subwallet, first, '10rune', 0), signedBy(relayer)] },
    { height: 40, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), transfer(first, subwallet, '4rune', 0), signedBy(relayer)] },
    { height: 50, events: [message('/cosmos.bank.v1beta1.MsgSend', alice, 0), transfer(second, alice, '3rune', 0), signedBy(alice)] },
    { height: 60, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(second, 0), transfer(first, second, '3rune', 0), signedBy(relayer)] },
  ]
  const balances = { [subwallet]: { rune: 6n }, [first]: { rune: 7n }, [second]: {} }
  const { midgard } = fakeMidgard({ height: 1_000, actions: {} })
  const { chain } = fakeChain({ txs, balances, subwallets: [subwallet, first, second] })
  const report = await reader(chain, midgard).sources(subwallet)
  // Relayers never appear: a sub-wallet paying is followed, not its relayer.
  assert.deepEqual(sourcesOf(report).map(source => source.address).sort(), [alice, carol].sort())
  assert.deepEqual(report.flow.traced, [subwallet, first, second])
  // Carol flagged: her 10 reached `first` and moved on to the shielded sub-wallet (all of `first`'s
  // balance then); 4 of them moved back to `first`, so 6 remain held back here.
  assert.deepEqual(heldOf(report, 'rune', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 6n } })
  assert.deepEqual(heldOf(report, 'rune', { [alice]: 'flagged' }), { shieldable: 6n, reasons: {} })
  // Beyond the bound a paying sub-wallet is not traced: what it paid is held back, the shield is not refused.
  const bounded = await reader(fakeChain({ txs, balances, subwallets: [subwallet, first, second] }).chain, midgard, { maxSubwallets: 1 })
    .sources(subwallet)
  assert.deepEqual(bounded.flow.traced, [subwallet])
  assert.deepEqual(bounded.flow.unfollowed, [first])
  assert.deepEqual(heldOf(bounded, 'rune'), { shieldable: 0n, reasons: { unfollowed_subwallet: 6n } })
})

test('a contract paying inside a relayed call is attributed to the sub-wallets that ran in that message only', async () => {
  const buyer = thor(30, 32)
  const other = thor(31, 32)
  const txs: FakeTx[] = [
    creation,
    { height: 11, events: [created(buyer)] },
    { height: 12, events: [created(other)] },
    { height: 20, events: [message('/cosmos.bank.v1beta1.MsgSend', carol, 0), transfer(buyer, carol, '10rune', 0), signedBy(carol)] },
    { height: 21, events: [message('/cosmos.bank.v1beta1.MsgSend', alice, 0), transfer(other, alice, '10rune', 0), signedBy(alice)] },
    // One transaction, two relayed messages: `buyer` trades on a market that pays the shielded
    // sub-wallet (message 0); `other` does something unrelated (message 1).
    { height: 30, events: [
      message(EXECUTE, relayer, 0), execute(proxy, 0), execute(buyer, 0), execute(fin, 0), bankSender(buyer, 0),
      transfer(fin, buyer, '10rune', 0), transfer(subwallet, fin, '9btc-btc', 0),
      message(EXECUTE, relayer, 1), execute(proxy, 1), execute(other, 1), transfer(thor(32), other, '10rune', 1),
      signedBy(relayer),
    ] },
  ]
  const balances = { [subwallet]: { 'btc-btc': 9n }, [buyer]: {}, [other]: {} }
  const report = await reader(fakeChain({ txs, balances, subwallets: [subwallet, buyer, other] }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
    .sources(subwallet)
  // FIN paid (a source); the relayer only signed (not a source); `buyer` paid into the message (via).
  assert.deepEqual(sourcesOf(report).map(source => source.address).sort(), [carol, fin].sort())
  assert.deepEqual(report.flow.traced, [subwallet, buyer])
  // Clean everywhere: FIN's payment is shieldable. `buyer` spending flagged value (Carol's) into FIN in
  // the very message in which FIN pays: held back as a conversion of held-back value.
  assert.deepEqual(heldOf(report, 'btc-btc'), { shieldable: 9n, reasons: {} })
  assert.deepEqual(heldOf(report, 'btc-btc', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { converted_held_back: 9n } })
})

test('a keeper or co-signer that puts nothing in is not a source; whoever pays into the paying message is (review)', async () => {
  const strategy = thor(36, 32)
  const keeper = thor(37)
  const txs: FakeTx[] = [
    creation,
    // Anyone may run the sub-wallet's DCA strategy (a keeper); here with two co-signers. The strategy
    // pays the sub-wallet; the keeper put nothing into the message.
    { height: 20, events: [message(EXECUTE, keeper, 0), execute(strategy, 0), transfer(subwallet, strategy, '700usdc', 0),
      signedBy(keeper), signedBy(thor(80)), signedBy(thor(81))] },
    // Carol swaps her RUNE on FIN with the sub-wallet as the recipient: she paid into the message.
    { height: 30, events: [message(EXECUTE, carol, 0), execute(fin, 0), transfer(fin, carol, '50rune', 0),
      transfer(subwallet, fin, '40usdc', 0), signedBy(carol)] },
  ]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { usdc: 740n } } }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
    .sources(subwallet)
  const credits = report.flow.events.flatMap(event => (event.kind === 'transfer' && event.credit?.kind === 'external'
    ? [event.credit.sources.map(source => source.address)] : []))
  assert.deepEqual(credits, [[strategy], [fin, carol]])
  assert.deepEqual(heldOf(report, 'usdc', { [keeper]: 'flagged', [thor(80)]: 'flagged' }), { shieldable: 740n, reasons: {} })
  assert.deepEqual(heldOf(report, 'usdc', { [carol]: 'flagged' }), { shieldable: 700n, reasons: { flagged_source: 40n } })
  // The keeper wraps the run in an authz MsgExec that also carries nine granters' payments (one
  // message): the granters signed nothing here, and a MsgExec is a user's message, not THORChain's
  // (a protocol payout nobody explains would be held back).
  const granters = Array.from({ length: 9 }, (_, index) => thor(82 + index))
  const bundled: FakeTx = { height: 40, events: [message('/cosmos.authz.v1beta1.MsgExec', keeper, 0),
    ...granters.map(granter => transfer(thor(95), granter, '1rune', 0)), execute(strategy, 0), transfer(subwallet, strategy, '300usdc', 0),
    signedBy(keeper)] }
  // A sub-wallet that converted held-back value runs the strategy without paying into it: no via.
  const griefer = thor(38, 32)
  const run: FakeTx = { height: 50, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(griefer, 0), execute(strategy, 0),
    transfer(subwallet, strategy, '200usdc', 0), signedBy(relayer)] }
  const more = await reader(fakeChain({ txs: [...txs, bundled, run], balances: { [subwallet]: { usdc: 1_240n } }, subwallets: [subwallet, griefer] }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  const later = more.flow.events.flatMap(event => (event.kind === 'transfer' && event.credit?.kind === 'external' && event.at.height >= 40
    ? [[event.credit.sources.map(source => source.address), event.credit.via]] : []))
  assert.deepEqual(later, [[[strategy], []], [[strategy], []]])
  assert.deepEqual(more.flow.traced, [subwallet])
  assert.deepEqual(heldOf(more, 'usdc', Object.fromEntries(granters.map(granter => [granter, 'flagged' as const]))),
    { shieldable: 1_240n, reasons: {} })
})

test('payouts in THORChain protocol messages are attributed from the records in the same transaction, whoever the transfer names', async () => {
  const validator = thor(40)
  const securedDeposit: TxEvent = { type: 'secured_asset_deposit', attributes: attrs([['amount', '70'], ['asset', 'BTC.BTC'],
    ['rune_address', subwallet], ['asset_address', btcSender], ['tx_id', txId(40)]], 0) }
  const txs: FakeTx[] = [
    creation,
    // An observed inbound (a secured-asset deposit to the sub-wallet) paid by Asgard inside a validator's message.
    { height: 40, events: [message('/types.MsgObservedTxQuorum', validator, 0), transfer(subwallet, asgard, '70btc-btc', 0), securedDeposit,
      signedBy(validator)] },
    // A payout inside a protocol message from an account that is not a known module, with no record naming its inbound.
    { height: 41, events: [message('/types.MsgNetworkFee', validator, 0), transfer(subwallet, thor(41), '5rune', 0), signedBy(validator)] },
  ]
  const balances = { [subwallet]: { 'btc-btc': 70n, rune: 5n } }
  const read = (list: FakeTx[]) => reader(fakeChain({ txs: list, balances }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  const partial = await read(txs)
  assert.deepEqual(heldOf(partial, 'rune'), { shieldable: 0n, reasons: { unattributed_source: 5n } })
  // With THORNode's refund record (its outbound names the inbound, the refund names the sender), the 5 RUNE are that sender's.
  const refunded: FakeTx = { height: 41, events: [message('/types.MsgNetworkFee', validator, 0), transfer(subwallet, thor(41), '5rune', 0),
    { type: 'refund', attributes: attrs([['code', '1'], ['reason', 'x'], ['id', txId(41)], ['chain', 'THOR'], ['from', thor(42)], ['to', asgard],
      ['coin', '5 THOR.RUNE'], ['memo', '']], 0) },
    { type: 'outbound', attributes: attrs([['in_tx_id', txId(41)], ['id', '0'.repeat(64)], ['chain', 'THOR'], ['from', asgard], ['to', subwallet],
      ['coin', '5 THOR.RUNE'], ['memo', `REFUND:${txId(41)}`]], 0) },
    signedBy(validator)] }
  const report = await read([txs[0], txs[1], refunded])
  assert.deepEqual(sourcesOf(report), [{ address: btcSender, chain: 'BTC' }, { address: thor(42), chain: 'THOR' }])
  assert.deepEqual(heldOf(report, 'btc-btc', { [`BTC:${btcSender}`]: 'unscreenable' }), { shieldable: 0n, reasons: { unscreenable_source: 70n } })
  assert.deepEqual(heldOf(report, 'rune'), { shieldable: 5n, reasons: {} })
})

test('a verified reading is a checkpoint: later readings read what came after it, and its last blocks again', async () => {
  const state = {
    height: 1_000,
    txs: [creation, { height: 20, events: [message('/cosmos.bank.v1beta1.MsgSend', alice, 0), transfer(subwallet, alice, '50rune', 0), signedBy(alice)] }] as FakeTx[],
    balances: { [subwallet]: { rune: 50n } } as Record<string, Record<string, bigint>>,
    blocks: {} as Record<number, TxEvent[]>,
  }
  const { chain, calls } = fakeChain(state)
  const midgardState = { height: 1_000, actions: { [subwallet]: [] as MidgardAction[] } }
  const { midgard, calls: midgardCalls } = fakeMidgard(midgardState)
  const funding = reader(chain, midgard)
  assert.deepEqual(sourcesOf(await funding.sources(subwallet)), [{ address: alice, chain: 'THOR' }])
  assert.equal(calls.search.length, 4)
  // Same height: nothing new to read, but the index must still reach it.
  await funding.sources(subwallet)
  assert.deepEqual(calls.search.slice(4), ['tx.height=998'])
  // New blocks: a bank send and an end-block swap payout from a Bitcoin address.
  state.height = 1_100
  midgardState.height = 1_100
  state.txs.push({ height: 1_050, events: [message('/cosmos.bank.v1beta1.MsgSend', carol, 0), transfer(subwallet, carol, '5rune', 0), signedBy(carol)] })
  state.blocks[1_060] = paidOut({ to: subwallet, amount: '7btc-btc', asset: 'BTC-BTC', inTxId: txId(9), from: btcSender, chain: 'BTC' })
  midgardState.actions[subwallet].push(swap(1_060, { address: btcSender, asset: 'BTC.BTC', amount: '8' }, { address: subwallet, asset: 'BTC-BTC', amount: '7' }))
  state.balances[subwallet] = { rune: 55n, 'btc-btc': 7n }
  const next = await funding.sources(subwallet)
  assert.deepEqual(sourcesOf(next).map(source => source.address).sort(), [alice, btcSender, carol].sort())
  // The incremental reading accounts exactly like a full one (a restarted node, no checkpoint).
  const full = await reader(fakeChain(state).chain, fakeMidgard(midgardState).midgard).sources(subwallet)
  const flagged = { [carol]: 'flagged' as Verdict, [`BTC:${btcSender}`]: 'unscreenable' as Verdict }
  assert.deepEqual(settle(next, flagged), settle(full, flagged))
  assert.deepEqual(heldOf(next, 'rune', flagged), { shieldable: 50n, reasons: { flagged_source: 5n } })
  // What came after the checkpoint, and its last INDEX_TRAIL_BLOCKS again (they must be unchanged).
  assert.deepEqual(calls.search.slice(5).filter(query => query !== 'tx.height=1098').sort(), [
    `transfer.recipient='${subwallet}' AND tx.height>${998 - INDEX_TRAIL_BLOCKS} AND tx.height<=1098`,
    `transfer.sender='${subwallet}' AND tx.height>${998 - INDEX_TRAIL_BLOCKS} AND tx.height<=1098`,
  ])
  assert(midgardCalls.pages > 0)
  // Funds nothing explains after the checkpoint are held back like any others (and a full reading agrees).
  state.height = 1_200
  midgardState.height = 1_200
  state.balances[subwallet] = { rune: 60n, 'btc-btc': 7n }
  const unexplained = await funding.sources(subwallet)
  assert.deepEqual(heldOf(unexplained, 'rune'), { shieldable: 55n, reasons: { unattributed_source: 5n } })
  const fullAgain = await reader(fakeChain(state).chain, fakeMidgard(midgardState).midgard).sources(subwallet)
  assert.deepEqual(settle(unexplained, flagged), settle(fullAgain, flagged))
})

test('payouts whose only sender is a module account (the affiliate collector) name nobody: held back (review H1)', async () => {
  const collector = moduleAccount('affiliate_collector')
  const txs: FakeTx[] = [creation]
  const balances = { [subwallet]: { tcy: 900n } }
  // THORNode's preferred-asset swap for a THORName: the inbound's sender is the collector module.
  const preferred = paidOut({ to: subwallet, amount: '900tcy', asset: 'THOR.TCY', inTxId: txId(50), from: collector })
  // Anyone can make the collector pay a sub-wallet (a THORName's preferred-asset address): only
  // that payout is held back, it does not refuse the sub-wallet's shields.
  const report = await reader(fakeChain({ txs, balances, blocks: { 50: preferred } }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
    .sources(subwallet)
  assert.deepEqual(heldOf(report, 'tcy'), { shieldable: 0n, reasons: { unattributed_source: 900n } })
  // As dust (at most 1,000 base units, within the day's allowance) it is ignored.
  assert.deepEqual(heldOf(report, 'tcy', {}, { maxCredit: 1_000n, maxPerWindow: 10_000n, windowBlocks: 14_400 }), { shieldable: 900n, reasons: {} })
  // The sub-wallet's own swap into TCY: its own value.
  const own = paidOut({ to: subwallet, amount: '900tcy', asset: 'THOR.TCY', inTxId: txId(60), from: subwallet })
  const clean = await reader(fakeChain({ txs, balances, blocks: { 60: own } }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
    .sources(subwallet)
  assert.deepEqual(sourcesOf(clean), [])
  assert.deepEqual(heldOf(clean, 'tcy'), { shieldable: 900n, reasons: {} })
})

test('a payout long after its inbound is attributed from the chain, whatever Midgard lists (review M1 no longer applies)', async () => {
  // An action that started long before the checkpoint (beyond a streaming swap's length) and pays
  // the sub-wallet after it: the chain's records in the payout's own block name the sender.
  const state = { height: 40_002, txs: [creation,
    { height: 20, events: [message('/cosmos.bank.v1beta1.MsgSend', alice, 0), transfer(subwallet, alice, '5rune', 0), signedBy(alice)] }] as FakeTx[],
  balances: { [subwallet]: { rune: 5n } } as Record<string, Record<string, bigint>>, blocks: {} as Record<number, TxEvent[]> }
  const midgardState = { height: 40_002, actions: { [subwallet]: [] as MidgardAction[] } }
  const funding = reader(fakeChain(state).chain, fakeMidgard(midgardState).midgard)
  await funding.sources(subwallet)
  state.height = 40_102
  midgardState.height = 40_102
  state.blocks[40_050] = paidOut({ to: subwallet, amount: '7btc-btc', asset: 'BTC-BTC', inTxId: txId(100), from: btcSender, chain: 'BTC' })
  state.balances[subwallet] = { rune: 5n, 'btc-btc': 7n }
  const later = await funding.sources(subwallet)
  assert.deepEqual(sourcesOf(later).map(source => source.address).sort(), [alice, btcSender].sort())
  assert.deepEqual(heldOf(later, 'btc-btc', { [`BTC:${btcSender}`]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 7n } })
})

test('Midgard paging beyond the bound holds back what it could not check, never refuses the history (hold back, don\'t block)', async () => {
  // Anyone can add Midgard actions to a sub-wallet (one per bank send of a many-message transaction). Past
  // the bound, credits of anyone but the proxy that Midgard could not be checked against are withheld; the
  // owner's Reserve funding stays shieldable. It used to refuse the whole history as too long.
  const txs: FakeTx[] = [creation, reserveFunding(15, subwallet, '1000rune'), bankSend(30, alice, subwallet, '5rune'),
    bankSend(90, carol, subwallet, '7rune')]
  const balances = { [subwallet]: { rune: 1_012n } }
  // 60 actions of other swappers paying out to it, heights 100 down to 41.
  const crowd = Array.from({ length: 60 }, (_, index) => swap(100 - index, { address: btcSender, asset: 'BTC.BTC', amount: '1' },
    { address: thor(61), asset: 'THOR.RUNE', amount: '1' }))
  const read = (maxActions: number) => reader(fakeChain({ txs, balances }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: crowd } }).midgard, { maxActions }).sources(subwallet)
  const truncated = await read(50)
  // Examined down to height 51: Carol's credit (90) was checked, Alice's (30) was not.
  assert.deepEqual(heldOf(truncated, 'rune'), { shieldable: 1_007n, reasons: { unattributed_source: 5n } })
  assert.deepEqual(heldOf(truncated, 'rune', { [carol]: 'flagged' }), { shieldable: 1_000n, reasons: { flagged_source: 7n, unattributed_source: 5n } })
  // Within the bound nothing is held back for it.
  assert.deepEqual(heldOf(await read(100), 'rune'), { shieldable: 1_012n, reasons: {} })
  // An endless Midgard (a page bound, not an action bound): the same, never a refusal.
  const endless: FundingMidgard = {
    height: async () => 1_000,
    actions: async (_address, token) => ({ actions: [swap(95, { address: btcSender, asset: 'BTC.BTC', amount: '1' }, { address: thor(61), asset: 'THOR.RUNE', amount: '1' })],
      nextPageToken: String(Number(token ?? 0) + 1) }),
  }
  const paged = await reader(fakeChain({ txs, balances }).chain, endless, { maxActions: 50 }).sources(subwallet)
  assert.deepEqual(heldOf(paged, 'rune'), { shieldable: 1_000n, reasons: { unattributed_source: 12n } })
  assert.deepEqual(parseEventCoins(`${'9'.repeat(78)}rune`), [{ denom: 'rune', amount: BigInt('9'.repeat(78)) }])
})

test('concurrent readings of one sub-wallet share one', async () => {
  const { chain, calls } = fakeChain({ txs: [creation], balances: {} })
  const funding = reader(chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
  await Promise.all([funding.sources(subwallet), funding.sources(subwallet)])
  assert.equal(calls.search.length, 4)
})

test('bounds: more transactions than a reading reads resume in the next one; Midgard\'s bound holds back; more senders than the budget only hold theirs back', async () => {
  const { midgard } = fakeMidgard({ height: 1_000, actions: {} })
  // 150 credits, 100 read per reading: the first answers "in progress" (never a history too long), the next completes.
  const long: FakeTx[] = [creation, ...Array.from({ length: 150 }, (_, index) => bankSend(20 + index, thor(40 + (index % 30)), subwallet, '1rune'))]
  const resumable = reader(fakeChain({ txs: long, balances: { [subwallet]: { rune: 150n } } }).chain, midgard, { maxTransactions: 100 })
  await assert.rejects(resumable.sources(subwallet), FundingSourcesInProgressError)
  const whole = await resumable.sources(subwallet)
  assert.equal(whole.flow.events.length, 150)
  assert.deepEqual(heldOf(whole, 'rune'), { shieldable: 150n, reasons: {} })
  const senders = Array.from({ length: 5 }, (_, index) => thor(50 + index))
  const txs: FakeTx[] = [creation, ...senders.map((sender, index) => ({ height: 20 + index,
    events: [message('/cosmos.bank.v1beta1.MsgSend', sender, 0), transfer(subwallet, sender, `${index + 1}rune`, 0)] }))]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 15n } } }).chain, midgard).sources(subwallet)
  // A budget of 4 per denomination screens the four largest; the smallest (1) is held back.
  const chosen = selectFundingSources(report.flow, 4)
  assert.deepEqual(chosen.map(source => source.address).sort(), senders.slice(1).sort())
  const screened = new Map(chosen.map(source => [sourceKey(source), 'clean' as Verdict]))
  assert.deepEqual(Object.fromEntries(accountFunding(report.flow, source => screened.get(sourceKey(source)), NO_DUST).coins.get('rune')!.reasons),
    { too_many_sources: 1n })
  const many = Array.from({ length: 60 }, (_, index) =>
    swap(20 + index, { address: thor(60 + index), asset: 'THOR.RUNE', amount: '1' }, { address: subwallet, asset: 'THOR.RUNE', amount: '1' }))
  const crowded = await reader(fakeChain({ txs: [creation], balances: { [subwallet]: { rune: 60n } } }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: many } }).midgard, { maxActions: 50 }).sources(subwallet)
  assert.deepEqual(heldOf(crowded, 'rune'), { shieldable: 0n, reasons: { unattributed_source: 60n } })
  assert.throws(() => reader(fakeChain({ txs: [], balances: {} }).chain, midgard, { maxSubwallets: 0 }), /bounds/)
  assert.throws(() => reader(fakeChain({ txs: [], balances: {} }).chain, midgard, { maxTransactions: 50_001 }), /bounds/)
})

test('only a sub-wallet of this deployment has funding sources; the shield\'s root is checked at the reading height', async () => {
  const { chain, calls } = fakeChain({ txs: [creation], balances: {}, roots: { ['ab'.repeat(32)]: 990 } })
  const funding = reader(chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
  await assert.rejects(funding.sources(alice), FundingSourcesNotSubwalletError)
  await assert.rejects(funding.sources(thor(77, 32)), FundingSourcesNotSubwalletError)
  const report = await funding.sources(subwallet)
  assert.equal(await funding.knownRoot('ab'.repeat(32), report.height), true)
  assert.equal(await funding.knownRoot('ab'.repeat(32), 989), false)
  assert.equal(await funding.knownRoot('cd'.repeat(32), report.height), false)
  assert.deepEqual(calls.knownRoot, [`${'ab'.repeat(32)}@998`, `${'ab'.repeat(32)}@989`, `${'cd'.repeat(32)}@998`])
})

// --- the flow through real readings: moves, conversions, bounds, determinism ----------------

const relayedSend = (height: number, from: string, to: string, amount: string, index = 0): FakeTx => ({ height, index,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(from, 0), transfer(to, from, amount, 0), signedBy(relayer)] })
const bankSend = (height: number, from: string, to: string, amount: string, index = 0): FakeTx => ({ height, index,
  events: [message('/cosmos.bank.v1beta1.MsgSend', from, 0), transfer(to, from, amount, 0), signedBy(from)] })
const relayedSwap = (height: number, from: string, amount: string, index = 0): FakeTx => ({ height, index,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(from, 0), transfer(asgard, from, amount, 0), signedBy(relayer)] })
const reserveFunding = (height: number, to: string, amount: string, index = 0): FakeTx => ({ height, index,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), transfer(to, proxy, amount, 0), signedBy(relayer)] })

test('held-back value moves with the value between the owner\'s sub-wallets, through real readings', async () => {
  const spending = thor(20, 32)
  const txs: FakeTx[] = [
    creation, { height: 11, events: [created(spending)] },
    reserveFunding(20, spending, '1000rune'),
    // Dust from a flagged address to the old Spending account, then everything moves to the shielded one.
    bankSend(21, carol, spending, '3rune'),
    relayedSend(30, spending, subwallet, '1003rune'),
  ]
  const balances = { [subwallet]: { rune: 1_003n }, [spending]: {} }
  const report = await reader(fakeChain({ txs, balances, subwallets: [subwallet, spending] }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
    .sources(subwallet)
  assert.deepEqual(report.flow.traced, [subwallet, spending])
  assert.deepEqual(heldOf(report, 'rune', { [carol]: 'flagged' }), { shieldable: 1_000n, reasons: { flagged_source: 3n } })
  // Moving only the clean part leaves the flagged 3 behind: none of it arrives here.
  const cleanOnly = [...txs.slice(0, 4), relayedSend(30, spending, subwallet, '1000rune')]
  const moved = await reader(fakeChain({ txs: cleanOnly, balances: { [subwallet]: { rune: 1_000n }, [spending]: { rune: 3n } }, subwallets: [subwallet, spending] }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(moved, 'rune', { [carol]: 'flagged' }), { shieldable: 1_000n, reasons: {} })
})

test('a swap of held-back value through THORChain: its output and later THORChain payouts are held back', async () => {
  const txs: FakeTx[] = [
    creation,
    reserveFunding(20, subwallet, '100rune'),
    bankSend(21, carol, subwallet, '50rune'),
    // The sub-wallet swaps 120 RUNE: its 100 clean and 20 of Carol's 50 (a sixth of the swap).
    relayedSwap(30, subwallet, '120rune'),
  ]
  // THORChain pays the swap's output at end block 31: the inbound was the sub-wallet's own.
  const blocks = { 31: paidOut({ to: subwallet, amount: '9000btc-btc', asset: 'BTC-BTC', inTxId: txId(30), from: subwallet }) }
  const balances = { [subwallet]: { rune: 30n, 'btc-btc': 9_000n } }
  const report = await reader(fakeChain({ txs, balances, blocks }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
    .sources(subwallet)
  assert.deepEqual(heldOf(report, 'btc-btc', { [carol]: 'flagged' }), { shieldable: 7_500n, reasons: { converted_held_back: 1_500n } })
  assert.deepEqual(heldOf(report, 'rune', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 30n } })
  // Carol clean: all of it may be shielded.
  assert.deepEqual([heldOf(report, 'btc-btc').shieldable, heldOf(report, 'rune').shieldable], [9_000n, 30n])
  // Swapping only the clean part: the output is the sub-wallet's own clean value.
  const within = [...txs.slice(0, 3), relayedSwap(30, subwallet, '100rune')]
  const clean = await reader(fakeChain({ txs: within, balances: { [subwallet]: { rune: 50n, 'btc-btc': 9_000n } }, blocks }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(clean, 'btc-btc', { [carol]: 'flagged' }), { shieldable: 9_000n, reasons: {} })
  assert.deepEqual(heldOf(clean, 'rune', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 50n } })
})

test('a product paying through others is still the product: shares it mints through denom, a THORChain swap it makes', async () => {
  const vault = thor(34, 32)
  const router = thor(35, 32)
  const denomModule = moduleAccount('denom')
  const vaultDeposit = (height: number, amount: string): FakeTx => ({ height, events: [
    message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), execute(vault, 0),
    transfer(vault, subwallet, `${amount}rune`, 0), transfer(subwallet, denomModule, `${amount}x/vault`, 0), signedBy(relayer),
  ] })
  const txs: FakeTx[] = [
    creation, reserveFunding(20, subwallet, '100rune'), bankSend(21, carol, subwallet, '50rune'),
    // 120 RUNE into a vault, which mints its shares to the sub-wallet through `denom` (a module pays).
    vaultDeposit(30, '120'),
    // 30 RUNE to a router contract that swaps them through THORChain (its own deposit) for the sub-wallet.
    { height: 40, events: [
      message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), execute(router, 0),
      transfer(router, subwallet, '30rune', 0), transfer(asgard, router, '30rune', 0), signedBy(relayer),
    ] },
  ]
  // The router's own THORChain swap pays the sub-wallet at end block 41: THORNode names the router as its sender.
  const routed = { 41: paidOut({ to: subwallet, amount: '700btc-btc', asset: 'BTC-BTC', inTxId: txId(40), from: router }) }
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { 'x/vault': 120n, 'btc-btc': 700n } }, blocks: routed }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  const minted = report.flow.events.find(event => event.kind === 'transfer' && event.from === denomModule)
  // The sub-wallet paid the vault in this very message (its own call): `paidIn` (own-funds returns, D12).
  assert.deepEqual(minted?.kind === 'transfer' ? minted.credit : undefined,
    { kind: 'external', via: [], product: denomModule, sources: [{ address: denomModule, chain: 'THOR' }], paidIn: true })
  const payout = report.flow.events.find(event => event.kind === 'payout')
  assert.deepEqual(payout?.kind === 'payout' ? payout.senders : undefined, [{ kind: 'external', address: router, chains: ['THOR'], product: true }])
  assert.deepEqual([heldOf(report, 'x/vault').shieldable, heldOf(report, 'btc-btc').shieldable], [120n, 700n])
  // Carol flagged: the vault deposit took 20 of her 50 (a sixth of it), so a sixth of the shares is
  // held back (they could otherwise be moved on and redeemed as clean value); the router got only
  // her remaining 30, so all of its swap's output is.
  assert.deepEqual(heldOf(report, 'x/vault', { [carol]: 'flagged' }), { shieldable: 100n, reasons: { converted_held_back: 20n } })
  assert.deepEqual(heldOf(report, 'btc-btc', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { converted_held_back: 700n } })
  // A deposit within the clean part: the shares are the sub-wallet's own.
  const within = await reader(fakeChain({ txs: [...txs.slice(0, 3), vaultDeposit(30, '100')],
    balances: { [subwallet]: { rune: 50n, 'x/vault': 100n } } }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(within, 'x/vault', { [carol]: 'flagged' }), { shieldable: 100n, reasons: {} })
  assert.deepEqual(heldOf(within, 'rune', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 50n } })
  // The contracts that ran in the message are not sources of the minted shares: in a message
  // someone else runs (a keeper), anyone could add one to taint them.
  assert.deepEqual(heldOf(within, 'x/vault', { [vault]: 'flagged' }), { shieldable: 100n, reasons: {} })
})

test('transactions in one block are replayed in their order in the block', async () => {
  // A public payment and a flagged credit in the same block: before the credit, the payment uses clean value.
  const txs = (paymentFirst: boolean): FakeTx[] => [
    creation, reserveFunding(20, subwallet, '100rune'),
    relayedSend(30, subwallet, bob, '40rune', paymentFirst ? 0 : 1),
    bankSend(30, carol, subwallet, '40rune', paymentFirst ? 1 : 0),
  ]
  const read = async (paymentFirst: boolean) => reader(fakeChain({ txs: txs(paymentFirst), balances: { [subwallet]: { rune: 100n } } }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(await read(true), 'rune', { [carol]: 'flagged' }), { shieldable: 60n, reasons: { flagged_source: 40n } })
  assert.deepEqual(heldOf(await read(false), 'rune', { [carol]: 'flagged' }), { shieldable: 100n, reasons: {} })
})

test('value THORChain paid outside every indexed event, spent before the reading ends, counts as held back where it went', async () => {
  // 50 RUNE arrive outside every indexed event; the sub-wallet then swaps 150 RUNE (100 of its own).
  const txs: FakeTx[] = [creation, reserveFunding(20, subwallet, '100rune'), relayedSwap(30, subwallet, '150rune')]
  const output = paidOut({ to: subwallet, amount: '900btc-btc', asset: 'BTC-BTC', inTxId: txId(30), from: subwallet })
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 900n } }, blocks: { 31: output } }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  // The unexplained 50 is credited at the end of the reading; the swap spent it before: a third of
  // the swap was held-back value, so a third of its output is held back.
  assert.deepEqual(heldOf(report, 'btc-btc'), { shieldable: 600n, reasons: { converted_held_back: 300n } })
  // With THORChain's record of the 50 (paid at end block 25 for a clean sender's swap), the output is the sub-wallet's own.
  const paid = paidOut({ to: subwallet, amount: '50rune', asset: 'THOR.RUNE', inTxId: txId(25), from: carol })
  const explained = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 900n } }, blocks: { 25: paid, 31: output } }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(explained, 'btc-btc'), { shieldable: 900n, reasons: {} })
})

test('audit: an answer that an address is no sub-wallet counts for one reading only, never for good', async () => {
  // Twenty product contracts paid the sub-wallet; it paid an address with no contract yet (a
  // sub-wallet can still be created there: its address is predictable).
  const products = Array.from({ length: 20 }, (_, index) => thor(150 + index, 32))
  const future = thor(149, 32)
  const txs: FakeTx[] = [creation, ...products.map((product, index): FakeTx => ({ height: 20 + index,
    events: [message(EXECUTE, carol, 0), execute(product, 0), transfer(subwallet, product, '1rune', 0), signedBy(carol)] })),
  relayedSend(60, subwallet, future, '1rune')]
  const { chain, calls } = fakeChain({ txs, balances: { [subwallet]: { rune: 19n } }, uncreated: [future] })
  const funding = reader(chain, fakeMidgard({ height: 1_000, actions: {} }).midgard)
  await funding.sources(subwallet)
  const asked = (address: string) => calls.isSubwallet.filter(item => item === address).length
  assert.deepEqual([asked(products[0]), asked(future)], [1, 1], 'once per reading')
  // Before the fix a contract someone else created was remembered as "no sub-wallet" until restart, on one unproven answer.
  await funding.sources(subwallet)
  assert.deepEqual([asked(products[0]), asked(future)], [2, 2])
})

test('unexplained dust counts from the start: spending it is no conversion (review)', async () => {
  // 1 unit arrived outside transactions without a Midgard record (dust: shieldable); the UI then
  // swaps everything shieldable. Placed at the end of the reading, the unit would have counted as
  // spent before it arrived: a conversion of held-back value.
  const txs: FakeTx[] = [creation, reserveFunding(20, subwallet, '1000000rune'), relayedSwap(30, subwallet, '1000001rune')]
  const output = { 31: paidOut({ to: subwallet, amount: '50000000btc-btc', asset: 'BTC-BTC', inTxId: txId(30), from: subwallet }) }
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 50_000_000n } }, blocks: output }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(report, 'btc-btc', {}, DEFAULT_DUST), { shieldable: 50_000_000n, reasons: {} })
  // More than dust is held back, and spending it before it arrived is spending held-back value.
  const larger = [creation, reserveFunding(20, subwallet, '1000000rune'), relayedSwap(30, subwallet, '1002000rune')]
  const held = await reader(fakeChain({ txs: larger, balances: { [subwallet]: { 'btc-btc': 50_000_000n } }, blocks: output }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(held, 'btc-btc', {}, DEFAULT_DUST), { shieldable: 49_900_199n, reasons: { converted_held_back: 99_801n } })
})

test('a paying sub-wallet whose history cannot be read is not traced; what it paid is held back', async () => {
  const noisy = thor(21, 32)
  const spam = Array.from({ length: 101 }, (_, index) => bankSend(40 + index, thor(120 + (index % 50)), noisy, '1rune'))
  const txs: FakeTx[] = [creation, { height: 11, events: [created(noisy)] }, reserveFunding(20, noisy, '10rune'), relayedSend(30, noisy, subwallet, '10rune'), ...spam]
  // More transactions than this node reads per query: its history cannot be accounted for.
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 10n }, [noisy]: { rune: 101n } }, subwallets: [subwallet, noisy] }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard, { maxTransactions: 100 }).sources(subwallet)
  assert.deepEqual(report.flow.traced, [subwallet])
  assert.deepEqual(report.flow.unfollowed, [noisy])
  assert.deepEqual(heldOf(report, 'rune'), { shieldable: 0n, reasons: { unfollowed_subwallet: 10n } })
  // A paying sub-wallet with funds nothing explains is traced: the unexplained part stays with it.
  const odd = await reader(fakeChain({ txs: txs.slice(0, 4), balances: { [subwallet]: { rune: 10n }, [noisy]: { rune: 5n } }, subwallets: [subwallet, noisy] }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(odd.flow.traced, [subwallet, noisy])
  assert.deepEqual(heldOf(odd, 'rune'), { shieldable: 10n, reasons: {} })
  // The shielded sub-wallet's own long history is read over several readings (owner's decision: resume, don't fail).
  const own = reader(fakeChain({ txs: [...txs.slice(0, 4), ...spam.map(tx => ({ ...tx, events: tx.events.map(event => (event.type === 'transfer'
    ? transfer(subwallet, thor(120), '1rune', 0) : event)) }))], balances: { [subwallet]: { rune: 111n }, [noisy]: {} }, subwallets: [subwallet, noisy] }).chain,
  fakeMidgard({ height: 1_000, actions: {} }).midgard, { maxTransactions: 100 })
  await assert.rejects(own.sources(subwallet), FundingSourcesInProgressError)
  const read = await own.sources(subwallet)
  assert.deepEqual(heldOf(read, 'rune', { [thor(120)]: 'flagged' }), { shieldable: 10n, reasons: { flagged_source: 101n } })
})

// --- secured assets: THORChain's swap queue takes them in EndBlock (review) --------------------

const thorchainModule = moduleAccount('thorchain')
/** A block's own event (FinalizeBlock), EndBlock unless said otherwise. */
const blockTransfer = (recipient: string, sender: string, amount: string, mode = 'EndBlock'): TxEvent =>
  ({ type: 'transfer', attributes: attrs([['recipient', recipient], ['sender', sender], ['amount', amount], ['mode', mode]]) })
/** The sub-wallet's relayed call that deposits a secured asset for a swap: THORNode moves nothing in the transaction. */
const securedSwapCall = (height: number, wallet = subwallet): FakeTx =>
  ({ height, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(wallet, 0), signedBy(relayer)] })
const flaggedIntoSecured: MidgardAction = { height: '20', type: 'swap', status: 'success',
  in: [{ address: btcSender, coins: [{ asset: 'BTC.BTC', amount: '1001' }] }],
  out: [{ address: subwallet, coins: [{ asset: 'BTC-BTC', amount: '1000' }], height: '20' }] }
const securedToRune: MidgardAction = { height: '30', type: 'swap', status: 'success',
  in: [{ address: subwallet, coins: [{ asset: 'BTC-BTC', amount: '1000' }] }],
  out: [{ address: subwallet, coins: [{ asset: 'THOR.RUNE', amount: '5000000' }], height: '30' }] }

test('a secured-asset swap is debited in EndBlock: read from the block\'s own events, it converts what it took', async () => {
  // Block 20: THORChain pays the flagged BTC address's swap output into the sub-wallet's btc-btc;
  // block 30: the swap queue takes it for the sub-wallet's own swap to RUNE and pays the RUNE.
  // Neither is in any transaction; before, the two cancelled out and the RUNE came out clean.
  const blocks = {
    20: paidOut({ to: subwallet, amount: '1000btc-btc', asset: 'BTC-BTC', inTxId: txId(20), from: btcSender, chain: 'BTC' }),
    30: [blockTransfer(thorchainModule, subwallet, '1000btc-btc'),
      ...paidOut({ to: subwallet, amount: '5000000rune', asset: 'THOR.RUNE', inTxId: txId(30), from: subwallet, module: asgard })],
  }
  const { chain, calls } = fakeChain({ txs: [creation, securedSwapCall(30)], balances: { [subwallet]: { rune: 5_000_000n } }, blocks })
  const report = await reader(chain, fakeMidgard({ height: 1_000, actions: { [subwallet]: [securedToRune, flaggedIntoSecured] } }).midgard).sources(subwallet)
  assert(calls.blocks.includes(`transfer.sender='${subwallet}' AND block.height<=998`))
  const debit = report.flow.events.find(event => event.kind === 'transfer' && event.from === subwallet)
  assert.deepEqual(debit?.kind === 'transfer' ? [debit.at, debit.debit?.kind] : undefined, [{ height: 30, index: Number.MAX_SAFE_INTEGER - 1, event: 0 }, 'thorchain'])
  const flagged = { [`BTC:${btcSender}`]: 'flagged' as const }
  assert.deepEqual(heldOf(report, 'rune', flagged), { shieldable: 0n, reasons: { converted_held_back: 5_000_000n } })
  assert.deepEqual(heldOf(report, 'rune'), { shieldable: 5_000_000n, reasons: {} })
  // Secured BTC from the Reserve (a transaction), then swapped in EndBlock: the reading reconciles
  // (it used to fail for good with "the index misses debits") and the output is the sub-wallet's own.
  const reserveBtc = await reader(fakeChain({ txs: [creation, reserveFunding(20, subwallet, '1000btc-btc'), securedSwapCall(30)],
    balances: { [subwallet]: { rune: 5_000_000n } }, blocks: { 30: blocks[30] } }).chain,
  fakeMidgard({ height: 1_000, actions: { [subwallet]: [securedToRune] } }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(reserveBtc, 'rune', flagged), { shieldable: 5_000_000n, reasons: {} })
  // An index of blocks' own events that does not reach the creation cannot prove the history.
  await assert.rejects(reader(fakeChain({ txs: [creation], balances: {}, blockIndexFrom: 11 }).chain).sources(subwallet),
    (error: unknown) => error instanceof FundingSourcesUnavailableError && error.reason === 'index_incomplete')
})

test('a secured-asset swap still running is not shieldable until the chain shows it ended (audit)', async () => {
  // 1,000 btc-btc from the Reserve; a streaming swap of 600 of it is still running (Midgard
  // `pending`): the swap queue will take them in later EndBlocks, with no action of the sub-wallet.
  const running: MidgardAction = { height: '40', type: 'swap', status: 'pending',
    in: [{ address: subwallet, coins: [{ asset: 'BTC-BTC', amount: '600' }] }], out: [] }
  const txs: FakeTx[] = [creation, reserveFunding(20, subwallet, '1000btc-btc'), securedSwapCall(40)]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 1_000n } } }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [running] } }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(report, 'btc-btc'), { shieldable: 400n, reasons: { swap_in_progress: 600n } })
  // Midgard reads ahead of the reading height: a swap that paid out only after it was still running.
  const finishing: MidgardAction = { ...running, status: 'success',
    out: [{ address: subwallet, coins: [{ asset: 'THOR.RUNE', amount: '9' }], height: '999' }] }
  const ahead = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 1_000n } } }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [finishing] } }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(ahead, 'btc-btc'), { shieldable: 400n, reasons: { swap_in_progress: 600n } })
  // Without Midgard nothing rules a running swap out: no secured asset is shieldable.
  const blind = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 1_000n, rune: 0n } } }).chain).sources(subwallet)
  assert.deepEqual(heldOf(blind, 'btc-btc'), { shieldable: 0n, reasons: { swap_in_progress: 1_000n } })
  // Audit: Midgard saying the swap ended ('success' or 'failed') is not enough; the chain must show its
  // end (a payout, a scheduled Layer-1 payout, a refund or a streaming swap's end naming its inbound).
  const inbound = txId(40)
  const ended = (status: string, txID: string | null = inbound): MidgardAction => ({ height: '40', type: 'swap', status,
    in: [{ address: subwallet, coins: [{ asset: 'BTC-BTC', amount: '600' }], ...(txID ? { txID } : {}) }], out: [] })
  const readWith = (actions: MidgardAction[], blocks: Record<number, TxEvent[]> = {}, height = 1_000) => reader(
    fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 1_000n } }, blocks, height }).chain,
    fakeMidgard({ height, actions: { [subwallet]: actions } }).midgard).sources(subwallet)
  const reserved = { shieldable: 400n, reasons: { swap_in_progress: 600n } }
  for (const status of ['success', 'failed']) assert.deepEqual(heldOf(await readWith([ended(status)]), 'btc-btc'), reserved, status)
  const record = (type: string, key: string, height: number) => ({ [height]: [{ type, attributes: attrs([[key, inbound], ['mode', 'EndBlock']]) }] })
  for (const [type, key] of [['scheduled_outbound', 'in_hash'], ['refund', 'id'], ['outbound', 'in_tx_id'], ['streaming_swap', 'tx_id']]) {
    assert.deepEqual(heldOf(await readWith([ended('success')], record(type, key, 45)), 'btc-btc'), { shieldable: 1_000n, reasons: {} }, type)
  }
  // Recorded only after the reading height: still running at it. Without the inbound's id its end cannot be checked.
  assert.deepEqual(heldOf(await readWith([ended('success')], record('refund', 'id', 999)), 'btc-btc'), reserved)
  assert.deepEqual(heldOf(await readWith([ended('success', null)], record('refund', 'id', 45)), 'btc-btc'), reserved)
  // A swap that started longer ago than THORChain's longest streaming swap has ended.
  assert.deepEqual(heldOf(await readWith([ended('success')], {}, 40_002), 'btc-btc'), { shieldable: 1_000n, reasons: {} })
})

test('a sub-wallet that paid the shielded one and cannot be read, however it fails, is not traced (review)', async () => {
  // An attacker's sub-wallet whose reads fail (or time out) pays the victim, with a junk coin of an
  // enormous amount so that it is followed first: its payment is held back, the rest is readable.
  const attacker = thor(61, 32)
  const txs: FakeTx[] = [creation, { height: 11, events: [created(attacker)] }, reserveFunding(15, subwallet, '50rune'),
    relayedSend(30, attacker, subwallet, '1000000000000junk')]
  const base = fakeChain({ txs, balances: { [subwallet]: { junk: 1_000_000_000_000n, rune: 50n } }, subwallets: [subwallet, attacker] })
  let attackerReads = 0
  const failing: FundingChain = { ...base.chain, search: async (query, page, perPage) => {
    if (query.includes(attacker) && !query.startsWith('transfer.recipient=\'' + subwallet)) {
      attackerReads++
      throw new Error('timeout')
    }
    return base.chain.search(query, page, perPage)
  } }
  const funding = reader(failing, fakeMidgard({ height: 1_000, actions: {} }).midgard)
  const report = await funding.sources(subwallet)
  assert.deepEqual([report.flow.traced, report.flow.unfollowed], [[subwallet], [attacker]])
  assert.deepEqual(heldOf(report, 'junk'), { shieldable: 0n, reasons: { unfollowed_subwallet: 1_000_000_000_000n } })
  assert.deepEqual(heldOf(report, 'rune'), { shieldable: 50n, reasons: {} })
  // Not tried again right away: the next reading does not wait for it.
  const reads = attackerReads
  await funding.sources(subwallet)
  assert.equal(attackerReads, reads)
})

test('checkpoints, restarts and followed sub-wallets: the accounting is the same however the history was read', async () => {
  const spending = thor(20, 32)
  const state = {
    height: 1_000,
    txs: [creation, { height: 11, events: [created(spending)] }, reserveFunding(20, spending, '500rune'), bankSend(21, carol, spending, '2000rune'),
      relayedSend(30, spending, subwallet, '1500rune')] as FakeTx[],
    balances: { [subwallet]: { rune: 1_500n }, [spending]: { rune: 1_000n } } as Record<string, Record<string, bigint>>,
    subwallets: [subwallet, spending],
  }
  const midgardState = { height: 1_000, actions: {} as Record<string, MidgardAction[]> }
  const verdictsNow = { [carol]: 'flagged' as Verdict }
  const live = fakeChain(state)
  const funding = reader(live.chain, fakeMidgard(midgardState).midgard)
  const first = await funding.sources(subwallet)
  assert.deepEqual(heldOf(first, 'rune', verdictsNow), { shieldable: 500n, reasons: { flagged_source: 1_000n } })
  // More history: dust from many unscreenable senders over two windows, and a further move.
  state.height = 30_000
  midgardState.height = 30_000
  for (let index = 0; index < 12; index++) {
    state.txs.push(bankSend(20_000 + index, thor(100 + index), subwallet, '1000rune'))
  }
  state.txs.push(relayedSend(29_000, spending, subwallet, '600rune'))
  state.balances[subwallet] = { rune: 1_500n + 12_000n + 600n }
  state.balances[spending] = { rune: 400n }
  const unscreenable: Record<string, Verdict> = { ...verdictsNow }
  for (let index = 0; index < 12; index++) unscreenable[thor(100 + index)] = 'unscreenable'
  const dust: DustPolicy = { maxCredit: 1_000n, maxPerWindow: 10_000n, windowBlocks: 14_400 }
  const incremental = await funding.sources(subwallet)
  // Only what came after the checkpoints, and their last blocks again, was read (both sub-wallets).
  assert(live.calls.search.slice(7).filter(query => !query.startsWith('tx.height='))
    .every(query => query.includes(`tx.height>${998 - INDEX_TRAIL_BLOCKS}`)))
  // A restarted node (no checkpoint) and a second reader agree exactly.
  const restarted = await reader(fakeChain(state).chain, fakeMidgard(midgardState).midgard).sources(subwallet)
  assert.deepEqual(settle(incremental, unscreenable, dust), settle(restarted, unscreenable, dust))
  // 12 unscreenable credits of 1,000 at heights 20,000..20,011 (one window): 10 ignored as dust, 2 held back;
  // the second move took 600, all of it flagged (the Spending account's 500 clean had moved before).
  assert.deepEqual(heldOf(incremental, 'rune', unscreenable, dust), {
    shieldable: 1_500n + 12_000n + 600n - 1_000n - 600n - 2_000n, reasons: { flagged_source: 1_600n, unscreenable_source: 2_000n },
  })
})

test('a payment into any THORNode module is a deposit into THORChain; a module paying names nobody', async () => {
  const stable = moduleAccount('stable_reserve')
  const txs: FakeTx[] = [creation, reserveFunding(20, subwallet, '100rune'), bankSend(21, carol, subwallet, '50rune'),
    // A bank send to the Stable Reserve (a module that accepts sends): value into THORChain, not a public payment.
    relayedSend(30, subwallet, stable, '120rune')]
  const paidBack: MidgardAction = { height: '40', type: 'withdraw', status: 'success',
    in: [{ address: stable, coins: [] }], out: [{ address: subwallet, coins: [{ asset: 'THOR.RUNE', amount: '5000' }], height: '40' }] }
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 5_030n } } }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [paidBack] } }).midgard).sources(subwallet)
  const debit = report.flow.events.find(event => event.kind === 'transfer' && event.to === stable)
  assert.equal(debit?.kind === 'transfer' ? debit.debit?.kind : undefined, 'thorchain')
  // Clean-first: the 120 took all 100 clean and 20 of Carol's; the module's payout names nobody.
  assert.deepEqual(heldOf(report, 'rune', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 30n, unattributed_source: 5_000n } })
  // The module paying inside the sub-wallet's own message instead (a redemption in the same
  // transaction): screened like a credit, and a product's payment for the conversion share (a sixth).
  const redeem: FakeTx = { height: 31, events: [
    message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), transfer(subwallet, stable, '7000usdc', 0), signedBy(relayer),
  ] }
  const inTx = await reader(fakeChain({ txs: [...txs, redeem], balances: { [subwallet]: { rune: 30n, usdc: 7_000n } } }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  const paid = inTx.flow.events.find(event => event.kind === 'transfer' && event.from === stable)
  assert.deepEqual(paid?.kind === 'transfer' ? paid.credit : undefined,
    { kind: 'external', sources: [{ address: stable, chain: 'THOR' }], via: [], product: stable })
  assert.deepEqual(heldOf(inTx, 'usdc'), { shieldable: 7_000n, reasons: {} })
  assert.deepEqual(heldOf(inTx, 'usdc', { [carol]: 'flagged' }), { shieldable: 5_833n, reasons: { converted_held_back: 1_167n } })
})

test('a call\'s fees are payments out (held-back value first, no conversion); a shield is not', async () => {
  const collector = thor(33, 32)
  const wasm = (contract: string, action: string, index: number): TxEvent =>
    ({ type: 'wasm', attributes: attrs([['_contract_address', contract], ['action', action]], index) })
  // The user swaps its whole clean part on FIN; the plan then pays the fee collector (a DAO
  // contract that does not run), the node's share to the proxy, and the relayer.
  const call: FakeTx = { height: 30, events: [
    message(EXECUTE, relayer, 0), execute(proxy, 0), wasm(proxy, 'call_subwallet', 0), execute(subwallet, 0),
    execute(fin, 0), transfer(fin, subwallet, '1000rune', 0), transfer(subwallet, fin, '900btc-btc', 0),
    transfer(collector, subwallet, '8rune', 0), transfer(proxy, subwallet, '2rune', 0), transfer(relayer, subwallet, '1rune', 0),
    signedBy(relayer),
  ] }
  const txs: FakeTx[] = [creation, reserveFunding(20, subwallet, '1000rune'), bankSend(21, carol, subwallet, '50rune'), call]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 39n, 'btc-btc': 900n } } }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  const kinds = report.flow.events.flatMap(event => (event.kind === 'transfer' && event.from === subwallet ? [[event.to, event.debit?.kind]] : []))
  assert.deepEqual(kinds, [[fin, 'contract'], [collector, 'public'], [proxy, 'public'], [relayer, 'public']])
  // The fees (11) came out of Carol's 50: 39 held back; FIN's output is clean (no conversion).
  assert.deepEqual(heldOf(report, 'rune', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 39n } })
  assert.deepEqual(heldOf(report, 'btc-btc', { [carol]: 'flagged' }), { shieldable: 900n, reasons: {} })
  // A shield's payment to the proxy uses clean value only.
  const shield: FakeTx = { height: 40, events: [
    message(EXECUTE, relayer, 0), execute(proxy, 0), wasm(proxy, 'shield_from_subwallet', 0), execute(subwallet, 0),
    transfer(proxy, subwallet, '500btc-btc', 0), signedBy(relayer),
  ] }
  const shielded = await reader(fakeChain({ txs: [...txs, shield], balances: { [subwallet]: { rune: 39n, 'btc-btc': 400n } } }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  const toProxy = shielded.flow.events.flatMap(event => (event.kind === 'transfer' && event.from === subwallet && event.to === proxy ? [event.debit?.kind] : []))
  assert.deepEqual(toProxy, ['public', 'reserve'])
  assert.deepEqual(heldOf(shielded, 'btc-btc', { [carol]: 'flagged' }), { shieldable: 400n, reasons: {} })
})

test('random histories of two sub-wallets: every checkpointed reading accounts exactly like a full one', async () => {
  const rnd = (seed: number) => () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648 }
  const spending = thor(20, 32)
  const people = [alice, carol, bob, thor(70)]
  const dust: DustPolicy = { maxCredit: 1_000n, maxPerWindow: 10_000n, windowBlocks: 100 }
  for (let seed = 1; seed <= 30; seed++) {
    const next = rnd(seed)
    const txs: FakeTx[] = [creation, { height: 11, events: [created(spending)] }]
    const balances: Record<string, Record<string, bigint>> = { [subwallet]: {}, [spending]: {} }
    const add = (address: string, amount: bigint) => { balances[address].rune = (balances[address].rune ?? 0n) + amount }
    const state = { height: 1_000, txs, balances, subwallets: [subwallet, spending] }
    const midgardState = { height: 1_000, actions: {} as Record<string, MidgardAction[]> }
    const live = reader(fakeChain(state).chain, fakeMidgard(midgardState).midgard)
    let height = 20
    for (let round = 0; round < 5; round++) {
      for (let step = 0; step < 8; step++) {
        height += 1 + Math.floor(next() * 30)
        const roll = next()
        const wallet = next() < 0.5 ? subwallet : spending
        const other = wallet === subwallet ? spending : subwallet
        const have = balances[wallet].rune ?? 0n
        const amount = BigInt(1 + Math.floor(next() * 900))
        const spend = amount > have ? have : amount
        if (roll < 0.35) { txs.push(bankSend(height, people[Math.floor(next() * people.length)], wallet, `${amount}rune`)); add(wallet, amount) }
        else if (roll < 0.55 || have === 0n) { txs.push(reserveFunding(height, wallet, `${amount}rune`)); add(wallet, amount) }
        else if (roll < 0.75) { txs.push(relayedSend(height, wallet, other, `${spend}rune`)); add(wallet, -spend); add(other, spend) }
        else { txs.push(relayedSend(height, wallet, bob, `${spend}rune`)); add(wallet, -spend) }
      }
      state.height = height + 3
      midgardState.height = height + 3
      height = state.height // later transactions land in later blocks
      const incremental = await live.sources(subwallet)
      const full = await reader(fakeChain(state).chain, fakeMidgard(midgardState).midgard).sources(subwallet)
      for (const flagged of [{}, { [alice]: 'flagged' as Verdict }, { [carol]: 'unscreenable' as Verdict, [thor(70)]: 'flagged' as Verdict }]) {
        assert.deepEqual(settle(incremental, flagged, dust), settle(full, flagged, dust), `seed ${seed} round ${round}`)
      }
    }
  }
})

test('event, coin and Midgard asset parsing', () => {
  assert.equal(moduleAccount('asgard'), 'thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0')
  assert.equal(moduleAccount('reserve'), 'thor1dheycdevq39qlkxs2a6wuuzyn4aqxhve4qxtxt')
  assert.deepEqual(parseEventCoins('100rune,5x/ruji,7btc-btc'), [
    { denom: 'rune', amount: 100n }, { denom: 'x/ruji', amount: 5n }, { denom: 'btc-btc', amount: 7n },
  ])
  assert.deepEqual(parseEventCoins(''), [])
  assert.throws(() => parseEventCoins('rune'), FundingSourcesUnavailableError)
  assert.throws(() => parseEventCoins('-5rune'), FundingSourcesUnavailableError)
  // Several transfers in one event (older layouts) pair in order; a dangling attribute is an error.
  const parsed = parseIndexedTx([{ type: 'transfer', attributes: attrs([['recipient', alice], ['sender', carol], ['amount', '1rune'],
    ['recipient', carol], ['sender', alice], ['amount', '2rune']]) }])
  assert.deepEqual(parsed.transfers.map(item => [item.recipient, item.sender, item.coins[0].amount]), [[alice, carol, 1n], [carol, alice, 2n]])
  assert.throws(() => parseIndexedTx([{ type: 'transfer', attributes: attrs([['recipient', alice], ['sender', carol]]) }]), FundingSourcesUnavailableError)
  assert.deepEqual(midgardAssetDenoms('THOR.RUNE'), ['rune'])
  assert.deepEqual(midgardAssetDenoms('BTC-BTC'), ['btc-btc'])
  assert.deepEqual(midgardAssetDenoms('ETH-USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'), ['eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'])
  assert.deepEqual(midgardAssetDenoms('BTC/BTC'), ['btc/btc'])
  assert.deepEqual(midgardAssetDenoms('THOR.TCY'), ['tcy', 'x/tcy', 'thor.tcy'])
  // Open-all N12: a THORChain token none of THORNode's named ones is `thor.<symbol>` in the bank (the proxy's and THORNode's form).
  assert.deepEqual(midgardAssetDenoms('THOR.FOO'), ['foo', 'x/foo', 'thor.foo'])
  assert.deepEqual(midgardAssetDenoms('BTC~BTC'), [])
  assert.deepEqual(midgardAssetDenoms('BTC.BTC'), [])
  assert.equal(midgardAssetChain('BTC.BTC'), 'BTC')
  assert.equal(midgardAssetChain('ETH~USDC-0XA0B8'), 'ETH')
  assert.equal(midgardAssetChain('rune'), undefined)
})

test('Midgard client: health, actions, and strict parsing', async () => {
  const requests: string[] = []
  const responses: Record<string, unknown> = {
    '/v2/health': { database: true, inSync: true, lastAggregated: { height: 27994430, timestamp: 1 } },
    [`/v2/actions?address=${subwallet}&limit=50`]: { actions: [swap(20, { address: btcSender, asset: 'BTC.BTC', amount: '1' },
      { address: subwallet, asset: 'BTC-BTC', amount: '1' })], meta: { nextPageToken: '279944169000000005' } },
    [`/v2/actions?address=${subwallet}&limit=50&nextPageToken=279944169000000005`]: { actions: [], meta: { nextPageToken: '' } },
  }
  const client = createMidgardClient({ url: 'https://midgard.example/', fetchImpl: async input => {
    const path = String(input).replace('https://midgard.example', '')
    requests.push(path)
    return path in responses ? new Response(JSON.stringify(responses[path]), { status: 200 }) : new Response('nope', { status: 404 })
  } })
  assert.equal(await client.height(), 27994430)
  const first = await client.actions(subwallet)
  assert.equal(first.actions.length, 1)
  assert.equal(first.actions[0].out[1].height, null)
  assert.equal(first.nextPageToken, '279944169000000005')
  assert.deepEqual(await client.actions(subwallet, first.nextPageToken), { actions: [] })
  await assert.rejects(client.actions(thor(99)), FundingSourcesUnavailableError)
  const outOfSync = createMidgardClient({ url: 'https://midgard.example', fetchImpl: async () => new Response(JSON.stringify({ inSync: false }), { status: 200 }) })
  assert.equal(await outOfSync.height(), undefined)
  const malformed = createMidgardClient({ url: 'https://midgard.example', fetchImpl: async () => new Response(JSON.stringify({ actions: [{ type: 'swap' }] }), { status: 200 }) })
  await assert.rejects(malformed.actions(subwallet), FundingSourcesUnavailableError)
  assert.equal(parseMidgardUrl('https://gateway.liquify.com/chain/thorchain_midgard/'), 'https://gateway.liquify.com/chain/thorchain_midgard')
  for (const bad of ['http://midgard.example', 'https://a:b@midgard.example', 'https://midgard.example/?x=1', 'midgard']) {
    assert.throws(() => parseMidgardUrl(bad), /MIDGARD_URL/)
  }
})

test('a payment to an address that becomes a sub-wallet later counts clean-first in both readings (audit)', async () => {
  // Sub-wallet A holds 1000 from the Reserve and 1000 from Carol (flagged), and pays 1000 to the
  // proxy's predictable address of a sub-wallet B its owner creates only afterwards.
  const later = thor(40, 32)
  const wasm = (contract: string, action: string, index: number): TxEvent =>
    ({ type: 'wasm', attributes: attrs([['_contract_address', contract], ['action', action]], index) })
  const early: FakeTx[] = [creation, reserveFunding(20, subwallet, '1000rune'), bankSend(21, carol, subwallet, '1000rune'),
    relayedSend(30, subwallet, later, '1000rune')]
  const debitTo = (report: FundingReport, to: string) => report.flow.events.flatMap(event =>
    (event.kind === 'transfer' && event.from === subwallet && event.to === to ? [event.debit?.kind] : []))
  // A's reading while nothing exists at B's address: the payment took A's clean value, never the flagged.
  const first = await reader(fakeChain({ txs: early, balances: { [subwallet]: { rune: 1_000n } }, uncreated: [later] }).chain,
    fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(debitTo(first, later), ['subwallet'])
  assert.deepEqual(heldOf(first, 'rune', { [carol]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 1_000n } })
  // B is created at that address; its reading traces A and sees the same transfer as a move.
  const shield: FakeTx = { height: 40, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), wasm(proxy, 'shield_from_subwallet', 0),
    execute(subwallet, 0), transfer(proxy, subwallet, '1000rune', 0), signedBy(relayer)] }
  const second = await reader(fakeChain({ txs: [...early, shield, { height: 50, events: [created(later)] }],
    balances: { [subwallet]: {}, [later]: { rune: 1_000n } }, subwallets: [subwallet, later] }).chain,
  fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(later)
  assert.deepEqual(debitTo(second, later), ['move'])
  assert.deepEqual(heldOf(second, 'rune', { [carol]: 'flagged' }), { shieldable: 1_000n, reasons: {} })
  // Together at most the 1000 of clean inflow, not 2000: A's reading no longer frees the flagged 1000.
  const shieldable = (report: FundingReport) => settle(report, { [carol]: 'flagged' }).coins.get('rune')!.shieldable
  assert(shieldable(first) + shieldable(second) <= 1_000n)
  // A contract someone else created and paid without running stays a public payment (held-back value first).
  const foreign = thor(41, 32)
  const paidForeign = await reader(fakeChain({ txs: [...early.slice(0, 3), relayedSend(30, subwallet, foreign, '1000rune')],
    balances: { [subwallet]: { rune: 1_000n } } }).chain, fakeMidgard({ height: 1_000, actions: {} }).midgard).sources(subwallet)
  assert.deepEqual(debitTo(paidForeign, foreign), ['public'])
  assert.deepEqual(heldOf(paidForeign, 'rune', { [carol]: 'flagged' }), { shieldable: 1_000n, reasons: {} })
})

// --- one tracing RPC: its index must reach the reading, re-read its trailing blocks, and hold what Midgard lists (audit) ---

test('audit: a reading needs the tracing RPC\'s indexes to reach its height', async () => {
  const { midgard } = fakeMidgard({ height: 1_000, actions: {} })
  const index = (error: unknown) => error instanceof FundingSourcesUnavailableError && error.reason === 'index_incomplete'
  // The block at the reading height holds a transaction the transaction index does not yet.
  await assert.rejects(reader(fakeChain({ txs: [creation], balances: {}, unindexed: { 998: 1 } }).chain, midgard).sources(subwallet), index)
  // The block-event index does not hold the reading height's block.
  const base = fakeChain({ txs: [creation], balances: {} }).chain
  const lagging: FundingChain = { ...base, blockSearch: async (query, page, perPage) =>
    (query === 'block.height=998' ? { totalCount: 0, heights: [] } : base.blockSearch(query, page, perPage)) }
  await assert.rejects(reader(lagging, midgard).sources(subwallet), index)
  assert.equal((await reader(fakeChain({ txs: [creation], balances: {} }).chain, midgard).sources(subwallet)).height, 998)
})

test('audit: history an index missed in a checkpoint\'s last blocks is read at the next reading, never kept out for good', async () => {
  // Alice (clean) pays 100 at block 15; Carol (flagged) pays 100 at block 990, and a shield of 100
  // (clean value first) follows at 995: honestly, the 100 left are Carol's.
  const shieldTx: FakeTx = { height: 995, events: [message(EXECUTE, relayer, 0), execute(proxy, 0),
    { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'shield_from_subwallet']], 0) },
    execute(subwallet, 0), transfer(proxy, subwallet, '100rune', 0), signedBy(relayer)] }
  const pair: FakeTx[] = [bankSend(990, carol, subwallet, '100rune'), shieldTx]
  const state = { height: 1_000, txs: [creation, bankSend(15, alice, subwallet, '100rune')] as FakeTx[],
    balances: { [subwallet]: { rune: 100n } } as Record<string, Record<string, bigint>> }
  const midgardState = { height: 1_000, actions: {} as Record<string, MidgardAction[]> }
  const funding = reader(fakeChain(state).chain, fakeMidgard(midgardState).midgard)
  const flagged = { [carol]: 'flagged' as Verdict }
  // The index lags (or has a gap) just behind the reading: without the pair the balance still reconciles.
  assert.deepEqual(heldOf(await funding.sources(subwallet), 'rune', flagged), { shieldable: 100n, reasons: {} })
  // The index catches up; the next reading, from the checkpoint, reads its last blocks again and sees them.
  state.txs.push(...pair)
  state.height = 1_100
  midgardState.height = 1_100
  // Before the fix the checkpoint kept the omission: only blocks above 998 were read, and Carol's 100 stayed shieldable.
  assert.deepEqual(heldOf(await funding.sources(subwallet), 'rune', flagged), { shieldable: 0n, reasons: { flagged_source: 100n } })
})

test('audit: the sub-wallet\'s transactions Midgard lists must be in the index, with their sender', async () => {
  const hash = txId(0xa1)
  const send: MidgardAction = { height: '20', type: 'send', status: 'success',
    in: [{ address: alice, coins: [{ asset: 'THOR.RUNE', amount: '50' }], txID: hash }], out: [{ address: subwallet, coins: [{ asset: 'THOR.RUNE', amount: '50' }] }] }
  const read = (txs: FakeTx[], balance: bigint) => reader(fakeChain({ txs, balances: { [subwallet]: { rune: balance } } }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [send] } }).midgard).sources(subwallet)
  const index = (error: unknown) => error instanceof FundingSourcesUnavailableError && error.reason === 'index_incomplete'
  const credit = { ...bankSend(20, alice, subwallet, '50rune'), hash }
  assert.deepEqual(sourcesOf(await read([creation, credit], 50n)), [{ address: alice, chain: 'THOR' }])
  // The index lacks it (an omitted flagged credit, cancelled by an omitted debit): unavailable, not a reading.
  await assert.rejects(read([creation], 0n), index)
  // The index names another sender for it (a relabeled credit): unavailable too.
  await assert.rejects(read([creation, { ...bankSend(20, carol, subwallet, '50rune'), hash }], 50n), index)
  // A failed send, or one that paid someone else, is nothing the index must hold.
  const elsewhere: MidgardAction = { ...send, out: [{ address: bob, coins: [{ asset: 'THOR.RUNE', amount: '50' }] }] }
  for (const action of [{ ...send, status: 'failed' }, elsewhere]) {
    await reader(fakeChain({ txs: [creation], balances: {} }).chain, fakeMidgard({ height: 1_000, actions: { [subwallet]: [action] } }).midgard)
      .sources(subwallet)
  }
})

// --- reading cost: budgets, streaming, linear evaluation (audit) --------------------------------

/** One transaction of `count` bank-send messages, each paying `to` one base unit. */
const manyPayments = (height: number, count: number, seed: number, to = subwallet, from = alice): FakeTx => ({
  height, hash: txId(seed),
  events: [...Array.from({ length: count }, (_, index) => [message('/cosmos.bank.v1beta1.MsgSend', from, index), transfer(to, from, '1rune', index)]).flat(),
    signedBy(from)],
})
const inSync = () => fakeMidgard({ height: 1_000, actions: {} }).midgard

test('audit: a reading stops at its event budget before the rest of the history is fetched; the next continues where it stopped', async () => {
  // 300 transactions of 20 payments each (41 events apiece): three pages of the credit query.
  const txs: FakeTx[] = [creation, ...Array.from({ length: 300 }, (_, index) => manyPayments(20 + index, 20, 1_000 + index))]
  const balances = { [subwallet]: { rune: 6_000n } }
  const tight = fakeChain({ txs, balances })
  const funding = reader(tight.chain, inSync(), { limits: { readingEvents: 1_000 } })
  const creditPages = (queries: string[]) => queries.filter(query => query.startsWith(`transfer.recipient='${subwallet}'`)).length
  // In progress, never a history too long (pass D's budget made that cheap to cause: owner's decision, resume).
  await assert.rejects(funding.sources(subwallet), (error: unknown) => error instanceof FundingSourcesInProgressError &&
    !(error instanceof FundingSourcesTooManyError))
  assert.equal(creditPages(tight.calls.search), 1, 'stopped within the first page: the other two were not fetched')
  // Every reading reads on from where the last stopped (24 transactions a reading here), and none is remembered as failed.
  let readings = 1
  let report: FundingReport | undefined
  while (!report) {
    readings++
    assert(readings <= 20, 'every reading makes progress')
    report = await funding.sources(subwallet).catch(error => {
      if (!(error instanceof FundingSourcesInProgressError)) throw error
      return undefined
    })
  }
  assert(readings >= 12, `${readings} readings`)
  assert.equal(report.flow.events.length, 6_000)
  // It accounts exactly like one reading within the budget.
  const roomy = fakeChain({ txs, balances })
  const whole = await reader(roomy.chain, inSync()).sources(subwallet)
  assert.equal(creditPages(roomy.calls.search), 3)
  assert.deepEqual(settle(report, { [alice]: 'flagged' }), settle(whole, { [alice]: 'flagged' }))
  // The byte budget stops a reading the same way.
  await assert.rejects(reader(fakeChain({ txs, balances }).chain, inSync(), { limits: { readingBytes: 20_000 } }).sources(subwallet),
    FundingSourcesInProgressError)
})

test('audit: a transaction or block beyond the caps is never parsed: what it paid is withheld (held back) and the reading continues', async () => {
  const limits = { messages: 5, transfers: 10, blockEvents: 50 }
  const read = (txs: FakeTx[], balance: bigint, blocks?: Record<number, TxEvent[]>) =>
    reader(fakeChain({ txs: [creation, reserveFunding(15, subwallet, '1000rune'), ...txs, bankSend(40, carol, subwallet, '3rune')],
      balances: { [subwallet]: { rune: 1_003n + balance } }, ...(blocks ? { blocks } : {}) }).chain, inSync(), { limits })
      .sources(subwallet)
  // Within the caps: parsed and screened as before (Alice's five payments).
  assert.deepEqual(heldOf(await read([manyPayments(20, 5, 1)], 5n), 'rune', { [alice]: 'flagged' }),
    { shieldable: 1_003n, reasons: { flagged_source: 5n } })
  // Six messages in one transaction: its six payments are summed and withheld, whoever sent them; the Reserve
  // funding and Carol's later payment are read and screened as ever (it used to refuse the whole history).
  const beyond = await read([manyPayments(20, 6, 2)], 6n)
  assert.deepEqual(heldOf(beyond, 'rune'), { shieldable: 1_003n, reasons: { unattributed_source: 6n } })
  assert.deepEqual(heldOf(beyond, 'rune', { [carol]: 'flagged' }), { shieldable: 1_000n, reasons: { flagged_source: 3n, unattributed_source: 6n } })
  const payout = (count: number): FakeTx => ({ height: 20, hash: txId(3), events: [message(EXECUTE, alice, 0), execute(fin, 0),
    ...Array.from({ length: count }, () => transfer(subwallet, fin, '1rune', 0))] })
  assert.deepEqual(heldOf(await read([payout(10)], 10n), 'rune'), { shieldable: 1_013n, reasons: {} })
  assert.deepEqual(heldOf(await read([payout(11)], 11n), 'rune'), { shieldable: 1_003n, reasons: { unattributed_source: 11n } },
    'eleven transfers in one message')
  // A block with more own events than the cap: the same.
  const filler = (count: number) => Array.from({ length: count }, (_, index) => ({ type: 'fee', attributes: attrs([['mode', 'EndBlock'], ['n', String(index)]]) }))
  assert.deepEqual(heldOf(await read([], 1n, { 30: [...filler(49), blockTransfer(subwallet, asgard, '1rune')] }), 'rune'),
    { shieldable: 1_003n, reasons: { unattributed_source: 1n } }, 'within the cap: an asgard payout names nobody anyway')
  assert.deepEqual(heldOf(await read([], 1n, { 30: [...filler(50), blockTransfer(subwallet, alice, '1rune')] }), 'rune'),
    { shieldable: 1_003n, reasons: { unattributed_source: 1n } }, 'beyond the cap: withheld')
  // What the sub-wallet paid in such a transaction (only its own action can) is a conversion into THORChain.
  const ownBeyond: FakeTx = { height: 25, hash: txId(9), events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0),
    ...Array.from({ length: 11 }, () => transfer(fin, subwallet, '10rune', 0)), signedBy(relayer)] }
  const spent = await read([ownBeyond], -110n)
  const debit = spent.flow.events.find(event => event.kind === 'transfer' && event.from === subwallet)
  assert.deepEqual(debit?.kind === 'transfer' ? [debit.debit?.kind, debit.coins] : undefined, ['thorchain', [{ denom: 'rune', amount: 110n }]])
  assert.deepEqual(heldOf(spent, 'rune'), { shieldable: 893n, reasons: {} })
})

test('audit: a followed sub-wallet beyond the reading\'s budget is held back, and not marked unreadable for other readings', async () => {
  const heavy = thor(21, 32)
  // Its own history is long in events (40 transactions of 20 payments), then it pays the shielded one.
  const txs: FakeTx[] = [creation, { height: 11, events: [created(heavy)] }, reserveFunding(15, heavy, '1000rune'),
    ...Array.from({ length: 40 }, (_, index) => manyPayments(20 + index, 20, 2_000 + index, heavy, bob)),
    relayedSend(80, heavy, subwallet, '10rune')]
  const { chain, calls } = fakeChain({ txs, balances: { [subwallet]: { rune: 10n }, [heavy]: { rune: 1_790n } }, subwallets: [subwallet, heavy] })
  const funding = reader(chain, inSync(), { limits: { readingEvents: 500 } })
  const heavyReads = () => calls.search.filter(query => query.startsWith(`transfer.recipient='${heavy}'`)).length
  const first = await funding.sources(subwallet)
  assert.deepEqual(first.flow.unfollowed, [heavy])
  assert.deepEqual(heldOf(first, 'rune'), { shieldable: 0n, reasons: { unfollowed_subwallet: 10n } })
  const before = heavyReads()
  assert(before >= 1)
  // The budget was this reading's, not the sub-wallet's fault: the next reading tries it again.
  await funding.sources(subwallet)
  assert(heavyReads() > before, 'not skipped for ten minutes like a history that cannot be read')
})

test('audit: a failed full reading of the shielded sub-wallet is answered again for a while, not read again at once', async () => {
  let now = 1_000_000
  // A balance of more than 1,000 denominations cannot be read in part: a history too long (a real failure).
  const denominations = Object.fromEntries(Array.from({ length: 1_001 }, (_, index) => [`t${index}`, 0n]))
  const tooLong = fakeChain({ txs: [creation], balances: { [subwallet]: denominations } })
  const funding = reader(tooLong.chain, inSync(), { clock: () => now })
  await assert.rejects(funding.sources(subwallet), FundingSourcesTooManyError)
  const after = tooLong.calls.search.length
  await assert.rejects(funding.sources(subwallet), FundingSourcesTooManyError)
  assert.equal(tooLong.calls.search.length, after, 'the same answer, nothing read again')
  now += 10 * 60_000 + 1
  await assert.rejects(funding.sources(subwallet), FundingSourcesTooManyError)
  assert(tooLong.calls.search.length > after, 'read again after ten minutes')
  // A reading that stopped at its budget is no failure: the next one reads on at once (owner's decision).
  const long = fakeChain({ txs: [creation, ...Array.from({ length: 150 }, (_, index) => bankSend(20 + index, alice, subwallet, '1rune'))],
    balances: { [subwallet]: { rune: 150n } } })
  const resumed = reader(long.chain, inSync(), { clock: () => now, maxTransactions: 100 })
  await assert.rejects(resumed.sources(subwallet), FundingSourcesInProgressError)
  const stopped = long.calls.search.length
  assert.equal((await resumed.sources(subwallet)).flow.events.length, 150)
  assert(long.calls.search.length > stopped, 'not answered from a failure memory')
  // A read that failed on the RPC's side is answered again for a minute only.
  let down = true
  const base = fakeChain({ txs: [creation], balances: {} })
  const flaky: FundingChain = { ...base.chain, balances: async (address, height) => {
    if (down) throw new Error('Bad status on response: 503')
    return base.chain.balances(address, height)
  } }
  const later = reader(flaky, inSync(), { clock: () => now })
  await assert.rejects(later.sources(subwallet), FundingSourcesUnavailableError)
  down = false
  const searched = base.calls.search.length
  await assert.rejects(later.sources(subwallet), FundingSourcesUnavailableError)
  assert.equal(base.calls.search.length, searched)
  now += 60_001
  await later.sources(subwallet)
})

test('audit: checkpoints count the scopes they keep against their bound, not only transfers', async () => {
  const other = thor(22, 32)
  // One credit in a message forty accounts signed: one transfer, and a scope of forty signers kept with it.
  const crowded: FakeTx = { height: 20, hash: txId(901), events: [...Array.from({ length: 40 }, (_, index) => bankSender(thor(130 + index), 0)),
    message('/cosmos.bank.v1beta1.MsgSend', alice, 0), transfer(subwallet, alice, '5rune', 0)] }
  const state = {
    height: 1_000, subwallets: [subwallet, other],
    txs: [creation, { height: 12, events: [created(other)] }, crowded, bankSend(21, bob, other, '1rune')] as FakeTx[],
    balances: { [subwallet]: { rune: 5n }, [other]: { rune: 1n } } as Record<string, Record<string, bigint>>,
  }
  const { chain, calls } = fakeChain(state)
  const midgardState = { height: 1_000, actions: {} as Record<string, MidgardAction[]> }
  // Room for the crowded history's one transfer many times over, but not for its scope and another checkpoint.
  const funding = reader(chain, fakeMidgard(midgardState).midgard, { maxCheckpointEvents: 30 })
  await funding.sources(subwallet)
  await funding.sources(other)
  state.height = 1_010
  midgardState.height = 1_010
  const before = calls.search.length
  await funding.sources(subwallet)
  const reread = calls.search.slice(before).filter(query => query.startsWith(`transfer.recipient='${subwallet}'`))
  assert.deepEqual(reread, [`transfer.recipient='${subwallet}' AND tx.height<=1008`], 'its checkpoint was evicted: read in full')
})

test('audit: pages must be full until the last, never longer than asked, with one total', async () => {
  const txs: FakeTx[] = [creation, ...Array.from({ length: 150 }, (_, index) => bankSend(20 + index, thor(40 + (index % 30)), subwallet, '1rune'))]
  const { chain } = fakeChain({ txs, balances: { [subwallet]: { rune: 150n } } })
  const credits = (query: string) => query.startsWith(`transfer.recipient='${subwallet}'`)
  const variant = (change: (page: Awaited<ReturnType<FundingChain['search']>>, pageNumber: number) => Awaited<ReturnType<FundingChain['search']>>): FundingChain => ({
    ...chain,
    search: async (query, page, perPage) => {
      const answer = await chain.search(query, page, perPage)
      return credits(query) ? change(answer, page) : answer
    },
  })
  await reader(chain, inSync()).sources(subwallet)
  for (const [label, change] of [
    ['a short page before the end', (answer: Awaited<ReturnType<FundingChain['search']>>, page: number) => (page === 1 ? { ...answer, txs: answer.txs.slice(0, 99) } : answer)],
    ['a page longer than asked', (answer: Awaited<ReturnType<FundingChain['search']>>, page: number) => (page === 1 ? { ...answer, txs: [...answer.txs, answer.txs[0]] } : answer)],
    ['a total that changes between pages', (answer: Awaited<ReturnType<FundingChain['search']>>, page: number) => (page === 2 ? { ...answer, totalCount: 151 } : answer)],
  ] as const) {
    await assert.rejects(reader(variant(change), inSync()).sources(subwallet), FundingSourcesUnavailableError, label)
  }
})

test('audit: a long reading gives the event loop turns (relays and node duties are not stalled)', async () => {
  const txs: FakeTx[] = [creation, ...Array.from({ length: 10 }, (_, index) => manyPayments(20 + index, 200, 3_000 + index))]
  const { chain } = fakeChain({ txs, balances: { [subwallet]: { rune: 2_000n } } })
  let turns = 0
  let running = true
  const tick = () => { turns++; if (running) setImmediate(tick) }
  setImmediate(tick)
  await reader(chain, inSync()).sources(subwallet)
  running = false
  assert(turns >= 10, `the event loop ran ${turns} times during the reading`)
})

test('audit: reading grows linearly with messages per transaction and with events per block (a ratio, not wall time)', async () => {
  // This process's CPU time (other test processes do not count), the least of several runs, small and
  // large taken in turns so both see the same conditions.
  const cpu = async (chain: FundingChain) => {
    const started = process.cpuUsage()
    await reader(chain, inSync(), { limits: { messages: 10_000, transfers: 10_000 } }).sources(subwallet)
    const used = process.cpuUsage(started)
    return used.user + used.system
  }
  const ratio = async (small: () => FundingChain, large: () => FundingChain) => {
    await cpu(small())
    await cpu(large())
    let least = { small: Infinity, large: Infinity }
    for (let run = 0; run < 7; run++) {
      least = { small: Math.min(least.small, await cpu(small())), large: Math.min(least.large, await cpu(large())) }
    }
    return least.large / least.small
  }
  // Under load (a parallel build on the same machine) one measurement of the large case can still come out high: the
  // run of 2026-10-21 for node-hops 04c3e18 failed here once and passed alone. A linear reader gets under the bound in one of
  // three tries; a quadratic one never does (its least ratio stays at 16 and more), so the retry does not weaken the check.
  const BOUND = 12
  const settled = async (small: () => FundingChain, large: () => FundingChain) => {
    let best = Infinity
    for (let attempt = 0; attempt < 3 && best >= BOUND; attempt++) best = Math.min(best, await ratio(small, large))
    return best
  }
  // Eight times the size costs about eight times the work now; the quadratic terms made it 16 to 30
  // times already at smaller sizes (measured on the previous reader: 16x and 29x).
  // One transaction whose messages all pay the sub-wallet (scopeOf once rebuilt every message key per transfer).
  const payments = (count: number) => () => fakeChain({
    txs: [creation, manyPayments(20, count, 5_000)],
    balances: { [subwallet]: { rune: BigInt(count) } },
  }).chain
  const messages = await settled(payments(1_000), payments(8_000))
  assert(messages < BOUND, `eight times the messages cost ${messages.toFixed(1)} times the work (quadratic: 16 and more)`)
  // Five blocks whose own events are half BeginBlock (the split once filtered with Array.includes).
  const blocks = (count: number) => () => fakeChain({
    txs: [creation], balances: { [subwallet]: { rune: 5n } },
    blocks: Object.fromEntries(Array.from({ length: 5 }, (_, block) => [30 + block, [
      ...Array.from({ length: count }, (_, index) => ({ type: 'fee', attributes: attrs([['mode', index % 2 ? 'EndBlock' : 'BeginBlock'], ['n', String(index)]]) })),
      blockTransfer(subwallet, asgard, '1rune'),
    ]])),
  }).chain
  const events = await settled(blocks(4_000), blocks(32_000))
  assert(events < BOUND, `eight times the block events cost ${events.toFixed(1)} times the work (quadratic: 29 and more)`)
})

test('audit: producer answers are capped while they stream in: Midgard, and the tracing RPC', async () => {
  // A body larger than the cap, without Content-Length: refused after about the cap, the rest never read.
  let pulled = 0
  const chunk = new Uint8Array(1_048_576).fill(32)
  const endless = () => new Response(new ReadableStream({ pull(controller) { pulled++; controller.enqueue(chunk) } }), { status: 200 })
  const midgard = createMidgardClient({ url: 'https://midgard.example', fetchImpl: async () => endless() })
  await assert.rejects(midgard.actions(subwallet), FundingSourcesUnavailableError)
  assert(pulled <= 6, `read ${pulled} MiB of an endless body`)
  // An announced length above the cap is refused before anything is read.
  pulled = 0
  const announced = createMidgardClient({ url: 'https://midgard.example', fetchImpl: async () => {
    const response = endless()
    return new Response(response.body, { status: 200, headers: { 'content-length': String(64 * 1_048_576) } })
  } })
  await assert.rejects(announced.height(), FundingSourcesUnavailableError)
  assert(pulled <= 1)
  // The tracing RPC: every JSON-RPC answer is capped too, and must answer the request it was sent.
  const answer = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200 })
  const request = { jsonrpc: '2.0' as const, id: 7, method: 'status', params: {} }
  const ok = cappedRpcClient('https://rpc.example', { maxBytes: 1_000, timeoutMs: 1_000,
    fetchImpl: answer({ jsonrpc: '2.0', id: 7, result: { fine: true } }) })
  assert.deepEqual((await ok.execute(request)).result, { fine: true })
  const huge = cappedRpcClient('https://rpc.example', { maxBytes: 1_000, timeoutMs: 1_000,
    fetchImpl: answer({ jsonrpc: '2.0', id: 7, result: 'x'.repeat(2_000) }) })
  await assert.rejects(huge.execute(request), (error: unknown) => error instanceof FundingSourcesAnswerTooLargeError && error instanceof FundingSourcesTooManyError)
  const streamed = cappedRpcClient('https://rpc.example', { maxBytes: 3 * 1_048_576, timeoutMs: 1_000, fetchImpl: async () => { pulled = 0; return endless() } })
  await assert.rejects(streamed.execute(request), FundingSourcesAnswerTooLargeError)
  assert(pulled <= 5)
  for (const body of [{ jsonrpc: '2.0', id: 8, result: {} }, { id: 7, result: {} }, { jsonrpc: '2.0', id: 7, error: { code: -32603 } }]) {
    await assert.rejects(cappedRpcClient('https://rpc.example', { maxBytes: 1_000, timeoutMs: 1_000, fetchImpl: answer(body) }).execute(request))
  }
  await assert.rejects(cappedRpcClient('https://rpc.example', { maxBytes: 1_000, timeoutMs: 1_000,
    fetchImpl: async () => new Response('busy', { status: 503 }) }).execute(request), /Bad status on response: 503/)
})

// --- exec memos: a contract THORNode ran for a Layer-1 sender pays a sub-wallet (exec-memo hunter) ----

test('exec memo: a protocol credit paid by what the minted secured asset funded is that Layer-1 sender\'s, screened on its chain', async () => {
  const validator = thor(40)
  const mapped = thor(77)
  const deposit = (account: string, sender: string, index = 0): TxEvent => ({ type: 'secured_asset_deposit', attributes: attrs([['amount', '1000'],
    ['asset', 'BTC.BTC'], ['rune_address', account], ['asset_address', sender], ['tx_id', txId(50)]], index) })
  // THORNode mints the secured asset to the sender's mapped account, which runs the contract with it; the contract pays the sub-wallet.
  const execMemo = (extra: TxEvent[] = []): FakeTx => ({ height: 50, hash: txId(500), events: [
    message('/types.MsgObservedTxQuorum', validator, 0), deposit(mapped, btcSender), transfer(mapped, moduleAccount('thorchain'), '1000btc-btc', 0),
    transfer(fin, mapped, '1000btc-btc', 0), execute(fin, 0), transfer(subwallet, fin, '990btc-btc', 0), ...extra, signedBy(validator)] })
  const read = (tx: FakeTx) => reader(fakeChain({ txs: [creation, tx], balances: { [subwallet]: { 'btc-btc': 990n } } }).chain, inSync())
    .sources(subwallet)
  const report = await read(execMemo())
  assert.deepEqual(sourcesOf(report), [{ address: btcSender, chain: 'BTC' }])
  assert.deepEqual(heldOf(report, 'btc-btc'), { shieldable: 990n, reasons: {} }, 'a clean Layer-1 sender: shieldable')
  assert.deepEqual(heldOf(report, 'btc-btc', { [`BTC:${btcSender}`]: 'flagged' }), { shieldable: 0n, reasons: { flagged_source: 990n } },
    'a listed Layer-1 sender is held back as flagged, from the index, without Midgard')
  // Two Layer-1 senders whose accounts both funded the payer name nobody (held back).
  const other = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'
  const twoSenders = execMemo([deposit(thor(78), other), transfer(fin, thor(78), '1btc-btc', 0)])
  assert.deepEqual(heldOf(await read(twoSenders), 'btc-btc'), { shieldable: 0n, reasons: { unattributed_source: 990n } })
  // A payout in the same observation that the minted asset did not fund (batched inbounds) is not the depositor's.
  const unrelated: FakeTx = { height: 50, hash: txId(501), events: [message('/types.MsgObservedTxIn', validator, 0), deposit(mapped, btcSender),
    transfer(mapped, moduleAccount('thorchain'), '1000btc-btc', 0), transfer(subwallet, asgard, '990btc-btc', 0), signedBy(validator)] }
  assert.deepEqual(heldOf(await read(unrelated), 'btc-btc'), { shieldable: 0n, reasons: { unattributed_source: 990n } })
})

test('audit: readings in flight share one process pool: beyond it a reading is busy (retry), never a history too long', async () => {
  const second = thor(23, 32)
  const txs: FakeTx[] = [creation, { height: 11, events: [created(second)] },
    ...Array.from({ length: 20 }, (_, index) => manyPayments(20 + index, 20, 4_000 + index)),
    ...Array.from({ length: 20 }, (_, index) => manyPayments(20 + index, 20, 4_100 + index, second))]
  const balances = { [subwallet]: { rune: 400n }, [second]: { rune: 400n } }
  // Each history is about 820 events: one fits the pool, two at once do not.
  const funding = reader(fakeChain({ txs, balances, subwallets: [subwallet, second] }).chain, inSync(),
    { limits: { processEvents: 1_200 } })
  const outcomes = await Promise.allSettled([funding.sources(subwallet), funding.sources(second)])
  const refused = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
  assert.equal(refused.length, 1, 'one of the two waits')
  assert(refused[0].reason instanceof FundingSourcesUnavailableError && refused[0].reason.reason === 'busy')
  assert(!(refused[0].reason instanceof FundingSourcesTooManyError))
  // The pool is given back when a reading ends, and a busy reading is not remembered as a failed history.
  await funding.sources(subwallet)
  await funding.sources(second)
})

// --- pass-D follow-up: history_too_long must not let a stranger block someone's shields ------------------------

/** Reads until the reading completes (each "in progress" answer continues it); fails if one makes no progress. */
const readToEnd = async (funding: ReturnType<typeof reader>, address: string, check: () => void = () => undefined, most = 30) => {
  for (let readings = 1; readings <= most; readings++) {
    const report = await funding.sources(address).catch(error => {
      if (!(error instanceof FundingSourcesInProgressError)) throw error
      return undefined
    })
    check()
    if (report) return { report, readings }
  }
  throw new Error(`no end after ${most} readings`)
}

test('owner decision: a flood of event-heavy payments past the budget is read over several readings; the Reserve funding stays shieldable and the retained state bounded', async () => {
  const mallory = thor(66)
  // The owner's Reserve funding, then 120 transactions of 20 one-unit payments each from a stranger (41 events apiece):
  // five times one reading's budget here, and about 12,000 retained entries if nothing were compacted.
  const flood = Array.from({ length: 120 }, (_, index) => manyPayments(30 + index, 20, 6_000 + index, subwallet, mallory))
  const txs: FakeTx[] = [creation, reserveFunding(20, subwallet, '1000000rune'), ...flood]
  const funding = reader(fakeChain({ txs, balances: { [subwallet]: { rune: 1_002_400n } } }).chain, inSync(),
    { limits: { readingEvents: 1_000 }, maxLedgerSize: 400 })
  const retained: number[] = []
  const { report, readings } = await readToEnd(funding, subwallet, () => { retained.push(funding.retained!(subwallet) ?? 0) })
  assert(readings >= 5 && readings <= 7, `${readings} readings`)
  assert(retained.every(size => size <= 400), `retained ${retained.join(',')}`)
  // Flagged or not, the stranger's payments are held back (flagged, or withheld where compacted); the owner's
  // Reserve funding is shieldable.
  const flagged = heldOf(report, 'rune', { [mallory]: 'flagged' })
  assert.equal(flagged.shieldable, 1_000_000n)
  assert.equal(Object.values(flagged.reasons).reduce((sum, value) => sum + value, 0n), 2_400n)
  assert(flagged.reasons.unattributed_source > 0n && flagged.reasons.flagged_source > 0n, JSON.stringify(flagged.reasons, (_key, value) => String(value)))
  assert(heldOf(report, 'rune').shieldable >= 1_000_000n)
  // The next reading reads on from the checkpoint and stays bounded too.
  await funding.sources(subwallet)
  assert(funding.retained!(subwallet)! <= 400)
})

test('owner decision: a page larger than the answer cap is read in smaller pages; one transaction alone beyond it is skipped and held back', async () => {
  const txs: FakeTx[] = [creation, ...Array.from({ length: 60 }, (_, index) => bankSend(20 + index, alice, subwallet, '1rune'))]
  const base = fakeChain({ txs, balances: { [subwallet]: { rune: 60n } } })
  const sizes: number[] = []
  const capped: FundingChain = { ...base.chain, search: async (query, page, perPage) => {
    if (query.startsWith('transfer.recipient=')) {
      sizes.push(perPage)
      if (perPage > 25) throw new FundingSourcesAnswerTooLargeError()
    }
    return base.chain.search(query, page, perPage)
  } }
  const report = await reader(capped, inSync()).sources(subwallet)
  assert.equal(report.flow.events.length, 60)
  assert.deepEqual(sizes, [100, 50, 25, 25, 25])
  // The third payment's own answer is beyond the cap: it is never received; what it paid shows in the balance
  // reconciliation as value nothing explains (held back), and the reading goes on.
  const oneTooLarge: FundingChain = { ...base.chain, search: async (query, page, perPage) => {
    if (query.startsWith('transfer.recipient=') && (page - 1) * perPage <= 2 && 2 < page * perPage) throw new FundingSourcesAnswerTooLargeError()
    return base.chain.search(query, page, perPage)
  } }
  const skipped = await reader(oneTooLarge, inSync()).sources(subwallet)
  assert.equal(skipped.flow.events.filter(event => event.kind === 'transfer').length, 59)
  assert.deepEqual(heldOf(skipped, 'rune'), { shieldable: 59n, reasons: { unattributed_source: 1n } })
})

test('owner decision: a compacted credit from a traced sub-wallet is withheld once, never also replayed as a move', async () => {
  const spending = thor(20, 32)
  const mallory = thor(66)
  const txs: FakeTx[] = [creation, { height: 11, events: [created(spending)] }, reserveFunding(20, spending, '5000rune'),
    relayedSend(30, spending, subwallet, '2000rune'), relayedSend(31, spending, subwallet, '1rune'),
    ...Array.from({ length: 20 }, (_, index) => bankSend(40 + index, mallory, subwallet, '10rune'))]
  const balances = { [subwallet]: { rune: 2_201n }, [spending]: { rune: 2_999n } }
  const report = await reader(fakeChain({ txs, balances, subwallets: [subwallet, spending] }).chain, inSync(), { maxLedgerSize: 60 })
    .sources(subwallet)
  // The large move keeps `spending` traced; its 1-rune payment was compacted here: withheld, and `spending`'s debit
  // of it pays an untraced sub-wallet (the replay reaches both balances: nothing is counted twice).
  assert.deepEqual(report.flow.traced, [subwallet, spending])
  const held = heldOf(report, 'rune', { [mallory]: 'flagged' })
  assert.equal(held.shieldable, 2_000n)
  assert.equal(Object.values(held.reasons).reduce((sum, value) => sum + value, 0n), 201n)
  assert(held.reasons.unattributed_source >= 1n)
})

test('owner decision: two traced sub-wallets paying in one withheld transaction each keep their own debit', async () => {
  const spending = thor(20, 32)
  // One transaction beyond the transfer cap in which both the shielded sub-wallet and `spending` pay a contract.
  const both: FakeTx = { height: 40, hash: txId(77), events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(fin, 0),
    ...Array.from({ length: 6 }, () => transfer(fin, subwallet, '10rune', 0)), ...Array.from({ length: 5 }, () => transfer(fin, spending, '10rune', 0)),
    signedBy(relayer)] }
  const txs: FakeTx[] = [creation, { height: 11, events: [created(spending)] }, reserveFunding(20, spending, '1000rune'),
    relayedSend(30, spending, subwallet, '500rune'), both]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 440n }, [spending]: { rune: 450n } }, subwallets: [subwallet, spending] }).chain,
    inSync(), { limits: { transfers: 10 } }).sources(subwallet)
  assert.deepEqual(report.flow.traced, [subwallet, spending])
  const debits = report.flow.events.filter(event => event.kind === 'transfer' && event.tx === txId(77))
    .map(event => (event.kind === 'transfer' ? [event.from, event.debit?.kind, event.coins[0].amount] : []))
  assert.deepEqual(debits.sort(), [[spending, 'thorchain', 50n], [subwallet, 'thorchain', 60n]].sort())
  // The replay reaches both balances (it throws otherwise); the Reserve's value is still clean.
  assert.deepEqual(heldOf(report, 'rune'), { shieldable: 440n, reasons: {} })
})

// --- own-funds returns (D12): whose each credit is, through real readings ---------------------------

/** The proxy's `reserve_transfer` answer (a wasm event): `action_kind` 2 funds a sub-wallet, 1 withdraws. */
const reserveTransferEvent = (kind: string, index = 0): TxEvent =>
  ({ type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'reserve_transfer'], ['note_index', '4'], ['action_kind', kind]], index) })
/** `transfer_to_subwallet` as the chain shows it: the proxy's answer names the funding (kind 2). */
const funded = (height: number, to: string, amount: string, kind = '2', index = 0): FakeTx => ({ height, index,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), reserveTransferEvent(kind, 0), transfer(to, proxy, amount, 0), signedBy(relayer)] })
/** THORChain's price of btc-btc, such that 9 of it are worth the 100 RUNE the trades below pay for them. */
const priced: OwnFundsOptions = { prices: { runePrice: async (denom: string) => (denom === 'btc-btc' ? { num: 100n, den: 9n } : undefined) } }
/** THORChain's price of btc-btc for the swaps through THORChain below: 500 of it are worth the 100 RUNE they are paid for. */
const pricedThorchain: OwnFundsOptions = { prices: { runePrice: async (denom: string) => (denom === 'btc-btc' ? { num: 1n, den: 5n } : undefined) } }
/** The own-funds decision on a reading, for these coins, under these verdicts (everything else clean). */
const ownFundsOf = async (report: FundingReport, coins: Array<[string, bigint]>, verdicts: Record<string, Verdict> = {}, options: OwnFundsOptions = {}) => {
  const own = await readOwnFunds(report.flow, settle(report, verdicts), options)
  return { decision: decideOwnFunds(own, coins.map(([denom, amount]) => ({ denom, amount }))), foreign: Object.fromEntries(own.foreign) }
}

test('own funds (D12): the Reserve\'s funding of the sub-wallet and a withdrawal to it (a payment between Redacted users) are its own; a refund or an unmarked Reserve payout is not', async () => {
  const read = (txs: FakeTx[], balances: Record<string, Record<string, bigint>>) =>
    reader(fakeChain({ txs, balances }).chain, inSync()).sources(subwallet)
  const pure = await read([creation, funded(20, subwallet, '1000rune')], { [subwallet]: { rune: 1_000n } })
  const credit = pure.flow.events.find(event => event.kind === 'transfer' && event.to === subwallet)
  assert.deepEqual(credit?.kind === 'transfer' ? credit.credit : undefined, { kind: 'reserve', funding: true })
  assert.deepEqual(await ownFundsOf(pure, [['rune', 1_000n]]), { decision: { granted: true }, foreign: {} })
  assert.deepEqual((await ownFundsOf(pure, [['rune', 600n]])).decision, { granted: true })
  // A coin above the own value (some own value: insufficient), or one the sub-wallet holds no own value of (not own funds); the
  // refusal names what could be attested of each requested denomination.
  assert.deepEqual((await ownFundsOf(pure, [['rune', 1_001n]])).decision,
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 1_000n }] })
  assert.deepEqual((await ownFundsOf(pure, [['tcy', 1n]])).decision, { granted: false, kind: 'not_own_funds', own: [{ denom: 'tcy', amount: 0n }] })
  assert.deepEqual((await ownFundsOf(pure, [['rune', 1_000n], ['tcy', 1n]])).decision,
    { granted: false, kind: 'not_own_funds', own: [{ denom: 'rune', amount: 1_000n }, { denom: 'tcy', amount: 0n }] })
  // Someone's Reserve note withdrawn to the sub-wallet's address (kind 1, a payment between Redacted users) is checked value, like the
  // Reserve's own funding (kind 2): own, attested.
  const paid = await read([creation, funded(20, subwallet, '1000rune', '1')], { [subwallet]: { rune: 1_000n } })
  const arrived = paid.flow.events.find(event => event.kind === 'transfer' && event.to === subwallet)
  assert.deepEqual(arrived?.kind === 'transfer' ? arrived.credit : undefined, { kind: 'reserve', withdrawal: true })
  assert.deepEqual(await ownFundsOf(paid, [['rune', 1_000n]]), { decision: { granted: true }, foreign: {} })
  // A Reserve payout that names neither (a refund of a rejected entry): shieldable, but it waits in the window.
  const refund = await read([creation, reserveFunding(20, subwallet, '1000rune')], { [subwallet]: { rune: 1_000n } })
  assert.deepEqual(heldOf(refund, 'rune'), { shieldable: 1_000n, reasons: {} })
  assert.deepEqual(await ownFundsOf(refund, [['rune', 1_000n]]),
    { decision: { granted: false, kind: 'not_own_funds', own: [{ denom: 'rune', amount: 0n }] }, foreign: { reserve_withdrawal: 1 } })
})

test('own funds (D12): a swap output of Reserve funding is its own, through THORChain or a product in its own message', async () => {
  // THORChain: the sub-wallet swaps its Reserve RUNE; the output is paid at end block 21, the inbound its own.
  const txs: FakeTx[] = [creation, funded(15, subwallet, '100rune'), { ...relayedSwap(20, subwallet, '100rune'), hash: txId(20) }]
  const blocks = { 21: paidOut({ to: subwallet, amount: '500btc-btc', asset: 'BTC-BTC', inTxId: txId(20), from: subwallet }) }
  const ownSwap = swap(20, { address: subwallet, asset: 'THOR.RUNE', amount: '100' }, { address: subwallet, asset: 'BTC-BTC', amount: '500', height: 21 })
  const viaThorchain = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 500n } }, blocks }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [ownSwap] } }).midgard).sources(subwallet)
  assert.deepEqual(await ownFundsOf(viaThorchain, [['btc-btc', 500n]], {}, pricedThorchain), { decision: { granted: true }, foreign: {} })
  // Without a price for the pair the payout is not proven: it waits.
  assert.deepEqual((await ownFundsOf(viaThorchain, [['btc-btc', 500n]])).decision, { granted: false, kind: 'not_own_funds', own: [{ denom: 'btc-btc', amount: 0n }] })
  // A product (FIN) in the sub-wallet's own call: it pays FIN and FIN pays it, in the same message.
  const trade: FakeTx = { height: 30, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), execute(fin, 0),
    transfer(fin, subwallet, '100rune', 0), transfer(subwallet, fin, '9btc-btc', 0), signedBy(relayer)] }
  const viaProduct = await reader(fakeChain({ txs: [creation, funded(15, subwallet, '100rune'), trade], balances: { [subwallet]: { 'btc-btc': 9n } } }).chain,
    inSync()).sources(subwallet)
  const paid = viaProduct.flow.events.find(event => event.kind === 'transfer' && event.to === subwallet && event.from === fin)
  assert.deepEqual(paid?.kind === 'transfer' ? paid.credit : undefined, { kind: 'external', sources: [{ address: fin, chain: 'THOR' }], via: [], product: fin, paidIn: true })
  // The sub-wallet paid FIN 100 RUNE (all of it own) and got 9 btc-btc back in that message: own up to the market value of the 100 RUNE (D12,
  // capped: exactly the 9 at this price); without a price nothing of it is proven and it waits (every contract is capped unless the DAO lists
  // it as self-only).
  assert.deepEqual(await ownFundsOf(viaProduct, [['btc-btc', 9n]], {}, priced), { decision: { granted: true }, foreign: {} })
  assert.deepEqual(await ownFundsOf(viaProduct, [['btc-btc', 9n]]), { decision: { granted: false, kind: 'not_own_funds', own: [{ denom: 'btc-btc', amount: 0n }] }, foreign: { third_party: 1 } })
  // The same product paying outside a message the sub-wallet paid into (an order filled later, in someone else's
  // message): the product's value, not the sub-wallet's own action.
  const fill: FakeTx = { height: 40, events: [message(EXECUTE, carol, 0), execute(fin, 0), transfer(subwallet, fin, '5btc-btc', 0), signedBy(carol)] }
  const later = await reader(fakeChain({ txs: [creation, funded(15, subwallet, '100rune'), trade, fill], balances: { [subwallet]: { 'btc-btc': 14n } } }).chain,
    inSync()).sources(subwallet)
  assert.deepEqual(heldOf(later, 'btc-btc'), { shieldable: 14n, reasons: {} }, 'clean, so shieldable')
  // The 5 are foreign (counted), the 9 of the own trade are still its own: the own part is attested, the whole 14 is not.
  assert.deepEqual(await ownFundsOf(later, [['btc-btc', 9n]], {}, priced), { decision: { granted: true }, foreign: { third_party: 1 } })
  assert.deepEqual(await ownFundsOf(later, [['btc-btc', 14n]], {}, priced), { decision: { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'btc-btc', amount: 9n }] },
    foreign: { third_party: 1 } })
})

test('own funds (D12): a third party\'s credit, even clean, another sub-wallet\'s, or value nothing explains is not the sub-wallet\'s own', async () => {
  const spending = thor(20, 32)
  const read = (txs: FakeTx[], balances: Record<string, Record<string, bigint>>, subwallets = [subwallet]) =>
    reader(fakeChain({ txs, balances, subwallets }).chain, inSync()).sources(subwallet)
  // Carol's clean payment: shieldable, never attested (that coin waits); the Reserve's own RUNE is attested all the same.
  const clean = await read([creation, funded(20, subwallet, '1000rune'), bankSend(25, carol, subwallet, '1tcy')],
    { [subwallet]: { rune: 1_000n, tcy: 1n } })
  assert.deepEqual([heldOf(clean, 'rune').shieldable, heldOf(clean, 'tcy').shieldable], [1_000n, 1n])
  assert.deepEqual(await ownFundsOf(clean, [['rune', 1_000n]]), { decision: { granted: true }, foreign: { third_party: 1 } })
  assert.deepEqual(await ownFundsOf(clean, [['tcy', 1n]]),
    { decision: { granted: false, kind: 'not_own_funds', own: [{ denom: 'tcy', amount: 0n }] }, foreign: { third_party: 1 } })
  // Another sub-wallet (the same owner's: its own value is the Reserve's too) paying the shielded one.
  const moved = await read([creation, { height: 11, events: [created(spending)] }, funded(20, spending, '1000rune'),
    relayedSend(30, spending, subwallet, '400rune')], { [subwallet]: { rune: 400n }, [spending]: { rune: 600n } }, [subwallet, spending])
  assert.deepEqual(heldOf(moved, 'rune'), { shieldable: 400n, reasons: {} })
  assert.deepEqual(await ownFundsOf(moved, [['rune', 400n]]),
    { decision: { granted: false, kind: 'not_own_funds', own: [{ denom: 'rune', amount: 0n }] }, foreign: { other_subwallet: 1 } })
  // More in the balance than the indexed history explains: value that names nobody (held back, foreign): the 1,000 are still its own.
  const unexplained = await read([creation, funded(20, subwallet, '1000rune')], { [subwallet]: { rune: 1_005n } })
  assert.deepEqual(await ownFundsOf(unexplained, [['rune', 1_000n]]), { decision: { granted: true }, foreign: { unexplained: 1 } })
  assert.deepEqual((await ownFundsOf(unexplained, [['rune', 1_005n]])).decision,
    { granted: false, kind: 'own_funds_insufficient', own: [{ denom: 'rune', amount: 1_000n }] })
})

test('own funds (D12, K-N1): a running swap holds the coin it may take (transient), the others are attested; other held-back value is foreign, never own', async () => {
  // A streaming swap of 600 of the Reserve's btc-btc still running: 400 would be shieldable, but no btc-btc is attested; the rune is.
  const running: MidgardAction = { height: '40', type: 'swap', status: 'pending',
    in: [{ address: subwallet, coins: [{ asset: 'BTC-BTC', amount: '600' }] }], out: [] }
  const txs: FakeTx[] = [creation, funded(20, subwallet, '1000btc-btc'), funded(21, subwallet, '50rune'), securedSwapCall(40)]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 1_000n, rune: 50n } } }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [running] } }).midgard).sources(subwallet)
  assert.deepEqual(heldOf(report, 'btc-btc'), { shieldable: 400n, reasons: { swap_in_progress: 600n } })
  assert.deepEqual(await ownFundsOf(report, [['btc-btc', 400n]]),
    { decision: { granted: false, kind: 'held_back', own: [{ denom: 'btc-btc', amount: 0n }] }, foreign: {} })
  assert.deepEqual(await ownFundsOf(report, [['rune', 50n]]), { decision: { granted: true }, foreign: {} })
  // The sub-wallet's own trade with a product that is now flagged: its proceeds are held back, so they are not its own.
  const trade: FakeTx = { height: 30, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), execute(subwallet, 0), execute(fin, 0),
    transfer(fin, subwallet, '100rune', 0), transfer(subwallet, fin, '9btc-btc', 0), signedBy(relayer)] }
  const traded = await reader(fakeChain({ txs: [creation, funded(15, subwallet, '100rune'), trade], balances: { [subwallet]: { 'btc-btc': 9n } } }).chain,
    inSync()).sources(subwallet)
  assert.deepEqual(await ownFundsOf(traded, [['btc-btc', 9n]], { [fin]: 'flagged' }, priced),
    { decision: { granted: false, kind: 'not_own_funds', own: [{ denom: 'btc-btc', amount: 0n }] }, foreign: {} })
})


// --- product payouts count as own (pass H): the flow's marks, through real readings ---------------------------------------------

/** The proxy's `call_subwallet` (or `shield_from_subwallet`) answer: a wasm event naming the action. */
const proxyAction = (action: string, index = 0): TxEvent => ({ type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', action]], index) })
/** The sub-wallet's own call: the proxy runs `call_subwallet`, which runs the sub-wallet, which calls `contracts`. */
const ownCallTx = (height: number, contracts: string[], transfers: TxEvent[], action = 'call_subwallet'): FakeTx => ({ height,
  events: [message(EXECUTE, relayer, 0), execute(proxy, 0), proxyAction(action), execute(subwallet, 0), ...contracts.map(contract => execute(contract, 0)), ...transfers, signedBy(relayer)] })

test('own funds (pass H): a product\'s payment in the sub-wallet\'s own call is marked ownCall, whether or not it paid in; in someone else\'s call or a shield it is not', async () => {
  const txs: FakeTx[] = [creation, funded(15, subwallet, '1000rune'),
    // The deposit: the sub-wallet pays FIN 100 in its own call (a debit into the product).
    ownCallTx(30, [fin], [transfer(fin, subwallet, '100rune', 0)]),
    // The claim, a later call of its own that puts nothing in: FIN pays 105.
    ownCallTx(40, [fin], [transfer(subwallet, fin, '105rune', 0)]),
    // FIN paying it in Carol's call (an order she filled): not its own call.
    { height: 50, events: [message(EXECUTE, carol, 0), execute(fin, 0), transfer(subwallet, fin, '5rune', 0), signedBy(carol)] },
    // ... and Carol's swap on FIN whose recipient is the sub-wallet (she pays 100 RUNE in, FIN pays the sub-wallet 9 btc-btc): not its call either.
    { height: 55, events: [message(EXECUTE, carol, 0), execute(fin, 0), transfer(fin, carol, '100rune', 0), transfer(subwallet, fin, '9btc-btc', 0), signedBy(carol)] },
    // ... and in a shield: the proxy ran the sub-wallet, but not a call.
    ownCallTx(60, [fin], [transfer(subwallet, fin, '2rune', 0)], 'shield_from_subwallet')]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 1_012n, 'btc-btc': 9n } } }).chain, inSync()).sources(subwallet)
  const paid = report.flow.events.filter(event => event.kind === 'transfer' && event.from === fin && event.to === subwallet)
    .map(event => (event.kind === 'transfer' && event.credit?.kind === 'external' ? [event.at.height, event.credit.product === fin, event.credit.paidIn === true, event.credit.ownCall === true] : []))
  assert.deepEqual(paid, [[40, true, false, true], [50, true, false, false], [55, true, false, false], [60, true, false, false]])
  const debit = report.flow.events.find(event => event.kind === 'transfer' && event.at.height === 30)
  assert.deepEqual(debit?.kind === 'transfer' ? debit.debit : undefined, { kind: 'contract', product: fin })
  // No list: FIN's claim, in a later call of the sub-wallet's own, is the deposit's payout: 900 kept and 105 back (100 put in, 5 % yield) are
  // own; the 5 in Carol's call, the 9 btc-btc of her swap whose recipient is the sub-wallet (priced or not: it is not the sub-wallet's own
  // call, and she put the value in) and the 2 in the shield are not.
  assert.deepEqual(Object.fromEntries((await readOwnFunds(report.flow, settle(report))).own), { rune: 1_005n })
  assert.deepEqual(Object.fromEntries((await readOwnFunds(report.flow, settle(report), priced)).own), { rune: 1_005n })
})

test('own funds (pass H): a THORChain payout names the inbound transaction of the sub-wallet\'s action, and takes the own share of that action\'s input', async () => {
  // 60 from the Reserve and 40 from a third party; the swap of 100 (60 own) is answered at end block 21 by 500 btc-btc.
  const swapTx: FakeTx = { ...relayedSwap(20, subwallet, '100rune'), hash: txId(20) }
  const txs: FakeTx[] = [creation, funded(15, subwallet, '60rune'), bankSend(16, carol, subwallet, '40rune'), swapTx]
  const blocks = { 21: paidOut({ to: subwallet, amount: '500btc-btc', asset: 'BTC-BTC', inTxId: txId(20), from: subwallet }) }
  const ownSwap = swap(20, { address: subwallet, asset: 'THOR.RUNE', amount: '100' }, { address: subwallet, asset: 'BTC-BTC', amount: '500', height: 21 })
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { 'btc-btc': 500n } }, blocks }).chain,
    fakeMidgard({ height: 1_000, actions: { [subwallet]: [ownSwap] } }).midgard).sources(subwallet)
  const payout = report.flow.events.find(event => event.kind === 'payout')
  assert.deepEqual(payout?.kind === 'payout' ? payout.senders : undefined, [{ kind: 'own', inTx: txId(20), input: [{ denoms: ['btc-btc'], amount: 1n }] }])
  const input = report.flow.events.find(event => event.kind === 'transfer' && event.tx === txId(20))
  assert.deepEqual(input?.kind === 'transfer' ? [input.debit?.kind, input.from] : undefined, ['thorchain', subwallet])
  // Priced at 1/5 RUNE the btc-btc unit, 100 RUNE buy 500 units: the payout is the input's value, and the own 60 % of it are own. Without a price
  // for the pair nothing of it is proven.
  assert.deepEqual(Object.fromEntries((await readOwnFunds(report.flow, settle(report), pricedThorchain)).own), { 'btc-btc': 300n })
  assert.deepEqual(Object.fromEntries((await readOwnFunds(report.flow, settle(report))).own), {})
})

test('own funds (pass H3): a secured-asset swap the queue took in EndBlock links through the inbound record\'s coin, up to that input\'s priced value', async () => {
  // 1,000 btc-btc from the Reserve, taken by the swap queue in block 30 (no transaction of the inbound's), which pays 5,000,000 RUNE for them.
  const call = securedSwapCall(30)
  const priceOf5000: OwnFundsOptions = { prices: { runePrice: async (denom: string) => (denom === 'btc-btc' ? { num: 5_000n, den: 1n } : undefined) } }
  const linked = async (input: string, options?: OwnFundsOptions) => {
    const blocks = { 30: [blockTransfer(thorchainModule, subwallet, '1000btc-btc'),
      ...paidOut({ to: subwallet, amount: '5000000rune', asset: 'THOR.RUNE', inTxId: txId(30), from: subwallet, module: asgard, input })] }
    const report = await reader(fakeChain({ txs: [creation, funded(20, subwallet, '1000btc-btc'), call], balances: { [subwallet]: { rune: 5_000_000n } }, blocks }).chain,
      fakeMidgard({ height: 1_000, actions: { [subwallet]: [securedToRune] } }).midgard).sources(subwallet)
    const payout = report.flow.events.find(event => event.kind === 'payout')
    return { payout, own: Object.fromEntries((await readOwnFunds(report.flow, settle(report), options)).own) }
  }
  // The record names the 1,000 btc-btc the queue took: all of the payout is own.
  const whole = await linked('1000 BTC-BTC', priceOf5000)
  assert.deepEqual(whole.payout?.kind === 'payout' ? whole.payout.senders : undefined, [{ kind: 'own', inTx: txId(30), input: [{ denoms: ['btc-btc'], amount: 1_000n }] }])
  assert.deepEqual(whole.own, { rune: 5_000_000n })
  // Without a price for the pair, or the record naming a dust input: the payout is capped by the priced value of that input (1 btc-btc is 5,000 RUNE, and 1 %
  // of the value of tolerance), the rest is foreign.
  assert.deepEqual((await linked('1000 BTC-BTC')).own, {})
  assert.deepEqual((await linked('1 BTC-BTC', priceOf5000)).own, { rune: 5_050n })
  // A record that names more than the queue took (2,000 for 1,000): only the half that a debit backs.
  assert.deepEqual((await linked('2000 BTC-BTC', priceOf5000)).own, { rune: 2_500_000n })
})

test('the reference price of own-funds returns: THORChain pools\' depths from Midgard, the worse of two adjacent hourly samples, RUNE per base unit; a pool with an empty side, one sample or no pool is no price; a shallow pool is priced as any other (no depth floor, owner 2026-11-10)', async () => {
  assert.deepEqual(['btc-btc', 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'tcy', 'rune', 'BTC-BTC'].map(poolOfDenom),
    ['BTC.BTC', 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', 'THOR.TCY', undefined, undefined])
  // K-N5: THORNode's own names of its native tokens (common.Asset.Native): RUJI is `x/ruji`, the others `thor.<symbol>`; any other `x/…` is no asset.
  assert.deepEqual(['x/ruji', 'thor.kuji', 'thor.lqdy', 'thor.nami', 'thor.xusk', 'thor.auto', 'x/kuji', 'x/staking-x/ruji', 'thor.KUJI', 'thor.k', 'thor.'].map(poolOfDenom),
    ['THOR.RUJI', 'THOR.KUJI', 'THOR.LQDY', 'THOR.NAMI', 'THOR.XUSK', 'THOR.AUTO', undefined, undefined, undefined, undefined, undefined])
  // Errata E-98 (REVIEW1-node): a synth's bank coin (`btc/btc`) is priced by its pool; `thor/…` is no synth, `x/…` a token factory's, upper
  // case no bank coin.
  assert.deepEqual(['btc/btc', 'eth/usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'thor/rune', 'x/ruji', 'x/btc', 'BTC/BTC', 'btc/', '/btc'].map(poolOfDenom),
    ['BTC.BTC', 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', undefined, 'THOR.RUJI', undefined, undefined, undefined, undefined])
  // 200,000 RUNE deep (8 decimals). No depth floor: a pool needs RUNE at all.
  const deep = '20000000000000'
  assert.equal(MIN_POOL_RUNE_DEPTH, 1n)
  const sample = (assetDepth: string | number, runeDepth: string) => ({ assetDepth, runeDepth })
  // Midgard's depth history: a pool's last two hourly samples at or before a time, the older first.
  const requests: string[] = []
  const at = 'interval=hour&count=2&to=1700000000'
  const depths: Record<string, unknown> = {
    [`/v2/history/depths/BTC.BTC?${at}`]: { intervals: [sample('2000', deep), sample('2100', deep)], meta: {} },
    [`/v2/history/depths/ETH.ETH?${at}`]: { intervals: [sample('0', deep), sample('1', deep)] },
    [`/v2/history/depths/BSC.BNB?${at}`]: { intervals: [] },
    [`/v2/history/depths/DOGE.DOGE?${at}`]: { intervals: [sample(5, '5'), sample('5', '5')] },
    // One sample only: no range to take the worse end of.
    [`/v2/history/depths/BCH.BCH?${at}`]: { intervals: [sample('1000', deep)] },
    // A pool with no RUNE in one of the two hours (the older, the newer); and a shallow one (2 RUNE in both hours).
    [`/v2/history/depths/THOR.TCY?${at}`]: { intervals: [sample('1000', '0'), sample('1000', deep)] },
    [`/v2/history/depths/THOR.SHAL?${at}`]: { intervals: [sample('1000', deep), sample('1000', '0')] },
    [`/v2/history/depths/THOR.THIN?${at}`]: { intervals: [sample('1000', '200000000'), sample('800', '200000000')] },
    [`/v2/history/depths/AVAX.AVAX?${at}`]: { intervals: [sample('500', '10000000000000'), sample('1000', '10000000000000')] },
  }
  const client = createMidgardClient({ url: 'https://midgard.example/', fetchImpl: async input => {
    const path = String(input).replace('https://midgard.example', '')
    requests.push(path)
    return path in depths ? new Response(JSON.stringify(depths[path]), { status: 200 }) : new Response('nope', { status: 404 })
  } })
  assert.deepEqual(await client.depths!('BTC.BTC', 1_700_000_000),
    [{ assetDepth: 2_000n, runeDepth: 20_000_000_000_000n }, { assetDepth: 2_100n, runeDepth: 20_000_000_000_000n }])
  assert.deepEqual(await client.depths!('BCH.BCH', 1_700_000_000), [{ assetDepth: 1_000n, runeDepth: 20_000_000_000_000n }])
  for (const pool of ['BSC.BNB', 'DOGE.DOGE', 'lower.case', 'BTC.BTC?x=1']) assert.equal(await client.depths!(pool, 1_700_000_000), undefined, pool)
  assert.equal(await client.depths!('BTC.BTC', 0), undefined)
  await assert.rejects(client.depths!('LTC.LTC', 1_700_000_000), FundingSourcesUnavailableError)
  // The price reference: block time from the chain, the pool's price range, cached per pool and hour; every failure is no price.
  const times: number[] = []
  const chain = { blockTime: async (height: number) => { times.push(height); if (height === 13) throw new Error('pruned'); return 1_700_000_000 + (height === 12 ? 30 : 0) } }
  const prices = createPoolPrices({ chain, midgard: client })!
  requests.length = 0
  const one = { num: 1n, den: 1n }
  assert.deepEqual(await prices.runePrice('rune', 10), { low: one, high: one })
  // The two samples' prices are 200,000 RUNE / 2,000 and / 2,100 of the asset: the lower end is the cheaper asset (the worse for what
  // the sub-wallet holds of it), the higher end the dearer (the worse for what it receives).
  const btc = { low: { num: 20_000_000_000_000n, den: 2_100n }, high: { num: 20_000_000_000_000n, den: 2_000n } }
  assert.deepEqual(await prices.runePrice('btc-btc', 10), btc)
  assert.deepEqual(await prices.runePrice('btc-btc', 10), btc)
  assert.deepEqual(await prices.runePrice('btc-btc', 11), btc)
  assert.deepEqual([requests.length, times], [1, [10, 11]], 'the same hour and pool: one request')
  assert.equal(await prices.runePrice('x/ruji', 10), undefined, 'no pool for it')
  assert.equal(await prices.runePrice('eth-eth', 10), undefined, 'a pool with no depth')
  assert.equal(await prices.runePrice('bch-bch', 10), undefined, 'one sample is no range')
  assert.equal(await prices.runePrice('tcy', 10), undefined, 'the older hour without RUNE')
  assert.equal(await prices.runePrice('shal', 10), undefined, 'the newer hour without RUNE')
  // A shallow pool (2 RUNE) is priced from its two samples as a deep one is.
  assert.deepEqual(await prices.runePrice('thin', 10), { low: { num: 200_000_000n, den: 1_000n }, high: { num: 200_000_000n, den: 800n } })
  // 100,000 RUNE in both hours (the floor until 2026-11-10): 500 and 1,000 of the asset.
  assert.deepEqual(await prices.runePrice('avax-avax', 10), { low: { num: 10_000_000_000_000n, den: 1_000n }, high: { num: 10_000_000_000_000n, den: 500n } })
  assert.equal(await prices.runePrice('btc-btc', 13), undefined, 'a block time that cannot be read')
  assert.equal(await prices.runePrice('ltc-ltc', 10), undefined, 'a pool Midgard does not know')
  assert.equal(await prices.runePrice('btc-btc', 0), undefined)
  // FINAL-REVIEW2-FIX node: "no market" as Midgard knows it: a denomination a pool names has one (also one it cannot price now); of any
  // other it knows nothing (FIN's books are not Midgard's: withFinFallback asks FIN), so it cannot tell, never "none".
  assert.deepEqual(await Promise.all(['rune', 'btc-btc', 'ltc-ltc', 'x/ruji', 'x/junk'].map(denom => prices.noMarket!(denom, 10))), [false, false, false, false, undefined])
  // Without both sources there is no reference (nothing is priced).
  assert.equal(createPoolPrices({ chain: {}, midgard: client }), undefined)
  assert.equal(createPoolPrices({ chain, midgard: {} }), undefined)
})

// --- a depositor's most recent credits (direct Reserve deposits, depositSources.ts) ------------------

const dana = thor(11)
const ethSender = `0x${'ab'.repeat(20)}`
/** The credits of a depositor, newest first, collected through the visitor API until they cover the amount (the stop the check makes by screening). */
const creditsOf = async (source: FundingSourceReader, address: string, denoms: string[], amount: bigint, options: { before?: number } = {}) => {
  const credits: RecentCredit[] = []
  let covered = 0n
  const end = await source.recentCredits!(address, denoms, { ...options, visit: async credit => { credits.push(credit); covered += credit.amount; return covered < amount } })
  return { ...end, address, credits, covered }
}
const recent = (txs: FakeTx[], balances: Record<string, Record<string, bigint>> = {}, extra: Parameters<typeof fundingSourceReader>[0]['recentCredits'] = {},
  blocks: Record<number, TxEvent[]> = {}) => {
  const fake = fakeChain({ txs, balances, blocks })
  return { ...fake, read: (denoms: string[], amount: bigint, address = dana) =>
    creditsOf(reader(fake.chain, undefined, { recentCredits: extra }), address, denoms, amount) }
}
const fromThor = (...addresses: string[]) => ({ kind: 'sources', sources: addresses.map(address => ({ address, chain: 'THOR' })) })

test('recent credits: the newest first, only as many as cover the amount, each with the sender that made it pay', async () => {
  const { read, calls } = recent([bankSend(20, alice, dana, '50rune'), bankSend(30, carol, dana, '60rune'), bankSend(40, bob, dana, '70rune'),
    // Another denomination, a failed transaction and a move between its own encodings are no credits of this denomination.
    bankSend(45, alice, dana, '9btc-btc'), { height: 46, code: 5, events: [transfer(dana, alice, '999rune')] },
    bankSend(47, dana, dana, '5rune')], { [dana]: { rune: 180n } })
  const covering = await read(['rune'], 100n)
  assert.deepEqual(covering.credits.map(credit => [credit.height, credit.amount, credit.attribution]),
    [[40, 70n, fromThor(bob)], [30, 60n, fromThor(carol)]])
  assert.deepEqual([covering.covered, covering.balance, covering.exhausted, covering.height], [130n, 180n, false, 998])
  // More than there is: every credit of the lookback, and the rest is older than it.
  const all = await read(['rune'], 500n)
  assert.deepEqual(all.credits.map(credit => credit.height), [40, 30, 20])
  assert.deepEqual([all.covered, all.exhausted], [180n, true])
  // One credit that is more than enough is the only one looked at.
  assert.deepEqual((await read(['rune'], 1n)).credits.map(credit => credit.height), [40])
  assert.deepEqual((await read(['btc-btc', 'rune'], 75n)).credits.map(credit => [credit.height, credit.denom]), [[45, 'btc-btc'], [40, 'rune']])
  // The queries are the depositor's credits inside the lookback and below the settled height.
  assert(calls.search.every(query => query.startsWith(`transfer.recipient='${dana}' AND tx.height>0 AND tx.height<=998`) || query.startsWith('tx.height=')), calls.search.join('\n'))
})

test('recent credits (D14): asked for them, the depositor\'s debits come in the same newest-first order between the credits; not asked, no second search', async () => {
  const txs = [bankSend(20, alice, dana, '50rune'), bankSend(25, dana, bob, '30rune'), bankSend(30, carol, dana, '60rune'), bankSend(35, dana, alice, '9btc-btc'),
    { height: 38, code: 5, events: [transfer(bob, dana, '1rune'), transfer(dana, bob, '999rune')] }, bankSend(40, bob, dana, '70rune')]
  const { chain, calls } = fakeChain({ txs, balances: { [dana]: { rune: 150n } } })
  const source = reader(chain, undefined, {})
  const order: string[] = []
  await source.recentCredits!(dana, ['rune'], {
    visit: async credit => { order.push(`credit ${credit.height} ${credit.amount}`); return true },
    debit: debit => { order.push(`debit ${debit.height} ${debit.amount}`) },
  })
  // The other denomination's debit and the failed transaction's are not read; the credits are the same as without the debits.
  assert.deepEqual(order, ['credit 40 70', 'credit 30 60', 'debit 25 30', 'credit 20 50'])
  assert.ok(calls.search.some(query => query.startsWith(`transfer.sender='${dana}' AND tx.height>`)), 'the debits are a second search')
  const before = calls.search.length
  const plain: string[] = []
  await source.recentCredits!(dana, ['rune'], { visit: async credit => { plain.push(`credit ${credit.height} ${credit.amount}`); return true } })
  assert.deepEqual(plain, ['credit 40 70', 'credit 30 60', 'credit 20 50'])
  assert.ok(!calls.search.slice(before).some(query => query.startsWith(`transfer.sender='${dana}'`)), 'no debit search unless asked')
})

test('recent credits: pages are read from the end, each one holding the credit next in line', async () => {
  const txs = Array.from({ length: 25 }, (_, step) => bankSend(20 + step, alice, dana, '1rune'))
  const { read, calls } = recent(txs, { [dana]: { rune: 25n } })
  const twelve = await read(['rune'], 12n)
  assert.deepEqual(twelve.credits.map(credit => credit.height), Array.from({ length: 12 }, (_, step) => 44 - step))
  // The probe (the total), the last page (five credits) and the one before it (ten): twelve credits need no more.
  const pages = calls.search.filter(query => query.startsWith('transfer.recipient'))
  assert.equal(pages.length, 3, pages.join('\n'))
  // A source that changes its total, or a page that is shorter than it should be, is an index in motion.
  const broken = fakeChain({ txs, balances: { [dana]: { rune: 25n } } })
  const search = broken.chain.search
  let asked = 0
  broken.chain.search = async (query, page, perPage) => {
    const answer = await search(query, page, perPage)
    return query.startsWith('transfer.recipient') && ++asked === 2 ? { ...answer, txs: answer.txs.slice(1) } : answer
  }
  await assert.rejects(creditsOf(reader(broken.chain), dana, ['rune'], 12n), FundingSourcesUnavailableError)
})

test('recent credits: a Reserve payout is checked value; a contract paying in a call the account signed or paid into is an action of its own, anyone else\'s call names its signers', async () => {
  const keeper = thor(12)
  const payout: FakeTx = { height: 30, events: [message(EXECUTE, relayer, 0), execute(proxy, 0), reserveTransferEvent('1', 0), transfer(dana, proxy, '100rune', 0), signedBy(relayer)] }
  // Dana signs a call that pays FIN 10 btc-btc, and FIN pays her 100 rune; Alice signed it too and paid into it: an action of Dana's own, and what she
  // paid in (not Alice's 1) is its input. The signers other than Dana, and FIN, are the fallback sources.
  const swapCall: FakeTx = { height: 40, events: [message(EXECUTE, dana, 0), message(EXECUTE, alice, 0), execute(fin, 0), transfer(fin, dana, '10btc-btc', 0),
    transfer(fin, alice, '1btc-btc', 0), transfer(dana, fin, '100rune', 0), signedBy(dana)] }
  // A later call of her own that pays nothing in (a claim, a withdrawal): her own action with nothing paid in.
  const claimCall: FakeTx = { height: 50, events: [message(EXECUTE, dana, 0), execute(fin, 0), transfer(dana, fin, '7rune', 0), signedBy(dana)] }
  // Carol's swap whose recipient is Dana (she signs and pays in), and a keeper's claim for Dana's position (he signs and pays nothing): someone
  // else's calls. The accounts that signed them are the sources, whether or not they put value in.
  const carolSwap: FakeTx = { height: 60, events: [message(EXECUTE, carol, 0), execute(fin, 0), transfer(fin, carol, '5btc-btc', 0), transfer(dana, fin, '9rune', 0), signedBy(carol)] }
  const keeperClaim: FakeTx = { height: 70, events: [message(EXECUTE, keeper, 0), execute(fin, 0), transfer(dana, fin, '11rune', 0), signedBy(keeper)] }
  const { read } = recent([payout, swapCall, claimCall, carolSwap, keeperClaim], { [dana]: { rune: 127n } })
  const credits = (await read(['rune'], 1_000n)).credits
  assert.deepEqual(credits.map(credit => [credit.height, credit.attribution]), [
    [70, fromThor(fin, keeper)],
    [60, fromThor(fin, carol)],
    [50, { kind: 'own_contract', contract: fin, paid: [], fallback: [{ address: fin, chain: 'THOR' }].concat([]) }],
    [40, { kind: 'own_contract', contract: fin, paid: [{ denom: 'btc-btc', amount: 10n }], fallback: [{ address: fin, chain: 'THOR' }, { address: alice, chain: 'THOR' }] }],
    [30, { kind: 'reserve' }],
  ])
})

test('recent payments: what an account paid into a contract, newest first, however long ago; only a transfer from the one to the other counts', async () => {
  const other = thor(77, 32)
  const pays = (height: number, amount: string, to = fin): FakeTx => ({ height, events: [message(EXECUTE, dana, 0), execute(to, 0), transfer(to, dana, amount, 0), signedBy(dana)] })
  const txs: FakeTx[] = [pays(5, '100rune,5btc-btc'), pays(20, '40rune'), pays(25, '9rune', other), { ...pays(28, '3rune'), code: 5 },
    // A transaction that matches the query without paying FIN: Carol pays FIN and Dana pays Alice.
    { height: 30, events: [message(EXECUTE, carol, 0), execute(fin, 0), transfer(fin, carol, '9rune', 0), transfer(alice, dana, '2rune', 1), signedBy(carol)] },
    pays(40, '7rune'), pays(50, '8rune')]
  const { chain, calls } = fakeChain({ txs, balances: {} })
  const read = reader(chain, undefined, { recentCredits: { lookbackBlocks: 100 } })
  // Before 45: the newest two, the lookback (100 blocks here) does not apply to a payment.
  assert.deepEqual(await read.recentPayments!(dana, fin, { before: 45, limit: 2 }), [
    { height: 40, coins: [{ denom: 'rune', amount: 7n }] }, { height: 20, coins: [{ denom: 'rune', amount: 40n }] },
  ])
  assert.deepEqual(await read.recentPayments!(dana, fin, { before: 45, limit: 9 }), [
    { height: 40, coins: [{ denom: 'rune', amount: 7n }] }, { height: 20, coins: [{ denom: 'rune', amount: 40n }] },
    { height: 5, coins: [{ denom: 'btc-btc', amount: 5n }, { denom: 'rune', amount: 100n }] },
  ])
  assert.deepEqual((await read.recentPayments!(dana, fin, { before: 1_000, limit: 1 })).map(payment => payment.height), [50])
  assert(calls.search.some(query => query === `transfer.sender='${dana}' AND transfer.recipient='${fin}' AND tx.height<=998`), calls.search.join('\n'))
  assert.deepEqual(await read.recentPayments!(dana, fin, { before: 5, limit: 3 }), [])
  // Bounded like every reading: more transactions than one reading parses.
  await assert.rejects(reader(chain, undefined, { recentCredits: { maxTransactions: 3 } }).recentPayments!(dana, fin, { before: 1_000, limit: 9 }), FundingSourcesTooManyError)
})

test('secured exits: what a sub-wallet sent out as secured-asset exits, from THORNode\'s own record of each; only its own, up to the height asked', async () => {
  const withdraw = (account: string, asset: string, amount: string, to: string, index = 0): TxEvent =>
    ({ type: 'secured_asset_withdraw', attributes: attrs([['amount', amount], ['asset', asset], ['asset_address', to], ['rune_address', account], ['tx_id', txId(1)]], index) })
  const ethAddress = `0x${'5C'.repeat(20)}`
  const exiting = (height: number, ...events: TxEvent[]): FakeTx => ({ height, events: [message(EXECUTE, relayer, 0), execute(subwallet, 0), ...events, signedBy(relayer)] })
  const txs: FakeTx[] = [
    creation,
    exiting(20, withdraw(subwallet, 'ETH-ETH', '100', ethAddress)),
    // The same transaction holds someone else's exit: not the sub-wallet's.
    exiting(30, withdraw(subwallet, 'BTC.BTC', '7', btcSender), withdraw(alice, 'ETH-ETH', '999', ethAddress)),
    // A failed transaction exited nothing.
    { ...exiting(40, withdraw(subwallet, 'ETH-ETH', '5', ethAddress)), code: 5 },
    exiting(50, withdraw(subwallet, 'ETH-ETH', '1', ethAddress), withdraw(subwallet, 'ETH-USDC-0XA0B8', '2', ethAddress, 1)),
  ]
  const { chain, calls } = fakeChain({ txs, balances: {} })
  const read = reader(chain)
  // Newest first, every exit however long ago; the address in the comparison form of the screener (EVM hex lower case).
  const every = [
    { height: 50, denom: 'eth-eth', amount: 1n, address: ethAddress.toLowerCase(), chain: 'ETH' },
    { height: 50, denom: 'eth-usdc-0xa0b8', amount: 2n, address: ethAddress.toLowerCase(), chain: 'ETH' },
    { height: 30, denom: 'btc-btc', amount: 7n, address: btcSender, chain: 'BTC' },
    { height: 20, denom: 'eth-eth', amount: 100n, address: ethAddress.toLowerCase(), chain: 'ETH' },
  ]
  assert.deepEqual(await read.securedExits!(subwallet, { height: 998 }), every)
  assert(calls.search.includes(`secured_asset_withdraw.rune_address='${subwallet}' AND tx.height<=998`), calls.search.join('\n'))
  // Never above the height asked (a reading's own height), nor above what the index is proven to hold.
  assert.deepEqual((await read.securedExits!(subwallet, { height: 35 })).map(exit => exit.height), [30, 20])
  assert.deepEqual((await read.securedExits!(subwallet, { height: 5_000 })).length, 4)
  // Bounded like every reading: more transactions than one reading parses.
  await assert.rejects(reader(chain, undefined, { recentCredits: { maxTransactions: 2 } }).securedExits!(subwallet, { height: 998 }), FundingSourcesTooManyError)
  // An exit of the sub-wallet this reader cannot read is never guessed, and an address that is none is no reading.
  const unreadable = fakeChain({ txs: [creation, exiting(20, withdraw(subwallet, 'ETH-ETH', 'many', ethAddress))], balances: {} })
  await assert.rejects(reader(unreadable.chain).securedExits!(subwallet, { height: 998 }), FundingSourcesUnavailableError)
  await assert.rejects(read.securedExits!('not an address', { height: 998 }), FundingSourcesUnavailableError)
})

test('recent credits: what THORChain paid is attributed from its own records: a secured asset\'s Layer-1 sender, a swap\'s inbound sender, an action of its own, or nobody', async () => {
  const validator = thor(40)
  const securedDeposit: TxEvent = { type: 'secured_asset_deposit', attributes: attrs([['amount', '70'], ['asset', 'BTC.BTC'],
    ['rune_address', dana], ['asset_address', btcSender], ['tx_id', txId(40)]], 0) }
  const txs: FakeTx[] = [
    // An observed inbound (a secured-asset deposit to Dana) paid by Asgard inside a validator's message.
    { height: 40, events: [message('/types.MsgObservedTxQuorum', validator, 0), transfer(dana, asgard, '70btc-btc', 0), securedDeposit, signedBy(validator)] },
    // A payout inside a protocol message with no record naming its inbound.
    { height: 41, events: [message('/types.MsgNetworkFee', validator, 0), transfer(dana, thor(41), '5rune', 0), signedBy(validator)] },
  ]
  const blocks = {
    // A swap output of an Ethereum sender's swap, and one of Dana's own swap (its record names Dana and what she put in).
    50: paidOut({ to: dana, amount: '500eth-eth', asset: 'ETH-ETH', inTxId: txId(50), from: ethSender, chain: 'ETH' }),
    60: paidOut({ to: dana, amount: '300rune', asset: 'THOR.RUNE', inTxId: txId(60), from: dana, chain: 'THOR', input: '9 BTC-BTC' }),
  }
  const { read } = recent(txs, { [dana]: { 'btc-btc': 70n, rune: 305n, 'eth-eth': 500n } }, {}, blocks)
  assert.deepEqual((await read(['btc-btc'], 70n)).credits.map(credit => credit.attribution), [{ kind: 'sources', sources: [{ address: btcSender, chain: 'BTC' }] }])
  assert.deepEqual((await read(['eth-eth'], 500n)).credits.map(credit => credit.attribution), [{ kind: 'sources', sources: [{ address: ethSender, chain: 'ETH' }] }])
  assert.deepEqual((await read(['rune'], 305n)).credits.map(credit => [credit.height, credit.attribution]), [
    [60, { kind: 'own_action', input: [{ denoms: ['btc-btc'], amount: 9n }] }],
    [41, { kind: 'unattributed' }],
  ])
})

test('recent credits: the bounds (lookback, credits, transactions, blocks) and what lies beyond them', async () => {
  const many = Array.from({ length: 6 }, (_, step) => bankSend(20 + step, alice, dana, '1rune'))
  // Credits inside the lookback only: older ones are not looked at, and the rest of the amount is "older than the lookback".
  const old = recent([bankSend(10, alice, dana, '40rune'), bankSend(900, bob, dana, '5rune')], { [dana]: { rune: 45n } }, { lookbackBlocks: 200 })
  const aged = await old.read(['rune'], 40n)
  assert.deepEqual([aged.credits.map(credit => credit.height), aged.covered, aged.exhausted], [[900], 5n, true])
  assert(old.calls.search.some(query => query.includes('tx.height>798 AND tx.height<=998')), old.calls.search.join('\n'))
  // More credits needed than one reading examines, more transactions than one reading parses (credits of other denominations
  // and failed ones count), more blocks than one reading reads.
  await assert.rejects(recent(many, {}, { maxCredits: 5 }).read(['rune'], 6n), FundingSourcesTooManyError)
  assert.equal((await recent(many, {}, { maxCredits: 6 }).read(['rune'], 6n)).credits.length, 6)
  const noise = Array.from({ length: 4 }, (_, step) => bankSend(30 + step, alice, dana, '1btc-btc'))
  await assert.rejects(recent([...many, ...noise], {}, { maxTransactions: 5 }).read(['rune'], 6n), FundingSourcesTooManyError)
  assert.equal((await recent([...many, ...noise], {}, { maxTransactions: 10 }).read(['rune'], 6n)).credits.length, 6)
  const blocks = Object.fromEntries([50, 51, 52].map(height => [height, paidOut({ to: dana, amount: '1rune', asset: 'THOR.RUNE', inTxId: txId(height), from: ethSender, chain: 'ETH' })]))
  await assert.rejects(recent([], {}, { maxBlocks: 2 }, blocks).read(['rune'], 3n), FundingSourcesTooManyError)
  assert.equal((await recent([], {}, { maxBlocks: 3 }, blocks).read(['rune'], 3n)).credits.length, 3)
  // The reading's own budget and a transaction beyond the caps cannot be read either.
  await assert.rejects(creditsOf(reader(fakeChain({ txs: many, balances: {} }).chain, undefined, { limits: { readingEvents: 10 } }), dana, ['rune'], 6n),
    FundingSourcesTooManyError)
  const crowded: FakeTx = { height: 70, events: [message('/cosmos.bank.v1beta1.MsgMultiSend', alice, 0), transfer(dana, alice, '1rune', 0),
    transfer(dana, carol, '1rune', 0), signedBy(alice)] }
  await assert.rejects(creditsOf(reader(fakeChain({ txs: [crowded], balances: {} }).chain, undefined, { limits: { transfers: 1 } }), dana, ['rune'], 2n),
    FundingSourcesTooManyError)
})

test('direct deposits (pass J): flagged ETH through SECURE+ or a swap, also converted by the depositor first, is refused; clean value passes', async () => {
  const validator = thor(40)
  const flagged = new Set([`ETH:${ethSender}`])
  const screener = {
    verdicts: async (targets: Array<{ address: string; chain: string }>) =>
      new Map(targets.map(target => [`${target.chain}:${target.address}`, flagged.has(`${target.chain}:${target.address}`) ? 'flagged' as const : 'clean' as const])),
    sameKeyFlags: async () => new Set<string>(),
  } as unknown as Parameters<typeof createDepositSourceCheck>[0]['screener']
  const checkOf = (txs: FakeTx[], balances: Record<string, Record<string, bigint>>, blocks: Record<number, TxEvent[]> = {}, dust = NO_DUST) =>
    createDepositSourceCheck({ screener, dust, fundingSources: reader(fakeChain({ txs, balances, blocks }).chain) })!
  const refused = (error: unknown) => error instanceof V2DepositSourceRefusedError
  // "Flagged ETH, SECURE+ to a fresh thor1, deposit": THORNode mints the secured asset and names the Layer-1 sender.
  const minted: FakeTx = { height: 40, events: [message('/types.MsgObservedTxQuorum', validator, 0), transfer(dana, asgard, '70eth-eth', 0),
    { type: 'secured_asset_deposit', attributes: attrs([['amount', '70'], ['asset', 'ETH.ETH'], ['rune_address', dana], ['asset_address', ethSender], ['tx_id', txId(40)]], 0) },
    signedBy(validator)] }
  const secured = checkOf([minted], { [dana]: { 'eth-eth': 70n } })
  await assert.rejects(secured(dana, { denom: 'eth-eth', amount: 70n }), refused)
  // Part of it: the account holds nothing else, so what is left of it once the flagged value is set aside cannot cover any of the amount.
  await assert.rejects(secured(dana, { denom: 'eth-eth', amount: 10n }), refused)
  // The same credit from a clean Layer-1 sender passes.
  flagged.clear()
  await secured(dana, { denom: 'eth-eth', amount: 70n })
  flagged.add(`ETH:${ethSender}`)
  // A swap whose inbound sender is the flagged address pays RUNE to the depositor at end block.
  const swapped = { 50: paidOut({ to: dana, amount: '500rune', asset: 'THOR.RUNE', inTxId: txId(50), from: ethSender, chain: 'ETH' }) }
  await assert.rejects(checkOf([], { [dana]: { rune: 500n } }, swapped)(dana, { denom: 'rune', amount: 500n }), refused)
  // Converted first: the depositor swaps the secured ETH to RUNE itself and deposits the RUNE. Its own swap is followed to its input,
  // the credits of eth-eth before the payout, and the flagged sender is found there.
  const converted = { 60: paidOut({ to: dana, amount: '300rune', asset: 'THOR.RUNE', inTxId: txId(60), from: dana, chain: 'THOR', input: '70 ETH-ETH' }) }
  await assert.rejects(checkOf([minted], { [dana]: { rune: 300n } }, converted)(dana, { denom: 'rune', amount: 300n }), refused)
  flagged.clear()
  await checkOf([minted], { [dana]: { rune: 300n } }, converted)(dana, { denom: 'rune', amount: 300n })
  flagged.add(`ETH:${ethSender}`)
  // Its balance must hold the amount (funds newer than the reading are asked again), and a bank send from a clean account passes.
  await assert.rejects(checkOf([bankSend(20, alice, dana, '50rune')], { [dana]: { rune: 50n } })(dana, { denom: 'rune', amount: 60n }),
    (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 10)
  await checkOf([bankSend(20, alice, dana, '50rune')], { [dana]: { rune: 50n } })(dana, { denom: 'rune', amount: 50n })

  // No dust griefing: a flagged swap output of 500 lands on a clean balance of 1,000,000 (a bank send from Alice).
  const funded = [bankSend(20, alice, dana, '1000000rune')]
  const dusted = checkOf(funded, { [dana]: { rune: 1_000_500n } }, swapped)
  await dusted(dana, { denom: 'rune', amount: 1_000_000n })
  // The whole balance includes the flagged 500 (more than nothing): refused, unless the dust allowance (1,000 a credit) sets it aside.
  await assert.rejects(dusted(dana, { denom: 'rune', amount: 1_000_500n }), refused)
  await checkOf(funded, { [dana]: { rune: 1_000_500n } }, swapped, DEFAULT_DUST)(dana, { denom: 'rune', amount: 1_000_500n })
  // A flagged credit that the deposit needs: 500,000 flagged and 100,000 clean.
  const big = { 50: paidOut({ to: dana, amount: '500000rune', asset: 'THOR.RUNE', inTxId: txId(51), from: ethSender, chain: 'ETH' }) }
  const needed = checkOf([bankSend(20, alice, dana, '100000rune')], { [dana]: { rune: 600_000n } }, big)
  await needed(dana, { denom: 'rune', amount: 100_000n })
  await assert.rejects(needed(dana, { denom: 'rune', amount: 100_001n }), refused)
})

test('direct deposits (pass J): a liquidity or lending withdrawal, a claim, is followed to what funded the position; a keeper\'s claim names its signer', async () => {
  const keeper = thor(12)
  const flagged = new Set<string>()
  const screener = {
    verdicts: async (targets: Array<{ address: string; chain: string }>) =>
      new Map(targets.map(target => [`${target.chain}:${target.address}`, flagged.has(`${target.chain}:${target.address}`) ? 'flagged' as const : 'clean' as const])),
    sameKeyFlags: async () => new Set<string>(),
  } as unknown as Parameters<typeof createDepositSourceCheck>[0]['screener']
  const checkOf = (txs: FakeTx[], balances: Record<string, Record<string, bigint>>, blocks: Record<number, TxEvent[]> = {}) =>
    createDepositSourceCheck({ screener, dust: NO_DUST, fundingSources: reader(fakeChain({ txs, balances, blocks }).chain) })!
  const refused = (error: unknown) => error instanceof V2DepositSourceRefusedError
  // Dana's position in FIN: flagged ETH paid her 9,000 RUNE at block 10 (a swap output), she deposited them at height 20, and withdrew 9,500 in a later call of
  // her own (height 30) that paid nothing in. The withdrawal is FIN's payout in her own call; what she paid FIN is what funded it.
  const flaggedFunding = { 10: paidOut({ to: dana, amount: '9000rune', asset: 'THOR.RUNE', inTxId: txId(10), from: ethSender, chain: 'ETH' }) }
  const deposit: FakeTx = { height: 20, events: [message(EXECUTE, dana, 0), execute(fin, 0), transfer(fin, dana, '9000rune', 0), signedBy(dana)] }
  const withdrawal: FakeTx = { height: 30, events: [message(EXECUTE, dana, 0), execute(fin, 0), transfer(dana, fin, '9500rune', 0), signedBy(dana)] }
  flagged.add(`ETH:${ethSender}`)
  await assert.rejects(checkOf([deposit, withdrawal], { [dana]: { rune: 9_500n } }, flaggedFunding)(dana, { denom: 'rune', amount: 9_500n }), refused)
  // The same position funded by a clean bank send: the withdrawal is clean, and so is the account.
  const cleanFunding = bankSend(10, alice, dana, '9000rune')
  await checkOf([cleanFunding, deposit, withdrawal], { [dana]: { rune: 9_500n } })(dana, { denom: 'rune', amount: 9_500n })
  // In the same message (a swap against FIN): what she paid in the message is the input, followed the same way.
  const flaggedBtc = { 10: paidOut({ to: dana, amount: '9000btc-btc', asset: 'BTC-BTC', inTxId: txId(11), from: ethSender, chain: 'ETH' }) }
  const swapCall: FakeTx = { height: 30, events: [message(EXECUTE, dana, 0), execute(fin, 0), transfer(fin, dana, '9000btc-btc', 0), transfer(dana, fin, '9500rune', 0), signedBy(dana)] }
  await assert.rejects(checkOf([swapCall], { [dana]: { rune: 9_500n, 'btc-btc': 0n } }, flaggedBtc)(dana, { denom: 'rune', amount: 9_500n }), refused)
  await checkOf([bankSend(10, alice, dana, '9000btc-btc'), swapCall], { [dana]: { rune: 9_500n } })(dana, { denom: 'rune', amount: 9_500n })
  // Nothing she ever paid FIN (a reward, an airdrop): FIN's and the signer's value, screened as any payout's sources, and nobody is flagged.
  await checkOf([withdrawal], { [dana]: { rune: 9_500n } })(dana, { denom: 'rune', amount: 9_500n })
  // Someone else's call: a keeper runs the claim of Dana's position. The keeper signed it, so the keeper is a source; flagged, it does not cover, but it
  // refuses only what needs it: 500 RUNE on a clean balance of 1,000,000.
  flagged.clear()
  flagged.add(`THOR:${keeper}`)
  const keeperClaim: FakeTx = { height: 30, events: [message(EXECUTE, keeper, 0), execute(fin, 0), transfer(dana, fin, '500rune', 0), signedBy(keeper)] }
  const kept = checkOf([bankSend(20, alice, dana, '1000000rune'), keeperClaim], { [dana]: { rune: 1_000_500n } })
  await kept(dana, { denom: 'rune', amount: 1_000_000n })
  await assert.rejects(kept(dana, { denom: 'rune', amount: 1_000_500n }), refused)
})

test('own funds (orderbook guard): FIN\'s order.withdraw naming the sub-wallet as owner marks the payout a claim; the same payout without it, for another owner or in another message does not', async () => {
  const withdrawn = (owner: string, index = 0): TxEvent => ({ type: 'wasm-rujira-fin/order.withdraw',
    attributes: attrs([['_contract_address', fin], ['owner', owner], ['price', 'fixed:1'], ['side', 'quote'], ['amount', '100']], index) })
  const txs: FakeTx[] = [creation, funded(15, subwallet, '1000rune'),
    // The deposit: the order is placed, a debit into the product.
    ownCallTx(30, [fin], [transfer(fin, subwallet, '100rune', 0)]),
    // A claim of filled proceeds in a later call of its own (an outside wallet "filled" the order at a rigged price: 500 for 100): FIN says so
    // and names the sub-wallet the owner.
    ownCallTx(40, [fin], [transfer(subwallet, fin, '500rune', 0), withdrawn(subwallet)]),
    // The same payout with no such event (a cancel, a withdrawal of the position), one naming another owner, and one from another contract.
    ownCallTx(50, [fin], [transfer(subwallet, fin, '10rune', 0)]),
    ownCallTx(55, [fin], [transfer(subwallet, fin, '11rune', 0), withdrawn(carol)]),
    ownCallTx(60, [fin], [transfer(subwallet, fin, '12rune', 0), { ...withdrawn(subwallet), attributes: attrs([['_contract_address', thor(77, 32)], ['owner', subwallet]], 0) }])]
  const report = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 1_433n } } }).chain, inSync()).sources(subwallet)
  const claims = report.flow.events.filter(event => event.kind === 'transfer' && event.from === fin && event.to === subwallet)
    .map(event => (event.kind === 'transfer' && event.credit?.kind === 'external' ? [event.at.height, event.credit.claim === true, event.credit.ownCall === true] : []))
  assert.deepEqual(claims, [[40, true, true], [50, false, true], [55, false, true], [60, false, true]])
  // The claim is own up to the 100 put in and 5 % of the 100 of it (5): 105 of the 500, which spends the contribution; the other payouts are capped
  // too (D12) and find nothing left of it, and the 900 that stayed are own. With FIN on the DAO's self-only list the claim stays capped (a user-priced
  // claim is capped whatever list names the contract) and the other payouts count in the position's proportion (33).
  const own = async (options: OwnFundsOptions) => Object.fromEntries((await readOwnFunds(report.flow, settle(report), options)).own)
  assert.deepEqual(await own({}), { rune: 900n + 105n })
  const selfOnlyFin = selfOnlyOf({ name: 'FIN as self-only', addresses: [fin] })
  const selfReport = await reader(fakeChain({ txs, balances: { [subwallet]: { rune: 1_433n } } }).chain, inSync(), { selfOnly: selfOnlyFin }).sources(subwallet)
  assert.deepEqual(Object.fromEntries((await readOwnFunds(selfReport.flow, settle(selfReport), {})).own), { rune: 900n + 105n + 33n })
})

// --- user-priced contracts: the one thing the node knows about products is data (userPriced.ts) -------------------------------------------

/** A list of user-priced contracts as the operator would write it. */
const listOf = (...entries: Array<Record<string, unknown>>) => parseUserPricedContracts(JSON.stringify({ format: 1, userPriced: entries }), { source: 'operator' })
/** The DAO's self-only list (pass 14, D12) as the policy file would carry it. */
const selfOnlyOf = (...entries: Array<Record<string, unknown>>) =>
  parseOwnFundsContractPolicy(JSON.stringify({ format: 2, selfOnly: entries, userPriced: [] }), { source: 'operator' }).selfOnly
/** The own value of a reading, per denomination, under these options. */
const ownValueOf = async (report: FundingReport, options: OwnFundsOptions = {}) => Object.fromEntries((await readOwnFunds(report.flow, settle(report), options)).own)

test('D12: every contract payout is capped at the market value of what was put in plus 5 %; only a contract on the DAO\'s self-only list keeps the proportional rule, and a user-priced one is capped whatever names it', async () => {
  const book = thor(60, 32)
  const plain = thor(61, 32)
  // The sub-wallet is funded with 1,000, puts 100 into each contract in its own calls and gets 500 back from each in a later call of its own (a fill at a
  // price somebody else made up). Neither contract is FIN, and nothing in the events names an order.
  const txs: FakeTx[] = [creation, funded(15, subwallet, '1000rune'),
    ownCallTx(30, [book], [transfer(book, subwallet, '100rune', 0)]),
    ownCallTx(31, [plain], [transfer(plain, subwallet, '100rune', 0)]),
    ownCallTx(40, [book], [transfer(subwallet, book, '500rune', 0)]),
    ownCallTx(41, [plain], [transfer(subwallet, plain, '500rune', 0)])]
  const balances = { [subwallet]: { rune: 1_800n } }
  const markOf = (report: FundingReport, contract: string) => {
    const credit = report.flow.events.find(event => event.kind === 'transfer' && event.from === contract && event.to === subwallet)
    return credit?.kind === 'transfer' && credit.credit?.kind === 'external' ? credit.credit.claim === true : undefined
  }
  const onTheList = await reader(fakeChain({ txs, balances }).chain, inSync(), { userPriced: listOf({ name: 'Another order book', addresses: [book] }) }).sources(subwallet)
  assert.deepEqual([markOf(onTheList, book), markOf(onTheList, plain)], [true, false])
  // Both contracts' 500 count 105 (the 100 put in and 5 % of them), listed or not: 800 left + 105 + 105.
  assert.deepEqual(await ownValueOf(onTheList), { rune: 1_010n })
  // The DAO's self-only list names `plain`: its 500 count in full (the proportional rule); `book`, user-priced, stays capped even if self-only names it too.
  const selfOnlyPlain = await reader(fakeChain({ txs, balances }).chain, inSync(),
    { userPriced: listOf({ name: 'Another order book', addresses: [book] }), selfOnly: selfOnlyOf({ name: 'Self-only', addresses: [plain, book] }) }).sources(subwallet)
  const selfMarkOf = (report: FundingReport, contract: string) => {
    const credit = report.flow.events.find(event => event.kind === 'transfer' && event.from === contract && event.to === subwallet)
    return credit?.kind === 'transfer' && credit.credit?.kind === 'external' ? credit.credit.selfOnly === true : undefined
  }
  assert.deepEqual([selfMarkOf(selfOnlyPlain, book), selfMarkOf(selfOnlyPlain, plain)], [false, true])
  assert.deepEqual(await ownValueOf(selfOnlyPlain), { rune: 1_405n })
  // The same history with the list that ships (FIN's claim event; the Ghost vaults' code, which no contract here runs), or no user-priced list: everything is capped.
  for (const list of [shippedUserPricedContracts(), listOf({ name: 'Nobody here', addresses: [thor(62, 32)] })]) {
    const unlisted = await reader(fakeChain({ txs, balances }).chain, inSync(), { userPriced: list }).sources(subwallet)
    assert.deepEqual([markOf(unlisted, book), markOf(unlisted, plain)], [false, false])
    assert.deepEqual(await ownValueOf(unlisted), { rune: 1_010n })
  }
})

test('user-priced contracts: a list can name a contract by its code checksum; the code is asked only then, once per contract, and a read that fails fails the reading', async () => {
  const book = thor(60, 32)
  const plain = thor(61, 32)
  const bookCode = 'ab'.repeat(32)
  const txs: FakeTx[] = [creation, funded(15, subwallet, '1000rune'),
    ownCallTx(30, [book], [transfer(book, subwallet, '100rune', 0)]), ownCallTx(31, [plain], [transfer(plain, subwallet, '100rune', 0)]),
    ownCallTx(40, [book], [transfer(subwallet, book, '500rune', 0)]), ownCallTx(41, [book], [transfer(subwallet, book, '1rune', 0)]),
    ownCallTx(42, [plain], [transfer(subwallet, plain, '500rune', 0)])]
  const balances = { [subwallet]: { rune: 1_801n } }
  const asked: string[] = []
  const recordsAsked: string[] = []
  let failing = false
  const withCodes = () => {
    const { chain } = fakeChain({ txs, balances })
    return { ...chain, contractCode: async (address: string) => {
      asked.push(address)
      if (failing) throw new Error('down')
      return address === book ? bookCode : 'cd'.repeat(32)
    },
    // FU-REVIEW4 H1: the self-only list reads each paying contract's record (both created by `alice`, administered by `carol`, one code each
    // from block 20: code 7 is the book's, 8 the other's).
    contractRecord: async (address: string, height: number) => {
      recordsAsked.push(address)
      if (failing) throw new Error('down')
      return { creator: alice, admin: carol, codes: [{ codeId: address === book ? '7' : '8', height: 20 }], complete: true, height }
    },
    codeChecksum: async (codeId: string) => (codeId === '7' ? bookCode : 'cd'.repeat(32)) } satisfies FundingChain
  }
  const byCode = listOf({ name: 'A book by its code', codeChecksums: [bookCode] })
  const report = await reader(withCodes(), inSync(), { userPriced: byCode }).sources(subwallet)
  // Every contract that paid the sub-wallet was asked once: the code of the first is the listed one, the other's is not.
  assert.deepEqual([...new Set(asked)].sort(), [book, plain].sort())
  assert.equal(asked.length, 2, 'once per contract, however many payouts')
  assert.deepEqual(await ownValueOf(report), { rune: 1_010n }, 'the 500 and the 1 of the listed code count 105 together, the other contract\'s 500 105 as well (D12)')
  // The DAO's self-only list by code: the book's 500 and 1 count in full (the proportional rule), the other contract's 500 stay capped: 800 + 501 + 105.
  recordsAsked.length = 0
  const selfByCode = await reader(withCodes(), inSync(), { selfOnly: selfOnlyOf({ name: 'A vault by its code', codeChecksums: [bookCode], creators: [alice], admins: [carol] }) }).sources(subwallet)
  assert.equal(recordsAsked.length, 2, 'once per contract for the self-only list too (its record answers every payout up to the reading)')
  assert.deepEqual(await ownValueOf(selfByCode), { rune: 1_406n })
  // FU-REVIEW4 H1: the same code under another creator or another admin is capped: 800 + 105 + 105.
  for (const deployment of [{ creators: [bob], admins: [carol] }, { creators: [alice], admins: [bob] }]) {
    const elsewhere = await reader(withCodes(), inSync(), { selfOnly: selfOnlyOf({ name: 'A vault by its code', codeChecksums: [bookCode], ...deployment }) }).sources(subwallet)
    assert.deepEqual(await ownValueOf(elsewhere), { rune: 1_010n }, JSON.stringify(deployment))
  }
  // The list that ships names one code, the Ghost vaults' (K-N6): each paying contract is asked once, neither runs it, so both stay capped.
  recordsAsked.length = 0
  const shipped = await reader(withCodes(), inSync()).sources(subwallet)
  assert.deepEqual([...new Set(recordsAsked)].sort(), [book, plain].sort())
  assert.deepEqual(await ownValueOf(shipped), { rune: 1_010n })
  // A chain that cannot read codes cannot serve such a list at all, and a failing read is unavailable, never "no such contract".
  const { contractCode: _none, ...noCodes } = fakeChain({ txs, balances }).chain
  assert.throws(() => reader(noCodes, inSync(), { userPriced: byCode }), /needs a chain that reads contract codes/)
  const { contractRecord: _noRecord, ...noRecords } = fakeChain({ txs, balances }).chain
  assert.throws(() => reader(noRecords, inSync()), /self-only list that binds a deployment needs a chain that reads contract records/)
  failing = true
  await assert.rejects(reader(withCodes(), inSync(), { userPriced: byCode }).sources(subwallet), FundingSourcesUnavailableError)
})

test('FU-REVIEW4 H1: a self-only entry by code judges every code the contract ran from the account\'s first payment into it to the payout (its history at the reading, never its code at the tip); a payout above the record kept reads it again', async () => {
  const vault = thor(63, 32)
  const listed = 'ab'.repeat(32)
  const other = 'cd'.repeat(32)
  const policy = selfOnlyOf({ name: 'A vault by its code', codeChecksums: [listed], creators: [alice], admins: [carol] })
  // Funded with 1,000, 100 into the vault at block 30, 500 back at 40: self-only gives 900 + 500, capped 900 + 105.
  const txs: FakeTx[] = [creation, funded(15, subwallet, '1000rune'),
    ownCallTx(30, [vault], [transfer(vault, subwallet, '100rune', 0)]), ownCallTx(40, [vault], [transfer(subwallet, vault, '500rune', 0)])]
  /** A chain whose vault has this code history (oldest first): the listed code is code 7, the other code 8. */
  const withHistory = (params: { txs: FakeTx[]; balances: Record<string, Record<string, bigint>>; height?: number }, codes: () => Array<{ checksum: string; height: number }>) => {
    const asked: number[] = []
    const { chain } = fakeChain(params)
    return {
      asked,
      chain: { ...chain,
        contractRecord: async (address: string, height: number) => {
          if (address !== vault) return undefined
          asked.push(height)
          return { creator: alice, admin: carol, codes: codes().filter(code => code.height <= height).map(code => ({ codeId: code.checksum === listed ? '7' : '8', height: code.height })),
            complete: true, height }
        },
        codeChecksum: async (codeId: string) => (codeId === '7' ? listed : other) } satisfies FundingChain,
    }
  }
  const balances = { [subwallet]: { rune: 1_400n } }
  const ownWith = async (codes: Array<{ checksum: string; height: number }>) =>
    ownValueOf(await reader(withHistory({ txs, balances }, () => codes).chain, inSync(), { selfOnly: policy }).sources(subwallet))
  for (const [what, codes, own] of [
    ['the listed code from before the deposit on', [{ checksum: listed, height: 20 }], 1_400n],
    ['migrated to the listed code before the deposit', [{ checksum: other, height: 12 }, { checksum: listed, height: 25 }], 1_400n],
    ['migrated to the listed code between the deposit and the payout', [{ checksum: other, height: 12 }, { checksum: listed, height: 35 }], 1_005n],
    ['another code when it paid, migrated to the listed code after (its code at the tip)', [{ checksum: other, height: 12 }, { checksum: listed, height: 45 }], 1_005n],
    ['a migration in the payout\'s own block (the code before it counts)', [{ checksum: other, height: 12 }, { checksum: listed, height: 40 }], 1_005n],
    ['a migration in the deposit\'s own block', [{ checksum: other, height: 12 }, { checksum: listed, height: 30 }], 1_005n],
    ['away from the listed code and back between the deposit and the payout', [{ checksum: listed, height: 20 }, { checksum: other, height: 33 }, { checksum: listed, height: 36 }], 1_005n],
    ['migrated away from the listed code only after the payout', [{ checksum: listed, height: 20 }, { checksum: other, height: 45 }], 1_400n],
  ] as Array<[string, Array<{ checksum: string; height: number }>, bigint]>) {
    assert.deepEqual(await ownWith(codes), { rune: own }, what)
  }
  // One reader, two readings: at 50 the vault runs the listed code; it is migrated to another at 55 and pays 100 more at 60. The reading at 70
  // reads its record again (the one kept was read at 50, below the payout) and caps the payout at 60; the payout at 40 stays self-only.
  const live = { txs: [...txs], balances: { [subwallet]: { rune: 1_400n } }, height: 50 }
  const history = [{ checksum: listed, height: 20 }]
  const { chain, asked } = withHistory(live, () => history)
  const same = reader(chain, inSync(), { selfOnly: policy })
  assert.deepEqual(await ownValueOf(await same.sources(subwallet)), { rune: 1_400n })
  history.push({ checksum: other, height: 55 })
  live.txs.push(ownCallTx(60, [vault], [transfer(subwallet, vault, '100rune', 0)]))
  live.balances[subwallet].rune = 1_500n
  live.height = 70
  const later = await same.sources(subwallet)
  assert.deepEqual(await ownValueOf(later), { rune: 1_400n }, 'the 100 paid under the other code are not own')
  assert.deepEqual(asked.map(height => height >= 60), [false, true], 'read at each reading\'s height, again only for the payout above the first record')
  // A record that is not of the height asked, or not a record, and a checksum that is none, are a failed read: no reading, never a verdict.
  const good = withHistory({ txs, balances }, () => [{ checksum: listed, height: 20 }]).chain
  for (const [what, change] of [
    ['a record of a later height', { contractRecord: async (address: string, height: number) => ({ ...(await good.contractRecord(address, height))!, height: height + 5 }) }],
    ['a record of an earlier height', { contractRecord: async (address: string, height: number) => ({ ...(await good.contractRecord(address, height))!, height: height - 1 }) }],
    ['a code after the height', { contractRecord: async (address: string, height: number) => ({ ...(await good.contractRecord(address, height))!, codes: [{ codeId: '7', height: height + 1 }] }) }],
    ['codes out of order', { contractRecord: async (address: string, height: number) => ({ ...(await good.contractRecord(address, height))!, codes: [{ codeId: '8', height: 25 }, { codeId: '7', height: 20 }] }) }],
    ['a code id that is no number', { contractRecord: async (address: string, height: number) => ({ ...(await good.contractRecord(address, height))!, codes: [{ codeId: listed, height: 20 }] }) }],
    ['no codes', { contractRecord: async (address: string, height: number) => ({ ...(await good.contractRecord(address, height))!, codes: [] }) }],
    ['no creator', { contractRecord: async (address: string, height: number) => ({ ...(await good.contractRecord(address, height))!, creator: '' }) }],
    ['a checksum that is none', { codeChecksum: async () => 'AB'.repeat(32) }],
  ] as Array<[string, Partial<FundingChain>]>) {
    await assert.rejects(reader({ ...good, ...change } as FundingChain, inSync(), { selfOnly: policy }).sources(subwallet), FundingSourcesUnavailableError, what)
  }
  assert.deepEqual(await ownValueOf(await reader(good, inSync(), { selfOnly: policy }).sources(subwallet)), { rune: 1_400n })
})

test('user-priced contracts: an entry with a claim event guards only the payout that event names, for the contracts the entry names or, with none, for any contract', async () => {
  const book = thor(60, 32)
  const other = thor(61, 32)
  const claimed = (contract: string, owner: string, index = 0): TxEvent => ({ type: 'wasm-some-book/order.claim',
    attributes: attrs([['_contract_address', contract], ['owner', owner], ['amount', '1']], index) })
  const txs: FakeTx[] = [creation, funded(15, subwallet, '1000rune'),
    ownCallTx(30, [book], [transfer(book, subwallet, '100rune', 0)]), ownCallTx(31, [other], [transfer(other, subwallet, '100rune', 0)]),
    // The listed contract pays with its claim event naming the sub-wallet, and without it; the other contract pays with the event too.
    ownCallTx(40, [book], [transfer(subwallet, book, '500rune', 0), claimed(book, subwallet)]),
    ownCallTx(50, [book], [transfer(subwallet, book, '7rune', 0)]),
    ownCallTx(60, [other], [transfer(subwallet, other, '500rune', 0), claimed(other, subwallet)])]
  const balances = { [subwallet]: { rune: 1_807n } }
  const marks = async (list: ReturnType<typeof listOf>) => {
    const report = await reader(fakeChain({ txs, balances }).chain, inSync(), { userPriced: list }).sources(subwallet)
    return report.flow.events.filter(event => event.kind === 'transfer' && event.to === subwallet && (event.from === book || event.from === other))
      .map(event => (event.kind === 'transfer' && event.credit?.kind === 'external' ? [event.at.height, event.credit.claim === true] : []))
  }
  const claim = { type: 'wasm-some-book/order.claim', owner: 'owner' }
  // With contracts named: only the listed contract's claim (the 7 it paid with no event keeps the plain rule; the other contract's event does not count).
  assert.deepEqual(await marks(listOf({ name: 'A book', addresses: [book], claimEvent: claim })), [[40, true], [50, false], [60, false]])
  // With none named: whichever contract emits the event (how the list that ships treats FIN).
  assert.deepEqual(await marks(listOf({ name: 'Any book', claimEvent: claim })), [[40, true], [50, false], [60, true]])
  // Without the claim event, every payout of the named contract.
  assert.deepEqual(await marks(listOf({ name: 'A book', addresses: [book] })), [[40, true], [50, true], [60, false]])
  // The event names another owner, or another attribute: no claim.
  assert.deepEqual(await marks(listOf({ name: 'Any book', claimEvent: { type: 'wasm-some-book/order.claim', owner: 'recipient' } })), [[40, false], [50, false], [60, false]])
})

