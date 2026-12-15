import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'

import { pinnedBalances, pinnedSmartQuery, queryClientOf } from '../../v2/pinnedQuery'
import {
  AdmissionConfig, ChurnStatus, isAccountAddress, isFieldRefusal, isUnknownQuery, isUnknownVariantNamed, MAX_PENDING_QUERY_LIMIT, parseAdmissionConfig,
  parseChurnStatus, PendingDeposit,
} from '../../v2/node/contract'
import { applyTransportTimeout } from '../../v2/relayer'
import { isHex32, isRecord, toBase64, toHex } from '../primitives/bytes'
import { OWN_LEAF_SAMPLE_SLOTS_USED, ownLeafSampleQuery } from '../protocol/attestation'
import {
  AccountRecord, ChainAnswerError, DenomConfig, HopsConfig, HopsMode, LaneInfo, NodeInfo, NodeKeys, NodeMimir, NullifierRecord, parseAccount, parseConfig,
  parseDenomConfig, parseLane, parseMode, parseNodeInfo, parseNodeKeys, parseNodeMimir, parseNullifier, parsePending, parsePendingForVotes, parseQueueItem, parseSlow,
  parsePendingOwnerPolicyChanges, parsePendingRekeys, parseStandingOrders, PendingEntry, PendingOwnerPolicyChange, PendingRekey, QueueItem, SlowRecord, StandingOrder,
  verifierFor,
} from './chainTypes'

/**
 * What the node reads of the chain: the Strict proxy's queries (spec §6.7, WP-C's freeze 3 schemas), the stark verifier's
 * `verify` query (§6.12) and bank balances. Every method is read-only. Production reads one CometBFT RPC
 * through cosmjs; tests and the integration test run against the in-memory mock proxy (testing/mockProxy.ts), which
 * implements the same interface, and the conformance test (protocol/freeze3.test.ts) runs this reader against the
 * freeze 3 schemas.
 */
/**
 * Errata E-84 (release C): the key of the default class in `denoms {}`. Every valid native denomination without an entry of its own uses the
 * class's values (hops-proxy `lanes.rs` `DEFAULT_DENOM`, `current_config`); `*` itself is never a denomination.
 */
export const DEFAULT_DENOM_CLASS = '*'

/** The proxy's `util::valid_native_denom`: 3 to 128 ASCII bytes, a letter first, then letters, digits and `/ : . _ -`. */
export const validNativeDenom = (value: string): boolean => /^[A-Za-z][A-Za-z0-9/:._-]{2,127}$/.test(value)

/**
 * One denomination's configuration out of a `denoms {}` list, as the proxy's `current_config` finds it: its own entry wins; without one, a
 * valid native denomination takes the default class `*` (E-84) under its own name; `*` itself, or any other string, is no denomination.
 * With no `*` entry (release B, or a release C proxy whose DAO set none) only the denominations listed by name are configured, as before.
 */
export const denomConfigOf = (list: unknown[], denom: string): DenomConfig => {
  const entryOf = (name: string) => list.find(entry => isRecord(entry) && isRecord(entry.config) && entry.config.denom === name)
  if (denom === DEFAULT_DENOM_CLASS) throw new ChainAnswerError('denom')
  const own = entryOf(denom)
  if (own) return parseDenomConfig(own)
  const fallback = validNativeDenom(denom) ? entryOf(DEFAULT_DENOM_CLASS) : undefined
  if (!fallback) throw new ChainAnswerError('denom')
  return { ...parseDenomConfig(fallback), denom }
}

/**
 * Errata E-84: where the proxy has no `queued_denoms` (a release C build before E-92), the class denominations (no entry of their own, `*`
 * listed) come from the proxy's own bank balances (a class token in the Reserve is a balance of the proxy, and a queued withdrawal is paid
 * from it). Anyone can send a token to the proxy, so that list is bounded: at most this many, in name order, and the cut is reported
 * (`capped`). The list `queued_denoms` gives is never cut by this bound: it names only denominations with a queued payout.
 */
export const MAX_CLASS_QUEUE_DENOMS = 512
/** Errata E-92: a page of `queued_denoms` (the proxy's most). */
export const QUEUED_DENOMS_PAGE = 100
/**
 * The most pages of `queued_denoms` one reading follows (1,000,000 denominations): only a guard against an answer that never ends. Every
 * name is a denomination the queue owes a payout in, each a withdrawal the proxy accepted with its proof, so no chain comes near it; a
 * reading that reaches it reports `capped`.
 */
export const QUEUED_DENOMS_MAX_PAGES = 10_000
/** How long a proxy without `queued_denoms` (release B) is not asked for it again. */
export const QUEUED_DENOMS_RECHECK_MS = 10 * 60_000

