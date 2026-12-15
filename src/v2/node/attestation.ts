import { Secp256k1, Secp256k1Signature, sha256 } from '@cosmjs/crypto'
import { fromBase64, fromHex, toBase64, toHex } from '@cosmjs/encoding'

/**
 * Deposit attestations, byte for byte as the K contract verifies them
 * (contracts/proxy-v2/src/deposit_attestation.rs):
 *
 *   SHA-256(CanonicalEncoder(
 *     bytes "redacted-deposit-attestation-v1",
 *     str chain_id, str proxy_contract, str node_operator, str depositor,
 *     str denom, u128 amount, field commitment (32 bytes), u64 expiry_height))
 *
 * bytes/str are a u32 big-endian length followed by the bytes; integers are
 * big-endian. The signature is 64-byte compact secp256k1 `r || s` over that
 * digest with the node's registered 33-byte compressed key. The chain also
 * accepts high-S; this software only ever emits low-S.
 */
export const ATTESTATION_DOMAIN = 'redacted-deposit-attestation-v1'
/**
 * k-network: a node that screened without a live Ozone answer (degraded
 * mode) signs the same fields under this domain and sets `degraded: true`;
 * with node mimir `strict_screening` on, the contract refuses such deposits.
 */
export const DEGRADED_ATTESTATION_DOMAIN = 'redacted-deposit-attestation-degraded-v1'
/** The contract's limit (`MAX_ATTESTATION_VALIDITY_BLOCKS`). */
export const CONTRACT_MAX_ATTESTATION_VALIDITY_BLOCKS = 600
/** This software's limit (launch kit R3): expiry at most height + 300. */
export const NODE_MAX_ATTESTATION_VALIDITY_BLOCKS = 300

/** BN254 scalar field modulus; a commitment must be a canonical element below it. */
const SCALAR_MODULUS = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const MAX_U128 = (1n << 128n) - 1n
const MAX_U64 = (1n << 64n) - 1n

export type AttestationCoin = { denom: string; amount: string }
export type AttestationFields = {
  chainId: string
  proxyContract: string
  /** Operator address of the attesting node. */
  node: string
  depositor: string
  amount: AttestationCoin
  /** 64 lowercase hex characters (the contract's FieldElement encoding). */
  commitment: string
  expiryHeight: number
  /** k-network: screened in degraded mode; selects the degraded domain. */
  degraded?: boolean
}

/** Published test vector (docs/relayer-nodes.md; deposit_attestation.rs test). */
export const PUBLISHED_ATTESTATION_VECTOR: AttestationFields & { preimageHex: string; digestHex: string } = {
  chainId: 'thorchain-1',
  proxyContract: 'thor1proxy',
  node: 'thor1node',
  depositor: 'thor1depositor',
  amount: { denom: 'rune', amount: '100000000' },
  commitment: '0000000000000000000000000000000000000000000000000000000000000001',
  expiryHeight: 27_990_000,
  preimageHex: [
    '0000001f72656461637465642d6465706f7369742d6174746573746174696f6e2d7631',
    '0000000b74686f72636861696e2d31',
    '0000000a74686f723170726f7879',
    '0000000974686f72316e6f6465',
    '0000000e74686f72316465706f7369746f72',
    '0000000472756e65',
    '00000000000000000000000005f5e100',
    '0000000000000000000000000000000000000000000000000000000000000001',
    '0000000001ab17f0',
  ].join(''),
  digestHex: '38543a636d0d876790cdcc3815d6f6419fe7ea9c95a0313815bf4e1487dda635',
}
/** The same fields under the degraded domain (k-network deposit_attestation.rs test). */
export const PUBLISHED_DEGRADED_ATTESTATION_DIGEST = '1dae33efb577e34196faba6336cd3e2488e45be649d40cd19fd4749e29673d3e'

/** A canonical commitment: 64 lowercase hex characters below the BN254 modulus. */
export const isCanonicalCommitment = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && BigInt(`0x${value}`) < SCALAR_MODULUS

