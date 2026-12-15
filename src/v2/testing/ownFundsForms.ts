import { createHash } from 'node:crypto'

/**
 * An independent encoding of the own-funds digest for tests: Buffer arithmetic and OpenSSL's SHA-256, none of the
 * production encoder (node/attestation.ts). It builds the v3 digest of D12c and every form the contract's
 * documentation lists as refused (docs/relayer-nodes.md, "Own-funds returns": the v1 digest of the D12 build, the v2
 * digest of the D12b build and the half-way forms), from any fields, so a test can show what an earlier or a
 * half-way encoder would answer and that this software's encoder is none of them.
 */
export type OwnFundsFormFields = {
  chainId: string
  proxyContract: string
  node: string
  subwallet: string
  coins: Array<{ denom: string; amount: string }>
  /** 64 hex characters each. */
  reserveCommitment: string
  controlNullifier: string
  root: string
  expiryHeight: number
}

type Slot = 'commitment' | 'nullifier' | 'root'
const FORMS = {
  /** D12c: the digest the contract checks. */
  v3: { domain: 'redacted-own-funds-return-v3', slots: ['commitment', 'nullifier', 'root'] },
  /** The D12b build's digest (no root). */
  v2: { domain: 'redacted-own-funds-return-v2', slots: ['commitment', 'nullifier'] },
  /** The D12 build's digest (neither the control nullifier nor the root). */
  v1: { domain: 'redacted-own-funds-return-v1', slots: ['commitment'] },
  v3_without_root: { domain: 'redacted-own-funds-return-v3', slots: ['commitment', 'nullifier'] },
  v3_without_nullifier: { domain: 'redacted-own-funds-return-v3', slots: ['commitment', 'root'] },
  v2_with_root: { domain: 'redacted-own-funds-return-v2', slots: ['commitment', 'nullifier', 'root'] },
  root_before_nullifier: { domain: 'redacted-own-funds-return-v3', slots: ['commitment', 'root', 'nullifier'] },
} as const satisfies Record<string, { domain: string; slots: readonly Slot[] }>
export type OwnFundsForm = keyof typeof FORMS
export const OWN_FUNDS_FORMS = Object.keys(FORMS) as OwnFundsForm[]

export const ownFundsFormDigest = (fields: OwnFundsFormFields, form: OwnFundsForm): string => {
  const string = (value: string) => {
    const bytes = Buffer.from(value, 'utf8')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(bytes.length)
    return Buffer.concat([length, bytes])
  }
  const amount = (value: string) => {
    const out = Buffer.alloc(16)
    let rest = BigInt(value)
    for (let index = 15; index >= 0; index--) {
      out[index] = Number(rest & 0xffn)
      rest >>= 8n
    }
    return out
  }
  const count = Buffer.alloc(4)
  count.writeUInt32BE(fields.coins.length)
  const expiry = Buffer.alloc(8)
  expiry.writeBigUInt64BE(BigInt(fields.expiryHeight))
  const value: Record<Slot, Buffer> = {
    commitment: Buffer.from(fields.reserveCommitment, 'hex'), nullifier: Buffer.from(fields.controlNullifier, 'hex'), root: Buffer.from(fields.root, 'hex'),
  }
  const { domain, slots } = FORMS[form]
  return createHash('sha256').update(Buffer.concat([
    string(domain), string(fields.chainId), string(fields.proxyContract), string(fields.node), string(fields.subwallet),
    count, ...fields.coins.flatMap(coin => [string(coin.denom), amount(coin.amount)]),
    ...slots.map(slot => value[slot]), expiry,
  ])).digest('hex')
}
