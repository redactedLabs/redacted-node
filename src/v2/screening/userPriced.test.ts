import assert = require('node:assert/strict')
import test = require('node:test')
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toBech32 } from '@cosmjs/encoding'

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import {
  claimKey, codesRan, ContractRecord, MAX_USER_PRICED_BYTES, OwnFundsContractPolicyPinError, parseOwnFundsContractPolicy, parsePolicyOverlay, parseUserPricedContracts, POLICY_OVERLAY_SETTING,
  readPolicyOverlay, readUserPricedContracts, selfOnlyContractsFrom, SHIPPED_POLICY_FILE, SHIPPED_POLICY_PIN_FILE, SHIPPED_USER_PRICED_FILE, shippedOwnFundsContractPolicy,
  shippedSelfOnlyContracts, shippedUserPricedContracts, USER_PRICED_SETTING, userPricedContractsFrom, UserPricedContractsError, verifyOwnFundsContractPolicyPin,
} from './userPriced'

const contract = (seed: number) => toBech32('thor', new Uint8Array(32).fill(seed))
const account = (seed: number) => toBech32('thor', new Uint8Array(20).fill(seed))
const checksum = (seed: string) => seed.repeat(32)
const listing = (entries: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ format: 1, userPriced: entries, ...extra })
const parse = (text: string, prefix?: string) => parseUserPricedContracts(text, { source: 'operator', ...(prefix ? { prefix } : {}) })
const FIN_EVENT = { type: 'wasm-rujira-fin/order.withdraw', owner: 'owner' }

const GHOST = '677122e94bcb68ecdfae19b54ffaab7fef5611191f7d748b524afeba365aeb51'
const RUJIRA_DAO = 'thor1hmfsqvr4cyh02z6le3wej0v4y7l605zlxjw022'
const RUJIRA_DEPLOYER = 'thor1e0lmk5juawc46jwjwd0xfz587njej7ay5fh6cd'
/** A contract's record as the chain gives it (code ids here are their checksums), read at `height`. */
const recordOf = (params: { creator?: string; admin?: string | null; codes?: Array<[string, number]>; complete?: boolean; height?: number } = {}): ContractRecord => ({
  creator: params.creator ?? RUJIRA_DEPLOYER, ...(params.admin === null ? {} : { admin: params.admin ?? RUJIRA_DAO }),
  codes: (params.codes ?? [[GHOST, 26_050_280]]).map(([codeId, height]) => ({ codeId, height })), complete: params.complete ?? true, height: params.height ?? 28_700_004,
})
/** The self-only question of a payout at 28,700,000 to an account that first paid the contract at 28,605,102, with this record. */
const payoutOf = (record: ContractRecord | undefined, contract = toBech32('thor', new Uint8Array(32).fill(1)), at = 28_700_000, since = 28_605_102) =>
  ({ contract, at, since, recordOf: async () => record, checksumOfCode: async (codeId: string) => codeId })

