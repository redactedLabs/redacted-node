import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { toBech32 } from '@cosmjs/encoding'

const express = require('express')

import { createRelayMetrics, V2RelayMetrics } from '../../v2/metrics'
import { V2ScreeningRefusedError } from '../../v2/screening/errors'
import { OwnFundsReading } from '../../v2/screening/ownFunds'
import { DepositSourceCheck } from '../../v2/screening/depositSources'
import { ShieldAccounting } from '../../v2/screening/relayScreening'
import { ScreeningDecision } from '../../v2/screening/log'
import { Screener } from '../../v2/screening/screener'
import { toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, slhKeygenFromSeeds } from '../primitives/slhdsa'
import { HopsRole } from '../api/router'
import { ForcedExitJob } from '../node/forcedExit'
import { Aggregator } from '../node/batch'
import { DiskStatus } from '../node/health'
import { ProxyChecksums } from '../node/proxyBuild'
import { OwnFundsSource } from '../node/ownFunds'
import { createHopsNode, HopsNode } from '../node/service'
import { createMockVerifier } from '../node/verifiers'
import { WatchtowerOwner } from '../node/watchtower'
import { createLocalSigner } from '../signer/localSigner'
import { startSignerProcess } from '../signer/signerClient'
import { freeze3Check } from './freeze3'
import { createMockProxy, MockOptions, MockProxy } from './mockProxy'

/**
 * The node-level integration harness: the mock proxy and real HOPS nodes (createHopsNode, the /hops/v1 router behind an
 * HTTP server on loopback), driven by explicit job ticks and block advances. Test only.
 */
export const address = (seed: number, length = 20) => toBech32('thor', Uint8Array.from({ length }, (_value, index) => (seed * 31 + index) & 0xff))

/** A screener over a list of flagged THORChain addresses (everything else clean, nothing degraded). */
export const listScreener = (flagged: Set<string> = new Set(), degraded = false): Screener => ({
  async screen(targets) {
    if (targets.some(target => flagged.has(target.address))) throw new V2ScreeningRefusedError('flagged')
    return { degraded }
  },
  async verdicts(targets) { return new Map(targets.map(target => [`${target.chain}:${target.address}`, flagged.has(target.address) ? 'flagged' as const : 'clean' as const])) },
  // The list is this node's own: a look into it needs no online call (the relay screen's `local`).
  async localFlags(targets) { return { flagged: new Set(targets.filter(target => flagged.has(target.address)).map(target => `${target.chain}:${target.address}`)), unscreenable: false } },
  async flags(targets) {
    return { flags: targets.filter(target => flagged.has(target.address)).map(target => ({ address: target.address, chain: target.chain,
      purposes: [target.purpose], basis: 'ozone_online' as const, reference: 'test-list' })), unscreenable: false, unavailable: false }
  },
  mode: () => 'ozone', strict: () => false, canServe: () => true, restore: () => 0,
  describe: () => ({ mode: 'ozone', strict: false, online: 'ok' }),
})

/**
 * The funding-source accounting as a test sets it (E-52, the screened-return leaf and the reject voter): per account and denomination
 * what is held back for a flagged source (`shieldable = balance − heldBack`), and the flagged sources to cite; the accounting's own rules
 * are tested in v2/screening.
 */
