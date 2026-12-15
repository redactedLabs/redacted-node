import assert = require('node:assert/strict')
import test = require('node:test')
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fromBech32 } from '@cosmjs/encoding'
import { instantiate2Address } from '@cosmjs/cosmwasm-stargate'

import { fromHex, toHex } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { addr32, C, C_TAGS, denom32, deploymentId, Domain, domainIv, H, kdf, SPEC_DOMAIN_IVS, tagBlock } from '../primitives/hash'
import { compress, SHA256_IV, stateBytes } from '../primitives/sha256c'
import { SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhKeygenFromSeeds, slhSignDeterministic, slhVerify } from '../primitives/slhdsa'
import { attestRootDigest, attestTree, depositLeaf, inlineAttestation, ownFundsLeaf, ownReturnAdmitLeaf, screenedReturnLeaf, parseNodeAttestation, verifyNodeAttestation } from './attestation'
import { Deployment, deploymentOf } from './deployment'
import {
  changeKeyOf, commitmentOf, homeClaim, homeDigest, innerOf, nullifierKeyOf, nullifierOf, ownerPk, rescueDigest, rhoChange, rhoDeposit, rhoSlot, rulesValid,
  rulesWord, STMT_FAST1, STMT_FAST2, STMT_SLOW1, valueField, ZERO32,
} from './notes'
import { accountSaltOf, parseExecuteMsg, zkStatementOf } from './messages'
import { ACTION_FUND, ACTION_SLOW, ACTION_WITHDRAW, ctxDigest, fundPayload, mergePayload, slowPayload, withdrawPayload } from './proofs'
import {
  accountCallDigest, accountCreateDigest, accountCreateFundDigest, accountReturnDigest, CONSENT_KIND_FUND, CONSENT_KIND_SLOW, fundConsentDigest, agentExecDigest, canonicalCalls, encodePolicy, govCosignDigest, heartbeatDigest, KEY_FULL, KEY_SAFE,
  nodeOpDigest, OP_KIND, Policy, policyDigest, policyDigestOf, policyOps, setPayoutPayload, standingOrderDigest, vetoDigest,
} from './signed'
import { fullTreeLevels, IncrementalTree, pathFromLevels, rootFromPath, SLOT_DEPTH, TREE_DEPTH, zeroNodes } from './trees'
import { loadVector, VECTOR_DIR, vectorFiles } from '../testing/vectors'

const hex = fromHex
const primitives = loadVector('primitives.json')
const keys = loadVector('keys.json')
const notes = loadVector('notes.json')
const tree = loadVector('tree.json')
const spend = loadVector('spend.json')
const accounts = loadVector('accounts.json')
const attestation = loadVector('attestation.json')
const signatures = loadVector('signatures.json')
const deployment: Deployment = deploymentOf(keys.chain_id, keys.proxy)

test('vectors: every copied file is the one the spec manifest names (SHA-256)', () => {
  for (const name of ['primitives.json', 'keys.json', 'notes.json', 'tree.json', 'spend.json', 'accounts.json', 'attestation.json', 'signatures.json']) {
    assert.ok(vectorFiles().includes(name), name)
    assert.doesNotThrow(() => loadVector(name), name)
  }
  // When the bunker checkout sits next to this repository, the copies equal the published files. Errata E-116 (5): until `bunker/` takes the
  // regenerated set with the errata copy, `HOPS_SPEC_VECTORS` names it (hops-final reports/final-audit-2026-11-18/g7-review3-contract/
  // bunker-spec-vectors), as vault-core's freshness test reads it.
  const published = join(process.env.HOPS_SPEC_VECTORS ?? join(VECTOR_DIR, '..', '..', '..', 'bunker', 'spec-vectors'), 'MANIFEST.json')
  if (existsSync(published)) assert.deepEqual(JSON.parse(readFileSync(published, 'utf8')).files, JSON.parse(readFileSync(join(VECTOR_DIR, 'MANIFEST.json'), 'utf8')).files)
})

test('primitives.json: SHA-256 IV, the compression KAT, the 26 tag blocks and domain IVs (E-22 C_nn, E-23 C_ck), C examples', () => {
  assert.deepEqual(Array.from(SHA256_IV).map(word => word.toString(16).padStart(8, '0')), primitives.sha256_iv)
  assert.equal(toHex(stateBytes(compress(SHA256_IV, hex(primitives.compress_example.block)))), primitives.compress_example.out)
  assert.deepEqual(Object.keys(C_TAGS).sort(), Object.keys(primitives.c_tags).sort())
  assert.equal(Object.keys(C_TAGS).length, 26)
  assert.deepEqual([C_TAGS.nn, C_TAGS.ck], ['hops/v1/c/nullifier-note', 'hops/v1/c/change-key'])
  for (const [name, tag] of Object.entries(primitives.c_tags) as Array<[Domain, string]>) {
    assert.equal(C_TAGS[name], tag)
    assert.equal(toHex(tagBlock(tag)), primitives.tag_blocks[name])
    assert.equal(toHex(stateBytes(domainIv(name))), primitives.domain_iv[name])
    assert.equal(SPEC_DOMAIN_IVS[name], primitives.domain_iv[name])
  }
  for (const example of primitives.c_examples) assert.equal(toHex(C(example.domain, hex(example.left), hex(example.right))), example.out)
})

