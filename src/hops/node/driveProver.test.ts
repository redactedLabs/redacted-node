import assert = require('node:assert/strict')
import test = require('node:test')
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toHex } from '../primitives/bytes'
import { deploymentId } from '../primitives/hash'
import { homeDigest, rescueDigest } from '../protocol/notes'
import { FakeWorld, realHopsVault, realHopsVaultSkip, sampleFeeds, testDriverPackage, writeFakeProver } from '../testing/driveFixtures'
import { address } from '../testing/harness'
import { createDriveProver as createBytesProver, DriveProverError, parseDriverExit, parseDriverNotes, parseDriverPayment, parseDriverRedirect } from './driveProver'
import { snapshotFromFeeds } from './driveSnapshot'

// Stage B, the driven exit: the driver's prover, vault-core's `hops-vault` command line as a child process. Against a stand-in binary
// that speaks its JSON (testing/driveFixtures.ts), and against the real binary where one is built (skipped otherwise).

/** The prover as these tests call it: with a package's text. (The node hands it the package as bytes, out of its sealed store: never a string.) */
const createDriveProver = (params: Parameters<typeof createBytesProver>[0]) => {
  const prover = createBytesProver(params)
  type Rest<Call> = Call extends (line: Uint8Array, ...rest: infer Args) => unknown ? Args : never
  return {
    check: prover.check,
    notes: (line: string, ...rest: Rest<typeof prover.notes>) => prover.notes(Buffer.from(line), ...rest),
    pay: (line: string, ...rest: Rest<typeof prover.pay>) => prover.pay(Buffer.from(line), ...rest),
    redirect: (line: string, ...rest: Rest<typeof prover.redirect>) => prover.redirect(Buffer.from(line), ...rest),
    exit: (line: string, ...rest: Rest<typeof prover.exit>) => prover.exit(Buffer.from(line), ...rest),
  }
}

const CHAIN = 'hops-localnet-1'
const PROXY = address(1, 32)
const HOME = address(31)
const DEPLOYMENT_ID = toHex(deploymentId(CHAIN, PROXY))
const b32 = (seed: number) => seed.toString(16).padStart(2, '0').repeat(32)
const LINE = '{"version":"hops/v1/driver-package","sk":"a secret"}'
const note = (seed: number, extra: Record<string, unknown> = {}) => ({
  index: seed, cm: b32(seed), nf: b32(seed + 100), denom: 'rune', amount: '500000000', generation: 0, home: HOME, status: { state: 'unspent' as const }, slow_request: null, payable: true, ...extra,
})
const world = (extra: Partial<FakeWorld> = {}): FakeWorld =>
  ({ deployment_id: DEPLOYMENT_ID, vaults: { [LINE]: { fingerprint: '00000000000000aa', generations: [[0, HOME]], standby_after_height: 0, notes: [note(1), note(2)] } }, ...extra })
const deployment = { chainIdAtInstantiation: CHAIN, chainId: CHAIN, proxy: PROXY, prefix: 'thor', deploymentId: DEPLOYMENT_ID }
const PAY = { cm: b32(1), height: 100, relayer: address(9), feePolicyVersion: 3, withdrawFeeBps: 25, expiryBlocks: 120, mode: 'normal' as const, v2: 8_000_000_000n }

const setup = (given: FakeWorld = world()) => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-prover-'))
  const runtimeDir = join(dir, 'runtime')
  const path = writeFakeProver(dir)
  const set = (next: FakeWorld) => writeFileSync(join(dir, 'world.json'), JSON.stringify(next))
  set(given)
  const snapshot = { file: join(dir, 'snapshot.json'), height: 100 }
  writeFileSync(snapshot.file, JSON.stringify({ height: 100 }))
  const calls = () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>) : [])
  return { dir, runtimeDir, path, set, snapshot, calls, close: () => rmSync(dir, { recursive: true, force: true }) }
}

