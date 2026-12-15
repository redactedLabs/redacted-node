import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { contractSchemaErrors } from '../../v2/testing/jsonSchema'

/**
 * WP-C's freeze 3 schemas (hops reports/final-audit-2026-11-18/freeze3-v2.14.1, v2.14.1 from source c9842fb, release C's cut of cb8f5e1 with errata
 * E-128 to E-140; bunker/freeze/C-freeze3-schemas takes it next; copied by scripts/sync-hops-schemas.sh
 * into test-vectors/hops-schemas): the proxy's whole API with its message examples, the stark and aggregation verifiers'
 * interfaces (unchanged since v2.1; the verifiers refuse unknown fields since the E-30 verifier bundle) and the upgrade timelock's API
 * with its query examples (errata E-10: the node asks it `rescue_codes {}`; byte for byte v2.13.1's, release B's timelock code 201 is
 * release C's). Test only: the
 * mock proxy checks every message the node sends and every query it makes against them (`freeze3Check`), and
 * protocol/freeze3.test.ts compares the node's own message schemas with them field by field.
 *
 * Errata E-20a (freeze 3 v2.1): the proxy's messages carry neither a proof nor a hash of one. Until the v2.1 schema files
 * are published, the v2.0 files are read with exactly that change applied (`E20A_FIELDS` removed); once a copied schema has
 * none of them, nothing is changed.
 */
export const FREEZE3_DIR = join(__dirname, '..', '..', '..', 'test-vectors', 'hops-schemas')

type Schema = Record<string, any>
const load = (file: string): Schema => JSON.parse(readFileSync(join(FREEZE3_DIR, file), 'utf8')) as Schema

/** The v2.0 fields E-20a removes: `<message or definition variant>.<field>`. */
export const E20A_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['withdraw', 'proof_hash'], ['fund', 'proof_hash'], ['merge', 'proof_hash'], ['slow_request', 'proof_hash'], ['prove_second', 'proof_hash'],
  ['submit_batch', 'outer_proof_hash'], ['CanaryClaimMsg.soundness', 'proof_hash'], ['CanaryClaimMsg.note', 'proof_hash'], ['CanaryClaimMsg.batch', 'outer_proof_hash'],
]

/** Removes the E-20a fields from the proxy's execute schema; answers how many it removed (0 on a v2.1 file). */
const applyE20a = (proxy: Schema): number => {
  let removed = 0
  const strip = (variants: Schema[] | undefined, name: string, field: string) => {
    for (const variant of variants ?? []) {
      const body = variant.properties?.[name]
      if (!body?.properties?.[field]) continue
      delete body.properties[field]
      body.required = (body.required ?? []).filter((key: string) => key !== field)
      removed++
    }
  }
  for (const [where, field] of E20A_FIELDS) {
    if (where.startsWith('CanaryClaimMsg.')) strip(proxy.execute.definitions?.CanaryClaimMsg?.oneOf, where.slice('CanaryClaimMsg.'.length), field)
    else strip(proxy.execute.oneOf, where, field)
  }
  return removed
}

/**
 * Errata E-79 (freeze 3 v2.13.1, D-19): every copied version since carries the four shapes, so this adds nothing and answers 0. It stays so that a copied file that lost one of the four shapes
 * (`node.set_payout`, `node.claim_rewards.operator`, the `node_payout` query and its answer) is noticed: freeze3.test.ts holds the answer at 0.
 */
