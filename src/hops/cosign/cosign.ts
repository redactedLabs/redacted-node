import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'

import { isAccountAddress } from '../../v2/node/contract'
import { fromBase64, fromHex, isHex32, isHex48, toBase64, toHex } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { deploymentId as computeDeploymentId, sha256 } from '../primitives/hash'
import { signHedged, SLH_DSA_SHA2_192S, SlhKeyPair, slhVerify } from '../primitives/slhdsa'
import { govCosignDigest, guardianDigest } from '../protocol/signed'
import { RESCUE_B_PROXY_CHECKSUM } from '../node/proxyBuild'
import { Freeze3 } from './freeze3'

/**
 * The offline co-signing tool of Redacted Strict's governance (runbook O-T1): the timelock's co-signers (spec §6.13, §7.2
 * row 22, errata E-30) and the proxy's guardian (§6.6.9, row 21) sign with SLH-DSA-SHA2-192s operator keys
 * (`hops-cli keygen --kind operator`). A signer is shown the message, recomputes the digest the contract will check from
 * that message and the chain values (never a digest handed over blindly), sees it in plain words and signs; `combine`
 * collects k signatures into the `CoSign { signers, signatures, expiry_height }` a template's `COSIGN` takes.
 *
 * Digests, as the contracts compute them:
 *   timelock  H("hops/v1/sig/gov-cosign", str(chain_id) ‖ str(timelock) ‖ u8(kind) ‖ u64(nonce_or_id) ‖ b32(payload) ‖ u64(expiry))
 *             kind 1 forward:            nonce_or_id = forward_nonce now,      payload = SHA-256(CE(str(contract) ‖ bytes(msg)))
 *             kind 2 schedule:           nonce_or_id = the id the item gets,   payload = SHA-256(CE(action))
 *             kind 3 cancel / cancel_by_cosigners, kind 4 emergency_execute: nonce_or_id = the item id, payload = SHA-256(CE(stored action))
 *   guardian  H("hops/v1/sig/guardian", b32(deployment_id) ‖ str(chain_id) ‖ str(proxy) ‖ u8(action) ‖ u64(blocks) ‖ u64(nonce) ‖ u64(expiry))
 * Both contracts accept a co-signature only while `now ≤ expiry_height ≤ now + 600` (hops-cw-common `verify_cosign`).
 */

export const MAX_COSIGN_VALIDITY = 600
export const MAX_GUARDIAN_BLOCKS = 43_200
/** Fewer blocks than this left before the expiry: still signed, with a warning (the DAO must vote and execute in time). */
export const SHORT_VALIDITY = 100
export const COSIGN_FILE_VERSION = 1

export type Kind = 'forward' | 'schedule' | 'cancel' | 'cancel_by_cosigners' | 'emergency_execute' | 'guardian'
export const TIMELOCK_KINDS: Readonly<Record<Exclude<Kind, 'guardian'>, number>> = { forward: 1, schedule: 2, cancel: 3, cancel_by_cosigners: 3, emergency_execute: 4 }
export const GUARDIAN_ACTIONS: Readonly<Record<string, number>> = { alarm: 1, pause_deposits: 2, incident: 3, end_pause: 4, end_incident: 5 }

export type CoSign = { signers: number[]; signatures: string[]; expiry_height: number }
export type Coin = { denom: string; amount: string }
export type TimelockAction =
  | { migrate: { contract_addr: string; new_code_id: number; msg: string } }
  | { update_admin: { contract_addr: string; admin: string } }
  | { clear_admin: { contract_addr: string } }
  | { update_config: { dao: string; cosigners: string[]; cosign_threshold: number; emergency_threshold: number; delay_blocks: number } }
  | { register_rescue_code: { code_id: number; checksum: string } }

/** The chain values a digest needs, as the signer read them from the chain (two sources) or the coordinator's sheet. */
export type ChainValues = {
  chainId: string
  /** The chain's height now. */
  height: number
  /** The co-signature's `expiry_height` (every signer of one message signs the same). */
  expiry: number
  /** bech32 prefix of the addresses (`thor`). */
  prefix?: string
  /** Timelock kinds: the timelock's address. */
  timelock?: string
  /** Forward and guardian: the proxy (a forward's target must be it). */
  proxy?: string
  /** Kind 1: the timelock's `forward_nonce` now. */
  nonce?: number
  /** Kind 2: the id the item will get (`scheduled_items` now + 1: ids start at 1); kinds 3 and 4: the item's id. */
  itemId?: number
  /** Kinds 3 and 4: the stored action as the signer is shown it (the `item {id}` answer, or the schedule message that made it). */
  action?: TimelockAction
  /** Guardian: `node_guardian.nonce` now. */
  guardianNonce?: number
  /** Guardian: the proxy's `config.deployment_id`; default H(chain id, proxy) (equal unless the chain id changed since). */
  deploymentId?: string
}

