#!/bin/sh
# Copies the HOPS Strict v1 spec vectors this node tests against (bunker/12-strict-spec.md §15) into
# test-vectors/hops/, with their MANIFEST.json. The tests check every copied file against the manifest's
# SHA-256, so a regenerated vector set (an erratum) is noticed: run this again and commit the result.
# Usage: scripts/sync-hops-vectors.sh [path to bunker/spec-vectors]
set -eu
src="${1:-$(dirname "$0")/../../bunker/spec-vectors}"
dst="$(dirname "$0")/../test-vectors/hops"
mkdir -p "$dst"
for file in MANIFEST.json primitives.json keys.json notes.json tree.json spend.json accounts.json attestation.json signatures.json; do
  cp "$src/$file" "$dst/$file"
done
echo "copied to $dst"
