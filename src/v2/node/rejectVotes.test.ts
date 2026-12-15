import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import { createRelayMetrics } from '../metrics'
import { V2DepositSourceRefusedError, V2ScreeningRefusedError, V2ScreeningUnavailableError } from '../screening/errors'
import { ScreeningDecision } from '../screening/log'
import { ShieldAccountingResult } from '../screening/relayScreening'
import { FlagEvidence, FlagScreening, ScreeningTarget } from '../screening/screener'
import { sameKeyTwins } from '../screening/twins'
import { isRejectReason, MAX_REJECT_REASON_BYTES, PendingDeposit, rejectPendingDepositMsg } from './contract'
import { createPendingEvidence, createRejectVoter, RejectEvidence, rejectReason, VoteSender } from './rejectVotes'

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const operator = thor(1)
const relayer = thor(3)

/** A parsed pending entry (contract.ts parsePendingDeposit). */
const entry = (id: number, overrides: Partial<PendingDeposit> = {}): PendingDeposit => ({
  id, kind: 'deposit', commitment: '0'.repeat(63) + '1', amount: { denom: 'rune', amount: '100000000' }, source: thor(20 + id),
  node: thor(2), deposit_height: 27_800 + id, release_height: 29_000 + id, status: 'waiting', votes: [], ...overrides,
})
const flag = (address: string, overrides: Partial<RejectEvidence> = {}): RejectEvidence => ({
  address, chain: 'THOR', purposes: ['pending_deposit_source'], basis: 'ozone_online', reference: 'ofac_sdn', role: 'source', ...overrides,
})

// --- the reason a vote cites --------------------------------------------------------

test('a reject vote cites the flagged address, its role, the basis and Ozone\'s reference, in at most 256 printable bytes', () => {
  const reason = rejectReason(flag(thor(7)))
  assert.equal(reason, `Ozone flag: source THOR:${thor(7)}; basis ozone_online; evidence ofac_sdn`)
  const snapshot = rejectReason(flag('0x' + '11'.repeat(20), { chain: 'ETH', role: 'funding_source_twin', basis: 'ozone_snapshot',
    reference: 'oz:v12:flagged:OFAC_SDN,LAZARUS' }))
  assert.equal(snapshot, `Ozone flag: funding source key twin ETH:0x${'11'.repeat(20)}; basis ozone_snapshot; evidence oz:v12:flagged:OFAC_SDN,LAZARUS`)
  assert.equal(rejectReason(flag(thor(7), { reference: undefined })).endsWith('evidence none'), true)
  // Whatever the reference or address holds: printable ASCII, within the contract's bound, accepted by the message builder.
  const cases = [
    flag(thor(7), { reference: 'x'.repeat(600) }),
    flag(thor(7), { reference: 'matches:ofac_sdn, eu_fsf\nünïcode\u0000' }),
    flag('addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x'.repeat(3),
      { chain: 'ADA', role: 'subwallet', reference: 'y'.repeat(300) }),
  ]
  for (const evidence of cases) {
    const text = rejectReason(evidence)
    assert(Buffer.byteLength(text) <= MAX_REJECT_REASON_BYTES && isRejectReason(text), text)
    assert.doesNotThrow(() => rejectPendingDepositMsg(1, text))
    assert(text.startsWith(`Ozone flag: ${evidence.role === 'subwallet' ? 'shielding sub-wallet' : 'source'} ${evidence.chain}:`))
  }
  assert.match(rejectReason(cases[0]), /evidence x+\.\.\.$/, 'a long reference is shortened, not dropped')
  assert.match(rejectReason(cases[1]), /evidence matches:ofac_sdn,\?eu_fsf\?/, 'spaces and control or non-ASCII characters become ?')
})

// --- the evidence for an entry ------------------------------------------------------

