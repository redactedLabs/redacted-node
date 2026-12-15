#!/usr/bin/env bash
# The Strict node as the box runs it, against a local chain and a deployed Strict proxy, read-only (the node is never
# registered, its relayer account is a fresh unfunded key and its cranks are off: it sends nothing):
#
#   - its settings rendered by install.sh's own render_hops_env from hops.env.template (the RPC moved to the local chain,
#     the mock verifier for the local chain id, an Ozone stand-in on this host that answers every address clean);
#   - its keys made by hops-cli (a chain key for the relayer account, an attestation key), handed over as the bootstrap does
#     (REDACTED_RELAYER_KEY from relayer.key, HOPS_ATTEST_KEY_FILE in a credentials directory, mode 0400);
#   - its socket handed over as systemd hands it (a listening Unix socket on descriptor 3, LISTEN_FDS=1, LISTEN_PID of the node:
#     a small Python launcher binds it and execs the node), so the node serves on no TCP port at all;
#   - the disk guard's real script writing the status file the node reads (its probes real, its thresholds scaled).
#
#   HOPS_TEST_PROXY=thor1... [HOPS_TEST_RPC=http://127.0.0.1:42657] [HOPS_TEST_CHAIN_ID=thorchain-localnet-1] \
#     packaging/strict-box/test/node-localnet.sh
#
# It runs the node under Node 20 (HOPS_TEST_NODE, default /usr/local/bin/node) from this checkout, with the checkout's
# dependencies. It checks, one PASS line each (exit 1 on the first FAIL): the start-up checks against the proxy, GET /health
# and GET /node over the socket as the TLS proxy asks (X-Forwarded-Proto: https), 421 without it (REQUIRE_HTTPS), a pinned feed,
# the own-funds index running with its store under the state directory, the disk guard's levels in /health and the blob store
# closing at "critical", /health 503 at "stopped".
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repository="$(cd "${here}/../../.." && pwd)"
proxy="${HOPS_TEST_PROXY:?set HOPS_TEST_PROXY to a deployed Strict proxy on the local chain}"
rpc="${HOPS_TEST_RPC:-http://127.0.0.1:42657}"
chain_id="${HOPS_TEST_CHAIN_ID:-thorchain-localnet-1}"
node="${HOPS_TEST_NODE:-/usr/local/bin/node}"
work="$(mktemp -d "${TMPDIR:-/tmp}/strict-box-node.XXXXXX")"
pids=()
cleanup() {
  for pid in "${pids[@]:-}"; do [ -n "${pid}" ] && kill "${pid}" 2> /dev/null || true; done
  sleep 1
  rm -rf "${work}" "${sockdir:-}"
}
trap cleanup EXIT
pass() { printf 'PASS  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; [ -f "${work}/node.log" ] && tail -20 "${work}/node.log"; exit 1; }
cli() { (cd "${repository}" && TS_NODE_TRANSPILE_ONLY=true "${node}" -r ts-node/register src/hops/cli.ts "$@"); }

# Keys, as the box makes them (hops-cli), in a credentials directory only this account reads.
creds="${work}/credentials"
mkdir -m 0700 "${creds}"
operator="$(cli keygen --kind chain --out "${work}/operator.key")"
cli keygen --kind chain --out "${creds}/relayer.key" > /dev/null
attest_vk="$(cli keygen --kind attest --out "${creds}/hops-attest.key")"
chmod 0400 "${creds}/relayer.key" "${creds}/hops-attest.key"
pass "keys made with hops-cli (operator ${operator}, attest_vk ${attest_vk:0:16}…)"

# An Ozone stand-in on this host (Ozone's online API shape: every address clean).
cat > "${work}/ozone.js" << 'EOF'
const http = require('node:http')
const server = http.createServer((req, res) => {
  const address = new URL(req.url, 'http://127.0.0.1').searchParams.get('address') ?? ''
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ address, flagged: false, matches: [] }))
})
server.listen(0, '127.0.0.1', () => process.stdout.write(`${server.address().port}\n`))
EOF
"${node}" "${work}/ozone.js" > "${work}/ozone.port" &
pids+=($!)
for _ in $(seq 1 40); do [ -s "${work}/ozone.port" ] && break; sleep 0.25; done
ozone_port="$(cat "${work}/ozone.port")"

