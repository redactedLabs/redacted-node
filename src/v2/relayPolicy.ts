import { fromBech32 } from '@cosmjs/encoding'

import { FIELD_HEX } from './types'
import { parseV2FeeAuthorization } from './feePolicy'

const PROOF_HEX = /^[0-9a-f]{512}$/
const UINT = /^(0|[1-9]\d*)$/
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const MAX_U128 = (1n << 128n) - 1n
const MAX_RELAYER_FEE_BPS = 1_000n
const ZERO_RELAYER_FEE_ERROR = 'Withdrawals, Reserve transfers and calls that attach no coins carry no relayer fee'
const FEE_DENOMINATOR = 10_000n
/**
 * The K network's rule (legacy: the K relayer, src/api.ts, and its sub-wallet; the HOPS Strict node never loads this file): its
 * sub-wallet takes an amount of 0 in `thorchain_deposit` only for a liquidity withdrawal, and this mirror refuses what that contract
 * refuses. Release C's E-91 (any memo at amount 0) is the Strict proxy's and sub-wallet's rule; the Strict node follows it in
 * screening/memo.ts and hops/node/relayScreen.ts (HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS). Widening this mirror would only relay calls
 * the K contract refuses.
 */
const ZERO_AMOUNT_LP_WITHDRAWAL = /^-:([A-Z0-9][A-Z0-9._/-]{0,127}):(0|[1-9]\d*)$/

export type V2RelayAction =
  | 'register_control'
  | 'withdraw'
  | 'transfer_to_subwallet'
  | 'merge_reserve_notes'
  | 'create_subwallet'
  | 'call_subwallet'
  | 'shield_from_subwallet'

export type V2RelayPolicy = {
  addressPrefix: string
  minFees: ReadonlyMap<string, bigint>
  // Load only from the attested proxy's config, never from relay requests.
  callRelayerFeeCaps?: ReadonlyMap<string, bigint>
  sponsoredActions: ReadonlySet<V2RelayAction>
  /**
   * The operator's cap on one sponsored registration
   * (REDACTED_REGISTRATION_SPONSOR_MAX_FEE); present when registration is
   * sponsored. The fee paid is the chain's, read per registration.
   */
  registrationMaxFee?: { denom: string; amount: string }
  /**
   * The attested proxy config has a fee policy version: the audit-fix
   * build's one fee rule (a config with a per-product registry is refused at
   * startup, feePolicy.ts). Then:
   * - withdraw, transfer_to_subwallet and call_subwallet may carry the
   *   optional proof-bound `fee_authorization`;
   * - `create_subwallet` has no `salt` (D2: the contract derives it from the
   *   consumed note's nullifier) and a body that still carries one is refused;
   * - withdrawals, funding transfers and calls that attach no coins carry no
   *   relayer fee (the contract's FeeFreeActionRequiresZeroRelay).
   * Legacy deployments (no fee policy) keep their previous rules.
   */
  feeAuthorization?: boolean
  /**
   * D12: the deployment takes own-funds attestations on shields (the node's
   * startup self-check of `own_funds_attestation_digest`, K mode). Then a
   * `shield_from_subwallet` may carry `own_funds` ({node, expiry_height,
   * signature}: shape only here, the contract verifies it); otherwise a shield
   * that carries one is refused, as before.
   */
  ownFunds?: boolean
  maxCiphertextBytes: number
  maxMessageBytes: number
  maxCalls: number
}

export type ValidatedV2Relay = {
  action: V2RelayAction
  message: Record<string, unknown>
  nullifiers: string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, keys: string[], name: string): void => {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`Invalid ${name} fields`)
  }
}

const field = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !FIELD_HEX.test(value)) throw new Error(`Invalid ${name}`)
  return value
}

const uint = (value: unknown, name: string, positive = false): bigint => {
  if (typeof value !== 'string' || value.length > 39 || !UINT.test(value)) {
    throw new Error(`Invalid ${name}`)
  }
  const parsed = BigInt(value)
  if (parsed.toString() !== value || parsed > MAX_U128 || (positive && parsed === 0n)) {
    throw new Error(`Invalid ${name}`)
  }
  return parsed
}

