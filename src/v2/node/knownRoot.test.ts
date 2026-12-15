import assert = require('node:assert/strict')
import test = require('node:test')
import { fromUtf8, toBech32, toUtf8 } from '@cosmjs/encoding'
import { QuerySmartContractStateRequest, QuerySmartContractStateResponse } from 'cosmjs-types/cosmwasm/wasm/v1/query'

import { createRelayMetrics } from '../metrics'
import { nodeChainReaderFromClient } from './chain'
import { createChainConfirmer } from './confirm'
import { createRootCheck, ROOT_CHECK_TIMEOUT_MS } from './knownRoot'

// Node duty 11 (D12c): an own-funds attestation is signed only while the shield's root is a known root at the signing
// height, read at a pinned height on REDACTED_RPC and confirmed on an independent read failover (node/knownRoot.ts).

const proxy = toBech32('thor', new Uint8Array(32).fill(3))
const ROOT = '0'.repeat(63) + '3'
const HEIGHT = 28_000_000

type Call = { path: string; contract: string; query: unknown; height: number | undefined }

/**
 * A client that answers pinned ABCI smart queries the way a node does (pinnedQuery.ts): `is_known_root` from `known`,
 * at the height it was asked for, unless `answerAt` names another. Its unpinned queries fail: a root check never uses them.
 */
const pinnedClient = (state: {
  known: (root: string, height: number) => boolean
  answerAt?: (height: number) => number | undefined
  down?: boolean
  chainId?: string
  reaches?: number
  calls?: Call[]
  malformed?: boolean
}) => ({
  async getChainId() { return state.chainId ?? 'thorchain-1' },
  async getHeight() { return state.reaches ?? HEIGHT },
  async queryContractSmart(): Promise<never> { throw new Error('an unpinned read decided a root') },
  forceGetQueryClient() {
    return {
      async queryAbci(path: string, request: Uint8Array, desiredHeight?: number) {
        if (state.down) throw new Error('Bad status on response: 503')
        // A node that has not reached the height cannot answer at it.
        if (desiredHeight !== undefined && state.reaches !== undefined && desiredHeight > state.reaches) throw new Error('height is not available')
        const decoded = QuerySmartContractStateRequest.decode(request)
        const query = JSON.parse(fromUtf8(decoded.queryData)) as { is_known_root: { root: string } }
        state.calls?.push({ path, contract: decoded.address, query, height: desiredHeight })
        const answer = state.malformed ? { known: 'yes' } : { known: state.known(query.is_known_root.root, desiredHeight!) }
        return {
          value: QuerySmartContractStateResponse.encode({ data: toUtf8(JSON.stringify(answer)) }).finish(),
          height: state.answerAt ? state.answerAt(desiredHeight!) : desiredHeight,
        }
      },
    }
  },
})

test('the node reader asks is_known_root at exactly the height, and takes no answer from another height, a malformed one or an unpinned read', async () => {
  const calls: Call[] = []
  const state = { known: (root: string, height: number) => root === ROOT && height >= HEIGHT - 3, calls } as Parameters<typeof pinnedClient>[0]
  const reader = nodeChainReaderFromClient(pinnedClient(state) as never, { proxyContract: proxy, retryDelayMs: 1 })
  assert.equal(await reader.knownRootAt!(ROOT, HEIGHT), true)
  assert.equal(await reader.knownRootAt!(ROOT, HEIGHT - 4), false, 'the root was not yet known there')
  assert.equal(await reader.knownRootAt!('0'.repeat(63) + '4', HEIGHT), false)
  assert.deepEqual(calls, [HEIGHT, HEIGHT - 4, HEIGHT].map((height, index) => ({
    path: '/cosmwasm.wasm.v1.Query/SmartContractState', contract: proxy, height,
    query: { is_known_root: { root: index === 2 ? '0'.repeat(63) + '4' : ROOT } },
  })), 'an ABCI query at the pinned height, on the proxy')
  // A node that answers from another height (or a backend that ignores the height) has not answered.
  state.answerAt = height => height + 1
  await assert.rejects(reader.knownRootAt!(ROOT, HEIGHT), /another height/)
  state.answerAt = () => undefined
  await assert.rejects(reader.knownRootAt!(ROOT, HEIGHT), /another height/)
  state.answerAt = undefined
  // Not a boolean, or not a canonical root: nothing to act on.
  state.malformed = true
  await assert.rejects(reader.knownRootAt!(ROOT, HEIGHT), /Invalid known root response/)
  state.malformed = false
  await assert.rejects(reader.knownRootAt!('F'.repeat(64), HEIGHT), /Invalid root/)
  await assert.rejects(reader.knownRootAt!(ROOT, 0), /Invalid query height/)
  // A client that cannot pin a height never answers from an unpinned read.
  const unpinned = nodeChainReaderFromClient({ async getHeight() { return HEIGHT }, async queryContractSmart() { return { known: true } } } as never,
    { proxyContract: proxy })
  await assert.rejects(unpinned.knownRootAt!(ROOT, HEIGHT), /Pinned contract queries are unavailable/)
  // A transient failure is retried once, and then given up.
  let failures = 1
  const flaky = nodeChainReaderFromClient({
    ...pinnedClient({ known: () => true }),
    forceGetQueryClient: () => ({
      async queryAbci(path: string, request: Uint8Array, height?: number) {
        if (failures-- > 0) throw new Error('Bad status on response: 503')
        return pinnedClient({ known: () => true }).forceGetQueryClient().queryAbci(path, request, height)
      },
    }),
  } as never, { proxyContract: proxy, retryDelayMs: 1 })
  assert.equal(await flaky.knownRootAt!(ROOT, HEIGHT), true)
  failures = 2
  await assert.rejects(flaky.knownRootAt!(ROOT, HEIGHT), /503/)
})

