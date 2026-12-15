import assert = require('node:assert/strict')
import test = require('node:test')

import { startMock } from '../testing/harness'
import { HopsChain, parseRescueCodes, proxyCodeReader, RescueCode } from './chain'
import { ChainAnswerError } from './chainTypes'
import { createHopsMonitor, isRescueBuild } from './monitor'
import { DEFAULT_PROXY_CHECKSUMS, proxyBuildFor, ProxyChecksums, RELEASE_B_PROXY_CHECKSUM, RESCUE_B_PROXY_CHECKSUM } from './proxyBuild'
import { RELEASE_C_CUT, RELEASE_C_PROXY, RELEASE_C_RESCUE } from '../testing/releaseC'

// Errata E-10, T02 (FU-REVIEW3, DEPLOY_FINAL RUNBOOK §11): the node knows release B's pair by checksum, and any other proxy code only by the
// checksums its settings add. A runbook once gave node1 the archived cut 02c8b00's pair for release C, so release C's rescue build of the
// cut then (7b591e7) read as `unknown` and the E-10 guards never engaged. The node now also asks the proxy's admin, the upgrade timelock,
// which codes it registered for its rescue lane (`rescue_codes {}`): the DAO registers the proxy's rescue build there after each
// instantiate (T02), and the rescue lane migrates only to such a code. Release C's codes here are those of the cut the storer stores
// (testing/releaseC.ts: test-vectors/release-c/cut.json).

/** Stale settings: the archived cut 02c8b00's pair (hops-final RELEASE_C_NOTES §4), which names none of the stored cut's codes. */
const RUNBOOK_RELEASE = 'a3394343a4646340ba226a6ca9a5945983b20e513ce0fa728e6c866da0ee6c5d'
const RUNBOOK_RESCUE = '96061077bc739f0f6ccded9eb368d696ae277ada3c5495311f5283fbb5b5312f'
const RUNBOOK_CHECKSUMS: ProxyChecksums = {
  release: [...DEFAULT_PROXY_CHECKSUMS.release, RUNBOOK_RELEASE], rescue: [...DEFAULT_PROXY_CHECKSUMS.rescue, RUNBOOK_RESCUE],
}
const OPERATOR = 'thor1operator00000000000000000000000000000000000000000000000000'

/** A monitor over the mock proxy whose `rescue_codes` reads are counted (and may be made to fail). */
const setup = (options: { checksums?: ProxyChecksums } = {}) => {
  const proxy = startMock()
  let clock = 1_000_000
  let fail: Error | undefined
  const asked: string[] = []
  const counted: string[] = []
  const lines: string[] = []
  const chain: HopsChain = {
    ...proxy.chain,
    rescueCodes: async (timelock: string) => {
      asked.push(timelock)
      if (fail) throw fail
      return proxy.chain.rescueCodes!(timelock)
    },
  }
  const monitor = createHopsMonitor({
    chain, operator: OPERATOR, publicKey: () => new Uint8Array(32), clock: () => clock, graceMs: 10 ** 12,
    metrics: { count: (name: string) => counted.push(name) } as never, log: line => lines.push(line),
    ...(options.checksums ? { checksums: options.checksums } : {}),
  })
  return {
    proxy, monitor, asked, counted, lines,
    advance(ms: number) { clock += ms },
    failWith(error: Error | undefined) { fail = error },
    build: async () => (await monitor.refresh()).proxyBuild,
  }
}

