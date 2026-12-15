import type { PendingDeposit } from '../../v2/node/contract'
import { fromHex, fromHex32, isHex32, isHex48, isRecord, MAX_U128 } from '../primitives/bytes'
import { DEFAULT_SECOND_VK_IDS } from '../protocol/proofs'
import { MIMIR_KEYS } from '../protocol/messages'

/**
 * The Strict proxy's query answers as the node reads them (spec §6.2, §6.3, §6.4, §6.6, §6.7, §11), in the shapes of WP-C's
 * freeze 3 schemas (`test-vectors/hops-schemas`, checked by protocol/freeze3.test.ts). Answers are parsed field by field:
 * a field this software acts on must be present and well-formed, and fields it does not know are ignored, so that a later
 * contract version that adds one does not break the node (today's rule, node/contract.ts).
 */

export class ChainAnswerError extends Error {
  constructor(what: string) {
    super(`Invalid ${what} answer`)
    this.name = 'ChainAnswerError'
  }
}

const u64 = (value: unknown, what: string): number => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^(0|[1-9]\d{0,15})$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
  throw new ChainAnswerError(what)
}
const u16 = (value: unknown, what: string): number => {
  const parsed = u64(value, what)
  if (parsed > 0xffff) throw new ChainAnswerError(what)
  return parsed
}
const optionalU64 = (value: unknown, what: string): number | undefined => (value === null || value === undefined ? undefined : u64(value, what))
const uint128 = (value: unknown, what: string): bigint => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(value) || BigInt(value) > MAX_U128) throw new ChainAnswerError(what)
  return BigInt(value)
}
const hex32 = (value: unknown, what: string): Uint8Array => {
  if (!isHex32(value)) throw new ChainAnswerError(what)
  return fromHex32(value)
}
const bool = (value: unknown, what: string): boolean => {
  if (typeof value !== 'boolean') throw new ChainAnswerError(what)
  return value
}
const str = (value: unknown, what: string): string => {
  if (typeof value !== 'string') throw new ChainAnswerError(what)
  return value
}
export type Coin = { denom: string; amount: string }
const coin = (value: unknown, what: string): Coin => {
  if (!isRecord(value)) throw new ChainAnswerError(what)
  return { denom: str(value.denom, what), amount: uint128(value.amount, what).toString() }
}

/** `config {}` (§6.2, §6.7): what the node needs of it. */
export type HopsConfig = {
  deploymentId: Uint8Array
  feePolicyVersion: number
  withdrawFeeBps: number
  protocolFeeBps: number
  /** The L1 profile id (0x01 at launch, 0x03 allowed). */
  l1Profile: number
  ownFundsFastPath: boolean
  maxExpiryDelta: number
  /** The `hops-stark-verifier` contract and the set digest the proxy pinned for it (`config.verifier`; read, never hard-coded). */
  verifier: string
  verifierSetDigest?: string
  /** The second proofs' keys (`constants.second_vk_ids`, errata E-15: 258, 516, 770). */
  secondVkIds: number[]
  /**
   * A scheduled verifier switch: actions expiring at or after `activationHeight` verify at the new verifier (§13.2). Errata
   * E-27 (freeze 3 v2.4): its set digest, and the aggregation verifier the switch carries (`upgrade.agg_verifier`), if any.
   */
  verifierSwitch?: { verifier: string; setDigest?: string; activationHeight: number; aggVerifier?: AggVerifierInfo }
  /**
   * The applied aggregation verifier (§10) and the aggregation key the proxy binds into `batch_digest` and the batch receipts
   * (`config.agg_verifier.agg_vk_id`, errata E-19a: 3, W-J127B). Errata E-19b, E-27: the STARK verifier (address and set digest)
   * its inner keys were checked against. Which one a batch uses is `aggVerifierFor`, never this field alone.
   */
  aggVerifier?: AggVerifierInfo
  /** The STARK verifier a settled switch replaced, still in force for expiries below `untilHeight` (`config.previous_verifier`). */
  previousVerifier?: { verifier: string; setDigest?: string; untilHeight: number }
  /** An aggregation verifier the DAO scheduled and has not applied yet (`config.pending_agg_verifier`). */
  pendingAggVerifier?: AggVerifierInfo & { activationHeight: number }
  /** Errata E-24 (freeze 3 v2.3): THORNode's module accounts as this chain's addresses; the proxy refuses a payout to one. */
  refusedRecipients: string[]
  challengeBond?: Coin
  /** Base units, per the account creation fee (§6.2). */
  accountCreationFee?: Coin
  /**
   * The account code's checksum (`config.account_code_checksum`): with the proxy and a creation's salt it gives the address the
   * creation derives (`Instantiate2`), which the safe key's proof of possession signs (errata E-75, row 26).
   */
  accountCodeChecksum?: Uint8Array
  protocol?: string
  /** `N_FORCED` as compiled (`constants.n_forced`; 14,400 at launch, shorter on a localnet build). */
  nForced: number
  /** `DELTA_C`: blocks a challenged item waits for its second proof before anyone may expire the challenge (43,200 at launch). */
  deltaC: number
  /** `ALARM_QUEUE_CAP`: in Alarm, queue items stay frozen until this many blocks past their eligibility (43,200 at launch). */
  alarmQueueCap: number
  /** Errata E-52 (pass 14): the window of screened third-party returns; absent on a build before it. */
  returnDelayBlocks?: number
  /** Errata E-51 (pass 14): whether an existing Spending account may be funded from the Reserve; absent on a build before it. */
  accountFunding?: AccountFundingMode
}

/** Errata E-51: `account_funding`, strictness `open` < `signed` < `create_only`. */
export type AccountFundingMode = 'signed' | 'open' | 'create_only'
export const ACCOUNT_FUNDING_MODES: readonly AccountFundingMode[] = ['signed', 'open', 'create_only']
const accountFundingMode = (value: unknown, what: string): AccountFundingMode => {
  if (typeof value !== 'string' || !(ACCOUNT_FUNDING_MODES as readonly string[]).includes(value)) throw new ChainAnswerError(what)
  return value as AccountFundingMode
}

