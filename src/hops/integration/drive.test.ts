import assert = require('node:assert/strict')
import test = require('node:test')
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S, slhVerify } from '../primitives/slhdsa'
import { DRIVE_KEY_SIGN_BLOCKS } from '../node/drive'
import { createDriveProver, DriveProver, DriveProverError, DriverNote } from '../node/driveProver'
import { loadDriveKeys, sealToDriveKey } from '../node/driveSeal'
import { createTestOwner, withdrawMessage, withMockProof } from '../testing/client'
import { countingScreener, realHopsVault, realHopsVaultSkip, testDriverPackage } from '../testing/driveFixtures'
import { address, chainContextOf, depositThrough, get, listScreener, post, startMock, startTestNode, TestNode } from '../testing/harness'

// Stage B, the driven exit, at the node level against the mock proxy: `GET /node` offers the role and its key, `POST /drive` takes a
// sealed package over HTTP, and the driver's payment goes through the node's real relay (its checks, the independent verifier, the
// screen of the recipient) and lands on chain: the note is spent and its home is paid. The prover here is a stand-in in this process
// that reads the node's own chain snapshot file and builds the withdrawal the mock proxy takes; the command-line prover is
// node/driveProver.test.ts's and node/driveLoop.test.ts's.

const RUNE = 100_000_000n
// Release B as on mainnet: the return window 0 (the deposit window 1,200); with a return window above 0 the intake refuses a package that
// expires before its notes are admitted (expires_before_admission, driveRelative.test.ts).
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE, returnDelay: 0 })
const HOME = address(471)
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 71), d: Buffer.alloc(32, 72), home: HOME })
const LISTED_HOME = address(472)
const listedOwner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 73), d: Buffer.alloc(32, 74), home: LISTED_HOME })
const depositor = address(473)
const dir = mkdtempSync(join(tmpdir(), 'hops-drive-node-'))
const flagged = new Set<string>()
const limits = { drivePerClientPerMinute: 10_000 }
/** The packages this test's stand-in knows, by their text: whose vault, and which of its notes. */
const vaults = new Map<string, { owner: typeof owner; fingerprint: string; notes: ReturnType<typeof owner.deposit>[] }>()
let node: TestNode
let plain: TestNode
let notes: ReturnType<typeof owner.deposit>[]
let listedNotes: ReturnType<typeof owner.deposit>[]
const proverCalls: string[] = []

/** vault-core's part, in this process: the vault's notes as the node's snapshot file shows them, and the withdrawal home of one. */
const prover: DriveProver = {
  check: async () => ({ version: 'in-process' }),
  redirect: async () => { throw new DriveProverError('refused', 'STATE') },
  exit: async () => { throw new DriveProverError('refused', 'STATE') },
  notes: async (line, snapshot, tip) => {
    proverCalls.push('notes')
    const vault = vaults.get(Buffer.from(line).toString())
    if (!vault) throw new DriveProverError('refused', 'DRIVER_PACKAGE_INVALID')
    const chain = JSON.parse(readFileSync(snapshot.file, 'utf8')) as { height: number; notes: Array<{ index: number; cm: string }>; nullifiers: Array<{ nf: string }> }
    assert.ok(chain.height >= tip - 10, 'the snapshot is at the node\'s reading of the chain')
    const spent = new Set(chain.nullifiers.map(item => item.nf))
    return {
      fingerprint: vault.fingerprint, homes: [{ generation: 0, home: vault.owner.home }], headers: [{ generation: 0, written: true, slowClass: 3, hd: toHex(vault.owner.hd) }],
      escrows: [], standbyAfterHeight: 0, standbyDue: true,
      notes: vault.notes.map((note): DriverNote => {
        const leaf = chain.notes.find(item => item.cm === toHex(note.cm))
        const unspent = !spent.has(toHex(note.nf))
        return { ...(leaf ? { index: leaf.index } : {}), cm: toHex(note.cm), nf: toHex(note.nf), denom: note.denom, amount: note.amount, generation: 0, home: vault.owner.home,
          state: !leaf ? 'pending' : unspent ? 'unspent' : 'spent', slowPending: false, payable: !!leaf && unspent }
      }),
    }
  },
  pay: async (line, _snapshot, _tip, args) => {
    proverCalls.push('pay')
    const vault = vaults.get(Buffer.from(line).toString())!
    const note = vault.notes.find(item => toHex(item.cm) === args.cm)!
    const expiry = args.height + args.expiryBlocks
    const { message, change } = withdrawMessage(vault.owner, proxy, note, { recipient: vault.owner.home, amount: note.amount, relayer: args.relayer, expiry, homeOnly: true })
    return { msg: withMockProof(message, chainContextOf(proxy)).message,
      plan: { cm: args.cm, nf: toHex(note.nf), home: vault.owner.home, denom: note.denom, amount: note.amount, expiryHeight: expiry, secondProofNeeded: false, changeCm: toHex(change.cm) } }
  },
}
const keys = loadDriveKeys(join(dir, 'keys'))
const sealed = (envelope: unknown) => ({ v: 1, sealed: sealToDriveKey(keys.current.publicKey, Buffer.from(JSON.stringify(envelope))).toString('base64') })
const lineOf = (name: string) => `{"version":"hops/v1/driver-package","test":"${name}"}`

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  node = await startTestNode(proxy, { seed: 81, screener: listScreener(flagged), limits, drive: { keys, prover, runtimeDir: join(dir, 'runtime'), dir: join(dir, 'packages') } })
  plain = await startTestNode(proxy, { seed: 82 })
  notes = await depositThrough(proxy, node.base, depositor, [0, 1].map(counter => owner.deposit(counter, 'rune', 20n * RUNE)))
  listedNotes = await depositThrough(proxy, node.base, depositor, [0].map(counter => listedOwner.deposit(counter, 'rune', 20n * RUNE)))
  vaults.set(lineOf('swap'), { owner, fingerprint: '00000000000000d1', notes })
  vaults.set(lineOf('listed-later'), { owner: listedOwner, fingerprint: '00000000000000d2', notes: listedNotes })
})
test.after(async () => {
  await Promise.all([node, plain].map(item => item?.close()))
  rmSync(dir, { recursive: true, force: true })
})
test.beforeEach(async () => { await Promise.all([node, plain].map(item => item.node.monitor.refresh())) })