const applyE79 = (proxy: Schema): number => {
  let added = 0
  const nodeVariants = proxy.execute.definitions.NodeMsg.oneOf as Schema[]
  const claim = nodeVariants.find(variant => variant.properties?.claim_rewards)?.properties.claim_rewards
  if (claim && !claim.properties?.operator) {
    claim.properties = { operator: { type: ['string', 'null'] } }
    added++
  }
  if (!nodeVariants.some(variant => variant.properties?.set_payout)) {
    nodeVariants.push({ type: 'object', required: ['set_payout'], additionalProperties: false, properties: { set_payout: {
      type: 'object', required: ['op', 'operator', 'payout'], additionalProperties: false,
      properties: { op: { $ref: '#/definitions/OperatorAuth' }, operator: { type: 'string' }, payout: { type: 'string' } },
    } } })
    added++
  }
  const queries = proxy.query.oneOf as Schema[]
  if (!queries.some(variant => variant.properties?.node_payout)) {
    queries.push({ type: 'object', required: ['node_payout'], additionalProperties: false, properties: { node_payout: {
      type: 'object', required: ['operator'], additionalProperties: false, properties: { operator: { type: 'string' } },
    } } })
    added++
  }
  if (!proxy.responses.node_payout) {
    proxy.responses.node_payout = { $schema: 'http://json-schema.org/draft-07/schema#', title: 'Nullable_String', type: ['string', 'null'] }
    added++
  }
  return added
}

/**
 * Errata E-89 (release C): the nodes' entry waits. Node mimir gets two keys, `deposit_delay` and `return_delay` (0 to 14,400 blocks, or the
 * reserved `follow_dao`), in every `MimirKey` of the API (the vote, the tally, `node_mimir_votes` and the `node_mimir` answer); `node_mimir`
 * answers the bound and the reserved value (`max_delay_blocks`, `follow_dao`), and `admission_config` the values in force as
 * `node_deposit_delay_blocks` and `node_return_delay_blocks` (null: the nodes follow the DAO's window). Freeze 3 v2.14 (release C) has them:
 * the delta adds nothing on it and stays as a guard (freeze3.test.ts holds the count at 0). It read the v2.13.1 files with exactly that
 * change. v2.14's `node_mimir` answer requires `max_delay_blocks` and `follow_dao`, which release B's lacks: `applyE89ReleaseB`.
 */
const E89_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['deposit_delay', 'Errata E-89: 0 to 14,400 blocks, or `FOLLOW_DAO`: the wait of a deposit in place of `admission_delay_blocks`, shorter or longer; incident mode stays on top.'],
  ['return_delay', 'Errata E-89: 0 to 14,400 blocks, or `FOLLOW_DAO`: the wait of a screened third-party return in place of `return_delay_blocks`, shorter or longer; incident mode stays on top. Own-money returns never wait.'],
]
const E89_ADMISSION_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['node_deposit_delay_blocks', 'Errata E-89: node mimir `deposit_delay` in force, which replaces `admission_delay_blocks` (`null`: the nodes follow the DAO\'s window).'],
  ['node_return_delay_blocks', 'Errata E-89: node mimir `return_delay` in force, which replaces `return_delay_blocks` (`null`: the nodes follow the DAO\'s window).'],
]
const E89_MIMIR_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['max_delay_blocks', 'Errata E-89: the bound of `deposit_delay` and `return_delay` (blocks).'],
  ['follow_dao', 'Errata E-89: the reserved value of `deposit_delay` and `return_delay` that follows the DAO\'s window (`FOLLOW_DAO`).'],
]
const applyE89 = (proxy: Schema): number => {
  let added = 0
  const keyDefinitions = [proxy.execute?.definitions?.MimirKey, proxy.query?.definitions?.MimirKey,
    ...Object.values(proxy.responses ?? {}).map(answer => (answer as Schema)?.definitions?.MimirKey)].filter((item): item is Schema => !!item && Array.isArray(item.oneOf))
  for (const definition of keyDefinitions) {
    for (const [key, description] of E89_KEYS) {
      if (definition.oneOf.some((variant: Schema) => Array.isArray(variant.enum) && variant.enum.includes(key))) continue
      definition.oneOf.push({ description, type: 'string', enum: [key] })
      added++
    }
  }
  const fields = (answer: Schema | undefined, list: ReadonlyArray<readonly [string, string]>, type: string | string[]) => {
    if (!answer?.properties) return
    for (const [field, description] of list) {
      if (answer.properties[field]) continue
      answer.properties[field] = { description, type, format: 'uint64', minimum: 0 }
      added++
    }
  }
  fields(proxy.responses?.admission_config, E89_ADMISSION_FIELDS, ['integer', 'null'])
  fields(proxy.responses?.node_mimir, E89_MIMIR_FIELDS, 'integer')
  return added
}

