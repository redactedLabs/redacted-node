#!/usr/bin/env bash
# Puts a published THORNode snapshot into the box's data directory and, with --then-start, starts THORNode and Midgard.
#
#   restore-thornode.sh [--then-start] [--force]
#
# Which snapshot. The newest one of Liquify's snapshot service (snapshot-api.liquify.com, the service node-launcher's own restore script
# offers) of the type BOX_SNAPSHOT_TYPE (default mainnet-pruned), taken at a height from which the pinned THORNode version runs, with the
# SHA-256 the service publishes for it. The checksum is checked before anything is unpacked. The archive snapshot (mainnet-archive) has
# no published checksum: BOX_SNAPSHOT_ALLOW_UNVERIFIED=1 says that you take it without one. README.md ("Snapshots") says what a snapshot
# is trusted for and what it is not.
#
# It can be stopped and run again: the download continues where it stopped, and a finished restore is left as it is (--force starts over).
# Run it where it can go on when your connection drops: install.sh starts it as the systemd unit redacted-box-restore.
set -euo pipefail
# A failing command stops a command substitution too (`x="$(f)"`), as it does anywhere else in the script (bash 4.4 and later).
shopt -s inherit_errexit 2> /dev/null || true

BOX_HOME="${BOX_HOME:-/opt/redacted-box}"
SNAPSHOT_API="${BOX_SNAPSHOT_API:-https://snapshot-api.liquify.com}"
SNAPSHOT_NETWORK=thorchain
SNAPSHOT_TYPE="${BOX_SNAPSHOT_TYPE:-mainnet-pruned}"
# docker-compose.yml runs THORNode mainnet-3.22.0. node-launcher's thornode-stack/mainnet.yaml runs that version from this height on and an
# older one before it, and one binary cannot replay both: a snapshot from before this height is refused, never started.
THORNODE_FROM_HEIGHT=29048000
# Room beyond the archive's own size, in GiB, that the unpacked snapshot and the first weeks of growth need (an estimate, not measured).
HEADROOM_GIB="${BOX_SNAPSHOT_HEADROOM_GIB:-400}"
# The service's download addresses are good for ten minutes (its answer says expiresInSeconds), and a download takes hours: when aria2c
# stops (an address that expired among them), fresh ones are asked for and the download goes on from what it has, this many times.
DOWNLOAD_ATTEMPTS=12

say() { printf 'redacted-box: %s\n' "$*"; }
die() { printf 'redacted-box: %s\n' "$*" >&2; exit 1; }

# The compose project of the box (the same words as install.sh).
compose() { docker compose --project-directory "${BOX_HOME}" -f "${BOX_HOME}/docker-compose.yml" --env-file "${BOX_HOME}/.env" "$@"; }

# The value of NAME in the box's .env (a line NAME=value; nothing is sourced).
env_value() { { sed -n -E "s/^$1=(.*)\$/\\1/p" "${BOX_HOME}/.env" 2> /dev/null | tail -n 1; } || true; }

# The listing of the service for the snapshot type (JSON).
listing() {
  curl --fail --show-error --silent --proto '=https' --tlsv1.2 --max-time 60 \
    "${SNAPSHOT_API}/files/by-network/${SNAPSHOT_NETWORK}?type=${SNAPSHOT_TYPE}"
}

