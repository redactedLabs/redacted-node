const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createSubmissionGate, relayUnavailableResponse } = require('./submission-policy.cjs');
const sourceRequire = createRequire(path.join(process.env.REDACTED_TEST_SOURCE_DIR || path.join(__dirname, 'source'), 'package.json'));
const { TxRaw, TxBody, AuthInfo, SignDoc } = sourceRequire('cosmjs-types/cosmos/tx/v1beta1/tx');
const { MsgExecuteContract } = sourceRequire('cosmjs-types/cosmwasm/wasm/v1/tx');
const { PubKey } = sourceRequire('cosmjs-types/cosmos/crypto/secp256k1/keys');
const { SignMode } = sourceRequire('cosmjs-types/cosmos/tx/signing/v1beta1/signing');
const { sha256, ripemd160 } = sourceRequire('@cosmjs/crypto');
const { toBech32 } = sourceRequire('@cosmjs/encoding');
const { secp256k1 } = sourceRequire('@noble/curves/secp256k1');

// Public deterministic test keys (never real accounts); no wallet or network is used.
const testKey = (seed) => {
  const privateKey = Uint8Array.from(Buffer.from(seed.toString(16).padStart(64, '0'), 'hex'));
  const pubkey = secp256k1.getPublicKey(privateKey, true);
  return { privateKey, pubkey, address: toBech32('thor', ripemd160(sha256(pubkey))) };
};
const RELAYER = testKey(1);
const EXTRA = testKey(2);
const OTHER = testKey(3);
const CHAIN_ID = 'thorchain-1';
const ACCOUNT = 44;
const runtime = { expectedRelayerAddress: RELAYER.address, env: { REDACTED_PROXY: 'thor1fixture-proxy', REDACTED_CHAIN_ID: CHAIN_ID } };
/** A signer's gate settings: its address and the account number the bootstrap pinned. */
const signer = (key = RELAYER, options = {}) => ({ sender: key.address, accountNumber: ACCOUNT, sponsorsRegistration: true, heartbeat: false, ...options });
const signerInfo = (key, mode = SignMode.SIGN_MODE_DIRECT) => ({
  publicKey: { typeUrl: '/cosmos.crypto.secp256k1.PubKey', value: PubKey.encode({ key: key.pubkey }).finish() },
  modeInfo: { single: { mode } }, sequence: 7n,
});

const fixture = () => ({
  execute: { sender: runtime.expectedRelayerAddress, contract: runtime.env.REDACTED_PROXY, msg: Buffer.from('{"call_subwallet":{}}'), funds: [] },
  body: TxBody.fromPartial({ memo: '' }),
  auth: AuthInfo.fromPartial({ signerInfos: [signerInfo(RELAYER)], fee: { amount: [{ denom: 'rune', amount: '0' }], gasLimit: 45500000n } }),
  // Signed over this chain id and account number with this key (set `signatures` to replace the signature).
  key: RELAYER, chainId: CHAIN_ID, accountNumber: ACCOUNT,
  typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
});
const encode = data => {
  const executes = data.executes ?? [data.execute];
  const body = TxBody.fromPartial({ ...data.body, messages: executes.map(execute => ({ typeUrl: data.typeUrl, value: MsgExecuteContract.encode(execute).finish() })) });
  const bodyBytes = TxBody.encode(body).finish();
  const authInfoBytes = AuthInfo.encode(data.auth).finish();
  const signDoc = SignDoc.encode(SignDoc.fromPartial({ bodyBytes, authInfoBytes, chainId: data.chainId, accountNumber: BigInt(data.accountNumber) })).finish();
  const signatures = data.signatures ?? [secp256k1.sign(sha256(signDoc), data.key.privateKey).toCompactRawBytes()];
  return TxRaw.encode(TxRaw.fromPartial({ bodyBytes, authInfoBytes, signatures })).finish();
};

test('trusted POST admission failure explicitly states no submission while read-only outages stay unchanged', () => {
  assert.deepEqual(relayUnavailableResponse('POST'), {
    error: 'Relay policy is temporarily unavailable', code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'gas_policy',
  });
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    assert.deepEqual(relayUnavailableResponse(method), { error: 'Relay policy is temporarily unavailable' });
  }
});

test('verified zero-gas exact sender/proxy transaction passes the shared check without a provider round trip', async () => {
  const events = [];
  const gate = createSubmissionGate(runtime, sourceRequire, {
    async refresh() { events.push('refresh'); }, ready: () => { events.push('ready'); return true; },
  }, signer());
  const bytes = encode(fixture()), before = Uint8Array.from(bytes);
  await gate(bytes);
  assert.deepEqual(events, ['ready']);
  assert.deepEqual(bytes, before);
});

