import assert = require('node:assert/strict')
import test = require('node:test')
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { noRelayMetrics } from '../../v2/metrics'
import { V2ScreeningRefusedError } from '../../v2/screening/errors'
import { ScreeningDecision } from '../../v2/screening/log'
import { looksLikeMemo } from '../../v2/screening/memo'
import { sameKeyTwinsOf } from '../../v2/screening/twins'
import { parseExecuteMsg } from '../protocol/messages'
import { createHopsChainReader } from './chain'
import { RelayRefusal } from './relay'
import {
  createRelayScreen, DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS, MAX_BOND_PROVIDERS, ownerPolicyReaderOf, parseExtraList, RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM, relayScreenTargets, zeroAmountDepositsOf,
} from './relayScreen'
import { countingScreener } from '../testing/driveFixtures'
import { address } from '../testing/harness'

// D16: which addresses a relayed Strict message would pay, by message kind (the relay screen screens exactly these before gas).

const prefix = 'thor'
const reviewedAffiliates = new Set<string>()
const targetsOf = (messages: Record<string, unknown>[]) => relayScreenTargets(messages.map(message => parseExecuteMsg(message)), { prefix, reviewedAffiliates })
const SIG = Buffer.alloc(7_856).toString('base64')
const zk = { nullifiers: ['aa'.repeat(32)], root: 'bb'.repeat(32), cm_out: 'cc'.repeat(32), hc: 'dd'.repeat(32), denom: 'rune', amount: '5', relayer: null, expiry_height: 9 }
const opening = { a: 'a1'.repeat(32), g: 'a2'.repeat(32), v: 'a3'.repeat(32), rules: 'a4'.repeat(32), hd: 'a5'.repeat(32), rd: 'a6'.repeat(32), nk: 'a7'.repeat(32), hsalt: 'a8'.repeat(32) }
const note = { index: 1, rho: 'b1'.repeat(32), denom: 'rune', amount: '5' }
const account = address(40)
const callOf = (calls: unknown[]) => ({ account_call: { account, nonce: 0, key: 'full', calls, relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: SIG } })
const purposes = (found: ReturnType<typeof targetsOf>) => found.targets.map(target => `${target.purpose}:${target.chain}:${target.address}`)

test('the payees of the outflow messages: withdraw and SLOW recipients, veto and redirect homes, exit and sweep destinations', () => {
  const recipient = address(41)
  const home = address(42)
  assert.deepEqual(purposes(targetsOf([{ withdraw: { ...zk, recipient, home_only: false, fee_authorization: null } }])), [`withdraw_recipient:THOR:${recipient}`])
  assert.deepEqual(purposes(targetsOf([{ slow_request: { nullifier: 'aa'.repeat(32), root: 'bb'.repeat(32), cm_out: 'cc'.repeat(32), recipient, denom: 'rune', amount: '5',
    v: 'ee'.repeat(32), slow_class: 0, hd: 'ff'.repeat(32), relayer: null, fee_authorization: null, expiry_height: 9 } }])), [`slow_recipient:THOR:${recipient}`])
  assert.deepEqual(purposes(targetsOf([{ veto: { nullifier: 'aa'.repeat(32), action: { home: { home, hsalt: '11'.repeat(32), proof: null } }, expiry_height: 9, signature: SIG } }])),
    [`veto_home:THOR:${home}`])
  assert.deepEqual(purposes(targetsOf([{ veto: { nullifier: 'aa'.repeat(32), action: { cancel: {} }, expiry_height: 9, signature: SIG } }])), [])
  assert.deepEqual(purposes(targetsOf([{ queue_redirect_home: { id: 1, home, salt: '11'.repeat(32), proof: null } }])), [`redirect_home:THOR:${home}`])
  assert.deepEqual(purposes(targetsOf([{ exit_reveal: { to: 'home', address: home, opening, notes: [note], ancestry: [] } }])), [`exit_destination:THOR:${home}`])
  assert.deepEqual(purposes(targetsOf([{ sweep_home: { account, nonce: 0, key: 'full', to: 'home', address: home, other: '22'.repeat(32), hsalt: '33'.repeat(32), dest_salt: '44'.repeat(32),
    expiry_height: 9, signature: SIG } }])), [`sweep_destination:THOR:${home}`])
  // Nothing else names a payee: a return, a fund, a merge, a header, an audit, a lock.
  for (const message of [
    { merge: { nullifiers: ['aa'.repeat(32), 'ab'.repeat(32)], root: 'bb'.repeat(32), cm_out: 'cc'.repeat(32), hc: 'dd'.repeat(32), relayer: null, expiry_height: 9 } },
    { header_commit: { commitment: '11'.repeat(32) } },
    { exit_lock: { nullifiers: ['aa'.repeat(32)], to: null } },
    { lineage_audit: { opening, notes: [note], ancestry: [] } },
    { apply_pending: { account } },
  ]) assert.deepEqual(targetsOf([message]), { targets: [], exit: false }, Object.keys(message)[0])
  // A relay with any target is an exit (screened on the last verified snapshot at any age).
  assert.equal(targetsOf([{ withdraw: { ...zk, recipient, home_only: false, fee_authorization: null } }]).exit, true)
})

test('the payees inside a Spending account\'s calls: bank sends, contracts and the addresses their messages name, THORChain memo destinations and affiliates', () => {
  const payee = address(43)
  const contract = address(44, 32)
  const inside = address(45)
  const affiliate = address(46)
  const msg = Buffer.from(JSON.stringify({ swap: { to: inside, min_return: '1' } })).toString('base64')
  const found = targetsOf([callOf([
    { bank_send: { to_address: payee, amount: [{ denom: 'rune', amount: '1' }] } },
    { wasm_execute: { contract_addr: contract, msg, funds: [] } },
    { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: '=:BTC.BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' } },
  ])])
  assert.deepEqual(purposes(found), [
    `call_bank_recipient:THOR:${payee}`, `call_contract:THOR:${contract}`, `call_message_address:THOR:${inside}`,
    'memo_destination:BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
  ])
  assert.equal(found.exit, true)
  // An agent's call is read the same way; a reviewed affiliate is not screened.
  const agent = { agent_execute: { account, delegation_id: 0, nonce: 0, calls: [{ bank_send: { to_address: payee, amount: [{ denom: 'rune', amount: '1' }] } }], relayer_fee: null,
    fee_authorization: null, expiry_height: 9, signature: SIG } }
  assert.deepEqual(purposes(targetsOf([agent])), [`call_bank_recipient:THOR:${payee}`])
  const reviewed = relayScreenTargets([parseExecuteMsg(callOf([{ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100',
    memo: `=:THOR.RUNE:${payee}::redacted:30` } }]))], { prefix, reviewedAffiliates: new Set(['redacted:30']) })
  assert.deepEqual(purposes(reviewed), [`memo_destination:THOR:${payee}`])
  // Partner-spec §6.3 N6: a raw THORChain account as the affiliate is refused, also when it sits in the reviewed set.
  for (const listed of [new Set<string>(), new Set([affiliate])]) {
    assert.throws(() => relayScreenTargets([parseExecuteMsg(callOf([{ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false },
      amount: '100', memo: `=:THOR.RUNE:${payee}::${affiliate}:10` } }]))], { prefix, reviewedAffiliates: listed }),
    (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
  }
  // What cannot be read refuses the relay: a contract message that is no JSON, a memo of a form the node does not know, a secured exit inside a message.
  for (const call of [
    { wasm_execute: { contract_addr: contract, msg: Buffer.from('not json').toString('base64'), funds: [] } },
    { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: 'name:something' } },
    { wasm_execute: { contract_addr: contract, msg: Buffer.from(JSON.stringify({ memo: '-:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' })).toString('base64'), funds: [] } },
  ]) assert.throws(() => targetsOf([callOf([call])]), (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
})

