import { createHash, Hash, randomBytes } from 'node:crypto'

import { concatBytes, equalBytes } from './bytes'
import { hmac, sha256, sha512 } from './hash'
import { compress, compressInto, sha256FromMidstate, SHA256_IV } from './sha256c'

/**
 * SLH-DSA (FIPS 205, August 2024) with the SHA2 parameter sets SLH-DSA-SHA2-128s (algorithm id 0x10, node attestation
 * keys and every 128s key the node checks) and SLH-DSA-SHA2-192s (0x11, node operator keys), as spec §2.6 uses them:
 *
 * - pure mode with an empty context string: the signed message is `M' = 0x00 ‖ 0x00 ‖ M`, and `M` is always the
 *   32-byte digest of a typed message (§7);
 * - public key `PK.seed ‖ PK.root` (32 bytes for 128s, 48 for 192s); signature `R ‖ SIG_FORS ‖ SIG_HT` (7,856 and
 *   16,224 bytes); any other length is invalid;
 * - key generation from seeds: `slh_keygen_internal(SK.seed, SK.prf, PK.seed)` (algorithm 18);
 * - hedged signing: `addrnd` is n fresh bytes from the OS CSPRNG, and `signHedged` verifies the signature before it
 *   returns it (fault attacks, 08 C-4). The deterministic variant (`opt_rand = PK.seed`) exists for the test vectors.
 *
 * Written from FIPS 205 algorithms 1-24 and §11.2 (the SHA2 tweakable hashes), checked against the spec vectors
 * (`attestation.json`: a full deterministic 128s signature; `signatures.json`: 128s and 192s signature hashes), which
 * the vector generator itself checked against OpenSSL. The SHA2 hashes that start with the block `PK.seed ‖ 0^(64−n)`
 * (F, PRF, and H and T of category 1) run from a midstate of that block: one compression per call.
 */

export type SlhParams = {
  name: 'SLH-DSA-SHA2-128s' | 'SLH-DSA-SHA2-192s'
  n: number; h: number; d: number; hp: number; a: number; k: number; lgw: number; m: number
  /** NIST security category: 1 uses SHA-256 throughout, 3 uses SHA-512 for H, T, H_msg and PRF_msg. */
  category: 1 | 3
  w: number; len1: number; len2: number; len: number
  sigBytes: number; pkBytes: number; skBytes: number
}

const params = (name: SlhParams['name'], n: number, h: number, d: number, hp: number, a: number, k: number, lgw: number,
  m: number, category: 1 | 3): SlhParams => {
  const w = 1 << lgw
  const len1 = Math.ceil((8 * n) / lgw)
  const len2 = Math.floor(Math.log2(len1 * (w - 1)) / lgw) + 1
  const len = len1 + len2
  return {
    name, n, h, d, hp, a, k, lgw, m, category, w, len1, len2, len,
    sigBytes: n + k * (a + 1) * n + (h + d * len) * n, pkBytes: 2 * n, skBytes: 4 * n,
  }
}

export const SLH_DSA_SHA2_128S = params('SLH-DSA-SHA2-128s', 16, 63, 7, 9, 12, 14, 4, 30, 1)
export const SLH_DSA_SHA2_192S = params('SLH-DSA-SHA2-192s', 24, 63, 7, 9, 14, 17, 4, 39, 3)

// ADRS types (FIPS 205 table 1).
const WOTS_HASH = 0
const WOTS_PK = 1
const TREE = 2
const FORS_TREE = 3
const FORS_ROOTS = 4
const WOTS_PRF = 5
const FORS_PRF = 6

/**
 * The address in its compressed form `ADRSc = ADRS[3] ‖ ADRS[8:16] ‖ ADRS[19] ‖ ADRS[20:32]` (22 bytes), the only form
 * the SHA2 parameter sets ever hash: layer (1 byte), tree (8), type (1), key pair (4), chain or tree height (4), hash
 * or tree index (4). The tree address of these sets is below 2^54, so its low 8 bytes are the whole value.
 */
