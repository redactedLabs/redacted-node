import assert = require('node:assert/strict')
import test = require('node:test')

import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { toBase64, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhKeygenFromSeeds } from '../primitives/slhdsa'
import { claimRewardsMessage, mimirVoteMessage, registerMessage, setPayoutMessage } from '../cli'
import { batchActionOf } from '../node/batch'
import { createHopsChainReader, parseRescueCodes } from '../node/chain'
import { FEEDS } from '../node/feeds'
import { createNodeActions } from '../node/nodeActions'
import { ContractMessage, HopsSubmitter, isContractMessage, toContract, TxMessage } from '../node/submitter'
import { createLocalSigner } from '../signer/localSigner'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { E108_RELEASE_B_RELAXED, E132_RELEASE_B_RELAXED, E20A_REMOVED, E79_ADDED, E86_ADDED, E89_ADDED, E89_RELEASE_B_RELAXED, E90_ADDED, E98_E99_ADDED, FREEZE3, FREEZE3_DIR, freeze3Check, freeze3SumErrors, REQUESTED_QUERIES } from '../testing/freeze3'
import { address, chainContextOf, startMock } from '../testing/harness'
import { RELEASE_C_RESCUE } from '../testing/releaseC'
import { AGG_VERIFIER_SCHEMAS, aggVerifyMessage, EXECUTE_SCHEMAS, MIMIR_DELAY_FOLLOW_DAO, MIMIR_KEYS, parseExecuteMsg, VERIFIER_SCHEMAS } from './messages'
import { buildEnvelope } from './proofs'
import { STMT_FAST1 } from './notes'
import { denom, FieldSpec, list, option, Parser, SchemaError, shapeOf, struct, tagged, u32, u64, unit } from './schema'

/**
 * Conformance with WP-C's freeze 3 (bunker/freeze/C-freeze3-schemas, copied into test-vectors/hops-schemas): the node's own
 * message schemas compared with WP-C's JSON schemas field by field, the queries and answers of the chain reader, and the
 * messages the node builds. The integration tests check everything they send and ask through the same checker
 * (testing/freeze3.ts) and end with "freeze 3: ... conform".
 */

type JsonSchema = Record<string, any>

const resolve = (root: JsonSchema, node: JsonSchema): JsonSchema => {
  let current = node
  for (let step = 0; step < 32; step++) {
    if (typeof current.$ref === 'string') current = root.definitions[current.$ref.replace('#/definitions/', '')]
    else if (Array.isArray(current.allOf) && current.allOf.length === 1) current = current.allOf[0]
    else return current
  }
  throw new Error('Unresolvable schema')
}

/** The schema without its `null` alternative, and whether it had one (`Option<T>` in cosmwasm-schema). */
const nonNull = (root: JsonSchema, node: JsonSchema): { schema: JsonSchema; nullable: boolean } => {
  const resolved = resolve(root, node)
  if (Array.isArray(resolved.anyOf)) {
    const rest = resolved.anyOf.filter((item: JsonSchema) => resolve(root, item).type !== 'null')
    if (rest.length === 1 && rest.length < resolved.anyOf.length) return { schema: resolve(root, rest[0]), nullable: true }
  }
  if (Array.isArray(resolved.type) && resolved.type.includes('null')) {
    const types = resolved.type.filter((type: string) => type !== 'null')
    return { schema: { ...resolved, type: types.length === 1 ? types[0] : types }, nullable: true }
  }
  return { schema: resolved, nullable: false }
}

/** The variants of an externally tagged enum: `{ name: schema }`, unit variants (strings) as `'unit'`. */
const variantsOf = (root: JsonSchema, schema: JsonSchema): Record<string, JsonSchema | 'unit'> | undefined => {
  if (!Array.isArray(schema.oneOf)) return undefined
  const out: Record<string, JsonSchema | 'unit'> = {}
  for (const item of schema.oneOf.map((entry: JsonSchema) => resolve(root, entry))) {
    if (Array.isArray(item.enum)) for (const value of item.enum) out[value] = 'unit'
    else if (Array.isArray(item.required) && item.required.length === 1) out[item.required[0]] = item.properties[item.required[0]]
    else return undefined
  }
  return out
}

const enumValues = (root: JsonSchema, schema: JsonSchema): string[] | undefined => {
  if (Array.isArray(schema.enum)) return schema.enum
  const variants = variantsOf(root, schema)
  return variants && Object.values(variants).every(value => value === 'unit') ? Object.keys(variants) : undefined
}

/**
 * Every difference between a node parser and a freeze 3 schema: field names, required against optional, enum variants
 * and values, and JSON types. `subset(path)` names the enums of which the node parses only some variants (the top-level
 * messages: the node never parses the DAO's, the guardian's or canary claims).
 */
