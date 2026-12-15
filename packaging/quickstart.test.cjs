const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

// docs/QUICKSTART.md is the one-page path through docs/OPERATOR-GUIDE-STRICT.md, the Strict node's guide. It has no command of
// its own (each one is the guide's, word for word), it reads in the product's calm voice, and it takes the steps in the order an
// operator takes them. The older relayer's guide (docs/node-operator.md) is not its source.
const repository = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(repository, file), 'utf8');
const quickstart = read('docs/QUICKSTART.md');
const guide = read('docs/OPERATOR-GUIDE-STRICT.md');
const install = read('packaging/strict-box/install.sh');
const squash = (text) => text.replace(/\s+/g, ' ').trim();

const FENCE = /```[a-z]*\n([\s\S]*?)```/g;
const blocks = [...quickstart.matchAll(FENCE)].map((match) => match[1]);
const prose = quickstart.replace(FENCE, '');
// A command is a line of a code block, or a span of inline code that starts with a command word or an /opt path.
const COMMAND_WORD = /^(?:npm|npx|node|thornode|systemctl|install|sha256sum|shasum|tar|curl|journalctl|sudo|bash|sh)(?:\s|$)|^\/opt\//;
const commands = [
  ...blocks.flatMap((block) => block.split('\n').map((line) => line.trim()).filter(Boolean)),
  ...[...prose.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]).filter((span) => COMMAND_WORD.test(span)),
];

test('every command in the quickstart is the Strict guide\'s, word for word', () => {
  assert(commands.length >= 20, `the quickstart shows its commands (${commands.length})`);
  const text = squash(guide);
  for (const command of commands) assert(text.includes(squash(command)), `not in docs/OPERATOR-GUIDE-STRICT.md: ${command}`);
  // The box's commands it uses are the installer's.
  for (const command of commands) {
    const match = /install\.sh ([a-z-]+)/.exec(command);
    if (match) assert.match(install, new RegExp(`^    ${match[1]}\\) cmd_`, 'm'), `install.sh has no ${match[1]}`);
  }
});

test('the quickstart is the Strict node\'s: nothing of the older relayer', () => {
  for (const old of ['runtime.json', 'Midgard', 'redacted-node keygen', 'redacted-node register', 'redacted-node@', 'release.cjs', 'install-linux.sh', 'node-operator.md']) {
    assert(!quickstart.includes(old), `the quickstart names ${old}`);
  }
});

test('the quickstart covers requirements, the checksum, the box, keys, the launch values, registering, the payout, the start and a newer package, in that order', () => {
  assert.deepEqual([...prose.matchAll(/^#{1,6} (.+)$/gm)].map((match) => match[1]), [
    'Run a Redacted Strict node',
    'What you need', 'Check the download', 'Install the box', 'Create the keys', 'Fill in the launch values', 'Register the node',
    'Set your payout', 'Start the node', 'A newer package',
  ]);
  assert(quickstart.split('\n').length <= 140, 'one page');
  // It links to the guide for details, and the link works from docs/ (the copy next to the tarball names the path too).
  const links = [...quickstart.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]);
  assert(links.includes('OPERATOR-GUIDE-STRICT.md'));
  for (const link of links) assert(/^https?:/.test(link) || fs.existsSync(path.join(repository, 'docs', link)), link);
  assert(quickstart.includes('`docs/OPERATOR-GUIDE-STRICT.md` in the package'));
  // The guide has the section the quickstart sends the launch values to.
  assert(quickstart.includes('(section 3 of the guide, "The launch values")') && guide.includes('**The launch values.**'));
  assert(guide.indexOf('**The launch values.**') > guide.indexOf('## 3. Install') && guide.indexOf('**The launch values.**') < guide.indexOf('## 4. Keys'));
});

