# Strict node in a box

One command on a fresh Ubuntu 24.04 server for a Strict node with its own THORNode:

```sh
sudo ./packaging/strict-box/install.sh
```

The operator guide is `docs/OPERATOR-GUIDE-STRICT.md`: requirements, the package and the verifier beside it, install, the launch
values, keys and registration, operation, key rotation, upgrades, incidents and leaving; `docs/QUICKSTART.md` is its short path.
This page only says what is in this directory.

| File | What it is |
| --- | --- |
| `install.sh` | The installer and the box's commands: `check`, `status`, `health`, `keys`, `attest-key FILE`, `verifier FILE` (WP-B's `hops-verify2`, only the bytes `packaging/independent-verifier.json` pins), `link [--dry-run]` (the relayer account's `node.set_operator` from `relayer.key` through this box's THORNode, the release's `hops-cli link`), `payout` (errata E-79: `op_nonce`, then the payout read after it, the release's `hops-cli payout`), `start`, `upgrade`, `rollback`, `index [--rebuild]`, `reindex-account` (CR-6: one account's history from archive RPCs into the node's own index, the release's `hops-cli reindex-account` run as the node's user with its settings), `resync [--rolling]`, `snapshot [--check]`, `uninstall`. `BOX_THORNODE=external` uses a THORNode that runs already (no second one, no resync of it), `BOX_TLS=nginx` the nginx that is there (no Caddy): the guide's "An existing THORNode or nginx" |
| `docker-compose.yml` | THORNode (state sync, the Strict history settings, this host only) and Caddy (TLS, no logs), pinned by tag and digest |
| `thornode-start.sh` | THORNode's start inside its image: state pruning, `min-retain-blocks`, the minimal transaction index |
| `Caddyfile` | The one public route, `/private-api/hops/v1/` (via `packaging/hops.caddy`) to the node's socket |
| `nginx-hops.conf` | The same route for a host that runs nginx already (`BOX_TLS=nginx`): included in that host's server block of the node's domain |
| `hops.env.template` | The node's settings, rendered to `/etc/redacted-node/hops.env` |
| `disk-guard.sh`, `redacted-hops-diskguard.*` | The disk guard, every 5 minutes |
| `rolling-resync.sh`, `redacted-hops-resync.*` | The rolling resync: a new state sync beside the running THORNode when due (`BOX_RESYNC_DAYS`), the own-funds index let catch up, then the switch |
| `snapshot.sh` | THORNode from the newest published snapshot (`install.sh snapshot`): download, size and SHA-256 checked, the archive's data only, unpacked without privileges |
| `test/pruning-localnet.sh` | THORNode's pruning with the box's flags, on a scratch local chain |
| `test/node-localnet.sh` | The node as the box runs it (its socket, its settings, its disk guard, its own-funds index) against a local chain |
| `test/own-funds-index-localnet.sh` | The own-funds index against every Spending account of the local chain's Strict proxies: a windowed THORNode answers from the index exactly as one with the whole history |

The node itself is the systemd package of this repository: `packaging/redacted-hops.service` and `.socket`, a release staged
by `packaging/hops-release.cjs` and installed by `packaging/hops-install-linux.sh`. `packaging/strict-box.test.cjs` and
`packaging/hops-release.test.cjs` test all of it that runs without a server.

On a real server: the box has run on the server of the network's first node since 25.10.2026 (Ubuntu, Docker, systemd, its own
THORNode from a mainnet state sync with the box's pruning and window of blocks, and since November the node itself, active on
mainnet, with the Linux `hops-verify2`, behind that host's nginx with `BOX_TLS=nginx`). Not run on
a real server yet: Caddy's certificate (`BOX_TLS=caddy`, the default) and a rolling resync to its own switch (the guide's section
12 says what happened on that server's 387 GB disk). The THORNode figures the guide uses were measured on one mainnet server on
2026-10-03 (the THORNode part of `packaging/box`) and on the first node.

Local runs, 2026-10-15 (macOS, localnet-hops' THORNode 3.20.3 build, Node 20): `test/pruning-localnet.sh` 10/10 PASS (blocks and
block results pruned below the retain height, app state below keep-recent; CometBFT 0.38 keeps its transaction index for pruned
heights; the minimal list indexes `transfer.recipient` and not `coin_received.receiver` or `message.sender`);
`test/node-localnet.sh` 12/12 PASS against the localnet's Strict proxy (the node on a socket handed over as systemd does, no TCP
listener, `/health`, `/node` and a pinned feed over the socket, 421 without the proxy's header, the disk guard's levels, no client
data in its log). `npm test` under Node 20: 770 node tests pass (1 skipped), 147 packaging tests pass; `npm run typecheck` clean.

Local runs, 2026-10-20 (the own-funds index and the window default): `test/own-funds-index-localnet.sh` against thorchain-localnet-1
at height 389,156: 9 Spending accounts of 5 Strict proxies (created at heights 134,814 to 155,626; the window cut at 389,155, right
above the follower's checkpoints), the attestation's reading from the index equal to the reading on the whole history for every one
(the hold-back and the own-funds amounts), and every one `history_not_indexed` without the index. `src/v2/screening/ledgerStore.test.ts`:
24 random histories of two accounts, 4 rounds each, both accounts, equal. `packaging/strict-box.test.cjs` 22 tests (the window default,
the rolling resync against stand-ins, the `index` command). `test/node-localnet.sh` 13/13 (the index running under the box's settings).