/**
 * Errata E-108: the own-funds leaf the proxy checks. `slots_used`: the leaf binds the account's `slots_used` right after the nonce
 * (release C); `nonce`: release B's leaf, which binds the nonce only.
 */
export type OwnLeafForm = 'slots_used' | 'nonce'
/** The proxy's answer to the E-108 probe: the form, and its digest of the fixed sample (`ownLeafSampleQuery`); none where it has no such query. */
export type OwnLeafProbe = { form: OwnLeafForm; digest?: string }
/** The expiry height of the probe's sample (a digest only: the proxy checks no height in the query). */
export const OWN_LEAF_PROBE_EXPIRY = 1
/** How long a probe's answer stands where the proxy's code is not known; with the code, until the code changes (a migration). */
export const OWN_LEAF_FORM_RECHECK_MS = 10 * 60_000

/**
 * The denominations whose queue the node reads, by kind: `named`, every one `denoms {}` lists by name; `classed`, while the default class `*`
 * is listed, the class denominations (lanes.rs: a lane and a queue per denomination, the class's own under each name); `denoms`, both, sorted.
 * `capped`: the class list was cut (queueDenomsOf).
 */
export type QueueDenoms = { denoms: string[]; named: string[]; classed: string[]; capped: boolean }

/**
 * The denominations that can have a queue: every one `denoms {}` lists by name and, while the default class `*` is listed, the class
 * denominations. Those come from the proxy's `queued_denoms` query where it has one (errata E-92, release C: every denomination with a
 * queued outflow, open-all N1), all of them: the list holds only denominations the queue owes a payout in, so it is never cut by name
 * (`queuedComplete` false: the reading stopped at QUEUED_DENOMS_MAX_PAGES, reported as `capped`). Without the query they come from the
 * proxy's own bank balances: every valid native denomination it holds without an entry of its own (a queued withdrawal is paid from them;
 * anyone can send a coin to the proxy, hence the cut at MAX_CLASS_QUEUE_DENOMS in name order, reported as `capped`). Sorted, `*` never.
 */
export const queueDenomsOf = (list: unknown[], held: ReadonlyMap<string, bigint> | undefined, queued?: readonly string[], queuedComplete = true): QueueDenoms => {
  const named = new Set<string>()
  let classed = false
  for (const entry of list) {
    if (!isRecord(entry) || !isRecord(entry.config) || typeof entry.config.denom !== 'string') throw new ChainAnswerError('denoms')
    if (entry.config.denom === DEFAULT_DENOM_CLASS) classed = true
    else named.add(entry.config.denom)
  }
  const candidates = queued ?? (held ? [...held].filter(([, amount]) => amount > 0n).map(([denom]) => denom) : [])
  const ofClass = classed
    ? [...new Set(candidates)].filter(denom => denom !== DEFAULT_DENOM_CLASS && validNativeDenom(denom) && !named.has(denom)).sort()
    : []
  const cut = queued === undefined && ofClass.length > MAX_CLASS_QUEUE_DENOMS
  const kept = cut ? ofClass.slice(0, MAX_CLASS_QUEUE_DENOMS) : ofClass
  const namedList = [...named].sort()
  return { denoms: [...new Set([...namedList, ...kept])].sort(), named: namedList, classed: kept, capped: cut || (classed && queued !== undefined && !queuedComplete) }
}

/**
 * The note of a cut class list (queueDenomsOf `capped`): counted at every reading (`hops.chain.class_denoms_capped`) and written to the log
 * once an hour, so an operator sees it.
 */
export const createClassCutNotice = (metrics: { count(name: string): void }, log?: (line: string) => void, clock: () => number = Date.now) => {
  let lastLog = -Infinity
  return (kinds: Pick<QueueDenoms, 'capped' | 'classed'>): void => {
    if (!kinds.capped) return
    metrics.count('hops.chain.class_denoms_capped')
    if (clock() - lastLog < 3_600_000) return
    lastLog = clock()
    log?.(`HOPS node: the list of coins of the default class was cut at ${kinds.classed.length}: queued payouts in the coins past the cut are not cranked, watched or served by this node (a proxy without queued_denoms, errata E-92, names them by its bank balances, at most ${MAX_CLASS_QUEUE_DENOMS}; queued_denoms is read to its end, at most ${QUEUED_DENOMS_MAX_PAGES} pages)`)
  }
}

