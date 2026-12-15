import { createHash } from 'node:crypto'

import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import type { createDailyClientAllowance } from '../../v2/relayApi'
import { outsideRecordReserve, SIGNED_CALL_RECORD_SHARE } from '../../v2/screening/log'
import { fromBase64, fromHex32, isRecord, toBase64, toHex } from '../primitives/bytes'
import { ownFundsLeaf, parseNodeAttestation, screenedReturnLeaf, verifyNodeAttestation } from '../protocol/attestation'
import { Deployment } from '../protocol/deployment'
import { instantiate2Address } from '@cosmjs/cosmwasm-stargate'

import {
  accountSaltOf, boundRelayer, canonicalJson, expiryOf, MAX_TX_BYTES, ParsedExecuteMsg, parseExecuteMsg, parseRelayMessage, RELAYABLE, verifyMessage, ZK_ACTIONS, ZkStatement,
  zkStatementOf,
} from '../protocol/messages'
import { accountCreateDigest, accountCreateFundDigest } from '../protocol/signed'
import { SLH_DSA_SHA2_128S, slhVerify } from '../primitives/slhdsa'
import { ExitOpeningJson, rescueSet } from '../protocol/exits'
import { parseEnvelope, secondProofVkId, statementOfLength, vkId } from '../protocol/proofs'
import { SchemaError } from '../protocol/schema'
import { rootFromPath } from '../protocol/trees'
import { HttpAnswer } from './attest'
import { BATCH_EXPIRY_MARGIN_BLOCKS, BatchFullError, BatchIntake } from './batch'
import { HopsChain } from './chain'
import { Coin, destMaskOf, HopsConfig, verifierFor } from './chainTypes'
import { DEFAULT_MAX_HOLD_BLOCKS, HoldFullError, HoldQueue, HoldSpendHeldError, NothingSentError } from './holds'
import { admissionWindows, coinInSolvencyAlarm, HopsMonitor, HopsSnapshot, isRescueBuild, newAccountsPaused, vetoOpen } from './monitor'
import { OwnLeafEncodingError, ownLeafFormOf, slotsUsedOf } from './ownLeafForm'
import { rescueAllows } from './proxyBuild'
import { pickSecondProofVerifier, secondProofVerifiers } from './secondVerifier'
import { FEELESS_VARIANTS, Sponsorship, SponsorshipGrant, SponsorshipRefusal } from './sponsorship'
import { HALTED, HopsSubmitter, SubmissionFailedError, toContract, TxMessage } from './submitter'
import { ProofVerifier, VerifierUnavailableError } from './verifiers'
import type { RelayScreen } from './relayScreen'
import type { ReceiptSigner } from './receiptSigner'
import { Disposition, parseReceiptTags } from '../protocol/partnerReceipt'

type ScreenAllowance = Pick<ReturnType<typeof createDailyClientAllowance>, 'refusal' | 'take'>

/**
 * `POST /hops/v1/relay` (spec §8.3): `{ "msgs": [ExecuteMsg, …] (1–4), "hold": null | { "max_blocks": u32 }, "batch": bool }`.
 *
 * Each message must be one a node relays (messages.ts `RELAYABLE`), bind this operator or no relayer, and the whole must
 * fit one transaction of at most 1,000,000 bytes. The node re-encodes every message canonically (N3), checks what the
 * contract would refuse at once (expiry, spent nullifiers, unknown roots, the account nonce, slot paths, another node's
 * attestation), verifies every user proof with its **independent** verifier before it pays gas (§8.3, §8.5), and then
 * submits (`{ status: "submitted", tx_hash, height }`), holds it for a random height in the client's window (N4: `{ status: "held",
 * submit_after, submit_before }`), or takes it into the next aggregated batch (`batch: true`, §10).
 *
 * Errata E-20 and E-20a: a ZK action or `prove_second` comes with its proof (`proof` in the message of the request, the
 * §5.8 envelope). The transaction the node sends carries, for each, the verifier's `verify { vk_id, public_inputs, proof,
 * consumer: <proxy> }` and right after it the proxy's message without the proof: the verifier keeps a one-time receipt, the
 * proxy consumes it. Which verifier: the one for the action's `expiry_height` (a scheduled switch, §13.2), the current one for
 * a second proof.
 *
 * Errata E-2: while the node switch "pause new private accounts" is on, `create_account` and `fund` with `create` are
 * refused (`503 NEW_ACCOUNTS_PAUSED`); nothing else changes: existing accounts' returns and calls, withdrawals, merges,
 * SLOW requests and exits relay as always.
 *
 * Pass 14 (errata E-55, D17; sponsorship.ts): a sponsored creation passes the sponsorship policy (the fee within the cap, the day's
 * budget and count, the client's and its network's bucket, the relayer balance above the floor); a fee-less relay (`header_*`,
 * `lineage_audit`, `exit_lock`, `apply_pending`) its quotas; below the balance floor only fee-bearing work (a call with a relayer fee)
 * and ZK actions with a verified proof are relayed. `client` is the request's address (IPv4, or IPv6 /64 with its /48), which the
 * policy keeps only as a salted hash of the day.
 */
export const MAX_RELAY_MESSAGES = 4
/** Errata E-75 (release B): 3,600 blocks (holds.ts). */
export { DEFAULT_MAX_HOLD_BLOCKS }
/** Blocks a relayed message must still have before its expiry (time to land). */
export const DEFAULT_MIN_EXPIRY_MARGIN_BLOCKS = 5
/** What a message costs a transaction beyond its JSON (signature, envelope, the message type): a generous bound. */
const PER_MESSAGE_OVERHEAD = 400
const TX_OVERHEAD = 1_000

/**
 * The contracts' stable error identifiers (§6.9, WP-C's freeze 3 additions, WP-B's verifier identifiers); a chain refusal
 * names the one it found, never anything else of its text.
 */
const CONTRACT_ERRORS = [
  'ZkOff', 'NotActiveNode', 'RelayerMismatch', 'ForcedLaneNotReady', 'Expired', 'InvalidNullifierCount', 'DuplicateNullifier', 'NullifierSpent',
  'CanaryNoteFrozen', 'UnknownRoot', 'WrongVerifierKey', 'InvalidProof', 'RecipientIsAccount', 'InvalidRecipient', 'InvalidAmount', 'FeeMismatch',
  'SlowPending', 'NoSlowRequest', 'SlowNotDue', 'InvalidSignature', 'HomeMismatch', 'DestinationMismatch', 'BunkerKDestination', 'OpeningMismatch',
  'LineageFailed', 'ItemNotFound', 'ItemPaying', 'ItemFrozen', 'ChallengeOpen', 'ChallengeLimit', 'BondMismatch', 'PublicInputMismatch', 'NotAuditable',
  'DepositsPaused', 'DepositCapReached', 'DegradedAttestation', 'DenomDisabled', 'BelowMinimum', 'CeilingReached', 'InvalidAttestation',
  'AttestationExpired', 'InnerSeen', 'DuplicateCommitment', 'TreeFull', 'UnknownCommitment', 'CommitmentTooRecent', 'InvalidRules', 'HeaderExists',
  'HeaderFinal', 'UnknownAccount', 'AccountExists', 'SafeKeyInUse', 'TooManyAccounts', 'InvalidPolicy', 'BadNonce', 'SafeKeyNotAllowed',
  'FullKeyRequired', 'PolicyForbidden', 'CapExceeded', 'BadSlotPath', 'ReturnsOffInBunkerP', 'OrderInvalid', 'TooManyPending', 'DelegationInactive',
  'AgentsOffInBunker', 'NotGuardian', 'GuardianNotArmed', 'InvalidCoSign', 'ParamOutOfBounds', 'NoticeTooShort', 'CanaryInvalid', 'CanaryClaimed',
  'AggregationOff', 'BatchInvalid', 'HoldbackNotAllowed', 'InsolventProjection', 'TooManyRoots', 'AttestationNodeInactive', 'NewAccountsPaused',
  // Freeze 3 (README "Errors").
  'InvalidHex', 'NotDao', 'InvalidConfig', 'NoPendingUpdate', 'UpdatePending', 'NotDue', 'InvalidCoins', 'InvalidCallCount', 'ForbiddenTarget',
  'InvalidThorchainDeposit', 'RelayerFeeExceedsLimit', 'FeeFreeAction', 'InvalidFee', 'InvalidReturnCallback', 'InsufficientAccountBalance', 'InvalidSlots',
  'InvalidMigrationSource', 'VerifierMismatch', 'NodeKeyMissing', 'StaleNodeAuth', 'AlreadyVoted', 'NodeAlarmLimit', 'Unauthorized', 'NotPendingSource',
  'PendingDepositNotFound', 'AdmissionPaused', 'NothingToAdmit', 'InvalidAdmissionLimit', 'InvalidRejectReason', 'AlreadyVotedOnPendingDeposit',
  'TooManyRejectVotes', 'InvalidSettingUpdate', 'InvalidFeeUpdate', 'InvalidFeeDiscounts', 'NotSweepable', 'NothingToClaim',
  // The node registry's kept errors (today's NodeError, with their identifiers in freeze 3).
  'ChurnNotDue', 'NodeNotFound', 'NotInvited', 'RegistrationsPaused', 'EmergencyExitOpen', 'InvalidMimirValue', 'InsufficientBond', 'AlreadyRegistered',
  'InvalidAttestationKey', 'InvalidAttestationSignature', 'NodeNotIdle', 'StillUnbonding', 'TooManyNodes', 'InvalidRelayers', 'RelayerListedElsewhere',
  'EmptyUpdate', 'RelayerIndexMissing', 'StandbyIndexTooLarge',
  // The stark verifier (WP-B's freeze 2, §A.9) and the receipts (E-20, C-receipts §3); freeze 3 v1.2 and v2.
  'UnknownVerifierKey', 'MalformedEnvelope', 'PublicInputLength', 'ProofTooLarge', 'ProofDecoding', 'NonCanonicalProof', 'ProofShape', 'Payable',
  'ReceiptNotFound', 'ReceiptExpired', 'InvalidConsumer', 'InvalidLimit', 'NothingToRelease', 'AggKeyNotAllowed',
  // Freeze 3 v2.2.1 to v2.5: E-19c, E-25, E-29, E-30.
  'VerifierHasAdmin', 'SlowCancelled', 'DestinationPinned', 'TestBuild',
  // Freeze 3 v2.6 (pass 14): E-51 (consent), E-52 (screened returns, the admission levers), E-56 (expired schedules).
  'ConsentRequired', 'ConsentNotAllowed', 'FundingClosed', 'BadFundingNonce', 'UnscreenedReturn', 'ScheduleExpired',
  // Freeze 3 v2.7 and v2.8 (pass 16, 16b): E-67, the payee's authorization of an exit (`DestinationPinned` above has the rescue pin's meaning).
  'ExitNotAuthorized',
  // Freeze 3 v2.13 (errata E-79): the payout, and the registry's refusals its messages meet (`InvalidRecipient` above also answers a payout that names a module account).
  'PayoutNotSet', 'AddressRetired', 'NoRewards', 'InvalidParams', 'InvalidNodeState',
]
const KNOWN_ERRORS = new Set(CONTRACT_ERRORS)
/** Freeze 3: an error text starts with its identifier and a colon (`"ZkOff: …"`), inside CosmWasm's wrapping; that one wins. */
export const contractErrorOf = (log: string): string | undefined => {
  for (const match of log.matchAll(/\b([A-Z][A-Za-z0-9]+): /g)) if (KNOWN_ERRORS.has(match[1])) return match[1]
  return CONTRACT_ERRORS.find(name => new RegExp(`\\b${name}\\b`).test(log))
}

