import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { isAccountAddress } from '../../v2/node/contract'
import { isHex32, isRecord } from '../primitives/bytes'
import { DriveEscrow, parseEscrowOrder } from './driveEnvelope'

/**
 * The driver's prover (Stage B; docs/hops-node.md "Drive"): vault-core's own command line, `hops-vault driver notes`,
 * `hops-vault driver pay`, `hops-vault driver redirect-home` and `hops-vault driver exit-home` (hops `crates/vault-cli`, the stage B
 * spec's §7), run as a child process. The node holds no second implementation of the driver package, of the replay or of the proof: what the binary refuses,
 * the node refuses, and what the node relays is the message the binary printed.
 *
 * One process at a time, each with a time limit (a proof takes about 3 seconds and 1 GB with the native prover); a process that
 * overruns is killed and counts as no answer. The binary prints one JSON document on stdout; an error is `{"error": CODE, "message"}`
 * on stderr with exit status 1. Only the code is read: a message can name a file or an address, and nothing of it is logged or kept.
 * Every answer is checked for exactly the shape the node uses; anything else is no answer.
 *
 * **The package on its way to the binary** goes over the child's standard input (`--package-stdin`), never through a file, and as bytes,
 * never as a string: the caller opens the store's sealed form into a buffer for the call and wipes it when the call has ended
 * (driveStore.ts `withPackage`). Outside the node's encrypted store a package is in clear only in that buffer and in the child.
 *
 * **The height.** Every call names the chain height the node read itself (`--min-height`): the binary refuses a snapshot more than
 * ten blocks behind it, so a stale reading cannot show a spent note as payable or hide a SLOW request.
 *
 * **The deployment file** the binary reads is the node's own: at its start the node has the binary make it (`hops-vault deployment`)
 * from the node's configuration, with the swap escrow's factory and code checksum where the operator set them (vault-core then
 * refuses a package whose escrow names another factory or code), and takes it only when its `id` is the proxy's own deployment id.
 * Nothing a client sends reaches it.
 */
export type DriveProverFailure = 'refused' | 'unavailable' | 'timeout'

export class DriveProverError extends Error {
  /** `refused`: the binary answered with an error of its own (`code`); `unavailable`: no usable answer; `timeout`: killed at the limit. */
  constructor(readonly kind: DriveProverFailure, readonly code?: string) {
    super(`The driver's prover gave no result (${kind}${code ? `: ${code}` : ''})`)
    this.name = 'DriveProverError'
  }
}

