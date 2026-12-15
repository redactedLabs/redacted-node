import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'
import { BinaryWriter } from 'cosmjs-types/binary'

import { BUILT_IN_ADDRESS_CHAINS, isChainAddress, runtimeChainFamily, runtimeChains, setRuntimeChainFamilies } from '../../v2/screening/addresses'
import { V2ScreeningRefusedError } from '../../v2/screening/errors'
import { createScreeningLog } from '../../v2/screening/log'
import { memoScreeningTargets } from '../../v2/screening/memo'
import { createOzoneProvider } from '../../v2/screening/provider'
import { createScreener, THORCHAIN_CHAINS } from '../../v2/screening/screener'
import { staticSnapshotSource } from '../../v2/screening/snapshot'
import { sameKeyTwinsOf } from '../../v2/screening/twins'
import { chainFamilyOf, createInboundChains, decodeInboundAddresses, MAX_INBOUND_CHAINS, runtimeFamiliesOf } from './inboundChains'

// Open-all N6: payout chains come from THORNode's inbound_addresses, address checks stay in code, and Ozone must cover the chain.

const entry = (chain: string, address: string, router = '') => {
  const writer = new BinaryWriter().uint32(10).string(chain).uint32(18).string('thorpub1addwnpepq').uint32(26).string(address)
  if (router) writer.uint32(34).string(router)
  return writer.uint32(40).bool(false).uint32(74).string('10').finish()
}
const answerOf = (entries: Uint8Array[]) => {
  const writer = new BinaryWriter()
  for (const item of entries) writer.uint32(10).bytes(item)
  return writer.finish()
}
const evm = (byte: string) => `0x${byte.repeat(20)}`
const noble = (seed: number) => toBech32('noble', new Uint8Array(20).fill(seed))
const MAINNET_LIKE = answerOf([
  entry('BTC', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'),
  entry('ETH', evm('ab'), evm('cd')),
  entry('GAIA', toBech32('cosmos', new Uint8Array(20).fill(3))),
  entry('MONAD', evm('ef'), evm('12')), // a new EVM chain
  entry('noble', noble(4)), // a new Cosmos chain (THORNode's chain codes are upper case; read so)
  entry('XYZ', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'), // a vault form with no family this code checks
  entry('bad chain', evm('01')),
])

test('open-all N6: the answer is decoded by THORNode\'s proto (chain = 1, address = 3); only chains beyond the built-in ones with a known family are added', () => {
  const entries = decodeInboundAddresses(MAINNET_LIKE)!
  assert.deepEqual(entries.map(item => item.chain), ['BTC', 'ETH', 'GAIA', 'MONAD', 'NOBLE', 'XYZ'])
  assert.deepEqual([...runtimeFamiliesOf(entries)], [['MONAD', { kind: 'evm' }], ['NOBLE', { kind: 'bech32', prefix: 'noble' }]])
  // A segwit vault (witness version and program) is no account form: BTC's check is built in anyway.
  assert.equal(chainFamilyOf('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'), undefined)
  assert.equal(chainFamilyOf('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'), undefined)
  assert.equal(chainFamilyOf('NOBLE1QQQQ'), undefined)
  // Every built-in chain of the screener has its address check in code.
  for (const chain of THORCHAIN_CHAINS) assert.ok(BUILT_IN_ADDRESS_CHAINS.has(chain), chain)
  // Malformed or oversized: no answer.
  assert.equal(decodeInboundAddresses(Uint8Array.of(10, 200)), undefined)
  assert.equal(decodeInboundAddresses(answerOf(Array.from({ length: MAX_INBOUND_CHAINS + 1 }, (_, index) => entry(`C${index}`, evm('aa'))))), undefined)
})

/**
 * VERIFY2 L3 (reviewer 2): THORNode 3.20.3's own message, field by field (proto/thorchain/v1/types/query_inbound_address.proto):
 * chain 1, pub_key 2, address 3, router 4 (strings), halted 5, global_trading_paused 6, chain_trading_paused 7, chain_lp_actions_paused 8
 * (bools), gas_rate 9, gas_rate_units 10, outbound_tx_size 11, outbound_fee 12, dust_threshold 13, observed_fee_rate 14, view_key 15
 * (strings). Written as gogoproto writes it: ascending field numbers, a proto3 zero value (empty string, false) left out.
 */
const PROTO_FIELDS: Array<[name: string, field: number, kind: 'string' | 'bool']> = [
  ['chain', 1, 'string'], ['pub_key', 2, 'string'], ['address', 3, 'string'], ['router', 4, 'string'], ['halted', 5, 'bool'],
  ['global_trading_paused', 6, 'bool'], ['chain_trading_paused', 7, 'bool'], ['chain_lp_actions_paused', 8, 'bool'], ['gas_rate', 9, 'string'],
  ['gas_rate_units', 10, 'string'], ['outbound_tx_size', 11, 'string'], ['outbound_fee', 12, 'string'], ['dust_threshold', 13, 'string'],
  ['observed_fee_rate', 14, 'string'], ['view_key', 15, 'string'],
]
const thornodeEntry = (values: Record<string, string | boolean>, extra?: (writer: BinaryWriter) => void) => {
  const writer = new BinaryWriter()
  for (const [name, field, kind] of PROTO_FIELDS) {
    const value = values[name]
    if (kind === 'string' && typeof value === 'string' && value !== '') writer.uint32((field << 3) | 2).string(value)
    if (kind === 'bool' && value === true) writer.uint32(field << 3).bool(true)
  }
  extra?.(writer)
  return writer.finish()
}

test('open-all N6 (VERIFY2 L3): an answer written field by field as THORNode 3.20.3 encodes QueryInboundAddressResponse decodes to its chains and vault addresses', () => {
  const fees = { gas_rate: '7', gas_rate_units: 'satsperbyte', outbound_tx_size: '1000', outbound_fee: '14000', dust_threshold: '10000', observed_fee_rate: '5' }
  const answer = answerOf([
    thornodeEntry({ chain: 'BTC', pub_key: 'thorpub1addwnpepqfz', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', ...fees }),
    thornodeEntry({ chain: 'ETH', pub_key: 'thorpub1addwnpepqf0', address: evm('ab'), router: evm('cd'), halted: true, chain_trading_paused: true, ...fees, gas_rate_units: 'gwei' }),
    // Every bool set, and the view key only Monero's vault carries (its 64 hex), the field after observed_fee_rate.
    thornodeEntry({ chain: 'XMR', pub_key: 'thorpub1addwnpepqf1', address: '4' + 'A'.repeat(94), halted: true, global_trading_paused: true, chain_trading_paused: true,
      chain_lp_actions_paused: true, ...fees, view_key: 'ab'.repeat(32) }),
    thornodeEntry({ chain: 'MONAD', pub_key: 'thorpub1addwnpepqf2', address: evm('ef'), router: evm('12'), ...fees }),
    thornodeEntry({ chain: 'NOBLE', address: noble(4), ...fees }),
    // A later THORNode's field (a varint 16 and a message 17) is skipped, as proto readers do.
    thornodeEntry({ chain: 'BASE', address: evm('34'), ...fees }, writer => { writer.uint32((16 << 3) | 0).uint64(12_345); writer.uint32((17 << 3) | 2).bytes(Uint8Array.of(8, 1)) }),
  ])
  const entries = decodeInboundAddresses(answer)!
  assert.deepEqual(entries, [
    { chain: 'BTC', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }, { chain: 'ETH', address: evm('ab') }, { chain: 'XMR', address: '4' + 'A'.repeat(94) },
    { chain: 'MONAD', address: evm('ef') }, { chain: 'NOBLE', address: noble(4) }, { chain: 'BASE', address: evm('34') },
  ])
  // Beyond the built-in chains (BTC, ETH, XMR and BASE are), the ones with a family this code checks are added.
  assert.deepEqual([...runtimeFamiliesOf(entries)], [['MONAD', { kind: 'evm' }], ['NOBLE', { kind: 'bech32', prefix: 'noble' }]])
})

test('open-all N6: a chain THORNode adds is screened where Ozone covers it; a failed read keeps the last set; a built-in chain is never overridden', async () => {
  let answer: Uint8Array | Error = MAINNET_LIKE
  const counts: string[] = []
  const lines: string[] = []
  const inbound = createInboundChains({ read: async () => { if (answer instanceof Error) throw answer; return answer },
    metrics: { count: name => counts.push(name), observe() { /* none */ }, gauge() { /* none */ }, flush: () => ({ counters: {}, gauges: {}, histograms: {} }) } as never,
    log: line => lines.push(line) })
  const destination = evm('77')
  const memo = `=:MONAD.MON:${destination}`
  // Before any read: the built-in chains only.
  assert.equal(isChainAddress(destination, 'MONAD'), false)
  assert.throws(() => memoScreeningTargets(memo, { assetChain: 'THOR', reviewedAffiliates: new Set() }), (error: unknown) => error instanceof V2ScreeningRefusedError)
  assert.equal(await inbound.refresh(), true)
  assert.deepEqual([...inbound.chains()].sort(), ['MONAD', 'NOBLE'])
  assert.deepEqual([...runtimeChains()].sort(), ['MONAD', 'NOBLE'])
  assert.deepEqual(lines, ['HOPS node: THORNode lists payout chains beyond the built-in ones, screened where Ozone covers them: MONAD,NOBLE'])
  assert.equal(isChainAddress(destination, 'MONAD'), true)
  assert.equal(isChainAddress('somename', 'MONAD'), false)
  assert.equal(isChainAddress(noble(9), 'NOBLE'), true)
  assert.equal(isChainAddress(toBech32('cosmos', new Uint8Array(20).fill(9)), 'NOBLE'), false)
  assert.equal(isChainAddress(destination, 'XYZ'), false)
  assert.deepEqual(memoScreeningTargets(memo, { assetChain: 'THOR', reviewedAffiliates: new Set() }), [{ value: destination, chain: 'MONAD', purpose: 'memo_destination' }])
  // The same EVM key's other encodings are looked up as for an ETH address (its THORChain and TRON forms; Ozone keys the EVM form itself
  // once for every EVM chain it covers).
  assert.deepEqual(sameKeyTwinsOf(destination, 'MONAD'), sameKeyTwinsOf(destination, 'ETH'))
  assert.ok(sameKeyTwinsOf(destination, 'MONAD').some(twin => twin.chain === 'THOR'))
  // The screener asks the added chains at each screening; Ozone must cover the chain.
  const dir = mkdtempSync(join(tmpdir(), 'inbound-chains-'))
  try {
    const screenerOf = (covered: string[]) => {
      const now = Date.now()
      const snapshot = { ...staticSnapshotSource({ info: { version: '1', createdAt: now } as never, chains: covered, flagged: [] }), info: () => ({ version: '1', createdAt: now - 60_000 }) as never }
      const provider = createOzoneProvider({ snapshot, freshSnapshotMs: 86_400_000, secondOpinion: false })
      return createScreener({ provider, log: createScreeningLog({ dir }), chains: THORCHAIN_CHAINS, moreChains: () => inbound.chains(), strict: () => false })
    }
    const target = [{ address: destination, chain: 'MONAD', purpose: 'memo_destination' }]
    assert.equal(screenerOf([...THORCHAIN_CHAINS, 'MONAD']).screens!('MONAD'), true)
    await screenerOf([...THORCHAIN_CHAINS, 'MONAD']).screen(target)
    await assert.rejects(screenerOf([...THORCHAIN_CHAINS]).screen(target), (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
    // Without the reader (the K node, or a test) the chain is outside the node's chains.
    const fixed = createScreener({ provider: createOzoneProvider({ snapshot: { ...staticSnapshotSource({ info: { version: '1', createdAt: Date.now() } as never, chains: ['MONAD'], flagged: [] }),
      info: () => ({ version: '1', createdAt: Date.now() - 60_000 }) as never }, freshSnapshotMs: 86_400_000, secondOpinion: false }), log: createScreeningLog({ dir }), chains: THORCHAIN_CHAINS, strict: () => false })
    assert.equal(fixed.screens!('MONAD'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // A failed or empty read keeps the last good set.
  answer = new Error('rpc down')
  assert.equal(await inbound.refresh(), false)
  answer = answerOf([])
  assert.equal(await inbound.refresh(), false)
  assert.deepEqual([...inbound.chains()].sort(), ['MONAD', 'NOBLE'])
  // A chain THORNode drops is dropped; a built-in chain's check is never replaced by a runtime family.
  answer = answerOf([entry('ETH', evm('ab')), entry('BTC', evm('ab'))])
  assert.equal(await inbound.refresh(), true)
  assert.deepEqual([...inbound.chains()], [])
  assert.equal(isChainAddress(destination, 'MONAD'), false)
  assert.equal(isChainAddress(evm('ab'), 'BTC'), false)
  setRuntimeChainFamilies(new Map([['BTC', { kind: 'evm' }]]))
  assert.equal(runtimeChainFamily('BTC'), undefined)
  assert.deepEqual(counts.filter(name => name.startsWith('hops.inbound_chains')), ['hops.inbound_chains.read', 'hops.inbound_chains.failed', 'hops.inbound_chains.failed', 'hops.inbound_chains.read'])
  setRuntimeChainFamilies(new Map())
})
