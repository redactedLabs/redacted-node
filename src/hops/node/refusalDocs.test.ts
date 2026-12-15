import assert = require('node:assert/strict')
import test = require('node:test')
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { noRelayMetrics } from '../../v2/metrics'
import { parseExecuteMsg } from '../protocol/messages'
import { countingScreener } from '../testing/driveFixtures'
import { address } from '../testing/harness'
import { RelayRefusal } from './relay'
import { createRelayScreen } from './relayScreen'

// G7 review 1 (docs/hops-node.md:363, low): NODE STEP 3's refusals and metrics, as the code gives them, are in the node's API reference, its
// release C table and the operator guide. Before, the refusal table named only flagged, listed and unscreenable, and no doc named the record
// reads of an unpaired RUNE add, the secured spelling's refusal on release B, the escrow's `from` at intake or the note of another coin.

const ROOT = join(__dirname, '..', '..', '..')
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), 'utf8')
const docs = read('docs', 'hops-node.md')
const guide = read('docs', 'OPERATOR-GUIDE-STRICT.md')
/** The rows of a docs table whose first cell names `code`. */
const rowsOf = (code: string) => docs.split('\n').filter(line => line.startsWith('| ') && (line.split('|')[1] ?? '').includes(`\`${code}\``))
/** Whether a doc's text names a refusal kind, alone (`liquidity_pool`) or as the answer's field (`kind: liquidity_paired`). */
const namesKind = (text: string, kind: string) => text.includes(`\`${kind}\``) || text.includes(`kind: ${kind}\``)
const lineWith = (text: string, needle: string) => text.split('\n').find(line => line.includes(needle)) ?? ''
/** A list item of a doc, from its first line to the next item or paragraph. */
const bulletWith = (text: string, start: string) => {
  const lines = text.split('\n')
  const first = lines.findIndex(line => line.startsWith(start))
  if (first < 0) return ''
  const end = lines.findIndex((line, index) => index > first && (line.startsWith('- ') || line.trim() === ''))
  return lines.slice(first, end < 0 ? undefined : end).join('\n')
}

const account = address(40)
const SIG = Buffer.alloc(7_856).toString('base64')
const depositOf = (memo: string) => parseExecuteMsg({ account_call: { account, nonce: 0, key: 'full', relayer_fee: null, fee_authorization: null, expiry_height: 9, signature: SIG,
  calls: [{ thorchain_deposit: { denom: 'rune', asset: { chain: 'THOR', symbol: 'RUNE', ticker: 'RUNE', secured: false }, amount: '100', memo } }] } })

type Refused = { status: number; code: string; kind: string; retryAfter?: number }

/** Every answer the relay screen gives an unpaired RUNE add, by release and record reading, and the metrics it counts. */
const liquidityAnswers = async () => {
  let release: 'b' | 'c' | 'down' = 'b'
  let reading: 'clean' | 'paired' | 'no_pool' | 'down' = 'clean'
  let policy: string | undefined = 'to_self'
  const counted = new Set<string>()
  const screen = createRelayScreen({ screener: countingScreener().screener, prefix: 'thor', reviewedAffiliates: [],
    metrics: { ...noRelayMetrics, count: (name: string) => { counted.add(name) } },
    liquidityAdds: {
      releaseC: async () => { if (release === 'down') throw new Error('rpc down'); return release === 'c' },
      record: async () => { if (reading === 'down') throw new Error('rpc down'); return reading },
      ownerPolicy: async () => policy,
    } })
  const refused: Refused[] = []
  const outcome = async (memo: string) => {
    try {
      await screen([depositOf(memo)])
      return 'relayed'
    } catch (error) {
      assert.ok(error instanceof RelayRefusal, String(error))
      const { status, body, retryAfter } = error.answer
      const answer: Refused = { status, code: String(body.code), kind: String(body.kind), ...(retryAfter !== undefined ? { retryAfter } : {}) }
      refused.push(answer)
      return `${status}:${answer.kind}`
    }
  }
  // Release B: refused in every spelling of a Layer-1 pool, the secured one included (NODE STEP 3, row 1).
  assert.equal(await outcome('+:BTC-BTC'), '403:unscreenable')
  assert.equal(await outcome('+:BTC.BTC'), '403:unscreenable')
  release = 'c'
  assert.equal(await outcome('+:BTC-BTC'), 'relayed')
  for (const [state, expected] of [['paired', '403:liquidity_paired'], ['no_pool', '403:liquidity_pool'], ['down', '503:liquidity_record_unavailable']] as const) {
    reading = state
    assert.equal(await outcome('+:BTC.BTC'), expected)
  }
  reading = 'clean'
  release = 'down'
  assert.equal(await outcome('+:BTC.BTC'), '503:liquidity_record_unavailable')
  // G7 review 2: the full key of an account without the owner policy `to_self` (the proxy then reads no record in the add's own transaction).
  release = 'c'
  policy = undefined
  assert.equal(await outcome('+:BTC.BTC'), '403:unscreenable')
  return { refused, counted: [...counted].filter(name => name.startsWith('hops.relay.screen.liquidity.')).sort() }
}

