import { fromBase64, fromHex32, isRecord, toBase64, toHex } from '../primitives/bytes'
import { addr32, denom32, H } from '../primitives/hash'
import { CE } from '../primitives/ce'
import { SLH_DSA_SHA2_128S } from '../primitives/slhdsa'
import {
  ACTION_FUND, ACTION_MERGE, ACTION_SLOW, ACTION_WITHDRAW, ChainContext, ctxDigest, fast1Words, fast2Words, fundPayload, mergePayload,
  piBytes, piDigest, slow1Words, slowPayload, withdrawPayload,
} from './proofs'
import { STMT_FAST1, STMT_FAST2, STMT_SLOW1, StatementId, ZERO32 } from './notes'
import { encodePolicy, Policy } from './signed'
import {
  address, binary, bool, coin, coins, denom, empty, FieldSpec, hex32, hex48, integer, list, option, Parser, positiveUint128, refine, SchemaError,
  sortedStrings, string, struct, tagged, u16, u32, u64, uint128, unit,
} from './schema'

/**
 * The proxy's execute messages as the node relays and sends them (spec §6.6, the sender rule §6.5, the relay API §8.3; WP-C's
 * freeze 3 v2.5). Each variant has a strict schema; `parseExecuteMsg` returns its canonical form (privacy rule N3) and what
 * the node needs to precheck it: the statement and public inputs of a ZK action, its nullifiers, its relayer binding and
 * expiry.
 *
 * Errata E-20 and E-20a (verification receipts): a proof never goes to the proxy. A relay transaction carries the verifier's
 * `verify { vk_id, public_inputs, proof, consumer: <proxy> }` first, which stores a one-time receipt, then the proxy's
 * message, which carries neither the proof nor a hash of it; the proxy builds the public inputs itself and consumes the
 * receipt. A client hands the node the proof inside the relay request (`parseRelayMessage`), and the node builds both.
 */

/** Bytes of one transaction (§8.3: every relay fits one transaction of at most 1,000,000 bytes). */
export const MAX_TX_BYTES = 1_000_000
/** A P-128U proof of the largest statement as an envelope, with room (§5.6: about 685 KB at P-128U-EF3). */
export const MAX_PROOF_BYTES = 960_000
const SIGNATURE_128S = binary({ exactBytes: SLH_DSA_SHA2_128S.sigBytes })
const PUBLIC_INPUTS = binary({ minBytes: 4 * 61, maxBytes: 4 * 71 })
/** A §5.8 envelope (base64), as a relay request and the verifier's `verify` carry it. */
export const PROOF = binary({ minBytes: 7, maxBytes: MAX_PROOF_BYTES })
const MAX_CALLS = 16
const MAX_CALL_MESSAGE_BYTES = 65_536
const MAX_MEMO_BYTES = 250
const MAX_POLICY_LIST = 16

const nodeAuth = struct([['signed_height', u64], ['signature', SIGNATURE_128S]])
/**
 * Freeze 3's `MimirKey`: the node mimir keys (`pause_registrations` is E-2's "pause new private accounts"). Errata E-89 (release C) adds
 * the nodes' entry waits `deposit_delay` (new deposits) and `return_delay` (third-party returns: money other addresses paid onto a Spending
 * or pay-in account, a private swap's pay-in included). Unlike the other keys these can loosen as well as tighten: a value in force
 * replaces the DAO's window of its kind in either direction (0 is "at once", 7,200 about 12 h); while no value is in force the DAO's
 * window applies, so a proxy starts exactly as before. Incident mode stays on top, and own money never waits (I5).
 */
export const MIMIR_KEYS = ['pause_deposits', 'strict_screening', 'deposit_cap', 'pause_registrations', 'incident_mode', 'deposit_delay', 'return_delay'] as const
export type MimirKeyName = typeof MIMIR_KEYS[number]
const mimirKey = unit(...MIMIR_KEYS)
/** Node mimir `deposit_cap`: at most this many deposits and third-party returns per 600 blocks. */
export const MAX_MIMIR_DEPOSIT_CAP = 10_000
/** Errata E-89: a node entry wait is at most the DAO's own bound of a window (`MAX_ADMISSION_DELAY_BLOCKS`, 14,400 blocks, about a day). */
export const MAX_MIMIR_DELAY_BLOCKS = 14_400
/**
 * Errata E-89: the vote value that gives a delay key back to the DAO (the key leaves force; the DAO's window applies again), and what
 * `node_mimir {}` reports for a delay key not in force: the proxy's `FOLLOW_DAO` (hops-proxy `node_mimir.rs`, `u32::MAX`), outside the
 * range of waits and exact in a JavaScript number. `hops-cli mimir-vote --value dao` sends it; `--value none` is something else: it
 * withdraws this operator's vote only.
 */
