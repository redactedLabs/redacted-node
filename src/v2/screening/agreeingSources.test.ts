import assert = require('node:assert/strict')
import test = require('node:test')

import { createRelayMetrics } from '../metrics'
import {
  attrs, createdEvent, EXECUTE, executeEvent, fakeTracingChain, fakeTracingMidgard, FakeTx, messageEvent, signedByEvent, thor, transferEvent,
} from '../testing/fakeFundingChain'
import {
  combinePriceReferences, createAgreeingChain, createAgreeingMidgard, createLazyFundingChain, createProvidersFundingSourceReader, MAX_MIDGARD_ROUNDS, MAX_TIP_SKEW_BLOCKS,
  providerCallTimeoutMs,
} from './agreeingSources'
import { createDepositSourceCheck } from './depositSources'
import { V2DepositSourceRefusedError, V2ScreeningUnavailableError } from './errors'
import {
  FundingChain, FundingMidgard, FundingSourceReader, fundingSourceReader, FundingSourcesAnswerTooLargeError, FundingSourcesTooManyError, FundingSourcesUnavailableError,
  MidgardAction, moduleAccount, PriceReference, RECENT_CREDIT_BOUNDS, TxEvent, decodeTcyStakerResponse, encodeTcyStakerRequest, isNoTcyStaker,
} from './fundingSources'
import { createShieldAccounting } from './relayScreening'

// REDACTED_NODE_INDEX=providers: two independent sources, and the node acts only on what both answer alike (agreeingSources.ts).

const source = (overrides: Partial<FundingChain> = {}): FundingChain => ({
  height: async () => 100,
  blockTxCount: async () => 1,
  balances: async () => new Map([['rune', 5n], ['btc-btc', 7n]]),
  search: async () => ({ totalCount: 1, txs: [{ height: 90, index: 0, hash: 'AB', code: 0,
    events: [{ type: 'transfer', attributes: [{ key: 'recipient', value: 'thor1x' }, { key: 'amount', value: '5rune' }] }] }] }),
  blockSearch: async () => ({ totalCount: 2, heights: [90, 91] }),
  blockEvents: async () => [{ type: 'outbound', attributes: [{ key: 'coin', value: '1 BTC.BTC' }] }],
  isSubwallet: async () => true,
  contractCreator: async () => thor(1),
  contractCode: async () => 'ab'.repeat(32),
  contractRecord: async (_address, height) => ({ creator: thor(1), admin: thor(2), codes: [{ codeId: '7', height: 10 }], complete: true, height }),
  codeChecksum: async () => 'ab'.repeat(32),
  blockTime: async () => 1_700_000_000,
  earliestHeight: async () => 1,
  contractCreationHeight: async () => 1,
  knownRoot: async () => true,
  ...overrides,
})

const reasonOf = async (promise: Promise<unknown>) => {
  try { await promise } catch (error) { return error instanceof FundingSourcesUnavailableError ? error.reason : `other: ${(error as Error).name}` }
  return 'resolved'
}

test('the chain: what both sources answer alike is the answer; the encoding of an attribute and the order of a balance are no difference', async () => {
  const both = createAgreeingChain([source(), source({
    // The same answers in other forms: bytes for text, entries in another order.
    balances: async () => new Map([['btc-btc', 7n], ['rune', 5n]]),
    search: async () => ({ totalCount: 1, txs: [{ height: 90, index: 0, hash: 'AB', code: 0,
      events: [{ type: 'transfer', attributes: [{ key: new TextEncoder().encode('recipient'), value: 'thor1x' }, { key: 'amount', value: new TextEncoder().encode('5rune') }] }] }] }),
  })])
  assert.equal(await both.height(), 100)
  assert.equal(await both.blockTxCount(90), 1)
  assert.deepEqual([...await both.balances('thor1x', 90)], [['rune', 5n], ['btc-btc', 7n]])
  assert.equal((await both.search('q', 1, 10)).totalCount, 1)
  assert.deepEqual(await both.blockSearch('q', 1, 10), { totalCount: 2, heights: [90, 91] })
  assert.equal((await both.blockEvents(90)).length, 1)
  assert.equal(await both.isSubwallet('thor1x'), true)
  assert.equal(await both.contractCreator('thor1x'), thor(1))
  assert.equal(await both.contractCode!('thor1x'), 'ab'.repeat(32))
  assert.deepEqual(await both.contractRecord!('thor1x', 90), { creator: thor(1), admin: thor(2), codes: [{ codeId: '7', height: 10 }], complete: true, height: 90 })
  assert.equal(await both.codeChecksum!('7'), 'ab'.repeat(32))
  assert.equal(await both.blockTime!(90), 1_700_000_000)
  assert.equal(await both.earliestHeight!(), 1)
  assert.equal(await both.knownRoot('r', 90), true)
  // No creator on either: they agree there is none.
  assert.equal(await createAgreeingChain([source({ contractCreator: async () => undefined }), source({ contractCreator: async () => undefined })]).contractCreator('x'), undefined)
  // Sources that cannot read a contract's code or a block's time leave those out: the reader then refuses a list that needs them.
  const plain = createAgreeingChain([source({ contractCode: undefined, blockTime: undefined }), source()])
  assert.deepEqual([plain.contractCode, plain.blockTime], [undefined, undefined])
  // FU-REVIEW4 H1: a contract's record and a code's checksum only where every source reads both (the reader then refuses a list that binds a
  // deployment); no contract on either is the answer none.
  for (const lacking of [{ contractRecord: undefined }, { codeChecksum: undefined }]) {
    const partial = createAgreeingChain([source(lacking), source()])
    assert.deepEqual([partial.contractRecord, partial.codeChecksum], [undefined, undefined])
  }
  assert.equal(await createAgreeingChain([source({ contractRecord: async () => undefined }), source({ contractRecord: async () => undefined })]).contractRecord!('x', 90), undefined)
  assert.throws(() => createAgreeingChain([source()]), /two providers/)
})

