import assert = require('node:assert/strict')
import test = require('node:test')

import { createRelayMetrics } from '../metrics'
import { createAgreeingSwapQueries } from './agreeingSources'
import { FundingSourcesAnswerTooLargeError, FundingSourcesUnavailableError } from './fundingSources'
import { BinaryWriter } from 'cosmjs-types/binary'

import {
  createSwapQueue, decodeLimitSwaps, decodeStreamingSwaps, decodeSwapDetails, decodeSwapQueue, encodeLimitSwapsRequest, encodeStreamingSwapsRequest,
  encodeSwapDetailsRequest, encodeSwapQueueRequest, inboundIdOf, isSwapNotFound, SWAP_QUEUE_MAX_LOOKUPS, SWAP_QUEUE_MAX_QUEUED, SWAP_QUEUE_MAX_STREAMING,
  ThornodeStreamingSwap, ThornodeSwap, ThornodeSwapQueries,
} from './thornodeSwapQueue'

// REVIEW2-node H1: the swaps THORNode itself still holds for an account (thornodeSwapQueue.ts). The bytes below were encoded by protobufjs
// 7.5.9 from THORNode 3.21.0's own .proto files (reports/final-audit-2026-11-18/review2-fix-node-proto-fixtures.cjs.txt and its .json), so the
// decoders are checked against an independent encoder of THORNode's schema.
const FIXTURES = {
  limitSwapsResponse: '0aad030a9c030af0010a4030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303145120454484f521a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a1b0a110a0342544312034254431a03425443300112043130303018083a1b3d3c3a54484f522e52554e453a783a39393939393939393939393912120a0454484f52120452554e451a0452554e451a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734220c3939393939393939393939392a0032013058016002680070f6047a300800100220012880053204313030303a013042033430304a0534353030305201035a0d6c696d6974206e6f74206d6574800101880100120539393939391882e10120be700a94030a8e030ae5010a42414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241422d32120454484f521a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a1b0a120a0454484f52120452554e451a0452554e45120335303018083a0e3d3c3a4254432d4254433a783a3112120a0454484f52120452554e451a0452554e451a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734220c3939393939393939393939392a0032013058016002680070f6047a2d08001002200128800532033530303a01304201304a0534353030305201035a0d6c696d6974206e6f74206d65748001018801001201310ab7030ab4030a8a020a4030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303241120454484f521a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a480a3e0a03455448122f555344432d3058413042383639393143363231384233364331443139443441324539454230434533363036454234381a0455534443300112043730303018083a083d3c3a723a783a3112120a0454484f52120452554e451a0452554e451a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734220c3939393939393939393939392a0032013058016002680070f6047a2e0800100220012880053204373030303a01304201304a0534353030305201035a0d6c696d6974206e6f74206d6574800101880100120a08001064180320002800',
  streamingSwapsResponse: '0abb010a403030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030314510a09c011802200128a09c013201303a074254432d425443420954484f522e52554e454a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a6474656868736532357037345204313030305a033530306205343530303078f6040a610a42414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241422d323a0954484f522e52554e4542074254432d425443520231305a013078000a87010a40303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303032413a334554482d555344432d3058413042383639393143363231384233364331443139443441324539454230434533363036454234385204373030305a043639393978c8e201',
  swapDetailsResponse: '0a99030aeb010a4030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303145120454484f521a3f74686f723171737273326a7976397939666670676e307568376173717138743765707134673970753375706d6a72347566376c686130727173737037677135222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a1b0a110a0342544312034254431a03425443300112043130303018083a163d3a54484f522e52554e453a3a302f32303030302f3212120a0454484f52120452554e451a0452554e451a3f74686f723171737273326a7976397939666670676e307568376173717138743765707134673970753375706d6a72347566376c686130727173737037677135220c3939393939393939393939392a003201305800600268a09c0170f6047a3008a09c01100220012880053204313030303a01304201304a0534353030305201035a0d6c696d6974206e6f74206d657480010188010012067175657565641a08616476616e636564',
  limitSwapsRequest: '0a05323934333210641864323f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734',
  limitSwapsRequestFirst: '0a05323934333210001864323f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734',
  streamingSwapsRequest: '0a053239343332',
  swapDetailsRequest: '0a42414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241422d3212053239343332',
  // REVIEW3-node: reports/final-audit-2026-11-18/review3-fix-node-proto-fixtures.cjs.txt and its .json (the fixtures above unchanged).
  swapQueueResponse: '0adc020ae2010a4030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303145120454484f521a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a1b0a110a0342544312034254431a03425443300112043130303018083a0d3d3a54484f522e52554e453a7812120a0454484f52120452554e451a0452554e451a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734220c3939393939393939393939392a0032013058006000680070f6048001018801000ade020ae4010a42414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241424142414241422d32120454484f521a3f74686f723171737273326a7976397939666670676e307568376173717138743765707134673970753375706d6a72347566376c686130727173737037677135222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a1b0a110a0342544312034254431a03425443300112043830303018083a0d3d3a54484f522e52554e453a7912120a0454484f52120452554e451a0452554e451a3f74686f723171737273326a7976397939666670676e307568376173717138743765707134673970753375706d6a72347566376c686130727173737037677135220c3939393939393939393939392a0032013058006000680070f6048001018801000ac9020ae2010a58354b64334e42554164556e68797a656e4577564c793970424b78537758764539464d50795234554b5a76706536453341674c7233705a633863587250636231456331755a3556456e52673155467872365750427778725474120454484f521a2c37784b587467324357383764393754584a5344706244356a426b68655471413833545a52754a6f7367417355222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a160a0f0a03534f4c1203534f4c1a03534f4c12013518083a0d3d3a54484f522e52554e453a7a12120a0454484f52120452554e451a0452554e451a2c37784b587467324357383764393754584a5344706244356a426b68655471413833545a52754a6f7367417355220c3939393939393939393939392a0032013058006000680070f6048001018801000aaf020aca010a42305843304646454543304646454543304646454543304646454543304646454543304646454543304646454543304646454543304646454543304646454543304645120454484f521a2a307864386461366266323639363461663964376565643965303365353334313564333761613936303435222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a160a0f0a0345544812034554481a0345544812013618083a0d3d3a54484f522e52554e453a7712120a0454484f52120452554e451a0452554e451a2a307864386461366266323639363461663964376565643965303365353334313564333761613936303435220c3939393939393939393939392a0032013058006000680070f6048001018801000ac9030a98020a4030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303241120454484f521a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734222b74686f72316739386379336e396d6d6a72706e3073786d6e36336c7a74656c65726133376e386e363763302a480a3e0a03455448122f555344432d3058413042383639393143363231384233364331443139443441324539454230434533363036454234381a0455534443300112043730303018083a163d3a54484f522e52554e453a3a302f32303030302f3212120a0454484f52120452554e451a0452554e451a3f74686f72317179333532657566343078373771667267346e636e3237646175716a78337438337834756d6d637079647a6b307a647465686873653235703734220c3939393939393939393939392a003201305800600268a09c0170f6047a3308a09c01100220012880053204373030303a01304204363030304a0534353030305201035a0d6c696d6974206e6f74206d6574800101880100',
  swapQueueRequest: '0a053239343332',
  streamingSwapsOtherChains: '0a780a58354b64334e42554164556e68797a656e4577564c793970424b78537758764539464d50795234554b5a76706536453341674c7233705a633863587250636231456331755a3556456e526731554678723657504277787254743a07534f4c2e534f4c420954484f522e52554e455201355a013178c8e2010a600a423058433046464545433046464545433046464545433046464545433046464545433046464545433046464545433046464545433046464545433046464545433046453a074554482e45544842074254432e4254435201365a013078c9e2010a620a40303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303031453a074254432d425443420954484f522e52554e455204313030305a013078f604',
}
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'))
const hexOf = (value: Uint8Array) => Buffer.from(value).toString('hex')
const ACCOUNT = 'thor1qy352euf40x77qfrg4ncn27dauqjx3t83x4ummcpydzk0zdtehhse25p74'
const STRANGER = 'thor1qsrs2jyv9y9ffpgn0uh7asqq8t7epq4g9pu3upmjr4uf7lha0rqssp7gq5'
const ID1 = '0'.repeat(62) + '1E'
const ID2 = 'AB'.repeat(32) + '-2'
const ID3 = '0'.repeat(62) + '2A'
const USDC = 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
/** Inbounds of other chains as THORNode spells them (common/tx.go NewTxID): Solana's base58, case kept; an EVM chain's `0X` and 64 hex. */
const SOL_ID = '5Kd3NBUAdUnhyzenEwVLy9pBKxSwXvE9FMPyR4UKZvpe6E3AgLr3pZc8cXrPcb1Ec1uZ5VEnRg1UFxr6WPBwxrTt'
const ETH_ID = '0XC0FFEEC0FFEEC0FFEEC0FFEEC0FFEEC0FFEEC0FFEEC0FFEEC0FFEEC0FFEEC0FE'

