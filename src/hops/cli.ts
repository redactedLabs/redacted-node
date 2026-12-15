import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createECDH, randomBytes } from 'node:crypto'

import { ripemd160, sha256 } from '@cosmjs/crypto'
import { toBech32 } from '@cosmjs/encoding'

import { isAccountAddress } from '../v2/node/contract'
import { fromHex32, isHex32, toBase64, toHex } from './primitives/bytes'
import { CE } from './primitives/ce'
import { deploymentId } from './primitives/hash'
import { signHedged, SLH_DSA_SHA2_128S, SLH_DSA_SHA2_192S, slhKeygenFromSeeds, SlhKeyPair, SlhParams } from './primitives/slhdsa'
import { Deployment } from './protocol/deployment'
import { onionV3Address, parseRegistryRelease, RegistryRelease, registryEndpointProblem } from './protocol/endpoints'
import { nodeOpDigest, nodeRegisterDigest, setPayoutPayload } from './protocol/signed'
import { isMimirDelayKey, MAX_MIMIR_DELAY_BLOCKS, MAX_MIMIR_DEPOSIT_CAP, MIMIR_DELAY_FOLLOW_DAO, MIMIR_KEYS, mimirValueValid } from './protocol/messages'
import { PAUSE_NEW_ACCOUNTS_KEY } from './node/chainTypes'
import { createCosmjsHopsChain } from './node/chain'
import { createCosmjsSubmitter } from './node/submitter'
import { linkRelayer, planLink } from './link'
import { checkClaimable, describePayout, readPayout, refusedPayout } from './payout'
import { loadKeyPair } from './signer/keyFile'
import { ChainValues, combine, crossCheck, loadOperatorKey, Part, prepare, readKeySet, sign, TimelockAction, valuesOfPart, withCosign, writeNew } from './cosign/cosign'
import { defaultFreezeDir, Freeze3, parseFreezeRelease } from './cosign/freeze3'
import { parseHopsConfig } from './config'
import { reindexAccount } from './node/reindexAccount'
import { FundingChain } from '../v2/screening/fundingSources'
import { STRICT_DIALECT, useProxyDialect } from '../v2/screening/proxyDialect'
import { readPolicyOverlay, shippedOwnFundsContractPolicy, shippedSelfOnlyContracts, verifyOwnFundsContractPolicyPin } from '../v2/screening/userPriced'