/**
 * Errata E-90 (release C, owner decision X1): `admit_own_return { id, attestation }`, the execute variant exactly as the release C schema
 * has it (hops-final `crates/vault-core/tests/schemas/hops-proxy.json`). Freeze 3 v2.14 has it: the delta adds nothing and stays as a guard
 * (freeze3.test.ts holds the count at 0).
 */
const applyE90 = (proxy: Schema): number => {
  const variants = proxy.execute?.oneOf as Schema[] | undefined
  if (!variants || variants.some(variant => variant.properties?.admit_own_return)) return 0
  variants.push({ type: 'object', required: ['admit_own_return'], additionalProperties: false, properties: { admit_own_return: {
    type: 'object', required: ['attestation', 'id'], additionalProperties: false,
    properties: { attestation: { $ref: '#/definitions/NodeAttestation' }, id: { type: 'integer', format: 'uint64', minimum: 0 } },
  } } })
  return 1
}

/** Every definition named `name` in the proxy's schema files (execute, query and each answer carry their own `definitions`). */
const definitionsNamed = (proxy: Schema, name: string): Schema[] => {
  const found: Schema[] = []
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) { value.forEach(visit); return }
    const record = value as Schema
    if (record.definitions && typeof record.definitions === 'object' && record.definitions[name]) found.push(record.definitions[name])
    for (const item of Object.values(record)) visit(item)
  }
  visit(proxy)
  return found
}

/**
 * Errata E-98 (release C): a THORChain asset may be a synth, `ThorchainAsset.synth`, an optional bool (absent false), and errata E-99:
 * `ThorAllow` gains `to_self`, exactly as the release C schema has them (hops-final `crates/vault-core/tests/schemas/hops-proxy.json`).
 * Freeze 3 v2.14 has them: the delta adds nothing and stays as a guard (freeze3.test.ts holds the count at 0).
 */
const applyE98E99 = (proxy: Schema): number => {
  let added = 0
  for (const asset of definitionsNamed(proxy, 'ThorchainAsset')) {
    if (!asset.properties || asset.properties.synth) continue
    asset.properties.synth = { type: 'boolean' }
    added++
  }
  for (const allow of definitionsNamed(proxy, 'ThorAllow')) {
    if (!Array.isArray(allow.enum) || allow.enum.includes('to_self')) continue
    allow.enum.push('to_self')
    added++
  }
  return added
}

/**
 * Errata E-86 (release C, D-18): `PolicyOp::SetFullKey { full_vk }`, the re-key, exactly as the release C schema has it (hops-final
 * `crates/vault-core/tests/schemas/hops-proxy.json`: the variant in the execute schema's and the `pending_changes` answer's `PolicyOp`). Freeze 3
 * v2.14 has it: the delta adds nothing and stays as a guard (freeze3.test.ts holds the count at 0).
 */
const applyE86 = (proxy: Schema): number => {
  let added = 0
  for (const op of definitionsNamed(proxy, 'PolicyOp')) {
    if (!Array.isArray(op.oneOf) || op.oneOf.some((variant: Schema) => variant.properties?.set_full_key)) continue
    op.oneOf.push({
      description: '[15] Errata E-86 (D-18): record a new full key, so a lost device key never strands a position.',
      type: 'object', required: ['set_full_key'], additionalProperties: false,
      properties: { set_full_key: { type: 'object', required: ['full_vk'], additionalProperties: false, properties: { full_vk: { type: 'string' } } } },
    })
    added++
  }
  return added
}

