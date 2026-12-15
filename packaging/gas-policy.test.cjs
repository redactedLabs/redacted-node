const assert = require('node:assert/strict');
const test = require('node:test');
const runtime = require('./runtime.json');
const {
  assertGasPolicy, corroborate, createGasMonitor, guardSubmission, requiresVerifiedGas, mimirUrls, registrationSponsorship,
} = require('./gas-policy.cjs');

test('zero-price policy retains exact sponsorship and simulation bounds', () => {
  for (const raw of ['-1', '0']) assert.doesNotThrow(() => assertGasPolicy(runtime, raw));
  for (const raw of ['1', '', '0rune', 'null', '-1.0']) assert.throws(() => assertGasPolicy(runtime, raw));
  for (const env of [
    { REDACTED_RELAYER_GAS_PRICE: '0.02rune' }, { REDACTED_RELAYER_MAX_SIMULATED_GAS: '999999999' },
    { REDACTED_RELAYER_GAS_MULTIPLIER: '2' }, { REDACTED_RELAYER_MIN_FEES: 'rune=100000' },
    { REDACTED_RELAYER_SPONSORED_ACTIONS: 'call_subwallet' },
    { REDACTED_REGISTRATION_SPONSOR_JOURNAL: '/tmp/registration.json' },
  ]) assert.throws(() => assertGasPolicy({ ...runtime, env: { ...runtime.env, ...env } }));
});

test('registration sponsorship: the operator\'s cap and limits, never a pinned fee (the DAO can raise it at once)', () => {
  // The template: exactly the launch fee of 0.01 RUNE as the cap, 500 registrations a day.
  assert.deepEqual(registrationSponsorship(runtime), {
    maxFee: { denom: 'rune', amount: '1000000' }, dailyBudget: '500000000', maxRegistrationsPerDay: 500,
    journalPath: '/var/lib/redacted-node/sponsorship/registration.json',
  });
  // An operator raising the cap and the budget after a DAO raise: accepted as configured, nothing pinned.
  const raised = { ...runtime, env: { ...runtime.env, REDACTED_REGISTRATION_SPONSOR_MAX_FEE: 'rune=5000000', REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET: '2500000000' } };
  assert.doesNotThrow(() => assertGasPolicy(raised));
  assert.deepEqual(registrationSponsorship(raised).maxFee, { denom: 'rune', amount: '5000000' });
  for (const env of [
    { REDACTED_REGISTRATION_SPONSOR_MAX_FEE: 'rune=0' }, { REDACTED_REGISTRATION_SPONSOR_MAX_FEE: 'tcy=1000000' },
    { REDACTED_REGISTRATION_SPONSOR_MAX_FEE: 'rune=1000000,tcy=1' }, { REDACTED_REGISTRATION_SPONSOR_MAX_FEE: '' },
    { REDACTED_REGISTRATION_SPONSOR_MAX_FEE: 'rune=01' },
    { REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET: '999999' }, { REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET: '0' },
    { REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT: '0' }, { REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT: '10001' },
    { REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT: '5e2' },
  ]) assert.throws(() => assertGasPolicy({ ...runtime, env: { ...runtime.env, ...env } }), /REDACTED_REGISTRATION_SPONSOR/, JSON.stringify(env));
});

const quiet = () => {};
// A runtime with `count` providers on distinct hosts, independent of the operator's own list.
const withProviders = (count, extra = {}) => ({
  ...runtime, ...extra,
  mimirUrls: Array.from({ length: count }, (_, index) => `https://p${index + 1}.example/thorchain/mimir/key/WasmMinGasPrice`),
});
const index = (url) => Number(/^https:\/\/p(\d+)\./.exec(url)[1]) - 1;
// `answers[i]`: provider i's body, or an Error to throw, or null for an HTTP error.
const answering = (answers, calls = []) => async (url) => {
  calls.push(index(url));
  const answer = typeof answers === 'function' ? answers(index(url)) : answers[index(url)];
  if (answer instanceof Error) throw answer;
  return answer === null ? { ok: false, text: async () => '' } : { ok: true, text: async () => answer };
};

