#!/usr/bin/env bash
# What THORNode prunes with the Strict box's flags, on a scratch local chain (a developer's Mac with localnet-hops checked out):
# the same THORNode 3.20.3 build as the localnet, started the way thornode-start.sh starts it (custom state pruning,
# min-retain-blocks, THORNODE_INDEX_EVENTS = the box's minimal list), with the numbers scaled to a fast chain (state of 100
# heights, 300 blocks) and the chain's evidence age lowered below them (CometBFT keeps max(min-retain-blocks,
# evidence.max_age_num_blocks)). It never touches the localnet that may be running: its own copy of the init scripts, its own
# home in a scratch directory, ports 44xxx (BOX_TEST_PORT_PREFIX), everything inside localnet-hops' localhost-only sandbox.
#
#   LOCALNET_DIR=/path/to/localnet-hops tools/heavy-run.sh -- packaging/strict-box/test/pruning-localnet.sh
#
# It checks, and prints one PASS line per finding (exit 1 on the first FAIL):
#   1. blocks and block results below the retain height are gone, and /status's earliest_block_height says where history starts;
#   2. the application state of a height older than keep-recent is gone, a recent one answers;
#   3. CometBFT 0.38 keeps its transaction and block index for pruned heights (tx_search still finds them): the index is
#      not pruned, so the box keeps it small with the minimal event list;
#   4. the minimal list indexes what the node searches (transfer.recipient) and nothing else (coin_received.receiver, message.sender).
set -euo pipefail
LOCALNET_DIR="${LOCALNET_DIR:?set LOCALNET_DIR to a localnet-hops checkout with a built THORNode (bin/thornode)}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
prefix="${BOX_TEST_PORT_PREFIX:-44}"
work="$(mktemp -d "${TMPDIR:-/tmp}/strict-box-pruning.XXXXXX")"
pid=""
cleanup() {
  if [ -n "${pid}" ] && kill -0 "${pid}" 2> /dev/null; then kill "${pid}"; for _ in $(seq 1 40); do kill -0 "${pid}" 2> /dev/null || break; sleep 0.5; done; kill -9 "${pid}" 2> /dev/null || true; fi
  rm -rf "${work}"
}
trap cleanup EXIT
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; exit 1; }

S="${work}/chain-copy"
mkdir -p "${S}/scripts" "${S}/thornode" "${S}/logs"
cp "${LOCALNET_DIR}/env.sh" "${S}/env.sh"
cp "${LOCALNET_DIR}/scripts/init-chain.sh" "${LOCALNET_DIR}/scripts/localhost-only.sb" "${S}/scripts/"
cp "${LOCALNET_DIR}/thornode/version" "${S}/thornode/version"
ln -s "${LOCALNET_DIR}/bin" "${S}/bin"
cat > "${S}/env.local.sh" << EOF
PORT_RPC=${prefix}657 PORT_P2P=${prefix}656 PORT_API=${prefix}317 PORT_GRPC=${prefix}090 PORT_ABCI=${prefix}658 PORT_EBIFROST=${prefix}051 PORT_PROM=${prefix}660 PORT_PG=${prefix}432 PORT_ROSETTA=${prefix}080 PORT_GRPC_WEB=${prefix}091
EOF
# shellcheck disable=SC1091
source "${S}/env.sh"
for port in "${PORT_RPC}" "${PORT_P2P}" "${PORT_API}" "${PORT_GRPC}" "${PORT_ABCI}"; do
  if lsof -nP -iTCP:"${port}" -sTCP:LISTEN > /dev/null 2>&1; then fail "port ${port} is in use (BOX_TEST_PORT_PREFIX picks others)"; fi
done
"${S}/scripts/init-chain.sh" > "${S}/logs/init.log" 2>&1 || { tail -20 "${S}/logs/init.log"; fail "the scratch chain could not be initialised"; }
G="${CHAIN_HOME}/config/genesis.json"
tmp="$(mktemp)"
jq '.consensus.params.evidence.max_age_num_blocks = "50" | .consensus.params.evidence.max_age_duration = "60000000000"' "${G}" > "${tmp}" && mv "${tmp}" "${G}"

