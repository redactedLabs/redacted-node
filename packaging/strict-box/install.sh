#!/usr/bin/env bash
# Redacted Strict node in a box: one command on a fresh Ubuntu server for a Strict node with its own THORNode.
#
#   sudo ./packaging/strict-box/install.sh                 check this server, ask a few questions, set everything up, start THORNode
#                                                          (state sync) and Caddy, stage the node (safe to run again)
#   sudo ./packaging/strict-box/install.sh check           only check this server
#   sudo ./packaging/strict-box/install.sh status          what runs, how far THORNode is, the history it keeps, the disk, the node
#   sudo ./packaging/strict-box/install.sh health          the node's own health (exit 0 ok, 1 degraded, 2 down, 3 no answer)
#   sudo ./packaging/strict-box/install.sh keys            make the relayer account's key on this box (once) and print its address
#   sudo ./packaging/strict-box/install.sh attest-key FILE install the hot attestation key made on the offline machine (also a rotation)
#   sudo ./packaging/strict-box/install.sh verifier FILE   install WP-B's independent verifier hops-verify2 (only the binary this package pins)
#   sudo ./packaging/strict-box/install.sh link [--dry-run] the relayer account names the node back (node.set_operator from relayer.key,
#                                                          through this box's THORNode; the operator and the proxy from hops.env)
#   sudo ./packaging/strict-box/install.sh payout           op_nonce, then the payout read after it (errata E-79); signs and sends nothing
#   sudo ./packaging/strict-box/install.sh start           start the node (its keys, its settings and THORNode in sync first)
#   sudo ./packaging/strict-box/install.sh upgrade         from a newer package: stage its node, check it, switch, restart (the old stays)
#   sudo ./packaging/strict-box/install.sh rollback        back to the node release before
#   sudo ./packaging/strict-box/install.sh index [--rebuild] the own-funds index (accounts, checkpoints); --rebuild starts it over
#   sudo ./packaging/strict-box/install.sh reindex-account --account <address> --archive <url>,<url>[,<url>] | --archive <url> --own-archive
#                                                          one account's history from archive RPCs into the node's own index (CR-6),
#                                                          as the node's user with its settings, beside the running node
#   sudo ./packaging/strict-box/install.sh resync --rolling  a new state sync beside the running THORNode, then the switch (keeps the index)
#   sudo ./packaging/strict-box/install.sh resync          THORNode's data wiped and a new state sync (asks first; the index starts over)
#   sudo ./packaging/strict-box/install.sh snapshot [--check] THORNode from the newest published snapshot instead of a state sync
#                                                          (download, size and SHA-256 checked, then the restore; asks first)
#   sudo ./packaging/strict-box/install.sh uninstall [--purge]
#
# The answers can be given as variables instead (docs/OPERATOR-GUIDE-STRICT.md lists them); under sudo they go after it:
# sudo BOX_DOMAIN=node.example.org ./packaging/strict-box/install.sh
#
# What it sets up: THORNode and Caddy as docker-compose.yml describes them (Docker from Ubuntu's packages), the node as the
# systemd package of this repository (packaging/redacted-hops.service and .socket; its release under /opt/redacted-hops), the
# disk guard (disk-guard.sh, every 5 minutes), the settings (/opt/redacted-hops/.env, /etc/redacted-node/hops.env). Keys never
# leave the machine they are made on: the relayer account's here (`keys`), the operator key on your offline machine.
#
# A host that already runs a THORNode, or an nginx (docs/OPERATOR-GUIDE-STRICT.md, "An existing THORNode or nginx"):
#   BOX_THORNODE=external        no THORNode of this box; the node reads BOX_THORNODE_RPC (default http://127.0.0.1:27147). The
#                                disk guard stops and starts the container BOX_THORNODE_CONTAINER names (cleanly, 2 minutes),
#                                or, with no name, only reports; BOX_THORNODE_DATA names its data for the guard's reading.
#   BOX_THORNODE_RPC_OWN=1       BOX_THORNODE_RPC is a public name of your own THORNode (check and start send it one request of
#                                10 MB; to any other RPC that is not on this host or a private network they send none, and refuse it).
#   BOX_TLS=nginx                no Caddy of this box; nginx-hops.conf (copied to /opt/redacted-hops) is included in the server
#                                block of BOX_DOMAIN, and nginx's worker (BOX_NGINX_USER, default www-data) joins the socket's group.
set -euo pipefail
# A failing command stops a command substitution too (`x="$(f)"`), as in packaging/box/install.sh.
shopt -s inherit_errexit 2> /dev/null || true

box_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
package_dir="$(cd "${box_dir}/../.." && pwd -P)"

BOX_HOME="${BOX_HOME:-/opt/redacted-hops}"
KEYS_DIR="${KEYS_DIR:-/etc/redacted-node}"
HOPS_ENV="${KEYS_DIR}/hops.env"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
RELEASES_DIR="${BOX_HOME}/releases"
DEFAULT_DATA=/var/lib/redacted-hops
API_GROUP=redacted-node-api
NODE_USER=redacted-node
# The node's state, as the service sets it (packaging/redacted-hops.service: HOPS_STATE_DIR).
NODE_STATE_DIR="${BOX_NODE_STATE_DIR:-/var/lib/redacted-node/hops}"
SOCKET=/run/redacted-node/api.sock
# Minimums of this box. THORNode was measured once on mainnet (packaging/box/README.md, "Measured on one server"): 0.4 cores and
# 4.3 GiB in steady state, 14.3 GiB at the peak of its state sync; its data 100 GB after the state sync (136 GB at the peak).
MIN_CPUS="${BOX_MIN_CPUS:-4}"
RECOMMENDED_CPUS=8
MIN_RAM_GIB="${BOX_MIN_RAM_GIB:-16}"
RECOMMENDED_RAM_GIB=32
MIN_DISK_GIB="${BOX_MIN_DISK_GIB:-500}"
RECOMMENDED_DISK_GIB=1000
# BOX_HISTORY=window (the default): the blocks the watch duty needs at most (a queued item: Δq ≤ 28,800 (queue_delay_blocks' bound),
# an Alarm freeze ≤ 43,200 (eligible + 43,200) and a challenge's 43,200 (expire_challenge), spec §6.4 and §11: 115,200) and a day of
# margin (14,400) for an outage of the node. The own-funds index needs only that every account's checkpoint, which the node renews
# daily, stays inside it: the margin covers eight days of the node being down.
WINDOW_BLOCKS=129600
# The rolling resync (rolling-resync.sh): due this many days after the current data was synced (0: never by the timer), and only with
# this much free on the data disk and this much memory available (a second THORNode state-syncs beside the first); its room is the
# second THORNode's peak (GiB, measured on mainnet) above the disk guard's critical line. The disk guard's days-left line has this
# much hysteresis (days). POST-REVIEW1-FIX node: the peak and the hysteresis are written to .env as the others are (before, a value
# given at install was read by neither script).
DEFAULT_RESYNC_DAYS=14
# POST-REVIEW2-FIX node: the unit `install.sh resync --rolling` runs the resync as (systemd-run).
RESYNC_NOW_UNIT=redacted-hops-resync-now
# The unit `install.sh snapshot` runs snapshot.sh as (systemd-run).
SNAPSHOT_UNIT=redacted-hops-snapshot
DEFAULT_RESYNC_FREE_GIB=150
DEFAULT_RESYNC_RAM_GIB=16
DEFAULT_RESYNC_PEAK_GIB=136
DEFAULT_DISK_WARN_HYSTERESIS_DAYS=3
DEFAULT_OZONE_URL=https://ozone.redacted.gg/api/screen
DEFAULT_OZONE_SNAPSHOT_URL=https://ozone.redacted.gg/api/v1/snapshot
# Ozone's pinned snapshot signing key (public; GET https://ozone.redacted.gg/api/v1/keys, usage "snapshot", key id oz8ed0ef123bf51298),
# confirmed by the Ozone operator out of band. A rotation ships in a new box release; BOX_OZONE_SNAPSHOT_KEY overrides it.
DEFAULT_OZONE_SNAPSHOT_KEY=ed25519:cZNR/NxRR/D07qdJ3aFtmLzqncFHjIaaovLr/rnzHP0=
DEFAULT_VERIFIER="${BOX_HOME}/bin/hops-verify"
DEFAULT_THORNODE_RPC=http://127.0.0.1:27147
DEFAULT_THORNODE_LCD=http://127.0.0.1:1317
# The request a THORNode RPC must take (bytes): a relay's dry run sends the whole transaction hex-encoded, so a private action with its
# proofs is above CometBFT's default max_body_bytes of 1 MB. The box's own THORNode is set to it (thornode-start.sh, BOX_RPC_MAX_BODY_BYTES);
# an external one is checked (check, start, status).
RPC_MIN_BODY_BYTES=10000000
# The node itself, where THORNode is somebody else's (BOX_THORNODE=external): 2 GiB of memory at most, its state under 2 GB.
EXTERNAL_MIN_CPUS=2
EXTERNAL_MIN_RAM_GIB=4
EXTERNAL_MIN_DISK_GIB=30

say() { printf 'redacted-strict: %s\n' "$*"; }
warn() { printf 'redacted-strict: warning: %s\n' "$*" >&2; }
die() { printf 'redacted-strict: %s\n' "$*" >&2; exit 1; }