/** What a signer signs: the recomputed digest, the fields it binds, the message to send once co-signed, and plain words. */
export type Prepared = {
  kind: Kind
  /** Timelock kinds: 1..4; guardian: the action byte 1..5. */
  code: number
  chainId: string
  expiry: number
  height: number
  timelock?: string
  nonceOrId?: number
  payloadDigest?: string
  proxy?: string
  deploymentId?: string
  guardianNonce?: number
  guardianBlocks?: number
  digest: string
  /** SHA-256 of the bytes a forward carries (`msg`), or of the compact JSON of the action / guardian action. */
  contentSha256: string
  /** The timelock or proxy message, its `cosign` still to be filled. */
  message: Record<string, any>
  /** A DAO proposal's message list (P3, P4) the message came in, to give back with the co-signature filled. */
  outer?: { contract: string; funds: Coin[] }
  lines: string[]
  warnings: string[]
}

class Refusal extends Error {
  constructor(message: string) { super(`refused: ${message}`); this.name = 'CosignRefusal' }
}
const refuse = (message: string): never => { throw new Refusal(message) }

const sha256hex = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex')
const isRecord = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value)
const isUint = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const singleKey = (value: Record<string, unknown>): string | undefined => { const keys = Object.keys(value); return keys.length === 1 ? keys[0] : undefined }
const fmt = (n: number): string => n.toLocaleString('en-US')
const short = (hex: string): string => `${hex.slice(0, 16)}…`

/** A placeholder left by a renderer in place of the co-signature ("${COSIGN}", "<COSIGN>", null or absent): it is replaced. */
const isCosignSlot = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && /^(\$\{COSIGN\}|<COSIGN>)$/.test(value)) || isRecord(value)

// ------------------------------------------------------------------------------------------------ payloads (§6.13)

/** Kind 1 payload: `SHA-256(CE(str(contract_addr) ‖ bytes(msg)))` (hops-timelock `forward_payload`). */
export const forwardPayload = (contract: string, msg: Uint8Array): Uint8Array => sha256(new CE().str(contract).bytes(msg).finish())

/** `CE(action)` of hops-timelock `action_payload`: the form a schedule signs and kinds 3 and 4 sign again for the stored item. */
export const actionCE = (action: TimelockAction): Uint8Array => {
  const ce = new CE()
  if ('migrate' in action) ce.u8(1).str(action.migrate.contract_addr).u64(action.migrate.new_code_id).bytes(fromBase64(action.migrate.msg))
  else if ('update_admin' in action) ce.u8(2).str(action.update_admin.contract_addr).str(action.update_admin.admin)
  else if ('clear_admin' in action) ce.u8(3).str(action.clear_admin.contract_addr)
  else if ('update_config' in action) {
    const u = action.update_config
    ce.u8(4).str(u.dao).u32(u.cosigners.length)
    for (const key of u.cosigners) {
      if (!isHex48(key)) refuse('update_config.cosigners: every key is 96 lowercase hex characters')
      ce.bytes(fromHex(key))
    }
    ce.u32(u.cosign_threshold).u32(u.emergency_threshold).u64(u.delay_blocks)
  } else if ('register_rescue_code' in action) {
    if (!isHex32(action.register_rescue_code.checksum)) refuse('register_rescue_code.checksum: 64 lowercase hex characters')
    ce.u8(5).u64(action.register_rescue_code.code_id).b32(fromHex(action.register_rescue_code.checksum))
  } else refuse(`unknown timelock action ${Object.keys(action as object).join(',')}`)
  return ce.finish()
}
export const actionPayload = (action: TimelockAction): Uint8Array => sha256(actionCE(action))

const canonicalJson = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  isRecord(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)

// ------------------------------------------------------------------------------------------------ plain words

const BLOCK_SECONDS = 6
const duration = (blocks: number): string => {
  const seconds = blocks * BLOCK_SECONDS
  if (seconds < 3600) return `about ${Math.max(1, Math.round(seconds / 60))} min`
  if (seconds < 172_800) return `about ${(seconds / 3600).toFixed(seconds < 36_000 ? 1 : 0)} h`
  return `about ${(seconds / 86_400).toFixed(1)} days`
}
const value = (item: unknown): string => {
  const text = typeof item === 'string' ? item : JSON.stringify(item)
  return text.length > 240 ? `${text.slice(0, 120)}… (${text.length} characters, SHA-256 ${short(sha256hex(text))})` : text
}
const fields = (body: unknown): string => isRecord(body) && Object.keys(body).length
  ? Object.entries(body).map(([key, item]) => `${key} = ${value(item)}`).join('; ') : '(no fields)'

