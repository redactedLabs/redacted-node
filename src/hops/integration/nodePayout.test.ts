import assert = require('node:assert/strict')
import test = require('node:test')

import { moduleAccount } from '../../v2/screening/fundingSources'
import { claimRewardsMessage, operatorOnlyMessage, registerMessage, setPayoutMessage, updateNodeMessage } from '../cli'
import { createHopsChainReader } from '../node/chain'
import { ChainAnswerError } from '../node/chainTypes'
import { createHopsMonitor } from '../node/monitor'
import { contractErrorOf } from '../node/relay'
import { checkClaimable, describePayout, payoutNotSetText, readPayout, REFUSED_MODULE_NAMES, refusedPayout } from '../payout'
import { signHedged, SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhKeygenFromSeeds } from '../primitives/slhdsa'
import { toBase64, toHex } from '../primitives/bytes'
import { nodeOpDigest } from '../protocol/signed'
import { address, startMock } from '../testing/harness'
import { MockContractError, MockProxy } from '../testing/mockProxy'

// The node's side of errata E-79 (D-19, freeze 3 v2.13): the threat is a thief who holds the operator's chain key. What hops-cli builds, signed with real
// SLH-DSA keys, against the simulated proxy with E-79's rules, every message and answer also checked against the freeze (startMock). The contract's own
// behaviour is proved in hops crates/hops-proxy/tests/e79_node_payout.rs; this proves the tool's messages land under those rules, and the order of its reads.

const coldKey = slhKeygenFromSeeds(SLH_DSA_SHA2_192S, new Uint8Array(72).fill(61))
const hotKey = slhKeygenFromSeeds(SLH_DSA_SHA2_128S, new Uint8Array(48).fill(62))
const otherColdKey = slhKeygenFromSeeds(SLH_DSA_SHA2_192S, new Uint8Array(72).fill(63))
const operator = address(64)
const vault = address(65)
const stranger = address(66)
const thief = operator // holds the chain key, so it signs as the operator's address

const failsWith = (code: string) => (error: unknown) => error instanceof MockContractError && error.code === code

const nodeOn = (proxy: MockProxy, cold = coldKey) => {
  proxy.addNode({ operator, relayers: [], endpoint: 'https://node.example/private-api', attestVk: hotKey.publicKey, operatorVk: toHex(cold.publicKey), active: true, standby: false })
  return proxy.node(operator)!
}
const signedPayout = (proxy: MockProxy, payout: string, nonce = proxy.node(operator)!.opNonce, expiry = proxy.height + 300, cold = coldKey) =>
  setPayoutMessage(proxy.deployment, operator, payout, cold, nonce, expiry)
const coldOp = (proxy: MockProxy, kind: 'unbond' | 'claim', nonce = proxy.node(operator)!.opNonce) =>
  operatorOnlyMessage(kind, proxy.deployment, operator, coldKey, nonce, proxy.height + 300)
const leave = (proxy: MockProxy) => {
  proxy.execute(operator, [coldOp(proxy, 'unbond')])
  proxy.advance(proxy.node(operator)!.claimableHeight! - proxy.height)
}
const noViolations = (proxy: MockProxy) => assert.deepEqual(proxy.schemaViolations, [], 'freeze 3 v2.13: every message, query and answer conforms')

test('a chain key alone gets nothing; the cold key\'s payout, carried by a stranger, gets the credit paid there and never to the sender', async () => {
  const proxy = startMock()
  nodeOn(proxy)
  proxy.creditRewards(operator, 'rune', 500n)
  // The thief holds the chain key: the proxy refuses, and the credit stays.
  assert.throws(() => proxy.execute(thief, [claimRewardsMessage()]), failsWith('PayoutNotSet'))
  assert.throws(() => proxy.execute(thief, [claimRewardsMessage(operator)]), failsWith('PayoutNotSet'))
  assert.throws(() => proxy.execute(stranger, [claimRewardsMessage(operator)]), failsWith('PayoutNotSet'))
  assert.equal(proxy.rewardCredit(operator, 'rune'), 500n)
  assert.equal(await proxy.chain.nodePayout(operator), undefined)

  const nonce = proxy.node(operator)!.opNonce
  proxy.execute(stranger, [signedPayout(proxy, vault)])
  assert.equal(await proxy.chain.nodePayout(operator), vault)
  assert.equal(proxy.node(operator)!.opNonce, nonce + 1, 'it raises op_nonce')

  // The chain key's claim now pays the payout, not the thief.
  proxy.execute(thief, [claimRewardsMessage()])
  assert.equal(proxy.balance(vault, 'rune'), 500n)
  assert.equal(proxy.balance(thief, 'rune'), 0n)
  assert.ok(proxy.state.events.some(event => event.action === 'claim_node_rewards' && event.owner === operator && event.to === vault && event.amount === '500rune'))
  assert.throws(() => proxy.execute(thief, [claimRewardsMessage()]), failsWith('NoRewards'))

  // Anyone may trigger the claim, so it stays possible when the chain address cannot send or is being swept; the sender gets nothing.
  proxy.creditRewards(operator, 'rune', 70n)
  proxy.execute(stranger, [claimRewardsMessage(operator)])
  assert.deepEqual([proxy.balance(vault, 'rune'), proxy.balance(stranger, 'rune'), proxy.rewardCredit(operator, 'rune')], [570n, 0n, 0n])
  noViolations(proxy)
})