const differences = (parser: Parser, node: JsonSchema, root: JsonSchema, path: string, subset: (path: string) => boolean, optionalField = false): string[] => {
  const shape = shapeOf(parser)
  if (!shape) return [`${path}: the node's parser has no shape`]
  const { schema, nullable } = nonNull(root, node)
  if (shape.kind === 'option') {
    if (!nullable && !optionalField) return [`${path}: an Option in the node, not nullable in freeze 3`]
    return differences(shape.inner, schema, root, path, subset)
  }
  if (nullable && !optionalField) return [`${path}: nullable in freeze 3, required in the node`]
  switch (shape.kind) {
    case 'leaf':
      return schema.type === shape.json ? [] : [`${path}: ${shape.json} in the node, ${JSON.stringify(schema.type ?? Object.keys(schema))} in freeze 3`]
    case 'list':
      return schema.type === 'array' ? differences(shape.item, schema.items, root, `${path}[]`, subset) : [`${path}: a list in the node, ${schema.type} in freeze 3`]
    case 'unit': {
      const values = enumValues(root, schema)
      if (!values) return [`${path}: a unit enum in the node, not in freeze 3`]
      const missing = values.filter(value => !shape.values.includes(value))
      const extra = shape.values.filter(value => !values.includes(value))
      return [...missing.map(value => `${path}: freeze 3 value ${value} missing in the node`), ...extra.map(value => `${path}: value ${value} not in freeze 3`)]
    }
    case 'tagged': {
      const theirs = variantsOf(root, schema)
      if (!theirs) return [`${path}: an enum in the node, not in freeze 3`]
      const errors: string[] = []
      for (const [name, variant] of Object.entries(shape.variants)) {
        const other = theirs[name]
        if (other === undefined) errors.push(`${path}.${name}: not in freeze 3`)
        else if (other === 'unit') errors.push(`${path}.${name}: a struct variant in the node, a unit variant in freeze 3`)
        else errors.push(...differences(variant, other, root, `${path}.${name}`, subset))
      }
      if (!subset(path)) for (const name of Object.keys(theirs)) if (!(name in shape.variants)) errors.push(`${path}.${name}: freeze 3 variant missing in the node`)
      return errors
    }
    case 'struct': {
      if (schema.type !== 'object') return [`${path}: a struct in the node, ${schema.type} in freeze 3`]
      const properties: Record<string, JsonSchema> = schema.properties ?? {}
      const required: string[] = schema.required ?? []
      const errors: string[] = []
      const mine = new Map(shape.fields.map((field: FieldSpec) => [field[0], field]))
      for (const name of Object.keys(properties)) if (!mine.has(name)) errors.push(`${path}.${name}: freeze 3 field missing in the node`)
      for (const [name, field] of mine) {
        if (!(name in properties)) { errors.push(`${path}.${name}: not in freeze 3`); continue }
        const omitted = field.length === 3
        const optional = omitted || shapeOf(field[1])?.kind === 'option'
        if (required.includes(name) && optional) errors.push(`${path}.${name}: required in freeze 3, optional in the node`)
        if (!required.includes(name) && !optional) errors.push(`${path}.${name}: optional in freeze 3, required in the node`)
        errors.push(...differences(field[1], properties[name], root, `${path}.${name}`, subset, omitted))
      }
      return errors
    }
  }
}

/** Freeze 3 messages the node never parses: the DAO's, the guardian's, canary claims and account-contract callbacks. */
const NOT_PARSED = [
  'apply_account_creation_fee_update', 'apply_admission_delay_update', 'apply_agg_verifier', 'apply_canary_withdraw', 'apply_close_variants',
  'apply_denom_update', 'apply_lane_update', 'apply_protocol_fee_update', 'canary_claim', 'cancel_account_creation_fee_update',
  'cancel_admission_delay_update', 'cancel_agg_verifier', 'cancel_denom_update', 'cancel_lane_update', 'cancel_protocol_fee_update', 'dao_alarm',
  'fund_canary_pool', 'guardian', 'guardian_end_incident', 'guardian_unpause', 'lower_denom', 'lower_lanes', 'raise_account_creation_fee',
  'receive_return', 'register_absent_canary', 'register_canary_note', 'remove_close_variants', 'reset_node_alarm', 'schedule_account_creation_fee_update',
  'schedule_admission_delay_update', 'schedule_agg_verifier', 'schedule_canary_withdraw', 'schedule_close_variants', 'schedule_denom_update',
  'schedule_lane_update', 'schedule_protocol_fee_update', 'set_app_canaries', 'set_canary_bounties', 'set_challenge_params', 'set_guardian',
  'set_holdback', 'set_max_accounts_per_block', 'set_max_expiry_delta',
  // Freeze 3 v2.6 (pass 14, errata E-52): the DAO's immediate tightening.
  'tighten_admission',
]
/** Node registry messages the node never parses (the DAO's and the delegation market's). */
const NODE_NOT_PARSED = [
  'apply_bond_update', 'apply_churn_update', 'apply_reward_update', 'cancel_bond_update', 'cancel_churn_update', 'cancel_reward_update',
  'claim_delegation_rewards', 'claim_undelegated', 'close_delegation', 'delegate', 'evict', 'force_undelegate', 'fund_rewards', 'invite',
  'open_admission', 'open_delegation', 'remove', 'revoke_invite', 'schedule_bond_denom_update', 'schedule_bond_update', 'schedule_churn_update',
  'schedule_reward_update', 'set_delegation_enabled', 'slash', 'slash_released', 'undelegate', 'withdraw_reward_pool',
]

test('freeze 3 copies: the files are the ones WP-C published (SHA-256 sums), from the commit SOURCE.txt names', () => {
  assert.deepEqual(freeze3SumErrors(), [])
})

test('errata E-10, T02: the node\'s one timelock query is freeze 3\'s rescue_codes example, and its reader takes the answers the schema allows and refuses the ones it refuses', async () => {
  const sums = readFileSync(join(FREEZE3_DIR, 'SHA256SUMS'), 'utf8')
  // The timelock's API as published (release B's code 201 is release C's: the same file in v2.13.1, v2.14 and v2.14.1).
  assert.match(sums, /^bcde3d12d5b5f24ebcaa8cfb3f32886da6b4a9ba4e91cfd37802679d34dc6cb9  hops-timelock\.json$/m)
  assert.match(sums, /^3ccf2564f5b3de7dd339975a384618cf77383debece1ae00df58e14c6832cb48  examples\/hops-timelock\/query\/rescue_codes\.json$/m)
  const example = JSON.parse(readFileSync(join(FREEZE3_DIR, 'examples', 'hops-timelock', 'query', 'rescue_codes.json'), 'utf8'))
  const asked: Array<[string, Record<string, unknown>]> = []
  const reader = createHopsChainReader({ proxy: 'thor1proxy', query: async (contract, message) => { asked.push([contract, message]); return { codes: [], emergency_activations: [] } },
    height: async () => 1, balancesAt: async () => new Map(), queryAt: async () => null })
  assert.deepEqual(await reader.rescueCodes!('thor1timelock'), [])
  assert.deepEqual(asked, [['thor1timelock', example]])
  const check = freeze3Check()
  assert.deepEqual(check.query('timelock', example), [])
  const entry = { code_id: 206, checksum: RELEASE_C_RESCUE, registered_height: 28_700_000 }
  for (const answer of [{ codes: [entry], emergency_activations: [['thor1proxy', 28_800_000]] }, { codes: [], emergency_activations: [] }]) {
    assert.deepEqual(check.answer('timelock', example, answer), [], JSON.stringify(answer))
    assert.doesNotThrow(() => parseRescueCodes(answer))
  }
  for (const answer of [{ codes: [entry] }, { emergency_activations: [] }, { codes: [{ code_id: 206, checksum: entry.checksum }], emergency_activations: [] },
    { codes: [{ ...entry, code_id: -1 }], emergency_activations: [] }, { codes: [{ ...entry, code_id: '206' }], emergency_activations: [] }]) {
    assert.notDeepEqual(check.answer('timelock', example, answer), [], JSON.stringify(answer))
    assert.throws(() => parseRescueCodes(answer), JSON.stringify(answer))
  }
})

