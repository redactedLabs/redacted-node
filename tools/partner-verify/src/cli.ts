/**
 * `redacted-partner-verify`: the open CLI of the partner revenue share (partner-spec §5, §10 T1). Run `redacted-partner-verify help`.
 *
 * Secret keys are files of 64 lowercase hex characters (32 bytes): an Ed25519 seed for a partner's statement key, an X25519 secret for a
 * verifier. The CLI never prints a secret, a row, an index of a verified row, a leaf or an `action_ref` to its output.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

import { computeCaps, PartnerCredit } from './caps'
import { collect, HttpChainSource, seedFromFile } from './collect'
import { makeDispute, checkDispute, parseDispute } from './dispute'
import {
  ed25519PublicKey, jcs, parseCertificate, parsePublicStatement, parseVerifierStatement, partnerIdOf, ReceiptKeyCertificate, statementSha256, toHex,
  x25519PublicKey,
} from './format'
import { indexLedger, ledgerSha256 } from './ledger'
import { fromHex32, sha256, utf8 } from './nodePrimitives'
import { CarryState, commandScreen, computePayouts, fileScreen, proposalOf, removalProposed, Screen, StrikeState } from './payout'
import { checkRegistry, makeEntry, parseRegistry, Registry, RegistryError } from './registry'
import { reportSha256, runReport } from './report'
import { buildSample, indexesFor, packageFor, parseSamplePackage } from './sample'
import { buildStatements, pinStatement, pinStatus } from './statement'
import { PartnerVerdict, publicVerdict, Submission, verifyAll } from './verify'

export class UsageError extends Error {}

type Args = { positional: string[]; options: Map<string, string[]>; flags: Set<string> }

const FLAGS = new Set(['follow', 'check', 'json'])

export const parseArgs = (argv: readonly string[]): Args => {
  const args: Args = { positional: [], options: new Map(), flags: new Set() }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      args.positional.push(token)
      continue
    }
    const name = token.slice(2)
    if (FLAGS.has(name)) {
      args.flags.add(name)
      continue
    }
    const value = argv[++index]
    if (value === undefined) throw new UsageError(`--${name} needs a value`)
    args.options.set(name, [...(args.options.get(name) ?? []), value])
  }
  return args
}

const one = (args: Args, name: string): string => {
  const values = args.options.get(name)
  if (!values || values.length !== 1) throw new UsageError(`give --${name} once`)
  return values[0]
}
const maybe = (args: Args, name: string): string | undefined => args.options.get(name)?.[0]
const many = (args: Args, name: string): string[] => args.options.get(name) ?? []
const int = (value: string, name: string): number => {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new UsageError(`--${name} is a whole number`)
  return Number(value)
}

const read = (path: string): string => readFileSync(path, 'utf8')
const readJson = (path: string): unknown => JSON.parse(read(path))
const write = (path: string, value: unknown): void => writeFileSync(path, `${jcs(value)}\n`)
const readSecret = (path: string): Uint8Array => {
  const text = read(path).trim()
  if (!/^[0-9a-f]{64}$/.test(text)) throw new UsageError(`${path} is not a 32-byte hex key`)
  return fromHex32(text)
}
const loadRegistry = (path: string): Registry => parseRegistry(read(path))
const readJsonLines = (path: string): unknown[] => read(path).split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
const seedOf = (args: Args, period: number): string => {
  const direct = maybe(args, 'seed')
  if (direct) return direct
  const seeds = maybe(args, 'seeds')
  if (!seeds) throw new UsageError('give --seed or --seeds')
  const seed = seedFromFile(read(seeds), period)
  if (!seed) throw new UsageError(`no seed for period ${period} yet (S has not been collected)`)
  return seed
}
const certificatesOf = (args: Args): ReceiptKeyCertificate[] => many(args, 'certs').flatMap(path => {
  const value = readJson(path)
  if (!Array.isArray(value)) throw new UsageError(`${path} is a JSON list of certificates`)
  return value.map(parseCertificate)
})

const submissionsOf = (dir: string): Submission[] => readdirSync(dir).filter(name => /^[0-9a-f]{64}$/.test(name)).sort().map(name => {
  const base = join(dir, name)
  const statement = parsePublicStatement(readJson(join(base, 'statement.public.json')))
  if (statement.partner_id !== name) throw new UsageError(`${base}: the folder is not the statement's partner`)
  const verifierPath = join(base, 'statement.verifier.json')
  const samplePath = join(base, 'sample.json')
  return {
    statement,
    verifier: existsSync(verifierPath) ? parseVerifierStatement(readJson(verifierPath)) : null,
    sample: existsSync(samplePath) ? parseSamplePackage(readJson(samplePath)) : null,
  }
})

const screenOf = (args: Args): Screen => {
  const command = maybe(args, 'ozone-cmd')
  const file = maybe(args, 'ozone-verdicts')
  if (command && file) throw new UsageError('give --ozone-cmd or --ozone-verdicts, not both')
  if (command) return commandScreen(command, many(args, 'ozone-arg'))
  if (file) return fileScreen(readJson(file) as Record<string, string>)
  throw new UsageError('payouts are screened with Ozone first: give --ozone-cmd <command> or --ozone-verdicts <file>')
}

const stateOf = <T>(path: string | undefined): T => (path && existsSync(path) ? (readJson(path) as T) : ({} as T))

/** Local verdicts without rows (they carry per-operator numbers: verifiers only). */
const localVerdicts = (verdicts: readonly PartnerVerdict[]) => verdicts.map(verdict => ({ ...publicVerdict(verdict), verifier: verdict.verifier }))
const restoreVerdicts = (value: unknown): PartnerVerdict[] => (value as Array<Omit<PartnerVerdict, 'rows'>>).map(verdict => ({ ...verdict, rows: [] }))
const creditsJson = (credits: readonly PartnerCredit[]) => credits.map(credit => ({
  partner_id: credit.partner_id, credit: credit.credit.toString(), operators: credit.operators,
  nodes: credit.nodes.map(node => ({ operator: node.operator, claimed: node.claimed.toString(), counted: node.counted.toString(), floor: node.floor.toString(),
    cap: node.cap === null ? null : node.cap.toString(), credit: node.credit.toString() })),
}))
const creditsFrom = (value: unknown): PartnerCredit[] => (value as ReturnType<typeof creditsJson>).map(credit => ({
  partner_id: credit.partner_id, credit: BigInt(credit.credit), operators: credit.operators,
  nodes: credit.nodes.map(node => ({ operator: node.operator, claimed: BigInt(node.claimed), counted: BigInt(node.counted), floor: BigInt(node.floor),
    cap: node.cap === null ? null : BigInt(node.cap), credit: BigInt(node.credit) })),
}))

