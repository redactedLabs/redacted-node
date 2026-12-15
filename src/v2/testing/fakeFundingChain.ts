import { fromBech32, toBech32 } from '@cosmjs/encoding'

import { FundingChain, FundingMidgard, MidgardAction, TxEvent } from '../screening/fundingSources'

/**
 * A tracing RPC and a Midgard for tests that read a sub-wallet's history through two sources (agreeingSources.test.ts): the same history
 * on each, so that a test changes one source and sees what the node does when they differ. A reduced copy of the fakes of
 * fundingSources.test.ts (kept apart so that file stays as it is): the queries the reader asks, answered from a list of transactions.
 */

export const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
export const attrs = (pairs: Array<[string, string]>, index?: number) =>
  [...pairs, ...(index === undefined ? [] : [['msg_index', String(index)] as [string, string]])].map(([key, value]) => ({ key, value }))
export const transferEvent = (recipient: string, sender: string, amount: string, index?: number): TxEvent =>
  ({ type: 'transfer', attributes: attrs([['recipient', recipient], ['sender', sender], ['amount', amount]], index) })
export const messageEvent = (action: string, sender: string, index?: number): TxEvent =>
  ({ type: 'message', attributes: attrs([['action', action], ['sender', sender], ['module', 'x']], index) })
export const executeEvent = (contract: string, index?: number): TxEvent => ({ type: 'execute', attributes: attrs([['_contract_address', contract]], index) })
export const createdEvent = (contract: string): TxEvent => ({ type: 'instantiate', attributes: attrs([['_contract_address', contract], ['code_id', '7']], 0) })
export const signedByEvent = (address: string): TxEvent => ({ type: 'tx', attributes: attrs([['acc_seq', `${address}/12`]]) })
export const EXECUTE = '/cosmwasm.wasm.v1.MsgExecuteContract'

export type FakeTx = { height: number; code?: number; events: TxEvent[]; index?: number; hash?: string }
/** A contract as the fake chain records it (FU-REVIEW4 H1): its code history by checksum, oldest first. */
export type FakeContract = { creator: string; admin?: string; codes: Array<{ checksum: string; height: number }> }

