import assert = require('node:assert/strict')
import test = require('node:test')

import {
  isOnionHost, isOnionV3Host, onionV3Address, onionV3HostOf, parseRegistryRelease, registryEndpointProblem, servedEndpointNote,
} from './endpoints'

/** A v3 .onion host of a fixed key (its checksum holds). */
const ONION = onionV3HostOf(new Uint8Array(32).fill(7))

/**
 * The cut's own cases (hops-final 2fc4801 crates/hops-proxy/tests/e114_node_endpoints.rs): the same onion names, real v3 addresses of a
 * key of one repeated byte (0x11, 0x5a, 0xff), the same addresses with the version byte 2 and 4, a retired v2 name.
 */
const ONION_A = 'ceirceirceirceirceirceirceirceirceirceirceirceircei7l4yd'
const ONION_B = 'ljnfuws2ljnfuws2ljnfuws2ljnfuws2ljnfuws2ljnfuws2ljncmead'
const ONION_C = '777777777777777777777777777777777777777777777777777vpaqd'
const VERSION_2 = 'ceirceirceirceirceirceirceirceirceirceirceirceirceizecac'
const VERSION_4 = 'ceirceirceirceirceirceirceirceirceirceirceirceircei25kae'
const V2 = 'expyuzz4wqqyqhjn'

test('endpoints: the registry rule as hops-proxy validate_endpoint has it: https on both releases, http only for a v3 .onion host on release C', () => {
  const both = (endpoint: string, problem: string | undefined) => {
    assert.equal(registryEndpointProblem(endpoint, 'b'), problem, `B ${endpoint}`)
    assert.equal(registryEndpointProblem(endpoint, 'c'), problem, `C ${endpoint}`)
  }
  for (const taken of ['', 'https://node.example', 'https://node.example/private-api/hops/v1', 'https://node.example:8443/x_y~z.v/', 'https://127.0.0.1:43101/hops/v1',
    'https://a-b.c-d.example', `https://${ONION}/hops/v1`, 'https://node.example:65535', 'https://node.example:1']) both(taken, undefined)
  // Errata E-114 (cut 2fc4801): on release C a host under .onion must be exactly a v3 address under https too; release B's rule has no such case.
  assert.equal(registryEndpointProblem(`https://www.${ONION}`, 'b'), undefined)
  assert.equal(registryEndpointProblem(`https://www.${ONION}`, 'c'), 'onion_host')
  both('https://Node.example', 'host')
  both('https://-node.example', 'host')
  both('https://node-.example', 'host')
  both('https://node..example', 'host')
  both('https://node.example.', 'host')
  both(`https://${'a'.repeat(64)}.example`, 'host')
  // A host over 253 bytes never fits in 256 with https:// before it: the byte bound refuses it first, as in the contract.
  both(`https://${Array.from({ length: 64 }, () => 'abc').join('.')}`, 'too_long')
  both('https://user@node.example', 'host')
  both('https://node.example#a', 'host')
  both('https://nöde.example', 'host')
  both('https:///hops/v1', 'host')
  both('https://node.example:0', 'port')
  both('https://node.example:080', 'port')
  both('https://node.example:65536', 'port')
  both('https://node.example:123456', 'port')
  both('https://node.example:', 'port')
  both('https://node.example:1:2', 'port')
  both('https://node.example/?x=1', 'path')
  both('https://node.example/a#b', 'path')
  both('https://node.example/a b', 'path')
  both('https://node.example/%41', 'path')
  both('ftp://node.example', 'scheme')
  both('HTTPS://node.example', 'scheme')
  both('node.example', 'scheme')
  both(`https://node.example/${'a'.repeat(256 - 'https://node.example/'.length)}`, undefined)
  both(`https://node.example/${'a'.repeat(257 - 'https://node.example/'.length)}`, 'too_long')
  // http: never on release B; on release C exactly `<56 base32 characters>.onion`, the same port and path rule.
  for (const onion of [`http://${ONION}`, `http://${ONION}/hops/v1`, `http://${ONION}:8080/hops/v1`]) {
    assert.equal(registryEndpointProblem(onion, 'b'), 'http_on_release_b', onion)
    assert.equal(registryEndpointProblem(onion, 'c'), undefined, onion)
  }
  for (const other of ['http://node.example', 'http://127.0.0.1:43101/hops/v1', `http://www.${ONION}`, `http://${ONION.toUpperCase()}`, `http://${ONION.slice(1)}`,
    `http://${ONION.replace(/^./, '1')}`, `http://${ONION}.example`, 'http://onion', `http://${ONION.slice(0, -'.onion'.length)}.onion.`]) {
    assert.equal(registryEndpointProblem(other, 'c'), 'http_not_onion', other)
    assert.equal(registryEndpointProblem(other, 'b'), 'http_on_release_b', other)
  }
  assert.equal(registryEndpointProblem(`http://${ONION}:0`, 'c'), 'port')
  assert.equal(registryEndpointProblem(`http://${ONION}/?x`, 'c'), 'path')
  assert.equal(parseRegistryRelease(undefined), 'b')
  assert.equal(parseRegistryRelease(' C '), 'c')
  assert.throws(() => parseRegistryRelease('d'), /--release must be b or c/)
})

