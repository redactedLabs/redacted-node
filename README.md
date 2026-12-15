# Redacted node

The software a Redacted node operator runs. A node relays users' private actions on THORChain, attests deposits and
returns, and checks every proof that lands on chain, next to its own THORNode. It is open source under the Apache-2.0
licence (see `LICENSE`).

Every release on this repository's Releases page carries the package `redacted-node-<short-commit>.tar.gz`, the
independent verifier `hops-verify2` and a `SHA256SUMS` file. Check both files with `sha256sum --check SHA256SUMS` before
you unpack anything. The package is a `git archive` of the release commit, so `packaging/make-dist.sh <commit> <outdir>`
on this repository rebuilds it byte for byte.

The public guide is at [redacted.gg/docs/run-a-node-guide](https://redacted.gg/docs/run-a-node-guide).

## Run a node

Start with `docs/QUICKSTART.md`, the short path from the downloaded package to a running node, and
`docs/OPERATOR-GUIDE-STRICT.md`, the full operator guide: requirements, the package and its checksums, the independent
verifier, the launch values, keys, registration, operation, upgrades and leaving. The node in a box is
`packaging/strict-box` (see its `README.md`), and `docs/hops-node.md` describes the node's protocol, roles and settings.

## Build and test

```sh
npm ci
npm run typecheck
npm test
```

`npm run hops-cli -- --help` lists the operator commands (keys, registration, payout, votes, unbonding).
