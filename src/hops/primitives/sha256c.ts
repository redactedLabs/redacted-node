/**
 * The SHA-256 compression function alone (FIPS 180-4 §6.2.2), for the compression domains `C_x` (spec §2.3) and the
 * SHA2 tweakable hashes of SLH-DSA (FIPS 205 §11.2), which hash a fixed first block `PK.seed ‖ 0^(64−n)` and then
 * one short block: that first block's chaining value is computed once per key (a midstate) and every call after it
 * is one compression.
 *
 * Words are unsigned 32-bit values in `Uint32Array`s; bytes are big-endian. Not constant time with respect to the
 * data (JavaScript gives no such guarantee); node secrets are hashed inside the separate signer process only.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** The SHA-256 initial hash value H(0). */
export const SHA256_IV: Readonly<Uint32Array> = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

const W = new Uint32Array(64)

/**
 * One compression: `out = Compress(cv, block[offset .. offset + 64])`. `out` may be `cv` itself. Synchronous and
 * single-threaded, so the shared schedule array is safe.
 */
export const compressInto = (out: Uint32Array, cv: Readonly<Uint32Array>, block: Uint8Array, offset = 0): void => {
  for (let index = 0; index < 16; index++) {
    const at = offset + 4 * index
    W[index] = (block[at] << 24) | (block[at + 1] << 16) | (block[at + 2] << 8) | block[at + 3]
  }
  for (let index = 16; index < 64; index++) {
    const w15 = W[index - 15]
    const w2 = W[index - 2]
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
    W[index] = (W[index - 16] + s0 + W[index - 7] + s1) | 0
  }
  let a = cv[0] | 0
  let b = cv[1] | 0
  let c = cv[2] | 0
  let d = cv[3] | 0
  let e = cv[4] | 0
  let f = cv[5] | 0
  let g = cv[6] | 0
  let h = cv[7] | 0
  for (let index = 0; index < 64; index++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const ch = (e & f) ^ (~e & g)
    const t1 = (h + s1 + ch + K[index] + W[index]) | 0
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const maj = (a & b) ^ (a & c) ^ (b & c)
    const t2 = (s0 + maj) | 0
    h = g
    g = f
    f = e
    e = (d + t1) | 0
    d = c
    c = b
    b = a
    a = (t1 + t2) | 0
  }
  out[0] = cv[0] + a
  out[1] = cv[1] + b
  out[2] = cv[2] + c
  out[3] = cv[3] + d
  out[4] = cv[4] + e
  out[5] = cv[5] + f
  out[6] = cv[6] + g
  out[7] = cv[7] + h
}

/** `Compress(cv, block)` as a new state. */
export const compress = (cv: Readonly<Uint32Array>, block: Uint8Array): Uint32Array => {
  if (block.length !== 64) throw new Error('A compression block is 64 bytes')
  const out = new Uint32Array(8)
  compressInto(out, cv, block)
  return out
}

/** The state as 32 big-endian bytes. */
export const stateBytes = (state: Readonly<Uint32Array>, length = 32): Uint8Array => {
  const out = new Uint8Array(32)
  for (let index = 0; index < 8; index++) {
    const word = state[index]
    out[4 * index] = word >>> 24
    out[4 * index + 1] = (word >>> 16) & 0xff
    out[4 * index + 2] = (word >>> 8) & 0xff
    out[4 * index + 3] = word & 0xff
  }
  return length === 32 ? out : out.slice(0, length)
}

/** Eight big-endian words of a 32-byte value. */
export const bytesToWords = (bytes: Uint8Array): Uint32Array => {
  if (bytes.length !== 32) throw new Error('Expected 32 bytes')
  const out = new Uint32Array(8)
  for (let index = 0; index < 8; index++) {
    out[index] = (bytes[4 * index] << 24) | (bytes[4 * index + 1] << 16) | (bytes[4 * index + 2] << 8) | bytes[4 * index + 3]
  }
  return out
}

/**
 * SHA-256 of `prefixBlocks · 64` bytes already absorbed into `midstate`, followed by `tail` (any length), with the
 * standard padding for the whole message. The result is the full 32-byte digest.
 */
export const sha256FromMidstate = (midstate: Readonly<Uint32Array>, prefixBlocks: number, tail: Uint8Array): Uint8Array => {
  const total = prefixBlocks * 64 + tail.length
  const padded = new Uint8Array(Math.ceil((tail.length + 9) / 64) * 64)
  padded.set(tail)
  padded[tail.length] = 0x80
  const bits = BigInt(total) * 8n
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Number(bits >> 32n))
  view.setUint32(padded.length - 4, Number(bits & 0xffffffffn))
  const state = new Uint32Array(midstate)
  for (let offset = 0; offset < padded.length; offset += 64) compressInto(state, state, padded, offset)
  return stateBytes(state)
}
