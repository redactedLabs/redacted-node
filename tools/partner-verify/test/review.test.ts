/**
 * Independent verification (VERIFY-partner-cli.md): cases the first test pass did not cover, each one reproduced against the code before
 * its fix.
 * - R1: a copy of an action relayed by another node under another partner's tag is cut by the relayer check alone; it never knocks out the
 *   honest partner's landed row, and it flags no node (partner-spec §8 "Copy relayed by another node").
 * - R2: an entry ended or moved after the seed, so that a pinned period reads "inactive", is a withdrawal: void and a strike.
 * - R3: the registry's append-only check refuses an edited entry (only `until_period` may be set, and never before a pinned period).
 * - R4: the collector refuses a block whose results do not cover every transaction (fail closed, never "landed").
 * - R5: `dispute check` takes only the pinned, partner-signed verifier part and the claim's own, complete period ledger.
 * - R6: the "inactive" branch of rows verify itself (the first pass only tested that statement build refuses).
 */
import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ChainBlock, ChainSource, collect, Pool } from '../src/collect'
import { checkDispute, makeDispute } from '../src/dispute'
import { ReceiptKeyCertificate, signBody, toBase64, toHex, verifierStatementDigest } from '../src/format'
import { indexLedger, SnapshotNode } from '../src/ledger'
import { encodeExecuteContract, encodeTx, MSG_EXECUTE_CONTRACT } from '../src/protobuf'
import { checkRegistry, makeEntry, Registry } from '../src/registry'
import { packageFor } from '../src/sample'
import { buildStatements, pinStatement } from '../src/statement'
import { PartnerVerdict, Submission, verifyAll, VerifyContext } from '../src/verify'
import {
  Action, addr, certificate, h, ledgerText, operator, Partner, partner, PROXY, receiptFor, registryFor, rowFor, SEED, signatureOf, submit, VERIFIER_A,
} from './fixtures'

const P = partner('acme')
const Q = partner('beta')
const ops = [operator(0), operator(1), operator(2), operator(3)]
const CERTS: ReceiptKeyCertificate[] = ops.map(op => certificate(op, 500))
const honest = (count = 12, prefix = 'p'): Action[] => Array.from({ length: count }, (_, index) => ({ label: `${prefix}${index}`, op: ops[index % 3], height: 100 + 50 * index }))
const verdictOf = (result: { verdicts: PartnerVerdict[] }, p: Partner) => result.verdicts.find(verdict => verdict.partner_id === p.id)!

const verifyWith = (actions: Action[], parts: Array<[Partner, ReturnType<typeof rowFor>['row'][]]>, tweak?: (box: { registry: Registry; atSeed: Registry; submissions: Submission[] }) => void) => {
  let registry = registryFor([P, Q])
  const submissions: Submission[] = []
  for (const [p, rows] of parts) {
    const submitted = submit(registry, p, 0, rows)
    registry = submitted.registry
    submissions.push(submitted.submission)
  }
  const box = { registry, atSeed: registry, submissions }
  tweak?.(box)
  const ctx: VerifyContext = {
    registry: box.registry, registryAtSeed: box.atSeed, ledger: indexLedger(ledgerText(0, actions, { extraOperators: ops })), certificates: CERTS,
    verifierSecret: VERIFIER_A, seed: SEED,
  }
  return verifyAll(ctx, box.submissions)
}

test('R1: a mempool copy at another node under another tag cuts only itself; the landed row stands and no node is flagged', () => {
  const actions = honest()
  const rowsP = actions.map(action => rowFor(P, action, 0).row)
  // actions[4] landed at ops[1]. Q copied the signed message from the mempool and relayed it to ops[3] under its own tag: ops[3] signed a
  // valid receipt, but its transaction never landed (the action landed at ops[1] first).
  const copy = { ...actions[4], op: ops[3] }
  const rowsQ = [rowFor(Q, copy, 0).row, ...honest(6, 'q').map(action => rowFor(Q, action, 0).row)]
  const result = verifyWith([...actions, ...honest(6, 'q')], [[P, rowsP], [Q, rowsQ]])
  const p = verdictOf(result, P)
  const q = verdictOf(result, Q)
  assert.deepEqual([p.status, p.strike, p.cut, p.reasons], ['pass', false, 0, []], 'the landing partner keeps its row')
  assert.deepEqual([q.status, q.strike, q.cut, q.reasons], ['pass', false, 1, ['cut_other_operator']])
  assert.deepEqual(result.nodeFlags, [], 'neither the landing node nor the copying node signed two receipts for one landed action')
})