// FU-N4 (localnet probe node-relay-screen-credit-salt-probe.log): opening a borrow position starts with the credit registry's
// `create { salt, label, tag }`, the salt a cosmwasm Binary (Rujira's `Account.credit.next.salt`, canonical base64; instantiate2 takes 1 to 64
// bytes). A random salt of 10 bytes or more read as an encoded payload, `binary`, and refused the relay as unscreenable (989 of 1,000).
test('FU-N4: a credit registry\'s create { salt } is opaque bytes (1 to 64, canonical base64): never read as an address, never unscreenable; the rest is read as before', () => {
  const contract = address(44, 32)
  const payee = address(43)
  const create = (salt: unknown, extra: Record<string, unknown> = {}) => callOf([{ wasm_execute: { contract_addr: contract,
    msg: Buffer.from(JSON.stringify({ create: { salt, label: 'btc-usdc', tag: 'single', ...extra } })).toString('base64'), funds: [] } }])
  for (const bytes of [1, 10, 11, 12, 16, 20, 32, 48, 64]) {
    for (let fill = 0; fill < 4; fill++) {
      const salt = Buffer.from(Array.from({ length: bytes }, (_, i) => (i * 97 + fill * 31 + 200) % 256)).toString('base64')
      assert.deepEqual(purposes(targetsOf([create(salt)])), [`call_contract:THOR:${contract}`], `${bytes} bytes`)
    }
  }
  // 20 or 32 bytes are an account's raw bytes in length only: a salt is not read as one (it names no payee).
  assert.deepEqual(purposes(targetsOf([create(Buffer.alloc(20, 7).toString('base64'))])), [`call_contract:THOR:${contract}`])
  // The other members are read as before: an address in the label is screened.
  assert.deepEqual(purposes(targetsOf([create(Buffer.alloc(16, 9).toString('base64'), { label: payee })])), [`call_contract:THOR:${contract}`, `call_message_address:THOR:${payee}`])
  // Not a salt (more than 64 bytes): read as any string, so binary is still refused.
  assert.throws(() => targetsOf([create(Buffer.alloc(65, 0xf1).toString('base64'))]), refusedUnscreenable)
  // Only the message's own `create`: a salt elsewhere, or under a `create` nested in another message, is read as any string.
  const nested = callOf([{ wasm_execute: { contract_addr: contract, msg: Buffer.from(JSON.stringify({ run: { create: { salt: Buffer.alloc(16, 0xf1).toString('base64') } } })).toString('base64'), funds: [] } }])
  assert.throws(() => targetsOf([nested]), refusedUnscreenable)
  const elsewhere = callOf([{ wasm_execute: { contract_addr: contract, msg: Buffer.from(JSON.stringify({ swap: { salt: Buffer.alloc(16, 0xf1).toString('base64') } })).toString('base64'), funds: [] } }])
  assert.throws(() => targetsOf([elsewhere]), refusedUnscreenable)
})

const depositOf = (memo: string, amount = '100', denom = 'rune', asset = { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }) =>
  parseExecuteMsg(callOf([{ thorchain_deposit: { denom, asset, amount, memo } }]))
