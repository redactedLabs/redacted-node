import { V2ShieldsPausedError } from '../screening/errors'
import { DepositStatus } from './contract'

/** THORChain blocks are about 6 s. */
const BLOCK_SECONDS = 6
const MAX_RETRY_SECONDS = 3_600

/**
 * K-network (launch kit N5): `shield_from_subwallet` passes the contract's
 * deposit switches (a guardian or node-mimir pause, the deposit cap of the
 * current window) like a deposit. A relay with a shield (a user's, or the
 * automatic return of a Spending account) reads `deposit_status` first and
 * is refused early, before funding sources are traced or anything is
 * simulated, with how long to wait. The emergency exit is no shield switch.
 * A contract without `deposit_status` (K-launch), or a failed read, leaves
 * the decision to simulation, which the contract answers the same way.
 */
export const createShieldGate = (params: {
  depositStatus: () => Promise<DepositStatus | undefined>
  height: () => Promise<number>
  timeoutMs?: number
}): ((messages: Record<string, unknown>[]) => Promise<void>) => {
  const timeoutMs = params.timeoutMs ?? 3_000
  const bounded = async <T>(pending: Promise<T>): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([pending, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs) })])
    } catch (_error) {
      return undefined
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  return async messages => {
    if (!messages.some(message => Object.prototype.hasOwnProperty.call(message, 'shield_from_subwallet'))) return
    const status = await bounded(params.depositStatus())
    if (!status) return
    const paused = status.guardian_paused_until !== null || status.mimir_paused
    const capped = status.deposit_cap !== 0 && status.deposits_in_window >= status.deposit_cap
    if (!paused && !capped) return
    const height = await bounded(params.height())
    const wait = (blocks: number | undefined) =>
      blocks === undefined || !Number.isFinite(blocks) || blocks <= 0 ? 300 : Math.min(MAX_RETRY_SECONDS, Math.ceil(blocks) * BLOCK_SECONDS)
    if (paused) {
      // A guardian pause names its end; a mimir pause lasts until the nodes vote it off.
      const blocks = status.guardian_paused_until !== null && height !== undefined ? status.guardian_paused_until - height : undefined
      throw new V2ShieldsPausedError('deposits_paused', wait(status.mimir_paused ? undefined : blocks))
    }
    const window = status.window_blocks > 0 ? status.window_blocks : 600
    throw new V2ShieldsPausedError('deposit_cap_reached', wait(height === undefined ? undefined : window - (height % window)))
  }
}
