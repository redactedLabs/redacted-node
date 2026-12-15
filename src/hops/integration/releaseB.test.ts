import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toBase64, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_128S } from '../primitives/slhdsa'
import { accountCreateDigest, accountCreateFundDigest } from '../protocol/signed'
import { CE } from '../primitives/ce'
import { H } from '../primitives/hash'
import { accountSaltOf, parseExecuteMsg } from '../protocol/messages'
import { checkCreationPop } from '../node/relay'
import { deploymentOf } from '../protocol/deployment'
import { fromHex } from '../primitives/bytes'
import { slhKeygenFromSeeds, slhSignDeterministic } from '../primitives/slhdsa'
import { loadVector } from '../testing/vectors'
import { createTestAccount, createTestOwner, testSign, withdrawMessage, withMockProof } from '../testing/client'
import { MockContractError } from '../testing/mockProxy'
import { address, chainContextOf, depositThrough, post, startMock, startTestNode, TestNode } from '../testing/harness'
import { HOLD_STATUS_KEY_FILE } from '../node/holds'

// Release B at the node (errata E-75): holds of up to 3,600 blocks (about 6 h) that survive a restart, and the safe key's proof
// of possession at account creation (finding 01 of Rujira's review), against the mock proxy of freeze 3 v2.10.

const RUNE = 100_000_000n
const CHECKSUM = '5f12dbaf8a15be44c99410ad3754278ce53aebaed01e4c55665e5065c8f5256c'
const proxy = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
const owner = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 31), d: Buffer.alloc(32, 32), home: address(80), rescue: address(81) })
const victim = createTestOwner(proxy.deployment, { S: Buffer.alloc(32, 33), d: Buffer.alloc(32, 34), home: address(82), rescue: address(83) })
const depositor = address(84)
const holdDir = mkdtempSync(join(tmpdir(), 'hops-release-b-holds-'))
let node: TestNode
let notes: ReturnType<typeof owner.deposit>[]

test.before(async () => {
  proxy.fund(depositor, 'rune', 10_000n * RUNE)
  node = await startTestNode(proxy, { seed: 41 })
  notes = await depositThrough(proxy, node.base, depositor, [0, 1, 2].map(counter => owner.deposit(counter, 'rune', 20n * RUNE)))
})
test.after(async () => {
  await node?.close()
  rmSync(holdDir, { recursive: true, force: true })
})

const held = (index: number, recipient: string, expiry: number, relayer = node.operator) =>
  withMockProof(withdrawMessage(owner, proxy, notes[index], { recipient, amount: 1n * RUNE, relayer, expiry }).message, chainContextOf(proxy))

test('E-75: a node holds a proof for more than 600 blocks, keeps it across its own restart and submits it before its expiry; one whose window closed while the node was down is never sent', async () => {
  assert.equal((await proxy.chain.config()).maxExpiryDelta, 3_600, 'the mock proxy as launched: max_expiry_delta 3,600')
  // A node with a hold directory (as the service runs): it relays, stops and starts again with the same directory.
  let holder = await startTestNode(proxy, { seed: 43, holdDir })
  try {
    const start = proxy.height
    const long = held(0, address(85), start + 3_600, holder.operator)
    const answer = await post(holder.base, '/relay', { msgs: [long.message], hold: { max_blocks: 3_600 } })
    assert.deepEqual([answer.status, answer.body.status], [200, 'held'], JSON.stringify(answer.body))
    assert.deepEqual([answer.body.submit_after, answer.body.submit_before], [start, start + 3_590])
    // A short hold too: its window closes while the node is down.
    const short = held(1, address(86), start + 3_600, holder.operator)
    const shortAnswer = await post(holder.base, '/relay', { msgs: [short.message], hold: { max_blocks: 20 } })
    assert.equal(shortAnswer.body.status, 'held')
    assert.equal(readdirSync(holdDir).filter(name => name.endsWith('.json')).length, 2, 'both on disk before the client heard `held`')
    // The node stops (nothing sent), 700 blocks pass, the same operator starts again with the same hold directory.
    await holder.close()
    proxy.advance(700)
    holder = await startTestNode(proxy, { seed: 43, holdDir, register: false })
    assert.equal(await holder.node.holds.restore(), 1)
    assert.equal(readdirSync(holdDir).filter(name => name.endsWith('.json')).length, 1, 'the closed window is dropped')
    let submittedAt: number | undefined
    while (submittedAt === undefined && proxy.height <= start + 3_590) {
      if (await holder.node.holds.tick()) submittedAt = proxy.height
      else proxy.advance(10)
    }
    assert.ok(submittedAt !== undefined && submittedAt > start + 600 && submittedAt <= start + 3_591, `${start} ${submittedAt}`)
    assert.equal(proxy.balance(address(85), 'rune'), 1n * RUNE)
    assert.equal(proxy.balance(address(86), 'rune'), 0n, 'the closed hold was never sent')
    // Nothing of a hold is left; the node's status key (FU-N12) is no hold.
    assert.deepEqual(readdirSync(holdDir).filter(name => name !== HOLD_STATUS_KEY_FILE), [])
  } finally {
    await holder.close()
  }
})