export interface HopsChain {
  height(): Promise<number>
  /** Errata E-75, review node-5: whether the RPC is catching up, and its latest block's time; undefined where it has no such answer (the mock). */
  syncInfo?(): Promise<{ catchingUp: boolean; latestBlockTimeMs: number }>
  config(): Promise<HopsConfig>
  mode(): Promise<HopsMode>
  mimir(): Promise<NodeMimir>
  node(operator: string): Promise<NodeInfo | undefined>
  /** Every registered node of the active set (endpoints for gossip, the active check of other nodes' attestations). */
  activeNodes(): Promise<NodeInfo[]>
  /** What is delegated to `operator` in `denom` (`node_delegation_pool`; 0 without a pool, or one in another denomination). */
  delegated(operator: string, denom: string): Promise<bigint>
  nodeKeys(operator: string): Promise<NodeKeys | undefined>
  /** Errata E-79: where `operator`'s reward credit and bond are paid (`node_payout`); undefined until its cold key has set one. */
  nodePayout(operator: string): Promise<string | undefined>
  account(address: string): Promise<AccountRecord | undefined>
  /** The account's standing orders (`standing_orders {account}`): a return kit runs under one (returnKitWatcher.ts). */
  standingOrders(account: string): Promise<StandingOrder[]>
  /**
   * FU-N5, errata E-86: the account's re-keys waiting in `pending_changes {account}` (none on a proxy without the re-key, release B):
   * a due one is the full key in force before anyone applies it (`fullKeyInForce`). Optional: fakes without it have none.
   */
  pendingRekeys?(account: string): Promise<PendingRekey[]>
  /**
   * G7 review 3: the account's waiting changes in `pending_changes {account}` that can remove, replace or change its owner policy's THORChain
   * rule (`parsePendingOwnerPolicyChanges`): the `account {}` record shows the policy before a due one is applied. Optional: a reader
   * without it has no owner policy a node relies on (relayScreen.ts `ownerPolicyReaderOf`).
   */
  pendingOwnerPolicyChanges?(account: string): Promise<PendingOwnerPolicyChange[]>
  innerSeen(inner: Uint8Array): Promise<boolean>
  /**
   * E-2: whether `address` ever made an accepted deposit into this proxy (a never-seen depositor is paused by the switch);
   * undefined when the contract cannot say (freeze 3 has no such query: the contract then decides alone).
   */
  depositorSeen(address: string): Promise<boolean | undefined>
  nullifier(nf: Uint8Array): Promise<NullifierRecord | undefined>
  isKnownRoot(root: Uint8Array): Promise<boolean>
  /** The exit lock of a nullifier: when it was first locked (the forced lane's clock; errata E-67: no pin any more). */
  exitLock(nf: Uint8Array): Promise<ExitLock | undefined>
  /** A registered attestation root's leaf count and expiry (`attest_root {node, root}`), if registered. */
  attestRoot(node: string, root: Uint8Array): Promise<{ count: number; expires: number } | undefined>
  /** The denomination's effective watch threshold `eff(V2)` now (`lane {denom}`): larger payouts are watched (§11). */
  watchThreshold(denom: string): Promise<bigint>
  /** `lane {denom}`: the watch threshold, Alarm, and when the queue's crank last ran (the queue release crank). */
  lane(denom: string): Promise<LaneInfo>
  /** One denomination's configuration from `denoms {}` (its `min_deposit` for the return precheck, D13); throws for one not configured. */
  denomConfig(denom: string): Promise<DenomConfig>
  /** `admission_config {}` in today's shape (the admission crank); undefined on a proxy without it. */
  admissionConfig(): Promise<AdmissionConfig | undefined>
  /** `churn_status {}` in today's shape (the churn crank); undefined on a proxy without it. */
  churnStatus(): Promise<ChurnStatus | undefined>
  /** One page of the admission window in today's shape (the reject voter: a return is today's `shield`). */
  pendingDeposits(startAfter: number | undefined, limit: number): Promise<PendingDeposit[] | undefined>
  /** The exact protocol fees of an account's calls now (`quote_call_fees`), for the digest an account call binds. */
  quoteCallFees?(account: string, calls: unknown[]): Promise<{ policyVersion: number; protocolFeeBps: number; protocolFees: Array<{ denom: string; amount: string }> }>
  /**
   * The denominations whose queue the node reads (queueDenomsOf): the listed ones and, under errata E-84's default class, the class
   * denominations with a queued payout (E-92; without `queued_denoms`, those the proxy holds).
   */
  denoms(): Promise<string[]>
  /**
   * The same by kind, with whether the class list was cut (queueDenomsOf): the queue crank reads the named ones at every check and the class
   * ones in turn. Absent (fakes): every one of `denoms()` counts as named.
   */
  queueDenomKinds?(): Promise<QueueDenoms>
  /** The same at a pinned height (the bulk feeds and the drive snapshot, which every node reads alike); absent: the listed ones only. */
  queueDenomsAt?(height: number): Promise<string[]>
  queue(denom: string, startAfter: number | undefined, limit: number): Promise<QueueItem[]>
  queueItem(id: number): Promise<QueueItem | undefined>
  slows(startAfter: string | undefined, limit: number): Promise<SlowRecord[]>
  pendingEntries(startAfter: number | undefined, limit: number): Promise<PendingEntry[]>
  /**
   * Errata E-90 (release C, owner decision X1): whether the proxy takes `admit_own_return`. The message has no query of its own; it ships
   * in release C together with `queued_denoms` (E-92), which release B answers as an unknown query, so a proxy that answers `queued_denoms`
   * is taken to take it (read again every QUEUED_DENOMS_RECHECK_MS). The admitter turns the path off as long when the proxy refuses the
   * message itself as an unknown variant (ownReturnAdmit.ts). Absent: never.
   */
  admitsOwnReturns?(): Promise<boolean>
  /**
   * Errata E-108: which own-funds leaf the proxy checks, by `own_funds_leaf_digest` of the fixed sample with `slots_used`: a proxy that
   * answers it checks the E-108 leaf; one that refuses that form's fields (release B: `slots_used` an unknown field) is asked the sample
   * without it, release B's leaf, and must answer that; one without the query at all is release B's form with no digest. Any other answer
   * or failure throws (nothing is assumed). The caller compares the digest with its own encoding (ownLeafForm.ts), so whatever the
   * refusal's wording, a form counts only where the proxy's digest of it is this node's. `code` names the proxy's code (the monitor's reading): an answer
   * stands until it changes, or OWN_LEAF_FORM_RECHECK_MS without one. Absent: release B's form.
   */
  ownLeafProbe?(code?: string): Promise<OwnLeafProbe>
  /**
   * The contract verifier's `QueryMsg::Verify { vk_id, public_inputs, proof }` (the "contract" verifier of §8.5), at the verifier in force
   * now, or at `verifier` (errata E-134: a second proof is checked where its item's first proof was, secondVerifier.ts).
   */
  contractVerify(vkId: number, publicInputs: Uint8Array, proof: Uint8Array, verifier?: string): Promise<boolean>
  /**
   * A verifier's `vk_set {}` (§6.12; the STARK verifier's keys, or an aggregation verifier's inner keys): its set digest and
   * key ids. Errata E-27: the digests are read from here and the proxy's config, never compiled into the node.
   */
  vkSet(verifier: string): Promise<VkSet>
  /**
   * The aggregation verifier's `verify { agg_vk_id, batch_digest, proof }` query (exactly these fields: the verifiers refuse
   * unknown ones, errata E-30): whether an outer proof verifies there, before the node pays gas for it.
   */
  aggVerify(aggVerifier: string, aggVkId: number, batchDigest: Uint8Array, proof: Uint8Array): Promise<boolean>
  balances(address: string): Promise<Map<string, bigint>>
  /** Bank balances at a pinned height (the `balances` feed). */
  balancesAt(address: string, height: number): Promise<Map<string, bigint>>
  /** A raw smart query of the proxy at a pinned height (bulk feeds, the leaf-encoding self-check); the answer as JSON. */
  queryAt(message: Record<string, unknown>, height: number): Promise<unknown>
  /**
   * Errata E-10: the code the proxy runs now (its code id and the code's SHA-256, lowercase hex), which tells the release build from the
   * rescue build (proxyBuild.ts), and the proxy's wasm admin. Undefined where the reader has no such answer.
   */
  proxyCode?(): Promise<ProxyCode>
  /**
   * Errata E-10, T02: the codes `timelock` (the proxy's wasm admin, the upgrade timelock) registered for its rescue lane, `rescue_codes {}`
   * (hops-timelock contract.rs `query_rescue_codes`). The timelock checks a code's checksum on chain when it registers it and never removes
   * a registration.
   */
  rescueCodes?(timelock: string): Promise<RescueCode[]>
}

