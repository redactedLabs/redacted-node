import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { V2ScreeningRefusedError, V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { toBase64 } from '../primitives/bytes'
import { relayRequest } from '../node/relay'
import { parseReturnKit, returnKitDigest } from '../node/returnKit'
import { createReturnKitStore } from '../node/returnKitStore'
import { createReturnKitWatcher } from '../node/returnKitWatcher'
import { createSettledReading, settledAccounting } from '../node/settledReading'
import { createTestAccount, createTestOwner, testSign } from '../testing/client'
import { address, get, post, screenedTable, startMock, startTestNode, TestNode } from '../testing/harness'

// Stage A, keyless inbound, at the node level against the mock proxy: a swap's return kit is taken by `POST /return-kit` (strictly parsed,
// checked against the chain, within quotas, the same kit answered again), kept across a restart, and run by the watcher: when the coins
// land on the pay-in account the node returns them into the kit's slots under the owner's standing order, with its own screened-return
// leaf, as its own transaction. A refused screening returns nothing and keeps the kit; a lost race drops it without a word; no kit is run
// where the attest route issues no screened-return leaf. The review of 2026-11-10 (spec §9): nothing that is no verdict uses a kit up (a
// reading behind the balance, a busy accounting, a relay that cannot send), the split respects the denomination's min_deposit, one kit an
// account with a lifetime of days, and a full store tells nothing of what it holds.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 600, returnDelay: 0, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 93), d: Buffer.alloc(32, 94), home: address(380), rescue: address(381) })
const screened = screenedTable(proxy)
const dir = mkdtempSync(join(tmpdir(), 'hops-return-kits-node-'))
/** The tests post many kits from one address: the per-minute limit is the router's own test. */
const limits = { returnKitsPerClientPerMinute: 10_000, returnKitsPerClientPerDay: 1_000, returnKitsPerNetworkPerDay: 1_000 }
let node: TestNode
let second: TestNode
let plain: TestNode

test.before(async () => {
  // No stagger between nodes here (its own test turns it on): the tests count blocks.
  node = await startTestNode(proxy, { seed: 51, accounting: screened.accounting, returnKits: { dir, settleBlocks: 2, staggerBlocks: 0, maxAttempts: 2 }, limits })
  second = await startTestNode(proxy, { seed: 52, accounting: screened.accounting, returnKits: { settleBlocks: 2, staggerBlocks: 0 }, limits })
  plain = await startTestNode(proxy, { seed: 53, accounting: screened.accounting })
})
test.after(async () => {
  await Promise.all([node, second, plain].map(item => item?.close()))
  rmSync(dir, { recursive: true, force: true })
})
// The tests drive time themselves: each starts from a fresh reading of the nodes' own state (a reading older than two minutes closes every gate).
test.beforeEach(async () => { await Promise.all([node, second, plain].map(item => item.node.monitor.refresh())) })

type Account = ReturnType<typeof createTestAccount>
let accounts = 0
/** A pay-in account on chain (its creation relayed, as the page has it relayed before it shows the pay-in). */
const newAccount = (): Account => {
  const account = createTestAccount(proxy.deployment, owner, accounts++, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  return account
}
/** The owner's standing order as the chain holds it (the signed message that sets one is the first test's; the others set the state it leaves). */
const setOrder = (account: Account, orderId: number, minimum: bigint, options: { maxReturns?: number; expiry?: number; denom?: string } = {}) => {
  const expiry = options.expiry ?? proxy.height + 10_000
  proxy.state.standingOrders.set(`${account.address}#${orderId}`, { minAmounts: new Map([[options.denom ?? 'rune', minimum]]), maxReturns: options.maxReturns ?? 3, expiry, uses: 0 })
  return expiry
}
/** An account with an order of at least `minimum` RUNE and a kit of `slots` for it (not handed to any node yet). */
const armed = (minimum: bigint, slots: number[] = [0], split: Array<{ bps: number; quantum: string }> = [], options: { expiry?: number } = {}) => {
  const account = newAccount()
  const expiry = setOrder(account, 1, minimum, options)
  return { account, expiry, kit: kitOf(account, 1, slots, split, expiry) }
}
/** A watcher of its own over a node's attestation and relay (a store in memory, no stagger), for what a test has to hold in its hand. */
const watcherOver = (target: TestNode, options: Partial<Parameters<typeof createReturnKitWatcher>[0]> = {}) => {
  const store = options.store ?? createReturnKitStore({ scope: 'test', prefix: 'thor' })
  return { store, watcher: createReturnKitWatcher({ store, chain: proxy.chain, attest: target.node.attestDeps, relay: target.node.relayDeps, prefix: 'thor', settleBlocks: 2, staggerBlocks: 0, ...options }) }
}
const toNextDay = () => proxy.advance(14_400 - (proxy.height % 14_400))
const kitOf = (account: Account, orderId: number, slots: number[], split: Array<{ bps: number; quantum: string }>, expiry: number) =>
  ({ v: 1, account: account.address, order_id: orderId, denom: 'rune', slots: slots.map(k => account.slot(k)), split, order_expiry_height: expiry })
const QUARTER = { bps: 2_500, quantum: RUNE.toString() }
const lastTx = () => proxy.state.txs[proxy.state.txs.length - 1]
const storedOf = (account: Account) => readdirSync(dir).map(name => JSON.parse(readFileSync(join(dir, name), 'utf8'))).find(stored => stored.kit.account === account.address)
const screenings = (target: TestNode, account: Account) => target.decisions.filter(decision => decision.address === account.address && decision.screenedReturn)
  .map(decision => `${decision.screenedReturn!.outcome}${decision.screenedReturn!.kind ? `:${decision.screenedReturn!.kind}` : ''}`)
const watcherOf = (target: TestNode) => target.node.returnKits!

test('off by default: a node without the switch lists no feature and takes no kit (503); a node with it lists return_kits', async () => {
  assert.deepEqual((await get(plain.base, '/node')).body.features, [])
  assert.equal(plain.node.returnKits, undefined)
  const refused = await post(plain.base, '/return-kit', { v: 1 })
  assert.deepEqual([refused.status, refused.body.code], [503, 'RETURN_KITS_OFF'])
  assert.deepEqual((await get(node.base, '/node')).body.features, ['return_kits'])
  // The switch alone is not enough: without the funding-source accounting the node issues no screened-return leaf, so it takes no kit.
  const light = await startTestNode(proxy, { seed: 54, returnKits: {} })
  try {
    assert.deepEqual([(await get(light.base, '/node')).body.features, (await post(light.base, '/return-kit', { v: 1 })).status], [[], 503])
    assert.ok(light.log.some(line => /return kits are set but stay off/.test(line)))
  } finally { await light.close() }
})

test('the page arms a swap and closes: the order is set, the kit handed over, the coins land, and the node returns them into the kit\'s slots as its own transaction', async () => {
  const account = newAccount()
  // The owner's order through the node's relay (a signed account message: nonce 0 -> 1): rune, at least 5 RUNE a return, three returns.
  const expiry = proxy.height + 10_000
  const order = await post(node.base, '/relay', { msgs: [account.standingOrderMessage(0, { orderId: 1, minAmounts: [{ denom: 'rune', amount: 5n * RUNE }], maxReturns: 3, orderExpiry: expiry }, proxy.height + 100)] })
  assert.equal(order.body.status, 'submitted', JSON.stringify(order.body))
  const kit = kitOf(account, 1, [0, 1, 2], [QUARTER, QUARTER], expiry)
  const taken = await post(node.base, '/return-kit', kit)
  assert.deepEqual([taken.status, taken.body], [202, { accepted: true, until: expiry }])
  // Nothing on the account yet: the watcher only looks.
  assert.deepEqual(await watcherOf(node).tick(), { outcome: 'ran', looked: 1, returned: 0, refused: 0, raced: 0, dropped: 0 })
  // The swap's RUNE lands. The node sees it at its next look (one a block for a new kit), and the balance must stand for two blocks
  // before it is returned (the accounting reads behind the tip).
  proxy.fund(account.address, 'rune', 30n * RUNE)
  proxy.advance(1)
  assert.equal((await watcherOf(node).tick()).returned, 0)
  proxy.advance(1)
  assert.equal((await watcherOf(node).tick()).returned, 0)
  assert.equal(proxy.balance(account.address, 'rune'), 30n * RUNE)
  proxy.advance(1)
  const sentBefore = proxy.state.txs.length
  assert.deepEqual(await watcherOf(node).tick(), { outcome: 'ran', looked: 1, returned: 1, refused: 0, raced: 0, dropped: 0 })
  // One transaction of the node's relayer account: the return by standing order, the whole balance split by the kit's rule (a quarter in
  // whole RUNE twice, the rest in the last slot), with this node's own screened-return leaf.
  assert.equal(proxy.state.txs.length, sentBefore + 1)
  const tx = lastTx()
  assert.deepEqual([tx.code, tx.messages.length, tx.messages[0].sender], [0, 1, node.relayer])
  const sent = (tx.messages[0].msg as { return: Record<string, any> }).return
  assert.deepEqual([sent.account, sent.nonce, sent.auth, sent.attestation.node], [account.address, 1, { standing_order: { order_id: 1 } }, node.operator])
  assert.deepEqual(sent.slots, [
    { ...account.slot(0), coin: { denom: 'rune', amount: (7n * RUNE).toString() } },
    { ...account.slot(1), coin: { denom: 'rune', amount: (7n * RUNE).toString() } },
    { ...account.slot(2), coin: { denom: 'rune', amount: (16n * RUNE).toString() } },
  ])
  const event = proxy.state.events[proxy.state.events.length - 1] as Record<string, unknown>
  assert.deepEqual([event.action, event.leaf, event.own_funds], ['hops_return', 'screened', false])
  assert.equal(proxy.balance(account.address, 'rune'), 0n)
  // The order counted the return and the account's nonce stayed (errata E-67): a message the owner signed before still lands.
  assert.deepEqual([proxy.state.accounts.get(account.address)!.nonce, proxy.state.standingOrders.get(`${account.address}#1`)!.uses], [1, 1])
  // The kit is used: gone from the store and its file. The screening is on the record, as for a client's request.
  assert.deepEqual([watcherOf(node).status().kept, storedOf(account)], [0, undefined])
  assert.deepEqual(screenings(node, account), ['granted'])
  // Nothing the node wrote names the account.
  assert.ok(!node.log.some(line => line.includes(account.address)))
})

test('the intake trusts nothing in a kit: it is parsed strictly and checked against the chain before it is kept; the same kit again is answered as before, another under its order is not taken', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 7, 5n * RUNE)
  const kit = kitOf(account, 7, [0, 1], [QUARTER], expiry)
  const before = watcherOf(node).status().kept
  const refused = async (body: unknown, kind?: string) => {
    const answer = await post(node.base, '/return-kit', body)
    assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [400, 'INVALID_REQUEST', kind], JSON.stringify(body).slice(0, 80))
  }
  await refused({ ...kit, signature: 'x' })
  await refused({ ...kit, v: 2 })
  await refused({ ...kit, slots: [account.slot(0)] })
  await refused([])
  // Against the chain: no account of this proxy, a slot that is not on its slot root, no such order, another expiry than the order's,
  // a denomination the order does not name, a slot that is used.
  await refused({ ...kit, account: address(390, 32) }, 'unknown_account')
  await refused({ ...kit, slots: [account.slot(0), { ...account.slot(1), k: 2 }] }, 'bad_slot')
  await refused({ ...kit, slots: [account.slot(0), { ...account.slot(1), path: account.slot(2).path }] }, 'bad_slot')
  await refused({ ...kit, order_id: 8 }, 'unknown_order')
  await refused({ ...kit, order_expiry_height: expiry + 1 }, 'order_expiry')
  await refused({ ...kit, denom: 'btc-btc' }, 'order_denom')
  assert.equal(watcherOf(node).status().kept, before, 'nothing of it was kept')
  const taken = await post(node.base, '/return-kit', kit)
  assert.deepEqual([taken.status, taken.body], [202, { accepted: true, until: expiry }])
  assert.deepEqual([(await post(node.base, '/return-kit', kit)).status, (await post(node.base, '/return-kit', kit)).body], [202, { accepted: true, until: expiry }])
  assert.equal(watcherOf(node).status().kept, before + 1)
  // The file holds the kit and the watcher's notes, nothing about who sent it.
  assert.deepEqual(storedOf(account), { v: 2, scope: `${proxy.deployment.chainId}/${proxy.deployment.proxy}`, kit, added_height: proxy.height, until: expiry, funded: false, attempts: 0 })
  const other = await post(node.base, '/return-kit', { ...kit, split: [{ bps: 5_000, quantum: '1' }] })
  assert.deepEqual([other.status, other.body.code], [409, 'KIT_EXISTS'])
  // One kit an account: a kit under another order of the same account (a good kit in itself) is not taken while the first is held.
  const otherOrder = await post(node.base, '/return-kit', kitOf(account, 9, [2], [], setOrder(account, 9, 5n * RUNE)))
  assert.deepEqual([otherOrder.status, otherOrder.body.code], [409, 'KIT_EXISTS'])
  assert.deepEqual([storedOf(account).kit.split, storedOf(account).kit.order_id, watcherOf(node).status().kept], [[QUARTER], 7, before + 1], 'the first kit stays')
  // A denomination the proxy does not list takes no return, whatever the order says.
  const unlisted = newAccount()
  const unlistedExpiry = setOrder(unlisted, 1, 5n, { denom: 'btc-btc' })
  await refused({ ...kitOf(unlisted, 1, [0], [], unlistedExpiry), denom: 'btc-btc' }, 'denom')
  // The node keeps a kit for its own lifetime (three days of blocks), never past the order's expiry: `until` says which.
  const longLived = armed(5n * RUNE, [0], [], { expiry: proxy.height + 200_000 })
  const kept = await post(node.base, '/return-kit', longLived.kit)
  assert.deepEqual([kept.status, kept.body, storedOf(longLived.account).until], [202, { accepted: true, until: proxy.height + 43_200 }, proxy.height + 43_200])
  assert.deepEqual((await post(node.base, '/return-kit', longLived.kit)).body, kept.body, 'the same answer again')
  // Who cannot build a kit of this account does not learn that the node holds one: a made-up kit under the same order is a bad kit, as anywhere.
  await refused({ ...kit, slots: [account.slot(0), { ...account.slot(1), inner: 'ab'.repeat(32) }] }, 'bad_slot')
  // A kit whose order has run out, or whose slot is used, is no kit any more.
  const spent = newAccount()
  const spentExpiry = setOrder(spent, 1, RUNE, { maxReturns: 1 })
  proxy.state.standingOrders.get(`${spent.address}#1`)!.uses = 1
  await refused(kitOf(spent, 1, [0], [], spentExpiry), 'order_spent')
  const past = setOrder(spent, 2, RUNE, { expiry: proxy.height - 1 })
  await refused(kitOf(spent, 2, [0], [], past), 'order_expired')
})

