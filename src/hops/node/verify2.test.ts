import assert = require('node:assert/strict')
import test = require('node:test')
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { sha256 } from '../primitives/hash'
import { buildEnvelope } from '../protocol/proofs'
import { createCommandVerifier, VerifierUnavailableError, verifyBoth } from './verifiers'

// WP-B's release binary hops-verify2 (hops crates/hops-verifier-2, errata E-44) behind the node's own command verifier, when
// given: HOPS_VERIFY2_BIN names the binary (hops: crates/hops-verifier-2/scripts/build-verify2-release.sh), HOPS_VERIFY2_FIXTURES
// the recorded proofs (hops: crates/hops-verifier-2/tests/fixtures/recorded). The binary's own parity with the reference
// verifier is the hops tree's tests/cli.rs; this checks the node and the binary speak the same protocol, and that the
// binary is the one packaging/independent-verifier.json pins (when it pins this platform).
const bin = process.env.HOPS_VERIFY2_BIN
const fixtures = process.env.HOPS_VERIFY2_FIXTURES
const skip = !bin || !fixtures ? 'HOPS_VERIFY2_BIN and HOPS_VERIFY2_FIXTURES are not set' : false
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { readPin, checkPinnedVerifier } = require('../../../packaging/independent-verifier.cjs')

test('hops-verify2 through the node\'s command verifier: recorded proofs valid, their forgeries invalid, an unheld key unavailable', { skip }, async () => {
  const verifier = createCommandVerifier({ path: bin! })
  for (const name of ['e2e-fast1-0101', 'native-can80-0111']) {
    const envelope = new Uint8Array(readFileSync(join(fixtures!, `${name}.env`)))
    const inputs = new Uint8Array(readFileSync(join(fixtures!, `${name}.pi`)))
    const vk = (envelope[1] << 8) | envelope[2]
    assert.equal(await verifier.verify(vk, inputs, envelope), true, name)
    assert.deepEqual(await verifyBoth(verifier, undefined, vk, inputs, envelope), { independent: true })
    const flipped = Uint8Array.from(envelope)
    flipped[flipped.length - 1] ^= 1
    assert.equal(await verifier.verify(vk, inputs, flipped), false, `${name}: last byte flipped`)
    const edited = Uint8Array.from(inputs)
    edited[3] ^= 1
    assert.equal(await verifier.verify(vk, edited, envelope), false, `${name}: a public word edited`)
    // The mock verifier's rule (SHA-256 of the public inputs as the proof) is no proof here.
    assert.equal(await verifier.verify(vk, inputs, buildEnvelope(vk, sha256(inputs))), false, `${name}: the mock's proof`)
    assert.equal(await verifier.verify(vk === 0x0101 ? 0x0102 : 0x0101, inputs, envelope), false, `${name}: asked under another held key`)
    // CAN-60 is dropped (E-11): no verdict on a key the binary does not hold.
    await assert.rejects(verifier.verify(0x0110, inputs, buildEnvelope(0x0110, envelope.subarray(7))), VerifierUnavailableError)
  }
})

test('hops-verify2 --info names the keys and set digest packaging/independent-verifier.json pins; its bytes are the pin of this platform', { skip }, () => {
  const pin = readPin(join(__dirname, '../../../packaging'))
  const info = spawnSync(bin!, ['--info'], { encoding: 'utf8', env: { PATH: process.env.PATH } })
  assert.equal(info.status, 0)
  const answer = JSON.parse(info.stdout)
  assert.deepEqual([answer.name, answer.protocol, answer.set_digest, answer.vk_ids], [pin.name, pin.protocol, pin.set_digest, pin.vk_ids])
  const platform = `${process.platform}-${process.arch}`
  if (pin.binaries[platform]) checkPinnedVerifier(bin!, pin, platform)
  else console.log(`# the pin names no ${platform} binary: bytes not compared`)
})
