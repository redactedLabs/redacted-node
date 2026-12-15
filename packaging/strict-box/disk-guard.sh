#!/usr/bin/env bash
# The Strict box's disk guard (redacted-hops-diskguard.timer runs it every 5 minutes, as root). THORNode's transaction index grows
# every day (about 0.65 GB a day, measured on mainnet; CometBFT 0.38 never prunes it; the rolling resync starts it small again every
# BOX_RESYNC_DAYS), its blocks are a window (7.4 GB) by default or every block (0.82 GB a day more) with BOX_HISTORY=since-start,
# and LevelDB that meets a full disk can be left damaged. The guard sees it coming and degrades step by step:
#
#   ok        free space above BOX_DISK_LOW_GIB and, at the measured growth, more than BOX_DISK_WARN_DAYS days left.
#   low       below BOX_DISK_LOW_GIB (default 150 GiB) or fewer than BOX_DISK_WARN_DAYS (30) days left (back to ok only with
#             BOX_DISK_WARN_HYSTERESIS_DAYS (3) days more, so an estimate that wobbles at the line does not flap): an alert; the node's
#             GET /health says `degraded` (a status page shows it). `install.sh resync --rolling` (a new state sync beside the
#             running THORNode: the transaction index is small again, the own-funds index continues), or grow the disk.
#   critical  below BOX_DISK_CRITICAL_GIB (60): an alert; the node takes no new blobs (507 DISK_LOW), everything else goes on.
#   stopped   below BOX_DISK_STOP_GIB (25): THORNode is stopped cleanly (its 2 minutes of grace) before the disk fills; the node
#             answers `down` (503) and clients use another node. Started again by the guard itself once free space is back
#             above BOX_DISK_CRITICAL_GIB. While the rolling resync's second THORNode (thornode-next) runs, it goes first: stopped
#             when a resync holds it (the resync gives up at its next look and removes it), removed with its data when it is a
#             leftover; the level is critical and THORNode keeps serving; the next run stops THORNode if there is still no room.
#             POST-REVIEW2-FIX node: a leftover (no resync holds the lock; its container running or not, or its data) is removed
#             already below BOX_DISK_CRITICAL_GIB, before THORNode is ever stopped.
#
# It reads the file systems of the box's data, Docker's own directory and the node's state, and counts the one with the least
# room. Its reading goes to /run/redacted-hops/disk.json (HOPS_DISK_STATUS_FILE: the node's health reads it), its alerts to the
# journal (`journalctl -t redacted-hops-disk`) and, when BOX_ALERT_WEBHOOK names one, to your own https endpoint (fixed text:
# the level, the free GiB, the days left, the box's domain). Every system fact is a function, so that a test can say another.
set -euo pipefail
shopt -s inherit_errexit 2> /dev/null || true

BOX_HOME="${BOX_HOME:-/opt/redacted-hops}"
STATUS_DIR="${BOX_STATUS_DIR:-/run/redacted-hops}"
GUARD_STATE="${BOX_GUARD_STATE:-/var/lib/redacted-hops-guard}"
# POST-REVIEW2-FIX node: the rolling resync's lock (rolling-resync.sh), under /run, and where a process's identity is read.
RESYNC_LOCK="${BOX_RESYNC_LOCK:-/run/redacted-hops/resync.lock}"
PROC_DIR="${BOX_PROC_DIR:-/proc}"

env_value() { { sed -n -E "s/^$1=(.*)\$/\\1/p" "${BOX_HOME}/.env" 2> /dev/null | tail -n 1; } || true; }
setting() { local value="${!1:-$(env_value "$1")}"; printf '%s' "${value:-$2}"; }