/** `admin`: the proxy's wasm admin as the chain names it with the code id (the upgrade timelock); absent: none, or the reader does not say. */
export type ProxyCode = { codeId: number; checksum: string; admin?: string }
/** One registration of the timelock's rescue lane (errata E-10): the code id and its checksum (lowercase hex). */
export type RescueCode = { codeId: number; checksum: string }

/**
 * `RescueCodesResponse` (hops-timelock, freeze 3): `codes` with each code's id, checksum and registration height, and the targets
 * migrated through the rescue lane. Anything else is a wrong answer (ChainAnswerError), never an empty registry.
 */
export const parseRescueCodes = (answer: unknown): RescueCode[] => {
  if (!isRecord(answer) || !Array.isArray(answer.codes) || !Array.isArray(answer.emergency_activations)) throw new ChainAnswerError('rescue_codes')
  return answer.codes.map(entry => {
    if (!isRecord(entry) || !Number.isSafeInteger(entry.code_id) || (entry.code_id as number) < 0 || typeof entry.checksum !== 'string' ||
      !Number.isSafeInteger(entry.registered_height) || (entry.registered_height as number) < 0) throw new ChainAnswerError('rescue_codes entry')
    const checksum = entry.checksum.toLowerCase()
    if (!isHex32(checksum)) throw new ChainAnswerError('rescue_codes checksum')
    return { codeId: entry.code_id as number, checksum }
  })
}