/**
 * The kind a client is told for a refusal: the contract's own error, or `chain_halted` where THORChain halted the call (HALTED, submitter.ts: all
 * contracts, the proxy, its verifier or the account contract, or a Rujira app the call reaches; REVIEW5-node L1: the per-contract and
 * per-code halts too). Nothing about the message is wrong then; it goes through once the chain lifts the halt.
 */
export const refusalKindOf = (log: string): string | undefined => contractErrorOf(log) ?? (HALTED.test(log) ? 'chain_halted' : undefined)

/** WH-H17: a refusal's kind as a metric name's last part (`InvalidSignature` is `invalid_signature`); none or another shape is `unknown`. */
export const metricKindOf = (kind: unknown): string =>
  (typeof kind === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(kind) ? kind.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase() : 'unknown')

/** A user proof the node sends in the verifier's `verify` right before the proxy message that consumes its receipt (E-20). */
/** `verifier`: errata E-134, the verifier a second proof's dry run chose (secondVerifier.ts); absent, `transactionOf`'s rule. */
export type VerifiedProof = { vkId: number; publicInputs: Uint8Array; proof: Uint8Array; kind: 'action' | 'second'; verifier?: string }
/** One relayed message, with the proof it carries (a ZK action, `prove_second`). */
export type RelayEntry = { message: ParsedExecuteMsg; proof?: VerifiedProof }
export type RelayPayload = { entries: RelayEntry[]; funds?: Coin[] }

/**
 * A held payload as the hold store keeps it (holds.ts, errata E-75): each entry's canonical proxy message and the proof its verify
 * carries, and the creation fee a held creation was granted. The sponsorship grant stays with the queue's entry, in memory, and comes
 * back when the hold leaves unsent (review node-4). After a restart a held creation is still sent only at the fee it was granted at and
 * above the relayer's floor; its day budget stays spent if dropped.
 */
export const encodeHeldPayload = (payload: RelayPayload): unknown => ({
  entries: payload.entries.map(entry => ({
    msg: entry.message.canonical,
    ...(entry.proof ? { proof: { vk_id: entry.proof.vkId, public_inputs: toBase64(entry.proof.publicInputs), proof: toBase64(entry.proof.proof), kind: entry.proof.kind } } : {}),
  })),
  ...(payload.funds ? { funds: payload.funds } : {}),
})

/** The stored form back (the message re-parsed with the proxy's schema); undefined when it does not parse. */
export const decodeHeldPayload = (stored: unknown): RelayPayload | undefined => {
  try {
    if (!isRecord(stored) || !Array.isArray(stored.entries) || stored.entries.length < 1 || stored.entries.length > MAX_RELAY_MESSAGES) return undefined
    const entries: RelayEntry[] = stored.entries.map((item: unknown) => {
      if (!isRecord(item) || !isRecord(item.msg)) throw new Error('entry')
      const message = parseExecuteMsg(item.msg)
      if (item.proof === undefined) return { message }
      const proof = item.proof
      if (!isRecord(proof) || typeof proof.vk_id !== 'number' || typeof proof.public_inputs !== 'string' || typeof proof.proof !== 'string' ||
          (proof.kind !== 'action' && proof.kind !== 'second')) throw new Error('proof')
      return { message, proof: { vkId: proof.vk_id, publicInputs: fromBase64(proof.public_inputs), proof: fromBase64(proof.proof), kind: proof.kind } }
    })
    let funds: Coin[] | undefined
    if (stored.funds !== undefined) {
      if (!Array.isArray(stored.funds) || stored.funds.length !== 1 || !isRecord(stored.funds[0]) || typeof stored.funds[0].denom !== 'string' ||
          typeof stored.funds[0].amount !== 'string' || !/^[0-9]{1,39}$/.test(stored.funds[0].amount)) return undefined
      funds = [{ denom: stored.funds[0].denom, amount: stored.funds[0].amount }]
    }
    return { entries, ...(funds ? { funds } : {}) }
  } catch (_error) {
    return undefined
  }
}

/** Messages that may earn a partner receipt (partner-spec §5): one signed call, one live hold, and never a receipt twice. */
const RECEIPT_CALLS = new Set(['account_call', 'agent_execute'])

/**
 * What a message spends, one live hold each (holds.ts `spends`): the nullifiers of a ZK action (hex), and for a signed call that may earn a
 * partner receipt its signature's hash (`call:…`, the action a receipt's `action_ref` names), so that the same call in another message
 * is neither held twice nor sent beside its hold (VERIFY2 M1).
 */
export const spendsOf = (message: Pick<ParsedExecuteMsg, 'variant' | 'body'>): string[] => {
  if (message.variant === 'slow_request') return [message.body.nullifier as string]
  if (ZK_ACTIONS.has(message.variant)) return message.body.nullifiers as string[]
  if (RECEIPT_CALLS.has(message.variant) && typeof message.body.signature === 'string') {
    return [`call:${createHash('sha256').update(message.body.signature).digest('hex')}`]
  }
  return []
}

/** The same of a stored payload, which a restart reads without decoding it. */
export const storedSpendsOf = (stored: unknown): string[] => {
  if (!isRecord(stored) || !Array.isArray(stored.entries)) return []
  return stored.entries.flatMap((item: unknown) => {
    if (!isRecord(item) || !isRecord(item.msg)) return []
    const [variant] = Object.keys(item.msg)
    const body = item.msg[variant]
    return isRecord(body) ? spendsOf({ variant, body }) : []
  })
}

/**
 * The transaction of a payload (E-20): each proof's `verify` (consumer: the proxy) before its proxy message. The verifier is
 * the proxy's for the action's `expiry_height`, or for a second proof the one its dry run chose (E-134, `checkSecondProof`), else the
 * one in force at the current height (freeze 3 `verifier_for`).
 */
export const transactionOf = (proxy: string, config: Pick<HopsConfig, 'verifier' | 'verifierSwitch'>, entries: RelayEntry[], height: number): TxMessage[] =>
  entries.flatMap(entry => (entry.proof
    ? [toContract(entry.proof.verifier ?? verifierFor(config, entry.proof.kind === 'second' ? height : expiryOf(entry.message) ?? height),
      verifyMessage(entry.proof.vkId, entry.proof.publicInputs, entry.proof.proof, proxy)), entry.message.canonical]
    : [entry.message.canonical]))

/** Bytes of a transaction's messages as JSON (the verifier's address is as long as any contract address). */
export const transactionBytes = (messages: TxMessage[]): number =>
  messages.reduce((total, message) => total + Buffer.byteLength(JSON.stringify(message)) + PER_MESSAGE_OVERHEAD, TX_OVERHEAD)

