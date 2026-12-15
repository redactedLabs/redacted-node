#!/usr/bin/env bash
# Redacted node-in-a-box: one command on a fresh Ubuntu server for a node that screens on an index of its own (REDACTED_NODE_INDEX=own).
#
#   sudo ./packaging/box/install.sh           check the server, ask a few questions, set everything up and start it (safe to run again)
#   sudo ./packaging/box/install.sh check     only check this server against the minimums
#   sudo ./packaging/box/install.sh stage     stage and install the node release of this package (once the signer addresses are in runtime.json)
#   sudo ./packaging/box/install.sh status    what is running, how far the index is, what comes next
#
# The answers can be given as variables instead (README.md lists them); under sudo they go after it: sudo BOX_DOMAIN=node.example.org ./packaging/box/install.sh
#
# It installs Docker, creates the accounts of the node, writes the settings (/opt/redacted-box), starts THORNode, TimescaleDB, Midgard and
# Caddy as docker-compose.yml describes them, and restores a THORNode snapshot first (restore-thornode.sh). The Redacted node itself is the
# systemd package of this repository: stage installs it, and the guide's steps (keys, register, link, start) are printed at the end.
# packaging/box/README.md describes every step. None of it has run on a real server yet.
set -euo pipefail
# A failing command stops a command substitution too (`x="$(f)"`): without it, a check inside f that fails would be ignored (bash 4.4 and later).
shopt -s inherit_errexit 2> /dev/null || true

box_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
package_dir="$(cd "${box_dir}/../.." && pwd -P)"

BOX_HOME="${BOX_HOME:-/opt/redacted-box}"
RELEASES_DIR="${RELEASES_DIR:-/opt/redacted-node/releases}"
# What THORChain's charts ask of a node and its Midgard (node-launcher: thornode 1.5 Ti, Midgard 750 Gi and its blockstore 750 Gi, and
# requests of 4, 2 and 0.5 CPU and 4, 3 and 0.5 Gi of memory), rounded up. Estimates, not measurements of this box.
MIN_CPUS="${BOX_MIN_CPUS:-8}"
MIN_RAM_GIB="${BOX_MIN_RAM_GIB:-16}"
RECOMMENDED_RAM_GIB=32
MIN_DISK_GIB="${BOX_MIN_DISK_GIB:-3072}"
DEFAULT_DATA="/var/lib/redacted-box"
DEFAULT_BLOCKSTORE="https://snapshots.ninerealms.com/snapshots/midgard-blockstore/"
# Where node-launcher's Midgard chart fetches the genesis of the chain's first part from.
GENESIS_URL="${BOX_GENESIS_URL:-https://gateway.liquify.com/chain/thorchain_v1_rpc/genesis}"
API_GROUP=redacted-node-api
NODE_USER=redacted-node
RESTORE_UNIT=redacted-box-restore
# The blocks a direct deposit's source check reads back (30 days): RECENT_CREDIT_BOUNDS.lookbackBlocks of src/v2/screening/fundingSources.ts, which
# a test holds this to.
LOOKBACK_BLOCKS=432000

say() { printf 'redacted-box: %s\n' "$*"; }
warn() { printf 'redacted-box: warning: %s\n' "$*" >&2; }
die() { printf 'redacted-box: %s\n' "$*" >&2; exit 1; }

# --- what this server is (each is a function, so that a test can say another) ---------------------------------------------------------------------

probe_uid() { id -u; }
probe_arch() { uname -m; }
probe_os() { ( . /etc/os-release 2> /dev/null && printf '%s %s\n' "${ID:-unknown}" "${VERSION_ID:-0}" ); }
# What the parsers read, on standard input: the first line of `systemctl --version`, /proc/meminfo, and the output of `df -Pk`.
systemd_major() { sed -n -E '1s/^systemd ([0-9]+).*/\1/p'; }
# Memory in GiB, to the nearest (a "16 GiB" server reports a little less).
ram_gib_from_meminfo() { awk '/^MemTotal:/ { print int(($2 + 524288) / 1048576) }'; }
free_gib_from_df() { awk 'NR == 2 { print int($4 / 1048576) }'; }
size_gib_from_df() { awk 'NR == 2 { print int($2 / 1048576) }'; }
probe_systemd() { { systemctl --version 2> /dev/null | systemd_major; } || true; }
probe_cpus() { nproc; }
probe_ram_gib() { ram_gib_from_meminfo < /proc/meminfo; }
# The free room, and the whole size, in GiB, of the file system that holds the path (or the nearest directory above it that exists).
probe_disk_gib() {
  local path="$1"
  while [ ! -e "${path}" ] && [ "${path}" != / ]; do path="$(dirname "${path}")"; done
  df -Pk "${path}" | free_gib_from_df
}
probe_disk_size_gib() {
  local path="$1"
  while [ ! -e "${path}" ] && [ "${path}" != / ]; do path="$(dirname "${path}")"; done
  df -Pk "${path}" | size_gib_from_df
}
# Whether something listens on the TCP port.
probe_listening() { [ -n "$(ss -H -ltn "sport = :$1" 2> /dev/null)" ]; }
probe_docker() { command -v docker > /dev/null 2>&1 && docker compose version > /dev/null 2>&1; }
# Whether the box's own Caddy is running (it holds ports 80 and 443 on a second run).
probe_box_caddy() { probe_docker && [ -n "$(compose ps --status running --quiet caddy 2> /dev/null)" ]; }
# Whether the box's data is on the disk already: a snapshot downloading or unpacked, or THORNode's data restored. The settings say nothing of
# it (a first run that stopped early wrote them, and no data), and neither do the directories, which are made empty.
box_data_present() {
  local data="$1"
  [ -n "$(ls -A "${data}/thornode" 2> /dev/null)" ] || [ -n "$(ls -A "${data}/snapshot" 2> /dev/null)" ]
}