test('GET /node offers the role and the key packages are sealed to; a node without the role offers neither and takes no package', async () => {
  const info = (await get(node.base, '/node')).body
  // `drive_relative_plan`: its POST /drive takes a plan in blocks after a note's admission.
  assert.deepEqual([info.features, info.drive_key, info.drive_escrow], [['drive', 'drive_relative_plan'], toHex(keys.current.publicKey), null])
  assert.match(info.drive_key, /^[0-9a-f]{64}$/)
  const without = (await get(plain.base, '/node')).body
  assert.deepEqual([without.features, 'drive_key' in without, 'drive_escrow' in without], [[], false, false])
  assert.ok(!('drive_key_signature' in without))
  const off = await post(plain.base, '/drive', sealed({ v: 1, package: lineOf('swap'), plan: [], expires_height: proxy.height + 1_000 }))
  assert.deepEqual([off.status, off.body.code], [503, 'DRIVE_OFF'])
  // How many packages a node keeps, and when it pays, moves with each swap: never in a public answer.
  assert.ok(!JSON.stringify(info.jobs).includes('drive'))
})

test('a sealed package handed over by POST /drive is driven: each note is paid to its home through the node\'s own relay, once, and the package leaves at its expiry', async () => {
  const envelope = { v: 1, package: lineOf('swap'), plan: [{ slot_k: 0, not_before_height: proxy.height }, { slot_k: 1, not_before_height: proxy.height + 30 }], expires_height: proxy.height + 200 }
  const taken = await post(node.base, '/drive', sealed(envelope))
  assert.deepEqual([taken.status, taken.body], [202, { accepted: true, id: '00000000000000d1', role: 'driver', until: envelope.expires_height }])
  assert.deepEqual((await post(node.base, '/drive', sealed(envelope))).body, taken.body, 'the same envelope again, sealed anew')
  assert.equal((await post(node.base, '/drive', sealed({ ...envelope, plan: [] }))).status, 409)
  assert.equal((await post(node.base, '/drive', { v: 1, sealed: 'AAAA' })).status, 400)
  // On disk: encrypted.
  const files = readdirSync(join(dir, 'packages'))
  assert.equal(files.length, 1)
  assert.ok(!readFileSync(join(dir, 'packages', files[0])).includes(Buffer.from('driver-package')))
  const before = { home: proxy.balance(HOME, 'rune'), txs: proxy.state.txs.length }
  // The first note is due: proved, relayed by the node's own relay, in a block.
  assert.deepEqual(await node.node.driver!.tick(), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
  assert.ok(await proxy.chain.nullifier(notes[0].nf), 'the note is spent on chain')
  assert.equal(await proxy.chain.nullifier(notes[1].nf), undefined)
  assert.equal(proxy.balance(HOME, 'rune') - before.home, 20n * RUNE, 'its home is paid the whole note')
  const tx = proxy.state.txs[proxy.state.txs.length - 1]
  assert.equal(proxy.state.txs.length, before.txs + 1)
  const sentMessages = tx.messages.map(message => message.msg as Record<string, Record<string, unknown>>)
  assert.deepEqual(sentMessages.map(message => Object.keys(message)[0]), ['verify', 'withdraw'], 'the proof\'s verify, then the withdrawal')
  assert.deepEqual([tx.messages[1].sender, sentMessages[1].withdraw.recipient, sentMessages[1].withdraw.home_only], [node.relayer, HOME, true], 'the node\'s own transaction, to the home only')
  // The second waits for its time; ticks before it send nothing.
  proxy.advance(5)
  assert.equal((await node.node.driver!.tick()).paid, 0)
  assert.equal(proxy.state.txs.length, before.txs + 1)
  proxy.advance(30)
  await node.node.monitor.refresh()
  assert.equal((await node.node.driver!.tick()).paid, 1)
  assert.ok(await proxy.chain.nullifier(notes[1].nf))
  assert.equal(proxy.balance(HOME, 'rune') - before.home, 40n * RUNE)
  // The chain shows both spent: the package is kept to its expiry (a second return into the vault would still be driven), then its file is gone.
  proxy.advance(1)
  assert.equal((await node.node.driver!.tick()).done, 0)
  assert.equal(readdirSync(join(dir, 'packages')).length, 1)
  proxy.advance(200)
  await node.node.monitor.refresh()
  assert.equal((await node.node.driver!.tick()).done, 1)
  assert.deepEqual(readdirSync(join(dir, 'packages')), [])
  assert.deepEqual(proverCalls.filter(call => call === 'pay').length, 2, 'one proof a note')
  // Nothing about the package, its home or its notes in the node's log.
  assert.ok(!node.log.join('\n').includes(HOME) && !node.log.join('\n').includes('00000000000000d1'))
})

test('a home on a list refuses the package at the intake; one listed after the intake is not paid by the relay\'s screen, and the note stays', async () => {
  const envelope = { v: 1, package: lineOf('listed-later'), plan: [], expires_height: proxy.height + 5_000 }
  flagged.add(LISTED_HOME)
  const refused = await post(node.base, '/drive', sealed(envelope))
  assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [400, 'RECIPIENT_REFUSED', 'flagged'])
  assert.deepEqual(readdirSync(join(dir, 'packages')), [])
  flagged.delete(LISTED_HOME)
  assert.equal((await post(node.base, '/drive', sealed(envelope))).status, 202)
  flagged.add(LISTED_HOME)
  const txs = proxy.state.txs.length
  assert.deepEqual(await node.node.driver!.tick(), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
  assert.equal(proxy.state.txs.length, txs, 'nothing was sent')
  assert.equal(await proxy.chain.nullifier(listedNotes[0].nf), undefined)
  assert.equal(proxy.balance(LISTED_HOME, 'rune'), 0n)
  assert.equal(node.log.filter(line => /driver package 00000000000000d2: a payment was not made: its home is refused/.test(line)).length, 1)
  assert.ok(!node.log.join('\n').includes(LISTED_HOME))
})

test('the screening record: nothing of a package is on it at the hand-over; the home\'s line is written by the relay\'s own screen when the first payment is about to be public', async () => {
  const recordedHome = address(478)
  const recordedOwner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 84), d: Buffer.alloc(32, 85), home: recordedHome })
  const { screener, asked, record } = countingScreener()
  const recordedDir = mkdtempSync(join(tmpdir(), 'hops-drive-record-'))
  const recorded = await startTestNode(proxy, { seed: 86, screener, limits, drive: { keys, prover, runtimeDir: join(recordedDir, 'runtime'), dir: join(recordedDir, 'packages') } })
  try {
    const [note] = await depositThrough(proxy, recorded.base, depositor, [recordedOwner.deposit(0, 'rune', 20n * RUNE)])
    vaults.set(lineOf('recorded'), { owner: recordedOwner, fingerprint: '00000000000000d3', notes: [note] })
    await recorded.node.monitor.refresh()
    // What the deposit's own attestation wrote is not the swap's destination: from here on only lines that name the home count.
    const naming = () => record.filter(decision => decision.address === recordedHome)
    const askedHome = () => asked.filter(query => query.address === recordedHome)
    const envelope = { v: 1, package: lineOf('recorded'), plan: [{ slot_k: 0, not_before_height: proxy.height + 40 }], expires_height: proxy.height + 200 }
    assert.equal((await post(recorded.base, '/drive', sealed(envelope))).status, 202)
    assert.deepEqual([naming(), askedHome()], [[], []], 'the hand-over: no line names the home, and it was not asked for online')
    // The package is looked at while its note waits for its time: still nothing.
    for (let round = 0; round < 3; round++) {
      proxy.advance(10)
      await recorded.node.monitor.refresh()
      assert.equal((await recorded.node.driver!.tick()).paid, 0)
    }
    assert.deepEqual([naming(), askedHome()], [[], []])
    // Its time: the payment goes through the node's relay, whose screen screens the recipient and writes the line, as for any relayed withdrawal.
    proxy.advance(10)
    await recorded.node.monitor.refresh()
    assert.equal((await recorded.node.driver!.tick()).paid, 1)
    assert.deepEqual(naming().map(decision => [decision.result, decision.purposes]), [['clean', ['withdraw_recipient']]])
    assert.equal(askedHome().length, 1)
    assert.equal(proxy.balance(recordedHome, 'rune'), 20n * RUNE)
  } finally {
    await recorded.close()
    rmSync(recordedDir, { recursive: true, force: true })
  }
})