test('the node\'s execute schemas against freeze 3, field by field: every variant, field, Option, enum value and JSON type', () => {
  const root = FREEZE3.proxy.execute as JsonSchema
  const subset = (path: string) => path === 'msg' || path === 'msg.node'
  assert.deepEqual(differences(tagged(EXECUTE_SCHEMAS), root, root, 'msg', subset), [])
  // The variants the node does not parse are exactly the known ones, so a new freeze's new message is noticed.
  const top = variantsOf(root, root) ?? {}
  assert.deepEqual(Object.keys(top).filter(name => !(name in EXECUTE_SCHEMAS)).sort(), [...NOT_PARSED].sort())
  const nodeMsg = variantsOf(root, resolve(root, top.node as JsonSchema)) ?? {}
  const parsedNode = (shapeOf(EXECUTE_SCHEMAS.node) as { variants: Record<string, Parser> }).variants
  assert.deepEqual(Object.keys(nodeMsg).filter(name => !(name in parsedNode)).sort(), [...NODE_NOT_PARSED].sort())
  assert.deepEqual([...MIMIR_KEYS].sort(), enumValues(root, resolve(root, root.definitions.MimirKey))?.sort())
  // E-20: the verifiers' messages the node sends, against their interfaces (verify with the consumer, consume and prune receipts).
  for (const [schemas, iface] of [[VERIFIER_SCHEMAS, FREEZE3.stark.execute], [AGG_VERIFIER_SCHEMAS, FREEZE3.agg.execute]] as const) {
    assert.deepEqual(differences(tagged(schemas), iface as JsonSchema, iface as JsonSchema, 'verifier', () => false), [])
  }
  // The comparison finds a renamed field, an Option where freeze 3 requires the field, a wrong JSON type and a wrong enum.
  const control = (variants: Record<string, Parser>) => differences(tagged(variants), root, root, 'msg', subset)
  assert.deepEqual(control({ check_solvency: struct([['denomination', denom]]) }),
    ['msg.check_solvency.denom: freeze 3 field missing in the node', 'msg.check_solvency.denomination: not in freeze 3'])
  assert.deepEqual(control({ queue_release: struct([['denom', denom], ['limit', option(u32)]]) }),
    ['msg.queue_release.limit: required in freeze 3, optional in the node', 'msg.queue_release.limit: an Option in the node, not nullable in freeze 3'])
  assert.deepEqual(control({ queue_release: struct([['denom', denom], ['limit', denom]]) }), ['msg.queue_release.limit: string in the node, "integer" in freeze 3'])
  assert.deepEqual(control({ exit_lock: struct([['nullifiers', list(u64, 1, 2)]]) }),
    ['msg.exit_lock.hsalt: freeze 3 field missing in the node', 'msg.exit_lock.to: freeze 3 field missing in the node',
      'msg.exit_lock.nullifiers[]: integer in the node, "string" in freeze 3'])
  // A MimirKey with one key: every other key freeze 3 has is missing (errata E-89 adds deposit_delay and return_delay).
  assert.deepEqual(control({ node: tagged({ mimir_tally: struct([['key', unit('pause_registrations')]]) }) }).length, MIMIR_KEYS.length - 1)
})

const withoutDescriptions = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutDescriptions)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description').map(([key, item]) => [key, withoutDescriptions(item)]))
  return value
}

test('errata E-89: the delta adds the entry-wait keys to every MimirKey and their fields to the answers, and the checker holds both forms of admission_config to it', () => {
  // FU-N11: freeze 3 v2.14 (release C) is copied and has them (12 on v2.13.1's files: 2 keys in each of the 4 MimirKey definitions, 2 fields
  // of admission_config, 2 of node_mimir).
  assert.equal(E89_ADDED, 0)
  const keys = (FREEZE3.proxy.execute.definitions.MimirKey.oneOf as JsonSchema[]).flatMap(variant => variant.enum ?? [])
  assert.deepEqual([...keys].sort(), [...MIMIR_KEYS].sort())
  const admission = FREEZE3.proxy.responses.admission_config.properties
  for (const field of ['node_deposit_delay_blocks', 'node_return_delay_blocks']) assert.ok(admission[field], field)
  assert.ok(!FREEZE3.proxy.responses.admission_config.required.includes('node_deposit_delay_blocks'))
})

test('errata E-98, E-99 (REVIEW1-node): the delta adds ThorchainAsset.synth and ThorAllow to_self as the release C schema has them; the checker holds both', () => {
  // FU-N11: v2.14 has them (7 on v2.13.1's files: one per ThorchainAsset and ThorAllow definition, execute and the policy answers).
  assert.equal(E98_E99_ADDED, 0)
  assert.deepEqual(FREEZE3.proxy.execute.definitions.ThorchainAsset.properties.synth, { type: 'boolean' })
  assert.ok(!FREEZE3.proxy.execute.definitions.ThorchainAsset.required.includes('synth'))
  assert.deepEqual(FREEZE3.proxy.execute.definitions.ThorAllow.enum, ['deny', 'swap_to_self', 'to_self'])
  const check = freeze3Check()
  const call = (asset: Record<string, unknown>) => ({ account_call: { account: 'thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r', nonce: 1, key: 'full',
    calls: [{ thorchain_deposit: { denom: 'btc/btc', asset, amount: '5', memo: '=:BTC.BTC:bc1qdest' } }], relayer_fee: null, fee_authorization: null, expiry_height: 9,
    signature: Buffer.alloc(7_856).toString('base64') } })
  const base = { chain: 'BTC', symbol: 'BTC', ticker: 'BTC', secured: false }
  assert.deepEqual(check.execute(call({ ...base, synth: true })), [])
  assert.deepEqual(check.execute(call(base)), [])
  assert.equal(check.execute(call({ ...base, synth: 'yes' })).length > 0, true)
})