const refusedUnscreenable = (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable'

test('partner-spec N6: the reviewed affiliates are name:bps pairs; no affiliate or exactly one listed pair passes, anything else is refused (in a memo and inside a contract message)', () => {
  const pairs = new Set(['rj:50', 'redacted:30'])
  const payee = address(43)
  const contract = address(44, 32)
  const run = (memo: string, reviewedAffiliates: ReadonlySet<string> = pairs) => purposes(relayScreenTargets([depositOf(memo)], { prefix, reviewedAffiliates }))
  const inMessage = (memo: string) => purposes(relayScreenTargets([parseExecuteMsg(callOf([{ wasm_execute: { contract_addr: contract,
    msg: Buffer.from(JSON.stringify({ swap: { memo } })).toString('base64'), funds: [] } }]))], { prefix, reviewedAffiliates: pairs }))
  for (const memo of [`=:THOR.RUNE:${payee}`, `=:THOR.RUNE:${payee}:0/1/0`, `=:THOR.RUNE:${payee}::rj:50`, `=:THOR.RUNE:${payee}:0/1/0:redacted:30`]) {
    assert.deepEqual(run(memo), [`memo_destination:THOR:${payee}`], memo)
    assert.deepEqual(inMessage(memo), [`call_contract:THOR:${contract}`, `memo_destination:THOR:${payee}`], memo)
  }
  for (const memo of [
    `=:THOR.RUNE:${payee}::redacted:31`, `=:THOR.RUNE:${payee}::rj:30`, `=:THOR.RUNE:${payee}::redacted`, `=:THOR.RUNE:${payee}::redacted:030`,
    `=:THOR.RUNE:${payee}::redacted/rj:30/50`, `=:THOR.RUNE:${payee}::rj/rj:50/50`, `=:THOR.RUNE:${payee}::somename:30`, `=:THOR.RUNE:${payee}::${address(46)}:30`,
    `=:THOR.RUNE:${payee}::REDACTED:30`,
  ]) {
    assert.throws(() => run(memo), refusedUnscreenable, memo)
    assert.throws(() => inMessage(memo), refusedUnscreenable, `in a message: ${memo}`)
  }
  // A bare name in the operator's list keeps the older meaning: that name at any bps (still one name, never an address).
  assert.deepEqual(run(`=:THOR.RUNE:${payee}::rj:77`, new Set(['rj'])), [`memo_destination:THOR:${payee}`])
  assert.throws(() => run(`=:THOR.RUNE:${payee}::rj/redacted:77/30`, new Set(['rj', 'redacted:30'])), refusedUnscreenable)
  // An add-liquidity memo's affiliate follows the same rule.
  assert.deepEqual(run('+:THOR.RUJI::redacted:30'), [])
  assert.throws(() => run('+:THOR.RUJI::redacted:31'), refusedUnscreenable)
})

test('open-all N4: TCY staking, RUNEPool and limit swaps are served only where the proxy\'s accounts take a zero-amount deposit (errata E-91); trade accounts stay refused', () => {
  const pairs = new Set(['rj:50', 'redacted:30'])
  const payee = address(43)
  const btc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
  const tcy = { chain: 'THOR', symbol: 'TCY', ticker: 'TCY', secured: false }
  const node = address(45)
  // Review M1: the screen that reads a bond's node first (`bondNodes`); without it a bond is refused (asserted below).
  const run = (message: ReturnType<typeof parseExecuteMsg>, zeroAmountDeposits?: boolean) =>
    purposes(relayScreenTargets([message], { prefix, reviewedAffiliates: pairs, bondNodes: true, ...(zeroAmountDeposits === undefined ? {} : { zeroAmountDeposits }) }))
  // REVIEW-node M3: TCY staking and RUNEPool again (VERIFY2 H2/M1 held them back): the own-funds replay draws their payouts on what the
  // account put in (fundingSources.ts positions; ownFunds.test.ts and mainnetShapes.test.ts assert the class own).
  const served: Array<[ReturnType<typeof parseExecuteMsg>, string[], string]> = [
    [depositOf('tcy+', '100', 'tcy', tcy), [], 'tcy+'],
    [depositOf('TCY+', '100', 'tcy', tcy), [], 'TCY+ (THORNode reads the type in any case)'],
    [depositOf('tcy-:10000', '0'), [], 'tcy-:10000'],
    [depositOf('tcy-:1', '0'), [], 'tcy-:1'],
    [depositOf('pool+'), [], 'pool+'],
    [depositOf('pool-:5000', '0'), [], 'pool-:5000'],
    [depositOf('pool-:5000:redacted:30', '0'), [], 'pool-:5000:redacted:30'],
    [depositOf(`=<:BTC.BTC:${btc}:1/0/0`), [`memo_destination:BTC:${btc}`], '=< limit swap'],
    [depositOf(`=<:THOR.RUNE:${payee}:5:rj:50`), [`memo_destination:THOR:${payee}`], '=< limit swap with a pair'],
    [depositOf('m=<:1000rune:500BTC.BTC:0', '0'), [], 'm=< cancel'],
    [depositOf('m=<:1000rune:500BTC.BTC:600', '0'), [], 'm=< change'],
    // Owner's decision of 2026-12-06: a node bond is the position bond:<node>; the node is screened, the unbond names nobody it pays.
    [depositOf(`bond:${node}`), [`memo_bond_node:THOR:${node}`], 'bond'],
    [depositOf(`BOND:${node.toUpperCase()}`), [`memo_bond_node:THOR:${node}`], 'BOND in upper case'],
    [depositOf(`unbond:${node}:100000000`, '0'), [], 'unbond part'],
    [depositOf(`UNBOND:${node}:0`, '0'), [], 'unbond all'],
  ]
  for (const [message, expected, name] of served) {
    assert.deepEqual(run(message, true), expected, name)
    // Release B's sub-wallet (or no reading of the proxy's account code yet): refused, so a stake can never be stuck.
    assert.throws(() => run(message, false), refusedUnscreenable, `off: ${name}`)
    assert.throws(() => run(message), refusedUnscreenable, `unset: ${name}`)
  }
  // Review M1: each bond comes back with its node and the account, for the screen to read the node first; without that reader (or of
  // another coin of THORChain) it is refused, and the unbond needs none.
  assert.deepEqual(relayScreenTargets([depositOf(`BOND:${node.toUpperCase()}`)], { prefix, reviewedAffiliates: pairs, zeroAmountDeposits: true, bondNodes: true }).bondNodes,
    [{ node, account }])
  assert.throws(() => relayScreenTargets([depositOf(`bond:${node}`)], { prefix, reviewedAffiliates: pairs, zeroAmountDeposits: true }), refusedUnscreenable)
  assert.throws(() => relayScreenTargets([depositOf(`bond:${node}`, '100', 'tcy', tcy)], { prefix, reviewedAffiliates: pairs, zeroAmountDeposits: true, bondNodes: true }),
    refusedUnscreenable)
  assert.deepEqual(relayScreenTargets([depositOf(`unbond:${node}:0`, '0')], { prefix, reviewedAffiliates: pairs, zeroAmountDeposits: true }), { targets: [], exit: false })
  // In a contract message they are memos too.
  assert.equal(looksLikeMemo('tcy-:10000'), true)
  assert.equal(looksLikeMemo('pool-:5000'), true)
  assert.equal(looksLikeMemo(`bond:${node}`), true)
  assert.equal(looksLikeMemo(`unbond:${node}:0`), true)
  for (const [message, name] of [
    [depositOf('tcy+:x', '100', 'tcy', tcy), 'tcy+ with a field'], [depositOf('tcy-', '0'), 'tcy- without bps'], [depositOf('tcy-:0', '0'), 'tcy-:0'],
    [depositOf('tcy-:10001', '0'), 'tcy- above 10,000'], [depositOf('tcy-:05', '0'), 'tcy- leading zero'], [depositOf(`tcy-:100:${payee}`, '0'), 'tcy- with an address'],
    [depositOf('pool+:x'), 'pool+ with a field'], [depositOf('pool-:5000:redacted:31', '0'), 'pool- other bps'], [depositOf(`pool-:5000:${payee}:30`, '0'), 'pool- raw affiliate'],
    [depositOf('pool-:5000:somename:30', '0'), 'pool- unlisted name'],
    [depositOf(`=<:BTC.BTC:${btc}::rj:51`), '=< other bps'], [depositOf('=<:BTC.BTC:somename'), '=< THORName destination'],
    [depositOf('m=<:1000rune:500BTC.BTC:0', '100'), 'm=< with coins'], [depositOf(`m=<:1000rune:${btc}:0`, '0'), 'm=< naming an address'],
    [depositOf('m=<:1000rune:500BTC.BTC', '0'), 'm=< short'], [depositOf('m=<:rune:500BTC.BTC:0', '0'), 'm=< coin without amount'],
    [depositOf('bond:somenode'), 'bond to a THORName'], [depositOf(`bond:${node}:${payee}`), 'bond naming a provider'],
    [depositOf(`bond:${node}:${payee}:2000`), 'bond with an operator fee'], [depositOf('bond:'), 'bond without a node'],
    [depositOf(`bond:${node}`, '100', 'btc', { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: false }), 'bond of a Layer-1 coin'],
    [depositOf(`unbond:${node}:100`, '100'), 'unbond with coins'], [depositOf(`unbond:${node}`, '0'), 'unbond without amount'],
    [depositOf(`unbond:${node}:100:${payee}`, '0'), 'unbond naming a provider'], [depositOf(`unbond:${node}:01`, '0'), 'unbond leading zero'],
    [depositOf('unbond:somenode:0', '0'), 'unbond of a THORName'], [depositOf(`leave:${node}`, '0'), 'leave'], [depositOf(`rebond:${node}:${payee}`, '0'), 'rebond'],
    [depositOf(`trade+:${payee}`), 'trade+'], [depositOf(`trade-:${btc}`, '0'), 'trade-'], [depositOf(`x:${payee}`), 'x:'], [depositOf(`exec:${payee}`), 'exec'],
  ] as Array<[ReturnType<typeof parseExecuteMsg>, string]>) assert.throws(() => run(message, true), refusedUnscreenable, name)
})

test('open-all N4: a swap with a DEX aggregator screens the aggregator and the target token as addresses of the out chain; a whitelist suffix or a nameless destination is refused', () => {
  const pairs = new Set(['rj:50', 'redacted:30'])
  const eth = '0x' + '11'.repeat(20)
  const aggregator = '0x' + '22'.repeat(20)
  const token = '0x' + '33'.repeat(20)
  const run = (memo: string) => purposes(relayScreenTargets([depositOf(memo)], { prefix, reviewedAffiliates: pairs }))
  assert.deepEqual(run(`=:ETH.ETH:${eth}:0/1/0:rj:50:${aggregator}:${token}:0`),
    [`memo_destination:ETH:${eth}`, `memo_aggregator:ETH:${aggregator}`, `memo_aggregator_target:ETH:${token}`])
  assert.deepEqual(run(`=:ETH.ETH:${eth}:0/1/0:::${aggregator}`), [`memo_destination:ETH:${eth}`, `memo_aggregator:ETH:${aggregator}`])
  assert.deepEqual(run(`=:ETH.ETH:${eth}:0:::${aggregator}:${token}:1e18`),
    [`memo_destination:ETH:${eth}`, `memo_aggregator:ETH:${aggregator}`, `memo_aggregator_target:ETH:${token}`])
  for (const memo of [
    `=:ETH.ETH:${eth}:0/1/0:rj:50:2e6a`, // a whitelist suffix THORNode resolves itself
    `=:ETH.ETH::0/1/0:rj:50:${aggregator}`, // no destination named
    `=:ETH.ETH:${eth}:0/1/0:rj:50:`, // an empty aggregator
    `=:ETH.ETH:${eth}:0/1/0:rj:50:${aggregator}:somename`,
    `=:ETH.ETH:${eth}:0/1/0:rj:50:${aggregator}:${token}:lots`,
    `=:ETH.ETH:${eth}:0/1/0:rj:50:${aggregator}:${token}:0:extra`,
  ]) assert.throws(() => run(memo), refusedUnscreenable, memo)
})

test('open-all N4: the node serves the zero-amount kinds while the proxy\'s account code is a known E-91 checksum (HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS adds to the default)', async () => {
  const checksums = new Set(DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS)
  assert.deepEqual([...checksums], [RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM])
  // Release C's cut of cb8f5e1 (E-91, E-98, E-128, E-135), 199,159 bytes (hops release/post-audit README); the cuts before it (494ef90f…) and
  // the E-91 step's 5aa9b41d… are not the cut.
  assert.equal(RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM, '8ac9174c0594db6eb70b0f55adc19b6773b019ac4859a9b3c5b80fa913033a03')
  assert.equal(zeroAmountDepositsOf(Buffer.from('5aa9b41df4e8904c4c3cd186c3580b3a87446a1725f10b2640856761b603dc3a', 'hex'), checksums), false)
  assert.equal(zeroAmountDepositsOf(Buffer.from('494ef90ff03ca4cb52c5c3e093581494176bcf8b644a66be804b6a9ca0c82176', 'hex'), checksums), false)
  assert.equal(zeroAmountDepositsOf(Buffer.from(RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM, 'hex'), checksums), true)
  assert.equal(zeroAmountDepositsOf(Buffer.from('e920b9ac' + '00'.repeat(28), 'hex'), checksums), false)
  assert.equal(zeroAmountDepositsOf(undefined, checksums), false)
  let accountCode: 'c' | 'b' = 'b'
  const clean = countingScreener()
  const screen = createRelayScreen({ screener: clean.screener, prefix, reviewedAffiliates: ['rj:50', 'redacted:30'],
    zeroAmountDeposits: () => accountCode === 'c' })
  const stake = [depositOf('pool+')]
  const cancel = [depositOf('m=<:1000rune:500BTC.BTC:0', '0')]
  for (const messages of [stake, cancel]) await assert.rejects(screen(messages), (error: unknown) => error instanceof RelayRefusal && error.answer.status === 403)
  accountCode = 'c'
  await screen(stake)
  await screen(cancel)
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /zeroAmountAccountChecksums: config\.zeroAmountAccountChecksums/)
  const service = readFileSync(join(__dirname, 'service.ts'), 'utf8')
  assert.match(service, /zeroAmountDeposits: \(\) => zeroAmountDepositsOf\(monitor\.snapshot\(\)\?\.config\.accountCodeChecksum, zeroAmountChecksums\)/)
})

