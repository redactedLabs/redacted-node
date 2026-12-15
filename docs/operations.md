# Redacted production operations

The production protocol treats PostgreSQL as a disposable cache of public commitments, encrypted
notes, and roots. It does not store owner keys, scan keys,
plaintext notes, witnesses, proofs, wallet mappings, or request IP addresses.
The browser verifies the cache against the contract root and automatically
rebuilds directly from the contract after a gap, stale root, backend failure,
or complete database loss.

What this service can and cannot vouch for: its recovery reads (`/tree`,
`/notes`, `/nullifiers`, legacy mode only) and the indexer come from
`REDACTED_RPC` alone, without proofs. Each answer is read at one pinned height and
names it (`height`); pages are read at the height the client passes (the one
its `/tree` answer named) and refused (`502`) unless they start right after
`start_after`, run without a gap or reordering and stay below the tree's count
at that height. That makes the answers consistent with each other, not
authentic: `/tree` is `REDACTED_RPC`'s answer, not an independently verified root
(a dishonest or forked `REDACTED_RPC` can serve a self-consistent forged tree and
notes), and no root commits to the nullifier list at all, so `/nullifiers`
cannot be checked against any root. A browser that needs more must compare the
root with an independent source (another provider's `is_known_root`, several
nodes) and read nullifiers from more than one. A K node serves none of these
routes: the K client reads the contract through two independent LCDs.

## Relayer boundary

`REDACTED_RELAYER_KEY` is a dedicated gas-only account. It must not be shared with a
contract administrator, deployer, fee collector, or database account. The
contracts expose no administrator withdrawal path. Every value-moving
field, output ciphertext, relayer address, fee, and expiry is bound into the
Groth16-authorized action hash before the relayer sees the request.

At startup, the service reads `call_relayer_fee_caps` from the same proxy config
query used to attest the pinned deployment. Each configured denomination permits
a `call_subwallet` relayer fee up to its absolute cap, including calls with
funds in another denomination (on a legacy deployment also calls with no
attached funds; under the one fee rule a call that attaches no coins carries no
relayer fee at all, see "Protocol fee policy"). Unlisted denominations retain
the 10% limit on call funds of that denomination; omitted caps mean no overrides.
Other actions keep their existing fee rules. Invalid cap configuration prevents
startup. `/relayer` publishes these attested caps as coin objects for discovery;
clients must verify the actual contract config before constructing a proof.
There is no environment or request override for the contract caps. Minimum fees,
explicit sponsorship, simulation, and request limits continue to apply.

Before broadcasting, the relayer simulates the complete outer Wasm transaction,
calculates its fee, and verifies that its own bank balance covers that exact fee.
Insufficient funds, malformed balances, and balance-query failures prevent
submission. This check does not query a public owner's balance or assume a
subwallet Gas Tank. It is a preflight snapshot; concurrent spending can still
change the available balance before the chain processes the transaction.
Operators must set `REDACTED_RELAYER_GAS_PRICE` to meet the chain's current
`WasmMinGasPrice`: successful simulation does not prove that CheckTx will accept
the configured price. The service does not discover or adjust that minimum.
In K mode (`REDACTED_NODE_MODE=k`) the price is not the operator's choice: every free
action is sponsored, so the service refuses to start unless it is `0rune` and
every node signer refuses to sign with any other price, whether or not it was
started through the release bootstrap.

A relayed transaction that fails on-chain retires its messages: the same
message (whatever proof encoding carries it, alone or in a bundle) is refused
with `409 RELAY_INTENT_FAILED` until its expiry height has passed, also after a
restart (`REDACTED_RELAYER_FAILED_INTENT_JOURNAL`); a retry needs a new proof.

`REDACTED_RPC` and every read failover (`REDACTED_RELAYER_READ_FAILOVER_RPCS`) must be
https, without credentials, query or fragment; plain http to this host only
with `REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true` (or
`REDACTED_RELAYER_READ_FAILOVER_RPCS_ALLOW_LOOPBACK_HTTP=true`), which the service
warns about at startup: whichever local account holds that port is trusted as
the chain, so do that only on a host without untrusted local accounts.

A relay's outcome is `REDACTED_RPC`'s answer only when no independent read failover
is configured: with one (https, on another host than `REDACTED_RPC`) the relay is
reported landed or failed only when that failover shows the same transaction
at the same height with the same code, and settled as expired only when it
also reads every nullifier unspent; until then the outcome is unknown (`202`)
and reconciled later. `GET /relayer` names which applies
(`outcome_confirmation`). Configure one from another provider.

Signatures name `REDACTED_CHAIN_ID` (explicit signer data: the account number and
sequence come from `REDACTED_RPC`, the chain id never does). The service refuses to
start while `REDACTED_RPC` reports another network, and refuses to sign (`503`,
`kind: chain_unavailable`) while it does; the release's submission gate
verifies every signature against `REDACTED_CHAIN_ID` and the signer's account number.