/** A screener whose flags() answers from a table: `CHAIN:address` flagged, unscreenable or without a verdict. */
const fakeScreener = (table: Record<string, 'flagged' | 'unscreenable' | 'unavailable'>, chains = ['THOR', 'BTC', 'ETH']) => {
  const asked: ScreeningTarget[][] = []
  return {
    asked,
    screens: (chain: string) => chains.includes(chain.toUpperCase()),
    flags: async (targets: ScreeningTarget[]): Promise<FlagScreening> => {
      asked.push(targets)
      const flags: FlagEvidence[] = []
      let unscreenable = false
      let unavailable = false
      for (const target of targets) {
        const verdict = table[`${target.chain}:${target.address}`]
        if (verdict === 'flagged') flags.push({ address: target.address, chain: target.chain, purposes: [target.purpose], basis: 'ozone_online', reference: `ref-${target.chain}` })
        else if (verdict === 'unscreenable' && !target.optional) unscreenable = true
        else if (verdict === 'unavailable') unavailable = true
      }
      return { flags, unscreenable, unavailable }
    },
  }
}
const accounted = (overrides: Partial<ShieldAccountingResult> = {}): ShieldAccountingResult => ({
  subwallet: thor(9, 32), height: 30_000, balances: new Map(), coins: new Map(), deficits: 0, shields: [], flaggedSources: [], ...overrides,
} as unknown as ShieldAccountingResult)

