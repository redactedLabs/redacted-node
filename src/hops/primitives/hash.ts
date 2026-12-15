import { createHash, createHmac, hkdfSync } from 'node:crypto'

import { CE } from './ce'
import { compress, compressInto, SHA256_IV, stateBytes } from './sha256c'

/** SHA-256 of `data` (FIPS 180-4). */
export const sha256 = (...parts: Uint8Array[]): Uint8Array => {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return new Uint8Array(hash.digest())
}

export const sha512 = (...parts: Uint8Array[]): Uint8Array => {
  const hash = createHash('sha512')
  for (const part of parts) hash.update(part)
  return new Uint8Array(hash.digest())
}

export const hmac = (algorithm: 'sha256' | 'sha512', key: Uint8Array, ...parts: Uint8Array[]): Uint8Array => {
  const mac = createHmac(algorithm, key)
  for (const part of parts) mac.update(part)
  return new Uint8Array(mac.digest())
}

/**
 * The compression domains of spec §2.3: `C_x(L ‖ R) = Compress(IV_x, L ‖ R)` with `IV_x = Compress(IV, TB(tag_x))`
 * and `TB(tag) = ASCII(tag) ‖ 0^(64 − len(tag))`. The 24 tags of the spec's table and the two of errata E-22 (`C_nn`) and E-23
 * (`C_ck`); nothing else is a domain.
 */
export const C_TAGS = {
  a: 'hops/v1/c/owner-a',
  nk: 'hops/v1/c/nullifier-key',
  ls: 'hops/v1/c/queue-salt',
  g: 'hops/v1/c/device',
  hd: 'hops/v1/c/home',
  rd: 'hops/v1/c/rescue',
  dst: 'hops/v1/c/destinations',
  r: 'hops/v1/c/rules',
  w: 'hops/v1/c/w',
  q: 'hops/v1/c/q',
  pk: 'hops/v1/c/pk',
  in: 'hops/v1/c/inner',
  val: 'hops/v1/c/value',
  cm: 'hops/v1/c/commitment',
  nf: 'hops/v1/c/nullifier',
  node: 'hops/v1/c/tree-node',
  hl: 'hops/v1/c/home-link',
  hc: 'hops/v1/c/home-claim',
  rho: 'hops/v1/c/rho',
  bind: 'hops/v1/c/ctx-bind',
  pad: 'hops/v1/c/padding',
  sn: 'hops/v1/c/slot-node',
  ad: 'hops/v1/c/account-dest',
  an: 'hops/v1/c/attest-node',
  /** Errata E-22: the note's nullifier input `C_nn(rho ‖ cm)`. */
  nn: 'hops/v1/c/nullifier-note',
  /** Errata E-23: the change key `ck = C_ck(sk ‖ 0^32)`. */
  ck: 'hops/v1/c/change-key',
} as const

export type Domain = keyof typeof C_TAGS

/** The chaining values printed in the spec's table (§2.3), checked against the computed ones at load (see below). */
export const SPEC_DOMAIN_IVS: Readonly<Record<Domain, string>> = {
  a: 'ae0879c7bac50d9719b4359e81a3affd11da79aedc30f364c71a20bd8b4a894c',
  nk: '606af082cb7397b6c461258f783cfa49dde825187d3f4534279d7cbb01468805',
  ls: 'bc9ca09297c9fad7537420d153bf3d6635e9dedcfa85d059a47efa26b4cf6cae',
  g: '46ff88bfead43b6481c0993201105e80fe13ef62abde4281e6842c816f6683f4',
  hd: '708435c4ee064e706b43de3e1f9e2fdc37a6c49f41d68addd95cad0e197c6557',
  rd: '7e54f33084d62e4f300fa0ff164100adc2c5efe7f4795affaf52b12942072cfa',
  dst: 'e2c691b805bb1d644fd67855178b7105624ca091c44be179dcb51f0b622bae07',
  r: 'ffd316e591117c4156882178bdac6b95c82a09eaeaa090c69b627dd85617f956',
  w: 'dd1296b36af86d2e56dac292b0938cda3b4a125a04d160ee263b62b3686224e0',
  q: 'ebcffdfa27fcc1e99e89c0a43ef7cb316eb31bcc33baf3f03f85d57b62bc5200',
  pk: '05b2009924dc48d75ff7305cdb39f0d459537dac1c8115d37d388e529f66ca34',
  in: 'a166981588f8dc3acc81c89a0750c4c79736cdd1a2aab38bb01051764c8f3339',
  val: '3cbd999bce97c8f3373cf862647362d561a7ccb7a482342f334351733dd28c7c',
  cm: 'c7ab12dfe02b75d4c43fec6c775777b015466b9a9d0284cb4126270b64c098e7',
  nf: 'b40b983022a32787710b0f9910b9215c8a8006e69604541fed364ad9364babd8',
  node: '83971cc65ca9a3a02d8a3c8534a4de8202d81c0ab4355187008d51f2810b24a5',
  hl: 'b9e37d6938e402748ba6196c18336b18144d925531015f3cd5c4915c9feb60b6',
  hc: 'b2ade737894b2b1a921f4e6e53a06086d3cd5c0383336db175cca6283b5c8ebb',
  rho: 'ec049e2cb894822ab81e16facc70d098b7e0e3e75c5c260ea08f07739cfe0676',
  bind: '6cc7389c58ef134544bc5db4aad5b795a6eacc8e0e47299999c197c81a866520',
  pad: 'b55b344e74d214ba2dfdb55d807834e52a34f88765bb7082aa40f0e4df1be10c',
  sn: 'f8ef908cc10d72874438919329bece9325fe4d54d33e493a36872446d447b657',
  ad: '5b30e913b33b17f9df3608fb05e7079408948b6afc727ed2bcbd16ae7fa04ac0',
  an: '741b68a764588bb74d2ed2832655c984dba3a7bb3e14a159918346eb632b83cf',
  nn: 'e1c832040ae657593e1b77b79e3d222ff5897d3248a6d40cf71fb4d8524497f8',
  ck: '324fca35f2b7ade45af8261741e5551a6e46b55e5c315d64f7b9e3aa9f2cb6a0',
}