test('GET /node carries drive_key under the node\'s attest_vk: a client checks it against the registry\'s key for the operator, and a key handed out by someone else does not pass', async () => {
  // The bytes a client builds (docs/hops-node.md "Drive"), written out here without the node's own helpers.
  const str = (text: string) => { const bytes = Buffer.from(text, 'utf8'); const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length); return Buffer.concat([length, bytes]) }
  const digestOf = (info: Record<string, any>, driveKey: string, signedHeight: number) => {
    const height = Buffer.alloc(8)
    height.writeBigUInt64BE(BigInt(signedHeight))
    return createHash('sha256').update(Buffer.concat([str('hops/v1/sig/node-drive-key'), Buffer.from(info.deployment_id, 'hex'), str(info.chain_id), str(info.proxy), str(info.operator),
      Buffer.from(driveKey, 'hex'), height])).digest()
  }
  await node.node.driver!.tick()
  const info = (await get(node.base, '/node')).body
  const signed = info.drive_key_signature as { signed_height: number; signature: string }
  // Signed at a height the node read (at its first tick), and not older than the 600 blocks after which it signs anew.
  const read = node.node.monitor.snapshot()!.height
  assert.deepEqual(Object.keys(signed).sort(), ['signature', 'signed_height'])
  assert.ok(signed.signed_height >= 1 && signed.signed_height <= read && read - signed.signed_height < DRIVE_KEY_SIGN_BLOCKS)
  // The key to verify under is the registry's, not the answer's own word (here both are the node's).
  const registered = (await proxy.chain.nodeKeys(info.operator))!.attestVk
  assert.equal(toHex(registered), info.attest_vk)
  const signature = Buffer.from(signed.signature, 'base64')
  assert.equal(signature.length, 7_856, 'SLH-DSA-SHA2-128s')
  assert.ok(slhVerify(SLH_DSA_SHA2_128S, digestOf(info, info.drive_key, signed.signed_height), signature, registered))
  // Another drive key under this signature (what a party in the middle would hand out), another height, another deployment, another node's key: none passes.
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, digestOf(info, 'ab'.repeat(32), signed.signed_height), signature, registered), false)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, digestOf(info, info.drive_key, signed.signed_height + 1), signature, registered), false)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, digestOf({ ...info, chain_id: 'thorchain-1' }, info.drive_key, signed.signed_height), signature, registered), false)
  assert.equal(slhVerify(SLH_DSA_SHA2_128S, digestOf(info, info.drive_key, signed.signed_height), signature, (await proxy.chain.nodeKeys(plain.operator))!.attestVk), false)
  // The same signature is served until it is 600 blocks old; then the node signs anew at the height it reads.
  proxy.advance(signed.signed_height + DRIVE_KEY_SIGN_BLOCKS - 1 - read)
  await node.node.monitor.refresh()
  await node.node.driver!.tick()
  assert.deepEqual((await get(node.base, '/node')).body.drive_key_signature, signed)
  proxy.advance(1)
  await node.node.monitor.refresh()
  await node.node.driver!.tick()
  const renewed = (await get(node.base, '/node')).body.drive_key_signature as { signed_height: number; signature: string }
  assert.equal(renewed.signed_height, signed.signed_height + DRIVE_KEY_SIGN_BLOCKS)
  assert.ok(slhVerify(SLH_DSA_SHA2_128S, digestOf(info, info.drive_key, renewed.signed_height), Buffer.from(renewed.signature, 'base64'), registered))
})