/**
 * `npm run hops-cli -- <command>`: the operator's tool for the Strict node's SLH-DSA keys and registry messages
 * (spec §6.6.8, §8.1). Keys come from fresh OS randomness (3n bytes, never derived); a key file is written once, owner-only.
 * The cold operator key (SLH-DSA-SHA2-192s) belongs on an offline machine: `register` and `mimir-vote` print the message
 * to submit, signed there. Nothing here talks to a network but `link`, which runs on the node's box and talks to its THORNode, and the two
 * reads of the payout (`payout`, `claim-rewards --rpc`).
 *
 *   keygen --kind attest|operator --out <file>         write fresh seeds, print the public key
 *   reindex-account --account <addr> --archive <url>,<url>[,<url>] | --archive <url> --own-archive
 *                                                      CR-6: one account's own-funds history from archive RPCs into the node's own
 *                                                      index: two or more on different hosts must agree, or one that is the operator's
 *                                                      own (run with the node's HOPS_* environment; reindexAccount.ts)
 *   keygen --kind chain --out <file> [--prefix thor]   a secp256k1 account key (the node's relayer account: gas and
 *                                                      sponsorship only), 64 hex characters, owner-only; prints its address
 *   pubkey --kind attest|operator --key <file>         print the public key of a key file
 *   address --key <file> [--prefix thor]               print the address of a chain key file
 *   register --attest-key <f> --operator-key <f> --operator <addr> --endpoint <https url> [--relayers a,b] --chain-id <id> --proxy <addr>
 *            [--release b|c]                         the endpoint as the proxy's registry takes it (protocol/endpoints.ts); release B's by
 *                                                      default, release C's (`--release c`) also takes http for a v3 .onion host
 *   mimir-vote --operator-key <f> --operator <addr> --value <n>|dao|none --nonce <op_nonce> --expiry <height> --chain-id <id> --proxy <addr>
 *              [--key pause_registrations]           E-2's "pause new private accounts" switch by default; the keys and their values:
 *              pause_deposits, strict_screening, pause_registrations, incident_mode 0|1; deposit_cap 0 to 10,000; (errata E-89, release C)
 *              deposit_delay (new deposits) and return_delay (money other addresses pay onto a Spending or pay-in account), the entry wait
 *              of new money in blocks, 0 to 14,400 (0 at once, 7200 about 12 h), or dao (the DAO's window again). A value in force replaces
 *              the DAO's window in either direction; incident mode stays on top; own money never waits. A value applies once two thirds
 *              of the active nodes, and at least 3, vote it; none withdraws this operator's vote and changes nothing in force
 *   update-attest --attest-key <new f> --operator-key <f> --operator <addr> --nonce <op_nonce> --expiry <height> --chain-id <id> --proxy <addr>
 *              rotates the hot key (`node.update`); errata E-30: every root signed under the old key is dead from then on
 *   update-node --operator-key <f> --operator <addr> [--relayers a,b] [--endpoint <https url>] --nonce <op_nonce> --expiry <height> --chain-id <id> --proxy <addr>
 *              [--release b|c] replaces the linked relayer accounts and/or the endpoint (`node.update`, no key change); the endpoint as for register
 *   unbond | claim --operator-key <f> --operator <addr> --nonce <op_nonce> --expiry <height> --chain-id <id> --proxy <addr>
 *              leave: stop serving (the bond is released after the unbonding period), then take the bond back; the claim pays the payout if one is set,
 *              else the chain address (read `payout` first)
 *   set-payout <address> --operator-key <f> --operator <addr> --nonce <op_nonce> --expiry <height> --chain-id <id> --proxy <addr> [--allow-chain-address]
 *              errata E-79: where the reward credit and the bond go, decided by the cold key alone (`node.set_payout`, op_kind 8); once, at setup, after the
 *              registration landed (op_nonce starts at its height); any account may submit it. An address that has set one never registers again
 *   claim-rewards [--operator <addr>] [--rpc <url> --proxy <addr>]
 *              prints `node.claim_rewards`, which carries no signature: without --operator it pays the sender's credit, with it anyone may send it once that
 *              operator has a payout; either way the coins go to the payout. --rpc reads the payout first and refuses where the proxy would answer PayoutNotSet
 *   payout --operator <addr> --proxy <addr> --rpc <url>
 *              reads op_nonce, then the payout after it (src/hops/payout.ts says why in that order); read before a bond claim, sign at the nonce it prints
 *   link --key <relayer chain key> --operator <addr> --proxy <addr> --chain-id <id> --rpc <url> [--relayer <addr>] [--gas-price 0rune] [--dry-run]
 *              on the box: the relayer account's `node.set_operator` (the link's second half, src/hops/link.ts), signed from the key
 *              file and sent through the RPC (http only on this host's loopback); --relayer refuses a key file of another account
 *
 * Governance co-signatures (runbook O-T1; src/hops/cosign): the timelock's co-signers and the guardian sign offline with
 * their operator-kind keys. The message is the JSON a launch template renders (a G template, F0, T01-T04, T06-T08, X01,
 * or a P3/P4 proposal list); the tool checks it against the freeze 3 of the release it is for (`--release b`, the default while
 * release B is in service: v2.13.1; `--release c`: v2.14.1; a message only the other one takes is refused, saying so), recomputes the
 * digest the contract checks, prints it in plain words and signs. `cosign-show` does all of that without a key (for voters).
 *   cosign --key <f> --message <f> --chain-id <id> --height <now> --expiry <height> --out <part.json>
 *          timelock: --timelock <addr> --cosigners <keys|config.json> and --proxy <addr> --nonce <forward_nonce> (forward),
 *                    --item-id <id> (schedule: the id the item gets, scheduled_items + 1; cancel, emergency: the item) and --action <f> (kinds 3, 4)
 *          guardian: --proxy <addr> --guardian-keys <keys|node_guardian.json> --guardian-nonce <n> [--deployment-id <hex>]
 *          [--prepared <the timelock's forward_digest/schedule_digest/item_digest answer>] [--expect-digest <hex>]
 *          [--kind forward|schedule|cancel|cancel_by_cosigners|emergency_execute|guardian] [--release b|c (default b)]
 *          [--freeze <that release's freeze 3 dir; default the copy in src/hops/cosign/freeze3-v2.13.1 (b) or freeze3-v2.14.1 (c)>]
 *   cosign-show   the same without --key and --out
 *   cosign-combine --parts <a.json,b.json,...> --message <f> --height <now> (--cosigners | --guardian-keys) [--threshold k]
 *          [--proxy <addr>] [--action <f>] [--release b|c] [--freeze <dir>] --out <cosign.json> [--message-out <the message with the co-signature>]
 */
const paramsOf = (kind: string | undefined): SlhParams => {
  if (kind === 'attest') return SLH_DSA_SHA2_128S
  if (kind === 'operator') return SLH_DSA_SHA2_192S
  throw new Error('--kind must be attest (SLH-DSA-SHA2-128s), operator (SLH-DSA-SHA2-192s) or chain (secp256k1)')
}

/**
 * A chain account's address from its secp256k1 private key (Cosmos: bech32 of RIPEMD-160(SHA-256(compressed public key))).
 * Refuses a value that is no private key of the curve (zero, or not below its order).
 */
export const chainAddressOf = (privateKey: Uint8Array, prefix = 'thor'): string => {
  const ecdh = createECDH('secp256k1')
  ecdh.setPrivateKey(Buffer.from(privateKey))
  return toBech32(prefix, ripemd160(sha256(ecdh.getPublicKey(undefined, 'compressed'))))
}

/** A chain key file: a regular file only its owner can read, 64 lowercase hex characters and an optional newline (the credential format). */
export const readChainKeyFile = (path: string | undefined): Uint8Array => {
  if (!path) throw new Error('--key is required')
  const stat = lstatSync(path)
  if (!stat.isFile()) throw new Error('The key file must be a regular file, not a symlink')
  if ((stat.mode & 0o077) !== 0) throw new Error('The key file must be readable by its owner only (mode 0400 or 0600)')
  const text = readFileSync(path, 'utf8')
  const value = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('The key file must hold 64 lowercase hex characters')
  return Buffer.from(value, 'hex')
}

const prefixOf = (options: Record<string, string>) => {
  const prefix = options.prefix ?? 'thor'
  if (!/^[a-z]{1,16}$/.test(prefix)) throw new Error('--prefix must be a bech32 prefix (thor)')
  return prefix
}

/** Options without a value. */
const FLAGS = new Set(['--dry-run', '--allow-chain-address', '--own-archive'])