export const MIMIR_DELAY_FOLLOW_DAO = 4_294_967_295
/** Errata E-89: the two keys whose value is a wait in blocks. */
export const MIMIR_DELAY_KEYS: ReadonlyArray<MimirKeyName> = ['deposit_delay', 'return_delay']
export const isMimirDelayKey = (key: string): boolean => MIMIR_DELAY_KEYS.includes(key as MimirKeyName)
/**
 * The values the proxy takes for a key (`MimirKey::valid`): a switch 0 or 1, the cap 0 to 10,000, a wait 0 to 14,400 blocks or
 * `MIMIR_DELAY_FOLLOW_DAO`.
 */
export const mimirValueValid = (key: string, value: number): boolean => {
  if (!Number.isSafeInteger(value) || value < 0) return false
  if (key === 'deposit_cap') return value <= MAX_MIMIR_DEPOSIT_CAP
  if (isMimirDelayKey(key)) return value <= MAX_MIMIR_DELAY_BLOCKS || value === MIMIR_DELAY_FOLLOW_DAO
  return (MIMIR_KEYS as readonly string[]).includes(key) && value <= 1
}
const operatorAuth = struct([['nonce', u64], ['expiry_height', u64], ['signature', binary({ exactBytes: 16_224 })]])

/** Today's `FeeDiscount { target: DiscountTarget, bps }` with `DiscountTarget::{Contract(String), CodeId(u64), Denom(String)}`. */
const feeDiscount = struct([['target', tagged({ contract: address, code_id: u64, denom })], ['bps', integer(1_000)]])
const feeAuthorization = struct([
  ['policy_version', u64],
  ['protocol_fee_bps', integer(1_000)],
  ['protocol_fees', coins(16), 'omit_none'],
  ['fee_discounts', list(feeDiscount, 0, 64), 'omit_empty'],
])

/**
 * `ThorchainAsset`. Errata E-98 (release C): `synth` (a synth, `BTC/BTC`, the bank coin `btc/btc`), absent read as false and written
 * absent when false, as the proxy's `skip_serializing_if = "is_false"` does: a native or secured asset relays to release B unchanged
 * (its `deny_unknown_fields` refuses the field), and a synth only to a proxy that knows it.
 */
// NODE STEP 3: a symbol as long as the proxy takes one (calls.rs `valid_thor_component`, 128) in THORNode's own characters (common/symbol.go):
// a token whose contract address is long (64 hex digits and its ticker) is a coin like any other; 64 refused it before the proxy saw it.
const asset = struct([['chain', string(16, /^[A-Z0-9]{1,16}$/)], ['symbol', string(128, /^[A-Za-z0-9._-]{1,128}$/)],
  ['ticker', string(32, /^[A-Za-z0-9._-]{1,32}$/)], ['secured', bool], ['synth', bool, 'omit_false']])
/** `ThorAllow` (CE 0, 1, 2): errata E-99 (release C) adds `to_self`, every THORChain action whose value ends at the account. */
const thorAllow = unit('deny', 'swap_to_self', 'to_self')
const call = tagged({
  bank_send: struct([['to_address', address], ['amount', coins(16, 1)]]),
  wasm_execute: struct([['contract_addr', address], ['msg', binary({ maxBytes: MAX_CALL_MESSAGE_BYTES })], ['funds', coins(16)]]),
  thorchain_deposit: struct([['denom', denom], ['asset', asset], ['amount', uint128], ['memo', string(MAX_MEMO_BYTES, /^[\x20-\x7e]+$/)]]),
})
const calls = list(call, 1, MAX_CALLS)

const bucket = struct([['denom', denom], ['capacity', uint128], ['refill_per_block', uint128]])
const sortedBuckets: Parser = refine(list(bucket, 0, MAX_POLICY_LIST), (parsed, path) => {
  for (let index = 1; index < parsed.length; index++) {
    if (Buffer.compare(Buffer.from(parsed[index - 1].denom as string), Buffer.from(parsed[index].denom as string)) >= 0) {
      throw new SchemaError(path, 'buckets must be sorted by denomination and unique')
    }
  }
})
const wasmAllow = struct([['contract', address], ['variants', sortedStrings(string(64, /^[a-z0-9_]{1,64}$/), MAX_POLICY_LIST)],
  ['max_funds', coins(MAX_POLICY_LIST)], ['class', unit('send', 'trade')]])
