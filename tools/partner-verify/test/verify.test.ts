/**
 * The verifiers' row checks against the fraud cases of partner-spec §8 and §10 T1: held duplicates and replay under several ids, wrong signer,
 * not landed, wrong period, bad receipt signature, bad certificate, tag, bucket, leaf, fee, kind and height mismatches, unpinned and changed
 * statements, bad samples and order, duplicates within a partner.
 */
import assert = require('node:assert/strict')
import test = require('node:test')

import {
  bucketOf, Coin, fromHex, fromHex32, jcsBytes, ladderFloor, merkleNode, PartnerReceipt, PartnerRow, ReceiptKeyCertificate, receiptDigestOf, rowLeaf, sealAad,
  seal, signBody, signReceipt, statementDigest, statementSha256, toBase64, toHex, verifierStatementDigest,
} from '../src/format'
import { indexLedger } from '../src/ledger'
import { deploymentId } from '../src/nodePrimitives'
import { makeEntry, Registry } from '../src/registry'
import { indexesFor, SamplePackage } from '../src/sample'
import { PartnerVerdict, Submission, verifyAll, VerifyContext } from '../src/verify'
import {
  Action, certificate, DEPLOYMENT, h, ledgerText, operator, Partner, partner, receiptFor, registryFor, rowFor, SEED, submit, VERIFIER_A, VERIFIER_KEYS,
} from './fixtures'


const P = partner('acme')
const Q = partner('beta')
const ops = [operator(0), operator(1), operator(2), operator(3)]
const CERTS: ReceiptKeyCertificate[] = ops.map(op => certificate(op, 500))

const honest = (count = 12, prefix = 'p', step = 50): Action[] => Array.from({ length: count }, (_, index) => ({ label: `${prefix}${index}`, op: ops[index % 3], height: 100 + step * index }))

/** A row built by hand, skipping the client's own checks (a partner or a client colluding with it). */
const craftRow = (p: Partner, receipt: PartnerReceipt, r: Uint8Array, period: number, over: { bucket?: string; leaf?: string } = {}): PartnerRow => {
  const leaf = over.leaf ?? toHex(rowLeaf(fromHex32(receipt.action_ref), r, receiptDigestOf(DEPLOYMENT, receipt)))
  const meta = { period, operator: receipt.operator, kind: receipt.kind, bucket: over.bucket ?? bucketOf(receipt.fee).toString(), leaf }
  const sealed = seal(jcsBytes({ v: 1, action_ref: receipt.action_ref, r: toHex(r), receipt }), VERIFIER_KEYS, sealAad(DEPLOYMENT, fromHex32(p.id), meta))
  return { v: 1, ...meta, sealed: toBase64(sealed) }
}

type Scenario = {
  actions: Action[]
  rowsP: PartnerRow[]
  rowsQ?: PartnerRow[]
  certs?: ReceiptKeyCertificate[]
  otherLedgers?: string[]
  registry?: Registry
  tweak?: (ctx: { submissions: Submission[]; registry: Registry; atSeed: Registry }) => void
}

const runScenario = (scenario: Scenario) => {
  let registry = scenario.registry ?? registryFor([P, Q])
  const submissions: Submission[] = []
  for (const [p, rows] of [[P, scenario.rowsP], [Q, scenario.rowsQ]] as const) {
    if (!rows) continue
    const submitted = submit(registry, p, 0, rows)
    registry = submitted.registry
    submissions.push(submitted.submission)
  }
  const box = { submissions, registry, atSeed: registry }
  scenario.tweak?.(box)
  const ctx: VerifyContext = {
    registry: box.registry, registryAtSeed: box.atSeed, ledger: indexLedger(ledgerText(0, scenario.actions, { extraOperators: ops })),
    otherLedgers: (scenario.otherLedgers ?? []).map(indexLedger), certificates: scenario.certs ?? CERTS, verifierSecret: VERIFIER_A, seed: SEED,
  }
  return verifyAll(ctx, box.submissions)
}

const verdictOf = (result: { verdicts: PartnerVerdict[] }, p: Partner) => result.verdicts.find(verdict => verdict.partner_id === p.id)!

