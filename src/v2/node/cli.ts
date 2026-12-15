import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { Random, stringToPath } from '@cosmjs/crypto'
import { fromHex, toBase64, toHex, toUtf8 } from '@cosmjs/encoding'
import { DirectSecp256k1HdWallet, DirectSecp256k1Wallet, EncodeObject, OfflineDirectSigner } from '@cosmjs/proto-signing'
import { calculateFee, GasPrice } from '@cosmjs/stargate'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { closeSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs'

import { allowLoopbackHttp, parseProducerUrl } from '../endpoints'
import { IndexInfo, indexInfo, IndexOff, lightOwnFundsRpc, parseIndexMode } from '../indexMode'
import { statusNetwork } from '../relayer'
import { attestationPublicKey, parseAttestationPrivateKey, parseAttestationPublicKey } from './attestation'
import { createNodeChainReader, NodeChainReader } from './chain'
import {
  bondNodeMsg, claimNodeBondMsg, claimNodeRewardsMsg, heartbeatMsg, isAccountAddress, isUnknownQuery, isValidNodeEndpoint,
  NodeCoin, NodeExecuteMsg, NodeRecord, NodeRegistry, NodeRewards, parseNodeRegistry, parseNodeRewards, parseUint128,
  rebondNodeMsg, registerNodeMsg, setOperatorMsg, signerLinked, unbondNodeMsg, updateNodeMsg, validateNodeRelayers,
  closeDelegationMsg, minimumSelfBond, openDelegationMsg, isMimirKey, mimirTallyMsg, mimirVoteMsg, claimUndelegatedMsg,
  evictNodeMsg, knownIdleEvictionBlocks, MIMIR_KEYS, validMimirValue, MAX_NODE_QUERY_LIMIT, isRejectReason, rejectPendingDepositMsg,
  MAX_REJECT_REASON_BYTES, churnMoveOf, ChurnMove, ChurnStatus,
} from './contract'
import { DEFAULT_ACTIVITY_ALERT_BLOCKS, DEFAULT_HEARTBEAT_BLOCKS, heartbeatPlan, MAX_HEARTBEAT_BLOCKS } from './heartbeat'

/**
 * `redacted-node`: the node operator's tool (launch kit R1).
 *
 *   status        registry, node record (active or standby), signer links, activity, churn, admission
 *   keygen        new key file (0600): an attestation key or a signer key; prints its public key
 *   pubkey        public key of an attestation key file
 *   address       chain address of key files (signers, operator)
 *   register      bond and register the node (operator key)
 *   link          set_operator from each signer key (consent to submit for the operator)
 *   unlink        set_operator null from each signer key
 *   update        rotate the attestation key, replace relayers or endpoint (operator)
 *   rotate-attestation-key   keygen + update in one step (operator)
 *   bond          top up the bond in the node's own bond currency (operator)
 *   rebond        move the bond to a new bond currency (k-network contracts)
 *   heartbeat     liveness signal (operator or a linked signer)
 *   unbond        stop relaying; the bond becomes claimable after unbonding
 *   claim         withdraw a released bond or the bond after unbonding/removal
 *   claim-rewards the operator's node rewards (fee share, stipend; k-network contracts)
 *   open-delegation / close-delegation   accept delegations at a commission (k-network, phase B)
 *   mimir-vote / mimir-tally   node mimir: vote on a switch as an active operator; recount (k-network):
 *                 pause_deposits, strict_screening, deposit_cap, pause_registrations, incident_mode
 *
 * Every transaction command prints the exact messages first. `--dry-run`
 * stops there (no key is read for signing, nothing is signed). Otherwise the
 * command simulates, asks for confirmation (or takes `--yes`), signs with the
 * given key and broadcasts. Every signature names REDACTED_CHAIN_ID (`--chain-id`
 * or the runtime's) in explicit signer data, like the relayer's, and is
 * refused (`Chain: ...`) while the RPC's status reports another network,
 * read fresh right before it. Keys are read from files that only their owner
 * can read; they are never printed. The operator key belongs on the
 * operator's own machine, never on the relay host.
 */

export type CliIo = {
  out(line: string): void
  err(line: string): void
  /** Interactive confirmation; undefined when stdin is not a terminal. */
  confirm?: (question: string) => Promise<boolean>
}

/**
 * The signing client the tool needs: simulation, the account data, signing with explicit signer data and
 * broadcasting; its status (the network, read fresh) through cosmjs' own CometBFT client (statusNetwork).
 */
export type CliSigningClient = Pick<SigningCosmWasmClient, 'simulate' | 'getSequence' | 'sign' | 'broadcastTx'>

/** Refusal before any signature (fixed text): the RPC serves another network than REDACTED_CHAIN_ID. */
export const CLI_CHAIN_MISMATCH = 'Chain: the RPC serves another network than REDACTED_CHAIN_ID; nothing was signed'

export type CliDeps = {
  io: CliIo
  /** The tool's environment: REDACTED_RPC_ALLOW_LOOPBACK_HTTP is read from it as the service reads it (then the --runtime file's). */
  env?: NodeJS.ProcessEnv
  connectReader?: (config: { rpc: string; proxyContract: string; prefix: string }) => Promise<NodeChainReader>
  connectSigner?: (rpc: string, signer: OfflineDirectSigner, gasPrice: GasPrice) => Promise<CliSigningClient>
  /** Where `keygen` writes; tests replace it. */
  writeKeyFile?: (path: string, content: string) => void
  randomKey?: () => Uint8Array
}

type Options = {
  command: string
  values: Map<string, string[]>
  flags: Set<string>
}

const FLAGS = new Set(['dry-run', 'json', 'yes', 'help'])
const VALUES = new Set([
  'commission-bps', 'key', 'value', 'id', 'reason',
  'runtime', 'rpc', 'proxy', 'chain-id', 'prefix', 'gas-price', 'gas-multiplier', 'key-file', 'mnemonic-file', 'account',
  'sender', 'operator', 'address', 'bond', 'amount', 'attestation-pubkey', 'attestation-key-file', 'new-key-file',
  'relayers', 'endpoint', 'out', 'signer', 'delegator',
])
const REPEATABLE = new Set(['key-file', 'signer'])

export const parseCliArgs = (argv: string[]): Options => {
  const [command = 'help', ...rest] = argv
  const values = new Map<string, string[]>()
  const flags = new Set<string>()
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`)
    const [name, inline] = token.slice(2).split(/=(.*)/s, 2)
    if (FLAGS.has(name) && inline === undefined) {
      flags.add(name)
      continue
    }
    if (!VALUES.has(name)) throw new Error(`Unknown option --${name}`)
    const value = inline ?? rest[++index]
    if (value === undefined) throw new Error(`--${name} needs a value`)
    if (values.has(name) && !REPEATABLE.has(name)) throw new Error(`--${name} given twice`)
    values.set(name, [...(values.get(name) ?? []), value])
  }
  return { command, values, flags }
}

const one = (options: Options, name: string): string | undefined => options.values.get(name)?.[0]

/** A key file only its owner can read, holding 64 lowercase hex characters. */
export const readKeyFile = (path: string): string => {
  const stat = lstatSync(path)
  if (!stat.isFile()) throw new Error(`${path}: not a regular file`)
  if ((stat.mode & 0o077) !== 0) throw new Error(`${path}: readable by others; use chmod 600`)
  const value = readFileSync(path, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`${path}: expected one key of 64 lowercase hex characters`)
  return value
}

const readMnemonicFile = (path: string): string => {
  const stat = lstatSync(path)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error(`${path}: must be a regular file only its owner can read`)
  const words = readFileSync(path, 'utf8').trim().split(/\s+/)
  if (![12, 15, 18, 21, 24].includes(words.length)) throw new Error(`${path}: expected a BIP-39 mnemonic`)
  return words.join(' ')
}

type Context = {
  rpc?: string
  proxy?: string
  chainId?: string
  prefix: string
  operator?: string
  endpoint?: string
  signers: string[]
  gasPrice: GasPrice
  gasMultiplier: number
  /** runtime.json REDACTED_NODE_HEARTBEAT_BLOCKS, for the status view. */
  heartbeatBlocks?: string
  /**
   * runtime.json REDACTED_NODE_INDEX, REDACTED_PROVIDERS_OWN_FUNDS, REDACTED_SCREENING_TX_SEARCH_RPC, REDACTED_LIGHT_OWN_FUNDS,
   * REDACTED_SCREENING_TX_SEARCH_RPC_OWN and REDACTED_SCREENING_TX_SEARCH_RPC_2: where the node's screening history comes from, for the
   * status view (a light node with a tracing RPC screens shields by their senders, and attests own funds where that RPC is one it can trust
   * for them, its own or two that agree, unless REDACTED_LIGHT_OWN_FUNDS is `false`).
   */
  index: {
    mode: string | undefined; providersOwnFunds: string | undefined; tracingRpc: string | undefined; lightOwnFunds?: string | undefined
    tracingRpcOwn?: string | undefined; tracingRpc2?: string | undefined
  }
}

/** Defaults from a release's runtime.json (public settings only), then flags; `environment` is the tool's own. */
const context = (options: Options, environment: NodeJS.ProcessEnv = {}): Context => {
  let runtime: { env?: Record<string, string>; publicPrefix?: string; expectedRelayerAddress?: string; expectedAdditionalRelayerAddresses?: string[] } = {}
  const runtimePath = one(options, 'runtime')
  if (runtimePath) runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
  const env = runtime.env ?? {}
  const multiplier = Number(one(options, 'gas-multiplier') ?? '1.3')
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 3) throw new Error('Invalid --gas-multiplier')
  const rpc = one(options, 'rpc') ?? env.REDACTED_RPC
  // The same rule as the service: https, or plain http to this host with REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true, read like
  // the service reads it: from the tool's environment, else from the --runtime file's env (local-chain E2E finding:
  // the refusal named the variable, and setting it had no effect).
  const loopback = environment.REDACTED_RPC_ALLOW_LOOPBACK_HTTP !== undefined && environment.REDACTED_RPC_ALLOW_LOOPBACK_HTTP !== ''
    ? environment : env
  if (rpc !== undefined) parseProducerUrl(rpc, 'REDACTED_RPC', { allowLoopbackHttp: allowLoopbackHttp(loopback, 'REDACTED_RPC') })
  return {
    rpc,
    proxy: one(options, 'proxy') ?? env.REDACTED_PROXY,
    chainId: one(options, 'chain-id') ?? env.REDACTED_CHAIN_ID,
    prefix: one(options, 'prefix') ?? env.PREFIX ?? 'thor',
    operator: one(options, 'operator') ?? env.REDACTED_NODE_OPERATOR,
    endpoint: runtime.publicPrefix,
    signers: [runtime.expectedRelayerAddress, ...(runtime.expectedAdditionalRelayerAddresses ?? [])].filter((item): item is string => !!item),
    gasPrice: GasPrice.fromString(one(options, 'gas-price') ?? env.REDACTED_RELAYER_GAS_PRICE ?? '0rune'),
    gasMultiplier: multiplier,
    heartbeatBlocks: env.REDACTED_NODE_HEARTBEAT_BLOCKS,
    index: {
      mode: env.REDACTED_NODE_INDEX, providersOwnFunds: env.REDACTED_PROVIDERS_OWN_FUNDS, tracingRpc: env.REDACTED_SCREENING_TX_SEARCH_RPC,
      lightOwnFunds: env.REDACTED_LIGHT_OWN_FUNDS, tracingRpcOwn: env.REDACTED_SCREENING_TX_SEARCH_RPC_OWN, tracingRpc2: env.REDACTED_SCREENING_TX_SEARCH_RPC_2,
    },
  }
}

type Signer = { address: string; wallet?: OfflineDirectSigner }

/** Signers from --key-file (repeatable) or --mnemonic-file; in a dry run --sender/--signer also name one. */
const signersFrom = async (options: Options, ctx: Context, dryRun: boolean): Promise<Signer[]> => {
  const signers: Signer[] = []
  for (const path of options.values.get('key-file') ?? []) {
    const wallet = await DirectSecp256k1Wallet.fromKey(fromHex(readKeyFile(path)), ctx.prefix)
    signers.push({ address: (await wallet.getAccounts())[0].address, wallet })
  }
  const mnemonic = one(options, 'mnemonic-file')
  if (mnemonic) {
    const account = Number(one(options, 'account') ?? '0')
    if (!Number.isSafeInteger(account) || account < 0 || account > 1_000) throw new Error('Invalid --account')
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(readMnemonicFile(mnemonic), {
      prefix: ctx.prefix, hdPaths: [stringToPath(`m/44'/931'/0'/0/${account}`)],
    })
    signers.push({ address: (await wallet.getAccounts())[0].address, wallet })
  }
  if (dryRun) {
    for (const address of [...(options.values.get('sender') ?? []), ...(options.values.get('signer') ?? [])]) {
      if (!isAccountAddress(address, ctx.prefix)) throw new Error(`Invalid address ${address}`)
      signers.push({ address })
    }
  }
  return signers
}

