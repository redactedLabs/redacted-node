import { toBech32, toHex } from '@cosmjs/encoding'

import { normalizeAddress, runtimeChainFamily } from './addresses'
import { base58checkEncode, canonicalKey, cashAddrEncode, parseForChain, segwitEncode } from './ozone-client'
// Not re-exported by the vendored index (which is regenerated, never edited).
import { base58Xrp } from './ozone-client/encoding'
import type { ExitOption, Screener, ScreeningTarget } from './screener'

export type TwinAddress = { address: string; chain: string }

/**
 * The same key's addresses on other chains: one 20-byte key hash, encoded
 * for each chain that reads it.
 *
 * - A secp256k1 key's hash160 (RIPEMD-160 of SHA-256 of the compressed key)
 *   is its THORChain and Cosmos Hub account, its BTC and LTC P2WPKH and P2PKH,
 *   DOGE P2PKH, BCH cashaddr, XRP Ledger account ID, Zcash t1 and BNB Beacon
 *   address.
 * - An Ethereum-style key's 20-byte address is its EVM address, its TRON
 *   address and, because THORNode accepts ethsecp256k1 accounts, its THORChain
 *   account.
 *
 * So a THORChain account belongs to both families; everything else to one.
 * Ozone lists such keys under the encodings its sources name (its own twins
 * cover TRON and EVM, and the BTC family among itself, but nothing into or
 * out of THORChain, Cosmos, XRP or Zcash). Each twin is in the comparison
 * form the screener uses (EVM hex and bech32 lower case, base58 as is,
 * cashaddr without its prefix); a script hash (P2SH, P2WSH, taproot, t3) or a
 * 32-byte account (a contract) has none.
 */
type Family = 'hash160' | 'evm'

const keyHash = (address: string, chain: string): { bytes: Uint8Array; families: Family[] } | undefined => {
  let parsed: ReturnType<typeof parseForChain>
  // Open-all N6: an EVM chain THORChain added after this release (its family read from THORNode) reads its accounts as Ethereum does.
  const read = runtimeChainFamily(chain)?.kind === 'evm' ? 'ETH' : chain.toUpperCase()
  try { parsed = parseForChain(address, read) } catch (_error) { return undefined }
  if (!parsed?.hash || parsed.hash.length !== 20) return undefined
  const bytes = new Uint8Array(parsed.hash)
  switch (parsed.namespace) {
    case 'thor': return parsed.kind === 'account' ? { bytes, families: ['hash160', 'evm'] } : undefined
    case 'gaia': case 'bnb': case 'xrp': return parsed.kind === 'account' ? { bytes, families: ['hash160'] } : undefined
    case 'btc': case 'ltc': case 'doge': case 'bch':
      return parsed.kind === 'p2pkh' || parsed.kind === 'p2wpkh' ? { bytes, families: ['hash160'] } : undefined
    case 'zec': return parsed.kind === 'p2pkh' ? { bytes, families: ['hash160'] } : undefined
    case 'evm': case 'tron': return parsed.kind === 'account' ? { bytes, families: ['evm'] } : undefined
    default: return undefined
  }
}

const forms = (bytes: Uint8Array, family: Family): TwinAddress[] => {
  const pkh = (...version: number[]) => base58checkEncode(Uint8Array.of(...version, ...bytes))
  return family === 'hash160' ? [
    { chain: 'THOR', address: toBech32('thor', bytes) },
    { chain: 'GAIA', address: toBech32('cosmos', bytes) },
    { chain: 'BTC', address: segwitEncode('bc', 0, bytes) },
    { chain: 'BTC', address: pkh(0x00) },
    { chain: 'LTC', address: segwitEncode('ltc', 0, bytes) },
    { chain: 'LTC', address: pkh(0x30) },
    { chain: 'DOGE', address: pkh(0x1e) },
    { chain: 'BCH', address: cashAddrEncode('p2pkh', bytes) },
    { chain: 'XRP', address: base58checkEncode(Uint8Array.of(0x00, ...bytes), base58Xrp) },
    { chain: 'ZEC', address: pkh(0x1c, 0xb8) },
    { chain: 'BNB', address: toBech32('bnb', bytes) },
  ] : [
    { chain: 'THOR', address: toBech32('thor', bytes) },
    { chain: 'ETH', address: `0x${toHex(bytes)}` },
    { chain: 'TRON', address: pkh(0x41) },
  ]
}

/** Every other encoding of the key behind `address` on `chain` (none for a script hash or a contract). */
export const sameKeyTwinsOf = (address: string, chain: string): TwinAddress[] => {
  const key = keyHash(address, chain)
  if (!key) return []
  const own = canonicalKey(address, chain.toUpperCase())
  const seen = new Set(own ? [own] : [])
  const twins: TwinAddress[] = []
  for (const family of key.families) {
    for (const twin of forms(key.bytes, family)) {
      // One per Ozone key: an EVM address on BSC is the ETH one, a legacy BCH address its cashaddr.
      const twinKey = canonicalKey(twin.address, twin.chain) ?? `${twin.chain}:${twin.address}`
      if (seen.has(twinKey)) continue
      seen.add(twinKey)
      twins.push(twin)
    }
  }
  return twins
}

/** A 20-byte THORChain account's twins (a depositor). */
export const sameKeyTwins = (account: string): TwinAddress[] => sameKeyTwinsOf(account, 'THOR')

/**
 * The flagged keys among the same key's other encodings of `targets` (twins.ts):
 * a listed BTC, Cosmos, XRP, Zcash or EVM key controls the THORChain account of
 * the same 20 bytes, and the other way round (audit). Through the screener's
 * local lookup (screener.ts sameKeyFlags), or as ordinary optional targets.
 * `options.exit`: the lookup of an exit (screener.ts rule 8).
 */
export const sameKeyFlagsOf = async (screener: Screener, twins: ScreeningTarget[], options?: ExitOption): Promise<Set<string>> => {
  if (!twins.length) return new Set()
  if (screener.sameKeyFlags) return screener.sameKeyFlags(twins, options)
  const verdicts = await screener.verdicts(twins.map(twin => ({ ...twin, optional: true })), options)
  return new Set([...verdicts].filter(([, verdict]) => verdict === 'flagged').map(([key]) => key))
}
export const twinKey = (twin: { address: string; chain: string }) => `${twin.chain.toUpperCase()}:${normalizeAddress(twin.address)}`