/** `AggVerifierInfo` (freeze 3 v2.4): what an aggregation binding names. A field this node needs and the proxy did not name is absent. */
export type AggVerifierInfo = { address: string; aggVkId?: number; setDigest?: string; verifier?: string; verifierSetDigest?: string }

const hexDigest = (value: unknown, what: string): string => {
  if (!isHex32(value)) throw new ChainAnswerError(what)
  return value
}
const optionalDigest = (value: unknown, what: string): string | undefined => (value === undefined || value === null ? undefined : hexDigest(value, `config ${what}`))

const parseAggVerifier = (value: Record<string, unknown>, what: string): AggVerifierInfo => ({
  address: str(value.address, `config ${what}`),
  ...(value.agg_vk_id !== undefined && value.agg_vk_id !== null ? { aggVkId: u16(value.agg_vk_id, 'config agg_vk_id') } : {}),
  ...(value.set_digest !== undefined && value.set_digest !== null ? { setDigest: optionalDigest(value.set_digest, `${what} set_digest`) } : {}),
  ...(typeof value.verifier === 'string' ? { verifier: value.verifier } : {}),
  ...(value.verifier_set_digest !== undefined && value.verifier_set_digest !== null
    ? { verifierSetDigest: optionalDigest(value.verifier_set_digest, `${what} verifier_set_digest`) } : {}),
})

const secondVkIdsOf = (value: Record<string, unknown>): number[] => {
  const ids = isRecord(value.constants) ? value.constants.second_vk_ids : undefined
  if (ids === undefined) return [...DEFAULT_SECOND_VK_IDS]
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 8 || ids.some(id => !Number.isInteger(id) || id < 0 || id > 0xffff)) throw new ChainAnswerError('config second_vk_ids')
  return ids as number[]
}

/**
 * The verifier a receipt must be at (freeze 3 `verifier_for`, §13.2): for an action, at its `expiry_height`; for a second
 * proof, at the current height. A scheduled switch applies from its activation height on.
 */
export const verifierFor = (config: Pick<HopsConfig, 'verifier' | 'verifierSwitch'>, height: number): string =>
  config.verifierSwitch && height >= config.verifierSwitch.activationHeight ? config.verifierSwitch.verifier : config.verifier

/** The STARK verifier in force for proofs expiring at `height` and its set digest (the proxy's `verifier_set_for`, §13.2). */
export const verifierSetFor = (config: Pick<HopsConfig, 'verifier' | 'verifierSetDigest' | 'verifierSwitch'>, height: number): { verifier: string; setDigest?: string } =>
  config.verifierSwitch && height >= config.verifierSwitch.activationHeight
    ? { verifier: config.verifierSwitch.verifier, ...(config.verifierSwitch.setDigest ? { setDigest: config.verifierSwitch.setDigest } : {}) }
    : { verifier: config.verifier, ...(config.verifierSetDigest ? { setDigest: config.verifierSetDigest } : {}) }

/**
 * The aggregation verifier in force for a batch expiring at `expiry` (errata E-19b, E-27; the proxy's `agg_verifier_for`), or
 * undefined (`AggregationOff`): the applied one if its inner keys were checked against the STARK verifier in force at `expiry`
 * (address and set digest); else, if a switch is pending and `expiry` falls under it, the one the switch carries (possibly
 * none). Between a switch's activation and the migration that settles it, `config.agg_verifier` may still name the old pair,
 * which this rule turns off. A binding that does not name its STARK verifier (before freeze 3 v2.4) is never in force.
 */
export const aggVerifierFor = (config: Pick<HopsConfig, 'verifier' | 'verifierSetDigest' | 'verifierSwitch' | 'aggVerifier'>, expiry: number): AggVerifierInfo | undefined => {
  const inForce = verifierSetFor(config, expiry)
  const applied = config.aggVerifier
  if (applied && applied.verifier !== undefined && applied.verifierSetDigest !== undefined && inForce.setDigest !== undefined &&
      applied.verifier === inForce.verifier && applied.verifierSetDigest === inForce.setDigest) return applied
  const pending = config.verifierSwitch
  return pending && expiry >= pending.activationHeight ? pending.aggVerifier : undefined
}

/** One of `config.constants` (compiled into the proxy; a localnet-fast build shortens the windows). */
const constant = (value: Record<string, unknown>, name: string, fallback: number): number =>
  isRecord(value.constants) && value.constants[name] !== undefined ? u64(value.constants[name], `config ${name}`) : fallback