const requireOne = (signers: Signer[], role: string): Signer => {
  if (signers.length !== 1) throw new Error(`Give exactly one ${role} key (--key-file or --mnemonic-file, or with --dry-run --sender)`)
  return signers[0]
}

/** Base units with an optional denomination: `10000000000` or `10000000000rune` (100 RUNE, the launch bond). */
export const parseAmount = (value: string, defaultDenom: string): NodeCoin => {
  const match = /^(\d{1,39})([A-Za-z][A-Za-z0-9/:._-]{2,127})?$/.exec(value)
  if (!match) throw new Error(`Invalid amount ${value}: use base units, for example 10000000000rune (100 RUNE)`)
  const amount = parseUint128(match[1], 'amount')
  if (amount === 0n) throw new Error('The amount must be positive')
  return { denom: match[2] ?? defaultDenom, amount: amount.toString() }
}

/** A node message, or the admission window's reject vote (a top-level proxy message, D10). */
type Planned = { sender: string; msg: NodeExecuteMsg | ReturnType<typeof rejectPendingDepositMsg>; funds: NodeCoin[] }

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

const describe = (ctx: Context, planned: Planned[]) => ({
  chain_id: ctx.chainId ?? null,
  messages: planned.map(item => ({
    type_url: '/cosmwasm.wasm.v1.MsgExecuteContract',
    sender: item.sender,
    contract: ctx.proxy,
    msg: item.msg,
    funds: item.funds,
  })),
  thornode_cli: planned.map(item => [
    'thornode tx wasm execute', ctx.proxy, shellQuote(JSON.stringify(item.msg)),
    ...(item.funds.length ? [`--amount ${item.funds.map(coin => `${coin.amount}${coin.denom}`).join(',')}`] : []),
    `--from ${item.sender}`, ...(ctx.chainId ? [`--chain-id ${ctx.chainId}`] : []),
  ].join(' ')),
})