probe_now() { date +%s; }
# Free and whole size in KiB of the file system holding the path (or the nearest directory above it that exists).
probe_df() {
  local path="$1"
  while [ ! -e "${path}" ] && [ "${path}" != / ]; do path="$(dirname "${path}")"; done
  df -Pk "${path}" | awk 'NR == 2 { print $4, $2 }'
}
compose() { docker compose --project-directory "${BOX_HOME}" -f "${BOX_HOME}/docker-compose.yml" --env-file "${BOX_HOME}/.env" "$@"; }
# This box's own THORNode (BOX_THORNODE=box: its compose service), or an external one (BOX_THORNODE=external): the container
# BOX_THORNODE_CONTAINER names, stopped with the same 2 minutes of grace; with no container name the guard can stop nothing
# (can_stop_thornode fails) and only reports, and whether THORNode runs is whether its RPC answers.
external_thornode() { [ "$(setting BOX_THORNODE box)" = external ]; }
thornode_container() { setting BOX_THORNODE_CONTAINER ''; }
can_stop_thornode() { ! external_thornode || [ -n "$(thornode_container)" ]; }
thornode_running() {
  if ! external_thornode; then [ -n "$(compose ps --status running --quiet thornode 2> /dev/null)" ]
  elif [ -n "$(thornode_container)" ]; then [ "$(docker inspect --format '{{.State.Running}}' "$(thornode_container)" 2> /dev/null)" = true ]
  else [ -n "$(curl --silent --max-time 10 "$(setting BOX_THORNODE_RPC http://127.0.0.1:27147)/status" 2> /dev/null | jq -r '.result.sync_info.latest_block_height // empty' 2> /dev/null)" ]
  fi
}
stop_thornode() { if external_thornode; then docker stop --time 120 "$(thornode_container)" > /dev/null; else compose stop thornode; fi; }
start_thornode() { if external_thornode; then docker start "$(thornode_container)" > /dev/null; else compose start thornode; fi; }
# The rolling resync's second THORNode (rolling-resync.sh, this box's own THORNode only; POST-REVIEW1-FIX node): whether it runs,
# whether a resync holds it (the resync's lock names a live process), stopping it, and removing a leftover one with its data (its
# data only while ${BOX_DATA}/thornode is there: a switch cut off between its two moves leaves the only data in thornode-next).
next_running() { ! external_thornode && [ -n "$(compose --profile resync ps --status running --quiet thornode-next 2> /dev/null)" ]; }
# POST-REVIEW2-FIX node (review 2, disk-guard.sh:59, rolling-resync.sh:127-130): a resync holds its second THORNode while the lock names
# the process it recorded (rolling-resync.sh's resync_holder, the same check: pid and identity, this boot's id and the process's start;
# a lock an earlier package wrote in ${GUARD_STATE} while its pid runs rolling-resync.sh). Before: `kill -0` on the lock's pid, so a
# lock a kill -9 or a reset left (on disk, kept across a reboot) with a pid another process got made the guard stop a leftover second
# THORNode as a running resync's (data kept) and, at its next run, THORNode.
process_id() {
  local stat boot
  stat="$(cat "${PROC_DIR}/$1/stat" 2> /dev/null)" && boot="$(cat "${PROC_DIR}/sys/kernel/random/boot_id" 2> /dev/null)" || return 0
  [ -n "${stat}" ] && [ -n "${boot}" ] || return 0
  printf '%s %s\n' "${boot}" "$(printf '%s' "${stat##*) }" | awk '{ print $20 }')"
}
process_cmd() { tr '\0' ' ' < "${PROC_DIR}/$1/cmdline" 2> /dev/null || true; }
resync_live() {
  local pid id
  pid="$(cat "${RESYNC_LOCK}/pid" 2> /dev/null || true)"
  id="$(cat "${RESYNC_LOCK}/id" 2> /dev/null || true)"
  if [[ "${pid}" =~ ^[0-9]+$ ]] && [ -n "${id}" ] && [ "$(process_id "${pid}")" = "${id}" ]; then return 0; fi
  pid="$(cat "${GUARD_STATE}/resync.lock/pid" 2> /dev/null || true)"
  [[ "${pid}" =~ ^[0-9]+$ ]] && [[ "$(process_cmd "${pid}")" == *rolling-resync.sh* ]]
}
# POST-REVIEW2-FIX node (review 2, install.sh:679): a second THORNode no resync holds: its container (running or stopped) or its data
# (counted only while ${BOX_DATA}/thornode is there, as remove_next removes it only then).
next_left_over() {
  local data
  external_thornode && return 1
  resync_live && return 1
  data="$(setting BOX_DATA /var/lib/redacted-hops)"
  [ -n "$(compose --profile resync ps -a --quiet thornode-next 2> /dev/null)" ] || { [ -d "${data}/thornode" ] && [ -e "${data}/thornode-next" ]; }
}
stop_next() { compose --profile resync stop thornode-next > /dev/null; }
remove_next() {
  local data
  data="$(setting BOX_DATA /var/lib/redacted-hops)"
  compose --profile resync rm -s -f thornode-next > /dev/null
  if [ -d "${data}/thornode" ]; then rm -rf "${data:?}/thornode-next"; fi
}
alert() {
  logger -t redacted-hops-disk -p user.warning -- "$1" 2> /dev/null || printf 'redacted-hops-disk: %s\n' "$1" >&2
  local webhook
  webhook="$(setting BOX_ALERT_WEBHOOK '')"
  if [[ "${webhook}" =~ ^https://[A-Za-z0-9._~:/?\&=%+-]+$ ]]; then
    curl --silent --show-error --max-time 10 --proto '=https' --tlsv1.2 -H 'content-type: application/json' \
      --data "$(jq -cn --arg text "$1" '{text: $text}')" "${webhook}" > /dev/null 2>&1 || true
  fi
}

gib() { awk -v kib="$1" 'BEGIN { printf "%.1f", kib / 1048576 }'; }

# The least free room (KiB) and its file system's size among the box's paths.
least_free() {
  local best_free="" best_size="" path free size
  local pair
  for path in "$(setting BOX_DATA /var/lib/redacted-hops)" /var/lib/docker /var/lib/redacted-node "$(setting BOX_THORNODE_DATA '')"; do
    [ -n "${path}" ] || continue
    pair="$(probe_df "${path}" 2> /dev/null)" || continue
    read -r free size <<< "${pair}"
    [[ "${free:-}" =~ ^[0-9]+$ ]] && [[ "${size:-}" =~ ^[0-9]+$ ]] || continue
    if [ -z "${best_free}" ] || [ "${free}" -lt "${best_free}" ]; then best_free="${free}"; best_size="${size}"; fi
  done
  [ -n "${best_free}" ] || return 1
  printf '%s %s\n' "${best_free}" "${best_size}"
}

# Free-space samples (one "epoch free_kib" a run, eight days kept) and the use per day over the last day: the oldest sample
# within 36 hours that is at least 6 hours old. Nothing (empty) while there is no such sample or the disk did not fill.
record_sample() {
  local now="$1" free="$2" file="${GUARD_STATE}/samples"
  install -d -m 0700 "${GUARD_STATE}"
  { [ -f "${file}" ] && awk -v cut="$((now - 8 * 86400))" '$1 >= cut' "${file}"; printf '%s %s\n' "${now}" "${free}"; } > "${file}.new"
  mv "${file}.new" "${file}"
}
growth_kib_per_day() {
  local now="$1" free="$2" file="${GUARD_STATE}/samples"
  [ -f "${file}" ] || return 0
  awk -v now="${now}" -v free="${free}" '
    $1 <= now - 21600 && $1 >= now - 129600 && !found { then = $1; was = $2; found = 1 }
    END { if (found && was > free) printf "%d", (was - free) * 86400 / (now - then) }' "${file}"
}

write_status() {
  local level="$1" free="$2" size="$3" growth="$4" days="$5" running="$6" now="$7"
  install -d -m 0755 "${STATUS_DIR}"
  jq -cn --arg level "${level}" --argjson free "$(gib "${free}")" --argjson size "$(gib "${size}")" \
    --arg growth "${growth}" --arg days "${days}" --arg thornode "${running}" --argjson at "${now}" '
    {level: $level, free_gib: $free, size_gib: $size}
    + (if $growth == "" then {} else {growth_gib_per_day: ($growth | tonumber)} end)
    + (if $days == "" then {} else {days_left: ($days | tonumber)} end)
    + {thornode: $thornode, at: $at}' > "${STATUS_DIR}/disk.json.new"
  chmod 0644 "${STATUS_DIR}/disk.json.new"
  mv "${STATUS_DIR}/disk.json.new" "${STATUS_DIR}/disk.json"
}

main() {
  local low critical stop warn_days hysteresis warn_line now free size growth="" days="" level running=running previous domain alerted_now=0
  low="$(setting BOX_DISK_LOW_GIB 150)"
  critical="$(setting BOX_DISK_CRITICAL_GIB 60)"
  stop="$(setting BOX_DISK_STOP_GIB 25)"
  warn_days="$(setting BOX_DISK_WARN_DAYS 30)"
  hysteresis="$(setting BOX_DISK_WARN_HYSTERESIS_DAYS 3)"
  for value in "${low}" "${critical}" "${stop}" "${warn_days}" "${hysteresis}"; do [[ "${value}" =~ ^[0-9]{1,6}$ ]] || { echo "disk-guard: the thresholds must be whole numbers" >&2; exit 1; }; done
  [ "${stop}" -lt "${critical}" ] && [ "${critical}" -lt "${low}" ] || { echo "disk-guard: BOX_DISK_STOP_GIB < BOX_DISK_CRITICAL_GIB < BOX_DISK_LOW_GIB is required" >&2; exit 1; }
  domain="$(setting BOX_DOMAIN 'this box')"
  now="$(probe_now)"
  local pair
  if ! pair="$(least_free)"; then
    alert "disk guard on ${domain}: cannot read the free space of the box's disks"
    exit 1
  fi
  read -r free size <<< "${pair}"
  growth="$(growth_kib_per_day "${now}" "${free}")"
  record_sample "${now}" "${free}"
  if [ -n "${growth}" ] && [ "${growth}" -gt 0 ]; then
    days="$(awk -v free="${free}" -v floor="$((critical * 1048576))" -v rate="${growth}" 'BEGIN { d = (free - floor) / rate; printf "%d", (d < 0 ? 0 : d) }')"
  fi
  previous="$(cat "${GUARD_STATE}/level" 2> /dev/null || echo ok)"
  # The days-left line with hysteresis: a box already at low or worse needs `hysteresis` days more than the line to be ok again.
  # The growth is an estimate over the last day of samples and moves by a day or two between runs; without this the VPS's guard
  # went low, ok, low within two hours on 2026-10-21 (days_left 29 to 30 at a line of 30).
  warn_line="${warn_days}"
  case "${previous}" in low | critical | stopped) warn_line=$((warn_days + hysteresis)) ;; esac
  local stopped_marker="${GUARD_STATE}/thornode-stopped"
  if [ "${free}" -lt "$((stop * 1048576))" ] && ! can_stop_thornode; then
    # An external THORNode this guard cannot stop (no BOX_THORNODE_CONTAINER): the worst it can say is critical, every run.
    level=critical
    alert "disk guard on ${domain}: $(gib "${free}") GiB free, below ${stop} GiB, and the external THORNode is not this guard's to stop: stop it yourself before the disk fills"
    alerted_now=1
    thornode_running || running=stopped
  elif [ "${free}" -lt "$((stop * 1048576))" ] && next_running; then
    # The rolling resync's second THORNode goes before the first: THORNode keeps serving this run.
    level=critical
    if resync_live; then
      alert "disk guard on ${domain}: $(gib "${free}") GiB free, below ${stop} GiB: stopping the rolling resync's second THORNode first (the resync gives up and removes it); THORNode keeps running"
      stop_next || true
    else
      alert "disk guard on ${domain}: $(gib "${free}") GiB free, below ${stop} GiB: removing a second THORNode left over by a rolling resync, with its data, first; THORNode keeps running"
      remove_next || true
    fi
    alerted_now=1
    thornode_running || running=stopped
  elif [ "${free}" -lt "$((critical * 1048576))" ] && next_left_over; then
    # POST-REVIEW2-FIX node: a leftover goes at the critical line already, running or not (before: only a running one, below the stop
    # line; a stopped one never, and with BOX_RESYNC_DAYS=0 no resync run removed it either), and before THORNode is stopped.
    level=critical
    alert "disk guard on ${domain}: $(gib "${free}") GiB free, below ${critical} GiB: removing a second THORNode left over by a rolling resync (its container, and its data while THORNode's own is there) first"
    remove_next || true
    alerted_now=1
    # THORNode as it is: running, or stopped by the guard before (started again once there is room).
    if [ -f "${stopped_marker}" ]; then level=stopped; running=stopped; else thornode_running || running=stopped; fi
  elif [ "${free}" -lt "$((stop * 1048576))" ]; then
    level=stopped
    if thornode_running; then
      alert "disk guard on ${domain}: $(gib "${free}") GiB free, below ${stop} GiB: stopping THORNode cleanly before the disk fills; the node answers down until there is room"
      stop_thornode
      alerted_now=1
    fi
    : > "${stopped_marker}"
    running=stopped
  elif [ -f "${stopped_marker}" ] && [ "${free}" -lt "$((critical * 1048576))" ]; then
    # Stopped by the guard and not enough room yet to start again.
    level=stopped
    running=stopped
  else
    if [ -f "${stopped_marker}" ]; then
      alert "disk guard on ${domain}: $(gib "${free}") GiB free again: starting THORNode"
      start_thornode
      rm -f "${stopped_marker}"
    fi
    if [ "${free}" -lt "$((critical * 1048576))" ]; then level=critical
    elif [ "${free}" -lt "$((low * 1048576))" ] || { [ -n "${days}" ] && [ "${days}" -lt "${warn_line}" ]; }; then level=low
    else level=ok
    fi
    thornode_running || running=stopped
  fi
  write_status "${level}" "${free}" "${size}" "$( [ -n "${growth}" ] && gib "${growth}" || true )" "${days}" "${running}" "${now}"
  printf '%s\n' "${level}" > "${GUARD_STATE}/level"
  local summary="${level}: $(gib "${free}") GiB free of $(gib "${size}")${growth:+, $(gib "${growth}") GiB used a day}${days:+, about ${days} days to ${critical} GiB}"
  if [ "${alerted_now}" = 1 ]; then
    : > "${GUARD_STATE}/alerted"
  elif [ "${level}" != "${previous}" ]; then
    alert "disk guard on ${domain}: ${summary}"
    : > "${GUARD_STATE}/alerted"
  elif [ "${level}" != ok ] && [ -n "$(find "${GUARD_STATE}/alerted" -mmin +1440 2> /dev/null || echo old)" ]; then
    # Not ok, and the last alert is a day old (or there was none): say it again.
    alert "disk guard on ${domain}: still ${summary}"
    : > "${GUARD_STATE}/alerted"
  fi
  printf 'disk-guard: %s\n' "${summary}"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
