import assert = require('node:assert/strict')
import test = require('node:test')
import http = require('node:http')
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express = require('express')
import { fromBase64, toBase64, toBech32, toHex } from '@cosmjs/encoding'

import { createV2NodeRouter, MAX_OWN_FUNDS_COINS } from './nodeApi'
import { mountNodeRoutes } from './routes'
import { createRelayMetrics, V2RelayMetrics } from './metrics'
import { attestationPublicKey, ownFundsDigest, parseAttestationPrivateKey, verifyAttestationSignature } from './node/attestation'
import { parseAdmissionConfig } from './node/contract'
import { createRootCheck, RootCheck, RootVerdict } from './node/knownRoot'
import { createNodeMonitor, NodeSnapshot } from './node/state'
import { V2ScreeningRefusedError, V2ScreeningUnavailableError } from './screening/errors'
import {
  END_BLOCK, FlowEvent, FundingReport, FundingSourceReader, FundingSourcesInProgressError, FundingSourcesTooManyError,
  FundingSourcesUnavailableError, moduleAccount, PriceReference,
} from './screening/fundingSources'
import { createScreeningLog, ScreeningDecision } from './screening/log'
import { createShieldAccounting } from './screening/relayScreening'
import { Screener } from './screening/screener'

// POST /own-funds-attestation (D12, v3 since D12c): the node attests a return only when every credit of the sub-wallet is its own,
// and only while the root the shield's proof uses is a known root (node duty 11).

const serve = async (router: express.Router) => {
  const app = express()
  app.set('trust proxy', 1)
  app.use(express.json({ limit: '128kb' }))
  mountNodeRoutes(app, router)
  const server = http.createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const base = `http://127.0.0.1:${port}`
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  return { base, post, close: async () => { server.closeAllConnections(); server.close(); await once(server, 'close') } }
}

const thor = (seed: number, length = 20) => toBech32('thor', new Uint8Array(length).fill(seed))
const operator = thor(1)
const signerAddresses = [operator, thor(2)]
const proxy = thor(3, 32)
const subwallet = thor(9, 32)
const carol = thor(4)
const fin = thor(5, 32)
const asgard = moduleAccount('asgard')
const READING_HEIGHT = 27_999_998

const snapshotWith = (overrides: Partial<NodeSnapshot> = {}, key = ''): NodeSnapshot => ({
  at: Date.now(), height: 28_000_000, operator, registered: true, active: true, standby: false, status: 'active',
  endpoint: 'https://node.example/private-api', attestationPubkey: key, attestationKeyMatches: true, lastActiveHeight: 27_999_000,
  bond: { denom: 'rune', amount: '10000000000' },
  registry: { minimumBond: { denom: 'rune', amount: '10000000000' }, lastActivityHeight: 27_999_000,
    emergencyExitHeight: 28_099_800, emergencyExitOpen: false, maxAttestationValidityBlocks: 600 },
  signers: signerAddresses.map(address => ({ address, linked: true, active: true })),
  ...overrides,
})

/** Screening that passes (or refuses) the sub-wallet and finds every funding source clean. */
const fakeScreener = (verdict: () => 'pass' | 'flagged' | 'unavailable', seen: string[] = []): Screener => ({
  async screen(targets) {
    seen.push(...targets.map(target => `${target.purpose}:${target.address}`))
    const value = verdict()
    if (value === 'flagged') throw new V2ScreeningRefusedError('flagged')
    if (value === 'unavailable') throw new V2ScreeningUnavailableError()
    return { degraded: false }
  },
  async verdicts(targets) {
    seen.push(...targets.map(target => `${target.purpose}:${target.address}`))
    return new Map(targets.map(target => [`${target.chain}:${target.address}`, 'clean' as const]))
  },
  mode: () => 'ozone', strict: () => false, canServe: () => verdict() !== 'unavailable', restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
})

// --- flows (fundingSources.ts), as the reader builds them from the chain ---------------------------------------
let seq = 0
const at = (height: number, index = 0) => ({ height, index, event: seq++ })
/** The Reserve's funding of the sub-wallet (the proxy's transfer_to_subwallet). */
const reserveFunding = (height: number, amount: bigint, denom = 'rune'): FlowEvent => ({ kind: 'transfer', at: at(height), tx: `F${height}`, scope: '0',
  from: proxy, to: subwallet, coins: [{ denom, amount }], credit: { kind: 'reserve', funding: true } })
/** The sub-wallet's own swap: its RUNE into THORChain, the output paid back at end block, the inbound its own (the payout names it). */
const ownSwap = (height: number, spent: bigint, received: bigint): FlowEvent[] => [
  { kind: 'transfer', at: at(height), tx: `S${height}`, scope: '0', from: subwallet, to: asgard, coins: [{ denom: 'rune', amount: spent }],
    debit: { kind: 'thorchain' } },
  { kind: 'payout', at: { height: height + 1, index: END_BLOCK, event: seq++ }, id: `S${height}#0#0`, to: subwallet,
    coins: [{ denom: 'btc-btc', amount: received }], senders: [{ kind: 'own', inTx: `S${height}` }] },
]
/** A product (FIN) paying in the sub-wallet's own message, in which it paid FIN. */
const ownTrade = (height: number, spent: bigint, received: bigint): FlowEvent[] => [
  { kind: 'transfer', at: at(height), tx: `T${height}`, scope: '0', from: subwallet, to: fin, coins: [{ denom: 'rune', amount: spent }],
    debit: { kind: 'contract', product: fin } },
  { kind: 'transfer', at: at(height), tx: `T${height}`, scope: '0', from: fin, to: subwallet, coins: [{ denom: 'btc-btc', amount: received }],
    credit: { kind: 'external', sources: [{ address: fin, chain: 'THOR' }], via: [], product: fin, paidIn: true } },
]
/** A third party's payment (clean: screening finds nothing on Carol). */
const payment = (height: number, amount: bigint, denom = 'rune'): FlowEvent => ({ kind: 'transfer', at: at(height), tx: `P${height}`, scope: '0',
  from: carol, to: subwallet, coins: [{ denom, amount }], credit: { kind: 'external', sources: [{ address: carol, chain: 'THOR' }], via: [] } })
const reportOf = (events: FlowEvent[], balances: Record<string, bigint>, pending?: Record<string, bigint>): FundingReport => {
  const held = new Map(Object.entries(balances))
  return { subwallet, height: READING_HEIGHT, balances: new Map(held), flow: {
    subwallet, height: READING_HEIGHT, traced: [subwallet], unfollowed: [], events, balances: new Map([[subwallet, held]]), slack: new Map(),
    ...(pending ? { pending: new Map([[subwallet, new Map(Object.entries(pending))]]) } : {}),
  } }
}

const COMMITMENT = '0'.repeat(62) + 'ab'
/** The shield's own `nullifier` (the control note it spends) and `root` (the Merkle root its proof uses). */
const NULLIFIER = '0'.repeat(62) + 'c1'
const ROOT = '0'.repeat(62) + 'd2'
const requestFor = (coins: Array<[string, string]>, overrides: Record<string, unknown> = {}) =>
  ({ subwallet, coins: coins.map(([denom, amount]) => ({ denom, amount })), reserve_commitment: COMMITMENT,
    control_nullifier: NULLIFIER, root: ROOT, ...overrides })

