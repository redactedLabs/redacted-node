import { randomBytes } from 'node:crypto'

import { noRelayMetrics, V2RelayMetrics } from '../../v2/metrics'
import { toHex } from '../primitives/bytes'
import { Deployment } from '../protocol/deployment'
import {
  CERT_REFRESH_BLOCKS, CERT_WINDOW_BLOCKS, Disposition, ed25519PublicKey, PartnerReceipt, RECEIPT_KEY_ROTATION_BLOCKS, receiptFieldsFor, signReceipt,
} from '../protocol/partnerReceipt'

/**
 * Partner receipts (partner-spec §5, node N1-N5). A client may tag each message of a relay (`receipt_tags`, one 32-byte tag per message);
 * for every message of a `200` answer that pays a protocol fee (an `account_call` or `agent_execute` with `fee_authorization.protocol_fees`)
 * the node then signs a stateless receipt: the tag, the action's reference (a hash of the message's own signature), the fee as the
 * signature binds it, the height the node took it at, the message's expiry and how it took it (`submitted`, `held`, `batched`). It names no
 * account, nonce, transaction, client address, Origin or wall-clock time, and nothing of it is stored: no store, no list, no partner list.
 *
 * The key: an Ed25519 key in memory only, made at the start and again every RECEIPT_KEY_ROTATION_BLOCKS (14,400 blocks, about a day), and
 * certified by the node's hot `attest_vk` through the signer's typed request `receipt_key` (`hops/v1/sig/node-receipt-key`, the height
 * never goes back), anew at least every CERT_REFRESH_BLOCKS (600). A new key serves only once its certificate is made, and a receipt is
 * signed only while the current certificate covers its height (`|accepted − signed| ≤ 1,200`): otherwise that receipt is `null`.
 * `GET /node` serves the key and its certificate (`receipt_key`, `receipt_key_signature`) and lists `partner_receipts` once the first
 * certificate is made.
 *
 * A receipt is never a reason not to relay: a signing failure gives `null` for that message and counts `hops.partner_receipts.sign_failed`.
 * Tags never reach the hold store, a log line or a metric.
 */

export type ReceiptKeyStatement = { receiptKey: string; signedHeight: number; signature: string }

export type ReceiptSigner = {
  /** The current key and its certificate for `GET /node`; undefined before the first certificate. */
  statement(): ReceiptKeyStatement | undefined
  /**
   * The receipts of one `200` answer, aligned with the messages. `null` for a held duplicate (every entry, or the entries marked in a list:
   * a message this node holds already, sent at once beside its hold), for a message that pays no protocol fee or is of another kind, and for
   * one that could not be signed. Never throws.
   */
  receiptsFor(input: {
    tags: readonly string[]
    messages: ReadonlyArray<{ variant: string; body: unknown }>
    disposition: Disposition
    duplicate: boolean | readonly boolean[]
    /**
     * FU-L9: the height the node took the messages at, as `height()` read it before anything was held, offered or sent (relay.ts); given
     * as undefined, the node had no reading then and every receipt is null. Left out: the last reading now.
     */
    acceptedHeight?: number
  }): Array<PartnerReceipt | null>
  /** The chain height a receipt taken now carries (the monitor's last reading); undefined before one. */
  height(): number | undefined
  /** Rotates the key when due and renews its certificate when due (at the monitor's last height). */
  refresh(): Promise<void>
  start(): void
  stop(): void
}

type Key = { seed: Uint8Array; publicKey: Uint8Array; bornHeight: number; certificate?: { signedHeight: number; signature: string } }