export const parseArgs = (argv: string[]): { command: string; options: Record<string, string>; address?: string } => {
  const [command, ...rest] = argv
  const options: Record<string, string> = {}
  // `set-payout <address>`, the one command with a positional argument: the address it signs for is not one option among many.
  const address = command === 'set-payout' && rest[0] !== undefined && !rest[0].startsWith('--') ? rest.shift() : undefined
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index]
    if (FLAGS.has(name)) { options[name.slice(2)] = 'true'; index -= 1; continue }
    if (!name?.startsWith('--') || rest[index + 1] === undefined) throw new Error(`Invalid argument ${name ?? ''}`)
    options[name.slice(2)] = rest[index + 1]
  }
  return { command: command ?? 'help', options, ...(address !== undefined ? { address } : {}) }
}

const deploymentFrom = (options: Record<string, string>): Deployment => {
  if (!options['chain-id'] || !isAccountAddress(options.proxy, options.proxy?.split('1')[0])) throw new Error('--chain-id and --proxy are required')
  return { deploymentId: options['deployment-id'] && isHex32(options['deployment-id']) ? fromHex32(options['deployment-id']) : deploymentId(options['chain-id'], options.proxy),
    chainId: options['chain-id'], proxy: options.proxy }
}

/** `OperatorAuth` (row 3): `op_payload` is the CE of the message's other fields in declaration order (`Option` as `u8(has) [‖ value]`). */
export const mimirVotePayload = (key: string, value: number | null): Uint8Array => {
  const ce = new CE().str(key)
  if (value === null) ce.u8(0)
  else ce.u8(1).u64(value)
  return ce.finish()
}

/**
 * `op_payload` of `update` (op_kind 1, the proxy's `update_payload`): `opt(b32 attest_vk) ‖ opt(bytes operator_vk) ‖
 * opt(u32(n) ‖ str(relayer)*) ‖ opt(str endpoint) ‖ opt(bytes pop_attest) ‖ opt(bytes pop_operator)`.
 */
export const updatePayload = (f: { attestVk?: Uint8Array; operatorVk?: Uint8Array; relayers?: string[]; endpoint?: string; popAttest?: Uint8Array; popOperator?: Uint8Array }): Uint8Array => {
  const ce = new CE()
  const opt = <T>(value: T | undefined, push: (item: T) => void) => { if (value === undefined) ce.u8(0); else { ce.u8(1); push(value) } }
  opt(f.attestVk, key => ce.b32(key))
  opt(f.operatorVk, key => ce.bytes(key))
  opt(f.relayers, list => { ce.u32(list.length); for (const relayer of list) ce.str(relayer) })
  opt(f.endpoint, endpoint => ce.str(endpoint))
  opt(f.popAttest, pop => ce.bytes(pop))
  opt(f.popOperator, pop => ce.bytes(pop))
  return ce.finish()
}

/**
 * A hot-key rotation (`node { update { attest_vk, pop_attest, op } }`): the new attestation key proves possession over the
 * registration digest with the current operator key, and the cold operator key authorizes the update (`OperatorAuth`, row 3).
 * Errata E-30 (freeze 3 v2.5): another `attest_vk` starts a new key generation, so every root signed under the old key is dead
 * from the update's block on; restart the node with the new key file (`HOPS_ATTEST_KEY_FILE`) right after it lands.
 */
export const updateAttestMessage = (deployment: Deployment, operator: string, attest: SlhKeyPair, operatorKey: SlhKeyPair, nonce: number, expiry: number) => {
  const popAttest = signHedged(attest, nodeRegisterDigest(deployment, operator, attest.publicKey, operatorKey.publicKey))
  const payload = updatePayload({ attestVk: attest.publicKey, popAttest })
  const digest = nodeOpDigest(deployment, operator, 'update', payload, nonce, expiry)
  return { node: { update: {
    attest_vk: toHex(attest.publicKey), operator_vk: null, relayers: null, endpoint: null, pop_attest: toBase64(popAttest), pop_operator: null,
    op: { nonce, expiry_height: expiry, signature: toBase64(signHedged(operatorKey, digest)) },
  } } }
}

/** `node.update` of the linked relayer accounts and/or the endpoint, authorized by the cold operator key (no key changes). */
export const updateNodeMessage = (deployment: Deployment, operator: string, operatorKey: SlhKeyPair, change: { relayers?: string[]; endpoint?: string }, nonce: number, expiry: number) => {
  const payload = updatePayload({ ...(change.relayers ? { relayers: change.relayers } : {}), ...(change.endpoint !== undefined ? { endpoint: change.endpoint } : {}) })
  const digest = nodeOpDigest(deployment, operator, 'update', payload, nonce, expiry)
  return { node: { update: {
    attest_vk: null, operator_vk: null, relayers: change.relayers ?? null, endpoint: change.endpoint ?? null, pop_attest: null, pop_operator: null,
    op: { nonce, expiry_height: expiry, signature: toBase64(signHedged(operatorKey, digest)) },
  } } }
}

/** `node.unbond` / `node.claim` (op_kind 2, 3): their `op_payload` is empty (the messages have no other field; WP-C's relayers.rs). */
export const operatorOnlyMessage = (kind: 'unbond' | 'claim', deployment: Deployment, operator: string, operatorKey: SlhKeyPair, nonce: number, expiry: number) => {
  const digest = nodeOpDigest(deployment, operator, kind, new Uint8Array(0), nonce, expiry)
  return { node: { [kind]: { op: { nonce, expiry_height: expiry, signature: toBase64(signHedged(operatorKey, digest)) } } } }
}