/**
 * Errata E-89, release B's answer: the node reads both proxies (a release B proxy answers `node_mimir` without `max_delay_blocks` and
 * `follow_dao`, parseNodeMimir takes that as no node windows), so the checker reads those two answer fields as optional (the mock's release B
 * shape, `e89: false`). Their shapes stay as v2.14 has them, and every other field stays required. Answers 2 on the copied v2.14.1 files.
 */
const applyE89ReleaseB = (proxy: Schema): number => {
  const answer = proxy.responses?.node_mimir as Schema | undefined
  if (!answer || !Array.isArray(answer.required)) return 0
  const relaxed = ['max_delay_blocks', 'follow_dao'].filter(field => answer.properties?.[field] && answer.required.includes(field))
  answer.required = answer.required.filter((field: string) => !relaxed.includes(field))
  return relaxed.length
}

/**
 * Errata E-108: release C's `own_funds_leaf_digest` takes `slots_used` and needs it; release B's refuses it as an unknown field. The node asks
 * release C's form first and release B's only after the proxy refused that form's fields (chain.ts `ownLeafProbe`, selfCheck.ts), so both forms
 * are the node's: the checker reads the field as optional (the mock's release B shape, `e108: false`, answers the second form). Every other
 * field stays required, and an unknown one is still refused. Answers 1 on the copied v2.14.1 files.
 */
const applyE108ReleaseB = (proxy: Schema): number => {
  const query = (proxy.query?.oneOf as Schema[] | undefined)?.find(variant => variant.properties?.own_funds_leaf_digest)?.properties.own_funds_leaf_digest
  if (!query?.properties?.slots_used || !Array.isArray(query.required) || !query.required.includes('slots_used')) return 0
  query.required = query.required.filter((field: string) => field !== 'slots_used')
  return 1
}

/**
 * Errata E-132 (6), (7) (freeze 3 v2.14.1): `mode {}` and `deposit_status {}` answer `solvency_alarms` (the coins whose own solvency Alarm runs,
 * among at most 64 coin records read) and `solvency_alarms_truncated`, required in both answers and in the mode answer's `deposit_status`.
 * Release B answers neither (parseMode takes that as no coin's Alarm), so the checker reads both as optional (the mock's release B shape,
 * `e132: false`). Their shapes stay as v2.14.1 has them, and every other field stays required. Answers 6 on the copied v2.14.1 files.
 */
const E132_ANSWER_FIELDS = ['solvency_alarms', 'solvency_alarms_truncated']
const applyE132ReleaseB = (proxy: Schema): number => {
  let relaxed = 0
  for (const answer of [proxy.responses?.mode, proxy.responses?.mode?.definitions?.DepositStatusResponse, proxy.responses?.deposit_status] as Array<Schema | undefined>) {
    if (!answer || !Array.isArray(answer.required)) continue
    const fields = E132_ANSWER_FIELDS.filter(field => answer.properties?.[field] && answer.required.includes(field))
    answer.required = answer.required.filter((field: string) => !fields.includes(field))
    relaxed += fields.length
  }
  return relaxed
}