const isZeroAmountThorchainLiquidityWithdrawal = (amount: bigint, memo: string): boolean => {
  if (amount !== 0n) return false
  const match = memo.match(ZERO_AMOUNT_LP_WITHDRAWAL)
  if (!match) return false
  const bps = BigInt(match[2])
  return bps >= 1n && bps <= 10_000n
}

const height = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error('Invalid expiry height')
  return Number(value)
}

const proof = (value: unknown, name = 'proof'): string => {
  if (typeof value !== 'string' || !PROOF_HEX.test(value)) throw new Error(`Invalid ${name}`)
  return value
}

const base64 = (value: unknown, name: string, maxBytes: number, allowEmpty = false): string => {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || !BASE64.test(value)) {
    throw new Error(`Invalid ${name}`)
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > maxBytes || (!allowEmpty && bytes.length === 0)) throw new Error(`Invalid ${name}`)
  if (bytes.toString('base64') !== value) throw new Error(`Invalid ${name}`)
  return value
}

const denom = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 128 ||
    !/^[A-Za-z0-9]/.test(value) || /[^A-Za-z0-9/:._-]/.test(value)
  ) {
    throw new Error('Invalid denomination')
  }
  return value
}

const address = (value: unknown, prefix: string, name: string): string => {
  if (typeof value !== 'string' || value.length > 128) throw new Error(`Invalid ${name}`)
  try {
    const decoded = fromBech32(value)
    if (decoded.prefix !== prefix || ![20, 32].includes(decoded.data.length)) {
      throw new Error('wrong network')
    }
  } catch (_error) {
    throw new Error(`Invalid ${name}`)
  }
  return value
}

const coin = (value: unknown, name: string): { denom: string; amount: string } => {
  if (!isRecord(value)) throw new Error(`Invalid ${name}`)
  exactKeys(value, ['denom', 'amount'], name)
  return { denom: denom(value.denom), amount: uint(value.amount, `${name} amount`, true).toString() }
}

export const parseV2RegistrationFee = (value: unknown): { denom: string; amount: string } =>
  coin(value, 'on-chain registration fee')

/** Registration has no expiry in the contract; only this exact schema is exempt. */
export const validateV2RegistrationMessage = (
  value: unknown, maxCiphertextBytes = 4096,
): { commitment: string; encrypted_note: string; proof: string } => {
  if (!isRecord(value)) throw new Error('Invalid registration message')
  exactKeys(value, ['register_control'], 'registration message')
  const body = value.register_control
  if (!isRecord(body)) throw new Error('Invalid registration action')
  exactKeys(body, ['commitment', 'encrypted_note', 'proof'], 'registration')
  return {
    commitment: field(body.commitment, 'commitment'),
    encrypted_note: base64(body.encrypted_note, 'encrypted note', maxCiphertextBytes),
    proof: proof(body.proof),
  }
}

const coins = (value: unknown, name: string): Array<{ denom: string; amount: string }> => {
  if (!Array.isArray(value) || value.length > 16) throw new Error(`Invalid ${name}`)
  const parsed = value.map((item, index) => coin(item, `${name} ${index}`))
  const unique = new Set(parsed.map(item => item.denom))
  if (unique.size !== parsed.length) throw new Error(`Invalid ${name}`)
  if (parsed.some((item, index) => index > 0 && parsed[index - 1].denom >= item.denom)) {
    throw new Error(`Invalid ${name}`)
  }
  return parsed
}

export const parseV2CallRelayerFeeCaps = (value: unknown): ReadonlyMap<string, bigint> => {
  // Older proxy configurations omit this field and retain the 10% rule.
  if (value === undefined) return new Map()
  const parsed = coins(value, 'on-chain call relayer fee caps')
  for (const item of parsed) {
    // Match the proxy's valid_native_denom: 3–128 ASCII bytes, alphabetic first.
    if (item.denom.length < 3 || !/^[A-Za-z]/.test(item.denom)) {
      throw new Error('Invalid on-chain call relayer fee cap denomination')
    }
  }
  return new Map(parsed.map(item => [item.denom, BigInt(item.amount)]))
}

