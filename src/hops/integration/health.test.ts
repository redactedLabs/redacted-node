import assert = require('node:assert/strict')
import test = require('node:test')

import { DiskStatus } from '../node/health'
import { get, put, startMock, startTestNode, TestNode } from '../testing/harness'

// GET /hops/v1/health through the node's router (packaging/strict-box: the status page and `install.sh health` read it): the
// node's own chain reading, its gate and the box's disk guard; and the blob store, which takes nothing new while the disk is
// critical (reads go on).

const proxy = startMock()
let disk: DiskStatus | undefined
let node: TestNode
let unregistered: TestNode

test.before(async () => {
  node = await startTestNode(proxy, { seed: 61, diskStatus: () => disk })
  unregistered = await startTestNode(proxy, { seed: 62, register: false })
  await node.node.monitor.refresh()
  await unregistered.node.monitor.refresh()
})
test.after(async () => { await node?.close(); await unregistered?.close() })

const blob = { token: '11'.repeat(32), version: 1, blob: Buffer.from('HOPSBLOB-test').toString('base64') }

test('health: 200 ok with the checks in fixed codes, no-store; the disk guard degrades it and closes new blobs from critical', async () => {
  disk = { level: 'ok', at: Date.now(), freeGib: 500 }
  const ok = await get(node.base, '/health')
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, { status: 'ok', height: proxy.height, checks: { chain: 'ok', node: 'active', disk: 'ok' } })
  assert.equal(ok.headers.get('cache-control'), 'no-store')

  disk = { level: 'low', at: Date.now(), freeGib: 120 }
  const low = await get(node.base, '/health')
  assert.deepEqual([low.status, low.body.status, low.body.checks.disk], [200, 'degraded', 'low'])

  disk = { level: 'critical', at: Date.now(), freeGib: 40 }
  const refused = await put(node.base, `/blob/${'ab'.repeat(16)}`, blob)
  assert.deepEqual([refused.status, refused.body.code], [507, 'DISK_LOW'])

  disk = { level: 'stopped', at: Date.now(), freeGib: 20 }
  const down = await get(node.base, '/health')
  assert.deepEqual([down.status, down.body.status, down.body.checks.disk], [503, 'down', 'stopped'])
  assert.equal(down.headers.get('retry-after'), '30')
})

test('health: a node that is not registered answers 200 degraded (node: unregistered) and has no disk check without a guard', async () => {
  const answer = await get(unregistered.base, '/health')
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.body.checks, { chain: 'ok', node: 'unregistered' })
  assert.equal(answer.body.status, 'degraded')
})