test('the start check runs the binary, takes its deployment only when it names the proxy\'s own id, and writes the deployment file the calls read', async () => {
  const env = setup()
  try {
    const prover = createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment: { ...deployment, chainId: 'hops-localnet-2', accountCodeChecksum: b32(7), maxExpiryDelta: 600, localnetFast: true } })
    assert.deepEqual(await prover.check(), { version: 'fake hops-vault' })
    assert.equal(statSync(env.runtimeDir).mode & 0o777, 0o700)
    assert.deepEqual((env.calls()[0].args as string[]).slice(1), ['--chain-id', CHAIN, '--proxy', PROXY, '--hrp', 'thor', '--localnet-fast', '--account-code-checksum', b32(7), '--max-expiry-delta', '600'])
    // The binary's own deployment (its windows), with the live chain id where the chain was renamed since instantiation.
    const written = JSON.parse(readFileSync(join(env.runtimeDir, 'deployment.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual([written.id, written.chain_id, written.live_chain_id, written.max_expiry_delta], [DEPLOYMENT_ID, CHAIN, 'hops-localnet-2', 600])
    // A binary whose deployment id is another one (another chain id, another build's hash) proves for another deployment: refused.
    env.set(world({ deployment_id: b32(0xee) }))
    await assert.rejects(createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment }).check(), (error: unknown) => error instanceof DriveProverError && error.kind === 'refused' && error.code === 'DEPLOYMENT_MISMATCH')
    // No binary there, a file that is no program, a directory: no answer.
    for (const path of [join(env.dir, 'missing'), join(env.dir, 'world.json'), env.dir]) {
      await assert.rejects(createDriveProver({ path, runtimeDir: env.runtimeDir, deployment }).check(), (error: unknown) => error instanceof DriveProverError && error.kind === 'unavailable', path)
    }
    assert.throws(() => createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment: { ...deployment, chainId: 'thorchain-1' }, proverKind: 'mock' }), /mock prover runs only on a local chain/)
    assert.throws(() => createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment, proofTimeoutMs: 1 }))
    // With the operator's escrow factory and code: the binary is asked to pin both, and a deployment that comes back without the pin is not taken.
    env.set(world())
    const pinned = { ...deployment, swapEscrowFactory: address(5, 32), swapEscrowCodeChecksum: b32(9) }
    await createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment: pinned }).check()
    assert.deepEqual((env.calls().pop()!.args as string[]).slice(-4), ['--swap-escrow-factory', address(5, 32), '--swap-escrow-code-checksum', b32(9)])
    const file = JSON.parse(readFileSync(join(env.runtimeDir, 'deployment.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual([file.swap_escrow_factory, file.swap_escrow_code_checksum], [address(5, 32), b32(9)])
    env.set(world({ deployment_without_pin: true }))
    await assert.rejects(createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment: pinned }).check(), (error: unknown) => error instanceof DriveProverError && error.code === 'DEPLOYMENT_ESCROW_PIN')
    // Without a factory in the node's settings a deployment without the pin is the right one.
    await createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment }).check()
  } finally { env.close() }
})

test('driver notes: the package goes to the binary over its standard input, never through a file or an argument; the answer is read strictly', async () => {
  const env = setup()
  try {
    const prover = createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment })
    await prover.check()
    const notes = await prover.notes(LINE, env.snapshot, 104)
    assert.deepEqual(notes, {
      fingerprint: '00000000000000aa', homes: [{ generation: 0, home: HOME }],
      headers: [{ generation: 0, written: true, slowClass: 3, hd: createHash('sha256').update('00000000000000aa:0').digest('hex') }], queued: [], standbyAfterHeight: 0, standbyDue: true,
      notes: [1, 2].map(seed => ({ index: seed, cm: b32(seed), nf: b32(seed + 100), denom: 'rune', amount: 500_000_000n, generation: 0, home: HOME, state: 'unspent', slowPending: false, payable: true })),
    })
    const call = env.calls().find(item => item.command === 'notes')!
    assert.deepEqual([call.package_stdin, call.argv_has_package, call.line, call.single_source, call.min_height, call.height, call.snapshot_height, call.deployment_id], [true, false, LINE, true, 104, 104, 100, DEPLOYMENT_ID])
    // Nothing of a package is ever written by the prover's caller: the runtime directory holds the deployment file and nothing else.
    assert.deepEqual(readdirSync(env.runtimeDir), ['deployment.json'])
    assert.ok(!readdirSync(env.dir).some(name => name !== 'calls.jsonl' && name !== 'world.json' && statSync(join(env.dir, name)).isFile() && readFileSync(join(env.dir, name), 'utf8').includes('a secret')))
    // The binary's own refusal: its code, and nothing of its message.
    const refused = await prover.notes('{"not":"a package"}', env.snapshot, 104).catch(error => error as DriveProverError)
    assert.ok(refused instanceof DriveProverError)
    assert.deepEqual([refused.kind, refused.code], ['refused', 'DRIVER_PACKAGE_INVALID'])
    assert.ok(!refused.message.includes('not a package of this test'))
    // A package as large as the envelope allows passes the pipe whole.
    const large = `{"version":"hops/v1/driver-package","pad":"${'x'.repeat(65_000)}"}`
    env.set(world({ vaults: { [large]: { fingerprint: '00000000000000bb', generations: [[0, HOME]], standby_after_height: 0, notes: [] } } }))
    assert.equal((await prover.notes(large, env.snapshot, 104)).fingerprint, '00000000000000bb')
  } finally { env.close() }
})