const sortedWasm: Parser = refine(list(wasmAllow, 0, MAX_POLICY_LIST), (parsed, path) => {
  for (let index = 1; index < parsed.length; index++) {
    if (Buffer.compare(Buffer.from(parsed[index - 1].contract as string), Buffer.from(parsed[index].contract as string)) >= 0) {
      throw new SchemaError(path, 'wasm entries must be sorted by contract and unique')
    }
  }
})
export const policy = struct([
  ['send', sortedBuckets], ['trade', sortedBuckets],
  ['allow', struct([['bank', sortedStrings(address, MAX_POLICY_LIST)], ['wasm', sortedWasm], ['thor', thorAllow]])],
  ['max_relayer_fee', option(coin)],
])
/** `PolicyTarget::{Owner {}, Delegation { id }}`. */
const target = tagged({ owner: empty, delegation: struct([['id', u32]]) })
/** `AllowEntry::{Bank { address }, Wasm(WasmAllow), Thor { thor }}`. */
const entry = tagged({ bank: struct([['address', address]]), wasm: wasmAllow, thor: struct([['thor', thorAllow]]) })
const policyOp = tagged({
  enable_owner_policy: struct([['policy', policy]]),
  disable_owner_policy: empty,
  set_bucket: struct([['target', target], ['class', unit('send', 'trade')], ['bucket', bucket]]),
  remove_bucket: struct([['target', target], ['class', unit('send', 'trade')], ['denom', denom]]),
  add_allow: struct([['target', target], ['entry', entry]]),
  remove_allow: struct([['target', target], ['entry', entry]]),
  set_max_relayer_fee: struct([['target', target], ['fee', option(coin)]]),
  add_delegation: struct([['agent_vk', hex32], ['policy', policy], ['expiry_height', u64], ['can_return', bool]]),
  set_delegation_expiry: struct([['delegation_id', u32], ['expiry_height', u64]]),
  set_can_return: struct([['delegation_id', u32], ['can_return', bool]]),
  revoke_delegation: struct([['delegation_id', u32]]),
  freeze_agents: empty,
  set_loosen_delay: struct([['blocks', u64]]),
  set_bunker_opt_out: struct([['opt_out', bool]]),
  // Errata E-86 (release C, D-18): the re-key, a new full key so that a lost device key never strands a position. Release B's proxy refuses
  // it as an unknown variant; the node takes it, so that a release C proxy gets it without a new node build.
  set_full_key: struct([['full_vk', hex32]]),
})

/**
 * Errata E-75 (finding 01 of Rujira's review; freeze 3 v2.10): `pop_safe`, the safe key's proof of possession, an SLH-DSA-128s
 * signature by `safe_vk` over spec §7.2 row 26 in `create_account.params` (`accountCreateDigest`) and row 26f in `fund.create`, which names the
 * fund's nullifiers (`accountCreateFundDigest`, errata E-77 (2)). Required: the proxy refuses a creation without it.
 */
const createAccountParams = struct([
  ['full_vk', hex32], ['safe_vk', hex32], ['slot_root', hex32], ['slot_count', u32], ['dest_commit', hex32],
  ['policy', option(policy)], ['loosen_delay', u64], ['pop_safe', SIGNATURE_128S],
])
const keyKind = unit('full', 'safe')
const destination = unit('home', 'rescue')
const ownerOpening = struct([['a', hex32], ['g', hex32], ['v', hex32], ['rules', hex32], ['hd', hex32], ['rd', hex32], ['nk', hex32], ['hsalt', hex32]])
const noteOpening = struct([['index', u64], ['rho', hex32], ['denom', denom], ['amount', uint128]])
const slotReturn = struct([['k', u32], ['inner', hex32], ['path', list(hex32, 10, 10)], ['coin', coin]])
const returnAuth = tagged({
  signed: struct([['key', keyKind], ['signature', SIGNATURE_128S]]),
  standing_order: struct([['order_id', u32]]),
  agent: struct([['delegation_id', u32], ['delegation_nonce', u64], ['signature', SIGNATURE_128S]]),
})
const nodeAttestation = struct([
  ['node', address], ['expiry_height', u64],
  ['root', tagged({
    registered: struct([['root', hex32]]),
    inline: struct([['root', hex32], ['issue_height', u64], ['count', integer(65_536, 1)], ['signature', SIGNATURE_128S]]),
  })],
  ['leaf_index', u32], ['path', list(hex32, 0, 16)],
])
const nullifiers = (min: number, max: number) => list(hex32, min, max)
/**
 * Errata E-29 (freeze 3 v2.3): in Bunker-K, `queue_redirect_home` and a veto `home` prove where the payout may go: the owner
 * opening and the openings of the notes of the payout's nullifiers (a FAST item: `nf_a`, then `nf_b`; a SLOW request: its
 * `nf`), and the rescue address if one is set. Outside Bunker-K the proxy does not read it.
 */