Keep the default message/call/simulation/rate limits. Explicitly sponsor only:

```
create_subwallet,merge_reserve_notes,shield_from_subwallet
```

These maintenance actions have no contract fee field. If sponsorship is
unavailable, the UI may offer a clearly disclosed self-submission path; this
retains custody but links the public sender to that transaction.

Without `REDACTED_NODE_MODE=k` (off mode) the relayer screens nothing: no address,
no funding source of a shield, no deposit switch. Sponsoring these actions in
off mode is valid only against the legacy proxy (the live test instance),
which has no node network. Against a K proxy the K contract takes them only
from an active node's accounts, and those must screen: the service reads the
proxy at start and refuses to start in off mode when it answers
`node_registry {}` (fixed text `Mode: ...`, also from the release bootstrap),
and it reads the proxy again every five minutes: once the proxy answers as a K
proxy, every relay is refused (`503`, `kind: node_mode_required`) until the
node restarts in K mode.

### Protocol fee policy

The startup attestation decides the mode. A proxy config without
`fee_policy_version` (the legacy deployment) keeps the exact previous
behavior: `fee_authorization` is refused as an unknown field (400), and the
relayer reads no fee policy. A config with `fee_policy_version` has the
contract's one fee rule (the audit-fix build, contract-k-audit-fixes
`docs/FEE_POLICY_AND_UPGRADES.md`) and enables fee checks for every signer,
primary and additional:

- The rule: a Spending call (`call_subwallet`) pays `protocol_fee_bps` of every
  coin it attaches, lowered per coin by the DAO's fee-discount table
  (`fee_discounts`, at most 32 entries, the lowest matching rate wins), rounded
  up per denomination; a withdrawal pays `withdraw_fee_bps` of its spend
  amount, rounded up (0 at launch); funding a Spending account is free.
- `withdraw`, `transfer_to_subwallet` and `call_subwallet` (single relays and
  both messages of a funding bundle) may carry the proof-bound
  `fee_authorization`: the fee-policy version, `protocol_fee_bps`, the exact
  debit list and the discount table exactly as `config` shows it (omitted
  while empty). The relayer never edits, adds or strips it and never charges
  a fee.
- Each message's authorization is checked against the current attested
  config in the preflight pool and again in the signer queue before
  simulation. The config read re-checks the pinned code IDs, checksum and
  admin. From version 1 on, a withdrawal must bind exactly its withdrawal
  fee (`[ceil(spend x withdraw_fee_bps)]` or `[]`) and a call exactly the
  contract's own `quote_call_fees` answer, whose `policy_version` must be the
  config's `fee_policy_version`; funding may omit the debit list but never
  lists one. At version 0 an action may omit the authorization. A moved
  policy (version, rate, withdrawal rate or discount table) answers
  `409 {code: "STALE_FEE_POLICY"}`; so does a chain simulation that reports
  the contract's stale-authorization error.
- Withdrawals, funding transfers and calls that attach no coins carry no
  relayer fee (the contract refuses one: `FeeFreeActionRequiresZeroRelay`);
  such relays are refused as invalid (`400`) before anything is simulated, and
  a node sponsors them.
- `create_subwallet` carries no `salt`: the contract derives the sub-wallet
  address from the consumed note's nullifier (D2). A body that still carries
  one was proven for an earlier build and is refused (`400`).
- A config that still carries a per-product fee registry (`fee_rules`, an
  earlier build) is refused at startup: this relayer no longer reads one, and
  FIN execution-settlement proposals (`FIN_FEE_REVIEW_REQUIRED`) no longer
  exist.
- `/relayer` adds `protocol_fee_policy` (version, both rates, the discount
  table and the collector; all other fields unchanged) and
  `Cache-Control: no-store`; it answers 503 when the policy cannot be read.

`REDACTED_RELAYER_FEE_POLICY_CACHE_MS` (default `2000`, `0` disables, at most
`60000`) lets relays within that window share one attested config read.
Quotes are never cached, and a stale verdict is confirmed by a fresh read.
Migrating the proxy changes its code ID: update the pins and restart.

### Relayer nodes (K mode)

`REDACTED_NODE_MODE=k` switches on everything the K contract's node rules need
(screening, haircut accounting of shields with `GET /shieldable`,
deposit attestations, own-funds attestations of returns (D12,
`POST /own-funds-attestation`), the node gate, heartbeats, `GET /node`); see
`docs/node-operator.md`. Unset, the relayer behaves exactly as described above,
screens nothing, and runs only against the legacy proxy (see the sponsorship
caveat above).

## Database-loss drill

1. Stop only the production indexer/relayer instance; do not change the chain.
2. Snapshot operational logs and record the latest contract height/root.
3. Replace the cache with a fresh empty database and apply the Prisma schema.
4. Start the indexer without a relayer key and wait for its sequential rebuild.
5. Compare its latest index/root to direct smart queries.
6. In a clean browser profile, import a test recovery package and confirm all
   reserve/control notes and every subwallet are recovered directly from chain.