test('primitives.json: CE, addr32, denom32, deployment_id, HKDF-SHA-512', () => {
  const ce = new CE().u8(1).u16(2).u32(3).u64(4).u128(5n).b32(hex(primitives.c_examples[0].left)).bytes(Buffer.from('ab')).str('rune')
  assert.equal(toHex(ce.finish()), primitives.ce_example.encoding)
  assert.equal(toHex(addr32(primitives.h_examples.addr32.address)), primitives.h_examples.addr32.out)
  assert.equal(toHex(denom32(primitives.h_examples.denom32.denom)), primitives.h_examples.denom32.out)
  assert.equal(toHex(deploymentId(primitives.h_examples.deployment_id.chain_id, primitives.h_examples.deployment_id.proxy)), primitives.h_examples.deployment_id.out)
  const example = primitives.hkdf_sha512_example
  assert.equal(toHex(kdf(hex(example.ikm), example.info, example.length, hex(example.salt))), example.okm)
})

test('keys.json: the key schedule, the Two-Key Note key tree and the header', () => {
  const dep = deployment.deploymentId
  assert.equal(toHex(dep), keys.deployment_id)
  const S = hex(keys.S)
  const d = hex(keys.d)
  const sk = kdf(S, 'hops/v1/kdf/spend', 32, dep)
  assert.equal(toHex(sk), keys.kdf.sk)
  assert.equal(toHex(kdf(S, 'hops/v1/kdf/rho', 32, dep)), keys.kdf.rk)
  const hsalt = kdf(S, 'hops/v1/kdf/dest-salt', 32, dep)
  assert.equal(toHex(hsalt), keys.kdf.hsalt)
  const a = C('a', sk, ZERO32)
  assert.equal(toHex(a), keys.in_circuit.a)
  // Errata G-5: nk from a.
  assert.equal(toHex(nullifierKeyOf(a)), keys.in_circuit.nk)
  assert.notEqual(toHex(C('nk', sk, ZERO32)), keys.in_circuit.nk)
  // Errata E-23: the change key from sk; the view key carries it (an exit reveals a and nk, never ck).
  assert.equal(toHex(changeKeyOf(sk)), keys.in_circuit.ck)
  assert.equal(keys.view_key.ck, keys.in_circuit.ck)
  const lsalt = C('ls', sk, ZERO32)
  assert.equal(toHex(lsalt), keys.in_circuit.lsalt)
  const g = C('g', d, ZERO32)
  assert.equal(toHex(g), keys.in_circuit.g)
  const vetoSeeds = kdf(d, 'hops/v1/kdf/veto', 48, dep)
  assert.equal(toHex(vetoSeeds), keys.veto_key.sk_seed + keys.veto_key.sk_prf + keys.veto_key.pk_seed)
  const V = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, vetoSeeds).publicKey
  assert.equal(toHex(V), keys.veto_key.V)
  assert.equal(toHex(addr32(keys.home)), keys.home32)
  assert.equal(toHex(addr32(keys.rescue)), keys.rescue32)
  const hd = homeDigest(keys.home, hsalt)
  const rd = rescueDigest(keys.rescue, hsalt)
  assert.equal(toHex(hd), keys.Hd)
  assert.equal(toHex(rd), keys.Rd)
  assert.equal(toHex(rescueDigest(undefined, hsalt)), keys.Rd_if_rescue_unset)
  const rules = rulesWord(keys.slow_class)
  assert.equal(toHex(rules), keys.rules)
  assert.ok(rulesValid(rules))
  assert.equal(toHex(C('dst', hd, rd)), keys.Dst)
  assert.equal(toHex(C('r', V, rules)), keys.R)
  assert.equal(toHex(C('w', hex(keys.Dst), hex(keys.R))), keys.W)
  assert.equal(toHex(C('q', g, hex(keys.W))), keys.Q)
  assert.equal(toHex(ownerPk({ a, g, v: V, rules, hd, rd })), keys.pk)
  assert.equal(toHex(C('hl', addr32(keys.home), lsalt)), keys.Hl)
  const tau = kdf(S, 'hops/v1/kdf/header-tag', 32, dep, 0)
  const salt = kdf(S, 'hops/v1/kdf/header-salt', 32, dep, 0)
  assert.equal(toHex(tau), keys.header.tau)
  assert.equal(toHex(salt), keys.header.salt)
  assert.equal(toHex(Buffer.concat([g, V, rules, hd, rd])), keys.header.bytes)
  const commitment = H('hops/v1/header-commit', new CE().b32(tau).b32(g).b32(V).b32(rules).b32(hd).b32(rd).b32(salt))
  assert.equal(toHex(commitment), keys.header.commitment)
})

test('notes.json: deposits (rho with the header generation, E-7; inner, val, cm, nf over the note, E-22) and the four change notes (E-23)', () => {
  const rk = hex(keys.kdf.rk)
  const nk = hex(keys.in_circuit.nk)
  const ck = hex(keys.in_circuit.ck)
  assert.equal(notes.nullifier, 'C_nf(nk || C_nn(rho || cm)) (errata E-22)')
  const pk = hex(keys.pk)
  assert.equal(toHex(denom32(notes.denom)), notes.denom32)
  for (const deposit of notes.deposits) {
    // E-7: u32(header_generation) ‖ u32(device_id) ‖ u64(counter).
    assert.equal(deposit.header_generation, 0)
    const rho = rhoDeposit(rk, deposit.header_generation, deposit.device_id, deposit.counter)
    assert.equal(toHex(rho), deposit.rho)
    const inner = innerOf(pk, rho)
    assert.equal(toHex(inner), deposit.inner)
    const val = valueField(hex(notes.denom32), BigInt(deposit.amount))
    assert.equal(toHex(val), deposit.val)
    assert.equal(toHex(commitmentOf(inner, val)), deposit.cm)
    assert.equal(toHex(nullifierOf(nk, rho, hex(deposit.cm))), deposit.nf)
    // E-22: the nullifier binds the note; another cm under the same rho is another nullifier.
    assert.notEqual(toHex(nullifierOf(nk, rho, hex(notes.deposits[(notes.deposits.indexOf(deposit) + 1) % notes.deposits.length].cm))), deposit.nf)
    assert.equal(tree.leaves_in_order[deposit.leaf_index], deposit.cm)
  }
  for (const child of notes.children) {
    // E-23: no statement id; FAST2 chains both nullifiers.
    const rho = child.parent_nf_a ? rhoChange(ck, hex(child.parent_nf_a), hex(child.parent_nf_b)) : rhoChange(ck, hex(child.parent_nf))
    assert.equal(toHex(rho), child.rho)
    const cm = commitmentOf(innerOf(pk, rho), valueField(hex(notes.denom32), BigInt(child.amount)))
    assert.equal(toHex(cm), child.cm)
    assert.equal(toHex(nullifierOf(nk, rho, cm)), child.nf)
  }
  assert.deepEqual(notes.children.map((child: { stmt: string }) => child.stmt), ['FAST1', 'FAST1', 'FAST2', 'SLOW1'])
})