test('a relative plan over the chain\'s own notes feed: a deposit admitted long after the hand-over is paid at its leaf\'s height plus each entry\'s offset, by a second node the same', async () => {
  const lateHome = address(479)
  const lateOwner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 86), d: Buffer.alloc(32, 87), home: lateHome })
  const lateDir = mkdtempSync(join(tmpdir(), 'hops-drive-late-'))
  const other = await startTestNode(proxy, { seed: 87, limits, drive: { keys, prover, runtimeDir: join(lateDir, 'runtime'), dir: join(lateDir, 'packages') } })
  try {
    // Handed over with no note yet: the page closes, the swap stays armed.
    vaults.set(lineOf('late'), { owner: lateOwner, fingerprint: '00000000000000d4', notes: [] })
    const envelope = { v: 1, package: lineOf('late'), plan: [{ slot_k: 0, after_blocks: 12 }, { slot_k: 1, after_blocks: 40 }], expires_height: proxy.height + 2_000 }
    for (const base of [node.base, other.base]) assert.equal((await post(base, '/drive', sealed(envelope))).status, 202)
    proxy.advance(700)
    for (const each of [node, other]) { await each.node.monitor.refresh(); assert.equal((await each.node.driver!.tick()).paid, 0) }
    // The deposit comes 700 blocks later; each of its two notes has its own leaf, with the height it was admitted at.
    const lateNotes = await depositThrough(proxy, node.base, depositor, [0, 1].map(counter => lateOwner.deposit(counter, 'rune', 20n * RUNE)))
    vaults.get(lineOf('late'))!.notes = lateNotes
    const leaves = lateNotes.map(note => proxy.state.notes.find(leaf => leaf.cm === toHex(note.cm))!)
    const admitted = leaves.map(leaf => leaf.height)
    // The second node (it never paid; it reads the chain only) looks first, well after the admission; then the first node drives.
    proxy.advance(5)
    for (const each of [other, node]) { await each.node.monitor.refresh() }
    const before = proxy.balance(lateHome, 'rune')
    const paidHeights: number[] = []
    for (let step = 0; step < 50 && paidHeights.length < 2; step++) {
      await node.node.monitor.refresh()
      // The height the node reads at this tick (its payment's transaction is the next block).
      const at = proxy.height
      if ((await node.node.driver!.tick()).paid) paidHeights.push(at)
      proxy.advance(1)
    }
    assert.deepEqual(paidHeights, [admitted[0] + 12, admitted[1] + 40], 'each note at its own admission height plus its offset, not one after the other')
    assert.equal(proxy.balance(lateHome, 'rune') - before, 40n * RUNE)
    // The other node holds the same envelope and read the same feed: it finds both spent and sends nothing.
    await other.node.monitor.refresh()
    assert.deepEqual(await other.node.driver!.tick(), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
  } finally {
    await other.close()
    rmSync(lateDir, { recursive: true, force: true })
  }
})