export type RelayDeps = {
  deployment: Deployment
  operator: string
  chain: HopsChain
  monitor: HopsMonitor
  submitter: HopsSubmitter
  independent: ProofVerifier
  holds?: HoldQueue<RelayPayload>
  batch?: BatchIntake
  /** D17: the sponsorship policy (sponsorship.ts); absent (tests), no budget applies. */
  sponsorship?: Sponsorship
  /** Optional compliance hook: screens the addresses the messages pay (refusal throws `RelayRefusal`). */
  screen?: RelayScreen
  /** Errata E-80: what a client may have screened of signed calls in a UTC day (`screenRelayed`). */
  callTargetAllowance?: ScreenAllowance
  /** Relayed ZK proofs, kept for the scanner's dedupe and GET /relay (public data only: the transaction hash). */
  onSubmitted?: (txHash: string, messages: ParsedExecuteMsg[], height?: number) => void
  maxHoldBlocks?: number
  /** Errata E-75, review proxy-3 (churnHold.ts): the last height this node should send a held message at, when the coming churn can take it out. */
  holdLimit?: (height: number) => Promise<number | undefined>
  /** Errata E-75, the recheck: whether the chain reader is current (holds.ts `chainIsCurrent`); behind, the queue sends nothing, so no new hold is taken. */
  readerCurrent?: () => Promise<boolean>
  minExpiryMarginBlocks?: number
  /** Whether the node saw an accepted exit of the note at this index (the scanner; finding G-5): another exit is refused. */
  exitedNote?: (index: number) => boolean
  /**
   * Partner receipts (partner-spec §5, receiptSigner.ts): with `receipt_tags` in the request, every `200` answer carries `partner_receipts`
   * aligned with `msgs` (null where a message gets none). Absent (the switch `HOPS_PARTNER_RECEIPTS=false`, or a node's own relays): no receipts.
   */
  receipts?: Pick<ReceiptSigner, 'receiptsFor' | 'height'>
  metrics?: V2RelayMetrics
}

export class RelayRefusal extends Error {
  constructor(readonly answer: HttpAnswer) {
    super(String(answer.body.code))
    this.name = 'RelayRefusal'
  }
}

const refuse = (status: number, code: string, error: string, extra: Record<string, unknown> = {}, retryAfter?: number): never => {
  throw new RelayRefusal({ status, body: { error, code, ...extra }, ...(retryAfter !== undefined ? { retryAfter } : {}) })
}

/**
 * Why the chain gave no usable answer, as one word for the operator and the client (`reason` of a `chain_unavailable` refusal): the error's
 * category only, never its text (it can name accounts; privacy rule N1).
 */
export const unavailableReason = (error: unknown): 'timeout' | 'out_of_gas' | 'not_found' | 'rpc' => {
  const text = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : String(error)
  if (/time(d)?[ -]?out|ETIMEDOUT|aborted|AbortError/i.test(text)) return 'timeout'
  if (/out of gas|gas wanted|gas limit/i.test(text)) return 'out_of_gas'
  if (/not found|does not exist|unknown address/i.test(text)) return 'not_found'
  return 'rpc'
}

const chainUnavailable = (message: string, error: unknown): never => {
  const reason = unavailableReason(error instanceof NothingSentError ? error.reason : error)
  console.warn(`HOPS node: no usable answer from the chain (${reason})`)
  return refuse(429, 'BUSY', message, { kind: 'chain_unavailable', reason }, 30)
}

/**
 * The relay request's envelope: exactly `msgs` and optionally `hold`, `batch` and `receipt_tags` (partner-spec §5: exactly one lowercase
 * 32-byte hex tag per message, or absent / null; anything else is refused whole). The tags are used for the answer's receipts only: they
 * never reach the hold store, the batch, a log line or a metric.
 */
export const parseRelayRequest = (body: unknown): { msgs: unknown[]; hold?: { maxBlocks: number }; batch: boolean; receiptTags?: string[] } | undefined => {
  if (!isRecord(body) || !Array.isArray(body.msgs) || Object.keys(body).some(key => !['msgs', 'hold', 'batch', 'receipt_tags'].includes(key))) return undefined
  if (body.msgs.length < 1 || body.msgs.length > MAX_RELAY_MESSAGES) return undefined
  const receiptTags = parseReceiptTags(body.receipt_tags, body.msgs.length)
  if (receiptTags === 'invalid') return undefined
  let hold: { maxBlocks: number } | undefined
  if (body.hold !== undefined && body.hold !== null) {
    if (!isRecord(body.hold) || Object.keys(body.hold).join(',') !== 'max_blocks' || typeof body.hold.max_blocks !== 'number' ||
        !Number.isSafeInteger(body.hold.max_blocks) || body.hold.max_blocks < 0 || body.hold.max_blocks > 0xffffffff) return undefined
    hold = { maxBlocks: body.hold.max_blocks }
  }
  if (body.batch !== undefined && typeof body.batch !== 'boolean') return undefined
  return { msgs: body.msgs, ...(hold ? { hold } : {}), batch: body.batch === true, ...(receiptTags ? { receiptTags } : {}) }
}

/** Whether a message creates a new Spending account (E-2 pauses exactly these). */
export const createsAccount = (message: ParsedExecuteMsg): boolean =>
  message.variant === 'create_account' || (message.variant === 'fund' && message.body.create !== null && message.body.create !== undefined)

const chainContextOf = (deps: RelayDeps, snapshot: HopsSnapshot) => ({
  deployment: deps.deployment,
  fees: { feePolicyVersion: snapshot.config.feePolicyVersion, withdrawFeeBps: snapshot.config.withdrawFeeBps },
  destMask: destMaskOf(snapshot.mode),
})

const checkZk = async (deps: RelayDeps, snapshot: HopsSnapshot, message: ParsedExecuteMsg, proof: Uint8Array): Promise<{ statement: ZkStatement; proof: VerifiedProof }> => {
  if (snapshot.mode.bunkerP) refuse(409, 'ZK_OFF', 'Private actions with a proof are off in Bunker-P. Use the proof-free exit.')
  const nullifiers = message.variant === 'slow_request' ? [message.body.nullifier as string] : message.body.nullifiers as string[]
  if (new Set(nullifiers).size !== nullifiers.length) refuse(400, 'DUPLICATE_NULLIFIER', 'The two nullifiers are the same.')
  for (const nf of nullifiers) {
    if (await deps.chain.nullifier(fromHex32(nf))) refuse(409, 'NULLIFIER_SPENT', 'A note of this action is spent already.')
  }
  if (!await deps.chain.isKnownRoot(fromHex32(message.body.root as string))) {
    refuse(409, 'UNKNOWN_ROOT', 'The proof\'s root is not in the contract\'s root window. Prove again under the newest root.')
  }
  const statement = zkStatementOf(message, chainContextOf(deps, snapshot))!
  const envelope = parseEnvelope(proof)
  const expected = vkId(statement.stmtId, snapshot.config.l1Profile)
  if (!envelope || envelope.vkId !== expected) refuse(400, 'WRONG_VERIFIER_KEY', 'The proof envelope names another verifying key than the contract uses.')
  if (!await deps.independent.verify(expected, statement.publicInputs, proof)) {
    refuse(422, 'INVALID_PROOF', 'The proof does not verify for this action. Nothing was submitted.')
  }
  return { statement, proof: { vkId: expected, publicInputs: statement.publicInputs, proof, kind: 'action' } }
}

const checkSecondProof = async (deps: RelayDeps, snapshot: HopsSnapshot, message: ParsedExecuteMsg, proof: Uint8Array, height: number): Promise<VerifiedProof> => {
  const publicInputs = fromBase64(message.body.public_inputs as string)
  const stmtId = statementOfLength(publicInputs.length)
  if (!stmtId) refuse(400, 'INVALID_MESSAGE', 'The public inputs have no statement\'s length.')
  const expected = secondProofVkId(stmtId!, snapshot.config.secondVkIds)
  if (parseEnvelope(proof)?.vkId !== expected) refuse(400, 'WRONG_VERIFIER_KEY', 'A second proof uses its statement\'s second-proof key (config second_vk_ids).')
  if (!await deps.independent.verify(expected, publicInputs, proof)) refuse(422, 'INVALID_PROOF', 'The second proof does not verify. Nothing was submitted.')
  const verified: VerifiedProof = { vkId: expected, publicInputs, proof, kind: 'second' }
  // Errata E-134: the proxy consumes the receipt where the item's first proof was checked, which no query names; while the config names
  // more than one verifier (a switch scheduled or settled), the dry run finds it (secondVerifier.ts).
  const candidates = secondProofVerifiers(snapshot.config, height)
  if (candidates.length <= 1 || !deps.submitter.simulate) return verified
  const verifier = await pickSecondProofVerifier(candidates, at => transactionOf(deps.deployment.proxy, snapshot.config, [{ message, proof: { ...verified, verifier: at } }], height),
    messages => throughSignerQueue(deps.submitter, () => deps.submitter.simulate!(messages)))
  return { ...verified, ...(verifier ? { verifier } : {}) }
}

/**
 * A return (§6.6.6): the account's current nonce (D12b), unused slots on its slot root, and another node's attestation as the contract
 * checks it: an own-funds leaf or (errata E-52) a screened-return leaf, whichever holds (`verify_any`). Pass 14's prechecks of third-party
 * money (everything but own money under an open fast path, D13): no leaf at a zero unattested wait (`UNSCREENED_RETURN`, whatever
 * `strict_screening` says, pass 14 review), a slot below the denomination's `min_deposit` (`BELOW_MINIMUM`), the hourly cap full (`DEPOSIT_CAP`).
 */