test('the delegator rule stays: an address without node keys and without a payout is paid itself, and only by its own claim', () => {
  const proxy = startMock()
  proxy.creditRewards(stranger, 'rune', 9n)
  assert.throws(() => proxy.execute(operator, [claimRewardsMessage(stranger)]), failsWith('PayoutNotSet'))
  proxy.execute(stranger, [claimRewardsMessage()])
  assert.equal(proxy.balance(stranger, 'rune'), 9n)
  noViolations(proxy)
})

test('only the cold signature sets a payout: another key, nonce, expiry, operation, payout or operator is refused, and a replay', () => {
  const proxy = startMock()
  nodeOn(proxy)
  const nonce = proxy.node(operator)!.opNonce
  const rejected = (message: unknown, code: string) => {
    assert.throws(() => proxy.execute(stranger, [message as Record<string, unknown>]), failsWith(code), code)
    assert.equal(proxy.node(operator)!.opNonce, nonce, 'a refusal moves no nonce')
  }
  rejected(signedPayout(proxy, vault, nonce, proxy.height + 300, otherColdKey), 'InvalidSignature')
  rejected(signedPayout(proxy, vault, nonce + 1), 'BadNonce')
  rejected(signedPayout(proxy, vault, nonce - 1), 'BadNonce')
  rejected(signedPayout(proxy, vault, nonce, proxy.height), 'Expired')
  noViolations(proxy)
})

test('the expiry of a cold signature is at most 600 blocks ahead of the block it lands in (`MAX_AUTH_EXPIRY`), though a relayed message may be 3,600 ahead', () => {
  const proxy = startMock()
  nodeOn(proxy)
  const nonce = proxy.node(operator)!.opNonce
  // A transaction lands one block on: an expiry of height + 601 is 600 ahead of that block, and + 602 is one too far.
  assert.throws(() => proxy.execute(stranger, [signedPayout(proxy, vault, nonce, proxy.height + 602)]), failsWith('Expired'))
  proxy.execute(stranger, [signedPayout(proxy, vault, nonce, proxy.height + 601)])
  assert.equal(proxy.node(operator)!.opNonce, nonce + 1)
  noViolations(proxy)
})

test('a signature of another operation or another payout does not set one, and a set_payout does not replay', () => {
  const proxy = startMock()
  nodeOn(proxy)
  const nonce = proxy.node(operator)!.opNonce
  const expiry = proxy.height + 300
  // The cold key signed a `claim` at this nonce (op_kind 3): it is no set_payout (op_kind 8).
  const claimed = coldOp(proxy, 'claim', nonce) as { node: { claim: { op: { nonce: number; expiry_height: number; signature: string } } } }
  assert.throws(() => proxy.execute(stranger, [{ node: { set_payout: { operator, payout: vault, op: claimed.node.claim.op } } }]), failsWith('InvalidSignature'))
  // A signature names its payout: the thief cannot point it elsewhere.
  const message = setPayoutMessage(proxy.deployment, operator, vault, coldKey, nonce, expiry)
  assert.throws(() => proxy.execute(stranger, [{ node: { set_payout: { ...message.node.set_payout, payout: stranger } } }]), failsWith('InvalidSignature'))
  // It names its operator too: another operator's node takes nothing from it.
  const other = address(67)
  proxy.addNode({ operator: other, relayers: [], endpoint: 'https://other.example/private-api', attestVk: hotKey.publicKey, operatorVk: toHex(coldKey.publicKey), active: true, standby: false })
  proxy.node(other)!.opNonce = nonce
  assert.throws(() => proxy.execute(stranger, [{ node: { set_payout: { ...message.node.set_payout, operator: other } } }]), failsWith('InvalidSignature'))

  proxy.execute(stranger, [message])
  assert.throws(() => proxy.execute(stranger, [message]), failsWith('BadNonce'))
  noViolations(proxy)
})