test('tree.json: zero nodes, every root after an insert, append_batch, and the spend vectors\' paths', () => {
  assert.deepEqual(zeroNodes('node', TREE_DEPTH).map(toHex), tree.zero_nodes)
  const incremental = new IncrementalTree()
  assert.equal(toHex(incremental.root), tree.empty_root)
  assert.equal(tree.roots_after_each_insert[0].root, tree.empty_root)
  tree.leaves_in_order.forEach((leaf: string, index: number) => {
    incremental.append(hex(leaf))
    assert.equal(toHex(incremental.root), tree.roots_after_each_insert[index + 1].root)
  })
  assert.equal(toHex(incremental.root), tree.append_batch_check.final_root)
  // FAST1's witness path proves leaf 3 against the root after six leaves.
  const fast1 = spend.fast1_withdraw
  assert.equal(toHex(rootFromPath('node', hex(fast1.intermediate.cm), fast1.witness.leaf_index, fast1.witness.path.map(hex))), fast1.public.root)
})

test('accounts.json: account keys, destination commitment, slots, slot root and path, salt and address', () => {
  const dep = deployment.deploymentId
  const S = hex(keys.S)
  const d = hex(keys.d)
  const fullSeeds = kdf(Buffer.concat([S, d]), 'hops/v1/kdf/account-full', 48, dep, 0)
  assert.equal(toHex(fullSeeds), accounts.full_key.sk_seed + accounts.full_key.sk_prf + accounts.full_key.pk_seed)
  assert.equal(toHex(slhKeygenFromSeeds(SLH_DSA_SHA2_128S, fullSeeds).publicKey), accounts.full_key.vk)
  const safeSeeds = kdf(S, 'hops/v1/kdf/account-safe', 48, dep, 0)
  assert.equal(toHex(slhKeygenFromSeeds(SLH_DSA_SHA2_128S, safeSeeds).publicKey), accounts.safe_key.vk)
  const destSalt = kdf(S, 'hops/v1/kdf/account-dest-salt', 32, dep, 0)
  assert.equal(toHex(destSalt), accounts.dest_salt)
  assert.equal(toHex(C('ad', hex(keys.Dst), destSalt)), accounts.dest_commit)
  const rk = hex(keys.kdf.rk)
  const pk = hex(keys.pk)
  const inners: Uint8Array[] = []
  for (let k = 0; k < 1024; k++) inners.push(innerOf(pk, rhoSlot(rk, 0, 0, k)))
  accounts.slot_rho.forEach((rho: string, k: number) => assert.equal(toHex(rhoSlot(rk, 0, 0, k)), rho))
  accounts.slot_inner.forEach((inner: string, k: number) => assert.equal(toHex(inners[k]), inner))
  const levels = fullTreeLevels('sn', inners, SLOT_DEPTH)
  assert.equal(toHex(levels[SLOT_DEPTH][0]), accounts.slot_root)
  assert.deepEqual(pathFromLevels(levels, 0).map(toHex), accounts.slot_path_k0)
  assert.equal(toHex(rootFromPath('sn', inners[0], 0, accounts.slot_path_k0.map(hex))), accounts.slot_root)
  const params = {
    full_vk: accounts.full_key.vk, safe_vk: accounts.safe_key.vk, slot_root: accounts.slot_root, slot_count: accounts.slot_count,
    dest_commit: accounts.dest_commit, policy: null, loosen_delay: accounts.loosen_delay,
  }
  const salt = accountSaltOf(dep, params)
  assert.equal(toHex(salt), accounts.instantiate2_salt)
  assert.equal(instantiate2Address(hex(accounts.account_code_checksum), keys.proxy, salt, 'thor'), accounts.account_address)
  assert.equal(fromBech32(accounts.account_address).data.length, 32)
  assert.equal(toHex(commitmentOf(inners[0], valueField(denom32('rune'), BigInt(accounts.return_k0.amount)))), accounts.return_k0.cm)
})