test('errata E-90: the delta adds admit_own_return as the release C schema has it; the node parses release C\'s example and the checker holds the message to it', () => {
  assert.equal(E90_ADDED, 0, 'FU-N11: v2.14 has it')
  const check = freeze3Check()
  // hops-final vectors/messages/hops-proxy/execute/admit_own_return.json
  const example = { admit_own_return: { attestation: { expiry_height: 1_000_300, leaf_index: 1, node: 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9',
    path: ['4829f0b7b2034d9aef16be2b841dc077fee125463fff770c18d829c5a4df06aa'], root: { registered: { root: '4829f0b7b2034d9aef16be2b841dc077fee125463fff770c18d829c5a4df06aa' } } }, id: 1 } }
  assert.deepEqual(check.execute(example), [])
  assert.equal(parseExecuteMsg(example).variant, 'admit_own_return')
  assert.equal(check.execute({ admit_own_return: { id: 1 } }).length, 1)
  assert.equal(check.execute({ admit_own_return: { ...example.admit_own_return, funds: [] } }).length, 1)
})

test('errata E-86 (REVIEW3-node): the delta adds set_full_key to every PolicyOp as the release C schema has it; the checker holds the re-key to it', () => {
  // FU-N11: v2.14 has it (2 on v2.13.1's files: the execute message's and the policy answers' PolicyOp).
  assert.equal(E86_ADDED, 0)
  const variant = (list: JsonSchema[]) => withoutDescriptions(list.find(entry => entry.properties?.set_full_key))
  assert.deepEqual(variant(FREEZE3.proxy.execute.definitions.PolicyOp.oneOf),
    { type: 'object', required: ['set_full_key'], additionalProperties: false,
      properties: { set_full_key: { type: 'object', required: ['full_vk'], additionalProperties: false, properties: { full_vk: { type: 'string' } } } } })
  // Where release C's tree sits beside this repository, the shape is the one its proxy publishes.
  const releaseC = join(FREEZE3_DIR, '..', '..', '..', 'hops-final', 'crates', 'vault-core', 'tests', 'schemas', 'hops-proxy.json')
  if (existsSync(releaseC)) {
    const freeze = JSON.parse(readFileSync(releaseC, 'utf8'))
    assert.deepEqual(variant(FREEZE3.proxy.execute.definitions.PolicyOp.oneOf), variant(freeze.execute.definitions.PolicyOp.oneOf))
  }
  const check = freeze3Check()
  const update = (op: unknown) => ({ policy_update: { account: 'thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r', nonce: 1, key: 'safe',
    ops: [op], expiry_height: 9, signature: Buffer.alloc(7_856).toString('base64') } })
  const example = update({ set_full_key: { full_vk: 'ab'.repeat(32) } })
  assert.deepEqual(check.execute(example), [])
  assert.equal(parseExecuteMsg(example).variant, 'policy_update')
  assert.equal(check.execute(update({ set_full_key: {} })).length > 0, true)
  assert.equal(check.execute(update({ set_full_key: { full_vk: 'ab'.repeat(32), safe_vk: 'cd'.repeat(32) } })).length > 0, true)
})

test('errata E-79: the copied freeze 3 v2.14.1 carries the four shapes itself, and the checker holds a set_payout and a claim_rewards to them', () => {
  // The delta adds nothing on v2.14.1; a copied file that lost a shape would show here.
  assert.equal(E79_ADDED, 0)
  // Where the bunker sits beside this repository, the shapes are the ones it publishes.
  const published = join(FREEZE3_DIR, '..', '..', '..', 'bunker', 'freeze', 'C-freeze3-schemas', 'hops-proxy', 'hops-proxy.json')
  if (existsSync(published)) {
    const freeze = JSON.parse(readFileSync(published, 'utf8'))
    const variant = (list: JsonSchema[], name: string) => withoutDescriptions(list.find(entry => entry.properties?.[name]))
    for (const name of ['set_payout', 'claim_rewards']) {
      assert.deepEqual(variant(FREEZE3.proxy.execute.definitions.NodeMsg.oneOf, name), variant(freeze.execute.definitions.NodeMsg.oneOf, name), name)
    }
    assert.deepEqual(variant(FREEZE3.proxy.query.oneOf, 'node_payout'), variant(freeze.query.oneOf, 'node_payout'))
    assert.deepEqual(withoutDescriptions(FREEZE3.proxy.responses.node_payout), withoutDescriptions(freeze.responses.node_payout))
  }
  const check = freeze3Check()
  const op = { nonce: 1, expiry_height: 2, signature: 'AAAA' }
  assert.deepEqual(check.execute({ node: { set_payout: { operator: address(1), payout: address(2), op } } }), [])
  assert.equal(check.execute({ node: { set_payout: { operator: address(1), payout: address(2) } } }).length, 1, 'the signature is required')
  assert.equal(check.execute({ node: { set_payout: { operator: address(1), payout: address(2), op, extra: 1 } } }).length, 1)
  for (const body of [{}, { operator: null }, { operator: address(1) }]) assert.deepEqual(check.execute({ node: { claim_rewards: body } }), [], JSON.stringify(body))
  assert.equal(check.execute({ node: { claim_rewards: { to: address(1) } } }).length, 1)
  assert.deepEqual(check.query('proxy', { node_payout: { operator: address(1) } }), [])
  assert.deepEqual(check.answer('proxy', { node_payout: { operator: address(1) } }, null), [])
  assert.deepEqual(check.answer('proxy', { node_payout: { operator: address(1) } }, address(2)), [])
  assert.equal(check.answer('proxy', { node_payout: { operator: address(1) } }, 7).length, 1)
})