# --- what this server is (each a function, so that a test can say another) -----------------------------------------------------------------------
probe_uid() { id -u; }
probe_arch() { uname -m; }
probe_os() { ( . /etc/os-release 2> /dev/null && printf '%s %s\n' "${ID:-unknown}" "${VERSION_ID:-0}" ); }
systemd_major() { sed -n -E '1s/^systemd ([0-9]+).*/\1/p'; }
ram_gib_from_meminfo() { awk '/^MemTotal:/ { print int(($2 + 524288) / 1048576) }'; }
probe_systemd() { { systemctl --version 2> /dev/null | systemd_major; } || true; }
probe_cpus() { nproc; }
probe_ram_gib() { ram_gib_from_meminfo < /proc/meminfo; }
# The free room in GiB of the file system that holds the path (or the nearest directory above it that exists).
probe_disk_gib() {
  local path="$1"
  while [ ! -e "${path}" ] && [ "${path}" != / ]; do path="$(dirname "${path}")"; done
  df -Pk "${path}" | awk 'NR == 2 { print int($4 / 1048576) }'
}
probe_listening() { [ -n "$(ss -H -ltn "sport = :$1" 2> /dev/null)" ]; }
# Whether this host's clock follows NTP. The node judges its chain reader by block time against this clock (2 minutes): a clock that runs ahead stops the messages it holds and makes it refuse new holds.
probe_time_sync() { [ "$(timedatectl show -p NTPSynchronized --value 2> /dev/null || true)" = yes ]; }
probe_docker() { command -v docker > /dev/null 2>&1 && docker compose version > /dev/null 2>&1; }
probe_box_caddy() { probe_docker && [ -n "$(compose ps --status running --quiet caddy 2> /dev/null)" ]; }
# THORNode's /status and /consensus_params (this box's on this host, or the external one BOX_THORNODE_RPC names), and the
# node's own answers on its socket (as the TLS proxy asks).
thornode_rpc() { curl --silent --max-time 10 "$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")/$1"; }
# The addresses a name resolves to, one per line (none where it does not resolve).
probe_resolve() { { getent ahosts "$1" 2> /dev/null | awk '{ print $1 }' | sort -u; } || true; }
# Whether an address is this host's or a private network's: loopback, RFC 1918, shared (100.64/10), link-local, IPv6 unique local.
private_address() {
  local address="${1,,}"
  if [[ "${address}" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.[0-9]{1,3}\.[0-9]{1,3}$ ]]; then
    local a="${BASH_REMATCH[1]}" b="${BASH_REMATCH[2]}"
    [ "${a}" = 127 ] || [ "${a}" = 10 ] || { [ "${a}" = 172 ] && [ "${b}" -ge 16 ] && [ "${b}" -le 31 ]; } || { [ "${a}" = 192 ] && [ "${b}" = 168 ]; } ||
      { [ "${a}" = 100 ] && [ "${b}" -ge 64 ] && [ "${b}" -le 127 ]; } || { [ "${a}" = 169 ] && [ "${b}" = 254 ]; }
    return
  fi
  [[ "${address}" =~ ^(::1|f[cd][0-9a-f]{2}:[0-9a-f:]*|fe[89ab][0-9a-f]:[0-9a-f:]*)$ ]]
}
# Whether BOX_THORNODE_RPC is the operator's own THORNode: on this host or at an address of a private network, or at a name that resolves
# to such addresses only, or BOX_THORNODE_RPC_OWN=1 (a public name of the operator's own). The probe below sends it 10 MB: never to an RPC
# of somebody else's (a public one).
rpc_is_own() {
  local rpc host addresses address
  [ "$(setting BOX_THORNODE_RPC_OWN 0)" = 1 ] && return 0
  rpc="$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")"
  host="${rpc#*://}"; host="${host%%/*}"; host="${host##*@}"
  if [[ "${host}" == \[* ]]; then host="${host#\[}"; host="${host%%\]*}"; else host="${host%%:*}"; fi
  [ -n "${host}" ] || return 1
  if [[ "${host}" =~ ^[0-9.]+$ ]] || [[ "${host}" == *:* ]]; then private_address "${host}"; return; fi
  addresses="$(probe_resolve "${host}")"
  [ -n "${addresses}" ] || return 1
  while IFS= read -r address; do [ -z "${address}" ] || private_address "${address}" || return 1; done <<< "${addresses}"
}
# What check and start found (status reads it and sends nothing): "<taken|refused|not-own> <UTC time> <BOX_THORNODE_RPC>" in BOX_HOME/.rpc-body.
RPC_BODY_RECORD_NAME=.rpc-body
record_rpc_body() {
  [ -d "${BOX_HOME}" ] || return 0
  { printf '%s %s %s\n' "$1" "$(date -u +%Y-%m-%dT%H:%MZ)" "$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")" > "${BOX_HOME}/${RPC_BODY_RECORD_NAME}"; } 2> /dev/null || true
}
recorded_rpc_body() {
  local result="" at="" rpc=""
  if [ -f "${BOX_HOME}/${RPC_BODY_RECORD_NAME}" ]; then read -r result at rpc < "${BOX_HOME}/${RPC_BODY_RECORD_NAME}" || true; fi
  if [ "${rpc}" != "$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")" ]; then
    echo "not checked yet for $(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}") (install.sh check; start checks it too)"; return 0
  fi
  case "${result}" in
    taken) echo "taken (checked ${at} by install.sh check or start)" ;;
    refused) echo "REFUSED (checked ${at}; max_body_bytes: docs/OPERATOR-GUIDE-STRICT.md, \"An existing THORNode or nginx\")" ;;
    not-own) echo "not checked: not this host's THORNode or one on a private network (BOX_THORNODE_RPC_OWN=1 if it is yours)" ;;
    *) echo "not checked yet for ${rpc} (install.sh check; start checks it too)" ;;
  esac
}
# Whether that RPC, and any proxy in front of it, takes a request of RPC_MIN_BODY_BYTES: one JSON-RPC `health` call of exactly that size
# (padded with spaces, which JSON allows), posted to its root. CometBFT answers a larger body with an error, an nginx in front with 413.
# 0: taken, 1: refused (or no answer), 2: not sent, as the RPC is not the operator's own (rpc_is_own). check and start record the result.
probe_rpc_body() {
  local prefix='{"jsonrpc":"2.0","id":1,"method":"health","params":{}' body answer
  if ! rpc_is_own; then record_rpc_body not-own; return 2; fi
  body="$(mktemp)" || return 1
  { printf '%s' "${prefix}"; head -c "$((RPC_MIN_BODY_BYTES - ${#prefix} - 1))" /dev/zero | tr '\0' ' '; printf '}'; } > "${body}"
  answer="$(curl --silent --max-time 60 -H 'Content-Type: application/json' --data-binary "@${body}" "$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")/" || true)"
  rm -f "${body}"
  if jq -e '.result != null' <<< "${answer}" > /dev/null 2>&1; then record_rpc_body taken; return 0; fi
  record_rpc_body refused
  return 1
}
node_get() { curl --silent --max-time 15 --unix-socket "${SOCKET}" -H 'X-Forwarded-Proto: https' "http://localhost/hops/v1/$1"; }
# What this box runs of the stack: its own THORNode (BOX_THORNODE=box) and its own TLS proxy (BOX_TLS=caddy); Docker only for those.
box_thornode() { [ "$(setting BOX_THORNODE box)" = box ]; }
box_caddy() { [ "$(setting BOX_TLS caddy)" = caddy ]; }
needs_docker() { box_thornode || box_caddy; }
# The rolling resync's timer as systemd has it: "enabled, active" when it runs, else what is-enabled and is-active answer.
resync_timer_state() {
  local enabled active
  enabled="$(systemctl is-enabled redacted-hops-resync.timer 2> /dev/null || true)"
  active="$(systemctl is-active redacted-hops-resync.timer 2> /dev/null || true)"
  printf '%s, %s\n' "${enabled:-unknown}" "${active:-unknown}"
}

# --- the checks -----------------------------------------------------------------------------------------------------------------------------------
failures=0
pass() { printf '  ok    %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
note() { printf '  warn  %s\n' "$*"; }

check_host() {
  local data="${1:-${BOX_DATA:-${DEFAULT_DATA}}}" uid arch os_id os_version systemd cpus ram disk
  local min_cpus="${MIN_CPUS}" min_ram="${MIN_RAM_GIB}" min_disk="${MIN_DISK_GIB}"
  failures=0
  if ! box_thornode; then
    # The minimums are the node's own; THORNode's are its operator's. BOX_MIN_* still raise them.
    min_cpus="${BOX_MIN_CPUS:-${EXTERNAL_MIN_CPUS}}"; min_ram="${BOX_MIN_RAM_GIB:-${EXTERNAL_MIN_RAM_GIB}}"; min_disk="${BOX_MIN_DISK_GIB:-${EXTERNAL_MIN_DISK_GIB}}"
  fi
  uid="$(probe_uid)"
  if [ "${uid}" = 0 ]; then pass "running as root"; else fail "not root (run it with sudo)"; fi
  arch="$(probe_arch)"
  if [ "${arch}" = x86_64 ]; then pass "x86_64"; else fail "${arch}: the node's Node.js and THORChain's images are built for x86_64"; fi
  read -r os_id os_version <<< "$(probe_os)"
  if [ "${os_id}" = ubuntu ] && [ "${os_version%%.*}" -ge 24 ] 2> /dev/null; then
    pass "Ubuntu ${os_version}"
  elif [ "${BOX_ALLOW_OTHER_OS:-0}" = 1 ]; then
    note "${os_id} ${os_version} is not Ubuntu 24.04 or later; going on because BOX_ALLOW_OTHER_OS=1"
  else
    fail "${os_id} ${os_version}: this box is written for Ubuntu 24.04 LTS or later (BOX_ALLOW_OTHER_OS=1 tries another system)"
  fi
  systemd="$(probe_systemd)"
  if [ -n "${systemd}" ] && [ "${systemd}" -ge 250 ] 2> /dev/null; then pass "systemd ${systemd}"; else fail "systemd ${systemd:-unknown}: the node's units need 250 or later"; fi
  cpus="$(probe_cpus)"
  if [ "${cpus}" -lt "${min_cpus}" ] 2> /dev/null; then
    fail "${cpus} CPU cores: at least ${min_cpus}"
  else
    pass "${cpus} CPU cores"
    if box_thornode && [ "${cpus}" -lt "${RECOMMENDED_CPUS}" ]; then note "${RECOMMENDED_CPUS} cores are advised: THORNode's state sync and catching up use several for hours"; fi
  fi
  ram="$(probe_ram_gib)"
  if [ "${ram}" -lt "${min_ram}" ] 2> /dev/null; then
    fail "${ram} GiB of memory: at least ${min_ram}"
  else
    pass "${ram} GiB of memory"
    if box_thornode && [ "${ram}" -lt "${RECOMMENDED_RAM_GIB}" ]; then note "${RECOMMENDED_RAM_GIB} GiB are advised (THORNode's state sync peaked at 14.3 GiB of its own; the rolling resync runs a second THORNode beside the first for some hours and needs ${DEFAULT_RESYNC_RAM_GIB} GiB available then)"; fi
    if [ -n "${BOX_AGGREGATOR:-}" ] && [ "${ram}" -lt 32 ]; then fail "${ram} GiB of memory: the aggregate role (BOX_AGGREGATOR) needs 32 GiB (its prover takes about 16)"; fi
  fi
  if box_thornode && [ -d "${data}/thornode/data" ]; then
    pass "THORNode's data is in ${data} already (the room left is the disk guard's to watch)"
  else
    disk="$(probe_disk_gib "${data}")"
    if [ "${disk}" -lt "${min_disk}" ] 2> /dev/null; then
      if box_thornode; then
        fail "${disk} GiB free where ${data} lives: at least ${min_disk} (THORNode 100 GB after its state sync, 136 GB at its peak, the window's blocks 7.4 GB, and the transaction index up to 0.65 GB a day until the next resync); BOX_DATA names a directory on a larger disk"
      else
        fail "${disk} GiB free where ${data} lives: at least ${min_disk} (the node's release and state; the external THORNode's disk is its own operator's)"
      fi
    else
      pass "${disk} GiB free where ${data} lives"
      if box_thornode && [ "${BOX_HISTORY:-$(env_value BOX_HISTORY)}" = since-start ] && [ "${disk}" -lt "${RECOMMENDED_DISK_GIB}" ]; then
        note "${RECOMMENDED_DISK_GIB} GiB are advised with BOX_HISTORY=since-start (a year of blocks is about 550 GB more; the default window needs none of it)"
      fi
    fi
  fi
  if probe_time_sync; then pass "the clock is synchronized (NTP)"; else note "the clock is not synchronized (NTP): the install turns it on; the node sends and takes no holds while its clock is over 2 minutes ahead of the chain"; fi
  if ! box_thornode; then
    if [ -n "$(thornode_rpc status | jq -r '.result.node_info.network // empty' 2> /dev/null || true)" ]; then
      pass "the external THORNode answers on $(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")"
      local body_rc=0
      probe_rpc_body || body_rc=$?
      if [ "${body_rc}" = 0 ]; then
        pass "it takes a request of ${RPC_MIN_BODY_BYTES} bytes (max_body_bytes)"
      elif [ "${body_rc}" = 2 ]; then
        fail "$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}") is not this host's THORNode or one on a private network: no request of ${RPC_MIN_BODY_BYTES} bytes is sent to it (the check sends one, and the node sends private actions of that size, to its operator's own THORNode only); BOX_THORNODE_RPC_OWN=1 says that this name is your own THORNode"
      else
        fail "it refuses a request of ${RPC_MIN_BODY_BYTES} bytes: set max_body_bytes = ${RPC_MIN_BODY_BYTES} or more in the [rpc] section of its config.toml (CometBFT's default of 1 MB refuses a private action's dry run; where its start runs render-config, after that, at every start) and let any proxy in front of it take as much"
      fi
    else
      note "no THORNode answers on $(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}") yet (BOX_THORNODE_RPC); the node refuses to start until one does"
    fi
  fi
  if probe_listening 80 || probe_listening 443; then
    if ! box_caddy; then pass "ports 80 and 443 are held by this host's own web server (BOX_TLS=nginx: it serves the node's route)"
    elif probe_box_caddy; then pass "ports 80 and 443 are held by this box's Caddy"
    else fail "something already listens on port 80 or 443: Caddy needs both (BOX_TLS=nginx uses the nginx that is there)"; fi
  elif box_caddy; then
    pass "ports 80 and 443 are free"
  else
    note "nothing listens on port 80 or 443 yet: BOX_TLS=nginx expects this host's nginx to serve the node's route"
  fi
  [ "${failures}" -eq 0 ]
}

