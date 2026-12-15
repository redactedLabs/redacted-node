import assert = require('node:assert/strict')
import test = require('node:test')
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelayMetrics } from '../../v2/metrics'
import { address } from '../testing/harness'
import { SLH_DSA_SHA2_128S } from '../primitives/slhdsa'
import { kitOutranks, leastOf, orderReturnMessage, parseReturnKit, returnableOf, ReturnKit, returnKitJson, returnKitKey, splitReturn } from './returnKit'
import { createReturnKitStore } from './returnKitStore'

// Stage A, keyless inbound: the return kit (its strict parser), the deterministic split of a balance over its slots, and the store that
// keeps kits across a restart. The watcher and the route are tested against the mock proxy (integration/returnKits.test.ts).

const hex = (seed: number) => seed.toString(16).padStart(2, '0').repeat(32)
const slot = (k: number) => ({ k, inner: hex(k + 1), path: Array.from({ length: 10 }, (_value, level) => hex(100 + k + level)) })
const wire = (slots = 2, extra: Record<string, unknown> = {}) => ({
  v: 1, account: address(7, 32), order_id: 1, denom: 'rune', slots: Array.from({ length: slots }, (_value, k) => slot(k)),
  split: Array.from({ length: slots - 1 }, () => ({ bps: 2_500, quantum: '100000000' })), order_expiry_height: 5_000, ...extra,
})
const parse = (body: unknown) => parseReturnKit(body, 'thor')
const RUNE = 100_000_000n

test('C2: a kit may carry the owner\'s signature (auth: full key, issued, one SLH-DSA-SHA2-128s signature); it is kept in the wire form and outranks an unsigned kit or an earlier one', () => {
  const signature = Buffer.alloc(SLH_DSA_SHA2_128S.sigBytes, 7).toString('base64')
  const signed = parse(wire(2, { auth: { key: 'full', issued: 900, signature } }))!
  assert.deepEqual(signed.auth, { key: 'full', issued: 900, signature })
  assert.deepEqual(parse(returnKitJson(signed)), signed)
  for (const auth of [null, {}, { key: 'safe', issued: 900, signature }, { key: 'full', issued: 0, signature }, { key: 'full', issued: 900, signature: 'AA==' },
    { key: 'full', issued: 900, signature: `${signature}x` }, { key: 'full', issued: 900, signature, extra: 1 }]) {
    assert.equal(parse(wire(2, { auth })), undefined, JSON.stringify(auth).slice(0, 60))
  }
  const plain = parse(wire(2))!
  const later = parse(wire(2, { auth: { key: 'full', issued: 901, signature } }))!
  assert.deepEqual([kitOutranks(signed, plain), kitOutranks(plain, signed), kitOutranks(later, signed), kitOutranks(signed, later), kitOutranks(signed, signed), kitOutranks(plain, plain)],
    [true, false, true, false, false, false])
})

test('the kit parser: exactly the wire form, 1 to 4 slots with a path of 10 siblings each, one split entry per slot but the last', () => {
  for (const slots of [1, 2, 3, 4]) {
    const kit = parse(wire(slots))!
    assert.deepEqual([kit.slots.length, kit.split.length, kit.orderId, kit.denom, kit.orderExpiryHeight], [slots, slots - 1, 1, 'rune', 5_000])
    // The wire form comes back as it went in (what the store keeps).
    assert.deepEqual(returnKitJson(kit), wire(slots))
  }
  assert.deepEqual(parse(wire(2))!.split, [{ bps: 2_500, quantum: RUNE }])
  // A node keeps one kit per account, whatever its order.
  assert.equal(returnKitKey(parse(wire(1))!), address(7, 32))
  // The largest values that are still a kit.
  assert.ok(parse(wire(2, { order_id: 0xffffffff, order_expiry_height: Number.MAX_SAFE_INTEGER, split: [{ bps: 10_000, quantum: ((1n << 128n) - 1n).toString() }] })))
})