test('the operator\'s runtime.json names enough independent providers for the monitor', () => {
  assert.doesNotThrow(() => createGasMonitor(runtime, { log: quiet }));
});

test('audit: one provider answering a positive minimum is outvoted, alone it neither closes nor opens the gate', async () => {
  const lines = [];
  // Before the fix the first provider to answer decided alone: a '1' closed the gate for every relay.
  const gas = createGasMonitor(withProviders(4), { log: (line) => lines.push(line), fetchImpl: answering(['1', '0', '0', '0']) });
  await gas.refresh();
  assert.equal(gas.ready(), true);
  assert.deepEqual(lines, ['Zero-fee policy: provider 1 outvoted by providers 2, 3, 4']);
  assert.equal(gas.publicInfo().minimumGasPriceMimir, '0');
  // Nor can one provider open it: a lone zero while the others fail is no corroboration.
  const lone = createGasMonitor(withProviders(4), { log: quiet, fetchImpl: answering(['0', new Error('down'), null, 'garbage']) });
  await assert.rejects(lone.refresh(), /could not be verified/);
  assert.equal(lone.ready(), false);
});

test('a corroborated positive minimum closes the gate at once and a corroborated zero reopens it', async () => {
  let answers = ['-1', '-1', '-1']; let time = 1000;
  const gas = createGasMonitor(withProviders(3), { now: () => time, log: quiet, fetchImpl: answering((i) => answers[i]) });
  assert.equal(gas.ready(), false);
  await gas.refresh(); assert.equal(gas.ready(), true);
  answers = ['1', '2', '0'];
  await assert.rejects(gas.refresh(), /below the chain minimum/); assert.equal(gas.ready(), false);
  time += 1000; assert.equal(gas.ready(), false);
  answers = ['0', new Error('down'), '0'];
  await gas.refresh(); assert.equal(gas.ready(), true);
});

test('a round that corroborates nothing keeps the last corroborated state, a zero for the grace period only', async () => {
  let answers = ['0', '0', '0', '0']; let time = 1000;
  const gas = createGasMonitor(withProviders(4, { gasGraceMs: 60000 }), {
    now: () => time, log: quiet, fetchImpl: answering((i) => answers[i]),
  });
  await gas.refresh(); assert.equal(gas.ready(), true);
  // A tie, a single answer, and every provider failing: nothing is corroborated.
  for (const round of [['1', '1', '0', '0'], ['1', new Error('down'), null, '0'], [null, null, null, null]]) {
    answers = round; time += 15000;
    await assert.rejects(gas.refresh(), /could not be verified/);
    assert.equal(gas.ready(), true, `${JSON.stringify(round.map(String))} keeps the corroborated zero`);
  }
  time += 15000; assert.equal(gas.ready(), false, 'relays pause once the grace period has passed');
  answers = ['0', '0', null, '1']; await gas.refresh(); assert.equal(gas.ready(), true);
  // After a corroborated positive, an undecided round keeps the gate closed.
  answers = ['1', '1', '1', '0']; await assert.rejects(gas.refresh(), /below the chain minimum/);
  answers = ['0', null, null, null]; await assert.rejects(gas.refresh(), /could not be verified/);
  assert.equal(gas.ready(), false);
});

test('every provider is asked in each round, and the corroboration rule is a majority of at least two', async () => {
  const calls = [];
  const gas = createGasMonitor(withProviders(5), { log: quiet, fetchImpl: answering(['1', '0', new Error('x'), '0', 'garbage'], calls) });
  await gas.refresh();
  assert.deepEqual([...calls].sort(), [0, 1, 2, 3, 4]);
  assert.equal(gas.ready(), true);
  const state = (readings) => corroborate(readings).state;
  assert.equal(state(['1', '1', undefined, undefined]), 'positive');
  assert.equal(state(['1', '1', '0', undefined]), 'positive');
  assert.equal(state(['1', '1', '0', '0']), undefined, 'a tie is undecided');
  assert.equal(state(['1', undefined, undefined]), undefined, 'one reading is undecided');
  assert.equal(state(['0', '-1', '1']), 'zero');
});