export const parseConfig = (value: unknown): HopsConfig => {
  if (!isRecord(value)) throw new ChainAnswerError('config')
  const challenge = isRecord(value.challenge) ? value.challenge : undefined
  // ConfigResponse: `verifier: { verifier, set_digest }`.
  const verifier = isRecord(value.verifier) ? value.verifier.verifier : undefined
  const verifierSetDigest = isRecord(value.verifier) ? value.verifier.set_digest : undefined
  const refused = value.refused_recipients ?? []
  if (!Array.isArray(refused) || refused.length > 64 || refused.some(item => typeof item !== 'string')) throw new ChainAnswerError('config refused_recipients')
  return {
    deploymentId: hex32(value.deployment_id, 'config deployment_id'),
    feePolicyVersion: u64(value.fee_policy_version, 'config fee_policy_version'),
    withdrawFeeBps: u64(value.withdraw_fee_bps, 'config withdraw_fee_bps'),
    protocolFeeBps: u64(value.protocol_fee_bps, 'config protocol_fee_bps'),
    l1Profile: u64(value.l1_profile, 'config l1_profile'),
    ownFundsFastPath: bool(value.own_funds_fast_path, 'config own_funds_fast_path'),
    maxExpiryDelta: u64(value.max_expiry_delta, 'config max_expiry_delta'),
    verifier: str(verifier, 'config verifier'),
    ...(verifierSetDigest !== undefined && verifierSetDigest !== null ? { verifierSetDigest: hexDigest(verifierSetDigest, 'config verifier set_digest') } : {}),
    secondVkIds: secondVkIdsOf(value),
    ...(isRecord(value.verifier_switch) ? { verifierSwitch: {
      verifier: str(value.verifier_switch.verifier, 'config verifier switch'),
      ...(value.verifier_switch.set_digest !== undefined && value.verifier_switch.set_digest !== null
        ? { setDigest: optionalDigest(value.verifier_switch.set_digest, 'verifier switch set_digest') } : {}),
      activationHeight: u64(value.verifier_switch.activation_height, 'config verifier switch height'),
      ...(isRecord(value.verifier_switch.agg_verifier) ? { aggVerifier: parseAggVerifier(value.verifier_switch.agg_verifier, 'verifier switch agg verifier') } : {}),
    } } : {}),
    ...(isRecord(value.agg_verifier) ? { aggVerifier: parseAggVerifier(value.agg_verifier, 'agg verifier') } : {}),
    ...(isRecord(value.previous_verifier) ? { previousVerifier: {
      verifier: str(value.previous_verifier.verifier, 'config previous_verifier'),
      ...(value.previous_verifier.set_digest !== undefined && value.previous_verifier.set_digest !== null
        ? { setDigest: optionalDigest(value.previous_verifier.set_digest, 'previous_verifier set_digest') } : {}),
      untilHeight: u64(value.previous_verifier.until_height, 'config previous_verifier until_height'),
    } } : {}),
    ...(isRecord(value.pending_agg_verifier) ? { pendingAggVerifier: {
      ...parseAggVerifier(value.pending_agg_verifier, 'pending agg verifier'),
      activationHeight: u64(value.pending_agg_verifier.activation_height, 'config pending_agg_verifier activation_height'),
    } } : {}),
    refusedRecipients: refused as string[],
    ...(challenge && challenge.bond !== undefined ? { challengeBond: coin(challenge.bond, 'config challenge bond') } : {}),
    ...(value.account_creation_fee !== undefined ? { accountCreationFee: coin(value.account_creation_fee, 'config account creation fee') } : {}),
    ...(value.account_code_checksum !== undefined && value.account_code_checksum !== null
      ? { accountCodeChecksum: hex32(value.account_code_checksum, 'config account_code_checksum') } : {}),
    ...(typeof value.protocol === 'string' ? { protocol: value.protocol } : {}),
    nForced: constant(value, 'n_forced', 14_400),
    deltaC: constant(value, 'delta_c', 43_200),
    alarmQueueCap: constant(value, 'alarm_queue_cap', 43_200),
    ...(value.return_delay_blocks !== undefined && value.return_delay_blocks !== null ? { returnDelayBlocks: u64(value.return_delay_blocks, 'config return_delay_blocks') } : {}),
    ...(value.account_funding !== undefined && value.account_funding !== null ? { accountFunding: accountFundingMode(value.account_funding, 'config account_funding') } : {}),
  }
}

/**
 * Every verifier contract the proxy's configuration names (lower-case): the STARK verifier in force, a scheduled switch's and the
 * aggregation verifier it carries, the one a settled switch replaced (`previous_verifier`), the applied aggregation verifier, one
 * scheduled (`pending_agg_verifier`), and the STARK verifiers their keys were checked against. A `verify` of one of them beside an
 * account's call leaves the transaction readable (shieldSenders.ts callsOfTx). CR-7: the replaced verifier and the scheduled
 * aggregation verifier were missing, so after a switch and a restart the recent calls that verified at the old one were unreadable.
 */
export const verifierContractsOf = (config: HopsConfig): string[] => {
  const named = [config.verifier, config.verifierSwitch?.verifier, config.verifierSwitch?.aggVerifier?.address, config.verifierSwitch?.aggVerifier?.verifier,
    config.previousVerifier?.verifier, config.aggVerifier?.address, config.aggVerifier?.verifier, config.pendingAggVerifier?.address,
    config.pendingAggVerifier?.verifier]
  return [...new Set(named.flatMap(address => (typeof address === 'string' && address ? [address.toLowerCase()] : [])))]
}

/** `mode {}` (§6.3): Alarm, the Bunker flags, the emergency exit and the deposit switches. */
export type HopsMode = {
  alarmActive: boolean
  bunkerP: boolean
  bunkerK: boolean
  /** The height Bunker-K started (errata E-35: the crank holds what was queued up to it); absent without Bunker-K. */
  bunkerKHeight?: number
  aggregationOff: boolean
  emergencyExitOpen: boolean
  /** New deposits and third-party returns are refused now (Alarm, Bunker-P, a guardian or mimir pause, the emergency exit). */
  depositsOpen: boolean
  /** E-2 as the contract states it (`new_accounts_paused`); absent on a build that does not say. */
  newAccountsPaused?: boolean
  /** The hourly deposit cap (node mimir `deposit_cap`, 0 = none) and the deposits counted in the current window, as `deposit_status` says them. */
  depositCap?: number
  depositsInWindow?: number
  /** Node mimir `strict_screening` as `deposit_status` states it. */
  strictScreening?: boolean
  /**
   * Errata E-132 (release C): the coins whose own solvency Alarm runs (`solvency_alarms`, in denomination order, among at most
   * `MAX_LISTED_SOLVENCY_ALARMS` coin records the proxy read): such a coin's deposits and third-party returns are refused while
   * `depositsOpen` says true. `solvencyAlarmsTruncated`: the proxy left records unread, so a coin not listed may still be in its own Alarm
   * (`lane { denom }` answers for one coin, `coinAlarmed`). Absent on release B, which has no coin Alarm (its solvency Alarm is the contract's).
   */
  solvencyAlarms?: SolvencyAlarm[]
  solvencyAlarmsTruncated?: boolean
}

/** Errata E-132: a coin's own solvency Alarm as `mode {}` and `deposit_status {}` list it (`until` > the answer's height). */
export type SolvencyAlarm = { denom: string; until: number; activations: number }