class Adrs {
  readonly c = new Uint8Array(22)

  copy(): Adrs {
    const out = new Adrs()
    out.c.set(this.c)
    return out
  }

  setLayer(layer: number): void { this.c[0] = layer }

  setTree(tree: bigint): void {
    let rest = tree
    for (let index = 8; index >= 1; index--) {
      this.c[index] = Number(rest & 0xffn)
      rest >>= 8n
    }
  }

  setTypeAndClear(type: number): void {
    this.c[9] = type
    this.c.fill(0, 10, 22)
  }

  private set32(at: number, value: number): void {
    this.c[at] = value >>> 24
    this.c[at + 1] = (value >>> 16) & 0xff
    this.c[at + 2] = (value >>> 8) & 0xff
    this.c[at + 3] = value & 0xff
  }

  private get32(at: number): number {
    return ((this.c[at] << 24) | (this.c[at + 1] << 16) | (this.c[at + 2] << 8) | this.c[at + 3]) >>> 0
  }

  setKeyPair(value: number): void { this.set32(10, value) }
  getKeyPair(): number { return this.get32(10) }
  setChain(value: number): void { this.set32(14, value) }
  setTreeHeight(value: number): void { this.set32(14, value) }
  setHash(value: number): void { this.set32(18, value) }
  setTreeIndex(value: number): void { this.set32(18, value) }
  getTreeIndex(): number { return this.get32(18) }
}

/** One single-block SHA-256 call after the seed block: ADRSc ‖ M fixed in length, padding written once. */
class SingleBlock {
  readonly block = new Uint8Array(64)
  constructor(dataLength: number) {
    if (22 + dataLength + 9 > 64) throw new Error('SLH-DSA: data does not fit one block')
    this.block[22 + dataLength] = 0x80
    const bits = (64 + 22 + dataLength) * 8
    this.block[60] = bits >>> 24
    this.block[61] = (bits >>> 16) & 0xff
    this.block[62] = (bits >>> 8) & 0xff
    this.block[63] = bits & 0xff
  }
}

/** The tweakable hash functions of FIPS 205 §11.2 for one `PK.seed`. */
class Hashes {
  private readonly seedState: Uint32Array
  private readonly f: SingleBlock
  private readonly h?: SingleBlock
  private readonly seed512?: Hash
  private readonly state = new Uint32Array(8)

  constructor(private readonly p: SlhParams, private readonly pkSeed: Uint8Array) {
    const first = new Uint8Array(64)
    first.set(pkSeed)
    this.seedState = compress(SHA256_IV, first)
    this.f = new SingleBlock(p.n)
    if (p.category === 1) {
      this.h = new SingleBlock(2 * p.n)
    } else {
      const firstBig = new Uint8Array(128)
      firstBig.set(pkSeed)
      this.seed512 = createHash('sha512').update(firstBig)
    }
  }

  private truncInto(out: Uint8Array, outOffset: number): void {
    const n = this.p.n
    for (let index = 0; index < n; index += 4) {
      const word = this.state[index >>> 2]
      out[outOffset + index] = word >>> 24
      out[outOffset + index + 1] = (word >>> 16) & 0xff
      out[outOffset + index + 2] = (word >>> 8) & 0xff
      out[outOffset + index + 3] = word & 0xff
    }
  }

  /** F and PRF: `Trunc_n(SHA-256(PK.seed ‖ 0^(64−n) ‖ ADRSc ‖ M))`, M of n bytes (category 1 and 3 alike). */
  F(adrs: Adrs, m: Uint8Array, mOffset = 0, out: Uint8Array = new Uint8Array(this.p.n), outOffset = 0): Uint8Array {
    const block = this.f.block
    block.set(adrs.c, 0)
    for (let index = 0; index < this.p.n; index++) block[22 + index] = m[mOffset + index]
    compressInto(this.state, this.seedState, block)
    this.truncInto(out, outOffset)
    return out
  }