# --- the answers ----------------------------------------------------------------------------------------------------------------------------------
valid_domain() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] && [ "${#1}" -le 253 ]; }
valid_account() { [[ "$1" =~ ^thor1[02-9ac-hj-np-z]{38}$ ]]; }
valid_contract() { [[ "$1" =~ ^thor1[02-9ac-hj-np-z]{58}$ ]]; }
valid_chain_id() { [[ "$1" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; }
valid_url() { [[ "$1" =~ ^https://[A-Za-z0-9._~:/?\&=%+-]+$ ]]; }
valid_origin() { [[ "$1" =~ ^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(:[0-9]{1,5})?$ ]]; }
valid_origins() { local origin; [ "$1" = '*' ] && return 0; IFS=',' read -r -a origins <<< "$1"; [ "${#origins[@]}" -ge 1 ] || return 1; for origin in "${origins[@]}"; do valid_origin "${origin}" || return 1; done; }
valid_ozone_key() { [[ "$1" =~ ^ed25519:[A-Za-z0-9+/]{43}=$ ]]; }
valid_path() { [[ "$1" =~ ^/[A-Za-z0-9._/-]*$ ]] && [[ "$1" != *..* ]]; }
valid_roles() { [[ "$1" =~ ^(relay|attest|watch|blob|aggregate|watchtower)(,(relay|attest|watch|blob|aggregate|watchtower))*$ ]]; }
valid_history() { [[ "$1" =~ ^(since-start|window)$ ]]; }
valid_index() { [[ "$1" =~ ^(minimal|all)$ ]]; }
valid_digest() { [[ "$1" =~ ^[0-9a-f]{64}$ ]]; }
valid_count() { [[ "$1" =~ ^[0-9]{1,9}$ ]]; }
valid_thornode() { [[ "$1" =~ ^(box|external)$ ]]; }
valid_tls() { [[ "$1" =~ ^(caddy|nginx)$ ]]; }
# The external THORNode's RPC: plain http to this host only (the node's own rule, REDACTED_RPC_ALLOW_LOOPBACK_HTTP), or https.
valid_local_or_https_url() { [[ "$1" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$ ]] || valid_url "$1"; }
valid_container() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$ ]]; }
valid_user() { [[ "$1" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; }

# ask NAME "question" validator [optional]: the variable NAME if it is set, else an answer typed at the terminal; an optional
# answer may stay empty; a value that does not pass its validator is refused with its question (packaging/box/install.sh's rule).
ask() {
  local name="$1" question="$2" validator="$3" optional="${4:-}" answer="${!1-}"
  if [ -z "${answer}" ]; then
    if [ -t 0 ]; then
      printf '%s%s: ' "${question}" "${optional:+ (empty: later)}" >&2
      IFS= read -r answer || answer=""
    elif [ -z "${optional}" ]; then
      die "${name} is not set and there is no terminal to ask on: set ${name} (${question})"
    fi
  fi
  if [ -z "${answer}" ] && [ -n "${optional}" ]; then printf -v "${name}" '%s' ""; return 0; fi
  "${validator}" "${answer}" || die "${name}: this is not ${question}"
  printf -v "${name}" '%s' "${answer}"
}

# --- the settings ---------------------------------------------------------------------------------------------------------------------------------
env_value() { { sed -n -E "s/^$1=(.*)\$/\\1/p" "${BOX_HOME}/.env" 2> /dev/null | tail -n 1; } || true; }
hops_env_value() { { sed -n -E "s/^$1=(.*)\$/\\1/p" "${HOPS_ENV}" 2> /dev/null | tail -n 1; } || true; }
# A value in the environment wins over the one in .env, which wins over the default.
valid_rpc_servers() { [[ "$1" =~ ^https?://[A-Za-z0-9._:/-]+(,https?://[A-Za-z0-9._:/-]+)*$ ]]; }
setting() { local value="${!1:-$(env_value "$1")}"; printf '%s' "${value:-$2}"; }
# This box's own containers only: with an external THORNode and this host's nginx there is no compose project, and nothing here
# may start a second THORNode or a Caddy on a host that runs them already.
compose() {
  needs_docker || die "this box runs no container of its own (BOX_THORNODE=external, BOX_TLS=nginx): compose $1 is not for it"
  docker compose --project-directory "${BOX_HOME}" -f "${BOX_HOME}/docker-compose.yml" --env-file "${BOX_HOME}/.env" "$@"
}

# The blocks THORNode keeps (min-retain-blocks) for a history profile.
history_blocks() { case "$1" in since-start) echo 0 ;; window) echo "${WINDOW_BLOCKS}" ;; *) return 1 ;; esac; }
# THORNode's memory cap: the server's memory less 6 GiB for the node, Caddy and the system, between 8 and 20 GiB (20 GB was the
# measured run's cap); its CPUs: all but two, between 2 and 6.
thornode_memory() { local ram="$1" cap; cap=$((ram - 6)); [ "${cap}" -gt 20 ] && cap=20; [ "${cap}" -lt 8 ] && cap=8; printf '%sg\n' "${cap}"; }
thornode_cpus() { local cpus="$1" cap; cap=$((cpus - 2)); [ "${cap}" -gt 6 ] && cap=6; [ "${cap}" -lt 2 ] && cap=2; printf '%s\n' "${cap}"; }

resolve_settings() {
  local stored
  stored="$(env_value BOX_DATA)"
  if [ -n "${stored}" ] && [ -n "${BOX_DATA:-}" ] && [ "${BOX_DATA}" != "${stored}" ]; then
    die "BOX_DATA is ${BOX_DATA}, but the data of this box is in ${stored} (${BOX_HOME}/.env): moving it is yours to do, then edit that file"
  fi
  BOX_DATA="${BOX_DATA:-${stored:-${DEFAULT_DATA}}}"
  BOX_DOMAIN="$(printf '%s' "$(setting BOX_DOMAIN '')" | tr '[:upper:]' '[:lower:]')"
  BOX_CHAIN_ID="$(setting BOX_CHAIN_ID thorchain-1)"
  BOX_HISTORY="$(setting BOX_HISTORY window)"
  BOX_INDEX_EVENTS="$(setting BOX_INDEX_EVENTS minimal)"
  BOX_STATE_KEEP_RECENT="$(setting BOX_STATE_KEEP_RECENT 14400)"
  BOX_DISK_LOW_GIB="$(setting BOX_DISK_LOW_GIB 150)"
  BOX_DISK_CRITICAL_GIB="$(setting BOX_DISK_CRITICAL_GIB 60)"
  BOX_DISK_STOP_GIB="$(setting BOX_DISK_STOP_GIB 25)"
  BOX_DISK_WARN_DAYS="$(setting BOX_DISK_WARN_DAYS 30)"
  BOX_DISK_WARN_HYSTERESIS_DAYS="$(setting BOX_DISK_WARN_HYSTERESIS_DAYS "${DEFAULT_DISK_WARN_HYSTERESIS_DAYS}")"
  BOX_ALERT_WEBHOOK="$(setting BOX_ALERT_WEBHOOK '')"
  BOX_RESYNC_DAYS="$(setting BOX_RESYNC_DAYS "${DEFAULT_RESYNC_DAYS}")"
  BOX_RESYNC_FREE_GIB="$(setting BOX_RESYNC_FREE_GIB "${DEFAULT_RESYNC_FREE_GIB}")"
  BOX_RESYNC_RAM_GIB="$(setting BOX_RESYNC_RAM_GIB "${DEFAULT_RESYNC_RAM_GIB}")"
  BOX_RESYNC_PEAK_GIB="$(setting BOX_RESYNC_PEAK_GIB "${DEFAULT_RESYNC_PEAK_GIB}")"
  for value in "${BOX_RESYNC_DAYS}" "${BOX_RESYNC_FREE_GIB}" "${BOX_RESYNC_RAM_GIB}" "${BOX_RESYNC_PEAK_GIB}"; do valid_count "${value}" || die "the BOX_RESYNC_* settings must be whole numbers (BOX_RESYNC_DAYS=0 turns the timer off)"; done
  BOX_THORNODE="$(setting BOX_THORNODE box)"
  BOX_TLS="$(setting BOX_TLS caddy)"
  BOX_THORNODE_RPC="$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")"
  BOX_THORNODE_LCD="$(setting BOX_THORNODE_LCD "${DEFAULT_THORNODE_LCD}")"
  BOX_THORNODE_CONTAINER="$(setting BOX_THORNODE_CONTAINER '')"
  BOX_THORNODE_DATA="$(setting BOX_THORNODE_DATA '')"
  BOX_NGINX_USER="$(setting BOX_NGINX_USER www-data)"
  BOX_THORNODE_RPC_OWN="$(setting BOX_THORNODE_RPC_OWN 0)"
  [[ "${BOX_THORNODE_RPC_OWN}" =~ ^[01]$ ]] || die "BOX_THORNODE_RPC_OWN must be 0 or 1 (1: BOX_THORNODE_RPC is your own THORNode at a public name)"
  valid_thornode "${BOX_THORNODE}" || die "BOX_THORNODE must be box (this box's own THORNode) or external (one that runs already)"
  valid_tls "${BOX_TLS}" || die "BOX_TLS must be caddy (this box's own) or nginx (the one this host runs)"
  valid_local_or_https_url "${BOX_THORNODE_RPC}" && valid_local_or_https_url "${BOX_THORNODE_LCD}" ||
    die "BOX_THORNODE_RPC and BOX_THORNODE_LCD must be http://127.0.0.1:PORT (this host) or https URLs"
  if [ "${BOX_THORNODE}" = box ]; then
    [ "${BOX_THORNODE_RPC}" = "${DEFAULT_THORNODE_RPC}" ] && [ -z "${BOX_THORNODE_CONTAINER}" ] && [ -z "${BOX_THORNODE_DATA}" ] ||
      die "BOX_THORNODE_RPC, BOX_THORNODE_CONTAINER and BOX_THORNODE_DATA describe an external THORNode (BOX_THORNODE=external)"
  else
    [ -z "${BOX_THORNODE_CONTAINER}" ] || valid_container "${BOX_THORNODE_CONTAINER}" || die "BOX_THORNODE_CONTAINER is not a Docker container name"
    [ -z "${BOX_THORNODE_DATA}" ] || valid_path "${BOX_THORNODE_DATA}" || die "BOX_THORNODE_DATA must be an absolute path"
    [ -z "${BOX_THORNODE_DATA}" ] || [ "${BOX_THORNODE_DATA}" != "${BOX_DATA}" ] || die "BOX_THORNODE_DATA must not be BOX_DATA (uninstall --purge deletes BOX_DATA, never an external THORNode's data)"
  fi
  valid_user "${BOX_NGINX_USER}" || die "BOX_NGINX_USER is not an account name"
  valid_path "${BOX_DATA}" || die "BOX_DATA must be an absolute path of letters, digits, dots, dashes and slashes"
  valid_chain_id "${BOX_CHAIN_ID}" || die "BOX_CHAIN_ID is not a chain id"
  valid_history "${BOX_HISTORY}" || die "BOX_HISTORY must be since-start or window"
  valid_index "${BOX_INDEX_EVENTS}" || die "BOX_INDEX_EVENTS must be minimal or all"
  valid_count "${BOX_STATE_KEEP_RECENT}" && [ "${BOX_STATE_KEEP_RECENT}" -ge 1200 ] || die "BOX_STATE_KEEP_RECENT must be at least 1200 heights"
  for value in "${BOX_DISK_LOW_GIB}" "${BOX_DISK_CRITICAL_GIB}" "${BOX_DISK_STOP_GIB}" "${BOX_DISK_WARN_DAYS}" "${BOX_DISK_WARN_HYSTERESIS_DAYS}"; do valid_count "${value}" || die "the BOX_DISK_* settings must be whole numbers"; done
  [ "${BOX_DISK_STOP_GIB}" -lt "${BOX_DISK_CRITICAL_GIB}" ] && [ "${BOX_DISK_CRITICAL_GIB}" -lt "${BOX_DISK_LOW_GIB}" ] || die "BOX_DISK_STOP_GIB < BOX_DISK_CRITICAL_GIB < BOX_DISK_LOW_GIB is required"
  [ -z "${BOX_ALERT_WEBHOOK}" ] || valid_url "${BOX_ALERT_WEBHOOK}" || die "BOX_ALERT_WEBHOOK must be an https URL"
}

# .env (compose and the disk guard), mode 0600: what resolve_settings made of this run.
render_env() {
  local gid="$1" ram cpus sync_servers resync_servers
  ram="$(probe_ram_gib)"
  cpus="$(probe_cpus)"
  # The light client's RPC servers (docker-compose.yml), kept as the operator set them: a run that dropped them changed
  # THORNode's settings and restarted it (2026-12-15). Empty, compose's defaults apply.
  sync_servers="$(setting BOX_STATE_SYNC_RPC_SERVERS '')"
  resync_servers="$(setting BOX_RESYNC_RPC_SERVERS '')"
  for value in "${sync_servers}" "${resync_servers}"; do
    [ -z "${value}" ] || valid_rpc_servers "${value}" || die "BOX_STATE_SYNC_RPC_SERVERS and BOX_RESYNC_RPC_SERVERS must be comma-separated http(s) URLs"
  done
  ( umask 077
    {
      printf 'BOX_DOMAIN=%s\nBOX_DATA=%s\nBOX_CHAIN_ID=%s\nREDACTED_API_GID=%s\n' "${BOX_DOMAIN}" "${BOX_DATA}" "${BOX_CHAIN_ID}" "${gid}"
      printf 'BOX_HISTORY=%s\nBOX_MIN_RETAIN_BLOCKS=%s\nBOX_STATE_KEEP_RECENT=%s\nBOX_INDEX_EVENTS=%s\n' \
        "${BOX_HISTORY}" "$(history_blocks "${BOX_HISTORY}")" "${BOX_STATE_KEEP_RECENT}" "${BOX_INDEX_EVENTS}"
      printf 'BOX_THORNODE_MEMORY=%s\nBOX_THORNODE_CPUS=%s\n' "$(setting BOX_THORNODE_MEMORY "$(thornode_memory "${ram}")")" "$(setting BOX_THORNODE_CPUS "$(thornode_cpus "${cpus}")")"
      printf 'BOX_DISK_LOW_GIB=%s\nBOX_DISK_CRITICAL_GIB=%s\nBOX_DISK_STOP_GIB=%s\nBOX_DISK_WARN_DAYS=%s\nBOX_DISK_WARN_HYSTERESIS_DAYS=%s\nBOX_ALERT_WEBHOOK=%s\n' \
        "${BOX_DISK_LOW_GIB}" "${BOX_DISK_CRITICAL_GIB}" "${BOX_DISK_STOP_GIB}" "${BOX_DISK_WARN_DAYS}" "${BOX_DISK_WARN_HYSTERESIS_DAYS}" "${BOX_ALERT_WEBHOOK}"
      printf 'BOX_RESYNC_DAYS=%s\nBOX_RESYNC_FREE_GIB=%s\nBOX_RESYNC_RAM_GIB=%s\nBOX_RESYNC_PEAK_GIB=%s\n' "${BOX_RESYNC_DAYS}" "${BOX_RESYNC_FREE_GIB}" "${BOX_RESYNC_RAM_GIB}" "${BOX_RESYNC_PEAK_GIB}"
      printf 'BOX_THORNODE=%s\nBOX_TLS=%s\nBOX_THORNODE_RPC=%s\nBOX_THORNODE_LCD=%s\nBOX_THORNODE_CONTAINER=%s\nBOX_THORNODE_DATA=%s\nBOX_NGINX_USER=%s\n' \
        "${BOX_THORNODE}" "${BOX_TLS}" "${BOX_THORNODE_RPC}" "${BOX_THORNODE_LCD}" "${BOX_THORNODE_CONTAINER}" "${BOX_THORNODE_DATA}" "${BOX_NGINX_USER}"
      printf 'BOX_THORNODE_RPC_OWN=%s\n' "${BOX_THORNODE_RPC_OWN}"
      printf 'BOX_STATE_SYNC_RPC_SERVERS=%s\nBOX_RESYNC_RPC_SERVERS=%s\n' "${sync_servers}" "${resync_servers}"
    } > "${BOX_HOME}/.env.new"
  )
  mv "${BOX_HOME}/.env.new" "${BOX_HOME}/.env"
}

# hops.env, the node's settings, from hops.env.template and the answers, mode 0600 (systemd reads it as root). A file that exists
# is kept (an edit of yours; BOX_REPLACE_SETTINGS=1 renders it again). An answer left empty keeps its placeholder, which the
# node refuses at start until it is filled.
render_hops_env() {
  local out="${HOPS_ENV}" proxy="${BOX_PROXY:-<STRICT_PROXY_ADDRESS>}" operator="${BOX_OPERATOR:-<OPERATOR_ADDRESS>}" snapshot_key="${BOX_OZONE_SNAPSHOT_KEY:-<OZONE_SNAPSHOT_KEY>}"
  local rpc="${BOX_THORNODE_RPC:-$(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")}"
  if [ -f "${out}" ] && [ "${BOX_REPLACE_SETTINGS:-0}" != 1 ]; then
    say "${out} exists and is kept (BOX_REPLACE_SETTINGS=1 renders it again from your answers)"
    return 0
  fi
  ( umask 077
    sed -e "s|<CHAIN_ID>|$(sed_value "${BOX_CHAIN_ID}")|" -e "s|<STRICT_PROXY_ADDRESS>|$(sed_value "${proxy}")|" -e "s|<OPERATOR_ADDRESS>|$(sed_value "${operator}")|" \
      -e "s|<THORNODE_RPC>|$(sed_value "${rpc}")|g" \
      -e "s|<ROLES>|$(sed_value "${BOX_ROLES}")|" -e "s|<DOMAIN>|$(sed_value "${BOX_DOMAIN}")|" -e "s|<INDEPENDENT_VERIFIER>|command:$(sed_value "${BOX_INDEPENDENT_VERIFIER}")|" \
      -e "s|<APP_ORIGINS>|$(sed_value "${BOX_APP_ORIGINS:-*}")|" -e "s|<OZONE_URL>|$(sed_value "${BOX_OZONE_URL}")|" -e "s|<OZONE_SNAPSHOT_URL>|$(sed_value "${BOX_OZONE_SNAPSHOT_URL}")|" \
      -e "s|<OZONE_SNAPSHOT_KEY>|$(sed_value "${snapshot_key}")|" "${box_dir}/hops.env.template" > "${out}.new"
    if [ -n "${BOX_AGGREGATOR:-}" ]; then
      printf '\n# The aggregate role: WP-F'"'"'s gated release prover and the aggregation verifiers'"'"' set it was built for.\nHOPS_AGGREGATOR=command:%s\n' "${BOX_AGGREGATOR}" >> "${out}.new"
      if [ -n "${BOX_AGGREGATOR_SET_DIGEST:-}" ]; then printf 'HOPS_AGGREGATOR_SET_DIGEST=%s\n' "${BOX_AGGREGATOR_SET_DIGEST}" >> "${out}.new"; fi
    fi
  )
  mv "${out}.new" "${out}"
}

# A value for sed's replacement, its special characters (\\, & and the | delimiter) escaped.
sed_value() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }

# The placeholders hops.env still holds, by name.
open_placeholders() { { grep -o '<[A-Z0-9_]*>' "${HOPS_ENV}" 2> /dev/null | sort -u | tr '\n' ' '; } || true; }

# --- the server -----------------------------------------------------------------------------------------------------------------------------------
apt_get() {
  local attempt=1
  until apt-get -o DPkg::Lock::Timeout=600 "$@"; do
    attempt=$((attempt + 1))
    [ "${attempt}" -le 10 ] || die "apt-get $* failed ten times"
    warn "apt-get $* failed; trying again in 15 seconds (${attempt} of 10)"
    sleep 15
  done
}

# systemd's NTP client, on by default on Ubuntu 24.04; a host with its own (chrony) reports synchronized and stays as it is.
enable_time_sync() {
  probe_time_sync && return 0
  if command -v timedatectl > /dev/null 2>&1 && timedatectl set-ntp true > /dev/null 2>&1; then
    say "NTP time synchronization turned on (timedatectl)"
  else
    warn "could not turn on NTP time synchronization: the node needs a clock within 2 minutes of the chain's (docs/OPERATOR-GUIDE-STRICT.md, Requirements)"
  fi
}

install_packages() {
  export DEBIAN_FRONTEND=noninteractive
  apt_get update -qq
  if needs_docker; then
    say "installing packages (Docker, jq, acl and the tools the scripts use)"
    apt_get install -y -qq ca-certificates curl jq acl openssl xz-utils pigz docker.io docker-compose-v2
    systemctl enable --now docker
    say "installed: $(docker --version 2> /dev/null || echo 'docker (no version)'), $(docker compose version 2> /dev/null || echo 'compose (no version)')"
    docker info > /dev/null 2>&1 || die "Docker does not answer (docker info fails); BOX_SKIP_PACKAGES=1 uses a Docker you installed yourself"
  else
    # Neither THORNode nor Caddy is this box's: no Docker of its own (the host's, if any, stays as it is).
    say "installing packages (jq, acl and the tools the scripts use; no Docker: THORNode and TLS are this host's own)"
    apt_get install -y -qq ca-certificates curl jq acl openssl xz-utils
  fi
}

# The group of the node's socket and the account of its service; prints the group's id (Caddy joins it) and nothing else.
# With BOX_TLS=nginx, nginx's worker account joins the group too (it connects to the socket; a reload of nginx picks it up).
ensure_accounts() {
  getent group "${API_GROUP}" > /dev/null || groupadd --system "${API_GROUP}" >&2 || die "the group ${API_GROUP} could not be made"
  getent passwd "${NODE_USER}" > /dev/null ||
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "${NODE_USER}" >&2 || die "the account ${NODE_USER} could not be made"
  if ! box_caddy; then
    local nginx_user
    nginx_user="$(setting BOX_NGINX_USER www-data)"
    if ! getent passwd "${nginx_user}" > /dev/null; then
      warn "the nginx account ${nginx_user} does not exist (BOX_NGINX_USER): add nginx's worker account to the group ${API_GROUP} yourself"
    elif ! id -nG "${nginx_user}" | tr ' ' '\n' | grep -qx "${API_GROUP}"; then
      usermod -aG "${API_GROUP}" "${nginx_user}" >&2 || die "${nginx_user} could not join the group ${API_GROUP}"
      say "${nginx_user} (nginx's worker account) joined the group ${API_GROUP}; nginx picks it up at its next reload" >&2
    fi
  fi
  local gid
  gid="$(getent group "${API_GROUP}" | cut -d: -f3)"
  [[ "${gid}" =~ ^[0-9]+$ ]] || die "the group ${API_GROUP} has no numeric id"
  printf '%s\n' "${gid}"
}

prepare_directories() {
  install -d -m 0755 -o root -g root "${BOX_HOME}" "${BOX_HOME}/bin" "${RELEASES_DIR}" "${BOX_DATA}"
  if box_thornode; then install -d -m 0755 -o root -g root "${BOX_DATA}/thornode"; fi
  # Caddy's certificates and their keys, and the node's keys and settings: root's alone.
  if box_caddy; then install -d -m 0700 -o root -g root "${BOX_DATA}/caddy" "${BOX_DATA}/caddy/data" "${BOX_DATA}/caddy/config"; fi
  install -d -m 0700 -o root -g root "${KEYS_DIR}"
  ensure_ozone_key || die "the keys directory ${KEYS_DIR} takes no files"
}

# systemd 257 refuses to start a unit at CREDENTIALS (EPROTO) when a LoadCredential= file is missing, the unit's empty SetCredential=
# default notwithstanding (node1, 2.11.2026): ozone-api.key is the one optional credential of redacted-hops.service. An empty file is
# what the node reads as "no key" (it screens on Ozone's network snapshot then), so one is made when there is none; a key in place, or a
# link to one, is never touched. No keys directory, nothing to do (the node has no keys to start with either).
ensure_ozone_key() {
  local key="${KEYS_DIR}/ozone-api.key"
  [ -d "${KEYS_DIR}" ] || return 0
  if [ -e "${key}" ] || [ -L "${key}" ]; then return 0; fi
  if ! install -m 0400 -o root -g root /dev/null "${key}"; then
    warn "${key} could not be made: on systemd 257 and later the node does not start without it (an empty file, root, 0400)"
    return 1
  fi
  say "${key} is empty (no Ozone API key: the node screens on Ozone's network snapshot); put a key in it (root, 0400) for Ozone's online API" >&2
}

# place MODE SOURCE DESTINATION: a copy that exists and differs (an edit of yours, or an older package's) is kept and said so,
# never silently replaced; BOX_REPLACE_FILES=1 (and `upgrade`) replaces it.
place() {
  local mode="$1" source="$2" destination="$3"
  if [ -e "${destination}" ] && ! cmp -s "${source}" "${destination}" && [ "${BOX_REPLACE_FILES:-0}" != 1 ]; then
    warn "${destination} differs from ${source##*/} of this package and is kept (BOX_REPLACE_FILES=1 replaces it)"
    return 0
  fi
  install -m "${mode}" -o root -g root "${source}" "${destination}"
}