export type DriverNoteState = 'unspent' | 'pending' | 'refunded' | 'spent'
export type DriverNote = {
  /** The leaf index; absent while the note waits for admission. */
  index?: number
  cm: string
  nf: string
  denom: string
  amount: bigint
  generation: number
  /** The home the note pays; absent under a generation the package does not name. */
  home?: string
  state: DriverNoteState
  /** A SLOW request is pending on the note: paid home at once, which ends the request. */
  slowPending: boolean
  payable: boolean
}
export type DriverNotes = {
  /** The package's fingerprint (the first 8 bytes of vault-core's checksum, hex): the only name of a package the node logs. */
  fingerprint: string
  homes: Array<{ generation: number; home: string }>
  /**
   * Per generation the package names, against the chain the binary read: whether its header is written (found by its values; a package
   * holds no header tag), the SLOW class of its rules, and `Hd`, the header's commitment to the home, by which two packages of one vault
   * are known (nobody without the vault's `hsalt` makes it). Absent from a binary that prints none (one built before it did): the intake
   * then takes no package.
   */
  headers?: Array<{ generation: number; written: boolean; slowClass: number; hd: string }>
  /**
   * The swap escrows the package's homes are, as the package itself names them (vault-core checked each: the generation's home is that
   * escrow's address and no other). Absent from a binary that prints none (one built before packages carried them).
   */
  escrows?: Array<DriveEscrow & { generation: number; codeChecksum: string }>
  /**
   * The payout queue's items that come from this vault's notes (under a generation the package names) and are not paid out in full.
   * `paysHome`: it pays the notes' own home. `source`: what queued it, a FAST withdrawal (`fast`) or a released SLOW request (`slow`).
   * A `slow` item that does not pay home is a payout a holder of the package started (the spend key is all a SLOW request needs): the
   * driver redirects it home. A `fast` item that does not pay home is the owner's own: a FAST payout to another address than home needs the
   * device factor (rule F10), which no package holds, so it is left alone. Absent from a binary that lists none.
   */
  queued?: Array<{ id: number; paysHome: boolean; source: 'fast' | 'slow' }>
  standbyAfterHeight: number
  standbyDue: boolean
  notes: DriverNote[]
}
export type DriverPayment = {
  /** The `withdraw` to relay as it is, with its proof. */
  msg: Record<string, unknown>
  /** `amount`: what leaves the Reserve with this payment (the whole note, or the part asked for); `changeCm`: the commitment of the note the rest stays in. */
  plan: { cm: string; nf: string; home: string; denom: string; amount: bigint; expiryHeight: number; secondProofNeeded: boolean; changeCm: string }
}
/** `queue_redirect_home` for one queued payout of the vault, as the binary printed it. */
export type DriverRedirect = { msg: Record<string, unknown>; id: number; home: string }
/**
 * `driver exit-home` for one note (Bunker-K): the proof-free exit to the note's home, which the proxy pays there without the payee's lock.
 * `pin` is the `exit_lock`, `audits` the `lineage_audit`s to send first (each after the one before landed), `reveal` the `exit_reveal`.
 */
export type DriverExit = { home: string; pin: Record<string, unknown>; audits: Array<Record<string, unknown>>; reveal: Record<string, unknown>; exited: number[]; total: bigint }
export type DrivePayArgs = {
  cm: string
  /** The chain height the expiry counts from. */
  height: number
  relayer: string
  feePolicyVersion: number
  withdrawFeeBps: number
  expiryBlocks: number
  mode: 'normal' | 'alarm'
  /** The denomination's `eff(V2)`: above 80 % of it a payment needs a second proof, which a driver does not make. */
  v2: bigint
  /** Pay this much of the note now (`--amount`; the rest stays in a change note under the same key). Absent: the whole note. */
  amount?: bigint
}
export type ProverSnapshot = { file: string; height: number }

export type DriveProver = {
  /** Runs the binary once (`version`, `deployment`) and writes the deployment file it reads; throws when it cannot be run or names another deployment. */
  check(): Promise<{ version: string }>
  notes(packageLine: Uint8Array, snapshot: ProverSnapshot, tip: number): Promise<DriverNotes>
  pay(packageLine: Uint8Array, snapshot: ProverSnapshot, tip: number, args: DrivePayArgs): Promise<DriverPayment>
  /** `driver redirect-home --id`: the redirect home of one queued payout of the vault that is not on its way there (in Bunker-K with the destination proof). */
  redirect(packageLine: Uint8Array, snapshot: ProverSnapshot, tip: number, args: { id: number; mode: 'normal' | 'alarm' | 'bunker-k' }): Promise<DriverRedirect>
  /** `driver exit-home --note --mode bunker-k`: the proof-free exit of one note to its home, for the mode in which a driver's proof pays no home. */
  exit(packageLine: Uint8Array, snapshot: ProverSnapshot, tip: number, args: { cm: string; mode: 'bunker-k' }): Promise<DriverExit>
}

/** The proxy's `valid_native_denom` form (open-all N7: upper case, as `ibc/27394F…`, included). */
const DENOM = /^[A-Za-z][A-Za-z0-9/:._-]{2,127}$/
const AMOUNT = /^(0|[1-9]\d{0,38})$/
const STATES: readonly string[] = ['unspent', 'pending', 'refunded', 'spent']
const MAX_NOTES = 4_096
const height = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const noAnswer = (): never => { throw new DriveProverError('unavailable') }

