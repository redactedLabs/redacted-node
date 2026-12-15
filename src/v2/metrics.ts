import { monitorEventLoopDelay } from 'node:perf_hooks'

/**
 * Privacy-safe aggregate relay metrics. Only fixed, code-defined names are
 * accepted and every value is a number: nothing here may carry an address,
 * amount, transaction hash, client address, proof or any request field.
 * Counters and histograms cover one logging interval; gauges are sampled
 * when a line is written.
 */
export type V2RelayMetrics = {
  count(name: string, by?: number): void
  observe(name: string, milliseconds: number): void
  gauge(name: string, read: () => number): void
  /** One interval's snapshot; counters and histograms restart afterwards. */
  flush(): V2RelayMetricsSnapshot
}

export type V2RelayHistogram = { count: number; p50: number; p90: number; p99: number; max: number }

export type V2RelayMetricsSnapshot = {
  counters: Record<string, number>
  gauges: Record<string, number>
  histograms: Record<string, V2RelayHistogram>
}

const NAME = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+){0,4}$/
const BUCKETS_MS = [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 20_000, 30_000, 60_000, 90_000, 120_000, 180_000, 300_000]

/** A metrics sink that records nothing (the default when none is configured). */
export const noRelayMetrics: V2RelayMetrics = {
  count() { /* disabled */ },
  observe() { /* disabled */ },
  gauge() { /* disabled */ },
  flush: () => ({ counters: {}, gauges: {}, histograms: {} }),
}

export const createRelayMetrics = (): V2RelayMetrics => {
  let counters = new Map<string, number>()
  let histograms = new Map<string, { buckets: number[]; count: number; max: number }>()
  const gauges = new Map<string, () => number>()
  const valid = (name: string) => typeof name === 'string' && name.length <= 80 && NAME.test(name)
  const percentile = (histogram: { buckets: number[]; count: number; max: number }, share: number) => {
    const target = Math.ceil(share * histogram.count)
    let seen = 0
    for (let index = 0; index < histogram.buckets.length; index++) {
      seen += histogram.buckets[index]
      // Bucket upper bound, never above the largest value actually observed.
      if (seen >= target) return Math.min(BUCKETS_MS[index] ?? histogram.max, histogram.max)
    }
    return histogram.max
  }
  return {
    count(name, by = 1) {
      if (!valid(name) || !Number.isFinite(by)) return
      counters.set(name, (counters.get(name) ?? 0) + by)
    },
    observe(name, milliseconds) {
      if (!valid(name) || !Number.isFinite(milliseconds) || milliseconds < 0) return
      const histogram = histograms.get(name) ?? { buckets: new Array(BUCKETS_MS.length + 1).fill(0), count: 0, max: 0 }
      const index = BUCKETS_MS.findIndex(bound => milliseconds <= bound)
      histogram.buckets[index === -1 ? BUCKETS_MS.length : index]++
      histogram.count++
      histogram.max = Math.max(histogram.max, Math.round(milliseconds))
      histograms.set(name, histogram)
    },
    gauge(name, read) {
      if (valid(name)) gauges.set(name, read)
    },
    flush() {
      const sampled: Record<string, number> = {}
      for (const [name, read] of [...gauges].sort(([left], [right]) => left.localeCompare(right))) {
        try {
          const value = read()
          if (Number.isFinite(value)) sampled[name] = Math.round(value * 100) / 100
        } catch (_error) { /* a failing gauge is omitted */ }
      }
      const snapshot: V2RelayMetricsSnapshot = {
        counters: Object.fromEntries([...counters].sort(([left], [right]) => left.localeCompare(right))),
        gauges: sampled,
        histograms: Object.fromEntries([...histograms].sort(([left], [right]) => left.localeCompare(right))
          .map(([name, histogram]) => [name, {
            count: histogram.count,
            p50: percentile(histogram, 0.5),
            p90: percentile(histogram, 0.9),
            p99: percentile(histogram, 0.99),
            max: histogram.max,
          }])),
      }
      counters = new Map()
      histograms = new Map()
      return snapshot
    },
  }
}

/**
 * Writes one JSON line per interval to stdout (journald), including process
 * memory and event-loop delay. Never opens a port. Returns a stop function.
 */
export const startRelayMetricsLog = (metrics: V2RelayMetrics, options: {
  intervalMs?: number
  write?: (line: string) => void
  clock?: () => number
} = {}): (() => void) => {
  const intervalMs = options.intervalMs ?? 60_000
  const write = options.write ?? (line => { process.stdout.write(`${line}\n`) })
  const clock = options.clock ?? Date.now
  const loopDelay = monitorEventLoopDelay({ resolution: 20 })
  loopDelay.enable()
  metrics.gauge('process.rss_mb', () => process.memoryUsage().rss / 1_048_576)
  metrics.gauge('process.heap_used_mb', () => process.memoryUsage().heapUsed / 1_048_576)
  metrics.gauge('process.event_loop_delay_p99_ms', () => loopDelay.percentile(99) / 1e6)
  let last = clock()
  const timer = setInterval(() => {
    const now = clock()
    try {
      write(JSON.stringify({
        event: 'relay_metrics', v: 1, at: new Date(now).toISOString(),
        interval_s: Math.round((now - last) / 1_000), ...metrics.flush(),
      }))
    } catch (_error) {
      // Metrics must never affect relaying.
    }
    loopDelay.reset()
    last = now
  }, intervalMs)
  timer.unref?.()
  return () => {
    clearInterval(timer)
    loopDelay.disable()
  }
}
