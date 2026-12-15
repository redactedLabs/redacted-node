import assert = require('node:assert/strict')
import test = require('node:test')

import { bech32Encode, jcs, toHex } from '../src/format'
import { checkRegistry, makeEntry, parseRegistry, Registry, RegistryError, registrySha256, rotationChain } from '../src/registry'
import { addr, h, partner, registryFor } from './fixtures'

const codes = (value: unknown, previous?: Registry) => checkRegistry(value, { previous }).map(issue => issue.code)

test('a sound registry passes and must be in JCS form', () => {
  const registry = registryFor([partner('acme'), partner('beta')])
  assert.deepEqual(codes(registry), [])
  assert.doesNotThrow(() => parseRegistry(`${jcs(registry)}\n`))
  assert.throws(() => parseRegistry(JSON.stringify(registry, null, 2)), (error: unknown) => error instanceof RegistryError && error.issues[0].code === 'not_canonical')
  assert.equal(registrySha256(registry), registrySha256(JSON.parse(jcs(registry))))
})

test('every value rule refuses', () => {
  const base = registryFor([partner('acme')])
  const cases: Array<[Partial<Registry> | Record<string, unknown>, string]> = [
    [{ v: 2 as 1 }, 'format'],
    [{ deployment: { ...base.deployment, deployment_id: toHex(h('x')) } }, 'deployment'],
    [{ periods: { genesis_height: 0, blocks: 0 } }, 'periods'],
    [{ listed_coins: [{ denom: 'btc-btc', pool: 'BTC.BTC' }] }, 'listed_coins'],
    [{ listed_coins: [{ denom: 'rune' }, { denom: 'btc-btc' }] }, 'listed_coins'],
    [{ bucket_grid: [125, 160] }, 'bucket_grid'],
    [{ share_schedule: [{ from_rune: '5', share_bps: 1000 }] }, 'share_schedule'],
    [{ share_schedule: [{ from_rune: '0', share_bps: 1000 }, { from_rune: '0', share_bps: 2000 }] }, 'share_schedule'],
    [{ share_cap_bps: 9_001 }, 'share_cap_bps'],
    [{ min_payout_rune: '-1' }, 'min_payout_rune'],
    [{ node_cap: { ...base.node_cap, median_min_operators: 2 } }, 'node_cap'],
    [{ node_cap: { ...base.node_cap, floor_min_operators: 1 } }, 'node_cap'],
    [{ sample: { min: 30, rate_bps: 200, max: 20 } }, 'sample'],
    [{ verifiers: [base.verifiers[0]] }, 'verifiers'],
    [{ verifiers: [base.verifiers[0], { ...base.verifiers[1], seal_key: base.verifiers[0].seal_key }] }, 'verifiers'],
    [{ verifiers: [base.verifiers[0], { ...base.verifiers[1], seal_key: '00'.repeat(32) }] }, 'verifiers'],
    [{ extra: 1 }, 'format'],
  ]
  for (const [change, code] of cases) assert.ok(codes({ ...base, ...change }).includes(code), `${JSON.stringify(change).slice(0, 80)} → ${code}`)
})

test('partner entries: self-signed, self-certifying id, address payouts only, unique', () => {
  const acme = partner('acme')
  const base = registryFor([acme])
  const entry = base.partners[0]
  assert.ok(codes({ ...base, partners: [{ ...entry, slug: 'renamed' }] }).includes('self_signature'), 'a changed entry needs a new signature')
  assert.ok(codes({ ...base, partners: [{ ...entry, partner_id: toHex(h('x')) }] }).includes('partner_id'))
  const reserve = makeEntry({ statementSeed: acme.seed, slug: 'acme', fromPeriod: 0, payoutAddress: acme.payout })
  assert.ok(codes({ ...base, partners: [{ ...reserve, payout: { kind: 'reserve' } }] }).includes('payout'), 'the reserve kind is dropped')
  const maya = makeEntry({ statementSeed: acme.seed, slug: 'acme', fromPeriod: 0, payoutAddress: bech32Encode('maya', h('maya').slice(0, 20)) })
  assert.ok(codes({ ...base, partners: [maya] }).includes('payout'), 'another chain\'s address is refused')
  const twice = makeEntry({ statementSeed: acme.seed, slug: 'acme2', fromPeriod: 0, payoutAddress: acme.payout })
  assert.ok(codes({ ...base, partners: [entry, twice] }).some(code => code === 'partners'))
  const beta = partner('beta')
  const sameSlug = makeEntry({ statementSeed: beta.seed, slug: 'acme', fromPeriod: 0, payoutAddress: beta.payout })
  assert.ok(codes({ ...base, partners: [entry, sameSlug].sort((a, b) => (a.partner_id < b.partner_id ? -1 : 1)) }).includes('slug'))
})

test('key rotation: the old key signs the new entry, carry and strikes follow the chain', () => {
  const old = partner('acme')
  const next = partner('acme-new')
  const oldEntry = makeEntry({ statementSeed: old.seed, slug: 'acme', fromPeriod: 0, untilPeriod: 4, payoutAddress: old.payout })
  const newEntry = makeEntry({ statementSeed: next.seed, slug: 'acme-new', fromPeriod: 5, payoutAddress: next.payout, rotateFrom: { partnerId: old.id, oldSeed: old.seed } })
  const registry = { ...registryFor([]), partners: [oldEntry, newEntry].sort((a, b) => (a.partner_id < b.partner_id ? -1 : 1)) }
  assert.deepEqual(codes(registry), [])
  assert.deepEqual(rotationChain(registry, next.id), [old.id, next.id])
  const forged = makeEntry({ statementSeed: next.seed, slug: 'acme-new', fromPeriod: 5, payoutAddress: next.payout, rotateFrom: { partnerId: old.id, oldSeed: h('not the old key') } })
  assert.ok(codes({ ...registry, partners: [oldEntry, forged].sort((a, b) => (a.partner_id < b.partner_id ? -1 : 1)) }).includes('rotation'))
  const gap = makeEntry({ statementSeed: next.seed, slug: 'acme-new', fromPeriod: 7, payoutAddress: next.payout, rotateFrom: { partnerId: old.id, oldSeed: old.seed } })
  assert.ok(codes({ ...registry, partners: [oldEntry, gap].sort((a, b) => (a.partner_id < b.partner_id ? -1 : 1)) }).includes('rotation'))
})

test('pins are append-only: a changed or withdrawn pin, a deleted entry or a moved deployment is reported', () => {
  const acme = partner('acme')
  const base = registryFor([acme])
  const pinned = { ...base, pins: [{ partner_id: acme.id, period: 3, statement_sha256: toHex(h('s')) }] }
  assert.deepEqual(codes(pinned), [])
  assert.ok(codes({ ...pinned, pins: [] }, pinned).includes('pin_withdrawn'))
  assert.ok(codes({ ...pinned, pins: [{ ...pinned.pins[0], statement_sha256: toHex(h('t')) }] }, pinned).includes('pin_changed'))
  assert.ok(codes({ ...pinned, partners: [] , pins: [] }, pinned).includes('partner_removed'))
  assert.ok(codes({ ...pinned, periods: { genesis_height: 0, blocks: 2_000 } }, pinned).includes('immutable'))
  assert.ok(codes({ ...base, pins: [{ partner_id: toHex(h('nobody')), period: 1, statement_sha256: toHex(h('s')) }] }).includes('pins'))
  assert.ok(codes({ ...base, pins: [pinned.pins[0], pinned.pins[0]] }).includes('pins'))
  void addr
})