# --- the checks ------------------------------------------------------------------------------------------------------------------------------------

failures=0
pass() { printf '  ok    %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; failures=$((failures + 1)); }
note() { printf '  warn  %s\n' "$*"; }

# The disk the data lives on is the one that matters: BOX_DATA may be a mount of its own.
check_host() {
  local data="${1:-${BOX_DATA:-${DEFAULT_DATA}}}" uid arch os_id os_version systemd cpus ram disk installed=0
  failures=0
  uid="$(probe_uid)"
  if [ "${uid}" = 0 ]; then pass "running as root"; else fail "not root (run it with sudo)"; fi
  arch="$(probe_arch)"
  if [ "${arch}" = x86_64 ]; then pass "x86_64"; else fail "${arch}: the node package and the images of this box are built for x86_64"; fi
  read -r os_id os_version <<< "$(probe_os)"
  if [ "${os_id}" = ubuntu ] && [ "${os_version%%.*}" -ge 24 ] 2> /dev/null; then
    pass "Ubuntu ${os_version}"
  elif [ "${BOX_ALLOW_OTHER_OS:-0}" = 1 ]; then
    note "${os_id} ${os_version} is not Ubuntu 24.04 or later; going on because BOX_ALLOW_OTHER_OS=1"
  else
    fail "${os_id} ${os_version}: this box is written for Ubuntu 24.04 LTS or later (BOX_ALLOW_OTHER_OS=1 tries another system)"
  fi
  systemd="$(probe_systemd)"
  if [ -n "${systemd}" ] && [ "${systemd}" -ge 250 ] 2> /dev/null; then
    pass "systemd ${systemd}"
  else
    fail "systemd ${systemd:-unknown}: the node package needs 250 or later (Ubuntu 24.04 has 255; 22.04 has 249)"
  fi
  cpus="$(probe_cpus)"
  if [ "${cpus}" -ge "${MIN_CPUS}" ] 2> /dev/null; then pass "${cpus} CPU cores"; else fail "${cpus} CPU cores: at least ${MIN_CPUS} (THORNode, Midgard and the database ask for about 6.5 between them)"; fi
  ram="$(probe_ram_gib)"
  if [ "${ram}" -lt "${MIN_RAM_GIB}" ] 2> /dev/null; then
    fail "${ram} GiB of memory: at least ${MIN_RAM_GIB}"
  elif [ "${ram}" -lt "${RECOMMENDED_RAM_GIB}" ]; then
    pass "${ram} GiB of memory"
    note "${RECOMMENDED_RAM_GIB} GiB is what this box is sized for; the charts' requests add up to 7.5 GiB, and the node may take 1.5 GiB more; the first sync wants far more than it keeps"
  else
    pass "${ram} GiB of memory"
  fi
  # A box whose data is on the disk already: what is asked then is the size of the disk, not the room that is left (a second run, to change a
  # domain or to start THORNode, must not be refused because the data is where it should be). A first run that stopped before any data came has
  # none, and is asked for the room as the first was.
  if box_data_present "${data}"; then installed=1; fi
  if [ "${installed}" = 1 ]; then
    disk="$(probe_disk_size_gib "${data}")"
    if [ "${disk}" -ge "${MIN_DISK_GIB}" ] 2> /dev/null; then
      pass "${disk} GiB in all where ${data} lives (the box's data is there already: the size counts, not the room left)"
    else
      fail "${disk} GiB in all where ${data} lives: at least ${MIN_DISK_GIB} (THORNode 1.5 Ti, Midgard's database 750 Gi and its blockstore 750 Gi, as the charts size them)"
    fi
  else
    disk="$(probe_disk_gib "${data}")"
    if [ "${disk}" -ge "${MIN_DISK_GIB}" ] 2> /dev/null; then
      pass "${disk} GiB free where ${data} lives"
    else
      fail "${disk} GiB free where ${data} lives: at least ${MIN_DISK_GIB} (THORNode 1.5 Ti, Midgard's database 750 Gi and its blockstore 750 Gi, as the charts size them); BOX_DATA names a directory on a larger disk"
    fi
  fi
  if probe_listening 80 || probe_listening 443; then
    if probe_box_caddy; then
      pass "ports 80 and 443 are held by this box's Caddy"
    else
      fail "something already listens on port 80 or 443 (a web server?): Caddy needs both, to get its certificate and to serve the node"
    fi
  else
    pass "ports 80 and 443 are free"
  fi
  [ "${failures}" -eq 0 ]
}

# --- the answers -----------------------------------------------------------------------------------------------------------------------------------

valid_domain() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] && [ "${#1}" -le 253 ]; }
valid_account() { [[ "$1" =~ ^thor1[02-9ac-hj-np-z]{38}$ ]]; }
valid_contract() { [[ "$1" =~ ^thor1[02-9ac-hj-np-z]{58}$ ]]; }
valid_admin() { valid_contract "$1" || valid_account "$1" || [ "$1" = none ]; }
valid_code_id() { [[ "$1" =~ ^[1-9][0-9]{0,9}$ ]]; }
valid_ozone_key() { [[ "$1" =~ ^ed25519:[A-Za-z0-9+/]{43}=$ ]]; }
valid_path() { [[ "$1" =~ ^/[A-Za-z0-9._/-]*$ ]] && [[ "$1" != *..* ]]; }
valid_url() { [[ "$1" =~ ^https://[A-Za-z0-9._~:/?\&=%+-]+$ ]]; }

# ask NAME "question" validator [optional]: the value of the variable NAME if it is set, else an answer typed at the terminal (standard input
# must be one: a script piped into bash cannot ask, and takes its answers from the environment). An optional answer may stay empty. A value that
# does not pass its validator is refused, with the question that asks for it.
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
  if [ -z "${answer}" ] && [ -n "${optional}" ]; then
    printf -v "${name}" '%s' ""
    return 0
  fi
  if ! "${validator}" "${answer}"; then
    die "${name}: this is not ${question}"
  fi
  printf -v "${name}" '%s' "${answer}"
}

# --- the files -------------------------------------------------------------------------------------------------------------------------------------

# The value of NAME in the box's .env (a line NAME=value; nothing is sourced).
env_value() { { sed -n -E "s/^$1=(.*)\$/\\1/p" "${BOX_HOME}/.env" 2> /dev/null | tail -n 1; } || true; }

random_hex() { openssl rand -hex "$1"; }

# The compose project of the box.
compose() { docker compose --project-directory "${BOX_HOME}" -f "${BOX_HOME}/docker-compose.yml" --env-file "${BOX_HOME}/.env" "$@"; }

# resolve_settings: the settings that live in .env. A value given in the environment wins over the one in .env, which wins over the default, so
# that a second run can change the domain or the blockstore host. The data directory is the exception: the data is there, so another place is
# refused rather than started over.
resolve_settings() {
  local stored
  stored="$(env_value BOX_DATA)"
  if [ -n "${stored}" ] && [ -n "${BOX_DATA:-}" ] && [ "${BOX_DATA}" != "${stored}" ]; then
    die "BOX_DATA is ${BOX_DATA}, but the data of this box is in ${stored} (${BOX_HOME}/.env): moving it is yours to do, then edit that file"
  fi
  BOX_DATA="${BOX_DATA:-${stored:-${DEFAULT_DATA}}}"
  BOX_DOMAIN="$(printf '%s' "${BOX_DOMAIN:-$(env_value BOX_DOMAIN)}" | tr '[:upper:]' '[:lower:]')"
  BOX_MIDGARD_BLOCKSTORE_REMOTE="${BOX_MIDGARD_BLOCKSTORE_REMOTE:-$(env_value BOX_MIDGARD_BLOCKSTORE_REMOTE)}"
  BOX_MIDGARD_BLOCKSTORE_REMOTE="${BOX_MIDGARD_BLOCKSTORE_REMOTE:-${DEFAULT_BLOCKSTORE}}"
}

# render_env: .env, mode 0600. The password of a file that exists is kept (the database was made with it); everything else is what
# resolve_settings made of this run.
render_env() {
  local gid="$1" password
  if [ -f "${BOX_HOME}/.env" ]; then
    password="$(env_value BOX_DB_PASSWORD)"
    [[ "${password}" =~ ^[A-Za-z0-9]{16,128}$ ]] || die "${BOX_HOME}/.env has no usable BOX_DB_PASSWORD (letters and digits, at least 16); remove the file to start the settings over"
    BOX_DB_PASSWORD="${password}"
  else
    BOX_DB_PASSWORD="$(random_hex 24)"
  fi
  ( umask 077
    printf 'BOX_DOMAIN=%s\nBOX_DATA=%s\nBOX_DB_PASSWORD=%s\nREDACTED_API_GID=%s\nBOX_MIDGARD_BLOCKSTORE_REMOTE=%s\n' \
      "${BOX_DOMAIN}" "${BOX_DATA}" "${BOX_DB_PASSWORD}" "${gid}" "${BOX_MIDGARD_BLOCKSTORE_REMOTE}" > "${BOX_HOME}/.env.new"
  )
  mv "${BOX_HOME}/.env.new" "${BOX_HOME}/.env"
}

# render_midgard_config: Midgard's configuration with the database password in it, mode 0600 (the container runs as root).
render_midgard_config() {
  ( umask 077
    sed "s|<DB_PASSWORD>|${BOX_DB_PASSWORD}|" "${box_dir}/midgard-config.json" > "${BOX_HOME}/midgard-config.json.new" )
  mv "${BOX_HOME}/midgard-config.json.new" "${BOX_HOME}/midgard-config.json"
}

# render_runtime: the node's runtime.json from the template of this package, with what this box knows: the endpoint, the operator, the index on
# this host, and the deployment's pins where they were given. What is left is the signer addresses (the keys come later), and any pin not given.
render_runtime() {
  local out="${BOX_HOME}/runtime.json"
  jq \
    --arg prefix "https://${BOX_DOMAIN}/private-api" --arg operator "${BOX_OPERATOR}" \
    --arg proxy "${BOX_PROXY:-}" --arg codeid "${BOX_PROXY_CODE_ID:-}" --arg admin "${BOX_PROXY_ADMIN:-}" \
    --arg snapshotkey "${BOX_OZONE_SNAPSHOT_KEY:-}" --arg responsekey "${BOX_OZONE_RESPONSE_KEY:-}" '
      .publicPrefix = $prefix
      | .env.REDACTED_NODE_OPERATOR = $operator
      | .env.REDACTED_SCREENING_TX_SEARCH_RPC = "http://127.0.0.1:27147"
      | .env.REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP = "true"
      | .env.REDACTED_SCREENING_MIDGARD_URL = "http://127.0.0.1:8080"
      | .env.REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP = "true"
      | (if $proxy != "" then .env.REDACTED_PROXY = $proxy else . end)
      | (if $codeid != "" then .env.REDACTED_EXPECTED_PROXY_CODE_ID = $codeid else . end)
      | (if $admin != "" then .env.REDACTED_EXPECTED_PROXY_ADMIN = $admin else . end)
      | (if $snapshotkey != "" then .env.REDACTED_SCREENING_SNAPSHOT_SIGNERS = $snapshotkey else . end)
      | (if $responsekey != "" then .env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS = $responsekey else . end)' \
    "${package_dir}/packaging/runtime.json" > "${out}.new"
  mv "${out}.new" "${out}"
  chmod 0644 "${out}"
}

# The operator address a runtime.json of this box already holds (empty while it is still the template's placeholder).
operator_in_runtime() {
  local value
  value="$(jq -r '.env.REDACTED_NODE_OPERATOR // empty' "${BOX_HOME}/runtime.json" 2> /dev/null || true)"
  if valid_account "${value}"; then printf '%s' "${value}"; fi
}

# What render_runtime left for the operator: every placeholder of the template that is still there, by name.
open_placeholders() { { grep -o '<[A-Z0-9_]*>' "${BOX_HOME}/runtime.json" 2> /dev/null | sort -u | tr '\n' ' '; } || true; }

# A fingerprint of what Caddy reads (its Caddyfile and the settings with its domain), empty while they do not exist yet.
settings_digest() {
  if [ -f "${BOX_HOME}/Caddyfile" ] && [ -f "${BOX_HOME}/.env" ]; then cat "${BOX_HOME}/Caddyfile" "${BOX_HOME}/.env" | cksum; fi
}

# --- the server ------------------------------------------------------------------------------------------------------------------------------------

# apt-get, waiting for the locks a fresh cloud image's own first-boot jobs (cloud-init, unattended upgrades) hold for a few minutes.
apt_get() {
  local attempt=1
  until apt-get -o DPkg::Lock::Timeout=600 "$@"; do
    attempt=$((attempt + 1))
    if [ "${attempt}" -gt 10 ]; then die "apt-get $* failed ten times"; fi
    warn "apt-get $* failed; trying again in 15 seconds (${attempt} of 10)"
    sleep 15
  done
}

install_packages() {
  export DEBIAN_FRONTEND=noninteractive
  say "installing packages (Docker, aria2, jq, acl and the tools the scripts use)"
  apt_get update -qq
  apt_get install -y -qq ca-certificates curl jq acl aria2 zstd lz4 xz-utils tar gzip openssl docker.io docker-compose-v2
  systemctl enable --now docker
  # Ubuntu 24.04's own packages: Docker Engine 29.1.3 (docker.io, in noble-updates) beside the Compose plugin 2.40.3 (docker-compose-v2), as
  # Launchpad lists them. The pair has not been tried together by this box (README.md says so): what was installed is shown, and Docker must
  # answer before anything is set up on it.
  say "installed: $(docker --version 2> /dev/null || echo 'docker (no version)'), $(docker compose version 2> /dev/null || echo 'compose (no version)')"
  docker info > /dev/null 2>&1 || die "Docker does not answer (docker info fails): look at systemctl status docker; BOX_SKIP_PACKAGES=1 uses a Docker you installed yourself"
  docker compose version > /dev/null 2>&1 || die "the Docker Compose plugin does not answer (docker compose version fails)"
}

# The group of the node's socket and the account of its units; prints the id of the group (Caddy joins it), and nothing else on standard output.
# Every step is checked, since the caller reads this in a command substitution.
ensure_accounts() {
  if ! getent group "${API_GROUP}" > /dev/null; then
    groupadd --system "${API_GROUP}" >&2 || die "the group ${API_GROUP} could not be made"
  fi
  if ! getent passwd "${NODE_USER}" > /dev/null; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "${NODE_USER}" >&2 || die "the account ${NODE_USER} could not be made"
  fi
  local gid
  gid="$(getent group "${API_GROUP}" | cut -d: -f3)"
  [[ "${gid}" =~ ^[0-9]+$ ]] || die "the group ${API_GROUP} has no numeric id"
  printf '%s\n' "${gid}"
}

prepare_directories() {
  install -d -m 0755 -o root -g root "${BOX_HOME}" "${BOX_DATA}"
  local directory
  for directory in thornode timescaledb midgard-blockstore snapshot; do
    install -d -m 0755 -o root -g root "${BOX_DATA}/${directory}"
  done
  # Caddy's certificates and their private keys: for root alone (Caddy runs as root in its container, with no more rights than it needs).
  for directory in caddy caddy/data caddy/config; do
    install -d -m 0700 -o root -g root "${BOX_DATA}/${directory}"
  done
}

# place MODE SOURCE DESTINATION: a file of this package is copied where it is used. A copy that is there and differs (your own edit of an image's
# tag, say, or an older package's) is kept and said so, never silently replaced; BOX_REPLACE_FILES=1 replaces it, as after an upgrade.
place() {
  local mode="$1" source="$2" destination="$3"
  if [ -e "${destination}" ] && ! cmp -s "${source}" "${destination}" && [ "${BOX_REPLACE_FILES:-0}" != 1 ]; then
    warn "${destination} differs from ${source##*/} of this package and is kept (BOX_REPLACE_FILES=1 replaces it)"
    return 0
  fi
  install -m "${mode}" -o root -g root "${source}" "${destination}"
}

copy_files() {
  place 0644 "${box_dir}/docker-compose.yml" "${BOX_HOME}/docker-compose.yml"
  place 0644 "${box_dir}/Caddyfile" "${BOX_HOME}/Caddyfile"
  place 0755 "${box_dir}/restore-thornode.sh" "${BOX_HOME}/restore-thornode.sh"
}

# Midgard starts from the genesis of the chain's first part (node-launcher's init container fetches it the same way).
fetch_genesis() {
  local target="${BOX_DATA}/midgard-blockstore/genesis.json"
  if [ -s "${target}" ]; then return 0; fi
  say "fetching the genesis Midgard starts from"
  curl --fail --show-error --silent --proto '=https' --tlsv1.2 --max-time 1800 "${GENESIS_URL}" | jq -r .result.genesis > "${target}.new"
  [ -s "${target}.new" ] && jq -e '.chain_id' "${target}.new" > /dev/null || { rm -f "${target}.new"; die "what ${GENESIS_URL} answered is no genesis"; }
  mv "${target}.new" "${target}"
}

# Midgard's blockstore comes from a remote host (node-launcher's default is Nine Realms'); say so when it does not answer.
blockstore_answers=1
check_blockstore_remote() {
  local remote="$1" code
  code="$(curl --silent --output /dev/null --max-time 20 --write-out '%{http_code}' "${remote}" 2> /dev/null || true)"
  case "${code}" in
    2* | 3* | 403) blockstore_answers=1; say "the blockstore host answers (${remote})" ;;
    *) blockstore_answers=0; warn "the blockstore host does not answer (${remote}): Midgard would then read every block from THORNode, which only an archive node can give. README.md, \"Midgard's blockstore\", says what to do (BOX_MIDGARD_BLOCKSTORE_REMOTE)" ;;
  esac
}