test('the decoders read THORNode\'s LimitSwaps, StreamingSwaps and SwapDetails answers as THORNode\'s schema encodes them', () => {
  assert.deepEqual(decodeLimitSwaps(bytes(FIXTURES.limitSwapsResponse)), {
    swaps: [
      { id: ID1, from: ACCOUNT, denom: 'btc-btc', deposit: 1_000n, swapped: 400n, limit: true },
      // A limit swap of RUNE: no secured coin (RUNE left the account at the deposit).
      { id: ID2, from: ACCOUNT, deposit: 500n, swapped: 0n, limit: true },
      { id: ID3, from: ACCOUNT, denom: USDC, deposit: 7_000n, swapped: 0n, limit: true },
    ],
    total: 3, hasNext: false,
  })
  assert.deepEqual(decodeStreamingSwaps(bytes(FIXTURES.streamingSwapsResponse)), [
    { id: ID1, denom: 'btc-btc', deposit: 1_000n, swapped: 500n, initialHeight: 630 },
    { id: ID2, deposit: 10n, swapped: 0n, initialHeight: 0 },
    { id: ID3, denom: USDC, deposit: 7_000n, swapped: 6_999n, initialHeight: 29_000 },
  ])
  assert.deepEqual(decodeSwapDetails(bytes(FIXTURES.swapDetailsResponse)),
    { id: ID1, from: STRANGER, denom: 'btc-btc', deposit: 1_000n, swapped: 0n, limit: false })
  // Anything malformed is no answer.
  assert.throws(() => decodeLimitSwaps(bytes('0a03ffffff')), FundingSourcesUnavailableError)
  assert.throws(() => decodeStreamingSwaps(bytes('0a020a00')), FundingSourcesUnavailableError)
})