test('op_nonce starts at the registration\'s height, so the signature comes after it: a nonce 0 signed ahead is refused, one read from node_keys lands', async () => {
  const proxy = startMock()
  proxy.fund(operator, 'rune', 1_000n)
  proxy.advance(5)
  const register = registerMessage(proxy.deployment, operator, hotKey, coldKey, 'https://node.example/private-api', [])
  proxy.execute(operator, [register], [{ denom: 'rune', amount: '1000' }])
  const registeredAt = proxy.height
  const keys = await proxy.chain.nodeKeys(operator)
  assert.equal(keys!.opNonce, registeredAt)
  assert.equal((await proxy.chain.node(operator))!.registeredHeight, registeredAt)
  // A set_payout signed before the registration could only name nonce 0.
  assert.throws(() => proxy.execute(stranger, [signedPayout(proxy, vault, 0)]), failsWith('BadNonce'))
  proxy.execute(stranger, [signedPayout(proxy, vault, keys!.opNonce)])
  assert.equal(await proxy.chain.nodePayout(operator), vault)
  assert.deepEqual(describePayout(await readPayout(proxy.chain, operator)), [`operator ${operator}`, `op_nonce ${registeredAt + 1}`, `payout ${vault}`])
  noViolations(proxy)
})

test('a payout is never the proxy or a module account, whoever signed: the refusal comes before the signature, and refusedPayout says it before one is spent', () => {
  const proxy = startMock()
  nodeOn(proxy)
  const nonce = proxy.node(operator)!.opNonce
  assert.throws(() => proxy.execute(stranger, [signedPayout(proxy, proxy.proxy)]), failsWith('InvalidParams'))
  assert.match(refusedPayout(proxy.proxy, proxy.proxy) ?? '', /InvalidParams/)
  assert.deepEqual(REFUSED_MODULE_NAMES.map(name => moduleAccount(name)), proxy.refusedRecipients)
  for (const recipient of proxy.refusedRecipients) {
    assert.throws(() => proxy.execute(stranger, [signedPayout(proxy, recipient)]), failsWith('InvalidRecipient'))
    assert.match(refusedPayout(recipient, proxy.proxy) ?? '', /InvalidRecipient/)
  }
  // A forged signature hears the same refusal: the check is on the address.
  assert.throws(() => proxy.execute(stranger, [signedPayout(proxy, proxy.refusedRecipients[0], nonce, proxy.height + 300, otherColdKey)]), failsWith('InvalidRecipient'))
  assert.equal(proxy.node(operator)!.opNonce, nonce)
  assert.equal(refusedPayout(vault, proxy.proxy), undefined)
  // The chain address and a Spending account stay the operator's choice, in the contract.
  proxy.execute(stranger, [signedPayout(proxy, operator)])
  noViolations(proxy)
})

test('set_payout needs node keys, and takes no funds', () => {
  const proxy = startMock()
  assert.throws(() => proxy.execute(stranger, [setPayoutMessage(proxy.deployment, operator, vault, coldKey, 5, proxy.height + 300)]), failsWith('NodeKeyMissing'))
  nodeOn(proxy)
  proxy.fund(stranger, 'rune', 10n)
  assert.throws(() => proxy.execute(stranger, [signedPayout(proxy, vault)], [{ denom: 'rune', amount: '1' }]), failsWith('NonPayable'))
  assert.throws(() => proxy.execute(stranger, [claimRewardsMessage()], [{ denom: 'rune', amount: '1' }]), failsWith('NonPayable'))
})

test('the bond follows the payout: an exit\'s bond, and the credit it leaves, reach the payout, and a thief who sweeps the chain address finds nothing', () => {
  const proxy = startMock()
  nodeOn(proxy).bond = 1_000n
  proxy.execute(stranger, [signedPayout(proxy, vault)])
  proxy.creditRewards(operator, 'rune', 40n)
  leave(proxy)
  // Only the operator's address sends it: the rule stays, since with any sender a stolen cold key alone could take a due bond.
  assert.throws(() => proxy.execute(stranger, [coldOp(proxy, 'claim')]), failsWith('NodeKeyMissing'))
  proxy.execute(operator, [coldOp(proxy, 'claim')])
  assert.deepEqual([proxy.balance(vault, 'rune'), proxy.balance(operator, 'rune')], [1_000n, 0n])
  assert.ok(proxy.state.events.some(event => event.action === 'claim_node_bond' && event.to === vault))
  // The keys are gone with the final claim; the payout stays, so the credit left behind still reaches it, by anyone's claim.
  assert.equal(proxy.node(operator), undefined)
  proxy.execute(stranger, [claimRewardsMessage(operator)])
  assert.equal(proxy.balance(vault, 'rune'), 1_040n)
  noViolations(proxy)
})