test('G7 review 1: the API reference names every refusal of an unpaired RUNE add as the relay screen gives it: its code, kind, status and Retry-After', async () => {
  const { refused } = await liquidityAnswers()
  assert.deepEqual([...new Set(refused.map(answer => `${answer.status} ${answer.code} ${answer.kind}`))].sort(),
    ['403 RECIPIENT_REFUSED liquidity_paired', '403 RECIPIENT_REFUSED liquidity_pool', '403 RECIPIENT_REFUSED unscreenable', '503 RELAY_UNAVAILABLE liquidity_record_unavailable'])
  for (const answer of refused) {
    const rows = rowsOf(answer.code).filter(row => namesKind(row, answer.kind) && row.split('|')[2].includes(String(answer.status)))
    assert.ok(rows.length > 0, `no row of ${answer.code} names ${answer.kind} with ${answer.status}`)
    if (answer.retryAfter !== undefined) {
      assert.ok(rows.some(row => row.includes(`\`Retry-After\` ${answer.retryAfter} s`)), `${answer.kind}: Retry-After ${answer.retryAfter} s`)
    }
  }
})

test('G7 review 1: the node docs say what NODE STEP 3 changed: the record reads on release C, the secured spelling on release B, the metrics, the release C row', async () => {
  const { counted } = await liquidityAnswers()
  assert.deepEqual(counted, ['hops.relay.screen.liquidity.clean', 'hops.relay.screen.liquidity.no_pool', 'hops.relay.screen.liquidity.paired',
    'hops.relay.screen.liquidity.unavailable', 'hops.relay.screen.liquidity.unchecked'])
  // "Coins and chains beyond the built-in lists": the rule, on both releases, and what the operator watches.
  const bullet = lineWith(docs, '- **Liquidity adds.**')
  for (const fact of ['`+:BTC.BTC`', '`+:BTC-BTC`', 'release B', 'release C', '`REDACTED_RPC`', '`403 RECIPIENT_REFUSED`', '`503 RELAY_UNAVAILABLE`']) {
    assert.ok(bullet.includes(fact), `the liquidity bullet names ${fact}`)
  }
  for (const kind of ['unscreenable', 'liquidity_paired', 'liquidity_pool', 'liquidity_record_unavailable']) assert.ok(namesKind(bullet, kind), `the liquidity bullet names ${kind}`)
  const [first, ...rest] = counted
  assert.ok(bullet.includes(`\`${first}\``) && rest.every(name => bullet.includes(`\`.${name.split('.').pop()}\``)), 'the liquidity bullet names every metric')
  // The release C table.
  const row = lineWith(docs, '| NODE STEP 3, every app and coin |')
  for (const fact of ['`+:BTC-BTC`', '`hops.drive.escrow_other_coin`', '`400 escrow_order`', '128']) assert.ok(row.includes(fact), `the release C row names ${fact}`)
  for (const kind of ['liquidity_paired', 'liquidity_pool', 'liquidity_record_unavailable']) assert.ok(namesKind(row, kind), `the release C row names ${kind}`)
  // The operator guide: what a 503 for the record means and where to look.
  const paragraph = lineWith(guide, '**Liquidity adds.**')
  for (const fact of ['`kind: liquidity_record_unavailable`', '`kind: liquidity_paired`', '`REDACTED_RPC`', '`hops.relay.screen.liquidity.unavailable`']) {
    assert.ok(paragraph.includes(fact), `the guide names ${fact}`)
  }
})

