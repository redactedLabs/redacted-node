import { concatBytes } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { sha256 } from '../primitives/hash'

/**
 * Verification receipts (errata E-20 with E-20a, WP-C's C-receipts DRAFT 3 §2). The verifier keeps one per
 * `(consumer, receipt_id)` after a successful `verify { …, consumer }`; the proxy computes the same id from the key it selects
 * and the public inputs it builds, and consumes it once.
 *
 * `receipt_id = SHA-256(u16_be(vk_id) ‖ public_inputs ‖ consumer)`, the consumer as the UTF-8 bytes of its canonical
 * address; for the aggregation verifier `SHA-256(u16_be(agg_vk_id) ‖ batch_digest ‖ consumer)`. The proof is not hashed: the
 * public inputs bind the whole action.
 */
export const RECEIPT_TTL_BLOCKS = 600

export const receiptId = (vkId: number, publicInputs: Uint8Array, consumer: string): Uint8Array =>
  sha256(concatBytes(new CE().u16(vkId).finish(), publicInputs, new TextEncoder().encode(consumer)))

export const aggReceiptId = (aggVkId: number, batchDigest: Uint8Array, consumer: string): Uint8Array =>
  receiptId(aggVkId, batchDigest, consumer)
