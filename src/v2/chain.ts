import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'

import { parseV2CallRelayerFeeCaps, parseV2RegistrationFee } from './relayPolicy'
import {
  cacheV2FeePolicyReader, parseV2ProtocolFeePolicy, V2CallFeeQuoteReader, V2FeePolicyReader, V2ProtocolFeePolicy,
} from './feePolicy'
import { applyTransportTimeout, isTransientReadError } from './relayer'
import { pinnedSmartQuery, queryClientOf } from './pinnedQuery'
import { parseV2Note, parseV2Nullifier, parseV2Tree, V2ChainSource, V2HistoryPageError } from './types'

const codeId = (value: string | undefined, name: string): number => {
  if (!value || !/^\d+$/.test(value)) throw new Error(`${name} is required`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Invalid ${name}`)
  return parsed
}

const checksum = (value: string | undefined, name: string): string => {
  if (!value || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${name} must be a lowercase SHA-256`)
  }
  return value
}

const onChainChecksum = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('Invalid on-chain subwallet checksum')
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length !== 32 || decoded.toString('base64') !== value) {
    throw new Error('Invalid on-chain subwallet checksum')
  }
  return decoded.toString('hex')
}

export const validateV2DeploymentAttestation = (value: {
  actualProxyCodeId: number
  actualSubwalletCodeId: number
  actualSubwalletCodeChecksum: string
  actualProxyAdmin?: string
  expectedProxyCodeId: number
  expectedSubwalletCodeId: number
  expectedSubwalletCodeChecksum: string
  expectedProxyAdmin?: string
}): void => {
  if (value.actualProxyCodeId !== value.expectedProxyCodeId) {
    throw new Error('Redacted proxy code ID does not match this service')
  }
  if (value.actualSubwalletCodeId !== value.expectedSubwalletCodeId) {
    throw new Error('Redacted subwallet code ID does not match this service')
  }
  if (value.actualSubwalletCodeChecksum !== value.expectedSubwalletCodeChecksum) {
    throw new Error('Redacted subwallet code checksum does not match this service')
  }
  if (value.actualProxyAdmin !== value.expectedProxyAdmin) {
    throw new Error('Redacted proxy upgrade admin does not match this service')
  }
}

/** One retry, after a short pause, for a read that failed fast and transiently. */
const retryTransient = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    return await call()
  } catch (error) {
    if (!isTransientReadError(error)) throw error
    await new Promise(resolve => setTimeout(resolve, 200))
    return call()
  }
}

