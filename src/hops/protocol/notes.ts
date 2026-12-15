import { bigEndian, concatBytes, MAX_U128 } from '../primitives/bytes'
import { CE } from '../primitives/ce'
import { addr32, C, denom32, H } from '../primitives/hash'

/**
 * Notes, nullifiers and the owner key tree (spec §3.6, §4.1-§4.3). The node never holds a note's secrets; it needs
 * these to check what it relays proof-free (a slot return's inner and value, an exit's opening and lineage), to verify
 * the spec vectors, and in the watchtower and forced-exit roles, which hold an owner's opening by the owner's choice.
 */

export const ZERO32: Uint8Array = new Uint8Array(32)
/** `ver`: hash suite 0x0001 (SHA-256 only), note format 0x0001 (reserve note). */
export const NOTE_VERSION_V1 = 0x00010001
export const STMT_FAST1 = 1
export const STMT_FAST2 = 2
export const STMT_SLOW1 = 3
export type StatementId = typeof STMT_FAST1 | typeof STMT_FAST2 | typeof STMT_SLOW1

/** Δ_slow per slow class (§1.5); the minimum 43,200 is above `N_FORCED + 2τ + 1` (obligation O2). */
export const SLOW_CLASS_BLOCKS: Readonly<Record<number, number>> = { 0: 43_200, 1: 100_800, 2: 201_600, 3: 432_000 }

/** `val = C_val(denom32 ‖ u128(amount) ‖ u32(ver) ‖ 0^12)` (§4.1). */
export const valueField = (denom32Bytes: Uint8Array, amount: bigint, version = NOTE_VERSION_V1): Uint8Array => {
  if (amount < 0n || amount > MAX_U128) throw new Error('Note amount out of range')
  const right = concatBytes(bigEndian(amount, 16), bigEndian(BigInt(version), 4), new Uint8Array(12))
  return C('val', denom32Bytes, right)
}

export const innerOf = (pk: Uint8Array, rho: Uint8Array): Uint8Array => C('in', pk, rho)
export const commitmentOf = (inner: Uint8Array, val: Uint8Array): Uint8Array => C('cm', inner, val)
/**
 * The note's nullifier (errata E-22, vectors `f9079f26…`): `nf = C_nf(nk ‖ C_nn(rho ‖ cm))`. It binds the note itself, so an
 * opening fixes its note's one nullifier (an exit, an audit and a canary registration recompute it over the `cm` the opening
 * reproduces).
 */
export const nullifierOf = (nk: Uint8Array, rho: Uint8Array, cm: Uint8Array): Uint8Array => C('nf', nk, C('nn', rho, cm))
/**
 * The nullifier key (errata G-5, freeze 3 v1.2): `nk = C_nk(a ‖ 0^32)`, bound to `a` and so to `pk`, so an owner opening fixes
 * the note's one real nullifier (an exit under a made-up `nk` fails `OpeningMismatch`).
 */
export const nullifierKeyOf = (a: Uint8Array): Uint8Array => C('nk', a, ZERO32)

/** The commitment the contract computes itself from a published inner and the coin (deposits and slot returns). */
export const commitmentOfCoin = (inner: Uint8Array, denom: string, amount: bigint): Uint8Array =>
  commitmentOf(inner, valueField(denom32(denom), amount))

/**
 * The deposit `rho` with the header generation first (errata E-7, bunker/freeze/D-vectors-changelog.md): without it a
 * counter reused under another generation gives the same `rho` and nullifier while the seen-inner rule misses it.
 */
export const rhoDeposit = (rk: Uint8Array, headerGeneration: number, deviceId: number, counter: number | bigint): Uint8Array =>
  C('rho', rk, H('hops/v1/rho/deposit', new CE().u32(headerGeneration).u32(deviceId).u64(counter)))

/** The change key (errata E-23): `ck = C_ck(sk ‖ 0^32)`. An exit or an audit reveals `a` and `nk`, never `ck`. */
export const changeKeyOf = (sk: Uint8Array): Uint8Array => C('ck', sk, ZERO32)

/**
 * A change note's `rho` (errata E-23, derived in the circuit): `C_rho(ck ‖ nf_a)` for one input, `C_rho(C_rho(ck ‖ nf_a) ‖ nf_b)`
 * for two. The former client rule (`hops/v1/rho/child`) is retired.
 */
export const rhoChange = (ck: Uint8Array, nfA: Uint8Array, nfB?: Uint8Array): Uint8Array => {
  const first = C('rho', ck, nfA)
  return nfB ? C('rho', first, nfB) : first
}

export const rhoSlot = (rk: Uint8Array, accountIndex: number, slotGeneration: number, k: number): Uint8Array =>
  C('rho', rk, H('hops/v1/rho/slot', new CE().u32(accountIndex).u32(slotGeneration).u32(k)))

/** The rules word (§3.8): eight big-endian words; v1 accepts version 1, mode 0 (OPEN), slow class 0-3, the rest zero. */
export const rulesWord = (slowClass: number): Uint8Array => {
  if (!(slowClass in SLOW_CLASS_BLOCKS)) throw new Error('Invalid slow class')
  return concatBytes(bigEndian(1n, 4), bigEndian(0n, 4), bigEndian(BigInt(slowClass), 4), new Uint8Array(20))
}

export const rulesValid = (rules: Uint8Array): boolean => {
  if (rules.length !== 32) return false
  const word = (index: number) => ((rules[4 * index] << 24) | (rules[4 * index + 1] << 16) | (rules[4 * index + 2] << 8) | rules[4 * index + 3]) >>> 0
  if (word(0) !== 1 || word(1) !== 0 || word(2) > 3) return false
  for (let index = 3; index < 8; index++) if (word(index) !== 0) return false
  return true
}

export const slowClassOf = (rules: Uint8Array): number => (rules[8] << 24 | rules[9] << 16 | rules[10] << 8 | rules[11]) >>> 0

/** `Hd = C_hd(addr32(home) ‖ hsalt)`. */
export const homeDigest = (home: string, hsalt: Uint8Array): Uint8Array => C('hd', addr32(home), hsalt)
/** `Rd = C_rd(rescue32 ‖ hsalt)`, `rescue32 = 0^32` when no rescue is set. */
export const rescueDigest = (rescue: string | undefined, hsalt: Uint8Array): Uint8Array =>
  C('rd', rescue ? addr32(rescue) : ZERO32, hsalt)

/** The owner opening an exit reveals (§6.6.5) and the watchtower's forced-exit job holds by the owner's choice. */
export type OwnerOpening = { a: Uint8Array; g: Uint8Array; v: Uint8Array; rules: Uint8Array; hd: Uint8Array; rd: Uint8Array; nk: Uint8Array; hsalt: Uint8Array }

/** `pk` from the opening (§3.6): Dst, R, W, Q, pk. */
export const ownerPk = (opening: Pick<OwnerOpening, 'a' | 'g' | 'v' | 'rules' | 'hd' | 'rd'>): Uint8Array => {
  const dst = C('dst', opening.hd, opening.rd)
  const r = C('r', opening.v, opening.rules)
  const w = C('w', dst, r)
  const q = C('q', opening.g, w)
  return C('pk', opening.a, q)
}

/** `hc = C_hc(C_hl(home32 ‖ lsalt) ‖ nf)`: what `queue_redirect_home` opens for a FAST item (§6.4). */
export const homeClaim = (home: string, lsalt: Uint8Array, nf: Uint8Array): Uint8Array => C('hc', C('hl', addr32(home), lsalt), nf)
