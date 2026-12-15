import { fromHex, fromUtf8, toUtf8 } from '@cosmjs/encoding'
import {
  QueryCodesResponse, QueryContractInfoRequest, QueryContractInfoResponse, QueryContractsByCodeRequest, QueryContractsByCodeResponse, QueryContractsByCreatorRequest,
  QueryContractsByCreatorResponse, QueryRawContractStateRequest, QueryRawContractStateResponse, QuerySmartContractStateRequest, QuerySmartContractStateResponse,
} from 'cosmjs-types/cosmwasm/wasm/v1/query'

/**
 * REVIEW5-node M1: wasmd's query service as THORNode serves it over abci_query, as a fake for `createFinMarkets` (thornodePrices.ts): the
 * stored codes (`Codes`, one page), their contracts (`ContractsByCode`, `pagination.limit` honoured), a contract's cw2 record
 * (`RawContractState` of `contract_info`) and its FIN answers (`SmartContractState`: `config {}` and `book { … }`, answered at the height
 * asked). A contract without `denoms` answers no smart query (as a contract that is no FIN pair). FINAL-GAP KI-N1: `ContractsByCreator`
 * (`limit` honoured) and `ContractInfo` (its code, creator (`creator`, by default its code's storer) and `created` block), unless
 * `noCreatorQuery`. FINISH-FIX2 node: a query at no height is answered at `tip()` (THORNode's latest height; by default one above every
 * height a test asks for), one at a height at that height.
 */
export type FakeWasmContract = { address: string; cw2?: string; denoms?: [string, string]; book?: unknown; creator?: string; created?: number }
export type FakeWasmCode = { codeId: bigint; creator: string; dataHash: string; contracts: FakeWasmContract[] }
export type FakeWasmAsk = { path: string; codeId?: bigint; limit?: bigint; height?: number }

/** A cw2 record (`contract_info`) as cw2 writes it. */
export const cw2Record = (name: string, version = '2.2.2'): string => JSON.stringify({ contract: name, version })

export const fakeWasmQueries = (codes: FakeWasmCode[], options: { noCreatorQuery?: boolean; tip?: () => number } = {}) => {
  const asked: FakeWasmAsk[] = []
  const contract = (address: string) => codes.flatMap(code => code.contracts).find(item => item.address === address)
  const creatorOf = (address: string) => {
    const code = codes.find(item => item.contracts.some(entry => entry.address === address))
    const entry = code?.contracts.find(item => item.address === address)
    return code && entry ? { codeId: code.codeId, creator: entry.creator ?? code.creator, created: entry.created } : undefined
  }
  const queries = {
    async queryAbci(path: string, request: Uint8Array, height?: number) {
      const answer = (value: Uint8Array) => ({ value, height: height ?? options.tip?.() ?? Number.MAX_SAFE_INTEGER })
      if (path === '/cosmwasm.wasm.v1.Query/Codes') {
        asked.push({ path })
        return answer(QueryCodesResponse.encode(QueryCodesResponse.fromPartial({
          codeInfos: codes.map(code => ({ codeId: code.codeId, creator: code.creator, dataHash: fromHex(code.dataHash) })), pagination: { nextKey: new Uint8Array() },
        })).finish())
      }
      if (path === '/cosmwasm.wasm.v1.Query/ContractsByCode') {
        const { codeId, pagination } = QueryContractsByCodeRequest.decode(request)
        asked.push({ path, codeId, limit: pagination?.limit })
        const all = codes.find(code => code.codeId === codeId)?.contracts.map(item => item.address) ?? []
        // Paged as wasmd pages (in creation order): `key` goes on where the last page ended.
        const from = pagination?.key?.length ? Number(fromUtf8(pagination.key)) : 0
        const to = pagination?.limit ? from + Number(pagination.limit) : all.length
        return answer(QueryContractsByCodeResponse.encode(QueryContractsByCodeResponse.fromPartial({
          contracts: all.slice(from, to), pagination: { nextKey: to < all.length ? toUtf8(String(to)) : new Uint8Array() },
        })).finish())
      }
      if (path === '/cosmwasm.wasm.v1.Query/ContractsByCreator' && !options.noCreatorQuery) {
        const { creatorAddress, pagination } = QueryContractsByCreatorRequest.decode(request)
        asked.push({ path, limit: pagination?.limit })
        const all = codes.flatMap(code => code.contracts).map(item => item.address).filter(address => creatorOf(address)?.creator === creatorAddress)
        return answer(QueryContractsByCreatorResponse.encode(QueryContractsByCreatorResponse.fromPartial({
          contractAddresses: pagination?.limit ? all.slice(0, Number(pagination.limit)) : all, pagination: { nextKey: new Uint8Array() },
        })).finish())
      }
      if (path === '/cosmwasm.wasm.v1.Query/ContractInfo' && !options.noCreatorQuery) {
        const { address } = QueryContractInfoRequest.decode(request)
        asked.push({ path })
        const info = creatorOf(address)
        if (!info) throw new Error('Query failed with (6): not found')
        return answer(QueryContractInfoResponse.encode(QueryContractInfoResponse.fromPartial({ address, contractInfo: {
          codeId: info.codeId, creator: info.creator, admin: info.creator, label: '', ...(info.created !== undefined ? { created: { blockHeight: BigInt(info.created), txIndex: 0n } } : {}),
        } })).finish())
      }
      if (path === '/cosmwasm.wasm.v1.Query/RawContractState') {
        const { address, queryData } = QueryRawContractStateRequest.decode(request)
        asked.push({ path })
        const record = fromUtf8(queryData) === 'contract_info' ? contract(address)?.cw2 : undefined
        return answer(QueryRawContractStateResponse.encode(QueryRawContractStateResponse.fromPartial({ data: record ? toUtf8(record) : new Uint8Array() })).finish())
      }
      if (path === '/cosmwasm.wasm.v1.Query/SmartContractState') {
        const { address, queryData } = QuerySmartContractStateRequest.decode(request)
        asked.push({ path, ...(height !== undefined ? { height } : {}) })
        const msg = JSON.parse(fromUtf8(queryData)) as { config?: unknown; book?: unknown }
        const item = contract(address)
        if (!item?.denoms || (msg.book !== undefined && item.book === undefined)) throw new Error('Query failed with (6): unknown request')
        const reply = msg.config !== undefined ? { denoms: item.denoms } : item.book
        return answer(QuerySmartContractStateResponse.encode(QuerySmartContractStateResponse.fromPartial({ data: toUtf8(JSON.stringify(reply)) })).finish())
      }
      throw new Error(`unexpected ${path}`)
    },
  }
  return { queries, asked }
}