export const HELP = `redacted-partner-verify: the partner revenue-share CLI (partner-spec §5)

  keys gen --kind statement|verifier --out <secret.hex>
  registry entry --key <statement.hex> --slug <slug> --from-period <p> --payout <thor1…> [--until-period <p>] [--rotate-from <partner_id> --old-key <old.hex>]
  registry check <registry.json> [--previous <registry.json>]
  collect --rpc <url> --lcd <url> --registry <registry.json> --out-dir <dir> [--from <h>] [--to <h>] [--follow] [--poll-ms <ms>]
  ledger hash <period.jsonl> [<other collector's period.jsonl> …]
  statement build --registry <r> --key <statement.hex> --period <p> --rows <rows.jsonl> --out-dir <dir>
  statement pin --registry <r> --statement <statement.public.json> --out <registry.json>
  statement pin --check --registry-at-seed <r> --registry <r> --statement <statement.public.json>
  sample --registry <r> --verifier <statement.verifier.json> --rows <rows.jsonl> (--seed <hex> | --seeds <seeds.jsonl>) --out <sample.json>
  sample indexes --registry <r> --seed <hex> --partner <id> --root <hex> --count <n>
  rows verify --registry <r> --registry-at-seed <r> --ledger <period.jsonl> [--other-ledger <jsonl>…] (--seed | --seeds) --certs <certs.json>…
              --verifier-key <secret.hex> --submissions <dir> --out <verdicts.json>
  caps --registry <r> --ledger <period.jsonl> --verdicts <verdicts.json> --out <credits.json>
  payout --registry <r> --ledger <period.jsonl> --verdicts <verdicts.json> --credits <credits.json> [--carry <carry.json>] [--strikes <strikes.json>]
         (--ozone-cmd <command> [--ozone-arg <a>…] | --ozone-verdicts <file>) --out-dir <dir>
  report  (rows verify + caps + payout in one run; the options of all three) --out-dir <dir>
  dispute make --key <statement.hex> --period <p> --filed-period <q> --indices <i,j,…> --out <claim.json>
  dispute rows --verifier <statement.verifier.json> --rows <rows.jsonl> --indices <i,j,…> --out <rows.json>
  dispute check --claim <claim.json> --registry <r> --ledger <period.jsonl> --certs <certs.json> --verifier-key <secret.hex>
                --verifier-statement <statement.verifier.json> --rows <rows.json>

Submissions folder (rows verify, report): <dir>/<partner_id>/{statement.public.json, statement.verifier.json, sample.json}.
`

