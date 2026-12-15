import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { parseForcedExitJob } from '../node/forcedExit'
import { WatchtowerOwner } from '../node/watchtower'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Node-level integration: the watchtower role (spec §8.6) for an owner's own node that is not an active node: it reads
// the SLOW feed, finds the owner's requests by `V` locally, notifies, and vetoes (cancel, or home with home and hsalt)
// before the release; and forced-exit support (§6.6.5): it locks the notes, waits N_FORCED blocks, and sends the
// proof-free exit or the home-only withdrawal from the owner's own account.

const RUNE = 100_000_000n
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, nForced: 40, slowClassBlocks: { 0: 120, 1: 150, 2: 200, 3: 300 } })
const home = address(40)
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 51), d: Buffer.alloc(32, 52), home, rescue: address(41) })
const thief = address(42)
const depositor = address(43)
const ownerAccount = address(44)
let relay: TestNode
let notes: ReturnType<typeof owner.deposit>[]

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  proxy.fund(ownerAccount, 'rune', 10n * RUNE)
  relay = await startTestNode(proxy, { seed: 21 })
  notes = await depositThrough(proxy, relay.base, depositor, [0, 1, 2, 3, 4].map(counter => owner.deposit(counter, 'rune', 10n * RUNE)))
})
test.after(async () => { await relay?.close() })

/** A SLOW request (S only: a thief with the phrase) of `note` to `recipient`, relayed by the active node. */
const slowRequest = async (note: ReturnType<typeof owner.deposit>, recipient: string) => {
  const change = owner.change(note.nf, undefined, 'rune', 0n)
  const built = withMockProof({ slow_request: {
    nullifier: toHex(note.nf), root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), recipient, denom: 'rune',
    amount: note.amount.toString(), v: toHex(owner.veto.publicKey), slow_class: 1, hd: toHex(owner.hd), relayer: relay.operator, fee_authorization: null,
    expiry_height: proxy.height + 100,
  } }, chainContextOf(proxy))
  const answer = await post(relay.base, '/relay', { msgs: [built.message] })
  assert.equal(answer.body.status, 'submitted', JSON.stringify(answer.body))
  assert.ok(proxy.state.slows.has(toHex(note.nf)))
  return built
}

const towerOwner = (overrides: Partial<WatchtowerOwner>): WatchtowerOwner => ({
  label: 'my vault', v: toHex(owner.veto.publicKey), action: 'cancel', vetoKey: owner.veto, allow: new Set(), actBlocksBeforeRelease: 0, ...overrides,
})

test('watchtower: a thief\'s SLOW request under the owner\'s V is seen, notified and cancelled by a veto before its release', async () => {
  const tower = await startTestNode(proxy, { seed: 22, register: false, roles: ['watchtower'], watchtowerOwners: [towerOwner({})], ownerAccount })
  try {
    await slowRequest(notes[0], thief)
    const events = await tower.node.watchtower!.tick()
    assert.deepEqual(events.map(event => event.kind), ['seen', 'vetoed'])
    assert.equal(proxy.state.slows.has(toHex(notes[0].nf)), false, 'cancelled')
    assert.ok(proxy.state.events.some(event => event.action === 'hops_slow_cancel'))
    assert.ok(tower.notifications.some(line => line.startsWith('HOPS watchtower [my vault]') && line.includes('vetoed')))
    // The note stays the owner's (nothing was spent), and the thief got nothing even after the release height.
    proxy.advance(200)
    assert.equal(proxy.state.nullifiers.has(toHex(notes[0].nf)), false)
    assert.equal(proxy.balance(thief, 'rune'), 0n)
  } finally {
    await tower.close()
  }
})

test('watchtower: with home and hsalt it sends the request home (through the lanes); an allowed request of the owner is only notified', async () => {
  const tower = await startTestNode(proxy, {
    seed: 23, register: false, roles: ['watchtower'], ownerAccount,
    watchtowerOwners: [towerOwner({ action: 'home', home, hsalt: owner.hsalt, allow: new Set([toHex(notes[2].nf)]) })],
  })
  try {
    await slowRequest(notes[1], thief)
    await slowRequest(notes[2], address(45))
    const before = proxy.balance(home, 'rune')
    const events = await tower.node.watchtower!.tick()
    assert.deepEqual(events.map(event => `${event.nf.slice(0, 8)}:${event.kind}`).sort(),
      [`${toHex(notes[1].nf).slice(0, 8)}:seen`, `${toHex(notes[1].nf).slice(0, 8)}:vetoed`, `${toHex(notes[2].nf).slice(0, 8)}:allowed`].sort())
    assert.equal(proxy.balance(home, 'rune') - before, notes[1].amount, 'paid home')
    assert.ok(proxy.state.slows.has(toHex(notes[2].nf)), 'the owner\'s own request goes on')
  } finally {
    await tower.close()
  }
})

