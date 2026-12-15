import { request } from 'node:http'
import { connect, isIPv6, Socket } from 'node:net'
import { connect as tlsConnect, TLSSocket } from 'node:tls'

import { isOnionHost } from '../protocol/endpoints'

/**
 * `HOPS_TOR_SOCKS` (host:port, a Tor SOCKS port): the only way this node reaches a .onion peer. The peer's name goes to the SOCKS port as a
 * name (SOCKS5, address type 3), so Tor resolves it and this host never looks it up by DNS; without the setting such peers are skipped
 * (gossip.ts). Only .onion hosts go through it.
 */
export type TorSocks = { host: string; port: number }

/** A fetch through the SOCKS port, for .onion hosts only (`fetch`'s shape, as gossip.ts uses it). */
export type OnionFetch = (url: string, init?: RequestInit) => Promise<Response>

/** The longest answer read from a peer: twice the largest request body the API takes (router.ts MAX_BODY_BYTES), a second proof with room. */
export const ONION_MAX_ANSWER_BYTES = 2_200_000
/** Without a signal of the caller's, a request ends after this long. */
export const ONION_DEFAULT_TIMEOUT_MS = 60_000

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i

/** `host:port` (a name, an IPv4 address or a bracketed IPv6 address; port 1 to 65,535), or undefined when it is not one. */
export const parseTorSocks = (value: string): TorSocks | undefined => {
  const match = /^(\[[^\]]+\]|[^:[\]]+):([1-9][0-9]{0,4})$/.exec(value.trim())
  if (!match) return undefined
  const port = Number(match[2])
  if (port > 65_535) return undefined
  const host = match[1].startsWith('[') ? match[1].slice(1, -1) : match[1]
  if (match[1].startsWith('[') ? !isIPv6(host) : (host.length > 253 || !NAME.test(host) || isOnionHost(host))) return undefined
  return { host, port }
}

const abortError = () => new DOMException('This operation was aborted', 'AbortError')

/** A connection to `host:port` through the SOCKS5 port (no authentication; the host is sent as a name). */
export const socksConnect = (socks: TorSocks, host: string, port: number, signal?: AbortSignal): Promise<Socket> => new Promise((resolve, reject) => {
  const name = Buffer.from(host, 'ascii')
  if (name.length < 1 || name.length > 255) return reject(new Error('SOCKS: a host name of 1 to 255 bytes'))
  if (signal?.aborted) return reject(abortError())
  const socket = connect({ host: socks.host, port: socks.port })
  let buffer = Buffer.alloc(0)
  let stage: 'method' | 'reply' = 'method'
  const fail = (error: Error) => {
    cleanup()
    socket.destroy()
    reject(error)
  }
  const onAbort = () => fail(abortError())
  const onError = (error: Error) => fail(error)
  const onClose = () => fail(new Error('SOCKS: the connection closed during the handshake'))
  const cleanup = () => {
    socket.removeListener('readable', onReadable)
    socket.removeListener('error', onError)
    socket.removeListener('close', onClose)
    signal?.removeEventListener('abort', onAbort)
  }
  const onReadable = () => {
    let chunk: Buffer | null
    while ((chunk = socket.read() as Buffer | null) !== null) buffer = Buffer.concat([buffer, chunk])
    if (stage === 'method') {
      if (buffer.length < 2) return
      if (buffer[0] !== 5 || buffer[1] !== 0) return fail(new Error('SOCKS: the port takes no connection without authentication'))
      buffer = buffer.subarray(2)
      stage = 'reply'
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])]))
    }
    if (buffer.length < 5) return
    if (buffer[0] !== 5) return fail(new Error('SOCKS: not a SOCKS5 answer'))
    if (buffer[1] !== 0) return fail(new Error(`SOCKS: the connection was refused (reply ${buffer[1]})`))
    const length = buffer[3] === 1 ? 10 : buffer[3] === 4 ? 22 : buffer[3] === 3 ? 7 + buffer[4] : -1
    if (length < 0) return fail(new Error('SOCKS: an unknown address type in the answer'))
    if (buffer.length < length) return
    const rest = buffer.subarray(length)
    cleanup()
    // From here the request's own listeners see the connection's errors; until they are attached none may go unheard.
    socket.on('error', () => undefined)
    if (rest.length) socket.unshift(rest)
    resolve(socket)
  }
  socket.on('readable', onReadable)
  socket.on('error', onError)
  socket.on('close', onClose)
  signal?.addEventListener('abort', onAbort, { once: true })
  socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])))
})