copy_files() {
  if needs_docker; then place 0644 "${box_dir}/docker-compose.yml" "${BOX_HOME}/docker-compose.yml"; fi
  if box_caddy; then
    place 0644 "${box_dir}/Caddyfile" "${BOX_HOME}/Caddyfile"
    place 0644 "${package_dir}/packaging/hops.caddy" "${BOX_HOME}/hops.caddy"
  else
    place 0644 "${box_dir}/nginx-hops.conf" "${BOX_HOME}/nginx-hops.conf"
  fi
  if box_thornode; then place 0755 "${box_dir}/thornode-start.sh" "${BOX_HOME}/thornode-start.sh"; fi
  place 0755 "${box_dir}/disk-guard.sh" "${BOX_HOME}/disk-guard.sh"
  # The rolling resync is this box's own THORNode's: an external one is its operator's to resync (rolling-resync.sh refuses it).
  if box_thornode; then place 0755 "${box_dir}/rolling-resync.sh" "${BOX_HOME}/rolling-resync.sh"; fi
  if box_thornode; then place 0755 "${box_dir}/snapshot.sh" "${BOX_HOME}/snapshot.sh"; fi
  place 0644 "${package_dir}/packaging/redacted-hops.service" "${UNIT_DIR}/redacted-hops.service"
  place 0644 "${package_dir}/packaging/redacted-hops.socket" "${UNIT_DIR}/redacted-hops.socket"
  place 0644 "${box_dir}/redacted-hops-diskguard.service" "${UNIT_DIR}/redacted-hops-diskguard.service"
  place 0644 "${box_dir}/redacted-hops-diskguard.timer" "${UNIT_DIR}/redacted-hops-diskguard.timer"
  if box_thornode; then
    place 0644 "${box_dir}/redacted-hops-resync.service" "${UNIT_DIR}/redacted-hops-resync.service"
    place 0644 "${box_dir}/redacted-hops-resync.timer" "${UNIT_DIR}/redacted-hops-resync.timer"
  fi
  # The aggregate role's prover takes about 16 GiB more than the node's own 2 GiB.
  if grep -q '^HOPS_AGGREGATOR=' "${HOPS_ENV}" 2> /dev/null; then
    install -d -m 0755 "${UNIT_DIR}/redacted-hops.service.d"
    printf '[Service]\n# The aggregate role (WP-F'"'"'s prover, N = 1 batches): about 16 GiB more than the node itself.\nMemoryMax=20G\n' > "${UNIT_DIR}/redacted-hops.service.d/aggregate.conf"
  fi
}

# The Node.js install-linux.sh pins, for the one step that needs a Node.js before a release has its own: staging.
pinned_value() { sed -n -E "s/^$1=([^[:space:]]+)\$/\\1/p" "${package_dir}/packaging/install-linux.sh"; }
staging_node() {
  local directory="$1" version sha256 archive
  version="$(pinned_value node_version)"
  sha256="$(pinned_value node_sha256)"
  [[ "${version}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "${sha256}" =~ ^[0-9a-f]{64}$ ]] || die "packaging/install-linux.sh does not name the Node.js it pins"
  archive="${directory}/node.tar.xz"
  curl --fail --show-error --silent --proto '=https' --tlsv1.2 "https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz" -o "${archive}" ||
    die "the Node.js ${version} archive could not be downloaded"
  printf '%s  %s\n' "${sha256}" "${archive}" | sha256sum --check --status || die "the Node.js ${version} archive is not the one pinned (SHA-256 differs); nothing was unpacked"
  mkdir "${directory}/node"
  tar --no-same-owner -xJf "${archive}" --strip-components=1 -C "${directory}/node" || die "the Node.js ${version} archive could not be unpacked"
  printf '%s\n' "${directory}/node/bin/node"
}
release_install() { "$1/hops-install-linux.sh"; }

# Stages this package's node release as RELEASES_DIR/<id> and installs it (its own Node.js, its dependencies, its checks);
# prints the release's directory.
stage_release() {
  local id="${BOX_RELEASE_ID:-$(date -u +%Y%m%d-%H%M%S)}" target scratch node
  [[ "${id}" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || die "BOX_RELEASE_ID is not a release name"
  target="${RELEASES_DIR}/${id}"
  [ ! -e "${target}" ] || die "${target} exists: a release is never overwritten (BOX_RELEASE_ID names another)"
  scratch="$(mktemp -d)"
  node="$(staging_node "${scratch}")"
  "${node}" "${package_dir}/packaging/hops-release.cjs" "${package_dir}" "${target}" >&2
  rm -rf "${scratch}"
  say "installing the node release ${id} (its pinned Node.js, its dependencies, its checks)" >&2
  release_install "${target}" >&2
  printf '%s\n' "${target}"
}

# The node's own check of a release and the settings (hops-bootstrap.cjs --check), as the service would read them.
bootstrap_check() {
  local release="$1"
  # A clean environment: nothing of root's shell reaches the check, only hops.env (as systemd's EnvironmentFile= gives it).
  env -i PATH=/usr/bin:/bin bash -c 'set -a; . "$1"; set +a; exec "$2/runtime/bin/node" "$2/hops-bootstrap.cjs" --check' bootstrap-check "${HOPS_ENV}" "${release}"
}

# `current` names the release in service; `previous` the one before (rollback). Switched atomically.
switch_current() {
  local target="$1" now
  now="$(readlink "${BOX_HOME}/current" 2> /dev/null || true)"
  if [ -n "${now}" ] && [ "${now}" != "${target}" ]; then printf '%s\n' "${now}" > "${BOX_HOME}/previous"; fi
  ln -sfn "${target}" "${BOX_HOME}/current.new"
  # One rename, never through the old link into its directory: GNU mv -T (the server), BSD mv -h (a developer's machine).
  if mv --version > /dev/null 2>&1; then mv -T "${BOX_HOME}/current.new" "${BOX_HOME}/current"; else mv -h "${BOX_HOME}/current.new" "${BOX_HOME}/current"; fi
}

service_active() { systemctl is-active --quiet redacted-hops.service 2> /dev/null; }

dns_note() {
  local addresses proxy="the TLS proxy"
  box_caddy && proxy=Caddy
  addresses="$({ getent ahostsv4 "$1" 2> /dev/null | awk '{ print $1 }' | sort -u | tr '\n' ' ' | sed 's/ $//'; } || true)"
  if [ -n "${addresses}" ]; then say "${1} points at ${addresses}: make sure that is this server, or ${proxy} cannot get its certificate"
  else warn "${1} does not resolve yet: point it at this server before ${proxy} needs its certificate (Caddy retries)"; fi
}

# --- the commands ---------------------------------------------------------------------------------------------------------------------------------
cmd_check() {
  say "checking this server"
  check_host "${BOX_DATA:-$(env_value BOX_DATA)}" || { say "${failures} check(s) failed"; return 1; }
  say "this server meets the minimums"
}

cmd_install() {
  resolve_settings
  say "checking this server"
  check_host "${BOX_DATA}" || die "${failures} check(s) failed; nothing was changed"

  ask BOX_DOMAIN "the domain of the node, a name that points at this server" valid_domain
  ask BOX_OPERATOR "your operator address (thor1..., the account that registers the node and holds its bond)" valid_account optional
  ask BOX_PROXY "the Strict proxy's address from the deployment record" valid_contract optional
  # Any origin by default: the node's routes are public and carry no cookies or credentials. An operator may restrict them to a list of https origins.
  BOX_APP_ORIGINS="${BOX_APP_ORIGINS:-*}"
  valid_origins "${BOX_APP_ORIGINS}" || die "BOX_APP_ORIGINS must be * (any origin, the default) or a comma-separated list of https origins"
  BOX_ROLES="${BOX_ROLES:-relay,attest,watch,blob}"
  valid_roles "${BOX_ROLES}" || die "BOX_ROLES is not a list of roles (relay, attest, watch, blob, aggregate, watchtower)"
  BOX_INDEPENDENT_VERIFIER="${BOX_INDEPENDENT_VERIFIER:-${DEFAULT_VERIFIER}}"
  valid_path "${BOX_INDEPENDENT_VERIFIER}" || die "BOX_INDEPENDENT_VERIFIER must be an absolute path"
  BOX_OZONE_URL="${BOX_OZONE_URL:-${DEFAULT_OZONE_URL}}"
  BOX_OZONE_SNAPSHOT_URL="${BOX_OZONE_SNAPSHOT_URL:-${DEFAULT_OZONE_SNAPSHOT_URL}}"
  valid_url "${BOX_OZONE_URL}" && valid_url "${BOX_OZONE_SNAPSHOT_URL}" || die "BOX_OZONE_URL and BOX_OZONE_SNAPSHOT_URL must be https URLs"
  BOX_OZONE_SNAPSHOT_KEY="${BOX_OZONE_SNAPSHOT_KEY:-${DEFAULT_OZONE_SNAPSHOT_KEY}}"
  valid_ozone_key "${BOX_OZONE_SNAPSHOT_KEY}" || die "BOX_OZONE_SNAPSHOT_KEY must be ed25519:<base64 of 32 bytes>"
  if [ -n "${BOX_AGGREGATOR:-}" ]; then
    valid_path "${BOX_AGGREGATOR}" || die "BOX_AGGREGATOR must be an absolute path"
    [[ ",${BOX_ROLES}," == *,aggregate,* ]] || BOX_ROLES="${BOX_ROLES},aggregate"
    [ -z "${BOX_AGGREGATOR_SET_DIGEST:-}" ] || valid_digest "${BOX_AGGREGATOR_SET_DIGEST}" || die "BOX_AGGREGATOR_SET_DIGEST must be 64 hex characters"
  fi

  if [ "${BOX_SKIP_PACKAGES:-0}" != 1 ]; then install_packages; fi
  enable_time_sync
  local gid release
  gid="$(ensure_accounts)"
  prepare_directories
  render_env "${gid}"
  render_hops_env
  copy_files
  if [ -L "${BOX_HOME}/current" ] && [ "${BOX_STAGE:-0}" != 1 ]; then
    say "the node release $(readlink "${BOX_HOME}/current") is in place (upgrade stages a newer one)"
  else
    release="$(stage_release)"
    switch_current "${release}"
  fi
  systemctl daemon-reload
  systemctl enable --now redacted-hops-diskguard.timer
  # The rolling resync's timer (rolling-resync.sh: due every BOX_RESYNC_DAYS; an external THORNode has none). POST-REVIEW2-FIX node
  # (review 2, install.sh:679): on with BOX_RESYNC_DAYS=0 too: its daily run then resyncs nothing, but removes a second THORNode a
  # resync left over (before, the timer was off at 0, and a leftover was removed by no run while it filled the disk).
  if box_thornode; then systemctl enable --now redacted-hops-resync.timer; else systemctl disable --now redacted-hops-resync.timer 2> /dev/null || true; fi
  dns_note "${BOX_DOMAIN}"

  if needs_docker; then
    say "checking the stack's settings and pulling the images$(box_thornode && echo " (THORNode's is large)")"
    compose config --quiet
    if box_thornode && box_caddy; then compose pull --quiet; elif box_thornode; then compose pull --quiet thornode; else compose pull --quiet caddy; fi
  fi
  if box_thornode; then
    say "starting THORNode (its own state sync: hours; see install.sh status)"
    compose up -d thornode
  else
    say "THORNode is external: the node reads $(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}"); nothing of it is started here"
  fi
  if box_caddy; then
    compose run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
    say "starting Caddy"
    # Caddy reads its files once: a new container whenever they or its domain changed (recorded as a checksum, for root alone).
    local applied="" now
    now="$(cat "${BOX_HOME}/Caddyfile" "${BOX_HOME}/hops.caddy" "${BOX_HOME}/.env" | cksum)"
    [ -f "${BOX_HOME}/.caddy-applied" ] && applied="$(cat "${BOX_HOME}/.caddy-applied")"
    if [ "${applied}" != "${now}" ]; then compose up -d --force-recreate caddy; else compose up -d caddy; fi
    ( umask 077; printf '%s\n' "${now}" > "${BOX_HOME}/.caddy-applied" )
  fi
  print_next_steps
}

print_next_steps() {
  local open thornode_step nginx_step=""
  open="$(open_placeholders)"
  if box_thornode; then
    thornode_step="THORNode syncs (its own state sync, about 11 hours on the measured server). Faster, and the way when the state sync
     finds no peer: THORNode from the daily snapshot:                                         sudo ${box_dir}/install.sh snapshot
     Watch it:   sudo ${box_dir}/install.sh status"
  else
    thornode_step="Your THORNode ($(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")) must be in sync, keep its transaction index and take requests of ${RPC_MIN_BODY_BYTES} bytes (max_body_bytes):   sudo ${box_dir}/install.sh status"
  fi
  if ! box_caddy; then
    nginx_step="
     nginx: include ${BOX_HOME}/nginx-hops.conf in the HTTPS server block of ${BOX_DOMAIN}, then nginx -t and reload it (the
     reload also gives its workers the group ${API_GROUP})."
  fi
  cat <<EOF

The box is set up. What is left for you (docs/OPERATOR-GUIDE-STRICT.md walks through it):

  1. ${thornode_step}${nginx_step}
  2. The independent verifier, WP-B's hops-verify2 of the release (this package pins its SHA-256), as ${BOX_INDEPENDENT_VERIFIER:-${DEFAULT_VERIFIER}}:
         sudo ${box_dir}/install.sh verifier /path/to/hops-verify2
  3. Keys. Here, the relayer account (gas and sponsorship only; fund it with a little RUNE):  sudo ${box_dir}/install.sh keys
     On your offline machine: the operator key and the attestation key (hops-cli keygen), the registration (hops-cli register),
     submitted from your operator account with the bond. Then bring the attestation key here:
         sudo ${box_dir}/install.sh attest-key /path/to/hops-attest.key
  4. Once the operator and the proxy are in ${HOPS_ENV} and the relayer account holds a little RUNE, the relayer account names the
     node back (node.set_operator, signed here from its key, sent through this box's THORNode; --dry-run first shows what it sends):
         sudo ${box_dir}/install.sh link --dry-run && sudo ${box_dir}/install.sh link
  5. Your payout, once, as soon as the registration landed: rewards and the bond go to an address your cold key sets, so the chain key alone gets nothing.
     Here, read op_nonce:  sudo ${box_dir}/install.sh payout
     On your offline machine: hops-cli set-payout <address> (it can only be signed after the registration); any account may submit it. The address that sets
     one can never register again.
  6. Start the node once THORNode is in sync:                                                  sudo ${box_dir}/install.sh start
EOF
  if [ -n "${open}" ]; then printf '\n  Still to fill in %s: %s\n' "${HOPS_ENV}" "${open}"; fi
}

cmd_keys() {
  [ "$(probe_uid)" = 0 ] || die "run as root"
  [ -x "${BOX_HOME}/current/hops-cli" ] || die "no node release is installed yet: run install.sh first"
  install -d -m 0700 -o root -g root "${KEYS_DIR}"
  if [ -f "${KEYS_DIR}/relayer.key" ]; then
    say "the relayer account's key exists already: $("${BOX_HOME}/current/hops-cli" address --key "${KEYS_DIR}/relayer.key")"
  else
    local address
    address="$("${BOX_HOME}/current/hops-cli" keygen --kind chain --out "${KEYS_DIR}/relayer.key")"
    chmod 0400 "${KEYS_DIR}/relayer.key"
    say "the relayer account's key is ${KEYS_DIR}/relayer.key (root, 0400; it never leaves this box): ${address}"
    say "name it in your registration (hops-cli register --relayers ${address}) and send it a little RUNE"
  fi
  if [ -f "${KEYS_DIR}/hops-attest.key" ]; then
    say "attestation key (attest_vk): $("${BOX_HOME}/current/hops-cli" pubkey --kind attest --key "${KEYS_DIR}/hops-attest.key")"
  else
    say "no attestation key yet: make it on your offline machine with the operator key, then: install.sh attest-key FILE"
  fi
}

cmd_attest_key() {
  local file="${1:-}" vk stamp
  [ "$(probe_uid)" = 0 ] || die "run as root"
  [ -n "${file}" ] && [ -f "${file}" ] && [ ! -L "${file}" ] || die "give the attestation key file: install.sh attest-key /path/to/hops-attest.key"
  [ -x "${BOX_HOME}/current/hops-cli" ] || die "no node release is installed yet: run install.sh first"
  install -d -m 0700 -o root -g root "${KEYS_DIR}"
  install -m 0400 -o root -g root "${file}" "${KEYS_DIR}/hops-attest.key.new"
  vk="$("${BOX_HOME}/current/hops-cli" pubkey --kind attest --key "${KEYS_DIR}/hops-attest.key.new")" || { rm -f "${KEYS_DIR}/hops-attest.key.new"; die "${file} is no attestation key file (SLH-DSA-SHA2-128s seeds, 96 hex characters)"; }
  if [ -f "${KEYS_DIR}/hops-attest.key" ]; then
    stamp="$(date -u +%Y%m%d-%H%M%S)"
    mv "${KEYS_DIR}/hops-attest.key" "${KEYS_DIR}/hops-attest.key.retired-${stamp}"
    say "the key before is kept as ${KEYS_DIR}/hops-attest.key.retired-${stamp} (its roots die with the rotation, errata E-30; shred it when you are sure)"
  fi
  mv "${KEYS_DIR}/hops-attest.key.new" "${KEYS_DIR}/hops-attest.key"
  say "attestation key installed: attest_vk ${vk}"
  say "delete the copy you brought (${file}) once you have checked that this attest_vk is the one your registration or update carries"
  if service_active; then
    say "restarting the node with the new key"
    systemctl restart redacted-hops.service
  fi
}

# --- the link (spec §8.1): the node's registration names the relayer account, the relayer account names the node back --------------------------
# node.set_operator from relayer.key, signed by the release's hops-cli on this box and sent through this box's THORNode RPC (hops.env's
# REDACTED_RPC): the key stays in its file, no keyring is made, nothing runs inside the THORNode container. hops-cli reads the node first
# (a registered node must name this relayer account; an existing link is not sent again) and again afterwards (the link must show).
cmd_link() {
  local dry="" operator proxy chain_id rpc gas prefix
  case "${1:-}" in
    "") ;;
    --dry-run) dry=--dry-run ;;
    *) die "link takes --dry-run or nothing" ;;
  esac
  [ "$(probe_uid)" = 0 ] || die "run as root"
  [ -x "${BOX_HOME}/current/hops-cli" ] || die "no node release is installed yet: run install.sh first"
  [ -f "${KEYS_DIR}/relayer.key" ] || die "no relayer account key in ${KEYS_DIR} yet (install.sh keys)"
  operator="$(hops_env_value HOPS_NODE_OPERATOR)"
  proxy="$(hops_env_value REDACTED_PROXY)"
  chain_id="$(hops_env_value REDACTED_CHAIN_ID)"
  rpc="$(hops_env_value REDACTED_RPC)"
  gas="$(hops_env_value REDACTED_RELAYER_GAS_PRICE)"
  prefix="$(hops_env_value PREFIX)"
  valid_account "${operator}" || die "HOPS_NODE_OPERATOR in ${HOPS_ENV} is no operator address yet (${operator:-empty}): fill it in first"
  valid_contract "${proxy}" || die "REDACTED_PROXY in ${HOPS_ENV} is no proxy address yet (${proxy:-empty}): fill it in first"
  valid_chain_id "${chain_id}" || die "REDACTED_CHAIN_ID in ${HOPS_ENV} is not a chain id (${chain_id:-empty})"
  valid_local_or_https_url "${rpc}" || die "REDACTED_RPC in ${HOPS_ENV} must be this host's THORNode (http://127.0.0.1:<port>) or https (${rpc:-empty})"
  say "relayer account $("${BOX_HOME}/current/hops-cli" address --key "${KEYS_DIR}/relayer.key" --prefix "${prefix:-thor}") names the node ${operator} (proxy ${proxy}, ${chain_id}, through ${rpc})"
  "${BOX_HOME}/current/hops-cli" link --key "${KEYS_DIR}/relayer.key" --operator "${operator}" --proxy "${proxy}" --chain-id "${chain_id}" \
    --rpc "${rpc}" --gas-price "${gas:-0rune}" --prefix "${prefix:-thor}" ${dry:+"${dry}"}
}

