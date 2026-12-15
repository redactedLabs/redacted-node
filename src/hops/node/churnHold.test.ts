import assert = require('node:assert/strict')
import test = require('node:test')

import { ChurnStatus } from '../../v2/node/contract'
import { ChurnHoldChain, createChurnHoldLimit, HOLD_CHURN_MARGIN_BLOCKS } from './churnHold'
import { NodeInfo } from './chainTypes'

// Errata E-75, review proxy-3: a held message dies when its node leaves the active set at a churn, so a node the coming churn can take out sends what it holds before it.

const member = (operator: string, activeSince: number, bond = 100n, registeredHeight = 1, lastActiveHeight = 9_900): NodeInfo =>
  ({ operator, active: true, standby: false, relayers: [], endpoint: 'https://x', lastActiveHeight, activeSince, bond: { denom: 'rune', amount: bond }, registeredHeight })
/** The rest of the set, younger and stronger than the members a test names. */
const others = (count: number) => Array.from({ length: Math.max(0, count) }, (_value, index) => member(`thor1z${index}`, 1_000 + index, 100_000n))

const world = () => {
  const state = {
    height: 10_000, next: 12_000, target: 21, active: 21, standby: 0, members: [member('thor1a', 5), member('thor1b', 7), member('thor1c', 9)],
    delegated: new Map<string, bigint>(), reads: 0, failing: false,
  }
  const chain: ChurnHoldChain = {
    churnStatus: async () => {
      state.reads++
      if (state.failing) throw new Error('no answer')
      return { params: { target_active: state.target, churn_interval_blocks: 14_400, ready_window_blocks: 4_800 }, last_churn_height: 0, next_churn_height: state.next, due: false,
        active_nodes: state.active, standby_nodes: state.standby } as ChurnStatus
    },
    activeNodes: async () => [...state.members, ...others(state.active - state.members.length)],
    delegated: async operator => state.delegated.get(operator) ?? 0n,
  }
  return { state, chain }
}

test('review proxy-3: no ready node waiting beyond the free slots, no exit, no limit; a churn further off than any hold, no limit and no reads of the set', async () => {
  const { state, chain } = world()
  let listed = 0
  const counted: ChurnHoldChain = { ...chain, activeNodes: async () => { listed++; return chain.activeNodes() } }
  const limit = createChurnHoldLimit({ chain: counted, operator: 'thor1a', refreshMs: 0 })
  assert.equal(await limit.read(state.height), undefined, 'no standby node')
  state.standby = 3
  state.active = 18
  assert.equal(await limit.read(state.height), undefined, 'three free slots take the three waiting nodes')
  assert.equal(listed, 0)
  state.active = 21
  state.next = state.height + 3_600 + HOLD_CHURN_MARGIN_BLOCKS + 1
  assert.equal(await limit.read(state.height), undefined, 'further off than any hold')
  assert.equal(listed, 0)
})

test('review proxy-3: the oldest member gives way when a ready node waits: its limit is 10 blocks before the churn; the others have none', async () => {
  const { state, chain } = world()
  state.standby = 1
  const of = (operator: string) => createChurnHoldLimit({ chain, operator, refreshMs: 0 }).read(state.height)
  assert.equal(await of('thor1a'), 12_000 - HOLD_CHURN_MARGIN_BLOCKS)
  assert.equal(await of('thor1b'), undefined)
  // Same height: the lower address.
  state.members = [member('thor1b', 5), member('thor1a', 5)]
  assert.equal(await of('thor1a'), 11_990)
  assert.equal(await of('thor1b'), undefined)
  // Not a member: nothing to protect (the relay is closed anyway).
  assert.equal(await of('thor1z'), undefined)
})

test('review proxy-3: the lowest-stake member too, when two ready nodes wait and the target allows two exits; its stake is its bond and its delegations, and the fill\'s order breaks a tie', async () => {
  const { state, chain } = world()
  state.members = [member('thor1a', 5, 500n), member('thor1b', 7, 300n), member('thor1c', 9, 100n)]
  const of = (operator: string) => createChurnHoldLimit({ chain, operator, refreshMs: 0 }).read(state.height)
  state.standby = 1
  assert.equal(await of('thor1c'), undefined, 'one waiting node: the oldest member only')
  state.standby = 2
  assert.equal(await of('thor1c'), 11_990)
  assert.equal(await of('thor1b'), undefined)
  // Delegations count: b is the lowest now.
  state.delegated.set('thor1c', 500n)
  assert.equal(await of('thor1b'), 11_990)
  assert.equal(await of('thor1c'), undefined)
  // A tie: the later registration, then the higher address.
  state.delegated.clear()
  state.members = [member('thor1a', 5, 500n), member('thor1b', 7, 100n, 3), member('thor1c', 9, 100n, 2)]
  assert.equal(await of('thor1b'), 11_990)
  assert.equal(await of('thor1c'), undefined)
  // A target below 6 has one exit.
  state.target = 5
  state.active = 5
  assert.equal(await of('thor1b'), undefined)
  assert.equal(await of('thor1a'), 11_990)
})