const expectForged = (scenario: Scenario, reason: string) => {
  const verdict = verdictOf(runScenario(scenario), P)
  assert.equal(verdict.status, 'void', `void for ${reason}`)
  assert.equal(verdict.strike, true)
  assert.deepEqual(verdict.reasons, [reason])
}

test('an honest partner passes with nothing cut', () => {
  const actions = honest()
  const result = runScenario({ actions, rowsP: actions.map(action => rowFor(P, action, 0).row) })
  const verdict = verdictOf(result, P)
  assert.equal(verdict.status, 'pass')
  assert.equal(verdict.strike, false)
  assert.equal(verdict.sampled, 12)
  assert.equal(verdict.cut, 0)
  assert.deepEqual(result.nodeFlags, [])
})

test('receipts whose action did not land at their operator are cut, never struck', () => {
  const actions = honest()
  const rows = actions.map(action => rowFor(P, action, 0).row)
  const notLanded = { label: 'gone', op: ops[0], height: null }
  const failed = { label: 'failed', op: ops[1], height: 400, code: 5 }
  const otherNode = { label: 'copy', op: ops[0], signer: ops[2].relayer, height: 420 }
  const result = runScenario({ actions: [...actions, failed, otherNode], rowsP: [...rows, rowFor(P, { ...notLanded, height: 300 }, 0).row, rowFor(P, failed, 0).row, rowFor(P, otherNode, 0).row] })
  const verdict = verdictOf(result, P)
  assert.equal(verdict.status, 'pass')
  assert.equal(verdict.strike, false)
  assert.equal(verdict.cut, 3)
  assert.deepEqual(verdict.reasons, ['cut_failed', 'cut_not_landed', 'cut_other_operator'])
  assert.deepEqual(verdict.rows.filter(row => row.outcome === 'cut').map(row => row.reason).sort(), ['failed', 'not_landed', 'other_operator'])
})

test('wrong period: from the heights alone, and from a neighbouring ledger', () => {
  const actions = honest()
  const rows = actions.map(action => rowFor(P, action, 0).row)
  // The receipt's heights lie in period 1 only.
  const later = { label: 'later', op: ops[0], height: 1_500 }
  expectForged({ actions, rowsP: [...rows, rowFor(P, later, 0).row] }, 'wrong_period')
  // Accepted in period 0, landed in period 1: forged once the next ledger is known, a cut without it.
  const straddle = { label: 'straddle', op: ops[0], height: 1_200, acceptedHeight: 900, expiryHeight: 1_300 }
  const withRow = [...rows, rowFor(P, straddle, 0).row]
  expectForged({ actions: [...actions, straddle], rowsP: withRow, otherLedgers: [ledgerText(1, [straddle], { extraOperators: ops })] }, 'wrong_period')
  assert.deepEqual(verdictOf(runScenario({ actions: [...actions, straddle], rowsP: withRow }), P).reasons, ['cut_not_landed'])
})

test('a bad receipt signature, another deployment\'s receipt, a forged or missing certificate, a certificate out of window', () => {
  const actions = honest()
  const rows = actions.map(action => rowFor(P, action, 0).row)
  const extra = { label: 'x', op: ops[0], height: 900 }
  const all = [...actions, extra]
  expectForged({
    actions: all, rowsP: [...rows, rowFor(P, extra, 0, {
      receipt: tag => {
        const receipt = receiptFor(extra, tag)
        const bytes = Buffer.from(receipt.signature, 'base64')
        bytes[0] ^= 1
        return { ...receipt, signature: bytes.toString('base64') }
      },
    }).row],
  }, 'receipt_signature')
  const elsewhere = { ...DEPLOYMENT, chainId: 'thorchain-2', deploymentId: deploymentId('thorchain-2', DEPLOYMENT.proxy) }
  expectForged({
    actions: all, rowsP: [...rows, rowFor(P, extra, 0, {
      receipt: tag => {
        const { signature: _s, ...fields } = receiptFor(extra, tag)
        return signReceipt(elsewhere, fields, ops[0].receiptSeed)
      },
    }).row],
  }, 'receipt_signature')
  // A key the operator never certified (a node or a partner signing its own receipts).
  expectForged({ actions: all, rowsP: [...rows, rowFor(P, extra, 0, { receipt: tag => receiptFor(extra, tag, { signer: h('rogue receipt key') }) }).row] }, 'certificate')
  // A certificate signed by another node's attest key.
  expectForged({ actions: all, rowsP: [...rows, rowFor(P, extra, 0).row], certs: [...CERTS.slice(1), certificate(ops[0], 500, ops[1].attestSk)] }, 'certificate')
  // Only a certificate 1,600 blocks after the receipt.
  expectForged({ actions: all, rowsP: [...rows, rowFor(P, extra, 0, { receipt: tag => receiptFor(extra, tag, { fields: { accepted_height: 890 } }) }).row], certs: [...CERTS.slice(1), certificate(ops[0], 2_500)] }, 'certificate_window')
})

