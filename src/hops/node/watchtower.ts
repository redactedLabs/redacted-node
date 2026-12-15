import { fromHex32, isHex32, isRecord, toBase64 } from '../primitives/bytes'
import { signHedged, SlhKeyPair } from '../primitives/slhdsa'
import { Deployment } from '../protocol/deployment'
import { homeDigest } from '../protocol/notes'
import { VETO_CANCEL, VETO_HOME, vetoDigest } from '../protocol/signed'
import { isAccountAddress } from '../../v2/node/contract'
import { V2RelayMetrics, noRelayMetrics } from '../../v2/metrics'
import { HopsChain } from './chain'
import { SlowRecord } from './chainTypes'
import { HopsSubmitter } from './submitter'

/**
 * Watchtower mode (spec §8.6, 10 §1.4), an optional role for an owner's own node (node-in-a-box) or someone the owner
 * trusts with it. For each owner it holds `V` (watch only), optionally the veto key `vsk` (cancel) and `home` with `hsalt`
 * (send home). It reads the whole `slow` feed and filters by `V` **locally** (no query names a `V`), notifies the owner
 * of every SLOW request under it, and, as the owner configured, submits `veto { cancel }` or `veto { home }` before the
 * release. It can never spend: a veto only cancels a request or sends it to the note's own home. Errata E-25: the veto signs
 * the request's `pi_digest`, so it cancels exactly the request seen and never the owner's next request of the same note.
 *
 * A SLOW request the owner filed on purpose is listed in `allow` and only notified. `actBlocksBeforeRelease` gives the
 * owner time to tell the watchtower to stand down before it acts (0: act as soon as the request is seen).
 */
export type WatchtowerOwner = {
  label: string
  v: string
  action: 'notify' | 'cancel' | 'home'
  vetoKey?: SlhKeyPair
  home?: string
  hsalt?: Uint8Array
  allow: Set<string>
  actBlocksBeforeRelease: number
}

export type WatchtowerEvent = { label: string; nf: string; release: number; recipient: string; denom: string; amount: string; kind: 'seen' | 'vetoed' | 'veto_failed' | 'allowed' }

export type Watchtower = {
  tick(): Promise<WatchtowerEvent[]>
  status(): { owners: number; seen: number; vetoed: number }
  start(): void
  stop(): void
}

/** Parses an owner entry of the watchtower file (the keys come from their own files, loaded by the caller). */
export const parseWatchtowerOwner = (value: unknown, prefix: string, loadVetoKey: (path: string) => SlhKeyPair): WatchtowerOwner => {
  if (!isRecord(value)) throw new Error('Invalid watchtower owner')
  const { label, v, action, veto_key_file: vetoKeyFile, home, hsalt, allow, act_blocks_before_release: act } = value
  if (typeof label !== 'string' || label.length > 64 || !isHex32(v) || !['notify', 'cancel', 'home'].includes(action as string)) throw new Error('Invalid watchtower owner')
  if (vetoKeyFile !== undefined && typeof vetoKeyFile !== 'string') throw new Error('Invalid watchtower veto key file')
  if (home !== undefined && !isAccountAddress(home, prefix)) throw new Error('Invalid watchtower home')
  if (hsalt !== undefined && !isHex32(hsalt)) throw new Error('Invalid watchtower hsalt')
  if (allow !== undefined && (!Array.isArray(allow) || !allow.every(isHex32))) throw new Error('Invalid watchtower allow list')
  if (act !== undefined && (typeof act !== 'number' || !Number.isSafeInteger(act) || act < 0)) throw new Error('Invalid watchtower timing')
  if (action !== 'notify' && vetoKeyFile === undefined) throw new Error('A watchtower that vetoes needs the veto key file')
  if (action === 'home' && (home === undefined || hsalt === undefined)) throw new Error('A watchtower that sends home needs home and hsalt')
  const vetoKey = vetoKeyFile !== undefined ? loadVetoKey(vetoKeyFile as string) : undefined
  if (vetoKey && Buffer.from(vetoKey.publicKey).toString('hex') !== v) throw new Error('The veto key file does not hold this owner\'s V')
  return {
    label, v: v as string, action: action as WatchtowerOwner['action'], ...(vetoKey ? { vetoKey } : {}), ...(home ? { home: home as string } : {}),
    ...(hsalt ? { hsalt: fromHex32(hsalt as string) } : {}), allow: new Set((allow as string[] | undefined) ?? []), actBlocksBeforeRelease: (act as number | undefined) ?? 0,
  }
}

