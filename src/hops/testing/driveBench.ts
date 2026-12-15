import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRelayMetrics } from '../../v2/metrics'
import { Screener } from '../../v2/screening/screener'
import { toHex } from '../primitives/bytes'
import { deploymentId } from '../primitives/hash'
import { HttpAnswer } from '../node/attest'
import { createDriver, DriveEscrowChain } from '../node/drive'
import { createDriveProver } from '../node/driveProver'
import { loadDriveKeys, sealToDriveKey } from '../node/driveSeal'
import { createDriveSnapshots, DriveSnapshots } from '../node/driveSnapshot'
import { createDriveStore } from '../node/driveStore'
import { NothingSentError } from '../node/holds'
import { RelayDeps } from '../node/relay'
import { createRelayScreen } from '../node/relayScreen'
import { isContractMessage, SIMULATION_REFUSED, SubmissionFailedError, TxMessage } from '../node/submitter'
import { FakeNote, FakeVault, FakeWorld, writeFakeProver } from './driveFixtures'
import { address, listScreener } from './harness'

/**
 * A bench for the drive role's unit tests (Stage B): the driver over a fake chain (heights, balances, empty feeds, an escrow factory and
 * its escrows), the stand-in prover binary (driveFixtures.ts) and a relay that records what it is asked to send. Test only.
 */
export const BENCH_CHAIN = 'hops-localnet-1'
export const BENCH_PROXY = address(1, 32)
export const BENCH_OPERATOR = address(2)
export const BENCH_RELAYER = address(3)
export const BENCH_FACTORY = address(4, 32)
export const BENCH_ESCROW = address(5, 32)
export const RUNE = 100_000_000n
/** The height a bench note's leaf was inserted at where a test names none (the bench's chain starts at 1,000). */
export const DEFAULT_ADMITTED = 900
export const b32 = (seed: number) => seed.toString(16).padStart(2, '0').repeat(32)
export const OWNER_KEY = Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 0x11)]).toString('base64')
export const benchOrder = (extra: Record<string, unknown> = {}) =>
  ({ asset: 'BTC.BTC', destination: 'bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3', min_out_per_1e8: '150', min_part: (2n * RUNE).toString(), owner_key: OWNER_KEY, ...extra })
/** A package's text for the stand-in binary (which knows a package by its exact text). */
export const benchLine = (seed: number) => `{"version":"hops/v1/driver-package","sk":"${b32(seed)}","test":${seed}}`
export const benchNote = (seed: number, home: string, extra: Partial<FakeNote> = {}): FakeNote =>
  ({ index: seed, cm: b32(seed), nf: b32(seed + 100), denom: 'rune', amount: (5n * RUNE).toString(), generation: 0, home, status: { state: 'unspent' }, slow_request: null, payable: true, ...extra })

export type Bench = Awaited<ReturnType<typeof createDriveBench>>