export const runNodeCli = async (argv: string[], deps: CliDeps): Promise<number> => {
  const { io } = deps
  let options: Options
  try {
    options = parseCliArgs(argv)
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`)
    return 2
  }
  if (options.command === 'help' || options.flags.has('help')) {
    io.out(USAGE)
    return 0
  }
  try {
    return await run(options, deps)
  } catch (error) {
    io.err(`redacted-node ${options.command}: ${(error as Error).message}`)
    return 1
  }
}

const run = async (options: Options, deps: CliDeps): Promise<number> => {
  const { io } = deps
  const ctx = context(options, deps.env)
  const dryRun = options.flags.has('dry-run')
  const json = options.flags.has('json')
  const print = (value: unknown, text: () => string) => io.out(json ? JSON.stringify(value, null, 2) : text())

  if (options.command === 'keygen') {
    const out = one(options, 'out')
    if (!out) throw new Error('keygen needs --out <path> for the new key file')
    const key = (deps.randomKey ?? (() => Random.getBytes(32)))()
    const hex = toHex(key)
    parseAttestationPrivateKey(hex)
    const writer = deps.writeKeyFile ?? ((path: string, content: string) => {
      const descriptor = openSync(path, 'wx', 0o600)
      try { writeSync(descriptor, content) } finally { closeSync(descriptor) }
    })
    writer(out, `${hex}\n`)
    const publicKey = toBase64(await attestationPublicKey(key))
    const address = (await (await DirectSecp256k1Wallet.fromKey(key, ctx.prefix)).getAccounts())[0].address
    print({ attestation_pubkey: publicKey, address, file: out }, () =>
      `New key written to ${out} (mode 0600).\n` +
      `As the attestation key: attestation_pubkey ${publicKey} (install as the attestation.key credential).\n` +
      `As a signer or operator key: address ${address}.`)
    return 0
  }
  if (options.command === 'address') {
    // The chain address of each key file (signer keys, the operator key).
    const signers = await signersFrom(options, ctx, false)
    if (signers.length === 0) throw new Error('address needs --key-file or --mnemonic-file')
    print(signers.map(signer => signer.address), () => signers.map(signer => signer.address).join('\n'))
    return 0
  }
  if (options.command === 'pubkey') {
    const path = one(options, 'attestation-key-file')
    if (!path) throw new Error('pubkey needs --attestation-key-file <path>')
    const publicKey = toBase64(await attestationPublicKey(parseAttestationPrivateKey(readKeyFile(path))))
    print({ attestation_pubkey: publicKey }, () => `attestation_pubkey: ${publicKey}`)
    return 0
  }

  if (!ctx.proxy || !isAccountAddress(ctx.proxy, ctx.prefix)) throw new Error('Give the proxy contract with --proxy or --runtime')
  const needsChain = !(dryRun && options.command !== 'status' && !ctx.rpc)
  let reader: NodeChainReader | undefined
  if (ctx.rpc && needsChain) {
    reader = await (deps.connectReader ?? createNodeChainReader)({ rpc: ctx.rpc, proxyContract: ctx.proxy, prefix: ctx.prefix })
  }
  if (!reader && options.command === 'status') throw new Error('status needs --rpc or --runtime')
  // One registry read: the parsed fields, plus the raw answer for fields of
  // later contract versions (admission, legacy bond).
  const registryRaw = reader ? await reader.query({ node_registry: {} }) as Record<string, unknown> : undefined
  const registry = registryRaw ? parseNodeRegistry(registryRaw) : undefined

  /**
   * The idle-eviction window, which no query names: known only for the
   * reviewed k-network build (by the running code's checksum); undefined
   * otherwise, and then the contract's own check decides.
   */
  const idleEvictionBlocks = async (): Promise<number | undefined> =>
    knownIdleEvictionBlocks(await reader!.codeChecksum().catch(() => undefined))

  /** k-network node rewards of `address`; undefined on a contract without them. */
  const rewardsOf = async (address: string): Promise<NodeRewards | undefined> => {
    try {
      return parseNodeRewards(await reader!.query({ node_rewards: { address } }))
    } catch (error) {
      if (isUnknownQuery(error)) return undefined
      throw error
    }
  }

  if (options.command === 'status') {
    const configured = Number(ctx.heartbeatBlocks ?? DEFAULT_HEARTBEAT_BLOCKS)
    const heartbeatBlocks = Number.isSafeInteger(configured) && configured > 0 && configured <= MAX_HEARTBEAT_BLOCKS ? configured : DEFAULT_HEARTBEAT_BLOCKS
    const address = one(options, 'address') ?? ctx.operator ?? (await signersFrom(options, ctx, true))[0]?.address
    const height = await reader!.height()
    const node = address ? await reader!.node(address) : undefined
    const rewards = node ? await rewardsOf(node.operator) : undefined
    const mimir = await reader!.mimir()
    const depositStatus = await reader!.depositStatus()
    // D10: the admission window (queue length, next release, delay, incident mode, pause).
    const admission = reader!.admissionConfig ? await reader!.admissionConfig() : undefined
    let localKey: string | undefined
    const keyFile = one(options, 'attestation-key-file')
    if (keyFile) localKey = toBase64(await attestationPublicKey(parseAttestationPrivateKey(readKeyFile(keyFile))))
    const signers = [...new Set([...(options.values.get('signer') ?? []), ...ctx.signers])]
    // The contract's windows, not the release's: its emergency-exit window bounds the heartbeat
    // interval, its reward epoch (k-network) asks for one heartbeat per epoch.
    const epochBlocks = reader!.rewardEpochBlocks ? await reader!.rewardEpochBlocks() : undefined
    // D16: the churn's schedule and ready window (a build without churn answers none), and, for a node that is in the rotation, the latest
    // churn's event (one block's results: it names this node's last move and its reason; a block that cannot be read costs that and nothing else).
    const churn = reader!.churnStatus ? await reader!.churnStatus() : undefined
    const inRotation = node !== undefined && (node.active || node.standby)
    const lastMove = inRotation && churn && reader!.churnEvent
      ? await reader!.churnEvent(churn.last_churn_height).then(event => (event ? churnMoveOf(event, node!.operator) : undefined), () => undefined)
      : undefined
    const plan = node ? heartbeatPlan({
      height, lastActiveHeight: node.last_active_height, heartbeatBlocks, emergencyExitBlocks: registry!.params.emergency_exit_blocks,
      ...(churn ? { readyWindowBlocks: churn.params.ready_window_blocks, nextChurnHeight: churn.next_churn_height } : {}),
      epochBlocks: epochBlocks ?? 0, active: node.active,
    }) : undefined
    const dueBlocks = plan?.dueBlocks ?? heartbeatPlan({
      height, lastActiveHeight: height, heartbeatBlocks, emergencyExitBlocks: registry!.params.emergency_exit_blocks,
      ...(churn ? { readyWindowBlocks: churn.params.ready_window_blocks } : {}), active: false,
    }).dueBlocks
    const idleBlocks = node && registryRaw && 'admission' in registryRaw ? await idleEvictionBlocks() : undefined
    // Where this node's screening history comes from, and what it leaves out in that mode (the release's runtime.json says; indexMode.ts).
    const indexMode = parseIndexMode({ REDACTED_NODE_INDEX: ctx.index.mode })
    // A light node's own funds: on a tracing RPC it can trust for them (its own, or two that agree), unless REDACTED_LIGHT_OWN_FUNDS=false.
    const ownFundsRpc = indexMode === 'none' && ctx.index.lightOwnFunds !== 'false'
      ? lightOwnFundsRpc({ rpc: ctx.index.tracingRpc, own: ctx.index.tracingRpcOwn, second: ctx.index.tracingRpc2 }) : undefined
    const index = indexInfo({
      mode: indexMode, ownFunds: indexMode === 'own' || (indexMode === 'providers' && ctx.index.providersOwnFunds === 'true') ||
        (indexMode === 'none' && !!ctx.index.tracingRpc && ownFundsRpc !== undefined),
      ...(indexMode === 'none' && ctx.index.tracingRpc ? { shields: 'senders' as const } : {}),
      ...(ownFundsRpc ? { ownFundsRpc } : {}),
    })
    const status = {
      height,
      index,
      registry: {
        bond: registry!.params.bond, unbonding_blocks: registry!.params.unbonding_blocks,
        emergency_exit_blocks: registry!.params.emergency_exit_blocks, pending_bond_update: registry!.pending_bond_update,
        last_activity_height: registry!.last_activity_height, emergency_exit_height: registry!.emergency_exit_height,
        emergency_exit_open: registry!.emergency_exit_open,
        ...(registryRaw && 'admission' in registryRaw ? { admission: registryRaw.admission } : {}),
        ...(registryRaw && 'legacy_bond' in registryRaw ? { legacy_bond: registryRaw.legacy_bond } : {}),
        ...(registryRaw && 'delegation_enabled' in registryRaw
          ? { delegation_enabled: registryRaw.delegation_enabled, delegated: registryRaw.delegated } : {}),
      },
      node: node ?? null,
      activity_lag_blocks: node ? height - node.last_active_height : null,
      heartbeat_due: plan ? plan.due : null,
      windows: {
        heartbeat_blocks: dueBlocks, emergency_exit_blocks: registry!.params.emergency_exit_blocks,
        reward_epoch_blocks: epochBlocks ?? null, idle_eviction_blocks: idleBlocks ?? null,
        // D16: the churn's ready window (a build without churn names none): a heartbeat is due at most half of it after the last activity.
        ...(churn ? { ready_window_blocks: churn.params.ready_window_blocks } : {}),
      },
      // D16: where the node stands in the rotation of the active set, for a node that is active or on standby on a build with churn.
      ...(inRotation && churn ? { churn: churnView(node!, churn, height, lastMove) } : {}),
      // k-network: anyone may evict a node idle this long (no slash, but it stops serving).
      // Null when the window is unknown (a build other than the reviewed one): the chain decides.
      evictable_from_height: node && idleBlocks !== undefined ? node.last_active_height + idleBlocks : null,
      signers: node ? signers.map(signer => ({ address: signer, linked: signerLinked(node, signer) })) : [],
      ...(localKey !== undefined ? { attestation_key_matches: node?.attestation_pubkey === localKey } : {}),
      ...(rewards ? { rewards: { claimable: rewards.claimable, presence: rewards.presence } } : {}),
      ...(mimir ? { mimir } : {}),
      ...(depositStatus ? { deposit_status: depositStatus } : {}),
      ...(admission ? { admission } : {}),
    }
    print(status, () => renderStatus(status, address, node, registry!))
    // Active, or (D16) on standby: both are a node in good order. Anything else (no record, below the minimum, unbonding, removed) is 3.
    return node && (node.active || node.standby) ? 0 : 3
  }

  const signers = await signersFrom(options, ctx, dryRun)
  const planned: Planned[] = []
  const operatorAddress = () => ctx.operator
  const bondDenom = registry?.params.bond.denom ?? 'rune'
  const pubkeyFromOptions = async (): Promise<string | undefined> => {
    const direct = one(options, 'attestation-pubkey')
    const file = one(options, 'attestation-key-file')
    if (direct && file) throw new Error('Give --attestation-pubkey or --attestation-key-file, not both')
    if (direct) { parseAttestationPublicKey(direct); return direct }
    if (file) return toBase64(await attestationPublicKey(parseAttestationPrivateKey(readKeyFile(file))))
    return undefined
  }
  const relayersFromOptions = (operator: string): string[] | undefined => {
    const raw = one(options, 'relayers')
    if (raw === undefined) return undefined
    return validateNodeRelayers(raw.split(',').map(item => item.trim()).filter(Boolean), operator, ctx.prefix)
  }
  const endpointFromOptions = (): string | undefined => {
    const endpoint = one(options, 'endpoint')
    if (endpoint !== undefined && !isValidNodeEndpoint(endpoint)) throw new Error(ENDPOINT_RULE)
    return endpoint
  }
  const ownNode = async (address: string): Promise<NodeRecord | undefined> => (reader ? reader.node(address) : undefined)
  /**
   * D2: a relayer address serves one node record at a time (active, unbonding
   * or removed; a removed record keeps its list until it is claimed). Every
   * record is read (`nodes`, 50 a page) and an address another record lists
   * is refused before anything is signed. Without a chain (an offline dry
   * run) the contract's own check decides.
   */
  const assertRelayersFree = async (relayers: string[], operator: string | null) => {
    if (!reader || relayers.length === 0) return
    const wanted = new Set(relayers)
    let startAfter: string | undefined
    for (let page = 0; page < MAX_NODE_PAGES; page++) {
      const records = await reader.nodes(startAfter, MAX_NODE_QUERY_LIMIT)
      for (const record of records) {
        if (record.operator === operator) continue
        const taken = record.relayers.find(relayer => wanted.has(relayer.address))
        if (taken) {
          throw new Error(`A relayer address serves one node: ${taken.address} is listed by the node of ${record.operator} ` +
            '(that operator drops it with update, or its record is claimed first)')
        }
      }
      if (records.length < MAX_NODE_QUERY_LIMIT) return
      startAfter = records[records.length - 1].operator
    }
    throw new Error('Too many node records to check the relayer addresses; the contract checks them when the transaction is simulated')
  }

  switch (options.command) {
    case 'register': {
      const operator = requireOne(signers, 'operator')
      if (ctx.operator && ctx.operator !== operator.address) throw new Error('The key is not the configured operator (REDACTED_NODE_OPERATOR / --operator)')
      const attestationPubkey = await pubkeyFromOptions()
      if (!attestationPubkey) throw new Error('register needs --attestation-pubkey or --attestation-key-file')
      const relayers = relayersFromOptions(operator.address) ?? ctx.signers.filter(signer => signer !== operator.address)
      const endpoint = endpointFromOptions() ?? ctx.endpoint ?? ''
      if (!isValidNodeEndpoint(endpoint)) throw new Error(`${ENDPOINT_RULE} (runtime.json publicPrefix)`)
      await assertRelayersFree(relayers, operator.address)
      const bond = parseAmount(one(options, 'bond') ?? registry?.params.bond.amount ?? '', bondDenom)
      if (registry) {
        if (bond.denom !== registry.params.bond.denom) throw new Error(`The bond must be in ${registry.params.bond.denom}`)
        // k-network delegation (phase B): with the DAO's switch on, the own bond
        // may start at 10% of the minimum; the node is active once delegations
        // complete it.
        const minimum = BigInt(registry.params.bond.amount)
        const required = registryRaw!.delegation_enabled === true ? minimumSelfBond(minimum) : minimum
        if (BigInt(bond.amount) < required) throw new Error(`The bond is below the minimum ${required}${registry.params.bond.denom}`)
        if (BigInt(bond.amount) < minimum) {
          io.err(`note: ${bond.amount} is below the minimum bond ${minimum}; the node becomes active once delegations complete it`)
        }
        const existing = await ownNode(operator.address)
        if (existing && existing.operator === operator.address) throw new Error('This operator already has a node record')
        await assertInvited(reader!, registryRaw!, operator.address)
      }
      planned.push({ sender: operator.address, msg: registerNodeMsg({ attestationPubkey, relayers, endpoint, operator: operator.address, prefix: ctx.prefix }), funds: [bond] })
      break
    }
    case 'link':
    case 'unlink': {
      const target = options.command === 'link' ? (one(options, 'operator') ?? operatorAddress()) : null
      if (options.command === 'link' && !target) throw new Error('link needs --operator (or REDACTED_NODE_OPERATOR in --runtime)')
      if (signers.length === 0) throw new Error(`${options.command} needs one --key-file per signer`)
      const node = target ? await ownNode(target) : undefined
      // A consent to an operator whose node can never list this address (another record lists it) has no effect.
      if (target) await assertRelayersFree(signers.map(signer => signer.address), target)
      for (const signer of signers) {
        if (signer.address === target) throw new Error('The operator submits for its own node; it is never linked to itself')
        if (reader) {
          const own = await reader.node(signer.address)
          if (own && own.operator === signer.address) throw new Error(`${signer.address} has its own node record and cannot be linked`)
        }
        if (node && !node.relayers.some(relayer => relayer.address === signer.address)) {
          io.err(`note: the operator's node does not list ${signer.address} yet; add it with update --relayers, or the link has no effect`)
        }
        planned.push({ sender: signer.address, msg: setOperatorMsg(target ?? null, ctx.prefix), funds: [] })
      }
      break
    }
    case 'update':
    case 'rotate-attestation-key': {
      const operator = requireOne(signers, 'operator')
      let attestationPubkey = await pubkeyFromOptions()
      if (options.command === 'rotate-attestation-key') {
        const out = one(options, 'new-key-file')
        if (!out) throw new Error('rotate-attestation-key needs --new-key-file <path> for the new key')
        if (attestationPubkey) throw new Error('rotate-attestation-key makes the new key itself')
        const key = (deps.randomKey ?? (() => Random.getBytes(32)))()
        if (!dryRun) {
          const writer = deps.writeKeyFile ?? ((path: string, content: string) => {
            const descriptor = openSync(path, 'wx', 0o600)
            try { writeSync(descriptor, content) } finally { closeSync(descriptor) }
          })
          writer(out, `${toHex(key)}\n`)
        }
        attestationPubkey = toBase64(await attestationPublicKey(key))
        io.err(`new attestation key${dryRun ? ' (dry run: not written)' : ` written to ${out}`}; public key ${attestationPubkey}`)
      }
      const relayers = relayersFromOptions(operator.address)
      if (relayers) await assertRelayersFree(relayers, operator.address)
      planned.push({ sender: operator.address, msg: updateNodeMsg({
        attestationPubkey, relayers, endpoint: endpointFromOptions(),
        operator: operator.address, prefix: ctx.prefix,
      }), funds: [] })
      break
    }
    case 'bond': {
      const operator = requireOne(signers, 'operator')
      const node = await ownNode(operator.address)
      // k-network: a top-up is in the node's own bond currency.
      const denom = node?.bond.denom ?? bondDenom
      const amount = parseAmount(one(options, 'amount') ?? '', denom)
      if (amount.denom !== denom) throw new Error(`Top up in the node's bond currency ${denom}`)
      planned.push({ sender: operator.address, msg: bondNodeMsg(), funds: [amount] })
      break
    }
    case 'rebond': {
      const operator = requireOne(signers, 'operator')
      if (registryRaw && !('legacy_bond' in registryRaw)) throw new Error('This contract has no bond-currency switch (rebond needs a k-network contract)')
      const amount = parseAmount(one(options, 'amount') ?? registry?.params.bond.amount ?? '', bondDenom)
      planned.push({ sender: operator.address, msg: rebondNodeMsg(), funds: [amount] })
      break
    }
    case 'heartbeat': {
      const signer = requireOne(signers, 'operator or linked signer')
      planned.push({ sender: signer.address, msg: heartbeatMsg(), funds: [] })
      break
    }
    case 'unbond':
      planned.push({ sender: requireOne(signers, 'operator').address, msg: unbondNodeMsg(), funds: [] })
      break
    case 'claim':
      planned.push({ sender: requireOne(signers, 'operator').address, msg: claimNodeBondMsg(), funds: [] })
      break
    case 'open-delegation':
    case 'close-delegation': {
      const operator = requireOne(signers, 'operator')
      if (registryRaw && !('delegation_enabled' in registryRaw)) throw new Error('This contract has no delegation (it arrives with the k-network contract)')
      if (options.command === 'open-delegation') {
        if (registryRaw && registryRaw.delegation_enabled !== true) throw new Error('Delegation is switched off by the DAO')
        const raw = one(options, 'commission-bps')
        if (raw === undefined || !/^\d{1,4}$/.test(raw)) throw new Error('open-delegation needs --commission-bps (0 to 2,000)')
        planned.push({ sender: operator.address, msg: openDelegationMsg(Number(raw)), funds: [] })
      } else {
        planned.push({ sender: operator.address, msg: closeDelegationMsg(), funds: [] })
      }
      break
    }
    case 'mimir-vote':
    case 'mimir-tally': {
      const signer = requireOne(signers, options.command === 'mimir-vote' ? 'operator' : 'sender')
      if (reader && (await reader.mimir()) === undefined) throw new Error('This contract has no node mimir (it arrives with the k-network contract)')
      const key = one(options, 'key')
      if (!isMimirKey(key)) throw new Error(`--key must be one of ${MIMIR_KEYS.join(', ')}`)
      if (options.command === 'mimir-tally') {
        planned.push({ sender: signer.address, msg: mimirTallyMsg(key), funds: [] })
        break
      }
      const raw = one(options, 'value')
      if (raw === undefined || (raw !== 'none' && !/^\d{1,5}$/.test(raw))) {
        throw new Error('mimir-vote needs --value (0 or 1 for switches, 0 to 10,000 for deposit_cap, or none to withdraw the vote)')
      }
      if (raw !== 'none' && !validMimirValue(key, Number(raw))) {
        throw new Error(`Invalid mimir vote: ${key} takes ${key === 'deposit_cap' ? '0 to 10,000' : '0 or 1'} (or none to withdraw the vote)`)
      }
      if (reader) {
        const node = await reader.node(signer.address)
        if (!node || node.operator !== signer.address || !node.active) throw new Error('Only the operator of an active node votes')
      }
      planned.push({ sender: signer.address, msg: mimirVoteMsg(key, raw === 'none' ? null : Number(raw)), funds: [] })
      break
    }
    case 'evict': {
      // Anyone may send it: the node named by --operator must have been idle for the contract's
      // idle window (201,600 blocks in the reviewed build). No query names that window, so the
      // tool checks it only for the reviewed build; otherwise the simulation before signing does.
      const sender = requireOne(signers, 'sender')
      const target = one(options, 'operator')
      if (!target || !isAccountAddress(target, ctx.prefix)) throw new Error('evict needs --operator <address of the idle node>')
      if (registryRaw && !('admission' in registryRaw)) throw new Error('This contract has no eviction (it arrives with the k-network contract)')
      if (reader) {
        const node = await reader.node(target)
        if (!node || node.operator !== target) throw new Error('No node is registered for that operator')
        if (node.status.kind !== 'active') throw new Error(`That node is not active (${node.status.kind})`)
        const idle = await idleEvictionBlocks()
        const height = await reader.height()
        if (idle !== undefined && height < node.last_active_height + idle) {
          throw new Error(`That node is not idle long enough: evictable from height ${node.last_active_height + idle} (now ${height})`)
        }
        if (idle === undefined) io.err(`The idle window of this contract build is not known here: the chain checks it (node idle for ${height - node.last_active_height} blocks).`)
      }
      planned.push({ sender: sender.address, msg: evictNodeMsg(target, ctx.prefix), funds: [] })
      break
    }
    case 'claim-undelegated': {
      const sender = requireOne(signers, 'sender')
      const target = one(options, 'operator')
      if (!target || !isAccountAddress(target, ctx.prefix)) throw new Error('claim-undelegated needs --operator <node operator>')
      const delegator = one(options, 'delegator')
      if (registryRaw && !('delegation_enabled' in registryRaw)) throw new Error('This contract has no delegation (it arrives with the k-network contract)')
      planned.push({ sender: sender.address, msg: claimUndelegatedMsg(target, delegator, ctx.prefix), funds: [] })
      break
    }
    case 'reject-pending': {
      // D10/D10b: an active node's vote to send a pending entry back to its source, from the operator or a
      // relayer account it lists that names it back (set_operator). Counted under the operator; one final vote
      // per node and entry; the reason is public on chain (the node votes automatically on an Ozone flag).
      const sender = requireOne(signers, 'operator or linked relayer')
      const rawId = one(options, 'id')
      if (rawId === undefined || !/^\d{1,16}$/.test(rawId) || !Number.isSafeInteger(Number(rawId))) {
        throw new Error('reject-pending needs --id <pending deposit id>')
      }
      const reason = one(options, 'reason')
      if (reason === undefined || !isRejectReason(reason)) {
        throw new Error(`reject-pending needs --reason: 1 to ${MAX_REJECT_REASON_BYTES} printable ASCII bytes, the evidence (public on chain)`)
      }
      const id = Number(rawId)
      if (reader) {
        const entry = reader.pendingDeposit ? await reader.pendingDeposit(id) : undefined
        if (entry === undefined) throw new Error('This contract has no deposit admission window (it arrives with the audit-fix build)')
        // The contract resolves a linked relayer to its node.
        const node = await reader.node(sender.address)
        if (!node || !node.active) throw new Error('Only the operator or a linked relayer account of an active node votes')
        if (node.operator !== sender.address && !signerLinked(node, sender.address)) {
          throw new Error('The key is neither the operator nor a linked relayer account of an active node')
        }
        if (!entry) throw new Error('There is no pending deposit with this id: it was admitted, refunded, or never queued')
        if (entry.votes.some(vote => vote.operator === node.operator)) throw new Error('This node already voted on this pending deposit; a vote is final')
      }
      planned.push({ sender: sender.address, msg: rejectPendingDepositMsg(id, reason), funds: [] })
      break
    }
    case 'claim-rewards': {
      const operator = requireOne(signers, 'operator')
      if (reader) {
        const rewards = await rewardsOf(operator.address)
        if (!rewards) throw new Error('The deployed contract has no node rewards (they arrive with the k-network contract)')
        const settling = rewards.presence?.ended && rewards.presence.share.length > 0
        if (rewards.claimable.length === 0 && !settling) throw new Error('There are no node rewards to claim yet')
      }
      planned.push({ sender: operator.address, msg: claimNodeRewardsMsg(), funds: [] })
      break
    }
    default:
      throw new Error(`Unknown command ${options.command}\n${USAGE}`)
  }

  const plan = describe(ctx, planned)
  print(plan, () => `${planned.length === 1 ? 'Message' : 'Messages'} to sign:\n${JSON.stringify(plan, null, 2)}`)
  if (dryRun) return 0
  if (!ctx.rpc) throw new Error('Signing needs --rpc or --runtime')
  // Every signature names REDACTED_CHAIN_ID (explicit signer data, like the relayer): never the network an RPC reports.
  if (!ctx.chainId) throw new Error('Signing needs REDACTED_CHAIN_ID: --chain-id or --runtime')
  const chainId = ctx.chainId
  if (!options.flags.has('yes')) {
    const confirmed = io.confirm ? await io.confirm(`Sign and broadcast ${planned.length} transaction(s)?`) : false
    if (!confirmed) {
      io.err(io.confirm ? 'Nothing was signed.' : 'Not a terminal: add --yes to sign and broadcast. Nothing was signed.')
      return 4
    }
  }
  const connect = deps.connectSigner ?? ((rpc: string, signer: OfflineDirectSigner, gasPrice: GasPrice) =>
    SigningCosmWasmClient.connectWithSigner(rpc, signer, { gasPrice }))
  for (const item of planned) {
    const signer = signers.find(candidate => candidate.address === item.sender)
    if (!signer?.wallet) throw new Error(`No key for ${item.sender}`)
    const client = await connect(ctx.rpc, signer.wallet, ctx.gasPrice)
    const messages: EncodeObject[] = [{
      typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: { sender: item.sender, contract: ctx.proxy, msg: toUtf8(JSON.stringify(item.msg)), funds: item.funds },
    }]
    const gas = await client.simulate(item.sender, messages, '')
    const fee = calculateFee(Math.ceil(gas * ctx.gasMultiplier), ctx.gasPrice)
    // The account number and sequence from the RPC; the chain id is REDACTED_CHAIN_ID, and the RPC must report that
    // network right now (read fresh before every signature), or nothing is signed or sent (audit, as the relayer).
    const { accountNumber, sequence } = await client.getSequence(item.sender)
    if (await statusNetwork(client) !== chainId) throw new Error(CLI_CHAIN_MISMATCH)
    const signed = await client.sign(item.sender, messages, fee, '', { accountNumber, sequence, chainId })
    const result = await client.broadcastTx(TxRaw.encode(signed).finish())
    // k-network reward claims name what they paid (wasm event action=claim_node_rewards).
    const paid = result.code === 0 ? rewardsPaid(result.events) : undefined
    // D16: where a registration or a heartbeat left the node (a registration may leave it on standby while every slot is taken, or until the coming churn when another registered node is outside the active set).
    const nodeState = result.code === 0 ? nodeStateOf(result.events) : undefined
    const outcome = { sender: item.sender, transaction_hash: result.transactionHash, height: result.height, code: result.code,
      ...(paid ? { paid: paid.amount, more_to_claim: paid.more } : {}), ...(nodeState ? { node_state: nodeState } : {}) }
    print(outcome, () => `${result.code === 0 ? 'Included' : 'FAILED'}: ${result.transactionHash} at height ${result.height} (code ${result.code})` +
      (paid ? `\nPaid: ${paid.amount}${paid.more ? ' (more denominations remain: run claim-rewards again)' : ''}` : '') +
      (nodeState ? `\n${NODE_STATE_WORDS[nodeState]}` : ''))
    if (result.code !== 0) return 1
  }
  return 0
}