test('the answers\' parsers: the escrows a package names, a SLOW request, a pending note; and anything of another shape is no answer', () => {
  const order = { asset: 'BTC.BTC', destination: 'bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3', min_out_per_1e8: '150', min_part: '5', owner_key: Buffer.concat([Buffer.from([2]), Buffer.alloc(32, 1)]).toString('base64') }
  const base = { fingerprint: '00000000000000aa', generations: [[0, HOME]], sync: {}, standby_after_height: 700, standby_due: false, notes: [] as unknown[], slow_pending: [], warnings: [] }
  const parsed = parseDriverNotes({ ...base, escrows: [[0, { order, factory: address(5, 32), code_checksum: b32(9) }]],
    notes: [note(1, { slow_request: { nf: b32(101), recipient: address(66) } }), note(2, { index: null, status: { state: 'pending' }, payable: false }),
      note(3, { status: { state: 'spent', kind: 'fast1', height: 90, child: 4 }, payable: false, slow_request: { nf: b32(103) } }), note(4, { amount: '0', payable: false, home: null })] })
  assert.deepEqual(parsed.escrows, [{ generation: 0, factory: address(5, 32), codeChecksum: b32(9), order: { asset: 'BTC.BTC', destination: order.destination, minOutPer1e8: 150n, minPart: 5n, ownerKey: order.owner_key } }])
  assert.deepEqual(parsed.notes.map(item => [item.index, item.state, item.slowPending, item.payable, item.home]),
    [[1, 'unspent', true, true, HOME], [undefined, 'pending', false, false, HOME], [3, 'spent', false, false, HOME], [4, 'unspent', false, false, undefined]])
  assert.deepEqual([parsed.standbyAfterHeight, parsed.standbyDue], [700, false])
  assert.equal(parseDriverNotes({ ...base, escrows: [] }).escrows?.length, 0)
  assert.equal(parseDriverNotes(base).escrows, undefined, 'a binary that prints none')
  const noAnswer = (value: unknown, why: string) => assert.throws(() => parseDriverNotes(value), (error: unknown) => error instanceof DriveProverError && error.kind === 'unavailable', why)
  noAnswer(undefined, 'nothing')
  noAnswer({ ...base, fingerprint: 'AA' }, 'no fingerprint')
  noAnswer({ ...base, generations: [] }, 'no generation')
  noAnswer({ ...base, generations: [[0]] }, 'a generation without its home')
  noAnswer({ ...base, standby_due: 'no' }, 'standby_due')
  noAnswer({ ...base, standby_after_height: -1 }, 'standby_after_height')
  noAnswer({ ...base, notes: [note(1), note(1)] }, 'the same note twice')
  for (const [field, bad] of [['cm', 'xyz'], ['nf', null], ['amount', 5], ['amount', '-1'], ['denom', '1rune'], ['denom', 'ru'], ['index', -1], ['status', { state: 'burned' }], ['status', 'unspent'], ['payable', 1], ['slow_request', 'yes'], ['home', 7], ['generation', '0']] as const) {
    noAnswer({ ...base, notes: [note(1, { [field]: bad })] }, `a note with ${field} ${JSON.stringify(bad)}`)
  }
  // Open-all N7: a note's denomination has the proxy's valid_native_denom form, upper case included.
  assert.equal(parseDriverNotes({ ...base, notes: [note(1, { denom: 'RUNE' })] }).notes[0].denom, 'RUNE')
  noAnswer({ ...base, escrows: [[0, { order: { ...order, min_part: '0' }, factory: address(5, 32), code_checksum: b32(9) }]] }, 'an escrow order that is none')
  noAnswer({ ...base, escrows: [[0, { order, factory: 'thor1nope', code_checksum: b32(9) }]] }, 'an escrow factory that is no address')
  // Per generation: whether its header is on chain, its SLOW class and its Hd. One a generation, in the generations' order.
  const two = { ...base, generations: [[0, HOME], [2, address(32)]] }
  assert.deepEqual(parseDriverNotes({ ...two, headers: [{ generation: 0, written: true, slow_class: 3, hd: b32(7) }, { generation: 2, written: false, slow_class: 0, hd: b32(8) }] }).headers,
    [{ generation: 0, written: true, slowClass: 3, hd: b32(7) }, { generation: 2, written: false, slowClass: 0, hd: b32(8) }])
  assert.equal(parseDriverNotes(base).headers, undefined, 'a binary that prints none')
  noAnswer({ ...two, headers: [{ generation: 0, written: true, slow_class: 3, hd: b32(7) }] }, 'a generation without its header\'s line')
  noAnswer({ ...two, headers: [{ generation: 2, written: true, slow_class: 3, hd: b32(8) }, { generation: 0, written: true, slow_class: 3, hd: b32(7) }] }, 'the lines of other generations')
  for (const [field, bad] of [['written', 'yes'], ['written', undefined], ['slow_class', 4], ['slow_class', '3'], ['slow_class', -1], ['hd', 'ab'], ['hd', null], ['generation', 1]] as const) {
    noAnswer({ ...base, headers: [{ generation: 0, written: true, slow_class: 3, hd: b32(7), [field]: bad }] }, `a header with ${field} ${JSON.stringify(bad)}`)
  }
  // The vault's items in the payout queue: one on its way home, one that is not, one paid out in full (nothing to redirect).
  const item = (id: number, paid: string) => ({ id, denom: 'rune', recipient: address(77), amount: '900', paid, created: 1, eligible: 2, source: { slow: { nf: b32(1), hd: b32(2) } }, watched: false, audit_only: false })
  assert.deepEqual(parseDriverNotes({ ...base, queue: [{ item: item(4, '0'), generation: 0, home: HOME, pays_home: true }, { item: item(5, '300'), generation: 0, home: HOME, pays_home: false },
    { item: item(6, '900'), generation: 0, home: HOME, pays_home: false }, { item: item(7, '0'), generation: null, home: null, pays_home: false }] }).queued,
  [{ id: 4, paysHome: true, source: 'slow' }, { id: 5, paysHome: false, source: 'slow' }], 'one paid out in full, and one under a generation the package does not name, are nothing to redirect')
  // What queued an item is kept: a FAST withdrawal that does not pay home is the owner's own, a released SLOW request can be a package holder's.
  const fast = { ...item(9, '0'), source: { fast: { stmt: 1, nf_a: b32(1), nf_b: null, hc: b32(3) } } }
  assert.deepEqual(parseDriverNotes({ ...base, queue: [{ item: fast, generation: 0, home: HOME, pays_home: false }] }).queued, [{ id: 9, paysHome: false, source: 'fast' }])
  for (const [source, why] of [[undefined, 'no source'], [{}, 'an empty source'], [{ exit: {} }, 'a source that is neither'], [{ fast: {}, slow: {} }, 'both'], [{ slow: 'yes' }, 'a source without its record'], ['slow', 'a bare name']] as const) {
    noAnswer({ ...base, queue: [{ item: { ...item(4, '0'), source }, generation: 0, home: HOME, pays_home: false }] }, `a queue item with ${why}`)
  }
  assert.equal(parseDriverNotes(base).queued, undefined, 'a binary that lists none')
  noAnswer({ ...base, queue: [{ item: item(4, '0'), home: HOME }] }, 'a queue item without pays_home')
  noAnswer({ ...base, queue: [{ item: item(4, '0'), pays_home: false }] }, 'a queue item without its home')
  noAnswer({ ...base, queue: [{ item: { ...item(4, '0'), id: '4' }, home: HOME, pays_home: false }] }, 'a queue item without its id')
  noAnswer({ ...base, queue: {} }, 'a queue that is no list')
  // `driver redirect-home`: exactly a queue_redirect_home of an item to a home.
  const redirect = { msg: { queue_redirect_home: { id: 5, home: HOME, salt: b32(3) } }, item: {}, fingerprint: '00000000000000aa', sync: {} }
  assert.deepEqual(parseDriverRedirect(redirect), { msg: redirect.msg, id: 5, home: HOME })
  for (const bad of [undefined, { msg: { withdraw: {} } }, { msg: { queue_redirect_home: { id: 5, home: HOME } } }, { msg: { queue_redirect_home: { id: '5', home: HOME, salt: b32(3) } } },
    { msg: { queue_redirect_home: { id: 5, home: HOME, salt: b32(3) }, veto: {} } }]) {
    assert.throws(() => parseDriverRedirect(bad), (error: unknown) => error instanceof DriveProverError && error.kind === 'unavailable')
  }
  // `driver exit-home`: a lock, the audits, and a reveal to the home it names, of as many notes as it says it exits.
  const opened = { index: 3, rho: b32(5), denom: 'rune', amount: '5' }
  const exit = { home: HOME, generation: 0, pin: { exit_lock: { nullifiers: [b32(101)], to: 'home' } }, audits: [{ lineage_audit: { opening: {}, notes: [opened], ancestry: [] } }],
    reveal: { exit_reveal: { to: 'home', address: HOME, opening: {}, notes: [opened], ancestry: [] } }, exited: [3], total: '5', fingerprint: '00000000000000aa', sync: {} }
  assert.deepEqual(parseDriverExit(exit), { home: HOME, pin: exit.pin, audits: exit.audits, reveal: exit.reveal, exited: [3], total: 5n })
  for (const [bad, why] of [[{ ...exit, pin: { exit_reveal: {} } }, 'a pin that is no lock'], [{ ...exit, pin: { ...exit.pin, veto: {} } }, 'a second message beside the lock'],
    [{ ...exit, audits: [{ exit_reveal: {} }] }, 'an audit that is none'], [{ ...exit, reveal: { exit_reveal: { ...exit.reveal.exit_reveal, to: 'rescue' } } }, 'a reveal to the rescue'],
    [{ ...exit, reveal: { exit_reveal: { ...exit.reveal.exit_reveal, address: address(99) } } }, 'a reveal to another address than the home it names'],
    [{ ...exit, exited: [3, 4] }, 'more notes exited than revealed'], [{ ...exit, total: 5 }, 'a total that is no decimal string'], [{ ...exit, home: undefined }, 'no home'], [undefined, 'nothing']] as const) {
    assert.throws(() => parseDriverExit(bad), (error: unknown) => error instanceof DriveProverError && error.kind === 'unavailable', why)
  }
  const payment = { msg: { withdraw: { recipient: HOME } }, plan: { cm: b32(1), nf: b32(101), home: HOME, denom: 'rune', amount: '5', expiry_height: 220, second_proof_needed: false, change_cm: b32(4) } }
  assert.deepEqual(parseDriverPayment(payment).plan, { cm: b32(1), nf: b32(101), home: HOME, denom: 'rune', amount: 5n, expiryHeight: 220, secondProofNeeded: false, changeCm: b32(4) })
  for (const bad of [undefined, { ...payment, msg: { slow_request: {} } }, { ...payment, msg: { withdraw: {}, fund: {} } }, { ...payment, plan: { ...payment.plan, second_proof_needed: null } }, { msg: payment.msg },
    { ...payment, plan: { ...payment.plan, amount: 5 } }, { ...payment, plan: { ...payment.plan, change_cm: undefined } }, { ...payment, plan: { ...payment.plan, change_cm: 'ee' } }]) {
    assert.throws(() => parseDriverPayment(bad), (error: unknown) => error instanceof DriveProverError && error.kind === 'unavailable')
  }
})

