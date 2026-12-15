import assert = require('node:assert/strict')
import test = require('node:test')

import { address } from '../testing/harness'
import {
  drivePlanJson, escrowOrderJson, escrowSource, escrowSwapMemo, MAX_PACKAGE_BYTES, MAX_PLAN_ENTRIES, MAX_SEALED_BYTES, parseDriveEnvelope, parseDriveRequest, parseEscrowOrder, samePlan,
} from './driveEnvelope'

// Stage B, the driven exit: the request of `POST /drive` and the plaintext of its sealed envelope (strict: exactly the wire form, every
// size bounded). Whether the package inside is one is vault-core's to say (drive.test.ts, the intake).

const hex = (seed: number) => seed.toString(16).padStart(2, '0').repeat(32)
const OWNER_KEY = Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 0x11)]).toString('base64')
const order = (extra: Record<string, unknown> = {}) => ({
  asset: 'BTC.BTC', destination: 'bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3', min_out_per_1e8: '150', min_part: '500000000', owner_key: OWNER_KEY, ...extra,
})
const PACKAGE = '{"version":"hops/v1/driver-package","deployment_id":"00"}'
const wire = (extra: Record<string, unknown> = {}) => ({
  v: 1, package: PACKAGE, plan: [{ slot_k: 0, not_before_height: 1_100 }, { cm_hint: hex(7), slot_k: 3, not_before_height: 1_250 }], expires_height: 9_000, ...extra,
})
const parse = (value: unknown) => parseDriveEnvelope(Buffer.from(JSON.stringify(value)))

test('the request: { v: 1, sealed } with the canonical base64 of at most 98,304 bytes, and nothing else', () => {
  const sealed = Buffer.alloc(120, 5)
  assert.deepEqual(parseDriveRequest({ v: 1, sealed: sealed.toString('base64') }), sealed)
  assert.equal(parseDriveRequest({ v: 1, sealed: Buffer.alloc(MAX_SEALED_BYTES, 1).toString('base64') })?.length, MAX_SEALED_BYTES)
  const refused = (body: unknown, why: string) => assert.equal(parseDriveRequest(body), undefined, why)
  refused(undefined, 'no body')
  refused('{}', 'a string')
  refused([{ v: 1, sealed: 'AAAA' }], 'a list')
  refused({ sealed: 'AAAA' }, 'no version')
  refused({ v: 2, sealed: 'AAAA' }, 'another version')
  refused({ v: '1', sealed: 'AAAA' }, 'the version as text')
  refused({ v: 1, sealed: 'AAAA', to: 'x' }, 'an unknown field')
  refused({ v: 1 }, 'nothing sealed')
  for (const bad of ['', 'AA', 'AAA', 'AAAA=', 'AA==AA', '!!!!', 'AAA\n', ' AAAA', 'QUJD-_==', 5, null, ['AAAA'], 'AB==']) refused({ v: 1, sealed: bad }, `sealed ${JSON.stringify(bad)}`)
  refused({ v: 1, sealed: Buffer.alloc(MAX_SEALED_BYTES + 1).toString('base64') }, 'one byte too many')
})

test('the envelope: the package as it is, a plan of at most 16 entries and an expiry', () => {
  const envelope = parse(wire())!
  assert.deepEqual(envelope, { package: Buffer.from(PACKAGE), plan: [{ slotK: 0, notBeforeHeight: 1_100 }, { cmHint: hex(7), slotK: 3, notBeforeHeight: 1_250 }], expiresHeight: 9_000 })
  assert.deepEqual({ v: 1, package: envelope.package.toString(), ...drivePlanJson(envelope) }, wire(), 'the wire form comes back as it went in')
  assert.deepEqual(parse(wire({ plan: [] }))!.plan, [], 'no plan: every note is due at once')
  // The members in any order: what is sealed is authenticated, and its meaning is in its members.
  assert.deepEqual(parse({ expires_height: 9_000, plan: wire().plan, package: PACKAGE, v: 1 }), envelope)
  // The largest values that are still an envelope.
  assert.ok(parse(wire({ package: 'x'.repeat(MAX_PACKAGE_BYTES), expires_height: Number.MAX_SAFE_INTEGER,
    plan: Array.from({ length: MAX_PLAN_ENTRIES }, (_value, k) => ({ slot_k: 1_023 - k, not_before_height: 0 })) })))
  // Two envelopes of one package are the same when plan and expiry are.
  assert.ok(samePlan(envelope, parse(wire())!))
  assert.ok(!samePlan(envelope, parse(wire({ expires_height: 9_001 }))!))
  assert.ok(!samePlan(envelope, parse(wire({ plan: [{ slot_k: 0, not_before_height: 1_101 }, { cm_hint: hex(7), slot_k: 3, not_before_height: 1_250 }] }))!))
})