test('E-75: past its expiry a message is refused (the node at relay time, the proxy on chain); beyond 3,600 blocks ahead too', async () => {
  const now = proxy.height
  const late = held(2, address(87), now + 3_601)
  const ahead = await post(node.base, '/relay', { msgs: [late.message] })
  assert.deepEqual([ahead.status, ahead.body.code], [409, 'EXPIRED'])
  const soon = held(2, address(87), now + 50)
  proxy.advance(60)
  const expired = await post(node.base, '/relay', { msgs: [soon.message] })
  assert.deepEqual([expired.status, expired.body.code], [409, 'EXPIRED'])
  const { proof: _proof, ...withoutProof } = soon.message.withdraw as Record<string, unknown>
  assert.throws(() => proxy.execute(node.relayer, [{ withdraw: withoutProof }], []), (error: unknown) => error instanceof MockContractError && error.code === 'Expired')
})

test('E-75 (finding 01): a creation under another\'s safe key is refused by the node before any gas, and by the proxy; the owner\'s own creation relays', async () => {
  const mine = createTestAccount(proxy.deployment, owner, 7, CHECKSUM)
  const theirs = createTestAccount(proxy.deployment, victim, 0, CHECKSUM)
  // The squatter: the victim's safe_vk under the squatter's full key and destination, signed with the squatter's own safe key
  // (the victim's secret is not his) and, second try, with no valid signature at all.
  const squatParams = { ...mine.params, safe_vk: theirs.params.safe_vk }
  delete (squatParams as Record<string, unknown>).pop_safe
  const salt = accountSaltOf(proxy.deployment.deploymentId, squatParams)
  const { instantiate2Address } = await import('@cosmjs/cosmwasm-stargate')
  const squatAddress = instantiate2Address(Buffer.from(CHECKSUM, 'hex'), proxy.deployment.proxy, salt, 'thor')
  const forged = toBase64(testSign(mine.safe, accountCreateDigest(proxy.deployment, squatAddress, salt)))
  const before = proxy.state.txs.length
  for (const pop of [forged, mine.params.pop_safe, toBase64(new Uint8Array(SLH_DSA_SHA2_128S.sigBytes))]) {
    const refused = await post(node.base, '/relay', { msgs: [{ create_account: { params: { ...squatParams, pop_safe: pop } } }] })
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [400, 'INVALID_SIGNATURE', 'pop_safe'], JSON.stringify(refused.body))
  }
  assert.equal(proxy.state.txs.length, before, 'nothing sent')
  // Sent straight to the proxy (no node check): InvalidSignature, no account.
  assert.throws(() => proxy.execute(node.relayer, [{ create_account: { params: { ...squatParams, pop_safe: forged } } }], [{ denom: 'rune', amount: '1000000' }]),
    (error: unknown) => error instanceof MockContractError && error.code === 'InvalidSignature')
  // Without pop_safe the node's schema refuses it (freeze 3 v2.10: required).
  const missing = await post(node.base, '/relay', { msgs: [{ create_account: { params: squatParams } }] })
  assert.deepEqual([missing.status, missing.body.code], [400, 'INVALID_MESSAGE'])
  // A proof of possession for another deployment (the prefix binds it) is refused too.
  const otherDeployment = { ...proxy.deployment, chainId: 'other-chain-1' }
  const replayed = toBase64(testSign(mine.safe, accountCreateDigest(otherDeployment, mine.address, accountSaltOf(proxy.deployment.deploymentId, mine.params))))
  const cross = await post(node.base, '/relay', { msgs: [{ create_account: { params: { ...mine.params, pop_safe: replayed } } }] })
  assert.equal(cross.body.code, 'INVALID_SIGNATURE')
  // The owner's own creation, and the victim's own, relay and create exactly their accounts.
  for (const account of [mine, theirs]) {
    const created = await post(node.base, '/relay', { msgs: [{ create_account: { params: account.params } }] })
    assert.deepEqual([created.status, created.body.status], [200, 'submitted'], JSON.stringify(created.body))
  }
  assert.equal(toHex((await proxy.chain.account(theirs.address))!.safeVk), theirs.params.safe_vk)
  assert.equal(toHex((await proxy.chain.account(mine.address))!.safeVk), mine.params.safe_vk)
})