test('REVIEW2-node L1: THORNode\'s record of a TCY stake through the agreeing chain (alike on both, or none) and the lazy one; its codec', async () => {
  const stake = (amount: bigint): Partial<FundingChain> => ({ tcyStake: async () => amount })
  assert.equal(await createAgreeingChain([source(stake(7n)), source(stake(7n))]).tcyStake!('thor1x', 90), 7n)
  assert.equal(await reasonOf(createAgreeingChain([source(stake(7n)), source(stake(8n))]).tcyStake!('thor1x', 90)), 'providers_disagree')
  // A source that cannot say: the agreeing chain cannot either (the reader then counts no reward own).
  assert.equal(createAgreeingChain([source(stake(7n)), source()]).tcyStake, undefined)
  const asked: Array<[string, number]> = []
  const lazy = createLazyFundingChain(async () => source({ tcyStake: async (address, height) => { asked.push([address, height]); return 9n } }))
  assert.deepEqual([await lazy.tcyStake!('thor1x', 90), asked], [9n, [['thor1x', 90]]])
  assert.equal(await reasonOf(createLazyFundingChain(async () => source()).tcyStake!('thor1x', 90)), 'read')
  // QueryTCYStakerRequest { address = 1; height = 2 }, both strings, as THORNode's proto has them.
  const field = (tag: number, value: string) => Buffer.concat([Buffer.of(tag, Buffer.byteLength(value)), Buffer.from(value)])
  assert.equal(Buffer.from(encodeTcyStakerRequest('thor1x', 90)).toString('hex'), Buffer.concat([field(0x0a, 'thor1x'), field(0x12, '90')]).toString('hex'))
  // QueryTCYStakerResponse { address = 1; amount = 2 }: the amount of the address asked, an unknown field passed over.
  const answer = (address: string, amount: string) => Uint8Array.from(Buffer.concat([field(0x0a, address), Buffer.of(0x18, 0x05), field(0x12, amount)]))
  assert.equal(decodeTcyStakerResponse(answer('thor1x', '10100000000'), 'thor1x'), 10_100_000_000n)
  for (const [bytes, label] of [[answer('thor1y', '5'), 'another address'], [answer('thor1x', 'many'), 'no number'], [answer('thor1x', ''), 'no amount'],
    [Uint8Array.of(0x0a, 0x20, 0x01), 'cut short']] as Array<[Uint8Array, string]>) {
    assert.throws(() => decodeTcyStakerResponse(bytes, 'thor1x'), FundingSourcesUnavailableError, label)
  }
  // THORNode's answer for an address with no stake (keeper GetTCYStaker) is none staked; any other error is not.
  assert.equal(isNoTcyStaker(new Error('Query failed with (6): rpc error: code = Unknown desc = fail to tcy staker: TCYStaker doesn\'t exist: thor1x')), true)
  assert.equal(isNoTcyStaker(new Error('Query failed with (6): connection refused')), false)
})

test('the chain: an answer one source changes is no reading: each primitive, counted, and a reading never rests on a disagreement', async () => {
  const metrics = createRelayMetrics()
  const lines: string[] = []
  const other: Array<[string, Partial<FundingChain>, (chain: FundingChain) => Promise<unknown>]> = [
    ['block_tx_count', { blockTxCount: async () => 2 }, chain => chain.blockTxCount(90)],
    ['balances', { balances: async () => new Map([['rune', 6n], ['btc-btc', 7n]]) }, chain => chain.balances('x', 90)],
    ['balances', { balances: async () => new Map([['rune', 5n]]) }, chain => chain.balances('x', 90)],
    ['search', { search: async () => ({ totalCount: 0, txs: [] }) }, chain => chain.search('q', 1, 10)],
    ['search', { search: async () => ({ totalCount: 1, txs: [{ height: 90, index: 0, hash: 'AB', code: 0,
      events: [{ type: 'transfer', attributes: [{ key: 'recipient', value: 'thor1y' }, { key: 'amount', value: '5rune' }] }] }] }) }, chain => chain.search('q', 1, 10)],
    ['search', { search: async () => ({ totalCount: 1, txs: [{ height: 90, index: 0, hash: 'AC', code: 0,
      events: [{ type: 'transfer', attributes: [{ key: 'recipient', value: 'thor1x' }, { key: 'amount', value: '5rune' }] }] }] }) }, chain => chain.search('q', 1, 10)],
    ['block_search', { blockSearch: async () => ({ totalCount: 2, heights: [90, 92] }) }, chain => chain.blockSearch('q', 1, 10)],
    ['block_events', { blockEvents: async () => [{ type: 'outbound', attributes: [{ key: 'coin', value: '2 BTC.BTC' }] }] }, chain => chain.blockEvents(90)],
    ['is_subwallet', { isSubwallet: async () => false }, chain => chain.isSubwallet('x')],
    ['contract_creator', { contractCreator: async () => undefined }, chain => chain.contractCreator('x')],
    ['contract_code', { contractCode: async () => 'cd'.repeat(32) }, chain => chain.contractCode!('x')],
    // FU-REVIEW4 H1: every part of a contract's record counts: its creator, its admin (or none), its codes and their heights, whether it is whole.
    ['contract_record', { contractRecord: async () => undefined }, chain => chain.contractRecord!('x', 90)],
    ['contract_record', { contractRecord: async (_address, height) => ({ creator: thor(3), admin: thor(2), codes: [{ codeId: '7', height: 10 }], complete: true, height }) },
      chain => chain.contractRecord!('x', 90)],
    ['contract_record', { contractRecord: async (_address, height) => ({ creator: thor(1), codes: [{ codeId: '7', height: 10 }], complete: true, height }) },
      chain => chain.contractRecord!('x', 90)],
    ['contract_record', { contractRecord: async (_address, height) => ({ creator: thor(1), admin: thor(2), codes: [{ codeId: '8', height: 10 }], complete: true, height }) },
      chain => chain.contractRecord!('x', 90)],
    ['contract_record', { contractRecord: async (_address, height) => ({ creator: thor(1), admin: thor(2), codes: [{ codeId: '7', height: 11 }], complete: true, height }) },
      chain => chain.contractRecord!('x', 90)],
    ['contract_record', { contractRecord: async (_address, height) => ({ creator: thor(1), admin: thor(2),
      codes: [{ codeId: '6', height: 5 }, { codeId: '7', height: 10 }], complete: true, height }) }, chain => chain.contractRecord!('x', 90)],
    ['contract_record', { contractRecord: async (_address, height) => ({ creator: thor(1), admin: thor(2), codes: [{ codeId: '7', height: 10 }], complete: false, height }) },
      chain => chain.contractRecord!('x', 90)],
    ['code_checksum', { codeChecksum: async () => 'cd'.repeat(32) }, chain => chain.codeChecksum!('7')],
    ['block_time', { blockTime: async () => 1_700_000_001 }, chain => chain.blockTime!(90)],
    ['known_root', { knownRoot: async () => false }, chain => chain.knownRoot('r', 90)],
  ]
  for (const [label, change, ask] of other) {
    // Whichever source is the odd one.
    for (const sources of [[source(), source(change)], [source(change), source()]]) {
      const chain = createAgreeingChain(sources, { metrics, log: line => lines.push(line) })
      assert.equal(await reasonOf(ask(chain)), 'providers_disagree', label)
    }
  }
  const counters = metrics.flush().counters
  for (const label of new Set(other.map(([name]) => name))) assert(counters[`screening.providers.disagree.${label}`] >= 2, label)
  // One fixed-text line an hour for each chain, naming no URL, address or answer.
  assert(lines.length >= 1 && lines.every(line => /^Relayer node: the index providers answer \w+ differently; nothing is read on them until they agree$/.test(line)))
})