/** One line per thing a proxy admin message does (the G templates), plus every field in full. */
export const describeProxyMessage = (msg: unknown): string[] => {
  if (!isRecord(msg)) return [`not a message: ${value(msg)}`]
  const top = singleKey(msg) ?? '?'
  const body = msg[top]
  const sub = top === 'node' && isRecord(body) ? singleKey(body) : undefined
  const name = sub ? `node.${sub}` : top
  const b = sub ? body[sub] : body
  const say = (text: string) => [`${name}: ${text}`, `  fields: ${fields(b)}`]
  switch (name) {
    case 'node.invite': return say(`invite operator ${b.operator} to register a node`)
    case 'node.revoke_invite': return say(`withdraw the invitation of ${b.operator}`)
    case 'node.remove': return say(`remove node ${b.operator} (reason: ${b.reason})`)
    case 'node.slash': return say(`slash ${b.amount} of node ${b.operator}'s bond (reason: ${b.reason})`)
    case 'node.open_admission': return say('end invite-only: anyone with the bond may register a node')
    case 'node.fund_rewards': return say('add the funds the DAO attaches to the node reward pool')
    case 'fund_canary_pool': return say('add the funds the DAO attaches to the canary bounty pool')
    case 'set_guardian': return b && b.config
      ? say(`set and arm the guardian: account ${b.config.address}, ${b.config.threshold} of ${(b.config.keys ?? []).length} keys`)
      : say('remove the guardian (no Alarm, deposit pause or incident mode until the DAO sets one)')
    case 'dao_alarm': return say(b.on ? 'raise the DAO Alarm' : 'end the DAO Alarm')
    case 'reset_node_alarm': return say('end the nodes\' Alarm')
    case 'guardian_unpause': return say('end the guardian\'s deposit pause now')
    case 'guardian_end_incident': return say('end the guardian\'s incident mode now')
    case 'schedule_agg_verifier': return say(`switch to the aggregation verifier ${b.address} (set ${b.set_digest}, agg vk ${b.agg_vk_id}) at height ${b.activation_height}`)
    case 'schedule_denom_update': return say(`change denomination ${b.config?.denom} at height ${b.activation_height}`)
    case 'lower_denom': return say(`lower the settings of denomination ${b.config?.denom} now (only lower)`)
    case 'schedule_close_variants': return say(`allow ${(b.add ?? []).length} close variant(s) from height ${b.activation_height}`)
    case 'schedule_lane_update': return say(`new withdrawal lanes from height ${b.activation_height}`)
    case 'tighten_admission': return say('tighten admission now (only stricter)')
    case 'schedule_admission_delay_update': return say(`new admission windows from height ${b.activation_height}`)
    case 'register_canary_note': return say(`register canary note ${b.index}`)
    case 'register_absent_canary': return say('register an absent canary note')
    case 'set_app_canaries': return say(`app canaries: add ${(b.add ?? []).length}, remove ${(b.remove ?? []).length}`)
    default: return say('(no plain-words entry for this message: read every field)')
  }
}

const describeAction = (action: TimelockAction, freeze: Freeze3 | undefined): string[] => {
  if ('migrate' in action) {
    const m = action.migrate
    let inner: unknown
    try { inner = JSON.parse(Buffer.from(fromBase64(m.msg)).toString('utf8')) } catch (_error) { refuse('migrate.msg is not base64 JSON') }
    if (freeze) freeze.require('hops-proxy/raw/migrate.json', inner, 'the migrate message')
    return [`migrate contract ${m.contract_addr} to code ${m.new_code_id}`, `  migrate message: ${value(inner)}`]
  }
  if ('update_admin' in action) return [`make ${action.update_admin.admin} the wasm admin of ${action.update_admin.contract_addr}`]
  if ('clear_admin' in action) return [`remove the wasm admin of ${action.clear_admin.contract_addr} (no upgrade after that)`]
  if ('update_config' in action) {
    const u = action.update_config
    return [`new timelock settings: dao ${u.dao}; ${u.cosign_threshold} of ${u.cosigners.length} co-signers; emergency threshold ${u.emergency_threshold}; delay ${fmt(u.delay_blocks)} blocks`,
      ...u.cosigners.map((key, index) => `  co-signer ${index}: ${key}`)]
  }
  // Errata E-140 (5): the rescue code registered for release C must be its own rescue build (the launch profile's
  // `hops_proxy-rescue.wasm`); release B's (code 204) predates E-129 and E-130.
  const releaseB = action.register_rescue_code.checksum === RESCUE_B_PROXY_CHECKSUM
    ? ['  WARNING: this checksum is release B\'s rescue build (code 204): it takes no policy_veto and no THORChain unwind (errata E-129, E-130). Release C registers its own rescue build (E-140, F16).'] : []
  return [`register code ${action.register_rescue_code.code_id} (checksum ${action.register_rescue_code.checksum}) for the rescue lane`, ...releaseB]
}

