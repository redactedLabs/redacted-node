import { moduleAccount } from '../v2/screening/fundingSources'
import { HopsChain } from './node/chain'

/**
 * The node's payout (errata E-79, D-19; spec §6.6.8, §7.2 row 3 with `op_kind` 8). secp256k1 is breakable and a thief may hold the operator's
 * chain key, so the reward credit and the bond go to an address the cold key sets: `node.set_payout`, from any sender, because its digest names
 * the operator. Until one is set the proxy holds the credit (`PayoutNotSet`) and a bond claim pays the chain address, which the thief sweeps. Setting
 * one at setup is this tooling's rule, not the contract's: the contract cannot tell a node that forgot from one that chose.
 */

/** THORNode v3.20.3's module accounts the proxy refuses as recipients (errata E-24, `config.refused_recipients`). */
export const REFUSED_MODULE_NAMES = ['asgard', 'bond', 'reserve', 'lending', 'affiliate_collector', 'thorchain', 'tcy_claim', 'tcy_stake', 'treasury'] as const

/** Why the proxy would refuse this payout, in words, before a cold signature is spent on it; undefined when it takes it. */
export const refusedPayout = (payout: string, proxy: string, prefix = proxy.split('1')[0]): string | undefined => {
  if (payout === proxy) return 'A payout cannot be the proxy itself (InvalidParams): a payment to it would stay in its bank as nobody\'s money'
  if (REFUSED_MODULE_NAMES.some(name => moduleAccount(name, prefix) === payout)) {
    return 'A payout cannot be a THORNode module account (InvalidRecipient): the chain refuses a send to one, or turns it into a deposit'
  }
  return undefined
}

/** What an operator hears instead of a bare `PayoutNotSet`: what happened, that nothing is lost, and the one way on. */
export const payoutNotSetText = (operator: string, hasKeys: boolean): string => hasKeys
  ? `PayoutNotSet: ${operator} has no payout address, so its rewards stay held (nothing is lost) and nobody can claim them, its chain key included. Set one with the cold key: ` +
    `read op_nonce (hops-cli payout), sign hops-cli set-payout <address> --operator-key <file> --operator ${operator} --nonce <op_nonce> --expiry <height> --chain-id <id> --proxy <addr>, ` +
    'submit it from any account, and claim again.'
  : `PayoutNotSet: ${operator} has no payout address and no node keys, so no cold key can set one. Whatever it is owed goes to its own address: claim from that address, without --operator.`

export type PayoutReading = {
  operator: string
  /** The node's next `op_nonce`; undefined when the address has no node keys (never registered, or its final bond claim removed them). */
  opNonce?: number
  /** The payout; undefined when none was set. */
  payout?: string
}

/**
 * The read before a cold signature. The nonce first and the payout after it, never together and never the other way round (errata E-79 (7),
 * `e79_a_payout_read_before_the_nonce_is_not_safe`): a stolen cold key's `set_payout` between the two reads then shows in the payout, and a claim
 * signed at the nonce read cannot pay the thief, since that `set_payout` used up the nonce. Read the other way round, the operator would see the old
 * payout and the new nonce, and a claim signed at that nonce would pay the thief.
 */
export const readPayout = async (chain: Pick<HopsChain, 'nodeKeys' | 'nodePayout'>, operator: string): Promise<PayoutReading> => {
  const keys = await chain.nodeKeys(operator)
  const payout = await chain.nodePayout(operator)
  return { operator, ...(keys ? { opNonce: keys.opNonce } : {}), ...(payout !== undefined ? { payout } : {}) }
}

/** The reading as `hops-cli payout` prints it: one fact a line; only a missing payout gets a sentence. */
export const describePayout = (reading: PayoutReading): string[] => [
  `operator ${reading.operator}`,
  `op_nonce ${reading.opNonce ?? 'none (no node keys)'}`,
  `payout ${reading.payout ?? 'none'}`,
  ...(reading.payout === undefined ? [payoutNotSetText(reading.operator, reading.opNonce !== undefined)] : []),
]

/** `claim_rewards { operator }` read before it is printed: refused here, with what to do, where the proxy would answer `PayoutNotSet`. */
export const checkClaimable = async (chain: Pick<HopsChain, 'nodeKeys' | 'nodePayout'>, operator: string): Promise<void> => {
  const reading = await readPayout(chain, operator)
  if (reading.payout === undefined) throw new Error(payoutNotSetText(operator, reading.opNonce !== undefined))
}
