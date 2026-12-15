/**
 * Mocked-chain load harness for the relayer (development only; not part of
 * the service release). It runs the real relay router and executor against an
 * in-memory THORChain model with compressed time: blocks with a proposal
 * cut-off, per-account CheckTx sequences, a mempool, the proxy's retained root
 * window and nullifier set. The only socket is a local 127.0.0.1 HTTP server;
 * nothing reaches a network. Keys are public deterministic fixtures.
 *
 * All durations in this file are "chain" milliseconds; `scale` compresses them
 * onto the wall clock (scale 50: one 6 s block takes 120 ms).
 */
import http = require('node:http')
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import express = require('express')
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { toBech32 } from '@cosmjs/encoding'
import { EncodeObject } from '@cosmjs/proto-signing'
import { BroadcastTxError, TimeoutError } from '@cosmjs/stargate'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'

import { createV2RelayRouter } from './relayApi'
import { createCosmjsV2Relayer, V2RelayExecutor } from './relayer'
import { mountNodeRoutes } from './routes'

export type LoadTimings = {
  blockMs: number
  /** A transaction must reach the mempool this long before a block to join it. */
  proposalCutoffMs: number
  /** Delay until an included transaction is visible to lookups. */
  indexDelayMs: number
  rpcMs: number
  simulateMs: number
  /** The production pre-broadcast gate (zero-fee policy check). */
  gateMs: number
}

export const defaultLoadTimings: LoadTimings = {
  blockMs: 6_000, proposalCutoffMs: 1_000, indexDelayMs: 300, rpcMs: 150, simulateMs: 600, gateMs: 0,
}

export type LoadClient = 'legacy' | 'retrying'

export type LoadScenario = {
  /** Honest requests, all sent at time zero from distinct client addresses. */
  requests: number
  /** Honest requests are funding bundles (two notes inserted per transaction). */
  bundles?: boolean
  /** Invalid proofs sent once, just before the honest burst. */
  garbage?: { requests: number; clients: number }
  /**
   * Sustained invalid proofs: each attacker address keeps two in flight for
   * `durationMs`, resends at once on 503 and waits Retry-After on 429.
   */
  attack?: { clients: number; durationMs: number }
  /** The proposer leaves the first honest transaction out of blocks this long. */
  stuckFirstForMs?: number
  /** The node answers "mempool is full" to the first honest broadcast. */
  rejectFirstBroadcast?: boolean
  /**
   * legacy: the current web client (one POST, gives up after clientTimeoutMs).
   * retrying: honours 503 RELAY_PREFLIGHT_UNAVAILABLE + Retry-After and resends.
   */
  client?: LoadClient
  clientTimeoutMs?: number
  signers?: number
  scale?: number
  rootHistory?: number
  expiryBlocks?: number
  timings?: Partial<LoadTimings>
  /** Extra relay router options (backpressure caps etc.). */
  routerOptions?: Record<string, unknown>
  /** Stop waiting for stragglers after this much chain time. */
  maxChainMs?: number
}

export type LoadReport = {
  requests: number
  signers: number
  client: LoadClient
  /** Final outcome as the client saw it. */
  outcomes: Record<string, number>
  /** Honest requests whose transaction executed successfully on the mock chain. */
  landed: number
  /** Seconds from the first POST until the client received its success. */
  successSeconds: { p50: number; p90: number; max: number; nth: Record<string, number> }
  /** Seconds until the server's final response for each honest request (even if the client left). */
  serverSeconds: { p50: number; p90: number; max: number; nth: Record<string, number> }
  /** Requests whose final server response took longer than nginx's 180 s. */
  slowerThanProxy: number
  busyResponses: number
  notAcceptedResponses: number
  staleRootResponses: number
  attempts: number
  maxTxsPerBlock: number
  blocksWithTransactions: number
  chainSeconds: number
  rootInsertions: number
  /** Must stay 0: a nullifier spent more than once. */
  duplicateSpends: number
  /** Attacker requests by response status. */
  attackResponses: Record<string, number>
}