const destinationProof = struct([['opening', ownerOpening], ['notes', list(noteOpening, 1, 2)], ['rescue', option(address)]])

/** The ZK actions' fields (§6.6.3), the same in a single message and a batch (`*Fields`, §6.6.11): no proof (E-20a). */
const WITHDRAW_FIELDS: ReadonlyArray<FieldSpec> = [
  ['nullifiers', nullifiers(1, 2)], ['root', hex32], ['cm_out', hex32], ['hc', hex32],
  ['recipient', address], ['denom', denom], ['amount', positiveUint128], ['home_only', bool],
  ['relayer', option(address)], ['fee_authorization', option(feeAuthorization)], ['expiry_height', u64],
]
/**
 * Errata E-51 (pass 14): the account owner's consent to a funding of its existing account (`fund` without `create`, a `slow_request` to a
 * registered account): `{ nonce, key, signature }`, the full or safe key over row 25 (signed.ts `fundConsentDigest`); omitted when absent.
 */
const fundConsent = struct([['nonce', u64], ['key', keyKind], ['signature', SIGNATURE_128S]])
const FUND_FIELDS: ReadonlyArray<FieldSpec> = [
  ['nullifiers', nullifiers(1, 2)], ['root', hex32], ['cm_out', hex32], ['hc', hex32],
  ['account', address], ['denom', denom], ['amount', positiveUint128], ['create', option(createAccountParams)],
  ['relayer', option(address)], ['expiry_height', u64], ['consent', option(fundConsent), 'omit_none'],
]
const MERGE_FIELDS: ReadonlyArray<FieldSpec> = [
  ['nullifiers', nullifiers(2, 2)], ['root', hex32], ['cm_out', hex32], ['hc', hex32], ['relayer', option(address)],
  ['expiry_height', u64],
]
const SLOW_FIELDS: ReadonlyArray<FieldSpec> = [
  ['nullifier', hex32], ['root', hex32], ['cm_out', hex32], ['recipient', address], ['denom', denom], ['amount', positiveUint128],
  ['v', hex32], ['slow_class', integer(3)], ['hd', hex32], ['relayer', option(address)], ['fee_authorization', option(feeAuthorization)],
  ['expiry_height', u64], ['consent', option(fundConsent), 'omit_none'],
]
const withdrawFields = struct(WITHDRAW_FIELDS)
const fundFields = struct(FUND_FIELDS)
const mergeFields = struct(MERGE_FIELDS)
const slowFields = struct(SLOW_FIELDS)
const batchAction = tagged({ withdraw: withdrawFields, fund: fundFields, merge: mergeFields, slow_request: slowFields })