/** hops-timelock `validate_config`, mirrored: a schedule the timelock must refuse is not signed. */
const checkUpdateConfig = (u: { cosigners: string[]; cosign_threshold: number; emergency_threshold: number; delay_blocks: number }): void => {
  const n = u.cosigners.length
  const k = u.cosign_threshold
  if (n > 10 || k < 2 || k > n || 2 * k <= n) refuse(`update_config: k-of-n needs 2 ≤ k ≤ n ≤ 10 and k > n/2 (k ${k}, n ${n})`)
  if (new Set(u.cosigners).size !== n) refuse('update_config: duplicate co-signer key')
  if (u.emergency_threshold !== 0 && (u.emergency_threshold < k + 1 || u.emergency_threshold > n)) refuse('update_config: emergency_threshold is 0 or k+1 to n')
  if (u.delay_blocks < 43_200 || u.delay_blocks > 432_000) refuse('update_config: delay_blocks 43,200 to 432,000')
}

// ------------------------------------------------------------------------------------------------ the message

/** The message a signer is shown: a P3/P4 proposal list, a timelock message (F0, T01-T04, T06-T08), a guardian message
 * (X01) or a guardian action alone, or a bare proxy message (a G template) that a forward to `proxy` carries. */
export const readMessage = (input: unknown, values: ChainValues, freeze: Freeze3): { kind: Kind; message: Record<string, any>; msgBytes?: Uint8Array; outer?: Prepared['outer'] } => {
  const prefix = values.prefix ?? 'thor'
  if (Array.isArray(input)) {
    if (input.length !== 1) refuse(`a DAO proposal list must hold exactly one timelock message (it holds ${input.length})`)
    const execute = input[0]?.wasm?.execute
    if (!isRecord(execute) || singleKey(input[0]) !== 'wasm' || singleKey(input[0].wasm) !== 'execute') refuse('the proposal list\'s message is not a wasm.execute')
    if (!values.timelock) refuse('--timelock is required')
    if (execute.contract_addr !== values.timelock) refuse(`the proposal executes on ${execute.contract_addr}, not on the timelock ${values.timelock}`)
    const funds = Array.isArray(execute.funds) ? execute.funds as Coin[] : refuse('the proposal\'s funds must be a list')
    let inner: unknown
    try { inner = JSON.parse(Buffer.from(fromBase64(String(execute.msg))).toString('utf8')) } catch (_error) { refuse('the proposal\'s msg is not base64 JSON') }
    const read = readMessage(inner, values, freeze)
    if (read.kind === 'guardian') refuse('a guardian message is sent by the guardian account, not in a DAO proposal')
    return { ...read, outer: { contract: execute.contract_addr, funds } }
  }
  if (!isRecord(input)) return refuse('the message is not a JSON object or list')
  // a guardian action alone ({"pause_deposits":{"blocks":14400}}, ...): the X01 message that carries it (no proxy message
  // has these names at the top)
  if (singleKey(input) !== undefined && (singleKey(input) as string) in GUARDIAN_ACTIONS) return readMessage({ guardian: { action: input, cosign: null } }, values, freeze)
  const top = singleKey(input)
  const body = top ? input[top] : undefined
  if (top === 'execute') refuse('`execute {id}` needs no co-signature (anyone executes a due item)')
  if (top && top in TIMELOCK_KINDS && isRecord(body)) {
    if (!values.timelock || !isAccountAddress(values.timelock, prefix)) refuse('--timelock must be the timelock\'s address')
    if (!isCosignSlot(body.cosign)) refuse('the message\'s cosign field is neither empty nor a placeholder')
    const kind = top as Kind
    const message = { [top]: { ...body, cosign: { signers: [], signatures: [], expiry_height: values.expiry } } }
    freeze.require('hops-timelock/raw/execute.json', message, 'the timelock message')
    if (kind === 'forward') {
      let bytes: Uint8Array
      try { bytes = fromBase64(String(body.msg)) } catch (_error) { return refuse('forward.msg is not base64') }
      return { kind, message, msgBytes: bytes }
    }
    return { kind, message }
  }
  if (top === 'guardian' && isRecord(body)) {
    if (!isCosignSlot(body.cosign)) refuse('the message\'s cosign field is neither empty nor a placeholder')
    const message = { guardian: { action: body.action, cosign: { signers: [], signatures: [], expiry_height: values.expiry } } }
    freeze.require('hops-proxy/raw/execute.json', message, 'the guardian message')
    return { kind: 'guardian', message }
  }
  // a bare proxy message (a G template's rendering): the forward that carries it, as F0 builds it (compact JSON)
  if (!values.proxy) refuse(`unknown message ${top ?? JSON.stringify(Object.keys(input))}: a bare proxy message needs --proxy (the forward's target)`)
  const bytes = new TextEncoder().encode(JSON.stringify(input))
  const message = { forward: { contract_addr: values.proxy, msg: toBase64(bytes), cosign: { signers: [], signatures: [], expiry_height: values.expiry } } }
  if (!values.timelock || !isAccountAddress(values.timelock, prefix)) refuse('--timelock must be the timelock\'s address')
  freeze.require('hops-timelock/raw/execute.json', message, 'the timelock forward')
  return { kind: 'forward', message, msgBytes: bytes }
}