const FIXTURE_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8'].map(last => '0'.repeat(63) + last)
const field = (value: number | bigint) => BigInt(value).toString(16).padStart(64, '0')
const PROXY = toBech32('thor', new Uint8Array(32).fill(1))
const SUBWALLET = toBech32('thor', new Uint8Array(32).fill(8))
const RECIPIENT = toBech32('thor', new Uint8Array(20).fill(7))
const CIPHERTEXT = Buffer.from('authenticated ciphertext').toString('base64')
const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex').toUpperCase()
const rpcError = (data: string) => new Error(JSON.stringify({ code: -32603, message: 'Internal error', data }))

type Signed = { bytes: Uint8Array; signer: string; sequence: number; messages: Record<string, unknown>[] }
type Pending = Signed & { hash: string; arrivedAt: number }

class MockChain {
  height = 1_000
  rootSequence = 0
  readonly spent = new Map<string, number>()
  readonly committed = new Map<string, number>()
  mempool: Pending[] = []
  readonly receipts = new Map<string, { height: number; code: number; visibleAt: number }>()
  readonly signed = new Map<string, Signed>()
  readonly holdUntil = new Map<string, number>()
  readonly rejectOnce = new Set<string>()
  readonly blocks: number[] = []
  /** Applied to the first honest transaction signed (stuck or rejected scenarios). */
  firstHonest?: { holdForMs?: number; rejectOnce?: boolean }
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private readonly timings: LoadTimings,
    private readonly rootHistory: number,
    readonly now: () => number,
    private readonly sleep: (chainMs: number) => Promise<void>,
    wallMs: (chainMs: number) => number,
  ) {
    this.timer = setInterval(() => this.produceBlock(), wallMs(timings.blockMs))
  }

  stop() { if (this.timer) clearInterval(this.timer) }

  private sequence(account: string) { return this.committed.get(account) ?? 0 }
  bodyOf(message: Record<string, unknown>) {
    return Object.values(message)[0] as Record<string, unknown>
  }
  private rootAge(message: Record<string, unknown>) {
    const root = this.bodyOf(message).root
    return typeof root === 'string' ? this.rootSequence - Number(BigInt(`0x${root}`)) : 0
  }
  private failure(messages: Record<string, unknown>[], height: number): string | undefined {
    for (const message of messages) {
      const body = this.bodyOf(message)
      if (typeof body.proof === 'string' && body.proof.startsWith('f')) return 'invalid proof'
      if (typeof body.expiry_height === 'number' && body.expiry_height <= height) return 'invalid expiry'
      if (this.rootAge(message) >= this.rootHistory) return 'merkle root is not in the retained root history'
      if (typeof body.nullifier === 'string' && this.spent.has(body.nullifier)) return 'nullifier already spent'
    }
    return undefined
  }

  private produceBlock() {
    this.height++
    const now = this.now()
    let included = 0
    for (const account of new Set(this.mempool.map(tx => tx.signer))) {
      for (;;) {
        const next = this.mempool.find(tx => tx.signer === account && tx.sequence === this.sequence(account))
        if (!next || next.arrivedAt > now - this.timings.proposalCutoffMs) break
        const heldUntil = this.holdUntil.get(next.hash)
        if (heldUntil !== undefined && heldUntil > now) break
        this.mempool.splice(this.mempool.indexOf(next), 1)
        this.committed.set(account, this.sequence(account) + 1)
        const code = this.failure(next.messages, this.height) ? 5 : 0
        if (code === 0) {
          for (const message of next.messages) {
            const nullifier = this.bodyOf(message).nullifier
            if (typeof nullifier === 'string') this.spent.set(nullifier, (this.spent.get(nullifier) ?? 0) + 1)
            this.rootSequence += 'shield_from_subwallet' in message ? 2 : 1
          }
        }
        this.receipts.set(next.hash, { height: this.height, code, visibleAt: now + this.timings.indexDelayMs })
        included++
      }
    }
    // Recheck drops transactions whose sequence was consumed.
    this.mempool = this.mempool.filter(tx => tx.sequence >= this.sequence(tx.signer))
    this.blocks.push(included)
  }

  knownRoot(root: string) {
    return this.rootSequence - Number(BigInt(`0x${root}`)) < this.rootHistory
  }

  /** The subset of SigningCosmWasmClient the relayer uses. */
  client(): Record<string, unknown> {
    const chain = this
    const decode = (messages: readonly EncodeObject[]) => messages.map(entry =>
      JSON.parse(Buffer.from(entry.value.msg).toString()) as Record<string, unknown>)
    return {
      async getHeight() { await chain.sleep(chain.timings.rpcMs); return chain.height },
      async getChainId() { return 'thorchain-1' },
      // The primary's status (read before every signature): the network it serves.
      getCometClient() {
        return { async status() { await chain.sleep(chain.timings.rpcMs); return { nodeInfo: { network: 'thorchain-1' } } } }
      },
      async getSequence(address: string) {
        await chain.sleep(chain.timings.rpcMs)
        return { accountNumber: 7, sequence: chain.sequence(address) }
      },
      async getBalance(_address: string, denom: string) { await chain.sleep(chain.timings.rpcMs); return { denom, amount: '0' } },
      async queryContractSmart(_contract: string, query: Record<string, { root?: string }>) {
        await chain.sleep(chain.timings.rpcMs)
        if (query.is_known_root?.root) return { known: chain.knownRoot(query.is_known_root.root) }
        throw new Error('Unsupported mock query')
      },
      async simulate(_signer: string, messages: readonly EncodeObject[]) {
        await chain.sleep(2 * chain.timings.rpcMs + chain.timings.simulateMs)
        const failure = chain.failure(decode(messages), chain.height + 1)
        if (failure) {
          throw new Error(`Query failed with (6): rpc error: code = Unknown desc = failed to execute message; message index: 0: ${failure}: execute wasm contract failed`)
        }
        return 26_102_510
      },
      async sign(signer: string, messages: readonly EncodeObject[], _fee: unknown, _memo: string,
        explicit?: { sequence: number }) {
        await chain.sleep(chain.timings.rpcMs)
        const sequence = explicit?.sequence ?? chain.sequence(signer)
        const decoded = decode(messages)
        const raw = TxRaw.fromPartial({
          bodyBytes: Buffer.from(JSON.stringify({ signer, sequence, decoded, nonce: Math.random() })),
          authInfoBytes: new Uint8Array([sequence & 0xff]), signatures: [new Uint8Array(64)],
        })
        const bytes = TxRaw.encode(raw).finish()
        const hash = hashOf(bytes)
        chain.signed.set(hash, { bytes, signer, sequence, messages: decoded })
        const honest = !decoded.some(message => String(chain.bodyOf(message).proof).startsWith('f'))
        if (honest && chain.firstHonest) {
          if (chain.firstHonest.holdForMs !== undefined) chain.holdUntil.set(hash, chain.now() + chain.firstHonest.holdForMs)
          if (chain.firstHonest.rejectOnce) chain.rejectOnce.add(hash)
          chain.firstHonest = undefined
        }
        return raw
      },
      async broadcastTxSync(bytes: Uint8Array) {
        await chain.sleep(chain.timings.rpcMs)
        const hash = hashOf(bytes)
        const tx = chain.signed.get(hash)
        if (!tx) throw new BroadcastTxError(2, 'sdk', 'tx parse error')
        if (chain.rejectOnce.delete(hash)) throw rpcError('mempool is full: number of txs 5000 (max: 5000)')
        if (chain.mempool.some(pending => pending.hash === hash)) throw rpcError('tx already exists in cache')
        const expected = chain.sequence(tx.signer) + chain.mempool.filter(pending => pending.signer === tx.signer).length
        if (tx.sequence !== expected) {
          throw new BroadcastTxError(32, 'sdk', `account sequence mismatch, expected ${expected}, got ${tx.sequence}: incorrect account sequence`)
        }
        chain.mempool.push({ ...tx, hash, arrivedAt: chain.now() })
        return hash
      },
      async getTx(hash: string) {
        await chain.sleep(chain.timings.rpcMs)
        const receipt = chain.receipts.get(hash.toUpperCase())
        const tx = chain.signed.get(hash.toUpperCase())
        if (!receipt || !tx || receipt.visibleAt > chain.now()) return null
        return { hash: hash.toUpperCase(), tx: tx.bytes, height: receipt.height, code: receipt.code }
      },
      // Mirrors CosmWasmClient.broadcastTx: CheckTx, then poll this.getTx.
      async broadcastTx(this: Record<string, (...args: unknown[]) => Promise<unknown>>, bytes: Uint8Array,
        timeoutMs = 60_000, pollIntervalMs = 3_000) {
        const hash = await this.broadcastTxSync(bytes) as string
        const started = chain.now()
        for (;;) {
          if (chain.now() - started > timeoutMs) throw new TimeoutError('Transaction was submitted but was not yet found on the chain', hash)
          await chain.sleep(pollIntervalMs)
          const found = await this.getTx(hash) as { height: number; code: number } | null
          if (found) return { transactionHash: hash, height: found.height, code: found.code }
        }
      },
    }
  }
}