  PRF(adrs: Adrs, skSeed: Uint8Array): Uint8Array {
    return this.F(adrs, skSeed)
  }

  /** H: two n-byte inputs; SHA-256 in category 1 (one block), SHA-512 with a 128-byte seed block in category 3. */
  H(adrs: Adrs, left: Uint8Array, right: Uint8Array, out: Uint8Array = new Uint8Array(this.p.n)): Uint8Array {
    const n = this.p.n
    if (this.h) {
      const block = this.h.block
      block.set(adrs.c, 0)
      block.set(left.subarray(0, n), 22)
      block.set(right.subarray(0, n), 22 + n)
      compressInto(this.state, this.seedState, block)
      this.truncInto(out, 0)
      return out
    }
    const digest = this.seed512!.copy().update(adrs.c).update(left.subarray(0, n)).update(right.subarray(0, n)).digest()
    out.set(digest.subarray(0, n))
    return out
  }

  /** T_l: a long input (WOTS+ public values, FORS roots). */
  T(adrs: Adrs, m: Uint8Array): Uint8Array {
    const n = this.p.n
    if (this.p.category === 1) return sha256FromMidstate(this.seedState, 1, concatBytes(adrs.c, m)).slice(0, n)
    return new Uint8Array(this.seed512!.copy().update(adrs.c).update(m).digest().subarray(0, n))
  }
}

const mgf1 = (algorithm: 'sha256' | 'sha512', seed: Uint8Array, length: number): Uint8Array => {
  const parts: Uint8Array[] = []
  let total = 0
  for (let counter = 0; total < length; counter++) {
    const block = (algorithm === 'sha256' ? sha256 : sha512)(seed, Uint8Array.of(counter >>> 24, (counter >>> 16) & 0xff, (counter >>> 8) & 0xff, counter & 0xff))
    parts.push(block)
    total += block.length
  }
  return concatBytes(...parts).slice(0, length)
}

/** `base_2b(X, b, out_len)` (algorithm 4). */
const base2b = (x: Uint8Array, b: number, outLength: number): number[] => {
  let input = 0
  let bits = 0
  let total = 0
  const out: number[] = []
  const mask = (1 << b) - 1
  for (let index = 0; index < outLength; index++) {
    while (bits < b) {
      total = ((total << 8) + x[input++]) >>> 0
      bits += 8
    }
    bits -= b
    out.push((total >>> bits) & mask)
    // Keep `total` small: only the low `bits` bits matter from here on.
    total &= (1 << bits) - 1
  }
  return out
}

/** The engine of one parameter set with one `PK.seed`. */
class Engine {
  readonly hashes: Hashes
  private readonly chainBuffer: Uint8Array

  constructor(readonly p: SlhParams, readonly pkSeed: Uint8Array) {
    this.hashes = new Hashes(p, pkSeed)
    this.chainBuffer = new Uint8Array(p.n)
  }

  private wotsMessage(m: Uint8Array): number[] {
    const p = this.p
    const msg = base2b(m, p.lgw, p.len1)
    let checksum = 0
    for (const value of msg) checksum += p.w - 1 - value
    checksum <<= (8 - ((p.len2 * p.lgw) % 8)) % 8
    const checksumBytes = Math.ceil((p.len2 * p.lgw) / 8)
    const encoded = new Uint8Array(checksumBytes)
    for (let index = checksumBytes - 1, rest = checksum; index >= 0; index--, rest >>>= 8) encoded[index] = rest & 0xff
    return msg.concat(base2b(encoded, p.lgw, p.len2))
  }

  /** `chain(X, i, s)` (algorithm 5) into `out[outOffset..]`. */
  private chain(x: Uint8Array, xOffset: number, start: number, steps: number, adrs: Adrs, out: Uint8Array, outOffset: number): void {
    const n = this.p.n
    const tmp = this.chainBuffer
    for (let index = 0; index < n; index++) tmp[index] = x[xOffset + index]
    for (let j = start; j < start + steps; j++) {
      adrs.setHash(j)
      this.hashes.F(adrs, tmp, 0, tmp, 0)
    }
    out.set(tmp, outOffset)
  }

