import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ScreeningDecision } from '../../v2/screening/log'
import { ProviderVerdict, ScreeningProvider, ScreeningQuery } from '../../v2/screening/provider'
import { createScreener } from '../../v2/screening/screener'
import { CE } from '../primitives/ce'
import { H } from '../primitives/hash'
import { toHex } from '../primitives/bytes'

/**
 * Test fixtures of the drive role (Stage B): a stand-in for vault-core's `hops-vault` binary, sample feed records, and a driver package
 * the real binary reads. Test only.
 */

/** The real binary, when one is built: `HOPS_VAULT_BIN`, else hops release C's own build next to this repository. Undefined: the tests that need it are skipped. */
export const realHopsVault = (): string | undefined => {
  const candidates = [process.env.HOPS_VAULT_BIN, ...['release', 'debug'].map(profile => join(__dirname, '..', '..', '..', '..', 'hops-release-c', 'target', profile, 'hops-vault'))]
  return candidates.find((path): path is string => !!path && existsSync(path))
}

/**
 * Why the tests against the real binary are skipped, or false when they run: none is built, or the one built does not take the
 * package on its standard input yet (`--package-stdin`; the node gives it no other way).
 */
export const realHopsVaultSkip = (): string | false => {
  const path = realHopsVault()
  if (!path) return 'no built hops-vault (hops-release-c/target, or HOPS_VAULT_BIN)'
  try {
    return execFileSync(path, ['driver', 'notes', '--help'], { encoding: 'utf8', timeout: 20_000 }).includes('--package-stdin') ? false
      : 'this hops-vault does not take the package on its standard input yet (--package-stdin)'
  } catch (_error) {
    return 'the built hops-vault cannot be run'
  }
}

export type FakeNote = {
  index: number | null; cm: string; nf: string; denom: string; amount: string; generation: number; home: string | null
  status: { state: 'unspent' | 'pending' | 'refunded' } | { state: 'spent'; kind: string; height: number; child: number | null }
  slow_request: Record<string, unknown> | null; payable: boolean
  /**
   * Not the binary's: what the bench's chain says of the note's leaf (driveBench.ts). `admitted`: the height the leaf was inserted at (900 where a
   * test names none); `change`: a change note (the rest of a spend).
   */
  admitted?: number
  change?: boolean
}
/** What the stand-in answers for one package (by the package's exact text). */
export type FakeVault = {
  fingerprint: string
  generations: Array<[number, string]>
  /**
   * `headers` of `driver notes`. Absent: every generation's header is written, of class 3, with an `Hd` of this package's own (by its fingerprint).
   * `null`: the binary prints none (one built before it did).
   */
  headers?: Array<{ generation: number; written: boolean; slow_class: number; hd: string }> | null
  /** Absent: the binary prints no `escrows` (one built before packages carried them). */
  escrows?: Array<[number, { order: Record<string, unknown>; factory: string; code_checksum: string }]>
  standby_after_height: number
  notes: FakeNote[]
  /** The vault's items in the payout queue (`pays_home`: on their way to the vault's home; `source`: what queued it, a released SLOW request unless a test says a FAST withdrawal). */
  queue?: Array<{ item: { id: number; denom: string; recipient: string; amount: string; paid: string; source?: Record<string, unknown> }; generation: number | null; home: string | null; pays_home: boolean }>
}
export type FakeWorld = {
  deployment_id: string
  vaults: Record<string, FakeVault>
  /** `driver pay`: wait this long before answering; answer with this error code; or change the message (`recipient`, `amount`, `change`, `second_proof`, `not_json`). */
  pay?: { sleep_ms?: number; error?: string; tamper?: string }
  /** `driver redirect-home`: answer with this error code, or change the message (`home`, `id`). */
  redirect?: { error?: string; tamper?: string }
  /** `driver exit-home`: answer with this error code; change the message (`address`, `note`, `lock`); or print this many `lineage_audit`s to send first. */
  exit?: { error?: string; tamper?: string; audits?: number }
  /** `driver notes`: answer with this error code. */
  notes_error?: string
  /** `deployment`: print one without the swap escrow's pin, as a binary built before it would. */
  deployment_without_pin?: boolean
}

