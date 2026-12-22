import { fromHex, toBech32 } from '@cosmjs/encoding'

import { bech32Address, classifyAddress, THOR_CHAIN, thorAddress } from './addresses'
import { V2ScreeningRefusedError } from './errors'
import { isSecuredDenom } from './fundingSources'
import { looksLikeMemo, memoScreeningTargets, MemoTarget } from './memo'
import { ScreeningTarget } from './screener'

/**
 * What a node must screen before relaying (node duty 2, launch kit R4):
 *
 * - `withdraw`: the recipient;
 * - `transfer_to_subwallet`: the sub-wallet;
 * - `shield_from_subwallet` (also the automatic return): the sub-wallet and
 *   the sources of its funds;
 * - `call_subwallet`: every `bank_send.to_address`, every
 *   `wasm_execute.contract_addr` and every address inside its message
 *   (`walkString`: nested JSON and base64, memos, lists, keys), and every
 *   destination of a `thorchain_deposit` memo in each form K accepts
 *   (`memo.ts`);
 * - `merge_reserve_notes`, `create_subwallet`, `register_control`: nothing
 *   (no address outside the Reserve).
 *
 * A `generic` product has no address fields, so its contract address is its
 * only target (R15), which the `wasm_execute` rule covers.
 */
export type ScreeningNeeds = {
  targets: ScreeningTarget[]
  /**
   * Sub-wallets whose funding sources must be screened, with the coin a
   * shield moves and the Merkle root its control proof uses (the reading
   * must be at least that recent).
   */
  fundingSourcesOf: {
    subwallet: string; amount: { denom: string; amount: bigint }; root?: string
    /** D12: the shield carries an own-funds attestation: the reading must still show the sub-wallet's own value only. */
    ownFunds?: true
  }[]
  /**
   * G6: the relay is one sub-wallet exit of a secured coin to one Layer-1 address (`SECURE-:ADDR`) and nothing else: one message, one call,
   * no other recipient (its only target is the destination). The one shape in which a destination a list names can still be a return of
   * value to its recorded sender (returnToSender.ts decides); `root` is the control note's Merkle root, when the message carries it.
   */
  securedReturn?: {
    subwallet: string; denom: string; amount: bigint; destination: { address: string; chain: string }; root?: string
  }
  /**
   * The relay is an exit: every message in it is a `withdraw` or a `call_subwallet`, the two actions the contract's emergency exit opens to
   * anyone (a withdrawal from the Reserve; a call of a Spending account, through which positions are closed and value is moved out). An
   * exit is never blocked by the age of the screening basis (screener.ts rule 8). Not exits: a funding transfer (`transfer_to_subwallet`),
   * a shield, a merge, an account creation, and a bundle of a funding transfer with a call (value that goes in, or no address at all).
   * Absent otherwise.
   */
  exit?: true
}

const MAX_STRINGS = 4_096
const MAX_DEPTH = 32

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function unscreenable(): never {
  throw new V2ScreeningRefusedError('unscreenable')
}

/**
 * An account of this chain: a THORChain address, or one with the configured
 * address prefix (a test chain), lower-cased, as the chain reads it.
 */
const homeAddress = (value: unknown, prefix: string): string | undefined => {
  if (typeof value !== 'string') return undefined
  const thor = thorAddress(value)
  if (thor) return thor
  const classified = bech32Address(value)
  return classified && classified.address.startsWith(`${prefix}1`) ? classified.address : undefined
}

/**
 * A token's secured denomination (`eth-usdt-0xdac17f…`): a chain, a symbol and the token's contract. The contract says what the coin is,
 * never who is paid. Tether froze its own USDT contract, so the risk list names it, and a call that only named the coin (a swap routed over
 * USDT, a loan in it) was refused as if it paid that contract. There is no list of coins: a new token of these chains (the ones whose
 * addresses have this form, `isChainAddress`) needs no new release.
 */
const TOKEN_DENOM = /(?<=^|[/-])(?:eth|bsc|avax|base|pol)-[a-z0-9._]{1,64}-0x[0-9a-f]{40}(?=$|[/-])/g

