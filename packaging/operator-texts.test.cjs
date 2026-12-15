'use strict';

// What the operator texts say about the queue crank and the node's limits, against what the code does (errata E-78, the recheck of its fixes).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const sourceDir = process.env.REDACTED_TEST_SOURCE_DIR || path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(sourceDir, name), 'utf8');
const lineWith = (text, needle) => {
  const line = text.split('\n').find((entry) => entry.includes(needle));
  assert.ok(line, `no line with ${needle}`);
  return line;
};

test('hops-node.md: the queue crank\'s line names what it does: the walk, the Bunker-K hold, and no count of parked items, which `queue` never lists', () => {
  const line = lineWith(read('docs/hops-node.md'), '**Queue release.**');
  assert.doesNotMatch(line, /counts parked items/);
  assert.match(line, /at most 120 entries/);
  assert.match(line, /the hold at the entry into Bunker-K/);
  assert.match(line, /a parked item[^.]*`queue` (no longer )?lists/i);
  const crank = read('src/hops/node/cranks.ts');
  assert.doesNotMatch(crank, /hops\.crank\.queue\.parked/);
});

test('the operator guide says a parked item is not in the queue readings', () => {
  assert.match(read('docs/OPERATOR-GUIDE-STRICT.md'), /parked item[^.]*`queue_item/i);
});

test('the stall starts at 120 held entries in a row, not past them: 120 with something payable at the 121st already stall (one call reads 120 entries)', () => {
  for (const name of ['docs/OPERATOR-GUIDE-STRICT.md', 'docs/hops-node.md', 'src/hops/node/cranks.ts', 'src/hops/node/cranks.test.ts', 'src/hops/integration/queueWalk.test.ts']) {
    assert.doesNotMatch(read(name), /(more than|past|over) 120\b/i, name);
  }
  assert.match(lineWith(read('docs/OPERATOR-GUIDE-STRICT.md'), '`jobs.queue_crank.stalled` in `GET /node` is not empty'), /120 or more held entries in a row at a denomination's head with something payable behind them/);
  assert.match(lineWith(read('docs/hops-node.md'), '| E-78, finding 65 |'), /From 120 in a row with something payable behind them no crank pays it/);
});

test('a stall from 240 held entries in a row says that nothing may lie behind them: the node reports it unread (E-78), and the alert texts say so', () => {
  const clause = /240 held entries in a row[^.|]*without reading further[^.|]*nothing payable behind them/;
  assert.match(lineWith(read('docs/OPERATOR-GUIDE-STRICT.md'), '**The queue crank and a stalled head'), clause);
  assert.match(lineWith(read('docs/OPERATOR-GUIDE-STRICT.md'), '`jobs.queue_crank.stalled` in `GET /node` is not empty'), clause);
  assert.match(lineWith(read('docs/hops-node.md'), '| E-78, finding 65 |'), clause);
  // The node's own line does not claim what it did not read.
  const crank = read('src/hops/node/cranks.ts');
  assert.doesNotMatch(crank, /no crank pays what lies behind them until/);
  assert.match(crank, /what may lie behind them/);
});

test('with any origin allowed a page can reach the node-wide limits from its visitors\' addresses: the guide says so and what to watch, and hops-node.md no longer sends the operator to GET /node for the day\'s use', () => {
  const guide = lineWith(read('docs/OPERATOR-GUIDE-STRICT.md'), 'hops.sponsorship.sponsored_today');
  for (const fact of [/CORS_ORIGIN=\*/, /visitors' addresses/, /no creation until the UTC day ends/, /`feeless_today`/, /no RUNE budget/, /hops\.sponsorship\.refused/, /relayer balance/]) assert.match(guide, fact);
  const table = read('docs/hops-node.md');
  assert.doesNotMatch(table, /shows the day's use/);
  assert.match(lineWith(table, '| E-55 (D17) |'), /`GET \/node` `jobs\.sponsorship` shows the policy only[^|]*metrics log/);
  assert.match(lineWith(table, "| E-78, the scout's blocker |"), /node-wide limits/);
});

test('hops-node.md says what cors.test.ts compares: refused requests; accepted ones rest on reading the code', () => {
  const line = lineWith(read('docs/hops-node.md'), "| E-78, the scout's blocker |");
  assert.doesNotMatch(line, /Every state-changing route answers the same/);
  assert.match(line, /compares the answers on refused requests/);
  assert.match(line, /reading the code/);
  assert.match(read('src/hops/api/cors.test.ts'), /test\('every state-changing route refuses the same with or without a foreign Origin or a cookie/);
});

test('the owner\'s way out of a stall has a command, and the incident row names it', () => {
  const row = lineWith(read('docs/OPERATOR-GUIDE-STRICT.md'), '`jobs.queue_crank.stalled` in `GET /node` is not empty');
  assert.match(row, /`hops-vault audit-release --id <id>` prints it, with any `lineage_audit` messages to send first/);
  assert.match(row, /`--item`[^.|]*`queue_item`/);
});

test('the record against signed calls (errata E-80): the texts say seven eighths and the allowance, and no longer "one a block" or "only a long flood"', () => {
  const guide = read('docs/OPERATOR-GUIDE-STRICT.md');
  const doc = read('docs/hops-node.md');
  assert.doesNotMatch(guide, /only a long flood of signed, funded calls/);
  assert.match(guide, /at seven eighths signed calls \(`account_call`, `agent_execute`\)/);
  assert.match(guide, /`kind: call_allowance`/);
  assert.doesNotMatch(lineWith(doc, '| E-75 (14): the record\'s reserve |'), /about 8 hours of them/);
  const row = lineWith(doc, '| E-80: the record against signed calls |');
  assert.match(row, /seven eighths/);
  assert.match(row, /`call_allowance`/);
  assert.match(read('src/v2/screening/log.ts'), /SIGNED_CALL_RECORD_SHARE = 7 \/ 8/);
  assert.match(read('src/hops/node/relay.ts'), /DEFAULT_CALL_TARGETS_PER_CLIENT_PER_DAY = 1_000/);
  assert.match(read('src/hops/node/relay.ts'), /DEFAULT_CALL_TARGETS_PER_NETWORK_PER_DAY = 4_000/);
});

test('a refused hold\'s kinds are the ones the node answers: signer_busy replaced dry_run_busy, which stays named only where the replacement is told', () => {
  assert.doesNotMatch(lineWith(read('docs/hops-node.md'), '| E-75, recheck: the store against one proof |'), /dry_run_busy/);
  assert.match(lineWith(read('docs/hops-node.md'), '| E-75, recheck: the store against one proof |'), /`chain_behind`, `signer_busy`/);
  assert.doesNotMatch(read('src/hops/node/relay.ts'), /dry_run_busy/);
});

test('the standby wording (errata E-78): a node also waits for the coming churn when another registered node is outside the active set', () => {
  // The older relayer's texts (docs/QUICKSTART.md is the Strict node's short path now, and says what the Strict guide says).
  for (const name of ['docs/node-operator.md', 'src/v2/node/cli.ts']) {
    assert.match(read(name), /or until the coming churn when another registered node is outside the active set/, name);
  }
});

test('the payout (errata E-79): both texts say a node sets it once at setup with the cold key, and why; the order of the reads; what it costs; what the proxy answers', () => {
  const guide = read('docs/OPERATOR-GUIDE-STRICT.md');
  const doc = read('docs/hops-node.md');
  assert.match(guide, /\*\*Set your payout, once, as soon as the registration landed\.\*\*/);
  assert.match(guide, /Rewards and your bond go to a payout address your cold key sets\.\s+Anyone can carry that signature, so a rewards claim works even if your chain address cannot send; the bond claim is still sent from\s+the operator's address\./);
  assert.match(guide, /secp256k1 is breakable/);
  assert.match(doc, /A node sets its payout once, at setup, with the cold key/);
  assert.match(doc, /secp256k1 is breakable/);
  // Signed after the registration: a nonce signed ahead cannot land.
  assert.match(guide, /starts at the registration's height, not at 0/);
  assert.match(doc, /starts at the height of the registration, not at 0/);
  // A bond claim: the nonce first. The other order is no safe read.
  assert.match(guide, /read `op_nonce` first and the payout after it/);
  assert.match(lineWith(guide, 'the registered payout address changed'), /a payout read before the nonce is not a safe read/);
  assert.match(doc, /Read `op_nonce` first and `node_payout` after it/);
  // The answer to a stolen cold key, and that rotation is only for an Active node.
  assert.match(lineWith(guide, 'the registered payout address changed'), /sign `set-payout` and `claim` at consecutive nonces/);
  assert.match(lineWith(guide, 'the registered payout address changed'), /Outside Active `update` refuses/);
  assert.match(doc, /`update` rotates a cold key only while the node is Active/);
  // The cost, and the answers. `ClaimRewardsFirst` was a draft's rule: an address never comes back, its credit claimed or not.
  assert.match(guide, /an address that has set one never registers again \(`AddressRetired`\)/);
  assert.match(doc, /An address that has set a payout never registers again \(`AddressRetired`\)/);
  for (const answer of ['PayoutNotSet', 'AddressRetired', 'InvalidRecipient', 'InvalidParams', 'NoRewards', 'BadNonce', 'Expired']) assert.match(guide, new RegExp(`^\\| \`${answer}\` \\|`, 'm'), answer);
  for (const name of ['docs/OPERATOR-GUIDE-STRICT.md', 'docs/hops-node.md', 'src/hops/cli.ts', 'src/hops/payout.ts', 'packaging/strict-box/install.sh']) assert.doesNotMatch(read(name), /ClaimRewardsFirst/, name);
  // The texts name what the tool does.
  const cli = read('src/hops/cli.ts');
  for (const command of ['set-payout', 'claim-rewards', 'payout']) {
    assert.match(cli, new RegExp(`case '${command}'`), command);
    assert.match(guide, new RegExp(`hops-cli -- ${command}\\b`), command);
    assert.match(doc, new RegExp(`hops-cli -- ${command}\\b`), command);
  }
  assert.match(cli, /'--allow-chain-address'/);
  assert.match(guide, /--allow-chain-address/);
  assert.match(read('packaging/hops-cli.cjs'), /set-payout, claim-rewards, payout/);
  assert.match(read('packaging/strict-box/README.md'), /`payout` \(errata E-79/);
});