test('driver pay: the withdraw of one note with the node\'s own arguments; a time limit kills a proof that overruns; one process at a time', async () => {
  const env = setup()
  try {
    const prover = createDriveProver({ path: env.path, runtimeDir: env.runtimeDir, deployment, proverKind: 'mock', proofTimeoutMs: 1_500 })
    await prover.check()
    const payment = await prover.pay(LINE, env.snapshot, 104, PAY)
    const withdraw = payment.msg.withdraw as Record<string, unknown>
    assert.deepEqual(payment.plan, { cm: b32(1), nf: b32(101), home: HOME, denom: 'rune', amount: 500_000_000n, expiryHeight: 220, secondProofNeeded: false, changeCm: withdraw.cm_out })
    assert.deepEqual([withdraw.recipient, withdraw.home_only, withdraw.relayer, withdraw.amount, withdraw.expiry_height, withdraw.nullifiers], [HOME, true, address(9), '500000000', 220, [b32(101)]])
    const call = env.calls().find(item => item.command === 'pay')!
    assert.deepEqual([call.note, call.height, call.min_height, call.relayer, call.expiry_blocks, call.mode, call.prover, call.v2, call.fee_policy_version, call.withdraw_fee_bps, call.single_source, call.package_stdin, call.amount],
      [b32(1), 100, 104, address(9), '120', 'normal', 'mock', '8000000000', '3', '25', true, true, null], 'no --amount: the whole note')
    // A part of the note: the binary is told the amount, and its plan and message carry it.
    const part = await prover.pay(LINE, env.snapshot, 104, { ...PAY, amount: 200_000_000n })
    assert.deepEqual([part.plan.amount, (part.msg.withdraw as Record<string, unknown>).amount, env.calls().filter(item => item.command === 'pay')[1].amount], [200_000_000n, '200000000', '200000000'])
    assert.notEqual(part.plan.changeCm, payment.plan.changeCm)
    // The exit of one note to its home, for Bunker-K.
    const exit = await prover.exit(LINE, env.snapshot, 104, { cm: b32(1), mode: 'bunker-k' })
    assert.deepEqual([exit.home, Object.keys(exit.pin), exit.audits, Object.keys(exit.reveal), exit.exited, exit.total], [HOME, ['exit_lock'], [], ['exit_reveal'], [1], 500_000_000n])
    const exited = env.calls().find(item => item.command === 'exit-home')!
    assert.deepEqual([exited.note, exited.mode, exited.min_height, exited.package_stdin], [b32(1), 'bunker-k', 104, true])
    // A redirect home of a queued payout of the vault.
    env.set(world({ vaults: { [LINE]: { fingerprint: '00000000000000aa', generations: [[0, HOME]], standby_after_height: 0, notes: [],
      queue: [{ item: { id: 7, denom: 'rune', recipient: address(77), amount: '900', paid: '0' }, generation: 0, home: HOME, pays_home: false }] } } }))
    assert.deepEqual(await prover.redirect(LINE, env.snapshot, 104, { id: 7, mode: 'alarm' }), { msg: { queue_redirect_home: { id: 7, home: HOME, salt: 'ab'.repeat(32) } }, id: 7, home: HOME })
    const redirected = env.calls().find(item => item.command === 'redirect-home')!
    assert.deepEqual([redirected.id, redirected.mode, redirected.min_height, redirected.package_stdin, redirected.line], ['7', 'alarm', 104, true, LINE])
    await assert.rejects(prover.redirect(LINE, env.snapshot, 104, { id: 8, mode: 'normal' }), (error: unknown) => error instanceof DriveProverError && error.kind === 'refused' && error.code === 'STATE')
    env.set(world())
    // The binary's refusals, by their code.
    env.set(world({ pay: { error: 'STATE' } }))
    await assert.rejects(prover.pay(LINE, env.snapshot, 104, PAY), (error: unknown) => error instanceof DriveProverError && error.kind === 'refused' && error.code === 'STATE')
    // Output that is no JSON document, and a binary that ends otherwise: no answer.
    env.set(world({ pay: { tamper: 'not_json' } }))
    await assert.rejects(prover.pay(LINE, env.snapshot, 104, PAY), (error: unknown) => error instanceof DriveProverError && error.kind === 'unavailable')
    // A proof that overruns its limit is killed.
    env.set(world({ pay: { sleep_ms: 30_000 } }))
    const started = Date.now()
    await assert.rejects(prover.pay(LINE, env.snapshot, 104, PAY), (error: unknown) => error instanceof DriveProverError && error.kind === 'timeout')
    assert.ok(Date.now() - started < 10_000)
    assert.deepEqual(readdirSync(env.runtimeDir), ['deployment.json'])
    // One process at a time: two calls made together run one after the other (the second starts when the first has ended).
    env.set(world({ pay: { sleep_ms: 400 } }))
    const before = env.calls().length
    const both = Promise.all([prover.pay(LINE, env.snapshot, 104, PAY), prover.notes(LINE, env.snapshot, 104)])
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(env.calls().length - before, 1, 'the second has not started while the first proves')
    await both
    assert.equal(env.calls().length - before, 2)
  } finally { env.close() }
})

