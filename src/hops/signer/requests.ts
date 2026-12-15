import { fromHex32, isHex32, isRecord, toBase64, toHex } from '../primitives/bytes'
import { attestRootDigest, MAX_ATTESTATION_VALIDITY, MAX_ROOT_LEAVES, MAX_ROOTS_PER_BLOCK } from '../protocol/attestation'
import { Deployment } from '../protocol/deployment'
import { receiptKeyDigest } from '../protocol/partnerReceipt'
import { alarmDigest, challengeDigest, driveKeyDigest, heartbeatDigest, rejectDigest } from '../protocol/signed'

/**
 * What the node's hot key `attest_vk` signs (spec §7.2 rows 1 and 4-7, decision D11), as typed requests. The signer
 * builds every digest itself from these fields and its own deployment and operator: the process that asks never hands it
 * a raw 32-byte value, so it can obtain a signature over its own node's attestation roots, heartbeats, Alarm votes, reject
 * votes and challenges and over nothing else (§7.1: a key signs only its own types). And, off chain, over its own drive key (Stage B: the
 * key driver packages are sealed to), a type of its own tag that the proxy takes in no message; and its own partner receipt key
 * (partner-spec §5, `hops/v1/sig/node-receipt-key`: the Ed25519 key a partner receipt is signed with), likewise off chain.
 */
export type SignRequest =
  | { type: 'attest_root'; issueHeight: number; count: number; root: string }
  | { type: 'heartbeat'; signedHeight: number }
  | { type: 'alarm'; on: boolean; signedHeight: number }
  | { type: 'reject'; pendingId: number; reason: string; signedHeight: number }
  | { type: 'challenge'; itemId: number; signedHeight: number }
  | { type: 'drive_key'; driveKey: string; signedHeight: number }
  | { type: 'receipt_key'; receiptKey: string; signedHeight: number }

export type SignResult = { digest: string; signature: string }

export class SignRefusedError extends Error {
  constructor(readonly code: string) {
    super(`Signer refused: ${code}`)
    this.name = 'SignRefusedError'
  }
}

/** Free node challenges per node and 14,400 blocks (§1.5). */
export const NODE_CHALLENGES_PER_DAY = 5
export const DAY_BLOCKS = 14_400
const MAX_REASON_BYTES = 256
const height = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

export const parseSignRequest = (value: unknown): SignRequest => {
  if (!isRecord(value) || typeof value.type !== 'string') throw new SignRefusedError('invalid_request')
  const keys = Object.keys(value).sort().join(',')
  switch (value.type) {
    case 'attest_root':
      if (keys !== 'count,issueHeight,root,type' || !height(value.issueHeight) || !isHex32(value.root) || typeof value.count !== 'number' ||
          !Number.isSafeInteger(value.count) || value.count < 1 || value.count > MAX_ROOT_LEAVES) throw new SignRefusedError('invalid_request')
      return { type: 'attest_root', issueHeight: value.issueHeight, count: value.count, root: value.root }
    case 'heartbeat':
      if (keys !== 'signedHeight,type' || !height(value.signedHeight)) throw new SignRefusedError('invalid_request')
      return { type: 'heartbeat', signedHeight: value.signedHeight }
    case 'alarm':
      if (keys !== 'on,signedHeight,type' || typeof value.on !== 'boolean' || !height(value.signedHeight)) throw new SignRefusedError('invalid_request')
      return { type: 'alarm', on: value.on, signedHeight: value.signedHeight }
    case 'reject':
      if (keys !== 'pendingId,reason,signedHeight,type' || typeof value.pendingId !== 'number' || !Number.isSafeInteger(value.pendingId) ||
          value.pendingId < 0 || typeof value.reason !== 'string' || Buffer.byteLength(value.reason) > MAX_REASON_BYTES ||
          !height(value.signedHeight)) throw new SignRefusedError('invalid_request')
      return { type: 'reject', pendingId: value.pendingId, reason: value.reason, signedHeight: value.signedHeight }
    case 'challenge':
      if (keys !== 'itemId,signedHeight,type' || typeof value.itemId !== 'number' || !Number.isSafeInteger(value.itemId) || value.itemId < 0 ||
          !height(value.signedHeight)) throw new SignRefusedError('invalid_request')
      return { type: 'challenge', itemId: value.itemId, signedHeight: value.signedHeight }
    case 'drive_key':
      if (keys !== 'driveKey,signedHeight,type' || !isHex32(value.driveKey) || !height(value.signedHeight)) throw new SignRefusedError('invalid_request')
      return { type: 'drive_key', driveKey: value.driveKey, signedHeight: value.signedHeight }
    case 'receipt_key':
      if (keys !== 'receiptKey,signedHeight,type' || !isHex32(value.receiptKey) || !height(value.signedHeight)) throw new SignRefusedError('invalid_request')
      return { type: 'receipt_key', receiptKey: value.receiptKey, signedHeight: value.signedHeight }
    default:
      throw new SignRefusedError('invalid_request')
  }
}