test('the evidence for a pending deposit: its source and the same key\'s twins, exactly as an attestation screens them', async () => {
  const source = thor(7)
  const twins = sameKeyTwins(source)
  const btc = twins.find(twin => twin.chain === 'BTC')!
  const screener = fakeScreener({ [`BTC:${btc.address}`]: 'flagged' })
  const evidenceOf = createPendingEvidence({ screener })
  const found = await evidenceOf(entry(1, { source }))
  assert.deepEqual(found, { address: btc.address, chain: 'BTC', purposes: ['pending_deposit_source_twin'], basis: 'ozone_online',
    reference: 'ref-BTC', role: 'source_twin' })
  // The source itself, then every twin on a chain this node screens (optional: a chain it cannot screen is skipped).
  assert.deepEqual(screener.asked[0][0], { address: source, chain: 'THOR', purpose: 'pending_deposit_source' })
  assert.deepEqual(screener.asked[0].slice(1).map(target => [target.chain, target.purpose, target.optional]),
    twins.filter(twin => ['THOR', 'BTC', 'ETH'].includes(twin.chain)).map(twin => [twin.chain, 'pending_deposit_source_twin', true]))
  // The source's own flag comes first.
  const both = createPendingEvidence({ screener: fakeScreener({ [`THOR:${source}`]: 'flagged', [`BTC:${btc.address}`]: 'flagged' }) })
  assert.equal((await both(entry(1, { source })))!.role, 'source')
  // Clean: no evidence. No verdict now, or a source that cannot be screened: never a reason, an error instead.
  assert.equal(await createPendingEvidence({ screener: fakeScreener({}) })(entry(1, { source })), undefined)
  await assert.rejects(createPendingEvidence({ screener: fakeScreener({ [`THOR:${source}`]: 'unavailable' }) })(entry(1, { source })),
    V2ScreeningUnavailableError)
  await assert.rejects(createPendingEvidence({ screener: fakeScreener({ [`THOR:${source}`]: 'unscreenable' }) })(entry(1, { source })),
    (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
  // A flag stands even when a sibling had no verdict.
  const partial = createPendingEvidence({ screener: fakeScreener({ [`THOR:${source}`]: 'flagged', [`BTC:${btc.address}`]: 'unavailable' }) })
  assert.equal((await partial(entry(1, { source })))!.role, 'source')
  // A screener without flags() (an older build of this service): no verdict.
  await assert.rejects(createPendingEvidence({ screener: { screens: () => true } })(entry(1)), V2ScreeningUnavailableError)
})

test('the evidence for a pending shield: its sub-wallet, else a flagged funding source, only when the shield took flagged value', async () => {
  const subwallet = thor(9, 32)
  const shield = entry(4, { kind: 'shield', node: null, source: subwallet, deposit_height: 29_500, amount: { denom: 'rune', amount: '150' } })
  const mallory = thor(4)
  const debit = (flagged: bigint, overrides: Record<string, unknown> = {}) => ({ tx: 'TX1', height: 29_500, denom: 'rune', amount: 150n, flagged, heldBack: flagged, ...overrides })
  let result = accounted({ shields: [debit(50n)], flaggedSources: [{ address: mallory, chain: 'THOR' }] })
  const accounting = { account: async (address: string) => { assert.equal(address, subwallet); return result } }
  const screener = fakeScreener({ [`THOR:${mallory}`]: 'flagged' })
  const evidenceOf = createPendingEvidence({ screener, accounting })
  assert.deepEqual(await evidenceOf(shield), { address: mallory, chain: 'THOR', purposes: ['pending_shield_funding_source'], basis: 'ozone_online',
    reference: 'ref-THOR', role: 'funding_source' })
  assert.deepEqual(screener.asked.map(targets => targets.map(target => target.purpose)), [['pending_shield_subwallet'], ['pending_shield_funding_source']])
  // Griefing-safe: a flagged credit the shield did not take (dust sent to a victim) is no reason.
  result = accounted({ shields: [debit(0n, { heldBack: 0n })], flaggedSources: [{ address: mallory, chain: 'THOR' }] })
  assert.equal(await evidenceOf(shield), undefined)
  // Held back for another reason (unscreenable, converted): taken, but no flag to cite.
  result = accounted({ shields: [debit(0n, { heldBack: 150n })], flaggedSources: [] })
  assert.equal(await evidenceOf(shield), undefined)
  // Only the shield's own debit counts: the same block, coin and amount as the entry.
  for (const other of [debit(50n, { height: 29_499 }), debit(50n, { denom: 'tcy' }), debit(50n, { amount: 151n })]) {
    result = accounted({ shields: [other], flaggedSources: [{ address: mallory, chain: 'THOR' }] })
    assert.equal(await evidenceOf(shield), undefined, JSON.stringify(other, (_key, value) => (typeof value === 'bigint' ? `${value}` : value)))
  }
  // A source flagged through another encoding of its key cites that encoding.
  const listed = { address: '0x' + '44'.repeat(20), chain: 'ETH' }
  result = accounted({ shields: [debit(50n)], flaggedSources: [{ address: mallory, chain: 'THOR', twin: listed }] })
  const twin = await createPendingEvidence({ screener: fakeScreener({ [`ETH:${listed.address}`]: 'flagged' }), accounting })(shield)
  assert.deepEqual([twin!.role, twin!.address, twin!.chain], ['funding_source_twin', listed.address, 'ETH'])
  // A verdict that changed since the accounting: no flag to cite now, no vote.
  result = accounted({ shields: [debit(50n)], flaggedSources: [{ address: mallory, chain: 'THOR' }] })
  assert.equal(await createPendingEvidence({ screener: fakeScreener({}), accounting })(shield), undefined)
  // The sub-wallet itself flagged: no history needed.
  const own = await createPendingEvidence({ screener: fakeScreener({ [`THOR:${subwallet}`]: 'flagged' }), accounting: { account: async () => assert.fail('read') } })(shield)
  assert.equal(own!.role, 'subwallet')
  // Without the shield accounting (a node that has none) a shield cannot be screened.
  await assert.rejects(createPendingEvidence({ screener: fakeScreener({}) })(shield),
    (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
  // The history cannot be read now: no verdict.
  await assert.rejects(createPendingEvidence({ screener: fakeScreener({}), accounting: { account: async () => { throw new V2ScreeningUnavailableError() } } })(shield),
    V2ScreeningUnavailableError)
})

// --- the voter ----------------------------------------------------------------------

type Harness = {
  queue: PendingDeposit[]
  evidence: Map<number, RejectEvidence | Error>
  screened: number[]
  sent: Array<{ address: string; message: { reject_pending_deposit: { id: number; reason: string } } }>
  records: ScreeningDecision[]
  logs: string[]
  now: number
  answer: () => Promise<{ transactionHash: string }>
  recordFails: boolean
  senders: string[]
  active: boolean
  canScreen: boolean
  readFails: boolean
  supported: boolean
}

const harness = (options: { voting?: boolean; maxScreeningsPerCheck?: number; rescreenMs?: number } = {}) => {
  const state: Harness = {
    queue: [], evidence: new Map(), screened: [], sent: [], records: [], logs: [], now: 1_000_000,
    answer: async () => ({ transactionHash: 'AB'.repeat(32) }), recordFails: false, senders: [relayer], active: true, canScreen: true,
    readFails: false, supported: true,
  }
  const metrics = createRelayMetrics()
  const voter = createRejectVoter({
    operator,
    pendingDeposits: async (startAfter, limit = 30) => {
      if (state.readFails) throw new Error('Bad status on response: 502')
      if (!state.supported) return undefined
      return state.queue.filter(item => startAfter === undefined || item.id > startAfter).slice(0, limit)
    },
    evidenceOf: async pending => {
      state.screened.push(pending.id)
      const found = state.evidence.get(pending.id)
      if (found instanceof Error) throw found
      return found
    },
    senders: () => state.senders.map((address): VoteSender => ({
      address, send: async message => { state.sent.push({ address, message: message as Harness['sent'][number]['message'] }); return state.answer() },
    })),
    voting: options.voting ?? true,
    record: decision => { if (state.recordFails) throw new Error('Screening record full (day bound)'); state.records.push(decision) },
    active: () => state.active,
    canScreen: () => state.canScreen,
    rescreenMs: options.rescreenMs ?? 600_000,
    maxScreeningsPerCheck: options.maxScreeningsPerCheck,
    metrics, log: line => state.logs.push(line), clock: () => state.now,
  })
  return { state, voter, metrics }
}

test('reject votes: a flag on a pending entry is voted once, from the node\'s sending account, with the decision on record first', async () => {
  const { state, voter, metrics } = harness()
  state.queue = [
    entry(0),
    entry(1),
    // Already voted by this node (from any of its accounts: the vote is recorded under the operator).
    entry(2, { votes: [{ operator, reason: 'earlier', active: true }] }),
    entry(3, { votes: [{ operator: thor(9), reason: 'another node', active: true }] }),
    entry(4, { kind: 'shield', node: null, source: thor(9, 32) }),
  ]
  state.evidence.set(1, flag(thor(21)))
  state.evidence.set(2, flag(thor(22)))
  state.evidence.set(3, flag(thor(23), { basis: 'ozone_snapshot', reference: 'oz:v12:flagged:OFAC_SDN', snapshotVersion: 'v12' }))
  state.evidence.set(4, flag(thor(8), { role: 'funding_source', purposes: ['pending_shield_funding_source'] }))
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.screened, [0, 1, 3, 4], 'an entry this node voted on is not screened again')
  assert.deepEqual(state.sent.map(item => [item.address, item.message.reject_pending_deposit.id]), [[relayer, 1], [relayer, 3], [relayer, 4]])
  assert.equal(state.sent[0].message.reject_pending_deposit.reason, rejectReason(flag(thor(21))))
  assert.equal(state.sent[2].message.reject_pending_deposit.reason, rejectReason(flag(thor(8), { role: 'funding_source' })))
  // Each vote on record before it was sent, then its outcome with the transaction.
  assert.deepEqual(state.records.map(record => [record.vote!.pendingId, record.vote!.outcome]),
    [[1, 'decided'], [1, 'cast'], [3, 'decided'], [3, 'cast'], [4, 'decided'], [4, 'cast']])
  assert.deepEqual(state.records[3], {
    address: thor(23), chain: 'THOR', purposes: ['pending_deposit_reject_vote'], result: 'flagged', basis: 'ozone_snapshot',
    ozoneReference: 'oz:v12:flagged:OFAC_SDN', snapshotVersion: 'v12',
    vote: { pendingId: 3, kind: 'deposit', reason: rejectReason(state.evidence.get(3) as RejectEvidence), outcome: 'cast', transactionHash: 'AB'.repeat(32) },
  })
  assert.deepEqual(state.records[5].purposes, ['pending_shield_reject_vote'])
  assert.equal(state.logs.filter(line => line.includes('reject vote cast')).length, 3)
  // Once per entry: the next check sends nothing and screens nothing new.
  assert.equal(await voter.tick(), 'checked')
  assert.equal(state.sent.length, 3)
  assert.deepEqual(state.screened, [0, 1, 3, 4])
  // A waiting clean entry is screened again after the rescreen interval (a verdict may change while it waits).
  state.now += 600_000
  state.evidence.set(0, flag(thor(20)))
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.screened, [0, 1, 3, 4, 0])
  assert.deepEqual(state.sent.map(item => item.message.reject_pending_deposit.id), [1, 3, 4, 0])
  assert.deepEqual(voter.status(), { votesCast: 4, lastVote: { at: state.now, pendingId: 0, transactionHash: 'AB'.repeat(32) }, flagged: 4, tracked: 4 })
  // Entries that left the queue (admitted or refunded) are forgotten at the end of a pass.
  state.queue = [entry(4, { kind: 'shield', node: null, source: thor(9, 32) })]
  assert.equal(await voter.tick(), 'checked')
  assert.equal(voter.status().tracked, 1)
  const { counters, gauges } = metrics.flush()
  assert.deepEqual([counters['node.reject.cast_deposit'], counters['node.reject.cast_shield'], counters['node.reject.clean']], [3, 1, 1])
  assert.equal(gauges['node.reject.votes_cast_total'], 4)
  assert.equal(gauges['node.reject.tracked'], 1)
})

test('reject votes: the operator can be the sender instead (REDACTED_NODE_REJECT_VOTE_SENDER=operator), with the same rules', async () => {
  const { state, voter } = harness()
  state.senders = [operator]
  state.queue = [entry(5)]
  state.evidence.set(5, flag(thor(25)))
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.sent.map(item => [item.address, item.message.reject_pending_deposit.id]), [[operator, 5]])
})

test('reject votes: only a flag is a reason; no verdict, unscreenable, votes off, no sender and a full record send nothing', async () => {
  const { state, voter, metrics } = harness()
  state.queue = [entry(0), entry(1), entry(2)]
  state.evidence.set(0, new V2ScreeningUnavailableError())
  state.evidence.set(1, new V2ScreeningRefusedError('unscreenable'))
  state.evidence.set(2, flag(thor(22)))
  // No verdict now: the rest of the queue waits for the next check, which goes on after this entry.
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.screened, [0])
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.screened, [0, 1, 2], 'one entry without a verdict does not hold up the others')
  assert.deepEqual(state.sent.map(item => item.message.reject_pending_deposit.id), [2])
  // The next pass asks again for the entry that had no verdict (unscreenable waits for the rescreen interval).
  state.evidence.set(0, flag(thor(20)))
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.screened, [0, 1, 2, 0])
  assert.deepEqual(state.sent.map(item => item.message.reject_pending_deposit.id), [2, 0])
  const counters = metrics.flush().counters
  assert.deepEqual([counters['node.reject.unavailable'], counters['node.reject.unscreenable']], [1, 1])

  // No account may vote now (no linked relayer account open): recorded as flagged, nothing sent.
  const quiet = harness()
  quiet.state.queue = [entry(7)]
  quiet.state.evidence.set(7, flag(thor(27)))
  quiet.state.senders = []
  assert.equal(await quiet.voter.tick(), 'checked')
  assert.deepEqual([quiet.state.sent.length, quiet.state.records.length], [0, 0])
  assert.match(quiet.state.logs.join('\n'), /no account may vote now/)
  assert.equal(quiet.metrics.flush().counters['node.reject.no_sender'], 1)

  // Votes off: screened and counted, never sent; the operator is told to vote by hand.
  const off = harness({ voting: false })
  off.state.queue = [entry(8), entry(9)]
  off.state.evidence.set(8, flag(thor(28)))
  off.state.evidence.set(9, flag(thor(29)))
  assert.equal(await off.voter.tick(), 'checked')
  assert.equal(off.state.sent.length, 0)
  assert.equal(off.state.logs.length, 1, 'one alert line per hour, not one per entry')
  assert.equal(off.voter.status().flagged, 2)

  // A vote that cannot be recorded is not sent; it is the first thing tried at the next check.
  const full = harness()
  full.state.queue = [entry(10), entry(11)]
  full.state.evidence.set(10, flag(thor(30)))
  full.state.recordFails = true
  assert.equal(await full.voter.tick(), 'checked')
  assert.deepEqual([full.state.sent.length, full.state.screened], [0, [10]])
  full.state.recordFails = false
  assert.equal(await full.voter.tick(), 'checked')
  assert.deepEqual(full.state.screened, [10, 10, 11])
  assert.deepEqual(full.state.sent.map(item => item.message.reject_pending_deposit.id), [10])
  assert.equal(full.metrics.flush().counters['node.reject.record_full'], 1)
})