test('tag, bucket, leaf, fee, kind and height mismatches void the period', () => {
  const actions = honest()
  const rows = actions.map(action => rowFor(P, action, 0).row)
  const extra: Action = { label: 'x', op: ops[1], height: 900 }
  const all = [...actions, extra]
  const r = h('r-extra')
  // Q's receipt replayed under P (its tag opens to Q, not P).
  const qTag = rowFor(Q, extra, 0, { r }).tag
  expectForged({ actions: all, rowsP: [...rows, craftRow(P, receiptFor(extra, qTag), r, 0)] }, 'tag')
  const pTag = rowFor(P, extra, 0, { r }).tag
  const receipt = receiptFor(extra, pTag)
  expectForged({ actions: all, rowsP: [...rows, craftRow(P, receipt, r, 0, { bucket: '31500000' })] }, 'bucket')
  expectForged({ actions: all, rowsP: [...rows, craftRow(P, receipt, r, 0, { leaf: toHex(h('other leaf')) })] }, 'leaf')
  const bigFee: Coin[] = [{ denom: 'rune', amount: '90000000' }]
  expectForged({ actions: all, rowsP: [...rows, rowFor(P, extra, 0, { receipt: tag => receiptFor(extra, tag, { fields: { fee: { policy_version: 3, bps: 15, coins: bigFee } } }) }).row] }, 'fee_mismatch')
  expectForged({ actions: all, rowsP: [...rows, rowFor(P, extra, 0, { receipt: tag => receiptFor(extra, tag, { fields: { kind: 'agent_execute' } }) }).row] }, 'kind_mismatch')
  expectForged({ actions: all, rowsP: [...rows, rowFor(P, extra, 0, { receipt: tag => receiptFor(extra, tag, { fields: { accepted_height: 950 } }) }).row] }, 'height_mismatch')
  expectForged({ actions: all, rowsP: [...rows, rowFor(P, extra, 0, { receipt: tag => receiptFor(extra, tag, { fields: { expiry_height: 999 } }) }).row] }, 'height_mismatch')
})

test('a seal the verifiers cannot open, or changed after sealing, voids the period', () => {
  const actions = honest()
  const rows = actions.map(action => rowFor(P, action, 0).row)
  const extra = { label: 'x', op: ops[2], height: 900 }
  const good = rowFor(P, extra, 0).row
  const sealedToStranger = craftRow(P, rowFor(P, extra, 0).receipt, h(`r-${P.slug}-x`), 0)
  const stranger = { ...sealedToStranger, sealed: toBase64(seal(new Uint8Array([1]), [VERIFIER_KEYS[1].map(() => 9)], new Uint8Array(32))) }
  expectForged({ actions: [...actions, extra], rowsP: [...rows, stranger] }, 'seal')
  const bytes = Buffer.from(good.sealed, 'base64')
  bytes[bytes.length - 1] ^= 1
  expectForged({ actions: [...actions, extra], rowsP: [...rows, { ...good, sealed: bytes.toString('base64') }] }, 'seal')
})