test('mutated sender, contract, outer funds, fee, gas or transaction shape fail closed', async () => {
  let refreshes = 0;
  const gate = createSubmissionGate(runtime, sourceRequire, { async refresh() { refreshes++; }, ready: () => true }, signer());
  for (const mutate of [
    data => { data.execute.sender = 'thor1other'; },
    data => { data.execute.contract = 'thor1other'; },
    data => { data.execute.funds = [{ denom: 'rune', amount: '1' }]; },
    data => { data.auth.fee.amount[0].amount = '1'; },
    data => { data.auth.fee.amount[0].denom = 'x/ruji'; },
    data => { data.auth.fee.gasLimit = 650000001n; },
    data => { data.auth.fee.gasLimit = 0n; },
    data => { data.auth.fee.payer = 'thor1other'; },
    data => { data.auth.fee.granter = 'thor1other'; },
    data => { data.auth.signerInfos = []; },
    data => { data.signatures = []; },
    data => { data.body.memo = 'unexpected'; },
    data => { data.body.extensionOptions = [{ typeUrl: 'unexpected', value: new Uint8Array() }]; },
    data => { data.typeUrl = '/cosmos.bank.v1beta1.MsgSend'; },
  ]) {
    const data = fixture();
    mutate(data);
    await assert.rejects(gate(encode(data)));
  }
  await assert.rejects(gate(new Uint8Array(131073)));
  await assert.rejects(gate(new Uint8Array()));
  assert.equal(refreshes, 0);
});

test('a closed zero-fee gate blocks the signed transaction; a provider outage within the grace period does not', async () => {
  const bytes = encode(fixture());
  await assert.rejects(createSubmissionGate(runtime, sourceRequire, {
    async refresh() {}, ready: () => false,
  }, signer())(bytes), /not currently verified/);
  let refreshes = 0;
  await createSubmissionGate(runtime, sourceRequire, {
    async refresh() { refreshes++; throw new Error('Fixture gas policy unavailable'); }, ready: () => true,
  }, signer())(bytes);
  assert.equal(refreshes, 0);
});

test('registration exception permits one coin, the chain\'s fee within the operator\'s cap, and the strict action shape', async () => {
  const sponsoredRuntime = { ...runtime, env: { ...runtime.env, REDACTED_REGISTRATION_SPONSOR_MAX_FEE: 'rune=1000000' } };
  const gate = createSubmissionGate(sponsoredRuntime, sourceRequire, { async refresh() {}, ready: () => true }, signer());
  const registration = (amount = '1000000') => {
    const data = fixture();
    data.execute.msg = Buffer.from(JSON.stringify({ register_control: {
      commitment: '01'.repeat(32), encrypted_note: 'AQ==', proof: '01'.repeat(256),
    } }));
    data.execute.funds = [{ denom: 'rune', amount }];
    return data;
  };
  // The launch fee, and a lowered one: whatever the chain names, up to the cap (the contract refuses any other amount).
  await gate(encode(registration()));
  await gate(encode(registration('500000')));
  await assert.rejects(createSubmissionGate(runtime, sourceRequire, { async refresh() {}, ready: () => true }, signer())(encode(registration())),
    /Registration sponsorship is not enabled/);
  await assert.rejects(gate(encode(registration('1000001'))), /above the sponsorship cap/);
  for (const mutate of [
    data => { data.execute.funds = []; },
    data => { data.execute.funds[0].amount = '0'; },
    data => { data.execute.funds[0].amount = '01'; },
    data => { data.execute.funds[0].denom = 'other'; },
    data => { data.execute.funds.push({ denom: 'rune', amount: '1' }); },
    data => { data.execute.msg = Buffer.from('{"register_control":{},"call_subwallet":{}}'); },
    data => { data.execute.msg = Buffer.from('{"register_control":null}'); },
    data => { const m = JSON.parse(data.execute.msg); m.register_control.funds = []; data.execute.msg = Buffer.from(JSON.stringify(m)); },
    data => { const m = JSON.parse(data.execute.msg); m.register_control.proof = 'bad'; data.execute.msg = Buffer.from(JSON.stringify(m)); },
  ]) {
    const data = registration(); mutate(data); await assert.rejects(gate(encode(data)));
  }
});