test('the kit parser refuses unknown and missing fields, and every value outside its bounds', () => {
  const refused = (body: unknown, why: string) => assert.equal(parse(body), undefined, why)
  refused(undefined, 'no body')
  refused([wire()], 'a list')
  refused('{}', 'a string')
  refused({ ...wire(), memo: 'x' }, 'an unknown field')
  refused({ ...wire(), signature: null }, 'an unknown field that is null')
  for (const key of Object.keys(wire())) {
    const body: Record<string, unknown> = wire()
    delete body[key]
    refused(body, `without ${key}`)
  }
  refused(wire(2, { v: 2 }), 'another version')
  refused(wire(2, { v: '1' }), 'the version as text')
  refused(wire(2, { account: address(7, 32).replace('thor', 'maya') }), 'another chain\'s address')
  refused(wire(2, { account: 'thor1nope' }), 'no address')
  refused(wire(2, { account: 'x'.repeat(200) }), 'an oversized address')
  for (const orderId of [-1, 1.5, 0x100000000, '1', null]) refused(wire(2, { order_id: orderId }), `order_id ${orderId}`)
  // The proxy's `valid_native_denom` (errata E-84): an upper-case native denomination is of its form, a digit first, two letters, a space or `*` are not.
  for (const denom of ['', 'R', 'ru', '1rune', '*', 'rune coin', 'r'.repeat(129), 7]) refused(wire(2, { denom }), `denom ${denom}`)
  assert.ok(parse(wire(2, { denom: 'RUNE' })), 'an upper-case denomination is of the proxy\'s form')
  for (const expiry of [0, -5, 1.5, 2 ** 53, '5000', null]) refused(wire(2, { order_expiry_height: expiry }), `order_expiry_height ${expiry}`)
  // Slots: none, too many, not a list; a slot with another field, a bad index, inner or path; one twice.
  refused(wire(2, { slots: [], split: [] }), 'no slot')
  refused(wire(5), 'five slots')
  refused(wire(2, { slots: { 0: slot(0) } }), 'slots not a list')
  refused(wire(1, { slots: [{ ...slot(0), coin: { denom: 'rune', amount: '1' } }] }), 'a slot with an amount of its own')
  refused(wire(1, { slots: [{ k: 0, inner: hex(1) }] }), 'a slot without a path')
  for (const k of [-1, 1_024, 0.5, '0']) refused(wire(1, { slots: [{ ...slot(0), k }] }), `slot index ${k}`)
  for (const inner of ['AB'.repeat(32), hex(1).slice(2), `0x${hex(1).slice(2)}`, 5]) refused(wire(1, { slots: [{ ...slot(0), inner }] }), `inner ${inner}`)
  refused(wire(1, { slots: [{ ...slot(0), path: slot(0).path.slice(1) }] }), 'a path of 9')
  refused(wire(1, { slots: [{ ...slot(0), path: [...slot(0).path, hex(9)] }] }), 'a path of 11')
  refused(wire(1, { slots: [{ ...slot(0), path: slot(0).path.map((sibling, level) => (level === 3 ? 'zz'.repeat(32) : sibling)) }] }), 'a sibling that is no hex')
  refused(wire(1, { slots: [{ ...slot(0), path: 'ab'.repeat(320) }] }), 'a path that is one string')
  refused(wire(2, { slots: [slot(0), slot(0)] }), 'the same slot twice')
  refused(wire(2, { slots: [slot(0), { ...slot(1), inner: slot(0).inner }] }), 'the same inner twice')
  refused(wire(2, { slots: [slot(0), { ...slot(1), k: 0 }] }), 'the same index twice')
  // The split: one entry per slot but the last, basis points of the whole, a quantum of at least 1 within u128.
  refused(wire(2, { split: [] }), 'a split entry missing')
  refused(wire(1, { split: [{ bps: 1, quantum: '1' }] }), 'a split entry for the last slot')
  refused(wire(2, { split: [{ bps: 2_500, quantum: '1', min: '1' }] }), 'a split entry with another field')
  for (const bps of [0, -1, 10_001, 12.5, '2500']) refused(wire(2, { split: [{ bps, quantum: '1' }] }), `bps ${bps}`)
  for (const quantum of ['0', '01', '-1', '1.5', '1e8', 100_000_000, (1n << 128n).toString(), '9'.repeat(40), '']) refused(wire(2, { split: [{ bps: 1, quantum }] }), `quantum ${quantum}`)
  refused(wire(3, { split: [{ bps: 6_000, quantum: '1' }, { bps: 4_001, quantum: '1' }] }), 'parts of more than the whole')
  assert.ok(parse(wire(3, { split: [{ bps: 6_000, quantum: '1' }, { bps: 4_000, quantum: '1' }] })), 'parts of exactly the whole')
})

