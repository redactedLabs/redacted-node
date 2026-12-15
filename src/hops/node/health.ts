import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

import { HopsMonitor, isRescueBuild } from './monitor'

/**
 * The node's health for operators and status pages (`GET /hops/v1/health`, packaging/strict-box): one small answer that says
 * whether this node can do its duties now, in fixed codes only (no address, no request, nothing a client sent).
 *
 * - `chain`: the node's own reading of the chain (monitor.ts) is fresh (`ok`), older than the monitor's grace or absent
 *   (`unreachable`: the RPC, the node's own THORNode in the box, does not answer), or its height has not risen for
 *   `stallMs` (`stalled`: THORNode stopped following the chain, or the chain halted).
 * - `node`: the node gate (`active`; `standby` is a normal state of the rotating set), or why it is closed (`unregistered`,
 *   `inactive`, `key_not_registered` after a hot-key rotation until the node runs the new key, `emergency_exit`).
 * - `disk`: the box's disk guard (packaging/strict-box/disk-guard.sh), when the node is told where it writes its reading
 *   (`HOPS_DISK_STATUS_FILE`): `ok`, `low`, `critical`, `stopped` (THORNode stopped before the disk filled), or `unknown`
 *   when the guard's reading is missing or older than `diskMaxAgeMs` (the guard itself stopped).
 *
 * - `reader` (errata E-75, the recheck of release B; only while it is so): `behind`: this node's chain reader is catching up, or its latest block is more than 2 minutes older
 *   than this host's clock, so the node refuses new holds and sends none it holds (holds.ts `chainIsCurrent`). A clock that runs ahead looks the same: check its time sync.
 *
 * `status` is the worst of them: `ok`; `degraded` (the node answers but cannot do everything: a status page shows it as
 * degraded); `down` (the node cannot serve: HTTP 503). A status page checks for HTTP 200 and, for "degraded", the body.
 */
export type DiskLevel = 'ok' | 'low' | 'critical' | 'stopped'
export const DISK_LEVELS: readonly DiskLevel[] = ['ok', 'low', 'critical', 'stopped']
export type DiskStatus = { level: DiskLevel; freeGib?: number; daysLeft?: number; at: number }
export type HealthStatus = 'ok' | 'degraded' | 'down'
export type HealthReport = {
  status: HealthStatus
  height?: number
  /** `proxy: 'rescue'`: the proxy runs its rescue build (errata E-10); the node serves only exits then, so it is degraded. */
  checks: { chain: 'ok' | 'unreachable' | 'stalled'; node: string; disk?: DiskLevel | 'unknown'; reader?: 'behind'; proxy?: 'rescue' }
}

/** The disk guard's reading is written every 5 minutes; three missed readings make it unknown. */
export const DEFAULT_DISK_MAX_AGE_MS = 20 * 60_000
/** 30 blocks of 6 s without a new height. */
export const DEFAULT_STALL_MS = 180_000
const MAX_DISK_FILE_BYTES = 4_096

/**
 * The disk guard's status file: one JSON object `{ "level", "free_gib"?, "days_left"?, "at" }` (`at` in Unix seconds),
 * at most 4 KB. Anything else, or a file that cannot be read, is no reading (undefined): the health says `unknown`.
 */