test('the requests are THORNode\'s QueryLimitSwapsRequest, QueryStreamingSwapsRequest and QuerySwapDetailsRequest', () => {
  assert.equal(hexOf(encodeLimitSwapsRequest(ACCOUNT, 29_432, 100, 100)), FIXTURES.limitSwapsRequest)
  // Offset 0 is proto3's default and is left out, as THORNode's own encoder does (protobufjs writes it as `10 00`).
  assert.equal(hexOf(encodeLimitSwapsRequest(ACCOUNT, 29_432, 0, 100)), FIXTURES.limitSwapsRequestFirst.replace('1000', ''))
  assert.equal(hexOf(encodeStreamingSwapsRequest(29_432)), FIXTURES.streamingSwapsRequest)
  assert.equal(hexOf(encodeSwapDetailsRequest(ID2, 29_432)), FIXTURES.swapDetailsRequest)
  assert.equal(isSwapNotFound(new Error(`Query failed with (2): swap with tx_id ${ID1} not found in any queue`)), true)
  assert.equal(isSwapNotFound(new Error('Query failed with (38): failed to load state at height')), false)
})

/** THORNode's queue over a table: the account's limit swaps (paged), the streaming swaps, each swap's record, the whole queue; every call counted. */
const fakeQueries = (table: { limit?: ThornodeSwap[]; streaming?: ThornodeStreamingSwap[]; details?: ThornodeSwap[]; queue?: ThornodeSwap[]; pageSize?: number }) => {
  const calls = { limit: 0, streaming: 0, details: [] as string[], queue: 0 }
  const queries: ThornodeSwapQueries = {
    async limitSwaps(sender, _height, offset, limit) {
      calls.limit++
      const all = (table.limit ?? []).filter(swap => swap.from === sender)
      const size = Math.min(limit, table.pageSize ?? limit)
      const swaps = all.slice(offset, offset + size)
      return { swaps, total: all.length, hasNext: offset + swaps.length < all.length }
    },
    async streamingSwaps() {
      calls.streaming++
      return table.streaming ?? []
    },
    async swapDetails(id) {
      calls.details.push(id)
      return (table.details ?? []).find(swap => swap.id === id)
    },
    async swapQueue() {
      calls.queue++
      return table.queue ?? []
    },
  }
  return { queries, calls }
}
const hash = (seed: number) => seed.toString(16).toUpperCase().padStart(64, '0')
const limitSwap = (seed: number, from: string, denom: string, deposit: bigint, swapped = 0n): ThornodeSwap =>
  ({ id: hash(seed), from, denom, deposit, swapped, limit: true })