# The box's minimal index list, read from thornode-start.sh itself.
index_events="$(sed -n -E 's/^ *minimal\) export THORNODE_INDEX_EVENTS="([^"]+)".*$/\1/p' "${here}/../thornode-start.sh")"
[ -n "${index_events}" ] || fail "thornode-start.sh names no minimal index list"
keep=100 retain=300
nohup sandbox-exec -f "${SANDBOX_PROFILE}" env HOME="${CHAIN_ROOT}" CHAIN_ID="${CHAIN_ID}" SIGNER_NAME=validator SIGNER_PASSWD="${LOCAL_SIGNER_PASSWD}" \
  THORNODE_INDEX_EVENTS="${index_events}" "${THORNODE_BIN}" start --log_format plain \
  --pruning=custom --pruning-keep-recent="${keep}" --pruning-interval=10 --min-retain-blocks="${retain}" >> "${S}/logs/thornode.log" 2>&1 &
pid=$!
R="http://127.0.0.1:${PORT_RPC}"
L="http://127.0.0.1:${PORT_API}"
for _ in $(seq 1 240); do curl -s -m 2 "${R}/status" > /dev/null 2>&1 && break; sleep 0.5; done
until [ "$(curl -s -m 2 "${R}/status" | jq -r '.result.sync_info.latest_block_height // 0')" -ge 5 ]; do kill -0 "${pid}" || fail "THORNode exited: $(tail -5 "${S}/logs/thornode.log")"; sleep 0.5; done

send() { thorn tx thorchain send "$(thorn keys show "$1" -a --keyring-backend test)" 1000rune --from faucet --keyring-backend test --chain-id "${CHAIN_ID}" --node "tcp://127.0.0.1:${PORT_RPC}" --yes --output json 2> /dev/null | jq -r .txhash; }
height_of() { for _ in $(seq 1 40); do h="$(curl -s -m 2 "${R}/tx?hash=0x$1" | jq -r '.result.height // empty')"; [ -n "${h}" ] && { echo "${h}"; return; }; sleep 0.5; done; fail "transaction $1 not found"; }
user="$(thorn keys show user-1 -a --keyring-backend test)"
first="$(height_of "$(send user-1)")"
for _ in 1 2; do send user-1 > /dev/null; sleep 1; done

# Until the block of the first transaction is pruned (retain 300 at five blocks a second: about a minute).
until [ "$(curl -s -m 2 "${R}/status" | jq -r '.result.sync_info.earliest_block_height')" -gt "${first}" ]; do kill -0 "${pid}" || fail "THORNode exited"; sleep 2; done
status="$(curl -s "${R}/status")"
latest="$(jq -r .result.sync_info.latest_block_height <<< "${status}")"
earliest="$(jq -r .result.sync_info.earliest_block_height <<< "${status}")"
pass "history starts at block ${earliest} at height ${latest} (min-retain-blocks ${retain}): /status's earliest_block_height is the history's start"

curl -s "${R}/block?height=${first}" | jq -r '.error.data // empty' | grep -q 'is not available' && pass "block ${first} (below the retain height) is pruned" || fail "block ${first} is still there"
curl -s "${R}/block_results?height=${first}" | jq -r '.error.data // empty' | grep -q 'is not available' && pass "block_results of ${first} are pruned" || fail "block_results of ${first} are still there"
recent=$((latest - 50))
old=$((latest - 2 * keep))
[ "$(curl -s "${R}/block_results?height=${recent}" | jq -r '.result.height // empty')" = "${recent}" ] && pass "block_results of ${recent} (retained) answer" || fail "block_results of ${recent} are missing"
app() { curl -s -H "x-cosmos-block-height: $1" "${L}/cosmos/bank/v1beta1/supply/by_denom?denom=rune"; }
app "${old}" | jq -r '.message // empty' | grep -q 'version does not exist' && pass "app state at ${old} (older than keep-recent ${keep}) is pruned" || fail "app state at ${old} still answers"
[ -n "$(app "${recent}" | jq -r '.amount.amount // empty')" ] && pass "app state at ${recent} answers" || fail "app state at ${recent} is missing"
count() { curl -s "${R}/tx_search?query=%22$1%22" | jq -r '.result.total_count // "error"'; }
[ "$(count "tx.height=${first}")" = 1 ] && pass "CometBFT 0.38 still finds the pruned height ${first} in its transaction index: the index is not pruned" || fail "the index of a pruned height is gone (CometBFT prunes it now: update the guide)"
[ "$(count "transfer.recipient='${user}'")" -ge 3 ] && pass "transfer.recipient is indexed (the node's own-funds search)" || fail "transfer.recipient is not indexed"
[ "$(count "coin_received.receiver='${user}'")" = 0 ] && pass "coin_received.receiver is not indexed (not in the minimal list)" || fail "coin_received.receiver is indexed"
faucet="$(thorn keys show faucet -a --keyring-backend test)"
[ "$(count "message.sender='${faucet}'")" = 0 ] && pass "message.sender is not indexed (not in the minimal list)" || fail "message.sender is indexed"
du -sk "${CHAIN_HOME}/data/"*.db | awk '{ printf "info  %s %.1f MB\n", $2, $1 / 1024 }' | sed "s|${CHAIN_HOME}/data/||"