// REVIEW1-node, errata E-98: a synth (`btc/btc`) lives on THORChain: its swap's destination is screened as any other, and a secured
// asset's exit (`secure-:ADDR`) names no address of it (THORNode would refund it), so the screen cannot read it.
test('errata E-98: a synth\'s swap destination is screened; a secure- exit of a synth is refused as unreadable (it has no chain of its own)', () => {
  const btc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
  const synth = { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: false, synth: true }
  const deposit = (memo: string, asset: Record<string, unknown>, denom: string) => callOf([{ thorchain_deposit: { denom, asset, amount: '5', memo } }])
  assert.deepEqual(purposes(targetsOf([deposit(`=:BTC.BTC:${btc}`, synth, 'btc/btc')])), [`memo_destination:BTC:${btc}`])
  assert.throws(() => targetsOf([deposit(`secure-:${btc}`, synth, 'btc/btc')]), (error: unknown) => error instanceof V2ScreeningRefusedError && error.kind === 'unscreenable')
  // The secured coin's own exit is screened as before.
  assert.deepEqual(purposes(targetsOf([deposit(`secure-:${btc}`, { ...synth, secured: true, synth: false }, 'btc-btc')])), [`secured_exit_l1:BTC:${btc}`])
})

test('a swap routed over USDT is relayed though the risk list names USDT\'s own contract; a payment to that contract stays refused', async () => {
  const usdt = '0xdac17f958d2ee523a2206206994597c13d831ec7'
  const router = address(60, 32)
  const pools = [61, 62, 63, 64, 65].map(seed => address(seed, 32))
  const flagging = countingScreener({ inSnapshot: [usdt] })
  const screen = createRelayScreen({ prefix, screener: flagging.screener })
  const relay = (msg: unknown) => screen([parseExecuteMsg(callOf([{ wasm_execute: { contract_addr: router, msg: Buffer.from(JSON.stringify(msg)).toString('base64'),
    funds: [{ denom: 'sol-sol', amount: '93029' }] } }]))])
  // The route of SOL to bRUNE as the router's API gives it (mainnet, 2026-12-22).
  const swap = { swap: {
    stages: [
      { address: pools[0], denom: 'rune' }, { address: pools[1], denom: 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' }, { address: pools[2], denom: 'eth-eth' },
      { address: pools[3], denom: `eth-usdt-${usdt}` }, { address: pools[4], denom: 'sol-sol' },
    ],
    min_return: { denom: 'x/brune', amount: '11804431' }, affiliate_code: 'rujira',
  } }
  await relay(swap)
  const flagged = (error: unknown) => error instanceof RelayRefusal && error.answer.body.code === 'RECIPIENT_REFUSED' && error.answer.body.kind === 'flagged'
  await assert.rejects(relay({ swap: { ...swap.swap, recipient: usdt } }), flagged)
  await assert.rejects(relay({ swap: { ...swap.swap, memo: `=:ETH.USDT:${usdt}:1/1/0` } }), flagged)
})

test('the operator\'s extra list: CHAIN:address strings, bounded, nothing else', () => {
  assert.deepEqual([...parseExtraList(JSON.stringify(['THOR:thor1abc', 'BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq']))], ['THOR:thor1abc', 'BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'])
  for (const text of ['{', '{}', '["thor1abc"]', '[1]', '["thor:x"]']) assert.throws(() => parseExtraList(text), /HOPS_RELAY_SCREEN_EXTRA_LIST/, text)
})

// Stage B (the driven exit): the look into the node's own lists (`screen.local`), for a message that is not about to be sent.
test('screen.local looks the payees up in the node\'s own lists only: the operator\'s list, the local snapshot and the recent flags (the same key\'s other encodings too), and writes a line only for a flag', async () => {
  const recipient = address(41)
  const withdraw = (to: string) => [parseExecuteMsg({ withdraw: { ...zk, recipient: to, home_only: true, fee_authorization: null } })]
  const refusedAs = (kind: string) => (error: unknown) => error instanceof RelayRefusal && error.answer.status === 403 && error.answer.body.code === 'RECIPIENT_REFUSED' && error.answer.body.kind === kind
  const operatorLines: ScreeningDecision[] = []
  // A clean address: nothing asked online, nothing written, by the screener or for the operator's list.
  const clean = countingScreener()
  const screen = createRelayScreen({ screener: clean.screener, prefix, extraList: new Set([`THOR:${address(47)}`]), record: decision => operatorLines.push(decision) })
  assert.equal(await screen.local!(withdraw(recipient)), 'clean')
  assert.equal(await screen.local!([parseExecuteMsg({ header_commit: { commitment: '11'.repeat(32) } })]), 'clean', 'a message that pays nobody')
  assert.deepEqual([clean.asked, clean.record, operatorLines], [[], [], []])
  // The operator's own list: refused, with the operator's line.
  await assert.rejects(screen.local!(withdraw(address(47))), refusedAs('listed'))
  assert.deepEqual([operatorLines.map(decision => [decision.address, decision.result, decision.basis]), clean.asked, clean.record], [[[address(47), 'flagged', 'operator_list']], [], []])
  // The local snapshot flags the address itself, or the same key under another chain's encoding (here: its Cosmos Hub form).
  const twin = sameKeyTwinsOf(recipient, 'THOR').find(candidate => candidate.chain === 'GAIA')!
  for (const listed of [recipient, twin.address]) {
    const found = countingScreener({ inSnapshot: [listed], chains: ['GAIA'] })
    await assert.rejects(createRelayScreen({ screener: found.screener, prefix }).local!(withdraw(recipient)), refusedAs('flagged'))
    assert.deepEqual([found.asked, found.record.map(decision => [decision.address, decision.result, decision.basis])], [[], [[listed, 'flagged', 'ozone_snapshot']]])
  }
  // A flag Ozone returned online within the last day counts though the snapshot does not have it yet; the look itself asks nothing.
  const recent = countingScreener({ onlineOnly: [recipient] })
  await assert.rejects(recent.screener.screen([{ address: recipient, chain: 'THOR', purpose: 'withdraw_recipient' }], { exit: true }))
  const before = { asked: recent.asked.length, record: recent.record.length }
  await assert.rejects(createRelayScreen({ screener: recent.screener, prefix }).local!(withdraw(recipient)), refusedAs('flagged'))
  assert.deepEqual([recent.asked.length - before.asked, recent.record.slice(before.record).map(decision => decision.basis)], [0, ['recent_ozone']])
  // No local list at all: no verdict, nothing asked, nothing written. And a screener without the look (another implementation) likewise.
  const none = countingScreener({ noSnapshot: true })
  assert.equal(await createRelayScreen({ screener: none.screener, prefix }).local!(withdraw(recipient)), 'no_list')
  assert.deepEqual([none.asked, none.record], [[], []])
  const { localFlags: _dropped, ...without } = clean.screener
  assert.equal(await createRelayScreen({ screener: without, prefix }).local!(withdraw(recipient)), 'no_list')
  // A payee the node cannot read is refused as the screen refuses it.
  await assert.rejects(screen.local!([{ variant: 'account_call', canonical: {}, body: { calls: 'none' } } as unknown as ReturnType<typeof parseExecuteMsg>]), refusedAs('unscreenable'))
})

// NODE STEP 3 (review H3, errata E-106): a RUNE add with no paired address to a Layer-1 pool, in any spelling. Release B: refused (a stranger can
// stage the asset side under the account). Release C (the proxy's feature check): relayed once THORNode's record of the account in that pool
// pairs nobody, read right before the send as the release C proxy reads it; anything else about it is refused.
test('NODE STEP 3: an unpaired RUNE add to a Layer-1 pool is refused on release B and relayed on release C once the account\'s record there pairs nobody', async () => {
  const pairs = ['rj:50', 'redacted:30']
  const btc = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
  let release: 'b' | 'c' | 'down' = 'b'
  let reading: 'clean' | 'paired' | 'no_pool' | 'down' = 'clean'
  const asked: string[] = []
  const counted: string[] = []
  const clean = countingScreener()
  const screen = createRelayScreen({ screener: clean.screener, prefix, reviewedAffiliates: pairs,
    metrics: { ...noRelayMetrics, count: (name: string) => { counted.push(name) } },
    liquidityAdds: {
      releaseC: async () => { if (release === 'down') throw new Error('rpc down'); return release === 'c' },
      record: async (pool, owner) => { asked.push(`${pool}|${owner}`); if (reading === 'down') throw new Error('rpc down'); return reading },
      // G7 review 2: these adds are signed with the full key of an account whose owner policy takes THORChain actions to the account itself.
      ownerPolicy: async () => 'to_self',
    } })
  const answer = (error: unknown) => error instanceof RelayRefusal ? `${error.answer.status}:${(error.answer.body as Record<string, unknown>).kind}` : String(error)
  const outcome = async (messages: ReturnType<typeof parseExecuteMsg>[]) => { try { await screen(messages); return 'relayed' } catch (error) { return answer(error) } }
  const adds: Array<[string, string]> = [
    ['+:BTC.BTC', 'BTC.BTC'], ['+:BTC.BTC:', 'BTC.BTC'], ['ADD:btc.btc', 'BTC.BTC'], ['add:ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'],
    // The secured spelling: THORNode adds it to the Layer-1 pool, the same record (handler_add_liquidity.go `asset.GetLayer1Asset()`).
    ['+:BTC-BTC', 'BTC.BTC'], ['+:BTC-BTC:::', 'BTC.BTC'], ['+:ETH-USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48'],
    // A listed affiliate pair is screened as with any add.
    ['+:BTC.BTC::redacted:30', 'BTC.BTC'],
  ]
  // Release B: refused as before, nothing read.
  for (const [memo] of adds) assert.equal(await outcome([depositOf(memo)]), '403:unscreenable', `B: ${memo}`)
  assert.deepEqual(asked, [])
  // Release C: the record of the pool THORNode adds to, under the account.
  release = 'c'
  for (const [memo, pool] of adds) {
    asked.length = 0
    assert.equal(await outcome([depositOf(memo)]), 'relayed', `C: ${memo}`)
    assert.deepEqual(asked, [`${pool}|${account}`], memo)
  }
  assert.ok(counted.includes('hops.relay.screen.liquidity.clean'))
  // A record that pairs another address or holds a pending asset; a pool THORNode would not keep the add in.
  reading = 'paired'
  assert.equal(await outcome([depositOf('+:BTC.BTC')]), '403:liquidity_paired')
  reading = 'no_pool'
  assert.equal(await outcome([depositOf('+:BTC-BTC')]), '403:liquidity_pool')
  // A failed read, of the record or of the proxy's release, is no answer: 503, ask another node.
  reading = 'down'
  assert.equal(await outcome([depositOf('+:BTC.BTC')]), '503:liquidity_record_unavailable')
  reading = 'clean'
  release = 'down'
  assert.equal(await outcome([depositOf('+:BTC.BTC')]), '503:liquidity_record_unavailable')
  release = 'c'
  // Still refused on release C: an add of another coin or of no RUNE (the proxy's own check takes RUNE above 0 only), a short code (the
  // node names the record exactly), an unpaired add inside a contract message (not the account's own deposit), more records than one
  // relay may read.
  const secured = { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: true }
  asked.length = 0
  assert.equal(await outcome([depositOf('+:BTC-BTC', '100', 'btc-btc', secured)]), '403:unscreenable')
  assert.equal(await outcome([depositOf('+:BTC.BTC', '0')]), '403:unscreenable')
  assert.equal(await outcome([depositOf('+:b')]), '403:unscreenable')
  const contract = address(44, 32)
  const inner = Buffer.from(JSON.stringify({ deposit: { memo: '+:BTC.BTC' } })).toString('base64')
  assert.equal(await outcome([parseExecuteMsg(callOf([{ wasm_execute: { contract_addr: contract, msg: inner, funds: [] } }]))]), '403:unscreenable')
  const many = parseExecuteMsg(callOf(['BTC.BTC', 'ETH.ETH', 'LTC.LTC', 'DOGE.DOGE', 'BCH.BCH'].map(pool =>
    ({ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: `+:${pool}` } }))))
  assert.equal(await outcome([many]), '403:unscreenable')
  assert.deepEqual(asked, [])
  // The same pool twice in one relay is read once.
  const twice = parseExecuteMsg(callOf(['+:BTC.BTC', '+:BTC-BTC'].map(memo =>
    ({ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo } }))))
  assert.equal(await outcome([twice]), 'relayed')
  assert.deepEqual(asked, [`BTC.BTC|${account}`])
  // A paired add is screened as before and reads nothing; a THORChain pool (THORNode keys a native add by its sender) needs no record.
  asked.length = 0
  assert.equal(await outcome([depositOf(`+:BTC.BTC:${btc}`)]), 'relayed')
  assert.equal(await outcome([depositOf('+:THOR.TCY')]), 'relayed')
  assert.deepEqual(asked, [])
  // screen.local (a driver package's hand-over) reads nothing online: the unpaired add stays refused there.
  await assert.rejects(screen.local!([depositOf('+:BTC.BTC')]), (error: unknown) => answer(error) === '403:unscreenable')
  // A screen without the record reader (no RPC wired) refuses it on any release.
  const without = createRelayScreen({ screener: clean.screener, prefix, reviewedAffiliates: pairs })
  await assert.rejects(without([depositOf('+:BTC.BTC')]), (error: unknown) => answer(error) === '403:unscreenable')
  // The wiring: the service passes the reader with the proxy's release C probe; main reads the record on the node's RPC.
  const service = readFileSync(join(__dirname, 'service.ts'), 'utf8')
  assert.match(service, /params\.liquidityRecord && params\.chain\.admitsOwnReturns \? \{ liquidityAdds: \{ releaseC: \(\) => params\.chain\.admitsOwnReturns!\(\), record: params\.liquidityRecord,\s+ownerPolicy: ownerPolicyReaderOf\(params\.chain\) \} \}/)
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /liquidityRecord: thornodeLiquidityRecord\(config\.rpc\)/)
})