const real = realHopsVault()

test('with the real hops-vault and its mock prover: the binary finds the vault\'s notes in the node\'s own snapshot, and the withdraw it prints passes the node\'s relay and lands', { skip: realHopsVaultSkip() }, async () => {
  const realDir = mkdtempSync(join(tmpdir(), 'hops-drive-real-node-'))
  let realNode: TestNode | undefined
  try {
    const home = address(474)
    // A vault made for one swap: SLOW class 3, its header on chain.
    const vaultOwner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 75), d: Buffer.alloc(32, 76), home, slowClass: 3 })
    const realProver = createDriveProver({ path: real!, runtimeDir: join(realDir, 'runtime'), proverKind: 'mock', deployment: {
      chainIdAtInstantiation: proxy.deployment.chainId, chainId: proxy.deployment.chainId, proxy: proxy.deployment.proxy, prefix: 'thor', deploymentId: toHex(proxy.deployment.deploymentId), maxExpiryDelta: 3_600 } })
    await realProver.check()
    const realKeys = loadDriveKeys(join(realDir, 'keys'))
    realNode = await startTestNode(proxy, { seed: 83, limits, drive: { keys: realKeys, prover: realProver, runtimeDir: join(realDir, 'runtime'), dir: join(realDir, 'packages') } })
    const deposited = await depositThrough(proxy, realNode.base, depositor, [0, 1].map(counter => vaultOwner.deposit(counter, 'rune', 20n * RUNE)))
    await realNode.node.monitor.refresh()
    // The package of that vault, in vault-core's file form (the form this binary reads: with each generation's escrow member, or the one before it).
    const keysOf = { sk: vaultOwner.sk, rk: vaultOwner.rk, hsalt: vaultOwner.hsalt, g: vaultOwner.g, v: vaultOwner.veto.publicKey, rules: vaultOwner.rules }
    let taken: Awaited<ReturnType<typeof post>> | undefined
    let fingerprint = ''
    // A relative plan: the node takes each note's admission from its own notes feed, at the leaf index the binary names (the same note there, by its commitment).
    const offer = (line: string) => post(realNode!.base, '/drive', { v: 1, sealed: sealToDriveKey(realKeys.current.publicKey,
      Buffer.from(JSON.stringify({ v: 1, package: line, plan: [{ slot_k: 0, after_blocks: 0 }, { slot_k: 1, after_blocks: 1 }], expires_height: proxy.height + 300 }))).toString('base64') })
    const forms = (['escrow', 'plain'] as const).map(form => testDriverPackage(proxy.deployment.deploymentId, home, form, undefined, keysOf))
    // Before its header is on chain the vault is none to this node: the binary's own word, from the node's snapshot.
    const early = await Promise.all(forms.map(made => offer(made.line)))
    assert.deepEqual(early.map(answer => [answer.status, answer.body.kind]).filter(([, kind]) => kind !== 'package'), [[400, 'header']])
    proxy.writeHeader(toHex(Buffer.alloc(32, 77)), { g: vaultOwner.g, v: vaultOwner.veto.publicKey, rules: vaultOwner.rules, hd: vaultOwner.hd, rd: vaultOwner.rd })
    proxy.advance(1)
    await realNode.node.monitor.refresh()
    // The same vault under a shorter SLOW class has another rules word, so another header, which is not on chain; and the class is the binary's word too.
    const shortOwner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 75), d: Buffer.alloc(32, 76), home, slowClass: 1 })
    const short = await Promise.all((['escrow', 'plain'] as const).map(form => offer(testDriverPackage(proxy.deployment.deploymentId, home, form, undefined, { ...keysOf, rules: shortOwner.rules }).line)))
    assert.deepEqual(short.map(answer => [answer.status, answer.body.kind]).filter(([, kind]) => kind !== 'package'), [[400, 'header']])
    for (const made of forms) {
      const answer = await offer(made.line)
      if (answer.status === 400 && answer.body.kind === 'package') continue
      taken = answer
      fingerprint = made.fingerprint
    }
    assert.deepEqual([taken?.status, taken?.body.id, taken?.body.role], [202, fingerprint, 'driver'], 'vault-core reads the package and names it by its fingerprint')
    const before = proxy.balance(home, 'rune')
    // Two notes, one proof a package a tick: two ticks pay both, the third sees them spent.
    assert.deepEqual(await realNode.node.driver!.tick(), { outcome: 'ran', looked: 1, paid: 1, swapped: 0, done: 0 })
    proxy.advance(1)
    assert.equal((await realNode.node.driver!.tick()).paid, 1)
    for (const note of deposited) assert.ok(await proxy.chain.nullifier(note.nf), 'spent on chain: the binary\'s nullifier is the chain\'s')
    assert.equal(proxy.balance(home, 'rune') - before, 40n * RUNE, 'the home is paid both notes whole')
    // Kept to its expiry, then gone.
    proxy.advance(1)
    assert.equal((await realNode.node.driver!.tick()).done, 0)
    proxy.advance(300)
    await realNode.node.monitor.refresh()
    assert.equal((await realNode.node.driver!.tick()).done, 1)
    assert.deepEqual(readdirSync(join(realDir, 'packages')), [])
  } finally {
    await realNode?.close()
    rmSync(realDir, { recursive: true, force: true })
  }
})