test('the chain: a source that does not answer, or that is far behind, is unavailable; both saying "too long" is the answer', async () => {
  const down = () => { throw new Error('connect ECONNREFUSED https://provider.example/rpc') }
  const metrics = createRelayMetrics()
  const lines: string[] = []
  for (const sources of [[source(), source({ search: async () => down() })], [source({ search: async () => down() }), source()],
    [source({ search: async () => down() }), source({ search: async () => down() })]]) {
    const chain = createAgreeingChain(sources, { metrics, log: line => lines.push(line) })
    assert.equal(await reasonOf(chain.search('q', 1, 10)), 'providers_unavailable')
    // Again at once: counted, not said again (one line an hour per kind).
    assert.equal(await reasonOf(chain.search('q', 1, 10)), 'providers_unavailable')
  }
  assert.equal(metrics.flush().counters['screening.providers.unavailable'], 6)
  // The log names no host and no error text: one fixed line for each of the three nodes, never two for the same.
  assert.deepEqual(lines, Array(3).fill('Relayer node: an index source did not answer (search); nothing is read on the index providers until both do'))
  // Both answering that the history is beyond what a node reads is a bound, never a guess; a mix is unavailable.
  const tooMany = createAgreeingChain([source({ balances: async () => { throw new FundingSourcesTooManyError() } }), source({ balances: async () => { throw new FundingSourcesTooManyError() } })])
  assert.equal(await reasonOf(tooMany.balances('x', 1)), 'other: FundingSourcesTooManyError')
  const tooLarge = () => { throw new FundingSourcesAnswerTooLargeError() }
  assert.equal(await reasonOf(createAgreeingChain([source({ search: async () => tooLarge() }), source({ search: async () => tooLarge() })]).search('q', 1, 1)),
    'other: FundingSourcesAnswerTooLargeError')
  assert.equal(await reasonOf(createAgreeingChain([source({ search: async () => tooLarge() }), source()]).search('q', 1, 1)), 'providers_unavailable')
  // The height both have reached; a tip more than MAX_TIP_SKEW_BLOCKS behind the other is no basis.
  assert.equal(await createAgreeingChain([source({ height: async () => 105 }), source({ height: async () => 101 })]).height(), 101)
  assert.equal(await createAgreeingChain([source({ height: async () => 100 + MAX_TIP_SKEW_BLOCKS }), source({ height: async () => 100 })]).height(), 100)
  const behind = createAgreeingChain([source({ height: async () => 100 + MAX_TIP_SKEW_BLOCKS + 1 }), source({ height: async () => 100 })], { metrics })
  assert.equal(await reasonOf(behind.height()), 'providers_behind')
  assert.equal(metrics.flush().counters['screening.providers.behind'], 1)
  for (const bad of [0, -1, Number.NaN, 1.5]) assert.equal(await reasonOf(createAgreeingChain([source({ height: async () => bad }), source()]).height()), 'providers_disagree', String(bad))
})

const action = (height: number, amount = '1', extra: Partial<MidgardAction> = {}): MidgardAction => ({
  height: String(height), type: 'swap', status: 'success',
  in: [{ address: thor(9), coins: [{ asset: 'THOR.RUNE', amount }], txID: height.toString(16).toUpperCase().padStart(64, '0') }],
  out: [{ address: thor(9), coins: [{ asset: 'BTC.BTC', amount: '1' }], height: String(height) }], ...extra,
})
/** Every action of a stream, page after page, as the reader asks for them. */
const drain = async (midgard: FundingMidgard, address = thor(9)) => {
  const seen: MidgardAction[] = []
  const pages: number[] = []
  for (let token: string | undefined, round = 0; round < 100; round++) {
    const page = await midgard.actions(address, token)
    pages.push(page.actions.length)
    seen.push(...page.actions)
    token = page.nextPageToken
    if (!token) return { seen, pages }
  }
  throw new Error('never ends')
}

test('the chain: the first block both hold is the later of their first blocks; an answer that is no block, or a source that cannot say, leaves none', async () => {
  const first = (a: number, b: number) => createAgreeingChain([source({ earliestHeight: async () => a }), source({ earliestHeight: async () => b })])
  assert.equal(await first(1, 568_000).earliestHeight!(), 568_000)
  assert.equal(await first(568_000, 1).earliestHeight!(), 568_000)
  assert.equal(await first(0, 0).earliestHeight!(), 0)
  for (const bad of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) assert.equal(await reasonOf(first(1, bad).earliestHeight!()), 'providers_disagree', String(bad))
  assert.equal(await reasonOf(createAgreeingChain([source({ earliestHeight: async () => { throw new Error('down') } }), source()]).earliestHeight!()), 'providers_unavailable')
  // A source that has no such answer: the pair has none, and the reader of providers then reads no window at all.
  assert.equal(createAgreeingChain([source({ earliestHeight: undefined }), source()]).earliestHeight, undefined)
  const lazy = createLazyFundingChain(async () => source({ earliestHeight: undefined }))
  await assert.rejects(lazy.earliestHeight!(), FundingSourcesUnavailableError)
  assert.equal(await createLazyFundingChain(async () => source({ earliestHeight: async () => 7 })).earliestHeight!(), 7)
})

test('the chain: the creation of a contract is read through both, and they must agree on it; a source that cannot say leaves none', async () => {
  const creation = (a: number | undefined, b: number | undefined) => createAgreeingChain([source({ contractCreationHeight: async () => a }), source({ contractCreationHeight: async () => b })])
  assert.equal(await creation(100, 100).contractCreationHeight!(thor(60, 32)), 100)
  assert.equal(await creation(undefined, undefined).contractCreationHeight!(thor(60, 32)), undefined)
  assert.equal(await reasonOf(creation(100, 101).contractCreationHeight!(thor(60, 32))), 'providers_disagree')
  assert.equal(await reasonOf(creation(100, undefined).contractCreationHeight!(thor(60, 32))), 'providers_disagree')
  assert.equal(await reasonOf(createAgreeingChain([source({ contractCreationHeight: async () => { throw new Error('no such contract') } }), source({ contractCreationHeight: async () => 100 })])
    .contractCreationHeight!(thor(60, 32))), 'providers_unavailable')
  assert.equal(createAgreeingChain([source({ contractCreationHeight: undefined }), source({ contractCreationHeight: async () => 1 })]).contractCreationHeight, undefined)
  const lazy = createLazyFundingChain(async () => source({ contractCreationHeight: undefined }))
  await assert.rejects(lazy.contractCreationHeight!(thor(60, 32)), FundingSourcesUnavailableError)
  assert.equal(await createLazyFundingChain(async () => source({ contractCreationHeight: async () => 42 })).contractCreationHeight!(thor(60, 32)), 42)
})

test('Midgard: its height is the lowest of the sources, and none when one is not in sync or they are far apart', async () => {
  const at = (height: number | undefined | 'down'): FundingMidgard => ({
    height: async () => { if (height === 'down') throw new Error('down'); return height },
    actions: async () => ({ actions: [] }),
  })
  assert.equal(await createAgreeingMidgard([at(105), at(101)]).height(), 101)
  assert.equal(await createAgreeingMidgard([at(100), at(undefined)]).height(), undefined)
  assert.equal(await createAgreeingMidgard([at(undefined), at(100)]).height(), undefined)
  assert.equal(await createAgreeingMidgard([at(100 + MAX_TIP_SKEW_BLOCKS + 1), at(100)]).height(), undefined)
  assert.equal(await reasonOf(createAgreeingMidgard([at(100), at('down')]).height()), 'providers_unavailable')
  assert.throws(() => createAgreeingMidgard([at(1)]), /two providers/)
})