test('errata E-90: the own-return admission leaf is the proxy\'s vector (hops-proxy e90_admit_own_return.rs, vault-core e90_client.rs) and binds the entry', () => {
  const p = { deploymentId: new Uint8Array(32).fill(7), chainId: 'thorchain-1', proxy: 'thor1proxy' }
  const fields = { node: 'thor1node', account: 'thor1account', pendingId: 42, inner: new Uint8Array(32).fill(9), denom: 'rune', amount: 123_456_789n, expiryHeight: 1_000 }
  const leaf = ownReturnAdmitLeaf(p, fields)
  assert.equal(toHex(leaf), '7fd1ef281f41c3fac18101f3cc3710e5f29abddc74e32de267db615f6565b2b7')
  for (const other of [{ pendingId: 43 }, { amount: 123_456_788n }, { node: 'thor1node2' }, { expiryHeight: 1_001 }]) {
    assert.notEqual(toHex(ownReturnAdmitLeaf(p, { ...fields, ...other })), toHex(leaf), JSON.stringify(other, (_key, value) => typeof value === 'bigint' ? value.toString() : value))
  }
  const slots = [{ k: 0, inner: fields.inner, denom: 'rune', amount: fields.amount }]
  assert.notEqual(toHex(ownFundsLeaf(p, { node: 'thor1node', account: 'thor1account', accountNonce: 42, slotsUsed: null, slots, expiryHeight: 1_000 })), toHex(leaf))
  assert.notEqual(toHex(ownFundsLeaf(p, { node: 'thor1node', account: 'thor1account', accountNonce: 42, slotsUsed: 0, slots, expiryHeight: 1_000 })), toHex(leaf))
  assert.notEqual(toHex(screenedReturnLeaf(p, { node: 'thor1node', account: 'thor1account', accountNonce: 42, slotsUsed: null, slots, expiryHeight: 1_000 })), toHex(leaf))
  assert.notEqual(toHex(screenedReturnLeaf(p, { node: 'thor1node', account: 'thor1account', accountNonce: 42, slotsUsed: 0, slots, expiryHeight: 1_000 })), toHex(leaf))
})

test('attestation.json: the node key, the three typed leaves, the tree, a path and the signed root digest', () => {
  const dep = deployment.deploymentId
  const seeds = kdf(hex(attestation.attest_key.ikm), 'hops/v1/kdf/node-attest', 48, dep)
  assert.equal(toHex(seeds), attestation.attest_key.sk_seed + attestation.attest_key.sk_prf + attestation.attest_key.pk_seed)
  const keypair = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, seeds)
  assert.equal(toHex(keypair.publicKey), attestation.attest_key.attest_vk)
  const leaves = attestation.leaves.map((leaf: any) => leaf.type === 'deposit'
    ? depositLeaf(deployment, { node: attestation.node, depositor: leaf.depositor, denom: leaf.denom, amount: BigInt(leaf.amount),
      inner: hex(leaf.inner), expiryHeight: leaf.expiry_height, degraded: leaf.degraded === 1 })
    : ownFundsLeaf(deployment, { node: attestation.node, account: leaf.account, accountNonce: leaf.account_nonce, slotsUsed: leaf.slots_used, expiryHeight: leaf.expiry_height,
      slots: leaf.slots.map((slot: any) => ({ k: slot.k, inner: hex(slot.inner), denom: slot.denom, amount: BigInt(slot.amount) })) }))
  attestation.leaves.forEach((leaf: any, index: number) => assert.equal(toHex(leaves[index]), leaf.digest))
  // Errata E-108: the own-funds leaf binds u32(slots_used) right after the nonce (the vector's `slots_used`, 0). Release B's leaf over the
  // same fields, without it, is the vector before E-108 (test-vectors/hops/attestation.json of aa6447f, a7fdb2b1…01f9): a node on release B
  // still signs that one, and no leaf of one form is ever the other's.
  const own = attestation.leaves[1]
  assert.equal(own.type, 'own-funds-return')
  assert.equal(own.slots_used, 0)
  const ownFields = { node: attestation.node, account: own.account, accountNonce: own.account_nonce, expiryHeight: own.expiry_height,
    slots: own.slots.map((slot: any) => ({ k: slot.k, inner: hex(slot.inner), denom: slot.denom, amount: BigInt(slot.amount) })) }
  assert.equal(toHex(ownFundsLeaf(deployment, { ...ownFields, slotsUsed: 0 })), '88503eca33d860cc00a99fa03dff7da8833990cdef2e40d2468b2deaa5077ebd')
  assert.equal(toHex(ownFundsLeaf(deployment, { ...ownFields, slotsUsed: null })), 'a7fdb2b135abbaef6701518a4df12af38fe2e78afebe8e5db424ca901d0801f9')
  assert.notEqual(toHex(ownFundsLeaf(deployment, { ...ownFields, slotsUsed: 1 })), own.digest, 'another count is another leaf')
  assert.throws(() => ownFundsLeaf(deployment, { ...ownFields, slotsUsed: 2 ** 32 }), /slots_used/)
  // Pass 14 (errata E-52): the screened-return leaf, the own-funds leaf's fields under its own label. Errata E-116: with u32(slots_used) right
  // after the nonce (the vector's `slots_used`, 0). Release B's leaf over the same fields, without it, is the vector before E-116
  // (871724da…b6e6, the node's copy before this sync): a node on release B still signs that one.
  const screened = attestation.screened_return_leaf
  assert.deepEqual([screened.type, screened.spec, screened.slots_used], ['screened-return', 'errata E-52, E-116', 0])
  const screenedFields = { node: attestation.node, account: screened.account, accountNonce: screened.account_nonce, expiryHeight: screened.expiry_height,
    slots: screened.slots.map((slot: any) => ({ k: slot.k, inner: hex(slot.inner), denom: slot.denom, amount: BigInt(slot.amount) })) }
  assert.equal(toHex(screenedReturnLeaf(deployment, { ...screenedFields, slotsUsed: screened.slots_used })), screened.digest)
  assert.equal(screened.digest, '02d685fb2a3467993fd7a23f9fffef784885a9845e06f80fa673e7490b59a7db')
  assert.equal(toHex(screenedReturnLeaf(deployment, { ...screenedFields, slotsUsed: null })), '871724da558760cbfdddf6a1f243897c1193741dee6dc83364fee911de9cb6e6')
  assert.notEqual(toHex(screenedReturnLeaf(deployment, { ...screenedFields, slotsUsed: 1 })), screened.digest, 'another count is another leaf')
  assert.throws(() => screenedReturnLeaf(deployment, { ...screenedFields, slotsUsed: 2 ** 32 }), /slots_used/)
  // The two labels keep the leaves apart at every count and in either form.
  for (const slotsUsed of [null, 0, 1]) {
    assert.notEqual(toHex(screenedReturnLeaf(deployment, { ...screenedFields, slotsUsed })), toHex(ownFundsLeaf(deployment, { ...screenedFields, slotsUsed })))
  }
  const built = attestTree(leaves)
  assert.equal(built.count, attestation.count)
  assert.equal(built.depth, attestation.tree_depth)
  assert.equal(toHex(built.root), attestation.root)
  assert.deepEqual(built.paths[1].map(toHex), attestation.path_leaf1)
  const digest = attestRootDigest(deployment, attestation.node, attestation.issue_height, attestation.count, built.root)
  assert.equal(toHex(digest), attestation.signed_digest)
  // The leaf the own-funds return carries verifies against the inline root, as the contract checks it (§7.3).
  const signature = hex(attestation.signature)
  assert.equal(signature.length, attestation.signature_bytes)
  const json = inlineAttestation({ node: attestation.node, expiryHeight: attestation.leaves[1].expiry_height, root: built.root,
    issueHeight: attestation.issue_height, count: built.count, signature, leafIndex: 1, path: built.paths[1] })
  const parsed = parseNodeAttestation(JSON.parse(JSON.stringify(json)))!
  const view = {
    now: attestation.issue_height, nodeActive: (node: string) => node === attestation.node,
    attestVk: () => keypair.publicKey, registeredRoot: () => undefined,
  }
  assert.deepEqual(verifyNodeAttestation(deployment, parsed, leaves[1], view), { ok: true, count: 3 })
  assert.deepEqual(verifyNodeAttestation(deployment, parsed, leaves[0], view), { ok: false, error: 'InvalidAttestation' })
  assert.deepEqual(verifyNodeAttestation(deployment, parsed, leaves[1], { ...view, now: attestation.issue_height + 601 }),
    { ok: false, error: 'AttestationExpired' })
  assert.deepEqual(verifyNodeAttestation(deployment, parsed, leaves[1], { ...view, nodeActive: () => false }), { ok: false, error: 'AttestationNodeInactive' })
})