test('the policy that ships (D12, K-N6, FU-REVIEW4 H1): Rujira\'s Ghost vaults self-only by code checksum, bound to the Rujira DAO\'s and deployer\'s deployment (every other payout capped), the user-priced section names FIN\'s claim event, and the DAO\'s pin matches the file', async () => {
  const policy = shippedOwnFundsContractPolicy()
  assert.deepEqual([policy.source, policy.format, policy.selfOnly.needsContractRecords], ['release', 2, true])
  assert.deepEqual(policy.selfOnly.entries.map(entry => [entry.name, entry.addresses, entry.codeChecksums, entry.creators, entry.admins]),
    [['Rujira Ghost vaults', [], [GHOST], [RUJIRA_DAO, RUJIRA_DEPLOYER], [RUJIRA_DAO]]])
  // A vault of the deployer or the DAO, administered by the DAO, that ran the Ghost code from the deposit to the payout (the 27 of 26.9.2026).
  assert.equal(await policy.selfOnly.covers(payoutOf(recordOf())), true)
  assert.equal(await policy.selfOnly.covers(payoutOf(recordOf({ creator: RUJIRA_DAO }))), true)
  // Its history before the deposit does not matter (USDC's vault: 13 codes since 22,610,479, the Ghost code since 26,050,280).
  assert.equal(await policy.selfOnly.covers(payoutOf(recordOf({ codes: [['48', 22_610_479], ['50', 22_930_165], ['167', 26_048_699], [GHOST, 26_050_280]] }))), true)
  // The same code anywhere else (FU-REVIEW4 H1): another creator, another admin, no admin, a migration from or to another code in the window,
  // another code when it paid, a history the node does not read in full, no record, or a record read below the payout.
  const stranger = toBech32('thor', new Uint8Array(20).fill(77))
  for (const [what, record] of [
    ['another creator', recordOf({ creator: stranger })],
    ['another admin', recordOf({ admin: stranger })],
    ['the deployer as admin', recordOf({ admin: RUJIRA_DEPLOYER })],
    ['no admin', recordOf({ admin: null })],
    ['migrated to the code after the deposit', recordOf({ codes: [['48', 22_610_479], [GHOST, 28_650_000]] })],
    ['another code when it paid, migrated to the code since (its code at the tip)', recordOf({ codes: [['48', 22_610_479], [GHOST, 28_700_001]] })],
    ['migrated away and back in the window', recordOf({ codes: [[GHOST, 26_050_280], ['48', 28_650_000], [GHOST, 28_650_001]] })],
    ['a history longer than the node reads', recordOf({ complete: false })],
    ['no record', undefined],
    ['a record read below the payout', recordOf({ height: 28_699_999 })],
  ] as Array<[string, ContractRecord | undefined]>) {
    assert.equal(await policy.selfOnly.covers(payoutOf(record)), false, what)
  }
  // Without a way to read records nothing that binds a deployment is covered.
  assert.equal(await policy.selfOnly.covers({ contract: contract(1), at: 2, since: 1 }), false)
  // The credit registry's and FIN's codes are not on it (reviewedProducts.ts of the app: rujira-ghost-credit 1.0.4, the credit account, FIN 2.2.2).
  for (const code of ['2991ecd9a21f1d3adf068daf2ad860584115dd5d3e70b75216047f6b850aacba', '88f40039a991e853bec43221f18b8f2c618ec0341cada8e19748ed3018d1d328',
    '5cc7e1368aee0e5a7877502ca6a090ca7aa4dfb10caf3453aadcd035e1f2e071', '2cd5dc97b5da032dcb35a0ac08e02a255ba5efe8188d3298cdc8f69bd509b606']) {
    assert.equal(await policy.selfOnly.covers(payoutOf(recordOf({ creator: RUJIRA_DAO, codes: [[code, 26_000_000]] }))), false, code)
  }
  const list = shippedUserPricedContracts()
  assert.equal(list.source, 'release')
  assert.deepEqual(list.entries.map(entry => [entry.name, entry.addresses.length, entry.codeChecksums.length, entry.claimEvent]),
    [['Rujira FIN limit orders', 0, 0, FIN_EVENT]])
  assert.deepEqual([...list.claimEvents], [['wasm-rujira-fin/order.withdraw', 'owner']])
  // No contract, so no code is ever asked for: FIN is recognised by the event it emits, as before.
  assert.equal(list.needsCodeChecksums, false)
  // It is a file of the release (the manifest covers it): the policy, and the DAO's pin of its hash beside it.
  assert.match(SHIPPED_POLICY_FILE, /src\/v2\/screening\/own-funds-contract-policy\.json$/)
  assert.equal(SHIPPED_USER_PRICED_FILE, SHIPPED_POLICY_FILE)
  assert.match(SHIPPED_POLICY_PIN_FILE, /own-funds-contract-policy\.pin\.json$/)
  const pinned = verifyOwnFundsContractPolicyPin()
  assert.equal(pinned, createHash('sha256').update(readFileSync(SHIPPED_POLICY_FILE)).digest('hex'))
  assert.equal(policy.sha256, pinned)
  // Memoized per prefix, and a test chain's prefix has the same list.
  assert.equal(shippedUserPricedContracts(), list)
  assert.equal(shippedSelfOnlyContracts(), policy.selfOnly)
  assert.deepEqual(shippedUserPricedContracts('cosmwasm').entries, list.entries)
})