// Review M1 (node bonds): every answer the relay screen gives a `bond:<node>` is in the API reference's refusal table, and the "Node bonds"
// paragraph names the check, its kinds and its metrics.
test('review M1: the API reference names every refusal of a node bond as the relay screen gives it: its code, kind, status and Retry-After; the bond paragraph its metrics', async () => {
  const node = address(45)
  let record: { status: string; operator: string; providers: string[] } | 'down' = { status: 'Active', operator: address(46), providers: [account] }
  const counted = new Set<string>()
  const screen = createRelayScreen({ screener: countingScreener().screener, prefix: 'thor', reviewedAffiliates: [], zeroAmountDeposits: () => true,
    metrics: { ...noRelayMetrics, count: (name: string) => { counted.add(name) } },
    bondNodes: async () => { if (record === 'down') throw new Error('rpc down'); return record } })
  const refused: Refused[] = []
  const outcome = async () => {
    try {
      await screen([depositOf(`bond:${node}`)])
      return 'relayed'
    } catch (error) {
      assert.ok(error instanceof RelayRefusal, String(error))
      const { status, body, retryAfter } = error.answer
      refused.push({ status, code: String(body.code), kind: String(body.kind), ...(retryAfter !== undefined ? { retryAfter } : {}) })
      return `${status}:${String(body.kind)}`
    }
  }
  assert.equal(await outcome(), 'relayed')
  for (const [next, expected] of [
    [{ status: 'Unknown', operator: '', providers: [account] }, '403:bond_node_unknown'], [{ status: 'Active', operator: address(46), providers: [] }, '403:bond_node_not_provider'],
    [{ status: 'Active', operator: account, providers: [account] }, '403:bond_node_operator'], ['down', '503:bond_node_unavailable'],
  ] as const) {
    record = next === 'down' ? next : { ...next, providers: [...next.providers] }
    assert.equal(await outcome(), expected)
  }
  for (const answer of refused) {
    const rows = rowsOf(answer.code).filter(row => namesKind(row, answer.kind) && row.split('|')[2].includes(String(answer.status)))
    assert.ok(rows.length > 0, `no row of ${answer.code} names ${answer.kind} with ${answer.status}`)
    if (answer.retryAfter !== undefined) assert.ok(rows.some(row => row.includes(`\`Retry-After\` ${answer.retryAfter} s`)), `${answer.kind}: Retry-After ${answer.retryAfter} s`)
  }
  const paragraph = docs.slice(docs.indexOf('The relay screen serves `bond:<node>`'))
  const text = paragraph.slice(0, paragraph.indexOf('\n\n'))
  for (const kind of ['bond_node_unknown', 'bond_node_not_provider', 'bond_node_operator', 'bond_node_unavailable']) assert.ok(namesKind(text, kind), `the bond paragraph names ${kind}`)
  const metrics = [...counted].filter(name => name.startsWith('hops.relay.screen.bond.')).sort()
  assert.deepEqual(metrics, ['hops.relay.screen.bond.checked', 'hops.relay.screen.bond.not_provider', 'hops.relay.screen.bond.operator', 'hops.relay.screen.bond.unavailable',
    'hops.relay.screen.bond.unknown'])
  assert.ok(text.includes('`hops.relay.screen.bond.checked`') && metrics.filter(name => !name.endsWith('.checked')).every(name => text.includes(`\`${name.split('.').pop()}\``)), 'the bond paragraph names every metric')
  for (const kind of ['bond_node_unknown', 'bond_node_not_provider', 'bond_node_operator', 'bond_node_unavailable']) assert.ok(namesKind(guide, kind), `the guide names ${kind}`)
})