# The newest snapshot this box can use, from a listing on stdin: one line, tab separated: id, height, size in bytes, SHA-256 (empty when the
# service publishes none and BOX_SNAPSHOT_ALLOW_UNVERIFIED=1). Nothing is printed when none qualifies.
pick_snapshot() {
  jq -r --argjson minimum "${THORNODE_FROM_HEIGHT}" --arg unverified "${BOX_SNAPSHOT_ALLOW_UNVERIFIED:-0}" '
    [ .files[]?
      | select((.block_height | type) == "number" and .block_height >= $minimum)
      | select($unverified == "1" or ((.sha256 // "") | test("^[0-9a-f]{64}$"))) ]
    | sort_by(-.block_height) | .[0]
    | if . == null then empty else [.id, (.block_height | tostring), ((.size_bytes // 0) | tostring),
        (if ((.sha256 // "") | test("^[0-9a-f]{64}$")) then .sha256 else "" end)] | @tsv end'
}

# The newest height the listing names, whatever else it says (for the message when none qualifies).
newest_height() { jq -r '[.files[]?.block_height | select(type == "number")] | max // "none"'; }

# The https download addresses the service gives for a file id, one per line.
download_urls() {
  local response
  response="$(curl --fail --show-error --silent --proto '=https' --tlsv1.2 --max-time 60 -X POST "${SNAPSHOT_API}/files/$1/download-url")"
  printf '%s' "${response}" | jq -r '.urls // {} | to_entries[] | .value' | while IFS= read -r url; do
    case "${url}" in
      https://*) printf '%s\n' "${url}" ;;
      *) die "the service gave an address that is not https; nothing is downloaded" ;;
    esac
  done
}

# The kind of archive an address names: tar.zst, tar.lz4 or tar.gz.
archive_extension() {
  local path="${1%%\?*}"
  case "${path}" in
    *.tar.zst) echo tar.zst ;;
    *.tar.lz4) echo tar.lz4 ;;
    *.tar.gz) echo tar.gz ;;
    *) die "an archive of a kind this script does not unpack: ${path##*/}" ;;
  esac
}

# download DIRECTORY NAME URL...: all the addresses are mirrors of one file; a stopped download continues.
download() {
  local directory="$1" name="$2"
  shift 2
  aria2c --split=16 --max-concurrent-downloads=16 --max-connection-per-server=16 --continue=true --allow-overwrite=true \
    --min-split-size=100M --check-certificate=true --file-allocation=falloc --console-log-level=warn --summary-interval=120 --show-console-readout=false \
    --dir "${directory}" --out "${name}" "$@"
}

# verify FILE SHA256: nothing is unpacked from a file that is not what the service published.
verify() {
  printf '%s  %s\n' "$2" "$1" | sha256sum --check --status
}

# unpack ARCHIVE EXTENSION DIRECTORY: the files keep their modes and belong to root, as the archive's builder's account means nothing here.
unpack() {
  local archive="$1" extension="$2" directory="$3"
  case "${extension}" in
    tar.zst) zstd --decompress --stdout "${archive}" | tar --extract --no-same-owner --directory "${directory}" ;;
    tar.lz4) lz4 --decompress --stdout "${archive}" | tar --extract --no-same-owner --directory "${directory}" ;;
    tar.gz) gzip --decompress --stdout "${archive}" | tar --extract --no-same-owner --directory "${directory}" ;;
    *) die "an archive of a kind this script does not unpack: ${extension}" ;;
  esac
}

# restore_into ARCHIVE EXTENSION HOME: THORNode's home directory after the snapshot. What belongs to this node stays its own: the
# snapshot's data replaces data/, but its configuration and keys (they are its source's) are not kept, and the signing state starts empty.
restore_into() {
  local archive="$1" extension="$2" home="$3"
  # Everything below removes under ${home}: it is never empty and never the root.
  if [ -z "${home}" ] || [ "${home}" = / ]; then die "restore_into needs THORNode's home directory"; fi
  mkdir -p "${home}"
  # A stopped run may have left this node's configuration aside: it comes back first.
  if [ -d "${home}/config.keep" ]; then
    if [ -d "${home}/config" ]; then die "${home}/config and ${home}/config.keep both exist; look at them, and remove config.keep"; fi
    mv "${home}/config.keep" "${home}/config"
  fi
  if [ -d "${home}/config" ]; then mv "${home}/config" "${home}/config.keep"; fi
  if [ -f "${home}/data/priv_validator_state.json" ] && [ ! -f "${home}/priv_validator_state.json.keep" ]; then
    cp -p "${home}/data/priv_validator_state.json" "${home}/priv_validator_state.json.keep"
  fi
  rm -rf "${home}/data"
  unpack "${archive}" "${extension}" "${home}"
  if [ ! -d "${home}/data" ]; then
    die "the archive holds no data directory (it holds: $(ls -A "${home}" | tr '\n' ' '))"
  fi
  rm -rf "${home}/config"
  if [ -d "${home}/config.keep" ]; then mv "${home}/config.keep" "${home}/config"; fi
  # The compiled wasm modules are machine-local: they are compiled again here from the stored code (node-launcher's restore does the same).
  rm -rf "${home}/data/wasm/cache"
  if [ -f "${home}/priv_validator_state.json.keep" ]; then
    mv "${home}/priv_validator_state.json.keep" "${home}/data/priv_validator_state.json"
  else
    printf '{"height":"0","round":0,"step":0}\n' > "${home}/data/priv_validator_state.json"
  fi
}

# The free room, in GiB, of the file system that holds PATH.
free_gib() { df -Pk "$1" | awk 'NR == 2 { print int($4 / 1048576) }'; }

restore() {
  local force="$1" box_data home marker restoring directory
  box_data="${BOX_DATA:-$(env_value BOX_DATA)}"
  [ -n "${box_data}" ] || die "BOX_DATA is not set and ${BOX_HOME}/.env does not name it (run install.sh first)"
  home="${box_data}/thornode"
  marker="${home}/.restored-snapshot"
  restoring="${home}/.restoring-snapshot"
  directory="${box_data}/snapshot"
  mkdir -p "${home}" "${directory}"

  if [ -f "${marker}" ] && [ "${force}" != 1 ]; then
    say "THORNode's data is already restored ($(tr '\n' ' ' < "${marker}"))"
    return 0
  fi
  if [ -d "${home}/data" ] && [ -n "$(ls -A "${home}/data")" ] && [ ! -f "${restoring}" ] && [ "${force}" != 1 ]; then
    die "${home}/data holds data that this script did not restore (a node that ran from the start, for one). --force replaces it with the snapshot."
  fi

  local chosen id height size sha256
  chosen="$(listing | pick_snapshot)" || die "the snapshot service did not answer (${SNAPSHOT_API}); nothing was changed"
  if [ -z "${chosen}" ]; then
    local newest
    newest="$(listing | newest_height)" || newest=unknown
    die "no ${SNAPSHOT_TYPE} snapshot qualifies: the newest is at height ${newest}; the pinned THORNode version needs one from ${THORNODE_FROM_HEIGHT}" \
      "on, and one whose SHA-256 the service publishes (BOX_SNAPSHOT_ALLOW_UNVERIFIED=1 takes one without)"
  fi
  IFS=$'\t' read -r id height size sha256 <<< "${chosen}"
  say "snapshot ${id}: ${SNAPSHOT_TYPE} at height ${height}, $((size / 1073741824)) GiB${sha256:+, SHA-256 ${sha256}}"
  [ -n "${sha256}" ] || say "this snapshot has no published checksum: its content is taken on the service's word"

  local needed=$((size / 1073741824 + HEADROOM_GIB)) available
  available="$(free_gib "${directory}")"
  if [ "${available}" -lt "${needed}" ]; then
    die "${directory} has ${available} GiB free; this restore needs about ${needed} GiB (the archive and room to unpack it)"
  fi

  local urls extension name archive url attempt=1
  local -a mirrors=()
  # The addresses, as the service gives them now (fresh each time this is called): the kind of archive is what they name.
  fetch_mirrors() {
    urls="$(download_urls "${id}")"
    mirrors=()
    while IFS= read -r url; do
      if [ -n "${url}" ]; then mirrors+=("${url}"); fi
    done <<< "${urls}"
    [ "${#mirrors[@]}" -gt 0 ] || die "the service gave no download address"
  }
  fetch_mirrors
  extension="$(archive_extension "${mirrors[0]}")"
  name="${height}.${extension}"
  archive="${directory}/${name}"
  # A file that is whole already (a run that stopped after the download) is not fetched again.
  if [ -n "${sha256}" ] && [ -f "${archive}" ] && [ ! -f "${archive}.aria2" ] && verify "${archive}" "${sha256}"; then
    say "${name} is downloaded already and matches the published checksum"
  else
    until download "${directory}" "${name}" "${mirrors[@]}"; do
      attempt=$((attempt + 1))
      [ "${attempt}" -le "${DOWNLOAD_ATTEMPTS}" ] || die "the download stopped ${DOWNLOAD_ATTEMPTS} times; run this again to go on from what is downloaded"
      say "the download stopped; asking for fresh addresses and going on from what is downloaded (attempt ${attempt} of ${DOWNLOAD_ATTEMPTS})"
      fetch_mirrors
    done
    if [ -n "${sha256}" ]; then
      say "checking the download against the published checksum"
      verify "${archive}" "${sha256}" || die "the download is not the file the service published (SHA-256 differs); it is left at ${archive}, and nothing was unpacked"
    fi
  fi

  # THORNode stops only now, just before its data is replaced: the download does not need it down.
  if [ -f "${BOX_HOME}/docker-compose.yml" ]; then compose stop thornode midgard > /dev/null 2>&1 || true; fi
  say "unpacking into ${home} (this takes a while)"
  rm -f "${marker}"
  : > "${restoring}"
  restore_into "${archive}" "${extension}" "${home}"
  rm -f "${archive}" "${archive}.aria2" "${restoring}"
  printf 'height=%s\nid=%s\nsha256=%s\n' "${height}" "${id}" "${sha256:-none}" > "${marker}"
  say "restored: height ${height}"
}

main() {
  local then_start=0 force=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --then-start) then_start=1 ;;
      --force) force=1 ;;
      -h | --help) sed -n '2,$ { /^#/!q; s/^# \{0,1\}//; p; }' "${BASH_SOURCE[0]}"; return 0 ;;
      *) die "unknown option: $1 (usage: restore-thornode.sh [--then-start] [--force])" ;;
    esac
    shift
  done
  [ "$(id -u)" = 0 ] || die "run as root (sudo ${BASH_SOURCE[0]})"
  restore "${force}"
  if [ "${then_start}" = 1 ]; then
    say "starting THORNode and Midgard"
    compose up -d thornode midgard
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