test('Midgard: a height that is no positive integer is no answer, and never leaves the agreed height unusable', async () => {
  for (const bad of [Number.NaN, 0, -3, 1.5, Number.POSITIVE_INFINITY]) {
    const broken: FundingMidgard = { height: async () => bad, actions: async () => ({ actions: [] }) }
    const fine: FundingMidgard = { height: async () => 100, actions: async () => ({ actions: [] }) }
    assert.equal(await reasonOf(createAgreeingMidgard([broken, fine]).height()), 'providers_disagree', String(bad))
    assert.equal(await reasonOf(createAgreeingMidgard([fine, broken]).height()), 'providers_disagree', String(bad))
  }
  // A source that answers a bad height once and a good one after: what it lists is still listed, nothing is filtered away for good.
  let answers = [Number.NaN, 100, 100]
  const history = Array.from({ length: 6 }, (_, index) => action(100 - index, String(100 - index)))
  const flaky: FundingMidgard = { height: async () => answers.shift() ?? 100, actions: async () => ({ actions: history }) }
  const steady: FundingMidgard = { height: async () => 100, actions: async () => ({ actions: history }) }
  const merged = createAgreeingMidgard([flaky, steady])
  assert.equal(await reasonOf(merged.height()), 'providers_disagree')
  assert.equal(await merged.height(), 100)
  assert.equal((await merged.actions(thor(9))).actions.length, 6)
})

test('Midgard: a page is what the sources list alike up to the height both have; their pages end at different actions, and nothing is lost or repeated', async () => {
  // 23 actions, newest first, heights 100 down to 78. The first source is a block ahead: it already has one at height 101 and two at 102.
  const history = Array.from({ length: 23 }, (_, index) => action(100 - index, String(100 - index)))
  const ahead = [action(102, 'a'), action(102, 'b'), action(101, 'c'), ...history]
  const make = (list: MidgardAction[], height: number, pageSize: number) => fakeTracingMidgard({ height, actions: { [thor(9)]: list }, pageSize }).midgard
  const merged = createAgreeingMidgard([make(ahead, 102, 5), make(history, 100, 7)])
  assert.equal(await merged.height(), 100)
  const { seen, pages } = await drain(merged)
  // Exactly the actions both list, up to height 100, each once and in order.
  assert.deepEqual(seen.map(item => item.height), history.map(item => item.height))
  assert.deepEqual(seen.map(item => item.in[0].coins[0].amount), history.map(item => item.in[0].coins[0].amount))
  assert(pages.length > 1 && pages.every(count => count > 0), `several pages, none empty: ${pages}`)
  // Another way round, and with the same page size: the same stream.
  const reverse = createAgreeingMidgard([make(history, 100, 4), make(ahead, 102, 4)])
  await reverse.height()
  assert.deepEqual((await drain(reverse)).seen.map(item => item.height), history.map(item => item.height))
  // Pages that hold nothing above the height of one source (its first page is all newer): the others are asked on.
  const newer = Array.from({ length: 8 }, (_, index) => action(113 - index))
  const skewed = createAgreeingMidgard([make([...newer, ...history.slice(0, 3)], 113, 4), make(history.slice(0, 3), 105, 4)])
  await skewed.height()
  assert.deepEqual((await drain(skewed)).seen.map(item => item.height), ['100', '99', '98'])
  // `metadata` is nothing the reader uses and differs between versions of Midgard: no difference.
  const quiet = createAgreeingMidgard([make(history.map(item => ({ ...item, metadata: { swap: { liquidityFee: '1' } } })), 100, 50), make(history, 100, 50)])
  await quiet.height()
  assert.equal((await drain(quiet)).seen.length, history.length)
  // An empty history is an empty answer.
  const none = createAgreeingMidgard([make([], 100, 5), make([], 100, 5)])
  await none.height()
  assert.deepEqual(await none.actions(thor(9)), { actions: [] })
})

test('Midgard: a difference in an action, a source that ends early or a token that is none make the actions unavailable', async () => {
  const history = Array.from({ length: 12 }, (_, index) => action(100 - index, String(100 - index)))
  const make = (list: MidgardAction[], pageSize = 5) => fakeTracingMidgard({ height: 100, actions: { [thor(9)]: list }, pageSize }).midgard
  const metrics = createRelayMetrics()
  const run = async (a: MidgardAction[], b: MidgardAction[]) => {
    const merged = createAgreeingMidgard([make(a), make(b)], { metrics })
    await merged.height()
    return reasonOf(drain(merged))
  }
  assert.equal(await run(history, history), 'resolved')
  // One amount differs, deep in the history (the third page).
  assert.equal(await run(history, history.map((item, index) => (index === 10 ? action(90, '999') : item))), 'providers_disagree')
  // One lists an action more, or fewer, inside the same range.
  assert.equal(await run(history, [history[0], ...history.slice(2)]), 'providers_disagree')
  assert.equal(await run(history, [...history, action(60)]), 'providers_disagree')
  assert.equal(await run([...history, action(60)], history), 'providers_disagree')
  // One lists nothing at all where the other lists some.
  assert.equal(await run(history, []), 'providers_disagree')
  // The status of an action, and its payout's height, are read: a difference there is a difference.
  assert.equal(await run(history, history.map((item, index) => (index === 0 ? { ...item, status: 'pending' } : item))), 'providers_disagree')
  assert(metrics.flush().counters['screening.providers.disagree.midgard_actions'] >= 6)
  // A token the reader did not get from these sources, or one that is damaged, is unavailable, never a fresh start.
  const merged = createAgreeingMidgard([make(history), make(history)])
  await merged.height()
  assert.equal(await reasonOf(merged.actions(thor(9), 'not-a-token')), 'providers_unavailable')
  assert.equal(await reasonOf(merged.actions(thor(9), Buffer.from(JSON.stringify([{ next: 5 }])).toString('base64url'))), 'providers_unavailable')
  // A source that is down while the page is asked.
  const broken: FundingMidgard = { height: async () => 100, actions: async () => { throw new Error('down') } }
  const half = createAgreeingMidgard([make(history), broken])
  await half.height()
  assert.equal(await reasonOf(half.actions(thor(9))), 'providers_unavailable')
  // Without a height first, the bound is asked for.
  const fresh = createAgreeingMidgard([make(history), make(history)])
  assert.equal((await fresh.actions(thor(9))).actions.length, 5)
})

test('Midgard: pages that never reach an action both can compare end in "unavailable" after a bounded number of rounds, never in a loop', async () => {
  // Every page of both sources lies wholly above the height both have aggregated, and says there is more.
  let asked = 0
  const endless: FundingMidgard = { height: async () => 100, actions: async () => { asked++; return { actions: [action(150)], nextPageToken: 'more' } } }
  const merged = createAgreeingMidgard([endless, { ...endless }])
  assert.equal(await reasonOf(merged.actions(thor(9))), 'providers_unavailable')
  assert.equal(asked, 2 * MAX_MIDGARD_ROUNDS, 'each round asks each source once, and the rounds are bounded')
})