test('without a payout an exit pays the chain address, bond and credit: that is why a node sets one at setup', () => {
  const proxy = startMock()
  nodeOn(proxy).bond = 1_000n
  proxy.creditRewards(operator, 'rune', 40n)
  assert.throws(() => proxy.execute(thief, [claimRewardsMessage()]), failsWith('PayoutNotSet'))
  leave(proxy)
  proxy.execute(operator, [coldOp(proxy, 'claim')])
  assert.equal(proxy.balance(operator, 'rune'), 1_000n)
  proxy.execute(operator, [claimRewardsMessage()])
  assert.equal(proxy.balance(operator, 'rune'), 1_040n)
  noViolations(proxy)
})

test('an address that has set a payout never registers again; one without a payout does, with a new nonce above every old one', () => {
  const proxy = startMock()
  nodeOn(proxy)
  const register = (cold = coldKey) => registerMessage(proxy.deployment, operator, hotKey, cold, 'https://node.example/private-api', [])
  const bond = [{ denom: 'rune', amount: '1000' }]
  proxy.fund(operator, 'rune', 10_000n)
  assert.throws(() => proxy.execute(operator, [register()], bond), failsWith('AlreadyRegistered'))
  const oldNonce = proxy.node(operator)!.opNonce
  leave(proxy)
  proxy.execute(operator, [coldOp(proxy, 'claim')])

  // Without a payout it comes back, and no signature of the earlier registration is valid in this one.
  proxy.execute(operator, [register()], bond)
  assert.equal(proxy.node(operator)!.opNonce, proxy.height)
  assert.ok(proxy.node(operator)!.opNonce > oldNonce + 2)
  assert.throws(() => proxy.execute(stranger, [signedPayout(proxy, vault, oldNonce)]), failsWith('BadNonce'))

  proxy.execute(stranger, [signedPayout(proxy, vault)])
  assert.throws(() => proxy.execute(operator, [register()], bond), failsWith('AlreadyRegistered'))
  leave(proxy)
  proxy.execute(operator, [coldOp(proxy, 'claim')])
  // With one it never does: not with the old cold key, and not with a thief's own.
  assert.throws(() => proxy.execute(operator, [register()], bond), failsWith('AddressRetired'))
  assert.throws(() => proxy.execute(thief, [register(otherColdKey)], bond), failsWith('AddressRetired'))
  assert.equal(proxy.node(operator), undefined)
  noViolations(proxy)
})

test('hops-cli payout reads the nonce first: a stolen cold key\'s set_payout between the reads shows, and a claim signed at the nonce it read cannot pay the thief', async () => {
  const proxy = startMock()
  nodeOn(proxy).bond = 1_000n
  proxy.execute(stranger, [signedPayout(proxy, vault)])
  leave(proxy)
  const thiefVault = address(68)
  // The thief holds the cold key too, and its set_payout lands after the first read of the chain, whichever that is.
  let reads = 0
  const landsAfterTheFirstRead = <T>(read: () => Promise<T>) => async () => {
    const answer = await read()
    if (reads++ === 0) proxy.execute(stranger, [signedPayout(proxy, thiefVault)])
    return answer
  }
  const order: string[] = []
  const reading = await readPayout({
    nodeKeys: () => { order.push('node_keys'); return landsAfterTheFirstRead(() => proxy.chain.nodeKeys(operator))() },
    nodePayout: () => { order.push('node_payout'); return landsAfterTheFirstRead(() => proxy.chain.nodePayout(operator))() },
  }, operator)
  assert.deepEqual(order, ['node_keys', 'node_payout'])
  // The operator sees the thief's payout, not its own, so it knows.
  assert.equal(reading.payout, thiefVault)
  // And the claim it signs at the nonce it read is refused, since the thief's set_payout used that nonce: nothing goes to the thief by this signature.
  assert.throws(() => proxy.execute(operator, [coldOp(proxy, 'claim', reading.opNonce)]), failsWith('BadNonce'))
  assert.equal(proxy.balance(thiefVault, 'rune'), 0n)
  // Its answer: set_payout and claim at consecutive nonces, in one transaction.
  const now = proxy.node(operator)!.opNonce
  proxy.execute(operator, [signedPayout(proxy, vault, now), coldOp(proxy, 'claim', now + 1)])
  assert.deepEqual([proxy.balance(vault, 'rune'), proxy.balance(thiefVault, 'rune')], [1_000n, 0n])
  noViolations(proxy)
})

