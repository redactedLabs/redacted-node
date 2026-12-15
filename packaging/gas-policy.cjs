const assert = require('node:assert/strict');

// How long one corroborated zero reading keeps relays open while the
// providers corroborate nothing new (they fail, disagree, or too few answer).
// Relays never pay fees (gas price is pinned to 0rune), so a stale zero cannot
// spend anything: if the chain minimum ever rises, the chain itself rejects
// the zero-fee transaction.
const DEFAULT_GRACE_MS = 600000;
const PROVIDER_TIMEOUT_MS = 5000;
const FAILURE_LOG_INTERVAL_MS = 60000;
// No single provider decides: a reading counts once a second provider agrees
// and the agreeing side outnumbers the other. Three providers at least, on
// distinct hosts, so one that fails or lies is always outvoted.
const QUORUM = 2;
const MIN_PROVIDERS = 3;
const MAX_PROVIDERS = 8;
const MIMIR_PATH = /^https:\/\/[^\s?#]+\/thorchain\/mimir\/key\/WasmMinGasPrice$/;

const SPONSOR_JOURNAL = '/var/lib/redacted-node/sponsorship/registration.json';

// The operator's cap on one sponsored registration (REDACTED_REGISTRATION_SPONSOR_MAX_FEE): one RUNE amount. The fee
// itself is not pinned anywhere: it is the chain's registration_fee, which the DAO can raise at once (D2); the
// relayer reads it right before each registration and pays exactly that, never more than this cap.
function registrationSponsorCap(runtime) {
  const cap = /^rune=([1-9][0-9]{0,38})$/.exec(String(runtime.env.REDACTED_REGISTRATION_SPONSOR_MAX_FEE ?? ''));
  assert(cap && BigInt(cap[1]) < (1n << 128n), 'Invalid REDACTED_REGISTRATION_SPONSOR_MAX_FEE: one rune amount, the cap on one registration');
  return { denom: 'rune', amount: cap[1] };
}

// The sponsorship policy the service must run with, exactly as runtime.json names it: the cap, a daily budget
// of at least one registration at the cap, 1 to 10,000 registrations a day and the private journal.
function registrationSponsorship(runtime) {
  const maxFee = registrationSponsorCap(runtime);
  const budget = String(runtime.env.REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET ?? '');
  assert(/^[1-9][0-9]{0,38}$/.test(budget) && BigInt(budget) >= BigInt(maxFee.amount) && BigInt(budget) < (1n << 128n),
    'Invalid REDACTED_REGISTRATION_SPONSOR_DAILY_BUDGET: at least one registration at the cap');
  const limit = String(runtime.env.REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT ?? '');
  assert(/^[1-9][0-9]{0,4}$/.test(limit) && Number(limit) <= 10000, 'Invalid REDACTED_REGISTRATION_SPONSOR_DAILY_LIMIT: 1 to 10,000');
  assert.equal(runtime.env.REDACTED_REGISTRATION_SPONSOR_JOURNAL, SPONSOR_JOURNAL);
  return { maxFee, dailyBudget: budget, maxRegistrationsPerDay: Number(limit), journalPath: SPONSOR_JOURNAL };
}

function assertGasPolicy(runtime, minimum) {
  assert.equal(runtime.env.REDACTED_RELAYER_GAS_PRICE, '0rune');
  assert.equal(runtime.env.REDACTED_RELAYER_MAX_SIMULATED_GAS, '500000000');
  assert.equal(runtime.env.REDACTED_RELAYER_GAS_MULTIPLIER, '1.30');
  assert.equal(runtime.env.REDACTED_RELAYER_MIN_FEES, '');
  assert.equal(runtime.env.REDACTED_RELAYER_SPONSORED_ACTIONS,
    'withdraw,transfer_to_subwallet,merge_reserve_notes,create_subwallet,call_subwallet,shield_from_subwallet,register_control');
  registrationSponsorship(runtime);
  if (minimum !== undefined) {
    assert(typeof minimum === 'string' && /^-?[0-9]{1,78}$/.test(minimum), 'Invalid WasmMinGasPrice');
    assert(BigInt(minimum) <= 0n, 'Zero gas price is below the chain minimum');
  }
}

function mimirUrls(runtime) {
  const urls = Array.isArray(runtime.mimirUrls) && runtime.mimirUrls.length > 0
    ? runtime.mimirUrls : [runtime.mimirUrl];
  for (const url of urls) assert(typeof url === 'string' && MIMIR_PATH.test(url), 'Invalid mimir URL');
  return [...new Set(urls)];
}

// One round of readings (undefined where a provider gave none): 'zero' or
// 'positive' when at least two providers agree and outnumber the rest;
// otherwise no state (a tie, or fewer than two agreeing readings).
function corroborate(readings) {
  const zero = [];
  const positive = [];
  readings.forEach((raw, index) => {
    if (raw !== undefined) (BigInt(raw) > 0n ? positive : zero).push(index);
  });
  if (positive.length >= QUORUM && positive.length > zero.length) return { state: 'positive', agreeing: positive, dissenting: zero };
  if (zero.length >= QUORUM && zero.length > positive.length) return { state: 'zero', agreeing: zero, dissenting: positive };
  return { state: undefined, zero, positive };
}

// The startup check, the periodic check and every relay submission share one
// state: the last corroborated one. Every provider is asked each round. A
// corroborated positive minimum closes the gate at once; a round that
// corroborates nothing keeps the last corroborated state, a zero for the grace
// period only. Never change sponsorship or raise fees automatically.
function createGasMonitor(runtime, {
  fetchImpl = fetch, now = Date.now, log = (line) => console.warn(line),
} = {}) {
  assertGasPolicy(runtime);
  const urls = mimirUrls(runtime);
  assert(urls.length >= MIN_PROVIDERS && urls.length <= MAX_PROVIDERS &&
    new Set(urls.map((url) => new URL(url).host)).size === urls.length,
  'Between three and eight mimir providers on distinct hosts are required');
  const graceMs = runtime.gasGraceMs ?? DEFAULT_GRACE_MS;
  assert(Number.isSafeInteger(graceMs) && graceMs >= 30000 && graceMs <= 3600000, 'Invalid gas grace period');
  let pending;
  let state = null;
  let corroboratedAt = null;
  let agreeing = [];
  let minimum;
  let open = null;
  let changedAt = now();
  let lastFailureLog = -Infinity;
  let lastDissentLog = -Infinity;

  const ready = () => state === 'zero' && now() - corroboratedAt < graceMs;
  // Providers by position in runtime.json, never by host or URL.
  const providers = (indexes) => `provider${indexes.length === 1 ? '' : 's'} ${indexes.map((index) => index + 1).join(', ')}`;
  // Only openings and closings are logged, never request data.
  const noteTransition = () => {
    const next = ready();
    if (next === open) return;
    const seconds = Math.round((now() - changedAt) / 1000);
    const first = open === null;
    open = next;
    changedAt = now();
    if (next && !first) log(`Relays resumed after ${seconds} s`);
    if (!next) {
      log(`Relays paused: ${state === 'positive'
        ? `the chain minimum gas price is above zero (${providers(agreeing)})`
        : 'the zero-fee policy could not be verified'}`);
    }
  };
  const readProvider = async (url) => {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS), redirect: 'error',
    });
    assert(response.ok, 'Unable to verify WasmMinGasPrice');
    const raw = (await response.text()).trim();
    assert(/^-?[0-9]{1,78}$/.test(raw), 'Invalid WasmMinGasPrice');
    return raw;
  };
  const refresh = () => {
    if (pending) return pending;
    pending = (async () => {
      const readings = await Promise.all(urls.map((url) => readProvider(url).catch(() => undefined)));
      const round = corroborate(readings);
      if (round.state !== undefined) {
        state = round.state;
        corroboratedAt = now();
        agreeing = round.agreeing;
        minimum = readings[round.agreeing[0]];
        if (round.dissenting.length > 0 && now() - lastDissentLog >= FAILURE_LOG_INTERVAL_MS) {
          lastDissentLog = now();
          log(`Zero-fee policy: ${providers(round.dissenting)} outvoted by ${providers(round.agreeing)}`);
        }
        if (state === 'positive') throw new Error('Zero gas price is below the chain minimum');
        return;
      }
      if (now() - lastFailureLog >= FAILURE_LOG_INTERVAL_MS) {
        lastFailureLog = now();
        log(`Zero-fee policy not corroborated: ${round.zero.length} zero and ${round.positive.length} positive of ${urls.length} providers; ` +
          `last corroborated ${corroboratedAt !== null ? `${Math.round((now() - corroboratedAt) / 1000)} s ago` : 'never'}`);
      }
      throw new Error('Zero-fee relay policy could not be verified');
    })().finally(() => { pending = undefined; noteTransition(); });
    return pending;
  };
  return {
    refresh,
    ready,
    publicInfo: () => ({ minimumGasPriceMimir: minimum, gasPrice: '0rune', maximumGasLimit: 650000000 }),
  };
}