test('endpoints: .onion names never go to DNS; a v3 address is 56 base32 characters whose version byte is 3 and whose checksum holds', () => {
  for (const onion of [ONION, ONION.toUpperCase(), `${ONION}.`, `www.${ONION}`, 'abc.onion', 'onion', 'onion.']) assert.equal(isOnionHost(onion), true, onion)
  for (const other of ['onion.example', 'notonion', 'node.example', 'onion-node.example', '127.0.0.1', '']) assert.equal(isOnionHost(other), false, other)
  assert.equal(isOnionV3Host(ONION), true)
  for (const other of [`www.${ONION}`, `${ONION}.`, ONION.toUpperCase(), 'abc.onion', `${VERSION_2}.onion`, `${VERSION_4}.onion`]) assert.equal(isOnionV3Host(other), false, other)
  // The registry's rule checks the version byte, not the checksum (hops-proxy onion_v3_host); the node's own checks add it (onionV3Address).
  const badChecksum = `${ONION.slice(0, 10)}${ONION[10] === 'a' ? 'b' : 'a'}${ONION.slice(11)}`
  assert.deepEqual([isOnionV3Host(badChecksum), onionV3Address(badChecksum)], [true, undefined])
  // Known v3 addresses, and the address of a key read back.
  for (const known of ['2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion', 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion']) {
    assert.equal(onionV3Address(known), known)
    assert.equal(onionV3Address(`www.${known}`), known)
    assert.equal(onionV3Address(`${known.toUpperCase()}.`), known)
  }
  const key = Uint8Array.from({ length: 32 }, (_value, index) => index * 9)
  assert.equal(onionV3Address(onionV3HostOf(key)), onionV3HostOf(key))
  assert.match(onionV3HostOf(key), /^[a-z2-7]{55}d\.onion$/, 'version 3 ends in d')
  // A typo breaks the checksum; another version byte is no v3 address; a v2 name (16 characters) is none either.
  const typo = `${ONION.slice(0, 10)}${ONION[10] === 'a' ? 'b' : 'a'}${ONION.slice(11)}`
  assert.equal(onionV3Address(typo), undefined)
  assert.equal(onionV3Address(`${ONION.slice(0, 55)}a.onion`), undefined, 'version byte 0')
  assert.equal(onionV3Address('expyuzz4wqqyqhjn.onion'), undefined)
  assert.equal(onionV3Address(ONION.replace('.onion', '.example')), undefined)
  assert.throws(() => onionV3HostOf(new Uint8Array(31)), /32-byte key/)
})

test('endpoints: at start an http .onion HOPS_ENDPOINT on a release B proxy is said once (its registry takes https only); nothing on release C or for https', () => {
  assert.match(servedEndpointNote(`http://${ONION}/hops/v1`, false) ?? '', /release B\) does not take/)
  assert.equal(servedEndpointNote(`http://${ONION}/hops/v1`, true), undefined)
  assert.equal(servedEndpointNote('https://node.example/private-api/hops/v1', false), undefined)
  assert.equal(servedEndpointNote(`https://${ONION}/hops/v1`, false), undefined)
  assert.equal(servedEndpointNote('http://127.0.0.1:43101', false), undefined, 'a local chain\'s loopback endpoint')
  assert.equal(servedEndpointNote(undefined, false), undefined)
})

