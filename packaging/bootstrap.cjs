const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { BlockList, isIP } = require('node:net');
const { createRequire } = require('node:module');
const { verifyRelease, assertRootOwnedRelease } = require('./release.cjs');
const { createGasMonitor, registrationSponsorship, requiresVerifiedGas } = require('./gas-policy.cjs');
const { readDedicatedCredential, readOzoneApiKey } = require('./credential-policy.cjs');
const { createSubmissionGate, relayUnavailableResponse } = require('./submission-policy.cjs');

// Node edition of relayer-release/bootstrap.cjs: the same startup checks, with
// the origin taken from runtime.json (validated, not hard-coded) and, in K
// mode (env.REDACTED_NODE_MODE = "k"), the attestation key and the optional Ozone API
// key as systemd credentials and the node-state gate in --preflight.

const THOR = /^thor1[02-9ac-hj-np-z]{38}(?:[02-9ac-hj-np-z]{20})?$/;
const SECRET_NAME = /DATABASE|SECRET|KEY|TOKEN|PASSWORD/;
// The one listener: redacted-node@<id>.socket (mode 0660, group redacted-node-api),
// which nginx-private-api.conf proxies to. No TCP port: a loopback port is free
// while the node is down or starting, and any local account could take it.
const SOCKET_PATH = '/run/redacted-node/api.sock';
// sd_listen_fds(3): systemd passes listening sockets from this descriptor on.
const SD_LISTEN_FDS_START = 3;

// 127.0.0.0/8, ::1 (also IPv4-mapped or bracketed) or localhost.
function isLoopbackHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const v4 = /^(?:::ffff:)?(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(host);
  return host === 'localhost' || (v4 !== null && v4[1] === '127') || /^(0{1,4}:){7}0{0,3}1$|^::(0{1,4}:){0,6}0{0,3}1$/.test(host);
}

// This host or a private network, in every form a URL can name it (src/v2/endpoints.ts isThisHostOrPrivate, the same rule): localhost,
// *.localhost, a name with a trailing dot, 127/8, 0/8, ::1, ::, the private, shared and link-local ranges, also IPv4-mapped in either notation.
// A provider of REDACTED_NODE_INDEX=providers is never one of these.
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10]]) NOT_PUBLIC.addSubnet(network, prefix, 'ipv6');
function isThisHostOrPrivate(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const family = isIP(host);
  return family !== 0 && NOT_PUBLIC.check(host, family === 4 ? 'ipv4' : 'ipv6');
}
const normalizedHost = (hostname) => String(hostname).toLowerCase().replace(/\.$/, '');

// REDACTED_RPC, which the bootstrap itself connects to first (src/v2/endpoints.ts
// applies the same rule to every producer): https, or plain http to this host
// only with REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true; no credentials, query or fragment.
// Fixed text: the value is never shown.
function checkRpcUrl(env) {
  let url;
  try { url = new URL(env.REDACTED_RPC); } catch (_error) { url = undefined; }
  const loopbackHttp = url !== undefined && url.protocol === 'http:' && isLoopbackHost(url.hostname);
  assert(url !== undefined && (url.protocol === 'https:' || (loopbackHttp && env.REDACTED_RPC_ALLOW_LOOPBACK_HTTP === 'true')) &&
    url.hostname && !url.username && !url.password && !url.search && !url.hash,
  'Runtime: REDACTED_RPC must be https, or plain http to this host with REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true (single-tenant host only)');
  return loopbackHttp;
}

// The node-service messages every K-mode signer may send besides relays (src/v2/nodeService.ts nodeMessages): the admission
// crank unless REDACTED_NODE_ADMISSION_CRANK=false, and the reject votes when a linked relayer account sends them
// (REDACTED_NODE_REJECT_VOTE_SENDER=relayer, the default). The heartbeat and, since D16, the churn's crank are no switch: every
// K-mode signer has both, as `nodeHeartbeat` and `nodeChurn` in its configuration and `heartbeat` and `churn` in its gate.
function signerNodeMessages(runtime) {
  return [
    ...(runtime.env.REDACTED_NODE_ADMISSION_CRANK === 'false' ? [] : ['admit_deposits']),
    // D10b: the node's linked relayer accounts cast its reject votes unless the operator or nobody does.
    ...(rejectVoteSender(runtime) === 'relayer' ? ['reject_pending_deposit'] : []),
  ];
}

// Who sends the automatic reject votes (src/v2/nodeConfig.ts): relayer (default), operator or off.
function rejectVoteSender(runtime) {
  const sender = runtime.env.REDACTED_NODE_REJECT_VOTE_SENDER;
  return sender === undefined || sender === '' ? 'relayer' : sender;
}