test('the kit parser: min_balance is optional (a kit without it is as before); with it, a decimal amount of at least 1 within u128, and part of what makes a kit the same', () => {
  assert.equal(parse(wire(2))!.minBalance, undefined)
  assert.ok(!('min_balance' in returnKitJson(parse(wire(2))!)), 'an absent field stays absent in the stored form')
  const kit = parse(wire(2, { min_balance: '1900000000' }))!
  assert.equal(kit.minBalance, 1_900_000_000n)
  assert.deepEqual(returnKitJson(kit), wire(2, { min_balance: '1900000000' }))
  assert.equal(parse(wire(1, { min_balance: ((1n << 128n) - 1n).toString() }))!.minBalance, (1n << 128n) - 1n)
  for (const bad of ['0', '', '01', '-5', '1.5', '1e9', ' 5', '5 ', '0x10', (1n << 128n).toString(), '9'.repeat(40), 1_900_000_000, null, ['5'], { amount: '5' }, true]) {
    assert.equal(parse(wire(2, { min_balance: bad })), undefined, `min_balance ${JSON.stringify(bad)}`)
  }
  assert.equal(parse(wire(2, { min_balance: '5', minBalance: '5' })), undefined, 'still no unknown field next to it')
  // A kit that differs only in it is another kit: the store keeps the first.
  const store = createReturnKitStore({ scope: 'hops-localnet-1/thor1proxy', prefix: 'thor' })
  assert.equal(store.add(kit, 1, 9), 'added')
  assert.deepEqual([store.add(parse(wire(2, { min_balance: '1900000000' }))!, 1, 9), store.add(parse(wire(2, { min_balance: '1900000001' }))!, 1, 9), store.add(parse(wire(2))!, 1, 9)], ['same', 'different', 'different'])
})

const kitOf = (split: Array<[number, bigint]>): Pick<ReturnKit, 'slots' | 'split'> =>
  ({ slots: Array.from({ length: split.length + 1 }, (_value, k) => slot(k)), split: split.map(([bps, quantum]) => ({ bps, quantum })) })
const amounts = (balance: bigint, split: Array<[number, bigint]>, minimum: bigint) =>
  splitReturn(balance, kitOf(split), minimum)?.map(item => [item.slot.k, item.amount])

test('the split rule: floor(balance × bps / 10000 / quantum) × quantum for each slot but the last, which takes the rest', () => {
  // One slot: the whole balance.
  assert.deepEqual(amounts(12_345n, [], 1_000n), [[0, 12_345n]])
  // Four quarters of 10.5 RUNE in whole RUNE: 2, 2, 2 and the rest (4.5).
  assert.deepEqual(amounts(1_050_000_000n, [[2_500, RUNE], [2_500, RUNE], [2_500, RUNE]], RUNE), [[0, 2n * RUNE], [1, 2n * RUNE], [2, 2n * RUNE], [3, 450_000_000n]])
  // Rounding is down to the slot's own quantum: 33.33 % of 1,000,000 in steps of 1,000 and of 7.
  assert.deepEqual(amounts(1_000_000n, [[3_333, 1_000n], [3_333, 7n]], 1n), [[0, 333_000n], [1, 333_298n], [2, 333_702n]])
  // A quantum larger than the part: nothing for that slot, so it is dropped.
  assert.deepEqual(amounts(1_000_000n, [[5_000, 600_000n]], 1n), [[1, 1_000_000n]])
  // u128-sized balances do not lose a unit.
  const large = (1n << 127n) + 12_345n
  assert.deepEqual(amounts(large, [[1, 1n]], 1n), [[0, large / 10_000n], [1, large - large / 10_000n]])
})

test('the split rule: a slot below the order\'s minimum is dropped and its amount goes to the last slot', () => {
  // 30 % of 10 RUNE is 3 RUNE, below a minimum of 5: one slot of 10.
  assert.deepEqual(amounts(10n * RUNE, [[3_000, RUNE]], 5n * RUNE), [[1, 10n * RUNE]])
  // The first part is large enough, the second is not.
  assert.deepEqual(amounts(20n * RUNE, [[5_000, RUNE], [2_000, RUNE]], 5n * RUNE), [[0, 10n * RUNE], [2, 10n * RUNE]])
  // Exactly the minimum is kept.
  assert.deepEqual(amounts(20n * RUNE, [[2_500, RUNE]], 5n * RUNE), [[0, 5n * RUNE], [1, 15n * RUNE]])
  // Every part below it: the last slot takes all.
  assert.deepEqual(amounts(6n * RUNE, [[2_500, RUNE], [2_500, RUNE], [2_500, RUNE]], 5n * RUNE), [[3, 6n * RUNE]])
  // Below the minimum there is nothing to return yet.
  assert.equal(amounts(5n * RUNE - 1n, [[2_500, RUNE]], 5n * RUNE), undefined)
  assert.equal(amounts(0n, [], 0n), undefined)
  // A minimum of 0 still returns no slot of nothing.
  assert.deepEqual(amounts(5n, [[5_000, 2n]], 0n), [[0, 2n], [1, 3n]])
  assert.deepEqual(amounts(1n, [[5_000, 2n]], 0n), [[1, 1n]])
})

