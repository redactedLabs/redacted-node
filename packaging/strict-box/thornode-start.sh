#!/usr/bin/env bash
# THORNode of the Strict box, inside THORChain's own image: what the image's /scripts/fullnode.sh does (a full node that is
# no validator), with the history the Strict node needs and no more (docs/OPERATOR-GUIDE-STRICT.md, "Disk and pruning"):
#
#   --pruning=custom --pruning-keep-recent=$BOX_STATE_KEEP_RECENT --pruning-interval=10
#       application state of the last BOX_STATE_KEEP_RECENT heights (default 14,400 = one day): the node's feeds read at a
#       pinned height up to 600 blocks back, an attestation lives at most 600 blocks, the own-funds reading checks balances
#       at its own height, and the pool-price recorder backfills the hour buckets still in this window after an outage.
#   --min-retain-blocks=$BOX_MIN_RETAIN_BLOCKS
#       blocks and their results: 129,600 (BOX_HISTORY=window, the default) keeps the watch duty's longest need (a queued item:
#       Δq ≤ 28,800, an Alarm freeze ≤ 43,200 and a challenge's 43,200, spec §6.4 and §11: 115,200) and a day; the own-funds
#       attestation reads a Spending account's history from the node's own-funds index (every account's checkpoint, kept inside
#       the window by the node itself) and the chain only above it. 0 keeps every block since the state sync
#       (BOX_HISTORY=since-start). CometBFT keeps at least the chain's evidence.max_age_num_blocks either way.
#   THORNODE_INDEX_EVENTS=$BOX_INDEX_EVENTS
#       the transaction index holds only the event attributes the node searches (BOX_INDEX_EVENTS=minimal, the default; the
#       box test checks the list against every search in the node's source), or every event (all). CometBFT 0.38 (THORNode
#       3.20.3) never prunes its transaction and block index, also not with min-retain-blocks: the list is what keeps it small.
#
# State sync: THORNode's own (THOR_AUTO_STATE_SYNC_ENABLED=true in docker-compose.yml) on a first start with an empty data
# directory: render-config sets the trust height BLOCK_BUFFER blocks below the tip of the configured RPC servers. A data
# directory of a first state sync that never finished is started over here (below); any other broken state, with
# `install.sh resync`.
set -euo pipefail

export SIGNER_NAME="${SIGNER_NAME:=thorchain}"
export SIGNER_PASSWD="${SIGNER_PASSWD:=password}"

keep_recent="${BOX_STATE_KEEP_RECENT:-14400}"
min_retain="${BOX_MIN_RETAIN_BLOCKS:-129600}"
index_events="${BOX_INDEX_EVENTS:-minimal}"
[[ "${keep_recent}" =~ ^[0-9]{1,9}$ ]] && [ "${keep_recent}" -ge 1200 ] || { echo "thornode-start: BOX_STATE_KEEP_RECENT must be at least 1200 (twice the node's 600-block feed window)" >&2; exit 1; }
[[ "${min_retain}" =~ ^[0-9]{1,9}$ ]] || { echo "thornode-start: BOX_MIN_RETAIN_BLOCKS must be a number of blocks" >&2; exit 1; }
if [ "${min_retain}" != 0 ] && [ "${min_retain}" -lt 129600 ]; then
  echo "thornode-start: BOX_MIN_RETAIN_BLOCKS must be 0 (every block) or at least 129600 (the watch duty's window)" >&2
  exit 1
fi
case "${index_events}" in
  # The event attributes the node's searches use (tx_search and block_search; tx.height, tx.hash and block.height are always indexed).
  # The swap rule's ends (refund.id, outbound.in_tx_id, scheduled_outbound.in_hash, streaming_swap.tx_id: fundingSources.ts SWAP_END_KEYS)
  # and an account's refunds (refund.from) are among them: without them a refunded swap of the account's own coin waits out the window.
  # So are the rebonds and operator rotations that name an account (rebond.*_bond_address, operator_rotate.signer and .operator_address):
  # the node attests an account's node bond as its own only where they are read (HOPS_OWN_FUNDS_BOND_INDEX_FROM, fundingSources.ts).
  minimal) export THORNODE_INDEX_EVENTS="execute._contract_address instantiate._contract_address transfer.sender transfer.recipient secured_asset_withdraw.rune_address tcy_claim.rune_address refund.from refund.id outbound.in_tx_id scheduled_outbound.in_hash streaming_swap.tx_id rebond.old_bond_address rebond.new_bond_address operator_rotate.signer operator_rotate.operator_address" ;;
  all) unset THORNODE_INDEX_EVENTS ;;
  *) echo "thornode-start: BOX_INDEX_EVENTS must be minimal or all" >&2; exit 1 ;;
esac

# A first state sync that never finished (2026-12-15): render-config state-syncs only into an empty data directory, so a
# restart during the first sync (hours: a reboot, an upgrade, the installer run again) left a data directory it skipped, and
# THORNode then started from the genesis and failed. A first sync is marked until THORNode holds a block (the watch below);
# a start that finds the mark beside a data directory wipes it and state-syncs again, as install.sh resync does.
first_sync=~/.thornode/.box-first-sync
if [ -f "${first_sync}" ] && [ -e ~/.thornode/data/state.db ]; then
  echo "thornode-start: the first state sync did not finish; it starts over" >&2
  find ~/.thornode -mindepth 1 -delete
fi
[ -e ~/.thornode/data/state.db ] || { mkdir -p ~/.thornode && : > "${first_sync}"; }

# The image's own helpers (ports, ulimit, init_chain), as fullnode.sh uses them (they are written for a shell without -u).
set +u
. "${THORNODE_SCRIPTS:-/scripts}/core.sh"
if [ ! -f ~/.thornode/config/genesis.json ]; then
  init_chain
  rm -rf ~/.thornode/config/genesis.json # fetched by render-config
fi
set -u
IFS=$' \t\n'
# A failed render-config (no trust height from any RPC server) stops here, instead of starting from the genesis as fullnode.sh would.
thornode render-config
# The RPC's request limit (BOX_RPC_MAX_BODY_BYTES, default 10 MB): a relay's dry run (simulate through abci_query) sends the whole
# transaction hex-encoded, twice its size, so a private action with its proofs is above CometBFT's 1 MB default and the node
# answered every one BUSY (2026-11-03). render-config takes no setting for it and writes the default on every start; it is
# set here, after render-config and before the start.
max_body="${BOX_RPC_MAX_BODY_BYTES:-10000000}"
[[ "${max_body}" =~ ^[0-9]{7,9}$ ]] || { echo "thornode-start: BOX_RPC_MAX_BODY_BYTES must be 1000000 to 999999999 bytes" >&2; exit 1; }
config=~/.thornode/config/config.toml
sed "s/^max_body_bytes = .*/max_body_bytes = ${max_body}/" "${config}" > "${config}.box" && cat "${config}.box" > "${config}" && rm -f "${config}.box"

# The first sync's mark goes once THORNode holds a block (its snapshot restored): from then on a restart continues where it was.
if [ -f "${first_sync}" ]; then
  start_pid=$$
  ( while kill -0 "${start_pid}" 2> /dev/null; do
      if curl -fsS --max-time 10 http://127.0.0.1:27147/status 2> /dev/null | grep -Eq '"latest_block_height": *"[1-9]'; then
        rm -f "${first_sync}"
        exit 0
      fi
      sleep 30
    done ) < /dev/null > /dev/null 2>&1 &
fi

exec thornode start --pruning=custom --pruning-keep-recent="${keep_recent}" --pruning-interval=10 --min-retain-blocks="${min_retain}"