// FU-REVIEW2-FIX node (judge 1, the checkpoint fields after a rollback): an older release reads a newer release's own-funds index but
// writes each checkpoint again without the optional fields it does not know (revision, positions, mints, TCY rewards). The guide said
// nothing about it. It now says what a rollback leaves, which copy to keep, and when the copy goes back; the pool recordings need none.
test('the guide\'s "Upgrade" says what a rollback does to the own-funds index and the pool recordings, the copy to keep and when it goes back', () => {
  const guide = read('docs/OPERATOR-GUIDE-STRICT.md');
  const start = guide.indexOf('**A rollback**');
  assert.ok(start > guide.indexOf('## 9. Upgrade') && start < guide.indexOf('## 10. Incidents'), 'in section 9');
  const part = guide.slice(start, guide.indexOf('## 10. Incidents'));
  assert.match(part, /writes its checkpoint again without them/);
  assert.match(part, /LP, RUNEPool, TCY or Ghost position[^.]*counts as third-party money and waits/);
  assert.match(part, /install\.sh\s+reindex-account/);
  assert.match(part, /cp -a \$S\/own-funds-index \$S\/own-funds-index\.before-rollback/);
  assert.match(part, /"history from block"[^.]*below the copy's oldest checkpoint/);
  assert.match(part, /head -qn1 \$S\/own-funds-index\.before-rollback\/ledgers\/\*\.json \| jq -s 'map\(\.height\) \| min'/);
  assert.match(part, /systemctl stop redacted-hops\.service\nmv \$S\/own-funds-index \$S\/own-funds-index\.older-release\ncp -a \$S\/own-funds-index\.before-rollback \$S\/own-funds-index\n/);
  assert.match(part, /Every release\s+reads every line of them/);
  assert.match(part, /cp -a \$S\/screening\/pool-depths \$S\/pool-depths\.before-upgrade/);
  // The paths are the box's: the node's state, the index in it, the recordings under the screening state.
  assert.match(read('packaging/strict-box/install.sh'), /NODE_STATE_DIR="\$\{BOX_NODE_STATE_DIR:-\/var\/lib\/redacted-node\/hops\}"/);
  assert.match(read('src/hops/main.ts'), /env\.REDACTED_SCREENING_STATE_DIR \|\| join\(config\.stateDir, 'screening'\)/);
  assert.match(read('src/v2/screening/thornodePrices.ts'), /join\(stateDir, 'pool-depths', /);
  // The checkpoint header carries the height the jq line reads; the follower forgets a checkpoint once `height + 1 < earliest`.
  assert.match(read('src/v2/screening/ledgerStore.ts'), /!isCount\(value\.height\)/);
  assert.match(read('src/hops/node/ownFundsIndex.ts'), /entry\.height \+ 1 < earliest/);
  // hops-node.md says the same of the store, and no text claims a rollback needs nothing for the index.
  assert.match(read('docs/hops-node.md'), /an older release reads the store after a\nrollback; it writes each checkpoint again without the fields it does not know/);
  for (const name of ['docs/OPERATOR-GUIDE-STRICT.md', 'docs/hops-node.md', 'packaging/strict-box/README.md']) assert.doesNotMatch(read(name), /ignores fields it does not know and reads them; no rebuild/, name);
});

// G7 review 2 (docs/hops-node.md:226 and the package, low): one way of reaching peers is described in config.ts and its tests, not in the
// docs: no .md file of the source tree or of the package names it or its setting. Before, the settings table had a row for it and two
// other lines named it.
test('G7 review 2: no doc of the repository or the package names the peer route that config.ts alone describes, or its setting', () => {
  const docs = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(sourceDir, dir), { withFileTypes: true })) {
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!['node_modules', '.git', 'reports', 'dist', '.artifacts'].includes(entry.name)) walk(name); }
      else if (entry.name.endsWith('.md')) docs.push(name);
    }
  };
  walk('');
  for (const name of ['README.md', 'docs/hops-node.md', 'docs/OPERATOR-GUIDE-STRICT.md', 'docs/node-operator.md', 'docs/QUICKSTART.md', 'packaging/strict-box/README.md']) {
    assert.ok(docs.includes(name), `${name} is read`);
  }
  for (const name of docs) {
    const text = read(name);
    assert.doesNotMatch(text, /\btor\b/i, name);
    assert.doesNotMatch(text, /onion/i, name);
    assert.doesNotMatch(text, /TOR_SOCKS/, name);
  }
  // The words that stand in their place: a client's own relay, and who shares one IPv4 address.
  assert.match(read('docs/hops-node.md'), /has to come through a relay of its own\nchoosing \(a proxy or a VPN\)/);
  assert.match(read('docs/node-operator.md'), /users behind one shared IPv4 address \(carrier NAT, a VPN or another shared exit\)/);
});