test('C2: the owner\'s signed kit replaces a variant someone posted first; an unsigned kit or an older signature never replaces it; the return goes into the signed kit\'s slots', async () => {
  const { account, expiry, kit } = armed(5n * RUNE, [0, 1], [QUARTER])
  const signed = (base: Record<string, unknown>, issued: number, keys = account.full) => {
    const parsed = parseReturnKit(base, 'thor')!
    return { ...base, auth: { key: 'full', issued, signature: toBase64(testSign(keys, returnKitDigest(proxy.deployment, parsed, issued))) } }
  }
  // Someone who saw the kit posts a variant first (another split): before C2 the owner's own kit got KIT_EXISTS until the variant expired.
  const variant = { ...kit, split: [{ bps: 9_000, quantum: '1' }] }
  assert.equal((await post(node.base, '/return-kit', variant)).status, 202)
  const before = watcherOf(node).status().kept
  // The owner's kit signed by the account's full key replaces it.
  const owners = signed(kit, proxy.height)
  const taken = await post(node.base, '/return-kit', owners)
  assert.deepEqual([taken.status, taken.body], [202, { accepted: true, until: expiry }], JSON.stringify(taken.body))
  assert.deepEqual([storedOf(account).kit, watcherOf(node).status().kept], [owners, before])
  // The same signed kit again: as answered before. An unsigned kit, or a signed one of an earlier height, does not replace it.
  assert.deepEqual([(await post(node.base, '/return-kit', owners)).status], [202])
  assert.deepEqual([(await post(node.base, '/return-kit', variant)).body.code], ['KIT_EXISTS'])
  assert.deepEqual([(await post(node.base, '/return-kit', signed(variant, proxy.height - 1))).body.code], ['KIT_EXISTS'])
  // A signature that is not the account's full key's, one over another kit, or one ahead of the chain: no kit.
  for (const bad of [signed(variant, proxy.height + 1, account.safe), { ...signed(kit, proxy.height + 1), split: [{ bps: 9_000, quantum: '1' }] }, signed(variant, proxy.height + 50)]) {
    const answer = await post(node.base, '/return-kit', bad)
    assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [400, 'INVALID_REQUEST', 'bad_signature'])
  }
  assert.deepEqual(storedOf(account).kit, owners)
  // A later signed kit of the owner's replaces the earlier one (the owner changes the split).
  const later = signed(variant, proxy.height + 1)
  assert.equal((await post(node.base, '/return-kit', later)).status, 202)
  assert.deepEqual(storedOf(account).kit, later)
  const final = signed(kit, proxy.height + 2)
  assert.equal((await post(node.base, '/return-kit', final)).status, 202)
  // The coins land: the return goes into the owner's last signed kit's slots and split (a quarter in whole RUNE, the rest in the last).
  proxy.fund(account.address, 'rune', 20n * RUNE)
  for (let block = 0; block < 4 && proxy.balance(account.address, 'rune') > 0n; block++) {
    proxy.advance(1)
    await watcherOf(node).tick()
  }
  const sent = (lastTx().messages[0].msg as { return: Record<string, any> }).return
  assert.deepEqual([sent.account, sent.slots], [account.address, [
    { ...account.slot(0), coin: { denom: 'rune', amount: (5n * RUNE).toString() } },
    { ...account.slot(1), coin: { denom: 'rune', amount: (15n * RUNE).toString() } },
  ]])
})

