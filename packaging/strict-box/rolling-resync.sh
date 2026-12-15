#!/usr/bin/env bash
# The Strict box's rolling resync (redacted-hops-resync.timer runs it daily, as root; `install.sh resync --rolling` runs it now).
# CometBFT 0.38 never prunes its transaction index, so THORNode's data grows by up to 0.65 GB a day whatever BOX_HISTORY says
# (docs/OPERATOR-GUIDE-STRICT.md, "Disk and pruning"). A new state sync starts the index small again, but a plain resync
# (`install.sh resync`) wipes the blocks the own-funds index continues from: every Spending account's checkpoint would be older than
# the new history's start, and this node could attest none of them. The rolling resync keeps the index:
#
#   1. A second THORNode (`thornode-next`, the compose profile `resync`) state-syncs into ${BOX_DATA}/thornode-next while the first
#      keeps serving. Hours; the node is untouched.
#   2. Once it follows the chain, the own-funds index is let catch up past the new node's first block (the node reads every account at
#      least daily: every checkpoint must be at or after the block before the new history's start).
#   3. The switch: the old THORNode is stopped, the directories are swapped, the new one starts on the usual ports and continues from
#      its own data (no new state sync), the old data is removed. The node reconnects by itself (minutes of `chain: unreachable` in
#      GET /health, then ok).
#
# It needs room for both for some hours. On the data disk: the second THORNode's peak (BOX_RESYNC_PEAK_GIB, 136: measured on
# mainnet; a state sync fetches a snapshot of the chain's state, not the running THORNode's blocks and transaction index, so the
# running one's own size is no estimate of it) above the disk guard's critical line (BOX_DISK_CRITICAL_GIB, 60), and never less than
# BOX_RESYNC_FREE_GIB (150): the resync never takes the box to the guard's 507 for new blobs, let alone to its stop of THORNode.
# While the new THORNode fills its disk the room is read again at every look; at the critical line the resync gives up and removes
# the new data (the running THORNode is never touched): that check is the safety net when the chain's state outgrows the peak. In
# memory: BOX_RESYNC_RAM_GIB (16) available (the state sync's index pass peaked at 14.3 GiB). The second THORNode runs with an eighth
# of the first's CPU weight and the lowest IO weight (docker-compose.yml). It is due BOX_RESYNC_DAYS (14) after the current data was
# synced (0: never by the timer). When it is due and the server has no room, it says so (the journal, the webhook) and waits for the
# next day.
#
# A second THORNode left over by a resync that did not finish (a reboot or a kill: its container restarts by itself; or a give-up
# that could not remove it) is removed, container and data, at every run that holds the lock (the timer's daily run too, due or
# not, and with BOX_RESYNC_DAYS=0), before the room is measured: it must not count against the room, nor keep filling the disk. The
# disk guard stops (a resync running) or removes (a leftover) the second THORNode before it ever stops the first, and removes a
# leftover already at its critical line.
#
# The lock (POST-REVIEW2-FIX node) is ${BOX_RESYNC_LOCK:-/run/redacted-hops/resync.lock}: under /run, which a reboot clears, and it
# names its holder by pid and identity (this boot's id and the process's start), so a pid the kernel gave to another process after a
# kill -9 is no holder. A run that is stopped (systemctl stop, HUP, INT, TERM) before the switch removes its second THORNode,
# container and data, at once; during the switch a stop waits until THORNode runs on the new data (minutes; the units give it 15).
#
#   rolling-resync.sh          by the timer: resync when due and possible
#   rolling-resync.sh --now    resync now (room permitting): install.sh resync --rolling
#   rolling-resync.sh --check  say whether a resync is due and possible; change nothing
#
# Every mode runs as root (sudo), --check too: the lock is root's (0700) and so is the box's .env (0600).
#
# Every system fact is a function, so that a test can say another (packaging/strict-box.test.cjs).
set -euo pipefail
shopt -s inherit_errexit 2> /dev/null || true

BOX_HOME="${BOX_HOME:-/opt/redacted-hops}"
GUARD_STATE="${BOX_GUARD_STATE:-/var/lib/redacted-hops-guard}"
RESYNC_LOCK="${BOX_RESYNC_LOCK:-/run/redacted-hops/resync.lock}"
PROC_DIR="${BOX_PROC_DIR:-/proc}"
SOCKET="${BOX_NODE_SOCKET:-/run/redacted-node/api.sock}"
RPC="${BOX_RPC:-http://127.0.0.1:27147}"
NEXT_RPC="${BOX_NEXT_RPC:-http://127.0.0.1:27247}"