test('reject votes: the contract\'s final answers end a vote, other failures are retried, a refused sender stops the check', async () => {
  const { state, voter, metrics } = harness()
  state.queue = [entry(0), entry(1), entry(2), entry(3), entry(4)]
  for (const id of [0, 1, 2, 3, 4]) state.evidence.set(id, flag(thor(20 + id)))
  // The contract's own texts (admission.rs, relayers.rs), as a failed simulation reports them.
  const answers = [
    'failed to execute message; message index: 0: this node already voted on this pending deposit; a vote is final: execute wasm contract failed',
    'there is no pending deposit with this id: it was admitted, refunded, or never queued',
    'this pending deposit holds the maximum number of recorded votes',
    'Bad status on response: 503',
    'only an active registered relayer node may submit this action',
  ]
  state.answer = async () => { throw new Error(answers[state.sent.length - 1]) }
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.sent.map(item => item.message.reject_pending_deposit.id), [0, 1, 2, 3, 4])
  assert.deepEqual(state.records.filter(record => record.vote!.outcome !== 'decided').map(record => [record.vote!.pendingId, record.vote!.outcome]),
    [[0, 'refused'], [1, 'refused'], [2, 'refused'], [3, 'failed'], [4, 'refused']])
  assert.equal(voter.status().votesCast, 0)
  // The failed one is screened and sent again in the next pass over the queue (the check after the refused sender
  // finishes this pass); final answers are not; the refused sender's entry waits for the rescreen interval.
  state.answer = async () => ({ transactionHash: 'CD'.repeat(32) })
  assert.equal(await voter.tick(), 'checked')
  assert.equal(state.sent.length, 5)
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.sent.map(item => item.message.reject_pending_deposit.id), [0, 1, 2, 3, 4, 3])
  assert.equal(voter.status().votesCast, 1)
  state.now += 600_000
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.sent.map(item => item.message.reject_pending_deposit.id), [0, 1, 2, 3, 4, 3, 4], 'the refused sender\'s entry, later')
  const counters = metrics.flush().counters
  assert.deepEqual([counters['node.reject.already_voted'], counters['node.reject.gone'], counters['node.reject.votes_full'],
    counters['node.reject.vote_failed'], counters['node.reject.sender_refused']], [1, 1, 1, 1, 1])
  assert.match(state.logs.join('\n'), /refused a reject vote from this node's account/)
})