/** Reads the message, checks it against freeze 3 and the contracts' rules, recomputes the digest and puts it in plain words. */
export const prepare = (input: unknown, values: ChainValues, freeze: Freeze3, expectKind?: string): Prepared => {
  const prefix = values.prefix ?? 'thor'
  if (!values.chainId || !/^[A-Za-z0-9._-]{1,64}$/.test(values.chainId)) refuse('--chain-id is required')
  if (!isUint(values.height) || values.height === 0) refuse('--height (the chain\'s height now) is required')
  if (!isUint(values.expiry)) refuse('--expiry is required')
  if (values.expiry <= values.height) refuse(`expiry ${values.expiry} is not after the height now (${values.height}): the co-signature would be expired`)
  if (values.expiry > values.height + MAX_COSIGN_VALIDITY) refuse(`expiry ${values.expiry} is more than ${MAX_COSIGN_VALIDITY} blocks after the height now (${values.height}): the contract accepts at most now + ${MAX_COSIGN_VALIDITY}`)
  if (values.proxy !== undefined && !isAccountAddress(values.proxy, prefix)) refuse('--proxy is not a canonical address')

  const read = readMessage(input, values, freeze)
  if (expectKind && expectKind !== read.kind && !(expectKind === 'cancel' && read.kind === 'cancel_by_cosigners')) refuse(`--kind ${expectKind}, but the message is a ${read.kind}`)
  const lines: string[] = []
  const warnings: string[] = []
  const left = values.expiry - values.height
  if (left < SHORT_VALIDITY) warnings.push(`only ${left} blocks until the expiry: vote and execute at once`)
  const isLocal = values.chainId.includes('local')
  const expiryLine = `valid until block ${fmt(values.expiry)} (now ${fmt(values.height)}: ${left} blocks${isLocal ? '' : `, ${duration(left)}`})`

  if (read.kind === 'guardian') {
    if (!values.proxy) return refuse('--proxy (the proxy the guardian guards) is required')
    if (!isUint(values.guardianNonce)) return refuse('--guardian-nonce (node_guardian.nonce now) is required')
    const action = read.message.guardian.action as Record<string, any>
    const name = singleKey(action) as string
    const code = GUARDIAN_ACTIONS[name] ?? refuse(`unknown guardian action ${name}`)
    const blocks = name === 'pause_deposits' || name === 'incident' ? action[name].blocks : 0
    if ((name === 'pause_deposits' || name === 'incident') && (!isUint(blocks) || blocks < 1 || blocks > MAX_GUARDIAN_BLOCKS)) refuse(`${name}.blocks: 1 to ${fmt(MAX_GUARDIAN_BLOCKS)}`)
    const depId = values.deploymentId ?? toHex(computeDeploymentId(values.chainId, values.proxy))
    if (!isHex32(depId)) refuse('--deployment-id: 64 lowercase hex characters')
    const digest = guardianDigest({ deploymentId: fromHex(depId), chainId: values.chainId, proxy: values.proxy }, code, blocks, values.guardianNonce, values.expiry)
    const plain: Record<string, string> = {
      alarm: 'raise the Alarm for 14,400 blocks (the guardian\'s one use: only the DAO re-arms it)',
      pause_deposits: `pause new deposits for ${fmt(blocks)} blocks${isLocal ? '' : ` (${duration(blocks)})`}; exits and returns go on`,
      incident: `incident mode for ${fmt(blocks)} blocks${isLocal ? '' : ` (${duration(blocks)})`}; exits and returns go on`,
      end_pause: 'end the deposit pause now',
      end_incident: 'end incident mode now',
    }
    lines.push('GUARDIAN co-signature (spec §6.6.9, §7.2 row 21)', `  chain ${values.chainId}, proxy ${values.proxy}`, `  deployment_id ${depId}`,
      `  action ${code} ${name}: ${plain[name]}`, `  guardian nonce ${values.guardianNonce} (node_guardian.nonce now; the next guardian action raises it)`, `  ${expiryLine}`,
      '  sent by the guardian account (X01), within the expiry')
    return { kind: 'guardian', code, chainId: values.chainId, expiry: values.expiry, height: values.height, proxy: values.proxy, deploymentId: depId,
      guardianNonce: values.guardianNonce, guardianBlocks: blocks, digest: toHex(digest), contentSha256: sha256hex(JSON.stringify(action)), message: read.message, lines, warnings }
  }

  const kind = read.kind as Exclude<Kind, 'guardian'>
  const code = TIMELOCK_KINDS[kind]
  const timelock = values.timelock as string
  const body = read.message[kind]
  let nonceOrId: number
  let payload: Uint8Array
  let content: string
  lines.push(`TIMELOCK co-signature, kind ${code} ${kind} (spec §6.13, §7.2 row 22)`, `  chain ${values.chainId}, timelock ${timelock}`)
  if (kind === 'forward') {
    if (!isUint(values.nonce)) return refuse('--nonce (the timelock\'s forward_nonce now) is required for a forward')
    if (!values.proxy) return refuse('--proxy (the proxy every forward goes to) is required')
    if (body.contract_addr !== values.proxy) refuse(`the forward goes to ${body.contract_addr}, not to the proxy ${values.proxy}`)
    if (body.contract_addr === timelock) refuse('a forward to the timelock itself (the timelock refuses it)')
    const bytes = read.msgBytes as Uint8Array
    let inner: unknown
    try { inner = JSON.parse(Buffer.from(bytes).toString('utf8')) } catch (_error) { return refuse('the forwarded msg is not JSON') }
    freeze.require('hops-proxy/raw/execute.json', inner, 'the forwarded proxy message')
    if (JSON.stringify(inner) !== Buffer.from(bytes).toString('utf8')) warnings.push('the forwarded msg is not compact JSON (a renderer\'s output is): compare its SHA-256 with the proposal\'s')
    nonceOrId = values.nonce
    payload = forwardPayload(body.contract_addr, bytes)
    content = sha256hex(bytes)
    lines.push(`  forward number ${nonceOrId} (the timelock's forward_nonce now; any other forward executed first voids this signature)`,
      `  to ${body.contract_addr} (the proxy), executed as the timelock`, ...describeProxyMessage(inner).map(line => `  ${line}`),
      `  forwarded message: ${bytes.length} bytes, SHA-256 ${content}`)
    if (read.outer) lines.push(`  funds the DAO attaches (passed through, not bound by the co-signature): ${read.outer.funds.length ? read.outer.funds.map(c => `${c.amount}${c.denom}`).join(', ') : 'none'}`)
  } else if (kind === 'schedule') {
    if (!isUint(values.itemId) || values.itemId === 0) return refuse('--item-id (the id the item will get: the timelock\'s scheduled_items now + 1; ids start at 1) is required for a schedule')
    const action = body.action as TimelockAction
    if ('update_config' in action) checkUpdateConfig(action.update_config)
    nonceOrId = values.itemId
    payload = actionPayload(action)
    content = sha256hex(canonicalJson(action))
    lines.push(`  schedule item ${nonceOrId} (the id it will get; another schedule first voids this signature)`, ...describeAction(action, freeze).map(line => `  ${line}`),
      '  it waits the timelock\'s delay, then anyone executes it within 100,800 blocks')
  } else {
    if (!isUint(values.itemId)) return refuse(`--item-id (the item to ${kind === 'emergency_execute' ? 'execute' : 'cancel'}) is required`)
    if (body.id !== values.itemId) refuse(`the message names item ${body.id}, --item-id says ${values.itemId}`)
    if (!values.action) return refuse('--action (the stored action, as you are shown it) is required: kinds 3 and 4 sign that action (errata E-30)')
    freeze.definitionErrors('hops-timelock/raw/execute.json', 'Action', values.action).forEach(error => refuse(`--action does not validate against freeze 3 ${freeze.version}: ${error}${freeze.otherReleaseHint(other => other.definitionErrors('hops-timelock/raw/execute.json', 'Action', values.action))}`))
    nonceOrId = values.itemId
    payload = actionPayload(values.action)
    content = sha256hex(canonicalJson(values.action))
    lines.push(kind === 'emergency_execute'
      ? `  EMERGENCY: execute item ${nonceOrId} now through the rescue lane (emergency threshold; a migration to a registered rescue code only)`
      : `  cancel item ${nonceOrId}${kind === 'cancel' ? ' (the DAO sends it)' : ' (anyone may send it)'}: it never executes`,
    ...describeAction(values.action, freeze).map(line => `  ${line}`))
  }
  const digest = govCosignDigest(values.chainId, timelock, code, nonceOrId, payload, values.expiry)
  lines.push(`  payload digest ${toHex(payload)}`, `  ${expiryLine}`)
  return { kind, code, chainId: values.chainId, expiry: values.expiry, height: values.height, timelock, nonceOrId, payloadDigest: toHex(payload),
    proxy: values.proxy, digest: toHex(digest), contentSha256: content, message: read.message, outer: read.outer, lines, warnings }
}