test('G7 review 1: the drive docs name the escrow\'s coin as the code reads it: an order\'s `from` at intake, a note of another coin, and its metric', () => {
  const drive = read('src', 'hops', 'node', 'drive.ts')
  // The code: a factory that cannot read `from` refuses the order at intake; a note of another coin stays in the vault and is counted once.
  assert.match(drive, /\/unknown field `from`\/\.test\(text\)\)\) return invalid\('escrow_order'\)/)
  assert.match(drive, /count\('escrow_other_coin'\)/)
  assert.match(docs, /`escrow_order`[^.]*`from`/, 'the intake kinds say escrow_order also covers an order the factory cannot read')
  const escrow = bulletWith(docs, '- An escrow home: before the first payment the escrow must stand.')
  assert.match(escrow, /the coin its order swaps \(RUNE, or the order's `from`/)
  assert.match(escrow, /A note of another coin[^.]*stays in the vault/)
  assert.match(escrow, /`min_part` in that coin/)
  const watch = docs.slice(docs.indexOf('**What to watch** (the metrics log; none of it is in a public answer): `hops.drive.kept`'))
  assert.ok(watch.slice(0, watch.indexOf('\n\n')).includes('`.escrow_other_coin`'), 'the drive\'s watch list names .escrow_other_coin')
})

// G7 review 2 (drive.ts:1260, medium; drive.ts:1289, low; relayScreen.ts:151, high): what the fixes changed, in the docs that tell operators and
// clients what the node does. Before, the docs said a note of another coin than an escrow swaps stays in the vault and does not keep the package
// (a SLOW request on it was never ended), the refund wait counted every note of the vault, and an unpaired RUNE add was relayed on release C
// under any key and policy.
test('G7 review 2: the drive docs say how a note of another coin leaves: a SLOW request on it or the expiry pays it into the escrow, for the owner key\'s reclaim; the refund wait counts the escrow\'s coin only', () => {
  const escrow = bulletWith(docs, '- An escrow home: before the first payment the escrow must stand.')
  assert.match(escrow, /A note of another coin[^.]*stays in the vault/)
  assert.match(escrow, /a SLOW request is pending on it[^.]*paid into the escrow/, 'a SLOW request on it pays it into the escrow')
  assert.match(escrow, /past the package's expiry[^.]*before the package leaves/, 'past the expiry it is paid there before the package leaves')
  assert.match(escrow, /only the owner key's `reclaim` moves it/)
  assert.match(escrow, /a note or a payout of another coin is no part of a swap and does not count/, 'the refund wait counts only the escrow\'s coin')
  assert.doesNotMatch(escrow, /no further note of the vault spent/)
  // The SLOW request paragraph: every note of the vault, of any coin, and why the package's end pays every note home.
  const slow = docs.slice(docs.indexOf('One path remains, and it is stated plainly'))
  const paragraph = slow.slice(0, slow.indexOf('\n\n'))
  assert.match(paragraph, /every note of the vault, of any coin/)
  assert.match(paragraph, /past its expiry every note is paid home/)
  assert.match(bulletWith(docs, '- **Expiry.**'), /every payable note, of any coin, is paid home at once/)
  const watch = docs.slice(docs.indexOf('**What to watch** (the metrics log; none of it is in a public answer): `hops.drive.kept`'))
  assert.match(watch.slice(0, watch.indexOf('\n\n')), /`\.escrow_other_coin` \([^)]*SLOW request[^)]*expiry[^)]*\)/)
  assert.match(lineWith(docs, '| NODE STEP 3, every app and coin |'), /stays in the vault \(`hops\.drive\.escrow_other_coin`\) until a SLOW request on it or the package's expiry \(G7 review 2/)
  const slowRow = lineWith(docs, '| G7 review 2, a SLOW request on a note of another coin |')
  for (const fact of ['`node/drive.ts`', '`node/driveLoop.test.ts`', '`reclaim`', 'Bunker-K']) assert.ok(slowRow.includes(fact), `the release C row names ${fact}`)
  const refundRow = lineWith(docs, '| G7 review 2, the refund wait of an escrow |')
  for (const fact of ['`node/drive.ts`', '`node/driveSnapshot.ts`', '`node/driveSnapshot.test.ts`', '`paidTo`', '`queuedFor`']) assert.ok(refundRow.includes(fact), `the release C row names ${fact}`)
})

