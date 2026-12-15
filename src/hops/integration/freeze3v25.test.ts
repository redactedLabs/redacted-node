import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { parseForcedExitJob } from '../node/forcedExit'
import { createTestOwner, TestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Node-level integration of freeze 3 v2.3 to v2.8 as the node meets them: errata E-67 (v2.8; it replaced the exit pins of E-29 /
// E-31a): an exit pays its address only with that address's own lock of every note, a rescue pin (the rescue wallet's lock with
// `hsalt`) refuses home, the Bunker modes keep their destination rule without an authorization; forced exits wait for the payee's
// lock and stop on a rescue pin, the relay dry-runs a reveal and refuses before any gas. E-24 (module accounts refused as recipients
// before any gas; a refused instalment parks its item, the crank goes on without it, and a redirect home brings it back into the walk).

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, nForced: 40, queueDelay: 60 })
const home = address(60)
const rescue = address(61)
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 71), d: Buffer.alloc(32, 72), home, rescue })
const noRescueHome = address(62)
const owner2 = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 73), d: Buffer.alloc(32, 74), home: noRescueHome })
const frontRunner = address(63)
const depositor = address(64)
const ownerAccount = address(65)
let relay: TestNode
let notes: Array<ReturnType<TestOwner['deposit']>>
let notes2: Array<ReturnType<TestOwner['deposit']>>

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  proxy.fund(ownerAccount, 'rune', 10n * RUNE)
  relay = await startTestNode(proxy, { seed: 31 })
  notes = await depositThrough(proxy, relay.base, depositor, [0, 1, 2, 3, 4, 5].map(counter => owner.deposit(counter, 'rune', 10n * RUNE)))
  notes[6] = (await depositThrough(proxy, relay.base, depositor, [owner.deposit(6, 'rune', 70n * RUNE)]))[0]
  notes.push(...await depositThrough(proxy, relay.base, depositor, [7, 8].map(counter => owner.deposit(counter, 'rune', 10n * RUNE))))
  notes2 = await depositThrough(proxy, relay.base, depositor, [0].map(counter => owner2.deposit(counter, 'rune', 10n * RUNE)))
})
test.after(async () => { await relay?.close() })

const opened = (note: ReturnType<TestOwner['deposit']>) => [{ index: proxy.state.notes.findIndex(entry => entry.cm === toHex(note.cm)), rho: toHex(note.rho), denom: 'rune', amount: note.amount.toString() }]
const reveal = (who: TestOwner, note: ReturnType<TestOwner['deposit']>, to: 'home' | 'rescue', destination: string) =>
  ({ exit_reveal: { to, address: destination, opening: who.opening(), notes: opened(note), ancestry: [] } })
const job = (label: string, who: TestOwner, note: ReturnType<TestOwner['deposit']>, to: 'home' | 'rescue', destination: string) =>
  parseForcedExitJob({ label, nullifiers: [toHex(note.nf)], lock: true, then: reveal(who, note, to, destination) })
const lockFrom = (sender: string, note: { nf: Uint8Array }, hsalt?: Uint8Array) =>
  proxy.execute(sender, [{ exit_lock: { nullifiers: [toHex(note.nf)], ...(hsalt ? { hsalt: toHex(hsalt) } : {}) } }])

