# Redacted relayer node: operator guide

This guide is the older K network's relayer (legacy, `REDACTED_NODE_MODE=k`). It
is not the guide for the Redacted node: its operator follows
`OPERATOR-GUIDE-STRICT.md` and its short path `QUICKSTART.md`, and needs nothing
below. Its proxy pin `75f4397f…446f` (`packaging/runtime.json`,
`K_NETWORK_REVIEWED_BUILD`) is the K network's alone; the Redacted node and its box
do not use it (`OPERATOR-GUIDE-STRICT.md`, `hops-node.md`). The own-funds rules
below are the same code in both.

This is the official node package for the K contract's bonded relayer nodes
(`contract-k-launch`, rules in its `docs/relayer-nodes.md`). A node relays
users' private actions from its own signer accounts, attests deposits after
screening the depositor, screens every address an action involves, and sends
heartbeats. Anyone who posts the bond (while admission is invite-only: anyone
the DAO invited) and runs this package unmodified may run one. (The
`QUICKSTART.md` in `docs/` and next to the downloadable package is the Redacted
node's short path, not this guide's.)

While more nodes are registered than the contract has slots, the active set rotates and a node may wait on standby, sending heartbeats
until a churn gives it a slot (section 5, "Churn").

Everything node-related is switched on by one setting, `REDACTED_NODE_MODE=k`. Without
it the service behaves exactly as the relayer did before (the existing tests
pass unchanged); the live relayer for the test instance, which has no node
state, keeps running that way.

Off mode screens nothing: no address, no funding source of a shield, no deposit
switch, even when `REDACTED_RELAYER_SPONSORED_ACTIONS` sponsors shields. It is valid
only against the legacy proxy, which has no node network. Screening follows the
contract, not the setting: at start the service (and the release bootstrap)
asks the proxy `node_registry {}`; a proxy that answers is a K proxy, and off
mode then refuses to start with `Mode: REDACTED_PROXY is a K proxy ...` (an unreadable
answer refuses too). The service asks again every five minutes; once the proxy
answers as a K proxy it logs one `Mode: ...` line and refuses every relay
(`503`, `kind: node_mode_required`, `Retry-After: 300`) until it restarts in K
mode. The code checksum is not the signal (a list of known K builds misses the
next one), and no K build's `config {}` carries a node-network field.

## 1. What runs where

| Where | What | Key |
| --- | --- | --- |
| Operator's own machine (never the relay host) | `redacted-node register / update / bond / rebond / unbond / claim / claim-rewards` | operator key (holds the bond) |
| Relay host, systemd credential | four signer accounts that submit relays, heartbeats and the churn crank | `relayer.key`, `relayer-2.key` to `relayer-4.key` |
| Relay host, systemd credential | deposit attestations | `attestation.key` |
| Relay host, systemd credential (optional) | Ozone online API | `ozone-api.key` |
| Relay host, systemd credential (only with `REDACTED_NODE_REJECT_VOTE_SENDER=operator`, not recommended) | reject votes sent by the operator account itself | `operator.key` |

By default the node casts its reject votes on flagged pending deposits
(section 5) from a linked relayer account (D10b): the operator key never sits
on the relay host (launch kit N1). Only `REDACTED_NODE_REJECT_VOTE_SENDER=operator`
loads `operator.key` there, into a signer that sends reject votes and nothing
else.

The signers are hot keys (THORChain relays pay no gas: the gas price is pinned
to `0rune`), but each must be an existing chain account: send it a small amount
of RUNE once. The primary signer also pays the registration fee of every
account creation it sponsors: the chain's own `registration_fee` (0.01 RUNE at
launch; the DAO can raise it at once, up to 10 RUNE), read right before each
registration and paid exactly, never above `REDACTED_REGISTRATION_SPONSOR_MAX_FEE`
and at most the daily budget (the template: 500 a day at 0.01 RUNE, 5 RUNE), so
it keeps a working balance. The
attestation key signs only deposit attestations and is registered on chain
separately from any account.

## 2. Install