test('the relative plan: an entry carries after_blocks in place of not_before_height (exactly one of the two), and a standby\'s envelope standby_after_blocks', () => {
  const refused = (value: unknown, why: string) => assert.equal(parse(value), undefined, why)
  const relative = parse(wire({ plan: [{ slot_k: 0, after_blocks: 30 }, { cm_hint: hex(7), slot_k: 3, after_blocks: 0 }, { slot_k: 1, not_before_height: 1_250 }], standby_after_blocks: 600 }))!
  assert.deepEqual({ plan: relative.plan, expiresHeight: relative.expiresHeight, standbyAfterBlocks: relative.standbyAfterBlocks },
    { plan: [{ slotK: 0, afterBlocks: 30 }, { cmHint: hex(7), slotK: 3, afterBlocks: 0 }, { slotK: 1, notBeforeHeight: 1_250 }], expiresHeight: 9_000, standbyAfterBlocks: 600 })
  assert.deepEqual(drivePlanJson(relative), { plan: [{ slot_k: 0, after_blocks: 30 }, { cm_hint: hex(7), slot_k: 3, after_blocks: 0 }, { slot_k: 1, not_before_height: 1_250 }], expires_height: 9_000, standby_after_blocks: 600 },
    'the wire form comes back as it went in')
  // The form before it is what it was: no member more in what the store keeps.
  assert.deepEqual(drivePlanJson(parse(wire())!), { plan: wire().plan, expires_height: 9_000 })
  assert.equal(parse(wire())!.standbyAfterBlocks, undefined)
  // The two forms of one time are two plans.
  assert.ok(!samePlan(parse(wire({ plan: [{ slot_k: 0, after_blocks: 5 }] }))!, parse(wire({ plan: [{ slot_k: 0, not_before_height: 5 }] }))!))
  assert.ok(!samePlan(relative, parse(wire({ plan: [{ slot_k: 0, after_blocks: 30 }, { cm_hint: hex(7), slot_k: 3, after_blocks: 0 }, { slot_k: 1, not_before_height: 1_250 }], standby_after_blocks: 601 }))!))
  // Exactly one of the two.
  refused(wire({ plan: [{ slot_k: 0, after_blocks: 30, not_before_height: 1_100 }] }), 'both')
  refused(wire({ plan: [{ slot_k: 0 }] }), 'neither')
  refused(wire({ plan: [{ cm_hint: hex(7), slot_k: 0 }] }), 'neither, with a hint')
  refused(wire({ plan: [{ slot_k: 0, after_blocks: 30, amount: '5' }] }), 'another member')
  // 0 to 403,200 blocks: the longest a package is kept. An offset is not compared with the expiry here (the intake does, with the chain's height).
  assert.ok(parse(wire({ plan: [{ slot_k: 0, after_blocks: 403_200 }] })))
  assert.ok(parse(wire({ plan: [{ slot_k: 0, after_blocks: 9_500 }] })), 'longer than the expiry\'s own number')
  for (const bad of [-1, 0.5, 403_201, 2 ** 53, '30', null, true]) refused(wire({ plan: [{ slot_k: 0, after_blocks: bad }] }), `after_blocks ${bad}`)
  // standby_after_blocks: 1 to 403,200, and more than every after_blocks of the plan (a standby that acted with the driver would prove the same notes).
  assert.ok(parse(wire({ plan: [{ slot_k: 0, after_blocks: 30 }], standby_after_blocks: 31 })))
  assert.ok(parse(wire({ plan: [], standby_after_blocks: 1 })))
  assert.ok(parse(wire({ standby_after_blocks: 403_200 })), 'beside a plan of absolute heights')
  for (const bad of [0, -1, 1.5, 403_201, '600', null]) refused(wire({ plan: [], standby_after_blocks: bad }), `standby_after_blocks ${bad}`)
  refused(wire({ plan: [{ slot_k: 0, after_blocks: 30 }], standby_after_blocks: 30 }), 'not more than an after_blocks')
  refused(wire({ plan: [{ slot_k: 0, after_blocks: 30 }, { slot_k: 1, after_blocks: 700 }], standby_after_blocks: 600 }), 'less than one of them')
  refused(wire({ standby_after_height: 600 }), 'the package\'s own member is not the envelope\'s')
})

