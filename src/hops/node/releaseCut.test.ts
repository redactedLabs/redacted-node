import assert = require('node:assert/strict')
import test = require('node:test')

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseHopsConfig } from '../config'
import { defaultFreezeDir, FREEZE3_PINS } from '../cosign/freeze3'
import { FREEZE3_DIR } from '../testing/freeze3'
import { RELEASE_C_CUT, RELEASE_C_CUT_DIR, RELEASE_C_PROXY, RELEASE_C_RESCUE } from '../testing/releaseC'
import { DEFAULT_PROXY_CHECKSUMS, proxyBuildOf, RELEASE_B_PROXY_CHECKSUM, RESCUE_B_PROXY_CHECKSUM } from './proxyBuild'
import { DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS, RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM } from './relayScreen'

// Release C's pins in the node, checked against the cut the contract repository records (test-vectors/release-c/cut.json, copied by
// scripts/sync-release-c-cut.sh). A new cut is one sync; this file then names every constant, doc line and template line that still holds
// the old one. Release B's pins are release B as stored on mainnet (code 202 to 204) and never move with a release C cut.

const ROOT = join(__dirname, '..', '..', '..')
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), 'utf8')
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
/** The short form the docs and the box template use: the first 8 and the last 4 hex characters. */
const short = (checksum: string) => `${checksum.slice(0, 8)}…${checksum.slice(-4)}`
const base = {
  REDACTED_CHAIN_ID: 'hops-localnet-1', REDACTED_RPC: 'http://127.0.0.1:26657', REDACTED_RPC_ALLOW_LOOPBACK_HTTP: 'true',
  REDACTED_PROXY: 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3', HOPS_NODE_OPERATOR: 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k',
  HOPS_ATTEST_KEY_FILE: '/run/credentials/redacted-node.service/hops-attest.key', HOPS_INDEPENDENT_VERIFIER: 'mock',
}

test('release C cut: the record is the contract repository\'s, as copied: its source, every code a checksum, the four stored codes in order', () => {
  const source = readFileSync(join(RELEASE_C_CUT_DIR, 'SOURCE.txt'), 'utf8')
  assert.match(source, /^branch: release\/post-audit$/m)
  assert.match(source, /^commit: [0-9a-f]{40}$/m)
  assert.match(source, /^file: reports\/final-audit-2026-11-18\/release-c-launch-profile\.json \([0-9a-f]{64}\)$/m)
  assert.match(source, /^checked against: reports\/final-audit-2026-11-18\/release-build-[a-z0-9-]+\/MANIFEST\.sha256 \([0-9a-f]{64}\)$/m, 'checked against a release build')
  assert.equal(RELEASE_C_CUT.integration_branch, 'release/post-audit')
  assert.match(RELEASE_C_CUT.build_tree_commit, /^[0-9a-f]{40}$/)
  for (const [code, checksum] of Object.entries(RELEASE_C_CUT.sha256)) assert.match(checksum, /^[0-9a-f]{64}$/, code)
  assert.deepEqual(RELEASE_C_CUT.store_order, ['hops_proxy.wasm', 'hops_proxy-rescue.wasm', 'redacted_sub_wallet.wasm', 'redacted_swap_escrow.wasm'])
  assert.equal(new Set(Object.values(RELEASE_C_CUT.sha256)).size, 7, 'seven different codes')
  assert.deepEqual([RELEASE_C_PROXY, RELEASE_C_RESCUE], [RELEASE_C_CUT.sha256['hops_proxy.wasm'], RELEASE_C_CUT.sha256['hops_proxy-rescue.wasm']])
  assert.equal(statSync(join(ROOT, 'scripts', 'sync-release-c-cut.sh')).mode & 0o111, 0o111, 'the sync script is executable')
})

