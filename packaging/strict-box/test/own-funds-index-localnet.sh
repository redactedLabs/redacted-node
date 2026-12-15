#!/usr/bin/env bash
# The own-funds index against a local chain: for every Spending account of the Strict proxies deployed there, the attestation's reading
# on a THORNode with the whole history equals the reading on the same THORNode seen through a window that starts after every account's
# creation, continued from the index the follower built (src/hops/testing/ownFundsIndexLocalnet.ts says how). Read-only: nothing is
# sent to the chain; the index lives in a scratch directory that is removed at the end.
#
#   HOPS_TEST_PROXIES=thor1...,thor1... [HOPS_TEST_RPC=http://127.0.0.1:42657] [HOPS_TEST_CHAIN_ID=thorchain-localnet-1] \
#     packaging/strict-box/test/own-funds-index-localnet.sh
#   LOCALNET_DIR=/path/to/localnet-hops packaging/strict-box/test/own-funds-index-localnet.sh      # every proxy of state/hops/instance-*.json
#
# Runs under Node 20 (HOPS_TEST_NODE, default /usr/local/bin/node) from this checkout. One PASS line per account, exit 1 on the first FAIL.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repository="$(cd "${here}/../../.." && pwd)"
node="${HOPS_TEST_NODE:-/usr/local/bin/node}"
proxies="${HOPS_TEST_PROXIES:-}"
if [ -z "${proxies}" ] && [ -n "${LOCALNET_DIR:-}" ]; then
  proxies="$(jq -r '.proxy' "${LOCALNET_DIR}"/state/hops/instance-*.json 2> /dev/null | paste -sd, -)"
fi
[ -n "${proxies}" ] || { echo "set HOPS_TEST_PROXIES (comma-separated Strict proxies) or LOCALNET_DIR (a localnet-hops checkout)" >&2; exit 2; }
cd "${repository}"
HOPS_TEST_PROXIES="${proxies}" HOPS_TEST_RPC="${HOPS_TEST_RPC:-http://127.0.0.1:42657}" HOPS_TEST_CHAIN_ID="${HOPS_TEST_CHAIN_ID:-thorchain-localnet-1}" \
  TS_NODE_TRANSPILE_ONLY=true "${node}" -r ts-node/register src/hops/testing/ownFundsIndexLocalnet.ts