dns_note() {
  local addresses
  addresses="$({ getent ahostsv4 "$1" 2> /dev/null | awk '{ print $1 }' | sort -u | tr '\n' ' ' | sed 's/ $//'; } || true)"
  if [ -n "${addresses}" ]; then
    say "${1} points at ${addresses}: make sure that is this server, or Caddy cannot get its certificate"
  else
    warn "${1} does not resolve yet: point it at this server before Caddy needs its certificate (it retries)"
  fi
}

# --- the commands ----------------------------------------------------------------------------------------------------------------------------------

cmd_check() {
  say "checking this server"
  check_host "${BOX_DATA:-$(env_value BOX_DATA)}" || { say "${failures} check(s) failed"; return 1; }
  say "this server meets the minimums"
}

cmd_install() {
  say "checking this server"
  resolve_settings
  valid_path "${BOX_DATA}" || die "BOX_DATA must be an absolute path of letters, digits, dots, dashes and slashes"
  if ! check_host "${BOX_DATA}"; then die "${failures} check(s) failed; nothing was changed"; fi

  ask BOX_DOMAIN "the domain of the node, a name that points at this server" valid_domain
  # A second run keeps the operator of the first (runtime.json is kept too).
  BOX_OPERATOR="${BOX_OPERATOR:-$(operator_in_runtime)}"
  ask BOX_OPERATOR "your operator address (thor1..., the account that holds the bond)" valid_account
  ask BOX_PROXY "the K proxy address from the deployment record" valid_contract optional
  ask BOX_PROXY_CODE_ID "the K proxy's code id from the deployment record" valid_code_id optional
  ask BOX_PROXY_ADMIN "the upgrade timelock's address from the deployment record" valid_admin optional
  ask BOX_OZONE_SNAPSHOT_KEY "Ozone's snapshot key (ed25519:...)" valid_ozone_key optional
  ask BOX_OZONE_RESPONSE_KEY "Ozone's response key (ed25519:...)" valid_ozone_key optional
  valid_url "${BOX_MIDGARD_BLOCKSTORE_REMOTE}" || die "BOX_MIDGARD_BLOCKSTORE_REMOTE must be an https URL"

  if [ "${BOX_SKIP_PACKAGES:-0}" != 1 ]; then install_packages; fi
  local gid after applied="" existing="" why=""
  gid="$(ensure_accounts)"
  prepare_directories
  render_env "${gid}"
  copy_files
  render_midgard_config
  if [ ! -f "${BOX_HOME}/runtime.json" ]; then
    render_runtime
  else
    say "${BOX_HOME}/runtime.json exists and is kept (remove it to render it again from your answers)"
  fi
  dns_note "${BOX_DOMAIN}"
  check_blockstore_remote "${BOX_MIDGARD_BLOCKSTORE_REMOTE}"
  fetch_genesis

  say "checking the settings of the stack"
  compose config --quiet
  say "pulling the images (THORNode's and Midgard's are large), so that a registry that does not answer shows now and not hours into the restore"
  compose pull --quiet
  compose run --rm --no-deps -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  # Whether Caddy has a container already, before this run makes one (a run that stopped after it did, or an older version of this script).
  existing="$(compose ps --all --quiet caddy)" || die "docker compose cannot list the containers of ${BOX_HOME}"
  say "starting the database and Caddy"
  compose up -d timescaledb caddy
  # Caddy reads its Caddyfile and its domain once, and the files are bind-mounted: a changed one reaches it only in a new container. What it was
  # last started with is kept (a run that failed after it changed a file is made up for by the next one); a container with no record of that,
  # made by a run that stopped before it could write one, is started again once, as the files may not be the ones it read.
  after="$(settings_digest)"
  if [ -f "${BOX_HOME}/.caddy-applied" ]; then applied="$(cat "${BOX_HOME}/.caddy-applied")"; fi
  if [ -n "${applied}" ]; then
    if [ "${applied}" != "${after}" ]; then why="the Caddyfile or the settings changed"; fi
  elif [ -n "${existing}" ]; then
    why="Caddy was started by an earlier run, which did not record what it read"
  fi
  if [ -n "${why}" ]; then
    say "${why}: starting Caddy again"
    compose up -d --force-recreate caddy
  fi
  # The record is of a checksum of a file that holds the database password: for root alone, as the file is.
  ( umask 077; printf '%s\n' "${after}" > "${BOX_HOME}/.caddy-applied" )

  if [ -f "${BOX_DATA}/thornode/.restored-snapshot" ]; then
    say "THORNode's data is restored: starting THORNode and Midgard"
    compose up -d thornode midgard
  elif systemctl is-active --quiet "${RESTORE_UNIT}" 2> /dev/null; then
    say "the snapshot restore is running already: journalctl -fu ${RESTORE_UNIT}"
  else
    say "restoring a THORNode snapshot in the background (a download of many GiB: hours), then starting THORNode and Midgard"
    # The unit starts with an empty environment: what the restore reads from it is handed over, each variable that is set.
    local -a handed=(--setenv=BOX_HOME="${BOX_HOME}")
    local name
    for name in BOX_SNAPSHOT_API BOX_SNAPSHOT_TYPE BOX_SNAPSHOT_ALLOW_UNVERIFIED BOX_SNAPSHOT_HEADROOM_GIB; do
      if [ -n "${!name:-}" ]; then handed+=("--setenv=${name}=${!name}"); fi
    done
    systemd-run --unit="${RESTORE_UNIT}" --collect "${handed[@]}" \
      --description="Redacted box: restore a THORNode snapshot, then start THORNode and Midgard" \
      "${BOX_HOME}/restore-thornode.sh" --then-start
    say "follow it with: journalctl -fu ${RESTORE_UNIT}"
  fi
  print_next_steps
}

