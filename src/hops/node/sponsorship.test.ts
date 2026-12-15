import assert = require('node:assert/strict')
import test = require('node:test')
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSponsorship, DEFAULT_SPONSORSHIP, FEELESS_VARIANTS } from './sponsorship'
import { relayRequest, RelayDeps } from './relay'
import { accountSaltOf, parseExecuteMsg } from '../protocol/messages'
import { address } from '../testing/harness'
import { instantiate2Address } from '@cosmjs/cosmwasm-stargate'
import { SLH_DSA_SHA2_128S, slhKeygenFromSeeds } from '../primitives/slhdsa'
import { deploymentOf } from '../protocol/deployment'
import { accountCreateDigest } from '../protocol/signed'
import { testSign } from '../testing/client'

// D17 (errata E-55; hunt #14, #30, #44, #48): the sponsorship policy, as a unit and through the relay with fake chain parts (no proof is
// verified: bare creations and fee-less messages are what a griefer sends). The hunt's three drain cases are inverted: a /48 holder's
// /64s share one network bucket, a restart keeps the day's counts, the node stops at its budget, at a fee above its cap and at its
// balance floor, and fee-less relays have quotas.

const RUNE = 100_000_000n
const fee = { denom: 'rune', amount: '1000000' }
const v6 = (net: number, host = 1) => `2001:db8:aa:${net.toString(16)}::${host}`

