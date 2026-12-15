import { isLoopbackHost } from '../../v2/endpoints'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { isRecord } from '../primitives/bytes'
import { isOnionHost, isOnionV3Host, onionV3Address } from '../protocol/endpoints'
import { SecondProof, SecondProofWire, toWire } from './secondProofs'
import { ONION_MAX_ANSWER_BYTES, OnionFetch } from './torSocks'

/**
 * Second-proof gossip between nodes (spec §8.3 `POST /gossip/second-proof`, `GET /second-proof/{nullifier}`; §8.5): a
 * node that stores a new second proof pushes it to every other node of the active set, and a node that has none for a
 * watched item asks the others before it challenges. Peers are the registered endpoints (https, as the contract keeps
 * them, or on release C http for a v3 .onion host) and any the operator adds; a peer's answer is only data: the receiving node verifies it
 * like any other. A .onion peer is reached only through HOPS_TOR_SOCKS (torSocks.ts) and skipped without it, never looked up by DNS.
 *
 * G7 review 1: every request to a peer has one time limit that covers its answer's body too, and an answer is read only up to
 * MAX_PEER_ANSWER_BYTES; a pull asks every peer at once and ends with the first answer the caller takes (the watcher: one that verifies
 * and is the item's), or once every peer answered or ran out of time. Before, the body was read with no limit after the headers came and
 * the peers were asked one after another, so one peer that trickled its answer kept the watcher's run from ending, and one that answered
 * junk first hid an honest peer's proof.
 *
 * Errata E-75, review node-10: a client hands a second proof over when it hands in the action, and a hold can keep the action back for up to 6 hours;
 * gossiped then, every operator would learn the statement and the time it was handed in (E-70 (1) hides that height), and one that never lands would
 * never have been public. So a proof goes on only once its action is on chain (`createSecondProofOutbox`): at once when its nullifier is spent, else
 * when the node's watcher first sees its queue item, up to 30 s later, with no browser open. The 600 blocks before a challenge leave room for that.
 */
export type Gossip = {
  push(proof: SecondProof): Promise<number>
  /** `accept`: whether the caller takes an answer (default: any well-formed one); the first one it takes is the pull's answer. */
  pull(nullifier: string, piDigestHex?: string, accept?: (answer: SecondProofWire) => Promise<boolean>): Promise<SecondProofWire | undefined>
}

export const HOPS_BASE_PATH = '/hops/v1'

/** What goes to the other nodes, and when (errata E-75, review node-10). */
export type SecondProofOutbox = {
  /** A proof new to this node, from a client or a peer: passed on at once if its nullifier is on chain; otherwise it waits for `landed`. */
  offered(proof: SecondProof): Promise<void>
  /** The watcher sees the proof's queue item on chain: passed on, once. */
  landed(proof: SecondProof): void
  /** The watcher pulled it from a peer: nothing to pass on. */
  known(proof: SecondProof): void
}

const MAX_REMEMBERED_PROOFS = 10_000

export const createSecondProofOutbox = (params: { gossip: Pick<Gossip, 'push'>; onChain: (nullifier: string) => Promise<boolean> }): SecondProofOutbox => {
  // In memory: after a restart a proof of a watched item is pushed once more, which a node that has it ignores.
  const passedOn = new Set<string>()
  const remember = (proof: SecondProof): boolean => {
    const key = `${proof.nullifier}#${proof.piDigest}`
    if (passedOn.has(key)) return false
    passedOn.add(key)
    if (passedOn.size > MAX_REMEMBERED_PROOFS) passedOn.delete(passedOn.values().next().value as string)
    return true
  }
  const passOn = (proof: SecondProof) => {
    if (remember(proof)) params.gossip.push(proof).catch(() => undefined)
  }
  return {
    async offered(proof) {
      // No answer from the chain: it waits, and the watcher passes it on.
      if (await params.onChain(proof.nullifier).catch(() => false)) passOn(proof)
    },
    landed: passOn,
    known: proof => { remember(proof) },
  }
}

