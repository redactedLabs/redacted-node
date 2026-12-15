import { createHash } from 'node:crypto'
import { fromBech32 } from '@cosmjs/encoding'

/**
 * THORChain chain codes (THORNode `common.Chain`) name where an address lives.
 * The screening allow-list uses them; EVM chains share one address format.
 */
export const THOR_CHAIN = 'THOR'

/** Bech32 human-readable parts with a known chain. */
const BECH32_CHAINS: Record<string, string> = {
  thor: 'THOR', sthor: 'THOR', tthor: 'THOR',
  cosmos: 'GAIA',
  bc: 'BTC', tb: 'BTC',
  ltc: 'LTC', tltc: 'LTC',
  addr: 'ADA',
}

export type ClassifiedAddress = { address: string; chain: string }

/** A bech32 string (all lower or all upper case), lower-cased, with its chain. */
export const bech32Address = (value: string): ClassifiedAddress | undefined => {
  if (value.length < 8 || value.length > 128) return undefined
  if (value !== value.toLowerCase() && value !== value.toUpperCase()) return undefined
  const lower = value.toLowerCase()
  try {
    const decoded = fromBech32(lower, 128)
    return { address: lower, chain: BECH32_CHAINS[decoded.prefix] ?? `BECH32:${decoded.prefix}` }
  } catch (_error) {
    return undefined
  }
}

export const isEvmAddress = (value: string): boolean => /^0x[0-9a-fA-F]{40}$/.test(value)

/**
 * Segwit v1+ (bech32m, e.g. Taproot `bc1p…`) and other bech32-charset
 * addresses of the Layer-1 chains THORChain pays out on, which cosmjs's
 * bech32 decoder (bech32 only) does not read. Recognized by prefix and
 * charset, so an address inside a contract message is screened, not skipped.
 */
const SEGWIT_HRPS: Record<string, string> = { bc: 'BTC', tb: 'BTC', ltc: 'LTC', tltc: 'LTC' }
export const segwitAddress = (value: string): ClassifiedAddress | undefined => {
  if (value !== value.toLowerCase() && value !== value.toUpperCase()) return undefined
  const lower = value.toLowerCase()
  const match = /^([a-z]{2,4})1([02-9ac-hj-np-z]{39,87})$/.exec(lower)
  if (!match || !SEGWIT_HRPS[match[1]]) return undefined
  return { address: lower, chain: SEGWIT_HRPS[match[1]] }
}

/** A value that may be a THORChain account in any case THORNode accepts. */
export const thorAddress = (value: string): string | undefined => {
  const classified = bech32Address(value)
  return classified?.chain === THOR_CHAIN ? classified.address : undefined
}

/**
 * The comparison form used for list lookups and caches: EVM hex and bech32
 * are case-insensitive (lower-cased); everything else (base58 and friends)
 * is case-sensitive and kept exactly.
 */
export const normalizeAddress = (value: string): string => {
  const trimmed = value.trim()
  if (isEvmAddress(trimmed)) return trimmed.toLowerCase()
  const bech32 = bech32Address(trimmed)
  if (bech32) return bech32.address
  // Bech32 of chains with long payloads (for example Cardano) still compares case-insensitively.
  if (/^[a-z0-9]{1,83}1[02-9ac-hj-np-z]{6,}$/i.test(trimmed) &&
      (trimmed === trimmed.toLowerCase() || trimmed === trimmed.toUpperCase())) return trimmed.toLowerCase()
  return trimmed
}

const BASE58_BTC = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const BASE58_XRP = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz'

/** Base58 to bytes, or undefined for a character outside the alphabet. */
export const base58Decode = (value: string, alphabet = BASE58_BTC): Uint8Array | undefined => {
  if (!value || value.length > 128) return undefined
  let number = 0n
  for (const character of value) {
    const digit = alphabet.indexOf(character)
    if (digit < 0) return undefined
    number = number * 58n + BigInt(digit)
  }
  const bytes: number[] = []
  while (number > 0n) {
    bytes.unshift(Number(number & 0xffn))
    number >>= 8n
  }
  for (const character of value) {
    if (character !== alphabet[0]) break
    bytes.unshift(0)
  }
  return new Uint8Array(bytes)
}