test('a refused screening returns nothing: the kit stays with the reason, the record has the refusal, and the refusals of one kit are bounded for a day of blocks and refilled with the next', async () => {
  // A fresh day of blocks, so that the day's count is this test's.
  toNextDay()
  await node.node.monitor.refresh()
  const { account, kit } = armed(5n * RUNE, [0, 1], [QUARTER], { expiry: proxy.height + 200_000 })
  assert.equal((await post(node.base, '/return-kit', kit)).status, 202)
  // The coins came from a listed sender (the accounting holds them back, as for a client's screened return).
  proxy.fund(account.address, 'rune', 20n * RUNE)
  screened.holdBack(account.address, 'rune', 20n * RUNE, { address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', chain: 'BTC' })
  await watcherOf(node).tick()
  assert.equal(storedOf(account).funded, true)
  proxy.advance(2)
  const sentBefore = proxy.state.txs.length
  const logged = node.log.length
  const round = await watcherOf(node).tick()
  assert.deepEqual([round.returned, round.refused], [0, 1])
  assert.deepEqual([proxy.state.txs.length, proxy.balance(account.address, 'rune')], [sentBefore, 20n * RUNE], 'nothing was sent, the coins stay')
  assert.deepEqual([storedOf(account).attempts, storedOf(account).attempts_day, storedOf(account).last], [1, Math.floor(proxy.height / 14_400), 'refused:sources_flagged'])
  assert.deepEqual(screenings(node, account), ['refused:sources_flagged'])
  const lines = node.log.slice(logged)
  assert.ok(lines.length === 1 && /were not returned/.test(lines[0]) && /sources_flagged/.test(lines[0]) && !lines[0].includes(account.address), lines.join('\n'))
  // The node does not ask again at once: a hundred blocks after the first refusal.
  proxy.advance(50)
  assert.equal((await watcherOf(node).tick()).refused, 0)
  assert.equal(screenings(node, account).length, 1)
  proxy.advance(50)
  assert.equal((await watcherOf(node).tick()).refused, 1)
  assert.deepEqual([storedOf(account).attempts, screenings(node, account).length], [2, 2])
  // Two refusals are this node's bound for one kit in a day of blocks (the test's setting; 8 by default): whoever sends more coins, and
  // however long the node waits in that day, it writes no third line on the record.
  proxy.fund(account.address, 'rune', 1n * RUNE)
  for (const blocks of [2, 600, 3_600, 9_000]) {
    proxy.advance(blocks)
    await node.node.monitor.refresh()
    assert.equal((await watcherOf(node).tick()).refused, 0)
  }
  assert.deepEqual([screenings(node, account).length, storedOf(account).attempts, proxy.balance(account.address, 'rune'), proxy.state.txs.length], [2, 2, 21n * RUNE, sentBefore])
  // The next day of blocks refills them: the kit is not used up for good, it is asked again.
  toNextDay()
  await node.node.monitor.refresh()
  assert.equal((await watcherOf(node).tick()).refused, 1)
  assert.deepEqual([screenings(node, account).length, storedOf(account).attempts, storedOf(account).attempts_day], [3, 1, Math.floor(proxy.height / 14_400)])
  // A hold that lifts: the next look returns the coins.
  const cleared = armed(5n * RUNE)
  assert.equal((await post(node.base, '/return-kit', cleared.kit)).status, 202)
  proxy.fund(cleared.account.address, 'rune', 9n * RUNE)
  screened.holdBack(cleared.account.address, 'rune', 9n * RUNE)
  await watcherOf(node).tick()
  proxy.advance(2)
  assert.equal((await watcherOf(node).tick()).refused, 1)
  screened.holdBack(cleared.account.address, 'rune', 0n)
  proxy.advance(100)
  assert.equal((await watcherOf(node).tick()).returned, 1)
  assert.deepEqual([proxy.balance(cleared.account.address, 'rune'), screenings(node, cleared.account)], [0n, ['refused:sources_flagged', 'granted']])
})

test('dust from a listed source does not block a swap: the node returns what its screening lets through and leaves the rest, when the contract takes such a return', async () => {
  const listed = { address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', chain: 'BTC' }
  /** A kit of two slots (a quarter in whole RUNE, the rest) under an order of at least 5 RUNE; `clean` lands, and `held` of it is held back. */
  const swap = async (clean: bigint, held: bigint, extra = 0n) => {
    const account = newAccount()
    const expiry = setOrder(account, 1, 5n * RUNE)
    assert.equal((await post(node.base, '/return-kit', kitOf(account, 1, [0, 1], [QUARTER], expiry))).status, 202)
    proxy.fund(account.address, 'rune', clean + extra)
    screened.holdBack(account.address, 'rune', held, listed)
    await watcherOf(node).tick()
    proxy.advance(2)
    const sentBefore = proxy.state.txs.length
    const round = await watcherOf(node).tick()
    return { account, round, sent: proxy.state.txs.length - sentBefore }
  }
  const slotsOf = () => ((lastTx().messages[0].msg as { return: Record<string, any> }).return.slots as Array<{ k: number; coin: { denom: string; amount: string } }>)
  // One base unit from a listed address on top of a clean 20 RUNE: the 20 RUNE return, split by the kit's rule over 20 RUNE (not over
  // the balance), and the unit stays on the account.
  const dusted = await swap(20n * RUNE, 1n, 1n)
  assert.deepEqual([dusted.round.returned, dusted.round.refused, dusted.sent], [1, 0, 1])
  assert.deepEqual(slotsOf().map(slot => [slot.k, slot.coin.amount]), [[0, (5n * RUNE).toString()], [1, (15n * RUNE).toString()]])
  // The leaf is for exactly these slots (the contract checks it against them): they sum to what left the account, and no more.
  assert.equal(slotsOf().reduce((total, slot) => total + BigInt(slot.coin.amount), 0n), 20n * RUNE)
  assert.equal((proxy.state.events[proxy.state.events.length - 1] as Record<string, unknown>).leaf, 'screened')
  assert.equal(proxy.balance(dusted.account.address, 'rune'), 1n)
  // On the record: one leaf, granted, for the clean part (the node read what its screening lets through before it asked). The kit is
  // used, so the node never returns what stayed.
  assert.deepEqual(screenings(node, dusted.account), ['granted'])
  assert.equal(storedOf(dusted.account), undefined)
  proxy.advance(200)
  const after = proxy.state.txs.length
  await watcherOf(node).tick()
  assert.deepEqual([proxy.state.txs.length, proxy.balance(dusted.account.address, 'rune')], [after, 1n])
  // A listed amount at the order's minimum: the contract would refuse a return that leaves it (the claw-back), so nothing is returned.
  const large = await swap(20n * RUNE, 5n * RUNE)
  assert.deepEqual([large.round.returned, large.round.refused, large.sent, proxy.balance(large.account.address, 'rune')], [0, 1, 0, 20n * RUNE])
  assert.deepEqual([screenings(node, large.account), storedOf(large.account).last], [['refused:sources_flagged'], 'refused:sources_flagged'])
  // One unit short of it: what stays is below the minimum, and 15 RUNE and a unit return.
  const under = await swap(20n * RUNE, 5n * RUNE - 1n)
  assert.deepEqual([under.round.returned, under.sent, proxy.balance(under.account.address, 'rune')], [1, 1, 5n * RUNE - 1n])
  assert.equal(slotsOf().reduce((total, slot) => total + BigInt(slot.coin.amount), 0n), 15n * RUNE + 1n)
  // A listed source only: nothing of it returns.
  const all = await swap(20n * RUNE, 20n * RUNE)
  assert.deepEqual([all.round.returned, all.round.refused, all.sent, proxy.balance(all.account.address, 'rune')], [0, 1, 0, 20n * RUNE])
  // What the screening lets through is itself below the order's minimum: no slot could take it.
  const small = await swap(6n * RUNE, 2n * RUNE)
  assert.deepEqual([small.round.returned, small.round.refused, small.sent, proxy.balance(small.account.address, 'rune')], [0, 1, 0, 6n * RUNE])
  assert.deepEqual(screenings(node, small.account), ['refused:sources_flagged'], 'and no second leaf was asked for')
})

test('min_balance: coins below the kit\'s own threshold are not the deposit and are left alone (nothing returned, nothing screened, no attempt); at it the return goes', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE)
  const kit = { ...kitOf(account, 1, [0, 1], [QUARTER], expiry), min_balance: (19n * RUNE).toString() }
  // The threshold only raises the order's minimum: one below it is no kit. A kit that differs only in it is another kit.
  const low = await post(node.base, '/return-kit', { ...kit, min_balance: (5n * RUNE - 1n).toString() })
  assert.deepEqual([low.status, low.body.code, low.body.kind], [400, 'INVALID_REQUEST', 'min_balance'])
  const bad = await post(node.base, '/return-kit', { ...kit, min_balance: '0' })
  assert.deepEqual([bad.status, bad.body.kind], [400, undefined])
  assert.deepEqual([(await post(node.base, '/return-kit', kit)).status, (await post(node.base, '/return-kit', kit)).status], [202, 202])
  assert.deepEqual([storedOf(account).kit.min_balance, (await post(node.base, '/return-kit', { ...kit, min_balance: (20n * RUNE).toString() })).body.code,
    (await post(node.base, '/return-kit', kitOf(account, 1, [0, 1], [QUARTER], expiry))).body.code], [(19n * RUNE).toString(), 'KIT_EXISTS', 'KIT_EXISTS'])
  // A stranger sends the order's minimum (and more) before the person's coins land: the kit is not used on it, however long it stands.
  proxy.fund(account.address, 'rune', 6n * RUNE)
  const sentBefore = proxy.state.txs.length
  for (const blocks of [1, 2, 5, 50]) {
    proxy.advance(blocks)
    const round = await watcherOf(node).tick()
    assert.deepEqual([round.returned, round.refused], [0, 0])
  }
  assert.deepEqual([proxy.state.txs.length, proxy.balance(account.address, 'rune'), screenings(node, account), storedOf(account).attempts, storedOf(account).last],
    [sentBefore, 6n * RUNE, [], 0, undefined])
  // One unit short of the threshold is still not it.
  proxy.fund(account.address, 'rune', 13n * RUNE - 1n)
  proxy.advance(1)
  await watcherOf(node).tick()
  proxy.advance(2)
  assert.equal((await watcherOf(node).tick()).returned, 0)
  assert.deepEqual([screenings(node, account), storedOf(account).attempts], [[], 0])
  // The deposit lands: the balance is at the threshold and the whole balance returns, split by the kit's rule.
  proxy.fund(account.address, 'rune', 1n)
  proxy.advance(1)
  await watcherOf(node).tick()
  proxy.advance(2)
  assert.equal((await watcherOf(node).tick()).returned, 1)
  const slots = (lastTx().messages[0].msg as { return: Record<string, any> }).return.slots as Array<{ coin: { amount: string } }>
  // (A quarter of 19 RUNE in whole RUNE is 4, below the order's minimum of 5: that slot is dropped into the last one.)
  assert.deepEqual([slots.map(slot => slot.coin.amount), proxy.balance(account.address, 'rune'), screenings(node, account)], [[(19n * RUNE).toString()], 0n, ['granted']])
})

test('min_balance under the dust rule: what the screening lets through must reach the threshold too, or nothing is returned; a kit without the field is as before', async () => {
  const listed = { address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', chain: 'BTC' }
  const swap = async (balance: bigint, held: bigint, minBalance?: bigint) => {
    const account = newAccount()
    const expiry = setOrder(account, 1, 5n * RUNE)
    const kit = kitOf(account, 1, [0], [], expiry)
    assert.equal((await post(node.base, '/return-kit', minBalance === undefined ? kit : { ...kit, min_balance: minBalance.toString() })).status, 202)
    proxy.fund(account.address, 'rune', balance)
    screened.holdBack(account.address, 'rune', held, listed)
    await watcherOf(node).tick()
    proxy.advance(2)
    const sentBefore = proxy.state.txs.length
    const round = await watcherOf(node).tick()
    return { account, round, sent: proxy.state.txs.length - sentBefore }
  }
  // The balance reaches the threshold, but 2 RUNE of it are held back: the 18 RUNE that could return are below it. Refused; the kit stays.
  const short = await swap(20n * RUNE, 2n * RUNE, 19n * RUNE)
  assert.deepEqual([short.round.returned, short.round.refused, short.sent, proxy.balance(short.account.address, 'rune')], [0, 1, 0, 20n * RUNE])
  assert.deepEqual([screenings(node, short.account), storedOf(short.account).last], [['refused:sources_flagged'], 'refused:sources_flagged'])
  // One unit of dust on a deposit at the threshold: the deposit returns, the unit stays.
  const dusted = await swap(19n * RUNE + 1n, 1n, 19n * RUNE)
  assert.deepEqual([dusted.round.returned, dusted.sent, proxy.balance(dusted.account.address, 'rune')], [1, 1, 1n])
  // Without the field the same held-back amount returns the 18 RUNE, as before.
  const plainKit = await swap(20n * RUNE, 2n * RUNE)
  assert.deepEqual([plainKit.round.returned, plainKit.sent, proxy.balance(plainKit.account.address, 'rune')], [1, 1, 2n * RUNE])
})

test('two nodes hold the same kit: one returns, the other finds the slots used and drops the kit without a word', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE)
  const kit = kitOf(account, 1, [0, 1], [QUARTER], expiry)
  assert.deepEqual([(await post(node.base, '/return-kit', kit)).status, (await post(second.base, '/return-kit', kit)).status], [202, 202])
  proxy.fund(account.address, 'rune', 12n * RUNE)
  await watcherOf(node).tick()
  await watcherOf(second).tick()
  proxy.advance(2)
  // Both would build the same return (the split is a rule of the kit). The first lands.
  assert.equal((await watcherOf(node).tick()).returned, 1)
  const logged = [second.log.length, second.notifications.length]
  const sentBefore = proxy.state.txs.length
  const lost = await watcherOf(second).tick()
  assert.deepEqual([lost.returned, lost.raced, lost.refused], [0, 1, 0])
  assert.deepEqual([watcherOf(second).status().kept, proxy.state.txs.length], [0, sentBefore], 'the kit is gone and nothing was sent')
  assert.deepEqual([second.log.length, second.notifications.length], logged, 'expected: no line, no alert')
  assert.deepEqual(screenings(second, account), [], 'and no screening was spent on it')
})

