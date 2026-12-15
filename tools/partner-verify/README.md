# redacted-partner-verify

The open CLI of the partner revenue share (partner-spec §5, build item T1). It collects the period ledger from the chain, builds and pins
partner statements, draws the sample, verifies the sampled sealed rows, applies the caps, computes the payouts (RUNE, Ozone screening, a DAO
proposal) and writes one public report. It also handles disputes.

It is a self-contained package: Node 20 (≥ 20.12), TypeScript, no runtime dependencies. The only code it takes from the node is the
dependency-free primitives under `src/hops/primitives` and `src/hops/protocol/deployment.ts`, all through one file
(`src/nodePrimitives.ts`).

```bash
cd tools/partner-verify
npm install             # dev dependencies only (exact pins): typescript, ts-node, @types/node
npm test                # unit tests (node:test), Node 20
npm run typecheck
npm run build           # dist/; then bin/redacted-partner-verify.js
node bin/redacted-partner-verify.js help
npm run vectors         # regenerate vectors/partner-vectors.json (the vectors test fails on any drift)
```

## Commands

| Command | Who | What |
|---|---|---|
| `keys gen --kind statement\|verifier --out <f>` | partner, verifier | 32-byte secret (hex, mode 0600, never overwritten); prints only the public key and `partner_id` |
| `registry entry …` | partner | a self-signed registry entry (address payout), or a rotation entry signed by the old key too |
| `registry check <r> [--previous <r>]` | anyone, registry CI | every value rule, JCS form, self-signatures, rotation (one successor per entry), append-only pins and entries (with `--previous`: an entry never changes in place except `until_period`, which never ends it before a pinned period) |
| `collect --rpc --lcd --registry --out-dir [--from] [--to] [--follow]` | verifiers, anyone | the period ledgers `period-NNNNNN.jsonl`, `seeds.jsonl`, `progress.json` (resumes, cuts a half-written block) |
| `ledger hash <a> <b> …` | verifiers | two independent collectors must agree byte for byte |
| `statement build` | partner | `statement.public.json` and `statement.verifier.json` from the stored rows |
| `statement pin [--check]` | partner, verifiers | appends the pin to the registry; `--check` gives `pinned`, `unpinned`, `changed` or `withdrawn` at the seed |
| `sample [indexes]` | partner, verifiers | the sample package (rows, paths, right neighbours) after the seed block S |
| `rows verify` | verifiers | opens and checks every sampled row; verdicts per partner, local |
| `caps` | verifiers | credits per partner and node (local, per-node numbers) |
| `payout` | verifiers | payouts, carry, strikes, the DAO proposal (Ozone first: `--ozone-cmd` or `--ozone-verdicts`) |
| `report` | verifiers | `rows verify` + `caps` + `payout` in one run: `report.json` (public), `proposal.json`, `carry.json`, `strikes.json` |
| `dispute make\|rows\|check` | partner, verifiers | a signed claim on row indexes within `dispute_periods`, against the partner-signed verifier part of the pinned statement and that period's complete ledger; verdicts per index only |

Submissions folder for `rows verify` and `report`: `<dir>/<partner_id>/{statement.public.json, statement.verifier.json, sample.json}`.

The CLI never prints a secret, a row, a leaf, a sealed blob, an `action_ref`, an `r`, a tag or the index of a verified row (only `dispute
check` names the indexes the partner itself claimed). `report.json` names partners, verdict status and reason codes, the capped credit,
share, payout, carry, strikes and node flags, nothing per node or per coin. Same inputs give the same bytes and the same `report_sha256`.

## The shared format: `src/format.ts`

One module for every party. The node (build 2, N1-N5) imports it as it is; the client (C4) mirrors it against
`vectors/partner-vectors.json`. To use it from the node without copying:

```ts
// src/hops/protocol/partnerReceipt.ts
export { parseReceiptTags, receiptFieldsFor, signReceipt, receiptKeyDigest, receiptDigest } from '../../../tools/partner-verify/src/format'
```

`format.ts` imports only `node:crypto` and the node primitives (the same files the node uses), so the import adds no dependency.