test('watchtower (E-25, E-29): the veto signs the request it vetoes; in Bunker-K a home veto (which needs the owner\'s openings) becomes a cancel', async () => {
  const note = owner.deposit(9, 'rune', 10n * RUNE)
  await depositThrough(proxy, relay.base, depositor, [note])
  const tower = await startTestNode(proxy, { seed: 26, register: false, roles: ['watchtower'], ownerAccount, watchtowerOwners: [towerOwner({ action: 'home', home, hsalt: owner.hsalt })] })
  try {
    const sent = await slowRequest(note, thief)
    proxy.setMode({ bunkerK: true })
    const before = proxy.balance(home, 'rune')
    const events = (await tower.node.watchtower!.tick()).filter(event => event.nf === toHex(note.nf))
    assert.deepEqual(events.map(event => event.kind), ['seen', 'vetoed'])
    assert.ok(proxy.state.events.some(event => event.action === 'hops_slow_cancel' && event.nf === toHex(note.nf)), 'cancelled, not sent home')
    assert.equal(proxy.balance(home, 'rune'), before)
    // E-25: the same request sent again is refused while its tombstone lives (the veto bound exactly that statement).
    proxy.setMode({ bunkerK: false })
    const again = await post(relay.base, '/relay', { msgs: [sent.message] })
    assert.deepEqual([again.status, again.body.code, again.body.kind], [409, 'CHAIN_REFUSED', 'SlowCancelled'])
  } finally {
    proxy.setMode({ bunkerK: false })
    await tower.close()
  }
})

test('watchtower: acting a set number of blocks before the release gives the owner time; the veto waits until then', async () => {
  const tower = await startTestNode(proxy, { seed: 24, register: false, roles: ['watchtower'], ownerAccount, watchtowerOwners: [towerOwner({ actBlocksBeforeRelease: 50 })] })
  try {
    await slowRequest(notes[3], thief)
    // (The feed also holds the earlier tests' requests under the same V: only this one is looked at here.)
    const mine = (events: Array<{ nf: string; kind: string }>) => events.filter(event => event.nf === toHex(notes[3].nf)).map(event => event.kind)
    assert.deepEqual(mine(await tower.node.watchtower!.tick()), ['seen'])
    assert.ok(proxy.state.slows.has(toHex(notes[3].nf)))
    proxy.advance(110)
    assert.deepEqual(mine(await tower.node.watchtower!.tick()), ['vetoed'])
    assert.equal(proxy.state.slows.has(toHex(notes[3].nf)), false)
  } finally {
    await tower.close()
  }
})

test('forced exit: a node that is not active locks the notes, audits the lineage (E-9), waits N_FORCED blocks and (E-67) home\'s own lock, then sends the proof-free exit to home from the owner\'s account', async () => {
  const note = notes[4]
  const index = proxy.state.notes.findIndex(entry => entry.cm === toHex(note.cm))
  const opened = [{ index, rho: toHex(note.rho), denom: 'rune', amount: note.amount.toString() }]
  const job = parseForcedExitJob({
    label: 'leave', nullifiers: [toHex(note.nf)], lock: true,
    audits: [{ lineage_audit: { opening: owner.opening(), notes: opened, ancestry: [] } }],
    then: { exit_reveal: { to: 'home', address: home, opening: owner.opening(), notes: opened, ancestry: [] } },
  })
  const tower = await startTestNode(proxy, { seed: 25, register: false, roles: ['watchtower'], ownerAccount, forcedExits: [job] })
  try {
    const before = proxy.balance(home, 'rune')
    let status = await tower.node.forced!.tick()
    assert.equal(status[0].state, 'waiting')
    assert.ok(proxy.state.exitLocks.has(toHex(note.nf)), 'locked')
    assert.equal(status[0].audited, 1, 'the lineage chunk went first')
    assert.ok(proxy.state.lineageOk.has(index))
    status = await tower.node.forced!.tick()
    assert.equal(status[0].state, 'waiting', 'not before N_FORCED')
    proxy.advance(40)
    // E-67: the tower's own lock started the clock but authorizes only the tower; home has not locked its note yet.
    status = await tower.node.forced!.tick()
    assert.equal(status[0].state, 'awaiting_payee')
    assert.equal(proxy.balance(home, 'rune'), before)
    proxy.execute(home, [{ exit_lock: { nullifiers: [toHex(note.nf)] } }])
    status = await tower.node.forced!.tick()
    assert.equal(status[0].state, 'submitted')
    assert.equal(proxy.balance(home, 'rune') - before, note.amount)
    assert.ok(proxy.state.nullifiers.has(toHex(note.nf)))
    // A relay node that scanned the exit refuses another exit of the same note (finding G-5: under a made-up nk it would pay again).
    for (let round = 0; round < 10; round++) await relay.node.scanner!.tick()
    const again = { exit_reveal: { to: 'home', address: home, opening: { ...owner.opening(), nk: '5a'.repeat(32) }, notes: opened, ancestry: [] } }
    const refused = await post(relay.base, '/relay', { msgs: [again] })
    assert.deepEqual([refused.status, refused.body.code], [409, 'NOTE_EXITED'])
  } finally {
    await tower.close()
  }
  // A forced-exit job ends only in an exit reveal or a home-only withdrawal without a relayer.
  const withdraw = withdrawMessage(owner, proxy, note, { recipient: thief, amount: 1n, relayer: relay.operator, expiry: proxy.height + 10 }).message
  assert.throws(() => parseForcedExitJob({ label: 'x', nullifiers: [toHex(note.nf)], lock: true, then: withMockProof(withdraw, chainContextOf(proxy)).message }), /home-only/)
  // Its audits are lineage audits only.
  assert.throws(() => parseForcedExitJob({ label: 'x', nullifiers: [toHex(note.nf)], lock: true, audits: [{ exit_lock: { nullifiers: [toHex(note.nf)] } }],
    then: { exit_reveal: { to: 'home', address: home, opening: owner.opening(), notes: [{ index: 0, rho: toHex(note.rho), denom: 'rune', amount: '1' }], ancestry: [] } } }), /lineage_audit/)
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