/**
 * The contract's own answer as a cross-check (never as the thing to sign): `forward_digest`, `schedule_digest` or
 * `item_digest` of the timelock (the JSON answer, with or without its `data` wrapper), or `--expect-digest`.
 */
export const crossCheck = (prepared: Prepared, answer: Record<string, any> | undefined, expectDigest: string | undefined): string[] => {
  const done: string[] = []
  if (expectDigest !== undefined) {
    if (expectDigest.toLowerCase() !== prepared.digest) refuse(`the digest recomputed here (${prepared.digest}) is not the expected one (${expectDigest})`)
    done.push('--expect-digest equals the recomputed digest')
  }
  if (answer) {
    const a = isRecord(answer.data) ? answer.data : answer
    const want: Record<string, unknown> = { kind: prepared.code, nonce_or_id: prepared.nonceOrId, payload_digest: prepared.payloadDigest, expiry_height: prepared.expiry, digest: prepared.digest }
    for (const [key, mine] of Object.entries(want)) {
      if (a[key] === undefined) continue
      if (a[key] !== mine) refuse(`the timelock's answer has ${key} ${a[key]}, recomputed here ${mine}`)
    }
    if (a.action !== undefined) {
      if (prepared.kind === 'guardian' || !['cancel', 'cancel_by_cosigners', 'emergency_execute'].includes(prepared.kind)) refuse('the answer carries an action, but this is no kind 3 or 4 message')
      if (sha256hex(canonicalJson(a.action)) !== prepared.contentSha256) refuse('the timelock\'s stored action is not the action shown (--action)')
    }
    done.push('the timelock\'s answer equals the recomputed values')
  }
  return done
}