test('the envelope parser refuses what is not UTF-8 JSON of exactly the form, and every value outside its bounds', () => {
  const refused = (value: unknown, why: string) => assert.equal(parse(value), undefined, why)
  assert.equal(parseDriveEnvelope(Buffer.from('{"v":1,')), undefined, 'cut JSON')
  assert.equal(parseDriveEnvelope(Buffer.concat([Buffer.from(JSON.stringify(wire()).slice(0, -1)), Buffer.from([0xff, 0x7d])])), undefined, 'not UTF-8')
  assert.equal(parseDriveEnvelope(Buffer.alloc(0)), undefined, 'empty')
  refused([wire()], 'a list')
  refused('x', 'a string')
  refused({ ...wire(), memo: 'x' }, 'an unknown field')
  refused({ ...wire(), standby_after_height: 5 }, 'a field of the package\'s own')
  for (const key of Object.keys(wire())) {
    const body: Record<string, unknown> = wire()
    delete body[key]
    refused(body, `without ${key}`)
  }
  refused(wire({ v: 2 }), 'another version')
  // The package: printable ASCII on one line, bounded. No more is asked of it here.
  for (const bad of ['', 'x', 'x'.repeat(MAX_PACKAGE_BYTES + 1), 'two\nlines', 'tab\there', 'null\u0000byte', 'ümlaut', 7, null, { version: 'hops/v1/driver-package' }]) refused(wire({ package: bad }), `package ${JSON.stringify(bad).slice(0, 20)}`)
  for (const expiry of [0, -5, 1.5, 2 ** 53, '9000', null]) refused(wire({ expires_height: expiry, plan: [] }), `expires_height ${expiry}`)
  // The plan.
  refused(wire({ plan: { 0: { slot_k: 0, not_before_height: 1 } } }), 'a plan that is no list')
  refused(wire({ plan: Array.from({ length: MAX_PLAN_ENTRIES + 1 }, (_value, k) => ({ slot_k: k, not_before_height: 0 })) }), '17 entries')
  refused(wire({ plan: [{ slot_k: 0 }] }), 'an entry without a height')
  refused(wire({ plan: [{ slot_k: 0, not_before_height: 1, amount: '5' }] }), 'an entry with another field')
  refused(wire({ plan: [{ slot_k: 0, not_before_height: 1, cm_hint: null }] }), 'a hint that is null')
  for (const k of [-1, 1_024, 0.5, '0', null]) refused(wire({ plan: [{ slot_k: k, not_before_height: 1 }] }), `slot_k ${k}`)
  for (const height of [-1, 1.5, 2 ** 53, '1', null]) refused(wire({ plan: [{ slot_k: 0, not_before_height: height }] }), `not_before_height ${height}`)
  for (const hint of ['AB'.repeat(32), hex(1).slice(2), `0x${hex(1).slice(2)}`, 5]) refused(wire({ plan: [{ cm_hint: hint, slot_k: 0, not_before_height: 1 }] }), `cm_hint ${hint}`)
  refused(wire({ plan: [{ slot_k: 2, not_before_height: 1 }, { slot_k: 2, not_before_height: 2 }] }), 'the same slot twice')
  refused(wire({ plan: [{ cm_hint: hex(1), slot_k: 1, not_before_height: 1 }, { cm_hint: hex(1), slot_k: 2, not_before_height: 2 }] }), 'the same hint twice')
  refused(wire({ plan: [{ slot_k: 0, not_before_height: 9_001 }] }), 'a note that would leave after the package has')
  assert.ok(parse(wire({ plan: [{ slot_k: 0, not_before_height: 9_000 }] })), 'at the expiry itself')
  // No escrow in the envelope: the package names the escrow its home is, and the node takes the order from nowhere else.
  refused(wire({ escrow: { factory: address(5, 32), order: order() } }), 'an escrow next to the package')
  refused(wire({ escrow: null }), 'an escrow that is null')
})

