import { Express, Router } from 'express'

import { requireHttpsGate } from '../../security'
import { HopsConfig } from '../config'

const cors = require('cors')

/**
 * The node's API on its server (main.ts): CORS, the https gate, `/hops/v1`.
 *
 * CORS is not a protection of this API and none of its routes leans on it. Nothing here uses cookies or credentials (`credentials` stays off, so a browser
 * sends none and reads no answer that asks for them), no handler reads `Origin`, `Referer` or a cookie, and anyone can call every route without a browser.
 * What protects a state-changing route is its own check: a proof or a signature, the screening, the store's bounds, and the limits per client and in total.
 * So any origin may call by default (third-party frontends, IPFS gateways); `CORS_ORIGIN` restricts it for an operator who wants that (config.ts).
 */
export const mountHopsApi = (app: Express, router: Router, settings: { corsOrigin: HopsConfig['corsOrigin']; requireHttps: boolean; allowLoopbackHttp: boolean }) => {
  // No request logging of any kind (N1): no logger middleware is mounted, and the router writes nothing about requests.
  app.disable('x-powered-by')
  app.use(cors({ origin: settings.corsOrigin, credentials: false, exposedHeaders: ['Retry-After'] }))
  app.use(requireHttpsGate(settings.requireHttps, settings.allowLoopbackHttp))
  app.use('/hops/v1', router)
}