// G7 review 2: the release C proxy reads the account's record in the add's own transaction (errata E-106's `add_stays_with_account`) only
// where it evaluates a policy: an agent's delegation always, the account's full key only under an owner policy, which takes a RUNE add with
// no paired address only when it allows THORChain actions to the account itself (`to_self`, code 2). The full key without such a policy is
// bound by no rule there, so the relaying node's own read would be the only guard, and the node that holds the signed call is the one party
// that can stage a side between its read and the block. Such an add is refused as on release B; with the policy or by an agent it is relayed
// after the node's read, as before. The safe key takes no THORChain deposit at all (the proxy's `check_closes`).
test('G7 review 2: on release C an unpaired RUNE add is relayed only where the proxy reads the record itself: an agent\'s call, or the full key under an owner policy `to_self`', async () => {
  const counted: string[] = []
  const asked: string[] = []
  const policies: string[] = []
  let policy: string | undefined | 'down'
  const screen = createRelayScreen({ screener: countingScreener().screener, prefix, reviewedAffiliates: ['redacted:30'],
    metrics: { ...noRelayMetrics, count: (name: string) => { counted.push(name) } },
    liquidityAdds: {
      releaseC: async () => true,
      record: async (pool, owner) => { asked.push(`${pool}|${owner}`); return 'clean' },
      ownerPolicy: async owner => { policies.push(owner); if (policy === 'down') throw new Error('rpc down'); return policy },
    } })
  const answer = (error: unknown) => error instanceof RelayRefusal ? `${error.answer.status}:${(error.answer.body as Record<string, unknown>).kind}` : String(error)
  const outcome = async (messages: ReturnType<typeof parseExecuteMsg>[]) => { try { await screen(messages); return 'relayed' } catch (error) { return answer(error) } }
  const add = (memo = '+:BTC.BTC') => ({ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo } })
  const full = (memo?: string) => parseExecuteMsg(callOf([add(memo)]))
  const safe = parseExecuteMsg({ account_call: { ...callOf([add()]).account_call, key: 'safe' } })
  const agent = (memo?: string) => parseExecuteMsg({ agent_execute: { account, delegation_id: 1, nonce: 0, calls: [add(memo)], relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: SIG } })
  // The full key with no owner policy, or one that does not take the add: refused, though the record is clean; the record is not even read.
  for (const held of [undefined, 'deny', 'swap_to_self']) {
    policy = held
    asked.length = 0
    for (const memo of ['+:BTC.BTC', '+:ETH-ETH', 'ADD:btc.btc']) assert.equal(await outcome([full(memo)]), '403:unscreenable', `full key, owner policy ${held}: ${memo}`)
    assert.deepEqual(asked, [])
  }
  assert.ok(counted.includes('hops.relay.screen.liquidity.unchecked'))
  assert.ok(!counted.includes('hops.relay.screen.liquidity.clean'))
  // Under an owner policy `to_self`: the proxy reads the record in the add's own transaction; the node reads it first as well and relays.
  policy = 'to_self'
  assert.equal(await outcome([full()]), 'relayed')
  assert.deepEqual([asked, policies.at(-1)], [[`BTC.BTC|${account}`], account])
  // The account's record cannot be read: no answer, as for the liquidity record.
  policy = 'down'
  assert.equal(await outcome([full()]), '503:liquidity_record_unavailable')
  // An agent's call: the proxy evaluates its delegation's policy every time (it refuses the add unless that policy is `to_self`, and then reads
  // the record), so no owner policy is asked for.
  policy = undefined
  policies.length = 0
  asked.length = 0
  assert.equal(await outcome([agent()]), 'relayed')
  assert.deepEqual([asked, policies], [[`BTC.BTC|${account}`], []])
  // The safe key: refused, nothing read, under any owner policy (the proxy takes no THORChain deposit from it, `check_closes`). And one relay
  // that holds an agent's add and a full-key add without a policy: refused whole.
  asked.length = 0
  policies.length = 0
  for (const held of [undefined, 'to_self']) {
    policy = held
    assert.equal(await outcome([safe]), '403:unscreenable', `safe key, owner policy ${held}`)
  }
  assert.deepEqual(policies, [], 'no owner policy is read for the safe key')
  policy = undefined
  assert.equal(await outcome([agent(), full('+:ETH.ETH')]), '403:unscreenable')
  assert.deepEqual(asked, [])
  // A paired add names its address and needs neither read, under any key.
  asked.length = 0
  policies.length = 0
  assert.equal(await outcome([full('+:BTC.BTC:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq')]), 'relayed')
  assert.deepEqual([asked, policies], [[], []])
  // A screen wired without the owner policy reader takes no full-key add.
  const without = createRelayScreen({ screener: countingScreener().screener, prefix,
    liquidityAdds: { releaseC: async () => true, record: async () => 'clean' } })
  await assert.rejects(without([full()]), (error: unknown) => answer(error) === '403:unscreenable')
  assert.equal(await (async () => { try { await without([agent()]); return 'relayed' } catch (error) { return answer(error) } })(), 'relayed')
})