const checkReturn = async (deps: RelayDeps, snapshot: HopsSnapshot, message: ParsedExecuteMsg, now: number): Promise<void> => {
  if (snapshot.mode.bunkerP) refuse(409, 'RETURNS_OFF', 'Returns are off in Bunker-P; Spending funds go home by sweep_home.')
  const body = message.body
  const account = await deps.chain.account(body.account as string)
  if (!account) refuse(409, 'UNKNOWN_ACCOUNT', 'This is not a Spending account of this proxy.')
  if (account!.nonce !== body.nonce) refuse(409, 'BAD_NONCE', 'The account\'s nonce has moved. Sign (and attest) again with its current nonce.', { nonce: account!.nonce })
  const slots = body.slots as Array<{ k: number; inner: string; path: string[]; coin: { denom: string; amount: string } }>
  if (new Set(slots.map(slot => slot.inner)).size !== slots.length) refuse(400, 'DUPLICATE_SLOT', 'A slot appears twice.')
  for (const slot of slots) {
    if (slot.k >= account!.slotCount) refuse(400, 'BAD_SLOT_PATH', 'A slot index is outside the account\'s slots.')
    const root = rootFromPath('sn', fromHex32(slot.inner), slot.k, slot.path.map(fromHex32))
    if (toHex(root) !== toHex(account!.slotRoot)) refuse(400, 'BAD_SLOT_PATH', 'A slot\'s path does not lead to the account\'s slot root.')
    if (await deps.chain.innerSeen(fromHex32(slot.inner))) refuse(409, 'INNER_SEEN', 'A slot was used before.')
  }
  let leafClass: 'own' | 'screened' | 'none' = 'none'
  if (body.attestation) {
    const attestation = parseNodeAttestation(body.attestation)
    if (!attestation) refuse(400, 'INVALID_ATTESTATION', 'The attestation is malformed.')
    const fields = {
      node: attestation!.node, account: body.account as string, accountNonce: body.nonce as number, expiryHeight: attestation!.expiryHeight,
      slots: slots.map(slot => ({ k: slot.k, inner: fromHex32(slot.inner), denom: slot.coin.denom, amount: BigInt(slot.coin.amount) })),
    }
    // Errata E-108: the own-funds leaf the proxy checks, at the account record's `slots_used` (release B's leaf has none); E-116: the screened leaf too.
    let slotsUsed: number | null = null
    try {
      slotsUsed = slotsUsedOf(await ownLeafFormOf(deps), account!)
    } catch (error) {
      if (error instanceof OwnLeafEncodingError) refuse(503, 'RELAY_UNAVAILABLE', 'This node cannot check return leaves on this proxy. Ask another node.', { kind: 'leaf_encoding_differs' }, 600)
      refuse(503, 'RELAY_UNAVAILABLE', 'This node cannot read the chain right now. Ask another node.', { kind: 'chain_unavailable' }, 30)
    }
    const [node, keys, registered] = await Promise.all([
      deps.chain.node(attestation!.node), deps.chain.nodeKeys(attestation!.node), deps.chain.attestRoot(attestation!.node, attestation!.root),
    ])
    const view = { now, nodeActive: () => !!node?.active && !snapshot.mode.emergencyExitOpen, attestVk: () => keys?.attestVk, registeredRoot: () => registered }
    const own = verifyNodeAttestation(deps.deployment, attestation!, ownFundsLeaf(deps.deployment, { ...fields, slotsUsed }), view)
    if (own.ok !== false) {
      // REVIEW1-node (own leaf twice), release B only: a return by standing order leaves the account's nonce alone (errata E-67), so an
      // own-funds leaf on it would leave every other own leaf of that nonce valid after it took the same own value. Own money goes home
      // with a signed return (it moves the nonce); an order's return carries a screened-return leaf (a return kit) or none. Errata E-108:
      // the leaf binds `slots_used`, which this return raises, so every other own leaf of the account dies with it: the leaf is taken.
      if (slotsUsed === null && isRecord(body.auth) && 'standing_order' in body.auth) {
        refuse(409, 'ORDER_RETURN_OWN_LEAF', 'A return by standing order takes a screened-return leaf or none; an own-funds leaf goes with a signed return.')
      }
      leafClass = 'own'
    } else {
      // Errata E-116: the screened leaf at the same count, where the proxy binds it (release C); release B's has none.
      const screened = verifyNodeAttestation(deps.deployment, attestation!, screenedReturnLeaf(deps.deployment, { ...fields, slotsUsed }), view)
      if (screened.ok === false) refuse(409, 'INVALID_ATTESTATION', 'The attestation does not hold for this return now (neither as an own-funds nor as a screened-return leaf). Ask for a new one.', { kind: own.error })
      leafClass = 'screened'
    }
  }
  // Own money under an open fast path skips every gate (I5); everything else is third-party money (D13).
  if (leafClass === 'own' && snapshot.config.ownFundsFastPath && !snapshot.mode.emergencyExitOpen) return
  if (!snapshot.mode.depositsOpen || snapshot.mimir.pauseDeposits) refuse(503, 'DEPOSITS_PAUSED', 'Third-party returns are paused on the network right now (Alarm, a pause, or the emergency exit).', {}, 600)
  // Errata E-132 (release C): so is a third-party return of a coin whose own solvency Alarm runs (`DepositsPaused` with `open` true).
  let alarmed: string | undefined
  try {
    alarmed = await coinInSolvencyAlarm(snapshot, slots.map(slot => slot.coin.denom), denom => deps.chain.lane(denom))
  } catch (error) {
    chainUnavailable('This node cannot read the coin\'s lane right now. Ask another node.', error)
  }
  if (alarmed !== undefined) refuse(503, 'DEPOSITS_PAUSED', 'Third-party returns of this coin are paused on the network right now (its solvency Alarm).', { kind: 'coin_solvency_alarm', denom: alarmed }, 600)
  if (snapshot.mode.depositCap !== undefined && snapshot.mode.depositCap > 0 && (snapshot.mode.depositsInWindow ?? 0) >= snapshot.mode.depositCap) {
    refuse(409, 'DEPOSIT_CAP', 'The hourly cap of new money is reached; a third-party return counts against it. Try again in the next window.', {}, 600)
  }
  for (const denom of new Set(slots.map(slot => slot.coin.denom))) {
    let config
    try {
      config = await deps.chain.denomConfig(denom)
    } catch (_error) {
      refuse(400, 'DENOM_DISABLED', 'This denomination is not configured in the Reserve.', { denom })
    }
    if (!config!.enabled) refuse(400, 'DENOM_DISABLED', 'This denomination is disabled in the Reserve.', { denom })
    if (slots.some(slot => slot.coin.denom === denom && BigInt(slot.coin.amount) < config!.minDeposit)) {
      refuse(400, 'BELOW_MINIMUM', 'A third-party return slot is below the denomination\'s minimum deposit.', { denom, min_deposit: config!.minDeposit.toString() })
    }
  }
  // E-52 (pass 14 review): at a zero unattested wait the proxy refuses a return without a leaf whatever `strict_screening` says,
  // after the same gates (the proxy's order: `third_party_gates`, then the wait of the return's class).
  if (leafClass === 'none' && admissionWindows(snapshot)?.effective_unattested === 0) {
    refuse(409, 'UNSCREENED_RETURN', 'The unattested wait is 0: a third-party return needs a node\'s screened-return or own-funds leaf (POST /attest/screened-return).')
  }
}

/**
 * Errata E-24 (freeze 3 v2.3): the payout addresses the proxy refuses when they are THORNode module accounts
 * (`config.refused_recipients`): a withdrawal's and a SLOW request's recipient, a veto's home and a redirect's home.
 */
const payoutAddressOf = (message: ParsedExecuteMsg): string | undefined => {
  const body = message.body
  if (message.variant === 'withdraw' || message.variant === 'slow_request') return body.recipient as string
  if (message.variant === 'queue_redirect_home') return body.home as string
  if (message.variant === 'veto' && 'home' in (body.action as Record<string, unknown>)) return ((body.action as { home: { home: string } }).home).home
  return undefined
}

/**
 * Errata E-75 (14), which ends (13)'s limit on dry runs: what /relay may have in the signer's one queue at a time, whatever it is: a dry run, an exit's dry run, or an unheld send,
 * from before its simulation until its block. Heartbeats, cranks, votes and the held sends wait behind them, one of each at a time, and a forged message costs its sender nothing, so
 * the router's 300 a minute was the only bound for what a client sent without `hold`. A real send holds the queue until its block (about 6 s), so the last of eight waits about a minute,
 * well inside the box's proxy timeout of 180 s; more than that waiting is more than the signer sends in that time. Past it `429 BUSY`: nothing was sent, so the client's inputs are free and it asks another node.
 */