# The settings, rendered by the installer itself, then pointed at the local chain.
mkdir -p "${work}/etc" "${work}/run"
(
  # shellcheck disable=SC1091
  source "${here}/../install.sh"
  KEYS_DIR="${work}/etc" HOPS_ENV="${work}/etc/hops.env" BOX_CHAIN_ID="${chain_id}" BOX_PROXY="${proxy}" BOX_OPERATOR="${operator}" \
    BOX_ROLES=relay,attest,watch,blob BOX_DOMAIN=node.example.org BOX_INDEPENDENT_VERIFIER=/opt/redacted-hops/bin/hops-verify \
    BOX_APP_ORIGINS=https://app.example.org BOX_OZONE_URL="https://ozone.example.org/api/screen" BOX_OZONE_SNAPSHOT_URL=https://ozone.example.org/api/v1/snapshot \
    BOX_OZONE_SNAPSHOT_KEY="ed25519:$(printf 'A%.0s' $(seq 1 43))=" render_hops_env > /dev/null
)
sed -i.bak -e "s|^REDACTED_RPC=.*|REDACTED_RPC=${rpc}|" -e "s|^HOPS_OWN_FUNDS_RPC=.*|HOPS_OWN_FUNDS_RPC=${rpc}|" \
  -e "s|^HOPS_INDEPENDENT_VERIFIER=.*|HOPS_INDEPENDENT_VERIFIER=mock|" \
  -e "s|^REDACTED_SCREENING_OZONE_URL=.*|REDACTED_SCREENING_OZONE_URL=http://127.0.0.1:${ozone_port}/api/screen|" \
  -e "s|^REDACTED_SCREENING_SNAPSHOT_URL=.*|REDACTED_SCREENING_SNAPSHOT_URL=|" -e "s|^REDACTED_SCREENING_SNAPSHOT_SIGNERS=.*|REDACTED_SCREENING_SNAPSHOT_SIGNERS=|" \
  -e "s|^HOPS_DISK_STATUS_FILE=.*|HOPS_DISK_STATUS_FILE=${work}/run/disk.json|" "${work}/etc/hops.env"
printf 'REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP=true\n' >> "${work}/etc/hops.env"
grep -v '^#' "${work}/etc/hops.env" | grep -Eq '<[A-Z0-9_]+>' && fail "hops.env still holds a placeholder"
pass "hops.env rendered by install.sh from hops.env.template (RPC, verifier and Ozone moved to this host for the test)"