/**
 * `node.set_payout` (op_kind 8, errata E-79), signed by the cold key over `str(payout)`. Any account may submit it, since the digest names the operator. It takes
 * the node's current `op_nonce`, which starts at the registration's height, so it can only be signed once the registration landed: a nonce signed ahead is refused.
 */
export const setPayoutMessage = (deployment: Deployment, operator: string, payout: string, operatorKey: SlhKeyPair, nonce: number, expiry: number) => {
  const digest = nodeOpDigest(deployment, operator, 'set_payout', setPayoutPayload(payout), nonce, expiry)
  return { node: { set_payout: { operator, payout, op: { nonce, expiry_height: expiry, signature: toBase64(signHedged(operatorKey, digest)) } } } }
}

/** `node.claim_rewards` (errata E-79): no signature. `{}` is the sender's credit; with an operator anyone may send it. The coins go to the payout, never to the sender as such. */
export const claimRewardsMessage = (operator?: string) => ({ node: { claim_rewards: operator !== undefined ? { operator } : {} } })

export const registerMessage = (deployment: Deployment, operator: string, attest: SlhKeyPair, operatorKey: SlhKeyPair, endpoint: string, relayers: string[]) => {
  const digest = nodeRegisterDigest(deployment, operator, attest.publicKey, operatorKey.publicKey)
  return { node: { register: {
    attest_vk: toHex(attest.publicKey), operator_vk: toHex(operatorKey.publicKey), relayers, endpoint,
    pop_attest: toBase64(signHedged(attest, digest)), pop_operator: toBase64(signHedged(operatorKey, digest)),
  } } }
}

export const mimirVoteMessage = (deployment: Deployment, operator: string, operatorKey: SlhKeyPair, key: string, value: number | null, nonce: number, expiry: number) => {
  const digest = nodeOpDigest(deployment, operator, 'mimir_vote', mimirVotePayload(key, value), nonce, expiry)
  return { node: { mimir_vote: { key, value, op: { nonce, expiry_height: expiry, signature: toBase64(signHedged(operatorKey, digest)) } } } }
}

/**
 * Why `--endpoint` would be refused, in the words of the registry's rule (protocol/endpoints.ts), or undefined: what the proxy of `release`
 * refuses (`InvalidEndpoint`), never empty here, and a .onion address must be a v3 one whose checksum holds (a typo would register a node
 * no one reaches).
 */
export const endpointRefusal = (endpoint: string | undefined, release: RegistryRelease): string | undefined => {
  if (!endpoint) return '--endpoint must be the node\'s https URL'
  switch (registryEndpointProblem(endpoint, release)) {
    case 'too_long': return '--endpoint is longer than the registry\'s 256 bytes'
    case 'scheme': return '--endpoint must be the node\'s https URL'
    case 'http_on_release_b': return '--endpoint: release B\'s registry takes https only (http only for a v3 .onion host, on release C: --release c)'
    case 'http_not_onion': return '--endpoint must be https; http only for a v3 .onion host'
    case 'onion_host': return '--endpoint: a .onion host must be exactly a v3 address (56 base32 characters, then .onion), with no name under it'
    case 'host': return '--endpoint: the host must be lowercase letters, digits and \'-\', in labels of 1 to 63 between dots'
    case 'port': return '--endpoint: the port must be 1 to 65535, without a leading 0'
    case 'path': return '--endpoint: the path may hold letters, digits and - . _ ~ / only (no query, no fragment)'
    default: break
  }
  const host = new URL(endpoint).hostname
  if (/(^|\.)onion$/.test(host) && !onionV3Address(host)) return '--endpoint names a .onion address that is not a v3 one whose checksum holds'
  return undefined
}

/** The RPC `link` sends through: https, or http on this host's loopback only (the box's own THORNode, 127.0.0.1:27147). */
export const isLinkRpc = (value: string | undefined): value is string =>
  typeof value === 'string' && (/^https:\/\/[\x21-\x7e]+$/.test(value) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/?$/.test(value))

const runLink = async (options: Record<string, string>, out: (line: string) => void): Promise<void> => {
  const prefix = prefixOf(options)
  if (!options['chain-id'] || !/^[A-Za-z0-9._-]{1,64}$/.test(options['chain-id'])) throw new Error('--chain-id is required')
  if (!isLinkRpc(options.rpc)) throw new Error('--rpc must be an https URL or http on this host\'s loopback (http://127.0.0.1:27147)')
  const gasPrice = options['gas-price'] ?? '0rune'
  if (!/^\d+(\.\d+)?[a-z][a-z0-9/]*$/.test(gasPrice)) throw new Error('--gas-price must be an amount and a denom (0rune)')
  const key = readChainKeyFile(options.key)
  try {
    const plan = planLink({ relayer: chainAddressOf(key, prefix), operator: options.operator, proxy: options.proxy, prefix, expectRelayer: options.relayer })
    const chain = await createCosmjsHopsChain({ rpc: options.rpc, proxy: plan.proxy })
    const dryRun = options['dry-run'] === 'true'
    // the signer connects (and checks the chain id) only when something is sent
    let submitter: Awaited<ReturnType<typeof createCosmjsSubmitter>> | undefined
    await linkRelayer(plan, {
      node: operator => chain.node(operator),
      send: async message => {
        submitter ??= await createCosmjsSubmitter({ rpc: options.rpc, proxy: plan.proxy, privateKeyHex: Buffer.from(key).toString('hex'), prefix, gasPrice, chainId: options['chain-id'] })
        if (submitter.address !== plan.relayer) throw new Error('The signer\'s address is not the key file\'s account')
        return submitter.submit([message])
      },
    }, out, { dryRun })
  } finally {
    key.fill(0)
  }
}