type Setup = {
  report?: () => FundingReport
  failure?: () => Error | undefined
  verdict?: () => 'pass' | 'flagged' | 'unavailable'
  record?: (decision: ScreeningDecision) => void
  metrics?: V2RelayMetrics
  snapshot?: NodeSnapshot
  height?: () => Promise<number>
  validityBlocks?: number
  requestsPerMinute?: number
  /** The one limit of GET /shieldable, attestations and quotes (per client, and global): default 100 and 1,000. */
  readingsPerMinute?: number
  readingsGlobalPerMinute?: number
  ownFunds?: boolean
  seen?: string[]
  /** Whether the proxy knows the address as a sub-wallet (the reader's `is_subwallet`); without it the reader cannot say. */
  isSubwallet?: (address: string) => boolean
  /** The known-root check (node/knownRoot.ts) at the signing height: default `known`. */
  rootVerdict?: () => RootVerdict
  /** Or the whole check, as the assembled node builds it from REDACTED_RPC's reader and the failovers. */
  rootCheck?: RootCheck
  /** Whether the reading (the tracing RPC) knows the root at its height: default yes. */
  inReading?: (root: string, height: number) => boolean
  /** The reference price of the funding-source reader (a contract's payout in another denomination is priced with it). */
  prices?: PriceReference
}

const setup = async (params: Setup = {}) => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const state = { snapshot: params.snapshot ?? snapshotWith({}, toBase64(publicKey)) }
  const monitor = createNodeMonitor({ read: async () => state.snapshot, intervalMs: 15_000, graceMs: 60_000, initial: state.snapshot, log: () => undefined })
  const screener = fakeScreener(params.verdict ?? (() => 'pass'), params.seen)
  const readings: string[] = []
  const rootsAsked: Array<[string, number]> = []
  /** Everything read, in order: the sub-wallet's history, the reading's own view of the root, the root check. */
  const events: string[] = []
  const fundingSources: FundingSourceReader = {
    sources: async () => {
      readings.push('reading')
      events.push('history')
      const failure = params.failure?.()
      if (failure) throw failure
      return (params.report ?? (() => reportOf([reserveFunding(100, 1_000_000n)], { rune: 1_000_000n })))()
    },
    knownRoot: async (root, height) => {
      readings.push(`reading knows ${root}@${height}`)
      events.push(`reading knows ${root}@${height}`)
      return (params.inReading ?? (() => true))(root, height)
    },
    ...(params.prices ? { prices: params.prices } : {}),
    ...(params.isSubwallet ? { isSubwallet: async (address: string) => { events.push('is_subwallet'); return params.isSubwallet!(address) } } : {}),
  }
  const accounting = createShieldAccounting({ screener, fundingSources })
  const knownRoot: RootCheck = params.rootCheck ?? (async (root, height) => {
    rootsAsked.push([root, height])
    events.push(`root ${root}@${height}`)
    return (params.rootVerdict ?? (() => 'known'))()
  })
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: proxy, operator, addressPrefix: 'thor', attestationKey: key, attestationPublicKey: publicKey,
    monitor, screener, height: params.height ?? (async () => 28_000_000), signers: signerAddresses, accounting,
    requestsPerMinute: params.requestsPerMinute ?? 100, globalRequestsPerMinute: 1_000,
    shieldableRequestsPerMinute: params.readingsPerMinute ?? 100, shieldableGlobalRequestsPerMinute: params.readingsGlobalPerMinute ?? 1_000,
    ...(params.validityBlocks ? { validityBlocks: params.validityBlocks } : {}),
    ...(params.metrics ? { metrics: params.metrics } : {}),
    ...(params.ownFunds === false ? {} : { ownFunds: { record: params.record ?? (() => undefined), knownRoot } }),
  }))
  let client = 0
  const ask = async (body: unknown) => {
    const response = await served.post('/own-funds-attestation', body, { 'x-forwarded-for': `10.7.${Math.floor(++client / 250)}.${client % 250}` })
    return { status: response.status, retryAfter: response.headers.get('retry-after'), cache: response.headers.get('cache-control'), body: await response.json() }
  }
  /** POST /own-funds-quote from a client of its own each time. */
  let quoteClient = 0
  const quote = async (body: unknown = { subwallet }) => {
    const response = await served.post('/own-funds-quote', body, { 'x-forwarded-for': `10.9.${Math.floor(++quoteClient / 250)}.${quoteClient % 250}` })
    return { status: response.status, retryAfter: response.headers.get('retry-after'), cache: response.headers.get('cache-control'), body: await response.json() }
  }
  return { ...served, ask, quote, publicKey, monitor, state, readings, rootsAsked, events }
}

const verifies = async (publicKey: Uint8Array, body: { expiry_height: number; signature: string }, coins: Array<[string, string]>,
  bound: { controlNullifier?: string; root?: string } = {}) =>
  verifyAttestationSignature(ownFundsDigest({
    chainId: 'thorchain-1', proxyContract: proxy, node: operator, subwallet, coins: coins.map(([denom, amount]) => ({ denom, amount })),
    reserveCommitment: COMMITMENT, controlNullifier: bound.controlNullifier ?? NULLIFIER, root: bound.root ?? ROOT, expiryHeight: body.expiry_height,
  }), fromBase64(body.signature), publicKey)

test('granted for pure Reserve funding and for a swap output of it: the contract\'s own_funds object, signed over the D12 digest', async () => {
  let report = () => reportOf([reserveFunding(100, 1_000_000n)], { rune: 1_000_000n })
  // THORChain's price of btc-btc, as the trade below pays it: 3,000 for 400,000 RUNE (a contract's payout in another denomination is priced).
  const prices: PriceReference = { runePrice: async denom => (denom === 'btc-btc' ? { num: 400n, den: 3n } : undefined) }
  const node = await setup({ report: () => report(), prices })
  try {
    const granted = await node.ask(requestFor([['rune', '1000000']]))
    assert.equal(granted.status, 200)
    assert.equal(granted.cache, 'no-store')
    assert.deepEqual(Object.keys(granted.body), ['node', 'expiry_height', 'signature'])
    assert.deepEqual([granted.body.node, granted.body.expiry_height], [operator, 28_000_300])
    assert(await verifies(node.publicKey, granted.body, [['rune', '1000000']]))
    // The v3 digest binds the shield's control note and its root: another nullifier or root is another digest.
    assert.equal(await verifies(node.publicKey, granted.body, [['rune', '1000000']], { controlNullifier: '0'.repeat(62) + 'c2' }), false)
    assert.equal(await verifies(node.publicKey, granted.body, [['rune', '1000000']], { root: '0'.repeat(62) + 'd3' }), false)
    assert.equal(await verifies(node.publicKey, granted.body, [['rune', '1000000']], { controlNullifier: ROOT, root: NULLIFIER }), false)
    const signature = fromBase64(granted.body.signature)
    assert(BigInt(`0x${toHex(signature.slice(32))}`) <= 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n / 2n, 'low-S')
    // Part of it is its own too.
    assert.equal((await node.ask(requestFor([['rune', '1']]))).status, 200)
    // A swap output of the Reserve's funding: through THORChain, and through a product in the sub-wallet's own message.
    report = () => reportOf([reserveFunding(100, 1_000_000n), ...ownSwap(110, 600_000n, 4_500n), ...ownTrade(120, 400_000n, 3_000n)],
      { 'btc-btc': 7_500n })
    const swapped = await node.ask(requestFor([['btc-btc', '7500']]))
    assert.equal(swapped.status, 200, JSON.stringify(swapped.body))
    assert(await verifies(node.publicKey, swapped.body, [['btc-btc', '7500']]))
    // Both are counted against what the sub-wallet put in, at the market price: more than the swap's own input is worth is not attested.
    report = () => reportOf([reserveFunding(100, 1_000_000n), ...ownSwap(110, 600_000n, 5_000n), ...ownTrade(120, 400_000n, 3_000n)],
      { 'btc-btc': 8_000n })
    const rich = await node.ask(requestFor([['btc-btc', '8000']]))
    assert.deepEqual([rich.status, rich.body.kind, rich.body.own], [403, 'own_funds_insufficient', [{ denom: 'btc-btc', amount: '7545' }]])
  } finally { await node.close() }
})