/**
 * A denomination without the tokens it names: the coin itself, or a product's token over it (`x/ghost-vault/eth-usdc-0x…`). What is
 * left of the name is searched for addresses as before. Text that is no denomination as a whole is returned as it is, so the same
 * contract given as an address, in a memo or in a sentence is still screened.
 */
const withoutTokenContracts = (value: string): string =>
  value.length <= 128 && /^[a-z][a-z0-9/:._-]*$/.test(value) ? value.replace(TOKEN_DENOM, '') : value

/** Canonical base64 that decodes to a JSON object or array, else undefined. */
const nestedJson = (value: string): unknown => {
  if (value.length < 4 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) return undefined
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch (_error) { return undefined }
  const first = text.trimStart()[0]
  if (first !== '{' && first !== '[') return undefined
  try { return JSON.parse(text) } catch (_error) { return undefined }
}

/**
 * An encoded payload: canonical base64 of 16 characters or more that is not
 * a plain word or number. Its text when it decodes to printable UTF-8,
 * `binary` otherwise (which cannot be searched for addresses).
 */
const base64Payload = (value: string): string | 'binary' | undefined => {
  if (value.length < 16 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined
  // Encoded bytes nearly always carry a digit or a `+`, `/` or `=`; words such as `GoodTilCancelled` do not.
  if (!/[0-9+/=]/.test(value)) return undefined
  // A denomination such as `ibc/<hash>` is a name, not a payload.
  if (/^[a-z][a-z0-9]{0,15}\//.test(value)) return undefined
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) return undefined
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return /^[\x20-\x7e\t\r\n]*$/.test(text) ? text : 'binary'
  } catch (_error) {
    return 'binary'
  }
}

/**
 * FU-N4: an instantiate2 salt (a credit registry's `create { salt }`, Rujira's `Account.credit.next.salt`): a cosmwasm `Binary`, canonical
 * base64 of 1 to 64 bytes (wasmd's bound on a salt). It only picks the address of the account the sender creates for itself, so it names no
 * payee: its bytes are opaque and never read as an address or text. A random salt is binary, which the walker otherwise refused as unscreenable.
 */
