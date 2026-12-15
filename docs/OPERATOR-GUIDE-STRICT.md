# Operator guide: Redacted Strict node

A Strict node relays users' private actions, attests deposits and own-money returns, and watches every proof that lands on
chain (spec `12-strict-spec.md` §8 with its errata). This guide sets one up on one server with one command, and covers keys,
registration, daily operation, rotation, upgrades, incidents and leaving. What the node does inside, every setting and the API:
`docs/hops-node.md`. The short path through this guide, every command in order: `docs/QUICKSTART.md`.

## 1. What you run

| Part | Where | What |
| --- | --- | --- |
| THORNode | Docker (`redacted-strict-thornode-1`) | A full node that is no validator, started by THORNode's own state sync or from a published snapshot (`install.sh snapshot`), RPC and API on `127.0.0.1` only |
| Caddy | Docker, host network | TLS for your domain (certificates automatic), the one public route `/private-api/hops/v1/`, no logs |
| The node | systemd `redacted-hops.service` + `.socket` | The Strict node, serving only on `/run/redacted-node/api.sock`; its keys as service credentials |
| Disk guard | systemd `redacted-hops-diskguard.timer` | Every 5 minutes: alerts, degrades, stops THORNode cleanly before the disk fills |
| Rolling resync | systemd `redacted-hops-resync.timer` | Nightly check; every `BOX_RESYNC_DAYS` (14) a new state sync beside the running THORNode, then the switch: the transaction index starts small again, the own-funds index continues (see "Disk and pruning"); with `BOX_RESYNC_DAYS=0` the nightly run only removes a second THORNode a resync left over |