# --- the payout (errata E-79): op_nonce, read first, then the payout read after it, through the release's hops-cli and this box's THORNode. Nothing is signed or sent ----
cmd_payout() {
  local operator proxy rpc
  [ "$(probe_uid)" = 0 ] || die "run as root"
  [ -x "${BOX_HOME}/current/hops-cli" ] || die "no node release is installed yet: run install.sh first"
  operator="$(hops_env_value HOPS_NODE_OPERATOR)"
  proxy="$(hops_env_value REDACTED_PROXY)"
  rpc="$(hops_env_value REDACTED_RPC)"
  valid_account "${operator}" || die "HOPS_NODE_OPERATOR in ${HOPS_ENV} is no operator address yet (${operator:-empty}): fill it in first"
  valid_contract "${proxy}" || die "REDACTED_PROXY in ${HOPS_ENV} is no proxy address yet (${proxy:-empty}): fill it in first"
  valid_local_or_https_url "${rpc}" || die "REDACTED_RPC in ${HOPS_ENV} must be this host's THORNode (http://127.0.0.1:<port>) or https (${rpc:-empty})"
  "${BOX_HOME}/current/hops-cli" payout --operator "${operator}" --proxy "${proxy}" --rpc "${rpc}"
}

# --- the independent verifier (WP-B's hops-verify2, spec 12 R11, errata E-44) -----------------------------------------------------------------
# This package's pin (packaging/independent-verifier.json: SHA-256 and size per platform, the keys and their set digest), the
# server's platform, and the path the node's settings name. The node's bootstrap checks the release's copy of the pin at every start.
verifier_pin() { printf '%s\n' "${package_dir}/packaging/independent-verifier.json"; }
box_platform() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) echo linux-x64 ;;
    Darwin-arm64) echo darwin-arm64 ;;
    *) echo "$(uname -s)-$(uname -m)" ;;
  esac
}
verifier_target() {
  local named
  named="$({ sed -n 's/^HOPS_INDEPENDENT_VERIFIER=command://p' "${HOPS_ENV}" 2> /dev/null | tail -n 1; } || true)"
  printf '%s\n' "${BOX_INDEPENDENT_VERIFIER:-${named:-${DEFAULT_VERIFIER}}}"
}
file_sha256() { if command -v sha256sum > /dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
# The pinned SHA-256 of this platform in a pin file (empty when the platform's value is not cut yet).
pinned_sha256() { jq -r --arg p "$(box_platform)" '.binaries[$p].sha256 // empty' "$1" 2> /dev/null || true; }

# A binary answers as the pin says: --info names its protocol, keys and set digest; a proof under a held key with an empty
# envelope is refused ({"valid":false}); garbage gets no answer (status 2, nothing on stdout). The environment is empty, as the
# node runs it (PATH only).
verifier_answers() {
  local binary="$1" pin="$2" info refused garbage code
  info="$(env -i PATH=/usr/bin:/bin "${binary}" --info 2> /dev/null)" || return 1
  [ "$(jq -r '.name' <<< "${info}")" = hops-verify2 ] && [ "$(jq -r '.protocol' <<< "${info}")" = 1 ] || return 1
  [ "$(jq -r '.set_digest' <<< "${info}")" = "$(jq -r '.set_digest' "${pin}")" ] || return 1
  [ "$(jq -c '.vk_ids' <<< "${info}")" = "$(jq -c '.vk_ids' "${pin}")" ] || return 1
  refused="$(printf '{"vk_id":257,"public_inputs":"","proof":"AQEBAAAAAA=="}\n' | env -i PATH=/usr/bin:/bin "${binary}" 2> /dev/null)" || return 1
  [ "${refused}" = '{"valid":false}' ] || return 1
  code=0
  garbage="$(printf 'garbage\n' | env -i PATH=/usr/bin:/bin "${binary}" 2> /dev/null)" || code=$?
  [ "${code}" = 2 ] && [ -z "${garbage}" ]
}

cmd_verifier() {
  local file="${1:-}" pin platform want_sha want_bytes sha bytes target current
  [ "$(probe_uid)" = 0 ] || die "run as root"
  [ -n "${file}" ] && [ -f "${file}" ] && [ ! -L "${file}" ] || die "give the verifier binary: install.sh verifier /path/to/hops-verify2"
  pin="$(verifier_pin)"
  platform="$(box_platform)"
  [ -f "${pin}" ] || die "this package carries no packaging/independent-verifier.json"
  want_sha="$(pinned_sha256 "${pin}")"
  want_bytes="$(jq -r --arg p "${platform}" '.binaries[$p].bytes // empty' "${pin}")"
  [ -n "${want_sha}" ] || die "this package pins no independent verifier for ${platform} yet (packaging/independent-verifier.json); a node release that does is needed"
  sha="$(file_sha256 "${file}")"
  bytes="$(wc -c < "${file}" | tr -d ' ')"
  [ "${sha}" = "${want_sha}" ] && [ "${bytes}" = "${want_bytes}" ] || die "${file} is not the release's hops-verify2 for ${platform}: SHA-256 ${sha}, this package pins ${want_sha} (${want_bytes} bytes)"
  target="$(verifier_target)"
  valid_path "${target}" || die "the independent verifier's path (${target}) must be an absolute path"
  install -d -m 0755 -o root -g root "$(dirname "${target}")"
  install -m 0755 -o root -g root "${file}" "${target}.new"
  if ! verifier_answers "${target}.new" "${pin}"; then
    rm -f "${target}.new"
    die "${file} has the pinned bytes but does not answer as hops-verify2 does on this server (--info, a refused proof, no answer to garbage); nothing was changed"
  fi
  mv -f "${target}.new" "${target}"
  say "independent verifier installed: ${target} (hops-verify2 for ${platform}, SHA-256 ${sha}, set_digest $(jq -r '.set_digest' "${pin}"))"
  current="$(pinned_sha256 "${BOX_HOME}/current/independent-verifier.json")"
  if [ ! -L "${BOX_HOME}/current" ]; then
    : # no node release yet: install.sh stages this package's, which pins this binary
  elif [ "${current}" != "${sha}" ]; then
    say "the node release in service pins another verifier${current:+ (${current})}: run install.sh upgrade with this package, whose release pins this one"
  elif service_active; then
    say "restarting the node with it"
    systemctl restart redacted-hops.service
  fi
}

# What the status says about the verifier: missing, the release's pin, or not.
verifier_state() {
  local target sha pinned
  target="$(verifier_target)"
  [ -f "${target}" ] || { printf '%s\n' "${target}: missing (install.sh verifier FILE)"; return; }
  sha="$(file_sha256 "${target}")"
  pinned="$(pinned_sha256 "${BOX_HOME}/current/independent-verifier.json")"
  if [ -n "${pinned}" ] && [ "${sha}" = "${pinned}" ]; then printf '%s\n' "${target}: the release's pinned hops-verify2 (${sha})"
  elif [ -z "${pinned}" ]; then printf '%s\n' "${target}: ${sha}; the node release in service pins none for $(box_platform)"
  else printf '%s\n' "${target}: ${sha}, NOT the release's pin ${pinned} (install.sh verifier FILE)"; fi
}

cmd_start() {
  [ "$(probe_uid)" = 0 ] || die "run as root"
  [ -L "${BOX_HOME}/current" ] || die "no node release is installed yet: run install.sh first"
  local missing="" status
  for key in relayer.key hops-attest.key; do [ -f "${KEYS_DIR}/${key}" ] || missing="${missing} ${key}"; done
  [ -z "${missing}" ] || die "missing in ${KEYS_DIR}:${missing} (install.sh keys, install.sh attest-key FILE)"
  [ -z "$(open_placeholders)" ] || die "${HOPS_ENV} still holds: $(open_placeholders)"
  ensure_ozone_key || die "the node would not start without ${KEYS_DIR}/ozone-api.key"
  bootstrap_check "${BOX_HOME}/current" || die "the node's own check refused the release or the settings (above)"
  status="$(thornode_rpc status || true)"
  if [ "$(printf '%s' "${status}" | jq -r '.result.sync_info.catching_up | tostring' 2> /dev/null)" != false ] && [ "${BOX_START_ANYWAY:-0}" != 1 ]; then
    die "THORNode is not in sync yet (install.sh status); the node would answer down until it is (BOX_START_ANYWAY=1 starts it anyway)"
  fi
  local body_rc=0
  if ! box_thornode && [ "${BOX_START_ANYWAY:-0}" != 1 ]; then probe_rpc_body || body_rc=$?; fi
  if [ "${body_rc}" = 2 ]; then
    die "the external THORNode ($(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")) is not this host's THORNode or one on a private network: no request of ${RPC_MIN_BODY_BYTES} bytes is sent to it, and the node reads its operator's own THORNode only; BOX_THORNODE_RPC_OWN=1 in ${BOX_HOME}/.env says that this name is your own (BOX_START_ANYWAY=1 starts it anyway)"
  fi
  if [ "${body_rc}" != 0 ]; then
    die "the external THORNode ($(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")) refuses a request of ${RPC_MIN_BODY_BYTES} bytes: set max_body_bytes = ${RPC_MIN_BODY_BYTES} or more in the [rpc] section of its config.toml and let any proxy in front of it take as much; the node would answer every private action BUSY (BOX_START_ANYWAY=1 starts it anyway)"
  fi
  systemctl daemon-reload
  systemctl enable --now redacted-hops.socket redacted-hops.service
  say "started; its health: sudo ${box_dir}/install.sh health   (public: https://$(env_value BOX_DOMAIN)/private-api/hops/v1/health)"
}

