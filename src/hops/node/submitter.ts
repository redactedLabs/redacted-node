import { CosmWasmClient, SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { sha256 } from '@cosmjs/crypto'
import { fromHex, toHex } from '@cosmjs/encoding'
import { DirectSecp256k1Wallet } from '@cosmjs/proto-signing'
import { BroadcastTxError, calculateFee, GasPrice } from '@cosmjs/stargate'
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'

import { applyTransportTimeout } from '../../v2/relayer'
import { connectCappedComet } from '../../v2/screening/fundingSources'
import { NothingSentError } from './holds'

/**
 * Sending the node's transactions (relays, heartbeats, votes, challenges, second proofs, vetoes, batches). One signer
 * account per submitter, one transaction at a time through its queue, so that two sends never race for the account's
 * sequence. Gas is simulated and multiplied; the gas price is the operator's (0rune on a sponsoring node, as today).
 */
export type Submission = { txHash: string; height?: number; code: number; log?: string }

/** A message to another contract than the proxy: a verifier's `verify` (errata E-20). */
export type ContractMessage = { contract: string; msg: Record<string, unknown> }
/** One message of a transaction: the proxy's (an `ExecuteMsg`, one key) or another contract's. */
export type TxMessage = Record<string, unknown> | ContractMessage

export const toContract = (contract: string, msg: Record<string, unknown>): ContractMessage => ({ contract, msg })
export const isContractMessage = (message: TxMessage): message is ContractMessage =>
  typeof message.contract === 'string' && typeof message.msg === 'object' && message.msg !== null && Object.keys(message).length === 2

/** Each message with its contract (`proxy` for the proxy's), and the index of the first proxy message (where funds go). */
export const resolveTx = (messages: TxMessage[], proxy: string) => {
  const resolved = messages.map(message => (isContractMessage(message) ? message : { contract: proxy, msg: message }))
  return { resolved, fundsAt: resolved.findIndex(entry => entry.contract === proxy) }
}

/**
 * How a transaction goes out. `heartbeat` (KI-9): the node's heartbeat, signed and sent at once, to the node's own RPC and to every
 * other RPC named for it (`HOPS_HEARTBEAT_RPCS`), its block awaited for a few blocks only; and nothing of the node's waits for it to go out
 * first (heartbeat.ts `heartbeatFirst`).
 */
export type SubmitOptions = { funds?: Array<{ denom: string; amount: string }>; memo?: string; heartbeat?: boolean }

export interface HopsSubmitter {
  /** The signing account (an operator or a linked relayer account). */
  readonly address: string
  /**
   * Every message in one transaction, in order: to the proxy, unless a message names another contract (a verifier's
   * `verify`, which must come before the proxy message that consumes its receipt). `funds` go with the first proxy message.
   * Throws `SubmissionFailedError` when the chain refused it, `NothingSentError` when it got no answer before the broadcast; anything else is a failed broadcast, which may have gone out.
   */
  submit(messages: TxMessage[], options?: SubmitOptions): Promise<Submission>
  /**
   * A dry run of the same transaction (errata E-67: the relay's exit pre-check): resolves when the chain would take it now, throws
   * `SubmissionFailedError` with `SIMULATION_REFUSED` and the contract's error text when the contract refuses it; nothing is broadcast
   * and nothing paid. In the submitter's queue, so the account's sequence is the one the next transaction uses. Optional (tests).
   */
  simulate?(messages: TxMessage[], options?: SubmitOptions): Promise<void>
}

/** The code of a `SubmissionFailedError` for messages the contract refused in simulation (never broadcast). */
export const SIMULATION_REFUSED = -2

export class SubmissionFailedError extends Error {
  constructor(readonly code: number, readonly txHash: string | undefined, readonly log: string) {
    super(`Transaction failed (code ${code})`)
    this.name = 'SubmissionFailedError'
  }
}

/**
 * THORNode's refusals of a contract call while it is halted (v3.21 x/thorchain): "wasm halted" (mimir HALTWASMGLOBAL, all contracts;
 * mainnet 10.11.2026 from block 28618481), "contract halted" (the per-contract halt mimir, keyed by the address's last 6 characters),
 * "checksum halted" (the per-code halt mimir, keyed by the code's checksum: a halt of the proxy's code answers this) and "unable to use
 * MsgExecuteContract while THORChain is halted" (THORChain's own halt). THORNode checks the last three for every contract a call
 * reaches, sub-messages included, and wasmd hands a failed sub-message's error back unchanged: the log does not say which contract.
 */
export const HALTED = /\b(?:wasm|contract|checksum) halted\b|\bwhile THORChain is halted\b/i

/**
 * KI-9: a send or a dry run that THORNode refused because it halts contract calls (nothing about the message is wrong): the chain's log of
 * a refusal, or the text of an error that carries it (a dry run's answer in another wrapping arrives as `NothingSentError`).
 */
export const isHaltRefusal = (error: unknown): boolean =>
  (error instanceof SubmissionFailedError && HALTED.test(error.log)) || (error instanceof Error && HALTED.test(error.message))

/** One RPC a signed transaction is broadcast to (CosmJS's `broadcastTxSync`: the hash, or `BroadcastTxError` when its CheckTx refused it). */
export type BroadcastTarget = { broadcastTxSync(tx: Uint8Array): Promise<string> }
/** The transaction by its hash, once a block holds it (CosmJS's `getTx`), else null. */
export type TxLookup = (hash: string) => Promise<{ code: number; height: number; rawLog?: string } | null>

/** KI-9: how long a heartbeat's block is awaited (about three blocks); the job then signs it again in the next block. */
export const DEFAULT_HEARTBEAT_WAIT_MS = 20_000
/**
 * G7 review 1: the longest a `HOPS_HEARTBEAT_RPCS` RPC is given for one request, its connect's status request included (about two blocks;
 * never more than the submitter's own transport timeout), and the largest answer read from it (a broadcast's answer is a few hundred bytes).
 */
export const HEARTBEAT_RPC_TIMEOUT_MS = 10_000
export const HEARTBEAT_RPC_MAX_ANSWER_BYTES = 256 * 1024

/**
 * The first of `attempts` that resolves, or, once every one failed, their reasons in order. The others go on by themselves (each bounded by its
 * own transport) and are never awaited; their failures are caught.
 */
const firstAccepted = <T>(attempts: ReadonlyArray<Promise<T>>): Promise<{ value: T } | { reasons: unknown[] }> => new Promise(resolve => {
  const reasons: unknown[] = new Array(attempts.length)
  let failed = 0
  let done = false
  if (attempts.length === 0) return resolve({ reasons })
  attempts.forEach((attempt, index) => {
    attempt.then(value => {
      if (!done) { done = true; resolve({ value }) }
    }, reason => {
      reasons[index] = reason
      if (++failed === attempts.length && !done) { done = true; resolve({ reasons }) }
    })
  })
})

/**
 * KI-9: one signed transaction to several RPCs at once (the node's own first in the list), then its block on the node's own reader. It
 * went out when one RPC took it, and the send goes on from the first one that did (G7 review 1: before, it waited for every RPC, inside
 * the submitter's queue, so one that never answered held every send of the node); the others' answers are not awaited, and a duplicate
 * answer ("already in the cache", gossip was faster) changes nothing. Throws `SubmissionFailedError` when every RPC's CheckTx refused it
 * (its code and log) or when its block holds it failed; any other error is a failed broadcast, which may have gone out (as `submit` says).
 */
export const broadcastToAll = async (tx: Uint8Array, targets: ReadonlyArray<() => Promise<BroadcastTarget>>, lookup: TxLookup,
  options: { waitMs: number; pollMs: number; sleep?: (ms: number) => Promise<void> }): Promise<Submission> => {
  const hash = toHex(sha256(tx)).toUpperCase()
  const outcome = await firstAccepted(targets.map(async target => (await target()).broadcastTxSync(tx)))
  if ('reasons' in outcome) {
    const refusal = outcome.reasons.find(reason => reason instanceof BroadcastTxError) as BroadcastTxError | undefined
    if (refusal) throw new SubmissionFailedError(refusal.code, hash, refusal.log ?? '')
    throw outcome.reasons[0] ?? new Error('No RPC to broadcast to')
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const deadline = Date.now() + options.waitMs
  for (;;) {
    await sleep(options.pollMs)
    const found = await lookup(hash).catch(() => null)
    if (found) {
      if (found.code !== 0) throw new SubmissionFailedError(found.code, hash, found.rawLog ?? '')
      return { txHash: hash, height: found.height, code: 0 }
    }
    if (Date.now() >= deadline) throw new Error(`Transaction ${hash} was sent but is in no block yet`)
  }
}

/** A promise queue: one task at a time, in order. */
export const createSerialQueue = () => {
  let tail: Promise<unknown> = Promise.resolve()
  let depth = 0
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      depth++
      const result = tail.then(task, task)
      tail = result.then(() => undefined, () => undefined).finally(() => { depth-- })
      return result
    },
    depth: () => depth,
  }
}