const percentile = (values: number[], share: number) => {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]
}

export const runLoadScenario = async (scenario: LoadScenario): Promise<LoadReport> => {
  const scale = scenario.scale ?? 50
  const timings = { ...defaultLoadTimings, ...scenario.timings }
  const wall = (chainMs: number) => Math.max(0, chainMs / scale)
  const start = Date.now()
  const now = () => (Date.now() - start) * scale
  const sleep = (chainMs: number) => new Promise<void>(resolve => setTimeout(resolve, wall(chainMs)))
  const chain = new MockChain(timings, scenario.rootHistory ?? 128, now, sleep, wall)
  const signerCount = scenario.signers ?? 1
  const client = scenario.client ?? 'legacy'
  const clientTimeoutMs = scenario.clientTimeoutMs ?? 90_000
  const expiryBlocks = scenario.expiryBlocks ?? 300

  const original = SigningCosmWasmClient.connectWithSigner
  SigningCosmWasmClient.connectWithSigner = (async () => chain.client()) as unknown as typeof original
  let server: http.Server | undefined
  try {
    let executing = 0
    const track = <T>(work: Promise<T>): Promise<T> => {
      executing++
      return work.finally(() => { executing-- })
    }
    const executors: V2RelayExecutor[] = []
    for (const privateKey of FIXTURE_KEYS.slice(0, signerCount)) {
      const executor = await createCosmjsV2Relayer({
        rpc: 'https://rpc.invalid', proxyContract: PROXY, prefix: 'thor', gasPrice: '0rune',
        maxSimulatedGas: '500000000', gasMultiplier: '1.30', chainId: 'thorchain-1', privateKey,
        ...(timings.gateMs ? { beforeBroadcast: () => sleep(timings.gateMs) } : {}),
        clock: now,
      } as Parameters<typeof createCosmjsV2Relayer>[0])
      executors.push({
        ...executor,
        relay: message => track(executor.relay(message)),
        relayBundle: messages => track(executor.relayBundle!(messages)),
      })
    }
    const app = express()
    app.set('trust proxy', 1)
    app.use(express.json({ limit: '128kb' }))
    const serverMs = new Map<string, number>()
    app.use((req, res, next) => {
      const id = req.get('x-load-id') ?? ''
      const began = now()
      const send = res.send.bind(res)
      res.send = (body?: unknown) => { serverMs.set(id, now() - began); return send(body) }
      next()
    })
    mountNodeRoutes(app, createV2RelayRouter({
      executor: executors[0],
      ...(executors.length > 1 ? { additionalExecutors: executors.slice(1) } : {}),
      chainId: 'thorchain-1', proxyContract: PROXY, requestsPerMinute: 30, globalRequestsPerMinute: 300,
      clock: () => start + now(),
      policy: {
        addressPrefix: 'thor', minFees: new Map(), maxCiphertextBytes: 4096, maxMessageBytes: 65_536, maxCalls: 16,
        sponsoredActions: new Set(['withdraw', 'transfer_to_subwallet', 'call_subwallet', 'merge_reserve_notes',
          'create_subwallet', 'shield_from_subwallet']),
      },
      ...scenario.routerOptions,
    } as Parameters<typeof createV2RelayRouter>[0]))
    server = http.createServer(app)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const bound = server.address()
    if (!bound || typeof bound !== 'object') throw new Error('Load harness server did not bind')
    const base = `http://127.0.0.1:${bound.port}`

    let nonce = 1_000
    const withdrawal = (garbage = false) => ({ withdraw: {
      root: field(chain.rootSequence), nullifier: field(++nonce), output_commitment: field(++nonce),
      encrypted_output: CIPHERTEXT, denom: 'rune', spend_amount: '1000', relayer_fee: '0', recipient: RECIPIENT,
      expiry_height: chain.height + expiryBlocks, proof: (garbage ? 'f' : '1').repeat(512),
    } })
    const bundle = () => {
      const root = field(chain.rootSequence)
      const expiry = chain.height + expiryBlocks
      return [
        { transfer_to_subwallet: { root, nullifier: field(++nonce), output_commitment: field(++nonce),
          encrypted_output: CIPHERTEXT, denom: 'rune', spend_amount: '1000', relayer_fee: '0', subwallet: SUBWALLET,
          expiry_height: expiry, proof: '1'.repeat(512) } },
        { call_subwallet: { root, nullifier: field(++nonce), output_commitment: field(++nonce),
          encrypted_output: CIPHERTEXT, subwallet: SUBWALLET,
          calls: [{ bank_send: { to_address: RECIPIENT, amount: [{ denom: 'rune', amount: '900' }] } }],
          relayer_fee: null, expiry_height: expiry, proof: '1'.repeat(512) } },
      ]
    }
    const ipOf = (index: number) => `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`
    const counters = { busy: 0, notAccepted: 0, staleRoot: 0, attempts: 0 }
    const attackResponses: Record<string, number> = {}
    type Final = { outcome: string; ms: number }
    const post = async (id: string, ip: string, bundled: boolean, body: Record<string, unknown>) => {
      counters.attempts++
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), wall(clientTimeoutMs))
      try {
        const response = await fetch(`${base}/${bundled ? 'relay-bundle' : 'relay'}`, {
          method: 'POST', signal: controller.signal,
          headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, 'x-load-id': id },
          body: JSON.stringify(body),
        })
        return { status: response.status, body: await response.json() as Record<string, unknown>,
          retryAfter: Number(response.headers.get('retry-after') ?? '0') }
      } catch (_error) {
        return undefined
      } finally { clearTimeout(timer) }
    }
    const signerFor = (index: number) => executors[index % executors.length].address
    // Legacy clients only know relayer_address (the primary). Retrying clients
    // choose the signer with the lowest estimated wait before proving.
    const chooseSigner = async (): Promise<string> => {
      if (client === 'legacy' || executors.length === 1) return executors[0].address
      const metadata = await (await fetch(`${base}/relayer`)).json() as {
        relayers?: Array<{ address: string; available: boolean; estimated_wait_seconds: number }>
      }
      const ranked = [...(metadata.relayers ?? [])]
        .map(relayer => ({ ...relayer, rank: relayer.estimated_wait_seconds + (relayer.available ? 0 : 1_000) + Math.random() }))
        .sort((left, right) => left.rank - right.rank)
      return ranked[0]?.address ?? executors[0].address
    }
    const honest = async (index: number): Promise<Final> => {
      const id = `h${index}`
      const ip = ipOf(index + 1)
      const bundled = !!scenario.bundles
      const began = now()
      let relayer = await chooseSigner()
      const build = () => bundled
        ? { msgs: bundle(), relayer_address: relayer }
        : { msg: withdrawal(), relayer_address: relayer }
      let body: Record<string, unknown> = build()
      let reproved = false
      for (;;) {
        const result = await post(id, ip, bundled, body)
        if (!result) return { outcome: 'client-timeout', ms: now() - began }
        const code = result.body.code
        if (result.status === 200) return { outcome: '200', ms: now() - began }
        if (result.status === 409 && code === 'STALE_ROOT') {
          counters.staleRoot++
          if (reproved) return { outcome: '409 STALE_ROOT', ms: now() - began }
          reproved = true
          await sleep(3_000)
          body = build()
          continue
        }
        if (result.status === 503 && code === 'RELAY_PREFLIGHT_UNAVAILABLE') {
          if (result.body.kind === 'busy') counters.busy++
          if (result.body.kind === 'not_accepted') counters.notAccepted++
          if (client === 'retrying' && now() - began < (scenario.maxChainMs ?? 3_600_000)) {
            const retryAfterMs = Math.max(1, result.retryAfter) * 1_000
            await sleep(retryAfterMs * (1 + Math.random() * 0.5))
            const next = await chooseSigner()
            if (next !== relayer) {
              // The proof binds the signer: switching means proving again.
              relayer = next
              await sleep(3_000)
              body = build()
            }
            continue
          }
        }
        return { outcome: `${result.status}${typeof code === 'string' ? ` ${code}` : ''}${typeof result.body.kind === 'string' ? ` ${result.body.kind}` : ''}`, ms: now() - began }
      }
    }

    const garbage = scenario.garbage
      ? Array.from({ length: scenario.garbage.requests }, (_, index) =>
        post(`g${index}`, ipOf(100_000 + (index % scenario.garbage!.clients)), false,
          { msg: withdrawal(true), relayer_address: signerFor(index) }))
      : []
    const attackers = scenario.attack
      ? Array.from({ length: scenario.attack.clients }, (_, client) => {
        const until = now() + scenario.attack!.durationMs
        const lane = async (lane: number) => {
          for (let sent = 0; now() < until; sent++) {
            const result = await post(`a${client}-${lane}-${sent}`, ipOf(200_000 + client), false,
              { msg: withdrawal(true), relayer_address: signerFor(client) })
            const key = result ? String(result.status) : 'client-timeout'
            attackResponses[key] = (attackResponses[key] ?? 0) + 1
            if (result?.status === 429) await sleep(Math.max(1, result.retryAfter) * 1_000)
            else if (result?.status === 503) await sleep(200)
          }
        }
        return Promise.all([lane(0), lane(1)])
      })
      : []
    if (garbage.length || attackers.length) await sleep(10_000)
    if (scenario.stuckFirstForMs !== undefined || scenario.rejectFirstBroadcast) {
      chain.firstHonest = { holdForMs: scenario.stuckFirstForMs, rejectOnce: scenario.rejectFirstBroadcast }
    }
    const finals = await Promise.all(Array.from({ length: scenario.requests }, (_, index) => honest(index)))
    await Promise.all(garbage)
    await Promise.all(attackers)
    // Server work continues for clients that gave up; let it finish before measuring.
    const settleUntil = now() + (scenario.maxChainMs ?? 3_600_000)
    while ((executing > 0 || chain.mempool.length > 0) && now() < settleUntil) await sleep(timings.blockMs / 4)
    await sleep(2 * timings.blockMs)

    const outcomes: Record<string, number> = {}
    for (const final of finals) outcomes[final.outcome] = (outcomes[final.outcome] ?? 0) + 1
    const summary = (values: number[]) => {
      const ordered = [...values].sort((a, b) => a - b)
      const nth: Record<string, number> = {}
      for (const rank of [10, 50, 100, 200]) if (ordered[rank - 1] !== undefined) nth[rank] = Math.round(ordered[rank - 1] / 1_000)
      return {
        p50: Math.round(percentile(values, 0.5) / 1_000),
        p90: Math.round(percentile(values, 0.9) / 1_000),
        max: Math.round(percentile(values, 1) / 1_000),
        nth,
      }
    }
    const successes = finals.filter(final => final.outcome === '200').map(final => final.ms)
    const serverTimes = [...serverMs.entries()].filter(([id]) => id.startsWith('h')).map(([, ms]) => ms)
    const honestNullifiers = new Set<string>()
    for (const tx of chain.signed.values()) {
      for (const message of tx.messages) {
        const body = Object.values(message)[0] as Record<string, unknown>
        if (typeof body.proof === 'string' && !body.proof.startsWith('f') && typeof body.nullifier === 'string') {
          honestNullifiers.add(body.nullifier)
        }
      }
    }
    const landedNullifiers = [...honestNullifiers].filter(nullifier => chain.spent.has(nullifier))
    return {
      requests: scenario.requests,
      signers: signerCount,
      client,
      outcomes,
      landed: scenario.bundles ? landedNullifiers.length / 2 : landedNullifiers.length,
      successSeconds: summary(successes),
      serverSeconds: summary(serverTimes),
      slowerThanProxy: [...serverMs.entries()].filter(([id, ms]) => id.startsWith('h') && ms > 180_000).length,
      busyResponses: counters.busy,
      notAcceptedResponses: counters.notAccepted,
      staleRootResponses: counters.staleRoot,
      attempts: counters.attempts,
      maxTxsPerBlock: Math.max(0, ...chain.blocks),
      blocksWithTransactions: chain.blocks.filter(count => count > 0).length,
      chainSeconds: Math.round(now() / 1_000),
      rootInsertions: chain.rootSequence,
      duplicateSpends: [...chain.spent.values()].filter(count => count > 1).length,
      attackResponses,
    }
  } finally {
    SigningCosmWasmClient.connectWithSigner = original
    chain.stop()
    if (server) {
      server.closeAllConnections?.()
      server.close()
    }
  }
}
