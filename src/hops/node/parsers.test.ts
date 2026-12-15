import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { MIMIR_DELAY_FOLLOW_DAO, parseExecuteMsg } from '../protocol/messages'
import { attestDeposit, parseDepositRequest, parseReturnRequest } from './attest'
import {
  aggVerifierFor, ChainAnswerError, destMaskOf, itemNullifier, parseAccount, parseConfig, parseDenomConfig, parseMode, parseNodeKeys, parseNodeMimir, parseNullifier,
  parsePending, parsePendingForVotes, parseQueueItem, parseSlow, verifierFor, verifierSetFor,
} from './chainTypes'
import { parseAdmissionConfig } from '../../v2/node/contract'
import { denomConfigOf, validNativeDenom } from './chain'
import { accountFundingOf, admissionWindows } from './monitor'
import { secondProofVkId } from '../protocol/proofs'
import { slotTotals } from './ownFunds'
import { contractErrorOf, createsAccount, metricKindOf, parseRelayRequest, refusalKindOf } from './relay'
import { createSponsorship } from './sponsorship'
import { parseWatchtowerOwner } from './watchtower'
import { address } from '../testing/harness'

// The node's readings of WP-C's answers (freeze 3; the full shapes are checked in protocol/freeze3.test.ts), the request
// parsers of the API, and the E-2 classification.

test('config, mode and node mimir in WP-C\'s shapes; E-2 from new_accounts_paused, or pause_registrations', () => {
  const base = {
    protocol: 'HOPS Strict v1', deployment_id: 'ab'.repeat(32), chain_id_at_instantiation: 'thorchain-1', verifier: { verifier: address(1), set_digest: 'cd'.repeat(32) },
    l1_profile: 1, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_policy_version: 3, own_funds_fast_path: true, max_expiry_delta: 600,
    account_creation_fee: { denom: 'rune', amount: '1000000' }, challenge: { bond: { denom: 'rune', amount: '10000000000' } }, constants: { n_forced: 14_400 },
    extra_field_of_a_later_version: 1,
  }
  const config = parseConfig(base)
  assert.deepEqual([config.verifier, config.feePolicyVersion, config.nForced, config.accountCreationFee], [address(1), 3, 14_400, { denom: 'rune', amount: '1000000' }])
  // E-15: the second-proof keys (the proxy's, else 258, 516, 770); §13.2: the verifier a receipt must be at.
  assert.deepEqual(config.secondVkIds, [258, 516, 770])
  assert.equal(secondProofVkId(2, config.secondVkIds), 0x0204)
  const switching = parseConfig({ ...base, constants: { n_forced: 40, second_vk_ids: [258, 514, 770] },
    verifier_switch: { verifier: address(2), set_digest: 'ef'.repeat(32), activation_height: 5_000 }, agg_verifier: { address: address(3), set_digest: '00'.repeat(32), agg_vk_id: 3 } })
  assert.equal(secondProofVkId(2, switching.secondVkIds), 0x0202)
  assert.deepEqual([verifierFor(switching, 4_999), verifierFor(switching, 5_000), verifierFor(config, 9_999_999), switching.aggVerifier],
    [address(1), address(2), address(1), { address: address(3), aggVkId: 3, setDigest: '00'.repeat(32) }])
  // E-19a: the aggregation key is the proxy's; a proxy that names none (before v2.1) cannot be batched for.
  assert.deepEqual(parseConfig({ ...base, agg_verifier: { address: address(3), set_digest: '00'.repeat(32) } }).aggVerifier, { address: address(3), setDigest: '00'.repeat(32) })
  // E-24: the module accounts the proxy refuses as recipients (none before v2.3).
  assert.deepEqual([config.refusedRecipients, parseConfig({ ...base, refused_recipients: [address(9)] }).refusedRecipients], [[], [address(9)]])
  assert.throws(() => parseConfig({ ...base, refused_recipients: 'x' }), ChainAnswerError)
  assert.equal(config.verifierSetDigest, 'cd'.repeat(32))
  assert.throws(() => parseConfig({ ...base, verifier: { verifier: address(1), set_digest: 'CD'.repeat(32) } }), ChainAnswerError)
  assert.throws(() => parseConfig({ ...base, agg_verifier: { address: address(3), set_digest: '00'.repeat(32), agg_vk_id: 70_000 } }), ChainAnswerError)
  assert.throws(() => parseConfig({ ...base, constants: { second_vk_ids: ['258'] } }), ChainAnswerError)
  assert.throws(() => parseConfig({ deployment_id: 'x' }), ChainAnswerError)
  const mode = parseMode({ mode: { alarm: [], bunker_p: null, bunker_k: { height: 5, cause: 'secp256k1' }, aggregation_off: null }, alarm_active: false,
    emergency_exit_open: false, deposit_status: { open: true }, new_accounts_paused: true })
  assert.deepEqual([mode.bunkerK, mode.bunkerP, mode.newAccountsPaused, destMaskOf(mode)], [true, false, true, 2])
  assert.equal(mode.bunkerKHeight, 5, 'E-35: the hold at the entry into Bunker-K reads the height it started')
  assert.equal(destMaskOf({ ...mode, bunkerK: false }), 3)
  assert.equal(parseNodeMimir({ values: [{ key: 'pause_registrations', value: 1 }] }).pauseNewAccounts, true)
  assert.equal(parseNodeMimir({ values: [{ key: 'pause_new_accounts', value: 1 }] }).pauseNewAccounts, false)
  assert.equal(parseNodeMimir({ values: [{ key: 'pause_deposits', value: 1 }] }).pauseNewAccounts, false)
  assert.throws(() => parseNodeMimir({ values: [{ key: 'Pause', value: 1 }] }), ChainAnswerError)
  // Errata E-89: the delay keys read as they come (FOLLOW_DAO for a key not in force); a key the node does not act on with a value it cannot
  // read is left out, while a switch the node acts on must read.
  const e89Mimir = parseNodeMimir({ values: [{ key: 'pause_deposits', value: 0 }, { key: 'deposit_delay', value: MIMIR_DELAY_FOLLOW_DAO }, { key: 'return_delay', value: 0 },
    { key: 'later_key', value: null }, { key: 'other_key', value: Number.MAX_SAFE_INTEGER + 2 }] })
  assert.deepEqual(e89Mimir.values, { pause_deposits: 0, deposit_delay: MIMIR_DELAY_FOLLOW_DAO, return_delay: 0 })
  assert.throws(() => parseNodeMimir({ values: [{ key: 'pause_deposits', value: null }] }), ChainAnswerError)
  assert.throws(() => parseNodeMimir({ values: [{ key: 'deposit_cap', value: -1 }] }), ChainAnswerError)
})

