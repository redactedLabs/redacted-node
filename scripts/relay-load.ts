/**
 * Re-runs the mocked-chain relay load scenarios (no network, fixture keys).
 *
 *   npm run load:relay -- burst 100         # 100 simultaneous single relays
 *   npm run load:relay -- bundles 100       # funding bundles (2 notes each)
 *   npm run load:relay -- flood 20          # 270 invalid proofs from 9 clients, then 20 honest
 *   npm run load:relay -- attack 20         # 9 clients keep invalid proofs in flight for 3 min; 20 honest
 *   npm run load:relay -- stuck 10          # the first transaction stays out of blocks for 90 s
 *   npm run load:relay -- rejected 10       # the node refuses the first broadcast (mempool full)
 *
 * Options (after the count): --client=legacy|retrying --signers=N --scale=50
 */
import { LoadClient, LoadScenario, runLoadScenario } from '../src/v2/loadHarness'

const [name = 'burst', count = '100', ...flags] = process.argv.slice(2)
const option = (key: string) => flags.find(flag => flag.startsWith(`--${key}=`))?.split('=')[1]
const requests = Number(count)
if (!Number.isSafeInteger(requests) || requests < 1 || requests > 1_000) throw new Error('Invalid request count')
const scenario: LoadScenario = {
  requests,
  client: (option('client') ?? 'legacy') as LoadClient,
  signers: Number(option('signers') ?? '1'),
  scale: Number(option('scale') ?? '50'),
}
if (name === 'bundles') scenario.bundles = true
else if (name === 'flood') scenario.garbage = { requests: 270, clients: 9 }
else if (name === 'attack') scenario.attack = { clients: 9, durationMs: 180_000 }
else if (name === 'stuck') scenario.stuckFirstForMs = 90_000
else if (name === 'rejected') scenario.rejectFirstBroadcast = true
else if (name !== 'burst') throw new Error(`Unknown scenario ${name}`)

runLoadScenario(scenario).then(report => {
  console.log(JSON.stringify({ scenario: name, ...report }, null, 2))
  process.exit(0)
}, error => {
  console.log(`Load scenario failed: ${error instanceof Error ? error.message : 'unknown error'}`)
  process.exit(1)
})