test('a transaction with set_payout and a claim that fails changes nothing: the nonce, the payout and the record stay', async () => {
  const proxy = startMock()
  nodeOn(proxy).bond = 1_000n
  const nonce = proxy.node(operator)!.opNonce
  // Not unbonded yet: the claim refuses, and the set_payout before it in the same transaction is undone.
  assert.throws(() => proxy.execute(operator, [signedPayout(proxy, vault, nonce), coldOp(proxy, 'claim', nonce + 1)]), failsWith('InvalidNodeState'))
  assert.equal(proxy.node(operator)!.opNonce, nonce)
  assert.equal(await proxy.chain.nodePayout(operator), undefined)
  // A dry run leaves nothing either.
  await proxy.submitterFor(stranger).simulate!([signedPayout(proxy, vault, nonce)])
  assert.equal(proxy.node(operator)!.opNonce, nonce)
  assert.equal(await proxy.chain.nodePayout(operator), undefined)
  // A payout that stopped receiving fails the final claim, and the keys stay so it can be changed.
  proxy.execute(stranger, [signedPayout(proxy, vault, nonce)])
  leave(proxy)
  proxy.refusePayments(vault)
  assert.throws(() => proxy.execute(operator, [coldOp(proxy, 'claim')]), failsWith('PaymentRefused'))
  assert.ok(proxy.node(operator), 'the record stays')
  assert.ok(proxy.node(operator)!.claimableHeight !== undefined, 'and stays unbonding')
  noViolations(proxy)
})

test('update refuses outside Active, so a stolen cold key cannot be rotated out after an unbond; set_payout works in any status until the final claim', async () => {
  const proxy = startMock()
  nodeOn(proxy)
  proxy.execute(operator, [coldOp(proxy, 'unbond')])
  const message = updateNodeMessage(proxy.deployment, operator, coldKey, { endpoint: 'https://new.example/private-api' }, proxy.node(operator)!.opNonce, proxy.height + 300)
  assert.throws(() => proxy.execute(operator, [message]), failsWith('InvalidNodeState'))
  assert.throws(() => proxy.execute(operator, [coldOp(proxy, 'unbond')]), failsWith('InvalidNodeState'))
  assert.throws(() => proxy.execute(operator, [coldOp(proxy, 'claim')]), failsWith('StillUnbonding'))
  proxy.execute(stranger, [signedPayout(proxy, vault)])
  assert.equal(await proxy.chain.nodePayout(operator), vault)
  noViolations(proxy)
})

test('what an operator hears: the read and the claim say what is held and the one way on; a chain that says PayoutNotSet is named', async () => {
  const proxy = startMock()
  nodeOn(proxy)
  const read = await readPayout(proxy.chain, operator)
  assert.deepEqual(read, { operator, opNonce: proxy.height })
  const lines = describePayout(read)
  assert.deepEqual(lines.slice(0, 3), [`operator ${operator}`, `op_nonce ${proxy.height}`, 'payout none'])
  assert.match(lines[3], /PayoutNotSet/)
  assert.match(lines[3], /stay held/)
  assert.match(lines[3], /set-payout/)
  await assert.rejects(checkClaimable(proxy.chain, operator), (error: Error) => error.message === payoutNotSetText(operator, true))
  // An address the registry does not know has nothing a cold key can do.
  assert.deepEqual(describePayout(await readPayout(proxy.chain, stranger)).slice(0, 3), [`operator ${stranger}`, 'op_nonce none (no node keys)', 'payout none'])
  await assert.rejects(checkClaimable(proxy.chain, stranger), /no node keys.*without --operator/)
  proxy.execute(stranger, [signedPayout(proxy, vault)])
  await checkClaimable(proxy.chain, operator)
  // What the chain says, in the node's own reading of a refusal (submitter's log on a real chain).
  assert.equal(contractErrorOf('failed to execute message; message index: 0: PayoutNotSet: this node\'s reward credit waits for a payout address set by its operator key'), 'PayoutNotSet')
  assert.equal(contractErrorOf('failed to execute message; message index: 0: AddressRetired: this address has set a payout and cannot register again: register a new address'), 'AddressRetired')
  noViolations(proxy)
})

