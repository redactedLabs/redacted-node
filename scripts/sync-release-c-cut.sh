#!/bin/sh
# Copies release C's cut as the contract repository records it (its integration branch: release/post-audit since the cut of
# cb8f5e1 (now 72cac11), release/c-final before;
# reports/final-audit-2026-11-18/release-c-launch-profile.json, its release_c block: the code checksums the storer stores and the
# ones release C reuses, the freeze 3 that `hops-cli cosign --release c` pins, the own-funds contract policy) into
# test-vectors/release-c/cut.json, with SOURCE.txt. src/hops/node/releaseCut.test.ts checks the node's release C constants, its
# docs and the box template against it, and the tests take release C's codes from it (testing/releaseC.ts), so a new cut is
# noticed: run this again on the new cut, fix what the test reports and commit the result.
# With the path of a release build's MANIFEST.sha256 in the same commit (the third argument), every code's checksum is also
# compared with that build's, and the copy is refused where one differs.
# Usage: scripts/sync-release-c-cut.sh [path to the contract repository, default hops-final] [commit, default HEAD] [MANIFEST.sha256 path in the commit]
set -eu
src="${1:-$(dirname "$0")/../../hops-final}"
commit="$(git -C "$src" rev-parse --verify "${2:-HEAD}^{commit}")"
manifest="${3:-}"
profile=reports/final-audit-2026-11-18/release-c-launch-profile.json
dst="$(dirname "$0")/../test-vectors/release-c"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/sync-release-c.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
git -C "$src" show "$commit:$profile" > "$tmp/profile.json"
: > "$tmp/MANIFEST.sha256"
[ -z "$manifest" ] || git -C "$src" show "$commit:$manifest" > "$tmp/MANIFEST.sha256"
mkdir -p "$dst"
node - "$tmp/profile.json" "$tmp/MANIFEST.sha256" "$dst/cut.json" <<'EOF'
const fs = require('fs')
const [profilePath, manifestPath, out] = process.argv.slice(2)
const rc = JSON.parse(fs.readFileSync(profilePath, 'utf8')).release_c
const hex = (value, length, what) => {
  if (typeof value !== 'string' || !new RegExp(`^[0-9a-f]{${length}}$`).test(value)) throw new Error(`${what}: not ${length} lowercase hex characters`)
  return value
}
// The codes and where a release build (crates' release.sh) puts each one.
const CODES = {
  'hops_proxy.wasm': 'out/release/hops_proxy.wasm',
  'hops_proxy-rescue.wasm': 'out/rescue/hops_proxy.wasm',
  'redacted_sub_wallet.wasm': 'out/release/redacted_sub_wallet.wasm',
  'redacted_swap_escrow.wasm': 'out/release/redacted_swap_escrow.wasm',
  'hops_timelock.wasm': 'out/release/hops_timelock.wasm',
  'hops_stark_verifier.wasm': 'out/verifiers/hops_stark_verifier.wasm',
  'hops_agg_verifier.wasm': 'out/verifiers/hops_agg_verifier.wasm',
}
const cut = {
  about: 'Release C\'s cut as the contract repository records it (hops-final reports/final-audit-2026-11-18/release-c-launch-profile.json, release_c), copied by scripts/sync-release-c-cut.sh and never edited by hand. src/hops/node/releaseCut.test.ts checks the node\'s release C constants against it; the tests take release C\'s codes from it (src/hops/testing/releaseC.ts).',
  integration_branch: rc.integration_branch,
  build_tree_commit: hex(rc.build_tree_commit, 40, 'build_tree_commit'),
  contract_version: rc.contract_version,
  sha256: Object.fromEntries(Object.keys(CODES).map(code => [code, hex(rc.sha256 && rc.sha256[code], 64, `sha256 ${code}`)])),
  store_order: rc.store_order,
  freeze3: {
    version: rc.freeze3.version,
    source_commit: hex(rc.freeze3.source_commit, 40, 'freeze3.source_commit'),
    sha256sums_sha256: hex(rc.freeze3.sha256sums_sha256, 64, 'freeze3.sha256sums_sha256'),
  },
  own_funds_contract_policy_sha256: hex(rc.own_funds_contract_policy && rc.own_funds_contract_policy.sha256, 64, 'own_funds_contract_policy.sha256'),
}
if (typeof cut.integration_branch !== 'string' || typeof cut.contract_version !== 'string' || typeof cut.freeze3.version !== 'string') throw new Error('the profile lacks a name')
if (!Array.isArray(cut.store_order) || cut.store_order.some(code => !(code in CODES))) throw new Error('store_order names a code this copy does not hold')
const manifest = fs.readFileSync(manifestPath, 'utf8')
if (manifest.length > 0) {
  const built = new Map(manifest.split('\n').filter(Boolean).map(line => {
    const match = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line)
    if (!match) throw new Error('MANIFEST.sha256: a line is not "<sha256>  <path>"')
    return [match[2], match[1]]
  }))
  for (const [code, path] of Object.entries(CODES)) {
    if (built.get(path) !== cut.sha256[code]) throw new Error(`${code}: the profile names ${cut.sha256[code].slice(0, 8)}..., the release build ${String(built.get(path)).slice(0, 8)}...`)
  }
}
fs.writeFileSync(out, `${JSON.stringify(cut, null, 2)}\n`)
EOF
sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1; else shasum -a 256 "$1" | cut -d ' ' -f 1; fi; }
{
  echo "branch: $(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).integration_branch)' "$dst/cut.json")"
  echo "commit: $commit"
  echo "file: $profile ($(sum "$tmp/profile.json"))"
  if [ -n "$manifest" ]; then echo "checked against: $manifest ($(sum "$tmp/MANIFEST.sha256"))"; else echo "checked against: none"; fi
} > "$dst/SOURCE.txt"
echo "copied to $dst"