const thorchainAsset = (value: unknown, name: string): {
  chain: string
  symbol: string
  ticker: string
  secured: boolean
} => {
  if (!isRecord(value)) throw new Error(`Invalid ${name}`)
  exactKeys(value, ['chain', 'symbol', 'ticker', 'secured'], name)
  const component = (item: unknown): item is string =>
    typeof item === 'string' && item.length >= 1 && item.length <= 128 &&
    /^[A-Z0-9][A-Z0-9._:/-]*$/.test(item)
  if (!component(value.chain) || !component(value.symbol) || !component(value.ticker) ||
      typeof value.secured !== 'boolean' || value.ticker !== value.symbol.split('-')[0]) {
    throw new Error(`Invalid ${name}`)
  }
  return {
    chain: value.chain,
    symbol: value.symbol,
    ticker: value.ticker,
    secured: value.secured,
  }
}

const expectedThorDenom = (asset: ReturnType<typeof thorchainAsset>): string => {
  if (asset.secured) {
    if (asset.chain === 'THOR') throw new Error('Invalid THORChain deposit asset')
    return `${asset.chain.toLowerCase()}-${asset.symbol.toLowerCase()}`
  }
  if (asset.chain !== 'THOR') throw new Error('Invalid THORChain deposit asset')
  switch (asset.symbol) {
    case 'RUNE': return 'rune'
    case 'RUJI': return 'x/ruji'
    case 'TCY': return 'tcy'
    case 'TOR': return 'tor'
    default: return `thor.${asset.symbol.toLowerCase()}`
  }
}

const addFundedAmount = (totals: Map<string, bigint>, fundedDenom: string, amount: bigint): void => {
  const total = (totals.get(fundedDenom) ?? 0n) + amount
  if (total > MAX_U128) throw new Error('Invalid aggregate call amount')
  totals.set(fundedDenom, total)
}

const calls = (value: unknown, policy: V2RelayPolicy): ReadonlyMap<string, bigint> => {
  if (!Array.isArray(value) || value.length < 1 || value.length > policy.maxCalls) {
    throw new Error('Invalid subwallet calls')
  }
  const totals = new Map<string, bigint>()
  value.forEach((call, index) => {
    if (!isRecord(call) || Object.keys(call).length !== 1) throw new Error(`Invalid call ${index}`)
    if ('bank_send' in call) {
      const body = call.bank_send
      if (!isRecord(body)) throw new Error(`Invalid call ${index}`)
      exactKeys(body, ['to_address', 'amount'], `call ${index}`)
      address(body.to_address, policy.addressPrefix, `call ${index} destination`)
      const amount = coins(body.amount, `call ${index} amount`)
      if (amount.length < 1) throw new Error(`Invalid call ${index} amount`)
      amount.forEach(item => addFundedAmount(totals, item.denom, BigInt(item.amount)))
      return
    }
    if ('wasm_execute' in call) {
      const body = call.wasm_execute
      if (!isRecord(body)) throw new Error(`Invalid call ${index}`)
      exactKeys(body, ['contract_addr', 'msg', 'funds'], `call ${index}`)
      address(body.contract_addr, policy.addressPrefix, `call ${index} contract`)
      base64(body.msg, `call ${index} message`, policy.maxMessageBytes)
      coins(body.funds, `call ${index} funds`).forEach(item =>
        addFundedAmount(totals, item.denom, BigInt(item.amount)),
      )
      return
    }
    if ('thorchain_deposit' in call) {
      const body = call.thorchain_deposit
      if (!isRecord(body)) throw new Error(`Invalid call ${index}`)
      exactKeys(body, ['denom', 'asset', 'amount', 'memo'], `call ${index}`)
      const nativeDenom = denom(body.denom)
      const asset = thorchainAsset(body.asset, `call ${index} asset`)
      if (nativeDenom !== expectedThorDenom(asset)) throw new Error(`Invalid call ${index} denom`)
      if (typeof body.memo !== 'string' || body.memo.length < 1 || body.memo.length > 250 ||
          !/^[\x20-\x7E]+$/.test(body.memo)) {
        throw new Error(`Invalid call ${index} memo`)
      }
      const amount = uint(body.amount, `call ${index} amount`)
      if (amount === 0n && !isZeroAmountThorchainLiquidityWithdrawal(amount, body.memo)) {
        throw new Error(`Invalid call ${index} amount`)
      }
      addFundedAmount(totals, nativeDenom, amount)
      return
    }
    throw new Error(`Invalid call ${index}`)
  })
  return totals
}

