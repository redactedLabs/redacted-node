import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { accountCreateDigest, accountCreateFundDigest } from '../protocol/signed'
import { createTestAccount, createTestOwner, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Errata E-77 (2), row 26f: review item 01-0 of finding 01 as a regression test. Under row 26 alone a stranger's note funded a victim's account that did not exist yet, through a
// real node's /relay, with the victim's parameters and pop_safe copied byte for byte: it landed with `consent = create`, which every node counts as the owner's own money
// (`hops_spend#fund@create`, proxyDialect.ts), and the owner's own creation was then refused. Now `consent = create` means the new account's safe key signed this fund's notes.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const victim = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 51), d: Buffer.alloc(32, 52), home: address(90), rescue: address(91) })
const stranger = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 53), d: Buffer.alloc(32, 54), home: address(92), rescue: address(93) })
const newSession = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 55), d: Buffer.alloc(32, 56), home: address(95), rescue: address(96) })
const wallet = address(94)
let node: TestNode
let counter = 0

test.before(async () => {
  proxy.fund(wallet, 'rune', 10_000n * RUNE)
  node = await startTestNode(proxy, { seed: 61, holdPick: low => low })
})
test.after(async () => { await node?.close() })

type Owner = typeof victim
type Account = ReturnType<typeof createTestAccount>
type Note = ReturnType<typeof victim.deposit>

const noteOf = async (owner: Owner, amount = 20n * RUNE): Promise<Note> => (await depositThrough(proxy, node.base, wallet, [owner.deposit(counter++, 'rune', amount)]))[0]
const fundOf = (owner: Owner, input: Note, account: Account, create: Record<string, unknown>) => {
  const change = owner.change(input.nf, undefined, 'rune', input.amount - RUNE)
  return withMockProof({ fund: {
    nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
    account: account.address, denom: 'rune', amount: RUNE.toString(), create, relayer: node.operator, expiry_height: proxy.height + 100,
  } }, chainContextOf(proxy))
}
const spendsSince = (start: number) => proxy.state.events.slice(start).filter(event => event.action === 'hops_spend')

test('a stranger\'s note with the victim\'s copied proof is refused at /relay before any gas, whichever proof was copied, and no consent = create appears; the owner\'s own creation then lands', async () => {
  const account = createTestAccount(proxy.deployment, victim, 0, CHECKSUM)
  const [strangersNote, victimsNote] = [await noteOf(stranger), await noteOf(victim)]
  const txs = proxy.state.txs.length
  const events = proxy.state.events.length
  // Both proofs a watcher can copy: of the owner's create_account (row 26), and of the owner's own fund, over the owner's notes (row 26f).
  for (const copied of [account.params, account.fundParams([victimsNote.nf])]) {
    for (const extra of [{}, { hold: { max_blocks: 50 } }]) {
      const refused = await post(node.base, '/relay', { msgs: [fundOf(stranger, strangersNote, account, copied).message], ...extra })
      assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [400, 'INVALID_SIGNATURE', 'pop_safe'], JSON.stringify(refused.body))
    }
  }
  assert.equal(proxy.state.txs.length, txs, 'nothing of it was sent')
  // Sent straight to the proxy, past the node: the same refusal, by the contract.
  for (const copied of [account.params, account.fundParams([victimsNote.nf])]) {
    await assert.rejects(proxy.submitterFor(node.relayer).submit(fundOf(stranger, strangersNote, account, copied).tx(proxy), { funds: [{ denom: 'rune', amount: '1000000' }] }),
      (error: { log?: string }) => error.log?.includes('InvalidSignature') === true)
  }
  assert.deepEqual(spendsSince(events), [], 'no hops_spend, so no consent = create')
  assert.equal(proxy.state.accounts.has(account.address), false, 'and no account')
  assert.equal(proxy.balance(account.address, 'rune'), 0n)
  // The stranger's note is still the stranger's, and the owner's creation was not taken from it.
  const own = await post(node.base, '/relay', { msgs: [fundOf(victim, victimsNote, account, account.fundParams([victimsNote.nf])).message] })
  assert.deepEqual([own.status, own.body.status], [200, 'submitted'], JSON.stringify(own.body))
  assert.deepEqual(spendsSince(events).map(event => event.consent), ['create'])
  assert.equal(proxy.balance(account.address, 'rune'), RUNE)
})