test('wrapped records of WP-C: node keys, accounts, nullifiers, SLOW requests, queue items, pending entries', () => {
  const keys = parseNodeKeys({ operator: address(2), keys: { attest_vk: '01'.repeat(32), operator_vk: '02'.repeat(48), op_nonce: 4, last_heartbeat: 99 }, strikes: 0, challenges_today: 1 })
  assert.deepEqual([toHex(keys.attestVk), keys.opNonce, keys.lastHeartbeat], ['01'.repeat(32), 4, 99])
  const account = parseAccount({ address: address(3), account: { full_vk: '01'.repeat(32), safe_vk: '02'.repeat(32), slot_root: '03'.repeat(32), slot_count: 1024,
    slot_generation: 0, slots_used: 1, dest_commit: '04'.repeat(32), nonce: 7, loosen_delay: 14_400, owner_policy: null, next_delegation_id: 0, next_pending_id: 0,
    bunker_opt_out: false, sweep_request: null, created: 10 } })
  assert.deepEqual([account.nonce, account.slotCount], [7, 1024])
  assert.deepEqual(parseNullifier({ nf: 'aa'.repeat(32), record: { height: 5, kind: 1, child: 9, sequence: 3, nf2: null } }), { height: 5, kind: 1, child: 9 })
  const slow = parseSlow({ nf: 'aa'.repeat(32), request: { v: 'bb'.repeat(32), hd: 'cc'.repeat(32), recipient: address(4), denom: 'rune', amount: '5', fee: '0',
    relayer: null, cm_out: 'dd'.repeat(32), created: 1, release: 151, slow_class: 1, pi_digest: 'ee'.repeat(32) } })
  assert.deepEqual([slow.nf, slow.release, slow.piDigest], ['aa'.repeat(32), 151, 'ee'.repeat(32)])
  const item = parseQueueItem({ id: 3, denom: 'rune', recipient: address(5), amount: '30', fee: '0', relayer: address(6), paid: '0', created: 1, eligible: 61,
    source: { fast: { stmt: 1, nf_a: 'aa'.repeat(32), nf_b: null, hc: 'bb'.repeat(32) } },
    watch: { stmt_id: 1, pi_digest: 'cc'.repeat(32), challenge: { by: address(7), node: true, bond: null, at: 5 }, proven: false },
    audit_only: false, last_epoch: 0, paid_in_epoch: '0', seq: 3, redirected_home: false })
  assert.deepEqual([itemNullifier(item), item.watch?.challenge?.at, item.relayer, item.parked, item.lastInstalment], ['aa'.repeat(32), 5, address(6), false, 0n])
  // E-24 (freeze 3 v2.3): `parked` and `last_instalment`, both omitted when false / zero.
  const parked = parseQueueItem({ ...JSON.parse(JSON.stringify({ id: 3, denom: 'rune', recipient: address(5), amount: '30', fee: '0', paid: '10', created: 1, eligible: 61,
    audit_only: false, seq: 3 })), source: { slow: { nf: 'ff'.repeat(32), hd: '00'.repeat(32) } }, parked: true, last_instalment: '10' })
  assert.deepEqual([parked.parked, parked.lastInstalment], [true, 10n])
  assert.throws(() => parseQueueItem({ id: 1, denom: 'rune', recipient: 'x', amount: '1', created: 1, eligible: 2, source: { slow: { nf: 'ff'.repeat(32), hd: '00'.repeat(32) } }, parked: 'yes' }), ChainAnswerError)
  assert.equal(itemNullifier(parseQueueItem({ ...JSON.parse(JSON.stringify({ id: 1, denom: 'rune', recipient: 'x', amount: '1', created: 1, eligible: 2 })), source: { slow: { nf: 'ff'.repeat(32), hd: '00'.repeat(32) } } })), 'ff'.repeat(32))
  assert.throws(() => parseQueueItem({ id: 1, denom: 'rune', recipient: 'x', amount: '1', created: 1, eligible: 2, source: { other: {} } }), ChainAnswerError)
  const entry = { id: 1, kind: 'return', inner: 'aa'.repeat(32), cm: 'bb'.repeat(32), amount: { denom: 'rune', amount: '5' }, source: address(8), deposit_height: 9,
    release_height: 609, node: null, status: 'waiting', votes: [] }
  assert.deepEqual([parsePending(entry).kind, parsePending(entry).amount, parsePending(entry).height], ['return', 5n, 9])
  assert.throws(() => parsePending({ ...entry, kind: 'shield' }), ChainAnswerError)
})

