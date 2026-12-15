const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const template = require('./runtime.json');
const { checkRuntime, rejectVoteSender, SAFE_REASON, signerNodeMessages, startupGasCheck } = require('./bootstrap.cjs');
const { assertGasPolicy, createGasMonitor } = require('./gas-policy.cjs');

const filled = () => {
  const runtime = structuredClone(template);
  const signer = (fill) => `thor1${fill.repeat(38)}`;
  runtime.expectedRelayerAddress = signer('q');
  runtime.expectedAdditionalRelayerAddresses = [signer('p'), signer('z'), signer('r')];
  runtime.env.REDACTED_NODE_OPERATOR = signer('y');
  runtime.env.REDACTED_PROXY = `thor1${'q'.repeat(58)}`;
  runtime.env.REDACTED_EXPECTED_PROXY_CODE_ID = '999';
  // D13: the proxy's wasm admin is the upgrade timelock, a contract: its address comes from the deployment.
  runtime.env.REDACTED_EXPECTED_PROXY_ADMIN = `thor1${'x'.repeat(58)}`;
  runtime.env.REDACTED_SCREENING_SNAPSHOT_SIGNERS = `ed25519:${Buffer.alloc(32, 7).toString('base64')}`;
  runtime.env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS = `ed25519:${Buffer.alloc(32, 8).toString('base64')}`;
  // The operator's own tracing RPC and Midgard (audit).
  runtime.env.REDACTED_SCREENING_TX_SEARCH_RPC = 'https://rpc.node.example';
  runtime.env.REDACTED_SCREENING_MIDGARD_URL = 'https://midgard.node.example';
  runtime.env.REDACTED_SCREENING_OPERATOR_HOSTS = 'rpc.node.example,midgard.node.example';
  return runtime;
};

test('the K runtime template keeps the live policy and is refused until its placeholders are filled', () => {
  assert.throws(() => checkRuntime(template), /Unexpected relayer address/);
  const runtime = filled();
  assert.deepEqual(checkRuntime(runtime).nodeMode, 'k');
  assert.doesNotThrow(() => assertGasPolicy(runtime));
  // Only public settings: credentials never appear in runtime.json.
  assert(!Object.keys(runtime.env).some((key) => /DATABASE|SECRET|KEY|TOKEN|PASSWORD/.test(key)));
  for (const mutate of [
    (value) => { value.env.REDACTED_NODE_MODE = 'K'; },
    (value) => { value.env.REDACTED_NODE_OPERATOR = 'thor1invalid'; },
    // D13: the timelock's address must be filled in and well formed (never a placeholder, never nothing).
    (value) => { value.env.REDACTED_EXPECTED_PROXY_ADMIN = '<TIMELOCK_ADDRESS>'; },
    (value) => { value.env.REDACTED_EXPECTED_PROXY_ADMIN = ''; },
    (value) => { delete value.env.REDACTED_EXPECTED_PROXY_ADMIN; },
    (value) => { value.env.REDACTED_EXPECTED_PROXY_ADMIN = 'thor1invalid'; },
    (value) => { value.env.REDACTED_EXPECTED_PROXY_ADMIN = `${'thor1'}${'x'.repeat(58)}`.toUpperCase(); },
    (value) => { value.env.PORT = '80'; },
    (value) => { value.env.CORS_ORIGIN = 'http://ruji.redacted.money'; },
    (value) => { value.env.CORS_ORIGIN = 'https://ruji.redacted.money/path'; },
    (value) => { value.env.TRUST_PROXY_HOPS = '2'; },
    // audit vn35: nginx is the packaged node's only entry point; REQUIRE_HTTPS is always on there,
    // and its loopback development escape hatch has no legitimate packaged use.
    (value) => { value.env.REQUIRE_HTTPS = 'false'; },
    (value) => { delete value.env.REQUIRE_HTTPS; },
    (value) => { value.env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP = 'true'; },
    // audit vn36: an unpinned Ozone auth header name is refused unless explicitly acknowledged.
    (value) => { value.env.REDACTED_SCREENING_OZONE_AUTH_HEADER = 'X-Api-Key'; },
    (value) => { value.env.REDACTED_SCREENING_OZONE_API_KEY = 'x'; },
    (value) => { value.env.REDACTED_SCREENING_SNAPSHOT_SIGNERS = '<OZONE_SNAPSHOT_KEY>'; },
    (value) => { value.env.REDACTED_SCREENING_SNAPSHOT_SIGNERS = ''; },
    (value) => { value.env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS = '<OZONE_RESPONSE_KEY>'; },
    // Online checks of every address (the second opinion, off in the template): only with signed answers.
    (value) => { value.env.REDACTED_SCREENING_OZONE_SECOND_OPINION = 'true'; value.env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS = ''; },
    (value) => { value.env.REDACTED_SCREENING_OZONE_SECOND_OPINION = 'true'; delete value.env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS; },
    (value) => { value.env.REDACTED_RELAYER_SPONSORED_ACTIONS = 'withdraw,call_subwallet'; },
    (value) => { value.publicPrefix = 'http://node.example/private-api'; },
    (value) => { value.host = '0.0.0.0'; },
    (value) => { delete value.env.REDACTED_RELAYER_FAILED_INTENT_JOURNAL; },
    (value) => { value.env.REDACTED_RELAYER_FAILED_INTENT_JOURNAL = '/tmp/failed-intents.json'; },
    // A third party's tracing RPC or Midgard, or none (audit).
    (value) => { value.env.REDACTED_SCREENING_TX_SEARCH_RPC = 'https://thorchain.ibs.team/rpc'; },
    (value) => { delete value.env.REDACTED_SCREENING_TX_SEARCH_RPC; },
    (value) => { value.env.REDACTED_SCREENING_MIDGARD_URL = 'https://gateway.liquify.com/chain/thorchain_midgard'; },
    (value) => { value.env.REDACTED_SCREENING_TX_SEARCH_RPC = '<OPERATOR_TRACING_RPC>'; },
  ]) {
    const candidate = filled();
    mutate(candidate);
    assert.throws(() => checkRuntime(candidate));
  }
  // D12c and D13: the template pins the reviewed proxy build (K_NETWORK_REVIEWED_BUILD, src/v2/node/contract.ts) and expects the upgrade
  // timelock as the proxy's wasm admin: a placeholder for its address, never the DAO core's.
  assert.equal(template.env.REDACTED_NODE_PROXY_CODE_CHECKSUM, '75f4397f58d8d46b690291e8189581f13765139cf9ad1e447a6102b8bede446f');
  assert.equal(template.env.REDACTED_EXPECTED_PROXY_ADMIN, '<TIMELOCK_ADDRESS>');
  assert(!JSON.stringify(template).includes('thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt'), 'the DAO core is not the proxy admin');
  // The timelock's address (a 32-byte contract address), a 20-byte account and `none` (after a ClearAdmin) are accepted as the admin.
  for (const admin of [`thor1${'x'.repeat(58)}`, `thor1${'q'.repeat(38)}`, 'none', 'None']) {
    const candidate = filled();
    candidate.env.REDACTED_EXPECTED_PROXY_ADMIN = admin;
    assert.equal(checkRuntime(candidate).nodeMode, 'k', admin);
  }
  // The template screens on the signed snapshot alone: no screened address (depositor, withdrawal recipient, Spending account) goes to
  // the one central Ozone instance while the snapshot is fresh. An operator switches the online checks on, knowing what that instance sees.
  assert.equal(template.env.REDACTED_SCREENING_OZONE_SECOND_OPINION, 'false', 'snapshot-only by default: no online second opinion')
  // The snapshot is the basis now: the signed copy is refreshed every few minutes.
  assert(Number(template.env.REDACTED_SCREENING_SNAPSHOT_REFRESH_MS) <= 300000, 'the snapshot is refreshed every few minutes')
  // Switched on, with Ozone's pinned response keys, it passes; unsigned answers only without the second opinion.
  const online = filled()
  online.env.REDACTED_SCREENING_OZONE_SECOND_OPINION = 'true'
  assert.equal(checkRuntime(online).nodeMode, 'k', 'online checks are the operator\'s choice')
  const unsignedWithoutLiveApi = filled()
  unsignedWithoutLiveApi.env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS = ''
  assert.equal(checkRuntime(unsignedWithoutLiveApi).nodeMode, 'k', 'unsigned answers only without the second opinion')
  // Legacy (K mode off) runtimes still pass the same checks.
  const legacy = filled();
  delete legacy.env.REDACTED_NODE_MODE;
  assert.equal(checkRuntime(legacy).nodeMode, 'off');
});