/** What a `claim_rewards` transaction paid, from its `wasm` event; undefined for other transactions. */
export const rewardsPaid = (events: readonly { type: string; attributes: readonly { key: string; value: string }[] }[] | undefined):
  { amount: string; more: boolean } | undefined => {
  for (const event of events ?? []) {
    if (event.type !== 'wasm') continue
    const attribute = (key: string) => event.attributes.find(item => item.key === key)?.value
    if (attribute('action') !== 'claim_node_rewards') continue
    const amount = attribute('amount')
    if (amount && /^[0-9a-zA-Z/:._,-]{1,4096}$/.test(amount)) return { amount, more: attribute('more') === 'true' }
  }
  return undefined
}

const NODE_STATES = ['active', 'standby', 'below_minimum'] as const
type NodeState = typeof NODE_STATES[number]
const NODE_STATE_WORDS: Record<NodeState, string> = {
  active: 'The node is active.',
  standby: 'The node is on standby: it waits for a churn to give it a slot, and heartbeats keep it ready.',
  below_minimum: 'The node is below the minimum stake: it counts for nothing until it is topped up or delegations complete it.',
}

/**
 * Where a `register` or a `heartbeat` transaction left the node (D16: the `state` of the contract's `wasm` event: `active`, `standby` or,
 * for a registration that starts below the minimum, `below_minimum`); undefined for any other transaction.
 */