const streamingSwap = (seed: number, denom: string, deposit: bigint, swapped: bigint, initialHeight: number): ThornodeStreamingSwap =>
  ({ id: hash(seed), denom, deposit, swapped, initialHeight })
const marketRecord = (seed: number, from: string, denom: string, deposit: bigint): ThornodeSwap =>
  ({ id: hash(seed), from, denom, deposit, swapped: 0n, limit: false })
const HELD = new Set(['btc-btc', 'eth-eth'])
const WINDOW = { from: 1_000, txs: new Set([hash(77)]) }
/** REVIEW3-node: the same window on a tracing RPC whose first block is 1,000, the window's start below it. */
const PARTIAL = { ...WINDOW, partial: true }

test('the account\'s limit swaps of any age, the rest of their deposit; a coin it does not hold and one fully swapped take nothing', async () => {
  const { queries, calls } = fakeQueries({ pageSize: 2, limit: [
    limitSwap(1, ACCOUNT, 'btc-btc', 1_000n, 400n),
    limitSwap(2, ACCOUNT, 'eth-eth', 50n, 50n),
    limitSwap(3, ACCOUNT, 'doge-doge', 9n),
    limitSwap(4, ACCOUNT, 'eth-eth', 70n),
    limitSwap(5, STRANGER, 'btc-btc', 5_000n),
  ] })
  const queue = createSwapQueue({ queries })
  assert.deepEqual(await queue.queued(ACCOUNT, 30_000, HELD, WINDOW), [
    { id: hash(1), denom: 'btc-btc', rest: 600n },
    { id: hash(4), denom: 'eth-eth', rest: 70n },
  ])
  // Two pages of two (THORNode's page size), no streaming swap looked up, the whole queue not asked (the window was read in full).
  assert.equal(calls.limit, 2)
  assert.deepEqual(calls.details, [])
  assert.equal(calls.queue, 0)
  // Nothing held: no question asked.
  assert.deepEqual(await queue.queued(ACCOUNT, 30_000, new Set(), WINDOW), [])
  assert.equal(calls.limit, 2)
})