test('with the real hops-vault, Bunker-K: a pending SLOW request is ended by the binary\'s exit to home and a released one in the queue is redirected home with its destination proof; both pass the node\'s relay and the proxy', { skip: realHopsVaultSkip() }, async () => {
  const realDir = mkdtempSync(join(tmpdir(), 'hops-drive-real-bunker-'))
  let realNode: TestNode | undefined
  try {
    const home = address(475)
    const thief = address(476)
    const vaultOwner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 78), d: Buffer.alloc(32, 79), home, slowClass: 3 })
    const realProver = createDriveProver({ path: real!, runtimeDir: join(realDir, 'runtime'), proverKind: 'mock', deployment: {
      chainIdAtInstantiation: proxy.deployment.chainId, chainId: proxy.deployment.chainId, proxy: proxy.deployment.proxy, prefix: 'thor', deploymentId: toHex(proxy.deployment.deploymentId), maxExpiryDelta: 3_600 } })
    await realProver.check()
    const realKeys = loadDriveKeys(join(realDir, 'keys'))
    realNode = await startTestNode(proxy, { seed: 84, limits, drive: { keys: realKeys, prover: realProver, runtimeDir: join(realDir, 'runtime'), dir: join(realDir, 'packages') } })
    // Two notes: 20 RUNE, and 60 RUNE (above the instant lane's 50, so its payout is queued).
    const [small, large] = await depositThrough(proxy, realNode.base, depositor, [vaultOwner.deposit(0, 'rune', 20n * RUNE), vaultOwner.deposit(1, 'rune', 60n * RUNE)])
    proxy.writeHeader(toHex(Buffer.alloc(32, 80)), { g: vaultOwner.g, v: vaultOwner.veto.publicKey, rules: vaultOwner.rules, hd: vaultOwner.hd, rd: vaultOwner.rd })
    proxy.advance(1)
    await realNode.node.monitor.refresh()
    const keysOf = { sk: vaultOwner.sk, rk: vaultOwner.rk, hsalt: vaultOwner.hsalt, g: vaultOwner.g, v: vaultOwner.veto.publicKey, rules: vaultOwner.rules }
    let taken = false
    for (const form of ['escrow', 'plain'] as const) {
      const envelope = { v: 1, package: testDriverPackage(proxy.deployment.deploymentId, home, form, undefined, keysOf).line, plan: [{ slot_k: 0, not_before_height: proxy.height + 2_000 }, { slot_k: 1, not_before_height: proxy.height + 2_000 }],
        expires_height: proxy.height + 3_000 }
      taken = taken || (await post(realNode.base, '/drive', { v: 1, sealed: sealToDriveKey(realKeys.current.publicKey, Buffer.from(JSON.stringify(envelope))).toString('base64') })).status === 202
    }
    assert.ok(taken)
    // A holder of the package files SLOW requests to its own address (the spend key is all that takes). The first is released into the payout queue
    // before anyone looks; the second is still pending when the proxy enters Bunker-K.
    const slowRequest = async (note: ReturnType<typeof vaultOwner.deposit>) => {
      const change = vaultOwner.change(note.nf, undefined, 'rune', 0n)
      const built = withMockProof({ slow_request: {
        nullifier: toHex(note.nf), root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), recipient: thief, denom: 'rune', amount: note.amount.toString(),
        v: toHex(vaultOwner.veto.publicKey), slow_class: 3, hd: toHex(vaultOwner.hd), relayer: realNode!.operator, fee_authorization: null, expiry_height: proxy.height + 100,
      } }, chainContextOf(proxy))
      const answer = await post(realNode!.base, '/relay', { msgs: [built.message] })
      assert.equal(answer.body.status, 'submitted', JSON.stringify(answer.body))
    }
    await slowRequest(large)
    proxy.advance(300)
    await realNode.node.monitor.refresh()
    assert.equal((await post(realNode.base, '/relay', { msgs: [{ slow_release: { nullifier: toHex(large.nf) } }] })).body.status, 'submitted')
    const item = proxy.state.queue.find(entry => entry.recipient === thief)
    assert.ok(item && 'slow' in item.source, 'the released request waits in the queue, on its way to the holder\'s address')
    await slowRequest(small)
    proxy.setMode({ bunkerK: true })
    proxy.advance(1)
    await realNode.node.monitor.refresh()
    const before = { home: proxy.balance(home, 'rune'), thief: proxy.balance(thief, 'rune'), txs: proxy.state.txs.length }
    // One look: the binary's `queue_redirect_home` with the destination proof, and its exit of the note with the pending request, each through the
    // node's relay (the message schema, the screen, the dry run) and the proxy's own checks.
    const tick = await realNode.node.driver!.tick()
    assert.deepEqual([tick.outcome, tick.looked, tick.paid], ['ran', 1, 1])
    assert.deepEqual([item!.recipient, item!.redirected_home], [home, true], 'the queued payout pays home now')
    assert.ok(await proxy.chain.nullifier(small.nf), 'the note with the pending request is spent')
    assert.equal(proxy.balance(home, 'rune') - before.home, 20n * RUNE, 'by the exit, whole, to its home')
    assert.equal(proxy.balance(thief, 'rune'), before.thief)
    const variants = proxy.state.txs.slice(before.txs).map(tx => tx.messages.map(message => Object.keys(message.msg as Record<string, unknown>)[0]))
    assert.deepEqual(variants, [['queue_redirect_home'], ['exit_lock', 'exit_reveal']])
    const redirect = (proxy.state.txs[before.txs].messages[0].msg as Record<string, Record<string, unknown>>).queue_redirect_home
    assert.ok(redirect.proof, 'the redirect carries the destination proof Bunker-K asks for')
    assert.ok(proxy.state.events.some(event => event.action === 'hops_exit'))
    // Nothing else is sent while the mode lasts, and nothing of it is in the log but the redirect's one line.
    proxy.advance(30)
    await realNode.node.monitor.refresh()
    assert.equal((await realNode.node.driver!.tick()).paid, 0)
    assert.equal(proxy.state.txs.length, before.txs + 2)
    assert.ok(!realNode.log.join('\n').includes(home) && !realNode.log.join('\n').includes(thief))
  } finally {
    proxy.setMode({ bunkerK: false })
    await realNode?.close()
    rmSync(realDir, { recursive: true, force: true })
  }
})

