import { isIP } from 'node:net'
import { RequestHandler } from 'express'

export const parseCorsOrigins = (value: string | undefined): string[] | false => {
  const origins = (value || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)

  if (origins.includes('*')) {
    throw new Error('CORS_ORIGIN must list explicit origins; wildcard access is not allowed')
  }

  return origins.length === 0 ? false : origins
}

/** 127.0.0.0/8 and ::1, also IPv4-mapped (::ffff:127.x.y.z) and bracketed: this host. */
export const isLoopbackAddress = (address: string | undefined): boolean => {
  if (typeof address !== 'string') return false
  const value = address.toLowerCase().replace(/^\[(.*)\]$/, '$1')
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value)
  const v4 = mapped ? mapped[1] : value
  if (isIP(v4) === 4) return v4.split('.')[0] === '127'
  return isIP(value) === 6 && /^(0{1,4}:){7}0{0,3}1$|^::(0{1,4}:){0,6}0{0,3}1$/.test(value)
}

export type ListenSettings = { port: number; host: string; loopback: boolean; warning?: string }

/**
 * Where the unpackaged service listens (`npm run start-api`): PORT (default
 * 8080) on LISTEN_HOST, an IP address, default 127.0.0.1 so only this host
 * (a reverse proxy on it) can connect. Any other address serves the API to
 * the network directly: allowed only when set explicitly, and warned about.
 * The packaged node ignores both and serves only its systemd socket.
 */
export const parseListenSettings = (env: NodeJS.ProcessEnv): ListenSettings => {
  const port = Number(env.PORT || '8080')
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }
  const host = env.LISTEN_HOST === undefined || env.LISTEN_HOST === '' ? '127.0.0.1' : env.LISTEN_HOST
  if (isIP(host) === 0) throw new Error('LISTEN_HOST must be an IP address (default 127.0.0.1)')
  const loopback = isLoopbackAddress(host)
  return {
    port, host, loopback,
    ...(loopback ? {} : {
      warning: `Warning: LISTEN_HOST=${host} serves the API on port ${port} to the network directly, not only to this host; ` +
        'forwarded headers (TRUST_PROXY_HOPS) count only on connections from this host. Firewall the port or use 127.0.0.1 behind a reverse proxy.',
    }),
  }
}

/** TRUST_PROXY_HOPS: the number of reverse proxies in front of the service, 0 to 8 (default 0). */
export const parseTrustProxyHops = (value: string | undefined): number => {
  const hops = Number(value || '0')
  if (!Number.isInteger(hops) || hops < 0 || hops > 8) {
    throw new Error('TRUST_PROXY_HOPS must be an integer between 0 and 8')
  }
  return hops
}

/**
 * Express's `trust proxy` for TRUST_PROXY_HOPS. Forwarded headers count only
 * on a connection from this host, for at most `hops` proxies: every peer of a
 * Unix socket (the packaged node's, which only nginx and local accounts can
 * reach), or a loopback address on TCP. A peer connecting from anywhere else
 * is its own client, whatever header it sends (audit: a numeric hop count
 * trusted every peer). On TCP a peer without an address (one that already
 * disconnected) is not trusted either.
 */
export const trustProxySetting = (hops: number, unixSocket: boolean): false | ((address: string | undefined, index: number) => boolean) => {
  parseTrustProxyHops(String(hops))
  if (hops === 0) return false
  return (address, index) => index < hops && (index > 0 || unixSocket || isLoopbackAddress(address))
}

/** An unset, empty or `false` value (the default), or `true`; anything else is refused. */
const parseFlag = (name: string, value: string | undefined): boolean => {
  if (value === undefined || value === '' || value === 'false') return false
  if (value === 'true') return true
  throw new Error(`Invalid ${name}`)
}

/**
 * REQUIRE_HTTPS: once true, `requireHttpsGate` below refuses every request
 * that did not arrive over https. Default false, so an unpackaged or
 * developer run of the service (for example `npm run start-api`, or the
 * local-chain E2E harness, neither of which sets it) is unaffected; the
 * packaged node's runtime.json always sets it true, and packaging/bootstrap.cjs
 * (checkRuntime) refuses to start the packaged node without it (audit vn35).
 */
export const parseRequireHttps = (value: string | undefined): boolean => parseFlag('REQUIRE_HTTPS', value)

/**
 * REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP: a development escape hatch for
 * REQUIRE_HTTPS. A request whose direct peer is loopback is accepted over
 * plain http regardless, for local testing without a TLS-terminating proxy in
 * front. Default false; the packaged runtime refuses this setting outright
 * (packaging/bootstrap.cjs checkRuntime): nginx is its only entry point, so
 * there is no legitimate loopback exception for it.
 */
export const parseRequireHttpsAllowLoopbackHttp = (value: string | undefined): boolean =>
  parseFlag('REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP', value)

/**
 * Express middleware for REQUIRE_HTTPS (mount early, for every route: the
 * packaged node is reached only through nginx's /private-api/, which strips
 * to this app's root). `req.secure` already honors TRUST_PROXY_HOPS through
 * `trustProxySetting` above: a forwarded X-Forwarded-Proto counts only from a
 * trusted hop, and never at all when TRUST_PROXY_HOPS=0, so a direct peer can
 * never claim https for itself. `allowLoopbackHttp` is
 * REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP: it exempts a request whose direct peer
 * is loopback (never a Unix-socket peer, which has no address of its own).
 * A refusal is fixed text and a fixed `kind`, so it is safe to log or show;
 * nothing about the request is echoed back.
 */
export const requireHttpsGate = (requireHttps: boolean, allowLoopbackHttp: boolean): RequestHandler => (req, res, next) => {
  if (!requireHttps || req.secure || (allowLoopbackHttp && isLoopbackAddress(req.socket.remoteAddress))) {
    next()
    return
  }
  res.setHeader('Cache-Control', 'no-store')
  res.status(421).send({ error: 'This node requires https.', code: 'HTTPS_REQUIRED', kind: 'https_required' })
}