  /** `wots_pkGen` (algorithm 6). */
  wotsPkGen(skSeed: Uint8Array, adrs: Adrs): Uint8Array {
    const p = this.p
    const skAdrs = adrs.copy()
    skAdrs.setTypeAndClear(WOTS_PRF)
    skAdrs.setKeyPair(adrs.getKeyPair())
    const tmp = new Uint8Array(p.len * p.n)
    for (let index = 0; index < p.len; index++) {
      skAdrs.setChain(index)
      const sk = this.hashes.PRF(skAdrs, skSeed)
      adrs.setChain(index)
      this.chain(sk, 0, 0, p.w - 1, adrs, tmp, index * p.n)
    }
    const pkAdrs = adrs.copy()
    pkAdrs.setTypeAndClear(WOTS_PK)
    pkAdrs.setKeyPair(adrs.getKeyPair())
    return this.hashes.T(pkAdrs, tmp)
  }

  /** `wots_sign` (algorithm 7). */
  private wotsSign(m: Uint8Array, skSeed: Uint8Array, adrs: Adrs): Uint8Array {
    const p = this.p
    const msg = this.wotsMessage(m)
    const skAdrs = adrs.copy()
    skAdrs.setTypeAndClear(WOTS_PRF)
    skAdrs.setKeyPair(adrs.getKeyPair())
    const sig = new Uint8Array(p.len * p.n)
    for (let index = 0; index < p.len; index++) {
      skAdrs.setChain(index)
      const sk = this.hashes.PRF(skAdrs, skSeed)
      adrs.setChain(index)
      this.chain(sk, 0, 0, msg[index], adrs, sig, index * p.n)
    }
    return sig
  }

  /** `wots_pkFromSig` (algorithm 8). */
  private wotsPkFromSig(sig: Uint8Array, sigOffset: number, m: Uint8Array, adrs: Adrs): Uint8Array {
    const p = this.p
    const msg = this.wotsMessage(m)
    const tmp = new Uint8Array(p.len * p.n)
    for (let index = 0; index < p.len; index++) {
      adrs.setChain(index)
      this.chain(sig, sigOffset + index * p.n, msg[index], p.w - 1 - msg[index], adrs, tmp, index * p.n)
    }
    const pkAdrs = adrs.copy()
    pkAdrs.setTypeAndClear(WOTS_PK)
    pkAdrs.setKeyPair(adrs.getKeyPair())
    return this.hashes.T(pkAdrs, tmp)
  }

  /** `xmss_node` (algorithm 9), iteratively over the subtree's leaves. */
  xmssNode(skSeed: Uint8Array, index: number, height: number, adrs: Adrs): Uint8Array {
    const stack: Array<{ node: Uint8Array; height: number }> = []
    const first = index << height
    for (let leaf = first; leaf < first + (1 << height); leaf++) {
      adrs.setTypeAndClear(WOTS_HASH)
      adrs.setKeyPair(leaf)
      let node = this.wotsPkGen(skSeed, adrs)
      let nodeHeight = 0
      let nodeIndex = leaf
      while (stack.length && stack[stack.length - 1].height === nodeHeight) {
        const left = stack.pop()!
        nodeIndex >>>= 1
        nodeHeight++
        adrs.setTypeAndClear(TREE)
        adrs.setTreeHeight(nodeHeight)
        adrs.setTreeIndex(nodeIndex)
        node = this.hashes.H(adrs, left.node, node)
      }
      stack.push({ node, height: nodeHeight })
    }
    return stack[0].node
  }