const proxySchema = load('hops-proxy.json')
/** How many v2.0 fields the E-20a delta removed (9 on v2.0's files, 0 once v2.1 is copied). */
export const E20A_REMOVED = applyE20a(proxySchema)
/** What the E-79 delta added: 0 on the copied v2.14.1 files. */
export const E79_ADDED = applyE79(proxySchema)
/** What the E-89 delta added: 0 on the copied v2.14.1 files (12 on v2.13.1's: 2 keys in each of the 4 `MimirKey`s, 2 fields of `admission_config`, 2 of `node_mimir`). */
export const E89_ADDED = applyE89(proxySchema)
/** What the E-90 delta added: 0 on the copied v2.14.1 files (1 on v2.13.1's: the `admit_own_return` variant). */
export const E90_ADDED = applyE90(proxySchema)
/** What the E-98 and E-99 delta added: 0 on the copied v2.14.1 files (one per `ThorchainAsset` and `ThorAllow` definition on v2.13.1's). */
export const E98_E99_ADDED = applyE98E99(proxySchema)
/** What the E-86 delta added: 0 on the copied v2.14.1 files (2 on v2.13.1's: `set_full_key` in the execute schema's and the `pending_changes` answer's `PolicyOp`). */
export const E86_ADDED = applyE86(proxySchema)
/** What the E-89 release B delta relaxed: 2 on the copied v2.14.1 files (`node_mimir`'s `max_delay_blocks` and `follow_dao` read as optional). */
export const E89_RELEASE_B_RELAXED = applyE89ReleaseB(proxySchema)
/** What the E-108 release B delta relaxed: 1 on the copied v2.14.1 files (`own_funds_leaf_digest.slots_used` read as optional). */
export const E108_RELEASE_B_RELAXED = applyE108ReleaseB(proxySchema)
/** What the E-132 release B delta relaxed: 6 on the copied v2.14.1 files (both fields in `mode`, its `deposit_status` and `deposit_status`, read as optional). */
export const E132_RELEASE_B_RELAXED = applyE132ReleaseB(proxySchema)

export const FREEZE3 = {
  proxy: proxySchema,
  stark: load('hops-stark-verifier-interface.json'),
  agg: load('hops-agg-verifier-interface.json'),
  timelock: load('hops-timelock.json'),
}

/** The copied files against the SHA-256 sums published with them (a new freeze version is noticed). */
export const freeze3SumErrors = (): string[] => readFileSync(join(FREEZE3_DIR, 'SHA256SUMS'), 'utf8').trim().split('\n').flatMap(line => {
  const [sum, file] = line.split(/\s+/)
  const actual = createHash('sha256').update(readFileSync(join(FREEZE3_DIR, file))).digest('hex')
  return actual === sum ? [] : [`${file}: ${actual} is not the published ${sum}`]
})

/**
 * Queries the node may make that freeze 3 does not have: none. (`depositor_seen`, requested as C-1, is in freeze 3 since v1.2; `queued_denoms`,
 * release C's errata E-92, which release B answers as an unknown query, since v2.14.)
 */
export const REQUESTED_QUERIES = new Set<string>([])

export type SchemaTarget = 'proxy' | 'verifier' | 'agg_verifier' | 'timelock'

/** Every problem of one execute message, query or answer against freeze 3 (empty when it conforms). */
export type SchemaCheck = {
  execute(message: Record<string, unknown>, target?: SchemaTarget): string[]
  query(target: SchemaTarget, message: Record<string, unknown>): string[]
  answer(target: SchemaTarget, message: Record<string, unknown>, answer: unknown): string[]
}

const variantOf = (message: Record<string, unknown>): string => Object.keys(message)[0] ?? ''
const schemaOf = (target: SchemaTarget): Schema =>
  (target === 'proxy' ? FREEZE3.proxy : target === 'verifier' ? FREEZE3.stark : target === 'timelock' ? FREEZE3.timelock : FREEZE3.agg)

export const freeze3Check = (): SchemaCheck => ({
  execute: (message, target = 'proxy') => contractSchemaErrors(schemaOf(target), 'execute', message).map(error => `execute ${target} ${variantOf(message)}: ${error}`),
  query(target, message) {
    if (target === 'proxy' && REQUESTED_QUERIES.has(variantOf(message))) return []
    return contractSchemaErrors(schemaOf(target), 'query', message).map(error => `query ${target} ${variantOf(message)}: ${error}`)
  },
  answer(target, message, answer) {
    const name = variantOf(message)
    if (target === 'proxy' && REQUESTED_QUERIES.has(name)) return []
    return contractSchemaErrors(schemaOf(target), `responses.${name}`, answer).map(error => `answer ${target} ${name}: ${error}`)
  },
})