test('D12c: no root, no signature: the root is checked after the reading, at the height the attestation is signed at', async () => {
  let verdict: RootVerdict = 'known'
  const metrics = createRelayMetrics()
  const recorded: ScreeningDecision[] = []
  const node = await setup({ rootVerdict: () => verdict, metrics, record: decision => { recorded.push(decision) } })
  try {
    // Known: signed. The reading of the history and the reading's own view of the root come first; then the root at the
    // signing height, the base of the expiry (28,000,000: every source has reached it), once.
    const granted = await node.ask(requestFor([['rune', '1000000']]))
    assert.equal(granted.status, 200)
    assert.equal(granted.body.expiry_height, 28_000_300)
    assert.deepEqual(node.events, ['history', `reading knows ${ROOT}@${READING_HEIGHT}`, `root ${ROOT}@28000000`])
    assert.deepEqual(node.rootsAsked, [[ROOT, 28_000_000]])
    // Not a known root at the signing height: refused with the fixed kind, nothing signed, never a grant on record.
    verdict = 'unknown'
    const refused = await node.ask(requestFor([['rune', '1000000']]))
    assert.equal(refused.status, 403)
    assert.deepEqual(refused.body, {
      error: 'This node cannot attest this return under the Merkle root it names: that root is not a known root of the contract. ' +
        'Prove the return again under a current root and ask again, or send it without an own-funds attestation: it then waits in the admission window.',
      code: 'OWN_FUNDS_REFUSED', kind: 'root_not_known',
      // What the reading showed as attestable stays named: prove again under a current root and ask again for it.
      own: [{ denom: 'rune', amount: '1000000' }],
    })
    assert.equal((refused.body as { signature?: string }).signature, undefined)
    // Its roots could not be read or confirmed: nothing is signed either, and asking again may help.
    verdict = 'unavailable'
    const unavailable = await node.ask(requestFor([['rune', '1000000']]))
    assert.deepEqual([unavailable.status, unavailable.body.code, unavailable.body.kind, unavailable.retryAfter, unavailable.body.signature],
      [503, 'OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', '10', undefined])
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.granted'], counters['own_funds.refused.root_not_known'], counters['own_funds.refused.chain_unavailable']], [1, 1, 1])
    // The refusal is on record with the reading's height, like every decision; the unavailable answer is transient and is not.
    assert.deepEqual(recorded.map(decision => decision.ownFunds), [
      { outcome: 'granted', height: READING_HEIGHT, expiryHeight: 28_000_300 },
      { outcome: 'refused', kind: 'root_not_known', height: READING_HEIGHT },
    ])
    // Nothing of the request beyond the sub-wallet is on record.
    assert(!JSON.stringify(recorded).includes(ROOT) && !JSON.stringify(recorded).includes(NULLIFIER))
  } finally { await node.close() }
  // A return above the owner's own value is refused on the funds before any root is asked.
  const outside = await setup({ report: () => reportOf([reserveFunding(100, 1_000_000n), payment(105, 50n)], { rune: 1_000_050n }) })
  try {
    assert.deepEqual([(await outside.ask(requestFor([['rune', '1000050']]))).body.kind, outside.rootsAsked], ['own_funds_insufficient', []])
  } finally { await outside.close() }
})

test('D12c: the root must be in the reading too, as for a relayed shield: newer than the reading is asked again, no root at all is refused', async () => {
  let verdict: RootVerdict = 'known'
  let reach = READING_HEIGHT + 1
  let failure = false
  const metrics = createRelayMetrics()
  const node = await setup({
    rootVerdict: () => verdict, metrics,
    inReading: (root, height) => { if (failure) throw new Error('tracing RPC down'); return root === ROOT && height >= reach },
  })
  try {
    // The tracing RPC did not know the root at the reading's height: the sub-wallet's previous action, which created the
    // control note under it, may be missing from the reading (the account could have acted after it). The root is a real
    // one (known now): the reading follows the chain by a couple of blocks, so ask again shortly: the same node, which then
    // reads anew (`reading_in_progress`, the kind a client waits on).
    const newer = await node.ask(requestFor([['rune', '1000000']]))
    assert.deepEqual([newer.status, newer.body.code, newer.body.kind, newer.retryAfter, newer.body.signature],
      [503, 'OWN_FUNDS_UNAVAILABLE', 'reading_in_progress', '10', undefined])
    assert.deepEqual(node.events, ['history', `reading knows ${ROOT}@${READING_HEIGHT}`, `root ${ROOT}@28000000`],
      'asked at the reading\'s height first, then whether it is a root at all, at the height it would sign at')
    // No known root at all: final, the client proves again or goes without.
    verdict = 'unknown'
    const none = await node.ask(requestFor([['rune', '1000000']]))
    assert.deepEqual([none.status, none.body.code, none.body.kind, none.body.height, none.body.signature], [403, 'OWN_FUNDS_REFUSED', 'root_not_known', undefined, undefined])
    // Its chain reads fail: unavailable, another node may answer.
    verdict = 'unavailable'
    const down = await node.ask(requestFor([['rune', '1000000']]))
    assert.deepEqual([down.status, down.body.kind, down.retryAfter], [503, 'chain_unavailable', '10'])
    // The tracing RPC itself cannot say: the reading is incomplete, ask again later (30 s, like any failed reading).
    failure = true
    const broken = await node.ask(requestFor([['rune', '1000000']]))
    assert.deepEqual([broken.status, broken.body.kind, broken.retryAfter], [503, 'reading_incomplete', '30'])
    failure = false
    // Once the reading reaches the root, the signature follows.
    verdict = 'known'
    reach = READING_HEIGHT
    const granted = await node.ask(requestFor([['rune', '1000000']]))
    assert.equal(granted.status, 200)
    assert(await verifies(node.publicKey, granted.body, [['rune', '1000000']]))
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.root_not_in_reading'], counters['own_funds.refused.reading_in_progress'], counters['own_funds.refused.reading_incomplete'],
      counters['own_funds.refused.root_not_known'], counters['own_funds.refused.chain_unavailable'], counters['own_funds.granted']], [3, 1, 1, 1, 1, 1])
  } finally { await node.close() }
})

test('D12c: sources behind the reading are no proof that the root is unknown: transient, not final', async () => {
  // The reading (the operator's own tracing RPC) reached 27,999,998 and knows the root there; REDACTED_RPC, and with it the
  // height this signs at (27,999,997), is a block behind and does not show it yet. Not `root_not_known` (final).
  const metrics = createRelayMetrics()
  const recorded: ScreeningDecision[] = []
  const behind = await setup({ height: async () => 27_999_997, rootVerdict: () => 'unknown', metrics, record: decision => { recorded.push(decision) } })
  try {
    const answer = await behind.ask(requestFor([['rune', '1000000']]))
    assert.deepEqual([answer.status, answer.body.code, answer.body.kind, answer.retryAfter, answer.body.signature],
      [503, 'OWN_FUNDS_UNAVAILABLE', 'chain_unavailable', '10', undefined])
    assert.deepEqual(behind.rootsAsked, [[ROOT, 27_999_997]])
    assert.deepEqual(recorded, [], 'nothing was decided')
  } finally { await behind.close() }
  // Sources that are not behind the reading (the signing height is past it): the root is unknown for good.
  let verdict: RootVerdict = 'unknown'
  const past = await setup({ rootVerdict: () => verdict, metrics })
  try {
    assert.equal((await past.ask(requestFor([['rune', '1000000']]))).body.kind, 'root_not_known')
    verdict = 'known'
    assert.equal((await past.ask(requestFor([['rune', '1000000']]))).status, 200)
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.root_ahead_of_sources'], counters['own_funds.refused.chain_unavailable'],
      counters['own_funds.refused.root_not_known'], counters['own_funds.granted']], [1, 1, 1, 1])
  } finally { await past.close() }
})