export const digestOf = (deployment: Deployment, node: string, request: SignRequest): Uint8Array => {
  switch (request.type) {
    case 'attest_root': return attestRootDigest(deployment, node, request.issueHeight, request.count, fromHex32(request.root))
    case 'heartbeat': return heartbeatDigest(deployment, node, request.signedHeight)
    case 'alarm': return alarmDigest(deployment, node, request.on, request.signedHeight)
    case 'reject': return rejectDigest(deployment, node, request.pendingId, request.reason, request.signedHeight)
    case 'challenge': return challengeDigest(deployment, node, request.itemId, request.signedHeight)
    case 'drive_key': return driveKeyDigest(deployment, node, fromHex32(request.driveKey), request.signedHeight)
    case 'receipt_key': return receiptKeyDigest(deployment, node, fromHex32(request.receiptKey), request.signedHeight)
  }
}

/**
 * The signer's own rules, a second line behind the contract's: at most four roots per issue height and none older than
 * the attestation window; heartbeat and Alarm heights rise; one reject vote per pending entry and one challenge per item;
 * at most five challenges per 14,400 blocks; a drive key's and a receipt key's height never goes back. A process that asks for more is refused, whatever it claims.
 */
export const createSignPolicy = () => {
  const rootsPerHeight = new Map<number, number>()
  let highestIssue = 0
  let lastHeartbeat = 0
  let lastAlarm = 0
  let lastDriveKey = 0
  let lastReceiptKey = 0
  const rejects = new Set<number>()
  const challenges = new Set<number>()
  const challengesPerDay = new Map<number, number>()
  const trim = <K>(map: Map<K, unknown> | Set<K>, max: number) => {
    while (map.size > max) {
      const first = map.keys().next().value as K
      map.delete(first)
    }
  }
  return {
    /** Throws `SignRefusedError` when a request breaks a rule; records it when it passes. */
    admit(request: SignRequest): void {
      switch (request.type) {
        case 'attest_root': {
          if (request.issueHeight + MAX_ATTESTATION_VALIDITY < highestIssue) throw new SignRefusedError('root_too_old')
          const used = rootsPerHeight.get(request.issueHeight) ?? 0
          if (used >= MAX_ROOTS_PER_BLOCK) throw new SignRefusedError('too_many_roots')
          rootsPerHeight.set(request.issueHeight, used + 1)
          highestIssue = Math.max(highestIssue, request.issueHeight)
          for (const key of rootsPerHeight.keys()) if (key + MAX_ATTESTATION_VALIDITY < highestIssue) rootsPerHeight.delete(key)
          return
        }
        case 'heartbeat':
          if (request.signedHeight <= lastHeartbeat) throw new SignRefusedError('height_not_rising')
          lastHeartbeat = request.signedHeight
          return
        case 'alarm':
          if (request.signedHeight <= lastAlarm) throw new SignRefusedError('height_not_rising')
          lastAlarm = request.signedHeight
          return
        case 'drive_key':
          // The same height again is the same statement (a restart of the node); an older one would let a key that was rotated out look newer than it is.
          if (request.signedHeight < lastDriveKey) throw new SignRefusedError('height_not_rising')
          lastDriveKey = request.signedHeight
          return
        case 'receipt_key':
          // As the drive key: the same height again is the same statement; an older one would date a rotated-out key as newer.
          if (request.signedHeight < lastReceiptKey) throw new SignRefusedError('height_not_rising')
          lastReceiptKey = request.signedHeight
          return
        case 'reject':
          if (rejects.has(request.pendingId)) throw new SignRefusedError('already_voted')
          rejects.add(request.pendingId)
          trim(rejects, 100_000)
          return
        case 'challenge': {
          if (challenges.has(request.itemId)) throw new SignRefusedError('already_challenged')
          const day = Math.floor(request.signedHeight / DAY_BLOCKS)
          const used = challengesPerDay.get(day) ?? 0
          if (used >= NODE_CHALLENGES_PER_DAY) throw new SignRefusedError('challenge_limit')
          challenges.add(request.itemId)
          challengesPerDay.set(day, used + 1)
          trim(challenges, 100_000)
          trim(challengesPerDay, 64)
          return
        }
      }
    },
    /** A refused signature (a fault) gives its place back. */
    release(request: SignRequest): void {
      if (request.type === 'attest_root') rootsPerHeight.set(request.issueHeight, Math.max(0, (rootsPerHeight.get(request.issueHeight) ?? 1) - 1))
      if (request.type === 'reject') rejects.delete(request.pendingId)
      if (request.type === 'challenge') {
        challenges.delete(request.itemId)
        const day = Math.floor(request.signedHeight / DAY_BLOCKS)
        challengesPerDay.set(day, Math.max(0, (challengesPerDay.get(day) ?? 1) - 1))
      }
    },
  }
}

/** The answer's wire form. */
export const signResult = (digest: Uint8Array, signature: Uint8Array): SignResult => ({ digest: toHex(digest), signature: toBase64(signature) })

/** What every signer offers: its public key and typed signing (hedged, self-verified). */
export interface NodeSigner {
  readonly publicKey: Uint8Array
  sign(request: SignRequest): Promise<SignResult>
  close(): Promise<void>
}
