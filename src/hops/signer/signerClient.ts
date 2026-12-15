import { ChildProcess, fork } from 'node:child_process'
import { join } from 'node:path'

import { fromHex, toHex } from '../primitives/bytes'
import { Deployment } from '../protocol/deployment'
import { NodeSigner, SignRefusedError, SignRequest, SignResult } from './requests'

/**
 * The node's side of the separate signer process (signerProcess.ts). The API process forks it with only the variables
 * it needs, never reads the key file itself, and sees only public keys, digests and signatures. A signer that exits is
 * started again on the next request (with a pause after a crash); requests in flight when it exits fail and are asked
 * again by their callers.
 */
export class SignerUnavailableError extends Error {
  constructor(readonly code: string) {
    super(`Signer unavailable: ${code}`)
    this.name = 'SignerUnavailableError'
  }
}

type Pending = { resolve(result: SignResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

export const startSignerProcess = async (params: {
  keyFile: string
  deployment: Deployment
  node: string
  /** The registered `attest_vk` (hex); the signer refuses to start with another key. */
  expectedPublicKey?: string
  /** One signature takes about a second; a request waits at most this long (queued ones included). */
  requestTimeoutMs?: number
  startTimeoutMs?: number
  /** A test seam: another entry file. */
  entry?: string
}): Promise<NodeSigner> => {
  const entry = params.entry ?? join(__dirname, `signerProcess${__filename.endsWith('.ts') ? '.ts' : '.js'}`)
  const requestTimeoutMs = params.requestTimeoutMs ?? 60_000
  const startTimeoutMs = params.startTimeoutMs ?? 60_000
  let child: ChildProcess | undefined
  let starting: Promise<ChildProcess> | undefined
  let publicKey: Uint8Array | undefined
  let nextId = 1
  let closed = false
  let lastCrash = 0
  const pending = new Map<number, Pending>()

  const failAll = (code: string) => {
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new SignerUnavailableError(code))
      pending.delete(id)
    }
  }

  const spawn = (): Promise<ChildProcess> => new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOPS_SIGNER_KEY_FILE: params.keyFile,
      HOPS_SIGNER_DEPLOYMENT_ID: toHex(params.deployment.deploymentId),
      HOPS_SIGNER_CHAIN_ID: params.deployment.chainId,
      HOPS_SIGNER_PROXY: params.deployment.proxy,
      HOPS_SIGNER_NODE: params.node,
      ...(params.expectedPublicKey ? { HOPS_SIGNER_EXPECTED_VK: params.expectedPublicKey } : {}),
      // Under ts-node (the packaged node runs its source through it), the child compiles its own few files without type checks.
      ...(entry.endsWith('.ts') ? { TS_NODE_TRANSPILE_ONLY: 'true', ...(process.env.TS_NODE_PROJECT ? { TS_NODE_PROJECT: process.env.TS_NODE_PROJECT } : {}) } : {}),
    }
    const started = fork(entry, [], {
      env, execArgv: entry.endsWith('.ts') ? ['-r', 'ts-node/register'] : [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'json',
    })
    const timer = setTimeout(() => {
      started.kill()
      reject(new SignerUnavailableError('start_timeout'))
    }, startTimeoutMs)
    const onFirst = (message: unknown) => {
      if (!message || typeof message !== 'object' || !('ready' in message)) return
      clearTimeout(timer)
      started.off('message', onFirst)
      const ready = message as { ready: boolean; publicKey?: string; code?: string }
      if (!ready.ready || typeof ready.publicKey !== 'string' || !/^[0-9a-f]{64}$/.test(ready.publicKey)) {
        started.kill()
        reject(new SignerUnavailableError(ready.code ?? 'start'))
        return
      }
      const key = fromHex(ready.publicKey)
      if (publicKey && toHex(publicKey) !== ready.publicKey) {
        started.kill()
        reject(new SignerUnavailableError('key_changed'))
        return
      }
      publicKey = key
      started.on('message', (reply: unknown) => {
        if (!reply || typeof reply !== 'object') return
        const { id, ok, result, code } = reply as { id?: number; ok?: boolean; result?: SignResult; code?: string }
        if (typeof id !== 'number') return
        const waiter = pending.get(id)
        if (!waiter) return
        pending.delete(id)
        clearTimeout(waiter.timer)
        if (ok && result) waiter.resolve(result)
        else waiter.reject(new SignRefusedError(code ?? 'error'))
      })
      resolve(started)
    }
    started.on('message', onFirst)
    started.once('exit', () => {
      clearTimeout(timer)
      if (child === started) child = undefined
      lastCrash = Date.now()
      failAll('exited')
      reject(new SignerUnavailableError('exited'))
    })
  })

  const ensure = async (): Promise<ChildProcess> => {
    if (closed) throw new SignerUnavailableError('closed')
    if (child && child.connected) return child
    if (!starting) {
      const wait = Math.max(0, lastCrash + 1_000 - Date.now())
      starting = (async () => {
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
        child = await spawn()
        return child
      })().finally(() => { starting = undefined })
    }
    return starting
  }

  await ensure()
  return {
    get publicKey() { return publicKey! },
    async sign(request: SignRequest): Promise<SignResult> {
      const process = await ensure()
      const id = nextId++
      return new Promise<SignResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new SignerUnavailableError('timeout'))
        }, requestTimeoutMs)
        pending.set(id, { resolve, reject, timer })
        process.send({ id, request }, error => {
          if (!error) return
          pending.delete(id)
          clearTimeout(timer)
          reject(new SignerUnavailableError('send'))
        })
      })
    },
    async close() {
      closed = true
      failAll('closed')
      const running = child
      if (running && running.exitCode === null && running.signalCode === null) {
        const exiting = new Promise<void>(resolve => running.once('exit', () => resolve()))
        if (running.connected) running.disconnect()
        running.kill()
        await exiting
      }
    },
  }
}