const real = realHopsVault()
const skip = realHopsVaultSkip()

test('the real hops-vault: a malformed package is refused as DRIVER_PACKAGE_INVALID, the code the intake answers 400 on', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-real-'))
  try {
    const prover = createDriveProver({ path: real!, runtimeDir: join(dir, 'runtime'), deployment: { ...deployment, maxExpiryDelta: 3_600 } })
    assert.match((await prover.check()).version, /^vault-core /)
    const snapshot = { file: join(dir, 'snapshot.json'), height: 100 }
    writeFileSync(snapshot.file, JSON.stringify(snapshotFromFeeds(100, sampleFeeds(address(21, 32), HOME))))
    chmodSync(snapshot.file, 0o600)
    const good = (['escrow', 'plain'] as const).map(form => testDriverPackage(deploymentId(CHAIN, PROXY), HOME, form))
    const malformed: Array<[string, string]> = [
      ['{"version":"hops/v1/driver-package"}', 'members missing'],
      ['not json at all', 'no JSON'],
      ['{}', 'an empty object'],
      [good[0].line.replace('"standby_after_height":0', '"standby_after_height":1'), 'a changed value under the old checksum'],
      [good[0].line.replace('"sk"', '"d":"00","sk"'), 'a member a package never carries'],
      [`${good[0].line.slice(0, -1)},"plan":[]}`, 'a member of the node\'s envelope inside the package'],
      [good[0].line.replace(/"deployment_id":"[0-9a-f]{2}/, '"deployment_id":"zz'), 'a value that is no hex'],
      [good[0].line.replace('{"version"', '{ "version"'), 'not the canonical bytes'],
      [testDriverPackage(deploymentId('thorchain-1', PROXY), HOME, 'escrow').line, 'another deployment\'s package (in either form of the file)'],
    ]
    for (const [line, why] of malformed) {
      await assert.rejects(prover.notes(line, snapshot, 100), (error: unknown) => error instanceof DriveProverError && error.kind === 'refused' && error.code === 'DRIVER_PACKAGE_INVALID', why)
    }
    assert.deepEqual(readdirSync(join(dir, 'runtime')), ['deployment.json'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the real hops-vault reads the node\'s deployment file and its snapshot of every feed, and answers a well-formed package in the shape the node parses', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-real-'))
  try {
    const prover = createDriveProver({ path: real!, runtimeDir: join(dir, 'runtime'), deployment: { ...deployment, maxExpiryDelta: 3_600 } })
    await prover.check()
    const snapshot = { file: join(dir, 'snapshot.json'), height: 100 }
    writeFileSync(snapshot.file, JSON.stringify(snapshotFromFeeds(100, sampleFeeds(address(21, 32), HOME))))
    // The file's form is vault-core's and has changed once (a generation names its home's escrow, or null): the form this binary reads.
    let answered
    for (const form of ['escrow', 'plain'] as const) {
      const made = testDriverPackage(deploymentId(CHAIN, PROXY), HOME, form)
      const notes = await prover.notes(made.line, snapshot, 104).catch(error => error as DriveProverError)
      if (notes instanceof DriveProverError) {
        assert.deepEqual([notes.kind, notes.code], ['refused', 'DRIVER_PACKAGE_INVALID'], 'the other form of the file is refused as a package, nothing else fails')
        continue
      }
      answered = { notes, made }
    }
    assert.ok(answered, 'one of the two forms is this binary\'s')
    assert.equal(answered.notes.fingerprint, answered.made.fingerprint, 'the fingerprint is the first 8 bytes of the file\'s checksum')
    assert.deepEqual(answered.notes.homes, [{ generation: 0, home: HOME }])
    assert.deepEqual([answered.notes.standbyAfterHeight, answered.notes.standbyDue, answered.notes.notes], [0, true, []], 'no note of the sample chain is under the test keys')
    // No header of the sample chain has the package's values: not written. Its class is the rules word's, and Hd is the commitment to its home under its salt.
    const hsalt = Buffer.alloc(32, 0xa3)
    assert.deepEqual(answered.notes.headers, [{ generation: 0, written: false, slowClass: 3, hd: toHex(homeDigest(HOME, hsalt)) }])
    // The same chain with the vault's header on it (its five values, as the proxy's feed lists a header; the tag is the owner's and the package holds none).
    const feeds = sampleFeeds(address(21, 32), HOME)
    const rules = Buffer.alloc(32)
    rules.writeUInt32BE(1, 0)
    rules.writeUInt32BE(3, 8)
    feeds.headers.push({ tau: b32(0x35), is_final: true, header: { g: toHex(Buffer.alloc(32, 0xa4)), v: toHex(Buffer.alloc(32, 0xa5)), rules: toHex(rules), hd: toHex(homeDigest(HOME, hsalt)),
      rd: toHex(rescueDigest(undefined, hsalt)), commit_height: 70, first_reveal_height: 80 } })
    const withHeader = { file: join(dir, 'snapshot-with-header.json'), height: 100 }
    writeFileSync(withHeader.file, JSON.stringify(snapshotFromFeeds(100, feeds)))
    assert.deepEqual((await prover.notes(answered.made.line, withHeader, 104)).headers, [{ generation: 0, written: true, slowClass: 3, hd: toHex(homeDigest(HOME, hsalt)) }])
    // A snapshot more than ten blocks behind the tip the node read is refused by the binary (not as a package: the node answers 503, not 400).
    const stale = await prover.notes(answered.made.line, snapshot, 150).catch(error => error as DriveProverError)
    assert.ok(stale instanceof DriveProverError && stale.kind === 'refused' && stale.code === 'REPLAY')
    // A payment of a note the package does not open is refused before any proof.
    const pay = await prover.pay(answered.made.line, snapshot, 104, { ...PAY, cm: b32(0x10) }).catch(error => error as DriveProverError)
    assert.ok(pay instanceof DriveProverError && pay.kind === 'refused', 'refused by the binary')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the real hops-vault names a swap vault\'s escrow in `driver notes` as the node reads it, under the factory and code the node\'s deployment pins and no other', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-drive-real-'))
  try {
    // The generator point as the owner key (any point on the curve); the escrow's address by the binary's own arithmetic.
    const escrow = { factory: address(5, 32), code_checksum: b32(0x5f),
      order: { asset: 'BTC.BTC', destination: 'bc1qw508d4ejkt34ejkt34ejkt34ejkt34ejkt3ejkt3', min_out_per_1e8: '150', min_part: '200000000',
        owner_key: Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex').toString('base64') } }
    const proverWith = async (name: string, pin: { swapEscrowFactory?: string; swapEscrowCodeChecksum?: string }) => {
      const made = createDriveProver({ path: real!, runtimeDir: join(dir, name), deployment: { ...deployment, maxExpiryDelta: 3_600, ...pin } })
      await made.check()
      return made
    }
    // The node's deployment file, made by the binary from the node's settings, pins the factory and the code.
    const prover = await proverWith('pinned', { swapEscrowFactory: escrow.factory, swapEscrowCodeChecksum: escrow.code_checksum })
    const pinned = JSON.parse(readFileSync(join(dir, 'pinned', 'deployment.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual([pinned.swap_escrow_factory, pinned.swap_escrow_code_checksum], [escrow.factory, escrow.code_checksum])
    const snapshot = { file: join(dir, 'snapshot.json'), height: 100 }
    writeFileSync(snapshot.file, JSON.stringify(snapshotFromFeeds(100, sampleFeeds(address(21, 32), HOME))))
    writeFileSync(join(dir, 'escrow.json'), JSON.stringify(escrow))
    const { address: home } = JSON.parse(execFileSync(real!, ['swap-escrow-address', '--escrow', join(dir, 'escrow.json'), '--hrp', 'thor'], { encoding: 'utf8' })) as { address: string }
    assert.match(home, /^thor1[0-9a-z]{58}$/, 'a contract address')
    const refusedAsPackage = (error: unknown) => error instanceof DriveProverError && error.kind === 'refused' && error.code === 'DRIVER_PACKAGE_INVALID'
    const made = testDriverPackage(deploymentId(CHAIN, PROXY), home, 'escrow', escrow)
    const notes = await prover.notes(made.line, snapshot, 104)
    assert.deepEqual([notes.fingerprint, notes.homes, notes.queued], [made.fingerprint, [{ generation: 0, home }], []])
    assert.deepEqual(notes.escrows, [{ generation: 0, factory: escrow.factory, codeChecksum: escrow.code_checksum,
      order: { asset: 'BTC.BTC', destination: escrow.order.destination, minOutPer1e8: 150n, minPart: 200_000_000n, ownerKey: escrow.order.owner_key } }])
    // A contract home without its order, the order under another home, and another order under this home: none is a package.
    await assert.rejects(prover.notes(testDriverPackage(deploymentId(CHAIN, PROXY), home, 'escrow').line, snapshot, 104), refusedAsPackage, 'a contract home that names no escrow')
    await assert.rejects(prover.notes(testDriverPackage(deploymentId(CHAIN, PROXY), address(8, 32), 'escrow', escrow).line, snapshot, 104), refusedAsPackage, 'another home than the escrow\'s address')
    await assert.rejects(prover.notes(testDriverPackage(deploymentId(CHAIN, PROXY), home, 'escrow', { ...escrow, order: { ...escrow.order, min_part: '1' } }).line, snapshot, 104), refusedAsPackage, 'another order than the home\'s')
    await assert.rejects(prover.notes(testDriverPackage(deploymentId(CHAIN, PROXY), HOME, 'escrow', escrow).line, snapshot, 104), refusedAsPackage, 'an escrow given for an account home')
    // The same package where the node pins no escrow, another factory, or another code: refused by the binary, whatever the package says of itself.
    await assert.rejects((await proverWith('none', {})).notes(made.line, snapshot, 104), refusedAsPackage, 'a node without a factory')
    await assert.rejects((await proverWith('factory', { swapEscrowFactory: address(6, 32), swapEscrowCodeChecksum: escrow.code_checksum })).notes(made.line, snapshot, 104), refusedAsPackage, 'another factory')
    await assert.rejects((await proverWith('code', { swapEscrowFactory: escrow.factory, swapEscrowCodeChecksum: b32(0x60) })).notes(made.line, snapshot, 104), refusedAsPackage, 'another code')
    // A redirect of a queue item that is no payout of this vault is refused by the binary.
    const redirect = await prover.redirect(made.line, snapshot, 104, { id: 4, mode: 'normal' }).catch(error => error as DriveProverError)
    assert.ok(redirect instanceof DriveProverError && redirect.kind === 'refused')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