export const MAX_RELAYS_IN_SIGNER_QUEUE = 8
const relaysInSignerQueue = new WeakMap<HopsSubmitter, number>()
const throughSignerQueue = async <T>(submitter: HopsSubmitter, work: () => Promise<T>): Promise<T> => {
  const waiting = relaysInSignerQueue.get(submitter) ?? 0
  if (waiting >= MAX_RELAYS_IN_SIGNER_QUEUE) refuse(429, 'BUSY', 'This node has too many messages waiting for its signer right now. Ask another node.', { kind: 'signer_busy' }, 30)
  relaysInSignerQueue.set(submitter, waiting + 1)
  try {
    return await work()
  } finally {
    relaysInSignerQueue.set(submitter, (relaysInSignerQueue.get(submitter) ?? 1) - 1)
  }
}

/**
 * Errata E-29: in Bunker-K and Bunker-P an exit goes to rescue if the owner set one, else home (`BunkerKDestination`); the node finds
 * it first from the reveal's own opening. The other exit rules need the dry run below.
 */
const checkExitMode = (snapshot: HopsSnapshot, message: ParsedExecuteMsg): void => {
  if (!snapshot.mode.bunkerK && !snapshot.mode.bunkerP) return
  if (rescueSet(message.body.opening as ExitOpeningJson) !== (message.body.to === 'rescue')) {
    refuse(409, 'BUNKER_DESTINATION', 'In this mode an exit goes to the rescue address if one is set, else home.')
  }
}

/**
 * Errata E-67 (freeze 3 v2.8; the pins of E-29 and E-31a are gone): in Normal and Alarm (the emergency exit included) an `exit_reveal`
 * pays `address` only if `address` itself locked every exited note (`exit_lock` sent from it) or sends the reveal, so a relayed reveal
 * needs the payee's own lock; and a reveal to home is refused for a note the owner's rescue wallet pinned in an earlier block (the rescue
 * pin, `exit_lock` with `hsalt`). No query answers either (the authorizations and the pins are keyed by the payee's and the rescue's own
 * addresses), so before it pays gas the node dry-runs the transaction it would send (the contract's own rules on the last committed block,
 * nothing broadcast): `ExitNotAuthorized` refuses with 409 `EXIT_NOT_AUTHORIZED`, `DestinationPinned` with 409 `DESTINATION_PINNED`, any
 * other refusal with 409 `CHAIN_REFUSED` and its kind; a dry run that gets no answer is `429 BUSY` (errata E-75 (14): nothing was sent). A rescue pin made in the
 * last block binds from the next one, which the dry run does not see yet: the client sends the reveal a block after its pin (E-34).
 */
const dryRunExit = async (deps: RelayDeps, snapshot: HopsSnapshot, entries: RelayEntry[], height: number): Promise<void> => {
  if (!deps.submitter.simulate) return
  try {
    await throughSignerQueue(deps.submitter, () => deps.submitter.simulate!(transactionOf(deps.deployment.proxy, snapshot.config, entries, height)))
  } catch (error) {
    if (error instanceof RelayRefusal) throw error
    if (!(error instanceof SubmissionFailedError)) {
      chainUnavailable('This node cannot check this exit against the chain right now. Ask another node.', error)
    }
    const name = refusalKindOf((error as SubmissionFailedError).log)
    if (name === 'ExitNotAuthorized') {
      refuse(409, 'EXIT_NOT_AUTHORIZED', 'The address this exit pays has not locked these notes itself. Send exit_lock from that address first (it authorizes the exit), then relay the reveal.')
    }
    if (name === 'DestinationPinned') refuse(409, 'DESTINATION_PINNED', 'The owner\'s rescue wallet pinned these notes to rescue. Reveal to the rescue address.')
    if (name === 'BunkerKDestination') refuse(409, 'BUNKER_DESTINATION', 'In this mode an exit goes to the rescue address if one is set, else home.')
    refuse(409, 'CHAIN_REFUSED', 'The chain would refuse this exit now. Nothing was sent.', name ? { kind: name } : {})
  }
}

/** Proofless messages with payees, whose screen writes the record: forged, they would fill it for free. */
const SCREENED_WITHOUT_PROOF = new Set(['veto', 'queue_redirect_home', 'sweep_home', 'account_call', 'agent_execute'])

/** Errata E-80: the signed calls, whose payees are free for the signer to choose: every other message's payee is bound (a proof names it, a veto, a redirect and a sweep open it). */
const SIGNED_CALLS = new Set(['account_call', 'agent_execute'])
export const hasSignedCall = (messages: ReadonlyArray<Pick<ParsedExecuteMsg, 'variant'>>): boolean => messages.some(message => SIGNED_CALLS.has(message.variant))

/** Errata E-80: the targets of signed calls a client (and an IPv6 /48) may have screened at this node in a UTC day. A call has 1 to 3 in the app's flows and 16 or more in a flood. */
export const DEFAULT_CALL_TARGETS_PER_CLIENT_PER_DAY = 1_000
export const DEFAULT_CALL_TARGETS_PER_NETWORK_PER_DAY = 4_000

/**
 * Errata E-80 (corrects E-75 (14)'s "one a block, paid, about 8 hours"): nothing bound how many different messages an account signs at one nonce. Each passed its dry run until one
 * landed, a call to a listed payee never landed at all, and each wrote up to 64 lines first: at the router's limits the record's reserve went in about 15 minutes, and the hard bound,
 * which stops exits and reject votes, in about an hour, from a few addresses and dusted accounts. So a relay with a signed call has two bounds of its own, here and at a held send:
 * its lines stop at seven eighths of the record's bounds (log.ts; so a flood ends signed calls to new payees at this node until the next UTC day at most, and withdrawals and reject
 * votes keep the rest), and at intake a client's daily allowance counts the targets it has screened (`charge`, in relayScreen.ts): past it `429 BUSY`, kind `call_allowance`, no line, and
 * the client asks another node. A table of allowances that is full lets the call go on: the record's own bound still holds, and strangers filling a table should not close it.
 */
export const screenRelayed = (screen: RelayScreen, messages: ParsedExecuteMsg[], intake?: { allowance: ScreenAllowance; client: string; metrics: V2RelayMetrics }): Promise<void> => {
  if (!hasSignedCall(messages)) return screen(messages)
  const charge = intake ? (targets: number) => {
    const refusal = intake.allowance.refusal(intake.client)
    if (refusal && refusal.reason !== 'full') {
      intake.metrics.count('hops.relay.call_allowance_spent')
      refuse(429, 'BUSY', 'This node has screened as many signed calls for you today as it does for one client. Ask another node.', { kind: 'call_allowance' }, 600)
    }
    if (!refusal) for (let count = 0; count < targets; count++) intake.allowance.take(intake.client)
  } : undefined
  return outsideRecordReserve(() => screen(messages, charge), SIGNED_CALL_RECORD_SHARE)
}

/**
 * Errata E-80: a held message that needs a screen and carries no proof is simulated before its screen at its send, as at intake (`dryRun`): a call whose nonce moved, or whose coins
 * are gone, can no longer land and writes nothing. A proof-carrying message holds its note, so it screens once; `submit` simulates it. A chain's refusal is final for the hold; no
 * answer has sent nothing and uses up no try.
 */
export const simulateBeforeHeldScreen = async (deps: Pick<RelayDeps, 'deployment' | 'monitor' | 'chain' | 'submitter'>, payload: RelayPayload): Promise<void> => {
  if (!deps.submitter.simulate || !payload.entries.some(entry => !entry.proof && SCREENED_WITHOUT_PROOF.has(entry.message.variant))) return
  try {
    const config = deps.monitor.snapshot()?.config
    if (!config) throw new Error('The proxy\'s configuration is not known now')
    await deps.submitter.simulate(transactionOf(deps.deployment.proxy, config, payload.entries, await deps.chain.height()), payload.funds ? { funds: payload.funds } : {})
  } catch (error) {
    if (error instanceof SubmissionFailedError) throw error
    throw new NothingSentError(error)
  }
}

/**
 * Errata E-75, review node-1 and the recheck of release B: a verified proof binds only what its statement names, and a signature only its own message: the other entries of a
 * relay, a funding's consent signature and a `fee_authorization` are not bound by it, and one proof with other bytes there was a new message each time. So before a relay
 * takes a place in the hold store the node dry-runs the transaction it would send, whole, each proof's `verify` included (as for an exit, E-67; nothing broadcast, nothing
 * paid): the contract's refusal answers 409 `CHAIN_REFUSED` with its kind. Before a screen too, for a signed message with payees: forged, it would fill the screening record
 * for free. No answer, or too many waiting (`throughSignerQueue`), is `429 BUSY`: nothing was sent, so the client's inputs are free and it asks another node.
 */
const dryRun = async (deps: RelayDeps, snapshot: HopsSnapshot, entries: RelayEntry[], funds: Coin[] | undefined, height: number): Promise<void> => {
  if (!deps.submitter.simulate) return
  try {
    await throughSignerQueue(deps.submitter, () => deps.submitter.simulate!(transactionOf(deps.deployment.proxy, snapshot.config, entries, height), funds ? { funds } : {}))
  } catch (error) {
    if (error instanceof RelayRefusal) throw error
    if (!(error instanceof SubmissionFailedError)) {
      chainUnavailable('This node cannot check this message against the chain right now. Ask another node.', error)
    }
    const name = refusalKindOf((error as SubmissionFailedError).log)
    refuse(409, 'CHAIN_REFUSED', 'The chain would refuse this message now. Nothing was held and nothing was sent.', name ? { kind: name } : {})
  }
}