test('only pauses, resumes and outvoted or undecided rounds are logged (providers by index, at most once a minute)', async () => {
  const lines = []; let answers = ['-1', '-1', '-1']; let time = 0;
  const gas = createGasMonitor(withProviders(3, { gasGraceMs: 60000 }), {
    now: () => time, log: (line) => lines.push(line), fetchImpl: answering((i) => answers[i]),
  });
  await gas.refresh();
  assert.deepEqual(lines, [], 'the first successful check is not a resume');
  answers = [null, null, null];
  for (let i = 0; i < 4; i++) { time += 15000; await gas.refresh().catch(() => {}); }
  assert.equal(lines.filter((line) => /not corroborated/.test(line)).length, 1);
  assert.deepEqual(lines.filter((line) => /paused/.test(line)), ['Relays paused: the zero-fee policy could not be verified']);
  answers = ['-1', '-1', null]; time += 5000; await gas.refresh();
  assert.equal(lines.at(-1), 'Relays resumed after 5 s');
  answers = ['1', '1', '0']; await gas.refresh().catch(() => {});
  assert.equal(lines.at(-1), 'Relays paused: the chain minimum gas price is above zero (providers 1, 2)');
  assert(lines.every((line) => !/thorchain|https?:|rorcual|ibs|example/i.test(line)), 'no provider host or request data in logs');
});

test('provider list and grace period are validated', () => {
  assert.deepEqual(mimirUrls({ mimirUrl: runtime.mimirUrl }), [runtime.mimirUrl]);
  assert.equal(new Set(mimirUrls(runtime)).size, runtime.mimirUrls.length);
  const url = (host) => `https://${host}/thorchain/mimir/key/WasmMinGasPrice`;
  for (const bad of [
    ['http://a.example/thorchain/mimir/key/WasmMinGasPrice', url('b.example'), url('c.example')],
    ['https://a.example/other', url('b.example'), url('c.example')], [42],
    [url('a.example'), url('b.example')],
    [url('a.example'), url('b.example'), 'https://a.example/api/thorchain/mimir/key/WasmMinGasPrice'],
    Array.from({ length: 9 }, (_, i) => url(`p${i}.example`)),
  ]) {
    assert.throws(() => createGasMonitor({ ...runtime, mimirUrls: bad }), undefined, JSON.stringify(bad));
  }
  assert.throws(() => createGasMonitor({ ...runtime, mimirUrls: undefined, mimirUrl: url('a.example') }), /three and eight/);
  for (const graceMs of [0, 29999, 3600001, 1.5, '600000']) {
    assert.throws(() => createGasMonitor(withProviders(3, { gasGraceMs: graceMs })));
  }
});

test('overlapping periodic and per-relay checks share one bounded round', async () => {
  const release = []; let requests = 0;
  const gas = createGasMonitor(withProviders(3), { log: quiet, fetchImpl: async () => {
    requests += 1;
    await new Promise((resolve) => { release.push(resolve); });
    return { ok: true, text: async () => '-1' };
  } });
  const first = gas.refresh(); const second = gas.refresh();
  await Promise.resolve();
  assert.equal(requests, 3); release.forEach((resolve) => resolve()); await Promise.all([first, second]);
  assert.equal(gas.ready(), true);
});

test('a closed gate never invokes the underlying signer, recovers, and rides out short outages', async () => {
  let fail = true; let submissions = 0; let time = 1000; let fetches = 0;
  const gas = createGasMonitor(withProviders(3, { gasGraceMs: 60000 }), { now: () => time, log: quiet, fetchImpl: () => {
    fetches += 1;
    if (fail) throw new Error('transport failure');
    return Promise.resolve({ ok: true, text: async () => '-1' });
  } });
  const guarded = guardSubmission(gas, () => { submissions += 1; return 'submitted'; });
  await assert.rejects(guarded()); assert.equal(submissions, 0);
  fail = false;
  assert.equal(await guarded(), 'submitted'); assert.equal(submissions, 1);
  const before = fetches;
  assert.equal(await guarded(), 'submitted'); assert.equal(fetches, before, 'no provider round trip while verified');
  fail = true; time += 30000;
  assert.equal(await guarded(), 'submitted'); assert.equal(submissions, 3);
  time += 30000;
  await assert.rejects(guarded()); assert.equal(submissions, 3);
});