const policyExample = (): Policy => {
  const example = signatures.policy_example.policy
  return {
    send: example.send.map(([denom, capacity, refill]: string[]) => ({ denom, capacity, refill_per_block: refill })),
    trade: example.trade.map(([denom, capacity, refill]: string[]) => ({ denom, capacity, refill_per_block: refill })),
    allow: {
      bank: example.bank,
      wasm: example.wasm.map(([contract, variants, funds, cls]: any[]) => ({ contract, variants, max_funds: funds.map(([denom, amount]: string[]) => ({ denom, amount })), class: cls })),
      thor: example.thor,
    },
    max_relayer_fee: { denom: example.max_relayer_fee[0], amount: example.max_relayer_fee[1] },
  }
}

test('signatures.json: every digest of §7.2 the vectors carry, the policy CE and the operations CE', () => {
  const recipient = 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9'
  // Errata E-25: row 20 binds the vetoed request (the SLOW1 request of spend.json, its pi_digest).
  const veto = signatures.veto_cancel
  assert.equal(veto.request, spend.slow1_request.pi_digest)
  assert.equal(toHex(vetoDigest(deployment, hex(veto.nf), hex(veto.request), 1, veto.home, veto.expiry_height)), veto.digest)
  assert.notEqual(toHex(vetoDigest(deployment, hex(veto.nf), new Uint8Array(32), 1, veto.home, veto.expiry_height)), veto.digest)
  const call = signatures.account_call
  const callBytes = canonicalCalls([{ bank_send: { to_address: recipient, amount: [{ denom: 'rune', amount: '300000000' }] } }])
  assert.equal(toHex(callBytes), call.canonical_calls)
  assert.equal(toHex(accountCallDigest(deployment, { account: call.account, nonce: call.nonce, key: KEY_FULL, calls: callBytes,
    relayerFeeRecipient: '', feePolicyVersion: 0, protocolFeeBps: 15, protocolFees: [{ denom: 'rune', amount: '450000' }],
    expiryHeight: call.expiry_height })), call.digest)
  const ret = signatures.account_return
  assert.equal(toHex(accountReturnDigest(deployment, { account: ret.account, nonce: 0, key: KEY_SAFE,
    slots: [{ k: 0, inner: hex(accounts.slot_inner[0]), denom: 'rune', amount: BigInt(accounts.return_k0.amount) }], expiryHeight: 1_000_600 })), ret.digest)
  // Pass 14 (errata E-51, row 25): the funding consent, a fund by the full key (kind 1) and a SLOW request by the safe key (kind 2);
  // errata E-71 (1): for the action's nullifiers in message order.
  const consent = signatures.fund_consent
  assert.equal(toHex(fundConsentDigest(deployment, { kind: CONSENT_KIND_FUND, account: consent.fund.account, fundingNonce: consent.fund.funding_nonce, key: KEY_FULL,
    denom: consent.fund.denom, amount: consent.fund.amount, expiryHeight: consent.fund.expiry_height, nullifiers: consent.fund.nullifiers.map(hex) })), consent.fund.digest)
  assert.deepEqual([consent.fund.kind, consent.fund.key_kind, consent.slow_request.kind, consent.slow_request.key_kind], [CONSENT_KIND_FUND, KEY_FULL, CONSENT_KIND_SLOW, KEY_SAFE])
  assert.equal(toHex(fundConsentDigest(deployment, { kind: CONSENT_KIND_SLOW, account: consent.slow_request.account, fundingNonce: consent.slow_request.funding_nonce, key: KEY_SAFE,
    denom: consent.slow_request.denom, amount: consent.slow_request.amount, expiryHeight: consent.slow_request.expiry_height, nullifiers: consent.slow_request.nullifiers.map(hex) })),
  consent.slow_request.digest)
  // without the nullifiers (the row before E-71) the digest differs
  assert.notEqual(toHex(fundConsentDigest(deployment, { kind: CONSENT_KIND_FUND, account: consent.fund.account, fundingNonce: consent.fund.funding_nonce, key: KEY_FULL,
    denom: consent.fund.denom, amount: consent.fund.amount, expiryHeight: consent.fund.expiry_height, nullifiers: [] })), consent.fund.digest)
  const order = signatures.standing_order
  assert.equal(toHex(standingOrderDigest(deployment, { account: order.account, nonce: 1, key: KEY_FULL, orderId: 7,
    minAmounts: [{ denom: 'rune', amount: '100000000' }], maxReturns: 50, orderExpiryHeight: order.order_expiry_height, expiryHeight: order.expiry_height })),
  order.digest)
  const policy = policyExample()
  assert.equal(toHex(encodePolicy(new CE(), policy).finish()), signatures.policy_example.ce)
  assert.equal(toHex(policyDigestOf(policy)), signatures.policy_example.policy_digest)
  const ops = policyOps([
    { add_delegation: { agent_vk: hex('11'.repeat(32)), policy, expiry_height: 1_000_000 + 403_200, can_return: false } },
    { set_loosen_delay: { blocks: 43_200 } },
  ])
  assert.equal(toHex(ops), signatures.policy_update.ops_ce)
  assert.equal(toHex(policyDigest(deployment, { account: signatures.policy_update.account, nonce: 2, key: KEY_FULL, opsBytes: ops,
    expiryHeight: signatures.policy_update.expiry_height })), signatures.policy_update.digest)
  const agent = signatures.agent_execute
  assert.equal(toHex(agentExecDigest(deployment, { account: agent.account, delegationId: 0, nonce: 0, calls: callBytes,
    relayerFee: { denom: 'rune', amount: '1000000' }, relayerFeeRecipient: agent.relayer, feePolicyVersion: 0, protocolFeeBps: 15,
    protocolFees: [{ denom: 'rune', amount: '450000' }], expiryHeight: agent.expiry_height })), agent.digest)
  const heartbeat = signatures.node_heartbeat
  assert.equal(toHex(heartbeatDigest(deployment, heartbeat.node, heartbeat.signed_height)), heartbeat.digest)
  const payout = signatures.node_set_payout
  assert.equal(OP_KIND.set_payout, payout.op_kind)
  assert.equal(toHex(setPayoutPayload(payout.payout)), payout.op_payload)
  assert.equal(toHex(nodeOpDigest(deployment, payout.operator, 'set_payout', setPayoutPayload(payout.payout), payout.nonce, payout.expiry_height)), payout.digest)
  const gov = signatures.gov_cosign
  assert.equal(toHex(govCosignDigest(keys.chain_id, gov.timelock, gov.kind, gov.nonce_or_id, hex(gov.payload_digest), gov.expiry_height)), gov.digest)
  assert.equal(gov.payload_digest, createHash('sha256').update('example action bytes').digest('hex'))
})