test('E-2 classification: only create_account and fund with create are new accounts', () => {
  const fund = (create: unknown) => parseExecuteMsg({ fund: { nullifiers: ['11'.repeat(32)], root: '22'.repeat(32), cm_out: '33'.repeat(32), hc: '44'.repeat(32), account: address(9, 32),
    denom: 'rune', amount: '1', create, relayer: null, expiry_height: 5 } })
  // Freeze 3 v2.10 (errata E-75, finding 01): a creation carries pop_safe, an SLH-DSA-128s signature (7,856 bytes); without it, or of
  // another length, the schema refuses it.
  const params = { full_vk: '01'.repeat(32), safe_vk: '02'.repeat(32), slot_root: '03'.repeat(32), slot_count: 1024, dest_commit: '04'.repeat(32), policy: null, loosen_delay: 14_400,
    pop_safe: Buffer.alloc(7_856, 5).toString('base64') }
  const { pop_safe: _pop, ...withoutPop } = params
  assert.throws(() => fund(withoutPop), /pop_safe/)
  assert.throws(() => fund({ ...params, pop_safe: Buffer.alloc(7_855, 5).toString('base64') }), /pop_safe/)
  assert.equal(createsAccount(fund(params)), true)
  assert.equal(createsAccount(fund(null)), false)
  assert.equal(createsAccount(parseExecuteMsg({ create_account: { params } })), true)
  assert.equal(createsAccount(parseExecuteMsg({ exit_lock: { nullifiers: ['aa'.repeat(32)] } })), false)
})