const bytesOf = (value: string): Uint8Array => new TextEncoder().encode(value)

const u32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, value, false)
  return out
}

const bigEndian = (value: bigint, length: number): Uint8Array => {
  const out = new Uint8Array(length)
  let rest = value
  for (let index = length - 1; index >= 0; index--) {
    out[index] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return out
}

const lengthPrefixed = (bytes: Uint8Array): Uint8Array[] => {
  if (bytes.length > 0xffffffff) throw new Error('Attestation field is too long')
  return [u32(bytes.length), bytes]
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const u128 = (value: string): bigint => {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(value)) throw new Error('Invalid attestation amount')
  const parsed = BigInt(value)
  if (parsed > MAX_U128) throw new Error('Invalid attestation amount')
  return parsed
}

/** The exact bytes the contract hashes. */
export const attestationPreimage = (fields: AttestationFields): Uint8Array => {
  for (const [name, value] of Object.entries({
    chainId: fields.chainId, proxyContract: fields.proxyContract, node: fields.node,
    depositor: fields.depositor, denom: fields.amount?.denom,
  })) {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid attestation ${name}`)
  }
  if (!isCanonicalCommitment(fields.commitment)) throw new Error('Invalid attestation commitment')
  if (!Number.isSafeInteger(fields.expiryHeight) || fields.expiryHeight < 0 || BigInt(fields.expiryHeight) > MAX_U64) {
    throw new Error('Invalid attestation expiry height')
  }
  return concat([
    ...lengthPrefixed(bytesOf(fields.degraded ? DEGRADED_ATTESTATION_DOMAIN : ATTESTATION_DOMAIN)),
    ...lengthPrefixed(bytesOf(fields.chainId)),
    ...lengthPrefixed(bytesOf(fields.proxyContract)),
    ...lengthPrefixed(bytesOf(fields.node)),
    ...lengthPrefixed(bytesOf(fields.depositor)),
    ...lengthPrefixed(bytesOf(fields.amount.denom)),
    bigEndian(u128(fields.amount.amount), 16),
    fromHex(fields.commitment),
    bigEndian(BigInt(fields.expiryHeight), 8),
  ])
}

export const attestationDigest = (fields: AttestationFields): Uint8Array => sha256(attestationPreimage(fields))

/** The published vector must reproduce; anything else means a broken encoder. */
export const assertPublishedAttestationVector = (): void => {
  const vector = PUBLISHED_ATTESTATION_VECTOR
  if (toHex(attestationPreimage(vector)) !== vector.preimageHex ||
      toHex(attestationDigest(vector)) !== vector.digestHex ||
      toHex(attestationDigest({ ...vector, degraded: true })) !== PUBLISHED_DEGRADED_ATTESTATION_DIGEST) {
    throw new Error('Deposit attestation encoding does not match the published vector')
  }
}

/** A 32-byte secp256k1 private key given as 64 lowercase hex characters. */
export const parseAttestationPrivateKey = (value: string | undefined): Uint8Array => {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid node attestation key')
  const key = fromHex(value)
  const scalar = BigInt(`0x${value}`)
  if (scalar === 0n || scalar >= SECP256K1_ORDER) throw new Error('Invalid node attestation key')
  return key
}

/** The 33-byte compressed public key the node registers on chain. */
export const attestationPublicKey = async (privateKey: Uint8Array): Promise<Uint8Array> =>
  Secp256k1.compressPubkey((await Secp256k1.makeKeypair(privateKey)).pubkey)

/** A registered key as the contract accepts it: 33 bytes, 0x02 or 0x03 prefix. */
export const isAttestationPublicKey = (value: Uint8Array): boolean =>
  value.length === 33 && (value[0] === 0x02 || value[0] === 0x03)

export const parseAttestationPublicKey = (base64: unknown): Uint8Array => {
  if (typeof base64 !== 'string') throw new Error('Invalid attestation public key')
  let key: Uint8Array
  try { key = fromBase64(base64) } catch (_error) { throw new Error('Invalid attestation public key') }
  if (toBase64(key) !== base64 || !isAttestationPublicKey(key)) throw new Error('Invalid attestation public key')
  return key
}

/** Compact `r || s`, always low-S. */
export const signAttestationDigest = async (digest: Uint8Array, privateKey: Uint8Array): Promise<Uint8Array> => {
  if (digest.length !== 32) throw new Error('An attestation digest has 32 bytes')
  const signature = await Secp256k1.createSignature(digest, privateKey)
  const r = signature.r(32)
  let s = BigInt(`0x${toHex(signature.s(32))}`)
  if (s > SECP256K1_ORDER / 2n) s = SECP256K1_ORDER - s
  return concat([r, bigEndian(s, 32)])
}

/** Verification as the chain does it (any S), for self-checks and tests. */
export const verifyAttestationSignature = async (
  digest: Uint8Array, signature: Uint8Array, publicKey: Uint8Array,
): Promise<boolean> => {
  if (digest.length !== 32 || signature.length !== 64 || !isAttestationPublicKey(publicKey)) return false
  try {
    return await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), digest, publicKey)
  } catch (_error) {
    return false
  }
}

/**
 * Own-funds attestations (D12, v3 since D12c), byte for byte as the K contract
 * verifies them (contracts/proxy-v2/src/own_funds.rs): an active node's
 * statement that the coins a Spending account returns into the Reserve are its
 * own value, so the return skips the admission window.
 *
 *   SHA-256(CanonicalEncoder(
 *     bytes "redacted-own-funds-return-v3",
 *     str chain_id, str proxy_contract, str node_operator, str subwallet,
 *     u32 coin count, then per coin (sorted by denomination bytes, unique,
 *       non-zero): str denom, u128 amount,
 *     field reserve_commitment (32 bytes),
 *     field control_nullifier (32 bytes: the shield's `nullifier`, D12b),
 *     field root (32 bytes: the shield's `root`, D12c),
 *     u64 expiry_height))
 *
 * Big-endian throughout, like the deposit attestation, whose key and code path
 * the contract uses to verify it; its own domain keeps either signature from
 * standing in for the other. The contract accepts only low-S here, which is
 * all this software emits. The contract computes the digest from the shield's
 * own `nullifier` and `root`, so an attestation fits only the one shield that
 * spends that control note under that root; the v1 digest of the D12 build
 * (domain `...-v1`, neither field) and the v2 digest of the D12b build (domain
 * `...-v2`, no root) are refused by the contract, and so is every half-way
 * form.
 */
export const OWN_FUNDS_DOMAIN = 'redacted-own-funds-return-v3'

export type OwnFundsFields = {
  chainId: string
  proxyContract: string
  /** Operator address of the attesting node. */
  node: string
  subwallet: string
  /** The coins entering the Reserve (a shield's amount): sorted by denomination bytes, unique, non-zero. */
  coins: AttestationCoin[]
  /** The new Reserve note's commitment: 64 lowercase hex characters (a canonical field element). */
  reserveCommitment: string
  /** The shield's `nullifier`, the sub-wallet control note it spends (D12b): 64 lowercase hex characters (a canonical field element). */
  controlNullifier: string
  /** The shield's `root`, the Merkle root its control proof uses (D12c): 64 lowercase hex characters (a canonical field element). */
  root: string
  expiryHeight: number
}

/** Published test vectors (docs/relayer-nodes.md, "Own-funds returns"; own_funds.rs tests, v3). */
export const PUBLISHED_OWN_FUNDS_VECTOR: OwnFundsFields & { preimageHex: string; digestHex: string } = {
  chainId: 'thorchain-1',
  proxyContract: 'thor1proxy',
  node: 'thor1node',
  subwallet: 'thor1subwallet',
  coins: [{ denom: 'rune', amount: '500000000' }],
  reserveCommitment: '0000000000000000000000000000000000000000000000000000000000000001',
  controlNullifier: '0000000000000000000000000000000000000000000000000000000000000002',
  root: '0000000000000000000000000000000000000000000000000000000000000003',
  expiryHeight: 27_990_000,
  preimageHex: [
    '0000001c72656461637465642d6f776e2d66756e64732d72657475726e2d7633',
    '0000000b74686f72636861696e2d31',
    '0000000a74686f723170726f7879',
    '0000000974686f72316e6f6465',
    '0000000e74686f723173756277616c6c6574',
    '00000001',
    '0000000472756e65',
    '0000000000000000000000001dcd6500',
    '0000000000000000000000000000000000000000000000000000000000000001',
    '0000000000000000000000000000000000000000000000000000000000000002',
    '0000000000000000000000000000000000000000000000000000000000000003',
    '0000000001ab17f0',
  ].join(''),
  digestHex: '1a3b57ed724bd1e2bfaa9843aa2ebe560c9abb4ef2f59f18c99dfe9ef118a555',
}
/** The same fields with the coins `[7 btc-btc, 500000000 rune]` (own_funds.rs `the_coin_list_is_canonical`, v3). */
export const PUBLISHED_TWO_COIN_OWN_FUNDS_DIGEST = '4045cba74cac1e369cb2567134a85e08ba9bb6b272c9bfd8b2fa562a82bfbd40'
/**
 * The published negative vectors (docs/relayer-nodes.md): what an earlier or a
 * half-way encoder produces for the same one-coin fields. A signature over any
 * of them is refused by the contract, and a node whose encoder gives one of
 * them must not start.
 */
export const PUBLISHED_OWN_FUNDS_NEGATIVE_DIGESTS: Readonly<Record<string, string>> = {
  /** The D12b build's v2 digest (no root). */
  v2: 'e6f81ea095603ce26a89e72e8f01d04eb20df3e74a98a8809f25c2c1a05ae793',
  /** The D12 build's v1 digest (neither the control nullifier nor the root). */
  v1: '5df0fa91bd094851ab1c5994a62d42ddb87eb516ee49f30d7dcdfb3e77f583cd',
  /** The v3 domain without the root. */
  v3_without_root: '4d9eede4011c7c6e6e6f14d42c68c34aca846ff864d4ebbb5c0f80e8c8d49502',
  /** The v3 domain without the control nullifier. */
  v3_without_nullifier: '72a9301df8b2d59df98b153669c9e84a2f459549988d42bcd9a71a368e640075',
  /** The v2 domain with the root. */
  v2_with_root: '120752ef4e1c485b33b558357fe648d16ee057eb0238b00bf75c21b8ef91bf27',
  /** The v3 domain with the root before the control nullifier. */
  root_before_nullifier: 'cc353c428140f3ad11411de41dbadd3931aa4f9c4b43140f8804834fcd618cb5',
}

const compareBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))

/**
 * The contract's canonical coin list (`validate_coins`): at least one coin,
 * every denomination non-empty and every amount above zero, denominations
 * strictly ascending by their bytes (so unique).
 */
export const isCanonicalCoinList = (coins: unknown): coins is AttestationCoin[] =>
  Array.isArray(coins) && coins.length > 0 && coins.every((coin, index) =>
    !!coin && typeof coin === 'object' && typeof coin.denom === 'string' && coin.denom.length > 0 &&
    typeof coin.amount === 'string' && /^[1-9]\d{0,38}$/.test(coin.amount) && BigInt(coin.amount) <= MAX_U128 &&
    (index === 0 || compareBytes(coins[index - 1].denom, coin.denom) < 0))

/** The exact bytes the contract hashes for an own-funds attestation. */
export const ownFundsPreimage = (fields: OwnFundsFields): Uint8Array => {
  for (const [name, value] of Object.entries({
    chainId: fields.chainId, proxyContract: fields.proxyContract, node: fields.node, subwallet: fields.subwallet,
  })) {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid own-funds attestation ${name}`)
  }
  if (!isCanonicalCoinList(fields.coins)) throw new Error('Invalid own-funds attestation coins')
  if (!isCanonicalCommitment(fields.reserveCommitment)) throw new Error('Invalid own-funds attestation commitment')
  if (!isCanonicalCommitment(fields.controlNullifier)) throw new Error('Invalid own-funds attestation control nullifier')
  if (!isCanonicalCommitment(fields.root)) throw new Error('Invalid own-funds attestation root')
  if (!Number.isSafeInteger(fields.expiryHeight) || fields.expiryHeight < 0) throw new Error('Invalid own-funds attestation expiry height')
  return concat([
    ...lengthPrefixed(bytesOf(OWN_FUNDS_DOMAIN)),
    ...lengthPrefixed(bytesOf(fields.chainId)),
    ...lengthPrefixed(bytesOf(fields.proxyContract)),
    ...lengthPrefixed(bytesOf(fields.node)),
    ...lengthPrefixed(bytesOf(fields.subwallet)),
    u32(fields.coins.length),
    ...fields.coins.flatMap(coin => [...lengthPrefixed(bytesOf(coin.denom)), bigEndian(u128(coin.amount), 16)]),
    fromHex(fields.reserveCommitment),
    fromHex(fields.controlNullifier),
    fromHex(fields.root),
    bigEndian(BigInt(fields.expiryHeight), 8),
  ])
}