/** Errata E-75 (14): why the batch intake takes no place: the same rule as a hold (nothing was sent), so each answer frees the client's inputs or names what holds them. */
const batchRefused = (error: unknown): never => {
  if (error instanceof BatchFullError) refuse(429, 'BUSY', 'This node collects no more actions for a batch right now. Ask another node.', { kind: 'batch_full' }, 60)
  return holdRefused(error)
}

/** Why a hold takes no place: every answer means nothing was sent, so each is typed and frees the client's inputs at once (a 5xx may have reached the chain, for the SDK and the app). */
const holdRefused = (error: unknown): never => {
  if (error instanceof HoldSpendHeldError) refuse(409, 'NULLIFIER_HELD', 'A note or the signed call of this action is held here already, in another message. Nothing more was held.')
  if (!(error instanceof HoldFullError)) refuse(429, 'BUSY', 'This node cannot store a held message right now. Ask another node.', { kind: 'hold_store' }, 60)
  // Review node-1: this client has as many holds here as one client may; a typed refusal, so that it asks another node at once.
  if ((error as HoldFullError).reason === 'client') refuse(429, 'BUSY', 'This node holds as many messages for you as it holds for one client. Ask another node.', { kind: 'hold_quota' }, 600)
  // E-75: a node at its hold limits (entries, bytes, the disk guard) refuses rather than sending at once what the client asked to hold.
  return refuse(429, 'BUSY', 'This node holds no more messages right now. Ask another node.', { kind: 'hold_full' }, 600)
}

/**
 * Errata E-75 (finding 01 of Rujira's review): a creation (`create_account`, `fund` with `create`) carries the safe key's proof of
 * possession, `pop_safe`, over the address its parameters derive and their salt: spec §7.2 row 26 in `create_account`, and since errata
 * E-77 (2) row 26f in a `fund`, which also names the fund's nullifiers. The proxy refuses a creation whose proof does not verify
 * (`InvalidSignature`); the node checks it first, so a creation under someone else's safe key (a squatting attempt) costs it no gas. The address
 * is the proxy's: `Instantiate2` of `config.account_code_checksum` under the proxy with the salt (a `fund` names it in `account` too, which
 * the proxy checks against the same derivation).
 */
export const checkCreationPop = (deployment: Deployment, config: Pick<HopsConfig, 'accountCodeChecksum'>, message: ParsedExecuteMsg): void => {
  const params = (message.variant === 'create_account' ? message.body.params : message.body.create) as Record<string, unknown> | null | undefined
  if (!params) return
  const salt = accountSaltOf(deployment.deploymentId, params)
  const prefix = deployment.proxy.slice(0, deployment.proxy.lastIndexOf('1'))
  const account = config.accountCodeChecksum ? instantiate2Address(config.accountCodeChecksum, deployment.proxy, salt, prefix)
    : message.variant === 'fund' ? message.body.account as string : undefined
  if (account === undefined) refuse(503, 'RELAY_UNAVAILABLE', 'The account code checksum cannot be read now.', {}, 30)
  if (message.variant === 'fund' && account !== message.body.account) {
    refuse(400, 'ACCOUNT_ADDRESS_MISMATCH', 'The account named is not the one these creation parameters derive.')
  }
  const digest = message.variant === 'fund'
    ? accountCreateFundDigest(deployment, account!, salt, (message.body.nullifiers as string[]).map(fromHex32))
    : accountCreateDigest(deployment, account!, salt)
  if (!slhVerify(SLH_DSA_SHA2_128S, digest, fromBase64(params.pop_safe as string), fromHex32(params.safe_vk as string))) {
    refuse(400, 'INVALID_SIGNATURE', 'The safe key\'s proof of possession (pop_safe) does not verify for this account. Nothing was sent.', { kind: 'pop_safe' })
  }
}

/**
 * Errata E-129 (release C's cut of cb8f5e1, `vetoOpen`): a veto is good at any nonce not ahead of the account's, so a message that moved the
 * nonce (a thief's sweep request with the phrase's safe key, say) no longer voids a veto the owner signed. With no nonce to tell a fresh veto
 * from a replay (one whose pending change is gone, `NoPendingUpdate`), the node dry-runs the veto alone before it pays for it, which also
 * says a wrong key (`InvalidSignature`) before gas. Release B keeps the exact nonce (`NONCED`).
 */
const checkOpenVeto = async (deps: RelayDeps, snapshot: HopsSnapshot, message: ParsedExecuteMsg, height: number): Promise<void> => {
  const account = await deps.chain.account(message.body.account as string)
  if (!account) refuse(409, 'UNKNOWN_ACCOUNT', 'This is not a Spending account of this proxy.')
  if ((message.body.nonce as number) > account!.nonce) refuse(409, 'BAD_NONCE', 'A veto\'s nonce may not be ahead of the account\'s. Sign again with its current nonce.', { nonce: account!.nonce })
  if (!deps.submitter.simulate) return
  try {
    await throughSignerQueue(deps.submitter, () => deps.submitter.simulate!(transactionOf(deps.deployment.proxy, snapshot.config, [{ message }], height)))
  } catch (error) {
    if (error instanceof RelayRefusal) throw error
    if (!(error instanceof SubmissionFailedError)) chainUnavailable('This node cannot check this veto against the chain right now. Ask another node.', error)
    const name = refusalKindOf((error as SubmissionFailedError).log)
    if (name === 'NoPendingUpdate') refuse(409, 'NO_PENDING_UPDATE', 'The account has no waiting change with this id: it was applied, vetoed or never made. Nothing was sent.')
    refuse(409, 'CHAIN_REFUSED', 'The chain would refuse this veto now. Nothing was sent.', name ? { kind: name } : {})
  }
}

/** Account messages that carry the account's nonce: refused at once when it moved (the contract's `BadNonce`). */
const NONCED = new Set(['account_call', 'set_standing_order', 'revoke_standing_order', 'refresh_slots', 'policy_update', 'policy_veto',
  'sweep_home_request', 'sweep_home'])

/** Every message checked against the chain now; each proof verified independently. The entries to send, with the statements. */
const precheck = async (deps: RelayDeps, snapshot: HopsSnapshot, requests: Array<{ message: ParsedExecuteMsg; proof?: Uint8Array }>):
  Promise<{ entries: RelayEntry[]; statements: Array<ZkStatement | undefined> }> => {
  const minMargin = deps.minExpiryMarginBlocks ?? DEFAULT_MIN_EXPIRY_MARGIN_BLOCKS
  const statements: Array<ZkStatement | undefined> = []
  const entries: RelayEntry[] = []
  // The chain's height now (the monitor's last reading may trail it by a few blocks).
  const now = await deps.chain.height()
  for (const { message, proof } of requests) {
    const expiry = expiryOf(message)
    if (expiry !== undefined && (expiry < now + minMargin || expiry > now + snapshot.config.maxExpiryDelta)) {
      refuse(409, 'EXPIRED', 'The message expires too soon (or too far ahead) to be relayed.', { height: now })
    }
    if (createsAccount(message)) checkCreationPop(deps.deployment, snapshot.config, message)
    const payout = payoutAddressOf(message)
    if (payout !== undefined && snapshot.config.refusedRecipients.includes(payout)) {
      refuse(400, 'INVALID_RECIPIENT', 'THORNode refuses payments to this module account, so the proxy refuses the payout. Pay another address.')
    }
    if (ZK_ACTIONS.has(message.variant)) {
      const checked = await checkZk(deps, snapshot, message, proof!)
      statements.push(checked.statement)
      entries.push({ message, proof: checked.proof })
    } else {
      statements.push(undefined)
      if (message.variant === 'prove_second') {
        entries.push({ message, proof: await checkSecondProof(deps, snapshot, message, proof!, now) })
        continue
      }
      entries.push({ message })
      if (message.variant === 'return') await checkReturn(deps, snapshot, message, now)
      else if (message.variant === 'exit_reveal' && (message.body.notes as Array<{ index: number }>).some(note => deps.exitedNote?.(note.index))) {
        // An honest note exits once (its nullifier is then spent): a second exit is the G-5 pattern, never relayed.
        refuse(409, 'NOTE_EXITED', 'This note has exited already.')
      }
      else if (message.variant === 'exit_reveal') checkExitMode(snapshot, message)
      else if (message.variant === 'policy_veto' && vetoOpen(snapshot)) await checkOpenVeto(deps, snapshot, message, now)
      else if (NONCED.has(message.variant)) {
        const account = await deps.chain.account(message.body.account as string)
        if (!account) refuse(409, 'UNKNOWN_ACCOUNT', 'This is not a Spending account of this proxy.')
        if (account!.nonce !== message.body.nonce) refuse(409, 'BAD_NONCE', 'The account\'s nonce has moved. Sign again with its current nonce.', { nonce: account!.nonce })
      }
    }
  }
  // E-67: a relay with an exit is dry-run whole (an audit it carries lands before the reveal), after every other check passed.
  if (entries.some(entry => entry.message.variant === 'exit_reveal')) await dryRunExit(deps, snapshot, entries, now)
  return { entries, statements }
}