cmd_health() {
  local answer status
  answer="$(node_get health || true)"
  status="$(printf '%s' "${answer}" | jq -r '.status // empty' 2> /dev/null || true)"
  if [ -z "${status}" ]; then echo '{"status":"no answer"}'; return 3; fi
  printf '%s\n' "${answer}"
  case "${status}" in ok) return 0 ;; degraded) return 1 ;; *) return 2 ;; esac
}

cmd_status() {
  local status params latest earliest catching time evidence history container version
  say "the stack"
  if needs_docker; then
    if probe_docker; then compose ps 2> /dev/null || true; else echo "  Docker does not answer"; fi
  else
    container="$(setting BOX_THORNODE_CONTAINER '')"
    echo "  THORNode: external, $(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}")${container:+ (container ${container}: $(docker inspect --format '{{.State.Status}}' "${container}" 2> /dev/null || echo 'not found'))}; TLS: this host's nginx"
  fi
  status="$(thornode_rpc status || true)"
  if [ -n "${status}" ]; then
    latest="$(jq -r '.result.sync_info.latest_block_height' <<< "${status}")"
    earliest="$(jq -r '.result.sync_info.earliest_block_height' <<< "${status}")"
    catching="$(jq -r '.result.sync_info.catching_up' <<< "${status}")"
    time="$(jq -r '.result.sync_info.latest_block_time' <<< "${status}")"
    version="$(curl --silent --max-time 10 "$(setting BOX_THORNODE_LCD "${DEFAULT_THORNODE_LCD}")/thorchain/version" 2> /dev/null | jq -r '.current // empty' 2> /dev/null || true)"
    say "THORNode${version:+ ${version}}: height ${latest} (${time}), catching up: ${catching}, history from block ${earliest}"
    params="$(thornode_rpc consensus_params || true)"
    evidence="$(jq -r '.result.consensus_params.evidence.max_age_num_blocks // empty' <<< "${params}" 2> /dev/null || true)"
    history="$(env_value BOX_HISTORY)"
    if box_thornode; then
      say "history kept: ${history:-since-start} (min-retain-blocks $(env_value BOX_MIN_RETAIN_BLOCKS); the chain's evidence age ${evidence:-unknown} blocks is a floor), app state $(env_value BOX_STATE_KEEP_RECENT) heights, index $(env_value BOX_INDEX_EVENTS)"
    else
      say "history kept: the external THORNode's own (its operator's pruning and index settings; the node needs at least the window of ${WINDOW_BLOCKS} blocks, where the own-funds index continues older accounts from its checkpoints, app state of 1,200 heights or more, and a transaction index with the minimal list of the operator guide's section 6)"
      say "requests of ${RPC_MIN_BODY_BYTES} bytes: $(recorded_rpc_body)"
    fi
  else
    say "THORNode: no answer on $(setting BOX_THORNODE_RPC "${DEFAULT_THORNODE_RPC}") (starting, state-syncing or stopped)"
  fi
  if [ -f /run/redacted-hops/disk.json ]; then say "disk: $(cat /run/redacted-hops/disk.json)"; else say "disk: the guard has no reading yet"; fi
  if box_thornode; then
    # POST-REVIEW3-FIX node (install.sh:981): the timer as systemd has it, not as BOX_RESYNC_DAYS would want it (a package before
    # POST-REVIEW2-FIX node turned it off at 0, and a hand may turn it off); BOX_RESYNC_DAYS as rolling-resync.sh reads it (14 when unset).
    local resync_days timer
    resync_days="$(setting BOX_RESYNC_DAYS 14)"
    timer="$(resync_timer_state)"
    if [ "${timer}" = "enabled, active" ]; then
      if [[ "${resync_days}" =~ ^[0-9]+$ ]] && [ "${resync_days}" -gt 0 ]; then
        say "rolling resync: every ${resync_days} days by its daily timer (redacted-hops-resync.timer: ${timer}), which also removes a second THORNode a resync left over; install.sh resync --rolling runs one now"
      else
        say "rolling resync: off (BOX_RESYNC_DAYS=${resync_days}); its daily timer (redacted-hops-resync.timer: ${timer}) still removes a second THORNode a resync left over"
      fi
    else
      say "rolling resync: its daily timer does not run (redacted-hops-resync.timer: ${timer}), so no resync is due by it (BOX_RESYNC_DAYS=${resync_days}) and no run removes a second THORNode a resync left over (the disk guard does, at its critical line); systemctl enable --now redacted-hops-resync.timer turns it on"
    fi
  else
    say "rolling resync: none (the external THORNode's history, index and resync are its operator's)"
  fi
  say "node release: $(readlink "${BOX_HOME}/current" 2> /dev/null || echo none)"
  say "independent verifier: $(verifier_state)"
  if service_active; then
    say "node: $(node_get node | jq -c '{status, ready, closed_reason, height, key_registered, roles, new_accounts_paused, verifiers}' 2> /dev/null || echo 'no answer')"
    say "own-funds index: $(node_get node | jq -c '.jobs.own_funds_index // "none (no tracing RPC, or the index is off)"' 2> /dev/null || echo 'no answer')"
    say "health: $(node_get health || echo 'no answer')"
  else
    say "node: not running (install.sh start)"
  fi
  local open
  open="$(open_placeholders)"
  [ -z "${open}" ] || say "still to fill in ${HOPS_ENV}: ${open}"
  for key in relayer.key hops-attest.key; do [ -f "${KEYS_DIR}/${key}" ] || say "missing key: ${KEYS_DIR}/${key}"; done
}

cmd_upgrade() {
  [ "$(probe_uid)" = 0 ] || die "run as root"
  [ -f "${BOX_HOME}/.env" ] && [ -f "${HOPS_ENV}" ] || die "no box here yet: run install.sh first"
  local release
  release="$(stage_release)"
  bootstrap_check "${release}" || die "the new release refuses the settings (above); nothing was switched (${release} stays for a look)"
  BOX_REPLACE_FILES=1 copy_files
  ensure_ozone_key || die "nothing was switched (${release} stays for a look)"
  switch_current "${release}"
  systemctl daemon-reload
  if service_active; then systemctl restart redacted-hops.service; fi
  # New image pins of this package (THORNode's version is tied to block heights: the guide's "Upgrade").
  if box_thornode && box_caddy; then compose up -d; elif box_thornode; then compose up -d thornode; elif box_caddy; then compose up -d caddy; fi
  # POST-REVIEW3-FIX node (install.sh:1000): the rolling resync's timer. A package before POST-REVIEW2-FIX node turned it off at
  # BOX_RESYNC_DAYS=0 (and a .env without BOX_RESYNC_DAYS is from a package before the timer), where this one keeps it on for its
  # daily removal of a second THORNode a resync left over: the upgrade turns it on there. A timer off at another BOX_RESYNC_DAYS was
  # turned off by hand and stays off (status says so).
  if box_thornode; then
    local resync_days timer
    resync_days="$(env_value BOX_RESYNC_DAYS)"
    timer="$(resync_timer_state)"
    if [ "${resync_days:-0}" = 0 ]; then
      [ "${timer}" = "enabled, active" ] || say "the rolling resync's timer was off (${timer}); it is turned on: its daily run removes a second THORNode a resync left over$([ -n "${resync_days}" ] || echo ", and with BOX_RESYNC_DAYS not set it resyncs every 14 days, as rolling-resync.sh reads it (BOX_RESYNC_DAYS=0 in ${BOX_HOME}/.env keeps only the removal)")"
      systemctl enable --now redacted-hops-resync.timer
    elif [ "${timer}" != "enabled, active" ]; then
      say "the rolling resync's timer stays off as it was turned off (redacted-hops-resync.timer: ${timer}); systemctl enable --now redacted-hops-resync.timer turns it on"
    fi
  fi
  say "now on ${release}; the release before stays for install.sh rollback"
}

cmd_rollback() {
  [ "$(probe_uid)" = 0 ] || die "run as root"
  local previous
  previous="$(cat "${BOX_HOME}/previous" 2> /dev/null || true)"
  [ -n "${previous}" ] && [ -d "${previous}" ] || die "no release before this one is recorded"
  switch_current "${previous}"
  ensure_ozone_key || true
  if service_active; then systemctl restart redacted-hops.service; fi
  say "back on ${previous}"
}

confirm() {
  [ "${BOX_YES:-0}" = 1 ] && return 0
  [ -t 0 ] || die "$1: set BOX_YES=1 to confirm without a terminal"
  local answer
  printf '%s [y/N] ' "$1" >&2
  IFS= read -r answer || answer=""
  [[ "${answer}" =~ ^[Yy]([Ee][Ss])?$ ]] || die "nothing was changed"
}