test('the freeze 3 checker finds what it must: an unknown field, a missing field, a wrong type, an unknown query, an incomplete answer', () => {
  const check = freeze3Check()
  assert.deepEqual(check.execute({ check_solvency: { denom: 'rune' } }), [])
  assert.equal(check.execute({ check_solvency: { denom: 'rune', extra: 1 } }).length, 1)
  assert.equal(check.execute({ queue_release: { denom: 'rune' } }).length, 1)
  assert.equal(check.execute({ queue_release: { denom: 'rune', limit: '5' } }).length, 1)
  assert.equal(check.query('proxy', { no_such_query: {} }).length, 1)
  assert.deepEqual(check.query('proxy', { depositor_seen: { address: address(1) } }), [], 'in freeze 3 since v1.2 (WP-E request C-1)')
  // FU-N11: none; release C's `queued_denoms` (E-92, open-all N1) is in freeze 3 since v2.14, and the checker holds the probe to it.
  assert.deepEqual([...REQUESTED_QUERIES], [])
  assert.deepEqual(check.query('proxy', { queued_denoms: { start_after: null, limit: 100 } }), [])
  assert.equal(check.query('proxy', { queued_denoms: { start_after: null, limit: 100, extra: 1 } }).length, 1)
  // E-20a: the proxy's messages carry no proof and no hash of one; the verifiers' verify carries the proof and the consumer.
  assert.equal(E20A_REMOVED === 9 || E20A_REMOVED === 0, true, 'the v2.0 files with the E-20a delta, or v2.1 files')
  assert.equal(check.execute({ prove_second: { id: 1, public_inputs: 'AAAA', proof_hash: '00'.repeat(32) } }).length, 1)
  assert.deepEqual(check.execute({ prove_second: { id: 1, public_inputs: 'AAAA' } }), [])
  assert.deepEqual(check.execute({ verify: { vk_id: 257, public_inputs: 'AAAA', proof: 'AAAA', consumer: address(2, 32) } }, 'verifier'), [])
  assert.equal(check.execute({ verify: { vk_id: 257, public_inputs: 'AAAA', proof: 'AAAA', consumer: address(2, 32), extra: 1 } }, 'verifier').length, 1)
  assert.deepEqual(check.execute({ verify: { agg_vk_id: 1, batch_digest: 'ab'.repeat(32), proof: 'AAAA', consumer: address(2, 32) } }, 'agg_verifier'), [])
  assert.deepEqual(check.answer('proxy', { inner_seen: { inner: '00'.repeat(32) } }, { seen: false }), [])
  assert.equal(check.answer('proxy', { exit_lock: { nf: '00'.repeat(32) } }, { height: 5 }).length, 1)
  assert.equal(check.answer('verifier', { verify: { vk_id: 257, public_inputs: '', proof: '' } }, {}).length, 1)
})

