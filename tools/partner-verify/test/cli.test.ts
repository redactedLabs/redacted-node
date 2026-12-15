/**
 * The CLI end to end through `run()` in a temp folder: keys, registry entry and check, statements, pin, ledger hash, sample, rows verify,
 * caps, payout, report (twice: same bytes), dispute. Every output and every published file is scanned: no row, leaf, sealed opening,
 * `action_ref`, `r`, tag or receipt signature appears in any of them.
 */
import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { run } from '../src/cli'
import { jcs, toHex } from '../src/format'
import { makeEntry } from '../src/registry'
import { Action, certificate, ledgerText, operator, partner, registryFor, rowFor, SEED, VERIFIER_A } from './fixtures'

const ops = [0, 1, 2, 3].map(operator)
const P = partner('acme')
const Q = partner('beta')

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'partner-cli-'))
  const at = (...parts: string[]) => join(dir, ...parts)
  const outputs: string[] = []
  const cli = async (...argv: string[]) => {
    const lines: string[] = []
    const code = await run(argv, line => lines.push(line))
    outputs.push(...lines)
    let json: any
    try { json = JSON.parse(lines[lines.length - 1]) } catch { json = undefined }
    return { code, json }
  }
  return { dir, at, cli, outputs }
}

const actionsOf = (prefix: string, count: number): Action[] => Array.from({ length: count }, (_, index) => ({ label: `${prefix}${index}`, op: ops[index % 3], height: 100 + 40 * index }))

/** A whole period: registry, keys, rows of two partners, ledger, certificates, statements, pins and samples, all through the CLI. */
const world = async () => {
  const env = setup()
  const { at, cli } = env
  writeFileSync(at('p.hex'), `${toHex(P.seed)}\n`)
  writeFileSync(at('q.hex'), `${toHex(Q.seed)}\n`)
  writeFileSync(at('va.hex'), `${toHex(VERIFIER_A)}\n`)
  writeFileSync(at('registry.json'), `${jcs(registryFor([P, Q], { min_payout_rune: '1000000' }))}\n`)
  const aP = actionsOf('p', 8)
  const aQ = actionsOf('q', 5)
  const rowsP = aP.map(action => rowFor(P, action, 0))
  const rowsQ = aQ.map(action => rowFor(Q, action, 0))
  writeFileSync(at('rows-p.jsonl'), rowsP.map(item => `${jcs(item.row)}\n`).join(''))
  writeFileSync(at('rows-q.jsonl'), rowsQ.map(item => `${jcs(item.row)}\n`).join(''))
  writeFileSync(at('ledger.jsonl'), ledgerText(0, [...aP, ...aQ], { extraOperators: ops }))
  writeFileSync(at('certs.json'), `${jcs(ops.map(op => certificate(op, 500)))}\n`)
  writeFileSync(at('ozone.json'), `${jcs({ [P.payout]: 'clear', [Q.payout]: 'clear' })}\n`)
  let registry = 'registry.json'
  for (const [p, key, rows] of [[P, 'p.hex', 'rows-p.jsonl'], [Q, 'q.hex', 'rows-q.jsonl']] as const) {
    const built = await cli('statement', 'build', '--registry', at(registry), '--key', at(key), '--period', '0', '--rows', at(rows), '--out-dir', at('subs', p.id))
    assert.equal(built.code, 0)
    assert.equal(built.json.partner_id, p.id)
    const next = `registry-${p.slug}.json`
    assert.equal((await cli('statement', 'pin', '--registry', at(registry), '--statement', at('subs', p.id, 'statement.public.json'), '--out', at(next))).code, 0)
    registry = next
  }
  for (const [p, rows] of [[P, 'rows-p.jsonl'], [Q, 'rows-q.jsonl']] as const) {
    const sampled = await cli('sample', '--registry', at(registry), '--verifier', at('subs', p.id, 'statement.verifier.json'), '--rows', at(rows), '--seed', SEED,
      '--out', at('subs', p.id, 'sample.json'))
    assert.equal(sampled.code, 0)
  }
  const secrets = [...rowsP, ...rowsQ].flatMap(item => [item.row.leaf, item.row.sealed, item.receipt.action_ref, toHex(item.r), toHex(item.tag), item.receipt.signature])
  const common = ['--registry', at(registry), '--ledger', at('ledger.jsonl'), '--certs', at('certs.json'), '--verifier-key', at('va.hex')]
  return { ...env, registry: at(registry), secrets, common, rowsP }
}

const scan = (texts: readonly string[], secrets: readonly string[]) => {
  for (const text of texts) {
    for (const secret of secrets) assert.ok(!text.includes(secret), `no row data in ${text.slice(0, 60)}…`)
    assert.ok(!/"(leaf|sealed|action_ref|rows|index|r|tag)":/.test(text), `no row field in ${text.slice(0, 60)}…`)
  }
}