// G7 review 3: the owner policy the proxy evaluates for a full-key add is the one in force when the add lands. The proxy's `account {}` answer is
// the stored record (query.rs, a plain load), while the add's own transaction first applies every change of the account that is due
// (`load_account`, `apply_due`). A `disable_owner_policy` the full key filed (a loosening: it waits the loosen delay) therefore still shows as
// `to_self` once it is due, until the account's next message; in the add's transaction it leaves no policy, `policy::evaluate` is skipped, and
// no liquidity record is read there. So the node takes the rule in force in every block up to the call's expiry: the record's, unless a
// change that can touch it comes due by then. It reads the waiting changes first and the record second, through the real chain reader.
test('G7 review 3: a full-key unpaired RUNE add under `to_self` is refused while a change of the owner policy comes due by the call\'s expiry; the proxy would apply it in the add\'s transaction', async () => {
  const HEIGHT = 5_000
  const EXPIRY = HEIGHT + 100
  const policyOf = (thor: string) => ({ policy: { send: [], trade: [], allow: { bank: [], wasm: [], thor }, max_relayer_fee: null }, levels: [] })
  const record = { full_vk: '11'.repeat(32), safe_vk: '22'.repeat(32), slot_root: '33'.repeat(32), slot_count: 1024, dest_commit: '44'.repeat(32), nonce: 0, created: 5,
    owner_policy: policyOf('to_self') as unknown }
  let pending: unknown = { pending: [] }
  let pendingDown = false
  const asked: string[] = []
  const chain = createHopsChainReader({ proxy: 'thor1proxy', height: async () => HEIGHT, balancesAt: async () => new Map(), queryAt: async () => null,
    query: async (_contract, message) => {
      const kind = Object.keys(message)[0]
      asked.push(kind)
      if (kind === 'account') return { address: account, account: record }
      if (kind === 'pending_changes') { if (pendingDown) throw new Error('rpc down'); return pending }
      throw new Error(`unexpected query ${kind}`)
    } })
  const counted: string[] = []
  const reads: string[] = []
  const screen = createRelayScreen({ screener: countingScreener().screener, prefix, reviewedAffiliates: ['redacted:30'],
    metrics: { ...noRelayMetrics, count: (name: string) => { counted.push(name) } },
    liquidityAdds: { releaseC: async () => true, record: async (pool, owner) => { reads.push(`${pool}|${owner}`); return 'clean' }, ownerPolicy: ownerPolicyReaderOf(chain) } })
  const answer = (error: unknown) => error instanceof RelayRefusal ? `${error.answer.status}:${(error.answer.body as Record<string, unknown>).kind}` : String(error)
  const outcome = async (messages: ReturnType<typeof parseExecuteMsg>[]) => { try { await screen(messages); return 'relayed' } catch (error) { return answer(error) } }
  const add = { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: '+:BTC.BTC' } }
  const full = (expiry = EXPIRY) => parseExecuteMsg({ account_call: { ...callOf([add]).account_call, expiry_height: expiry } })
  const agent = parseExecuteMsg({ agent_execute: { account, delegation_id: 1, nonce: 0, calls: [add], relayer_fee: null, fee_authorization: null, expiry_height: EXPIRY, signature: SIG } })
  const waiting = (...changes: Array<[number, unknown[]]>) => { pending = { pending: changes.map(([effective, ops], id) => ({ id, ops, created: HEIGHT - 20_000, effective_height: effective })) } }
  const disable = { disable_owner_policy: {} }
  const fresh = () => { asked.length = 0; reads.length = 0; counted.length = 0 }
  // The finding's case: a disable already due, not yet applied (the record still says `to_self`): refused, unchecked, no record read. And one
  // that comes due before the call's expiry, as the call may land in any block up to it.
  for (const effective of [HEIGHT - 10, HEIGHT, HEIGHT + 1, EXPIRY]) {
    waiting([effective, [disable]])
    fresh()
    assert.equal(await outcome([full()]), '403:unscreenable', `a disable due at ${effective}, the call expiring at ${EXPIRY}`)
    assert.deepEqual([reads, counted.includes('hops.relay.screen.liquidity.unchecked'), counted.includes('hops.relay.screen.liquidity.clean')], [[], true, false])
  }
  // Nothing waiting: relayed under `to_self`, the waiting changes read before the record.
  waiting()
  fresh()
  assert.equal(await outcome([full()]), 'relayed')
  assert.deepEqual([asked, reads], [['pending_changes', 'account'], [`BTC.BTC|${account}`]])
  // Due only after the call's expiry: the call cannot land then, so the rule holds for it.
  waiting([EXPIRY + 1, [disable]])
  fresh()
  assert.equal(await outcome([full()]), 'relayed')
  // The relay's latest expiry of the account's adds counts: one call before the change and one after it is refused whole.
  assert.equal(await outcome([full(EXPIRY - 50), full(EXPIRY + 1)]), '403:unscreenable')
  assert.equal(await outcome([full(EXPIRY - 50), full(EXPIRY)]), 'relayed')
  // Every change that can remove, replace or change the `thor` rule, alone or beside other operations, and any operation this node does not read.
  const touching: unknown[][] = [
    [{ enable_owner_policy: { policy: policyOf('to_self').policy } }],
    [{ add_allow: { target: { owner: {} }, entry: { thor: { thor: 'deny' } } } }],
    [{ remove_allow: { target: { owner: {} }, entry: { thor: { thor: 'to_self' } } } }],
    [{ set_bucket: { target: { owner: {} }, class: 'trade', bucket: { denom: 'rune', capacity: '1', refill_per_block: '1' } } }, disable],
    [{ add_allow: { target: { owner: {} }, entry: { other: {} } } }],
    [{ add_allow: { target: { someone: {} }, entry: { bank: { address: account } } } }],
    [{ new_operation: {} }],
    ['disable_owner_policy'],
  ]
  for (const ops of touching) {
    waiting([HEIGHT + 10, ops])
    assert.equal(await outcome([full()]), '403:unscreenable', JSON.stringify(ops))
  }
  // Changes that leave the owner policy's `thor` rule as it is: relayed.
  const untouched: unknown[][] = [
    [{ add_allow: { target: { owner: {} }, entry: { bank: { address: account } } } }],
    [{ add_allow: { target: { owner: {} }, entry: { wasm: { contract: account, msgs: [], funds: [] } } } }],
    [{ add_allow: { target: { delegation: { id: 1 } }, entry: { thor: { thor: 'deny' } } } }],
    [{ remove_allow: { target: { delegation: { id: 1 } }, entry: { thor: { thor: 'to_self' } } } }],
    [{ set_bucket: { target: { owner: {} }, class: 'send', bucket: { denom: 'rune', capacity: '1', refill_per_block: '1' } } }],
    [{ remove_bucket: { target: { owner: {} }, class: 'send', denom: 'rune' } }, { set_max_relayer_fee: { target: { owner: {} }, fee: null } }],
    [{ add_delegation: { agent_vk: '55'.repeat(32), policy: policyOf('to_self').policy, expiry_height: HEIGHT + 1_000, can_return: false } }],
    [{ set_delegation_expiry: { delegation_id: 1, expiry_height: HEIGHT } }, { set_can_return: { delegation_id: 1, can_return: true } }],
    [{ revoke_delegation: { delegation_id: 1 } }, { freeze_agents: {} }, { set_loosen_delay: { blocks: 43_200 } }, { set_bunker_opt_out: { opt_out: true } }],
    [{ set_full_key: { full_vk: '66'.repeat(32) } }],
  ]
  for (const ops of untouched) {
    waiting([HEIGHT - 10, ops])
    assert.equal(await outcome([full()]), 'relayed', JSON.stringify(ops))
  }
  // Two waiting changes: one that leaves the rule and one that touches it, due by the expiry: refused.
  waiting([HEIGHT - 10, untouched[0]], [EXPIRY, [disable]])
  assert.equal(await outcome([full()]), '403:unscreenable')
  // No reading of the waiting changes is no answer: 503, ask another node; an answer this node cannot read likewise.
  waiting()
  pendingDown = true
  fresh()
  assert.equal(await outcome([full()]), '503:liquidity_record_unavailable')
  assert.deepEqual(asked, ['pending_changes'])
  pendingDown = false
  for (const broken of [{ pending: 'none' }, { pending: [{ id: 0, ops: 'disable', effective_height: 1 }] }, { pending: [{ id: -1, ops: [], effective_height: 1 }] }, null]) {
    pending = broken
    assert.equal(await outcome([full()]), '503:liquidity_record_unavailable', JSON.stringify(broken))
  }
  // A held relay is screened again right before its send (service.ts) and reads the changes again: taken at intake, refused at the send once
  // a change due by its expiry waits.
  waiting()
  assert.equal(await outcome([full()]), 'relayed')
  waiting([HEIGHT + 50, [disable]])
  assert.equal(await outcome([full()]), '403:unscreenable')
  // Without any owner policy on record, or another rule: refused as before (G7 review 2), whatever waits.
  waiting()
  record.owner_policy = null
  assert.equal(await outcome([full()]), '403:unscreenable')
  record.owner_policy = policyOf('swap_to_self')
  assert.equal(await outcome([full()]), '403:unscreenable')
  // An agent's add: the proxy evaluates the delegation's policy every time; no owner policy or waiting change is read for it.
  record.owner_policy = policyOf('to_self')
  waiting([HEIGHT - 10, [disable]])
  fresh()
  assert.equal(await outcome([agent]), 'relayed')
  assert.deepEqual(asked, [])
  // A chain reader without the waiting changes gives no rule: no full-key add.
  const { pendingOwnerPolicyChanges: _left, ...older } = chain
  waiting()
  assert.equal(await ownerPolicyReaderOf(older)(account, EXPIRY), undefined)
  assert.equal(await ownerPolicyReaderOf(chain)(account, EXPIRY), 'to_self')
})

