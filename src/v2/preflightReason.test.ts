import assert = require('node:assert/strict')
import test = require('node:test')

import { preflightReason } from './relayApi'

// The live line's input bound: a reason is read from the first 4,096 characters of the chain's
// error text and is at most 200 printable characters. (This file tested the FIN fee-review marker
// before the one fee rule removed it from the contract.)
test('a chain reason is read from the bounded start of the error text and stays short and printable', () => {
  for (const padding of [0, 100, 4_000, 4_060, 4_090, 4_095, 4_096, 10_000]) {
    const text = `failed to execute message; message index: 0: protocol fee authorization is missing or out of date ${'x'.repeat(padding)}\u0000 `
    const reason = preflightReason(text)
    assert(reason === undefined || (reason.length <= 200 && /^[\x20-\x7e]*$/.test(reason)), `padding ${padding}: ${reason}`)
    assert(reason === undefined || reason.startsWith('protocol fee authorization is missing or out of date'))
  }
  assert.equal(preflightReason('failed to execute message; message index: 0: Invalid proof'), 'Invalid proof')
  assert.equal(preflightReason(`${'y'.repeat(5_000)} failed to execute message; message index: 0: Invalid proof`), undefined)
})