test('relay requests: exactly msgs (1 to 4), an optional hold { max_blocks } and an optional batch flag; chain errors named, nothing else of their text', () => {
  assert.deepEqual(parseRelayRequest({ msgs: [{}] }), { msgs: [{}], batch: false })
  assert.deepEqual(parseRelayRequest({ msgs: [{}], hold: { max_blocks: 5 }, batch: true }), { msgs: [{}], hold: { maxBlocks: 5 }, batch: true })
  assert.deepEqual(parseRelayRequest({ msgs: [{}], hold: null }), { msgs: [{}], batch: false })
  for (const bad of [{}, { msgs: [] }, { msgs: [1, 2, 3, 4, 5] }, { msgs: [{}], extra: 1 }, { msgs: [{}], hold: { max_blocks: -1 } }, { msgs: [{}], hold: { blocks: 5 } }, { msgs: [{}], batch: 'yes' }]) {
    assert.equal(parseRelayRequest(bad), undefined, JSON.stringify(bad))
  }
  assert.equal(contractErrorOf('failed to execute message; message index: 0: NullifierSpent: the note is spent'), 'NullifierSpent')
  assert.equal(contractErrorOf('failed to execute message; NewAccountsPaused'), 'NewAccountsPaused')
  assert.equal(contractErrorOf('out of gas in location: wasm'), undefined)
  // THORChain's global halt of contracts (mimir HALTWASMGLOBAL, mainnet 10.11.2026): no contract error, the client hears chain_halted
  assert.equal(contractErrorOf('failed to execute message; message index: 0: wasm halted: unauthorized [x/thorchain/manager_wasm_current.go:338]'), undefined)
  assert.equal(refusalKindOf('failed to execute message; message index: 0: wasm halted: unauthorized [x/thorchain/manager_wasm_current.go:338]'), 'chain_halted')
  assert.equal(refusalKindOf('failed to execute message; message index: 0: NullifierSpent: the note is spent'), 'NullifierSpent')
  assert.equal(refusalKindOf('out of gas in location: wasm'), undefined)
  // REVIEW5-node L1: THORNode v3.21's other halts (manager_wasm_current.go checkContractHalt, checkChecksumHalt; handler_wasm_execute_contract.go),
  // as the proxy's own refusal (message index 1: after the verifier's verify), through a sub-message (wasmd returns its error unchanged) or an
  // instantiate's dispatch (wasmd wraps it "dispatch"): every one is chain_halted, and none is a contract error.
  for (const log of [
    'failed to execute message; message index: 0: contract halted: unauthorized [x/thorchain/manager_wasm_current.go:330]',
    'failed to execute message; message index: 1: checksum halted: unauthorized [x/thorchain/manager_wasm_current.go:344]',
    'failed to execute message; message index: 0: dispatch: checksum halted: unauthorized [x/thorchain/manager_wasm_current.go:344]',
    'failed to execute message; message index: 0: unable to use MsgExecuteContract while THORChain is halted',
    'rpc error: code = Unknown desc = failed to execute message; message index: 0: Contract Halted: unauthorized: unknown request',
  ]) {
    assert.equal(contractErrorOf(log), undefined, log)
    assert.equal(refusalKindOf(log), 'chain_halted', log)
  }
  // a contract's own error still wins, and a word near "halted" is no halt
  assert.equal(refusalKindOf('failed to execute message; message index: 0: DepositsPaused: deposits halted by the guardian'), 'DepositsPaused')
  assert.equal(refusalKindOf('failed to execute message; message index: 0: ReceiptNotFound: the verify before it failed: checksum halted'), 'ReceiptNotFound')
  assert.equal(refusalKindOf('failed to execute message; message index: 0: the market halted trading'), undefined)
  // WH-H17: the kind as the last part of a metric name (hops.relay.chain_refused.<kind>).
  assert.deepEqual(['NullifierSpent', 'chain_halted', 'AggKeyNotAllowed', undefined, '', 'bad kind', 7].map(metricKindOf),
    ['nullifier_spent', 'chain_halted', 'agg_key_not_allowed', 'unknown', 'unknown', 'unknown', 'unknown'])
  // Freeze 3's form: the identifier before its colon wins over identifiers named in the text after it.
  assert.equal(contractErrorOf('failed to execute message; message index: 0: Generic error: StaleNodeAuth: signed_height below the last InvalidSignature: execute wasm contract failed'), 'StaleNodeAuth')
  assert.equal(contractErrorOf('dispatch: submessages: ProofDecoding: postcard: unexpected end'), 'ProofDecoding')
  let now = 0
  // D17 (sponsorship.ts): per client and UTC day, given back when nothing was sent; the rest of the policy in sponsorship.test.ts.
  const sponsorship = createSponsorship({ policy: { perClientPerDay: 2, perNetworkPerDay: 2 }, clock: () => now })
  const fee = { denom: 'rune', amount: '1000000' }
  const take = (client: string) => sponsorship.sponsor('create_account', client, fee, 10_000_000_000n)
  const grants = [take('10.0.0.1'), take('10.0.0.1'), take('10.0.0.1'), take('10.0.0.2')]
  assert.deepEqual(grants.map(grant => 'status' in grant ? grant.kind : 'granted'), ['granted', 'granted', 'client', 'granted']);
  (grants[0] as { giveBack(): void }).giveBack()
  assert.equal('status' in take('10.0.0.1'), false)
  now = 86_400_000
  assert.equal('status' in take('10.0.0.1'), false, 'a new UTC day')
})