test('exits are screened on the last verified snapshot however old it is, unless the operator insists on a fresh basis: off in the template, only 1, true, 0 or false are accepted', () => {
  // The public promise is that withdrawals are always open: the template never ships the setting on.
  assert.equal(template.env.REDACTED_EXITS_REQUIRE_FRESH_SCREENING, 'false');
  for (const value of ['true', '1', 'false', '0', '']) {
    const candidate = filled();
    candidate.env.REDACTED_EXITS_REQUIRE_FRESH_SCREENING = value;
    assert.equal(checkRuntime(candidate).nodeMode, 'k', value);
  }
  const unset = filled();
  delete unset.env.REDACTED_EXITS_REQUIRE_FRESH_SCREENING;
  assert.equal(checkRuntime(unset).nodeMode, 'k', 'unset is off');
  for (const value of ['yes', 'TRUE', 'on', '2', 'True', ' true']) {
    const candidate = filled();
    candidate.env.REDACTED_EXITS_REQUIRE_FRESH_SCREENING = value;
    assert.throws(() => checkRuntime(candidate), (error) => SAFE_REASON.test(error.message) && /REDACTED_EXITS_REQUIRE_FRESH_SCREENING/.test(error.message), value);
  }
});

test('the operator may replace the list of user-priced contracts with a file of their own: an absolute path, or nothing', () => {
  // The template uses the user-priced section of the policy that ships with the release (src/v2/screening/own-funds-contract-policy.json, covered by the release manifest and its pin).
  assert(!('REDACTED_USER_PRICED_CONTRACTS_FILE' in template.env));
  for (const value of [undefined, '', '/opt/redacted-node/user-priced-contracts.json']) {
    const candidate = filled();
    if (value !== undefined) candidate.env.REDACTED_USER_PRICED_CONTRACTS_FILE = value;
    assert.equal(checkRuntime(candidate).nodeMode, 'k', String(value));
  }
  for (const value of ['user-priced.json', './user-priced.json', '../user-priced.json', 'relative/path.json', '/opt/x\0.json']) {
    const candidate = filled();
    candidate.env.REDACTED_USER_PRICED_CONTRACTS_FILE = value;
    assert.throws(() => checkRuntime(candidate), (error) => SAFE_REASON.test(error.message) && /^K mode: REDACTED_USER_PRICED_CONTRACTS_FILE must be an absolute path/.test(error.message) &&
      !error.message.includes(value), JSON.stringify(value));
  }
});