env_value() { { sed -n -E "s/^$1=(.*)\$/\\1/p" "${BOX_HOME}/.env" 2> /dev/null | tail -n 1; } || true; }
setting() { local value="${!1:-$(env_value "$1")}"; printf '%s' "${value:-$2}"; }
compose() { docker compose --project-directory "${BOX_HOME}" -f "${BOX_HOME}/docker-compose.yml" --env-file "${BOX_HOME}/.env" "$@"; }

probe_now() { date +%s; }
probe_uid() { id -u; }
probe_free_gib() { local path="$1"; while [ ! -e "${path}" ] && [ "${path}" != / ]; do path="$(dirname "${path}")"; done; df -Pk "${path}" | awk 'NR == 2 { print int($4 / 1048576) }'; }
probe_available_gib() { awk '/^MemAvailable:/ { print int($2 / 1048576) }' /proc/meminfo; }
# The size of a THORNode's data in GiB, rounded up (du fails on a directory it cannot read: then nothing).
probe_used_gib() { du -sk "$1" | awk '{ print int(($1 + 1048575) / 1048576) }'; }
# When the current data was synced: the genesis THORNode fetched at its first start.
probe_synced_at() { stat -c %Y "$1/config/genesis.json" 2> /dev/null || stat -f %m "$1/config/genesis.json" 2> /dev/null || echo 0; }
thornode_status() { curl --silent --max-time 10 "$1/status"; }
# POST-REVIEW2-FIX node (review 2, rolling-resync.sh:127-130, disk-guard.sh:59): the identity of a live process, this boot's id and its
# start (the 22nd field of /proc/<pid>/stat, in clock ticks since the boot; read after the command's name, which may hold spaces and
# parentheses), or nothing when no process has that pid; and a process's command line. Before, the lock (in ${GUARD_STATE}, kept
# across a reboot) was held while `kill -0` on its pid succeeded: a pid the kernel gave to another process after a kill -9 or a reset
# made every run say "running" and keep a leftover second THORNode, and the disk guard stop it, then THORNode.
process_id() {
  local stat boot
  stat="$(cat "${PROC_DIR}/$1/stat" 2> /dev/null)" && boot="$(cat "${PROC_DIR}/sys/kernel/random/boot_id" 2> /dev/null)" || return 0
  [ -n "${stat}" ] && [ -n "${boot}" ] || return 0
  printf '%s %s\n' "${boot}" "$(printf '%s' "${stat##*) }" | awk '{ print $20 }')"
}
process_cmd() { tr '\0' ' ' < "${PROC_DIR}/$1/cmdline" 2> /dev/null || true; }
# The pid of the rolling resync that holds the lock, or a failure: the lock's pid while it is the process the lock recorded
# (process_id); a lock a node package before POST-REVIEW2-FIX node wrote (${GUARD_STATE}/resync.lock, its pid only) while that pid
# runs rolling-resync.sh.
resync_holder() {
  local pid id
  pid="$(cat "${RESYNC_LOCK}/pid" 2> /dev/null || true)"
  id="$(cat "${RESYNC_LOCK}/id" 2> /dev/null || true)"
  if [[ "${pid}" =~ ^[0-9]+$ ]] && [ -n "${id}" ] && [ "$(process_id "${pid}")" = "${id}" ]; then printf '%s\n' "${pid}"; return 0; fi
  pid="$(cat "${GUARD_STATE}/resync.lock/pid" 2> /dev/null || true)"
  if [[ "${pid}" =~ ^[0-9]+$ ]] && [[ "$(process_cmd "${pid}")" == *rolling-resync.sh* ]]; then printf '%s\n' "${pid}"; return 0; fi
  return 1
}
node_get() { curl --silent --max-time 15 --unix-socket "${SOCKET}" -H 'X-Forwarded-Proto: https' "http://localhost/hops/v1/$1"; }
start_next() { compose --profile resync up -d thornode-next; }
remove_next() { compose --profile resync rm -s -f thornode-next; }
# The second THORNode's container, running or not (empty: there is none).
next_container() { compose --profile resync ps -a -q thornode-next 2> /dev/null || true; }
stop_thornode() { compose stop thornode; }
start_thornode() { compose up -d thornode; }
# In the background and waited for, so that a stop is handled at once (on_stop), not after the whole pause.
pause() { sleep "$1" & wait "$!"; }
alert() {
  logger -t redacted-hops-resync -p user.warning -- "$1" 2> /dev/null || printf 'redacted-hops-resync: %s\n' "$1" >&2
  local webhook
  webhook="$(setting BOX_ALERT_WEBHOOK '')"
  if [[ "${webhook}" =~ ^https://[A-Za-z0-9._~:/?\&=%+-]+$ ]]; then
    curl --silent --show-error --max-time 10 --proto '=https' --tlsv1.2 -H 'content-type: application/json' \
      --data "$(jq -cn --arg text "$1" '{text: $text}')" "${webhook}" > /dev/null 2>&1 || true
  fi
}
say() { printf 'rolling-resync: %s\n' "$*"; }
die() { printf 'rolling-resync: %s\n' "$*" >&2; exit 1; }

# The sync state of a THORNode: "synced", "catching_up" or "down".
sync_state() {
  local status catching
  status="$(thornode_status "$1" || true)"
  catching="$(printf '%s' "${status}" | jq -r '.result.sync_info.catching_up | tostring' 2> /dev/null || true)"
  case "${catching}" in false) echo synced ;; true) echo catching_up ;; *) echo down ;; esac
}
earliest_of() { thornode_status "$1" | jq -r '.result.sync_info.earliest_block_height // empty' 2> /dev/null || true; }
# The node's own-funds index as GET /node reports it (empty: the node does not run), its oldest checkpoint and its indexed accounts.
index_status() { node_get node 2> /dev/null || true; }
index_oldest() { printf '%s' "${1:-$(index_status)}" | jq -r '.jobs.own_funds_index.oldest_height // empty' 2> /dev/null || true; }
index_accounts() { printf '%s' "${1:-$(index_status)}" | jq -r '.jobs.own_funds_index.indexed // empty' 2> /dev/null || true; }
# While the second THORNode fills the data disk: nothing while there is room above the disk guard's critical line ($2), else what is
# left ("N GiB free on the data disk") or that it cannot be read.
short_of_room() {
  local left
  left="$(probe_free_gib "$1" 2> /dev/null || true)"
  if ! [[ "${left}" =~ ^[0-9]+$ ]]; then echo "the free space on the data disk cannot be read"
  elif [ "${left}" -lt "$2" ]; then echo "${left} GiB free on the data disk, below the disk guard's critical line of $2 GiB,"; fi
}

