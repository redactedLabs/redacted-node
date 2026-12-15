import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The HOPS Strict v1 spec vectors (bunker/12-strict-spec.md §15) as copied into `test-vectors/hops/` by
 * `scripts/sync-hops-vectors.sh`. `loadVector` refuses a file whose SHA-256 is not the one the vector set's own
 * MANIFEST.json names, so the tests always run against the published, twice-checked set.
 */
export const VECTOR_DIR = join(__dirname, '..', '..', '..', 'test-vectors', 'hops')

const manifest = (): { files: Record<string, string> } => JSON.parse(readFileSync(join(VECTOR_DIR, 'MANIFEST.json'), 'utf8'))

export const loadVector = <T = any>(name: string): T => {
  const bytes = readFileSync(join(VECTOR_DIR, name))
  const expected = manifest().files[name]
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (!expected || expected !== actual) throw new Error(`Vector ${name} does not match the spec manifest`)
  return JSON.parse(bytes.toString('utf8'))
}

export const vectorFiles = (): string[] => Object.keys(manifest().files)