/** `TB(tag)`: the tag's ASCII bytes padded with zeros to one 64-byte block. */
export const tagBlock = (tag: string): Uint8Array => {
  if (!tag.startsWith('hops/v1/c/') || tag.length < 1 || tag.length > 48 || !/^[\x01-\x7f]+$/.test(tag)) {
    throw new Error('Invalid compression tag')
  }
  const block = new Uint8Array(64)
  for (let index = 0; index < tag.length; index++) block[index] = tag.charCodeAt(index)
  return block
}

const ivCache = new Map<Domain, Uint32Array>()

export const domainIv = (domain: Domain): Readonly<Uint32Array> => {
  let iv = ivCache.get(domain)
  if (!iv) {
    const tag = C_TAGS[domain]
    if (tag === undefined) throw new Error('Unknown compression domain')
    iv = compress(SHA256_IV, tagBlock(tag))
    if (Buffer.from(stateBytes(iv)).toString('hex') !== SPEC_DOMAIN_IVS[domain]) {
      throw new Error('Compression domain IV differs from the spec table')
    }
    ivCache.set(domain, iv)
  }
  return iv
}

const block = new Uint8Array(64)
const state = new Uint32Array(8)

/** `C_x(left ‖ right)`: one compression under the domain's chaining value; left and right are 32 bytes each. */
export const C = (domain: Domain, left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.length !== 32 || right.length !== 32) throw new Error('A compression domain takes two 32-byte halves')
  block.set(left, 0)
  block.set(right, 32)
  compressInto(state, domainIv(domain), block)
  return stateBytes(state)
}

/** `H(domain, fields) = SHA-256(str(domain) ‖ CE(fields))` (spec §2.4). */
export const H = (domain: string, fields?: CE): Uint8Array => {
  const prefix = new CE().str(domain).finish()
  return sha256(prefix, fields ? fields.finish() : new Uint8Array(0))
}

export const addr32 = (address: string): Uint8Array => H('hops/v1/addr', new CE().str(address))
export const denom32 = (denom: string): Uint8Array => H('hops/v1/denom', new CE().str(denom))
/** `deployment_id = H("hops/v1/deployment", str(chain_id_at_instantiation) ‖ str(proxy_address))`. */
export const deploymentId = (chainId: string, proxy: string): Uint8Array => H('hops/v1/deployment', new CE().str(chainId).str(proxy))

/**
 * `KDF(ikm, label [‖ u32(i)], L)` = HKDF-SHA-512 with `salt = deployment_id` (spec §2.5). The node uses it only to
 * reproduce the vectors' keys (`hops/v1/kdf/node-attest`, `hops/v1/kdf/node-operator`); real node keys come from fresh
 * randomness (§8.1).
 */
export const kdf = (ikm: Uint8Array, label: string, length: number, salt: Uint8Array, index?: number): Uint8Array => {
  const info = index === undefined ? Buffer.from(label, 'ascii') : Buffer.concat([Buffer.from(label, 'ascii'), Buffer.from(new CE().u32(index).finish())])
  return new Uint8Array(hkdfSync('sha512', ikm, salt, info, length))
}