cmd_resync() {
  [ "$(probe_uid)" = 0 ] || die "run as root"
  box_thornode || die "THORNode is external (BOX_THORNODE=external): this box holds no data of it to wipe and runs no rolling resync of it; resync it the way its operator does"
  local data
  data="$(env_value BOX_DATA)"
  valid_path "${data}" && [ -d "${data}/thornode" ] || die "no THORNode data directory is recorded in ${BOX_HOME}/.env"
  if [ "${1:-}" = --rolling ]; then
    # A new state sync beside the running THORNode, then the switch: the own-funds index continues (rolling-resync.sh says how).
    [ -x "${BOX_HOME}/rolling-resync.sh" ] || die "no rolling-resync.sh in ${BOX_HOME}: run install.sh (upgrade) first"
    # POST-REVIEW2-FIX node (review 2, install.sh:1041): as a unit of its own (systemd-run), as the timer's service runs it: hours, and
    # no child of this terminal. POST-REVIEW3-FIX node (install.sh:1048): after Docker and wanting it, as that service. Before, it ran here in the foreground (exec): a closed SSH session's HUP ended it mid-sync, its second
    # THORNode kept running (its container restarts by itself) and filling the disk, and with BOX_RESYNC_DAYS=0 no run removed it.
    systemd-run --unit="${RESYNC_NOW_UNIT}" --description='Redacted Strict box: rolling resync now (install.sh resync --rolling)' --collect \
      --property=After=docker.service --property=Wants=docker.service \
      --property=TimeoutStartSec=72h --property=TimeoutStopSec=15min --property=KillMode=mixed --property=UMask=0022 \
      --setenv=BOX_HOME="${BOX_HOME}" "${BOX_HOME}/rolling-resync.sh" --now \
      || die "the rolling resync could not be started as ${RESYNC_NOW_UNIT} (one may run already: systemctl status ${RESYNC_NOW_UNIT}); nothing was changed"
    say "the rolling resync runs as ${RESYNC_NOW_UNIT} (hours; closing this terminal does not stop it, systemctl stop ${RESYNC_NOW_UNIT} does, removing its second THORNode): journalctl -u ${RESYNC_NOW_UNIT} -f follows it"
    # On a terminal its log follows here (Ctrl-C ends the following only).
    if [ -t 1 ]; then exec journalctl --unit="${RESYNC_NOW_UNIT}" --follow --output=cat; fi
    return 0
  fi
  confirm "Wipe THORNode's data in ${data}/thornode and state-sync again? Its history then starts at the new state sync height, and the own-funds index cannot continue any Spending account whose checkpoint is older than that (every account the node knew: their own-money returns go to other nodes, or wait in the admission window, until the chain's history and the index cover them again). install.sh resync --rolling keeps the index. Go on anyway?"
  compose stop thornode
  rm -rf "${data:?}/thornode"
  install -d -m 0755 -o root -g root "${data}/thornode"
  compose up -d thornode
  say "THORNode state-syncs again (hours): install.sh status"
}

# THORNode from the newest published snapshot (snapshot.sh says how): for a first state sync that finds no peer with a snapshot, or a
# THORNode whose data is lost. --check says which archive it would take and whether there is room, and changes nothing.
cmd_snapshot() {
  [ "$(probe_uid)" = 0 ] || die "run as root"
  box_thornode || die "THORNode is external (BOX_THORNODE=external): this box holds no data of it to replace; restore it the way its operator does"
  local data
  data="$(env_value BOX_DATA)"
  valid_path "${data}" && [ -d "${data}/thornode" ] || die "no THORNode data directory is recorded in ${BOX_HOME}/.env"
  [ -x "${BOX_HOME}/snapshot.sh" ] || die "no snapshot.sh in ${BOX_HOME}: run install.sh upgrade (from this package) first"
  case "${1:-}" in
    --check) BOX_HOME="${BOX_HOME}" "${BOX_HOME}/snapshot.sh" --check; return $? ;;
    '') ;;
    *) die "unknown option $1 (--check)" ;;
  esac
  confirm "Replace THORNode's data in ${data}/thornode with the newest published snapshot? THORNode stops for the unpacking (minutes) and then follows the chain from the snapshot's block; its history is the snapshot's blocks. The own-funds index continues every Spending account whose checkpoint is inside them. Go on?"
  systemd-run --unit="${SNAPSHOT_UNIT}" --description='Redacted Strict box: THORNode from a published snapshot (install.sh snapshot)' --collect \
    --property=After=docker.service --property=Wants=docker.service \
    --property=TimeoutStartSec=24h --property=TimeoutStopSec=30min --property=KillMode=mixed --property=UMask=0022 \
    --setenv=BOX_HOME="${BOX_HOME}" "${BOX_HOME}/snapshot.sh" \
    || die "the restore could not be started as ${SNAPSHOT_UNIT} (one may run already: systemctl status ${SNAPSHOT_UNIT}); nothing was changed"
  say "the restore runs as ${SNAPSHOT_UNIT} (the download takes a while; closing this terminal does not stop it): journalctl -u ${SNAPSHOT_UNIT} -f follows it"
  if [ -t 1 ]; then exec journalctl --unit="${SNAPSHOT_UNIT}" --follow --output=cat; fi
  return 0
}

# The own-funds index: what the node reports of it; --rebuild starts it over (the node then reads every account again whose creation
# its THORNode still holds; the accounts whose creation it does not hold go to other nodes until then).
cmd_index() {
  local index_dir="${BOX_INDEX_DIR:-/var/lib/redacted-node/hops/own-funds-index}"
  if [ "${1:-}" = --rebuild ]; then
    [ "$(probe_uid)" = 0 ] || die "run as root"
    [ -d "${index_dir}" ] || die "no own-funds index at ${index_dir}"
    confirm "Start the own-funds index over? The node is stopped, ${index_dir} is moved aside, the node started again; until it has read every account again (hours to a day), own-money returns of accounts older than THORNode's history go to other nodes"
    local was_active=0 stamp
    if service_active; then was_active=1; systemctl stop redacted-hops.service; fi
    stamp="$(date -u +%Y%m%d-%H%M%S)"
    mv "${index_dir}" "${index_dir}.retired-${stamp}"
    say "the index is moved to ${index_dir}.retired-${stamp} (remove it once the new one serves)"
    if [ "${was_active}" = 1 ]; then systemctl start redacted-hops.service; say "the node is started again and rebuilds the index: install.sh index"; fi
    return 0
  fi
  if service_active; then
    say "own-funds index: $(node_get node | jq -c '.jobs.own_funds_index // "none (no tracing RPC, or HOPS_OWN_FUNDS_INDEX=false)"' 2> /dev/null || echo 'no answer')"
  else
    say "the node is not running; the index on disk: $(ls "${index_dir}/ledgers" 2> /dev/null | wc -l | tr -d ' ') account(s) in ${index_dir}"
  fi
}

# CR-6 (REVIEW4-node M3): run as root, hops-cli reindex-account wrote root's checkpoints (0600), which the node's user cannot read and its
# listing then dropped. So the release's hops-cli runs as the node's user (setpriv: no capabilities, no new privileges, umask 077) with
# the node's settings only, as the service has them: hops.env (read here as root, as systemd reads the service's EnvironmentFile), the
# service's HOPS_STATE_DIR, PATH and LANG, less what the service removes (its UnsetEnvironment: NODE_OPTIONS and the settings that would
# carry a secret). The attestation key is the service's credential and is never read.
as_node_user() {
  local setpriv
  setpriv="$(command -v setpriv)" || die "setpriv (util-linux) is missing"
  env -i PATH="${BOX_HOME}/current/runtime/bin:/usr/bin:/bin" LANG=C.UTF-8 HOPS_STATE_DIR="${NODE_STATE_DIR}" \
    bash -c 'umask 077; set -a; . "$1"; set +a; unset NODE_OPTIONS REDACTED_RELAYER_KEY REDACTED_SCREENING_OZONE_API_KEY HOPS_ATTEST_KEY_FILE HOPS_LISTEN_FD; setpriv="$2"; user="$3"; shift 3; exec "${setpriv}" --reuid="${user}" --regid="${user}" --init-groups --inh-caps=-all --no-new-privs -- "$@"' \
    as-node-user "${HOPS_ENV}" "${setpriv}" "${NODE_USER}" "$@"
}
cmd_reindex_account() {
  [ "$(probe_uid)" = 0 ] || die "run as root (the node's settings are root's; the reading itself runs as ${NODE_USER})"
  [ -x "${BOX_HOME}/current/hops-cli" ] || die "no node release is installed yet: run install.sh first"
  [ -f "${HOPS_ENV}" ] || die "no ${HOPS_ENV}: run install.sh first"
  [ -d "${NODE_STATE_DIR}/own-funds-index" ] || die "no own-funds index at ${NODE_STATE_DIR}/own-funds-index (the node keeps one with HOPS_OWN_FUNDS_INDEX on, from its first start)"
  [ "$#" -gt 0 ] || die "reindex-account --account <address> --archive <url>,<url>[,<url>] (or one archive of your own: --archive <url> --own-archive)"
  say "one account's history from the archives into ${NODE_STATE_DIR}/own-funds-index, as ${NODE_USER} (the node keeps running)"
  as_node_user "${BOX_HOME}/current/hops-cli" reindex-account "$@"
}

cmd_uninstall() {
  [ "$(probe_uid)" = 0 ] || die "run as root"
  local purge="${1:-}" data
  data="$(env_value BOX_DATA)"
  local stack="the node and the disk guard"
  if box_thornode && box_caddy; then stack="the node, the disk guard, THORNode and Caddy"; elif box_thornode; then stack="the node, the disk guard and THORNode"; elif box_caddy; then stack="the node, the disk guard and Caddy"; fi
  confirm "Stop and remove ${stack} from this server${purge:+, and delete ${data:-the data} and ${BOX_HOME}}?$(box_thornode || echo " (the external THORNode and nginx stay as they are)")"
  systemctl disable --now redacted-hops.service redacted-hops.socket redacted-hops-diskguard.timer redacted-hops-resync.timer 2> /dev/null || true
  # POST-REVIEW2-FIX node: a rolling resync still running (the timer's or install.sh resync --rolling's) stops first, removing its second THORNode.
  systemctl stop redacted-hops-resync.service "${RESYNC_NOW_UNIT}.service" "${SNAPSHOT_UNIT}.service" 2> /dev/null || true
  rm -f "${UNIT_DIR}/redacted-hops.service" "${UNIT_DIR}/redacted-hops.socket" "${UNIT_DIR}/redacted-hops-diskguard.service" "${UNIT_DIR}/redacted-hops-diskguard.timer" \
    "${UNIT_DIR}/redacted-hops-resync.service" "${UNIT_DIR}/redacted-hops-resync.timer"
  rm -rf "${UNIT_DIR}/redacted-hops.service.d"
  systemctl daemon-reload
  # Only this box's own containers (its compose project): never an external THORNode.
  if needs_docker && probe_docker && [ -f "${BOX_HOME}/docker-compose.yml" ]; then compose --profile resync down || true; fi
  if [ "${purge}" = --purge ]; then
    valid_path "${data}" && [ "${data}" != "$(env_value BOX_THORNODE_DATA)" ] && rm -rf "${data:?}"
    rm -rf "${BOX_HOME:?}" /run/redacted-hops /var/lib/redacted-hops-guard
  fi
  say "removed. Your keys and settings stay in ${KEYS_DIR}: unbond the node first (the guide's \"Leave\"), then shred them yourself."
}

main() {
  local command="${1:-install}"
  case "${command}" in
    install) cmd_install ;;
    check) cmd_check ;;
    status) cmd_status ;;
    health) cmd_health ;;
    keys) cmd_keys ;;
    attest-key) cmd_attest_key "${2:-}" ;;
    verifier) cmd_verifier "${2:-}" ;;
    link) cmd_link "${2:-}" ;;
    payout) cmd_payout ;;
    start) cmd_start ;;
    upgrade) cmd_upgrade ;;
    rollback) cmd_rollback ;;
    resync) cmd_resync "${2:-}" ;;
    snapshot) cmd_snapshot "${2:-}" ;;
    index) cmd_index "${2:-}" ;;
    reindex-account) shift; cmd_reindex_account "$@" ;;
    uninstall) cmd_uninstall "${2:-}" ;;
    *) die "unknown command ${command} (install, check, status, health, keys, attest-key FILE, verifier FILE, link [--dry-run], payout, start, upgrade, rollback, index [--rebuild], reindex-account, resync [--rolling], snapshot [--check], uninstall [--purge])" ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
