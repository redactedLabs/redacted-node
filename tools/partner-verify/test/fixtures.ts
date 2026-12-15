/**
 * A small deterministic world for the tests: a deployment, four operators (attest keys, relayers, receipt keys, certificates), partners
 * with statement keys, two verifiers, a ledger built from actions, receipts, rows, statements, pins and samples.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  bech32Encode, buildRow, Coin, ed25519PublicKey, fromHex32, jcs, PartnerReceipt, partnerIdOf, partnerTag, ReceiptFields, ReceiptKeyCertificate,
  receiptKeyDigest, signReceipt, toBase64, toHex, x25519PublicKey, actionRef, PartnerRow, ReceiptKind, Disposition,
} from '../src/format'
import { CallRecord, HeadRecord, LedgerRecord, PriceRecord, recordLine, SnapshotRecord } from '../src/ledger'
import { Deployment, deploymentId, sha256, slhKeygenFromSeeds, slhSignDeterministic, SLH_DSA_SHA2_128S, utf8 } from '../src/nodePrimitives'
import { makeEntry, PartnerEntry, Registry } from '../src/registry'
import { buildSample, SamplePackage } from '../src/sample'
import { buildStatements, pinStatement } from '../src/statement'
import type { Submission } from '../src/verify'

export const h = (label: string): Uint8Array => sha256(utf8(label))
export const addr = (label: string, bytes = 20): string => bech32Encode('thor', h(label).slice(0, bytes))

export const CHAIN_ID = 'thorchain-1'
export const PROXY = addr('proxy', 32)
export const DEPLOYMENT: Deployment = { deploymentId: deploymentId(CHAIN_ID, PROXY), chainId: CHAIN_ID, proxy: PROXY }
export const PERIODS = { genesis_height: 0, blocks: 1_000 }

export type Operator = { name: string; operator: string; relayer: string; attestVk: Uint8Array; attestSk: Uint8Array; receiptSeed: Uint8Array; receiptKey: string }

const operatorCache = new Map<string, Operator>()
export const operator = (index: number): Operator => {
  const name = `op${index}`
  const cached = operatorCache.get(name)
  if (cached) return cached
  const keys = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array([...h(`${name}-attest-a`), ...h(`${name}-attest-b`).slice(0, 16)]))
  const receiptSeed = h(`${name}-receipt`)
  const value = {
    name, operator: addr(`${name}-operator`), relayer: addr(`${name}-relayer`), attestVk: keys.publicKey, attestSk: keys.secretKey, receiptSeed,
    receiptKey: toHex(ed25519PublicKey(receiptSeed)),
  }
  operatorCache.set(name, value)
  return value
}

const CERT_CACHE = join(__dirname, 'fixtures', 'certs.json')
let certCache: Record<string, string> | undefined
const certSignature = (op: Operator, receiptKey: string, signedHeight: number, signer: Uint8Array): string => {
  certCache ??= existsSync(CERT_CACHE) ? (JSON.parse(readFileSync(CERT_CACHE, 'utf8')) as Record<string, string>) : {}
  const key = `${op.operator}:${receiptKey}:${signedHeight}:${toHex(sha256(signer)).slice(0, 16)}`
  if (!certCache[key]) {
    certCache[key] = toBase64(slhSignDeterministic(SLH_DSA_SHA2_128S, receiptKeyDigest(DEPLOYMENT, op.operator, fromHex32(receiptKey), signedHeight), signer))
    writeFileSync(CERT_CACHE, `${jcs(certCache)}\n`)
  }
  return certCache[key]
}

/** A certificate of `op`'s receipt key at `signedHeight`, signed by its own attest key (or by `signer` for a forged one). */
export const certificate = (op: Operator, signedHeight = 500, signer = op.attestSk, receiptKey = op.receiptKey): ReceiptKeyCertificate => ({
  v: 1, operator: op.operator, receipt_key: receiptKey, signed_height: signedHeight, signature: certSignature(op, receiptKey, signedHeight, signer),
})

export type Partner = { slug: string; seed: Uint8Array; id: string; payout: string }
export const partner = (slug: string): Partner => {
  const seed = h(`${slug}-statement`)
  return { slug, seed, id: toHex(partnerIdOf(ed25519PublicKey(seed))), payout: addr(`${slug}-payout`) }
}