export const createReceiptSigner = (params: {
  deployment: Deployment
  operator: string
  /** The chain height of the node's last reading (the monitor's), undefined before one. */
  height: () => number | undefined
  /** The signer's typed request `receipt_key`: the certificate's SLH-DSA signature (base64). */
  signKey: (receiptKey: string, signedHeight: number) => Promise<string>
  intervalMs?: number
  /** Tests: the seed of each new key. */
  newSeed?: () => Uint8Array
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): ReceiptSigner => {
  const metrics = params.metrics ?? noRelayMetrics
  const newSeed = params.newSeed ?? (() => new Uint8Array(randomBytes(32)))
  const intervalMs = params.intervalMs ?? 30_000
  /** The key receipts are signed with (certified); a successor waits here until its certificate is made. */
  let current: Key | undefined
  let next: Key | undefined
  let busy = false
  let timer: NodeJS.Timeout | undefined
  let lastWarning = -Infinity
  const warn = (line: string) => {
    if (Date.now() - lastWarning < 3_600_000) return
    lastWarning = Date.now()
    params.log?.(line)
  }
  const makeKey = (bornHeight: number): Key => {
    const seed = newSeed()
    return { seed, publicKey: ed25519PublicKey(seed), bornHeight }
  }
  const certify = async (key: Key, height: number): Promise<boolean> => {
    try {
      key.certificate = { signedHeight: height, signature: await params.signKey(toHex(key.publicKey), height) }
      metrics.count('hops.partner_receipts.key_certified')
      return true
    } catch (_error) {
      metrics.count('hops.partner_receipts.key_cert_failed')
      warn('HOPS node: the partner receipt key could not be certified (the signer gave no signature); receipts are null until it is')
      return false
    }
  }
  const refresh = async (): Promise<void> => {
    const height = params.height()
    if (busy || height === undefined || height < 1) return
    busy = true
    try {
      // At the start, and when the current key is due for rotation: a new key, served once its certificate is made.
      if (!current || height - current.bornHeight >= RECEIPT_KEY_ROTATION_BLOCKS) {
        next ??= makeKey(height)
        if (await certify(next, height)) {
          if (current) metrics.count('hops.partner_receipts.key_rotated')
          current = next
          next = undefined
          return
        }
        // The successor is not certified yet: the current key (if any) keeps serving, and its own certificate is renewed below when due.
        if (!current) return
      }
      const signed = current.certificate!.signedHeight
      // The signer takes no height below its last (a reading that went back): the certificate stands.
      if (height < signed || height - signed < CERT_REFRESH_BLOCKS) return
      const previous = current.certificate
      if (!await certify(current, height)) current.certificate = previous
    } finally {
      busy = false
    }
  }
  return {
    statement() {
      if (!current?.certificate) return undefined
      return { receiptKey: toHex(current.publicKey), signedHeight: current.certificate.signedHeight, signature: current.certificate.signature }
    },
    receiptsFor(input) {
      const height = 'acceptedHeight' in input ? input.acceptedHeight : params.height()
      return input.messages.map((message, index) => {
        if (input.duplicate === true || (Array.isArray(input.duplicate) && input.duplicate[index] === true)) return null
        try {
          const key = current
          if (!key?.certificate || height === undefined || Math.abs(height - key.certificate.signedHeight) > CERT_WINDOW_BLOCKS) {
            const fields = receiptFieldsFor(params.deployment, { operator: params.operator, receiptKey: new Uint8Array(32), tag: input.tags[index], variant: message.variant,
              body: message.body, acceptedHeight: height ?? 0, disposition: input.disposition, duplicate: false })
            // Only a message that would have earned a receipt counts as one the node could not give.
            if (fields) metrics.count('hops.partner_receipts.uncertified')
            return null
          }
          const fields = receiptFieldsFor(params.deployment, { operator: params.operator, receiptKey: key.publicKey, tag: input.tags[index], variant: message.variant,
            body: message.body, acceptedHeight: height, disposition: input.disposition, duplicate: false })
          if (!fields) return null
          const receipt = signReceipt(params.deployment, fields, key.seed)
          metrics.count('hops.partner_receipts.signed')
          return receipt
        } catch (_error) {
          metrics.count('hops.partner_receipts.sign_failed')
          return null
        }
      })
    },
    height: () => params.height(),
    refresh,
    start() {
      if (timer) return
      void refresh()
      timer = setInterval(() => { void refresh() }, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}
