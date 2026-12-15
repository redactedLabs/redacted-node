import assert = require('node:assert/strict')
import test = require('node:test')
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNodeHealth, DiskStatus, readDiskStatus } from './health'
import { Gate, HopsSnapshot } from './monitor'

// GET /health's logic (health.ts): the node's own chain reading, its gate and the box's disk guard, in fixed codes.

const fake = () => {
  const state: { snapshot?: Partial<HopsSnapshot>; gate: Gate; now: number; disk?: DiskStatus } = { gate: { open: true }, now: 1_000_000 }
  const monitor = { snapshot: () => state.snapshot as HopsSnapshot | undefined, nodeGate: () => state.gate }
  const health = createNodeHealth({ monitor, clock: () => state.now, disk: () => state.disk, stallMs: 180_000, staleMs: 120_000, diskMaxAgeMs: 1_200_000 })
  const read = (height: number) => { state.snapshot = { height, at: state.now } }
  return { state, health, read }
}

test('health: ok while the reading is fresh, the height rises and the node is active or on standby', () => {
  const { state, health, read } = fake()
  read(100)
  state.disk = { level: 'ok', at: state.now, freeGib: 400 }
  assert.deepEqual(health.report(), { status: 'ok', height: 100, checks: { chain: 'ok', node: 'active', disk: 'ok' } })
  state.gate = { open: false, reason: 'node_standby' }
  assert.equal(health.report().status, 'ok', 'standby is a normal state of the rotating set')
  assert.equal(health.report().checks.node, 'standby')
})

test('health: a closed gate is degraded, and says why in a fixed code', () => {
  const { state, health, read } = fake()
  read(100)
  for (const [reason, code] of [['node_unregistered', 'unregistered'], ['node_inactive', 'inactive'], ['attest_key_not_registered', 'key_not_registered'],
    ['emergency_exit_open', 'emergency_exit']] as const) {
    state.gate = { open: false, reason }
    assert.deepEqual([health.report().status, health.report().checks.node], ['degraded', code])
  }
})

test('health: no reading, a stale one or a height that stopped rising is down (503)', () => {
  const { state, health, read } = fake()
  state.disk = { level: 'ok', at: state.now }
  assert.deepEqual(health.report(), { status: 'down', checks: { chain: 'unreachable', node: 'active', disk: 'ok' } })
  read(100)
  health.observe()
  state.now += 130_000
  assert.equal(health.report().checks.chain, 'unreachable', 'older than the monitor grace')
  // The monitor reads again, at the same height: THORNode stopped following the chain.
  read(100)
  state.now += 60_000
  read(100)
  const stalled = health.report()
  assert.deepEqual([stalled.status, stalled.checks.chain], ['down', 'stalled'])
  read(101)
  assert.deepEqual([health.report().status, health.report().checks.chain], ['ok', 'ok'])
  state.gate = { open: false, reason: 'node_state_unknown' }
  assert.deepEqual([health.report().status, health.report().checks.node], ['down', 'unknown'])
})

test('health: the disk guard\'s levels; a missing or old reading is unknown (degraded); the blob store closes from critical', () => {
  const { state, health, read } = fake()
  read(100)
  assert.equal(health.report().checks.disk, 'unknown')
  assert.equal(health.report().status, 'degraded')
  for (const [level, status] of [['ok', 'ok'], ['low', 'degraded'], ['critical', 'degraded'], ['stopped', 'down']] as const) {
    state.disk = { level, at: state.now }
    assert.deepEqual([health.report().checks.disk, health.report().status], [level, status], level)
    assert.equal(health.diskLevel(), level)
  }
  state.disk = { level: 'ok', at: state.now - 1_200_001 }
  assert.deepEqual([health.report().checks.disk, health.diskLevel()], ['unknown', undefined])
  // A node without a guard (run by hand) has no disk check at all.
  const bare = createNodeHealth({ monitor: { snapshot: () => ({ height: 1, at: Date.now() }) as HopsSnapshot, nodeGate: () => ({ open: true }) } })
  assert.deepEqual(bare.report().checks, { chain: 'ok', node: 'active' })
})

test('health: the disk guard\'s file is read strictly; anything else is no reading', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hops-health-'))
  try {
    const file = join(dir, 'disk.json')
    writeFileSync(file, JSON.stringify({ level: 'low', free_gib: 120.5, days_left: 40, at: 1_760_000_000, extra: 'ignored' }))
    assert.deepEqual(readDiskStatus(file), { level: 'low', at: 1_760_000_000_000, freeGib: 120.5, daysLeft: 40 })
    writeFileSync(file, JSON.stringify({ level: 'full', at: 1_760_000_000 }))
    assert.equal(readDiskStatus(file), undefined)
    writeFileSync(file, JSON.stringify({ level: 'ok' }))
    assert.equal(readDiskStatus(file), undefined)
    writeFileSync(file, 'not json')
    assert.equal(readDiskStatus(file), undefined)
    writeFileSync(file, JSON.stringify({ level: 'ok', at: 1, pad: 'x'.repeat(5_000) }))
    assert.equal(readDiskStatus(file), undefined, 'at most 4 KB')
    assert.equal(readDiskStatus(join(dir, 'missing.json')), undefined)
    assert.equal(readDiskStatus(dir), undefined, 'a directory is no reading')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('health: a chain reader that is behind is degraded and says so in a fixed code; once current the check is gone', () => {
  const state = { behind: true }
  const monitor = { snapshot: () => ({ height: 100, at: 1_000_000 }) as HopsSnapshot, nodeGate: (): Gate => ({ open: true }) }
  const health = createNodeHealth({ monitor, clock: () => 1_000_000, readerBehind: () => state.behind })
  assert.deepEqual(health.report(), { status: 'degraded', height: 100, checks: { chain: 'ok', node: 'active', reader: 'behind' } })
  state.behind = false
  assert.deepEqual(health.report(), { status: 'ok', height: 100, checks: { chain: 'ok', node: 'active' } })
})