// Submissions use the shared state and never wait on a provider while the
// last corroborated reading is valid. A closed gate gets one recovery attempt.
function guardSubmission(gas, submit) {
  return async function (...args) {
    if (!gas.ready()) await gas.refresh().catch(() => undefined);
    assert(gas.ready(), 'Zero-fee policy is not currently verified');
    return submit.apply(this, args);
  };
}

// A gas-policy outage pauses relay readiness and submissions, not read-only
// recovery. Match Express's case-insensitive, optional-slash routes, at the
// root and under the earlier /v2 prefix the service still answers (src/v2/routes.ts):
// a spelling missing here would reach the relay router unchecked.
const RELAYER_ROUTE = /^(?:\/v2)?\/relayer\/?$/i;
const RELAY_ROUTE = /^(?:\/v2)?\/relay(?:-bundle)?\/?$/i;
function requiresVerifiedGas(method, url) {
  const pathname = (url || '').split('?')[0];
  if (method === 'GET' || method === 'HEAD') {
    return pathname === '/' || RELAYER_ROUTE.test(pathname);
  }
  return method === 'POST' && RELAY_ROUTE.test(pathname);
}

module.exports = {
  assertGasPolicy, corroborate, createGasMonitor, guardSubmission, requiresVerifiedGas, mimirUrls, registrationSponsorCap,
  registrationSponsorship,
};