test('the monitor says a registered node has no payout, once; a set_payout shows; a changed payout is an alert, since only the cold key moves it', async () => {
  const proxy = startMock()
  const lines: string[] = []
  const counted: string[] = []
  const metrics = { count: (name: string) => counted.push(name) } as never
  const monitorOf = () => createHopsMonitor({ chain: proxy.chain, operator, publicKey: () => hotKey.publicKey, metrics, log: line => lines.push(line) })
  // Not registered yet: nothing to say about a payout.
  await monitorOf().refresh()
  assert.deepEqual(lines.filter(line => /payout/.test(line)), [])
  assert.deepEqual(counted.filter(name => name.includes('payout')), [])
  nodeOn(proxy)
  const monitor = monitorOf()
  await monitor.refresh()
  await monitor.refresh()
  assert.equal(lines.filter(line => line.includes('no payout address is set')).length, 1, 'once a run')
  assert.ok(lines.some(line => /hops-cli set-payout/.test(line)))
  proxy.execute(stranger, [signedPayout(proxy, vault)])
  await monitor.refresh()
  assert.equal(lines.filter(line => line.includes('a payout address was set')).length, 1)
  assert.equal(lines.filter(line => line.includes('ALERT')).length, 0)
  await monitor.refresh()
  proxy.execute(stranger, [signedPayout(proxy, address(68))])
  await monitor.refresh()
  await monitor.refresh()
  assert.equal(lines.filter(line => line.startsWith('HOPS node ALERT: the registered payout address changed')).length, 1)
  assert.equal(counted.filter(name => name === 'hops.monitor.payout_changed').length, 1)
  // A status line carries no address: the operator reads it with hops-cli payout.
  for (const line of lines) assert.equal(new RegExp(`${operator}|${vault}|thor1`).test(line), false, line)
  noViolations(proxy)
})

test('a chain that cannot answer node_payout says nothing about the payout, and leaves the node\'s state alone', async () => {
  const proxy = startMock()
  nodeOn(proxy)
  const lines: string[] = []
  const counted: string[] = []
  const chain = { ...proxy.chain, nodePayout: async () => { throw new Error('no answer') } }
  const monitor = createHopsMonitor({ chain, operator, publicKey: () => hotKey.publicKey, metrics: { count: (name: string) => counted.push(name) } as never, log: line => lines.push(line) })
  const snapshot = await monitor.refresh()
  assert.equal(snapshot.node?.operator, operator)
  assert.equal(monitor.nodeGate().open, true)
  assert.deepEqual(lines, [])
  assert.deepEqual(counted.filter(name => name.startsWith('hops.monitor.payout')), ['hops.monitor.payout_failed'])
})

test('the chain reader takes an address or null from node_payout, and nothing else', async () => {
  const reader = (answer: unknown) => createHopsChainReader({ proxy: 'thor1proxy', query: async () => answer, height: async () => 1, balancesAt: async () => new Map(), queryAt: async () => answer })
  assert.equal(await reader(null).nodePayout(operator), undefined)
  assert.equal(await reader(vault).nodePayout(operator), vault)
  // A contract as payout has a 32-byte address.
  assert.equal(await reader(address(70, 32)).nodePayout(operator), address(70, 32))
  for (const answer of [7, {}, '', 'no address', vault.toUpperCase(), [vault]]) await assert.rejects(reader(answer).nodePayout(operator), ChainAnswerError, JSON.stringify(answer))
})

test('a hand-made digest agrees with hops-cli: what the proxy checks is what the tool signs', () => {
  const proxy = startMock()
  nodeOn(proxy)
  const nonce = proxy.node(operator)!.opNonce
  const expiry = proxy.height + 300
  const payload = Buffer.concat([Buffer.from([0, 0, 0, vault.length]), Buffer.from(vault, 'ascii')])
  const signature = toBase64(signHedged(coldKey, nodeOpDigest(proxy.deployment, operator, 'set_payout', payload, nonce, expiry)))
  proxy.execute(stranger, [{ node: { set_payout: { operator, payout: vault, op: { nonce, expiry_height: expiry, signature } } } }])
  assert.equal(proxy.node(operator)!.opNonce, nonce + 1)
})
