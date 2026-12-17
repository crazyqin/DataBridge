// Loaded into the DataBridge process under test (node --import): event loop delay and memory, the same way for every
// version. SIGUSR2 writes what was measured since the previous signal to BENCH_STATS and starts over.
import { writeFileSync } from 'node:fs'
import { monitorEventLoopDelay } from 'node:perf_hooks'
const delay = monitorEventLoopDelay({ resolution: 10 })
delay.enable()
let rss = 0
const sample = setInterval(() => { rss = Math.max(rss, process.memoryUsage().rss) }, 50)
sample.unref()
process.on('SIGUSR2', () => {
  writeFileSync(process.env.BENCH_STATS, JSON.stringify({ maxMs: delay.max / 1e6, p99Ms: delay.percentile(99) / 1e6, p50Ms: delay.percentile(50) / 1e6, rssPeak: rss }))
  delay.reset()
  rss = process.memoryUsage().rss
})