test('reject votes: bounded per check and paged over the queue; one check at a time; nothing while inactive or unable to screen', async () => {
  const { state, voter } = harness({ maxScreeningsPerCheck: 40 })
  state.queue = Array.from({ length: 70 }, (_item, id) => entry(id))
  assert.equal(await voter.tick(), 'checked')
  assert.equal(state.screened.length, 40)
  assert.equal(await voter.tick(), 'checked')
  assert.deepEqual(state.screened, Array.from({ length: 70 }, (_item, id) => id), 'the next check goes on where the last one stopped')
  assert.equal(voter.status().tracked, 70)
  assert.equal(await voter.tick(), 'checked')
  assert.equal(state.screened.length, 70, 'nothing is due again before the rescreen interval')
  // Guards before any page is read.
  state.active = false
  assert.equal(await voter.tick(), 'not_active')
  state.active = true
  state.canScreen = false
  assert.equal(await voter.tick(), 'screening_unavailable')
  state.canScreen = true
  state.supported = false
  assert.equal(await voter.tick(), 'unsupported')
  state.supported = true
  state.readFails = true
  assert.equal(await voter.tick(), 'failed')
  state.readFails = false
  // One check at a time.
  state.now += 600_000
  let release: () => void = () => undefined
  const slow = harness()
  slow.state.queue = [entry(1)]
  const gate = new Promise<void>(resolve => { release = resolve })
  slow.state.evidence.set(1, flag(thor(21)))
  slow.state.answer = async () => { await gate; return { transactionHash: 'EF'.repeat(32) } }
  const first = slow.voter.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await slow.voter.tick(), 'busy')
  release()
  assert.equal(await first, 'checked')
  assert.equal(slow.voter.status().votesCast, 1)
  for (const bad of [{ intervalMs: 10 }, { rescreenMs: 0 }, { maxScreeningsPerCheck: 0 }, { maxPagesPerCheck: 1_000 }]) {
    assert.throws(() => createRejectVoter({
      operator, pendingDeposits: async () => [], evidenceOf: async () => undefined, senders: () => [], voting: true, record: () => undefined,
      active: () => true, canScreen: () => true, ...bad,
    }), /Invalid reject vote settings/)
  }
})