test('a held fund with create passes at intake and at its send, with consent = create; a copied proof gets no place in the store', async () => {
  const account = createTestAccount(proxy.deployment, victim, 1, CHECKSUM)
  const [mine, theirs] = [await noteOf(victim), await noteOf(stranger)]
  const size = node.node.holds.size()
  const copied = await post(node.base, '/relay', { msgs: [fundOf(stranger, theirs, account, account.fundParams([mine.nf])).message], hold: { max_blocks: 50 } })
  assert.deepEqual([copied.status, copied.body.kind], [400, 'pop_safe'], JSON.stringify(copied.body))
  assert.equal(node.node.holds.size(), size)
  const held = await post(node.base, '/relay', { msgs: [fundOf(victim, mine, account, account.fundParams([mine.nf])).message], hold: { max_blocks: 50 } })
  assert.deepEqual([held.status, held.body.status], [200, 'held'], JSON.stringify(held.body))
  assert.equal(proxy.state.accounts.has(account.address), false, 'not yet')
  const events = proxy.state.events.length
  proxy.advance(1)
  await node.node.monitor.refresh()
  assert.equal(await node.node.holds.tick(), 1)
  assert.deepEqual(spendsSince(events).map(event => event.consent), ['create'])
  assert.equal(proxy.balance(account.address, 'rune'), RUNE)
})

test('the phrase rotation\'s move: the old session spends its own note into the new session\'s account, whose safe key signed that note: relayed, with consent = create', async () => {
  const account = createTestAccount(proxy.deployment, newSession, 0, CHECKSUM)
  // `victim` plays the old session: a note of another phrase, as in the stranger's fund above; what differs is who signed over it.
  const moved = await noteOf(victim)
  const events = proxy.state.events.length
  const answer = await post(node.base, '/relay', { msgs: [fundOf(victim, moved, account, account.fundParams([moved.nf])).message] })
  assert.deepEqual([answer.status, answer.body.status], [200, 'submitted'], JSON.stringify(answer.body))
  assert.deepEqual(spendsSince(events).map(event => event.consent), ['create'])
  assert.equal(proxy.balance(account.address, 'rune'), RUNE)
  assert.equal((await proxy.chain.account(account.address))!.safeVk.length, 32)
})

test('the row 26f vector (hops-proxy and vault-core tests/e77_fund_create_pop.rs), beside row 26 for the same inputs: the node signs and checks the same digests', () => {
  const deployment = { deploymentId: new Uint8Array(32).fill(0x11), chainId: 'thorchain-1', proxy: 'thor1proxy' }
  const salt = new Uint8Array(32).fill(0x22)
  const nullifiers = [new Uint8Array(32).fill(0x33), new Uint8Array(32).fill(0x44)]
  assert.equal(toHex(accountCreateFundDigest(deployment, 'thor1account', salt, nullifiers)), 'ef28c13bcbe0d0a0e89865576a0eb505350ceb14665821d2fbd506019099dc47')
  assert.equal(toHex(accountCreateDigest(deployment, 'thor1account', salt)), 'c287a3ee59a845d50306e7df7e7e866c7545a2ede9f952f12c582c7ecc9f3e89')
  // The nullifiers count and in message order: the other order, or fewer, is another digest.
  assert.notEqual(toHex(accountCreateFundDigest(deployment, 'thor1account', salt, [...nullifiers].reverse())), 'ef28c13bcbe0d0a0e89865576a0eb505350ceb14665821d2fbd506019099dc47')
  assert.notEqual(toHex(accountCreateFundDigest(deployment, 'thor1account', salt, nullifiers.slice(0, 1))), 'ef28c13bcbe0d0a0e89865576a0eb505350ceb14665821d2fbd506019099dc47')
})