test('signatures.json node_set_payout (errata E-79): row 3 with op_kind 8, and the cold key\'s real 192s signature over it; another op_kind or another payout is another digest', () => {
  const vector = signatures.node_set_payout
  const payload = setPayoutPayload(vector.payout)
  const digest = nodeOpDigest(deployment, vector.operator, 'set_payout', payload, vector.nonce, vector.expiry_height)
  assert.equal(toHex(digest), vector.digest)
  // The vector's key: SLH-DSA-SHA2-192s from hops/v1/kdf/node-operator of the node secret, as the generator and hops-slh-dsa make it.
  const operatorKey = slhKeygenFromSeeds(SLH_DSA_SHA2_192S, kdf(hex(attestation.attest_key.ikm), 'hops/v1/kdf/node-operator', 72, deployment.deploymentId))
  assert.equal(toHex(operatorKey.publicKey), vector.vk)
  const signature = slhSignDeterministic(SLH_DSA_SHA2_192S, digest, operatorKey.secretKey)
  assert.equal(signature.length, vector.signature_bytes)
  assert.equal(createHash('sha256').update(signature).digest('hex'), vector.signature_sha256)
  assert.equal(slhVerify(SLH_DSA_SHA2_192S, digest, signature, operatorKey.publicKey), true)
  assert.notEqual(toHex(nodeOpDigest(deployment, vector.operator, 'claim', payload, vector.nonce, vector.expiry_height)), vector.digest)
  assert.notEqual(toHex(nodeOpDigest(deployment, vector.operator, 'set_payout', setPayoutPayload(vector.operator), vector.nonce, vector.expiry_height)), vector.digest)
})