// G7 review 2 (docs/hops-node.md:5, low): the page's status says what has run, not what has not.
test('G7 review 2: hops-node.md\'s status names the proxy the node runs against on mainnet and the local chain runs, not "not run against a deployed proxy yet"', () => {
  const status = read('docs/hops-node.md').split('\n').find((line) => line.startsWith('Status: '));
  assert.ok(status, 'a status line');
  assert.doesNotMatch(status, /has not run against a deployed proxy/);
  assert.match(status, /release B's proxy as stored on mainnet \(`thor1nkj6v0…qat8r`, code 203\)/);
  // FINISH-FIX (the final audit's finish round): the cut and the spec vectors the page names are the ones the repository holds (the record
  // test-vectors/release-c/cut.json and test-vectors/hops/MANIFEST.json), not those of an earlier round.
  const cut = JSON.parse(read('test-vectors/release-c/cut.json')).build_tree_commit.slice(0, 7);
  assert.ok(status.includes(`on a local chain, against WP-C's proxy of release B and of release C (the cut \`${cut}\``), `the status names the cut ${cut}`);
  // FINAL-REVIEW2 (finding 7, docs/hops-node.md:5): and the contract's record it names is the commit test-vectors/release-c/SOURCE.txt
  // holds (the record was a16ab88 while the line still named 6a0f7be: a resync moves SOURCE.txt and nothing checked the line).
  const record = /^commit: ([0-9a-f]{40})$/m.exec(read('test-vectors/release-c/SOURCE.txt'))[1].slice(0, 7);
  assert.ok(status.includes(`the contract's record \`${record}\``), `the status names the record ${record}`);
  const manifest = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(sourceDir, 'test-vectors', 'hops', 'MANIFEST.json'))).digest('hex').slice(0, 8);
  const intro = read('docs/hops-node.md').split('\n').find((line) => line.startsWith('This page is for operators')) ?? '';
  assert.ok(intro.includes(`spec vectors (manifest \`${manifest}…\``), `the page names the vectors' manifest ${manifest}`);
});

