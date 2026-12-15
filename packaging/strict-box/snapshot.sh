#!/usr/bin/env bash
# The Strict box's THORNode from a published snapshot (`install.sh snapshot` runs it as the unit redacted-hops-snapshot, as root).
# A first state sync needs a peer that offers a recent state-sync snapshot. THORNode's own list names one
# (thor-statesync-1.liquify.com:17146); while it offers none, a first sync waits (`Discovering snapshots`, height 0). This starts
# THORNode from an archive of a synced THORNode's data instead:
#
#   1. The sources (BOX_SNAPSHOT_SOURCES, in order) are read: a manifest in this format (redacted-thornode-snapshot/1: the archive's
#      file, size, SHA-256, block and time) or Liquify's snapshot API (its newest mainnet-pruned archive). The archive with the
#      highest block is taken (the earlier source on a tie), if it is at most BOX_SNAPSHOT_MAX_AGE_HOURS (72) old.
#   2. It is downloaded into ${BOX_DATA}/snapshot (a download that stopped continues where it was) and its size and SHA-256 checked.
#   3. THORNode stops and its data moves aside. The archive is unpacked by an account without privileges into a directory of its
#      own, and only its `data` is taken: not its config (this box keeps its own: its node key, its genesis), and not
#      priv_validator_state.json, the consensus WAL or the compiled wasm cache (another machine's). The first sync's mark goes
#      (thornode-start.sh would wipe the data otherwise), THORNode starts and follows the chain from the archive's block, and the
#      old data and the archive go. An unpacking that fails puts the old data back and starts THORNode on it.
#
# The chain checks the state THORNode starts from: the next block's header carries the app hash the validators signed, and a state
# that differs halts THORNode at that block. The SHA-256 checks the download. The archive's publisher is trusted for the blocks and
# the transaction index before its height, as the state sync's RPC servers are trusted for its trust height.
#
#   snapshot.sh           find, download, check, restore
#   snapshot.sh --check   say which archive it would take and whether there is room; change nothing
#
# It holds the rolling resync's lock while it runs (rolling-resync.sh, disk-guard.sh): never both at once.
#
# Every system fact is a function, so that a test can say another (packaging/strict-box.test.cjs).
set -euo pipefail
shopt -s inherit_errexit 2> /dev/null || true

BOX_HOME="${BOX_HOME:-/opt/redacted-hops}"
RESYNC_LOCK="${BOX_RESYNC_LOCK:-/run/redacted-hops/resync.lock}"
GUARD_STATE="${BOX_GUARD_STATE:-/var/lib/redacted-hops-guard}"
PROC_DIR="${BOX_PROC_DIR:-/proc}"
DEFAULT_SOURCES="https://node.redacted.money/snapshots/latest.json https://snapshot-api.liquify.com/files/by-network/thorchain?type=mainnet-pruned"
LIQUIFY_API="https://snapshot-api.liquify.com"
MANIFEST_FORMAT="redacted-thornode-snapshot/1"
# An archive unpacks to about 2.5 times its size (Liquify's mainnet-pruned archive of 15.12.2026: 38.9 GB to 96 GB): room for 3.
UNPACK_FACTOR=3
# Liquify's download URLs are signed for 600 seconds: each try asks for a new one and ends before it expires.
TRY_SECONDS=540
STALL_TRIES=20
# The account that unpacks (nobody): an archive cannot write outside the directory it is unpacked into.
UNPACK_UID=65534

env_value() { { sed -n -E "s/^$1=(.*)\$/\\1/p" "${BOX_HOME}/.env" 2> /dev/null | tail -n 1; } || true; }
setting() { local value="${!1:-$(env_value "$1")}"; printf '%s' "${value:-$2}"; }
compose() { docker compose --project-directory "${BOX_HOME}" -f "${BOX_HOME}/docker-compose.yml" --env-file "${BOX_HOME}/.env" "$@"; }

