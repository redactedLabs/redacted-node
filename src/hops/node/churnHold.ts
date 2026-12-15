import { HopsChain } from './chain'
import { NodeInfo } from './chainTypes'
import { DEFAULT_MAX_HOLD_BLOCKS } from './holds'

/**
 * Errata E-75, review proxy-3: a message a node holds dies when the node leaves the active set before it is sent: the proxy takes a relayed message only
 * from an active node and a bound one only from that node, and a hold now lasts up to 6 hours, so about one in eleven crosses a churn. Nothing is
 * lost but time (the note stays unspent and the client goes on after the message's expiry), yet the client hears `held` and the browser may be closed.
 *
 * The decision, at the node: **the window is capped**. A node the coming churn can take out sends what it holds at least `HOLD_CHURN_MARGIN_BLOCKS` before
 * the churn's due height (a churn cannot run earlier), takes a hold only up to there, and shows it: `max_hold_blocks` in `GET /node` is the longest
 * hold it offers now, 0 inside the margin (a hold asked for there is refused with `429 BUSY`, kind `hold_churn`, typed so that the client's inputs are free
 * at once), which the SDK and the app already read (a client asks for less, or picks another node). Why not leave it to
 * the client: it would need new code to read the set, the choice is stale by the time a part is handed in hours later, and a risk that arises
 * after the hold was accepted (a node registers, a stake changes) is one only the node can still act on, with the browser closed. Cost: only for the one or
 * two nodes at risk, in the last 3,600 of 14,400 blocks, and only while ready nodes wait: a shorter window, still uniform.
 *
 * Who can leave (churn.rs): while more nodes wait than slots are free, the oldest member (the smallest `active_since`, then the lower address), and with two
 * or more waiting and a target of at least 6 also the lowest-stake member (the lowest bond plus delegations, then the later registration, then the higher
 * address). Errata E-75, the recheck of release B: both are ranked among the members that keep their slot, as `kept` in churn.rs: a member not ready at the churn's due height
 * (`last_active_height + ready_window_blocks < due`; judged at the due height, as the churn will, not at this height as the `ready` a node answers says) leaves as
 * `not_ready`, which is no rotation, so the next-oldest or the next-lowest then leaves in its place, and its free slot takes one waiting node first (with one member down, the
 * lowest-stake exit needs three waiting). `standby_nodes` also counts nodes that are not ready, so this can see a risk that is none, which costs a shorter window. A node that
 * leaves on its own (`unbond`, at once at any size) drains first: OPERATOR-GUIDE-STRICT.md §11. A node that misses its heartbeats (`not_ready`) is a node that is down; if it runs
 * after all, it is at risk too, and its next heartbeat takes the risk back. Errata E-115 (release C): the churn leaves the blocks of a quiet
 * stretch (CHURN_QUIET_BLOCKS, 1,200 blocks without any node's heartbeat) out of readiness, so `last_active_height` alone can call a member
 * not ready that the churn keeps; a member whose record answers `ready: true` therefore also counts as kept for the nodes that wait (FINISH-FIX
 * churnhold: more waiting, never fewer), while the oldest and the lowest stake are still ranked among the members `last_active_height` keeps
 * (this node is at risk under either reading: a shorter window, never a missed exit).
 */
export const HOLD_CHURN_MARGIN_BLOCKS = 10
const REFRESH_MS = 60_000
/** A limit that passed: the churn is due or ran, so the answer changes soon. */
const PASSED_REFRESH_MS = 6_000

export type ChurnHoldChain = Pick<HopsChain, 'churnStatus' | 'activeNodes' | 'delegated'>

export type ChurnHoldLimit = {
  /** The last height this node should send a held message at, at `height`; undefined when the coming churn cannot take it out. A failed read keeps the last answer. */
  read(height: number): Promise<number | undefined>
  /** The last answer, without reading (`GET /node`). */
  known(): number | undefined
}

/** The member the fill ranks last among equals of the current currency: the lowest stake, then the later registration, then the higher address. */
const lowestStake = async (chain: ChurnHoldChain, members: NodeInfo[]): Promise<string | undefined> => {
  if (members.some(node => !node.bond)) return undefined
  const ranked = await Promise.all(members.map(async node => ({ node, stake: node.bond!.amount + await chain.delegated(node.operator, node.bond!.denom) })))
  ranked.sort((left, right) => (left.stake !== right.stake ? (left.stake < right.stake ? -1 : 1)
    : (right.node.registeredHeight ?? 0) - (left.node.registeredHeight ?? 0) || (left.node.operator > right.node.operator ? -1 : 1)))
  return ranked[0]?.node.operator
}

export const createChurnHoldLimit = (params: {
  chain: ChurnHoldChain
  operator: string
  refreshMs?: number
  clock?: () => number
}): ChurnHoldLimit => {
  const clock = params.clock ?? Date.now
  const refreshMs = params.refreshMs ?? REFRESH_MS
  let limit: number | undefined
  let readAt: number | undefined

  const reading = async (height: number): Promise<number | undefined> => {
    const status = await params.chain.churnStatus()
    if (!status) return undefined
    const last = status.next_churn_height - HOLD_CHURN_MARGIN_BLOCKS
    // Nothing held can reach it, whatever this node offers now (a draining node still holds what it took): nothing more to read.
    if (last - height > DEFAULT_MAX_HOLD_BLOCKS) return undefined
    const waitingAtMost = (kept: number) => status.standby_nodes - Math.max(0, status.params.target_active - kept)
    // Members that are not ready free slots, so this is the most that can wait: none, and nothing more needs reading.
    if (waitingAtMost(status.active_nodes) <= 0) return undefined
    const members = await params.chain.activeNodes()
    if (!members.some(node => node.operator === params.operator)) return undefined
    const kept = members.filter(node => node.lastActiveHeight + status.params.ready_window_blocks >= status.next_churn_height)
    // FINISH-FIX churnhold (errata E-115, release C): the churn does not count the blocks of a quiet stretch, so a member whose last heartbeat
    // looks stale here may still be kept; the chain's own `ready` shows that. Counted as kept for the nodes that wait (more wait, never
    // fewer); the ranks below stay among `kept`, so this node is at risk wherever it would be under either reading.
    const keptAtMost = members.filter(node => kept.includes(node) || node.ready === true).length
    const waiting = waitingAtMost(keptAtMost)
    if (waiting <= 0) return undefined
    if (!kept.some(node => node.operator === params.operator)) return last
    const byAge = [...kept].sort((left, right) => (left.activeSince ?? Infinity) - (right.activeSince ?? Infinity) || (left.operator < right.operator ? -1 : 1))
    if (byAge[0].operator === params.operator) return last
    const twoExits = waiting >= 2 && Math.floor(status.params.target_active / 3) >= 2
    return twoExits && await lowestStake(params.chain, kept) === params.operator ? last : undefined
  }

  return {
    async read(height) {
      const age = readAt === undefined ? Infinity : clock() - readAt
      if (age < (limit !== undefined && height > limit ? Math.min(refreshMs, PASSED_REFRESH_MS) : refreshMs)) return limit
      try {
        limit = await reading(height)
        readAt = clock()
      } catch (_error) { /* the last answer stands, and the next look reads again */ }
      return limit
    },
    known: () => limit,
  }
}