// Review M1 (node bonds): a Spending account's `bond:<node>` is relayed only once THORNode's record of the node shows it exists, lists the
// account as a bond provider and is not operated by it. A bond to a node THORNode holds none of creates it with the account as operator, and
// THORNode credits the RUNE to a provider record an earlier node of that address left behind (review H1, handler_bond.go); a bond the operator
// did not whitelist is refused by THORNode. Read right before each send (a held relay is screened again), as the liquidity record is.
test('review M1: a node bond is relayed only where the node exists, lists the account as a provider and is not its own; a failed read is 503, no reader refuses', async () => {
  const pairs = ['rj:50', 'redacted:30']
  const node = address(45)
  const operator = address(46)
  const other = address(47)
  let record: { status: string; operator: string; providers: string[] } | undefined | 'down' = { status: 'Active', operator, providers: [operator, account] }
  let zeroAmount = true
  const asked: string[] = []
  const counted: string[] = []
  const clean = countingScreener()
  const screen = createRelayScreen({ screener: clean.screener, prefix, reviewedAffiliates: pairs, zeroAmountDeposits: () => zeroAmount,
    metrics: { ...noRelayMetrics, count: (name: string) => { counted.push(name) } },
    bondNodes: async read => { asked.push(read); if (record === 'down') throw new Error('rpc down'); return record } })
  const answer = (error: unknown) => error instanceof RelayRefusal ? `${error.answer.status}:${(error.answer.body as Record<string, unknown>).kind}` : String(error)
  const outcome = async (messages: ReturnType<typeof parseExecuteMsg>[]) => { try { await screen(messages); return 'relayed' } catch (error) { return answer(error) } }
  // A provider's bond at a node that lists it: relayed, the node read once and screened as the bond's target.
  assert.equal(await outcome([depositOf(`bond:${node}`)]), 'relayed')
  assert.deepEqual(asked, [node])
  assert.ok(counted.includes('hops.relay.screen.bond.checked'))
  for (const status of ['Standby', 'Ready', 'Whitelisted']) {
    record = { status, operator, providers: [account] }
    assert.equal(await outcome([depositOf(`bond:${node}`)]), 'relayed', status)
  }
  // Review H1's path: THORNode holds no node there (status Unknown, the left-behind record naming the account or not), or refused the address.
  for (const [left, name] of [[{ status: 'Unknown', operator: '', providers: [account] }, 'stale record naming the account'],
    [{ status: 'Unknown', operator: '', providers: [other] }, 'stale record'], [{ status: '', operator: '', providers: [] }, 'no status'], [undefined, 'refused']] as const) {
    record = left === undefined ? undefined : { ...left, providers: [...left.providers] }
    assert.equal(await outcome([depositOf(`bond:${node}`)]), '403:bond_node_unknown', name)
  }
  // The account operates the node (its BondAddress): not a provider's bond.
  record = { status: 'Active', operator: account, providers: [account] }
  assert.equal(await outcome([depositOf(`bond:${node}`)]), '403:bond_node_operator')
  // The operator has not whitelisted the account.
  record = { status: 'Active', operator, providers: [operator, other] }
  assert.equal(await outcome([depositOf(`bond:${node}`)]), '403:bond_node_not_provider')
  assert.ok(['unknown', 'operator', 'not_provider'].every(reason => counted.includes(`hops.relay.screen.bond.${reason}`)))
  // A failed read is no answer: 503, ask another node.
  record = 'down'
  assert.equal(await outcome([depositOf(`bond:${node}`)]), '503:bond_node_unavailable')
  assert.ok(counted.includes('hops.relay.screen.bond.unavailable'))
  record = { status: 'Active', operator, providers: [account] }
  // The same node twice in one relay is read once; more nodes than one relay may read, refused unread.
  asked.length = 0
  const rune = { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }
  const twice = parseExecuteMsg(callOf([`bond:${node}`, `BOND:${node.toUpperCase()}`].map(memo => ({ thorchain_deposit: { denom: 'rune', asset: rune, amount: '100', memo } }))))
  assert.equal(await outcome([twice]), 'relayed')
  assert.deepEqual(asked, [node])
  asked.length = 0
  const many = parseExecuteMsg(callOf([45, 46, 47, 48, 49].map(seed => ({ thorchain_deposit: { denom: 'rune', asset: rune, amount: '100', memo: `bond:${address(seed)}` } }))))
  assert.equal(await outcome([many]), '403:unscreenable')
  assert.deepEqual(asked, [])
  // Still refused, unread: a bond inside a contract message (not the account's own deposit), under release B's account code, through
  // screen.local; the unbond reads nothing.
  const inner = Buffer.from(JSON.stringify({ deposit: { memo: `bond:${node}` } })).toString('base64')
  assert.equal(await outcome([parseExecuteMsg(callOf([{ wasm_execute: { contract_addr: address(44, 32), msg: inner, funds: [] } }]))]), '403:unscreenable')
  zeroAmount = false
  assert.equal(await outcome([depositOf(`bond:${node}`)]), '403:unscreenable')
  zeroAmount = true
  await assert.rejects(screen.local!([depositOf(`bond:${node}`)]), (error: unknown) => answer(error) === '403:unscreenable')
  assert.equal(await outcome([depositOf(`unbond:${node}:0`, '0')]), 'relayed')
  assert.deepEqual(asked, [])
  // A screen without the reader (no RPC wired) refuses every bond.
  const without = createRelayScreen({ screener: clean.screener, prefix, reviewedAffiliates: pairs, zeroAmountDeposits: () => true })
  await assert.rejects(without([depositOf(`bond:${node}`)]), (error: unknown) => answer(error) === '403:unscreenable')
  // The wiring: the service passes the reader; main reads the node on the node's RPC.
  const service = readFileSync(join(__dirname, 'service.ts'), 'utf8')
  assert.match(service, /\.\.\.\(params\.bondNode \? \{ bondNodes: params\.bondNode \} : \{\}\)/)
  const main = readFileSync(join(__dirname, '..', 'main.ts'), 'utf8')
  assert.match(main, /bondNode: thornodeBondNode\(config\.rpc\)/)
})

