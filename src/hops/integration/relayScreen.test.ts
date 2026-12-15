import assert = require('node:assert/strict')
import test = require('node:test')

import { V2ScreeningRefusedError, V2ScreeningUnavailableError } from '../../v2/screening/errors'
import { Screener } from '../../v2/screening/screener'
import { createTestAccount, createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { address, chainContextOf, depositThrough, listScreener, post, startMock, startTestNode, TestNode } from '../testing/harness'

// D16 (errata E-55): the relay screen at the node level. A listed payee refuses the relay before any gas is paid, on every message kind
// that pays one (a withdrawal, a SLOW request, a Spending account's bank send, a contract message naming the address, a THORChain memo),
// with a typed code; a clean one relays; an exit is screened on the last verified snapshot at any age, so an Ozone outage never closes
// withdrawals; the operator's extra list adds refusals. A node policy: the mock proxy itself takes every payee.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 41), d: Buffer.alloc(32, 42), home: address(270), rescue: address(271) })
const depositor = address(280)
const listed = address(281)
const clean = address(282)
const extra = address(283)
let node: TestNode
let notes: ReturnType<typeof owner.deposit>[]

/** Ozone is down: nothing but an exit (rule 8: the last verified snapshot at any age) gets a verdict. */
const outage = (flagged: Set<string>): Screener => {
  const base = listScreener(flagged)
  return {
    ...base,
    async screen(targets, options) {
      if (!options?.exit) throw new V2ScreeningUnavailableError()
      return base.screen(targets, options)
    },
    async verdicts(targets, options) {
      if (!options?.exit) throw new V2ScreeningUnavailableError()
      return base.verdicts(targets, options)
    },
  }
}

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  node = await startTestNode(proxy, { seed: 31, screener: listScreener(new Set([listed])), relayScreenExtraList: new Set([`THOR:${extra}`]) })
  notes = await depositThrough(proxy, node.base, depositor, [0, 1, 2, 3, 4, 5, 6].map(counter => owner.deposit(counter, 'rune', 20n * RUNE)))
})
test.after(async () => { await node?.close() })

const built = (note: ReturnType<typeof owner.deposit>, recipient: string, relayer = node.operator) =>
  withMockProof(withdrawMessage(owner, proxy, note, { recipient, amount: 5n * RUNE, relayer, expiry: proxy.height + 100 }).message, chainContextOf(proxy))
const withdrawTo = (note: ReturnType<typeof owner.deposit>, recipient: string, relayer = node.operator) => built(note, recipient, relayer).message

test('a withdrawal to a listed recipient is refused before gas (403 RECIPIENT_REFUSED); to a clean one it relays; the operator\'s extra list refuses too', async () => {
  const txs = proxy.state.txs.length
  const refused = await post(node.base, '/relay', { msgs: [withdrawTo(notes[0], listed)] })
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [403, 'RECIPIENT_REFUSED', 'flagged'])
  assert.equal(proxy.state.txs.length, txs, 'nothing was sent')
  assert.equal(proxy.balance(listed, 'rune'), 0n)
  const extraRefused = await post(node.base, '/relay', { msgs: [withdrawTo(notes[0], extra)] })
  assert.deepEqual([extraRefused.status, extraRefused.body.code, extraRefused.body.kind], [403, 'RECIPIENT_REFUSED', 'listed'])
  const relayed = await post(node.base, '/relay', { msgs: [withdrawTo(notes[0], clean)] })
  assert.deepEqual([relayed.status, relayed.body.status], [200, 'submitted'], JSON.stringify(relayed.body))
  assert.equal(proxy.balance(clean, 'rune'), 5n * RUNE)
  // The mock proxy itself would have paid the listed address: the screen is the node's policy, not the chain's rule.
  proxy.execute(node.relayer, built(notes[1], listed).tx(proxy))
  assert.equal(proxy.balance(listed, 'rune'), 5n * RUNE)
})

test('a Spending account\'s calls: a bank send to a listed address, a contract message naming it and a THORChain memo paying it are refused; clean calls relay', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', 100n * RUNE)
  const contract = address(290, 32)
  const one = (denom: string, amount: bigint) => [{ denom, amount: amount.toString() }]
  const cases: Array<[string, unknown]> = [
    ['bank send', { bank_send: { to_address: listed, amount: one('rune', 1n * RUNE) } }],
    ['contract message', { wasm_execute: { contract_addr: contract, msg: Buffer.from(JSON.stringify({ send: { to: listed } })).toString('base64'), funds: one('rune', 1n * RUNE) } }],
    ['memo destination', { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: `=:ETH.ETH:${listed}` } }],
    ['memo affiliate', { thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: `=:ETH.ETH:${clean}::${listed}:10` } }],
  ]
  for (const [what, call] of cases) {
    const refused = await post(node.base, '/relay', { msgs: [account.callMessage(0, [call as never], proxy.height + 100)] })
    assert.deepEqual([refused.status, refused.body.code], [403, 'RECIPIENT_REFUSED'], what)
  }
  // Unreadable: a memo of a form the node does not know, refused as unscreenable.
  const odd = await post(node.base, '/relay', { msgs: [account.callMessage(0, [{ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo: 'name:x' } } as never], proxy.height + 100)] })
  assert.deepEqual([odd.status, odd.body.code, odd.body.kind], [403, 'RECIPIENT_REFUSED', 'unscreenable'])
  assert.equal(proxy.state.accounts.get(account.address)!.nonce, 0, 'nothing reached the chain')
  const relayed = await post(node.base, '/relay', { msgs: [account.callMessage(0, [{ bank_send: { to_address: clean, amount: one('rune', 1n * RUNE) } }], proxy.height + 100)] })
  assert.deepEqual([relayed.status, relayed.body.status], [200, 'submitted'], JSON.stringify(relayed.body))
})

test('an Ozone outage never closes withdrawals: exits are screened on the last verified snapshot at any age, and a listed one is still refused', async () => {
  const dark = await startTestNode(proxy, { seed: 32, screener: outage(new Set([listed])) })
  try {
    const relayed = await post(dark.base, '/relay', { msgs: [withdrawTo(notes[2], clean, dark.operator)] })
    assert.deepEqual([relayed.status, relayed.body.status], [200, 'submitted'], JSON.stringify(relayed.body))
    const refused = await post(dark.base, '/relay', { msgs: [withdrawTo(notes[3], listed, dark.operator)] })
    assert.deepEqual([refused.status, refused.body.code], [403, 'RECIPIENT_REFUSED'])
  } finally {
    await dark.close()
  }
  // A screener that refuses everything as unscreenable: the relay says so (nothing is assumed clean).
  const strict = await startTestNode(proxy, { seed: 33, screener: { ...listScreener(), async screen() { throw new V2ScreeningRefusedError('unscreenable') } } })
  try {
    const refused = await post(strict.base, '/relay', { msgs: [withdrawTo(notes[4], clean, strict.operator)] })
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [403, 'RECIPIENT_REFUSED', 'unscreenable'])
  } finally {
    await strict.close()
  }
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
