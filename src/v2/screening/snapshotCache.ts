import { readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const PAYLOAD = /^payload-(\d{1,20})\.json\.gz$/

/**
 * Ozone's client keeps every snapshot payload it ever verified
 * (`payload-<version>.json.gz`), and Ozone builds a new version on every run:
 * left alone the cache fills the disk the screening record shares, and a record
 * that cannot be written stops all screening (review M3). Keeps the current
 * version and the one before it; returns how many older payloads it deleted.
 */
export const pruneSnapshotCache = (dir: string, current: number): number => {
  let names: string[]
  try { names = readdirSync(dir) } catch (_error) { return 0 }
  const versions = names.flatMap(name => {
    const match = PAYLOAD.exec(name)
    return match ? [{ name, version: Number(match[1]) }] : []
  })
  const previous = versions.map(item => item.version).filter(version => version < current).sort((a, b) => b - a)[0]
  let removed = 0
  for (const item of versions) {
    if (item.version === current || item.version === previous || item.version > current) continue
    try {
      unlinkSync(join(dir, item.name))
      removed++
    } catch (_error) {
      // Gone already, or not ours to delete: the next load tries again.
    }
  }
  return removed
}
