import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'

import { normalizeAddress } from './addresses'
import { V2NodeLightError, V2ScreeningRefusedError, V2ScreeningUnavailableError, shieldHoldBody } from './errors'
import { END_BLOCK, FlowEvent, FundingReport, FundingSourceReader, SecuredExit } from './fundingSources'
import { createScreeningLog, ScreeningDecision } from './log'
import { createRelayScreening, createShieldAccounting } from './relayScreening'
import { createScreener, FlagEvidence, Screener, ScreeningTarget } from './screener'
import { checkReturn, listingFrom, senderLedgers } from './returnToSender'
import { createOzoneProvider } from './provider'
import { staticSnapshotSource } from './snapshot'
import { OzoneUnavailableError } from './ozone'
import { relayScreeningNeeds } from './targets'

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const subwallet = thor(9, 32)
/** The listed sender, another listed address, and a clean sender (Ethereum addresses, as THORNode records them). */
const LISTED = `0x${'7b'.repeat(20)}`
const OTHER_LISTED = `0x${'5c'.repeat(20)}`
const CLEAN = `0x${'3d'.repeat(20)}`
const ETH = 'eth-eth'
const key = (target: { address: string; chain: string }) => `${target.chain.toUpperCase()}:${normalizeAddress(target.address)}`

/** A reading of `subwallet` in which each sender paid one credit as THORNode's record of a `secured_asset_deposit` names it (a payout). */
const report = (credits: Array<{ address: string; amount: bigint; denom?: string; chain?: string }>, spent = 0n): FundingReport => {
  const events: FlowEvent[] = credits.map((credit, index) => ({
    kind: 'payout', at: { height: 50 + index, index: END_BLOCK, event: 0 }, id: `P${index}`, to: subwallet,
    coins: [{ denom: credit.denom ?? ETH, amount: credit.amount }],
    senders: [{ kind: 'external', address: credit.address, chains: [credit.chain ?? 'ETH'] }],
  }))
  // What the sub-wallet paid out since (a public payment: a debit).
  if (spent) {
    events.push({ kind: 'transfer', at: { height: 90, index: 0, event: 0 }, tx: 'D1', scope: '0', from: subwallet, to: thor(8), coins: [{ denom: ETH, amount: spent }],
      debit: { kind: 'public' } })
  }
  const total = credits.filter(credit => (credit.denom ?? ETH) === ETH).reduce((sum, credit) => sum + credit.amount, 0n) - spent
  const balances = new Map(total ? [[ETH, total]] : [])
  return { subwallet, height: 100, balances: new Map(balances), flow: {
    subwallet, height: 100, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, balances]]), slack: new Map(),
  } }
}

/** A screener whose lists name `listed` (key `CHAIN:address`) with the given reference as evidence; every call is kept. */
const screenerOf = (listed: Record<string, string | undefined>) => {
  const calls = { flags: [] as ScreeningTarget[][], screen: [] as ScreeningTarget[][] }
  const evidence = (target: ScreeningTarget): FlagEvidence => ({
    address: normalizeAddress(target.address), chain: target.chain.toUpperCase(), purposes: [target.purpose], basis: 'ozone_snapshot',
    ...(listed[key(target)] === undefined ? {} : { reference: listed[key(target)] }),
  })
  const screener: Screener = {
    async screen(targets) {
      calls.screen.push(targets)
      if (targets.some(target => key(target) in listed)) throw new V2ScreeningRefusedError('flagged')
      return { degraded: false }
    },
    async verdicts(targets) {
      return new Map(targets.map(target => [key(target), key(target) in listed ? 'flagged' as const : 'clean' as const]))
    },
    async sameKeyFlags(twins) { return new Set(twins.filter(twin => key(twin) in listed).map(key)) },
    async flags(targets) {
      calls.flags.push(targets)
      return { flags: targets.filter(target => key(target) in listed).map(evidence), unscreenable: false, unavailable: false }
    },
    mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
    describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
  }
  return { screener, calls }
}