export const screenedTable = (proxy: MockProxy) => {
  const heldBack = new Map<string, Map<string, bigint>>()
  const flagged = new Map<string, Array<{ address: string; chain: string }>>()
  const accounting: Pick<ShieldAccounting, 'account'> = {
    async account(subwallet) {
      if (!proxy.state.accounts.has(subwallet)) throw new V2ScreeningRefusedError('unscreenable', 'not_subwallet')
      const coins = new Map<string, { denom: string; balance: bigint; shieldable: bigint; heldBack: bigint; reasons: Map<string, bigint> }>()
      // RUNE always, and any other denomination the account holds (errata E-84: a class token is accounted like RUNE).
      const denoms = [...new Set(['rune', ...proxy.denomsHeld(subwallet)])]
      for (const [denom, balance] of denoms.map(denom => [denom, proxy.balance(subwallet, denom)]) as Array<[string, bigint]>) {
        const held = heldBack.get(subwallet)?.get(denom) ?? 0n
        coins.set(denom, { denom, balance, shieldable: balance > held ? balance - held : 0n, heldBack: held, reasons: new Map(held > 0n ? [['flagged_source', held]] : []) })
      }
      return { subwallet, height: proxy.height, coins, deficits: 0, shields: [], flaggedSources: flagged.get(subwallet) ?? [] } as unknown as Awaited<ReturnType<ShieldAccounting['account']>>
    },
  }
  return {
    accounting,
    holdBack: (account: string, denom: string, amount: bigint, source?: { address: string; chain: string }) => {
      heldBack.set(account, new Map([...(heldBack.get(account) ?? []), [denom, amount]]))
      if (source) flagged.set(account, [...(flagged.get(account) ?? []), source])
    },
  }
}

/** Own funds as a test sets them: per account and denomination (the accounting's rules are tested in v2/screening). */
export const ownFundsTable = (proxy: MockProxy) => {
  const own = new Map<string, Map<string, bigint>>()
  /** K-N1: the coins a running swap of the account may yet take (as the replay names them). */
  const swaps = new Map<string, string[]>()
  /** Errata E-90: per account, the own part a test gives each of its debits to the Reserve (by height and denomination); unset: all own. */
  const reserveOwn = new Map<string, Map<string, bigint>>()
  const consistent = new Map<string, boolean>()
  /** REVIEW1-node: accounts whose replay cannot tell the leaf of a return (as the K dialect, or a ledger read before it was recorded). */
  const leafless = new Set<string>()
  /** The node leaf the account's return at `height` went in on, as the proxy's `hops_return` event names it; undefined unless one. */
  const leafAt = (account: string, height: number): 'own' | 'screened' | 'none' | undefined => {
    if (leafless.has(account)) return undefined
    const leaves = new Set(proxy.state.events.filter(item => item.action === 'hops_return' && item.account === account && item.height === height)
      .map(item => item.leaf as 'own' | 'screened' | 'none'))
    return leaves.size === 1 ? [...leaves][0] : undefined
  }
  const source: OwnFundsSource = {
    async read(account): Promise<OwnFundsReading> {
      const swapDenoms = swaps.get(account) ?? []
      return { subwallet: account, height: proxy.height, foreign: new Map(), swapRunning: swapDenoms.length > 0, swapDenoms: [...swapDenoms], own: new Map(own.get(account) ?? []) }
    },
    async isAccount(candidate) { return proxy.state.accounts.has(candidate) },
    // The account's debits to the Reserve are its returns on the mock (each slot's coin moved to the proxy at the return's height).
    async returns(account) {
      const debits = proxy.state.txs.filter(tx => tx.code === 0).flatMap(tx => tx.messages.flatMap(message => {
        const body = (message.msg as { return?: { account: string; slots: Array<{ coin: { denom: string; amount: string } }> } }).return
        if (message.contract !== proxy.deployment.proxy || !body || body.account !== account) return []
        return body.slots.map(slot => {
          const amount = BigInt(slot.coin.amount)
          const fromOwn = reserveOwn.get(account)?.get(`${tx.height}|${slot.coin.denom}`) ?? amount
          const leaf = leafAt(account, tx.height)
          return { height: tx.height, tx: tx.hash, to: proxy.deployment.proxy, denom: slot.coin.denom, amount, fromOwn: fromOwn < amount ? fromOwn : amount,
            ...(leaf ? { leaf } : {}) }
        })
      }))
      return { height: proxy.height, consistent: consistent.get(account) ?? true, debits }
    },
  }
  return {
    source,
    set: (account: string, denom: string, amount: bigint) => own.set(account, new Map([...(own.get(account) ?? []), [denom, amount]])),
    swapping: (account: string, denoms: string[]) => swaps.set(account, denoms),
    /** Errata E-90: the return at `height` in `denom` took only `fromOwn` of the account's own value (the rest was third-party money). */
    returnedOwn: (account: string, height: number, denom: string, fromOwn: bigint) =>
      reserveOwn.set(account, new Map([...(reserveOwn.get(account) ?? []), [`${height}|${denom}`, fromOwn]])),
    /** Errata E-90: the account's replay does not reach the chain's balance (nothing of it is trusted). */
    inconsistent: (account: string) => consistent.set(account, false),
    /** The account's replay reaches the chain's balance again. */
    consistent: (account: string) => consistent.delete(account),
    /** REVIEW1-node: the account's replay names no return's leaf (`true`), or names them again. */
    leafless: (account: string, on = true) => (on ? leafless.add(account) : leafless.delete(account)),
  }
}