test('the numbers the quickstart states are the guide\'s and the installer\'s: the launch bond, the disk, the settings of the launch', () => {
  // The bond: 100 RUNE at launch, attached as 10000000000rune (8 decimals); every example of the guide attaches that, none another amount.
  assert(quickstart.includes('100 RUNE') && quickstart.includes('--amount 10000000000rune'));
  const amounts = [...guide.matchAll(/--amount (\d+)rune/g)].map((match) => match[1]);
  assert(amounts.length >= 1);
  assert.deepEqual([...new Set(amounts)], ['10000000000'], 'the guide attaches the launch bond, 100 RUNE');
  assert.equal(10000000000 / 1e8, 100);
  // The disk: the installer refuses less than MIN_DISK_GIB free where THORNode's data lives, and advises RECOMMENDED_DISK_GIB.
  const min = Number(/^MIN_DISK_GIB="\$\{BOX_MIN_DISK_GIB:-(\d+)\}"$/m.exec(install)[1]);
  const advised = Number(/^RECOMMENDED_DISK_GIB=(\d+)$/m.exec(install)[1]);
  assert.deepEqual([min, advised], [500, 1000]);
  assert(quickstart.includes(`less than ${min} GiB free`) && quickstart.includes('1 TB SSD'));
  const row = guide.split('\n').find((line) => line.startsWith('| Disk |')) ?? '';
  assert(row.includes(`${min} GiB free`) && row.includes('1 TB SSD'), 'the guide\'s requirement row is the installer\'s check');
  assert(!/A 500 GB SSD|\| 500 GB SSD \|/.test(guide), 'no text says that a 500 GB disk is enough');
  for (const name of ['REDACTED_PROXY', 'HOPS_OPENINGS_FROM_HEIGHT', 'HOPS_PROXY_RELEASE_CHECKSUMS', 'HOPS_PROXY_RESCUE_CHECKSUMS']) {
    assert(quickstart.includes(`\`${name}\``) && guide.includes(`\`${name}\``), name);
  }
});

test('the guide describes the package and the verifier beside it; the package\'s README points to the quickstart and the guide', () => {
  for (const name of ['packaging/make-dist.sh', 'redacted-node-<short-commit>.tar.gz', 'SHA256SUMS', 'RELEASE.json', 'QUICKSTART.md', 'packaging/SOURCE_COMMIT', 'hops-verify2', 'packaging/independent-verifier.json']) {
    assert(guide.includes(name), `the guide names ${name}`);
  }
  const readme = read('README.md');
  assert(readme.includes('docs/QUICKSTART.md') && readme.includes('docs/OPERATOR-GUIDE-STRICT.md'));
  const other = readme.indexOf('docs/node-operator.md');
  assert(other === -1 || readme.indexOf('docs/OPERATOR-GUIDE-STRICT.md') < other, 'the Strict guide comes first');
});

test('the quickstart keeps the product voice: no dashes for pauses, no product version, no "Label: explanation" colons', () => {
  assert(!/[–—]/.test(quickstart), 'no en or em dash');
  assert(!/\bv2\b/i.test(quickstart), 'no product version');
  assert(!/release [bc]\b/i.test(quickstart) && !/HOPS Strict/.test(quickstart), 'no release names');
  const text = prose.replace(/`[^`\n]*`/g, '').replace(/\]\([^)]*\)/g, ']');
  assert.deepEqual(text.split('\n').filter((line) => /:(\s|$)/.test(line)), [], 'a colon that introduces an explanation');
  assert.deepEqual(text.split('\n').filter((line) => /(^|\s)--(\s|$)/.test(line)), [], 'a double hyphen for a dash');
  assert(!/\*\*[^*]+\*\*/.test(quickstart), 'no bold run-in labels');
});

test('the voice guards are live: each pattern catches the phrasing it is about', () => {
  const colon = (line) => /:(\s|$)/.test(line.replace(/`[^`\n]*`/g, ''));
  assert(colon('Requirements: a Linux host'));
  assert(colon('Note:'));
  assert(!colon('Open `host:port` and continue.'));
  assert(/[–—]/.test('one — two'));
  assert(/\bv2\b/i.test('it ships as v2') && !/\bv2\b/i.test('Node.js v22'));
  assert(/release [bc]\b/i.test('on release C') && !/release [bc]\b/i.test('this release'));
  assert(/(^|\s)--(\s|$)/.test('one -- two') && !/(^|\s)--(\s|$)/.test('use --dry-run'));
});
