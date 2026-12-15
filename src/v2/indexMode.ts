import { isThisHostOrPrivate } from './endpoints'

/**
 * Index modes (`REDACTED_NODE_INDEX`): where a node gets the history it screens shields and deposits against.
 *
 * - `own` (the default): the tracing RPC and Midgard are the operator's own hosts. Everything the node does, it does as before.
 * - `providers`: two independent third-party sources, each a tracing RPC plus a Midgard URL on different hosts. The node asks both and
 *   acts only when they agree; a source that does not answer, or answers otherwise, is "unavailable" (fail closed, as for any other
 *   missing basis). Every deposit attestation is signed under the degraded domain, so that the network's `strict_screening` vote can
 *   refuse it, and own-funds attestations are off unless `REDACTED_PROVIDERS_OWN_FUNDS=true`.
 * - `none` (a light node): no Midgard and no provider. It relays, sends heartbeats and votes. A deposit attestation checks the
 *   depositor against the Ozone lists only and is signed degraded; no depositor's funding source is traced. Without a tracing RPC it
 *   screens no shield and attests no own funds: a shield, `GET /shieldable` and the own-funds routes answer `503 NODE_LIGHT`, so that a
 *   client uses a full node. With one (`REDACTED_SCREENING_TX_SEARCH_RPC`, any https host) it screens a shield by its senders
 *   (screening/shieldSenders.ts): a return without an own-funds attestation waits in the admission window, where the other nodes can
 *   still vote to reject it. It also attests own funds (`own_funds: "thornode"`, 2026-10-07), unless `REDACTED_LIGHT_OWN_FUNDS=false`,
 *   with the full node's rules and caps priced by THORNode's own pool depths (screening/thornodePrices.ts), but only on a tracing RPC it
 *   can trust for that (`own_funds_rpc`): its own (`own`: on this host or the operator's private network, or a public host the operator
 *   declares as their own THORNode with `REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true`), or two on different hosts that must agree on every
 *   own-funds reading (`agreeing`: `REDACTED_SCREENING_TX_SEARCH_RPC_2`). An attestation skips the admission window, so a third party's
 *   RPC that forges or hides an event must not be able to make foreign value look like the Reserve's funding; without either basis own
 *   funds are off on that node (`own_funds_attestations` in `off`), and its returns wait in the window. The own part of a return goes
 *   back at once, and what is not provably own waits as before.
 *
 * Exits are never blocked by any of this (screener.ts rule 8), and the mode is the node's own: the contract cannot see it, only the
 * `degraded` mark of an attestation (docs/node-operator.md, "Index modes").
 */

export type IndexMode = 'own' | 'providers' | 'none'

export const INDEX_MODE_SETTING = 'REDACTED_NODE_INDEX'
export const INDEX_MODES: readonly IndexMode[] = ['own', 'providers', 'none']

/** The settings of a provider (`providers` mode): its tracing RPC and its Midgard, two providers. */
export const PROVIDER_SETTINGS = [
  { rpc: 'REDACTED_PROVIDER_1_TX_SEARCH_RPC', midgard: 'REDACTED_PROVIDER_1_MIDGARD_URL' },
  { rpc: 'REDACTED_PROVIDER_2_TX_SEARCH_RPC', midgard: 'REDACTED_PROVIDER_2_MIDGARD_URL' },
] as const
/** `providers` mode: own-funds attestations, off unless this is `true`. */
export const PROVIDERS_OWN_FUNDS_SETTING = 'REDACTED_PROVIDERS_OWN_FUNDS'
/**
 * `none` mode with a tracing RPC: own-funds attestations (`own_funds: "thornode"`), on where the tracing RPC is one the node can trust for
 * them (`OwnFundsRpc`), unless this is `false`; `true` without such a basis is refused at start.
 */
export const LIGHT_OWN_FUNDS_SETTING = 'REDACTED_LIGHT_OWN_FUNDS'
/**
 * `none` mode with a tracing RPC on a public host: the operator declares it their own THORNode (on another server of theirs), so that own
 * funds are attested on it (`own_funds_rpc: "own"`). Refused where it does not apply (an RPC on this host or a private network is own already).
 */