// ------------------------------------------------------------------------------------------------ keys

/** A key set: a list of 96-character keys, comma-separated, or a JSON file (a list; the timelock's `config` answer with
 * `cosigners`; a guardian config or `node_guardian` answer with `keys`), with the thresholds it states. */
export type KeySet = { keys: string[]; threshold?: number; emergencyThreshold?: number; forwardNonce?: number; scheduledItems?: number; guardianNonce?: number }
export const readKeySet = (spec: string | undefined, what: string): KeySet => {
  if (!spec) return refuse(`${what} is required (the configured keys, in order)`)
  let parsed: unknown
  if (existsSync(spec) && lstatSync(spec).isFile()) {
    try { parsed = JSON.parse(readFileSync(spec, 'utf8')) } catch (_error) { return refuse(`${what}: ${spec} is not JSON`) }
  } else parsed = spec.split(',').map(item => item.trim()).filter(Boolean)
  if (isRecord(parsed) && isRecord(parsed.data)) parsed = parsed.data
  const set: KeySet = { keys: [] }
  if (Array.isArray(parsed)) set.keys = parsed as string[]
  else if (isRecord(parsed) && Array.isArray(parsed.cosigners)) {
    set.keys = parsed.cosigners
    set.threshold = parsed.cosign_threshold
    set.emergencyThreshold = parsed.emergency_threshold
    set.forwardNonce = parsed.forward_nonce
    set.scheduledItems = parsed.scheduled_items
  } else if (isRecord(parsed) && Array.isArray(parsed.keys)) {
    set.keys = parsed.keys
    set.threshold = parsed.threshold
    set.guardianNonce = parsed.nonce
  } else return refuse(`${what}: no key list (a list, or JSON with cosigners or keys)`)
  if (!set.keys.length || set.keys.length > 10 || !set.keys.every(isHex48) || new Set(set.keys).size !== set.keys.length) refuse(`${what}: 1 to 10 distinct keys of 96 lowercase hex characters`)
  return set
}

/** The operator key file (SLH-DSA-SHA2-192s, 72 seed bytes); an attestation or chain key file is refused by its size. */
export const loadOperatorKey = (path: string | undefined, load: (path: string) => SlhKeyPair): SlhKeyPair => {
  if (!path) return refuse('--key is required')
  try { return load(path) } catch (error) {
    return refuse(`--key ${path} is not an SLH-DSA-SHA2-192s operator key file (hops-cli keygen --kind operator): ${error instanceof Error ? error.message : 'unreadable'}`)
  }
}

// ------------------------------------------------------------------------------------------------ signing and combining

export type Part = {
  hops_cosign: number
  kind: Kind
  code: number
  chain_id: string
  timelock?: string
  nonce_or_id?: number
  payload_digest?: string
  proxy?: string
  deployment_id?: string
  guardian_nonce?: number
  expiry_height: number
  content_sha256: string
  digest: string
  signer: number
  public_key: string
  /** One signer's co-signature, in the shape of the template's `COSIGN` (the combined one lists k signers). */
  cosign: CoSign
}

