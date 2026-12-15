import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'

import { applyTransportTimeout } from '../../v2/relayer'
import { DriveEscrowChain } from './drive'

/**
 * The drive role's reads of the swap-escrow contracts over one RPC, through cosmjs (bounded per call): a smart query of the factory or
 * of an escrow, and whether a contract stands at an address. "No contract there" is only what the chain itself says in those words;
 * any other failure is no answer, so that an RPC that is away is never read as "create the escrow".
 */
export const createCosmjsDriveEscrowChain = async (params: { rpc: string; timeoutMs?: number }): Promise<DriveEscrowChain> => {
  const client = await CosmWasmClient.connect(params.rpc)
  applyTransportTimeout(client, params.timeoutMs ?? 10_000)
  return {
    query: (contract, message) => client.queryContractSmart(contract, message),
    contractAt: async address => {
      try {
        await client.getContract(address)
        return true
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        if (/no such contract|No contract found|contract.{0,80}not found/i.test(text)) return false
        throw error
      }
    },
  }
}