export const readDiskStatus = (file: string): DiskStatus | undefined => {
  let descriptor: number | undefined
  try {
    descriptor = openSync(file, 'r')
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.size > MAX_DISK_FILE_BYTES) return undefined
    const buffer = Buffer.alloc(stat.size)
    readSync(descriptor, buffer, 0, stat.size, 0)
    const value = JSON.parse(buffer.toString('utf8')) as Record<string, unknown>
    if (!value || typeof value !== 'object' || !(DISK_LEVELS as readonly unknown[]).includes(value.level)) return undefined
    if (typeof value.at !== 'number' || !Number.isSafeInteger(value.at) || value.at <= 0) return undefined
    const number = (item: unknown) => (typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : undefined)
    const freeGib = number(value.free_gib)
    const daysLeft = number(value.days_left)
    return { level: value.level as DiskLevel, at: value.at * 1000, ...(freeGib !== undefined ? { freeGib } : {}), ...(daysLeft !== undefined ? { daysLeft } : {}) }
  } catch (_error) {
    return undefined
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

const NODE_CODES: Record<string, string> = {
  node_unregistered: 'unregistered', node_standby: 'standby', node_inactive: 'inactive',
  attest_key_not_registered: 'key_not_registered', emergency_exit_open: 'emergency_exit',
}

export type NodeHealth = {
  /** Reads the monitor's latest height (call it on every monitor interval; `start` does). */
  observe(): void
  report(): HealthReport
  /** The disk guard's level now (undefined without a guard or without a fresh reading): the blob store closes at `critical`. */
  diskLevel(): DiskLevel | undefined
  start(): void
  stop(): void
}

export const createNodeHealth = (params: {
  monitor: Pick<HopsMonitor, 'snapshot' | 'nodeGate'>
  /** The disk guard's reading; absent: the box has no guard (a node run by hand), and the health has no `disk` check. */
  disk?: () => DiskStatus | undefined
  /** Whether the chain reader was behind at its last reading (the hold queue reads it every few seconds). */
  readerBehind?: () => boolean
  clock?: () => number
  stallMs?: number
  /** The monitor's grace: an older reading is no reading. */
  staleMs?: number
  diskMaxAgeMs?: number
  intervalMs?: number
}): NodeHealth => {
  const clock = params.clock ?? Date.now
  const stallMs = params.stallMs ?? DEFAULT_STALL_MS
  const staleMs = params.staleMs ?? 120_000
  const diskMaxAgeMs = params.diskMaxAgeMs ?? DEFAULT_DISK_MAX_AGE_MS
  let lastHeight: number | undefined
  let lastRiseAt: number | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const observe = () => {
    const snapshot = params.monitor.snapshot()
    if (!snapshot) return
    if (lastHeight === undefined || snapshot.height > lastHeight) {
      lastHeight = snapshot.height
      lastRiseAt = snapshot.at
    }
  }

  const freshDisk = (): DiskStatus | undefined => {
    const reading = params.disk?.()
    return reading && clock() - reading.at <= diskMaxAgeMs ? reading : undefined
  }

  const report = (): HealthReport => {
    observe()
    const now = clock()
    const snapshot = params.monitor.snapshot()
    let chain: HealthReport['checks']['chain'] = 'ok'
    if (!snapshot || now - snapshot.at > staleMs) chain = 'unreachable'
    else if (lastRiseAt !== undefined && now - lastRiseAt > stallMs) chain = 'stalled'
    const gate = params.monitor.nodeGate()
    const node = gate.open === true ? 'active' : gate.reason === 'node_state_unknown' ? 'unknown' : NODE_CODES[gate.reason] ?? 'closed'
    let disk: HealthReport['checks']['disk']
    if (params.disk) disk = freshDisk()?.level ?? 'unknown'
    let status: HealthStatus = 'ok'
    const worse = (to: HealthStatus) => { if (to === 'down' || (to === 'degraded' && status === 'ok')) status = to }
    if (chain !== 'ok') worse('down')
    if (node !== 'active' && node !== 'standby') worse(node === 'unknown' ? 'down' : 'degraded')
    if (disk === 'stopped') worse('down')
    else if (disk !== undefined && disk !== 'ok') worse('degraded')
    const behind = params.readerBehind?.() === true
    if (behind) worse('degraded')
    const rescue = isRescueBuild(snapshot)
    if (rescue) worse('degraded')
    return { status, ...(snapshot ? { height: snapshot.height } : {}), checks: { chain, node, ...(disk !== undefined ? { disk } : {}), ...(behind ? { reader: 'behind' as const } : {}),
      ...(rescue ? { proxy: 'rescue' as const } : {}) } }
  }

  return {
    observe,
    report,
    diskLevel: () => freshDisk()?.level,
    start() {
      if (timer) return
      timer = setInterval(observe, params.intervalMs ?? 15_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
