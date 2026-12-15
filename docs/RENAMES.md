# Renames: the node software without a product version

The node software no longer carries "v2" in anything an operator or an integrator sees. This file is the
record of what each name was and is, for operators who know the earlier ones. It names the old names by
design; leave it out of a published tree if that tree should not mention them.

No old name is read any more: a node configured with an earlier setting name does not pick it up (it refuses
to start where the setting is required, or runs with the default where it is optional).

## Settings (environment, `runtime.json`, `.env.example`)

Every setting `V2_X` is `REDACTED_X`. The three chain settings that carried the version as a suffix follow the
same rule (`RPC_V2` is `REDACTED_RPC`, and so on), and so does the loopback switch derived from a setting's name
(`<SETTING>_ALLOW_LOOPBACK_HTTP`). 104 settings in all. None of the new names meets an existing `REDACTED_*`
name (the only other in the tree is `REDACTED_TEST_SOURCE_DIR`, which the packaging tests read).

### 1. The chain, the proxy and the pins that attest it

| Old | New |
| --- | --- |
| `CHAIN_ID_V2` | `REDACTED_CHAIN_ID` |
| `V2_EXPECTED_PROXY_ADMIN` | `REDACTED_EXPECTED_PROXY_ADMIN` |
| `V2_EXPECTED_PROXY_CODE_ID` | `REDACTED_EXPECTED_PROXY_CODE_ID` |
| `V2_EXPECTED_SUBWALLET_CODE_CHECKSUM` | `REDACTED_EXPECTED_SUBWALLET_CODE_CHECKSUM` |
| `V2_EXPECTED_SUBWALLET_CODE_ID` | `REDACTED_EXPECTED_SUBWALLET_CODE_ID` |
| `PROXY_V2` | `REDACTED_PROXY` |
| `RPC_V2` | `REDACTED_RPC` |
| `RPC_V2_ALLOW_LOOPBACK_HTTP` | `REDACTED_RPC_ALLOW_LOOPBACK_HTTP` |

### 2. The relayer: signer keys, gas, limits, read failovers

| Old | New |
| --- | --- |
| `V2_MAX_CIPHERTEXT_BYTES` | `REDACTED_MAX_CIPHERTEXT_BYTES` |
| `V2_RELAYER_ADDITIONAL_KEYS` | `REDACTED_RELAYER_ADDITIONAL_KEYS` |
| `V2_RELAYER_EXPIRY_SETTLE_MARGIN_BLOCKS` | `REDACTED_RELAYER_EXPIRY_SETTLE_MARGIN_BLOCKS` |
| `V2_RELAYER_FAILED_INTENT_JOURNAL` | `REDACTED_RELAYER_FAILED_INTENT_JOURNAL` |
| `V2_RELAYER_FEE_POLICY_CACHE_MS` | `REDACTED_RELAYER_FEE_POLICY_CACHE_MS` |
| `V2_RELAYER_GAS_MULTIPLIER` | `REDACTED_RELAYER_GAS_MULTIPLIER` |
| `V2_RELAYER_GAS_PRICE` | `REDACTED_RELAYER_GAS_PRICE` |
| `V2_RELAYER_GLOBAL_REQUESTS_PER_MINUTE` | `REDACTED_RELAYER_GLOBAL_REQUESTS_PER_MINUTE` |
| `V2_RELAYER_KEY` | `REDACTED_RELAYER_KEY` |
| `V2_RELAYER_MAX_CALLS` | `REDACTED_RELAYER_MAX_CALLS` |
| `V2_RELAYER_MAX_MESSAGE_BYTES` | `REDACTED_RELAYER_MAX_MESSAGE_BYTES` |
| `V2_RELAYER_MAX_PENDING_PER_CLIENT` | `REDACTED_RELAYER_MAX_PENDING_PER_CLIENT` |
| `V2_RELAYER_MAX_QUEUE_DEPTH` | `REDACTED_RELAYER_MAX_QUEUE_DEPTH` |
| `V2_RELAYER_MAX_QUEUE_WAIT_MS` | `REDACTED_RELAYER_MAX_QUEUE_WAIT_MS` |
| `V2_RELAYER_MAX_SIMULATED_GAS` | `REDACTED_RELAYER_MAX_SIMULATED_GAS` |
| `V2_RELAYER_METRICS_INTERVAL_MS` | `REDACTED_RELAYER_METRICS_INTERVAL_MS` |
| `V2_RELAYER_MIN_EXPIRY_BLOCKS` | `REDACTED_RELAYER_MIN_EXPIRY_BLOCKS` |
| `V2_RELAYER_MIN_FEES` | `REDACTED_RELAYER_MIN_FEES` |
| `V2_RELAYER_PREFLIGHT_CONCURRENCY` | `REDACTED_RELAYER_PREFLIGHT_CONCURRENCY` |
| `V2_RELAYER_PREFLIGHT_MAX_WAIT_MS` | `REDACTED_RELAYER_PREFLIGHT_MAX_WAIT_MS` |
| `V2_RELAYER_READ_FAILOVER_RPCS` | `REDACTED_RELAYER_READ_FAILOVER_RPCS` |
| `V2_RELAYER_READ_FAILOVER_RPCS_ALLOW_LOOPBACK_HTTP` | `REDACTED_RELAYER_READ_FAILOVER_RPCS_ALLOW_LOOPBACK_HTTP` |
| `V2_RELAYER_READ_TIMEOUT_MS` | `REDACTED_RELAYER_READ_TIMEOUT_MS` |
| `V2_RELAYER_REQUESTS_PER_MINUTE` | `REDACTED_RELAYER_REQUESTS_PER_MINUTE` |
| `V2_RELAYER_SIMULATE_TIMEOUT_MS` | `REDACTED_RELAYER_SIMULATE_TIMEOUT_MS` |
| `V2_RELAYER_SPONSORED_ACTIONS` | `REDACTED_RELAYER_SPONSORED_ACTIONS` |