export const ownFundsDigest = (fields: OwnFundsFields): Uint8Array => sha256(ownFundsPreimage(fields))

/**
 * Both published v3 vectors must reproduce, and none of the published
 * negative vectors (an earlier or a half-way encoding of the same fields) may
 * come out; anything else means a broken encoder.
 */
export const assertPublishedOwnFundsVectors = (): void => {
  const vector = PUBLISHED_OWN_FUNDS_VECTOR
  const oneCoin = toHex(ownFundsDigest(vector))
  const twoCoins = toHex(ownFundsDigest({ ...vector, coins: [{ denom: 'btc-btc', amount: '7' }, ...vector.coins] }))
  if (toHex(ownFundsPreimage(vector)) !== vector.preimageHex || oneCoin !== vector.digestHex || twoCoins !== PUBLISHED_TWO_COIN_OWN_FUNDS_DIGEST) {
    throw new Error('Own-funds attestation encoding does not match the published vectors')
  }
  if (Object.values(PUBLISHED_OWN_FUNDS_NEGATIVE_DIGESTS).some(negative => negative === oneCoin || negative === twoCoins)) {
    throw new Error('Own-funds attestation encoding gives a published negative vector')
  }
}

/** The `own_funds` object of a `shield_from_subwallet` message. */
export type SignedOwnFundsAttestation = { node: string; expiry_height: number; signature: string }

/** Signs the own-funds digest with the registered key: compact `r || s`, low-S (the contract takes no other). */
export const signOwnFundsAttestation = async (fields: OwnFundsFields, privateKey: Uint8Array): Promise<SignedOwnFundsAttestation> => ({
  node: fields.node,
  expiry_height: fields.expiryHeight,
  signature: toBase64(await signAttestationDigest(ownFundsDigest(fields), privateKey)),
})

export type SignedDepositAttestation = { node: string; expiry_height: number; signature: string; degraded?: true }

/**
 * The `attestation` object of a `deposit` message. `degraded` appears only
 * when set, as the contract serializes it (omitted when false).
 */
export const signDepositAttestation = async (
  fields: AttestationFields, privateKey: Uint8Array,
): Promise<SignedDepositAttestation> => ({
  node: fields.node,
  expiry_height: fields.expiryHeight,
  signature: toBase64(await signAttestationDigest(attestationDigest(fields), privateKey)),
  ...(fields.degraded ? { degraded: true as const } : {}),
})