test('E-77 (2), row 26f: a fund with create carries a proof over its nullifiers: the node and the proxy take that one, and refuse a proof of row 26 in a fund, of row 26f in a create_account, and of other notes', async () => {
  const [input, other] = await depositThrough(proxy, node.base, depositor, [10, 11].map(counter => owner.deposit(counter, 'rune', 20n * RUNE)))
  const account = createTestAccount(proxy.deployment, owner, 8, CHECKSUM)
  const change = owner.change(input.nf, undefined, 'rune', 19n * RUNE)
  const fund = (create: Record<string, unknown>) => withMockProof({ fund: {
    nullifiers: [toHex(input.nf)], root: proxy.state.roots[proxy.state.roots.length - 1], cm_out: toHex(change.cm), hc: toHex(owner.hc(input.nf)),
    account: account.address, denom: 'rune', amount: (1n * RUNE).toString(), create, relayer: node.operator, expiry_height: proxy.height + 100,
  } }, chainContextOf(proxy))
  const before = proxy.state.txs.length
  for (const params of [account.params, account.fundParams([other.nf])]) {
    const refused = await post(node.base, '/relay', { msgs: [fund(params).message] })
    assert.deepEqual([refused.status, refused.body.code, refused.body.kind], [400, 'INVALID_SIGNATURE', 'pop_safe'], JSON.stringify(refused.body))
    const held = await post(node.base, '/relay', { msgs: [fund(params).message], hold: { max_blocks: 50 } })
    assert.deepEqual([held.status, held.body.code], [400, 'INVALID_SIGNATURE'], 'with a hold too, before anything is held')
  }
  assert.equal(proxy.state.txs.length, before, 'nothing sent')
  // Sent straight to the proxy (no node check): InvalidSignature.
  await assert.rejects(proxy.submitterFor(node.relayer).submit(fund(account.params).tx(proxy), { funds: [{ denom: 'rune', amount: '1000000' }] }),
    (error: { log?: string }) => error.log?.includes('InvalidSignature') === true)
  // Row 26f in a create_account: refused the same way.
  const crossed = await post(node.base, '/relay', { msgs: [{ create_account: { params: account.fundParams([input.nf]) } }] })
  assert.deepEqual([crossed.status, crossed.body.code, crossed.body.kind], [400, 'INVALID_SIGNATURE', 'pop_safe'], JSON.stringify(crossed.body))
  // The owner's own: submitted, and the account exists with the money.
  const landed = await post(node.base, '/relay', { msgs: [fund(account.fundParams([input.nf])).message] })
  assert.deepEqual([landed.status, landed.body.status], [200, 'submitted'], JSON.stringify(landed.body))
  assert.ok(proxy.state.accounts.has(account.address))
  assert.equal(proxy.balance(account.address, 'rune'), 1n * RUNE)
})