export const createDriveBench = async (options: {
  /** Reuse a directory (the keys, the packages on disk): a restart. */
  dir?: string
  escrowFactory?: boolean
  flagged?: Set<string>
  /** The screener behind the relay's screen (default: a list of `flagged` addresses, which is its own local list). */
  screener?: Screener
  maxPackages?: number
  perDay?: number
  proofTimeoutMs?: number
  expiryBlocks?: number
  maxPaysPerTick?: number
  world?: FakeWorld
} = {}) => {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'hops-drive-'))
  const worldFile = join(dir, 'world.json')
  const state = {
    height: 1_000,
    now: 1_800_000_000_000,
    balances: new Map<string, bigint>(),
    /** FU-N2: the coin the bench's balances are of (RUNE; an escrow order's `from` coin in its tests). */
    balanceDenom: 'rune',
    /** G7 review 2: what a payment or an exit brought a holder in a coin other than `balanceDenom`, by `holder denom` (an escrow swaps none of it). */
    otherCoins: new Map<string, bigint>(),
    v2: 100n * RUNE,
    gateOpen: true,
    mode: { alarmActive: false, bunkerP: false, bunkerK: false },
    chainDown: false,
    contracts: new Set<string>([BENCH_FACTORY]),
    /** What the escrow at BENCH_ESCROW answers to `order {}` (the bench's order by default). */
    escrowOrder: benchOrder() as Record<string, unknown>,
    /** Refusals of the next `swap {}` sends, in order (the escrow contract's error names). */
    swapRefusals: [] as string[],
    /** The signer gets no answer before the broadcast: nothing of the node's own is sent (`NothingSentError`). */
    submitDown: false,
    /** Refusals of the next `create` sends by the factory's dry run, in order (nothing is broadcast). */
    createRefusals: [] as string[],
    /** The next `create` sends that go out and fail in their block (the chain's code 5), in number. */
    createFailures: 0,
    /** THORChain refunds every swap: the RUNE is back at the escrow at once, less this fee. Undefined: a swap goes through. */
    refundFee: undefined as bigint | undefined,
    queue: [] as unknown[],
    flagged: options.flagged ?? new Set<string>(),
    /** `config.refused_recipients`: the addresses the proxy pays nothing to. */
    refusedRecipients: [] as string[],
    /** `admission_config {}` as the monitor read it (errata E-89: the entry waits in force); undefined: a proxy without it. */
    admission: undefined as Record<string, unknown> | undefined,
    /** NODE STEP 3: the factory's escrow code predates errata E-107: its parser refuses an order's `from` as an unknown field. */
    factoryWithoutFrom: false,
    /** NODE STEP 3: the denominations whose watch threshold the driver read (`lane {denom}`), in order. */
    thresholdsAsked: [] as string[],
  }
  const world: FakeWorld = options.world ?? (existsSync(worldFile) ? JSON.parse(readFileSync(worldFile, 'utf8')) as FakeWorld : { deployment_id: toHex(deploymentId(BENCH_CHAIN, BENCH_PROXY)), vaults: {} })
  const writeWorld = () => writeFileSync(worldFile, JSON.stringify(world))
  writeWorld()
  const path = writeFakeProver(dir)
  const calls = () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>) : [])
    .filter(call => call.command !== 'deployment')
  const keys = loadDriveKeys(join(dir, 'keys'))
  const lines: string[] = []
  const metrics = createRelayMetrics()
  const store = createDriveStore({ dir: join(dir, 'packages'), key: keys.storeKey, scope: `${BENCH_CHAIN}/${BENCH_PROXY}`, prefix: 'thor', ...(options.maxPackages ? { maxPackages: options.maxPackages } : {}), metrics, log: line => lines.push(line) })
  const prover = createDriveProver({
    path, runtimeDir: join(dir, 'runtime'), proofTimeoutMs: options.proofTimeoutMs ?? 20_000,
    deployment: { chainIdAtInstantiation: BENCH_CHAIN, chainId: BENCH_CHAIN, proxy: BENCH_PROXY, prefix: 'thor', deploymentId: world.deployment_id,
      ...(options.escrowFactory ? { swapEscrowFactory: BENCH_FACTORY, swapEscrowCodeChecksum: b32(9) } : {}) },
  })
  await prover.check()
  const down = () => { if (state.chainDown) throw new Error('no answer from the chain') }
  const empty: Record<string, unknown> = { notes: { notes: [] }, nullifiers: { nullifiers: [] }, headers: { headers: [] }, accounts: { accounts: [] }, slows: { requests: [] }, pending_deposits: { pending: [] }, denoms: { denoms: [] } }
  const feeds = createDriveSnapshots({ dir: join(dir, 'runtime'), chain: { queryAt: async message => {
    down()
    const [kind] = Object.keys(message)
    return kind === 'queue' ? { items: state.queue } : empty[kind]
  } } })
  // The bench's notes feed is empty (the stand-in binary answers from the world, not from the snapshot): what the chain says of a note's leaf, its
  // admission height and whether it is a change note, comes from the world too (`FakeNote.admitted`, `change`). driveSnapshot.test.ts and the
  // integration tests read it from a real feed.
  const snapshots: DriveSnapshots = {
    clear: () => feeds.clear(),
    at: async height => {
      const snapshot = await feeds.at(height)
      return { ...snapshot, leafOf: (index, cm) => {
        const note = Object.values(world.vaults).flatMap(vault => vault.notes).find(candidate => candidate.index === index && candidate.cm === cm)
        return note ? { height: note.admitted ?? DEFAULT_ADMITTED, change: note.change === true } : undefined
      } }
    },
  }
  /** What the node sent through its relay (the payments, the redirects home), and what it sent itself (the escrow's messages). */
  const sent: Array<Record<string, unknown>> = []
  const redirects: Array<Record<string, unknown>> = []
  /** The relays that carried an exit's messages (Bunker-K), each as the names of its messages; and the reveals. */
  const exits: string[][] = []
  const reveals: Array<Record<string, unknown>> = []
  const own: Array<{ contract: string; msg: Record<string, unknown> }> = []
  const noteOfNullifier = (nf: unknown): FakeNote | undefined => Object.values(world.vaults).flatMap(vault => vault.notes).find(note => note.nf === nf)
  /** What a payment or an exit brings `holder`: in `balanceDenom` to `balances`, in any other coin to `otherCoins`. */
  const credit = (holder: string, denom: string, amount: bigint) => {
    if (denom === state.balanceDenom) state.balances.set(holder, (state.balances.get(holder) ?? 0n) + amount)
    else state.otherCoins.set(`${holder} ${denom}`, (state.otherCoins.get(`${holder} ${denom}`) ?? 0n) + amount)
  }
  /** The chain's side of a payment that lands: the note is spent, what was paid stands at its home, and the rest of a part is a new note of the vault. */
  const land = (withdraw: Record<string, unknown>) => {
    const vault = Object.values(world.vaults).find(candidate => candidate.notes.some(note => note.nf === (withdraw.nullifiers as string[])[0]))
    const note = noteOfNullifier((withdraw.nullifiers as string[])[0])
    if (note && vault) {
      const paid = BigInt(String(withdraw.amount))
      const index = Math.max(0, ...Object.values(world.vaults).flatMap(candidate => candidate.notes.map(item => item.index ?? 0))) + 1
      note.status = { state: 'spent', kind: 'fast1', height: state.height, child: index }
      note.payable = false
      note.slow_request = null
      if (paid < BigInt(note.amount)) {
        vault.notes.push({ index, cm: String(withdraw.cm_out), nf: createHash('sha256').update(`nullifier of ${String(withdraw.cm_out)}`).digest('hex'), denom: note.denom,
          amount: (BigInt(note.amount) - paid).toString(), generation: note.generation, home: note.home, status: { state: 'unspent' }, slow_request: null, payable: true,
          admitted: state.height, change: true })
      }
      credit(String(withdraw.recipient), note.denom, paid)
      writeWorld()
    }
  }
  /** The relay's answer to the next payments; by default each lands. */
  const answers: Array<HttpAnswer | 'land' | 'throw'> = []
  const send = async (_deps: RelayDeps, body: unknown): Promise<HttpAnswer> => {
    const msgs = (body as { msgs: Array<Record<string, unknown>> }).msgs
    const [msg] = msgs
    const redirect = msg.queue_redirect_home as Record<string, unknown> | undefined
    const exit = msgs.some(item => 'exit_lock' in item || 'lineage_audit' in item || 'exit_reveal' in item)
    if (redirect) redirects.push(redirect)
    else if (exit) exits.push(msgs.map(item => Object.keys(item)[0]))
    else sent.push(msg.withdraw as Record<string, unknown>)
    const answer = answers.shift() ?? 'land'
    if (answer === 'throw') throw new Error('the relay gave no answer')
    if (answer !== 'land') return answer
    if (exit) {
      // The chain's side of an exit that lands: each revealed note is spent, its amount stands at the address the reveal names.
      for (const item of msgs) {
        const reveal = item.exit_reveal as { address: string; notes: Array<{ index: number }> } | undefined
        if (!reveal) continue
        reveals.push(reveal as unknown as Record<string, unknown>)
        for (const opened of reveal.notes) {
          const note = Object.values(world.vaults).flatMap(vault => vault.notes).find(candidate => candidate.index === opened.index)
          if (!note) continue
          note.status = { state: 'spent', kind: 'exit', height: state.height, child: null }
          note.payable = false
          note.slow_request = null
          credit(reveal.address, note.denom, BigInt(note.amount))
        }
        writeWorld()
      }
    } else if (redirect) {
      // The chain's side of a redirect that lands: the item is on its way home.
      for (const vault of Object.values(world.vaults)) for (const entry of vault.queue ?? []) if (entry.item.id === redirect.id) { entry.pays_home = true; entry.item.recipient = String(redirect.home) }
      writeWorld()
    } else {
      land(msg.withdraw as Record<string, unknown>)
    }
    return { status: 200, body: { status: 'submitted', tx_hash: 'AB'.repeat(32), height: state.height } }
  }
  const relay = {
    deployment: { deploymentId: deploymentId(BENCH_CHAIN, BENCH_PROXY), chainId: BENCH_CHAIN, proxy: BENCH_PROXY }, operator: BENCH_OPERATOR,
    monitor: {
      signerGate: () => (state.gateOpen ? { open: true } : { open: false, reason: 'node_inactive' }),
      snapshot: () => ({ height: state.height, config: { feePolicyVersion: 3, withdrawFeeBps: 25, maxExpiryDelta: 3_600, refusedRecipients: state.refusedRecipients }, mode: state.mode,
        ...(state.admission ? { admission: state.admission } : {}) }),
    },
    submitter: {
      address: BENCH_RELAYER,
      submit: async (messages: TxMessage[]) => {
        down()
        if (state.submitDown) throw new NothingSentError('no answer before the broadcast')
        for (const message of messages) {
          if (!isContractMessage(message)) throw new Error('the drive role sends no proxy message itself')
          if ('create' in message.msg) {
            if (message.contract !== BENCH_FACTORY) throw new Error('create at another contract than the factory')
            const refusal = state.createRefusals.shift()
            if (refusal) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, `rpc error: failed to execute message; message index: 0: ${refusal}: as the test asked: execute wasm contract failed`)
            own.push(message)
            // In a block, and failed there: it went out.
            if (state.createFailures > 0) {
              state.createFailures--
              throw new SubmissionFailedError(5, 'EF'.repeat(32), 'out of gas')
            }
            state.contracts.add(BENCH_ESCROW)
          } else if ('swap' in message.msg) {
            const refusal = state.swapRefusals.shift()
            // As the submitter reports a contract's refusal of the dry run: nothing was broadcast.
            if (refusal) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, `rpc error: failed to execute message; message index: 0: ${refusal}: as the test asked: execute wasm contract failed`)
            own.push(message)
            const held = state.balances.get(message.contract) ?? 0n
            state.balances.set(message.contract, state.refundFee === undefined ? 0n : held > state.refundFee ? held - state.refundFee : 0n)
          } else {
            throw new Error('an unexpected message of the node\'s own')
          }
        }
        return { txHash: 'CD'.repeat(32), height: state.height, code: 0 }
      },
    },
    screen: createRelayScreen({ screener: options.screener ?? listScreener(state.flagged), prefix: 'thor' }),
  } as unknown as RelayDeps
  const escrowChain: DriveEscrowChain = {
    query: async (contract, message) => {
      down()
      if (contract === BENCH_FACTORY && 'address' in message) {
        const order = (message.address as { order: Record<string, unknown> }).order
        if (order.asset === 'BAD.ASSET') throw new Error('Query failed with (6): InvalidOrder: asset: query wasm contract failed')
        if (state.factoryWithoutFrom && order.from !== undefined) {
          throw new Error('Query failed with (6): Error parsing into type redacted_swap_escrow::msg::QueryMsg: unknown field `from`, expected one of `asset`, `destination`, `min_out_per_1e8`, `min_part`, `owner_key`: query wasm contract failed')
        }
        // Another order has another address (here: by its destination).
        return { address: order.destination === benchOrder().destination ? BENCH_ESCROW : address(6, 32), salt: '' }
      }
      if (contract === BENCH_ESCROW && 'order' in message && state.contracts.has(BENCH_ESCROW)) return state.escrowOrder
      throw new Error('no such query in this test')
    },
    contractAt: async contract => { down(); return state.contracts.has(contract) },
  }
  const driver = createDriver({
    keys, store, prover, snapshots, relay, prefix: 'thor', send, metrics, log: line => lines.push(line), clock: () => state.now,
    chain: {
      height: async () => { down(); return state.height },
      balances: async holder => {
        down()
        const held = new Map([[state.balanceDenom, state.balances.get(holder) ?? 0n]])
        for (const [key, amount] of state.otherCoins) if (key.startsWith(`${holder} `)) held.set(key.slice(holder.length + 1), amount)
        return held
      },
      watchThreshold: async denom => { down(); state.thresholdsAsked.push(denom); return state.v2 },
    },
    ...(options.escrowFactory ? { escrowFactory: BENCH_FACTORY, escrowCodeChecksum: b32(9), escrowChain } : {}),
    ...(options.perDay !== undefined ? { perDay: options.perDay } : {}), ...(options.expiryBlocks !== undefined ? { expiryBlocks: options.expiryBlocks } : {}),
    ...(options.maxPaysPerTick !== undefined ? { maxPaysPerTick: options.maxPaysPerTick } : {}),
  })
  return {
    dir, state, world, writeWorld, keys, store, driver, sent, redirects, exits, reveals, own, answers, lines, calls, metrics,
    /** Adds a vault the stand-in binary knows (by its package's text) and returns that text. */
    vault(seed: number, vault: Partial<FakeVault> & { notes: FakeNote[] }): string {
      const line = benchLine(seed)
      world.vaults[line] = { fingerprint: seed.toString(16).padStart(16, '0'), generations: [[0, vault.notes[0]?.home ?? address(30 + seed)]], standby_after_height: 0, ...vault }
      writeWorld()
      return line
    },
    /** `POST /drive` with this envelope, sealed to the node's drive key (or to `key`). */
    offer(envelope: unknown, key: Uint8Array = keys.current.publicKey, spend?: () => HttpAnswer | undefined) {
      return driver.offer({ v: 1, sealed: sealToDriveKey(key, Buffer.from(typeof envelope === 'string' ? envelope : JSON.stringify(envelope))).toString('base64') }, spend)
    },
    /** One tick at `height` (or at the next block). */
    async tick(height?: number) {
      state.height = height ?? state.height + 1
      return driver.tick()
    },
    counters: () => metrics.flush().counters,
    close: () => { driver.stop(); rmSync(dir, { recursive: true, force: true }) },
  }
}