/**
 * Writes the stand-in binary into `dir` and returns its path. It speaks the command line of `hops-vault` as the node uses it (`version`,
 * `deployment`, `driver notes`, `driver pay`, `driver redirect-home`) and answers from `world.json` in `dir`, which a test rewrites as
 * its chain moves. The package comes on its standard input (`--package-stdin`; a `--package` file is refused as a usage error, as is a
 * call without `--min-height`). It also answers `driver exit-home` (the lock, the audits and the reveal of one note, for the modes in which the
 * proxy pays home without a proof). Every call is appended to `calls.jsonl`: the command, the package it read, and the arguments.
 */
export const writeFakeProver = (dir: string): string => {
  const path = join(dir, 'fake-hops-vault.cjs')
  writeFileSync(path, `#!${process.execPath}
const fs = require('node:fs')
const dir = ${JSON.stringify(dir)}
const args = process.argv.slice(2)
const world = JSON.parse(fs.readFileSync(dir + '/world.json', 'utf8'))
const flag = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1] }
const refuse = (code, message) => { process.stderr.write(JSON.stringify({ error: code, message }) + '\\n'); process.exit(1) }
const called = record => fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify(record) + '\\n')
const main = async () => {
  if (args[0] === 'version') return { version: 'fake hops-vault' }
  if (args[0] === 'deployment') {
    called({ command: 'deployment', args })
    return { account_code_checksum: flag('--account-code-checksum') ?? null, chain_id: flag('--chain-id'), hrp: flag('--hrp'), id: world.deployment_id, live_chain_id: flag('--chain-id'),
      max_expiry_delta: Number(flag('--max-expiry-delta') ?? 3600), proxy: flag('--proxy'), windows: {},
      ...(world.deployment_without_pin ? {} : { swap_escrow_factory: flag('--swap-escrow-factory') ?? null, swap_escrow_code_checksum: flag('--swap-escrow-code-checksum') ?? null }) }
  }
  if (args[0] !== 'driver' || !['notes', 'pay', 'redirect-home', 'exit-home'].includes(args[1])) process.exit(2)
  if (!args.includes('--package-stdin') || args.includes('--package') || flag('--min-height') === undefined) process.exit(2)
  const line = fs.readFileSync(0, 'utf8')
  const snapshot = JSON.parse(fs.readFileSync(flag('--snapshot'), 'utf8'))
  const deployment = JSON.parse(fs.readFileSync(flag('--deployment'), 'utf8'))
  called({ command: args[1], package_stdin: true, argv_has_package: args.some(arg => arg.includes('driver-package')), line, id: flag('--id') ?? null, single_source: args.includes('--single-source'), min_height: Number(flag('--min-height')),
    height: Number(flag('--height')), snapshot_height: snapshot.height, deployment_id: deployment.id, note: flag('--note') ?? null, relayer: flag('--relayer') ?? null,
    expiry_blocks: flag('--expiry-blocks') ?? null, mode: flag('--mode') ?? null, prover: flag('--prover') ?? null, v2: flag('--v2') ?? null, amount: flag('--amount') ?? null,
    fee_policy_version: flag('--fee-policy-version') ?? null, withdraw_fee_bps: flag('--withdraw-fee-bps') ?? null })
  const vault = world.vaults[line]
  if (!vault) refuse('DRIVER_PACKAGE_INVALID', 'driver package refused: not a package of this test')
  if (snapshot.height + 10 < Number(flag('--min-height'))) refuse('REPLAY', 'stale snapshot')
  const sync = { synced: true, height: snapshot.height, sources: 1 }
  if (args[1] === 'notes') {
    if (world.notes_error) refuse(world.notes_error, 'as the test asked')
    const headers = vault.headers === null ? undefined : vault.headers ?? vault.generations.map(([generation]) => ({ generation, written: true, slow_class: 3,
      hd: require('node:crypto').createHash('sha256').update(vault.fingerprint + ':' + generation).digest('hex') }))
    return { fingerprint: vault.fingerprint, generations: vault.generations, ...(headers ? { headers } : {}), ...(vault.escrows ? { escrows: vault.escrows } : {}), sync, standby_after_height: vault.standby_after_height,
      standby_due: Number(flag('--height')) > vault.standby_after_height, notes: vault.notes,
      queue: (vault.queue ?? []).map(entry => ({ ...entry, item: { source: { slow: { nf: '0a'.repeat(32), hd: '0b'.repeat(32) } }, ...entry.item } })), slow_pending: vault.notes.filter(note => note.slow_request && note.status.state === 'unspent'), warnings: [] }
  }
  if (args[1] === 'redirect-home') {
    const redirect = world.redirect ?? {}
    if (redirect.error) refuse(redirect.error, 'as the test asked')
    const queued = (vault.queue ?? []).find(entry => String(entry.item.id) === flag('--id'))
    if (!queued) refuse('STATE', 'queue item is not one of this vault')
    const home = redirect.tamper === 'home' ? vault.generations[0][1].replace(/.$/, 'q') : vault.generations[0][1]
    // In Bunker-K the message carries the destination proof.
    const proof = flag('--mode') === 'bunker-k' ? { proof: { opening: { a: '01'.repeat(32) }, notes: [], rescue: null } } : {}
    return { msg: { queue_redirect_home: { id: redirect.tamper === 'id' ? queued.item.id + 1 : queued.item.id, home, salt: 'ab'.repeat(32), ...proof } }, item: queued, fingerprint: vault.fingerprint, sync }
  }
  if (args[1] === 'exit-home') {
    const exit = world.exit ?? {}
    if (exit.error) refuse(exit.error, 'as the test asked')
    if (!['bunker-k', 'bunker-p', 'rescue-build'].includes(flag('--mode'))) refuse('DRIVER_REFUSED', 'in this mode a driver pays home by proof')
    const note = vault.notes.find(item => item.cm === flag('--note'))
    if (!note) refuse('DRIVER_REFUSED', 'this note is not one the package opens')
    if (note.status.state !== 'unspent' || note.index === null) refuse('STATE', 'an exited note must be unspent and in no other action')
    const opening = { a: '01'.repeat(32), g: '02'.repeat(32), v: '03'.repeat(32), rules: '04'.repeat(32), hd: '05'.repeat(32), rd: '06'.repeat(32), nk: '07'.repeat(32), hsalt: '08'.repeat(32) }
    const opened = { index: exit.tamper === 'note' ? note.index + 1 : note.index, rho: '0c'.repeat(32), denom: note.denom, amount: note.amount }
    const address = exit.tamper === 'address' ? note.home.replace(/.$/, 'q') : note.home
    return {
      home: address, generation: note.generation,
      pin: { exit_lock: { nullifiers: [note.nf], to: 'home', ...(exit.tamper === 'lock' ? { hsalt: '09'.repeat(32) } : {}) } },
      audits: Array.from({ length: exit.audits ?? 0 }, () => ({ lineage_audit: { opening, notes: [opened], ancestry: [] } })),
      reveal: { exit_reveal: { to: 'home', address, opening, notes: [opened], ancestry: [] } },
      exited: [note.index], total: note.amount, fingerprint: vault.fingerprint, sync,
    }
  }
  const pay = world.pay ?? {}
  if (pay.sleep_ms) await new Promise(resolve => setTimeout(resolve, pay.sleep_ms))
  if (pay.error) refuse(pay.error, 'as the test asked')
  const note = vault.notes.find(item => item.cm === flag('--note'))
  if (!note) refuse('DRIVER_REFUSED', 'this note is not one the package opens')
  if (note.status.state !== 'unspent' || !note.payable) refuse('STATE', 'the note is spent or already in another action')
  if (pay.tamper === 'not_json') { process.stdout.write('{"msg":'); process.exit(0) }
  const expiry = Number(flag('--height')) + Number(flag('--expiry-blocks'))
  const recipient = pay.tamper === 'recipient' ? vault.generations[0][1].replace(/.$/, 'q') : note.home
  // --amount: a part of the note; the rest stays in the change note (whose commitment is this note's and the amount's own here).
  const asked = flag('--amount') ?? note.amount
  if (BigInt(asked) < 1n || BigInt(asked) > BigInt(note.amount)) refuse('INVALID_INPUT', 'the amount is not one this note can pay')
  const amount = pay.tamper === 'amount' ? '1' : asked
  const change = require('node:crypto').createHash('sha256').update('change of ' + note.cm + ' after ' + asked).digest('hex')
  return {
    msg: { withdraw: { nullifiers: [note.nf], root: 'aa'.repeat(32), cm_out: pay.tamper === 'change' ? 'bb'.repeat(32) : change, hc: 'cc'.repeat(32), recipient, denom: note.denom, amount, home_only: true,
      relayer: flag('--relayer') ?? null, fee_authorization: null, expiry_height: expiry, proof: Buffer.from('proof of ' + note.cm).toString('base64') } },
    plan: { action_id: 1, cm: note.cm, nf: note.nf, home: note.home, denom: note.denom, amount: asked, fee: '0', expiry_height: expiry, pi_digest: 'dd'.repeat(32),
      change_cm: change, second_proof_needed: pay.tamper === 'second_proof' || BigInt(asked) * 10n > BigInt(flag('--v2') ?? asked) * 8n },
    fingerprint: vault.fingerprint, sync,
  }
}
main().then(answer => { process.stdout.write(JSON.stringify(answer, null, 2) + '\\n') }, () => process.exit(3))
`)
  chmodSync(path, 0o755)
  return path
}