test('prices: where every source has one the range is the widest of theirs, so a source can only make an own-funds return wait; none from any source is no price', async () => {
  const priced = (low: [bigint, bigint], high: [bigint, bigint]): PriceReference => ({
    runePrice: async () => ({ low: { num: low[0], den: low[1] }, high: { num: high[0], den: high[1] } }),
  })
  const combined = combinePriceReferences([priced([100n, 1n], [110n, 1n]), priced([98n, 1n], [125n, 1n])])!
  assert.deepEqual(await combined.runePrice('btc-btc', 1), { low: { num: 98n, den: 1n }, high: { num: 125n, den: 1n } })
  // A single price stands for a range whose ends are equal.
  assert.deepEqual(await combinePriceReferences([{ runePrice: async () => ({ num: 100n, den: 1n }) }, priced([99n, 1n], [101n, 1n])])!.runePrice('x', 1),
    { low: { num: 99n, den: 1n }, high: { num: 101n, den: 1n } })
  // One source without a price, one that fails, or no reference at all: the denomination stays unpriced (foreign), never a refusal.
  assert.equal(await combinePriceReferences([priced([1n, 1n], [1n, 1n]), { runePrice: async () => undefined }])!.runePrice('x', 1), undefined)
  assert.equal(await combinePriceReferences([priced([1n, 1n], [1n, 1n]), { runePrice: async () => { throw new Error('down') } }])!.runePrice('x', 1), undefined)
  assert.equal(combinePriceReferences([priced([1n, 1n], [1n, 1n]), undefined]), undefined)
  assert.equal(combinePriceReferences([]), undefined)
})

test('a provider that hangs ends before the reader\'s own bound does, so that it is counted and logged as a provider\'s', () => {
  for (const readerBound of [8_000, 4_000, 30_000, 2_500]) {
    const call = providerCallTimeoutMs(readerBound)
    // The tracing RPC's transport bound is the call's plus 2 s (createFundingChain); a Midgard call's is the call's.
    assert(call + 2_000 < readerBound || call === 1_000, String(readerBound))
    assert(call >= 1_000)
  }
  assert.equal(providerCallTimeoutMs(8_000), 5_000)
})

test('a provider that is down at start does not stop the node: its tracing RPC connects on first use and again after a failure', async () => {
  let connects = 0
  let failing = true
  const lazy = createLazyFundingChain(async () => { connects++; if (failing) throw new Error('down'); return source() })
  assert.equal(connects, 0, 'nothing is asked at start')
  await assert.rejects(lazy.height(), /down/)
  await assert.rejects(lazy.balances('x', 1), /down/)
  assert.equal(connects, 2, 'asked again after a failure')
  failing = false
  assert.equal(await lazy.height(), 100)
  assert.deepEqual(await Promise.all([lazy.isSubwallet('x'), lazy.contractCode!('x'), lazy.blockTime!(1), lazy.knownRoot('r', 1)]), [true, 'ab'.repeat(32), 1_700_000_000, true])
  assert.equal(connects, 3, 'once connected, it stays')
  // A chain that cannot read codes or times is no reason to answer a guess.
  // FU-REVIEW4 H1: a contract's record at the height asked, and a code id's checksum, from the chain it connected.
  assert.deepEqual(await lazy.contractRecord!('x', 90), { creator: thor(1), admin: thor(2), codes: [{ codeId: '7', height: 10 }], complete: true, height: 90 })
  assert.equal(await lazy.codeChecksum!('7'), 'ab'.repeat(32))
  const limited = createLazyFundingChain(async () => source({ contractCode: undefined, blockTime: undefined, contractRecord: undefined, codeChecksum: undefined }))
  await assert.rejects(limited.contractRecord!('x', 90), FundingSourcesUnavailableError)
  await assert.rejects(limited.codeChecksum!('7'), FundingSourcesUnavailableError)
  await assert.rejects(limited.contractCode!('x'), FundingSourcesUnavailableError)
  await assert.rejects(limited.blockTime!(1), FundingSourcesUnavailableError)
})

// --- the reader over two sources: the same history gives the same reading; anything else gives none --------------------------------------

const proxy = thor(1, 32)
const subwallet = thor(9, 32)
const alice = thor(3)
const relayer = thor(2)
const creation: FakeTx = { height: 10, events: [createdEvent(subwallet), messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), signedByEvent(relayer)] }
const payment = (amount: string, from = alice): FakeTx => ({ height: 20,
  events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', from, 0), transferEvent(subwallet, from, amount, 0), signedByEvent(from)] })
const history = (amount = '50rune', balance = 50n) => ({ txs: [creation, payment(amount)], balances: { [subwallet]: { rune: balance } }, proxy, subwallet })
const chainOf = (params: ReturnType<typeof history> & { height?: number }) => fakeTracingChain(params).chain
const insync = (height = 1_000) => fakeTracingMidgard({ height }).midgard

const providersOf = (a: FundingChain, b: FundingChain, extra: { metrics?: ReturnType<typeof createRelayMetrics>; midgards?: [FundingMidgard, FundingMidgard] } = {}) => {
  const urls = [{ rpc: 'https://provider-1.example/rpc', midgard: 'https://provider-1.example/midgard' }, { rpc: 'https://provider-2.example/rpc', midgard: 'https://provider-2.example/midgard' }]
  const chains = [a, b]
  const midgards = extra.midgards ?? [insync(), insync()]
  return createProvidersFundingSourceReader({
    providers: urls, proxyContract: proxy, chainId: 'thorchain-1', ...(extra.metrics ? { metrics: extra.metrics } : {}),
    open: provider => ({ chain: chains[urls.indexOf(provider)], midgard: midgards[urls.indexOf(provider)] }),
  })
}

test('the reader over two providers: the same history gives the same reading as one source alone; a block of difference in their tips changes nothing', async () => {
  const alone = await fundingSourceReader({ chain: chainOf(history()), midgard: insync(), proxyContract: proxy }).sources(subwallet)
  const together = await providersOf(chainOf(history()), chainOf(history())).sources(subwallet)
  assert.deepEqual(together.flow.events, alone.flow.events)
  assert.deepEqual([...together.balances], [...alone.balances])
  assert.equal(together.height, alone.height)
  // One is a block ahead: the reading is pinned two blocks below the lower tip, as for any single source.
  const ahead = await providersOf(chainOf({ ...history(), height: 1_001 }), chainOf(history()), { midgards: [insync(1_001), insync()] }).sources(subwallet)
  assert.equal(ahead.height, 998)
  assert.deepEqual(ahead.flow.events, alone.flow.events)
})

test('the reader over two providers: a hidden credit, a changed amount, a provider that is down or behind: no reading, never a pass', async () => {
  const metrics = createRelayMetrics()
  const read = (a: ReturnType<typeof chainOf>, b: ReturnType<typeof chainOf>, midgards?: [FundingMidgard, FundingMidgard]) =>
    reasonOf(providersOf(a, b, { metrics, ...(midgards ? { midgards } : {}) }).sources(subwallet))
  const honest = () => chainOf(history())
  assert.equal(await read(honest(), honest()), 'resolved')
  // One provider hides the payment that funded the sub-wallet (and its balance): the other still lists it.
  const hiding = { txs: [creation], balances: { [subwallet]: { rune: 0n } }, proxy, subwallet }
  assert.equal(await read(honest(), chainOf(hiding)), 'providers_disagree')
  assert.equal(await read(chainOf(hiding), honest()), 'providers_disagree')
  // One shows another sender for the same transfer (a flagged payer made to look clean), or another amount.
  assert.equal(await read(honest(), chainOf({ ...history(), txs: [creation, payment('50rune', thor(7))] })), 'providers_disagree')
  assert.equal(await read(honest(), chainOf(history('51rune', 51n))), 'providers_disagree')
  // One is down; one is far behind; Midgard of one is out of sync.
  const down = { ...honest(), height: async (): Promise<number> => { throw new Error('down') } }
  assert.equal(await read(honest(), down), 'providers_unavailable')
  assert.equal(await read(chainOf({ ...history(), height: 1_000 + MAX_TIP_SKEW_BLOCKS + 1 }), honest()), 'providers_behind')
  const lagging = await providersOf(honest(), honest(), { metrics, midgards: [insync(), fakeTracingMidgard({ height: undefined }).midgard] }).sources(subwallet).catch(error => error)
  assert(lagging instanceof FundingSourcesUnavailableError && lagging.reason === 'midgard_behind', 'Midgard out of sync is what the reader already answers')
  const counters = metrics.flush().counters
  assert(counters['screening.providers.disagree.search'] >= 3 || counters['screening.providers.disagree.balances'] >= 1)
  assert(counters['screening.providers.unavailable'] >= 1 && counters['screening.providers.behind'] >= 1)
})

test('a provider that failed for a moment is no verdict on the history: the next reading is not answered from a remembered failure', async () => {
  // The shielded sub-wallet's own history: one source fails its first query about it. A failed full reading is remembered for a minute,
  // but only when the history is to blame; an index provider that did not answer is everyone's state.
  const flawed = (chain: FundingChain, matches: (query: string) => boolean): FundingChain => {
    let failed = false
    return { ...chain, search: async (query, page, perPage) => {
      if (!failed && matches(query)) { failed = true; throw new Error('down') }
      return chain.search(query, page, perPage)
    } }
  }
  const reader = providersOf(flawed(chainOf(history()), query => query.includes(subwallet)), chainOf(history()))
  assert.equal(await reasonOf(reader.sources(subwallet)), 'providers_unavailable')
  assert.equal(await reasonOf(reader.sources(subwallet)), 'resolved', 'the provider is back: the history is read afresh')
  // A sub-wallet that paid the shielded one: one source fails its query about the payer. The reading waits for the providers (503); it
  // never completes with the payer held back, and the next reading, with both answering, traces it.
  const payer = thor(61, 32)
  const txs: FakeTx[] = [creation,
    { height: 11, events: [createdEvent(payer), messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), signedByEvent(relayer)] },
    { height: 20, events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', alice, 0), transferEvent(payer, alice, '10rune', 0), signedByEvent(alice)] },
    { height: 30, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), executeEvent(payer, 0), transferEvent(subwallet, payer, '10rune', 0), signedByEvent(relayer)] }]
  const params = { txs, balances: { [subwallet]: { rune: 10n }, [payer]: {} }, subwallets: [subwallet, payer], proxy, subwallet }
  const payerOnly = (query: string) => query.includes(payer) && !query.startsWith(`transfer.recipient='${subwallet}`)
  const both = providersOf(flawed(fakeTracingChain(params).chain, payerOnly), fakeTracingChain(params).chain)
  assert.equal(await reasonOf(both.sources(subwallet)), 'providers_unavailable')
  const report = await both.sources(subwallet)
  assert.deepEqual([report.flow.traced, report.flow.unfollowed], [[subwallet, payer], []])
})