test('re-review R2: a node bond\'s node is read only from a current reader (else 503), and the node\'s operator and other providers as read are screened with it', async () => {
  const pairs = ['rj:50', 'redacted:30']
  const node = address(45)
  const operator = address(46)
  const other = address(47)
  let record: { status: string; operator: string; providers: string[] } = { status: 'Standby', operator, providers: [operator, account, other] }
  let current: boolean | 'throws' = true
  const asked: string[] = []
  const counted: string[] = []
  const screenWith = (screener: ReturnType<typeof countingScreener>['screener']) => createRelayScreen({ screener, prefix, reviewedAffiliates: pairs,
    zeroAmountDeposits: () => true, metrics: { ...noRelayMetrics, count: (name: string) => { counted.push(name) } },
    bondNodes: async read => { asked.push(read); return { ...record, providers: [...record.providers] } },
    bondNodesCurrent: async () => { if (current === 'throws') throw new Error('rpc down'); return current } })
  const answer = (error: unknown) => error instanceof RelayRefusal ? `${error.answer.status}:${(error.answer.body as Record<string, unknown>).kind}` : String(error)
  const outcome = async (screen: ReturnType<typeof createRelayScreen>, charge?: (targets: number) => void) => {
    try { await screen([depositOf(`bond:${node}`)], charge); return 'relayed' } catch (error) { return answer(error) }
  }
  // The operator and the other provider are screened with the node, each under its purpose; the account itself is not a party.
  const clean = countingScreener()
  let charged = 0
  assert.equal(await outcome(screenWith(clean.screener), targets => { charged = targets }), 'relayed')
  assert.deepEqual(asked, [node])
  const purposes = new Map(clean.record.map(decision => [decision.address, decision.purposes]))
  assert.deepEqual(purposes.get(node), ['memo_bond_node'])
  assert.deepEqual(purposes.get(operator), ['memo_bond_operator'])
  assert.deepEqual(purposes.get(other), ['memo_bond_provider'])
  assert.equal(purposes.has(account), false)
  assert.equal(charged, 3, 'the client\'s allowance counts the parties')
  // A listed operator or provider refuses the bond, as any listed payee: before the fix a removed node's bond credited them unscreened.
  for (const listed of [operator, other]) {
    assert.equal(await outcome(screenWith(countingScreener({ onlineOnly: [listed] }).screener)), '403:flagged', listed)
  }
  // An existing node with no operator in its answer: its providers only. A party that is no THORChain account, or more providers than a
  // record holds, cannot be screened; more parties than one screen takes neither.
  record = { status: 'Standby', operator: '', providers: [account, other] }
  const noOperator = countingScreener()
  assert.equal(await outcome(screenWith(noOperator.screener)), 'relayed')
  assert.deepEqual(noOperator.record.map(decision => decision.address).sort(), [node, other].sort())
  for (const [odd, name] of [[{ status: 'Standby', operator, providers: [account, ''] }, 'empty provider'],
    [{ status: 'Standby', operator: 'bc1qlisted00000000000000000000000000000000', providers: [account] }, 'operator of another chain'],
    [{ status: 'Standby', operator, providers: [account, ...Array.from({ length: MAX_BOND_PROVIDERS }, (_, index) => address(1_000 + index))] }, 'past the cap'],
    [{ status: 'Standby', operator, providers: [account, ...Array.from({ length: 70 }, (_, index) => address(100 + index))] }, 'past the screen\'s targets']] as const) {
    record = { ...odd, providers: [...odd.providers] }
    assert.equal(await outcome(screenWith(clean.screener)), '403:unscreenable', name)
  }
  // Behind (catching up or no recent block) or no answer: 503 as a failed read, and nothing is read.
  record = { status: 'Standby', operator, providers: [operator, account] }
  for (const state of [false, 'throws'] as const) {
    current = state
    asked.length = 0
    counted.length = 0
    assert.equal(await outcome(screenWith(clean.screener)), '503:bond_node_unavailable', String(state))
    assert.deepEqual(asked, [])
    assert.deepEqual(counted, ['hops.relay.screen.bond.unavailable'])
  }
  current = true
  assert.equal(await outcome(screenWith(clean.screener)), 'relayed')
  // The wiring: the service asks its chain reader's state (the holds' readerCurrent).
  const service = readFileSync(join(__dirname, 'service.ts'), 'utf8')
  assert.match(service, /\n {4}bondNodesCurrent: readerCurrent,\n/)
})