const optional = (value: unknown): unknown => (value === null || value === undefined ? undefined : value)

/**
 * `ExitLockResponse` (freeze 3 v2.8): `locked_at`, the first lock height. Errata E-67 removed the pins of E-29 and E-31a and the `to`
 * this response carried for them; a rescue pin is keyed by the `Rd` its sender opens and shows only in the `hops_exit_lock` event.
 */
export type ExitLock = { lockedAt: number }
/** `VkSetResponse`: the set digest and the key ids it covers. */
export type VkSet = { setDigest: string; vkIds: number[] }

export const parseVkSet = (answer: unknown): VkSet => {
  if (!isRecord(answer) || !isHex32(answer.set_digest) || !Array.isArray(answer.entries)) throw new ChainAnswerError('vk_set')
  const vkIds = answer.entries.map(entry => {
    if (!isRecord(entry) || !Number.isInteger(entry.vk_id) || (entry.vk_id as number) < 0 || (entry.vk_id as number) > 0xffff) throw new ChainAnswerError('vk_set entry')
    return entry.vk_id as number
  })
  return { setDigest: answer.set_digest, vkIds }
}

/** One smart query of a contract (the proxy or its verifier) at the latest height. */
export type ContractQuerier = (contract: string, message: Record<string, unknown>) => Promise<unknown>

export type HopsChainReaderParams = {
  proxy: string
  query: ContractQuerier
  height(): Promise<number>
  syncInfo?(): Promise<{ catchingUp: boolean; latestBlockTimeMs: number }>
  balancesAt(address: string, height: number): Promise<Map<string, bigint>>
  queryAt(contract: string, message: Record<string, unknown>, height: number): Promise<unknown>
  proxyCode?(): Promise<ProxyCode>
}