test('a streaming swap is the account\'s where THORNode\'s record names it: looked up once; one that entered the queue inside the window from no call of the account is another\'s, unasked', async () => {
  const { queries, calls } = fakeQueries({
    streaming: [
      // Old (before the window): the account's, and a stranger's.
      streamingSwap(10, 'btc-btc', 1_000n, 500n, 630),
      streamingSwap(11, 'btc-btc', 8_000n, 0n, 640),
      // Inside the window, from a call of the account (its hash is among the window's calls).
      streamingSwap(77, 'eth-eth', 300n, 100n, 1_200),
      // Inside the window, from no call of the account.
      streamingSwap(12, 'btc-btc', 9_000n, 0n, 1_500),
      // A coin the account does not hold.
      streamingSwap(13, 'doge-doge', 9_000n, 0n, 640),
      // THORNode no longer holds its record (a module's swap under another index).
      streamingSwap(14, 'btc-btc', 9_000n, 0n, 650),
    ],
    details: [marketRecord(10, ACCOUNT, 'btc-btc', 1_000n), marketRecord(11, STRANGER, 'btc-btc', 8_000n), marketRecord(77, ACCOUNT, 'eth-eth', 300n)],
  })
  const metrics = createRelayMetrics()
  const queue = createSwapQueue({ queries, metrics })
  const expected = [{ id: hash(10), denom: 'btc-btc', rest: 500n }, { id: hash(77), denom: 'eth-eth', rest: 200n }]
  assert.deepEqual(await queue.queued(ACCOUNT, 30_000, HELD, WINDOW), expected)
  assert.deepEqual(calls.details, [hash(10), hash(11), hash(77), hash(14)])
  // A sender read once is kept: the next reading asks only for the one THORNode had no record of.
  assert.deepEqual(await queue.queued(ACCOUNT, 30_001, HELD, WINDOW), expected)
  assert.deepEqual(calls.details, [hash(10), hash(11), hash(77), hash(14), hash(14)])
  assert.equal(metrics.flush().counters['screening.senders.swap_queue.held'], 2)
})

test('a limit swap THORNode lists among both is counted once; more limit swaps or more senders to look up than the bounds: unknown; an answer beyond its cap: unknown; a failure: unavailable', async () => {
  const both = fakeQueries({ limit: [limitSwap(1, ACCOUNT, 'btc-btc', 1_000n)], streaming: [streamingSwap(1, 'btc-btc', 1_000n, 0n, 630)] })
  assert.deepEqual(await createSwapQueue({ queries: both.queries }).queued(ACCOUNT, 30_000, HELD, WINDOW), [{ id: hash(1), denom: 'btc-btc', rest: 1_000n }])
  assert.deepEqual(both.calls.details, [])

  const many = fakeQueries({ limit: Array.from({ length: 4 }, (_, index) => limitSwap(index + 1, ACCOUNT, 'btc-btc', 1n)) })
  assert.equal(await createSwapQueue({ queries: many.queries, maxLimitSwaps: 3 }).queued(ACCOUNT, 30_000, HELD, WINDOW), 'unknown')

  const lookups = fakeQueries({ streaming: Array.from({ length: SWAP_QUEUE_MAX_LOOKUPS + 1 }, (_, index) => streamingSwap(100 + index, 'btc-btc', 1n, 0n, 630)) })
  const metrics = createRelayMetrics()
  assert.equal(await createSwapQueue({ queries: lookups.queries, metrics }).queued(ACCOUNT, 30_000, HELD, WINDOW), 'unknown')
  assert.equal(lookups.calls.details.length, SWAP_QUEUE_MAX_LOOKUPS)
  assert.equal(metrics.flush().counters['screening.senders.swap_queue.too_many_lookups'], 1)

  const large: ThornodeSwapQueries = { ...both.queries, streamingSwaps: async () => { throw new FundingSourcesAnswerTooLargeError() } }
  assert.equal(await createSwapQueue({ queries: large }).queued(ACCOUNT, 30_000, HELD, WINDOW), 'unknown')

  const failing: ThornodeSwapQueries = { ...both.queries, limitSwaps: async () => { throw new FundingSourcesUnavailableError() } }
  await assert.rejects(createSwapQueue({ queries: failing }).queued(ACCOUNT, 30_000, HELD, WINDOW), FundingSourcesUnavailableError)
  // THORNode's sender filter answering a stranger's swap is no answer.
  const wrong: ThornodeSwapQueries = { ...both.queries, limitSwaps: async () => ({ swaps: [limitSwap(5, STRANGER, 'btc-btc', 1n)], total: 1, hasNext: false }) }
  await assert.rejects(createSwapQueue({ queries: wrong }).queued(ACCOUNT, 30_000, HELD, WINDOW), FundingSourcesUnavailableError)
})

