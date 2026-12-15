import { createHash } from 'node:crypto'

/**
 * A node's registered endpoint, as the proxy's registry takes it (hops-proxy relayers.rs `validate_endpoint`), mirrored so that an offline
 * signature (`hops-cli register`, `update-node`) is never spent on an endpoint the proxy refuses (`InvalidEndpoint`): empty, or at most
 * 256 bytes of `https://host[:port][/path]`, every host label 1 to 63 lowercase letters, digits or `-` (not first or last), the host at most
 * 253 bytes, a port 1 to 65,535 without a leading 0, a path of letters, digits and `-._~/`. That is release B's rule (as stored, 58cd57a).
 * Release C's (errata E-114, the cut 2fc4801): a host ending in `.onion` must be exactly a version 3 address (`onion_v3_host`: 56 base32
 * characters whose version byte is 3, then `.onion`), under https too, and only such a host may also take `http://`, with the same port
 * and path rule.
 */
export type RegistryRelease = 'b' | 'c'
export const MAX_ENDPOINT_BYTES = 256

export type EndpointProblem = 'too_long' | 'scheme' | 'http_on_release_b' | 'http_not_onion' | 'onion_host' | 'host' | 'port' | 'path'

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'
const validLabel = (label: string): boolean => /^[a-z0-9-]{1,63}$/.test(label) && !label.startsWith('-') && !label.endsWith('-')

/** Why the registry of `release` refuses `endpoint`, or undefined when it takes it. */
export const registryEndpointProblem = (endpoint: string, release: RegistryRelease): EndpointProblem | undefined => {
  if (endpoint === '') return undefined
  if (Buffer.byteLength(endpoint, 'utf8') > MAX_ENDPOINT_BYTES) return 'too_long'
  let rest: string
  let http = false
  if (endpoint.startsWith('https://')) rest = endpoint.slice('https://'.length)
  else if (endpoint.startsWith('http://')) {
    if (release !== 'c') return 'http_on_release_b'
    rest = endpoint.slice('http://'.length)
    http = true
  } else return 'scheme'
  const slash = rest.indexOf('/')
  const authority = slash < 0 ? rest : rest.slice(0, slash)
  const path = slash < 0 ? '' : rest.slice(slash)
  const colon = authority.indexOf(':')
  const host = colon < 0 ? authority : authority.slice(0, colon)
  const port = colon < 0 ? undefined : authority.slice(colon + 1)
  if (http && !isOnionV3Host(host)) return 'http_not_onion'
  // Release C: a host ending in .onion must be an onion address (hops-proxy `onion_v3_host`); such a host is also a valid DNS name.
  if (release === 'c' && host.endsWith('.onion') && !isOnionV3Host(host)) return 'onion_host'
  if (host.length > 253 || !host.split('.').every(validLabel)) return 'host'
  if (port !== undefined && !(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65_535)) return 'port'
  if (!/^[A-Za-z0-9._~/-]*$/.test(path)) return 'path'
  return undefined
}

/** `--release b|c` of a registry message: release B's by default, while it is the one in service. */
export const parseRegistryRelease = (value: string | undefined): RegistryRelease => {
  if (value === undefined) return 'b'
  const release = value.trim().toLowerCase()
  if (release !== 'b' && release !== 'c') throw new Error('--release must be b or c (the release the proxy runs)')
  return release
}

/** A name under `.onion` (any form, a trailing dot too): reached only through Tor, never looked up by DNS. */
export const isOnionHost = (hostname: string): boolean => /(^|\.)onion\.?$/i.test(hostname)

/**
 * Exactly a v3 .onion host as release C's registry checks it (hops-proxy relayers.rs `onion_v3_host`): `<56 base32 characters>.onion`
 * whose version byte, the last 8 of the 280 bits, is 3. Like the registry, it does not check the checksum (onionV3Address does). The only
 * host release C's registry takes with http, and the only one it takes under .onion at all.
 */
export const isOnionV3Host = (hostname: string): boolean => {
  const match = /^([a-z2-7]{56})\.onion$/.exec(hostname)
  if (!match) return false
  const last = match[1].slice(-2)
  return (((BASE32.indexOf(last[0]) << 5) | BASE32.indexOf(last[1])) & 0xff) === 3
}

/**
 * The v3 address a .onion host ends in (`<56>.onion` or a name under it), when its version byte is 3 and its checksum holds
 * (rend-spec-v3: `base32(PUBKEY ‖ CHECKSUM ‖ VERSION)`, `CHECKSUM = SHA3-256(".onion checksum" ‖ PUBKEY ‖ VERSION)[:2]`); undefined otherwise.
 */
export const onionV3Address = (hostname: string): string | undefined => {
  const labels = hostname.toLowerCase().replace(/\.$/, '').split('.')
  if (labels.length < 2 || labels[labels.length - 1] !== 'onion') return undefined
  const address = labels[labels.length - 2]
  if (!/^[a-z2-7]{56}$/.test(address)) return undefined
  const bytes = Buffer.alloc(35)
  let bits = 0
  let value = 0
  let index = 0
  for (const char of address) {
    value = (value << 5) | BASE32.indexOf(char)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes[index++] = (value >> bits) & 0xff
      value &= (1 << bits) - 1
    }
  }
  const pubkey = bytes.subarray(0, 32)
  const version = bytes[34]
  if (version !== 3) return undefined
  const checksum = createHash('sha3-256').update('.onion checksum').update(pubkey).update(Buffer.from([version])).digest()
  return checksum[0] === bytes[32] && checksum[1] === bytes[33] ? `${address}.onion` : undefined
}

/** The v3 .onion host of a public key (tests, and the operator's own check of an address). */
export const onionV3HostOf = (pubkey: Uint8Array): string => {
  if (pubkey.length !== 32) throw new Error('a v3 .onion address encodes a 32-byte key')
  const checksum = createHash('sha3-256').update('.onion checksum').update(pubkey).update(Buffer.from([3])).digest()
  const bytes = Buffer.concat([Buffer.from(pubkey), checksum.subarray(0, 2), Buffer.from([3])])
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32[(value >> bits) & 31]
      value &= (1 << bits) - 1
    }
  }
  return `${out}.onion`
}

/**
 * At start (main.ts), with the release C probe (chain.ts `admitsOwnReturns`): release B's registry takes no http endpoint, so there an http
 * .onion `HOPS_ENDPOINT` cannot be the registered one. The node serves either way; the line says so once.
 */
export const servedEndpointNote = (endpoint: string | undefined, releaseC: boolean): string | undefined =>
  endpoint !== undefined && !releaseC && registryEndpointProblem(endpoint, 'b') === 'http_on_release_b' && registryEndpointProblem(endpoint, 'c') === undefined
    ? 'HOPS node: HOPS_ENDPOINT is an http .onion address, which this proxy\'s registry (release B) does not take: the registered endpoint stays https until release C'
    : undefined