const MAX_SALT_BYTES = 64
const opaqueSalt = (value: unknown): boolean => {
  if (typeof value !== 'string' || value.length < 4 || value.length > Math.ceil(MAX_SALT_BYTES / 3) * 4 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length >= 1 && bytes.length <= MAX_SALT_BYTES && bytes.toString('base64') === value
}

/**
 * A token that names nothing a contract could pay: short, a number, one letter
 * case only (words, and denominations such as `tron-usdt-tr7nhq…`: no base58
 * address is all one case), hex that is no address length (hashes, keys), or
 * an IPFS content id.
 */
const inertToken = (token: string): boolean =>
  token.length < 24 || /^[a-z0-9]+$/.test(token) || /^[A-Z0-9]+$/.test(token) ||
  (/^(0x)?[0-9a-fA-F]+$/.test(token) && !/^(0x)?([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(token)) ||
  /^[0-9a-fA-F]{64}$/.test(token) || /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(token)

/**
 * The walker over a contract message (its JSON, as text or base64): whatever could name a destination is found and handed to `add`, or
 * the message is refused as unscreenable (binary payloads, unrecognised address-like tokens). Shared by the K relay screening and the
 * Strict node's relay screen (hops/node/relayScreen.ts).
 */
export const createMessageWalker = (options: { reviewedAffiliates: ReadonlySet<string>; addressPrefix?: string; affiliatePairs?: boolean; zeroAmountDeposits?: boolean; aggregators?: boolean },
  add: (address: string, chain: string, purpose: string) => void) => {
  const prefix = options.addressPrefix ?? 'thor'
  let strings = 0
  const addMemoTargets = (targets: MemoTarget[]) => {
    for (const target of targets) add(target.value, target.chain, target.purpose)
  }
  const addClassified = (found: { address: string; chain: string }[], raw: string) => {
    for (const item of found) add(item.address, homeAddress(item.address, prefix) ? THOR_CHAIN : item.chain, 'call_message_address')
    // Bare 20-byte hex may be a THORChain account in raw form, too.
    if (/^[0-9a-fA-F]{40}$/.test(raw)) add(toBech32(prefix, fromHex(raw.toLowerCase())), THOR_CHAIN, 'call_message_address')
  }
  /**
   * A string inside a contract message. Whatever could name a destination is
   * found and screened, or the message is refused: an address in any format
   * `classifyAddress` reads, a memo, JSON (as text or base64), base64 text,
   * and every alphanumeric token of anything else (lists, URLs, denoms; a
   * token's own contract inside its denomination is no destination).
   * Binary payloads and unrecognised address-like tokens are unscreenable.
   */
  const walkString = (value: string, depth: number) => {
    if (++strings > MAX_STRINGS || depth > MAX_DEPTH) unscreenable()
    const whole = classifyAddress(value)
    if (whole) return addClassified(whole, value)
    if (looksLikeMemo(value)) {
      // A memo inside a contract message: the deposited asset is unknown, so a
      // secured exit (which needs it) is refused as unscreenable.
      return addMemoTargets(memoScreeningTargets(value, { assetChain: THOR_CHAIN, reviewedAffiliates: options.reviewedAffiliates,
        ...(options.affiliatePairs ? { affiliatePairs: true } : {}), ...(options.zeroAmountDeposits ? { zeroAmountDeposits: true } : {}),
        ...(options.aggregators ? { aggregators: true } : {}) }))
    }
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed: unknown
      try { parsed = JSON.parse(trimmed) } catch (_error) { unscreenable() }
      return walk(parsed, depth + 1)
    }
    const nested = nestedJson(value)
    if (nested !== undefined) return walk(nested, depth + 1)
    const payload = base64Payload(value)
    if (payload === 'binary') unscreenable()
    if (payload !== undefined) return walkString(payload, depth + 1)
    for (const token of withoutTokenContracts(value).split(/[^A-Za-z0-9]+/)) {
      if (!token) continue
      const found = classifyAddress(token)
      if (found) addClassified(found, token)
      else if (!inertToken(token)) unscreenable()
    }
  }
  const walk = (value: unknown, depth: number, salted = false): void => {
    if (depth > MAX_DEPTH) unscreenable()
    if (typeof value === 'string') return walkString(value, depth)
    if (Array.isArray(value)) return value.forEach(item => walk(item, depth + 1))
    if (isRecord(value)) {
      // FU-N4: a contract message that is `{ create: { salt, … } }` (a credit registry's account creation): the salt is opaque bytes.
      const create = depth === 0 && Object.keys(value).length === 1 && isRecord(value.create)
      for (const [key, item] of Object.entries(value)) {
        // Keys can be addresses too (maps keyed by account).
        walkString(key, depth)
        if (salted && key === 'salt' && opaqueSalt(item)) continue
        walk(item, depth + 1, create)
      }
    }
  }
  /** A contract message given as base64 JSON (a `wasm_execute`'s `msg`): decoded and walked; not JSON, unscreenable. */
  const walkEncoded = (msg: unknown) => {
    if (typeof msg !== 'string') unscreenable()
    const decoded = nestedJson(msg as string)
    if (decoded === undefined) unscreenable()
    walk(decoded, 0)
  }
  return { walk, walkEncoded, addMemoTargets }
}

/** An account of this chain, as the walker reads it (exported for the Strict node's relay screen). */
export const accountAddressOf = (value: unknown, prefix: string): string | undefined => homeAddress(value, prefix)

export const relayScreeningNeeds = (
  messages: Record<string, unknown>[],
  options: { reviewedAffiliates: ReadonlySet<string>; addressPrefix?: string },
): ScreeningNeeds => {
  const needs: ScreeningNeeds = { targets: [], fundingSourcesOf: [] }
  const prefix = options.addressPrefix ?? 'thor'
  const requireThor = (value: unknown): string => homeAddress(value, prefix) ?? unscreenable()
  const add = (address: string, chain: string, purpose: string) => needs.targets.push({ address, chain, purpose })
  const { walk, addMemoTargets } = createMessageWalker(options, add)
  for (const message of messages) {
    if (!isRecord(message) || Object.keys(message).length !== 1) unscreenable()
    const [action] = Object.keys(message)
    const body = message[action]
    if (!isRecord(body)) unscreenable()
    switch (action) {
      case 'withdraw':
        add(requireThor(body.recipient), THOR_CHAIN, 'withdraw_recipient')
        break
      case 'transfer_to_subwallet':
        add(requireThor(body.subwallet), THOR_CHAIN, 'subwallet')
        break
      case 'shield_from_subwallet': {
        const subwallet = requireThor(body.subwallet)
        add(subwallet, THOR_CHAIN, 'subwallet')
        const coin = body.amount
        if (!isRecord(coin) || typeof coin.denom !== 'string' || !/^[a-zA-Z][a-zA-Z0-9/:._-]{0,127}$/.test(coin.denom) ||
            typeof coin.amount !== 'string' || !/^\d{1,39}$/.test(coin.amount)) unscreenable()
        const { denom, amount } = coin as { denom: string; amount: string }
        if (body.root !== undefined && (typeof body.root !== 'string' || !/^[0-9a-f]{64}$/.test(body.root))) unscreenable()
        needs.fundingSourcesOf.push({
          subwallet, amount: { denom, amount: BigInt(amount) }, ...(typeof body.root === 'string' ? { root: body.root } : {}),
          ...(body.own_funds !== undefined ? { ownFunds: true as const } : {}),
        })
        break
      }
      case 'call_subwallet': {
        if (!Array.isArray(body.calls)) unscreenable()
        for (const call of body.calls as unknown[]) {
          if (!isRecord(call) || Object.keys(call).length !== 1) unscreenable()
          const [kind] = Object.keys(call as Record<string, unknown>)
          const detail = (call as Record<string, unknown>)[kind]
          if (!isRecord(detail)) unscreenable()
          if (kind === 'bank_send') {
            add(requireThor(detail.to_address), THOR_CHAIN, 'call_bank_recipient')
          } else if (kind === 'wasm_execute') {
            add(requireThor(detail.contract_addr), THOR_CHAIN, 'call_contract')
            if (typeof detail.msg !== 'string') unscreenable()
            const decoded = nestedJson(detail.msg as string)
            // A message that is not JSON cannot be searched for addresses.
            if (decoded === undefined) unscreenable()
            walk(decoded, 0)
          } else if (kind === 'thorchain_deposit') {
            const asset = detail.asset
            if (!isRecord(asset) || typeof asset.chain !== 'string' || typeof detail.memo !== 'string') unscreenable()
            const found = memoScreeningTargets(detail.memo as string, {
              assetChain: (asset as Record<string, string>).chain, reviewedAffiliates: options.reviewedAffiliates,
            })
            addMemoTargets(found)
            // G6: a secured coin's exit to one address, alone in its message and in its relay.
            const subwallet = homeAddress(body.subwallet, prefix)
            const [destination] = found
            if (messages.length === 1 && (body.calls as unknown[]).length === 1 && found.length === 1 && destination.purpose === 'secured_exit_l1' &&
                subwallet && asset.secured === true && typeof detail.denom === 'string' && isSecuredDenom(detail.denom) &&
                detail.denom.slice(0, detail.denom.indexOf('-')).toUpperCase() === destination.chain &&
                typeof detail.amount === 'string' && /^\d{1,39}$/.test(detail.amount) &&
                (body.root === undefined || (typeof body.root === 'string' && /^[0-9a-f]{64}$/.test(body.root)))) {
              needs.securedReturn = {
                subwallet, denom: detail.denom, amount: BigInt(detail.amount), destination: { address: destination.value, chain: destination.chain },
                ...(typeof body.root === 'string' ? { root: body.root } : {}),
              }
            }
          } else {
            unscreenable()
          }
        }
        break
      }
      case 'merge_reserve_notes':
      case 'create_subwallet':
      case 'register_control':
        break
      default:
        unscreenable()
    }
  }
  if (messages.length > 0 && messages.every(message => ['withdraw', 'call_subwallet'].includes(Object.keys(message)[0]))) needs.exit = true
  return needs
}
