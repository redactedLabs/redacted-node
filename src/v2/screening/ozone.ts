/**
 * Ozone's online screening API (redactedLabs/OZONE `GET /api/screen`), the
 * optional online part of the Ozone provider (provider.ts).
 *
 * The API is `GET <url>?address=<address>[&chain=<CHAIN>]` answering JSON
 * with a boolean `flagged` (and `matches` with their list `source`, and in
 * ozone-next a `reference` naming the snapshot the verdict rests on). A 400
 * that echoes the address ("not a valid address for a supported chain") or
 * says "Invalid address" is about that address; any other 400 is a service
 * problem. Unlike the earlier
 * client (src/lib/ozone.ts before this change) it never fails open: every
 * request has a hard timeout, the optional API key comes from a credential,
 * and anything but a well-formed verdict is an error the caller must treat
 * as "no verdict".
 */
import { DEFAULT_FLAG_AT, normalizeChain, parsePublicKey, verifyScreenResponse } from './ozone-client'
import { parseProducerUrl } from '../endpoints'

export const DEFAULT_OZONE_URL = 'https://ozone.redacted.gg/api/screen'
/** A signed answer issued further from the node's clock than this is not accepted. */
const MAX_ATTESTATION_SKEW_MS = 5 * 60_000
export const DEFAULT_OZONE_TIMEOUT_MS = 4_000
const MAX_RESPONSE_BYTES = 65_536

export type OzoneVerdict = {
  flagged: boolean
  /** Ozone's own identifier for the decision, when it returns one (evidence). */
  reference?: string
  /** The snapshot Ozone answered from (ozone-next), when the answer names it. */
  snapshot?: { version: string; builtAt: number }
}

/**
 * The policy a signed answer was produced under is the node's: Ozone's
 * default (flag at risk `high`), narrowed by nothing. A caller of Ozone's
 * other endpoints can choose `flagAt` or a trace-hop limit and gets an answer
 * signed with the same key; such an answer is no verdict for this node.
 */
const isNodePolicy = (policy: unknown): boolean => {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return false
  const fields = policy as Record<string, unknown>
  return Object.keys(fields).every(field => field === 'flagAt' ||
    (field === 'ignoreCategories' && Array.isArray(fields[field]) && (fields[field] as unknown[]).length === 0)) &&
    fields.flagAt === DEFAULT_FLAG_AT
}

/** `{version, builtAt}` of an answer's snapshot, when well formed. */
const answerSnapshot = (value: unknown): OzoneVerdict['snapshot'] => {
  const item = value as { version?: unknown; builtAt?: unknown } | null | undefined
  if (!item || typeof item !== 'object') return undefined
  const version = typeof item.version === 'number' && Number.isSafeInteger(item.version) ? String(item.version)
    : typeof item.version === 'string' && /^[\x21-\x7e]{1,64}$/.test(item.version) ? item.version : undefined
  const builtAt = typeof item.builtAt === 'string' ? Date.parse(item.builtAt) : Number.NaN
  return version !== undefined && Number.isFinite(builtAt) ? { version, builtAt } : undefined
}

/** No verdict could be obtained now (timeout, network, 5xx, 429, malformed answer). */
export class OzoneUnavailableError extends Error {
  constructor(readonly reason: 'timeout' | 'network' | 'http_5xx' | 'http_429' | 'http_other' | 'invalid_response') {
    super('Ozone screening is unavailable')
    this.name = 'OzoneUnavailableError'
  }
}

/** Ozone answered that it cannot screen this address (a client error such as an unsupported format). */
export class OzoneUnscreenableError extends Error {
  constructor(readonly status: number) {
    super('Ozone cannot screen this address')
    this.name = 'OzoneUnscreenableError'
  }
}

export type OzoneClient = { screen(address: string, chain?: string): Promise<OzoneVerdict> }

const REFERENCE_FIELDS = ['reference', 'screening_id', 'request_id', 'id', 'ref']

