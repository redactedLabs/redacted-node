import { BinaryReader, BinaryWriter } from 'cosmjs-types/binary'

import { AbciAsk, thornodeAbci } from './liquidityRecord'
import type { BondNodeReader, BondNodeReading } from './relayScreen'

/**
 * Review M1 (node bonds): THORNode's record of a node, read before the node relays a Spending account's `bond:<node>` (relayScreen.ts
 * `bondNodes`), over the node's THORNode RPC (`REDACTED_RPC`, CometBFT `abci_query` on the gRPC path, as liquidityRecord.ts):
 * `/types.Query/Node` `QueryNodeRequest {string address = 1; string height = 2}` (the latest height), answered as `/thorchain/node/<node>`:
 * `QueryNodeResponse {node_address = 1; status = 2; node_operator_address = 8; bond_providers = 10}` with `NodeBondProviders {providers = 2}`
 * and `NodeBondProvider {bond_address = 1}` (proto/thorchain/v1/types/query_node.proto, querier.go `queryNode`). For an address THORNode
 * holds no node at, it answers status `Unknown` (with whatever provider record a former node there left behind). The answer must name the
 * node asked for; any other shape, and any failed read, throws. An answer with an error code (THORNode refused the address) is undefined.
 */

export const THORNODE_NODE_PATH = '/types.Query/Node'
/** Providers one record may list (THORNode's mimir MaxBondProviders is far lower); more: not an answer this reader takes. */
const MAX_PROVIDERS = 1_000

export const nodeRequest = (node: string): Uint8Array => BinaryWriter.create().uint32(10).string(node).finish()

/** Each field of a protobuf message, in order; throws on bytes that are no message. */
const eachField = (bytes: Uint8Array, visit: (field: number, wire: number, reader: BinaryReader) => boolean): void => {
  const reader = new BinaryReader(bytes)
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (field === 0) throw new Error('bond node: not a protobuf message')
    if (!visit(field, wire, reader)) reader.skipType(wire)
  }
}

/** THORNode's answer for `node`, parsed. */
export const parseNodeAnswer = (bytes: Uint8Array, node: string): BondNodeReading => {
  let address: string | undefined
  let status = ''
  let operator = ''
  const providers: string[] = []
  const text = (wire: number, reader: BinaryReader): string => {
    if (wire !== 2) throw new Error('bond node: a field of another type')
    return reader.string()
  }
  eachField(bytes, (field, wire, reader) => {
    if (field === 1) address = text(wire, reader)
    else if (field === 2) status = text(wire, reader)
    else if (field === 8) operator = text(wire, reader)
    else if (field === 10) {
      if (wire !== 2) throw new Error('bond node: a field of another type')
      eachField(reader.bytes(), (inner, innerWire, innerReader) => {
        if (inner !== 2) return false
        if (innerWire !== 2) throw new Error('bond node: a field of another type')
        let provider = ''
        eachField(innerReader.bytes(), (item, itemWire, itemReader) => {
          if (item !== 1) return false
          provider = text(itemWire, itemReader)
          return true
        })
        if (providers.length >= MAX_PROVIDERS) throw new Error('bond node: too many providers')
        providers.push(provider)
        return true
      })
    } else return false
    return true
  })
  if (address !== node) throw new Error('bond node: another node answered')
  if (!/^[A-Za-z]{1,32}$/.test(status) && status !== '') throw new Error('bond node: not a status')
  return { status, operator, providers }
}

/** THORNode's record of `node` (a thor1 address in lower case), read at the latest height. */
export const readBondNode = async (ask: AbciAsk, node: string): Promise<BondNodeReading | undefined> => {
  const answer = await ask(THORNODE_NODE_PATH, nodeRequest(node))
  if ('refused' in answer) return undefined
  return parseNodeAnswer(answer.value, node)
}

/** The relay screen's node reader (relayScreen.ts `bondNodes`) over the node's THORNode RPC. */
export const thornodeBondNode = (rpc: string, timeoutMs?: number): BondNodeReader => {
  const ask = thornodeAbci(rpc, timeoutMs)
  return node => readBondNode(ask, node)
}