const requireBoundedRelayerFee = (funded: bigint, fee: bigint): void => {
  if (fee > funded * MAX_RELAYER_FEE_BPS / FEE_DENOMINATOR) {
    throw new Error('Relayer fee exceeds maximum')
  }
}

const requirePaidOrSponsored = (
  action: V2RelayAction,
  fee: { denom: string; amount: bigint } | undefined,
  policy: V2RelayPolicy,
): void => {
  // A zero fee is never payment, whatever the configured minimum.
  if (fee && fee.amount > 0n) {
    const minimum = policy.minFees.get(fee.denom)
    if (minimum !== undefined && fee.amount >= minimum) return
  }
  if (!policy.sponsoredActions.has(action)) throw new Error('Relayer fee does not meet policy')
}

/** The exact optional authorization field, where the deployment has fee policy. */
const feeAuthorizationKeys = (body: Record<string, unknown>, policy: V2RelayPolicy): string[] => {
  if (!policy.feeAuthorization || !Object.prototype.hasOwnProperty.call(body, 'fee_authorization')) return []
  parseV2FeeAuthorization(body.fee_authorization)
  return ['fee_authorization']
}

/** D12 `own_funds`: exactly {node, expiry_height, signature}; an account, a positive height, 64 bytes of canonical base64. */
const ownFundsAttestation = (value: unknown, policy: V2RelayPolicy): void => {
  if (!isRecord(value)) throw new Error('Invalid own-funds attestation')
  exactKeys(value, ['node', 'expiry_height', 'signature'], 'own-funds attestation')
  address(value.node, policy.addressPrefix, 'own-funds attestation node')
  if (!Number.isSafeInteger(value.expiry_height) || Number(value.expiry_height) <= 0) {
    throw new Error('Invalid own-funds attestation expiry height')
  }
  const signature = base64(value.signature, 'own-funds attestation signature', 64)
  if (Buffer.from(signature, 'base64').length !== 64) throw new Error('Invalid own-funds attestation signature')
}

const reserveTransfer = (
  action: 'withdraw' | 'transfer_to_subwallet',
  body: Record<string, unknown>,
  policy: V2RelayPolicy,
): string[] => {
  const destination = action === 'withdraw' ? 'recipient' : 'subwallet'
  exactKeys(body, [
    'root', 'nullifier', 'output_commitment', 'encrypted_output', 'denom', 'spend_amount',
    'relayer_fee', destination, 'expiry_height', 'proof', ...feeAuthorizationKeys(body, policy),
  ], action)
  field(body.root, 'root')
  const nullifier = field(body.nullifier, 'nullifier')
  field(body.output_commitment, 'output commitment')
  base64(body.encrypted_output, 'encrypted output', policy.maxCiphertextBytes)
  const feeDenom = denom(body.denom)
  const spendAmount = uint(body.spend_amount, 'spend amount', true)
  const fee = uint(body.relayer_fee, 'relayer fee')
  // One fee rule: a Reserve transfer is free for the relayer (the node earns its fee share and stipend instead).
  if (policy.feeAuthorization && fee !== 0n) throw new Error(ZERO_RELAYER_FEE_ERROR)
  requireBoundedRelayerFee(spendAmount, fee)
  address(body[destination], policy.addressPrefix, destination)
  height(body.expiry_height)
  proof(body.proof)
  requirePaidOrSponsored(action, { denom: feeDenom, amount: fee }, policy)
  return [nullifier]
}