test('D12c: REDACTED_RPC and the independent failover both show the root known, or nothing is signed (the assembled check)', async () => {
  const seen: string[] = []
  let primary: boolean | Error = true
  let failover: boolean | undefined = true
  const metrics = createRelayMetrics()
  const rootCheck = createRootCheck({
    primary: { knownRootAt: async (root, height) => { seen.push(`primary ${root}@${height}`); if (primary instanceof Error) throw primary; return primary } },
    confirmer: { configured: 1, knownRoot: async (root, height) => { seen.push(`failover ${root}@${height}`); return failover } },
    metrics,
  })
  const node = await setup({ rootCheck, metrics })
  try {
    assert.equal((await node.ask(requestFor([['rune', '1']]))).status, 200)
    assert.deepEqual(seen, [`primary ${ROOT}@28000000`, `failover ${ROOT}@28000000`], 'the same pinned height on both')
    // The failover does not show it known: refused, however REDACTED_RPC answered.
    failover = false
    assert.deepEqual([(await node.ask(requestFor([['rune', '1']]))).status], [403])
    // The failover cannot answer: unconfirmed.
    failover = undefined
    const unconfirmed = await node.ask(requestFor([['rune', '1']]))
    assert.deepEqual([unconfirmed.status, unconfirmed.body.kind], [503, 'chain_unavailable'])
    // REDACTED_RPC does not show it known: refused without asking the failover.
    primary = false
    failover = true
    seen.length = 0
    assert.deepEqual([(await node.ask(requestFor([['rune', '1']]))).body.kind], ['root_not_known'])
    assert.deepEqual(seen, [`primary ${ROOT}@28000000`])
    primary = new Error('Contract query answered at another height')
    assert.deepEqual([(await node.ask(requestFor([['rune', '1']]))).body.kind], ['chain_unavailable'])
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.root.known'], counters['own_funds.root.contradicted'], counters['own_funds.root.unconfirmed'],
      counters['own_funds.root.primary_unknown'], counters['own_funds.root.primary_unavailable'], counters['own_funds.granted']], [1, 1, 1, 1, 1, 1])
  } finally { await node.close() }
})

test('D12c: own-funds attestations are never offered without the known-root check', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot, log: () => undefined })
  const screener = fakeScreener(() => 'pass')
  const accounting = createShieldAccounting({ screener, fundingSources: { sources: async () => reportOf([reserveFunding(100, 1n)], { rune: 1n }), knownRoot: async () => true } })
  const build = (ownFunds: unknown) => createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: proxy, operator, addressPrefix: 'thor', attestationKey: key, attestationPublicKey: publicKey,
    monitor, screener, height: async () => 28_000_000, signers: signerAddresses, accounting, ownFunds: ownFunds as never,
  })
  assert.doesNotThrow(() => build({ record: () => undefined, knownRoot: async () => 'known' }))
  for (const without of [{ record: () => undefined }, { record: () => undefined, knownRoot: 'known' }]) {
    assert.throws(() => build(without), /Invalid node route settings/)
  }
})

test('a third party\'s credit, even clean, no longer refuses: the own part is attested, the rest is not; the refusal names the attestable amounts', async () => {
  let report = () => reportOf([reserveFunding(100, 1_000_000n), payment(105, 50n)], { rune: 1_000_050n })
  const metrics = createRelayMetrics()
  const node = await setup({ report: () => report(), metrics })
  try {
    // Clean (every source screens clean here), so all of it can be shielded; only the owner's own part is attested.
    const shieldable = await (await fetch(`${node.base}/shieldable?subwallet=${subwallet}`)).json()
    assert.deepEqual(shieldable.coins, [{ denom: 'rune', balance: '1000050', shieldable: '1000050', held_back: '0', reasons: [] }])
    const granted = await node.ask(requestFor([['rune', '1000000']]))
    assert.equal(granted.status, 200, JSON.stringify(granted.body))
    assert(await verifies(node.publicKey, granted.body, [['rune', '1000000']]))
    // Above the own part: refused with the fixed kind, the height, and what could be attested (`own`, for the requested denominations).
    const refused = await node.ask(requestFor([['rune', '1000050']]))
    assert.equal(refused.status, 403)
    assert.deepEqual(refused.body, {
      error: 'This node does not attest this return as the account\'s own funds. Send it without an own-funds attestation: it then waits in the admission window.',
      code: 'OWN_FUNDS_REFUSED', kind: 'own_funds_insufficient', height: READING_HEIGHT, own: [{ denom: 'rune', amount: '1000000' }],
    })
    // A coin with no own value at all (a denomination it holds only as a third party's, or does not hold): not own funds, 0 named.
    report = () => reportOf([reserveFunding(100, 1_000_000n), payment(105, 5n, 'tcy')], { rune: 1_000_000n, tcy: 5n })
    for (const [coins, kind, own] of [
      [[['tcy', '5']], 'not_own_funds', [{ denom: 'tcy', amount: '0' }]],
      [[['rune', '5'], ['tcy', '1']], 'not_own_funds', [{ denom: 'rune', amount: '1000000' }, { denom: 'tcy', amount: '0' }]],
      [[['rune', '1000001']], 'own_funds_insufficient', [{ denom: 'rune', amount: '1000000' }]],
    ] as Array<[Array<[string, string]>, string, unknown]>) {
      const answer = await node.ask(requestFor(coins))
      assert.equal(answer.status, 403, JSON.stringify(coins))
      assert.deepEqual([answer.body.code, answer.body.kind, answer.body.height, answer.body.own], ['OWN_FUNDS_REFUSED', kind, READING_HEIGHT, own], JSON.stringify(coins))
    }
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.requests'], counters['own_funds.granted'], counters['own_funds.refused.not_own_funds'],
      counters['own_funds.refused.own_funds_insufficient']], [5, 1, 2, 2])
  } finally { await node.close() }
})