test('spend.json: ctx payload, preimage and digest of the FAST1 withdrawal', () => {
  const fast1 = spend.fast1_withdraw
  const fields = fast1.message_fields
  const fees = { feePolicyVersion: fields.fee_policy_version, withdrawFeeBps: fields.withdraw_fee_bps }
  const payload = withdrawPayload(fields.recipient, fields.denom, BigInt(fields.amount), fields.home_only, fees)
  assert.equal(toHex(payload), fast1.ctx_payload)
  const preimage = new CE().str('hops/v1/ctx').u16(1).b32(deployment.deploymentId).str(deployment.chainId).str(deployment.proxy)
    .u16(ACTION_WITHDRAW).u16(STMT_FAST1).bytes(payload).str(fields.relayer).u64(fields.expiry_height).finish()
  assert.equal(toHex(preimage), fast1.ctx_preimage)
  assert.equal(toHex(ctxDigest(deployment, ACTION_WITHDRAW, STMT_FAST1, payload, fields.relayer, fields.expiry_height)), fast1.ctx)
  assert.equal(toHex(C('bind', hex(fast1.ctx), hex(fast1.public.nf))), fast1.intermediate.ctx_bind)
  assert.equal(toHex(homeClaim(keys.home, hex(keys.in_circuit.lsalt), hex(fast1.public.nf))), fast1.public.hc)
  assert.equal(toHex(mergePayload()), '')
  assert.ok(slowPayload(fields.recipient, 'rune', 1n, 1, fees).length > 0)
})

const chainContext = (destMask = 3) => ({ deployment, fees: { feePolicyVersion: 0, withdrawFeeBps: 0 }, destMask })

test('spend.json: the node builds every vector\'s public inputs and pi_digest from the message, as the contract does', () => {
  const fast1 = spend.fast1_withdraw
  const withdraw = parseExecuteMsg({ withdraw: {
    nullifiers: [fast1.public.nf], root: fast1.public.root, cm_out: fast1.public.cm_out, hc: fast1.public.hc,
    recipient: fast1.message_fields.recipient, denom: 'rune', amount: fast1.message_fields.amount, home_only: false,
    relayer: fast1.message_fields.relayer, fee_authorization: null, expiry_height: fast1.message_fields.expiry_height,
  } })
  const statement = zkStatementOf(withdraw, chainContext())!
  assert.equal(statement.stmtId, STMT_FAST1)
  assert.equal(toHex(statement.publicInputs), fast1.public_bytes)
  assert.deepEqual(Array.from({ length: 62 }, (_value, index) => Buffer.from(statement.publicInputs).readUInt32BE(4 * index)), fast1.public_words)
  assert.equal(toHex(statement.piDigest), fast1.pi_digest)

  const home = spend.fast1_forced_home
  const words = home.public_words as number[]
  const word32 = (from: number) => Buffer.concat(words.slice(from, from + 8).map(word => { const out = Buffer.alloc(4); out.writeUInt32BE(word); return out })).toString('hex')
  const forced = parseExecuteMsg({ withdraw: {
    nullifiers: [word32(8)], root: word32(0), cm_out: word32(16), hc: word32(46), recipient: home.message_fields.recipient, denom: 'rune',
    amount: home.message_fields.amount, home_only: true, expiry_height: home.message_fields.expiry_height,
  } })
  const forcedStatement = zkStatementOf(forced, chainContext())!
  assert.equal(toHex(forcedStatement.publicInputs), home.public_bytes)
  assert.equal(toHex(forcedStatement.piDigest), home.pi_digest)

  const merge = spend.fast2_merge
  const merged = parseExecuteMsg({ merge: {
    nullifiers: [merge.public.nf_a, merge.public.nf_b], root: merge.public.root, cm_out: merge.public.cm_out, hc: merge.public.hc,
    relayer: fast1.message_fields.relayer, expiry_height: 1_000_600,
  } })
  const mergeStatement = zkStatementOf(merged, chainContext())!
  assert.equal(mergeStatement.stmtId, STMT_FAST2)
  assert.equal(toHex(mergeStatement.publicInputs), merge.public_bytes)
  assert.equal(toHex(mergeStatement.piDigest), merge.pi_digest)

  const slow = spend.slow1_request
  const request = parseExecuteMsg({ slow_request: {
    nullifier: slow.public.nf, root: slow.public.root, cm_out: slow.public.cm_out, recipient: fast1.message_fields.recipient, denom: 'rune',
    amount: slow.public.amount, v: slow.public.V, slow_class: slow.public.slow_class, hd: slow.public.Hd, relayer: fast1.message_fields.relayer,
    expiry_height: 1_000_600,
  } })
  const slowStatement = zkStatementOf(request, chainContext())!
  assert.equal(slowStatement.stmtId, STMT_SLOW1)
  assert.equal(toHex(slowStatement.publicInputs), slow.public_bytes)
  assert.equal(toHex(slowStatement.piDigest), slow.pi_digest)
  // dest_mask comes from the mode, never from the message: Bunker-K's 2 changes the public inputs.
  assert.notEqual(toHex(zkStatementOf(withdraw, chainContext(2))!.piDigest), fast1.pi_digest)
})

