import assert = require('node:assert/strict')
import test = require('node:test')
import { chmodSync, readFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { toBase64, toHex } from '../primitives/bytes'
import { sha256 } from '../primitives/hash'
import { deploymentOf } from '../protocol/deployment'
import { buildEnvelope, DEFAULT_SECOND_VK_IDS, piBytes, piDigest, PROFILE_P128J3, secondProofVkId, vkId } from '../protocol/proofs'
import { STMT_FAST1, STMT_FAST2 } from '../protocol/notes'
import { CE } from '../primitives/ce'
import { H } from '../primitives/hash'
import { parseExecuteMsg } from '../protocol/messages'
import { AggregationRequest, batchActionOf, batchDigest, createBatchIntake, createCommandAggregator, parsePublishedBatch } from './batch'
import { TxMessage } from './submitter'
import { peerBase } from './gossip'
import { createSecondProofStore, parseSecondProofWire } from './secondProofs'
import { createCommandVerifier, createMockVerifier, VerifierUnavailableError } from './verifiers'
import { address } from '../testing/harness'

const deployment = deploymentOf('hops-localnet-1', 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3')

/** FAST1 public inputs whose nullifier words are `nf`, and its mock second proof. */
const secondProof = (nf: string, seed = 1, stmt = STMT_FAST1) => {
  const words = Array.from({ length: stmt === STMT_FAST1 ? 62 : 71 }, (_value, index) => (index * 7 + seed) >>> 0)
  const inputs = piBytes(words)
  inputs.set(Buffer.from(nf, 'hex'), 32)
  return { nullifier: nf, stmt_id: stmt, public_inputs: toBase64(inputs), proof: toBase64(buildEnvelope(secondProofVkId(stmt), sha256(inputs))) }
}

test('mock verifier: WP-C\'s rule on a §5.8 envelope, only on a local chain', async () => {
  assert.throws(() => createMockVerifier('thorchain-1'), /local chain/)
  const verifier = createMockVerifier('hops-localnet-1')
  const inputs = piBytes(Array.from({ length: 62 }, (_value, index) => index))
  const vk = vkId(STMT_FAST1, PROFILE_P128J3)
  assert.equal(await verifier.verify(vk, inputs, buildEnvelope(vk, sha256(inputs))), true)
  assert.equal(await verifier.verify(vk + 1, inputs, buildEnvelope(vk, sha256(inputs))), false, 'another key')
  assert.equal(await verifier.verify(vk, inputs, sha256(inputs)), false, 'no envelope')
  assert.equal(await verifier.verify(vk, inputs, buildEnvelope(vk, new Uint8Array(32))), false, 'other bytes')
})

test('command verifier: WP-B\'s binary speaks one JSON line each way; anything else is unavailable, never valid', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-verifier-'))
  try {
    const script = (name: string, body: string) => {
      const path = join(dir, name)
      writeFileSync(path, `#!${process.execPath}\n${body}\n`)
      chmodSync(path, 0o700)
      return path
    }
    const echo = script('valid', "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{const r=JSON.parse(s);process.stdout.write(JSON.stringify({valid:r.vk_id===257&&r.public_inputs.length>0})+'\\n')})")
    const verifier = createCommandVerifier({ path: echo })
    assert.equal(await verifier.verify(257, new Uint8Array(4), new Uint8Array(8)), true)
    assert.equal(await verifier.verify(258, new Uint8Array(4), new Uint8Array(8)), false)
    const garbage = createCommandVerifier({ path: script('garbage', "process.stdout.write('yes\\n')") })
    await assert.rejects(garbage.verify(257, new Uint8Array(4), new Uint8Array(8)), VerifierUnavailableError)
    const failing = createCommandVerifier({ path: script('failing', "process.stdout.write(JSON.stringify({valid:true}));process.exit(3)") })
    await assert.rejects(failing.verify(257, new Uint8Array(4), new Uint8Array(8)), VerifierUnavailableError)
    const slow = createCommandVerifier({ path: script('slow', 'setTimeout(()=>{},10000)'), timeoutMs: 200 })
    await assert.rejects(slow.verify(257, new Uint8Array(4), new Uint8Array(8)), VerifierUnavailableError)
    await assert.rejects(createCommandVerifier({ path: join(dir, 'missing') }).verify(257, new Uint8Array(4), new Uint8Array(8)), VerifierUnavailableError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('command verifier: a binary that exits before it reads the request is unavailable; its closed pipe never reaches the node', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-verifier-'))
  try {
    const path = join(dir, 'early')
    // Exits at once with hops-verify2's "no answer" status, never reading stdin: the node's write of a large request meets a
    // closed pipe (EPIPE), which must stay inside the verifier call (before errata E-44's fix it was an uncaught error).
    writeFileSync(path, `#!${process.execPath}\nprocess.exit(3)\n`)
    chmodSync(path, 0o700)
    const verifier = createCommandVerifier({ path })
    const proof = new Uint8Array(2 << 20)
    for (let round = 0; round < 3; round++) await assert.rejects(verifier.verify(0x0110, new Uint8Array(248), proof), VerifierUnavailableError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('command aggregator: WP-F\'s agg prove-batch gets the header and the inner proofs as one JSON line, and its outer proof is used only when its batch_digest is the node\'s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-agg-'))
  try {
    const inner = [{ vkId: 0x0101, publicInputs: piBytes(Array(62).fill(1)), proof: buildEnvelope(0x0101, new Uint8Array(32).fill(4)), piDigest: new Uint8Array(32).fill(5) }]
    const digest = batchDigest(deployment, 1, 5_000, inner)
    const outer = buildEnvelope(1, new Uint8Array(48).fill(6))
    const script = (name: string, answer: string) => {
      const path = join(dir, name)
      writeFileSync(path, `#!${process.execPath}\nlet s='';process.stdin.on('data',c=>s+=c).on('end',()=>{require('fs').writeFileSync(${JSON.stringify(join(dir, 'request.json'))},s);process.stdout.write(${JSON.stringify(answer)}+'\\n')})\n`)
      chmodSync(path, 0o700)
      return path
    }
    const request = { aggVkId: 1, deployment, expiryHeight: 5_000, inner, batchDigest: digest }
    const ok = createCommandAggregator({ path: script('ok', JSON.stringify({ ok: true, envelope: toBase64(outer), batch_digest: toHex(digest), n: 1 })) })
    assert.equal(toHex(await ok.prove(request)), toHex(outer))
    const sent = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'))
    assert.deepEqual(sent, { agg_vk_id: 1, header: { deployment_id: toHex(deployment.deploymentId), chain_id: deployment.chainId, proxy: deployment.proxy, expiry_height: 5_000 },
      items: [{ envelope: toBase64(inner[0].proof), public_inputs: toBase64(inner[0].publicInputs) }], max_sha_tables: 2 })
    const other = createCommandAggregator({ path: script('other', JSON.stringify({ ok: true, envelope: toBase64(outer), batch_digest: '00'.repeat(32) })) })
    await assert.rejects(other.prove(request), /another batch_digest/)
    const refused = createCommandAggregator({ path: script('refused', JSON.stringify({ ok: false, error: 'MixedKeys { first: 257, other: 513, index: 1 }' })) })
    await assert.rejects(refused.prove(request), /MixedKeys/)
    await assert.rejects(createCommandAggregator({ path: script('garbage', 'not json') }).prove(request), /failed/)
    // A prover that exits before it reads a large request (2 MiB of inner proofs): a failure, its closed pipe stays inside.
    const early = join(dir, 'early')
    writeFileSync(early, `#!${process.execPath}\nprocess.exit(1)\n`)
    chmodSync(early, 0o700)
    const large = { ...request, inner: Array.from({ length: 8 }, () => ({ ...inner[0], proof: buildEnvelope(0x0101, new Uint8Array(256 << 10)) })) }
    await assert.rejects(createCommandAggregator({ path: early }).prove(large), /failed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('second proofs: verified by both verifiers under the statement\'s P-128U key, kept by the nullifier its inputs carry, persisted, nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-second-'))
  try {
    const independent = createMockVerifier('hops-localnet-1')
    let contractValid = true
    const store = createSecondProofStore({ independent, contract: { kind: 'contract', verify: async () => contractValid }, secondVkIds: () => DEFAULT_SECOND_VK_IDS, dir })
    const proof = secondProof('ab'.repeat(32))
    const first = await store.offer(proof)
    assert.ok(first.accepted && first.isNew)
    const again = await store.offer(proof)
    assert.ok(again.accepted && !again.isNew)
    assert.equal(store.get('ab'.repeat(32))!.piDigest, toHex(piDigest(STMT_FAST1, Buffer.from(proof.public_inputs, 'base64'))))
    assert.equal(store.get('ab'.repeat(32), 'cd'.repeat(32)), undefined)
    // The contract verifier must accept too.
    contractValid = false
    assert.deepEqual(await store.offer(secondProof('cd'.repeat(32))), { accepted: false, reason: 'rejected' })
    contractValid = true
    // The L1 key is not the second proof's; FAST2 uses 0x0202 (0x0204 with the contingency).
    const l1 = { ...proof, proof: toBase64(buildEnvelope(vkId(STMT_FAST1, PROFILE_P128J3), sha256(Buffer.from(proof.public_inputs, 'base64')))) }
    assert.deepEqual(await store.offer({ ...l1, nullifier: proof.nullifier }), { accepted: false, reason: 'rejected' })
    assert.ok((await store.offer(secondProof('ef'.repeat(32), 2, STMT_FAST2))).accepted)
    // Malformed: other keys, a nullifier its inputs do not carry, a statement's wrong length.
    for (const bad of [{ ...proof, extra: 1 }, { ...proof, nullifier: '00'.repeat(32) }, { ...proof, stmt_id: STMT_FAST2 }, { ...proof, stmt_id: 9 }]) {
      assert.equal(parseSecondProofWire(bad), undefined)
      assert.deepEqual(await store.offer(bad), { accepted: false, reason: 'invalid' })
    }
    // Persisted (file per proof, owner-only) and read back by a new store; pruning drops a proof and its file.
    assert.equal(readdirSync(dir).length, 2)
    const reopened = createSecondProofStore({ independent, secondVkIds: () => DEFAULT_SECOND_VK_IDS, dir })
    assert.equal(reopened.size(), 2)
    assert.equal(reopened.prune(item => item.nullifier !== 'ab'.repeat(32)), 1)
    assert.equal(readdirSync(dir).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('G7 review 1: offers of one proof at the same time keep it once (the watcher\'s pull and the gossip routes run at once; a nullifier keeps two)', async () => {
  const slow = { kind: 'contract' as const, verify: () => new Promise<boolean>(resolve => setTimeout(() => resolve(true), 20)) }
  const store = createSecondProofStore({ independent: createMockVerifier('hops-localnet-1'), contract: slow, secondVkIds: () => DEFAULT_SECOND_VK_IDS })
  const proof = secondProof('ab'.repeat(32))
  const offers = await Promise.all([store.offer(proof), store.offer(proof), store.offer(proof)])
  assert.deepEqual(offers.map(offer => offer.accepted && offer.isNew), [true, false, false])
  assert.equal(store.size(), 1)
  // The nullifier's second place is still free for another statement of it.
  assert.ok((await store.offer(secondProof('ab'.repeat(32), 2))).accepted)
  assert.equal(store.size(), 2)
})

test('gossip peers: https endpoints, and plain http only to this host with permission (localnet); nothing with credentials or a query', () => {
  assert.equal(peerBase('https://node.example/private-api', false), 'https://node.example/private-api/hops/v1')
  assert.equal(peerBase('https://node.example/', false), 'https://node.example/hops/v1')
  // The registered form with the API path (the app's and the box's) names the same base, never /hops/v1/hops/v1.
  assert.equal(peerBase('https://node.example/private-api/hops/v1', false), 'https://node.example/private-api/hops/v1')
  assert.equal(peerBase('https://node.example/private-api/hops/v1/', false), 'https://node.example/private-api/hops/v1')
  assert.equal(peerBase('http://node.example', true), undefined)
  assert.equal(peerBase('http://127.0.0.1:43001', false), undefined)
  assert.equal(peerBase('http://127.0.0.1:43001', true), 'http://127.0.0.1:43001/hops/v1')
  for (const bad of ['https://user:pw@node.example', 'https://node.example/?x=1', 'https://node.example/#a', 'not a url', '']) assert.equal(peerBase(bad, true), undefined, bad)
})

test('batches: batch_digest of §10.1, BatchAction the single message\'s fields, one inner key a batch, and E-20: the aggregation verifier\'s verify (consumer: the proxy) before submit_batch without the outer proof', async () => {
  const entries = [{ vkId: 0x0101, piDigest: new Uint8Array(32).fill(1) }, { vkId: 0x0201, piDigest: new Uint8Array(32).fill(2) }]
  const manual = H('hops/v1/batch', new CE().b32(deployment.deploymentId).str(deployment.chainId).str(deployment.proxy).u16(1).u64(5_000).u32(2)
    .u16(0x0101).b32(entries[0].piDigest).u16(0x0201).b32(entries[1].piDigest))
  assert.equal(toHex(batchDigest(deployment, 1, 5_000, entries)), toHex(manual))
  assert.throws(() => batchDigest(deployment, 1, 5_000, []), /1 to 256/)
  const merge = (n: number) => parseExecuteMsg({ merge: { nullifiers: [`${n}1`.padStart(64, '1'), `${n}2`.padStart(64, '2')], root: '22'.repeat(32), cm_out: '33'.repeat(32), hc: '44'.repeat(32), relayer: null, expiry_height: 5_000 } })
  assert.deepEqual(Object.keys((batchActionOf(merge(1)) as any).merge), ['nullifiers', 'root', 'cm_out', 'hc', 'relayer', 'expiry_height'])
  const submitted: Array<TxMessage[]> = []
  let height = 4_900
  const requests: AggregationRequest[] = []
  const aggVerifier = address(9, 32)
  const agg = { address: aggVerifier, aggVkId: 3 }
  const intake = createBatchIntake({
    deployment, aggregator: { prove: async request => { requests.push(request); return buildEnvelope(request.aggVkId, new Uint8Array(64).fill(7)) } },
    submitter: { address: address(1), submit: async messages => { submitted.push(messages); return { txHash: 'AB'.repeat(32), height, code: 0 } } },
    height: async () => height, enabled: () => true, aggVerifier: () => agg, windowBlocks: 10,
  })
  assert.equal(intake.available(5_000), true)
  const fast2 = { stmtId: 2 as const, publicInputs: piBytes(Array(71).fill(1)), piDigest: new Uint8Array(32).fill(2) }
  const fast1 = { stmtId: 1 as const, publicInputs: piBytes(Array(62).fill(1)), piDigest: new Uint8Array(32).fill(3) }
  assert.deepEqual(intake.offer([{ message: merge(1), statement: fast2, proof: buildEnvelope(0x0201, new Uint8Array(32)) }], height), { submitAfter: 4_900, submitBefore: 4_910 })
  intake.offer([{ message: merge(2), statement: fast1, proof: buildEnvelope(0x0101, new Uint8Array(32)) }], height)
  assert.equal(await intake.tick(), undefined, 'the window is open')
  height = 4_911
  assert.ok(await intake.tick())
  // One inner key a batch (WP-F's circuit is per key): the FAST2 action went alone; the FAST1 one waits for the next tick.
  assert.equal(submitted.length, 1)
  assert.equal(intake.size(), 1)
  const [verify, batchMessage] = submitted[0] as [any, any]
  assert.deepEqual([verify.contract, verify.msg.verify.agg_vk_id, verify.msg.verify.consumer, verify.msg.verify.batch_digest],
    [aggVerifier, 3, deployment.proxy, toHex(batchDigest(deployment, 3, 5_000, [{ vkId: 0x0201, piDigest: fast2.piDigest }]))])
  assert.equal(verify.msg.verify.proof, toBase64(buildEnvelope(3, new Uint8Array(64).fill(7))))
  assert.deepEqual(Object.keys(batchMessage.submit_batch), ['actions', 'expiry_height'])
  assert.deepEqual([batchMessage.submit_batch.actions.length, batchMessage.submit_batch.expiry_height], [1, 5_000])
  assert.deepEqual([requests[0].aggVkId, requests[0].expiryHeight, requests[0].inner.length, toHex(requests[0].batchDigest)],
    [3, 5_000, 1, verify.msg.verify.batch_digest])
  await intake.tick()
  assert.equal(submitted.length, 2, 'the FAST1 batch')
  const published = intake.published('ab'.repeat(32))!
  assert.equal(published.actions[0].vk_id, 0x0101)
  assert.equal(parsePublishedBatch(published)!.length, 1)
  assert.equal(parsePublishedBatch({ actions: [{ vk_id: 'x' }] }), undefined)
  // Without an aggregator, or without an aggregation verifier on the proxy, a node cannot batch: `batch: true` is relayed singly.
  const noop = { address: address(1), submit: async () => ({ txHash: 'x', code: 0 }) }
  assert.equal(createBatchIntake({ deployment, submitter: noop, height: async () => 0, enabled: () => true, aggVerifier: () => agg }).available(5_000), false)
  // E-19a: a proxy that names no aggregation key cannot be batched for.
  assert.equal(createBatchIntake({ deployment, aggregator: { prove: async () => new Uint8Array(0) }, submitter: noop, height: async () => 0, enabled: () => true,
    aggVerifier: () => ({ address: aggVerifier }) }).available(5_000), false)
  assert.equal(createBatchIntake({ deployment, aggregator: { prove: async () => new Uint8Array(0) }, submitter: noop, height: async () => 0, enabled: () => true,
    aggVerifier: () => undefined }).available(5_000), false)
})

test('batches (E-27): a binding whose verifier reports another set, a prover built for another set, a refused outer proof or a failed prover send the actions one by one', async () => {
  const merge = (n: number) => parseExecuteMsg({ merge: { nullifiers: [`${n}1`.padStart(64, '1'), `${n}2`.padStart(64, '2')], root: '22'.repeat(32), cm_out: '33'.repeat(32), hc: '44'.repeat(32), relayer: null, expiry_height: 5_000 } })
  const statement = { stmtId: 2 as const, publicInputs: piBytes(Array(71).fill(1)), piDigest: new Uint8Array(32).fill(2) }
  const agg = { address: address(9, 32), aggVkId: 3, setDigest: 'b1'.repeat(32), verifier: address(8, 32), verifierSetDigest: 'a1'.repeat(32) }
  const run = async (options: { reported?: string; prover?: string; preflight?: boolean; proverFails?: boolean }) => {
    const submitted: Array<TxMessage[]> = []
    const singly: number[] = []
    const intake = createBatchIntake({
      deployment, aggregator: { prove: async request => { if (options.proverFails) throw new Error('no'); return buildEnvelope(request.aggVkId, new Uint8Array(64).fill(7)) } },
      submitter: { address: address(1), submit: async messages => { submitted.push(messages); return { txHash: 'CD'.repeat(32), height: 4_911, code: 0 } } },
      height: async () => 4_911, enabled: () => true, aggVerifier: () => agg, windowBlocks: 10,
      vkSetDigest: async () => options.reported ?? agg.setDigest, ...(options.prover ? { proverSetDigest: options.prover } : {}),
      preflight: async (verifier, aggVkId, digest, proof) => {
        assert.deepEqual([verifier, aggVkId, digest.length, proof.length > 0], [agg.address, 3, 32, true])
        return options.preflight ?? true
      },
      fallback: async entries => { singly.push(...entries.map(entry => entry.vkId)) },
    })
    intake.offer([{ message: merge(1), statement, proof: buildEnvelope(0x0201, new Uint8Array(32)) }], 4_900)
    const result = await intake.tick()
    return { result, submitted: submitted.length, singly, available: intake.available(5_000) }
  }
  assert.deepEqual(await run({}), { result: { txHash: 'CD'.repeat(32), height: 4_911, code: 0 }, submitted: 1, singly: [], available: true })
  assert.deepEqual(await run({ reported: 'c1'.repeat(32) }), { result: undefined, submitted: 0, singly: [0x0201], available: true }, 'vk_set reports another set')
  assert.deepEqual(await run({ prover: 'b2'.repeat(32) }), { result: undefined, submitted: 0, singly: [0x0201], available: false }, 'the prover serves another set')
  assert.deepEqual(await run({ preflight: false }), { result: undefined, submitted: 0, singly: [0x0201], available: true }, 'the verifier refuses the outer proof')
  assert.deepEqual(await run({ proverFails: true }), { result: undefined, submitted: 0, singly: [0x0201], available: true }, 'the prover fails')
})

test('the gated release agg (set HOPS_AGG_BIN to build-agg-release.sh\'s binary): prove-batch refuses a malformed batch in JSON, which the node reports as a refusal; the diagnostic subcommands are not in it', { skip: !process.env.HOPS_AGG_BIN }, async () => {
  const bin = process.env.HOPS_AGG_BIN as string
  const agg = createCommandAggregator({ path: bin, timeoutMs: 120_000 })
  const inner = [{ vkId: 0x0101, publicInputs: new Uint8Array(4 * 62), proof: buildEnvelope(0x0101, new Uint8Array(64)), piDigest: new Uint8Array(32) }]
  await assert.rejects(agg.prove({ aggVkId: 3, deployment, expiryHeight: 5_000, inner, batchDigest: new Uint8Array(32) }), /The aggregator refused: /)
  // Errata E-17 / E-30: the node's binary answers the dev-tools subcommands with an error (exit 2).
  const { spawnSync } = await import('node:child_process')
  for (const command of ['probe', 'batch', 'make-request']) assert.equal(spawnSync(bin, [command], { encoding: 'utf8' }).status, 2, command)
})
