# Node in a box

A way to run a Redacted node that screens on an index of its own (`REDACTED_NODE_INDEX=own`) on one fresh Ubuntu server. THORNode, Midgard, Midgard's database and the web server that gives the node its certificate run as Docker containers from the files in this directory. The node itself stays the systemd package of this repository, because the protections the guide describes (socket activation, service credentials, one pinned Node.js) are systemd's.

`install.sh` checks the server, asks for a few values, sets everything up and starts it. The guide, `docs/node-operator.md`, still describes what the node does and why; this page covers only the box.

## Where this stands

The box as a whole has never run on a real server. Its THORNode part ran on 2026-10-03, on a rented server: the compose file and the restore script, THORNode alone, without Midgard, its database, Caddy or the node. The snapshot route failed: neither of the two newest published snapshots led to a THORNode that follows the chain. THORNode came up through its own state sync instead, 11 hours after the start, and has been in sync with the chain since (it was left running there). "Measured on one server" has what was measured, and "Open points" what it means.

What has been checked, on a developer machine with fakes in place of the server (`packaging/box.test.cjs`):

- The scripts parse, and their logic runs against stand-ins for the system: the checks of the server and what they refuse, the answers and how they are validated, the files written (`.env`, Midgard's configuration, `runtime.json`), the choice of a snapshot from the service's listing, unpacking it, and what `status` says.
- The compose file reads as YAML, pins every image by tag and digest, and publishes no port beyond this host (Caddy binds 80 and 443 itself, on the host's network). It also passed the Compose specification's own JSON schema, and every key in it is one the specification lists (done once by hand on 2026-10-02, not by a test).
- The Caddyfile and `packaging/nginx-private-api.conf` agree on every number and header they share.
- The `runtime.json` the installer writes, with the signer addresses filled in, passes the bootstrap's checks, and the service's own configuration accepts the same settings.
- Each image digest was read from its registry on 2026-10-02 (THORNode's, now `mainnet-3.22.0`, on 2026-12-11): THORNode, Midgard and the database are the versions node-launcher pins, and Caddy is the 2.11.4 index.

What has not been checked: `install.sh` itself on a server, Midgard syncing, Caddy getting a certificate and the Caddyfile doing what it is written to do (the installer runs `caddy validate` on it, which checks its syntax, and nothing here could), the node behind Caddy, and how much memory, disk and time anything but THORNode takes. Every figure outside "Measured on one server" that is not a measurement says so.

Three findings matter more than the rest. They are under "Open points": a restored snapshot does not follow the chain, Midgard's first sync has no working route today, and THORNode's version is tied to block heights.

## Do you need it?

The guide's "Index modes" compares three. `own`, which this box serves, asks the most of you: a THORNode with a full history and a Midgard of your own, and a few terabytes. `providers` reads two independent third parties and needs none of it, and `none` is a light node with no index. If the cost here is more than you want to carry, one of those is the better start.

## What the server needs

These figures are estimates from node-launcher's charts. THORNode alone was measured once, on one server (see "Measured on one server" below); the rest was not measured.

| | Needs | Basis |
| --- | --- | --- |
| System | Ubuntu 24.04 LTS or later, x86_64, systemd 250 or later | The node package needs systemd 250 (Ubuntu 22.04 has 249); the images are built for x86_64 |
| CPU | 8 cores | node-launcher's charts request 4 for THORNode, 2 for the database and 0.5 for Midgard |
| Memory | 16 GiB at least, 32 GiB advised | The same charts request 4, 3 and 0.5 GiB, and the node's unit allows it 1.5 GiB. The first sync needs more than it keeps. Not measured |
| Disk | 3 TiB free on one file system, SSD or better | The charts size THORNode at 1.5 TiB, Midgard's database at 750 GiB and its blockstore at 750 GiB. Not measured. An archive snapshot does not fit (see "Open points") |
| Network | Outbound HTTPS and outbound peer connections; ports 80 and 443 open to the internet | THORNode's peer port is not published: it follows the chain through its own outbound connections |
| A name | A DNS name that points at the server | Caddy gets and renews the certificate for it |
| A single tenant | No other login accounts and no other web server on the host | The guide's "Single-tenant host" |

`install.sh check` tests the server against the first four and the ports, and changes nothing. The minimums are the numbers above; `BOX_MIN_CPUS`, `BOX_MIN_RAM_GIB` and `BOX_MIN_DISK_GIB` change them, for a test machine.

## Measured on one server

Measured on one 8-core / 31 GB VPS (AMD EPYC 9354P, 387 GB disk, Ubuntu 25.10), THORNode only, without Midgard, on 2026-10-03. The compose file and `restore-thornode.sh` ran as they are, with a local override file that capped THORNode at 6 CPUs and 20 GB of memory and kept the other three services off; `install.sh` was not run. (Compose reads every setting of the file, so even THORNode alone does not start until `BOX_DB_PASSWORD`, `BOX_DOMAIN` and `REDACTED_API_GID` have values, placeholders here. Its healthcheck, a `/status` request from inside the container, worked and read healthy throughout.) Docker Engine 29.0.3 and the Compose plugin 2.40.3 (Docker's own repository) were on the server already, and only `aria2` and `lz4` were installed. One server, one day and a host that was otherwise idle: read the figures as an order of magnitude.

The restore script, run twice, on the two newest snapshots (heights 28,072,001 and 28,040,001):

| Step | First run | Second run |
| --- | --- | --- |
| Download (`aria2c`) | 43.3 GB in 13.6 min, 50 MiB/s | 43.1 GB in 6.1 min, 111 MiB/s |
| Checksum (`sha256sum`, one core) | 5.6 min | 3.5 min |
| Unpacking (`gzip`, one core) | 10.6 min, 93.3 GB | 10.5 min, 93.0 GB |
| Whole restore | 29.8 min | 20.1 min |

The archive is a `.tar.gz`, so unpacking runs on one core at about 150 MB/s. The speed of the download is the service's: the same server got 50 and 111 MiB/s within the hour, and the addresses the service gives expire after ten minutes (the first download met HTTP 410 on the connections it opened after that and finished on the ones it had). At its peak the restore held 129 GiB (the archive and the unpacked data together). Unpacked, the snapshot is 93 GB in 43,700 files: `application.db` 80.5 GB, `data/snapshots` 12.4 GB (the state sync chunks of the node that made the snapshot, which nothing here uses), `wasm` 0.1 GB, `state.db` 0.02 GB. `blockstore.db` and `tx_index.db` are empty, so the history starts at the snapshot's own height, not before it. The default `BOX_SNAPSHOT_HEADROOM_GIB` of 400 asks for 440 GiB free and refused to start on this disk, which had 347 GiB free: 200 was set.

Neither snapshot led to a THORNode that follows the chain. THORNode 3.20.3 started from each (about 1.5 min to the first answer of its RPC, including the genesis it fetches from a seed) and refused the first block after the snapshot from every peer that sent it, with `wrong Block.Header.AppHash`: two peers for the first snapshot, three for the second. The app hash of the restored state was `EA9967E5...` where the chain's next block carries `786FF2DA...` (and `240D833E...` against `ADAEBBA5...` for the second), and public RPC nodes carry the chain's. In the second snapshot's database THORNode kept the height before the snapshot's too: its RUNE supply there (at 28,040,000) equals the chain's to the unit, while at the snapshot height it is 522,414 units higher than the chain's, because the snapshot's last block was applied with an end-of-block burn of 59,390 where the chain applied 581,804. The block store holds no block before the snapshot, so `thornode rollback` stops with "block at height 28040000 not found". See "Open points".

THORNode's own state sync was the way round (`THOR_AUTO_STATE_SYNC_ENABLED=true` in the override; the compose file has it `false`). Three things had to be done by hand. THORNode takes a trust height 150,000 blocks back from the tip and asks the Liquify RPC gateway for it; several nodes sit behind the gateway and some keep only the last 100,000 blocks, so it often answered "height is not available", and `fullnode.sh` starts `thornode start` anyway after the failed `render-config` (`THOR_AUTO_STATE_SYNC_BLOCK_BUFFER=5000` fixed that). `data/priv_validator_state.json` had to exist already (the restore script writes it; `thornode init` would). And state sync is configured only while `data/` holds nothing else: after one start that failed with data written, `render-config` says "data directory detected, skipping auto statesync configuration" and THORNode tries to start from the genesis, where it panics. Then it worked, slowly. It found a snapshot at height 28,080,000 (1,250 chunks of 10 MB, 12.5 GB) and had all chunks 48 minutes after the start, about 4 MB/s. Writing them into the database took until 9 h 28 min after the start: one thread, with LevelDB's compaction as the limit for the first 4 h 25 min (chunk 1,238 of 1,250), then one pass with one random read at a time that builds the index over the whole state which the database keeps for fast reads (IAVL fast nodes), then the last small stores. In that time THORNode wrote about 1.4 TB to the disk, read 460 GB, took 13.9 GB from the network and sent 79 MB. Its database peaked at 123 GB and settled at 81 GB, and the disk held 136 GB of THORNode data at the peak (the 12.5 GB of state sync chunks stay). It used 0.8 cores on average (1.4 at most), about 3 to 6 GiB of memory of its own (14.3 GiB at the peak, during the index pass) and up to 16 GiB of page cache: it sat at the 20 GB cap from the first hour on, the cache was reclaimed, there was no out-of-memory kill, and the host kept at least 15 GiB of memory available.

Then THORNode executed the first block after the snapshot and every block since without a mismatch (`wrong Block.Header.AppHash` never appeared): the failure of the snapshot route is in the snapshots, not in THORNode 3.20.3 or in this server. The catch-up took 94 minutes (11,300 blocks, from height 28,080,017 at 21:27 UTC to the chain's tip at 23:01 UTC, 2.0 blocks per second on average): 1 block per second for the first 8 minutes, while the file system's discards of the files that compaction had deleted (up to 780 MB/s) kept the disk 88% busy, then 1.4 to 2.9. It used 2.25 cores on average (2.8 at most) and 4.4 GiB of memory of its own, and the host's load was 3 on average (5 at most, mostly waiting for the disk). `catching_up` turned `false` 11 h 02 min after the start.

Steady state, from 23:06 to 23:55 UTC (48 minutes, 97 samples, the chain's 6-second blocks; a read-only public RPC and API were put in front of it through nginx from 23:06 on): THORNode used 0.39 cores on average (0.59 at most), 4.3 GiB of memory of its own (4.2 to 4.5) and 15 GiB of page cache at the 20 GB cap (Docker counts 5.3 GiB), and wrote 14.7 GiB and read 3.2 GiB per hour (LevelDB compaction). The network carried 0.61 GB per hour in and 0.44 GB per hour out, to 9 or 10 peers. The host's load was 0.5 (1.1 at most), with 5.9 GiB of memory used and 25.4 GiB available. THORNode's data directory grew by 0.69 GB per hour in those 48 minutes, in a straight line (0.69 GiB per hour by `df` as well), which is 16.6 GB a day; over the 11,750 blocks since the snapshot it grew by 0.25 MB a block in all, which is 0.15 GB an hour at the chain's pace, so the long-run rate lies between the two and a day of measuring would settle it. The box asks for no pruning. The directory was 99.2 GB at the end (`application.db` 82.8 GB, `snapshots` 12.5 GB, `wasm` 2.05 GB, `blockstore.db` 0.67 GB, `tx_index.db` 0.53 GB, `cs.wal` 0.48 GB). On this 387 GB disk, which had 252 GiB free then, 70 GiB free is between 11 and 50 days away. THORNode also logs about 42 error-level lines per block (pool volumes not found, deposits paused); they are noise, but at the chain's pace they fill Docker's 250 MB log cap in about a day and a half.

The local RPC works as the screening needs it. `status` answers (first block 28,080,001, `catching_up: false`), and `block_results`, `block_search` and `tx_search` by height answer for every height after the snapshot in 0.01 to 0.06 s. `tx_search` by an event attribute (`transfer.recipient='...' AND tx.height>=28081000`) works too, since the indexer is `kv` and every event is indexed; with 28,345 matches a page took 5.7 s. Below the first block the node answers "height is not available, lowest height is 28080001", and a `tx_search` for such a height finds nothing. The API on port 1317 answers (`/thorchain/version` 3.20.3, 44 pools).

The host stayed healthy throughout: the live pages answered 200 on every one of 2,229 requests from outside (one set a minute, 0.15 s on average, 1.4 s once; the probe was off from 20:50 to 21:33 UTC) and on all 1,577 local ones (13 ms on average, 109 ms at worst), the load stayed at or below 5 on 8 cores, the free disk never fell below 206 GiB, and a probe from outside, over 40 ports each on IPv4 and IPv6, found only 22, 80 and 443 open while THORNode ran: its two published ports are bound to 127.0.0.1. THORNode was left running on that server, in sync.

## What it sets up

| Service | Image (pinned) | On the host | Does |
| --- | --- | --- | --- |
| `thornode` | `registry.gitlab.com/thorchain/thornode:mainnet-3.22.0` | `127.0.0.1:27147` (RPC), `127.0.0.1:1317` (API) | A full node that is no validator: the transaction indexer on (`kv`, which indexes every event), no pruning, no state sync |
| `timescaledb` | `timescale/timescaledb:2.13.0-pg15` | nothing | Midgard's database, with node-launcher's settings |
| `midgard` | `registry.gitlab.com/thorchain/midgard:2.34.0` | `127.0.0.1:8080` | Midgard, with node-launcher's configuration for mainnet |
| `caddy` | `caddy:2.11.4` | `:80`, `:443`, on the host's own network | The certificate, and `/private-api/` to the node's socket |

Each image is pinned by its digest as well (see `docker-compose.yml`): a tag can be moved, a digest cannot. The node reads THORNode and Midgard on `127.0.0.1` over plain http, with `REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP` and `REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP` set, which is the guide's single-tenant arrangement.

The node is not a container. `redacted-node@<id>.socket` keeps its socket at `/run/redacted-node/api.sock`; the Caddy container joins the group `redacted-node-api`, which owns it, and reaches nothing else of the node. Caddy forwards `X-Forwarded-Proto` and replaces any forwarded address a client sends with the one it saw, as `nginx-private-api.conf` does, and the Caddyfile keeps no access log and leaves out the proxy's error lines, which carry a client address. Caddy uses the host's network rather than published ports: every client reaches it with its own address, IPv6 included (a published port shows an IPv6 client as the bridge's gateway, and the node's per-client limits would then count all of them as one), the host's firewall governs ports 80 and 443 as it does any service, and Caddy's admin interface is off.

## Install

Check the download as the quickstart says, unpack it, and from the unpacked directory:

```sh
sudo ./packaging/box/install.sh
```

It asks for the domain of the node and your operator address. It also asks for the deployment's values: the K proxy's address and code id, the upgrade timelock's address, and Ozone's two public keys. The deployment record and Ozone's operator give those. An empty answer leaves a placeholder in `runtime.json`, which the bootstrap refuses until it is filled, so there is no harm in giving them later. In a script, set `BOX_DOMAIN`, `BOX_OPERATOR`, `BOX_PROXY`, `BOX_PROXY_CODE_ID`, `BOX_PROXY_ADMIN`, `BOX_OZONE_SNAPSHOT_KEY` and `BOX_OZONE_RESPONSE_KEY` instead, after `sudo` (`sudo BOX_DOMAIN=node.example.org ./packaging/box/install.sh`), which does not hand its caller's variables on.

In order, it then:

1. Checks the server and stops before changing anything if a minimum is not met.
2. Installs Docker and the tools it uses from Ubuntu's own packages (`docker.io`, `docker-compose-v2`, `aria2`, `jq`, `acl` and a few more), waiting for apt's locks while a fresh server's first-boot jobs hold them, then shows the versions and stops unless Docker and its Compose plugin answer. On 24.04, Launchpad lists `docker.io` 29.1.3 (Docker Engine, in updates and security; 24.0.7 at release) and `docker-compose-v2` 2.40.3 (the plugin, in updates) as of 2026-10-02. That pair was not tried together here. `BOX_SKIP_PACKAGES=1` goes on with a Docker Engine you installed yourself from Docker's own repository, and it is needed there: on a server that already has Docker's `docker-ce` (the 2026-10-03 test server did, on Ubuntu 25.10), `apt-get -s install docker.io docker-compose-v2` removes `docker-ce`, `docker-ce-cli` and `containerd.io` to put Ubuntu's in their place, and the installer does not look first.
3. Creates the group `redacted-node-api` and the account `redacted-node` of the node's units.
4. Makes `/opt/redacted-box` (the settings) and the data directory, `/var/lib/redacted-box` or `BOX_DATA`, with `thornode`, `timescaledb`, `midgard-blockstore`, `caddy` (for root alone: it holds the certificates and their keys) and `snapshot` in it.
5. Writes `.env` (mode 0600, with a random `BOX_DB_PASSWORD`), Midgard's configuration (mode 0600) and `runtime.json`, and copies the compose file, the Caddyfile and `restore-thornode.sh` into `/opt/redacted-box`. A `runtime.json` that exists is kept, and so is a copy of the other three that differs from this package's (see `BOX_REPLACE_FILES`).
6. Says where the domain points, and whether the blockstore host answers.
7. Fetches the genesis Midgard starts from (node-launcher's chart does the same).
8. Has Docker check the compose file and pull the four images (so that a registry that does not answer shows now, not hours into the restore), has Caddy check the Caddyfile, then starts the database and Caddy.
9. Starts the snapshot restore as the systemd unit `redacted-box-restore`, which starts THORNode and Midgard when it has finished. Watch it with `journalctl -fu redacted-box-restore`.

It can be run again: what is done stays done, and a restore that was stopped goes on. A new domain or blockstore host in the environment replaces the one in `.env` and starts Caddy again (also after a run that stopped before it could, and once for a Caddy container that no record accounts for: a changed file does not reach a container that is already running); the data directory cannot change, because the data is in it. Once the box's data is on the disk (a snapshot downloading, or THORNode's data restored), the check asks for the disk's size, not for the room that is left; a first run that stopped before any data came is asked for the room again. Copies of the compose file, the Caddyfile and the restore script that you edited are kept (see `BOX_REPLACE_FILES`).

## Snapshots

THORNode cannot start from the beginning in any reasonable time, so the box starts it from a published snapshot. The listing below is Liquify's snapshot service, the one node-launcher's own restore script offers, as it stood on 2026-10-02:

| Type | Newest | Size | Published checksum |
| --- | --- | --- | --- |
| `mainnet-pruned` | block 28,040,001 (2026-09-30), 34 listed | 43.1 GB | Yes |
| `mainnet-archive` | block 27,517,566 (2026-08-21), 2 listed | 2.28 TB | No |
| `midgard` (a blockstore tarball) | block 26,806,489 (2026-07-02), 1 listed | 668 GB | No |

On 2026-10-03 the listing was the same but for a newer `mainnet-pruned` snapshot: block 28,072,001 (made 2026-10-02), 35 listed, 43.3 GB, the one the script then took.

`restore-thornode.sh` takes the newest `mainnet-pruned` snapshot, downloads it with `aria2c` (resumable, from every mirror the service names, https only; the service's addresses are good for ten minutes, so when aria2c stops the script asks for fresh ones and goes on from what it has), checks its SHA-256 before unpacking anything, and unpacks it into `thornode/data`. The snapshot's own configuration and keys are not kept, the compiled wasm cache is removed (it belongs to the machine that made it), and the node's signing state starts empty. A snapshot from before block 29,048,000 is refused: that is where node-launcher starts running the pinned THORNode version, and it runs an older one before it, which the box does not do. The newest archive snapshot is such a one.

What a snapshot is trusted for. It is a copy of another node's data directory. THORNode checks each new block against the state it holds, so a state that does not match the chain stops it (that is what happened to both snapshots tried on 2026-10-03, see "Measured on one server"), but nothing checks the blocks and the transaction index inside the snapshot, and those are what the node's screening reads. In `own` mode the guide says the index is yours so that no third party can shape it; a snapshot makes the first part of your history a third party's, and only a replay from the beginning makes it yours. The box does not do that.

How far the history reaches. A pruned snapshot comes from a node that was itself started from a state sync (its block store and transaction index are empty, and its `data/snapshots` holds a state sync snapshot of the height before), so its history begins at the snapshot's own height, not at the beginning of the chain and not at some earlier block. The node needs the history of every Spending account, which begins no earlier than the K proxy, and a direct deposit's source check reads back 30 days (432,000 blocks) of the depositor's credits and follows what the depositor paid into a contract however long ago. On an own index the node does not check any of this (the guide's section 11); `install.sh status` compares THORNode's first block with the start of those 30 days and with the block the proxy was created in, and says whether the history covers them.

`BOX_SNAPSHOT_TYPE=mainnet-archive` picks the archive snapshot, and `BOX_SNAPSHOT_ALLOW_UNVERIFIED=1` takes one without a checksum. Today that choice ends in "no snapshot qualifies", for the reason above.

## Midgard's blockstore

Midgard replays the chain from the first block of its history, and node-launcher's chart makes that bearable by pointing it at a published blockstore (`MIDGARD_BLOCKSTORE_REMOTE`, default `https://snapshots.ninerealms.com/snapshots/midgard-blockstore/`), with a list of chunk hashes mounted at `/resources/hashes/thorchain`. The list inside Midgard's image ends at the chunk named `000024090000` and node-launcher's own copy at `000024120000`, which read as blocks 24,090,000 and 24,120,000. The box uses the list in the image.

On 2026-10-02 and again on 2026-10-03 `snapshots.ninerealms.com` did not resolve from the machine this was prepared on. `install.sh` probes the host and warns when it does not answer. `BOX_MIDGARD_BLOCKSTORE_REMOTE` names another host, if you have one. This box does not restore the 668 GB tarball Liquify lists, because its layout was not verified here.

## After the install

`sudo ./packaging/box/install.sh status` (the settings are for root alone) shows the containers, whether THORNode has caught up, its first block, whether Midgard is in sync, and whether THORNode's history covers the 30 days a source check reads back and reaches back to the proxy's creation. The node reads this index for every shield and deposit: until Midgard is in sync those answer `503`, and exits are never affected.

Then the node itself, from the quickstart's steps, with the box's own helper for the first two:

```sh
sudo ./packaging/box/install.sh stage
```

`stage` fetches the Node.js the installer pins (checked against its SHA-256, which it reads from `packaging/install-linux.sh`), stages a release of this package from `/opt/redacted-box/runtime.json`, runs the release's installer, and copies the unit files. It does not start anything: the node needs its keys first. Create them as the quickstart says, put the four signer addresses into `/opt/redacted-box/runtime.json`, and run `stage` again, because a release is checked file by file and a changed `runtime.json` means a new release. Then register, link, check the status and start the service as the quickstart's "Register the node" and "The first heartbeat" describe, with the box's `/private-api/` as the endpoint (`https://<your domain>/private-api`, which `runtime.json` already carries).

## Day to day

- The stack: `docker compose --project-directory /opt/redacted-box ps`, and `logs` for one service.
- Settings: `/opt/redacted-box/.env` and `runtime.json`. A change to `runtime.json` is a new release (`stage`).
- Upgrades of an image: change its tag and digest together in `/opt/redacted-box/docker-compose.yml`, then `docker compose up -d`. Running `install.sh` again keeps that edit. A newer package brings its own pins: `sudo BOX_REPLACE_FILES=1 ./packaging/box/install.sh` puts them in place. A new THORNode version needs more than that, see below.
- Backups: the node's keys are in `/etc/redacted-node` and nowhere else; keep your own copies. Everything under the data directory can be fetched again.
- Leaving: `docker compose down` stops the stack and keeps the data; the guide's section 9 covers the node.

## Settings of the scripts

| Setting | Default | Meaning |
| --- | --- | --- |
| `BOX_DOMAIN` | asked | The name the node is served on |
| `BOX_OPERATOR` | asked | The operator address |
| `BOX_PROXY`, `BOX_PROXY_CODE_ID`, `BOX_PROXY_ADMIN` | asked, may stay empty | The deployment's K proxy, its code id and the upgrade timelock (or `none`) |
| `BOX_OZONE_SNAPSHOT_KEY`, `BOX_OZONE_RESPONSE_KEY` | asked, may stay empty | Ozone's public keys, `ed25519:...` |
| `BOX_DATA` | `/var/lib/redacted-box` | Where the data lives, on one file system |
| `BOX_HOME` | `/opt/redacted-box` | Where the settings live |
| `BOX_MIDGARD_BLOCKSTORE_REMOTE` | node-launcher's | Where Midgard fetches its blockstore from |
| `BOX_GENESIS_URL` | node-launcher's | Where Midgard's genesis is fetched from |
| `BOX_MIN_CPUS`, `BOX_MIN_RAM_GIB`, `BOX_MIN_DISK_GIB` | 8, 16, 3072 | The minimums of the check |
| `BOX_ALLOW_OTHER_OS` | 0 | `1` goes on on a system that is not Ubuntu 24.04 or later, when the other checks pass |
| `BOX_SKIP_PACKAGES` | 0 | `1` installs no package: Docker and the tools are there already |
| `BOX_REPLACE_FILES` | 0 | `1` replaces the compose file, the Caddyfile and the restore script in `/opt/redacted-box` with this package's. Without it a copy that differs (an edit of yours, or an older package's) is kept and the installer says so |
| `BOX_RELEASE_ID` | the time, UTC | The name `stage` gives the release |
| `BOX_SNAPSHOT_API` | Liquify's service | Where the snapshot listing comes from |
| `BOX_SNAPSHOT_TYPE` | `mainnet-pruned` | The snapshot type |
| `BOX_SNAPSHOT_ALLOW_UNVERIFIED` | 0 | `1` takes a snapshot that has no published checksum |
| `BOX_SNAPSHOT_HEADROOM_GIB` | 400 | Room beyond the archive's size that the restore asks for. An estimate |

## Open points

1. A restored snapshot did not follow the chain. On 2026-10-03 THORNode 3.20.3 started from each of the two newest `mainnet-pruned` snapshots and refused the first block after it (`wrong Block.Header.AppHash`, from five different peers in all); public RPC nodes carry the chain's app hash, not the snapshot's. In the second snapshot's database the state one block before the snapshot is the chain's and the snapshot's last block was applied differently (see "Measured on one server"), and a rollback by one block is not possible because the block store starts at the snapshot. The cause was not established. The evidence points at how the snapshots are made and not at the box, whose restore steps are node-launcher's own; but the box restores the newest snapshot without checking it against the chain. What it could check before it starts THORNode is cheap: the app hash of the restored state (`/abci_info`, `last_block_app_hash`, base64) against the `app_hash` in the header of the block after the snapshot, which two independent RPC nodes serve. Until Liquify publishes snapshots that match, the box has no working route to a THORNode that follows the chain except THORNode's own state sync, which the compose file turns off (`THOR_AUTO_STATE_SYNC_ENABLED`); on the test server it gave a THORNode in sync with the chain after 11 hours ("Measured on one server" has the figures). State sync also leaves the history to start at the state sync height.
2. Midgard's first sync has no working route today. It needs, from block 24.1 million on, either a blockstore that reaches near the chain's tip or a THORNode that holds those blocks itself. The default blockstore host does not resolve. A pruned THORNode, which is what the box restores, does not hold them. node-launcher's own snapshot notes say that on a pruned node Midgard can stall for this reason, and their remedy (`make update-trust-state`) is to refresh the chart's list of blockstore hashes, which needs a blockstore that exists. The archive snapshot would hold the blocks, but see the next point. Until this is settled by whoever publishes a blockstore, a node that needs an index should use `providers`.
3. THORNode's version is tied to heights. node-launcher runs `mainnet-3.19.3` until block 27,580,000, `mainnet-3.20.3` until block 28,366,100 (2026-10-23), `mainnet-3.21.x` (3.21.0, later 3.21.6) until block 29,048,000 (2026-12-11) and `mainnet-3.22.0` after it, and it switches by height. The box pins one version. A snapshot older than the pinned version's start is refused, and when THORChain announces the next version the image must be changed before its height, or THORNode stops there.
4. The newest archive snapshot is from before the pinned version's start (see "Snapshots"), so replaying it would take the older image first, which the box does not do. It is also 2.28 TB to download, which with Midgard's 1.5 TiB is more than the 3 TiB the charts size for the whole stack.
5. What was measured is THORNode alone, on one server, over about 13 hours (see "Measured on one server"). Not measured: Midgard's sync and database, Caddy, the node, how THORNode's data grows over weeks (0.15 to 0.69 GB an hour, depending on how it is measured, with no pruning), and how the box behaves on a server with less than 8 cores, 31 GB of memory or 387 GB of disk.
6. Docker publishes a port past a host firewall such as `ufw`. Here only THORNode, its API and Midgard are published, and only on `127.0.0.1`; Caddy uses the host's network, so the firewall governs ports 80 and 443, and the node's own port does not exist (it is a socket). For THORNode this was checked on 2026-10-03, on a server with `ufw` active and Docker in use already: `ss` showed `127.0.0.1:27147` and `127.0.0.1:1317` as the only new listeners, Docker's new firewall rules named only those two loopback addresses, and a probe from outside found nothing else open.