/** Base58Check: the payload when its 4-byte double-SHA-256 checksum holds. */
export const base58CheckPayload = (value: string, alphabet = BASE58_BTC): Uint8Array | undefined => {
  const bytes = base58Decode(value, alphabet)
  if (!bytes || bytes.length < 5) return undefined
  const payload = bytes.slice(0, -4)
  const check = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest()
  return bytes.slice(-4).every((byte, index) => byte === check[index]) ? payload : undefined
}

export const base58Version = (value: string, versions: number[], length: number, alphabet = BASE58_BTC): boolean => {
  const payload = base58CheckPayload(value, alphabet)
  return payload !== undefined && payload.length === length && versions.includes(payload[0])
}

const segwit = (value: string, hrp: string): boolean => segwitAddress(value)?.address.startsWith(`${hrp}1`) === true ||
  bech32Address(value)?.address.startsWith(`${hrp}1`) === true

/** The chains whose address checks are built in (isChainAddress): THORNode v3.20.3's payout chains and THORChain itself. */
export const BUILT_IN_ADDRESS_CHAINS: ReadonlySet<string> = new Set([
  'THOR', 'GAIA', 'ETH', 'BSC', 'AVAX', 'BASE', 'POL', 'SUI', 'BTC', 'LTC', 'DOGE', 'BCH', 'ZEC', 'TRON', 'XRP', 'SOL', 'ADA', 'DOT', 'TAO', 'XMR',
])

/**
 * Open-all N6: the address family of a chain THORChain added after this release, read from THORNode's own vault address for that chain
 * (`inbound_addresses`, hops/node/inboundChains.ts): an EVM vault (`0x` and 40 hex) means EVM accounts, a bech32 vault means accounts
 * of that bech32 prefix. Any other vault form names no family this code checks, and that chain stays unscreenable until a release adds
 * its check. The check itself is code; only the chain-to-family pairing comes from THORNode.
 */
export type ChainFamily = { kind: 'evm' } | { kind: 'bech32'; prefix: string }

const runtimeFamilies = new Map<string, ChainFamily>()

/** Replaces the runtime chain families (a built-in chain is never overridden); called by the inbound-chains reader only. */
export const setRuntimeChainFamilies = (families: ReadonlyMap<string, ChainFamily>): void => {
  runtimeFamilies.clear()
  for (const [chain, family] of families) {
    const upper = chain.toUpperCase()
    if (!BUILT_IN_ADDRESS_CHAINS.has(upper) && /^[A-Z0-9]{2,12}$/.test(upper)) runtimeFamilies.set(upper, family)
  }
}

/** The runtime family of a chain THORNode lists beyond the built-in ones (undefined for a built-in or an unknown chain). */
export const runtimeChainFamily = (chain: string): ChainFamily | undefined => runtimeFamilies.get(chain.toUpperCase())

/** The chains with a runtime family now (each screenable where Ozone covers it). */
export const runtimeChains = (): ReadonlySet<string> => new Set(runtimeFamilies.keys())

/**
 * Whether `value` is an address of `chain` (THORNode chain codes) in a form
 * THORNode reads as an address, never as a THORName. Formats that can be 30
 * characters or shorter (the THORName limit) are checksum-verified
 * (Base58Check, bech32); longer ones need only their exact shape, since no
 * THORName can be that long.
 */
export const isChainAddress = (value: string, chain: string): boolean => {
  switch (chain.toUpperCase()) {
    case 'THOR': return thorAddress(value) !== undefined
    case 'GAIA': return bech32Address(value)?.chain === 'GAIA'
    case 'ETH': case 'BSC': case 'AVAX': case 'BASE': case 'POL': return isEvmAddress(value)
    case 'SUI': return /^0x[0-9a-fA-F]{64}$/.test(value)
    case 'BTC': return segwit(value, 'bc') || base58Version(value, [0x00, 0x05], 21)
    case 'LTC': return segwit(value, 'ltc') || base58Version(value, [0x30, 0x32, 0x05], 21)
    case 'DOGE': return base58Version(value, [0x1e, 0x16], 21)
    case 'BCH': return /^[qp][02-9ac-hj-np-z]{41}$/.test(value) || base58Version(value, [0x00, 0x05], 21)
    case 'ZEC': {
      const payload = base58CheckPayload(value)
      return payload !== undefined && payload.length === 22 && payload[0] === 0x1c && [0xb8, 0xbd].includes(payload[1])
    }
    case 'TRON': return base58Version(value, [0x41], 21)
    case 'XRP': return base58Version(value, [0x00], 21, BASE58_XRP)
    case 'SOL': {
      const bytes = base58Decode(value)
      return bytes !== undefined && bytes.length === 32 && value.length >= 32
    }
    case 'ADA': return /^addr1[02-9ac-hj-np-z]{50,110}$/.test(value)
    case 'DOT': return /^1[1-9A-HJ-NP-Za-km-z]{46,47}$/.test(value)
    case 'TAO': return /^5[1-9A-HJ-NP-Za-km-z]{46,47}$/.test(value)
    case 'XMR': return /^[48][1-9A-HJ-NP-Za-km-z]{94,105}$/.test(value)
    default: {
      const family = runtimeChainFamily(chain)
      if (family?.kind === 'evm') return isEvmAddress(value)
      if (family?.kind === 'bech32') {
        // 20 or 32 data bytes (an account or a contract) under exactly the chain's prefix; checksum-verified, so never a THORName.
        const found = bech32Address(value)
        if (!found) return false
        try {
          const decoded = fromBech32(found.address, 128)
          return decoded.prefix === family.prefix && (decoded.data.length === 20 || decoded.data.length === 32)
        } catch (_error) {
          return false
        }
      }
      return false
    }
  }
}