const b32 = (seed: number) => seed.toString(16).padStart(2, '0').repeat(32)

/** One record of every feed, in the shapes the proxy's queries list them (freeze 3). */
export const sampleFeeds = (account: string, home: string) => ({
  notes: [
    { index: 0, note: { cm: b32(0x10), height: 90, root_seq: 1, origin: { deposit: { denom: 'rune', amount: '700000000' } } } },
    { index: 1, note: { cm: b32(0x11), height: 95, root_seq: 2, origin: { return: { denom: 'rune', amount: '200000000', account } } } },
    { index: 2, note: { cm: b32(0x12), height: 97, root_seq: 3, origin: { change: { stmt: 1, nf_a: b32(0x20), nf_b: null, out_amount: '100000000' } } } },
  ],
  nullifiers: [{ nf: b32(0x20), record: { height: 97, kind: 1, child: 2, sequence: 0, nf2: null } }],
  headers: [{ tau: b32(0x30), is_final: true, header: { g: b32(0x31), v: b32(0x32), rules: `00000001${'00'.repeat(4)}00000003${'00'.repeat(20)}`, hd: b32(0x33), rd: b32(0x34), commit_height: 50, first_reveal_height: 60 } }],
  accounts: [{ address: account, account: { full_vk: b32(0x40), safe_vk: b32(0x41), slot_root: b32(0x42), slot_count: 1024, slot_generation: 0, slots_used: 1, dest_commit: b32(0x43), nonce: 2,
    funding_nonce: 1, loosen_delay: 14_400, created: 80, bunker_opt_out: false, next_delegation_id: 0, next_pending_id: 0 } }],
  slow: [{ nf: b32(0x50), request: { v: b32(0x32), hd: b32(0x33), recipient: home, denom: 'rune', amount: '5', cm_out: b32(0x51), created: 98, release: 432_098, slow_class: 3, fee: '0', pi_digest: b32(0x52) } }],
  queue: [{ id: 4, seq: 4, denom: 'rune', recipient: home, amount: '900', fee: '0', paid: '300', paid_in_epoch: '0', last_epoch: 0, created: 96, eligible: 7_296,
    source: { fast: { stmt: 1, nf_a: b32(0x20), nf_b: null, hc: b32(0x60) } }, audit_only: false, redirected_home: false, relayer: null, watch: { pi_digest: b32(0x61), proven: false, stmt_id: 1 } }],
  deposits: [
    { id: 7, kind: 'deposit', inner: b32(0x70), cm: b32(0x71), amount: { denom: 'rune', amount: '123' }, source: home, node: null, deposit_height: 99, release_height: 699, status: 'waiting', votes: [] },
    { id: 8, kind: 'return', inner: b32(0x72), cm: b32(0x73), amount: { denom: 'rune', amount: '456' }, source: account, node: null, deposit_height: 99, release_height: 99, status: 'waiting', votes: [] },
  ],
})