const setup = (params: {
  listed?: Record<string, string | undefined>
  credits?: Array<{ address: string; amount: bigint; denom?: string; chain?: string }>
  spent?: bigint
  exits?: SecuredExit[] | Error
  sanctioned?: boolean
  known?: boolean
  /** Whether the address is a sub-wallet of the proxy (the reader answers it only when this is given). */
  member?: boolean
}) => {
  const { screener, calls } = screenerOf(params.listed ?? {})
  const decisions: ScreeningDecision[] = []
  const reads = { reports: 0, exits: 0 }
  const fundingSources: FundingSourceReader = {
    sources: async () => { reads.reports++; return report(params.credits ?? [], params.spent) },
    knownRoot: async () => params.known ?? true,
    ...(params.member === undefined ? {} : { isSubwallet: async () => params.member! }),
    securedExits: async () => {
      reads.exits++
      if (params.exits instanceof Error) throw params.exits
      return params.exits ?? []
    },
  }
  const accounting = createShieldAccounting({
    screener, fundingSources, returnToSanctionedSender: params.sanctioned, record: decision => { decisions.push(decision) },
  })
  return { screener, calls, decisions, reads, accounting, hook: createRelayScreening({ screener, accounting, reviewedAffiliates: ['rj'] }) }
}

const asset = { chain: 'ETH', symbol: 'ETH', ticker: 'ETH', secured: true }
const exitOf = (destination: string, amount: number | bigint, extra: Record<string, unknown> = {}) => ({
  thorchain_deposit: { denom: ETH, asset, amount: String(amount), memo: `SECURE-:${destination}`, ...extra },
})
const callOf = (calls: unknown[], extra: Record<string, unknown> = {}) => ({ call_subwallet: { subwallet, calls, relayer_fee: null, ...extra } })
const refusedFlagged = (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'flagged'
const exit = (address: string, amount: bigint, extra: Partial<SecuredExit> = {}): SecuredExit => ({ height: 70, denom: ETH, amount, address, chain: 'ETH', ...extra })
/** The snapshot's reference of an address listed under these reason codes (ozone-client/verdict.ts `referenceFor`). */
const codes = (...list: string[]) => `oz:v1790000000:flagged:${list.join(',')}`

test('a return to the recorded sender of a held coin is relayed although a list names it, up to what it paid in less what was sent back', async () => {
  const { hook, decisions, reads } = setup({ listed: { [`ETH:${LISTED}`]: codes('TETHER_FROZEN') }, credits: [{ address: LISTED, amount: 100n }] })
  await hook([callOf([exitOf(LISTED, 100)])])
  // The same address in the case THORNode records and the case the client wrote: one address.
  await hook([callOf([exitOf(LISTED.toUpperCase().replace('0X', '0x'), 40)], { root: 'ab'.repeat(32) })])
  assert.equal(reads.exits, 2)
  // Recorded as a return to sender, for the destination, with the evidence of the list and where the reading reached; no sub-wallet, coin or amount.
  assert.deepEqual(decisions, [0, 1].map(() => ({
    address: LISTED, chain: 'ETH', purposes: ['return_to_sender'], result: 'flagged', basis: 'funding_history',
    ozoneReference: codes('TETHER_FROZEN'), returnToSender: { outcome: 'allowed', height: 100 },
  })))
  // Some of it was sent back already (an exit of the sub-wallet to that address, THORNode's record): the rest passes, more does not.
  const partly = setup({ listed: { [`ETH:${LISTED}`]: codes('HACK_LABEL') }, credits: [{ address: LISTED, amount: 100n }], exits: [exit(LISTED, 30n), exit(LISTED, 10n, { height: 80 })] })
  await partly.hook([callOf([exitOf(LISTED, 60)])])
  await assert.rejects(partly.hook([callOf([exitOf(LISTED, 61)])]), refusedFlagged)
  // Nothing is left once all of it went back; an exit to another address, or of another coin, subtracts nothing.
  const gone = setup({ listed: { [`ETH:${LISTED}`]: codes('HACK_LABEL') }, credits: [{ address: LISTED, amount: 100n }], exits: [exit(LISTED, 100n)] })
  await assert.rejects(gone.hook([callOf([exitOf(LISTED, 1)])]), refusedFlagged)
  assert.deepEqual(gone.decisions.map(item => item.returnToSender), [{ outcome: 'refused', kind: 'nothing_to_return', height: 100 }])
  const elsewhere = setup({ listed: { [`ETH:${LISTED}`]: codes('HACK_LABEL') }, credits: [{ address: LISTED, amount: 100n }],
    exits: [exit(CLEAN, 100n), exit(LISTED, 100n, { denom: 'eth-usdc-0xa0b8' })] })
  await elsewhere.hook([callOf([exitOf(LISTED, 100)])])
  // A destination no list names is the ordinary path: no reading of exits, nothing recorded.
  const clean = setup({ credits: [{ address: CLEAN, amount: 5n }] })
  await clean.hook([callOf([exitOf(CLEAN, 5)])])
  assert.deepEqual([clean.reads.reports, clean.reads.exits, clean.decisions.length], [0, 0, 0])
})

test('a return to anything but the recorded sender is refused: another listed address, another coin, another chain, an unpaid amount', async () => {
  const listed = { [`ETH:${LISTED}`]: codes('HACK_LABEL'), [`ETH:${OTHER_LISTED}`]: codes('HACK_LABEL') }
  const wrong = setup({ listed, credits: [{ address: LISTED, amount: 100n }] })
  // A listed address that paid this sub-wallet nothing.
  await assert.rejects(wrong.hook([callOf([exitOf(OTHER_LISTED, 1)])]), refusedFlagged)
  // The listed sender paid another coin (a token), not this one.
  const otherCoin = setup({ listed, credits: [{ address: LISTED, amount: 100n, denom: 'eth-usdc-0xa0b8' }] })
  await assert.rejects(otherCoin.hook([callOf([exitOf(LISTED, 1)])]), refusedFlagged)
  assert.deepEqual(otherCoin.decisions.map(item => item.returnToSender?.kind), ['not_a_sender'])
  // Not a sender recorded on the coin's own chain (a swap's payer on another chain, a contract, an account of this chain).
  const elsewhere = setup({ listed, credits: [{ address: LISTED, amount: 100n, chain: 'BASE' }, { address: thor(4), amount: 100n, chain: 'THOR' }] })
  await assert.rejects(elsewhere.hook([callOf([exitOf(LISTED, 1)])]), refusedFlagged)
  // Value that came from a clean sender cannot go to a listed address: only what the listed one paid in.
  const mixed = setup({ listed, credits: [{ address: LISTED, amount: 100n }, { address: CLEAN, amount: 100n }] })
  await mixed.hook([callOf([exitOf(LISTED, 100)])])
  await assert.rejects(mixed.hook([callOf([exitOf(LISTED, 101)])]), refusedFlagged)
  assert.deepEqual(mixed.decisions.map(item => item.returnToSender?.kind ?? item.returnToSender?.outcome), ['allowed', 'amount_above_paid'])
  await assert.rejects(mixed.hook([callOf([exitOf(LISTED, 150)])]), refusedFlagged)
  // An address that is no sub-wallet is refused as one before the lists are asked about the destination: no oracle for them.
  const none = setup({ listed, credits: [{ address: LISTED, amount: 100n }], member: false })
  await assert.rejects(none.hook([callOf([exitOf(LISTED, 1)])]),
    (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable' && error.detail === 'not_subwallet')
  assert.deepEqual([none.calls.flags.length, none.reads.reports, none.decisions.length], [0, 0, 0])
  await setup({ listed, credits: [{ address: LISTED, amount: 100n }], member: true }).hook([callOf([exitOf(LISTED, 1)])])
  // The reading does not hold the control note's root yet (the previous action may be a return): ask again, never guess.
  const behind = setup({ listed, credits: [{ address: LISTED, amount: 100n }], known: false })
  await assert.rejects(behind.hook([callOf([exitOf(LISTED, 1)], { root: 'ab'.repeat(32) })]),
    (error: unknown) => error instanceof V2ScreeningUnavailableError && error.retryAfterSeconds === 10)
  // Exits that cannot be read are no exits that did not happen.
  const blind = setup({ listed, credits: [{ address: LISTED, amount: 100n }], exits: new Error('index down') })
  await assert.rejects(blind.hook([callOf([exitOf(LISTED, 1)])]), (error: unknown) => error instanceof V2ScreeningUnavailableError)
  assert.equal(blind.decisions.length, 0)
})

test('a sanctions listing refuses the return unless the operator switched that on; any other list does not', async () => {
  const sanctions = ['OFAC_SDN', 'UK_SANCTIONS', 'EU_SANCTIONS', 'CHAINALYSIS_ORACLE', 'LINKED_OFAC_SDN']
  for (const reference of [...sanctions.map(code => codes('TETHER_FROZEN', code)), 'matches:ofac,tether', 'matches:eu', 'ofac_sdn', undefined, 'matches:', codes('SAME_KEY')]) {
    const refused = setup({ listed: { [`ETH:${LISTED}`]: reference }, credits: [{ address: LISTED, amount: 100n }] })
    await assert.rejects(refused.hook([callOf([exitOf(LISTED, 100)])]), refusedFlagged, String(reference))
    // Refused before the history is read; the refusal is recorded with its kind.
    assert.equal(refused.reads.reports, 0)
    assert.deepEqual(refused.decisions.map(item => item.returnToSender), [{ outcome: 'refused', kind: 'sanctioned' }], String(reference))
    const allowed = setup({ listed: { [`ETH:${LISTED}`]: reference, [`ETH:${OTHER_LISTED}`]: reference }, credits: [{ address: LISTED, amount: 100n }], sanctioned: true })
    await allowed.hook([callOf([exitOf(LISTED, 100)])])
    assert.deepEqual(allowed.decisions.map(item => item.returnToSender?.outcome), ['allowed'], String(reference))
    // With the switch on, the rules about the sender and the amount stand.
    await assert.rejects(allowed.hook([callOf([exitOf(LISTED, 101)])]), refusedFlagged)
    await assert.rejects(allowed.hook([callOf([exitOf(OTHER_LISTED, 1)])]), (error: unknown) => error instanceof V2ScreeningRefusedError)
  }
  for (const reference of [codes('TETHER_FROZEN'), codes('HACK_LABEL', 'EXPLOITER_LABEL', 'TRACE_SWAP'), 'matches:tether,circle', codes('SAME_KEY', 'FBI_DPRK')]) {
    const passes = setup({ listed: { [`ETH:${LISTED}`]: reference }, credits: [{ address: LISTED, amount: 100n }] })
    await passes.hook([callOf([exitOf(LISTED, 100)])])
  }
  // A reference cut at its bound may have lost a sanctions code: it counts as one.
  assert.equal(listingFrom([{ address: LISTED, chain: 'ETH', purposes: [], basis: 'ozone_snapshot', reference: codes('A'.repeat(110)) }]), 'sanctions')
  // The key's other encodings: a twin that is only derived from the address adds nothing; a twin a sanctions source lists makes it one.
  const twin = toBech32('thor', new Uint8Array(20).fill(0x7b))
  const derived = setup({ listed: { [`ETH:${LISTED}`]: codes('HACK_LABEL'), [`THOR:${twin}`]: codes('SAME_KEY') }, credits: [{ address: LISTED, amount: 100n }] })
  await derived.hook([callOf([exitOf(LISTED, 100)])])
  const listedTwin = setup({ listed: { [`ETH:${LISTED}`]: codes('HACK_LABEL'), [`THOR:${twin}`]: codes('OFAC_SDN') }, credits: [{ address: LISTED, amount: 100n }] })
  await assert.rejects(listedTwin.hook([callOf([exitOf(LISTED, 100)])]), refusedFlagged)
})

test('only the one exit of a secured coin to one address can be a return: any other recipient in the relay keeps the ordinary refusal', async () => {
  const listed = { [`ETH:${LISTED}`]: codes('HACK_LABEL') }
  const credits = [{ address: LISTED, amount: 100n }]
  const bankSend = { bank_send: { to_address: thor(12), amount: [{ denom: 'rune', amount: '1' }] } }
  const withdraw = { withdraw: { recipient: thor(13) } }
  const cases: Array<[string, Record<string, unknown>[]]> = [
    ['an exit to the sender and a payment to another account in one message', [callOf([exitOf(LISTED, 50), bankSend])]],
    ['two exits in one message (the second to another address)', [callOf([exitOf(LISTED, 50), exitOf(CLEAN, 1)])]],
    ['two exits to the same address in one message', [callOf([exitOf(LISTED, 50), exitOf(LISTED, 50)])]],
    ['the exit and another message in the relay', [callOf([exitOf(LISTED, 50)]), withdraw]],
    ['an exit of a coin that is no secured asset', [callOf([exitOf(LISTED, 50, { asset: { ...asset, secured: false } })])]],
    ['an exit whose denomination is another chain\'s', [callOf([exitOf(LISTED, 50, { denom: 'base-eth' })])]],
    ['a swap that pays the sender', [callOf([{ thorchain_deposit: { denom: ETH, asset, amount: '50', memo: `=:e:${LISTED}` } }])]],
  ]
  for (const [label, messages] of cases) {
    const { hook, reads, decisions } = setup({ listed, credits })
    await assert.rejects(hook(messages), refusedFlagged, label)
    assert.deepEqual([reads.reports, reads.exits, decisions.length], [0, 0, 0], label)
  }
  // What the hook relies on: the shape is one message, one call.
  const needs = (messages: Record<string, unknown>[]) => relayScreeningNeeds(messages, { reviewedAffiliates: new Set(['rj']) }).securedReturn
  assert.deepEqual(needs([callOf([exitOf(LISTED, 50)], { root: 'ab'.repeat(32) })]),
    { subwallet, denom: ETH, amount: 50n, destination: { address: LISTED, chain: 'ETH' }, root: 'ab'.repeat(32) })
  assert.equal(needs([callOf([exitOf(LISTED, 50), bankSend])]), undefined)
  assert.equal(needs([callOf([exitOf(LISTED, 50)]), withdraw]), undefined)
  assert.equal(needs([callOf([exitOf(LISTED, 50)], { root: 'not a root' })]), undefined)
  // The ordinary refusal of a listed destination stays for everything else, a shield's sub-wallet included.
  const plain = setup({ listed: { ...listed, [`THOR:${thor(5)}`]: codes('HACK_LABEL') }, credits })
  await assert.rejects(plain.hook([callOf([{ bank_send: { to_address: thor(5), amount: [{ denom: 'rune', amount: '1' }] } }])]), refusedFlagged)
  assert.equal(plain.reads.reports, 0)
})

test('a light node cannot tell a return from another exit to a listed address: it sends the client to a full node, and keeps every other refusal', async () => {
  const listed = { [`ETH:${LISTED}`]: codes('TETHER_FROZEN'), [`THOR:${thor(5)}`]: codes('HACK_LABEL') }
  const { screener } = screenerOf(listed)
  const light = createRelayScreening({ screener, reviewedAffiliates: ['rj'], light: true })
  // The shape of a return (one exit of a secured coin to one address): 503 and nothing submitted, never a final-looking 403.
  await assert.rejects(light([callOf([exitOf(LISTED, 100)])]), (error: unknown) => error instanceof V2NodeLightError)
  // The same relay with a full node's accounting is relayed (the sender was paid in); the light node never decides it.
  const full = setup({ listed, credits: [{ address: LISTED, amount: 100n }] })
  await full.hook([callOf([exitOf(LISTED, 100)])])
  // Any other listed destination is refused as it always was, light or not.
  await assert.rejects(light([callOf([{ bank_send: { to_address: thor(5), amount: [{ denom: 'rune', amount: '1' }] } }])]), refusedFlagged)
  await assert.rejects(light([callOf([exitOf(LISTED, 50), exitOf(CLEAN, 1)])]), refusedFlagged)
  // A clean destination passes.
  await light([callOf([exitOf(CLEAN, 5)])])
})

test('GET /shieldable tells, per recorded sender of a held-back secured coin, what a return would be', async () => {
  const listed = { [`ETH:${LISTED}`]: codes('OFAC_SDN'), [`ETH:${OTHER_LISTED}`]: codes('TETHER_FROZEN') }
  const credits = [{ address: LISTED, amount: 100n }, { address: OTHER_LISTED, amount: 50n }, { address: CLEAN, amount: 7n }]
  // The sub-wallet's coin is held back whole by a verdict of its funding sources (the sender is listed for each of them here).
  const read = async (params: Parameters<typeof setup>[0]) => {
    const { accounting, screener } = setup({ listed: { ...listed, ...params.listed }, credits, ...params })
    const result = await accounting.account(subwallet, undefined, { returnToSender: true })
    return { result, body: [...result.coins.values()].map(coin => shieldHoldBody({ ...coin, height: result.height, returnToSender: result.returns?.get(coin.denom) })), screener }
  }
  const { body } = await read({ exits: [exit(OTHER_LISTED, 20n)] })
  // Largest what is left first: the sanctions-listed sender (not allowed), the other listed one, the clean one; the amount is what is left.
  assert.deepEqual(body[0].return_to_sender, [
    { address: LISTED, denom: ETH, amount: '100', allowed: false, reason: 'sanctioned' },
    { address: OTHER_LISTED, denom: ETH, amount: '30', allowed: true, reason: null },
    { address: CLEAN, denom: ETH, amount: '7', allowed: true, reason: null },
  ])
  // The switch makes the first one a pass; everything sent back leaves nothing; the balance caps it.
  const on = await read({ sanctioned: true, exits: [exit(CLEAN, 7n)], spent: 67n })
  assert.deepEqual(on.body[0].return_to_sender?.map(item => [item.address, item.amount, item.allowed, item.reason]), [
    [LISTED, '90', true, null], [OTHER_LISTED, '50', true, null], [CLEAN, '0', false, 'nothing_to_return'],
  ])
  // Exits that cannot be read now: every entry says so; the answer itself is not a failure.
  const blind = await read({ exits: new Error('index down') })
  assert.deepEqual(blind.body[0].return_to_sender?.map(item => [item.amount, item.allowed, item.reason]), [['0', false, 'unavailable'], ['0', false, 'unavailable'], ['0', false, 'unavailable']])
  // A coin without a held-back part, or a sub-wallet without recorded senders, has no `return_to_sender`.
  const none = setup({ credits: [{ address: CLEAN, amount: 7n, chain: 'BASE' }] })
  const answer = await none.accounting.account(subwallet, undefined, { returnToSender: true })
  assert.equal(answer.returns, undefined)
  assert.equal('return_to_sender' in shieldHoldBody({ denom: ETH, balance: 1n, shieldable: 0n, heldBack: 1n, reasons: new Map(), height: 1 }), false)
  // A flagged sub-wallet holds everything back, and the owner can still be told what goes back to the sender.
  const flagged = await setup({ listed: { [`THOR:${subwallet}`]: undefined }, credits: [{ address: LISTED, amount: 100n }], sanctioned: true })
    .accounting.account(subwallet, undefined, { returnToSender: true })
  assert.equal(flagged.coins.get(ETH)?.heldBack, 100n)
  assert.deepEqual(flagged.returns?.get(ETH)?.map(item => [item.address, item.amount, item.allowed]), [[LISTED, 100n, true]])
  // Dust from many addresses cannot grow the answer: the eight with the most left.
  const crowd = Array.from({ length: 12 }, (_value, index) => ({ address: `0x${(index + 1).toString(16).padStart(2, '0').repeat(20)}`, amount: BigInt(10 + index) }))
  const many = await setup({ credits: crowd }).accounting.account(subwallet, undefined, { returnToSender: true })
  assert.equal(many.returns, undefined, 'nothing is held back, so there is nothing to return')
  const heldMany = await setup({ listed: Object.fromEntries(crowd.map(item => [`ETH:${item.address}`, codes('HACK_LABEL')])), credits: crowd })
    .accounting.account(subwallet, undefined, { returnToSender: true })
  assert.deepEqual(heldMany.returns?.get(ETH)?.map(item => item.amount), [21n, 20n, 19n, 18n, 17n, 16n, 15n, 14n])
})

test('the ledger of recorded senders: only a deposit\'s Layer-1 sender on the coin\'s own chain, less what went back to it', () => {
  const flow = report([{ address: LISTED, amount: 60n }, { address: LISTED, amount: 40n }, { address: CLEAN, amount: 5n, chain: 'BASE' }]).flow
  const ledgers = senderLedgers(flow, subwallet, [exit(LISTED, 25n), exit(LISTED, 5n, { chain: 'BASE' })])
  assert.deepEqual(ledgers.get(ETH), [{ address: LISTED, paid: 100n, returned: 25n, remaining: 75n }])
  assert.equal(checkReturn(ledgers, { denom: ETH, amount: 75n, destination: { address: LISTED.toUpperCase().replace('0X', '0x'), chain: 'ETH' } }), 'ok')
  assert.equal(checkReturn(ledgers, { denom: ETH, amount: 76n, destination: { address: LISTED, chain: 'ETH' } }), 'amount_above_paid')
  assert.equal(checkReturn(ledgers, { denom: ETH, amount: 1n, destination: { address: CLEAN, chain: 'ETH' } }), 'not_a_sender')
  assert.equal(checkReturn(ledgers, { denom: 'btc-btc', amount: 1n, destination: { address: LISTED, chain: 'ETH' } }), 'not_a_sender')
  assert.equal(checkReturn(ledgers, { denom: ETH, amount: 0n, destination: { address: LISTED, chain: 'ETH' } }), 'amount_above_paid')
})

test('the screening record keeps a return\'s decision, and reads it back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'return-record-'))
  try {
    const log = createScreeningLog({ dir })
    const decision: ScreeningDecision = {
      address: LISTED, chain: 'ETH', purposes: ['return_to_sender'], result: 'flagged', basis: 'funding_history',
      ozoneReference: codes('TETHER_FROZEN'), returnToSender: { outcome: 'refused', kind: 'amount_above_paid', height: 100 },
    }
    log.append([decision, { ...decision, returnToSender: { outcome: 'allowed' } }])
    assert.deepEqual(log.readSince(0).map(({ at: _at, ...rest }) => rest), [decision, { ...decision, returnToSender: { outcome: 'allowed' } }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a return to a recorded sender is an exit: a stale snapshot does not block it, it keeps every rule of the return, and the strict setting restores the 503', async () => {
  const day = 86_400_000
  const now = Date.parse('2026-10-01T12:00:00Z')
  const dir = mkdtempSync(join(tmpdir(), 'return-exit-'))
  try {
    // The lists are three days old (past the 24 h limit), name the sender, and Ozone's live API does not answer.
    const node = (exitsRequireFresh: boolean) => {
      const provider = createOzoneProvider({
        snapshot: staticSnapshotSource({ info: { version: 'v3', createdAt: now - 3 * day }, chains: ['THOR', 'ETH'], flagged: [{ address: LISTED, chain: 'ETH' }],
          normalize: normalizeAddress }),
        online: { screen: async () => { throw new OzoneUnavailableError('network') } }, freshSnapshotMs: day, clock: () => now,
      })
      const screener = createScreener({
        provider, log: createScreeningLog({ dir, clock: () => now }), chains: ['THOR', 'ETH'], strict: () => false, clock: () => now,
        exitsRequireFresh, warn: () => undefined,
      })
      const fundingSources: FundingSourceReader = { sources: async () => report([{ address: LISTED, amount: 100n }]), knownRoot: async () => true, securedExits: async () => [] }
      // The snapshot's reference names no list, which counts as a sanctions listing: the operator switch is on, as it is meant to be tested here.
      const accounting = createShieldAccounting({ screener, fundingSources, returnToSanctionedSender: true })
      return createRelayScreening({ screener, accounting, reviewedAffiliates: ['rj'] })
    }
    const hook = node(false)
    await hook([callOf([exitOf(LISTED, 100)])])
    // Everything else of the return stands: more than the sender paid in, and any other listed or clean destination that is no recorded sender.
    await assert.rejects(hook([callOf([exitOf(LISTED, 101)])]), refusedFlagged)
    // A destination no list names goes on as any exit does.
    await hook([callOf([exitOf(CLEAN, 5)])])
    // The old rule, on request: the lookup of the sender's other encodings needs a fresh basis, so the return is 503, like every relay.
    await assert.rejects(node(true)([callOf([exitOf(LISTED, 100)])]), V2ScreeningUnavailableError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