test('REVIEW3-node: THORNode\'s whole queue (SwapQueue) decodes as its schema encodes it, other chains\' inbounds included; the request is QuerySwapQueueRequest', () => {
  assert.deepEqual(decodeSwapQueue(bytes(FIXTURES.swapQueueResponse)), [
    // A regular queue item has no state yet: its deposit is its coin.
    { id: ID1, from: ACCOUNT, denom: 'btc-btc', deposit: 1_000n, swapped: 0n, limit: false },
    { id: ID2, from: STRANGER, denom: 'btc-btc', deposit: 8_000n, swapped: 0n, limit: false },
    // Other chains' inbounds are read as THORNode spells them; their coins are no bank coin of an account.
    { id: SOL_ID, from: '7xkxtg2cw87d97txjsdpbd5jbkhetqa83tzrujosgasu', deposit: 5n, swapped: 0n, limit: false },
    { id: ETH_ID, from: '0xd8da6bf26964af9d7eed9e03e53415d37aa96045', deposit: 6n, swapped: 0n, limit: false },
    { id: ID3, from: ACCOUNT, denom: USDC, deposit: 7_000n, swapped: 6_000n, limit: false },
  ])
  assert.equal(hexOf(encodeSwapQueueRequest(29_432)), FIXTURES.swapQueueRequest)
  // The network-wide streaming swaps of other chains no longer make the answer unreadable (they did: every reading was unavailable).
  assert.deepEqual(decodeStreamingSwaps(bytes(FIXTURES.streamingSwapsOtherChains)), [
    { id: SOL_ID, deposit: 5n, swapped: 1n, initialHeight: 29_000 },
    { id: ETH_ID, deposit: 6n, swapped: 0n, initialHeight: 29_001 },
    { id: ID1, denom: 'btc-btc', deposit: 1_000n, swapped: 0n, initialHeight: 630 },
  ])
  // THORChain's own in upper case; Solana's case kept; none, or one of no form THORNode has, is no answer.
  assert.equal(inboundIdOf(ID1.toLowerCase()), ID1)
  assert.equal(inboundIdOf(`${ID1.toLowerCase()}-2`), `${ID1}-2`)
  assert.equal(inboundIdOf(SOL_ID), SOL_ID)
  for (const bad of ['', 'AB CD', 'x'.repeat(129), `${ID1}/1`]) assert.throws(() => inboundIdOf(bad), FundingSourcesUnavailableError, bad)
  // A whole queue or a list of streaming swaps beyond its bound is that (unknown), not a malformed answer.
  const many = (count: number, item: Uint8Array) => {
    const writer = new BinaryWriter()
    for (let i = 0; i < count; i++) writer.uint32(10).bytes(item)
    return writer.finish()
  }
  const msgSwap = new BinaryWriter().uint32(10).bytes(new BinaryWriter().uint32(10).string(ID1).finish()).finish()
  assert.equal(decodeSwapQueue(many(SWAP_QUEUE_MAX_QUEUED, msgSwap)).length, SWAP_QUEUE_MAX_QUEUED)
  assert.throws(() => decodeSwapQueue(many(SWAP_QUEUE_MAX_QUEUED + 1, msgSwap)), FundingSourcesAnswerTooLargeError)
  const stream = new BinaryWriter().uint32(10).string(ID1).finish()
  assert.throws(() => decodeStreamingSwaps(many(SWAP_QUEUE_MAX_STREAMING + 1, stream)), FundingSourcesAnswerTooLargeError)
  assert.throws(() => decodeSwapQueue(bytes('0a020a00')), FundingSourcesUnavailableError)
})