export type TestEscrow = { order: { asset: string; destination: string; min_out_per_1e8: string; min_part: string; owner_key: string }; factory: string; code_checksum: string }

/**
 * A driver package the real binary reads (vault-core's file, `hops/v1/driver-package`): one generation of class 3 with `home`, no
 * Spending account, no standby. Its keys are fixed test bytes (no note of any chain is under them) unless `keys` gives a test owner's
 * (testing/client.ts: then the package opens that owner's notes). `form`: `escrow` for the file whose generations name their home's
 * escrow (null, or `escrow` when given: then `home` must be that escrow's address), `plain` for the form before that.
 */
export const testDriverPackage = (deploymentId: Uint8Array, home: string, form: 'escrow' | 'plain', escrow?: TestEscrow,
  keys?: { sk: Uint8Array; rk: Uint8Array; hsalt: Uint8Array; g: Uint8Array; v: Uint8Array; rules: Uint8Array }): { line: string; fingerprint: string } => {
  const fixed = [0xa1, 0xa2, 0xa3, 0xa4, 0xa5].map(seed => Buffer.alloc(32, seed))
  const classThree = Buffer.alloc(32)
  classThree.writeUInt32BE(1, 0)
  classThree.writeUInt32BE(3, 8)
  const [sk, rk, hsalt, g, v, rules] = keys ? [keys.sk, keys.rk, keys.hsalt, keys.g, keys.v, keys.rules] : [...fixed, classThree]
  let content = new CE().b32(deploymentId).b32(sk).b32(rk).b32(hsalt).u32(1).u32(0).b32(g).b32(v).b32(rules).str(home)
  if (form === 'escrow') {
    content = escrow
      ? content.u8(1).str(escrow.order.asset).str(escrow.order.destination).u128(escrow.order.min_out_per_1e8).u128(escrow.order.min_part)
        .bytes(Buffer.from(escrow.order.owner_key, 'base64')).str(escrow.factory).b32(Buffer.from(escrow.code_checksum, 'hex'))
      : content.u8(0)
  }
  content = content.u32(0).u64(0)
  const checksum = toHex(H('hops/v1/driver-package', content))
  const hex = (bytes: Uint8Array) => toHex(bytes)
  const named = form !== 'escrow' ? '' : !escrow ? ',"escrow":null'
    : `,"escrow":{"order":{"asset":"${escrow.order.asset}","destination":"${escrow.order.destination}","min_out_per_1e8":"${escrow.order.min_out_per_1e8}","min_part":"${escrow.order.min_part}",` +
      `"owner_key":"${escrow.order.owner_key}"},"factory":"${escrow.factory}","code_checksum":"${escrow.code_checksum}"}`
  const line = `{"version":"hops/v1/driver-package","deployment_id":"${hex(deploymentId)}","sk":"${hex(sk)}","rk":"${hex(rk)}","hsalt":"${hex(hsalt)}","generations":[{"generation":0,"g":"${hex(g)}","v":"${hex(v)}",` +
    `"rules":"${hex(rules)}","home":"${home}"${named}}],"spending_accounts":[],"standby_after_height":0,"checksum":"${checksum}"}`
  return { line, fingerprint: checksum.slice(0, 16) }
}