test('providers: the index must hold the whole window of a deposit\'s source check; a provider whose history starts inside it makes the check unavailable', async () => {
  const visit = async () => false
  const height = 1_000_000
  // The reading is two blocks below the tip, and its window is the 432,000 blocks before that: it starts at the block after them.
  const start = height - 2 - RECENT_CREDIT_BOUNDS.lookbackBlocks + 1
  const read = (a: number, b: number) => reasonOf(providersOf(
    fakeTracingChain({ ...history(), height, earliest: a }).chain, fakeTracingChain({ ...history(), height, earliest: b }).chain,
    { midgards: [insync(height), insync(height)] }).recentCredits!(subwallet, ['rune'], { visit }))
  assert.equal(await read(1, 1), 'resolved', 'a chain with its whole history')
  assert.equal(await read(start, 1), 'resolved', 'a history that starts at the window\'s first block holds all of it')
  assert.equal(await read(start + 1, 1), 'index_incomplete', 'one block short: read in part, silently, if it were read')
  assert.equal(await read(1, start + 1), 'index_incomplete', 'the later of the two first blocks counts')
  assert.equal(await read(start + 1, start + 1), 'index_incomplete')
  // A chain that cannot say where it starts is no basis for a window; the operator's own index is never asked (as it always was).
  const mute = (chain: FundingChain): FundingChain => ({ ...chain, earliestHeight: undefined })
  const silent = providersOf(mute(chainOf(history())), mute(chainOf(history())))
  assert.equal(await reasonOf(silent.recentCredits!(subwallet, ['rune'], { visit })), 'index_incomplete')
  const own = fundingSourceReader({ chain: fakeTracingChain({ ...history(), height, earliest: height }).chain, midgard: insync(height), proxyContract: proxy })
  assert.equal(await reasonOf(own.recentCredits!(subwallet, ['rune'], { visit })), 'resolved', 'own: unchanged, whatever the first block')
  // A shield's reading needs the sub-wallet's creation in the index, which it checks as ever: the window is no part of it.
  assert.equal(await reasonOf(providersOf(chainOf(history()), chainOf(history())).sources(subwallet)), 'resolved')
})