test('REVIEW3-node: where the window\'s calls were not read from its start, the account\'s swaps of a coin it holds come from the whole queue (items of one inbound and coin add up), and the senders it names cost no lookup', async () => {
  const market = (seed: number, from: string, denom: string, deposit: bigint, swapped = 0n): ThornodeSwap => ({ ...marketRecord(seed, from, denom, deposit), swapped })
  const { queries, calls } = fakeQueries({
    queue: [
      // The account's market swap a halted queue keeps, and a second item of the same inbound and coin (THORNode's index 1).
      market(20, ACCOUNT, 'btc-btc', 300n), market(20, ACCOUNT, 'btc-btc', 400n),
      // The same inbound with another coin: its own swap.
      market(20, ACCOUNT, 'eth-eth', 5n),
      // A stranger's, a coin the account does not hold, one swapped in full, another chain's inbound.
      market(21, STRANGER, 'btc-btc', 9_000n), market(22, ACCOUNT, 'doge-doge', 9n), market(23, ACCOUNT, 'eth-eth', 50n, 50n),
      { id: SOL_ID, from: 'sol1', deposit: 5n, swapped: 0n, limit: false },
      // Streaming swaps' items in the advanced queue, with their senders: the account's and a stranger's.
      market(10, ACCOUNT, 'btc-btc', 1_000n, 500n), market(11, STRANGER, 'btc-btc', 8_000n),
      // One inbound listed with two senders: no sender taken from the queue.
      market(12, ACCOUNT, 'eth-eth', 1n, 1n), market(12, STRANGER, 'eth-eth', 1n, 1n),
    ],
    streaming: [streamingSwap(10, 'btc-btc', 1_000n, 500n, 630), streamingSwap(11, 'btc-btc', 8_000n, 0n, 640), streamingSwap(12, 'eth-eth', 70n, 0n, 650)],
    details: [marketRecord(12, ACCOUNT, 'eth-eth', 70n)],
  })
  const metrics = createRelayMetrics()
  const queue = createSwapQueue({ queries, metrics })
  assert.deepEqual(await queue.queued(ACCOUNT, 30_000, HELD, PARTIAL), [
    { id: hash(10), denom: 'btc-btc', rest: 500n },
    { id: hash(12), denom: 'eth-eth', rest: 70n },
    { id: hash(20), denom: 'btc-btc', rest: 700n },
    { id: hash(20), denom: 'eth-eth', rest: 5n },
  ])
  assert.equal(calls.queue, 1)
  assert.deepEqual(calls.details, [hash(12)])
  assert.equal(metrics.flush().counters['screening.senders.swap_queue.whole_queue'], 1)
  // The window read in full (no gap): the whole queue is not asked, and the senders read from it are kept like any other.
  assert.deepEqual(await queue.queued(ACCOUNT, 30_001, HELD, WINDOW), [{ id: hash(10), denom: 'btc-btc', rest: 500n }, { id: hash(12), denom: 'eth-eth', rest: 70n }])
  assert.equal(calls.queue, 1)
  assert.deepEqual(calls.details, [hash(12)])
  // A whole queue beyond its bound: unknown; one that fails: unavailable.
  const large = createSwapQueue({ queries: { ...queries, swapQueue: async () => { throw new FundingSourcesAnswerTooLargeError() } } })
  assert.equal(await large.queued(ACCOUNT, 30_000, HELD, PARTIAL), 'unknown')
  const failing = createSwapQueue({ queries: { ...queries, swapQueue: async () => { throw new FundingSourcesUnavailableError() } } })
  await assert.rejects(failing.queued(ACCOUNT, 30_000, HELD, PARTIAL), FundingSourcesUnavailableError)
})