export const nodeStateOf = (events: readonly { type: string; attributes: readonly { key: string; value: string }[] }[] | undefined): NodeState | undefined => {
  for (const event of events ?? []) {
    if (event.type !== 'wasm') continue
    const attribute = (key: string) => event.attributes.find(item => item.key === key)?.value
    if (attribute('action') !== 'register_node' && attribute('action') !== 'node_heartbeat') continue
    const state = attribute('state')
    const known = NODE_STATES.find(item => item === state)
    if (known) return known
  }
  return undefined
}

/** Invite-only admission (k-network): an operator must be invited before it can bond. */
const assertInvited = async (reader: NodeChainReader, registryRaw: Record<string, unknown>, operator: string) => {
  if (registryRaw.admission !== 'invite_only') return
  let startAfter: string | undefined
  for (let page = 0; page < 100; page++) {
    const response = await reader.query({ node_invites: { start_after: startAfter ?? null, limit: 50 } }) as { invites?: unknown }
    const invites = Array.isArray(response?.invites) ? response.invites.filter((item): item is string => typeof item === 'string') : []
    if (invites.includes(operator)) return
    if (invites.length < 50) break
    startAfter = invites[invites.length - 1]
  }
  throw new Error('Admission is invite-only and this operator is not invited yet (ask the DAO for an invitation)')
}