/**
 * Never a safe home for the Ozone API key, whatever REDACTED_SCREENING_OZONE_AUTH_HEADER names
 * (audit vn36): the hop-by-hop headers (RFC 7230 6.1, consumed or rewritten by an
 * intermediary instead of carried end to end, like an ordinary application header),
 * Host (would replace the request's own routing header with the key), Cookie/Set-Cookie
 * (a different credential-transport convention, not this one) and Proxy-Authorization
 * (authorization aimed at a proxy hop, not at Ozone). `authorization` itself, the
 * sanctioned default, is never in this set.
 */
const UNSAFE_API_KEY_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade',
  'host', 'cookie', 'set-cookie',
])

/**
 * HTTPS only; plain HTTP to this host (a local proxy) only with
 * REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP=true (endpoints.ts: the API key
 * goes to whichever local account holds that port). No credentials, query or fragment.
 */
export const parseOzoneUrl = (value: string | undefined, allowLoopbackHttp = false): string => {
  const raw = value === undefined || value === '' ? DEFAULT_OZONE_URL : value
  parseProducerUrl(raw, 'REDACTED_SCREENING_OZONE_URL', { allowLoopbackHttp })
  return raw
}

export const createOzoneClient = (config: {
  url?: string
  timeoutMs?: number
  /** From a credential, never from public configuration. */
  apiKey?: string
  /** Header carrying the key: `authorization` (default, sent as `Bearer <key>`) or another name (sent as is). */
  apiKeyHeader?: string
  /**
   * Ozone's pinned response keys (`ed25519:…`). When set, every answer must
   * carry Ozone's signed `attestation` for exactly this question and verdict:
   * this address, read on the queried chain (`chain` as Ozone normalizes the
   * hint), a valid address with status clean or flagged, under Ozone's
   * default policy with no narrowing, issued within five minutes. Anything
   * else (a signed `invalid`, another chain's reading, a caller-chosen
   * policy) is no verdict, however genuine its signature.
   */
  responseSigners?: string[]
  /** REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP: plain http to this host is accepted. */
  allowLoopbackHttp?: boolean
  fetchImpl?: typeof fetch
  clock?: () => number
}): OzoneClient => {
  const responseSigners = config.responseSigners ?? []
  for (const signer of responseSigners) parsePublicKey(signer)
  const clock = config.clock ?? Date.now
  const url = parseOzoneUrl(config.url, config.allowLoopbackHttp === true)
  const timeoutMs = config.timeoutMs ?? DEFAULT_OZONE_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 10_000) {
    throw new Error('Invalid REDACTED_SCREENING_OZONE_TIMEOUT_MS')
  }
  const apiKey = config.apiKey === undefined || config.apiKey === '' ? undefined : config.apiKey
  if (apiKey !== undefined && !/^[\x21-\x7e]{8,512}$/.test(apiKey)) throw new Error('Invalid Ozone API key')
  const header = (config.apiKeyHeader ?? 'authorization').toLowerCase()
  if (!/^[a-z0-9-]{1,64}$/.test(header) || (header !== 'authorization' && UNSAFE_API_KEY_HEADERS.has(header))) {
    throw new Error('Invalid REDACTED_SCREENING_OZONE_AUTH_HEADER')
  }
  const fetchImpl = config.fetchImpl ?? fetch
  const headers: Record<string, string> = { accept: 'application/json' }
  if (apiKey !== undefined) headers[header] = header === 'authorization' ? `Bearer ${apiKey}` : apiKey

  return {
    async screen(address, chain) {
      if (typeof address !== 'string' || address.length < 1 || address.length > 128 || !/^[\x21-\x7e]+$/.test(address)) {
        throw new OzoneUnscreenableError(400)
      }
      if (chain !== undefined && !/^[A-Z0-9]{2,12}$/.test(chain)) throw new OzoneUnscreenableError(400)
      const target = `${url}?${new URLSearchParams(chain ? { address, chain } : { address }).toString()}`
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new OzoneUnavailableError('timeout'))
        }, timeoutMs)
      })
      try {
        return await Promise.race([deadline, (async (): Promise<OzoneVerdict> => {
          let response: Response
          try {
            response = await fetchImpl(target, { headers, redirect: 'error', signal: controller.signal })
          } catch (_error) {
            throw new OzoneUnavailableError(controller.signal.aborted ? 'timeout' : 'network')
          }
          if (response.status === 429) throw new OzoneUnavailableError('http_429')
          if (response.status >= 500) throw new OzoneUnavailableError('http_5xx')
          // Only 422, and a 400 naming this address, speak about the address
          // ("cannot screen this one"). Any other client error (a 400 such as
          // "Missing address parameter", 401, 403, 404, 405, 408, 410, ...) means
          // a moved, misconfigured or refusing service: no verdict, not a refusal
          // of every address, so the node does not look healthy while refusing all.
          if (response.status === 422) throw new OzoneUnscreenableError(response.status)
          if (response.status === 400) {
            let about: Record<string, unknown> | undefined
            try {
              const bytes = new Uint8Array(await response.arrayBuffer())
              if (bytes.length <= MAX_RESPONSE_BYTES) about = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
            } catch (_error) {
              about = undefined
            }
            if (about && (about.address === address || about.error === 'Invalid address')) throw new OzoneUnscreenableError(400)
            throw new OzoneUnavailableError('http_other')
          }
          if (response.status !== 200) throw new OzoneUnavailableError('http_other')
          let body: unknown
          try {
            const bytes = new Uint8Array(await response.arrayBuffer())
            if (bytes.length > MAX_RESPONSE_BYTES) throw new Error('too large')
            body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
          } catch (_error) {
            throw new OzoneUnavailableError(controller.signal.aborted ? 'timeout' : 'invalid_response')
          }
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              typeof (body as { flagged?: unknown }).flagged !== 'boolean') {
            throw new OzoneUnavailableError('invalid_response')
          }
          const record = body as Record<string, unknown>
          const referenceField = REFERENCE_FIELDS.find(field =>
            (typeof record[field] === 'string' && /^[\x21-\x7e]{1,128}$/.test(record[field] as string)) ||
            (Number.isSafeInteger(record[field]) && Number(record[field]) >= 0))
          // The current API names no reference; its matched list sources are the evidence.
          const sources = Array.isArray(record.matches)
            ? [...new Set(record.matches.map(match => (match as { source?: unknown })?.source)
              .filter((source): source is string => typeof source === 'string' && /^[\x21-\x7e]{1,32}$/.test(source)))].sort()
            : []
          let reference = referenceField !== undefined ? String(record[referenceField])
            : sources.length ? `matches:${sources.join(',')}`.slice(0, 128) : undefined
          let snapshot = answerSnapshot(record.snapshot)
          if (responseSigners.length) {
            const signed = verifyScreenResponse(record.attestation, responseSigners)
            const result = signed && signed.results.length === 1 ? signed.results[0] : undefined
            const issued = signed ? Date.parse(signed.issuedAt) : Number.NaN
            if (!signed || !result || result.input !== address || (result.status === 'flagged') !== record.flagged ||
                !Number.isFinite(issued) || Math.abs(clock() - issued) > MAX_ATTESTATION_SKEW_MS) {
              throw new OzoneUnavailableError('invalid_response')
            }
            // Bound to the node's own question, not only to the address string (audit).
            const askedChain = chain === undefined ? undefined : normalizeChain(chain) ?? chain
            if (result.chain !== askedChain || result.valid !== true ||
                (result.status !== 'clean' && result.status !== 'flagged') || !isNodePolicy(signed.policy)) {
              throw new OzoneUnavailableError('invalid_response')
            }
            if (typeof result.reference === 'string' && /^[\x21-\x7e]{1,128}$/.test(result.reference)) reference = result.reference
            // The signed body names the snapshot the verdict rests on.
            snapshot = answerSnapshot(signed.snapshot) ?? snapshot
          }
          return {
            flagged: record.flagged as boolean,
            ...(reference === undefined ? {} : { reference }),
            ...(snapshot === undefined ? {} : { snapshot }),
          }
        })()])
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}