const sponsorshipRefused = (answer: SponsorshipRefusal | SponsorshipGrant): answer is SponsorshipRefusal => 'status' in answer

/** A call that pays the node a relayer fee: fee-bearing work (relayed below the balance floor too). */
const relayerFeeOf = (message: ParsedExecuteMsg): boolean =>
  (message.variant === 'account_call' || message.variant === 'agent_execute') && message.body.relayer_fee !== null && message.body.relayer_fee !== undefined

/** The funds a relay attaches: the account creation fee for each new account (sponsored by the node, §8.7). */
const fundsOf = (snapshot: HopsSnapshot, messages: ParsedExecuteMsg[]): Coin[] | undefined => {
  const creations = messages.filter(createsAccount).length
  if (!creations) return undefined
  const fee = snapshot.config.accountCreationFee
  if (!fee) refuse(503, 'RELAY_UNAVAILABLE', 'The account creation fee cannot be read now.', {}, 30)
  if (creations > 1 || messages.length > 1) refuse(400, 'ONE_CREATION_PER_RELAY', 'An account is created alone in its relay.')
  return [{ denom: fee!.denom, amount: fee!.amount }]
}

/** Sends a payload as one transaction (E-20: each proof's `verify` before its proxy message), with the configuration in force now. */
export const submitPayload = async (deps: Pick<RelayDeps, 'deployment' | 'monitor' | 'chain' | 'submitter' | 'onSubmitted'>, payload: RelayPayload) => {
  const config = deps.monitor.snapshot()?.config
  if (!config && payload.entries.some(entry => entry.proof)) throw new NothingSentError('The proxy\'s configuration is not known now')
  const height = await deps.chain.height().catch(error => { throw new NothingSentError(error) })
  const messages = config ? transactionOf(deps.deployment.proxy, config, payload.entries, height) : payload.entries.map(entry => entry.message.canonical)
  const submission = await deps.submitter.submit(messages, payload.funds ? { funds: payload.funds } : {})
  deps.onSubmitted?.(submission.txHash, payload.entries.map(entry => entry.message), submission.height)
  return submission
}