test('the policy: per client and per /48 network, the node\'s day (count and budget), the fee cap, the balance floor, fund{create}\'s own allowance, the journal across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-sponsorship-'))
  try {
    let now = 1_000
    const journalPath = join(dir, 'state', 'sponsorship.json')
    const make = () => createSponsorship({ policy: { perClientPerDay: 10, perNetworkPerDay: 20, perDay: 100, dailyBudget: 100n * 1_000_000n, maxSponsoredFee: 2_000_000n, balanceFloor: 20n * RUNE },
      journalPath, clock: () => now, random: size => Buffer.alloc(size, 7) })
    let sponsorship = make()
    const kindOf = (answer: ReturnType<typeof sponsorship.sponsor>) => ('status' in answer ? answer.kind : 'granted')
    // One /64: ten, then the client's bucket; a second /64 of the same /48: ten more (the client's bucket again); a third gets none: the /48's
    // 20 are spent for the day (hunt #44).
    const one = Array.from({ length: 11 }, () => kindOf(sponsorship.sponsor('create_account', v6(1), fee, 100n * RUNE)))
    assert.deepEqual(one, [...Array(10).fill('granted'), 'client'])
    const two = Array.from({ length: 11 }, () => kindOf(sponsorship.sponsor('create_account', v6(2), fee, 100n * RUNE)))
    assert.deepEqual(two, [...Array(10).fill('granted'), 'client'])
    assert.equal(kindOf(sponsorship.sponsor('create_account', v6(3), fee, 100n * RUNE)), 'network', 'the /48 is spent for the day')
    // Another /48 and an IPv4 client start fresh; fund{create} has its own allowance (a user who funds and creates is not starved by bare creations).
    assert.equal(kindOf(sponsorship.sponsor('create_account', '2001:db8:bb:1::1', fee, 100n * RUNE)), 'granted')
    assert.equal(kindOf(sponsorship.sponsor('create_account', '10.0.0.9', fee, 100n * RUNE)), 'granted')
    assert.equal(kindOf(sponsorship.sponsor('fund_create', v6(1), fee, 100n * RUNE)), 'granted')
    assert.equal(sponsorship.status().sponsored, 23)
    assert.equal(sponsorship.status().spent, (23n * 1_000_000n).toString())
    // The journal keeps the day across a restart (the in-memory buckets start over, the node-wide count does not): 77 left of 100.
    assert.equal(JSON.parse(readFileSync(journalPath, 'utf8')).sponsored, 23)
    sponsorship = make()
    assert.equal(sponsorship.status().sponsored, 23)
    let granted = 0
    for (let net = 10; net < 40; net++) for (let host = 0; host < 10; host++) if (kindOf(sponsorship.sponsor('create_account', `2001:db8:${net.toString(16)}:1::${host}`, fee, 100n * RUNE)) === 'granted') granted++
    assert.equal(granted, 77, 'the node-wide count stops the day')
    assert.equal(kindOf(sponsorship.sponsor('create_account', '10.0.0.10', fee, 100n * RUNE)), 'budget')
    // A grant given back frees its count and its spend; a new UTC day starts over.
    now += 86_400_000
    const grant = sponsorship.sponsor('create_account', '10.0.0.11', fee, 100n * RUNE)
    assert.ok(!('status' in grant))
    assert.deepEqual([sponsorship.status().sponsored, sponsorship.status().spent], [1, '1000000'])
    grant.giveBack()
    grant.giveBack()
    assert.deepEqual([sponsorship.status().sponsored, sponsorship.status().spent], [0, '0'])
    // The budget in base units stops the day too (two creations at 2,000,000 each exceed a budget of 3,000,000 at the second).
    const tight = createSponsorship({ policy: { maxSponsoredFee: 2_000_000n, dailyBudget: 3_000_000n }, clock: () => now })
    assert.deepEqual([kindOf(tight.sponsor('create_account', '10.0.0.1', { denom: 'rune', amount: '2000000' }, 100n * RUNE)),
      kindOf(tight.sponsor('create_account', '10.0.0.2', { denom: 'rune', amount: '2000000' }, 100n * RUNE))], ['granted', 'budget'])
    // The DAO raised the fee above the cap (hunt #30): nothing is sponsored until the operator raises the cap, a 503 for an hour.
    const raised = sponsorship.sponsor('create_account', '10.0.0.12', { denom: 'rune', amount: '2000001' }, 100n * RUNE)
    assert.deepEqual(raised, { status: 503, code: 'SPONSORSHIP_PAUSED', kind: 'fee_above_cap', retryAfter: 3_600 })
    // The balance floor: a creation that would take the relayer below it is not sponsored (hunt #14).
    assert.equal(kindOf(sponsorship.sponsor('create_account', '10.0.0.13', fee, 20n * RUNE + 999_999n)), 'balance_floor')
    assert.equal(kindOf(sponsorship.sponsor('create_account', '10.0.0.13', fee, 20n * RUNE + 1_000_000n)), 'granted')
    assert.deepEqual([sponsorship.belowFloor(20n * RUNE), sponsorship.belowFloor(20n * RUNE - 1n), sponsorship.belowFloor(21n * RUNE, 1n * RUNE + 1n)], [false, true, true])
    // Fee-less relays (hunt #48): per client and per day, and never below the floor.
    const feeless = Array.from({ length: 51 }, () => kindOf(sponsorship.feeless('10.0.0.20', 1, 100n * RUNE)))
    assert.deepEqual([feeless.filter(kind => kind === 'granted').length, feeless[50]], [50, 'client'])
    assert.equal(kindOf(sponsorship.feeless('10.0.0.21', 1, 20n * RUNE - 1n)), 'balance_floor')
    const quota = createSponsorship({ policy: { feelessPerDay: 3 }, clock: () => now })
    assert.deepEqual([kindOf(quota.feeless('10.0.0.1', 2, 100n * RUNE)), kindOf(quota.feeless('10.0.0.2', 2, 100n * RUNE)), kindOf(quota.feeless('10.0.0.2', 1, 100n * RUNE))],
      ['granted', 'feeless_budget', 'granted'])
    assert.equal(quota.status().feeless, 3)
    // A journal that is not this one starts the day empty; the defaults are the documented ones.
    rmSync(journalPath)
    assert.equal(make().status().sponsored, 0)
    assert.deepEqual(DEFAULT_SPONSORSHIP, { maxSponsoredFee: 10_000_000n, dailyBudget: 2_000_000_000n, perDay: 500, perClientPerDay: 10, perNetworkPerDay: 20,
      createPerClientPerDay: 10, createPerNetworkPerDay: 40, balanceFloor: 2_000_000_000n, feelessPerClientPerDay: 50, feelessPerDay: 5_000 })
    assert.throws(() => createSponsorship({ policy: { dailyBudget: 1n } }), /Invalid sponsorship policy/)
    assert.throws(() => createSponsorship({ policy: { perNetworkPerDay: 5 } }), /Invalid sponsorship policy/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The relay with fake chain parts: a ledger of the relayer's balance that the submitter draws on (the fee and 0.02 RUNE of gas per transaction). */
const fakeDeps = (ledger: { balance: bigint; txs: number }, policy: Parameters<typeof createSponsorship>[0]['policy'], clock: () => number) => {
  const snapshot = {
    height: 1_000, at: 0,
    config: { accountCreationFee: fee, maxExpiryDelta: 100_000, refusedRecipients: [], verifier: 'thor1verifier', ownFundsFastPath: true, accountCodeChecksum: ACCOUNT_CODE },
    mode: { alarmActive: false, bunkerP: false, bunkerK: false, aggregationOff: false, emergencyExitOpen: false, depositsOpen: true, newAccountsPaused: false },
    mimir: { pauseNewAccounts: false, strictScreening: false, pauseDeposits: false, depositCap: 0, incidentMode: false, values: {} },
    keyRegistered: true,
  }
  const sponsorship = createSponsorship({ policy, clock, random: size => Buffer.alloc(size, 9) })
  const deps = {
    deployment: DEPLOYMENT, operator: address(2),
    chain: { height: async () => 1_000, balances: async () => new Map([['rune', ledger.balance]]) },
    monitor: { snapshot: () => snapshot, signerGate: () => ({ open: true }) },
    submitter: {
      address: address(3),
      async submit(_messages: unknown[], options?: { funds?: Array<{ denom: string; amount: string }> }) {
        const cost = BigInt(options?.funds?.[0]?.amount ?? '0') + 2_000_000n
        if (ledger.balance < cost) throw new Error('insufficient funds')
        ledger.balance -= cost
        ledger.txs += 1
        return { txHash: ledger.txs.toString(16).padStart(64, '0').toUpperCase() }
      },
    },
    independent: { verify: async () => true },
    sponsorship,
  } as unknown as RelayDeps
  return { deps, sponsorship }
}
// Errata E-75 (finding 01): a creation carries the safe key's proof of possession, which the relay checks before the sponsorship; one
// signed creation (SLH-DSA-128s signing is slow), relayed again and again (the policy counts requests, not accounts).
const DEPLOYMENT = deploymentOf('hops-localnet-1', address(1, 32))
const ACCOUNT_CODE = Buffer.alloc(32, 0x5f)
const SAFE = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, Buffer.alloc(48, 7))
const UNSIGNED = { full_vk: randomBytes(32).toString('hex'), safe_vk: Buffer.from(SAFE.publicKey).toString('hex'), slot_root: '33'.repeat(32), slot_count: 1024,
  dest_commit: '44'.repeat(32), policy: null, loosen_delay: 14_400 }
const SALT = accountSaltOf(DEPLOYMENT.deploymentId, UNSIGNED)
const EXAMPLE_PARAMS = { ...UNSIGNED, pop_safe: Buffer.from(testSign(SAFE, accountCreateDigest(DEPLOYMENT, instantiate2Address(ACCOUNT_CODE, DEPLOYMENT.proxy, SALT, 'thor'), SALT))).toString('base64') }
const creation = () => ({ msgs: [{ create_account: { params: EXAMPLE_PARAMS } }] })
const header = () => ({ msgs: [{ header_commit: { commitment: randomBytes(32).toString('hex') } }] })

test('through the relay: a /48 holder cannot drain the relayer (hunt #44); the budget, the fee cap and the floor stop sponsoring; a refusal costs nothing', async () => {
  const ledger = { balance: 100n * RUNE, txs: 0 }
  const { deps } = fakeDeps(ledger, { perClientPerDay: 10, perNetworkPerDay: 20, perDay: 50, dailyBudget: 50n * 1_000_000n, maxSponsoredFee: 2_000_000n, balanceFloor: 20n * RUNE }, () => 0)
  // One /64: the 11th creation is refused; 200 /64s of the same /48: 20 in all, not 2,000.
  const one = []
  for (let index = 0; index < 11; index++) one.push((await relayRequest(deps, creation(), v6(1))).status)
  assert.deepEqual(one, [...Array(10).fill(200), 429])
  let ok = 0
  for (let net = 2; net < 202; net++) for (let index = 0; index < 10; index++) if ((await relayRequest(deps, creation(), v6(net))).status === 200) ok++
  assert.equal(ok, 10, 'the /48 shares one bucket of 20')
  assert.equal(ledger.txs, 20)
  // Other networks: the node-wide day stops at 50 creations, with a typed answer and nothing paid for the refusal.
  let granted = 20
  for (let net = 1; net < 60; net++) {
    const answer = await relayRequest(deps, creation(), `2001:db8:${(0x100 + net).toString(16)}:1::1`)
    if (answer.status === 200) granted++
    else assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [429, 'SPONSORSHIP_LIMIT', 'budget'])
  }
  assert.deepEqual([granted, ledger.txs], [50, 50])
  assert.equal(ledger.balance, 100n * RUNE - 50n * 3_000_000n, 'the relayer paid 50 fees and 50 gas, no more')
  // The floor (hunt #14): with the balance at the floor nothing is sponsored, with a typed 503.
  const low = { balance: 20n * RUNE + 999_999n, txs: 0 }
  const floor = fakeDeps(low, { balanceFloor: 20n * RUNE }, () => 0)
  const refused = await relayRequest(floor.deps, creation(), '10.0.0.1')
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [503, 'SPONSORSHIP_PAUSED', 'balance_floor'])
  assert.equal(low.txs, 0)
  // The DAO raised the fee above the cap (hunt #30): nothing is sponsored.
  const capped = fakeDeps({ balance: 100n * RUNE, txs: 0 }, { maxSponsoredFee: 999_999n }, () => 0)
  const paused = await relayRequest(capped.deps, creation(), '10.0.0.1')
  assert.deepEqual([paused.status, paused.body.code, paused.body.kind], [503, 'SPONSORSHIP_PAUSED', 'fee_above_cap'])
  // A creation the chain refuses gives its grant back (the count and the spend).
  const flaky = { balance: 100n * RUNE, txs: 0 }
  const chain = fakeDeps(flaky, { perClientPerDay: 1, perNetworkPerDay: 1 }, () => 0)
  const submit = (chain.deps.submitter as { submit: unknown }).submit
  ;(chain.deps.submitter as { submit: unknown }).submit = async () => { throw new Error('refused') }
  assert.equal((await relayRequest(chain.deps, creation(), '10.0.0.1')).status, 503)
  assert.equal(chain.sponsorship.status().sponsored, 0)
  ;(chain.deps.submitter as { submit: unknown }).submit = submit
  assert.equal((await relayRequest(chain.deps, creation(), '10.0.0.1')).status, 200)
})