/** The address and proxy of a command that reads the payout, or names an operator in one; both on the proxy's network when a proxy is given. */
const operatorOf = (options: Record<string, string>): { operator: string | undefined; prefix: string } => {
  if (options.proxy !== undefined && !isAccountAddress(options.proxy, options.proxy.split('1')[0])) throw new Error('--proxy must be the Strict proxy\'s address')
  const prefix = options.proxy !== undefined ? options.proxy.split('1')[0] : prefixOf(options)
  if (options.operator !== undefined && !isAccountAddress(options.operator, prefix)) throw new Error('--operator must be the operator\'s address')
  return { operator: options.operator, prefix }
}

const runPayout = async (options: Record<string, string>, out: (line: string) => void): Promise<void> => {
  const { operator } = operatorOf(options)
  if (!operator || !options.proxy) throw new Error('--operator and --proxy are required')
  if (!isLinkRpc(options.rpc)) throw new Error('--rpc must be an https URL or http on this host\'s loopback (http://127.0.0.1:27147)')
  for (const line of describePayout(await readPayout(await createCosmjsHopsChain({ rpc: options.rpc, proxy: options.proxy }), operator))) out(line)
}

const runClaimRewards = async (options: Record<string, string>, out: (line: string) => void): Promise<void> => {
  const { operator } = operatorOf(options)
  if (!operator || !options.proxy) throw new Error('--rpc reads an operator\'s payout: --operator and --proxy are required')
  if (!isLinkRpc(options.rpc)) throw new Error('--rpc must be an https URL or http on this host\'s loopback (http://127.0.0.1:27147)')
  await checkClaimable(await createCosmjsHopsChain({ rpc: options.rpc, proxy: options.proxy }), operator)
  out(JSON.stringify(claimRewardsMessage(operator)))
}

const readJson = (path: string | undefined, what: string): any => {
  if (!path) throw new Error(`${what} is required`)
  if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`${what}: ${path} is not a file`)
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (_error) { throw new Error(`${what}: ${path} is not JSON`) }
}
const uintOption = (options: Record<string, string>, name: string): number | undefined => {
  const value = options[name]
  if (value === undefined) return undefined
  if (!/^(0|[1-9]\d{0,15})$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`--${name} must be a whole number`)
  return Number(value)
}
/** A value from a flag or from the key-set file the signer read from the chain; both given must agree. */
const agree = (flag: number | undefined, fromFile: number | undefined, name: string): number | undefined => {
  if (flag !== undefined && fromFile !== undefined && flag !== fromFile) throw new Error(`refused: --${name} ${flag}, but the configuration file says ${fromFile} (stale?)`)
  return flag ?? fromFile
}
const unwrapData = (value: any) => (value && typeof value === 'object' && !Array.isArray(value) && value.data && typeof value.data === 'object' ? value.data : value)

/** The timelock variant of a message, through a P3/P4 proposal list. */
const topKind = (message: any): string | undefined => {
  if (Array.isArray(message) && message.length === 1 && message[0]?.wasm?.execute?.msg) {
    try { return topKind(JSON.parse(Buffer.from(message[0].wasm.execute.msg, 'base64').toString('utf8'))) } catch (_error) { return undefined }
  }
  return message && typeof message === 'object' && !Array.isArray(message) ? Object.keys(message)[0] : undefined
}

/** `--action`: the stored action as shown: a bare action, the timelock's `item {id}` answer, or the schedule message (T01-T04) that made it. */
const actionFrom = (options: Record<string, string>): TimelockAction | undefined => {
  if (options.action === undefined) return undefined
  const json = unwrapData(readJson(options.action, '--action'))
  if (json && json.schedule && json.schedule.action) return json.schedule.action
  if (json && json.action && typeof json.action === 'object' && Object.keys(json).length > 1) return json.action
  return json
}