export const createWatchtower = (params: {
  deployment: Deployment
  chain: Pick<HopsChain, 'height' | 'slows' | 'config' | 'mode'>
  submitter: HopsSubmitter
  owners: WatchtowerOwner[]
  notify: (event: WatchtowerEvent) => void
  /** A veto's expiry: this many blocks ahead (within the proxy's max_expiry_delta). */
  vetoExpiryBlocks?: number
  intervalMs?: number
  metrics?: V2RelayMetrics
}): Watchtower => {
  const metrics = params.metrics ?? noRelayMetrics
  const byV = new Map(params.owners.map(owner => [owner.v, owner]))
  const seen = new Set<string>()
  const vetoed = new Set<string>()
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<WatchtowerEvent[]> | undefined

  const allSlows = async (): Promise<SlowRecord[]> => {
    const records: SlowRecord[] = []
    let startAfter: string | undefined
    for (let page = 0; page < 1_000; page++) {
      const batch = await params.chain.slows(startAfter, 100)
      records.push(...batch)
      if (batch.length < 100) break
      startAfter = batch[batch.length - 1].nf
    }
    return records
  }

  const veto = async (owner: WatchtowerOwner, record: SlowRecord, height: number, maxExpiryDelta: number, bunkerK: boolean) => {
    const expiry = height + Math.min(params.vetoExpiryBlocks ?? 100, maxExpiryDelta)
    // Home only when the configured home opens the request's `hd` (else the contract refuses it: cancel instead). Errata E-29:
    // in Bunker-K a veto home needs the owner's DestinationProof (openings the watchtower does not hold): cancel instead.
    const home = !bunkerK && owner.action === 'home' && owner.home && owner.hsalt && Buffer.from(homeDigest(owner.home, owner.hsalt)).toString('hex') === record.hd
    // Errata E-25: the veto binds the request it vetoes (its pi_digest); without one the proxy would refuse any signature.
    if (!record.piDigest) throw new Error('The SLOW request has no pi_digest')
    const digest = vetoDigest(params.deployment, fromHex32(record.nf), fromHex32(record.piDigest), home ? VETO_HOME : VETO_CANCEL, home ? owner.home! : '', expiry)
    const signature = signHedged(owner.vetoKey!, digest)
    await params.submitter.submit([{ veto: {
      nullifier: record.nf, action: home ? { home: { home: owner.home, hsalt: Buffer.from(owner.hsalt!).toString('hex') } } : { cancel: {} },
      expiry_height: expiry, signature: toBase64(signature),
    } }])
  }

  const run = async (): Promise<WatchtowerEvent[]> => {
    const events: WatchtowerEvent[] = []
    const [height, config, mode, records] = await Promise.all([params.chain.height(), params.chain.config(), params.chain.mode(), allSlows()])
    for (const record of records) {
      const owner = byV.get(record.v)
      if (!owner) continue
      const event = (kind: WatchtowerEvent['kind']): WatchtowerEvent => ({
        label: owner.label, nf: record.nf, release: record.release, recipient: record.recipient, denom: record.denom, amount: record.amount.toString(), kind,
      })
      if (!seen.has(record.nf)) {
        seen.add(record.nf)
        const first = event(owner.allow.has(record.nf) ? 'allowed' : 'seen')
        events.push(first)
        params.notify(first)
        metrics.count('hops.watchtower.seen')
      }
      if (owner.action === 'notify' || owner.allow.has(record.nf) || vetoed.has(record.nf) || !owner.vetoKey) continue
      // 0: act as soon as the request is seen; otherwise from that many blocks before its release.
      const actFrom = owner.actBlocksBeforeRelease > 0 ? record.release - owner.actBlocksBeforeRelease : 0
      if (height < actFrom || height >= record.release) continue
      vetoed.add(record.nf)
      try {
        await veto(owner, record, height, config.maxExpiryDelta, mode.bunkerK)
        const done = event('vetoed')
        events.push(done)
        params.notify(done)
        metrics.count('hops.watchtower.vetoed')
      } catch (_error) {
        vetoed.delete(record.nf)
        const failed = event('veto_failed')
        events.push(failed)
        params.notify(failed)
        metrics.count('hops.watchtower.veto_failed')
      }
    }
    return events
  }

  const tick = () => {
    running ??= run().finally(() => { running = undefined })
    return running
  }

  return {
    tick,
    status: () => ({ owners: params.owners.length, seen: seen.size, vetoed: vetoed.size }),
    start() {
      if (timer) return
      timer = setInterval(() => { tick().catch(() => metrics.count('hops.watchtower.failed')) }, params.intervalMs ?? 30_000)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}

/** The owner's notification line: the label the owner chose and the public facts of the request, nothing secret. */
export const watchtowerLine = (event: WatchtowerEvent): string =>
  `HOPS watchtower [${event.label}]: SLOW request ${event.nf.slice(0, 16)}… ${event.kind} (release at ${event.release}, ${event.amount} ${event.denom} to ${event.recipient})`
