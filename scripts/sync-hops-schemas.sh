#!/bin/sh
# Copies WP-C's freeze 3 schemas this node is checked against (bunker/freeze/C-freeze3-schemas: the proxy's whole API,
# the two verifier interfaces, the upgrade timelock's API (errata E-10: the node asks it `rescue_codes {}`), the proxy's
# message and query examples and the timelock's query examples) into test-vectors/hops-schemas/, with
# SOURCE.txt and the matching SHA256SUMS lines. The conformance test (src/hops/protocol/freeze3.test.ts) checks every
# copied file against those sums, so a new freeze version is noticed: run this again, fix what the test reports and
# commit the result.
# Usage: scripts/sync-hops-schemas.sh [path to bunker/freeze/C-freeze3-schemas]
set -eu
src="${1:-$(dirname "$0")/../../bunker/freeze/C-freeze3-schemas}"
dst="$(dirname "$0")/../test-vectors/hops-schemas"
mkdir -p "$dst"
files="hops-proxy/hops-proxy.json verifiers/stark-verifier/hops-stark-verifier-interface.json verifiers/agg-verifier/hops-agg-verifier-interface.json hops-timelock/hops-timelock.json"
: > "$dst/SHA256SUMS"
for file in $files; do
  cp "$src/$file" "$dst/$(basename "$file")"
  grep "  \./$file\$" "$src/SHA256SUMS" | sed "s#  \./.*/#  #" >> "$dst/SHA256SUMS"
done
# The proxy's examples (freeze 3 v1.3+): every execute message and query, under their own paths.
rm -rf "$dst/examples"
for kind in execute query; do
  mkdir -p "$dst/examples/hops-proxy/$kind"
  cp "$src/examples/hops-proxy/$kind/"*.json "$dst/examples/hops-proxy/$kind/"
  grep "  \./examples/hops-proxy/$kind/[^/]*\.json\$" "$src/SHA256SUMS" | sed "s#  \./#  #" >> "$dst/SHA256SUMS"
done
# The timelock's query examples (the node's only timelock query is `rescue_codes {}`).
mkdir -p "$dst/examples/hops-timelock/query"
cp "$src/examples/hops-timelock/query/"*.json "$dst/examples/hops-timelock/query/"
grep "  \./examples/hops-timelock/query/[^/]*\.json\$" "$src/SHA256SUMS" | sed "s#  \./#  #" >> "$dst/SHA256SUMS"
cp "$src/SOURCE.txt" "$dst/SOURCE.txt"
(cd "$dst" && shasum -a 256 -c --quiet SHA256SUMS)
echo "copied to $dst"