/** Errata E-132 (7): the proxy reads at most this many coin records for the answers (the denomination table's size, `MAX_DENOMS`). */
export const MAX_LISTED_SOLVENCY_ALARMS = 64

const parseSolvencyAlarms = (value: unknown): SolvencyAlarm[] => {
  if (!Array.isArray(value) || value.length > MAX_LISTED_SOLVENCY_ALARMS) throw new ChainAnswerError('mode solvency_alarms')
  return value.map(entry => {
    if (!isRecord(entry)) throw new ChainAnswerError('mode solvency_alarms')
    const activations = u64(entry.activations, 'mode solvency_alarms activations')
    if (activations > 255) throw new ChainAnswerError('mode solvency_alarms activations')
    return { denom: str(entry.denom, 'mode solvency_alarms denom'), until: u64(entry.until, 'mode solvency_alarms until'), activations }
  })
}

export const parseMode = (value: unknown): HopsMode => {
  if (!isRecord(value)) throw new ChainAnswerError('mode')
  const present = (field: unknown) => field !== null && field !== undefined
  // WP-C's ModeResponse keeps the flags in `mode` (ModeState) beside `alarm_active`, `emergency_exit_open`, `deposit_status`
  // and (E-2) `new_accounts_paused`.
  const state = isRecord(value.mode) ? value.mode : value
  const deposit = isRecord(value.deposit_status) ? value.deposit_status : undefined
  return {
    alarmActive: bool(value.alarm_active, 'mode alarm_active'),
    bunkerP: present(state.bunker_p),
    bunkerK: present(state.bunker_k),
    ...(isRecord(state.bunker_k) && state.bunker_k.height !== undefined ? { bunkerKHeight: u64(state.bunker_k.height, 'mode bunker_k height') } : {}),
    aggregationOff: present(state.aggregation_off),
    emergencyExitOpen: bool(value.emergency_exit_open, 'mode emergency_exit_open'),
    depositsOpen: deposit ? bool(deposit.open, 'mode deposit_status.open') : bool(value.deposits_open, 'mode deposits_open'),
    ...(typeof value.new_accounts_paused === 'boolean' ? { newAccountsPaused: value.new_accounts_paused } : {}),
    ...(deposit && deposit.deposit_cap !== undefined && deposit.deposit_cap !== null ? { depositCap: u64(deposit.deposit_cap, 'mode deposit_status.deposit_cap') } : {}),
    ...(deposit && deposit.deposits_in_window !== undefined && deposit.deposits_in_window !== null
      ? { depositsInWindow: u64(deposit.deposits_in_window, 'mode deposit_status.deposits_in_window') } : {}),
    ...(deposit && typeof deposit.strict_screening === 'boolean' ? { strictScreening: deposit.strict_screening } : {}),
    // E-132 (6), (7): `mode {}` carries the list itself and in its `deposit_status` (the same reading); release B's answer has neither.
    ...(present(value.solvency_alarms ?? deposit?.solvency_alarms)
      ? { solvencyAlarms: parseSolvencyAlarms(value.solvency_alarms ?? deposit?.solvency_alarms) } : {}),
    ...(present(value.solvency_alarms_truncated ?? deposit?.solvency_alarms_truncated)
      ? { solvencyAlarmsTruncated: bool(value.solvency_alarms_truncated ?? deposit?.solvency_alarms_truncated, 'mode solvency_alarms_truncated') } : {}),
  }
}

/** `denom {denom}` (§6.4, §6.6.1): what a return precheck needs of a denomination's configuration. */
export type DenomConfig = { denom: string; enabled: boolean; minDeposit: bigint; ceiling: bigint }

export const parseDenomConfig = (answer: unknown): DenomConfig => {
  // DenomResponse wraps the configuration: `{ config: DenomConfig, pending }`.
  const value = isRecord(answer) && isRecord(answer.config) ? answer.config : answer
  if (!isRecord(value)) throw new ChainAnswerError('denom')
  return {
    denom: str(value.denom, 'denom'), enabled: bool(value.enabled, 'denom enabled'),
    minDeposit: uint128(value.min_deposit ?? '0', 'denom min_deposit'), ceiling: uint128(value.ceiling ?? '0', 'denom ceiling'),
  }
}

/** `dest_mask` passed to FAST (§6.3): 2 in Bunker-K (rescue only), 3 otherwise. */
export const destMaskOf = (mode: HopsMode): number => (mode.bunkerK ? 2 : 3)

/**
 * E-2 (binding erratum): the node switch "pause new private accounts" pauses only the creation of new Spending accounts
 * and new deposits from addresses never seen before; it never touches existing notes, returns, withdrawals or exits.
 * Its mimir key is `pause_registrations` (freeze 3: K's name with the E-2 meaning; the `mode` query reports it as
 * `new_accounts_paused`).
 */
export const PAUSE_NEW_ACCOUNTS_KEY: typeof MIMIR_KEYS[number] = 'pause_registrations'

export type NodeMimir = {
  pauseNewAccounts: boolean
  strictScreening: boolean
  pauseDeposits: boolean
  depositCap: number
  incidentMode: boolean
  /**
   * Every applied key, as the contract answers it. Errata E-89's `deposit_delay` and `return_delay` are read from `admission_config` instead
   * (`node_deposit_delay_blocks`, `node_return_delay_blocks`, null while the nodes follow the DAO); this list reports such a key with the
   * proxy's reserved `FOLLOW_DAO` value, never 0, which is a wait of 0 blocks in force.
   */
  values: Record<string, number>
}

/** The keys the node acts on: their values must read, or the reading fails (a gate must never open on a value it could not read). */
const ACTED_ON_MIMIR_KEYS = new Set(['pause_deposits', 'strict_screening', 'deposit_cap', 'pause_registrations', 'incident_mode'])

/**
 * `node_mimir {}`: `{ values: [{ key, value }] }`, 0 for a switch never set. A key the node does not act on (E-89's delay keys, a later key)
 * with a value it cannot read (none, or beyond a safe integer) is left out, so that a proxy's new key never stops the node's reading.
 */