# Whether a second THORNode is there (its data or its container): with no resync holding the lock, a leftover.
next_present() { [ -e "$1/thornode-next" ] || [ -n "$(next_container)" ]; }

# POST-REVIEW2-FIX node (review 2, install.sh:1041): a stop (systemctl stop, a closed terminal's HUP, INT, TERM). Before the switch the
# second THORNode goes, container and data, and the run ends (before: the EXIT trap freed the lock and the second THORNode kept
# running, its container restarting by itself, until a later run removed it). During the switch (`stage` switch) the stop is noted
# and the run ends once THORNode runs on its data again; after it the run ends (THORNode runs on the new data, the old is kept).
RESYNC_DATA=""
RESYNC_DOMAIN=""
stage=before
stopped=""
on_stop() {
  case "${stage}" in
    switch) stopped=1; return 0 ;;
    after) alert "rolling resync on ${RESYNC_DOMAIN}: stopped after the switch; THORNode runs on the new data; the old data is kept in ${RESYNC_DATA}/thornode-old: remove it once THORNode is in sync" ;;
    *) alert "rolling resync on ${RESYNC_DOMAIN}: stopped before the switch; the second THORNode is removed (container and data); the running THORNode was never touched"
      remove_next > /dev/null 2>&1 || true
      [ -z "${RESYNC_DATA}" ] || rm -rf "${RESYNC_DATA:?}/thornode-next" ;;
  esac
  exit 1
}

