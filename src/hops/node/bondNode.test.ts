import assert = require('node:assert/strict')
import test = require('node:test')
import { BinaryWriter } from 'cosmjs-types/binary'

import { nodeRequest, parseNodeAnswer, readBondNode, THORNODE_NODE_PATH } from './bondNode'
import { AbciAnswer } from './liquidityRecord'
import { address } from '../testing/harness'

// Review M1 (node bonds): THORNode's record of a node, read before a Spending account's `bond:<node>` is relayed: QueryNodeResponse
// {node_address 1, status 2, node_operator_address 8, bond_providers 10 = NodeBondProviders {node_operator_fee 1, providers 2 =
// NodeBondProvider {bond_address 1, bond 2}}} (THORNode 3.20.3 proto/thorchain/v1/types/query_node.proto, querier.go `queryNode`).

const node = address(45)
const account = address(40)
const operator = address(46)
const other = address(47)

type Field = [number, string] | [number, 'varint', number] | [number, 'message', Uint8Array]
const message = (fields: Field[]): Uint8Array => {
  const writer = BinaryWriter.create()
  for (const field of fields) {
    if (field.length === 2) writer.uint32((field[0] << 3) | 2).string(field[1])
    else if (field[1] === 'varint') writer.uint32((field[0] << 3) | 0).int64(field[2])
    else writer.uint32((field[0] << 3) | 2).bytes(field[2])
  }
  return writer.finish()
}
/** THORNode's answer as the querier writes it (pub keys, heights, membership, jail and the rest beside the fields read). */
const answerOf = (fields: { address?: string; status?: string; operator?: string; providers?: string[] }) => message([
  ...(fields.address !== undefined ? [[1, fields.address] as Field] : []),
  ...(fields.status !== undefined ? [[2, fields.status] as Field] : []),
  [3, 'message', message([[1, 'thorpub1secp'], [2, 'thorpub1ed']])], [4, 'thorcpub1cons'], [5, 'peer'], [6, 'varint', 100], [7, 'varint', 120],
  ...(fields.operator !== undefined ? [[8, fields.operator] as Field] : []),
  [9, '300000000000'],
  ...(fields.providers ? [[10, 'message', message([[1, '2000'], ...fields.providers.map(provider => [2, 'message', message([[1, provider], [2, '100000000']])] as Field)])] as Field] : []),
  [11, 'thorpub1member'], [12, 'varint', 0], [15, '1.2.3.4'], [16, '3.20.3'], [17, 'varint', 3], [19, '0'],
])
const asker = (answer: AbciAnswer | Error) => {
  const asked: Array<{ path: string; request: string }> = []
  return {
    asked,
    ask: async (path: string, request: Uint8Array): Promise<AbciAnswer> => {
      asked.push({ path, request: Buffer.from(request).toString('hex') })
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

test('review M1: the request is QueryNodeRequest {address 1} at the latest height, on /types.Query/Node', async () => {
  assert.equal(THORNODE_NODE_PATH, '/types.Query/Node')
  assert.equal(Buffer.from(nodeRequest(node)).toString('hex'), '0a' + node.length.toString(16).padStart(2, '0') + Buffer.from(node).toString('hex'))
  const { ask, asked } = asker({ value: answerOf({ address: node, status: 'Active', operator, providers: [operator, account] }) })
  assert.deepEqual(await readBondNode(ask, node), { status: 'Active', operator, providers: [operator, account] })
  assert.deepEqual(asked, [{ path: THORNODE_NODE_PATH, request: Buffer.from(nodeRequest(node)).toString('hex') }])
})

test('review M1: the node\'s status, operator and providers as THORNode answers them; an unknown node is `Unknown` with whatever record was left', async () => {
  // A node THORNode holds none of: status Unknown, no operator, and the provider record a former node at that address left behind.
  assert.deepEqual(parseNodeAnswer(answerOf({ address: node, status: 'Unknown', providers: [other] }), node), { status: 'Unknown', operator: '', providers: [other] })
  // Standby with no providers field, and a provider entry with no address (both as protobuf writes empty values).
  assert.deepEqual(parseNodeAnswer(answerOf({ address: node, status: 'Standby', operator }), node), { status: 'Standby', operator, providers: [] })
  assert.deepEqual(parseNodeAnswer(answerOf({ address: node, status: 'Ready', operator, providers: [''] }), node), { status: 'Ready', operator, providers: [''] })
  // THORNode refused the address (an error code): no record.
  assert.equal(await readBondNode(asker({ refused: 'invalid account address' }).ask, node), undefined)
})

test('review M1: another node\'s answer, a field of another type, a status that is no word and bytes that are no message are no answer; a failed read throws', async () => {
  assert.throws(() => parseNodeAnswer(answerOf({ address: other, status: 'Active', operator, providers: [account] }), node), /another node answered/)
  assert.throws(() => parseNodeAnswer(answerOf({ status: 'Active', operator, providers: [account] }), node), /another node answered/)
  assert.throws(() => parseNodeAnswer(message([[1, node], [2, 'varint', 1]]), node), /another type/)
  assert.throws(() => parseNodeAnswer(message([[1, node], [10, 'varint', 1]]), node), /another type/)
  assert.throws(() => parseNodeAnswer(message([[1, node], [10, 'message', message([[2, 'varint', 1]])]]), node), /another type/)
  assert.throws(() => parseNodeAnswer(message([[1, node], [2, 'Act ive']]), node), /not a status/)
  assert.throws(() => parseNodeAnswer(Uint8Array.from([0x00, 0x01]), node))
  await assert.rejects(readBondNode(asker(new Error('rpc down')).ask, node), /rpc down/)
})