Encoding is the node's own: `H(domain, CE) = SHA-256(str(domain) ‖ CE(fields))`, `P = b32(deployment_id) ‖ str(chain_id) ‖ str(proxy)`.
JSON: 32-byte values lowercase hex, signatures and sealed blobs padded base64, amounts decimal strings, coin lists canonical (sorted,
unique, non-zero). Every parser is strict (unknown keys, case, length, non-canonical coins are refused, never repaired).

| Item | Definition |
|---|---|
| `partner_id` | `H("hops/v1/partner-id", b32(statement_pk))` |
| tag | `H("hops/v1/partner-tag", b32(partner_id) ‖ b32(r))`, `r` 32 fresh bytes per action |
| `action_ref` | `H("hops/v1/partner-action", P ‖ str(variant) ‖ b32(SHA-256(signature bytes)))` |
| receipt digest | `H("hops/v1/partner-receipt", P ‖ str(operator) ‖ b32(receipt_key) ‖ b32(tag) ‖ b32(action_ref) ‖ u8(kind) ‖ u64(policy_version) ‖ u16(bps) ‖ coins ‖ u64(accepted_height) ‖ u64(expiry_height) ‖ u8(disposition))`, Ed25519 by the receipt key |
| kinds, dispositions | `account_call` 1, `agent_execute` 2 (3 `withdraw` reserved, refused); `submitted` 1, `held` 2, `batched` 3; a held duplicate gets no receipt (`null`) |
| key certificate | `H("hops/v1/sig/node-receipt-key", P ‖ str(operator) ‖ b32(receipt_key) ‖ u64(signed_height))`, SLH-DSA-SHA2-128s under the operator's `attest_vk`; covers a receipt when `\|accepted_height − signed_height\| ≤ 1,200` |
| row | `{v, period, operator, kind, bucket, leaf, sealed}`; `bucket` = R10 floor of the fee's `rune` amount (format v1: other coins count 0); `leaf = H("hops/v1/partner-row", action_ref ‖ r ‖ receipt_digest)` |
| seal | to every registry verifier: `u8(1) ‖ u8(n) ‖ n × (vpk ‖ epk ‖ wrap48) ‖ ct`; X25519, `kek = HKDF-SHA-256(shared, salt = epk ‖ vpk, info = "hops/v1/partner-seal/kek")`, ChaCha20-Poly1305 (zero nonce, one key per use), AAD `H("hops/v1/partner-seal/aad", P ‖ partner_id ‖ u64(period) ‖ str(operator) ‖ u8(kind) ‖ u128(bucket) ‖ b32(leaf))`; the opening is the JCS of `{v, action_ref, r, receipt}` |
| Merkle | leaves strictly increasing; inner `H("hops/v1/partner-node", l ‖ r)`, an odd last node moves up; empty root `H("hops/v1/partner-empty")` |
| sample | seed = block hash at `S = E + 28,900`; `k = min(count, clamp(ceil(rate · count), min, max))`; `j_t = H("hops/v1/partner-sample", seed ‖ partner_id ‖ root ‖ u32(t)) mod count`, distinct |
| public statement | `{v, partner_id, period, root, leaf_count (R10 floor), rune_total (ladder floor of Σ bucket), payout_address, signature}` |
| verifier part | `{v, partner_id, period, root, statement_sha256, leaf_count, bucket_total, per_operator[{operator, count, bucket_total}], signature}` |
| signatures | Ed25519 over `H(domain, JCS(body))`: `hops/v1/partner-statement`, `…/partner-statement/verifiers`, `…/partner-entry`, `…/partner-dispute` |
| pin | SHA-256 of the signed public statement's JCS, appended to the registry before S |

Ed25519 is verified strictly by OpenSSL (canonical S and points). A client on `@noble/curves` verifies with `{ zip215: false }` to accept
exactly the same signatures.

## Ledger

JSONL, every line JCS, records `head`, `snapshot`, `price`, `call`, `gap`, `tail` in height order. Snapshots (operators, attest keys, relayers,
`fee_share_bps`) at the period start, every 14,400 blocks, at the end and at once when an unknown signer lands; pool prices every 600 blocks
(TWAP, scale 1e18, unlisted coins count 0). A ledger with a gap or without its tail is incomplete and is never verified. Transactions are read
with a minimal protobuf decoder (`TxRaw`, `Any`, `MsgExecuteContract`) so the bytes are the chain's. A block whose results do not cover
every transaction stops the collector (fail closed: a transaction without its result is never counted as landed).