export const relayRequest = async (deps: RelayDeps, body: unknown, client: string): Promise<HttpAnswer> => {
  const metrics = deps.metrics ?? noRelayMetrics
  const outcome = (name: string) => metrics.count(`hops.relay.${name}`)
  // Errata E-75, review node-4: a grant taken comes back on every way out that holds and sends nothing (the store, a read, the batch).
  let grant: SponsorshipGrant | undefined
  try {
    const request = parseRelayRequest(body)
    if (!request) refuse(400, 'INVALID_REQUEST', 'Give { msgs: [1 to 4 messages], hold?: { max_blocks }, batch?: bool, receipt_tags?: [one 32-byte hex tag per message] }.')
    const requests: Array<{ message: ParsedExecuteMsg; proof?: Uint8Array }> = []
    request!.msgs.forEach((raw, index) => {
      let parsed: { message: ParsedExecuteMsg; proof?: Uint8Array }
      try {
        parsed = parseRelayMessage(raw, `msgs[${index}]`)
      } catch (error) {
        return refuse(400, 'INVALID_MESSAGE', 'A message does not match the proxy\'s schema (a ZK action and prove_second carry their proof).',
          { path: error instanceof SchemaError ? error.path : `msgs[${index}]` })
      }
      const message = parsed.message
      if (!RELAYABLE.has(message.variant)) refuse(400, 'NOT_RELAYABLE', 'A node does not relay this message.', { variant: message.variant })
      // Errata E-67: a rescue pin is the rescue wallet's own lock (its `Rd` is the sender's); relayed, it would pin nothing and publish `hsalt`.
      if (message.variant === 'exit_lock' && message.body.hsalt !== null && message.body.hsalt !== undefined) {
        refuse(400, 'RESCUE_PIN_NOT_RELAYED', 'A lock with hsalt pins only when the rescue wallet sends it itself; relayed it would pin nothing and publish hsalt. Send it from the rescue address.')
      }
      const relayer = boundRelayer(message)
      if (relayer !== undefined && relayer !== deps.operator) refuse(403, 'RELAYER_MISMATCH', 'This action binds another node. Send it to that node.')
      requests.push(parsed)
    })
    const messages = requests.map(item => item.message)
    // Partner receipts for a 200 answer (receiptSigner.ts): only when the client sent tags and this node gives receipts.
    const tags = request!.receiptTags
    // FU-L9: each receipt carries the height the node took the messages at (`acceptedHeight`, read below before anything is held, offered or
    // sent), never a reading made after the transaction landed: partner-verify requires the landing at or above it (verify.ts height_mismatch).
    let acceptedHeight: number | undefined
    const withReceipts = (answer: Record<string, unknown>, disposition: Disposition, duplicate: boolean | readonly boolean[] = false): Record<string, unknown> =>
      tags && deps.receipts ? { ...answer, partner_receipts: deps.receipts.receiptsFor({ tags, messages, disposition, duplicate, acceptedHeight }) } : answer
    // A first bound before anything is read or verified: the messages and their proofs (their `verify` adds the public inputs).
    const lower = requests.reduce((total, item) => total + Buffer.byteLength(canonicalJson(item.message)) + PER_MESSAGE_OVERHEAD +
      (item.proof ? Math.ceil(item.proof.length / 3) * 4 + PER_MESSAGE_OVERHEAD : 0), TX_OVERHEAD)
    if (lower > MAX_TX_BYTES) refuse(413, 'TOO_LARGE', 'These messages do not fit one transaction.')
    const gate = deps.monitor.signerGate(deps.submitter.address)
    if (gate.open === false) {
      if (gate.reason === 'node_standby') refuse(503, 'NODE_STANDBY', 'This node is on standby and relays nothing until a churn gives it a slot. Ask another node.')
      refuse(503, 'RELAY_UNAVAILABLE', 'This node cannot relay right now. Ask another node.', { kind: gate.reason }, 30)
    }
    const snapshot = deps.monitor.snapshot()!
    // Errata E-10: under the rescue build only what it takes goes out (contract.rs `rescue_allows`): exits, sweeps home, Safe-key account calls,
    // headers, the queue's ways home. Anything else is refused before gas, finally (the build refuses it with `Unauthorized`).
    // E-129: release C's rescue build after the external audit takes a veto too.
    const notInRescue = isRescueBuild(snapshot) ? messages.find(message => !rescueAllows({ [message.variant]: message.body }, { policyVeto: vetoOpen(snapshot) })) : undefined
    if (notInRescue) {
      refuse(409, 'RESCUE_BUILD', 'The Reserve runs its rescue build: only exits, sweeps home and the Safe key\'s account calls go through.', { variant: notInRescue.variant })
    }
    // E-2: only new accounts pause.
    if (newAccountsPaused(snapshot) && messages.some(createsAccount)) {
      refuse(503, 'NEW_ACCOUNTS_PAUSED', 'New Spending accounts are paused on the network right now; existing ones are not affected.', {}, 600)
    }
    const funds = fundsOf(snapshot, messages)
    const { entries, statements } = await precheck(deps, snapshot, requests)
    // The transaction as it will be sent (each proof's verify with its public inputs): it must fit.
    if (transactionBytes(transactionOf(deps.deployment.proxy, snapshot.config, entries, await deps.chain.height())) > MAX_TX_BYTES) {
      refuse(413, 'TOO_LARGE', 'These messages and their proofs do not fit one transaction.')
    }
    const expiries = messages.map(expiryOf).filter((value): value is number => value !== undefined)
    const expiry = expiries.length ? Math.min(...expiries) : undefined
    // Aggregation: ZK actions that ask for it, below V2 (large ones stay single and watched), when this node can batch now.
    // E-27: the aggregation verifier in force at the actions' expiry decides whether this node can batch them.
    // Errata E-75 (14): too near its expiry for a proof, and a batch expires with its lowest member: it goes out at once, as any that cannot be batched.
    const batched = !!request!.batch && expiry !== undefined && expiry >= await deps.chain.height() + BATCH_EXPIRY_MARGIN_BLOCKS && !!deps.batch?.available(expiry) && messages.every(message => ZK_ACTIONS.has(message.variant) && !createsAccount(message)) &&
      (await Promise.all(messages.map(async message =>
        message.variant === 'merge' || BigInt(message.body.amount as string) <= await deps.chain.watchThreshold(message.body.denom as string)))).every(Boolean)
    // Errata E-75, the recheck: a second proof is never held: it answers a challenge, which has a clock and no privacy to gain, and `prove_second` names an id in no statement,
    // so one second proof under other ids would be a new message each time. It goes out at once, and a chain's refusal costs nothing (a send is simulated first).
    let holdBlocks = request!.hold && deps.holds && !batched && !messages.some(message => message.variant === 'prove_second')
      ? Math.min(request!.hold.maxBlocks, deps.maxHoldBlocks ?? DEFAULT_MAX_HOLD_BLOCKS) : undefined
    // Review proxy-3: a node the coming churn can take out holds only until before it; inside the margin it takes no hold, and the client asks another node
    // (a typed refusal: nothing was sent, so its inputs are free for a new proof at once).
    if (holdBlocks && deps.holdLimit) {
      const height = await deps.chain.height()
      const limit = await deps.holdLimit(height)
      if (limit !== undefined) {
        if (height >= limit) refuse(429, 'BUSY', 'This node may leave the active set at the coming churn and takes no new hold now. Ask another node.', { kind: 'hold_churn' }, 60)
        holdBlocks = Math.min(holdBlocks, limit - height)
      }
    }
    // The recheck: while the reader is behind the queue sends nothing and the held message would die at its window, with the client told `held`: it asks another node at once.
    if (holdBlocks && deps.readerCurrent && !await deps.readerCurrent().catch(() => false)) {
      refuse(429, 'BUSY', 'This node\'s reading of the chain is behind and it takes no new hold now. Ask another node.', { kind: 'chain_behind' }, 60)
    }
    const payload: RelayPayload = { entries, ...(funds ? { funds } : {}) }
    // Counts as proved only past the dry run below (a client's other bytes never reach the store): a message that spends nothing costs nothing to sign, and takes at most half of it.
    const proven = !!deps.submitter.simulate && entries.some(entry => entry.proof)
    // What the store would say comes first: a copy needs no dry run, and a full store or a spent quota should not pay for one.
    let look: 'copy' | 'new' | undefined
    if (holdBlocks !== undefined) {
      try {
        look = deps.holds!.peek(payload, await deps.chain.height(), holdBlocks, expiry, { client, proven })
      } catch (error) {
        holdRefused(error)
      }
    }
    // Partner receipts (partner-spec §5, VERIFY2 M1): a message this node holds already that is sent at once beside its hold ("Send now", or
    // in a batch) still goes out, but earns no second receipt: null for each message of it that is the held copy, spends a held note or
    // carries a held signed call. Only one of them can land; otherwise one action could earn a `held` and a `submitted` receipt under two tags.
    let heldAlready: boolean | boolean[] = false
    if (holdBlocks === undefined && deps.holds && tags && deps.receipts) {
      const already = deps.holds.held(payload, await deps.chain.height())
      if (already && 'copy' in already) heldAlready = true
      else if (already && 'spends' in already) {
        const spent = new Set(already.spends)
        heldAlready = messages.map(message => spendsOf(message).some(spend => spent.has(spend)))
      }
    }
    // Errata E-75 (14): the intake likewise, before a dry run is paid for.
    const offered = batched ? entries.map((entry, index) => ({ message: entry.message, statement: statements[index]!, proof: entry.proof!.proof })) : undefined
    if (offered) {
      try {
        deps.batch!.check(offered)
      } catch (error) {
        batchRefused(error)
      }
    }
    // An exit was dry-run above.
    if (!messages.some(message => message.variant === 'exit_reveal') &&
        (look === 'new' || offered || (look === undefined && entries.some(entry => !entry.proof && SCREENED_WITHOUT_PROOF.has(entry.message.variant))))) {
      await dryRun(deps, snapshot, entries, funds, await deps.chain.height())
    }
    if (deps.screen) await screenRelayed(deps.screen, messages, deps.callTargetAllowance ? { allowance: deps.callTargetAllowance, client, metrics } : undefined)
    // D17: the sponsorship policy for a creation, the quotas for fee-less relays, and the balance floor for everything that pays nothing.
    if (deps.sponsorship) {
      const feeBearing = entries.some(entry => entry.proof) || messages.some(relayerFeeOf)
      const feeless = messages.filter(message => FEELESS_VARIANTS.has(message.variant)).length
      if (funds || feeless > 0 || !feeBearing) {
        const denom = snapshot.config.accountCreationFee?.denom ?? 'rune'
        let balance: bigint
        try {
          balance = (await deps.chain.balances(deps.submitter.address)).get(denom) ?? 0n
        } catch (_error) {
          refuse(503, 'RELAY_UNAVAILABLE', 'This node cannot read its own balance right now. Ask another node.', { kind: 'chain_unavailable' }, 30)
        }
        const floorRefusal: SponsorshipRefusal = { status: 503, code: 'RELAY_UNAVAILABLE', kind: 'balance_floor', retryAfter: 3_600 }
        const answer: SponsorshipRefusal | SponsorshipGrant | undefined = funds
          ? deps.sponsorship.sponsor(messages.some(message => message.variant === 'create_account') ? 'create_account' : 'fund_create', client, funds[0], balance!)
          : feeless > 0 ? deps.sponsorship.feeless(client, feeless, balance!)
            : deps.sponsorship.belowFloor(balance!) ? floorRefusal : undefined
        if (answer !== undefined) {
          if (sponsorshipRefused(answer)) {
            refuse(answer.status, answer.code, answer.code === 'SPONSORSHIP_PAUSED' ? 'This node sponsors no account creations right now (its budget or balance). Ask another node.'
              : answer.code === 'SPONSORSHIP_LIMIT' ? 'This node sponsors no more account creations for you today.'
                : answer.code === 'RELAY_QUOTA' ? 'This node relays no more fee-less messages for you today.'
                  : 'This node relays only fee-bearing work right now (its relayer balance is at its floor). Ask another node.', { kind: answer.kind }, answer.retryAfter)
          } else {
            grant = answer
          }
        }
      }
    }
    // FU-L9: the node's last reading as it takes the messages, before the hold, the batch or the submission (the reading moves on while the
    // submitter waits for the block, so one read after the landing would lie above it).
    acceptedHeight = tags && deps.receipts ? deps.receipts.height() : undefined
    if (offered) {
      let window: { submitAfter: number; submitBefore: number } | undefined
      const now = await deps.chain.height()
      try {
        window = deps.batch!.offer(offered, now)
      } catch (error) {
        batchRefused(error)
      }
      outcome('batched')
      return { status: 200, body: withReceipts({ status: 'held', submit_after: window!.submitAfter, submit_before: window!.submitBefore }, 'batched', heldAlready) }
    }
    if (holdBlocks !== undefined) {
      let held: { submitAfter: number; submitBefore: number; duplicate?: true } | undefined
      try {
        const given = grant
        held = deps.holds!.add(payload, await deps.chain.height(), holdBlocks, expiry, { client, proven, ...(given ? { onDrop: () => given.giveBack() } : {}) })
      } catch (error) {
        holdRefused(error)
      }
      if (held) {
        // A copy of a message held already took no place: its grant goes back.
        if (held.duplicate) grant?.giveBack()
        outcome('held')
        // A copy of a message this node holds already gets no receipt (partner-spec §5): otherwise one held call relayed again under other
        // tags would earn receipts for several partners.
        // FU-N12: the hold's status token (POST /relay/held), so its holder reads the transaction hash from this node once it is sent.
        let token: string | undefined
        try {
          token = deps.holds!.statusToken(payload)
        } catch (_error) { /* the key could not be written: held all the same, with no token (the client reads the chain as before) */ }
        return { status: 200, body: withReceipts({ status: 'held', submit_after: held.submitAfter, submit_before: held.submitBefore, ...(token ? { hold_token: token } : {}) }, 'held', held.duplicate === true) }
      }
    }
    try {
      const submission = await throughSignerQueue(deps.submitter, () => submitPayload(deps, payload))
      outcome('submitted')
      // FU-L9: never above the block it landed in (a reading taken before the broadcast is below it already).
      if (submission.height !== undefined && acceptedHeight !== undefined && acceptedHeight > submission.height) acceptedHeight = submission.height
      // The submitter returns once the transaction is in a block with code 0: the height saves a client asking a chain API about its own hash (finding 14).
      return { status: 200, body: withReceipts({ status: 'submitted', tx_hash: submission.txHash, ...(submission.height !== undefined ? { height: submission.height } : {}) }, 'submitted', heldAlready) }
    } catch (error) {
      if (error instanceof SubmissionFailedError) {
        grant?.giveBack()
        const name = refusalKindOf(error.log)
        // WH-H17: why, too (a bounded set: the contract's error names and chain_halted), so an incident can be read from the log.
        outcome('chain_refused')
        outcome(`chain_refused.${metricKindOf(name)}`)
        return { status: 409, body: { error: 'The chain refused this action. Nothing was paid for it.', code: 'CHAIN_REFUSED', ...(name ? { kind: name } : {}) } }
      }
      // Errata E-75 (14): no answer from the chain before the broadcast. Nothing went out, so the client's inputs are free at once: a 5xx may have reached the chain.
      if (error instanceof NothingSentError) chainUnavailable('This node gets no answer from the chain right now. Nothing was sent. Ask another node.', error)
      throw error
    }
  } catch (error) {
    grant?.giveBack()
    if (error instanceof RelayRefusal) {
      const code = String(error.answer.body.code).toLowerCase()
      outcome(`refused.${code}`)
      // WH-H17: a dry run the chain would refuse, by its kind as well.
      if (code === 'chain_refused') outcome(`refused.chain_refused.${metricKindOf(error.answer.body.kind)}`)
      return error.answer
    }
    if (error instanceof VerifierUnavailableError) {
      outcome('verifier_unavailable')
      return { status: 503, body: { error: 'This node cannot verify proofs right now. Ask another node.', code: 'RELAY_UNAVAILABLE', kind: 'verifier_unavailable' }, retryAfter: 30 }
    }
    outcome('error')
    return { status: 503, body: { error: 'This node cannot relay right now. Ask another node.', code: 'RELAY_UNAVAILABLE' }, retryAfter: 30 }
  }
}