export const run = async (argv: readonly string[], out: (line: string) => void = line => process.stdout.write(`${line}\n`)): Promise<number> => {
  const args = parseArgs(argv)
  const [command, sub] = args.positional
  const print = (value: unknown) => out(jcs(value))
  switch (command) {
    case undefined:
    case 'help':
      out(HELP)
      return 0
    case 'keys': {
      if (sub !== 'gen') throw new UsageError('keys gen')
      const kind = one(args, 'kind')
      const secret = new Uint8Array(randomBytes(32))
      const path = one(args, 'out')
      if (existsSync(path)) throw new UsageError(`${path} exists: refusing to overwrite a key`)
      writeFileSync(path, `${toHex(secret)}\n`, { mode: 0o600 })
      if (kind === 'statement') {
        const pk = ed25519PublicKey(secret)
        print({ statement_key: toHex(pk), partner_id: toHex(partnerIdOf(pk)) })
      } else if (kind === 'verifier') {
        print({ seal_key: toHex(x25519PublicKey(secret)) })
      } else {
        throw new UsageError('--kind statement or verifier')
      }
      return 0
    }
    case 'registry': {
      if (sub === 'entry') {
        const rotate = maybe(args, 'rotate-from')
        const until = maybe(args, 'until-period')
        print(makeEntry({
          statementSeed: readSecret(one(args, 'key')), slug: one(args, 'slug'), fromPeriod: int(one(args, 'from-period'), 'from-period'),
          untilPeriod: until === undefined ? null : int(until, 'until-period'), payoutAddress: one(args, 'payout'),
          ...(rotate ? { rotateFrom: { partnerId: rotate, oldSeed: readSecret(one(args, 'old-key')) } } : {}),
        }))
        return 0
      }
      if (sub !== 'check') throw new UsageError('registry check | registry entry')
      const path = args.positional[2]
      if (!path) throw new UsageError('registry check <registry.json>')
      const previousPath = maybe(args, 'previous')
      try {
        const previous = previousPath ? loadRegistry(previousPath) : undefined
        parseRegistry(read(path), { previous })
        print({ ok: true, partners: (JSON.parse(read(path)) as Registry).partners.length })
        return 0
      } catch (error) {
        if (!(error instanceof RegistryError)) throw error
        print({ ok: false, issues: error.issues })
        return 1
      }
    }
    case 'collect': {
      const registry = loadRegistry(one(args, 'registry'))
      const source = new HttpChainSource(one(args, 'rpc'), one(args, 'lcd'), registry.deployment.proxy)
      let stop = false
      process.once('SIGINT', () => { stop = true })
      process.once('SIGTERM', () => { stop = true })
      const from = maybe(args, 'from')
      const to = maybe(args, 'to')
      const next = await collect({
        registry, source, outDir: one(args, 'out-dir'), follow: args.flags.has('follow'), shouldStop: () => stop,
        ...(from !== undefined ? { from: int(from, 'from') } : {}), ...(to !== undefined ? { to: int(to, 'to') } : {}),
        ...(maybe(args, 'poll-ms') ? { pollMs: int(one(args, 'poll-ms'), 'poll-ms') } : {}),
        log: line => process.stderr.write(`${line}\n`),
      })
      print({ next_height: next })
      return 0
    }
    case 'ledger': {
      if (sub !== 'hash') throw new UsageError('ledger hash <period.jsonl> …')
      const files = args.positional.slice(2)
      if (files.length === 0) throw new UsageError('ledger hash <period.jsonl> …')
      const hashes = files.map(file => {
        const text = read(file)
        const index = indexLedger(text)
        return { file, ledger_sha256: ledgerSha256(text), period: index.head.period, complete: index.complete, calls: index.calls.length }
      })
      const agree = new Set(hashes.map(hash => hash.ledger_sha256)).size === 1
      print({ agree, ledgers: hashes })
      return agree && hashes.every(hash => hash.complete) ? 0 : 1
    }
    case 'statement': {
      const registry = loadRegistry(one(args, 'registry'))
      if (sub === 'build') {
        const built = buildStatements({ registry, statementSeed: readSecret(one(args, 'key')), period: int(one(args, 'period'), 'period'), rows: readJsonLines(one(args, 'rows')) })
        const dir = one(args, 'out-dir')
        mkdirSync(dir, { recursive: true })
        write(join(dir, 'statement.public.json'), built.public)
        write(join(dir, 'statement.verifier.json'), built.verifier)
        print({ partner_id: built.public.partner_id, period: built.public.period, leaf_count: built.public.leaf_count, rune_total: built.public.rune_total,
          statement_sha256: statementSha256(built.public) })
        return 0
      }
      if (sub === 'pin') {
        const statement = parsePublicStatement(readJson(one(args, 'statement')))
        if (args.flags.has('check')) {
          const status = pinStatus(loadRegistry(one(args, 'registry-at-seed')), registry, statement)
          print({ partner_id: statement.partner_id, period: statement.period, pin: status })
          return status === 'pinned' ? 0 : 1
        }
        const next = pinStatement(registry, statement)
        const issues = checkRegistry(next)
        if (issues.length > 0) throw new RegistryError(issues)
        write(one(args, 'out'), next)
        print({ pinned: statementSha256(statement) })
        return 0
      }
      throw new UsageError('statement build | statement pin')
    }
    case 'sample': {
      const registry = loadRegistry(one(args, 'registry'))
      if (sub === 'indexes') {
        const count = int(one(args, 'count'), 'count')
        print({ indexes: indexesFor(one(args, 'seed'), one(args, 'partner'), one(args, 'root'), count, registry.sample) })
        return 0
      }
      const verifier = parseVerifierStatement(readJson(one(args, 'verifier')))
      const sample = buildSample({ verifier, rows: readJsonLines(one(args, 'rows')), seed: seedOf(args, verifier.period), params: registry.sample })
      write(one(args, 'out'), sample)
      print({ partner_id: sample.partner_id, period: sample.period, sampled: sample.rows.length })
      return 0
    }
    case 'rows':
    case 'caps':
    case 'payout':
    case 'report': {
      if (command === 'rows' && sub !== 'verify') throw new UsageError('rows verify')
      const registry = loadRegistry(one(args, 'registry'))
      const ledgerText = read(one(args, 'ledger'))
      const ledger = indexLedger(ledgerText)
      if (command === 'caps') {
        const { credits, nodeFlags } = computeCaps(registry, ledger, restoreVerdicts(readJson(one(args, 'verdicts'))))
        write(one(args, 'out'), creditsJson(credits))
        print({ partners: credits.length, node_flags: nodeFlags })
        return 0
      }
      if (command === 'payout') {
        const verdicts = restoreVerdicts(readJson(one(args, 'verdicts')))
        const result = computePayouts({
          registry, period: ledger.head.period, credits: creditsFrom(readJson(one(args, 'credits'))),
          voided: verdicts.filter(verdict => verdict.status === 'void').map(verdict => verdict.partner_id),
          struck: verdicts.filter(verdict => verdict.strike).map(verdict => verdict.partner_id), feeShareBps: ledger.feeShareBps,
          carry: stateOf<CarryState>(maybe(args, 'carry')), strikes: stateOf<StrikeState>(maybe(args, 'strikes')), screen: screenOf(args),
        })
        const dir = one(args, 'out-dir')
        mkdirSync(dir, { recursive: true })
        const summary = { period: ledger.head.period, share_cap_bps: result.capBps, payouts: result.payouts, removal_proposed: removalProposed(result.strikes) }
        const hash = toHex(sha256(utf8(jcs(summary))))
        write(join(dir, 'payouts.json'), summary)
        write(join(dir, 'proposal.json'), proposalOf(ledger.head.period, result.payouts, hash))
        write(join(dir, 'carry.json'), result.carry)
        write(join(dir, 'strikes.json'), result.strikes)
        print({ payouts_sha256: hash, paid: result.payouts.filter(payout => payout.outcome === 'paid').length })
        return 0
      }
      const context = {
        registry, registryAtSeed: loadRegistry(one(args, 'registry-at-seed')), ledger, otherLedgers: many(args, 'other-ledger').map(path => indexLedger(read(path))),
        certificates: certificatesOf(args), verifierSecret: readSecret(one(args, 'verifier-key')), seed: seedOf(args, ledger.head.period),
      }
      const submissions = submissionsOf(one(args, 'submissions'))
      if (command === 'rows') {
        const { verdicts, nodeFlags } = verifyAll(context, submissions)
        write(one(args, 'out'), localVerdicts(verdicts))
        print({ verdicts: verdicts.map(publicVerdict), node_flags: nodeFlags })
        return 0
      }
      const output = runReport({
        registry, registryAtSeed: context.registryAtSeed, ledgerText, otherLedgerTexts: many(args, 'other-ledger').map(read), certificates: context.certificates,
        verifierSecret: context.verifierSecret, seed: context.seed, submissions, carry: stateOf<CarryState>(maybe(args, 'carry')),
        strikes: stateOf<StrikeState>(maybe(args, 'strikes')), screen: screenOf(args),
      })
      const dir = one(args, 'out-dir')
      mkdirSync(dir, { recursive: true })
      write(join(dir, 'report.json'), output.report)
      write(join(dir, 'proposal.json'), output.proposal)
      write(join(dir, 'carry.json'), output.carry)
      write(join(dir, 'strikes.json'), output.strikes)
      print({ report_sha256: output.reportSha256, check: reportSha256(output.report) === output.reportSha256 })
      return 0
    }
    case 'dispute': {
      if (sub === 'make') {
        const seed = readSecret(one(args, 'key'))
        const claim = makeDispute(seed, {
          partner_id: toHex(partnerIdOf(ed25519PublicKey(seed))), period: int(one(args, 'period'), 'period'),
          filed_period: int(one(args, 'filed-period'), 'filed-period'), indices: one(args, 'indices').split(',').map(index => int(index, 'indices')),
        })
        write(one(args, 'out'), claim)
        print({ claim: 'written' })
        return 0
      }
      if (sub === 'rows') {
        // The partner's side: the claimed rows with their paths, for the verifiers (never published).
        const verifier = parseVerifierStatement(readJson(one(args, 'verifier')))
        const indexes = one(args, 'indices').split(',').map(index => int(index, 'indices'))
        const rows = packageFor({ verifier, rows: readJsonLines(one(args, 'rows')), indexes, seed: '00'.repeat(32) })
        write(one(args, 'out'), rows)
        print({ partner_id: rows.partner_id, period: rows.period, rows: rows.rows.length })
        return 0
      }
      if (sub !== 'check') throw new UsageError('dispute make | dispute rows | dispute check')
      const registry = loadRegistry(one(args, 'registry'))
      const ledger = indexLedger(read(one(args, 'ledger')))
      const result = checkDispute({
        registry, registryAtSeed: registry, ledger, certificates: certificatesOf(args), verifierSecret: readSecret(one(args, 'verifier-key')), seed: '00'.repeat(32),
      }, parseDispute(readJson(one(args, 'claim'))), parseVerifierStatement(readJson(one(args, 'verifier-statement'))), parseSamplePackage(readJson(one(args, 'rows'))))
      print(result)
      return 0
    }
    default:
      throw new UsageError(`unknown command ${command}: run help`)
  }
}

export const main = async (argv: readonly string[]): Promise<void> => {
  try {
    process.exitCode = await run(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`)
      process.exitCode = 2
      return
    }
    if (error instanceof RegistryError) {
      process.stderr.write(`${jcs({ ok: false, issues: error.issues })}\n`)
      process.exitCode = 1
      return
    }
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 1
  }
}

if (require.main === module) void main(process.argv.slice(2))
