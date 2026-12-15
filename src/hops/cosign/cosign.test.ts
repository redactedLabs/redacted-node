import assert = require('node:assert/strict')
import test = require('node:test')
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { fromBase64, fromHex, toBase64, toHex } from '../primitives/bytes'
import { SLH_DSA_SHA2_192S, slhKeygenFromSeeds, slhSignDeterministic, slhVerify } from '../primitives/slhdsa'
import { govCosignDigest, guardianDigest } from '../protocol/signed'
import { run } from '../cli'
import { RESCUE_B_PROXY_CHECKSUM } from '../node/proxyBuild'
import { actionPayload, forwardPayload, prepare, TimelockAction } from './cosign'
import { defaultFreezeDir, Freeze3, FREEZE3_FILES, FREEZE3_PINS, FREEZE3_SOURCE, FREEZE3_VERSION, parseFreezeRelease, schemaErrors } from './freeze3'

/**
 * Vectors: test-vectors/cosign/cosign-vectors.json, made by localnet-hops scripts/hops-cosign-vectors.sh with the contracts'
 * OWN code of the release hops-int 3e9aa75 (hops-timelock forward_payload/action_payload/cosign_digest_raw, hops-proxy
 * digests::guardian, RustCrypto Key192s, hops-cw-common verify_cosign), run natively. Its verify cases carry signatures this
 * tool made (hops-cli cosign + cosign-combine at 3b28bea, then the freeze 3 v2.8 pin; v2.10 at release B, v2.13.1 since C1) that the contracts' verify_cosign accepted.
 * Every contract result equals the earlier fixture's of 283eda3 (the digest and verify code is unchanged since).
 */
const VECTORS = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'test-vectors', 'cosign', 'cosign-vectors.json'), 'utf8'))
const SPEC = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'test-vectors', 'hops', 'signatures.json'), 'utf8'))
const SPEC_KEYS = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'test-vectors', 'hops', 'keys.json'), 'utf8'))
const byId = (id: string) => VECTORS.cases.find((item: any) => item.id === id)
const freeze = new Freeze3()

const PROXY = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3'
const TIMELOCK = 'thor1sj6903ydlmavv9k0zjl7f4tzj9m5ytgf0sp75x22fvlrpz6tdj8qtr93pp'
const OPERATOR = 'thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k'
const G01 = { node: { invite: { operator: OPERATOR } } }

const lines = () => { const list: string[] = []; return { list, out: (line: string) => list.push(line) } }
const write = (dir: string, name: string, value: unknown) => { const path = join(dir, name); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); return path }

test('freeze 3 v2.13.1: the shipped copy matches its pinned SHA256SUMS file by file; another freeze, a changed schema and an unknown keyword are refused', () => {
  for (const file of FREEZE3_FILES.slice(2)) assert.ok(freeze.schema(file))
  const dir = mkdtempSync(join(tmpdir(), 'freeze3-'))
  try {
    cpSync(defaultFreezeDir(), join(dir, 'ok'), { recursive: true })
    const changed = join(dir, 'ok', 'hops-proxy', 'raw', 'execute.json')
    writeFileSync(changed, readFileSync(changed, 'utf8').replace('"guardian"', '"guardian2"'))
    assert.throws(() => new Freeze3(join(dir, 'ok')).schema('hops-proxy/raw/execute.json'), /differs from SHA256SUMS/)
    cpSync(defaultFreezeDir(), join(dir, 'other'), { recursive: true })
    writeFileSync(join(dir, 'other', 'SHA256SUMS'), `${readFileSync(join(dir, 'other', 'SHA256SUMS'), 'utf8')}\n`)
    assert.throws(() => new Freeze3(join(dir, 'other')), /not freeze 3 v2.13.1/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
  assert.throws(() => schemaErrors({}, { patternProperties: {} } as any, {}), /unsupported schema keyword/)
  assert.deepEqual(freeze.errors('hops-proxy/raw/execute.json', G01), [])
  assert.ok(freeze.errors('hops-proxy/raw/execute.json', { node: { invite: { operator: OPERATOR, extra: 1 } } }).length)
  // v2.8 (errata E-67): exit_lock carries the rescue pin's hsalt; a field v2.8 does not know is refused
  const nf = '4829f0b7b2034d9aef16be2b841dc077fee125463fff770c18d829c5a4df06aa'
  assert.deepEqual(freeze.errors('hops-proxy/raw/execute.json', { exit_lock: { nullifiers: [nf], hsalt: nf, to: 'rescue' } }), [])
  assert.ok(freeze.errors('hops-proxy/raw/execute.json', { exit_lock: { nullifiers: [nf], pin: nf } }).length)
  // v2.10 (errata E-75, finding 01): a creation carries the safe key's proof of possession, pop_safe; without it freeze 3 refuses it
  const create = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'test-vectors', 'hops-schemas', 'examples', 'hops-proxy', 'execute', 'create_account.json'), 'utf8'))
  assert.deepEqual(freeze.errors('hops-proxy/raw/execute.json', create), [])
  const { pop_safe: _pop, ...withoutPop } = create.create_account.params
  assert.ok(freeze.errors('hops-proxy/raw/execute.json', { create_account: { params: withoutPop } }).length)
})