// REDACTED_NODE_INDEX (src/v2/indexMode.ts): where the history behind shields and deposits comes from. `own` (the default and the
// template's): the operator's own tracing RPC and Midgard. `providers`: two independent third-party sources, each a tracing RPC and a
// Midgard on a host of its own. `none`: a light node, with no Midgard and no provider, and optionally a tracing RPC on which it screens a
// shield by its senders (src/v2/screening/shieldSenders.ts). Each mode takes its own settings and refuses the ones that belong to another,
// so that none is silently ignored (src/v2/nodeConfig.ts checks the same, with the same words).
const INDEX_MODES = ['own', 'providers', 'none'];
const OWN_INDEX_SETTINGS = [
  'REDACTED_SCREENING_TX_SEARCH_RPC', 'REDACTED_SCREENING_MIDGARD_URL', 'REDACTED_SCREENING_OPERATOR_HOSTS',
  'REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP', 'REDACTED_SCREENING_MIDGARD_URL_ALLOW_LOOPBACK_HTTP',
];
// The one index a light node may have: a tracing RPC and the permission to reach it over plain http on this host (src/v2/indexMode.ts).
const LIGHT_INDEX_SETTINGS = ['REDACTED_SCREENING_TX_SEARCH_RPC', 'REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP'];
const PROVIDER_SETTINGS = [
  ['REDACTED_PROVIDER_1_TX_SEARCH_RPC', 'REDACTED_PROVIDER_1_MIDGARD_URL'],
  ['REDACTED_PROVIDER_2_TX_SEARCH_RPC', 'REDACTED_PROVIDER_2_MIDGARD_URL'],
];
const PROVIDERS_OWN_FUNDS = 'REDACTED_PROVIDERS_OWN_FUNDS';
// A light node with a tracing RPC attests own funds, priced by THORNode's pool depths, unless this is `false`, and only on a tracing RPC it
// can trust for them: its own (this host or a private network, or REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true for the operator's own THORNode
// on a public host), or a second one on another host that must agree (REDACTED_SCREENING_TX_SEARCH_RPC_2, the first one's URL rules); the
// shadow Midgard compares its readings (src/v2/indexMode.ts). All of them belong to such a node only.
const LIGHT_OWN_FUNDS = 'REDACTED_LIGHT_OWN_FUNDS';
const LIGHT_RPC_OWN = 'REDACTED_SCREENING_TX_SEARCH_RPC_OWN';
const LIGHT_SECOND_RPC = 'REDACTED_SCREENING_TX_SEARCH_RPC_2';
const LIGHT_OWN_FUNDS_RPC_SETTINGS = [LIGHT_RPC_OWN, LIGHT_SECOND_RPC, `${LIGHT_SECOND_RPC}_ALLOW_LOOPBACK_HTTP`];
const OWN_FUNDS_SHADOW_MIDGARD = 'REDACTED_OWN_FUNDS_SHADOW_MIDGARD_URL';
const given = (env, name) => env[name] !== undefined && env[name] !== '';

function indexMode(env) {
  return env.REDACTED_NODE_INDEX === undefined || env.REDACTED_NODE_INDEX === '' ? 'own' : env.REDACTED_NODE_INDEX;
}

// A light node's tracing RPC (and its second one), with the rule of every producer (src/v2/endpoints.ts parseProducerUrl): https on any host,
// or plain http to this host with <name>_ALLOW_LOOPBACK_HTTP=true; no credentials, query or fragment. Fixed text: the value is never shown.
// Returns the URL.
function checkLightTracingRpc(env, name = 'REDACTED_SCREENING_TX_SEARCH_RPC') {
  const permission = env[`${name}_ALLOW_LOOPBACK_HTTP`];
  assert([undefined, '', 'false', 'true'].includes(permission), `K mode: Invalid ${name}_ALLOW_LOOPBACK_HTTP`);
  let url;
  try { url = new URL(env[name]); } catch (_error) { url = undefined; }
  assert(url !== undefined, `K mode: Invalid ${name}`);
  const loopbackHttp = url.protocol === 'http:' && isLoopbackHost(url.hostname);
  assert(!loopbackHttp || permission === 'true', `K mode: Invalid ${name}: plain http to this host needs ${name}_ALLOW_LOOPBACK_HTTP=true on a single-tenant host`);
  assert((url.protocol === 'https:' || loopbackHttp) && url.hostname && !url.username && !url.password && !url.search && !url.hash, `K mode: Invalid ${name}`);
  return url;
}

// The basis a light node with a tracing RPC trusts it on for own funds (src/v2/nodeConfig.ts, in the same order and words): `own` (this host
// or a private network, or REDACTED_SCREENING_TX_SEARCH_RPC_OWN=true), `agreeing` (a second tracing RPC on another host), or none. What does
// not apply is refused: either basis setting with own funds off, the declaration for an RPC that is own already, a second RPC beside an own
// one or on the same host, and REDACTED_LIGHT_OWN_FUNDS=true without a basis.
function lightOwnFundsBasis(env) {
  const wanted = env[LIGHT_OWN_FUNDS] !== 'false';
  const url = checkLightTracingRpc(env);
  assert(['true', 'false', undefined, ''].includes(env[LIGHT_RPC_OWN]), `K mode: Invalid ${LIGHT_RPC_OWN}`);
  const declared = env[LIGHT_RPC_OWN] === 'true';
  const ownHost = isThisHostOrPrivate(url.hostname);
  if (!wanted) {
    const basis = LIGHT_OWN_FUNDS_RPC_SETTINGS.find((name) => given(env, name));
    assert(basis === undefined, `K mode: ${basis} is a basis for own-funds attestations, which ${LIGHT_OWN_FUNDS}=false turns off on this node; remove it`);
  }
  assert(!(given(env, LIGHT_RPC_OWN) && ownHost),
    `K mode: ${LIGHT_RPC_OWN} declares a tracing RPC on a public host your own; REDACTED_SCREENING_TX_SEARCH_RPC is on this host or a private network, which is your own already; remove it`);
  assert(!given(env, `${LIGHT_SECOND_RPC}_ALLOW_LOOPBACK_HTTP`) || given(env, LIGHT_SECOND_RPC),
    `K mode: ${LIGHT_SECOND_RPC}_ALLOW_LOOPBACK_HTTP is a permission of ${LIGHT_SECOND_RPC}, which this light node does not set; remove it or set the second tracing RPC`);
  let second;
  if (given(env, LIGHT_SECOND_RPC)) {
    assert(!ownHost && !declared,
      `K mode: ${LIGHT_SECOND_RPC} is a second tracing RPC for a first one that is not your own, and REDACTED_SCREENING_TX_SEARCH_RPC is your own (this host, a private network or ${LIGHT_RPC_OWN}=true); remove it`);
    second = checkLightTracingRpc(env, LIGHT_SECOND_RPC);
    assert(normalizedHost(second.hostname) !== normalizedHost(url.hostname),
      `K mode: ${LIGHT_SECOND_RPC} must be on another host than REDACTED_SCREENING_TX_SEARCH_RPC: two answers of one host are one source`);
  }
  const basis = ownHost || declared ? 'own' : second ? 'agreeing' : undefined;
  assert(env[LIGHT_OWN_FUNDS] !== 'true' || basis !== undefined,
    `K mode: ${LIGHT_OWN_FUNDS}=true needs a tracing RPC this light node can trust for own funds: your own (on this host or your private network, ` +
    `or ${LIGHT_RPC_OWN}=true for your own THORNode on another server), or a second tracing RPC on another host that must agree with it (${LIGHT_SECOND_RPC})`);
  return basis;
}