/**
 * A peer's base URL from its registered endpoint: https, or http to this host only with the operator's permission (localnet).
 * An endpoint registered with the API path (`https://node.example/private-api/hops/v1`, the form the app reads and
 * packaging/strict-box registers) and one without it (`https://node.example/private-api`) name the same base.
 * A .onion host only with `onion` (HOPS_TOR_SOCKS set): a v3 address whose checksum holds, over https or, as release C's registry takes it,
 * over http for exactly `<56 base32 characters>.onion`; without it none.
 */
export const peerBase = (endpoint: string, allowLoopbackHttp: boolean, onion = false): string | undefined => {
  let url: URL
  try { url = new URL(endpoint) } catch (_error) { return undefined }
  if (url.username || url.password || url.search || url.hash) return undefined
  if (isOnionHost(url.hostname)) {
    if (!onion || !onionV3Address(url.hostname)) return undefined
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isOnionV3Host(url.hostname))) return undefined
  } else if (url.protocol !== 'https:' && !(allowLoopbackHttp && url.protocol === 'http:' && isLoopbackHost(url.hostname))) return undefined
  return `${url.toString().replace(/\/+$/, '').replace(/\/hops\/v1$/, '')}${HOPS_BASE_PATH}`
}

/** Whether a URL names a .onion host (one that goes through HOPS_TOR_SOCKS or nowhere). */
const onionUrl = (value: string): boolean => {
  try { return isOnionHost(new URL(value).hostname) } catch (_error) { return false }
}

/** The longest wait for a .onion peer: building a circuit to an onion service takes seconds more than a TLS connection. */
export const ONION_PEER_TIMEOUT_MS = 30_000
/** G7 review 1: the longest answer read from a peer, over https as over .onion (torSocks.ts): twice the largest body the API takes. */
export const MAX_PEER_ANSWER_BYTES = ONION_MAX_ANSWER_BYTES

/**
 * A peer's answer read up to MAX_PEER_ANSWER_BYTES (by its Content-Length first, then while it streams in), given up once `signal` aborts
 * (whether the fetch's own body heeds the signal or not); undefined when it is too long, fails, or was given up.
 */