/** The rotation as `status` shows it for a node that is active or on standby (D16). */
const churnView = (node: NodeRecord, churn: ChurnStatus, height: number, lastMove: ChurnMove | undefined) => ({
  state: node.active ? 'active' : 'standby',
  ready: node.ready ?? null,
  active_since: node.active_since ?? null,
  next_churn_height: churn.next_churn_height,
  due: churn.due,
  blocks_to_next_churn: Math.max(0, churn.next_churn_height - height),
  last_churn_height: churn.last_churn_height,
  params: { ...churn.params },
  active_nodes: churn.active_nodes,
  standby_nodes: churn.standby_nodes,
  ...(lastMove ? { last_move: { height: lastMove.height, to: lastMove.to, ...(lastMove.reason ? { reason: lastMove.reason } : {}) } } : {}),
})

const MOVE_REASONS: Record<string, string> = {
  not_ready: 'it was not ready: no relay or heartbeat within the ready window',
  under_stake: 'its stake was below the minimum',
  oldest: 'rotation: the oldest member steps back',
  lowest_stake: 'rotation: the lowest-stake member steps back for a stronger waiting node',
  over_target: 'the DAO lowered the number of slots',
}

const INDEX_OFF_TEXT: Record<IndexOff, string> = {
  shield_screening: 'no shield is screened (503 NODE_LIGHT)',
  own_funds_attestations: 'no own-funds attestations',
  deposit_source_check: 'no depositor funding-source check',
}

