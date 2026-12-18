import { statfsSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { getHeapStatistics } from 'node:v8'
import { Worker } from 'node:worker_threads'
import type { Apis } from './apis.ts'
import type { Checkpointer } from './checkpoint.ts'
import type { Db } from './db.ts'
import type { Backups } from './backups.ts'
import type { Exports } from './exports.ts'
import type { LogMaintenance } from './retention.ts'
import type { Sources } from './sources.ts'

interface StorageReport {
  objects: { name: string; table: string; type: string; bytes: number; used: number }[]
  details: { table: string; rows: number; compressed: number; storedBytes: number; jsonBytes: number }[]
}

const LATENCY_CACHE_MS = 60_000

/**
 * The platform's running state for platform administrators. It is meant to be cheap to look at: everything it shows
 * is kept in memory or read from small structures (file sizes, SQLite's page counts, the -shm header), except the
 * space per table and the size of the call details, which read the whole database: those are worked out on request
 * by a worker of their own and kept until asked for again. Response times come from the last 24 hours of calls,
 * read through the time index and kept for a minute.
 */
export class Monitor {
  private readonly db: Db
  private readonly dbFile: string
  private readonly services: { apis: Apis; sources: Sources; maintenance: LogMaintenance; exports: Exports; checkpointer?: Checkpointer; backups?: Backups }
  private readonly delay = monitorEventLoopDelay({ resolution: 20 })
  private readonly started = Date.now()
  /** Event loop delay of the last full minute, and the longest since the start, in milliseconds. */
  private lastMinute = { p50: 0, p99: 0, max: 0, at: null as string | null }
  private maxDelay = 0
  private readonly minute: NodeJS.Timeout
  private storage: { computedAt: string | null; tookMs: number | null; running: boolean; error: string | null; report: StorageReport | null } =
    { computedAt: null, tookMs: null, running: false, error: null, report: null }
  private latency: { at: number; value: unknown } | undefined

  constructor(db: Db, dbFile: string, services: Monitor['services']) {
    this.db = db
    this.dbFile = dbFile
    this.services = services
    this.delay.enable()
    this.minute = setInterval(() => {
      const ms = (value: number) => Math.round(value / 1e6)
      this.lastMinute = { p50: ms(this.delay.percentile(50)), p99: ms(this.delay.percentile(99)), max: ms(this.delay.max), at: new Date().toISOString() }
      this.maxDelay = Math.max(this.maxDelay, this.lastMinute.max)
      this.delay.reset()
    }, 60_000)
    this.minute.unref()
  }

  /** The current state, quick to work out. */
  state() {
    const { apis, sources, maintenance, exports, checkpointer, backups } = this.services
    const pragma = (name: string) => Number(Object.values(this.db.prepare(`PRAGMA ${name}`).get()!)[0])
    const pageSize = pragma('page_size')
    const size = (file: string) => { try { return statSync(file).size } catch { return 0 } }
    const disk = (() => {
      try {
        const stats = statfsSync(dirname(this.dbFile))
        return { freeBytes: Number(stats.bavail) * Number(stats.bsize), totalBytes: Number(stats.blocks) * Number(stats.bsize) }
      } catch { return null }
    })()
    const memory = process.memoryUsage()
    const heap = getHeapStatistics()
    const ms = (value: number) => Math.round(value / 1e6)
    return {
      at: new Date().toISOString(),
      storage: {
        dbBytes: size(this.dbFile),
        freePagesBytes: pragma('freelist_count') * pageSize,
        wal: checkpointer ? checkpointer.wal() : { logBytes: null, pendingBytes: null, fileBytes: size(`${this.dbFile}-wal`) },
        disk,
      },
      process: {
        uptimeSeconds: Math.round((Date.now() - this.started) / 1000),
        rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal, heapLimitBytes: heap.heap_size_limit,
        externalBytes: memory.external, arrayBuffersBytes: memory.arrayBuffers,
        // The current minute so far, the last full minute, and the longest since the start.
        eventLoop: { current: { p50: ms(this.delay.percentile(50)), p99: ms(this.delay.percentile(99)), max: ms(this.delay.max) },
          lastMinute: this.lastMinute, maxSinceStart: Math.max(this.maxDelay, ms(this.delay.max)) },
      },
      checkpoint: checkpointer ? { ...checkpointer.status } : null,
      tasks: { ...apis.backgroundWork(), logCleanup: maintenance.cleanupStatus(), logCompression: maintenance.compressionStatus(),
        exports: exports.running(), backups: backups?.running().map(backup => ({ id: backup.id, stage: backup.stage })) ?? [] },
      pools: sources.poolStats(),
    }
  }

  /** Response times and call counts per API over the last 24 hours, with identical concurrent calls since the start. */
  latencies() {
    if (this.latency && Date.now() - this.latency.at < LATENCY_CACHE_MS) return this.latency.value
    const since = new Date(Date.now() - 86_400_000).toISOString()
    const rows = this.db.prepare(`SELECT api_id AS apiId, mode, elapsed_ms AS ms, ok FROM request_log WHERE at >= ? AND test_by IS NULL`).all(since) as
      { apiId: number | null; mode: string | null; ms: number; ok: number }[]
    const byApi = new Map<number | null, { mode: string | null; times: number[]; failed: number }>()
    for (const row of rows) {
      const entry = byApi.get(row.apiId) ?? byApi.set(row.apiId, { mode: row.mode, times: [], failed: 0 }).get(row.apiId)!
      entry.times.push(row.ms)
      if (!row.ok) entry.failed++
    }
    const names = new Map((this.db.prepare('SELECT a.id, a.name, t.code AS tenant FROM api a JOIN tenant t ON t.id = a.tenant_id').all() as
      { id: number; name: string; tenant: string }[]).map(row => [row.id, row]))
    const flights = this.services.apis.flights.snapshot()
    // Nearest rank, as in the exports' statistics.
    const rank = (sorted: number[], p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p / 100) - 1)]
    const value = {
      since, computedAt: new Date().toISOString(),
      apis: [...byApi].map(([apiId, entry]) => {
        const sorted = entry.times.sort((a, b) => a - b)
        return { apiId, name: apiId === null ? null : names.get(apiId)?.name ?? null, tenant: apiId === null ? null : names.get(apiId)?.tenant ?? null,
          mode: entry.mode, calls: sorted.length, failed: entry.failed, p50: rank(sorted, 50), p95: rank(sorted, 95), p99: rank(sorted, 99),
          max: sorted.at(-1)!, flights: apiId === null ? null : flights.get(apiId) ?? null }
      }).sort((a, b) => b.calls - a.calls),
    }
    this.latency = { at: Date.now(), value }
    return value
  }

  storageReport() {
    return { ...this.storage }
  }

  /** Starts working out the space per table and of the call details, unless that is running. */
  refreshStorage() {
    if (this.storage.running) return this.storageReport()
    const started = performance.now()
    this.storage = { ...this.storage, running: true, error: null }
    const worker = new Worker(new URL('./storage-worker.ts', import.meta.url), { workerData: { dbFile: this.dbFile } })
    worker.once('message', (message: StorageReport & { error?: string }) => {
      this.storage = message.error
        ? { ...this.storage, running: false, error: message.error }
        : { computedAt: new Date().toISOString(), tookMs: Math.round(performance.now() - started), running: false, error: null, report: message }
    })
    worker.once('error', error => { this.storage = { ...this.storage, running: false, error: error.message } })
    worker.once('exit', () => { if (this.storage.running) this.storage = { ...this.storage, running: false, error: '统计未完成' } })
    return this.storageReport()
  }

  close() {
    clearInterval(this.minute)
    this.delay.disable()
  }
}
