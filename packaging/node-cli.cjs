const path = require('node:path');
const { createRequire } = require('node:module');
// The operator tool from this release's own verified source (never a copy):
// runs src/v2/node/cli.ts with the release's Node.js and ts-node. As root, only
// from a release no other account can write (node_modules included), also when
// started without the redacted-node launcher's own check.
const release = require('./release.cjs');
release.verifyRelease(__dirname);
if (typeof process.getuid === 'function' && process.getuid() === 0) release.assertRootOwnedRelease(__dirname);
const source = path.join(__dirname, 'source');
const sourceRequire = createRequire(path.join(source, 'package.json'));
process.env.TS_NODE_PROJECT = path.join(source, 'tsconfig.json');
sourceRequire('ts-node/register');
const { runNodeCli } = sourceRequire(path.join(source, 'src/v2/node/cli.ts'));
const readline = require('node:readline');
const io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  confirm: process.stdin.isTTY ? (question) => new Promise((resolve) => {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
    prompt.question(`${question} [y/N] `, (answer) => { prompt.close(); resolve(/^y(es)?$/i.test(answer.trim())); });
  }) : undefined,
};
// The environment too: REDACTED_RPC_ALLOW_LOOPBACK_HTTP is read from it as the service reads it.
runNodeCli(process.argv.slice(2), { io, env: process.env }).then((code) => { process.exitCode = code; });