test('endpoints: release C\'s rule is the cut\'s (2fc4801 validate_endpoint, E-114): every case of its e114_node_endpoints test, release B\'s rule on the same forms', () => {
  // The contract's onion names are the node's encoding of the same keys.
  assert.deepEqual([0x11, 0x5a, 0xff].map(byte => onionV3HostOf(new Uint8Array(32).fill(byte))), [ONION_A, ONION_B, ONION_C].map(name => `${name}.onion`))
  for (const name of [VERSION_2, VERSION_4]) assert.equal(onionV3Address(`${name}.onion`), undefined, name)
  const taken = (endpoint: string) => assert.equal(registryEndpointProblem(endpoint, 'c'), undefined, `C takes ${endpoint}`)
  const refused = (endpoint: string, problem: string) => assert.equal(registryEndpointProblem(endpoint, 'c'), problem, `C refuses ${endpoint}`)
  // e114_a_v3_onion_endpoint_over_http_is_accepted, e114_a_v3_onion_endpoint_over_https_is_accepted.
  for (const form of [`http://${ONION_A}.onion`, `http://${ONION_B}.onion:8080`, `http://${ONION_C}.onion/private-api`, `http://${ONION_A}.onion:80/hops-node/v1`,
    `http://${ONION_B}.onion:65535/`, `http://${ONION_C}.onion`, `http://${ONION_B}.onion:9050/a_b-c.d~e`, `https://${ONION_C}.onion`, `https://${ONION_A}.onion:443/api`,
    'https://node.example/api', '']) taken(form)
  // e114_http_with_any_other_host_is_refused.
  for (const form of ['http://node.example', 'http://node.example:8080/api', 'http://localhost', 'http://127.0.0.1:1317', 'http://onion', `http://${ONION_A}.onion.example`,
    `http://${ONION_A}`]) refused(form, 'http_not_onion')
  for (const form of [`HTTP://${ONION_A}.onion`, `http:/${ONION_A}.onion`, `ws://${ONION_A}.onion`]) refused(form, 'scheme')
  // e114_malformed_onion_hosts_are_refused, under both schemes.
  const upperOne = `${ONION_A.slice(0, 10)}E${ONION_A.slice(11)}`
  const at20 = (char: string) => `${ONION_A.slice(0, 20)}${char}${ONION_A.slice(21)}.onion`
  const underOnion = [`${ONION_A.slice(1)}.onion`, `a${ONION_A}.onion`, `${ONION_A.toUpperCase()}.onion`, `${upperOne}.onion`, at20('0'), at20('1'), at20('8'), at20('9'),
    at20('-'), `${V2}.onion`, `${VERSION_2}.onion`, `${VERSION_4}.onion`, `www.${ONION_A}.onion`, '.onion']
  for (const host of underOnion) {
    refused(`http://${host}`, 'http_not_onion')
    refused(`https://${host}`, 'onion_host')
  }
  for (const host of [`${ONION_A}.onion.`, `${ONION_A}.ONION`]) {
    refused(`http://${host}`, 'http_not_onion')
    refused(`https://${host}`, 'host')
  }
  // The version byte is the last 8 of the 280 bits: the last character and the low 3 bits of the one before it (a v3 address ends in
  // a, i, q or y, then d). The same name with z before the d has the version byte 35.
  refused(`https://${ONION_A.slice(0, 54)}zd.onion`, 'onion_host')
  refused(`http://${ONION_A.slice(0, 54)}zd.onion`, 'http_not_onion')
  // Only a host ending in .onion is an onion host to the registry; a DNS name that merely ends in onion stays a DNS name under https.
  for (const form of ['https://onion', 'https://notonion', 'https://a.bonion']) taken(form)
  // e114_onion_endpoints_keep_every_other_rule.
  for (const form of [`http://user@${ONION_A}.onion`, `http://user:pass@${ONION_A}.onion/`, `http://${ONION_A}.onion?x=1`, `http://${ONION_A}.onion#top`,
    `http://${ONION_A}.onion\\x`, `http://[${ONION_A}.onion]`]) refused(form, 'http_not_onion')
  for (const form of [`http://${ONION_A}.onion:0`, `http://${ONION_A}.onion:080`, `http://${ONION_A}.onion:65536`, `http://${ONION_A}.onion:`, `http://${ONION_A}.onion:80:80`]) {
    refused(form, 'port')
  }
  for (const form of [`http://${ONION_A}.onion/api?x=1`, `http://${ONION_A}.onion/a b`, `http://${ONION_A}.onion/a%20b`]) refused(form, 'path')
  const base = `http://${ONION_B}.onion/`
  const longest = `${base}${'p'.repeat(256 - base.length)}`
  taken(longest)
  refused(`${longest}p`, 'too_long')
  // Release B's registry (hops-proxy as stored, the rule of 58cd57a and e487b4c): https only, a .onion host is a DNS host like any other.
  for (const form of [`https://${ONION_C}.onion`, `https://${ONION_A}.onion:443/api`, ...underOnion.filter(host => host !== '.onion' && host === host.toLowerCase()).map(host => `https://${host}`)]) {
    assert.equal(registryEndpointProblem(form, 'b'), undefined, `B takes ${form}`)
  }
  for (const host of [`${ONION_A.toUpperCase()}.onion`, `${upperOne}.onion`, '.onion', `${ONION_A}.onion.`, `${ONION_A}.ONION`]) {
    assert.equal(registryEndpointProblem(`https://${host}`, 'b'), 'host', `B refuses https://${host}`)
  }
  for (const form of [`http://${ONION_A}.onion`, longest]) assert.equal(registryEndpointProblem(form, 'b'), 'http_on_release_b', `B refuses ${form}`)
})