export const attestV2Deployment = async (config: {
  rpc: string
  proxyContract: string
  expectedProxyCodeId?: string
  expectedSubwalletCodeId?: string
  expectedSubwalletCodeChecksum?: string
  expectedProxyAdmin?: string
  /**
   * How long one attested fee-policy read may be served from memory (0, the
   * default: every read goes to the chain). Quotes are never cached.
   */
  feePolicyCacheMs?: number
}): Promise<{
  callRelayerFeeCaps: ReadonlyMap<string, bigint>
  /**
   * The registration fee at startup: its shape and denomination are checked
   * once; the amount is never used as a current value (the DAO can raise it
   * at once, D2). Relays read it again per registration; GET /relayer reads
   * `readRegistrationFee`.
   */
  registrationFee?: { denom: string; amount: string }
  /** The fee policy at startup; undefined for a legacy deployment without one. */
  protocolFeePolicy: V2ProtocolFeePolicy | undefined
  readProtocolFeePolicy: V2FeePolicyReader
  readCallFeeQuote: V2CallFeeQuoteReader
  /** The attested config's current registration fee (served for `feePolicyCacheMs`, like the fee policy). */
  readRegistrationFee: () => Promise<{ denom: string; amount: string } | undefined>
}> => {
  const expectedProxyCodeId = codeId(config.expectedProxyCodeId, 'REDACTED_EXPECTED_PROXY_CODE_ID')
  const expectedSubwalletCodeId = codeId(
    config.expectedSubwalletCodeId,
    'REDACTED_EXPECTED_SUBWALLET_CODE_ID',
  )
  const expectedSubwalletCodeChecksum = checksum(
    config.expectedSubwalletCodeChecksum,
    'REDACTED_EXPECTED_SUBWALLET_CODE_CHECKSUM',
  )
  if (!config.expectedProxyAdmin) throw new Error('REDACTED_EXPECTED_PROXY_ADMIN is required')
  const expectedProxyAdmin = config.expectedProxyAdmin.toLowerCase() === 'none'
    ? undefined
    : config.expectedProxyAdmin
  const client = await CosmWasmClient.connect(config.rpc)
  // Fee checks reuse this client for the service's lifetime: an abandoned
  // call must not hold a socket (cosmjs sets no HTTP timeout by default).
  applyTransportTimeout(client, 15_000)
  const readAttestedConfiguration = async (): Promise<Record<string, unknown>> => {
    const [contract, rawConfig] = await retryTransient(() => Promise.all([
      client.getContract(config.proxyContract),
      client.queryContractSmart(config.proxyContract, { config: {} }),
    ]))
    const current = rawConfig as Record<string, unknown>
    const actualSubwalletCodeId = typeof current?.subwallet_code_id === 'string'
      ? codeId(current.subwallet_code_id, 'on-chain subwallet code ID')
      : Number(current?.subwallet_code_id)
    if (!Number.isSafeInteger(actualSubwalletCodeId) || actualSubwalletCodeId < 1) {
      throw new Error('Invalid on-chain Redacted configuration')
    }
    validateV2DeploymentAttestation({
      actualProxyCodeId: contract.codeId,
      actualSubwalletCodeId,
      actualSubwalletCodeChecksum: onChainChecksum(current.subwallet_code_checksum),
      actualProxyAdmin: contract.admin || undefined,
      expectedProxyCodeId,
      expectedSubwalletCodeId,
      expectedSubwalletCodeChecksum,
      expectedProxyAdmin,
    })
    return current
  }
  const proxyConfig = await readAttestedConfiguration()
  const protocolFeePolicy = parseV2ProtocolFeePolicy(proxyConfig)
  // Fee policy can change without changing code. Never serve startup values
  // as a current policy, and keep checking the original deployment pins.
  const readProtocolFeePolicy = cacheV2FeePolicyReader(
    async () => parseV2ProtocolFeePolicy(await readAttestedConfiguration()),
    { ttlMs: config.feePolicyCacheMs ?? 0 },
  )
  const feeCacheMs = config.feePolicyCacheMs ?? 0
  let registrationRead: { at: number; settled: boolean; value: Promise<{ denom: string; amount: string } | undefined> } | undefined
  const readRegistrationFee = (): Promise<{ denom: string; amount: string } | undefined> => {
    // A read in flight is shared; a finished one is served for the fee-policy window (0: never); a failure is never kept.
    if (registrationRead && (!registrationRead.settled || Date.now() - registrationRead.at < feeCacheMs)) return registrationRead.value
    const value = readAttestedConfiguration().then(current =>
      current.registration_fee === undefined ? undefined : parseV2RegistrationFee(current.registration_fee))
    const read = { at: Date.now(), settled: false, value }
    registrationRead = read
    value.then(() => { read.settled = true }, () => { if (registrationRead === read) registrationRead = undefined })
    return value
  }
  return {
    readRegistrationFee,
    callRelayerFeeCaps: parseV2CallRelayerFeeCaps(proxyConfig.call_relayer_fee_caps),
    registrationFee: proxyConfig.registration_fee === undefined
      ? undefined : parseV2RegistrationFee(proxyConfig.registration_fee),
    protocolFeePolicy,
    readProtocolFeePolicy,
    readCallFeeQuote: async (subwallet, calls) => {
      // Only from the attested deployment (the policy read re-checks its pins), and never
      // priced off chain: the contract's quote is the charge, and execution repeats it.
      const current = await readProtocolFeePolicy()
      if (!current) throw new Error('This deployment has no fee policy')
      return retryTransient(() => client.queryContractSmart(config.proxyContract, { quote_call_fees: { subwallet, calls } }))
    },
  }
}

/**
 * The proxy's public history from REDACTED_RPC, every read pinned to an explicit
 * height (an ABCI query at that height; an answer from another height is
 * refused), so a tree and the pages read with it come from one state. Used by
 * the legacy recovery routes and the indexer only: a K node serves no
 * recovery reads (the K client reads the contract through two independent
 * LCDs). The answers carry no proofs: one RPC's view, never a verified root.
 */
export const createV2ChainSource = async (
  rpc: string,
  proxyContract: string,
): Promise<V2ChainSource> => {
  if (!rpc || !proxyContract) throw new Error('REDACTED_RPC and REDACTED_PROXY are required')
  const client = await CosmWasmClient.connect(rpc)
  // Anonymous recovery reads use this client for the service's lifetime: an
  // abandoned call must not hold a socket (cosmjs sets no HTTP timeout).
  applyTransportTimeout(client, 15_000)
  const at = (query: Record<string, unknown>, height: number) => {
    const queryClient = queryClientOf(client)
    if (!queryClient) throw new Error('Pinned contract queries are unavailable')
    return pinnedSmartQuery(queryClient, proxyContract, query, height)
  }
  return {
    async height() {
      const height = await client.getHeight()
      if (!Number.isSafeInteger(height) || height < 1) throw new Error('Invalid chain height')
      return height
    },
    async tree(height) {
      return parseV2Tree(await at({ tree: {} }, height))
    },
    async notes(height, startAfter, limit) {
      const response = await at({ notes: { start_after: startAfter, limit } }, height) as { notes?: unknown[] }
      if (!response || !Array.isArray(response.notes)) {
        throw new Error('Unreadable Redacted notes response')
      }
      const notes = response.notes.map(parseV2Note)
      // A note recorded after the height it was read at is not the contract's answer there.
      if (notes.some(note => note.block_height > height)) throw new V2HistoryPageError('Redacted note from after its height')
      return notes
    },
    async nullifiers(height, startAfter, limit) {
      const response = await at({ nullifiers: { start_after: startAfter, limit } }, height) as { nullifiers?: unknown[] }
      if (!response || !Array.isArray(response.nullifiers)) {
        throw new Error('Unreadable Redacted nullifiers response')
      }
      return response.nullifiers.map(parseV2Nullifier)
    },
  }
}