/** Every `ExecuteMsg` variant the node parses, with its schema. */
export const EXECUTE_SCHEMAS: Readonly<Record<string, Parser>> = {
  deposit: struct([['inner', hex32], ['attestation', nodeAttestation]]),
  // Errata E-52: `kind` serves one queue (deposits or returns); omitted, both.
  admit_deposits: struct([['limit', integer(20, 1)], ['kind', option(unit('deposit', 'return')), 'omit_none']]),
  // Errata E-90 (release C, owner decision X1): a pending return entry that was the account's own money, admitted at once with a node's
  // own-return admission leaf (any sender, nonpayable). Release B and freeze 3 v2.13.1 have no such message (testing/freeze3.ts adds it).
  admit_own_return: struct([['id', u64], ['attestation', nodeAttestation]]),
  reject_pending_deposit: struct([['id', u64], ['reason', string(256)], ['auth', nodeAuth]]),
  cancel_pending_deposit: struct([['id', u64]]),
  header_commit: struct([['commitment', hex32]]),
  header_reveal: struct([['tau', hex32], ['g', hex32], ['v', hex32], ['rules', hex32], ['hd', hex32], ['rd', hex32], ['salt', hex32]]),
  withdraw: withdrawFields,
  fund: fundFields,
  merge: mergeFields,
  slow_request: slowFields,
  slow_release: struct([['nullifier', hex32]]),
  veto: struct([['nullifier', hex32], ['action', tagged({ cancel: empty, home: struct([['home', address], ['hsalt', hex32], ['proof', option(destinationProof)]]) })],
    ['expiry_height', u64], ['signature', SIGNATURE_128S]]),
  queue_release: struct([['denom', denom], ['limit', integer(30, 1)]]),
  queue_redirect_home: struct([['id', u64], ['home', address], ['salt', hex32], ['proof', option(destinationProof)]]),
  challenge: struct([['id', u64], ['node_auth', option(nodeAuth)]]),
  prove_second: struct([['id', u64], ['public_inputs', PUBLIC_INPUTS]]),
  expire_challenge: struct([['id', u64]]),
  queue_audit_release: struct([['id', u64], ['opening', ownerOpening], ['spent', list(noteOpening, 1, 2)], ['change', noteOpening],
    ['ancestry', list(noteOpening, 0, 32)]]),
  /** Errata E-9: the audit-only lineage message (any sender, every mode, proof-free); WP-C's draft name and fields. */
  lineage_audit: struct([['opening', ownerOpening], ['notes', list(noteOpening, 1, 32)], ['ancestry', list(noteOpening, 0, 32)]]),
  /**
   * Errata E-67 (freeze 3 v2.8): any sender, every mode; starts the forced-lane clock and is the sender's authorization of exits that pay
   * it (in Normal and Alarm `exit_reveal` pays an address only if that address locked each exited note, or sends the reveal itself).
   * `to` records nothing any more (echoed in the event); `hsalt`, sent by the owner's rescue wallet, pins each nullifier to rescue (the
   * rescue pin: a reveal to home is refused from the next block on).
   */
  exit_lock: struct([['nullifiers', nullifiers(1, 64)], ['to', option(destination)], ['hsalt', option(hex32)]]),
  exit_reveal: struct([['to', destination], ['address', address], ['opening', ownerOpening], ['notes', list(noteOpening, 1, 32)],
    ['ancestry', list(noteOpening, 0, 32)]]),
  finalize_holdback: struct([['denom', denom]]),
  claim_holdback: struct([['address', address], ['denom', denom]]),
  create_account: struct([['params', createAccountParams]]),
  account_call: struct([['account', address], ['nonce', u64], ['key', keyKind], ['calls', calls], ['relayer_fee', option(coin)],
    ['fee_authorization', option(feeAuthorization)], ['expiry_height', u64], ['signature', SIGNATURE_128S]]),
  return: struct([['account', address], ['nonce', u64], ['slots', list(slotReturn, 1, 4)], ['attestation', option(nodeAttestation)],
    ['auth', returnAuth], ['expiry_height', u64]]),
  set_standing_order: struct([['account', address], ['nonce', u64], ['key', keyKind], ['order_id', u32], ['min_amounts', coins(16)],
    ['max_returns', u32], ['order_expiry_height', u64], ['expiry_height', u64], ['signature', SIGNATURE_128S]]),
  revoke_standing_order: struct([['account', address], ['nonce', u64], ['key', keyKind], ['order_id', u32], ['expiry_height', u64],
    ['signature', SIGNATURE_128S]]),
  refresh_slots: struct([['account', address], ['nonce', u64], ['slot_root', hex32], ['slot_count', u32], ['expiry_height', u64],
    ['signature', SIGNATURE_128S]]),
  policy_update: struct([['account', address], ['nonce', u64], ['key', keyKind], ['ops', list(policyOp, 1, 16)], ['expiry_height', u64],
    ['signature', SIGNATURE_128S]]),
  policy_veto: struct([['account', address], ['nonce', u64], ['key', keyKind], ['pending_id', u32], ['expiry_height', u64],
    ['signature', SIGNATURE_128S]]),
  apply_pending: struct([['account', address]]),
  sweep_home_request: struct([['account', address], ['nonce', u64], ['key', keyKind], ['expiry_height', u64], ['signature', SIGNATURE_128S]]),
  sweep_home: struct([['account', address], ['nonce', u64], ['key', keyKind], ['to', destination], ['address', address], ['other', hex32],
    ['hsalt', hex32], ['dest_salt', hex32], ['expiry_height', u64], ['signature', SIGNATURE_128S]]),
  agent_execute: struct([['account', address], ['delegation_id', u32], ['nonce', u64], ['calls', calls], ['relayer_fee', option(coin)],
    ['fee_authorization', option(feeAuthorization)], ['expiry_height', u64], ['signature', SIGNATURE_128S]]),
  agent_revoke_self: struct([['account', address], ['delegation_id', u32], ['nonce', u64], ['expiry_height', u64], ['signature', SIGNATURE_128S]]),
  check_solvency: struct([['denom', denom]]),
  submit_batch: struct([['actions', list(batchAction, 1, 256)], ['expiry_height', u64]]),
  node: tagged({
    heartbeat: struct([['auth', nodeAuth]]),
    alarm_vote: struct([['on', bool], ['auth', nodeAuth]]),
    attest_root: struct([['root', hex32], ['issue_height', u64], ['count', integer(65_536, 1)], ['signature', SIGNATURE_128S]]),
    mimir_vote: struct([['key', mimirKey], ['value', option(u64)], ['op', operatorAuth]]),
    mimir_tally: struct([['key', mimirKey]]),
    churn: empty,
    register: struct([['attest_vk', hex32], ['operator_vk', hex48], ['relayers', list(address, 0, 16)], ['endpoint', string(256)],
      ['pop_attest', SIGNATURE_128S], ['pop_operator', binary({ exactBytes: 16_224 })]]),
    update: struct([['attest_vk', option(hex32)], ['operator_vk', option(hex48)], ['relayers', option(list(address, 0, 16))],
      ['endpoint', option(string(256))], ['pop_attest', option(SIGNATURE_128S)], ['pop_operator', option(binary({ exactBytes: 16_224 }))], ['op', operatorAuth]]),
    set_operator: struct([['operator', option(address)]]),
    bond: empty,
    unbond: struct([['op', operatorAuth]]),
    claim: struct([['op', operatorAuth]]),
    rebond: struct([['op', operatorAuth]]),
    // Errata E-79 (freeze 3 v2.13): the cold key's payout, from any sender; anyone's claim for an `operator` that has set one, `{}` still means the sender.
    set_payout: struct([['operator', address], ['payout', address], ['op', operatorAuth]]),
    claim_rewards: struct([['operator', option(address)]]),
  }),
}