test('release C cut: the node\'s own release C constants are the cut\'s: account code, freeze 3 of --release c, own-funds contract policy', () => {
  // Errata E-91 and E-98: the account code whose sub-wallet takes a zero-amount deposit for any memo (relayScreen.ts), always known.
  assert.equal(RELEASE_C_ZERO_AMOUNT_ACCOUNT_CHECKSUM, RELEASE_C_CUT.sha256['redacted_sub_wallet.wasm'])
  assert.ok(DEFAULT_ZERO_AMOUNT_ACCOUNT_CHECKSUMS.includes(RELEASE_C_CUT.sha256['redacted_sub_wallet.wasm']))
  // FU-N11: the freeze `hops-cli cosign --release c` checks a proposal against, and the copy the conformance tests read.
  const pin = FREEZE3_PINS.c
  assert.deepEqual([pin.version, pin.source, pin.sumsSha256], [RELEASE_C_CUT.freeze3.version, RELEASE_C_CUT.freeze3.source_commit, RELEASE_C_CUT.freeze3.sha256sums_sha256])
  assert.equal(sha256(readFileSync(join(defaultFreezeDir('c'), 'SHA256SUMS'))), RELEASE_C_CUT.freeze3.sha256sums_sha256)
  assert.match(readFileSync(join(defaultFreezeDir('c'), 'SOURCE.txt'), 'utf8'), new RegExp(`^commit: ${RELEASE_C_CUT.freeze3.source_commit}$`, 'm'))
  assert.match(readFileSync(join(FREEZE3_DIR, 'SOURCE.txt'), 'utf8'), new RegExp(`^commit: ${RELEASE_C_CUT.freeze3.source_commit}$`, 'm'))
  // Pass 14 (D12): the DAO's own-funds contract policy the node ships and the store package names.
  const policyPin = JSON.parse(read('src', 'v2', 'screening', 'own-funds-contract-policy.pin.json')) as { sha256: string }
  assert.equal(policyPin.sha256, RELEASE_C_CUT.own_funds_contract_policy_sha256)
  assert.equal(sha256(readFileSync(join(ROOT, 'src', 'v2', 'screening', 'own-funds-contract-policy.json'))), RELEASE_C_CUT.own_funds_contract_policy_sha256)
})