test('attestation requests carry exactly the fields their action publishes (N2); return slots are distinct and summed per denomination', async () => {
  assert.ok(parseDepositRequest({ depositor: address(1), denom: 'rune', amount: '5', inner: 'aa'.repeat(32) }, 'thor'))
  // The proxy's valid_native_denom form (upper case included: a default-class token, E-84); a digit first is none.
  assert.ok(parseDepositRequest({ depositor: address(1), denom: 'RUNE', amount: '5', inner: 'aa'.repeat(32) }, 'thor'))
  for (const bad of [{ depositor: address(1), denom: 'rune', amount: '0', inner: 'aa'.repeat(32) }, { depositor: address(1), denom: '1rune', amount: '5', inner: 'aa'.repeat(32) },
    { depositor: 'thor1x', denom: 'rune', amount: '5', inner: 'aa'.repeat(32) }, { depositor: address(1), denom: 'rune', amount: '5', inner: 'aa'.repeat(32), commitment: 'x' }]) {
    assert.equal(parseDepositRequest(bad, 'thor'), undefined)
  }
  const slot = (k: number, inner: string, amount = '5') => ({ k, inner, denom: 'rune', amount })
  assert.ok(parseReturnRequest({ account: address(2, 32), account_nonce: 0, slots: [slot(0, 'aa'.repeat(32)), slot(1, 'bb'.repeat(32))] }, 'thor'))
  for (const slots of [[], [slot(0, 'aa'.repeat(32)), slot(1, 'aa'.repeat(32))], [slot(0, 'aa'.repeat(32)), slot(0, 'bb'.repeat(32))], [slot(1024, 'aa'.repeat(32))],
    Array.from({ length: 5 }, (_value, k) => slot(k, k.toString(16).padStart(2, '0').repeat(32)))]) {
    assert.equal(parseReturnRequest({ account: address(2, 32), account_nonce: 0, slots }, 'thor'), undefined, JSON.stringify(slots).slice(0, 60))
  }
  assert.deepEqual(slotTotals([{ denom: 'rune', amount: 5n }, { denom: 'btc-btc', amount: 1n }, { denom: 'rune', amount: 2n }]),
    [{ denom: 'btc-btc', amount: 1n }, { denom: 'rune', amount: 7n }])
  // An invalid request is answered before anything else is read.
  const answer = await attestDeposit({} as any, { depositor: 'nope' })
  assert.deepEqual([answer.status, answer.body.code], [400, 'INVALID_REQUEST'])
})

test('watchtower owners: V, an action and the keys it needs; a veto key must be the owner\'s V', () => {
  const vetoKey = { params: {} as any, secretKey: new Uint8Array(64), publicKey: Uint8Array.from(Buffer.from('ab'.repeat(32), 'hex')) }
  const owner = parseWatchtowerOwner({ label: 'vault', v: 'ab'.repeat(32), action: 'cancel', veto_key_file: '/x' }, 'thor', () => vetoKey)
  assert.deepEqual([owner.action, owner.actBlocksBeforeRelease, owner.allow.size], ['cancel', 0, 0])
  assert.throws(() => parseWatchtowerOwner({ label: 'vault', v: 'cd'.repeat(32), action: 'cancel', veto_key_file: '/x' }, 'thor', () => vetoKey), /V/)
  assert.throws(() => parseWatchtowerOwner({ label: 'vault', v: 'ab'.repeat(32), action: 'cancel' }, 'thor', () => vetoKey), /veto key/)
  assert.throws(() => parseWatchtowerOwner({ label: 'vault', v: 'ab'.repeat(32), action: 'home', veto_key_file: '/x' }, 'thor', () => vetoKey), /home and hsalt/)
  assert.equal(parseWatchtowerOwner({ label: 'watch only', v: 'ab'.repeat(32), action: 'notify' }, 'thor', () => vetoKey).vetoKey, undefined)
})