test('the race at its closest: the other node\'s return lands between this node\'s leaf and its send; the chain\'s refusal is the lost race, not an error', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE)
  const kit = kitOf(account, 1, [0], [], expiry)
  assert.equal((await post(node.base, '/return-kit', kit)).status, 202)
  // The second node's watcher over its own attestation and relay, with the first node's return put right before its send.
  const lines: string[] = []
  const answers: Array<[number, unknown]> = []
  const { store, watcher: racer } = watcherOver(second, {
    log: line => lines.push(line),
    send: async (deps, body, client) => {
      assert.equal((await watcherOf(node).tick()).returned, 1)
      const answer = await relayRequest(deps, body, client)
      answers.push([answer.status, answer.body.code])
      return answer
    },
  })
  assert.equal((await racer.offer(kit)).status, 202)
  proxy.fund(account.address, 'rune', 6n * RUNE)
  await watcherOf(node).tick()
  await racer.tick()
  proxy.advance(2)
  const round = await racer.tick()
  assert.deepEqual([round.returned, round.raced, round.refused], [0, 1, 0])
  assert.deepEqual(answers, [[409, 'INNER_SEEN']], 'the relay found the slot used before it paid for anything')
  assert.deepEqual([store.size(), lines, proxy.balance(account.address, 'rune')], [0, [], 0n])
  assert.equal(lastTx().messages[0].sender, node.relayer, 'the one return on chain is the first node\'s')
})