test('release C cut: the swap escrow\'s code and the account code as the box template and the operator docs name them', () => {
  const escrow = RELEASE_C_CUT.sha256['redacted_swap_escrow.wasm']
  const template = read('packaging', 'strict-box', 'hops.env.template')
  const set = [...template.matchAll(/^#?HOPS_DRIVE_ESCROW_CODE_CHECKSUM=(.*)$/gm)].map(match => match[1])
  assert.deepEqual(set, [escrow], 'the template\'s HOPS_DRIVE_ESCROW_CODE_CHECKSUM line')
  assert.ok(template.includes(`this release's escrow code is ${short(escrow)}`), 'the template\'s escrow note')
  assert.ok(template.includes(`this release's ${RELEASE_C_CUT.sha256['redacted_sub_wallet.wasm'].slice(0, 8)}... is always known`), 'the template\'s account code note')
  // The launch values: the proxy's two builds, behind a `#` in the template and in the operator guide's table, are the cut's.
  const proxyBuilds = { HOPS_PROXY_RELEASE_CHECKSUMS: RELEASE_C_CUT.sha256['hops_proxy.wasm'], HOPS_PROXY_RESCUE_CHECKSUMS: RELEASE_C_CUT.sha256['hops_proxy-rescue.wasm'] }
  const guide = read('docs', 'OPERATOR-GUIDE-STRICT.md')
  for (const [name, checksum] of Object.entries(proxyBuilds)) {
    assert.deepEqual([...template.matchAll(new RegExp(`^#?${name}=(.*)$`, 'gm'))].map(match => match[1]), [checksum], `the template's ${name} line`)
    assert.ok((guide.split('\n').find(line => line.startsWith(`| \`${name}\``)) ?? '').includes(`\`${checksum}\``), `the guide's ${name} row`)
  }
  const docs = read('docs', 'hops-node.md')
  const row = (name: string) => docs.split('\n').find(line => line.startsWith(`| \`${name}\``)) ?? ''
  assert.ok(row('HOPS_DRIVE_ESCROW_FACTORY').includes(`the release C escrow is \`${escrow}\``), 'the docs\' escrow row')
  assert.ok(row('HOPS_ZERO_AMOUNT_ACCOUNT_CHECKSUMS').includes(`release C's \`${RELEASE_C_CUT.sha256['redacted_sub_wallet.wasm'].slice(0, 8)}…\``), 'the docs\' account code row')
})

test('release C cut: the operator docs\' release C table has a row for the cut recorded, naming its proxy pair', () => {
  // G7 review 1 (the cut 3b2d141): the sync moved the record, but the docs' row still named the cut before and its pair.
  const commit = RELEASE_C_CUT.build_tree_commit.slice(0, 7)
  const row = read('docs', 'hops-node.md').split('\n').find(line => line.startsWith(`| The cut \`${commit}\``)) ?? ''
  assert.ok(row, `a release C row for the cut ${commit}`)
  assert.ok(row.includes(`\`${RELEASE_C_PROXY.slice(0, 8)}…\``), 'the row names the cut\'s proxy code')
  assert.ok(row.includes(`rescue \`${RELEASE_C_RESCUE.slice(0, 8)}…\``), 'the row names the cut\'s rescue code')
})

test('release C cut: release B\'s pair stays the only one built in; the cut\'s proxy pair is known from the store record\'s settings', () => {
  // Release B as stored on 2026-11-02 (codes 203, 204): unchanged by any release C cut.
  assert.equal(RELEASE_B_PROXY_CHECKSUM, '55e0f604ab44de34054cde013d89fe30744c0fae61c9ff667e68e96614be9e97')
  assert.equal(RESCUE_B_PROXY_CHECKSUM, '7e9e3df8bd72200cade47cf2c587e14665f7bd66071a5e00fd244fe5e1e1326a')
  assert.deepEqual(DEFAULT_PROXY_CHECKSUMS, { release: [RELEASE_B_PROXY_CHECKSUM], rescue: [RESCUE_B_PROXY_CHECKSUM] })
  // FU-REVIEW3: release C's pair is not built in (the cut is not stored yet). Without the settings the cut's release build reads unknown
  // (served as the release build) and its rescue build is known from the timelock's rescue lane (node/rescueRegistry.test.ts).
  assert.deepEqual([proxyBuildOf(RELEASE_C_PROXY), proxyBuildOf(RELEASE_C_RESCUE)], ['unknown', 'unknown'])
  // With the store record's values (DEPLOY_FINAL RUNBOOK §11 step 1): the release build and the rescue build by checksum.
  const config = parseHopsConfig({ ...base, HOPS_PROXY_RELEASE_CHECKSUMS: RELEASE_C_PROXY, HOPS_PROXY_RESCUE_CHECKSUMS: RELEASE_C_RESCUE })
  assert.deepEqual(config.proxyChecksums, { release: [RELEASE_B_PROXY_CHECKSUM, RELEASE_C_PROXY], rescue: [RESCUE_B_PROXY_CHECKSUM, RELEASE_C_RESCUE] })
  assert.deepEqual([RELEASE_C_PROXY, RELEASE_C_RESCUE, RELEASE_B_PROXY_CHECKSUM, RESCUE_B_PROXY_CHECKSUM].map(checksum => proxyBuildOf(checksum, config.proxyChecksums)),
    ['release', 'rescue', 'release', 'rescue'])
  // The store record's values swapped are a setting error, not a silent mix-up.
  assert.throws(() => parseHopsConfig({ ...base, HOPS_PROXY_RELEASE_CHECKSUMS: `${RELEASE_C_PROXY},${RELEASE_C_RESCUE}`, HOPS_PROXY_RESCUE_CHECKSUMS: RELEASE_C_RESCUE }),
    /name the same checksum/)
})

/** Where a release build (the contract's crates release.sh) puts each code: the paths of its MANIFEST.sha256, as the sync reads them. */
const RELEASE_BUILD_PATHS: Record<keyof typeof RELEASE_C_CUT.sha256, string> = {
  'hops_proxy.wasm': 'out/release/hops_proxy.wasm',
  'hops_proxy-rescue.wasm': 'out/rescue/hops_proxy.wasm',
  'redacted_sub_wallet.wasm': 'out/release/redacted_sub_wallet.wasm',
  'redacted_swap_escrow.wasm': 'out/release/redacted_swap_escrow.wasm',
  'hops_timelock.wasm': 'out/release/hops_timelock.wasm',
  'hops_stark_verifier.wasm': 'out/verifiers/hops_stark_verifier.wasm',
  'hops_agg_verifier.wasm': 'out/verifiers/hops_agg_verifier.wasm',
}
/** SOURCE.txt's fields: the branch, the commit, and the two files the sync read with their checksums. */
const sourceRecord = () => {
  const source = readFileSync(join(RELEASE_C_CUT_DIR, 'SOURCE.txt'), 'utf8')
  const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(source)?.[1] ?? ''
  const file = (name: string) => {
    const match = /^(\S+) \(([0-9a-f]{64})\)$/.exec(field(name))
    assert.ok(match, `SOURCE.txt's ${name}`)
    return { path: match[1], sha256: match[2] }
  }
  return { branch: field('branch'), commit: field('commit'), profile: file('file'), manifest: file('checked against') }
}

/**
 * Test 6's check of the record against a contract repository: the files as recorded, the cut the branch's profile names now, and its
 * newest release build. `explicit` is true where HOPS_CONTRACT_REPO names the repository. Returns why the check was skipped, if it was.
 */
const checkRecordAgainst = (repo: string, explicit: boolean): string | undefined => {
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
  const record = sourceRecord()
  // FINAL-REVIEW3 node (4): the branch by its full name, the local one first, then the one a plain clone has (origin's), so a clone
  // without a local release/post-audit is checked, not refused at the name. Neither: skipped beside the repository, refused where
  // HOPS_CONTRACT_REPO names it (asked for, so it must hold the branch).
  const resolve = (ref: string) => {
    try {
      return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).toString().trim() || undefined
    } catch {
      return undefined
    }
  }
  const refs = [`refs/heads/${record.branch}`, `refs/remotes/origin/${record.branch}`]
  const tip = refs.map(resolve).find(Boolean)
  if (!tip) {
    if (!explicit) return `${repo} has neither ${refs.join(' nor ')}`
    assert.fail(`HOPS_CONTRACT_REPO ${repo} has neither ${refs.join(' nor ')}: fetch ${record.branch} there`)
  }
  assert.doesNotThrow(() => git('merge-base', '--is-ancestor', record.commit, tip), `the recorded commit ${record.commit.slice(0, 7)} is on ${record.branch}`)
  assert.equal(sha256(git('show', `${record.commit}:${record.profile.path}`)), record.profile.sha256, 'the profile as recorded')
  assert.equal(sha256(git('show', `${record.commit}:${record.manifest.path}`)), record.manifest.sha256, 'the release build\'s manifest as recorded')
  // The cut the branch's profile names now, in the sync's form (testing/releaseC.ts reads nothing else).
  const now = JSON.parse(git('show', `${tip}:${record.profile.path}`).toString('utf8')).release_c
  assert.deepEqual({
    integration_branch: now.integration_branch, build_tree_commit: now.build_tree_commit, contract_version: now.contract_version,
    sha256: Object.fromEntries(Object.keys(RELEASE_BUILD_PATHS).map(code => [code, now.sha256[code]])), store_order: now.store_order,
    freeze3: { version: now.freeze3.version, source_commit: now.freeze3.source_commit, sha256sums_sha256: now.freeze3.sha256sums_sha256 },
    own_funds_contract_policy_sha256: now.own_funds_contract_policy.sha256,
  }, Object.fromEntries(Object.entries(RELEASE_C_CUT).filter(([key]) => key !== 'about')),
  `${record.branch}'s profile names another cut than the record: run scripts/sync-release-c-cut.sh on ${tip.slice(0, 7)}`)
  // The newest release build on the branch, the one the record must be checked against, and every code in it is the cut's.
  const builds = git('log', tip, '--diff-filter=A', '--format=', '--name-only', '--', 'reports/final-audit-2026-11-18/release-build-*/MANIFEST.sha256')
    .toString('utf8').split('\n').filter(Boolean)
  assert.ok(builds.length > 0, 'the branch has release builds')
  assert.equal(record.manifest.path, builds[0], `the record is checked against ${record.manifest.path}, the branch's newest release build is ${builds[0]}: run scripts/sync-release-c-cut.sh with it`)
  const built = new Map(git('show', `${tip}:${builds[0]}`).toString('utf8').split('\n').filter(Boolean).map(line => {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line)
    assert.ok(match, `${builds[0]}: "${line}"`)
    return [match[2], match[1]] as const
  }))
  for (const [code, path] of Object.entries(RELEASE_BUILD_PATHS) as Array<[keyof typeof RELEASE_C_CUT.sha256, string]>) {
    assert.equal(built.get(path), RELEASE_C_CUT.sha256[code], `${code} in ${builds[0]}`)
  }
  return undefined
}