export const validateV2RelayMessage = (
  value: unknown,
  policy: V2RelayPolicy,
): ValidatedV2Relay => {
  if (!isRecord(value) || Object.keys(value).length !== 1) throw new Error('Invalid relay message')
  const action = Object.keys(value)[0] as V2RelayAction
  const body = value[action]
  if (!isRecord(body)) throw new Error('Invalid relay action')
  let nullifiers: string[]

  switch (action) {
    case 'register_control': {
      const registration = validateV2RegistrationMessage(value, policy.maxCiphertextBytes)
      if (!policy.registrationMaxFee) throw new Error('Registration sponsorship is disabled')
      parseV2RegistrationFee(policy.registrationMaxFee)
      requirePaidOrSponsored(action, undefined, policy)
      // Domain-separated identity prevents another proof encoding from spending
      // sponsorship twice for the same public commitment.
      nullifiers = [`registration:${registration.commitment}`]
      break
    }
    case 'withdraw':
    case 'transfer_to_subwallet':
      nullifiers = reserveTransfer(action, body, policy)
      break
    case 'merge_reserve_notes':
      exactKeys(body, [
        'root', 'nullifier_a', 'nullifier_b', 'output_commitment', 'encrypted_output',
        'expiry_height', 'proof',
      ], action)
      field(body.root, 'root')
      nullifiers = [field(body.nullifier_a, 'nullifier a'), field(body.nullifier_b, 'nullifier b')]
      if (nullifiers[0] === nullifiers[1]) throw new Error('Duplicate nullifier')
      field(body.output_commitment, 'output commitment')
      base64(body.encrypted_output, 'encrypted output', policy.maxCiphertextBytes)
      height(body.expiry_height)
      proof(body.proof)
      requirePaidOrSponsored(action, undefined, policy)
      break
    case 'create_subwallet': {
      // D2: the sub-wallet address is fixed by the consumed note (its salt comes from the
      // nullifier); a body that still carries a salt was made for an earlier build.
      const salted = policy.feeAuthorization !== true
      if (!salted && Object.prototype.hasOwnProperty.call(body, 'salt')) {
        throw new Error('Invalid create_subwallet salt: this contract derives it from the nullifier')
      }
      exactKeys(body, [
        'root', 'nullifier', 'output_commitment', 'encrypted_output', ...(salted ? ['salt'] : []), 'expiry_height', 'proof',
      ], action)
      field(body.root, 'root')
      nullifiers = [field(body.nullifier, 'nullifier')]
      field(body.output_commitment, 'output commitment')
      base64(body.encrypted_output, 'encrypted output', policy.maxCiphertextBytes)
      if (salted) base64(body.salt, 'subwallet salt', 64)
      height(body.expiry_height)
      proof(body.proof)
      requirePaidOrSponsored(action, undefined, policy)
      break
    }
    case 'call_subwallet': {
      exactKeys(body, [
        'root', 'nullifier', 'output_commitment', 'encrypted_output', 'subwallet', 'calls',
        'relayer_fee', 'expiry_height', 'proof', ...feeAuthorizationKeys(body, policy),
      ], action)
      field(body.root, 'root')
      nullifiers = [field(body.nullifier, 'nullifier')]
      field(body.output_commitment, 'output commitment')
      base64(body.encrypted_output, 'encrypted output', policy.maxCiphertextBytes)
      address(body.subwallet, policy.addressPrefix, 'subwallet')
      const fundedByDenom = calls(body.calls, policy)
      const parsedFee = body.relayer_fee === null ? undefined : coin(body.relayer_fee, 'relayer fee')
      // One fee rule: a call that attaches no coins is free and carries no relayer fee, whatever the caps.
      if (policy.feeAuthorization && parsedFee && ![...fundedByDenom.values()].some(amount => amount > 0n)) {
        throw new Error(ZERO_RELAYER_FEE_ERROR)
      }
      if (parsedFee) {
        const cap = policy.callRelayerFeeCaps?.get(parsedFee.denom)
        if (cap !== undefined) {
          if (BigInt(parsedFee.amount) > cap) throw new Error('Relayer fee exceeds maximum')
        } else {
          requireBoundedRelayerFee(
            fundedByDenom.get(parsedFee.denom) ?? 0n,
            BigInt(parsedFee.amount),
          )
        }
      }
      height(body.expiry_height)
      proof(body.proof)
      requirePaidOrSponsored(
        action,
        parsedFee ? { denom: parsedFee.denom, amount: BigInt(parsedFee.amount) } : undefined,
        policy,
      )
      break
    }
    case 'shield_from_subwallet': {
      // D12: an own-funds attestation rides along where the deployment takes one; the contract verifies it.
      const ownFunds = policy.ownFunds === true && Object.prototype.hasOwnProperty.call(body, 'own_funds')
      exactKeys(body, [
        'root', 'nullifier', 'output_commitment', 'encrypted_output', 'subwallet', 'amount',
        'reserve_commitment', 'encrypted_reserve_note', 'reserve_deposit_proof', 'expiry_height',
        'control_proof', ...(ownFunds ? ['own_funds'] : []),
      ], action)
      if (ownFunds) ownFundsAttestation(body.own_funds, policy)
      field(body.root, 'root')
      nullifiers = [field(body.nullifier, 'nullifier')]
      field(body.output_commitment, 'output commitment')
      base64(body.encrypted_output, 'encrypted output', policy.maxCiphertextBytes)
      address(body.subwallet, policy.addressPrefix, 'subwallet')
      coin(body.amount, 'shield amount')
      field(body.reserve_commitment, 'reserve commitment')
      base64(body.encrypted_reserve_note, 'encrypted reserve note', policy.maxCiphertextBytes)
      proof(body.reserve_deposit_proof, 'reserve deposit proof')
      height(body.expiry_height)
      proof(body.control_proof, 'control proof')
      requirePaidOrSponsored(action, undefined, policy)
      break
    }
    default:
      throw new Error('Unsupported relay action')
  }

  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > policy.maxMessageBytes) {
    throw new Error('Relay message is too large')
  }
  return { action, message: value, nullifiers }
}