  /** `xmss_sign` (algorithm 10). */
  private xmssSign(m: Uint8Array, skSeed: Uint8Array, index: number, adrs: Adrs): Uint8Array {
    const p = this.p
    const auth = new Uint8Array(p.hp * p.n)
    for (let j = 0; j < p.hp; j++) {
      const sibling = (index >>> j) ^ 1
      auth.set(this.xmssNode(skSeed, sibling, j, adrs), j * p.n)
    }
    adrs.setTypeAndClear(WOTS_HASH)
    adrs.setKeyPair(index)
    return concatBytes(this.wotsSign(m, skSeed, adrs), auth)
  }

  /** `xmss_pkFromSig` (algorithm 11). */
  private xmssPkFromSig(index: number, sig: Uint8Array, sigOffset: number, m: Uint8Array, adrs: Adrs): Uint8Array {
    const p = this.p
    adrs.setTypeAndClear(WOTS_HASH)
    adrs.setKeyPair(index)
    let node = this.wotsPkFromSig(sig, sigOffset, m, adrs)
    adrs.setTypeAndClear(TREE)
    adrs.setTreeIndex(index)
    const authOffset = sigOffset + p.len * p.n
    for (let k = 0; k < p.hp; k++) {
      adrs.setTreeHeight(k + 1)
      const sibling = sig.subarray(authOffset + k * p.n, authOffset + (k + 1) * p.n)
      if (((index >>> k) & 1) === 0) {
        adrs.setTreeIndex(adrs.getTreeIndex() >>> 1)
        node = this.hashes.H(adrs, node, sibling)
      } else {
        adrs.setTreeIndex((adrs.getTreeIndex() - 1) >>> 1)
        node = this.hashes.H(adrs, sibling, node)
      }
    }
    return node
  }

  /** `ht_sign` (algorithm 12). */
  htSign(m: Uint8Array, skSeed: Uint8Array, idxTree: bigint, idxLeaf: number): Uint8Array {
    const p = this.p
    const adrs = new Adrs()
    adrs.setTree(idxTree)
    let sigTmp = this.xmssSign(m, skSeed, idxLeaf, adrs)
    const parts: Uint8Array[] = [sigTmp]
    let root = this.xmssPkFromSig(idxLeaf, sigTmp, 0, m, adrs)
    let tree = idxTree
    for (let j = 1; j < p.d; j++) {
      const leaf = Number(tree & BigInt((1 << p.hp) - 1))
      tree >>= BigInt(p.hp)
      adrs.setLayer(j)
      adrs.setTree(tree)
      sigTmp = this.xmssSign(root, skSeed, leaf, adrs)
      parts.push(sigTmp)
      if (j < p.d - 1) root = this.xmssPkFromSig(leaf, sigTmp, 0, root, adrs)
    }
    return concatBytes(...parts)
  }

  /** `ht_verify` (algorithm 13). */
  htVerify(m: Uint8Array, sigHt: Uint8Array, idxTree: bigint, idxLeaf: number, pkRoot: Uint8Array): boolean {
    const p = this.p
    const step = (p.hp + p.len) * p.n
    const adrs = new Adrs()
    adrs.setTree(idxTree)
    let node = this.xmssPkFromSig(idxLeaf, sigHt, 0, m, adrs)
    let tree = idxTree
    for (let j = 1; j < p.d; j++) {
      const leaf = Number(tree & BigInt((1 << p.hp) - 1))
      tree >>= BigInt(p.hp)
      adrs.setLayer(j)
      adrs.setTree(tree)
      node = this.xmssPkFromSig(leaf, sigHt, j * step, node, adrs)
    }
    return equalBytes(node, pkRoot)
  }

  /** `fors_skGen` (algorithm 14). */
  private forsSkGen(skSeed: Uint8Array, adrs: Adrs, index: number): Uint8Array {
    const skAdrs = adrs.copy()
    skAdrs.setTypeAndClear(FORS_PRF)
    skAdrs.setKeyPair(adrs.getKeyPair())
    skAdrs.setTreeIndex(index)
    return this.hashes.PRF(skAdrs, skSeed)
  }