/**
 * Messages a client may hand to `POST /relay` (§8.3, the sender rule §6.5): actions a node submits on a user's behalf,
 * and the "anyone" messages a user may prefer not to send from a public account. Never: `deposit` (the depositor's own
 * coins), the node's own messages (heartbeats, votes, challenges, attestation roots, batches, cranks), canary claims (the
 * claimant is the sender) and anything only the DAO, the guardian or an account contract sends.
 */
export const RELAYABLE = new Set([
  'withdraw', 'fund', 'merge', 'slow_request', 'create_account', 'account_call', 'return', 'set_standing_order', 'revoke_standing_order',
  'refresh_slots', 'policy_update', 'policy_veto', 'agent_execute', 'agent_revoke_self', 'sweep_home_request', 'sweep_home',
  'exit_lock', 'exit_reveal', 'lineage_audit', 'header_commit', 'header_reveal', 'veto', 'slow_release', 'queue_redirect_home',
  'queue_audit_release', 'prove_second', 'apply_pending',
])

/** The ZK actions: they carry a user proof the node verifies before it pays gas. */
export const ZK_ACTIONS = new Set(['withdraw', 'fund', 'merge', 'slow_request'])
/** Messages whose relay request carries a proof (the ZK actions and `prove_second`): the node sends it in `verify`. */
export const PROOF_CARRYING = new Set([...ZK_ACTIONS, 'prove_second'])

/** Messages that move no note value and only ever create new state (E-2: "pause new private accounts" refuses these). */
export const NEW_ACCOUNT_ACTIONS = new Set(['create_account'])

export type ParsedExecuteMsg = {
  /** The variant (`withdraw`, `node`, ...). */
  variant: string
  /** The canonical form of the whole message, `{ variant: body }`. */
  canonical: Record<string, unknown>
  body: Record<string, unknown>
}

/** Strict parse of one `ExecuteMsg`; throws `SchemaError` with the path of the first problem. */
export const parseExecuteMsg = (value: unknown, path = 'msg'): ParsedExecuteMsg => {
  const parsed = tagged(EXECUTE_SCHEMAS)(value, path)
  const [variant] = Object.keys(parsed)
  return { variant, canonical: parsed, body: parsed[variant] as Record<string, unknown> }
}

/** One message of a relay request: the proxy's message (v2.1) and, for a proof-carrying one, the proof the client attached. */
export type RelayMessage = { message: ParsedExecuteMsg; proof?: Uint8Array }