/** `driver notes`: exactly what the node reads of it. */
export const parseDriverNotes = (value: unknown): DriverNotes => {
  if (!isRecord(value) || typeof value.fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(value.fingerprint) || !Array.isArray(value.generations) ||
      value.generations.length < 1 || value.generations.length > 16 || !height(value.standby_after_height) || typeof value.standby_due !== 'boolean' ||
      !Array.isArray(value.notes) || value.notes.length > MAX_NOTES) return noAnswer()
  const homes = value.generations.map((entry: unknown) => {
    if (!Array.isArray(entry) || entry.length !== 2 || !height(entry[0]) || typeof entry[1] !== 'string' || entry[1].length < 1 || entry[1].length > 128) return noAnswer()
    return { generation: entry[0] as number, home: entry[1] as string }
  })
  const notes = value.notes.map((entry: unknown): DriverNote => {
    if (!isRecord(entry) || !isHex32(entry.cm) || !isHex32(entry.nf) || typeof entry.denom !== 'string' || !DENOM.test(entry.denom) ||
        typeof entry.amount !== 'string' || !AMOUNT.test(entry.amount) || !(entry.index === null || height(entry.index)) || !height(entry.generation) ||
        !(entry.home === null || (typeof entry.home === 'string' && entry.home.length <= 128)) || !isRecord(entry.status) || typeof entry.status.state !== 'string' ||
        !STATES.includes(entry.status.state) || !(entry.slow_request === null || isRecord(entry.slow_request)) || typeof entry.payable !== 'boolean') return noAnswer()
    return {
      ...(entry.index !== null ? { index: entry.index as number } : {}), cm: entry.cm, nf: entry.nf, denom: entry.denom, amount: BigInt(entry.amount),
      generation: entry.generation as number, ...(entry.home !== null ? { home: entry.home as string } : {}), state: entry.status.state as DriverNoteState,
      slowPending: entry.slow_request !== null && entry.status.state === 'unspent', payable: entry.payable,
    }
  })
  if (new Set(notes.map(note => note.cm)).size !== notes.length) return noAnswer()
  let escrows: DriverNotes['escrows']
  if (value.escrows !== undefined) {
    if (!Array.isArray(value.escrows) || value.escrows.length > 16) return noAnswer()
    escrows = value.escrows.map((entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 2 || !height(entry[0]) || !isRecord(entry[1]) || typeof entry[1].factory !== 'string' ||
          !isAccountAddress(entry[1].factory, entry[1].factory.split('1')[0]) || !isHex32(entry[1].code_checksum)) return noAnswer()
      const order = parseEscrowOrder(entry[1].order)
      if (!order) return noAnswer()
      return { generation: entry[0] as number, factory: entry[1].factory, order, codeChecksum: entry[1].code_checksum }
    })
  }
  let headers: DriverNotes['headers']
  if (value.headers !== undefined) {
    if (!Array.isArray(value.headers) || value.headers.length !== homes.length) return noAnswer()
    headers = value.headers.map((entry: unknown, index: number) => {
      // One a generation, in the generations' order; a class the proxy takes (0 to 3).
      if (!isRecord(entry) || entry.generation !== homes[index].generation || typeof entry.written !== 'boolean' || !height(entry.slow_class) || (entry.slow_class as number) > 3 ||
          !isHex32(entry.hd)) return noAnswer()
      return { generation: entry.generation as number, written: entry.written, slowClass: entry.slow_class as number, hd: entry.hd }
    })
  }
  let queued: DriverNotes['queued']
  if (value.queue !== undefined) {
    if (!Array.isArray(value.queue) || value.queue.length > MAX_NOTES) return noAnswer()
    queued = value.queue.flatMap((entry: unknown) => {
      if (!isRecord(entry) || !isRecord(entry.item) || !height(entry.item.id) || typeof entry.pays_home !== 'boolean' || !(entry.home === null || typeof entry.home === 'string') ||
          typeof entry.item.amount !== 'string' || !AMOUNT.test(entry.item.amount) || typeof entry.item.paid !== 'string' || !AMOUNT.test(entry.item.paid)) return noAnswer()
      // What queued it, by the proxy's own word: exactly one of `fast` and `slow`.
      const source = isRecord(entry.item.source) ? Object.keys(entry.item.source) : []
      if (source.length !== 1 || (source[0] !== 'fast' && source[0] !== 'slow') || !isRecord((entry.item.source as Record<string, unknown>)[source[0]])) return noAnswer()
      // An item paid out in full is nothing to redirect, and one under a generation the package does not name has no home the package could send it to.
      return entry.item.paid === entry.item.amount || entry.home === null ? [] : [{ id: entry.item.id as number, paysHome: entry.pays_home, source: source[0] }]
    })
  }
  return { fingerprint: value.fingerprint, homes, ...(headers ? { headers } : {}), ...(escrows ? { escrows } : {}), ...(queued ? { queued } : {}), standbyAfterHeight: value.standby_after_height as number, standbyDue: value.standby_due, notes }
}