test('one action listed twice by one partner voids it (replay inside a tree)', () => {
  const actions = honest()
  const rows = actions.map(action => rowFor(P, action, 0).row)
  const again = rowFor(P, actions[0], 0, { r: h('another r') }).row
  expectForged({ actions, rowsP: [...rows, again] }, 'duplicate')
})

test('held duplicate relayed again under another id: both rows are cut, the node is flagged, nobody is struck', () => {
  const actions = honest()
  const rowsP = actions.map(action => rowFor(P, action, 0).row)
  const rowsQ = [rowFor(Q, actions[4], 0).row, ...honest(6, 'q').map(action => rowFor(Q, action, 0).row)]
  const result = runScenario({ actions: [...actions, ...honest(6, 'q')], rowsP, rowsQ })
  const p = verdictOf(result, P)
  const q = verdictOf(result, Q)
  assert.equal(p.status, 'pass')
  assert.equal(q.status, 'pass')
  assert.equal(p.strike || q.strike, false)
  assert.deepEqual(p.reasons, ['cut_contested'])
  assert.deepEqual(q.reasons, ['cut_contested'])
  assert.equal(p.cut, 1)
  assert.deepEqual(result.nodeFlags, [{ operator: actions[4].op.operator, flag: 'double_receipt' }])
})

test('pins: unpinned at the seed moves the statement on; a changed or withdrawn pin is a strike', () => {
  const actions = honest()
  const rowsP = actions.map(action => rowFor(P, action, 0).row)
  const unpinned = verdictOf(runScenario({ actions, rowsP, tweak: box => { box.atSeed = registryFor([P, Q]) } }), P)
  assert.deepEqual([unpinned.status, unpinned.strike], ['unpinned', false])
  const withdrawn = verdictOf(runScenario({ actions, rowsP, tweak: box => { box.registry = { ...box.registry, pins: [] } } }), P)
  assert.deepEqual([withdrawn.status, withdrawn.strike, withdrawn.reasons], ['void', true, ['pin_withdrawn']])
  const changed = verdictOf(runScenario({
    actions, rowsP, tweak: box => { box.atSeed = { ...box.atSeed, pins: box.atSeed.pins.map(pin => ({ ...pin, statement_sha256: toHex(h('other')) })) } },
  }), P)
  assert.deepEqual([changed.status, changed.strike, changed.reasons], ['void', true, ['pin_changed']])
})

test('statements: another key is no strike; inconsistent parts are; an ended entry is inactive', () => {
  const actions = honest()
  const rowsP = actions.map(action => rowFor(P, action, 0).row)
  const foreign = verdictOf(runScenario({ actions, rowsP, tweak: box => { box.submissions[0].statement = signBody(statementDigest, { ...box.submissions[0].statement }, h('someone else')) } }), P)
  assert.deepEqual([foreign.status, foreign.strike], ['statement_invalid', false])
  const inflated = verdictOf(runScenario({
    actions, rowsP, tweak: box => {
      const verifier = box.submissions[0].verifier!
      const { signature: _s, ...body } = verifier
      box.submissions[0].verifier = signBody(verifierStatementDigest, { ...body, bucket_total: (BigInt(body.bucket_total) * 10n).toString() }, P.seed)
    },
  }), P)
  assert.equal(inflated.status, 'void')
  assert.equal(inflated.strike, true)
  assert.ok(inflated.reasons.includes('rounding') || inflated.reasons.includes('sums'))
  const ended = registryFor([P, Q])
  ended.partners = ended.partners.map(entry => (entry.partner_id === P.id ? makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 1, payoutAddress: P.payout }) : entry))
  assert.throws(() => runScenario({ actions, rowsP, registry: ended }), /not active/)
})