### 3. Sponsored registration

| Old | New |
| --- | --- |
| `V2_REGISTRATION_SPONSOR_DAILY_BUDGET` | `REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET` |
| `V2_REGISTRATION_SPONSOR_DAILY_LIMIT` | `REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT` |
| `V2_REGISTRATION_SPONSOR_JOURNAL` | `REDACTED_REGISTRATION_SPONSOR_JOURNAL` |
| `V2_REGISTRATION_SPONSOR_MAX_FEE` | `REDACTED_REGISTRATION_SPONSOR_MAX_FEE` |
| `V2_REGISTRATION_SPONSOR_PER_CLIENT_DAILY_LIMIT` | `REDACTED_REGISTRATION_SPONSOR_PER_CLIENT_DAILY_LIMIT` |
| `V2_REGISTRATION_SPONSOR_PER_NETWORK_DAILY_LIMIT` | `REDACTED_REGISTRATION_SPONSOR_PER_NETWORK_DAILY_LIMIT` |

### 4. Recovery reads and the indexer

| Old | New |
| --- | --- |
| `V2_INDEX_INTERVAL_MS` | `REDACTED_INDEX_INTERVAL_MS` |
| `V2_RECOVERY_CACHE_TTL_MS` | `REDACTED_RECOVERY_CACHE_TTL_MS` |
| `V2_RECOVERY_GLOBAL_REQUESTS_PER_MINUTE` | `REDACTED_RECOVERY_GLOBAL_REQUESTS_PER_MINUTE` |
| `V2_RECOVERY_REQUESTS_PER_MINUTE` | `REDACTED_RECOVERY_REQUESTS_PER_MINUTE` |

### 5. The node (K mode): operator, attestations, gate, heartbeats, admission crank, reject votes, returns