test('R1: two landed claims of one action are still contested, and only the landing node is flagged', () => {
  const actions = honest()
  const rowsP = actions.map(action => rowFor(P, action, 0).row)
  const rowsQ = [rowFor(Q, actions[4], 0).row, ...honest(6, 'q').map(action => rowFor(Q, action, 0).row)]
  const result = verifyWith([...actions, ...honest(6, 'q')], [[P, rowsP], [Q, rowsQ]])
  assert.deepEqual(verdictOf(result, P).reasons, ['cut_contested'])
  assert.deepEqual(verdictOf(result, Q).reasons, ['cut_contested'])
  assert.deepEqual(result.nodeFlags, [{ operator: actions[4].op.operator, flag: 'double_receipt' }])
})

test('R2: an entry ended after the seed so that its pinned period reads inactive is a withdrawal (void and a strike)', () => {
  const actions = honest()
  // A forged row the partner learns about after S; it then re-signs its entry to start one period later.
  const forgedRow = rowFor(P, { label: 'x', op: ops[0], height: 900 }, 0, {
    receipt: tag => {
      const receipt = receiptFor({ label: 'x', op: ops[0], height: 900 }, tag)
      const bytes = Buffer.from(receipt.signature, 'base64')
      bytes[0] ^= 1
      return { ...receipt, signature: bytes.toString('base64') }
    },
  }).row
  const rowsP = [...actions.map(action => rowFor(P, action, 0).row), forgedRow]
  const baseline = verdictOf(verifyWith([...actions, { label: 'x', op: ops[0], height: 900 }], [[P, rowsP]]), P)
  assert.deepEqual([baseline.status, baseline.strike], ['void', true])
  const moved = verdictOf(verifyWith([...actions, { label: 'x', op: ops[0], height: 900 }], [[P, rowsP]], box => {
    const later = makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 1, payoutAddress: P.payout })
    box.registry = { ...box.registry, partners: box.registry.partners.map(entry => (entry.partner_id === P.id ? later : entry)) }
  }), P)
  assert.deepEqual([moved.status, moved.strike, moved.reasons], ['void', true, ['entry_withdrawn']])
})

test('R6: an entry that was already inactive at the seed is inactive (no strike)', () => {
  const actions = honest()
  const rowsP = actions.map(action => rowFor(P, action, 0).row)
  const result = verifyWith(actions, [[P, rowsP]], box => {
    const later = makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 1, payoutAddress: P.payout })
    const swap = (registry: Registry): Registry => ({ ...registry, partners: registry.partners.map(entry => (entry.partner_id === P.id ? later : entry)) })
    box.registry = swap(box.registry)
    box.atSeed = swap(box.atSeed)
  })
  const verdict = verdictOf(result, P)
  assert.deepEqual([verdict.status, verdict.strike, verdict.reasons], ['inactive', false, ['inactive']])
})

test('R3: registry check --previous: entries are append-only, only until_period may be set, never before a pinned period', () => {
  const codes = (value: unknown, previous: Registry) => checkRegistry(value, { previous }).map(issue => issue.code)
  const base = registryFor([P])
  const pinned: Registry = { ...base, pins: [{ partner_id: P.id, period: 3, statement_sha256: toHex(h('s')) }] }
  const swap = (entry: ReturnType<typeof makeEntry>): Registry => ({ ...pinned, partners: [entry] })
  assert.deepEqual(codes(swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 0, untilPeriod: 3, payoutAddress: P.payout })), pinned), [], 'ending at the last pinned period')
  assert.deepEqual(codes(swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 0, untilPeriod: 9, payoutAddress: P.payout })), pinned), [])
  assert.ok(codes(swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 0, untilPeriod: 2, payoutAddress: P.payout })), pinned).includes('entry_changed'), 'ended before a pinned period')
  assert.ok(codes(swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 4, payoutAddress: P.payout })), pinned).includes('entry_changed'), 'start moved')
  assert.ok(codes(swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 0, payoutAddress: addr('elsewhere') })), pinned).includes('entry_changed'), 'payout moved in place')
  assert.ok(codes(swap(makeEntry({ statementSeed: P.seed, slug: 'renamed', fromPeriod: 0, payoutAddress: P.payout })), pinned).includes('entry_changed'), 'slug changed')
  const ended: Registry = swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 0, untilPeriod: 5, payoutAddress: P.payout }))
  assert.deepEqual(codes(swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 0, untilPeriod: 6, payoutAddress: P.payout })), ended), [], 'an end may move later')
  assert.ok(codes(swap(makeEntry({ statementSeed: P.seed, slug: P.slug, fromPeriod: 0, untilPeriod: 2, payoutAddress: P.payout })), ended).includes('entry_changed'), 'never before a pin')
  assert.deepEqual(codes(ended, ended), [])
})