probe_uid() { id -u; }
probe_now() { date +%s; }
probe_free_bytes() {
  local path="$1"
  while [ ! -e "${path}" ] && [ "${path}" != / ]; do path="$(dirname "${path}")"; done
  df -Pk "${path}" | awk 'NR == 2 { printf "%.0f\n", $4 * 1024 }'
}
probe_size() { stat -c %s "$1" 2> /dev/null || stat -f %z "$1" 2> /dev/null || echo 0; }
probe_sha256() { if command -v sha256sum > /dev/null; then sha256sum "$1" | awk '{ print $1 }'; else shasum -a 256 "$1" | awk '{ print $1 }'; fi; }
fetch() { curl --silent --show-error --fail --location --max-time 30 --proto '=https' --tlsv1.2 "$1"; }
fetch_post() { curl --silent --show-error --fail --location --max-time 30 --proto '=https' --tlsv1.2 -X POST "$1"; }
# One try of the download: it continues the file, and ends after TRY_SECONDS (the next try asks for a URL again).
download() { curl --silent --show-error --fail --location --continue-at - --max-time "${TRY_SECONDS}" --proto '=https' --tlsv1.2 --output "$2" "$1"; }
decompress() { if command -v pigz > /dev/null; then pigz -dc "$1"; else gzip -dc "$1"; fi; }
# The archive into $2 (a directory UNPACK_UID owns), unpacked by UNPACK_UID: what is not THORNode's data stays out.
unpack() {
  local archive="$1" into="$2"
  decompress "${archive}" | setpriv --reuid="${UNPACK_UID}" --regid="${UNPACK_UID}" --clear-groups --no-new-privs \
    tar -xf - -C "${into}" --no-same-owner --no-same-permissions --anchored \
    --exclude=config --exclude=./config --exclude=keyring-file --exclude=./keyring-file \
    --exclude=data/priv_validator_state.json --exclude=./data/priv_validator_state.json \
    --exclude=data/cs.wal --exclude=./data/cs.wal --exclude=data/wasm/cache --exclude=./data/wasm/cache \
    --exclude=data/snapshots --exclude=./data/snapshots
}
# Whether UNPACK_UID can write into $1 (every directory above it must let it pass): checked before THORNode stops.
can_unpack_into() { setpriv --reuid="${UNPACK_UID}" --regid="${UNPACK_UID}" --clear-groups --no-new-privs test -w "$1" -a -x "$1"; }
own_unpacked() { chown -R root:root "$1"; }
stop_thornode() { compose stop thornode; }
start_thornode() { compose up -d thornode; }
pause() { sleep "$1" & wait "$!"; }
# The lock's holder as rolling-resync.sh names it: this boot's id and the process's start (a pid the kernel gave to another process
# after a kill is no holder).
process_id() {
  local stat boot
  stat="$(cat "${PROC_DIR}/$1/stat" 2> /dev/null)" && boot="$(cat "${PROC_DIR}/sys/kernel/random/boot_id" 2> /dev/null)" || return 0
  [ -n "${stat}" ] && [ -n "${boot}" ] || return 0
  printf '%s %s\n' "${boot}" "$(printf '%s' "${stat##*) }" | awk '{ print $20 }')"
}
lock_holder() {
  local pid id
  pid="$(cat "${RESYNC_LOCK}/pid" 2> /dev/null || true)"
  id="$(cat "${RESYNC_LOCK}/id" 2> /dev/null || true)"
  if [[ "${pid}" =~ ^[0-9]+$ ]] && [ -n "${id}" ] && [ "$(process_id "${pid}")" = "${id}" ]; then printf '%s\n' "${pid}"; return 0; fi
  return 1
}
say() { printf 'snapshot: %s\n' "$*"; }
warn() { printf 'snapshot: %s\n' "$*" >&2; }
die() { printf 'snapshot: %s\n' "$*" >&2; exit 1; }
gib() { awk -v b="$1" 'BEGIN { printf "%.1f GiB", b / 1073741824 }'; }

# The archives a source offers, one line each: height, time (seconds), size, SHA-256, file name, kind, locator. Kind `url`: the
# locator is the archive's URL. Kind `liquify`: the locator is Liquify's id of the file, whose URL is asked for at each try.
read_source() {
  local source="$1" body base
  [[ "${source}" =~ ^https://[A-Za-z0-9._~:/?\&=%+-]+$ ]] || { warn "${source}: not an https URL; skipped"; return 0; }
  body="$(fetch "${source}" 2> /dev/null)" || { warn "${source}: no answer; skipped"; return 0; }
  if jq -e --arg format "${MANIFEST_FORMAT}" '.format == $format' > /dev/null 2>&1 <<< "${body}"; then
    base="${source%%\?*}"
    base="${base%/*}"
    jq -r --arg base "${base}" '[(.block_height | tostring), (.created_at | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601 | tostring),
      (.size_bytes | tostring), .sha256, .file, "url", ($base + "/" + .file)] | join("\t")' <<< "${body}" 2> /dev/null \
      || warn "${source}: a manifest that cannot be read; skipped"
  elif jq -e '.files | type == "array"' > /dev/null 2>&1 <<< "${body}"; then
    jq -r '[.files[] | select(.type == "mainnet-pruned")] | max_by(.block_height) // empty
      | [(.block_height | tostring), (.created_at | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601 | tostring),
        (.size_bytes | tostring), .sha256, .display_name, "liquify", .id] | join("\t")' <<< "${body}" 2> /dev/null \
      || warn "${source}: a list that cannot be read; skipped"
  else
    warn "${source}: neither a manifest (${MANIFEST_FORMAT}) nor Liquify's list; skipped"
  fi
}

# The archive to take: the highest block over every source (the earlier source on a tie), its fields checked.
pick() {
  local source line best="" best_height=-1 height created size sha name kind locator list=()
  # Split on commas and blanks, no globbing (a URL's `?`).
  read -r -a list <<< "${1//,/ }"
  for source in "${list[@]}"; do
    while IFS= read -r line; do
      [ -n "${line}" ] || continue
      IFS=$'\t' read -r height created size sha name kind locator <<< "${line}"
      if ! [[ "${height}" =~ ^[0-9]{1,12}$ && "${created}" =~ ^[0-9]{1,12}$ && "${size}" =~ ^[0-9]{1,15}$ && "${sha}" =~ ^[0-9a-f]{64}$ \
        && "${name}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.tar\.gz$ ]]; then
        warn "${source}: an archive with fields out of form; skipped"
        continue
      fi
      case "${kind}" in
        url) [[ "${locator}" =~ ^https://[A-Za-z0-9._~:/%+-]+$ ]] || { warn "${source}: an archive URL out of form; skipped"; continue; } ;;
        liquify) [[ "${locator}" =~ ^[0-9a-f-]{36}$ ]] || { warn "${source}: a file id out of form; skipped"; continue; } ;;
        *) continue ;;
      esac
      if [ "${height}" -gt "${best_height}" ]; then best="${line}"; best_height="${height}"; fi
    done < <(read_source "${source}")
  done
  [ -n "${best}" ] || return 1
  printf '%s\n' "${best}"
}

archive_url() {
  case "$1" in
    url) printf '%s\n' "$2" ;;
    liquify) fetch_post "${LIQUIFY_API}/files/$2/download-url" 2> /dev/null | jq -r '.urls // {} | to_entries | first.value // empty' 2> /dev/null || true ;;
  esac
}

# The archive in $3, $4 bytes: continued while it grows; STALL_TRIES tries in a row without a byte end it.
fetch_archive() {
  local kind="$1" locator="$2" file="$3" size="$4" stalls=0 before after url
  while :; do
    before="$(probe_size "${file}")"
    [ "${before}" -lt "${size}" ] || break
    url="$(archive_url "${kind}" "${locator}")"
    if [[ "${url}" =~ ^https:// ]]; then download "${url}" "${file}" 2> /dev/null || true; fi
    after="$(probe_size "${file}")"
    say "downloaded $(gib "${after}") of $(gib "${size}")"
    if [ "${after}" -le "${before}" ]; then
      stalls=$((stalls + 1))
      [ "${stalls}" -lt "${STALL_TRIES}" ] || die "the download made no progress in ${STALL_TRIES} tries; what it has stays in ${file} (install.sh snapshot again continues it); THORNode was not touched"
      pause 30
    else
      stalls=0
    fi
  done
}

RESTORE_STAGE=before
STOPPED=""
on_stop() {
  # During the restore a stop waits until THORNode runs again (on the new data or the old); before it, the run just ends.
  if [ "${RESTORE_STAGE}" = restore ]; then STOPPED=1; return 0; fi
  exit 1
}

main() {
  local mode=run
  case "${1:-}" in --check) mode=check ;; '') ;; *) die "unknown option $1 (--check)" ;; esac
  [ "$(probe_uid)" = 0 ] || die "run as root (sudo): the box's settings and THORNode's data are root's; nothing was read or changed"
  [ "$(setting BOX_THORNODE box)" = box ] || die "THORNode is external (BOX_THORNODE=external): not this box's to replace; nothing was changed"
  local data sources max_age critical home
  data="$(setting BOX_DATA /var/lib/redacted-hops)"
  sources="$(setting BOX_SNAPSHOT_SOURCES "${DEFAULT_SOURCES}")"
  max_age="$(setting BOX_SNAPSHOT_MAX_AGE_HOURS 72)"
  critical="$(setting BOX_DISK_CRITICAL_GIB 60)"
  [[ "${max_age}" =~ ^[0-9]{1,6}$ ]] || die "BOX_SNAPSHOT_MAX_AGE_HOURS must be a whole number of hours"
  [[ "${critical}" =~ ^[0-9]{1,6}$ ]] || die "BOX_DISK_CRITICAL_GIB must be a whole number"
  home="${data}/thornode"
  [ -d "${home}" ] || die "no THORNode data in ${home}"

  local holder
  if holder="$(lock_holder)"; then die "a rolling resync or another snapshot restore is running (pid ${holder}); nothing was changed"; fi

  local picked height created size sha name kind locator age
  picked="$(pick "${sources}")" || die "no source offers an archive (BOX_SNAPSHOT_SOURCES: ${sources}); THORNode was not touched"
  IFS=$'\t' read -r height created size sha name kind locator <<< "${picked}"
  age=$(( ($(probe_now) - created) / 3600 ))
  [ "${age}" -le "${max_age}" ] || die "the newest archive (block ${height}, ${name}) is ${age} hours old, more than BOX_SNAPSHOT_MAX_AGE_HOURS (${max_age}); THORNode was not touched"

  local file have need free
  file="${data}/snapshot/${name}"
  have="$(probe_size "${file}")"
  [ "${have}" -le "${size}" ] || have=0
  need=$(( size - have + UNPACK_FACTOR * size + critical * 1073741824 ))
  free="$(probe_free_bytes "${data}")"
  [[ "${free}" =~ ^[0-9]+$ ]] || die "the free space on the data disk cannot be read"
  say "the archive: block ${height}, ${age} hours old, $(gib "${size}") (${name}, $([ "${kind}" = liquify ] && echo "Liquify" || echo "${locator%/*}/"))"
  if [ "${free}" -lt "${need}" ]; then
    die "$(gib "${free}") free on the data disk; the download, its unpacking (${UNPACK_FACTOR} times its size) and the disk guard's critical line (${critical} GiB) need $(gib "${need}"); THORNode was not touched"
  fi
  if [ "${mode}" = check ]; then say "room: $(gib "${free}") free, $(gib "${need}") needed; install.sh snapshot takes it"; return 0; fi

  install -d -m 0755 "$(dirname "${RESYNC_LOCK}")"
  if ! mkdir -m 0700 "${RESYNC_LOCK}" 2> /dev/null; then
    if holder="$(lock_holder)"; then die "a rolling resync or another snapshot restore is running (pid ${holder}); nothing was changed"; fi
    rm -rf "${RESYNC_LOCK}"
    mkdir -m 0700 "${RESYNC_LOCK}"
  fi
  printf '%s\n' "$$" > "${RESYNC_LOCK}/pid"
  process_id "$$" > "${RESYNC_LOCK}/id"
  # shellcheck disable=SC2064
  trap "rm -rf '${RESYNC_LOCK}'" EXIT
  trap on_stop HUP INT TERM

  # Downloads of other archives (an older one that never finished) go first: their room is counted as free above only for this one.
  install -d -m 0700 "${data}/snapshot"
  find "${data}/snapshot" -mindepth 1 -maxdepth 1 ! -name "${name}" -exec rm -rf {} +
  [ "$(probe_size "${file}")" -le "${size}" ] || rm -f "${file}"
  fetch_archive "${kind}" "${locator}" "${file}" "${size}"
  [ "$(probe_size "${file}")" = "${size}" ] || { rm -f "${file}"; die "the archive is not ${size} bytes: removed; THORNode was not touched"; }
  say "checking its SHA-256 (minutes)"
  [ "$(probe_sha256 "${file}")" = "${sha}" ] || { rm -f "${file}"; die "the archive's SHA-256 is not the published one: removed; THORNode was not touched"; }

  local aside="${data}/thornode.before-snapshot" unpacked="${data}/thornode.snapshot"
  rm -rf "${aside}" "${unpacked}"
  install -d -m 0700 "${aside}"
  install -d -m 0700 -o "${UNPACK_UID}" -g "${UNPACK_UID}" "${unpacked}"
  if ! can_unpack_into "${unpacked}"; then
    rm -rf "${aside}" "${unpacked}"
    die "the account that unpacks (uid ${UNPACK_UID}) cannot reach ${unpacked}: a directory above it lets no other account pass (chmod o+x); THORNode was not touched, the archive stays in ${file}"
  fi
  RESTORE_STAGE=restore
  say "THORNode stops for the restore (it runs again in minutes)"
  stop_thornode
  if [ -e "${home}/data" ]; then mv "${home}/data" "${aside}/data"; fi
  say "unpacking (minutes)"
  if ! unpack "${file}" "${unpacked}" || [ ! -e "${unpacked}/data/state.db" ]; then
    rm -rf "${unpacked}" "${home:?}/data"
    if [ -e "${aside}/data" ]; then mv "${aside}/data" "${home}/data"; fi
    rm -rf "${aside}"
    start_thornode || true
    die "the archive could not be unpacked (or holds no data/state.db); THORNode runs on its data as before. The archive stays in ${file}: install.sh snapshot again uses it"
  fi
  own_unpacked "${unpacked}/data"
  mv "${unpacked}/data" "${home}/data"
  rm -rf "${unpacked}"
  if [ -f "${aside}/data/priv_validator_state.json" ]; then
    cp -p "${aside}/data/priv_validator_state.json" "${home}/data/priv_validator_state.json"
  else
    printf '{"height":"0","round":0,"step":0}\n' > "${home}/data/priv_validator_state.json"
  fi
  rm -f "${home}/.box-first-sync"
  # The rolling resync counts its days from the config's genesis (rolling-resync.sh, probe_synced_at): from this restore.
  if [ -f "${home}/config/genesis.json" ]; then touch "${home}/config/genesis.json"; fi
  # The disk guard's free-space samples end here: it measures the growth per day against a sample of the last 6 to 36 hours,
  # and the restore's step (the archive, the data) is no growth (disk-guard.sh starts its estimate again from its next run).
  rm -f "${GUARD_STATE}/samples"
  start_thornode
  RESTORE_STAGE=after
  rm -rf "${aside}"
  rm -f "${file}"
  say "THORNode starts from block ${height} and follows the chain from there (install.sh status shows how far it is)"
  [ -z "${STOPPED}" ] || exit 1
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