test('a funding bundle passes only as transfer then call of the same sub-wallet', async () => {
  const gate = createSubmissionGate(runtime, sourceRequire, { async refresh() {}, ready: () => true }, signer());
  const execute = message => ({ sender: runtime.expectedRelayerAddress, contract: runtime.env.REDACTED_PROXY, msg: Buffer.from(JSON.stringify(message)), funds: [] });
  const bundle = (fundSub = 'thor1sub', callSub = 'thor1sub') => ({
    ...fixture(),
    executes: [
      execute({ transfer_to_subwallet: { subwallet: fundSub } }),
      execute({ call_subwallet: { subwallet: callSub } }),
    ],
  });
  await gate(encode(bundle()));
  for (const mutate of [
    data => { data.executes.reverse(); },
    data => { data.executes.push(execute({ call_subwallet: { subwallet: 'thor1sub' } })); },
    data => { data.executes[0] = execute({ merge_reserve_notes: {} }); },
    data => { data.executes[0].funds = [{ denom: 'rune', amount: '1' }]; },
    data => { data.executes[1].sender = 'thor1other'; },
    data => { data.executes[1].contract = 'thor1other'; },
    data => { data.executes[0] = execute({ register_control: { commitment: '01'.repeat(32), encrypted_note: 'AQ==', proof: '01'.repeat(256) } }); },
  ]) {
    const data = bundle(); mutate(data); await assert.rejects(gate(encode(data)));
  }
  await assert.rejects(gate(encode(bundle('thor1sub', 'thor1another'))));
});


test('each additional signer gate passes only its own sender and never relays the sponsored registration', async () => {
  const sponsoredRuntime = { ...runtime, env: { ...runtime.env, REDACTED_REGISTRATION_SPONSOR_MAX_FEE: 'rune=1' } };
  const gas = { async refresh() {}, ready: () => true };
  const extra = createSubmissionGate(sponsoredRuntime, sourceRequire, gas, signer(EXTRA, { sponsorsRegistration: false }));
  const own = fixture();
  own.execute.sender = EXTRA.address;
  own.key = EXTRA;
  own.auth.signerInfos = [signerInfo(EXTRA)];
  await extra(encode(own));
  // The primary's (or any other) sender is refused by this signer's gate.
  await assert.rejects(extra(encode(fixture())), /Unexpected relay sender/);
  const primary = createSubmissionGate(sponsoredRuntime, sourceRequire, gas, signer());
  await assert.rejects(primary(encode(own)), /Unexpected relay sender/);
  const registration = fixture();
  registration.execute.sender = EXTRA.address;
  registration.key = EXTRA;
  registration.auth.signerInfos = [signerInfo(EXTRA)];
  registration.execute.msg = Buffer.from(JSON.stringify({ register_control: {
    commitment: '01'.repeat(32), encrypted_note: 'AQ==', proof: '01'.repeat(256),
  } }));
  registration.execute.funds = [{ denom: 'rune', amount: '1' }];
  await assert.rejects(extra(encode(registration)), /Only the primary signer sponsors registration/);
  assert.throws(() => createSubmissionGate(runtime, sourceRequire, gas, { sender: '', accountNumber: ACCOUNT, sponsorsRegistration: false }));
});

test('node edition: only relay actions pass, and the heartbeat only for a K-mode signer and alone', async () => {
  const gas = { async refresh() {}, ready: () => true };
  const withMessage = (text) => { const data = fixture(); data.execute.msg = Buffer.from(text); return encode(data); };
  const heartbeat = '{"node":{"heartbeat":{}}}';
  const kSigner = signer(RELAYER, { sponsorsRegistration: false, heartbeat: true });
  await createSubmissionGate(runtime, sourceRequire, gas, kSigner)(withMessage(heartbeat));
  await assert.rejects(createSubmissionGate(runtime, sourceRequire, gas, signer())(withMessage(heartbeat)), /Unexpected relay action/);
  for (const message of ['{"node":{"unbond":{}}}', '{"node":{"heartbeat":{"extra":1}}}', '{"node":{"set_operator":{"operator":null}}}',
    '{"schedule_fee_rules_update":{}}', '{"deposit":{}}', '{"receive_shielded":{}}']) {
    await assert.rejects(createSubmissionGate(runtime, sourceRequire, gas, kSigner)(withMessage(message)), /Unexpected relay action/, message);
  }
  const data = fixture();
  data.executes = [{ ...data.execute, msg: Buffer.from(heartbeat) }, { ...data.execute, msg: Buffer.from('{"call_subwallet":{}}') }];
  await assert.rejects(createSubmissionGate(runtime, sourceRequire, gas, kSigner)(encode(data)));
});