test('keys gen writes a private key file once and prints only the public half', async () => {
  const { at, cli } = setup()
  const statement = await cli('keys', 'gen', '--kind', 'statement', '--out', at('s.hex'))
  assert.match(statement.json.partner_id, /^[0-9a-f]{64}$/)
  assert.equal(statSync(at('s.hex')).mode & 0o777, 0o600)
  assert.ok(!JSON.stringify(statement.json).includes(readFileSync(at('s.hex'), 'utf8').trim()))
  await assert.rejects(cli('keys', 'gen', '--kind', 'statement', '--out', at('s.hex')), /refusing to overwrite/)
  assert.match((await cli('keys', 'gen', '--kind', 'verifier', '--out', at('v.hex'))).json.seal_key, /^[0-9a-f]{64}$/)
  await assert.rejects(cli('bogus'), /unknown command/)
})

test('registry entry and registry check', async () => {
  const { at, cli } = setup()
  writeFileSync(at('p.hex'), `${toHex(P.seed)}\n`)
  const entry = await cli('registry', 'entry', '--key', at('p.hex'), '--slug', 'acme', '--from-period', '0', '--payout', P.payout)
  assert.deepEqual(entry.json, makeEntry({ statementSeed: P.seed, slug: 'acme', fromPeriod: 0, payoutAddress: P.payout }))
  const registry = registryFor([P, Q])
  writeFileSync(at('ok.json'), `${jcs(registry)}\n`)
  assert.deepEqual(await cli('registry', 'check', at('ok.json')), { code: 0, json: { ok: true, partners: 2 } })
  writeFileSync(at('pretty.json'), JSON.stringify(registry, null, 2))
  const pretty = await cli('registry', 'check', at('pretty.json'))
  assert.equal(pretty.code, 1)
  assert.equal(pretty.json.issues[0].code, 'not_canonical')
  writeFileSync(at('withdrawn.json'), `${jcs(registryFor([P]))}\n`)
  const removed = await cli('registry', 'check', at('withdrawn.json'), '--previous', at('ok.json'))
  assert.equal(removed.code, 1)
  assert.ok(removed.json.issues.some((issue: { code: string }) => issue.code === 'partner_removed'))
})

test('pins, ledger hashes and samples', async () => {
  const { at, cli, registry, rowsP } = await world()
  const statement = at('subs', P.id, 'statement.public.json')
  assert.deepEqual((await cli('statement', 'pin', '--check', '--registry-at-seed', registry, '--registry', registry, '--statement', statement)).json.pin, 'pinned')
  const late = await cli('statement', 'pin', '--check', '--registry-at-seed', at('registry.json'), '--registry', registry, '--statement', statement)
  assert.deepEqual([late.code, late.json.pin], [1, 'unpinned'])
  writeFileSync(at('copy.jsonl'), readFileSync(at('ledger.jsonl')))
  assert.equal((await cli('ledger', 'hash', at('ledger.jsonl'), at('copy.jsonl'))).json.agree, true)
  writeFileSync(at('other.jsonl'), readFileSync(at('ledger.jsonl'), 'utf8').replace('"code":0', '"code":5'))
  const disagree = await cli('ledger', 'hash', at('ledger.jsonl'), at('other.jsonl'))
  assert.deepEqual([disagree.code, disagree.json.agree], [1, false])
  const verifier = JSON.parse(readFileSync(at('subs', P.id, 'statement.verifier.json'), 'utf8'))
  const indexes = await cli('sample', 'indexes', '--registry', registry, '--seed', SEED, '--partner', P.id, '--root', verifier.root, '--count', String(rowsP.length))
  const sample = JSON.parse(readFileSync(at('subs', P.id, 'sample.json'), 'utf8'))
  assert.deepEqual(indexes.json.indexes, sample.rows.map((row: { index: number }) => row.index))
  writeFileSync(at('seeds.jsonl'), `${jcs({ period: 1, height: 1_000 + 28_900, hash: SEED })}\n`)
  await assert.rejects(cli('sample', '--registry', registry, '--verifier', at('subs', P.id, 'statement.verifier.json'), '--rows', at('rows-p.jsonl'),
    '--seeds', at('seeds.jsonl'), '--out', at('x.json')), /no seed for period 0/)
})

