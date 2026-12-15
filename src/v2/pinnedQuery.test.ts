import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryAllBalancesResponse } from 'cosmjs-types/cosmos/bank/v1beta1/query'
import { FUTURE_HEIGHT_RETRIES, pinnedBalances, queryAbciAt, type AbciQueryClient } from './pinnedQuery'

const FUTURE = 'Query failed with (26): cannot query with height in the future; please provide a valid height: invalid height'

const balancesAnswer = (height: number) => ({
  value: QueryAllBalancesResponse.encode(QueryAllBalancesResponse.fromPartial({ balances: [{ denom: 'rune', amount: '5' }] })).finish(),
  height,
})

test('a read pinned to a height the app has not committed yet is asked again at the same height (localnet g25)', async () => {
  const heights: number[] = []
  let calls = 0
  const client: AbciQueryClient = {
    async queryAbci(_path, _request, desiredHeight) {
      heights.push(desiredHeight!)
      if (calls++ < 2) throw new Error(FUTURE)
      return balancesAnswer(desiredHeight!)
    },
  }
  const out = await pinnedBalances(client, 'thor1x', 1234)
  assert.equal(out.get('rune'), 5n)
  assert.deepEqual(heights, [1234, 1234, 1234])
})

test('another error is not retried', async () => {
  let calls = 0
  const client: AbciQueryClient = { async queryAbci() { calls++; throw new Error('connection refused') } }
  await assert.rejects(queryAbciAt(client, '/p', new Uint8Array(), 7, 0), /connection refused/)
  assert.equal(calls, 1)
})

test('a height that stays in the future fails after the bounded retries', async () => {
  let calls = 0
  const client: AbciQueryClient = { async queryAbci() { calls++; throw new Error(FUTURE) } }
  await assert.rejects(queryAbciAt(client, '/p', new Uint8Array(), 7, 0), /height in the future/)
  assert.equal(calls, FUTURE_HEIGHT_RETRIES + 1)
})