test('the escrow order: the escrow contract\'s own bounds, amounts as decimal strings, the owner key a compressed point in canonical base64', () => {
  assert.deepEqual(escrowOrderJson(parseEscrowOrder(order())!), order(), 'as the contracts read it')
  assert.equal(escrowSwapMemo(parseEscrowOrder(order())!), '=:BTC.BTC:bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3:1')
  assert.ok(parseEscrowOrder(order({ asset: 'ETH.DAI-0X6B175474E89094C44DA98B954EEDEAC495271D0F', destination: '0x000000000000000000000000000000000000dEaD' })))
  assert.ok(parseEscrowOrder(order({ owner_key: Buffer.concat([Buffer.from([3]), Buffer.alloc(32, 0xfe)]).toString('base64'), min_out_per_1e8: ((1n << 128n) - 1n).toString() })))
  const refused = (extra: Record<string, unknown>, why: string) => assert.equal(parseEscrowOrder(order(extra)), undefined, why)
  assert.equal(parseEscrowOrder({ ...order(), streaming: 5 }), undefined, 'an unknown field')
  for (const key of Object.keys(order())) {
    const body: Record<string, unknown> = order()
    delete body[key]
    assert.equal(parseEscrowOrder(body), undefined, `without ${key}`)
  }
  // RUNE into RUNE is no swap; a short name is not a pool's own; nothing a memo reads as another field.
  for (const asset of ['THOR.RUNE', 'BTC', 'btc.btc', 'BTC.BTC:x', 'BTC/BTC', '.BTC', 'BTC.', `ETH.${'A'.repeat(140)}`, 7]) refused({ asset }, `asset ${asset}`)
  // 31 to 100 letters and digits: longer than any THORName.
  for (const destination of ['short', 'a'.repeat(30), 'a'.repeat(101), `${'a'.repeat(31)}:x`, `${'a'.repeat(31)}/b`, `${'a'.repeat(31)} `, 7]) refused({ destination }, `destination ${String(destination).slice(0, 12)}`)
  for (const amount of ['0', '', '01', '-1', '1.5', '1e8', 150, (1n << 128n).toString(), null]) {
    refused({ min_out_per_1e8: amount }, `min_out_per_1e8 ${amount}`)
    refused({ min_part: amount }, `min_part ${amount}`)
  }
  const point = (first: number, length = 33) => Buffer.concat([Buffer.from([first]), Buffer.alloc(length - 1, 0x11)]).toString('base64')
  for (const key of [point(4), point(0), point(2, 32), point(2, 34), `${OWNER_KEY.slice(0, -1)}=`, `${OWNER_KEY.slice(0, -1)}-`, Buffer.alloc(33, 2).toString('hex'), 7, null]) refused({ owner_key: key }, `owner_key ${String(key).slice(0, 8)}`)
})

// FU-N2 (errata E-107): an escrow swaps from RUNE or from the coin its order names in a sixth member `from` (escrow `order.rs`, vault-core
// `driver.rs` writes it after `owner_key`). A package whose order named it was no envelope before: the node now reads it as the escrow does.
test('FU-N2: the escrow order\'s optional sixth member `from`, read as the escrow reads it, round trip, and the coin\'s bank denomination', () => {
  const withFrom = { ...order(), from: 'BTC-BTC' }
  const parsed = parseEscrowOrder(withFrom)
  assert.equal(parsed?.from, 'BTC-BTC')
  assert.deepEqual(escrowOrderJson(parsed!), withFrom, 'as the contracts read it')
  assert.deepEqual(Object.keys(escrowOrderJson(parsed!)), ['asset', 'destination', 'min_out_per_1e8', 'min_part', 'owner_key', 'from'], '`from` last, as vault-core writes it')
  assert.equal(parseEscrowOrder(order())?.from, undefined)
  assert.ok(!('from' in escrowOrderJson(parseEscrowOrder(order())!)), 'an order from RUNE keeps its JSON (and its hash, its address)')
  assert.equal(escrowSwapMemo(parsed!), '=:BTC.BTC:bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3:1')
  // The escrow's own vectors (contract.rs e107_the_coin_an_order_swaps_from_and_its_bank_denomination).
  for (const [from, denom, secured, synth, ticker] of [
    ['THOR.TCY', 'tcy', false, false, 'TCY'], ['THOR.RUJI', 'x/ruji', false, false, 'RUJI'], ['THOR.TOR', 'tor', false, false, 'TOR'],
    ['THOR.NAMI', 'thor.nami', false, false, 'NAMI'], ['BTC-BTC', 'btc-btc', true, false, 'BTC'], ['ETH-USDC-0XA0B8', 'eth-usdc-0xa0b8', true, false, 'USDC'],
    ['BTC/BTC', 'btc/btc', false, true, 'BTC'],
  ] as const) {
    const source = escrowSource(from)
    assert.deepEqual([source?.denom, source?.secured, source?.synth, source?.ticker, source?.notation], [denom, secured, synth, ticker, from], from)
    assert.equal(parseEscrowOrder({ ...order(), from })?.from, from, from)
  }
  assert.equal(escrowSource(undefined)?.denom, 'rune')
  // Not a coin an escrow holds: RUNE itself (the order's default), an L1 coin, a trade asset, THOR's own as secured or synth, lower case, too long.
  for (const from of ['THOR.RUNE', 'BTC.BTC', 'BTC~BTC', 'THOR-RUJI', 'THOR/TCY', 'btc-btc', 'BTC-', '-BTC', 'BTC', `BTC-${'A'.repeat(130)}`, 'BTC-BTC:x', '']) {
    assert.equal(parseEscrowOrder({ ...order(), from }), undefined, `from ${from.slice(0, 12)}`)
  }
  // Not the payout itself; nothing coerced (null, a number); one member more is still no order.
  assert.ok(parseEscrowOrder({ ...order(), asset: 'THOR.TCY', from: 'THOR.RUJI' }))
  assert.equal(parseEscrowOrder({ ...order(), asset: 'THOR.TCY', from: 'THOR.TCY' }), undefined, 'the payout coin itself')
  assert.equal(parseEscrowOrder({ ...order(), from: null }), undefined, 'null')
  assert.equal(parseEscrowOrder({ ...order(), from: 7 }), undefined, 'a number')
  assert.equal(parseEscrowOrder({ ...withFrom, streaming: 5 }), undefined, 'a seventh member')
})