export const sign = (prepared: Prepared, key: SlhKeyPair, set: KeySet): Part => {
  const publicKey = toHex(key.publicKey)
  const index = set.keys.indexOf(publicKey)
  if (index < 0) refuse(`the key ${short(publicKey)} is not one of the configured ${prepared.kind === 'guardian' ? 'guardian' : 'co-signer'} keys`)
  const signature = signHedged(key, fromHex(prepared.digest))
  if (!slhVerify(SLH_DSA_SHA2_192S, fromHex(prepared.digest), signature, fromHex(set.keys[index]))) refuse('the signature does not verify under the configured key')
  return {
    hops_cosign: COSIGN_FILE_VERSION, kind: prepared.kind, code: prepared.code, chain_id: prepared.chainId,
    ...(prepared.kind === 'guardian'
      ? { proxy: prepared.proxy, deployment_id: prepared.deploymentId, guardian_nonce: prepared.guardianNonce }
      : { timelock: prepared.timelock, nonce_or_id: prepared.nonceOrId, payload_digest: prepared.payloadDigest }),
    expiry_height: prepared.expiry, content_sha256: prepared.contentSha256, digest: prepared.digest,
    signer: index, public_key: publicKey, cosign: { signers: [index], signatures: [toBase64(signature)], expiry_height: prepared.expiry },
  }
}

/** The chain values a part records, to recompute its digest from the message again. */
export const valuesOfPart = (part: Part, height: number, extra: Partial<ChainValues>): ChainValues => ({
  chainId: part.chain_id, height, expiry: part.expiry_height, timelock: part.timelock, proxy: part.proxy ?? extra.proxy,
  nonce: part.kind === 'forward' ? part.nonce_or_id : undefined, itemId: part.kind !== 'forward' && part.kind !== 'guardian' ? part.nonce_or_id : undefined,
  guardianNonce: part.guardian_nonce, deploymentId: part.deployment_id, action: extra.action, prefix: extra.prefix,
})

/**
 * k signatures into one `CoSign`: every part signed the digest recomputed here from the message, by the configured key at
 * its index, each index once, ascending, at least `threshold` of them.
 */
export const combine = (prepared: Prepared, parts: Part[], set: KeySet, threshold: number): CoSign => {
  if (!isUint(threshold) || threshold < 2) refuse('--threshold: at least 2 (the contracts refuse a smaller k)')
  const seen = new Set<number>()
  for (const part of parts) {
    if (part.hops_cosign !== COSIGN_FILE_VERSION) refuse('a part is not a hops-cli cosign file')
    if (part.digest !== prepared.digest) refuse(`signer ${part.signer} signed digest ${short(part.digest)}, the message gives ${short(prepared.digest)} (other chain values or another message)`)
    if (part.expiry_height !== prepared.expiry) refuse(`signer ${part.signer} signed expiry ${part.expiry_height}, not ${prepared.expiry}`)
    if (!isUint(part.signer) || part.signer >= set.keys.length) refuse(`signer index ${part.signer} is outside the configured ${set.keys.length} keys`)
    if (set.keys[part.signer] !== part.public_key) refuse(`signer ${part.signer}'s key is not the configured key at that index`)
    if (seen.has(part.signer)) refuse(`signer ${part.signer} appears twice`)
    seen.add(part.signer)
    const cs = part.cosign
    if (!cs || cs.signers.length !== 1 || cs.signers[0] !== part.signer || cs.signatures.length !== 1 || cs.expiry_height !== prepared.expiry) refuse(`signer ${part.signer}: malformed cosign`)
    if (!slhVerify(SLH_DSA_SHA2_192S, fromHex(prepared.digest), fromBase64(cs.signatures[0]), fromHex(set.keys[part.signer]))) refuse(`the signature of key ${part.signer} does not verify`)
  }
  if (seen.size < threshold) refuse(`${seen.size} of the ${threshold} signatures required`)
  const ordered = [...parts].sort((a, b) => a.signer - b.signer)
  return { signers: ordered.map(part => part.signer), signatures: ordered.map(part => part.cosign.signatures[0]), expiry_height: prepared.expiry }
}

/** The message to send, with the co-signature in its `cosign`; a proposal list (P3, P4) comes back as such. */
export const withCosign = (prepared: Prepared, cosign: CoSign, freeze: Freeze3): unknown => {
  const top = singleKey(prepared.message) as string
  const message = { [top]: { ...prepared.message[top], cosign } }
  freeze.require(prepared.kind === 'guardian' ? 'hops-proxy/raw/execute.json' : 'hops-timelock/raw/execute.json', message, 'the co-signed message')
  if (!prepared.outer) return message
  return [{ wasm: { execute: { contract_addr: prepared.outer.contract, msg: toBase64(new TextEncoder().encode(JSON.stringify(message))), funds: prepared.outer.funds } } }]
}

export const writeNew = (path: string, text: string): void => {
  if (existsSync(path)) refuse(`${path} exists already; nothing is overwritten`)
  writeFileSync(path, text, { flag: 'wx', mode: 0o644 })
}