test('E-77 (2), row 26f: the vector proofs of the release (a real client\'s signatures) at the node\'s check', () => {
  const keys = loadVector('keys.json')
  const accounts = loadVector('accounts.json')
  const vector = loadVector('signatures.json').account_create
  const deployment = deploymentOf(keys.chain_id, keys.proxy)
  const unsigned = { full_vk: accounts.full_key.vk, safe_vk: accounts.safe_key.vk, slot_root: accounts.slot_root, slot_count: accounts.slot_count,
    dest_commit: accounts.dest_commit, policy: null, loosen_delay: accounts.loosen_delay }
  const salt = accountSaltOf(deployment.deploymentId, unsigned)
  const safe = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, fromHex(accounts.safe_key.sk_seed + accounts.safe_key.sk_prf + accounts.safe_key.pk_seed))
  const row26 = toBase64(slhSignDeterministic(SLH_DSA_SHA2_128S, accountCreateDigest(deployment, vector.account, salt), safe.secretKey))
  const row26f = toBase64(slhSignDeterministic(SLH_DSA_SHA2_128S, accountCreateFundDigest(deployment, vector.account, salt, vector.fund.nullifiers.map(fromHex)), safe.secretKey))
  const config = { accountCodeChecksum: fromHex(accounts.account_code_checksum) }
  const fund = (pop: string) => parseExecuteMsg({ fund: { nullifiers: vector.fund.nullifiers, root: '22'.repeat(32), cm_out: '33'.repeat(32), hc: '44'.repeat(32), account: vector.account,
    denom: 'rune', amount: '1', create: { ...unsigned, pop_safe: pop }, relayer: null, expiry_height: 5 } })
  const create = (pop: string) => parseExecuteMsg({ create_account: { params: { ...unsigned, pop_safe: pop } } })
  const refused = (error: unknown) => (error as { answer?: { status?: number; body?: { kind?: string } } }).answer?.body?.kind === 'pop_safe'
  checkCreationPop(deployment, config, fund(row26f))
  checkCreationPop(deployment, config, create(row26))
  assert.throws(() => checkCreationPop(deployment, config, fund(row26)), refused)
  assert.throws(() => checkCreationPop(deployment, config, create(row26f)), refused)
})

test('proxy-5: the mock proxy\'s root window is the release\'s, 32,768 roots (errata E-75 (1)): a root older than the old 2,048 still proves, and the config says so', async () => {
  assert.equal(((await proxy.query(proxy.proxy, { config: {} })) as { root_history_size: number }).root_history_size, 32_768)
  const fresh = startMock({ instantMax: 50n * RUNE, watchThreshold: 80n * RUNE })
  const first = fresh.state.roots[0]
  assert.equal(await fresh.chain.isKnownRoot(Buffer.from(first, 'hex')), true)
  for (let index = 0; index < 2_100; index++) fresh.state.roots.push(index.toString(16).padStart(64, 'a'))
  assert.equal(await fresh.chain.isKnownRoot(Buffer.from(first, 'hex')), true, 'still in the window')
  for (let index = 0; index < 32_768; index++) fresh.state.roots.push(index.toString(16).padStart(64, 'b'))
  assert.equal(await fresh.chain.isKnownRoot(Buffer.from(first, 'hex')), false, 'past the window')
})

test('row 26 digest vector (hops-proxy tests/e75_safe_key_pop.rs, vault-core tests/e75_pop_safe.rs): the node signs and checks the same digest', () => {
  const digest = accountCreateDigest({ deploymentId: new Uint8Array(32).fill(0x11), chainId: 'thorchain-1', proxy: 'thor1proxy' }, 'thor1account', new Uint8Array(32).fill(0x22))
  assert.equal(toHex(digest), 'c287a3ee59a845d50306e7df7e7e866c7545a2ede9f952f12c582c7ecc9f3e89')
  // Its domain tag is its own (not another row's).
  assert.notEqual(toHex(H('hops/v1/sig/account-return', new CE().b32(new Uint8Array(32).fill(0x11)).str('thorchain-1').str('thor1proxy').str('thor1account').b32(new Uint8Array(32).fill(0x22)))), toHex(digest))
})
