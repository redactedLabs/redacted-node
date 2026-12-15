import assert = require('node:assert/strict')
import test = require('node:test')
import { BinaryWriter } from 'cosmjs-types/binary'

import { AbciAnswer, liquidityProviderRequest, poolRequest, readLiquidityRecord, THORNODE_LIQUIDITY_PROVIDER_PATH, THORNODE_POOL_PATH } from './liquidityRecord'
import { address } from '../testing/harness'

// NODE STEP 3 (review H3, errata E-106): the account's record in a pool, read on THORNode as the release C proxy reads it
// (hops-proxy thor_lp.rs `add_stays_with_account`): QueryPoolResponse {asset 1, balance_rune 8} and QueryLiquidityProviderResponse
// {asset 1, asset_address 3, pending_asset 8} (THORNode 3.20.3 and 3.21.0 proto/thorchain/v1/types/query_pool.proto, query_liquidity_provider.proto).

const account = address(40)
const stranger = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const message = (fields: Array<[number, string] | [number, 'varint', number]>): Uint8Array => {
  const writer = BinaryWriter.create()
  for (const field of fields) {
    if (field.length === 3) writer.uint32((field[0] << 3) | 0).int64(field[2])
    else writer.uint32((field[0] << 3) | 2).string(field[1])
  }
  return writer.finish()
}
/** THORNode's pool answer (asset, short code, status, decimals, pending, balances, as the querier writes them). */
const poolAnswer = (asset: string, rune: string) =>
  message([[1, asset], [2, 'b'], [3, 'Available'], [4, 'varint', 8], [5, '0'], [6, '0'], [7, '1000000'], [8, rune]])
/** THORNode's record answer; a missing record is the empty one (keeper `GetLiquidityProvider`: the RUNE address set, zero amounts). */
const recordAnswer = (asset: string, assetAddress: string, pendingAsset: string, units = '0') =>
  message([[1, asset], [2, account], [3, assetAddress], [4, 'varint', 0], [5, 'varint', 0], [6, units], [7, '0'], [8, pendingAsset], [9, '']])
const asker = (answers: Record<string, AbciAnswer | Error>) => {
  const asked: Array<{ path: string; request: string }> = []
  return {
    asked,
    ask: async (path: string, request: Uint8Array): Promise<AbciAnswer> => {
      asked.push({ path, request: Buffer.from(request).toString('hex') })
      const answer = answers[path]
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

test('NODE STEP 3: the requests are the proxy\'s bytes: QueryPoolRequest {asset 1} and QueryLiquidityProviderRequest {asset 1, address 2}', () => {
  assert.equal(Buffer.from(poolRequest('BTC.BTC')).toString('hex'), '0a07' + Buffer.from('BTC.BTC').toString('hex'))
  assert.equal(Buffer.from(liquidityProviderRequest('BTC.BTC', account)).toString('hex'),
    '0a07' + Buffer.from('BTC.BTC').toString('hex') + '12' + account.length.toString(16).padStart(2, '0') + Buffer.from(account).toString('hex'))
  assert.equal(THORNODE_POOL_PATH, '/types.Query/Pool')
  assert.equal(THORNODE_LIQUIDITY_PROVIDER_PATH, '/types.Query/LiquidityProvider')
})

test('NODE STEP 3: clean only when the pool answers under its name with RUNE and the record pairs nobody and holds no pending asset', async () => {
  // A missing record (the account never added) and a record of the account's own unpaired units: clean.
  for (const record of [recordAnswer('BTC.BTC', '', '0'), recordAnswer('BTC.BTC', '', '', '5000'), message([[1, 'BTC.BTC']])]) {
    const { ask, asked } = asker({ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', '123456') }, [THORNODE_LIQUIDITY_PROVIDER_PATH]: { value: record } })
    assert.equal(await readLiquidityRecord(ask, 'BTC.BTC', account), 'clean')
    assert.deepEqual(asked.map(item => item.path), [THORNODE_POOL_PATH, THORNODE_LIQUIDITY_PROVIDER_PATH])
  }
  // A stranger's staged side (its asset address and pending asset), an unknown-sender side (pending asset, no address: errata E-108 (3)),
  // the account's own earlier paired add: paired.
  for (const record of [recordAnswer('BTC.BTC', stranger, '50000'), recordAnswer('BTC.BTC', '', '50000'), recordAnswer('BTC.BTC', stranger, '0', '9')]) {
    const { ask } = asker({ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', '123456') }, [THORNODE_LIQUIDITY_PROVIDER_PATH]: { value: record } })
    assert.equal(await readLiquidityRecord(ask, 'BTC.BTC', account), 'paired')
  }
  // No such pool (THORNode answers with an error code), another pool's name, no RUNE in it (THORNode would match the add to another pool
  // of the ticker): no_pool, and the record is not read.
  for (const pool of [{ refused: 'pool: BTC.BTC doesn\'t exist' }, { value: poolAnswer('BTC.BTC', '0') }, { value: poolAnswer('BTC.BTC', '') }, { value: poolAnswer('BTC.XBT', '5') }] as AbciAnswer[]) {
    const { ask, asked } = asker({ [THORNODE_POOL_PATH]: pool, [THORNODE_LIQUIDITY_PROVIDER_PATH]: new Error('not asked') })
    assert.equal(await readLiquidityRecord(ask, 'BTC.BTC', account), 'no_pool')
    assert.equal(asked.length, 1)
  }
  // Anything else is no answer: a failed read, a refused record read, another pool's record, an amount that is no amount, bytes that are
  // no message, a name that is no pool.
  const bad: Array<[Record<string, AbciAnswer | Error>, string]> = [
    [{ [THORNODE_POOL_PATH]: new Error('rpc down') }, 'BTC.BTC'],
    [{ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', '9') }, [THORNODE_LIQUIDITY_PROVIDER_PATH]: new Error('rpc down') }, 'BTC.BTC'],
    [{ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', '9') }, [THORNODE_LIQUIDITY_PROVIDER_PATH]: { refused: 'fail to parse address' } }, 'BTC.BTC'],
    [{ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', '9') }, [THORNODE_LIQUIDITY_PROVIDER_PATH]: { value: recordAnswer('ETH.ETH', '', '0') } }, 'BTC.BTC'],
    [{ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', '9') }, [THORNODE_LIQUIDITY_PROVIDER_PATH]: { value: recordAnswer('BTC.BTC', '', '-1') } }, 'BTC.BTC'],
    [{ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', 'lots') } }, 'BTC.BTC'],
    [{ [THORNODE_POOL_PATH]: { value: Uint8Array.from([0x0a, 0x09, 0x41]) } }, 'BTC.BTC'],
    [{ [THORNODE_POOL_PATH]: { value: poolAnswer('BTC.BTC', '9') } }, 'btc.btc'],
    [{ [THORNODE_POOL_PATH]: { value: poolAnswer('THOR.RUNE', '9') } }, 'THOR-RUNE'],
  ]
  for (const [answers, pool] of bad) await assert.rejects(readLiquidityRecord(asker(answers).ask, pool, account), Error, pool)
})
