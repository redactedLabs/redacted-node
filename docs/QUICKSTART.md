# Run a Redacted Strict node

This page takes you from the downloaded package to a running Strict node. The [operator guide](OPERATOR-GUIDE-STRICT.md), which is `docs/OPERATOR-GUIDE-STRICT.md` in the package, explains every step in full. Each command below is copied from it.

## What you need

- A server with Ubuntu 24.04 LTS on x86_64 and systemd 250 or later, that runs only this node. 8 cores and 32 GiB of memory are advised (4 and 16 at least).
- A 1 TB SSD. The installer refuses less than 500 GiB free where THORNode's data lives, so a nominal 500 GB disk is too small.
- Ports 80 and 443 open to the internet, a DNS name that points at the server, and NTP on.
- An offline machine with Node.js 22 for your cold operator key.
- An operator account that holds the bond, 100 RUNE at launch. While the network is invite only, its address has to be invited.
- The independent verifier `hops-verify2`. It is not inside the tarball and comes beside it, with its SHA-256.

## Check the download

Keep the tarball, `hops-verify2` and `SHA256SUMS` in one directory. Check them, then unpack the tarball.

```sh
sha256sum --check SHA256SUMS
tar -xzf redacted-node-<short-commit>.tar.gz
```

`RELEASE.json` names the commit and the Node.js version the installer downloads, and `packaging/SOURCE_COMMIT` in the unpacked directory names the same commit. Make sure it is the reviewed one you were given. On macOS, `shasum -a 256 -c SHA256SUMS` does the same check.

## Install the box

From the unpacked directory, check the server (this changes nothing), then install. The installer asks for your domain, your operator address and the proxy's address. Before launch leave the proxy's address empty.

```sh
sudo ./packaging/strict-box/install.sh check
sudo ./packaging/strict-box/install.sh
sudo ./packaging/strict-box/install.sh verifier /path/to/hops-verify2
```

THORNode now state-syncs, about 11 hours on the measured server. Start it from the newest published snapshot instead, which
is faster and works when the state sync finds no peer (`Discovering snapshots` for an hour). It downloads the archive (about
45 GB), checks its size and SHA-256 and restores it, and THORNode then catches up the blocks since the snapshot.

```sh
sudo ./packaging/strict-box/install.sh snapshot --check   # the archive it would take, and whether there is room; changes nothing
sudo ./packaging/strict-box/install.sh snapshot
```

It is done when `status` shows `catching up: false`.

```sh
sudo ./packaging/strict-box/install.sh status
```

## Create the keys

On the box, make the relayer account and send it a little RUNE.

```sh
sudo ./packaging/strict-box/install.sh keys      # prints thor1... (the relayer account); send it a little RUNE
```

On the offline machine, with the same package unpacked and `npm ci` run while it was online, make the operator key and the attestation key. Keep two offline copies of `operator.key` in different places.

```sh
npm run --silent hops-cli -- keygen --kind operator --out operator.key   # prints operator_vk
npm run --silent hops-cli -- keygen --kind attest --out hops-attest.key  # prints attest_vk
```

## Fill in the launch values

At launch the deployment publishes the proxy's address, the block it was created in and the checksums of its two builds. Put them into `/etc/redacted-node/hops.env` as root, as `REDACTED_PROXY`, `HOPS_OPENINGS_FROM_HEIGHT`, `HOPS_PROXY_RELEASE_CHECKSUMS` and `HOPS_PROXY_RESCUE_CHECKSUMS` (section 3 of the guide, "The launch values"). Then check that no placeholder is left.

```sh
sudo ./packaging/strict-box/install.sh status
```

## Register the node

Sign the registration on the offline machine. Its signature names the proxy, so it can only be made once the proxy's address is known.

```sh
npm run --silent hops-cli -- register --attest-key hops-attest.key --operator-key operator.key \
  --operator thor1OPERATOR --relayers thor1RELAYER --endpoint https://node.example.org/private-api/hops/v1 \
  --chain-id thorchain-1 --proxy thor1PROXY > register.json
```

Submit it from your operator account with exactly the bond the proxy names under `params.bond`. The proxy bonds everything you attach, and `10000000000rune` is 100 RUNE.

```sh
thornode tx wasm execute thor1PROXY "$(cat register.json)" --amount 10000000000rune --from operator \
  --chain-id thorchain-1 --node https://RPC --gas auto --gas-adjustment 1.5 --gas-prices 0rune
```

## Set your payout

Do this once, right after the registration landed. Rewards and your bond then go to an address your cold key sets, and the chain key alone gets nothing. Read `op_nonce` on the box, sign offline, and submit from any account.

```sh
sudo ./packaging/strict-box/install.sh payout
npm run --silent hops-cli -- set-payout thor1PAYOUT --operator-key operator.key --operator thor1OPERATOR \
  --nonce <op_nonce> --expiry <height+300> --chain-id thorchain-1 --proxy thor1PROXY > payout.json
```

An address that has set a payout can never register again.

## Start the node

Install the attestation key, link the relayer account to the node, and start once THORNode is in sync.

```sh
sudo ./packaging/strict-box/install.sh attest-key /media/usb/hops-attest.key   # prints attest_vk: compare with the one you registered
sudo ./packaging/strict-box/install.sh link --dry-run   # reads the node, prints the message, sends nothing
sudo ./packaging/strict-box/install.sh link             # signs it here from relayer.key, sends it through this box's THORNode
sudo ./packaging/strict-box/install.sh start
sudo ./packaging/strict-box/install.sh health    # {"status":"ok", "checks":{"chain":"ok","node":"active","disk":"ok"}}
```

The node starts closed and opens once the chain shows it registered and active. A new node may wait on standby until the churn admits it.

## A newer package

Check and unpack it as above, then run its installer from its directory. Before the launch values are in `hops.env`, `upgrade` refuses, and the installer itself takes the new package and keeps your settings.

```sh
sudo ./packaging/strict-box/install.sh upgrade    # stage, install, check against hops.env, switch `current`, restart
sudo BOX_STAGE=1 BOX_REPLACE_FILES=1 ./packaging/strict-box/install.sh
```

For operation, rotation, incidents and leaving, see the [operator guide](OPERATOR-GUIDE-STRICT.md).