test('E-27: the aggregation verifier in force for a batch\'s expiry, selected as the proxy\'s agg_verifier_for (by STARK verifier address and set digest)', () => {
  const stark = { verifier: address(1), set_digest: 'a1'.repeat(32) }
  const applied = { address: address(3), agg_vk_id: 3, set_digest: 'b1'.repeat(32), verifier: address(1), verifier_set_digest: 'a1'.repeat(32) }
  const carried = { address: address(4), agg_vk_id: 3, set_digest: 'b2'.repeat(32), verifier: address(2), verifier_set_digest: 'a2'.repeat(32) }
  const base = { deployment_id: 'ab'.repeat(32), fee_policy_version: 0, withdraw_fee_bps: 0, protocol_fee_bps: 15, l1_profile: 1, own_funds_fast_path: true, max_expiry_delta: 600 }
  const config = parseConfig({ ...base, verifier: stark, agg_verifier: applied })
  assert.equal(aggVerifierFor(config, 1)?.address, address(3), 'applied against the STARK verifier in force')
  assert.deepEqual(verifierSetFor(config, 1), { verifier: address(1), setDigest: 'a1'.repeat(32) })
  // A switch to another verifier carrying its own aggregation verifier: before the activation the applied one, from it the carried one.
  const carrying = parseConfig({ ...base, verifier: stark, agg_verifier: applied,
    verifier_switch: { verifier: address(2), set_digest: 'a2'.repeat(32), activation_height: 5_000, agg_verifier: carried } })
  assert.deepEqual([aggVerifierFor(carrying, 4_999)?.address, aggVerifierFor(carrying, 5_000)?.address], [address(3), address(4)])
  assert.deepEqual(verifierSetFor(carrying, 5_000), { verifier: address(2), setDigest: 'a2'.repeat(32) })
  // A switch that carries none turns aggregation off from its activation, also to a verifier with the same keys (same set digest).
  const clearing = parseConfig({ ...base, verifier: stark, agg_verifier: applied, verifier_switch: { verifier: address(2), set_digest: 'a1'.repeat(32), activation_height: 5_000, agg_verifier: null } })
  assert.deepEqual([aggVerifierFor(clearing, 4_999)?.address, aggVerifierFor(clearing, 5_000)], [address(3), undefined])
  // After the settling migration the config names the new pair and no switch: the applied one is in force again.
  const settled = parseConfig({ ...base, verifier: { verifier: address(2), set_digest: 'a2'.repeat(32) }, agg_verifier: carried })
  assert.equal(aggVerifierFor(settled, 9_999)?.address, address(4))
  // A binding checked against another set (or that does not name its STARK verifier, before v2.4) is never in force.
  assert.equal(aggVerifierFor(parseConfig({ ...base, verifier: stark, agg_verifier: { ...applied, verifier_set_digest: 'a2'.repeat(32) } }), 1), undefined)
  assert.equal(aggVerifierFor(parseConfig({ ...base, verifier: stark, agg_verifier: { address: address(3), agg_vk_id: 3, set_digest: 'b1'.repeat(32) } }), 1), undefined)
  assert.equal(aggVerifierFor(parseConfig({ ...base, verifier: stark }), 1), undefined)
})