test('a kit leaves with its order, funded or not: at the order\'s expiry, when the order is used up, when the owner revoked it; and at the end of the node\'s own lifetime for it', async () => {
  const kept = () => watcherOf(node).status().kept
  const before = kept()
  const used = armed(RUNE)
  const revoked = armed(RUNE)
  // (The accounts first: each creation is a block.)
  const soonAccount = newAccount()
  const soonExpiry = setOrder(soonAccount, 1, RUNE, { expiry: proxy.height + 5 })
  const soon = { account: soonAccount, expiry: soonExpiry, kit: kitOf(soonAccount, 1, [0], [], soonExpiry) }
  for (const item of [soon, used, revoked]) {
    const taken = await post(node.base, '/return-kit', item.kit)
    assert.deepEqual([taken.status, taken.body.until], [202, item.expiry])
  }
  assert.equal(kept(), before + 3)
  // An order is live through its expiry height; past it the kit goes, whether or not coins ever came.
  proxy.advance(5)
  assert.equal((await watcherOf(node).tick()).dropped, 0)
  proxy.advance(1)
  assert.equal((await watcherOf(node).tick()).dropped, 1)
  assert.equal(kept(), before + 2)
  // Coins arrive on an account whose order has had its returns: the node sends nothing and drops the kit.
  proxy.state.standingOrders.get(`${used.account.address}#1`)!.uses = 3
  proxy.fund(used.account.address, 'rune', 3n * RUNE)
  // The owner revoked the other order, and no coin ever came: the node asks after its order on a slow cadence (20 blocks for a new kit),
  // so the kit does not keep its place in the store until the order's expiry.
  proxy.state.standingOrders.delete(`${revoked.account.address}#1`)
  proxy.advance(1)
  const sentBefore = proxy.state.txs.length
  const round = await watcherOf(node).tick()
  assert.deepEqual([round.dropped, round.returned, kept(), proxy.state.txs.length, proxy.balance(used.account.address, 'rune')], [1, 0, before + 1, sentBefore, 3n * RUNE])
  proxy.advance(20)
  assert.deepEqual([(await watcherOf(node).tick()).dropped, kept()], [1, before])
  assert.deepEqual([...screenings(node, used.account), ...screenings(node, revoked.account)], [])
  // The node's own lifetime (here 100 blocks; three days by default): a swap that is not paid within it is not coming.
  const { store, watcher } = watcherOver(node, { lifetimeBlocks: 100 })
  const stale = armed(RUNE)
  const offered = await watcher.offer(stale.kit)
  assert.deepEqual([offered.status, offered.body.until, stale.expiry > proxy.height + 100], [202, proxy.height + 100, true])
  proxy.advance(100)
  assert.deepEqual([(await watcher.tick()).dropped, store.size()], [0, 1])
  proxy.advance(1)
  assert.deepEqual([(await watcher.tick()).dropped, store.size()], [1, 0])
  // The same kit can be handed over again afterwards.
  assert.equal((await watcher.offer(stale.kit)).status, 202)
})

test('no kit is run where the attest route issues no screened-return leaf: Bunker-P, a pause of new money, a node that is not active; the kits wait and run afterwards', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE)
  const kit = kitOf(account, 1, [0], [], expiry)
  assert.equal((await post(node.base, '/return-kit', kit)).status, 202)
  proxy.fund(account.address, 'rune', 8n * RUNE)
  await watcherOf(node).tick()
  proxy.advance(2)
  const sentBefore = proxy.state.txs.length
  const waits = async (outcome: string, routeCode: string) => {
    await node.node.monitor.refresh()
    const round = await watcherOf(node).tick()
    assert.deepEqual([round.outcome, round.looked, round.returned], [outcome, 0, 0])
    // The attest route, asked for the same leaf, answers as closed as the watcher is.
    const leaf = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 0, slots: [{ k: 0, inner: account.slot(0).inner, denom: 'rune', amount: (8n * RUNE).toString() }] })
    assert.deepEqual([leaf.status, leaf.body.code], [503, routeCode])
    assert.deepEqual([proxy.state.txs.length, proxy.balance(account.address, 'rune'), screenings(node, account)], [sentBefore, 8n * RUNE, []])
  }
  proxy.setMode({ bunkerP: true })
  await waits('paused', 'ATTESTATION_UNAVAILABLE')
  proxy.setMode({ bunkerP: false })
  proxy.setMimir('pause_deposits', 1)
  await waits('paused', 'DEPOSITS_PAUSED')
  proxy.setMimir('pause_deposits', 0)
  proxy.setMode({ alarmUntil: proxy.height + 50 })
  await waits('paused', 'DEPOSITS_PAUSED')
  proxy.setMode({ alarmUntil: 0 })
  proxy.setMode({ emergencyExitOpen: true })
  await waits('not_serving', 'ATTESTATION_UNAVAILABLE')
  proxy.setMode({ emergencyExitOpen: false })
  // A node that left the active set neither runs its kits nor takes new ones.
  proxy.node(node.operator)!.active = false
  await waits('not_serving', 'ATTESTATION_UNAVAILABLE')
  const offered = await post(node.base, '/return-kit', kitOf(account, 2, [1], [], setOrder(account, 2, RUNE)))
  assert.deepEqual([offered.status, offered.body.code, offered.body.kind], [503, 'RETURN_KITS_UNAVAILABLE', 'node_inactive'])
  proxy.node(node.operator)!.active = true
  await node.node.monitor.refresh()
  assert.equal((await watcherOf(node).tick()).returned, 1)
  assert.equal(proxy.balance(account.address, 'rune'), 0n)
})

test('a kit survives a restart of the node: read back from its file, it is run as before', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE)
  assert.equal((await post(node.base, '/return-kit', kitOf(account, 1, [0, 1], [QUARTER], expiry))).status, 202)
  // The restarted node: a new store over the same directory, a new watcher over the node's attestation and relay.
  const store = createReturnKitStore({ dir, scope: `${proxy.deployment.chainId}/${proxy.deployment.proxy}`, prefix: 'thor' })
  assert.ok(store.list().some(entry => entry.kit.account === account.address))
  const restarted = watcherOver(node, { store }).watcher
  proxy.fund(account.address, 'rune', 40n * RUNE)
  await restarted.tick()
  proxy.advance(2)
  assert.equal((await restarted.tick()).returned, 1)
  assert.deepEqual([proxy.balance(account.address, 'rune'), storedOf(account)], [0n, undefined])
  // The running node's own watcher still lists the kit in memory; its next look finds the slots used and lets it go.
  proxy.advance(20)
  assert.equal((await watcherOf(node).tick()).raced, 1)
})

test('the chain gives no answer: a kit is looked at again after a wait that doubles, and a chain that answers nothing stops the ticks for a while', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE)
  let ordersDown = true
  let balancesDown = false
  let heightDown = false
  const reads = { balances: 0, orders: 0 }
  const chain = {
    ...proxy.chain,
    height: async () => { if (heightDown) throw new Error('rpc'); return proxy.chain.height() },
    balances: async (target: string) => { reads.balances++; if (balancesDown) throw new Error('rpc'); return proxy.chain.balances(target) },
    standingOrders: async (target: string) => { reads.orders++; if (ordersDown && reads.orders > 1) throw new Error('rpc'); return proxy.chain.standingOrders(target) },
  }
  let now = 1_800_000_000_000
  const store = createReturnKitStore({ scope: 'test', prefix: 'thor' })
  const watcher = createReturnKitWatcher({ store, chain, attest: node.node.attestDeps, relay: node.node.relayDeps, prefix: 'thor', settleBlocks: 0, staggerBlocks: 0, clock: () => now })
  assert.equal((await watcher.offer(kitOf(account, 1, [0], [], expiry))).status, 202)
  proxy.fund(account.address, 'rune', 6n * RUNE)
  // The order cannot be read: nothing is screened or sent; the kit is looked at again 2, then 4 blocks later.
  const looks = async () => { const before = reads.balances; await watcher.tick(); return reads.balances - before }
  assert.equal(await looks(), 1)
  assert.equal(await looks(), 0, 'not in the same block')
  proxy.advance(2)
  assert.equal(await looks(), 1)
  proxy.advance(3)
  assert.equal(await looks(), 0)
  proxy.advance(1)
  assert.equal(await looks(), 1)
  assert.deepEqual([store.list()[0].last, store.list()[0].attempts, proxy.balance(account.address, 'rune')], ['unavailable:chain', 0, 6n * RUNE])
  // No bank read answers: the chain is away. The ticks wait (2 s, then 4 s), whatever the blocks do.
  balancesDown = true
  proxy.advance(100)
  assert.equal((await watcher.tick()).outcome, 'chain_unavailable')
  const during = reads.balances
  assert.equal((await watcher.tick()).outcome, 'chain_unavailable')
  assert.equal(reads.balances, during, 'no read while it waits')
  now += 2_000
  heightDown = true
  assert.equal((await watcher.tick()).outcome, 'chain_unavailable')
  now += 3_999
  assert.equal((await watcher.tick()).outcome, 'chain_unavailable')
  assert.equal(reads.balances, during)
  // The chain is back: the kit runs.
  now += 1
  heightDown = balancesDown = ordersDown = false
  assert.equal((await watcher.tick()).returned, 1)
  assert.equal(proxy.balance(account.address, 'rune'), 0n)
  // A kit handed over while the chain cannot be read is not taken (and asked for again).
  heightDown = true
  const offered = await watcher.offer(armed(5n * RUNE).kit)
  assert.deepEqual([offered.status, offered.body.kind, offered.retryAfter], [503, 'chain_unavailable', 10])
})