test('review proxy-3: a reading lasts a minute, a failed read keeps the last answer, and a limit that passed is read again sooner, so a churn that ran does not refuse holds for long', async () => {
  const { state, chain } = world()
  state.standby = 1
  let now = 1_000_000
  const limit = createChurnHoldLimit({ chain, operator: 'thor1a', clock: () => now })
  assert.equal(limit.known(), undefined)
  assert.equal(await limit.read(state.height), 11_990)
  assert.equal(limit.known(), 11_990)
  assert.equal(state.reads, 1)
  now += 59_000
  await limit.read(state.height)
  assert.equal(state.reads, 1)
  now += 2_000
  state.failing = true
  assert.equal(await limit.read(state.height), 11_990, 'a failed read keeps the last answer')
  state.failing = false
  now += 61_000
  assert.equal(await limit.read(state.height), 11_990)
  const reads = state.reads
  // Past its limit (the churn ran, the node stayed): looked at again after a block's time.
  state.next = 26_400
  now += 1_000
  assert.equal(await limit.read(12_001), 11_990)
  assert.equal(state.reads, reads)
  now += 6_000
  assert.equal(await limit.read(12_001), undefined, 'the next churn is far off again')
})

test('recheck of release B: the oldest member is down, two ready nodes wait: it leaves as not ready, the next-oldest leaves as the oldest, and that node has the limit; with one waiting its free slot takes it and nobody rotates', async () => {
  const { state, chain } = world()
  // Over one window before the due height: not ready at the churn.
  const stale = 12_000 - 4_800 - 1
  state.members = [member('thor1down', 5, 100n, 1, stale), member('thor1next', 7), member('thor1young', 9)]
  const of = (operator: string) => createChurnHoldLimit({ chain, operator, refreshMs: 0 }).read(state.height)
  state.standby = 2
  assert.equal(await of('thor1next'), 11_990, 'the churn takes this one out')
  assert.equal(await of('thor1young'), undefined)
  assert.equal(await of('thor1down'), 11_990, 'if it runs after all it leaves as well')
  // One waiting: the free slot takes it, so there is no rotation.
  state.standby = 1
  assert.equal(await of('thor1next'), undefined)
  assert.equal(await of('thor1down'), undefined)
})

test('recheck of release B: the lowest-stake member is down: the next-lowest is at risk, and only with three waiting on a full set: the free slot takes one of them', async () => {
  const { state, chain } = world()
  const stale = 12_000 - 4_800 - 1
  state.members = [member('thor1old', 5, 500n), member('thor1down', 6, 10n, 1, stale), member('thor1low', 7, 50n), member('thor1strong', 8, 500n)]
  const of = (operator: string) => createChurnHoldLimit({ chain, operator, refreshMs: 0 }).read(state.height)
  state.standby = 2
  assert.equal(await of('thor1old'), 11_990, 'one waiting past the free slot: the oldest')
  assert.equal(await of('thor1low'), undefined, 'and no second exit')
  state.standby = 3
  assert.equal(await of('thor1old'), 11_990)
  assert.equal(await of('thor1low'), 11_990, 'two waiting past the free slot')
  assert.equal(await of('thor1strong'), undefined)
})

test('recheck of release B: readiness is judged at the churn\'s due height, as the churn judges it: a member that stays ready until then keeps its rank, one that goes stale before it does not, whatever it answers now', async () => {
  const { state, chain } = world()
  const of = (operator: string) => createChurnHoldLimit({ chain, operator, refreshMs: 0 }).read(state.height)
  state.standby = 2
  // In the last window: exactly one window before the due height still counts.
  state.members = [member('thor1edge', 5, 100n, 1, 12_000 - 4_800), member('thor1next', 7, 1_000n), member('thor1low', 9, 50n)]
  assert.equal(await of('thor1edge'), 11_990)
  assert.equal(await of('thor1next'), undefined)
  // One block older: ready at this height (10,000 is within 4,800 of it), not at the due height.
  state.members = [member('thor1edge', 5, 100n, 1, 12_000 - 4_800 - 1), member('thor1next', 7, 1_000n), member('thor1low', 9, 50n)]
  assert.equal(await of('thor1next'), 11_990)
  // A heartbeat of the stale member takes the risk back at the next reading.
  state.members = [member('thor1edge', 5, 100n, 1, 9_900), member('thor1next', 7, 1_000n), member('thor1low', 9, 50n)]
  assert.equal(await of('thor1next'), undefined)
  assert.equal(await of('thor1edge'), 11_990)
})

test('FINISH-FIX churnhold (errata E-115 on release C): a member the chain still calls ready after a quiet stretch counts as kept, so the nodes waiting are not under-counted; the ranks stay as stale as before (a shorter window, never a missed exit)', async () => {
  const { state, chain } = world()
  const of = (operator: string) => createChurnHoldLimit({ chain, operator, refreshMs: 0 }).read(state.height)
  // Its last heartbeat is over one window before the due height, but the chain skips the blocks of a quiet stretch (1,200 blocks without a
  // heartbeat of any node, E-115) and answers `ready: true`: the churn keeps it, so with one node waiting the set is full and the oldest
  // rotates out, which is this member.
  const stale = 12_000 - 4_800 - 1
  const quiet = Object.assign(member('thor1quiet', 5, 100n, 1, stale), { ready: true })
  state.members = [quiet, member('thor1next', 7), member('thor1young', 9)]
  state.standby = 1
  assert.equal(await of('thor1quiet'), 11_990, 'the churn takes it out: the oldest of a full set with one waiting')
  // Which of the two leaves is the churn's to judge at the due height: the next-oldest is at risk too (as the release B rule ranks it).
  assert.equal(await of('thor1next'), 11_990)
  assert.equal(await of('thor1young'), undefined)
  // Not ready as the chain answers it either: it leaves as not ready, its free slot takes the one waiting, nobody rotates (as before).
  state.members = [Object.assign(member('thor1quiet', 5, 100n, 1, stale), { ready: false }), member('thor1next', 7), member('thor1young', 9)]
  assert.equal(await of('thor1quiet'), undefined)
  assert.equal(await of('thor1next'), undefined)
})
