/**
 * The one seam to the node's own primitives (`src/hops/primitives`, `src/hops/protocol/deployment.ts`): the canonical encoding CE,
 * `H(domain, CE)`, the byte helpers and SLH-DSA-SHA2-128s. They have no dependency beyond `node:crypto`, so this package compiles them in
 * and every partner digest is byte for byte the node's encoding. A standalone copy of this package vendors exactly these files.
 */
export { CE, compareUtf8, isCanonicalCoins } from '../../../src/hops/primitives/ce'
export { H, sha256, deploymentId } from '../../../src/hops/primitives/hash'
export {
  fromHex, fromHex32, toHex, fromBase64, toBase64, concatBytes, equalBytes, isHex32, parseUint128, isU64Number, isRecord, MAX_U128, MAX_U64,
  utf8, readBigEndian,
} from '../../../src/hops/primitives/bytes'
export { SLH_DSA_SHA2_128S, slhVerify, slhSignDeterministic, slhKeygenFromSeeds } from '../../../src/hops/primitives/slhdsa'
export { deploymentOf, withPrefix } from '../../../src/hops/protocol/deployment'
export type { Deployment } from '../../../src/hops/protocol/deployment'