test('node edition (D16): the churn crank passes exactly, alone, at the zero fee and only for a K-mode signer, as the heartbeat does', async () => {
  const gas = { async refresh() {}, ready: () => true };
  const withMessage = (text, extra = {}) => { const data = fixture(); data.execute.msg = Buffer.from(text); Object.assign(data.execute, extra); return encode(data); };
  const churn = '{"node":{"churn":{}}}';
  const kSigner = signer(RELAYER, { sponsorsRegistration: false, heartbeat: true, churn: true });
  const gate = createSubmissionGate(runtime, sourceRequire, gas, kSigner);
  await gate(withMessage(churn));
  await gate(withMessage('{"node":{"heartbeat":{}}}'));
  // A signer that is no K-mode signer, one that may send the heartbeat only, and the operator's vote-only signer refuse it.
  for (const other of [signer(), signer(RELAYER, { sponsorsRegistration: false, heartbeat: true }),
    signer(RELAYER, { sponsorsRegistration: false, relays: false, nodeMessages: ['reject_pending_deposit'] })]) {
    await assert.rejects(createSubmissionGate(runtime, sourceRequire, gas, other)(withMessage(churn)), /Unexpected relay action/);
  }
  // The crank has no field: this message and no other of the node's, the DAO's churn messages included.
  for (const message of ['{"node":{"churn":{"extra":1}}}', '{"node":{"churn":null}}', '{"node":{"churn":[]}}', '{"node":{"churn":{},"heartbeat":{}}}',
    '{"churn":{}}', '{"node":{"apply_churn_update":{}}}', '{"node":{"cancel_churn_update":{}}}',
    '{"node":{"schedule_churn_update":{"params":{"target_active":3,"churn_interval_blocks":2400,"ready_window_blocks":1200},"activation_height":1}}}']) {
    await assert.rejects(gate(withMessage(message)), /Unexpected relay action/, message);
  }
  // Never with funds, never bundled with a relay, a heartbeat or another crank, never at a fee, never while the zero-fee policy is unverified.
  await assert.rejects(gate(withMessage(churn, { funds: [{ denom: 'rune', amount: '1' }] })), /Outer relay must not transfer funds/);
  for (const second of ['{"call_subwallet":{}}', '{"node":{"heartbeat":{}}}', churn]) {
    const data = fixture();
    data.executes = [{ ...data.execute, msg: Buffer.from(churn) }, { ...data.execute, msg: Buffer.from(second) }];
    await assert.rejects(gate(encode(data)), undefined, second);
    data.executes = [{ ...data.execute, msg: Buffer.from(second) }, { ...data.execute, msg: Buffer.from(churn) }];
    await assert.rejects(gate(encode(data)), undefined, `${second} first`);
  }
  const data = fixture();
  data.execute.msg = Buffer.from(churn);
  data.auth.fee.amount[0].amount = '1';
  await assert.rejects(gate(encode(data)));
  await assert.rejects(createSubmissionGate(runtime, sourceRequire, { async refresh() {}, ready: () => false }, kSigner)(withMessage(churn)), /not currently verified/);
  // The crank may also be listed among a signer's node-service messages (the kind exists), and no other kind passes by name.
  await createSubmissionGate(runtime, sourceRequire, gas, signer(RELAYER, { sponsorsRegistration: false, nodeMessages: ['churn'] }))(withMessage(churn));
  assert.throws(() => createSubmissionGate(runtime, sourceRequire, gas, { ...kSigner, nodeMessages: ['apply_churn_update'] }), /node-service message kind/);
});