export const VERIFIER_A = h('verifier-a')
export const VERIFIER_B = h('verifier-b')
export const VERIFIER_KEYS = [x25519PublicKey(VERIFIER_A), x25519PublicKey(VERIFIER_B)]

export const registryFor = (partners: readonly Partner[], overrides: Partial<Registry> = {}): Registry => {
  const entries: PartnerEntry[] = partners.map(p => makeEntry({ statementSeed: p.seed, slug: p.slug, fromPeriod: 0, payoutAddress: p.payout }))
    .sort((a, b) => (a.partner_id < b.partner_id ? -1 : 1))
  return {
    v: 1, deployment: { chain_id: CHAIN_ID, proxy: PROXY, deployment_id: toHex(DEPLOYMENT.deploymentId) }, periods: PERIODS,
    listed_coins: [{ denom: 'rune' }], bucket_grid: [100, 125, 160, 200, 250, 315, 400, 500, 630, 800],
    share_schedule: [{ from_rune: '0', share_bps: 1_000 }, { from_rune: '100000000000', share_bps: 2_000 }],
    share_cap_bps: 2_000, min_payout_rune: '2500000000', carry_periods: 12,
    node_cap: { factor_bps: 20_000, floor_rune: '1000000000', floor_budget_rune: '3000000000', median_min_operators: 3, floor_min_operators: 2 },
    sample: { min: 20, rate_bps: 200, max: 400 }, dispute_periods: 2,
    verifiers: [{ name: 'verifier-a', seal_key: toHex(VERIFIER_KEYS[0]) }, { name: 'verifier-b', seal_key: toHex(VERIFIER_KEYS[1]) }]
      .sort((a, b) => (a.seal_key < b.seal_key ? -1 : 1)),
    partners: entries, pins: [], ...overrides,
  }
}

/** One action as the chain sees it (a proxy call) and as the node took it. */
export type Action = {
  label: string
  op: Operator
  /** The tx signer (default: the operator's relayer). */
  signer?: string
  /** Landing height; null: never landed. */
  height: number | null
  code?: number
  kind?: ReceiptKind
  fee?: Coin[]
  acceptedHeight?: number
  expiryHeight?: number
  disposition?: Disposition
}

export const signatureOf = (label: string): Uint8Array => {
  const bytes = new Uint8Array(SLH_DSA_SHA2_128S.sigBytes)
  const seed = h(`sig-${label}`)
  for (let index = 0; index < bytes.length; index++) bytes[index] = seed[index % 32] ^ (index & 0xff)
  return bytes
}

export const actionRefOf = (action: Action): string => toHex(actionRef(DEPLOYMENT, action.kind ?? 'account_call', signatureOf(action.label)))

const feeOf = (action: Action): Coin[] => action.fee ?? [{ denom: 'rune', amount: '30000000' }]