7. Delete or corrupt one cached row and confirm the browser rejects the cache
   and falls back to a full direct scan.
8. Restore the gas-only relayer key, simulate a bounded sponsored action, then
   enable relay submission.

Never restore private user material into the database: none is required for
recovery. A database backup is useful for availability, not for custody.
Run production against a dedicated fresh database. Do not point the production
processes at the earlier demo database: that database may contain historical
public-wallet/private-account mappings even though the production entrypoints
never read or mutate those tables.

## Clean initial launch

The earlier deployment is treated as a demo/beta and is not upgraded or
imported. Upload the reviewed proxy and sub-wallet code, instantiate a fresh
proxy with the production ceremony verification keys, and start indexing at
that height. Historical demo balances and sub-wallet associations are not
claimable through the production ABI. Any demo funds must be withdrawn through
the existing demo interface before it is retired. Archive or delete its mapping
database only under the project's separately approved retention process, and
scrub it first (below).

### Demo database scrub (before any archive, copy or hand-over)

The V1 demo stored spend-capable material: each account's proof secret in
`accounts.secret` (plaintext in early builds, later AES-256-GCM output next to
the wallet signature it is keyed from, `encryption_key`), and EVM-era sub-address
private keys in `accounts.sub_address_key`. The migrations remove them only with
`ALTER TABLE ... DROP COLUMN` (`20251009065316_init`,
`20260825000000_remove_custodial_secrets`), which is a catalog change: every
existing row keeps the bytes until the table is rewritten, and older row
versions, freed pages, pre-drop WAL, physical base backups and volume snapshots
keep them regardless. A logical dump taken after the drop omits dropped columns;
a physical copy does not.

1. Retire demo funds first, through the demo interface (above).
2. Check what is left, printing counts only, never values: which of
   `20251009065316_init` and `20260825000000_remove_custodial_secrets` ran
   (`_prisma_migrations`), which of `secret`, `encryption_key`,
   `secret_encrypted` and `sub_address_key` are still visible or dropped
   (`pg_attribute.attisdropped`), and, for any still visible, how many rows are
   non-empty. Run the missing removal migration if a column is still visible.
3. Rewrite the table so no row keeps a dropped column's bytes: `VACUUM FULL
   accounts;` (it takes an exclusive lock and writes a new file), or better,
   restore only the tables and columns that are still needed into a fresh
   cluster on new storage with a logical dump and drop the old cluster.
4. Destroy every copy made before the rewrite: WAL archives from before it,
   physical base backups, host and provider volume snapshots, earlier
   `pg_dump` files and the phase-1 encrypted backup. Destroy the old volume
   (or cluster) itself.
5. Keep, if the retention process keeps anything, only a logical dump taken
   after the rewrite, and record what was destroyed and when.

## Before the source is published (open-source checklist)

The repository's history contains the V1 era: a committed V1 relayer signing
key (`RELAYER_KEY` in the V1 `.env.example`, a file of that name that
the present template replaced; six commits from `98dcd90` to `fa071b7`) and the V1 stealth-encryption salts (`IV_SALT`, `KEY_SALT`, from
`fdaedef`). The dormant V1 code itself is no longer in the tree
(`npm run check:release-artifacts` refuses its return), but removing files
removes nothing from history.

- Publish the node software from a fresh, squashed history that contains no V1
  commit (for example a new repository initialised from a reviewed tree), never
  by opening this repository or pushing its history to a public remote.
- Treat the V1 relayer key and the V1 salts as known to everyone who has had
  access to this repository (its collaborators, reviewers and every clone):
  sweep any funds and revoke any role, grant or contract permission the key's
  accounts (thor and sthor) hold, never reuse it, and rotate anything still
  using the salts. Ciphertexts already on chain stay decryptable by anyone with
  the salts: rotation cannot recall them.
- Run a full-history secret scan (`gitleaks detect --log-opts=--all`, full
  clone depth) on the history to be published, with a reviewed baseline.
- Whether the owner rewrites this repository's own history is a separate
  decision; if so, every existing clone must be replaced.

## Mainnet gates

- exact contract/UI/backend/API commit hashes recorded;
- production Groth16 artifacts generated by an independent multi-party Phase 2
  ceremony and checksum-pinned in the UI manifest;
- fresh-instantiation and database-loss drills rehearsed in an isolated environment;
- independent audit covers the exact commits and production verification keys;
- deployer, fee collector, gas relayer, database, and CI credentials separated;
- proxy/sub-wallet code IDs, the immutable sub-wallet WASM checksum, and the
  exact expected upgrade admin pinned and attested at service startup (on the
  K network since D13 the upgrade timelock, never the DAO core); `none` is
  required after ClearAdmin;
- monitoring alerts on root/index divergence, repeated relay rejection, gas
  exhaustion, and any unexpected contract upgrade.

Do not enable production deposits until every gate is signed off.