export const parseNodeMimir = (value: unknown): NodeMimir => {
  if (!isRecord(value) || !Array.isArray(value.values)) throw new ChainAnswerError('node mimir')
  const values: Record<string, number> = {}
  for (const entry of value.values) {
    if (!isRecord(entry) || typeof entry.key !== 'string' || !/^[a-z_]{1,64}$/.test(entry.key)) throw new ChainAnswerError('node mimir')
    if (!ACTED_ON_MIMIR_KEYS.has(entry.key) && !(typeof entry.value === 'number' && Number.isSafeInteger(entry.value) && entry.value >= 0)) continue
    values[entry.key] = u64(entry.value, 'node mimir value')
  }
  return {
    pauseNewAccounts: (values[PAUSE_NEW_ACCOUNTS_KEY] ?? 0) === 1,
    strictScreening: (values.strict_screening ?? 0) === 1,
    pauseDeposits: (values.pause_deposits ?? 0) === 1,
    depositCap: values.deposit_cap ?? 0,
    incidentMode: (values.incident_mode ?? 0) === 1,
    values,
  }
}

/** A registry node (today's `node {address}` and `nodes {}`, without the secp256k1 key the Strict build replaced). */
export type NodeInfo = {
  operator: string
  active: boolean
  standby: boolean
  relayers: Array<{ address: string; linked: boolean }>
  endpoint: string
  lastActiveHeight: number
  /** Errata E-75, review proxy-3: what a churn's exits go by: the height it joined the set, its own bond (without delegations) and its registration. */
  activeSince?: number
  bond?: { denom: string; amount: bigint }
  registeredHeight?: number
  /**
   * The chain's own `ready` at the height read (release B and C answer it; on release C errata E-115 leaves the blocks of a quiet stretch
   * out of it, which `lastActiveHeight` alone cannot show): churnHold.ts counts a member it calls ready as one the churn may keep.
   */
  ready?: boolean
}

export const parseNodeInfo = (value: unknown): NodeInfo => {
  if (!isRecord(value) || !Array.isArray(value.relayers)) throw new ChainAnswerError('node')
  return {
    operator: str(value.operator, 'node operator'),
    active: bool(value.active, 'node active'),
    standby: value.standby === true,
    relayers: value.relayers.map(relayer => {
      if (!isRecord(relayer)) throw new ChainAnswerError('node relayer')
      return { address: str(relayer.address, 'node relayer'), linked: bool(relayer.linked, 'node relayer linked') }
    }),
    endpoint: str(value.endpoint, 'node endpoint'),
    lastActiveHeight: u64(value.last_active_height ?? 0, 'node last active height'),
    ...(typeof value.active_since === 'number' ? { activeSince: value.active_since } : {}),
    ...(isRecord(value.bond) && typeof value.bond.denom === 'string' && typeof value.bond.amount === 'string' && /^[0-9]{1,39}$/.test(value.bond.amount)
      ? { bond: { denom: value.bond.denom, amount: BigInt(value.bond.amount) } } : {}),
    ...(typeof value.registered_height === 'number' ? { registeredHeight: value.registered_height } : {}),
    ...(typeof value.ready === 'boolean' ? { ready: value.ready } : {}),
  }
}

/** One standing order of an account (`standing_orders {account}`, §6.6.6): what a return by this order must carry and how often it may run. */
export type StandingOrder = { orderId: number; minAmounts: Array<{ denom: string; amount: bigint }>; maxReturns: number; used: number; expiryHeight: number }

export const parseStandingOrders = (answer: unknown): StandingOrder[] => {
  // WP-C's StandingOrdersResponse: `{ orders: [StandingOrder] }`.
  if (!isRecord(answer) || !Array.isArray(answer.orders)) throw new ChainAnswerError('standing_orders')
  return answer.orders.map(order => {
    if (!isRecord(order) || !Array.isArray(order.min_amounts)) throw new ChainAnswerError('standing order')
    return {
      orderId: u64(order.order_id, 'standing order order_id'),
      minAmounts: order.min_amounts.map(min => {
        if (!isRecord(min)) throw new ChainAnswerError('standing order min_amounts')
        return { denom: str(min.denom, 'standing order min_amounts'), amount: uint128(min.amount, 'standing order min_amounts') }
      }),
      maxReturns: u64(order.max_returns, 'standing order max_returns'),
      used: u64(order.used, 'standing order used'),
      expiryHeight: u64(order.expiry_height, 'standing order expiry_height'),
    }
  })
}

/** `node_keys {operator}` (§6.7). */
export type NodeKeys = { attestVk: Uint8Array; operatorVk: Uint8Array; opNonce: number; lastHeartbeat: number }

export const parseNodeKeys = (answer: unknown): NodeKeys => {
  // WP-C's NodeKeysResponse wraps the keys: `{ operator, keys: { attest_vk, operator_vk, op_nonce, last_heartbeat }, strikes, challenges_today }`.
  const value = isRecord(answer) && isRecord(answer.keys) ? answer.keys : answer
  if (!isRecord(value) || !isHex48(value.operator_vk)) throw new ChainAnswerError('node keys')
  return {
    attestVk: hex32(value.attest_vk, 'node keys attest_vk'),
    operatorVk: fromHex(value.operator_vk as string),
    opNonce: u64(value.op_nonce, 'node keys op_nonce'),
    lastHeartbeat: u64(value.last_heartbeat ?? 0, 'node keys last_heartbeat'),
  }
}

/**
 * FU-N5, errata E-86: a re-key waiting in `pending_changes {account}` (a `policy_update` of the safe key whose one operation is
 * `set_full_key`). Its key is the account's full key from `effectiveHeight` on, before anyone applies it, as the proxy's
 * `full_vk_in_force` counts it. Other pending changes (policy operations) are no re-key and are left out.
 */
export type PendingRekey = { id: number; fullVk: Uint8Array; effectiveHeight: number }

