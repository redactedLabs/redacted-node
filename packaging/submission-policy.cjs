const assert = require('node:assert/strict');
const { registrationSponsorCap } = require('./gas-policy.cjs');

// Node edition of relayer-release/submission-policy.cjs.
// Runtime-only inspection. Bytes stay in memory and are never logged or stored.
// Each signer gets its own gate: it only passes transactions from that signer,
// and only the primary signer may relay the sponsored registration. Only the
// proxy's relay actions pass, plus, in K mode, the node-service messages this
// signer may send (src/v2/node/contract.ts nodeServiceMessageOf): the heartbeat,
// the churn's crank (`{"node":{"churn":{}}}`, D16, allowed exactly as the
// heartbeat is), the admission crank (`admit_deposits`, D10) and reject votes
// (`reject_pending_deposit`, D10b), each exact and alone. Every other node
// message is signed by the operator's own tool, never by the relay service.
// The one signature must be the signer's own key, in direct mode, over a SignDoc
// with REDACTED_CHAIN_ID and the signer's account number (read by the bootstrap at
// start): a transaction signed for another network or account never leaves.
const RELAY_ACTIONS = new Set([
  'register_control', 'withdraw', 'transfer_to_subwallet', 'merge_reserve_notes', 'create_subwallet',
  'call_subwallet', 'shield_from_subwallet',
]);
const NODE_SERVICE_MESSAGES = new Set(['heartbeat', 'churn', 'admit_deposits', 'reject_pending_deposit']);
const plain = (value) => value && typeof value === 'object' && !Array.isArray(value);
const isHeartbeat = (message) => Object.keys(message).length === 1 && plain(message.node) &&
  Object.keys(message.node).length === 1 && plain(message.node.heartbeat) && Object.keys(message.node.heartbeat).length === 0;
// churn.rs: anyone may crank the churn once per interval; the message has no field, and exactly this one passes.
const isChurn = (message) => Object.keys(message).length === 1 && plain(message.node) &&
  Object.keys(message.node).length === 1 && plain(message.node.churn) && Object.keys(message.node.churn).length === 0;
// admission.rs: at most 20 per call; 0 is refused.
const isAdmitDeposits = (message) => Object.keys(message).length === 1 && plain(message.admit_deposits) &&
  Object.keys(message.admit_deposits).length === 1 && Number.isSafeInteger(message.admit_deposits.limit) &&
  message.admit_deposits.limit >= 1 && message.admit_deposits.limit <= 20;
// admission.rs: a reason of 1 to 256 bytes, not only blanks; the service sends printable ASCII.
const isRejectVote = (message) => Object.keys(message).length === 1 && plain(message.reject_pending_deposit) &&
  Object.keys(message.reject_pending_deposit).sort().join(',') === 'id,reason' &&
  Number.isSafeInteger(message.reject_pending_deposit.id) && message.reject_pending_deposit.id >= 0 &&
  typeof message.reject_pending_deposit.reason === 'string' && /^[\x20-\x7e]{1,256}$/.test(message.reject_pending_deposit.reason) &&
  message.reject_pending_deposit.reason.trim().length > 0;
const nodeServiceOf = (message) => (isHeartbeat(message) ? 'heartbeat' : isChurn(message) ? 'churn' : isAdmitDeposits(message) ? 'admit_deposits'
  : isRejectVote(message) ? 'reject_pending_deposit' : undefined);