Requirements: Linux x86_64, systemd 250 or later (service credentials with
`SetCredential=` defaults, socket units), the `acl` package (`/usr/bin/getfacl`),
nginx with TLS for the public endpoint, outbound HTTPS to the THORChain RPC/API,
Ozone and the Node.js download. A full node, the default, also runs its own
THORNode and Midgard (section 6, "Index modes"); a node that reads two independent
providers and a light node need neither (a light node may read any tracing RPC, its
own or a provider's, to screen shields by their senders). `packaging/box` of the
package sets up that THORNode and Midgard, and Caddy for TLS in place of nginx, on
one Ubuntu server with Docker; its `README.md` describes it, and says that it has
not run on a real server yet.

**Single-tenant host.** Run the node on a host with no untrusted local
accounts: no shared logins, and no other services under accounts you would not
trust with the node's screening and funding decisions. The node talks to its
producers (`REDACTED_RPC` and its read failovers, Ozone's API and snapshot mirrors,
Midgard, the tracing RPC) over https; plain http to this host is accepted only
where you allow it explicitly (`<SETTING>_ALLOW_LOOPBACK_HTTP=true`, for example
`REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP=true` for your own Midgard on
`http://127.0.0.1:8080`), and the service logs a warning at every start. A
loopback TCP port has no owner identity: while your producer is down,
restarting or not yet started, any local account can take its port and is then
trusted as that producer (it would receive the Ozone API key and the screened
addresses, and answer the node's funding readings). The node cannot reach these
producers over a Unix socket yet.

1. Stage a release from a reviewed commit of this repository, with your own
   runtime settings (section 4). `/path/to/relayer-node` is a git checkout of
   that commit or the unpacked package of it (below):

   ```sh
   node packaging/release.cjs /path/to/relayer-node /opt/redacted-node/releases/<id> ./runtime.json
   ```

   The release holds the source files the service needs (exactly the import
   closure of `src/api.ts`, the bootstrap checks and the operator tool, which
   `packaging/release.test.cjs` proves), the runtime files and `release.json`
   with every file's SHA-256 and the source commit. The bootstrap refuses to
   start if any file changed. Stage as root (or `chown -R root:root` the
   release before step 2).

   The package is the commit as one file, for operators who do not clone the
   repository (all of it but `reports/`, the audit runs and their logs). `packaging/make-dist.sh <commit> <outdir>` builds it with
   `git archive` (fixed modification times and sorted entries, so the same
   commit gives the same bytes) and writes, next to
   `redacted-node-<short-commit>.tar.gz`, a `SHA256SUMS` file for the tarball,
   `RELEASE.json` (the commit and its date, the tarball's SHA-256, the Node.js
   version the installer pins and the proxy build checksum this relayer pins) and
   `QUICKSTART.md`, the Redacted node's short path. Check the tarball against
   `SHA256SUMS` and unpack it, then run the command above from the unpacked
   directory:

   ```sh
   sha256sum --check SHA256SUMS
   tar -xzf redacted-node-<short-commit>.tar.gz
   ```

   `SHA256SUMS` shows that the download is whole; check that the commit in
   `RELEASE.json` is the reviewed commit you were given. The unpacked directory
   has no `.git`: `packaging/SOURCE_COMMIT` names its commit, which the release
   records as `sourceCommit` (published on `GET /node`), with no modified files,
   since the package is the commit's files. A tree that is neither a checkout
   nor such a package is refused.
2. As root: `/opt/redacted-node/releases/<id>/install-linux.sh`
   downloads the pinned Node.js 22.23.3 (checksum-verified, unpacked without
   the archive's owner), runs `npm ci`, verifies the release, loads the node
   modules, reproduces the contract's published attestation vector and runs the
   policy tests and the type check. Never install as the service account: the
   Node.js runtime and `node_modules` it creates are not in the manifest, and
   root runs them through `redacted-node` (below), so no account but root may be
   able to write them. The script refuses to run as anyone but root, and refuses
   a release (or a directory above it) that another account owns or can write,
   before and after the install. The service and `redacted-node` (when run as
   root) check the same before they load anything from the release, and refuse
   (`Release: …`) otherwise; the service only reads the release
   (`ProtectSystem=strict`).
3. Credentials, as root:

   ```sh
   install -d -m 0700 /etc/redacted-node
   install -m 0400 relayer.key relayer-2.key relayer-3.key relayer-4.key attestation.key /etc/redacted-node/
   # optional: install -m 0400 ozone-api.key /etc/redacted-node/
   # only with REDACTED_NODE_REJECT_VOTE_SENDER=operator: install -m 0400 operator.key /etc/redacted-node/
   ```

   The packaged unit `redacted-node@.service` loads all of them with
   `LoadCredential=`; the optional ones have empty `SetCredential=` defaults,
   so no drop-in is needed. `relayer.key` is always required, the additional
   signer keys are read only for the addresses `runtime.json` names,
   `attestation.key` is required in K mode, and `operator.key` is read only
   with `REDACTED_NODE_REJECT_VOTE_SENDER=operator` (then it must be the key of
   `REDACTED_NODE_OPERATOR`, and neither a signer nor the attestation key). The credential policy admits only
   files readable by the service's own UID (systemd's ACL layout) and refuses
   anything else.
4. The API has no TCP port. It listens only on the Unix socket
   `/run/redacted-node/api.sock`, which `redacted-node@<id>.socket` creates and
   holds (owner `redacted-node`, group `redacted-node-api`, mode 0660, in a
   root-owned directory) and hands to the service. Only root, the service and
   members of `redacted-node-api` can connect, and no other account can take the
   socket over while the node is down or starting. The units run as the account
   `redacted-node`, which has no login and no home. Create it, and make nginx's
   worker user (`www-data` on Debian and Ubuntu; see `user` in `nginx.conf`) the
   group's only member, as root:

   ```sh
   useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin redacted-node
   groupadd --system redacted-node-api
   usermod -aG redacted-node-api www-data
   ```

   Then `cp redacted-node@.service redacted-node@.socket /etc/systemd/system/`, add
   `nginx-private-api.conf` inside the node's HTTPS server block
   (`proxy_pass http://unix:/run/redacted-node/api.sock:/;`), restart nginx (its
   workers take the new group only at a restart), and
   `systemctl daemon-reload && systemctl enable --now redacted-node@<id>.socket redacted-node@<id>.service`.
   The service requires its socket unit and refuses to serve without the
   socket (`Systemd socket: …` in the journal); `runtime.json` names
   `"socket": "/run/redacted-node/api.sock"` and none of `host`, `PORT` and `LISTEN_HOST`.
5. Join-time check: nothing in this package can see your live nginx
   configuration, so run `nginx -T` yourself right after the restart above and
   read the *rendered* configuration (not just your own site file) for:
   - the `location ^~ /private-api/ { ... proxy_pass http://unix:/run/redacted-node/api.sock:/; ... }`
     and `location = /private-api { return 308 /private-api/; }` blocks appear
     only inside a server block with `listen 443 ssl` (or `listen [::]:443 ssl`)
     for `ruji.redacted.money` (or your own domain) — never inside a `listen 80`
     block, including the default/catch-all one;
   - that server block's `location`s include
     `proxy_set_header X-Forwarded-Proto $scheme;` and
     `add_header Strict-Transport-Security "max-age=31536000" always;` exactly
     as `nginx-private-api.conf` ships them (an edited copy is still your own
     responsibility to keep in sync);
   - no other server block — in particular any `listen 80` or catch-all
     `server_name _` block — also proxies to `unix:/run/redacted-node/api.sock`
     or otherwise reaches `/private-api/` without first redirecting to https.

   The service itself is defense in depth for a slip here, not a substitute:
   `REQUIRE_HTTPS` (always `true` in the packaged runtime; `bootstrap.cjs`
   refuses to start without it) answers every request whose trusted
   `X-Forwarded-Proto` is not `https` with `421` and a fixed
   `{"kind":"https_required"}` body, and `GET /node` reports `https: true`
   or `false` for the request that asked. Repeat this check after every nginx
   or package upgrade that touches the include.

A dry start without relaying: run the bootstrap with `--preflight` under the
same credentials, for example
`systemd-run --wait --collect -p User=redacted-node -p LoadCredential=relayer.key:/etc/redacted-node/relayer.key …
/opt/redacted-node/releases/<id>/runtime/bin/node /opt/redacted-node/releases/<id>/bootstrap.cjs --preflight`.
It checks the release, the keys against the addresses, the chain id, the
deployment pins, and in K mode the node state (below), then exits.

## 3. Keys and joining

Generate keys with the release's own tool (`/opt/redacted-node/releases/<id>/redacted-node`,
or `npm run node-cli --` in a checkout). Key files hold 64 hex characters and
must be readable only by their owner; the tool never prints a private key.

```sh
redacted-node keygen --out attestation.key          # prints attestation_pubkey
redacted-node keygen --out relayer.key              # the same for each signer key
redacted-node address --key-file relayer.key --key-file relayer-2.key …
```

Joining, from the operator's machine (every command first prints the exact
`MsgExecuteContract` and the equivalent `thornode tx wasm execute` line;
`--dry-run` stops there, nothing is read for signing; otherwise it asks for
confirmation or takes `--yes`). Like the relayer, the tool signs every
transaction for `REDACTED_CHAIN_ID` (`--chain-id`, or the runtime's) with explicit
signer data (the account number and sequence come from the RPC, the chain id
never does), and refuses before signing, with `Chain: the RPC serves another
network than REDACTED_CHAIN_ID; nothing was signed`, while the RPC's status
(read fresh right before each signature) reports another network:

1. `redacted-node status --runtime runtime.json` shows the minimum bond, the
   admission mode and whether the emergency exit is open.
2. `redacted-node register --runtime runtime.json --key-file operator.key --attestation-key-file attestation.key`
   attaches the minimum bond (100 RUNE at launch, the invite-only phase; `--bond` for more) and
   lists the signers from `runtime.json` as relayers and `publicPrefix` as the
   endpoint. With invite-only admission it refuses unless the DAO invited the
   operator. Before anything is signed it applies the contract's rules
   (D2): the endpoint is empty or `https://host[:port][/path]` of at most 256
   bytes (a lowercase DNS host, a port of 1 to 65535 without leading zeros, a
   path of letters, digits and `- . _ ~ /`; no userinfo, query or fragment),
   and a relayer address serves one node: every node record is read and an
   address another record lists (active, unbonding, or removed and not yet
   claimed) is refused. `update --relayers` and `link` check the same.
3. On the relay host (as root, reading the signer key files):
   `redacted-node link --runtime runtime.json --operator <operator> --key-file /etc/redacted-node/relayer.key --key-file /etc/redacted-node/relayer-2.key …`
   sends `set_operator` from every signer: both sides consent, so nobody can
   attach an address to someone else's bond.
4. `redacted-node status --runtime runtime.json --operator <operator> --attestation-key-file attestation.key`
   must show the node ACTIVE (or STANDBY while every slot is taken, or until the coming churn when another registered node is outside the active set), every signer linked and the key matching.
5. Start the service. The first production node must register and send a
   heartbeat within 7 days of instantiation (launch kit Gate B), or the
   emergency exit opens and deposits pause.
6. The site only calls nodes whose origin its build allows (the app's release
   lists the node origins, which are also its CSP `connect-src`, and refreshes
   the list at each release): until the endpoint's origin is in a released
   build, the node relays only for other clients.

`bootstrap.cjs --preflight` refuses unless the operator's node is active or on
standby, every configured signer is the operator or a linked relayer and the
registered attestation key is the local one: run it before every switch. The service
itself refuses to start if the contract's live `deposit_attestation_digest`
differs from this software's encoding (a contract without the degraded
encoding may refuse the `degraded` field or, like the deployed K-launch
release, ignore it and answer the unmarked digest: both mean "no degraded
attestations here", and the node starts), or if its `own_funds_attestation_digest`
(section 8) differs. That query is asked in the v3 form of the D12c build, with
the shield's `control_nullifier` and `root`, so an earlier build's digest (the
D12 or the D12b build), or any half-way form of it, is another digest and the
node does not start; the published v3 vectors are also reproduced at every start and at
install, and none of the published negative vectors may come out of the
encoder. A contract without that query (a build before D12) means no own-funds
attestations, while the pinned build must answer it; a node whose reader cannot
read `is_known_root` at a pinned height does not start either (own-funds
attestations need it, section 8). A node that is merely not ready starts
closed (the reason is logged) with `GET /node` answering, relays only through
linked signers of an active node (otherwise `403 NODE_INACTIVE`) and
attestations only with the registered key while the emergency exit is closed.
A node on standby (a registered node with the minimum stake outside the active
set) starts too and stands by: it relays, attests, quotes and votes for no one
and answers those routes `503 NODE_STANDBY` (section 5, "Churn"). It re-reads the node state every 15 s and
opens or closes accordingly, so it serves as soon as the chain shows it active.
On the pinned K-network build (`REDACTED_NODE_PROXY_CODE_CHECKSUM` = `75f4397f…`) a
reading needs `node_mimir`, `deposit_status`, `node_reward_pool`, `admission_config`
and `churn_status`: any error on them fails the reading (the last verified one is kept for the grace period,
then the node closes as `node_state_unknown`), so an RPC answer can never
silently drop chain-demanded strict screening or the deposit switches. On any
other build the node asks them again on every reading and, when the contract
answers it has no such query, reads without them: every such reading is
counted (`node.state.read_without_queries`, gauge `node.state.queries_absent`)
and each change is logged.
On the node-network contract a relay with a shield (a user's, or a Spending
account's automatic return) first reads `deposit_status`: under a guardian or
node-mimir pause, or with the window's deposit cap reached, the contract would
refuse the shield, so the node answers `503` with `code: DEPOSITS_PAUSED` or
`DEPOSIT_CAP_REACHED` and a `Retry-After` (the pause's end, or the next
600-block window) before tracing anything; the funds stay in the sub-wallet.

## 4. Configuration (`runtime.json`)

`packaging/runtime.json` is the K template: the live relayer's settings plus
the node keys, with placeholders the bootstrap refuses until they are filled.
Only public settings belong there (the bootstrap refuses names containing KEY,
SECRET, TOKEN, PASSWORD or DATABASE); credentials come from systemd. The
bootstrap pins the zero-gas-price policy and the sponsored actions
(`gas-policy.cjs`), as for the live relayer, and runs the registration
sponsorship exactly as `runtime.json` names it (cap, daily budget and limit,
journal); no registration fee amount is pinned anywhere (D2: the DAO can
raise it at once). The
service enforces the zero gas price itself as well: in K mode it refuses to
start unless `REDACTED_RELAYER_GAS_PRICE` is `0rune`, and every node signer refuses
any other price, so a node started without the bootstrap (for example with
`npm run start-api`) never pays gas for the relays it must sponsor.

The zero-fee gate reads THORChain's `WasmMinGasPrice` from the `mimirUrls`
providers (three to eight, on distinct hosts; the template names four). Every
provider is asked every `gasCheckIntervalMs` (15 s), and a reading counts only
when at least two providers agree and outnumber the rest: one provider that
fails, lags or lies is outvoted (logged by its position in `mimirUrls`), and
alone it can neither close nor open relays. A corroborated positive minimum
pauses relays and submissions at once; a round that corroborates nothing
keeps the last corroborated state, a zero for `gasGraceMs` (10 minutes) only.
Nothing is ever spent either way: the gas price is pinned to `0rune`, and the
chain refuses a zero-fee transaction if its minimum rises. The service starts
with relays paused when the providers corroborate no zero at startup
(attestations and `GET /node` stay up) and opens on the first corroborated
zero; `--preflight` still refuses without one.

**Chain confirmation.** `REDACTED_RPC` receives every broadcast and answers the
reads that decide what the node tells a client. Nothing authenticates those
answers, so the independent read failovers (https, on another host than
`REDACTED_RPC`, from `REDACTED_RELAYER_READ_FAILOVER_RPCS`) must agree before the node
acts on them:

- a relay is `200` (landed) or `422` (failed on-chain) only when a failover
  shows the same transaction (its bytes hash to the hash) at the same height
  with the same code; the primary's polled inclusion result counts only when
  its bytes hash to the hash too. The node waits up to 20 s for a failover
  that trails a block, then answers `202 RELAY_OUTCOME_UNKNOWN`, and the
  status is settled later (a replay, or the background sweep);
- an unknown relay is settled as expired (`422`, `kind: expired`, the note
  released) only when the primary and a failover each read every nullifier
  unspent at a pinned height past the expiry margin, from contiguous pages
  (a gap could hide a spend); a failover that reads one spent keeps it
  unknown;
- strict screening (section 6, rule 5) is read there too, and a deposit
  attestation's base height is at most their lowest height (section 8).

Without an independent failover `REDACTED_RPC` alone decides all of this: the
service warns at start, and `GET /relayer` (`outcome_confirmation:
"primary_only"`) and `GET /node` (`chain_confirmation.mode:
"primary_only"`) say so. The failovers never sign, broadcast or answer a
lookup themselves.

**Signing domain.** Every signature names `REDACTED_CHAIN_ID` and the signer's
account number and sequence as the primary `REDACTED_RPC` reports them right before
signing (a re-sign after a sequence refusal keeps the first signature's account
number, never a read failover's); the chain id never comes from `REDACTED_RPC`'s
status (cosmjs kept the first status answer for the life of the process, so one
forged answer disabled a signer until a restart: audit). The service refuses
to start while `REDACTED_RPC` reports another network (`Chain: …` in the journal) and
checks the network again right before every signature: while `REDACTED_RPC` reports
another one nothing is signed or sent (`503`, `kind: chain_unavailable`,
`Retry-After: 30`; heartbeats and node messages wait as well), and nothing of
it outlasts the answer. The release's submission gate verifies each signature
against a SignDoc rebuilt from `REDACTED_CHAIN_ID` and the signer's account number,
which the bootstrap reads once at start (an account's number never changes):
bytes signed for another network or account never leave the process.

| Setting | Default | Meaning |
| --- | --- | --- |
| `socket` (top level) | `/run/redacted-node/api.sock` | The only listener: the Unix socket of `redacted-node@<id>.socket`, which nginx proxies to. `host`, `PORT` and `LISTEN_HOST` are refused |
| `CORS_ORIGIN` | from the file | The UI's exact https origin(s) |
| `REQUIRE_HTTPS` | `true`, refused otherwise | Refuse (`421`, `{"kind":"https_required"}`) a request whose trusted `X-Forwarded-Proto` (`TRUST_PROXY_HOPS` above decides whether it is trusted at all) is not `https`; `GET /node` reports `https` for the request that asked. Section 2 step 5: `nginx -T` is the join-time check that your own nginx actually terminates TLS in front of this |
| `REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP` | unset (false), refused if set | A development-only exception to `REQUIRE_HTTPS` for a direct loopback peer; the packaged node has no legitimate use for it (nginx is its only entry point) and refuses to start if it is set |
| `publicPrefix` | from the file | The node's public https endpoint (registered on chain) |
| `expectedRelayerAddress`, `expectedAdditionalRelayerAddresses` | from the file | The signer addresses, matched to `relayer.key`, `relayer-2.key`, … |
| `REDACTED_NODE_MODE` | off | `k` switches every node feature on |
| `REDACTED_NODE_OPERATOR` | required in K | The operator address (holds the bond) |
| `REDACTED_EXPECTED_PROXY_CODE_ID` | placeholder | The code id stored for the reviewed K-network build (R14) |
| `REDACTED_EXPECTED_PROXY_ADMIN` | `<TIMELOCK_ADDRESS>` in the template | The proxy's wasm admin, attested at start and on every fee-policy read: since D13 the upgrade timelock (a contract with no wasm admin of its own: the DAO schedules and anyone executes a migration or an admin change through it after 43,200 blocks), whose address the operator takes from the deployment record and fills in; never the DAO core. `none` only after a ClearAdmin. Any other admin (a changed timelock, the DAO core, a key) refuses to start, and so does a placeholder (the bootstrap checks it before any network is asked) |
| `REDACTED_NODE_PROXY_CODE_CHECKSUM` | `75f4397f…446f` in the template | SHA-256 of the proxy build this software was checked against (the audit-fix build with the deposit admission window, reject votes from relayer accounts, own-funds returns whose attestation names the shield's control note and Merkle root, and the churn of the active set with the fixes of its review: WASM source `d9bfdf9`, build record `68c525a`); the service refuses to start on any other code. The same digest is `K_NETWORK_REVIEWED_BUILD` in `src/v2/node/contract.ts`: a new reviewed build changes exactly these two lines |
| `REDACTED_NODE_ADMISSION_CRANK` / `REDACTED_NODE_ADMISSION_CHECK_MS` | on / 30,000 | D10: send `admit_deposits {limit: 20}` from a linked relayer account when the oldest pending entry is due (section 5); how often the queue is looked at (5,000 to 600,000 ms) |
| `REDACTED_NODE_REJECT_VOTE_SENDER` | `relayer` | D10/D10b: who sends the automatic reject votes (section 5): `relayer`, a linked relayer account of the active node; `operator`, the operator account through `operator.key` in a vote-only signer; `off`, flags are recorded and alerted but never voted (vote by hand with `redacted-node reject-pending`) |
| `REDACTED_NODE_REJECT_CHECK_MS` / `REDACTED_NODE_REJECT_RESCREEN_MS` | 60,000 / 600,000 | How often the pending queue is looked at (10,000 to 3,600,000 ms); how often a waiting entry is screened again (60,000 to 86,400,000 ms) |
| `REDACTED_NODE_ATTESTATION_VALIDITY_BLOCKS` | 300 | Attestation expiry after its base height (at most 300, and at most the contract's own `max_attestation_validity_blocks`, 600). The base height is `REDACTED_RPC`'s, bounded by the node state's last verified height plus the time since (6 s a block, 10 % and 2 blocks of margin) and by the lowest height of the independent read failovers; heights more than 5 blocks apart, or a failover configured and none answering, sign nothing (`503`, `kind: chain_unavailable`) |
| `REDACTED_NODE_ATTESTATION_REQUESTS_PER_MINUTE` / `…_GLOBAL_…` | 10 / 300 | Deposit-attestation rate limits per client and in total (own-funds attestations and quotes are not counted here: they share the `REDACTED_NODE_SHIELDABLE_…` limit below). Every per-client limit of the node (relays, backpressure, the preflight queue, node routes, `/deployment`) counts a client as one IPv4 address or one IPv6 /64 |
| `REDACTED_REGISTRATION_SPONSOR_MAX_FEE` / `…_DAILY_BUDGET` / `…_DAILY_LIMIT` | `rune=1000000` / `500000000` / `500` in the template | The operator's cap on one sponsored registration (one RUNE amount), the daily budget (at least one registration at the cap) and count. The fee paid is the chain's `registration_fee`, read with `registration_status` right before each registration and attached exactly (the submission gate allows one coin up to the cap). A DAO raise above the cap stops sponsorship (`503 REGISTRATION_SPONSOR_UNAVAILABLE`, and `GET /relayer` stops offering `register_control`) until the operator raises the cap: a budget decision, never automatic. While node mimir `pause_registrations` is 1 a registration is `503 REGISTRATIONS_PAUSED` (`Retry-After: 300`); when the block's `max_registrations_per_block` is reached the relay waits for the next block (at most twice), then answers `503` `kind: registration_limit` (`Retry-After: 6`). Neither spends the client's daily allowance |
| `REDACTED_REGISTRATION_SPONSOR_PER_CLIENT_DAILY_LIMIT` / `…_PER_NETWORK_DAILY_LIMIT` | 5 / 20 in the template | Sponsored account creations per UTC day per client (an IPv4 address or IPv6 /64) and for all /64s of one IPv6 /48 together (default four clients' worth). Admission counts, also for a proof the chain then rejects; a refusal is `429 REGISTRATION_LIMIT` until 00:00 UTC. What this does not promise: users behind one shared IPv4 address (carrier NAT, a VPN or another shared exit) share its five, and one holder of many IPv4 addresses or IPv6 /48s can still use up the node's 500 a day (`REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT`, pinned); the daily budget caps what the operator spends, not who may use it |
| `REDACTED_RELAYER_FAILED_INTENT_JOURNAL` | `/var/lib/redacted-node/relay/failed-intents.json` (required) | Private file (StateDirectory `redacted-node/relay`) of the intents of relays that failed on-chain, kept until their proofs expire: hashes and expiry heights only |
| `REDACTED_RECOVERY_REQUESTS_PER_MINUTE` / `REDACTED_RECOVERY_GLOBAL_REQUESTS_PER_MINUTE` | 120 / 1,200 | Recovery reads per client and in total. In K mode only `/deployment` is served (section 8); outside K mode also `/tree`, `/notes` and `/nullifiers`, every cache miss a query to `REDACTED_RPC` pinned to one height |
| `REDACTED_NODE_CHECK_INTERVAL_MS`, `REDACTED_NODE_STATE_GRACE_MS` | 15,000 / 300,000 | Node-state re-read; how long a verified reading outlives failed reads |
| `REDACTED_NODE_HEARTBEAT_BLOCKS` | 4,800 | The most blocks the node lets pass after its last activity before it sends a heartbeat (at most 12,000: below one 14,400-block reward epoch, N4). It is a ceiling: the contract's windows ask for less, at most half the ready window (2,400 at launch, read from `churn_status`) and half the emergency-exit window, whatever this says (section 5, "Churn") |
| `REDACTED_NODE_HEARTBEAT_CHECK_MS` | 900,000 | How often the heartbeat job checks (150 blocks). Keep it well below the ready window: a heartbeat is sent at the first check after it is due |
| `REDACTED_NODE_ACTIVITY_ALERT_BLOCKS` | 28,800 | Log an alert when the network's or this node's activity lags more |
| `REDACTED_SCREENING_OZONE_URL` | `https://ozone.redacted.gg/api/screen` | Ozone's online API: the fallback of a stale or missing snapshot and, with `REDACTED_SCREENING_OZONE_SECOND_OPINION`, the check of every address (what it sees: section 6, "What Ozone sees"). Empty disables it: the node then never sends an address to Ozone, and a verified snapshot is required. https; http to this host (a local proxy) only with `REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP=true` |
| `REDACTED_RPC`, `REDACTED_RELAYER_READ_FAILOVER_RPCS` | from the file | The chain RPC (every start path checks it: https, or http to this host only with `REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true`, which `redacted-node` reads from its environment like the service, else from `--runtime`; no credentials, query or fragment) and read failovers (the same, with `REDACTED_RELAYER_READ_FAILOVER_RPCS_ALLOW_LOOPBACK_HTTP=true`). The failovers that are https on another host than `REDACTED_RPC` are independent: one of them must agree before a relay is settled as landed, failed or expired, strict screening is read there too, and they bound the attestation height (section 6, section 8 and "Chain confirmation" below). Configure at least one, from another provider; without one `REDACTED_RPC` alone decides these, the service warns at start and `GET /node` and `GET /relayer` say so |
| `…_ALLOW_LOOPBACK_HTTP` | unset (false) | `true` accepts plain http to this host for that producer setting, with a warning at every start; only on a single-tenant host (section 2) |
| `REDACTED_SCREENING_OZONE_TIMEOUT_MS` | 4,000 | Hard timeout per Ozone request (250–10,000) |
| `REDACTED_SCREENING_OZONE_AUTH_HEADER` | `authorization` | Header for `ozone-api.key` (`Bearer <key>` for authorization, the raw key otherwise). Pinned to `authorization` unless `REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE=true` also names your explicit choice (the bootstrap refuses any other value without it); whatever the value, the service itself refuses a hop-by-hop header, `Host`, `Cookie` or `Proxy-Authorization`, which could never safely carry it |
| `REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE` | unset (false) | Acknowledges a `REDACTED_SCREENING_OZONE_AUTH_HEADER` other than `authorization`; without it the bootstrap refuses to start (audit vn36) |
| `REDACTED_SCREENING_SNAPSHOT_URL` | `https://ozone.redacted.gg/api/v1/snapshot` | Ozone's snapshot manifest, then mirrors, comma-separated (https or `file://`; http to this host only with `REDACTED_SCREENING_SNAPSHOT_URL_ALLOW_LOOPBACK_HTTP=true`) |
| `REDACTED_SCREENING_SNAPSHOT_SIGNERS` | placeholder | The pinned Ozone snapshot keys (`ed25519:<base64>`), from Ozone's operator out of band; compare with `GET /api/v1/keys` |
| `REDACTED_SCREENING_SNAPSHOT_REFRESH_MS` | 600,000 (10 min); 300,000 (5 min) in the template | How often a newer snapshot is fetched |
| `REDACTED_SCREENING_OZONE_SECOND_OPINION` | `false` in the template and when unset | Off: a fresh snapshot answers alone and no screened address leaves the node; Ozone's live API is asked only when the snapshot is stale or missing. `true`: ask the live API about every address the snapshot does not flag, which sends every screened address to the one Ozone instance, early and from this node's address (what it then sees: section 6, "What Ozone sees"); needs `REDACTED_SCREENING_OZONE_URL` and `REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS`. The snapshot is then the backup (a fallback when the live API gives no answer, section 6). `true` or `false` (empty is false); any other value is refused at start |
| `REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS` | placeholder | Ozone's pinned response keys: every online answer must carry Ozone's signed `attestation` for exactly the node's question: that address read on the queried chain, a valid address with status clean or flagged, under Ozone's default policy (flag at `high`, nothing ignored, no trace-hop limit), issued within 5 minutes. A signed `invalid`, another chain's reading or a caller-chosen policy is no verdict (`503`), however genuine its signature. Required with the second opinion; keep them without it too, so that the live API's answers, the fallback of a stale or missing snapshot, are signed. Empty accepts unsigned answers (only without the second opinion) |
| `REDACTED_SCREENING_STRICT` | false | Refuse every fallback: degraded screening (deposit attestations are the only requests that may use it), and any verdict resting on the snapshot because the live API gave none (section 6). An exit is no such request: no switch applies to a withdrawal (rule 8) |
| `REDACTED_EXITS_REQUIRE_FRESH_SCREENING` | off | A withdrawal and the other exits (a call of a Spending account) are screened on the last verified snapshot however old it is, so that an Ozone outage never closes them (section 6, rule 8): the public promise is that withdrawals are always open and that no vote or switch applies to them. `1` or `true` makes them wait for a fresh basis like every relay instead: `503` while the snapshot is stale or missing, or strict screening applies, the earlier behaviour. `0`, `false` or empty is off; any other value is refused at start. A node with it on logs a line at start and shows `screening.exits.require_fresh` on `GET /node`, and does not keep the promise |
| `REDACTED_SCREENING_SNAPSHOT_MAX_AGE_MS` | 86,400,000 (24 h) | A snapshot older than this is degraded: only deposit attestations may still use it, and strict refuses them (at most 7 days). An exit is screened on it all the same (section 6, rule 8) |
| `REDACTED_SCREENING_SNAPSHOT_DEGRADED_MAX_AGE_MS` | 604,800,000 (7 d) | Never used past this age, strict or not, except to screen an exit (section 6, rule 8), which uses the last verified snapshot at any age; 7 days is also the most the configuration accepts |
| `REDACTED_SCREENING_FRESH_TTL_MS`, `REDACTED_SCREENING_RECENT_TTL_MS` | 10 min / 24 h | Verdict reuse; how long online verdicts count in degraded mode (a recent flag refuses anything, an exit included; a recent clean verdict serves only a deposit attestation) |
| `REDACTED_SCREENING_CHAINS` | all THORChain chains | Chains this node screens; an address on any other chain is refused |
| `REDACTED_SCREENING_REVIEWED_AFFILIATES` | `rj,redacted` | THORNames whose affiliate fee needs no screening (reviewed); every other THORName is refused |
| `REDACTED_NODE_INDEX` | `own` (the template) | Where the history behind shields and deposits comes from (section 6, "Index modes"): `own`, your own tracing RPC and Midgard; `providers`, two independent third parties that must agree; `none`, a light node with no Midgard and no provider, and optionally a tracing RPC on which it screens shields by their senders. Each mode takes its own settings and refuses the ones of another, at start and in the bootstrap. Any other value is refused |
| `REDACTED_PROVIDER_1_TX_SEARCH_RPC`, `REDACTED_PROVIDER_1_MIDGARD_URL`, `REDACTED_PROVIDER_2_TX_SEARCH_RPC`, `REDACTED_PROVIDER_2_MIDGARD_URL` | only with `providers`, all four required | The two providers, each a tracing RPC and a Midgard: https, a host that is not this one, no credentials, query or fragment. The two providers must run on different hosts (one provider may serve its RPC and its Midgard from one host). Nothing is asked at start: a provider that is down does not stop the node |
| `REDACTED_PROVIDERS_OWN_FUNDS` | `false` | Only with `providers`: `true` turns own-funds attestations on, read on both providers. Off, a return waits the normal window |
| `REDACTED_LIGHT_OWN_FUNDS` | on where the tracing RPC has a basis | Only with `none` and a tracing RPC: own-funds attestations priced by THORNode (section 6, "Own funds on a light node"; `index.own_funds: "thornode"`), on where the tracing RPC is one the node can trust for them (`own_funds_rpc`: yours, or two that agree). `false` turns them off: every return through this node waits the normal window (remove the two settings below then). `true` without a basis is refused at start. Refused in every other mode and on a light node without a tracing RPC |
| `REDACTED_SCREENING_TX_SEARCH_RPC_OWN` | `false` | Only with `none` and a tracing RPC on a public host: `true` declares it your own THORNode on another server of yours, and own funds are attested on it (`own_funds_rpc: "own"`). Refused where the RPC is on this host or a private network already (it is yours), beside a second RPC, with own funds off, and in every other mode |
| `REDACTED_SCREENING_TX_SEARCH_RPC_2`, `REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP` | unset | Only with `none` and a tracing RPC that is not yours: a second tracing RPC on another host (the first one's URL rules), which every own-funds reading goes through together with the first, both agreeing at pinned heights (`own_funds_rpc: "agreeing"`); a disagreement or one of them down signs nothing. Shields without an attestation are screened on the first alone. Refused on the first RPC's host, beside an own first RPC, with own funds off, and in every other mode |
| `REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL` | unset | Only where a light node attests own funds: an https Midgard (for example `https://gateway.liquify.com/chain/thorchain_midgard`) that every own-funds reading is also decided on as a full node decides it (pool prices, a swap still running), the differences counted and logged; it never changes an answer (section 6, "Shadow mode"). Refused anywhere else |
| `REDACTED_SCREENING_TX_SEARCH_RPC` | required with `own`; optional with `none` | With `own`: your own CometBFT RPC (a THORNode you run) with a full transaction index and index of blocks' own events (`tx_search`, `block_search`, `block_results`; funding sources, section 6): on this host, or on a host in `REDACTED_SCREENING_OPERATOR_HOSTS`; never `REDACTED_RPC` by default. With `none`: a CometBFT RPC of a THORNode with the same indexes on any host, yours or a provider's, on which the light node screens a shield by its senders (section 6, "Index modes"); without it a light node screens no shield. Own funds it attests on it only where it is yours or a second one agrees (section 6, "Own funds on a light node"), and it then also reads THORNode's pool depths over it. https, or http to this host only with `REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP=true`; no credentials, query or fragment (`runtime.json` is public). Refused with `providers` |
| `REDACTED_SCREENING_MIDGARD_URL` | required with `own` | Your own Midgard (fed by your own THORNode), on this host or on a host in `REDACTED_SCREENING_OPERATOR_HOSTS`: an index of the sub-wallet's swaps that may still be running and of its transactions (section 6), and the depth history that prices a contract's payout in another denomination for own-funds returns (section 8); https, or http to this host only with `REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP=true` |
| `REDACTED_SCREENING_OPERATOR_HOSTS` | empty | With `own` only (and so is the plain-http permission of Midgard, `REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP`; that of the tracing RPC, `REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP`, also belongs to a light node that sets the tracing RPC: the other modes refuse them): host names (lower case, comma-separated) of servers you run yourself: the only hosts besides this one that the tracing RPC and Midgard may be on. Naming a third party's host here defeats the check |
| `REDACTED_SCREENING_MIDGARD_MAX_LAG_BLOCKS` | 30 | Midgard further behind the chain counts as unavailable |
| `REDACTED_SCREENING_FUNDING_MAX_TRANSACTIONS`, `…_MAX_ACTIONS` | 5,000 / 2,000 | Transactions per query one reading reads of one sub-wallet (at most 50,000), and blocks with its own events per query and Midgard actions one reading examines (at most 5,000). A longer history is read over several readings (`503`, `kind: reading_in_progress`, meanwhile), never refused for its length; beyond Midgard's bound what it could not check is held back (section 6, "Reading cost"). A light node with a tracing RPC reads with the same bounds |
| `REDACTED_SCREENING_FUNDING_MAX_SOURCES` | 128 | Credits whose sources are screened, per denomination of one shield, the largest first (at most 1,024; each credit at most 8 addresses; 4,096 addresses per shield); what the others paid is held back (`too_many_sources`). A light node with a tracing RPC screens with the same budget |
| `REDACTED_SCREENING_FUNDING_MAX_SUBWALLETS` | 16 | Sub-wallets traced for one shield, the shielded one included (at most 64); what untraced ones paid is held back (`unfollowed_subwallet`). A light node with a tracing RPC follows as many, and also holds back what a sub-wallet paid whose history its RPC does not hold from the sub-wallet's creation |
| `REDACTED_OWN_FUNDS_ORDERBOOK_GUARD` | removed (pass 14) | Refused at start. The market-value cap (section 8) applies to every contract payout unless the release's own-funds contract policy lists the contract as self-only; there is no switch |
| `REDACTED_USER_PRICED_CONTRACTS_FILE` | unset: the user-priced section of the policy that ships with the release | (Refused on a light node that attests no own funds.) The contracts where users choose the price, as data (section 8): an absolute path to a JSON list of format 1 (`{ "format": 1, "userPriced": [...] }`, the form of the `userPriced` section of `src/v2/screening/own-funds-contract-policy.json`), which replaces that section only; the policy's self-only list stays the release's (an operator may only tighten). The list is public, so the file may be world-readable, but it must be a regular file (never a link) that root or the account running the node owns and no other account can write. The node refuses a list it does not understand, reads it once at start and logs one line when it uses yours |
| `REDACTED_RETURN_TO_SANCTIONED_SENDER` | off | Value goes back to its recorded Layer-1 sender (section 6, "Value goes back to its sender") also where a **sanctions** source (OFAC, EU, UK, the sanctions oracles) lists that sender. Off, such a return is refused like every relay to a listed address: a node operator may not be allowed to send to a sanctioned party, so the switch is the operator's own decision and is never on by default. `1` or `true` turns it on, `0`, `false` or empty leaves it off; any other value is refused at start. It does not touch the other rules of a return (the recorded sender, the amount) and it does not make any other listed destination relayable |
| `REDACTED_SCREENING_DUST_MAX_CREDIT`, `…_MAX_PER_WINDOW`, `…_WINDOW_BLOCKS` | 1,000 / 10,000 / 14,400 | Unattributable credits ignored as dust: at most this much per credit, and in total per sub-wallet, denomination and window of blocks (base units: 0.00001 and 0.0001 of an 8-decimal coin a day; 0 / 0 turns dust off). A light node with a tracing RPC sets the same dust aside |
| `REDACTED_NODE_SHIELDABLE_REQUESTS_PER_MINUTE` / `…_GLOBAL_…` | 20 / 600 | One limit, per client and in total, for everything that starts a reading of a sub-wallet's history: `GET /shieldable`, `POST /own-funds-attestation` and `POST /own-funds-quote` count against the same budget, not one each (`429`, `Retry-After: 60`) |
| `REDACTED_SCREENING_FUNDING_MAX_READINGS` | 16 | Funding-source accountings in flight at once, shields and `GET /shieldable` together (at most 256; also on a light node with a tracing RPC). A reading keeps its place until it has ended, also after its caller was answered `503` (a long first reading goes on and is checkpointed); beyond the bound a new one is `503` with `Retry-After: 10` at once |
| `REDACTED_NODE_SHIELDABLE_MAX_PENDING_PER_CLIENT` | 2 | Readings one client may have in flight (`GET /shieldable`, own-funds attestations and quotes together), until each ends (`503`, `Retry-After: 10` beyond) |
| `REDACTED_SCREENING_STATE_DIR` | `/var/lib/redacted-node/screening` | Screening record and Ozone state (a systemd StateDirectory) |
| `REDACTED_SCREENING_RECORD_MAX_DAY_BYTES` / `…_MAX_TOTAL_BYTES` | 268,435,456 (256 MiB) / 4,294,967,296 (4 GiB) | The screening record's bounds: one UTC day's file (1 MiB to 8 GiB) and all day files together (at least twice the day bound); a full record refuses new screenings (section 7) |

In K mode every free relay action must be sponsored (`REDACTED_RELAYER_SPONSORED_ACTIONS`
lists withdraw, transfer_to_subwallet, merge_reserve_notes, create_subwallet,
call_subwallet and shield_from_subwallet): free actions, exits above all, are
relayed without a relayer fee and may not be refused for that reason (duty 3).

## 5. Heartbeats

The service sends `{"node":{"heartbeat":{}}}` from a linked signer, through
that signer's own queue (never racing a relay for the account sequence), when
the node's last activity is old enough: at most `REDACTED_NODE_HEARTBEAT_BLOCKS`,
at most half the contract's own `emergency_exit_blocks` (read from `node_registry`,
so an instance with short windows stays alive too) and, since D16, at most half
the churn's ready window (`ready_window_blocks` of `churn_status`: 2,400 blocks of
the launch window of 4,800). It also sends one early in every reward epoch the
active node has not been active in yet (the contract's `node_reward_pool`
`epoch_blocks` on k-network, 14,400 otherwise), which keeps it present for the
k-network stipend, and one inside the last ready window before each churn's due
height (section 5, "Churn"). A relay counts as activity too. It sends none while
the node cannot serve (not registered with the minimum stake, no linked signer,
screening unavailable), as duty 5 requires; a node on standby sends them, since
it is waiting to serve. The release's pre-broadcast gate also blocks it while the
zero-gas policy is unverified. "Screening unavailable" is the true state from the
start: without a verified snapshot, Ozone's online API counts as working only
once it has answered a real verdict, so a node that cannot reach Ozone
publishes `"mode":"unavailable"` on `GET /node` and sends no heartbeat
(a heartbeat says the node serves; such a node serves exits only, which
section 6, rule 8, still relays, and a relay counts as activity). A health probe
screens the operator's own address online at start, every 30 s while Ozone
does not answer and every 5 min while it does (a health check only: never
recorded, never used for a decision). It logs one line
per heartbeat and alerts (at most hourly) when no node was active for more
than 28,800 blocks or this node's activity lags that much. `redacted-node
heartbeat --key-file <signer or operator key>` sends one by hand.

On the node-network contract anyone may `evict` a node that neither relayed
nor sent a heartbeat for 201,600 blocks (about 14 days): it moves into
unbonding without a slash and stops serving. `redacted-node status` shows the
height from which that is possible; the alerts above fire long before.
`redacted-node evict --operator <address> --key-file <any funded key>` evicts
an idle node (no query names the contract's idle window, so the tool checks it
itself only for the reviewed k-network build; for any other build the
simulation before signing lets the contract decide, and `status` shows the
windows it read: `windows.heartbeat_blocks`, `emergency_exit_blocks`,
`reward_epoch_blocks`, `idle_eviction_blocks`); `redacted-node claim-undelegated --operator <address>
[--delegator <address>]` pays a delegator's due undelegations to the delegator
(phase B).

### Deposit admission window (D10): the crank

New money (deposits, and shields through `receive_shielded`) waits in the
contract's queue for `effective_delay_blocks` (1,200 at launch; the larger
incident delay while incident mode is on) before it enters the tree. Anyone may
admit the due entries; the node does it: every `REDACTED_NODE_ADMISSION_CHECK_MS`
(30 s, with jitter) it reads `admission_config` and, when the queue is not
empty, admission is not paused and the chain has reached
`next_release_height`, sends `{"admit_deposits":{"limit":20}}` from a linked
relayer account of the active node (the signers in turn, through their own
queues). The gas is the simulation's, at the zero gas price, and the release's
submission gate lets exactly this message through (alone, no funds, limit 1 to
20). One crank is in flight at a time. Before it sends, the node waits a random
0 to 6 s (about a block) and reads the queue again, and its first check after a
start comes at a random 7.5 to 22.5 s, so nodes rarely crank in the same block;
a crank another node sent meanwhile shows in that second reading and nothing
is sent. The contract's "no pending deposit has reached its release height
yet" (another node's crank came first) and "admission waits while new deposits
are paused" are normal outcomes. So is a crank that lost a same-block race and
failed on chain (the signer reports only a failed transaction): the node reads
the queue again, and when nothing was due any more at the height the crank was
included at (another node admitted it), that is `nothing_due` with no backoff
and one debug line an hour (`node.admission.crank.lost_race`; local-chain E2E
G3). Any other failure backs off (30 s, doubling to 15 min, one log line per
hour). Each outcome is a counter `node.admission.crank.<outcome>`; the gauges
`node.admission.last_crank_height`, `node.admission.crank_backoff_s`,
`node.admission.pending_count`, `node.admission.incident_mode` and
`node.admission.paused` come from the node-state reading, which on the pinned
build requires `admission_config` like the other node queries.
`REDACTED_NODE_ADMISSION_CRANK=false` switches the crank off (the release's gate then
refuses it too).

### Deposit admission window (D10): reject votes

While new money waits in the queue, the node screens it again and votes to send
it back to its source on a flag, and only on a flag. Every
`REDACTED_NODE_REJECT_CHECK_MS` (60 s) it pages `pending_deposits` (30 a page, at
most 10 pages and 60 screenings a check; the next check goes on where one
stopped) and screens each waiting entry at most every
`REDACTED_NODE_REJECT_RESCREEN_MS` (10 min):

- a **deposit**: its source (the depositor) and the same key's addresses on the
  chains this node screens, exactly as a deposit attestation screens them:
  Ozone online or the verified snapshot, never a degraded clean pass; strict
  screening and a full screening record apply;
- a **shield**: the sub-wallet, then its funding sources the way
  `GET /shieldable` accounts for them. The node votes only when the replay
  under the current verdicts shows that the shield's own debit (the entry's
  block, coin and amount) took value held back for a flagged source, and cites
  that source (or the listed encoding of its key). A flagged credit the shield
  did not take (dust sent to a victim) and value held back for another reason
  (unscreenable, converted) are no reason.

"Cannot be screened" and "no verdict now" never lead to a vote. The vote is
`{"reject_pending_deposit":{"id":N,"reason":"Ozone flag: <role> <CHAIN:address>; basis <basis>; evidence <reference>"}}`:
at most 256 bytes of printable ASCII, public on chain; the evidence is Ozone's
reference (its list sources, or the snapshot version with the reason codes).
The decision and the vote are written to the screening record before the vote
is sent (a vote that cannot be recorded is not sent), and its outcome after
(section 7). One vote per entry: an entry that already carries this node's vote
(recorded under the operator, whichever account sent it) is skipped; the
contract's "already voted", "no pending deposit with this id" and "maximum
number of recorded votes" end it; any other failure is retried in the next pass.
Only an active node's votes count; at the contract's `reject_threshold` of the
active nodes the entry is refunded to its source.

The sender is `REDACTED_NODE_REJECT_VOTE_SENDER`: by default a linked relayer
account whose gate is open (D10b: the operator lists it and it names the
operator back), through its own queue at the zero gas price; the release's
submission gate lets exactly this message through (alone, no funds, a reason of
1 to 256 printable bytes). `operator` sends from the operator account instead
(`operator.key`, section 2); `off` only records and alerts (one line an hour).
Counters `node.reject.<outcome>` (`clean`, `flagged_deposit`, `flagged_shield`,
`cast_deposit`, `cast_shield`, `unscreenable`, `unavailable`, `record_full`,
`no_sender`, `flagged_not_voted`, `already_voted`, `gone`, `votes_full`,
`vote_failed`, `sender_refused`) and the gauges `node.reject.votes_cast_total`
and `node.reject.tracked`; `GET /node` shows the votes cast (section 8).
By hand: `redacted-node reject-pending --runtime runtime.json --key-file <operator or linked relayer key> --id N --reason TEXT`
checks that the key's node is active, the entry exists and the node has not
voted on it, and prints the message before signing.

### Churn (D16): standby, heartbeats and the crank

The active set rotates. The contract keeps at most `target_active` nodes active
(21 at launch), and every `churn_interval_blocks` (14,400, about a day) a churn
moves to standby the members that are not ready, the oldest member and, when
stronger nodes are waiting, the lowest-stake member, and fills the free slots
from the ready nodes on standby, strongest first. A registered node with at
least the minimum stake that is not in the active set is on standby. At launch,
with a few invited operators, every node is active, and the rotation starts once
more nodes are ready than there are slots. The rules are in `docs/relayer-nodes.md`
of the contract, under "Churn".

**Standby.** A node on standby starts and stays up. It sends heartbeats, and it
relays, attests, quotes and votes for no one: the contract refuses a non-active
node's relays, attestations and votes. So these routes answer `503` with
`code: NODE_STANDBY`, a short message and no `Retry-After`, before the node
screens, reads, records or signs anything: `POST /relay` and `/relay-bundle`,
`POST /deposit-attestation`, `POST /own-funds-attestation`,
`POST /own-funds-quote` and `GET /shieldable`. A request that is not a request is
still `400`, and `GET /node` and `GET /relayer` go on answering (the signers are
`linked`, not `active`). The node reads its state every 15 s and serves as soon
as the chain shows it active, with no restart; it logs a fixed line when it goes
to standby and when it leaves it. It does not send the reject votes or the
admission crank while it waits. On standby the node earns nothing, can unbond at
any time with the normal unbonding and stays slashable.

**Heartbeats keep the node ready.** A node is ready when its last relay or
heartbeat is within the contract's `ready_window_blocks` (4,800 at launch) at the
height the churn judges, which is the churn's due height. Only a ready node keeps
its slot at a churn, and only a ready node on standby can take one. The churn
fills its slots from the candidates of that churn: nodes on standby whose last
heartbeat is inside the last window before its due height (or after it, before the
churn runs). So the service sends a heartbeat at most half a ready window after
the node's last activity, 2,400 blocks at launch, read from `churn_status` and
never fixed in the software, so that a window the DAO changes is followed. The
configured `REDACTED_NODE_HEARTBEAT_BLOCKS` and half the emergency-exit window
stay as ceilings. It also makes sure one lands inside the last ready window before
each churn's due height: at the first check inside that window, if the last
activity is older than it. The job checks every `REDACTED_NODE_HEARTBEAT_CHECK_MS`
(15 minutes, 150 blocks), so a heartbeat goes out within 150 blocks of becoming due. With
this cadence a node has about 2,200 blocks (more than three and a half hours) of room: when
heartbeats stop (no linked signer, screening unavailable, a signer without a
balance), a churn moves an active node to standby as `not_ready`, and a node on
standby cannot take a slot, until one lands again. The service logs a fixed line,
at most once an hour, while the chain says the node is not ready. A heartbeat of a
node on standby is no presence in the reward epoch and does not keep the emergency
exit closed; it keeps the node ready and away from idle eviction (201,600 blocks).

**The crank.** Anyone may send `{"node":{"churn":{}}}` once `churn_status` shows
the churn due (`due`, from `next_churn_height` on), and the node does it, from one
of its linked signer accounts in turn, active or on standby alike (a node on
standby is the one that takes a slot, so the rotation never waits for anyone else).
It looks every 30 s, with jitter and a random first look; when the churn is due it
waits a random 0 to 30 s, reads the status again and sends only if the churn is
still due, so nodes rarely send in the same block. The release's submission gate
lets exactly this message through, as it does the heartbeat: alone, with no funds,
at the zero fee, for the K-mode signers only (never for the operator's vote-only
signer). The contract's "the churn runs once per interval" is a normal answer, and
so is a crank that lost a same-block race to another node's and failed on chain
(the status then shows the churn done); any other failure backs off (30 s,
doubling to 15 min, one log line an hour). A contract without churn is asked again
every ten minutes only. There is no setting that switches the crank off. Counters
`node.churn.crank.<outcome>` (`churned`, `not_due`, `nothing_due`, `not_serving`,
`unsupported`, `backoff`, `busy`, `failed`) and `node.churn.crank.lost_race`; gauges
`node.churn.last_crank_due_height`, `node.churn.crank_backoff_s`,
`node.churn.crank_in_flight`, `node.active`, `node.standby`, `node.ready`,
`node.churn.next_height` and `node.churn.due`; counters `node.heartbeat.sent_for_churn`
and `node.churn.event_unreadable`.

**What status shows.** `redacted-node status` and `GET /node` show where the node
stands: its `state` (`active` or `standby`), whether it is `ready`, `active_since`
(the height it last joined the set), the next churn's due height and whether it is
due, the ready window, and the last move with its reason when the node could read
it. The last move comes from the latest `churn` event of the contract (one block's
results, read once per churn, never inside a state reading): `went to standby`
with the reason `not_ready`, `under_stake`, `oldest`, `lowest_stake` or
`over_target`, or `joined the active set`. A block that cannot be read costs the
last move and nothing else. `redacted-node register` and `redacted-node heartbeat`
also print where the transaction left the node (the contract's `state`: active,
on standby, or below the minimum stake). `redacted-node status` exits 0 for an active node and
for one on standby, and 3 for anything else (no record, below the minimum stake,
unbonding, removed). `GET /node` has `status: "standby"` for a registered node with
the minimum stake outside the active set, and a `churn` object (`state`, `ready`,
`active_since`, `next_churn_height`, `due`, `ready_window_blocks`, `last_move`,
`crank.last_crank`) for a node that is active or on standby.

## 6. Screening

Screening sits behind one provider interface (`src/v2/screening/provider.ts`).
The provider is Ozone (redactedLabs/OZONE, rebuilt as `ozone-next`). As
packaged, a local, signature-verified, versioned snapshot answers alone while
it is fresh: no screened address (depositor, withdrawal recipient, Spending
account) leaves the node. Ozone's live API is asked only when the snapshot is
stale or missing; an empty `REDACTED_SCREENING_OZONE_URL` never asks it. With
`REDACTED_SCREENING_OZONE_SECOND_OPINION=true` (off in the template; read "What
Ozone sees" below before switching it on) every address is checked against
Ozone's live API as well, and only answers signed by Ozone's pinned response
keys for exactly the node's question count (`REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS`
is then required); the snapshot is then the backup. The fallback rules are the
same either way: a snapshot flag is final without asking; when the online API
gives no valid answer, the snapshot's own verdict stands while it is younger
than `REDACTED_SCREENING_SNAPSHOT_MAX_AGE_MS`, and the degraded rules below
apply after that (an exit goes on past it, rule 8). The
snapshot client is Ozone's own
(`src/v2/screening/ozone-client`, vendored from ozone-next's
`packages/ozone-client` by `scripts/vendor-ozone-client.mjs`, each file naming
the SHA-256 of its upstream source; see ozone-next's `INTEGRATION.md`): it
verifies each manifest's Ed25519 signature against the pinned keys, the
payload's size and SHA-256, refuses older versions (rollback) and a second
payload for one version (equivocation), tries mirrors in order, and keeps the
last verified snapshot in `REDACTED_SCREENING_STATE_DIR/ozone-snapshot`, so a restart
during an Ozone outage still screens with it, at its original age however old
it is. Flags use
Ozone's default policy (risk `high` and above); delisted entries never flag.
Chains Ozone's client cannot validate (ADA, DOT, SUI, TAO, …) and addresses
that are invalid for their chain are unscreenable. To run on the online API
alone until Ozone publishes snapshots, remove both snapshot settings.

**What Ozone sees.** An online check is one HTTPS request per address and
chain, `GET <REDACTED_SCREENING_OZONE_URL>?address=<address>&chain=<CHAIN>`,
sent from this host, with the API key as the `authorization` header when
`ozone-api.key` is set. So the one central Ozone instance learns which
addresses this node screens and when, from the node's network address. With
the second opinion on that is every depositor of a deposit this node attests,
the recipient of every withdrawal and every other destination of a relay, every
Spending sub-wallet a relay or a shield names, and every funding source of a
shield, each with the time of the request and before the action reaches the
chain. It does not see the user's own network address (the node asks, not the
user), an amount, a commitment, a nullifier or a proof. Everything it sees is
public on the chain afterwards; what an online check adds is one party that
sees the questions of every node that asks it, and sees them early (ozone-next
keeps nothing about a request: that is its promise, not something this
software can check). With the template's default nothing is sent about an
address of a user while the snapshot is fresh: the snapshot is fetched without
any screened address (a manifest and a payload every node gets alike), the same
key's other encodings are looked up in it, and the health probe (section 5) asks
about the operator's own address only. A stale or missing snapshot (an outage of
Ozone's snapshot mirrors, a first start) does send what is screened then, to the
live API, as long as `REDACTED_SCREENING_OZONE_URL` is set; empty it, and the
node never sends an address to Ozone: it has the snapshot alone, and the
degraded rules and rule 8 below apply as soon as it is stale. Switch the second
opinion on only when you accept that instance seeing all of it.

**Policy** (decided for the launch, `src/v2/screening/screener.ts`):

1. Flagged, by the snapshot or online: refused (`403 SCREENING_REFUSED`,
   `kind: flagged`). Every address of a request is judged on its own: a flag
   Ozone returned is refused, recorded and remembered even when another
   address of the same request got no answer. Ozone cannot screen the
   address, or its chain is not in `REDACTED_SCREENING_CHAINS`: refused (`kind:
   unscreenable`), for example the Layer-1 address of a `secure-:` exit on
   an unscreened chain.
2. Clean online, or clean in a snapshot younger than
   `REDACTED_SCREENING_SNAPSHOT_MAX_AGE_MS`: allowed. With the live API as the
   primary basis (the second opinion, when switched on), a clean verdict from that
   fresh snapshot because the live API gave no valid answer is the backup at
   work, a **fallback** (recorded as `snapshot_fallback`): a relay or a funding
   source may use it while the snapshot is that fresh, a deposit attestation on
   it is marked like a degraded one (rule 6), and strict refuses it (rule 5;
   an exit is no such case, rule 8). Such a verdict is never reused from the
   10-minute cache: the live API is asked again.
3. Degraded: the online API gives no answer (timeout, network, 5xx, 429,
   garbage) and the last verified snapshot is older than that limit. As node
   duty 1 of the K contract's node rules requires, only a deposit attestation
   may rest on a degraded basis (and it is marked, rule 6); relays that are
   no exit (rule 8), shields and their funding sources, `GET /shieldable` and
   own-funds attestations are refused (`503`, `kind: screening_unavailable`,
   nothing signed). For the attestation, not
   strict: a clean snapshot verdict is allowed unless Ozone flagged the address
   online within the last 24 h, and never past the degraded maximum (7 days).
   Verdicts are remembered (and restored after a restart) under Ozone's
   canonical key, so a flag covers the same key holder on every chain code
   that reads it the same way: one EVM address on ETH, BSC, BASE, AVAX and
   POL. Strict: refused as well. A degraded node still serves actions that
   screen no address (`merge_reserve_notes`, `create_subwallet`), and exits
   (rule 8), so it keeps sending heartbeats; with every Ozone source down past
   7 days it serves nothing screened but exits, and stops sending them.
4. No snapshot and no online answer: a recent online flag (24 h) refuses
   anything; a recent clean verdict serves a deposit attestation only (marked),
   never in strict mode; everything else is `503`, an exit excepted (rule 8:
   with no list at all there is nothing to screen against).
5. The strict switch is `REDACTED_SCREENING_STRICT` or, on the node-network contract
   (k-network), node mimir `strict_screening` (re-read every 15 s, from
   `REDACTED_RPC` and from an independent read failover: if they disagree, or a
   configured failover does not answer, strict applies; counted as
   `node.state.strict_disagree` / `…_unconfirmed` and logged on a change). Strict
   refuses every fallback: degraded screening, and any verdict resting on the
   snapshot because the live API gave none. A strict node whose live API is not
   answering therefore screens nothing new: it publishes `"mode":"unavailable"`
   and sends no heartbeat until the live API answers again. Exits are the
   exception (rule 8): a node-mimir vote is no switch for a withdrawal.
6. A deposit attestation made on a degraded basis is marked: on the
   node-network contract the node signs the same fields under the domain
   `redacted-deposit-attestation-degraded-v1` and answers `"degraded": true`
   (the contract refuses it while `strict_screening` is on; the service checks
   the contract's degraded digest at startup). The K-launch contract has no
   such mark, so there a degraded screening signs no attestation (`503`,
   `kind: screening_unavailable`: the UI asks a node with a fresh snapshot).
   Relays that are no exit never use degraded screening (rule 3). A source is never screened on
   a degraded basis either (node duty 1), so a degraded attestation keeps the
   rules it had: the source check of a direct deposit is not run on it
   (`attestation.source_check.skipped_degraded`).
7. Every screening is bounded (10 s for all targets of a request) and a
   timeout is "unavailable", never a pass. The earlier Ozone client failed open
   and had no timeout; the V1 code that used it was removed from this tree.
8. **Exits are never blocked by the age of the screening basis.** The
   published promise is that withdrawals are always open and that no vote or
   switch applies to them, so an Ozone outage must not close them. (Before
   this rule a snapshot older than 24 h made them `503` while the live API was
   down, and past 7 days the node served nothing screened: about 14 days
   until the contract's emergency exit opened.) An exit is a relay made only
   of `withdraw` and `call_subwallet` messages: the two actions the contract's
   emergency exit opens to anyone, because positions are closed and value is
   moved out through a call of a Spending account (the return of value to its
   sender, below, is one). Funding a Spending account (`transfer_to_subwallet`,
   alone or in a bundle with a call), a shield, a merge and an account
   creation are no exits and keep rules 1 to 7. An exit is screened on **the
   last verified snapshot, however old it is** (its signature was checked when
   it was loaded, and the cache that survives a restart keeps it at any age):
   an address on it is refused (`403`, `kind: flagged`: the node's policy
   stays), every other passes, also past the 24 hours of rule 2 and the 7 days
   of rule 3, and under strict screening (rule 5). The same key's other
   encodings are looked up in that snapshot too, with no online call. Ozone's
   live API still decides first when it answers, and a flag it returned within
   the recent window (`REDACTED_SCREENING_RECENT_TTL_MS`, 24 h) refuses in
   every case. If no verified snapshot is usable (none was ever loaded, or its
   date is more than five minutes ahead of this host's clock, which counts as
   none, as it always did: fix the clock) and the live API gives no answer
   there is no list to screen against: screening applies where a list exists,
   and the exit goes on. Unchanged: an address this node cannot
   screen (a chain outside `REDACTED_SCREENING_CHAINS`, one the snapshot does
   not cover, one Ozone cannot read) is refused (`unscreenable`); a decision
   that cannot be recorded is not used (a full screening record refuses,
   section 7); and a failure of the provider that is no "no list" is `503`
   too. What an exit rested on is never hidden: the screening record says
   `exit_stale_snapshot` (with the snapshot's version and age) or
   `exit_no_snapshot`; the journal gets a fixed-text warning (`Exits are
   screened on a stale Ozone snapshot ...` or `Exits are screened on no Ozone
   list ...`, at most once an hour each); the counters
   `screening.exit.stale_snapshot` and `screening.exit.no_snapshot` count
   them, and the gauge `screening.exits_on_stale_basis` is 1 meanwhile (alert
   on it: the snapshot should have been refreshed long ago); and `GET /node`
   shows `screening.snapshot.stale` and `screening.exits` (`screened_on`:
   `live_api`, `fresh_snapshot`, `stale_snapshot` or `nothing`, and
   `require_fresh`). Heartbeats follow `mode` as before: an unavailable node
   stops them while it still relays exits (a relay counts as activity).
   `REDACTED_EXITS_REQUIRE_FRESH_SCREENING=true` switches the rule off for an
   operator who wants that: an exit then follows rules 1 to 7 like every
   relay, and that node does not keep the promise.

The earlier separate local OFAC list is replaced by the Ozone snapshot, which
carries Ozone's aggregated sources (OFAC SDN, EU, Tether, hacks and more).

**What is screened** (node duty 2, launch kit R4): the depositor before an
attestation, together with the same key's addresses on the other chains this
node screens (a 20-byte account is the key's hash160 or EVM address: its ETH
and TRON addresses, BTC and LTC P2WPKH and P2PKH, DOGE P2PKH, BCH cashaddr,
Cosmos Hub, XRP Ledger, Zcash t1, and BNB Beacon only where
`REDACTED_SCREENING_CHAINS` has BNB); a flag on any of them refuses the depositor
(`403 DEPOSITOR_REFUSED`), and one on a chain the snapshot does not cover is
skipped rather than refusing every deposit, and, on a full (not degraded)
screening, the sources that funded the deposit's amount (below, "The source
check of a direct deposit"); the `withdraw` recipient; the sub-wallet before
`transfer_to_subwallet`; the sub-wallet and every source of its funds before
`shield_from_subwallet` and the automatic return (below); for `call_subwallet` every
`bank_send.to_address`, every `wasm_execute.contract_addr`, every address inside
its message in any format (bech32, EVM hex, Sui, segwit, cashaddr, Base58Check,
XRP, SS58, Monero, Solana), searched through nested JSON (as text or base64),
base64 text, lists, URLs and map keys (a token's own
contract inside its denomination only names the coin; binary payloads, unreadable JSON,
address-like strings no format explains, and THORNode memos other than the
forms below, such as `x:` and `r:`, are refused), and every
destination of a `thorchain_deposit` memo in each form K accepts: swaps with
full asset ids or THORNode's short codes (`=:e:0x…`, `=:b:bc1…`, `=:r:thor1…`),
refund addresses, affiliates other than the reviewed `rj`, LP pairing
addresses (an add to a Layer-1 pool must name one: without it THORNode would
complete a position anyone staged for the sub-wallet and later pay its asset
side to an address nobody screened) and the Layer-1 address of `secure-:`. Every destination must be an
address of its chain (checksums verified where a THORName could have the same
shape), refunds must be THORChain accounts, and THORNames are refused as
destinations, refunds and affiliates (except the reviewed `rj`): a name's
owner can point it somewhere else between screening and execution, so
screening what it resolves to today proves nothing. A `generic` product's
contract address is its only target. Any other memo type, or a swap with an
aggregator suffix, is refused as unscreenable.

**The same key under other encodings** (`twins.ts`). One 20-byte key hash is
an account or address on several chains: a secp256k1 key's hash160 is its
THORChain and Cosmos Hub account, its BTC and LTC P2WPKH and P2PKH, DOGE P2PKH,
BCH cashaddr, XRP Ledger account and Zcash t1 address; an Ethereum-style key's
address is its EVM and TRON address and, since THORNode accepts ethsecp256k1
accounts, its THORChain account. Ozone lists a key under the encodings its
sources name. So every address a relay pays or names (the `withdraw`
recipient, bank-send recipients, memo destinations, refunds, affiliates,
Layer-1 exits, addresses inside contract messages) and every funding source of
a shield is also looked up under the key's other encodings on the chains this
node screens: a flag on any of them refuses the relay (`403`, `kind:
flagged`) or holds the source's credits back as `flagged_source`. Script
hashes (P2SH, P2WSH, taproot, t3) and 32-byte accounts have no such encodings.
These lookups (about a dozen per address) use the fresh verified local snapshot
and the flags Ozone returned online within the recent window: no online call,
and no record line unless one is flagged (the flag is recorded like any
decision; the address's own line and its snapshot version are the evidence for
a clean one). Without a fresh snapshot they are screened like any address
(online, recorded); an exit's (rule 8) use the snapshot at any age. The
depositor's encodings (above) are screened like any address.

**Funding sources of a shield** (`src/v2/screening/fundingSources.ts`,
`holdBack.ts`). Anyone can pay a sub-wallet, and shielding moves its coins into
the Reserve. The node traces where every coin of the sub-wallet came from and,
instead of refusing the whole shield because one credit came from a bad source
(which let anyone block a victim's shields with dust), holds back what came
from flagged or unattributable sources: a shield may move at most

    shieldable = balance - held back        (per denomination)

The held-back part stays in the sub-wallet: usable publicly (a transfer out),
never shielded. This is haircut accounting.

Tracing (every credit is attributed, or the reading fails):

- Credits inside transactions (`tx_search` on `transfer.recipient`): the sender
  and every account that signed the same message and put value into it (the
  funds attached to its call) are the credit's sources. Not sources: a signer
  that put nothing in (the relayer of the sub-wallet's own call, a keeper that
  runs its DCA strategy, co-signers), and accounts whose payments an authz
  `MsgExec` bundled into the message (anyone can run such a payout, and would
  otherwise taint it or crowd the screening budget). A module paying inside a
  user's message (a token a contract mints through `denom`, a reserve paying
  out) is a product paying; the contracts that ran in the message are not its
  sources (in a message someone else runs, anyone could add one). A sender
  that is another sub-wallet (`is_subwallet`) is traced through its own
  history, as are sub-wallets that paid into the message in which a contract
  paid. The proxy (Reserve payouts) and the sub-wallet itself are not
  sources.
- Debits outside transactions (`block_search` on `transfer.sender` and
  `block_results`): THORChain's swap queue takes a secured asset (`btc-btc`)
  for a swap in EndBlock, not in the deposit transaction, possibly over many
  blocks (streaming and limit swaps). Those debits are read from the blocks'
  own events and placed after the block's transactions, before its payouts: a
  swap of held-back secured value is a conversion like any other. (Unread,
  such a debit cancelled an EndBlock credit, which laundered a flagged swap
  output, or broke the balance for good: review.)
- Credits THORChain pays (module accounts such as Asgard, protocol messages,
  and end-block payouts such as swap outputs, read from the blocks' own events
  like end-block debits) are attributed from THORNode's own records in the
  same events, never from Midgard (audit): the `outbound` to the sub-wallet
  names the inbound transaction (`in_tx_id`), and that inbound's own record
  (`swap`, `refund`, `withdraw` and the like) names its sender and chain (a
  Bitcoin address that swapped into the sub-wallet is a Bitcoin address); a
  `secured_asset_deposit` names its Layer-1 sender. Each payout is credited
  where THORChain paid it. A credit with no such record, paid inside a
  message in which THORNode minted a secured asset for a Layer-1 sender whose
  account paid the credit's payer there (an `x:` exec memo: THORNode runs the
  called contract as the sender's mapped account, funded with the minted
  asset), is that sender's, screened on its own chain from the index rather
  than left to Midgard; two such senders name nobody, and so does a payout the
  minted asset did not fund (inbounds batched into one observation). A sender
  that is a module account (the affiliate collector's preferred-asset swaps),
  no readable address of its chain, or a credit without such a record names
  nobody (`unattributed_source`).
- Completeness at one height: the tracing RPC's transaction index and index of
  blocks' own events must contain the sub-wallet's creation and reach the
  reading height (the block's own transaction count equals the index's), and
  the balance must equal indexed credits minus indexed debits (transactions
  and blocks). What arrived outside every indexed event (summed over the whole
  history) is a credit that names nobody (`unattributed_source`), placed at the
  end of the reading, the latest it can have arrived (dust of it, at most
  `REDACTED_SCREENING_DUST_MAX_CREDIT`, at the start instead: ignored anyway, it must
  not count as spent before it arrived); it does not refuse the shield,
  because anyone who can make THORChain pay a sub-wallet unrecorded could
  otherwise block it. Less than the indexes show: they miss debits,
  unavailable (`503`). Every transaction Midgard lists for the sub-wallet
  (bank sends and contract calls that moved its coins) must be in the index,
  with its hash and, for a send, its sender; otherwise unavailable.
- Swaps of a secured asset may still take it in EndBlock without any new
  action of the sub-wallet: a swap Midgard lists with the sub-wallet among
  its senders runs until the chain shows it ended (a payout, a scheduled
  Layer-1 payout, a refund or a streaming swap's end naming its inbound),
  whatever Midgard says of it, unless it started longer ago than THORChain's
  longest streaming swap (two days' blocks). Its input is not shieldable
  until then (`swap_in_progress`, taken from the clean part, as the swap
  queue's debit will be). Without Midgard no secured asset is shieldable. The
  next reading looks back to the oldest swap still running.
- Sub-wallets that paid a traced one are traced too, the largest payment
  first (the largest single coin amount, compared as raw numbers across
  denominations), up to `REDACTED_SCREENING_FUNDING_MAX_SUBWALLETS` (16) traced and
  twice that many attempts. One beyond that, or one whose own history cannot
  be read for any reason of its own (too long, not reconciling, reads that
  fail or time out), is not traced, and what it paid is held back
  (`unfollowed_subwallet`); an unreadable one is not tried again for 10
  minutes. Anyone can make a sub-wallet of theirs unreadable and pay a victim
  from it, so its failure must not fail the victim's reading (review). Only
  Midgard out of sync (everyone's state) makes the reading wait. The shielded
  sub-wallet's own history is never refused for its length (the owner's
  decision: resume, don't fail; hold back, don't block): a history longer
  than one reading is read over several (below), and what cannot be
  attributed within the bounds is held back. What still refuses its shields
  (`403 unscreenable`, `reason: history_too_long`): more than 1,000
  denominations in its balance (or in one withheld transaction), its own
  debits and Reserve payouts alone beyond the retained bound, and one
  transaction whose own answer is beyond the tracing RPC's cap when it is the
  first of its query (section 11).
- Reading cost (audit: every bound was a count, so an attacker-shaped history
  could hold a reading's memory and the event loop without limit). One
  reading, all its sub-wallets together, parses at most 1,000,000 events and
  128 MiB of their text; one transaction may hold at most 1,000 messages and
  5,000 transfers, one block at most 100,000 events of its own; and every
  answer of the tracing RPC is at most 32 MiB, of Midgard 4 MB, checked while
  it streams in. None of these refuses a history any more (they made that
  cheap: a few hundred event-heavy transactions, or one beyond the caps):
  - Resumable readings. A reading reads a sub-wallet's history in chain order,
    one transaction or block at a time. At its budget, or after
    `REDACTED_SCREENING_FUNDING_MAX_TRANSACTIONS` transactions of one query or
    `…_MAX_ACTIONS` blocks, it stops where it got to, keeps that as the
    sub-wallet's checkpoint (complete up to a position, not yet reconciled)
    and answers `503` with `kind: reading_in_progress` and `Retry-After: 5`
    (`GET /shieldable`: `SHIELDABLE_UNAVAILABLE`; a shield relay:
    `RELAY_PREFLIGHT_UNAVAILABLE`); the next reading continues from there, so
    every reading makes progress. This is no failure and never remembered
    (`screening.funding_sources.in_progress`).
  - Hold-back of oversized transactions. A transaction beyond the message or
    transfer caps (or alone beyond a whole reading's budget), or a block
    beyond its caps, is never parsed into scopes: what it paid the sub-wallet
    is summed per denomination as it is read and withheld, held back as
    `unattributed_source` at the end of the reading (whoever sent it); what
    the sub-wallet paid in it (only its own action can) counts as a
    conversion into THORChain. The reading goes on.
  - Answers. A page of transactions larger than the answer cap is read again
    in smaller pages (100, 50, 25, 5, 1); a transaction or block whose own
    answer is beyond the cap is never received, and what it moved shows in
    the balance reconciliation as value nothing explains (held back).
  - Bounded retained state. A sub-wallet's checkpoint keeps at most 100,000
    entries (transfers, scope entries, one per withheld transaction). Beyond
    that its credits from anyone but the proxy are compacted into the
    withheld total (per denomination all but the 1,024 largest first, then
    fewer), down to half of it; the proxy's own payouts (the owner's Reserve
    funding) and every debit stay. A flood can therefore not grow the
    checkpoint without bound, and the owner's own funding stays shieldable.
  - Midgard's bound (`…_MAX_ACTIONS` actions or 160 pages, newest first)
    holds back instead of refusing: every credit of anyone but the proxy
    below the last action it examined (and above the checkpoint) is withheld,
    and every secured asset is held back as a swap that may still run
    (`swap_in_progress`, until the flood is older than two days' blocks or
    examined in full).
  All readings in flight together hold at most 2,000,000 events and 256 MiB,
  whatever `REDACTED_SCREENING_FUNDING_MAX_READINGS` allows: a reading that would go
  beyond is `503` at once (`….busy`, retry; never a history too long, never
  remembered; what it read so far is kept) and gives its share back, so the
  others finish. Pages are handled as they arrive: of a transaction only
  the sub-wallet's own transfers and the scopes of their messages are kept,
  and of a block's own events (read in two passes, BeginBlock and EndBlock
  split in one) only the sub-wallet's transfers, THORNode's payout records for
  it and the contracts that ran for its counterparts. Evaluation is linear
  (each transaction's scopes are prepared once, every address string decoded
  once per reading) and gives the event loop a turn every 256 items, so a long
  reading never stalls relays, attestations or heartbeats. A followed
  sub-wallet that would exceed the reading's budget is not traced in this
  reading (held back as `unfollowed_subwallet`), keeps what was read of it,
  and is not marked unreadable for other readings. A failed full reading of
  the shielded sub-wallet (a real error: a read that failed, an index that
  cannot prove the history, a history too long) is remembered with its
  height: the same answer, without reading again, for a minute (ten minutes
  when its history is too long or unexplained, since it only grows). A
  reading in progress is not a failure and is never remembered.
- An answer that an address is no sub-wallet (`is_subwallet`, the contract's
  creator) counts for one reading only: one unproven answer never makes an
  address "no sub-wallet" for good (audit; a positive answer is kept, since
  registration is permanent). An address without a contract yet (a
  sub-wallet's address is predictable), or one the proxy created, is paid like
  a sub-wallet the reading does not trace, and a
  payment to one counts like a payment to a sub-wallet the reading does not
  trace (clean value first): it can still become a sub-wallet, and that
  sub-wallet's reading then counts the same transfer as a move (review: paid
  first as a public payment, it freed the held-back value it left behind).
- Readings are two blocks behind the tip, and the index must reach them.
  Each sub-wallet's verified history is a checkpoint in memory (bounded, by
  the transfers and scope entries it keeps together): the
  next reading, of that sub-wallet or of one it paid, reads the newer blocks
  and again the checkpoint's last 100 blocks, which must be exactly what the
  checkpoint holds; any difference (an index that lagged or had a gap when the
  checkpoint was read) reads the history in full. After a restart the first
  reading is a full one.

Accounting (`holdBack.ts`, a replay of the traced history in chain order):

1. Per denomination, the `REDACTED_SCREENING_FUNDING_MAX_SOURCES` (128) largest
   credits are screened, every address each names (at most 4,096 addresses per
   shield, rank by rank across denominations); a credit naming more than 8
   addresses is not screened at all. A credit is clean only when every source
   behind it was screened clean (screened for this credit or another); one
   with an unscreened source is held back (`too_many_sources`). The budget
   counts credits, not addresses: pushing a real credit out of screening takes
   128 larger credits, each a gift to the victim, not one credit with many
   co-signers or payers (review). A flood of small credits cannot push out a
   real one, and one coin's credits do not compete with another's.
2. A credit is clean or held back under its most severe reason:
   `flagged_source` > `converted_held_back` > `unscreenable_source` >
   `unattributed_source` > `too_many_sources` > `unfollowed_subwallet`. The
   one split: of a product's payment covered by rule 5, the converted share
   is `converted_held_back` and the rest keeps its own reason (a flagged
   source still holds back all of it).
3. Dust: an unattributable credit (one of the last four reasons) of at most
   `REDACTED_SCREENING_DUST_MAX_CREDIT` base units (1,000) is ignored while the
   sub-wallet's ignored total in that denomination and window of
   `REDACTED_SCREENING_DUST_WINDOW_BLOCKS` (14,400, about a day; windows are
   `height / 14,400`, so a restart cannot reset them) stays within
   `REDACTED_SCREENING_DUST_MAX_PER_WINDOW` (10,000); beyond that it counts in full.
   Credits known to be flagged are never ignored, whatever their size, and
   neither is the converted share of a product's payment (rule 5). A credit
   whose sources were not screened is not known to be flagged: dust of it is
   ignored like other unattributable dust.
4. Debits use clean value first: transfers to another sub-wallet, shields,
   THORChain deposits (any module account) and the funds of contract calls (a
   contract that ran in the same message) leave held-back value where it is.
   Payments out of the private system use held-back value first: a bank send
   to an account, a relayer fee, an existing contract of someone other than the
   proxy paid without running (the protocol fee to the fee collector) and the node's share of a call's protocol fee
   paid to the proxy (recognised by the proxy's `call_subwallet` response; any
   other payment to the proxy counts as a shield). Spending held-back value
   publicly is what it is for. A transfer to another traced sub-wallet carries
   exactly the held-back value it took, with its reason, so moving value
   between the owner's sub-wallets neither frees nor multiplies it (cycles
   included).
5. A THORChain deposit or a contract call that takes held-back value (it spent
   more than the clean part) converts it. The sub-wallet's conversion share is
   the largest proportion of held-back value one of its deposits or calls
   took (held-back value taken / amount spent). From then on that share of
   everything a product pays it (any contract; a token a contract mints to it
   through `denom`, whose transfer names only the module; any other module
   paying it inside a user's transaction; a THORChain swap a contract makes
   for it; THORChain payouts of its own actions) and of everything paid
   through it (a contract paying another sub-wallet in a message it paid
   into, its THORChain action paying another sub-wallet) is held back
   (`converted_held_back`, rounded up to the base unit). A proportion
   compares across denominations without prices: swapping 100 held-back RUNE
   with 900 clean holds back a tenth of the output, whatever coin it is;
   diluting with more clean value holds back less of more, the same value;
   the largest share stays, so a later clean conversion dilutes nothing. It
   also keeps griefing proportional: when a verdict or a budget change makes
   a little of what the sub-wallet already swapped held back (rule 6), only
   that proportion of later proceeds is (a later-flagged credit of 1 RUNE in
   a swap of 10,000 holds back 0.01 %), not all of them. A UI that leaves
   held-back value alone triggers none of this, except through such a later
   change.
6. The result depends on the chain at the reading height and the current
   verdicts only: a checkpointed reading, a full one and one after a restart
   agree, and a verdict that changes applies to the whole history at the next
   reading. A past shield that took value held back now (the verdict changed
   since) is history: counted (`screening.funding_sources.historic_deficit`).

Before relaying a shield (in the preflight and again in the signer queue):

- The shield's Merkle root must be known at the reading height (the proxy's
  `is_known_root` at that height). The control note the shield spends is in
  that root, so the sub-wallet's previous action (which created it) is in the
  reading; every action of a sub-wallet spends its one current control note,
  so no other action can land between the reading and the shield without the
  shield failing. Otherwise `503` with `Retry-After: 10` (the reading is two
  blocks behind the tip). The one debit that needs no new action, the swap
  queue taking a secured asset for a swap still running, is reserved
  (`swap_in_progress`, above).
- An amount above the traced balance moves funds that arrived after the
  reading: `503`, `Retry-After: 10`.
- An amount above the shieldable amount: `403 SCREENING_REFUSED`, `kind:
  held_back`, with the shieldable amount and why the rest is held back
  (section 8). Nothing is signed; a new proof for at most `shieldable` passes.

Tested attacks (`holdBack.test.ts`, `fundingSources.test.ts`,
`targets.test.ts`): flagged dust (held back exactly, never ignored, whatever the
dust settings) and a flagged payer; dust from more addresses than the budget,
a flood of small credits against one real one, larger ones (which cost the
attacker more than they hold back), and one credit naming 128 co-signers or
payers; a flagged keeper or co-signer running the sub-wallet's own payout,
also inside an authz `MsgExec` bundling nine payers, and a sub-wallet that
converted held-back value running it;
one swap from ADA/DOT/SUI/TAO, or a payout that names nobody; splitting
unattributable value into dust (per credit, per window, per denomination) and
flagged value into single base units; every order of credits, spends and
shields, also within one block; moving held-back value between sub-wallets,
split, partial and in cycles; swapping or converting it through THORChain, a
module that accepts sends or pays inside a transaction, a contract, another
sub-wallet's message or several products, in part or in full, diluted with
clean value, and into a vault's shares minted through `denom` or a contract's
own THORChain swap; a swap of a flagged secured asset (debited in EndBlock),
a secured asset from the Reserve swapped in EndBlock, and a secured-asset swap
still running at the shield; a later flag or budget change reaching value
already swapped (proportional, not all later proceeds); unexplained dust spent
before the reading's end; a call's fees; a shield proved before the
sub-wallet's previous action was read; payouts credited where THORChain paid
them, a Midgard that relabels a payout's sender, moves its height, lists
phantom payouts or reports a running swap as ended, THORChain paying without a
record naming the inbound, and a payout long after its inbound; an index that
lags at the reading height or missed history in a checkpoint's last blocks, and
one that lacks or relabels a transaction Midgard lists; a
sub-wallet that paid the victim and cannot be read (failing, slow, too long);
Midgard paging without end; restarts, checkpoints (of the shielded and of
followed sub-wallets) and verdicts that change; histories shaped to exhaust a
reading (events per transaction and per block, oversized answers, a failed
reading asked for again at once, linear growth measured); and, documented as accepted,
value changing hands inside a product.

In index mode `own` this needs your own THORNode as the tracing RPC (`REDACTED_SCREENING_TX_SEARCH_RPC`,
required with `own`, never `REDACTED_RPC` by default; the two other modes are described under "Index modes" below): its transaction index and index
of blocks' own events (`block_search`, `block_results`) cover every sub-wallet
from its creation (`indexer = "kv"`, all events indexed, never pruned; public
RPCs often are not), with state at recent heights for the balance and root
queries; and your own Midgard in sync. Both must be on this host or on a host
you name in `REDACTED_SCREENING_OPERATOR_HOSTS`: their answers carry no proofs, so a
third party behind either could make flagged value shieldable. The metrics count why shields could not be screened or
were limited: `screening.funding_sources.index_incomplete` (fix the RPC),
`….midgard_behind`, `….read` (a failed read), `….too_many`,
`….not_subwallet`, `….newer_funds`, `….newer_action` (the root came after the
reading), `….held_back` (a shield above the shieldable amount) and
`….historic_deficit`. Your Midgard and tracing RPC also learn which
sub-wallet is being shielded, and when; they are yours.

Screening runs in the preflight pool and again in the signer queue, next to
the fee checks; verdicts are reused for 10 minutes, so the second run is local
(an exit's verdict on a stale snapshot or on no list, rule 8, is decided again).

### What nodes screen and what they don't

- **Screened: the ways into and out of Private Mode.** The depositor of every
  attested deposit (and the same key's addresses on other chains, above); every credit a sub-wallet received from outside the private
  system before it is shielded (its sender and whoever signed the message that
  paid it and put value into it, above);
  and every public destination of an action (`withdraw` recipients, bank-send
  recipients, contracts called and the addresses inside their messages, memo
  destinations, refunds, affiliates, Layer-1 exits).
- **Not screened: counterparties inside contracts.** Whoever trades against a
  sub-wallet in a THORChain pool, fills its FIN order or otherwise supplies the
  value a product pays out. A product's proceeds are attributed to the product
  contract and to whoever signed the message in which it pays and put value
  into it, exactly like the output of a THORChain AMM swap is the sub-wallet's
  own: they are held back only when the product or those payers are flagged
  or unscreenable, or, for its share, when the sub-wallet converted held-back
  value (rule 5 above). Whoever only runs the payout (the relayer of the
  sub-wallet's own call, a keeper running its strategy) is not a source; a
  flagged one that also attaches funds to that call (where the product
  accepts them) is. Example: a FIN resting order filled by a flagged account
  pays the sub-wallet when it withdraws; that credit names FIN: not flagged,
  not blocking.
- **Why.** Screening applies where value enters or leaves Private Mode, as
  it does for AMM swaps, whose counterparty is a pool anyone trades with. A
  counterparty inside a product is not visible (FIN's events name none, a pool
  mixes everyone's liquidity), so a node cannot trace it; and a rule that
  tainted whatever a flagged trader touched would let anyone taint every
  trader by trading against them, the griefing haircut accounting exists to
  stop. Accepted consequence: value can change hands inside a product, also
  between two sub-wallets of one owner (an order of one filled by the other,
  a strategy funded by one whose payouts go to the other, a swap a product
  makes for the other). At a price the owner sets (a resting order the
  owner's other sub-wallet fills), that moves held-back value to the other
  sub-wallet for almost nothing; only what the first one gets back is held
  back (rule 5). A price is not the node's to judge.
  The same holds for anyone: whoever funds a product that pays a sub-wallet
  later, in a message they do not sign and pay into (a DCA strategy with the
  sub-wallet as its destination, run by a keeper; a withdrawal of their
  position to the sub-wallet; their payment bundled into someone else's authz
  `MsgExec`), is not seen; whoever signs the paying message and pays into it
  is a source of the credit. Value a product paid before the
  sub-wallet put held-back value into it (a loan later repaid with held-back
  value, also earlier in the same message) is not held back either; what the
  product pays after that is, for the share.

### Value goes back to its sender (node pass J3, G6)

A pay-in account (a sub-wallet) can hold a secured coin (`eth-eth`) whose recorded
Layer-1 sender is an address a list names: THORChain minted the coin to the
account and its `secured_asset_deposit` event names the sender (`asset_address`).
The one thing its owner can do with it is "send back to sender": a `SECURE-`
exit (`thorchain_deposit` with the memo `SECURE-:<sender>`) to exactly that
address. Screening refuses every relay to a listed destination, so every node
refused it and the value was stuck. **The money goes back to its sender: no
confiscation**, the principle of the refund of a rejected deposit.

A relay whose destination a list names is relayed when **all** of these hold
(`returnToSender.ts`; anything else keeps the ordinary refusal):

1. **One exit, nothing else.** The relay is one message, a `call_subwallet`
   with one call, a `thorchain_deposit` of a secured coin (`asset.secured`)
   whose memo is `SECURE-:<address>` on the coin's own chain. No other
   recipient: a second call (a bank send, another exit, a swap), a second
   message in the relay, or an exit of another coin keeps the refusal.
2. **The destination is a recorded sender of that coin** in the sub-wallet's
   own funding reading (the haircut accounting's reading of its history, above):
   THORNode's record of a deposit of this very asset (`secured_asset_deposit`,
   the Layer-1 sender on the coin's own chain) credited it, in the same
   denomination. A listed address that paid this sub-wallet nothing, one that
   paid another coin, a swap's payer on another chain, a contract and an
   account of this chain are not recorded senders.
3. **The amount is at most what that sender paid in, less what was already
   returned to it** (THORNode's `secured_asset_withdraw` records of the
   sub-wallet to that address, in that coin: read through the tracing RPC's
   transaction index, `FundingSourceReader.securedExits`, with the caps of
   every reading). The reading holds the relay's control-note root first
   (503 `Retry-After: 10` until it does), so the sub-wallet's previous action,
   which may have been a return, is in it. Value that came from other senders
   never goes to this one.
4. **No sanctions source lists the address**, unless
   `REDACTED_RETURN_TO_SANCTIONED_SENDER=1` (default off). The sources are the ones the
   screener reports (the reference of a flag, recorded in the screening
   record): Ozone's `ofac_sdn`, `uk_fcdo`, `eu_fsf`, `chainalysis_oracle` and
   `chainalysis_oracle_other_chains`, their reason codes `OFAC_SDN`,
   `UK_SANCTIONS`, `EU_SANCTIONS`, `CHAINALYSIS_ORACLE` (and `LINKED_<code>`
   for an account linked to a listed address), and the live API's short names
   (`ofac`, `uk`, `eu`, `un`). The same key's other encodings count (a listed
   twin that a sanctions source lists makes the sender one). A listing whose
   source cannot be told counts as a sanctions listing: no reference, a
   reference this reads no sources from, one cut at its 128-character bound, or
   only a same-key derivation (`SAME_KEY`) that no listed encoding explains.
   Every other list (hacks, exploiters, Tether and Circle freezes, scams,
   tracing, law-enforcement attribution) does not stop a return.

A refusal is the ordinary `403 SCREENING_REFUSED` with `kind: flagged`: the
client learns nothing about the lists from it (nor which rule applied). A
destination no list names never takes this path. The lists are read as for
any exit (rule 8 above): their age blocks no return.

Recorded as a **return to sender**: every decision (relayed or refused, with
its kind) is a line of the screening record for the destination, with
`purposes: ["return_to_sender"]`, `basis: funding_history`, the lists' evidence
as `ozone_reference` and `return_to_sender: {outcome: "allowed" | "refused",
kind, height}` (`kind`: `sanctioned`, `not_a_sender`, `amount_above_paid`,
`nothing_to_return`; `height`: where the reading reached). Written before the
relay is signed (a decision that cannot be recorded is not used: `503`), no
sub-wallet, coin or amount. The metrics count `screening.return_to_sender.allowed`,
`….refused.<kind>`, `….not_listed` (the lists no longer name it: the ordinary
screening decides again) and `….exits_unavailable` (`GET /shieldable` could
not read the exits). They count each screening run, and a relay runs
twice (the preflight, then the signer queue).

`GET /shieldable` says beforehand what would pass (section 8), so that the
client shows "Send back to sender" only for a sender whose return the node
would relay.

### Index modes: where the history comes from

A node traces a sub-wallet's history before it screens a shield or a Spending
account's return, and reads a depositor's recent credits before it attests a
direct deposit. `REDACTED_NODE_INDEX` says where that history comes from. There
are three modes. The template ships `own`.

| | `own` | `providers` | `none` (a light node) |
| --- | --- | --- | --- |
| Tracing RPC and Midgard | Yours | Two independent third parties | No Midgard; optionally a tracing RPC on any host |
| Settings | `REDACTED_SCREENING_TX_SEARCH_RPC`, `REDACTED_SCREENING_MIDGARD_URL` | `REDACTED_PROVIDER_1_*` and `REDACTED_PROVIDER_2_*` (an RPC and a Midgard each), `REDACTED_PROVIDERS_OWN_FUNDS` | `REDACTED_SCREENING_TX_SEARCH_RPC`, optional |
| Deposit attestation | As before: regular on a full screening, degraded on a degraded one | Always degraded | Always degraded; the depositor against the lists only |
| While strict screening applies | As before | No deposit is attested (`503`) | No deposit is attested (`503`) |
| Source check of a direct deposit | Yes | Yes, on both providers, whose history must cover its 30-day window and the whole life of a contract it follows | No |
| Shields and `GET /shieldable` | Screened on your index | Screened on both providers | With a tracing RPC: screened by their senders (the full node's accounting, without Midgard); a return without an own-funds attestation waits in the admission window. Without one: `503 NODE_LIGHT` |
| Own-funds attestations and quotes | Yes, where the contract takes them | Off unless `REDACTED_PROVIDERS_OWN_FUNDS=true` | With a tracing RPC it can trust for them (yours, or two that agree): priced by THORNode (`own_funds: "thornode"`), unless `REDACTED_LIGHT_OWN_FUNDS=false`. Otherwise: `503 NODE_LIGHT` |
| Relays that are no shield, exits, heartbeats | Yes | Yes | Yes |
| Reject votes | Deposits and shields | Deposits and shields | Deposits, and shields whose own sub-wallet a list names; with a tracing RPC also shields that took value a listed sender paid |

`GET /node` and `redacted-node status` say which mode the node runs and what it
leaves out: `index` with `mode` (`own`, `providers` or `none`), `off` (any of
`shield_screening`, `own_funds_attestations` and `deposit_source_check`) and, for
the two lighter modes, `deposit_attestations: "degraded"`. A light node with a
tracing RPC also says `shields: "senders"`, and shield screening is not in its
`off`; one that attests own funds (on a tracing RPC it can trust for them, below)
also says `own_funds: "thornode"` and its basis `own_funds_rpc` (`own` or
`agreeing`), and own-funds attestations are not in its `off` either:
`{"mode": "none", "off": ["deposit_source_check"], "deposit_attestations":
"degraded", "shields": "senders", "own_funds": "thornode", "own_funds_rpc": "own"}`.
Without a basis, or with `REDACTED_LIGHT_OWN_FUNDS=false`, it says
`{"mode": "none", "off": ["own_funds_attestations", "deposit_source_check"],
"deposit_attestations": "degraded", "shields": "senders"}`. The other modes'
shapes are unchanged. A client reads it to choose a node: for an own-funds quote
or attestation every node whose `off` does not list `own_funds_attestations`, a
node of `own` or `providers` first and one with `own_funds: "thornode"` after them.

**`own`.** Your own THORNode and Midgard, as the rest of this guide describes.
The answers of a tracing RPC and of Midgard carry no proofs, so a third party
behind either could make flagged value shieldable. That is why in this mode they
are yours.

**`providers`.** Two third parties, each a tracing RPC and a Midgard. The tracing
RPC must index transactions and blocks' own events over the whole history since
the fork: `tx_search`, `block_search` and `block_results`. One public provider that
does is `gateway.liquify.com/chain/thorchain_rpc`, which serves `thorchain-1` with
its history since the fork, a transaction index, `tx_search` on events and
`block_results`. A provider's Midgard is as much a part of the reading as its RPC:
it must be in sync and list the sub-wallet's swaps and transactions. The second
provider must run on another host, and ideally be another company. A provider is a
third party: its URL is https, names no `localhost` or `*.localhost`, and no address
of this host or a private network (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16,
100.64/10, `::1`, `fc00::/7`, `fe80::/10`, `0.0.0.0` and `::`, in any notation of the
address itself), and a fully qualified name with a trailing dot is the same host as
without it. A name that merely resolves to such an address (a wildcard DNS service,
a local alias) is not caught: nothing is resolved at start, so choose providers you
know. It carries
no credentials, query or fragment, since `runtime.json` is public: a provider that
wants a key in its URL cannot be used here.

The node asks both of everything it reads, pinned to heights both have reached,
and acts only when they agree. A provider that does not answer, answers
otherwise, serves another network or is more than 10 blocks behind the other
makes the reading unavailable. A direct deposit's source check reads back 30 days
of the depositor's credits, so the later of the two providers' first blocks (the
`earliest_block_height` of their status) must be at or before the start of that
window. A provider that serves from a pruned node, whose history starts inside it,
makes the check unavailable, because such a node answers a query over older blocks
with what it has and no error. The same holds for what a depositor paid into a
contract, which is read however long ago: the later first block must be at or
before the contract's creation (the chain's own record of it), or the check is
unavailable. A module account that paid the depositor has no creation and is not
asked, and a payment made to an address before its contract existed is not
covered (section 11). Your own index is not asked any of this (section 11). A
shield and a deposit then follow the rules of any other missing basis: `503` with
a `Retry-After`, nothing signed, nothing submitted. An exit is never blocked by
this: a withdrawal and a call of a Spending account are screened on the Ozone
snapshot, which needs no index (the one exit that reads a history is the return
of value to its sender, section 6, "Value goes back to its sender", and it waits
for both providers). Midgard's
pages end at different actions on each provider, so the node reads them
together and compares what both list up to the height both have aggregated. The
node keeps a count of every disagreement and every provider that did not answer
(`screening.providers.*`) and logs one fixed line an hour about each, never a host
or an answer.

Two providers do not make a proof. If both run the same software with the same
fault, or are one company, or are equally far behind, they still agree on a wrong
answer (the node compares them with each other, not with the chain's tip). So the
node says what it rests on:

- Every deposit attestation of this mode is signed under the degraded domain
  `redacted-deposit-attestation-degraded-v1`, as a node does that screened
  without a fresh basis. The contract refuses a degraded attestation while node
  mimir `strict_screening` is on (section 9), and so does the node's own strict
  setting: while strict screening applies the node attests no deposit, because
  every attestation of this mode is degraded (`503`, `attestation.available:
  false`), and attests again when it ends. On a contract that has no degraded
  domain the node attests no deposit, says so at start and shows
  `attestation.available: false`.
- Own-funds attestations are off. A false one is misconduct, and it would rest
  on the same history. Without them a return waits the normal window. With
  `REDACTED_PROVIDERS_OWN_FUNDS=true` the node offers them, reads them on both
  providers and takes the market price from both Midgards: the widest range the
  two show, so that a provider can only make a return wait, never pass.

Public providers limit their requests. A provider that limits you makes readings
unavailable until it lets you through, so choose providers you have an agreement
with, and watch `screening.providers.unavailable`.

**`none`.** A light node keeps no Midgard and reads no provider. It relays, sends
heartbeats and votes, and it screens every address of every other relay and of
every withdrawal on the Ozone lists, as any node does. It needs only the chain RPC
and Ozone, and optionally a tracing RPC (below). A deposit attestation checks the
depositor and the same key's addresses against the lists, skips the source check
and is signed degraded. Without a tracing RPC (or with `REDACTED_LIGHT_OWN_FUNDS=false`)
`POST /own-funds-attestation` and `POST /own-funds-quote` answer `503` with `code:
NODE_LIGHT`, a short message and no `Retry-After`, before anything is read, signed or
submitted, and before any limit is spent. Without a tracing RPC a relay that carries a
shield and `GET /shieldable` answer the same: the client takes it to a full node. A node on standby says `NODE_STANDBY` first. A light
node votes to reject a pending deposit whose depositor is flagged, and a pending
shield whose own sub-wallet a list names. Without a tracing RPC it cannot trace
where a shield's money came from, so it never votes on a shield for its sources,
and "cannot be screened" never leads to a vote. The settings that only tune a trace
(the funding limits, the dust limits) have no
effect on a light node without a tracing RPC, and a list of user-priced contracts has
nothing to guard on any light node, so `REDACTED_USER_PRICED_CONTRACTS_FILE` is
refused. Of the own index's settings only the tracing RPC and its plain-http
permission are a light node's; the others are refused.

**`none` with a tracing RPC: shields screened by their senders.** Midgard has no
first-sync source that works today, so the network must not depend on any node
having one. A light node with `REDACTED_SCREENING_TX_SEARCH_RPC` screens a shield (a
return of a Spending account's coins into the Reserve, the automatic return
included) without Midgard, by who paid the account, and relays it without an
own-funds attestation. The contract then queues the return as a pending entry: it
waits the admission window (about two hours), during which every node can vote to
reject it (section 5). That wait is what this screening rests on, so the tracing RPC
may be any https host, a provider's as well as your own (plain http only to this
host, with `REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP=true`). Like any
tracing RPC it needs a full transaction index and an index of blocks' own events
(`tx_search`, `block_search`, `block_results`), and it must serve this chain's
network. The node connects to it the first time a shield needs it, so an RPC that
is down at start does not stop the node.

What it holds back is what a full node holds back: the accounting of "Funding
sources of a shield" above (`holdBack.ts`, its rules 1 to 6), unchanged, on a reading
without Midgard. Before it relays a shield of a Spending account, such a node:

- Checks that the tracing RPC holds the account's whole life: its first block (the
  `earliest_block_height` of its status) at or before the account's creation (the
  chain's own record of the contract). A node started from a pruned snapshot answers
  older queries with what it has and no error. Otherwise `503` with `Retry-After`,
  nothing read or submitted. The same check comes before the history of every
  sub-wallet it follows is read; one that fails it is a sub-wallet the node cannot
  read, and what that sub-wallet paid is held back (`unfollowed_subwallet`), as a full
  node holds back what an unreadable payer paid. So nobody blocks an account's returns
  by paying it from an old sub-wallet.
- Reads the account's history with the full node's reader, without Midgard: every
  credit in transactions and in blocks' own events, and its debits, so that the
  balance reconciles (what arrived outside every indexed event names nobody). The
  funding limits apply as on a full node (`REDACTED_SCREENING_FUNDING_MAX_*`: paying
  sub-wallets followed, sources screened per denomination), and a long first reading
  goes on over several requests (`503`, `kind: reading_in_progress`).
- Holds back, per credit, what a full node holds back: what a listed sender paid
  (`flagged_source`, dust included), what a sender it cannot screen or a credit that
  names nobody paid (`unscreenable_source`, `unattributed_source`; dust set aside),
  what a sub-wallet it could not follow paid (`unfollowed_subwallet`), and the share
  of what held-back value was converted into, through THORChain or a contract
  (`converted_held_back`). The senders are the full node's: the sender of a bank send
  and the accounts that signed its message and paid into it, a contract that paid
  the account with those that paid into its message, the Layer-1 sender THORNode
  records for a secured-asset deposit, the sender it records for a swap someone else
  made to the account, and the senders of a paying sub-wallet, which is followed; each
  with the same key's addresses on the other chains, screened on the signed snapshot
  first. The proxy's own payments and THORChain's payouts of the account's own swaps,
  refunds and withdrawals are the account's. A sub-wallet that is itself listed holds
  back everything in it. The rest of the balance is shieldable, and a relay above it is
  `403 SCREENING_REFUSED`, `kind: held_back`, with the shieldable amount and why the
  rest is held back; nothing is submitted, and the held-back part stays usable
  publicly.
- Holds back a secured coin that a swap may still take, where a full node asks Midgard.
  THORChain's swap queue takes a secured coin in EndBlock, possibly over many blocks (a
  streaming swap), without a new action of the account, and without Midgard the node
  cannot see the swap run. So it reads the account's own calls of the last 28,800
  blocks (two days, the longest streaming swap) from their transactions' bodies. Each
  deposit of a secured coin into THORChain whose memo is no add, withdrawal or secured
  exit counts as a swap that may still take that coin (`swap_in_progress`) until the
  chain shows it ended: a record of THORNode that names the deposit as its inbound (a
  payout, a scheduled Layer-1 payout, a refund, or the end of a streaming swap; the
  inbound of a deposit is its transaction's hash, and `<hash>-<n>` for the n-th deposit
  of one transaction). What THORChain already took of a deposit from the account (its
  debit to THORChain's module in the deposit's own transaction, or the swap queue's take
  in a later block's EndBlock) cannot be taken again: only the rest may still run, and a
  deposit taken in full is free at once, a call that also runs a contract included (a
  borrow paid out to another chain). The ends of the rest are looked up newest first, at
  most 16 lookups a reading; an end once seen is kept in `ended-swaps.txt` under the
  screening state directory and costs no lookup again. A call that also runs a contract
  leaves the inbound's number of its deposits not certain (the contract may deposit
  before them), so the rest of such a deposit ends with THORNode's refund of it, which
  takes nothing from the account: a `refund` that names the account as sender and an
  inbound of the call's transaction. Which deposit a refund ends is not known, so of
  several in one transaction only as many end as the refunds outnumber its other
  deposits (those with the least rest first), and at most 16 refund transactions and 16
  refund blocks are read a reading. A call it cannot read, more than 2,000 calls, more
  refunds than that, the rest of such a deposit without its refund, or a swap beyond the
  lookups: that coin may still be taken.
  THORNode also keeps a limit swap (`=<`) open up to 43,200 blocks and a streaming swap
  of a secured coin into RUNE or another secured coin up to a year, and takes the coin
  only when the swap runs. So the node also asks THORNode itself, at the reading's
  height, which swaps it still holds for the account: its limit swaps by sender, and
  each streaming swap of a coin the account holds whose sender THORNode's swap record
  names as the account (at most 32 such lookups a reading, each kept while the process
  runs). What THORNode has not yet swapped of each such swap is held, however old the
  call; a swap the call window and THORNode both name counts once. A queue it cannot
  read whole (more than 1,000 limit swaps of the account, more lookups than allowed, an
  answer beyond 16 MiB) holds every secured coin; a query that fails makes the reading
  unavailable. Once THORNode no longer lists a swap, its coin is free at once. Only the
  coins a running swap may take are held; every other coin is attested as at any other
  time.
  After a fresh state sync (the rolling resync of the box) the tracing RPC holds
  no transaction below its first block, while the own-funds index continues the
  account's history from its checkpoint. The call window then counts as read only from
  that first block: a streaming swap that entered the queue below it is looked up like
  any older one. And while the window reaches below that block (up to 28,800 blocks after
  the sync), the node also reads THORNode's whole swap queue at the reading's height
  (`SwapQueue`, at most 50,000 swaps), which names each swap's sender: every swap of the
  account it lists, a market swap a halted queue keeps included, holds what it has not
  swapped yet. A coin no swap of the account holds is attested at once, resync or not.
- Relays a shield without an own-funds attestation only while the contract's admission
  window is in force at its last reading of the node state (`effective_delay_blocks`
  above 0). Without a window nothing could reject the return after this screening, so
  the relay is `503 NODE_LIGHT`. A shield that carries an attestation it takes only
  while it offers own-funds attestations itself (below; otherwise `503 NODE_LIGHT`,
  whose message says to send the return without one), and then checks it as a full node
  does, window or not.

Such a node also votes on pending shields, by the full node's rule: when the
accounting under the current lists shows that the shield itself took value a listed
sender paid (a sender listed while the shield waits included), never for a credit the
shield did not take. Its counts are the full node's `screening.funding_sources.*` and
`screening.senders.*` (`history_short`, `swap.running`, `swap.unknown`,
`swap.unreadable`, `swap.too_many_calls`, `swap.queued`, `swap.queue_unknown`,
`swap.index_short`, `no_window`), and `screening.senders.swap_queue.*` (`held`,
`whole_queue`, `too_many_limit_swaps`, `too_many_lookups`, `answer_too_large`).

What it gives, and what it does not. The tracing RPC learns which Spending account
is being returned, and when, as your own does on a full node; a provider's is a third
party. Its answers carry no proofs: one that hides a credit can let a listed sender's
value pass this node. The return then still waits in the window, where the full nodes'
accounting and every node's votes are the second line, as for any basis a node cannot
prove. Without Midgard there is no cross-check that the index holds the account's
transactions (the balance reconciliation stays), and a swap is seen from the chain's
records instead (above). It offers no return of value to its sender (section 6, "Value
goes back to its sender"): a light node refuses that exit as `503 NODE_LIGHT`, and a
full node serves it. Own funds it attests only on a tracing RPC it can trust for them,
priced by THORNode (below).

**Own funds on a light node (`own_funds: "thornode"`, 2026-10-07).** The owner's
requirement: a user's own money in Spending always goes back at once; only foreign
money waits or is checked. A light node with a tracing RPC therefore attests own funds
too (`POST /own-funds-quote`, `POST /own-funds-attestation`, a relay that carries
`own_funds`), with the full node's replay, rules and caps ("API for the UI: own-funds
attestations", section 8), priced by THORNode itself instead of Midgard
(`src/v2/screening/thornodePrices.ts`). It does so only on a tracing RPC it can trust
for that, because an attested return skips the admission window, which is what the
senders screening rests on: a third party's RPC that forged or hid an event could
otherwise make foreign value look like the Reserve's funding, and it would pass at once.

Two bases, published as `own_funds_rpc`:

- `own`: the tracing RPC is yours. It is on this host or your private network
  (`localhost`, `127.0.0.0/8`, `::1`, `10/8`, `172.16/12`, `192.168/16`, `100.64/10`,
  `fc00::/7`, `fe80::/10` and the other forms of `isThisHostOrPrivate`: the node-in-a-box's
  `http://127.0.0.1:27147` is one), or you declare a public host your own THORNode on
  another server of yours with `REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true`. Declare only
  a node you run: the declaration is your word, as every attestation is.
- `agreeing`: a second tracing RPC on another host, `REDACTED_SCREENING_TX_SEARCH_RPC_2`
  (the first one's URL rules; plain http only to this host with
  `REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP=true`). Every own-funds reading
  goes through both (`src/v2/screening/agreeingSources.ts`, the agreement of `providers`
  mode on the same primitives at pinned heights): the account's history, its own calls
  (the swap rule), the shield root's check at the reading's height and THORNode's pool
  depths. A disagreement, or one of them not answering, signs nothing (`503`, like any
  missing basis): the client asks another node, else the return waits. Never a pass.
  Counters `screening.own_funds_rpcs.disagree.<what>`, `.unavailable` and `.behind`,
  and one fixed line an hour per kind. A shield without an attestation is still screened
  on the first RPC alone, as before.

Without either basis own-funds attestations are off on that node: `GET /node` lists
`own_funds_attestations` in `off` again, the routes answer `503 NODE_LIGHT`, and the node
says once at start how to turn them on. `REDACTED_LIGHT_OWN_FUNDS=true` without a basis
is refused at start, naming both ways; `_OWN` where the RPC is yours already, a second
RPC beside an own first one or on the same host, and either of them with
`REDACTED_LIGHT_OWN_FUNDS=false` are refused too (a setting that does not apply is never
silently ignored).

THORNode's prices. The same semantics as a full node's Midgard reference: RUNE per base
unit of the asset, a range from two samples of the pool's depths, each of which must show
the pool `Available` with RUNE on its RUNE side and an asset side (`MIN_POOL_RUNE_DEPTH`: one
unit, a pool of any depth is a price), or the denomination is unpriced and what it would have priced waits. The samples are taken
by height in buckets of 600 blocks (about an hour): the pool at the last height of the
bucket before the payout's, and at the last height of the payout's own bucket, or the
chain's tip while that bucket is not over (the height below the tip THORNode's status names,
whose state it surely holds: CometBFT stores a block before its state is committed; a tip
sample is never kept for the bucket or recorded). The accounting values what the account holds or put in at the lower end and
what it receives at the higher, so a sample someone pushed for one block only widens the
range: it can make a return wait, never make one pass. The depths are read through
THORNode's query service over the tracing RPC itself (`abci_query` at the sample's height,
path `/types.Query/Pools`), so no further URL is needed.

THORNode keeps the state of only its recent heights (about 10,000 with the usual pruning),
and a reading reaches back to the account's creation. So the node records each completed
bucket end's depths of every Available pool, one `Pools` query per 600 blocks, under
`REDACTED_SCREENING_STATE_DIR/pool-depths/` (one file per tracing RPC, named by a hash of
its origin: JSON lines with a checksum each, appended and synced line by line, kept 400
days, a few megabytes a year; a torn or changed line is dropped and counted at start, and
the file rewritten whole through a temporary file). At start it backfills the bucket ends
THORNode still holds. A sample comes from the recordings first and from THORNode's history
second; one neither has is a miss, and that payout waits. A node started fresh can price
only what happened inside THORNode's window, so keep the state directory across upgrades.
With two RPCs each has its own recordings, and the node takes the widest range of the two.
Counters `own_funds.prices.hit`, `.history`, `.tip`, `.miss`, `.pruned`, `.recorded`,
`.corrupt` and `.record_failed`. For tokens with no THORChain pool, `.fin` and `.fin_priced`
count FIN's prices, the gauge `.fin_pairs` holds the FIN pairs the last listing found, and
`.fin_no_pairs` counts a listing that found none (it is logged too). A sample reads the books
of the first 200 pairs; `.fin_pairs_unread` holds the pairs listed beyond them (their tokens
get no "no market" answer), and `.fin_pairs_near_cap` and `.fin_list_cut` count a listing at
80 % of the 2,000 pairs it holds and one not read in full (each logged once); `.fin_list_failed`
counts a listing in which a pair's config read did not answer (read again after a minute, its
bucket ends read again too). The list is read again
every hour and whenever a price needs a block after the one the last list was read at
(`.fin_pairs_relisted`), so a pair made since counts from its block on; `.fin_pairs_behind`
counts a list the RPC could not read up to the block (no FIN answer there).

So, as on a full node: the Reserve's funding and withdrawals, refunds one for one and every
contract payout in the account's own call (rule 2) are own without a price; a THORChain
swap's output is own up to the market value of its own input and 1 % (`draw`,
`THORCHAIN_TOLERANCE_BPS`), and what a third party moved through the pool into the
account's own swap beyond that is foreign and waits; everything that needs a price waits
while THORNode cannot give one. There is no path that counts a swap's output without a
price. Foreign value stays foreign: a clean third party's payment is shieldable and waits;
the own part beside it is attested (the client sends it first, the rest without an
attestation); what a listed or unscreenable sender paid, and what it was turned into, is
held back. A swap that may still run (the chain rule above) refuses everything transiently
(`503 swap_in_progress`). When unsure, nothing is attested and the return waits.

Each own-funds reading is also checked on a third source: the account's bank balances at
the reading's height, read pinned on `REDACTED_RPC` (an ABCI query at exactly that height),
must equal the reading's in every denomination; otherwise `503 reading_incomplete`
(counters `screening.senders.own_funds.balances_differ` and `...balances_unavailable`),
never a pass. A node whose `REDACTED_RPC` cannot answer a pinned query does not start with
own funds (set `REDACTED_LIGHT_OWN_FUNDS=false`).

Turning it off. Per node: `REDACTED_LIGHT_OWN_FUNDS=false` (and remove
`REDACTED_SCREENING_TX_SEARCH_RPC_OWN`, `REDACTED_SCREENING_TX_SEARCH_RPC_2` and the shadow
Midgard, which then do not apply): that node attests no own funds, and returns through it
wait in the window; for a node on a public host, removing the declaration or the second RPC
does the same. For the whole network, at once and without any software change: a node vote
`incident_mode=1` (`mimir-vote --key incident_mode --value 1`, section 9) or the guardian's
incident mode closes the contract's own-funds fast path (`own_funds_fast_path_open` turns
false on `GET /node`; DAO handbook W3, V5, G2): every return, attested or not, then waits
the incident window, whatever any node says.

**Shadow mode.** With `REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL` (an https Midgard, for
example Liquify's public one), every own-funds reading of such a node is also decided as
a full node with that Midgard would decide it: the same flow and holds, valued at its
pool prices (the range of two hourly samples, as `createPoolPrices`), and its view of a
swap still running (a pending action among the account's newest). The comparison runs
after the answer, detached and bounded (30 s, at most 4 at once: a comparison holds its
reading until it ends, and one beyond that is skipped), and never changes it. It counts
`own_funds.shadow.compared`, `.same`, `.thornode_more` (this node attests more of a
denomination with THORNode's prices than the Midgard-priced reading: the case to look at),
`.thornode_less`, `.swap_running_differs`, `.error` and `.skipped`, and logs one line per
difference with the public sub-wallet address, the denomination and the two amounts only:
`Own-funds shadow: thor1… at 28000000: rune thornode 90000 midgard 80800`. Run it through
the demo phase and read `thornode_more` before relying on THORNode's prices alone.

`own` mode is unchanged: it keeps Midgard's prices, and a Midgard that cannot answer makes
its readings unavailable as before (a failed price read already counts as "no price": what
needs it waits).

**Trust and slashing.** The contract cannot see the mode. It sees a node, its
attestations and whether an attestation is marked degraded. The node duties
(`docs/relayer-nodes.md` of the contract) bind every mode alike: screen before
acting, never mark a degraded screening as regular, and keep a record of every
decision. A mode changes what you can truthfully say you screened.

- `own`: you traced on a history you run. The screening record shows what your
  index said. The DAO may still remove and slash a node for misconduct.
- `providers`: you traced on a history two third parties gave you alike. The
  screening is still yours and so is the duty. If both providers were wrong, that
  is not an excuse the rules make for you, and the DAO may slash for misconduct.
  The degraded mark is how the network sees the difference: it is public on every
  deposit this node attests.
- `none`: you trace nothing, and you say so on every route that would need it. A
  light node screens no shield, so it cannot let one through, and it claims no
  attestation that rests on more than the lists. It offers less, and breaks no
  duty by doing so. With a tracing RPC you screen a shield by its senders on a
  history you may not run, and you say so (`shields: "senders"`): a return without an
  attestation you relay only so that it waits in the admission window. Own funds you
  attest only on a tracing RPC that is yours or agrees with a second one
  (`own_funds: "thornode"`, `own_funds_rpc`), with `REDACTED_RPC` agreeing on the
  balances: that attestation is yours, and a false one is misconduct like any other.
  Declaring a third party's RPC your own (`REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true`) is
  a false statement of that kind.

**What the network can refuse.** Node mimir `strict_screening`, once two thirds of
the active nodes vote it on, makes the contract refuse every degraded deposit
attestation at once. A node in `providers` or `none` mode then attests no deposit
that the contract would take, until the vote is lifted, and the client asks a node
in `own` mode. Nothing else of such a node changes: its relays, its exits and its
reject votes go on, since the contract does not gate them by any switch. The DAO's
power to remove and slash is the same in every mode. And a client chooses: `index`
and `own_funds` on `GET /node` tell it which nodes screen shields on an index of
their own and which by their senders (`shields: "senders"`), and `NODE_LIGHT` tells
it at once that a node does not take a request.

## 7. What is logged

- **Screening record** (`REDACTED_SCREENING_STATE_DIR/screening-YYYY-MM-DD.jsonl`,
  mode 0600, append-only, fsynced): one JSON line per decision with time,
  screened address and chain, purpose, result, basis (`ozone_online`,
  `ozone_snapshot`, `snapshot_fallback`, `degraded_snapshot`, `recent_ozone`,
  `chain_policy`, `ozone_unsupported`, and for an exit that no age of the
  screening basis blocked, `exit_stale_snapshot` (the last verified snapshot,
  past its limit) and `exit_no_snapshot` (no usable list and no answer from
  the live API: nothing could be checked; section 6, rule 8)), Ozone's
  reference (the current API's matched list
  sources) and the snapshot version and age. This is the evidence the node
  rules require (duty 4) and that a removal or slash (Gate F) cites. Cache hits
  are not repeated. A reject vote (section 5) is a flag's line with
  `vote: {pending_id, kind, reason, outcome, tx}`: `decided` before it is sent,
  then `cast`, `refused` or `failed`. An own-funds attestation decision
  (section 8) is a line for the sub-wallet with `basis: funding_history` and
  `own_funds: {outcome, kind, height, expiry_height}`: a grant, written before
  the signature leaves (a grant that cannot be recorded is not given), or a
  refusal with its kind, and the height the reading reached; no coin, amount
  or commitment. A secured-asset exit to a listed address judged as a return to
  its sender (section 6, "Value goes back to its sender") is a line for the
  destination with `purposes: ["return_to_sender"]` and
  `return_to_sender: {outcome, kind, height}`. Files are never rewritten; archive whole days. A decision
  that cannot be written is not used: the request is refused. The record is
  bounded, so anonymous traffic cannot fill the state file system it shares
  with the sponsor journal, the failed-relay journal and the Ozone snapshot
  cache: one day's file at most `REDACTED_SCREENING_RECORD_MAX_DAY_BYTES` (256 MiB),
  all day files together at most `REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES` (4 GiB).
  At a bound the record is full: new screenings are refused (`503`, nothing
  signed: a decision that cannot be recorded is not used), `GET /node`
  shows screening `unavailable` with `record_full: "day"` or `"total"`, no
  heartbeat is sent, and the journal gets one fixed line per hour. The day
  bound clears at 00:00 UTC; the total bound when whole days are archived
  away (checked every minute). At start the node reads back the online
  verdicts of the last `REDACTED_SCREENING_RECENT_TTL_MS` line by line; a day file
  it cannot read in full (larger than the day bound, corrupt, not a regular
  file) never stops the service: degraded screening (attestations only) then
  stays refused for one recent window, since a flag it needs may be missing.
- **Metrics** on stdout (journald), one JSON line per minute: fixed names and
  numbers only (counts, latencies, gauges); signers by index.
- **Node events**: node-gate transitions, heartbeats, activity alerts and
  startup refusals, in fixed text with signers by index; the warnings that
  exits are screened on a stale Ozone snapshot or on no list (section 6, rule
  8; at most once an hour each, naming the snapshot's version and age, never
  an address), and a line at start when `REDACTED_EXITS_REQUIRE_FRESH_SCREENING`
  is on.
- **Registration-sponsor journal**
  (`/var/lib/redacted-node/sponsorship/registration.json`): every sponsored
  registration is recorded before its first broadcast. A reservation that
  cannot be written is refused (`503 REGISTRATION_SPONSOR_UNAVAILABLE`, nothing
  broadcast, a fixed-text warning at most once a minute) and leaves no entry
  and no temporary file behind; temporary files of earlier processes are
  removed at start. Free the disk and registrations resume without a restart.
- **Failed-relay journal** (`REDACTED_RELAYER_FAILED_INTENT_JOURNAL`): when a relayed
  transaction fails on-chain (its receipt, or an unknown outcome later seen
  failed), the node retires each of its messages as an intent (the signer
  plus the message without its proofs and without a shield's own-funds
  attestation, which no proof binds: a SHA-256), until that message's
  expiry height has passed. A failed transaction is public with every message
  and proof, so otherwise anyone could relay it again with the proof
  re-encoded, split out of its bundle, or after the node forgot it; a
  matching relay is `409 RELAY_INTENT_FAILED`. The file holds hashes and
  heights only, is written atomically and survives restarts; registrations
  are never retired (their identical intent may be retried explicitly).

Nothing records a network address: not the screening record, not the metrics,
not the node events (and `nginx-private-api.conf` has `access_log off`). No
request identifier, commitment, nullifier, proof or amount is logged. No
limit keeps a client address either: rate limits, per-client backpressure and
the preflight queue know a client only by HMAC-SHA256 of its IPv4 address or
IPv6 /64 under a salt of 32 random bytes that exists only in memory and is
replaced every UTC day, and they drop a client's entry within ten seconds after
its last request left the one-minute window (a pending request's entry when it
finishes), with or without further traffic. The daily registration allowance
keeps its salted hashes (of the IPv4 address or IPv6 /64) until the UTC day
ends. The registration-sponsor journal holds hashed
commitments and transaction hashes, never a client address.

## 8. Endpoints

Every route answers CORS for the site's origin (`CORS_ORIGIN`): the site calls
nodes cross-origin (`POST` with `content-type: application/json`, no
credentials).

| Route | K mode | Purpose |
| --- | --- | --- |
| `GET /relayer` | adds `node_operator` and `relayers[]` with `linked` and `active` for every signer | Relay terms; the signer to bind in the proof; `outcome_confirmation`: `independent_failover` or `primary_only` (section 4, "Chain confirmation") |
| `POST /relay`, `/relay-bundle` | `409 RELAY_INTENT_FAILED` for a message that already failed on-chain (any proof encoding, alone or bundled) until its proof expires: a new proof is needed; screened (`403 SCREENING_REFUSED`, `503 kind screening_unavailable`, which an exit, a withdrawal or a call of a Spending account, never gets for the age of the snapshot: section 6, rule 8; `503 kind reading_in_progress`, `Retry-After: 5`, while a shield's sub-wallet history is read over several readings); a shield above the shieldable amount is `403 SCREENING_REFUSED` with `kind: held_back` (below); a shield may carry `own_funds` (D12) where the node offers own-funds attestations, and is `403 OWN_FUNDS_REFUSED` (`kind`, `height`) when the sub-wallet's reading no longer shows the coin within its own value, or `503 OWN_FUNDS_UNAVAILABLE` (`kind: swap_in_progress`, `Retry-After: 30`) when a swap of the sub-wallet started after the attestation was signed (below); `403 NODE_INACTIVE` for a signer not linked to an active node, `503 NODE_STANDBY` while the node is on standby (D16: nothing was submitted, another node takes the action; no `Retry-After`), `503 kind node_state_unknown` while the node state cannot be read, `503 NODE_LIGHT` for a relay that carries a shield on a light node without a tracing RPC, and on one with a tracing RPC for a shield that carries `own_funds` where it attests no own funds, or one without `own_funds` while no admission window is in force (section 6, "Index modes"; no `Retry-After`; the first two before any limit is spent) | Relays |
| `POST /deposit-attestation` | K only | `{depositor, amount: {denom, amount}, commitment}` → `{node, expiry_height, signature}` (+ `"degraded": true` on the node-network contract after a degraded screening); a flagged depositor is `403 {code: DEPOSITOR_REFUSED}` (final for the UI), and so is a depositor that could never take a refund, with `kind: depositor_cannot_take_refund` (below, "Integration notes"), and so is a deposit whose amount a flagged source funded, with `kind: flagged_source` (before signing, on a full screening, the node reads the depositor's most recent credits in the denomination and screens who paid them: below, "The source check of a direct deposit"); anything else `503 ATTESTATION_UNAVAILABLE` (the UI asks another node), an incomplete or over-bound source reading with `kind: unscreenable`; `503 NODE_STANDBY` while the node is on standby (D16; the UI asks another node); on a node in index mode `providers` or `none` every attestation is `"degraded": true` (section 6, "Index modes"), and none is signed on a contract that cannot mark them (`503 ATTESTATION_UNAVAILABLE`) |
| `POST /own-funds-attestation` | K only, on a contract with own-funds returns (D12) | `{subwallet, coins: [{denom, amount}], reserve_commitment, control_nullifier, root}` (exactly these keys: the shield's own `nullifier` and `root`, D12c) → the shield's `own_funds`: `{node, expiry_height, signature}`, only when each coin is within the sub-wallet's own value in its denomination and the root is a known root; `403 OWN_FUNDS_REFUSED` (`kind`, `height` and `own`: what could be attested of each requested denomination) or `503 OWN_FUNDS_UNAVAILABLE` with a fixed `kind` (below); `503 NODE_STANDBY` while the node is on standby (D16); `503 NODE_LIGHT` on a light node, except one that attests own funds on a tracing RPC it can trust for them (section 6, "Own funds on a light node") |
| `POST /own-funds-quote` | K only, with the attestations | `{subwallet}` (exactly this key) → `{height, own: [{denom, amount}]}`: the denominations with a positive attestable amount, sorted by denomination, at most the first 16 (an attestation carries no more coins; the rest is quoted once these are gone), so the client can size the own part of a return before it proves; the attestation's gates, the one reading limit of `GET /shieldable`, its membership check and its transient answers (below); `503 NODE_STANDBY` while the node is on standby (D16); `503 NODE_LIGHT` on a light node, except one that attests own funds on a tracing RPC it can trust for them (section 6, "Own funds on a light node"); signs and records nothing |
| `GET /node` | K only | Discovery: software and release, operator, on-chain endpoint and status (`status`: `active`, `standby`, `inactive`, `unregistered` or `unknown`), `https` (whether this request itself arrived over https, per `TRUST_PROXY_HOPS`), signers, attestation availability and key, `screening` (`mode`, `strict`, `snapshot` with `version`, `age_seconds` and `stale`: older than the freshness limit, `online`, and `exits`: `screened_on`, what a withdrawal is screened on now, `live_api`, `fresh_snapshot`, `stale_snapshot` or `nothing`, and `require_fresh`; section 6, rule 8), emergency-exit state, `chain_confirmation` (`mode`: `independent_failover` or `primary_only`, and how many failovers), and `shield_accounting` (`version` 1 and the dust settings) when the node answers `GET /shieldable`; on a build with the admission window `admission`: `pending_count`, `next_release_height`, `effective_delay_blocks`, `incident_mode`, `admission_paused` and `reject_threshold` from the last reading (D12 adds `own_funds_fast_path` and `own_funds_fast_path_open`), `crank` (`enabled`, `last_crank` with height, time and transaction) and `reject_votes` (`sender`, `votes_cast`, `last_vote`), both since the process started; `own_funds` (`version` 2: the request of D12c, `available`) when the node offers own-funds attestations; on a build with churn (D16), for a node that is active or on standby, `churn`: `state` (`active` or `standby`), `ready`, `active_since`, `next_churn_height`, `due`, `ready_window_blocks`, `last_move` (`height`, `to`, and for a move out the `reason`) and `crank.last_crank` (section 5, "Churn"); nothing the chain does not show, and `index` (`mode`, `off`, `deposit_attestations` for the two lighter modes and, on a light node with a tracing RPC, `shields: "senders"`, and on one that attests own funds `own_funds: "thornode"` and `own_funds_rpc`; section 6, "Index modes") |
| `GET /shieldable?subwallet=<address>` | K only | Haircut accounting of a sub-wallet: per coin the balance, the shieldable amount and what is held back and why, and per recorded sender of a held-back secured coin what a return to it would be (`return_to_sender`, below); `503 NODE_STANDBY` while the node is on standby (D16), before anything is read; on a light node with a tracing RPC the same accounting on a reading without Midgard (section 6, "Index modes"; a swap that may still run found on the chain; no `return_to_sender`), and `503 NODE_LIGHT` on one without |
| `GET /deployment` | unchanged | The configured chain id and proxy |
| `GET /tree`, `/notes`, `/nullifiers` | not served (`404`) | Legacy recovery only. The K client never calls them: it reads the contract through two independent LCDs. Outside K mode each answer is `REDACTED_RPC`'s at one pinned height, which it names (`height`); pages are read at the `height` a client passes and must be contiguous with the tree at that height (`502` otherwise, `409 RECOVERY_HEIGHT_UNAVAILABLE` for a height more than 600 blocks old). Still unproven: `/tree` is not an independently verified root, and no root commits to the nullifier list |

### API for the UI: shieldable amounts

`GET /shieldable?subwallet=<sub-wallet address>` (rate-limited per client
and in total, CORS). It reads and screens exactly like a shield: the
sub-wallet and its funding sources go to the screening record (purposes
`subwallet`, `subwallet_funding_source`, and `return_to_sender` for the recorded
senders of a held-back secured coin), nothing about the request itself is
logged. Everything it answers can be derived from public chain data and
Ozone's lists, so it is not access-controlled; the node learns which
sub-wallet a client asks about, as it does for a shield.

```json
{
  "subwallet": "thor1…",
  "height": 28000000,
  "coins": [
    { "denom": "rune", "balance": "100000500", "shieldable": "100000000", "held_back": "500",
      "reasons": [{ "reason": "flagged_source", "amount": "500" }] },
    { "denom": "tcy", "balance": "70000", "shieldable": "0", "held_back": "70000",
      "reasons": [{ "reason": "unscreenable_source", "amount": "70000" }] },
    { "denom": "eth-eth", "balance": "100000000", "shieldable": "0", "held_back": "100000000",
      "reasons": [{ "reason": "flagged_source", "amount": "100000000" }],
      "return_to_sender": [
        { "address": "0x7b7b…", "denom": "eth-eth", "amount": "100000000", "allowed": true, "reason": null }
      ] }
  ],
  "dust": { "max_credit": "1000", "max_per_window": "10000", "window_blocks": 14400 }
}
```

- `height`: the chain height the accounting read (two blocks behind the tip).
- `coins`: every denomination the sub-wallet holds at `height`. Amounts are
  base units as decimal strings; `shieldable + held_back = balance`.
- `reasons`: what is held back per reason code, most severe first; the amounts
  add up to `held_back`. No address, list name or Ozone detail is ever
  returned.
- `dust`: the node's dust settings (unattributable credits it ignores).
- On a light node with a tracing RPC (`index.shields: "senders"` on `GET /node`,
  section 6, "Index modes") the answer comes from the same accounting on a reading
  without Midgard, with the same reasons and purposes; the swaps that may still take
  a secured coin (`swap_in_progress`) are found on the chain. It never has
  `return_to_sender`.
- `return_to_sender` (node pass J3, G6): only on a held-back secured coin
  (`eth-eth`, `btc-btc`, ...) that has recorded Layer-1 senders (section 6, "Value
  goes back to its sender"); one entry per recorded sender, the eight with the
  most left at most, the most first: `address` (the sender, in the form THORNode
  records it, which is the destination of the exit to send), `denom`, `amount`
  (the most this node would relay back to it now: what it paid in, less what the
  sub-wallet already sent back to it, within the coin's balance; base units, a
  decimal string), `allowed` (whether this node would relay a `SECURE-` return of
  at most `amount` to it, by the rules of section 6) and `reason` (`null` when
  allowed; otherwise `sanctioned`: a sanctions source lists the address and
  this node does not return to it, `nothing_to_return`: all of it went back or
  the coin is gone, `unscreenable`: this node cannot screen the address,
  `unavailable`: no verdict or no reading of the exits now, ask again). The
  client shows "Send back to sender" for an entry that is `allowed`, sends one
  exit of at most `amount` to `address` and nothing else in the message, and
  asks another node for one that is not. Absent for any other coin, and in the
  refusal of a shield (below). A flagged sub-wallet has it too: the return to
  the sender is what its owner may still do. Asking screens each sender like any
  screening (purpose `return_to_sender`, in the screening record); the line with
  `return_to_sender: {outcome}` is written only when a relay is judged.

| `reason` | Meaning | Suggested text |
| --- | --- | --- |
| `flagged_source` | Paid by an address on a screening list (Ozone) | "X can't be moved back because it came from a flagged source." |
| `converted_held_back` | The share of a product's payment that matches the largest share of held-back funds this sub-wallet (or the sub-wallet that paid through it) put into a swap or product | "X can't be moved back because it came from swapping funds that can't be moved back." |
| `unscreenable_source` | Paid from an address that cannot be screened (ADA, DOT, SUI, TAO, or a chain this node does not screen) | "X can't be moved back because its source cannot be checked." |
| `unattributed_source` | A THORChain payout that names no sender | "X can't be moved back because its source cannot be determined." |
| `too_many_sources` | Paid by more different senders than a node checks per coin | "X can't be moved back because it came from too many different senders to check." |
| `unfollowed_subwallet` | Paid by (or through) another sub-wallet whose history was not traced | "X can't be moved back because it came through another account whose history could not be checked." |
| `swap_in_progress` | Not a source: a secured asset (`btc-btc`) that a swap of this sub-wallet still running may yet take (THORChain takes it block by block) | "X can't be moved back yet because a swap from it is still running." |

When the sub-wallet itself is flagged (for example, traced as a recipient of flagged value through a Rujira trade), the answer is not a refusal: every coin it holds is held back whole (`shieldable: "0"`, `held_back` the whole balance, the one reason `flagged_source`), whatever its history shows, and its funding sources are not looked at (2026-09-30; "A flagged sub-wallet holds back everything in it", section 8).

Errors: `400` (not an address, or other parameters); `403 SCREENING_REFUSED`
with `kind: unscreenable` when the sub-wallet itself cannot be screened (a
flagged one is not refused: it is held back whole, above), or
`kind: unscreenable` with `reason` `history_too_long` (more
denominations than a node reads, section 6) or `not_subwallet` when
there is nothing to account for (asked first, before the address is screened, so
that the answer says nothing about the lists; every node answers the same: nothing can be
shielded from it; the funds can leave publicly and come back through an
attested deposit); `503 SHIELDABLE_UNAVAILABLE` with `Retry-After` (reading or
screening unavailable), and with `kind: reading_in_progress` and
`Retry-After: 5` while a history longer than one reading is read (asking
again continues it); `429` (busy).

A shield relayed above the shieldable amount is refused before anything is
signed:

```json
{ "error": "Part of this sub-wallet's balance cannot be moved into Private Mode now (where it came from, or a swap from it still running). Shield at most the shieldable amount. No transaction was submitted.",
  "code": "SCREENING_REFUSED", "kind": "held_back",
  "shieldable": { "denom": "rune", "amount": "100000000" },
  "held_back": { "denom": "rune", "balance": "100000500", "shieldable": "100000000", "held_back": "500",
                 "reasons": [{ "reason": "flagged_source", "amount": "500" }] },
  "height": 28000000 }
```

Rules for the UI: prove shields, the automatic return included, for
`shieldable` (per coin), not for the balance, and skip a coin with nothing
shieldable; on `held_back`, prove again for `shieldable.amount`. Never convert
held-back funds: swaps, orders and other product calls may spend at most
`shieldable` of a coin (the call's protocol and relayer fees, paid after the
calls, come out of held-back value first and need no extra margin), because
converting held-back funds holds back the same share of the sub-wallet's later
product proceeds. Held-back funds can be spent publicly with a plain transfer
to an outside address (that uses held-back value first). `swap_in_progress`
clears when the swap ends. Show the held-back part with the reason's text.
Every node running this release computes the same numbers from the same
chain, Midgard and Ozone data (verdicts are reused for up to 10 minutes, so a
fresh listing can take that long to show everywhere); `503` means retry.

The attestation signs, with the registered key, the contract's digest
(`deposit_attestation.rs`): SHA-256 of the length-prefixed domain
`redacted-deposit-attestation-v1`, chain id, proxy, operator, depositor and
denom, the u128 amount, the 32-byte commitment and the u64 expiry, as a
compact low-S `r || s` signature. It reproduces the published vector
`38543a63…a635` (checked at install and at every start).

The expiry is the base height plus `REDACTED_NODE_ATTESTATION_VALIDITY_BLOCKS` (at
most the contract's `max_attestation_validity_blocks`). The base height is not
one RPC's answer (audit: whoever answered it chose when a screened
attestation becomes usable, possibly after the screening went stale): it is
at most `REDACTED_RPC`'s height, at most the node state's last verified height plus
the blocks the time since allows (6 s a block, 10 % and 2 blocks of margin),
and at most every independent read failover's height (read at most every 2 s,
shared by the attestations of that moment). When these sources are
more than 5 blocks apart, when one runs ahead of that time bound or behind the
verified height by more, or when failovers are configured and none answers,
nothing is signed (`503 ATTESTATION_UNAVAILABLE`, `kind: chain_unavailable`:
the UI asks another node). Outcomes are counted as
`attestation.outcome.height_disagreement` and `…height_unconfirmed`.

### Integration notes: who can take a deposit's refund

A deposit that waits in the admission window can be sent back: by the nodes'
reject votes, or by the depositor's own cancel. Refunds only ever go to the
sender: the contract pays them to the account that sent `deposit` (its
`info.sender`), as a plain bank send, and nothing can redirect one. So a
deposit must come from an account that can take a refund.

- **Refused (a precise signal): THORNode's module accounts.** Each is the
  first 20 bytes of SHA-256 of its module name: the 19 of THORNode 3.20.3's
  `app.go` `maccPerms` (Asgard is `thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0`),
  the list the funding-source tracing uses too. None has a key, and THORNode
  blocks bank sends to all but `lending`, `treasury` and `stable_reserve`
  (`BlockedAddresses`), so such a refund would fail or be lost to the
  protocol. A deposit attestation for one is `403 {code: DEPOSITOR_REFUSED,
  kind: depositor_cannot_take_refund}`, final, before any screening
  (`attestation.outcome.depositor_cannot_take_refund`).
- **Not recognisable, so not refused: an `x:` exec memo's mapped account.**
  THORNode runs an exec memo's contract call as the Layer-1 sender's mapped
  account (`common/address.go` `MappedAccAddress`): for an EVM chain its 20
  address bytes, which an `eth_secp256k1` key signs for on THORChain (THORNode
  registers the cosmos/evm key types and verifies them in its ante handler);
  for a bech32 Cosmos chain the same bytes, which the same key signs for; for
  XMR, SOL, XRP, TRON, TAO and DOT the first 20 bytes of SHA-256 of the
  address string, which no key controls; any other address format fails the
  mapping, and the memo is refused. Nothing in a hashed account's address
  says what it is (a hash of a string the node does not know), and a fresh
  wallet that has never signed looks the same on chain (an account's public
  key is recorded only by its first signature), so the node cannot tell them
  apart without guessing, and does not guess. Today no deposit can come from
  such an account: a mapped account acts only through an exec memo, THORNode
  refuses every observed memo over 250 bytes (`common/tx.go`), and a K
  `deposit` carries a 512-character proof, a 64-character commitment, a
  ciphertext of at least 48 bytes and the attestation. If THORChain ever
  accepts longer memos, or another path lets a mapped account send
  `deposit`, this changes: do not build such a path.
- **Contracts:** a contract that sends `deposit` (one an exec memo called,
  for example) is the depositor. Its refund arrives there as a bank send, and
  what happens to it is that contract's own code: a contract that deposits for
  someone else must be able to pass a refund on, or a rejected or cancelled
  deposit stays in the contract.

The official app deposits from the user's own wallet, a key the user holds,
which takes a refund. Integrators: deposit only from the depositor's own
wallet; never through an exec memo's mapped account; through a contract only
when it passes refunds on.

### The source check of a direct deposit (node pass J)

A deposit attestation used to screen the depositor's THORChain account and its same-key twins and nothing of where the money came from:
"flagged ETH, `SECURE+` to a fresh thor1, deposit" passed whenever Ozone had not flagged that account. Before signing, the node now
reads the depositor's **credits in the deposited denomination, newest first**, attributes each to whoever made it pay, and screens those
sources with its own Ozone: the operator's tracing RPC (`REDACTED_SCREENING_TX_SEARCH_RPC`), the dust allowance and the verdicts of
`GET /shieldable`, every decision in the screening record (purpose `deposit_funding_source`, `deposit_funding_source_twin`); nothing
about the request is logged. Credits are screened in batches (one call for the credits read together, never one per credit).

What makes a credit's source (`fundingSources.ts`, the machinery of a sub-wallet's flow, from THORNode's own records in the same
events, never Midgard's):

- **THORChain inbound records.** A `secured_asset_deposit` names the Layer-1 sender (the `SECURE+` case); an `outbound`'s inbound record
  (a swap, a refund, a withdrawal) names its sender and chain: the swap inbound sender.
- **A bank send:** its sender. **A contract's payout started by someone else** (a taker's swap whose recipient is the depositor, a fill of
  its resting order, a keeper's claim for its position): the contract and **the accounts that signed the message**, whether or not they put
  value in.
- **The Reserve's own payout** (a withdrawal, a refund): value that was checked when it entered the Reserve; no source.
- **A payout for an action of the depositor's own is followed to what funded it**, up to 2 hops and 8 inputs, so that converting flagged
  value first does not hide it:
  - THORChain's payout of its own swap: the depositor's credits of the coin the swap's record names as its input, before the payout (its
    own block included);
  - a contract's payout in a message the depositor signed or paid into (a swap, a liquidity or lending deposit, withdrawal or claim):
    what it paid in that message is the input; for a later call that paid nothing in (a withdrawal, a claim), what it most recently paid
    into that contract (the last 2 payments, however long ago: `transfer.sender` and `transfer.recipient` query) is, each coin followed
    the same way. Every payout of one contract is followed once, by the newest payout's deposits. Value the depositor never paid that
    contract (an airdrop, a reward) is the contract's and the signers' and is screened as any payout's sources.
- **A credit nothing attributes** (a module's payout without a record): unproven, unless it is dust (at most `REDACTED_SCREENING_DUST_MAX_CREDIT`
  each and `REDACTED_SCREENING_DUST_MAX_PER_WINDOW` together, as in the haircut accounting).

**No third party can block a depositor by paying it** (the principle of own-funds returns and the haircut accounting). Flagged credits, and
credits that could not be proven clean, never count toward covering the amount: the walk goes on past them, within the same bounds, until the
clean credits cover it. Then:

- The clean credits cover the amount: it passes, whatever flagged credits lie among or beyond them (flagged dust, or a flagged credit
  the deposit does not need).
- They do not, and every credit inside the lookback was read: the deposit is refused as a flagged source only when flagged credits make the
  difference, `balance - flagged < amount` (what is left of the account once the flagged value is set aside cannot cover it). Flagged credits
  of dust (at most `REDACTED_SCREENING_DUST_MAX_CREDIT` each, `REDACTED_SCREENING_DUST_MAX_PER_WINDOW` together) are set aside like unattributable
  dust: they neither cover nor refuse, so a full-balance deposit does not fail on a flagged dust credit.
- Value that could not be proven clean makes the difference instead (`balance - flagged - unproven < amount`), or a bound was reached
  before the clean credits covered the amount: incomplete.
- Otherwise the rest of the amount is older than the lookback (older funds) and passes.

A followed input has no balance to compare with (it was spent): clean credits cover it, or only a gap of dust is left; or the flagged
credits alone could make up the gap (flagged); or a bound, or unproven credits that could, leave it unknown (incomplete); otherwise the
rest of the gap is older funds.

The bounds (fixed; a bound is on what this node reads, never on what a depositor may hold):

| Bound | Value |
|---|---|
| Lookback | 432,000 blocks (30 days at 6 s) before the reading height; older credits are not looked at |
| Credits examined | 64 of the deposited denomination per reading, flagged and unproven ones included (more are needed: incomplete) |
| Transactions parsed | 200, whatever they credit (failed ones and other denominations count) |
| Blocks' own events read | 32 (swap outputs and secured-asset mints paid in EndBlock) |
| Events and bytes | a sub-wallet reading's budget; a transaction beyond the per-transaction caps cannot be read |
| Sources screened | 8 per credit, 128 per check (beyond them: unproven) |
| Own actions followed | 2 hops, 8 inputs altogether; 2 payments into a contract per payout that paid nothing in |
| Reading height | the tip less 2 blocks (the index must reach it, as for a sub-wallet); the account must hold the amount there |
| Time and places | 15 s for the whole check; a client's place is held until its reading ends (`REDACTED_NODE_SHIELDABLE_MAX_PENDING_PER_CLIENT`); `REDACTED_SCREENING_FUNDING_MAX_READINGS` checks at once |

The answers:

| Reading | Answer |
|---|---|
| Flagged credits that make the difference (`balance - flagged < amount`, a flagged same-key twin of a source included) | `403 DEPOSITOR_REFUSED`, `kind: flagged_source`, final for the UI (`attestation.outcome.source_flagged`; `screening.deposit_sources.flagged`). It wins over everything that could not be read, a bound included. It names neither the source nor the list |
| Incomplete: a bound reached, unproven value that makes the difference (a credit nothing attributes, a source this node or Ozone cannot screen, too many sources, an own action that cannot be followed) | `503 ATTESTATION_UNAVAILABLE`, `kind: unscreenable`, `Retry-After: 30`: another node (another index, other chains) may try (`attestation.outcome.source_unscreenable`; `screening.deposit_sources.unscreenable.<bound, unattributed, too_many_sources, own_action, unscreenable_source>`). Nothing incomplete is ever a pass |
| The account does not hold the amount at the reading yet (funds newer than it); no Ozone verdict now; a failed read | `503 …`, `kind: screening_unavailable`, `Retry-After: 10` for newer funds and a node at its readings' bound, else 30 (`attestation.outcome.source_unavailable`, `…source_check_busy`) |
| The clean credits cover the amount, flagged credits or not | passes (`screening.deposit_sources.flagged_not_needed` when flagged credits were read) |
| Older funds: the credits inside the lookback do not cover the amount, and nothing flagged or unproven makes the difference | passes: the rest is older than the lookback (`screening.deposit_sources.aged`); the admission window stays the second line |
| Degraded screening of the depositor | the check is not run (a source is never screened on a degraded basis); the attestation is marked degraded as before, and on K-launch nothing is signed |

Known limits, for the operator to weigh: the check is made at signing time, and the attestation names the amount, not the credit, so
flagged value that arrives after it and before the deposit is caught only by the admission window's screening. A follow-up has no
historical balance, so value diluted with older clean funds passes it. Not followed: a liquidity position someone transferred to the
depositor, more than 2 hops, and what a source itself was funded with (one level: Ozone's own tracing flags the accounts downstream of a
flagged one). A third party can still push one depositor address over a bound of the reading by paying it more than 64 credits (each costs a
transaction fee); the answer is transient and the depositor deposits from another account or through a Spending account, whose shields hold
back only what came from a flagged source. A keeper that runs a claim for a depositor is a source of that payout: if it is flagged the payout
does not count toward the deposit, and refuses it only when the deposit cannot do without it.

### API for the UI: own-funds attestations (D12, v3 since D12c)

`POST /own-funds-attestation` (K mode, on a contract that takes them: at
start the node compares its encoding with the contract's
`own_funds_attestation_digest`, section 3). A return of a Spending account's
own money into the Reserve skips the admission window when an active node
attests it (the contract's "Own-funds returns", node duty 11). Request:

```json
{ "subwallet": "thor1…", "coins": [{ "denom": "rune", "amount": "100000000" }],
  "reserve_commitment": "<64 lowercase hex: the new Reserve note's commitment>",
  "control_nullifier": "<64 lowercase hex: the shield's `nullifier`>",
  "root": "<64 lowercase hex: the shield's `root`>" }
```

Exactly these keys; the commitment, the nullifier and the root are canonical
field elements (64 lowercase hex digits below the BN254 modulus), and a request
without `root` (the form of the D12b build) or without `control_nullifier`
too (the form of the D12 build) is `400 OWN_FUNDS_INVALID`. They are the values the shield
publishes anyway (`reserve_commitment`, `nullifier` and `root` of
`shield_from_subwallet`), so the node learns nothing the chain will not show;
the UI proves the shield first, against exactly the root it names (the Merkle
root its control proof uses), and then asks. The contract computes the digest
from the shield's own `nullifier` and `root`: an attestation fits only a shield
that spends that control note under that root, and a shield whose proof uses
another root fails (`proof verification failed`). `coins` are the coins
entering the Reserve (a shield returns one): sorted by denomination bytes,
unique, above zero, at most 16. The answer is exactly the shield's `own_funds`
field:

```json
{ "node": "thor1…", "expiry_height": 28000300, "signature": "<64 bytes, base64>" }
```

The node signs with its registered attestation key (the key of deposit
attestations), as a low-S compact `r || s` (the contract takes no high-S
here), the SHA-256 of the contract's v3 encoding: the u32-length-prefixed
domain `redacted-own-funds-return-v3`, chain id, proxy, operator and
sub-wallet, a u32 coin count and per coin its u32-length-prefixed denomination
and u128 amount, the 32-byte commitment, the 32-byte control nullifier, the
32-byte root and the u64 expiry, all big-endian. It reproduces the published
vectors `1a3b57ed…a555` (one coin, 224 bytes) and `4045cba7…bd40` (two coins),
and gives none of the six published negative vectors (the digest of the
D12b build `e6f81ea0…`, the digest of the D12 build `5df0fa91…`, the D12c
domain without the root `4d9eede4…` or without the control nullifier
`72a9301d…`, the D12b domain with the root `120752ef…` and the root before the
nullifier `cc353c42…`), checked at install and at every start. The expiry is a
deposit attestation's (above): the bounded base height plus
`REDACTED_NODE_ATTESTATION_VALIDITY_BLOCKS`, within the contract's
`max_attestation_validity_blocks` and never past its 600.

**Own value: when the node signs.** Only for a coin that is at most the
sub-wallet's own value in its denomination, on the node's complete, settled
reading of the sub-wallet's history (section 6: from its creation to two blocks
behind the tip, every credit attributed). The reading is replayed in chain
order and every unit of a balance is either own or foreign, per denomination:

- a credit adds to own or to foreign by whose it is (below). Someone else's
  credit, however small or old, is foreign value in that denomination and
  nothing more: it no longer refuses the account. Value held back (a flagged
  or unscreenable source, the converted share of a held-back conversion) is
  foreign by definition, also where the credit itself would be the
  sub-wallet's own;
- a debit consumes own value first, capped at the own balance, and the rest
  from foreign. That is conservative for the balance that remains (its own part
  is the smallest it can be) and leaves no laundering path: what THORChain or a
  product pays back only ever becomes own through what the account put in as
  own;
- a coin may be attested up to its own value at the reading height and at
  most what is shieldable. While a swap of the sub-wallet is still running,
  nothing is attested or quoted: the swap queue takes its secured assets later,
  so the answer is transient (`503 swap_in_progress`, ask again), never "no
  own funds".

This is stricter than shieldable: a clean third party's payment can be
shielded, but it is new money and waits in the window; the owner's own part of
the same balance goes back at once. Its own credits:

- the Reserve's own payouts, which are checked value (screened when they
  entered the Reserve): its funding of it, a Reserve payout in the proxy's
  `transfer_to_subwallet` (the proxy's `reserve_transfer` answer with
  `action_kind` 2), and, since 2026-09-30, a withdrawal to the sub-wallet's
  address (`action_kind` 1, anyone's Reserve note, whoever holds it: a payment
  between Redacted users, private at once). The refund of a rejected return is
  not, and neither is any other Reserve payout. While the contract is in
  incident mode or its deposits are paused everything waits as before: the
  contract decides that, not the node;
- a THORChain payout of its own swap, refund or withdrawal, counted against
  that action's own input and nothing else. THORNode's own record of the
  inbound the payout answers (`outbound.in_tx_id`; its `from` is the sub-wallet
  itself) is what makes it the sub-wallet's action. The input is what the
  sub-wallet paid in that inbound's transaction (the bank debit of its hash: a
  `MsgDeposit`) or, for secured assets, which the swap queue takes in EndBlock
  (a debit with no transaction of the inbound's), the coins the record names,
  taken from the queue's debits of that denomination (what no debit backs
  counts nothing, and a record that names less than was debited links only what
  it names: the rest of the payout waits; a streaming swap's sub-swaps each
  record only their own part, so its payouts take the whole input THORNode
  names when the swap is done, `streaming_swap`'s `in`, a partly filled one's
  remainder included). The payout
  is own up to that input's own part, by the market-value rule of the
  orderbook guard below: the same denomination one for one, another at the market
  price (below), in the proportion of the input that was own, plus 1 % of the
  value returned as tolerance, the action's own: it renews with every action
  and takes nothing from the claims' budget below. The
  payouts of one inbound draw on the same input, so it is counted once. A payout
  that answers no inbound of the sub-wallet's that was paid for is foreign: the
  record names none, no debit backs the input, or the payout is far above the
  input (the withdrawal of a liquidity position someone else funded, started by
  a dust deposit, counts only that dust);
- a THORChain payout **out of a position of its own**: an LP withdraw (the
  inbound's own record is a `withdraw` of that pool), a RUNEPool withdrawal
  (`rune_pool_withdraw`) and a TCY unstake (`tcy_unstake`). What the sub-wallet
  put into that position (its debit into THORChain that the same transaction's
  `add_liquidity` or `pending_liquidity`, `rune_pool_deposit` or `tcy_stake`
  names) is kept per position, own value first, and the payout draws on it
  after the dust of its own request, capped as a contract payout is: the same
  denomination one for one, another at the market price, plus the 5 %
  tolerance from the one budget, and then the position's yield allowance: 25 %
  a year of what the position holds, accrued per block. The account's own
  principal and its yield come back own; what someone else put into the same
  position waits. THORNode's TCY rewards (`tcy_distribution`, paid to every
  staker by its stake) are own in the proportion of the account's stake that is
  its own. The stake counts every TCY claim THORNode staked for the account
  (`tcy_claim` naming it, which anyone with a claim can do): that TCY is never
  the account's own. THORNode's own record of the account's stake
  (`/thorchain/tcy_staker`) is read with the claims: what it holds beyond the
  account's own stakes and the claims found (a claim older than the first block
  the node's index holds) counts as staked from the start. The claims are read
  page by page as a whole history, up to the history cap of 5,000 transactions.
  A TCY claim is staked from a Layer-1 address, so it is money from another
  address even when the claimer is the account's owner, and it waits as such.
  Claims beyond 5,000 transactions, no record, or an unstake of more than the
  history shows staked leave no reward own. A checkpoint written before these rules is read again from the
  account's creation where THORNode still holds it (`screening.ledger.revision_*`);
  elsewhere it counts only its own request's dust, as before;
- a payout of **any contract**, in an action of its own. There is no list of
  products: two rules hold for every contract.
  1. **Own action only.** The payout is in a message the sub-wallet itself
     started, its own `call_subwallet` (the proxy ran it and the sub-wallet): the
     message it paid into, or a later call of its own (a withdrawal, a claim, a
     closing, a cancel), with nobody else's value in it (no other paying signer,
     no other sub-wallet). A contract paying it inside someone else's
     transaction is foreign, whoever the recipient names: a third party's swap
     whose recipient is the sub-wallet, an order someone else filled.
  2. **The own share of what it has in the contract (gains without a cap,
     2026-09-30).** Per contract and denomination the reading keeps what the
     sub-wallet put in (the coins of every debit into it) and of that what was
     its own (own value first). A payout counts as own in the proportion of the
     own part to all that it put in, the lowest proportion over its
     denominations (a proportion compares across denominations, so no price is
     asked). The proportion applies to the whole payout: a position funded with
     own value alone pays back every gain as own, however large and in whatever
     denomination, with no cap on the contribution and no 5 % budget; value a
     third party's funds put in lowers the proportion for good (600 own of 1,000
     put in: 60 % of every payout is own). A contract the sub-wallet put
     nothing into counts nothing, and so does a payout before its input. What a
     contract mints for a deposit (shares, receipts) is an own payout of the
     same position, and the deposit comes back own with them or without.

  **The same action (the owner's rule of 30.11.2026, FINISH-FIX P1/P2, as
  the final review and its second and third rounds bound it).** Own money coming back
  after the account's own action never waits. Where no price can value the
  conversion, a coin that the contract the account called and paid own value
  in the same action (its own call, an own debit into that contract in the
  same message) made in that action is own, in the proportion of what that
  contract was paid (the lowest over its denominations): a receipt it minted
  for the deposit (any app's, bound by its mint event) or a fill of one of
  Rujira's FIN pairs. A coin a contract only held and paid out (a credit
  account, any contract that passes coins on) is capped, so someone else's
  coins sent there never become the account's. No price can value it when
  the payout is a coin no market prices: no THORChain pool names it, and the
  node's price reference read FIN's pairs and books in full at both ends of
  the price's hour and found no price there; a read that failed or was cut
  short (a book's pages or the read's page budget ran out, a page that does
  not go on, the list of pairs at its cap), a pruned height or an RPC behind
  the block is no such answer, and the cap decides.
  A FIN swap out of such a coin the account held free (from the Reserve, or
  given back by a contract as it went in) comes back own too; sold to any
  other contract, the cap decides (units that went through the Reserve are
  free again, and the node cannot tell who paid for them). A FIN swap into
  such a coin, and the receipt of any app for an own deposit, come back own.
  The rule takes of the contract's contribution the units of the payout's
  own coin it gives back. What the contract kept of the input (a limit order
  left on the pair, a deposit's principal) and the coins the rule made of it
  are one claim, either or: the input is own again when the made coins go
  back to that contract (a receipt redeemed, a token sold back on the pair,
  a cancel after the fill), and a payout drawing on it otherwise turns the
  made coins foreign in the proportion it took; a fill's refund in the
  message that made them comes back own one for one. Where an older position
  of that contract pays out the input's coin in the same message, the made
  coins also stand for what the contract still holds of that coin beyond the
  input, so that position's rest comes back own only with them. A payout the
  rule counts own in a coin the action did not pay settles, as far as it
  reaches, what the contract held of that coin for the account's older
  positions.
  Where a price values the conversion, the cap below decides in the account's
  own call too: a fill at a price a third party sets, or a contract paying
  more than it was paid, is own only up to the market value of the own input
  and the 5 %. A coin the rule made, converted back into a priced coin, is
  capped by what that contract holds of the account's own, and it counts in
  a self-only contract's position only where that contract made it. A
  user-priced claim, a payout in a later call, a payout of another contract
  than the one paid, a payout before the debit and a contract paid only with
  someone else's value keep the rules below. What the rule leaves open, by
  the owner's decision: free units of a coin no market prices, sold on one of
  Rujira's FIN pairs in the account's own call, bring back as own whatever
  the book pays for them.

  **The cap is the default (pass 14, errata E-53, decision D12; it reverses
  the 2026-09-30 "gains without a cap"), outside the same action.** A third party can grow another
  address's position inside a contract (a deposit, a repayment, a fill at a
  price it sets) without touching that address's account, and the node never
  follows value inside a product, so a proportional rule would count such
  value as the account's own gain. Every contract payout in an action of the
  account's own now counts as own only up to the market value of the own
  value put into that contract and not yet returned, plus the 5 % tolerance of
  the one budget; a payout that cannot be priced counts nothing. Only a
  contract on the DAO's **self-only** list (nobody but the position's owner can
  grow its claim; by address, or by code checksum bound to its deployment,
  never by an event) keeps the proportional rule above, and a user-priced claim
  is capped whatever list names the contract. The list that ships names Rujira's
  Ghost vaults (rujira-ghost-vault 1.1.2, by code checksum; the decision of
  18.11.): a vault pays by its own books, and only borrowers its admin admits
  pay it interest. Anyone may instantiate that stored code and administer the
  copy, so the entry also names Rujira's deployment (FU-REVIEW4 H1): a vault
  counts as self-only only when Rujira's deployer or DAO created it, the DAO is
  its admin, and no other code was in force from the account's first payment
  into it to the payout (`creators`, `admins`; the contract's history read at
  the reading's height). Under Rujira's governance nobody but the holder of the
  receipts grows a lender's claim; the same code under anyone else is capped. The receipts a self-only contract mints for an own deposit are that
  contract's payout (THORNode's `denom` module pays them, its `mint` event
  names the contract, and the account paid that contract in the same message),
  own in the own share of the deposit; a withdraw with them is own, interest
  included. Receipts someone else sent stay foreign and lower the own share of
  a withdraw that uses them. Credit accounts and FIN are never self-only. A
  capped contract's receipts for an own deposit (a BOW share, a liquid staking
  receipt), sent back to that contract, are the account's own claim on what it
  put in: the withdraw draws on the contribution at the market price, then on the
  contract's yield allowance (25 % a year). A limit order's claim (FIN's
  `order.withdraw`) values each part of what the account put into the contract
  at the best market price of any hour from the block that part was placed in
  to the claim's block, whichever gives most of the claimed coin: an order may
  fill at any hour between the two (recorded prices cost nothing; where they
  are not recorded, at most 24 hours a reading are asked, spread evenly over
  the ones missing, and a fill in an hour not asked waits). A claim draws on the parts that give it most first, each
  up to the order it came from and once (a part a claim named, or that came back,
  is gone), so a small order left open since an old price dates only itself,
  never a later order; what the parts' best hours give beyond the claim's is drawn
  from one budget per sub-wallet of 200 % of the principal (below). On the HOPS node a token
  with no THORChain pool is priced from FIN's deepest book against a pooled coin
  (FIN's codes are built in and later ones found on chain; `HOPS_FIN_CODE_CHECKSUMS`,
  `hops-node.md`).
  Which contracts are which is data, not code: the
  **own-funds contract policy** (`src/v2/screening/own-funds-contract-policy.json`,
  format 2 with `selfOnly` and `userPriced`, covered by the release manifest
  and pinned by the DAO's published hash). The operator may replace the
  user-priced section with a file of the same form as that section
  (`REDACTED_USER_PRICED_CONTRACTS_FILE`, section 4), never the self-only list. An entry names contracts
  by address (`addresses`) or by the SHA-256 of their code (`codeChecksums`, as
  the chain records it; a self-only entry by code alone also names `creators`
  and `admins`, and the node reads each paying contract's creator, admin and
  code history at the reading's height, every code it ran from the account's
  first payment into it to the payout listed; for a user-priced entry the node asks the chain for the code of each
  contract that pays an account, once per contract and ten minutes, and a read
  that fails fails the reading, so a contract is never left unguarded on a
  guess. The code is read at the chain's tip, so a migration of a listed contract
  applies to its earlier payouts too, and the reading costs one contract-info read
  per distinct paying contract, which an attacker who pays from many contracts can
  make slow: a list that names addresses or a claim event asks the chain for nothing), and/or a claim event (`claimEvent`: the event type a contract emits
  when it pays filled proceeds out to an order's owner, and the attribute that
  names the owner):

  ```json
  { "format": 1,
    "userPriced": [
      { "name": "Every payout of one book", "addresses": ["thor1…"] },
      { "name": "Every payout of a code", "codeChecksums": ["<64 lowercase hex digits>"] },
      { "name": "Claims of a book", "claimEvent": { "type": "wasm-…", "owner": "owner" } } ] }
  ```

  An entry with contracts and no claim event guards every payout of those
  contracts. An entry with a claim event guards only the payout in which the
  contract emitted that event naming the receiving account as owner (a cancel,
  or a withdrawal of the principal, keeps the plain rule), and only for the
  contracts it names, or, when it names none, for whichever contract emits it.
  The list that ships has one entry, FIN's claim event
  (`wasm-rujira-fin/order.withdraw`, the owner in `owner`), which FIN emits when
  an `order` execute pays filled proceeds out to an order's owner, in a later
  call of the account's own or in the message that also modifies the order: the
  flow marks a credit `claim` when the paying contract named the receiving
  sub-wallet as owner in the same message. FIN is therefore guarded exactly as
  before, with no code of the node that knows it. The node refuses a list it
  does not understand (a form, an address or a checksum that is none, a
  duplicate, more than 64 entries) and starts with fixed text that names the
  setting. A listed payout counts as own only up to the market value of the own
  value the sub-wallet put into that contract and has not had back (per
  contract and denomination the own part of every debit into it, less what came
  back as own): the same denomination one for one; another at the market price
  of the claim's block (below), in a message it paid into at most the larger of
  the proportion of that input that was own and what the payout is worth beyond
  the value of the part that was not own (at the higher end of its price); a payout that cannot be priced counts
  nothing; plus a tolerance of at most 5 % of the value returned drawn from the
  one budget below. The rest is foreign and waits in the window. Every other
  payout of a contract (a withdrawal of principal, a cancel, a swap, or any
  payout of a contract the list does not name) follows rule 2: gains in the own
  proportion of the position, with no cap, which was the owner's decision, and
  with the guard off every payout does. The guard is a guarded payout's alone:
  it spends the contribution, so a guarded payout after a cancel finds only
  what the cancel left, but a cancel after a guarded payout is counted in full
  by rule 2 (the known residual: one contract can make at most the market value
  of the contribution plus 5 % of a rigged claim own, on top of what rule 2
  gives the account's own returned offer).

  **The market price** (THORChain's payouts of its own actions and the orderbook
  guard's claims; rule 2 needs none) is THORChain's pool price in RUNE per base unit, from
  Midgard's depth history (`REDACTED_SCREENING_MIDGARD_URL`): the two adjacent hourly
  samples at the block's time, at most 64 lookups per reading (one per pool and
  hour). The price is their range, and the worse end for the sub-wallet's own
  value is used each way: what it holds or paid in is valued at the lower price,
  the units it receives for that value at the higher. A pool with fewer than two
  samples, or with an empty side in either, has no price, and neither does a
  denomination with no pool or a source that fails: what needs the price is
  foreign, never a refusal of the reading. A pool of any depth is a price
  (`MIN_POOL_RUNE_DEPTH` is one unit): the output of a swap in a small pool
  returns as own money like any other. A denomination's pool is the one
  THORNode names it by: a secured asset's (`btc-btc` is `BTC.BTC`), `tcy`'s
  `THOR.TCY`, RUJI's `THOR.RUJI` (`x/ruji`) and every other THORChain-native
  token's `THOR.<symbol>` (`thor.kuji` is `THOR.KUJI`). Any other `x/…` token
  names no pool.

  **The bound on the tolerance.** THORChain's 1 % belongs to the action: each
  action gains at most 1 % of the value of its own input (its payouts draw on
  that one input), and the next action has its own. An account that swaps every
  hour at the edge of the price range keeps its value its own however long it
  trades; a payout far above its input still gains only the 1 % a leg. The
  claims' tolerance (5 %) is one budget: 5 % of the sub-wallet's principal, the
  most the Reserve had inside it at one time (what it funded, and since
  2026-09-30 what a withdrawal to its address paid it, less the own value that had
  left for the public or the Reserve), less what claims already used, and it does
  not renew. The parts that were inside together are valued at the THORChain
  prices of the payout's block, or each of its own funding's where that is more,
  and what leaves in another coin takes its value at the block it left; no price
  of the reading's block counts (since 2026-12-05), so a price that moves later
  changes neither the budget nor what was own. A denomination with no price adds
  nothing, and an outflow the count cannot price (no price, or beyond its 16
  lookups) clears what is inside. The own value counted from claims therefore
  exceeds the own value put into them by at most 5 % of the principal, in all,
  over any number of round trips and through any number of contracts (a fresh
  contract each time is no fresh budget). A second budget, 200 % of the same
  principal, pays the price moves the records cannot tell from an order's fill: a
  claim valued at the best hour of an order's life, the other reading of a payout
  at a pair beside a resting order of the account's, the collateral of a repaid
  loan or the first coin of a round trip that rose since it was paid in, and the
  made units a repaid loan had drawn, given back with their basis; what is
  beyond it waits. What both budgets gave is kept in the principal's own coins
  and valued at the same prices as the principal at each payout, so a move of
  RUNE neither reopens nor shrinks them. Cycling 1,000 through claims that pay back 5 % more each time
  leaves 1,050 own, not 1.05 to the power of the cycles; shielding it back to
  the Reserve and funding it again, or spending it publicly and funding again, is
  no new principal and no new budget. A payout in another denomination follows
  the market price of its block, so a price move on an asset the sub-wallet holds
  is its own gain or loss, as on any swap.

  **What is bounded, and what is not** (owner's decisions of 2026-09-29 and
  2026-09-30). THORChain's payouts of its own actions are bounded by their own
  input, and an orderbook claim by the contribution (above). Any other payout of
  a contract is not bounded by what was put in: it counts in the own proportion of
  the position, so a fully own-funded position makes every gain its own, however
  large. The price of that rule is known: whoever really paid a payout in the
  account's own call is not asked, so outside value paid into a position's payout
  (a fill in a swap of its own, an immediate trade against a rigged resting order)
  counts in the position's proportion. What stays foreign: payouts initiated by a
  third party, every direct send, another sub-wallet's, and THORChain payouts that
  answer no action of its own. The defence for the rest is Ozone's tracing of Rujira
  trades (it flags the recipient of a flagged account's fill) and the flagged
  sub-wallet rule below. The invariant that still holds across THORChain actions
  and orderbook claims is stated in `src/v2/screening/ownFunds.ts` and checked on
  random histories in its tests.

**A flagged sub-wallet holds back everything in it** (2026-09-30). If the
sub-wallet itself is flagged (for example, traced as a recipient of flagged value
through a Rujira trade), the haircut accounting holds every unit of it back under
`flagged_source`: `GET /shieldable` answers `shieldable: 0` for each coin with
the whole balance held back and the reason `flagged_source` (amounts only, never
the list), nothing is attested (`subwallet_refused`), and a shield is refused as
before. Nothing of a flagged sub-wallet reaches the Reserve; its value stays
usable publicly.

Conversions of its own value stay its own.

Everything else is foreign: any other account's payment (a clean one, the
owner's own public wallet, an exchange), another sub-wallet's (the same
owner's too) or one made through another sub-wallet, a contract paying in a
transaction the sub-wallet did not start or beyond the guards above, a
THORChain payout of someone else's action or one that names nobody (an inbound
from another chain that names the sub-wallet as its destination), value
nothing explains and value the node withheld within its bounds (section 6).
Anyone can pay a Spending address, but that only adds foreign value: it costs its
owner the window for that value, never the own value, and never the funds.

**A known root: when the node signs (D12c).** Node duty 11: only while the
root is a known root of the contract. A known root is one the tree already had,
so every note under it existed when the node signed, and the shield's proof
shows the named control note under it. That ties the attestation to the
account's control note as it stood, never to the note its next action would
create (the owner chooses that note's secret and so knows its nullifier in
advance, but it is under no root the node could have known); every action of
the account after the signature spends the named note, so the attestation
serves only the shield that is its next action. The node reads it twice:

- **In the reading**, as for a relayed shield ("Before relaying a shield",
  section 6): the root must be a known root at the reading's height on the
  tracing RPC that made the reading, so that the account's previous action,
  which created the control note, is in it. Otherwise the account could act
  after the reading and before the signature, and the reading would not show
  it. A root newer than the reading (the reading follows the chain by two blocks
  and Midgard's lag) is `503`, `kind: reading_in_progress`, `Retry-After: 10`:
  ask the same node again shortly, and it reads anew. The UI should choose a
  root that is a few blocks old (its control note must be under it), so that no
  node has to be asked twice.
- **At the signing height**, the base height of the expiry (above; every source
  has reached it): `{"is_known_root":{"root":R}}` must answer `{"known":true}`,
  read at exactly that pinned height (an ABCI query at that height; an answer
  from another height, or from a node that cannot answer there, is no answer)
  on `REDACTED_RPC`, and confirmed at the same height on an independent read failover
  where one is configured (the first that answers decides, as for the other
  reads `REDACTED_RPC` alone must not decide, section 4; without any, `REDACTED_RPC` alone
  decides and `GET /node` says so). `known: false` on either (a failover
  contradicting `REDACTED_RPC` is counted) is `403`, `kind: root_not_known`: a root
  that is no root yet, or one that left the contract's window of roots. A root
  that could not be read there, or that no failover confirmed, is `503`, `kind:
  chain_unavailable`, and so is a root the reading has (from the operator's own
  tracing RPC) but `REDACTED_RPC` or a failover, at a height below the reading's, does
  not show yet: it is newer than they are (counted as
  `own_funds.root_ahead_of_sources`), not unknown. Nothing is signed in any of
  these cases.

Answers. A refusal needs no other node: every node reading the same chain
answers the same, and the client sends the return without `own_funds` (it
waits in the window, where nodes can still send it back); after
`root_not_known` it may prove again under a current root and ask again.

| Status and `code` | `kind` | Meaning |
| --- | --- | --- |
| `200` | | The attestation |
| `403 OWN_FUNDS_REFUSED` | `not_own_funds` | A requested coin has no own value at all: the sub-wallet holds none of that denomination, or only what someone else sent or what is held back (above) |
| | `own_funds_insufficient` | Every requested coin has some own value, but a coin is above it (`own` names what could be attested), or the request is empty or has a zero amount |
| | `history_too_long` | Beyond this node's bounds (section 6) |
| | `not_subwallet` | Not a sub-wallet of this proxy. Asked first, before the address is screened: whatever the lists say of an address that is none, the answer is this one, and they are not asked (no way to ask whether an arbitrary address is flagged) |
| | `subwallet_refused` | The sub-wallet itself is flagged or cannot be screened |
| | `root_not_known` | The root the request names is not a known root of the contract at the height the node signs, on `REDACTED_RPC` or on an independent failover (D12c): prove the return again under a current root and ask again, or send it without `own_funds` |
| `503 OWN_FUNDS_UNAVAILABLE`, with `Retry-After` | `reading_in_progress` | The history is read over several readings: ask again (`Retry-After: 5`); or the reading does not reach the root yet (D12c, `Retry-After: 10`): ask the same node again |
| | `swap_in_progress` | A swap of the sub-wallet is still running (its secured assets may yet be taken): nothing is attested in any denomination until it ends (`Retry-After: 30`); ask again. Not a refusal and not "no own funds": nothing is recorded |
| | `reading_incomplete` | The reading could not be completed now: the index or Midgard behind, a failed or slow read, the node's readings busy, a funding source that could not be screened |
| | `screening_unavailable` | The sub-wallet could not be screened now, or the decision could not be recorded (a grant that cannot be recorded is not given) |
| | `chain_unavailable` | The attestation height could not be bounded (the expiry, above), or the root could not be read at it on `REDACTED_RPC` or confirmed by an independent failover, or `REDACTED_RPC` and the failovers are behind a reading that shows it (`Retry-After: 10`) |
| | `node_state_unknown`, `node_inactive`, `attestation_key_mismatch`, `emergency_exit_open`, `deposits_paused`, `deposit_cap_reached` | The node's gate, as for deposit attestations. A node on standby (D16) answers none of these: it answers `503` with `code: NODE_STANDBY` and no `Retry-After`, for the attestation and the quote alike |
| | `busy` | This client has two readings in flight already (together with `GET /shieldable` and the quote) |
| `400 OWN_FUNDS_INVALID` | | Not a valid request |
| `429` | | Rate-limited: the one reading limit of `GET /shieldable` (`REDACTED_NODE_SHIELDABLE_REQUESTS_PER_MINUTE` and the global one), shared with that route and the quote (the deposit attestations' own limit does not apply) |

A relayed shield that carries an attestation while a swap of the sub-wallet
runs (one that started after the attestation was signed) is transient, like the
attestation and the quote: `503 OWN_FUNDS_UNAVAILABLE` with `kind:
swap_in_progress` and `Retry-After: 30`, nothing signed (relay outcome
`own_funds_swap_in_progress`). It is no verdict on the funds: ask again once the swap
ended, with a new attestation, or send the return without `own_funds`. Every `403` body of the endpoint carries `own`: `[{"denom", "amount"}]` for the requested
denominations, in the request's order, with what could be attested of each (base
units, a string; `"0"` where none, and where nothing was read: `history_too_long`,
`not_subwallet`, `subwallet_refused`). The `403` answers of a funds decision name
`height`, where the reading reached: funds that arrived after it are not in it
(`root_not_known` names none; when the funds were decided first, `own` names what
the reading showed, so the client can prove again under a current root and ask
for it). Rules for the UI: `GET /node`
shows `own_funds.available` and, from the node's last reading of the chain,
`admission.own_funds_fast_path_open` (the DAO flag on, no incident mode,
deposits open): only then does an attested return skip the window. Choose the
Merkle root first and prove the return against exactly that root (a known root
a few blocks old, with the control note under it), then ask one active node
with the shield's own `reserve_commitment`, `nullifier` and `root`, for exactly
the coins it returns, no more than the `own` amount the node quotes for that
denomination (below), and relay at once. On any `403`, or when no node attests,
send the return without `own_funds`; a mixed balance goes back in two shields,
the own part first, with the attestation, and the rest without it (it waits): a
debit consumes own value first, so the outside part sent first would take own
value with it. An invalid attestation makes the shield fail on
chain (the contract errors rather than falling back): send it again without
one. A shield whose root has left the contract's window of roots (the last
2,048) fails with `the supplied Merkle root is not in the retained root
history`, attested or not: prove again under a current root and send it
without the old attestation, which names the old root. A shield after another
action of the account (which spent the named control note) fails with `the note
nullifier was already spent`.

Relays. A `shield_from_subwallet` may carry the attestation as `own_funds`
where the node offers them (another node's too: any active node may attest);
the contract verifies it. The relaying node screens the shield as always,
and checks on that same reading that what the attestation states still holds:
no swap of the sub-wallet running and the coin within its own value. Otherwise
the relay is `403 OWN_FUNDS_REFUSED` (`not_own_funds`, `own_funds_insufficient`) with the
`kind` and the reading's `height`, nothing signed: send the shield again without
`own_funds`; while a swap of the sub-wallet runs it is `503 OWN_FUNDS_UNAVAILABLE`
(`kind: swap_in_progress`, `Retry-After: 30`) instead: ask again. The v3 attestation binds the control note the shield spends and
the root its proof uses, so it fits only the account's next action, which is
that shield; this check stays as the second line, because the contract cannot
see when a node signed (a node that signed under a root it did not yet know,
or one that does not check, would let a return use the attestation after the
account spent its own funds and took in someone else's within the expiry).
The attestation is not part of the proofs, so a failed
shield is the same intent with it, without it or with another
(`409 RELAY_INTENT_FAILED` for all three, section 7's failed-relay journal).
A shield that carries one on a node that does not offer them (an earlier
contract) is refused as a malformed message.

Whether the address is a sub-wallet of the proxy is asked first (an address that
is none is `not_subwallet` and is never screened); then the sub-wallet is screened
as for a shield (purpose `own_funds_subwallet`), its history read and screened as
`GET /shieldable` does (its readings and its rate limit are that route's), and
the decision recorded (section 7). Nothing about the
request is logged. Counters: `own_funds.requests`, `own_funds.granted` and
`own_funds.refused.<kind>` (every kind above, and `invalid`),
`own_funds.root_not_in_reading` (a root the reading did not have), `own_funds.root_ahead_of_sources` (a root the reading has and REDACTED_RPC or a failover does not yet) and
`own_funds.root.<outcome>` for the known-root check (`known`,
`known_primary_only`, `primary_unknown`, `primary_unavailable`,
`contradicted`, `unconfirmed`, `timeout`), plus `own_funds.record_failed` for a
refusal that could not be recorded.

#### Quote: `POST /own-funds-quote`

So that the client can size the own part of a return before it proves,
`POST /own-funds-quote` (K mode, wherever the node offers the attestations)
takes exactly `{"subwallet": "thor1…"}` and answers

```json
{ "height": 27999998, "own": [{ "denom": "btc-btc", "amount": "500" }, { "denom": "rune", "amount": "1000000" }] }
```

`own` lists the denominations with a positive attestable amount (base units, a
string), sorted by denomination bytes, at most the first 16 of them (an
attestation carries no more coins than that: the client returns those first, and
the rest is quoted once they are gone): what the node would attest of the
sub-wallet's own value at `height`, where the reading reached. It is empty when
nothing is attestable. While a swap of the sub-wallet runs there is no quote:
`503 swap_in_progress` (`Retry-After: 30`), never an empty list. The gates, the
membership check and screening of the sub-wallet, the reading and its bounds,
the per-client readings in flight and the rate limit (both shared with
`GET /shieldable` and the attestations: one budget) are those of the
attestation, and so are its transient answers (`503 OWN_FUNDS_UNAVAILABLE` with
`Retry-After` and the same `kind`s, for example `reading_in_progress`); the
final refusals of a reading are `403 OWN_FUNDS_REFUSED` (`history_too_long`,
`not_subwallet`, `subwallet_refused`, with `own: []`), and a request that is not
exactly `{subwallet}` is `400 OWN_FUNDS_INVALID`. It names no root, so no root
is read or asked, and it signs and records nothing: a quote is advice, the
attestation decides. Counters: `own_funds.quote.requests`, `own_funds.quote.ok`
and `own_funds.quote.refused.<kind>` (every kind above, and `invalid`).

## 9. Upgrades, rotation, leaving

- **Upgrade**: stage a new release directory from the reviewed commit, run
  `install-linux.sh` as root, run `--preflight`, then switch in one command:
  `systemctl stop redacted-node@<old>.service redacted-node@<old>.socket && systemctl start redacted-node@<new>.service`
  (the new service starts its socket first; requests that arrive while it
  starts wait on the socket), and move the enablement:
  `systemctl disable redacted-node@<old>.service redacted-node@<old>.socket && systemctl enable redacted-node@<new>.socket redacted-node@<new>.service`.
  Never run two services with the same signer keys: stop the old socket too,
  or a request can start the old service again.
- **From the TCP upstream** (releases before the socket unit, and the live
  relayer staged from `relayer-release`, which listen on `127.0.0.1:18082`):
  1. Stage the new release with your `runtime.json` changed: remove `"host"`
     and `env.PORT`, add `"socket": "/run/redacted-node/api.sock"`. Run
     `install-linux.sh` (as root) and `--preflight` as usual.
  2. As root: create the `redacted-node-api` group and add nginx's worker user
     (step 4 of section 2); copy the release's `redacted-node@.service` and
     `redacted-node@.socket` to `/etc/systemd/system/` and `systemctl daemon-reload`.
     The running instance is not touched by this.
  3. Replace the nginx location with the release's `nginx-private-api.conf`
     (`proxy_pass http://unix:/run/redacted-node/api.sock:/;`) and check it with
     `nginx -t`; do not reload yet.
  4. Switch: `systemctl stop redacted-node@<old>.service && systemctl start redacted-node@<new>.service && systemctl restart nginx`,
     then `systemctl disable redacted-node@<old>.service && systemctl enable redacted-node@<new>.socket redacted-node@<new>.service`.
     Relays are refused (502) from the stop until nginx has restarted.
  5. Check: `ss -ltn 'sport = :18082'` lists nothing; `stat -c '%U %G %a' /run/redacted-node/api.sock`
     prints `redacted-node redacted-node-api 660`; `sudo -u nobody curl --unix-socket /run/redacted-node/api.sock http://localhost/`
     fails with "Permission denied"; `GET https://<host>/private-api/relayer`
     answers through nginx.
  6. Rollback: `systemctl stop redacted-node@<new>.service redacted-node@<new>.socket`,
     put the previous nginx location back, `systemctl start redacted-node@<old>.service`
     and `systemctl restart nginx`. A TCP release ignores the socket its unit now
     also starts.
- **Attestation key**: `redacted-node rotate-attestation-key --runtime runtime.json --key-file operator.key --new-key-file attestation.key.new`
  writes the new key and sends `update {attestation_pubkey}`. Outstanding
  attestations become invalid at once and the running service stops attesting
  (key mismatch) until it restarts with the new key: install it as
  `/etc/redacted-node/attestation.key`, then restart.
- **Signer key**: fund the new account, `update --relayers` with the new list
  from the operator key, `link` from the new key, change `runtime.json`,
  stage, restart; then `unlink` the old key.
- **Endpoint or relayers**: `update --endpoint` / `update --relayers`.
- **Top up**: `bond --amount <base units>` (in the node's own bond currency).
  After a DAO bond-currency switch (k-network), `rebond` moves the bond before
  the grace period ends.
- **Leave**: `unbond` stops relaying at once, or standing by on standby; `claim` returns the bond after
  201,600 blocks (it stays slashable until claimed). `claim-rewards` pays
  credited node rewards (k-network), also after leaving.
- **Node mimir** (k-network): `mimir-vote --key pause_deposits|strict_screening|deposit_cap|pause_registrations|incident_mode --value N|none`
  from the operator key of an active node; `mimir-tally --key …` recounts.
  A value applies once two thirds of the active nodes (at least three) vote for
  it. The node reads the contract's `deposit_status` with its state: while
  deposits are closed (emergency exit, a guardian or mimir pause, or the cap of
  the current 600-block window) it stops attesting, and with
  `strict_screening` on it refuses degraded screening. `pause_registrations`
  (D2, a spam brake) refuses sponsored account creations only: the relay
  answers `503` `REGISTRATIONS_PAUSED` (`Retry-After: 300`) before any
  allowance or queue slot is spent. `incident_mode` (D10) makes new money wait
  `incident_delay_blocks` before admission; it gates nothing in the node. Both
  are shown on `GET /node` (`node_mimir`), in `status` and as the gauges
  `node.mimir_pause_registrations` and `node.mimir_incident_mode`. Relays and
  exits are never gated by these switches. A key this software does not know
  refuses the node-state reading (a switch is never silently ignored).
- **Delegation** (k-network phase B, off until the DAO switches it on):
  `open-delegation --commission-bps N` (at most 2,000) and `close-delegation`.
  With the switch on, `register` accepts an own bond from 10% of the minimum;
  the node can take a slot, or wait on standby for one, once delegations complete it.

## 10. Decisions taken in this package

| Question | Decision | Why |
| --- | --- | --- |
| How node features are enabled | Only `REDACTED_NODE_MODE=k`; everything else unchanged | The live relayer runs this code line against an instance without node state |
| The live line's registration limits | Merged (`regcap`: per-client daily cap, halt give-back, journal retention), plus a per-network cap: all /64s of one IPv6 /48 share four clients' worth | A routed /48 is 65,536 /64s: one holder took the whole daily budget with 100 of them, or filled the client table with invalid proofs (audit) |
| Screening outage | Degraded mode (the last verified Ozone snapshot plus 24 h of online verdicts) for deposit attestations only, marked degraded; funding transfers, shields and `GET /shieldable` refuse (`503`); the strict switch refuses attestations too. Exits are the exception (the row "Exits and screening freshness") | Node duty 1 allows degraded screening only for deposit attestations; the software had also let relays and payouts pass on a degraded snapshot (found while writing the docs). The code followed the rule, and exits then waited for a live verdict like everything else; now only what brings value in does, and a relay that is no exit can never be signed on a guess |
| Ozone online API | Template: snapshot-only while the signed snapshot is fresh (second opinion off): no screened address leaves the node, and the live API is asked only when the snapshot is stale or missing (an empty URL: never). Switched on (`REDACTED_SCREENING_OZONE_SECOND_OPINION=true`): asked about every address, only with signed answers bound to the node's question; the snapshot is then the backup and its flags are final; a clean verdict resting on it because the live API gave none is a fallback: a deposit approval on it is marked, strict refuses it | With the second opinion on, every depositor, withdrawal recipient, Spending sub-wallet and funding source this node screened went to the one central Ozone instance, early and from the node's address: more metadata than Private Mode should hand to one party by default. The signed snapshot screens locally; online checks are the operator's choice, and section 6 ("What Ozone sees") says what the instance then sees. Online answers are safe only when bound to the queried chain, a valid verdict and Ozone's default policy (audit) |
| Ozone answers "cannot screen" (4xx) | Refuse, never degrade | Launch kit: refuse when a chain cannot be screened |
| Snapshot age limits | 24 h fresh, 7 days hard maximum even when not strict, for everything but an exit (the row "Exits and screening freshness"); the configuration refuses more than 7 days; no age limit as a snapshot is loaded, from a mirror or from the cache after a restart | A snapshot must not age silently into irrelevance (the configuration accepted up to 30 days): the screener judges the age on every use. A limit at load would have dropped the cache of a long outage at a restart, and with it the list an exit is screened against |
| Exits and screening freshness | A withdrawal and a call of a Spending account (a relay made only of `withdraw` and `call_subwallet`; `transfer_to_subwallet`, shields, merges and account creations are not exits) are screened on the last verified snapshot however old it is, also under strict screening; a flag in it, or one Ozone returned online in the last 24 h, refuses; with no snapshot ever loaded and no live answer there is no list and the exit goes on; each such exit is recorded (`exit_stale_snapshot`, `exit_no_snapshot`), warned about, counted and shown on `GET /node`. `REDACTED_EXITS_REQUIRE_FRESH_SCREENING=true` restores the old rule | The public promise is that withdrawals are always open and that no vote or switch applies to them, and an Ozone outage closed them for about 14 days (a snapshot older than 24 h made them `503`, the heartbeat went on until it was 7 days old, and the contract's emergency exit opens 7 days after the last node activity). The node's policy stays: only the age of the list stopped counting for an exit. A call is an exit because the contract's emergency exit treats it as one (positions are closed and moved through it). Node duty 1 of the contract's node rules (`relayer-nodes.md`) says to refuse when Ozone cannot be reached: for exits this package no longer does, so that rule needs the same exception |
| Index modes | `REDACTED_NODE_INDEX`: `own` (the template), `providers` (two independent third parties that must agree; every deposit attestation degraded; own-funds attestations off unless the operator turns them on) or `none` (a light node: no own funds, deposits on the lists and degraded, `503 NODE_LIGHT`; shields screened only with a tracing RPC on any host, by their senders, and relayed without an own-funds attestation so that they wait in the admission window); each mode takes its own settings and refuses the ones of another | Not every operator can run a THORNode with a full index and a Midgard (THORChain's own charts ask for about three terabytes of disk), and Midgard has no first-sync source that works today. The tracing RPC and Midgard carry no proofs, so a third party behind them could let flagged value through: two that must agree remove one liar, not two that agree; the degraded mark says so on every deposit, where the network's `strict_screening` vote can act on it; own-funds attestations stay off because a false one is misconduct. A light node offers less and says so; it never screens on a guess. With a tracing RPC it screens a shield by its senders on any RPC because the return still waits in the window, where the other nodes can reject it: it relays one only while that window is in force, holds back what a full node holds back (only what a listed or unscreenable sender paid and what it was turned into), and never treats what it cannot read as clean (owner's decision of 2026-10-04) |
| Screening scope | Every address K lets an action reach, funding sources before shielding; THORNames refused except reviewed affiliates | Duty 2 and R4; a free exit is no way around screening; a name can be re-pointed after screening |
| Funding sources | Every credit attributed (transactions, THORChain payouts from its own records in the same events, sub-wallets followed), completeness checked by the balance, index reach, re-read trailing blocks and Midgard's transaction list; what nothing records is a credit naming nobody (held back); your own tracing RPC and Midgard | Review finding: swap payouts, one-hop laundering through another sub-wallet and a partial index each bypassed the first version; refusing unexplained funds outright would be another way to block a victim's shields |
| Shields with bad sources | Haircut accounting: shield at most balance minus held back (flagged credits, and unattributable ones beyond the dust allowance); the rest stays usable publicly; the UI is told the shieldable amount and the reasons | Refusing the whole shield let anyone block a victim's shields for good with dust from a flagged address, from more than 128 addresses, or with one swap from ADA/DOT/SUI/TAO |
| Dust | At most 1,000 base units per credit and 10,000 per sub-wallet, denomination and 14,400-block window; never for flagged credits | Ignored dust stays worthless (0.0001 of an 8-decimal coin a day and sub-wallet) while dust attacks change nothing; heights, not clocks, so restarts do not reset it |
| Which value a debit uses | Clean first (moves, shields, THORChain, contract calls); payments out (accounts, fees, contracts paid without running) held-back first | Held-back value stays put unless sent out deliberately; spending it publicly is its purpose; a call's fees never turn a swap of the shieldable part into a conversion |
| Conversions of held-back value | The sub-wallet's conversion share (largest held-back/spent proportion of its swaps and product calls) of every later product payment to it (or through it) is held back | Coins cannot be compared without prices, but proportions can; value can be parked in one product and paid back by another; holding back all later proceeds (the first version) let a later flag or a budget attack on 1 RUNE of a swap freeze everything the swap returned (review) |
| Counterparties inside contracts (review H2) | Accepted like AMM counterparties; product proceeds are attributed to the product and whoever paid into the paying message | Screening applies at the entry points; FIN names no counterparty; tainting trade partners would reopen griefing (section 6) |
| Who is a credit's source | Its sender and every account that signed the same message and put value into it; not signers that only ran it (relayer, keeper, co-signers), not payments an authz `MsgExec` bundled in; a module paying inside a user's message is a product | A keeper anyone can be, a co-signed transaction or a `MsgExec` bundle could otherwise taint or crowd a victim's own payouts for the price of gas (review) |
| Screening budget | The 128 largest credits per coin, every address each names (at most 8 per credit) | One credit with 128 co-signers filled a budget counted in addresses (review) |
| Debits outside transactions | Read from the blocks' own events (EndBlock); swaps of a secured asset still running are reserved (`swap_in_progress`) | THORChain's swap queue takes secured assets in EndBlock: unread, that laundered a flagged swap output or broke the reading for good (review) |
| A traced sub-wallet that cannot be read | Not traced (held back), not retried for 10 minutes (for a minute where `providers` dispute its history), attempts bounded | Anyone can make their own sub-wallet unreadable and pay a victim from it (review) |
| Stale readings | A shield's root must be known at the reading height; secured assets that swaps still running may take are reserved | Every sub-wallet action spends its one control note: the reading then holds all earlier actions, so none can use clean value the reading still counts; only the swap queue debits without a new action (review) |
| Refused vs. unavailable | `403` (another node will refuse too) vs. `503` with Retry-After (nothing signed, notes released) | Old clients read the 503 code as "nothing submitted" |
| Source check of a direct deposit (pass J) | Before signing, on a full screening of the depositor: its credits in the denomination, newest first, attributed from THORNode's records, bank sends, contracts' signers and swap inbounds, its own actions (swaps, liquidity and lending withdrawals, claims) followed 2 hops to what funded them, screened with the node's Ozone; flagged and unproven credits never cover the amount, and the deposit is refused as flagged only when `balance - flagged < amount` (30 days, 64 credits, 200 transactions, 32 blocks); an incomplete or over-bound reading is a transient `unscreenable`; degraded screening keeps its rules | The depositor's account alone said nothing of where its money came from (flagged ETH, `SECURE+`, a fresh thor1). No third party blocks a depositor by paying it (flagged dust, a flagged credit the deposit does not need). Nothing incomplete is a pass; a bound is on what the node reads, so another node may answer; a source is never screened on a degraded basis |
| Attestation expiry | Base height + 300, and never more than the contract's `max_attestation_validity_blocks` (600); the base height bounded by the verified node state and the time since, and by the independent failovers' lowest height; disagreeing sources sign nothing; own-funds attestations the same (and their root is read at that base height) | Launch kit R3; one `REDACTED_RPC` answer chose the base height, and with it when a screened attestation could be used (audit) |
| Deposits whose sender cannot take a refund | THORNode's module accounts refused (`403`, `kind: depositor_cannot_take_refund`, final); the rest documented for integrators (section 8) | Refunds only ever go to the sender. Module accounts are a precise class (no key, most of them blocked bank recipients). A keyless mapped account of an exec memo has no precise signal (its address is a hash of an unknown string; a fresh wallet looks the same), and cannot send a K deposit under THORNode 3.20.3 (the 250-byte memo cap): refusing on a guess would refuse ordinary new wallets |
| Value goes back to its sender (J3, G6) | The one exit of a secured coin (`SECURE-`) to a recorded Layer-1 sender of that coin, within what it paid in less what was already returned to it, is relayed although a list names the sender; nothing else in the relay; a sanctions listing (OFAC, EU, UK, the sanctions oracles, or a source that cannot be told) refuses it unless `REDACTED_RETURN_TO_SANCTIONED_SENDER=1` (default off); the decision is recorded as a return to sender and `GET /shieldable` says per sender what would pass | The owner's decision: the money goes back to its sender, no confiscation (the principle of the refund of a rejected deposit); before it every node refused the one action a pay-in account has for such value. A node operator may not be allowed to send to a sanctioned party, so that carve-out is the operator's switch, not the default. Value that came from other senders never goes to a listed one |
| Own value (D12) | Per denomination, each coin within the sub-wallet's own value at the reading height (and shieldable): own credits are the Reserve's own payouts (its funding, `transfer_to_subwallet`, and a withdrawal to its address, `action_kind` 1, anyone's note: a payment between Redacted users; a refund of a rejected entry stays foreign), THORChain payouts of its own actions (linked through THORNode's record to an inbound of its own and counted up to the priced value of that action's own input; unlinked: foreign) and the payouts of any contract in an action of its own (its own `call_subwallet`), capped since pass 14 (D12) at the market value of the own value it put into that contract and not yet had back plus 5 % of the one budget (unpriceable: nothing), unless the release's own-funds contract policy lists the contract as self-only (then the own proportion of what it put in, however large the gain); a user-priced claim (FIN's `order.withdraw`) is capped whatever names it; a debit takes own value first; held-back value is foreign; a contract paying inside someone else's transaction, a direct send, a refund, another sub-wallet, an inbound from another chain and any clean third party are foreign (never a refusal of the rest); a flagged sub-wallet holds back everything in it; a running swap is a transient `503 swap_in_progress`, on a relay too | Node duty 11 and "When in doubt, count it as foreign": a false attestation is misconduct, a refusal only makes the return wait. Screening-clean outside value is new money, and only it waits; value that passed the Reserve (a payment between Redacted users) or that the account itself earned (gains) does not. No list of products to keep: the own-action guard and the own proportion hold for every contract. The owner dropped the cap on the premise that Ozone traces rigged trades; it cannot trace a limit order's fill, and value can move between two accounts only where users choose the price, so those contracts keep their guard: they are data, not code, behind one switch |
| Own funds on a light node (2026-10-07; replaces "without a price" of 2026-10-06) | A light node with a tracing RPC attests own funds only on a basis it can trust the RPC on (`own_funds_rpc`): its own (this host or a private network, or `REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true`) or two on different hosts that must agree on every own-funds reading (`REDACTED_SCREENING_TX_SEARCH_RPC_2`); otherwise own funds are off (`own_funds_attestations` in `off`), and `REDACTED_LIGHT_OWN_FUNDS=true` without a basis is refused. It reads them with the full node's rules and caps, priced by THORNode's own pool depths at the bucket ends around a payout (`abci_query` `/types.Query/Pools` over the tracing RPC, `index.own_funds: "thornode"`), recorded every 600 blocks under the state directory for 400 days; a swap's output is own up to the market value of its own input and 1 %, the excess foreign; a sample neither the recordings nor THORNode has prices nothing and that payout waits; each reading must match `REDACTED_RPC`'s balances at its height; shadow mode compares it with a Midgard's priced reading; no uncapped path remains | The auditor's two risks of the 2026-10-06 basis, approved by the owner: a third party's tracing RPC that forges or hides an event could make foreign value look like the Reserve's funding and pass at once, and without the 1 % cap value moved through a pool into the account's own swap passed at once. The owner's rule stays: own money always returns at once (also for trading users, whose payouts in another denomination now have a price), only foreign money waits or is checked. Off switches: `REDACTED_LIGHT_OWN_FUNDS=false` per node; node vote `incident_mode=1` or the guardian's incident mode closes the own-funds fast path for the whole network |
| Known root of an own-funds attestation (D12c) | Signed only while the shield's root is a known root: in the sub-wallet's reading (as for a relayed shield) and, at the height it signs at, on `REDACTED_RPC` at that pinned height and confirmed on an independent failover where one is configured; `403 root_not_known` when it is not, `503 chain_unavailable` when it could not be read or confirmed, `503 reading_in_progress` when the reading does not reach it yet | Node duty 11: the digest names the control note and the root, but the contract cannot see when a node signed. A root that was not yet known when signed is a note that did not exist, the one the account's next action creates: its nullifier is known in advance, and the attestation would fit a return after the account moved its own funds out and took in someone else's. The reading must hold the action that created the note, or the owner could act between the reading and the signature |
| Own-funds attestations at relay time | The relaying node re-checks the attested condition on the shield's own reading and refuses (`403 OWN_FUNDS_REFUSED`) when it no longer holds; the failed-relay intent leaves the attestation out | The v3 attestation fits only the account's next action, but the contract cannot see when a node signed: a second line against a node that signed under a root it did not know. The attestation is not part of the proofs: anyone can add, drop or replace it |
| Startup | `--preflight` refuses unless the node is active or on standby (D16), all signers linked and the key registered; the service refuses a different digest and otherwise starts closed until ready | R5 and "refuse to relay": a node never relays what the contract would refuse, and `GET /node` stays up |
| Standby (D16) | A registered node with the minimum stake outside the active set starts, sends heartbeats and relays, attests, quotes and votes for no one (`503 NODE_STANDBY`, no `Retry-After`, nothing read or signed first); it serves as soon as a reading shows it active | The contract refuses a non-active node's relays, attestations and votes; a client moves to another node, and the node is ready the moment a churn gives it a slot |
| Runtime node gate | Per signer, re-read every 15 s, 5 min grace | One unlinked signer does not stop the others |
| Node queries a contract says it lacks | Required on the pinned K-network build (an error fails the reading; since D16 `churn_status` is one of them); elsewhere asked again on every reading, counted and logged when absent | One matching RPC error disabled node mimir and `deposit_status` for the life of the process, with chain-demanded strict screening and the deposit gates (audit) |
| Heartbeats | From a linked signer's own queue, only while serving or waiting on standby ready to serve; at most half the churn's ready window after the last activity (2,400 blocks at launch, read from `churn_status`), under the configured ceiling (4,800, at most 12,000) and half the emergency-exit window; one early in every reward epoch for an active node; one inside the last ready window before each churn's due height | R6, duty 5, k-network stipend presence (N4), D16 review O1: a heartbeat only once the ready window had passed left a gap in every cycle in which a churn moves the node out; an idle node can be evicted after 201,600 blocks |
| The churn crank (D16) | From one of the node's linked signers in turn, active or on standby, when `churn_status` is due: after a random 0 to 30 s and a second reading; exactly `{"node":{"churn":{}}}`, alone, zero fee, K-mode signers only, no switch; "the churn runs once per interval" and a lost same-block race are normal answers | Anyone may send it and the rotation must not wait for third parties; nodes rarely send in the same block; the gate lets exactly this message through, as it does the heartbeat |
| Credentials | Every signer, the attestation key, the Ozone key and (read only for the operator vote sender) the operator key via `LoadCredential=`, empty `SetCredential=` defaults for optional ones | R2: no hand-made drop-in |
| Reject votes | Automatic on a flag only, from a linked relayer account by default; the operator key only when configured; `off` records and alerts; a shield only when it took flagged value; recorded before sending | D10/D10b and launch kit N1 (the operator key stays off the relay host); griefing-safe; duty 4 |
| Upstream between nginx and the node | A Unix socket held by `redacted-node@<id>.socket` (mode 0660, group `redacted-node-api`), no TCP port | A loopback port is free while the node is down or starting: any local account could take it and receive every request with the user's address, and any local process could connect and choose its own `X-Forwarded-For` (audit) |
| Downstream TLS in front of nginx | `REQUIRE_HTTPS=true` pinned in the packaged runtime: `421 {"kind":"https_required"}` for a request whose trusted `X-Forwarded-Proto` is not `https`; a loopback development exception exists but the packaged runtime refuses it; `nginx-private-api.conf` carries `Strict-Transport-Security`; `nginx -T` is the operator's join-time check (section 2 step 5) | Nothing in this repository could previously check that an operator's out-of-repository nginx server block actually terminated TLS before proxying here: the source-level assumption was never verified, rendered or tested (audit vn35) |
| Ozone API-key header name | Pinned to `authorization` in the packaged runtime unless `REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE=true` also acknowledges a different one; the service itself refuses a hop-by-hop header, `Host`, `Cookie` or `Proxy-Authorization` regardless | An operator-configurable header name reached `createOzoneClient` unpinned by `checkRuntime`: a silent runtime.json edit (operator or pre-deployment) could move the live Ozone credential to any header (audit vn36) |
| Release contents | The import closure, proven by a test | R8: `feePolicy.ts` was missing |
| Producer URLs | https; plain http to this host only per setting (`…_ALLOW_LOOPBACK_HTTP=true`) with a warning at every start; `REDACTED_RPC` checked in every start path; a single-tenant host | A loopback port has no owner identity: any local account holding it while the producer was down was trusted as Ozone (and got its API key), Midgard, the tracing RPC or a read failover, and `REDACTED_RPC` had no check at all (audit) |
| Recovery reads (`/tree`, `/notes`, `/nullifiers`) | Not served in K mode; elsewhere read at one pinned height that every answer names, pages checked for contiguity against the tree at that height | The K client never calls them (it reads the contract through two independent LCDs); a node could only repeat `REDACTED_RPC`'s unproven answers, from unknown and different heights (audit). `/tree` is not an independently verified root, and no root commits to the nullifier list |
| Signing chain id | `REDACTED_CHAIN_ID` and the primary's account data as explicit signer data for every signature (the re-sign keeps the first account number); start and every signature refused while `REDACTED_RPC` reports another network; the submission gate verifies each signature against `REDACTED_CHAIN_ID` and the pinned account number | cosmjs took the chain id from `REDACTED_RPC`'s first status answer and kept it: one forged answer made every later signature of that signer invalid until a restart, heartbeats included (audit) |
| Who decides a relay's outcome and strict screening | `REDACTED_RPC` and, where configured, an independent https read failover on another host that must agree (landed, failed, expired; strict screening, assumed on when they disagree or the failover does not answer); without one the status says `primary_only` | `REDACTED_RPC` alone could report a relay landed that never reached the chain, settle one as expired while holding its signed bytes, or switch strict screening off (audit) |
| Who installs a release | Root; the whole release (Node.js runtime and `node_modules` included) and the directories above it stay owned by root and writable by no other account; `install-linux.sh`, the service and `redacted-node` as root refuse anything else | Root runs `redacted-node` from the release, and the runtime and `node_modules` are not in the manifest: installed as the service account, they were that account's to change (audit) |
| Fee checks | The one fee rule and the DAO discount table, exactly as the contract binds them (`feePolicy.ts`); a config with a per-product registry refuses to start | D0/D2: the registry, its adapters and FIN execution settlement are gone from the contract |
| Operator tool | Prints the exact message first; dry run; confirmation; keys only from private files | R1; the operator key stays off the relay host |

## 11. Not in this package yet

- The reach of an own index's history against what a direct deposit's source check
  reads. A THORNode that was started from a pruned snapshot holds no block before
  its first one (`earliest_block_height` in its `/status`) and answers a query over
  older blocks with what it has, without an error. A shield is safe from that,
  since a sub-wallet's creation must be in the index (`index_incomplete`
  otherwise), but the node does not compare that first block with the 30 days a
  direct deposit's source check reads back, nor with the creation of a contract
  whose earlier payments it follows, however long ago, on an own index
  (`providers` does both). Start an own THORNode from a snapshot whose history
  covers them, or wait it out; `packaging/box`'s `install.sh status` shows the
  first block and compares it with the window and with the K proxy's creation.
- Two kinds of payment that a history cut off at its start can still hide from
  `providers`. The source check holds the providers to a contract's whole life,
  since what a depositor paid into it is read however long ago (section 6, "Index
  modes"). An address can be worked out before the contract is instantiated and
  paid early: that payment lies before the creation, and a provider whose history
  starts after it does not show it. A module account that paid the depositor has
  no creation at all, so what the depositor paid it is read as far back as the
  providers go and is not compared with their first block. In both a payout can
  read as the contract's or the module's own where the history that says
  otherwise is not in the index. Only an index that holds every block from the
  start of the chain closes them.
- Funding-source limits that remain. Since the owner's decision of 2026-09-28
  (resume, don't fail; hold back, don't block) no count, budget or cap on a
  history refuses a sub-wallet's shields: long histories are read over several
  readings, transactions and blocks beyond the caps are withheld, and
  Midgard's bound holds back what it could not check (section 6, "Reading
  cost"). What still ends as `history_too_long`: more than 1,000 denominations
  in the balance (anyone can send that many tokens: a `balances` read by
  denomination is not done here); a flood that leaves more than 100,000
  retained entries once compacted (the identities of withheld transactions
  since the last complete reading, about 100,000 transactions, or the owner's
  own debits and Reserve payouts); and a transaction whose own tracing-RPC
  answer exceeds 32 MiB when it is the first of its query (its total is then
  unknown; a later one is skipped and held back). A Midgard-listed transaction
  the index never delivered (such a skipped one) is `index_incomplete`. While
  Midgard's bound is reached within the swap window, secured assets are held
  back as `swap_in_progress`, the owner's Reserve-funded ones included; the
  native denominations are not. A flood sustained at more than a reading's
  budget per request interval keeps the reading in progress while it lasts.
  The funds stay usable, and can leave publicly and come back through an
  attested deposit. Asking Midgard by transaction id or height range instead
  of paging by address (for running swaps and the transaction cross-check)
  would remove the Midgard hold-back; it is not done here. Payouts are
  attributed from the blocks' own events. More than `…_MAX_SUBWALLETS` other sub-wallets whose payments rank higher
  than the owner's own ones push those out of tracing: what they paid is held
  back (`unfollowed_subwallet`). Payments rank by their largest single coin
  amount compared as raw numbers across denominations, so a token of no value
  with a huge amount ranks first: crowding takes about 15 sub-wallets of the
  attacker's, each paying the victim. Checkpoints are not persisted across
  restarts (a restart only costs a full reading).
- Mapped accounts of hashed chains (Ozone upstream): THORNode runs an `x:`
  exec memo's call as the Layer-1 sender's mapped account, which for XMR, SOL,
  XRP, TRON, TAO and DOT is the first 20 bytes of SHA-256 of the address
  string. No THOR lookup derives it (the same-key twins above cover EVM and
  Cosmos bytes only), so a THORChain account THORNode runs for a listed
  address of those chains is screened only as itself. It is inert today for
  depositors (a K deposit does not fit THORNode's 250-byte memo, and a hashed
  account has no key; section 8, "Integration notes") and for funding sources (such credits are attributed to
  the Layer-1 sender, above), but it matters for relay destinations that name
  such an account. Ozone publishing `thor:` keys for the mapped accounts of
  listed addresses (a mapped-account twin next to its key twins) closes it for
  every lookup without a node change; it is not built here.
- Funding-source answers carry no proofs (follow-up design): the tracing RPC's
  balances, `is_known_root`, `is_subwallet` and contract info are ABCI
  queries without proofs (cosmjs sends `prove: false`), and its transaction
  and block-event indexes cannot be proven complete by any proof. This
  package enforces what it can: your own RPC and Midgard (above), index reach
  at the reading height, the checkpoint's trailing 100 blocks read again, no
  negative sub-wallet answer kept past one reading, Midgard's transactions
  checked against the index, and payouts attributed from the chain's own
  records. Still to do: verify balances, `is_known_root`, `is_subwallet` and
  contract info with ABCI proofs against light-client-verified headers
  (CometBFT light client, trusted from the node's own validator set), or ask a
  second, independent producer at the same height and refuse on any
  difference; compare the index's per-height transaction counts with the
  headers over the whole history (gaps below the trailing margin); and ask
  Midgard by transaction id. Payouts with no `outbound`,
  `secured_asset_deposit`, `rune_pool_withdraw` or `tcy_unstake` record in the
  same events are held back as naming nobody. A swap Midgard omits entirely is not reserved
  (`swap_in_progress`): your own Midgard is the control for that.
  With the snapshot stale or missing (online screening only), one reading can
  ask Ozone about up to 4,096 addresses, and failures there pause online
  screening for every request for a while: keep the snapshot fresh.
- Infrastructure the node needs and this package cannot provide: your own
  THORNode whose transaction index and index of blocks' own events cover every
  sub-wallet from its creation, your own Midgard in sync, Ozone's published
  snapshot key, the TLS-terminating nginx listener itself in front of
  `publicPrefix` (the service refuses a request that did not reach it, and
  `nginx -T` at join time, section 2 step 5, is the check that the listener is
  really there — but the physical listener is still yours to run), and a
  K instance (not instantiated yet). The release tooling
  (`relayer-release`) still has to adopt `packaging/` (node CLI, credentials,
  runtime template).
- The vendored Ozone client is ozone-next commit 5950b95 (its client sources
  are unchanged since 85388f0; each file names its upstream SHA-256), with
  multi-part snapshot payloads (parts of at most 3.5 MB, each size- and
  hash-checked, the whole payload checked again) covered by a test;
  re-vendor from the released commit before launch.
- Guardian actions are the DAO's and the guardian's own (`set_guardian`,
  `guardian_pause`, `guardian_unpause`); the node only honours the pause.
- Quote reads (`quote_call_fees`, which queries each target's code id while
  the discount table has a `code_id` entry) may need an RPC with a higher
  query gas limit (launch kit R13); switch-over tooling outside this
  repository (R12).
- Reject-vote evidence is what the screening gives: the flagged address, its
  role, the basis and Ozone's reference (its list sources, or the snapshot
  version with the reason codes). The vendored Ozone client returns no entity
  name or incident text beyond that. For a shield with several flagged funding
  sources the vote cites one of them: the accounting knows how much flagged
  value the shield took, not from which source. Value held back for other
  reasons (unscreenable, converted) never leads to a vote.