test('the chain reader against freeze 3: every query it makes and every answer it reads conform, and its readings are right', async () => {
  const proxy = startMock()
  const operator = address(40)
  const keys = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array(48).fill(7))
  proxy.addNode({ operator, relayers: [address(41)], endpoint: 'https://node.example/private-api', attestVk: keys.publicKey, operatorVk: 'ab'.repeat(48), active: true, standby: false })
  const registeredAt = proxy.height
  const seen = new Set<string>()
  proxy.observeQueries((contract, message) => seen.add(`${contract === proxy.verifier ? 'verifier' : contract === proxy.aggVerifier ? 'agg_verifier' : contract === proxy.timelock ? 'timelock' : 'proxy'}:${Object.keys(message)[0]}`))
  const chain = proxy.chain
  const config = await chain.config()
  assert.deepEqual([config.verifier, config.nForced, config.l1Profile, config.secondVkIds, toHex(config.deploymentId)],
    [proxy.verifier, 40, 1, [258, 516, 770], toHex(proxy.deployment.deploymentId)])
  assert.equal((await chain.mode()).newAccountsPaused, false)
  assert.equal((await chain.mimir()).pauseNewAccounts, false)
  assert.equal((await chain.node(operator))?.endpoint, 'https://node.example/private-api')
  assert.equal((await chain.node(address(41)))?.operator, operator, 'a linked relayer address names its node')
  assert.equal(await chain.node(address(42)), undefined)
  assert.deepEqual((await chain.activeNodes()).map(node => node.operator), [operator])
  assert.equal(toHex((await chain.nodeKeys(operator))!.attestVk), toHex(keys.publicKey))
  // Errata E-79: `op_nonce` starts at the registration's height; no payout until the cold key sets one.
  assert.equal((await chain.nodeKeys(operator))!.opNonce, registeredAt)
  assert.equal(await chain.nodePayout(operator), undefined)
  assert.equal(await chain.account(address(43)), undefined)
  assert.deepEqual(await chain.standingOrders(address(43)), [], 'no order (the return-kit watcher reads an account\'s orders)')
  assert.equal(await chain.innerSeen(new Uint8Array(32)), false)
  assert.equal(await chain.depositorSeen(address(44)), false, 'never deposited (freeze 3 v1.2 depositor_seen)')
  assert.equal(await chain.nullifier(new Uint8Array(32)), undefined)
  assert.equal(await chain.isKnownRoot(proxy.tree.root), true)
  assert.equal(await chain.exitLock(new Uint8Array(32)), undefined)
  assert.equal(await chain.attestRoot(operator, new Uint8Array(32)), undefined)
  assert.equal(await chain.watchThreshold('rune'), 2_000_000_000n)
  assert.equal((await chain.quoteCallFees!(address(43), [{ bank_send: { to_address: address(45), amount: [{ denom: 'rune', amount: '1' }] } }])).protocolFeeBps, 15)
  assert.deepEqual(await chain.denoms(), ['rune'])
  assert.deepEqual(await chain.queue('rune', undefined, 10), [])
  assert.equal(await chain.queueItem(1), undefined)
  assert.deepEqual(await chain.slows(undefined, 10), [])
  assert.deepEqual(await chain.pendingEntries(undefined, 10), [])
  assert.deepEqual(await chain.pendingDeposits(undefined, 10), [])
  assert.equal((await chain.lane('rune')).watch, 2_000_000_000n)
  assert.equal((await chain.admissionConfig())?.max_admissions_per_call, 20)
  assert.equal((await chain.churnStatus())?.due, true)
  // Errata E-75, review proxy-3: what the churn's limit on holds reads: a member's join height, bond and registration, its delegations.
  const [member] = await chain.activeNodes()
  assert.deepEqual([member.activeSince, member.bond, member.registeredHeight], [1, { denom: 'rune', amount: 100n }, registeredAt])
  assert.equal(await chain.delegated(operator, 'rune'), 0n)
  assert.equal(await chain.contractVerify(0x0101, new Uint8Array(4 * 62), new Uint8Array(7)), false)
  // E-27: the set digests come from vk_set {} (the STARK verifier's keys, an aggregation verifier's inner keys), never pinned.
  assert.equal((await chain.vkSet(proxy.verifier)).setDigest, proxy.setDigests.stark)
  assert.deepEqual(await chain.vkSet(proxy.aggVerifier), { setDigest: proxy.setDigests.agg, vkIds: [0x0101, 0x0201, 0x0301] })
  assert.equal(await chain.aggVerify(proxy.aggVerifier, 3, new Uint8Array(32), buildEnvelope(3, new Uint8Array(32))), false)
  // E-67 (freeze 3 v2.8): the exit lock's first height only (no pin in the answer); a later lock (with the rescue pin's hsalt) keeps it.
  proxy.execute(address(46), [{ exit_lock: { nullifiers: ['ab'.repeat(32)], to: 'rescue' } }])
  const lockedAt = proxy.height
  proxy.execute(address(47), [{ exit_lock: { nullifiers: ['ab'.repeat(32)], hsalt: 'cd'.repeat(32) } }])
  assert.deepEqual(await chain.exitLock(Buffer.from('ab'.repeat(32), 'hex')), { lockedAt })
  // E-30: the verifiers refuse unknown fields; the node's queries carry exactly the declared ones (so far nothing failed the
  // schemas), and a message with one more field fails the verifier as it fails the schema.
  assert.deepEqual(proxy.schemaViolations, [])
  await assert.rejects(proxy.query(proxy.verifier, { verify: { vk_id: 0x0101, public_inputs: '', proof: '', consumer: address(2) } }), /unknown field/)
  await assert.rejects(proxy.query(proxy.aggVerifier, { vk_set: { all: true } }), /unknown field/)
  assert.throws(() => proxy.execute(address(46), [toContract(proxy.verifier, { verify: { vk_id: 0x0101, public_inputs: '', proof: '', consumer: proxy.proxy, extra: 1 } })]), /UnknownField/)
  for (const [kind, feed] of Object.entries(FEEDS)) await chain.queryAt(feed.query(undefined, 5, kind === 'queue' ? 'rune' : undefined), proxy.height)
  // Errata E-10, T02: the proxy's admin is the timelock, whose rescue lane registrations the node reads (none, then one).
  const code = await chain.proxyCode!()
  assert.equal(code.admin, proxy.timelock)
  assert.deepEqual(await chain.rescueCodes!(code.admin!), [])
  proxy.registerRescueCode(204, 'AB'.repeat(32))
  assert.deepEqual(await chain.rescueCodes!(code.admin!), [{ codeId: 204, checksum: 'ab'.repeat(32) }])
  assert.deepEqual([...seen].sort(), [
    'agg_verifier:verify', 'agg_verifier:vk_set', 'proxy:account', 'proxy:accounts', 'proxy:active_nodes', 'proxy:admission_config', 'proxy:attest_root', 'proxy:churn_status', 'proxy:config', 'proxy:denoms',
    'proxy:depositor_seen', 'proxy:exit_lock',
    'proxy:headers', 'proxy:inner_seen', 'proxy:is_known_root', 'proxy:lane', 'proxy:mode', 'proxy:node', 'proxy:node_delegation_pool', 'proxy:node_keys', 'proxy:node_mimir', 'proxy:node_payout',
    'proxy:notes', 'proxy:nullifier', 'proxy:nullifiers', 'proxy:pending_deposits', 'proxy:queue', 'proxy:queue_item', 'proxy:quote_call_fees',
    'proxy:roots', 'proxy:slows', 'proxy:standing_orders', 'timelock:rescue_codes', 'verifier:verify', 'verifier:vk_set',
  ])
  // Only the three messages above that carry an unknown field on purpose fail the schemas.
  assert.deepEqual(proxy.schemaViolations, ['query verifier verify: $: matches 0 of oneOf', 'query agg_verifier vk_set: $: matches 0 of oneOf',
    'execute verifier verify: $: matches 0 of oneOf'])
})

