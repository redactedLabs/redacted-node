import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Release C's cut as the contract repository records it (`test-vectors/release-c/cut.json`, copied by `scripts/sync-release-c-cut.sh`
 * from hops-final's `release-c-launch-profile.json`): the code checksums the storer stores and the ones release C reuses, the freeze 3
 * `hops-cli cosign --release c` pins and the own-funds contract policy. Tests take release C's codes from here, never as literals, and
 * `node/releaseCut.test.ts` checks the node's own release C constants against it. The node itself knows release C's proxy pair only from
 * `HOPS_PROXY_RELEASE_CHECKSUMS` / `HOPS_PROXY_RESCUE_CHECKSUMS` (the store record's values) and from the timelock's rescue lane (E-10).
 */
export type ReleaseCCut = {
  integration_branch: string
  build_tree_commit: string
  contract_version: string
  sha256: Record<'hops_proxy.wasm' | 'hops_proxy-rescue.wasm' | 'redacted_sub_wallet.wasm' | 'redacted_swap_escrow.wasm' | 'hops_timelock.wasm'
    | 'hops_stark_verifier.wasm' | 'hops_agg_verifier.wasm', string>
  store_order: string[]
  freeze3: { version: string; source_commit: string; sha256sums_sha256: string }
  own_funds_contract_policy_sha256: string
}

export const RELEASE_C_CUT_DIR = join(__dirname, '..', '..', '..', 'test-vectors', 'release-c')
export const RELEASE_C_CUT: ReleaseCCut = JSON.parse(readFileSync(join(RELEASE_C_CUT_DIR, 'cut.json'), 'utf8'))

/** The proxy's release build of the cut (stored after release B's codes; the tests give it code id 205). */
export const RELEASE_C_PROXY = RELEASE_C_CUT.sha256['hops_proxy.wasm']
/** Its rescue build (`PROXY_FEATURES=rescue`; code id 206 in the tests). */
export const RELEASE_C_RESCUE = RELEASE_C_CUT.sha256['hops_proxy-rescue.wasm']