test('D14: a pending deposit is run through the deposit source check again; a flagged source of its money is the evidence, nothing undecided is', async () => {
  const source = thor(7)
  const asked: Array<[string, string, bigint]> = []
  const checkWith = (outcome: 'pass' | 'flagged' | 'unavailable' | 'unscreenable') => async (depositor: string, amount: { denom: string; amount: bigint }) => {
    asked.push([depositor, amount.denom, amount.amount])
    if (outcome === 'flagged') throw new V2DepositSourceRefusedError()
    if (outcome === 'unavailable') throw new V2ScreeningUnavailableError()
    if (outcome === 'unscreenable') throw new V2ScreeningRefusedError('unscreenable', 'history_unexplained')
  }
  const flagged = await createPendingEvidence({ screener: fakeScreener({}), depositSources: checkWith('flagged') })(entry(1, { source }))
  assert.deepEqual(flagged, { address: source, chain: 'THOR', purposes: ['pending_deposit_sources'], basis: 'funding_history', reference: 'deposit sources: flagged_source', role: 'deposit_sources' })
  assert.deepEqual(asked, [[source, 'rune', 100_000_000n]])
  assert.match(rejectReason(flagged!), /^Ozone flag: depositor \(flagged funding of the deposit\) THOR:thor1/)
  assert.equal(await createPendingEvidence({ screener: fakeScreener({}), depositSources: checkWith('pass') })(entry(1, { source })), undefined)
  await assert.rejects(createPendingEvidence({ screener: fakeScreener({}), depositSources: checkWith('unavailable') })(entry(1, { source })), V2ScreeningUnavailableError)
  await assert.rejects(createPendingEvidence({ screener: fakeScreener({}), depositSources: checkWith('unscreenable') })(entry(1, { source })),
    (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
  // The depositor's own flag comes first (the check is not even run), and a return (today's shield) is not a deposit.
  asked.length = 0
  const own = await createPendingEvidence({ screener: fakeScreener({ [`THOR:${source}`]: 'flagged' }), depositSources: checkWith('pass') })(entry(1, { source }))
  assert.equal(own!.role, 'source')
  assert.equal(asked.length, 0)
})