const renderStatus = (status: Record<string, any>, address: string | undefined, node: NodeRecord | undefined, registry: NodeRegistry): string => {
  const index = status.index as IndexInfo
  const lines = [
    `height ${status.height}`,
    `index: ${index.mode}${index.off.length ? `; off: ${index.off.map(item => INDEX_OFF_TEXT[item]).join(', ')}` : ''}` +
      `${index.deposit_attestations ? '; deposit attestations are signed degraded' : ''}` +
      `${index.shields === 'senders' ? '; shields are screened by their senders and wait in the admission window' : ''}` +
      `${index.own_funds === 'thornode' ? ` unless they are own funds, attested at THORNode's pool prices (${index.own_funds_rpc === 'agreeing'
        ? 'on two tracing RPCs that must agree' : 'on your own tracing RPC'}; what is not provably own waits)` : ''}`,
    `minimum bond ${registry.params.bond.amount}${registry.params.bond.denom}; unbonding ${registry.params.unbonding_blocks} blocks`,
    `network activity: last at ${registry.last_activity_height}; emergency exit ${registry.emergency_exit_open ? 'OPEN' : `closed (opens at ${registry.emergency_exit_height})`}`,
  ]
  if (status.registry.admission) lines.push(`admission: ${status.registry.admission}`)
  if (status.registry.delegation_enabled !== undefined) lines.push(`delegation: ${status.registry.delegation_enabled ? 'on' : 'off'}`)
  if (status.mimir) {
    lines.push(`node mimir: ${MIMIR_KEYS.map(key => `${key} ${status.mimir[key]}`).join(', ')}`)
  }
  if (status.deposit_status) {
    const deposits = status.deposit_status
    lines.push(`deposits: ${deposits.open ? 'open' : 'CLOSED'}${deposits.guardian_paused_until !== null ? `; guardian pause until ${deposits.guardian_paused_until}` : ''}` +
      `${deposits.deposit_cap ? `; ${deposits.deposits_in_window}/${deposits.deposit_cap} this window` : ''}`)
  }
  if (status.admission) {
    const window = status.admission
    lines.push(`admission window: ${window.pending_count} pending` +
      `${window.next_release_height !== null ? `, next release at ${window.next_release_height}` : ''}; delay ${window.effective_delay_blocks} blocks` +
      `${window.incident_mode ? ' (INCIDENT MODE)' : ''}${window.admission_paused ? '; admission PAUSED with deposits' : ''}` +
      `; ${window.reject_threshold} of ${window.active_nodes} active nodes reject`)
  }
  if (!address) lines.push('no operator given (--operator, --runtime or --address)')
  else if (!node) lines.push(`${address}: no node record`)
  else {
    lines.push(`node ${node.operator}: ${node.active ? 'ACTIVE' : node.standby ? 'STANDBY' : 'NOT ACTIVE'} (${node.status.kind}), bond ${node.bond.amount}${node.bond.denom}`)
    if (status.churn) {
      const churn = status.churn
      lines.push(churn.state === 'active'
        ? `churn: in the active set${churn.active_since !== null ? ` since height ${churn.active_since}` : ''}; ${churn.ready ? 'ready' : 'NOT READY (a churn moves it to standby unless a heartbeat lands first)'}`
        : `churn: waiting for a slot on standby (it relays and attests nothing); ${churn.ready ? 'ready' : 'NOT READY (it cannot take a slot until a heartbeat lands)'}`)
      lines.push(`next churn due at height ${churn.next_churn_height}${churn.due ? ' (DUE NOW: any node may send it)' : ` (in ${churn.blocks_to_next_churn} blocks)`}; ` +
        `ready window ${churn.params.ready_window_blocks} blocks; ${churn.active_nodes} of ${churn.params.target_active} slots held, ${churn.standby_nodes} on standby`)
      if (churn.last_move) {
        lines.push(`last move: ${churn.last_move.to === 'active' ? 'joined the active set' : 'went to standby'} at height ${churn.last_move.height}` +
          `${churn.last_move.reason ? ` (${MOVE_REASONS[churn.last_move.reason] ?? churn.last_move.reason})` : ''}`)
      }
    }
    lines.push(`endpoint ${node.endpoint || '(none)'}; last activity ${node.last_active_height} (${status.activity_lag_blocks} blocks ago${status.activity_lag_blocks > DEFAULT_ACTIVITY_ALERT_BLOCKS ? ', ALERT' : ''})`)
    const windows = status.windows
    const also = [
      ...(windows.reward_epoch_blocks && node.active ? [`once early in every ${windows.reward_epoch_blocks}-block reward epoch`] : []),
      ...(windows.ready_window_blocks ? ['once inside the last ready window before each churn'] : []),
    ]
    lines.push(`heartbeat ${status.heartbeat_due ? 'DUE' : 'not due'} (after ${windows.heartbeat_blocks} blocks without activity` +
      `${also.length ? `, ${also.join(' and ')}` : ''})`)
    if (status.evictable_from_height !== null) lines.push(`anyone may evict this node from height ${status.evictable_from_height} unless it relays or sends a heartbeat first`)
    else if (status.registry.admission) lines.push('eviction: the contract evicts a node idle for its idle window (not known for this build; 201,600 blocks in the reviewed one)')
    for (const relayer of node.relayers) lines.push(`  relayer ${relayer.address}: ${relayer.linked ? 'linked' : 'NOT linked (send link from its key)'}`)
    for (const signer of status.signers) if (!node.relayers.some(relayer => relayer.address === signer.address) && signer.address !== node.operator) {
      lines.push(`  configured signer ${signer.address}: NOT listed by the node`)
    }
    if (status.attestation_key_matches !== undefined) lines.push(`attestation key ${status.attestation_key_matches ? 'matches' : 'DIFFERS from'} the local key file`)
    if (status.rewards) {
      const coins = (list: NodeCoin[]) => list.length ? list.map(coin => `${coin.amount}${coin.denom}`).join(', ') : 'none'
      lines.push(`rewards claimable: ${coins(status.rewards.claimable)}` + (status.rewards.presence
        ? `; epoch ${status.rewards.presence.epoch} stipend share ${coins(status.rewards.presence.share)}${status.rewards.presence.ended ? ' (credited at the next activity or claim)' : ' (so far)'}`
        : ''))
    }
  }
  return lines.join('\n')
}