// Errata E-71 (1), review RF-05 of its fixes: a `fund` or `slow_request` that carries a funding consent names it in its payload
// (`u8(kind) ‖ u64(nonce)`), so the node's public inputs, which it verifies the proof against before it relays (and builds its batches
// from), must carry it exactly as the proxy does. The shared vectors of spend.json (the proxy and vault-core check the same).
test('spend.json: consented FAST1 and FAST2 funds and a consented SLOW1 request (E-71 (1)): payload, ctx, public inputs, pi_digest', () => {
  const signature = Buffer.alloc(7_856, 1).toString('base64')
  const cases: Array<[string, (consent: unknown) => Record<string, unknown>, number, number]> = [
    ['fast1_fund_consented', consent => {
      const v = spend.fast1_fund_consented
      return { fund: { nullifiers: [v.public.nf], root: v.public.root, cm_out: v.public.cm_out, hc: v.public.hc, account: v.message_fields.account,
        denom: 'rune', amount: v.message_fields.amount, create: null, relayer: v.message_fields.relayer, expiry_height: v.message_fields.expiry_height,
        ...(consent ? { consent } : {}) } }
    }, ACTION_FUND, STMT_FAST1],
    ['fast2_fund_consented', consent => {
      const v = spend.fast2_fund_consented
      return { fund: { nullifiers: [v.public.nf_a, v.public.nf_b], root: v.public.root, cm_out: v.public.cm_out, hc: v.public.hc, account: v.message_fields.account,
        denom: 'rune', amount: v.message_fields.amount, create: null, relayer: v.message_fields.relayer, expiry_height: v.message_fields.expiry_height,
        ...(consent ? { consent } : {}) } }
    }, ACTION_FUND, STMT_FAST2],
    ['slow1_request_consented', consent => {
      const v = spend.slow1_request_consented
      return { slow_request: { nullifier: v.public.nf, root: v.public.root, cm_out: v.public.cm_out, recipient: v.message_fields.account, denom: 'rune',
        amount: v.message_fields.amount, v: v.public.V, slow_class: v.public.slow_class, hd: v.public.Hd, relayer: v.message_fields.relayer,
        expiry_height: v.message_fields.expiry_height, ...(consent ? { consent } : {}) } }
    }, ACTION_SLOW, STMT_SLOW1],
  ]
  for (const [name, build, action, stmt] of cases) {
    const v = spend[name]
    const fields = v.message_fields
    const c = fields.consent
    const fees = { feePolicyVersion: 0, withdrawFeeBps: 0 }
    const payload = action === ACTION_FUND
      ? fundPayload(fields.account, 'rune', BigInt(fields.amount), undefined, c.nonce)
      : slowPayload(fields.account, 'rune', BigInt(fields.amount), 1, fees, c.nonce)
    const plain = action === ACTION_FUND
      ? fundPayload(fields.account, 'rune', BigInt(fields.amount), undefined)
      : slowPayload(fields.account, 'rune', BigInt(fields.amount), 1, fees)
    assert.equal(toHex(payload), v.ctx_payload, name)
    assert.equal(toHex(plain), v.ctx_payload_without_consent, name)
    assert.equal(toHex(payload.slice(plain.length)), v.consent_suffix, name)
    assert.equal(toHex(ctxDigest(deployment, action, stmt, payload, fields.relayer, fields.expiry_height)), v.ctx, name)
    // the node's statement of the parsed message, with the consent and without it
    const consented = zkStatementOf(parseExecuteMsg(build({ nonce: c.nonce, key: c.key_kind === KEY_FULL ? 'full' : 'safe', signature })), chainContext())!
    assert.equal(consented.stmtId, stmt, name)
    assert.equal(toHex(consented.publicInputs), v.public_bytes, name)
    assert.equal(toHex(consented.piDigest), v.pi_digest, name)
    const stripped = zkStatementOf(parseExecuteMsg(build(undefined)), chainContext())!
    assert.equal(toHex(stripped.piDigest), v.pi_digest_without_consent, name)
    assert.notEqual(v.pi_digest, v.pi_digest_without_consent, name)
    // the consent's row-25 digest names the action's nullifiers
    const nfs = stmt === STMT_FAST2 ? [v.public.nf_a, v.public.nf_b] : [v.public.nf]
    assert.deepEqual(c.nullifiers, nfs, name)
    assert.equal(toHex(fundConsentDigest(deployment, { kind: c.kind, account: fields.account, fundingNonce: c.nonce, key: c.key_kind, denom: 'rune',
      amount: fields.amount, expiryHeight: fields.expiry_height, nullifiers: nfs.map(hex) })), c.digest, name)
  }
  assert.equal(spend.fast1_fund_consented.message_fields.consent.digest, signatures.fund_consent.fund.digest)
  assert.equal(spend.slow1_request_consented.message_fields.consent.digest, signatures.fund_consent.slow_request.digest)
})

test('signatures.json account_create (errata E-75, E-77 (2)): rows 26 and 26f, digests and the safe key\'s real signatures; the two rows are not one', () => {
  const vector = signatures.account_create
  const salt = accountSaltOf(deployment.deploymentId, { full_vk: accounts.full_key.vk, safe_vk: accounts.safe_key.vk, slot_root: accounts.slot_root, slot_count: accounts.slot_count,
    dest_commit: accounts.dest_commit, policy: null, loosen_delay: accounts.loosen_delay })
  assert.equal(toHex(salt), vector.salt)
  const row26 = accountCreateDigest(deployment, vector.account, salt)
  const row26f = accountCreateFundDigest(deployment, vector.account, salt, vector.fund.nullifiers.map(hex))
  assert.equal(toHex(row26), vector.create_account.digest)
  assert.equal(toHex(row26f), vector.fund.digest)
  assert.notEqual(toHex(row26), toHex(row26f))
  // The order is the message's: the other order is another digest.
  assert.notEqual(toHex(accountCreateFundDigest(deployment, vector.account, salt, [...vector.fund.nullifiers].reverse().map(hex))), vector.fund.digest)
  const safe = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, hex(accounts.safe_key.sk_seed + accounts.safe_key.sk_prf + accounts.safe_key.pk_seed))
  const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  for (const [digest, row] of [[row26, vector.create_account], [row26f, vector.fund]] as const) {
    const signature = slhSignDeterministic(SLH_DSA_SHA2_128S, digest, safe.secretKey)
    assert.equal(signature.length, row.signature_bytes)
    assert.equal(sha(signature), row.signature_sha256)
    assert.equal(slhVerify(SLH_DSA_SHA2_128S, digest, signature, hex(accounts.safe_key.vk)), true)
  }
})
