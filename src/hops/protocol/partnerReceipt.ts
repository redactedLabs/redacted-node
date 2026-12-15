/**
 * Partner receipts (partner-spec §5, node N1-N5): the node uses the shared format module of `tools/partner-verify` as it is, so every
 * tag, receipt and key certificate it makes is byte for byte what the client (C4) and `redacted-partner-verify` check
 * (`tools/partner-verify/vectors/partner-vectors.json`). The module imports only `node:crypto` and the node's own primitives.
 */
export {
  CERT_REFRESH_BLOCKS, CERT_WINDOW_BLOCKS, DISPOSITIONS, ed25519PublicKey, parseReceiptTags, RECEIPT_KEY_ROTATION_BLOCKS, receiptDigest,
  receiptFieldsFor, receiptKeyDigest, signReceipt, verifyCertificate, verifyReceiptSignature,
} from '../../../tools/partner-verify/src/format'
export type { Disposition, PartnerReceipt, ReceiptFields } from '../../../tools/partner-verify/src/format'