const BASE58_CHARS = '[1-9A-HJ-NP-Za-km-z]'
const SS58_DOT = new RegExp(`^1${BASE58_CHARS}{46,47}$`)
const SS58_TAO = new RegExp(`^5${BASE58_CHARS}{46,47}$`)
const MONERO = new RegExp(`^[48]${BASE58_CHARS}{94,105}$`)

/**
 * Every chain an alphanumeric string is an address of, for a string found
 * inside a contract message: bech32 (any prefix; an unknown one is its own
 * chain and so unscreenable), EVM hex (with or without `0x`), Sui, segwit,
 * cashaddr, Base58Check by version (BTC, LTC, DOGE, BCH legacy, TRON, ZEC),
 * XRP, SS58 (DOT, TAO), Monero and Solana. A Base58Check string with an
 * unknown version is an address of an unknown chain. Undefined: not an
 * address in any format read here.
 */
export const classifyAddress = (value: string): ClassifiedAddress[] | undefined => {
  if (value.length < 8 || value.length > 128 || !/^[A-Za-z0-9]+$/.test(value)) return undefined
  const bech32 = bech32Address(value)
  if (bech32) return [bech32]
  if (/^0[xX][0-9a-fA-F]{40}$/.test(value)) return [{ address: `0x${value.slice(2).toLowerCase()}`, chain: 'ETH' }]
  if (/^[0-9a-fA-F]{40}$/.test(value)) return [{ address: `0x${value.toLowerCase()}`, chain: 'ETH' }]
  if (/^0x[0-9a-fA-F]{64}$/.test(value)) return [{ address: value.toLowerCase(), chain: 'SUI' }]
  const segwit = segwitAddress(value)
  if (segwit) return [segwit]
  if (/^[qp][02-9ac-hj-np-z]{41}$/.test(value)) return [{ address: value, chain: 'BCH' }]
  const payload = base58CheckPayload(value)
  if (payload) {
    const on = (...chains: string[]) => chains.map(chain => ({ address: value, chain }))
    if (payload.length === 21) {
      switch (payload[0]) {
        case 0x00: return on('BTC', 'BCH')
        case 0x05: return on('BTC', 'LTC', 'BCH')
        case 0x30: case 0x32: return on('LTC')
        case 0x1e: case 0x16: return on('DOGE')
        case 0x41: return on('TRON')
        default: break
      }
    }
    if (payload.length === 22 && payload[0] === 0x1c && (payload[1] === 0xb8 || payload[1] === 0xbd)) return on('ZEC')
    return on('BASE58')
  }
  const xrp = base58CheckPayload(value, BASE58_XRP)
  if (xrp && xrp.length === 21 && xrp[0] === 0x00) return [{ address: value, chain: 'XRP' }]
  if (SS58_DOT.test(value)) return [{ address: value, chain: 'DOT' }]
  if (SS58_TAO.test(value)) return [{ address: value, chain: 'TAO' }]
  if (MONERO.test(value)) return [{ address: value, chain: 'XMR' }]
  if (value.length >= 32 && value.length <= 44 && base58Decode(value)?.length === 32) return [{ address: value, chain: 'SOL' }]
  return undefined
}