| Old | New |
| --- | --- |
| `V2_NODE_ACTIVITY_ALERT_BLOCKS` | `REDACTED_NODE_ACTIVITY_ALERT_BLOCKS` |
| `V2_NODE_ADMISSION_CHECK_MS` | `REDACTED_NODE_ADMISSION_CHECK_MS` |
| `V2_NODE_ADMISSION_CRANK` | `REDACTED_NODE_ADMISSION_CRANK` |
| `V2_NODE_ATTESTATION_GLOBAL_REQUESTS_PER_MINUTE` | `REDACTED_NODE_ATTESTATION_GLOBAL_REQUESTS_PER_MINUTE` |
| `V2_NODE_ATTESTATION_KEY` | `REDACTED_NODE_ATTESTATION_KEY` |
| `V2_NODE_ATTESTATION_REQUESTS_PER_MINUTE` | `REDACTED_NODE_ATTESTATION_REQUESTS_PER_MINUTE` |
| `V2_NODE_ATTESTATION_VALIDITY_BLOCKS` | `REDACTED_NODE_ATTESTATION_VALIDITY_BLOCKS` |
| `V2_NODE_CHECK_INTERVAL_MS` | `REDACTED_NODE_CHECK_INTERVAL_MS` |
| `V2_NODE_HEARTBEAT_BLOCKS` | `REDACTED_NODE_HEARTBEAT_BLOCKS` |
| `V2_NODE_HEARTBEAT_CHECK_MS` | `REDACTED_NODE_HEARTBEAT_CHECK_MS` |
| `V2_NODE_MODE` | `REDACTED_NODE_MODE` |
| `V2_NODE_OPERATOR` | `REDACTED_NODE_OPERATOR` |
| `V2_NODE_OPERATOR_KEY` | `REDACTED_NODE_OPERATOR_KEY` |
| `V2_NODE_PROXY_CODE_CHECKSUM` | `REDACTED_NODE_PROXY_CODE_CHECKSUM` |
| `V2_NODE_REJECT_CHECK_MS` | `REDACTED_NODE_REJECT_CHECK_MS` |
| `V2_NODE_REJECT_RESCREEN_MS` | `REDACTED_NODE_REJECT_RESCREEN_MS` |
| `V2_NODE_REJECT_VOTE_SENDER` | `REDACTED_NODE_REJECT_VOTE_SENDER` |
| `V2_NODE_RELEASE` | `REDACTED_NODE_RELEASE` |
| `V2_NODE_SHIELDABLE_GLOBAL_REQUESTS_PER_MINUTE` | `REDACTED_NODE_SHIELDABLE_GLOBAL_REQUESTS_PER_MINUTE` |
| `V2_NODE_SHIELDABLE_MAX_PENDING_PER_CLIENT` | `REDACTED_NODE_SHIELDABLE_MAX_PENDING_PER_CLIENT` |
| `V2_NODE_SHIELDABLE_REQUESTS_PER_MINUTE` | `REDACTED_NODE_SHIELDABLE_REQUESTS_PER_MINUTE` |
| `V2_NODE_STATE_GRACE_MS` | `REDACTED_NODE_STATE_GRACE_MS` |
| `V2_OWN_FUNDS_ORDERBOOK_GUARD` | `REDACTED_OWN_FUNDS_ORDERBOOK_GUARD` |
| `V2_RETURN_TO_SANCTIONED_SENDER` | `REDACTED_RETURN_TO_SANCTIONED_SENDER` |

### 6. Screening (Ozone, Midgard, the tracing RPC, funding sources, dust)

