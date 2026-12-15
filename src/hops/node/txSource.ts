import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate'
import { fromUtf8 } from '@cosmjs/encoding'
import { decodeTxRaw } from '@cosmjs/proto-signing'
import { MsgExecuteContract } from 'cosmjs-types/cosmwasm/wasm/v1/tx'

import { applyTransportTimeout } from '../../v2/relayer'
import { ChainTx, ChainTxSource } from './scanner'

/**
 * The scanner's blocks over one CometBFT RPC: the transactions of a height that executed the proxy or one of its verifiers
 * (a transaction search per contract, merged by hash: CometBFT's queries have no OR), decoded to their `MsgExecuteContract`
 * messages to those contracts. Anything else in a transaction is left out.
 */
export const createCosmjsTxSource = async (params: { rpc: string; timeoutMs?: number }): Promise<ChainTxSource> => {
  const client = await CosmWasmClient.connect(params.rpc)
  applyTransportTimeout(client, params.timeoutMs ?? 15_000)
  // The RPC's own history (its status): a state-synced node holds nothing below its first block (scanner.ts `earliestHeight`).
  const comet = (client as unknown as { forceGetCometClient(): { status(): Promise<{ syncInfo: { earliestBlockHeight?: number } }> } }).forceGetCometClient()
  return {
    latestHeight: () => client.getHeight(),
    async earliestHeight() {
      const earliest = (await comet.status()).syncInfo.earliestBlockHeight
      if (earliest === undefined || !Number.isSafeInteger(earliest) || earliest < 0) throw new Error('The RPC does not say where its history starts')
      return earliest
    },
    async txs(height, contracts) {
      const found = new Map<string, Awaited<ReturnType<CosmWasmClient['searchTx']>>[number]>()
      for (const contract of new Set(contracts)) {
        for (const tx of await client.searchTx(`tx.height=${height} AND execute._contract_address='${contract}'`)) found.set(tx.hash, tx)
      }
      return [...found.values()].map((tx): ChainTx => {
        const messages: ChainTx['messages'] = []
        try {
          for (const message of decodeTxRaw(tx.tx).body.messages) {
            if (message.typeUrl !== '/cosmwasm.wasm.v1.MsgExecuteContract') continue
            const decoded = MsgExecuteContract.decode(message.value)
            if (!contracts.includes(decoded.contract)) continue
            messages.push({ sender: decoded.sender, contract: decoded.contract, msg: JSON.parse(fromUtf8(decoded.msg)) })
          }
        } catch (_error) { /* a transaction this reader cannot decode carries no message it checks */ }
        return { hash: tx.hash, height: tx.height, code: tx.code, messages }
      })
    },
  }
}
