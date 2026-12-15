import { fromHex32, isHex32 } from '../primitives/bytes'
import { loadKeyPair } from './keyFile'
import { createSigningCore } from './localSigner'
import { SignRefusedError } from './requests'

/**
 * The attestation signer as its own process (spec §8.1: "the attestation signer (separate process or HSM holding
 * attest_vk's secret)"). Started by signerClient.ts with an IPC channel and a minimal environment:
 *
 *   HOPS_SIGNER_KEY_FILE       the key file (keyFile.ts), read here and nowhere else
 *   HOPS_SIGNER_DEPLOYMENT_ID  the proxy's deployment id (Hex32)
 *   HOPS_SIGNER_CHAIN_ID, HOPS_SIGNER_PROXY, HOPS_SIGNER_NODE   the rest of the prefix and the operator
 *   HOPS_SIGNER_EXPECTED_VK    optional: the registered attest_vk the key must have
 *
 * Messages: the parent sends `{ id, request }` (a typed request, requests.ts); the signer answers `{ id, ok: true,
 * result: { digest, signature } }` or `{ id, ok: false, code }`. It first sends `{ ready: true, publicKey }` (or
 * `{ ready: false, code }`). It writes nothing to stdout or stderr about requests, keys or signatures, and exits when the
 * parent goes away.
 */
const run = () => {
  const send = (message: unknown) => { if (process.send) process.send(message) }
  if (!process.send) {
    process.stderr.write('The signer process must be started by the node (an IPC channel is required)\n')
    process.exitCode = 2
    return
  }
  let core: ReturnType<typeof createSigningCore>
  try {
    const env = process.env
    const deploymentId = env.HOPS_SIGNER_DEPLOYMENT_ID
    if (!env.HOPS_SIGNER_KEY_FILE || !isHex32(deploymentId) || !env.HOPS_SIGNER_CHAIN_ID || !env.HOPS_SIGNER_PROXY || !env.HOPS_SIGNER_NODE) {
      send({ ready: false, code: 'config' })
      process.exit(2)
      return
    }
    const keypair = loadKeyPair(env.HOPS_SIGNER_KEY_FILE, undefined, env.HOPS_SIGNER_EXPECTED_VK || undefined)
    core = createSigningCore({
      keypair, node: env.HOPS_SIGNER_NODE,
      deployment: { deploymentId: fromHex32(deploymentId), chainId: env.HOPS_SIGNER_CHAIN_ID, proxy: env.HOPS_SIGNER_PROXY },
    })
    // Nothing of the key stays in the environment.
    delete env.HOPS_SIGNER_KEY_FILE
  } catch (error) {
    send({ ready: false, code: error instanceof Error && error.name === 'KeyFileError' ? 'key_file' : 'start' })
    process.exit(2)
    return
  }
  process.on('message', (message: unknown) => {
    const id = message && typeof message === 'object' ? (message as { id?: unknown }).id : undefined
    if (typeof id !== 'number') return
    try {
      const result = core.sign((message as { request?: unknown }).request)
      send({ id, ok: true, result })
    } catch (error) {
      send({ id, ok: false, code: error instanceof SignRefusedError ? error.code : 'error' })
    }
  })
  process.on('disconnect', () => process.exit(0))
  send({ ready: true, publicKey: Buffer.from(core.publicKey).toString('hex') })
}

if (require.main === module) run()