const readAnswer = async (response: Response, signal: AbortSignal): Promise<string | undefined> => {
  const announced = Number(response.headers.get('content-length'))
  if (Number.isFinite(announced) && announced > MAX_PEER_ANSWER_BYTES) {
    response.body?.cancel().catch(() => undefined)
    return undefined
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const giveUp = () => { reader.cancel().catch(() => undefined) }
  if (signal.aborted) {
    giveUp()
    return undefined
  }
  signal.addEventListener('abort', giveUp, { once: true })
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (signal.aborted) return undefined
      if (done) break
      total += value.byteLength
      if (total > MAX_PEER_ANSWER_BYTES) {
        giveUp()
        return undefined
      }
      chunks.push(value)
    }
  } catch (_error) {
    return undefined
  } finally {
    signal.removeEventListener('abort', giveUp)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** A peer's answer to `GET /second-proof/{nullifier}` as the wire form, or undefined when it is not one. */
const wireOf = (nullifier: string, text: string): SecondProofWire | undefined => {
  let answer: unknown
  try { answer = JSON.parse(text) } catch (_error) { return undefined }
  if (!isRecord(answer) || typeof answer.public_inputs !== 'string' || typeof answer.proof !== 'string' || typeof answer.stmt_id !== 'number') return undefined
  return { nullifier, stmt_id: answer.stmt_id, public_inputs: answer.public_inputs, proof: answer.proof }
}

export const createGossip = (params: {
  /** The other nodes' endpoints (the active set's, without this node's). */
  peers: () => Promise<string[]>
  allowLoopbackHttp?: boolean
  timeoutMs?: number
  maxPeers?: number
  fetch?: typeof fetch
  /** The .onion peers' way (torSocks.ts `createOnionFetch` over HOPS_TOR_SOCKS); without it they are skipped. */
  onionFetch?: OnionFetch
  onionTimeoutMs?: number
  metrics?: V2RelayMetrics
}): Gossip => {
  const timeoutMs = params.timeoutMs ?? 10_000
  const onionTimeoutMs = params.onionTimeoutMs ?? ONION_PEER_TIMEOUT_MS
  const maxPeers = params.maxPeers ?? 32
  const doFetch = params.fetch ?? fetch
  const metrics = params.metrics ?? noRelayMetrics
  const bases = async () => {
    const endpoints = await params.peers().catch(() => [] as string[])
    const found = new Set<string>()
    let skipped = 0
    for (const endpoint of endpoints) {
      const base = peerBase(endpoint, params.allowLoopbackHttp === true, !!params.onionFetch)
      if (base) found.add(base)
      else if (!params.onionFetch && onionUrl(endpoint)) skipped++
    }
    if (skipped) metrics.count('hops.gossip.onion_skipped', skipped)
    return [...found].slice(0, maxPeers)
  }
  /**
   * One request to a peer, within one time limit that covers the answer's body too (G7 review 1: the limit ended with the headers). `read`:
   * the body is read whole (up to MAX_PEER_ANSWER_BYTES), else let go. Undefined when the peer cannot be asked, does not answer in time or
   * answers too much; `stop` ends it early.
   */
  const ask = async (url: string, init: RequestInit, options: { read: boolean; stop?: AbortSignal }): Promise<{ ok: boolean; text?: string } | undefined> => {
    // Never a .onion host through the plain fetch (it would ask DNS): through the SOCKS port, or not at all.
    const onion = onionUrl(url)
    if (onion && !params.onionFetch) return undefined
    const controller = new AbortController()
    const abort = () => controller.abort()
    const timer = setTimeout(abort, onion ? onionTimeoutMs : timeoutMs)
    if (options.stop?.aborted) abort()
    options.stop?.addEventListener('abort', abort, { once: true })
    try {
      const response = await (onion ? params.onionFetch! : doFetch)(url, { ...init, signal: controller.signal, redirect: 'error' })
      if (!options.read || !response.ok) {
        response.body?.cancel().catch(() => undefined)
        return { ok: response.ok }
      }
      const text = await readAnswer(response, controller.signal)
      return text === undefined ? undefined : { ok: true, text }
    } catch (_error) {
      return undefined
    } finally {
      clearTimeout(timer)
      options.stop?.removeEventListener('abort', abort)
    }
  }
  return {
    async push(proof) {
      const body = JSON.stringify(toWire(proof))
      const results = await Promise.all((await bases()).map(async base => {
        const answer = await ask(`${base}/gossip/second-proof`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, { read: false })
        const ok = !!answer?.ok
        metrics.count(ok ? 'hops.gossip.push_ok' : 'hops.gossip.push_failed')
        return ok
      }))
      return results.filter(Boolean).length
    },
    async pull(nullifier, piDigestHex, accept) {
      const query = piDigestHex ? `?pi_digest=${piDigestHex}` : ''
      const targets = await bases()
      // Every peer at once; the first answer the caller takes ends the others (G7 review 1).
      const stop = new AbortController()
      return new Promise<SecondProofWire | undefined>(resolve => {
        let left = targets.length
        let done = false
        // One answer checked at a time (the caller verifies it): never a verifier run per peer at once, and none after one was taken.
        let checking: Promise<void> = Promise.resolve()
        const finish = (wire?: SecondProofWire) => {
          if (done) return
          done = true
          stop.abort()
          if (wire) metrics.count('hops.gossip.pulled')
          resolve(wire)
        }
        if (left === 0) return finish()
        for (const base of targets) {
          const one = async () => {
            const answer = await ask(`${base}/second-proof/${nullifier}${query}`, { method: 'GET' }, { read: true, stop: stop.signal })
            const wire = answer?.text === undefined ? undefined : wireOf(nullifier, answer.text)
            if (!wire || done) return
            if (!accept) return finish(wire)
            const check = checking.then(async () => {
              if (!done && await accept(wire).catch(() => false)) finish(wire)
            })
            checking = check.catch(() => undefined)
            await check
          }
          one().catch(() => undefined).finally(() => { if (--left === 0) finish() })
        }
      })
    },
  }
}