/** How often a sent transaction's block is asked for (CosmJS's default is 3,000 ms). */
export const DEFAULT_BROADCAST_POLL_MS = 500
/** How long a sent transaction's block is awaited before the send counts as one that may have gone out (CosmJS's default). */
export const DEFAULT_BROADCAST_WAIT_MS = 60_000

export const createCosmjsSubmitter = async (params: {
  rpc: string; proxy: string; privateKeyHex: string; prefix: string; gasPrice: string; chainId: string
  gasMultiplier?: number; maxGas?: number; timeoutMs?: number
  /** How often the sent transaction's block is asked for (ms). */
  broadcastPollMs?: number
  /** KI-9: the other RPCs a heartbeat goes to as well (`HOPS_HEARTBEAT_RPCS`), and how long its block is awaited. */
  heartbeatRpcs?: string[]
  heartbeatWaitMs?: number
}): Promise<HopsSubmitter> => {
  if (!/^[0-9a-f]{64}$/.test(params.privateKeyHex)) throw new Error('Invalid signer key')
  const wallet = await DirectSecp256k1Wallet.fromKey(fromHex(params.privateKeyHex), params.prefix)
  const [account] = await wallet.getAccounts()
  const gasPrice = GasPrice.fromString(params.gasPrice)
  // Owner 2026-11-09 ("it loads far too long"): `submit` answers once the transaction is in a block, and CosmJS asks for that block every 3 s by default: a client's
  // next message (a call right after its funding) then missed the following block. Asked every half second (one `tx` read of this node's own RPC), the answer comes
  // within the block's first second.
  const client = await SigningCosmWasmClient.connectWithSigner(params.rpc, wallet, { gasPrice, broadcastPollIntervalMs: params.broadcastPollMs ?? DEFAULT_BROADCAST_POLL_MS })
  applyTransportTimeout(client, params.timeoutMs ?? 30_000)
  if (await client.getChainId() !== params.chainId) throw new Error('Chain: the RPC serves another network than the configured chain id')
  const queue = createSerialQueue()
  // KI-9: the heartbeat's other RPCs, each connected when first used and again after a failure (one that is down at start stops nothing).
  // G7 review 1: over a transport with a time limit on every request, the connect's status request included, and a cap on every answer
  // (CosmJS's own connect has neither: a target that took the connection and never answered held it for undici's 300 s).
  const heartbeatRpcTimeoutMs = Math.min(params.timeoutMs ?? 30_000, HEARTBEAT_RPC_TIMEOUT_MS)
  const heartbeatTargets: Array<() => Promise<BroadcastTarget>> = [async () => client, ...(params.heartbeatRpcs ?? []).map(url => {
    let connected: Promise<CosmWasmClient> | undefined
    return async () => {
      connected ??= connectCappedComet(url, { maxBytes: HEARTBEAT_RPC_MAX_ANSWER_BYTES, timeoutMs: heartbeatRpcTimeoutMs }).then(comet => CosmWasmClient.create(comet))
      try {
        return await connected
      } catch (error) {
        connected = undefined
        throw error
      }
    }
  })]
  const multiplier = params.gasMultiplier ?? 1.3
  const maxGas = params.maxGas ?? 120_000_000_000
  const encode = (messages: TxMessage[], funds?: Array<{ denom: string; amount: string }>) => {
    const { resolved, fundsAt } = resolveTx(messages, params.proxy)
    return resolved.map((entry, index) => ({
      typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
      value: {
        sender: account.address, contract: entry.contract,
        msg: new TextEncoder().encode(JSON.stringify(entry.msg)), funds: index === fundsAt && funds?.length ? funds : [],
      },
    }))
  }
  const simulate = async (encoded: ReturnType<typeof encode>, memo: string): Promise<number> => {
    try {
      return await client.simulate(account.address, encoded, memo)
    } catch (error) {
      // The contract refused the messages in simulation: nothing was broadcast and nothing paid. Its error text (with the
      // identifier, "NullifierSpent: …") is the log; anything else (the RPC, a timeout) stays an unavailable chain.
      const text = error instanceof Error ? error.message : String(error)
      if (/failed to execute message|execute wasm contract failed/i.test(text)) throw new SubmissionFailedError(SIMULATION_REFUSED, undefined, text.slice(0, 4_096))
      throw error
    }
  }
  return {
    address: account.address,
    simulate: (messages, options = {}) => queue.run(async () => { await simulate(encode(messages, options.funds), options.memo ?? '') }),
    submit: (messages, options = {}) => queue.run(async () => {
      const encoded = encode(messages, options.funds)
      const memo = options.memo ?? ''
      // Errata E-75 (14): up to the broadcast nothing has gone out. A simulation or a signature's reading of the sequence without an answer (the reader's Comet status may
      // still answer, so the hold queue goes on looking) says nothing about the message and is no try. Only the broadcast is split from `signAndBroadcast` for that.
      let signed: TxRaw
      try {
        const gas = Math.ceil(await simulate(encoded, memo) * multiplier)
        if (gas > maxGas) throw new SubmissionFailedError(-1, undefined, 'gas above the configured maximum')
        signed = await client.sign(account.address, encoded, calculateFee(gas, gasPrice), memo)
      } catch (error) {
        throw error instanceof SubmissionFailedError ? error : new NothingSentError(error)
      }
      const bytes = TxRaw.encode(signed).finish()
      if (options.heartbeat) {
        return broadcastToAll(bytes, heartbeatTargets, hash => client.getTx(hash), { waitMs: params.heartbeatWaitMs ?? DEFAULT_HEARTBEAT_WAIT_MS, pollMs: params.broadcastPollMs ?? DEFAULT_BROADCAST_POLL_MS })
      }
      // G7 review 1: the poll interval goes with the call. The client's `broadcastPollIntervalMs` applies only inside `signAndBroadcast`,
      // which E-75 (14) split into `sign` and `broadcastTx`, so every send asked for its block every 3 s (and held the queue that long).
      const result = await client.broadcastTx(bytes, DEFAULT_BROADCAST_WAIT_MS, params.broadcastPollMs ?? DEFAULT_BROADCAST_POLL_MS)
      if (result.code !== 0) throw new SubmissionFailedError(result.code, result.transactionHash, result.rawLog ?? '')
      return { txHash: result.transactionHash, height: result.height, code: 0 }
    }),
  }
}