# The disk guard's own script, real probes of this machine, thresholds scaled to it.
printf 'BOX_DOMAIN=node.example.org\nBOX_DATA=%s\nBOX_DISK_LOW_GIB=3\nBOX_DISK_CRITICAL_GIB=2\nBOX_DISK_STOP_GIB=1\n' "${work}" > "${work}/.env"
BOX_HOME="${work}" BOX_STATUS_DIR="${work}/run" BOX_GUARD_STATE="${work}/guard" bash -c "
  source '${here}/../disk-guard.sh'
  install() { local a=(); while [ \$# -gt 0 ]; do case \"\$1\" in -o|-g) shift 2 ;; *) a+=(\"\$1\"); shift ;; esac; done; command install \"\${a[@]}\"; }
  thornode_running() { return 0; }; alert() { :; }; main" > /dev/null
[ "$(jq -r .level "${work}/run/disk.json")" = ok ] && pass "disk guard wrote its reading: $(cat "${work}/run/disk.json")" || fail "disk guard reading: $(cat "${work}/run/disk.json")"

# The node on a socket handed over as systemd does, with the environment the bootstrap gives it.
# A Unix socket's path is short (104 bytes on macOS): its own short directory.
sockdir="$(mktemp -d /tmp/sbn.XXXXXX)"
sock="${sockdir}/api.sock"
cat > "${work}/socket-activate.py" << 'EOF'
import os, socket, sys
path, argv = sys.argv[1], sys.argv[2:]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.bind(path)
os.chmod(path, 0o660)
s.listen(128)
if s.fileno() != 3:
    os.dup2(s.fileno(), 3)
os.set_inheritable(3, True)
os.environ['LISTEN_FDS'] = '1'
os.environ['LISTEN_PID'] = str(os.getpid())
os.execvp(argv[0], argv)
EOF
(
  set -a
  # shellcheck disable=SC1091
  . "${work}/etc/hops.env"
  set +a
  export REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true HOPS_OWN_FUNDS_RPC_ALLOW_LOOPBACK_HTTP=true
  # What hops-bootstrap.cjs hands the service: the socket's descriptor, the relayer key from its credential, the attestation key's path.
  export HOPS_LISTEN_FD=3 HOPS_ATTEST_KEY_FILE="${creds}/hops-attest.key" REDACTED_RELAYER_KEY="$(tr -d '\n' < "${creds}/relayer.key")"
  export HOPS_STATE_DIR="${work}/state" HOPS_CRANKS=false HOPS_MONITOR_MS=1000 HOPS_JOB_MS=5000 TS_NODE_TRANSPILE_ONLY=true
  cd "${repository}"
  exec python3 -I "${work}/socket-activate.py" "${sock}" "${node}" -r ts-node/register src/hops/main.ts
) > "${work}/node.log" 2>&1 &
pids+=($!)
get() { curl -s -m 20 --unix-socket "${sock}" -H 'X-Forwarded-Proto: https' -o "${work}/answer" -w '%{http_code}' "http://localhost/hops/v1/$1"; }
for _ in $(seq 1 240); do
  [ -S "${sock}" ] && [ "$(get health 2> /dev/null || true)" != 000 ] && grep -q '"height"' "${work}/answer" 2> /dev/null && break
  kill -0 "${pids[-1]}" 2> /dev/null || fail "the node exited"
  sleep 0.5
done
grep -q 'serving /hops/v1 on the socket systemd passed' "${work}/node.log" && pass "the node serves only on the socket it was handed: $(grep 'serving' "${work}/node.log")" || fail "no serving line"
if [ -n "$(lsof -nP -a -p "${pids[-1]}" -iTCP -sTCP:LISTEN 2> /dev/null | tail -n +2)" ]; then fail "the node listens on a TCP port"; else pass "no TCP listener of its own"; fi

code="$(get health)"
[ "${code}" = 200 ] || fail "GET /health answered ${code}: $(cat "${work}/answer")"
health="$(cat "${work}/answer")"
[ "$(jq -r '.checks.chain' <<< "${health}")" = ok ] && [ "$(jq -r '.checks.node' <<< "${health}")" = unregistered ] && [ "$(jq -r '.checks.disk' <<< "${health}")" = ok ] &&
  [ "$(jq -r '.status' <<< "${health}")" = degraded ] && pass "GET /health over the socket: ${health}" || fail "health: ${health}"
plain="$(curl -s -m 10 --unix-socket "${sock}" -o /dev/null -w '%{http_code}' http://localhost/hops/v1/health)"
[ "${plain}" = 421 ] && pass "without the TLS proxy's X-Forwarded-Proto: 421 (REQUIRE_HTTPS)" || fail "without X-Forwarded-Proto: ${plain}"
[ "$(get node)" = 200 ] && [ "$(jq -r .status "${work}/answer")" = unregistered ] && [ "$(jq -r .attest_vk "${work}/answer")" = "${attest_vk}" ] &&
  pass "GET /node: $(jq -c '{status, ready, closed_reason, height, deployment_id: (.deployment_id[0:16]), verifiers: .verifiers.stark}' "${work}/answer")" || fail "node: $(cat "${work}/answer")"
# The own-funds index (HOPS_OWN_FUNDS_INDEX=true in hops.env): the follower runs, its store is under the state directory, GET /node reports it.
for _ in $(seq 1 60); do get node > /dev/null; [ "$(jq -r '.jobs.own_funds_index.indexed // empty' "${work}/answer")" != "" ] && [ "$(jq -r '.jobs.own_funds_index.last_tick_at // empty' "${work}/answer")" != "" ] && break; sleep 1; done
[ "$(jq -r '.jobs.own_funds_index.accounts // empty' "${work}/answer")" != "" ] && [ -f "${work}/state/own-funds-index/manifest.json" ] &&
  pass "own-funds index: $(jq -c '.jobs.own_funds_index' "${work}/answer"); store at state/own-funds-index ($(ls "${work}/state/own-funds-index/ledgers" | wc -l | tr -d ' ') account file(s))" || fail "own-funds index: $(jq -c '.jobs' "${work}/answer")"
[ "$(get 'feed/headers?limit=2')" = 200 ] && pass "a pinned feed page: $(jq -c '{kind, height, records: (.records | length)}' "${work}/answer")" || fail "feed: $(cat "${work}/answer")"

jq '.level = "critical"' "${work}/run/disk.json" > "${work}/run/disk.json.new" && mv "${work}/run/disk.json.new" "${work}/run/disk.json"
blob="$(curl -s -m 10 --unix-socket "${sock}" -H 'X-Forwarded-Proto: https' -H 'content-type: application/json' -X PUT -o "${work}/answer" -w '%{http_code}' \
  --data "{\"token\":\"$(printf '1%.0s' $(seq 1 64))\",\"version\":1,\"blob\":\"aGVsbG8=\"}" "http://localhost/hops/v1/blob/$(printf 'a%.0s' $(seq 1 32))")"
[ "${blob}" = 507 ] && [ "$(jq -r .code "${work}/answer")" = DISK_LOW ] && [ "$(get health)" = 200 ] && [ "$(jq -r .checks.disk "${work}/answer")" = critical ] &&
  pass "disk critical: new blobs refused (507 DISK_LOW), /health degraded with disk critical" || fail "critical: ${blob} $(cat "${work}/answer")"
jq '.level = "stopped"' "${work}/run/disk.json" > "${work}/run/disk.json.new" && mv "${work}/run/disk.json.new" "${work}/run/disk.json"
[ "$(get health)" = 503 ] && [ "$(jq -r .status "${work}/answer")" = down ] && pass "disk stopped: /health 503 down" || fail "stopped: $(cat "${work}/answer")"
grep -E -i 'thor1|127\.0\.0\.1:[0-9]+|x-forwarded' "${work}/node.log" | grep -v -E "serving|${operator}|${proxy}" > "${work}/leaks" || true
[ ! -s "${work}/leaks" ] && pass "the node's log holds no client address and no request: $(wc -l < "${work}/node.log" | tr -d ' ') fixed status lines" || fail "log lines: $(cat "${work}/leaks")"