test('errata E-10, T02: release C\'s rescue build, unknown by checksum under the runbook\'s 02c8b00 values, is the rescue build once the proxy\'s timelock registered it', async () => {
  const node = setup({ checksums: RUNBOOK_CHECKSUMS })
  node.proxy.registerRescueCode(206, RELEASE_C_RESCUE)
  // Release C's release build: none of the runbook's values names it, and the timelock registered it for nothing: unknown (served as release).
  node.proxy.setProxyCode({ codeId: 205, checksum: RELEASE_C_PROXY })
  assert.equal(await node.build(), 'unknown')
  // The DAO migrates the proxy to its rescue build (code 206): the timelock's registration names it.
  node.proxy.setProxyCode({ codeId: 206, checksum: RELEASE_C_RESCUE })
  const snapshot = await node.monitor.refresh()
  assert.deepEqual([snapshot.proxyBuild, isRescueBuild(snapshot), snapshot.proxyCode], ['rescue', true, { codeId: 206, checksum: RELEASE_C_RESCUE, admin: node.proxy.timelock }])
  assert.ok(node.lines.some(line => /ALERT: the proxy runs its rescue build \(code 206, registered in the timelock's rescue lane\)/.test(line)), node.lines.join('\n'))
  assert.ok(node.counted.includes('hops.monitor.proxy_rescue_build'))
  // Release B's rescue build by its checksum, as before: the log names no registration.
  node.proxy.setProxyCode({ codeId: 204, checksum: RESCUE_B_PROXY_CHECKSUM })
  assert.equal(await node.build(), 'rescue')
  assert.ok(node.lines.some(line => /ALERT: the proxy runs its rescue build \(code 204\):/.test(line)))
})

test('errata E-10: with the store record\'s values set, the cut\'s release build reads release and its rescue build rescue by checksum; the timelock is never asked', async () => {
  const cut = RELEASE_C_CUT.build_tree_commit.slice(0, 7)
  const node = setup({ checksums: { release: [...DEFAULT_PROXY_CHECKSUMS.release, RELEASE_C_PROXY], rescue: [...DEFAULT_PROXY_CHECKSUMS.rescue, RELEASE_C_RESCUE] } })
  node.proxy.setProxyCode({ codeId: 205, checksum: RELEASE_C_PROXY })
  assert.equal(await node.build(), 'release', `the release build of ${cut}`)
  // The DAO migrates to the rescue build before the timelock registered it (or the registry cannot be read): rescue all the same.
  node.proxy.setProxyCode({ codeId: 206, checksum: RELEASE_C_RESCUE })
  assert.equal(await node.build(), 'rescue', `the rescue build of ${cut}`)
  assert.deepEqual(node.asked, [])
  // Release B's pair stays known beside it.
  node.proxy.setProxyCode({ codeId: 203, checksum: RELEASE_B_PROXY_CHECKSUM })
  assert.equal(await node.build(), 'release')
})

test('errata E-10, T02: the timelock is asked only for a code the checksums do not name, once per code, again after 10 minutes while it is not registered, never once it is', async () => {
  const node = setup()
  // Release B's release build by its checksum: the timelock is never asked.
  assert.equal(await node.build(), 'release')
  assert.deepEqual(node.asked, [])
  // A code the node does not know: asked at once, then not again within the interval.
  node.proxy.setProxyCode({ codeId: 205, checksum: RELEASE_C_PROXY })
  assert.equal(await node.build(), 'unknown')
  assert.equal(await node.build(), 'unknown')
  assert.deepEqual(node.asked, [node.proxy.timelock])
  node.advance(599_999)
  await node.build()
  assert.equal(node.asked.length, 1)
  // A registration made after a migration through the delay lane shows at the next reading after the interval.
  node.proxy.registerRescueCode(205, RELEASE_C_PROXY)
  node.advance(1)
  assert.equal(await node.build(), 'rescue')
  assert.equal(node.asked.length, 2)
  // Registered: never asked again (the timelock never removes a registration).
  node.advance(10 * 600_000)
  assert.equal(await node.build(), 'rescue')
  assert.equal(node.asked.length, 2)
  // Another code: asked at once.
  node.proxy.setProxyCode({ codeId: 207, checksum: 'ab'.repeat(32) })
  assert.equal(await node.build(), 'unknown')
  assert.equal(node.asked.length, 3)
  // Another admin (an admin change through the timelock): asked at once, of that admin.
  const other = 'thor1othertimelock0000000000000000000000000000000000000000000000'
  node.proxy.setProxyAdmin(other)
  assert.equal(await node.build(), 'unknown')
  assert.deepEqual(node.asked.slice(3), [other])
  // No admin: nothing to ask (no migration is possible any more).
  node.proxy.setProxyAdmin(null)
  assert.equal(await node.build(), 'unknown')
  assert.equal(node.asked.length, 4)
})

test('errata E-10, T02: a failed reading keeps the last one and is asked again at once; an admin that is no timelock registers nothing; a wrong answer is no registry', async () => {
  const node = setup()
  node.proxy.registerRescueCode(206, RELEASE_C_RESCUE)
  node.proxy.setProxyCode({ codeId: 206, checksum: RELEASE_C_RESCUE })
  assert.equal(await node.build(), 'rescue')
  // The RPC is away: the registration read before still holds (and a registered code is not asked again anyway).
  node.failWith(new Error('fetch failed'))
  assert.equal(await node.build(), 'rescue')
  // A new code while the RPC is away: no reading, unknown, asked again at the very next reading.
  node.proxy.setProxyCode({ codeId: 207, checksum: 'cd'.repeat(32) })
  assert.equal(await node.build(), 'unknown')
  assert.equal(await node.build(), 'unknown')
  const asked = node.asked.length
  assert.deepEqual(node.counted.filter(name => name === 'hops.monitor.rescue_codes_failed').length, 2)
  node.proxy.registerRescueCode(207, 'cd'.repeat(32))
  node.failWith(undefined)
  assert.equal(await node.build(), 'rescue')
  assert.equal(node.asked.length, asked + 1)
  // An admin that refuses the query (no timelock) or is no contract at all: nothing registered, asked again only after the interval.
  for (const error of [new Error('Error parsing into type dao_core::msg::QueryMsg: unknown variant `rescue_codes`'), new Error('address thor1x: no such contract')]) {
    const other = setup()
    other.proxy.setProxyCode({ codeId: 205, checksum: RELEASE_C_PROXY })
    other.failWith(error)
    assert.equal(await other.build(), 'unknown')
    assert.equal(await other.build(), 'unknown')
    assert.equal(other.asked.length, 1, error.message)
    assert.deepEqual(other.counted.filter(name => name.startsWith('hops.monitor.rescue_codes')), ['hops.monitor.rescue_codes_none'])
    other.advance(600_000)
    await other.build()
    assert.equal(other.asked.length, 2)
  }
  // A timelock answer that is not the timelock's shape is a failed reading, never an empty registry that would end the asking.
  const wrong = setup()
  wrong.proxy.setProxyCode({ codeId: 205, checksum: RELEASE_C_PROXY })
  wrong.failWith(new ChainAnswerError('rescue_codes'))
  await wrong.build()
  await wrong.build()
  assert.equal(wrong.asked.length, 2)
})

test('errata E-10, T02: the checksums the node knows win over the registry; a registration names a code id with the checksum the timelock checked', () => {
  const at = (codeId: number, checksum: string) => ({ codeId, checksum, admin: 'thor1timelock' })
  const registry: RescueCode[] = [{ codeId: 206, checksum: RELEASE_C_RESCUE }, { codeId: 203, checksum: RELEASE_B_PROXY_CHECKSUM }]
  assert.equal(proxyBuildFor(at(206, RELEASE_C_RESCUE), DEFAULT_PROXY_CHECKSUMS, registry), 'rescue')
  assert.equal(proxyBuildFor(at(206, RELEASE_C_RESCUE.toUpperCase()), DEFAULT_PROXY_CHECKSUMS, registry), 'rescue')
  // A known release build stays the release build, whatever a registration says.
  assert.equal(proxyBuildFor(at(203, RELEASE_B_PROXY_CHECKSUM), DEFAULT_PROXY_CHECKSUMS, registry), 'release')
  // The same id with other bytes, or the same bytes under another id: not the registered code.
  assert.equal(proxyBuildFor(at(206, 'ab'.repeat(32)), DEFAULT_PROXY_CHECKSUMS, registry), 'unknown')
  assert.equal(proxyBuildFor(at(208, RELEASE_C_RESCUE), DEFAULT_PROXY_CHECKSUMS, registry), 'unknown')
  // A checksum the settings name as the release build: release, registered or not; as the rescue build: rescue without a registration.
  assert.equal(proxyBuildFor(at(206, RELEASE_C_RESCUE), { release: [RELEASE_C_RESCUE], rescue: [] }, registry), 'release')
  assert.equal(proxyBuildFor(at(206, RELEASE_C_RESCUE), { release: [], rescue: [RELEASE_C_RESCUE] }, []), 'rescue')
  assert.equal(proxyBuildFor(undefined, DEFAULT_PROXY_CHECKSUMS, registry), 'unknown')
})

test('errata E-10, T02: the timelock\'s rescue_codes answer is read field by field; anything else is a wrong answer', () => {
  const entry = { code_id: 206, checksum: RELEASE_C_RESCUE.toUpperCase(), registered_height: 28_700_000 }
  assert.deepEqual(parseRescueCodes({ codes: [entry], emergency_activations: [['thor1proxy', 28_800_000]] }), [{ codeId: 206, checksum: RELEASE_C_RESCUE }])
  assert.deepEqual(parseRescueCodes({ codes: [], emergency_activations: [] }), [])
  for (const answer of [
    null, [], { codes: [] }, { emergency_activations: [] }, { codes: {}, emergency_activations: [] },
    { codes: [{ ...entry, code_id: -1 }], emergency_activations: [] }, { codes: [{ ...entry, code_id: '206' }], emergency_activations: [] },
    { codes: [{ ...entry, code_id: 1.5 }], emergency_activations: [] }, { codes: [{ ...entry, checksum: 'ab' }], emergency_activations: [] },
    { codes: [{ ...entry, checksum: 'zz'.repeat(32) }], emergency_activations: [] }, { codes: [{ code_id: 206, checksum: RELEASE_C_RESCUE }], emergency_activations: [] },
    { codes: [entry, 'x'], emergency_activations: [] },
  ]) {
    assert.throws(() => parseRescueCodes(answer), ChainAnswerError, JSON.stringify(answer))
  }
})

test('errata E-10, T02: the production reader of the proxy\'s code names its wasm admin each time and reads a code\'s checksum once per code id', async () => {
  let contract: { codeId: number; admin: string | undefined } = { codeId: 205, admin: 'thor1timelock' }
  const details: number[] = []
  const client = {
    getContract: async (address: string) => ({ address, codeId: contract.codeId, admin: contract.admin, creator: 'thor1dao', label: 'proxy', ibcPortId: undefined }),
    getCodeDetails: async (codeId: number) => {
      details.push(codeId)
      return { id: codeId, creator: 'thor1store', checksum: codeId === 205 ? RELEASE_C_PROXY.toUpperCase() : codeId === 206 ? RELEASE_C_RESCUE : 'nothex', data: new Uint8Array() }
    },
  }
  const read = proxyCodeReader(client as never, 'thor1proxy')
  assert.deepEqual(await read(), { codeId: 205, checksum: RELEASE_C_PROXY, admin: 'thor1timelock' })
  // An admin change through the timelock shows at the next reading; the checksum is not read again for the same code.
  contract = { codeId: 205, admin: 'thor1othertimelock' }
  assert.deepEqual(await read(), { codeId: 205, checksum: RELEASE_C_PROXY, admin: 'thor1othertimelock' })
  // A migration: the new code's checksum is read once; no admin (a ClearAdmin): none named.
  contract = { codeId: 206, admin: undefined }
  assert.deepEqual(await read(), { codeId: 206, checksum: RELEASE_C_RESCUE })
  await read()
  assert.deepEqual(details, [205, 206])
  contract = { codeId: 207, admin: 'thor1timelock' }
  await assert.rejects(read(), ChainAnswerError)
})