// NODE STEP 3: the payout coin as the escrow and vault-core take it (`asset_ok`: at most 128 characters in all, a chain of any length), not
// the node's older 16 and 110: a token of a long symbol is a coin like any other.
test('NODE STEP 3: the order\'s payout coin up to the escrow\'s 128 characters, a chain of any length, from any coin', () => {
  for (const asset of [`ETH.${'A'.repeat(124)}`, `ETH.USDC-0X${'DB'.repeat(56)}`, `${'C'.repeat(17)}.X`, `SOL.${'B'.repeat(111)}`]) {
    assert.equal(asset.length <= 128, true)
    assert.equal(parseEscrowOrder(order({ asset }))?.asset, asset, `asset of ${asset.length}`)
    assert.equal(parseEscrowOrder({ ...order({ asset }), from: 'THOR.TCY' })?.asset, asset, `asset of ${asset.length} from TCY`)
    assert.ok(escrowSwapMemo(parseEscrowOrder(order({ asset, destination: 'a'.repeat(100) }))!).length <= 250, 'the swap memo stays within THORNode\'s 250 bytes')
  }
  for (const asset of [`ETH.${'A'.repeat(125)}`, `${'C'.repeat(128)}.X`, 'ETH.A.B', 'ETH.a', 'THOR.RUNE']) {
    assert.equal(parseEscrowOrder(order({ asset })), undefined, `asset ${asset.slice(0, 12)} of ${asset.length}`)
  }
})