test('the split rule, where the spec is silent: a rest below the minimum (or none) goes to the last slot that is kept, never into a slot the contract refuses', () => {
  // 40 % + 40 % of 25 RUNE at a minimum of 10: 10, 10 and a rest of 5 that is below the minimum.
  assert.deepEqual(amounts(25n * RUNE, [[4_000, RUNE], [4_000, RUNE]], 10n * RUNE), [[0, 10n * RUNE], [1, 15n * RUNE]])
  // Parts of exactly the whole leave no rest: the last slot is not used.
  assert.deepEqual(amounts(10n * RUNE, [[5_000, 1n], [5_000, 1n]], RUNE), [[0, 5n * RUNE], [1, 5n * RUNE]])
  // The second part dropped, and the rest below the minimum: both go to the first.
  assert.deepEqual(amounts(12n * RUNE, [[9_000, RUNE], [500, 1n]], 5n * RUNE), [[0, 12n * RUNE]])
})

test('the split rule: the whole balance is always returned, in slots at or above the minimum, and the same input gives the same return', () => {
  let seed = 7n
  const next = (bound: bigint) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n); return seed % bound }
  for (let round = 0; round < 2_000; round++) {
    const slots = 1 + Number(next(4n))
    let left = 10_000
    const split: Array<[number, bigint]> = []
    for (let index = 0; index < slots - 1; index++) {
      const bps = 1 + Number(next(BigInt(Math.max(1, left - (slots - 1 - index)))))
      left -= bps
      split.push([bps, [1n, 10n, 1_000n, RUNE][Number(next(4n))]])
    }
    const minimum = [0n, 1n, 1_000n, RUNE, 7n * RUNE][Number(next(5n))]
    const balance = next(50n * RUNE)
    const result = splitReturn(balance, kitOf(split), minimum)
    if (balance < (minimum > 1n ? minimum : 1n)) {
      assert.equal(result, undefined)
      continue
    }
    assert.ok(result && result.length >= 1 && result.length <= slots)
    assert.equal(result.reduce((total, item) => total + item.amount, 0n), balance, 'nothing stays on the account')
    assert.ok(result.every(item => item.amount >= minimum && item.amount > 0n), 'no slot below the minimum')
    assert.equal(new Set(result.map(item => item.slot.k)).size, result.length)
    assert.deepEqual(splitReturn(balance, kitOf(split), minimum), result)
  }
})