/** The period ledger of `period` with these actions (only the ones that landed inside it), complete. */
export const ledgerText = (period: number, actions: readonly Action[], options: { extraOperators?: Operator[]; prices?: PriceRecord[]; feeShareBps?: number } = {}): string => {
  const from = PERIODS.genesis_height + period * PERIODS.blocks
  const end = from + PERIODS.blocks
  const ops = [...new Map([...actions.map(action => action.op), ...(options.extraOperators ?? [])].map(op => [op.operator, op])).values()]
    .sort((a, b) => (a.operator < b.operator ? -1 : 1))
  const head: HeadRecord = {
    t: 'head', v: 1, deployment: { chain_id: CHAIN_ID, proxy: PROXY, deployment_id: toHex(DEPLOYMENT.deploymentId) }, periods: PERIODS, period,
    from_height: from, end_height: end, listed_coins: [{ denom: 'rune' }],
  }
  const snapshot = (height: number): SnapshotRecord => ({
    t: 'snapshot', height, fee_share_bps: options.feeShareBps ?? 1_000,
    nodes: ops.map(op => ({ operator: op.operator, attest_vk: toHex(op.attestVk), relayers: [op.relayer] })),
  })
  const calls: CallRecord[] = actions.filter(action => action.height !== null && action.height >= from && action.height < end)
    .sort((a, b) => a.height! - b.height! || (a.label < b.label ? -1 : 1))
    .map((action, index) => ({
      t: 'call', height: action.height!, tx: index, msg: 0, tx_hash: toHex(h(`tx-${action.label}`)).toUpperCase(), code: action.code ?? 0,
      signer: action.signer ?? action.op.relayer,
      operator: ops.find(op => op.relayer === (action.signer ?? action.op.relayer) || op.operator === action.signer)?.operator ?? null,
      variant: action.kind ?? 'account_call', action_ref: actionRefOf(action), expiry_height: action.expiryHeight ?? (action.height! + 100),
      fee: { policy_version: 3, bps: 15, coins: feeOf(action) },
    }))
  // Calls of one height must be in tx order: give each its own height-local tx index.
  const perHeight = new Map<number, number>()
  for (const call of calls) {
    const next = perHeight.get(call.height) ?? 0
    call.tx = next
    perHeight.set(call.height, next + 1)
  }
  const records: LedgerRecord[] = [head, snapshot(from), ...(options.prices ?? []), ...calls, snapshot(end - 1), { t: 'tail', end_height: end, calls: calls.length }]
  records.sort((a, b) => heightOf(a) - heightOf(b) || order(a) - order(b))
  return records.map(recordLine).join('')
}

const heightOf = (record: LedgerRecord): number =>
  record.t === 'head' ? record.from_height : record.t === 'tail' ? record.end_height : record.t === 'gap' ? record.from_height : record.height
const order = (record: LedgerRecord): number => ({ head: 0, gap: 1, snapshot: 2, price: 3, call: 4, tail: 5 })[record.t]

/** The receipt the node signs for `action` under `tag`. */
export const receiptFor = (action: Action, tag: Uint8Array, options: { signer?: Uint8Array; fields?: Partial<ReceiptFields> } = {}): PartnerReceipt => {
  const landing = action.height ?? 10
  const fields: ReceiptFields = {
    v: 1, operator: action.op.operator, receipt_key: action.op.receiptKey, tag: toHex(tag), action_ref: actionRefOf(action), kind: action.kind ?? 'account_call',
    fee: { policy_version: 3, bps: 15, coins: feeOf(action) }, accepted_height: action.acceptedHeight ?? Math.max(0, landing - 5),
    expiry_height: action.expiryHeight ?? landing + 100, disposition: action.disposition ?? 'submitted', ...options.fields,
  }
  if (options.signer) return signReceipt(DEPLOYMENT, { ...fields, receipt_key: toHex(ed25519PublicKey(options.signer)) }, options.signer)
  return signReceipt(DEPLOYMENT, fields, action.op.receiptSeed)
}

/** The client side: a fresh `r`, the tag, the node's receipt, the row sealed to the verifiers. */
export const rowFor = (p: Partner, action: Action, period: number, options: { r?: Uint8Array; receipt?: (tag: Uint8Array) => PartnerReceipt } = {}) => {
  const r = options.r ?? h(`r-${p.slug}-${action.label}`)
  const tag = partnerTag(fromHex32(p.id), r)
  const receipt = options.receipt ? options.receipt(tag) : receiptFor(action, tag)
  return { r, tag, receipt, row: buildRow(DEPLOYMENT, { partnerId: fromHex32(p.id), period, receipt, r, verifierKeys: VERIFIER_KEYS }) }
}

export const SEED = toHex(h('seed-block-hash'))

/** Statements, pin and sample of `p` from its rows. */
export const submit = (registry: Registry, p: Partner, period: number, rows: readonly PartnerRow[], seed = SEED): { submission: Submission; registry: Registry } => {
  const built = buildStatements({ registry, statementSeed: p.seed, period, rows })
  const pinned = pinStatement(registry, built.public)
  const sample: SamplePackage | null = built.verifier.leaf_count > 0 ? buildSample({ verifier: built.verifier, rows, seed, params: registry.sample }) : null
  return { submission: { statement: built.public, verifier: built.verifier, sample }, registry: pinned }
}