| Old | New |
| --- | --- |
| `V2_SCREENING_CHAINS` | `REDACTED_SCREENING_CHAINS` |
| `V2_SCREENING_DUST_MAX_CREDIT` | `REDACTED_SCREENING_DUST_MAX_CREDIT` |
| `V2_SCREENING_DUST_MAX_PER_WINDOW` | `REDACTED_SCREENING_DUST_MAX_PER_WINDOW` |
| `V2_SCREENING_DUST_WINDOW_BLOCKS` | `REDACTED_SCREENING_DUST_WINDOW_BLOCKS` |
| `V2_SCREENING_FRESH_TTL_MS` | `REDACTED_SCREENING_FRESH_TTL_MS` |
| `V2_SCREENING_FUNDING_MAX_ACTIONS` | `REDACTED_SCREENING_FUNDING_MAX_ACTIONS` |
| `V2_SCREENING_FUNDING_MAX_READINGS` | `REDACTED_SCREENING_FUNDING_MAX_READINGS` |
| `V2_SCREENING_FUNDING_MAX_SOURCES` | `REDACTED_SCREENING_FUNDING_MAX_SOURCES` |
| `V2_SCREENING_FUNDING_MAX_SUBWALLETS` | `REDACTED_SCREENING_FUNDING_MAX_SUBWALLETS` |
| `V2_SCREENING_FUNDING_MAX_TRANSACTIONS` | `REDACTED_SCREENING_FUNDING_MAX_TRANSACTIONS` |
| `V2_SCREENING_MIDGARD_MAX_LAG_BLOCKS` | `REDACTED_SCREENING_MIDGARD_MAX_LAG_BLOCKS` |
| `V2_SCREENING_MIDGARD_URL` | `REDACTED_SCREENING_MIDGARD_URL` |
| `V2_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP` | `REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP` |
| `V2_SCREENING_OPERATOR_HOSTS` | `REDACTED_SCREENING_OPERATOR_HOSTS` |
| `V2_SCREENING_OZONE_API_KEY` | `REDACTED_SCREENING_OZONE_API_KEY` |
| `V2_SCREENING_OZONE_AUTH_HEADER` | `REDACTED_SCREENING_OZONE_AUTH_HEADER` |
| `V2_SCREENING_OZONE_AUTH_HEADER_OVERRIDE` | `REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE` |
| `V2_SCREENING_OZONE_RESPONSE_SIGNERS` | `REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS` |
| `V2_SCREENING_OZONE_SECOND_OPINION` | `REDACTED_SCREENING_OZONE_SECOND_OPINION` |
| `V2_SCREENING_OZONE_TIMEOUT_MS` | `REDACTED_SCREENING_OZONE_TIMEOUT_MS` |
| `V2_SCREENING_OZONE_URL` | `REDACTED_SCREENING_OZONE_URL` |
| `V2_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP` | `REDACTED_SCREENING_OZONE_URL_ALLOW_LOOPBACK_HTTP` |
| `V2_SCREENING_RECENT_TTL_MS` | `REDACTED_SCREENING_RECENT_TTL_MS` |
| `V2_SCREENING_RECORD_MAX_DAY_BYTES` | `REDACTED_SCREENING_RECORD_MAX_DAY_BYTES` |
| `V2_SCREENING_RECORD_MAX_TOTAL_BYTES` | `REDACTED_SCREENING_RECORD_MAX_TOTAL_BYTES` |
| `V2_SCREENING_REVIEWED_AFFILIATES` | `REDACTED_SCREENING_REVIEWED_AFFILIATES` |
| `V2_SCREENING_SNAPSHOT_DEGRADED_MAX_AGE_MS` | `REDACTED_SCREENING_SNAPSHOT_DEGRADED_MAX_AGE_MS` |
| `V2_SCREENING_SNAPSHOT_MAX_AGE_MS` | `REDACTED_SCREENING_SNAPSHOT_MAX_AGE_MS` |
| `V2_SCREENING_SNAPSHOT_REFRESH_MS` | `REDACTED_SCREENING_SNAPSHOT_REFRESH_MS` |
| `V2_SCREENING_SNAPSHOT_SIGNERS` | `REDACTED_SCREENING_SNAPSHOT_SIGNERS` |
| `V2_SCREENING_SNAPSHOT_URL` | `REDACTED_SCREENING_SNAPSHOT_URL` |
| `V2_SCREENING_SNAPSHOT_URL_ALLOW_LOOPBACK_HTTP` | `REDACTED_SCREENING_SNAPSHOT_URL_ALLOW_LOOPBACK_HTTP` |
| `V2_SCREENING_STATE_DIR` | `REDACTED_SCREENING_STATE_DIR` |
| `V2_SCREENING_STRICT` | `REDACTED_SCREENING_STRICT` |
| `V2_SCREENING_TX_SEARCH_RPC` | `REDACTED_SCREENING_TX_SEARCH_RPC` |
| `V2_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP` | `REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP` |

The UI's setting for the nodes' origins belongs to the UI build, not to this software, and is not renamed here:
the UI still names it `VITE_REDACTED_V2_NODE_ORIGINS`. The guide used to write `VITE_REDACTED_NODE_ORIGINS`, a
name the UI does not have; it now says that the app's release lists the node origins and names no setting.

## Units, paths and identities