| Path | Holds |
| --- | --- |
| `/opt/redacted-hops` | The box: `.env` (root, 0600), compose file, Caddyfile, scripts, `releases/<id>`, `current` (the release in service), `previous`, `bin/` (the independent verifier, the aggregator) |
| `/etc/redacted-node` | Root only (0700): `hops.env` (the node's settings), `relayer.key`, `hops-attest.key`, `ozone-api.key` (empty unless you have a key for Ozone's online API: the installer makes the empty file, 0400, since systemd 257 does not start the node without it; with an empty file the node screens on Ozone's network snapshot) |
| `/var/lib/redacted-hops` | THORNode's data, Caddy's certificates |
| `/var/lib/redacted-node/hops` | The node's state: second proofs (at most 512, about 0.5 GB), held messages (`holds/`, a file each until it is sent or its window closes, at most 1,800 and 2 GiB by default), blobs (at most 1 GiB, `HOPS_BLOB_MAX_MB`), the screening record, pool-price recordings, the own-funds index (`own-funds-index/`, a file per Spending account), `ended-swaps.txt` (K-N2: the inbound ids of swaps whose end THORNode recorded, one a line, at most 100,000, about 7 MB; public on chain, but together they show which accounts this node read, so keep it as private as the screening record; deleting it is safe, the ends are looked up again) |

## 2. Requirements

| | Minimum | Advised | Why |
| --- | --- | --- | --- |
| System | Ubuntu 24.04 LTS, x86_64, systemd 250+ | | The node's units and Node.js build; THORChain's images |
| CPU | 4 cores | 8 | THORNode used 0.4 cores in steady state, up to 2.8 while catching up (measured) |
| Memory | 16 GiB | 32 GiB | THORNode 4.3 GiB steady, 14.3 GiB at its state sync's peak; the node 2 GiB at most. The rolling resync runs a second THORNode beside the first for some hours (about 24 GiB together) and refuses to start with less than 16 GiB available: with 16 GiB you resync by hand. The aggregate role needs 32 GiB |
| Disk | SSD with 500 GiB free where THORNode's data lives (`BOX_DATA`) | 1 TB SSD | `install.sh check` and the install refuse less than 500 GiB free there, so a nominal 500 GB disk (465 GiB usable) is too small. With the defaults (the window of blocks and the rolling resync every 14 days) THORNode takes about 125 GB in steady state and 260 GB while a resync runs, whose second THORNode needs room beside the first; see "Disk and pruning" for the numbers and what 1 TB buys |
| Network | Ports 80 and 443 open to the internet; outbound https and peer connections | | Caddy's certificate and the API; THORNode follows the chain through outbound peers |
| A name | A DNS name pointing at the server | | Caddy gets its certificate for it |
| Clock | NTP on (`timedatectl`; the install turns it on) | | A clock over 2 minutes ahead of the chain reads as a chain reader that is behind: the node stops sending what it holds and refuses new holds until it is fixed (`/health`: `reader`) |
| Single tenant | No other login accounts, no other web server | | THORNode's RPC is plain http on `127.0.0.1`: whoever holds that port is trusted |
| Offline machine | Any machine with Node.js 22 that you can disconnect | | Your cold operator key lives and signs there |

`sudo ./packaging/strict-box/install.sh check` tests the server and changes nothing.

## 3. Install

**Check the download.** The package is one tarball of the release's commit, `redacted-node-<short-commit>.tar.gz`
(`packaging/make-dist.sh <commit> <outdir>` builds it; the same commit gives the same bytes), with `SHA256SUMS`, `RELEASE.json`
(the commit, its date, the tarball's SHA-256 and the Node.js version the installer pins) and `QUICKSTART.md` (the short path
through this guide) next to it. The independent verifier `hops-verify2` is not inside the tarball: it comes beside it as its own
file, with its SHA-256 (a line of `SHA256SUMS`, and the value `packaging/independent-verifier.json` pins for `linux-x64`). Keep
the files in one directory, check them and unpack the tarball:

```sh
sha256sum --check SHA256SUMS                          # macOS: shasum -a 256 -c SHA256SUMS
tar -xzf redacted-node-<short-commit>.tar.gz
```

Make sure the commit `RELEASE.json` names is the reviewed one you were given. The unpacked directory has no `.git`:
`packaging/SOURCE_COMMIT` names the same commit, which the node's release records (its check prints `Strict node release
<commit> verified`). `RELEASE.json`'s
`proxyBuildChecksum` is the older relayer's pin; the Strict node learns the launch proxy's builds from `hops.env` ("The launch
values" below).

From the unpacked directory:

```sh
sudo ./packaging/strict-box/install.sh
```

It asks for your domain, your operator address (the account that registers the node and holds its bond) and the Strict proxy's
address (published with the launch values). Before launch leave the proxy's address empty: it stays a placeholder in
`hops.env`, which the node refuses at start until it is filled ("The launch values" below). Ozone's snapshot key is not asked:
the installer writes the pinned one (`BOX_OZONE_SNAPSHOT_KEY` overrides it). In a script, give the answers as variables after
`sudo`:

```sh
sudo BOX_DOMAIN=node.example.org BOX_OPERATOR=thor1... BOX_PROXY=thor1... ./packaging/strict-box/install.sh
```

It then checks the server, installs Docker and the tools from Ubuntu's packages, creates the account `redacted-node` and the
group `redacted-node-api`, writes the settings, stages and installs the node's release (pinned Node.js, dependencies from the
lock file, its own checks), installs the units, starts the disk guard, pulls the pinned images and starts THORNode and Caddy.
It can be run again: what is done stays done; your edits of `hops.env` and of the box's files are kept (`BOX_REPLACE_SETTINGS=1`,
`BOX_REPLACE_FILES=1` replace them).

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOX_APP_ORIGINS` | `*` | The browser origins that may call the node: any, or a comma-separated list of exact https origins to restrict it. The node's routes are public and carry no cookies or credentials, and any client can call them without a browser, so this is your choice and no protection; a restricted node cannot serve third-party frontends and IPFS gateways. Written to `hops.env` as `CORS_ORIGIN` |
| `BOX_DOMAIN`, `BOX_OPERATOR`, `BOX_PROXY` | asked | As above (`BOX_OPERATOR` and `BOX_PROXY` may stay empty: their placeholders stay in `hops.env`, and the node refuses to start until it is filled) |
| `BOX_OZONE_SNAPSHOT_KEY` | the pinned key | Not asked: Ozone's snapshot signing key, by default the pinned `ed25519:cZNR/NxRR/D07qdJ3aFtmLzqncFHjIaaovLr/rnzHP0=`, key id `oz8ed0ef123bf51298` |
| `BOX_STAGE` | 0 | `1`: stage this package's node release and switch to it although a release is in place (without it a second run keeps the release in service); how a box installed before launch takes a newer package (section 9) |
| `BOX_ROLES` | `relay,attest,watch,blob` | The node's roles (`docs/hops-node.md`). Keep `blob`: it holds the account-access blobs that open an account with its wallet or words and the password on any device (errata E-94; reads limited per blob and per client, new blobs per client a day, `docs/hops-node.md` "Account-access blobs") |
| `BOX_HISTORY` | `window` | `window` keeps 129,600 blocks (9 days: the watch duty's need and a day; the own-funds index carries what is older); `since-start` keeps every block since the state sync (see "Disk and pruning") |
| `BOX_RESYNC_DAYS`, `BOX_RESYNC_FREE_GIB`, `BOX_RESYNC_RAM_GIB`, `BOX_RESYNC_PEAK_GIB` | 14, 150, 16, 136 | The rolling resync: due this many days after the current data was synced (0: never by the timer, whose nightly run then only removes a second THORNode a resync left over). It runs only with room on the data disk for a second THORNode's peak (`BOX_RESYNC_PEAK_GIB`) above the disk guard's critical line (`BOX_DISK_CRITICAL_GIB`), never with less than `BOX_RESYNC_FREE_GIB` free, and with `BOX_RESYNC_RAM_GIB` of memory available. All four are written to `.env` |
| `BOX_INDEX_EVENTS` | `minimal` | THORNode indexes only what the node searches; `all` indexes everything |
| `BOX_SNAPSHOT_SOURCES` | the first node's manifest, Liquify's list | Where `install.sh snapshot` looks for archives (https URLs, blank- or comma-separated): a manifest `redacted-thornode-snapshot/1` or Liquify's snapshot API; the highest block wins |
| `BOX_SNAPSHOT_MAX_AGE_HOURS` | 72 | `install.sh snapshot` refuses an archive older than this |
| `BOX_STATE_KEEP_RECENT` | 14400 | Heights of application state THORNode keeps (at least 1,200) |
| `BOX_INDEPENDENT_VERIFIER` | `/opt/redacted-hops/bin/hops-verify` | Where WP-B's independent verifier `hops-verify2` goes (`install.sh verifier FILE` puts it there) |
| `BOX_AGGREGATOR`, `BOX_AGGREGATOR_SET_DIGEST` | none | The aggregate role (section 8) |
| `BOX_OZONE_URL`, `BOX_OZONE_SNAPSHOT_URL` | Ozone's | Screening |
| `BOX_DATA` | `/var/lib/redacted-hops` | Where THORNode's data lives (one file system) |
| `BOX_DISK_LOW_GIB`, `BOX_DISK_CRITICAL_GIB`, `BOX_DISK_STOP_GIB`, `BOX_DISK_WARN_DAYS`, `BOX_DISK_WARN_HYSTERESIS_DAYS` | 150, 60, 25, 30, 3 | The disk guard (a box at `low` for the days left is `ok` again only with the hysteresis days more than the line). All five are written to `.env` |
| `BOX_ALERT_WEBHOOK` | none | Your own https endpoint for the guard's alerts (JSON `{"text": ...}`) |
| `BOX_THORNODE_MEMORY`, `BOX_THORNODE_CPUS` | from the server | THORNode's limits (memory less 6 GiB, 8 to 20 GiB; CPUs less 2, 2 to 6) |
| `BOX_SKIP_PACKAGES` | 0 | `1` uses a Docker you installed yourself (needed where Docker's own `docker-ce` is installed) |

THORNode now state-syncs: about 11 hours on the measured server, then it catches up. Watch it with
`sudo ./packaging/strict-box/install.sh status` (`catching up: false` when done).

**THORNode from a snapshot.** Faster than the state sync, and the way when it finds no peer (`Discovering snapshots` for an
hour, height 0: section 10):

```sh
sudo ./packaging/strict-box/install.sh snapshot --check   # the archive it would take, and whether there is room; changes nothing
sudo ./packaging/strict-box/install.sh snapshot           # asks first
```

It reads the sources of `BOX_SNAPSHOT_SOURCES`: the daily archive of the network's first node
(`https://node.redacted.money/snapshots/latest.json`, made at 00:00 UTC, with the blocks of its window;
`https://node.redacted.money/current-snapshot` is its newest archive for a download by hand) and Liquify's
mainnet-pruned list. It takes the archive with the highest block, downloads it into `BOX_DATA/snapshot` (about 45 GB; a
download that stopped continues), checks its size and SHA-256, stops THORNode, unpacks the archive as an account without
privileges and takes only its `data`: never its config (the box keeps its own node key and genesis), its validator state, its
consensus WAL or its compiled wasm cache. THORNode then starts from the archive's block and catches up the blocks since (a
day's blocks take a few hours). An unpacking that fails puts the old data back. The disk guard measures its growth anew from
the restore (the restore's step is no growth). On the first node's server (16 cores, NVMe) the whole restore took 37 minutes:
28 for the 42.4 GiB download at its rate limit, 1 for the SHA-256, 8 for the unpacking, THORNode stopped for those 8. It runs as its own unit
`redacted-hops-snapshot` (closing the terminal does not stop it; `journalctl -u redacted-hops-snapshot -f` follows it), never
beside a rolling resync, and needs room for the archive, three times its size for the unpacking and the disk guard's critical
line. The chain checks the state THORNode starts from: the next block's header carries the app hash the validators signed, and
a state that differs halts THORNode at that block. The archive's publisher is trusted for the blocks and the transaction
index before its height, as the state sync's RPC servers are trusted for its trust height.

**An existing THORNode or nginx.** A host that runs a THORNode already gets no second one, and a host that runs nginx gets no
Caddy; everything else of the box (the node's release, units, keys, settings, the disk guard) is the same:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BOX_THORNODE` | `box` | `external`: the node reads the THORNode that runs already; nothing of THORNode is installed, started, resynced or purged |
| `BOX_THORNODE_RPC`, `BOX_THORNODE_LCD` | `http://127.0.0.1:27147`, `http://127.0.0.1:1317` | Where it answers (plain http on this host only, or https). It must be in sync, keep at least the window of blocks of section 6 (129,600; the own-funds index continues older accounts from its checkpoints, and an account the index never held goes to another node), 1,200 heights of application state or more, and a transaction index that holds the minimal list of section 6 (every event is a superset). It must take a JSON-RPC request of 10,000,000 bytes, and so must any proxy in front of it: a relay's dry run sends the whole transaction hex-encoded, so a private action with its proofs is above CometBFT's default `max_body_bytes` of 1 MB, and the node would answer every one BUSY. Set `max_body_bytes = 10000000` or more in the `[rpc]` section of its `config.toml`; where its start runs `render-config`, which writes the default again each time, set it after that, at every start, as the box does for its own THORNode. `install.sh check` and `start` refuse a THORNode that does not take such a request (`BOX_START_ANYWAY=1` starts anyway), and `status` says what they found (it sends no such request itself). They send that request only to the operator's own THORNode: on this host, at an address of a private network, or at a name that resolves to such addresses only; `BOX_THORNODE_RPC_OWN=1` says that a public name is your own. Any other RPC gets no request, and check and start refuse it. Its pruning, index list and resync are its operator's: the box runs no rolling resync of it (`resync` and the timer refuse), so its transaction index grows until that operator resyncs it |
| `BOX_THORNODE_CONTAINER` | none | Its Docker container, for the disk guard: stopped cleanly (2 minutes) below `BOX_DISK_STOP_GIB` and started again once there is room. Without a name the guard only reports (`critical` at worst) and stops nothing |
| `BOX_THORNODE_DATA` | none | Its data directory, so the guard reads that disk too (never `BOX_DATA`: `uninstall --purge` deletes `BOX_DATA`, never an external THORNode's data) |
| `BOX_TLS` | `caddy` | `nginx`: no Caddy; `install.sh` copies `nginx-hops.conf` to `/opt/redacted-hops` and adds nginx's worker account (`BOX_NGINX_USER`, default `www-data`) to the group `redacted-node-api`. Include the file in the HTTPS server block of the node's domain (`include /opt/redacted-hops/nginx-hops.conf;`), then `nginx -t` and reload (the reload gives the workers the group). The route is `/private-api/hops/v1/` plus `/hops/v1/health` for status pages, no access or error log, and a fixed 503 body while the node's socket does not exist |

With both, Docker is not installed by the box (`install_packages` leaves the host's alone); the minimums are the node's own (2
cores, 4 GiB, 30 GiB free). The disk guard's thresholds should then follow that host's own rules (`BOX_DISK_*`), and any other
guard of that THORNode should go, so that one guard stops it, cleanly.

Install the independent verifier, WP-B's `hops-verify2` of the deployment's release (spec R11; errata E-44). It is the file
`hops-verify2` (Linux x86_64) that comes beside the package, not inside the tarball: check it with the tarball (above; this
package pins `eb860b87…22ca`, 651,168 bytes, in `packaging/independent-verifier.json`), copy it to the server, and from the
unpacked directory:

```sh
sudo ./packaging/strict-box/install.sh verifier /path/to/hops-verify2
```

It is installed where `hops.env` names it (`command:/opt/redacted-hops/bin/hops-verify`), owned by root, mode 0755, and only if
its SHA-256 and size are the ones this package pins for the server's platform (`packaging/independent-verifier.json`) and it
answers as `hops-verify2` does (`--info` names the pinned keys and set digest, a proof is refused, garbage gets no answer). The
copy you brought can be deleted then. The node refuses to start without it, and so does `install.sh upgrade`: the bootstrap
checks at every start that it is a root-owned executable with the pinned bytes. Anyone can rebuild it and compare: the
contract source's `crates/hops-verifier-2/scripts/build-verify2-release.sh --target x86_64-unknown-linux-musl` from a clean
export of the commit the pin names (`source` in `packaging/independent-verifier.json`). `install.sh status` says whether the
installed binary is the pin of the release in service.

**The launch values.** At launch the deployment publishes the proxy's address, the block it was created in and the checksums of
the proxy's two builds. Put them into `/etc/redacted-node/hops.env` as root (a box installed before launch still holds
`<STRICT_PROXY_ADDRESS>` there):

| Setting | Value | What the node does with it |
| --- | --- | --- |
| `REDACTED_PROXY` | The proxy's address (`thor1...`) | The deployment the node serves; the node, `start`, `link` and `payout` refuse the placeholder |
| `HOPS_NODE_OPERATOR` | Your operator account | Set already where you gave `BOX_OPERATOR` |
| `HOPS_PROXY_RELEASE_CHECKSUMS` | `3dadd1c9b9ec5c2083bbb316958cdf9ea01b086b27b4798e524c26264431500d`, this release's proxy code | Knows the proxy's code as the release build (`GET /node`: `proxy_build: release`). Without it the node reads the code as `unknown` (one log line) and serves as under the release build, as `docs/hops-node.md` ("The rescue build") says |
| `HOPS_PROXY_RESCUE_CHECKSUMS` | `7658d216c2d95c5a895da96e0acd10c4781f01dd4301338981368e26e15a3ae5`, this release's rescue build | Knows that build (the DAO's way out of an incident: the same address, money only goes out) from the first reading, and then offers nothing it refuses; without it, only once the proxy's timelock registered it |
| `HOPS_OPENINGS_FROM_HEIGHT` | The block the proxy was created in | The watch role indexes the owner openings published from that block on (`openings.jsonl` in the node's state) and serves the `openings` feed once the index is complete; unset, it serves no such feed (404, and clients ask other nodes) |

Both checksum settings are comma lists of 64 hex characters (a checksum in both stops the node); the height is a whole number
above 0 and needs the watch role. This package's `hops.env.template` carries the three lines behind a `#` (the two checksums
filled in): remove the `#` and fill in the height. A `hops.env` written by an earlier package has none of them: add them. Check
the values against the chain, on the box through its own THORNode (once it is in sync), or with the THORNode CLI on your online
machine (as in section 4):

```sh
curl -s http://127.0.0.1:1317/cosmwasm/wasm/v1/contract/thor1PROXY | jq -r .contract_info.created.block_height   # HOPS_OPENINGS_FROM_HEIGHT
thornode query wasm contract thor1PROXY --node https://RPC     # its code_id, and created.block_height: HOPS_OPENINGS_FROM_HEIGHT
thornode query wasm code-info <code_id> --node https://RPC     # data_hash: HOPS_PROXY_RELEASE_CHECKSUMS (in capitals)
```

THORNode must still hold the block the proxy was created in when the node first runs with `HOPS_OPENINGS_FROM_HEIGHT`
(`install.sh status`: "history from block" at or below it). The box keeps 129,600 blocks (about 9 days) and a rolling resync
starts THORNode's history anew, so fill in the launch values and start the node within days of the launch: the index is kept on
disk and continues from its last block, but one that misses its first blocks never completes. Then
`sudo ./packaging/strict-box/install.sh status` names nothing still to fill in. A running node takes a changed setting at
`systemctl restart redacted-hops`.

## 4. Keys and registration

| Key | Algorithm | Made on | Lives in | Signs |
| --- | --- | --- | --- | --- |
| Operator account | secp256k1 | your wallet | your wallet | The operator's transactions (sender), holds the bond; rewards and the bond go to the payout once one is set |
| Operator key `operator_vk` | SLH-DSA-SHA2-192s | offline machine | offline machine only (two offline backups) | Registration, updates, unbond, claim, the payout, mimir votes |
| Attestation key `attest_vk` | SLH-DSA-SHA2-128s | offline machine | the box: `/etc/redacted-node/hops-attest.key` (root, 0400; only the node's signer process reads it) | Attestation roots, heartbeats, Alarm, reject votes, challenges |
| Relayer account | secp256k1 | the box | the box: `/etc/redacted-node/relayer.key` (root, 0400) | The node's transactions (gas, account-creation sponsorship) |

Keys come from fresh operating-system randomness and are written once, readable by their owner only; no tool prints a private
key. Lose the operator key and you cannot rotate, unbond, claim or set a payout, and without a payout your rewards stay held for
good: keep two offline copies in different places (an encrypted USB stick each). The attestation and relayer keys can be replaced
(section 6).

**On the box**, the relayer account:

```sh
sudo ./packaging/strict-box/install.sh keys      # prints thor1... (the relayer account); send it a little RUNE
```

**On the offline machine** (the same package, unpacked, `npm ci` while online; then disconnect it):

```sh
npm run --silent hops-cli -- keygen --kind operator --out operator.key   # prints operator_vk
npm run --silent hops-cli -- keygen --kind attest --out hops-attest.key  # prints attest_vk
npm run --silent hops-cli -- register --attest-key hops-attest.key --operator-key operator.key \
  --operator thor1OPERATOR --relayers thor1RELAYER --endpoint https://node.example.org/private-api/hops/v1 \
  --chain-id thorchain-1 --proxy thor1PROXY > register.json
```

The signature names the proxy, so `register` runs once the launch values are known. It checks `--endpoint` against the
registry's rule before it signs (`--release b|c`, the proxy's release; `b` by default). For the box's endpoint, `https://` on
the DNS name its certificate is for, both rules take the same endpoints and the signed message does not depend on the option,
so the example leaves it out (`--release c` changes nothing there). `update-node --endpoint` does the same.

Carry `register.json` and `hops-attest.key` off the offline machine (a USB stick). **Submit** `register.json` from your operator
account with the bond (the proxy's `node_registry {}` query names it under `params.bond`: 100 RUNE at launch, `10000000000rune`
with RUNE's 8 decimals; the proxy bonds everything you attach, so attach exactly that; an invite-only registry needs your
invitation first), for example with the THORNode CLI on your online machine:

```sh
thornode query wasm contract-state smart thor1PROXY '{"node_registry":{}}' --node https://RPC   # .data.params.bond
thornode tx wasm execute thor1PROXY "$(cat register.json)" --amount 10000000000rune --from operator \
  --chain-id thorchain-1 --node https://RPC --gas auto --gas-adjustment 1.5 --gas-prices 0rune
```

**Set your payout, once, as soon as the registration landed.** Rewards and your bond go to a payout address your cold key sets.
Anyone can carry that signature, so a rewards claim works even if your chain address cannot send; the bond claim is still sent from
the operator's address. Why this matters: the operator account is a secp256k1 key, and secp256k1 is breakable. A thief with that key
could otherwise take your whole reward credit, and your bond too, since a bond claim pays the chain address and the thief sweeps it.
With a payout the chain key alone gets nothing: the proxy pays the payout whoever sends the claim. Until you set one the proxy holds
your rewards (`PayoutNotSet`, nothing is lost) and a bond claim pays the chain address. Choose an address whose key is neither on the
box nor the operator account's, a hardware wallet for instance. `set-payout` refuses the operator's own address, because that
protects nothing, unless you add `--allow-chain-address`.

The signature names your current `op_nonce`, which starts at the registration's height, not at 0, so it can only be made after the
registration landed:

```sh
# online: op_nonce (the box: sudo ./packaging/strict-box/install.sh payout), and the height for the expiry (below)
npm run --silent hops-cli -- payout --operator thor1OPERATOR --proxy thor1PROXY --rpc https://RPC
# offline
npm run --silent hops-cli -- set-payout thor1PAYOUT --operator-key operator.key --operator thor1OPERATOR \
  --nonce <op_nonce> --expiry <height+300> --chain-id thorchain-1 --proxy thor1PROXY > payout.json
# online: from any account that holds a little RUNE, no funds attached; the operator account is not needed
thornode tx wasm execute thor1PROXY "$(cat payout.json)" --from any-account \
  --chain-id thorchain-1 --node https://RPC --gas auto --gas-adjustment 1.5 --gas-prices 0rune
npm run --silent hops-cli -- payout --operator thor1OPERATOR --proxy thor1PROXY --rpc https://RPC   # payout thor1PAYOUT
```

**What a payout costs:** an address that has set one never registers again (`AddressRetired`), so that no later cold key reaches what
that payout is owed. To come back after leaving, register a new address, and while the network is invite-only it needs a new
invitation. You can change the payout at any time with another `set-payout`, until your final bond claim. It covers what you earn and
bond as an operator: what you delegate at other nodes stays the chain key's, since delegators have no cold key.

**Claim your rewards** from any account. The message carries no signature, and the coins go to the payout, not to the sender:

```sh
thornode tx wasm execute thor1PROXY "$(npm run --silent hops-cli -- claim-rewards --operator thor1OPERATOR)" --from any-account \
  --chain-id thorchain-1 --node https://RPC --gas auto --gas-adjustment 1.5 --gas-prices 0rune
```

`claim-rewards --operator ... --proxy thor1PROXY --rpc https://RPC` reads the payout first and refuses with what to do where the proxy
would refuse. Each claim pays at most 32 denominations. What the proxy answers:

| Answer | Meaning | Do |
| --- | --- | --- |
| `PayoutNotSet` | No payout is set: the rewards stay held, and neither the chain key nor anyone else can claim them | `set-payout` as above, then claim again |
| `AddressRetired` | A registration from an address that has set a payout | Register a new address |
| `InvalidRecipient` | The payout is a THORNode module account: the chain refuses a send to one, or turns it into a deposit | Another address (`set-payout` refuses it before it signs) |
| `InvalidParams` | The payout is the proxy itself | Another address (`set-payout` refuses it before it signs) |
| `NoRewards` | Nothing is credited to claim yet | Nothing |
| `BadNonce` | The signature names another `op_nonce` | Read it again and sign again. If you did not move it, see section 10 |
| `Expired` | The expiry has passed or is over 600 blocks ahead | Sign again |

**Install the attestation key** on the box, then delete the copy you brought:

```sh
sudo ./packaging/strict-box/install.sh attest-key /media/usb/hops-attest.key   # prints attest_vk: compare with the one you registered
```

**Link the relayer account** to the node. The registration names the relayer account; the relayer account must name the node
back (`node { set_operator { operator } }`, sent from the relayer account), or the proxy does not count it as the node's and the
node's heartbeats from it are not the node's. Fill in the operator and the launch values in `/etc/redacted-node/hops.env`
first (`HOPS_NODE_OPERATOR`, `REDACTED_PROXY` and the rest of "The launch values" in section 3; an answer left empty at the
install is still a placeholder), and give the relayer account a little RUNE. Then, on the box:

```sh
sudo ./packaging/strict-box/install.sh link --dry-run   # reads the node, prints the message, sends nothing
sudo ./packaging/strict-box/install.sh link             # signs it here from relayer.key, sends it through this box's THORNode
```

`link` runs the release's `hops-cli link`: the key stays in its file (no keyring, nothing inside a THORNode container), the
transaction goes through `REDACTED_RPC` (this host's THORNode). It reads the node first: a registered node must name this
relayer account (otherwise it refuses and sends nothing: `update-node --relayers` first), a link that shows already is not sent
again. A node not registered yet is linked ahead: the order of registration and link is free, and the link counts once the
registration names the account. After the send it reads the node again and fails unless `node {address}` shows
`relayers[].linked: true`.

**Start** once THORNode is in sync:

```sh
sudo ./packaging/strict-box/install.sh start
sudo ./packaging/strict-box/install.sh health    # {"status":"ok", "checks":{"chain":"ok","node":"active","disk":"ok"}}
```

`start` refuses while a key is missing, `hops.env` holds a placeholder, the node's own check refuses the release or the
settings, or THORNode is still catching up. The node starts closed and opens once the chain shows it registered and active with
this attestation key (a new node may first be on standby until the churn admits it: that is normal, `node: standby`).

Every operator message needs your next `op_nonce` (it starts at the registration's height, not at 0) and an expiry at most 600 blocks ahead:

```sh
thornode query wasm contract-state smart thor1PROXY '{"node_keys":{"operator":"thor1OPERATOR"}}' --node https://RPC   # .data.keys.op_nonce
thornode query wasm contract-state smart thor1PROXY '{"node_payout":{"operator":"thor1OPERATOR"}}' --node https://RPC # .data: the payout, or null
curl -s https://RPC/status | jq -r .result.sync_info.latest_block_height                                            # expiry: this + 300
```

## 5. Operate

| Command | Shows |
| --- | --- |
| `sudo ./packaging/strict-box/install.sh status` | Containers, THORNode's height and sync, where its history starts, the history profile, the disk, the rolling resync and whether its timer runs, the release, the node (status, key, verifiers and a scheduled switch), missing keys and settings |
| `sudo ./packaging/strict-box/install.sh health` | The node's health; exit 0 ok, 1 degraded, 2 down, 3 no answer (for your own monitoring) |
| `sudo ./packaging/strict-box/install.sh payout` | Your `op_nonce`, read first, and your payout, read after it (section 4). The node's log says so once when none is set, and with `ALERT` when it changes |
| `sudo ./packaging/strict-box/install.sh index` | The own-funds index: accounts known, indexed, pending, failing, unindexable, the oldest and newest checkpoint, where THORNode's history starts (`--rebuild` starts it over) |
| `sudo ./packaging/strict-box/install.sh resync --rolling` | A rolling resync now (room permitting), as the timer would run one: as its own unit `redacted-hops-resync-now`, whose log follows in the terminal (closing the terminal or Ctrl-C ends only the following; `journalctl -u redacted-hops-resync-now -f` shows it again; `systemctl stop redacted-hops-resync-now` stops the resync and removes its second THORNode). `sudo /opt/redacted-hops/rolling-resync.sh --check` says whether one is due and possible |
| `sudo ./packaging/strict-box/install.sh snapshot [--check]` | THORNode from the newest published snapshot (section 3); `--check` names the archive and the room it needs and changes nothing |
| `journalctl -u redacted-hops` | The node's fixed status lines (never a request, a client address or a key); `ALERT` lines for verifier disagreements |
| `journalctl -t redacted-hops-disk` | The disk guard's alerts |
| `docker compose --project-directory /opt/redacted-hops logs thornode` | THORNode |

**Status page.** `https://<domain>/private-api/hops/v1/health` answers 200 with `{"status":"ok"|"degraded", "height", "checks"}`
and 503 with `"status":"down"`. The checks, in fixed codes: `chain` (`ok`, `unreachable`, `stalled`: no new height for 3
minutes), `node` (`active`, `standby`, `unregistered`, `inactive`, `key_not_registered`, `emergency_exit`), `disk` (`ok`,
`low`, `critical`, `stopped`, `unknown`), and only while it is so `reader` (`behind`: THORNode is catching up or this host's clock runs over 2 minutes ahead of the chain; degraded, new holds are refused with `429 BUSY`, kind `chain_behind`, and what the node holds waits: check `timedatectl`; once the reader is current the holds whose window is still open land and the files of the others are removed). For Upptime (status.redacted.gg): the URL, `expectedStatusCodes: [200]`, and
`__dangerous__body_degraded: '"status":"degraded"'`.

**What the node does by itself:** relays with independent verification before it pays gas and, since pass 14, **screens every payee
of a relayed message** (a withdrawal's recipient, a Spending account's payments, THORChain memo destinations) before it pays gas,
refusing a listed one (`RECIPIENT_REFUSED`), and a held message's payees once more right before its send: a node policy that honest nodes enforce, not an on-chain guarantee (the
proxy itself does not screen recipients); attests deposits (Ozone, and where the money came from: debit-aware since pass 14), own-money
returns and (pass 14) screened third-party returns, signs one attestation root per block, heartbeats about every 600 blocks, the churn and admission cranks, the queue crank,
reject votes on flagged entries, watch duty (re-verifies every proof that lands, keeps and gossips second proofs, challenges a
watched item without one 600 blocks before its eligibility), Alarm votes on a verifier disagreement, and the own-funds index (every
registered Spending account's history checkpoint read again at least daily, so that it stays inside THORNode's window of blocks). Privacy rules §8.4:
no access log anywhere (Caddy excludes even its error lines), no request body stored but a held message (the message itself, until it is public on chain or its window closes, nothing about the client; see "Disk and pruning" for what that means for a stolen disk), rate limits by a daily-salted hash only.

**The queue crank and a stalled head (errata E-58 (1), E-64, E-78).** One `queue_release` walks at most 120 entries from a denomination's head (4 × its limit of 30), and a held entry (under an unanswered challenge, frozen by Alarm, in the hold at the entry into Bunker-K) uses up that window. The node reads the same window a page at a time, so its crank pays what lies behind up to 119 held entries. With 120 held entries in a row and something payable behind them no crank by anyone pays it: the contract answers `NothingToRelease`. From 240 held entries in a row the node reports a stall without reading further, so there may be nothing payable behind them. The node then sends nothing, adds one to `hops.crank.queue.nothing_to_release` and `hops.crank.queue.stalled` at each check (the metrics line of the log; the gauge `hops.crank.queue.stalled_denoms`), writes one line an hour, and `GET /node` lists the denomination in `jobs.queue_crank.stalled`. **Alert on that list not being empty.** It ends by itself when the holds end, and what to tell the owners is in section 10. A node that is not serving (on standby, closed) reads no queue, so its list is empty and says nothing about the queue. A parked item (the recipient's chain refused an instalment) has left the order: no reading of the queue lists it and the node does not count it; `queue_item { id }` shows it, and `queue_redirect_home` or `queue_audit_release` pays it.

**Coins of the default class (errata E-84, E-92).** With `*` configured, every coin can have a queue, and anyone can queue a payout in a coin of their own. The node reads the proxy's `queued_denoms` to its end; the watch, the `queues` feed and the drive snapshot cover every coin in it. The queue crank reads the named coins at every check and the class coins in turn, at most 128 a check, so each is reached within ceil(coins / 128) checks whatever sorts before it. `hops.crank.queue.class_deferred` above 0 and the hourly line `... coins of the default class have a queued payout, more than the 128 ...` say that some wait for a later check; a long wait there is the cost of many queued coins, not a fault. `hops.chain.class_denoms_capped` above 0 (and its hourly line) says the list was cut: only a proxy without `queued_denoms` (its bank balances, at most 512 coins) or an answer that did not end does that, so upgrade the proxy or check the RPC. `hops.crank.queue.read_failed` counts coins whose queue could not be read; the crank goes on with the others.

**Liquidity adds.** A Spending account's RUNE add to a Layer-1 pool without the paired address is relayed only after two reads of THORNode over `REDACTED_RPC`, right before the send: the pool under the add's name, and the account's record in it (errata E-106). A record that names an address or holds a deposit the account did not make is refused (`403`, `kind: liquidity_paired`), and so is a name THORNode holds no pool with RUNE under (`liquidity_pool`). A read that gets no answer refuses the relay with `503`, `kind: liquidity_record_unavailable`, and the client asks again or asks another node. `hops.relay.screen.liquidity.unavailable` rising while other relays pass means your THORNode does not answer these reads: check it as for any RPC fault. `.clean`, `.paired` and `.no_pool` count the other outcomes. The proxy reads that record itself, in the add's own transaction, only where it checks the call against a policy: an agent's call, or the full key of an account whose owner policy lets THORChain calls go `to_self`. Elsewhere the node's own reads would be the only guard, and the node that holds the signed call could stage a side between them and the block, so the node relays the add only there: under the full key it reads the account's owner policy first, with the changes of it the account has waiting (the proxy applies a due one in the add's own transaction), and without one in force through the call's expiry, or under `deny` or `swap_to_self`, the add is refused (`403`, `kind: unscreenable`; `hops.relay.screen.liquidity.unchecked`), as it is under the safe key. On the previous release's proxy such an add is refused in every spelling of the pool.

**Sponsorship and the relayer balance (pass 14).** The node pays the creation fee of the accounts it sponsors and the gas of every relay.
The sponsorship policy bounds it: a daily count and budget (`HOPS_SPONSOR_PER_DAY`, `HOPS_SPONSOR_DAILY_BUDGET`, kept across restarts in
`sponsorship.json`), a fee cap above which a DAO fee raise pauses sponsoring until you raise the cap (`HOPS_SPONSOR_MAX_FEE`), buckets per
client and per IPv6 /48, a separate allowance for `fund { create }`, quotas for fee-less relays, and a relayer balance floor
(`HOPS_RELAYER_BALANCE_FLOOR`, 20 RUNE by default) below which the node relays only fee-bearing calls and verified ZK actions. Watch
the metrics line of the node's log (`hops.sponsorship.sponsored_today`, `spent_today`, `feeless_today`, once a minute) and the journal's half-budget line; alert on the burn rate. `GET /node` shows the policy only. With `CORS_ORIGIN=*`, the default, a hostile page can spend these node-wide limits from its visitors' addresses, as a script holding those addresses always could: about 50 visitors at 10 creations each reach the 500 a day, and the node then sponsors no creation until the UTC day ends; 100 visitors at 50 fee-less relays each reach the 5,000 a day, whose gas has no RUNE budget, only that quota and the balance floor (`spent_today` counts creation fees only). So watch `sponsored_today` and `feeless_today` against their limits, the relayer balance, and `hops.sponsorship.refused.*`.

**The own-funds contract policy (pass 14, D12; the same action, 30.11.2026).** Where no price can value the conversion, a coin that the
contract a Spending account called and paid own value in the same action made in that action (its receipt for the deposit, or a fill of
one of Rujira's FIN pairs) is its own money, in the proportion of what that contract was paid (the owner's rule: own money coming back
after the person's own action never waits; a FIN swap into or out of a coin no market prices and any app's receipt included). A coin no
market prices is one no THORChain pool names and FIN's pairs and books, read in full at that block, do not price; a read that failed or
was cut short is no such answer. What the contract kept of the input and the coins it made of it count once, either or: the input is own
again when those coins go back to it. A coin a contract only held and paid out, and such a coin sold to any contract but a FIN pair, are capped. Where a price
values the conversion, in the account's own call too, and for every other contract payout to a
Spending account (a later call, a user-priced claim), it counts as its own money only up to the market value of what it put in plus 5 %, unless the DAO's policy (`own-funds-contract-policy.json`, shipped with the release under the DAO's
pin `own-funds-contract-policy.pin.json`) lists the contract as self-only: the release lists Rujira's Ghost vaults by code checksum bound
to Rujira's deployment (created by Rujira's deployer or DAO and administered by the DAO, with no other code in force from the account's
first payment into the vault to the payout, by the contract's history at the reading's height), whose receipts for an own deposit and
whose withdraw, interest included, are own. The same code under anyone else's creation or admin is capped (FU-REVIEW4 H1). The node
refuses to start when its copy's hash differs from the pin: compare the pin with `values.json` `OWN_FUNDS_CONTRACT_POLICY_SHA256` of the
DAO package. You may only tighten the policy (`HOPS_OWN_FUNDS_CONTRACT_POLICY_OVERLAY`), never loosen it; an address in the overlay caps
that contract even where an entry covers it by code.

**Admission windows at 0 (pass 14, D3).** When the DAO sets a window to 0 (`GET /node` `windows`), one node's leaf is the whole screening:
a node without the full source check (no own-funds RPC) attests no deposit while the deposit window is 0, and no screened return while
the unattested wait is 0 (`window_zero_light_node`); keep the screening record (duty 4): with a zero window it is the only trace of the
decision. The runbook's rule: 0 only with at least three active full nodes and an armed guardian.

**The screening record's bounds.** One UTC day's file at most 256 MiB, all day files together at most 4 GiB (`REDACTED_SCREENING_RECORD_MAX_DAY_BYTES`,
`REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES`). The last quarter of each is kept for exits and reject votes: at three quarters the attest routes answer
`503`, `kind: screening_unavailable`, at seven eighths signed calls (`account_call`, `agent_execute`) do too, at intake and at a held send, while withdrawals, held
withdrawals and votes go on, and the journal gets one line an hour (`Screening record at its reserve`; metric `screening.record_reserve.day` or `.total`). A client also has
a daily allowance of signed targets at this node, 1,000 and 4,000 per IPv6 /48, then `429 BUSY`, `kind: call_allowance` (metric `hops.relay.call_allowance_spent`), and it asks another node. The day bound clears at
00:00 UTC. The total bound clears when you move whole days out of the screening directory, checked every minute, so copy old day files away from time to time: you keep them as
evidence, the node no longer needs them. At the hard bound nothing new can be recorded and new exits and votes stop too (`screening.record_full`). What lies past seven eighths
only proof-carrying relays, addresses the chain binds and votes can spend, so every new line there costs a new proof: watch `screening.record_reserve` on a node whose day file grows
fast, and expect signed calls to new payees to wait for another node or for 00:00 UTC when a flood has reached seven eighths.

**The disk guard** reads the free space of THORNode's disk, Docker's and the node's every 5 minutes and measures the use per day.

| Level | When | What happens |
| --- | --- | --- |
| `ok` | more than 150 GiB free and more than 30 days left | nothing |
| `low` | below 150 GiB or fewer than 30 days left | alert (journal, your webhook), daily; `/health` degraded |
| `critical` | below 60 GiB | alert; the node takes no new blobs (507 `DISK_LOW`); everything else goes on; a second THORNode a rolling resync left over (running or not) is removed |
| `stopped` | below 25 GiB | THORNode stopped cleanly (2 minutes' grace) before the disk fills; `/health` down (clients use other nodes); started again by the guard once more than 60 GiB are free |

At `low`: `sudo ./packaging/strict-box/install.sh resync --rolling` (a new state sync beside the running THORNode, then the switch:
the transaction index starts small again, the own-funds index continues; it needs room for a second THORNode's peak above the
critical line, 196 GiB free with the defaults and more once the running THORNode is larger than 136 GiB, and 16 GiB of memory
available for some hours; `sudo /opt/redacted-hops/rolling-resync.sh --check` says how much), or grow the disk. `install.sh resync` without `--rolling` wipes THORNode's data first (hours of downtime) and the
own-funds index cannot continue any account it knew: use it only when the rolling one cannot run.

## 6. Disk and pruning

**Encrypt the disk.** Use full-disk encryption (LUKS), or at least a LUKS volume for `/var/lib/redacted-node` and `/etc/redacted-node`: the node's keys live there, and so does every held message, a file under `/var/lib/redacted-node/hops/holds` until it is sent or its window closes (about 6 hours at most, 2 GiB by default). A stolen disk or a provider's snapshot of an unencrypted disk shows the held messages in clear (what goes on chain when they land; a removed file can be recovered until it is overwritten, so also a message that never landed) and each one's arrival: the file's creation and change times (the node sets only the modification time to 0, which helps against a backup or an `rsync`, not against the disk), and for an exit part with a constant hold `submit_before` less the hold. Parts handed to this node together can then be grouped before they land. The files hold no address and nothing else about the client. Encryption the provider holds the key to protects against a stolen drive, not against the provider. With LUKS a reboot waits for the passphrase (`dropbear-initramfs`, or the provider's console); while it waits the node is down, the held messages' windows run on, and those still open get new heights when it is back.

What the node needs from THORNode's history, and what the box keeps (owner's decision of 2026-10-20: operators run small disks, so
the window of blocks is the default and the own-funds index keeps own-money returns instant):

| Need | From | How far back | Box setting |
| --- | --- | --- | --- |
| Feeds at a pinned height (headers, deposits, slow, queue, …) | application state | 600 blocks (`FEED_PIN_WINDOW_BLOCKS`) | |
| Attestations | application state | 600 blocks (`MAX_ATTESTATION_VALIDITY`) | |
| Own-funds reading: balances at its height, pool prices of the last hour buckets (recorded by the node itself) | application state | the reading's height; after an outage, the buckets still in the window | `--pruning-keep-recent=14400` (one day) |
| Watch duty: re-verify the first proof of every queued item | blocks and transactions | Δq ≤ 28,800 (`queue_delay_blocks`' bound) + Alarm freeze ≤ 43,200 + a challenge's 43,200 (spec §6.4, §11) = 115,200 | `window` (default): 129,600 (+ a day for an outage) |
| Own-funds attestation: a Spending account's whole history | the own-funds index, then blocks, results and the transaction index above its checkpoint | the index holds the checkpoint; the chain is read from the block after it | the node keeps every account's checkpoint within the window (read again at least every `HOPS_OWN_FUNDS_FOLLOW_BLOCKS` = 14,400) |
| Searches | transaction index | as above | `minimal`: `execute._contract_address`, `instantiate._contract_address`, `transfer.sender`, `transfer.recipient`, `secured_asset_withdraw.rune_address`, `tcy_claim.rune_address`, the ends of swaps: `refund.from`, `refund.id`, `outbound.in_tx_id`, `scheduled_outbound.in_hash`, `streaming_swap.tx_id`, and the rebonds and operator rotations that touch a node bond: `rebond.old_bond_address`, `rebond.new_bond_address`, `operator_rotate.signer`, `operator_rotate.operator_address` |

THORNode indexes a block with the list it ran with then. A box upgraded from a release whose list did not hold the ends of swaps finds
no end recorded before the upgrade: a swap of a Spending account's own secured coin that THORNode refunded then, and never took,
keeps that coin held as a running swap until it leaves the swap rule's window (28,800 blocks, two days). Every swap from the upgrade
on is seen when it ends, and a resync indexes the whole new history with the list.

**Node bonds (owner's decision of 2026-12-06).** A Spending account can bond RUNE to a THORChain node (`BOND:<node>`) and unbond it
(`UNBOND:<node>:<amount>`, zero coins; amount 0 leaves the whole bond). The relay screen serves both under this release's account code:
the node of a bond is screened like a destination, and so are its operator and the other providers THORNode lists for it; an unbond
names nobody it pays and is never refused for its node. The node operator
must first add the account as a bond provider (`BOND:<node>:<account>` from the operator): before relaying a bond, the node reads
THORNode's record of that node on its own RPC and refuses the bond unless the node exists, lists the account as a provider and is not
operated by the account (`403`, `kind: bond_node_unknown`, `bond_node_not_provider` or `bond_node_operator`; `503`,
`kind: bond_node_unavailable`, when THORNode does not answer or is behind the chain: check it as for any RPC fault and its time sync,
`hops.relay.screen.bond.unavailable`). The RUNE that comes back is the account's own money, as from RUNEPool, only while no rebond and no
operator rotation touched that bond, and the node can only know that from the four `rebond` and `operator_rotate` keys of the list.
THORNode indexes them only from the block it first started with this release's list, so the node reads them only when you say where
they start: set `HOPS_OWN_FUNDS_BOND_INDEX_FROM` in `/etc/redacted-node/hops.env` to the chain's height after THORNode restarted with
this release (`install.sh status`, or any later block) and restart the node. Never set an earlier block: the index answers for blocks
it did not index with nothing, and the node would take that as "nothing touched the bond". Unset, every bond payout waits as
third-party money, as before; a bond made before that block waits too. A rolling resync keeps the list, so the setting stays right
after it. On an external THORNode (`BOX_THORNODE_RPC`) its operator must index the four keys (or every event) from that block on.

- **The own-funds index** (`/var/lib/redacted-node/hops/own-funds-index`, `docs/hops-node.md` "Own-funds index"). The own-funds
  accounting used to read a Spending account's history from its creation and keep it in memory only. Now the node keeps, per
  account, the verified checkpoint of that history on disk: exactly what the attestation reads (every credit with who paid it, the
  Reserve's funding, every debit, the balances at the checkpoint's height), written crash-safe and checked when read back. An
  attestation reads the chain only above the checkpoint; the follower reads every registered account again at least once a day,
  stalest first, so no checkpoint falls out of the 9-day window (the node may be down for eight days). It is proven to answer
  exactly as a node with the whole history (random histories, and every account of the local chain: `packaging/strict-box/README.md`).
- **What this node cannot attest.** An account created before THORNode's history starts whose checkpoint the index never held, or
  whose checkpoint fell behind the window (the node was down for more than 9 days, or `install.sh resync` wiped the blocks it
  continued from): the node answers `503 OWN_FUNDS_UNAVAILABLE` with `kind: history_not_indexed` (an hour's `Retry-After`), and the
  client asks another node or sends the return without an attestation, where it waits in the admission window as third-party money
  does. A node that joins late therefore attests the accounts made after it joined, and every older one once the index covers it
  (never, unless another node's history reaches it: older nodes cover older accounts). `install.sh index` counts them
  (`unindexable`). There is no import of another node's index: a checkpoint carries block-event facts (THORChain's payouts in
  EndBlock) that a pruned node cannot check against its own chain, and an attestation on an unchecked checkpoint would let foreign
  money skip the admission window, the very thing the index protects.
- **Archive RPCs: older accounts on their own.** Name archive RPCs in `hops.env` (`HOPS_OWN_FUNDS_ARCHIVE_RPCS`: two or more on
  different hosts whose answers must agree, or one of your own with `HOPS_OWN_FUNDS_ARCHIVE_OWN=true`) and the node reads every
  `unindexable` account from them into its index by itself, the accounts an attestation asks for first, with the same reader and trust
  rule as the re-index below. Its attestation then says `Retry-After` 600 instead of an hour, and the next ask attests. The account's old
  payouts are priced from the same archives where THORNode pruned the pools. `GET /node` shows the work under
  `jobs.own_funds_index.backfill`.
- **Re-index one account (CR-6).** For an account this node counts as `unindexable`, read its whole history from archive RPCs
  (Tendermint RPCs with the transaction index that reach the account's creation) with the node's own settings, as the node's user:
  `sudo ./packaging/strict-box/install.sh reindex-account --account <address> --archive <url>,<url>[,<url>]`, or with one archive of
  your own `sudo ./packaging/strict-box/install.sh reindex-account --account <address> --archive <url> --own-archive`. The box runs the
  release's `hops-cli reindex-account` as `redacted-node` with `hops.env` alone (the attestation key is not needed); `hops-cli` run
  as another user than the index's owner, root included, is refused before it reads anything (a root-owned checkpoint is one the node
  cannot read). It may run while the node runs: each write has a temporary file of its own, and the node removes only temporary files
  an hour old; a checkpoint it cannot read is left as it is and counted (`own_funds_index.read_failed`). It reads through the same reader the attestation
  uses and leaves the verified checkpoint in this node's own index; the node continues from it on its own chain at the account's
  next reading, no restart. The archives' answers become this node's reading of that account's past, as its own RPC's are for the
  rest: name two or more independent ones on different hosts (every answer must agree, or nothing is written), or one you run
  yourself and trust as your own RPC (`--own-archive`; one archive without it is refused). It writes only into the node's existing
  index (the same chain and proxy), never a new or another one.
- **CometBFT 0.38 (THORNode 3.20.3) never prunes its transaction index**, also not with `min-retain-blocks` (tested,
  `packaging/strict-box/test/pruning-localnet.sh`); the minimal event list keeps its keys fewer, but every transaction's result is
  stored whatever the list, so plan with the measured 0.65 GB a day. A new state sync starts it small again: the **rolling resync**
  (`rolling-resync.sh`, every `BOX_RESYNC_DAYS` = 14 days at night) state-syncs a second THORNode beside the first (`thornode-next`,
  hours), waits until the own-funds index is past the new history's start (the follower's daily pass), then stops the old one,
  swaps the directories and starts the new one on the usual ports: the node sees `chain: unreachable` for a minute, the index
  continues, the old data is removed. It needs room on the data disk for the second THORNode's peak (`BOX_RESYNC_PEAK_GIB`, 136
  GiB: a state sync fetches the chain's state, not the running THORNode's blocks and transaction index, so the running one's size
  is no estimate of it) above the disk guard's critical line (`BOX_DISK_CRITICAL_GIB`, 60), at least `BOX_RESYNC_FREE_GIB` (150),
  and `BOX_RESYNC_RAM_GIB` (16) of memory available for those hours, and says so (journal, webhook) when it cannot run. While the
  second THORNode fills the disk it reads the free space again at every look (every minute while it syncs, every 5 minutes while
  the index catches up, once before the switch); at the critical line it gives up and removes the new data, so the resync never
  brings the guard's 507 for new blobs or its stop of THORNode, also when the chain's state has outgrown the peak (raise
  `BOX_RESYNC_PEAK_GIB` then). A second THORNode left over by a resync that did not finish (a reboot, a kill) is removed with its
  data by the next run, the timer's daily one included (also with `BOX_RESYNC_DAYS=0`), before the room is measured; `--check`
  names it and counts its room as free; while a resync runs, `--check` says so and names no leftover. A resync that is stopped (`systemctl stop`, or a hangup, interrupt or terminate signal) removes its second THORNode
  at once, before the switch; during the switch (minutes) it finishes the switch first. Its lock is
  `/run/redacted-hops/resync.lock`, which a reboot clears, and names the resync's process by its pid and start, so a lock a killed
  resync left never holds the next one off. The disk guard removes a leftover second THORNode at its critical line, and below its
  stop line stops or removes the second THORNode before it stops the first. The
  second THORNode runs with an eighth of the first's CPU weight and the lowest IO weight (`cpu_shares` 128, `blkio_config.weight`
  10); the IO weight counts only where the disk's scheduler weighs groups (BFQ; Docker drops it with a warning elsewhere, and on
  NVMe the default scheduler is `none`), so there the free-space checks and the CPU weight are what protect the running THORNode. The plain `install.sh resync` (stop, wipe, sync) is for a
  broken state only: the index cannot continue the accounts it knew, since the blocks after their checkpoints are gone.
  For the 28,800 blocks after a resync the swap rule's call window reaches below the new history's start, where the
  transaction index holds no call: the node then also reads THORNode's whole swap queue at each reading's height
  (`screening.senders.swap.index_short`), so a swap an account started before the resync stays held while THORNode holds it, and
  an account with none is attested at once.
- The minimal list is checked against every search in the node's source by `packaging/strict-box.test.cjs`; a node release
  that searches another attribute fails that test until the list names it.

Measured on mainnet (THORNode 3.20.3, one 8-core server, 2026-10-03; `packaging/box/README.md`), and what follows from it:

| | Figure |
| --- | --- |
| After the state sync | 99 GB (`application.db` 82.8, the sync's chunks 12.5, `wasm` 2.1, the rest 2); 136 GB at the sync's peak. With `keep-recent` 14,400 the application state is bounded to a day of versions; its size with that setting is not measured |
| Blocks | 57 KB a block (`blockstore.db`): the window of 129,600 blocks is 7.4 GB, steady (older blocks are pruned); `since-start` adds 0.82 GB a day |
| Transaction index | 45 KB a block with every event: 0.65 GB a day, 9 GB in 14 days, 237 GB in a year; never pruned, reset by a resync |
| Application state over time (node1, 2026-11-11) | `application.db` does not shrink though `keep-recent` bounds its versions: 82.8 GB after the sync, 106 GB 16 days later. Once it no longer fits the page cache, THORNode reads the disk at every block and holds every query 2 to 6 s (measured on the API, a block every 6 s): balances and dry runs stall. A new state sync (the rolling resync) starts it small again, hence 14 days |
| Own-funds index | a file per Spending account, tens of KB for an ordinary history, a few MB at most (the reader compacts beyond 100,000 entries); the node keeps at most about 100 MB of it in memory |
| The node's own state | second proofs at most 0.5 GB, blobs at most 1 GiB, the screening record small (at most 4 GiB under a long flood), pool recordings small |
| **`window` + rolling resync every 14 days (the defaults)** | about 125 GB in steady state (up to 105 state + 7.4 blocks + up to 9 index + 2 node); about 260 GB while a resync runs (a second THORNode, 136 GB at its peak). **A disk with the 500 GiB free the installer asks for keeps 150 GiB free throughout a year**, and the disk guard never leaves `ok`; a nominal 500 GB disk (465 GiB usable) does not pass the installer's check. 1 TB is advised: the application state grows between resyncs (below), and every resync needs room for its second THORNode |
| `window` without the resync | about 350 GB after a year (the index's 237 GB): the guard says `low` (under 150 GiB free) after about a year on a disk with the 500 GiB free the installer asks for; 1 TB lasts about three years |
| `since-start` | about 640 GB after a year (blocks 300 GB, index 237 GB): 1 TB, and a resync within the second year |
| Memory | THORNode 4.3 GiB steady (page cache beyond that), 14.3 GiB at a state sync's peak; the node at most 2 GiB (`MemoryMax=2G`); a rolling resync runs both THORNodes: about 24 GiB in all, so 32 GiB are advised; with 16 GiB the rolling resync refuses and you resync by hand |

## 7. Rotate

Errata E-30: another `attest_vk` starts a new key generation; every attestation root signed under the old key is dead from the
update's block on (clients ask again). The node never signs for a rotated key, and stays closed until it runs the new one.

**Attestation key** (at any time; at once if the box may be compromised):

```sh
# offline
npm run --silent hops-cli -- keygen --kind attest --out hops-attest-2.key
npm run --silent hops-cli -- update-attest --attest-key hops-attest-2.key --operator-key operator.key --operator thor1OPERATOR \
  --nonce <op_nonce> --expiry <height+300> --chain-id thorchain-1 --proxy thor1PROXY > update.json
# online: submit update.json from the operator account (no funds); then on the box:
sudo ./packaging/strict-box/install.sh attest-key /media/usb/hops-attest-2.key   # installs it, restarts the node
```

The node is closed between the update's block and its restart with the new key (minutes). The old key is kept as
`hops-attest.key.retired-<time>`: shred it (`shred -u`) once the new one serves.

**Relayer account or endpoint** (a new domain, a compromised relayer key):

```sh
sudo mv /etc/redacted-node/relayer.key /etc/redacted-node/relayer.key.retired && sudo ./packaging/strict-box/install.sh keys
# offline: --relayers and/or --endpoint
npm run --silent hops-cli -- update-node --relayers thor1NEWRELAYER --operator-key operator.key --operator thor1OPERATOR \
  --nonce <op_nonce> --expiry <height+300> --chain-id thorchain-1 --proxy thor1PROXY > update.json
# online: submit; then on the box (the new relayer account names the node back)
sudo ./packaging/strict-box/install.sh link && sudo systemctl restart redacted-hops
```

A new domain: `BOX_DOMAIN=new.example.org`, run `install.sh` again (Caddy gets the new certificate), change `HOPS_ENDPOINT` in
`hops.env`, and `update-node --endpoint https://new.example.org/private-api/hops/v1`. The operator key itself is not rotated by
`hops-cli` yet (section 12); `node.update` rotates it only while the node is Active, and refuses after an unbond, an eviction or a removal.

## 8. Optional roles

**Aggregate** (batches of proofs; WP-F's gated release prover, `crates/hops-agg/scripts/build-agg-release.sh`): 32 GiB of
memory. Put the binary at `/opt/redacted-hops/bin/agg` (root, 0755) and install with
`BOX_AGGREGATOR=/opt/redacted-hops/bin/agg BOX_AGGREGATOR_SET_DIGEST=<the set it was built for> BOX_REPLACE_SETTINGS=1`: the
role, `HOPS_AGGREGATOR` and the digest go into `hops.env`, and a drop-in raises the unit's `MemoryMax` to 20G. A batch the
prover cannot make goes out action by action, so a missing or wrong prover never loses a user's action. The release's
Linux prover (hops `release/b-expiry` `512fa8e`, INTEGRATION.md §5.1; new since the SHA chip's range checks changed the
aggregation keys, errata E-75 (8): the earlier prover `ef543919…` makes proofs the current aggregation verifier
refuses; `build-agg-release.sh --target x86_64-unknown-linux-musl` from a clean export, byte-identical from two export
directories): SHA-256 `a8785986549043bfe001d57d98cda00dadffdd39de3fb860e833e65e19132520`, 6,641,168 bytes, for the aggregation
key set `74d9e5c0…` (unchanged; `BOX_AGGREGATOR_SET_DIGEST`, read it from the aggregation verifier's `vk_set {}`). Compare its SHA-256 before
you install it (the installer pins no aggregator); it has not run on Linux yet: prove one N = 1 batch on the box and check
its time and memory before you enable the role.

**Watchtower** (for an owner's own node, spec §8.6): it holds `V` (and, to act, the veto key and `home`, `hsalt`), so run it only
on a node you own. Make `/etc/redacted-hops-watchtower` (owner `redacted-node`, 0700), put the watchtower file and the veto key
files there (owner `redacted-node`, 0400), add `watchtower` to `HOPS_ROLES` and `HOPS_WATCHTOWER_FILE=/etc/redacted-hops-watchtower/watchtower.json`
to `hops.env`, then `systemctl restart redacted-hops`. The file's format: `docs/hops-node.md`, "Watchtower file".

## 9. Upgrade

**A new node release** (a new package): check its download, unpack it, and from it:

```sh
sudo ./packaging/strict-box/install.sh upgrade    # stage, install, check against hops.env, switch `current`, restart
sudo ./packaging/strict-box/install.sh health
sudo ./packaging/strict-box/install.sh rollback   # if needed: back to the release before
```

The socket stays open during the restart (requests wait), so an upgrade drops nothing. `upgrade` also replaces the box's files
with the package's (new image pins) and applies them (`docker compose up -d`). With `BOX_RESYNC_DAYS=0` it turns the rolling
resync's timer on, for its daily removal of a second THORNode a resync left over; with none set (a box from before the timer) too, and
the timer then resyncs every 14 days. At any other value a timer you turned off stays off. `status` says whether the timer runs, as
systemd reports it.

**Before the launch values are in.** `upgrade` first runs the new release's own check against `hops.env` and switches nothing
if it refuses. So it refuses on a box installed before launch, whose `hops.env` still holds `<STRICT_PROXY_ADDRESS>` (or another
placeholder), and on a box without the independent verifier (section 3). Such a box takes a newer package (a new THORNode image before its height, say) with the
installer itself, run from the new package's unpacked directory:

```sh
sudo BOX_STAGE=1 BOX_REPLACE_FILES=1 ./packaging/strict-box/install.sh   # Enter at the operator and proxy questions: hops.env is kept
sudo ./packaging/strict-box/install.sh status
```

It stages the package's node release and switches `current` to it (the release before stays for `rollback`), replaces the box's
files with the package's (new image pins), keeps `hops.env` and THORNode's data, and starts THORNode on the pinned image. Once
the launch values are in `hops.env` and the verifier is installed, take every newer package with `upgrade`.

**A rollback** switches `current` back and keeps the node's state as the newer release left it. The older release reads that state;
three parts of it need a look:

- **The own-funds index** (`own-funds-index/`). A checkpoint keeps the fields a newer release added (its revision, THORChain
  positions, mint receipts, TCY rewards) only while a release that knows them writes it. The older release reads every account
  again within a day (`HOPS_OWN_FUNDS_FOLLOW_BLOCKS`) and writes its checkpoint again without them. Back on the newer release, an
  account whose creation THORNode still holds is read again from its creation; any other keeps the older reading, and a payout
  from an LP, RUNEPool, TCY or Ghost position recorded there counts as third-party money and waits, until `install.sh
  reindex-account` reads the account from archives. So copy the index before the rollback, and put the copy back before you
  upgrade again while THORNode's history (`install.sh status`, "history from block") still starts a thousand blocks or more
  below the copy's oldest checkpoint. Past that, keep the index as it is: a checkpoint the history left behind cannot be continued.
  A checkpoint that holds a node bond of the account's own (`bond:<node>`, owner's decision of 2026-12-06) is one an older
  release cannot read: it drops it as damaged (`own_funds_index.corrupt`) and reads that account again from its creation where
  THORNode holds it, else the account goes to another node until the copy is back.
- **The return kits** (`return-kits/`, only with `HOPS_RETURN_KITS=true`). A release from before the owner's signed kits (C2;
  2e05191 is one) takes a signed kit for no kit and deletes its file at its first start; it keeps the unsigned ones. Back on the
  newer release the owner's page-free return then has no kit for those accounts. So copy the directory before the rollback, and
  before you upgrade again put the signed kits from the copy back into the directory, each over any kit someone posted for its
  account in between (the signed kit wins there, as on the newer release). Every other file stays as the older release left it:
  never replace the directory with the copy, which would bring back kits the older release used or let go. A kit whose time ran
  out meanwhile leaves at the watcher's next look.
- **The pool-price recordings** (`screening/pool-depths/`, under `REDACTED_SCREENING_STATE_DIR` when it is set). Every release
  reads every line of them. An older release that writes the file again leaves out the marks a newer one adds, and the newer one
  then reads those bucket ends again for FIN's prices where THORNode still holds them; elsewhere it prices from the line as it is.
  Nothing to put back. A copy before each upgrade costs a few megabytes and keeps the recording if a release ever damages it.

```sh
S=/var/lib/redacted-node/hops
cp -a $S/screening/pool-depths $S/pool-depths.before-upgrade                 # before install.sh upgrade
cp -a $S/own-funds-index $S/own-funds-index.before-rollback                 # before install.sh rollback (the node may run)
cp -a $S/return-kits $S/return-kits.before-rollback                         # before install.sh rollback, with HOPS_RETURN_KITS=true
# upgrading again after a rollback: the copy's oldest checkpoint, against "history from block" in install.sh status
head -qn1 $S/own-funds-index.before-rollback/ledgers/*.json | jq -s 'map(.height) | min'
systemctl stop redacted-hops.service
mv $S/own-funds-index $S/own-funds-index.older-release
cp -a $S/own-funds-index.before-rollback $S/own-funds-index
# the signed kits back (the older release deleted them), each over its account's kit; every other file stays
for f in $S/return-kits.before-rollback/*.json; do if grep -q '"auth":{' "$f"; then cp -a "$f" $S/return-kits/; fi; done
sudo ./packaging/strict-box/install.sh upgrade                                # or rollback again: it goes forward to the release before
sudo ./packaging/strict-box/install.sh start
```

**THORNode's version** is tied to block heights: THORChain announces the height of each new version, and a node still on the
old image stops there. Upgrade to the package that pins the new image before that height. Without such a package, change the
tag and its digest together in `/opt/redacted-hops/docker-compose.yml` and run
`docker compose --project-directory /opt/redacted-hops up -d thornode`.

This release pins `mainnet-3.22.0` (`sha256:388ce2c8…`), which THORChain runs from block 29,048,000 (2026-12-11). A box on the
package before (`mainnet-3.21.0`) stopped at that block with `UPGRADE "3.22.0" NEEDED` in THORNode's log, and the node's reads
went stale with it. `install.sh upgrade` with this package starts THORNode on the new image with its data kept: THORNode applies
the upgrade at block 29,048,000 and follows the chain from there. No resync, no snapshot and no other step is needed; the node
reads 3.22.0 unchanged (`docs/hops-node.md`, "THORNode 3.22.0"). From this release on, a state sync or snapshot below block
29,048,000 cannot run on the image (`restore-thornode.sh` refuses one), and the rolling resync's second THORNode uses the same
image. The image is for linux/amd64 only, as before. With `BOX_THORNODE=external`, the THORNode you run must be on 3.22.0.

**A contract migration through the timelock** (a new verifier, new statement keys, an L1 profile switch; spec §13.2, errata
E-27). It is scheduled in the timelock at least `U_NOTICE` = 43,200 blocks (3 days) before it can execute, and it sets an
activation height H: proofs that expire before H are verified by the old verifier, all others by the new one. What you do:

1. When it is scheduled (the deployment announces it; `status` shows `verifiers.switch_height` once the proxy carries it):
   install the independent verifier that knows the new keys, and the node release that pins it, before H: unpack that release's
   package, `install.sh verifier /path/to/hops-verify2`, then `install.sh upgrade` (the release in service pins the old binary,
   so the node restarts only with the new release). A verifier that does not hold a key gives no verdict on its proofs (the
   watch duty stalls and the log says so); it never votes Alarm for a key it does not know.
   The node needs nothing else: it picks the verifier per expiry height and reads every set digest from the chain.
2. Aggregate role only: change the prover and `HOPS_AGGREGATOR_SET_DIGEST` together, after H (the old and new outer circuits
   refuse each other's proofs; until you switch, the node sends actions one by one).
3. After H: `install.sh health` and `status` (`verifiers` names the new verifier).

A new deployment (another proxy address) is a new registration: its launch values in `hops.env` (section 3), new keys, `register` again.

## 10. Incidents

| What | Do |
| --- | --- |
| `ALERT` in `journalctl -u redacted-hops` (the contract accepted a proof the independent verifier refuses, or a note exited twice) | The node already voted Alarm (two thirds of the active set raise it for 14,400 blocks: queue items freeze, instant lanes halve). Tell the other operators and the core contributors, with the public transaction hash from the line |
| Pause new deposits network-wide | Node mimir vote, offline: `hops-cli mimir-vote --key pause_deposits --value 1 --operator-key operator.key --operator thor1OPERATOR --nonce <n> --expiry <h> --chain-id thorchain-1 --proxy thor1PROXY`, submitted from the operator account; `--value none` withdraws the vote. Also `pause_registrations` (new Spending accounts and never-seen depositors, errata E-2), `strict_screening`, `deposit_cap`, `incident_mode`. Own money, withdrawals and exits are never paused |
| Make new money wait 12 h, or enter at once, or follow the DAO again (errata E-89) | Node mimir vote, offline, separately for deposits (`--key deposit_delay`) and for money onto subs (`--key return_delay`): `--value 7200` (about 12 h), `--value 0` (at once) or `--value dao` (the DAO's window again); same command as above. Applies with two thirds of at least 3 active nodes; incident mode stays on top; own money never waits. `GET /node` `windows` shows the waits in force. Details: docs/hops-node.md, "The entry wait of new money" |
| `jobs.queue_crank.stalled` in `GET /node` is not empty (120 or more held entries in a row at a denomination's head with something payable behind them: those payouts wait, nothing is lost. From 240 held entries in a row the node reports a stall without reading further, so there may be nothing payable behind them) | Nothing to repair on the node; every node sees the same queue. The holds end by themselves: Alarm at eligible + 43,200 blocks, the Bunker-K hold at max(eligible, entry) + 43,200, a challenge after 43,200 blocks and `expire_challenge` (the watch role sends it). Each bound is per held item, so several challenged runs can add up. An owner who will not wait: from eligible + 14,400 blocks (at once for an audit-only item or in Bunker-P) `queue_audit_release { id, opening, spent, change, ancestry }`, from any sender or through any node's `POST /relay`. `hops-vault audit-release --id <id>` prints it, with any `lineage_audit` messages to send first; for an item `queue` no longer lists (audit-only, parked), `--item` takes the proxy's `queue_item` answer. It needs the owner's opening and the openings of the item's spent notes and change, publishes the note's lineage, and fails as a whole if the recipient refuses the payment. Tell the core contributors |
| `HOPS node: a payout address was set`, or `HOPS node ALERT: the registered payout address changed`, and you did not sign it | Your cold key is stolen. Whoever holds it sets the payout alone and takes your reward credit at once with `claim-rewards --operator`, and a bond you claim later goes to the payout it set. While the node is Active, rotate the cold key with `node.update` (not in `hops-cli` yet, section 12), then `set-payout` again. Outside Active `update` refuses, so nothing rotates it: run `hops-cli payout`, which reads `op_nonce` first and the payout after it (in that order: a payout read before the nonce is not a safe read), and sign `set-payout` and `claim` at consecutive nonces, `<op_nonce>` and `<op_nonce+1>`, sent in one transaction if your tool can. The thief can delay that by raising the nonce, and cannot redirect a claim signed at the nonce you read: the nonce refuses a claim its `set_payout` overtook. A voluntary exit's final claim removes the keys, the stolen one with them; a removed node's keys stay, so the old key goes on deciding what is credited later |
| The operator account's key may be stolen | With a payout set the thief gets neither your rewards nor your bond: claim the rewards from any other account, and leave if you must. `unbond` and `claim` are still sent from the operator's address, so a thief who keeps it empty can only contend for their fee. Without a payout, set one now: until then the bond would go to the chain address the thief sweeps |
| The box may be compromised | Rotate the attestation key and the relayer account at once (section 7); stop the node (`systemctl stop redacted-hops`) until it is clean |
| Disk `low`/`critical`/`stopped` | Section 5 |
| A first state sync logs `Discovering snapshots` for an hour, height 0 | No peer offers a recent snapshot. THORNode's own snapshot peer (`thor-statesync-1.liquify.com:17146`, its `auto_state_sync.peers`) usually serves it; the node waits and retries by itself. `install.sh snapshot` starts THORNode from a published archive instead (section 3). A restart before the first state sync finished (a reboot, an upgrade, the installer run again) starts it over by itself: the box marks a first sync until THORNode holds a block |
| A first state sync logs `no witnesses connected` and `Snapshot rejected` | One of `BOX_STATE_SYNC_RPC_SERVERS` does not answer CometBFT's JSON-RPC over POST. Name servers that do in `BOX_STATE_SYNC_RPC_SERVERS` in `.env` (the default's three do; the installer keeps the setting), then `install.sh resync` |
| THORNode stuck (`chain: stalled`, `catching up` for long) | `docker compose ... logs thornode`; a version height passed (section 9); a broken state: `install.sh resync --rolling` where the server has the room (the own-funds index continues), else `install.sh resync` (the index then covers only the accounts the new history reaches: section 6) |
| The node down | Clients go to other nodes; nothing of users' funds depends on one node. `journalctl -u redacted-hops` names why it stopped |
| `HOPS node: chain read timed out at start` in the journal | A read of `REDACTED_RPC` (the box's THORNode, or yours) ran into its time limit while the node started: THORNode is busy, starting or state-syncing, or the RPC is out of reach. systemd starts the node again by itself; `install.sh status` shows THORNode's height and whether it is catching up. Any other cause outside the node's own checks is the fixed line `HOPS node: could not start` |

### When THORChain lifts a halt

The previous release's proxy counts every block of a halt of contract calls (the mimir `HALTWASMGLOBAL`, as on mainnet from
10.11. to 11.12.2026, or a halt of the proxy's contract or code) toward its idle eviction: once 201,600 blocks (about 14 days)
passed since the node's last heartbeat or relay, any account may evict it (`node { evict }`), and it starts unbonding. After a halt
that long, that is possible in the first block that runs contract calls again. This release's proxy (errata E-112) counts no
quiet network.

The node handles the lift by itself:

- During the halt its due heartbeat is refused by THORNode's dry run (nothing reaches a block, nothing is paid), and the journal says
  `HOPS node: THORChain halts contract calls; the heartbeat goes out in the first block that takes them again, before anything else this node sends`.
  From then on it signs nothing and asks THORNode once a second, with an unsigned dry run, whether contract calls run again.
- From the first answer that they do, it signs the heartbeat at the height then and sends it at once, to `REDACTED_RPC` and to every RPC
  in `HOPS_HEARTBEAT_RPCS`; it signs it again in each following block until one lands (at most 100 blocks). Nothing else the node
  sends (relays, cranks, votes) goes out before that heartbeat landed.
- When it landed: `HOPS node: the heartbeat after the halt landed in block <h>; the node is active, last active at block <h>; the emergency exit is closed`.
- Where no heartbeat can go out, nothing is owed and nothing waits for it: the proxy runs its rescue build (the DAO's way out of an
  incident, which takes no heartbeat), this box's key is not the registered one, or the node has no record. The journal says which, for
  example `HOPS node: the proxy runs its rescue build, which takes no heartbeat: none is owed after the halt, and the node's other sends go out`.

Before a lift that is announced, name one or two THORNode RPCs on other hosts in `HOPS_HEARTBEAT_RPCS` (https, comma-separated) and
restart the node: they only broadcast the signed heartbeat, the node reads nothing from them, and they carry it into a block while the
box's THORNode is still catching up. One that is slow or does not answer holds nothing up: each is given at most 10 seconds, and the
heartbeat goes on from the first RPC that took it. Keep the box's THORNode in sync through the halt (`install.sh status`).

If the journal says `the heartbeat after the halt landed, but the node is no longer active`, or `the node is no longer active or standby`,
someone's eviction landed first (in the same block, say): the node is unbonding (`node { address }` shows `unbonding`). Users' funds do
not depend on it; tell the core contributors. The metrics line counts `hops.heartbeat.halted`, `hops.heartbeat.after_halt.sent`,
`.landed`, `.failed`, `.gave_up`, `.not_active` and `.cannot_send`, and `hops.heartbeat.held_send` (a send that waited for the heartbeat).

## 11. Leave

Unbonding leaves the active set at once, and a message the node still holds can no longer be sent from then on (the client goes on after the message's expiry, up to 6 hours later). So drain first: set `HOPS_MAX_HOLD_BLOCKS=0` in `hops.env`, restart the node (it keeps what it holds and sends it on time, and answers `max_hold_blocks: 0`), wait 3,600 blocks (about 6 hours), then unbond. At a churn the node does this by itself.

The bond claim pays your payout if you set one, else the chain address. So before you sign it, read `op_nonce` first and the payout after it (`hops-cli payout` does, in that order), check the payout is yours, and sign the claim at the nonce you read. Rewards that stay credited after you left still reach the payout: `claim-rewards --operator`, from any account. The address that set a payout cannot register again (section 4).

```sh
# offline: stop serving; the bond is released after the unbonding period (node_registry {}: params.unbonding_blocks)
npm run --silent hops-cli -- unbond --operator-key operator.key --operator thor1OPERATOR --nonce <n> --expiry <h> --chain-id thorchain-1 --proxy thor1PROXY > unbond.json
# online: submit unbond.json from the operator account; after the unbonding period, hops-cli payout (its op_nonce is <n+1> if nothing else moved it), then offline:
npm run --silent hops-cli -- claim --operator-key operator.key --operator thor1OPERATOR --nonce <n+1> --expiry <h> --chain-id thorchain-1 --proxy thor1PROXY > claim.json
# then, on the box:
sudo ./packaging/strict-box/install.sh uninstall           # units, containers; keeps keys, settings and data
sudo ./packaging/strict-box/install.sh uninstall --purge   # also THORNode's data and /opt/redacted-hops
sudo shred -u /etc/redacted-node/*.key*                    # your keys: only you remove them
```

Destroy the offline operator key and its backups only after the claim landed.

## 12. Not tested here, and open

- Tested here (`packaging/strict-box.test.cjs`, `packaging/hops-release.test.cjs`, `npm test`): every script's logic against
  stand-ins, the release, the units' content, the settings against the node's own parser. On a local chain: THORNode 3.20.3's
  pruning with the box's flags (`test/pruning-localnet.sh`), and the node as the box runs it, on a socket handed over as
  systemd does, against a deployed Strict proxy (`test/node-localnet.sh`).
- Run on a real server: the box has run on the server of the network's first node since 25.10.2026 (Ubuntu, Docker, systemd):
  its own THORNode (`BOX_THORNODE=box`) from a mainnet state sync with the box's pruning and window of blocks (on 3.22.0 since
  11.12.2026), and since November the node itself, active on mainnet, on its socket with systemd's credentials, with the Linux
  `hops-verify2`, behind that host's nginx (`BOX_TLS=nginx`). What its THORNode's application state did there is in section 6.
- `install.sh snapshot` ran on mainnet on 15.12.2026 (Ubuntu 24.04, 16 cores, NVMe RAID 1) from the first node's own archive
  (block 29,110,869, 42.4 GiB): THORNode started from that block with the box's config and validator state and caught up the
  blocks since. Liquify's path (a signed URL per try) ran against stand-ins only.
- Not run on a real server yet: Caddy's certificate (`BOX_TLS=caddy`, the default), and a rolling resync to its own switch. On
  that server (a 387 GB disk) the resync did not finish by itself: one run stopped in a crash loop, one gave up after 24 hours,
  and one slowed the running THORNode with its disk use until it fell behind; the switch was made by hand (01.12.2026). The
  resync's checks and weights changed since then ran against stand-ins only. Hence the 1 TB of section 2.
- The independent verifier `hops-verify2` (WP-B's verifier-2 with the node's stdin/stdout protocol, errata E-44) is pinned
  for both platforms in `packaging/independent-verifier.json`: `linux-x64` `eb860b87c9b3968a9cff0ad891a378e5c6aeb4a762a7f8d8225b40dda11022ca`
  (651,168 bytes, a static x86_64 musl binary) and `darwin-arm64` `03c95ad2…` (534,000 bytes), both from clean exports of hops
  integration `283eda3` (the release candidate after pass 14 and pass 13b, INTEGRATION.md §5.1; the same bytes as at `faf8904`).
  The Linux binary was cross-built on macOS (the toolchain's own rust-lld,
  `crates/hops-verifier-2/scripts/build-verify2-release.sh --target x86_64-unknown-linux-musl`)
  and has run on Linux since 25.10.2026 (the first node; the node does not start without it): `install.sh verifier FILE` runs
  its `--info`, a refused proof and garbage on the box before it installs it. The local E2E runs the macOS binary as the real
  node's independent verifier.
- The operator key's own rotation (`node.update` with `operator_vk` and `pop_operator`) is not in `hops-cli`.
- The payout (errata E-79) ran against the in-memory proxy with the contract's rules and the contract's schemas with E-79's four shapes, and against the spec vector with a real cold signature. It has not run on a real THORNode.
- The node's tests run against an in-memory proxy that models the contract's rules and against the contract's published
  schemas (`test-vectors/hops-schemas`, whose `SOURCE.txt` names their commit); `docs/hops-node.md` ("Status") names the
  contract builds and the local-chain runs. The policy pin (`bbfa9041…c8ec`, the Ghost vaults self-only bound to Rujira's
  deployment; the same-action rule is the node's code) is the one the DAO's launch values name
  (`OWN_FUNDS_CONTRACT_POLICY_SHA256`, section 5); FIN's mainnet addresses and code checksums are not in the user-priced list yet
  (every FIN payout is capped by the default rule all the same, but where the same-action rule above applies).
- The own-funds index is proven equal to a full reading on random histories and on every account of the local chain
  (`packaging/strict-box/test/own-funds-index-localnet.sh`); its cost on mainnet (accounts, file sizes, the follower's load) is not
  measured. A late node attests only the accounts its index covers; nothing imports another node's index (section 6 says why); the operator re-indexes one account from archive RPCs (`install.sh reindex-account`, `hops-cli reindex-account` as the node's user).