test('messages the node builds conform: heartbeat, Alarm and reject votes, challenge, prove_second, attest_root, the cranks, a withdrawal and its submit_batch, register, mimir votes', async () => {
  const proxy = startMock()
  const check = freeze3Check()
  const operator = address(50)
  const keys = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array(48).fill(9))
  const sent: TxMessage[] = []
  const submitter: HopsSubmitter = { address: operator, async submit(messages) { sent.push(...messages); return { txHash: 'AB', height: proxy.height, code: 0 } } }
  const actions = createNodeActions({ signer: createLocalSigner({ keypair: keys, deployment: proxy.deployment, node: operator }), chain: proxy.chain, submitter,
    proxy: proxy.proxy, verifierAt: () => proxy.verifier })
  await actions.heartbeat()
  await actions.alarmVote(true)
  await actions.rejectVote(3, 'flagged source')
  await actions.challenge(7)
  await actions.proveSecond(7, { nullifier: '00'.repeat(32), stmtId: STMT_FAST1, publicInputs: new Uint8Array(4 * 62), proof: buildEnvelope(0x0102, new Uint8Array(32)), piDigest: '00'.repeat(32) })
  await actions.attestRoot({ root: 'cd'.repeat(32), issueHeight: proxy.height, count: 2, signature: toBase64(new Uint8Array(SLH_DSA_SHA2_128S.sigBytes)) })
  await actions.expireChallenge(7)
  await actions.queueRelease('rune', 30)
  await actions.admitDeposits(20)
  await actions.churn()
  // A withdrawal as a relay sends it (E-20: verify, then the action), and a batch of it (the aggregation verifier's verify, then submit_batch).
  const owner = createTestOwner(proxy.deployment, { S: new Uint8Array(32).fill(1), d: new Uint8Array(32).fill(2), home: address(51) })
  const input = owner.deposit(0, 'rune', 5_000n)
  const withdraw = withdrawMessage(owner, proxy, owner.note(input.rho, 'rune', input.amount), { recipient: address(52), amount: 2_000n, relayer: operator, expiry: proxy.height + 100 })
  const proved = withMockProof(withdraw.message, chainContextOf(proxy))
  sent.push(...proved.tx(proxy))
  sent.push(toContract(proxy.aggVerifier, aggVerifyMessage(3, new Uint8Array(32).fill(0xab), buildEnvelope(3, randomBytes(64)), proxy.proxy)))
  sent.push({ submit_batch: { actions: [batchActionOf(parseExecuteMsg(proved.onChain))], expiry_height: proxy.height + 50 } })
  // The operator's offline messages (hops-cli): register, and a vote on every node mimir key.
  const operatorKey = slhKeygenFromSeeds(SLH_DSA_SHA2_192S, new Uint8Array(72).fill(3))
  sent.push(registerMessage(proxy.deployment, operator, keys, operatorKey, 'https://node.example/private-api', [address(53)]))
  for (const key of MIMIR_KEYS) sent.push(mimirVoteMessage(proxy.deployment, operator, operatorKey, key, key === 'deposit_cap' ? 500 : 1, 1, proxy.height + 600))
  sent.push(mimirVoteMessage(proxy.deployment, operator, operatorKey, 'pause_registrations', null, 2, proxy.height + 600))
  // Errata E-89: the entry waits at 12 h, at once and back to the DAO's window.
  for (const value of [7_200, 0, MIMIR_DELAY_FOLLOW_DAO]) sent.push(mimirVoteMessage(proxy.deployment, operator, operatorKey, 'deposit_delay', value, 3, proxy.height + 600))
  // Errata E-79: the cold key's payout, and a reward claim in both forms.
  sent.push(setPayoutMessage(proxy.deployment, operator, address(54), operatorKey, 3, proxy.height + 600), claimRewardsMessage(), claimRewardsMessage(operator))
  assert.equal(sent.length, 11 + 4 + 1 + MIMIR_KEYS.length + 1 + 3 + 3)
  for (const message of sent) {
    if (isContractMessage(message)) {
      const target = message.contract === proxy.aggVerifier ? 'agg_verifier' : 'verifier'
      assert.deepEqual(check.execute(message.msg, target), [], JSON.stringify(message).slice(0, 200))
      assert.doesNotThrow(() => tagged(target === 'verifier' ? VERIFIER_SCHEMAS : AGG_VERIFIER_SCHEMAS)(message.msg, 'verifier'))
      continue
    }
    assert.deepEqual(check.execute(message), [], JSON.stringify(message).slice(0, 200))
    assert.doesNotThrow(() => parseExecuteMsg(message))
  }
  // prove_second went as two messages: the current verifier's verify under the second key, then prove_second without the proof.
  const second = sent.findIndex(message => !isContractMessage(message) && 'prove_second' in message)
  assert.deepEqual([(sent[second - 1] as ContractMessage).contract, ((sent[second - 1] as ContractMessage).msg.verify as any).vk_id], [proxy.verifier, 0x0102])
})

test('freeze 3 v2.5 examples: every example of a message the node parses is one the node parses (placeholder bytes sized to fit), canonically the same', () => {
  const dir = join(FREEZE3_DIR, 'examples', 'hops-proxy', 'execute')
  const placeholder = 'ZXhhbXBsZSBieXRlcw=='
  // Lengths a binary field of the proxy takes (SLH-DSA-SHA2-128s and 192s signatures, the public inputs of FAST1, FAST2, SLOW1).
  const sizes = [SLH_DSA_SHA2_128S.sigBytes, SLH_DSA_SHA2_192S.sigBytes, 4 * 62, 4 * 71, 4 * 61, 32]
  const at = (value: any, path: string[]): any => path.reduce((node, key) => node?.[key.replace(/\[(\d+)\]$/, '')]?.[/\[(\d+)\]$/.exec(key)?.[1] ?? ''] ?? node?.[key], value)
  const set = (value: any, path: string[], next: unknown) => {
    const keys = path.flatMap(key => { const match = /^(.*)\[(\d+)\]$/.exec(key); return match ? [match[1], match[2]] : [key] })
    keys.slice(0, -1).reduce((node, key) => node[key], value)[keys[keys.length - 1]] = next
  }
  let parsed = 0
  const problems: string[] = []
  const examples = readdirSync(dir).filter(name => name.endsWith('.json'))
  assert.ok(examples.length >= 130, 'the v2.5 examples are copied')
  for (const name of examples) {
    const example = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    const [variant] = Object.keys(example)
    if (!(variant in EXECUTE_SCHEMAS) || (variant === 'node' && NODE_NOT_PARSED.includes(Object.keys(example.node)[0]))) continue
    const message = JSON.parse(JSON.stringify(example))
    const tries = new Map<string, number>()
    for (let round = 0; ; round++) {
      assert.ok(round < 64, `${name}: too many placeholders`)
      try {
        const { canonical } = parseExecuteMsg(message)
        // Canonically the same JSON, apart from the absent options the node writes as null.
        const strip = (value: any): any => Array.isArray(value) ? value.map(strip) : value && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, strip(item)])) : value
        assert.deepEqual(strip(canonical), strip(message), name)
        parsed++
        break
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error
        const path = error.path.split('.').slice(1)
        const value = at(message, path)
        const tried = tries.get(error.path) ?? 0
        tries.set(error.path, tried + 1)
        if (value === 'example') set(message, path, address(9))
        else if (value === placeholder || (typeof value === 'string' && tried > 0 && tried <= sizes.length)) set(message, path, toBase64(new Uint8Array(sizes[tried] ?? 32)))
        else { problems.push(`${name}: ${error.message}`); break }
      }
    }
  }
  // The examples are shapes, not protocol-valid messages: these two carry fewer items than the spec's exact counts (a merge
  // spends two notes, a slot path has the slot tree's ten siblings), which the node's schemas enforce as the proxy does.
  assert.deepEqual(problems, ['merge.json: msg.merge.nullifiers: expected 2 to 2 items', 'return.json: msg.return.slots[0].path: expected 10 to 10 items'])
  assert.ok(parsed >= 45, `parsed ${parsed}`)
})

test('the freeze 3 comment names the schemas it reads (review node-12, FU-N11): v2.14.1 from source c9842fb', () => {
  const header = readFileSync(join(__dirname, '..', 'testing', 'freeze3.ts'), 'utf8').split('export const FREEZE3_DIR')[0]
  const source = readFileSync(join(__dirname, '..', '..', '..', 'test-vectors', 'hops-schemas', 'SOURCE.txt'), 'utf8')
  assert.match(source, /c9842fb/)
  assert.match(header, /v2\.14\.1 from source c9842fb/)
})

