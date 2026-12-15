import 'dotenv/config'

import { attestV2Deployment, createV2ChainSource } from './chain'
import { prismaV2IndexStore, syncV2Index } from './indexer'
import { loopbackHttpWarning, parseRpcV2 } from './endpoints'

const rpc = process.env.REDACTED_RPC
const proxy = process.env.REDACTED_PROXY
const interval = Number(process.env.REDACTED_INDEX_INTERVAL_MS || 5_000)

if (!rpc || !proxy) throw new Error('REDACTED_RPC and REDACTED_PROXY are required')
// https, or plain http to this host only with REDACTED_RPC_ALLOW_LOOPBACK_HTTP=true (endpoints.ts).
if (parseRpcV2(process.env).loopbackHttp) console.warn(loopbackHttpWarning('REDACTED_RPC'))
if (!Number.isSafeInteger(interval) || interval < 1_000) {
  throw new Error('REDACTED_INDEX_INTERVAL_MS must be at least 1000')
}

const run = async () => {
  await attestV2Deployment({
    rpc,
    proxyContract: proxy,
    expectedProxyCodeId: process.env.REDACTED_EXPECTED_PROXY_CODE_ID,
    expectedSubwalletCodeId: process.env.REDACTED_EXPECTED_SUBWALLET_CODE_ID,
    expectedSubwalletCodeChecksum:
      process.env.REDACTED_EXPECTED_SUBWALLET_CODE_CHECKSUM,
    expectedProxyAdmin: process.env.REDACTED_EXPECTED_PROXY_ADMIN,
  })
  const source = await createV2ChainSource(rpc, proxy)
  const store = prismaV2IndexStore()
  for (;;) {
    try {
      const tree = await syncV2Index({ deployment: proxy, source, store })
      console.log(`Redacted public index synced through note ${tree.next_index}`)
    } catch (error) {
      console.error('Redacted public index sync failed', error)
    }
    await new Promise(resolve => setTimeout(resolve, interval))
  }
}

run().catch(error => {
  console.error('Redacted public indexer crashed', error)
  process.exitCode = 1
})