| Old | New |
| --- | --- |
| `redacted-v2@.service`, `redacted-v2@.socket` (and the files in `packaging/`) | `redacted-node@.service`, `redacted-node@.socket` |
| `/opt/redacted-v2/releases/<id>` | `/opt/redacted-node/releases/<id>` |
| `/etc/redacted-v2/` (credentials) | `/etc/redacted-node/` |
| `/var/lib/redacted-v2/{sponsorship,screening,relay}` (the units' `StateDirectory`) | `/var/lib/redacted-node/{sponsorship,screening,relay}` |
| `/run/redacted-v2/api.sock` (`runtime.json` `socket`) | `/run/redacted-node/api.sock` |
| service user and group `redacted-v2` | `redacted-node` |
| socket group `redacted-v2-api` (nginx's worker joins it) | `redacted-node-api` |
| `.env.v2.example` | `.env.example` |
| `docs/v2-operations.md` | `docs/operations.md` |

## Names the node reports

| Old | New |
| --- | --- |
| JSON metrics line, `event` | `relay_metrics` (was `v2_relay_metrics`) |
| `GET /node`, `software.name` | `redacted-node` (was `redacted-v2-node`) |
| Log lines | `V2 relayer node: ...` is `Relayer node: ...`; `V2 relays paused` / `resumed` is `Relays paused` / `resumed`; `V2 zero-fee policy` is `Zero-fee policy`; `V2 registration sponsorship` is `Registration sponsorship`; `Redacted V2 ...` is `Redacted ...` |
| `bootstrap.cjs` output | `V2 relayer preflight passed`, `V2 startup preflight failed`, `V2 service error` lose the `V2 ` |
| HTTP error text | `Invalid V2 relay request` is `Invalid relay request`; `Unable to query Redacted V2 contract` is `Unable to query Redacted contract` |
| npm scripts | `test:v2` is `test:node`, `load:v2` is `load:relay`; `start-indexer:v2` is gone (`start-indexer` is the same command) |

## Own-funds attestation domain

The domain of the own-funds attestation digest (D12c, v3) is `redacted-own-funds-return-v3`; it was
`redacted-v2-own-funds-return-v3`. The preimage is 3 bytes shorter (224 bytes for one coin, 251 for two). The
published vectors for the fields of `src/v2/node/attestation.ts` (`PUBLISHED_OWN_FUNDS_VECTOR`), recomputed with
an independent implementation:

| | Old | New |
| --- | --- | --- |
| one coin | `cc8572070109311485c0aab159bbe0028ae6e8058b5dd102d3e38c25d558c5ea` | `1a3b57ed724bd1e2bfaa9843aa2ebe560c9abb4ef2f59f18c99dfe9ef118a555` |
| two coins (`btc-btc` 7, `rune` 500000000) | `58259d0107357d85ef4f652636e38a496e327686c7a9db61487fe528f6c0c32d` | `4045cba74cac1e369cb2567134a85e08ba9bb6b272c9bfd8b2fa562a82bfbd40` |

The six negative vectors (forms an earlier or half-way encoder produces; none may come out of the encoder). The
earlier forms' domains drop the product version too (`redacted-own-funds-return-v1`, `-v2`):

| Form | Old | New |
| --- | --- | --- |
| D12b build (`-v2` domain, no root) | `06af0bcd1774994cd891cd312e44e1ec20007afec418b50d7f9f43fe6329014a` | `e6f81ea095603ce26a89e72e8f01d04eb20df3e74a98a8809f25c2c1a05ae793` |
| D12 build (`-v1` domain, commitment only) | `a211d1653ac5b3a4ce4df63dbcfbe511be5c580c477a8b1067ad35d980c7f447` | `5df0fa91bd094851ab1c5994a62d42ddb87eb516ee49f30d7dcdfb3e77f583cd` |
| `-v3` domain without the root | `647b07a1bc908f03724353422137f0df50af66251233a3570e952002eb2a0c9b` | `4d9eede4011c7c6e6e6f14d42c68c34aca846ff864d4ebbb5c0f80e8c8d49502` |
| `-v3` domain without the control nullifier | `796e244b8c7707e6f8eeee965d7771482d112139c484a55a2594cf0fa9310159` | `72a9301df8b2d59df98b153669c9e84a2f459549988d42bcd9a71a368e640075` |
| `-v2` domain with the root | `b15098c1b676a94fbc3490fa62b2c93d423598d7aa625d86f1d65773f2f10c91` | `120752ef4e1c485b33b558357fe648d16ee057eb0238b00bf75c21b8ef91bf27` |
| `-v3` domain, root before the control nullifier | `cc81d79fc5ce53558e99482c3861315de6fd608c53f3d1f7a273c61bacdc3390` | `cc353c428140f3ad11411de41dbadd3931aa4f9c4b43140f8804834fcd618cb5` |

A node on this software reproduces the contract's digest only for a proxy build that signs under the renamed
domain: against the earlier build (`K_NETWORK_REVIEWED_BUILD`, which this change leaves as it was) the node does
not start until the contract's next build and its checksum replace it.

## Kept as it was

- The `src/v2/` folder and the exported TypeScript names inside it (`createCosmjsV2Relayer`, `V2RelayPolicy`,
  ...): internal; nothing an operator or integrator reads.
- `"version": 2` in the answers of `GET /node`, `GET /relayer` and `GET /deployment`: the wire version the UI
  checks, not a name.
- The database cache's tables `v2_notes` and `v2_tree_state` (Prisma models `V2Note`, `V2TreeState`) and the
  names of the applied migrations: a rename is a migration on an existing cache, and applied migrations are not
  edited. The K node uses no database.
- Midgard's own API paths (`/v2/health`, `/v2/actions`, `/v2/history/depths`): a third party's API.
- References to the contract's own names: `redacted_proxy_v2::msg::QueryMsg` in the tests' mock of the
  contract's error text, `contracts/proxy-v2` in comments, and `contract_name` in the schema copies under
  `src/v2/fixtures` (copies of the contract's published schema, taken again with its next build).
- The numbers `v1`, `v2`, `v3` of the own-funds digest forms (D12, D12b, D12c): the form's own version, which
  the domain's `-v3` suffix carries.