test('REDACTED_NODE_INDEX: own is the template; providers and none take the settings of their own mode and refuse the ones of another', () => {
  assert.equal(template.env.REDACTED_NODE_INDEX, 'own', 'the template stays own');
  const OWN = ['REDACTED_SCREENING_TX_SEARCH_RPC', 'REDACTED_SCREENING_MIDGARD_URL', 'REDACTED_SCREENING_OPERATOR_HOSTS'];
  const PROVIDER = { REDACTED_PROVIDER_1_TX_SEARCH_RPC: 'https://gateway.liquify.com/chain/thorchain_rpc', REDACTED_PROVIDER_1_MIDGARD_URL: 'https://gateway.liquify.com/chain/thorchain_midgard',
    REDACTED_PROVIDER_2_TX_SEARCH_RPC: 'https://rpc.second-provider.example/thorchain', REDACTED_PROVIDER_2_MIDGARD_URL: 'https://midgard.second-provider.example' };
  const mode = (name, extra = {}) => {
    const runtime = filled();
    runtime.env.REDACTED_NODE_INDEX = name;
    if (name !== 'own') for (const key of OWN) delete runtime.env[key];
    Object.assign(runtime.env, name === 'providers' ? PROVIDER : {}, extra);
    return runtime;
  };
  const refuses = (runtime, pattern, label) => assert.throws(() => checkRuntime(runtime), (error) => SAFE_REASON.test(error.message) && pattern.test(error.message), label);
  // own, explicit or by default (unset, empty): the operator's own hosts, as ever.
  for (const value of ['own', '', undefined]) {
    const runtime = filled();
    if (value === undefined) delete runtime.env.REDACTED_NODE_INDEX; else runtime.env.REDACTED_NODE_INDEX = value;
    assert.equal(checkRuntime(runtime).nodeMode, 'k', String(value));
  }
  for (const value of ['Own', 'light', 'provider', 'NONE', ' none']) refuses(mode(value), /^K mode: REDACTED_NODE_INDEX must be own, providers or none$/, value);
  for (const name of Object.keys(PROVIDER)) refuses(mode('own', { [name]: PROVIDER[name] }), new RegExp(`^K mode: ${name} is a setting of REDACTED_NODE_INDEX=providers; remove it or change REDACTED_NODE_INDEX$`), name);
  refuses(mode('own', { REDACTED_PROVIDERS_OWN_FUNDS: 'true', REDACTED_PROVIDER_1_MIDGARD_URL: 'https://x.example' }),
    /^K mode: REDACTED_PROVIDER_1_MIDGARD_URL, REDACTED_PROVIDERS_OWN_FUNDS are settings of REDACTED_NODE_INDEX=providers; remove them or change REDACTED_NODE_INDEX$/, 'two settings');
  // providers: all four, https, never this host, two providers on two hosts; the operator's own hosts have no place.
  assert.equal(checkRuntime(mode('providers')).nodeMode, 'k');
  for (const value of ['true', 'false', '']) assert.equal(checkRuntime(mode('providers', { REDACTED_PROVIDERS_OWN_FUNDS: value })).nodeMode, 'k', value);
  refuses(mode('providers', { REDACTED_PROVIDERS_OWN_FUNDS: 'yes' }), /REDACTED_PROVIDERS_OWN_FUNDS must be true or false/, 'yes');
  for (const name of Object.keys(PROVIDER)) {
    const missing = mode('providers');
    delete missing.env[name];
    refuses(missing, new RegExp(`^K mode: REDACTED_NODE_INDEX=providers needs ${name} `), name);
  }
  for (const value of ['http://gateway.liquify.com/rpc', 'https://127.0.0.1/rpc', 'https://localhost/rpc', 'https://[::1]/rpc', 'https://user:pw@gateway.liquify.com/rpc',
    'https://gateway.liquify.com/rpc?key=secret', 'https://gateway.liquify.com/rpc#x', 'nonsense']) {
    refuses(mode('providers', { REDACTED_PROVIDER_1_TX_SEARCH_RPC: value }), /^K mode: REDACTED_PROVIDER_1_TX_SEARCH_RPC must be a third party's https URL, never this host$/, value);
  }
  for (const [name, value] of [['REDACTED_PROVIDER_2_TX_SEARCH_RPC', 'https://gateway.liquify.com/other'], ['REDACTED_PROVIDER_1_MIDGARD_URL', 'https://MIDGARD.second-provider.example:8443/x']]) {
    refuses(mode('providers', { [name]: value }), /^K mode: the two providers must run on different hosts: no host may serve both/, `${name} ${value}`);
  }
  for (const name of OWN) refuses(mode('providers', { [name]: 'https://rpc.example' }), new RegExp(`^K mode: ${name} names a host of your own, which only REDACTED_NODE_INDEX=own uses; remove it or change REDACTED_NODE_INDEX$`), name);
  // none: a light node, with no Midgard and no provider; its one optional index is a tracing RPC, on which it screens shields by their senders.
  assert.equal(checkRuntime(mode('none')).nodeMode, 'k');
  assert.equal(checkRuntime(mode('none', { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example' })).nodeMode, 'k');
  assert.equal(checkRuntime(mode('none', { REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' })).nodeMode, 'k');
  refuses(mode('none', { REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147' }),
    /^K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC: plain http to this host needs REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP=true on a single-tenant host$/, 'loopback http');
  refuses(mode('none', { REDACTED_SCREENING_TX_SEARCH_RPC: 'http://rpc.example' }), /^K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC$/, 'plain http elsewhere');
  refuses(mode('none', { REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' }),
    /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP is a permission of REDACTED_SCREENING_TX_SEARCH_RPC, which this light node does not set; remove it or set the tracing RPC$/, 'the permission alone');
  // With a tracing RPC it attests own funds (priced by THORNode) unless REDACTED_LIGHT_OWN_FUNDS is false, and only on a basis it can trust the
  // RPC on: its own (this host, a private network, or REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true) or a second one on another host that must
  // agree (REDACTED_SCREENING_TX_SEARCH_RPC_2). Those settings, the shadow Midgard and an own list of user-priced contracts belong to such a node only.
  const tracing = { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://rpc.example' };
  const own = { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' };
  const agreeing = { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.other.example' };
  const loopback = { REDACTED_SCREENING_TX_SEARCH_RPC: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP: 'true' };
  const onlyLight = (name) => new RegExp(`^K mode: ${name} is a setting of a light node with a tracing RPC \\(REDACTED_NODE_INDEX=none and REDACTED_SCREENING_TX_SEARCH_RPC\\); remove it$`);
  const SHADOW_ONLY = /^K mode: REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL compares the own funds a light node attests, which this node does not; remove it$/;
  const NO_BASIS = /^K mode: REDACTED_LIGHT_OWN_FUNDS=true needs a tracing RPC this light node can trust for own funds: your own \(on this host or your private network, or REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true for your own THORNode on another server\), or a second tracing RPC on another host that must agree with it \(REDACTED_SCREENING_TX_SEARCH_RPC_2\)$/;
  const shadow = { REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL: 'https://gateway.liquify.com/chain/thorchain_midgard' };
  const ownList = { REDACTED_USER_PRICED_CONTRACTS_FILE: '/opt/redacted-node/user-priced-contracts.json' };
  for (const basis of [own, agreeing, loopback]) {
    for (const value of ['true', 'false', '']) assert.equal(checkRuntime(mode('none', { ...basis, REDACTED_LIGHT_OWN_FUNDS: value === 'false' ? '' : value })).nodeMode, 'k', value);
  }
  for (const value of ['false', '']) assert.equal(checkRuntime(mode('none', { ...tracing, REDACTED_LIGHT_OWN_FUNDS: value })).nodeMode, 'k', `no basis, ${value}`);
  refuses(mode('none', { ...tracing, REDACTED_LIGHT_OWN_FUNDS: 'true' }), NO_BASIS, 'true without a basis');
  refuses(mode('none', { ...tracing, REDACTED_LIGHT_OWN_FUNDS: 'yes' }), /^K mode: Invalid REDACTED_LIGHT_OWN_FUNDS$/, 'yes');
  refuses(mode('none', { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'yes' }), /^K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC_OWN$/, 'own yes');
  for (const name of ['REDACTED_LIGHT_OWN_FUNDS', 'REDACTED_SCREENING_TX_SEARCH_RPC_OWN', 'REDACTED_SCREENING_TX_SEARCH_RPC_2', 'REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP']) {
    const value = name.endsWith('_2') ? 'https://rpc.other.example' : 'true';
    for (const [label, runtime] of [['own', mode('own', { [name]: value })], ['providers', mode('providers', { [name]: value })],
      ['none without a tracing RPC', mode('none', { [name]: value })]]) refuses(runtime, onlyLight(name), `${name} ${label}`);
  }
  // What does not apply is refused: a basis with own funds off, the declaration for an RPC that is own already, a second RPC beside an own one
  // or on the same host, and the second one's permission without it.
  for (const [label, changes, pattern] of [
    ['own, off', { ...own, REDACTED_LIGHT_OWN_FUNDS: 'false' }, /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_OWN is a basis for own-funds attestations, which REDACTED_LIGHT_OWN_FUNDS=false turns off on this node; remove it$/],
    ['agreeing, off', { ...agreeing, REDACTED_LIGHT_OWN_FUNDS: 'false' }, /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2 is a basis for own-funds attestations/],
    ['declared on this host', { ...loopback, REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'true' }, /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_OWN declares a tracing RPC on a public host your own; REDACTED_SCREENING_TX_SEARCH_RPC is on this host or a private network, which is your own already; remove it$/],
    ['declared false on a private network', { REDACTED_SCREENING_TX_SEARCH_RPC: 'https://10.0.0.5:27147', REDACTED_SCREENING_TX_SEARCH_RPC_OWN: 'false' }, /declares a tracing RPC on a public host your own/],
    ['second beside an own one', { ...own, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.other.example' }, /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2 is a second tracing RPC for a first one that is not your own/],
    ['second beside one on this host', { ...loopback, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://rpc.other.example' }, /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2 is a second tracing RPC for a first one that is not your own/],
    ['second on the same host', { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://RPC.example.:8443/other' }, /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2 must be on another host than REDACTED_SCREENING_TX_SEARCH_RPC: two answers of one host are one source$/],
    ['second over plain http elsewhere', { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'http://rpc.other.example' }, /^K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC_2$/],
    ['second with credentials', { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'https://user:pw@rpc.other.example' }, /^K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC_2$/],
    ['second on loopback without its permission', { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'http://127.0.0.1:27147' }, /^K mode: Invalid REDACTED_SCREENING_TX_SEARCH_RPC_2: plain http to this host needs REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP=true on a single-tenant host$/],
    ['the second permission alone', { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP: 'true' }, /^K mode: REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP is a permission of REDACTED_SCREENING_TX_SEARCH_RPC_2, which this light node does not set; remove it or set the second tracing RPC$/],
  ]) refuses(mode('none', changes), pattern, label);
  assert.equal(checkRuntime(mode('none', { ...tracing, REDACTED_SCREENING_TX_SEARCH_RPC_2: 'http://127.0.0.1:27147', REDACTED_SCREENING_TX_SEARCH_RPC_2_ALLOW_LOOPBACK_HTTP: 'true' })).nodeMode, 'k', 'second on loopback with its permission');
  for (const basis of [own, agreeing]) {
    assert.equal(checkRuntime(mode('none', { ...basis, ...shadow })).nodeMode, 'k', 'shadow');
    assert.equal(checkRuntime(mode('none', { ...basis, ...shadow, REDACTED_LIGHT_OWN_FUNDS: 'true' })).nodeMode, 'k', 'shadow, own funds said');
  }
  for (const [label, runtime] of [['own funds off', mode('none', { ...loopback, ...shadow, REDACTED_LIGHT_OWN_FUNDS: 'false' })], ['no basis', mode('none', { ...tracing, ...shadow })],
    ['no tracing RPC', mode('none', shadow)], ['own', mode('own', shadow)], ['providers', mode('providers', shadow)]]) refuses(runtime, SHADOW_ONLY, label);
  for (const value of ['http://midgard.example', 'https://user:pw@midgard.example', 'https://midgard.example/?key=1', 'nonsense']) {
    refuses(mode('none', { ...own, REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL: value }), /^K mode: Invalid REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL: an https URL of a Midgard$/, value);
  }
  assert.equal(checkRuntime(mode('none', { ...own, ...ownList })).nodeMode, 'k', 'own list with own funds');
  for (const [label, runtime] of [['own funds off', mode('none', { ...loopback, ...ownList, REDACTED_LIGHT_OWN_FUNDS: 'false' })], ['no basis', mode('none', { ...tracing, ...ownList })],
    ['no tracing RPC', mode('none', ownList)]]) {
    refuses(runtime, /^K mode: REDACTED_NODE_INDEX=none is a light node that traces no funding source and has no use for a list of user-priced contracts; remove REDACTED_USER_PRICED_CONTRACTS_FILE$/, label);
  }
  for (const name of [...OWN.filter((item) => item !== 'REDACTED_SCREENING_TX_SEARCH_RPC'), ...Object.keys(PROVIDER), 'REDACTED_PROVIDERS_OWN_FUNDS']) {
    refuses(mode('none', { [name]: name.endsWith('FUNDS') ? 'false' : 'https://rpc.example' }),
      new RegExp(`^K mode: REDACTED_NODE_INDEX=none is a light node and uses no Midgard and no provider \\(its one index is an optional tracing RPC, REDACTED_SCREENING_TX_SEARCH_RPC\\); remove ${name}$`), name);
  }
  // No message shows a value.
  for (const runtime of [mode('providers', { REDACTED_PROVIDER_1_TX_SEARCH_RPC: 'https://user:pw@gateway.liquify.com/rpc?key=secret' }), mode('none', { REDACTED_PROVIDER_1_TX_SEARCH_RPC: 'https://secret.example' })]) {
    assert.throws(() => checkRuntime(runtime), (error) => !/secret|pw@/.test(error.message));
  }
  // Off mode screens nothing: it has no index mode.
  const off = filled();
  delete off.env.REDACTED_NODE_MODE;
  assert.equal(checkRuntime(off).nodeMode, 'off');
  off.env.REDACTED_NODE_INDEX = 'none';
  assert.throws(() => checkRuntime(off), /^AssertionError.*Unexpected REDACTED_NODE_INDEX: only a K mode node has an index mode$|Unexpected REDACTED_NODE_INDEX/);
});

test('bootstrap.cjs asserts the sponsorship policy runtime.json names and pins no registration fee (D2)', () => {
  const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  // The primary signer runs with exactly the cap and limits of runtime.json (gas-policy.cjs registrationSponsorship).
  assert.match(bootstrap, /assert\.deepEqual\(config\.registrationSponsorship, registrationSponsorship\(runtime\), 'Unexpected sponsorship policy'\)/);
  // No amount of the fee anywhere: the DAO can raise it at once, the relayer reads it per registration.
  assert.doesNotMatch(bootstrap, /registration_fee, \{ denom: 'rune', amount:/);
  assert.doesNotMatch(bootstrap, /fee: \{ denom: 'rune', amount: '1' \}/);
  assert.match(bootstrap, /config\.registration_fee\.denom === 'rune'/);
  assert.equal(template.env.REDACTED_REGISTRATION_SPONSOR_MAX_FEE, 'rune=1000000', 'the cap is the launch fee of 0.01 RUNE');
  assert.equal(BigInt(template.env.REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET),
    BigInt(template.env.REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT) * 1000000n, 'the daily budget pays the daily limit at the cap');
});

test('audit: an uncorroborated or positive gas reading at startup pauses relays instead of exiting; --preflight still refuses', async () => {
  const answering = (body) => createGasMonitor(filled(), { log: () => {}, fetchImpl: async () => ({ ok: true, text: async () => body }) });
  const closed = answering('1');
  // Before the fix the service awaited the check and exited (systemd restarted it every 10 s, recovery included).
  assert.equal(await startupGasCheck(closed, '--relay'), false);
  assert.equal(closed.ready(), false, 'relays and submissions stay paused until the providers corroborate a zero');
  await assert.rejects(startupGasCheck(answering('1'), '--preflight'), /below the chain minimum/);
  await assert.rejects(startupGasCheck(answering('garbage'), '--preflight'), /could not be verified/);
  const open = answering('0');
  assert.equal(await startupGasCheck(open, '--relay'), true);
  assert.equal(open.ready(), true);
  const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  assert.match(bootstrap, /await startupGasCheck\(gas, process\.argv\[2\]\)/);
  assert.equal(bootstrap.match(/await gas\.refresh\(\)/g).length, 1, 'start() awaits the gas check only through startupGasCheck');
});

test('audit: the bootstrap checks REDACTED_RPC like every other producer before it connects', () => {
  // Before the fix REDACTED_RPC had no scheme or host check in any start path.
  assert.equal(checkRuntime(filled()).rpcLoopbackHttp, false);
  for (const [rpc, allow] of [
    ['http://127.0.0.1:27147', undefined], ['http://localhost:27147', 'false'], ['http://thorchain.ibs.team/rpc', 'true'],
    ['ws://127.0.0.1:27147', 'true'], ['https://user:pw@rpc.example', undefined], ['https://rpc.example/?key=1', undefined],
    ['nonsense', undefined], [undefined, undefined],
  ]) {
    const runtime = filled();
    runtime.env.REDACTED_RPC = rpc;
    if (allow !== undefined) runtime.env.REDACTED_RPC_ALLOW_LOOPBACK_HTTP = allow;
    assert.throws(() => checkRuntime(runtime), (error) => SAFE_REASON.test(error.message) && /^Runtime: REDACTED_RPC must be https/.test(error.message) &&
      !String(error.message).includes(String(rpc)), `${rpc} ${allow}`);
  }
  for (const rpc of ['http://127.0.0.1:27147', 'http://[::1]:27147', 'http://localhost:27147/']) {
    const runtime = filled();
    runtime.env.REDACTED_RPC = rpc;
    runtime.env.REDACTED_RPC_ALLOW_LOOPBACK_HTTP = 'true';
    assert.equal(checkRuntime(runtime).rpcLoopbackHttp, true, rpc);
  }
});

test('audit vn35: the packaged runtime always requires https and refuses its own loopback development escape hatch', () => {
  const runtime = filled();
  assert.equal(runtime.env.REQUIRE_HTTPS, 'true', 'the template ships it on');
  assert.doesNotThrow(() => checkRuntime(runtime));
  for (const value of ['false', '0', '', undefined]) {
    const candidate = filled();
    if (value === undefined) delete candidate.env.REQUIRE_HTTPS; else candidate.env.REQUIRE_HTTPS = value;
    assert.throws(() => checkRuntime(candidate), /REQUIRE_HTTPS/, String(value));
  }
  // nginx is the only entry point: the escape hatch some producers get (…_ALLOW_LOOPBACK_HTTP=true) has no
  // legitimate use for the packaged node's own https requirement, so it is refused outright, on or off REQUIRE_HTTPS.
  for (const value of ['true', 'TRUE', '1']) {
    const candidate = filled();
    candidate.env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP = value;
    assert.throws(() => checkRuntime(candidate), /REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP/, value);
  }
  for (const value of [undefined, '', 'false']) {
    const candidate = filled();
    if (value !== undefined) candidate.env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP = value;
    assert.doesNotThrow(() => checkRuntime(candidate), String(value));
  }
  // The service is wired to actually enforce it (src/security.ts requireHttpsGate, mounted in src/api.ts).
  const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.ts'), 'utf8');
  assert.match(api, /const requireHttps = parseRequireHttps\(process\.env\.REQUIRE_HTTPS\)/);
  assert.match(api, /app\.use\(requireHttpsGate\(requireHttps, requireHttpsAllowLoopbackHttp\)\)/);
});

test('audit vn36: the Ozone auth header is pinned to "authorization" unless explicitly overridden', () => {
  const runtime = filled();
  assert(!('REDACTED_SCREENING_OZONE_AUTH_HEADER' in runtime.env), 'the template never sets it: the default applies');
  assert.doesNotThrow(() => checkRuntime(runtime));
  for (const value of ['authorization', 'AUTHORIZATION', '']) {
    const candidate = filled();
    candidate.env.REDACTED_SCREENING_OZONE_AUTH_HEADER = value;
    assert.doesNotThrow(() => checkRuntime(candidate), value);
  }
  for (const value of ['X-Api-Key', 'x-ozone-key', 'Authorization ']) {
    const candidate = filled();
    candidate.env.REDACTED_SCREENING_OZONE_AUTH_HEADER = value;
    assert.throws(() => checkRuntime(candidate), /REDACTED_SCREENING_OZONE_AUTH_HEADER/, value);
    // The explicit, documented override makes the same choice pass checkRuntime; src/v2/screening/ozone.ts
    // still separately refuses a name that could never safely carry the key (audit vn36, below).
    candidate.env.REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE = 'true';
    assert.doesNotThrow(() => checkRuntime(candidate), `${value} with the override acknowledged`);
  }
  for (const value of ['false', '', undefined]) {
    const candidate = filled();
    candidate.env.REDACTED_SCREENING_OZONE_AUTH_HEADER = 'X-Api-Key';
    if (value !== undefined) candidate.env.REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE = value;
    assert.throws(() => checkRuntime(candidate), /REDACTED_SCREENING_OZONE_AUTH_HEADER/, String(value));
  }
});

test('only fixed-text node refusals are shown at startup', () => {
  assert(SAFE_REASON.test('Relayer node is not ready: signer s2 is not the operator or a linked relayer of this node'));
  assert(SAFE_REASON.test('The contract attestation digest differs from this node software; refusing to start'));
  assert(SAFE_REASON.test('K mode: REDACTED_SCREENING_SNAPSHOT_URL needs REDACTED_SCREENING_SNAPSHOT_SIGNERS (the pinned Ozone snapshot keys)'));
  assert(SAFE_REASON.test('K mode needs REDACTED_SCREENING_MIDGARD_URL (Midgard, for the funding sources of a shield)'));
  assert(SAFE_REASON.test('K mode must sponsor every free relay action; missing: withdraw'));
  assert(!SAFE_REASON.test('fetch failed https://rpc.example?key=secret'));
});

test('the packaged unit loads every signer, the attestation key and the Ozone key as credentials', () => {
  const unit = fs.readFileSync(path.join(__dirname, 'redacted-node@.service'), 'utf8');
  const loads = [...unit.matchAll(/^LoadCredential=([^:]+):(.+)$/gm)].map((match) => [match[1], match[2]]);
  assert.deepEqual(loads, [
    ['relayer.key', '/etc/redacted-node/relayer.key'], ['relayer-2.key', '/etc/redacted-node/relayer-2.key'],
    ['relayer-3.key', '/etc/redacted-node/relayer-3.key'], ['relayer-4.key', '/etc/redacted-node/relayer-4.key'],
    ['attestation.key', '/etc/redacted-node/attestation.key'], ['ozone-api.key', '/etc/redacted-node/ozone-api.key'],
    ['operator.key', '/etc/redacted-node/operator.key'],
  ]);
  const defaults = [...unit.matchAll(/^SetCredential=([^:]+):$/gm)].map((match) => match[1]);
  // The operator key has an empty default: a node without it (the default vote sender) starts as before.
  assert.deepEqual(defaults, ['relayer-2.key', 'relayer-3.key', 'relayer-4.key', 'attestation.key', 'ozone-api.key', 'operator.key']);
  assert(!defaults.includes('relayer.key'), 'the primary signer is always required');
  assert.match(unit, /^StateDirectory=redacted-node\/sponsorship redacted-node\/screening redacted-node\/relay$/m);
  // The failed-relay journal lives in that state directory, and runtime.json must name it.
  assert.equal(template.env.REDACTED_RELAYER_FAILED_INTENT_JOURNAL, '/var/lib/redacted-node/relay/failed-intents.json');
  assert.match(unit, /^UnsetEnvironment=.*REDACTED_NODE_ATTESTATION_KEY.*REDACTED_SCREENING_OZONE_API_KEY.*REDACTED_NODE_OPERATOR_KEY/m);
  // As many signer credentials as runtime.json names (the official four-signer node).
  assert.equal(1 + template.expectedAdditionalRelayerAddresses.length, loads.filter(([name]) => name.startsWith('relayer')).length);
});

test('D10/D10b: K-mode signers send the admission crank and the reject votes unless the runtime says otherwise', () => {
  const withEnv = (env) => ({ ...template, env: { ...template.env, ...env } });
  assert.deepEqual(signerNodeMessages(template), ['admit_deposits', 'reject_pending_deposit']);
  assert.equal(rejectVoteSender(template), 'relayer', 'the template sends reject votes from a linked relayer account');
  assert.deepEqual(signerNodeMessages(withEnv({ REDACTED_NODE_ADMISSION_CRANK: 'false' })), ['reject_pending_deposit']);
  // The operator sends them (its own vote-only signer), or nobody does: the relay signers then never may.
  assert.deepEqual(signerNodeMessages(withEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: 'operator' })), ['admit_deposits']);
  assert.deepEqual(signerNodeMessages(withEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: 'off', REDACTED_NODE_ADMISSION_CRANK: 'false' })), []);
  const runtime = filled();
  assert.equal(checkRuntime(runtime).nodeMode, 'k');
  for (const env of [{ REDACTED_NODE_REJECT_VOTE_SENDER: 'dao' }, { REDACTED_NODE_REJECT_VOTE_SENDER: 'Relayer' }, { REDACTED_NODE_ADMISSION_CRANK: 'yes' }]) {
    assert.throws(() => checkRuntime({ ...runtime, env: { ...runtime.env, ...env } }), /REDACTED_NODE_(REJECT_VOTE_SENDER|ADMISSION_CRANK)/);
  }
  // Empty or unset means the default (relayer), like src/v2/nodeConfig.ts.
  assert.equal(rejectVoteSender(withEnv({ REDACTED_NODE_REJECT_VOTE_SENDER: '' })), 'relayer');
  for (const sender of ['relayer', 'operator', 'off']) {
    assert.equal(checkRuntime({ ...runtime, env: { ...runtime.env, REDACTED_NODE_REJECT_VOTE_SENDER: sender } }).nodeMode, 'k', sender);
  }
  const bootstrapSource = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  // The operator key is read only for the operator sender, and its signer sends reject votes and relays nothing.
  assert.match(bootstrapSource, /rejectVoteSender\(runtime\) === 'operator' \? readDedicatedCredential\(credentials, 'operator\.key'\) : undefined/);
  assert.match(bootstrapSource, /sender: operatorAddress, accountNumber: accountNumbers\.get\(operatorAddress\), sponsorsRegistration: false, relays: false,\s+nodeMessages: \['reject_pending_deposit'\]/);
  const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  // The service's signers are created with exactly these, and each signer's gate allows exactly these.
  assert.match(bootstrap, /assert\.deepEqual\(config\.nodeMessages \?\? \[\], nodeMode === 'k' \? signerNodeMessages\(runtime\) : \[\]/);
  assert.match(bootstrap, /nodeMessages: nodeMode === 'k' \? signerNodeMessages\(runtime\) : \[\],/);
});

test('D16: every K-mode signer may send the churn crank as it may send the heartbeat, no switch; the operator\'s vote-only signer may not', () => {
  const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.ts'), 'utf8');
  // The signers are created with the flag in K mode and in no other mode, and each signer's gate allows exactly what it was created with.
  assert.match(api, /nodeHeartbeat: true, nodeChurn: true, nodeMessages: node\.nodeMessages/);
  assert.match(bootstrap, /assert\.equal\(config\.nodeChurn === true, nodeMode === 'k', 'Unexpected churn configuration'\)/);
  assert.match(bootstrap, /sponsorsRegistration: primary, heartbeat: nodeMode === 'k', churn: nodeMode === 'k',/);
  // The operator's vote-only signer sends reject votes and nothing else: no heartbeat, no crank.
  assert.match(bootstrap, /config\.nodeHeartbeat !== true && config\.nodeChurn !== true && config\.registrationSponsorship === undefined/);
  // No setting switches it off (like the heartbeat); the other node-service messages keep theirs.
  const template = require('./runtime.json');
  assert(!Object.keys(template.env).some((name) => /CHURN/.test(name)));
  assert.deepEqual(signerNodeMessages(template), ['admit_deposits', 'reject_pending_deposit']);
});

test('every signer signs for REDACTED_CHAIN_ID, and each gate checks the signature against its pinned account number', () => {
  const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  // The relayer signs with explicit signer data naming REDACTED_CHAIN_ID (src/v2/relayer.ts); the bootstrap refuses anything else.
  assert.match(bootstrap, /assert\.equal\(config\.chainId, runtime\.env\.REDACTED_CHAIN_ID, 'Unexpected signing chain id'\)/);
  // The startup check names the reason in fixed text (SAFE_REASON shows it).
  assert.match(bootstrap, /'Chain: REDACTED_RPC serves another network than REDACTED_CHAIN_ID; refusing to start'/);
  assert.match('Chain: REDACTED_RPC serves another network than REDACTED_CHAIN_ID; refusing to start', SAFE_REASON);
  // Each signer's account number is read at start and handed to its own gate.
  assert.match(bootstrap, /accountNumbers\.set\(signer, found\.accountNumber\)/);
  assert.match(bootstrap, /sender, accountNumber: accountNumbers\.get\(sender\), sponsorsRegistration: primary/);
});

test('audit vn37: off mode is checked against the chain, not the runtime file; its refusal is shown', () => {
  // checkRuntime cannot see the chain: an off-mode runtime with the full sponsorship still passes it (the legacy test
  // above); the service and the bootstrap refuse it against a K proxy with fixed text.
  const legacy = filled();
  delete legacy.env.REDACTED_NODE_MODE;
  assert.equal(checkRuntime(legacy).nodeMode, 'off');
  assert(legacy.env.REDACTED_RELAYER_SPONSORED_ACTIONS.split(',').includes('shield_from_subwallet'));
  for (const text of [
    'Mode: REDACTED_PROXY is a K proxy (it has a node network) and REDACTED_NODE_MODE is off, which screens nothing; start the node in K mode (REDACTED_NODE_MODE=k)',
    'Mode: whether REDACTED_PROXY is a K proxy could not be read; REDACTED_NODE_MODE off does not start until it can',
  ]) assert.match(text, SAFE_REASON);
  const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.cjs'), 'utf8');
  assert.match(bootstrap, /if \(nodeMode === 'off'\) \{[\s\S]*?await assertOffModeProxy\(/);
  // The service shows the same refusals itself (the bootstrap silences console.error).
  const api = fs.readFileSync(path.join(__dirname, '..', 'src', 'api.ts'), 'utf8');
  assert.match(api, /Chain: \|Mode: \)/);
  assert.match(api, /if \(readKind\) await assertOffModeProxy\(readKind\)/);
});

test('the packaged operator tool hands it its environment (REDACTED_RPC_ALLOW_LOOPBACK_HTTP, as the service reads it)', () => {
  const launcher = fs.readFileSync(path.join(__dirname, 'node-cli.cjs'), 'utf8');
  assert.match(launcher, /runNodeCli\(process\.argv\.slice\(2\), \{ io, env: process\.env \}\)/);
});