test('what is returned when the screening holds part of the balance back: the part it lets through, only when that is at or above the minimum and what stays is below it', () => {
  const min = 5n * RUNE
  // One unit held back: the rest returns.
  assert.equal(returnableOf(20n * RUNE + 1n, 20n * RUNE, min), 20n * RUNE)
  // What stays must be below the minimum (the contract's claw-back): one unit short of it returns, exactly it does not.
  assert.equal(returnableOf(20n * RUNE, 15n * RUNE + 1n, min), 15n * RUNE + 1n)
  assert.equal(returnableOf(20n * RUNE, 15n * RUNE, min), undefined)
  assert.equal(returnableOf(20n * RUNE, 6n * RUNE, min), undefined)
  // What returns must be at or above the minimum.
  assert.equal(returnableOf(6n * RUNE, 5n * RUNE, min), 5n * RUNE)
  assert.equal(returnableOf(6n * RUNE, 5n * RUNE - 1n, min), undefined)
  assert.equal(returnableOf(20n * RUNE, 0n, min), undefined, 'a listed source only')
  // Nothing held back, or a screening that names more than the balance: not this rule's case, so no amount.
  assert.equal(returnableOf(20n * RUNE, 20n * RUNE, min), undefined)
  assert.equal(returnableOf(20n * RUNE, 21n * RUNE, min), undefined)
  // An order without a minimum: the contract lets nothing stay, so nothing is returned short.
  assert.equal(returnableOf(10n, 9n, 0n), undefined)
  assert.equal(returnableOf(10n, 9n, 1n), undefined)
  assert.equal(returnableOf(10n, 9n, 2n), 9n)
  // A kit with `min_balance`: what returns must reach it too, or it is not the deposit the kit is for.
  assert.equal(returnableOf(20n * RUNE + 1n, 20n * RUNE, min, { atLeast: 20n * RUNE }), 20n * RUNE)
  assert.equal(returnableOf(20n * RUNE + 1n, 20n * RUNE, min, { atLeast: 20n * RUNE + 1n }), undefined)
  assert.equal(returnableOf(20n * RUNE, 16n * RUNE, min, { atLeast: 19n * RUNE }), undefined)
  // The denomination's min_deposit above the order's minimum: what returns must reach it (no slot could carry less), while what
  // stays is still measured against the order's minimum (the contract's claw-back knows no min_deposit).
  assert.equal(returnableOf(10n * RUNE, 7n * RUNE, min, { minDeposit: 8n * RUNE }), undefined)
  assert.equal(returnableOf(10n * RUNE, 8n * RUNE, min, { minDeposit: 8n * RUNE }), 8n * RUNE)
  assert.equal(returnableOf(20n * RUNE, 14n * RUNE, min, { minDeposit: 8n * RUNE }), undefined, '6 RUNE would stay: not below the order\'s 5')
  assert.equal(returnableOf(20n * RUNE, 14n * RUNE, 8n * RUNE, { minDeposit: 5n * RUNE }), 14n * RUNE)
})

test('the least a slot may carry is the larger of the order\'s minimum and the denomination\'s min_deposit: the split drops what is below it', () => {
  assert.deepEqual([leastOf(5n, 0n), leastOf(5n, 8n), leastOf(8n, 5n), leastOf(0n, 0n), leastOf(0n), leastOf(0n, 3n)], [5n, 8n, 8n, 1n, 1n, 3n])
  const quarters: Array<[number, bigint]> = [[2_500, RUNE], [2_500, RUNE]]
  const amountsWith = (balance: bigint, minimum: bigint, minDeposit: bigint) => splitReturn(balance, kitOf(quarters), minimum, minDeposit)?.map(item => [item.slot.k, item.amount])
  // An order of at least 5 RUNE and a min_deposit of 6: quarters of 5 RUNE each pass the order and fail the proxy (`BelowMinimum`). They go to the last slot.
  assert.deepEqual(amountsWith(20n * RUNE, 5n * RUNE, 0n), [[0, 5n * RUNE], [1, 5n * RUNE], [2, 10n * RUNE]])
  assert.deepEqual(amountsWith(20n * RUNE, 5n * RUNE, 6n * RUNE), [[2, 20n * RUNE]])
  // Quarters of 6 RUNE pass both.
  assert.deepEqual(amountsWith(24n * RUNE, 5n * RUNE, 6n * RUNE), [[0, 6n * RUNE], [1, 6n * RUNE], [2, 12n * RUNE]])
  // A rest below min_deposit goes to the last slot kept.
  assert.deepEqual(splitReturn(13n * RUNE, kitOf([[5_000, RUNE]]), RUNE, 7n * RUNE)?.map(item => [item.slot.k, item.amount]), [[1, 13n * RUNE]])
  assert.deepEqual(splitReturn(13n * RUNE, kitOf([[6_000, RUNE]]), RUNE, 7n * RUNE)?.map(item => [item.slot.k, item.amount]), [[0, 13n * RUNE]])
  // A balance at the order's minimum and below min_deposit is nothing the proxy would take.
  assert.equal(amountsWith(5n * RUNE, 5n * RUNE, 6n * RUNE), undefined)
  // A min_deposit below the order's minimum changes nothing.
  assert.deepEqual(amountsWith(20n * RUNE, 5n * RUNE, 1_000n), amountsWith(20n * RUNE, 5n * RUNE, 0n))
})