/** `driver pay`: the message and what its plan says of it. */
export const parseDriverPayment = (value: unknown): DriverPayment => {
  if (!isRecord(value) || !isRecord(value.msg) || Object.keys(value.msg).join(',') !== 'withdraw' || !isRecord(value.msg.withdraw) || !isRecord(value.plan)) return noAnswer()
  const plan = value.plan
  if (!isHex32(plan.cm) || !isHex32(plan.nf) || typeof plan.home !== 'string' || typeof plan.denom !== 'string' || typeof plan.amount !== 'string' || !AMOUNT.test(plan.amount) ||
      !height(plan.expiry_height) || typeof plan.second_proof_needed !== 'boolean' || !isHex32(plan.change_cm)) return noAnswer()
  return { msg: value.msg, plan: { cm: plan.cm, nf: plan.nf, home: plan.home, denom: plan.denom, amount: BigInt(plan.amount), expiryHeight: plan.expiry_height as number,
    secondProofNeeded: plan.second_proof_needed, changeCm: plan.change_cm } }
}

/** `driver redirect-home`: exactly a `queue_redirect_home` of an item, to a home. */
export const parseDriverRedirect = (value: unknown): DriverRedirect => {
  if (!isRecord(value) || !isRecord(value.msg) || Object.keys(value.msg).join(',') !== 'queue_redirect_home' || !isRecord(value.msg.queue_redirect_home)) return noAnswer()
  const body = value.msg.queue_redirect_home
  if (!height(body.id) || typeof body.home !== 'string' || body.home.length > 128 || !isHex32(body.salt)) return noAnswer()
  return { msg: value.msg, id: body.id, home: body.home }
}

/** `driver exit-home`: an `exit_lock`, at most 64 `lineage_audit`s and an `exit_reveal` to `home`, of exactly the notes it names. */
export const parseDriverExit = (value: unknown): DriverExit => {
  const only = (message: unknown, variant: string): message is Record<string, Record<string, unknown>> =>
    isRecord(message) && Object.keys(message).join(',') === variant && isRecord(message[variant])
  if (!isRecord(value) || typeof value.home !== 'string' || value.home.length < 1 || value.home.length > 128 || !only(value.pin, 'exit_lock') || !Array.isArray(value.audits) ||
      value.audits.length > 64 || !value.audits.every(audit => only(audit, 'lineage_audit')) || !only(value.reveal, 'exit_reveal') || !Array.isArray(value.exited) ||
      value.exited.length < 1 || value.exited.length > 32 || !value.exited.every(height) || typeof value.total !== 'string' || !AMOUNT.test(value.total)) return noAnswer()
  const reveal = value.reveal.exit_reveal
  // To home, and to the home it says: the node compares that with the note's own before it sends anything.
  if (reveal.to !== 'home' || reveal.address !== value.home || !Array.isArray(reveal.notes) || reveal.notes.length !== value.exited.length) return noAnswer()
  return { home: value.home, pin: value.pin, audits: value.audits as Array<Record<string, unknown>>, reveal: value.reveal, exited: value.exited as number[], total: BigInt(value.total) }
}