test('REVIEW3-node: a streaming swap that entered below the window\'s start is looked up, whatever call it came from; one of another chain\'s inbound whose coin the account holds is read, never matched to a call', async () => {
  const { queries, calls } = fakeQueries({
    streaming: [
      // Entered at 999, below the window read in full from 1,000: looked up, the account's.
      streamingSwap(40, 'btc-btc', 600n, 0n, 999),
      // Entered at 1,000, from no call of the account: another's, unasked.
      streamingSwap(41, 'btc-btc', 600n, 0n, 1_000),
      // Another chain's inbound inside the window: from no call of the account (no THORChain hash), unasked.
      { id: SOL_ID, denom: 'btc-btc', deposit: 5n, swapped: 0n, initialHeight: 2_000 },
    ],
    details: [marketRecord(40, ACCOUNT, 'btc-btc', 600n)],
  })
  assert.deepEqual(await createSwapQueue({ queries }).queued(ACCOUNT, 30_000, HELD, WINDOW), [{ id: hash(40), denom: 'btc-btc', rest: 600n }])
  assert.deepEqual(calls.details, [hash(40)])
})

test('on two tracing RPCs THORNode\'s queue must be answered alike by both', async () => {
  const one = fakeQueries({ limit: [limitSwap(1, ACCOUNT, 'btc-btc', 1_000n)] })
  const same = fakeQueries({ limit: [limitSwap(1, ACCOUNT, 'btc-btc', 1_000n)] })
  const other = fakeQueries({ limit: [limitSwap(1, ACCOUNT, 'btc-btc', 999n)] })
  const metrics = createRelayMetrics()
  const agreeing = createSwapQueue({ queries: createAgreeingSwapQueries([one.queries, same.queries], { metrics, sources: 'own_funds_rpcs' }) })
  assert.deepEqual(await agreeing.queued(ACCOUNT, 30_000, HELD, WINDOW), [{ id: hash(1), denom: 'btc-btc', rest: 1_000n }])
  const differing = createSwapQueue({ queries: createAgreeingSwapQueries([one.queries, other.queries], { metrics, sources: 'own_funds_rpcs' }) })
  await assert.rejects(differing.queued(ACCOUNT, 30_000, HELD, WINDOW), FundingSourcesUnavailableError)
  assert.equal(metrics.flush().counters['screening.own_funds_rpcs.disagree.limit_swaps'], 1)
  // REVIEW3-node: the whole queue too, read where the window's calls were not read from its start.
  const queueOne = fakeQueries({ queue: [marketRecord(20, ACCOUNT, 'btc-btc', 700n)] })
  const queueSame = fakeQueries({ queue: [marketRecord(20, ACCOUNT, 'btc-btc', 700n)] })
  const queueOther = fakeQueries({ queue: [marketRecord(20, ACCOUNT, 'btc-btc', 1n)] })
  const whole = createSwapQueue({ queries: createAgreeingSwapQueries([queueOne.queries, queueSame.queries], { metrics, sources: 'own_funds_rpcs' }) })
  assert.deepEqual(await whole.queued(ACCOUNT, 30_000, HELD, PARTIAL), [{ id: hash(20), denom: 'btc-btc', rest: 700n }])
  const wholeDiffering = createSwapQueue({ queries: createAgreeingSwapQueries([queueOne.queries, queueOther.queries], { metrics, sources: 'own_funds_rpcs' }) })
  await assert.rejects(wholeDiffering.queued(ACCOUNT, 30_000, HELD, PARTIAL), FundingSourcesUnavailableError)
  assert.equal(metrics.flush().counters['screening.own_funds_rpcs.disagree.swap_queue'], 1)
})