export const LIGHT_RPC_OWN_SETTING = 'REDACTED_SCREENING_TX_SEARCH_RPC_OWN'
/**
 * `none` mode with a tracing RPC that is not the operator's own: a second tracing RPC on another host (the first one's URL rules), and every
 * own-funds reading goes through both, which must agree (`own_funds_rpc: "agreeing"`); shields are still screened on the first alone.
 */
export const LIGHT_SECOND_RPC_SETTING = 'REDACTED_SCREENING_TX_SEARCH_RPC_2'
/** The settings of a light node's basis for own funds, with the second RPC's plain-http permission: refused on every other node. */
export const LIGHT_OWN_FUNDS_RPC_SETTINGS = [LIGHT_RPC_OWN_SETTING, LIGHT_SECOND_RPC_SETTING, `${LIGHT_SECOND_RPC_SETTING}_ALLOW_LOOPBACK_HTTP`] as const

/**
 * Why a light node may trust its tracing RPC for own funds (`GET /node` `index.own_funds_rpc`): `own`, the operator's own (on this host or a
 * private network, or declared with REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true); `agreeing`, two tracing RPCs on different hosts that must
 * agree on every own-funds reading at pinned heights (a disagreement, or one of them not answering, signs nothing).
 */
export type OwnFundsRpc = 'own' | 'agreeing'

/**
 * The basis of a light node's own funds as its settings give it (unchecked: nodeConfig.ts refuses what does not apply first; the operator
 * tool's status reads the same): the tracing RPC on this host or a private network, or declared the operator's own, is `own`; else a second
 * one makes it `agreeing`; else there is none.
 */
export const lightOwnFundsRpc = (settings: { rpc?: string; own?: string; second?: string }): OwnFundsRpc | undefined => {
  if (!settings.rpc) return undefined
  let host: string
  try { host = new URL(settings.rpc).hostname } catch (_error) { return undefined }
  if (isThisHostOrPrivate(host) || settings.own === 'true') return 'own'
  return settings.second ? 'agreeing' : undefined
}

/**
 * One line at start (fixed text) on a light node whose own funds are off because its tracing RPC is a third party's that nothing backs:
 * how to turn them on.
 */
export const LIGHT_OWN_FUNDS_NO_BASIS_LINE = 'Relayer node: own-funds attestations are off on this light node: its tracing RPC is on a public host, ' +
  'which is no basis for them; to turn them on, run the tracing RPC on this host or your private network, set ' +
  'REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true if it is your own THORNode on another server, or add a second tracing RPC on another host ' +
  '(REDACTED_SCREENING_TX_SEARCH_RPC_2) that must agree with it; returns through this node wait in the admission window'

/**
 * Shadow mode of a light node's own funds (screening/ownFundsShadow.ts): a Midgard (https) whose pool prices and running swaps the node
 * compares every own-funds reading (priced by THORNode) with, counting and logging the differences and changing nothing. Only where a
 * light node attests own funds.
 */
export const OWN_FUNDS_SHADOW_MIDGARD_SETTING = 'REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL'
/** The operator's own tracing RPC and Midgard (`own` mode), and the permission to reach each over plain http on this host. */
export const OWN_INDEX_SETTINGS = [
  'REDACTED_SCREENING_TX_SEARCH_RPC', 'REDACTED_SCREENING_MIDGARD_URL',
  'REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP', 'REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP',
] as const
/**
 * The one index a light node may have (`none` mode): a tracing RPC, to screen a shield by its senders (screening/shieldSenders.ts), and the
 * permission to reach it over plain http on this host. Every other setting of the own index stays refused there.
 */
export const LIGHT_INDEX_SETTINGS = ['REDACTED_SCREENING_TX_SEARCH_RPC', 'REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP'] as const

