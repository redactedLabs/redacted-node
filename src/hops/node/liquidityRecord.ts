import { QueryClient } from '@cosmjs/stargate'
import { BinaryReader, BinaryWriter } from 'cosmjs-types/binary'

import { connectCappedComet } from '../../v2/screening/fundingSources'
import type { LiquidityRecordReader, LiquidityRecordReading } from './relayScreen'

/**
 * NODE STEP 3 (review H3, errata E-106): what THORNode holds for an account in a pool, read before the node relays a RUNE add with no
 * paired address on release C (relayScreen.ts `liquidityAdds`). The same two reads as the release C proxy's `thor_lp::add_stays_with_account`
 * (hops-proxy/src/thor_lp.rs), over the node's THORNode RPC (`REDACTED_RPC`, CometBFT `abci_query` on the gRPC paths, as inboundChains.ts):
 * - `/types.Query/Pool` `QueryPoolRequest {string asset = 1}`: THORNode keeps an add in the pool it names only while that pool holds RUNE
 *   (handler.go `fuzzyAssetMatch` otherwise picks another pool of the ticker), so the answer must name exactly that pool (`asset = 1`) with
 *   `balance_rune = 8` above 0; an answer with an error code (no such pool) reads `no_pool`;
 * - `/types.Query/LiquidityProvider` `QueryLiquidityProviderRequest {string asset = 1; string address = 2}`: the record THORNode's add reads
 *   (`GetLiquidityProvider(pool, RUNE address)`; a missing record answers the empty one). It must name the pool (`asset = 1`), pair no asset
 *   address (`asset_address = 3` empty) and hold no pending asset (`pending_asset = 8` 0); otherwise `paired`.
 *
 * Unlike the proxy's check, which runs inside the add's own transaction under an owner policy or an agent's delegation, this read comes
 * before the send: a side staged between the read and the add's block is not seen. A Layer-1 deposit is observed over many blocks, and the
 * relay screen reads again right before each send (a held relay too). Any answer in another shape, and any failed read, throws. G7 review 2:
 * so the node relays such an add only where the proxy's check runs as well (an agent's call, or the full key under the account's owner policy
 * `to_self`): the node that holds a signed call could stage a side itself between its own read and the block, and only the proxy's read in
 * the add's own transaction stops that.
 */

export const THORNODE_POOL_PATH = '/types.Query/Pool'
export const THORNODE_LIQUIDITY_PROVIDER_PATH = '/types.Query/LiquidityProvider'
const MAX_ANSWER_BYTES = 64 * 1_024
const POOL = /^[A-Z0-9]{1,12}\.[A-Z0-9._-]{1,128}$/
const AMOUNT = /^\d{1,39}$/

/** One THORNode read: its answer's bytes, or `refused` with THORNode's log when it answered with an error code. */
export type AbciAnswer = { value: Uint8Array } | { refused: string }
export type AbciAsk = (path: string, request: Uint8Array) => Promise<AbciAnswer>

/** The length-delimited fields of a protobuf message (the last of each number, as protobuf reads a repeated scalar); throws on bytes that are no message. */
const textFields = (bytes: Uint8Array, wanted: readonly number[]): Map<number, string> => {
  const reader = new BinaryReader(bytes)
  const found = new Map<number, string>()
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 0) throw new Error('liquidity record: not a protobuf message')
    if (wire === 2 && wanted.includes(field)) found.set(field, reader.string())
    else reader.skipType(wire)
  }
  return found
}

/** A decimal amount THORNode writes (`cosmos.Uint` text); an absent field is 0. */
const amountOf = (text: string | undefined): bigint => {
  if (text === undefined || text === '') return 0n
  if (!AMOUNT.test(text)) throw new Error('liquidity record: not an amount')
  return BigInt(text)
}

export const poolRequest = (pool: string): Uint8Array => BinaryWriter.create().uint32(10).string(pool).finish()
export const liquidityProviderRequest = (pool: string, account: string): Uint8Array => BinaryWriter.create().uint32(10).string(pool).uint32(18).string(account).finish()

/** The account's record in `pool` (`CHAIN.SYMBOL` as THORNode writes it), read as the release C proxy reads it. */
export const readLiquidityRecord = async (ask: AbciAsk, pool: string, account: string): Promise<LiquidityRecordReading> => {
  if (!POOL.test(pool)) throw new Error('liquidity record: not a pool name')
  const poolAnswer = await ask(THORNODE_POOL_PATH, poolRequest(pool))
  if ('refused' in poolAnswer) return 'no_pool'
  // QueryPoolResponse: asset 1, balance_rune 8
  const poolFields = textFields(poolAnswer.value, [1, 8])
  if (poolFields.get(1) !== pool || amountOf(poolFields.get(8)) === 0n) return 'no_pool'
  const recordAnswer = await ask(THORNODE_LIQUIDITY_PROVIDER_PATH, liquidityProviderRequest(pool, account))
  if ('refused' in recordAnswer) throw new Error(`liquidity record: THORNode refused the read: ${recordAnswer.refused.slice(0, 200)}`)
  // QueryLiquidityProviderResponse: asset 1, asset_address 3, pending_asset 8
  const record = textFields(recordAnswer.value, [1, 3, 8])
  if (record.get(1) !== pool) throw new Error('liquidity record: another pool answered')
  return (record.get(3) ?? '') === '' && amountOf(record.get(8)) === 0n ? 'clean' : 'paired'
}

/** THORNode's answer code, as @cosmjs/stargate's `queryAbci` writes it into its error. */
const REFUSED = /^Query failed with \((\d+)\): ([\s\S]*)$/

/** The reads over the node's RPC (size-capped and timed out, connected on first use and again after a failure). */
export const thornodeAbci = (rpc: string, timeoutMs = 8_000): AbciAsk => {
  let pending: Promise<QueryClient> | undefined
  return async (path, request) => {
    pending ??= connectCappedComet(rpc, { maxBytes: MAX_ANSWER_BYTES, timeoutMs }).then(comet => new QueryClient(comet))
      .catch(error => { pending = undefined; throw error })
    try {
      return { value: (await (await pending).queryAbci(path, request)).value }
    } catch (error) {
      const refused = error instanceof Error ? REFUSED.exec(error.message) : null
      if (refused) return { refused: refused[2] }
      pending = undefined
      throw error
    }
  }
}

/** The relay screen's record reader (relayScreen.ts `liquidityAdds.record`) over the node's THORNode RPC. */
export const thornodeLiquidityRecord = (rpc: string, timeoutMs?: number): LiquidityRecordReader => {
  const ask = thornodeAbci(rpc, timeoutMs)
  return (pool, account) => readLiquidityRecord(ask, pool, account)
}