test('samples: wrong indexes, wrong seed, a bad path, a missing neighbour and an unsorted tree void the period', () => {
  const actions = honest(30, 'p', 25)
  const rowsP = actions.map(action => rowFor(P, action, 0).row)
  const dropped = verdictOf(runScenario({ actions, rowsP, tweak: box => { box.submissions[0].sample!.rows.pop() } }), P)
  assert.deepEqual([dropped.status, dropped.reasons], ['void', ['bad_sample']])
  const seed = verdictOf(runScenario({ actions, rowsP, tweak: box => { box.submissions[0].sample!.seed = toHex(h('my seed')) } }), P)
  assert.deepEqual([seed.status, seed.reasons], ['void', ['bad_sample']])
  const path = verdictOf(runScenario({ actions, rowsP, tweak: box => { box.submissions[0].sample!.rows[0].path[0] = toHex(h('x')) } }), P)
  assert.deepEqual([path.status, path.reasons], ['void', ['bad_path']])
  const neighbour = verdictOf(runScenario({
    actions, rowsP, tweak: box => {
      const entry = box.submissions[0].sample!.rows.find(row => row.index + 1 < 30)!
      entry.neighbour = null
    },
  }), P)
  assert.deepEqual([neighbour.status, neighbour.reasons], ['void', ['bad_order']])

  // An unsorted tree (a partner hiding a duplicate): its own root and statement, honestly signed.
  const three = honest(3)
  const rows = three.map(action => rowFor(P, action, 0).row).sort((a, b) => (a.leaf < b.leaf ? 1 : -1))
  const leaves = rows.map(row => fromHex(row.leaf))
  const root = merkleNode(merkleNode(leaves[0], leaves[1]), leaves[2])
  const registry = registryFor([P, Q])
  const bucket = rows.reduce((sum, row) => sum + BigInt(row.bucket), 0n)
  const statement = signBody(statementDigest, { v: 1 as const, partner_id: P.id, period: 0, root: toHex(root), leaf_count: 3, rune_total: ladderFloor(bucket).toString(), payout_address: P.payout }, P.seed)
  const perOperator = [...new Set(rows.map(row => row.operator))].sort().map(operatorAddress => ({
    operator: operatorAddress, count: rows.filter(row => row.operator === operatorAddress).length,
    bucket_total: rows.filter(row => row.operator === operatorAddress).reduce((sum, row) => sum + BigInt(row.bucket), 0n).toString(),
  }))
  const verifier = signBody(verifierStatementDigest, { v: 1 as const, partner_id: P.id, period: 0, root: toHex(root), statement_sha256: statementSha256(statement), leaf_count: 3, bucket_total: bucket.toString(), per_operator: perOperator }, P.seed)
  const sample: SamplePackage = {
    v: 1, partner_id: P.id, period: 0, root: toHex(root), leaf_count: 3, seed: SEED,
    rows: indexesFor(SEED, P.id, toHex(root), 3, registry.sample).map(index => ({
      index, row: rows[index],
      path: index === 2 ? [toHex(merkleNode(leaves[0], leaves[1]))] : [toHex(leaves[index ^ 1]), toHex(leaves[2])],
      neighbour: index === 2 ? null : { leaf: rows[index + 1].leaf, path: index + 1 === 2 ? [toHex(merkleNode(leaves[0], leaves[1]))] : [toHex(leaves[(index + 1) ^ 1]), toHex(leaves[2])] },
    })),
  }
  const pinned = { ...registry, pins: [{ partner_id: P.id, period: 0, statement_sha256: statementSha256(statement) }] }
  const result = verifyAll({
    registry: pinned, registryAtSeed: pinned, ledger: indexLedger(ledgerText(0, three, { extraOperators: ops })), certificates: CERTS, verifierSecret: VERIFIER_A, seed: SEED,
  }, [{ statement, verifier, sample }])
  assert.deepEqual([result.verdicts[0].status, result.verdicts[0].reasons], ['void', ['bad_order']])
})

test('verification needs the whole period ledger', () => {
  const actions = honest()
  const registry = registryFor([P])
  const submitted = submit(registry, P, 0, actions.map(action => rowFor(P, action, 0).row))
  const ledger = ledgerText(0, actions, { extraOperators: ops }).split('\n').filter(line => !line.includes('"t":"tail"')).join('\n')
  assert.throws(() => verifyAll({
    registry: submitted.registry, registryAtSeed: submitted.registry, ledger: indexLedger(ledger), certificates: CERTS, verifierSecret: VERIFIER_A, seed: SEED,
  }, [submitted.submission]), /incomplete/)
})