const NULL_BODY = new Set([101, 103, 204, 205, 304])
const REDIRECTS = new Set([301, 302, 303, 307, 308])

const bodyOf = (body: RequestInit['body']): Buffer | undefined => {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return Buffer.from(body)
  throw new TypeError('A request body through the SOCKS port is a string or bytes')
}

/**
 * HTTP/1.1 to a .onion host through the SOCKS port: http, or https with the host's certificate checked as any. Redirects are never followed
 * (`redirect: 'error'` refuses one; otherwise the 3xx answer comes back as it is); an answer longer than `maxAnswerBytes` is refused.
 */
export const createOnionFetch = (params: { socks: TorSocks; maxAnswerBytes?: number; timeoutMs?: number }): OnionFetch => {
  const maxAnswerBytes = params.maxAnswerBytes ?? ONION_MAX_ANSWER_BYTES
  const timeoutMs = params.timeoutMs ?? ONION_DEFAULT_TIMEOUT_MS
  return async (input, init = {}) => {
    const url = new URL(input)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new TypeError('Only http and https go through the SOCKS port')
    if (!isOnionHost(url.hostname)) throw new TypeError('Only .onion hosts go through the SOCKS port')
    if (url.username || url.password) throw new TypeError('A URL with credentials')
    const signal = init.signal ?? AbortSignal.timeout(timeoutMs)
    const body = bodyOf(init.body)
    const headers = new Headers(init.headers)
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    const raw = await socksConnect(params.socks, url.hostname.replace(/\.$/, ''), port, signal)
    let connection: Socket | TLSSocket = raw
    if (url.protocol === 'https:') {
      connection = await new Promise<TLSSocket>((resolve, reject) => {
        const secure = tlsConnect({ socket: raw, servername: url.hostname.replace(/\.$/, ''), ALPNProtocols: ['http/1.1'] })
        const onAbort = () => { secure.destroy(); reject(abortError()) }
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        secure.once('secureConnect', () => { signal.removeEventListener('abort', onAbort); resolve(secure) })
        secure.on('error', error => { signal.removeEventListener('abort', onAbort); secure.destroy(); reject(error) })
      })
    }
    return new Promise<Response>((resolve, reject) => {
      const outgoing: Record<string, string> = { host: url.host, connection: 'close' }
      headers.forEach((value, key) => { if (key !== 'host' && key !== 'connection') outgoing[key] = value })
      if (body) outgoing['content-length'] = String(body.length)
      let settled = false
      const finish = (error: Error | undefined, response?: Response) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (error) {
          req.destroy()
          connection.destroy()
          reject(error)
        } else {
          resolve(response!)
        }
      }
      const onAbort = () => finish(abortError())
      const req = request({ method: (init.method ?? 'GET').toUpperCase(), path: `${url.pathname}${url.search}`, headers: outgoing, setHost: false,
        createConnection: () => connection })
      req.on('error', error => finish(error))
      req.once('response', answer => {
        const status = answer.statusCode ?? 0
        if (init.redirect === 'error' && REDIRECTS.has(status)) return finish(new TypeError('A redirect where none is followed'))
        const declared = Number(answer.headers['content-length'] ?? 0)
        if (declared > maxAnswerBytes) return finish(new Error('The answer is too long'))
        const chunks: Buffer[] = []
        let size = 0
        answer.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxAnswerBytes) return finish(new Error('The answer is too long'))
          chunks.push(chunk)
        })
        answer.on('error', error => finish(error))
        answer.once('end', () => {
          try {
            const responseHeaders = new Headers()
            for (let index = 0; index + 1 < answer.rawHeaders.length; index += 2) responseHeaders.append(answer.rawHeaders[index], answer.rawHeaders[index + 1])
            finish(undefined, new Response(NULL_BODY.has(status) ? null : Buffer.concat(chunks), { status, statusText: answer.statusMessage ?? '', headers: responseHeaders }))
          } catch (error) {
            finish(error as Error)
          }
        })
      })
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      req.end(body)
    })
  }
}