test('relay readiness and submission paths require verified gas, including route variants', () => {
  for (const method of ['GET', 'HEAD']) {
    for (const url of ['/', '/?health=1', '/relayer', '/relayer/', '/RELAYER/?t=1']) {
      assert.equal(requiresVerifiedGas(method, url), true, `${method} ${url}`);
    }
  }
  for (const url of ['/relay', '/relay/', '/RELAY?nonce=1', '/relay-bundle', '/RELAY-BUNDLE/?t=1']) {
    assert.equal(requiresVerifiedGas('POST', url), true, `POST ${url}`);
  }
});

// The service still answers the earlier spelling of every route, under this prefix (src/v2/routes.ts); an unchecked
// one would reach the relay router while the zero-fee policy is not verified.
const LEGACY_PREFIX = '/v2';
test('the earlier prefixed spelling of the relay routes is gated exactly like the new one', () => {
  for (const method of ['GET', 'HEAD']) {
    for (const url of ['/relayer', '/relayer/', '/RELAYER/?t=1']) {
      assert.equal(requiresVerifiedGas(method, `${LEGACY_PREFIX}${url}`), true, `${method} ${LEGACY_PREFIX}${url}`);
      assert.equal(requiresVerifiedGas(method, `${LEGACY_PREFIX.toUpperCase()}${url}`), true, `${method} ${LEGACY_PREFIX.toUpperCase()}${url}`);
    }
  }
  for (const url of ['/relay', '/relay/', '/RELAY?nonce=1', '/relay-bundle', '/RELAY-BUNDLE/?t=1']) {
    assert.equal(requiresVerifiedGas('POST', `${LEGACY_PREFIX}${url}`), true, `POST ${LEGACY_PREFIX}${url}`);
    assert.equal(requiresVerifiedGas('POST', `${LEGACY_PREFIX.toUpperCase()}${url}`), true, `POST ${LEGACY_PREFIX.toUpperCase()}${url}`);
  }
  // Nothing else is gated by the prefix: not the prefix alone, not it twice, not a path under a gated one, not a doubled slash.
  for (const url of [LEGACY_PREFIX, `${LEGACY_PREFIX}/`, `${LEGACY_PREFIX}${LEGACY_PREFIX}/relay`, `/relay${LEGACY_PREFIX}`, '//relay',
    `${LEGACY_PREFIX}//relay`, '/relayer/x', `${LEGACY_PREFIX}/relayer/x`, `${LEGACY_PREFIX}/relay/x`]) {
    for (const method of ['GET', 'HEAD', 'POST']) assert.equal(requiresVerifiedGas(method, url), false, `${method} ${url}`);
  }
});

test('read-only recovery and CORS preflight remain available during a gas-policy outage', async () => {
  const gas = createGasMonitor(withProviders(3), { log: quiet, fetchImpl: answering(['1', '1', '1']) });
  await assert.rejects(gas.refresh());
  assert.equal(gas.ready(), false);
  for (const prefix of ['', LEGACY_PREFIX]) {
    for (const method of ['GET', 'HEAD']) {
      for (const url of ['/deployment', '/tree', '/notes?from=0', '/nullifiers?nullifiers=1', '/node', '/shieldable?subwallet=x']) {
        assert.equal(!gas.ready() && requiresVerifiedGas(method, `${prefix}${url}`), false, `${method} ${prefix}${url}`);
      }
    }
    for (const url of ['/deposit-attestation', '/own-funds-attestation', '/own-funds-quote']) {
      assert.equal(requiresVerifiedGas('POST', `${prefix}${url}`), false, `POST ${prefix}${url}`);
    }
    for (const url of ['/relayer', '/relay', '/notes']) {
      assert.equal(requiresVerifiedGas('OPTIONS', `${prefix}${url}`), false, `OPTIONS ${prefix}${url}`);
    }
    assert.equal(requiresVerifiedGas('GET', `${prefix}/relay`), false);
    assert.equal(requiresVerifiedGas('POST', `${prefix}/relayer`), false);
    assert.equal(requiresVerifiedGas('GET', `${prefix}/relayer-extra`), false);
  }
  assert.equal(requiresVerifiedGas('OPTIONS', '/'), false);
});