print_next_steps() {
  local open
  open="$(open_placeholders)"
  cat <<EOF

The box is set up. What happens now, and what is left for you:

  1. THORNode and Midgard sync. This takes hours, and for Midgard's first sync longer. See how far they are at any time:
         sudo ${box_dir}/install.sh status
     The node reads this index for every shield and deposit; until Midgard is in sync those answer 503, and exits are never affected.
     Midgard's first sync needs a blockstore that reaches near the chain's tip, or a THORNode that holds the blocks itself: README.md,
     "Midgard's blockstore" and "Open points", say what is known. Until that is settled, REDACTED_NODE_INDEX=providers needs none of this.

  2. Install the node release of this package (a few minutes; it needs this server's internet access):
         sudo ${box_dir}/install.sh stage

  3. Create the keys and fund the four signers a little RUNE each, as the guide's section 3 and the quickstart say (the staged release names
     the tool, /opt/redacted-node/releases/<id>/redacted-node). Put the four signer addresses into ${BOX_HOME}/runtime.json, then run
     stage again: a release is checked file by file, so a new runtime.json means a new release.
EOF
  if [ -n "${open}" ]; then
    printf '\n     Still to fill in %s/runtime.json: %s\n' "${BOX_HOME}" "${open}"
  fi
  if [ "${blockstore_answers}" != 1 ]; then
    printf '\n  Midgard: the blockstore host did not answer above, so Midgard has no way to sync its history today. Name another host in BOX_MIDGARD_BLOCKSTORE_REMOTE and run this again,\n  or use REDACTED_NODE_INDEX=providers (guide, section 6, "Index modes").\n'
  fi
  cat <<EOF

  4. Register the node from your own machine (the operator key never comes here), link the signers from here, check the status and start the
     service: the quickstart's "Register the node" and "The first heartbeat". Start it with its socket:
         systemctl enable --now redacted-node@<id>.socket redacted-node@<id>.service

Nothing in this box has run on a real server before yours. packaging/box/README.md says what was checked and what was not.
EOF
}

