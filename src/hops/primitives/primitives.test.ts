import assert = require('node:assert/strict')
import test = require('node:test')
import { createHash, randomBytes } from 'node:crypto'

import { fromBase64, fromHex, fromHex32, isHex32, isHex48, parseUint128, toBase64, toHex } from './bytes'
import { CE, compareUtf8, isCanonicalCoins } from './ce'
import { C, H, tagBlock } from './hash'
import { compress, sha256FromMidstate, SHA256_IV, stateBytes } from './sha256c'

test('hex and base64 parsing is strict: lowercase hex only, padded standard base64 only', () => {
  assert.deepEqual(Array.from(fromHex('00ff10')), [0, 255, 16])
  for (const bad of ['0', 'AB', '0x00', 'zz', ' 00']) assert.throws(() => fromHex(bad), /Invalid hex/, bad)
  assert.ok(isHex32('a'.repeat(64)))
  assert.equal(isHex32('A'.repeat(64)), false)
  assert.equal(isHex32('a'.repeat(62)), false)
  assert.ok(isHex48('0'.repeat(96)))
  assert.throws(() => fromHex32('00'), /Invalid Hex32/)
  assert.deepEqual(Array.from(fromBase64('AAEC')), [0, 1, 2])
  assert.equal(toBase64(Uint8Array.of(0xfb, 0xff)), '+/8=')
  for (const bad of ['AAE', 'AAE=C', '-_8=', 'AA EC', 'AAEC\n']) assert.throws(() => fromBase64(bad), /Invalid base64/, bad)
  assert.equal(parseUint128('0'), 0n)
  assert.equal(parseUint128((2n ** 128n - 1n).toString()), 2n ** 128n - 1n)
  for (const bad of ['01', '-1', '1e3', ' 1', (2n ** 128n).toString(), 5]) assert.equal(parseUint128(bad), undefined)
})

test('CE refuses out-of-range values and wrong sizes instead of truncating', () => {
  assert.throws(() => new CE().u8(256), /u8/)
  assert.throws(() => new CE().u16(-1), /u16/)
  assert.throws(() => new CE().u32(2 ** 32), /u32/)
  assert.throws(() => new CE().u64(-1), /u64/)
  assert.throws(() => new CE().u64(2n ** 64n), /u64/)
  assert.throws(() => new CE().u64(Number.MAX_SAFE_INTEGER + 2), /u64/)
  assert.throws(() => new CE().u128(2n ** 128n), /u128/)
  assert.throws(() => new CE().u128('1.5'), /u128/)
  assert.throws(() => new CE().b32(new Uint8Array(31)), /b32/)
  assert.equal(toHex(new CE().u64(2n ** 64n - 1n).finish()), 'ff'.repeat(8))
  assert.equal(toHex(new CE().str('é').finish()), '00000002c3a9')
  assert.equal(toHex(new CE().coins([{ denom: 'a', amount: 1n }, { denom: 'b', amount: '2' }]).finish()),
    '00000002' + '0000000161' + '00'.repeat(15) + '01' + '0000000162' + '00'.repeat(15) + '02')
  assert.throws(() => new CE().coins([{ denom: 'b', amount: 1n }, { denom: 'a', amount: 1n }]), /sorted/)
  assert.throws(() => new CE().coins([{ denom: 'a', amount: 0n }]), /sorted/)
  assert.equal(isCanonicalCoins([{ denom: 'a', amount: 1n }, { denom: 'a', amount: 2n }]), false)
  assert.ok(compareUtf8('Z', 'a') < 0)
})

test('the SHA-256 compression and the midstate hash agree with SHA-256 on random inputs', () => {
  for (let round = 0; round < 50; round++) {
    const length = 64 + Math.floor(Math.random() * 300)
    const data = randomBytes(length)
    const midstate = compress(SHA256_IV, Uint8Array.from(data.subarray(0, 64)))
    assert.equal(toHex(sha256FromMidstate(midstate, 1, Uint8Array.from(data.subarray(64)))), createHash('sha256').update(data).digest('hex'))
  }
  // One full message of exactly one block plus padding: the empty-tail case.
  const block = randomBytes(64)
  assert.equal(toHex(sha256FromMidstate(compress(SHA256_IV, Uint8Array.from(block)), 1, new Uint8Array(0))), createHash('sha256').update(block).digest('hex'))
  assert.equal(toHex(stateBytes(SHA256_IV)), '6a09e667bb67ae853c6ef372a54ff53a510e527f9b05688c1f83d9ab5be0cd19')
})

test('compression domains: tags are checked, inputs are two halves of 32 bytes, and H is separated from every C_x', () => {
  assert.throws(() => tagBlock('other/v1/c/x'), /Invalid compression tag/)
  assert.throws(() => tagBlock(`hops/v1/c/${'x'.repeat(40)}`), /Invalid compression tag/)
  assert.throws(() => C('a', new Uint8Array(31), new Uint8Array(32)), /two 32-byte halves/)
  // H's preimage starts with a u32 length (first byte 0x00), a tag block with "h": no H input has a tag block as its first block.
  assert.equal(H('hops/v1/addr').length, 32)
  assert.equal(new CE().str('hops/v1/addr').finish()[0], 0)
  assert.equal(tagBlock('hops/v1/c/w')[0], 0x68)
})
