import { createHmac, randomBytes } from 'node:crypto'
import { isIPv4, isIPv6 } from 'node:net'
import { Request } from 'express'

type Clock = () => number
const DAY_MS = 86_400_000

/** The eight 16-bit words of an IPv6 address (an embedded IPv4 tail read as two words), or undefined. */
const ipv6Words = (plain: string): number[] | undefined => {
  if (!isIPv6(plain)) return undefined
  let text = plain
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    // An embedded IPv4 address in the last 32 bits (already validated).
    const [a, b, c, d] = tail.split('.').map(Number)
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  const words = (part: string) => (part ? part.split(':').map(word => parseInt(word, 16)) : [])
  const head = words(halves[0])
  const rest = halves.length > 1 ? words(halves[1]) : []
  const all = halves.length > 1 ? [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest] : head
  return all.length === 8 ? all : undefined
}
const plainAddress = (address: string) => address.trim().toLowerCase().replace(/%.*$/, '')
const mappedIPv4 = (words: number[]): string | undefined =>
  words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff
    ? [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff].join('.') : undefined

/**
 * fc00:dead:beef:4dad::/96, where a Tor onion service with `HiddenServiceExportCircuitID haproxy` puts each client circuit (its global
 * circuit id in the last 32 bits; never a routable address). Each such address is one client, and all of them one network (their /48).
 */
const onionCircuit = (words: number[]): boolean =>
  words[0] === 0xfc00 && words[1] === 0xdead && words[2] === 0xbeef && words[3] === 0x4dad && words[4] === 0 && words[5] === 0

/**
 * What identifies one client for every per-client limit: an IPv4 address
 * (also when written as IPv4-mapped IPv6), or the /64 prefix of an IPv6
 * address, the block a single subscriber normally controls in full; an onion
 * service's circuit address (above) whole. Anything else as is.
 */
export const clientAddressBucket = (address: string): string => {
  const plain = plainAddress(address)
  if (isIPv4(plain)) return plain
  const words = ipv6Words(plain)
  if (!words) return plain
  if (onionCircuit(words)) return `${words.map(word => word.toString(16)).join(':')}/128`
  return mappedIPv4(words) ?? `${words.slice(0, 4).map(word => word.toString(16)).join(':')}::/64`
}

/**
 * The network a client's IPv6 /64 belongs to: its /48, the largest block an
 * end site is normally assigned (and what tunnel brokers route for free), so
 * one holder of a routed prefix is one network however many /64s it uses.
 * Undefined for IPv4 (there one address is one client) and for anything that
 * is not an IP address.
 */
export const clientAddressPrefix = (address: string): string | undefined => {
  const words = ipv6Words(plainAddress(address))
  if (!words || mappedIPv4(words)) return undefined
  return `${words.slice(0, 3).map(word => word.toString(16)).join(':')}::/48`
}

/** The address a request came from, as Express resolved it (trust proxy applied). */
export const requestAddress = (req: Request): string => req.ip || req.socket.remoteAddress || 'unknown'

export type ClientKeys = {
  /** The key of the client at `address` (its bucket) today. */
  of(address: string): string
}

/**
 * How rate limits and backpressure know a client: HMAC-SHA256 of its address
 * bucket under a salt of 32 random bytes that exists only in memory and is
 * replaced (the old one overwritten) at every UTC day change. No limit keeps
 * a client address, and a key cannot be linked to the same client's key of
 * another day.
 */
export const createClientKeys = (options: { clock?: Clock; random?: (size: number) => Buffer } = {}): ClientKeys => {
  const clock = options.clock ?? Date.now
  const random = options.random ?? randomBytes
  let day: number | undefined
  let salt: Buffer = Buffer.alloc(0)
  return {
    of(address) {
      const today = Math.floor(clock() / DAY_MS)
      if (today !== day) {
        salt.fill(0)
        salt = random(32)
        if (!Buffer.isBuffer(salt) || salt.length !== 32) throw new Error('Invalid client key salt')
        day = today
      }
      return createHmac('sha256', salt).update(clientAddressBucket(address)).digest('base64')
    },
  }
}

/** How often every per-minute client table drops the clients whose last request left its window. */
export const CLIENT_PRUNE_INTERVAL_MS = 10_000
