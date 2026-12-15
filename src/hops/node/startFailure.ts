/**
 * What the node says when it cannot start (main.ts): its own named checks speak for themselves ("HOPS node: …"), the
 * own-funds contract policy pin (pass 14, D12) is named with its fixed text, a chain read that ran into its time limit is named
 * with its fixed text (beside the relay's `chain_halted` kind: the two causes an operator can do nothing about but wait or
 * point the node at another RPC), and anything else is the generic line, so no cause outside the node's own checks (a
 * library's error, a path, a value) ever reaches the journal.
 */
import { OwnFundsContractPolicyPinError } from '../../v2/screening/userPriced'

export const GENERIC_START_FAILURE = 'HOPS node: could not start'
/** Every chain read at start has a time limit (cosmjs' transport, the readers' own): one that ran into it, named. */
export const CHAIN_READ_TIMEOUT_AT_START = 'HOPS node: chain read timed out at start'

/** The time limits' own errors, by name: the fetch's AbortSignal.timeout and cosmjs' (TimeoutError), the readers' (v2/node/chain.ts, v2/relayer.ts). */
const TIMEOUT_NAMES: ReadonlySet<string> = new Set(['TimeoutError', 'NodeReadTimeoutError', 'ReadTimeoutError', 'FeePolicyReadTimeoutError'])
/** undici's and the socket's codes for a request that ran out of time. */
const TIMEOUT_CODE = /^(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/
/** The same, as cosmjs and undici put it into a message (a wrapped error keeps the text only). */
const TIMEOUT_TEXT = /aborted due to timeout|\bTimeoutError\b|\bUND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT\b|\bETIMEDOUT\b|\bread timed out\b/i

/** Whether the error, or one it carries (`cause`, an AggregateError's `errors`), is a time limit's: at most a few levels deep. */
export const isTimeoutError = (error: unknown, depth = 0): boolean => {
  if (depth > 4 || error === null || typeof error !== 'object') return false
  const { name, code, message, cause, errors } = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; errors?: unknown }
  if (typeof name === 'string' && TIMEOUT_NAMES.has(name)) return true
  if (typeof code === 'string' && TIMEOUT_CODE.test(code)) return true
  if (typeof message === 'string' && TIMEOUT_TEXT.test(message)) return true
  if (Array.isArray(errors) && errors.some(item => isTimeoutError(item, depth + 1))) return true
  return isTimeoutError(cause, depth + 1)
}

export const startFailureMessage = (error: unknown): string => {
  if (!(error instanceof Error)) return GENERIC_START_FAILURE
  if (/^HOPS node[: ]/.test(error.message)) return error.message
  if (error instanceof OwnFundsContractPolicyPinError || error.name === 'OwnFundsContractPolicyPinError') return `HOPS node: ${error.message}`
  if (isTimeoutError(error)) return CHAIN_READ_TIMEOUT_AT_START
  return GENERIC_START_FAILURE
}