/** The mode a setting names: unset or empty is `own`; anything else than the three values is refused. */
export const parseIndexMode = (env: NodeJS.ProcessEnv): IndexMode => {
  const raw = env[INDEX_MODE_SETTING]
  if (raw === undefined || raw === '') return 'own'
  if ((INDEX_MODES as readonly string[]).includes(raw)) return raw as IndexMode
  throw new Error(`Invalid ${INDEX_MODE_SETTING}`)
}

/** What a mode leaves out, in the words `GET /node` and `status` use. */
export type IndexOff = 'shield_screening' | 'own_funds_attestations' | 'deposit_source_check'

export type IndexInfo = {
  mode: IndexMode
  /** What this node does not do in this mode (empty for `own`). */
  off: IndexOff[]
  /** Present where every deposit attestation of the node is signed under the degraded domain (`providers` and `none`). */
  deposit_attestations?: 'degraded'
  /**
   * Present on a light node with a tracing RPC: it screens a shield by its senders (screening/shieldSenders.ts), and a return without an
   * own-funds attestation waits in the admission window. `shield_screening` is then not in `off`.
   */
  shields?: 'senders'
  /**
   * Present on a light node with a tracing RPC that attests own funds: with the full node's rules and caps, priced by THORNode's pool depths
   * (screening/thornodePrices.ts), on the basis `own_funds_rpc` names. `own_funds_attestations` is then not in `off`.
   */
  own_funds?: 'thornode'
  /** With `own_funds`: why the node trusts its tracing RPC for own funds (`own`, or `agreeing`: two that must agree). */
  own_funds_rpc?: OwnFundsRpc
}

/**
 * `ownFunds`: whether own-funds attestations are on (`own`: whatever the contract takes; `providers`: the setting; `none`: with a tracing
 * RPC on a basis `ownFundsRpc` names, unless REDACTED_LIGHT_OWN_FUNDS=false, and never without one). `shields`: a light node that screens
 * shields by their senders (`none` with REDACTED_SCREENING_TX_SEARCH_RPC); ignored in the other modes.
 */
export const indexInfo = (index: { mode: IndexMode; ownFunds: boolean; shields?: 'senders'; ownFundsRpc?: OwnFundsRpc }): IndexInfo => {
  if (index.mode === 'own') return { mode: 'own', off: [] }
  if (index.mode === 'providers') {
    return { mode: 'providers', off: index.ownFunds ? [] : ['own_funds_attestations'], deposit_attestations: 'degraded' }
  }
  if (index.shields === 'senders' && index.ownFunds && index.ownFundsRpc) {
    return {
      mode: 'none', off: ['deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders', own_funds: 'thornode',
      own_funds_rpc: index.ownFundsRpc,
    }
  }
  if (index.shields === 'senders') {
    return { mode: 'none', off: ['own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded', shields: 'senders' }
  }
  return { mode: 'none', off: ['shield_screening', 'own_funds_attestations', 'deposit_source_check'], deposit_attestations: 'degraded' }
}

/** What a light node answers on the routes it does not serve (`503`, no `Retry-After`: this node serves them in no hour). */
export const NODE_LIGHT_CODE = 'NODE_LIGHT'
export const NODE_LIGHT_ERROR = 'This node is a light node: it does not screen shields or attest own funds. Nothing was submitted or signed. Use a full node for this.'
/**
 * The same answer from a light node that screens shields by their senders, on what it still does not serve: own-funds quotes and
 * attestations, and a return that carries an own-funds attestation (it relays a return only without one, so that it waits).
 */
export const NODE_LIGHT_OWN_FUNDS_ERROR = 'This node is a light node: it screens a return by its senders and attests no own funds. ' +
  'Nothing was submitted or signed. Send the return without an own-funds attestation (it then waits in the admission window), or use a full node for this.'
/**
 * ... and on a return while the contract makes no return wait (its admission window is not in force, or this node could not read it): such a
 * node relays a return only because the window lets the other nodes reject it after its screening.
 */
export const NODE_LIGHT_NO_WINDOW_ERROR = 'This node is a light node: it relays a return only while the contract makes returns wait in the ' +
  'admission window, and no window is in force now. Nothing was submitted. Use a full node for this.'