test('providers: what a depositor paid into a contract is read however long ago, so the index must hold the contract\'s whole life, or the payment is invisible and the payout reads as the contract\'s own', async () => {
  const book = thor(60, 32)
  const paid: FakeTx = { height: 100, events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', alice, 0), transferEvent(book, alice, '100rune', 0), signedByEvent(alice)] }
  const read = (earliest: number, createdAt: number | undefined, mute = false) => {
    const chain = () => {
      const made = fakeTracingChain({ txs: [paid], balances: {}, proxy, subwallet, height: 1_000, earliest, ...(createdAt === undefined ? {} : { createdAt: { [book]: createdAt } }) }).chain
      return mute ? { ...made, contractCreationHeight: undefined } : made
    }
    return providersOf(chain(), chain()).recentPayments!(alice, book, { before: 900, limit: 5 })
  }
  // The index starts at block 500, after the payment at block 100 and long after the contract (block 50): nothing is read, and the answer is not "no payment".
  assert.equal(await reasonOf(read(500, 50)), 'index_incomplete')
  // From the contract's creation on, the payment is in the index and is found.
  const found = await read(50, 50)
  assert.deepEqual(found.map(item => [item.height, item.coins.map(coin => `${coin.amount}${coin.denom}`)]), [[100, ['100rune']]])
  assert.equal((await read(1, 50)).length, 1)
  // A contract younger than the first block the index holds has no history before it: all of its life is there, so the reading goes on
  // (the stand-in still lists the payment at block 100, which no real chain could hold for a contract created at block 600).
  assert.equal(await reasonOf(read(500, 600)), 'resolved')
  // A chain that cannot say when a contract was created, or has no record of it, is no basis.
  assert.equal(await reasonOf(read(1, 50, true)), 'index_incomplete')
  assert.equal(await reasonOf(read(1, undefined)), 'resolved', 'the stand-in answers 1 when it is not told')
  const unknown = providersOf(fakeTracingChain({ txs: [paid], balances: {}, proxy, subwallet }).chain,
    { ...fakeTracingChain({ txs: [paid], balances: {}, proxy, subwallet }).chain, contractCreationHeight: async () => undefined })
  assert.equal(await reasonOf(unknown.recentPayments!(alice, book, { before: 900, limit: 5 })), 'providers_disagree')
  // Both without a record (the address is no contract, or the chain does not keep one): the creation is unknown, and so is the reach.
  const norecord = () => ({ ...fakeTracingChain({ txs: [paid], balances: {}, proxy, subwallet }).chain, contractCreationHeight: async () => undefined })
  assert.equal(await reasonOf(providersOf(norecord(), norecord()).recentPayments!(alice, book, { before: 900, limit: 5 })), 'index_incomplete')
  for (const bad of [0, -5, Number.NaN, 1.5]) {
    const odd = () => ({ ...fakeTracingChain({ txs: [paid], balances: {}, proxy, subwallet }).chain, contractCreationHeight: async () => bad })
    assert.equal(await reasonOf(providersOf(odd(), odd()).recentPayments!(alice, book, { before: 900, limit: 5 })), 'index_incomplete', String(bad))
  }
  // The gap itself: an index that starts at block 500 does not have the payment of block 100 (a pruned node answers with what it has, and no
  // error). The operator's own index is not asked about its first block (as it always was) and reads no payment; the providers refuse.
  const pruned = () => fakeTracingChain({ txs: [], balances: {}, proxy, subwallet, height: 1_000, earliest: 500, createdAt: { [book]: 50 } }).chain
  const own = fundingSourceReader({ chain: pruned(), midgard: insync(), proxyContract: proxy })
  assert.deepEqual(await own.recentPayments!(alice, book, { before: 900, limit: 5 }), [])
  assert.equal(await reasonOf(providersOf(pruned(), pruned()).recentPayments!(alice, book, { before: 900, limit: 5 })), 'index_incomplete')
})

test('providers: a module account that paid the depositor is no contract and has no creation to hold the index to; that is no reason to refuse, for the payments or for the deposit', async () => {
  const denom = moduleAccount('denom')
  const minter = thor(62, 32)
  const toModule: FakeTx = { height: 100, events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', alice, 0), transferEvent(denom, alice, '7rune', 0), signedByEvent(alice)] }
  const found = (list: Array<{ height: number; coins: Array<{ denom: string; amount: bigint }> }>) =>
    list.map(item => [item.height, item.coins.map(coin => `${coin.amount}${coin.denom}`)])
  // The stand-in answers as the real chain does: an address that is no contract has no creation, and asking for it is an error. It is asked of
  // a contract alone, never of the module account.
  const params = { txs: [toModule], balances: {}, proxy, subwallet, height: 1_000 }
  await assert.rejects(fakeTracingChain(params).chain.contractCreationHeight!(denom))
  const asked: string[] = []
  const watching = (earliest: number): FundingChain => {
    const chain = fakeTracingChain({ ...params, earliest }).chain
    return { ...chain, contractCreationHeight: async address => { asked.push(address); return chain.contractCreationHeight!(address) } }
  }
  for (const earliest of [1, 500]) {
    const payments = await providersOf(watching(earliest), watching(earliest)).recentPayments!(alice, denom, { before: 900, limit: 5 })
    assert.deepEqual(found(payments), [[100, ['7rune']]], `the first block ${earliest} is compared with nothing: a module account has no creation`)
  }
  assert.deepEqual(asked, [])
  // A contract is still asked, and still refused when the history starts after its creation (the test above); the operator's own index reads as before.
  const own = fundingSourceReader({ chain: fakeTracingChain(params).chain, midgard: insync(), proxyContract: proxy })
  assert.deepEqual(found(await own.recentPayments!(alice, denom, { before: 900, limit: 5 })), [[100, ['7rune']]])

  // The deposit this is about: alice claims a reward that a contract mints to her through `denom`, with no funds in the message. The module
  // pays her, nobody paid a contract, so what funded the credit is the credit's own sources, screened as any credit's.
  const claim: FakeTx = { height: 30, events: [messageEvent(EXECUTE, alice, 0), executeEvent(minter, 0), transferEvent(alice, denom, '5000x/reward', 0), signedByEvent(alice)] }
  const reward = { txs: [claim], balances: { [alice]: { 'x/reward': 5_000n } }, proxy, subwallet, height: 1_000 }
  const dust = { maxCredit: 0n, maxPerWindow: 0n, windowBlocks: 14_400 }
  const screening = (verdict: 'clean' | 'flagged') => ({
    verdicts: async (targets: Array<{ chain: string; address: string }>) => new Map(targets.map(target => [`${target.chain}:${target.address}`, verdict])),
    sameKeyFlags: async () => new Set<string>(),
  }) as never
  const check = (verdict: 'clean' | 'flagged', reader: ReturnType<typeof providersOf>) => createDepositSourceCheck({ screener: screening(verdict), fundingSources: reader, dust })!
  const providers = () => providersOf(fakeTracingChain(reward).chain, fakeTracingChain(reward).chain)
  await check('clean', providers())(alice, { denom: 'x/reward', amount: 5_000n })
  // The screening really ran: the same credit from a flagged source is refused, as the operator's own index refuses it.
  await assert.rejects(check('flagged', providers())(alice, { denom: 'x/reward', amount: 5_000n }), V2DepositSourceRefusedError)
  const ownReward = () => fundingSourceReader({ chain: fakeTracingChain(reward).chain, midgard: insync(), proxyContract: proxy })
  await check('clean', ownReward())(alice, { denom: 'x/reward', amount: 5_000n })
  await assert.rejects(check('flagged', ownReward())(alice, { denom: 'x/reward', amount: 5_000n }), V2DepositSourceRefusedError)
})

test('providers that answer a history otherwise are a history in doubt: the failed reading is answered again for a minute without being read again, and a paying sub-wallet they dispute is held back', async () => {
  const hides = (chain: FundingChain, matches: (query: string) => boolean): FundingChain => ({ ...chain, search: async (query, page, perPage) =>
    (matches(query) ? { totalCount: 0, txs: [] } : chain.search(query, page, perPage)) })
  // The shielded sub-wallet's own history: one provider hides what funded it. The first reading fails, the second is answered from that
  // failure and reads nothing.
  const first = fakeTracingChain(history())
  const reader = providersOf(first.chain, hides(chainOf(history()), query => query.includes(subwallet)))
  assert.equal(await reasonOf(reader.sources(subwallet)), 'providers_disagree')
  const reads = first.calls.search
  assert(reads > 0)
  assert.equal(await reasonOf(reader.sources(subwallet)), 'providers_disagree')
  assert.equal(first.calls.search, reads, 'the history is not read again within the minute')
  // A sub-wallet that paid it, whose history they dispute: not traced, what it paid is held back, and the reading goes on.
  const payer = thor(61, 32)
  const txs: FakeTx[] = [creation,
    { height: 11, events: [createdEvent(payer), messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), signedByEvent(relayer)] },
    { height: 20, events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', alice, 0), transferEvent(payer, alice, '10rune', 0), signedByEvent(alice)] },
    { height: 30, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), executeEvent(payer, 0), transferEvent(subwallet, payer, '10rune', 0), signedByEvent(relayer)] }]
  const params = { txs, balances: { [subwallet]: { rune: 10n }, [payer]: {} }, subwallets: [subwallet, payer], proxy, subwallet }
  const payerOnly = (query: string) => query.includes(payer) && !query.startsWith(`transfer.recipient='${subwallet}`)
  const disputed = await providersOf(fakeTracingChain(params).chain, hides(fakeTracingChain(params).chain, payerOnly)).sources(subwallet)
  assert.deepEqual([disputed.flow.traced, disputed.flow.unfollowed], [[subwallet], [payer]])
})

