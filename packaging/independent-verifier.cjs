const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// The independent verifier the Strict node release is made for (spec 12 R11, §8.5; errata E-44): WP-B's `hops-verify2`
// from the hops integration tree, pinned by its SHA-256 per platform in independent-verifier.json (part of the release, bound
// by its manifest). The service's bootstrap refuses a `command:` verifier whose bytes are not the pin of the platform it
// runs on (a local chain excepted: its stand-ins), and install.sh `verifier FILE` installs only the pinned binary. A pin of
// `null` means the release value for that platform is not cut yet: the node then cannot start on a public chain.

const PIN_FILE = 'independent-verifier.json';
const PLATFORMS = ['linux-x64', 'darwin-arm64'];
const HEX64 = /^[0-9a-f]{64}$/;

// The pin file's exact shape; a pin that is not well-formed is no pin.
function parsePin(text) {
  const pin = JSON.parse(text);
  assert(pin && typeof pin === 'object' && !Array.isArray(pin), 'Runtime: independent-verifier.json is not an object');
  assert.deepEqual(Object.keys(pin).sort(), ['binaries', 'build', 'name', 'protocol', 'set_digest', 'source', 'vk_ids'],
    'Runtime: independent-verifier.json has other fields than the pin');
  assert.equal(pin.name, 'hops-verify2', 'Runtime: independent-verifier.json names another binary');
  assert.equal(pin.protocol, 1, 'Runtime: independent-verifier.json names another protocol');
  assert(HEX64.test(pin.set_digest), 'Runtime: independent-verifier.json carries no set_digest');
  assert(Array.isArray(pin.vk_ids) && pin.vk_ids.length > 0 && pin.vk_ids.every((id) => Number.isInteger(id) && id > 0 && id < 0x10000),
    'Runtime: independent-verifier.json carries no vk_ids');
  assert(typeof pin.source === 'string' && typeof pin.build === 'string', 'Runtime: independent-verifier.json names no source');
  assert.deepEqual(Object.keys(pin.binaries).sort(), [...PLATFORMS].sort(), 'Runtime: independent-verifier.json pins other platforms');
  for (const platform of PLATFORMS) {
    const entry = pin.binaries[platform];
    if (entry === null) continue;
    assert(entry && HEX64.test(entry.sha256) && Number.isSafeInteger(entry.bytes) && entry.bytes > 0 && Object.keys(entry).length === 2,
      `Runtime: independent-verifier.json pins ${platform} badly`);
  }
  return pin;
}

const readPin = (directory) => parsePin(fs.readFileSync(path.join(directory, PIN_FILE), 'utf8'));
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The binary is the release's verifier for this platform: refused with fixed text otherwise (never the file's hash).
function checkPinnedVerifier(binary, pin, platform) {
  const entry = pin.binaries[platform];
  assert(entry !== undefined, `Runtime: the independent verifier is not made for ${platform}`);
  assert(entry !== null, `Runtime: this release pins no independent verifier for ${platform} yet (independent-verifier.json); the node starts only on a local chain`);
  const size = fs.statSync(binary).size;
  assert(size === entry.bytes && sha256(binary) === entry.sha256,
    `Runtime: HOPS_INDEPENDENT_VERIFIER is not the release's ${pin.name} for ${platform} (install it with install.sh verifier FILE)`);
}

module.exports = { PIN_FILE, PLATFORMS, parsePin, readPin, checkPinnedVerifier, sha256 };
