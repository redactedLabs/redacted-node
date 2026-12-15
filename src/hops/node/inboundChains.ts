import { fromBech32 } from '@cosmjs/encoding'
import { QueryClient } from '@cosmjs/stargate'
import { BinaryReader } from 'cosmjs-types/binary'

import { noRelayMetrics, V2RelayMetrics } from '../../v2/metrics'
import { BUILT_IN_ADDRESS_CHAINS, ChainFamily, isEvmAddress, setRuntimeChainFamilies } from '../../v2/screening/addresses'
import { connectCappedComet } from '../../v2/screening/fundingSources'

/**
 * Open-all N6: the payout chains are read from THORNode at runtime, not from a fixed list. THORNode's `inbound_addresses` names every
 * chain it runs a vault on; a chain beyond the built-in ones (addresses.ts BUILT_IN_ADDRESS_CHAINS) is screened when its vault address
 * shows an address family this code checks (an EVM vault: EVM accounts; a bech32 vault: accounts of that prefix). Every other chain
 * stays unscreenable until a release adds its check. The uniform rule is unchanged: Ozone must cover the chain (its live API and its
 * snapshot answer "unsupported" for a chain it does not cover, and the address is then unscreenable).
 *
 * Read over the node's THORNode RPC (`REDACTED_RPC`, no new URL): CometBFT's `abci_query` with the gRPC path
 * `/types.Query/InboundAddresses` (THORNode 3.20.3 and 3.21.0 `QueryInboundAddressesRequest {string height = 1}`, answered by
 * `QueryInboundAddressesResponse {repeated QueryInboundAddressResponse inbound_addresses = 1}`, of which this reads `chain = 1` and
 * `address = 3`). Read at start and every INBOUND_CHAINS_REFRESH_MS; a failed read keeps the last good one (none at first: the built-in
 * chains only). Counters: `hops.inbound_chains.read`, `hops.inbound_chains.failed`; gauge `hops.inbound_chains.added`.
 */

export const THORNODE_INBOUND_ADDRESSES_PATH = '/types.Query/InboundAddresses'
export const INBOUND_CHAINS_REFRESH_MS = 10 * 60_000
/** Chains one answer may list (THORNode lists about twenty). */
export const MAX_INBOUND_CHAINS = 64
const MAX_ANSWER_BYTES = 256 * 1_024
const CHAIN = /^[A-Z0-9]{2,12}$/

export type InboundAddress = { chain: string; address: string }

const decodeEntry = (bytes: Uint8Array): InboundAddress => {
  const reader = new BinaryReader(bytes)
  let chain = ''
  let address = ''
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = tag >>> 3
    const wire = tag & 7
    if (wire === 2 && field === 1) chain = reader.string()
    else if (wire === 2 && field === 3) address = reader.string()
    else reader.skipType(wire)
  }
  return { chain, address }
}

/** `QueryInboundAddressesResponse`: the entries with a well-formed chain code (upper case); undefined for a malformed or oversized answer. */
export const decodeInboundAddresses = (bytes: Uint8Array): InboundAddress[] | undefined => {
  try {
    const reader = new BinaryReader(bytes)
    const entries: InboundAddress[] = []
    while (reader.pos < reader.len) {
      const tag = reader.uint32()
      if (tag >>> 3 === 1 && (tag & 7) === 2) {
        if (entries.length >= MAX_INBOUND_CHAINS) return undefined
        const entry = decodeEntry(reader.bytes())
        const chain = entry.chain.toUpperCase()
        if (CHAIN.test(chain) && entry.address.length <= 256) entries.push({ chain, address: entry.address })
      } else {
        reader.skipType(tag & 7)
      }
    }
    return entries
  } catch (_error) {
    return undefined
  }
}

/** The address family a vault address shows: EVM (`0x` and 40 hex), bech32 (its prefix, 20 or 32 data bytes), or none. */
export const chainFamilyOf = (vaultAddress: string): ChainFamily | undefined => {
  if (isEvmAddress(vaultAddress)) return { kind: 'evm' }
  if (vaultAddress.length < 8 || vaultAddress.length > 128 || vaultAddress !== vaultAddress.toLowerCase()) return undefined
  try {
    const decoded = fromBech32(vaultAddress, 128)
    if (!/^[a-z]{1,16}$/.test(decoded.prefix) || (decoded.data.length !== 20 && decoded.data.length !== 32)) return undefined
    return { kind: 'bech32', prefix: decoded.prefix }
  } catch (_error) {
    return undefined
  }
}

/** The runtime families of an answer: only chains beyond the built-in ones, each with a family this code checks. */
export const runtimeFamiliesOf = (entries: readonly InboundAddress[]): Map<string, ChainFamily> => {
  const families = new Map<string, ChainFamily>()
  for (const entry of entries) {
    if (BUILT_IN_ADDRESS_CHAINS.has(entry.chain) || families.has(entry.chain)) continue
    const family = chainFamilyOf(entry.address)
    if (family) families.set(entry.chain, family)
  }
  return families
}

export type InboundChains = {
  /** The chains added beyond the built-in ones now (for the screener's `moreChains`). */
  chains(): ReadonlySet<string>
  /** One read; true when it answered (and the set was replaced). */
  refresh(): Promise<boolean>
  start(): void
  stop(): void
}

export const createInboundChains = (config: {
  /** The raw `QueryInboundAddressesResponse` bytes. */
  read: () => Promise<Uint8Array>
  refreshMs?: number
  metrics?: V2RelayMetrics
  log?: (line: string) => void
}): InboundChains => {
  const metrics = config.metrics ?? noRelayMetrics
  const refreshMs = config.refreshMs ?? INBOUND_CHAINS_REFRESH_MS
  let added: ReadonlySet<string> = new Set()
  let timer: NodeJS.Timeout | undefined
  let reported = ''
  metrics.gauge('hops.inbound_chains.added', () => added.size)
  const refresh = async (): Promise<boolean> => {
    let entries: InboundAddress[] | undefined
    try {
      entries = decodeInboundAddresses(await config.read())
    } catch (_error) {
      entries = undefined
    }
    if (!entries || entries.length === 0) {
      metrics.count('hops.inbound_chains.failed')
      return false
    }
    const families = runtimeFamiliesOf(entries)
    setRuntimeChainFamilies(families)
    added = new Set(families.keys())
    metrics.count('hops.inbound_chains.read')
    const line = [...added].sort().join(',')
    if (line !== reported) {
      reported = line
      // Chain codes only (public THORNode data).
      config.log?.(added.size ? `HOPS node: THORNode lists payout chains beyond the built-in ones, screened where Ozone covers them: ${line}` : 'HOPS node: THORNode lists no payout chain beyond the built-in ones')
    }
    return true
  }
  return {
    chains: () => added,
    refresh,
    start() {
      if (timer) return
      void refresh()
      timer = setInterval(() => { void refresh() }, refreshMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}

/** THORNode's `inbound_addresses` over the node's RPC (size-capped and timed out, connected on first use and again after a failure). */
export const thornodeInboundAddresses = (rpc: string, timeoutMs = 8_000): (() => Promise<Uint8Array>) => {
  let pending: Promise<QueryClient> | undefined
  return async () => {
    pending ??= connectCappedComet(rpc, { maxBytes: MAX_ANSWER_BYTES, timeoutMs }).then(comet => new QueryClient(comet))
      .catch(error => { pending = undefined; throw error })
    try {
      return (await (await pending).queryAbci(THORNODE_INBOUND_ADDRESSES_PATH, new Uint8Array(0))).value
    } catch (error) {
      pending = undefined
      throw error
    }
  }
}