test('rows verify, caps, payout and report: every partner passes, the report is deterministic and prints no row', async () => {
  const { at, cli, common, secrets, outputs } = await world()
  const verify = await cli('rows', 'verify', ...common, '--registry-at-seed', common[1], '--seed', SEED, '--submissions', at('subs'), '--out', at('verdicts.json'))
  assert.equal(verify.code, 0)
  assert.deepEqual(verify.json.verdicts.map((verdict: { status: string }) => verdict.status), ['pass', 'pass'])
  const caps = await cli('caps', '--registry', common[1], '--ledger', at('ledger.jsonl'), '--verdicts', at('verdicts.json'), '--out', at('credits.json'))
  assert.equal(caps.json.partners, 2)
  const payoutArgs = ['--registry', common[1], '--ledger', at('ledger.jsonl'), '--verdicts', at('verdicts.json'), '--credits', at('credits.json'), '--out-dir', at('pay')]
  await assert.rejects(cli('payout', ...payoutArgs), /screened with Ozone/)
  const payout = await cli('payout', ...payoutArgs, '--ozone-verdicts', at('ozone.json'))
  assert.equal(payout.json.paid, 2)
  const proposal = JSON.parse(readFileSync(at('pay', 'proposal.json'), 'utf8'))
  assert.equal(proposal.propose.msgs.length, 2)

  const reportArgs = [...common, '--registry-at-seed', common[1], '--seed', SEED, '--submissions', at('subs'), '--ozone-verdicts', at('ozone.json')]
  const first = await cli('report', ...reportArgs, '--out-dir', at('report-1'))
  const second = await cli('report', ...reportArgs, '--out-dir', at('report-2'))
  assert.equal(first.json.check, true)
  assert.equal(first.json.report_sha256, second.json.report_sha256)
  assert.equal(readFileSync(at('report-1', 'report.json'), 'utf8'), readFileSync(at('report-2', 'report.json'), 'utf8'))
  const report = JSON.parse(readFileSync(at('report-1', 'report.json'), 'utf8'))
  assert.deepEqual(report.partners.map((entry: { outcome: string }) => entry.outcome), ['paid', 'paid'])
  assert.equal(JSON.parse(readFileSync(at('report-1', 'proposal.json'), 'utf8')).propose.description, `Report sha256 ${first.json.report_sha256}.`)

  const published = [
    ...['report.json', 'proposal.json', 'carry.json', 'strikes.json'].map(name => readFileSync(at('report-1', name), 'utf8')),
    ...readdirSync(at('pay')).map(name => readFileSync(at('pay', name), 'utf8')),
    readFileSync(at('verdicts.json'), 'utf8'), readFileSync(at('credits.json'), 'utf8'), ...outputs,
  ]
  scan(published, secrets)
  // The control: the scan does find row data where it belongs (the partner's own row file, the sealed sample package).
  assert.throws(() => scan([readFileSync(at('rows-p.jsonl'), 'utf8')], secrets))
  assert.throws(() => scan([readFileSync(at('subs', P.id, 'sample.json'), 'utf8')], secrets))
})

test('a forged row in one submission voids only that partner and is reported without the row', async () => {
  const { at, cli, common, secrets } = await world()
  // Q's sampled rows replaced by P's (a replay under another id): Q's sample no longer matches its own tree.
  const sampleQ = JSON.parse(readFileSync(at('subs', Q.id, 'sample.json'), 'utf8'))
  const sampleP = JSON.parse(readFileSync(at('subs', P.id, 'sample.json'), 'utf8'))
  sampleQ.rows[0].row = sampleP.rows[0].row
  writeFileSync(at('subs', Q.id, 'sample.json'), `${jcs(sampleQ)}\n`)
  const result = await cli('report', ...common, '--registry-at-seed', common[1], '--seed', SEED, '--submissions', at('subs'), '--ozone-verdicts', at('ozone.json'),
    '--out-dir', at('report'))
  assert.equal(result.code, 0)
  const report = JSON.parse(readFileSync(at('report', 'report.json'), 'utf8'))
  const q = report.partners.find((entry: { partner_id: string }) => entry.partner_id === Q.id)
  assert.deepEqual([q.status, q.strike, q.outcome, q.strikes], ['void', true, 'void', 1])
  assert.equal(report.partners.find((entry: { partner_id: string }) => entry.partner_id === P.id).status, 'pass')
  scan([readFileSync(at('report', 'report.json'), 'utf8')], secrets)
})

test('dispute: the partner signs a claim and hands over the rows; the verifiers publish one verdict per index', async () => {
  const { at, cli, common, secrets, outputs } = await world()
  const verifier = at('subs', P.id, 'statement.verifier.json')
  assert.equal((await cli('dispute', 'make', '--key', at('p.hex'), '--period', '0', '--filed-period', '1', '--indices', '0,3', '--out', at('claim.json'))).code, 0)
  assert.equal((await cli('dispute', 'rows', '--verifier', verifier, '--rows', at('rows-p.jsonl'), '--indices', '0,3', '--out', at('drows.json'))).code, 0)
  const checked = await cli('dispute', 'check', '--claim', at('claim.json'), ...common, '--verifier-statement', verifier, '--rows', at('drows.json'))
  assert.deepEqual(checked.json, { partner_id: P.id, period: 0, verdicts: [{ index: 0, verdict: 'valid' }, { index: 3, verdict: 'valid' }] })
  scan(outputs.filter(line => line.includes('verdicts')).map(line => line.replace(/"index":\d+,/g, '')), secrets)
  // Filed too late, or by someone else.
  await cli('dispute', 'make', '--key', at('p.hex'), '--period', '0', '--filed-period', '3', '--indices', '0,3', '--out', at('late.json'))
  await assert.rejects(cli('dispute', 'check', '--claim', at('late.json'), ...common, '--verifier-statement', verifier, '--rows', at('drows.json')), /window/)
  await cli('dispute', 'make', '--key', at('q.hex'), '--period', '0', '--filed-period', '1', '--indices', '0,3', '--out', at('other.json'))
  await assert.rejects(cli('dispute', 'check', '--claim', at('other.json'), ...common, '--verifier-statement', verifier, '--rows', at('drows.json')), /not the statement/)
})