test('pass 14 (E-51, E-52): the new fields of config, account, mode, admission_config and a pending return, each optional on an older build', () => {
  const base = {
    protocol: 'HOPS Strict v1', deployment_id: 'ab'.repeat(32), chain_id_at_instantiation: 'thorchain-1', verifier: { verifier: address(1), set_digest: 'cd'.repeat(32) },
    l1_profile: 1, protocol_fee_bps: 15, withdraw_fee_bps: 0, fee_policy_version: 3, own_funds_fast_path: true, max_expiry_delta: 600,
    account_creation_fee: { denom: 'rune', amount: '1000000' }, constants: { n_forced: 14_400 },
  }
  assert.deepEqual([parseConfig(base).returnDelayBlocks, parseConfig(base).accountFunding], [undefined, undefined])
  const config = parseConfig({ ...base, return_delay_blocks: 1_200, account_funding: 'signed' })
  assert.deepEqual([config.returnDelayBlocks, config.accountFunding], [1_200, 'signed'])
  assert.throws(() => parseConfig({ ...base, account_funding: 'closed' }), ChainAnswerError)
  // The account record's funding nonce (0 at creation).
  const record = { full_vk: '11'.repeat(32), safe_vk: '22'.repeat(32), slot_root: '33'.repeat(32), slot_count: 1024, dest_commit: '44'.repeat(32), nonce: 2, created: 5 }
  assert.equal(parseAccount({ address: address(3), account: record }).fundingNonce, undefined)
  assert.equal(parseAccount({ address: address(3), account: { ...record, funding_nonce: 7 } }).fundingNonce, 7)
  // G7 review 2: what the owner policy allows of THORChain actions, as the proxy writes a `PolicyState`; nothing without one or in another shape.
  const policyOf = (thor: unknown) => ({ policy: { send: [], trade: [], allow: { bank: [], wasm: [], thor }, max_relayer_fee: null }, levels: [] })
  assert.deepEqual(['to_self', 'swap_to_self', 'deny'].map(thor => parseAccount({ address: address(3), account: { ...record, owner_policy: policyOf(thor) } }).ownerPolicyThor),
    ['to_self', 'swap_to_self', 'deny'])
  for (const state of [null, undefined, {}, { policy: {} }, policyOf(2), policyOf({ to_self: {} }), policyOf('To Self')]) {
    assert.equal(parseAccount({ address: address(3), account: { ...record, owner_policy: state } }).ownerPolicyThor, undefined, JSON.stringify(state))
  }
  // deposit_status: the hourly cap, what was counted in the window, strict screening.
  const mode = parseMode({ alarm_active: false, emergency_exit_open: false, mode: { bunker_p: null, bunker_k: null, aggregation_off: null },
    deposit_status: { open: true, deposit_cap: 2, deposits_in_window: 1, strict_screening: true, window_blocks: 600, mimir_paused: false, emergency_exit_open: false, guardian_paused_until: null } })
  assert.deepEqual([mode.depositCap, mode.depositsInWindow, mode.strictScreening], [2, 1, true])
  assert.deepEqual(parseDenomConfig({ config: { denom: 'rune', enabled: true, min_deposit: '1000000', ceiling: '5', floors: {} }, pending: null }),
    { denom: 'rune', enabled: true, minDeposit: 1_000_000n, ceiling: 5n })
  // Errata E-84: a denomination's own entry wins; a valid native denomination without one takes the default class `*` under its own name;
  // `*` itself and anything the proxy would not take as a native denomination are none; with no `*` entry, as before.
  const listed = (denom: string, minDeposit: string, enabled = true) => ({ config: { denom, enabled, min_deposit: minDeposit, ceiling: '5', floors: {} }, pending: null })
  const withClass = [listed('*', '7'), listed('rune', '1000000')]
  assert.deepEqual(denomConfigOf(withClass, 'rune'), { denom: 'rune', enabled: true, minDeposit: 1_000_000n, ceiling: 5n })
  assert.deepEqual(denomConfigOf(withClass, 'x/ruji'), { denom: 'x/ruji', enabled: true, minDeposit: 7n, ceiling: 5n })
  assert.deepEqual(denomConfigOf(withClass, 'BTC-BTC').denom, 'BTC-BTC')
  for (const denom of ['*', 'ab', '9abc', 'x/r~uji', 'a'.repeat(129), '']) assert.throws(() => denomConfigOf(withClass, denom), ChainAnswerError, denom)
  assert.ok(validNativeDenom('a'.repeat(128)) && !validNativeDenom('a'.repeat(129)) && validNativeDenom('thor.ruji') && !validNativeDenom('é-coin'))
  assert.throws(() => denomConfigOf([listed('rune', '1')], 'x/ruji'), ChainAnswerError)
  assert.equal(denomConfigOf([listed('*', '7', false)], 'x/ruji').enabled, false)
  // admission_config: the second window and queue, the unattested wait (either spelling), the funding rule and strict screening.
  const admission = {
    admission_delay_blocks: 1_200, incident_delay_blocks: 14_400, effective_delay_blocks: 1_200, incident_mode: false, incident_mimir: false, incident_guardian_until: null,
    admission_paused: false, pending_count: 3, next_release_height: 10, active_nodes: 3, reject_threshold: 2, max_admissions_per_call: 20, max_reject_reason_bytes: 256,
  }
  const old = parseAdmissionConfig(admission)
  assert.deepEqual([old.return_delay_blocks, old.account_funding, old.pending_returns, old.next_return_release_height], [undefined, undefined, undefined, undefined])
  const parsed = parseAdmissionConfig({ ...admission, return_delay_blocks: 0, effective_return_delay_blocks: 0, effective_unattested_delay_blocks: 1_200,
    account_funding: 'open', pending_deposits: 2, pending_returns: 1, next_return_release_height: null, strict_screening: true })
  assert.deepEqual([parsed.return_delay_blocks, parsed.effective_return_delay_blocks, parsed.unattested_return_delay_blocks, parsed.account_funding, parsed.pending_deposits,
    parsed.pending_returns, parsed.next_return_release_height, parsed.strict_screening], [0, 0, 1_200, 'open', 2, 1, null, true])
  assert.equal(parseAdmissionConfig({ ...admission, unattested_return_delay_blocks: 7 }).unattested_return_delay_blocks, 7)
  assert.throws(() => parseAdmissionConfig({ ...admission, account_funding: 'maybe' }), /Invalid account funding/)
  // GET /node's windows and funding rule from the snapshot: the config's `account_funding` wins over admission_config's.
  const snapshot = { config, admission: parsed, mode, mimir: parseNodeMimir({ values: [] }) }
  assert.deepEqual(admissionWindows(snapshot), { deposit: 1_200, return: 0, unattested: 1_200, incident: 14_400, effective_deposit: 1_200, effective_return: 0, effective_unattested: 1_200, incident_mode: false,
    node_deposit: null, node_return: null, node_delay_keys: false })
  // Errata E-89 (release C): the nodes' values in force (null: they follow the DAO), and the proxy's effective waits taken as they are, either way.
  const e89 = parseAdmissionConfig({ ...admission, effective_delay_blocks: 7_200, return_delay_blocks: 1_200, effective_return_delay_blocks: 0, effective_unattested_delay_blocks: 7_200,
    node_deposit_delay_blocks: 7_200, node_return_delay_blocks: 0 })
  assert.deepEqual([e89.node_deposit_delay_blocks, e89.node_return_delay_blocks], [7_200, 0])
  assert.deepEqual(admissionWindows({ config, admission: e89 }), { deposit: 1_200, return: 1_200, unattested: 1_200, incident: 14_400, effective_deposit: 7_200, effective_return: 0,
    effective_unattested: 7_200, incident_mode: false, node_deposit: 7_200, node_return: 0, node_delay_keys: true })
  const following = parseAdmissionConfig({ ...admission, node_deposit_delay_blocks: null, node_return_delay_blocks: null })
  assert.deepEqual([following.node_deposit_delay_blocks, following.node_return_delay_blocks, 'node_deposit_delay_blocks' in old], [null, null, false])
  assert.deepEqual([admissionWindows({ config, admission: following })!.node_deposit, admissionWindows({ config, admission: following })!.node_delay_keys], [null, true])
  assert.throws(() => parseAdmissionConfig({ ...admission, node_deposit_delay_blocks: -1 }))
  assert.throws(() => parseAdmissionConfig({ ...admission, node_return_delay_blocks: '7200' }))
  assert.equal(accountFundingOf(snapshot), 'signed')
  assert.equal(accountFundingOf({ config: parseConfig(base), admission: parsed }), 'open')
  assert.equal(admissionWindows({ config: parseConfig(base) }), undefined)
  // A pending return names the node whose screened leaf came with it, or none (unattested); a deposit always names its node.
  const entry = { id: 1, kind: 'return', inner: '55'.repeat(32), cm: '66'.repeat(32), amount: { denom: 'rune', amount: '5' }, source: address(9), deposit_height: 3, release_height: 9, status: 'waiting', votes: [] }
  assert.equal(parsePendingForVotes({ ...entry, node: null }).node, null)
  assert.equal(parsePendingForVotes({ ...entry, node: address(2) }).node, address(2))
  assert.throws(() => parsePendingForVotes({ ...entry, kind: 'deposit', node: null }), ChainAnswerError)
  // The freeze 3 v2.6 error names a relay refusal carries.
  for (const name of ['ConsentRequired', 'ConsentNotAllowed', 'FundingClosed', 'BadFundingNonce', 'UnscreenedReturn', 'ScheduleExpired']) {
    assert.equal(contractErrorOf(`failed to execute message; message index: 0: ${name}: the text`), name)
  }
  // Errata E-79, freeze 3 v2.13: the payout's refusals, and the registry's that its messages meet. `ClaimRewardsFirst` was a draft's and is gone.
  for (const name of ['PayoutNotSet', 'AddressRetired', 'InvalidRecipient', 'InvalidParams', 'InvalidNodeState', 'NoRewards', 'NodeKeyMissing', 'BadNonce', 'Expired', 'StillUnbonding', 'InvalidSignature']) {
    assert.equal(contractErrorOf(`failed to execute message; message index: 0: ${name}: the text`), name)
  }
  assert.equal(contractErrorOf('failed to execute message; ClaimRewardsFirst: the text'), undefined)
})
