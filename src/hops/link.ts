import { isAccountAddress } from '../v2/node/contract'
import { NodeInfo } from './node/chainTypes'
import { Submission } from './node/submitter'

/**
 * The relayer account's half of the node's link (spec §8.1, WP-C's relayers.rs): the node's registration (or `node.update`)
 * names the relayer accounts, and each of them names the node back with `node { set_operator { operator } }`, sent from the
 * relayer account itself. Only then does the proxy count the relayer as the node's (`node {address}` → `relayers[].linked`),
 * and the node's heartbeats and relays from it are the node's.
 *
 * `hops-cli link` (and the box's `install.sh link`) sends it from the key file on the box, through the box's own THORNode RPC:
 * the key never leaves the file, no keyring is made anywhere. Before it sends, it reads the node: a registered node must name
 * this relayer account (otherwise the link would count for nothing: `update-node --relayers` first), an existing link is not
 * sent again. A node that is not registered yet is linked ahead (the order of registration and link is free); the link counts
 * once the registration names the account. After the send it reads the node again and fails unless the link shows.
 */
export type LinkPlan = {
  relayer: string
  operator: string
  proxy: string
  message: { node: { set_operator: { operator: string } } }
}

export type LinkDeps = {
  /** `node {address}` of the proxy (undefined: not registered). */
  node(operator: string): Promise<NodeInfo | undefined>
  /** Sends the message from the relayer account (simulated first; throws when the chain refuses it). */
  send(message: LinkPlan['message']): Promise<Submission>
}

export const setOperatorMessage = (operator: string): LinkPlan['message'] => ({ node: { set_operator: { operator } } })

const describeRelayers = (node: NodeInfo) =>
  node.relayers.length === 0 ? 'none' : node.relayers.map(relayer => `${relayer.address}${relayer.linked ? ' (linked)' : ''}`).join(', ')

export const planLink = (params: { relayer: string; operator: string; proxy: string; prefix?: string; expectRelayer?: string }): LinkPlan => {
  const prefix = params.prefix ?? 'thor'
  if (!isAccountAddress(params.operator, prefix)) throw new Error('--operator must be the node operator\'s account address')
  if (!isAccountAddress(params.proxy, prefix)) throw new Error('--proxy must be the Strict proxy\'s address')
  if (params.relayer === params.operator) {
    throw new Error('This key is the operator\'s own account: an operator submitting for itself needs no link (set_operator is for a separate relayer account)')
  }
  if (params.expectRelayer !== undefined && params.expectRelayer !== params.relayer) {
    throw new Error(`The key file holds the account ${params.relayer}, not ${params.expectRelayer}; nothing was sent`)
  }
  return { relayer: params.relayer, operator: params.operator, proxy: params.proxy, message: setOperatorMessage(params.operator) }
}

/**
 * Reads, sends (unless `dryRun` or already linked), reads again. Every line it prints names what it saw; it throws on
 * anything that would leave the node without its link.
 */
export const linkRelayer = async (plan: LinkPlan, deps: LinkDeps, out: (line: string) => void, options: { dryRun?: boolean } = {}): Promise<'linked' | 'already-linked' | 'dry-run' | 'linked-ahead'> => {
  out(`relayer account ${plan.relayer} → operator ${plan.operator} on proxy ${plan.proxy}`)
  const before = await deps.node(plan.operator)
  if (before) {
    const named = before.relayers.find(relayer => relayer.address === plan.relayer)
    if (!named) {
      throw new Error(`The node ${plan.operator} names the relayer accounts ${describeRelayers(before)}, not ${plan.relayer}: name it first (hops-cli update-node --relayers …, signed with the operator key); nothing was sent`)
    }
    if (named.linked) {
      out(`already linked: node ${plan.operator} (active ${before.active}${before.standby ? ', standby' : ''}) counts ${plan.relayer} as its relayer; nothing sent`)
      return 'already-linked'
    }
    out(`the node is registered and names this relayer account (not linked yet)`)
  } else {
    out(`the node ${plan.operator} is not registered yet: the link is sent ahead and counts once its registration names ${plan.relayer}`)
  }
  out(`message: ${JSON.stringify(plan.message)}`)
  if (options.dryRun) {
    out('dry run: nothing sent')
    return 'dry-run'
  }
  const sent = await deps.send(plan.message)
  out(`sent: tx ${sent.txHash}${sent.height !== undefined ? ` at height ${sent.height}` : ''}`)
  const after = await deps.node(plan.operator)
  if (!after) {
    out(`linked ahead: once the registration of ${plan.operator} names ${plan.relayer}, node {address} shows it linked`)
    return 'linked-ahead'
  }
  const now = after.relayers.find(relayer => relayer.address === plan.relayer)
  if (!now?.linked) throw new Error(`Sent (tx ${sent.txHash}), but node {address} does not show ${plan.relayer} linked: ${describeRelayers(after)}`)
  out(`linked: node ${plan.operator} counts ${plan.relayer} as its relayer`)
  return 'linked'
}