export type ValidatedV2RelayBundle = {
  actions: V2RelayAction[]
  messages: Record<string, unknown>[]
  nullifiers: string[]
}

/**
 * Funding bundle: a Reserve transfer into a sub-wallet followed by that
 * sub-wallet's call, executed atomically in one transaction. If the call
 * fails, the transfer reverts with it. Nothing else can be bundled.
 */
export const validateV2RelayBundle = (
  value: unknown,
  policy: V2RelayPolicy,
): ValidatedV2RelayBundle => {
  if (!Array.isArray(value) || value.length !== 2) throw new Error('Invalid relay bundle')
  const [fund, call] = value.map(message => validateV2RelayMessage(message, policy))
  if (fund.action !== 'transfer_to_subwallet' || call.action !== 'call_subwallet') {
    throw new Error('Unsupported relay bundle')
  }
  const funded = (fund.message.transfer_to_subwallet as Record<string, unknown>).subwallet
  const calling = (call.message.call_subwallet as Record<string, unknown>).subwallet
  if (funded !== calling) throw new Error('A relay bundle must fund the calling sub-wallet')
  const nullifiers = [...fund.nullifiers, ...call.nullifiers]
  if (new Set(nullifiers).size !== nullifiers.length) throw new Error('Duplicate nullifier')
  return { actions: [fund.action, call.action], messages: [fund.message, call.message], nullifiers }
}

export const parseV2MinFees = (value: string): ReadonlyMap<string, bigint> => {
  const result = new Map<string, bigint>()
  for (const entry of value.split(',').map(item => item.trim()).filter(Boolean)) {
    const separator = entry.lastIndexOf('=')
    if (separator < 1) throw new Error('Invalid REDACTED_RELAYER_MIN_FEES')
    const feeDenom = denom(entry.slice(0, separator))
    const amount = uint(entry.slice(separator + 1), 'minimum relayer fee', true)
    if (result.has(feeDenom)) throw new Error('Duplicate relayer minimum fee')
    result.set(feeDenom, amount)
  }
  return result
}

export const parseSponsoredActions = (value: string): ReadonlySet<V2RelayAction> => {
  const allowed: V2RelayAction[] = [
    'register_control',
    'withdraw', 'transfer_to_subwallet', 'merge_reserve_notes', 'create_subwallet',
    'call_subwallet', 'shield_from_subwallet',
  ]
  const result = new Set<V2RelayAction>()
  for (const item of value.split(',').map(entry => entry.trim()).filter(Boolean)) {
    if (!allowed.includes(item as V2RelayAction)) throw new Error('Invalid sponsored action')
    result.add(item as V2RelayAction)
  }
  return result
}