test('errata E-89 on v2.14: node_mimir answers max_delay_blocks and follow_dao as release C has them; the checker reads both as optional for release B\'s answer, nothing else', () => {
  assert.equal(E89_RELEASE_B_RELAXED, 2)
  const answer = FREEZE3.proxy.responses.node_mimir as JsonSchema
  assert.deepEqual([...(answer.required as string[])].sort(), ['deposit_window_blocks', 'max_deposit_cap', 'min_nodes', 'values'])
  assert.ok(answer.properties.max_delay_blocks && answer.properties.follow_dao)
  const check = freeze3Check()
  const base = { deposit_window_blocks: 1_200, max_deposit_cap: 0, min_nodes: 3, values: [] }
  const message = { node_mimir: {} }
  assert.deepEqual(check.answer('proxy', message, base), [], 'release B')
  assert.deepEqual(check.answer('proxy', message, { ...base, max_delay_blocks: 14_400, follow_dao: MIMIR_DELAY_FOLLOW_DAO }), [], 'release C')
  assert.equal(check.answer('proxy', message, { ...base, follow_dao: 'x' }).length > 0, true, 'a wrong type is still refused')
  const { min_nodes: _minNodes, ...withoutMin } = base
  assert.equal(check.answer('proxy', message, withoutMin).length > 0, true, 'the other fields stay required')
})

test('errata E-108 (FU-N1): own_funds_leaf_digest takes slots_used as release C has it; the checker reads it as optional for release B\'s form, nothing else', () => {
  assert.equal(E108_RELEASE_B_RELAXED, 1)
  const variant = (FREEZE3.proxy.query.oneOf as JsonSchema[]).find(entry => entry.properties?.own_funds_leaf_digest)!.properties!.own_funds_leaf_digest as JsonSchema
  assert.deepEqual(variant.properties!.slots_used, { type: 'integer', format: 'uint32', minimum: 0 })
  assert.deepEqual([...(variant.required as string[])].sort(), ['account', 'account_nonce', 'expiry_height', 'node', 'slots'])
  // Where the bunker sits beside this repository, the field is the one it publishes, and required there.
  const published = join(FREEZE3_DIR, '..', '..', '..', 'bunker', 'freeze', 'C-freeze3-schemas', 'hops-proxy', 'hops-proxy.json')
  if (existsSync(published)) {
    const freeze = JSON.parse(readFileSync(published, 'utf8'))
    const theirs = (freeze.query.oneOf as JsonSchema[]).find(entry => entry.properties?.own_funds_leaf_digest)!.properties!.own_funds_leaf_digest as JsonSchema
    assert.deepEqual(withoutDescriptions(theirs.properties!.slots_used), variant.properties!.slots_used)
    assert.ok((theirs.required as string[]).includes('slots_used'))
  }
  const check = freeze3Check()
  const slots = [{ k: 0, inner: '5a'.repeat(32), denom: 'rune', amount: '1' }]
  const body = { node: address(1), account: address(2), account_nonce: 7, slots, expiry_height: 9 }
  assert.deepEqual(check.query('proxy', { own_funds_leaf_digest: { ...body, slots_used: 3 } }), [])
  assert.deepEqual(check.query('proxy', { own_funds_leaf_digest: body }), [])
  assert.equal(check.query('proxy', { own_funds_leaf_digest: { ...body, slots_used: -1 } }).length > 0, true)
  assert.equal(check.query('proxy', { own_funds_leaf_digest: { ...body, slots_used: 3, extra: 1 } }).length, 1)
  const { slots: _slots, ...withoutSlots } = body
  assert.equal(check.query('proxy', { own_funds_leaf_digest: { ...withoutSlots, slots_used: 3 } }).length, 1)
})

test('errata E-132 (6), (7) on v2.14.1: mode and deposit_status answer solvency_alarms and solvency_alarms_truncated as release C has them; the checker reads both as optional for release B\'s answers, nothing else', () => {
  assert.equal(E132_RELEASE_B_RELAXED, 6)
  const deposit = FREEZE3.proxy.responses.deposit_status as JsonSchema
  const mode = FREEZE3.proxy.responses.mode as JsonSchema
  for (const answer of [deposit, mode]) {
    assert.ok(answer.properties.solvency_alarms && answer.properties.solvency_alarms_truncated)
    assert.ok(!(answer.required as string[]).includes('solvency_alarms') && !(answer.required as string[]).includes('solvency_alarms_truncated'))
  }
  // The copied file itself requires both (only the checker's reading is relaxed).
  const published = JSON.parse(readFileSync(join(FREEZE3_DIR, 'hops-proxy.json'), 'utf8'))
  assert.ok((published.responses.deposit_status.required as string[]).includes('solvency_alarms'))
  assert.ok((published.responses.mode.required as string[]).includes('solvency_alarms_truncated'))
  const check = freeze3Check()
  const status = { deposit_cap: 0, deposits_in_window: 0, emergency_exit_open: false, guardian_paused_until: null, mimir_paused: false, open: true, strict_screening: false, window_blocks: 600 }
  const alarms = { solvency_alarms: [{ activations: 1, denom: 'rune', until: 15_400 }], solvency_alarms_truncated: false }
  assert.deepEqual(check.answer('proxy', { deposit_status: {} }, status), [], 'release B')
  assert.deepEqual(check.answer('proxy', { deposit_status: {} }, { ...status, ...alarms }), [], 'release C')
  assert.equal(check.answer('proxy', { deposit_status: {} }, { ...status, ...alarms, solvency_alarms: [{ denom: 'rune', until: 1 }] }).length > 0, true, 'an alarm without its activations is refused')
  assert.equal(check.answer('proxy', { deposit_status: {} }, { ...status, solvency_alarms_truncated: 'no' }).length > 0, true, 'a wrong type is still refused')
  const { open: _open, ...withoutOpen } = status
  assert.equal(check.answer('proxy', { deposit_status: {} }, { ...withoutOpen, ...alarms }).length > 0, true, 'the other fields stay required')
})
