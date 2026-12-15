import assert = require('node:assert/strict')
import test = require('node:test')
import { toBech32 } from '@cosmjs/encoding'

import { V2ScreeningRefusedError } from '../../v2/screening/errors'
import { Screener, ScreeningTarget } from '../../v2/screening/screener'
import { createTestAccount, createTestOwner } from '../testing/client'
import { address, listScreener, post, startMock, startTestNode, TestNode } from '../testing/harness'

// App round 20 (model-b-strict e492774e4, payout.ts) at the node level: a Spending account pays out to another chain with a THORChain
// deposit from the account (`account_call` with `thorchain_deposit`): a secured coin to its own chain as `SECURE-:<address>`, anything
// else as a swap `=:<ASSET>:<address>:<limit>` with THORChain's quote less 3 % as its limit. These are the account's own coins (its
// call, its own money): the call policy relays both forms from any Spending account, and the relay screen (D16) screens the native
// payout address on its own chain with Ozone before any gas is paid; a listed one refuses the relay, as does an address that is no
// address of the asset's chain (it could be a THORName, which can point elsewhere by the time THORChain pays).

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 61), d: Buffer.alloc(32, 62), home: address(380), rescue: address(381) })
const bytes20 = (seed: number) => Buffer.alloc(20, seed)
/** A native payout address on each chain the app pays out on (payout.ts NATIVE_ASSET), in the form THORNode reads. */
const PAYOUTS: Record<string, { asset: string; address: string }> = {
  BTC: { asset: 'BTC.BTC', address: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' },
  ETH: { asset: 'ETH.ETH', address: '0xd8da6bf26964af9d7eed9e03e53415d37aa96045' },
  BSC: { asset: 'BSC.BNB', address: '0x098b716b8aaf21512996dc57eb0615e2383e2f96' },
  AVAX: { asset: 'AVAX.AVAX', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
  BASE: { asset: 'BASE.ETH', address: '0x1111111111111111111111111111111111111111' },
  // (bech32 of the shape THORNode reads for Litecoin: `ltc1` and 39 to 87 data characters)
  LTC: { asset: 'LTC.LTC', address: toBech32('ltc', Buffer.alloc(21, 7)) },
  BCH: { asset: 'BCH.BCH', address: 'qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a' },
  DOGE: { asset: 'DOGE.DOGE', address: 'D5ERdEN1gsouFSs7zsq7VYJxyWP6dP28H1' },
  GAIA: { asset: 'GAIA.ATOM', address: toBech32('cosmos', bytes20(8)) },
  TRON: { asset: 'TRON.TRX', address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
  XRP: { asset: 'XRP.XRP', address: 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh' },
  ZEC: { asset: 'ZEC.ZEC', address: 't1Hxw6JqWMnhDK5jRCieg5bFHM2qt7UtQvu' },
}
const listed = PAYOUTS.BTC.address
let node: TestNode
let seen: ScreeningTarget[] = []

/** The list screener, keeping every target it was asked about (what the relay screen hands to Ozone). */
const recording = (): Screener => {
  const base = listScreener(new Set([listed]))
  return { ...base, async screen(targets, options) { seen.push(...targets); return base.screen(targets, options) } }
}

test.before(async () => {
  node = await startTestNode(proxy, { seed: 51, screener: recording() })
})
test.after(async () => { await node?.close() })

const RUNE_ASSET = { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }
const securedAsset = (asset: string) => {
  const [chain, symbol] = asset.split('.')
  return { chain, symbol, ticker: symbol.split('-')[0], secured: true }
}
const securedDenom = (asset: string) => asset.replace('.', '-').toLowerCase()

test('payouts to other chains: SECURE- and L1 swap memos from a Spending account relay on every payout chain, each native address screened on its own chain before gas', async () => {
  const account = createTestAccount(proxy.deployment, owner, 0, CHECKSUM)
  proxy.execute(node.relayer, [{ create_account: { params: account.params } }], [{ denom: 'rune', amount: '1000000' }])
  proxy.fund(account.address, 'rune', 1_000n * RUNE)
  let nonce = 0
  for (const [chain, payout] of Object.entries(PAYOUTS)) {
    if (payout.address === listed) continue
    proxy.fund(account.address, securedDenom(payout.asset), 10_000_000n)
    const calls: Array<[string, unknown, string]> = [
      // A secured coin to its own chain (the coin itself leaves, THORChain pays it natively).
      ['secured_exit_l1', { thorchain_deposit: { denom: securedDenom(payout.asset), asset: securedAsset(payout.asset), amount: '10000000', memo: `SECURE-:${payout.address}` } }, 'SECURE-'],
      // A swap from RUNE whose output THORChain pays on the chain, with its limit.
      ['memo_destination', { thorchain_deposit: { denom: 'rune', asset: RUNE_ASSET, amount: (5n * RUNE).toString(), memo: `=:${payout.asset}:${payout.address}:123456` } }, 'swap'],
    ]
    for (const [purpose, call, form] of calls) {
      seen = []
      const relayed = await post(node.base, '/relay', { msgs: [account.callMessage(nonce, [call as never], proxy.height + 100)] })
      assert.equal(relayed.body.status, 'submitted', `${chain} ${form}: ${JSON.stringify(relayed.body)}`)
      nonce++
      assert.deepEqual(seen.map(target => [target.chain, target.address, target.purpose]), [[chain, payout.address, purpose]],
        `${chain} ${form}: the native address, on its own chain`)
    }
  }
  assert.equal(proxy.state.accounts.get(account.address)!.nonce, nonce)
  // A listed native address refuses the relay before gas; so does a memo that names no address of the asset's chain.
  const refused = async (memo: string, denom = 'rune', asset: unknown = RUNE_ASSET) =>
    post(node.base, '/relay', { msgs: [account.callMessage(nonce, [{ thorchain_deposit: { denom, asset, amount: '10000000', memo } } as never], proxy.height + 100)] })
  const flagged = await refused(`SECURE-:${listed}`, 'btc-btc', securedAsset('BTC.BTC'))
  assert.deepEqual([flagged.status, flagged.body.code, flagged.body.kind], [403, 'RECIPIENT_REFUSED', 'flagged'])
  const swapFlagged = await refused(`=:BTC.BTC:${listed}:1`)
  assert.deepEqual([swapFlagged.status, swapFlagged.body.code, swapFlagged.body.kind], [403, 'RECIPIENT_REFUSED', 'flagged'])
  for (const memo of [`=:BTC.BTC:${PAYOUTS.ETH.address}:1`, `SECURE-:${PAYOUTS.LTC.address}`, '=:BTC.BTC:somename:1', `=:BTC.BTC:${PAYOUTS.BTC.address}/x:1`]) {
    const odd = memo.startsWith('SECURE-') ? await refused(memo, 'btc-btc', securedAsset('BTC.BTC')) : await refused(memo)
    assert.deepEqual([odd.status, odd.body.code, odd.body.kind], [403, 'RECIPIENT_REFUSED', 'unscreenable'], memo)
  }
  assert.equal(proxy.state.accounts.get(account.address)!.nonce, nonce, 'nothing reached the chain')
  // A screener that cannot screen a chain refuses rather than letting the payout through unscreened.
  const blind = await startTestNode(proxy, { seed: 52, screener: { ...listScreener(), async screen() { throw new V2ScreeningRefusedError('unscreenable') } } })
  try {
    const answer = await post(blind.base, '/relay', { msgs: [account.callMessage(nonce, [{ thorchain_deposit: { denom: 'rune', asset: RUNE_ASSET, amount: '1',
      memo: `=:ZEC.ZEC:${PAYOUTS.ZEC.address}:1` } } as never], proxy.height + 100)] })
    assert.deepEqual([answer.status, answer.body.code, answer.body.kind], [403, 'RECIPIENT_REFUSED', 'unscreenable'])
  } finally {
    await blind.close()
  }
})

test('freeze 3: every message this file sent on chain and every query and answer conform to WP-C\'s schemas', () => {
  assert.deepEqual(proxy.schemaViolations, [])
})