export const parsePendingRekeys = (answer: unknown): PendingRekey[] => {
  // WP-C's PendingChangesResponse: `{ pending: [{ id, ops, created, effective_height }] }`.
  if (!isRecord(answer) || !Array.isArray(answer.pending)) throw new ChainAnswerError('pending_changes')
  const rekeys: PendingRekey[] = []
  for (const change of answer.pending) {
    if (!isRecord(change) || !Array.isArray(change.ops)) throw new ChainAnswerError('pending change')
    const id = u64(change.id, 'pending change id')
    const effectiveHeight = u64(change.effective_height, 'pending change effective_height')
    const [op] = change.ops
    // A re-key is always alone in its change (E-86).
    if (change.ops.length !== 1 || !isRecord(op) || Object.keys(op).length !== 1 || !isRecord(op.set_full_key)) continue
    rekeys.push({ id, fullVk: hex32(op.set_full_key.full_vk, 'pending change full_vk'), effectiveHeight })
  }
  return rekeys.sort((left, right) => left.id - right.id)
}

/** The account's full key in force at `height` (the proxy's `full_vk_in_force`): the last due re-key in id order, else the key on record. */
export const fullKeyInForce = (fullVk: Uint8Array, rekeys: readonly PendingRekey[], height: number): Uint8Array => {
  let key = fullVk
  for (const rekey of [...rekeys].sort((left, right) => left.id - right.id)) if (rekey.effectiveHeight <= height) key = rekey.fullVk
  return key
}

/**
 * G7 review 3: a change waiting in `pending_changes {account}` that can remove, replace or change the THORChain rule (`allow.thor`) of the
 * account's owner policy: `disable_owner_policy`, `enable_owner_policy`, an `add_allow` or `remove_allow` of the owner policy's `thor`
 * entry, or an operation of a shape this node does not read. The proxy applies a due change before the account's next message
 * (`load_account`, `apply_due`), but the `account {}` answer is the stored record, which still shows the policy before it. Changes of a
 * delegation, of the owner policy's buckets, bank or contract entries or relayer fee, the loosen delay, the Bunker opt-out and re-keys
 * leave that rule as it is and are not listed.
 */
export type PendingOwnerPolicyChange = { id: number; effectiveHeight: number }

/** The operations that never touch the owner policy's presence or its `thor` rule (hops-proxy `apply_op`, `policy::apply_to_policy`). */
const OWNER_THOR_UNTOUCHED = new Set(['set_bucket', 'remove_bucket', 'set_max_relayer_fee', 'add_delegation', 'set_delegation_expiry',
  'set_can_return', 'revoke_delegation', 'freeze_agents', 'set_loosen_delay', 'set_bunker_opt_out', 'set_full_key'])

const touchesOwnerThor = (op: unknown): boolean => {
  if (!isRecord(op) || Object.keys(op).length !== 1) return true
  const [kind] = Object.keys(op)
  if (kind === 'add_allow' || kind === 'remove_allow') {
    const detail = op[kind]
    if (!isRecord(detail) || !isRecord(detail.target) || !isRecord(detail.entry)) return true
    const [target, ...moreTargets] = Object.keys(detail.target)
    if (moreTargets.length || (target !== 'owner' && target !== 'delegation')) return true
    if (target === 'delegation') return false
    const [entry, ...moreEntries] = Object.keys(detail.entry)
    return moreEntries.length > 0 || (entry !== 'bank' && entry !== 'wasm')
  }
  return !OWNER_THOR_UNTOUCHED.has(kind)
}

export const parsePendingOwnerPolicyChanges = (answer: unknown): PendingOwnerPolicyChange[] => {
  if (!isRecord(answer) || !Array.isArray(answer.pending)) throw new ChainAnswerError('pending_changes')
  const changes: PendingOwnerPolicyChange[] = []
  for (const change of answer.pending) {
    if (!isRecord(change) || !Array.isArray(change.ops)) throw new ChainAnswerError('pending change')
    const id = u64(change.id, 'pending change id')
    const effectiveHeight = u64(change.effective_height, 'pending change effective_height')
    if (change.ops.some(touchesOwnerThor)) changes.push({ id, effectiveHeight })
  }
  return changes.sort((left, right) => left.id - right.id)
}

/**
 * G7 review 3: the owner policy's `thor` rule as the proxy holds it in every block up to `throughHeight` (the last height a relayed call can
 * land at, its expiry), from the stored record's rule and the waiting changes: undefined (no rule this node can rely on) once any change
 * that can touch it comes due by then, whatever the change would set.
 */
export const ownerPolicyThorThrough = (thor: string | undefined, changes: readonly PendingOwnerPolicyChange[], throughHeight: number): string | undefined =>
  changes.some(change => change.effectiveHeight <= throughHeight) ? undefined : thor

/** `account {address}` (§6.6.6). */
export type AccountRecord = {
  fullVk: Uint8Array
  safeVk: Uint8Array
  slotRoot: Uint8Array
  slotCount: number
  slotGeneration: number
  slotsUsed: number
  destCommit: Uint8Array
  nonce: number
  created: number
  /** Errata E-51: the consent nonce of the account's fundings (0 at creation); absent on a build before pass 14. */
  fundingNonce?: number
  /**
   * G7 review 2: what the account's owner policy allows of THORChain actions (`owner_policy.policy.allow.thor`: `deny`, `swap_to_self`,
   * `to_self`); absent without an owner policy, or in a shape the node does not read (then nothing that needs one is relayed).
   */
  ownerPolicyThor?: string
}

export const parseAccount = (answer: unknown): AccountRecord => {
  // WP-C's AccountResponse: `{ address, account: AccountRecord }`.
  const value = isRecord(answer) && isRecord(answer.account) ? answer.account : answer
  if (!isRecord(value)) throw new ChainAnswerError('account')
  return {
    fullVk: hex32(value.full_vk, 'account full_vk'),
    safeVk: hex32(value.safe_vk, 'account safe_vk'),
    slotRoot: hex32(value.slot_root, 'account slot_root'),
    slotCount: u64(value.slot_count, 'account slot_count'),
    slotGeneration: u64(value.slot_generation ?? 0, 'account slot_generation'),
    slotsUsed: u64(value.slots_used ?? 0, 'account slots_used'),
    destCommit: hex32(value.dest_commit, 'account dest_commit'),
    nonce: u64(value.nonce, 'account nonce'),
    created: u64(value.created ?? 0, 'account created'),
    ...(value.funding_nonce !== undefined && value.funding_nonce !== null ? { fundingNonce: u64(value.funding_nonce, 'account funding_nonce') } : {}),
    ...ownerPolicyThorOf(value.owner_policy),
  }
}