/** The reader over any smart-query function (cosmjs in production, the schema-checking querier in the conformance test). */
export const createHopsChainReader = (params: HopsChainReaderParams): HopsChain => {
  const query = (message: Record<string, unknown>) => params.query(params.proxy, message)
  // The proxy's config as of the last read (the monitor reads it every tick): the verifier in force now is `verifier_for(now)`,
  // a scheduled switch's from its activation height on (§13.2).
  let lastConfig: HopsConfig | undefined
  const readConfig = async (): Promise<HopsConfig> => {
    const config = parseConfig(await query({ config: {} }))
    lastConfig = config
    return config
  }
  /** Until then a proxy that answered `queued_denoms` as an unknown query (release B) is not asked again; a migration is seen at the next look. */
  let queuedDenomsUnknownUntil = 0
  /** The last answer of the release C probe (admitsOwnReturns) and until when it stands. */
  let releaseCProbe: { value: boolean; until: number } | undefined
  /** Errata E-108: the last answer of the own-leaf probe, the code it was read under, and until when it stands without a code. */
  let leafProbe: { code: string | undefined; until: number; answer: OwnLeafProbe } | undefined
  const leafDigest = async (slotsUsed: number | null): Promise<string> => {
    const answer = await query(ownLeafSampleQuery(params.proxy, OWN_LEAF_PROBE_EXPIRY, slotsUsed))
    if (!isRecord(answer) || typeof answer.digest !== 'string' || !/^[0-9a-f]{64}$/.test(answer.digest)) throw new ChainAnswerError('own_funds_leaf_digest')
    return answer.digest
  }
  /**
   * Errata E-92 (open-all N1): the proxy's `queued_denoms` at a height, every page to its end (`complete` false only where the reading
   * stopped at QUEUED_DENOMS_MAX_PAGES); undefined when the proxy has no such query (release B, or a release C build before E-92).
   */
  const queuedDenomsAt = async (height: number): Promise<{ names: string[]; complete: boolean } | undefined> => {
    if (Date.now() < queuedDenomsUnknownUntil) return undefined
    const names: string[] = []
    let startAfter: string | undefined
    for (let page = 0; ; page++) {
      if (page >= QUEUED_DENOMS_MAX_PAGES) return { names, complete: false }
      let answer: unknown
      try {
        answer = await params.queryAt(params.proxy, { queued_denoms: { start_after: startAfter ?? null, limit: QUEUED_DENOMS_PAGE } }, height)
      } catch (error) {
        if (startAfter === undefined && isUnknownQuery(error)) {
          queuedDenomsUnknownUntil = Date.now() + QUEUED_DENOMS_RECHECK_MS
          return undefined
        }
        throw error
      }
      const rows = isRecord(answer) && Array.isArray(answer.denoms) ? answer.denoms : undefined
      if (!rows) throw new ChainAnswerError('queued_denoms')
      for (const row of rows) {
        if (!isRecord(row) || typeof row.denom !== 'string' || (startAfter !== undefined && row.denom <= startAfter)) throw new ChainAnswerError('queued_denoms')
        names.push(row.denom)
        startAfter = row.denom
      }
      if (rows.length < QUEUED_DENOMS_PAGE) return { names, complete: true }
    }
  }
  // DenomsResponse lists `{ config: DenomConfig, pending }`. Errata E-84: the default class `*` is listed too, but it is no denomination; the
  // denominations that use it have no entry, so their names come from the queue's own list (E-92) or what the proxy holds (queueDenomsOf).
  const queueDenomsRead = async (height: number): Promise<QueueDenoms> => {
    const answer = await params.queryAt(params.proxy, { denoms: {} }, height)
    const list = isRecord(answer) && Array.isArray(answer.denoms) ? answer.denoms : undefined
    if (!list) throw new ChainAnswerError('denoms')
    const classed = list.some(entry => isRecord(entry) && isRecord(entry.config) && entry.config.denom === DEFAULT_DENOM_CLASS)
    if (!classed) return queueDenomsOf(list, undefined)
    const queued = await queuedDenomsAt(height)
    return queued ? queueDenomsOf(list, undefined, queued.names, queued.complete) : queueDenomsOf(list, await params.balancesAt(params.proxy, height))
  }
  return {
    height: () => params.height(),
    ...(params.syncInfo ? { syncInfo: () => params.syncInfo!() } : {}),
    config: readConfig,
    mode: async () => parseMode(await query({ mode: {} })),
    mimir: async () => parseNodeMimir(await query({ node_mimir: {} })),
    node: async operator => {
      const answer = optional(await query({ node: { address: operator } }))
      return answer === undefined ? undefined : parseNodeInfo(answer)
    },
    activeNodes: async () => {
      const nodes: NodeInfo[] = []
      let startAfter: string | null = null
      for (let page = 0; page < 10; page++) {
        const answer = await query({ active_nodes: { start_after: startAfter, limit: 30 } })
        if (!isRecord(answer) || !Array.isArray(answer.nodes)) throw new ChainAnswerError('nodes')
        const parsed = answer.nodes.map(parseNodeInfo)
        nodes.push(...parsed.filter(node => node.active))
        if (parsed.length < 30) break
        startAfter = parsed[parsed.length - 1].operator
      }
      return nodes
    },
    delegated: async (operator, denom) => {
      const answer = optional(await query({ node_delegation_pool: { operator } }))
      if (answer === undefined) return 0n
      if (!isRecord(answer) || !isRecord(answer.pool) || typeof answer.pool.denom !== 'string' || typeof answer.pool.tokens !== 'string' || !/^[0-9]{1,39}$/.test(answer.pool.tokens)) throw new ChainAnswerError('delegation pool')
      return answer.pool.denom === denom ? BigInt(answer.pool.tokens) : 0n
    },
    nodeKeys: async operator => {
      const answer = optional(await query({ node_keys: { operator } }))
      return answer === undefined ? undefined : parseNodeKeys(answer)
    },
    nodePayout: async operator => {
      const answer = optional(await query({ node_payout: { operator } }))
      if (answer === undefined) return undefined
      if (typeof answer !== 'string' || !isAccountAddress(answer, answer.split('1')[0])) throw new ChainAnswerError('node_payout')
      return answer
    },
    account: async address => {
      const answer = optional(await query({ account: { address } }))
      return answer === undefined ? undefined : parseAccount(answer)
    },
    standingOrders: async account => parseStandingOrders(await query({ standing_orders: { account } })),
    pendingRekeys: async account => parsePendingRekeys(await query({ pending_changes: { account } })),
    pendingOwnerPolicyChanges: async account => parsePendingOwnerPolicyChanges(await query({ pending_changes: { account } })),
    innerSeen: async inner => {
      const answer = await query({ inner_seen: { inner: toHex(inner) } })
      if (!isRecord(answer) || typeof answer.seen !== 'boolean') throw new ChainAnswerError('inner_seen')
      return answer.seen
    },
    depositorSeen: async address => {
      // E-2: requested of WP-C (bunker/freeze/E-node.md); freeze 3 has no such query, so the answer is "unknown" and the
      // contract decides alone (`NewAccountsPaused`).
      let answer: unknown
      try {
        answer = await query({ depositor_seen: { address } })
      } catch (error) {
        if (isUnknownQuery(error)) return undefined
        throw error
      }
      if (!isRecord(answer) || typeof answer.seen !== 'boolean') throw new ChainAnswerError('depositor_seen')
      return answer.seen
    },
    nullifier: async nf => {
      const answer = optional(await query({ nullifier: { nf: toHex(nf) } }))
      return answer === undefined ? undefined : parseNullifier(answer)
    },
    isKnownRoot: async root => {
      const answer = await query({ is_known_root: { root: toHex(root) } })
      if (!isRecord(answer) || typeof answer.known !== 'boolean') throw new ChainAnswerError('is_known_root')
      return answer.known
    },
    exitLock: async nf => {
      const answer = await query({ exit_lock: { nf: toHex(nf) } })
      // ExitLockResponse (freeze 3 v2.8): `{ locked_at: Option<u64> }`.
      if (!isRecord(answer)) throw new ChainAnswerError('exit_lock')
      const height = optional(answer.locked_at)
      if (height === undefined) return undefined
      if (typeof height !== 'number' || !Number.isSafeInteger(height) || height < 0) throw new ChainAnswerError('exit_lock locked_at')
      return { lockedAt: height }
    },
    attestRoot: async (node, root) => {
      const answer = await query({ attest_root: { node, root: toHex(root) } })
      if (!isRecord(answer) || answer.registered !== true) return undefined
      const expires = optional(answer.expires)
      const count = optional(answer.count)
      if (expires === undefined || count === undefined) return undefined
      return { count: Number(count), expires: Number(expires) }
    },
    watchThreshold: async denom => parseLane(await query({ lane: { denom } })).watch,
    lane: async denom => parseLane(await query({ lane: { denom } })),
    denomConfig: async denom => {
      const answer = await query({ denoms: {} })
      const list = isRecord(answer) && Array.isArray(answer.denoms) ? answer.denoms : undefined
      if (!list) throw new ChainAnswerError('denoms')
      return denomConfigOf(list, denom)
    },
    admissionConfig: async () => {
      try {
        return parseAdmissionConfig(await query({ admission_config: {} }))
      } catch (error) {
        if (isUnknownQuery(error)) return undefined
        throw error
      }
    },
    churnStatus: async () => {
      try {
        return parseChurnStatus(await query({ churn_status: {} }))
      } catch (error) {
        if (isUnknownQuery(error)) return undefined
        throw error
      }
    },
    pendingDeposits: async (startAfter, limit) => {
      const answer = await query({ pending_deposits: { start_after: startAfter ?? null, limit: Math.min(limit, MAX_PENDING_QUERY_LIMIT) } })
      if (!isRecord(answer) || !Array.isArray(answer.pending)) throw new ChainAnswerError('pending_deposits')
      return answer.pending.map(parsePendingForVotes)
    },
    quoteCallFees: async (account, calls) => {
      const answer = await query({ quote_call_fees: { account, calls } })
      if (!isRecord(answer) || !Array.isArray(answer.protocol_fees)) throw new ChainAnswerError('quote_call_fees')
      return {
        policyVersion: Number(answer.policy_version), protocolFeeBps: Number(answer.protocol_fee_bps),
        protocolFees: (answer.protocol_fees as Array<{ denom: string; amount: string }>).map(coin => ({ denom: String(coin.denom), amount: String(coin.amount) })),
      }
    },
    denoms: async () => (await queueDenomsRead(await params.height())).denoms,
    queueDenomKinds: async () => queueDenomsRead(await params.height()),
    queueDenomsAt: async height => (await queueDenomsRead(height)).denoms,
    queue: async (denom, startAfter, limit) => {
      const answer = await query({ queue: { denom, start_after: startAfter ?? null, limit } })
      if (!isRecord(answer) || !Array.isArray(answer.items)) throw new ChainAnswerError('queue')
      return answer.items.map(parseQueueItem)
    },
    queueItem: async id => {
      const answer = optional(await query({ queue_item: { id } }))
      return answer === undefined ? undefined : parseQueueItem(answer)
    },
    slows: async (startAfter, limit) => {
      const answer = await query({ slows: { start_after: startAfter ?? null, limit } })
      if (!isRecord(answer) || !Array.isArray(answer.requests)) throw new ChainAnswerError('slows')
      return answer.requests.map(parseSlow)
    },
    pendingEntries: async (startAfter, limit) => {
      const answer = await query({ pending_deposits: { start_after: startAfter ?? null, limit } })
      if (!isRecord(answer) || !Array.isArray(answer.pending)) throw new ChainAnswerError('pending_deposits')
      return answer.pending.map(parsePending)
    },
    admitsOwnReturns: async () => {
      if (releaseCProbe && Date.now() < releaseCProbe.until) return releaseCProbe.value
      let value = true
      try {
        const answer = await query({ queued_denoms: { start_after: null, limit: 1 } })
        if (!isRecord(answer) || !Array.isArray(answer.denoms)) throw new ChainAnswerError('queued_denoms')
      } catch (error) {
        if (!isUnknownQuery(error)) throw error
        value = false
        queuedDenomsUnknownUntil = Date.now() + QUEUED_DENOMS_RECHECK_MS
      }
      releaseCProbe = { value, until: Date.now() + QUEUED_DENOMS_RECHECK_MS }
      return value
    },
    ownLeafProbe: async code => {
      if (leafProbe && leafProbe.code === code && (code !== undefined || Date.now() < leafProbe.until)) return leafProbe.answer
      let answer: OwnLeafProbe
      try {
        answer = { form: 'slots_used', digest: await leafDigest(OWN_LEAF_SAMPLE_SLOTS_USED) }
      } catch (error) {
        if (isUnknownVariantNamed(error, 'own_funds_leaf_digest')) answer = { form: 'nonce' }
        else if (isFieldRefusal(error)) answer = { form: 'nonce', digest: await leafDigest(null) }
        else throw error
      }
      leafProbe = { code, until: Date.now() + OWN_LEAF_FORM_RECHECK_MS, answer }
      return answer
    },
    contractVerify: async (vkId, publicInputs, proof, at) => {
      if (at === undefined && lastConfig === undefined) await readConfig()
      const verifier = at ?? verifierFor(lastConfig as HopsConfig, await params.height())
      const answer = await params.query(verifier, { verify: { vk_id: vkId, public_inputs: toBase64(publicInputs), proof: toBase64(proof) } })
      if (!isRecord(answer) || typeof answer.valid !== 'boolean') throw new ChainAnswerError('verify')
      return answer.valid
    },
    vkSet: async verifierAddress => parseVkSet(await params.query(verifierAddress, { vk_set: {} })),
    aggVerify: async (aggVerifier, aggVkId, batchDigest, proof) => {
      const answer = await params.query(aggVerifier, { verify: { agg_vk_id: aggVkId, batch_digest: toHex(batchDigest), proof: toBase64(proof) } })
      if (!isRecord(answer) || typeof answer.valid !== 'boolean') throw new ChainAnswerError('agg verify')
      return answer.valid
    },
    balances: async address => params.balancesAt(address, await params.height()),
    balancesAt: (address, height) => params.balancesAt(address, height),
    queryAt: (message, height) => params.queryAt(params.proxy, message, height),
    ...(params.proxyCode ? { proxyCode: () => params.proxyCode!() } : {}),
    rescueCodes: async timelock => parseRescueCodes(await params.query(timelock, { rescue_codes: {} })),
  }
}