export type TestNode = {
  node: HopsNode
  operator: string
  relayer: string
  base: string
  server: Server
  log: string[]
  notifications: string[]
  /** The screening record's entries (reject votes record theirs before they are sent). */
  decisions: ScreeningDecision[]
  /** What the operator's metrics log would show (privacy-safe aggregates, never in a public answer). */
  metrics: V2RelayMetrics
  close(): Promise<void>
}

export const startTestNode = async (proxy: MockProxy, options: {
  seed: number
  roles?: HopsRole[]
  peers?: () => string[]
  /** Use the separate signer process (slower start); the in-process signer otherwise. */
  signerProcess?: boolean
  active?: boolean
  register?: boolean
  ownFunds?: OwnFundsSource
  /** E-52: the accounting the screened-return leaf and the reject voter read (a test's table: screenedTable). */
  accounting?: Pick<ShieldAccounting, 'account'>
  screener?: Screener
  depositSources?: DepositSourceCheck
  attestationValidityBlocks?: number
  depositAttestationValidityBlocks?: number
  /** D16: the operator's extra refusals of the relay screen. */
  relayScreenExtraList?: ReadonlySet<string>
  watchtowerOwners?: WatchtowerOwner[]
  forcedExits?: ForcedExitJob[]
  ownerAccount?: string
  /** The cranks and the reject voter (on by default, as in the package). */
  cranks?: boolean
  /** An outer prover for the aggregate role. */
  aggregator?: Aggregator
  /** E-27: the aggregation verifiers' set digest the outer prover was built for. */
  aggregatorSetDigest?: string
  batchWindowBlocks?: number
  batchMaxPending?: number
  batchMaxPendingBytes?: number
  /** The box's disk guard reading (health.ts). */
  diskStatus?: () => DiskStatus | undefined
  /** Errata E-75: keep held messages in this directory (they survive a restart of the node); memory only without one. */
  holdDir?: string
  holdMaxEntries?: number
  holdMaxBytes?: number
  holdPerClient?: number
  /** The height a hold is sent at, inside its window (random by default). */
  holdPick?: (low: number, high: number) => number
  /** The height the node joined the active set (`active_since`). */
  activeSince?: number
  /** The router's limits. */
  limits?: Parameters<typeof createHopsNode>[0]['limits']
  /** Stage A: the node takes return kits and runs them (off without it, as in the package). */
  returnKits?: Parameters<typeof createHopsNode>[0]['returnKits']
  /** Stage B: the node takes driver packages and drives them (off without it, as in the package). */
  drive?: Parameters<typeof createHopsNode>[0]['drive']
  /** The screening record as main.ts wires it (the test's own log); by default the decisions are only kept in `decisions`. */
  record?: (decision: ScreeningDecision) => void
  /** Partner receipts (on by default, as in the package). */
  partnerReceipts?: boolean
  /** Errata E-90: the own-return admitter (on by default where the node has the roles and an own-funds source with `returns`). */
  ownReturnAdmit?: boolean
  /** Errata E-94 (F1): reads of one stored blob an hour. */
  blobReadsPerIdPerHour?: number
  /** REVIEW4-node M2: the blob store's bounds. */
  blobMaxBytes?: number
  blobMaxEntries?: number
  /** Errata E-10: the release and rescue builds' checksums (`HOPS_PROXY_*_CHECKSUMS`; release B's by default). */
  proxyChecksums?: ProxyChecksums
}): Promise<TestNode> => {
  const operator = address(options.seed)
  const relayer = address(options.seed + 100)
  const seeds = randomBytes(48)
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, seeds)
  let signer
  let keyDir: string | undefined
  if (options.signerProcess) {
    keyDir = mkdtempSync(join(tmpdir(), 'hops-node-'))
    const keyFile = join(keyDir, 'hops-attest.key')
    writeFileSync(keyFile, toHex(seeds))
    chmodSync(keyFile, 0o600)
    signer = await startSignerProcess({ keyFile, deployment: proxy.deployment, node: operator, expectedPublicKey: toHex(keypair.publicKey) })
  } else {
    signer = createLocalSigner({ keypair, deployment: proxy.deployment, node: operator })
  }
  const app = express()
  const server = createServer(app)
  // Keep-alive sockets outlive a test's slowest step (SLH-DSA signing): a server closing an idle socket just as the client
  // reuses it would fail the request ("fetch failed"), which no node behaviour causes.
  server.keepAliveTimeout = 120_000
  server.headersTimeout = 125_000
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  if (options.register !== false) {
    proxy.addNode({ operator, relayers: [relayer], endpoint: base, attestVk: keypair.publicKey, operatorVk: '00'.repeat(48), active: options.active !== false, standby: false, ...(options.activeSince !== undefined ? { activeSince: options.activeSince } : {}) })
  }
  proxy.fund(relayer, 'rune', 100_000_000_000n)
  const log: string[] = []
  const notifications: string[] = []
  const decisions: ScreeningDecision[] = []
  const metrics = createRelayMetrics()
  const node = await createHopsNode({
    deployment: proxy.deployment, operator, prefix: 'thor', chain: proxy.chain, txSource: proxy.txSource, signer,
    submitter: proxy.submitterFor(relayer), independent: createMockVerifier(proxy.deployment.chainId), screener: options.screener ?? listScreener(),
    ...(options.ownFunds ? { ownFunds: options.ownFunds } : {}), ...(options.accounting ? { accounting: options.accounting } : {}),
    ...(options.depositSources ? { depositSources: options.depositSources } : {}),
    ...(options.attestationValidityBlocks !== undefined ? { attestationValidityBlocks: options.attestationValidityBlocks } : {}),
    ...(options.depositAttestationValidityBlocks !== undefined ? { depositAttestationValidityBlocks: options.depositAttestationValidityBlocks } : {}),
    ...(options.relayScreenExtraList ? { relayScreenExtraList: options.relayScreenExtraList } : {}),
    roles: options.roles ?? ['relay', 'attest', 'watch', 'blob'],
    peers: async () => options.peers?.() ?? [], allowLoopbackPeers: true,
    ...(options.watchtowerOwners ? { watchtowerOwners: options.watchtowerOwners } : {}),
    ...(options.forcedExits ? { forcedExits: options.forcedExits } : {}),
    ...(options.ownerAccount ? { ownerSubmitter: proxy.submitterFor(options.ownerAccount) } : {}),
    rootWindowMs: 50, version: 'test', endpoint: base, metrics, record: options.record ?? (decision => decisions.push(decision)),
    ...(options.limits ? { limits: options.limits } : {}), ...(options.returnKits ? { returnKits: options.returnKits } : {}),
    ...(options.drive ? { drive: options.drive } : {}), ...(options.partnerReceipts !== undefined ? { partnerReceipts: options.partnerReceipts } : {}),
    ...(options.ownReturnAdmit !== undefined ? { ownReturnAdmit: options.ownReturnAdmit } : {}),
    ...(options.blobReadsPerIdPerHour !== undefined ? { blobReadsPerIdPerHour: options.blobReadsPerIdPerHour } : {}),
    ...(options.blobMaxBytes !== undefined ? { blobMaxBytes: options.blobMaxBytes } : {}), ...(options.blobMaxEntries !== undefined ? { blobMaxEntries: options.blobMaxEntries } : {}),
    ...(options.proxyChecksums ? { proxyChecksums: options.proxyChecksums } : {}),
    cranks: options.cranks !== false, crankJitterMs: 0,
    ...(options.aggregator ? { aggregator: options.aggregator } : {}), ...(options.batchWindowBlocks ? { batchWindowBlocks: options.batchWindowBlocks } : {}),
    ...(options.batchMaxPending !== undefined ? { batchMaxPending: options.batchMaxPending } : {}),
    ...(options.batchMaxPendingBytes !== undefined ? { batchMaxPendingBytes: options.batchMaxPendingBytes } : {}),
    ...(options.aggregatorSetDigest ? { aggregatorSetDigest: options.aggregatorSetDigest } : {}),
    ...(options.diskStatus ? { diskStatus: options.diskStatus } : {}),
    ...(options.holdDir ? { holdDir: options.holdDir } : {}),
    ...(options.holdMaxEntries !== undefined ? { holdMaxEntries: options.holdMaxEntries } : {}),
    ...(options.holdMaxBytes !== undefined ? { holdMaxBytes: options.holdMaxBytes } : {}),
    ...(options.holdPerClient !== undefined ? { holdPerClient: options.holdPerClient } : {}),
    ...(options.holdPick ? { holdPick: options.holdPick } : {}),
    // The churn's limit on holds is read again at every look, so a test moves time itself.
    churnHoldRefreshMs: 0,
    log: line => log.push(line), notify: line => notifications.push(line),
  })
  app.use('/hops/v1', node.router)
  return {
    node, operator, relayer, base, server, log, notifications, decisions, metrics,
    async close() {
      await node.stop()
      await new Promise<void>(resolve => server.close(() => resolve()))
      if (keyDir) rmSync(keyDir, { recursive: true, force: true })
    },
  }
}