/** What a call may print: a `withdraw` with its proof is well under a transaction's 1,000,000 bytes, twice over as base64 in JSON. */
const MAX_OUTPUT_BYTES = 8_388_608

export const createDriveProver = (params: {
  /** The `hops-vault` binary (`HOPS_DRIVE_PROVER`). */
  path: string
  /** A private directory of the node's: the deployment file the binary reads (and the chain snapshots, driveSnapshot.ts). Nothing secret. */
  runtimeDir: string
  deployment: {
    /** The chain id at the proxy's instantiation (what `deployment_id` is made of) and the live one. */
    chainIdAtInstantiation: string
    chainId: string
    proxy: string
    prefix: string
    /** The proxy's `deployment_id` (hex): the binary's own must equal it. */
    deploymentId: string
    accountCodeChecksum?: string
    maxExpiryDelta?: number
    /** A local chain built with the short windows (`--localnet-fast`). */
    localnetFast?: boolean
    /** The swap escrow's factory and code checksum this deployment pins (set together); without them the binary takes no escrow home. */
    swapEscrowFactory?: string
    swapEscrowCodeChecksum?: string
  }
  /** `mock` only on a local chain (the proxy's mock verifier). */
  proverKind?: 'native' | 'mock'
  notesTimeoutMs?: number
  proofTimeoutMs?: number
}): DriveProver => {
  const notesTimeoutMs = params.notesTimeoutMs ?? 60_000
  const proofTimeoutMs = params.proofTimeoutMs ?? 120_000
  for (const [name, value] of [['notesTimeoutMs', notesTimeoutMs], ['proofTimeoutMs', proofTimeoutMs]] as const) {
    if (!Number.isSafeInteger(value) || value < 100 || value > 3_600_000) throw new Error(`Invalid drive prover bound ${name}`)
  }
  if (params.proverKind === 'mock' && !/local/i.test(params.deployment.chainId)) throw new Error('The mock prover runs only on a local chain (a chain id with "local")')
  mkdirSync(params.runtimeDir, { recursive: true, mode: 0o700 })
  const deploymentFile = join(params.runtimeDir, 'deployment.json')

  /** One process at a time. */
  let tail: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task, task)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  /** One run of the binary; `input` (a package, as bytes: the stream takes the caller's buffer as it is, no copy of it is made here) goes to its standard input, which is then closed. */
  const run = (args: string[], timeoutMs: number, input?: Uint8Array): Promise<unknown> => new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(params.path, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } })
    } catch (_error) {
      return reject(new DriveProverError('unavailable'))
    }
    if (input !== undefined && child.stdin) {
      // EPIPE when the binary exits without reading its input: its exit code decides (never an uncaught error).
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    }
    const out: Buffer[] = []
    let outBytes = 0
    let err = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.stdout!.on('data', (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > MAX_OUTPUT_BYTES) child.kill('SIGKILL')
      else out.push(chunk)
    })
    child.stderr!.on('data', (chunk: Buffer) => { if (err.length < 8_192) err += chunk.toString('utf8') })
    child.on('error', () => { clearTimeout(timer); reject(new DriveProverError('unavailable')) })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) return reject(new DriveProverError('timeout'))
      if (code === 0 && outBytes <= MAX_OUTPUT_BYTES) {
        try {
          return resolve(JSON.parse(Buffer.concat(out).toString('utf8')))
        } catch (_error) {
          return reject(new DriveProverError('unavailable'))
        }
      }
      // The binary's own refusal: `{"error": CODE, "message": …}` as the last line on stderr, exit status 1. The code only.
      if (code === 1) {
        try {
          const refusal = JSON.parse(err.trim().split('\n').pop() ?? '') as unknown
          if (isRecord(refusal) && typeof refusal.error === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(refusal.error)) return reject(new DriveProverError('refused', refusal.error))
        } catch (_error) {
          // No such line: no answer.
        }
      }
      reject(new DriveProverError('unavailable'))
    })
  })

  /** Runs `driver <command>` with the package on the child's standard input. */
  const withPackage = (packageLine: Uint8Array, command: string, snapshot: ProverSnapshot, tip: number, more: string[], timeoutMs: number): Promise<unknown> => exclusive(async () => {
    try {
      return await run(['driver', command, '--package-stdin', '--deployment', deploymentFile, '--snapshot', snapshot.file, '--single-source', '--min-height', String(tip), ...more], timeoutMs, packageLine)
    } catch (error) {
      throw error instanceof DriveProverError ? error : new DriveProverError('unavailable')
    }
  })

  return {
    check: () => exclusive(async () => {
      const version = await run(['version'], notesTimeoutMs)
      if (!isRecord(version) || typeof version.version !== 'string' || !/^[\x20-\x7e]{1,1024}$/.test(version.version)) throw new DriveProverError('unavailable')
      const { deployment } = params
      const made = await run(['deployment', '--chain-id', deployment.chainIdAtInstantiation, '--proxy', deployment.proxy, '--hrp', deployment.prefix,
        ...(deployment.localnetFast ? ['--localnet-fast'] : []),
        ...(deployment.accountCodeChecksum ? ['--account-code-checksum', deployment.accountCodeChecksum] : []),
        ...(deployment.maxExpiryDelta !== undefined ? ['--max-expiry-delta', String(deployment.maxExpiryDelta)] : []),
        ...(deployment.swapEscrowFactory && deployment.swapEscrowCodeChecksum
          ? ['--swap-escrow-factory', deployment.swapEscrowFactory, '--swap-escrow-code-checksum', deployment.swapEscrowCodeChecksum] : [])], notesTimeoutMs)
      // The binary computes the deployment id itself: it must be the proxy's, or every proof would be for another deployment.
      if (!isRecord(made) || made.id !== deployment.deploymentId || made.proxy !== deployment.proxy) throw new DriveProverError('refused', 'DEPLOYMENT_MISMATCH')
      // And it must have taken the escrow pin: a binary that prints a deployment without it would take any factory's escrow, or none.
      if ((made.swap_escrow_factory ?? undefined) !== deployment.swapEscrowFactory || (made.swap_escrow_code_checksum ?? undefined) !== deployment.swapEscrowCodeChecksum) {
        throw new DriveProverError('refused', 'DEPLOYMENT_ESCROW_PIN')
      }
      writeFileSync(deploymentFile, JSON.stringify({ ...made, live_chain_id: deployment.chainId }), { mode: 0o600 })
      return { version: version.version }
    }),
    notes: async (packageLine, snapshot, tip) => parseDriverNotes(await withPackage(packageLine, 'notes', snapshot, tip, ['--height', String(tip)], notesTimeoutMs)),
    pay: async (packageLine, snapshot, tip, args) => parseDriverPayment(await withPackage(packageLine, 'pay', snapshot, tip, [
      '--note', args.cm, '--height', String(args.height), '--relayer', args.relayer, '--fee-policy-version', String(args.feePolicyVersion),
      '--withdraw-fee-bps', String(args.withdrawFeeBps), '--expiry-blocks', String(args.expiryBlocks), '--mode', args.mode,
      '--prover', params.proverKind ?? 'native', '--v2', args.v2.toString(), ...(args.amount !== undefined ? ['--amount', args.amount.toString()] : [])], proofTimeoutMs)),
    redirect: async (packageLine, snapshot, tip, args) => parseDriverRedirect(await withPackage(packageLine, 'redirect-home', snapshot, tip, ['--id', String(args.id), '--mode', args.mode], notesTimeoutMs)),
    exit: async (packageLine, snapshot, tip, args) => parseDriverExit(await withPackage(packageLine, 'exit-home', snapshot, tip, ['--note', args.cm, '--mode', args.mode], notesTimeoutMs)),
  }
}