test('a balance that moved between the node\'s look and its screening is not returned on the old reading: the node looks again and returns what stands', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE)
  // More coins land right after the watcher read the balance with the other accounts' (its second read, before the screening, sees them).
  let reads = 0
  const chain = { ...proxy.chain, balances: async (target: string) => {
    if (target === account.address && ++reads === 2) proxy.fund(account.address, 'rune', 4n * RUNE)
    return proxy.chain.balances(target)
  } }
  const store = createReturnKitStore({ scope: 'test', prefix: 'thor' })
  const watcher = createReturnKitWatcher({ store, chain, attest: node.node.attestDeps, relay: node.node.relayDeps, prefix: 'thor', settleBlocks: 0, staggerBlocks: 0 })
  assert.equal((await watcher.offer(kitOf(account, 1, [0], [], expiry))).status, 202)
  proxy.fund(account.address, 'rune', 6n * RUNE)
  const sentBefore = proxy.state.txs.length
  assert.equal((await watcher.tick()).returned, 0)
  assert.deepEqual([proxy.state.txs.length, proxy.balance(account.address, 'rune'), screenings(node, account)], [sentBefore, 10n * RUNE, []], 'nothing screened, nothing sent')
  proxy.advance(1)
  assert.equal((await watcher.tick()).returned, 1)
  const sent = (lastTx().messages[0].msg as { return: Record<string, any> }).return
  assert.deepEqual([sent.slots[0].coin.amount, proxy.balance(account.address, 'rune')], [(10n * RUNE).toString(), 0n])
})

/**
 * An accounting a test steers (the node's own rules are tested in v2/screening): the reading's height and what it has read of the
 * balance, answers that are no answer, and an account it does not know yet. It notes when it was asked.
 */
const steered = () => {
  const control = { behind: 0, unread: 0n, swap: 0n, unavailable: 0, unknown: false, asked: [] as Array<{ account: string; height: number }> }
  const accounting: Pick<ShieldAccounting, 'account'> = {
    async account(subwallet) {
      control.asked.push({ account: subwallet, height: proxy.height })
      if (control.unavailable > 0) {
        control.unavailable--
        throw new V2ScreeningUnavailableError(5)
      }
      if (control.unknown) throw new V2ScreeningRefusedError('unscreenable', 'not_subwallet')
      const balance = proxy.balance(subwallet, 'rune') - control.unread
      // `swap`: what a swap of the account that is still running may yet take (held back as `swap_in_progress`; not a source).
      return { subwallet, height: proxy.height - control.behind, coins: new Map([['rune', { denom: 'rune', balance, shieldable: balance - control.swap, heldBack: control.swap,
        reasons: new Map(control.swap > 0n ? [['swap_in_progress', control.swap]] : []) }]]),
        deficits: 0, shields: [], flaggedSources: [] } as unknown as Awaited<ReturnType<ShieldAccounting['account']>>
    },
  }
  return { control, accounting }
}

test('what is no verdict never uses a kit up: a reading behind the account, coins that landed after it, a swap still running, an accounting that does not answer eight times in a row, an account it does not know yet', async () => {
  const { control, accounting } = steered()
  const lagging = await startTestNode(proxy, { seed: 58, accounting, returnKits: { settleBlocks: 2, staggerBlocks: 0, maxAttempts: 2 }, limits })
  const watcher = lagging.node.returnKits!
  try {
    const due = async () => {
      const item = armed(5n * RUNE)
      assert.equal((await post(lagging.base, '/return-kit', item.kit)).status, 202)
      proxy.fund(item.account.address, 'rune', 8n * RUNE)
      await watcher.tick()
      proxy.advance(2)
      return item
    }
    const untouched = (item: ReturnType<typeof armed>, sentBefore: number) =>
      assert.deepEqual([watcher.status().kept, proxy.balance(item.account.address, 'rune'), proxy.state.txs.length, screenings(lagging, item.account), lagging.log.filter(line => /were not returned/.test(line))],
        [1, 8n * RUNE, sentBefore, [], []], 'the kit stays, nothing sent, no line on the record, no refusal said')
    // The reading is behind the account (a lagging index: it ends before the coins landed). The watcher reads the accounting through the
    // settled reading the attest endpoints read through, which takes no such view for the account's state: `reading_in_progress`. Here
    // over a chain that knows when the coins landed (the mock's balances have no history), without its wait.
    const landed = new Map<string, number>()
    const history = { height: proxy.chain.height, queryAt: proxy.chain.queryAt,
      balancesAt: async (account: string, height: number) => (height < (landed.get(account) ?? 0) ? new Map<string, bigint>() : proxy.chain.balancesAt(account, height)) }
    const strict = watcherOver(lagging, { attest: { ...lagging.node.attestDeps, accounting: settledAccounting(accounting, createSettledReading({ chain: history, maxWaitMs: 0 })) } })
    const early = armed(5n * RUNE)
    assert.equal((await strict.watcher.offer(early.kit)).status, 202)
    proxy.fund(early.account.address, 'rune', 8n * RUNE)
    landed.set(early.account.address, proxy.height)
    await strict.watcher.tick()
    for (const blocks of [2, 2, 4, 8]) {
      proxy.advance(blocks)
      // The reading ends a block before the coins, however far the chain has moved on.
      control.behind = proxy.height - landed.get(early.account.address)! + 1
      const round = await strict.watcher.tick()
      assert.deepEqual([round.returned, round.refused], [0, 0])
    }
    assert.deepEqual([strict.store.list().map(entry => [entry.attempts, entry.last]), proxy.balance(early.account.address, 'rune'), screenings(lagging, early.account), lagging.log.filter(line => /were not returned/.test(line))],
      [[[0, 'unavailable:reading']], 8n * RUNE, [], []], 'the kit stays, nothing counted, no line on the record, no refusal said')
    // A reading a block behind the tip that holds the coins is the account's state (nothing of it moved since): it is used.
    control.behind = 1
    proxy.advance(16)
    assert.equal((await strict.watcher.tick()).returned, 1)
    assert.deepEqual([proxy.balance(early.account.address, 'rune'), screenings(lagging, early.account)], [0n, ['granted']])
    control.behind = 0
    const behind = await due()
    let sentBefore = proxy.state.txs.length
    // A part of the deposit landed after the reading: the kit is not used on the rest. No verdict, asked again.
    control.unread = 3n * RUNE
    assert.deepEqual([(await watcher.tick()).returned, (await watcher.tick()).refused], [0, 0])
    untouched(behind, sentBefore)
    // All but a late crumb is read: the deposit returns, and the crumb the reading does not hold yet stays on the account.
    control.unread = 1n
    proxy.advance(32)
    assert.equal((await watcher.tick()).returned, 1)
    assert.deepEqual([proxy.balance(behind.account.address, 'rune'), screenings(lagging, behind.account)], [1n, ['granted']])
    control.unread = 0n
    // A swap of the account is still running and may yet take the coin (the accounting holds it back until the swap ended): nothing is
    // refused, and the attest route says so too (`503 swap_in_progress`, no line on the record).
    const swapping = await due()
    sentBefore = proxy.state.txs.length
    control.swap = 1n
    assert.deepEqual([(await watcher.tick()).returned, (await watcher.tick()).refused], [0, 0])
    untouched(swapping, sentBefore)
    const leaf = await post(lagging.base, '/attest/screened-return', { account: swapping.account.address, account_nonce: 0,
      slots: [{ k: 0, inner: swapping.account.slot(0).inner, denom: 'rune', amount: (8n * RUNE).toString() }] })
    assert.deepEqual([leaf.status, leaf.body.code, leaf.body.kind, leaf.headers.get('retry-after')], [503, 'ATTESTATION_UNAVAILABLE', 'swap_in_progress', '30'])
    untouched(swapping, sentBefore)
    control.swap = 0n
    proxy.advance(4)
    assert.equal((await watcher.tick()).returned, 1)
    // Eight times in a row the accounting does not answer (busy, a reading in progress, a service away). The kit's bound here is two
    // refusals: none of the eight is one.
    const busy = await due()
    sentBefore = proxy.state.txs.length
    control.unavailable = 8
    for (let round = 0; round < 8; round++) {
      const result = await watcher.tick()
      assert.deepEqual([result.returned, result.refused, result.dropped], [0, 0, 0], `round ${round}`)
      proxy.advance(100)
    }
    assert.equal(control.unavailable, 0, 'all eight were asked for')
    untouched(busy, sentBefore)
    assert.equal((await watcher.tick()).returned, 1)
    // The proxy knows the account, the accounting does not yet (its own list of accounts is behind): not a refusal of the account.
    const fresh = await due()
    sentBefore = proxy.state.txs.length
    control.unknown = true
    assert.deepEqual([(await watcher.tick()).refused, (await watcher.tick()).returned], [0, 0])
    untouched(fresh, sentBefore)
    control.unknown = false
    proxy.advance(4)
    assert.equal((await watcher.tick()).returned, 1)
  } finally { await lagging.close() }
})

