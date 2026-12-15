import { fromUtf8, toUtf8 } from '@cosmjs/encoding'
import { QueryAllBalancesRequest, QueryAllBalancesResponse } from 'cosmjs-types/cosmos/bank/v1beta1/query'
import { QuerySmartContractStateRequest, QuerySmartContractStateResponse } from 'cosmjs-types/cosmwasm/wasm/v1/query'

/** The part of cosmjs' QueryClient a pinned query needs. */
export type AbciQueryClient = {
  queryAbci(path: string, request: Uint8Array, desiredHeight?: number): Promise<{ value: Uint8Array; height?: number }>
}

/**
 * A height the node's RPC already reported (`getHeight`, the latest block) can still be "in the future" for an ABCI
 * query for a few milliseconds of every block: CometBFT reports the block before the app has committed its state. The
 * same height is asked again a few times, briefly apart; any other error is not retried, and the exact height is kept
 * (localnet g25, 2026-10-24: about 5 % of reads pinned to the latest height failed this way, on THORNode 3.20.3 and 3.21.0).
 */
export const FUTURE_HEIGHT_RETRIES = 3
export const FUTURE_HEIGHT_DELAY_MS = 250
const isFutureHeight = (error: unknown): boolean => /height in the future|height \d+ must be less than or equal to the current/i.test(String((error as { message?: unknown })?.message ?? error))
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** One ABCI query at `height`, asked again (at most FUTURE_HEIGHT_RETRIES times) while the app has not committed that height yet. */
export const queryAbciAt = async (queryClient: AbciQueryClient, path: string, request: Uint8Array, height: number,
  delayMs: number = FUTURE_HEIGHT_DELAY_MS): Promise<{ value: Uint8Array; height?: number }> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await queryClient.queryAbci(path, request, height)
    } catch (error) {
      if (attempt >= FUTURE_HEIGHT_RETRIES || !isFutureHeight(error)) throw error
      await sleep(delayMs)
    }
  }
}

/** The query client inside a cosmjs (Signing)CosmWasmClient; undefined when it has none. */
export const queryClientOf = (client: unknown): AbciQueryClient | undefined =>
  (client as { forceGetQueryClient?: () => AbciQueryClient } | undefined)?.forceGetQueryClient?.()

/**
 * A contract smart query answered at exactly `height`: an ABCI query at that
 * height, refused when the answer names another height. A node (or a
 * load-balanced backend) that has not reached it, or answers from other
 * state, fails the read instead of answering from a height nobody asked for.
 * Without proofs (cosmjs sends `prove: false`): consistency, not authenticity.
 */
export const pinnedSmartQuery = async (queryClient: AbciQueryClient, contract: string, query: Record<string, unknown>,
  height: number): Promise<unknown> => {
  if (!Number.isSafeInteger(height) || height < 1) throw new Error('Invalid query height')
  const request = QuerySmartContractStateRequest.encode({ address: contract, queryData: toUtf8(JSON.stringify(query)) }).finish()
  const response = await queryAbciAt(queryClient, '/cosmwasm.wasm.v1.Query/SmartContractState', request, height)
  if (Number(response.height) !== height) throw new Error('Contract query answered at another height')
  return JSON.parse(fromUtf8(QuerySmartContractStateResponse.decode(response.value).data))
}

/**
 * An account's bank balances at exactly `height` (an ABCI query at that height, refused when the answer names another height), every
 * denomination, up to 1,000 of them in five pages: a balance is never read in part (more throws). Without proofs: one node's answer, a
 * second source beside the tracing RPC (screening/shieldSenders.ts, own funds without a price).
 */
export const pinnedBalances = async (queryClient: AbciQueryClient, address: string, height: number): Promise<Map<string, bigint>> => {
  if (!Number.isSafeInteger(height) || height < 1) throw new Error('Invalid query height')
  const balances = new Map<string, bigint>()
  let key: Uint8Array = new Uint8Array()
  for (let page = 0; page < 5; page++) {
    const request = QueryAllBalancesRequest.encode(QueryAllBalancesRequest.fromPartial({
      address, pagination: { limit: 200n, countTotal: false, reverse: false, offset: 0n, key },
    })).finish()
    const response = await queryAbciAt(queryClient, '/cosmos.bank.v1beta1.Query/AllBalances', request, height)
    if (Number(response.height) !== height) throw new Error('Balance query answered at another height')
    const decoded = QueryAllBalancesResponse.decode(response.value)
    for (const coin of decoded.balances) {
      if (!/^\d{1,78}$/.test(coin.amount)) throw new Error('Invalid balance')
      balances.set(coin.denom, BigInt(coin.amount))
    }
    if (!decoded.pagination?.nextKey?.length) return balances
    key = decoded.pagination.nextKey
  }
  throw new Error('Too many denominations')
}