test('transient (503) while the reading is in progress and, for the coins a running swap of the sub-wallet may take, while it runs; never a refusal (K-N1)', async () => {
  let failure: Error | undefined = new FundingSourcesInProgressError()
  let running: Record<string, bigint> | undefined = { 'btc-btc': 600n }
  // 600 of the Reserve's btc-btc in a swap still running: its queue takes them later, so nothing is attested until it ends.
  const report = () => reportOf([reserveFunding(100, 1_000n, 'btc-btc'), reserveFunding(101, 50n)], { 'btc-btc': 1_000n, rune: 50n }, running)
  const metrics = createRelayMetrics()
  const recorded: ScreeningDecision[] = []
  const node = await setup({ report, failure: () => failure, metrics, record: decision => { recorded.push(decision) } })
  try {
    const inProgress = await node.ask(requestFor([['rune', '50']]))
    assert.equal(inProgress.status, 503)
    assert.equal(inProgress.retryAfter, '5')
    assert.deepEqual(inProgress.body, {
      error: 'This node cannot attest this return right now. Try again shortly or ask another node, or send it without an own-funds attestation: it then waits in the admission window.',
      code: 'OWN_FUNDS_UNAVAILABLE', kind: 'reading_in_progress',
    })
    failure = undefined
    // A running swap that may take a requested coin: the same style, its own fixed kind and a Retry-After; nothing signed, nothing
    // recorded, no root asked. Also when the request names another coin beside it.
    for (const coins of [[['btc-btc', '400']], [['btc-btc', '400'], ['rune', '50']]] as Array<Array<[string, string]>>) {
      const held = await node.ask(requestFor(coins))
      assert.deepEqual([held.status, held.retryAfter, held.body.code, held.body.kind, held.body.own, held.body.signature], [503, '30', 'OWN_FUNDS_UNAVAILABLE', 'swap_in_progress', undefined, undefined], JSON.stringify(coins))
      assert.equal(held.body.error, inProgress.body.error)
    }
    assert.deepEqual([recorded, node.rootsAsked], [[], []])
    // K-N1: a coin the swap cannot take (RUNE beside a running btc-btc swap) is attested as at any other time.
    const other = await node.ask(requestFor([['rune', '50']]))
    assert.equal(other.status, 200, JSON.stringify(other.body))
    assert(await verifies(node.publicKey, other.body, [['rune', '50']]))
    assert.equal(recorded.length, 1)
    // Once it ended, the own value is attested again.
    running = undefined
    assert.equal((await node.ask(requestFor([['btc-btc', '1000']]))).status, 200)
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.refused.reading_in_progress'], counters['own_funds.refused.swap_in_progress'], counters['own_funds.refused.held_back'],
      counters['own_funds.granted']], [1, 2, undefined, 2])
  } finally { await node.close() }
})

test('the other refusals and transient answers use fixed kinds', async () => {
  let failure: (() => Error) | undefined
  let verdict: 'pass' | 'flagged' | 'unavailable' = 'pass'
  const node = await setup({ failure: () => failure?.(), verdict: () => verdict })
  try {
    const cases: Array<[() => void, number, string]> = [
      [() => { failure = () => new FundingSourcesTooManyError() }, 403, 'history_too_long'],
      [() => { failure = () => new FundingSourcesUnavailableError('index', 'index_incomplete') }, 503, 'reading_incomplete'],
      [() => { failure = () => new FundingSourcesUnavailableError('Midgard is behind', 'midgard_behind') }, 503, 'reading_incomplete'],
      [() => { failure = undefined; verdict = 'flagged' }, 403, 'subwallet_refused'],
      [() => { verdict = 'unavailable' }, 503, 'screening_unavailable'],
    ]
    for (const [arrange, status, kind] of cases) {
      arrange()
      const answer = await node.ask(requestFor([['rune', '1']]))
      assert.deepEqual([answer.status, answer.body.kind], [status, kind])
      // A refusal decided before any funds were read names the requested denominations with 0; a transient answer names none.
      assert.deepEqual(answer.body.own, status === 403 ? [{ denom: 'rune', amount: '0' }] : undefined, kind)
    }
    verdict = 'pass'
    // Malformed: 400, before anything is read. The v2 form (no root) and the v1 form (neither field) are malformed now.
    const readsBefore = [node.readings.length, node.rootsAsked.length]
    const { root: _root, ...v2Request } = requestFor([['rune', '1']])
    const { control_nullifier: _nullifier, ...v1Request } = v2Request
    for (const bad of [{}, [], v2Request, v1Request, requestFor([['rune', '1']], { extra: 1 }), requestFor([['rune', '0']]), requestFor([['rune', '01']]),
      requestFor([['rune', '1']], { root: 'F'.repeat(64) }), requestFor([['rune', '1']], { control_nullifier: 'F'.repeat(64) }),
      requestFor([['rune', '1']], { root: ROOT.toUpperCase() }), requestFor([['rune', '1']], { root: '0'.repeat(63) }),
      requestFor([['rune', '1']], { control_nullifier: `0x${NULLIFIER.slice(2)}` }), requestFor([['rune', '1']], { root: 5 }),
      requestFor([['rune', '1']], { control_nullifier: null }),
      requestFor([['rune', '1'], ['btc-btc', '1']]), requestFor([['rune', '1'], ['rune', '2']]), requestFor([]),
      requestFor(Array.from({ length: 17 }, (_, index) => [`coin${String(index).padStart(2, '0')}`, '1'] as [string, string])),
      requestFor([['rune', '1']], { reserve_commitment: 'F'.repeat(64) }), requestFor([['rune', '1']], { subwallet: 'thor1nope' }),
      requestFor([['rune', '1']], { subwallet: subwallet.toUpperCase() }), { ...requestFor([['rune', '1']]), coins: [{ denom: 'rune', amount: 1 }] }]) {
      const answer = await node.ask(bad)
      assert.deepEqual([answer.status, answer.body.code], [400, 'OWN_FUNDS_INVALID'], JSON.stringify(bad))
    }
    assert.deepEqual([node.readings.length, node.rootsAsked.length], readsBefore, 'nothing was read, and no root asked, for a malformed request')
    // The node's gate, as for deposits: an inactive node, an open exit, paused deposits sign nothing.
    for (const [overrides, kind] of [[{ active: false }, 'node_inactive'],
      [{ registry: { ...snapshotWith().registry, emergencyExitOpen: true } }, 'emergency_exit_open'],
      [{ mimir: { pause_deposits: 1, strict_screening: 0, deposit_cap: 0, pause_registrations: 0, incident_mode: 0 } }, 'deposits_paused']] as const) {
      node.state.snapshot = snapshotWith(overrides, toBase64(node.publicKey))
      await node.monitor.refresh()
      const closed = await node.ask(requestFor([['rune', '1']]))
      assert.deepEqual([closed.status, closed.body.code, closed.body.kind, closed.retryAfter], [503, 'OWN_FUNDS_UNAVAILABLE', kind, '30'])
    }
    assert.deepEqual([node.readings.length, node.rootsAsked.length], readsBefore, 'a closed node reads nothing and asks no root')
  } finally { await node.close() }
})

test('the expiry: within this node\'s attestation bound (verified height, failovers) and the contract\'s, never past 600', async () => {
  let rpcHeight = 28_000_000
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const snapshot = snapshotWith({}, toBase64(await attestationPublicKey(key)))
  const node = await setup({ snapshot, height: async () => rpcHeight })
  try {
    assert.equal((await node.ask(requestFor([['rune', '1']]))).body.expiry_height, 28_000_300)
    // The contract's own max_attestation_validity_blocks caps it.
    node.state.snapshot = snapshotWith({ registry: { ...snapshot.registry, maxAttestationValidityBlocks: 100 } }, snapshot.attestationPubkey)
    await node.monitor.refresh()
    assert.equal((await node.ask(requestFor([['rune', '1']]))).body.expiry_height, 28_000_100)
    // A registry claiming more than the contract's 600 changes nothing (this node's 300 applies).
    node.state.snapshot = snapshotWith({ registry: { ...snapshot.registry, maxAttestationValidityBlocks: 5_000 } }, snapshot.attestationPubkey)
    await node.monitor.refresh()
    assert.equal((await node.ask(requestFor([['rune', '1']]))).body.expiry_height, 28_000_300)
    // REDACTED_RPC far ahead of the verified height and the time since: nothing is signed.
    rpcHeight = 28_001_000
    const shifted = await node.ask(requestFor([['rune', '1']]))
    assert.deepEqual([shifted.status, shifted.body.kind, shifted.retryAfter], [503, 'chain_unavailable', '10'])
    // The root is read at the height the expiry rests on (28,000,000 each time), never for an attestation that is not signed.
    assert.deepEqual(node.rootsAsked, [[ROOT, 28_000_000], [ROOT, 28_000_000], [ROOT, 28_000_000]])
  } finally { await node.close() }
  // A node configured for a shorter validity signs that.
  const short = await setup({ validityBlocks: 50 })
  try { assert.equal((await short.ask(requestFor([['rune', '1']]))).body.expiry_height, 28_000_050) } finally { await short.close() }
})

