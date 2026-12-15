import assert = require('node:assert/strict')
import test = require('node:test')

import { toHex } from '../primitives/bytes'
import { aggReceiptId, receiptId } from './receipts'

// The receipt ids of WP-C's C-receipts DRAFT 3 §2 (errata E-20a): SHA-256(u16_be(vk_id) ‖ public_inputs ‖ consumer).
const T1 = 'thor1urcc0j6fpzn4knnm4hval73rsxqpvftt5ntm4rj8aj8ygaee0lqsmag3e3'
const T2 = 'thor1zksfggfhkmzf55hcxd2u5wqhdr4xg8s7sg0vj9'

test('receipt ids (E-20a): the key, every public input and the consumer, never the proof; the vectors of C-receipts §2', () => {
  const r1 = Uint8Array.from({ length: 248 }, (_value, index) => index % 256)
  assert.equal(toHex(receiptId(0x0101, r1, T1)), '64ba1099a0d403d42a41cc2379a3a3dbe55e44c31d43b273a0e6a30c9cc2bd50')
  assert.equal(toHex(receiptId(0x0101, r1, T2)), '2d9b9aef09a1a3e8fad910e657935b87d5728e80cefac98c08c6f34aaac1d3bb')
  assert.equal(toHex(aggReceiptId(0x0001, new Uint8Array(32).fill(0xab), T1)), '53dc92a56f92fb0b4a01766f79401b20f73a467b537e7380fdb11c374d26bf30')
  assert.equal(toHex(receiptId(0x0204, new Uint8Array(284), T2)), '1c20c71bdf5f9b09a4607fda7b27ae1356c4ded485fc420d975e43ec7bc82706')
})
