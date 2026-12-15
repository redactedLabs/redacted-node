import { BlockList, isIP } from 'node:net'
import { isLoopbackAddress } from '../security'

/**
 * Producer URLs: the chain RPC (REDACTED_RPC) and its read failovers, Ozone's online
 * API and snapshot mirrors, Midgard, and the funding-source tracing RPC. Each
 * must be https, or plain http to this host only when the operator allows it
 * explicitly (`<SETTING>_ALLOW_LOOPBACK_HTTP=true`), which is warned about at
 * startup. A loopback TCP port has no owner identity: while the operator's
 * producer is down, restarting or not yet started, whichever local account
 * holds the port is trusted as that producer and receives what the node sends
 * it (the Ozone API key, the screened addresses). So a node host must have no
 * untrusted local accounts (docs/node-operator.md, single-tenant host). None of
 * these producers is reachable over a Unix socket from this code (their
 * clients are fetch- or cosmjs-based), so there is no socket alternative yet.
 * No URL may carry credentials or a fragment, nor a query (except a snapshot
 * mirror's, as before).
 */

/** 127.0.0.0/8, ::1 (bracketed in a URL) or `localhost`. */
export const isLoopbackHost = (hostname: string): boolean =>
  hostname.toLowerCase() === 'localhost' || isLoopbackAddress(hostname)

const NOT_PUBLIC = new BlockList()
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]] as const) NOT_PUBLIC.addSubnet(network, prefix, 'ipv6')

/**
 * This host or a private network, in every form a URL can name it: `localhost`, `*.localhost` and a name with a trailing dot, 127.0.0.0/8, 0.0.0.0/8,
 * ::1 and ::, the private, shared and link-local ranges (10/8, 100.64/10, 169.254/16, 172.16/12, 192.168/16, fc00::/7, fe80::/10), also as an
 * IPv4-mapped address in either notation (the URL parser writes `::ffff:127.0.0.1` as `::ffff:7f00:1`). Not a third party's address: a provider of
 * `REDACTED_NODE_INDEX=providers` is never one of these.
 */
export const isThisHostOrPrivate = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const family = isIP(host)
  return family !== 0 && NOT_PUBLIC.check(host, family === 4 ? 'ipv4' : 'ipv6')
}

/** The host a URL names, as one name for comparing two hosts: lower case, without the trailing dot of a fully qualified name. */
export const normalizedHost = (hostname: string): string => hostname.toLowerCase().replace(/\.$/, '')

/** `<name>_ALLOW_LOOPBACK_HTTP`: unset, empty or `false` (the default), or `true`. */
export const allowLoopbackHttp = (env: NodeJS.ProcessEnv, name: string): boolean => {
  const raw = env[`${name}_ALLOW_LOOPBACK_HTTP`]
  if (raw === undefined || raw === '' || raw === 'false') return false
  if (raw === 'true') return true
  throw new Error(`Invalid ${name}_ALLOW_LOOPBACK_HTTP`)
}

export type ProducerUrl = { url: URL; loopbackHttp: boolean }

/**
 * `value` as a producer URL of the setting `name`: https with a host, http to
 * this host with `allowLoopbackHttp`, or one of `schemes` (a snapshot mirror
 * may be a local `file:`). Errors name the setting, never the value.
 */
export const parseProducerUrl = (value: string | undefined, name: string,
  options: { allowLoopbackHttp?: boolean; schemes?: string[]; allowQuery?: boolean } = {}): ProducerUrl => {
  let url: URL
  try { url = new URL(value ?? '') } catch (_error) { throw new Error(`Invalid ${name}`) }
  const loopbackHttp = url.protocol === 'http:' && isLoopbackHost(url.hostname)
  if (loopbackHttp && options.allowLoopbackHttp !== true) {
    throw new Error(`Invalid ${name}: plain http to this host needs ${name}_ALLOW_LOOPBACK_HTTP=true on a single-tenant host`)
  }
  const scheme = url.protocol === 'https:' || loopbackHttp || (options.schemes ?? []).includes(url.protocol)
  if (!scheme || (url.protocol !== 'file:' && !url.hostname) || url.username || url.password || (url.search && options.allowQuery !== true) || url.hash) {
    throw new Error(`Invalid ${name}`)
  }
  return { url, loopbackHttp }
}

/** Fixed text for the startup log: which setting uses plain http to this host. */
export const loopbackHttpWarning = (name: string): string =>
  `Warning: ${name} uses plain http to this host: whichever local account holds that port is trusted as its producer; ` +
  'run the node on a single-tenant host (no untrusted local accounts)'

/**
 * REDACTED_RPC in every start path (the service, the indexer, the operator tool):
 * the same rule as every other producer.
 */
export const parseRpcV2 = (env: NodeJS.ProcessEnv): ProducerUrl =>
  parseProducerUrl(env.REDACTED_RPC, 'REDACTED_RPC', { allowLoopbackHttp: allowLoopbackHttp(env, 'REDACTED_RPC') })

/**
 * The read failovers that can confirm what REDACTED_RPC alone would otherwise
 * decide (relay outcomes, strict screening, the attestation height): https,
 * on another host than REDACTED_RPC. Plain http to this host is never independent
 * of it, and a failover on REDACTED_RPC's own host is the same producer.
 */
export const independentFailovers = (primary: string, urls: readonly string[]): string[] => {
  let primaryHost: string
  try { primaryHost = new URL(primary).hostname.toLowerCase() } catch (_error) { return [] }
  return urls.filter(value => {
    try {
      const url = new URL(value)
      return url.protocol === 'https:' && url.hostname.toLowerCase() !== primaryHost && !isLoopbackHost(url.hostname)
    } catch (_error) {
      return false
    }
  })
}