  /** `fors_node` (algorithm 15), iteratively over the subtree's leaves. */
  private forsNode(skSeed: Uint8Array, index: number, height: number, adrs: Adrs): Uint8Array {
    const stack: Array<{ node: Uint8Array; height: number }> = []
    const first = index * (1 << height)
    for (let leaf = first; leaf < first + (1 << height); leaf++) {
      const sk = this.forsSkGen(skSeed, adrs, leaf)
      adrs.setTreeHeight(0)
      adrs.setTreeIndex(leaf)
      let node = this.hashes.F(adrs, sk)
      let nodeHeight = 0
      let nodeIndex = leaf
      while (stack.length && stack[stack.length - 1].height === nodeHeight) {
        const left = stack.pop()!
        nodeIndex = Math.floor(nodeIndex / 2)
        nodeHeight++
        adrs.setTreeHeight(nodeHeight)
        adrs.setTreeIndex(nodeIndex)
        node = this.hashes.H(adrs, left.node, node)
      }
      stack.push({ node, height: nodeHeight })
    }
    return stack[0].node
  }

  /** `fors_sign` (algorithm 16). */
  forsSign(md: Uint8Array, skSeed: Uint8Array, adrs: Adrs): Uint8Array {
    const p = this.p
    const indices = base2b(md, p.a, p.k)
    const parts: Uint8Array[] = []
    for (let i = 0; i < p.k; i++) {
      parts.push(this.forsSkGen(skSeed, adrs, i * (1 << p.a) + indices[i]))
      for (let j = 0; j < p.a; j++) {
        const sibling = (indices[i] >>> j) ^ 1
        parts.push(this.forsNode(skSeed, i * (1 << (p.a - j)) + sibling, j, adrs))
      }
    }
    return concatBytes(...parts)
  }

  /** `fors_pkFromSig` (algorithm 17). */
  forsPkFromSig(sig: Uint8Array, md: Uint8Array, adrs: Adrs): Uint8Array {
    const p = this.p
    const n = p.n
    const indices = base2b(md, p.a, p.k)
    const roots = new Uint8Array(p.k * n)
    for (let i = 0; i < p.k; i++) {
      const base = i * (p.a + 1) * n
      adrs.setTreeHeight(0)
      adrs.setTreeIndex(i * (1 << p.a) + indices[i])
      let node = this.hashes.F(adrs, sig, base)
      for (let j = 0; j < p.a; j++) {
        const sibling = sig.subarray(base + (j + 1) * n, base + (j + 2) * n)
        adrs.setTreeHeight(j + 1)
        if (((indices[i] >>> j) & 1) === 0) {
          adrs.setTreeIndex(Math.floor(adrs.getTreeIndex() / 2))
          node = this.hashes.H(adrs, node, sibling)
        } else {
          adrs.setTreeIndex(Math.floor((adrs.getTreeIndex() - 1) / 2))
          node = this.hashes.H(adrs, sibling, node)
        }
      }
      roots.set(node, i * n)
    }
    const pkAdrs = adrs.copy()
    pkAdrs.setTypeAndClear(FORS_ROOTS)
    pkAdrs.setKeyPair(adrs.getKeyPair())
    return this.hashes.T(pkAdrs, roots)
  }
}

const hMsg = (p: SlhParams, r: Uint8Array, pkSeed: Uint8Array, pkRoot: Uint8Array, m: Uint8Array): Uint8Array => {
  const algorithm = p.category === 1 ? 'sha256' : 'sha512'
  const inner = (algorithm === 'sha256' ? sha256 : sha512)(r, pkSeed, pkRoot, m)
  return mgf1(algorithm, concatBytes(r, pkSeed, inner), p.m)
}

const prfMsg = (p: SlhParams, skPrf: Uint8Array, optRand: Uint8Array, m: Uint8Array): Uint8Array =>
  hmac(p.category === 1 ? 'sha256' : 'sha512', skPrf, optRand, m).slice(0, p.n)