test('the package is cut out of the plaintext as bytes: the same envelopes as a JSON parser reads, in any spelling of the text, and never a text the two would read differently', () => {
  const text = (json: string) => parseDriveEnvelope(Buffer.from(json))
  const plan = '[{"slot_k":0,"not_before_height":1100}]'
  const line = '{"version":"hops/v1/driver-package","sk":"00","note":"a \\\\ and a / and {braces} , : [ ]"}'
  const quoted = JSON.stringify(line)
  const expected = { package: Buffer.from(line), plan: [{ slotK: 0, notBeforeHeight: 1_100 }], expiresHeight: 9_000 }
  // Any order of the members, any white space, the package first, in the middle or last.
  for (const json of [
    `{"v":1,"package":${quoted},"plan":${plan},"expires_height":9000}`,
    `{"package":${quoted},"v":1,"plan":${plan},"expires_height":9000}`,
    `{"plan":${plan},"expires_height":9000,"v":1,"package":${quoted}}`,
    ` {\n\t"v" : 1 ,\r\n "plan" : ${plan} , "package"\n:\n${quoted} , "expires_height" : 9000 }\n`,
  ]) assert.deepEqual(text(json), expected, json.slice(0, 40))
  // Escapes a JSON writer may use for printable ASCII: the solidus, and \u00XX.
  assert.deepEqual(text(`{"v":1,"package":"{\\"a\\":\\"\\/\\u0041\\u007e\\u005C\\"}","plan":[],"expires_height":9000}`)?.package.toString(), '{"a":"/A~\\"}')
  // A package whose own text holds the word "package", quotes and braces does not confuse the cut.
  const tricky = '{"package":"\\"package\\":\\"x\\"","plan":[],"v":1}'
  assert.deepEqual(text(`{"v":1,"package":${JSON.stringify(tricky)},"plan":[],"expires_height":9000}`)?.package.toString(), tricky)
  // What a JSON parser would read as an envelope, but in a spelling the cut does not take: no envelope (never a different package).
  for (const [json, why] of [
    [`{"v":1,"pack\\u0061ge":${quoted},"plan":${plan},"expires_height":9000}`, 'the member\'s name written with an escape'],
    [`{"v":1,"package":"xx","package":${quoted},"plan":${plan},"expires_height":9000}`, 'the member twice'],
    [`{"v":1,"package":${quoted},"plan":${plan},"expires_height":9000,"package":"xx"}`, 'the member twice, the other way round'],
    [`{"v":1,"plan":[{"slot_k":0,"not_before_height":1100,"package":${quoted}}],"expires_height":9000}`, 'the member inside the plan only'],
    [`{"v":1,"package":{"package":${quoted}},"plan":${plan},"expires_height":9000}`, 'a package that is an object'],
    [`{"v":1,"package":[${quoted}],"plan":${plan},"expires_height":9000}`, 'a package that is a list'],
    [`{"v":1,"package":null,"plan":${plan},"expires_height":9000}`, 'no package'],
    [`{"v":1,"package":${quoted},"plan":${plan},"expires_height":9000} x`, 'something after the object'],
    [`{"v":1,"package":${quoted},"plan":${plan},"expires_height":9000}{}`, 'a second object'],
    [`[{"v":1,"package":${quoted},"plan":${plan},"expires_height":9000}]`, 'a list'],
    [`{"v":1,"package":${quoted.slice(0, -1)},"plan":${plan},"expires_height":9000}`, 'a string that does not end'],
    [`{"v":1,"package":"line one\\nline two","plan":${plan},"expires_height":9000}`, 'an escape for a control character'],
    [`{"v":1,"package":"\\u00fcmlaut","plan":${plan},"expires_height":9000}`, 'an escape beyond ASCII'],
    [`{"v":1,"package":"\\u004","plan":${plan},"expires_height":9000}`, 'a cut escape'],
    [`{"v":1,"package":"x","plan":${plan},"expires_height":9000}`, 'one byte'],
    ['{}', 'an empty object'], ['', 'nothing'], ['{"v":1,', 'cut'], ['"package"', 'a string'],
  ] as const) assert.equal(text(json), undefined, why)
  // Against a JSON parser's own reading, over spellings made by a generator: wherever both take the text, they take the same package and plan.
  const reference = (json: string) => {
    let value: Record<string, unknown>
    try { value = JSON.parse(json) as Record<string, unknown> } catch (_error) { return undefined }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'expires_height,package,plan,v' || value.v !== 1 || typeof value.package !== 'string' ||
        !/^[\x20-\x7e]{2,65536}$/.test(value.package) || !Array.isArray(value.plan) || value.plan.length !== 0 || value.expires_height !== 9_000) return undefined
    return value.package
  }
  let state = 7
  const next = (below: number) => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state % below }
  const pieces = ['"', '\\', '/', '{', '}', '[', ']', ',', ':', ' ', 'package', '"package":', 'a', '0', '\\"', '\\\\', '\\u0041', '\\n', '\u00e9', '"v":1', '\t']
  let taken = 0
  for (let round = 0; round < 20_000; round++) {
    const inner = Array.from({ length: 1 + next(8) }, () => pieces[next(pieces.length)]).join('')
    const members = [`"v":1`, `"plan":[]`, `"expires_height":9000`]
    // Half the time a well-formed string of the pieces, half the time the pieces raw (mostly no JSON at all).
    members.splice(next(4), 0, `"package":${next(2) ? JSON.stringify(inner) : `"${inner}"`}`)
    const json = `{${members.join(next(2) ? ',' : ' , ')}}`
    const mine = text(json)
    const theirs = reference(json)
    if (mine) {
      taken++
      assert.equal(mine.package.toString('latin1'), theirs, `the cut took another package than the JSON parser: ${json}`)
    } else if (theirs !== undefined) {
      // Stricter than the JSON parser only where the text spells the member twice (the generator's own "package": pieces at the top level cannot do that) or uses an escape the cut refuses.
      assert.ok(/\\u00[01]|\\[bfnrt]/.test(json), `the cut refused what the JSON parser takes: ${json}`)
    }
  }
  assert.ok(taken > 500, `the generator makes envelopes (${taken})`)
})