test('every decision is on the screening record before the signature leaves; nothing about the request is logged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-own-funds-'))
  let failing = false
  const log = createScreeningLog({ dir })
  const record = (decision: ScreeningDecision) => { if (failing) throw new Error('disk full'); log.append([decision]) }
  const lines = () => readdirSync(dir).flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
  let report = () => reportOf([reserveFunding(100, 1_000_000n)], { rune: 1_000_000n })
  const logs: unknown[] = []
  const originalLog = console.log, originalWarn = console.warn, originalError = console.error
  console.log = (...args) => logs.push(args); console.warn = (...args) => logs.push(args); console.error = (...args) => logs.push(args)
  const seen: string[] = []
  const node = await setup({ report: () => report(), record, seen })
  try {
    const granted = await node.ask(requestFor([['rune', '1000000']]))
    assert.equal(granted.status, 200)
    report = () => reportOf([reserveFunding(100, 1_000_000n), payment(105, 50n)], { rune: 1_000_050n })
    assert.equal((await node.ask(requestFor([['rune', '1000050']]))).status, 403)
    assert.deepEqual(lines().map(line => [line.address, line.chain, line.purposes, line.result, line.basis, line.own_funds]), [
      [subwallet, 'THOR', ['own_funds_return'], 'clean', 'funding_history', { outcome: 'granted', height: READING_HEIGHT, expiry_height: 28_000_300 }],
      [subwallet, 'THOR', ['own_funds_return'], 'clean', 'funding_history', { outcome: 'refused', kind: 'own_funds_insufficient', height: READING_HEIGHT }],
    ])
    // No coin, amount or commitment on record.
    assert(!/1000000|abab|"coins"|reserve/.test(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8').replace(/"height":\d+|"expiry_height":\d+/g, '')))
    assert.deepEqual(log.readSince(0).map(entry => entry.ownFunds), [
      { outcome: 'granted', height: READING_HEIGHT, expiryHeight: 28_000_300 }, { outcome: 'refused', kind: 'own_funds_insufficient', height: READING_HEIGHT }])
    // The sub-wallet was screened first, as for a shield.
    assert.equal(seen[0], `own_funds_subwallet:${subwallet}`)
    // A grant that cannot be recorded is not given; a refusal still stands.
    failing = true
    report = () => reportOf([reserveFunding(100, 1_000_000n)], { rune: 1_000_000n })
    const unrecorded = await node.ask(requestFor([['rune', '1000000']]))
    assert.deepEqual([unrecorded.status, unrecorded.body.kind, unrecorded.body.signature], [503, 'screening_unavailable', undefined])
    report = () => reportOf([payment(105, 50n)], { rune: 50n })
    assert.deepEqual((await node.ask(requestFor([['rune', '50']]))).body.kind, 'not_own_funds')
  } finally {
    console.log = originalLog; console.warn = originalWarn; console.error = originalError
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  }
  assert(!JSON.stringify(logs).includes(subwallet) && !/10\.7\./.test(JSON.stringify(logs)))
})

test('GET /node advertises own-funds attestations and the fast path; without them the route does not exist', async () => {
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const admission = parseAdmissionConfig({
    admission_delay_blocks: 1_200, incident_delay_blocks: 14_400, effective_delay_blocks: 1_200, incident_mode: false, incident_mimir: false,
    incident_guardian_until: null, admission_paused: false, pending_count: 0, next_release_height: null, active_nodes: 3, reject_threshold: 2,
    max_admissions_per_call: 20, max_reject_reason_bytes: 256, own_funds_fast_path: true, own_funds_fast_path_open: false,
  })
  const node = await setup({ snapshot: snapshotWith({ admission }, toBase64(await attestationPublicKey(key))) })
  try {
    const info = await (await fetch(`${node.base}/node`)).json()
    assert.deepEqual(info.own_funds, { version: 2, available: true })
    assert.deepEqual([info.admission.own_funds_fast_path, info.admission.own_funds_fast_path_open], [true, false])
    node.state.snapshot = snapshotWith({ active: false }, toBase64(await attestationPublicKey(key)))
    await node.monitor.refresh()
    assert.deepEqual((await (await fetch(`${node.base}/node`)).json()).own_funds, { version: 2, available: false })
  } finally { await node.close() }
  const without = await setup({ ownFunds: false })
  try {
    assert.equal((await without.post('/own-funds-attestation', requestFor([['rune', '1']]))).status, 404)
    assert.equal((await (await fetch(`${without.base}/node`)).json()).own_funds, undefined)
  } finally { await without.close() }
})

test('one rate limit for GET /shieldable, the attestation and the quote together (each starts a reading of a history); their readings in flight share a bound per client', async () => {
  // Three readings a minute per client, whichever route they go to: the fourth is 429 on every one of the three, another client is not affected.
  const limited = await setup({ readingsPerMinute: 3 })
  try {
    const one = { 'x-forwarded-for': '10.8.0.1' }
    const shieldable = () => fetch(`${limited.base}/shieldable?subwallet=${subwallet}`, { headers: one })
    const attest = () => limited.post('/own-funds-attestation', requestFor([['rune', '1']]), one)
    const quote = () => limited.post('/own-funds-quote', { subwallet }, one)
    assert.deepEqual([(await shieldable()).status, (await attest()).status, (await quote()).status], [200, 200, 200])
    for (const route of [shieldable, attest, quote]) {
      const refused = await route()
      assert.deepEqual([refused.status, refused.headers.get('retry-after')], [429, '60'])
    }
    assert.equal((await limited.post('/own-funds-quote', { subwallet }, { 'x-forwarded-for': '10.8.0.2' })).status, 200)
  } finally { await limited.close() }
  // The global budget is one too: two readings a minute in all, from different clients, on different routes.
  const global = await setup({ readingsPerMinute: 2, readingsGlobalPerMinute: 2 })
  try {
    const first = await fetch(`${global.base}/shieldable?subwallet=${subwallet}`, { headers: { 'x-forwarded-for': '10.8.1.1' } })
    const second = await global.post('/own-funds-quote', { subwallet }, { 'x-forwarded-for': '10.8.1.2' })
    const third = await global.post('/own-funds-attestation', requestFor([['rune', '1']]), { 'x-forwarded-for': '10.8.1.3' })
    assert.deepEqual([first.status, second.status, third.status], [200, 200, 429])
  } finally { await global.close() }
  // The deposit attestations' own limit (REDACTED_NODE_ATTESTATION_REQUESTS_PER_MINUTE) is not this one: requestsPerMinute changes nothing here.
  const deposits = await setup({ requestsPerMinute: 1 })
  try {
    const statuses: number[] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      statuses.push((await deposits.post('/own-funds-attestation', requestFor([['rune', '1']]), { 'x-forwarded-for': '10.8.2.1' })).status)
    }
    assert.deepEqual(statuses, [200, 200, 200])
  } finally { await deposits.close() }
  // Two readings of one client that never end: a third, for GET /shieldable or an attestation, is refused at once.
  const releases: Array<() => void> = []
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const screener = fakeScreener(() => 'pass')
  const fundingSources: FundingSourceReader = {
    sources: () => new Promise(resolve => releases.push(() => resolve(reportOf([reserveFunding(100, 1n)], { rune: 1n })))),
    knownRoot: async () => true,
  }
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: proxy, operator, addressPrefix: 'thor', attestationKey: key, attestationPublicKey: publicKey,
    monitor, screener, height: async () => 28_000_000, signers: signerAddresses, accounting: createShieldAccounting({ screener, fundingSources }),
    ownFunds: { record: () => undefined, knownRoot: async () => 'known' }, shieldableDeadlineMs: 1_000, shieldableMaxPendingPerClient: 2,
  }))
  try {
    const one = { 'x-forwarded-for': '2001:db8:7::1' }
    const first = await Promise.all([fetch(`${served.base}/shieldable?subwallet=${subwallet}`, { headers: one }),
      served.post('/own-funds-attestation', requestFor([['rune', '1']]), one)])
    assert.deepEqual(first.map(response => response.status), [503, 503], 'both deadlines passed; both readings go on')
    const third = await served.post('/own-funds-attestation', requestFor([['rune', '1']]), { 'x-forwarded-for': '2001:db8:7::2' })
    assert.deepEqual([third.status, (await third.json()).kind, third.headers.get('retry-after')], [503, 'busy', '10'])
  } finally {
    for (const release of releases) release()
    await served.close()
  }
})