test('a payer whose history the providers dispute is held back for a minute, not ten, and is traced when they agree again; one that cannot be read otherwise waits the ten minutes', async () => {
  const payer = thor(61, 32)
  const txs: FakeTx[] = [creation,
    { height: 11, events: [createdEvent(payer), messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), signedByEvent(relayer)] },
    { height: 20, events: [messageEvent('/cosmos.bank.v1beta1.MsgSend', alice, 0), transferEvent(payer, alice, '10rune', 0), signedByEvent(alice)] },
    { height: 30, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), executeEvent(payer, 0), transferEvent(subwallet, payer, '10rune', 0), signedByEvent(relayer)] }]
  const params = { txs, balances: { [subwallet]: { rune: 10n }, [payer]: {} }, subwallets: [subwallet, payer], proxy, subwallet }
  const payerOnly = (query: string) => query.includes(payer) && !query.startsWith(`transfer.recipient='${subwallet}`)
  let now = 1_000_000
  let broken = true
  // One provider that hides the payer's history, and a chain that fails on it: while `broken` is set.
  const hiding = (chain: FundingChain): FundingChain => ({ ...chain, search: async (query, page, perPage) =>
    (broken && payerOnly(query) ? { totalCount: 0, txs: [] } : chain.search(query, page, perPage)) })
  const failing = (chain: FundingChain): FundingChain => ({ ...chain, search: async (query, page, perPage) => {
    if (broken && payerOnly(query)) throw new Error('the index fails')
    return chain.search(query, page, perPage)
  } })
  const unfollowed = async (reader: FundingSourceReader) => (await reader.sources(subwallet)).flow.unfollowed
  const minutes = (count: number) => count * 60_000

  const disputing = fundingSourceReader({
    chain: createAgreeingChain([fakeTracingChain(params).chain, hiding(fakeTracingChain(params).chain)]), midgard: createAgreeingMidgard([insync(), insync()]),
    proxyContract: proxy, requireHistoryReach: true, clock: () => now,
  })
  assert.deepEqual(await unfollowed(disputing), [payer])
  broken = false
  now += minutes(0.5)
  assert.deepEqual(await unfollowed(disputing), [payer], 'within the minute it is held back, whatever the providers say now')
  now += minutes(0.5) + 1_000
  assert.deepEqual(await unfollowed(disputing), [], 'after it they are asked again, agree, and the payer is traced')

  broken = true
  now = 5_000_000
  const unreadable = fundingSourceReader({ chain: failing(fakeTracingChain(params).chain), midgard: insync(), proxyContract: proxy, clock: () => now })
  assert.deepEqual(await unfollowed(unreadable), [payer])
  broken = false
  now += minutes(1) + 1_000
  assert.deepEqual(await unfollowed(unreadable), [payer], 'a history that could not be read stays held back for ten minutes')
  now += minutes(9)
  assert.deepEqual(await unfollowed(unreadable), [])
})

test('a disagreement is "unavailable" for deposits and shields, as any other missing basis: 503, nothing signed', async () => {
  const metrics = createRelayMetrics()
  const hiding = { txs: [creation], balances: { [subwallet]: { rune: 0n } }, proxy, subwallet }
  const screener = { verdicts: async () => new Map<string, 'clean' | 'flagged' | 'unscreenable'>(), sameKeyFlags: async () => new Set<string>() } as never
  // A shield: the accounting answers the unavailable error of a reading that failed, and counts why.
  const reader = providersOf(chainOf(history()), chainOf(hiding))
  const accounting = createShieldAccounting({ screener, fundingSources: reader, metrics })
  await assert.rejects(accounting.account(subwallet), (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 30)
  assert.equal(metrics.flush().counters['screening.funding_sources.providers_disagree'], 1)
  // A direct deposit's source check: the same.
  const check = createDepositSourceCheck({ screener, fundingSources: reader, metrics })!
  await assert.rejects(check(subwallet, { denom: 'rune', amount: 50n }), V2ScreeningUnavailableError)
  // Both sources agreeing and the depositor's money clean: the same check passes.
  const agreeing = createDepositSourceCheck({ screener: { verdicts: async (targets: Array<{ chain: string; address: string }>) =>
    new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const])), sameKeyFlags: async () => new Set<string>() } as never,
  fundingSources: providersOf(chainOf(history()), chainOf(history())) })!
  await agreeing(subwallet, { denom: 'rune', amount: 50n })
})

test('the reader over two providers names a contract by its code only through both: the codes they report must agree', async () => {
  const book = thor(60, 32)
  const txs: FakeTx[] = [creation, { height: 15, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), { type: 'wasm', attributes: attrs([['_contract_address', proxy], ['action', 'reserve_transfer'], ['action_kind', '2']], 0) },
    transferEvent(subwallet, proxy, '100rune', 0), signedByEvent(relayer)] },
  { height: 30, events: [messageEvent(EXECUTE, relayer, 0), executeEvent(proxy, 0), executeEvent(subwallet, 0), executeEvent(book, 0), transferEvent(subwallet, book, '10rune', 0), signedByEvent(relayer)] }]
  const params = { txs, balances: { [subwallet]: { rune: 110n } }, proxy, subwallet }
  const list = (await import('./userPriced')).parseUserPricedContracts(JSON.stringify({ format: 1, userPriced: [{ name: 'A book by code', codeChecksums: ['ab'.repeat(32)] }] }), { source: 'operator' })
  const make = (codeA: string, codeB: string) => {
    const a = fakeTracingChain({ ...params, codes: { [book]: codeA } }).chain
    const b = fakeTracingChain({ ...params, codes: { [book]: codeB } }).chain
    const urls = [{ rpc: 'https://provider-1.example/rpc', midgard: 'https://provider-1.example/midgard' }, { rpc: 'https://provider-2.example/rpc', midgard: 'https://provider-2.example/midgard' }]
    return createProvidersFundingSourceReader({ providers: urls, proxyContract: proxy, chainId: 'thorchain-1', userPriced: list,
      open: provider => ({ chain: [a, b][urls.indexOf(provider)], midgard: insync() }) })
  }
  assert.equal(await reasonOf(make('ab'.repeat(32), 'ab'.repeat(32)).sources(subwallet)), 'resolved')
  // The sources do not read the same code for the same contract: there is no reading.
  assert.equal(await reasonOf(make('ab'.repeat(32), 'cd'.repeat(32)).sources(subwallet)), 'providers_disagree')
})