test('a long tick: a return waits for its block, and a kit looked at after it is read afresh, its balance known as of the height read with it, never the tick\'s start', async () => {
  const { control, accounting } = steered()
  const slow = await startTestNode(proxy, { seed: 59, accounting, returnKits: { settleBlocks: 2, staggerBlocks: 0 }, limits })
  try {
    const first = armed(5n * RUNE)
    const later = armed(5n * RUNE)
    // The first kit's return takes three blocks to land, and the second account's coins arrive in that time.
    let waits = 1
    const { store, watcher } = watcherOver(slow, { send: async (deps, body, client) => {
      if (waits-- > 0) {
        proxy.fund(later.account.address, 'rune', 9n * RUNE)
        proxy.advance(3)
      }
      return relayRequest(deps, body, client)
    } })
    assert.deepEqual([(await watcher.offer(first.kit)).status, (await watcher.offer(later.kit)).status], [202, 202])
    proxy.fund(first.account.address, 'rune', 8n * RUNE)
    await watcher.tick()
    proxy.advance(2)
    const started = proxy.height
    const round = await watcher.tick()
    assert.deepEqual([round.returned, store.size()], [1, 1])
    const landed = proxy.height
    assert.ok(landed >= started + 3)
    // The second kit was read after the first one's return: its coins are seen, and they stand since `landed`, not since the tick began.
    // Counted from the tick's start they would be "settled" now, and the node would ask for a leaf on a reading that cannot hold them.
    const askedOf = () => control.asked.filter(call => call.account === later.account.address).map(call => call.height)
    assert.deepEqual(askedOf(), [])
    proxy.advance(1)
    assert.equal((await watcher.tick()).returned, 0)
    assert.deepEqual(askedOf(), [], 'one block after it landed: not settled, nothing asked')
    proxy.advance(1)
    assert.equal((await watcher.tick()).returned, 1)
    assert.ok(askedOf().every(height => height >= landed + 2), 'asked only once the balance had stood its two blocks')
    assert.deepEqual([proxy.balance(later.account.address, 'rune'), screenings(slow, later.account)], [0n, ['granted']])
  } finally { await slow.close() }
})

test('what the relay would refuse is asked before the leaf: the relayer at its balance floor, the hourly cap of new money; no leaf and no line on the record for a return that cannot be sent', async () => {
  let atFloor = true
  const relay = { ...node.node.relayDeps, sponsorship: { ...node.node.relayDeps.sponsorship!, belowFloor: (balance: bigint, cost?: bigint) => atFloor || node.node.relayDeps.sponsorship!.belowFloor(balance, cost) } }
  const { store, watcher } = watcherOver(node, { relay })
  const due = async () => {
    const item = armed(5n * RUNE)
    assert.equal((await watcher.offer(item.kit)).status, 202)
    proxy.fund(item.account.address, 'rune', 8n * RUNE)
    await watcher.tick()
    proxy.advance(2)
    return item
  }
  const floored = await due()
  const sentBefore = proxy.state.txs.length
  for (const blocks of [0, 600, 600, 600]) {
    proxy.advance(blocks)
    await node.node.monitor.refresh()
    assert.deepEqual([(await watcher.tick()).returned, store.list()[0].last, store.list()[0].attempts], [0, 'relay:balance_floor', 0])
  }
  assert.deepEqual([proxy.state.txs.length, screenings(node, floored.account), proxy.balance(floored.account.address, 'rune')], [sentBefore, [], 8n * RUNE], 'no leaf was made: nothing granted, nothing sent')
  atFloor = false
  proxy.advance(600)
  await node.node.monitor.refresh()
  assert.equal((await watcher.tick()).returned, 1)
  assert.deepEqual(screenings(node, floored.account), ['granted'])
  // The hourly cap of new money is reached (that return was the hour's one): the next kit waits for the next window, without a leaf.
  proxy.advance(600 - (proxy.height % 600))
  const opener = await due()
  proxy.setMimir('deposit_cap', 1)
  await node.node.monitor.refresh()
  assert.equal((await watcher.tick()).returned, 1, 'the window\'s first return')
  const capped = await due()
  await node.node.monitor.refresh()
  assert.deepEqual([(await watcher.tick()).returned, store.list()[0].last, screenings(node, capped.account), proxy.balance(capped.account.address, 'rune')], [0, 'relay:deposit_cap', [], 8n * RUNE])
  proxy.setMimir('deposit_cap', 0)
  proxy.advance(100)
  await node.node.monitor.refresh()
  assert.equal((await watcher.tick()).returned, 1)
  assert.deepEqual([screenings(node, opener.account), screenings(node, capped.account)], [['granted'], ['granted']])
})

test('the split respects the denomination\'s min_deposit where it is above the order\'s minimum: a part below it goes to the last slot, a balance below it is not due; a disabled denomination takes no kit', async () => {
  // The DAO's min_deposit for the denomination is 6 RUNE; the order's minimum is 5.
  let enabled = true
  const chain = { ...proxy.chain, denomConfig: async (denom: string) => ({ ...await proxy.chain.denomConfig(denom), minDeposit: 6n * RUNE, enabled }) }
  const { store, watcher } = watcherOver(node, { chain })
  const item = armed(5n * RUNE, [0, 1, 2], [QUARTER, QUARTER])
  enabled = false
  const off = await watcher.offer(item.kit)
  assert.deepEqual([off.status, off.body.kind], [400, 'denom_disabled'])
  enabled = true
  assert.equal((await watcher.offer(item.kit)).status, 202)
  // 5.5 RUNE: enough for the order, not for the proxy (`BelowMinimum`). Not due: nothing is asked of the screening.
  proxy.fund(item.account.address, 'rune', 550_000_000n)
  const sentBefore = proxy.state.txs.length
  for (const blocks of [0, 2, 2]) {
    proxy.advance(blocks)
    assert.equal((await watcher.tick()).returned, 0)
  }
  assert.deepEqual([proxy.state.txs.length, screenings(node, item.account), store.list()[0].attempts], [sentBefore, [], 0])
  // 20 RUNE: the quarters are 5 RUNE each, below min_deposit, so both go to the last slot (with the order's minimum alone they would
  // be two slots of 5 that the proxy refuses).
  proxy.fund(item.account.address, 'rune', 1_450_000_000n)
  proxy.advance(1)
  await watcher.tick()
  // The DAO disables the denomination meanwhile: no return, no leaf, and the kit waits.
  enabled = false
  proxy.advance(2)
  assert.deepEqual([(await watcher.tick()).returned, store.list()[0].last, screenings(node, item.account)], [0, 'relay:denom_disabled', []])
  enabled = true
  proxy.advance(600)
  await node.node.monitor.refresh()
  assert.equal((await watcher.tick()).returned, 1)
  const slots = (lastTx().messages[0].msg as { return: Record<string, any> }).return.slots as Array<{ k: number; coin: { amount: string } }>
  assert.deepEqual(slots.map(slot => [slot.k, slot.coin.amount]), [[2, (20n * RUNE).toString()]])
})

test('a stranger\'s unit a block does not hold a deposit up: a balance that grows by a crumb keeps its settle wait; a real change starts it again', async () => {
  const { watcher } = watcherOver(node, { settleBlocks: 3 })
  const item = armed(5n * RUNE)
  assert.equal((await watcher.offer(item.kit)).status, 202)
  proxy.fund(item.account.address, 'rune', 20n * RUNE)
  await watcher.tick()
  // One base unit lands in every block. (Before, each restarted the wait: the deposit never returned.)
  for (const expected of [0, 0, 1]) {
    proxy.fund(item.account.address, 'rune', 1n)
    proxy.advance(1)
    assert.equal((await watcher.tick()).returned, expected)
  }
  assert.equal(proxy.balance(item.account.address, 'rune'), 0n, 'the deposit and the crumbs the reading holds')
  // More than a thousandth of what stood is no crumb (coins arriving in parts): the wait starts again from there.
  const parts = armed(5n * RUNE)
  assert.equal((await watcher.offer(parts.kit)).status, 202)
  proxy.fund(parts.account.address, 'rune', 20n * RUNE)
  await watcher.tick()
  proxy.advance(2)
  proxy.fund(parts.account.address, 'rune', 1n * RUNE)
  for (const expected of [0, 0, 0, 1]) {
    proxy.advance(1)
    assert.equal((await watcher.tick()).returned, expected)
  }
  assert.equal((lastTx().messages[0].msg as { return: Record<string, any> }).return.slots[0].coin.amount, (21n * RUNE).toString())
})

