import type { Application, Router } from 'express'

/**
 * Where the node's own routes are served.
 *
 * They are at the root of its API: `/node`, `/relayer`, `/relay`, `/relay-bundle`, `/shieldable`,
 * `/deposit-attestation`, `/own-funds-attestation`, `/own-funds-quote` and, outside K mode, `/deployment`, `/tree`,
 * `/notes` and `/nullifiers`. (The packaged node is reached through nginx's `/private-api/`, which strips to this root.)
 *
 * The earlier spelling, the same names under `/v2`, answers as well until the legacy client and the live relayer have
 * moved. It is not documented and goes at launch (delete `LEGACY_ROUTE_PREFIX` and the second `use` below). Both are
 * mounted from the one router instance, never from a second one: every per-client and global limit, queue and cache of
 * the router counts both spellings together, so a client gains nothing by alternating them.
 */
export const LEGACY_ROUTE_PREFIX = '/v2'

export const mountNodeRoutes = (app: Pick<Application, 'use'>, router: Router): void => {
  app.use(router)
  app.use(LEGACY_ROUTE_PREFIX, router)
}