// FINAL-REVIEW1 (docs/hops-node.md, G7 review 2 and the cut 3b2d141 rows, low): since the finish round (e83eb2e) install.sh sends its
// 10 MB request only to the operator's own THORNode (rpc_is_own) and `status` sends none, and the churn-hold limit counts a member whose
// record answers `ready: true` as kept (keptAtMost). The rows say what the code does, not what it did before.
test('FINAL-REVIEW1: hops-node.md\'s rows on the external THORNode\'s request limit and on E-115 say what install.sh and churnHold.ts do since the finish round', () => {
  const install = read('packaging/strict-box/install.sh');
  assert.match(install, /^rpc_is_own\(\) \{/m);
  assert.match(install, /^  if ! rpc_is_own; then record_rpc_body not-own; return 2; fi$/m);
  assert.match(install, /status reads it and sends nothing/);
  assert.match(read('src/hops/node/churnHold.ts'), /const keptAtMost = members\.filter\(node => kept\.includes\(node\) \|\| node\.ready === true\)\.length/);
  const doc = read('docs/hops-node.md');
  const body = lineWith(doc, '| G7 review 2, an external THORNode\'s request limit |');
  assert.doesNotMatch(body, /`install\.sh check`, `start` and `status` send that THORNode/);
  assert.match(body, /`status` sends no request/);
  assert.match(body, /`BOX_HOME\/\.rpc-body`/);
  assert.match(body, /`rpc_is_own`/);
  assert.match(body, /`BOX_THORNODE_RPC_OWN=1`/);
  assert.match(body, /only to the operator's own THORNode/);
  const cut = lineWith(doc, '| The cut `3b2d141` (G7 review 1) |');
  assert.doesNotMatch(cut, /judges a member by `last_active_height` alone/);
  assert.match(cut, /`ready: true`/);
  assert.match(cut, /`keptAtMost`/);
});