/** The `allow.thor` of an owner policy as the proxy writes it (`PolicyState { policy: Policy { allow: Allow { thor } } }`); nothing for another shape. */
const ownerPolicyThorOf = (state: unknown): { ownerPolicyThor?: string } => {
  const thor = isRecord(state) && isRecord(state.policy) && isRecord(state.policy.allow) ? state.policy.allow.thor : undefined
  return typeof thor === 'string' && /^[a-z_]{1,32}$/.test(thor) ? { ownerPolicyThor: thor } : {}
}

/** `QueueItem` (§6.4) with its `Watch` (§11). */
export type QueueItem = {
  id: number
  /** Its place in the denomination's queue: the `queue` query pages by it. */
  seq: number
  denom: string
  recipient: string
  amount: bigint
  /** The protocol fee kept from the item (paid with its last instalment): `amount - fee` goes to the recipient. */
  fee: bigint
  paid: bigint
  /** The epoch (600 blocks) of its last instalment, and what it was paid in that epoch. */
  lastEpoch: number
  paidInEpoch: bigint
  relayer?: string
  created: number
  eligible: number
  source: { kind: 'fast'; stmt: number; nfA: string; nfB?: string; hc: string } | { kind: 'slow'; nf: string; hd: string }
  watch?: { stmtId: number; piDigest: string; proven: boolean; challenge?: { by: string; node: boolean; at: number } }
  auditOnly: boolean
  /**
   * Errata E-24 (freeze 3 v2.3): a refused instalment parked the item (its recipient could not be credited); the crank's walk
   * skips it until `queue_redirect_home` sends it home (or `queue_audit_release` pays an audit-only one).
   */
  parked: boolean
  /** E-24: the instalment in flight in the current `queue_release` (0 between cranks). */
  lastInstalment: bigint
}

export const parseQueueItem = (value: unknown): QueueItem => {
  if (!isRecord(value) || !isRecord(value.source)) throw new ChainAnswerError('queue item')
  const sourceKind = Object.keys(value.source)[0]
  const sourceBody = (value.source as Record<string, unknown>)[sourceKind]
  if (!isRecord(sourceBody)) throw new ChainAnswerError('queue item source')
  const source: QueueItem['source'] = sourceKind === 'fast'
    ? { kind: 'fast', stmt: u64(sourceBody.stmt, 'queue fast stmt'), nfA: str(sourceBody.nf_a, 'queue nf_a'),
      ...(sourceBody.nf_b ? { nfB: str(sourceBody.nf_b, 'queue nf_b') } : {}), hc: str(sourceBody.hc, 'queue hc') }
    : sourceKind === 'slow'
      ? { kind: 'slow', nf: str(sourceBody.nf, 'queue slow nf'), hd: str(sourceBody.hd, 'queue slow hd') }
      : (() => { throw new ChainAnswerError('queue item source') })()
  let watch: QueueItem['watch']
  if (isRecord(value.watch)) {
    const challenge = isRecord(value.watch.challenge) ? value.watch.challenge : undefined
    watch = {
      stmtId: u64(value.watch.stmt_id, 'watch stmt_id'),
      piDigest: str(value.watch.pi_digest, 'watch pi_digest'),
      proven: bool(value.watch.proven, 'watch proven'),
      ...(challenge ? { challenge: { by: str(challenge.by, 'challenge by'), node: bool(challenge.node, 'challenge node'), at: u64(challenge.at, 'challenge at') } } : {}),
    }
    if (!isHex32(watch.piDigest)) throw new ChainAnswerError('watch pi_digest')
  }
  return {
    id: u64(value.id, 'queue id'),
    seq: u64(value.seq ?? value.id, 'queue seq'),
    denom: str(value.denom, 'queue denom'),
    recipient: str(value.recipient, 'queue recipient'),
    amount: uint128(value.amount, 'queue amount'),
    fee: uint128(value.fee ?? '0', 'queue fee'),
    paid: uint128(value.paid ?? '0', 'queue paid'),
    lastEpoch: u64(value.last_epoch ?? 0, 'queue last epoch'),
    paidInEpoch: uint128(value.paid_in_epoch ?? '0', 'queue paid in epoch'),
    ...(typeof value.relayer === 'string' ? { relayer: value.relayer } : {}),
    created: u64(value.created, 'queue created'),
    eligible: u64(value.eligible, 'queue eligible'),
    source,
    ...(watch ? { watch } : {}),
    auditOnly: value.audit_only === true,
    // E-24: both omitted when zero / false.
    parked: value.parked === undefined || value.parked === null ? false : bool(value.parked, 'queue parked'),
    lastInstalment: uint128(value.last_instalment ?? '0', 'queue last instalment'),
  }
}

/** `EPOCH_BLOCKS`: a queue item is paid at most its instalment cap per epoch (§6.4). */
export const EPOCH_BLOCKS = 600

/**
 * Whether `queue_release` would pay this item now (§6.4 as the proxy implements it): eligible, something left to pay, not
 * audit-only, not parked (E-24), not under an unanswered challenge, not frozen by Alarm, not in the hold at the entry into Bunker-K
 * (E-35, `lanes::bunker_k_hold`: queued at or before the entry, until the later of its eligibility and the entry plus the cap). Whether
 * the denomination's rate leaves room is the contract's (an item can still get nothing in this call).
 */