function createSubmissionGate(runtime, sourceRequire, gas, signer) {
  assert(signer && typeof signer.sender === 'string' && signer.sender.length > 0, 'Unexpected relay signer');
  const chainId = runtime.env.REDACTED_CHAIN_ID;
  assert(typeof chainId === 'string' && chainId.length > 0, 'Unexpected signing chain id');
  assert(Number.isSafeInteger(signer.accountNumber) && signer.accountNumber >= 0, 'Unexpected signer account number');
  // `relays: false`: a signer for node-service messages only (the operator's reject votes).
  const relays = signer.relays !== false;
  // `heartbeat` and `churn` are the K-mode signer's own (the operator's vote-only signer has neither).
  const allowed = new Set([...(signer.heartbeat === true ? ['heartbeat'] : []), ...(signer.churn === true ? ['churn'] : []), ...(signer.nodeMessages ?? [])]);
  assert([...allowed].every((kind) => NODE_SERVICE_MESSAGES.has(kind)), 'Unexpected node-service message kind');
  const { TxRaw, TxBody, AuthInfo, SignDoc } = sourceRequire('cosmjs-types/cosmos/tx/v1beta1/tx');
  const { MsgExecuteContract } = sourceRequire('cosmjs-types/cosmwasm/wasm/v1/tx');
  const { PubKey } = sourceRequire('cosmjs-types/cosmos/crypto/secp256k1/keys');
  const { SignMode } = sourceRequire('cosmjs-types/cosmos/tx/signing/v1beta1/signing');
  const { Secp256k1, Secp256k1Signature, sha256, ripemd160 } = sourceRequire('@cosmjs/crypto');
  const { fromBech32, toBech32 } = sourceRequire('@cosmjs/encoding');
  const prefix = fromBech32(signer.sender).prefix;
  return async (bytes) => {
    assert(bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= 131072, 'Invalid relay transaction size');
    const raw = TxRaw.decode(bytes);
    assert.equal(raw.signatures.length, 1, 'Unexpected relay signer count');
    assert.equal(raw.signatures[0].length, 64, 'Unexpected relay signature');
    const body = TxBody.decode(raw.bodyBytes);
    // One proxy message, or a funding bundle: transfer_to_subwallet followed by
    // the funded sub-wallet's call_subwallet, atomically in one transaction.
    assert(body.messages.length === 1 || body.messages.length === 2, 'Unexpected relay message count');
    assert.equal(body.memo, '', 'Unexpected relay memo');
    assert.equal(body.extensionOptions.length, 0);
    assert.equal(body.nonCriticalExtensionOptions.length, 0);
    const entries = body.messages.map((entry) => {
      assert.equal(entry.typeUrl, '/cosmwasm.wasm.v1.MsgExecuteContract');
      const execute = MsgExecuteContract.decode(entry.value);
      assert.equal(execute.sender, signer.sender, 'Unexpected relay sender');
      assert.equal(execute.contract, runtime.env.REDACTED_PROXY, 'Unexpected relay contract');
      const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(execute.msg));
      assert(message && typeof message === 'object' && !Array.isArray(message));
      assert.equal(Object.keys(message).length, 1, 'Unexpected relay action count');
      assert((relays && RELAY_ACTIONS.has(Object.keys(message)[0])) || allowed.has(nodeServiceOf(message)),
        'Unexpected relay action');
      return { execute, message };
    });
    // A node-service message travels alone.
    assert(entries.length === 1 || !entries.some(({ message }) => nodeServiceOf(message) !== undefined), 'A node-service message is never bundled');
    if (entries.length === 2) {
      const [fund, call] = entries.map(({ message }) => message);
      assert.deepEqual([Object.keys(fund)[0], Object.keys(call)[0]], ['transfer_to_subwallet', 'call_subwallet'],
        'Unexpected relay bundle');
      const funded = fund.transfer_to_subwallet, calling = call.call_subwallet;
      assert(funded && calling && typeof funded === 'object' && typeof calling === 'object');
      assert(typeof funded.subwallet === 'string' && funded.subwallet === calling.subwallet,
        'A relay bundle must fund the calling sub-wallet');
    }
    for (const { execute, message } of entries) {
      if (entries.length === 1 && Object.hasOwn(message, 'register_control')) {
        assert(signer.sponsorsRegistration === true, 'Only the primary signer sponsors registration');
        let cap;
        try { cap = registrationSponsorCap(runtime); } catch (_error) { cap = undefined; }
        assert(cap, 'Registration sponsorship is not enabled');
        const registration = message.register_control;
        assert(registration && typeof registration === 'object' && !Array.isArray(registration));
        assert.deepEqual(Object.keys(registration).sort(), ['commitment', 'encrypted_note', 'proof']);
        assert(typeof registration.commitment === 'string' && /^[0-9a-f]{64}$/.test(registration.commitment));
        assert(typeof registration.proof === 'string' && /^[0-9a-f]{512}$/.test(registration.proof));
        assert(typeof registration.encrypted_note === 'string' && registration.encrypted_note.length > 0);
        // This exception funds exactly one coin: the chain's registration fee, which the relayer read right
        // before signing (the contract refuses any other amount), never above the operator's cap.
        // All other relayed operations remain strictly nonpayable at the outer layer.
        assert.equal(execute.funds.length, 1, 'A registration attaches exactly its fee');
        const [fee] = execute.funds;
        assert(fee.denom === cap.denom && /^[1-9][0-9]{0,38}$/.test(fee.amount) && BigInt(fee.amount) <= BigInt(cap.amount),
          'Registration fee above the sponsorship cap');
      } else {
        assert(!Object.hasOwn(message, 'register_control'), 'Registration is never bundled');
        assert.equal(execute.funds.length, 0, 'Outer relay must not transfer funds');
      }
    }
    const auth = AuthInfo.decode(raw.authInfoBytes);
    assert.equal(auth.signerInfos.length, 1, 'Unexpected relay signer metadata');
    // The signature: the signer's own key, direct mode, over REDACTED_CHAIN_ID and the signer's account number.
    const [info] = auth.signerInfos;
    assert(info.publicKey && info.publicKey.typeUrl === '/cosmos.crypto.secp256k1.PubKey', 'Unexpected relay signer key');
    assert(info.modeInfo && info.modeInfo.single && info.modeInfo.single.mode === SignMode.SIGN_MODE_DIRECT, 'Unexpected relay sign mode');
    const pubkey = PubKey.decode(info.publicKey.value).key;
    assert(pubkey.length === 33, 'Unexpected relay signer key');
    assert.equal(toBech32(prefix, ripemd160(sha256(pubkey))), signer.sender, 'The relay signing key is not the signer');
    const signBytes = SignDoc.encode(SignDoc.fromPartial({
      bodyBytes: raw.bodyBytes, authInfoBytes: raw.authInfoBytes, chainId, accountNumber: BigInt(signer.accountNumber),
    })).finish();
    assert(await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(raw.signatures[0]), sha256(signBytes), pubkey),
      'The relay signature is not for REDACTED_CHAIN_ID and this signer account');
    assert(auth.fee, 'Missing relay fee');
    assert.deepEqual(auth.fee.amount, [{ denom: 'rune', amount: '0' }]);
    assert(auth.fee.gasLimit > 0n && auth.fee.gasLimit <= 650000000n, 'Relay gas exceeds runtime cap');
    assert.equal(auth.fee.payer, '');
    assert.equal(auth.fee.granter, '');
    // This is after the serialized queue, simulation and signing, immediately
    // before the one and only broadcast. It reads the shared zero-fee state
    // and never waits on a provider inside the queue. Never raise fees
    // automatically.
    assert(gas.ready(), 'Zero-fee policy is not currently verified');
  };
}

// Only the trusted admission gate can promise that a POST never reached the
// executor. Generic upstream 503 responses must remain outcome-ambiguous.
function relayUnavailableResponse(method) {
  return {
    error: 'Relay policy is temporarily unavailable',
    ...(method === 'POST' ? { code: 'RELAY_PREFLIGHT_UNAVAILABLE', kind: 'gas_policy' } : {}),
  };
}

module.exports = { createSubmissionGate, relayUnavailableResponse };