test('the confirmer\'s known root is the first independent failover that answers, at the same pinned height', async () => {
  const states: Record<string, Parameters<typeof pinnedClient>[0]> = {
    'https://down.example': { known: () => true, down: true },
    'https://behind.example': { known: () => true, reaches: HEIGHT - 6 },
    'https://other.example': { known: () => true, chainId: 'thorchain-stagenet-2' },
    'https://good.example': { known: (root, height) => root === ROOT && height >= HEIGHT - 3, calls: [] },
    'https://second.example': { known: () => false, calls: [] },
  }
  const logs: string[] = []
  const confirmer = createChainConfirmer({
    urls: Object.keys(states), chainId: 'thorchain-1', proxyContract: proxy, timeoutMs: 200, log: line => logs.push(line),
    connect: async url => pinnedClient(states[url]) as never,
  })
  assert.equal(confirmer.configured, 5)
  // The failovers that are down, behind the height or on another chain have not answered; the first that has decides.
  assert.equal(await confirmer.knownRoot(ROOT, HEIGHT), true)
  assert.equal(await confirmer.knownRoot(ROOT, HEIGHT - 5), false, 'known at neither height there: a decisive no')
  assert.equal(await confirmer.knownRoot('0'.repeat(63) + '4', HEIGHT), false)
  assert.deepEqual(states['https://good.example'].calls!.map(call => [call.height, call.query]),
    [[HEIGHT, { is_known_root: { root: ROOT } }], [HEIGHT - 5, { is_known_root: { root: ROOT } }],
      [HEIGHT, { is_known_root: { root: '0'.repeat(63) + '4' } }]], 'pinned at the height asked, never the latest')
  assert.deepEqual(states['https://second.example'].calls, [], 'the first answer decides: no other failover is asked')
  assert.deepEqual(logs, ['Relayer node: a read failover serves a different chain and confirms nothing'])
  // None answering: undefined (an unconfirmed reading), never a guess.
  for (const url of ['https://good.example', 'https://second.example']) states[url].down = true
  assert.equal(await confirmer.knownRoot(ROOT, HEIGHT), undefined)
  // An answer from another height, or a malformed one, is no answer either.
  const stubborn = createChainConfirmer({
    urls: ['https://a.example'], chainId: 'thorchain-1', proxyContract: proxy, timeoutMs: 200,
    connect: async () => pinnedClient({ known: () => true, answerAt: height => height - 1 }) as never,
  })
  assert.equal(await stubborn.knownRoot(ROOT, HEIGHT), undefined)
  const malformed = createChainConfirmer({
    urls: ['https://a.example'], chainId: 'thorchain-1', proxyContract: proxy, timeoutMs: 200,
    connect: async () => pinnedClient({ known: () => true, malformed: true }) as never,
  })
  assert.equal(await malformed.knownRoot(ROOT, HEIGHT), undefined)
  // No failover configured: nothing to ask.
  const none = createChainConfirmer({ urls: [], chainId: 'thorchain-1', proxyContract: proxy, connect: async () => pinnedClient({ known: () => true }) as never })
  assert.equal(none.configured, 0)
  assert.equal(await none.knownRoot(ROOT, HEIGHT), undefined)
})