/** relayers.rs validate_endpoint, in words (the error the tool gives before anything is signed). */
const ENDPOINT_RULE = 'The endpoint must be empty or https://host[:port][/path] of at most 256 bytes: a lowercase DNS host, ' +
  'a port of 1 to 65535, a path of letters, digits and - . _ ~ / (no query, fragment or userinfo)'
/** Pages of 50 node records read for the one-node-per-relayer check (10,000 records). */
const MAX_NODE_PAGES = 200

export const USAGE = `Usage: redacted-node <command> [options]

Commands: status, keygen, pubkey, address, register, link, unlink, update, rotate-attestation-key,
          bond, rebond, heartbeat, unbond, claim, claim-rewards, open-delegation, close-delegation,
          mimir-vote, mimir-tally, evict --operator ADDR, claim-undelegated --operator ADDR [--delegator ADDR],
          reject-pending --id N --reason TEXT (operator or linked relayer key; the node also votes by itself)

Chain:    --runtime <release>/runtime.json | --rpc URL --proxy ADDRESS --chain-id ID [--prefix thor]
          [--gas-price 0rune] [--gas-multiplier 1.3]
Keys:     --key-file PATH (repeat for link/unlink) | --mnemonic-file PATH [--account N]
          Key files hold 64 hex characters and must be readable only by their owner.
Output:   --dry-run (print the exact messages; nothing is signed; --sender/--signer name the senders)
          --json   --yes (sign without asking)

Examples:
  redacted-node keygen --out ./attestation.key
  redacted-node register --runtime runtime.json --key-file operator.key --attestation-key-file attestation.key --dry-run
  redacted-node link --runtime runtime.json --operator thor1... --key-file relayer.key --key-file relayer-2.key
  redacted-node status --runtime runtime.json --operator thor1...
`

if (require.main === module) {
  const readline = require('node:readline') as typeof import('node:readline')
  const io: CliIo = {
    out: line => process.stdout.write(`${line}\n`),
    err: line => process.stderr.write(`${line}\n`),
    confirm: process.stdin.isTTY ? question => new Promise(resolve => {
      const prompt = readline.createInterface({ input: process.stdin, output: process.stderr })
      prompt.question(`${question} [y/N] `, answer => { prompt.close(); resolve(/^y(es)?$/i.test(answer.trim())) })
    }) : undefined,
  }
  runNodeCli(process.argv.slice(2), { io, env: process.env }).then(code => { process.exitCode = code })
}