test('the policy file (format 2): self-only contracts by address, or by code checksum bound to their deployment, never by an event; everything an entry names holds; the user-priced section as the list; refused unless understood', async () => {
  const policyOf = (selfOnly: unknown[], userPriced: unknown[] = []) => parseOwnFundsContractPolicy(JSON.stringify({ format: 2, selfOnly, userPriced }), { source: 'operator' })
  const creator = account(5)
  const admin = account(6)
  const record = (codeId: string, by = creator, governedBy: string | null = admin): ContractRecord =>
    ({ creator: by, ...(governedBy ? { admin: governedBy } : {}), codes: [{ codeId, height: 10 }], complete: true, height: 100 })
  const ask = (address: string, known?: ContractRecord) => ({ contract: address, at: 50, since: 20, ...(known ? { recordOf: async () => known } : {}), checksumOfCode: async (codeId: string) => codeId })
  const policy = policyOf([
    { name: 'A vault', addresses: [contract(1)] },
    { name: 'A vault by code there', addresses: [contract(4)], codeChecksums: [checksum('ef')] },
    { name: 'Vaults by code', codeChecksums: [checksum('ab')], creators: [creator], admins: [admin, account(7)] },
  ], [{ name: 'A book', addresses: [contract(2)], claimEvent: FIN_EVENT }])
  assert.deepEqual(policy.selfOnly.entries.map(entry => [entry.name, entry.creators, entry.admins]),
    [['A vault', [], []], ['A vault by code there', [], []], ['Vaults by code', [creator], [admin, account(7)]]])
  // By address alone: the address, whatever it runs (no record is needed).
  assert.equal(await policy.selfOnly.covers({ contract: contract(1), at: 50, since: 20 }), true)
  assert.equal(await policy.selfOnly.covers(ask(contract(2), record(checksum('ef')))), false)
  // By address and code: both (contract(4) running another code is capped; another address running that code too).
  assert.equal(await policy.selfOnly.covers(ask(contract(4), record(checksum('ef'), account(9), null))), true)
  assert.equal(await policy.selfOnly.covers(ask(contract(4), record(checksum('cd')))), false)
  assert.equal(await policy.selfOnly.covers(ask(contract(5), record(checksum('ef')))), false)
  // By code: the code with its creator and an admin it names; the same code under anyone else is capped.
  assert.equal(await policy.selfOnly.covers(ask(contract(3), record(checksum('ab')))), true)
  assert.equal(await policy.selfOnly.covers(ask(contract(3), record(checksum('ab'), creator, account(7)))), true)
  assert.equal(await policy.selfOnly.covers(ask(contract(3), record(checksum('ab'), account(9)))), false, 'another creator')
  assert.equal(await policy.selfOnly.covers(ask(contract(3), record(checksum('ab'), creator, account(9)))), false, 'another admin')
  assert.equal(await policy.selfOnly.covers(ask(contract(3), record(checksum('ab'), creator, null))), false, 'no admin')
  assert.equal(await policy.selfOnly.covers(ask(contract(3), record(checksum('cd')))), false, 'another code')
  // A history with no code in force from the first payment to the payout (a record that starts after them) is no match.
  assert.equal(await policy.selfOnly.covers(ask(contract(3), { ...record(checksum('ab')), codes: [{ codeId: checksum('ab'), height: 60 }] })), false, 'no code in the window')
  assert.equal(await policy.selfOnly.covers(ask(contract(3))), false, 'no record read, no match')
  assert.equal(policy.selfOnly.needsContractRecords, true)
  assert.equal(policyOf([{ name: 'A vault', addresses: [contract(1)] }]).selfOnly.needsContractRecords, false)
  assert.equal(await policy.userPriced.guards({ contract: contract(2), receiver: contract(9), claimed: new Set([claimKey(FIN_EVENT.type, contract(2), contract(9))]) }), true)
  assert.deepEqual(policy.userPriced.entries, [{ name: 'A book', addresses: [contract(2)], codeChecksums: [], claimEvent: FIN_EVENT }])
  assert.match(policy.sha256, /^[0-9a-f]{64}$/)
  // The overlay (an operator may only tighten): contracts moved from self-only to capped, by address or checksum; nothing is ever added to
  // self-only. An address takes that contract off the list even where an entry covers it by code; an entry that loses all its addresses or
  // all its codes goes (what is left of it would cover more).
  const overlay = parsePolicyOverlay(JSON.stringify({ format: 1, capped: [{ name: 'Not after all', addresses: [contract(3)], codeChecksums: [checksum('ef')] }] }))
  const tightened = policy.selfOnly.tightened(overlay)
  assert.deepEqual([tightened.source, tightened.entries.map(entry => [entry.name, entry.addresses, entry.codeChecksums])],
    ['operator', [['A vault', [contract(1)], []], ['Vaults by code', [], [checksum('ab')]]]])
  assert.equal(await tightened.covers(ask(contract(3), record(checksum('ab')))), false, 'the address the overlay names')
  assert.equal(await tightened.covers(ask(contract(6), record(checksum('ab')))), true, 'another contract of the code')
  assert.equal(await tightened.covers(ask(contract(4), record(checksum('ef')))), false, 'the entry that lost its code')
  assert.equal(await tightened.covers({ contract: contract(1), at: 50, since: 20 }), true)
  const again = tightened.tightened(parsePolicyOverlay(JSON.stringify({ format: 1, capped: [{ name: 'And the code', codeChecksums: [checksum('ab')] }] })))
  assert.equal(await again.covers(ask(contract(6), record(checksum('ab')))), false)
  assert.equal(await again.covers(ask(contract(3), record(checksum('ab')))), false, 'an address once excluded stays excluded')
  assert.deepEqual(policy.selfOnly.tightened(parsePolicyOverlay(JSON.stringify({ format: 1,
    capped: [{ name: 'All', addresses: [contract(1), contract(4)], codeChecksums: [checksum('ab')] }] }))).entries, [])
  // Refusals, in fixed words that name the policy or the overlay and never the content.
  for (const [what, text, reason] of [
    ['a claim event under self-only', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', claimEvent: FIN_EVENT }], userPriced: [] }), /selfOnly: an entry has an unexpected form/],
    ['the list format', JSON.stringify({ format: 1, selfOnly: [], userPriced: [] }), /unknown format/],
    ['a missing section', JSON.stringify({ format: 2, userPriced: [] }), /selfOnly: not a list/],
    ['an entry that names nothing', JSON.stringify({ format: 2, selfOnly: [{ name: 'X' }], userPriced: [] }), /selfOnly: an entry names no contract/],
    ['creators and admins alone', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', creators: [creator], admins: [admin] }], userPriced: [] }), /selfOnly: an entry names no contract/],
    ['an account where a contract is needed', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', addresses: [account(1)] }], userPriced: [] }), /contract address that is none/],
    ['a code checksum alone (FU-REVIEW4 H1)', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', codeChecksums: [checksum('ab')] }], userPriced: [] }),
      /selfOnly: an entry that names code checksums and no addresses names their creators and admins too/],
    ['a code checksum with creators only', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', codeChecksums: [checksum('ab')], creators: [creator] }], userPriced: [] }),
      /names their creators and admins too/],
    ['a code checksum with admins only', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', codeChecksums: [checksum('ab')], admins: [admin], creators: [] }], userPriced: [] }),
      /names their creators and admins too/],
    ['a creator that is no address', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', codeChecksums: [checksum('ab')], creators: ['thor1nope'], admins: [admin] }], userPriced: [] }),
      /an entry has a creator that is none/],
    ['an admin that is no address', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', codeChecksums: [checksum('ab')], creators: [creator], admins: [toBech32('thor', new Uint8Array(21).fill(6))] }], userPriced: [] }),
      /an entry has an admin that is none/],
    ['an admin in upper case', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', codeChecksums: [checksum('ab')], creators: [creator], admins: [admin.toUpperCase()] }], userPriced: [] }),
      /an entry has an admin that is none/],
    ['a creator twice in an entry', JSON.stringify({ format: 2, selfOnly: [{ name: 'X', codeChecksums: [checksum('ab')], creators: [creator, creator], admins: [admin] }], userPriced: [] }),
      /a creator is listed twice/],
    ['creators in the user-priced section', JSON.stringify({ format: 2, selfOnly: [], userPriced: [{ name: 'X', addresses: [contract(1)], creators: [creator] }] }),
      /userPriced: an entry has an unexpected form/],
  ] as Array<[string, string, RegExp]>) {
    assert.throws(() => parseOwnFundsContractPolicy(text, { source: 'release' }), (error: unknown) => error instanceof UserPricedContractsError && reason.test(error.message) &&
      error.message.startsWith('The release\'s own-funds contract policy is invalid: '), what)
  }
  // A creator or admin of another prefix parses (the release's policy names mainnet's deployments) and is no creator or admin on this chain.
  const elsewhere = policyOf([{ name: 'Mainnet vaults', codeChecksums: [checksum('ab')], creators: [toBech32('cosmos', new Uint8Array(20).fill(5))], admins: [toBech32('cosmos', new Uint8Array(20).fill(6))] }])
  assert.equal(await elsewhere.selfOnly.covers(ask(contract(3), record(checksum('ab')))), false)
  // Two entries may name the same creator or admin (the DAO creates and administers many contracts).
  assert.equal(policyOf([{ name: 'A', codeChecksums: [checksum('ab')], creators: [creator], admins: [admin] },
    { name: 'B', codeChecksums: [checksum('cd')], creators: [creator], admins: [admin] }]).selfOnly.entries.length, 2)
  assert.throws(() => parsePolicyOverlay('{"format":1,"capped":[{"name":"X","claimEvent":{}}]}'), (error: unknown) => error instanceof UserPricedContractsError &&
    error.message.startsWith(`Invalid ${POLICY_OVERLAY_SETTING}: `))
  assert.throws(() => parsePolicyOverlay(JSON.stringify({ format: 1, capped: [{ name: 'X', codeChecksums: [checksum('ab')], creators: [creator] }] })), /capped: an entry has an unexpected form/)
  assert.throws(() => parsePolicyOverlay('{"format":2,"capped":[]}'), /unknown format/)
})

test('FU-REVIEW4 H1: the codes a contract ran in a window of blocks, by its history: the one in force when the window began and every one in it; one of the window\'s first or last block counts with the code before it', () => {
  const history = [{ codeId: '1', height: 10 }, { codeId: '2', height: 20 }, { codeId: '3', height: 30 }, { codeId: '4', height: 40 }]
  assert.deepEqual(codesRan(history, 22, 28), ['2'])
  assert.deepEqual(codesRan(history, 20, 28).sort(), ['1', '2'])
  assert.deepEqual(codesRan(history, 22, 30).sort(), ['2', '3'])
  assert.deepEqual(codesRan(history, 15, 45).sort(), ['1', '2', '3', '4'])
  assert.deepEqual(codesRan(history, 50, 60), ['4'])
  assert.deepEqual(codesRan(history, 5, 8), [], 'before the contract existed')
  assert.deepEqual(codesRan(history, 35, 25), ['2'], 'a window that starts after its end is its end alone')
  assert.deepEqual(codesRan([{ codeId: '1', height: 10 }, { codeId: '2', height: 10 }], 10, 10).sort(), ['1', '2'])
})

test('the DAO\'s pin: a policy file whose hash differs from the pin, or a pin that is none, stops the node; the overlay setting reads a private file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-policy-'))
  try {
    const policy = join(dir, 'policy.json')
    const pin = join(dir, 'pin.json')
    const text = readFileSync(SHIPPED_POLICY_FILE, 'utf8')
    writeFileSync(policy, text)
    writeFileSync(pin, JSON.stringify({ sha256: createHash('sha256').update(text).digest('hex'), published: 'test' }))
    assert.equal(verifyOwnFundsContractPolicyPin(policy, pin), createHash('sha256').update(text).digest('hex'))
    writeFileSync(policy, `${text}\n`)
    assert.throws(() => verifyOwnFundsContractPolicyPin(policy, pin), (error: unknown) => error instanceof OwnFundsContractPolicyPinError && /differs from the pin/.test(error.message))
    writeFileSync(pin, '{"sha256":"nope"}')
    assert.throws(() => verifyOwnFundsContractPolicyPin(policy, pin), /names no SHA-256/)
    assert.throws(() => verifyOwnFundsContractPolicyPin(policy, join(dir, 'missing.json')), /pin file cannot be read/)
    assert.throws(() => verifyOwnFundsContractPolicyPin(join(dir, 'missing.json'), pin), /names no SHA-256|policy file cannot be read/)
    // The overlay from the setting: absent, the release's self-only list as is; a file under the operator-file rules.
    assert.equal(selfOnlyContractsFrom({}), shippedSelfOnlyContracts())
    const overlay = join(dir, 'overlay.json')
    writeFileSync(overlay, JSON.stringify({ format: 1, capped: [{ name: 'X', addresses: [contract(1)] }] }), { mode: 0o600 })
    // An address the release does not list leaves the Ghost vaults' entry (by code checksum) on the list; the overlay that names the checksum takes it out.
    assert.deepEqual(selfOnlyContractsFrom({ [POLICY_OVERLAY_SETTING]: overlay }).entries.map(entry => entry.name), ['Rujira Ghost vaults'])
    // FU-REVIEW4 H1: but that address is capped, even running the Ghost code under the DAO; another vault of the code is not.
    assert.equal(await selfOnlyContractsFrom({ [POLICY_OVERLAY_SETTING]: overlay }).covers(payoutOf(recordOf(), contract(1))), false)
    assert.equal(await selfOnlyContractsFrom({ [POLICY_OVERLAY_SETTING]: overlay }).covers(payoutOf(recordOf(), contract(2))), true)
    const ghost = join(dir, 'ghost.json')
    writeFileSync(ghost, JSON.stringify({ format: 1, capped: [{ name: 'Ghost', codeChecksums: ['677122e94bcb68ecdfae19b54ffaab7fef5611191f7d748b524afeba365aeb51'] }] }), { mode: 0o600 })
    assert.deepEqual(selfOnlyContractsFrom({ [POLICY_OVERLAY_SETTING]: ghost }).entries, [])
    assert.deepEqual(readPolicyOverlay(overlay).capped, [{ name: 'X', addresses: [contract(1)], codeChecksums: [] }])
    assert.throws(() => readPolicyOverlay('relative.json'), /absolute path/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the guard: a claim event alone covers any contract that emits it, for the account it names', async () => {
  const list = parse(listing([{ name: 'Orders', claimEvent: FIN_EVENT }]))
  const book = contract(1)
  const receiver = contract(9)
  const claimed = new Set([claimKey(FIN_EVENT.type, book, receiver)])
  assert.equal(await list.guards({ contract: book, receiver, claimed }), true)
  // Not the same message, another receiver, another contract's claim, another event type: not a claim.
  assert.equal(await list.guards({ contract: book, receiver, claimed: new Set() }), false)
  assert.equal(await list.guards({ contract: book, receiver: contract(8), claimed }), false)
  assert.equal(await list.guards({ contract: contract(2), receiver, claimed }), false)
  assert.equal(await list.guards({ contract: book, receiver, claimed: new Set([claimKey('wasm-other/order.withdraw', book, receiver)]) }), false)
})

test('the guard: a contract named by address is guarded for every payout; one that is not named is not', async () => {
  const list = parse(listing([{ name: 'A book', addresses: [contract(1), contract(2)] }]))
  const receiver = contract(9)
  for (const listed of [contract(1), contract(2)]) assert.equal(await list.guards({ contract: listed, receiver, claimed: new Set() }), true)
  assert.equal(await list.guards({ contract: contract(3), receiver, claimed: new Set() }), false)
  assert.equal(list.needsCodeChecksums, false)
  // No chain to ask for codes: an address entry never needs one.
  assert.equal(await list.guards({ contract: contract(3), receiver, claimed: new Set(), checksumOf: async () => { throw new Error('never asked') } }), false)
})

test('the guard: a contract named by its code checksum is guarded; the code of every contract is asked, and a failed read is not "no contract"', async () => {
  const list = parse(listing([{ name: 'A book by code', codeChecksums: [checksum('ab'), checksum('cd')] }]))
  const receiver = contract(9)
  const codes: Record<string, string | undefined> = { [contract(1)]: checksum('ab'), [contract(2)]: checksum('cd'), [contract(3)]: checksum('ef'), [contract(4)]: undefined }
  const asked: string[] = []
  const checksumOf = async (address: string) => { asked.push(address); return codes[address] }
  const guards = (address: string) => list.guards({ contract: address, receiver, claimed: new Set(), checksumOf })
  assert.deepEqual([await guards(contract(1)), await guards(contract(2)), await guards(contract(3)), await guards(contract(4))], [true, true, false, false])
  assert.deepEqual(asked, [contract(1), contract(2), contract(3), contract(4)])
  assert.equal(list.needsCodeChecksums, true)
  // A read that fails ends the question: the reading fails, the contract is never left unguarded on a guess.
  await assert.rejects(list.guards({ contract: contract(1), receiver, claimed: new Set(), checksumOf: async () => { throw new Error('down') } }), /down/)
  // An address is enough where it is listed too; the code is not asked for it.
  const both = parse(listing([{ name: 'Both', addresses: [contract(1)], codeChecksums: [checksum('ab')] }]))
  asked.length = 0
  assert.equal(await both.guards({ contract: contract(1), receiver, claimed: new Set(), checksumOf }), true)
  assert.deepEqual(asked, [])
})

test('the guard: an entry with contracts and a claim event needs both, and the first entry that guards the payout decides', async () => {
  const receiver = contract(9)
  const list = parse(listing([
    { name: 'Claims of book 1', addresses: [contract(1)], claimEvent: FIN_EVENT },
    { name: 'Claims of a code', codeChecksums: [checksum('ab')], claimEvent: { type: 'wasm-x/claim', owner: 'who' } },
    { name: 'All of book 3', addresses: [contract(3)] },
  ]))
  const claim = (type: string, address: string) => new Set([claimKey(type, address, receiver)])
  const checksumOf = async (address: string) => (address === contract(5) ? checksum('ab') : checksum('ee'))
  // Book 1: its payout counts only with its own claim event; another contract's event does not make it one.
  assert.equal(await list.guards({ contract: contract(1), receiver, claimed: claim(FIN_EVENT.type, contract(1)), checksumOf }), true)
  assert.equal(await list.guards({ contract: contract(1), receiver, claimed: new Set(), checksumOf }), false)
  assert.equal(await list.guards({ contract: contract(1), receiver, claimed: claim(FIN_EVENT.type, contract(2)), checksumOf }), false)
  // A contract of the listed code: only with the event of its entry.
  assert.equal(await list.guards({ contract: contract(5), receiver, claimed: claim('wasm-x/claim', contract(5)), checksumOf }), true)
  assert.equal(await list.guards({ contract: contract(5), receiver, claimed: claim(FIN_EVENT.type, contract(5)), checksumOf }), false)
  // Book 3 has no event to wait for.
  assert.equal(await list.guards({ contract: contract(3), receiver, claimed: new Set(), checksumOf }), true)
  assert.deepEqual([...list.claimEvents].sort(), [['wasm-rujira-fin/order.withdraw', 'owner'], ['wasm-x/claim', 'who']])
})

test('a list is refused unless every part of it is understood: the form, each address and checksum, claim events, duplicates and bounds', () => {
  const ok = { name: 'A book', addresses: [contract(1)] }
  assert.doesNotThrow(() => parse(listing([ok])))
  assert.doesNotThrow(() => parse(listing([]), 'thor'), 'an empty list is a list: nothing is guarded')
  const refused: Array<[string, string, RegExp]> = [
    ['not JSON', '{', /not JSON/],
    ['not an object', '[]', /unexpected form/],
    ['another format', JSON.stringify({ format: 2, userPriced: [] }), /unknown format/],
    ['an unknown key', listing([ok], { extra: 1 }), /unexpected form/],
    ['userPriced is no list', JSON.stringify({ format: 1, userPriced: {} }), /no list/],
    ['an entry that is no object', listing(['x']), /unexpected form/],
    ['an unknown key in an entry', listing([{ ...ok, flag: true }]), /unexpected form/],
    ['an entry that names nothing', listing([{ name: 'Nothing' }]), /names no contract/],
    ['an entry without a name', listing([{ addresses: [contract(1)] }]), /no name/],
    ['a name used twice', listing([ok, { name: 'A book', addresses: [contract(2)] }]), /name used twice/],
    ['an account where a contract is needed', listing([{ name: 'X', addresses: [account(1)] }]), /contract address that is none/],
    ['a wrong prefix', listing([{ name: 'X', addresses: [toBech32('cosmos', new Uint8Array(32).fill(1))] }]), /contract address that is none/],
    ['an upper-case address', listing([{ name: 'X', addresses: [contract(1).toUpperCase()] }]), /contract address that is none/],
    ['an address listed twice', listing([{ name: 'X', addresses: [contract(1), contract(1)] }]), /listed twice/],
    ['an address listed in two entries', listing([ok, { name: 'Y', addresses: [contract(1)] }]), /listed twice/],
    ['a short checksum', listing([{ name: 'X', codeChecksums: ['ab'] }]), /code checksum that is none/],
    ['an upper-case checksum', listing([{ name: 'X', codeChecksums: [checksum('AB')] }]), /code checksum that is none/],
    ['a checksum listed twice', listing([{ name: 'X', codeChecksums: [checksum('ab'), checksum('ab')] }]), /listed twice/],
    ['a claim event without the wasm prefix', listing([{ name: 'X', claimEvent: { type: 'transfer', owner: 'owner' } }]), /claim event that is none/],
    ['a claim event with another key', listing([{ name: 'X', claimEvent: { type: 'wasm-a/b', owner: 'owner', extra: 1 } }]), /claim event that is none/],
    ['an owner attribute that is no name', listing([{ name: 'X', claimEvent: { type: 'wasm-a/b', owner: 'Owner' } }]), /claim event that is none/],
    ['one event type naming its owner in two attributes', listing([{ name: 'X', claimEvent: { type: 'wasm-a/b', owner: 'owner' } },
      { name: 'Y', claimEvent: { type: 'wasm-a/b', owner: 'maker' } }]), /two attributes/],
    ['more than 64 entries', listing(Array.from({ length: 65 }, (_, index) => ({ name: `Book ${index}`, addresses: [contract(index + 1)] }))), /at most 64/],
    ['more than 256 code checksums', listing([{ name: 'X', codeChecksums: Array.from({ length: 257 }, (_, index) => index.toString(16).padStart(64, '0')) }]), /more than 256/],
    ['more than 2,048 addresses', listing([{ name: 'X', addresses: Array.from({ length: 2_049 }, (_, index) =>
      toBech32('thor', Uint8Array.from({ length: 32 }, (_, position) => (position < 2 ? (index >> (8 * position)) & 255 : 7)))) }]), /more than 2048 contract addresses/],
    ['a text larger than the bound', ' '.repeat(MAX_USER_PRICED_BYTES + 1), /too large/],
  ]
  for (const [what, text, reason] of refused) {
    assert.throws(() => parse(text), (error: unknown) => error instanceof UserPricedContractsError && reason.test(error.message) &&
      error.message.startsWith(`Invalid ${USER_PRICED_SETTING}: `), what)
  }
  // The text of a refusal names the setting and a fixed reason, never the content of the file.
  assert.throws(() => parse(listing([{ name: 'X', addresses: ['thor1secretvalue'] }])), (error: unknown) => error instanceof Error && !error.message.includes('secretvalue'))
  // A list of the release that is no list says so in its own words.
  assert.throws(() => parseUserPricedContracts('{', { source: 'release' }), /^UserPricedContractsError: The release's list of user-priced contracts is invalid: not JSON$|The release's list of user-priced contracts is invalid: not JSON/)
  // A test chain's prefix is the deployment's (PREFIX).
  const test = toBech32('cosmwasm', new Uint8Array(32).fill(1))
  assert.doesNotThrow(() => parse(listing([{ name: 'X', addresses: [test] }]), 'cosmwasm'))
  assert.throws(() => parse(listing([{ name: 'X', addresses: [test] }])), /contract address that is none/)
})

test('the operator\'s own file replaces the list: an absolute path to a regular file that root or the node\'s account owns and nobody else can write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'redacted-user-priced-'))
  try {
    const file = join(dir, 'list.json')
    const write = (text: string, mode = 0o600) => { writeFileSync(file, text, { mode }); chmodSync(file, mode) }
    write(listing([{ name: 'Mine', addresses: [contract(1)] }]))
    const mine = readUserPricedContracts(file)
    assert.equal(mine.source, 'operator')
    assert.deepEqual(mine.entries.map(entry => entry.name), ['Mine'])
    // World-readable is fine (the list is public); writable by a group or others is not.
    write(listing([{ name: 'Mine', addresses: [contract(1)] }]), 0o644)
    assert.equal(readUserPricedContracts(file).source, 'operator')
    for (const mode of [0o664, 0o666, 0o620, 0o602]) {
      write(listing([{ name: 'Mine', addresses: [contract(1)] }]), mode)
      assert.throws(() => readUserPricedContracts(file), /writable by no other account/, mode.toString(8))
    }
    write(listing([{ name: 'Mine', addresses: [contract(1)] }]))
    // Owned by somebody else (neither root nor the account that runs the node). Root owns everything this test writes when it runs as root.
    if (process.getuid?.() !== 0) assert.throws(() => readUserPricedContracts(file, { uid: 123_456 }), /owned by root or by the account that runs the node/)
    // A link, a relative path, a missing file, a directory, a file larger than the bound.
    const link = join(dir, 'link.json')
    symlinkSync(file, link)
    assert.throws(() => readUserPricedContracts(link), /not a regular file/)
    assert.throws(() => readUserPricedContracts('list.json'), /absolute path/)
    assert.throws(() => readUserPricedContracts(join(dir, 'missing.json')), /cannot be read/)
    assert.throws(() => readUserPricedContracts(dir), /not a regular file/)
    write(' '.repeat(MAX_USER_PRICED_BYTES + 1))
    assert.throws(() => readUserPricedContracts(file), /too large/)
    // A bad file is refused with the setting's name, whatever it holds.
    write('{"format": 1, "userPriced": [{"name": "x"}]}')
    assert.throws(() => readUserPricedContracts(file), /^Error: Invalid REDACTED_USER_PRICED_CONTRACTS_FILE: |Invalid REDACTED_USER_PRICED_CONTRACTS_FILE: an entry names no contract/)
    // The setting: unset or empty is the list of the release; a path is the operator's own.
    write(listing([{ name: 'Mine', addresses: [contract(1)] }]))
    assert.equal(userPricedContractsFrom({}).source, 'release')
    assert.equal(userPricedContractsFrom({ [USER_PRICED_SETTING]: '' }).source, 'release')
    const replaced = userPricedContractsFrom({ [USER_PRICED_SETTING]: file })
    assert.deepEqual([replaced.source, replaced.entries.map(entry => entry.name), [...replaced.claimEvents]], ['operator', ['Mine'], []], 'it replaces the list of the release, FIN included')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