test('E-67: a forced exit starts the clock with its own lock, waits for the payee\'s own lock (awaiting_payee), stops on a rescue pin, and pays nothing for a refusal', async () => {
  // A: home, but the owner's rescue wallet pinned the note to rescue (its lock with hsalt): refused from the next block on.
  lockFrom(rescue, notes[0], owner.hsalt)
  // B: rescue, which locked the note itself (no hsalt needed for its authorization).
  lockFrom(rescue, notes[1])
  // C: home; only the job's own lock (this node's) at first: no authorization until home locks.
  // D: an owner without a rescue, home locked; a stranger's lock with that owner's hsalt pins under the stranger's own Rd: binds nothing.
  lockFrom(frontRunner, notes2[0], owner2.hsalt)
  lockFrom(noRescueHome, notes2[0])
  // E: home; a stranger locked first (that started the clock), home locked as well.
  lockFrom(frontRunner, notes[3])
  lockFrom(home, notes[3])
  const jobs = [job('A', owner, notes[0], 'home', home), job('B', owner, notes[1], 'rescue', rescue), job('C', owner, notes[2], 'home', home),
    job('D', owner2, notes2[0], 'home', noRescueHome), job('E', owner, notes[3], 'home', home)]
  // E-29's `pin` in a job file is read and ignored; anything but a boolean is still refused.
  assert.doesNotThrow(() => parseForcedExitJob({ label: 'x', nullifiers: [toHex(notes[3].nf)], lock: true, pin: false, then: reveal(owner, notes[3], 'home', home) }))
  assert.throws(() => parseForcedExitJob({ label: 'x', nullifiers: [toHex(notes[3].nf)], lock: true, pin: 'home', then: reveal(owner, notes[3], 'home', home) }), /pin/)
  const tower = await startTestNode(proxy, { seed: 32, register: false, roles: ['watchtower'], ownerAccount, forcedExits: jobs })
  try {
    const sentBefore = proxy.state.txs.length
    let status = Object.fromEntries((await tower.node.forced!.tick()).map(entry => [entry.label, entry.state]))
    assert.deepEqual(status, { A: 'waiting', B: 'waiting', C: 'waiting', D: 'waiting', E: 'waiting' })
    // One lock went out (C's; the others were locked already), without `to` or `hsalt`: it authorizes this node, never the payee.
    assert.equal(proxy.state.txs.length - sentBefore, 1)
    const towerLock = proxy.state.events.filter(event => event.action === 'hops_exit_lock').at(-1)!
    assert.deepEqual([towerLock.nullifiers, towerLock.rescue_pin], [[toHex(notes[2].nf)], undefined])
    assert.equal(proxy.state.exitAuth.has(`${toHex(notes[2].nf)}#${home}`), false)
    proxy.advance(40)
    const balances = () => [proxy.balance(home, 'rune'), proxy.balance(rescue, 'rune'), proxy.balance(noRescueHome, 'rune')]
    const before = balances()
    const sent = proxy.state.txs.length
    status = Object.fromEntries((await tower.node.forced!.tick()).map(entry => [entry.label, entry.state]))
    assert.deepEqual(status, { A: 'pinned_elsewhere', B: 'submitted', C: 'awaiting_payee', D: 'submitted', E: 'submitted' })
    // Three reveals landed; A's and C's were refused (a production submitter's simulation refuses them before broadcast: no gas).
    assert.equal(proxy.state.txs.slice(sent).filter(tx => tx.code === 0).length, 3)
    assert.ok(tower.log.some(line => line.includes('forced exit [A] stopped')))
    let after = balances()
    assert.deepEqual([after[0] - before[0], after[1] - before[1], after[2] - before[2]], [notes[3].amount, notes[1].amount, notes2[0].amount])
    // C keeps waiting (said once) until home locks its note, then reveals; A stays stopped.
    status = Object.fromEntries((await tower.node.forced!.tick()).map(entry => [entry.label, entry.state]))
    assert.deepEqual([status.A, status.C], ['pinned_elsewhere', 'awaiting_payee'])
    assert.equal(tower.log.filter(line => line.includes('forced exit [C] waits for the payee')).length, 1)
    lockFrom(home, notes[2])
    status = Object.fromEntries((await tower.node.forced!.tick()).map(entry => [entry.label, entry.state]))
    assert.deepEqual([status.A, status.C], ['pinned_elsewhere', 'submitted'])
    after = balances()
    assert.equal(after[0] - before[0], notes[3].amount + notes[2].amount)
    assert.equal(proxy.state.nullifiers.has(toHex(notes[0].nf)), false, 'A was not revealed')
  } finally {
    await tower.close()
  }
})