## Checks and outcomes

Per sampled row, in order: period, Merkle path, strict order against the right neighbour, seal opens, `action_ref` agrees, tag opens to the
partner, receipt signature, key certificate under one of the operator's attest keys and in its window, row operator and kind, bucket, leaf,
the receipt's heights inside the period, landed (code 0) in the ledger by a relayer of that operator, kind, fee and heights match.

- **forged** (the partner's period is void, a strike): bad path or order, seal, tag, receipt signature, certificate, bucket, leaf, kind, fee
  or heights, the wrong period, or one partner listing an action twice.
- **cut** (no strike; the claim is cut by the row's share of the sample): a valid receipt whose action did not land, failed, or landed by
  another operator's relayer, and a landed action that two partners' valid sampled rows both claim (`contested`; the landing node signed
  both receipts and is flagged `double_receipt`). A row already cut by the relayer check (a copy relayed by another node) never contests
  another partner's landed row and flags no node.
- **statement level:** not listed or another key: `statement_invalid` (no strike); an entry inactive already at S: `inactive` (no
  strike), but active and pinned at S and ended or moved since: void and a strike (`entry_withdrawn`); unpinned at S: `unpinned` (no
  strike, the statement moves on); a pin changed or withdrawn after S, inconsistent parts, a wrong sample or a missing verifier part: void and a strike.

## Caps and payout

- `c(P, n)` = P's Σ bucket at n, cut by the sample's cut share; over the ledger at n (count or value), every partner there is scaled by
  `min(N/ΣN, L/ΣL)` and n is flagged `over_ledger`.
- `cap(P, n) = factor · L_n · lower median_m(c(P, m) / L_m)` over P's operators when there are at least 3; otherwise the floor alone.
- Floor: one `floor_rune` per partner spread by `c`, only with rows from at least 2 operators, from a per-node budget shared pro rata.
- `credit = min(c, max(floor, cap))`, and per node `Σ credit ≤ L_n`.
- Payout: marginal share schedule, capped at `min(share_cap_bps, 10,000 − fee_share_bps − 1,000)`; minimum, carry up to `carry_periods`,
  then lapse; ladder rounding down, the rest carried; Ozone screening first (`--ozone-cmd <cmd>` exits 0 for clear, or a verdicts file);
  a void period pays nothing (old carry waits); two strikes propose removal; carry and strikes follow a key rotation. The proposal is DAO DAO
  `propose` with one `bank.send` in RUNE per paid partner, the report hash in the text, at most 30,000 bytes.

## Readings of the spec made here

- Two partners with valid rows for one landed action: both rows are cut and the landing node is flagged, nobody is struck (neither
  partner can see the other's sealed rows, so a strike would let anyone grief an honest partner). A row cut by the relayer check takes
  part in no contest. One partner listing one action twice is forged.
- Wrong period: from the receipt's heights, and from a neighbouring period's ledger when given (`--other-ledger`); without it a straddling
  action is only cut.
- A missing or invalid key certificate is forged, like a bad receipt signature.
- Format v1 buckets count the `rune` coin only (launch denoms are rune only); the ledger's `L_n` counts listed coins at the TWAP.
- The median is the lower median; the floor is spread over P's nodes by its claims.
- A Merkle path does not bind the leaf count: the count is committed by the signed verifier part, which the checks use.

## Tests

`npm test` (Node 20): format and vectors, registry, ledger and collector (fake chain: resume, half-written block, late start gap, seeds,
TWAP), the fraud cases of §8 and §10 T1 (held duplicate, wrong signer, not landed, wrong period, bad signature, bad certificate, tag and
bucket mismatch, unpinned and changed statements, caps, over-ledger, Sybil floors, self-made token, self-referral, wash trading), payouts,
determinism, and the CLI end to end with a scan that no row data reaches any output. Receipt key certificates (SLH-DSA, about a second
each) are cached in `test/fixtures/certs.json`. `test/review.test.ts` holds the cases added by the independent verification
(`reports/final-audit-2026-11-18/VERIFY-partner-cli.md`).

Not covered here: the HTTP chain source against a live RPC, the node's N1-N5 wiring, the client's C4 mirror, the registry repository (T2)
and a local-chain run (L1).