// --- POST /own-funds-quote: what this node would attest of the sub-wallet's own value now ---------------------------

test('POST /own-funds-quote: the own amounts per denomination (positive only, sorted by denomination) and the reading\'s height; nothing is signed, recorded or checked against a root', async () => {
  // Own: the Reserve's RUNE and btc-btc; a clean third party's TCY and 50 more RUNE are foreign (not attestable, no refusal).
  let report = () => reportOf([reserveFunding(100, 1_000_000n), reserveFunding(101, 500n, 'btc-btc'), payment(105, 9n, 'tcy'), payment(106, 50n)],
    { rune: 1_000_050n, 'btc-btc': 500n, tcy: 9n })
  const metrics = createRelayMetrics()
  const recorded: ScreeningDecision[] = []
  const node = await setup({ report: () => report(), metrics, record: decision => { recorded.push(decision) } })
  try {
    const quoted = await node.quote()
    assert.equal(quoted.status, 200, JSON.stringify(quoted.body))
    assert.equal(quoted.cache, 'no-store')
    assert.deepEqual(Object.keys(quoted.body), ['height', 'own'])
    assert.deepEqual(quoted.body, { height: READING_HEIGHT, own: [{ denom: 'btc-btc', amount: '500' }, { denom: 'rune', amount: '1000000' }] })
    // It matches what the attestation grants and refuses.
    assert.equal((await node.ask(requestFor([['rune', '1000000']]))).status, 200)
    assert.deepEqual([(await node.ask(requestFor([['rune', '1000001']]))).body.own, (await node.ask(requestFor([['tcy', '9']]))).body.own],
      [[{ denom: 'rune', amount: '1000000' }], [{ denom: 'tcy', amount: '0' }]])
    // Nothing of the sub-wallet's is its own: an empty list (200), not a refusal.
    report = () => reportOf([payment(105, 9n, 'tcy')], { tcy: 9n })
    assert.deepEqual((await node.quote()).body, { height: READING_HEIGHT, own: [] })
    // A swap of the sub-wallet still running: not "nothing is own" but transient, like the attestation's answer: 503 `swap_in_progress`
    // with a Retry-After, and no amounts (the client asks again after the swap ended).
    report = () => reportOf([reserveFunding(100, 1_000n, 'btc-btc')], { 'btc-btc': 1_000n }, { 'btc-btc': 600n })
    const running = await node.quote()
    assert.deepEqual([running.status, running.retryAfter, running.body.code, running.body.kind, running.body.own, running.body.height],
      [503, '30', 'OWN_FUNDS_UNAVAILABLE', 'swap_in_progress', undefined, undefined])
    assert.deepEqual((await node.ask(requestFor([['btc-btc', '400']]))).body.kind, 'swap_in_progress')
    // Only the attestations sign and record; a quote names no root, so none is read or asked.
    assert.equal(recorded.length, 3, 'one grant and two refusals of the attestation; none of the quotes, nor the running swap')
    assert.deepEqual(node.rootsAsked, [[ROOT, 28_000_000]], 'only the granted attestation asked its root')
    assert.equal(node.events.filter(event => event.startsWith('reading knows')).length, 4, 'the attestations\' readings only')
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.quote.requests'], counters['own_funds.quote.ok'], counters['own_funds.quote.refused.swap_in_progress'],
      counters['own_funds.requests']], [3, 2, 1, 4])
  } finally { await node.close() }
})

test('POST /own-funds-quote: the attestation\'s gates, readings and transient answers, and 400 for anything but exactly {subwallet}', async () => {
  let failure: (() => Error) | undefined
  let verdict: 'pass' | 'flagged' | 'unavailable' = 'pass'
  const metrics = createRelayMetrics()
  const node = await setup({ failure: () => failure?.(), verdict: () => verdict, metrics })
  try {
    const cases: Array<[() => void, number, string, string | null]> = [
      [() => { failure = () => new FundingSourcesInProgressError() }, 503, 'reading_in_progress', '5'],
      [() => { failure = () => new FundingSourcesUnavailableError('index', 'index_incomplete') }, 503, 'reading_incomplete', '30'],
      [() => { failure = () => new FundingSourcesTooManyError() }, 403, 'history_too_long', null],
      [() => { failure = undefined; verdict = 'flagged' }, 403, 'subwallet_refused', null],
      [() => { verdict = 'unavailable' }, 503, 'screening_unavailable', '30'],
    ]
    for (const [arrange, status, kind, retryAfter] of cases) {
      arrange()
      const answer = await node.quote()
      assert.deepEqual([answer.status, answer.body.kind, answer.retryAfter], [status, kind, retryAfter])
      // The same bodies as the attestation's (a refusal names no requested denomination: an empty list).
      assert.deepEqual(answer.body.code, status === 403 ? 'OWN_FUNDS_REFUSED' : 'OWN_FUNDS_UNAVAILABLE')
      assert.deepEqual(answer.body.own, status === 403 ? [] : undefined)
    }
    verdict = 'pass'
    // Malformed: 400, before anything is read.
    const readsBefore = node.readings.length
    for (const bad of [{}, [], { subwallet: 5 }, { subwallet: 'thor1nope' }, { subwallet: subwallet.toUpperCase() },
      { subwallet, coins: [] }, { subwallet, extra: 1 }, requestFor([['rune', '1']])]) {
      const answer = await node.quote(bad)
      assert.deepEqual([answer.status, answer.body.code], [400, 'OWN_FUNDS_INVALID'], JSON.stringify(bad))
    }
    assert.equal(node.readings.length, readsBefore, 'nothing was read for a malformed request')
    // The node's gate, as for deposits and attestations.
    for (const [overrides, kind] of [[{ active: false }, 'node_inactive'],
      [{ registry: { ...snapshotWith().registry, emergencyExitOpen: true } }, 'emergency_exit_open'],
      [{ mimir: { pause_deposits: 1, strict_screening: 0, deposit_cap: 0, pause_registrations: 0, incident_mode: 0 } }, 'deposits_paused']] as const) {
      node.state.snapshot = snapshotWith(overrides, toBase64(node.publicKey))
      await node.monitor.refresh()
      const closed = await node.quote()
      assert.deepEqual([closed.status, closed.body.code, closed.body.kind, closed.retryAfter], [503, 'OWN_FUNDS_UNAVAILABLE', kind, '30'])
    }
    assert.equal(node.readings.length, readsBefore, 'a closed node reads nothing')
    const { counters } = metrics.flush()
    assert.deepEqual([counters['own_funds.quote.refused.invalid'], counters['own_funds.quote.refused.history_too_long'],
      counters['own_funds.quote.refused.reading_in_progress'], counters['own_funds.quote.refused.node_inactive'], counters['own_funds.refused.history_too_long']],
    [8, 1, 1, 1, undefined], 'counted apart from the attestation\'s')
  } finally { await node.close() }
})