/** FU-N11: the freeze 3 of the release the proposal is for (`--release b|c`, release B's by default), its shipped copy or `--freeze`. */
const freezeOf = (options: Record<string, string>): Freeze3 => {
  const release = parseFreezeRelease(options.release)
  return new Freeze3(options.freeze ?? defaultFreezeDir(release), release)
}
/** The chain values of a `cosign` / `cosign-show` from the flags (and the key-set file's nonces). */
const cosignInputs = (options: Record<string, string>) => {
  const freeze = freezeOf(options)
  const message = readJson(options.message, '--message')
  const guardian = options['guardian-keys'] !== undefined || (message && typeof message === 'object' && 'guardian' in message)
  const set = readKeySet(guardian ? options['guardian-keys'] : options.cosigners, guardian ? '--guardian-keys' : '--cosigners')
  const action = actionFrom(options)
  // the id a schedule's item gets: the timelock's NEXT_ID, which is `scheduled_items` + 1 (ids start at 1; the config answer's
  // description "the next id is this number" is off by one, hops-timelock query_config)
  const nextId = set.scheduledItems !== undefined ? set.scheduledItems + 1 : undefined
  const values: ChainValues = {
    chainId: options['chain-id'], height: uintOption(options, 'height') as number, expiry: uintOption(options, 'expiry') as number,
    prefix: options.prefix, timelock: options.timelock, proxy: options.proxy,
    nonce: agree(uintOption(options, 'nonce'), set.forwardNonce, 'nonce'),
    itemId: uintOption(options, 'item-id') ?? (topKind(message) === 'schedule' ? nextId : undefined),
    action,
    guardianNonce: agree(uintOption(options, 'guardian-nonce'), set.guardianNonce, 'guardian-nonce'),
    deploymentId: options['deployment-id'],
  }
  const prepared = prepare(message, values, freeze, options.kind)
  if (prepared.kind === 'schedule' && nextId !== undefined && values.itemId !== nextId) {
    throw new Error(`refused: --item-id ${values.itemId}, but the timelock's next item id is ${nextId} (scheduled_items ${set.scheduledItems} + 1; stale?)`)
  }
  const checks = crossCheck(prepared, options.prepared !== undefined ? readJson(options.prepared, '--prepared') : undefined, options['expect-digest'])
  return { freeze, message, set, values, prepared, checks }
}
const printPrepared = (prepared: ReturnType<typeof prepare>, checks: string[], out: (line: string) => void, freeze: Freeze3) => {
  for (const line of prepared.lines) out(line)
  out(`digest ${prepared.digest}`)
  out(`schemas: ${freeze.label}`)
  for (const check of checks) out(`cross-check: ${check}`)
  for (const warning of prepared.warnings) out(`WARNING: ${warning}`)
}

/** Tests: what a command reads instead of the network (`archiveChain`: reindex-account's archive chain, so the CLI path runs whole). */
export type CliDeps = { archiveChain?: FundingChain }