test('the return a kit builds: by standing order, at the account\'s nonce, the split amounts in the kit\'s slots with their paths', () => {
  const kit = parse(wire(2))!
  const plan = splitReturn(10n * RUNE, kit, RUNE)!
  const message = orderReturnMessage(kit, 3, plan, { node: 'n' }, 777)
  assert.deepEqual(message, { return: {
    account: kit.account, nonce: 3,
    slots: [{ ...slot(0), coin: { denom: 'rune', amount: (2n * RUNE).toString() } }, { ...slot(1), coin: { denom: 'rune', amount: (8n * RUNE).toString() } }],
    attestation: { node: 'n' }, auth: { standing_order: { order_id: 1 } }, expiry_height: 777,
  } })
})

const scratch = () => mkdtempSync(join(tmpdir(), 'hops-return-kits-'))
const SCOPE = 'hops-localnet-1/thor1proxy'
const kitFor = (seed: number, expiry = 5_000) => parse(wire(2, { account: address(seed, 32), order_expiry_height: expiry }))!

test('the kit store keeps a kit across a restart: one file each (0600, in a directory that is the node\'s alone), read back through the parser; one kit an account: the same kit is the same, any other for that account is not taken', () => {
  const dir = scratch()
  try {
    // A directory someone made before, open to others: the store makes it its own.
    chmodSync(dir, 0o755)
    const first = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor' })
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    const kit = kitFor(1)
    assert.equal(first.add(kit, 100, 4_000), 'added')
    assert.equal(first.add(kitFor(1), 150, 4_000), 'same')
    assert.equal(first.add({ ...kitFor(1), split: [{ bps: 5_000, quantum: 1n }] }, 150, 4_000), 'different')
    // Another order of the same account is another kit for it: not taken while the first is held.
    assert.equal(first.add({ ...kitFor(1), orderId: 2 }, 150, 4_000), 'different')
    assert.deepEqual([first.get(returnKitKey(kit))!.kit.split, first.get(returnKitKey(kit))!.kit.orderId], [[{ bps: 2_500, quantum: RUNE }], 1], 'the first stays')
    assert.equal(first.add(kitFor(2), 120, 9_999), 'added')
    const files = readdirSync(dir)
    assert.equal(files.length, 2)
    for (const name of files) {
      assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
      // The kit and the watcher's notes, nothing else: no client.
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, name), 'utf8'))).sort(), ['added_height', 'attempts', 'funded', 'kit', 'scope', 'until', 'v'])
    }
    // What the watcher remembers survives too.
    first.note(returnKitKey(kit), { attempts: 2, attemptsDay: 7, last: 'refused:sources_flagged', funded: true })
    const lines: string[] = []
    const second = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor', log: line => lines.push(line) })
    assert.equal(second.size(), 2)
    assert.deepEqual(second.get(returnKitKey(kit)), { kit, addedHeight: 100, until: 4_000, funded: true, attempts: 2, attemptsDay: 7, last: 'refused:sources_flagged' })
    // A kit is never kept past its order's expiry, whatever lifetime was asked for.
    assert.deepEqual(second.get(returnKitKey(kitFor(2))), { kit: kitFor(2), addedHeight: 120, until: 5_000, funded: false, attempts: 0 })
    // A kit's `min_balance` is read back with it.
    const floored = parse(wire(1, { account: address(8, 32), min_balance: '700000000' }))!
    second.add(floored, 130, 4_000)
    assert.equal(createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor' }).get(returnKitKey(floored))!.kit.minBalance, 700_000_000n)
    second.remove(returnKitKey(floored))
    assert.match(lines[0], /2 return kit\(s\) read back/)
    // A used kit leaves with its file.
    second.remove(returnKitKey(kit))
    assert.deepEqual([second.size(), readdirSync(dir).length], [1, 1])
    assert.equal(createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor' }).get(returnKitKey(kit)), undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('FU-REVIEW4 L1: the operator guide\'s rollback lines for return kits, run as written: the copy before the rollback, and before upgrading again the signed kits an older release deleted put back, each over a kit posted for its account in between; every other file as the older release left it', () => {
  const guide = readFileSync(join(__dirname, '..', '..', '..', 'docs', 'OPERATOR-GUIDE-STRICT.md'), 'utf8')
  const section = guide.slice(guide.indexOf('**A rollback**'), guide.indexOf('**THORNode\'s version**'))
  assert.match(section, /three parts of it need a look/)
  assert.match(section, /- \*\*The return kits\*\* \(`return-kits\/`, only with `HOPS_RETURN_KITS=true`\)[^]*never replace the directory with the copy/)
  const block = section.slice(section.indexOf('```sh'), section.lastIndexOf('```'))
  const lines = block.split('\n').filter(line => line.includes('return-kits') && !line.startsWith('#'))
  assert.equal(lines.length, 2, lines.join('\n'))
  const [copy, restore] = lines
  const state = scratch()
  const run = (line: string) => execFileSync('sh', ['-c', line], { env: { ...process.env, S: state }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const dir = join(state, 'return-kits')
    const signature = Buffer.alloc(SLH_DSA_SHA2_128S.sigBytes, 7).toString('base64')
    const signedFor = (seed: number, slots: number) => parse(wire(slots, { account: address(seed, 32), auth: { key: 'full', issued: 900, signature } }))!
    const newer = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor' })
    const [plainUsed, plainKept, signedOne, signedFour] = [kitFor(1), kitFor(2), signedFor(3, 1), signedFor(4, 4)]
    for (const kit of [plainUsed, plainKept, signedOne, signedFour]) assert.equal(newer.add(kit, 100, 4_000), 'added')
    run(copy)
    // The older release (one from before C2) at its first start: a signed kit is no kit to it, and its file is deleted (judge 1's probe of
    // 2e05191). While it runs it uses one unsigned kit, takes a new one, and takes someone's unsigned kit for an account whose signed kit it
    // dropped.
    for (const name of readdirSync(dir)) if ('auth' in JSON.parse(readFileSync(join(dir, name), 'utf8')).kit) rmSync(join(dir, name))
    const older = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor' })
    assert.equal(older.size(), 2)
    older.remove(returnKitKey(plainUsed))
    const plainNew = kitFor(5)
    const stranger = parse(wire(2, { account: address(3, 32), split: [{ bps: 9_000, quantum: '1' }] }))!
    assert.deepEqual([older.add(plainNew, 200, 4_000), older.add(stranger, 210, 4_000)], ['added', 'added'])
    run(restore)
    const again = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor' })
    // Both signed kits are back, the one over the stranger's kit; the unsigned kits are as the older release left them (the used one stays
    // gone); the copy is left as it was.
    assert.deepEqual(again.get(returnKitKey(signedOne))!.kit, signedOne)
    assert.deepEqual(again.get(returnKitKey(signedFour))!.kit, signedFour)
    assert.equal(again.get(returnKitKey(plainUsed)), undefined)
    assert.deepEqual([again.get(returnKitKey(plainKept))!.kit, again.get(returnKitKey(plainNew))!.kit], [plainKept, plainNew])
    assert.equal(again.size(), 4)
    assert.equal(readdirSync(join(state, 'return-kits.before-rollback')).length, 4)
    for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600)
  } finally { rmSync(state, { recursive: true, force: true }) }
})

test('the kit store reads back only its own kits: another deployment\'s file, a broken or altered one and a leftover temporary file are dropped', () => {
  const dir = scratch()
  try {
    const store = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor' })
    store.add(kitFor(1), 100, 4_000)
    store.add(kitFor(2), 100, 4_000)
    store.add(kitFor(3), 100, 4_000)
    store.add(kitFor(4), 100, 4_000)
    const [one, two, three, four] = readdirSync(dir).sort()
    // A file whose kit is no kit any more (an unknown field), one that is not JSON, one kept past its order's expiry, and one moved under another name.
    const altered = JSON.parse(readFileSync(join(dir, one), 'utf8'))
    writeFileSync(join(dir, one), JSON.stringify({ ...altered, kit: { ...altered.kit, extra: 1 } }))
    writeFileSync(join(dir, two), '{"v":2,')
    writeFileSync(join(dir, four), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, four), 'utf8')), until: 5_001 }))
    writeFileSync(join(dir, `${'ab'.repeat(32)}.json`), readFileSync(join(dir, three), 'utf8'))
    writeFileSync(join(dir, `${'cd'.repeat(32)}.json.tmp`), 'half')
    writeFileSync(join(dir, 'notes.txt'), 'not the store\'s')
    const metrics = createRelayMetrics()
    const again = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor', metrics })
    assert.equal(again.size(), 1)
    assert.deepEqual(readdirSync(dir).sort(), [three, 'notes.txt'].sort(), 'what is no kit of this store is removed; a file that is not the store\'s stays')
    assert.equal(metrics.flush().counters['hops.return_kits.unreadable'], 4)
    // The same directory under another deployment: nothing of it is this node's.
    assert.equal(createReturnKitStore({ dir, scope: 'thorchain-1/thor1other', prefix: 'thor' }).size(), 0)
    assert.deepEqual(readdirSync(dir), ['notes.txt'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the kit store is capped: a full store lets go of the oldest kit of a swap that was never paid, and takes no more only when every kit it holds was funded; a kit leaves at the end of its time', () => {
  const dir = scratch()
  try {
    const metrics = createRelayMetrics()
    const store = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor', maxKits: 3, metrics })
    const held = () => store.list().map(entry => entry.kit.account).sort()
    const accounts = (...seeds: number[]) => seeds.map(seed => address(seed, 32)).sort()
    assert.deepEqual([[1, 300], [2, 100], [3, 200]].map(([seed, height]) => store.add(kitFor(seed), height, 4_000)), ['added', 'added', 'added'])
    assert.equal(store.add(kitFor(2), 400, 4_000), 'same', 'a kit it holds is still answered at the cap')
    // Full. The oldest (taken at 100) was never funded: it makes room.
    assert.equal(store.add(kitFor(4), 400, 4_000), 'evicted')
    assert.deepEqual([held(), readdirSync(dir).length], [accounts(1, 3, 4), 3])
    // The oldest now (taken at 200) was funded: it stays, and the oldest never-funded goes instead.
    store.note(returnKitKey(kitFor(3)), { funded: true })
    assert.equal(store.add(kitFor(5), 500, 4_000), 'evicted')
    assert.deepEqual(held(), accounts(3, 4, 5))
    // Every kit funded: no kit makes room, and nothing is taken.
    store.note(returnKitKey(kitFor(4)), { funded: true })
    store.note(returnKitKey(kitFor(5)), { funded: true })
    assert.equal(store.add(kitFor(6), 600, 4_000), 'full')
    assert.deepEqual([held(), readdirSync(dir).length, metrics.flush().counters['hops.return_kits.evicted']], [accounts(3, 4, 5), 3, 2])
    // A kit is kept through `until`: the node's own lifetime for it, or its order's expiry if that is sooner.
    const timed = createReturnKitStore({ dir: join(dir, 'timed'), scope: SCOPE, prefix: 'thor' })
    timed.add(kitFor(1, 1_000), 100, 5_000)
    timed.add(kitFor(2, 9_000), 100, 2_000)
    timed.add(kitFor(3, 9_000), 100, 3_000)
    assert.deepEqual(timed.list().map(entry => entry.until), [1_000, 2_000, 3_000])
    assert.equal(timed.sweep(1_000), 0)
    assert.equal(timed.sweep(1_001), 1)
    assert.equal(timed.sweep(2_001), 1)
    assert.deepEqual([timed.size(), readdirSync(join(dir, 'timed')).length], [1, 1])
    // The cap bounds new kits; kits on disk from a larger setting are all read back.
    const large = createReturnKitStore({ dir: join(dir, 'large'), scope: SCOPE, prefix: 'thor', maxKits: 5 })
    for (let seed = 1; seed <= 5; seed++) large.add(kitFor(seed), 100 + seed, 4_000)
    const small = createReturnKitStore({ dir: join(dir, 'large'), scope: SCOPE, prefix: 'thor', maxKits: 2 })
    assert.deepEqual([small.size(), small.add(kitFor(9), 200, 4_000), small.size()], [5, 'evicted', 5])
    assert.throws(() => createReturnKitStore({ scope: SCOPE, prefix: 'thor', maxKits: 0 }), /bounds/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the kit store without a directory lives in memory (tests); a kit that cannot be written is not taken, and evicts nothing', () => {
  const memory = createReturnKitStore({ scope: SCOPE, prefix: 'thor' })
  assert.equal(memory.add(kitFor(1), 1, 9), 'added')
  assert.equal(memory.list().length, 1)
  const dir = scratch()
  try {
    const store = createReturnKitStore({ dir, scope: SCOPE, prefix: 'thor', maxKits: 1 })
    assert.equal(store.add(kitFor(1), 1, 9), 'added')
    rmSync(dir, { recursive: true, force: true })
    assert.throws(() => store.add(kitFor(2), 2, 9))
    assert.deepEqual(store.list().map(entry => entry.kit.account), [address(1, 32)], 'the new kit is not kept in memory (it would not survive a restart), and the old one stays')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