test('release C cut: beside the contract repository, the record is its branch\'s cut as it stands, checked against the branch\'s newest release build', t => {
  // G7 review 4: the contract's round 4 built the SDK cut cd829ff (release-build-g7r4) and left every code's bytes as they were, so the
  // record still named the build of the round before (d1ed8d2, release-build-g7r3): nothing here noticed a newer build, and so nothing would
  // notice one of other bytes until someone ran the sync. Where the contract repository sits next to this one (or HOPS_CONTRACT_REPO names
  // it), the record must be the branch's: the files as recorded, the cut the branch's profile names now, and its newest release build.
  const repo = process.env.HOPS_CONTRACT_REPO ?? join(ROOT, '..', 'hops-final')
  if (!existsSync(repo)) {
    t.skip(`no contract repository at ${repo}`)
    return
  }
  const skipped = checkRecordAgainst(repo, process.env.HOPS_CONTRACT_REPO !== undefined)
  if (skipped) t.skip(skipped)
})

test('release C cut: a plain clone of the contract repository, whose release/post-audit is only origin\'s, is checked as the branch itself', t => {
  // FINAL-REVIEW3 node (4): test 6 named the branch by its bare name, which a plain clone does not resolve (git clone makes a local branch of
  // the default one only), so it failed there though the record matched the branch exactly. Here the clone is a repository of the contract
  // repository's objects with origin's ref only: it is checked; with neither ref it is refused where named and skipped where found.
  const repo = process.env.HOPS_CONTRACT_REPO ?? join(ROOT, '..', 'hops-final')
  if (!existsSync(repo)) {
    t.skip(`no contract repository at ${repo}`)
    return
  }
  const { branch } = sourceRecord()
  const tipIn = (dir: string) => [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].map(ref => {
    try {
      return execFileSync('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim() || undefined
    } catch {
      return undefined
    }
  }).find(Boolean)
  const tip = tipIn(repo)
  if (!tip) {
    t.skip(`${repo} has no ${branch}`)
    return
  }
  const objects = join(execFileSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir']).toString().trim(), 'objects')
  const clone = mkdtempSync(join(tmpdir(), 'release-cut-plain-'))
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', clone, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    execFileSync('git', ['init', '-q', clone], { stdio: ['ignore', 'pipe', 'pipe'] })
    writeFileSync(join(clone, '.git', 'objects', 'info', 'alternates'), `${objects}\n`)
    git('update-ref', `refs/remotes/origin/${branch}`, tip)
    // The plain clone's shape: the bare name, which test 6 used, resolves to nothing.
    assert.throws(() => git('rev-parse', '--verify', `${branch}^{commit}`))
    assert.equal(checkRecordAgainst(clone, true), undefined)
    assert.equal(checkRecordAgainst(clone, false), undefined)
    git('update-ref', '-d', `refs/remotes/origin/${branch}`)
    assert.throws(() => checkRecordAgainst(clone, true), /HOPS_CONTRACT_REPO .* has neither refs\/heads\/release\/post-audit nor refs\/remotes\/origin\/release\/post-audit/)
    assert.match(checkRecordAgainst(clone, false) ?? '', /has neither refs\/heads\/release\/post-audit nor refs\/remotes\/origin\/release\/post-audit/)
  } finally {
    rmSync(clone, { recursive: true, force: true })
  }
})

test('release C cut: the docs\' row of the cut recorded names the release build and the commit its record is checked against', () => {
  // G7 review 4: the row said what the cut of 7939587 changed and nothing of what the record was last checked against.
  const record = sourceRecord()
  const build = record.manifest.path.split('/').slice(-2, -1)[0]
  const row = read('docs', 'hops-node.md').split('\n').find(line => line.startsWith(`| The cut \`${RELEASE_C_CUT.build_tree_commit.slice(0, 7)}\``)) ?? ''
  assert.ok(row.includes(`\`${build}\``), `the row names the release build ${build}`)
  assert.ok(row.includes(`\`${record.commit.slice(0, 7)}\``), `the row names the commit ${record.commit.slice(0, 7)}`)
})