// A provider's URL: https, a host that is not this one, no credentials, query or fragment. Fixed text: the value is never shown.
function providerHost(env, name) {
  assert(given(env, name), `K mode: REDACTED_NODE_INDEX=providers needs ${name} (a provider's tracing RPC and Midgard, two providers)`);
  let url;
  try { url = new URL(env[name]); } catch (_error) { url = undefined; }
  assert(url !== undefined && url.protocol === 'https:' && url.hostname && !isThisHostOrPrivate(url.hostname) && !url.username && !url.password && !url.search && !url.hash,
    `K mode: ${name} must be a third party's https URL, never this host`);
  return normalizedHost(url.hostname);
}

function checkIndex(env) {
  const mode = indexMode(env);
  assert(INDEX_MODES.includes(mode), 'K mode: REDACTED_NODE_INDEX must be own, providers or none');
  // The same words as src/v2/nodeConfig.ts: the names of the settings, never a value.
  const refuse = (names) => {
    const found = names.filter((name) => given(env, name));
    if (found.length === 0) return;
    const list = found.join(', ');
    const one = found.length === 1;
    if (mode === 'none') {
      assert.fail(`K mode: REDACTED_NODE_INDEX=none is a light node and uses no Midgard and no provider (its one index is an optional tracing RPC, REDACTED_SCREENING_TX_SEARCH_RPC); remove ${list}`);
    }
    assert.fail(mode === 'own'
      ? `K mode: ${list} ${one ? 'is a setting' : 'are settings'} of REDACTED_NODE_INDEX=providers; remove ${one ? 'it' : 'them'} or change REDACTED_NODE_INDEX`
      : `K mode: ${list} ${one ? 'names a host' : 'name hosts'} of your own, which only REDACTED_NODE_INDEX=own uses; remove ${one ? 'it' : 'them'} or change REDACTED_NODE_INDEX`);
  };
  const providerNames = [...PROVIDER_SETTINGS.flat(), PROVIDERS_OWN_FUNDS];
  // The same words as src/v2/nodeConfig.ts for the settings of a light node's own funds.
  const lightTracing = mode === 'none' && given(env, 'REDACTED_SCREENING_TX_SEARCH_RPC');
  for (const name of [LIGHT_OWN_FUNDS, ...LIGHT_OWN_FUNDS_RPC_SETTINGS]) {
    assert(lightTracing || !given(env, name),
      `K mode: ${name} is a setting of a light node with a tracing RPC (REDACTED_NODE_INDEX=none and REDACTED_SCREENING_TX_SEARCH_RPC); remove it`);
  }
  assert(['true', 'false', undefined, ''].includes(env[LIGHT_OWN_FUNDS]), `K mode: Invalid ${LIGHT_OWN_FUNDS}`);
  const basis = lightTracing ? lightOwnFundsBasis(env) : undefined;
  const lightOwnFunds = lightTracing && env[LIGHT_OWN_FUNDS] !== 'false' && basis !== undefined;
  assert(lightOwnFunds || !given(env, OWN_FUNDS_SHADOW_MIDGARD),
    `K mode: ${OWN_FUNDS_SHADOW_MIDGARD} compares the own funds a light node attests, which this node does not; remove it`);
  if (given(env, OWN_FUNDS_SHADOW_MIDGARD)) {
    let url;
    try { url = new URL(env[OWN_FUNDS_SHADOW_MIDGARD]); } catch (_error) { url = undefined; }
    assert(url !== undefined && url.protocol === 'https:' && url.hostname && !url.username && !url.password && !url.search && !url.hash,
      `K mode: Invalid ${OWN_FUNDS_SHADOW_MIDGARD}: an https URL of a Midgard`);
  }
  if (mode === 'own') {
    // The funding-source tracing RPC and Midgard decide what a shield may move: the operator's own
    // (audit), on this host or on a host REDACTED_SCREENING_OPERATOR_HOSTS pins; src checks the rest.
    refuse(providerNames);
    const operatorHosts = String(env.REDACTED_SCREENING_OPERATOR_HOSTS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    const operatorRun = (value) => {
      let url;
      try { url = new URL(value); } catch (_error) { return false; }
      return ['https:', 'http:'].includes(url.protocol) && (isLoopbackHost(url.hostname) || operatorHosts.includes(url.hostname.toLowerCase()));
    };
    assert(operatorRun(env.REDACTED_SCREENING_TX_SEARCH_RPC),
      'K mode: REDACTED_SCREENING_TX_SEARCH_RPC must be the operator\'s own tracing RPC (this host, or a host in REDACTED_SCREENING_OPERATOR_HOSTS)');
    assert(operatorRun(env.REDACTED_SCREENING_MIDGARD_URL),
      'K mode: REDACTED_SCREENING_MIDGARD_URL must be the operator\'s own Midgard (this host, or a host in REDACTED_SCREENING_OPERATOR_HOSTS)');
  } else if (mode === 'providers') {
    refuse(OWN_INDEX_SETTINGS);
    // Two sources, and no host serves both: one of them cannot be both.
    const [first, second] = PROVIDER_SETTINGS.map((names) => new Set(names.map((name) => providerHost(env, name))));
    assert(![...first].some((host) => second.has(host)),
      'K mode: the two providers must run on different hosts: no host may serve both (REDACTED_PROVIDER_1_* and REDACTED_PROVIDER_2_*)');
    assert(['true', 'false', undefined, ''].includes(env[PROVIDERS_OWN_FUNDS]), `K mode: ${PROVIDERS_OWN_FUNDS} must be true or false`);
  } else {
    refuse([...providerNames, ...OWN_INDEX_SETTINGS.filter((name) => !LIGHT_INDEX_SETTINGS.includes(name))]);
    // Its one optional index: a tracing RPC, to screen a shield by its senders; its permission only with it.
    if (given(env, 'REDACTED_SCREENING_TX_SEARCH_RPC')) checkLightTracingRpc(env);
    else {
      assert(!given(env, 'REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP'),
        'K mode: REDACTED_SCREENING_TX_SEARCH_RPC_ALLOW_LOOPBACK_HTTP is a permission of REDACTED_SCREENING_TX_SEARCH_RPC, which this light node does not set; remove it or set the tracing RPC');
    }
    // A light node without own funds traces nothing a list of user-priced contracts could guard: refused, never silently ignored.
    assert(lightOwnFunds || !given(env, 'REDACTED_USER_PRICED_CONTRACTS_FILE'),
      'K mode: REDACTED_NODE_INDEX=none is a light node that traces no funding source and has no use for a list of user-priced contracts; remove REDACTED_USER_PRICED_CONTRACTS_FILE');
  }
}

// Everything that can be checked without keys or the network.
function checkRuntime(runtime) {
  assert(runtime.socket === SOCKET_PATH && !('host' in runtime),
    `Systemd socket: runtime.json must name "socket": "${SOCKET_PATH}" and no "host" (the node has no TCP listener)`);
  const env = runtime.env;
  assert(env && typeof env === 'object', 'runtime.json has no env');
  assert(!Object.keys(env).some((key) => SECRET_NAME.test(key)), 'Only public config is allowed');
  assert(!['PORT', 'LISTEN_HOST'].some((key) => key in env), 'Systemd socket: runtime.json must not set PORT or LISTEN_HOST (the node has no TCP listener)');
  const origins = String(env.CORS_ORIGIN).split(',');
  for (const origin of origins) {
    const url = new URL(origin);
    assert(url.protocol === 'https:' && url.origin === origin, 'CORS_ORIGIN must list exact https origins');
  }
  assert.equal(env.TRUST_PROXY_HOPS, '1');
  // nginx is the packaged node's only entry point (packaging/nginx-private-api.conf): the service
  // itself refuses a request whose trusted X-Forwarded-Proto is not https once REQUIRE_HTTPS is
  // true, and the packaged runtime always sets it. Its development escape hatch has no legitimate
  // use here (there is no loopback client but nginx), so it is refused outright (audit vn35).
  assert.equal(env.REQUIRE_HTTPS, 'true', 'runtime.json must set REQUIRE_HTTPS=true (nginx is the packaged node\'s only entry point)');
  assert(env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP === undefined || env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP === '' ||
    env.REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP === 'false', 'REQUIRE_HTTPS_ALLOW_LOOPBACK_HTTP is a development escape hatch and is refused here');
  // Relays that failed on-chain stay retired across restarts (redacted-node@.service StateDirectory).
  assert.equal(env.REDACTED_RELAYER_FAILED_INTENT_JOURNAL, '/var/lib/redacted-node/relay/failed-intents.json', 'Unexpected failed-relay journal');
  assert.equal(env.PREFIX, 'thor');
  const rpcLoopbackHttp = checkRpcUrl(env);
  assert(THOR.test(runtime.expectedRelayerAddress), 'Unexpected relayer address');
  const additional = runtime.expectedAdditionalRelayerAddresses ?? [];
  assert(Array.isArray(additional) && additional.length <= 15 && additional.every((value) => THOR.test(value)),
    'Unexpected additional relayer addresses');
  // The proxy's wasm admin, attested at start and on every fee-policy read (src/v2/chain.ts): since D13 the upgrade
  // timelock, whose address the operator takes from the deployment (never the DAO core), or `none` after a ClearAdmin.
  // A placeholder is refused here, not first at the chain.
  assert(typeof env.REDACTED_EXPECTED_PROXY_ADMIN === 'string' && (/^none$/i.test(env.REDACTED_EXPECTED_PROXY_ADMIN) || THOR.test(env.REDACTED_EXPECTED_PROXY_ADMIN)),
    'Runtime: REDACTED_EXPECTED_PROXY_ADMIN must be the address of the upgrade timelock (or none after ClearAdmin)');
  const nodeMode = env.REDACTED_NODE_MODE === undefined || env.REDACTED_NODE_MODE === '' ? 'off' : env.REDACTED_NODE_MODE;
  assert(['off', 'k'].includes(nodeMode), 'Unexpected REDACTED_NODE_MODE');
  // The index mode is a setting of the node (K mode); off mode screens nothing, so it has none.
  assert(nodeMode === 'k' || indexMode(env) === 'own', 'Unexpected REDACTED_NODE_INDEX: only a K mode node has an index mode');
  if (nodeMode === 'k') {
    assert(THOR.test(env.REDACTED_NODE_OPERATOR), 'K mode needs REDACTED_NODE_OPERATOR');
    const publicUrl = new URL(runtime.publicPrefix);
    assert(publicUrl.protocol === 'https:' && !publicUrl.search && !publicUrl.hash, 'publicPrefix must be the https endpoint');
    // Ozone's snapshots and signed answers are only as good as the keys pinned for them.
    const pinned = (value) => String(value ?? '').split(',').map((item) => item.trim())
      .every((item) => /^ed25519:[A-Za-z0-9+/]{43}=$/.test(item));
    if (env.REDACTED_SCREENING_SNAPSHOT_URL) {
      assert(pinned(env.REDACTED_SCREENING_SNAPSHOT_SIGNERS), 'K mode: REDACTED_SCREENING_SNAPSHOT_SIGNERS must pin the Ozone snapshot keys');
    }
    if (env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS !== undefined && env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS !== '') {
      assert(pinned(env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS), 'K mode: REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS must pin the Ozone response keys');
    }
    // The header carrying ozone-api.key: pinned to the one Ozone expects unless the operator
    // explicitly acknowledges a different one. Unpinned, the header name could move the live
    // Ozone credential to any header an operator, or a pre-deployment edit of runtime.json,
    // names (audit vn36); src/v2/screening/ozone.ts separately refuses a name that could never
    // carry a credential safely, override or not (hop-by-hop, Host, Cookie, Proxy-Authorization).
    const ozoneAuthHeader = (env.REDACTED_SCREENING_OZONE_AUTH_HEADER === undefined || env.REDACTED_SCREENING_OZONE_AUTH_HEADER === ''
      ? 'authorization' : env.REDACTED_SCREENING_OZONE_AUTH_HEADER).toLowerCase();
    assert(ozoneAuthHeader === 'authorization' || env.REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE === 'true',
      'K mode: REDACTED_SCREENING_OZONE_AUTH_HEADER must be "authorization" unless REDACTED_SCREENING_OZONE_AUTH_HEADER_OVERRIDE=true');
    // Every address is checked against Ozone's live API (the snapshot is the backup): only
    // with answers signed by Ozone's pinned response keys, bound to the node's question.
    if (env.REDACTED_SCREENING_OZONE_SECOND_OPINION === 'true') {
      assert(pinned(env.REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS),
        'K mode: REDACTED_SCREENING_OZONE_SECOND_OPINION needs REDACTED_SCREENING_OZONE_RESPONSE_SIGNERS (signed Ozone answers)');
    }
    checkIndex(env);
    // The operator's own list of user-priced contracts replaces the release's (src/v2/screening/userPriced.ts reads and checks the
    // file at start): an absolute path, or nothing. The file is public data, root-owned and writable by no other account.
    const userPriced = env.REDACTED_USER_PRICED_CONTRACTS_FILE;
    assert(userPriced === undefined || userPriced === '' || (typeof userPriced === 'string' && path.isAbsolute(userPriced) && !userPriced.includes('\0')),
      'K mode: REDACTED_USER_PRICED_CONTRACTS_FILE must be an absolute path to a list of user-priced contracts');
    assert(['relayer', 'operator', 'off'].includes(rejectVoteSender(runtime)), 'Unexpected REDACTED_NODE_REJECT_VOTE_SENDER');
    assert(['true', 'false', undefined, ''].includes(env.REDACTED_NODE_ADMISSION_CRANK), 'Unexpected REDACTED_NODE_ADMISSION_CRANK');
    // A withdrawal and the other exits are screened on the last verified snapshot however old it is; the operator may insist on a fresh basis
    // for them instead (src/v2/nodeConfig.ts, src/v2/screening/screener.ts rule 8). Off unless 1 or true; the service refuses any other value too.
    assert(['1', 'true', '0', 'false', undefined, ''].includes(env.REDACTED_EXITS_REQUIRE_FRESH_SCREENING),
      'K mode: REDACTED_EXITS_REQUIRE_FRESH_SCREENING must be 1, true, 0 or false');
    // Every free relay action is sponsored (node duty 3); gas-policy.cjs pins the exact list.
    for (const action of ['withdraw', 'transfer_to_subwallet', 'merge_reserve_notes', 'create_subwallet', 'call_subwallet', 'shield_from_subwallet']) {
      assert(env.REDACTED_RELAYER_SPONSORED_ACTIONS.split(',').includes(action), 'K mode sponsors every free action');
    }
  }
  return { nodeMode, socket: runtime.socket, origins, signers: [runtime.expectedRelayerAddress, ...additional], rpcLoopbackHttp };
}

// The listening socket systemd passed (redacted-node@<id>.socket): exactly one,
// for this process. Read before the environment is scrubbed.
function inheritedSocket(env, pid, fstat = fs.fstatSync) {
  assert(env.LISTEN_PID === String(pid) && env.LISTEN_FDS === '1',
    'Systemd socket: no listening socket was passed; start the node with systemctl (redacted-node@<id>.socket)');
  assert(fstat(SD_LISTEN_FDS_START).isSocket(), 'Systemd socket: the descriptor systemd passed is not a socket');
  return SD_LISTEN_FDS_START;
}

// Every HTTP server of this process listens on `fd` (once), whatever address
// the service asks for: never on a TCP port.
function serveOnlyOn(Server, fd) {
  const originalListen = Server.prototype.listen;
  let listening = false;
  Server.prototype.listen = function (...args) {
    assert(!listening, 'Systemd socket: the service listens once');
    listening = true;
    return originalListen.call(this, { fd }, args.find((arg) => typeof arg === 'function'));
  };
}

// The zero-fee policy at startup. --preflight is the operator's check: it
// needs a corroborated zero minimum. The service (--relay) starts with relays
// and submissions paused instead of exiting (a restart loop would also take
// recovery, attestations and GET /node down); the periodic check opens the
// gate once the providers corroborate a zero minimum (audit).
async function startupGasCheck(gas, mode) {
  try {
    await gas.refresh();
    return true;
  } catch (error) {
    if (mode !== '--relay') throw error;
    return false;
  }
}

async function start() {
  assert.equal(process.version, 'v22.23.3');
  assert.equal(process.platform, 'linux');
  assert.equal(process.arch, 'x64');
  assert(['--relay', '--preflight'].includes(process.argv[2]) && process.argv.length === 3,
    'Use --preflight or --relay');
  const manifest = verifyRelease(__dirname);
  // Only a release that root installed and no other account can change (the
  // service's own included): root runs redacted-node from this same tree.
  assertRootOwnedRelease(__dirname);
  const runtime = require('./runtime.json');
  const { nodeMode, origins, rpcLoopbackHttp } = checkRuntime(runtime);
  if (rpcLoopbackHttp) console.warn('Warning: REDACTED_RPC uses plain http to this host: whichever local account holds that port is trusted as its producer; run the node on a single-tenant host (no untrusted local accounts)');
  // Before the scrub below removes LISTEN_PID and LISTEN_FDS. --preflight serves nothing.
  const listenFd = process.argv[2] === '--relay' ? inheritedSocket(process.env, process.pid) : undefined;
  const credentials = process.env.CREDENTIALS_DIRECTORY;
  const privateKey = readDedicatedCredential(credentials);
  // Additional signers, each with its own queue: relayer-2.key onwards,
  // matched one to one with the public addresses in runtime.json.
  const additionalAddresses = runtime.expectedAdditionalRelayerAddresses ?? [];
  const additionalKeys = additionalAddresses.map((_, index) => readDedicatedCredential(credentials, `relayer-${index + 2}.key`));
  // K mode: the node's deposit-attestation key, and Ozone's API key if Ozone needs one.
  const attestationKey = nodeMode === 'k' ? readDedicatedCredential(credentials, 'attestation.key') : undefined;
  const ozoneApiKey = nodeMode === 'k' ? readOzoneApiKey(credentials) : undefined;
  // The operator key only when it sends the reject votes; by default it never touches this host (launch kit N1).
  const operatorKey = nodeMode === 'k' && rejectVoteSender(runtime) === 'operator' ? readDedicatedCredential(credentials, 'operator.key') : undefined;

  // Do not inherit a V1 database URL, another signer, NODE_OPTIONS, or dotenv.
  for (const key of Object.keys(process.env)) if (!['PATH', 'LANG', 'TZ'].includes(key)) delete process.env[key];
  Object.assign(process.env, runtime.env, { NODE_ENV: 'production' });
  const sourceDirectory = path.join(__dirname, 'source');
  process.env.TS_NODE_PROJECT = path.join(sourceDirectory, 'tsconfig.json');
  process.chdir(sourceDirectory);
  const sourceRequire = createRequire(path.join(sourceDirectory, 'package.json'));
  sourceRequire('dotenv').config = () => ({ parsed: {} });
  sourceRequire('ts-node/register');
  const { DirectSecp256k1Wallet } = sourceRequire('@cosmjs/proto-signing');
  const { fromHex, toBase64 } = sourceRequire('@cosmjs/encoding');
  const { CosmWasmClient } = sourceRequire('@cosmjs/cosmwasm-stargate');
  const wallet = await DirectSecp256k1Wallet.fromKey(fromHex(privateKey), 'thor');
  const [{ address }] = await wallet.getAccounts();
  assert.equal(address, runtime.expectedRelayerAddress, 'Wrong dedicated relayer key');
  const signers = [address];
  for (const [index, key] of additionalKeys.entries()) {
    const extra = await DirectSecp256k1Wallet.fromKey(fromHex(key), 'thor');
    const [{ address: extraAddress }] = await extra.getAccounts();
    assert.equal(extraAddress, additionalAddresses[index], 'Wrong additional relayer key');
    signers.push(extraAddress);
  }
  assert.equal(new Set(signers).size, signers.length, 'Duplicate relayer signer');
  if (attestationKey !== undefined) assert(![privateKey, ...additionalKeys].includes(attestationKey), 'The attestation key must not be a signer key');
  let operatorAddress;
  if (operatorKey !== undefined) {
    assert(![privateKey, ...additionalKeys, attestationKey].includes(operatorKey), 'K mode: the operator key must not be a signer or the attestation key');
    [{ address: operatorAddress }] = await (await DirectSecp256k1Wallet.fromKey(fromHex(operatorKey), 'thor')).getAccounts();
    assert.equal(operatorAddress, runtime.env.REDACTED_NODE_OPERATOR, 'K mode: operator.key is not the key of REDACTED_NODE_OPERATOR');
    assert(!signers.includes(operatorAddress), 'K mode: the operator is also a relay signer; use REDACTED_NODE_REJECT_VOTE_SENDER=relayer');
  }
  for (const signer of signers) assert.notEqual(signer, runtime.env.REDACTED_EXPECTED_PROXY_ADMIN);
  // Each signing account's number, pinned for the submission gate: it verifies every signature
  // against a SignDoc rebuilt with REDACTED_CHAIN_ID and this number (an account's number never changes).
  const accountNumbers = new Map();
  const client = await CosmWasmClient.connect(runtime.env.REDACTED_RPC);
  try {
    assert(typeof runtime.env.REDACTED_CHAIN_ID === 'string' && runtime.env.REDACTED_CHAIN_ID.length > 0 &&
      await client.getChainId() === runtime.env.REDACTED_CHAIN_ID, 'Chain: REDACTED_RPC serves another network than REDACTED_CHAIN_ID; refusing to start');
    const config = await client.queryContractSmart(runtime.env.REDACTED_PROXY, { config: {} });
    for (const signer of signers) assert.notEqual(signer, config.fee_collector);
    // A signer without an on-chain account cannot sign: refuse to start instead.
    for (const signer of [...signers, ...(operatorAddress !== undefined ? [operatorAddress] : [])]) {
      const found = await client.getAccount(signer);
      assert(found, 'Relayer signer account does not exist on chain');
      accountNumbers.set(signer, found.accountNumber);
    }
    // The amount is the DAO's (it can raise it at once, D2): the relayer reads it per registration and pays it
    // within REDACTED_REGISTRATION_SPONSOR_MAX_FEE. Only the denomination is fixed.
    assert(config.registration_fee && config.registration_fee.denom === 'rune', 'Unexpected registration fee denomination');
  } finally { client.disconnect(); }
  const { attestV2Deployment } = sourceRequire(path.join(sourceDirectory, 'src/v2/chain.ts'));
  await attestV2Deployment({
    rpc: runtime.env.REDACTED_RPC, proxyContract: runtime.env.REDACTED_PROXY,
    expectedProxyCodeId: runtime.env.REDACTED_EXPECTED_PROXY_CODE_ID,
    expectedSubwalletCodeId: runtime.env.REDACTED_EXPECTED_SUBWALLET_CODE_ID,
    expectedSubwalletCodeChecksum: runtime.env.REDACTED_EXPECTED_SUBWALLET_CODE_CHECKSUM,
    expectedProxyAdmin: runtime.env.REDACTED_EXPECTED_PROXY_ADMIN,
  });
  if (nodeMode === 'off') {
    // Off mode screens nothing: only against the legacy proxy (src/v2/proxyMode.ts, audit vn37). checkRuntime cannot
    // see the chain; the service checks it again at start and every few minutes (the gate). Fixed text, shown below.
    const { createNodeChainReader } = sourceRequire(path.join(sourceDirectory, 'src/v2/node/chain.ts'));
    const { assertOffModeProxy, readProxyKind } = sourceRequire(path.join(sourceDirectory, 'src/v2/proxyMode.ts'));
    await assertOffModeProxy(async () => {
      const reader = await createNodeChainReader({ rpc: runtime.env.REDACTED_RPC, proxyContract: runtime.env.REDACTED_PROXY, prefix: 'thor' });
      return readProxyKind((message) => reader.query(message));
    });
  }
  if (nodeMode === 'k' && process.argv[2] === '--preflight') {
    // R5, for the operator before a switch: the operator's node is active or (D16) on standby,
    // every signer is linked and the registered attestation key is this one.
    // The running service starts closed instead and opens when this holds.
    const { createNodeChainReader } = sourceRequire(path.join(sourceDirectory, 'src/v2/node/chain.ts'));
    const { readNodeSnapshot, assertNodeReady } = sourceRequire(path.join(sourceDirectory, 'src/v2/node/state.ts'));
    const { attestationPublicKey, parseAttestationPrivateKey } = sourceRequire(path.join(sourceDirectory, 'src/v2/node/attestation.ts'));
    const reader = await createNodeChainReader({ rpc: runtime.env.REDACTED_RPC, proxyContract: runtime.env.REDACTED_PROXY, prefix: 'thor' });
    const publicKey = toBase64(await attestationPublicKey(parseAttestationPrivateKey(attestationKey)));
    assertNodeReady(await readNodeSnapshot({ reader, operator: runtime.env.REDACTED_NODE_OPERATOR, signers, attestationPubkey: publicKey }));
  }
  const gas = createGasMonitor(runtime);
  const verified = await startupGasCheck(gas, process.argv[2]);
  console.log(verified ? 'Relayer preflight passed' : 'Relayer starts with relays paused (zero-fee policy not corroborated yet)',
    JSON.stringify({ address, signers: signers.length, nodeMode, ...gas.publicInfo() }));
  if (process.argv[2] === '--preflight') return;
  process.env.REDACTED_RELAYER_KEY = privateKey;
  if (additionalKeys.length > 0) process.env.REDACTED_RELAYER_ADDITIONAL_KEYS = additionalKeys.join(',');
  if (attestationKey !== undefined) process.env.REDACTED_NODE_ATTESTATION_KEY = attestationKey;
  if (ozoneApiKey !== undefined) process.env.REDACTED_SCREENING_OZONE_API_KEY = ozoneApiKey;
  if (operatorKey !== undefined) process.env.REDACTED_NODE_OPERATOR_KEY = operatorKey;
  if (nodeMode === 'k') process.env.REDACTED_NODE_RELEASE = manifest.sourceCommit;
  const senderOf = new Map([[privateKey, address], ...additionalKeys.map((key, index) => [key, signers[index + 1]])]);

  // A trusted pre-broadcast gate per signer instead of monkey-patching execute/log parsing.
  const relayer = sourceRequire(path.join(sourceDirectory, 'src/v2/relayer.ts'));
  const originalCreate = relayer.createCosmjsV2Relayer;
  relayer.createCosmjsV2Relayer = async (config) => {
    assert.equal(config.proxyContract, runtime.env.REDACTED_PROXY);
    // Every signature names REDACTED_CHAIN_ID (the relayer signs with explicit signer data).
    assert.equal(config.chainId, runtime.env.REDACTED_CHAIN_ID, 'Unexpected signing chain id');
    assert.equal(config.gasPrice, '0rune');
    assert.equal(config.beforeBroadcast, undefined, 'Unexpected pre-broadcast override');
    if (operatorKey !== undefined && config.privateKey === operatorKey) {
      // The operator's vote-only signer: reject votes, nothing else (no relays, heartbeats, screening or sponsorship).
      assert.deepEqual(config.nodeMessages, ['reject_pending_deposit'], 'Unexpected operator signer');
      assert.equal(config.relays, false, 'Unexpected operator signer');
      assert(config.screen === undefined && config.nodeHeartbeat !== true && config.nodeChurn !== true && config.registrationSponsorship === undefined,
        'Unexpected operator signer');
      return originalCreate({
        ...config,
        beforeBroadcast: createSubmissionGate(runtime, sourceRequire, gas, {
          sender: operatorAddress, accountNumber: accountNumbers.get(operatorAddress), sponsorsRegistration: false, relays: false,
          nodeMessages: ['reject_pending_deposit'],
        }),
      });
    }
    const sender = senderOf.get(config.privateKey);
    assert(sender, 'Unexpected relayer signer');
    // K mode signers screen and may send heartbeats, the churn's crank (D16) and the node-service messages below; outside K mode none.
    assert.equal(typeof config.screen === 'function', nodeMode === 'k', 'Unexpected screening configuration');
    assert.equal(config.nodeHeartbeat === true, nodeMode === 'k', 'Unexpected heartbeat configuration');
    assert.equal(config.nodeChurn === true, nodeMode === 'k', 'Unexpected churn configuration');
    assert.deepEqual(config.nodeMessages ?? [], nodeMode === 'k' ? signerNodeMessages(runtime) : [], 'Unexpected node-service messages');
    assert.notEqual(config.relays, false, 'Unexpected relay configuration');
    const primary = config.privateKey === privateKey;
    if (primary) {
      // Exactly the cap and limits runtime.json names (gas-policy.cjs), no fee: that is the chain's, per registration.
      assert.deepEqual(config.registrationSponsorship, registrationSponsorship(runtime), 'Unexpected sponsorship policy');
    } else {
      assert.equal(config.registrationSponsorship, undefined, 'Only the primary signer sponsors registration');
    }
    return originalCreate({
      ...config,
      beforeBroadcast: createSubmissionGate(runtime, sourceRequire, gas, {
        sender, accountNumber: accountNumbers.get(sender), sponsorsRegistration: primary, heartbeat: nodeMode === 'k', churn: nodeMode === 'k',
        nodeMessages: nodeMode === 'k' ? signerNodeMessages(runtime) : [],
      }),
    });
  };
  serveOnlyOn(http.Server, listenFd);
  const originalEmit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (event, ...args) {
    if (event === 'request' && !gas.ready() && requiresVerifiedGas(args[0].method, args[0].url)) {
      const [request, response] = args;
      if (origins.includes(request.headers.origin)) {
        response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
        response.setHeader('Access-Control-Expose-Headers', 'Retry-After');
      }
      response.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '15' });
      response.end(JSON.stringify(relayUnavailableResponse(request.method)));
      return true;
    }
    return originalEmit.call(this, event, ...args);
  };
  // The monitor logs its own pauses and resumes; a failed check alone keeps
  // the last verified reading for the grace period.
  setInterval(() => gas.refresh().catch(() => undefined), runtime.gasCheckIntervalMs).unref();
  // Do not log upstream errors which may contain request data or credentials.
  console.error = () => process.stderr.write('Service error; startup or dependency check failed\n');
  sourceRequire(path.join(sourceDirectory, 'src/api.ts'));
}

// Node-state refusals are fixed text naming signers by index only, so the
// operator sees why; every other failure stays a generic line.
const SAFE_REASON = /^(Relayer node is not ready: |The contract attestation digest differs|K mode[ :]|Chain: |Mode: |Systemd socket: |Release: |Runtime: )/;

module.exports = {
  checkRuntime, rejectVoteSender, SAFE_REASON, SOCKET_PATH, inheritedSocket, serveOnlyOn, signerNodeMessages, startupGasCheck, indexMode,
};
if (require.main === module) {
  start().catch((error) => {
    const message = error && typeof error.message === 'string' ? error.message : '';
    console.error(SAFE_REASON.test(message) ? `Startup preflight failed: ${message}` : 'Startup preflight failed');
    process.exitCode = 1;
  });
}