test('nodes are staggered: each waits its own 0 to 2 blocks more for an account, the same at every look and after a restart, so that several holding the kit seldom send in one block', async () => {
  const { control, accounting } = steered()
  // An accounting that never answers: the first block a node asks it is the block it would have sent in.
  control.unavailable = Number.MAX_SAFE_INTEGER
  const items = [1, 2, 3, 4].map(() => armed(5n * RUNE))
  const operators = [address(601), address(602), address(603)]
  const watchers = [...operators, operators[0]].map(operator => watcherOver(node, { attest: { ...node.node.attestDeps, operator, accounting }, settleBlocks: 2, staggerBlocks: 2 }).watcher)
  for (const watcher of watchers) for (const item of items) assert.equal((await watcher.offer(item.kit)).status, 202)
  for (const item of items) proxy.fund(item.account.address, 'rune', 8n * RUNE)
  const seenAt = proxy.height
  const firstAsk: number[][] = watchers.map(() => [])
  for (let block = 0; block <= 6; block++) {
    for (const [index, watcher] of watchers.entries()) {
      const before = control.asked.length
      await watcher.tick()
      for (const call of control.asked.slice(before)) {
        const item = items.findIndex(entry => entry.account.address === call.account)
        firstAsk[index][item] ??= proxy.height - seenAt - 2
      }
    }
    proxy.advance(1)
  }
  // Every node asked for every account, 0 to 2 blocks after the settle wait.
  assert.ok(firstAsk.every(delays => delays.length === items.length && delays.every(delay => [0, 1, 2].includes(delay))), JSON.stringify(firstAsk))
  // The same operator (a restart) waits the same; the delays differ between nodes and between accounts.
  assert.deepEqual(firstAsk[3], firstAsk[0])
  assert.ok(new Set(firstAsk.slice(0, 3).flat()).size > 1, JSON.stringify(firstAsk))
  assert.ok(items.some((_item, index) => new Set(firstAsk.slice(0, 3).map(delays => delays[index])).size > 1), 'for some account the three nodes do not all send in one block')
  // No stagger asked for: every node at the settle wait's end.
  assert.throws(() => watcherOver(node, { staggerBlocks: -1 }), /staggerBlocks/)
})

test('quotas: a client\'s allowance of the day and the day\'s total answer 429; a kit the node holds is answered again whatever the quotas say', async () => {
  const kits = [1, 2, 3].map(() => armed(RUNE).kit)
  const statuses = async (target: TestNode, bodies: unknown[]) => {
    const answers = []
    for (const body of bodies) {
      const answer = await post(target.base, '/return-kit', body)
      answers.push(answer.status === 429 ? `429 ${answer.body.code} ${answer.body.kind} ${answer.headers.get('retry-after')}` : String(answer.status))
    }
    return answers
  }
  // Two kits a client a day: the third is refused, the first two are still answered, and a body that is no kit costs the client nothing.
  const perClient = await startTestNode(proxy, { seed: 55, accounting: screened.accounting, returnKits: {}, limits: { returnKitsPerClientPerMinute: 10_000, returnKitsPerClientPerDay: 2 } })
  // The day's total over all clients.
  const perDay = await startTestNode(proxy, { seed: 56, accounting: screened.accounting, returnKits: { perDay: 2 }, limits })
  try {
    assert.deepEqual(await statuses(perClient, [{ v: 1 }, kits[0], kits[1], kits[2], kits[0], kits[1]]), ['400', '202', '202', '429 BUSY kit_allowance 600', '202', '202'])
    assert.deepEqual(await statuses(perDay, [kits[0], kits[0], kits[1], kits[2], kits[1]]), ['202', '202', '202', '429 BUSY kit_quota_total 3600', '202'])
    assert.deepEqual([perClient, perDay].map(item => item.node.returnKits!.status().kept), [2, 2])
  } finally { await Promise.all([perClient, perDay].map(item => item.close())) }
})

test('a full store: the oldest kit of a swap that was never paid makes room; when every kit is funded it takes no more, and it tells nothing of what it holds to who cannot build a kit', async () => {
  const [first, second_, third, fourth, fifth] = [1, 2, 3, 4, 5].map(() => armed(5n * RUNE))
  const capped = await startTestNode(proxy, { seed: 57, accounting: screened.accounting, returnKits: { maxKits: 2, settleBlocks: 2, staggerBlocks: 0 }, limits })
  const offer = async (body: unknown) => {
    const answer = await post(capped.base, '/return-kit', body)
    return [answer.status, answer.body.kind ?? answer.body.code ?? 'accepted']
  }
  const madeUp = (item: typeof first) => ({ ...item.kit, slots: [{ ...item.account.slot(0), inner: 'cd'.repeat(32) }] })
  try {
    assert.deepEqual([await offer(first.kit), await offer(second_.kit)], [[202, 'accepted'], [202, 'accepted']])
    // Full, and neither swap was paid: the older kit makes room for the new one. Its owner's page returns as before, or hands the kit over again.
    proxy.advance(1)
    assert.deepEqual([await offer(third.kit), capped.node.returnKits!.status().kept], [[202, 'accepted'], 2])
    assert.deepEqual([await offer(second_.kit), await offer(third.kit)], [[202, 'accepted'], [202, 'accepted']], 'both held kits are still answered')
    // A unit of dust on an account is no payment (anyone can send it): that kit still makes room.
    proxy.fund(second_.account.address, 'rune', 1n)
    proxy.advance(1)
    await capped.node.returnKits!.tick()
    assert.deepEqual([await offer(first.kit), capped.node.returnKits!.status().kept], [[202, 'accepted'], 2], 'the dusted kit went, the first is back')
    // Both held swaps are paid (their coins are held back by the screening, so the kits stay): neither makes room any more.
    for (const item of [third, first]) {
      proxy.fund(item.account.address, 'rune', 8n * RUNE)
      screened.holdBack(item.account.address, 'rune', 8n * RUNE)
    }
    proxy.advance(1)
    await capped.node.monitor.refresh()
    await capped.node.returnKits!.tick()
    // Every kit is of a funded account: none makes room, and the store takes no more.
    assert.deepEqual([await offer(fourth.kit), await offer(second_.kit)], [[429, 'kit_store_full'], [429, 'kit_store_full']])
    assert.deepEqual([await offer(first.kit), await offer(third.kit)], [[202, 'accepted'], [202, 'accepted']])
    // The probe: a made-up kit gets the same `400` for an account the store holds a kit for, for one it let go, and for one it never
    // saw. Only a kit that passes the chain's checks is told `429` (full) or `409` (another one is held).
    assert.deepEqual([await offer(madeUp(first)), await offer(madeUp(second_)), await offer(madeUp(fifth))], [[400, 'bad_slot'], [400, 'bad_slot'], [400, 'bad_slot']])
    assert.deepEqual(await offer({ ...third.kit, split: [], slots: [third.account.slot(3)] }), [409, 'KIT_EXISTS'])
    assert.deepEqual(await offer(fifth.kit), [429, 'kit_store_full'])
  } finally { await capped.close() }
})

test('errata E-84: a token of the default class takes a kit and is returned like RUNE, at the class\'s min_deposit; without the class it takes none, as before', async () => {
  const account = newAccount()
  const expiry = setOrder(account, 1, 5n * RUNE, { denom: 'btc-btc' })
  const kit = { ...kitOf(account, 1, [0], [], expiry), denom: 'btc-btc' }
  // No `*` entry: a denomination the proxy does not list by name takes no kit (release B, or a release C proxy without a class).
  const none = await post(node.base, '/return-kit', kit)
  assert.deepEqual([none.status, none.body.code, none.body.kind], [400, 'INVALID_REQUEST', 'denom'])
  // The DAO sets the default class: the same kit is taken, and the coins are returned into its slot as the node's own transaction.
  proxy.setDefaultClass({ minDeposit: 2n * RUNE })
  try {
    assert.equal((await proxy.chain.denomConfig('btc-btc')).minDeposit, 2n * RUNE)
    assert.deepEqual(await proxy.chain.denoms(), ['rune'], 'the class is no denomination of its own')
    const taken = await post(node.base, '/return-kit', kit)
    assert.deepEqual([taken.status, taken.body], [202, { accepted: true, until: expiry }])
    proxy.fund(account.address, 'btc-btc', 30n * RUNE)
    for (const blocks of [1, 1]) {
      proxy.advance(blocks)
      assert.equal((await watcherOf(node).tick()).returned, 0)
    }
    proxy.advance(1)
    assert.equal((await watcherOf(node).tick()).returned, 1)
    const sent = (lastTx().messages[0].msg as { return: Record<string, any> }).return
    assert.deepEqual([sent.account, sent.attestation.node, sent.slots], [account.address, node.operator, [{ ...account.slot(0), coin: { denom: 'btc-btc', amount: (30n * RUNE).toString() } }]])
    const event = proxy.state.events[proxy.state.events.length - 1] as Record<string, unknown>
    assert.deepEqual([event.action, event.leaf, event.own_funds], ['hops_return', 'screened', false])
    assert.equal(proxy.balance(account.address, 'btc-btc'), 0n)
  } finally {
    proxy.setDefaultClass(undefined)
  }
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