/** The mock proxy of a test, checking everything the node sends and asks against WP-C's freeze 3 schemas. */
export const startMock = (options: MockOptions = {}) => createMockProxy({ chainId: 'hops-localnet-1', schemaCheck: freeze3Check(), ...options })

export const post = async (base: string, path: string, body: unknown) => {
  const response = await fetch(`${base}/hops/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() as any, headers: response.headers }
}
export const get = async (base: string, path: string) => {
  const response = await fetch(`${base}/hops/v1${path}`)
  return { status: response.status, body: await response.json() as any, headers: response.headers, text: '' }
}
export const put = async (base: string, path: string, body: unknown) => {
  const response = await fetch(`${base}/hops/v1${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: response.status, body: await response.json() as any }
}

/** Deposits each note through the node's attestation (the depositor's own transaction), and returns the notes. */
export const depositThrough = async <T extends { inner: Uint8Array; amount: bigint; denom: string }>(proxy: MockProxy, base: string, depositor: string, notes: T[]): Promise<T[]> => {
  for (const note of notes) {
    const answer = await post(base, '/attest/deposit', { depositor, denom: note.denom, amount: note.amount.toString(), inner: toHex(note.inner) })
    if (answer.status !== 200) throw new Error(`attestation refused: ${JSON.stringify(answer.body)}`)
    proxy.execute(depositor, [{ deposit: { inner: toHex(note.inner), attestation: answer.body.attestation } }], [{ denom: note.denom, amount: note.amount.toString() }])
  }
  return notes
}

export const chainContextOf = (proxy: MockProxy) => ({ deployment: proxy.deployment, fees: { feePolicyVersion: 0, withdrawFeeBps: 0 }, destMask: 3 })