/**
 * Strict parse of one message of a relay request (§8.3 with E-20a). A ZK action and `prove_second` carry their proof (the
 * §5.8 envelope, base64) as `proof`, as before receipts; the node moves it into the verifier's `verify` and relays the
 * proxy's message without it. Every other message is the proxy's message as it is.
 */
export const parseRelayMessage = (value: unknown, path = 'msg'): RelayMessage => {
  if (isRecord(value) && Object.keys(value).length === 1) {
    const [variant] = Object.keys(value)
    const body = value[variant]
    if (PROOF_CARRYING.has(variant) && isRecord(body)) {
      const { proof, ...fields } = body
      const envelope = PROOF(proof, `${path}.${variant}.proof`)
      return { message: parseExecuteMsg({ [variant]: fields }, path), proof: fromBase64(envelope) }
    }
  }
  return { message: parseExecuteMsg(value, path) }
}

/** The relay request's form of a message: the proxy's message with its proof (what a client sends, `parseRelayMessage` reads). */
export const relayFormOf = (message: Record<string, unknown>, proof: Uint8Array): Record<string, unknown> => {
  const [variant] = Object.keys(message)
  return { [variant]: { ...(message[variant] as Record<string, unknown>), proof: toBase64(proof) } }
}

/** The stark verifier's messages (§6.12 with E-20): `verify` with the consumer that may use its receipt. */
export const VERIFIER_SCHEMAS: Readonly<Record<string, Parser>> = {
  verify: struct([['vk_id', u16], ['public_inputs', PUBLIC_INPUTS], ['proof', PROOF], ['consumer', option(address)]]),
  consume_receipt: struct([['receipt_id', hex32]]),
  prune_receipts: struct([['limit', integer(100, 1)]]),
}
/** The aggregation verifier's messages (§10 with E-20). */
export const AGG_VERIFIER_SCHEMAS: Readonly<Record<string, Parser>> = {
  verify: struct([['agg_vk_id', u16], ['batch_digest', hex32], ['proof', binary({ minBytes: 7, maxBytes: MAX_PROOF_BYTES })], ['consumer', option(address)]]),
  consume_receipt: struct([['receipt_id', hex32]]),
  prune_receipts: struct([['limit', integer(100, 1)]]),
}

/** `verify { vk_id, public_inputs, proof, consumer }` (E-20): on success the verifier keeps a receipt the consumer uses once. */
export const verifyMessage = (vkId: number, publicInputs: Uint8Array, proof: Uint8Array, consumer: string): Record<string, unknown> =>
  ({ verify: { vk_id: vkId, public_inputs: toBase64(publicInputs), proof: toBase64(proof), consumer } })

/** The aggregation verifier's `verify { agg_vk_id, batch_digest, proof, consumer }` (E-20). */
export const aggVerifyMessage = (aggVkId: number, batchDigest: Uint8Array, proof: Uint8Array, consumer: string): Record<string, unknown> =>
  ({ verify: { agg_vk_id: aggVkId, batch_digest: toHex(batchDigest), proof: toBase64(proof), consumer } })

/** The canonical bytes the node broadcasts (N3): compact JSON of the canonical form. */
export const canonicalJson = (message: ParsedExecuteMsg): string => JSON.stringify(message.canonical)

/** The relayer a ZK action binds (`None` → undefined). */
export const boundRelayer = (message: ParsedExecuteMsg): string | undefined =>
  typeof message.body.relayer === 'string' ? message.body.relayer : undefined

export const expiryOf = (message: ParsedExecuteMsg): number | undefined =>
  typeof message.body.expiry_height === 'number' ? message.body.expiry_height : undefined

/** Every nullifier a message would spend or lock (ZK actions, exit locks; exit reveals spend notes by opening). */
export const nullifiersOf = (message: ParsedExecuteMsg): string[] => {
  if (Array.isArray(message.body.nullifiers)) return message.body.nullifiers as string[]
  if (message.variant === 'slow_request' && typeof message.body.nullifier === 'string') return [message.body.nullifier]
  return []
}

/** The salt of `fund { create }`: `H("hops/v1/account-salt", deployment_id ‖ … ‖ u64(loosen_delay))` (§3.10). */
export const accountSaltOf = (deploymentId: Uint8Array, params: Record<string, unknown>): Uint8Array => {
  const policyDigest = params.policy ? H('hops/v1/policy', encodePolicy(new CE(), params.policy as unknown as Policy)) : ZERO32
  return H('hops/v1/account-salt', new CE().b32(deploymentId).b32(fromHex32(params.full_vk as string)).b32(fromHex32(params.safe_vk as string))
    .b32(fromHex32(params.slot_root as string)).u32(params.slot_count as number).b32(fromHex32(params.dest_commit as string)).b32(policyDigest)
    .u64(params.loosen_delay as number))
}