/** Split `H_msg`'s digest into the FORS message, the tree index and the leaf index (algorithm 19, lines 7-12). */
const splitDigest = (p: SlhParams, digest: Uint8Array): { md: Uint8Array; idxTree: bigint; idxLeaf: number } => {
  const mdLength = Math.ceil((p.k * p.a) / 8)
  const treeLength = Math.ceil((p.h - p.h / p.d) / 8)
  const leafLength = Math.ceil(p.h / p.d / 8)
  const md = digest.slice(0, mdLength)
  let tree = 0n
  for (const byte of digest.subarray(mdLength, mdLength + treeLength)) tree = (tree << 8n) | BigInt(byte)
  tree &= (1n << BigInt(p.h - p.h / p.d)) - 1n
  let leaf = 0
  for (const byte of digest.subarray(mdLength + treeLength, mdLength + treeLength + leafLength)) leaf = (leaf << 8) | byte
  leaf &= (1 << (p.h / p.d)) - 1
  return { md, idxTree: tree, idxLeaf: leaf }
}

export type SlhKeyPair = {
  params: SlhParams
  /** `SK.seed ‖ SK.prf ‖ PK.seed ‖ PK.root` (4n bytes). Never logged, never sent. */
  secretKey: Uint8Array
  /** `PK.seed ‖ PK.root` (2n bytes). */
  publicKey: Uint8Array
}

/** `slh_keygen_internal(SK.seed, SK.prf, PK.seed)` (algorithm 18). */
export const slhKeygen = (p: SlhParams, skSeed: Uint8Array, skPrf: Uint8Array, pkSeed: Uint8Array): SlhKeyPair => {
  if (skSeed.length !== p.n || skPrf.length !== p.n || pkSeed.length !== p.n) throw new Error('SLH-DSA: seeds are n bytes each')
  const engine = new Engine(p, pkSeed)
  const adrs = new Adrs()
  adrs.setLayer(p.d - 1)
  const pkRoot = engine.xmssNode(skSeed, 0, p.hp, adrs)
  return { params: p, secretKey: concatBytes(skSeed, skPrf, pkSeed, pkRoot), publicKey: concatBytes(pkSeed, pkRoot) }
}

/** Key generation from `3n` bytes (`SK.seed ‖ SK.prf ‖ PK.seed`), as spec §2.6 splits a KDF output or fresh randomness. */
export const slhKeygenFromSeeds = (p: SlhParams, seeds: Uint8Array): SlhKeyPair => {
  if (seeds.length !== 3 * p.n) throw new Error('SLH-DSA: expected 3n seed bytes')
  return slhKeygen(p, seeds.slice(0, p.n), seeds.slice(p.n, 2 * p.n), seeds.slice(2 * p.n))
}

/** A key pair from its full secret key (4n bytes): the public key is the secret key's last 2n bytes. */
export const slhKeyPairFromSecret = (p: SlhParams, secretKey: Uint8Array): SlhKeyPair => {
  if (secretKey.length !== 4 * p.n) throw new Error('SLH-DSA: expected 4n secret key bytes')
  return { params: p, secretKey: Uint8Array.from(secretKey), publicKey: secretKey.slice(2 * p.n) }
}