export const fakeTracingChain = (params: {
  txs: FakeTx[]
  balances: Record<string, Record<string, bigint>>
  subwallets?: string[]
  proxy: string
  subwallet: string
  height?: number
  blocks?: Record<number, TxEvent[]>
  /** The code of each contract, for a list of user-priced contracts that names code checksums. */
  codes?: Record<string, string>
  /**
   * FU-REVIEW4 H1: what the chain records of each contract (its creator, admin and code history by checksum, each with the block it took
   * effect in), for the self-only list. A contract only in `codes` was created by `thor(98)` with that code at block 1 and has no admin.
   */
  contracts?: Record<string, FakeContract>
  /** The first block the chain holds (default 1: a chain with its whole history). */
  earliest?: number
  /** The block each contract was instantiated in (default 1). */
  createdAt?: Record<string, number>
  /** REVIEW2-node L1: THORNode's record of each address's TCY stake (0 for one not named); without it the chain cannot say. */
  tcyStakes?: Record<string, bigint>
}) => {
  const calls = { search: 0, balances: 0, height: 0, isSubwallet: 0, contractCreator: 0, contractCode: 0, contractRecord: 0 }
  const contractOf = (address: string): FakeContract | undefined => params.contracts?.[address] ??
    (params.codes?.[address] !== undefined ? { creator: thor(98), codes: [{ checksum: params.codes[address], height: 1 }] } : undefined)
  // Each checksum is stored once, under a code id of its own (as the chain numbers its codes).
  const codeIds = new Map<string, string>()
  const idOf = (checksum: string): string => {
    let id = codeIds.get(checksum)
    if (id === undefined) codeIds.set(checksum, id = String(codeIds.size + 1))
    return id
  }
  const matches = (event: TxEvent, key: string, address: string) => {
    const [type, attribute] = key.split('.')
    return event.type === type && event.attributes.some(item => item.key === attribute && item.value === address)
  }
  const subwallets = params.subwallets ?? [params.subwallet]
  const chain: FundingChain = {
    blockSearch: async (query, page, perPage) => {
      const single = /^block\.height=(\d+)$/.exec(query)
      if (single) {
        const height = Number(single[1])
        return height >= 1 && height <= (params.height ?? 1_000) ? { totalCount: 1, heights: [height] } : { totalCount: 0, heights: [] }
      }
      const parsed = /^([a-z_]+\.[a-z_]+)='([^']+)' AND (?:block\.height>(\d+) AND )?block\.height<=(\d+)$/.exec(query)
      if (!parsed) throw new Error(query)
      const [, key, value, min, max] = parsed
      const found = Object.entries(params.blocks ?? {}).map(([height, events]) => ({ height: Number(height), events }))
        .filter(block => block.height > Number(min ?? 0) && block.height <= Number(max) && block.events.some(event => matches(event, key, value)))
        .sort((a, b) => a.height - b.height)
      return { totalCount: found.length, heights: found.slice((page - 1) * perPage, page * perPage).map(block => block.height) }
    },
    blockTxCount: async height => params.txs.filter(tx => tx.height === height).length,
    blockEvents: async height => params.blocks?.[height] ?? [],
    contractCreator: async address => {
      calls.contractCreator++
      return subwallets.includes(address) ? params.proxy : thor(98)
    },
    contractCode: async address => {
      calls.contractCode++
      return params.codes?.[address] ?? params.contracts?.[address]?.codes.at(-1)?.checksum
    },
    contractRecord: async (address, height) => {
      calls.contractRecord++
      const contract = contractOf(address)
      if (!contract) return undefined
      return {
        creator: contract.creator, ...(contract.admin ? { admin: contract.admin } : {}),
        codes: contract.codes.filter(code => code.height <= height).map(code => ({ codeId: idOf(code.checksum), height: code.height })), complete: true, height,
      }
    },
    codeChecksum: async codeId => [...codeIds].find(([, id]) => id === codeId)?.[0],
    height: async () => {
      calls.height++
      return params.height ?? 1_000
    },
    earliestHeight: async () => params.earliest ?? 1,
    // As the real chain answers: only a contract has a creation, and the query for any other address (a module account, say) fails.
    contractCreationHeight: async address => {
      if (fromBech32(address).data.length !== 32) throw new Error(`contract: ${address}: not found`)
      return params.createdAt?.[address] ?? 1
    },
    balances: async address => {
      calls.balances++
      return new Map(Object.entries(params.balances[address] ?? {}))
    },
    search: async (query, page, perPage) => {
      calls.search++
      const exact = /^tx\.height=(\d+)$/.exec(query)
      const parsed = exact ? undefined : /^((?:[a-z_]+\.[a-z_]+='[^']+' AND )+)(?:tx\.height>(\d+) AND )?tx\.height<=(\d+)$/.exec(query)
      if (!exact && !parsed) throw new Error(query)
      const conditions = parsed ? [...parsed[1].matchAll(/([a-z_]+\.[a-z_]+)='([^']+)'/g)].map(item => [item[1], item[2]]) : []
      const found = exact ? params.txs.filter(tx => tx.height === Number(exact[1])) : params.txs.filter(tx => tx.height > Number(parsed![2] ?? 0) &&
        tx.height <= Number(parsed![3]) && conditions.every(([key, value]) => tx.events.some(event => matches(event, key, value))))
      return {
        totalCount: found.length,
        txs: found.slice((page - 1) * perPage, page * perPage).map(tx => ({
          height: tx.height, code: tx.code ?? 0, events: tx.events, ...(tx.index !== undefined ? { index: tx.index } : {}),
          ...(tx.hash !== undefined ? { hash: tx.hash } : {}),
        })),
      }
    },
    isSubwallet: async address => {
      calls.isSubwallet++
      return subwallets.includes(address)
    },
    knownRoot: async () => false,
    ...(params.tcyStakes ? { tcyStake: async (address: string) => params.tcyStakes![address] ?? 0n } : {}),
  }
  return { chain, calls }
}

export const fakeTracingMidgard = (params: { height?: number; actions?: Record<string, MidgardAction[]>; pageSize?: number } = {}) => {
  const pageSize = params.pageSize ?? 50
  const calls = { height: 0, pages: 0 }
  const midgard: FundingMidgard = {
    height: async () => {
      calls.height++
      return params.height
    },
    actions: async (address, token) => {
      calls.pages++
      const list = params.actions?.[address] ?? []
      const start = token ? Number(token) : 0
      return { actions: list.slice(start, start + pageSize), ...(start + pageSize < list.length ? { nextPageToken: String(start + pageSize) } : {}) }
    },
  }
  return { midgard, calls }
}