test('node edition: the admission crank and reject votes pass only exactly, alone, and for a signer allowed them', async () => {
  const gas = { async refresh() {}, ready: () => true };
  const withMessage = (text, extra = {}) => { const data = fixture(); data.execute.msg = Buffer.from(text); Object.assign(data.execute, extra); return encode(data); };
  const crank = '{"admit_deposits":{"limit":20}}';
  const vote = '{"reject_pending_deposit":{"id":7,"reason":"ozone: source thor1x flagged (oz:v12:flagged:OFAC_SDN)"}}';
  const kSigner = signer(RELAYER, { sponsorsRegistration: false, heartbeat: true, nodeMessages: ['admit_deposits', 'reject_pending_deposit'] });
  const gate = createSubmissionGate(runtime, sourceRequire, gas, kSigner);
  await gate(withMessage(crank));
  await gate(withMessage(vote));
  await gate(withMessage('{"node":{"heartbeat":{}}}'));
  for (const message of ['{"admit_deposits":{"limit":0}}', '{"admit_deposits":{"limit":21}}', '{"admit_deposits":{"limit":20,"x":1}}',
    '{"reject_pending_deposit":{"id":7}}', '{"reject_pending_deposit":{"id":7,"reason":""}}', '{"reject_pending_deposit":{"id":-1,"reason":"x"}}',
    `{"reject_pending_deposit":{"id":7,"reason":"${'x'.repeat(257)}"}}`, '{"reject_pending_deposit":{"id":7,"reason":"a\\nb"}}',
    '{"cancel_pending_deposit":{"id":7}}', '{"schedule_admission_delay_update":{"activation_height":1}}', '{"node":{"mimir_vote":{"key":"incident_mode","value":1}}}']) {
    await assert.rejects(gate(withMessage(message)), /Unexpected relay action/, message);
  }
  // Never with funds, never bundled with anything.
  await assert.rejects(gate(withMessage(crank, { funds: [{ denom: 'rune', amount: '1' }] })), /Outer relay must not transfer funds/);
  const data = fixture();
  data.executes = [{ ...data.execute, msg: Buffer.from(crank) }, { ...data.execute, msg: Buffer.from(vote) }];
  await assert.rejects(gate(encode(data)));
  // A signer not allowed them (outside K mode, or the crank switched off) refuses them.
  await assert.rejects(createSubmissionGate(runtime, sourceRequire, gas, signer())(withMessage(crank)), /Unexpected relay action/);
  await assert.rejects(createSubmissionGate(runtime, sourceRequire, gas, { ...kSigner, nodeMessages: ['admit_deposits'] })(withMessage(vote)), /Unexpected relay action/);
  // A vote-only signer (the operator's) relays nothing.
  const operatorGate = createSubmissionGate(runtime, sourceRequire, gas,
    signer(RELAYER, { sponsorsRegistration: false, relays: false, nodeMessages: ['reject_pending_deposit'] }));
  await operatorGate(withMessage(vote));
  await assert.rejects(operatorGate(withMessage('{"call_subwallet":{}}')), /Unexpected relay action/);
  await assert.rejects(operatorGate(withMessage(crank)), /Unexpected relay action/);
  assert.throws(() => createSubmissionGate(runtime, sourceRequire, gas, { ...kSigner, nodeMessages: ['node_unbond'] }), /node-service message kind/);
});

test('the signature must be the signer\'s own key, in direct mode, over REDACTED_CHAIN_ID and the signer\'s account number', async () => {
  const gas = { async refresh() {}, ready: () => true };
  const gate = createSubmissionGate(runtime, sourceRequire, gas, signer());
  await gate(encode(fixture()));
  for (const [label, mutate, error] of [
    // Signed for another network: a peer that answered status with it, or a stagenet key reused.
    ['another chain id', data => { data.chainId = 'thorchain-stagenet-2'; }, /not for REDACTED_CHAIN_ID/],
    ['another account number', data => { data.accountNumber = ACCOUNT + 1; }, /not for REDACTED_CHAIN_ID/],
    ['a corrupted signature', data => { data.signatures = [new Uint8Array(64).fill(7)]; }, /not for REDACTED_CHAIN_ID/],
    ['the right key named, another key signing', data => { data.key = OTHER; }, /not for REDACTED_CHAIN_ID/],
    ['another key named', data => { data.auth.signerInfos = [signerInfo(OTHER)]; data.key = OTHER; }, /signing key is not the signer/],
    ['amino sign mode', data => { data.auth.signerInfos = [signerInfo(RELAYER, SignMode.SIGN_MODE_LEGACY_AMINO_JSON)]; }, /sign mode/],
    ['no public key', data => { data.auth.signerInfos = [{ modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } }, sequence: 7n }]; }, /signer key/],
  ]) {
    const data = fixture();
    mutate(data);
    await assert.rejects(gate(encode(data)), error, label);
  }
  // The gate needs both from the start: REDACTED_CHAIN_ID and the pinned account number.
  assert.throws(() => createSubmissionGate({ ...runtime, env: { REDACTED_PROXY: runtime.env.REDACTED_PROXY } }, sourceRequire, gas, signer()), /signing chain id/);
  assert.throws(() => createSubmissionGate(runtime, sourceRequire, gas, { ...signer(), accountNumber: undefined }), /account number/);
  assert.throws(() => createSubmissionGate(runtime, sourceRequire, gas, { ...signer(), accountNumber: -1 }), /account number/);
});