/** `slh_sign_internal(M', SK, addrnd)` (algorithm 19); `addrnd` undefined is the deterministic variant. */
const signInternal = (p: SlhParams, message: Uint8Array, secretKey: Uint8Array, addrnd?: Uint8Array): Uint8Array => {
  const n = p.n
  if (secretKey.length !== 4 * n) throw new Error('SLH-DSA: invalid secret key length')
  const skSeed = secretKey.subarray(0, n)
  const skPrf = secretKey.subarray(n, 2 * n)
  const pkSeed = secretKey.subarray(2 * n, 3 * n)
  const pkRoot = secretKey.subarray(3 * n)
  if (addrnd !== undefined && addrnd.length !== n) throw new Error('SLH-DSA: addrnd is n bytes')
  const optRand = addrnd ?? pkSeed
  const r = prfMsg(p, skPrf, optRand, message)
  const digest = hMsg(p, r, pkSeed, pkRoot, message)
  const { md, idxTree, idxLeaf } = splitDigest(p, digest)
  const engine = new Engine(p, Uint8Array.from(pkSeed))
  const adrs = new Adrs()
  adrs.setTree(idxTree)
  adrs.setTypeAndClear(FORS_TREE)
  adrs.setKeyPair(idxLeaf)
  const sigFors = engine.forsSign(md, skSeed, adrs)
  const pkFors = engine.forsPkFromSig(sigFors, md, adrs)
  const sigHt = engine.htSign(pkFors, skSeed, idxTree, idxLeaf)
  const signature = concatBytes(r, sigFors, sigHt)
  if (signature.length !== p.sigBytes) throw new Error('SLH-DSA: internal signature length')
  return signature
}

/** `slh_verify_internal(M', SIG, PK)` (algorithm 20). */
const verifyInternal = (p: SlhParams, message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean => {
  const n = p.n
  if (signature.length !== p.sigBytes || publicKey.length !== 2 * n) return false
  const pkSeed = publicKey.subarray(0, n)
  const pkRoot = publicKey.subarray(n)
  const r = signature.subarray(0, n)
  const forsLength = p.k * (p.a + 1) * n
  const sigFors = signature.subarray(n, n + forsLength)
  const sigHt = signature.subarray(n + forsLength)
  const digest = hMsg(p, r, pkSeed, pkRoot, message)
  const { md, idxTree, idxLeaf } = splitDigest(p, digest)
  const engine = new Engine(p, Uint8Array.from(pkSeed))
  const adrs = new Adrs()
  adrs.setTree(idxTree)
  adrs.setTypeAndClear(FORS_TREE)
  adrs.setKeyPair(idxLeaf)
  const pkFors = engine.forsPkFromSig(sigFors, md, adrs)
  return engine.htVerify(pkFors, sigHt, idxTree, idxLeaf, pkRoot)
}

/** Pure SLH-DSA with the empty context: `M' = 0x00 ‖ 0x00 ‖ M` (algorithms 22 and 24). */
const pureMessage = (message: Uint8Array): Uint8Array => concatBytes(Uint8Array.of(0, 0), message)

/** Deterministic pure signing (`opt_rand = PK.seed`): the test vectors' variant. */
export const slhSignDeterministic = (p: SlhParams, message: Uint8Array, secretKey: Uint8Array): Uint8Array =>
  signInternal(p, pureMessage(message), secretKey)

/** Pure signing with the given `addrnd` (n bytes). */
export const slhSignWithRandomness = (p: SlhParams, message: Uint8Array, secretKey: Uint8Array, addrnd: Uint8Array): Uint8Array =>
  signInternal(p, pureMessage(message), secretKey, addrnd)

export const slhVerify = (p: SlhParams, message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean =>
  verifyInternal(p, pureMessage(message), signature, publicKey)

/**
 * Hedged signing as every protocol signer does it (spec §2.6, §8.1): fresh `addrnd` from the OS CSPRNG, then the
 * signature is verified under the key's own public key before it is released; a signature that does not verify
 * (a fault) is never returned.
 */
export const signHedged = (keys: SlhKeyPair, message: Uint8Array, random: (size: number) => Uint8Array = size => new Uint8Array(randomBytes(size))): Uint8Array => {
  if (message.length !== 32) throw new Error('SLH-DSA: protocol keys sign 32-byte digests only')
  const addrnd = random(keys.params.n)
  const signature = slhSignWithRandomness(keys.params, message, keys.secretKey, addrnd)
  if (!slhVerify(keys.params, message, signature, keys.publicKey)) throw new Error('SLH-DSA: a signature failed its own verification')
  return signature
}