# The Node.js this package pins (packaging/install-linux.sh is the one place that names it), for the one command that needs a Node.js before a release
# has its own: staging.
pinned_value() { sed -n -E "s/^$1=([^[:space:]]+)\$/\\1/p" "${package_dir}/packaging/install-linux.sh"; }

staging_node() {
  local directory="$1" version sha256 archive
  version="$(pinned_value node_version)"
  sha256="$(pinned_value node_sha256)"
  [[ "${version}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [[ "${sha256}" =~ ^[0-9a-f]{64}$ ]] || die "packaging/install-linux.sh does not name the Node.js it pins"
  archive="${directory}/node.tar.xz"
  # Every step is checked: the caller reads this in a command substitution, and what it prints is run as root, so nothing may go on after a
  # download that failed or does not match the pinned checksum.
  curl --fail --show-error --silent --proto '=https' --tlsv1.2 "https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz" -o "${archive}" ||
    die "the Node.js ${version} archive could not be downloaded"
  printf '%s  %s\n' "${sha256}" "${archive}" | sha256sum --check --status || die "the Node.js ${version} archive is not the one that was pinned (SHA-256 differs); nothing was unpacked"
  mkdir "${directory}/node" || die "${directory}/node could not be made"
  tar --no-same-owner -xJf "${archive}" --strip-components=1 -C "${directory}/node" || die "the Node.js ${version} archive could not be unpacked"
  [ -x "${directory}/node/bin/node" ] || die "the Node.js ${version} archive holds no bin/node"
  printf '%s\n' "${directory}/node/bin/node"
}

# The release's own installer (it downloads and checks its Node.js, installs the dependencies and runs the policy tests).
release_install() { "$1/install-linux.sh"; }

cmd_stage() {
  [ "$(probe_uid)" = 0 ] || die "run as root (sudo ${box_dir}/install.sh stage)"
  [ -f "${BOX_HOME}/runtime.json" ] || die "${BOX_HOME}/runtime.json does not exist: run install.sh first"
  local id="${BOX_RELEASE_ID:-$(date -u +%Y%m%d-%H%M%S)}" target scratch node
  [[ "${id}" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || die "BOX_RELEASE_ID is not a release name"
  target="${RELEASES_DIR}/${id}"
  [ ! -e "${target}" ] || die "${target} exists: a release is never overwritten (BOX_RELEASE_ID names another)"
  install -d -m 0755 -o root -g root "$(dirname "${RELEASES_DIR}")" "${RELEASES_DIR}"
  scratch="$(mktemp -d)"
  trap "rm -rf '${scratch}'" EXIT
  say "fetching the pinned Node.js to stage the release with"
  node="$(staging_node "${scratch}")"
  "${node}" "${package_dir}/packaging/release.cjs" "${package_dir}" "${target}" "${BOX_HOME}/runtime.json"
  say "installing the release (it downloads and checks its own Node.js, installs the dependencies and runs the policy tests)"
  release_install "${target}"
  install -m 0644 -o root -g root "${target}/redacted-node@.service" "${target}/redacted-node@.socket" /etc/systemd/system/
  systemctl daemon-reload
  local open
  open="$(open_placeholders)"
  cat <<EOF

Release ${id} is installed in ${target}. It is not running: the node needs its keys, and its registration first.

  Keys (as root; they never print a private key):
      ${target}/redacted-node keygen --out attestation.key
      ${target}/redacted-node keygen --out relayer.key       (and relayer-2.key, relayer-3.key, relayer-4.key)
      ${target}/redacted-node address --key-file relayer.key --key-file relayer-2.key --key-file relayer-3.key --key-file relayer-4.key
  Then: the four addresses into ${BOX_HOME}/runtime.json, a little RUNE to each, and
      install -d -m 0700 /etc/redacted-node
      install -m 0400 relayer.key relayer-2.key relayer-3.key relayer-4.key attestation.key /etc/redacted-node/
  and stage again (a new release id) so that the release carries the addresses.
EOF
  if [ -n "${open}" ]; then printf '\n  Still to fill in %s/runtime.json: %s\n' "${BOX_HOME}" "${open}"; fi
}

# What the stack is doing, and how far the index is. Everything is read from this host only.
http_json() { curl --silent --max-time 10 "$1" 2> /dev/null || true; }
# json_field JSON FILTER: what jq finds, or `unknown` when the text is no JSON.
json_field() { printf '%s' "$1" | jq -r "$2" 2> /dev/null || echo unknown; }

cmd_status() {
  [ "$(probe_uid)" = 0 ] || die "run as root (sudo ${box_dir}/install.sh status): the settings, and usually Docker, are for root alone"
  local data proxy
  data="$(env_value BOX_DATA)"
  proxy="$(jq -r '.env.REDACTED_PROXY // empty' "${BOX_HOME}/runtime.json" 2> /dev/null || true)"
  echo "The stack"
  if probe_docker; then compose ps 2> /dev/null || echo "  (compose cannot read ${BOX_HOME}: run install.sh first)"; else echo "  Docker is not installed or does not answer"; fi
  if [ -f "${data:-/nonexistent}/thornode/.restored-snapshot" ]; then
    echo "  THORNode's data: restored ($(tr '\n' ' ' < "${data}/thornode/.restored-snapshot"))"
  elif systemctl is-active --quiet "${RESTORE_UNIT}" 2> /dev/null; then
    echo "  THORNode's data: being restored (journalctl -fu ${RESTORE_UNIT})"
  else
    echo "  THORNode's data: not restored yet (install.sh starts the restore)"
  fi
  echo
  echo "THORNode"
  local status caught_up height earliest
  status="$(http_json http://127.0.0.1:27147/status)"
  if [ -z "${status}" ]; then
    echo "  does not answer on 127.0.0.1:27147"
  else
    caught_up="$(json_field "${status}" '.result.sync_info.catching_up | if . == null then "unknown" else tostring end')"
    height="$(json_field "${status}" '.result.sync_info.latest_block_height // "unknown"')"
    earliest="$(json_field "${status}" '.result.sync_info.earliest_block_height // "unknown"')"
    echo "  height ${height}, catching up: ${caught_up}, history from block ${earliest}"
  fi
  echo
  echo "Midgard"
  local health
  health="$(http_json http://127.0.0.1:8080/v2/health)"
  if [ -z "${health}" ]; then
    echo "  does not answer on 127.0.0.1:8080"
  else
    echo "  $(json_field "${health}" '"in sync: \(.inSync | if . == null then "unknown" else tostring end), scanner at block \(.scannerHeight // "unknown"), THORNode at block \(.lastThorNode.height // "unknown")"')"
  fi
  echo
  echo "The index of the node"
  if [[ "${height:-}" =~ ^[0-9]+$ ]] && [[ "${earliest:-}" =~ ^[0-9]+$ ]]; then
    local window=$((height - LOOKBACK_BLOCKS + 1))
    if [ "${window}" -lt 1 ]; then window=1; fi
    if [ "${earliest}" -le "${window}" ]; then
      echo "  A direct deposit's source check reads back 30 days (${LOOKBACK_BLOCKS} blocks), from block ${window}: THORNode's history, from block ${earliest}, covers it"
    else
      echo "  A direct deposit's source check reads back 30 days (${LOOKBACK_BLOCKS} blocks), from block ${window}: THORNode's history starts at block ${earliest}, after it,"
      echo "  so part of that window is not in this index (on your own index the node does not check; README.md, \"Snapshots\")."
    fi
  fi
  if [ -n "${proxy}" ] && [ -n "${status}" ] && [[ "${earliest:-}" =~ ^[0-9]+$ ]]; then
    local created
    created="$(json_field "$(http_json "http://127.0.0.1:1317/cosmwasm/wasm/v1/contract/${proxy}")" '.contract_info.created.block_height // empty')"
    if [[ "${created}" =~ ^[0-9]+$ ]]; then
      if [ "${earliest}" -le "${created}" ]; then
        echo "  THORNode's history reaches back to block ${earliest}, before the proxy was created (block ${created}): the index holds all of its life"
      else
        echo "  THORNode's history starts at block ${earliest}, after the proxy was created (block ${created}): what happened before is not in this index."
        echo "  A snapshot with the whole history (the archive one) is what covers it; README.md, \"Snapshots\", says more."
      fi
    else
      echo "  the proxy's creation is not readable yet (THORNode is still catching up, or ${proxy} is no contract of this chain)"
    fi
  else
    echo "  needs the K proxy address in ${BOX_HOME}/runtime.json and a THORNode that answers"
  fi
  echo
  echo "The node"
  local release
  release="$(ls -1 "${RELEASES_DIR}" 2> /dev/null | tail -n 1 || true)"
  if [ -n "${release}" ]; then
    echo "  newest release: ${release} ($(systemctl is-active "redacted-node@${release}.service" 2> /dev/null || true))"
  else
    echo "  no release is installed yet: install.sh stage"
  fi
}

usage() {
  sed -n '2,$ { /^#/!q; s/^# \{0,1\}//; p; }' "${BASH_SOURCE[0]}"
}

main() {
  local command="${1:-install}"
  case "${command}" in
    install) cmd_install ;;
    check) cmd_check ;;
    stage) cmd_stage ;;
    status) cmd_status ;;
    -h | --help | help) usage ;;
    *) usage >&2; exit 2 ;;
  esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