/** Reads of one proxy over one RPC, through cosmjs (bounded per call). */
export const createCosmjsHopsChain = async (params: { rpc: string; proxy: string; timeoutMs?: number }): Promise<HopsChain> => {
  const client = await CosmWasmClient.connect(params.rpc)
  applyTransportTimeout(client, params.timeoutMs ?? 10_000)
  const queryClient = queryClientOf(client)
  return createHopsChainReader({
    proxy: params.proxy,
    query: (contract, message) => client.queryContractSmart(contract, message),
    height: () => client.getHeight(),
    syncInfo: async () => {
      // cosmjs' getHeight reads this same answer and leaves out catching_up.
      const { syncInfo } = await (client as unknown as { forceGetCometClient(): { status(): Promise<{ syncInfo: { catchingUp: boolean; latestBlockTime: { getTime(): number } } }> } }).forceGetCometClient().status()
      return { catchingUp: syncInfo.catchingUp, latestBlockTimeMs: syncInfo.latestBlockTime.getTime() }
    },
    balancesAt: async (address, height) => {
      if (!queryClient) throw new Error('This RPC client cannot read balances')
      return pinnedBalances(queryClient, address, height)
    },
    queryAt: async (contract, message, height) => {
      if (!queryClient) throw new Error('This RPC client cannot pin a height')
      return pinnedSmartQuery(queryClient, contract, message, height)
    },
    proxyCode: proxyCodeReader(client, params.proxy),
  })
}

/**
 * Errata E-10: the proxy's code through a cosmjs client. The contract's code id and wasm admin are read each time (a migration to the rescue
 * build changes the code id, an admin change the admin); a code's checksum never changes, and reading it fetches the whole code, so it is
 * read once per code id.
 */
export const proxyCodeReader = (client: Pick<CosmWasmClient, 'getContract' | 'getCodeDetails'>, proxy: string): (() => Promise<ProxyCode>) => {
  const checksums = new Map<number, string>()
  return async () => {
    const { codeId, admin } = await client.getContract(proxy)
    let checksum = checksums.get(codeId)
    if (checksum === undefined) {
      checksum = String((await client.getCodeDetails(codeId)).checksum).toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(checksum)) throw new ChainAnswerError('code checksum')
      checksums.set(codeId, checksum)
    }
    return { codeId, checksum, ...(admin ? { admin } : {}) }
  }
}