/** REDACTED_RPC's reader and the failovers' confirmer as stubs that record the heights they were asked at. */
const harness = (config: {
  primary?: (root: string, height: number) => Promise<boolean>
  failovers?: number
  failover?: (root: string, height: number) => Promise<boolean | undefined>
  timeoutMs?: number
}) => {
  const asked: string[] = []
  const metrics = createRelayMetrics()
  const check = createRootCheck({
    primary: { knownRootAt: async (root, height) => { asked.push(`primary@${height}`); return (config.primary ?? (async () => true))(root, height) } },
    confirmer: {
      configured: config.failovers ?? 0,
      knownRoot: async (root, height) => { asked.push(`failover@${height}`); return (config.failover ?? (async () => undefined))(root, height) },
    },
    metrics, ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}),
  })
  return { check, asked, counters: () => metrics.flush().counters }
}

test('a root is known only when REDACTED_RPC shows it at the pinned height and an independent failover, where one is configured, agrees', async () => {
  // Not known on REDACTED_RPC: refused at once, no failover asked.
  const unknown = harness({ primary: async () => false, failovers: 2, failover: async () => true })
  assert.equal(await unknown.check(ROOT, HEIGHT), 'unknown')
  assert.deepEqual(unknown.asked, [`primary@${HEIGHT}`])
  assert.deepEqual(unknown.counters(), { 'own_funds.root.primary_unknown': 1 })
  // Known on REDACTED_RPC and no independent failover configured: REDACTED_RPC alone decides (GET /node says so).
  const alone = harness({ failovers: 0 })
  assert.equal(await alone.check(ROOT, HEIGHT), 'known')
  assert.deepEqual([alone.asked, alone.counters()], [[`primary@${HEIGHT}`], { 'own_funds.root.known_primary_only': 1 }])
  // Confirmed by the failover, at the same height.
  const confirmed = harness({ failovers: 1, failover: async () => true })
  assert.equal(await confirmed.check(ROOT, HEIGHT), 'known')
  assert.deepEqual([confirmed.asked, confirmed.counters()], [[`primary@${HEIGHT}`, `failover@${HEIGHT}`], { 'own_funds.root.known': 1 }])
  // A failover that shows it unknown contradicts REDACTED_RPC: nothing is signed while they disagree (counted).
  const contradicted = harness({ failovers: 1, failover: async () => false })
  assert.equal(await contradicted.check(ROOT, HEIGHT), 'unknown')
  assert.deepEqual(contradicted.counters(), { 'own_funds.root.contradicted': 1 })
  // Failovers configured and none answered: unconfirmed, so unavailable (ask again, or another node).
  const unconfirmed = harness({ failovers: 2, failover: async () => undefined })
  assert.equal(await unconfirmed.check(ROOT, HEIGHT), 'unavailable')
  assert.deepEqual(unconfirmed.counters(), { 'own_funds.root.unconfirmed': 1 })
  const rejecting = harness({ failovers: 1, failover: async () => { throw new Error('boom') } })
  assert.equal(await rejecting.check(ROOT, HEIGHT), 'unavailable')
  // REDACTED_RPC that cannot answer at the height: unavailable, and the failover is never asked in its place.
  const failing = harness({ primary: async () => { throw new Error('Contract query answered at another height') }, failovers: 1, failover: async () => true })
  assert.equal(await failing.check(ROOT, HEIGHT), 'unavailable')
  assert.deepEqual([failing.asked, failing.counters()], [[`primary@${HEIGHT}`], { 'own_funds.root.primary_unavailable': 1 }])
  // A height that is none.
  for (const height of [0, -1, 1.5, Number.NaN]) assert.equal(await harness({}).check(ROOT, height), 'unavailable', String(height))
})

test('the whole check is bounded: a read that never answers is unavailable, not a signature', async () => {
  const hanging = harness({ primary: () => new Promise(() => undefined), timeoutMs: 100 })
  assert.equal(await hanging.check(ROOT, HEIGHT), 'unavailable')
  assert.deepEqual(hanging.counters(), { 'own_funds.root.timeout': 1 })
  const slowFailover = harness({ failovers: 1, failover: () => new Promise(() => undefined), timeoutMs: 100 })
  assert.equal(await slowFailover.check(ROOT, HEIGHT), 'unavailable')
  assert.equal(ROOT_CHECK_TIMEOUT_MS, 8_000)
  assert.throws(() => createRootCheck({ primary: { knownRootAt: async () => true }, confirmer: { configured: 0, knownRoot: async () => undefined }, timeoutMs: 5 }), /bound/)
})