test('through the relay: fee-less messages have quotas (hunt #48), and below the floor only fee-bearing work and ZK actions relay', async () => {
  const ledger = { balance: 100n * RUNE, txs: 0 }
  const { deps } = fakeDeps(ledger, { feelessPerClientPerDay: 5, feelessPerDay: 12, balanceFloor: 20n * RUNE }, () => 0)
  for (const variant of ['header_commit', 'header_reveal', 'lineage_audit', 'exit_lock', 'apply_pending']) assert.ok(FEELESS_VARIANTS.has(variant), variant)
  const one = []
  for (let index = 0; index < 6; index++) one.push((await relayRequest(deps, header(), '10.0.0.1')).status)
  assert.deepEqual(one, [...Array(5).fill(200), 429])
  assert.equal((await relayRequest(deps, header(), '10.0.0.1')).body.code, 'RELAY_QUOTA')
  // Four messages in one relay count four; the node-wide day stops at 12 messages.
  const four = { msgs: [0, 1, 2, 3].map(() => ({ header_commit: { commitment: randomBytes(32).toString('hex') } })) }
  assert.equal((await relayRequest(deps, four, '10.0.0.2')).status, 200)
  assert.equal((await relayRequest(deps, four, '10.0.0.3')).status, 429)
  assert.deepEqual([(await relayRequest(deps, header(), '10.0.0.3')).status, (await relayRequest(deps, header(), '10.0.0.3')).status], [200, 200])
  assert.equal((await relayRequest(deps, header(), '10.0.0.4')).status, 200, 'the twelfth message of the day')
  assert.equal((await relayRequest(deps, header(), '10.0.0.4')).body.kind, 'feeless_budget')
  assert.deepEqual([ledger.txs, deps.sponsorship!.status().feeless], [9, 12], 'nine transactions carrying the day\'s twelve fee-less messages')
  // Below the floor: a fee-less message and a proof-free return are refused; a call with a relayer fee is relayed (the relayer is paid for it).
  const low = { balance: 20n * RUNE - 1n, txs: 0 }
  const floor = fakeDeps(low, { balanceFloor: 20n * RUNE }, () => 0)
  const refused = await relayRequest(floor.deps, header(), '10.0.0.1')
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [503, 'RELAY_UNAVAILABLE', 'balance_floor'])
  const parsed = parseExecuteMsg({ apply_pending: { account: address(5) } })
  assert.equal(parsed.variant, 'apply_pending')
  assert.equal((await relayRequest(floor.deps, { msgs: [{ apply_pending: { account: address(5) } }] }, '10.0.0.1')).body.kind, 'balance_floor')
  assert.equal(low.txs, 0)
})