test('with the real hops-vault: a note above 80 % of the watch threshold leaves in parts (driver pay --amount), the rest found from the package alone and paid at once', { skip: realHopsVaultSkip() }, async () => {
  const realDir = mkdtempSync(join(tmpdir(), 'hops-drive-real-parts-'))
  let realNode: TestNode | undefined
  try {
    const home = address(477)
    const vaultOwner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 81), d: Buffer.alloc(32, 82), home, slowClass: 3 })
    const realProver = createDriveProver({ path: real!, runtimeDir: join(realDir, 'runtime'), proverKind: 'mock', deployment: {
      chainIdAtInstantiation: proxy.deployment.chainId, chainId: proxy.deployment.chainId, proxy: proxy.deployment.proxy, prefix: 'thor', deploymentId: toHex(proxy.deployment.deploymentId), maxExpiryDelta: 3_600 } })
    await realProver.check()
    const realKeys = loadDriveKeys(join(realDir, 'keys'))
    realNode = await startTestNode(proxy, { seed: 85, limits, drive: { keys: realKeys, prover: realProver, runtimeDir: join(realDir, 'runtime'), dir: join(realDir, 'packages') } })
    // The watch threshold is 80 RUNE: one payment carries 64 at most. A note of 70.
    const [note] = await depositThrough(proxy, realNode.base, depositor, [vaultOwner.deposit(0, 'rune', 70n * RUNE)])
    proxy.writeHeader(toHex(Buffer.alloc(32, 83)), { g: vaultOwner.g, v: vaultOwner.veto.publicKey, rules: vaultOwner.rules, hd: vaultOwner.hd, rd: vaultOwner.rd })
    proxy.advance(1)
    await realNode.node.monitor.refresh()
    const keysOf = { sk: vaultOwner.sk, rk: vaultOwner.rk, hsalt: vaultOwner.hsalt, g: vaultOwner.g, v: vaultOwner.veto.publicKey, rules: vaultOwner.rules }
    let taken = false
    for (const form of ['escrow', 'plain'] as const) {
      const envelope = { v: 1, package: testDriverPackage(proxy.deployment.deploymentId, home, form, undefined, keysOf).line, plan: [], expires_height: proxy.height + 300 }
      taken = taken || (await post(realNode.base, '/drive', { v: 1, sealed: sealToDriveKey(realKeys.current.publicKey, Buffer.from(JSON.stringify(envelope))).toString('base64') })).status === 202
    }
    assert.ok(taken)
    const before = { home: proxy.balance(home, 'rune'), txs: proxy.state.txs.length }
    assert.equal((await realNode.node.driver!.tick()).paid, 1)
    assert.ok(await proxy.chain.nullifier(note.nf), 'the note is spent by its first part')
    const withdrawOf = (index: number) => (proxy.state.txs[before.txs + index].messages[1].msg as Record<string, Record<string, unknown>>).withdraw
    assert.deepEqual([withdrawOf(0).amount, withdrawOf(0).recipient, withdrawOf(0).home_only], [(64n * RUNE).toString(), home, true])
    // 64 RUNE is above the instant lane: queued for the home (a payout on its way home is nothing to redirect).
    assert.ok(proxy.state.queue.some(item => item.recipient === home && item.amount === 64n * RUNE))
    // The rest, 6 RUNE, is the change note: the binary finds it from the package alone, and it is paid at the next look.
    proxy.advance(1)
    await realNode.node.monitor.refresh()
    assert.equal((await realNode.node.driver!.tick()).paid, 1)
    assert.deepEqual([withdrawOf(1).amount, withdrawOf(1).recipient], [(6n * RUNE).toString(), home])
    assert.equal(proxy.balance(home, 'rune') - before.home, 6n * RUNE)
    assert.equal(proxy.state.txs.length, before.txs + 2)
    proxy.advance(1)
    await realNode.node.monitor.refresh()
    assert.deepEqual(await realNode.node.driver!.tick(), { outcome: 'ran', looked: 1, paid: 0, swapped: 0, done: 0 })
  } finally {
    await realNode?.close()
    rmSync(realDir, { recursive: true, force: true })
  }
})