export const run = (argv: string[], out: (line: string) => void = line => process.stdout.write(`${line}\n`), deps: CliDeps = {}): void | Promise<void> => {
  const { command, options, address } = parseArgs(argv)
  switch (command) {
    case 'keygen': {
      if (!options.out) throw new Error('--out is required')
      if (existsSync(options.out)) throw new Error('The key file exists already; a key is never overwritten')
      if (options.kind === 'chain') {
        const prefix = prefixOf(options)
        // A uniform 32-byte value is below the curve's order but for about 2^-128 of them; such a one (or zero) is drawn again.
        for (;;) {
          const key = new Uint8Array(randomBytes(32))
          let address: string
          try { address = chainAddressOf(key, prefix) } catch (_error) { key.fill(0); continue }
          writeFileSync(options.out, `${Buffer.from(key).toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
          key.fill(0)
          out(address)
          return
        }
      }
      const params = paramsOf(options.kind)
      const seeds = new Uint8Array(randomBytes(3 * params.n))
      const keypair = slhKeygenFromSeeds(params, seeds)
      writeFileSync(options.out, `${toHex(seeds)}\n`, { mode: 0o600, flag: 'wx' })
      seeds.fill(0)
      out(toHex(keypair.publicKey))
      return
    }
    case 'pubkey': {
      out(toHex(loadKeyPair(options.key, paramsOf(options.kind)).publicKey))
      return
    }
    case 'address': {
      const key = readChainKeyFile(options.key)
      out(chainAddressOf(key, prefixOf(options)))
      key.fill(0)
      return
    }
    case 'register': {
      const deployment = deploymentFrom(options)
      if (!isAccountAddress(options.operator, deployment.proxy.split('1')[0])) throw new Error('--operator must be the operator\'s address')
      const endpointProblem = endpointRefusal(options.endpoint, parseRegistryRelease(options.release))
      if (endpointProblem) throw new Error(endpointProblem)
      const relayers = (options.relayers ?? '').split(',').map(item => item.trim()).filter(Boolean)
      out(JSON.stringify(registerMessage(deployment, options.operator, loadKeyPair(options['attest-key'], SLH_DSA_SHA2_128S),
        loadKeyPair(options['operator-key'], SLH_DSA_SHA2_192S), options.endpoint, relayers)))
      return
    }
    case 'mimir-vote': {
      const deployment = deploymentFrom(options)
      if (!isAccountAddress(options.operator, deployment.proxy.split('1')[0])) throw new Error('--operator must be the operator\'s address')
      const key = options.key ?? PAUSE_NEW_ACCOUNTS_KEY
      if (!(MIMIR_KEYS as readonly string[]).includes(key)) throw new Error(`--key must be one of ${MIMIR_KEYS.join(', ')}`)
      const delayKey = isMimirDelayKey(key)
      // Errata E-89: `dao` gives a delay key back to the DAO's window (the proxy's reserved value); typed as a number it would read as a wait.
      if (options.value === 'dao' && !delayKey) throw new Error(`--value dao is for deposit_delay and return_delay only; ${key} takes a number or none`)
      if (delayKey && options.value === String(MIMIR_DELAY_FOLLOW_DAO)) throw new Error(`--value dao (not ${MIMIR_DELAY_FOLLOW_DAO}) gives ${key} back to the DAO's window`)
      const value = options.value === 'none' ? null : options.value === 'dao' ? MIMIR_DELAY_FOLLOW_DAO : /^\d+$/.test(options.value ?? '') ? Number(options.value) : NaN
      if (Number.isNaN(value)) throw new Error(delayKey ? '--value must be a number of blocks, dao or none' : '--value must be a number or none')
      // The proxy's bounds (`MimirKey::valid`), so that an offline signature is never spent on a value it refuses.
      if (value !== null && !mimirValueValid(key, value)) {
        throw new Error(delayKey ? `--value of ${key} is a wait in blocks, 0 to ${MAX_MIMIR_DELAY_BLOCKS} (0 at once, 7200 about 12 hours), dao (the DAO's window again) or none`
          : key === 'deposit_cap' ? `--value of deposit_cap is 0 to ${MAX_MIMIR_DEPOSIT_CAP}, or none` : `--value of ${key} is 0 or 1, or none`)
      }
      if (!/^\d+$/.test(options.nonce ?? '') || !/^\d+$/.test(options.expiry ?? '')) throw new Error('--nonce and --expiry are required')
      out(JSON.stringify(mimirVoteMessage(deployment, options.operator, loadKeyPair(options['operator-key'], SLH_DSA_SHA2_192S),
        key, value, Number(options.nonce), Number(options.expiry))))
      return
    }
    case 'update-attest': {
      const deployment = deploymentFrom(options)
      if (!isAccountAddress(options.operator, deployment.proxy.split('1')[0])) throw new Error('--operator must be the operator\'s address')
      if (!/^\d+$/.test(options.nonce ?? '') || !/^\d+$/.test(options.expiry ?? '')) throw new Error('--nonce and --expiry are required')
      out(JSON.stringify(updateAttestMessage(deployment, options.operator, loadKeyPair(options['attest-key'], SLH_DSA_SHA2_128S),
        loadKeyPair(options['operator-key'], SLH_DSA_SHA2_192S), Number(options.nonce), Number(options.expiry))))
      return
    }
    case 'update-node': {
      const deployment = deploymentFrom(options)
      if (!isAccountAddress(options.operator, deployment.proxy.split('1')[0])) throw new Error('--operator must be the operator\'s address')
      if (!/^\d+$/.test(options.nonce ?? '') || !/^\d+$/.test(options.expiry ?? '')) throw new Error('--nonce and --expiry are required')
      const relayers = options.relayers === undefined ? undefined : options.relayers.split(',').map(item => item.trim()).filter(Boolean)
      if (relayers && relayers.some(item => !isAccountAddress(item, deployment.proxy.split('1')[0]))) throw new Error('--relayers must be account addresses')
      const endpointProblem = options.endpoint === undefined ? undefined : endpointRefusal(options.endpoint, parseRegistryRelease(options.release))
      if (endpointProblem) throw new Error(endpointProblem)
      if (!relayers && options.endpoint === undefined) throw new Error('update-node changes --relayers, --endpoint or both')
      out(JSON.stringify(updateNodeMessage(deployment, options.operator, loadKeyPair(options['operator-key'], SLH_DSA_SHA2_192S),
        { ...(relayers ? { relayers } : {}), ...(options.endpoint !== undefined ? { endpoint: options.endpoint } : {}) }, Number(options.nonce), Number(options.expiry))))
      return
    }
    case 'unbond':
    case 'claim': {
      const deployment = deploymentFrom(options)
      if (!isAccountAddress(options.operator, deployment.proxy.split('1')[0])) throw new Error('--operator must be the operator\'s address')
      if (!/^\d+$/.test(options.nonce ?? '') || !/^\d+$/.test(options.expiry ?? '')) throw new Error('--nonce and --expiry are required')
      out(JSON.stringify(operatorOnlyMessage(command, deployment, options.operator, loadKeyPair(options['operator-key'], SLH_DSA_SHA2_192S),
        Number(options.nonce), Number(options.expiry))))
      return
    }
    case 'set-payout': {
      const deployment = deploymentFrom(options)
      const prefix = deployment.proxy.split('1')[0]
      if (!isAccountAddress(options.operator, prefix)) throw new Error('--operator must be the operator\'s address')
      if (!isAccountAddress(address, prefix)) throw new Error('set-payout <address>: the address the rewards and the bond go to')
      const refused = refusedPayout(address, deployment.proxy, prefix)
      if (refused) throw new Error(refused)
      if (address === options.operator && options['allow-chain-address'] !== 'true') {
        throw new Error('This payout is the chain address itself: whoever holds the chain key sweeps it, and the address can never register again. Use an address whose key is not the chain key (--allow-chain-address if you mean it)')
      }
      if (!/^\d+$/.test(options.nonce ?? '') || !/^\d+$/.test(options.expiry ?? '')) throw new Error('--nonce and --expiry are required')
      if (Number(options.nonce) === 0) throw new Error('--nonce 0 cannot land: op_nonce starts at the registration\'s height. Register first, then read it (hops-cli payout, or the node_keys query)')
      out(JSON.stringify(setPayoutMessage(deployment, options.operator, address, loadKeyPair(options['operator-key'], SLH_DSA_SHA2_192S), Number(options.nonce), Number(options.expiry))))
      return
    }
    case 'claim-rewards': {
      if (options.rpc !== undefined) return runClaimRewards(options, out)
      out(JSON.stringify(claimRewardsMessage(operatorOf(options).operator)))
      return
    }
    case 'payout':
      return runPayout(options, out)
    case 'link':
      return runLink(options, out)
    case 'cosign':
    case 'cosign-show': {
      const { freeze, set, prepared, checks } = cosignInputs(options)
      printPrepared(prepared, checks, out, freeze)
      if (command === 'cosign-show') return
      if (!options.out) throw new Error('--out is required')
      const key = loadOperatorKey(options.key, path => loadKeyPair(path, SLH_DSA_SHA2_192S))
      const part = sign(prepared, key, set)
      key.secretKey.fill(0)
      writeNew(options.out, `${JSON.stringify(part, null, 2)}\n`)
      out(`signer: key ${part.signer} of ${set.keys.length} (${part.public_key.slice(0, 16)}…)`)
      out(`wrote ${options.out}: one signature; hops-cli cosign-combine collects ${set.threshold !== undefined ? set.threshold : 'k'} of them into COSIGN`)
      return
    }
    case 'cosign-combine': {
      const freeze = freezeOf(options)
      const parts = (options.parts ?? '').split(',').map(item => item.trim()).filter(Boolean).map(path => readJson(path, '--parts') as Part)
      if (parts.length === 0) throw new Error('--parts <a.json,b.json,...> is required')
      const first = parts[0]
      const guardian = first.kind === 'guardian'
      const set = readKeySet(guardian ? options['guardian-keys'] : options.cosigners, guardian ? '--guardian-keys' : '--cosigners')
      const height = uintOption(options, 'height')
      if (height === undefined) throw new Error('--height (the chain\'s height now) is required')
      const values = valuesOfPart(first, height, { proxy: options.proxy, prefix: options.prefix, action: actionFrom(options) })
      const prepared = prepare(readJson(options.message, '--message'), values, freeze)
      if (prepared.kind !== first.kind) throw new Error(`refused: the parts sign a ${first.kind}, the message is a ${prepared.kind}`)
      const fileThreshold = first.kind === 'emergency_execute' ? set.emergencyThreshold : set.threshold
      const threshold = agree(uintOption(options, 'threshold'), fileThreshold, 'threshold')
      if (threshold === undefined) throw new Error('--threshold is required (or give the configuration file that states it)')
      const cosign = combine(prepared, parts, set, threshold)
      printPrepared(prepared, [], out, freeze)
      if (!options.out) throw new Error('--out is required')
      writeNew(options.out, `${JSON.stringify(cosign)}\n`)
      out(`signers ${cosign.signers.join(', ')} of ${set.keys.length} (threshold ${threshold}), expiry ${cosign.expiry_height}`)
      out(`wrote ${options.out}: the COSIGN value (render-validate.cjs --set COSIGN="$(cat ${options.out})")`)
      if (options['message-out']) {
        writeNew(options['message-out'], `${JSON.stringify(withCosign(prepared, cosign, freeze))}\n`)
        out(`wrote ${options['message-out']}: the message with the co-signature, validated against ${freeze.label}`)
      }
      return
    }
    case 'reindex-account': {
      // CR-6: one account's own-funds history from archive RPCs into this node's own index (reindexAccount.ts). Run with the node's own
      // environment (its HOPS_* settings): the index, the chain, the proxy and the policy are the node's. REVIEW4-node M3: and as the node's
      // own user (the box's `install.sh reindex-account` runs it so, with hops.env and the node's HOPS_STATE_DIR), which reindexAccount
      // checks; the attestation key is the service's credential, never read here.
      const archives = (options.archive ?? '').split(',').map(item => item.trim()).filter(Boolean)
      if (archives.length === 0 || archives.some(item => !/^https?:\/\//.test(item))) {
        throw new Error('--archive <url>,<url>[,<url>] is required (Tendermint RPCs with the transaction index and the account\'s whole history; two or more on different hosts must agree, or one of your own with --own-archive)')
      }
      const config = parseHopsConfig(process.env, { attestKey: false })
      if (!options.account || !new RegExp('^' + config.prefix + '1[02-9ac-hj-np-z]{38,90}$').test(options.account)) throw new Error('--account <the Spending account\'s address> is required')
      if (!config.ownFundsIndex) throw new Error('This node keeps no own-funds index (HOPS_OWN_FUNDS_INDEX off): nothing would continue from the checkpoint')
      verifyOwnFundsContractPolicyPin()
      const policy = shippedOwnFundsContractPolicy(config.prefix)
      const selfOnly = config.ownFundsPolicyOverlay ? shippedSelfOnlyContracts(config.prefix).tightened(readPolicyOverlay(config.ownFundsPolicyOverlay, { prefix: config.prefix })) : policy.selfOnly
      const account = options.account
      // FU-N3: the Strict proxy's names (proxyDialect.ts), as the node process selects them at start (service.ts). This is a process of its own,
      // whose default is the K contract's: read so, a Strict account's consented funding (`wasm-hops_spend` `fund`) was foreign in the checkpoint.
      useProxyDialect(STRICT_DIALECT)
      return reindexAccount({ account, archives, ownArchive: options['own-archive'] === 'true', stateDir: config.stateDir, chainId: config.chainId, proxy: config.proxy, prefix: config.prefix,
        userPriced: policy.userPriced, selfOnly, log: out, ...(deps.archiveChain ? { chain: deps.archiveChain } : {}) }).then(done => {
        out('indexed ' + account + ' to height ' + done.height + ' in ' + done.rounds + ' reading' + (done.rounds === 1 ? '' : 's') +
          ': the node continues from it at the account\'s next reading (no restart)')
      })
    }
    default:
      out('commands: keygen, pubkey, address, register, mimir-vote, update-attest, update-node, unbond, claim, set-payout, claim-rewards, payout, link, cosign, cosign-show, cosign-combine, reindex-account (see src/hops/cli.ts)')
  }
}

if (require.main === module) {
  const fail = (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'error'}\n`)
    process.exitCode = 1
  }
  try {
    Promise.resolve(run(process.argv.slice(2))).catch(fail)
  } catch (error) {
    fail(error)
  }
}