test('POST /own-funds-quote: under the one reading limit of GET /shieldable and the attestation; it shares the client\'s readings in flight; absent without own-funds', async () => {
  const limited = await setup({ readingsPerMinute: 3 })
  try {
    const statuses: number[] = []
    for (let attempt = 0; attempt < 4; attempt++) {
      statuses.push((await limited.post('/own-funds-quote', { subwallet }, { 'x-forwarded-for': '10.8.1.1' })).status)
    }
    assert.deepEqual(statuses, [200, 200, 200, 429])
    // The same client's attestation counts against the same limit (one budget, not one each).
    assert.equal((await limited.post('/own-funds-attestation', requestFor([['rune', '1']]), { 'x-forwarded-for': '10.8.1.1' })).status, 429)
  } finally { await limited.close() }
  const without = await setup({ ownFunds: false })
  try { assert.equal((await without.post('/own-funds-quote', { subwallet })).status, 404) } finally { await without.close() }
  // Two readings of one client that never end: a quote is the third, refused at once (`busy`).
  const releases: Array<() => void> = []
  const key = parseAttestationPrivateKey('0'.repeat(63) + '9')
  const publicKey = await attestationPublicKey(key)
  const snapshot = snapshotWith({}, toBase64(publicKey))
  const monitor = createNodeMonitor({ read: async () => snapshot, intervalMs: 15_000, graceMs: 60_000, initial: snapshot })
  const screener = fakeScreener(() => 'pass')
  const fundingSources: FundingSourceReader = {
    sources: () => new Promise(resolve => releases.push(() => resolve(reportOf([reserveFunding(100, 1n)], { rune: 1n })))),
    knownRoot: async () => true,
  }
  const served = await serve(createV2NodeRouter({
    chainId: 'thorchain-1', proxyContract: proxy, operator, addressPrefix: 'thor', attestationKey: key, attestationPublicKey: publicKey,
    monitor, screener, height: async () => 28_000_000, signers: signerAddresses, accounting: createShieldAccounting({ screener, fundingSources }),
    ownFunds: { record: () => undefined, knownRoot: async () => 'known' }, shieldableDeadlineMs: 1_000, shieldableMaxPendingPerClient: 2,
  }))
  try {
    const one = { 'x-forwarded-for': '2001:db8:9::1' }
    const first = await Promise.all([served.post('/own-funds-quote', { subwallet }, one), fetch(`${served.base}/shieldable?subwallet=${subwallet}`, { headers: one })])
    assert.deepEqual(first.map(response => response.status), [503, 503], 'both deadlines passed; both readings go on')
    const third = await served.post('/own-funds-quote', { subwallet }, { 'x-forwarded-for': '2001:db8:9::2' })
    assert.deepEqual([third.status, (await third.json()).kind, third.headers.get('retry-after')], [503, 'busy', '10'])
  } finally {
    for (const release of releases) release()
    await served.close()
  }
})

// --- pass H3: membership before screening, and the quote's cap ---------------------------------------------------------

test('an address that is no sub-wallet is `not_subwallet` before it is screened (GET /shieldable, attestation and quote alike): whatever the lists say of it, never asked', async () => {
  const seen: string[] = []
  let member = false
  let broken = false
  let verdict: 'pass' | 'flagged' = 'flagged'
  const node = await setup({ seen, verdict: () => verdict, isSubwallet: address => {
    if (broken) throw new FundingSourcesUnavailableError()
    return member && address === subwallet
  } })
  try {
    const shieldable = async () => {
      const response = await fetch(`${node.base}/shieldable?subwallet=${subwallet}`)
      return { status: response.status, body: await response.json() }
    }
    // Flagged or not, it is the same answer: nothing tells whether the lists hold an address that is none of the proxy's.
    for (const listed of ['flagged', 'pass'] as const) {
      verdict = listed
      const attested = await node.ask(requestFor([['rune', '1']]))
      assert.deepEqual([attested.status, attested.body.code, attested.body.kind, attested.body.own], [403, 'OWN_FUNDS_REFUSED', 'not_subwallet', [{ denom: 'rune', amount: '0' }]])
      const quoted = await node.quote()
      assert.deepEqual([quoted.status, quoted.body.code, quoted.body.kind, quoted.body.own], [403, 'OWN_FUNDS_REFUSED', 'not_subwallet', []])
      const held = await shieldable()
      assert.deepEqual([held.status, held.body.code, held.body.kind, held.body.reason], [403, 'SCREENING_REFUSED', 'unscreenable', 'not_subwallet'])
    }
    assert.deepEqual(seen, [], 'the lists were not asked about it')
    assert.deepEqual(node.events, Array(6).fill('is_subwallet'), 'neither was its history read or a root asked')
    // The proxy cannot say (its query fails): transient, as any failed read; the lists are still not asked.
    broken = true
    const unknown = await node.ask(requestFor([['rune', '1']]))
    assert.deepEqual([unknown.status, unknown.body.kind, unknown.retryAfter], [503, 'screening_unavailable', '30'])
    assert.deepEqual(seen, [])
    broken = false
    // A sub-wallet of the proxy: the lists decide, as before.
    member = true
    verdict = 'flagged'
    const flagged = await node.ask(requestFor([['rune', '1']]))
    assert.deepEqual([flagged.status, flagged.body.kind], [403, 'subwallet_refused'])
    assert.deepEqual(seen, [`own_funds_subwallet:${subwallet}`])
    verdict = 'pass'
    assert.equal((await node.ask(requestFor([['rune', '1']]))).status, 200)
    assert.equal((await node.quote()).status, 200)
    assert.equal((await shieldable()).status, 200)
  } finally { await node.close() }
})

test('POST /own-funds-quote names at most 16 denominations: the first 16 in denomination order (an attestation carries no more coins); the rest is quoted once these are gone', async () => {
  assert.equal(MAX_OWN_FUNDS_COINS, 16)
  const denoms = Array.from({ length: 20 }, (_, index) => `coin${String(index).padStart(2, '0')}`)
  const reportFor = (held: string[]) => reportOf(held.map((denom, index) => reserveFunding(100 + index, 10n + BigInt(denoms.indexOf(denom)), denom)),
    Object.fromEntries(held.map(denom => [denom, 10n + BigInt(denoms.indexOf(denom))])))
  let held = denoms
  const node = await setup({ report: () => reportFor(held) })
  try {
    const quoted = await node.quote()
    assert.equal(quoted.status, 200)
    assert.deepEqual(quoted.body.own.map((item: { denom: string }) => item.denom), denoms.slice(0, 16))
    assert.deepEqual(quoted.body.own[15], { denom: 'coin15', amount: '25' })
    // Sixteen coins is what one attestation may carry, all of them granted; a denomination beyond them is still its own when asked for.
    const sixteen = denoms.slice(0, 16).map((denom, index): [string, string] => [denom, String(10 + index)])
    assert.equal((await node.ask(requestFor(sixteen))).status, 200)
    assert.equal((await node.ask(requestFor([['coin19', '29']]))).status, 200)
    // Once the first are returned (gone from the sub-wallet), the rest is quoted.
    held = denoms.slice(16)
    assert.deepEqual((await node.quote()).body.own.map((item: { denom: string }) => item.denom), denoms.slice(16))
  } finally { await node.close() }
})