main() {
  local mode=timer
  case "${1:-}" in --now) mode=now ;; --check) mode=check ;; '') ;; *) die "unknown option $1 (--now, --check)" ;; esac
  # POST-REVIEW4-FIX node (review 4, rolling-resync.sh:178): root only, --check too. The lock is root's (0700) and the box's .env
  # root's (0600): run by another user, --check found no holder, named a running resync's second THORNode a leftover a run removes
  # first, counted its room as free and read every setting at its default (a custom BOX_DATA: no THORNode data).
  [ "$(probe_uid)" = 0 ] || die "run as root (sudo): the resync's lock and the box's settings are root's; nothing was read or changed"
  # An external THORNode (BOX_THORNODE=external) is its operator's: this box state-syncs, swaps and removes nothing of it.
  [ "$(setting BOX_THORNODE box)" = box ] || die "THORNode is external (BOX_THORNODE=external): not this box's to resync; nothing was changed"
  local days free_min ram_min wait_hours sync_hours peak critical data domain
  days="$(setting BOX_RESYNC_DAYS 14)"
  free_min="$(setting BOX_RESYNC_FREE_GIB 150)"
  ram_min="$(setting BOX_RESYNC_RAM_GIB 16)"
  wait_hours="$(setting BOX_RESYNC_WAIT_HOURS 36)"
  sync_hours="$(setting BOX_RESYNC_SYNC_HOURS 24)"
  peak="$(setting BOX_RESYNC_PEAK_GIB 136)"
  critical="$(setting BOX_DISK_CRITICAL_GIB 60)"
  for value in "${days}" "${free_min}" "${ram_min}" "${wait_hours}" "${sync_hours}" "${peak}"; do [[ "${value}" =~ ^[0-9]{1,6}$ ]] || die "the BOX_RESYNC_* settings must be whole numbers"; done
  [[ "${critical}" =~ ^[0-9]{1,6}$ ]] || die "BOX_DISK_CRITICAL_GIB must be a whole number"
  data="$(setting BOX_DATA /var/lib/redacted-hops)"
  domain="$(setting BOX_DOMAIN 'this box')"
  [ -d "${data}/thornode" ] || die "no THORNode data in ${data}/thornode"

  # One at a time, and the lock first (POST-REVIEW1-FIX node): a second THORNode no resync holds is a leftover, removed before
  # anything is measured. --check changes nothing: it says what a run would remove and counts its room as free. POST-REVIEW2-FIX
  # node: the lock under /run, held by the process it recorded (resync_holder); a lock no live holder has is taken over.
  local leftover="" leftover_gib="" holder
  # POST-REVIEW3-FIX node (rolling-resync.sh:201): --check too says a running resync first; its second THORNode is no leftover.
  if holder="$(resync_holder)"; then say "a rolling resync is running (pid ${holder})"; return 0; fi
  if [ "${mode}" != check ]; then
    install -d -m 0755 "$(dirname "${RESYNC_LOCK}")"
    if ! mkdir -m 0700 "${RESYNC_LOCK}" 2> /dev/null; then
      if holder="$(resync_holder)"; then say "a rolling resync is running (pid ${holder})"; return 0; fi
      rm -rf "${RESYNC_LOCK}"
      mkdir -m 0700 "${RESYNC_LOCK}"
    fi
    printf '%s\n' "$$" > "${RESYNC_LOCK}/pid"
    process_id "$$" > "${RESYNC_LOCK}/id"
    # A lock a node package before POST-REVIEW2-FIX node left (no live holder: resync_holder above).
    rm -rf "${GUARD_STATE:?}/resync.lock"
    # Expanded now: a trap runs after this function's locals are gone.
    # shellcheck disable=SC2064
    trap "rm -rf '${RESYNC_LOCK}'" EXIT
    RESYNC_DATA="${data}"
    RESYNC_DOMAIN="${domain}"
    trap on_stop HUP INT TERM
    if next_present "${data}"; then
      alert "rolling resync on ${domain}: a second THORNode was left over by a resync that did not finish; it is removed (container and data)"
      remove_next > /dev/null 2>&1 || true
      rm -rf "${data:?}/thornode-next"
    fi
  elif next_present "${data}"; then
    leftover=1
    leftover_gib="$(probe_used_gib "${data}/thornode-next" 2> /dev/null || true)"
    [[ "${leftover_gib}" =~ ^[0-9]+$ ]] || leftover_gib=""
  fi
  if [ "${mode}" = timer ] && [ "${days}" = 0 ]; then say "off (BOX_RESYNC_DAYS=0; a leftover second THORNode is removed all the same)"; return 0; fi

  # Due: the current data's age. By the timer only when due; --now and --check regardless.
  local now synced age_days
  now="$(probe_now)"
  synced="$(probe_synced_at "${data}/thornode")"
  age_days=$(( (now - synced) / 86400 ))
  if [ "${mode}" = timer ] && [ "${age_days}" -lt "${days}" ]; then say "not due: the data was synced ${age_days} days ago (every ${days} days)"; return 0; fi

  # Room, and a THORNode in sync to keep serving meanwhile. The room the second THORNode needs: its peak above the disk guard's
  # critical line, never less than BOX_RESYNC_FREE_GIB (POST-REVIEW1-FIX node: the peak is the one estimate; the running THORNode's
  # size is not, since its blocks and transaction index are not what a state sync fetches; the room read at every look while the new
  # one fills is the safety net). A free space that cannot be read is no room.
  local free available state need why
  free="$(probe_free_gib "${data}" 2> /dev/null || true)"
  # --check: a leftover's room is free for a run, which removes it first.
  [ -n "${leftover_gib}" ] && [[ "${free}" =~ ^[0-9]+$ ]] && free=$((free + leftover_gib))
  available="$(probe_available_gib 2> /dev/null || true)"
  state="$(sync_state "${RPC}")"
  local blocked=""
  need=$((peak + critical))
  why="a second THORNode's peak of ${peak} GiB above the disk guard's critical line of ${critical} GiB"
  [ "${need}" -ge "${free_min}" ] || { need="${free_min}"; why="BOX_RESYNC_FREE_GIB"; }
  if ! [[ "${free}" =~ ^[0-9]+$ ]]; then blocked="${blocked} the free space on the data disk cannot be read;"
  elif [ "${free}" -lt "${need}" ]; then blocked="${blocked} ${free} GiB free on the data disk (${need} needed: ${why});"; fi
  [[ "${available}" =~ ^[0-9]+$ ]] && [ "${available}" -ge "${ram_min}" ] || blocked="${blocked} ${available:-unreadable} GiB of memory available (${ram_min} needed: a state sync peaks at 14.3 GiB);"
  [ "${state}" = synced ] || blocked="${blocked} THORNode is ${state} (it must be in sync to keep serving);"
  if [ "${mode}" = check ]; then
    local index
    index="$(index_status)"
    say "data synced ${age_days} days ago (resync every ${days} days: $([ "${days}" = 0 ] && echo off || { [ "${age_days}" -ge "${days}" ] && echo due || echo "not due"; })); ${free:-unreadable} GiB free (${need} needed), ${available:-unreadable} GiB of memory available, THORNode ${state}; index: $(index_accounts "${index}") accounts, oldest checkpoint $(index_oldest "${index}")"
    [ -z "${leftover}" ] || say "a second THORNode is left over ($([ -n "${leftover_gib}" ] && echo "${leftover_gib} GiB, counted as free" || echo "its size cannot be read, not counted")): a run removes it first"
    [ -z "${blocked}" ] && say "a rolling resync could run now" || say "a rolling resync cannot run now:${blocked}"
    return 0
  fi
  if [ -n "${blocked}" ]; then
    alert "rolling resync on ${domain}: due (the data was synced ${age_days} days ago) but cannot run:${blocked} grow the server, or resync by hand (install.sh resync: the own-funds index then starts over)"
    return 1
  fi

  # 1. The second THORNode state-syncs beside the first.
  alert "rolling resync on ${domain}: starting a new state sync beside the running THORNode (${free} GiB free; the data was synced ${age_days} days ago)"
  remove_next > /dev/null 2>&1 || true
  rm -rf "${data:?}/thornode-next"
  install -d -m 0755 -o root -g root "${data}/thornode-next"
  start_next
  local waited=0 next_state=down short
  while [ "${waited}" -lt $((sync_hours * 3600)) ]; do
    short="$(short_of_room "${data}" "${critical}")"
    if [ -n "${short}" ]; then
      alert "rolling resync on ${domain}: ${short} while the new THORNode synced; giving up (its data is removed; the running THORNode was never touched)"
      remove_next > /dev/null 2>&1 || true
      rm -rf "${data:?}/thornode-next"
      return 1
    fi
    next_state="$(sync_state "${NEXT_RPC}")"
    [ "${next_state}" = synced ] && break
    pause 60
    waited=$((waited + 60))
  done
  if [ "${next_state}" != synced ]; then
    alert "rolling resync on ${domain}: the new THORNode is ${next_state} after ${sync_hours} hours; giving up (its data is removed; the running THORNode was never touched)"
    remove_next > /dev/null 2>&1 || true
    rm -rf "${data:?}/thornode-next"
    return 1
  fi
  local earliest
  earliest="$(earliest_of "${NEXT_RPC}")"
  [[ "${earliest}" =~ ^[0-9]+$ ]] || { alert "rolling resync on ${domain}: the new THORNode does not say where its history starts; giving up (its data is removed; the running THORNode was never touched)"; remove_next > /dev/null 2>&1 || true; rm -rf "${data:?}/thornode-next"; return 1; }
  say "the new THORNode is in sync; its history starts at block ${earliest}"

  # 2. The own-funds index catches up past the new history's start (the node reads every account at least daily).
  local oldest
  oldest="$(index_oldest)"
  if [ -n "${oldest}" ]; then
    waited=0
    while [ -n "${oldest}" ] && [ $((oldest + 1)) -lt "${earliest}" ] && [ "${waited}" -lt $((wait_hours * 3600)) ]; do
      short="$(short_of_room "${data}" "${critical}")"
      if [ -n "${short}" ]; then
        alert "rolling resync on ${domain}: ${short} while the own-funds index caught up; giving up, the running THORNode is kept (the new data is removed)"
        remove_next > /dev/null 2>&1 || true
        rm -rf "${data:?}/thornode-next"
        return 1
      fi
      pause 300
      waited=$((waited + 300))
      oldest="$(index_oldest)"
    done
    if [ -n "${oldest}" ] && [ $((oldest + 1)) -lt "${earliest}" ]; then
      alert "rolling resync on ${domain}: the own-funds index did not catch up past block ${earliest} in ${wait_hours} hours (oldest checkpoint ${oldest}); giving up, the running THORNode is kept"
      remove_next > /dev/null 2>&1 || true
      rm -rf "${data:?}/thornode-next"
      return 1
    fi
    say "the own-funds index is at or past block ${earliest} (oldest checkpoint ${oldest:-none})"
  else
    say "the node reports no own-funds index (not running, or nothing indexed): nothing to wait for"
  fi

  # 3. The switch: minutes of downtime of the chain for the node, which reconnects by itself. Not on a disk at the critical line.
  short="$(short_of_room "${data}" "${critical}")"
  if [ -n "${short}" ]; then
    alert "rolling resync on ${domain}: ${short} before the switch; giving up, the running THORNode is kept (the new data is removed)"
    remove_next > /dev/null 2>&1 || true
    rm -rf "${data:?}/thornode-next"
    return 1
  fi
  # POST-REVIEW2-FIX node: a stop from here until THORNode runs on the new data waits for it (on_stop).
  stage=switch
  stop_thornode
  remove_next
  mv "${data}/thornode" "${data}/thornode-old"
  mv "${data}/thornode-next" "${data}/thornode"
  start_thornode
  stage=after
  if [ -n "${stopped}" ]; then
    alert "rolling resync on ${domain}: stopped during the switch; THORNode was started on the new data (its history starts at block ${earliest}); the old data is kept in ${data}/thornode-old: remove it once THORNode is in sync"
    return 1
  fi
  waited=0
  while [ "$(sync_state "${RPC}")" != synced ] && [ "${waited}" -lt 1800 ]; do pause 30; waited=$((waited + 30)); done
  if [ "$(sync_state "${RPC}")" != synced ]; then
    alert "rolling resync on ${domain}: THORNode did not come back in sync on the new data within 30 minutes; the old data is kept in ${data}/thornode-old for a look"
    return 1
  fi
  rm -rf "${data:?}/thornode-old"
  alert "rolling resync on ${domain}: done; the history now starts at block ${earliest}, the old data is removed, the own-funds index continues"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