export type ZkStatement = {
  stmtId: StatementId
  /** The public inputs as `pi_bytes` (4 bytes per word), exactly as the proxy builds them and `verify` must carry them. */
  publicInputs: Uint8Array
  piDigest: Uint8Array
}

/** Errata E-71 (1): the nonce of the funding consent a `fund` or `slow_request` carries, if any (its payload then names it). */
const consentNonceOf = (body: Record<string, unknown>): number | undefined => {
  const consent = body.consent as { nonce?: number } | null | undefined
  return consent == null ? undefined : consent.nonce as number
}

/**
 * The statement and public inputs of a ZK action (§6.6.3 step 7), built from the message, the deployment, the fee
 * context and `dest_mask` exactly as the contract builds them (the receipt it consumes is keyed by them, E-20a). Undefined
 * for any other message.
 */
export const zkStatementOf = (message: ParsedExecuteMsg, chain: ChainContext): ZkStatement | undefined => {
  const body = message.body
  const relayer = boundRelayer(message) ?? ''
  const expiry = body.expiry_height as number
  const bytes = (key: string) => fromHex32(body[key] as string)
  let stmtId: StatementId
  let words: number[]
  if (message.variant === 'withdraw' || message.variant === 'fund') {
    const nfs = (body.nullifiers as string[]).map(fromHex32)
    const amount = BigInt(body.amount as string)
    const isWithdraw = message.variant === 'withdraw'
    const recipient = (isWithdraw ? body.recipient : body.account) as string
    const homeOnly = isWithdraw ? body.home_only === true : false
    const payload = isWithdraw
      ? withdrawPayload(recipient, body.denom as string, amount, homeOnly, chain.fees)
      : fundPayload(recipient, body.denom as string, amount, body.create ? accountSaltOf(chain.deployment.deploymentId, body.create as Record<string, unknown>) : undefined,
        consentNonceOf(body))
    stmtId = nfs.length === 1 ? STMT_FAST1 : STMT_FAST2
    const ctx = ctxDigest(chain.deployment, isWithdraw ? ACTION_WITHDRAW : ACTION_FUND, stmtId, payload, relayer, expiry)
    words = stmtId === STMT_FAST1
      ? fast1Words({ root: bytes('root'), nf: nfs[0], cmOut: bytes('cm_out'), amount, denom32: denom32(body.denom as string),
        recipient32: addr32(recipient), destMask: chain.destMask, homeOnly, hc: bytes('hc'), ctx })
      : fast2Words({ root: bytes('root'), nfA: nfs[0], nfB: nfs[1], cmOut: bytes('cm_out'), amount, assetPublic: true,
        denom32: denom32(body.denom as string), recipient32: addr32(recipient), destMask: chain.destMask, homeOnly, hc: bytes('hc'), ctx })
  } else if (message.variant === 'merge') {
    const nfs = (body.nullifiers as string[]).map(fromHex32)
    stmtId = STMT_FAST2
    const ctx = ctxDigest(chain.deployment, ACTION_MERGE, stmtId, mergePayload(), relayer, expiry)
    words = fast2Words({ root: bytes('root'), nfA: nfs[0], nfB: nfs[1], cmOut: bytes('cm_out'), amount: 0n, assetPublic: false,
      denom32: ZERO32, recipient32: ZERO32, destMask: 0, homeOnly: false, hc: bytes('hc'), ctx })
  } else if (message.variant === 'slow_request') {
    stmtId = STMT_SLOW1
    const amount = BigInt(body.amount as string)
    const payload = slowPayload(body.recipient as string, body.denom as string, amount, body.slow_class as number, chain.fees, consentNonceOf(body))
    const ctx = ctxDigest(chain.deployment, ACTION_SLOW, stmtId, payload, relayer, expiry)
    words = slow1Words({ root: bytes('root'), nf: bytes('nullifier'), cmOut: bytes('cm_out'), amount, denom32: denom32(body.denom as string),
      v: bytes('v'), slowClass: body.slow_class as number, hd: bytes('hd'), ctx })
  } else {
    return undefined
  }
  const publicInputs = piBytes(words)
  return { stmtId, publicInputs, piDigest: piDigest(stmtId, publicInputs) }
}