export const releasable = (item: QueueItem, now: number, alarmActive: boolean, alarmQueueCap: number, bunkerKHeight?: number): boolean =>
  now >= item.eligible && item.paid < item.amount - item.fee && !item.auditOnly && !item.parked &&
  !(item.watch?.challenge && !item.watch.proven) && !(alarmActive && now < item.eligible + alarmQueueCap) &&
  !(bunkerKHeight !== undefined && item.created <= bunkerKHeight && now < Math.max(item.eligible, bunkerKHeight) + alarmQueueCap)

/** `lane {denom}` (§6.4): the effective watch threshold, Alarm, and when the queue's crank last ran. */
export type LaneInfo = { denom: string; watch: bigint; alarmActive: boolean; queueLast: number; queueLevel: bigint; queuedOutflow: bigint }

export const parseLane = (value: unknown): LaneInfo => {
  if (!isRecord(value) || !isRecord(value.effective) || !isRecord(value.state)) throw new ChainAnswerError('lane')
  return {
    denom: str(value.denom, 'lane denom'),
    watch: uint128(value.effective.watch, 'lane watch'),
    alarmActive: bool(value.effective.alarm_active, 'lane alarm'),
    queueLast: u64(value.state.queue_last, 'lane queue_last'),
    queueLevel: uint128(value.state.queue_level, 'lane queue_level'),
    queuedOutflow: uint128(value.queued_outflow, 'lane queued outflow'),
  }
}

/** The nullifier a queue item's second proof is keyed by (`GET /second-proof/{nullifier}`): `nf_a` of a FAST item, `nf` of a SLOW one. */
export const itemNullifier = (item: QueueItem): string => (item.source.kind === 'fast' ? item.source.nfA : item.source.nf)

/** `SlowRecord` (§6.6.3), as `slows {}` lists them with their nullifier. */
export type SlowRecord = {
  nf: string
  v: string
  hd: string
  recipient: string
  denom: string
  amount: bigint
  created: number
  release: number
  slowClass: number
  piDigest?: string
}

export const parseSlow = (value: unknown): SlowRecord => {
  if (!isRecord(value)) throw new ChainAnswerError('slow')
  // WP-C's SlowsResponse lists `{ nf, request: SlowRecord }`.
  const inner = isRecord(value.request) ? value.request : isRecord(value.record) ? value.record : undefined
  const record = inner ? { ...inner, nf: value.nf ?? inner.nf } : value
  if (!isHex32(record.nf) || !isHex32(record.v) || !isHex32(record.hd)) throw new ChainAnswerError('slow')
  return {
    nf: record.nf as string, v: record.v as string, hd: record.hd as string,
    recipient: str(record.recipient, 'slow recipient'), denom: str(record.denom, 'slow denom'), amount: uint128(record.amount, 'slow amount'),
    created: u64(record.created, 'slow created'), release: u64(record.release, 'slow release'), slowClass: u64(record.slow_class, 'slow class'),
    ...(isHex32(record.pi_digest) ? { piDigest: record.pi_digest as string } : {}),
  }
}

/** `NullifierRecord` (§4.7). */
export type NullifierRecord = { height: number; kind: number; child?: number }

export const parseNullifier = (answer: unknown): NullifierRecord => {
  // WP-C's NullifierResponse: `{ nf, record: NullifierRecord }`.
  const value = isRecord(answer) && isRecord(answer.record) ? answer.record : answer
  if (!isRecord(value)) throw new ChainAnswerError('nullifier')
  return { height: u64(value.height, 'nullifier height'), kind: u64(value.kind, 'nullifier kind'), ...(optionalU64(value.child, 'nullifier child') !== undefined ? { child: optionalU64(value.child, 'nullifier child') } : {}) }
}

/**
 * A pending admission entry in today's shape (v2/node/contract.ts), for today's reject voter: a third-party return is today's
 * `shield` (its source is the Spending account; errata E-52: a screened return names the node whose leaf came with it, an
 * unattested one none), `cm` the commitment (a SHA-256 value here, not today's field element). A deposit always names its node.
 */
export const parsePendingForVotes = (value: unknown): PendingDeposit => {
  const entry = parsePending(value)
  const record = value as Record<string, unknown>
  if (!isHex32(record.cm) || !['waiting', 'ready', 'paused'].includes(record.status as string) || !Array.isArray(record.votes)) throw new ChainAnswerError('pending entry')
  const node = record.node === null || record.node === undefined ? null : str(record.node, 'pending node')
  if (entry.kind === 'deposit' && node === null) throw new ChainAnswerError('pending entry')
  return {
    id: entry.id, kind: entry.kind === 'return' ? 'shield' : 'deposit', commitment: record.cm as string,
    amount: { denom: entry.denom, amount: entry.amount.toString() }, source: entry.source, node, deposit_height: entry.height,
    release_height: u64(record.release_height, 'pending release height'), status: record.status as PendingDeposit['status'],
    votes: record.votes.map(vote => {
      if (!isRecord(vote) || typeof vote.reason !== 'string' || typeof vote.active !== 'boolean') throw new ChainAnswerError('pending vote')
      return { operator: str(vote.operator, 'pending vote operator'), reason: vote.reason, active: vote.active }
    }),
  }
}

/** A pending admission entry (`PendingDepositResponse`, §6.6.1): a deposit or a third-party return in the admission window. */
export type PendingEntry = {
  id: number; kind: 'deposit' | 'return'; inner: string; denom: string; amount: bigint; source: string; height: number
  /** `release_height`: when the entry is due for `admit_deposits` (absent where the answer has none). */
  release?: number
}

export const parsePending = (value: unknown): PendingEntry => {
  if (!isRecord(value) || (value.kind !== 'deposit' && value.kind !== 'return') || !isHex32(value.inner)) throw new ChainAnswerError('pending entry')
  const amount = coin(value.amount, 'pending amount')
  return {
    id: u64(value.id, 'pending id'),
    kind: value.kind,
    inner: value.inner,
    denom: amount.denom,
    amount: BigInt(amount.amount),
    source: str(value.source, 'pending source'),
    height: u64(value.deposit_height, 'pending height'),
    ...(optionalU64(value.release_height, 'pending release height') !== undefined ? { release: optionalU64(value.release_height, 'pending release height')! } : {}),
  }
}
