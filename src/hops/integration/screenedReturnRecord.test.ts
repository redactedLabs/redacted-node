import assert = require('node:assert/strict')
import test = require('node:test')

import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, post, startMock, startTestNode, TestNode } from '../testing/harness'

// `POST /attest/screened-return`, what a shortfall of the screening means (the split `issueScreenedReturn`, 2026-11-10): a slot the
// accounting does not cover only because a swap of the account is still running is no refusal (`503 swap_in_progress`, nothing on the
// record: the client asks again when the swap ended), and the record says `flagged` only where a listed source is behind a refusal
// (`flagged_source`, or what one was converted into, `converted_held_back`); value held back for a source that cannot be screened
// or named is recorded `unscreenable`. The answer to the client (`SCREENED_RETURN_REFUSED`, `sources_flagged`) is as before.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, admissionDelay: 600, returnDelay: 0, minDeposit: 1_000n, depositsWait: true })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 95), d: Buffer.alloc(32, 96), home: address(385), rescue: address(386) })
/** What the accounting holds back of the account's RUNE, by reason (holdBack.ts); the rest of the balance is shieldable. */
let held: Array<[string, bigint]> = []
const accounting: Pick<ShieldAccounting, 'account'> = {
  async account(subwallet) {
    const balance = proxy.balance(subwallet, 'rune')
    const heldBack = held.reduce((total, [, amount]) => total + amount, 0n)
    return { subwallet, height: proxy.height, coins: new Map([['rune', { denom: 'rune', balance, shieldable: balance - heldBack, heldBack, reasons: new Map(held) }]]),
      deficits: 0, shields: [], flaggedSources: [] } as unknown as Awaited<ReturnType<ShieldAccounting['account']>>
  },
}
let node: TestNode

test.before(async () => { node = await startTestNode(proxy, { seed: 71, accounting }) })
test.after(async () => { await node?.close() })

test('a shortfall of the screening: only a running swap is 503 swap_in_progress with nothing recorded; the record says flagged only for a listed source or what it was converted into', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', 20n * RUNE)
  const ask = async (amount: bigint, holds: Array<[string, bigint]>) => {
    held = holds
    const before = node.decisions.length
    const answer = await post(node.base, '/attest/screened-return', { account: account.address, account_nonce: 0,
      slots: [{ k: 0, inner: account.slot(0).inner, denom: 'rune', amount: amount.toString() }] })
    const recorded = node.decisions.slice(before).filter(decision => decision.screenedReturn).map(decision => `${decision.result} ${decision.screenedReturn!.outcome}${decision.screenedReturn!.kind ? ` ${decision.screenedReturn!.kind}` : ''}`)
    return [answer.status, answer.body.code, answer.body.kind ?? null, answer.headers.get('retry-after'), recorded]
  }
  const refusedAs = (result: string) => [403, 'SCREENED_RETURN_REFUSED', 'sources_flagged', null, [`${result} refused sources_flagged`]]
  const swapRunning = [503, 'ATTESTATION_UNAVAILABLE', 'swap_in_progress', '30', []]
  // A swap of the account may yet take 5 of its 20 RUNE. A return of all 20 is short only for that: asked again, nothing refused or recorded.
  assert.deepEqual(await ask(20n * RUNE, [['swap_in_progress', 5n * RUNE]]), swapRunning)
  // What the swap cannot take returns at once.
  assert.deepEqual((await ask(15n * RUNE, [['swap_in_progress', 5n * RUNE]])).slice(0, 2), [200, undefined])
  // A listed source, and what one was converted into: refused, and the record says flagged.
  assert.deepEqual(await ask(20n * RUNE, [['flagged_source', 1n]]), refusedAs('flagged'))
  assert.deepEqual(await ask(20n * RUNE, [['converted_held_back', 3n * RUNE]]), refusedAs('flagged'))
  // A source that cannot be screened, or named, or was not screened within the budget: refused the same, recorded as unscreenable.
  for (const reason of ['unscreenable_source', 'unattributed_source', 'too_many_sources', 'unfollowed_subwallet']) {
    assert.deepEqual(await ask(20n * RUNE, [[reason, 2n * RUNE]]), refusedAs('unscreenable'), reason)
  }
  // Both: a listed source decides the record.
  assert.deepEqual(await ask(20n * RUNE, [['unscreenable_source', 2n * RUNE], ['flagged_source', 1n]]), refusedAs('flagged'))
  // A running swap next to a held-back source. The slot is covered but for the swap: a wait, not a refusal.
  assert.deepEqual(await ask(15n * RUNE, [['swap_in_progress', 5n * RUNE], ['flagged_source', 2n * RUNE]]), swapRunning)
  // The slot is short beyond the swap: the source refuses it, whatever the swap does.
  assert.deepEqual(await ask(20n * RUNE, [['swap_in_progress', 5n * RUNE], ['flagged_source', 2n * RUNE]]), refusedAs('flagged'))
  assert.deepEqual(await ask(20n * RUNE, [['swap_in_progress', 5n * RUNE], ['unattributed_source', 2n * RUNE]]), refusedAs('unscreenable'))
  // Nothing held back: granted, recorded clean.
  assert.deepEqual((await ask(20n * RUNE, [])).slice(0, 2).concat([(await ask(20n * RUNE, []))[4]]), [200, undefined, ['clean granted']])
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