/**
 * The node's real screener (v2/screening/screener.ts) over a provider with a local snapshot (`inSnapshot`) and a live API that knows more
 * (`onlineOnly`), with what a test of the screening record needs to see: what was asked online (`asked`), and every line written (`record`).
 */
export const countingScreener = (options: { inSnapshot?: string[]; onlineOnly?: string[]; noSnapshot?: boolean; chains?: string[] } = {}) => {
  const asked: ScreeningQuery[] = []
  const record: ScreeningDecision[] = []
  const snapshot = { version: 'test-1', createdAt: Date.now() - 3_600_000, ageMs: 3_600_000 }
  const inSnapshot = new Set(options.inSnapshot ?? [])
  const listed = new Set([...inSnapshot, ...(options.onlineOnly ?? [])])
  const provider: ScreeningProvider = {
    screen: async queries => {
      asked.push(...queries)
      return queries.map((query): ProviderVerdict => ({ status: listed.has(query.address) ? 'flagged' : 'clean', source: 'online', snapshot }))
    },
    status: () => ({ ...(options.noSnapshot ? {} : { snapshot }), online: 'ok', livePrimary: true }),
    local: queries => (options.noSnapshot ? undefined : queries.map((query): ProviderVerdict => ({ status: inSnapshot.has(query.address) ? 'flagged' : 'clean', source: 'snapshot', snapshot }))),
    start: () => undefined, stop: () => undefined,
  }
  const screener = createScreener({ provider, log: { append: decisions => { record.push(...decisions) }, readSince: () => [] }, chains: ['BTC', 'ETH', ...(options.chains ?? [])], strict: () => false })
  return { screener, asked, record }
}