/** Freeze 3 v2.13.1's own example of E-79's message (spec/freeze/C-freeze3-schemas/examples/hops-proxy/execute/node.set_payout.json). */
const SET_PAYOUT = { node: { set_payout: { op: { expiry_height: 1000300, nonce: 1, signature: 'ZXhhbXBsZSBieXRlcw==' },
  operator: 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9', payout: 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9' } } }

test('C1: the pin is freeze 3 v2.13.1 (release B as stored), so a current proposal is checked: node.set_payout (E-79) validates, and is shown, signed by two of three and combined into its forward', () => {
  assert.deepEqual([FREEZE3_VERSION, FREEZE3_SOURCE], ['v2.13.1', '515fb8551aa1b81dbccbae736193728cda4b6154'])
  assert.match(readFileSync(join(defaultFreezeDir(), 'SOURCE.txt'), 'utf8'), /commit: 515fb8551aa1b81dbccbae736193728cda4b6154/)
  // v2.10 knew no node.set_payout: the message validates now, and a field E-79 does not have is still refused.
  assert.deepEqual(freeze.errors('hops-proxy/raw/execute.json', SET_PAYOUT), [])
  assert.ok(freeze.errors('hops-proxy/raw/execute.json', { node: { set_payout: { ...SET_PAYOUT.node.set_payout, extra: 1 } } }).length)
  const dir = mkdtempSync(join(tmpdir(), 'cosign-c1-'))
  try {
    const { list, out } = lines()
    for (const i of [0, 1, 2]) run(['keygen', '--kind', 'operator', '--out', join(dir, `c${i}.key`)], out)
    const [k0, k1, k2] = list.slice(0, 3)
    const config = write(dir, 'config.json', { data: { dao: OPERATOR, cosigners: [k0, k1, k2], cosign_threshold: 2, emergency_threshold: 3, delay_blocks: 43200, config_version: 1, forward_nonce: 9, min_delay_blocks: 43200, max_delay_blocks: 432000, execution_window_blocks: 100800, scheduled_items: 0 } })
    const message = write(dir, 'set-payout.json', `${JSON.stringify(SET_PAYOUT)}\n`)
    const base = ['--message', message, '--chain-id', 'thorchain-1', '--timelock', TIMELOCK, '--proxy', PROXY, '--height', '28400000', '--expiry', '28400500', '--cosigners', config]
    const bytes = new TextEncoder().encode(JSON.stringify(SET_PAYOUT))
    const digest = toHex(govCosignDigest('thorchain-1', TIMELOCK, 1, 9, forwardPayload(PROXY, bytes), 28400500))
    const show = lines()
    run(['cosign-show', ...base], show.out)
    assert.ok(show.list.includes(`digest ${digest}`))
    assert.ok(show.list.some(line => line.includes('node.set_payout')))
    for (const i of [0, 2]) run(['cosign', '--key', join(dir, `c${i}.key`), '--out', join(dir, `part${i}.json`), ...base], () => {})
    run(['cosign-combine', '--parts', `${join(dir, 'part0.json')},${join(dir, 'part2.json')}`, '--message', message, '--height', '28400100', '--cosigners', config, '--proxy', PROXY,
      '--out', join(dir, 'cosign.json'), '--message-out', join(dir, 'f0.json')], () => {})
    const cosign = JSON.parse(readFileSync(join(dir, 'cosign.json'), 'utf8'))
    cosign.signers.forEach((index: number, i: number) => assert.ok(slhVerify(SLH_DSA_SHA2_192S, fromHex(digest), fromBase64(cosign.signatures[i]), fromHex([k0, k1, k2][index]))))
    const f0 = JSON.parse(readFileSync(join(dir, 'f0.json'), 'utf8'))
    assert.deepEqual(f0, { forward: { contract_addr: PROXY, msg: toBase64(bytes), cosign } })
    assert.deepEqual(freeze.errors('hops-timelock/raw/execute.json', f0), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

/** Release C's (E-89) node mimir keys: `deposit_delay` is no key of freeze 3 v2.13.1; v2.14.1's own example of the tally, with that key. */
const TALLY_C = { node: { mimir_tally: { key: 'deposit_delay' } } }

test('FU-N11 (KI-O2): both freezes are pinned; --release c checks a release C proposal against v2.14.1 (shown, signed by two of three, combined); the default is release B\'s v2.13.1, which refuses it, saying v2.14.1 takes it; a copy of the other freeze or another release is refused', () => {
  assert.deepEqual([FREEZE3_PINS.b.version, FREEZE3_PINS.c.version, FREEZE3_PINS.c.source], ['v2.13.1', 'v2.14.1', 'c9842fbfeb65a22b847f7f188a57a3ac10464378'])
  assert.match(readFileSync(join(defaultFreezeDir('c'), 'SOURCE.txt'), 'utf8'), /branch: release\/post-audit\ncommit: c9842fbfeb65a22b847f7f188a57a3ac10464378/)
  const c = new Freeze3(defaultFreezeDir('c'), 'c')
  for (const file of FREEZE3_FILES.slice(2)) assert.ok(c.schema(file))
  // Of the three schemas only the proxy's execute message differs; the timelock's execute and the proxy's migrate messages are byte-equal.
  for (const file of FREEZE3_FILES.slice(2)) {
    assert.equal(readFileSync(join(defaultFreezeDir('b'), file)).equals(readFileSync(join(defaultFreezeDir('c'), file))), file !== 'hops-proxy/raw/execute.json', file)
  }
  assert.deepEqual(c.errors('hops-proxy/raw/execute.json', TALLY_C), [])
  assert.ok(freeze.errors('hops-proxy/raw/execute.json', TALLY_C).length)
  assert.deepEqual([parseFreezeRelease(undefined), parseFreezeRelease('c'), parseFreezeRelease('B')], ['b', 'c', 'b'])
  assert.throws(() => parseFreezeRelease('d'), /--release must be b or c/)
  assert.throws(() => new Freeze3(defaultFreezeDir('b'), 'c'), /is freeze 3 v2\.13\.1 \(release B\), not v2\.14\.1 \(release C\): pass --release b/)
  assert.throws(() => new Freeze3(defaultFreezeDir('c')), /is freeze 3 v2\.14\.1 \(release C\), not v2\.13\.1 \(release B\): pass --release c/)
  const dir = mkdtempSync(join(tmpdir(), 'cosign-fu-n11-'))
  try {
    const { list, out } = lines()
    for (const i of [0, 1, 2]) run(['keygen', '--kind', 'operator', '--out', join(dir, `c${i}.key`)], out)
    const [k0, k1, k2] = list.slice(0, 3)
    const config = write(dir, 'config.json', { data: { dao: OPERATOR, cosigners: [k0, k1, k2], cosign_threshold: 2, emergency_threshold: 3, delay_blocks: 43200, config_version: 1, forward_nonce: 11, min_delay_blocks: 43200, max_delay_blocks: 432000, execution_window_blocks: 100800, scheduled_items: 0 } })
    const message = write(dir, 'tally-c.json', `${JSON.stringify(TALLY_C)}\n`)
    const base = ['--message', message, '--chain-id', 'thorchain-1', '--timelock', TIMELOCK, '--proxy', PROXY, '--height', '28400000', '--expiry', '28400500', '--cosigners', config]
    // The default (release B in service): refused, naming the freeze that takes it.
    assert.throws(() => run(['cosign-show', ...base], () => {}),
      /does not validate against freeze 3 v2\.13\.1 hops-proxy\/raw\/execute\.json: .*\(it validates against freeze 3 v2\.14\.1 \(release C\): pass --release c if the proposal is for release C\)/)
    assert.throws(() => run(['cosign', '--key', join(dir, 'c0.key'), '--out', join(dir, 'never.json'), ...base], () => {}), /does not validate against freeze 3 v2\.13\.1/)
    assert.throws(() => run(['cosign-show', ...base, '--release', 'x'], () => {}), /--release must be b or c/)
    assert.throws(() => run(['cosign-show', ...base, '--release', 'c', '--freeze', defaultFreezeDir('b')], () => {}), /is freeze 3 v2\.13\.1 \(release B\), not v2\.14\.1/)
    // --release c: shown, signed, combined; the digest is the contract's (the timelock and its digest are release B's and C's alike).
    const bytes = new TextEncoder().encode(JSON.stringify(TALLY_C))
    const digest = toHex(govCosignDigest('thorchain-1', TIMELOCK, 1, 11, forwardPayload(PROXY, bytes), 28400500))
    const show = lines()
    run(['cosign-show', ...base, '--release', 'c'], show.out)
    assert.ok(show.list.includes(`digest ${digest}`), show.list.join('\n'))
    assert.ok(show.list.includes('schemas: freeze 3 v2.14.1 (release C)'))
    assert.ok(show.list.some(line => line.includes('node.mimir_tally')), show.list.join('\n'))
    for (const i of [0, 1]) run(['cosign', '--key', join(dir, `c${i}.key`), '--out', join(dir, `part${i}.json`), ...base, '--release', 'c'], () => {})
    const combined = lines()
    run(['cosign-combine', '--parts', `${join(dir, 'part0.json')},${join(dir, 'part1.json')}`, '--message', message, '--height', '28400100', '--cosigners', config, '--proxy', PROXY,
      '--release', 'c', '--out', join(dir, 'cosign.json'), '--message-out', join(dir, 'forward.json')], combined.out)
    assert.ok(combined.list.includes(`wrote ${join(dir, 'forward.json')}: the message with the co-signature, validated against freeze 3 v2.14.1 (release C)`), combined.list.join('\n'))
    const cosign = JSON.parse(readFileSync(join(dir, 'cosign.json'), 'utf8'))
    cosign.signers.forEach((index: number, i: number) => assert.ok(slhVerify(SLH_DSA_SHA2_192S, fromHex(digest), fromBase64(cosign.signatures[i]), fromHex([k0, k1, k2][index]))))
    const forward = JSON.parse(readFileSync(join(dir, 'forward.json'), 'utf8'))
    assert.deepEqual(forward, { forward: { contract_addr: PROXY, msg: toBase64(bytes), cosign } })
    assert.deepEqual(c.errors('hops-timelock/raw/execute.json', forward), [])
    // A message both freezes take (release B's set_payout): the same digest under either; the shown freeze says which one checked it.
    const payout = write(dir, 'set-payout.json', `${JSON.stringify(SET_PAYOUT)}\n`)
    const both = ['--message', payout, '--chain-id', 'thorchain-1', '--timelock', TIMELOCK, '--proxy', PROXY, '--height', '28400000', '--expiry', '28400500', '--cosigners', config]
    const asB = lines()
    const asC = lines()
    run(['cosign-show', ...both], asB.out)
    run(['cosign-show', ...both, '--release', 'c'], asC.out)
    assert.deepEqual(asB.list.filter(line => line.startsWith('digest ')), asC.list.filter(line => line.startsWith('digest ')))
    assert.deepEqual([asB.list.includes('schemas: freeze 3 v2.13.1 (release B)'), asC.list.includes('schemas: freeze 3 v2.14.1 (release C)')], [true, true])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('contract vectors (hops-int 3e9aa75, run natively): payloads and digests of kinds 1-4 and of every guardian action equal the contracts\' own code, directly and through prepare()', () => {
  let n = 0
  for (const c of VECTORS.cases) {
    const values = { chainId: c.chain_id, height: Math.max(1, c.expiry - 500), expiry: c.expiry, timelock: c.timelock, proxy: c.contract ?? c.proxy }
    if (c.type === 'forward') {
      const payload = forwardPayload(c.contract, fromBase64(c.msg_b64))
      assert.equal(toHex(payload), c.rust.payload_digest, c.id)
      assert.equal(toHex(govCosignDigest(c.chain_id, c.timelock, 1, c.nonce, payload, c.expiry)), c.rust.digest, c.id)
      assert.equal(prepare(c.msg, { ...values, nonce: c.nonce }, freeze).digest, c.rust.digest, `${c.id} (bare G message)`)
      assert.equal(prepare({ forward: { contract_addr: c.contract, msg: c.msg_b64, cosign: '<COSIGN>' } }, { ...values, nonce: c.nonce }, freeze).digest, c.rust.digest, `${c.id} (F0)`)
      n++
    } else if (c.type === 'action') {
      const payload = actionPayload(c.action as TimelockAction)
      assert.equal(toHex(payload), c.rust.payload_digest, c.id)
      assert.equal(toHex(govCosignDigest(c.chain_id, c.timelock, c.kind, c.item_id, payload, c.expiry)), c.rust.digest, c.id)
      const message = c.kind === 2 ? { schedule: { action: c.action, cosign: '<COSIGN>' } }
        : c.kind === 3 ? { cancel_by_cosigners: { id: c.item_id, cosign: '<COSIGN>' } } : { emergency_execute: { id: c.item_id, cosign: '<COSIGN>' } }
      assert.equal(prepare(message, { ...values, itemId: c.item_id, action: c.kind === 2 ? undefined : c.action }, freeze).digest, c.rust.digest, c.id)
      if (c.kind === 3) assert.equal(prepare({ cancel: { id: c.item_id, cosign: '<COSIGN>' } }, { ...values, itemId: c.item_id, action: c.action }, freeze).digest, c.rust.digest, `${c.id} (cancel)`)
      n++
    } else if (c.type === 'guardian') {
      const deployment = { deploymentId: fromHex(c.deployment_id), chainId: c.chain_id, proxy: c.proxy }
      assert.equal(toHex(guardianDigest(deployment, c.action, c.blocks, c.nonce, c.expiry)), c.rust.digest, c.id)
      const action = c.blocks ? { [c.name]: { blocks: c.blocks } } : { [c.name]: {} }
      assert.equal(prepare({ guardian: { action, cosign: '<COSIGN>' } }, { ...values, guardianNonce: c.nonce }, freeze).digest, c.rust.digest, `${c.id} (X01, deployment id from chain id and proxy)`)
      n++
    }
  }
  assert.equal(n, 15)
  // the spec vector of row 22 (bunker/spec-vectors signatures.json)
  const gov = SPEC.gov_cosign
  assert.equal(toHex(govCosignDigest(SPEC_KEYS.chain_id, gov.timelock, gov.kind, gov.nonce_or_id, fromHex(gov.payload_digest), gov.expiry_height)), gov.digest)
})

test('contract vectors: key files from the test seeds give RustCrypto\'s keys and deterministic signatures; the contracts\' verify_cosign accepted this tool\'s hedged signatures (and refused them at a wrong height, digest or threshold)', () => {
  for (const c of VECTORS.cases.filter((item: any) => item.type === 'sign')) {
    const key = slhKeygenFromSeeds(SLH_DSA_SHA2_192S, fromHex(c.seed))
    assert.equal(toHex(key.publicKey), c.rust.public_key, c.id)
    assert.equal(toBase64(slhSignDeterministic(SLH_DSA_SHA2_192S, fromHex(c.digest), key.secretKey)), c.rust.signature_b64, `${c.id}: the same bytes as RustCrypto`)
  }
  const verify = VECTORS.cases.filter((item: any) => item.type === 'verify')
  assert.equal(verify.length, 7)
  for (const c of verify) {
    assert.equal(c.rust.ok, c.want_ok, c.id)
    if (!c.want_ok) continue
    c.cosign.signers.forEach((index: number, i: number) => assert.ok(slhVerify(SLH_DSA_SHA2_192S, fromHex(c.digest), fromBase64(c.cosign.signatures[i]), fromHex(c.keys[index])), c.id))
  }
  assert.deepEqual(verify.filter((c: any) => !c.want_ok).map((c: any) => c.rust.error), ['Expired', 'Expired', 'BadSignature(0)', 'BelowThreshold'])
})

test('hops-cli cosign end to end: show, two of three sign, combine into COSIGN and the F0 forward (and a P3 proposal list); the refusals before anything is signed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cosign-'))
  try {
    const { list, out } = lines()
    for (const i of [0, 1, 2]) run(['keygen', '--kind', 'operator', '--out', join(dir, `c${i}.key`)], out)
    run(['keygen', '--kind', 'operator', '--out', join(dir, 'guardian.key')], out)
    run(['keygen', '--kind', 'attest', '--out', join(dir, 'attest.key')], out)
    const [k0, k1, k2] = list.slice(0, 3)
    const config = write(dir, 'config.json', { data: { dao: OPERATOR, cosigners: [k0, k1, k2], cosign_threshold: 2, emergency_threshold: 3, delay_blocks: 43200, config_version: 1, forward_nonce: 4, min_delay_blocks: 43200, max_delay_blocks: 432000, execution_window_blocks: 100800, scheduled_items: 0 } })
    const g01 = write(dir, 'g01.json', `${JSON.stringify(G01)}\n`)
    const base = ['--message', g01, '--chain-id', 'thorchain-1', '--timelock', TIMELOCK, '--proxy', PROXY, '--height', '28400000', '--expiry', '28400500', '--cosigners', config]
    const digest = toHex(govCosignDigest('thorchain-1', TIMELOCK, 1, 4, forwardPayload(PROXY, new TextEncoder().encode(JSON.stringify(G01))), 28400500))

    const show = lines()
    run(['cosign-show', ...base], show.out)
    assert.ok(show.list.includes(`digest ${digest}`), 'the nonce comes from the configuration file (forward_nonce 4)')
    assert.ok(show.list.some(line => line.includes('node.invite: invite operator thor1qtzjsl3zz0vvg350wdgq7xfvvucrtkl67lhq9k')))
    assert.ok(show.list.some(line => line.includes('valid until block 28,400,500 (now 28,400,000: 500 blocks, about 50 min)')))
    const prepared = write(dir, 'prepared.json', { data: { kind: 1, nonce_or_id: 4, payload_digest: toHex(forwardPayload(PROXY, new TextEncoder().encode(JSON.stringify(G01)))), expiry_height: 28400500, digest } })
    const checked = lines()
    run(['cosign-show', ...base, '--prepared', prepared, '--expect-digest', digest], checked.out)
    assert.ok(checked.list.includes('cross-check: the timelock\'s answer equals the recomputed values'))

    // refusals: nothing is signed
    const refuse = (args: string[], pattern: RegExp, why: string) => assert.throws(() => run(args, () => {}), pattern, why)
    const without = (name: string) => { const i = base.indexOf(name); return [...base.slice(0, i), ...base.slice(i + 2)] }
    const sign = (key: string, outName: string, args = base) => ['cosign', '--key', join(dir, key), '--out', join(dir, outName), ...args]
    refuse([...sign('c0.key', 'x.json', without('--expiry')), '--expiry', '28400000'], /refused: expiry 28400000 is not after the height now/, 'an expiry at the height now')
    refuse([...sign('c0.key', 'x.json', without('--expiry')), '--expiry', '28399990'], /refused: expiry 28399990 is not after/, 'an expired expiry')
    refuse([...sign('c0.key', 'x.json', without('--expiry')), '--expiry', '28400601'], /more than 600 blocks after the height now/, 'one block too far')
    refuse(sign('attest.key', 'x.json'), /not an SLH-DSA-SHA2-192s operator key file .*Unexpected key file size/, 'an attestation key file')
    refuse(sign('guardian.key', 'x.json'), /is not one of the configured co-signer keys/, 'a key outside the configured set')
    refuse([...sign('c0.key', 'x.json'), '--expect-digest', '00'.repeat(32)], /is not the expected one/, 'the timelock\'s digest differs')
    refuse([...sign('c0.key', 'x.json'), '--prepared', write(dir, 'p2.json', { kind: 1, nonce_or_id: 5, digest })], /answer has nonce_or_id 5, recomputed here 4/, 'the timelock answered for another nonce')
    refuse([...sign('c0.key', 'x.json'), '--nonce', '3'], /--nonce 3, but the configuration file says 4/, 'a stale nonce')
    refuse([...sign('c0.key', 'x.json', without('--chain-id')), '--chain-id', ''], /--chain-id is required/, 'no chain id')
    refuse(sign('c0.key', 'x.json', [...without('--message'), '--message', write(dir, 'bad.json', { node: { invite: { operator: OPERATOR, extra: 1 } } })]),
      /does not validate against freeze 3 v2.13.1 hops-proxy\/raw\/execute.json/, 'a message freeze 3 refuses')
    refuse(sign('c0.key', 'x.json', [...without('--message'), '--message', write(dir, 'f0other.json', { forward: { contract_addr: OPERATOR, msg: toBase64(new TextEncoder().encode(JSON.stringify(G01))), cosign: '<COSIGN>' } })]),
      /the forward goes to thor1qtzj.*not to the proxy/, 'a forward to another contract')
    refuse(sign('c0.key', 'x.json', [...without('--message'), '--message', write(dir, 't05.json', { execute: { id: 1 } })]), /needs no co-signature/, 'T05')
    refuse(sign('c0.key', 'x.json', [...without('--message'), '--message', write(dir, 't08.json', { cancel_by_cosigners: { id: 0, cosign: '<COSIGN>' } }), '--item-id', '0']),
      /--action .* is required: kinds 3 and 4 sign that action/, 'kind 3 without the shown action')
    refuse(sign('c0.key', 'x.json', [...without('--message'), '--message', write(dir, 't03.json', { schedule: { action: { update_config: { dao: OPERATOR, cosigners: [k0, k1, k2], cosign_threshold: 1, emergency_threshold: 3, delay_blocks: 43200 } }, cosign: '<COSIGN>' } }), '--item-id', '1']),
      /k-of-n needs/, 'a schedule the timelock would refuse')
    refuse(sign('c0.key', 'x.json', [...without('--message'), '--message', write(dir, 't02.json', { schedule: { action: { register_rescue_code: { code_id: 9, checksum: 'ab'.repeat(32) } }, cosign: '<COSIGN>' } }), '--item-id', '0']),
      /--item-id .* is required for a schedule/, 'item id 0 (ids start at 1)')
    refuse(sign('c0.key', 'x.json', [...without('--message'), '--message', join(dir, 't02.json'), '--item-id', '2']),
      /--item-id 2, but the timelock's next item id is 1 \(scheduled_items 0 \+ 1/, 'a schedule id other than scheduled_items + 1')
    const nextId = lines()
    run(['cosign-show', ...without('--message'), '--message', join(dir, 't02.json')], nextId.out)
    assert.ok(nextId.list.some(line => line.includes('schedule item 1 (the id it will get')), 'without --item-id: scheduled_items + 1 from the configuration file')
    assert.ok(!nextId.list.some(line => line.includes('WARNING')))
    // Errata E-140 (5), F16: release B's rescue build named for the rescue lane is called out.
    const oldRescue = lines()
    run(['cosign-show', ...without('--message'), '--message', write(dir, 't02b.json', { schedule: { action: { register_rescue_code: { code_id: 204, checksum: RESCUE_B_PROXY_CHECKSUM } }, cosign: '<COSIGN>' } })], oldRescue.out)
    assert.ok(oldRescue.list.some(line => line.includes('WARNING: this checksum is release B\'s rescue build (code 204)') && line.includes('E-129')))
    assert.throws(() => run(sign('c0.key', 'x.json', [...base, '--kind', 'schedule']), () => {}), /--kind schedule, but the message is a forward/)

    // two of three sign (keys 0 and 2), combine
    const s0 = lines()
    run(sign('c0.key', 'part0.json'), s0.out)
    assert.ok(s0.list.includes(`digest ${digest}`) && s0.list.some(line => line.startsWith('signer: key 0 of 3')))
    refuse(sign('c0.key', 'part0.json'), /exists already/, 'a part is never overwritten')
    run(sign('c2.key', 'part2.json'), () => {})
    const combineArgs = (parts: string[], extra: string[] = []) => ['cosign-combine', '--parts', parts.map(p => join(dir, p)).join(','), '--message', g01, '--height', '28400100', '--cosigners', config, '--proxy', PROXY, ...extra]
    const c = lines()
    run([...combineArgs(['part2.json', 'part0.json']), '--out', join(dir, 'cosign.json'), '--message-out', join(dir, 'f0.json')], c.out)
    const cosign = JSON.parse(readFileSync(join(dir, 'cosign.json'), 'utf8'))
    assert.deepEqual(Object.keys(cosign), ['signers', 'signatures', 'expiry_height'], 'the template\'s COSIGN shape')
    assert.deepEqual([cosign.signers, cosign.expiry_height], [[0, 2], 28400500], 'ascending key indices')
    cosign.signers.forEach((index: number, i: number) => assert.ok(slhVerify(SLH_DSA_SHA2_192S, fromHex(digest), fromBase64(cosign.signatures[i]), fromHex([k0, k1, k2][index]))))
    const f0 = readFileSync(join(dir, 'f0.json'), 'utf8').trim()
    assert.equal(f0, JSON.stringify({ forward: { contract_addr: PROXY, msg: toBase64(new TextEncoder().encode(JSON.stringify(G01))), cosign } }), 'F0 as render-validate builds it')
    assert.deepEqual(freeze.errors('hops-timelock/raw/execute.json', JSON.parse(f0)), [])

    // the same signatures complete the DAO's P3 proposal list (the digest binds the forward, not the DAO's wrapper)
    const p3 = write(dir, 'p3.json', [{ wasm: { execute: { contract_addr: TIMELOCK, msg: toBase64(new TextEncoder().encode(JSON.stringify({ forward: { contract_addr: PROXY, msg: toBase64(new TextEncoder().encode(JSON.stringify(G01))), cosign: '<COSIGN>' } }))), funds: [] } } }])
    run(['cosign-combine', '--parts', `${join(dir, 'part0.json')},${join(dir, 'part2.json')}`, '--message', p3, '--height', '28400100', '--cosigners', config, '--proxy', PROXY,
      '--out', join(dir, 'cosign-p3.json'), '--message-out', join(dir, 'p3-signed.json')], () => {})
    const signedP3 = JSON.parse(readFileSync(join(dir, 'p3-signed.json'), 'utf8'))
    assert.equal(Buffer.from(signedP3[0].wasm.execute.msg, 'base64').toString('utf8'), f0, 'P3 carries exactly the F0 message')
    refuse(['cosign-show', ...without('--message'), '--message', write(dir, 'p3x.json', [{ wasm: { execute: { contract_addr: PROXY, msg: signedP3[0].wasm.execute.msg, funds: [] } } }])],
      /not on the timelock/, 'a proposal that executes on another contract')

    // combine refusals
    refuse([...combineArgs(['part0.json']), '--out', join(dir, 'x1.json')], /1 of the 2 signatures required/, 'below the threshold')
    refuse([...combineArgs(['part0.json', 'part0.json']), '--out', join(dir, 'x2.json')], /signer 0 appears twice/, 'one signer twice')
    refuse([...combineArgs(['part0.json', 'part2.json']), '--threshold', '3', '--out', join(dir, 'x3.json')], /--threshold 3, but the configuration file says 2/, 'a threshold other than the timelock\'s')
    const part2 = JSON.parse(readFileSync(join(dir, 'part2.json'), 'utf8'))
    const tampered = { ...part2, cosign: { ...part2.cosign, signatures: [toBase64(Uint8Array.from(fromBase64(part2.cosign.signatures[0]), (b, i) => (i === 100 ? b ^ 1 : b)))] } }
    write(dir, 'tampered.json', tampered)
    refuse([...combineArgs(['part0.json', 'tampered.json']), '--out', join(dir, 'x4.json')], /the signature of key 2 does not verify/, 'a changed signature')
    write(dir, 'late.json', { ...part2, expiry_height: 28400501 })
    refuse([...combineArgs(['part0.json', 'late.json']), '--out', join(dir, 'x5.json')], /signer 2 signed expiry 28400501/, 'another expiry')
    write(dir, 'moved.json', { ...part2, signer: 1, cosign: { ...part2.cosign, signers: [1] } })
    refuse([...combineArgs(['part0.json', 'moved.json']), '--out', join(dir, 'x6.json')], /signer 1's key is not the configured key at that index/, 'a key under another index')
    // a co-signer who signed for another chain (or another timelock): the digest differs, combine says so
    run(sign('c1.key', 'part1-other-chain.json', [...without('--chain-id'), '--chain-id', 'thorchain-2']), () => {})
    refuse([...combineArgs(['part0.json', 'part1-other-chain.json']), '--out', join(dir, 'x7.json')], /signer 1 signed digest .*the message gives/, 'parts of another chain')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('hops-cli cosign, guardian (X01): two of three guardian keys; the nonce of node_guardian; blocks 1 to 43,200; never inside a DAO proposal; kinds 2-4 against the timelock\'s answers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cosign-g-'))
  try {
    const { list, out } = lines()
    for (const i of [0, 1, 2]) run(['keygen', '--kind', 'operator', '--out', join(dir, `g${i}.key`)], out)
    const guardian = write(dir, 'node_guardian.json', { data: { address: OPERATOR, keys: list.slice(0, 3), threshold: 2, armed: true, nonce: 6, max_pause_blocks: 43200, paused_until: null, incident_until: null } })
    const x01 = (blocks: number) => write(dir, `x01-${blocks}.json`, { guardian: { action: { pause_deposits: { blocks } }, cosign: '<COSIGN>' } })
    const base = (blocks: number) => ['--message', x01(blocks), '--chain-id', 'thorchain-1', '--proxy', PROXY, '--height', '28400000', '--expiry', '28400400', '--guardian-keys', guardian]
    const want = toHex(guardianDigest({ deploymentId: fromHex('d265eb0af145b01618f32933feedaa758a91e7fe17e871d54452a1c383f104ab'), chainId: 'thorchain-1', proxy: PROXY }, 2, 14400, 6, 28400400))
    for (const i of [1, 2]) run(['cosign', '--key', join(dir, `g${i}.key`), '--out', join(dir, `gp${i}.json`), ...base(14400)], () => {})
    const show = lines()
    run(['cosign-combine', '--parts', `${join(dir, 'gp1.json')},${join(dir, 'gp2.json')}`, '--message', x01(14400), '--height', '28400010', '--guardian-keys', guardian, '--out', join(dir, 'gcosign.json'), '--message-out', join(dir, 'x01-signed.json')], show.out)
    assert.ok(show.list.includes(`digest ${want}`), 'the guardian digest of the spec vector\'s deployment (chain id and proxy)')
    assert.ok(show.list.some(line => line.includes('action 2 pause_deposits: pause new deposits for 14,400 blocks (about 24 h)')))
    const signed = JSON.parse(readFileSync(join(dir, 'x01-signed.json'), 'utf8'))
    assert.deepEqual(signed.guardian.cosign.signers, [1, 2])
    assert.deepEqual(freeze.errors('hops-proxy/raw/execute.json', signed), [])
    const bare = lines()
    run(['cosign-show', '--message', write(dir, 'action.json', { pause_deposits: { blocks: 14400 } }), ...base(14400).slice(2)], bare.out)
    assert.ok(bare.list.includes(`digest ${want}`), 'the guardian action alone gives the same X01 digest')
    assert.throws(() => run(['cosign-show', ...base(0)], () => {}), /pause_deposits.blocks: 1 to 43,200/)
    assert.throws(() => run(['cosign-show', ...base(43201)], () => {}), /pause_deposits.blocks: 1 to 43,200/)
    assert.throws(() => run(['cosign-show', ...base(14400), '--guardian-nonce', '5'], () => {}), /--guardian-nonce 5, but the configuration file says 6/)
    assert.throws(() => run(['cosign-show', ...base(14400).slice(0, 1), write(dir, 'p3g.json', [{ wasm: { execute: { contract_addr: TIMELOCK, msg: toBase64(new TextEncoder().encode(readFileSync(x01(14400), 'utf8'))), funds: [] } } }]),
      ...base(14400).slice(2), '--timelock', TIMELOCK, '--cosigners', list.slice(0, 3).join(',')], () => {}), /a guardian message is sent by the guardian account/)

    // kinds 2-4: the timelock's schedule_digest / item_digest answers as cross-checks (here: the contract vectors' values)
    const keys = list.slice(0, 3).join(',')
    for (const id of ['schedule-register_rescue_code', 'cancel-migrate', 'emergency-migrate']) {
      const c = byId(id)
      const message = c.kind === 2 ? { schedule: { action: c.action, cosign: '<COSIGN>' } } : c.kind === 3 ? { cancel_by_cosigners: { id: c.item_id, cosign: '<COSIGN>' } } : { emergency_execute: { id: c.item_id, cosign: '<COSIGN>' } }
      const args = ['cosign-show', '--message', write(dir, `${id}.json`, message), '--chain-id', c.chain_id, '--timelock', c.timelock, '--item-id', String(c.item_id), '--height', String(c.expiry - 400), '--expiry', String(c.expiry), '--cosigners', keys]
      const answer = { kind: c.kind, nonce_or_id: c.item_id, payload_digest: c.rust.payload_digest, expiry_height: c.expiry, digest: c.rust.digest, ...(c.kind === 2 ? {} : { action: c.action }) }
      const withAction = c.kind === 2 ? args : [...args, '--action', write(dir, `${id}-item.json`, { data: { id: c.item_id, action: c.action, status: { pending: {} } } })]
      const ok = lines()
      run([...withAction, '--prepared', write(dir, `${id}-answer.json`, { data: answer })], ok.out)
      assert.ok(ok.list.includes(`digest ${c.rust.digest}`), id)
      if (c.kind !== 2) {
        const other = { migrate: { ...c.action.migrate, new_code_id: 999 } }
        assert.throws(() => run([...args, '--action', write(dir, `${id}-other.json`, other), '--prepared', write(dir, `${id}-answer2.json`, answer)], () => {}),
          /answer has payload_digest/, `${id}: the action shown is not the stored one`)
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