test('E-67: the relay dry-runs a reveal: no payee lock is EXIT_NOT_AUTHORIZED, home under a rescue pin is DESTINATION_PINNED, a stranger\'s lock authorizes nothing; Bunker-K keeps its destination rule; all before any gas', async () => {
  const sent = proxy.state.txs.length
  // notes[0] carries the rescue pin (the forced-exit test): home is refused, whoever relays.
  const pinned = await post(relay.base, '/relay', { msgs: [reveal(owner, notes[0], 'home', home)] })
  assert.deepEqual([pinned.status, pinned.body.code], [409, 'DESTINATION_PINNED'])
  // notes[7]: nobody locked it; then a stranger did: neither authorizes home.
  const unlocked = await post(relay.base, '/relay', { msgs: [reveal(owner, notes[7], 'home', home)] })
  assert.deepEqual([unlocked.status, unlocked.body.code], [409, 'EXIT_NOT_AUTHORIZED'])
  lockFrom(frontRunner, notes[7])
  const stranger = await post(relay.base, '/relay', { msgs: [reveal(owner, notes[7], 'home', home)] })
  assert.deepEqual([stranger.status, stranger.body.code], [409, 'EXIT_NOT_AUTHORIZED'])
  // A rescue pin is the rescue wallet's own transaction: relayed (from this node) it would pin nothing and publish hsalt. Refused.
  const relayedPin = await post(relay.base, '/relay', { msgs: [{ exit_lock: { nullifiers: [toHex(notes[8].nf)], hsalt: toHex(owner.hsalt) } }] })
  assert.deepEqual([relayedPin.status, relayedPin.body.code], [400, 'RESCUE_PIN_NOT_RELAYED'])
  proxy.setMode({ bunkerK: true })
  await relay.node.monitor.refresh()
  try {
    const wrong = await post(relay.base, '/relay', { msgs: [reveal(owner, notes[8], 'home', home)] })
    assert.deepEqual([wrong.status, wrong.body.code], [409, 'BUNKER_DESTINATION'])
  } finally {
    proxy.setMode({ bunkerK: false })
    await relay.node.monitor.refresh()
  }
  assert.equal(proxy.state.txs.length, sent + 1, 'nothing was sent but the stranger\'s own lock')
  // Home locks notes[7] itself: the reveal relays (an active node: no N_FORCED wait) and pays home.
  lockFrom(home, notes[7])
  const before = proxy.balance(home, 'rune')
  const authorized = await post(relay.base, '/relay', { msgs: [reveal(owner, notes[7], 'home', home)] })
  assert.equal(authorized.body.status, 'submitted', JSON.stringify(authorized.body))
  assert.equal(proxy.balance(home, 'rune') - before, notes[7].amount)
  // The rescue's pin lock also authorizes rescue: the pinned note goes there.
  const right = await post(relay.base, '/relay', { msgs: [reveal(owner, notes[0], 'rescue', rescue)] })
  assert.equal(right.body.status, 'submitted', JSON.stringify(right.body))
  // In Bunker-K no authorization is needed: the mode fixes the destination (rescue, as this owner set one).
  proxy.setMode({ bunkerK: true })
  await relay.node.monitor.refresh()
  try {
    const bunker = await post(relay.base, '/relay', { msgs: [reveal(owner, notes[8], 'rescue', rescue)] })
    assert.equal(bunker.body.status, 'submitted', JSON.stringify(bunker.body))
  } finally {
    proxy.setMode({ bunkerK: false })
    await relay.node.monitor.refresh()
  }
})

test('E-24: a payout to a THORNode module account is refused before any gas; a refused instalment parks its item and a redirect home pays it', async () => {
  const config = await proxy.chain.config()
  assert.equal(config.refusedRecipients.length, 9)
  const asgard = config.refusedRecipients[0]
  const sent = proxy.state.txs.length
  const toModule = withMockProof(withdrawMessage(owner, proxy, notes[5], { recipient: asgard, amount: 1n * RUNE, relayer: relay.operator, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
  const refused = await post(relay.base, '/relay', { msgs: [toModule.message] })
  assert.deepEqual([refused.status, refused.body.code], [400, 'INVALID_RECIPIENT'])
  assert.equal(proxy.state.txs.length, sent)
  // A queued payout (above the instant lane) to a recipient whose bank refuses it at payout time.
  const recipient = address(66)
  const queued = withMockProof(withdrawMessage(owner, proxy, notes[6], { recipient, amount: 60n * RUNE, relayer: relay.operator, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
  assert.equal((await post(relay.base, '/relay', { msgs: [queued.message] })).body.status, 'submitted')
  const item = proxy.state.queue.find(entry => entry.recipient === recipient)!
  proxy.refusePayments(recipient)
  proxy.advance(61)
  assert.equal(await relay.node.queueCrank!.tick(), 'released', 'the crank lands; the refused instalment parks the item')
  assert.ok(proxy.state.events.some(event => event.action === 'hops_queue_parked' && event.id === item.id))
  assert.equal((await proxy.chain.queueItem(item.id))?.parked, true)
  assert.equal(await relay.node.queueCrank!.tick(), 'idle', 'a parked item makes no crank due')
  // As on the real proxy (`lanes::reply` takes it out of QUEUE_ORDER, which `queue` ranges over): no reading of the queue lists it, only `queue_item` shows it.
  assert.equal((await proxy.chain.queue('rune', undefined, 30)).some(entry => entry.id === item.id), false)
  assert.equal('parked' in relay.node.queueCrank!.status(), false, 'so the crank counts none')
  // Anyone may send it home (home wins); the node relays it and the next crank pays home.
  const redirect = { queue_redirect_home: { id: item.id, home, salt: toHex(owner.lsalt), proof: null } }
  assert.equal((await post(relay.base, '/relay', { msgs: [redirect] })).body.status, 'submitted')
  assert.equal((await proxy.chain.queueItem(item.id))?.parked, false)
  const before = proxy.balance(home, 'rune')
  assert.equal(await relay.node.queueCrank!.tick(), 'released')
  assert.equal(proxy.balance(home, 'rune') - before, 60n * RUNE)
  assert.equal(proxy.balance(recipient, 'rune'), 0n)
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