test('R3: two entries cannot rotate from one old entry', () => {
  const next = partner('acme-new')
  const other = partner('acme-fork')
  const old = makeEntry({ statementSeed: P.seed, slug: 'acme', fromPeriod: 0, untilPeriod: 4, payoutAddress: P.payout })
  const a = makeEntry({ statementSeed: next.seed, slug: 'acme-new', fromPeriod: 5, payoutAddress: next.payout, rotateFrom: { partnerId: P.id, oldSeed: P.seed } })
  const b = makeEntry({ statementSeed: other.seed, slug: 'acme-fork', fromPeriod: 5, payoutAddress: other.payout, rotateFrom: { partnerId: P.id, oldSeed: P.seed } })
  const registry = { ...registryFor([]), partners: [old, a, b].sort((x, y) => (x.partner_id < y.partner_id ? -1 : 1)) }
  assert.ok(checkRegistry(registry).map(issue => issue.code).includes('rotation'))
})

class ShortResults implements ChainSource {
  async latestHeight() { return 12 }
  async block(height: number): Promise<ChainBlock> {
    const msg = {
      account_call: {
        account: addr('acct', 32), nonce: 1, key: 'full', calls: [], expiry_height: 9_999, signature: toBase64(signatureOf(`b${height}`)),
        fee_authorization: { policy_version: 3, protocol_fee_bps: 15, protocol_fees: [{ denom: 'rune', amount: '30000000' }] },
      },
    }
    const txs = height === 10 ? [encodeTx([{ typeUrl: MSG_EXECUTE_CONTRACT, value: encodeExecuteContract({ sender: ops[0].relayer, contract: PROXY, msg: Buffer.from(JSON.stringify(msg)), funds: [] }) }])] : []
    // The RPC lost the results of block 10: one transaction, no result for it.
    return { height, hash: toHex(h(`block-${height}`)).toUpperCase(), txs, codes: [] }
  }
  async nodes(): Promise<SnapshotNode[]> { return [{ operator: ops[0].operator, attest_vk: toHex(ops[0].attestVk), relayers: [ops[0].relayer] }] }
  async feeShareBps() { return 1_000 }
  async pools(): Promise<Pool[]> { return [] }
}

test('R4: a block whose results do not cover its transactions stops the collector instead of counting them as landed', async () => {
  const out = mkdtempSync(join(tmpdir(), 'partner-review-'))
  await assert.rejects(collect({ registry: registryFor([]), source: new ShortResults(), outDir: out, from: 0 }), /results/)
})

test('R5: dispute check takes only the pinned, partner-signed verifier part, and the claim period\'s complete ledger', () => {
  const actions = honest()
  const rows = actions.map(action => rowFor(P, action, 0).row)
  let registry = registryFor([P, Q])
  const built = buildStatements({ registry, statementSeed: P.seed, period: 0, rows })
  registry = pinStatement(registry, built.public)
  const claim = makeDispute(P.seed, { partner_id: P.id, period: 0, filed_period: 1, indices: [0, 3] })
  const ctx = (text = ledgerText(0, actions, { extraOperators: ops })): VerifyContext => ({
    registry, registryAtSeed: registry, ledger: indexLedger(text), certificates: CERTS, verifierSecret: VERIFIER_A, seed: SEED,
  })
  const pkg = packageFor({ verifier: built.verifier, rows, indexes: [0, 3], seed: '00'.repeat(32) })
  assert.deepEqual(checkDispute(ctx(), claim, built.verifier, pkg).verdicts.map(item => item.verdict), ['valid', 'valid'])

  // A verifier part the partner never signed, or one of another tree than the pinned statement.
  const { signature: _signature, ...body } = built.verifier
  const unsigned = signBody(verifierStatementDigest, body, h('someone else'))
  assert.throws(() => checkDispute(ctx(), claim, unsigned, pkg), /signed/)
  const fewer = rows.slice(0, 10)
  const rebuilt = buildStatements({ registry: registryFor([P, Q]), statementSeed: P.seed, period: 0, rows: fewer })
  const rebuiltPkg = packageFor({ verifier: rebuilt.verifier, rows: fewer, indexes: [0, 3], seed: '00'.repeat(32) })
  assert.throws(() => checkDispute(ctx(), claim, rebuilt.verifier, rebuiltPkg), /pinned/)
  // Another period's ledger, or an incomplete one.
  assert.throws(() => checkDispute(ctx(ledgerText(1, [], { extraOperators: ops })), claim, built.verifier, pkg), /period/)
  const cut = ledgerText(0, actions, { extraOperators: ops }).split('\n').filter(line => !line.includes('"t":"tail"')).join('\n')
  assert.throws(() => checkDispute(ctx(cut), claim, built.verifier, pkg), /incomplete/)
})