test('G7 review 2: the docs say an unpaired RUNE add is relayed on release C only where the proxy reads the record in the add\'s own transaction: an agent\'s call, or the full key under the owner policy `to_self`', async () => {
  const bullet = lineWith(docs, '- **Liquidity adds.**')
  for (const fact of ['`agent_execute`', 'owner policy', '`to_self`', '`deny`', '`swap_to_self`', '`.unchecked`', 'safe key', 'the add\'s own transaction']) {
    assert.ok(bullet.includes(fact), `the liquidity bullet names ${fact}`)
  }
  const unscreenable = rowsOf('RECIPIENT_REFUSED').filter(row => row.includes('`unscreenable`'))
  assert.ok(unscreenable.some(row => row.includes('`to_self`') && row.includes('safe key')), 'the unscreenable row names the full key without `to_self` and the safe key')
  const paragraph = lineWith(guide, '**Liquidity adds.**')
  for (const fact of ['`to_self`', '`hops.relay.screen.liquidity.unchecked`', '`kind: unscreenable`']) assert.ok(paragraph.includes(fact), `the guide names ${fact}`)
  const row = lineWith(docs, '| G7 review 2, an unpaired RUNE add under the full key |')
  for (const fact of ['`node/relayScreen.ts`', '`node/chainTypes.ts`', '`node/relayScreen.test.ts`', '`to_self`', '`hops.relay.screen.liquidity.unchecked`']) {
    assert.ok(row.includes(fact), `the release C row names ${fact}`)
  }
})

test('G7 review 3: the docs say the owner policy counts as it stands through the call\'s expiry: the waiting changes are read with it, and one due by then is no policy', () => {
  const bullet = lineWith(docs, '- **Liquidity adds.**')
  for (const fact of ['`pending_changes`', '`disable_owner_policy`', 'comes due by the call\'s expiry', 'read before the record', '`.unchecked` (a full-key add without the owner policy `to_self` in force through the call\'s expiry)']) {
    assert.ok(bullet.includes(fact), `the liquidity bullet names ${fact}`)
  }
  assert.ok(rowsOf('RECIPIENT_REFUSED').some(row => row.includes('waiting change of its THORChain rule that comes due by the call\'s expiry')), 'the unscreenable row names a waiting change')
  assert.ok(lineWith(guide, '**Liquidity adds.**').includes('the changes of it the account has waiting'), 'the guide names the waiting changes')
  const row = lineWith(docs, '| G7 review 3, a waiting change of the owner policy |')
  for (const fact of ['`pending_changes`', '`load_account`', '`disable_owner_policy`', '`enable_owner_policy`', '`add_allow`', '`remove_allow`', '14,400', '3,600',
    '`hops.relay.screen.liquidity.unchecked`', '`node/relayScreen.ts` (`ownerPolicyReaderOf`)', '`node/chainTypes.ts` (`parsePendingOwnerPolicyChanges`)', '`node/relayScreen.test.ts`']) {
    assert.ok(row.includes(fact), `the release C row names ${fact}`)
  }
})

test('E-116: the docs say the screened-return leaf binds `slots_used` on release C, its refusals on `POST /attest/screened-return`, and release B\'s form', () => {
  // G7 review 3 (the cut 7939587): the node signs and checks the screened leaf with the count; before, the docs said the screened leaf was
  // unchanged by E-108 and named `slots_used_moved` and the encoding refusal for the own-funds leaf only.
  const row = lineWith(docs, '| E-116 |')
  for (const fact of ['u32(slots_used)', '`own_funds_leaf_digest`', '`POST /attest/screened-return`', '`kind: slots_used_moved`', 'release B\'s form',
    '`d9c8a397…`', '`HOPS_SPEC_VECTORS`', 'KI-10', '`integration/screenedLeafE116.test.ts`']) {
    assert.ok(row.includes(fact), `the E-116 row names ${fact}`)
  }
  assert.ok(lineWith(docs, '| E-108 |').includes('the screened-return leaf binds it too since E-116'), 'the E-108 row no longer calls the screened leaf unchanged')
  assert.ok(rowsOf('BAD_NONCE').some(row => row.includes('slots_used_moved') && row.includes('`POST /attest/screened-return`')), 'slots_used_moved on the screened route')
  assert.ok(rowsOf('ATTESTATION_UNAVAILABLE').some(row => row.includes('leaf_encoding_differs') && row.includes('no screened-return leaf')), 'the encoding refusal of the screened leaf')
})
